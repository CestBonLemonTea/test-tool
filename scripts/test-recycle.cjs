/*
 * 回收站（软删除）+ SQL 片段「转化为变量」测试
 *
 * 三块：
 *   1. src/utils.ts 的两个纯函数（esbuild 现场转译，和 test-vars.cjs 同一套办法）
 *   2. 真实 store（sql.js 落盘）上的软删除 / 恢复 / 彻底删除 / 过期清理 / 过滤
 *   3. ipc-records.js 的 5 条回收站通道（stub 掉 electron，直接调 handler）
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const proj = path.join(__dirname, '..');
const tmp = path.join(os.tmpdir(), 'tt-recycle-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });

// --- stub electron（store -> security 需要 safeStorage）---
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
        decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
      }
    };
  }
  return origLoad.apply(this, arguments);
};

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ================================================================== *
 * 1. 纯函数：convertSelectionToVar / suggestVarName / trashDaysLeft
 * ================================================================== */
const esbuild = require(path.join(proj, 'node_modules', 'esbuild'));

function loadUtils() {
  const src = fs
    .readFileSync(path.join(proj, 'src', 'utils.ts'), 'utf8')
    // 去掉 import（dayjs / collections 在这几个纯函数里用不到）
    .replace(/^import .*$/gm, '');
  const code =
    src +
    '\nmodule.exports = { convertSelectionToVar, suggestVarName, trashDaysLeft, TRASH_RETENTION_DAYS, VAR_NAME_PATTERN };\n';
  const out = esbuild.transformSync(code, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.code)(mod, mod.exports, require);
  return mod.exports;
}

const U = loadUtils();
const { convertSelectionToVar, suggestVarName, trashDaysLeft, TRASH_RETENTION_DAYS } = U;

/* ---- 变量名生成 ---- */
check('英文标识符直接当变量名', suggestVarName('orderNo', []) === 'orderNo', suggestVarName('orderNo', []));
check('中文选中内容不硬猜，生成 var1', suggestVarName('张三', []) === 'var1', suggestVarName('张三', []));
check('纯数字选中内容生成 var1', suggestVarName('SO20261124001', []) === 'var1', suggestVarName('SO20261124001', []));
check(
  '已有 var1 时递增到 var2',
  suggestVarName('123', [{ name: 'var1', value: '', desc: '' }]) === 'var2',
  suggestVarName('123', [{ name: 'var1', value: '', desc: '' }])
);
check(
  '英文名撞车时递增加后缀',
  suggestVarName('orderNo', [{ name: 'orderNo', value: '', desc: '' }]) === 'orderNo2',
  suggestVarName('orderNo', [{ name: 'orderNo', value: '', desc: '' }])
);
check('带点号横线的标识符也认', suggestVarName('a.b-c', []) === 'a.b-c', suggestVarName('a.b-c', []));
check('以数字开头的不算标识符', suggestVarName('1abc', []) === 'var1', suggestVarName('1abc', []));
check('前后空格要 trim 后再猜', suggestVarName('  orderNo  ', []) === 'orderNo', suggestVarName('  orderNo  ', []));
check(
  '空变量名的行不占名字',
  suggestVarName('orderNo', [{ name: '', value: '', desc: '' }]) === 'orderNo',
  suggestVarName('orderNo', [{ name: '', value: '', desc: '' }])
);

/* ---- 替换 ---- */
const SQL0 = "select * from t_refund where order_no = 'SO20261124001'";
const start0 = SQL0.indexOf('SO20261124001');
const end0 = start0 + 'SO20261124001'.length;
const r1 = convertSelectionToVar(SQL0, start0, end0, [], 'SO20261124001');
check('选中文字被换成 {{var1}}', r1.ok && r1.text === SQL0.replace('SO20261124001', '{{var1}}'), r1.text);
check('返回变量名', r1.ok && r1.varName === 'var1', r1.varName);
check('光标落在 }} 后面', r1.ok && r1.text.slice(r1.cursor - 2, r1.cursor) === '}}' && r1.text.charAt(r1.cursor) === "'", {
  cursor: r1.cursor,
  near: r1.text.slice(Math.max(0, r1.cursor - 4), r1.cursor + 2)
});
check(
  '变量表追加一条空定义',
  r1.ok && r1.vars.length === 1 && r1.vars[0].name === 'var1' && r1.vars[0].value === '' && r1.vars[0].desc === '',
  r1.vars
);

const r2 = convertSelectionToVar(SQL0, start0, end0, [{ name: 'orderNo', value: '1', desc: '订单号' }], 'SO20261124001', 'orderNo');
check('弹框里改的名字优先生效', r2.ok && r2.varName === 'orderNo' && r2.text.indexOf('{{orderNo}}') > 0, r2.text);
check('追加时保留已有变量', r2.ok && r2.vars.length === 2 && r2.vars[0].name === 'orderNo' && r2.vars[1].desc === '', r2.vars);

/* ---- 防错位 / 幂等 / 边界 ---- */
const changed = convertSelectionToVar(SQL0, start0, end0, [], 'SO20261124');
check('正文变了 → changed，且正文原样返回', !changed.ok && changed.reason === 'changed' && changed.text === SQL0, changed);
check('没选中 → empty', convertSelectionToVar(SQL0, 5, 5, []).reason === 'empty');
check('只选空白 → empty', convertSelectionToVar('a   b', 1, 4, []).reason === 'empty');
const already = convertSelectionToVar('select {{orderNo}}', 7, 18, []);
check('已经是变量 → already，不套第二层', !already.ok && already.reason === 'already' && already.varName === 'orderNo', already);
const alreadySpaced = convertSelectionToVar('{{ orderNo }}', 0, 13, []);
check('{{ 名字 }} 带空格也算已经是变量', alreadySpaced.reason === 'already' && alreadySpaced.varName === 'orderNo', alreadySpaced);
const oob = convertSelectionToVar('abc', 2, 999, []);
check('坐标越界不崩，夹到正文范围内', oob.ok && oob.text === 'ab{{c}}', oob);
const reversed = convertSelectionToVar('abcdef', 4, 2, []);
check('终点小于起点当没选（empty）', reversed.reason === 'empty', reversed);
const cn = convertSelectionToVar("where name = '张三'", 14, 16, []);
check('中文选中内容 → var1', cn.ok && cn.text.indexOf('{{var1}}') > 0, cn.text);

/* ---- 回收站倒计时 ---- */
const now = Date.now();
check('保留天数常量 = 30', TRASH_RETENTION_DAYS === 30, TRASH_RETENTION_DAYS);
check('刚删的显示 30 天', trashDaysLeft(now, now) === 30, trashDaysLeft(now, now));
check('删了 15 天显示 15 天', trashDaysLeft(now - 15 * 86400000, now) === 15, trashDaysLeft(now - 15 * 86400000, now));
check('超过保留期不显示负数', trashDaysLeft(now - 40 * 86400000, now) === 0, trashDaysLeft(now - 40 * 86400000, now));
check('没有删除时间时按满期算', trashDaysLeft(0, now) === 30, trashDaysLeft(0, now));

/* ================================================================== *
 * 2. 真实 store
 * ================================================================== */
const store = require(path.join(proj, 'electron', 'store'));

(async () => {
  const dataDir = path.join(tmp, 'store');
  await store.init(dataDir);
  check(
    '新库带回收站字段（deleted_at=0）',
    (() => {
      const r = store.save({ collection: 'pages', data: { name: '第一条' }, tags: [] });
      return r && r.deleted_at === 0;
    })()
  );

  // ---- 软删除 ----
  const s1 = store.save({ collection: 'sites', data: { name: '要删的站点', url: 'https://x.local' }, tags: [] });
  const delOk = store.remove(s1.id);
  check('remove 返回 true', delOk === true, delOk);
  check('删完不出现在正常列表', store.list('sites').length === 0, store.list('sites').length);
  check('get 默认读不到已删除的', store.get(s1.id) === null, store.get(s1.id));
  check('includeDeleted 才读得到', !!store.get(s1.id, { includeDeleted: true }), store.get(s1.id, { includeDeleted: true }));
  check('还能拿到删除时间', (store.get(s1.id, { includeDeleted: true }) || {}).deleted_at > 0);
  check(
    'list(includeDeleted) 能一起看',
    store.list('sites', { includeDeleted: true }).length === 1,
    store.list('sites', { includeDeleted: true }).length
  );
  check('counts 不计已删除的', store.counts().sites === undefined, store.counts());
  check('counts(includeDeleted) 才把回收站算进去', store.counts({ includeDeleted: true }).sites === 1, store.counts({ includeDeleted: true }));
  check('countTrash 计到 1 条', store.countTrash() === 1, store.countTrash());
  check(
    'listTrash 带集合与标题',
    (() => {
      const t = store.listTrash();
      return t.length === 1 && t[0].id === s1.id && t[0].collection === 'sites' && t[0].title === '要删的站点';
    })(),
    store.listTrash()
  );
  check(
    '重复 remove 不刷新删除时间（幂等）',
    (() => {
      const before = store.get(s1.id, { includeDeleted: true }).deleted_at;
      store.remove(s1.id);
      return store.get(s1.id, { includeDeleted: true }).deleted_at === before;
    })()
  );
  check('remove 不存在的 id 返回 false', store.remove('r_nope') === false);

  // ---- 导出不含回收站 ----
  const exported = store.exportAll(false, null);
  check(
    '导出不含回收站里的记录',
    exported.records.every((r) => r.id !== s1.id) && exported.records.length === 1,
    exported.records.map((r) => r.id)
  );

  // ---- 恢复 ----
  const rsOk = store.restore(s1.id);
  check('restore 返回 true', rsOk === true, rsOk);
  check('恢复后回到正常列表', store.list('sites').length === 1, store.list('sites').length);
  check('恢复后 countTrash 归零', store.countTrash() === 0, store.countTrash());
  check('恢复后 deleted_at 归零', store.get(s1.id).deleted_at === 0, store.get(s1.id).deleted_at);
  check('对未删除的记录 restore 返回 false', store.restore(s1.id) === false);

  // ---- 保存回收站里的记录 = 复活（导入备份时的路径）----
  store.remove(s1.id);
  const revived = store.save({ id: s1.id, collection: 'sites', data: { name: '又活了' }, tags: [] });
  check('按 id 保存回收站里的记录会复活', revived && revived.deleted_at === 0 && store.list('sites').length === 1, revived);
  check('复活后标题按新值更新', store.get(s1.id).title === '又活了', store.get(s1.id).title);

  // ---- 用例↔接口关联跟着回收站走 ----
  const apiRec = store.save({
    collection: 'apis',
    data: { name: '查询订单', method: 'GET', url: 'https://t.local/order' },
    tags: []
  });
  store.links.add({ apiId: apiRec.id, filePath: '用例/订单.md', caseTitle: '查询订单-正常' });
  check('关联先建好', store.links.forApi(apiRec.id).length === 1, store.links.forApi(apiRec.id).length);
  store.remove(apiRec.id);
  check(
    '接口进回收站后，关联查询不到（不显示悬空关联）',
    store.links.forApi(apiRec.id).length === 0 && Object.keys(store.links.counts()).length === 0,
    store.links.counts()
  );
  check('用例那边也查不到已删接口', store.links.forCase('用例/订单.md', '查询订单-正常').length === 0);
  store.restore(apiRec.id);
  check('接口恢复后，用例关联一起回来', store.links.forApi(apiRec.id).length === 1, store.links.forApi(apiRec.id).length);

  // ---- 彻底删除 ----
  store.remove(apiRec.id);
  const purgeOk = store.purge(apiRec.id);
  check('purge 返回 true', purgeOk === true, purgeOk);
  check('purge 之后真的没了（includeDeleted 也读不到）', store.get(apiRec.id, { includeDeleted: true }) === null);
  check('purge 之后 countTrash 归零', store.countTrash() === 0, store.countTrash());
  check(
    'purge 接口时关联也一起清掉',
    store.links.forApi(apiRec.id).length === 0 && Object.keys(store.links.counts()).length === 0,
    store.links.counts()
  );
  check('purge 不存在的 id 返回 false', store.purge('r_nope') === false);

  // ---- 同步不吃回收站里的接口 ----
  const syncUrl = 'https://t.local/sync-only';
  const syncRec = store.save({ collection: 'apis', data: { name: '同步接口', method: 'GET', url: syncUrl }, tags: [] });
  store.remove(syncRec.id);
  const liveBefore = store.list('apis').length;
  const syncStats = store.syncApis({ items: [{ name: '同步接口', method: 'GET', url: syncUrl, completeness: 'ok' }] });
  check(
    '回收站里的接口不参与同步匹配（按新增处理）',
    syncStats.added === 1 && syncStats.updated === 0 && store.list('apis').length === liveBefore + 1,
    syncStats
  );
  // 清掉这条，后面数回收站条数才好数
  store.purge(syncRec.id);

  // ---- 清空回收站 ----
  const c1 = store.save({ collection: 'pages', data: { name: '垃圾1' }, tags: [] });
  const c2 = store.save({ collection: 'pages', data: { name: '垃圾2' }, tags: [] });
  store.remove(c1.id);
  store.remove(c2.id);
  check('清空前 countTrash = 2', store.countTrash() === 2, store.countTrash());
  const cleared = store.clearTrash();
  check('clearTrash 报出清了几条', cleared.removed === 2, cleared);
  check('清空后回收站为空', store.countTrash() === 0 && store.listTrash().length === 0);
  check(
    '清空后正常记录不受影响',
    store.list('pages').length === 1,
    store.list('pages').map((r) => r.title)
  );

  // ---- 过期清理（超过 30 天）----
  const oldRec = store.save({ collection: 'pages', data: { name: '过期垃圾' }, tags: [] });
  store.remove(oldRec.id);
  const freshRec = store.save({ collection: 'pages', data: { name: '刚删的' }, tags: [] });
  store.remove(freshRec.id);
  // 把「过期垃圾」的删除时间改到 31 天前：关库 → 改文件 → 重开
  store.close();
  const initSqlJs = require(path.join(proj, 'node_modules', 'sql.js'));
  const SQL = await initSqlJs({
    locateFile: (f) => path.join(path.dirname(require.resolve(path.join(proj, 'node_modules', 'sql.js'))), f)
  });
  const dbFile = path.join(dataDir, 'data.db');
  const raw = new SQL.Database(new Uint8Array(fs.readFileSync(dbFile)));
  raw.run('UPDATE records SET deleted_at = ? WHERE id = ?', [Date.now() - 31 * 86400000, oldRec.id]);
  fs.writeFileSync(dbFile, Buffer.from(raw.export()));
  raw.close();
  await store.init(dataDir);
  check('重开后两条都还在回收站', store.countTrash() === 2, store.countTrash());
  const swept = store.purgeExpired(30);
  check('purgeExpired 只清超过 30 天的', swept.removed === 1 && swept.days === 30, swept);
  check('刚删的那条没被误删', store.get(freshRec.id, { includeDeleted: true }) !== null);
  check('过期那条真的没了', store.get(oldRec.id, { includeDeleted: true }) === null);
  check('purgeExpired 默认天数 = 30', store.purgeExpired().days === 30 && store.TRASH_RETENTION_DAYS === 30);
  check('过期清理后回收站只剩刚删的那条', store.countTrash() === 1 && store.listTrash()[0].id === freshRec.id, store.countTrash());
  store.purge(freshRec.id);
  check('把剩下那条也彻底删掉，回收站清零', store.countTrash() === 0, store.countTrash());

  /* ================================================================ *
   * 3. IPC 通道
   * ================================================================ */
  const handlers = {};
  /** data:export 的保存对话框：直接落到 tmp 下（P2-6 用），固定文件名便于读回来验 */
  const exportFile = path.join(tmp, 'p26-export.json');
  const fakeIpc = {
    handle(channel, fn) {
      handlers[channel] = fn;
    }
  };
  require(path.join(proj, 'electron', 'ipc', 'ipc-records')).register({
    // v0.43.0 起各域统一用 deps.handle 注册通道（默认带解锁守卫），
    // 这里给一个直通版本，测的仍是回收站业务本身。
    handle: (channel, fn) => fakeIpc.handle(channel, fn),
    ipcMain: fakeIpc,
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: exportFile }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] })
    },
    shell: { openPath: async () => '' },
    app: { getPath: () => tmp },
    store,
    path,
    fs,
    getWindow: () => null,
    getSettings: () => ({}),
    loadSettings: () => {},
    publicSettings: () => ({}),
    assertUnlocked: () => {},
    assertPathIn: () => null,
    rememberPicked: () => '',
    isLocked: () => false
  });

  const TRASH_CHANNELS = [
    'records:trash-list',
    'records:trash-count',
    'records:trash-restore',
    'records:trash-purge',
    'records:trash-clear'
  ];
  check(
    '注册了 5 条回收站通道',
    TRASH_CHANNELS.every((ch) => typeof handlers[ch] === 'function'),
    TRASH_CHANNELS.filter((ch) => typeof handlers[ch] !== 'function')
  );

  const ipcRec = store.save({ collection: 'pages', data: { name: '走 IPC 删的' }, tags: [] });
  await handlers['records:remove']({}, { id: ipcRec.id });
  const trashList = await handlers['records:trash-list']({});
  check('trash-list 能读到刚删的记录', trashList.length === 1 && trashList[0].id === ipcRec.id, trashList.map((r) => r.id));
  check('trash-count 与列表一致', (await handlers['records:trash-count']({})) === 1);
  check(
    'trash-restore 恢复成功',
    (await handlers['records:trash-restore']({}, { id: ipcRec.id })) === true &&
      store.list('pages').some((r) => r.id === ipcRec.id)
  );
  check('trash-restore 对不存在的 id 返回 false', (await handlers['records:trash-restore']({}, { id: 'r_nope' })) === false);

  await handlers['records:remove']({}, { id: ipcRec.id });
  check('trash-purge 彻底删除', (await handlers['records:trash-purge']({}, { id: ipcRec.id })) === true);
  check('彻底删除后 countTrash = 0', (await handlers['records:trash-count']({})) === 0);

  const batch = [
    store.save({ collection: 'pages', data: { name: '批量1' }, tags: [] }),
    store.save({ collection: 'pages', data: { name: '批量2' }, tags: [] })
  ];
  for (const r of batch) await handlers['records:remove']({}, { id: r.id });
  const clearRes = await handlers['records:trash-clear']({});
  check('trash-clear 报出清空条数', clearRes && clearRes.removed === 2, clearRes);
  check('清空后列表为空', (await handlers['records:trash-list']({})).length === 0);

  /* ================================================================ *
   * 3b. P2-5：records:list / records:get 的 maskSecrets 显式开关
   *
   * 原缺陷：IPC 回传的是完整明文，展示层的遮罩（*** 、「已填写（不在这里显示）」）
   * 只是 UI 表现，devtools 里看 IPC 回包就是原值。
   * 现状口径（本地单用户可信域）写进了 ipc-records.js 的文件头；本批次加的是
   * 「**调用方显式要遮罩**」的那条路：maskSecrets:true → 密钥字段在**主进程**就打码。
   * 默认仍回明文（现有 UI 全都要明文：复制密码 / 编辑账号 / 拼 cURL）。
   * ================================================================ */
  {
    const PW_MARK = 'PlainPw-P25-2026';
    const siteRec = store.save({
      collection: 'sites',
      data: {
        name: 'P2-5 站点',
        url: 'https://p25.example.com',
        accounts: [{ user: 'admin', password: PW_MARK }]
      },
      tags: []
    });

    const plain = await handlers['records:get']({}, { id: siteRec.id });
    const plainPw = plain && plain.data && plain.data.accounts && plain.data.accounts[0] && plain.data.accounts[0].password;
    check('P2-5：默认（不带 maskSecrets）仍回完整明文（界面要拿它做复制/编辑）', plainPw === PW_MARK, String(plainPw).slice(0, 20));

    const masked = await handlers['records:get']({}, { id: siteRec.id, maskSecrets: true });
    const maskedPw = masked && masked.data && masked.data.accounts && masked.data.accounts[0] && masked.data.accounts[0].password;
    check('P2-5：maskSecrets:true → get 的密码在主进程就打成 ***', /^\*+$/.test(String(maskedPw)), String(maskedPw).slice(0, 20));
    check('P2-5：maskSecrets:true 的回包里搜不到原密码', JSON.stringify(masked).indexOf(PW_MARK) < 0, JSON.stringify(masked).slice(0, 120));
    check(
      'P2-5：maskSecrets 只遮密钥字段，别的字段还在（不是把整条抹成空）',
      // 注意：maskEverything 会顺带把 URL 主机名换成 host-N（那是它本来的规则，不是 bug）
      !!(masked && masked.data && masked.data.name === 'P2-5 站点' && /^https:\/\/host-\d+$/.test(String(masked.data.url))),
      masked && masked.data
    );
    /* maskSecrets 不改入参：store 里的原记录还是明文（再读一次不带 maskSecrets 的） */
    const again = await handlers['records:get']({}, { id: siteRec.id });
    check(
      'P2-5：maskSecrets 不改入参（store 里的原记录还是明文）',
      !!(again && again.data && again.data.accounts && again.data.accounts[0] && again.data.accounts[0].password === PW_MARK),
      again && again.data && again.data.accounts
    );

    const page = await handlers['records:list']({}, { collection: 'sites', maskSecrets: true });
    const hit = (page.items || []).find((r) => r.id === siteRec.id);
    check(
      'P2-5：maskSecrets:true → list 的 items 里密码也打码',
      JSON.stringify(page).indexOf(PW_MARK) < 0,
      hit && hit.data && hit.data.accounts
    );
    check('P2-5：maskSecrets:true 时 list 的 {items,total,truncated} 契约不变',
      !!(page && Array.isArray(page.items) && typeof page.total === 'number' && typeof page.truncated === 'boolean'),
      page && Object.keys(page));
    await handlers['records:remove']({}, { id: siteRec.id });
  }

  /* ================================================================ *
   * 3c. P2-6：普通导出（!includeSecrets）对自由文本字段按内容脱敏
   *
   * 原缺陷：data:export 只清 SECRET_KEYS（sites 的 accounts[].password / variables[].value），
   * 而 apis.headers / apis.body / apis.params / apis.respExample / sqls.sql 这类
   * **自由文本字段始终明文** —— 它们正是 `Authorization: Basic xxx`、`{"token":"abc"}`、
   * `password='TopSecret'` 最常出现的地方。
   * 现在：这些字段经 `EXPORT_MASK_FIELDS` 声明 + 三层脱敏（值形状 / JSON 按名 / 键名对）。
   * ================================================================ */
  {
    const collections = require(path.join(proj, 'shared', 'collections.js'));
    const DECL = collections.EXPORT_MASK_FIELDS || {};
    check(
      'P2-6：EXPORT_MASK_FIELDS 声明了 apis 的 headers/body（导出脱敏的事实源）',
      (DECL.apis || []).indexOf('headers') >= 0 && (DECL.apis || []).indexOf('body') >= 0,
      DECL
    );
    check('P2-6：EXPORT_MASK_FIELDS 声明了 sqls 的 sql', (DECL.sqls || []).indexOf('sql') >= 0, DECL.sqls);
    check(
      'P2-6：EXPORT_MASK_FIELDS 和 SECRET_KEYS 是两张表（导出脱敏不等于「加密 + 清空」）',
      Object.keys(collections.SECRET_KEYS).indexOf('apis') < 0,
      Object.keys(collections.SECRET_KEYS)
    );

    const apiRec = store.save({
      collection: 'apis',
      data: {
        name: 'P2-6 接口',
        url: 'https://p26.example.com/x',
        headers: 'Authorization: Bearer SECRETTOKEN_P26\nX-Api-Key: abc123',
        body: '{"token":"BodySecret-P26","orderNo":"1"}'
      },
      tags: []
    });
    const sqlRec = store.save({
      collection: 'sqls',
      data: { name: 'P2-6 SQL', sql: "select * from t where password='SqlSecret-P26'" },
      tags: []
    });

    const res = await handlers['data:export']({}, { includeSecrets: false, collection: null, ids: null });
    check('P2-6：普通导出照常成功并回条数', !!(res && res.ok === true && res.count >= 2), res);
    check('P2-6：回执报出脱敏了几个字段（可观测）', typeof res.maskedFields === 'number' && res.maskedFields >= 3, res && res.maskedFields);
    check('P2-6：回执标明「这次不含密钥」', res.containsSecrets === false, res && res.containsSecrets);

    const written = fs.readFileSync(exportFile, 'utf8');
    check('P2-6：导出的文件里搜不到 body 里的 token 原文', written.indexOf('BodySecret-P26') < 0, 'still leaking');
    check('P2-6：导出的文件里搜不到 SQL 里写死的密码', written.indexOf('SqlSecret-P26') < 0, 'still leaking');
    check('P2-6：导出的文件里搜不到 Bearer 令牌', written.indexOf('SECRETTOKEN_P26') < 0, 'still leaking');
    check('P2-6：导出的文件里搜不到 X-Api-Key 的值', written.indexOf('abc123') < 0, 'still leaking');

    const bodyOut = JSON.parse(written);
    const apiOut = bodyOut.records.find((r) => r.id === apiRec.id);
    const sqlOut = bodyOut.records.find((r) => r.id === sqlRec.id);
    check(
      'P2-6：body 里的 token 键被按名打码（其余字段原样）',
      !!(apiOut && /\{"token":"\*\*\*","orderNo":"1"\}/.test(String(apiOut.data.body))),
      apiOut && apiOut.data && apiOut.data.body
    );
    check(
      'P2-6：headers 的 X-Api-Key 值被按名打码（键名留着）',
      !!apiOut && /X-Api-Key: \*\*\*/.test(String(apiOut.data.headers)),
      apiOut && apiOut.data && apiOut.data.headers
    );
    check(
      'P2-6：SQL 里 password= 的值被按名打码（SQL 结构仍可读）',
      !!sqlOut && /password='\*\*\*'/.test(String(sqlOut.data.sql)) && /select \* from t where/.test(String(sqlOut.data.sql)),
      sqlOut && sqlOut.data && sqlOut.data.sql
    );

    /* includeSecrets=true 是「整库含明文备份」：那是备份语义，不许脱（否则恢复不回去） */
    const res2 = await handlers['data:export']({}, { includeSecrets: true, collection: null, ids: null });
    check('P2-6：includeSecrets:true 照常成功', !!(res2 && res2.ok === true), res2);
    check('P2-6：includeSecrets:true 时不动内容（备份语义）', res2.maskedFields === 0, res2.maskedFields);
    check('P2-6：includeSecrets:true 的回执标明「含明文」', res2.containsSecrets === true, res2.containsSecrets);
    const written2 = fs.readFileSync(exportFile, 'utf8');
    check('P2-6：含密钥导出里确实还有原值（用户要的就是这个）', written2.indexOf('BodySecret-P26') >= 0, 'missing secrets');

    store.remove(apiRec.id);
    store.remove(sqlRec.id);
  }

  /* ================================================================ *
   * 3d. P3-4：backup:restore 外来 .db 覆盖整库 —— 先验再问，再执行
   *
   * 原缺陷：这个通道直接把 file 丢给 store.restoreFrom，调用方（含脚本）可以在
   * 没让用户看过一眼的情况下把外来 .db 盖上去。store 内部其实**已有**结构校验
   * （inspectDbFile → 关键表/列 / integrity_check / 版本上限），缺的是边界这一层的
   * 「先告诉用户要覆盖什么、等他点头」。
   * 新契约（三次测试各钉一件事）：
   *   ① 验不过 → 带 code 的拒绝，一条数据不动；
   *   ② 验得过但没带 confirm → { ok:false, code:'NEED_CONFIRM', recordCount, fromVersion }，不动库；
   *   ③ confirm:true → 真恢复。
   * ================================================================ */
  {
    const dir = path.join(tmp, 'p34');
    fs.mkdirSync(dir, { recursive: true });
    const fake = path.join(dir, 'not-a-db.db');
    fs.writeFileSync(fake, 'not a database', 'utf8');
    const r1 = await handlers['backup:restore']({}, { file: fake });
    check(
      'P3-4：不是数据库的 .db → 带 code 的拒绝（不再直接往下走）',
      !!(r1 && r1.ok === false && typeof r1.code === 'string' && r1.code.length > 0),
      r1
    );
    check(
      'P3-4：被拒的文案说清是「文件不是可用的库」（文案来自 store.inspectDbFile）',
      /不是可用的数据库文件|损坏|打不开/.test(String(r1 && r1.message)),
      r1 && r1.message
    );

    const missingFile = path.join(dir, 'nope.db');
    const r2 = await handlers['backup:restore']({}, { file: missingFile });
    check('P3-4：文件不存在 → DB_NOT_FOUND（带 code）', !!(r2 && r2.ok === false && r2.code === 'DB_NOT_FOUND'), r2 && r2.code);

    /* 造一份**合法**备份，验「不带 confirm 先问一句」 */
    const bk = store.backup();
    check('P3-4：备份造得出来（前置条件）', !!bk && fs.existsSync(bk), bk);
    const before = store.listPage('pages').total;
    /*
     * 备份目录里的那份：界面那个「恢复」按钮前面已经有 Popconfirm，**不再问第二遍**
     * （否则现有 UI 会看起来没反应 —— 那是本批次必须避免的回归）。
     */
    const inBackupDir = await handlers['backup:restore']({}, { file: path.basename(bk) });
    check(
      'P3-4：备份目录里的 .db 不再重复问（界面那个入口已经有 Popconfirm）',
      !!(inBackupDir && inBackupDir.ok === true),
      inBackupDir
    );
    /* 从备份目录拷一份到别处（= 从别处拷来的 .db）：这条**要**先问一句 */
    const elsewhere = path.join(dir, 'from-elsewhere.db');
    fs.copyFileSync(bk, elsewhere);
    const ask = await handlers['backup:restore']({}, { file: elsewhere });
    check(
      'P3-4：备份目录外的 .db 且没带 confirm → NEED_CONFIRM（先问一句）',
      !!(ask && ask.ok === false && ask.code === 'NEED_CONFIRM' && ask.needConfirm === true),
      ask
    );
    check('P3-4：NEED_CONFIRM 回执报出要覆盖多少条记录', typeof ask.recordCount === 'number' && ask.recordCount >= 0, ask && ask.recordCount);
    check('P3-4：NEED_CONFIRM 回执报出结构版本（用户能判断这份备份新不新）', typeof ask.fromVersion === 'number', ask && ask.fromVersion);
    check('P3-4：问一句的时候**库一条没动**', store.listPage('pages').total === before, store.listPage('pages').total);

    const done = await handlers['backup:restore']({}, { file: elsewhere, confirm: true });
    check('P3-4：带 confirm:true 才真恢复', !!(done && done.ok === true), done);
    /* 问过一次并执行后，「已确认」标记用过即销：再调一次又要问 */
    const again = await handlers['backup:restore']({}, { file: elsewhere });
    check(
      'P3-4：「已确认」用过即销（同一条不能反复放行）',
      !!(again && again.ok === false && again.code === 'NEED_CONFIRM'),
      again
    );
  }

  /* ================================================================ *
   * 4. 前端接线（静态检查：这几个文件不能漏）
   * ================================================================ */
  const readSrc = (rel) => fs.readFileSync(path.join(proj, rel), 'utf8');
  const trashPage = readSrc('src/pages/TrashPage.tsx');
  check('有回收站页面', trashPage.indexOf('回收站') > 0, 'missing');
  check('回收站显示自动清除倒计时', /天后自动清除/.test(trashPage), 'no countdown');
  check('彻底删除有二次确认文案', /不可撤销，也无法从回收站恢复/.test(trashPage), 'no confirm text');
  check('支持批量操作', /rowSelection/.test(trashPage) && /恢复所选/.test(trashPage), 'no batch');
  check('侧栏有回收站入口', /回收站/.test(readSrc('src/components/Sidebar.tsx')), 'no sidebar entry');

  /* ============================================================
   * App.tsx 落点检查（评审 §4.6 S4）
   *
   * 旧断言：/route\.type === 'trash'/ —— 守的约定是「回收站能从路由进得去，
   * 而且真的渲染出回收站页面」，不是「源码里必须写这个表达式」。
   * 改造后路由是判别联合 + 一处 switch：
   *   1) Route 联合里要有 type: 'trash' 这个成员（不然这个页面根本进不来）；
   *   2) switch 里要有 case 'trash' 且落在一个组件上（不是 null / 空白）。
   * 两处都读到才算接上 —— 只改一处会掉进 <PageMissing> 或者编译报错。
   * ============================================================ */

  /** 从 head 起的第一段连续正文（到空行为止）：类型联合没有括号收尾，用它截 */
  function firstParagraph(src, head) {
    const at = src.indexOf(head);
    if (at < 0) return '';
    const end = src.indexOf('\n\n', at);
    return src.slice(at, end < 0 ? src.length : end);
  }

  /**
   * 非工具页落点：Route 联合里有这个 type 成员 **且** switch 里有 case 落到组件。
   *
   * v0.74.5：Route 联合从 App.tsx 搬到了 src/route.ts（页面也要 import 它做类型检查，
   * 留在 App.tsx 会形成 App → 页面 → App 的循环依赖）。
   * 所以这里**两个文件都要看**：联合在 route.ts，switch 在 App.tsx。
   * 只查一处会让这条断言在搬家的那天静默失去意义。
   */
  function appRouteCaseShipped(appSrc, type) {
    const routeSrc = readSrc('src/route.ts');
    const union = firstParagraph(routeSrc, 'export type Route') || firstParagraph(appSrc, 'export type Route');
    const inUnion = new RegExp("type:\\s*'" + type + "'").test(union);
    const inSwitch = new RegExp("case\\s+'" + type + "'\\s*:([\\s\\S]{0,200}?)return\\s+<").test(appSrc);
    return !!(union && inUnion && inSwitch);
  }

  check(
    "App 有 trash 落点（Route 联合的 type:'trash' + switch 的 case）",
    appRouteCaseShipped(readSrc('src/App.tsx'), 'trash'),
    'no route'
  );
  check(
    '列表页删除文案改成「移入回收站」',
    /移入回收站/.test(readSrc('src/components/CollectionPage.tsx')) &&
      /之后可以在回收站里恢复/.test(readSrc('src/components/RecordDetail.tsx')),
    'copy not updated'
  );
  check('SQL 表单里有「转化为变量」按钮', /转化为变量/.test(readSrc('src/components/RecordForm.tsx')), 'no button');
  check(
    '只给 sqls 的 sql 字段显示按钮',
    /*
   * v0.92.3：能力开关化 —— 现在验「配置声明 sqlEditorField = sql」+「表单读这个能力」，
   * 光验其中一边都会放走真问题（配置漏了按钮消失；代码没读配置则能力形同虚设）。
   */
  (() => {
    const formsrc = readSrc('src/components/RecordForm.tsx');
    const { COLLECTIONS } = require(require('path').join(__dirname, '..', 'shared', 'collections.js'));
    const sqls = COLLECTIONS.find((c) => c.key === 'sqls');
    const confOk = !!(sqls && sqls.capabilities && sqls.capabilities.sqlEditorField === 'sql');
    const codeOk = /capabilitiesOf\(conf\)\.sqlEditorField === f\.key/.test(formsrc);
    return confOk && codeOk;
  })(),
    'guard missing'
  );
  check('主进程装配层没被塞业务代码', !/trash|recycle|回收站/i.test(readSrc('electron/main.js')), 'main.js touched');
  check('回收站通道加在 ipc-records.js 里', /records:trash-list/.test(readSrc('electron/ipc/ipc-records.js')), 'wrong file');

  store.close();

  /* ---- 汇总 ---- */
  const failed = results.filter((r) => !r.ok);
  console.log('\n===== 回收站 + SQL 转变量测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});