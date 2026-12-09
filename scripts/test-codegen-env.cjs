'use strict';
/**
 * 「生成代码时按当前环境拼地址」这条链路的守卫测试（v0.81.0）。
 *
 * ============================================================
 * 为什么单独一个套件
 * ============================================================
 * v0.81.0 起接口记录里的 `url` 允许写相对路径（`/api/refund`）。
 * 生成器拿到相对路径只会照原样写进代码 —— 不报错、不提示，用户跑起来才 404。
 *
 * 拼地址这一步落地在 **IPC 层**（`electron/ipc/ipc-codegen.js` 的 `withEnvUrl`），
 * 因为勾多条接口时数据是主进程从库里查出来的，渲染层根本没见过那些记录。
 * 而 `shared/envResolve.js` 的单测全绿也证明不了这条链路 —— 它们绕过 IPC。
 *
 * 所以这里**真把 IPC handler 注册起来跑一遍**，验的是「记录 → 完整地址 → 代码」。
 *
 * 纯 unit 档：stub 掉 electron，只读仓库文件 + 内存运算。
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const ROOT = path.join(__dirname, '..');

/* ---------- 把 electron 换成 stub（ipc-codegen 需要它） ---------- */
const stubPath = path.join(__dirname, '_stub-electron.cjs');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return stubPath;
  return origResolve.call(this, request, ...args);
};

const ipcCodegen = require(path.join(ROOT, 'electron', 'ipc', 'ipc-codegen.js'));

/* ---------- 可换的假库：每次 setDb 换一套记录 / 站点 / 当前环境 ---------- */
let db = { records: {}, sites: [], currentSiteId: '' };

const handlers = {};
ipcCodegen.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showMessageBox: async () => ({ response: 1 })
  },
  store: {
    get: (id) => db.records[id] || null,
    list: (coll) => (coll === 'sites' ? db.sites : []),
    listPage: () => ({ items: [], total: 0, truncated: false })
  },
  fs,
  path,
  getWindow: () => null,
  getSettings: () => ({ currentSiteId: db.currentSiteId }),
  assertUnlocked: () => {},
  assertPathIn: () => null,
  rememberPicked: () => {}
});

const setDb = (next) => {
  db = { records: {}, sites: [], currentSiteId: '', ...next };
};

/** 把一条接口记录塞进假库 */
const putApi = (id, data) => {
  db.records[id] = { id, data };
};

const site = (id, baseUrl) => ({ id, data: { baseUrl } });

/**
 * 只留代码行：生成器会在注释里举一个 `-DbaseUrl=https://...` 当例子，
 * 那是说明文字，不算「偷偷用了环境地址」。
 */
const codeOnly = (text) =>
  String(text || '')
    .split('\n')
    .filter((l) => !/^\s*(\*|\/\/|#)/.test(l))
    .join('\n');

/** 调一次 codegen:preview，返回生成的 code（失败返回 null） */
async function generate(payload) {
  const res = await handlers['codegen:preview']({}, { targetKey: 'java-restassured', ...payload });
  return res && res.ok ? res.code : null;
}

(async () => {
  /* ============================================================
   * 1. 相对路径 + 当前环境 → 拼成完整地址
   * ============================================================ */
  setDb({ currentSiteId: 's1', sites: [site('s1', 'https://test.example.com')] });
  putApi('a1', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });

  let code = await generate({ apiId: 'a1' });
  check('相对路径按当前环境拼出了完整地址', !!code && code.indexOf('https://test.example.com/api/v1/refund') >= 0, code ? '' : '生成失败');
  check('拼出来的地址里不会出现两条斜杠', !!code && code.indexOf('example.com//api') < 0, '');

  /* ============================================================
   * 2. 接口自己绑了环境 → 用绑定的那条，不看当前环境
   *
   * 这条必须和列表「完整地址」列的判定一模一样：
   * 界面显示 prod 地址、生成的代码却打 test，是最难查的一类错。
   * ============================================================ */
  setDb({
    currentSiteId: 's1',
    sites: [site('s1', 'https://test.example.com'), site('s2', 'https://pay.example.com')]
  });
  putApi('a2', { name: '下单', method: 'POST', url: '/open/order', module: '支付', siteId: 's2' });

  code = await generate({ apiId: 'a2' });
  check('绑定了环境的接口用绑定环境（prod）', !!code && code.indexOf('https://pay.example.com/open/order') >= 0, '');
  check('绑定了环境就不再吃当前环境（test）', !!code && codeOnly(code).indexOf('test.example.com') < 0, '');

  /* ============================================================
   * 3. 拼不出来就原样透传 —— 绝不编一个地址出来
   * ============================================================ */
  setDb({ currentSiteId: '', sites: [site('s1', 'https://test.example.com')] });
  putApi('a3', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });
  code = await generate({ apiId: 'a3' });
  check('没选环境 → 代码里还是相对路径（不替用户选环境）', !!code && code.indexOf('/api/v1/refund') >= 0, '');
  check('没选环境 → 不会冒出任何主机名', !!code && codeOnly(code).indexOf('example.com') < 0, '');

  setDb({ currentSiteId: 's1', sites: [site('s1', '')] });
  putApi('a4', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });
  code = await generate({ apiId: 'a4' });
  check(
    '环境没填根地址 → 也原样透传，不拿 localhost 凑',
    !!code && codeOnly(code).indexOf('/api/v1/refund') >= 0 && codeOnly(code).indexOf('https://localhost') < 0,
    ''
  );

  setDb({ currentSiteId: 's9', sites: [site('s1', 'https://test.example.com')] });
  putApi('a5', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });
  code = await generate({ apiId: 'a5' });
  check('当前环境指向的站点被删了 → 不 panic、仍是相对路径', !!code && code.indexOf('/api/v1/refund') >= 0, code ? '' : '生成失败');

  /* ============================================================
   * 4. 记录本身就是完整地址 → 谁都不许动它
   * ============================================================ */
  setDb({ currentSiteId: 's1', sites: [site('s1', 'https://test.example.com')] });
  putApi('a6', { name: '老记录', method: 'GET', url: 'https://legacy.example.org/v1/ping', module: '支付' });
  code = await generate({ apiId: 'a6' });
  check('老记录（绝对地址）原样保留', !!code && code.indexOf('https://legacy.example.org/v1/ping') >= 0, '');
  check('老记录不会被当前环境改写', !!code && codeOnly(code).indexOf('test.example.com') < 0, '');

  /* ============================================================
   * 5. OpenAPI 文件来源（apiData）不走环境
   *
   * 它是刚解析出来的完整地址，跟「库里那条记录」不是一回事；
   * 在这里再拼一次只会拼出双份路径。
   * ============================================================ */
  setDb({ currentSiteId: 's1', sites: [site('s1', 'https://test.example.com')] });
  code = await generate({
    apiData: { name: '外来', method: 'GET', url: 'https://openapi.example.net/v2/x', module: '外部' }
  });
  check('OpenAPI 来源的地址不被环境改写', !!code && code.indexOf('https://openapi.example.net/v2/x') >= 0, '');
  check('OpenAPI 来源不拼当前环境', !!code && codeOnly(code).indexOf('test.example.com') < 0, '');

  /* ============================================================
   * 6. 多接口：每条各自按自己的绑定/当前环境拼
   * ============================================================ */
  setDb({
    currentSiteId: 's1',
    sites: [site('s1', 'https://test.example.com'), site('s2', 'https://pay.example.com')]
  });
  putApi('m1', { name: 'A', method: 'GET', url: '/a', module: 'M' });
  putApi('m2', { name: 'B', method: 'GET', url: '/b', module: 'M', siteId: 's2' });
  code = await generate({ apiIds: ['m1', 'm2'] });
  check('多接口：跟随当前环境的那条拼 test', !!code && code.indexOf('https://test.example.com/a') >= 0, '');
  check('多接口：绑定环境的那条拼 prod', !!code && code.indexOf('https://pay.example.com/b') >= 0, '');

  /* ---------- 汇总 ---------- */
  const failed = results.filter((r) => !r.ok);
  console.log('===== 生成代码按环境拼地址测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('套件自身抛错：' + ((e && e.stack) || e));
  process.exit(1);
});
