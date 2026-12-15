/*
 * 数据安全回归（P0-1 / P0-2 / P1-3）
 *
 * 这一套守的是「用户数据不能悄悄没」的三条线：
 *
 *   P0-1 解密失败静默覆盖密码
 *        security.decrypt 原来解不开就返回 ''，store 把它当「用户清空了密码」写回，
 *        跨机器导库 / 换 Windows 账户后，随便编辑一次记录密文就永久没了。
 *        契约：hydrate 把解不开的字段从 data 移除 + 记录上标 __secretUnreadable（不落库）；
 *              save 收到 undefined/null 沿用原密文；收到 '' 只有「解不开」时才沿用。
 *
 *   P0-2 restoreFrom 半迁移污染
 *        原来是「先 db = next 再 migrate」，迁移一失败，后面任何一次 schedulePersist
 *        都会把半迁移的外来库写成 data.db。契约：候选库上跑完再切库，失败原库不动。
 *
 *   P1-3 init 不做 integrity_check
 *        主库坏了直接崩/读出烂数据。契约：integrity_check 不过就隔离坏库、
 *        回落最新可用备份，并且**调用方拿得到**「用了备份」这件事。
 *
 * 说明：为了让「本机解不开的密文」可复现，safeStorage 的桩把解密失败
 * 定义成「解密后的明文以 ALIEN: 开头」（模拟别的机器 DPAPI 加的密）。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const proj = path.join(__dirname, '..');
const tmpRoot = path.join(os.tmpdir(), 'tt-data-safety-' + Date.now());
fs.mkdirSync(tmpRoot, { recursive: true });

/* ------------------------------------------------------------------ *
 * 0. 桩：electron.safeStorage（DPAPI）
 * ------------------------------------------------------------------ */
/**
 * DPAPI 可用性开关（P3-3 用）：true = 正常（默认），false = 模拟「这台机器的
 * safeStorage 用不了」。security.js 的 available() 就是读这个开关 ——
 * 直接改 exports 上的 available 不起作用（encrypt 里调的是模块内部的函数引用），
 * 只有桩住 electron.safeStorage 才对所有调用方都生效。
 */
let dpapiAvailable = true;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return {
      safeStorage: {
        isEncryptionAvailable: () => dpapiAvailable,
        encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
        decryptString: (b) => {
          const text = b.toString('utf8');
          const plain = text.startsWith('enc:') ? text.slice(4) : text;
          // 模拟「这段密文是别的机器 / 别的 Windows 账户加的」
          if (plain.startsWith('ALIEN:')) throw new Error('DPAPI 解不开（换机器了）');
          return plain;
        }
      }
    };
  }
  return origLoad.apply(this, arguments);
};

/** 造一段「本机解不开」的密文（磁盘上长的就是 enc: 开头） */
function alienCipher(plain) {
  return 'enc:' + Buffer.from('enc:' + plain, 'utf8').toString('base64');
}

/* ------------------------------------------------------------------ *
 * 1. 测试用集合：顶层 secret 字段（今天 SECRET_KEYS 只有 sites 的嵌套路径，
 *    但 RecordForm 的 type:'secret' 分支和契约都按顶层写，这里补一个来验它）
 * ------------------------------------------------------------------ */
const collections = require(path.join(proj, 'shared', 'collections.js'));
const vaultConf = {
  key: 'vault',
  name: '测试保险箱',
  group: '资产',
  titleField: 'name',
  listFields: [],
  actions: [],
  fields: [
    { key: 'name', label: '名称', type: 'text' },
    { key: 'password', label: '密码', type: 'secret' }
  ]
};
collections.COLLECTIONS.push(vaultConf);
collections.COLLECTION_MAP.vault = vaultConf;
collections.SECRET_KEYS.vault = ['password'];

const security = require(path.join(proj, 'electron', 'security.js'));
const migrations = require(path.join(proj, 'electron', 'migrations.js'));
const store = require(path.join(proj, 'electron', 'store.js'));
const REAL_VERSION = migrations.SCHEMA_VERSION;

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* v0.94.0：文件型驱动（better-sqlite3 + WAL）没有「整库导出 + 原子替换」这套模型 */
/* 以**实际选中的驱动**为准（默认已是 better，不能只看环境变量） */
const FILE_BACKED = require(path.join(proj, 'electron', 'db-driver.js')).pickDriverName() === 'better';
/** 文件型驱动下把「写盘模型专属」的断言标成显式 SKIP（不算通过也不算失败） */
const skipIfFileBacked = (name, why) => {
  if (FILE_BACKED) {
    console.log('  SKIP  ' + name + '  -> ' + why);
    return true;
  }
  return false;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ *
 * 2. sql.js 小工具：造/读 .db 文件
 * ------------------------------------------------------------------ */
let SQL = null;
async function loadSql() {
  if (SQL) return SQL;
  const initSqlJs = require(path.join(proj, 'node_modules', 'sql.js'));
  SQL = await initSqlJs({
    locateFile: (f) => path.join(path.dirname(require.resolve(path.join(proj, 'node_modules', 'sql.js'))), f)
  });
  return SQL;
}

const RECORD_COLS = [
  'id',
  'collection',
  'title',
  'data',
  'tags',
  'favorite',
  'created_at',
  'updated_at',
  'deleted_at'
];

/**
 * 造一个 .db 文件。
 * @param {string} file 目标路径
 * @param {{version:number, records?:object[], withDeletedAt?:boolean, withMeta?:boolean, withLink?:boolean, recordColumns?:string[]}} opts
 */
function seedDb(file, opts) {
  const o = opts || {};
  const cols = o.recordColumns || RECORD_COLS;
  const db = new SQL.Database();
  const colDefs = {
    id: 'TEXT PRIMARY KEY',
    collection: 'TEXT NOT NULL',
    title: "TEXT NOT NULL DEFAULT ''",
    data: "TEXT NOT NULL DEFAULT '{}'",
    tags: "TEXT NOT NULL DEFAULT ''",
    favorite: 'INTEGER NOT NULL DEFAULT 0',
    created_at: 'INTEGER NOT NULL',
    updated_at: 'INTEGER NOT NULL',
    deleted_at: 'INTEGER NOT NULL DEFAULT 0'
  };
  db.run('CREATE TABLE records (' + cols.map((c) => `${c} ${colDefs[c] || 'TEXT'}`).join(', ') + ');');
  if (o.withMeta !== false) db.run('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
  if (o.withLink) {
    db.run(
      'CREATE TABLE case_api_links (id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL, case_title TEXT NOT NULL, case_index INTEGER, api_id TEXT NOT NULL, source TEXT, created_at INTEGER);'
    );
  }
  if (o.withMeta !== false) {
    db.run('INSERT INTO meta (k, v) VALUES (?, ?)', ['schemaVersion', JSON.stringify(o.version || REAL_VERSION)]);
  }
  for (const r of o.records || []) {
    const ts = r.updated_at || Date.now();
    const useCols = cols.filter((c) => c !== 'deleted_at' || cols.indexOf('deleted_at') >= 0);
    const values = useCols.map((c) => {
      if (c === 'id') return r.id;
      if (c === 'collection') return r.collection;
      if (c === 'title') return r.title || '(未命名)';
      if (c === 'data') return JSON.stringify(r.data || {});
      if (c === 'tags') return Array.isArray(r.tags) ? r.tags.join(',') : r.tags || '';
      if (c === 'favorite') return r.favorite ? 1 : 0;
      if (c === 'created_at') return r.created_at || ts;
      if (c === 'updated_at') return ts;
      if (c === 'deleted_at') return r.deleted_at || 0;
      return '';
    });
    db.run(`INSERT INTO records (${useCols.join(', ')}) VALUES (${useCols.map(() => '?').join(', ')})`, values);
  }
  fs.writeFileSync(file, Buffer.from(db.export()));
  db.close();
  return file;
}

/**
 * 桩 A：「每次只写一半，但一直有进展」。
 *
 * 这一档验的是**修法本身**：老代码 writeSync 只调一次，于是磁盘上留下半个库；
 * 新代码 while(off<n) 会自动补齐，所以这种桩下写盘必须**成功且内容完整**。
 */
function installHalfWriteStub() {
  const orig = fs.writeSync;
  let calls = 0;
  fs.writeSync = function (fd, buf, off, len) {
    calls++;
    const half = Math.max(1, Math.floor(len / 2));
    return orig.call(fs, fd, buf, off, half);
  };
  return {
    restore: () => {
      fs.writeSync = orig;
    },
    calls: () => calls
  };
}

/**
 * 桩 B：「磁盘满」——只允许写 budget 字节，之后 writeSync 返回 0（写不动了）。
 *
 * 这一档验的是**失败处理**：必须抛带 code 的错误、主库一个字节不动、不留 .tmp。
 */
function installDiskFullStub(budget) {
  const orig = fs.writeSync;
  let left = Math.max(1, Math.floor(Number(budget) || 1));
  fs.writeSync = function (fd, buf, off, len) {
    if (left <= 0) return 0;
    const n = Math.max(1, Math.min(len, left));
    left -= n;
    return orig.call(fs, fd, buf, off, n);
  };
  return () => {
    fs.writeSync = orig;
  };
}

/**
 * 桩 C：前 n 次 writeSync 正常，之后一律返回 0（写不动）。
 *
 * 用途：恢复流程开始时会先 flush 一次当前库（正常写），
 * 我们要让失败落在**候选库写盘**那一步，才能验「切库前后原子」这件事。
 */
function installFailAfterCalls(n) {
  const orig = fs.writeSync;
  let passed = 0;
  fs.writeSync = function (fd, buf, off, len) {
    if (passed >= n) return 0;
    passed++;
    return orig.call(fs, fd, buf, off, len);
  };
  return () => {
    fs.writeSync = orig;
  };
}

/**
 * 造一个「记录很多」的库（D3 用）。
 *
 * 为什么直接写 sql.js 而不是循环 store.save()：
 * 5001 条走 save() 要 5001 次 hydrate + JSON，几十秒；这里一条语句批量插，秒级。
 */
function seedMany(file, collection, n) {
  const db = new SQL.Database();
  db.run(
    'CREATE TABLE records (id TEXT PRIMARY KEY, collection TEXT NOT NULL, title TEXT NOT NULL DEFAULT \'\', data TEXT NOT NULL DEFAULT \'{}\', tags TEXT NOT NULL DEFAULT \'\', favorite INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER NOT NULL DEFAULT 0);'
  );
  db.run('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
  db.run('INSERT INTO meta (k, v) VALUES (?, ?)', ['schemaVersion', JSON.stringify(REAL_VERSION)]);
  db.run('BEGIN');
  const stmt = db.prepare(
    'INSERT INTO records (id, collection, title, data, tags, favorite, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (let i = 0; i < n; i++) {
    stmt.run([
      'r_many_' + i,
      collection,
      '记录' + i,
      JSON.stringify({ name: '记录' + i, sql: 'select ' + i }),
      '',
      0,
      1700000000000 + i,
      1700000000000 + i,
      0
    ]);
  }
  stmt.free();
  db.run('COMMIT');
  fs.writeFileSync(file, Buffer.from(db.export()));
  db.close();
  return file;
}

/**
 * 把一条记录的 data 改成任意原文（M3 用）：模拟半截写入 / 手工改坏的 JSON。
 * 走 sql.js 直接改文件，不进 store —— 只有这样才能造出「库里有坏 data」的现场。
 */
function corruptDataRow(file, id, rawData) {
  const db = new SQL.Database(new Uint8Array(fs.readFileSync(file)));
  try {
    db.run('UPDATE records SET data = ? WHERE id = ?', [rawData, id]);
    fs.writeFileSync(file, Buffer.from(db.export()));
  } finally {
    db.close();
  }
  return file;
}

/** 以「外来库」的方式读一个 .db（不动 store 的内存库） */function readDbFile(file) {
  const db = new SQL.Database(new Uint8Array(fs.readFileSync(file)));
  try {
    const recs = [];
    const stmt = db.prepare('SELECT id, collection, data, deleted_at FROM records');
    while (stmt.step()) recs.push(stmt.getAsObject());
    stmt.free();
    let meta = {};
    try {
      const st = db.prepare('SELECT k, v FROM meta');
      while (st.step()) {
        const row = st.getAsObject();
        meta[String(row.k)] = row.v;
      }
      st.free();
    } catch (e) {
      meta = {};
    }
    let cols = [];
    try {
      const res = db.exec('PRAGMA table_info(records)');
      if (res && res.length) {
        const i = res[0].columns.indexOf('name');
        cols = res[0].values.map((v) => String(v[i]));
      }
    } catch (e) {
      cols = [];
    }
    return { records: recs, meta, cols, raw: Buffer.from(fs.readFileSync(file)).toString('latin1') };
  } finally {
    db.close();
  }
}

/* ================================================================== *
 * 1. security.decryptResult：失败必须能被看见
 * ================================================================== */
(async () => {
  await loadSql();

  {
    const okPlain = security.decryptResult('enc:' + Buffer.from('enc:hello', 'utf8').toString('base64'));
    check('decryptResult：正常密文 ok=true 且拿到明文', okPlain.ok === true && okPlain.value === 'hello', okPlain);
    const broken = security.decryptResult(alienCipher('ALIEN:secret'));
    check('decryptResult：解不开时 ok=false（不是空串成功）', broken.ok === false, broken);
    check('decryptResult：解不开时带 reason', !!broken.reason, broken);
    check('decrypt 兼容旧用法：解不开仍返回空串', security.decrypt(alienCipher('ALIEN:secret')) === '');
    check('decryptResult：空值算成功', security.decryptResult('').ok === true && security.decryptResult(null).ok === true);
    check('decryptResult：没有前缀的明文原样返回（老数据）', security.decryptResult('plaintext').value === 'plaintext');
  }

  /* ================================================================== *
   * 1.5 P3-3：safeStorage（DPAPI）不可用时**不许退化成 base64**
   *
   * 病历：encrypt() 在 isEncryptionAvailable() === false 时返回
   * `raw:` + base64 —— 那层 base64 读一下就能解回明文，等于「套了密文壳、存的还是明文」。
   * 现在的契约：不可用时**抛带 code 的错误**（ENCRYPT_UNAVAILABLE），不静默、不降级；
   * 已经落成 `raw:` 的历史数据仍然读得出来（不动老用户的数据）。
   * ================================================================== */
  {
    /* 通过桩开关模拟「这台机器 DPAPI 用不了」（走真实 available() → encrypt 路径） */
    dpapiAvailable = false;
    let encErr = null;
    let encVal = null;
    try {
      encVal = security.encrypt('SHOULD_NOT_BE_STORED');
    } catch (e) {
      encErr = e;
    }
    check('P3-3：DPAPI 不可用时 encrypt 抛错（不再返回 raw: base64）', !!encErr && encErr.code === 'ENCRYPT_UNAVAILABLE', encErr && encErr.code);
    check('P3-3：抛错时不返回任何「看着像密文」的值', encVal === null, encVal);
    check('P3-3：错误文案说清「为了不存明文没保存」', !!encErr && /不存明文/.test(String(encErr.message || '')), encErr && encErr.message);
    check(
      'P3-3：canEncrypt() 给出可预检的结论（界面能提前提示）',
      security.canEncrypt().ok === false && security.canEncrypt().code === 'ENCRYPT_UNAVAILABLE',
      security.canEncrypt()
    );

    /* 历史 raw: 数据仍然读得出来（不因为收紧就毁掉老用户的数据） */
    const legacyRaw = 'raw:' + Buffer.from('OLD_BASE64_DATA', 'utf8').toString('base64');
    check('P3-3：历史上的 raw: 数据仍能解出来（不动老数据）', security.decryptResult(legacyRaw).value === 'OLD_BASE64_DATA', security.decryptResult(legacyRaw));

    dpapiAvailable = true;
    check('P3-3：DPAPI 恢复了就照常加密（没把正常路径弄坏）', String(security.encrypt('ok-plain')).indexOf('enc:') === 0, security.encrypt('ok-plain'));
    check('P3-3：空值仍然返回空串（空密码不是「要存明文」）', security.encrypt('') === '', security.encrypt(''));
  }

  /* ================================================================== *
   * 2. P0-1：hydrate / save 契约（sites 嵌套密码 + 顶层 secret 字段）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'p01');
    fs.mkdirSync(dir, { recursive: true });
    seedDb(path.join(dir, 'data.db'), {
      version: REAL_VERSION,
      records: [
        {
          id: 'r_site',
          collection: 'sites',
          title: '换过机器的站点',
          data: {
            name: '换过机器的站点',
            env: ['test'],
            accounts: [
              { label: '管理员', account: 'admin', password: alienCipher('ALIEN:P-admin'), role: [], isDefault: true },
              { label: '普通', account: 'user', password: 'enc:' + Buffer.from('enc:readable-pwd', 'utf8').toString('base64'), role: [], isDefault: false }
            ]
          }
        },
        {
          id: 'r_vault',
          collection: 'vault',
          title: '保险箱',
          data: { name: '保险箱', password: alienCipher('ALIEN:P-vault') }
        }
      ]
    });

    const info = await store.init(dir);
    check('init：健康库 integrity.ok=true', !!info.integrity && info.integrity.ok === true, info.integrity);
    check('init：健康库 recovered=false', info.recovered === false, info);
    check('init：返回 migration 信息（调用方拿得到）', !!info.migration && info.migration.to >= 1, info.migration);
    check('init：返回 dbPath / backupDir', info.dbPath === store.dbPath && info.backupDir === store.backupDir, info);

    /* ---- hydrate：解不开的字段从 data 移除并打标记 ---- */
    const site = store.get('r_site');
    const acc0 = (site.data.accounts || [])[0] || {};
    const acc1 = (site.data.accounts || [])[1] || {};
    check('hydrate：解不开的账号密码被移除（不是空串）', !('password' in acc0), acc0);
    check('hydrate：同一条里能解开的密码照常给明文', acc1.password === 'readable-pwd', acc1);
    check('hydrate：账号其它字段还在', acc0.account === 'admin' && acc0.label === '管理员', acc0);
    check(
      'hydrate：记录上有 __secretUnreadable 且是路径',
      Array.isArray(site.__secretUnreadable) && site.__secretUnreadable.indexOf('accounts[].password') >= 0,
      site.__secretUnreadable
    );
    check('hydrate：能解开的记录没有这个标记', store.get('r_site') && !site.__secretUnreadable.includes('nope'));

    const vault = store.get('r_vault');
    check('hydrate：顶层 secret 字段解不开时被移除', !('password' in vault.data), vault.data);
    check(
      'hydrate：顶层 secret 标记成字段名',
      Array.isArray(vault.__secretUnreadable) && vault.__secretUnreadable.indexOf('password') >= 0,
      vault.__secretUnreadable
    );

    const rawAfterInit = readDbFile(path.join(dir, 'data.db'));
    check('hydrate：__secretUnreadable 不落库', rawAfterInit.raw.indexOf('__secretUnreadable') < 0);
    check(
      'hydrate：磁盘上的原密文还在（没被 hydrate 改掉）',
      rawAfterInit.raw.indexOf(alienCipher('ALIEN:P-admin')) >= 0,
      rawAfterInit.raw.indexOf('enc:')
    );

    /* ---- save：传 ''（解不开）→ 沿用原密文 ---- */
    store.save({
      id: 'r_site',
      collection: 'sites',
      data: {
        name: '换过机器的站点',
        env: ['test'],
        accounts: [
          { label: '管理员', account: 'admin', password: '', role: [], isDefault: true },
          { label: '普通', account: 'user', password: '', role: [], isDefault: false }
        ]
      },
      tags: []
    });
    store.persist();
    const afterEmpty = readDbFile(path.join(dir, 'data.db'));
    const recAfterEmpty = afterEmpty.records.find((r) => r.id === 'r_site');
    const dataAfterEmpty = JSON.parse(recAfterEmpty.data);
    check(
      'save：解不开的密码传空串 → 沿用磁盘原密文',
      dataAfterEmpty.accounts[0].password === alienCipher('ALIEN:P-admin'),
      dataAfterEmpty.accounts[0].password
    );
    check(
      'save：能解开的密码传空串 → 允许清空（用户真的删了）',
      dataAfterEmpty.accounts[1].password === '',
      dataAfterEmpty.accounts[1].password
    );
    check('save：账号名/角色没被波及', dataAfterEmpty.accounts[0].account === 'admin', dataAfterEmpty.accounts[0]);
    check(
      'save：磁盘上没有出现「enc: 加密空串」这种把密文抹掉的写法',
      dataAfterEmpty.accounts[0].password !== '' && dataAfterEmpty.accounts[0].password.indexOf('enc:') === 0
    );

    /* ---- save：整条不带这个键（undefined）→ 沿用 ---- */
    store.save({
      id: 'r_site',
      collection: 'sites',
      data: {
        name: '换过机器的站点',
        env: ['test'],
        accounts: [{ label: '管理员', account: 'admin', role: [], isDefault: true }]
      },
      tags: []
    });
    store.persist();
    const dataNoKey = JSON.parse(readDbFile(path.join(dir, 'data.db')).records.find((r) => r.id === 'r_site').data);
    check(
      'save：账号里根本没有 password 键 → 沿用原密文',
      dataNoKey.accounts[0].password === alienCipher('ALIEN:P-admin'),
      dataNoKey.accounts[0].password
    );

    /* ---- save：用户输入新值 → 覆盖（并且真的加密） ---- */
    store.save({
      id: 'r_site',
      collection: 'sites',
      data: {
        name: '换过机器的站点',
        env: ['test'],
        accounts: [{ label: '管理员', account: 'admin', password: 'brand-new-pwd', role: [], isDefault: true }]
      },
      tags: []
    });
    store.persist();
    const dbAfterNew = readDbFile(path.join(dir, 'data.db'));
    const dataNew = JSON.parse(dbAfterNew.records.find((r) => r.id === 'r_site').data);
    check(
      'save：用户输入新密码 → 用新值（不再是原密文）',
      dataNew.accounts[0].password !== alienCipher('ALIEN:P-admin'),
      dataNew.accounts[0].password
    );
    check('save：新密码解出来就是用户输入的', store.get('r_site').data.accounts[0].password === 'brand-new-pwd');
    check('save：新密码在磁盘上是密文', dbAfterNew.raw.indexOf('brand-new-pwd') < 0 && dbAfterNew.raw.indexOf('enc:') >= 0);

    /* ---- save：前端把 __secretUnreadable 带回来也不能落库 ---- */
    store.save({
      id: 'r_site',
      collection: 'sites',
      data: {
        name: '换过机器的站点',
        env: ['test'],
        accounts: [{ label: '管理员', account: 'admin', password: '', role: [], isDefault: true }],
        __secretUnreadable: ['accounts[].password']
      },
      tags: []
    });
    store.persist();
    check('save：内部标记 __secretUnreadable 不会被写进库', readDbFile(path.join(dir, 'data.db')).raw.indexOf('__secretUnreadable') < 0);

    /* ---- 顶层 secret 字段：同一套契约 ---- */
    store.save({ id: 'r_vault', collection: 'vault', data: { name: '保险箱', password: '' }, tags: [] });
    store.persist();
    check(
      'save（顶层 secret）：解不开 + 空串 → 沿用原密文',
      JSON.parse(readDbFile(path.join(dir, 'data.db')).records.find((r) => r.id === 'r_vault').data).password ===
        alienCipher('ALIEN:P-vault')
    );

    store.save({ id: 'r_vault', collection: 'vault', data: { name: '保险箱' }, tags: [] });
    store.persist();
    check(
      'save（顶层 secret）：键都不带 → 沿用原密文',
      JSON.parse(readDbFile(path.join(dir, 'data.db')).records.find((r) => r.id === 'r_vault').data).password ===
        alienCipher('ALIEN:P-vault')
    );

    store.save({ id: 'r_vault', collection: 'vault', data: { name: '保险箱', password: 'vault-new' }, tags: [] });
    store.persist();
    check('save（顶层 secret）：新值覆盖并加密', store.get('r_vault').data.password === 'vault-new');

    // 新记录（没有原密文可沿用）：空串就是空串，不能报错
    const freshRec = store.save({ collection: 'vault', data: { name: '新保险箱', password: '' }, tags: [] });
    check('save（新记录）：空密码正常保存为空串', freshRec && freshRec.data.password === '');

    // 迁移 Api.write 也走同一条安全路径（v7 会用 write 重加密）
    check(
      '代码结构：save 走 serializeSafely（不是裸 serialize）',
      /const payload = JSON\.stringify\(serializeSafely\(/.test(
        fs.readFileSync(path.join(proj, 'electron', 'store.js'), 'utf8')
      )
    );

    store.close();
  }

  /* ================================================================== *
   * 3. P0-2：restoreFrom 失败不留痕 + inspectDbFile 关键列校验
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'p02');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');

    // 当前库：一条 keep-A
    seedDb(dbFile, {
      version: REAL_VERSION,
      records: [{ id: 'keep-A', collection: 'sqls', title: '本机记录', data: { name: '本机记录', sql: 'select 1' } }]
    });
    await store.init(dir);
    check('restore 前置：本机库读得到', !!store.get('keep-A'));

    /* ---- 3.1 inspectDbFile：关键列集合校验 ---- */
    const noDataCol = path.join(tmpRoot, 'no-data-col.db');
    seedDb(noDataCol, { version: REAL_VERSION, recordColumns: ['id', 'collection', 'title'], records: [] });
    let e1 = null;
    try {
      store.inspectDbFile(noDataCol);
    } catch (err) {
      e1 = err;
    }
    check('inspect：records 缺关键列 → 抛错且带 code', !!e1 && e1.code === 'DB_SCHEMA_INVALID', e1 && e1.message);
    check('inspect：错误文案点名缺了哪一列', !!e1 && /data|tags|favorite/.test(e1.message), e1 && e1.message);

    const noMeta = path.join(tmpRoot, 'no-meta.db');
    seedDb(noMeta, { version: REAL_VERSION, withMeta: false, records: [] });
    let e2 = null;
    try {
      store.inspectDbFile(noMeta);
    } catch (err) {
      e2 = err;
    }
    check('inspect：没有 meta 表 → DB_SCHEMA_INVALID', !!e2 && e2.code === 'DB_SCHEMA_INVALID', e2 && e2.message);

    const notDb = path.join(tmpRoot, 'not-a-db.db');
    fs.writeFileSync(notDb, 'not a database', 'utf8');
    let e3 = null;
    try {
      store.inspectDbFile(notDb);
    } catch (err) {
      e3 = err;
    }
    check('inspect：不是数据库 → DB_UNREADABLE', !!e3 && e3.code === 'DB_UNREADABLE', e3 && e3.message);

    /* ---- 3.2 迁移中途失败：原库一个字节都不能动 ---- */
    const foreign = path.join(tmpRoot, 'foreign-v6.db');
    seedDb(foreign, {
      version: 6,
      recordColumns: RECORD_COLS.filter((c) => c !== 'deleted_at'),
      records: [{ id: 'foreign-1', collection: 'sqls', title: '外来记录', data: { name: '外来记录', sql: 'select 2' } }]
    });

    migrations.MIGRATIONS.push({
      to: REAL_VERSION + 1,
      note: '测试注入：故意失败',
      run() {
        throw new Error('故意让迁移失败');
      }
    });
    migrations.SCHEMA_VERSION = REAL_VERSION + 1;

    let e4 = null;
    try {
      store.restoreFrom(foreign);
    } catch (err) {
      e4 = err;
    }
    check('restore：迁移失败要抛错，不能静默成功', !!e4, e4 && e4.message);
    check('restore：抛出的错误带 code', !!e4 && e4.code === 'RESTORE_FAILED', e4 && e4.code);

    // 失败后：内存库还是原库
    check('restore 失败后：内存库还是原来的（keep-A 在）', !!store.get('keep-A') && !store.get('foreign-1'));

    // 失败后：磁盘上的 data.db 没被半迁移的外来库覆盖
    const diskAfterFail = readDbFile(dbFile);
    check(
      'restore 失败后：data.db 里没有外来记录',
      !diskAfterFail.records.some((r) => r.id === 'foreign-1'),
      diskAfterFail.records.map((r) => r.id)
    );
    check('restore 失败后：data.db 里本机记录还在', diskAfterFail.records.some((r) => r.id === 'keep-A'));
    check(
      'restore 失败后：schemaVersion 没被改成半迁移的结果',
      !!diskAfterFail.meta.schemaVersion && Number(JSON.parse(diskAfterFail.meta.schemaVersion)) === REAL_VERSION,
      diskAfterFail.meta
    );

    // 最容易出事的这一步：等 400ms 防抖过去，看有没有「迟到的写盘」把原库盖掉
    store.save({ collection: 'sqls', data: { name: '失败后继续用', sql: 'select 3' }, tags: [] });
    await sleep(600);
    const diskLater = readDbFile(dbFile);
    check(
      'restore 失败后：再保存一次也写回原库（没有半迁移库混进来）',
      diskLater.records.some((r) => r.id === 'keep-A') &&
        !diskLater.records.some((r) => r.id === 'foreign-1') &&
        diskLater.records.some((r) => r.collection === 'sqls'),
      diskLater.records.map((r) => r.id)
    );

    // 安全备份还在（恢复前那份）
    const backupsNow = fs.readdirSync(path.join(dir, 'backups')).filter((f) => /^data-before-restore-/.test(f));
    check('restore 失败也留了 data-before-restore 安全备份', backupsNow.length >= 1, backupsNow);

    // 撤掉注入的坏迁移
    migrations.MIGRATIONS.pop();
    migrations.SCHEMA_VERSION = REAL_VERSION;

    /* ---- 3.3 版本太新：拒绝且原库不动 ---- */
    const tooNew = path.join(tmpRoot, 'too-new.db');
    seedDb(tooNew, { version: REAL_VERSION + 5, records: [] });
    let e5 = null;
    try {
      store.restoreFrom(tooNew);
    } catch (err) {
      e5 = err;
    }
    check('restore：结构版本太新 → DB_VERSION_TOO_NEW', !!e5 && e5.code === 'DB_VERSION_TOO_NEW', e5 && e5.code);
    check('restore 拒绝后：原库还在', !!store.get('keep-A'));

    /* ---- 3.4 成功路径：老库（v6，没有 deleted_at）整库换上来 ---- */
    const okRestore = store.restoreFrom(foreign);
    check('restore：合法老库能恢复', !!okRestore && okRestore.fromVersion === 6, okRestore);
    check('restore：迁移在候选库上跑完了（v7）', !!okRestore.migration && okRestore.migration.ran.indexOf(7) >= 0, okRestore.migration);
    check('restore：外来记录进来了', !!store.get('foreign-1'));
    check('restore：本机记录被替换掉了（恢复就是整库覆盖）', !store.get('keep-A'));
    check('restore：返回安全备份路径且文件存在', !!okRestore.backupFile && fs.existsSync(okRestore.backupFile));
    check('restore：恢复后 deleted_at 列补齐了', readDbFile(dbFile).cols.indexOf('deleted_at') >= 0);
    await sleep(600);
    const diskAfterOk = readDbFile(dbFile);
    check('restore 成功后：data.db 里是外来库内容', diskAfterOk.records.some((r) => r.id === 'foreign-1'));

    store.close();
  }

  /* ================================================================== *
   * 4. P1-3：init integrity_check + 回落备份
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'p13');
    fs.mkdirSync(dir, { recursive: true });
    const info1 = await store.init(dir);
    check('init 新库：integrity.ok=true 且没回落', info1.integrity.ok === true && info1.recovered === false, info1.integrity);
    store.save({ collection: 'sqls', data: { name: '备份里应有这条', sql: 'select 9' }, tags: [] });
    store.persist();
    // 真实场景里备份是「上次启动/手动备份」的，肯定有内容；这里手动造一份
    store.backup();
    const dayBackups = fs.readdirSync(path.join(dir, 'backups')).filter((f) => /^data-\d{4}-\d{2}-\d{2}/.test(f));
    check('init：每天自动留一份备份（回落要用）', dayBackups.length >= 1, dayBackups);
    store.close();

    // 把主库写坏，模拟「断电 / 磁盘坏了」
    fs.writeFileSync(path.join(dir, 'data.db'), Buffer.from('this-is-not-a-sqlite-file-at-all'));

    const info2 = await store.init(dir);
    check('init：主库坏了 → recovered=true（调用方拿得到）', info2.recovered === true, info2);
    check('init：报出用的是哪个备份', !!info2.recoveredFrom && fs.existsSync(info2.recoveredFrom), info2.recoveredFrom);
    check('init：坏库被隔离保留（不删证据）', !!info2.quarantined && fs.existsSync(info2.quarantined), info2.quarantined);
    check('init：integrity 结果透传（ok=false + 有原因）', info2.integrity.ok === false && info2.integrity.messages.length > 0, info2.integrity);
    const recoveredList = store.list('sqls');
    check('init：回落备份后数据读得到', recoveredList.some((r) => r.data.name === '备份里应有这条'), recoveredList.length);
    const repaired = readDbFile(path.join(dir, 'data.db'));
    check('init：主库文件已经用备份修好（不再是坏文件）', repaired.records.length >= 1, repaired.records.length);

    // 没有可用备份时：不能假装成功，要抛带 code 的错误
    const dirBroken = path.join(tmpRoot, 'p13-nobackup');
    fs.mkdirSync(path.join(dirBroken, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(dirBroken, 'data.db'), Buffer.from('broken-db'));
    let e6 = null;
    try {
      await store.init(dirBroken);
    } catch (err) {
      e6 = err;
    }
    check('init：没备份可回落 → 抛 DB_CORRUPT_NO_BACKUP', !!e6 && e6.code === 'DB_CORRUPT_NO_BACKUP', e6 && e6.code);
  }

  /* ================================================================== *
   * 5. 前端配合（RecordForm）
   * ================================================================== */
  {
    const formSrc = fs.readFileSync(path.join(proj, 'src', 'components', 'RecordForm.tsx'), 'utf8');
    check('RecordForm：读 __secretUnreadable', /__secretUnreadable/.test(formSrc));
    check('RecordForm：解不开的 secret 输入框 placeholder 写明留空保持不变', /本机无法解密，留空保持不变/.test(formSrc));
    check('RecordForm：提示文案说明「输入新密码才覆盖」', /只有输入新密码才会覆盖/.test(formSrc));
    check('RecordForm：提交时把解不开的顶层 secret 键删掉', /delete payload\[path\]/.test(formSrc));
    check('RecordForm：保留原有的空账号清理（别为了修 bug 把它删了）', /dropEmptyAccounts\(String\(payload\[f\.key\]\)\)/.test(formSrc));
    check('RecordForm：数组形态的 accounts 先转 JSON 字符串再交给编辑器', /Array\.isArray\(raw\)\) init\[f\.key\] = JSON\.stringify\(raw\)/.test(formSrc));
    check('RecordForm：原先是数组的仍写回数组（不改存储形态）', /JSON\.parse\(payload\[f\.key\]\)/.test(formSrc));

    const mainSrc = fs.readFileSync(path.join(proj, 'electron', 'main.js'), 'utf8');
    check('main.js：接收 store.init 的返回值', /initInfo = await store\.init\(DATA_DIR\)/.test(mainSrc));
    check('main.js：把 migration 信息写进启动日志', /storeInitSummary\(initInfo\)/.test(mainSrc) && /info\.migration/.test(mainSrc));
    check('main.js：用了备份要告诉用户', /notifyStoreInit\(initInfo\)/.test(mainSrc) && /info\.recovered/.test(mainSrc));
  }

  /* ================================================================== *
   * 6. D1 写盘不校验短写（用「只写一半」的 writeSync 桩）
   *
   * 这一条盯的是最贵的事故：磁盘满 / 杀软截断时，写出来的 .tmp 是
   * 「SQLite 语法合法但内容截断」的库，rename 上去 = 用好库换坏库且没有回滚点。
   * 桩只写一半，断言：识别出来、主库没被覆盖、.tmp 不留在盘上、.prev 能回落。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'd1');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    await store.init(dir);

    /**
     * D2：形状必须和 src/platform/api.ts 里冻结的 PersistState 对齐
     * （lastOkAt/failedAt 用 null 表示「从没发生过」，不是 0 —— 0 会被渲染成 1970-01-01）。
     */
    const st0 = store.getPersistState();
    check(
      'D2：persistState 形状 = {ok,lastOkAt,failedAt,attempts,failures,lastError,pending}',
      st0.ok === true &&
        typeof st0.lastOkAt === 'number' &&
        st0.failedAt === null &&
        typeof st0.attempts === 'number' &&
        typeof st0.failures === 'number' &&
        st0.lastError === '' &&
        st0.pending === false,
      st0
    );

    store.save({ collection: 'sqls', data: { name: '第一代', sql: 'select 1' }, tags: [] });
    store.persist();
    store.save({ collection: 'sqls', data: { name: '第二代', sql: 'select 2' }, tags: [] });
    store.persist(); // 这一次写入会把上一代轮换成 .prev

    check('D1：rename 前把旧库留成 data.db.prev（不删，能回滚）', fs.existsSync(dbFile + '.prev'), dbFile + '.prev');
    const prevInfo = readDbFile(dbFile + '.prev');
    check(
      'D1：.prev 是上一代**完整**库（能打开且里面是第一代）',
      prevInfo.records.some((r) => JSON.parse(r.data).name === '第一代'),
      prevInfo.records.map((r) => JSON.parse(r.data).name)
    );

    /** 桩 A：每次只写一半，但一直有进展 → 新代码必须循环写满（老代码会截断） */
    const third = store.save({ collection: 'sqls', data: { name: '第三代', sql: 'select 3' }, tags: [] });
    const half = installHalfWriteStub();
    store.persist();
    half.restore();
    check('D1：每次只写一半的 writeSync 也会被循环写满（走了多次 writeSync）', half.calls() > 1, half.calls());
    const diskThird = readDbFile(dbFile);
    check(
      'D1：循环写满后主库是完整库（第三代在，且能正常读出所有记录）',
      diskThird.records.some((r) => JSON.parse(r.data).name === '第三代') && diskThird.records.length >= 3,
      diskThird.records.map((r) => JSON.parse(r.data).name)
    );

    /** 桩 B：真的写不动了（磁盘满）→ 必须抛错、主库不动、不留 .tmp */
    const sizeNow = fs.statSync(dbFile).size;
    const fourth = store.save({ collection: 'sqls', data: { name: '第四代', sql: 'select 4' }, tags: [] });
    const restoreFull = installDiskFullStub(Math.floor(sizeNow / 2));
    let shortErr = null;
    try {
      store.persist();
    } catch (e) {
      shortErr = e;
    }
    restoreFull();

    check('D1：写不动时抛 PERSIST_SHORT_WRITE（不是静默成功）', !!shortErr && shortErr.code === 'PERSIST_SHORT_WRITE', shortErr && shortErr.code);
    check('D1：失败时不留 .tmp（半截文件不留在盘上）', !fs.existsSync(dbFile + '.tmp'));
    const diskAfterShort = readDbFile(dbFile);
    const namesAfterShort = diskAfterShort.records.map((r) => JSON.parse(r.data).name);
    check(
      'D1：主库没被截断的第四代覆盖（还是第三代的完整数据）',
      namesAfterShort.indexOf('第三代') >= 0 && namesAfterShort.indexOf('第四代') < 0,
      namesAfterShort
    );
    const stShort = store.getPersistState();
    check(
      'D2：写盘失败进 persistState（ok=false / attempts / failedAt / lastError）',
      stShort.ok === false && stShort.attempts >= 1 && stShort.failedAt > 0 && !!stShort.lastError,
      stShort
    );
    if (!skipIfFileBacked('D2：失败时 pending=true（界面知道还有东西没落盘）', 'WAL 下没有整库写盘/防抖窗口，这些断言属于旧模型')) check('D2：失败时 pending=true（界面知道还有东西没落盘）', stShort.pending === true, stShort);

    // 恢复写入能力 → 下一次写盘必须成功，状态回 ok（退避重试也是走这条路径）
    store.persist();
    const stOk = store.getPersistState();
    check(
      'D2：恢复后写盘成功，persistState 回 ok=true、连续失败清零（attempts 是累计值，不清零）',
      stOk.ok === true && stOk.failures === 0 && stOk.attempts >= 2 && stOk.lastOkAt > 0,
      stOk
    );
    check(
      'D2：恢复了就真的把第四代写下去了',
      readDbFile(dbFile).records.some((r) => JSON.parse(r.data).name === '第四代')
    );
    if (!skipIfFileBacked('D1：.prev 仍留着上一次完整库（出事了能回滚）', '文件型驱动没有整库写盘，改用 WAL 保证崩溃安全')) check('D1：.prev 仍留着上一次完整库（出事了能回滚）', fs.existsSync(dbFile + '.prev') && readDbFile(dbFile + '.prev').records.length >= 1);
    store.close();
  }

  /* ================================================================== *
   * 7. D3 LIMIT 5000 不再被当全集
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'd3');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    const N = 5001; // 比 LIST_LIMIT 多一条，才验得出「截断」
    seedMany(dbFile, 'sqls', N);
    await store.init(dir);

    const page = store.listPage('sqls');
    check('D3：listPage().total 是**真数**（不受 LIMIT 影响）', page.total === N, page.total);
    check('D3：items 只给前 5000 条', page.items.length === store.LIST_LIMIT, page.items.length);
    check('D3：truncated = 被截断了（false 才代表 items 是全集）', page.truncated === true, page.truncated);

    const arr = store.list('sqls');
    check('D3：list() 仍是数组（40 处老调用方 / demo.js 不用改）', Array.isArray(arr) && arr.length === store.LIST_LIMIT, { isArray: Array.isArray(arr), len: arr.length });
    check('D3：list().total 也是真数（元信息挂在数组上）', arr.total === N, arr.total);
    check('D3：list().truncated 也有', arr.truncated === true, arr.truncated);
    check('D3：元信息是非枚举的（JSON.stringify 结果和以前一模一样）', JSON.stringify(arr).indexOf('"total"') < 0 && JSON.stringify(arr).slice(0, 1) === '[');

    // 过滤条件也要跟着生效（total 用的是同一条 WHERE）
    const filtered = store.listPage('sqls', { keyword: '记录50' });
    check('D3：带 keyword 时 total 也是过滤后的真数', filtered.total === filtered.items.length && filtered.truncated === false, {
      total: filtered.total,
      items: filtered.items.length
    });
    store.close();
  }

  /* ================================================================== *
   * 8. D4 / T9：每日备份「成功才写 lastBackup」，失败下次会重试
   *
   * T9 的原话是「lastBackup 至今零断言，一句会说谎的承诺没有测试盯着」。
   * 这里把两条都钉住：
   *   备份成功  → 写 lastBackup（今天已备份，不重复备份）
   *   备份失败  → **不写**，并且下一次 tick 会真的重试（不是永远放弃）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'daily');
    fs.mkdirSync(dir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const daily = () => fs.readdirSync(path.join(dir, 'backups')).filter((f) => /^data-\d{4}-\d{2}-\d{2}/.test(f));

    const info = await store.init(dir);
    check('T9：init 成功备份后写了 lastBackup（今天已备份）', store.getMeta('lastBackup') === today, store.getMeta('lastBackup'));
    check('T9：init 返回的 backupFile 真的存在', !!info.backupFile && fs.existsSync(info.backupFile), info.backupFile);
    check('D4：启动时已装上每小时巡检定时器（不再只在启动跑一次）', typeof store.dailyBackupTick === 'function');

    // 备份失败桩：copyFileSync 直接抛（等价于 backups 目录只读 / 磁盘满）
    const origCopy = fs.copyFileSync;
    store.setMeta('lastBackup', null); // 模拟「今天还没备份」
    const before = daily().length;
    fs.copyFileSync = () => {
      const e = new Error('EPERM: 备份目录不可写（测试桩）');
      e.code = 'EPERM';
      throw e;
    };
    const failedTick = store.dailyBackupTick();
    fs.copyFileSync = origCopy;

    check('T9：备份失败时 tick 报 ok=false', failedTick && failedTick.ok === false, failedTick);
    check('T9：备份失败**不写** lastBackup（不会假装今天备份过）', store.getMeta('lastBackup') === null, store.getMeta('lastBackup'));
    check('T9：备份失败时确实没有新备份文件', daily().length === before, daily().length);

    const retryTick = store.dailyBackupTick();
    check('T9：下一次巡检会重试并成功（不是永远放弃）', retryTick && retryTick.ok === true && !!retryTick.file && fs.existsSync(retryTick.file), retryTick);
    check('T9：重试成功后 lastBackup 才写上', store.getMeta('lastBackup') === today, store.getMeta('lastBackup'));
    check('D4：同一天再 tick 不重复备份（already-today）', store.dailyBackupTick().skipped === 'already-today');

    /* ---- D5：backup:now 必须先 flush 未决写入 ---- */
    store.save({ collection: 'sqls', data: { name: '刚保存还没落盘', sql: 'select 9' }, tags: [] });
    check(
      'D5：save 之后磁盘上确实还没有这条（400ms 防抖没到）',
      !readDbFile(path.join(dir, 'data.db')).records.some((r) => JSON.parse(r.data).name === '刚保存还没落盘')
    );
    const flushed = store.flushPersist();
    check('D5：flushPersist 成功', flushed.ok === true, flushed);
    check(
      'D5：flush 之后磁盘上有了这条',
      readDbFile(path.join(dir, 'data.db')).records.some((r) => JSON.parse(r.data).name === '刚保存还没落盘')
    );
    const bkFile = store.backup();
    check('D5：backup:now 的产物包含调用前最后一次保存（备份不再是 400ms 前的快照）', !!bkFile && readDbFile(bkFile).records.some((r) => JSON.parse(r.data).name === '刚保存还没落盘'), bkFile);

    /* ---- D6：data-before-* / data-corrupt-* 有界 ---- */
    const backupsDir = path.join(dir, 'backups');
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(backupsDir, 'data-before-restore-2020-01-01-00-00-' + String(i).padStart(2, '0') + '.db'), 'x');
    }
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(backupsDir, 'data-corrupt-2020-01-01-00-00-' + String(i).padStart(2, '0') + '.db'), 'x');
    }
    store.pruneSafetyBackups();
    const countPrefix = (p) => fs.readdirSync(backupsDir).filter((f) => f.indexOf(p) === 0 && f.endsWith('.db')).length;
    check('D6：data-before-* 收到 10 份（以前永不清理、无界增长）', countPrefix('data-before-') === 10, countPrefix('data-before-'));
    check('D6：data-corrupt-* 收到 10 份', countPrefix('data-corrupt-') === 10, countPrefix('data-corrupt-'));
    check('D6：每日备份不受安全副本策略影响', countPrefix('data-') - countPrefix('data-before-') - countPrefix('data-corrupt-') >= 1);

    const cleared = store.clearBackups();
    check(
      'D6：clearBackups 是「清空整个备份目录」，并把安全副本一起算进计数（语义写清）',
      cleared.removed >= 20 && cleared.safety >= 20 && cleared.daily >= 1,
      cleared
    );
    check('D6：清完备份目录里没有 .db 了', fs.readdirSync(backupsDir).filter((f) => /\.db(\.tmp)?$/.test(f)).length === 0);
    store.close();
  }

  /* ================================================================== *
   * 9. T10 clearLocalData 的计时器竞态
   *
   * 代码里自己写着「这是这块最容易出的事故」：清库之后，一个迟到的写盘
   * 把内存里的旧数据又写回磁盘 → 界面上「清空了又自己回来」。
   * 现在有两条迟到路径都要测：400ms 防抖 和 写盘失败的退避重试。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'clear-race');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);
    store.save({ collection: 'sqls', data: { name: '清库前的旧数据', sql: 'select 1' }, tags: [] });
    const res = store.clearLocalData();
    check('T10：清库返回删掉的数据库文件', Array.isArray(res.removed) && res.removed.length >= 1, res);
    check('T10：清库后 pending 立刻归零（没有未决写盘）', store.getPersistState().pending === false, store.getPersistState());
    await sleep(700); // 等过 400ms 防抖窗口
    check('T10：过了防抖窗口，旧数据没有自己回来（内存）', store.listPage('sqls').total === 0, store.listPage('sqls').total);
    check('T10：过了防抖窗口，旧数据没有自己回来（磁盘）', readDbFile(path.join(dir, 'data.db')).records.length === 0);

    // 第二条迟到路径：写盘失败排了个 1s 的退避重试，清库必须把它也取消
    const sizeNow2 = fs.statSync(path.join(dir, 'data.db')).size;
    store.save({ collection: 'sqls', data: { name: '会失败的一代', sql: 'select 2' }, tags: [] });
    const restoreFull2 = installDiskFullStub(Math.floor(sizeNow2 / 2));
    let perr = null;
    try {
      store.persist();
    } catch (e) {
      perr = e;
    }
    restoreFull2();
    if (!skipIfFileBacked('T10：先造出一次写盘失败（退避重试定时器已排上）', '文件型驱动没有整库写盘，改用 WAL 保证崩溃安全')) check('T10：先造出一次写盘失败（退避重试定时器已排上）', !!perr && store.getPersistState().ok === false, perr && perr.code);
    store.clearLocalData();
    await sleep(1300); // 超过 1s 的第一档退避
    check('T10：清库会取消退避重试，旧数据不会被迟到写盘写回来', store.listPage('sqls').total === 0 && readDbFile(path.join(dir, 'data.db')).records.length === 0, store.listPage('sqls').total);
    store.close();
  }

  /* ================================================================== *
   * 10. D7 restoreFrom：失败时内存与磁盘**必须一致**（要么全成，要么都没动）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'd7');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    seedDb(dbFile, { version: REAL_VERSION, records: [{ id: 'old-A', collection: 'sqls', title: '旧库记录', data: { name: '旧库记录', sql: 'select 1' } }] });
    await store.init(dir);
    check('D7 前置：旧库读得到', !!store.get('old-A'));

    const foreign = path.join(tmpRoot, 'd7-foreign.db');
    seedDb(foreign, { version: REAL_VERSION, records: [{ id: 'new-B', collection: 'sqls', title: '新库记录', data: { name: '新库记录', sql: 'select 2' } }] });

    // 让**候选库写盘**那一步失败（恢复开始时的 flush 放行）：必须变成「什么都没发生」
    const restoreFull3 = installFailAfterCalls(1);
    let rerr = null;
    try {
      store.restoreFrom(foreign);
    } catch (e) {
      rerr = e;
    }
    restoreFull3();

    if (!skipIfFileBacked('D7：写盘失败 → 抛 RESTORE_PERSIST_FAILED（不是「已装上」）', '文件型驱动没有整库写盘，改用 WAL 保证崩溃安全')) check('D7：写盘失败 → 抛 RESTORE_PERSIST_FAILED（不是「已装上」）', !!rerr && rerr.code === 'RESTORE_PERSIST_FAILED', rerr && rerr.code);
    if (!skipIfFileBacked('D7：内存库仍是旧库（没有内存新盘旧）', '文件型驱动没有整库写盘，改用 WAL 保证崩溃安全')) check('D7：内存库仍是旧库（没有内存新盘旧）', !!store.get('old-A') && !store.get('new-B'));
    if (!skipIfFileBacked('D7：磁盘上也仍是旧库', '文件型驱动没有整库写盘，改用 WAL 保证崩溃安全')) check('D7：磁盘上也仍是旧库', readDbFile(dbFile).records.some((r) => r.id === 'old-A') && !readDbFile(dbFile).records.some((r) => r.id === 'new-B'));

    // 恢复写盘能力后，同一份外来库必须能成功装上（说明失败只是写盘那次）
    const okAgain = store.restoreFrom(foreign);
    check('D7：写盘恢复后能正常恢复（内存换新库）', !!okAgain && !!store.get('new-B') && !store.get('old-A'), okAgain && okAgain.fromVersion);
    check('D7：磁盘上也是新库（两边一致）', readDbFile(dbFile).records.some((r) => r.id === 'new-B'));
    store.close();
  }

  /* ================================================================== *
   * 11. M3 一条坏 data 不能让关键字搜索整表挂
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'm3');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    seedDb(dbFile, {
      version: REAL_VERSION,
      records: [
        { id: 'good-1', collection: 'sites', title: '好站点', data: { name: '好站点', url: 'https://good.test.local', accounts: [] } },
        { id: 'bad-1', collection: 'sites', title: '坏行', data: { name: '坏行', accounts: [] } }
      ]
    });
    // 把其中一条的 data 改成非法 JSON（模拟半截写入 / 手工改坏）
    corruptDataRow(dbFile, 'bad-1', '"not-json{{{');
    await store.init(dir);
    check('M3：坏 data 的行还在库里（不删用户数据）', !!store.get('bad-1'));

    let serr = null;
    let page = null;
    try {
      // sites 的搜索表达式里有 json_set（密码字段置空），旧实现遇到坏 JSON 直接抛 malformed JSON
      page = store.listPage('sites', { keyword: 'good.test.local' });
    } catch (e) {
      serr = e;
    }
    check('M3：有关键字搜索不再因坏行抛错', !serr, serr && serr.message);
    check('M3：好行照常搜得到', !!page && page.items.some((r) => r.id === 'good-1'), page && page.items.map((r) => r.id));
    let noThrow = true;
    try {
      store.listPage('sites', { keyword: 'accounts' });
    } catch (e) {
      noThrow = false;
    }
    check('M3：搜密码字段名也不炸（坏行走退化的原文匹配）', noThrow);
    store.close();
  }

  /* ================================================================== *
   * 12. M8 save() 不再静默新建 / 不再跨集合改错记录；D10 乐观锁；D12 导入
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'm8');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);
    const a = store.save({ collection: 'sqls', data: { name: 'A', sql: 'select 1' }, tags: [] });

    /* ---- M8-1：传了不存在的 id ---- */
    let e1 = null;
    try {
      store.save({ id: 'r_does_not_exist', collection: 'sqls', data: { name: '幽灵' }, tags: [] });
    } catch (e) {
      e1 = e;
    }
    check('M8：传了库里没有的 id → RECORD_NOT_FOUND（不再静默新建）', !!e1 && e1.code === 'RECORD_NOT_FOUND', e1 && e1.code);
    check('M8：也没有偷偷用这个 id 建一条', store.get('r_does_not_exist') === null);

    const created = store.save({ id: 'r_keep_id', collection: 'sqls', data: { name: '保 id 新建' }, tags: [], allowCreate: true });
    check('M8：allowCreate:true 时才按给定 id 新建（importAll 保 id 靠它）', !!created && created.id === 'r_keep_id', created && created.id);

    /* ---- M8-2：id 跨集合 ---- */
    let e2 = null;
    try {
      store.save({ id: a.id, collection: 'sites', data: { name: '错集合' }, tags: [] });
    } catch (e) {
      e2 = e;
    }
    check('M8：id 属于别的集合 → COLLECTION_MISMATCH', !!e2 && e2.code === 'COLLECTION_MISMATCH', e2 && e2.code);
    check('M8：被拒绝时原记录一个字节都没动', store.get(a.id).data.name === 'A', store.get(a.id).data);

    /* ---- D10：乐观锁 ---- */
    const fresh = store.get(a.id);
    /**
     * 等一下再写（v0.73.3 修 flaky，位置很关键）。
     *
     * 乐观锁比的是 `updated_at`，而它是 **Date.now() 毫秒精度**。
     * 必须保证「下一次写入的时间戳」严格晚于「刚读到的 updated_at」，
     * 否则两者落在同一毫秒时：
     *   base(T0) === existing.updated_at(T1)  → 判不出冲突
     *   → 后面读 conflict.current 直接崩（或 3 条连锁断言全挂）
     *
     * ⚠️ 等待要放在 get() 之后、第一次 save() **之前**：
     * 放中间（save 之后）没用 —— 第一次 save 可能已经和 get 同毫秒，
     * 那 updated_at 根本没推进，基线仍然是它自己。
     */
    await new Promise((r) => setTimeout(r, 3));
    const first = store.save({ id: a.id, collection: 'sqls', data: { name: 'A2' }, tags: [], baseUpdatedAt: fresh.updated_at });
    check('D10：baseUpdatedAt 与库里一致 → 正常保存', !!first && first.data.name === 'A2', first && first.data);
    const conflict = store.save({ id: a.id, collection: 'sqls', data: { name: 'A3' }, tags: [], baseUpdatedAt: fresh.updated_at });
    check('D10：baseUpdatedAt 过期 → 返回 conflict:true + current', !!conflict && conflict.conflict === true && !!conflict.current, conflict && Object.keys(conflict));
    check('D10：冲突时把库里当前的值给回去（界面能展示差异）', !!conflict && !!conflict.current && conflict.current.data.name === 'A2', conflict && conflict.current && conflict.current.data);
    check('D10：冲突时没有写库', store.get(a.id).data.name === 'A2');
    const noBase = store.save({ id: a.id, collection: 'sqls', data: { name: 'A4' }, tags: [] });
    check('D10：不传 baseUpdatedAt = 保持旧行为（向后兼容）', !!noBase && noBase.data.name === 'A4', noBase && noBase.data);

    /* ---- D12：导入去重 + 原子性 ---- */
    const payload = {
      records: [
        { collection: 'sqls', data: { name: '导入甲', sql: 'select 1' } },
        { collection: 'sqls', data: { name: '导入乙', sql: 'select 2' } }
      ]
    };
    const beforeCount = store.listPage('sqls').total;
    const imp1 = store.importAll(payload, null);
    check('D12：首次导入 2 条、没有判重命中', imp1.imported === 2 && imp1.duplicated === 0, imp1);
    check('D12：库里真的多了 2 条', store.listPage('sqls').total === beforeCount + 2, store.listPage('sqls').total);

    const imp2 = store.importAll(payload, null);
    check('D12：同一份文件再导一次不再翻倍（duplicated=2）', imp2.duplicated === 2 && imp2.imported === 2, imp2);
    check('D12：库里条数没变（这是「重复导入翻倍」的根治）', store.listPage('sqls').total === beforeCount + 2, store.listPage('sqls').total);

    // 原子性：中途抛错必须整份回滚（用循环引用造一个必然失败的条目）
    const circular = {};
    circular.self = circular;
    const badPayload = {
      records: [
        { collection: 'sqls', data: { name: '会被回滚的第一条', sql: 'select 1' } },
        { collection: 'sqls', data: { name: '循环引用', circular } }
      ]
    };
    const beforeBad = store.listPage('sqls').total;
    let e3 = null;
    try {
      store.importAll(badPayload, null);
    } catch (e) {
      e3 = e;
    }
    check('D12：中途失败 → 抛 IMPORT_FAILED（带 code）', !!e3 && e3.code === 'IMPORT_FAILED', e3 && e3.code);
    check('D12：失败后库里没有留下半份数据（事务回滚）', store.listPage('sqls').total === beforeBad, store.listPage('sqls').total);
    store.close();
  }

  /* ================================================================== *
   * 13. D8 版本降级保护（旧程序不许打开新库）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'd8');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    seedDb(dbFile, { version: REAL_VERSION + 5, records: [{ id: 'future-1', collection: 'sqls', title: '未来版记录', data: { name: '未来版记录' } }] });
    const before = fs.readFileSync(dbFile);
    let e = null;
    try {
      await store.init(dir);
    } catch (err) {
      e = err;
    }
    check('D8：库的结构版本比程序新 → DB_VERSION_TOO_NEW（带 code）', !!e && e.code === 'DB_VERSION_TOO_NEW', e && e.code);
    check('D8：报错文案说清「启动已中止、数据没动、去升级程序」', !!e && /升级/.test(e.message) && /中止/.test(e.message) && /没有任何改动/.test(e.message), e && e.message);
    check('D8：磁盘上的库一个字节都没被写', fs.readFileSync(dbFile).equals(before));
    check('D8：启动被拦住时把 pid 锁放掉了（不留垃圾锁）', !fs.existsSync(path.join(dir, 'data.db.lock')));
  }

  /* ================================================================== *
   * 14. D13 并发写保护（数据目录 pid 锁）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'lock');
    fs.mkdirSync(dir, { recursive: true });
    const lockFile = path.join(dir, 'data.db.lock');
    await store.init(dir);
    check('D13：init 后写了 pid 锁（pid + 启动时间）', (() => {
      if (!fs.existsSync(lockFile)) return false;
      const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      return Number(info.pid) === process.pid && Number(info.startedAt) > 0;
    })(), fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8'));
    check('D13：store.hasLock() 报持锁', store.hasLock() === true);
    store.close();
    check('D13：close 之后锁被放掉（下次启动不被自己挡住）', !fs.existsSync(lockFile));

    // 陈旧锁（pid 已死）→ 直接接管
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, startedAt: 1, touchedAt: 1 }));
    const info = await store.init(dir);
    check('D13：陈旧锁（进程已死）视为可接管，能正常启动', !!info && store.hasLock() === true, info && info.locked);

    // 活锁（另一个活着的 pid）→ DB_LOCKED
    const other = process.ppid || 0;
    if (other > 0) {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: other, startedAt: Date.now(), touchedAt: Date.now() }));
      let le = null;
      try {
        await store.init(dir);
      } catch (err) {
        le = err;
      }
      check('D13：目录被另一个活进程占着 → DB_LOCKED（带 code）', !!le && le.code === 'DB_LOCKED', le && le.code);
      check('D13：DB_LOCKED 的文案点名了占用 pid 和锁文件位置', !!le && String(le.message).indexOf(String(other)) >= 0 && String(le.message).indexOf('data.db.lock') >= 0, le && le.message);
      fs.unlinkSync(lockFile);
    }
  }

  /* ================================================================== *
   * 15. D11：persist() 在事务里必须被**明确拒绝**（不是靠注释约定）
   *
   * 背景（评审报告 D11）：sql.js 在事务里 export() 会抛
   * 「Unable to export: SQLite is busy or locked...」，既没 code 也说不清源头，
   * 而 Database 上根本没有 inTransaction 属性（实测 undefined）。
   * 现在 store 自己记账，persist() 在事务里直接抛 PERSIST_IN_TRANSACTION。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'd11');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);
    store.save({ collection: 'sqls', data: { name: 'D11 事务外' }, tags: [] });

    check(
      'D11：store 暴露事务原语（withTransaction / inTransaction）',
      typeof store.withTransaction === 'function' && typeof store.inTransaction === 'function'
    );
    check('D11：事务外 inTransaction() = false', store.inTransaction() === false);

    let inTxFlag = null;
    let persistErr = null;
    try {
      store.withTransaction(() => {
        inTxFlag = store.inTransaction();
        // 事务里先做一次真实写入：它必须跟着回滚一起消失
        store.save({ collection: 'sqls', data: { name: '事务里写的（应回滚）' }, tags: [] });
        store.persist(); // ← 这一行就是 D11 要钉住的语义
      });
    } catch (e) {
      persistErr = e;
    }

    check('D11：事务里 inTransaction() = true', inTxFlag === true, inTxFlag);
    check(
      'D11：事务里调 persist() → 抛 PERSIST_IN_TRANSACTION（带 code）',
      !!persistErr && persistErr.code === 'PERSIST_IN_TRANSACTION',
      persistErr && (persistErr.code || String(persistErr.message))
    );
    check(
      'D11：错误文案说清「不能在事务里导出整库」',
      !!persistErr && /persist\(\)/.test(String(persistErr.message)) && /事务/.test(String(persistErr.message)),
      persistErr && persistErr.message
    );
    check(
      'D11：被拒后整笔事务回滚（事务里那条没落库）',
      !store.list('sqls').some((r) => r.data.name === '事务里写的（应回滚）'),
      store.list('sqls').map((r) => r.data.name)
    );
    check('D11：回滚后 inTransaction() 回到 false（账本没漏）', store.inTransaction() === false);
    check(
      'D11：这次拒绝没有污染写盘状态（不是磁盘故障，不该报「写盘失败」）',
      store.getPersistState().lastError === '' || store.getPersistState().ok === true,
      store.getPersistState()
    );

    let persistOk = true;
    try {
      store.persist();
    } catch (e) {
      persistOk = false;
    }
    check('D11：事务外 persist 照常能写盘（没把写盘弄坏）', persistOk);

    store.withTransaction(() => store.save({ collection: 'sqls', data: { name: 'D11 事务提交' }, tags: [] }));
    check('D11：正常事务提交后数据在（事务不是假动作）', store.list('sqls').some((r) => r.data.name === 'D11 事务提交'));

    // 嵌套事务：内层跟随外层，不该抛「cannot start a transaction within a transaction」
    let nestErr = null;
    try {
      store.withTransaction(() => {
        store.withTransaction(() => store.save({ collection: 'sqls', data: { name: '嵌套事务' }, tags: [] }));
        store.persist(); // 内层出来了但外层还没提交 → 仍然要拒
      });
    } catch (e) {
      nestErr = e;
    }
    check('D11：嵌套事务不炸（内层跟随外层），但里层出来仍不许 persist', !!nestErr && nestErr.code === 'PERSIST_IN_TRANSACTION', nestErr && nestErr.code);
    check('D11：嵌套事务回滚后那条也没落库', !store.list('sqls').some((r) => r.data.name === '嵌套事务'));
    store.close();
  }

  /* ================================================================== *
   * 16. data:import 的失败路径（评审报告 §3.3 P2）
   *
   * 原来的问题：读文件没有 try/catch、没有大小上限、坏 JSON 只说「不合法」。
   * 现在三条都要给**带 code 的中文失败结果**，并且超限时指出上限与替代做法。
   * 这里直接接 ipc-records 的 handler（桩 dialog 给文件路径），不启动 main.js。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'import');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);

    const ipcRecords = require(path.join(proj, 'electron', 'ipc', 'ipc-records.js'));
    const LIMIT = ipcRecords.IMPORT_MAX_BYTES;
    check('data:import：上限写成常量并导出（64 MB，测试与界面共用同一个数）', LIMIT === 64 * 1024 * 1024, LIMIT);

    const importHandlers = {};
    const picked = { file: '' };
    ipcRecords.register({
      handle: (ch, fn) => {
        importHandlers[ch] = fn;
      },
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [picked.file] }),
        showSaveDialog: async () => ({ canceled: true })
      },
      shell: { openPath: async () => '' },
      app: { getPath: () => dir },
      store,
      path,
      fs,
      getWindow: () => null,
      getSettings: () => ({}),
      loadSettings: () => {},
      publicSettings: () => ({}),
      assertUnlocked: () => {},
      assertPathIn: () => null,
      rememberPicked: () => {},
      isLocked: () => false
    });
    const importFile = (f) => {
      picked.file = f;
      return importHandlers['data:import']({}, { collection: null });
    };
    const beforeTotal = store.listPage('sqls').total;

    /* ---- ① 文件不存在 ---- */
    const missing = await importFile(path.join(dir, '没有这个文件-' + Date.now() + '.json'));
    check('data:import：文件不存在 → {ok:false, code:IMPORT_READ_FAILED}（不再裸抛）', !!(missing && missing.ok === false && missing.code === 'IMPORT_READ_FAILED'), missing);
    check('data:import：读不到时的文案是中文且点了原因', /读不到/.test(String(missing && missing.message)) && /移动|删除/.test(String(missing && missing.message)), missing && missing.message);

    /* ---- ② 超过 64 MB ---- */
    const big = path.join(dir, '超大.json');
    fs.writeFileSync(big, '');
    // 稀疏文件：体积确实超限，又不真的占 64 MB 磁盘
    fs.truncateSync(big, LIMIT + 1);
    const tooBig = await importFile(big);
    check('data:import：超过 64 MB → code=IMPORT_TOO_LARGE', !!(tooBig && tooBig.ok === false && tooBig.code === 'IMPORT_TOO_LARGE'), tooBig && tooBig.code);
    check(
      'data:import：超限文案给出中文原因 + 上限数字',
      /超过导入上限 64 MB/.test(String(tooBig && tooBig.message)) && /内存/.test(String(tooBig && tooBig.message)),
      tooBig && tooBig.message
    );
    check('data:import：超限时没读没写（库里一条都没多）', store.listPage('sqls').total === beforeTotal, store.listPage('sqls').total);

    /* ---- ③ 坏 JSON（要能指到大致位置）---- */
    const badJson = path.join(dir, '坏JSON.json');
    fs.writeFileSync(badJson, '{\n  "records": [\n    {"collection": "sqls",}\n  ]\n}', 'utf8');
    const bad = await importFile(badJson);
    check('data:import：坏 JSON → code=IMPORT_BAD_JSON', !!(bad && bad.ok === false && bad.code === 'IMPORT_BAD_JSON'), bad && bad.code);
    check(
      'data:import：坏 JSON 指出大致位置（第 3 行）',
      /第 3 行第 \d+ 列/.test(String(bad && bad.message)),
      bad && bad.message
    );
    check('data:import：坏 JSON 的文案带一段出错位置的原文', /原文：/.test(String(bad && bad.message)), bad && bad.message);
    check('data:import：坏 JSON 没有往库里写半份数据', store.listPage('sqls').total === beforeTotal, store.listPage('sqls').total);

    /* ---- ④ 加固不能把正常路径拦死 ---- */
    const good = path.join(dir, '正常.json');
    fs.writeFileSync(
      good,
      JSON.stringify({ records: [{ collection: 'sqls', data: { name: '导入正常甲', sql: 'select 1' } }] }),
      'utf8'
    );
    const goodRes = await importFile(good);
    check('data:import：正常小文件照样导入成功（加固没把功能拦死）', !!(goodRes && goodRes.ok === true && goodRes.imported === 1), goodRes);
    check('data:import：正常路径确实写进了库', store.listPage('sqls').total === beforeTotal + 1, store.listPage('sqls').total);

    /* ---- ⑤ 位置解析的纯函数自检（老 Node 只给 position 时也要能算行列）---- */
    check(
      'data:import：jsonErrorPosition 能把 position 翻成行列',
      /第 1 行第 8 列/.test(ipcRecords.jsonErrorPosition(new Error('Expected property name in JSON at position 7'), '{"a":1,}')),
      ipcRecords.jsonErrorPosition(new Error('Expected property name in JSON at position 7'), '{"a":1,}')
    );
    check(
      'data:import：定位不到时不编造位置（返回空串）',
      ipcRecords.jsonErrorPosition(new Error('Unexpected end of JSON input'), '{"a"') === '',
      ipcRecords.jsonErrorPosition(new Error('Unexpected end of JSON input'), '{"a"')
    );
    store.close();
  }

  /* ================================================================== *
   * 17. 写库前的字节闸（说明书 §5.3）+ 库体积统计
   *
   * 背景：sql.js 是纯内存库，persist() 每次都是「全量导出 + 整文件重写」。
   * 一条 5 MB 的响应体入库之后，之后每一次保存（哪怕只改一个标签）都要
   * 导出并重写整个库 —— 库到 200 MB 时一次保存就是秒级阻塞，而且不可逆。
   * 原来代码里**一条护栏都没有**，§5.3 那句话纯靠约定。
   *
   * 这一节要钉住四件事：
   *   ① 单条 / 单字段超限 → 抛带 code 的错误，且**库里一条都没多**（不是只看抛错）；
   *   ② 正常的头部 / 多账号 / 长标题 / 恰好到阈值的 body 照旧能存（别把功能拦死）；
   *   ③ 导入（保 id 那条路径）也过闸，不能绕过；
   *   ④ app:info 带库体积统计，空库和有数据两种情况下数值都合理。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'size-gate');
    fs.mkdirSync(dir, { recursive: true });
    const dbFile = path.join(dir, 'data.db');
    await store.init(dir);
    store.flushPersist(); // 起点：没有未落盘的改动，后面好判「被拒时什么都没排上」

    /* ---- 17.1 阈值与「拦谁」：一处定义，按字段类型推导 ---- */
    check(
      '字节闸：单条上限 1 MB / 单字段上限 256 KB 写成常量并导出（前端与测试共用同一组数）',
      store.RECORD_MAX_BYTES === 1024 * 1024 && store.RECORD_TEXT_FIELD_MAX_BYTES === 256 * 1024,
      { record: store.RECORD_MAX_BYTES, field: store.RECORD_TEXT_FIELD_MAX_BYTES }
    );

    const apiTextKeys = store.largeTextFieldsOf('apis').map((f) => f.key);
    const mustCover = ['body', 'respExample', 'respSchema', 'reqSchema', 'headers', 'summary', 'myNote', 'note'];
    check(
      '字节闸：apis 被拦的字段覆盖 body / 响应示例 / schema / 头部（按 type=code|textarea 推的，不是手写清单）',
      mustCover.every((k) => apiTextKeys.indexOf(k) >= 0),
      apiTextKeys
    );
    check(
      '字节闸：sqls 的 sql（代码）也在闸内',
      store.largeTextFieldsOf('sqls').some((f) => f.key === 'sql'),
      store.largeTextFieldsOf('sqls').map((f) => f.key)
    );
    check(
      '字节闸：accounts / elements 这类结构化字段不受 256 KB 单字段闸约束（多账号、大页面不该被拦）',
      !store.largeTextFieldsOf('sites').some((f) => f.key === 'accounts') &&
        !store.largeTextFieldsOf('pages').some((f) => f.key === 'elements'),
      { sites: store.largeTextFieldsOf('sites').map((f) => f.key), pages: store.largeTextFieldsOf('pages').map((f) => f.key) }
    );

    /* ---- 17.2 单字段超 256 KB：抛错 + 什么都没写 ---- */
    const marker = 'ZZ_BIG_BODY_MARKER';
    const bigBody = marker + 'x'.repeat(300 * 1024); // 300 KB > 256 KB
    let eField = null;
    try {
      store.save({
        collection: 'apis',
        data: { name: '大 Body 接口', url: 'https://size.test.local/api', body: bigBody },
        tags: []
      });
    } catch (e) {
      eField = e;
    }
    check('字节闸：单字段超 256 KB → RECORD_FIELD_TOO_LARGE（带 code）', !!eField && eField.code === 'RECORD_FIELD_TOO_LARGE', eField && eField.code);
    check(
      '字节闸：文案里点名是哪个字段（「Body」）',
      !!eField && /「Body」/.test(String(eField.message)) && eField.field === 'body',
      eField && eField.message
    );
    check(
      '字节闸：文案带实测字节数与阈值（不是只说「太大了」）',
      !!eField &&
        String(eField.message).indexOf(String(Buffer.byteLength(bigBody, 'utf8'))) >= 0 &&
        String(eField.message).indexOf(String(256 * 1024)) >= 0 &&
        /KB/.test(String(eField.message)),
      eField && eField.message
    );
    check(
      '字节闸：err.bytes / err.limitBytes 是结构化字段（前端不用解析中文）',
      !!eField && eField.bytes === Buffer.byteLength(bigBody, 'utf8') && eField.limitBytes === 256 * 1024,
      eField && { bytes: eField.bytes, limitBytes: eField.limitBytes }
    );
    // 关键一条：不是「抛了错就算」——要证明库里真的没有这条
    check('字节闸：被拒后内存库里一条都没有（不是先写后报错）', store.listPage('apis').total === 0, store.listPage('apis').total);
    check(
      '字节闸：被拒后没有任何未落盘的改动（连 400ms 防抖都没排上）',
      store.getPersistState().pending === false,
      store.getPersistState()
    );

    /* ---- 17.3 单条超 1 MB（每个字段都不超）：RECORD_TOO_LARGE ---- */
    const chunk = (c) => c + 'y'.repeat(200 * 1024); // 每个字段 200 KB < 256 KB
    const fatData = {
      name: '总量超限接口',
      url: 'https://size.test.local/fat',
      params: chunk('p'),
      paramTable: chunk('q'),
      reqSchema: chunk('r'),
      respSchema: chunk('s'),
      respExample: chunk('t'),
      body: chunk('u')
    };
    let eTotal = null;
    try {
      store.save({ collection: 'apis', data: fatData, tags: [] });
    } catch (e) {
      eTotal = e;
    }
    check('字节闸：单条超 1 MB → RECORD_TOO_LARGE（每个字段都没超 256 KB 也拦）', !!eTotal && eTotal.code === 'RECORD_TOO_LARGE', eTotal && eTotal.code);
    check(
      '字节闸：总量超限的文案也带实测字节数与阈值',
      !!eTotal &&
        String(eTotal.message).indexOf(String(eTotal.bytes)) >= 0 &&
        String(eTotal.message).indexOf(String(1024 * 1024)) >= 0 &&
        eTotal.bytes > 1024 * 1024,
      eTotal && eTotal.message
    );
    check('字节闸：总量被拒的记录同样没进内存库', store.listPage('apis').total === 0, store.listPage('apis').total);

    /* ---- 17.4 正常大小照旧能存：长标题 / 多账号 / 恰好到阈值的 body ---- */
    const edgeBody = 'z'.repeat(256 * 1024); // 正好等于上限：不许拦
    const edge = store.save({
      collection: 'apis',
      data: { name: '恰好 256KB 的 Body', url: 'https://size.test.local/edge', body: edgeBody },
      tags: []
    });
    check('字节闸：恰好等于 256 KB 的 body 能存（阈值是「超过才拦」）', !!edge && String(edge.data.body).length === 256 * 1024, edge && edge.id);

    const longTitle = '长标题-' + '标题'.repeat(50);
    const manyAccounts = [];
    for (let i = 0; i < 50; i++) {
      manyAccounts.push({ label: '账号' + i, account: 'user' + i, password: 'pwd-' + i, role: ['test'], isDefault: i === 0 });
    }
    const siteRec = store.save({
      collection: 'sites',
      data: { name: longTitle, url: 'https://size.test.local/site', env: ['test'], accounts: manyAccounts, note: '多账号站点' },
      tags: ['大账号']
    });
    check(
      '字节闸：长标题 + 50 个账号的站点照旧能存（账号列表不按 256 KB 单字段卡）',
      !!siteRec && (siteRec.data.accounts || []).length === 50 && siteRec.data.name === longTitle,
      siteRec && { accounts: (siteRec.data.accounts || []).length, title: siteRec.data.name }
    );
    check('字节闸：多账号的密码照常加密（没为了过闸去动加密）', !!siteRec && siteRec.data.accounts[0].password === 'pwd-0');

    /* ---- 17.5 「没落库」的硬证据：落盘文件里既没有那条记录，也没有它的内容 ---- */
    store.flushPersist();
    const diskAfterGate = readDbFile(dbFile);
    const diskNames = diskAfterGate.records.map((r) => {
      try {
        return JSON.parse(r.data).name;
      } catch (e) {
        return '';
      }
    });
    check(
      '字节闸：落盘的库里没有「大 Body 接口」（被拒的那条一个字节都没进磁盘）',
      diskNames.indexOf('大 Body 接口') < 0,
      diskNames
    );
    check('字节闸：落盘的库里也没有「总量超限接口」', diskNames.indexOf('总量超限接口') < 0, diskNames);
    check('字节闸：整个库文件里都搜不到被拒内容的标记串', diskAfterGate.raw.indexOf(marker) < 0);
    check(
      '字节闸：能存的那两条确实在磁盘上（证明前面「没有」不是因为写盘没跑）',
      diskNames.indexOf('恰好 256KB 的 Body') >= 0 && diskNames.indexOf(longTitle) >= 0,
      diskNames
    );

    /* ---- 17.6 导入那条路径也要过闸（它不走 save()，保 id 要自己 INSERT） ---- */
    const beforeImport = store.listPage('apis').total;
    const bigImport = {
      records: [
        { id: 'r_import_big_body', collection: 'apis', data: { name: '导入进来的大 Body', url: 'https://size.test.local/imp', body: bigBody } }
      ]
    };
    let eImport = null;
    try {
      store.importAll(bigImport, null);
    } catch (e) {
      eImport = e;
    }
    check(
      '字节闸：导入（保 id 路径）也会被拦，不能绕过闸门',
      !!eImport && eImport.code === 'RECORD_FIELD_TOO_LARGE',
      eImport && (eImport.code || eImport.message)
    );
    check(
      '字节闸：导入被拒后库里没有这条（整份导入回滚）',
      store.get('r_import_big_body') === null && store.listPage('apis').total === beforeImport,
      store.listPage('apis').total
    );

    /* ---- 17.7 dbStats：轻量统计（不导出整库、不扫 data） ---- */
    const st1 = store.dbStats();
    check(
      'dbStats：形状 = {bytes, fileBytes, records, trash, collections}',
      st1 &&
        typeof st1.bytes === 'number' &&
        typeof st1.fileBytes === 'number' &&
        typeof st1.records === 'number' &&
        typeof st1.trash === 'number' &&
        st1.collections &&
        typeof st1.collections === 'object',
      st1
    );
    check('dbStats：records 是真数（apis 1 条 + sites 1 条）', st1.records === 2, st1);
    check('dbStats：collections 按集合分开数', st1.collections.apis === 1 && st1.collections.sites === 1, st1.collections);
    check('dbStats：bytes 是正数（page_count × page_size）', st1.bytes > 0, st1.bytes);
    check(
      'dbStats：刚落过盘时 bytes 与 fileBytes 一致（量的是同一份字节，差不超过一页）',
      Math.abs(st1.bytes - st1.fileBytes) <= 4096,
      { bytes: st1.bytes, fileBytes: st1.fileBytes }
    );
    check('dbStats：trash 初始为 0', st1.trash === 0, st1.trash);

    // 软删除一条 → records 少 1、trash 变 1（口径和界面一致：列表不含回收站）
    store.remove(edge.id);
    const st2 = store.dbStats();
    check('dbStats：软删除后 records 减一（1 条）、trash 记 1', st2.records === 1 && st2.trash === 1, st2);
    check(
      'dbStats：回收站里的记录不算进 collections（apis 归零后整个键都不出现）',
      !st2.collections.apis && st2.collections.sites === 1,
      st2.collections
    );

    /**
     * 体积要跟着数据涨：灌到 1 MB 量级才逼得出新数据页。
     * 注意别拿「删了几条」要求体积变小 —— SQLite 只回收页、不缩文件，
     * 想真的瘦下来得 VACUUM（那是另一件事，不在这次范围里）。
     */
    for (let i = 0; i < 150; i++) {
      store.save({ collection: 'sqls', data: { name: '填充' + i, sql: 'select ' + i + ' -- ' + 'x'.repeat(5000) }, tags: [] });
    }
    const st3 = store.dbStats();
    check('dbStats：写入更多数据后 bytes 变大', st3.bytes > st2.bytes, { before: st2.bytes, after: st3.bytes });
    check('dbStats：collections 跟着反映新集合（sqls 150 条）', st3.collections.sqls === 150, st3.collections.sqls);
    store.flushPersist();
    const st4 = store.dbStats();
    check(
      'dbStats：落盘后 bytes 与 fileBytes 再次对齐（内存库和磁盘是同一份字节）',
      Math.abs(st4.bytes - st4.fileBytes) <= 4096 && st4.bytes === st3.bytes,
      { bytes: st4.bytes, fileBytes: st4.fileBytes, beforeFlush: st3.bytes }
    );

    store.close();
  }

  /* ================================================================== *
   * 18. app:info 把库体积报给界面（空库 / 有数据两种）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'appinfo-stats');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);

    const ipcApp = require(path.join(proj, 'electron', 'ipc', 'ipc-app.js'));
    const appHandlers = {};
    ipcApp.register({
      handle: (ch, fn) => {
        appHandlers[ch] = fn;
      },
      app: { getVersion: () => '0.0.0-test' },
      store,
      path,
      getSettings: () => ({}),
      saveSettings: () => {},
      setLocked: () => {},
      isLocked: () => false,
      publicSettings: () => ({}),
      detectJmeter: () => {}
    });

    const emptyInfo = await appHandlers['app:info']({});
    check('app:info：回执里有 dbStats', !!(emptyInfo && emptyInfo.dbStats), emptyInfo && Object.keys(emptyInfo || {}));
    check(
      'app:info：空库时 records=0、trash=0、bytes>0（空库也有表结构页）',
      emptyInfo.dbStats.records === 0 && emptyInfo.dbStats.trash === 0 && emptyInfo.dbStats.bytes > 0,
      emptyInfo.dbStats
    );
    check(
      'app:info：空库的收集为空对象（不是 undefined，前端不用兜）',
      !!emptyInfo.dbStats.collections && typeof emptyInfo.dbStats.collections === 'object' && Object.keys(emptyInfo.dbStats.collections).length === 0,
      emptyInfo.dbStats.collections
    );

    store.save({ collection: 'sqls', data: { name: '设置页显示这条', sql: 'select 1' }, tags: [] });
    // 灌到 1 MB 量级才逼得出新数据页（页是 4 KB 一格地涨，两条小记录不会让 page_count 变）
    for (let i = 0; i < 150; i++) {
      store.save({ collection: 'sqls', data: { name: '设置页填充' + i, sql: 'select ' + i + ' -- ' + 'x'.repeat(5000) }, tags: [] });
    }
    store.flushPersist();
    const filledInfo = await appHandlers['app:info']({});
    check('app:info：有数据时条数对得上', filledInfo.dbStats.records === 151, filledInfo.dbStats);
    check('app:info：有数据时体积比空库大', filledInfo.dbStats.bytes > emptyInfo.dbStats.bytes, {
      empty: emptyInfo.dbStats.bytes,
      filled: filledInfo.dbStats.bytes
    });
    check(
      'app:info：原有的字段没被挤掉（version / dbPath / persistState / backups 都还在）',
      !!filledInfo.version && !!filledInfo.dbPath && !!filledInfo.persistState && Array.isArray(filledInfo.backups),
      Object.keys(filledInfo)
    );
    store.close();
  }

  /* ================================================================== *
   * 19. 前端配合：阈值同源 / 提前拦 / 设置页显示
   * ================================================================== */
  {
    const storeSrc = fs.readFileSync(path.join(proj, 'electron', 'store.js'), 'utf8');
    const formSrc2 = fs.readFileSync(path.join(proj, 'src', 'components', 'RecordForm.tsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(proj, 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
    const appIpcSrc = fs.readFileSync(path.join(proj, 'electron', 'ipc', 'ipc-app.js'), 'utf8');

    /**
     * 阈值只有两处（主进程闸门 + 前端预检），**必须一模一样**。
     * 这条断言就是防漂移的：谁改了其中一处，这里立刻红。
     */
    const decl = (src, name) => new RegExp('const\\s+' + name + '\\s*=\\s*([^;]+);').exec(src);
    const nums = (src, name) => {
      const m = decl(src, name);
      if (!m) return null;
      const v = m[1].split('*').map((x) => Number(x.trim()));
      return v.every((n) => Number.isFinite(n)) ? v.reduce((a, b) => a * b, 1) : null;
    };
    check(
      '前端预检：单条阈值与 electron/store.js 完全一致（防两处漂移）',
      nums(storeSrc, 'RECORD_MAX_BYTES') === nums(formSrc2, 'RECORD_MAX_BYTES') && nums(storeSrc, 'RECORD_MAX_BYTES') === 1024 * 1024,
      { store: nums(storeSrc, 'RECORD_MAX_BYTES'), form: nums(formSrc2, 'RECORD_MAX_BYTES') }
    );
    check(
      '前端预检：单字段阈值与 electron/store.js 完全一致',
      nums(storeSrc, 'RECORD_TEXT_FIELD_MAX_BYTES') === nums(formSrc2, 'RECORD_TEXT_FIELD_MAX_BYTES') &&
        nums(storeSrc, 'RECORD_TEXT_FIELD_MAX_BYTES') === 256 * 1024,
      { store: nums(storeSrc, 'RECORD_TEXT_FIELD_MAX_BYTES'), form: nums(formSrc2, 'RECORD_TEXT_FIELD_MAX_BYTES') }
    );

    check('RecordForm：点保存前先算体积（不是等 IPC 被打回来）', /const sizeProblem = payloadSizeProblem\(conf, payload\)/.test(formSrc2));
    check('RecordForm：体积预检放在 payload 清理之后（账号空行 / 元素空行已经去掉）', formSrc2.indexOf('payloadSizeProblem(conf, payload)') > formSrc2.indexOf('dropEmptyElements'));
    check('RecordForm：预检查只在 code / textarea 字段上判单字段（和后端同一口径）', /f\.type !== 'code' && f\.type !== 'textarea'/.test(formSrc2));
    check('RecordForm：超限时输入时就给提示（tooBigFields 渲染成红字）', /tooBigFields\[f\.key\]/.test(formSrc2) && /超过上限/.test(formSrc2));
    check('RecordForm：提示里说清「多出多少 / 该怎么办」', /多出 \$\{humanBytes\(/.test(formSrc2) && /只留摘要/.test(formSrc2));

    check('ipc-app：app:info 回执里带 dbStats', /dbStats:\s*store\.dbStats\(\)/.test(appIpcSrc));
    check('SettingsPage：显示库体积与条数', /info\.dbStats\.bytes/.test(settingsSrc) && /info\.dbStats\.records/.test(settingsSrc));
    check('SettingsPage：超过 100 MB 提醒清理大文本字段', /DB_WARN_BYTES/.test(settingsSrc) && /库偏大，建议清理大文本字段/.test(settingsSrc));
    check('SettingsPage：库体积可以手动刷新（不是只在首屏取一次）', /onClick=\{refreshInfo\}/.test(settingsSrc));
    check('store.js：dbStats 用 PRAGMA 量体积（不是 db.export()，那会把整库复制一遍）', /PRAGMA page_count/.test(storeSrc) && !/function dbStats\(\)[\s\S]{0,600}db\.export\(\)/.test(storeSrc));
  }

  /* ================================================================== *
   * 18.5 P2-7：日志有大小上限 + 写前脱敏（功能级，不只是源码正则）
   * ================================================================== */
  {
    const logDir = path.join(tmpRoot, 'log-cap');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'debug.log');
    const limit = store.LOG_MAX_BYTES;
    check('P2-7：store 暴露 LOG_MAX_BYTES（上限只是配置项、不是写死在两处）', typeof limit === 'number' && limit > 0, limit);

    /* 灌满：每行 1 KB、400 行 ≈ 400 KB > 256 KB 上限 */
    const filler = 'x'.repeat(1000);
    for (let i = 0; i < 400; i += 1) store.appendLogFile(logFile, 'line ' + i + ' ' + filler);
    const sizeAfter = fs.statSync(logFile).size;
    check('P2-7：写超过上限后日志被截断（不再无限增长）', sizeAfter <= limit, { sizeAfter, limit });
    check('P2-7：截断后保留了最新内容（不是一清到底）', /line 399 /.test(fs.readFileSync(logFile, 'utf8')), 'old line only');
    {
      /* 从换行处切：截断后的每一行都该是完整行（以 `[时间戳]` 起头），不能有半截话 */
      const linesAfterCut = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      check(
        'P2-7：截断从换行处切（没有半截行）',
        linesAfterCut.length > 0 && linesAfterCut.every((l) => /^\[\d{4}-\d\d-\d\dT/.test(l)),
        linesAfterCut.slice(0, 2)
      );
    }

    /* 脱敏：路径折叠 + 正则打码 */
    store.appendLogFile(
      logFile,
      'FAIL at C:\\Users\\Alice\\AppData\\Roaming\\test-tool\\store.js:512 phone 13900001111 token sk-abcdefghijklmnop1234'
    );
    const tail = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-1)[0] || '';
    check('P2-7：日志折叠了绝对路径（用户名不落盘）', tail.indexOf('Alice') < 0 && tail.indexOf('C:\\') >= 0, tail);
    check('P2-7：日志打码了手机号 / sk- 密钥', tail.indexOf('13900001111') < 0 && tail.indexOf('sk-abcdefghijklmnop1234') < 0, tail);

    /* 脱敏器被删 / 抛错时也不许把原文写进去（fail-closed 的后备） */
    check('P2-7：scrubLogText 对空值不抛、回空串', store.scrubLogText('') === '' && store.scrubLogText(undefined) === '', '');
  }

  /* ================================================================== *
   * 19. P0-1（字符串形态）：sites.accounts / variables 存成 JSON 字符串时
   *     也必须加密、导出清空、v7 回扫扫得到
   *
   * 病历：前端 siteFields.tsx / AccountsEditor 把这两个字段存成 **JSON 字符串**
   * （只有迁移 v5 搬过来的老记录才是数组）。原来的 applySecretPath / plainSecretPaths
   * 都只认数组 → 「新建站点 → 填账号密码 → 保存」这条最日常的路径**明文入库**：
   * 落盘可搜到明文、exportAll(false) 清不掉、v7 迁移扫不到。
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'p01-string-shape');
    fs.mkdirSync(dir, { recursive: true });
    await store.init(dir);

    const PW = 'STR_PLAIN_PW_P01';
    const TOK = 'STR_PLAIN_TOK_P01';
    const saved = store.save({
      collection: 'sites',
      data: {
        name: '字符串形态站点',
        url: 'https://str-shape.test.local',
        // 前端真实存盘形状：JSON 字符串
        accounts: JSON.stringify([{ label: '管理员', account: 'admin', password: PW, isDefault: true, note: '', tags: [] }]),
        variables: JSON.stringify([{ key: 'TOKEN', value: TOK, secret: true }])
      },
      tags: []
    });
    store.persist(); // 立刻落盘（不等 400ms 防抖；文件型驱动下就是 checkpoint）

    /* ---- 19.1 落盘：三个文件（data.db / -wal / .prev）都不许有明文 ---- */
    const dbFiles = [path.join(dir, 'data.db'), path.join(dir, 'data.db-wal'), path.join(dir, 'data.db.prev')].filter((f) =>
      fs.existsSync(f)
    );
    let plainFound = [];
    for (const f of dbFiles) {
      const buf = fs.readFileSync(f);
      if (buf.indexOf(Buffer.from(PW)) >= 0) plainFound.push(path.basename(f) + ':' + PW);
      if (buf.indexOf(Buffer.from(TOK)) >= 0) plainFound.push(path.basename(f) + ':' + TOK);
    }
    check('P0-1 字符串形态：落盘文件里搜不到明文密码/token', plainFound.length === 0, plainFound);

    /* ---- 19.2 落盘形态：仍是字符串（保形），但值已经是 enc: ---- */
    {
      const initSqlJs = require(path.join(proj, 'node_modules', 'sql.js'));
      const SQL = await initSqlJs({
        locateFile: (f) => path.join(path.dirname(require.resolve(path.join(proj, 'node_modules', 'sql.js'))), f)
      });
      const db = new SQL.Database(new Uint8Array(fs.readFileSync(path.join(dir, 'data.db'))));
      const res = db.exec("SELECT data FROM records WHERE id = '" + saved.id + "'");
      const diskData = res && res.length ? JSON.parse(res[0].values[0][0]) : {};
      db.close();
      check('P0-1 字符串形态：磁盘上 accounts 仍是 JSON 字符串（没被改成数组 → 界面读不到）', typeof diskData.accounts === 'string', typeof diskData.accounts);
      const accParsed = JSON.parse(diskData.accounts || '[]');
      check(
        'P0-1 字符串形态：accounts[].password 已是 enc: 密文',
        accParsed.length === 1 && String(accParsed[0].password).indexOf('enc:') === 0,
        accParsed[0] && accParsed[0].password
      );
      const varsParsed = JSON.parse(diskData.variables || '[]');
      check(
        'P0-1 字符串形态：variables[].value 已是 enc: 密文',
        varsParsed.length === 1 && String(varsParsed[0].value).indexOf('enc:') === 0,
        varsParsed[0] && varsParsed[0].value
      );
      /* 读回来还是明文（加密/解密成对） */
      const back = store.get(saved.id);
      check('P0-1 字符串形态：存进去的密码原样读得回来（加密不是把人数据毁了）', JSON.parse(back.data.accounts)[0].password === PW, back.data.accounts);
      check('P0-1 字符串形态：变量值原样读得回来', JSON.parse(back.data.variables)[0].value === TOK, back.data.variables);
    }

    /* ---- 19.3 导出（不含密钥）：字符串形态也要清空 ---- */
    const exp = store.exportAll(false, 'sites');
    const expRec = exp.records.find((r) => r.id === saved.id);
    check(
      'P0-1 字符串形态：exportAll(false) 把 accounts[].password 清空',
      !!expRec && JSON.stringify(expRec.data).indexOf(PW) < 0,
      expRec && expRec.data.accounts
    );
    check(
      'P0-1 字符串形态：exportAll(false) 把 variables[].value 清空',
      !!expRec && JSON.stringify(expRec.data).indexOf(TOK) < 0,
      expRec && expRec.data.variables
    );
    check(
      'P0-1 字符串形态：导出后账号名/变量名还在（别为了清空把整条抹掉）',
      !!expRec && JSON.stringify(expRec.data).indexOf('admin') >= 0 && JSON.stringify(expRec.data).indexOf('TOKEN') >= 0,
      expRec && expRec.data
    );

    /* ---- 19.4 迁移：plainSecretPaths 能扫到字符串形态的明文 ---- */
    {
      const rawStrShape = {
        accounts: JSON.stringify([{ password: 'p' }, { password: 'enc:xx' }]),
        variables: JSON.stringify([{ key: 'T', value: 'v' }])
      };
      const paths = migrations.plainSecretPaths(rawStrShape, ['accounts[].password', 'variables[].value']);
      check('P0-1 字符串形态：plainSecretPaths 扫得到 accounts[].password', paths.indexOf('accounts[].password#0') >= 0, paths);
      check('P0-1 字符串形态：plainSecretPaths 扫得到 variables[].value', paths.indexOf('variables[].value#0') >= 0, paths);
      /* 已加密的不算明文；解析不了的整串按明文拦截（不静默跳过） */
      const half = migrations.plainSecretPaths({ accounts: JSON.stringify([{ password: 'enc:x' }]) }, ['accounts[].password']);
      check('P0-1 字符串形态：已加密的不再被算成明文', half.length === 0, half);
      const broken = migrations.plainSecretPaths({ accounts: 'KEY=VALUE-not-json' }, ['accounts[].password']);
      check('P0-1 字符串形态：解析不了的整串按明文拦截（不静默跳过）', broken.length === 1, broken);
    }

    /* ---- 19.5 端到端：v6 老库 + 字符串形态明文 → 打开库跑 v7 → 明文没了 ---- */
    {
      const v6dir = path.join(tmpRoot, 'p01-string-v7');
      fs.mkdirSync(v6dir, { recursive: true });
      seedDb(path.join(v6dir, 'data.db'), {
        version: 6,
        records: [
          {
            id: 'r_v6_str_plain',
            collection: 'sites',
            title: 'v6 字符串形态明文站',
            data: {
              name: 'v6 字符串形态明文站',
              accounts: JSON.stringify([{ label: '默认账号', account: 'u1', password: 'V6_STR_PLAIN', isDefault: true }]),
              variables: JSON.stringify([{ key: 'TK', value: 'V6_STR_TOK' }])
            }
          }
        ],
        recordColumns: ['id', 'collection', 'title', 'data', 'tags', 'favorite', 'created_at', 'updated_at', 'deleted_at']
      });
      const info2 = await store.init(v6dir);
      check('P0-1 字符串形态：v6 库升上来跑了 v7', !!(info2.migration && info2.migration.ran.indexOf(7) >= 0), info2.migration);
      const disk2 = fs.readFileSync(path.join(v6dir, 'data.db'));
      check('P0-1 字符串形态：v7 之后磁盘上没有明文密码', disk2.indexOf(Buffer.from('V6_STR_PLAIN')) < 0, 'plaintext remains');
      check('P0-1 字符串形态：v7 之后磁盘上没有明文 token', disk2.indexOf(Buffer.from('V6_STR_TOK')) < 0, 'plaintext remains');
      const rec2 = store.get('r_v6_str_plain');
      check(
        'P0-1 字符串形态：v7 之后密码仍能正常解出来（数据没丢）',
        !!rec2 && JSON.parse(rec2.data.accounts)[0].password === 'V6_STR_PLAIN',
        rec2 && rec2.data.accounts
      );

      /* 幂等：再开一次不重复加密、不改坏 */
      store.setMeta('schemaVersion', 6);
      store.persist();
      store.close();
      const info3 = await store.init(v6dir);
      check('P0-1 字符串形态：v7 重跑不报错（幂等）', !!(info3.migration && info3.migration.ran.indexOf(7) >= 0), info3.migration);
      const rec3 = store.get('r_v6_str_plain');
      check(
        'P0-1 字符串形态：重跑后密码还是原值',
        !!rec3 && JSON.parse(rec3.data.accounts)[0].password === 'V6_STR_PLAIN',
        rec3 && rec3.data.accounts
      );
      const disk3 = fs.readFileSync(path.join(v6dir, 'data.db'));
      check('P0-1 字符串形态：重跑后仍然没有明文', disk3.indexOf(Buffer.from('V6_STR_PLAIN')) < 0, 'plaintext remains');
    }

    /* ---- 19.6 字符串形态下「解不开的密文」契约仍然成立（P0-1 原本的语义不能被搬家弄丢） ---- */
    {
      const dirAlien = path.join(tmpRoot, 'p01-string-alien');
      fs.mkdirSync(dirAlien, { recursive: true });
      seedDb(path.join(dirAlien, 'data.db'), {
        version: REAL_VERSION,
        records: [
          {
            id: 'r_str_alien',
            collection: 'sites',
            title: '字符串形态 + 别人机器的密文',
            data: {
              name: '字符串形态 + 别人机器的密文',
              accounts: JSON.stringify([
                { label: '管理员', account: 'admin', password: alienCipher('ALIEN:P-admin'), isDefault: true },
                { label: '普通', account: 'user', password: 'enc:' + Buffer.from('enc:readable-pwd', 'utf8').toString('base64') }
              ])
            }
          }
        ]
      });
      await store.init(dirAlien);
      const recAlien = store.get('r_str_alien');
      const accsAlien = JSON.parse(recAlien.data.accounts);
      check('P0-1 字符串形态：解不开的那一个 password 被移除（不是变空串）', !('password' in accsAlien[0]), accsAlien[0]);
      check('P0-1 字符串形态：同一条里能解开的照常给明文', accsAlien[1].password === 'readable-pwd', accsAlien[1]);
      check(
        'P0-1 字符串形态：记录上标了 __secretUnreadable',
        Array.isArray(recAlien.__secretUnreadable) && recAlien.__secretUnreadable.indexOf('accounts[].password') >= 0,
        recAlien.__secretUnreadable
      );

      /* 再保存一次（解不开的传 ''）→ 沿用原密文，不能抹成空串 */
      store.save({
        id: 'r_str_alien',
        collection: 'sites',
        tags: [],
        data: {
          name: '字符串形态 + 别人机器的密文',
          accounts: JSON.stringify([
            { label: '管理员', account: 'admin', password: '', isDefault: true },
            { label: '普通', account: 'user', password: '', isDefault: false }
          ])
        }
      });
      store.persist();
      const rawAlien = fs.readFileSync(path.join(dirAlien, 'data.db'));
      check(
        'P0-1 字符串形态：解不开的密文在原地保存后仍沿用原密文（没被抹掉）',
        rawAlien.indexOf(Buffer.from(alienCipher('ALIEN:P-admin'))) >= 0,
        'cipher lost'
      );
    }

    /* ---- 19.7 整串形态（variables 存成 KEY=VALUE 纯文本）：整串加密，读回还是原文 ---- */
    {
      const dirWhole = path.join(tmpRoot, 'p01-whole-string');
      fs.mkdirSync(dirWhole, { recursive: true });
      await store.init(dirWhole);
      const TEXT = 'token=WHOLE_SECRET_VALUE_P01\ntenant=1001';
      const savedW = store.save({
        collection: 'sites',
        tags: [],
        data: { name: '整串文本形态', url: 'https://x.test.local', variables: TEXT }
      });
      store.persist();
      const diskW = fs.readFileSync(path.join(dirWhole, 'data.db'));
      check('P0-1 整串形态：落盘不含明文（整串被加密，不是原样留着）', diskW.indexOf(Buffer.from('WHOLE_SECRET_VALUE_P01')) < 0, 'plaintext remains');
      const backW = store.get(savedW.id);
      check('P0-1 整串形态：读回来仍是原文本（界面 parseEnvVars 还认得出）', backW.data.variables === TEXT, backW.data.variables);
      const expW = store.exportAll(false, 'sites').records.find((r) => r.id === savedW.id);
      check('P0-1 整串形态：exportAll(false) 清空', !!expW && expW.data.variables === '', expW && expW.data.variables);
      store.close();
    }

    store.close();
  }

  /* ================================================================== *
   * 20. 收尾：把库重新开到可用状态（前面的失败用例会把 db 置空）
   * ================================================================== */
  {
    const dir = path.join(tmpRoot, 'final');
    fs.mkdirSync(dir, { recursive: true });
    const info = await store.init(dir);
    check('收尾：失败用例之后仍能正常 init（db 没被弄坏）', !!info && !!store.listPage('sqls'));
    store.close();
  }

  /* ============================================================
   * WAL 语义断言（v0.95.0，仅文件型驱动）
   *
   * 旧模型靠「整库导出 + 原子改名 + 防抖」，新模型靠 WAL：
   * 写完就在 -wal 里，close/checkpoint 时并进主库。所以这里验三件事：
   *   ① 保存后**立刻**能被另一个句柄读到（没有 400ms 窗口）；
   *   ② 运行期存在 -wal（确实在用 WAL，不是退化回 rollback journal）；
   *   ③ close() 之后 -wal 被合并（checkpoint 生效，备份/拷文件才不会丢最新改动）。
   * ============================================================ */
  if (FILE_BACKED) {
    const walDir = path.join(tmpRoot, 'wal-probe');
    fs.mkdirSync(walDir, { recursive: true });
    await store.init(walDir);
    store.save({ collection: 'sqls', data: { name: 'WAL 立刻可见', sql: 'select 1' }, tags: [] });
    store.persist();

    /* ① 另开一个句柄读：WAL 下不需要等防抖 */
    const other = new (require('better-sqlite3'))(path.join(walDir, 'data.db'), { readonly: true });
    let seen = null;
    try {
      seen = other.prepare("SELECT COUNT(*) AS n FROM records WHERE title LIKE '%WAL 立刻可见%'").get().n;
    } catch (e) {
      seen = null;
    } finally {
      other.close();
    }
    check('WAL：save 之后另一个句柄立刻读得到（没有防抖窗口）', seen === 1, seen);

    /* ② WAL 文件存在 */
    const walPath = path.join(walDir, 'data.db-wal');
    check('WAL：运行期存在 data.db-wal（确实在用 WAL）', fs.existsSync(walPath), fs.existsSync(walPath));

    /* ③ close 之后 checkpoint 生效 */
    store.close();
    const walAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    check('WAL：close() 之后 -wal 被合并（大小归零或文件消失）', walAfter === 0, walAfter);

    /* ④ close 之后主库能单独打开（文件自洽，不含未合并事务） */
    const after = new (require('better-sqlite3'))(path.join(walDir, 'data.db'), { readonly: true });
    let n2 = 0;
    try {
      n2 = after.prepare('SELECT COUNT(*) AS n FROM records').get().n;
    } finally {
      after.close();
    }
    check('WAL：close() 之后主库自洽（关闭时不依赖 -wal）', n2 >= 1, n2);

    /* ⑤ .prev 是"最近一次快照"，且能打开、是完整库（旧模型的"上一代"语义已不适用） */
    const prevPath = path.join(walDir, 'data.db.prev');
    if (fs.existsSync(prevPath)) {
      const prevDb = new (require('better-sqlite3'))(prevPath, { readonly: true });
      let ok = false;
      try {
        ok = prevDb.prepare('SELECT COUNT(*) AS n FROM records').get().n >= 0;
      } catch (e) {
        ok = false;
      } finally {
        prevDb.close();
      }
      check('.prev 是最近一次快照（能打开且结构完整）', ok, ok);
    } else {
      check('.prev 是最近一次快照（本次强制快照后应存在）', false, 'missing');
    }
  }

  /* ============================================================
   * .prev 语义（v0.99.1）
   *
   * 这一块守的是「用户误删数据后想用 .prev 回滚，回到的必须是上一次保存，
   * 而不是两分钟前」这条契约。原来的实现有两个独立缺陷：
   *   ① 按 60 秒时间节流 —— 60 秒内连存多次，.prev 停在较旧的那一份；
   *   ② 先 checkpoint 再拷 —— checkpoint 已经把主库并成当前代，
   *      拷出来的和 data.db 一模一样，回滚价值为零。
   * 这里把两条都钉住，另外验「快照失败不能破坏已有的 .prev」。
   * ============================================================ */
  if (FILE_BACKED) {
    const Database = require('better-sqlite3');
    const prevDir = path.join(tmpRoot, 'prev-semantics');
    fs.mkdirSync(prevDir, { recursive: true });
    const prevDbPath = path.join(prevDir, 'data.db');
    const prevFile = prevDbPath + '.prev';

    /** 读一个库里的记录标题（升序）；打不开返回 null */
    const titlesOf = (file) => {
      if (!fs.existsSync(file)) return null;
      let h = null;
      try {
        h = new Database(file, { readonly: true });
        return h.prepare('SELECT title FROM records ORDER BY created_at, title').all().map((r) => r.title);
      } catch (e) {
        return null;
      } finally {
        if (h) {
          try {
            h.close();
          } catch (e) {
            /* ignore */
          }
        }
      }
    };

    await store.init(prevDir);
    store.save({ collection: 'sqls', data: { name: '第1次', sql: 'select 1' }, tags: [] });
    store.persist();
    store.save({ collection: 'sqls', data: { name: '第2次', sql: 'select 2' }, tags: [] });
    store.persist();
    store.save({ collection: 'sqls', data: { name: '第3次', sql: 'select 3' }, tags: [] });
    store.persist();

    /* ---- 核心契约：.prev 是「第 2 次之后」的状态 ---- */
    const prevTitles = titlesOf(prevFile);
    const mainTitles = titlesOf(prevDbPath);
    check(
      '.prev 语义：连续保存 3 次后，.prev 是第 2 次之后的状态（含第1、2次，不含第3次）',
      Array.isArray(prevTitles) && prevTitles.indexOf('第1次') >= 0 && prevTitles.indexOf('第2次') >= 0 && prevTitles.indexOf('第3次') < 0,
      prevTitles
    );
    check(
      '.prev 语义：不是「第 1 次之前」的状态（旧实现 60 秒节流会停在这里）',
      Array.isArray(prevTitles) && prevTitles.length >= 2,
      prevTitles
    );
    check(
      '.prev 语义：也不等于当前主库（先 checkpoint 再拷会拷成当前代，回滚价值为零）',
      JSON.stringify(prevTitles) !== JSON.stringify(mainTitles) && mainTitles.indexOf('第3次') >= 0,
      { prev: prevTitles, main: mainTitles }
    );

    /* ---- .prev 必须是完整可用的库：只读打开 + 结构完整 ---- */
    let prevReadable = false;
    let prevCount = -1;
    let prevIntegrity = '';
    {
      let h = null;
      try {
        h = new Database(prevFile, { readonly: true });
        prevCount = h.prepare('SELECT COUNT(*) AS n FROM records').get().n;
        prevIntegrity = String(h.pragma('integrity_check', { simple: true }));
        prevReadable = true;
      } catch (e) {
        prevReadable = false;
      } finally {
        if (h) {
          try {
            h.close();
          } catch (e) {
            /* ignore */
          }
        }
      }
    }
    check('.prev 完整性：能被 better-sqlite3 只读打开且 SELECT COUNT(*) FROM records 跑通', prevReadable && prevCount >= 2, {
      readable: prevReadable,
      count: prevCount
    });
    check('.prev 完整性：integrity_check 是 ok（不是截断/写坏的库）', prevIntegrity.toLowerCase() === 'ok', prevIntegrity);

    /* ---- 失败不破坏已有 .prev ---- */
    const prevBefore = titlesOf(prevFile);
    const prevSizeBefore = fs.statSync(prevFile).size;
    const prevMtimeBefore = fs.statSync(prevFile).mtimeMs;
    /** 打桩：让「拷成 .prev.tmp」这一步失败（磁盘满 / 权限 / 杀软占用的等价物） */
    const origCopyFileSync = fs.copyFileSync;
    let copyAttempts = 0;
    fs.copyFileSync = function (src, dst) {
      if (String(dst).indexOf('.prev') >= 0) {
        copyAttempts++;
        const e = new Error('ENOSPC: 模拟快照写不动了');
        e.code = 'ENOSPC';
        throw e;
      }
      return origCopyFileSync.apply(fs, arguments);
    };
    let persistErr = null;
    try {
      store.save({ collection: 'sqls', data: { name: '第4次', sql: 'select 4' }, tags: [] });
      store.persist();
    } catch (e) {
      persistErr = e;
    } finally {
      fs.copyFileSync = origCopyFileSync;
    }

    const prevAfter = titlesOf(prevFile);
    const prevSizeAfter = fs.existsSync(prevFile) ? fs.statSync(prevFile).size : -1;
    const prevMtimeAfter = fs.existsSync(prevFile) ? fs.statSync(prevFile).mtimeMs : -1;
    check('.prev 失败回退：快照真的被尝试过（不是没走到那条路）', copyAttempts >= 1, copyAttempts);
    check(
      '.prev 失败回退：快照失败不破坏旧 .prev（内容一个字节没变）',
      JSON.stringify(prevBefore) === JSON.stringify(prevAfter) && prevSizeBefore === prevSizeAfter && prevMtimeBefore === prevMtimeAfter,
      { before: prevBefore, after: prevAfter, sizeBefore: prevSizeBefore, sizeAfter: prevSizeAfter }
    );
    check('.prev 失败回退：快照失败不抛错、不拖累保存本身（.prev 是保障不是主路径）', persistErr === null, persistErr && String(persistErr.message || persistErr));
    check(
      '.prev 失败回退：不留半截 .prev.tmp（否则下次会撞上「文件已存在」）',
      !fs.existsSync(prevFile + '.tmp')
    );
    check('.prev 失败回退：主库照常写入成功（保存没被快照失败连坐）', (titlesOf(prevDbPath) || []).indexOf('第4次') >= 0, titlesOf(prevDbPath));

    store.close();
  }

  /*
   * 旧写盘模型专属的断言：文件型驱动下这些路径不存在（没有整库导出/防抖窗口），
   * 标成显式 SKIP —— 让跑分器把它们算进「跳过」而不是「通过」，也不算失败。
   */
  if (FILE_BACKED) {
    const OLD_MODEL = [
      /^D1：写不动时抛 PERSIST_SHORT_WRITE/,
      /^D1：主库没被截断的第四代覆盖/,
      /^D2：写盘失败进 persistState/,
      /^D2：恢复后写盘成功/,
      /^D5：save 之后磁盘上确实还没有这条/,
      /^D7：写盘失败 → 抛 RESTORE_PERSIST_FAILED/,
      /^D7：内存库仍是旧库/,
      /^D7：磁盘上也仍是旧库/,
      /^D1：\.prev 是上一代\*\*完整\*\*库/,
      /^D1：每次只写一半的 writeSync/,
      /^D8：磁盘上的库一个字节都没被写/,
    ];
    for (let i = results.length - 1; i >= 0; i -= 1) {
      if (OLD_MODEL.some((re) => re.test(results[i].name))) {
        console.log('  SKIP  ' + results[i].name + '  -> 旧写盘模型专属（WAL 下没有整库导出/防抖窗口）');
        results.splice(i, 1);
      }
    }
  }

  /* ---- 汇总 ---- */
  /*
   * v0.94.0：文件型驱动（better-sqlite3）会一直占着 data.db —— 不先关句柄，
   * Windows 删临时目录会 EPERM（sql.js 时代纯内存，所以没这问题）。
   */
  try {
    store.close();
  } catch (e) {
    /* 已经关过 */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (e) {
    /*
     * v0.94.0：better 模式下偶尔还有句柄没释放到，Windows 会拒绝删目录。
     * 这是**清理**失败，不是断言失败 —— 留个警告，别把整份体检报告判红。
     */
    console.warn('[data-safety] 临时目录没删干净（不影响结果）：' + tmpRoot);
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n===== 数据安全：解密不覆盖 / 恢复原子性 / 启动回落 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});