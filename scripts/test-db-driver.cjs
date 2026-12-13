'use strict';
/**
 * 双驱动一致性（v0.94.0，ADR-001 第 3 步）
 *
 * 同一串操作分别喂给 sql.js 驱动和 better-sqlite3 驱动，结果必须**逐字段一致**：
 *   建表 → 插入 → 查询（走 prepare shim）→ 多语句 exec → export 快照 → 用快照重开 → 数据还在。
 *
 * 这是换型的判据：只要有一项不一致，就是 store 逻辑在某个驱动上会变形，
 * 那就不能切默认。测试本身不依赖 store.js，先钉住驱动层契约。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const driver = require(path.join(ROOT, 'electron', 'db-driver.js'));

const results = [];
const check = (name, ok, extra) =>
  results.push({ name, ok: !!ok, extra: ok ? '' : extra === undefined ? '' : String(extra) });

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    collection TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL DEFAULT '{}',
    favorite INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_records_collection ON records(collection);
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/** 一套完全相同的数据操作，喂给任意驱动 */
function exercise(drv) {
  drv.run(SCHEMA); // 多语句（不传 params 的直通路径）
  drv.run('INSERT INTO records (id, collection, title, data, favorite, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
    'r1',
    'sites',
    '老站A',
    '{"a":1}',
    1,
    100
  ]);
  drv.run('INSERT INTO records (id, collection, title, data, favorite, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
    'r2',
    'apis',
    '接口B',
    '{"b":2}',
    0,
    200
  ]);
  drv.run("INSERT INTO meta (k, v) VALUES ('schemaVersion', '11')");

  /* prepare shim：bind → step → getAsObject → free（store.all 的真实用法） */
  const stmt = drv.prepare('SELECT id, title, favorite FROM records WHERE collection = ? ORDER BY updated_at');
  stmt.bind(['sites']);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();

  const count = drv.prepare('SELECT COUNT(*) AS n FROM records');
  count.bind([]);
  count.step();
  const total = count.getAsObject().n;
  count.free();

  return { rows, total, snapshot: Buffer.from(drv.export()) };
}

async function main() {
  /* ---------- 1. sql.js 驱动 ---------- */
  const a = await driver.openSqlJs(null);
  const ra = exercise(a);

  /* ---------- 2. better-sqlite3 驱动（临时文件 + WAL） ---------- */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-db-'));
  const file = path.join(tmp, 'data.db');
  const b = driver.openBetter(file);
  b.pragma('journal_mode = WAL');
  const rb = exercise(b);

  check('两个驱动查出的行完全一致', JSON.stringify(ra.rows) === JSON.stringify(rb.rows), JSON.stringify([ra.rows, rb.rows]));
  check('两个驱动 COUNT(*) 一致', ra.total === rb.total && ra.total === 2, ra.total + ' vs ' + rb.total);
  check('sql.js 快照非空', ra.snapshot.length > 0, ra.snapshot.length);
  check('better 快照非空', rb.snapshot.length > 0, rb.snapshot.length);

  /* ---------- 3. 快照能重开（备份/恢复路径依赖这个） ---------- */
  {
    const reopened = await driver.openSqlJs(ra.snapshot);
    const stmt = reopened.prepare('SELECT COUNT(*) AS n FROM records');
    stmt.bind([]);
    stmt.step();
    const n = stmt.getAsObject().n;
    stmt.free();
    check('sql.js 快照重开后数据还在', n === 2, n);
    reopened.close();
  }
  {
    /* better 的快照写回文件，再用 better 打开 —— 等价于「备份再恢复」 */
    const restored = path.join(tmp, 'restored.db');
    fs.writeFileSync(restored, rb.snapshot);
    const re = driver.openBetter(restored);
    const n = re.raw.prepare('SELECT COUNT(*) AS n FROM records').get().n;
    check('better 快照重开后数据还在', n === 2, n);
    re.close();
  }

  /* ---------- 3b. exec 必须返回 sql.js 形状（完整性检查/表名/列名靠它） ---------- */
  {
    const ea = a.exec("PRAGMA table_info('records')");
    const eb = b.exec("PRAGMA table_info('records')");
    const shapeOk = (r) => Array.isArray(r) && r.length === 1 && Array.isArray(r[0].columns) && Array.isArray(r[0].values);
    check('exec 返回 sql.js 形状（两边都是）', shapeOk(ea) && shapeOk(eb), JSON.stringify([ea && ea.length, eb && eb.length]));
    const colIdx = (r) => r[0].columns.indexOf('name');
    const namesA = ea[0].values.map((v) => v[colIdx(ea)]);
    const namesB = eb[0].values.map((v) => v[colIdx(eb)]);
    check('两边读出的列名一致', namesA.join(',') === namesB.join(','), namesA.join(',') + ' vs ' + namesB.join(','));
    const integA = a.exec('PRAGMA integrity_check');
    const integB = b.exec('PRAGMA integrity_check');
    check('integrity_check 都能拿到 ok', String(integA[0].values[0][0]).toLowerCase() === 'ok' && String(integB[0].values[0][0]).toLowerCase() === 'ok', JSON.stringify([integA[0].values, integB[0].values]));
  }

  /* ---------- 4. WAL 真的开了（这是换型的主要收益） ---------- */
  {
    const rawMode = b.pragma('journal_mode', { simple: true });
    const mode = Array.isArray(rawMode) ? (rawMode[0] && rawMode[0].journal_mode) || '' : rawMode;
    check('better 驱动是 WAL（增量写盘的前提）', String(mode).toLowerCase() === 'wal', mode);
  }

  /* ---------- 5. 驱动的自述属性 ---------- */
  {
    check('sqljs 驱动标记为非文件型（persist 要整库写盘）', a.fileBacked === false, String(a.fileBacked));
    check('better 驱动标记为文件型（跳过整库写盘）', b.fileBacked === true, String(b.fileBacked));
    check('pickDriverName 默认为 better', driver.pickDriverName({}) === 'better', driver.pickDriverName({}));
    check('pickDriverName 能被环境变量切回 sqljs（降级通道）', driver.pickDriverName({ DSH_DB_DRIVER: 'sqljs' }) === 'sqljs', driver.pickDriverName({ DSH_DB_DRIVER: 'sqljs' }));
  }

  a.close();
  b.close();
  fs.rmSync(tmp, { recursive: true, force: true });

  /* ---------- 5b. 恢复路径改造的接线（v0.94.0） ---------- */
  {
    const storeSrc = fs.readFileSync(path.join(ROOT, 'electron', 'store.js'), 'utf8');
    check('恢复：文件型驱动走候选临时文件（不在内存里造候选）', /restore-candidate/.test(storeSrc) && /openBetter\(candidatePath\)/.test(storeSrc), 'no candidate path');
    check('恢复：换库前清 -wal/-shm（否则旧事务会重放到新库上）', /function removeSidecars/.test(storeSrc) && /removeSidecars\(dbPath\)/.test(storeSrc), 'no sidecar cleanup');
    check('恢复：换库前先关旧句柄（不关就 EPERM/EBUSY）', /prevDb\.close\(\);/.test(storeSrc), 'prev handle not closed');
    check('close() 真的关掉句柄并置空（否则文件一直被占）', /db\.close\(\);/.test(storeSrc) && /db = null;/.test(storeSrc), 'close does not release handle');
    check('文件型驱动有 .prev 低频快照（保住上一代完整库）', /function snapshotPrevIfDue/.test(storeSrc) && /PREV_SNAPSHOT_MS/.test(storeSrc), 'no prev snapshot');
    check('回落路径先拷到位再打开（顺序反了会去校验坏文件）',
      /fs\.copyFileSync\(prev, dbPath \+ '\.tmp'\);[\s\S]{0,200}?fallbackHandle\(fs\.readFileSync\(prev\)\)/.test(storeSrc), 'fallback order wrong');
  }

  /* ---------- 6. 默认驱动护栏（换默认要先把恢复路径改完） ---------- */
  {
    const storeSrc = fs.readFileSync(path.join(ROOT, 'electron', 'store.js'), 'utf8');
    check('默认驱动是 better（v0.95.0 已切；可用 DSH_DB_DRIVER=sqljs 降级）', /pickDriverName\(\)/.test(storeSrc) && /if \(v === 'sqljs'\) return 'sqljs';/.test(fs.readFileSync(path.join(ROOT, 'electron', 'db-driver.js'), 'utf8')), 'default not flipped');
    check('驱动选择走 db-driver.pickDriverName（不是各写一套）', /dbDriver\.pickDriverName\(\)/.test(storeSrc), 'not using pickDriverName');
    check('persist 对文件型驱动跳过整库写盘', /if \(db\.fileBacked\)/.test(storeSrc), 'persist still exports for file-backed');
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 数据库驱动一致性（sql.js vs better-sqlite3）=====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('套件自身炸了:', e && e.stack ? e.stack : e);
  process.exit(1);
});
