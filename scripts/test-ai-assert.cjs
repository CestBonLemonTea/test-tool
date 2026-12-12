/**
 * test-ai-assert.cjs —— 阶段 3「断言建议」（ai:suggestAssertions + shared/aiPrompts.js 的断言那一套）
 *
 * 规划 §4 阶段 3 的验收是这三句：
 *   ① 3 条真实接口出建议；
 *   ② 勾选后生成代码能过 javac / py_compile；
 *   ③ **不勾选时记录一个字节都不变**。
 *
 * ②③ 这两条不能靠「读代码觉得没问题」，所以这个套件的判据故意硬化：
 *   · 候选不是「解析出来了就算」，而是**拿真积木动作对一遍**：每个 kind 必须映射到
 *     shared/apiActions.js 里真实存在的 assert-* 动作，且动作的必填参数名一个不缺（第 13 节）；
 *   · 「不勾选不变」用桩计数 + 记录深比较钉死：跑两遍，`store.save` 必须是 0 次、记录 JSON 逐字相同。
 *
 * 另外六件必须有回执的事：
 *   1. **外发的字节里查不到原值**（主机名 / 密码 / 手机号 / 本地路径），而且这句话是打在
 *      **真实 fetch 的 body** 上，不是打在脱敏函数的返回值上 —— 后者只能证明「函数说它脱敏了」；
 *   2. `never` 记录 → 0 次 fetch、`blocked`、返回体里也没有原值；
 *   3. 没配置 → 0 次 fetch；**没有响应体 → 0 次 fetch**（没有响应就别去问模型，它只会编）；
 *   4. 清洗：kind 乱写 / expect 空 / json 缺 $ / header 缺名字 → 各自丢掉并各记一条 warning，
 *      **同一批里的合法项照常保留**（这条最重要：别因为一条坏的把整批扔了）；
 *   5. 解析失败（散文 / 空串 / 非 JSON）→ `candidates: []` + warning + `code:'parse-failed'`，不抛；
 *   6. 审计 `aiAssertLog` ≤20 条、不含 prompt 正文、不含模型回复正文、不含密钥明文/密文。
 *
 * 跑法：node scripts/test-ai-assert.cjs
 * 不起 Electron，也不联网：security / store / fetch 三个都换成假的。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const failed = [];

function check(name, cond, extra) {
  const ok = !!cond;
  results.push({ name, ok });
  if (!ok) failed.push({ name, extra });
  console.log('  |   ' + (ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  -> ' + JSON.stringify(extra)));
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));
const prompts = require(path.join(ROOT, 'shared', 'aiPrompts.js'));
const apiActions = require(path.join(ROOT, 'shared', 'apiActions.js'));

/* ============================================================
 * 0. 三个桩：security（真机是 safeStorage）/ store / fetch
 * ============================================================ */
const security = require(path.join(ROOT, 'electron', 'security.js'));
security.available = () => true;
security.encrypt = (plain) => 'enc:' + Buffer.from(String(plain), 'utf8').toString('base64');
security.decrypt = (enc) => {
  if (!enc || String(enc).indexOf('enc:') !== 0) return '';
  try {
    return Buffer.from(String(enc).slice(4), 'base64').toString('utf8');
  } catch (e) {
    return '';
  }
};

const meta = new Map();
const records = new Map();
/** 这个通道必须只读：任何一次写库都会从这里被抓出来 */
let saveCalls = 0;
let removeCalls = 0;
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v),
  // 真机签名是 store.get(id, opts)；这里返回**深拷贝**，谁改了记录本体都能被抓出来
  get: (id) => (records.has(id) ? JSON.parse(JSON.stringify(records.get(id))) : null),
  save: () => {
    saveCalls += 1;
    return { ok: true };
  },
  remove: () => {
    removeCalls += 1;
    return { ok: true };
  }
};

const handlers = {};
const ipcAi = require(path.join(ROOT, 'electron', 'ipc', 'ipc-ai.js'));
ipcAi.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  store: fakeStore,
  assertUnlocked: () => {}
});

/* ---------- fetch spy ---------- */
/** 一份「五类都合格」的回复：故意带 ```json 围栏，模型最常这么回 */
function replyJson(list) {
  return '```json\n' + JSON.stringify(list, null, 2) + '\n```';
}

const GOOD_LIST = [
  { kind: 'json', path: '$.code', expect: 0, reason: '业务码是最稳的契约：它不为 0 这条就算失败（模型独有标记-ASSERT）', confidence: 'high' },
  { kind: 'status', path: '', expect: '200', reason: '正常返回就是 200', confidence: 'MID' },
  { kind: 'body-contains', path: '', expect: 'success', reason: '错误提示会写在响应原文里', confidence: 'medium' },
  { kind: 'header', path: 'Content-Type', expect: 'application/json', reason: '内容类型变了就是网关在插话', confidence: 'high' },
  { kind: 'time', path: '', expect: 2000, reason: '超过 2 秒就不对了', confidence: 3 }
];
const GOOD_REPLY = replyJson(GOOD_LIST);

const replyOk = (content) => async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ choices: [{ message: { content: content === undefined ? GOOD_REPLY : content } }] })
});

let calls = [];
let responder = replyOk();
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  return responder(url, opts);
};
function exchange(fn) {
  calls = [];
  responder = fn || replyOk();
}
function bodyOf(call) {
  try {
    return JSON.parse(call.opts.body);
  } catch (e) {
    return {};
  }
}
function promptTextOf(call) {
  const b = bodyOf(call);
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  return msgs.map((m) => String((m && m.content) || '')).join('\n');
}

/* ---------- 夹具：一条「有真实响应」的接口记录，里面到处是敏感值 ---------- */
const SECRET_HOST = 't-boss.chehaiyang.com';
const SECRET_PWD = 'p@ss1234';
const SECRET_PHONE = '13812345678';
const SECRET_DIR = 'D:\\AI_Workspace\\客户A项目\\allure\\report';
const API_KEY = 'sk-test-KEY-DO-NOT-LEAK-0001';

function responseRecord(extra) {
  return {
    id: 'r_resp_1',
    collection: 'apis',
    title: '创建退款单',
    data: Object.assign(
      {
        name: '创建退款单',
        method: 'POST',
        url: 'https://' + SECRET_HOST + '/api/v1/refund',
        password: SECRET_PWD,
        phone: SECRET_PHONE,
        note: '本地路径 ' + SECRET_DIR + ' 里那份报告对不上',
        respStatus: 200,
        respHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Set-Cookie', value: 'sid=' + SECRET_PWD }
        ],
        respExample:
          '{"code":0,"msg":"success","data":{"orderNo":"SO20261102001","phone":"' +
          SECRET_PHONE +
          '","amount":99.9,"reportDir":"D:\\\\AI_Workspace\\\\客户A项目\\\\allure\\\\report\\\\index.html"}}',
        respMs: 320,
        sharePolicy: 'masked'
      },
      extra || {}
    )
  };
}

/** 配一份「能调」的配置（openai + 密钥） */
async function configureCallable(extra) {
  return handlers['ai:save'](
    null,
    Object.assign(
      {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: API_KEY
      },
      extra || {}
    )
  );
}

const CAND_KEYS = ['confidence', 'expect', 'kind', 'path', 'reason'];

async function main() {
  /* ============================================================
   * 1. 提示词模板（纯函数，不碰任何数据）
   * ============================================================ */
  console.log('\n== 1. buildAssertionMessages：只许 JSON + 白名单写死 ==');
  {
    const msgs = prompts.buildAssertionMessages({
      collection: 'apis',
      title: '创建退款单',
      method: 'POST',
      url: '/api/v1/refund',
      status: 200,
      headers: 'Content-Type: application/json',
      responseBody: '{"code":0}'
    });
    check('返回恰好两条消息', Array.isArray(msgs) && msgs.length === 2, msgs && msgs.length);
    check('第一条 system、第二条 user', msgs[0].role === 'system' && msgs[1].role === 'user', [msgs[0].role, msgs[1].role]);

    const sys = msgs[0].content;
    check('system 要求「只输出一个 JSON 数组」', /只输出一个 JSON 数组/.test(sys), 'json-only missing');
    check('system 列出五个字段名', ['kind', 'path', 'expect', 'reason', 'confidence'].every((k) => sys.indexOf('"' + k + '"') >= 0), 'fields missing');
    check('system 里五个 kind 全部写死', ['status', 'json', 'body-contains', 'header', 'time'].every((k) => sys.indexOf('- ' + k) >= 0 || sys.indexOf(k) >= 0), 'kinds missing');
    check('system 写明 path 只对 json / header 有意义', /path 只对 json 和 header 有意义/.test(sys), 'path rule missing');
    check('system 写明 time 的 expect 是毫秒上限（不是实际耗时）', /time .*毫秒上限/.test(sys) || /毫秒上限数字/.test(sys), 'time rule missing');
    check('system 写明 confidence 只有三档', /confidence 只能是 high \/ mid \/ low/.test(sys), 'confidence rule missing');
    check('system 限定最多 8 条', /最多 8 条/.test(sys), 'cap missing');
    check('system 禁止编字段', /不许编字段/.test(sys), 'no-fabricate missing');
    check('system 说明 *** / host-1 是脱敏痕迹', /\*\*\*/.test(sys) && /host-1/.test(sys), 'mask hint missing');
    check('system 允许空数组（不鼓励凑数）', /空数组 \[\]/.test(sys), 'empty array hint missing');

    const user = msgs[1].content;
    check('user 带集合 / 标题 / 方法 / 地址 / 状态码', /所属集合：apis/.test(user) && /记录标题：创建退款单/.test(user)
      && /请求方法：POST/.test(user) && /请求地址：\/api\/v1\/refund/.test(user) && /HTTP 状态码：200/.test(user), 'context lines missing');
    check('user 带响应头与响应体', /响应头（已脱敏）/.test(user) && /响应体（已脱敏）/.test(user) && /"code":0/.test(user), 'body missing');
    check('没给耗时就说「记录里没有写」（不编一个数）', /响应耗时：（记录里没有写）/.test(user), user.slice(0, 200));

    const withMs = prompts.buildAssertionMessages({ responseBody: '{}', ms: 320 });
    check('给了实测耗时就带上一句「只作参考」', /响应耗时：320ms/.test(withMs[1].content) && /只作参考/.test(withMs[1].content), withMs[1].content);

    const empty = prompts.buildAssertionMessages({});
    check('入参缺字段不抛，给出占位文案', /（未提供）/.test(empty[1].content) && /没有写状态码/.test(empty[1].content) && /没有响应头/.test(empty[1].content));

    check('null / undefined 入参也不抛', typeof prompts.buildAssertionMessages()[0].content === 'string'
      && typeof prompts.buildAssertionMessages(null)[0].content === 'string');

    const big = prompts.buildAssertionMessages({ responseBody: { blob: 'x'.repeat(9000) } });
    check('超长响应体被截断并注明', /已截断/.test(big[1].content) && big[1].content.length < 9000 + 4000, big[1].content.length);

    const schemaOnly = prompts.buildAssertionMessages({ responseBody: '{"type":"object"}', source: 'schema' });
    check('只有 Schema 时提示词里明说「没有真实样例」', /只有响应结构/.test(schemaOnly[1].content) && /示例值不能当实测值/.test(schemaOnly[1].content), 'schema hint missing');

    const fromData = prompts.buildAssertionMessages({ data: { a: 1 } });
    check('responseBody 空时用 data 顶上（调用方只给整条记录也能用）', /"a": 1/.test(fromData[1].content), fromData[1].content.slice(0, 120));
  }

  /* ============================================================
   * 2. 核心验收：外发的字节里搜不到原值（判据落在真实 fetch 的 body 上）
   * ============================================================ */
  console.log('\n== 2. 外发的字节里搜不到原值 ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());
    exchange(replyOk());

    const r = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('正常路径 ok=true / code=ok', r.ok === true && r.code === 'ok', r.code);
    check('只发了一次请求（不重试）', calls.length === 1, calls.length);

    const call = calls[0] || { url: '', opts: {} };
    const prompt = promptTextOf(call);
    const wholeBody = String(call.opts && call.opts.body);

    check('请求体里搜不到原始主机名', prompt.indexOf(SECRET_HOST) < 0 && wholeBody.indexOf(SECRET_HOST) < 0, 'host leaked');
    check('请求体里搜不到密码明文', prompt.indexOf(SECRET_PWD) < 0 && wholeBody.indexOf(SECRET_PWD) < 0, 'password leaked');
    check('请求体里搜不到手机号', prompt.indexOf(SECRET_PHONE) < 0 && wholeBody.indexOf(SECRET_PHONE) < 0, 'phone leaked');
    check('请求体里搜不到路径里的项目名', prompt.indexOf('客户A项目') < 0 && wholeBody.indexOf('客户A项目') < 0, 'path leaked');
    check('请求体里搜不到工作区名', prompt.indexOf('AI_Workspace') < 0 && wholeBody.indexOf('AI_Workspace') < 0, 'workspace leaked');
    check('请求体里没有密钥明文', wholeBody.indexOf(API_KEY) < 0, 'api key leaked');
    check('路径被折叠而不是整段消失（文件名还在，模型还看得懂）', prompt.indexOf('index.html') >= 0, 'no index.html in prompt');
    check('主机名换成 host-N 化名（不是把整条地址删掉）', /host-\d+/.test(prompt), 'no host-N');
    check('密码位置留下 *** 占位', /\*\*\*/.test(prompt), 'no mask token');
    check('敏感值周围的响应体结构还在（不是整段抹掉）', prompt.indexOf('"code":0') >= 0, 'body structure lost');
    check('记录里的实测耗时也带进了提示词（respMs）', /响应耗时：320ms/.test(prompt), 'respMs missing');
    check('回执里也搜不到原值', JSON.stringify(r).indexOf(SECRET_HOST) < 0 && JSON.stringify(r).indexOf(SECRET_PWD) < 0
      && JSON.stringify(r).indexOf(SECRET_PHONE) < 0, 'leak in response');
    check('meta.hits 是脱敏摘要（说明真走了那一层）', /^已脱敏 \d+ 处（/.test(String(r.meta.hits)) || r.meta.hits === '未发现需要脱敏的内容', r.meta.hits);

    const stored = records.get('r_resp_1');
    check('记录本身一个字节都没被改（脱敏走的是副本）', stored && stored.data.password === SECRET_PWD
      && stored.data.respExample.indexOf(SECRET_PHONE) > 0, 'record mutated');
  }

  /* ============================================================
   * 3. never：一次 fetch 都不发，且返回体里没有原值
   * ============================================================ */
  console.log('\n== 3. 禁止外发的记录：一个字都不出去 ==');
  {
    await configureCallable();
    meta.delete('aiAssertLog');
    records.set('r_never_1', responseRecord({ sharePolicy: 'never' }));
    exchange();

    const r = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_never_1' });
    check('code=blocked', r.ok === false && r.code === 'blocked', r.code);
    check('fetch 计数为 0（压根没发）', calls.length === 0, calls.length);
    check('message 说清「一个字都没发出去」', /一个字都没发出去/.test(r.message), r.message);
    check('candidates 是空数组', Array.isArray(r.candidates) && r.candidates.length === 0, r.candidates);
    const blob = JSON.stringify(r);
    check('返回体里没有主机名原值', blob.indexOf(SECRET_HOST) < 0, 'host in response');
    check('返回体里没有密码原值', blob.indexOf(SECRET_PWD) < 0, 'password in response');
    check('返回体里没有手机号原值', blob.indexOf(SECRET_PHONE) < 0, 'phone in response');
    check('返回体里没有路径原值', blob.indexOf('客户A项目') < 0, 'path in response');
    check('被拦的记录不落审计（没发就不记）', !meta.get('aiAssertLog'), meta.get('aiAssertLog'));
  }

  /* ============================================================
   * 4. not-configured：四种缺法都不许发请求
   * ============================================================ */
  console.log('\n== 4. 没配好：一次 fetch 都不发 ==');
  {
    records.set('r_resp_1', responseRecord());

    meta.delete('aiKey');
    await handlers['ai:save'](null, { enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-x' });
    exchange();
    const off = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('关着 → not-configured', off.ok === false && off.code === 'not-configured', off.code);
    check('关着 → fetch 0 次', calls.length === 0, calls.length);
    const expectOff = aiCfg.describeState({ enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true }).text;
    check('关着的文案照抄 describeState（不另写一套）', off.message === expectOff, [off.message, expectOff]);
    check('not-configured 的 candidates 是空数组', Array.isArray(off.candidates) && off.candidates.length === 0, off.candidates);

    await handlers['ai:save'](null, { enabled: true, baseUrl: '' });
    exchange();
    const noUrl = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('缺地址 → not-configured 且 fetch 0 次', noUrl.code === 'not-configured' && calls.length === 0, [noUrl.code, calls.length]);
    check('缺地址的文案提到「服务地址」', /服务地址/.test(noUrl.message), noUrl.message);

    await handlers['ai:save'](null, { baseUrl: 'https://api.deepseek.com/v1', model: '' });
    exchange();
    const noModel = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('缺模型名 → not-configured 且 fetch 0 次', noModel.code === 'not-configured' && calls.length === 0, [noModel.code, calls.length]);
    check('缺模型名的文案提到「模型名」', /模型名/.test(noModel.message), noModel.message);

    await handlers['ai:save'](null, { model: 'deepseek-chat', clearKey: true });
    exchange();
    const noKey = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('缺密钥 → not-configured 且 fetch 0 次', noKey.code === 'not-configured' && calls.length === 0, [noKey.code, calls.length]);
    check('缺密钥的文案提到「API Key」', /API Key/.test(noKey.message), noKey.message);

    await configureCallable();
    meta.set('aiKey', 'enc:');
    exchange();
    const badKey = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('密钥解不出来 → not-configured 且不发请求', badKey.code === 'not-configured' && calls.length === 0, [badKey.code, calls.length]);
    check('解不出来的文案提示「重新填一次」', /重新填/.test(badKey.message), badKey.message);
  }

  /* ============================================================
   * 5. 读库：id 不存在 / 集合对不上 / 没有响应
   * ============================================================ */
  console.log('\n== 5. 主进程自己读库 + 没有响应就别问 ==');
  {
    await configureCallable();
    exchange();
    const missing = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_nope' });
    check('记录不存在 → no-record', missing.code === 'no-record', missing.code);
    check('记录不存在的文案说「刷新一下列表」', /刷新一下列表/.test(missing.message), missing.message);
    check('记录不存在 → fetch 0 次', calls.length === 0, calls.length);

    exchange();
    const noId = await handlers['ai:suggestAssertions'](null, { collection: 'apis' });
    check('没带 id → no-record', noId.code === 'no-record', noId.code);

    exchange();
    const wrongColl = await handlers['ai:suggestAssertions'](null, { collection: 'runs', id: 'r_resp_1' });
    check('集合对不上 → no-record（不当成另一条记录发出去）', wrongColl.code === 'no-record' && calls.length === 0, [wrongColl.code, calls.length]);

    /* ---- 没有响应体：一个字都不发（没有响应就只能让模型编） ---- */
    records.set('r_noresp_1', {
      id: 'r_noresp_1',
      collection: 'apis',
      title: '只有请求，没有响应',
      data: { name: '只有请求', method: 'GET', url: '/api/v1/ping', headers: '', body: '', note: '先占个坑', sharePolicy: 'masked' }
    });
    exchange();
    const noResp = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_noresp_1' });
    check('没有响应体 → code=no-response', noResp.ok === false && noResp.code === 'no-response', noResp.code);
    check('没有响应体 → fetch 0 次（不问模型）', calls.length === 0, calls.length);
    check('no-response 的 candidates 是空数组', noResp.candidates.length === 0, noResp.candidates);
    check('no-response 的文案说清「没有响应就没法建议断言」', /没有响应/.test(noResp.message) && /响应示例/.test(noResp.message), noResp.message);
    check('no-response 不落审计（没发就不记）', !meta.get('aiAssertLog') || meta.get('aiAssertLog').length === 0, meta.get('aiAssertLog'));

    /* ---- 只有 Schema 也算有响应（规划验收里「一条返回 Schema」） ---- */
    records.set('r_schema_1', {
      id: 'r_schema_1',
      collection: 'apis',
      title: '查询订单详情',
      data: {
        name: '查询订单详情',
        method: 'GET',
        url: '/api/v1/order',
        respSchema: '{"type":"object","properties":{"orderNo":{"type":"string","example":"SO1"}}}',
        sharePolicy: 'masked'
      }
    });
    exchange();
    const schemaRec = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_schema_1' });
    check('只有响应 Schema 的记录也能出建议', schemaRec.ok === true && schemaRec.code === 'ok', schemaRec.code);
    check('Schema 记录的提示词里写明「没有真实样例」', /只有响应结构/.test(promptTextOf(calls[0] || { opts: {} })), 'schema hint missing');
    check('Schema 记录的候选照常清洗（能拿到 kind）', schemaRec.candidates.length > 0 && schemaRec.candidates[0].kind === 'json', schemaRec.candidates);

    /* ---- response 是个对象时，正文 / 状态码 / 响应头要拆开取（别把整坨 JSON 当正文） ---- */
    const picked = ipcAi.pickResponse({
      response: { status: 201, headers: { 'Content-Type': 'application/json' }, body: { code: 7 }, ms: 88 }
    });
    check('response 对象：正文取 body 而不是整坨 JSON', picked.body.indexOf('"code": 7') >= 0 && picked.body.indexOf('"status"') < 0, picked.body);
    check('response 对象：状态码从对象里取', picked.status === '201', picked.status);
    check('response 对象：响应头从对象里取', /Content-Type: application\/json/.test(picked.headers), picked.headers);
    check('响应头数组 [{name,value}] 排成「名字: 值」', /^Content-Type: application\/json$/m.test(ipcAi.pickResponse({ respHeaders: [{ name: 'Content-Type', value: 'application/json' }] }).headers), 'headers shape');
    check('响应头是纯文本时原样用', ipcAi.pickResponse({ respHeaders: 'X-Trace: abc' }).headers === 'X-Trace: abc', 'headers text');
    check('pickResponse 对空记录返回空 body（调用方据此回 no-response）', ipcAi.pickResponse({}).body === '', ipcAi.pickResponse({}));
  }

  /* ============================================================
   * 6. 正常路径：五个 kind 都解析得出来、confidence 归一、reason 保留
   * ============================================================ */
  console.log('\n== 6. 正常路径：候选断言的形状 ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());
    meta.delete('aiAssertLog');
    exchange(replyOk());

    const r = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('ok=true / code=ok', r.ok === true && r.code === 'ok', r.code);
    check('给回 5 条候选', Array.isArray(r.candidates) && r.candidates.length === 5, r.candidates && r.candidates.length);
    check('五种 kind 一样一条', ['status', 'json', 'body-contains', 'header', 'time'].every((k) => r.candidates.some((c) => c.kind === k)), r.candidates.map((c) => c.kind));
    check('每条候选的字段就是约定的五个', r.candidates.every((c) => Object.keys(c).sort().join(',') === CAND_KEYS.join(',')), r.candidates[0]);
    check('expect 全部是字符串（界面直接塞表单，不用再猜类型）', r.candidates.every((c) => typeof c.expect === 'string'), r.candidates.map((c) => typeof c.expect));
    check('数值型 expect 没被弄坏（0 → "0"）', r.candidates.filter((c) => c.kind === 'json')[0].expect === '0', r.candidates);
    check('json 的 path 保留 $ 前缀', r.candidates.filter((c) => c.kind === 'json')[0].path === '$.code', r.candidates);
    check('header 的 path 是响应头名字', r.candidates.filter((c) => c.kind === 'header')[0].path === 'Content-Type', r.candidates);
    check('status / body-contains / time 的 path 被清成空串', r.candidates.filter((c) => c.kind !== 'json' && c.kind !== 'header').every((c) => c.path === ''), r.candidates);
    check('reason 原样保留（模型给的理由要能读）', r.candidates.some((c) => c.reason.indexOf('模型独有标记-ASSERT') >= 0), r.candidates.map((c) => c.reason));
    check('confidence 归一成 high / mid / low', r.candidates.every((c) => ['high', 'mid', 'low'].indexOf(c.confidence) >= 0), r.candidates.map((c) => c.confidence));
    check('大写 MID → mid', r.candidates.filter((c) => c.kind === 'status')[0].confidence === 'mid', r.candidates);
    check('medium → mid', r.candidates.filter((c) => c.kind === 'body-contains')[0].confidence === 'mid', r.candidates);
    check('数字 3 → high', r.candidates.filter((c) => c.kind === 'time')[0].confidence === 'high', r.candidates);
    check('meta.model 是配置里的模型名', r.meta.model === 'deepseek-chat', r.meta.model);
    check('meta.ms 是数字', typeof r.meta.ms === 'number' && r.meta.ms >= 0, r.meta.ms);
    check('meta.warnings 是数组', Array.isArray(r.meta.warnings), r.meta.warnings);
    check('干净的回复不产生 warning', r.meta.warnings.length === 0, r.meta.warnings);
    check('message 是中文人话且带耗时', /候选断言/.test(r.message) && /ms/.test(r.message), r.message);
    check('message 说清「勾了才进流程」', /勾了才进流程/.test(r.message), r.message);

    const call = calls[0] || { url: '', opts: {} };
    check('地址是 baseUrl + /chat/completions', call.url === 'https://api.deepseek.com/v1/chat/completions', call.url);
    check('方法是 POST', call.opts.method === 'POST', call.opts.method);
    check('带 Bearer 密钥', call.opts.headers.authorization === 'Bearer ' + API_KEY, call.opts.headers.authorization);
    check('带 AbortSignal 超时', !!call.opts.signal, 'no signal');
    const body = bodyOf(call);
    check('body.model 对', body.model === 'deepseek-chat', body.model);
    check('temperature 是偏确定的低值', typeof body.temperature === 'number' && body.temperature <= 0.5, body.temperature);
    check('stream=false', body.stream === false, body.stream);
    check('body.messages 是 system + user 两条', Array.isArray(body.messages) && body.messages.length === 2
      && body.messages[0].role === 'system' && body.messages[1].role === 'user', body.messages && body.messages.length);
    check('回执里没有密钥明文/密文', JSON.stringify(r).indexOf(API_KEY) < 0 && JSON.stringify(r).indexOf('enc:') < 0, 'key leaked');

    /* ---- 裸数组 / 前后带解释文字的写法也要认（同一节验一次接线） ---- */
    exchange(replyOk('好的，我看了下这条响应，建议如下：\n' + JSON.stringify(GOOD_LIST.slice(0, 2)) + '\n以上，仅供参考。'));
    const withProse = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('前后有解释文字的 JSON 也能解析', withProse.ok === true && withProse.candidates.length === 2, withProse.candidates && withProse.candidates.length);

    exchange(replyOk(JSON.stringify(GOOD_LIST.slice(0, 1))));
    const bare = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('裸数组（没有围栏）也能解析', bare.ok === true && bare.candidates.length === 1, bare.candidates && bare.candidates.length);
  }

  /* ============================================================
   * 7. 清洗：坏的丢掉、好的照留
   * ============================================================ */
  console.log('\n== 7. 清洗：宁可少给，不许给一条落不了地的 ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());

    const mixed = [
      { kind: 'cookie', path: '', expect: 'x', reason: '乱写的 kind', confidence: 'high' },
      { kind: 'json', path: 'code', expect: '0', reason: 'path 没 $ 前缀', confidence: 'high' },
      { kind: 'json', path: '$.msg', expect: '', reason: 'expect 是空的', confidence: 'high' },
      { kind: 'header', path: '', expect: 'application/json', reason: '没有响应头名字', confidence: 'mid' },
      { kind: 'status', path: '', expect: 'ok', reason: '状态码不是数字', confidence: 'high' },
      { kind: 'time', path: '', expect: '0', reason: '毫秒数不是正的', confidence: 'low' },
      { kind: 'body-contains', path: '', expect: 'success', reason: '这条是合法的，必须留下（模型独有标记-KEEP）', confidence: 'high' }
    ];
    exchange(replyOk(replyJson(mixed)));
    const r = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });

    check('6 条坏的全丢掉、1 条合法的留下来', r.ok === true && r.candidates.length === 1, r.candidates && r.candidates.length);
    check('留下来的就是那条合法的', r.candidates[0] && /模型独有标记-KEEP/.test(r.candidates[0].reason), r.candidates);
    check('每条被丢掉的都记了一条 warning（6 条）', r.meta.warnings.length === 6, r.meta.warnings);
    check('warning 里点明 kind 不在允许的五个里', r.meta.warnings.some((w) => /不在允许的五个里/.test(w)), r.meta.warnings);
    check('warning 里点明 path 没以 $ 开头', r.meta.warnings.some((w) => /没以 \$ 开头/.test(w)), r.meta.warnings);
    check('warning 里点明没有 expect', r.meta.warnings.some((w) => /没有给 expect/.test(w)), r.meta.warnings);
    check('warning 里点明 header 没给头名字', r.meta.warnings.some((w) => /没给响应头名字/.test(w)), r.meta.warnings);
    check('warning 里点明状态码不是三位数字', r.meta.warnings.some((w) => /不是三位状态码数字/.test(w)), r.meta.warnings);
    check('warning 里点明毫秒数不是正的', r.meta.warnings.some((w) => /不是正的毫秒数/.test(w)), r.meta.warnings);
    check('warning 都带「第 N 条」（能对上模型给的顺序）', r.meta.warnings.every((w) => /^第 \d+ 条/.test(w)), r.meta.warnings);

    /* ---- 全部不合格：parse-failed，但仍然说清每一条为什么 ---- */
    exchange(replyOk(replyJson([{ kind: 'cookie', expect: 'x' }, { kind: 'json', path: 'nope', expect: '1' }])));
    const allBad = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('全部不合格 → code=parse-failed', allBad.ok === false && allBad.code === 'parse-failed', allBad.code);
    check('全部不合格 → candidates 空数组', allBad.candidates.length === 0, allBad.candidates);
    check('全部不合格 → message 里带被丢掉的原因', /不在允许的五个里/.test(allBad.message) && /没以 \$ 开头/.test(allBad.message), allBad.message);
    check('全部不合格 → 另记一条「一条都没通过检查」', allBad.meta.warnings.some((w) => /一条都没通过检查/.test(w)), allBad.meta.warnings);
  }

  /* ============================================================
   * 8. 解析失败：散文 / 空串 / 非 JSON，都不许抛
   * ============================================================ */
  console.log('\n== 8. 解析失败：别把散文当断言 ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());

    const prose = await (async () => {
      exchange(replyOk('我觉得这条响应挺正常的，建议断言 code 等于 0，还有状态码是 200（模型独有标记-PROSE）。'));
      return handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    })();
    check('散文 → code=parse-failed', prose.ok === false && prose.code === 'parse-failed', prose.code);
    check('散文 → candidates 空数组（散文不是断言）', prose.candidates.length === 0, prose.candidates);
    check('散文 → 有一条 warning 说明找不到 JSON 数组', prose.meta.warnings.some((w) => /找不到 JSON 数组/.test(w)), prose.meta.warnings);
    check('parse-failed 保持 ok=false（不许变成功）', prose.ok === false, prose.ok);
    check('parse-failed 的 message 说清「一条能用的断言都没有」', /一条能用的断言都没有/.test(prose.message), prose.message);
    check('parse-failed 也会落审计（真的发过）', Array.isArray(meta.get('aiAssertLog')) && meta.get('aiAssertLog').length > 0, meta.get('aiAssertLog'));

    const broken = await (async () => {
      exchange(replyOk('```json\n[{"kind": "json", "path": "$.code"\n```'));
      return handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    })();
    check('坏 JSON（括号没闭合）→ parse-failed 且不抛', broken.code === 'parse-failed' && broken.candidates.length === 0, broken.code);
    check('坏 JSON 的 warning 说「JSON 解析不出来」', broken.meta.warnings.some((w) => /JSON 解析不出来/.test(w)), broken.meta.warnings);

    const blank = await (async () => {
      exchange(replyOk('   '));
      return handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    })();
    check('空白回复 → bad-response（压根没内容）', blank.code === 'bad-response', blank.code);

    const emptyArray = await (async () => {
      exchange(replyOk('[]'));
      return handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    })();
    check('模型给空数组 → parse-failed（这次它没找到值得断言的）', emptyArray.code === 'parse-failed', emptyArray.code);
    check('空数组的 warning 说清「模型没有想断言的点」', emptyArray.meta.warnings.some((w) => /没有想断言的点/.test(w)), emptyArray.meta.warnings);
  }

  /* ============================================================
   * 9. 错误分层：超时 / 网络 / HTTP / 不是 JSON / 没有 content
   * ============================================================ */
  console.log('\n== 9. 错误分层（模型没连上 / 答得不认识） ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());
    const seen = [];
    const run = async (fn) => {
      exchange(fn);
      const r = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
      seen.push({ code: r.code, text: r.message });
      return r;
    };

    const to = await run(async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    check('超时 → code=timeout', to.code === 'timeout', to.code);
    check('超时的文案说清「不是模型说没建议」', /超时/.test(to.message) && /没问到/.test(to.message), to.message);

    const ne = await run(async () => {
      throw new Error('getaddrinfo ENOTFOUND api.example.invalid');
    });
    check('网络错误 → code=network', ne.code === 'network', ne.code);
    check('网络与超时的文案不是同一句', ne.message !== to.message);

    const h500 = await run(async () => ({ ok: false, status: 500, text: async () => 'internal boom' }));
    check('HTTP 500 → code=http-500', h500.code === 'http-500', h500.code);
    check('500 的文案说清是「对面服务端的问题」', /对面服务端/.test(h500.message), h500.message);

    const h401 = await run(async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
    check('HTTP 401 → code=http-401 且提示核对密钥', h401.code === 'http-401' && /核对/.test(h401.message), h401.message);

    const notJson = await run(async () => ({ ok: true, status: 200, text: async () => '<!doctype html><html>首页</html>' }));
    check('返回体不是 JSON → bad-response', notJson.code === 'bad-response', notJson.code);

    const noContent = await run(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: {} }] }) }));
    check('没有 content → bad-response 且文案提到 content', noContent.code === 'bad-response' && /content/.test(noContent.message), noContent.message);

    const emptyCodes = [to, ne, h500, h401, notJson, noContent];
    check('每种失败的 candidates 都是空数组', emptyCodes.every((x) => Array.isArray(x.candidates) && x.candidates.length === 0), emptyCodes.map((x) => x.candidates));
    check('每种失败的文案互不相同（不许都退化成「出错了」）', new Set(seen.map((x) => x.text)).size === seen.length, seen.map((x) => x.code + ':' + x.text));
    check('没有一条文案是「出错了」这种泛泛的话', seen.every((x) => !/^出错了|未知错误/.test(x.text)), seen);
    check('每条失败都带了 meta.hits（审计要用）', emptyCodes.every((x) => typeof x.meta.hits === 'string'), 'missing hits');
  }

  /* ============================================================
   * 10. 只读：跑两遍，store.save 0 次、记录逐字节不变
   * ============================================================ */
  console.log('\n== 10. 绝不写库（规划 §4 阶段 3 验收：不勾选时记录一个字节都不变） ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());
    const before = JSON.stringify(records.get('r_resp_1'));
    const beforeCount = saveCalls;
    const beforeRemove = removeCalls;

    exchange(replyOk());
    const first = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    exchange(replyOk());
    const second = await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });

    check('两次都成功（跑两遍是常态）', first.ok === true && second.ok === true, [first.code, second.code]);
    check('store.save 调用次数为 0', saveCalls === beforeCount, saveCalls - beforeCount);
    check('store.remove 调用次数为 0', removeCalls === beforeRemove, removeCalls - beforeRemove);
    check('记录本体深比较不变（逐字节）', JSON.stringify(records.get('r_resp_1')) === before, 'record changed');
    check('记录里的响应示例原样还在（没被脱敏改掉）', records.get('r_resp_1').data.respExample.indexOf(SECRET_PHONE) > 0, 'respExample changed');

    /* ---- 失败路径也不许写库 ---- */
    exchange(async () => {
      throw new Error('boom');
    });
    await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    check('失败路径同样不写库', saveCalls === beforeCount && JSON.stringify(records.get('r_resp_1')) === before, 'wrote on failure');
  }

  /* ============================================================
   * 11. 审计：只落元信息，最多 20 条
   * ============================================================ */
  console.log('\n== 11. 审计（aiAssertLog） ==');
  {
    await configureCallable();
    records.set('r_resp_1', responseRecord());
    meta.delete('aiAssertLog');

    exchange(replyOk());
    await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    exchange(replyOk());
    await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });

    const log = meta.get('aiAssertLog');
    check('跑两次就有两条审计', Array.isArray(log) && log.length === 2, log && log.length);

    const entry = (log || [])[0] || {};
    check('审计字段就是约定的那九个', Object.keys(entry).sort().join(',') === 'at,code,collection,count,hits,id,model,ms,ok', Object.keys(entry));
    check('审计记了集合与记录 id', entry.collection === 'apis' && entry.id === 'r_resp_1', entry);
    check('审计记了模型名与耗时', entry.model === 'deepseek-chat' && typeof entry.ms === 'number', entry);
    check('审计记了候选条数（成本能看出来）', entry.count === 5, entry.count);
    check('审计记了 ok / code', entry.ok === true && entry.code === 'ok', entry);
    check('审计时间是 ISO 字符串', /^\d{4}-\d{2}-\d{2}T/.test(String(entry.at)), entry.at);

    const logBlob = JSON.stringify(log);
    check('审计里没有 prompt 正文', logBlob.indexOf('下面是一条真实接口响应') < 0, 'prompt in audit');
    check('审计里没有模型回复正文', logBlob.indexOf('模型独有标记-ASSERT') < 0, 'reply in audit');
    check('审计里没有候选的理由 / 路径（说明没抄回复）', logBlob.indexOf('$.code') < 0 && logBlob.indexOf('Content-Type') < 0, 'candidate in audit');
    check('审计里没有密钥明文/密文', logBlob.indexOf(API_KEY) < 0 && logBlob.indexOf('enc:') < 0, 'key in audit');
    check('审计里没有记录原值（主机名/密码/手机号）', logBlob.indexOf(SECRET_HOST) < 0
      && logBlob.indexOf(SECRET_PWD) < 0 && logBlob.indexOf(SECRET_PHONE) < 0, 'raw values in audit');

    exchange(replyOk());
    for (let i = 0; i < 25; i += 1) {
      await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    }
    const capped = meta.get('aiAssertLog');
    check('最多只留 20 条', Array.isArray(capped) && capped.length === 20, capped && capped.length);
    check('留下的是最近 20 条（时间不倒序）', capped.every((e, i) => i === 0 || String(capped[i - 1].at) <= String(e.at)), 'order broken');

    exchange(replyOk('一段散文，没有 JSON 数组'));
    await handlers['ai:suggestAssertions'](null, { collection: 'apis', id: 'r_resp_1' });
    const tail = meta.get('aiAssertLog');
    const last = tail[tail.length - 1] || {};
    check('失败也落审计，code 是 parse-failed', last.code === 'parse-failed' && last.ok === false, last);
    check('失败审计里没有那段散文', JSON.stringify(tail).indexOf('一段散文') < 0, 'prose in audit');
    check('审计条数稳定在 20（截断后继续追加不再增长）', tail.length === 20, tail.length);
  }

  /* ============================================================
   * 12. 解析器本身：永不抛、围栏/散文/空/非 JSON 都能吃
   * ============================================================ */
  console.log('\n== 12. parseAssertionReply ==');
  {
    const p = prompts.parseAssertionReply;

    const fenced = p(GOOD_REPLY);
    check('围栏 JSON：五种 kind 都解析出来', fenced.candidates.length === 5, fenced.candidates.length);
    check('围栏 JSON：不产生 warning', fenced.warnings.length === 0, fenced.warnings);

    const proseAround = p('好的，建议如下：\n' + JSON.stringify(GOOD_LIST.slice(0, 2)));
    check('前后有解释文字也能抠出来', proseAround.candidates.length === 2, proseAround.candidates.length);

    const objectForm = p(JSON.stringify({ candidates: GOOD_LIST.slice(0, 1) }));
    check('{candidates:[...]} 这种形状也认', objectForm.candidates.length === 1, objectForm.candidates.length);

    const emptyArr = p('[]');
    check('空数组 → candidates 空 + warning 说明', emptyArr.candidates.length === 0 && emptyArr.warnings.length === 1, emptyArr);

    const empty = p('');
    check('空串 → candidates 空 + 一条 warning，不抛', empty.candidates.length === 0 && empty.warnings.length === 1, empty);
    check('空串的 warning 说「回复是空的」', /回复是空的/.test(empty.warnings[0]), empty.warnings);

    const nul = p(null);
    const undef = p();
    const num = p(123);
    check('null / undefined / 数字都不抛，都回空候选', [nul, undef, num].every((x) => Array.isArray(x.candidates) && x.candidates.length === 0), [nul, undef, num]);

    const prose = p('这条响应看着挺正常，你多跑几次吧。');
    check('散文 → 空候选 + warning「找不到 JSON 数组」', prose.candidates.length === 0 && /找不到 JSON 数组/.test(prose.warnings[0]), prose.warnings);

    const notArray = p('{"a":1}');
    check('JSON 对象里没有数组 → 空候选 + 说得清的 warning', notArray.candidates.length === 0 && /没有数组/.test(notArray.warnings[0]), notArray.warnings);

    const longReason = p(replyJson([{ kind: 'status', expect: '200', reason: 'x'.repeat(500), confidence: 'high' }]));
    check('reason 超长被截到 200 字', longReason.candidates[0].reason.length <= 201, longReason.candidates[0].reason.length);

    const many = p(replyJson(Array.from({ length: 12 }, (_, i) => ({ kind: 'status', expect: String(200 + i), reason: 'r' + i, confidence: 'high' }))));
    check('超过 8 条的部分被砍掉', many.candidates.length === 8, many.candidates.length);
    check('砍掉时记一条 warning 说明', many.warnings.some((w) => /超过 8 条/.test(w)), many.warnings);

    const conf = p(replyJson([
      { kind: 'status', expect: '200', confidence: 'HIGH' },
      { kind: 'status', expect: '201', confidence: '' },
      { kind: 'status', expect: '202' },
      { kind: 'status', expect: '203', confidence: '低' },
      { kind: 'status', expect: '204', confidence: '???' }
    ]));
    check('confidence 归一：HIGH → high', conf.candidates[0].confidence === 'high', conf.candidates[0]);
    check('confidence 归一：空串 → mid', conf.candidates[1].confidence === 'mid', conf.candidates[1]);
    check('confidence 归一：缺字段 → mid（不冒充 high）', conf.candidates[2].confidence === 'mid', conf.candidates[2]);
    check('confidence 归一：中文「低」→ low', conf.candidates[3].confidence === 'low', conf.candidates[3]);
    check('confidence 归一：乱写 → mid', conf.candidates[4].confidence === 'mid', conf.candidates[4]);

    check('ASSERTION_KINDS 就是那五个（不许偷偷多）', prompts.ASSERTION_KINDS.join(',') === 'status,json,body-contains,header,time', prompts.ASSERTION_KINDS);
    check('ASSERTION_CONFIDENCE 只有三档', prompts.ASSERTION_CONFIDENCE.join(',') === 'high,mid,low', prompts.ASSERTION_CONFIDENCE);
    check('一次最多 8 条（常量与提示词一致）', prompts.ASSERTION_MAX_COUNT === 8 && /最多 8 条/.test(prompts.ASSERTION_SYSTEM_PROMPT), prompts.ASSERTION_MAX_COUNT);
  }

  /* ============================================================
   * 13. 映射：候选能直接变成积木参数（勾了真能进流程）
   * ============================================================ */
  console.log('\n== 13. 候选 → 积木参数（对着 shared/apiActions.js 逐个对） ==');
  {
    const sample = {
      status: { kind: 'status', path: '', expect: '200', reason: 'r', confidence: 'high' },
      json: { kind: 'json', path: '$.code', expect: '0', reason: 'r', confidence: 'high' },
      'body-contains': { kind: 'body-contains', path: '', expect: 'success', reason: 'r', confidence: 'mid' },
      header: { kind: 'header', path: 'Content-Type', expect: 'application/json', reason: 'r', confidence: 'mid' },
      time: { kind: 'time', path: '', expect: '2000', reason: 'r', confidence: 'low' }
    };

    const table = prompts.ASSERTION_ACTION_BY_KIND;
    check('五种 kind 都有映射表项', prompts.ASSERTION_KINDS.every((k) => !!table[k]), Object.keys(table));
    check('映射的动作 id 在 apiActions 里都真实存在', prompts.ASSERTION_KINDS.every((k) => !!apiActions.actionById(table[k])), prompts.ASSERTION_KINDS.map((k) => table[k]));
    check('映射的动作都是 assert 分类', prompts.ASSERTION_KINDS.every((k) => apiActions.actionById(table[k]).category === 'assert'), prompts.ASSERTION_KINDS);

    const probs = [];
    for (const kind of prompts.ASSERTION_KINDS) {
      const brick = prompts.assertionToBrick(sample[kind]);
      const action = apiActions.actionById(brick.actionId);
      if (!action) {
        probs.push(kind + ': 没有动作');
        continue;
      }
      // 必填参数一个都不能缺，且 key 必须逐字一致
      const required = action.params.filter((x) => x.required).map((x) => x.key);
      for (const key of required) {
        if (!(key in brick.params)) probs.push(kind + ': 缺参数 ' + key);
      }
      // 反向：不许塞动作没有的参数（塞了界面也存不下）
      for (const key of Object.keys(brick.params)) {
        if (key !== 'from' && !action.params.some((x) => x.key === key)) probs.push(kind + ': 多余参数 ' + key);
      }
      if (brick.error) probs.push(kind + ': ' + brick.error);
    }
    check('五个 kind 映射出的参数名与积木动作逐字对得上（不多不少）', probs.length === 0, probs);

    const bStatus = prompts.assertionToBrick(sample.status);
    check('status → assert-status，code 是数字 200', bStatus.actionId === 'assert-status' && bStatus.params.code === 200, bStatus.params);

    const bJson = prompts.assertionToBrick(sample.json);
    check('json → assert-json，path 原样', bJson.actionId === 'assert-json' && bJson.params.path === '$.code', bJson.params);
    check('json 的期望值保持「表单原文」（加引号归生成器，不在这里预加工）', bJson.params.value === '0', bJson.params.value);

    const bBody = prompts.assertionToBrick(sample['body-contains']);
    check('body-contains → assert-body-contains，text 原样（引号交给生成器）', bBody.actionId === 'assert-body-contains' && bBody.params.text === 'success', bBody.params);

    const bHeader = prompts.assertionToBrick(sample.header);
    check('header → assert-header，name 取 path', bHeader.actionId === 'assert-header' && bHeader.params.name === 'Content-Type', bHeader.params);
    check('header 的期望值原样（引号交给生成器）', bHeader.params.value === 'application/json', bHeader.params.value);

    const bTime = prompts.assertionToBrick(sample.time);
    check('time → assert-time，ms 是数字 2000', bTime.actionId === 'assert-time' && bTime.params.ms === 2000, bTime.params);

    check('每个动作都留了 from（响应变量由界面填）', prompts.ASSERTION_KINDS.every((k) => prompts.assertionToBrick(sample[k]).params.from === ''), 'from missing');
    check('乱写的 kind 进不了积木（返回空 actionId + error）', prompts.assertionToBrick({ kind: 'cookie', expect: 'x' }).actionId === ''
      && /没有对应的积木动作/.test(prompts.assertionToBrick({ kind: 'cookie', expect: 'x' }).error), 'bad kind mapped');

    check('ASSERTION_REQUIRED_PARAMS 与 apiActions 的必填项一致', prompts.ASSERTION_KINDS.every((k) => {
      const action = apiActions.actionById(table[k]);
      const need = action.params.filter((x) => x.required && x.key !== 'from').map((x) => x.key).sort();
      return need.join(',') === prompts.ASSERTION_REQUIRED_PARAMS[k].slice().sort().join(',');
    }), prompts.ASSERTION_REQUIRED_PARAMS);

    /* ------------------------------------------------------------
     * 往返：候选 → 积木 → **真生成器** → 代码
     * 这一步才是「勾选后生成代码能过 javac / py_compile」的硬证据：
     * 不是「参数看着对」，而是真的把参数喂进 shared/apiFlowGen.js 看吐出来的那行代码长什么样。
     * 顺带钉住「0 不加引号、ok 加引号、header 名字在第一位」这些一错就编译不过的细节。
     * ------------------------------------------------------------ */
    const gen = require(path.join(ROOT, 'shared', 'apiFlowGen.js'));
    const CALL = {
      actionId: 'call',
      params: { apiId: 'a1', apiName: '创建退款单', as: 'resp1', method: 'POST', path: '/api/v1/refund', headers: [], body: '' }
    };
    const flowOf = (lang, candidates) => {
      const steps = [CALL].concat(
        candidates.map((c) => {
          const brick = prompts.assertionToBrick(c);
          return { actionId: brick.actionId, params: Object.assign({}, brick.params, { from: 'resp1' }) };
        })
      );
      return gen.generateApiFlow({ steps, lang, testName: 'testAssertFromAi' });
    };

    const javaFlow = flowOf('java', GOOD_LIST.map((c) => prompts.parseAssertionReply(replyJson([c])).candidates[0]));
    const pyFlow = flowOf('python', GOOD_LIST.map((c) => prompts.parseAssertionReply(replyJson([c])).candidates[0]));
    const jc = javaFlow.code;
    const pc = pyFlow.code;

    check('Java：status → statusCode(200)', /resp1\.then\(\)\.statusCode\(200\);/.test(jc), jc.slice(0, 400));
    check('Java：json 的数字期望值不加引号（0 → equalTo(0)）', /equalTo\(0\)/.test(jc), jc);
    check('Java：json 的路径带引号（"$.code"）', /body\("\$\.code", equalTo\(0\)\)/.test(jc), jc);
    check('Java：body-contains → containsString("success")', /containsString\("success"\)/.test(jc), jc);
    check('Java：header → header("Content-Type", equalTo("application/json"))', /header\("Content-Type", equalTo\("application\/json"\)\)/.test(jc), jc);
    check('Java：time → time(lessThan(2000L))', /time\(lessThan\(2000L\)\)/.test(jc), jc);
    check('Java：生成器没有报「缺参数」之类的 warning', javaFlow.warnings.length === 0, javaFlow.warnings);

    check('Python：status → assert resp1.status_code == 200', /assert resp1\.status_code == 200/.test(pc), pc.slice(0, 400));
    check('Python：json → 数字期望值不加引号', /assert _dig\(resp1\.json\(\), '\$\.code'\) == 0/.test(pc), pc);
    check('Python：body-contains → assert \'success\' in resp1.text', /assert 'success' in resp1\.text/.test(pc), pc);
    check("Python：header → resp1.headers.get('Content-Type') == 'application/json'", /resp1\.headers\.get\('Content-Type'\) == 'application\/json'/.test(pc), pc);
    check('Python：time → elapsed * 1000 < 2000', /resp1\.elapsed\.total_seconds\(\) \* 1000 < 2000/.test(pc), pc);
    check('Python：生成器没有报 warning', pyFlow.warnings.length === 0, pyFlow.warnings);

    /* ---- 字符串期望值：加引号这一步由生成器做（在这里预加工会变成 ""ok""） ---- */
    const strList = [{ kind: 'json', path: '$.msg', expect: 'ok', reason: 'r', confidence: 'mid' }];
    const strJava = flowOf('java', strList).code;
    const strPy = flowOf('python', strList).code;
    check('Java：字符串期望值由生成器加引号（ok → "ok"）', /equalTo\("ok"\)/.test(strJava) && !/""ok""/.test(strJava), strJava);
    check("Python：字符串期望值由生成器加引号（ok → 'ok'）", /== 'ok'/.test(strPy) && !/''ok''/.test(strPy), strPy);
    check('候选的 expect 里不带引号（加引号只有生成器一处负责）', prompts.parseAssertionReply(replyJson(strList)).candidates[0].expect === 'ok', prompts.parseAssertionReply(replyJson(strList)).candidates[0]);
  }

  /* ============================================================
   * 14. 接线：preload / mockApi / 注册表 / 通道总数
   * ============================================================ */
  console.log('\n== 14. 接线（少了这条，界面点了就是白屏） ==');
  {
    check('注册了 ai:suggestAssertions', typeof handlers['ai:suggestAssertions'] === 'function', Object.keys(handlers));
    check('原有的四个通道都还在', ['ai:config', 'ai:save', 'ai:test', 'ai:explain'].every((c) => typeof handlers[c] === 'function'), Object.keys(handlers));

    const preload = read('electron/preload.js');
    check('preload 暴露 aiSuggestAssertions，通道名逐字一致', /aiSuggestAssertions:\s*\(payload\)\s*=>\s*invoke\('ai:suggestAssertions',\s*payload\)/.test(preload), 'preload drift');
    check('preload 注释里写明「只读记录、只回候选」', /只读记录、只回候选/.test(preload), 'preload comment');
    check('preload 注释里写明不写库', /不勾选时记录一个字节都不变/.test(preload), 'preload comment 2');

    const mock = read('src/mockApi.ts');
    const mockBlock = mock.slice(mock.indexOf('aiSuggestAssertions'), mock.indexOf('/* ---- Allure 报告（mock）---- */'));
    check('mockApi 有 aiSuggestAssertions 桩', /aiSuggestAssertions:\s*async\s*\(/.test(mock), 'mock missing');
    check('mock 注释写明这是 mock / 人写死的示例', /mock/i.test(mockBlock) && /写死/.test(mockBlock), 'mock comment');
    check('mock 先用 canCall 判（跟 aiConfig 桩同一套状态）', /snap\.canCall/.test(mockBlock) && /snap\.state\.text/.test(mockBlock), 'mock canCall');
    check('mock 的 not-configured 分支 candidates 是空数组（和真机同形）',
      /code: 'not-configured'/.test(mockBlock) && /candidates: \[\]/.test(mockBlock), mockBlock.slice(0, 120));
    check('mock 给 3 条候选（预览里能看出三种置信度的长相）', (mockBlock.match(/kind: '/g) || []).length === 3, mockBlock);
    check('mock 的三条覆盖 json / status / time', /kind: 'json'/.test(mockBlock) && /kind: 'status'/.test(mockBlock) && /kind: 'time'/.test(mockBlock), 'kinds');
    check('mock 三档 confidence 都有（high / mid / low）', /confidence: 'high'/.test(mockBlock) && /confidence: 'mid'/.test(mockBlock) && /confidence: 'low'/.test(mockBlock), 'confidence');

    const src = read('electron/ipc/ipc-ai.js');
    check('ipc-ai 注册了 ai:suggestAssertions', /handle\('ai:suggestAssertions'/.test(src));
    const body = src.slice(src.indexOf("handle('ai:suggestAssertions'"));
    check('通道里第一件事是 assertUnlocked', body.indexOf('assertUnlocked()') >= 0
      && body.indexOf('assertUnlocked()') < body.indexOf('canCall('), 'unlock guard missing');
    check('外发仍走 forRecord（不自己写脱敏）', /forRecord\(/.test(src));
    check('审计键是 aiAssertLog，上限 20', /LOG_KEY_ASSERT = 'aiAssertLog'/.test(src) && /LOG_MAX_ASSERT = 20/.test(src));
    check('通道里没有 save / upsert 之类的写库调用', !/\bstore\.save\(|\bstore\.remove\(|upsert/.test(body), 'write call in handler');

    const suites = read('scripts/lib/suites.cjs');
    check('本套件登记进 suites.cjs', /'test-ai-assert\.cjs'/.test(suites), 'not registered');

    const ipcUnique = read('scripts/test-ipc-unique.cjs');
    /* 141 是**本阶段那条线**（140 + ai:suggestAssertions）的下限。后面的阶段（v0.87.0 的
     * ai:clusterNotes 起）还会继续加通道，这里只钉「被抬到了 141 以上」，
     * 不钉死具体数字 —— 同 test-ai-explain.cjs 对 139 的写法，免得每个新阶段都得回来改这一行。 */
    check('通道总数被抬到 141 以上（141 = 原 140 + ai:suggestAssertions）', /const EXPECTED_CHANNELS = 1(?:4[1-9]|[5-9]\d);/.test(ipcUnique), 'channel count');
  }
}

/* ---------- 汇总 ---------- */
main()
  .then(() => {
    global.fetch = realFetch;
    console.log('');
    if (failed.length) {
      console.log('失败项：');
      failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
      console.log('');
    }
    console.log(results.length - failed.length + '/' + results.length + ' passed');
    process.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    global.fetch = realFetch;
    console.error(e);
    process.exit(1);
  });
