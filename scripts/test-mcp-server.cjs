#!/usr/bin/env node
'use strict';
/**
 * test-mcp-server.cjs —— scripts/mcp-test-tool.cjs 的黑盒测试
 *
 * 怎么测：child_process.spawn 起服务，往 stdin 写一行一条 JSON-RPC，
 * 按行读 stdout 的响应（不按字符匹配 —— 一条响应一行）。
 *
 * 为什么直接 node 跑而不是 npm run test:one：
 *   run-one 只认 scripts/lib/suites.cjs 里登记过的套件，而本轮任务明确禁止改
 *   既有文件（包括 suites.cjs），所以先直接跑，等登记后再接进 test:one。
 *
 * 用例分 5 组：握手 / 工具清单 / 正向数据（含脱敏与拦截）/ 只读性与负向对照 / 降级路径。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const SERVER = path.join(__dirname, 'mcp-test-tool.cjs');
const SCRATCH_ROOT = path.resolve(__dirname, '..', '..', '..', '_scratch', '2026-12-11');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    const extra = detail === undefined ? '' : ' → ' + JSON.stringify(detail).slice(0, 300);
    failures.push(name + extra);
    console.log('  FAIL ' + name + extra);
  }
}

/* ============================================================
 * 极简 MCP 客户端：一行一条 JSON
 * ============================================================ */
function startServer(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, env),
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
      console.log('  [warn] stdout 里有一行不是 JSON：' + text.slice(0, 120));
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
          reject(new Error('等待响应超时（' + (timeoutMs || 12000) + 'ms），stderr=' + stderr.slice(-400)));
        }, timeoutMs || 12000)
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

  function raw(line) {
    child.stdin.write(line + '\n');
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

  return { child, request, notify, raw, waitFor, close, getStderr: () => stderr };
}

/* ============================================================
 * 造临时数据目录（和真实库同一张表结构）
 * ============================================================ */
const SECRET = 'S3cret!Pass-2026';
const NEVER_TEXT = '机密说明-never-leak';

async function makeFixture(dir) {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs({
    locateFile: (f) => path.join(path.dirname(require.resolve('sql.js')), f)
  });
  const db = new SQL.Database();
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

  const now = Date.now();
  const rows = [
    {
      id: 'r-api-normal',
      collection: 'apis',
      title: '创建退款单',
      data: { name: '创建退款单', method: 'POST', url: 'https://api.example.com/api/refund', module: '订单', note: '普通备注' },
      tags: '退款 订单',
      updated: now - 3000
    },
    {
      id: 'r-site-title',
      collection: 'sites',
      /* P2-4：标题里带内网地址 —— 原来只脱敏 data，标题原样回给外部客户端 */
      title: '客户A-生产-172.16.3.4-登录',
      data: { name: '客户A-生产-172.16.3.4-登录', url: 'https://test.example.com/admin' },
      tags: '内部',
      updated: now - 2500
    },
    {
      id: 'r-site-secret',
      collection: 'sites',
      title: '资产系统-管理后台',
      data: {
        name: '资产系统-管理后台',
        url: 'https://test.example.com/admin',
        env: ['test'],
        accounts: [{ user: 'admin', password: SECRET }],
        note: '带密码的站点'
      },
      tags: '资产',
      updated: now - 2000
    },
    {
      id: 'r-api-never',
      collection: 'apis',
      title: '内部转账接口',
      data: { name: '内部转账接口', method: 'POST', url: '/api/transfer', sharePolicy: 'never', note: NEVER_TEXT },
      tags: '内部',
      updated: now - 1000
    },
    {
      id: 'r-page-login',
      collection: 'pages',
      title: '登录页',
      data: {
        name: '登录页',
        url: 'https://demo.example.com/login',
        project: '演示',
        elements: [{ name: 'usernameInput', selector: '#username', desc: '用户名' }]
      },
      tags: '',
      updated: now - 500
    }
  ];

  for (const r of rows) {
    db.run(
      'INSERT INTO records (id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at) VALUES (?,?,?,?,?,0,0,?,?)',
      [r.id, r.collection, r.title, JSON.stringify(r.data), r.tags, r.updated, r.updated]
    );
  }
  fs.writeFileSync(path.join(dir, 'data.db'), Buffer.from(db.export()));
  db.close();
}

/**
 * 造一份「设了 PIN 锁屏密码」的库（P2-4）。
 *
 * 为什么单独造一份而不是在主 fixture 里加 meta：主 fixture 要能正常查（45 条断言都建立在
 * 「库可读」上），PIN 那条得让库**故意读不了** —— 两件事不能共用一个库。
 */
async function makePinnedFixture(dir) {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs({ locateFile: (f) => path.join(path.dirname(require.resolve('sql.js')), f) });
  const db = new SQL.Database();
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
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  const now = Date.now();
  db.run(
    'INSERT INTO records (id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at) VALUES (?,?,?,?,?,0,0,?,?)',
    ['r-pinned', 'sites', '锁屏里的站点', JSON.stringify({ name: '锁屏里的站点' }), '', now, now]
  );
  // settings 里的 pin 是 {salt, hash} 对象（store.getMeta 里 JSON.parse 出来就是这个形状）
  db.run('INSERT INTO meta (k, v) VALUES (?, ?)', ['settings', JSON.stringify({ pin: { salt: 'aa', hash: 'bb' }, closeAction: 'tray' })]);
  fs.writeFileSync(path.join(dir, 'data.db'), Buffer.from(db.export()));
  db.close();
}

function listDir(dir) {
  return fs.readdirSync(dir).sort();
}

function readText(resp) {
  try {
    return resp.result.content[0].text;
  } catch (e) {
    return '';
  }
}

function parseText(resp) {
  try {
    return JSON.parse(resp.result.content[0].text);
  } catch (e) {
    return null;
  }
}

/* ============================================================
 * 主流程
 * ============================================================ */
async function main() {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'mcp-test-'));
  const dataDir = path.join(root, 'data');
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  await makeFixture(dataDir);

  const dbPath = path.join(dataDir, 'data.db');
  const beforeStat = fs.statSync(dbPath);
  const beforeFiles = listDir(dataDir);

  /* ---------- 1. 握手 ---------- */
  const client = startServer({ TT_DATA_DIR: dataDir });
  console.log('\n[1] 握手与工具清单');
  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-mcp-server', version: '1.0.0' }
  });
  check('initialize 回 protocolVersion 2024-11-05', init.result && init.result.protocolVersion === '2024-11-05', init.result);
  check('serverInfo.name = test-tool', init.result && init.result.serverInfo && init.result.serverInfo.name === 'test-tool', init.result && init.result.serverInfo);
  check('capabilities.tools 存在', !!(init.result && init.result.capabilities && init.result.capabilities.tools !== undefined));

  client.notify('notifications/initialized', {});
  const list = await client.request('tools/list', {});
  const tools = (list.result && list.result.tools) || [];
  check('tools/list 正好 6 个工具', tools.length === 6, tools.map((t) => t.name));
  const EXPECTED = ['search_records', 'get_record', 'list_records', 'get_element', 'get_jmx_detail', 'search_cases'];
  check(
    '6 个工具名字和约定一致',
    EXPECTED.every((n) => tools.some((t) => t.name === n)),
    tools.map((t) => t.name)
  );
  check('每个工具都有 inputSchema（type=object）', tools.every((t) => t.inputSchema && t.inputSchema.type === 'object'));
  check('每个工具都有中文 description', tools.every((t) => typeof t.description === 'string' && /[\u4e00-\u9fa5]/.test(t.description)));
  check(
    'search_records 的必填参数是 query',
    tools.some((t) => t.name === 'search_records' && Array.isArray(t.inputSchema.required) && t.inputSchema.required.indexOf('query') >= 0)
  );

  /* ---------- 2. 正向：搜索 / 详情 / 脱敏 / 拦截 ---------- */
  console.log('\n[2] 正向数据与策略');
  const search = await client.request('tools/call', { name: 'search_records', arguments: { query: '退款' } });
  const searchBody = parseText(search);
  check('search_records 能按标题搜到普通记录', searchBody && searchBody.count === 1 && searchBody.items[0].id === 'r-api-normal', searchBody);
  check(
    '搜索结果字段齐全（id/collection/title/updatedAt/summary）',
    searchBody && searchBody.items[0] && ['id', 'collection', 'title', 'updatedAt', 'summary'].every((k) => k in searchBody.items[0])
  );
  check('search_records 不回整包 data', searchBody && searchBody.items[0] && !('data' in searchBody.items[0]));
  check('summary 不是空字符串', searchBody && searchBody.items[0] && searchBody.items[0].summary.length > 0, searchBody && searchBody.items[0]);

  const filtered = await client.request('tools/call', { name: 'search_records', arguments: { query: '退款', collection: 'sites' } });
  check('search_records 的 collection 过滤生效', parseText(filtered) && parseText(filtered).count === 0, parseText(filtered));

  const normal = await client.request('tools/call', { name: 'get_record', arguments: { id: 'r-api-normal' } });
  const normalBody = parseText(normal);
  check('get_record 取到完整记录', normalBody && normalBody.found === true && normalBody.data && normalBody.data.method === 'POST', normalBody);
  check('get_record 带上 title 和 updatedAt', normalBody && normalBody.title === '创建退款单' && typeof normalBody.updatedAt === 'number');

  const site = await client.request('tools/call', { name: 'get_record', arguments: { id: 'r-site-secret' } });
  const siteText = readText(site);
  const siteBody = parseText(site);
  const pw = siteBody && siteBody.data && siteBody.data.accounts && siteBody.data.accounts[0] && siteBody.data.accounts[0].password;
  check('带密码的记录里 password 被替换成 *** 形态', typeof pw === 'string' && /^\*+$/.test(pw), pw);
  check('原始密码没有出现在返回文本里', siteText.indexOf(SECRET) < 0);

  const never = await client.request('tools/call', { name: 'get_record', arguments: { id: 'r-api-never' } });
  const neverText = readText(never);
  check('sharePolicy=never 的记录被拒绝（isError）', never.result && never.result.isError === true, never.result && Object.keys(never.result));
  check('拒绝理由里有「禁止外发」', neverText.indexOf('禁止外发') >= 0, neverText.slice(0, 160));
  check('被拦截的内容没有泄露原文', neverText.indexOf(NEVER_TEXT) < 0);

  const listApis = await client.request('tools/call', { name: 'list_records', arguments: { collection: 'apis' } });
  const listBody = parseText(listApis);
  check('list_records 列出该集合全部 2 条', listBody && listBody.count === 2, listBody);
  const listLimit = await client.request('tools/call', { name: 'list_records', arguments: { collection: 'apis', limit: 1 } });
  check('list_records 的 limit 生效', parseText(listLimit) && parseText(listLimit).count === 1);
  check('list_records 不返回 data 字段',
    listBody && listBody.items.every((it) => !('data' in it))
  );

  /* ---------- 2b. P2-4：多出口标题脱敏 + 不再整库复制 ---------- */
  console.log('\n[2b] P2-4 标题脱敏与只读打开');
  {
    const sites = await client.request('tools/call', { name: 'list_records', arguments: { collection: 'sites' } });
    const sitesText = readText(sites);
    const sitesBody = parseText(sites);
    const t = sitesBody && sitesBody.items && sitesBody.items.find((it) => it.id === 'r-site-title');
    check('list_records 有两条 sites', sitesBody && sitesBody.count === 2, sitesBody && sitesBody.count);
    check(
      'P2-4：list_records 的标题里内网地址被打码（172.16.3.4 不再原样出现）',
      !!t && t.title.indexOf('172.16.3.4') < 0 && sitesText.indexOf('172.16.3.4') < 0,
      t && t.title
    );
    const g = await client.request('tools/call', { name: 'get_record', arguments: { id: 'r-site-title' } });
    const gBody = parseText(g);
    check(
      'P2-4：get_record 的标题也被打码',
      !!gBody && gBody.title.indexOf('172.16.3.4') < 0,
      gBody && gBody.title
    );
    check(
      'P2-4：标题脱敏不影响同一份 data 的其他字段（名字仍在，只是地址被打）',
      !!gBody && gBody.data && typeof gBody.data.name === 'string' && gBody.data.name.length > 0,
      gBody && gBody.data && gBody.data.name
    );
    const s = await client.request('tools/call', { name: 'search_records', arguments: { query: '客户A' } });
    const sBody = parseText(s);
    const hit = sBody && sBody.items && sBody.items[0];
    check(
      'P2-4：search_records 的标题里地址照样打码',
      !!hit && hit.title.indexOf('172.16.3.4') < 0,
      hit && hit.title
    );
  }
  {
    /*
     * 静态断言：不再有「整库复制到 %TEMP%」那条路（P2-4 的根因）。
     * 注意剥掉注释再判 —— 文件头那段解释「原来为什么这么做」的注释里正举着 copyFileSync 的反例。
     */
    const mcpSrcRaw = fs.readFileSync(SERVER, 'utf8');
    const mcpSrc = mcpSrcRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    check('P2-4：不再把整库 copyFileSync 到临时文件', !/copyFileSync/.test(mcpSrc), 'still copying');
    check('P2-4：不再生成 tt-mcp-*.db 临时副本', !/'tt-mcp-'/.test(mcpSrc), 'still making tmp copy');
    check(
      'P2-4：每个工具入口都走 openDbGated（PIN 门禁，6 个工具 6 处）',
      (mcpSrc.match(/await openDbGated\(\)/g) || []).length === 6,
      (mcpSrc.match(/await openDbGated\(\)/g) || []).length
    );
  }

  /* ---------- 3. 元素 / jmx / 用例 ---------- */
  console.log('\n[3] 专用查询工具');
  const el = await client.request('tools/call', { name: 'get_element', arguments: { name: 'usernameInput' } });
  const elBody = parseText(el);
  check('get_element 按名字找到元素', elBody && elBody.count === 1, elBody);
  check('元素返回定位表达式', elBody && elBody.items[0].element.selector === '#username', elBody && elBody.items[0]);
  check('元素返回定位方式（css）', elBody && elBody.items[0].element.mode === 'css');
  check('没校验结果时明确说明', elBody && elBody.items[0].lastCheck.available === false);

  const jmx = await client.request('tools/call', { name: 'get_jmx_detail', arguments: { name: '不下发的脚本' } });
  const jmxBody = parseText(jmx);
  check('get_jmx_detail 没有数据时明确说没有', jmxBody && jmxBody.found === false && /jmx/.test(jmxBody.message), jmxBody);

  const cases = await client.request('tools/call', { name: 'search_cases', arguments: { query: '登录' } });
  const casesBody = parseText(cases);
  check('search_cases 没有数据时明确说没有', casesBody && casesBody.count === 0 && /cases/.test(casesBody.message), casesBody);

  /* ---------- 4. 协议错误 ---------- */
  console.log('\n[4] 协议错误');
  const unknown = await client.request('no/such/method', {});
  check('未知方法回 -32601', unknown.error && unknown.error.code === -32601, unknown.error);
  const unknownTool = await client.request('tools/call', { name: 'drop_database', arguments: {} });
  check('未知工具回 -32602', unknownTool.error && unknownTool.error.code === -32602, unknownTool.error);
  const noName = await client.request('tools/call', { arguments: {} });
  check('tools/call 缺工具名回 -32602', noName.error && noName.error.code === -32602, noName.error);

  client.raw('{ this is not json');
  const parseErr = await client.waitFor((m) => m && m.error && m.error.code === -32700);
  check('坏 JSON 回 -32700', !!parseErr);

  /* ---------- 5. 只读性 ---------- */
  console.log('\n[5] 只读性');
  const afterStat = fs.statSync(dbPath);
  check('调用前后 data.db 大小不变', beforeStat.size === afterStat.size, { before: beforeStat.size, after: afterStat.size });
  check('调用前后 data.db mtime 不变', beforeStat.mtimeMs === afterStat.mtimeMs, { before: beforeStat.mtimeMs, after: afterStat.mtimeMs });
  const afterFiles = listDir(dataDir);
  check('没有产生 .lock / 新文件', JSON.stringify(beforeFiles) === JSON.stringify(afterFiles), afterFiles);
  check('数据目录里确实没有 .lock 文件', afterFiles.every((f) => !/\.lock$/i.test(f)), afterFiles);

  await client.close();

  /* ---------- 6. 负向对照：没有 data.db ---------- */
  console.log('\n[6] 负向对照（空数据目录）');
  const empty = startServer({ TT_DATA_DIR: emptyDir });
  const init2 = await empty.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  check('没有 data.db 时 initialize 照常回应', init2.result && init2.result.protocolVersion === '2024-11-05');
  const missing = await empty.request('tools/call', { name: 'search_records', arguments: { query: '任意' } });
  const missingText = readText(missing);
  check('没有 data.db 时工具调用是明确错误', missing.result && missing.result.isError === true);
  check('错误文案包含「找不到 data.db」', missingText.indexOf('找不到 data.db') >= 0, missingText.slice(0, 200));
  const stillAlive = await empty.request('tools/list', {});
  check('报错后服务没崩，仍能tools/list', stillAlive.result && stillAlive.result.tools.length === 6);
  await empty.close();

  /* ---------- 6b. P2-4：设了 PIN 的库，MCP 默认不读 ---------- */
  console.log('\n[6b] P2-4 PIN 锁屏门禁');
  const pinnedDir = path.join(root, 'pinned');
  fs.mkdirSync(pinnedDir, { recursive: true });
  await makePinnedFixture(pinnedDir);
  {
    const pinned = startServer({ TT_DATA_DIR: pinnedDir });
    const initP = await pinned.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    check('P2-4：设了 PIN 的库，initialize 仍正常握手（客户端连得上）', initP.result && initP.result.protocolVersion === '2024-11-05');
    const blocked = await pinned.request('tools/call', { name: 'list_records', arguments: { collection: 'sites' } });
    const blockedText = readText(blocked);
    check('P2-4：设了 PIN 的库 → 工具调用是明确错误', blocked.result && blocked.result.isError === true, blocked.result && Object.keys(blocked.result));
    check(
      'P2-4：错误文案说清是 PIN 门禁（并指出两条出路）',
      blockedText.indexOf('PIN') >= 0 && blockedText.indexOf('TT_MCP_ALLOW_PIN') >= 0,
      blockedText.slice(0, 260)
    );
    check('P2-4：被 PIN 拦住时没有返回库里的内容', blockedText.indexOf('锁屏里的站点') < 0, blockedText.slice(0, 200));
    await pinned.close();
  }
  {
    /* 显式豁免：TT_MCP_ALLOW_PIN=1 → 能读，但每次结果都带一条 warning 把这件事说出来 */
    const pinned2 = startServer({ TT_DATA_DIR: pinnedDir, TT_MCP_ALLOW_PIN: '1' });
    await pinned2.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    const ok = await pinned2.request('tools/call', { name: 'list_records', arguments: { collection: 'sites' } });
    const okBody = parseText(ok);
    check('P2-4：TT_MCP_ALLOW_PIN=1 时能读到（用户明确接受绕过）', okBody && okBody.count === 1, okBody && okBody.count);
    check(
      'P2-4：豁免放行时结果里带一条 warning（不能静默绕过锁屏）',
      !!okBody && Array.isArray(okBody.warnings) && okBody.warnings.some((w) => w.indexOf('TT_MCP_ALLOW_PIN') >= 0),
      okBody && okBody.warnings
    );
    await pinned2.close();
  }

  /* ---------- 7. 降级路径（强制关闭两个模块） ---------- */
  console.log('\n[7] 脱敏/策略模块缺失时的降级');
  const degraded = startServer({ TT_DATA_DIR: dataDir, TT_MCP_FORCE_DEGRADE: '1' });
  await degraded.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  const degSite = await degraded.request('tools/call', { name: 'get_record', arguments: { id: 'r-site-secret' } });
  const degBody = parseText(degSite);
  const degPw = degBody && degBody.data && degBody.data.accounts && degBody.data.accounts[0] && degBody.data.accounts[0].password;
  check('降级模式下 password 也是 ***', degPw === '***', degPw);
  check(
    '降级模式下 URL 主机被替换成 host-N',
    !!(degBody && degBody.data && /^https:\/\/host-\d+\/admin$/.test(degBody.data.url)),
    degBody && degBody.data && degBody.data.url
  );
  check(
    '降级模式下结果里带「脱敏模块缺失」warning',
    !!(degBody && Array.isArray(degBody.warnings) && degBody.warnings.some((w) => w.indexOf('脱敏模块缺失') >= 0)),
    degBody && degBody.warnings
  );
  const degNever = await degraded.request('tools/call', { name: 'get_record', arguments: { id: 'r-api-never' } });
  check(
    '降级模式下 sharePolicy=never 仍被本地规则拦住',
    degNever.result && degNever.result.isError === true && readText(degNever).indexOf('禁止外发') >= 0
  );
  await degraded.close();

  /* ---------- 收尾 ---------- */
  console.log('\n----------------------------------------');
  // 这两行是给 scripts/lib/runner.cjs 解析用的老格式（X/Y passed），别改成中文统计口径
  console.log(pass + '/' + (pass + fail) + ' passed');
  console.log('（断言 ' + pass + ' 通过 / ' + fail + ' 失败，共 ' + (pass + fail) + ' 条）');
  if (fail) {
    console.log('\n失败项：');
    for (const f of failures) console.log('  - ' + f);
    console.log('\n临时目录保留在：' + root);
  } else {
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('测试自身崩了：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
