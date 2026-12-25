'use strict';
/**
 * test-ai-v2.cjs —— 第二批只读 AI：测试配置检查 / 流程模板草稿（v1.6.0）
 *
 * 守四块：
 *   1. shared/aiPrompts.js 的两个新提示词模板 + 两个解析器（永不抛、只留清单内的动作、合计不超过 5 条）；
 *   2. 两条通道 ai:reviewConfig / ai:draftFlow：没配 / 关着 / 空输入各有各的 code，且一次 fetch 都不发；
 *   3. 外发前脱敏：主机名 / 密码 / 手机号 / 本地路径 / 手机号在请求体里搜不到原值；审计只落元信息；
 *   4. 只读：通道里不出现 saveRecord / records:（草稿只回给界面，不自动保存），preload / mockApi 都接上了。
 *
 * 跑法：node scripts/test-ai-v2.cjs
 * 不起 Electron、不联网：security / store / fetch 全换成假的（同 test-ai-review.cjs）。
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
const uiActions = require(path.join(ROOT, 'shared', 'uiActions.js'));
const apiActions = require(path.join(ROOT, 'shared', 'apiActions.js'));

/* ============================================================
 * 0. 三只桩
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
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v)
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

let calls = [];
let responder = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ choices: [{ message: { content: '{}' } }] })
});
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  return responder(url, opts);
};
function exchange(fn) {
  calls = [];
  responder =
    fn ||
    (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{}' } }] }) }));
}
function bodyTextOf(call) {
  try {
    return String(call.opts.body || '');
  } catch (e) {
    return '';
  }
}

const SECRET_HOST = 't-boss.chehaiyang.com';
const SECRET_PWD = 'p@ss1234';
const SECRET_PHONE = '13812345678';
const SECRET_DIR = 'D:\\AI_Workspace\\客户A项目\\allure\\report';
const SECRET_YAML = [
  'baseUrl: https://' + SECRET_HOST + '/api/v1',
  'password: ' + SECRET_PWD,
  'phone: ' + SECRET_PHONE,
  'reportDir: ' + SECRET_DIR
].join('\n');
const SECRET_XML = '<suite name="s" parallel="tests" thread-count="4"><test name="https://' + SECRET_HOST + '/x"/></suite>';
const SECRET_DESC = '打开 https://' + SECRET_HOST + ' 用 ' + SECRET_PHONE + ' 登录，密码 ' + SECRET_PWD + '，报告放 ' + SECRET_DIR;

async function configureCallable(extra) {
  return handlers['ai:save'](
    null,
    Object.assign(
      {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-test-KEY-DO-NOT-LEAK-0001'
      },
      extra || {}
    )
  );
}

(async () => {
  /* ============================================================
   * 1. 提示词模板
   * ============================================================ */
  console.log('\n== 1. 配置检查 / 流程草稿的提示词模板 ==');
  {
    const m = prompts.buildConfigReviewMessages({ fileName: 'config.yaml', yaml: SECRET_YAML, testng: SECRET_XML });
    check('配置检查：恰好两条消息', Array.isArray(m) && m.length === 2, m && m.length);
    check('配置检查：第一条 system 第二条 user', m[0].role === 'system' && m[1].role === 'user');
    check('配置检查：system 要求 JSON 对象（yaml/testng 两个数组）', /"yaml"/.test(m[0].content) && /"testng"/.test(m[0].content));
    check('配置检查：system 明令最多 5 条', /最多 5 条/.test(m[0].content));
    check('配置检查：user 带文件名 / yaml / testng', /config\.yaml/.test(m[1].content) && /baseUrl/.test(m[1].content) && /suite/.test(m[1].content));
    check('配置检查：null 无参不抛并给占位', typeof prompts.buildConfigReviewMessages(null)[1].content === 'string' && /（未提供）/.test(prompts.buildConfigReviewMessages(null)[1].content));
    const big = prompts.buildConfigReviewMessages({ yaml: 'a: ' + 'x'.repeat(30000), testng: 'y'.repeat(20000) });
    check('配置检查：超长 yaml / testng 被截断', big[1].content.length < 30000 + 20000 + 3000, big[1].content.length);

    const f = prompts.buildFlowDraftMessages({ description: '打开登录页点登录', kind: 'ui', pageName: '登录页', actions: uiActions.UI_ACTIONS });
    check('流程草稿：恰好两条消息', Array.isArray(f) && f.length === 2, f && f.length);
    check('流程草稿：system 要求 JSON 对象且只能从清单选 actionId', /JSON/.test(f[0].content) && /actionId/.test(f[0].content));
    check('流程草稿：user 带描述 / 页面名 / 动作清单', /登录页/.test(f[1].content) && /点登录/.test(f[1].content) && /goto/.test(f[1].content) && /click/.test(f[1].content));
    const fApi = prompts.buildFlowDraftMessages({ description: '调登录接口', kind: 'api', actions: apiActions.API_ACTIONS });
    check('流程草稿：api 套用了 apiActions 清单', /assert-status/.test(fApi[1].content) && !/actionId/.test(fApi[0].content) === false);
    check('v1.9.0 流程草稿：api 的 system 追加接口快照规则（apiName/method/path/headers/body 直接写在 call 的 params）',
      /apiName/.test(fApi[0].content) && /method/.test(fApi[0].content) && /path/.test(fApi[0].content) && /headers/.test(fApi[0].content) && /body/.test(fApi[0].content)
      && /params/.test(fApi[0].content) && /不要另起/.test(fApi[0].content), fApi[0].content.slice(-400));
    check('v1.9.0 流程草稿：ui 的 system 不追加接口快照规则（老提示词一字不动）',
      !/apiName/.test(f[0].content) && !/method/.test(f[0].content) && f[0].content !== fApi[0].content, f[0].content.slice(-200));
    check('流程草稿：null 无参不抛并给占位', typeof prompts.buildFlowDraftMessages(null)[1].content === 'string');
    const fBig = prompts.buildFlowDraftMessages({ description: 'z'.repeat(5000), kind: 'ui', actions: uiActions.UI_ACTIONS });
    check('流程草稿：超长描述被截断（2000 上限）', fBig[1].content.length < 5000 + 4000, fBig[1].content.length);
  }

  /* ============================================================
   * 2. 解析器
   * ============================================================ */
  console.log('\n== 2. parseConfigReviewReply / parseFlowDraftReply 边界 ==');
  {
    const txt = JSON.stringify({ yaml: [{ line: 2, problem: ' 地址写死了 ', fix: ' 改用变量 ' }], testng: [{ line: 1, problem: ' 并发数不对 ', fix: ' 改小 ' }] });
    const r = prompts.parseConfigReviewReply(txt, { yaml: 5, testng: 5 });
    check('配置检查：对象形式两段都能解析', r.jsonOk === true && r.issues.length === 2 && r.issues[0].part === 'yaml' && r.issues[1].part === 'testng', r);
    check('配置检查：空白被 trim', r.issues[0].problem === '地址写死了' && r.issues[0].fix === '改用变量', r.issues[0]);

    const bare = prompts.parseConfigReviewReply(JSON.stringify([{ line: 1, problem: 'p', fix: 'f' }]), { yaml: 5, testng: 0 });
    check('配置检查：裸数组当 yaml 段', bare.jsonOk === true && bare.issues.length === 1 && bare.issues[0].part === 'yaml', bare);

    const oob = prompts.parseConfigReviewReply(JSON.stringify({ yaml: [{ line: 99, problem: 'p', fix: 'f' }, { line: 0, problem: 'q', fix: 'f' }], testng: [] }), { yaml: 5, testng: 0 });
    check('配置检查：行号越界丢掉、0 当位置未知保留', oob.jsonOk === true && oob.issues.length === 1 && oob.issues[0].line === 0, oob);

    const many = prompts.parseConfigReviewReply(
      JSON.stringify({ yaml: [1, 2, 3, 4].map((i) => ({ line: i, problem: 'p' + i, fix: 'f' })), testng: [5, 6, 7].map((i) => ({ line: 1, problem: 't' + i, fix: 'f' })) }),
      { yaml: 5, testng: 5 }
    );
    check('配置检查：合计最多 5 条', many.issues.length === 5, many.issues.length);

    check('配置检查：不是 JSON → jsonOk:false 不抛', prompts.parseConfigReviewReply('我看了看，没什么问题', { yaml: 5, testng: 0 }).jsonOk === false);
    check('配置检查：null / 空串不抛', typeof prompts.parseConfigReviewReply(null, null).jsonOk === 'boolean' && typeof prompts.parseConfigReviewReply('').issues.length === 'number');

    const d = prompts.parseFlowDraftReply(
      JSON.stringify({
        name: ' 登录流程 ',
        pageName: '登录页',
        note: ' 只是示例 ',
        steps: [
          { actionId: 'goto', action: '打开', params: { url: ' https://example.com ' } },
          { actionId: 'nope-not-exist', action: '瞎编', params: {} },
          { actionId: 'click', action: '点', params: { el: '登录按钮', extraKey: 'should-drop' } }
        ]
      }),
      { kind: 'ui', actions: uiActions.UI_ACTIONS }
    );
    check('流程草稿：合法 JSON 能解析出 draft', d.jsonOk === true && d.draft && Array.isArray(d.draft.steps), d);
    check('流程草稿：未知 actionId 被丢掉', d.draft && d.draft.steps.length === 2 && d.draft.steps.every((s) => s.actionId !== 'nope-not-exist'), d.draft && d.draft.steps);
    check('流程草稿：只留清单里的参数名、值 trim', d.draft && d.draft.steps[0].params.url === 'https://example.com' && !('extraKey' in d.draft.steps[1].params), d.draft && d.draft.steps);
    check('流程草稿：name / note 被 trim，kind 用传进来的', d.draft.name === '登录流程' && d.draft.note === '只是示例' && d.draft.kind === 'ui', d.draft);

    const dApi = prompts.parseFlowDraftReply(
      JSON.stringify({ name: 'x', steps: [{ actionId: 'call', params: { apiId: '登录接口', as: 'resp' } }] }),
      { kind: 'api', actions: apiActions.API_ACTIONS }
    );
    check('流程草稿：api 清单里的 call 能通过', dApi.jsonOk === true && dApi.draft.steps.length === 1 && dApi.draft.steps[0].actionId === 'call', dApi);

    const snapBody = '{\n  "username": "demo",\n  "payload": "a  b"\n}';
    const dSnap = prompts.parseFlowDraftReply(
      JSON.stringify({
        name: '调登录', pageName: '', note: '示例',
        steps: [{
          actionId: 'call',
          params: {
            apiId: '占位', as: 'resp', apiName: ' 登录接口 ', method: 'post', path: ' /api/login ',
            headers: 'Content-Type: application/json\r\n\r\nX-Trace: 1', body: snapBody + '\r\n',
            extraKey: 'drop', apiRecord: { method: 'DELETE' }
          }
        }]
      }),
      { kind: 'api', actions: apiActions.API_ACTIONS }
    );
    const dSnapOk = dSnap.jsonOk === true && dSnap.draft && dSnap.draft.steps && dSnap.draft.steps[0];
    check('v1.9.0 解析：api 草稿 call 的快照字段保留在 params 里（apiName/method/path/headers/body）',
      dSnapOk && dSnap.draft.steps[0].params.apiName === '登录接口' && dSnap.draft.steps[0].params.path === '/api/login'
      && dSnap.draft.steps[0].params.method === 'POST' && typeof dSnap.draft.steps[0].params.headers === 'string' && typeof dSnap.draft.steps[0].params.body === 'string', dSnapOk && dSnap.draft.steps[0].params);
    check('v1.9.0 解析：headers / body 保留多行（换行不被压成空格，换行符统一成 LF）',
      dSnapOk && dSnap.draft.steps[0].params.headers === 'Content-Type: application/json\n\nX-Trace: 1' && dSnap.draft.steps[0].params.body === snapBody, dSnapOk && JSON.stringify(dSnap.draft.steps[0].params));
    check('v1.9.0 解析：快照清单外的键与对象值仍丢掉（未知键不进 params）',
      dSnapOk && !('extraKey' in dSnap.draft.steps[0].params) && !('apiRecord' in dSnap.draft.steps[0].params), dSnapOk && Object.keys(dSnap.draft.steps[0].params));
    const dSnapBig = prompts.parseFlowDraftReply(
      JSON.stringify({ name: 'x', steps: [{ actionId: 'call', params: { path: '/a', method: 'GET', body: 'x'.repeat(9000), headers: 'y'.repeat(9000) } }] }),
      { kind: 'api', actions: apiActions.API_ACTIONS }
    );
    check('v1.9.0 解析：headers / body 超长按 4000 截断', dSnapBig.jsonOk === true && dSnapBig.draft.steps[0].params.body.length === 4000 && dSnapBig.draft.steps[0].params.headers.length === 4000, dSnapBig.draft && dSnapBig.draft.steps[0].params && dSnapBig.draft.steps[0].params.body.length);
    const dUiNoSnap = prompts.parseFlowDraftReply(
      JSON.stringify({ name: 'x', steps: [{ actionId: 'goto', params: { url: '/a', method: 'DELETE' } }] }),
      { kind: 'ui', actions: uiActions.UI_ACTIONS }
    );
    check('v1.9.0 解析：ui 动作（goto）不吃快照字段（method 不在 goto 表单里 → 丢）', dUiNoSnap.jsonOk === true && dUiNoSnap.draft.steps.length === 1 && !('method' in dUiNoSnap.draft.steps[0].params), dUiNoSnap.draft && dUiNoSnap.draft.steps[0].params);

    const bad = prompts.parseFlowDraftReply('这里没有 JSON，只有一段话', { kind: 'ui', actions: uiActions.UI_ACTIONS });
    check('流程草稿：不是 JSON → jsonOk:false draft:null 不抛', bad.jsonOk === false && bad.draft === null, bad);
    check('流程草稿：steps 不是数组 → 不抛且 jsonOk:false', (() => { const r = prompts.parseFlowDraftReply(JSON.stringify({ name: 'x', steps: 'abc' }), { kind: 'ui', actions: uiActions.UI_ACTIONS }); return r.jsonOk === false; })());
    const manySteps = prompts.parseFlowDraftReply(
      JSON.stringify({ name: 'x', steps: Array.from({ length: 50 }, () => ({ actionId: 'goto', params: { url: 'https://x' } })) }),
      { kind: 'ui', actions: uiActions.UI_ACTIONS }
    );
    check('流程草稿：步骤数被截到 30', manySteps.jsonOk === true && manySteps.draft.steps.length === 30, manySteps.draft && manySteps.draft.steps.length);
  }

  /* ============================================================
   * 3. 通道：没配 / 关着 / 空输入
   * ============================================================ */
  console.log('\n== 3. 两条新通道的前置闸 ==');
  {
    delete meta.delete;
    meta.clear();
    exchange();
    const a = await handlers['ai:config']();
    check('初始没配 → ai:config 的 canCall 为 false', aiCfg.canCall(a) === false);
    const r1 = await handlers['ai:reviewConfig'](null, { yaml: SECRET_YAML });
    const d1 = await handlers['ai:draftFlow'](null, { description: SECRET_DESC });
    check('没配时 ai:reviewConfig 回 not-configured', r1.ok === false && r1.code === 'not-configured', r1);
    check('没配时 ai:draftFlow 回 not-configured', d1.ok === false && d1.code === 'not-configured' && d1.draft === null, d1);
    check('没配时一次 fetch 都不发', calls.length === 0, calls.length);

    await configureCallable();
    exchange();
    const r2 = await handlers['ai:reviewConfig'](null, { yaml: '' });
    const r3 = await handlers['ai:reviewConfig'](null, { yaml: '   ' });
    check('空 yaml → no-config', r2.code === 'no-config' && r3.code === 'no-config', [r2.code, r3.code]);
    const d2 = await handlers['ai:draftFlow'](null, { description: '' });
    const d3 = await handlers['ai:draftFlow'](null, {});
    check('空描述 → no-description', d2.code === 'no-description' && d3.code === 'no-description', [d2.code, d3.code]);
    check('空输入时一次 fetch 都不发', calls.length === 0, calls.length);

    await configureCallable({ capabilities: { configReview: { enabled: false }, flowDraft: { enabled: false } } });
    exchange();
    const r5 = await handlers['ai:reviewConfig'](null, { yaml: SECRET_YAML });
    const d5 = await handlers['ai:draftFlow'](null, { description: SECRET_DESC });
    check('关掉 configReview → capability-off', r5.code === 'capability-off', r5);
    check('关掉 flowDraft → capability-off', d5.code === 'capability-off', d5);
    check('关着时一次 fetch 都不发', calls.length === 0, calls.length);
  }

  /* ============================================================
   * 4. 通道：成功路径 / 脱敏 / 审计 / 解析失败
   * ============================================================ */
  console.log('\n== 4. 成功路径 / 脱敏 / 审计 ==');
  {
    await configureCallable({ capabilities: { configReview: { enabled: true }, flowDraft: { enabled: true } } });
    meta.set('aiConfigLog', []);
    meta.set('aiFlowLog', []);
    exchange(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ yaml: [{ line: 2, problem: '地址写死', fix: '改用变量' }], testng: [{ line: 1, problem: '并发不对', fix: '改小' }] }) } }] })
    }));
    const r = await handlers['ai:reviewConfig'](null, { yaml: SECRET_YAML, testng: SECRET_XML, fileName: SECRET_HOST + '-config.yaml' });
    check('ai:reviewConfig 成功回 2 条 issues', r.ok === true && r.issues.length === 2 && r.issues[0].part === 'yaml' && r.issues[1].part === 'testng', r);
    check('ai:reviewConfig 的 meta 带 model / ms / hits', r.meta && typeof r.meta.model === 'string' && typeof r.meta.ms === 'number' && typeof r.meta.hits === 'string', r.meta);
    const body = calls.length ? bodyTextOf(calls[0]) : '';
    const leaksOf = (b) => [
      b.includes(SECRET_HOST) ? 'host' : '',
      b.includes(SECRET_PWD) ? 'pwd' : '',
      b.includes(SECRET_PHONE) ? 'phone' : '',
      b.replace(/\\\\/g, '').includes(SECRET_DIR.replace(/\\/g, '')) ? 'dir' : '',
      b.includes('chehaiyang') ? 'domain-part' : '',
      b.includes('p@ss') ? 'pwd-part' : '',
      b.includes('13812345678') ? 'phone-part' : ''
    ].filter(Boolean);
    check('外发请求体里搜不到主机名 / 密码 / 手机号 / 本地路径', leaksOf(body).length === 0, { leaks: leaksOf(body), sample: body.slice(0, 160) });
    check('外发请求体里仍有 yaml 结构（baseUrl / password 键还在）', body.includes('baseUrl') && body.includes('password'), body.slice(0, 160));
    const audit = meta.get('aiConfigLog') || [];
    check('审计只落元信息（aiConfigLog 有一条）', audit.length === 1 && audit[0].ok === true && audit[0].count === 2 && audit[0].model === 'deepseek-chat', audit);
    check('审计里没有正文（搜不到问题文本 / 原值）', !JSON.stringify(audit).includes('地址写死') && !JSON.stringify(audit).includes(SECRET_HOST), audit);

    exchange(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ name: '登录流程', pageName: '登录页', note: '先登录', steps: [{ actionId: 'goto', params: { url: 'https://example.com' } }, { actionId: 'click', params: { el: '登录' } }] }) } }] })
    }));
    const d = await handlers['ai:draftFlow'](null, { description: SECRET_DESC, kind: 'ui', pageName: '登录页' });
    check('ai:draftFlow 成功回 2 步草稿', d.ok === true && d.draft && d.draft.steps.length === 2 && d.draft.steps[0].actionId === 'goto', d);
    check('ai:draftFlow 的 message 写明只是草稿', /草稿/.test(d.message) && /不会自动保存/.test(d.message), d.message);
    const body2 = calls.length ? bodyTextOf(calls[0]) : '';
    check('流程草稿外发体里搜不到主机名 / 密码 / 手机号 / 本地路径', !body2.includes(SECRET_HOST) && !body2.includes(SECRET_PWD) && !body2.includes(SECRET_PHONE) && !body2.replace(/\\\\/g, '').includes(SECRET_DIR.replace(/\\/g, '')), body2.slice(0, 120));
    const auditFlow = meta.get('aiFlowLog') || [];
    check('流程草稿审计落 aiFlowLog（一条、count=2、kind=ui）', auditFlow.length === 1 && auditFlow[0].count === 2 && auditFlow[0].kind === 'ui' && auditFlow[0].ok === true, auditFlow);
    check('流程草稿审计里没有描述原文', !JSON.stringify(auditFlow).includes(SECRET_HOST), auditFlow);

    exchange(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '模型今天不想输出 JSON' } }] }) }));
    const rf = await handlers['ai:reviewConfig'](null, { yaml: SECRET_YAML });
    const df = await handlers['ai:draftFlow'](null, { description: SECRET_DESC });
    check('模型不按 JSON 回 → parse-failed（配置检查）', rf.ok === false && rf.code === 'parse-failed' && Array.isArray(rf.issues), rf);
    check('模型不按 JSON 回 → parse-failed（流程草稿）', df.ok === false && df.code === 'parse-failed' && df.draft === null, df);

    exchange(async () => ({ ok: false, status: 500, text: async () => 'oops' }));
    const rh = await handlers['ai:reviewConfig'](null, { yaml: SECRET_YAML });
    check('HTTP 500 原样分层（http 错误码）', rh.ok === false && /http/i.test(rh.code), rh);
  }

  /* ============================================================
   * 5. 审计条数上限 & 只读接线
   * ============================================================ */
  console.log('\n== 5. 审计上限 / 只读 / 接线 ==');
  {
    await configureCallable();
    exchange(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ yaml: [], testng: [] }) } }] })
    }));
    for (let i = 0; i < 25; i += 1) await handlers['ai:reviewConfig'](null, { yaml: 'a: 1' });
    check('审计最多留 20 条（配置检查）', (meta.get('aiConfigLog') || []).length === 20, (meta.get('aiConfigLog') || []).length);

    const src = read('electron/ipc/ipc-ai.js');
    check('两条通道都注册了', typeof handlers['ai:reviewConfig'] === 'function' && typeof handlers['ai:draftFlow'] === 'function');
    check('ipc-ai 里没有 saveRecord / records: 写库调用', !/saveRecord|\brecords:/.test(src));
    const preload = read('electron/preload.js');
    check('preload 暴露 aiReviewConfig / aiDraftFlow', /aiReviewConfig:\s*\(payload\)\s*=>\s*invoke\('ai:reviewConfig', payload\)/.test(preload) && /aiDraftFlow:\s*\(payload\)\s*=>\s*invoke\('ai:draftFlow', payload\)/.test(preload));
    const mock = read('src/mockApi.ts');
    check('mockApi 有 aiReviewConfig 桩', /aiReviewConfig:\s*async/.test(mock));
    check('mockApi 有 aiDraftFlow 桩', /aiDraftFlow:\s*async/.test(mock));
    check('CAPABILITIES 含 configReview / flowDraft', aiCfg.CAPABILITY_KEYS.includes('configReview') && aiCfg.CAPABILITY_KEYS.includes('flowDraft'), aiCfg.CAPABILITY_KEYS);
check('通道数已抬到 157（v1.16.0 新增 api:send / bugs:exportFile）', /const EXPECTED_CHANNELS = 157;/.test(read('scripts/test-ipc-unique.cjs')));
  }

  const failedCount = results.filter((r) => !r.ok).length;
  console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failedCount) + ' 通过 / ' + failedCount + ' 失败');
  console.log((results.length - failedCount) + '/' + results.length + ' passed');
  process.exit(failedCount ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
