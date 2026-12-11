#!/usr/bin/env node
'use strict';
/**
 * mcp-snapshot.cjs —— 给 scripts/mcp-test-tool.cjs 拍「逐字节」的行为基线快照
 *
 * 干什么：
 *   1. 在 os.tmpdir() 下造一个**数据写死**的夹具库 data.db（sql.js，表结构同真实库）；
 *   2. 每个用例单独 spawn 一个 mcp-test-tool.cjs 进程，走 stdio + initialize 握手，
 *      用固定参数调一个工具，把**原始 JSON-RPC result 整个**（含 content[0].text）收下来；
 *   3. 把所有用例的结果写成一份 JSON；
 *   4. --compare 模式重跑一遍，与基线逐 case 深比较，打印每一处差异的**具体路径**。
 *
 * 为什么值得单独一个脚本：
 *   scripts/test-mcp-server.cjs 是「断言式」黑盒测试，它验的是「密码变 ***」这种结论；
 *   这里验的是「一个字节都不许变」。重构 prepareRecord（换成 shared/shareForModel.js 的
 *   forRecord）时，断言全绿也不代表输出没漂 —— 多一个空格、warnings 顺序调一下都是行为变化。
 *
 * ============================================================
 * 稳定性：为什么两次跑能对得上
 * ============================================================
 * 会随机器 / 时间漂移的东西只有三类，全部在**夹具层**掐掉了（没有事后 normalize）：
 *
 *   · 时间戳：records.created_at / updated_at 用写死的整数常量（FixtureTime），
 *     不用 Date.now()；data 里的 ranAt 也是写死的 ISO 字符串。
 *   · 临时目录绝对路径：夹具目录只作为 TT_DATA_DIR 传给子进程，
 *     **不会**出现在工具输出里（只有 DbMissingError 才会回 dbPath，而本夹具必有 data.db）。
 *   · host-N 编号：shared/redact.js 的 hostSeq 是**模块级**的，按「首次出现顺序」递增，
 *     同进程里调用越多编号越往后。这里每个用例都起**独立进程**，
 *     所以每个用例的 host 编号都从 host-1 重新开始，用例之间不会互相带偏编号。
 *     （对应 evidence：snapshot.normalized 是空数组 —— 确实一处都没抹。）
 *
 * 唯一被比较时忽略的是「快照文件自身的元信息」：本文件**不写**生成时间，
 * generatedAt 只打到控制台，避免为了一个时间戳去写 normalize 规则。
 *
 * 用法：
 *   node scripts/mcp-snapshot.cjs --out <快照.json>
 *   node scripts/mcp-snapshot.cjs --compare <基线.json>
 *   可选：--keep-fixture（跑完不删临时夹具目录，排错用）
 *
 * 退出码：0 = 成功 / 完全一致；1 = 有差异或出错；2 = 参数不对。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const SERVER = path.join(__dirname, 'mcp-test-tool.cjs');

/** 快照格式版本：改夹具或改用例集时+1，免得拿老基线比出假差异 */
const SNAPSHOT_VERSION = 1;

/** 夹具目录：固定名字，每次跑重建。放 os.tmpdir() 下，不污染仓库。 */
const FIXTURE_DIR = path.join(os.tmpdir(), 'tt-mcp-snapshot-fixture');

/** 差异上限：防止一次大改输出上万行 */
const MAX_DIFFS = 200;

/**
 * 夹具里所有时间戳都用这一个常量推出来 —— 写死，不用 Date.now()。
 * 2026-12-12T00:00:00Z 左右，纯粹是个记号。
 */
const FIXTURE_T0 = 1797033600000;

/* ============================================================
 * 极简 MCP 客户端（照 scripts/test-mcp-server.cjs 的做法，只留必需的部分）
 * 一行一条 JSON-RPC，按 id 配对响应。
 * ============================================================ */
function startServer(env) {
  const childEnv = Object.assign({}, process.env, env);
  // 父 shell 里残留的降级开关会悄悄把行为换成降级路径 —— 显式摘掉，保证拍的是正常路径
  if (!env || !Object.prototype.hasOwnProperty.call(env, 'TT_MCP_FORCE_DEGRADE')) {
    delete childEnv.TT_MCP_FORCE_DEGRADE;
  }
  const child = spawn(process.execPath, [SERVER], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  const queue = [];
  const waiters = [];
  let stderr = '';
  let nextId = 1;

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      console.error('[warn] 服务 stdout 有一行不是 JSON：' + text.slice(0, 160));
      return;
    }
    queue.push(msg);
    flush();
  });

  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  function flush() {
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      const idx = queue.findIndex((m) => w.pred(m));
      if (idx >= 0) {
        const [msg] = queue.splice(idx, 1);
        waiters.splice(i, 1);
        i--;
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  }

  function waitFor(pred, timeoutMs) {
    const existing = queue.findIndex((m) => pred(m));
    if (existing >= 0) return Promise.resolve(queue.splice(existing, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('等响应超时（' + (timeoutMs || 20000) + 'ms），stderr=' + stderr.slice(-400)));
        }, timeoutMs || 20000)
      };
      waiters.push(w);
    });
  }

  function request(method, params) {
    const id = nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(JSON.stringify(payload) + '\n');
    return waitFor((m) => m && m.id === id);
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  async function close() {
    try {
      child.stdin.end();
    } catch (e) {
      /* ignore */
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch (e) {
          /* ignore */
        }
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill();
      } catch (e) {
        /* ignore */
      }
    });
  }

  return { child, request, notify, close, getStderr: () => stderr };
}

/* ============================================================
 * 夹具：数据全部写死，覆盖 prepareRecord 的每条分支
 *   带密码的站点账号 / 数组形态 accounts[] / 带 Authorization header 的接口 /
 *   带真实 URL 的接口 / sharePolicy=never / sharePolicy=open / 页面元素 /
 *   执行记录 / jmx 记录 / cases 记录 / 老库 elements 集合
 * ============================================================ */
const SECRET_PW_ADMIN = 'S3cret!Pass-2026';
const SECRET_PW_READONLY = 'ReadOnly#2026';
const SECRET_NEVER_NOTE = '机密说明-never-leak';
const SECRET_NEVER_HEADER = 'Bearer INTERNAL-TOKEN-DO-NOT-LEAK';

function fixtureRows() {
  const t = FIXTURE_T0;
  return [
    {
      id: 'r-site-secret',
      collection: 'sites',
      title: '资产系统-管理后台',
      tags: '资产 登录',
      updated: t + 1000,
      data: {
        name: '资产系统-管理后台',
        url: 'https://test.example.com/admin',
        baseUrl: 'https://test.example.com',
        env: ['test', 'staging'],
        // 数组形态的账号列表：密码靠 collections.js 的 secretPaths 'accounts[].password' 打码
        accounts: [
          { user: 'admin', password: SECRET_PW_ADMIN, role: '管理员' },
          { user: 'readonly', password: SECRET_PW_READONLY, role: '只读' }
        ],
        // 环境变量也是嵌套密码（secretPaths 'variables[].value'）
        variables: [
          { key: 'API_TOKEN', value: 'plain-token-visible' },
          { key: 'TENANT_ID', value: 'tenant-001' }
        ],
        note: '入口在 /admin，账号见上（脱敏后可外发）',
        sharePolicy: 'masked'
      }
    },
    {
      id: 'r-api-never',
      collection: 'apis',
      title: '内部转账接口',
      tags: '内部',
      updated: t + 2000,
      data: {
        name: '内部转账接口',
        method: 'POST',
        url: 'https://pay.internal.example.com/api/transfer',
        headers: [{ name: 'Authorization', value: SECRET_NEVER_HEADER }],
        module: '订单',
        note: SECRET_NEVER_NOTE,
        sharePolicy: 'never'
      }
    },
    {
      id: 'r-api-open',
      collection: 'apis',
      title: '公开示例接口',
      tags: '示例',
      updated: t + 3000,
      data: {
        name: '公开示例接口',
        method: 'GET',
        url: 'https://api.example.com/v1/ping',
        headers: [{ name: 'Authorization', value: 'Bearer PUBLIC-DEMO-TOKEN' }],
        module: '示例',
        note: '示例数据，随便发',
        sharePolicy: 'open'
      }
    },
    {
      id: 'r-api-headers',
      collection: 'apis',
      title: '创建退款单',
      tags: '退款 订单',
      updated: t + 4000,
      data: {
        name: '创建退款单',
        method: 'POST',
        // 完整 URL：走 maskUrl，主机名换 host-N
        url: 'https://api.example.com/api/refund',
        headers: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Authorization', value: 'Bearer TESTONLY-TOKEN-ABC123' }
        ],
        module: '订单',
        body: '{"orderNo":"{{orderNo}}"}',
        myNote: '退款用例前置：先创建订单',
        sharePolicy: 'masked'
      }
    },
    {
      id: 'r-page-login',
      collection: 'pages',
      title: '登录页',
      tags: '',
      updated: t + 5000,
      data: {
        name: '登录页',
        url: 'https://demo.example.com/login',
        project: '演示',
        elements: [
          { name: 'usernameInput', selector: '#username', desc: '用户名输入框' },
          { name: 'submitBtn', selector: '//button[@type="submit"]', desc: '登录按钮' },
          { name: 'loginForm', selector: 'form#login', note: '表单容器' }
        ],
        note: '登录页，元素已校准'
      }
    },
    {
      id: 'r-run-api',
      collection: 'runs',
      title: '下单链路回归',
      tags: '回归',
      updated: t + 6000,
      data: {
        name: '下单链路回归',
        kind: 'api',
        result: 'ok',
        env: 'test',
        ranAt: '2026-12-01T10:00:00.000Z',
        passCount: 39,
        failCount: 3,
        reportDir: 'D:\\AI_Workspace\\_scratch\\allure-20261201',
        conclusion: '退款链路通过，库存校验 3 条失败',
        sharePolicy: 'masked'
      }
    },
    {
      id: 'r-jmx-order',
      collection: 'jmx',
      title: '下单压测脚本',
      tags: '压测',
      updated: t + 7000,
      data: {
        name: '下单压测脚本',
        threadGroups: [{ name: 'TG-下单', threads: 10, rampUp: 5 }],
        samplers: [
          {
            name: 'POST /api/refund',
            method: 'POST',
            url: 'https://api.example.com/api/refund'
          }
        ],
        assertions: [{ name: '响应码 200' }],
        csvDataSets: [{ file: 'orders.csv' }],
        note: '10 并发跑 1 分钟'
      }
    },
    {
      id: 'r-case-login',
      collection: 'cases',
      title: '登录-正常登录',
      tags: '登录',
      updated: t + 8000,
      data: {
        name: '登录-正常登录',
        module: '登录模块',
        path: 'cases/login.md',
        fileTitle: '登录',
        note: '正向用例：正确账号密码能进后台'
      }
    },
    {
      id: 'r-el-legacy',
      collection: 'elements',
      title: '密码框',
      tags: '',
      updated: t + 9000,
      data: {
        name: '密码框',
        selector: '#password',
        desc: '旧库：一个元素一条记录'
      }
    }
  ];
}

async function makeFixture(dir) {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs({
    locateFile: (f) => path.join(path.dirname(require.resolve('sql.js')), f)
  });
  const db = new SQL.Database();
  // 表结构照真实库（同 scripts/test-mcp-server.cjs）
  db.run(`
    CREATE TABLE records (
      id TEXT PRIMARY KEY,
      collection TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL DEFAULT '{}',
      tags TEXT NOT NULL DEFAULT '',
      favorite INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_records_collection ON records(collection);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);

  for (const r of fixtureRows()) {
    db.run(
      'INSERT INTO records (id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [
        r.id,
        r.collection,
        r.title,
        JSON.stringify(r.data),
        r.tags,
        r.collection === 'apis' ? 1 : 0,
        0,
        r.updated,
        r.updated
      ]
    );
  }
  fs.writeFileSync(path.join(dir, 'data.db'), Buffer.from(db.export()));
  db.close();
}

/* ============================================================
 * 用例集：固定参数，写死。改这里要同步 bump SNAPSHOT_VERSION。
 * ============================================================ */
function fixtureCases() {
  return [
    // ---- search_records ----
    { id: 'search_records.by_keyword', tool: 'search_records', args: { query: '退款' } },
    { id: 'search_records.with_collection', tool: 'search_records', args: { query: '退款', collection: 'apis' } },
    // 命中 sharePolicy=never 的那条 → 覆盖「搜索里被拦截」的分支
    { id: 'search_records.blocked_item', tool: 'search_records', args: { query: '转账' } },
    { id: 'search_records.no_hit', tool: 'search_records', args: { query: '这个词库里没有' } },

    // ---- get_record ----
    { id: 'get_record.api_with_headers', tool: 'get_record', args: { id: 'r-api-headers' } },
    // 数组形态 accounts[] + variables[] → 两条 secretPath 都命中
    { id: 'get_record.site_accounts', tool: 'get_record', args: { id: 'r-site-secret' } },
    // sharePolicy=never → isError，且原文一个字都不许出现
    { id: 'get_record.blocked_never', tool: 'get_record', args: { id: 'r-api-never' } },
    // sharePolicy=open → 现在也照样脱敏（换成 forRecord 后如果对 open 跳过脱敏，这里会红）
    { id: 'get_record.open_policy', tool: 'get_record', args: { id: 'r-api-open' } },
    { id: 'get_record.missing', tool: 'get_record', args: { id: 'r-does-not-exist' } },

    // ---- list_records ----
    { id: 'list_records.apis', tool: 'list_records', args: { collection: 'apis' } },
    { id: 'list_records.sites_limit_1', tool: 'list_records', args: { collection: 'sites', limit: 1 } },

    // ---- get_element ----
    { id: 'get_element.by_name', tool: 'get_element', args: { name: 'usernameInput' } },
    { id: 'get_element.by_page_id', tool: 'get_element', args: { id: 'r-page-login' } },
    { id: 'get_element.legacy_collection', tool: 'get_element', args: { name: '密码框' } },
    { id: 'get_element.miss', tool: 'get_element', args: { name: '压根没有的元素' } },

    // ---- get_jmx_detail ----
    { id: 'get_jmx_detail.hit', tool: 'get_jmx_detail', args: { name: '下单压测' } },
    { id: 'get_jmx_detail.miss', tool: 'get_jmx_detail', args: { name: '不下发的脚本' } },

    // ---- search_cases ----
    { id: 'search_cases.hit', tool: 'search_cases', args: { query: '登录' } },
    { id: 'search_cases.miss', tool: 'search_cases', args: { query: '压根没有的用例' } }
  ];
}

/* ============================================================
 * 跑一个用例：独立进程 → 握手 → 一次 tools/call → 收原始 result
 * ============================================================ */
async function runCase(c, dataDir) {
  const env = { TT_DATA_DIR: dataDir };
  // 父进程里如果残留降级开关，会悄悄把行为换成降级路径，这里显式摘掉
  const client = startServer(env);
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-snapshot', version: '1.0.0' }
    });
    if (init.error) throw new Error('initialize 失败：' + JSON.stringify(init.error));
    client.notify('notifications/initialized', {});

    const resp = await client.request('tools/call', { name: c.tool, arguments: c.args });
    if (resp.error) {
      throw new Error('用例 ' + c.id + ' 返回 JSON-RPC 错误：' + JSON.stringify(resp.error));
    }
    if (!Object.prototype.hasOwnProperty.call(resp, 'result')) {
      throw new Error('用例 ' + c.id + ' 的响应里没有 result 字段');
    }
    // 原封不动存下来 —— 连 content[0].text 里的缩进空格也算行为
    return resp.result;
  } finally {
    await client.close();
  }
}

async function buildSnapshot(dataDir) {
  const cases = {};
  const list = fixtureCases();
  for (const c of list) {
    const result = await runCase(c, dataDir);
    cases[c.id] = { tool: c.tool, args: c.args, result };
    process.stdout.write('  ok  ' + c.id + '\n');
  }
  return {
    generatedBy: 'mcp-snapshot',
    snapshotVersion: SNAPSHOT_VERSION,
    /**
     * 在写入前主动规整掉的字段。**这里是空数组**：夹具把所有会漂移的东西
     * （时间戳、临时路径、host-N 编号累积）都在源头掐掉了，没有事后抹任何东西。
     * 以后真加了 normalize 规则，必须写进这个数组，否则比对就是在骗人。
     */
    normalized: [],
    notes: [
      '时间戳写死：records.created_at / updated_at 用常量 FIXTURE_T0，data.ranAt 是固定 ISO 串。',
      '临时路径不入输出：夹具目录只作为 TT_DATA_DIR 传给子进程，工具输出里不含任何绝对路径。',
      'host-N 编号：每个用例起独立子进程，shared/redact.js 的模块级 hostSeq 每 case 从 host-1 重来。',
      '子进程环境显式设置 TT_DATA_DIR，并且不受父进程 TT_MCP_FORCE_DEGRADE 影响（未继承降级开关）。',
      '快照文件本身不写生成时间（generatedAt 只打到控制台），所以整个文件可以直接逐字节比较。'
    ],
    cases
  };
}

/* ============================================================
 * 深比较：每一处差异都要说清「在哪个路径」
 * ============================================================ */
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function fmt(v) {
  if (v === undefined) return '<undefined>';
  let s;
  if (typeof v === 'string') s = JSON.stringify(v);
  else {
    try {
      s = JSON.stringify(v);
    } catch (e) {
      s = String(v);
    }
  }
  if (s === undefined) s = String(v);
  return s.length > 240 ? s.slice(0, 240) + '…(共 ' + s.length + ' 字符)' : s;
}

function tryJson(s) {
  try {
    return { ok: true, v: JSON.parse(s) };
  } catch (e) {
    return { ok: false, v: null };
  }
}

function deepDiff(base, cur, p, out) {
  if (out.length >= MAX_DIFFS) return;
  const tb = typeOf(base);
  const tc = typeOf(cur);

  if (tb !== tc) {
    out.push({ path: p || '<root>', kind: 'type', base: tb + ' ' + fmt(base), cur: tc + ' ' + fmt(cur) });
    return;
  }

  if (tb === 'array') {
    if (base.length !== cur.length) {
      out.push({ path: p + '.length', kind: 'length', base: base.length, cur: cur.length });
      const n0 = Math.min(base.length, cur.length);
      for (let i = n0; i < base.length && out.length < MAX_DIFFS; i++) {
        out.push({ path: p + '[' + i + ']', kind: 'missing-in-current', base: fmt(base[i]), cur: '<不存在>' });
      }
      for (let i = n0; i < cur.length && out.length < MAX_DIFFS; i++) {
        out.push({ path: p + '[' + i + ']', kind: 'extra-in-current', base: '<不存在>', cur: fmt(cur[i]) });
      }
    }
    const n = Math.min(base.length, cur.length);
    for (let i = 0; i < n && out.length < MAX_DIFFS; i++) deepDiff(base[i], cur[i], p + '[' + i + ']', out);
    return;
  }

  if (tb === 'object') {
    const bk = Object.keys(base);
    const ck = Object.keys(cur);
    for (const k of bk) {
      if (ck.indexOf(k) < 0 && out.length < MAX_DIFFS) {
        out.push({ path: p ? p + '.' + k : k, kind: 'missing-in-current', base: fmt(base[k]), cur: '<不存在>' });
      }
    }
    for (const k of ck) {
      if (bk.indexOf(k) < 0 && out.length < MAX_DIFFS) {
        out.push({ path: p ? p + '.' + k : k, kind: 'extra-in-current', base: '<不存在>', cur: fmt(cur[k]) });
      }
    }
    for (const k of bk) {
      if (ck.indexOf(k) >= 0 && out.length < MAX_DIFFS) deepDiff(base[k], cur[k], p ? p + '.' + k : k, out);
    }
    return;
  }

  // 基本类型
  if (base !== cur) {
    // MCP 的正文是 JSON 字符串：直接报「整段文本变了」没什么用，
    // 能解析就钻进去报具体字段（路径后面加 # 表示这是 text 内部的 JSON 字段）
    if (typeof base === 'string' && typeof cur === 'string') {
      const pb = tryJson(base);
      const pc = tryJson(cur);
      if (pb.ok && pc.ok) {
        const before = out.length;
        deepDiff(pb.v, pc.v, p + '#', out);
        if (out.length === before) {
          out.push({
            path: p,
            kind: 'text-only',
            base: fmt(base),
            cur: fmt(cur),
            note: '结构完全一致，只是文本形态（缩进 / 键序 / 转义）不同'
          });
        }
        return;
      }
    }
    out.push({ path: p || '<root>', kind: 'value', base: fmt(base), cur: fmt(cur) });
  }
}

function compareSnapshots(base, cur) {
  const diffs = [];

  if (base.generatedBy !== cur.generatedBy) {
    diffs.push({ path: 'generatedBy', kind: 'value', base: fmt(base.generatedBy), cur: fmt(cur.generatedBy) });
  }
  if (base.snapshotVersion !== cur.snapshotVersion) {
    diffs.push({
      path: 'snapshotVersion',
      kind: 'value',
      base: fmt(base.snapshotVersion),
      cur: fmt(cur.snapshotVersion),
      note: '版本不同说明夹具或用例集改过，这两份快照本来就不该逐字节比'
    });
  }
  // 规整规则变了，比对结论就不可信了 —— 这一条必须报出来
  if (JSON.stringify(base.normalized || []) !== JSON.stringify(cur.normalized || [])) {
    diffs.push({
      path: 'normalized',
      kind: 'value',
      base: fmt(base.normalized || []),
      cur: fmt(cur.normalized || []),
      note: '两侧的规整规则不同，比对结果不可信'
    });
  }

  const bk = Object.keys(base.cases || {});
  const ck = Object.keys(cur.cases || {});
  for (const k of bk) {
    if (ck.indexOf(k) < 0) diffs.push({ path: 'cases.' + k, kind: 'missing-in-current', base: '<有>', cur: '<不存在>' });
  }
  for (const k of ck) {
    if (bk.indexOf(k) < 0) diffs.push({ path: 'cases.' + k, kind: 'extra-in-current', base: '<不存在>', cur: '<有>' });
  }
  for (const k of bk) {
    if (ck.indexOf(k) < 0) continue;
    const b = base.cases[k];
    const c = cur.cases[k];
    if (b.tool !== c.tool) {
      diffs.push({ path: 'cases.' + k + '.tool', kind: 'value', base: fmt(b.tool), cur: fmt(c.tool) });
    }
    if (JSON.stringify(b.args) !== JSON.stringify(c.args)) {
      diffs.push({ path: 'cases.' + k + '.args', kind: 'value', base: fmt(b.args), cur: fmt(c.args) });
    }
    deepDiff(b.result, c.result, 'cases.' + k + '.result', diffs);
  }
  return diffs;
}

/* ============================================================
 * 主流程
 * ============================================================ */
function usage() {
  console.log(
    [
      '用法：',
      '  node scripts/mcp-snapshot.cjs --out <快照.json>       拍一份基线快照',
      '  node scripts/mcp-snapshot.cjs --compare <基线.json>   重跑一遍并与基线深比较',
      '',
      '可选：',
      '  --keep-fixture   跑完不删临时夹具目录（默认删）',
      '',
      '退出码：0 = 成功 / 完全一致；1 = 有差异或出错；2 = 参数不对。'
    ].join('\n')
  );
}

function parseArgs(argv) {
  const opt = { mode: null, target: '', keepFixture: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '--compare') {
      const v = argv[++i];
      if (!v) throw new Error(a + ' 后面要跟一个文件路径');
      if (opt.mode) throw new Error('--out 和 --compare 只能给一个');
      opt.mode = a === '--out' ? 'out' : 'compare';
      opt.target = v;
    } else if (a === '--keep-fixture') {
      opt.keepFixture = true;
    } else if (a === '--help' || a === '-h') {
      opt.mode = 'help';
    } else {
      throw new Error('不认识的参数：' + a);
    }
  }
  return opt;
}

async function main() {
  let opt;
  try {
    opt = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e.message));
    usage();
    process.exitCode = 2;
    return;
  }
  if (opt.mode === 'help') {
    usage();
    return;
  }
  if (!opt.mode) {
    usage();
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(SERVER)) {
    console.error('找不到 MCP 服务：' + SERVER);
    process.exitCode = 1;
    return;
  }

  const target = path.resolve(opt.target);
  let baseline = null;
  if (opt.mode === 'compare') {
    if (!fs.existsSync(target)) {
      console.error('基线文件不存在：' + target);
      process.exitCode = 2;
      return;
    }
    try {
      baseline = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (e) {
      console.error('基线文件不是合法 JSON：' + e.message);
      process.exitCode = 2;
      return;
    }
    if (!baseline || baseline.generatedBy !== 'mcp-snapshot' || !baseline.cases) {
      console.error('这个 JSON 不是 mcp-snapshot 生成的快照（缺 generatedBy / cases）：' + target);
      process.exitCode = 2;
      return;
    }
  }

  // 夹具：固定目录，先清再建
  fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });

  const started = Date.now();
  let snapshot;
  try {
    await makeFixture(FIXTURE_DIR);
    process.stdout.write(
      '[1] 夹具就绪：' + FIXTURE_DIR + '（' + fixtureRows().length + ' 条记录，' + fixtureCases().length + ' 个用例）\n[2] 逐用例起独立进程调用工具\n'
    );
    snapshot = await buildSnapshot(FIXTURE_DIR);
  } finally {
    if (!opt.keepFixture) {
      try {
        fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
      } catch (e) {
        /* 删不掉不影响结果 */
      }
    }
  }

  const caseIds = Object.keys(snapshot.cases);
  const elapsed = Date.now() - started;
  console.log('\n[3] ' + caseIds.length + ' 个用例跑完，耗时 ' + elapsed + 'ms');
  console.log('    生成时间（只打在这里，不写进文件）：' + new Date().toISOString());
  console.log('    normalized（写入前规整掉的字段）：' + JSON.stringify(snapshot.normalized) + '  ← 空 = 没抹任何东西');

  if (opt.mode === 'out') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    console.log('\n✔ 基线已写出：' + target);
    console.log('  用例数：' + caseIds.length);
    console.log('  用例清单：');
    for (const id of caseIds) console.log('    - ' + id + '  (' + snapshot.cases[id].tool + ')');
    console.log('\n下一步（证明快照自己是稳的）：');
    console.log('  node scripts/mcp-snapshot.cjs --compare "' + target + '"');
    return;
  }

  // ---- compare ----
  const diffs = compareSnapshots(baseline, snapshot);
  if (!diffs.length) {
    console.log('\n✔ 无差异：' + caseIds.length + ' 个用例逐字节一致（基线 ' + target + '）');
    console.log('  退出码 0');
    process.exitCode = 0;
    return;
  }
  console.log('\n✘ 有差异：共 ' + diffs.length + ' 处' + (diffs.length >= MAX_DIFFS ? '（已截断到上限 ' + MAX_DIFFS + '）' : ''));
  for (let i = 0; i < diffs.length; i++) {
    const d = diffs[i];
    console.log('\n  [' + (i + 1) + '] ' + d.path);
    console.log('      类型：' + d.kind);
    if (d.note) console.log('      说明：' + d.note);
    console.log('      基线：' + String(d.base));
    console.log('      当前：' + String(d.cur));
  }
  console.log('\n  差异条数：' + diffs.length + '（退出码 1）');
  process.exitCode = 1;
}

main().catch((e) => {
  console.error('快照脚本自己崩了：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
