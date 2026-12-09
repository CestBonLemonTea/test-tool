'use strict';
/**
 * 「OpenAPI 文档里的 servers → 环境」这条链路的守卫测试（v0.82.0）。
 *
 * ============================================================
 * 为什么单独一个套件
 * ============================================================
 * 新链路有两段容易坏：
 *   1. 解析（`electron/openapi.js` 的 serversFromDoc）：占位变量补不出、
 *      非 http 协议、尾部斜杠不同导致的「同一条地址算两条」——
 *      这些都不会报错，只会悄悄少建/多建环境；
 *   2. 落库（`electron/ipc/ipc-env.js` 的 sites:createFromServers）：
 *      很容易被写成「upsert」而覆盖用户已经填好的变量和账号。那属于数据事故，
 *      光靠 review 挡不住，必须有测试盯着。
 *
 * 所以这里既跑纯函数，也**真把 IPC handler 注册起来跑一遍**（对照
 * scripts/test-codegen-env.cjs 的写法），验的是「文档 → 记录 → 回执」。
 *
 * 纯 unit 档：stub 掉 electron，只读仓库文件 + 内存运算，不碰真实数据目录。
 */
const path = require('path');
const Module = require('module');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const ROOT = path.join(__dirname, '..');

/* ---------- 把 electron 换成 stub（ipc-env 需要它） ---------- */
const stubPath = path.join(__dirname, '_stub-electron.cjs');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return stubPath;
  return origResolve.call(this, request, ...args);
};

const openapi = require(path.join(ROOT, 'electron', 'openapi.js'));
const ipcEnv = require(path.join(ROOT, 'electron', 'ipc', 'ipc-env.js'));

/* ---------- 可换的假库：每个场景换一套 sites / 当前环境 ---------- */
let store = makeStore([]);
let settings = { currentSiteId: '' };

function makeStore(initialSites) {
  const state = {
    sites: initialSites.slice(),
    saves: 0,
    persisted: 0,
    failSave: false,
    failPersist: false
  };
  state.list = (coll) => (coll === 'sites' ? state.sites : []);
  state.listPage = (coll) => ({ items: coll === 'sites' ? state.sites : [], total: state.sites.length, truncated: false });
  state.save = (input) => {
    if (state.failSave) throw new Error('磁盘满了'); // 用来验「事务回滚 + 不谎报」
    const id = input.id || 'r_new' + (state.saves + 1);
    const rec = { id, collection: input.collection, data: input.data };
    state.sites = state.sites.concat([rec]);
    state.saves += 1;
    return rec;
  };
  state.withTransaction = (fn) => {
    const snapshot = state.sites.slice();
    const savesBefore = state.saves;
    try {
      return fn();
    } catch (e) {
      // 真 store 会 rollback；这里用快照还原模拟同样的语义
      state.sites = snapshot;
      state.saves = savesBefore;
      throw e;
    }
  };
  state.persist = () => {
    if (state.failPersist) throw new Error('persist boom');
    state.persisted += 1;
  };
  return state;
}

const handlers = {};
ipcEnv.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openExternal: async () => {} },
  getWindow: () => null,
  assertUnlocked: () => {},
  rememberPicked: () => {},
  store: {
    list: (coll) => store.list(coll),
    listPage: (coll) => store.listPage(coll),
    save: (input) => store.save(input),
    withTransaction: (fn) => store.withTransaction(fn),
    persist: () => store.persist()
  },
  getSettings: () => settings,
  saveSettings: (patch) => {
    Object.assign(settings, patch || {});
    return settings;
  }
});

/** 每个场景重来一遍：假库、设置、handler 全换新 */
function reset(sites, currentSiteId) {
  store = makeStore(sites || []);
  settings = { currentSiteId: currentSiteId === undefined ? '' : currentSiteId };
}

/** 造一条已有 site 记录 */
const site = (id, name, baseUrl, extra) => ({
  id,
  collection: 'sites',
  data: Object.assign({ name, baseUrl, env: ['test'], variables: '[]' }, extra || {})
});

const create = (payload) => handlers['sites:createFromServers']({}, payload);

(async () => {
  /* ============================================================
   * 1. 纯函数：OpenAPI 3
   * ============================================================ */
  const s3 = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [
      { url: 'https://test.api.com/', description: '测试环境' },
      { url: 'https://prod.api.com/api?from=doc#top', description: '生产环境' }
    ]
  });
  check('OpenAPI3：两条 servers 都解析出来', s3.servers.length === 2, s3.servers);
  check('OpenAPI3：尾部斜杠被去掉', s3.servers[0] && s3.servers[0].baseUrl === 'https://test.api.com', s3.servers[0]);
  check('OpenAPI3：名字用 description', s3.servers[0] && s3.servers[0].name === '测试环境', s3.servers[0]);
  check('OpenAPI3：query / hash 被丢掉，路径保留', s3.servers[1] && s3.servers[1].baseUrl === 'https://prod.api.com/api', s3.servers[1]);
  check('OpenAPI3：env 按关键词推断（测试）', s3.servers[0] && s3.servers[0].env === 'test', s3.servers[0]);
  check('OpenAPI3：env 按关键词推断（生产）', s3.servers[1] && s3.servers[1].env === 'prod', s3.servers[1]);

  const noName = openapi.serversFromDoc({ openapi: '3.0.0', servers: [{ url: 'https://api.example.com:8443/v2' }] });
  check('OpenAPI3：没 description 时用 host 当名字', noName.servers[0] && noName.servers[0].name === 'api.example.com', noName.servers[0]);

  /* ============================================================
   * 2. 纯函数：Swagger 2.0 的 schemes + host + basePath
   * ============================================================ */
  const s2 = openapi.serversFromDoc({
    swagger: '2.0',
    host: 'api.example.com:8080',
    basePath: '/v1/',
    schemes: ['https', 'http']
  });
  check('Swagger2：schemes × host × basePath 拼出两条', s2.servers.length === 2, s2.servers);
  check('Swagger2：https 地址正确且去掉尾部斜杠', s2.servers[0] && s2.servers[0].baseUrl === 'https://api.example.com:8080/v1', s2.servers[0]);
  check('Swagger2：http 地址也在（协议不同算不同地址）', s2.servers[1] && s2.servers[1].baseUrl === 'http://api.example.com:8080/v1', s2.servers[1]);
  check('Swagger2：没 host 时跳过并记账', openapi.serversFromDoc({ swagger: '2.0', basePath: '/v1' }).servers.length === 0, '');

  /* ============================================================
   * 3. 纯函数：占位变量
   * ============================================================ */
  const filled = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [
      {
        url: 'https://{env}.api.com/{basePath}',
        description: '测试',
        variables: { env: { default: 'test' }, basePath: { default: 'v1' } }
      }
    ]
  });
  check('占位变量：用 variables[].default 补齐', filled.servers[0] && filled.servers[0].baseUrl === 'https://test.api.com/v1', filled.servers);

  const unresolved = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [{ url: 'https://{host}/api', description: '没给默认值', variables: { host: { description: '猜不出' } } }]
  });
  check('占位变量补不出时跳过该条', unresolved.servers.length === 0, unresolved.servers);
  check('占位变量补不出时记账（stats.unresolved）', unresolved.stats.unresolved === 1, unresolved.stats);
  check(
    '占位变量补不出时说明原因',
    unresolved.stats.skipped.length === 1 && unresolved.stats.skipped[0].reason.indexOf('host') >= 0,
    unresolved.stats.skipped
  );

  /* ============================================================
   * 4. 纯函数：非 http(s) 被拒 / 去重 / 环境推断
   * ============================================================ */
  const bad = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [{ url: 'ftp://files.api.com' }, { url: 'ws://socket.api.com' }, { url: 'not-a-url' }]
  });
  check('非 http(s) 协议一律不建环境', bad.servers.length === 0, bad.servers);
  check('非法地址记进 stats.invalid', bad.stats.invalid === 3, bad.stats);

  const dup = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [{ url: 'https://api.com/' }, { url: 'https://api.com' }, { url: 'https://api.com?x=1' }]
  });
  check('同一地址（斜杠/query 差异）只算一条', dup.servers.length === 1, dup.servers);
  check('重复的被记进 stats.dup', dup.stats.dup === 2, dup.stats);

  const diffPath = openapi.serversFromDoc({
    openapi: '3.0.0',
    servers: [{ url: 'https://api.com/v1' }, { url: 'https://api.com/v2' }]
  });
  check('同 host 不同路径算两条', diffPath.servers.length === 2, diffPath.servers);

  check('推断：uat 算预发', openapi.inferEnv('', '', 'https://uat.api.com') === 'staging', openapi.inferEnv('https://uat.api.com'));
  check('推断：中文「生产」算生产', openapi.inferEnv('生产环境') === 'prod', openapi.inferEnv('生产环境'));
  check('推断：dev 算测试', openapi.inferEnv('', 'dev.api.com') === 'test', openapi.inferEnv('dev.api.com'));
  check('推断：认不出给「其他」', openapi.inferEnv('latest.api.com') === 'other', openapi.inferEnv('latest.api.com'));

  /* ============================================================
   * 5. IPC：只增不改
   * ============================================================ */
  reset([site('s1', '老测试环境', 'https://test.api.com/', { variables: '[{"key":"user","value":"张三"}]' })], '');
  const r1 = await create({
    servers: [
      { name: '测试环境', baseUrl: 'https://test.api.com', env: 'test' }, // 和已有的同地址 → 跳过
      { name: '预发环境', baseUrl: 'https://uat.api.com', env: 'staging' }
    ]
  });
  check('IPC：同地址已存在时跳过', r1.ok && r1.created.length === 1 && r1.skipped.length === 1, r1);
  check('IPC：跳过原因说得清', r1.skipped[0] && r1.skipped[0].reason.indexOf('已存在') >= 0, r1.skipped);
  check('IPC：老记录的变量没被覆盖', store.sites[0].data.variables === '[{"key":"user","value":"张三"}]', store.sites[0].data);
  check('IPC：新建的那条带 baseUrl 和 env 数组', (() => {
    const rec = store.sites.find((s) => s.data.baseUrl === 'https://uat.api.com');
    return !!rec && Array.isArray(rec.data.env) && rec.data.env[0] === 'staging' && rec.data.variables === '[]';
  })(), store.sites.map((s) => s.data));
  check('IPC：回执里 created 只带 id/name/baseUrl', r1.created[0] && !!r1.created[0].id && r1.created[0].name === '预发环境', r1.created);

  /* ============================================================
   * 6. IPC：同名不同地址追加后缀
   * ============================================================ */
  reset([site('s1', '测试环境', 'https://a.api.com')], '');
  const r2 = await create({ servers: [{ name: '测试环境', baseUrl: 'https://b.api.com', env: 'test' }] });
  check('IPC：同名不同地址追加下标后缀', r2.ok && r2.created[0] && r2.created[0].name === '测试环境 (2)', r2);
  const r2b = await create({ servers: [{ name: '测试环境', baseUrl: 'https://c.api.com', env: 'test' }] });
  check('IPC：再来一条同名 → (3)', r2b.created[0] && r2b.created[0].name === '测试环境 (3)', r2b);

  /* ============================================================
   * 7. IPC：非法入参一律拒绝，且不动数据
   * ============================================================ */
  reset([], '');
  const tooMany = await create({ servers: new Array(21).fill(0).map((_, i) => ({ baseUrl: 'https://x' + i + '.com', env: 'test' })) });
  check('IPC：超过 20 条直接拒绝', !tooMany.ok, tooMany);
  check('IPC：拒绝时不写库', store.saves === 0, store.saves);

  const notArray = await create({ servers: 'https://a.com' });
  check('IPC：servers 不是数组 → 拒绝', !notArray.ok, notArray);

  const mixed = await create({
    servers: [
      { name: '非 http', baseUrl: 'ftp://a.com', env: 'test' },
      { name: '脚本注入', baseUrl: 'javascript:alert(1)', env: 'test' },
      { name: '合法但 env 非法', baseUrl: 'https://ok.com', env: '../../etc' }
    ]
  });
  check('IPC：只建合法的那一条', mixed.ok && mixed.created.length === 1, mixed);
  check('IPC：非法地址进 skipped', mixed.skipped.length === 2, mixed.skipped);
  check('IPC：env 值域外的退化成 other', (() => {
    const rec = store.sites.find((s) => s.data.baseUrl === 'https://ok.com');
    return !!rec && rec.data.env[0] === 'other';
  })(), store.sites.map((s) => s.data));

  reset([], '');
  const empty = await create({ servers: [] });
  check('IPC：空 servers 不动数据', empty.ok && empty.created.length === 0 && store.saves === 0, empty);

  /* ============================================================
   * 8. IPC：当前环境只在一批成功时设一次
   * ============================================================ */
  reset([], '');
  const r3 = await create({
    servers: [
      { name: '预发', baseUrl: 'https://uat.x.com', env: 'staging' },
      { name: '测试', baseUrl: 'https://test.x.com', env: 'test' }
    ]
  });
  const testId = (store.sites.find((s) => s.data.baseUrl === 'https://test.x.com') || {}).id;
  check('IPC：没有当前环境时把「测试」设成当前', r3.currentSiteId === testId && settings.currentSiteId === testId, { r3, settings });

  reset([], 's9');
  const r4 = await create({ servers: [{ name: '测试', baseUrl: 'https://test.y.com', env: 'test' }] });
  check('IPC：已有当前环境时不动它', r4.currentSiteId === 's9', r4);

  reset([], '');
  const r5 = await create({ servers: [{ name: '预发', baseUrl: 'https://uat.z.com', env: 'staging' }] });
  check('IPC：没有测试/其他时不硬设当前环境', r5.ok && r5.currentSiteId === '' && settings.currentSiteId === '', { r5, settings });

  /* ============================================================
   * 9. IPC：写库失败要回滚且不谎报
   * ============================================================ */
  reset([], '');
  store.failSave = true;
  const r6 = await create({ servers: [{ name: '测试', baseUrl: 'https://boom.com', env: 'test' }] });
  check('IPC：写库失败 → ok:false', r6.ok === false, r6);
  check('IPC：写库失败 → created 为空（不谎报）', r6.created.length === 0, r6.created);
  check('IPC：写库失败 → 库里没留下半条', store.sites.length === 0, store.sites);

  /* ---------- 汇总 ---------- */
  const failed = results.filter((r) => !r.ok);
  console.log('===== OpenAPI servers → 环境 测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('套件自身抛错：' + ((e && e.stack) || e));
  process.exit(1);
});
