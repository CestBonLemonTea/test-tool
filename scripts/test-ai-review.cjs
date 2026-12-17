/**
 * test-ai-review.cjs —— 第一批只读 AI：意图审查 / 输出解释 / JMX 审查（三条通道 + 纯函数）
 *
 * 这一批的核心硬条件：
 *   1. 外发字节里搜不到原值（主机名 / 密码 / 手机号 / 本地路径）；
 *   2. 没配 / 关着 → not-configured 且一次 fetch 都不发；
 *   3. 空输入各有各的 code：no-code / no-steps / no-xml / no-output（不许都退化成一句「出错」）；
 *   4. 错误分层：超时 / HTTP NNN / 回的不是 JSON 数组 → 各自 code + 文案；
 *   5. 审计只落元信息（模型 / 耗时 / 命中 / 条数），不落 prompt 与回复正文，最多 20 条；
 *   6. 解析器 parseReviewIssuesReply 永不抛、行号越界丢掉、超过 5 条截掉、认不出返回 jsonOk:false；
 *   7. 只读：三条通道里不出现 saveRecord / records: 之类的写库调用，preload / mockApi / ipc 唯一计数对得上。
 *
 * 跑法：node scripts/test-ai-review.cjs
 * 不起 Electron、不联网：security / store / fetch 全换成假的（同 test-ai-explain.cjs）。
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
const records = new Map();
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v),
  get: (id) => (records.has(id) ? JSON.parse(JSON.stringify(records.get(id))) : null)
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

const GOOD_SECTIONS = [
  '## 可能原因',
  '- 可能是断言里预期值写成了字符串，实际是数字',
  '- 可能是这条记录的环境地址指向已下线服务',
  '## 下一步查什么',
  '- 先用同一个请求重跑一次，看状态码和响应体',
  '## 我不确定的地方',
  '- 偶发还是必现判断不了（模型独有标记-ALPHA）'
].join('\n');

const reviewOk = (items) => async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(items) } }] })
});
const okText = (content) => async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ choices: [{ message: { content } }] })
});
const httpFail = (status, body) => async () => ({ ok: false, status, text: async () => String(body || '') });
const textFail = (text) => async () => ({ ok: true, status: 200, text: async () => text });

let calls = [];
let responder = reviewOk([]);
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  return responder(url, opts);
};
function exchange(fn) {
  calls = [];
  responder = fn || reviewOk([]);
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

const SECRET_HOST = 't-boss.chehaiyang.com';
const SECRET_PWD = 'p@ss1234';
const SECRET_PHONE = '13812345678';
const SECRET_DIR = 'D:\\AI_Workspace\\客户A项目\\allure\\report';
const SECRET_CODE = [
  'class T {',
  '  void run() {',
  '    // https://' + SECRET_HOST + '/api/v1/order',
  '    // ' + SECRET_PWD + ' / ' + SECRET_PHONE,
  '    // ' + SECRET_DIR,
  '    click(loginBtn);',
  '  }',
  '}'
].join('\n');
const SECRET_XML = [
  '<jmeterTestPlan>',
  '  <hashTree>',
  '    <httpsamplerProxy testname="https://' + SECRET_HOST + '/x">',
  '      <stringProp name="password">' + SECRET_PWD + '</stringProp>',
  '      <stringProp name="path">' + SECRET_DIR + '</stringProp>',
  '    </httpsamplerProxy>',
  '  </hashTree>',
  '</jmeterTestPlan>'
].join('\n');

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

async function main() {
  /* ============================================================
   * 1. 提示词模板（纯函数）
   * ============================================================ */
  console.log('\n== 1. 三个提示词模板 ==');
  {
    const m = prompts.buildIntentReviewMessages({
      lang: 'Java',
      steps: ['点登录', '填密码'],
      code: 'class A{}',
      pageName: '登录页'
    });
    check('意图审查：恰好两条消息', Array.isArray(m) && m.length === 2, m && m.length);
    check('意图审查：第一条 system 第二条 user', m[0].role === 'system' && m[1].role === 'user');
    check('意图审查：system 要求只输出 JSON 数组', /JSON 数组/.test(m[0].content) && /"line"/.test(m[0].content));
    check('意图审查：system 明令最多 5 条', /最多 5 条/.test(m[0].content));
    check('意图审查：user 带语言 / 页面名 / 步骤 / 代码', /Java/.test(m[1].content) && /登录页/.test(m[1].content) && /点登录/.test(m[1].content) && /class A\{\}/.test(m[1].content));
    const empty = prompts.buildIntentReviewMessages({});
    check('意图审查：缺字段不抛并给占位', typeof empty[1].content === 'string' && /（未提供）/.test(empty[1].content));
    check('意图审查：null / 无参不抛', typeof prompts.buildIntentReviewMessages(null)[0].content === 'string' && typeof prompts.buildIntentReviewMessages()[0].content === 'string');

    const big = prompts.buildIntentReviewMessages({ lang: 'Java', steps: ['s'], code: 'x'.repeat(30000), pageName: 'P' });
    check('意图审查：超长代码被截断', big[1].content.length < 30000 + 2000, big[1].content.length);

    const j = prompts.buildJmxReviewMessages({ fileName: 'a.jmx', xml: '<jmeterTestPlan/>' });
    check('JMX：system 说要看 XML 里的行号', /行号/.test(j[0].content) && /jmeter|JMeter|XML/.test(j[0].content));
    check('JMX：user 带文件名与 xml', /a\.jmx/.test(j[1].content) && /<jmeterTestPlan\/>/.test(j[1].content));
    const jEmpty = prompts.buildJmxReviewMessages(null);
    check('JMX：null 入参不抛', typeof jEmpty[1].content === 'string');

    const o = prompts.buildOutputExplainMessages({ lang: 'Python', runFile: 'main.py', exitCode: 1, ms: 120, output: 'Traceback' });
    check('输出解释：user 带文件 / 退出码 / 耗时 / 输出', /main\.py/.test(o[1].content) && /退出码：1/.test(o[1].content) && /120ms/.test(o[1].content) && /Traceback/.test(o[1].content));
    check('输出解释：system 复用三段标题', /可能原因/.test(o[0].content) && /下一步查什么/.test(o[0].content) && /我不确定的地方/.test(o[0].content));
    check('输出解释：超长输出被截断（8000 上限）', prompts.buildOutputExplainMessages({ output: 'y'.repeat(20000) })[1].content.length < 20000);
  }

  /* ============================================================
   * 2. 解析器 parseReviewIssuesReply（永不抛）
   * ============================================================ */
  console.log('\n== 2. parseReviewIssuesReply 边界 ==');
  {
    const fenced = String.fromCharCode(96).repeat(3) + 'json\n[{"line":3,"problem":"p","fix":"f"}]\n' + String.fromCharCode(96).repeat(3);
    const r1 = prompts.parseReviewIssuesReply(fenced, 10);
    check('```json 围栏能剥掉并解析', r1.jsonOk === true && r1.issues.length === 1 && r1.issues[0].line === 3, r1);

    const r2 = prompts.parseReviewIssuesReply('[]', 10);
    check('空数组是合法结果（ok 且无条目）', r2.jsonOk === true && r2.issues.length === 0);

    const r3 = prompts.parseReviewIssuesReply('hello', 10);
    check('散文回复：jsonOk=false 且不抛', r3.jsonOk === false && r3.issues.length === 0, r3);

    const tooFar = prompts.parseReviewIssuesReply(JSON.stringify([{ line: 99, problem: 'a', fix: 'b' }]), 10);
    check('行号越界被丢掉并给 warning', tooFar.jsonOk === true && tooFar.issues.length === 0 && tooFar.warnings.length > 0, tooFar);

    const six = prompts.parseReviewIssuesReply(
      JSON.stringify([1, 2, 3, 4, 5, 6].map((i) => ({ line: i, problem: 'p' + i, fix: 'f' + i }))),
      10
    );
    check('超过 5 条截成 5 条并给 warning', six.issues.length === 5 && six.warnings.some((w) => /超过 5 条/.test(w)), six);

    const zeroLine = prompts.parseReviewIssuesReply(JSON.stringify([{ line: 0, problem: 'x', fix: 'y' }]), 10);
    check('line=0（位置未知）是合法条目', zeroLine.jsonOk === true && zeroLine.issues.length === 1 && zeroLine.issues[0].line === 0, zeroLine);

    let threw = false;
    for (const v of [undefined, null, 42, '', '{bad json', '[]', '   ']) {
      try {
        prompts.parseReviewIssuesReply(v, 5);
      } catch (e) {
        threw = true;
      }
    }
    check('任何脏输入都不抛', threw === false);
  }

  /* ============================================================
   * 3. 未配置 / 空输入
   * ============================================================ */
  console.log('\n== 3. 没配 & 空输入 ==');
  {
    exchange();
    const r0 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['点登录'] });
    check('没配：reviewIntent 返回 not-configured 且不联网', r0.ok === false && r0.code === 'not-configured' && calls.length === 0, r0);
    const r1 = await handlers['ai:explainOutput'](null, { output: 'oops' });
    check('没配：explainOutput 返回 not-configured 且不联网', r1.ok === false && r1.code === 'not-configured' && calls.length === 0, r1);
    const r2 = await handlers['ai:reviewJmx'](null, { xml: '<x/>' });
    check('没配：reviewJmx 返回 not-configured 且不联网', r2.ok === false && r2.code === 'not-configured' && calls.length === 0, r2);
  }

  await configureCallable();

  {
    exchange();
    const r = await handlers['ai:reviewIntent'](null, { code: '', steps: ['点登录'] });
    check('reviewIntent 缺 code → no-code', r.ok === false && r.code === 'no-code' && calls.length === 0, r);
    const r2 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: [] });
    check('reviewIntent 缺 steps → no-steps', r2.ok === false && r2.code === 'no-steps' && calls.length === 0, r2);
    const r3 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['   '] });
    check('reviewIntent 空白 steps → no-steps', r3.ok === false && r3.code === 'no-steps', r3);
    const r4 = await handlers['ai:explainOutput'](null, { output: '' });
    check('explainOutput 空输出 → no-output', r4.ok === false && r4.code === 'no-output' && calls.length === 0, r4);
    const r5 = await handlers['ai:reviewJmx'](null, { xml: '' });
    check('reviewJmx 空 xml → no-xml', r5.ok === false && r5.code === 'no-xml' && calls.length === 0, r5);
    check('空输入分支一次 fetch 都没发', calls.length === 0, calls.length);
  }

  /* ============================================================
   * 4. 成功路径 + 脱敏：外发字节里搜不到原值
   * ============================================================ */
  console.log('\n== 4. 成功路径 + 脱敏 ==');
  {
    exchange(reviewOk([{ line: 6, problem: '这步没点登录', fix: '在 run 里加上 click(loginBtn)' }]));
    const r = await handlers['ai:reviewIntent'](null, {
      code: SECRET_CODE,
      steps: ['打开 ' + SECRET_HOST + ' 登录，账号 ' + SECRET_PHONE],
      lang: 'java',
      pageName: '登录-' + SECRET_DIR
    });
    check('reviewIntent ok:true 且带回 1 条 issues', r.ok === true && r.issues.length === 1 && r.issues[0].line === 6, r);
    check('reviewIntent meta 带 model / ms / hits / warnings', !!r.meta && r.meta.model === 'deepseek-chat' && typeof r.meta.ms === 'number' && Array.isArray(r.meta.warnings), r.meta);
    const sent = calls.length ? promptTextOf(calls[0]) : '';
    check('reviewIntent 真的发了一次请求', calls.length === 1, calls.length);
    for (const [label, val] of [['主机名', SECRET_HOST], ['密码', SECRET_PWD], ['手机号', SECRET_PHONE], ['本地路径', SECRET_DIR]]) {
      check('外发 prompt 里搜不到原' + label, sent.indexOf(val) < 0, label);
    }
    check('reviewIntent 脱敏命中记进 meta.hits', typeof r.meta.hits === 'string' && r.meta.hits.length > 0, r.meta.hits);
    const log = meta.get('aiIntentLog', []);
    check('aiIntentLog 落了一条且只有元信息', Array.isArray(log) && log.length === 1 && !('prompt' in log[0]) && !('reply' in log[0]), log);
    check('aiIntentLog 不含 prompt 正文里的原值', JSON.stringify(log).indexOf(SECRET_HOST) < 0 && JSON.stringify(log).indexOf(SECRET_PWD) < 0 && JSON.stringify(log).indexOf(SECRET_PHONE) < 0);
  }

  {
    exchange(okText(GOOD_SECTIONS));
    const r = await handlers['ai:explainOutput'](null, {
      output: 'ERROR https://' + SECRET_HOST + ' password=' + SECRET_PWD + ' ' + SECRET_PHONE + ' at ' + SECRET_DIR,
      runFile: 'Main.java',
      lang: 'java',
      exitCode: 1,
      ms: 340
    });
    check('explainOutput ok:true 且三段都有货', r.ok === true && r.sections.causes.length > 0 && r.sections.next.length > 0 && r.sections.unsure.length > 0, r);
    const sent = calls.length ? promptTextOf(calls[0]) : '';
    check('explainOutput 真的发了一次请求', calls.length === 1, calls.length);
    for (const [label, val] of [['主机名', SECRET_HOST], ['密码', SECRET_PWD], ['手机号', SECRET_PHONE], ['本地路径', SECRET_DIR]]) {
      check('explainOutput 外发 prompt 里搜不到原' + label, sent.indexOf(val) < 0, label);
    }
    const log = meta.get('aiOutputLog', []);
    check('aiOutputLog 只有元信息（不落正文）', Array.isArray(log) && log.length === 1 && !('prompt' in log[0]) && JSON.stringify(log).indexOf('模型独有标记-ALPHA') < 0, log);
  }

  {
    exchange(reviewOk([{ line: 3, problem: '线程组没设置并发', fix: '加上 num_threads' }]));
    const r = await handlers['ai:reviewJmx'](null, { xml: SECRET_XML, fileName: 'flow-' + SECRET_HOST + '.jmx' });
    check('reviewJmx ok:true 且带回 1 条 issues', r.ok === true && r.issues.length === 1 && r.issues[0].line === 3, r);
    const sent = calls.length ? promptTextOf(calls[0]) : '';
    check('reviewJmx 真的发了一次请求', calls.length === 1, calls.length);
    for (const [label, val] of [['主机名', SECRET_HOST], ['密码', SECRET_PWD], ['本地路径', SECRET_DIR]]) {
      check('reviewJmx 外发 prompt 里搜不到原' + label, sent.indexOf(val) < 0, label);
    }
    check('reviewJmx 文件名也过脱敏', sent.indexOf('flow-' + SECRET_HOST) < 0, 'file name leaked');
    const log = meta.get('aiJmxLog', []);
    check('aiJmxLog 只有元信息', Array.isArray(log) && log.length === 1 && !('prompt' in log[0]), log);
  }

  /* ============================================================
   * 4b. 脱敏补丁的三种「漏网形状」逐条钉死
   *     背景：docs/脱敏收敛建议.md 写明 shared/redact.js 归后续批次重构，
   *     本批只在三条审查通道的发送前检查里补兜底（maskForPaste），不动脱敏库本体。
   * ============================================================ */
  console.log('\n== 4b. 三种漏网形状逐条钉死 ==');
  {
    /* 形状 1：XML 敏感标签（<stringProp name="password">…</stringProp>） */
    exchange(reviewOk([{ line: 3, problem: 'p', fix: 'f' }]));
    const xmlPwd = [
      '<jmeterTestPlan>',
      '  <hashTree>',
      '    <stringProp name="password">p@ss1234</stringProp>',
      '    <stringProp name="token">tok-XYZ-001</stringProp>',
      '    <stringProp name="username">admin-user</stringProp>',
      '  </hashTree>',
      '</jmeterTestPlan>'
    ].join('\n');
    const rx = await handlers['ai:reviewJmx'](null, { xml: xmlPwd, fileName: 'a.jmx' });
    const sentRx = calls.length ? promptTextOf(calls[0]) : '';
    check('XML 敏感标签：密码没外发', sentRx.indexOf('p@ss1234') < 0, sentRx.slice(0, 200));
    check('XML 敏感标签：token 没外发', sentRx.indexOf('tok-XYZ-001') < 0);
    check('XML 敏感标签：非敏感 name 保留（username 不算敏感）', sentRx.indexOf('admin-user') >= 0);
    check('XML 敏感标签：打码后有 *** 痕迹且 reviewJmx 仍 ok', rx.ok === true && sentRx.indexOf('***') >= 0);

    /* 形状 2：不带协议头的裸域名 / 裸 IPv4（在步骤描述、文件名里） */
    exchange(reviewOk([{ line: 1, problem: 'p', fix: 'f' }]));
    const ri = await handlers['ai:reviewIntent'](null, {
      code: 'class A{}',
      steps: ['打开 t-boss.chehaiyang.com 登录', '访问 10.2.3.4:8080 下单'],
      lang: 'java',
      pageName: '登录页'
    });
    const sentRi = calls.length ? promptTextOf(calls[0]) : '';
    check('裸域名：主机名没外发', sentRi.indexOf('t-boss.chehaiyang.com') < 0);
    check('裸域名：裸 IPv4 没外发', sentRi.indexOf('10.2.3.4') < 0);
    check('裸域名：reviewIntent 仍 ok', ri.ok === true);

    /* 形状 3：带 @ 的短凭证串（不是标准邮箱形状） */
    exchange(okText(GOOD_SECTIONS));
    const ro = await handlers['ai:explainOutput'](null, { output: 'login failed: p@ss1234 user@x1', runFile: 'Main.java', lang: 'java' });
    const sentRo = calls.length ? promptTextOf(calls[0]) : '';
    check('带 @ 短凭证：p@ss1234 没外发', sentRo.indexOf('p@ss1234') < 0, sentRo.indexOf('p@ss1234'));
    check('带 @ 短凭证：explainOutput 仍 ok', ro.ok === true);

    /* 补丁只在审查通道——shared/redact.js 本体没被动，136 项断言仍应原样通过 */
    const redactHasPatch = (() => {
      try {
        const rd = require(path.join(ROOT, 'shared', 'redact.js'));
        const out = typeof rd.maskText === 'function' ? String(rd.maskText('打开 t-boss.chehaiyang.com')) : '';
        return out.indexOf('t-boss.chehaiyang.com') < 0 && out.indexOf('***') >= 0;
      } catch (e) {
        return false;
      }
    })();
    check('补丁收在审查通道里，shared/redact.js 本体保持原样（裸域名仍不被它识别）', redactHasPatch === false);
  }

  /* ============================================================
   * 5. 错误分层：不许都退化成「出错了」
   * ============================================================ */
  console.log('\n== 5. 错误分层 ==');
  {
    exchange(httpFail(500, 'server down'));
    const e1 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['点登录'] });
    check('HTTP 500 → code=http-500 且 ok=false', e1.ok === false && e1.code === 'http-500', e1);
    check('HTTP 失败时 issues 为空数组', Array.isArray(e1.issues) && e1.issues.length === 0);
    check('HTTP 失败也带 meta', !!e1.meta && typeof e1.meta.ms === 'number');

    exchange(okText('这不是 JSON 数组，是散文'));
    const e2 = await handlers['ai:reviewJmx'](null, { xml: '<jmeterTestPlan/>' });
    check('回的不是 JSON 数组 → reviewJmx code=parse-failed', e2.ok === false && e2.code === 'parse-failed', e2);

    exchange(okText('完全不是三段格式的回复'));
    const e3 = await handlers['ai:explainOutput'](null, { output: 'Traceback' });
    check('三段格式不对 → explainOutput code=parse-failed 且原文兜在 sections 里', e3.ok === false && e3.code === 'parse-failed' && e3.sections.unsure.length > 0, e3);

    exchange(textFail('<html>bad gateway</html>'));
    const e4 = await handlers['ai:explainOutput'](null, { output: 'boom' });
    check('响应不是 JSON → code=bad-response 之类（非 ok）', e4.ok === false && !!e4.code && e4.code !== 'ok', e4);

    exchange(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    const e5 = await handlers['ai:reviewJmx'](null, { xml: '<jmeterTestPlan/>' });
    check('超时 / 中断 → code=timeout 且 ok=false', e5.ok === false && e5.code === 'timeout', e5);

    /* 响应头到了、正文读到一半出事：不许再被 catch 成空串误报「不是 JSON」 */
    exchange(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
    }));
    const rto1 = await handlers['ai:explainOutput'](null, { output: 'boom' });
    check(
      'postChat 正文读到一半超时 → code=timeout（不误报不是 JSON）',
      rto1.ok === false && rto1.code === 'timeout' && /超时/.test(rto1.message) && !/不是 JSON/.test(rto1.message),
      rto1
    );
    const rto2 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['点登录'] });
    check('reviewIntent 正文读到一半超时 → code=timeout', rto2.ok === false && rto2.code === 'timeout' && /超时/.test(rto2.message), rto2);

    exchange(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('socket hang up');
      }
    }));
    const rbrk1 = await handlers['ai:reviewJmx'](null, { xml: '<jmeterTestPlan/>' });
    check(
      'postChat 正文读到一半断线 → code=network 且说清卡在读响应',
      rbrk1.ok === false && rbrk1.code === 'network' && /读到一半/.test(rbrk1.message),
      rbrk1
    );

    exchange(async () => ({ ok: true, status: 200, text: async () => '' }));
    const rempty1 = await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['点登录'] });
    check(
      'HTTP 200 空响应 → bad-response 且明说「空响应」，不怪地址',
      rempty1.ok === false && rempty1.code === 'bad-response' && /空响应/.test(rempty1.message) && /不是地址或密钥的问题/.test(rempty1.message),
      rempty1
    );
    check('空响应的审计也记下来', (meta.get('aiIntentLog', []) || []).some((x) => x && x.code === 'bad-response'), meta.get('aiIntentLog', []).slice(-2));
  }

  /* ============================================================
   * 6. 审计上限 20 条（三条通道各自）
   * ============================================================ */
  console.log('\n== 6. 审计上限 ==');
  {
    exchange(reviewOk([]));
    for (let i = 0; i < 25; i += 1) {
      await handlers['ai:reviewIntent'](null, { code: 'class A{}', steps: ['点登录'] });
    }
    check('aiIntentLog 最多 20 条', meta.get('aiIntentLog', []).length === 20, meta.get('aiIntentLog', []).length);

    exchange(okText(GOOD_SECTIONS));
    for (let i = 0; i < 23; i += 1) {
      await handlers['ai:explainOutput'](null, { output: 'oops' });
    }
    check('aiOutputLog 最多 20 条', meta.get('aiOutputLog', []).length === 20, meta.get('aiOutputLog', []).length);

    exchange(reviewOk([]));
    for (let i = 0; i < 24; i += 1) {
      await handlers['ai:reviewJmx'](null, { xml: '<jmeterTestPlan/>' });
    }
    check('aiJmxLog 最多 20 条', meta.get('aiJmxLog', []).length === 20, meta.get('aiJmxLog', []).length);
    check('审计里没有 prompt / reply 正文键', ['aiIntentLog', 'aiOutputLog', 'aiJmxLog'].every((k) => JSON.stringify(meta.get(k, [])).indexOf('"prompt"') < 0 && JSON.stringify(meta.get(k, [])).indexOf('"reply"') < 0));
  }

  /* ============================================================
   * 7. 接线与唯一性
   * ============================================================ */
  console.log('\n== 7. 接线与唯一性 ==');
  {
    const preload = read('electron/preload.js');
    check('preload 暴露 aiReviewIntent', /aiReviewIntent:\s*\(payload\)\s*=>\s*invoke\('ai:reviewIntent'/.test(preload));
    check('preload 暴露 aiExplainOutput', /aiExplainOutput:\s*\(payload\)\s*=>\s*invoke\('ai:explainOutput'/.test(preload));
    check('preload 暴露 aiReviewJmx', /aiReviewJmx:\s*\(payload\)\s*=>\s*invoke\('ai:reviewJmx'/.test(preload));
    const mock = read('src/mockApi.ts');
    check('mockApi 有 aiReviewIntent 桩', /aiReviewIntent:\s*async/.test(mock));
    check('mockApi 有 aiExplainOutput 桩', /aiExplainOutput:\s*async/.test(mock));
    check('mockApi 有 aiReviewJmx 桩', /aiReviewJmx:\s*async/.test(mock));
    check('三条通道都注册到 handlers', typeof handlers['ai:reviewIntent'] === 'function' && typeof handlers['ai:explainOutput'] === 'function' && typeof handlers['ai:reviewJmx'] === 'function');

    const ipcSrc = read('electron/ipc/ipc-ai.js');
    check('ipc-ai 里没有 saveRecord / records: 写库调用', !/saveRecord|\brecords:/.test(ipcSrc));
    const unique = read('scripts/test-ipc-unique.cjs');
    check('test-ipc-unique 的 EXPECTED_CHANNELS 已抬到 147 以上', /const EXPECTED_CHANNELS = 1(?:4[7-9]|[5-9]\d);/.test(unique));
    const suites = read('scripts/lib/suites.cjs');
    check('本套件登记进 suites.cjs', /'test-ai-review\.cjs'/.test(suites), 'not registered');
    check('UI 套件也登记进 suites.cjs', /'test-ai-review-ui\.cjs'/.test(suites), 'not registered');

    check('aiConfig 的 canCall 对空配置返回 false', aiCfg.canCall({}) === false);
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
