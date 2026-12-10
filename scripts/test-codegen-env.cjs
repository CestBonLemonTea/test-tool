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
    listPage: () => ({ items: [], total: 0, truncated: false }),
    // codegen:save 会往「生成台账」记一笔；假库没这张表，给个空实现免得刷 console.warn
    upsertCodegenOutputs: () => {}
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

/** 同上，但返回整个结果（要读 envVarsReceipt 回执 / warnings） */
async function generateRes(payload) {
  return await handlers['codegen:preview']({}, { targetKey: 'java-restassured', ...payload });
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

  /* ---- v0.81.3：根地址留空 → 从站点地址派生（导入模板只有 url 的形状） ---- */
  setDb({ currentSiteId: 's1', sites: [{ id: 's1', data: { url: 'https://auto.example.com/admin' } }] });
  putApi('a4b', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });
  code = await generate({ apiId: 'a4b' });
  check(
    '环境只填了地址、根地址留空 → 生成器用派生出来的根地址',
    !!code && code.indexOf('https://auto.example.com/api/v1/refund') >= 0,
    code ? codeOnly(code).split('\n').slice(0, 3) : '生成失败'
  );
  check(
    '派生只取 origin：address 里的 /admin 不该混进接口地址',
    !!code && codeOnly(code).indexOf('https://auto.example.com/admin/api') < 0,
    ''
  );

  // 负向：连地址里的域名都没有（url 只有 /admin）→ 仍原样透传，不编地址
  setDb({ currentSiteId: 's1', sites: [{ id: 's1', data: { baseUrl: '', url: '/admin' } }] });
  putApi('a4c', { name: '退款', method: 'POST', url: '/api/v1/refund', module: '支付' });
  code = await generate({ apiId: 'a4c' });
  check(
    '地址也只有路径（/admin）→ 仍原样透传（no-base），不凭空造域名',
    !!code && codeOnly(code).indexOf('post("/api/v1/refund")') >= 0 && codeOnly(code).indexOf('/admin/api') < 0,
    code ? codeOnly(code).split('\n').slice(0, 3) : '生成失败'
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

  /* ============================================================
   * 7. 环境变量（v0.82.0）：{{name}} → 值
   *
   * 这些断言都要求**真走 IPC**：变量表是从库里站点记录里现查的，
   * 只在 buildContext 里测就测不到「选哪套环境的变量」这一步。
   * ============================================================ */
  /** 带变量的站点（variables 是界面存盘的 JSON 字符串形状） */
  const siteVars = (id, baseUrl, variables) => ({
    id,
    data: { baseUrl, variables: JSON.stringify(variables) }
  });

  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'ver', value: 'v2' }])]
  });
  putApi('e1', { name: '变量在路径里', method: 'GET', url: '/api/{{ver}}/refund', module: '支付' });
  code = await generate({ apiId: 'e1' });
  check(
    '路径里的 {{ver}} 先替换、再拼当前环境根地址（顺序不能反）',
    !!code && code.indexOf('https://test.example.com/api/v2/refund') >= 0,
    code ? codeOnly(code).split('\n')[0] : '生成失败'
  );
  check('顺序反了会出现的坏地址（环境里套一份完整地址）不存在', !!code && codeOnly(code).indexOf('https://test.example.com/https://') < 0, '');

  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'host', value: 'https://real.example.com' }])]
  });
  putApi('e2', { name: '变量整条地址', method: 'GET', url: '{{host}}/api/x', module: '支付' });
  code = await generate({ apiId: 'e2' });
  check('变量替换后本身就是完整地址 → 用它，不再叠环境根地址', !!code && code.indexOf('https://real.example.com/api/x') >= 0, '');
  check('变量给出完整地址时不会冒出现环境的域名', !!code && codeOnly(code).indexOf('test.example.com') < 0, '');

  setDb({
    currentSiteId: 'v1',
    sites: [
      siteVars('v1', 'https://test.example.com', [{ key: 'tenant', value: 't-current' }]),
      siteVars('v2', 'https://pay.example.com', [{ key: 'tenant', value: 't-bound' }])
    ]
  });
  putApi('e3', { name: '绑定的环境优先取变量', method: 'POST', url: '/open/{{tenant}}', module: '支付', siteId: 'v2' });
  code = await generate({ apiId: 'e3' });
  check('接口绑了环境 → 变量从**绑定环境**取', !!code && code.indexOf('https://pay.example.com/open/t-bound') >= 0, '');
  check('不会混进当前环境的变量值', !!code && code.indexOf('t-current') < 0, '');

  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'tenant', value: 't-current' }])]
  });
  putApi('e4', { name: '没绑定就用当前环境', method: 'GET', url: '/api/{{tenant}}', module: '支付' });
  code = await generate({ apiId: 'e4' });
  check('接口没绑环境 → 变量从当前环境取', !!code && code.indexOf('https://test.example.com/api/t-current') >= 0, '');

  /* ---- 请求头 / query / 请求体 里的占位 ---- */
  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'tenant', value: 't-01' }, { key: 'uid', value: 'u-42' }])]
  });
  putApi('h1', {
    name: '头和体里的变量',
    method: 'POST',
    url: '/api/order',
    module: '支付',
    paramTable: '[{"name":"X-Tenant","in":"header","example":"{{tenant}}"},{"name":"token","in":"query","example":"{{uid}}"}]',
    bodyType: 'json',
    body: '{"userId":"{{uid}}","note":"{{tenant}}"}'
  });
  code = await generate({ apiId: 'h1' });
  check('请求头里的占位被替换', !!code && /header\("X-Tenant", "t-01"\)/.test(code), '');
  check('query 参数里的占位被替换', !!code && code.indexOf('t-01') >= 0 && code.indexOf('"u-42"') >= 0, '');
  check('请求体里的占位被替换', !!code && code.indexOf('u-42') >= 0, '');

  /* ---- 一个环境都没选：变量全部「未定义」，占位原样留 ---- */
  setDb({ currentSiteId: '', sites: [] });
  putApi('e6', { name: '没环境', method: 'GET', url: '/api/{{ver}}/x', module: '支付' });
  {
    const res = await generateRes({ apiId: 'e6' });
    check('没选环境 → 占位原样保留（不猜变量值）', !!res.ok && res.code.indexOf('/api/{{ver}}/x') >= 0, '');
    check('没选环境 → 回执 missing 里有它', !!res.ok && res.envVarsReceipt.missing.indexOf('ver') >= 0, res.ok ? res.envVarsReceipt : res);
  }

  /* ---- 取不到值：原样保留 + 警告 + 回执 ---- */
  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'uid', value: 'u-42' }])]
  });
  putApi('e5', { name: '缺变量', method: 'GET', url: '/api/{{nobody}}/x', module: '支付' });
  {
    const res = await generateRes({ apiId: 'e5' });
    check('取不到值的占位原样留在代码里（不换空串）', !!res.ok && res.code.indexOf('{{nobody}}') >= 0, '');
    check('取不到值的占位不会被替换成空串', !!res.ok && res.codeOnly === undefined && res.code.indexOf('/api//x') < 0, '');
    check('取不到值 → 有警告', !!res.ok && Array.isArray(res.warnings) && res.warnings.some((w) => /nobody/.test(w)), res.ok ? res.warnings : res);
    check(
      '取不到值 → 回执 missing 里有它',
      !!res.ok && res.envVarsReceipt && JSON.stringify(res.envVarsReceipt.missing) === '["nobody"]',
      res.ok ? res.envVarsReceipt : res
    );
    check('回执形状：used / secrets / missing 三个数组都在', !!res.ok && Array.isArray(res.envVarsReceipt.used) && Array.isArray(res.envVarsReceipt.secrets) && Array.isArray(res.envVarsReceipt.missing), '');
  }

  /* ---- 密钥：java 用 System.getProperty，明文绝不进代码 ---- */
  setDb({
    currentSiteId: 'v1',
    sites: [
      siteVars('v1', 'https://test.example.com', [
        { key: 'token', value: 'PLAINTEXT-SECRET', secret: true },
        { key: 'uid', value: 'u-42' }
      ])
    ]
  });
  putApi('s1j', {
    name: '密钥',
    method: 'Get',
    url: '/api/me?t={{token}}',
    module: '支付',
    paramTable: '[{"name":"Authorization","in":"header","example":"Bearer {{token}}"}]'
  });
  {
    const res = await generateRes({ apiId: 's1j' });
    check('java：密钥换成 System.getProperty(名, 空默认)', !!res.ok && res.code.indexOf('System.getProperty("token", "")') >= 0, '');
    check('java：代码里绝不出现密钥明文', !!res.ok && res.code.indexOf('PLAINTEXT-SECRET') < 0, '');
    check(
      'java：注释里也不出现明文（只显示占位）',
      !!res.ok && (res.code.match(/PLAINTEXT-SECRET/g) || []).length === 0,
      ''
    );
    check('回执 secrets 里有 token', !!res.ok && res.envVarsReceipt.secrets.indexOf('token') >= 0, res.ok ? res.envVarsReceipt : res);
    check('回执 used 里也有 token（它确实换成了读配置）', !!res.ok && res.envVarsReceipt.used.indexOf('token') >= 0, res.ok ? res.envVarsReceipt : res);
  }

  /* ---- 密钥：python 用 os.environ.get，import os 只出现一次 ---- */
  {
    const res = await handlers['codegen:preview']({}, { targetKey: 'python-pytest', apiId: 's1j' });
    check('python：密钥换成 os.environ.get(大写, 空默认)', !!res.ok && res.code.indexOf('os.environ.get("TOKEN", "")') >= 0, res.ok ? '' : res);
    check('python：代码里绝不出现密钥明文', !!res.ok && res.code.indexOf('PLAINTEXT-SECRET') < 0, '');
    check('python：按需补了 import os', !!res.ok && /^\s*import os\s*$/m.test(res.code), '');
    check(
      'python：import os 只出现一次（不重复 import）',
      !!res.ok && (res.code.match(/^\s*import os\s*$/gm) || []).length === 1,
      res.ok ? (res.code.match(/^\s*import os\s*$/gm) || []).length : res
    );
  }
  {
    // 没有密钥变量的 python 产物不该凭空多一行 import os
    putApi('s1n', { name: '普通', method: 'GET', url: '/api/x', module: '支付' });
    const res = await handlers['codegen:preview']({}, { targetKey: 'python-pytest', apiId: 's1n' });
    check(
      'python：没有密钥变量时不加 import os（不制造无用的 import）',
      !!res.ok && (res.code.match(/^\s*import os\s*$/gm) || []).length === 0,
      res.ok ? '' : res
    );
  }

  /* ---- OpenAPI 来源（apiData）不参与变量替换 ---- */
  setDb({
    currentSiteId: 'v1',
    sites: [siteVars('v1', 'https://test.example.com', [{ key: 'ver', value: 'v2' }])]
  });
  {
    const res = await generateRes({
      apiData: { name: '外来', method: 'GET', url: 'https://openapi.example.net/{{ver}}/x', module: '外部' }
    });
    check('OpenAPI 来源的地址不做变量替换（和「不拼环境地址」同一个取舍）', !!res.ok && res.code.indexOf('{{ver}}') >= 0, '');
    check('OpenAPI 来源不产生 used 回执', !!res.ok && res.envVarsReceipt && res.envVarsReceipt.used.length === 0, res.ok ? res.envVarsReceipt : res);
  }

  /* ---- 多接口：每条按各自的绑定环境取变量 ---- */
  setDb({
    currentSiteId: 'v1',
    sites: [
      siteVars('v1', 'https://test.example.com', [{ key: 'tag', value: 'tag-current' }]),
      siteVars('v2', 'https://pay.example.com', [{ key: 'tag', value: 'tag-bound' }])
    ]
  });
  putApi('mv1', { name: 'A', method: 'GET', url: '/a/{{tag}}', module: 'M' });
  putApi('mv2', { name: 'B', method: 'GET', url: '/b/{{tag}}', module: 'M', siteId: 'v2' });
  {
    const res = await generateRes({ apiIds: ['mv1', 'mv2'] });
    check('多接口：跟随当前环境的那条用自己的变量', !!res.ok && res.code.indexOf('https://test.example.com/a/tag-current') >= 0, '');
    check('多接口：绑定环境的那条用绑定环境的变量', !!res.ok && res.code.indexOf('https://pay.example.com/b/tag-bound') >= 0, '');
    check('多接口：回执里能看到变量名', !!res.ok && res.envVarsReceipt.used.indexOf('tag') >= 0, res.ok ? res.envVarsReceipt : res);
  }

  /* ============================================================
   * 8. codegen:save 的返回值也带回执
   *
   * 真写盘会污染工作区，所以这里把 fs 的两个写操作临时换成空函数：
   * 走的仍然是 save handler 的完整分支（生成 → 校验文件名 → 返回），
   * 只是最后那一下落盘不真的落。文件句柄/目录都没碰。
   * ============================================================ */
  {
    setDb({
      currentSiteId: 'v1',
      sites: [siteVars('v1', 'https://test.example.com', [{ key: 'userId', value: 'u-42' }])]
    });
    putApi('sv1', { name: '保存回执', method: 'GET', url: '/api/u/{{userId}}', module: '支付' });

    const origExists = fs.existsSync;
    const origWrite = fs.writeFileSync;
    const origMkdir = fs.mkdirSync;
    fs.existsSync = () => false;
    fs.writeFileSync = () => {};
    fs.mkdirSync = () => {};
    let saved;
    try {
      saved = await handlers['codegen:save']({}, { targetKey: 'java-restassured', apiId: 'sv1', dir: path.join(ROOT, '_never_written') });
    } finally {
      fs.existsSync = origExists;
      fs.writeFileSync = origWrite;
      fs.mkdirSync = origMkdir;
    }
    check('codegen:save 返回了 ok', !!saved && saved.ok === true, saved);
    check(
      'codegen:save 的返回值带 envVarsReceipt 回执（界面保存后也要能提示缺变量）',
      !!saved && saved.ok && saved.envVarsReceipt && saved.envVarsReceipt.used.indexOf('userId') >= 0,
      saved
    );
    check('codegen:save 没改动已有字段（file / filename 还在）', !!saved && typeof saved.file === 'string' && typeof saved.filename === 'string', saved);
  }

  /* ============================================================
   * 9. 接口积木（shared/apiFlowGen.js）里的变量替换
   *
   * 为什么放在这个套件：它和 codegen 是「同一份环境变量、两个落点」，
   * 分开写会让「流程换了、单接口没换」这种漂移没人看得见。
   * 这里直接调纯函数（不经过 IPC）：流程的步骤快照是渲染层传下来的，
   * 环境变量表同样是调用方给的，不需要假库。
   * ============================================================ */
  {
    const { generateApiFlow } = require(path.join(ROOT, 'shared', 'apiFlowGen.js'));
    const { substituteEnvVars } = require(path.join(ROOT, 'shared', 'envResolve.js'));
    const flowVars = [
      { key: 'tag', value: 'ft-01', secret: false },
      { key: 'token', value: 'FLOW-PLAINTEXT', secret: true }
    ];
    const flow = generateApiFlow({
      lang: 'java',
      baseUrl: 'https://test.example.com',
      envVars: flowVars,
      envSub: substituteEnvVars,
      steps: [{ actionId: 'call', params: { method: 'GET', path: '/api/{{tag}}/x', headers: 'X-Tag: {{tag}}', body: '', as: 'resp1' } }]
    });
    check('流程：路径里的占位被替换', flow.code.indexOf('/api/ft-01/x') >= 0, flow.code.split('\n').slice(0, 3));
    check('流程：请求头里的占位被替换', flow.code.indexOf('X-Tag') >= 0 && flow.code.indexOf('ft-01') >= 0, '');
    check('流程：回执里能看到变量名', flow.envVarsReceipt && flow.envVarsReceipt.used.indexOf('tag') >= 0, flow.envVarsReceipt);

    // 不注入替换函数 = 老流程行为（一个字节都不变）：这条防「顺手改了积木产物」
    const flowOld = generateApiFlow({
      lang: 'java',
      baseUrl: 'https://test.example.com',
      envVars: flowVars,
      steps: [{ actionId: 'call', params: { method: 'GET', path: '/api/{{tag}}/x', headers: '', body: '', as: 'r' } }]
    });
    check('流程：没注入 envSub 时不做替换（保持旧行为）', flowOld.code.indexOf('/api/{{tag}}/x') >= 0, flowOld.code);

    const flowSecret = generateApiFlow({
      lang: 'java',
      baseUrl: '',
      envVars: flowVars,
      envSub: substituteEnvVars,
      steps: [{ actionId: 'call', params: { method: 'GET', path: '/api/x?t={{token}}', headers: '', body: '', as: 'r' } }]
    });
    check('流程：密钥明文绝不进代码', flowSecret.code.indexOf('FLOW-PLAINTEXT') < 0, '');
    check(
      '流程：密钥保留占位并明确告警（流程生成没法安全读配置，不让它悄悄变字面量）',
      flowSecret.code.indexOf('{{token}}') >= 0 && flowSecret.warnings.some((w) => /密钥变量/.test(w)),
      flowSecret.warnings
    );
    check('流程：回执 secrets 里点名（值不在）', flowSecret.envVarsReceipt && flowSecret.envVarsReceipt.secrets.indexOf('token') >= 0, flowSecret.envVarsReceipt);

    // 不是环境变量的 {{name}} 在积木里本来是「流程变量」的老写法，不该被当成没填的变量告警
    const flowRef = generateApiFlow({
      lang: 'java',
      baseUrl: '',
      envVars: [],
      envSub: substituteEnvVars,
      steps: [
        { actionId: 'set-var', params: { name: 'token', value: 'abc' } },
        { actionId: 'call', params: { method: 'GET', path: '/x', headers: 'Authorization: Bearer {{token}}', body: '', as: 'r1' } }
      ]
    });
    check('流程：非环境变量的 {{name}} 仍按流程变量处理，且不产生环境变量告警', flowRef.warnings.length === 0, flowRef.warnings);
  }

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
