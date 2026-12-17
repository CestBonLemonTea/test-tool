/**
 * test-ai-explain.cjs —— 阶段 2「失败原因解释」（ai:explain + shared/aiPrompts.js）
 *
 * 规划 §4 阶段 2 的验收硬条件是这一句：**断言 prompt 原文里搜不到任何原始主机名/密码**。
 * 所以这个套件盯六件事（不是六件都能靠读代码看出来）：
 *
 *   1. **外发的字节里查不到原值**：不说「脱敏函数返回对了」，而是把**真实请求体**抓下来，
 *      在 body 字符串里逐个搜原主机名 / 密码 / 手机号 / 路径 —— 这是唯一有意义的判据；
 *   2. **never 的记录一次 fetch 都不发**，返回体里也没有原值（拦了却回显等于没拦）；
 *   3. **没配 / 关着 / 缺地址 / 缺模型 / 缺密钥 → not-configured 且 fetch 计数为 0**，
 *      文案必须复用 describeState 的判断（界面不另写一套）；
 *   4. **错误分层**（规划 §5 第 3 条）：超时 / 网络 / HTTP NNN / 不是 JSON / 没有 content /
 *      解析不出三段，各自有各自的 code 与文案，**不许都退化成一句「出错了」**；
 *   5. **审计只落元信息**：`aiExplainLog` 里没有 prompt 正文、没有模型回复正文、最多 20 条；
 *   6. 解析器（parseExplainReply）**永不抛**，认不出就把原文兜进 unsure 并给标记。
 *
 * 跑法：node scripts/test-ai-explain.cjs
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

/* ============================================================
 * 0. 三个桩：security（真机是 safeStorage）/ store / fetch
 * ============================================================
 * security 用「打补丁」而不是往 require.cache 塞假模块：Node 22 的 require.cache
 * 只认 Module 实例，塞普通对象会被忽略 —— 那种「明明替了却还在用真的」的假绿踩过一次。
 */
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
  // 真机签名是 store.get(id, opts)；这里返回**深拷贝**，谁改了记录本体都能被抓出来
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

/* ---------- fetch spy ---------- */
const GOOD_REPLY = [
  '## 可能原因',
  '- 可能是断言里的预期值写成了字符串，实际拿到的是数字',
  '- 可能是这条记录关联的环境地址指向了已经下线的服务',
  '## 下一步查什么',
  '- 先在接口记录里用同一个请求跑一次，看状态码和响应体',
  '## 我不确定的地方',
  '- 记录里没写失败发生在哪一秒，偶发还是必现判断不了（模型独有标记-ALPHA）'
].join('\n');

/** 正常响应的默认桩 */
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

/* ---------- 夹具：一条到处是敏感值的失败记录 ---------- */
const SECRET_HOST = 't-boss.chehaiyang.com';
const SECRET_PWD = 'p@ss1234';
const SECRET_PHONE = '13812345678';
const SECRET_DIR = 'D:\\AI_Workspace\\客户A项目\\allure\\report';

function sensitiveRecord(extra) {
  return {
    id: 'r_secret_1',
    collection: 'runs',
    title: '下单链路 10 并发 1 分钟',
    data: Object.assign(
      {
        kind: 'api',
        result: 'bad',
        name: '下单链路',
        url: 'https://' + SECRET_HOST + '/api/v1/order',
        password: SECRET_PWD,
        phone: SECRET_PHONE,
        reportDir: SECRET_DIR,
        conclusion: '本地路径 D:\\AI_Workspace\\客户A项目\\src\\Order.java 里断言挂了',
        expected: '200',
        actual: '500',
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
        apiKey: 'sk-test-KEY-DO-NOT-LEAK-0001'
      },
      extra || {}
    )
  );
}

async function main() {
  /* ============================================================
   * 1. 提示词模板（纯函数，不碰任何数据）
   * ============================================================ */
  console.log('\n== 1. buildExplainMessages：三段结构与禁令 ==');
  {
    const msgs = prompts.buildExplainMessages({
      collection: 'runs',
      title: 'T',
      kind: 'api',
      result: 'bad',
      assertion: { expected: '200', actual: '500' },
      data: { a: 1 }
    });
    check('返回恰好两条消息', Array.isArray(msgs) && msgs.length === 2, msgs && msgs.length);
    check('第一条是 system、第二条是 user', msgs[0].role === 'system' && msgs[1].role === 'user', [msgs[0].role, msgs[1].role]);

    const sys = msgs[0].content;
    check('system 里三个段名都写死', /可能原因/.test(sys) && /下一步查什么/.test(sys) && /我不确定的地方/.test(sys));
    check('system 要求每行以 "- " 开头的列表', /"- "/.test(sys));
    check('system 明令禁止结论式判定', /不许下结论式判定/.test(sys) && /就是后端没返回/.test(sys));
    check('system 明令不许复述代码', /不许复述代码/.test(sys));
    check('system 明令不许编造没看到的信息', /不许编造/.test(sys));
    check('system 要求拿不准的写进第三段', /拿不准/.test(sys) && /第三段/.test(sys));
    check('system 说明 *** / host-N 是脱敏痕迹（别猜原文也别当成数据缺失）', /\*\*\*/.test(sys) && /host-1/.test(sys));

    const user = msgs[1].content;
    check('user 带集合 / 标题 / 类型 / 结果', /所属集合：runs/.test(user) && /记录标题：T/.test(user) && /记录类型：api/.test(user) && /执行结果：bad/.test(user));
    check('user 带断言的预期与实际', /预期：200/.test(user) && /实际：500/.test(user));
    check('user 里带记录正文（JSON）', /记录正文/.test(user) && /"a": 1/.test(user));

    const empty = prompts.buildExplainMessages({});
    check('入参缺字段不抛，且给出占位文案', /（未提供）/.test(empty[1].content) && /记录里没有写预期值/.test(empty[1].content));
    check('入参是 null / undefined 也不抛', typeof prompts.buildExplainMessages()[0].content === 'string'
      && typeof prompts.buildExplainMessages(null)[0].content === 'string');

    const big = prompts.buildExplainMessages({ data: { blob: 'x'.repeat(9000) } });
    check('超长正文被截断并注明', /已截断/.test(big[1].content) && big[1].content.length < 9000 + 4000, big[1].content.length);

    check('模板自带的三段名与解析器共用同一份常量', prompts.SECTION_TITLES.causes === '可能原因'
      && prompts.SECTION_TITLES.next === '下一步查什么' && prompts.SECTION_TITLES.unsure === '我不确定的地方');
  }

  /* ============================================================
   * 2. 核心验收：外发的字节里搜不到原值
   * ============================================================ */
  console.log('\n== 2. 外发的字节里搜不到原值（规划验收硬条件） ==');
  {
    await configureCallable();
    records.set('r_secret_1', sensitiveRecord());
    exchange(replyOk());

    const r = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('正常路径返回 ok', r.ok === true, r);
    check('只发了一次请求（不重试）', calls.length === 1, calls.length);

    const call = calls[0] || { url: '', opts: {} };
    const prompt = promptTextOf(call);
    const wholeBody = String(call.opts && call.opts.body);
/*
 * v0.91.4：原来这里是 5 条各自 indexOf 的断言（主机名/密码/手机号/项目名/工作区名），
 * 合并成一条全量扫描 —— 失败时直接报出漏了哪个键，比五次红更清楚，条数也少 4 条。
 */
{
  const leaked = [
    ['主机名', SECRET_HOST],
    ['密码', SECRET_PWD],
    ['手机号', SECRET_PHONE],
    ['项目名', '客户A项目'],
    ['工作区名', 'AI_Workspace']
  ].filter(([, v]) => prompt.indexOf(v) >= 0 || wholeBody.indexOf(v) >= 0);
  check('请求体里一个原值都没有（主机名/密码/手机号/项目名/工作区名）', leaked.length === 0, leaked.map(([k]) => k));
}

    check('路径被折叠而不是整段消失（保留了文件名，模型还看得懂）', prompt.indexOf('Order.java') >= 0, 'no Order.java');
    check('主机名被换成 host-N 化名（不是整条地址删掉）', /host-\d+/.test(prompt), 'no host-N');
    check('密码位置留下 *** 占位', /\*\*\*/.test(prompt), 'no mask token');
    check('meta.hits 是 summarizeHits 那一行中文摘要', /^已脱敏 \d+ 处（/.test(r.meta.hits) || r.meta.hits === '未发现需要脱敏的内容', r.meta.hits);
    check('hits 摘要里点到了主机名/密钥这类命中了什么', /主机名|密钥/.test(r.meta.hits), r.meta.hits);

    const stored = records.get('r_secret_1');
    check('记录本身一个字节都没被改（脱敏走的是副本）', stored && stored.data.password === SECRET_PWD && stored.data.url.indexOf(SECRET_HOST) > 0, 'record mutated');
  }

  /* ============================================================
   * 2b. v1.3.7（审查报告 P1-4）：记录标题也是自由文本，必须一路脱敏
   * ============================================================
   * 原来只有 rec.data 走 forRecord，标题（records.title，记录外层字段）压根不在 data 里
   * —— 于是「客户A-生产-172.16.3.4-登录」这种标题原样进了 prompt。
   */
  console.log('\n== 2b. 标题脱敏（P1-4） ==');
  {
    await configureCallable();
    const SECRET_TITLE = '客户A-生产-172.16.3.4-登录 D:\\AI_Workspace\\客户A项目\\case.jmx';
    records.set('r_title_1', sensitiveRecord({ sharePolicy: 'masked' }));
    records.get('r_title_1'); // 只读一份，下面用 set 覆盖 title
    const recWithTitle = Object.assign(records.get('r_title_1'), { title: SECRET_TITLE });
    records.set('r_title_1', recWithTitle);
    exchange(replyOk());

    const r = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_title_1' });
    check('标题带敏感值也能正常返回', r.ok === true, r.code);
    const promptT = calls.length ? promptTextOf(calls[0]) : '';
    check('prompt 里有标题那一行（不是整行被吃掉）', /记录标题：/.test(promptT), promptT.slice(0, 200));
    /*
     * 判据只钉「真正该消失的东西」：
     *   · 内网 IP（172.16.3.4）→ 打码；
     *   · 工作区前缀（AI_Workspace）→ maskPath 折叠成 `…`。
     * **不**断言「客户A项目 不在 prompt 里」：maskPath 的规则是「保留盘符 + 最后两段」，
     * 标题里 `D:\AI_Workspace\客户A项目\case.jmx` 的父目录正是 客户A项目，按约定必须留。
     * （SECRET_DIR 那条断言能过，是因为它在 conclusion 里排在更深的层级。）
     */
    check('标题里的内网地址没进 prompt（P1-4）', promptT.indexOf('172.16.3.4') < 0, promptT.slice(0, 300));
    check('标题里的工作区前缀被折叠掉了（P1-4）', promptT.indexOf('AI_Workspace') < 0, promptT.slice(0, 300));
    check('标题的脱敏痕迹是 ***（不是整段消失）', /\*\*\*/.test(promptT), 'no mask token in title');
  }

  /* ============================================================
   * 2c. v1.3.7（审查报告 P1-5）：ai:test 的错误回显也要 scrub
   * ============================================================
   * explain / assertion / locator / cluster 四处都走 clip(scrub(text, apiKey))，
   * 就 ai:test 那两处漏了 —— 服务端回显的 API key 会直接显示到界面上。
   */
  console.log('\n== 2c. ai:test 错误回显 scrub（P1-5） ==');
  {
    const API_KEY_T = 'sk-test-KEY-DO-NOT-LEAK-0001';
    await handlers['ai:save'](null, { enabled: true, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: API_KEY_T });

    /* ① HTTP 非 2xx：服务端把 Authorization 原样回显（代理页最常干的事） */
    exchange(async () => ({ ok: false, status: 401, text: async () => 'unauthorized: Authorization: Bearer ' + API_KEY_T }));
    const denied = await handlers['ai:test']();
    check('HTTP 401 → code=http-401', denied.ok === false && denied.code === 'http-401', denied);
    check('ai:test 的 HTTP 错误回显里搜不到密钥（P1-5）', JSON.stringify(denied).indexOf(API_KEY_T) < 0, denied.message);
    check('ai:test 的错误里仍保留「被拒」这类关键信息（不是整段抹平）', /HTTP 401/.test(denied.message), denied.message);

    /* ② 网络错误：错误消息里带上了密钥（把 key 拼进 URL 或代理页回显） */
    exchange(async () => {
      throw new Error('getaddrinfo ENOTFOUND ' + API_KEY_T + '.example.invalid');
    });
    const ne = await handlers['ai:test']();
    check('网络错误 → code=network', ne.ok === false && ne.code === 'network', ne);
    check('ai:test 的网络错误里搜不到密钥（P1-5）', JSON.stringify(ne).indexOf(API_KEY_T) < 0, ne.message);
    check('ai:test 的网络错误仍说清「连不上」', /连不上/.test(ne.message), ne.message);
  }

  /* ============================================================
   * 3. never：一次 fetch 都不发，且返回体里没有原值
   * ============================================================ */
  console.log('\n== 3. 禁止外发的记录：一个字都不出去 ==');
  {
    await configureCallable();
    meta.delete('aiExplainLog');
    records.set('r_never_1', sensitiveRecord({ sharePolicy: 'never' }));
    exchange(replyOk());

    const r = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_never_1' });
    check('code=blocked', r.ok === false && r.code === 'blocked', r);
    check('fetch 计数为 0（压根没发）', calls.length === 0, calls.length);
    check('message 说清「一个字都没发出去」', /一个字都没发出去/.test(r.message), r.message);
    check('sections 三段都是空数组', Array.isArray(r.sections.causes) && r.sections.causes.length === 0
      && r.sections.next.length === 0 && r.sections.unsure.length === 0, r.sections);
    const blob = JSON.stringify(r);
/* 同上：4 条合并成 1 条（v0.91.4） */
{
  const leaked2 = [['主机名', SECRET_HOST], ['密码', SECRET_PWD], ['手机号', SECRET_PHONE], ['项目名', '客户A项目']].filter(([, v]) => blob.indexOf(v) >= 0);
  check('返回体里一个原值都没有', leaked2.length === 0, leaked2.map(([k]) => k));
}
    check('被拦的记录不落审计（没发就不记）', !meta.get('aiExplainLog'), meta.get('aiExplainLog'));
  }

  /* ============================================================
   * 4. not-configured：四种缺法都不许发请求
   * ============================================================ */
  console.log('\n== 4. 没配好：一次 fetch 都不发 ==');
  {
    records.set('r_secret_1', sensitiveRecord());

    // ① 开关关着（但地址模型密钥齐全）
    meta.delete('aiKey');
    await handlers['ai:save'](null, { enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-x' });
    exchange();
    const off = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('关着 → not-configured', off.ok === false && off.code === 'not-configured', off.code);
    check('关着 → fetch 0 次', calls.length === 0, calls.length);
    const expectOff = aiCfg.describeState({ enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true }).text;
    check('关着的文案照抄 describeState（不另写一套）', off.message === expectOff, [off.message, expectOff]);
    check('not-configured 的 sections 三段都是空数组（没内容就别填）', off.sections.causes.length === 0
      && off.sections.next.length === 0 && off.sections.unsure.length === 0, off.sections);

    // ② 开着但没地址
    await handlers['ai:save'](null, { enabled: true, baseUrl: '' });
    exchange();
    const noUrl = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('缺地址 → not-configured', noUrl.ok === false && noUrl.code === 'not-configured', noUrl);
    check('缺地址 → fetch 0 次', calls.length === 0, calls.length);
    check('缺地址的文案提到「服务地址」', /服务地址/.test(noUrl.message), noUrl.message);

    // ③ 开着、有地址、没模型名
    await handlers['ai:save'](null, { baseUrl: 'https://api.deepseek.com/v1', model: '' });
    exchange();
    const noModel = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('缺模型名 → not-configured', noModel.ok === false && noModel.code === 'not-configured', noModel);
    check('缺模型名 → fetch 0 次', calls.length === 0, calls.length);
    check('缺模型名的文案提到「模型名」', /模型名/.test(noModel.message), noModel.message);

    // ④ openai 协议缺密钥
    await handlers['ai:save'](null, { model: 'deepseek-chat', clearKey: true });
    exchange();
    const noKey = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('缺密钥 → not-configured', noKey.ok === false && noKey.code === 'not-configured', noKey);
    check('缺密钥 → fetch 0 次', calls.length === 0, calls.length);
    check('缺密钥的文案提到「API Key」', /API Key/.test(noKey.message), noKey.message);

    // ⑤ 有密文但解出来是空串（换了 Windows 账户那种真实场景）
    await configureCallable();
    meta.set('aiKey', 'enc:');
    exchange();
    const badKey = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('密钥解不出来 → not-configured 且不发请求', badKey.ok === false && badKey.code === 'not-configured' && calls.length === 0, [badKey, calls.length]);
    check('解不出来的文案提示「重新填一次」', /重新填/.test(badKey.message), badKey.message);
  }

  /* ============================================================
   * 5. 读库：id 不存在 / 集合对不上
   * ============================================================ */
  console.log('\n== 5. 主进程自己读库 ==');
  {
    await configureCallable();
    exchange();
    const missing = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_nope' });
    check('记录不存在 → no-record', missing.ok === false && missing.code === 'no-record', missing);
    check('记录不存在的文案说「刷新一下列表」', /刷新一下列表/.test(missing.message), missing.message);
    check('记录不存在 → fetch 0 次', calls.length === 0, calls.length);
    check('no-record 的 sections 三段都是空数组', missing.sections.causes.length === 0
      && missing.sections.next.length === 0 && missing.sections.unsure.length === 0, missing.sections);

    exchange();
    const noId = await handlers['ai:explain'](null, { collection: 'runs' });
    check('没带 id → no-record', noId.ok === false && noId.code === 'no-record', noId);

    exchange();
    const wrongColl = await handlers['ai:explain'](null, { collection: 'apis', id: 'r_secret_1' });
    check('集合对不上 → no-record（不当成另一条记录发出去）', wrongColl.ok === false && wrongColl.code === 'no-record' && calls.length === 0, [wrongColl, calls.length]);
  }

  /* ============================================================
   * 6. 正常路径：请求怎么发、回执怎么拼
   * ============================================================ */
  console.log('\n== 6. 正常路径 ==');
  {
    await configureCallable();
    records.set('r_secret_1', sensitiveRecord());
    meta.delete('aiExplainLog');
    exchange(replyOk());

    const r = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('ok=true / code=ok', r.ok === true && r.code === 'ok', r);
    check('三段都有内容', r.sections.causes.length > 0 && r.sections.next.length > 0 && r.sections.unsure.length > 0, r.sections);
    check('meta.model 是配置里的模型名', r.meta.model === 'deepseek-chat', r.meta.model);
    check('meta.ms 是数字', typeof r.meta.ms === 'number' && r.meta.ms >= 0, r.meta.ms);
    check('meta.warnings 是数组', Array.isArray(r.meta.warnings), r.meta.warnings);
    check('message 是中文人话且带耗时', /模型解释完了/.test(r.message) && /ms/.test(r.message), r.message);

    const call = calls[0] || { url: '', opts: {} };
    check('地址是 baseUrl + /chat/completions', call.url === 'https://api.deepseek.com/v1/chat/completions', call.url);
    check('方法是 POST', call.opts.method === 'POST', call.opts.method);
    check('带 Bearer 密钥', call.opts.headers.authorization === 'Bearer sk-test-KEY-DO-NOT-LEAK-0001', call.opts.headers.authorization);
    check('带 AbortSignal 超时', !!call.opts.signal, 'no signal');
    const body = bodyOf(call);
    check('body.model 对', body.model === 'deepseek-chat', body.model);
    check('temperature 是偏确定的低值', typeof body.temperature === 'number' && body.temperature <= 0.5, body.temperature);
    check('stream=false（一次拿全，不做流式）', body.stream === false, body.stream);
    check('body.messages 是 system + user 两条', Array.isArray(body.messages) && body.messages.length === 2
      && body.messages[0].role === 'system' && body.messages[1].role === 'user', body.messages && body.messages.length);
    check('回执里没有密钥明文', JSON.stringify(r).indexOf('sk-test-KEY-DO-NOT-LEAK-0001') < 0, 'key leaked');
    check('回执里没有密钥密文', JSON.stringify(r).indexOf('enc:') < 0, 'cipher leaked');

    // ollama：不需要密钥，走 /v1/chat/completions（OpenAI 兼容端点）
    await handlers['ai:save'](null, { enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b', clearKey: true });
    exchange(replyOk());
    const ol = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    check('ollama 也能跑（不需要密钥）', ol.ok === true, ol);
    check('ollama 地址走 /v1/chat/completions', calls[0] && calls[0].url === 'http://127.0.0.1:11434/v1/chat/completions', calls[0] && calls[0].url);
    check('ollama 不带 Authorization', calls[0] && !calls[0].opts.headers.authorization, calls[0] && calls[0].opts.headers.authorization);
  }

  /* ============================================================
   * 7. 错误分层：每一种都有自己的 code 与文案
   * ============================================================ */
  console.log('\n== 7. 错误分层（模型没连上 / 答得不认识） ==');
  {
    await configureCallable();
    records.set('r_secret_1', sensitiveRecord());
    const messages = [];
    const run = async (fn) => {
      exchange(fn);
      const r = await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
      messages.push({ code: r.code, text: r.message });
      return r;
    };

    const to = await run(async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    check('超时 → code=timeout', to.ok === false && to.code === 'timeout', to);
    check('超时的文案说清「不是模型说不知道」', /超时/.test(to.message) && /没问到/.test(to.message), to.message);
    check('超时也会落一条审计（真的发过）', Array.isArray(meta.get('aiExplainLog')) && meta.get('aiExplainLog').length > 0, meta.get('aiExplainLog'));

    const ab = await run(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    check('AbortError 也归到 timeout', ab.code === 'timeout', ab.code);

    const ne = await run(async () => {
      throw new Error('getaddrinfo ENOTFOUND api.example.invalid');
    });
    check('网络的文案说「连不上模型服务」', /连不上模型服务/.test(ne.message), ne.message);
    check('网络错误 → code=network', ne.code === 'network', ne.code);
check('网络错误与超时的文案不是同一句', ne.message !== to.message);

    const h500 = await run(async () => ({ ok: false, status: 500, text: async () => 'internal boom' }));
    check('HTTP 500 → code=http-500', h500.ok === false && h500.code === 'http-500', h500);
    check('500 的文案说清是「对面服务端的问题」', /500/.test(h500.message) && /对面服务端/.test(h500.message), h500.message);

    const h401 = await run(async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
    check('HTTP 401 → code=http-401', h401.code === 'http-401', h401);
    check('401 的文案提示去核对密钥', /Key/.test(h401.message) && /核对/.test(h401.message), h401.message);

    const h404 = await run(async () => ({ ok: false, status: 404, text: async () => 'not found' }));
    check('HTTP 404 → code=http-404', h404.code === 'http-404', h404);
    check('404 的文案提示地址要多一层前缀', /前缀/.test(h404.message), h404.message);

    const notJson = await run(async () => ({ ok: true, status: 200, text: async () => '<!doctype html><html>首页</html>' }));
    check('返回体不是 JSON → code=bad-response', notJson.ok === false && notJson.code === 'bad-response', notJson);
    check('不是 JSON 的文案说清楚「不是 JSON」', /不是 JSON/.test(notJson.message), notJson.message);

    const noContent = await run(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: {} }] }) }));
    check('返回体里没有 content → code=bad-response', noContent.code === 'bad-response', noContent);
    check('没有 content 的文案说清「回复里没有 content」', /content/.test(noContent.message), noContent.message);

    const blank = await run(replyOk('   '));
    check('content 是空白 → 也判 bad-response（不当成成功）', blank.code === 'bad-response', blank.code);

    /* 响应头到了、正文读到一半出事：不许再被 catch 成空串误报「不是 JSON」 */
    const readTimeout = await run(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
    }));
    check('正文读到一半超时 → code=timeout（不误报不是 JSON）', readTimeout.code === 'timeout' && /超时/.test(readTimeout.message) && !/不是 JSON/.test(readTimeout.message), readTimeout);

    const readBreak = await run(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('socket hang up');
      }
    }));
    check('正文读到一半断线 → code=network 且说清卡在读响应', readBreak.code === 'network' && /读到一半/.test(readBreak.message), readBreak);

    const emptyBody = await run(async () => ({ ok: true, status: 200, text: async () => '' }));
    check('HTTP 200 空响应 → bad-response 且明说「空响应」', emptyBody.code === 'bad-response' && /空响应/.test(emptyBody.message) && /不是地址或密钥的问题/.test(emptyBody.message), emptyBody);

    const apiErr = await run(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: 'model not found' } }) }));
    check('响应体带 error → bad-response 且带上服务端那句话', apiErr.code === 'bad-response' && /model not found/.test(apiErr.message), apiErr);

    const prose = await run(replyOk('我觉得这次失败可能是因为网络问题（模型独有标记-BETA），建议你多跑几次看看。'));
    check('模型回一段散文 → code=parse-failed', prose.ok === false && prose.code === 'parse-failed', prose);
    check('parse-failed 不丢掉原文：unsure 首行是约定的兜底标记',
      Array.isArray(prose.sections.unsure) && prose.sections.unsure[0] === prompts.RAW_FALLBACK_MARK, prose.sections);
    check('parse-failed 的原文真的在 sections 里（模型说了什么，用户读得到）',
      prose.sections.unsure.join('\n').indexOf('模型独有标记-BETA') >= 0, prose.sections.unsure);
    check('parse-failed 时 causes / next 仍是空数组（不拿散文充三段）',
      prose.sections.causes.length === 0 && prose.sections.next.length === 0, prose.sections);
    check('parse-failed 保持 ok=false（塞了内容也不许变成「成功」）', prose.ok === false, prose.ok);
    check('parse-failed 的文案说清「显示原文、别当结论读」', /不是三段格式/.test(prose.message) && /原文/.test(prose.message) && /别当结论读/.test(prose.message), prose.message);

    check('七种 code 的文案互不相同（不许都退化成「出错了」）', (() => {
      const byCode = new Map();
      for (const m of messages) if (!byCode.has(m.code)) byCode.set(m.code, m.text);
      const texts = [...byCode.values()];
      return byCode.size === 7 && new Set(texts).size === texts.length;
    })(), messages.map((m) => m.code + ':' + m.text));
    check('没有一条文案是「出错了」这种泛泛的话', messages.every((m) => !/^出错了|未知错误/.test(m.text)), messages);

    /* ---- 反向对照：除了 parse-failed，谁都不许往 sections 里塞东西 ---- */
    const empty3 = (r) =>
      Array.isArray(r.sections.causes) && r.sections.causes.length === 0 &&
      Array.isArray(r.sections.next) && r.sections.next.length === 0 &&
      Array.isArray(r.sections.unsure) && r.sections.unsure.length === 0;
    const shouldBeEmpty = { to, ab, ne, h500, h401, h404, notJson, noContent, blank, apiErr };
    const filled = Object.keys(shouldBeEmpty).filter((k) => !empty3(shouldBeEmpty[k]));
    check('反向对照：超时 / 网络 / HTTP / 坏响应 的 sections 三段都是空数组', filled.length === 0, filled);
    check('只有 parse-failed 才带内容（同一批里它非空，其余都空）', !empty3(prose) && empty3(to) && empty3(h500), {
      prose: prose.sections,
      timeout: to.sections
    });
    check('每条失败都带了 meta.hits（审计要用）', [to, ne, h500, notJson, noContent, prose].every((x) => typeof x.meta.hits === 'string'), 'missing hits');
  }

  /* ============================================================
   * 8. 审计：只落元信息，不落正文，最多 20 条
   * ============================================================ */
  console.log('\n== 8. 审计（aiExplainLog） ==');
  {
    await configureCallable();
    records.set('r_secret_1', sensitiveRecord());
    meta.delete('aiExplainLog');

    exchange(replyOk());
    await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    exchange(replyOk());
    await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });

    const log = meta.get('aiExplainLog');
    check('跑两次就有两条审计', Array.isArray(log) && log.length === 2, log && log.length);

    const entry = (log || [])[0] || {};
    check('审计字段就是约定的那八个', Object.keys(entry).sort().join(',') === 'at,code,collection,hits,id,model,ms,ok', Object.keys(entry));
    check('审计记了集合与记录 id', entry.collection === 'runs' && entry.id === 'r_secret_1', entry);
    check('审计记了模型名与耗时', entry.model === 'deepseek-chat' && typeof entry.ms === 'number', entry);
    check('审计记了脱敏命中摘要', /^已脱敏 \d+ 处（/.test(String(entry.hits)) || entry.hits === '未发现需要脱敏的内容', entry.hits);
    check('审计记了 ok / code', entry.ok === true && entry.code === 'ok', entry);
    check('审计时间是 ISO 字符串', /^\d{4}-\d{2}-\d{2}T/.test(String(entry.at)), entry.at);

    const logBlob = JSON.stringify(log);
    check('审计里没有 prompt 正文', logBlob.indexOf('下面是一条失败的测试记录') < 0, 'prompt in audit');
    check('审计里没有模型回复正文', logBlob.indexOf('模型独有标记-ALPHA') < 0, 'reply in audit');
    check('审计里没有三段段名（说明没抄回复）', logBlob.indexOf('可能原因') < 0 && logBlob.indexOf('下一步查什么') < 0, 'section titles in audit');
    check('审计里没有密钥明文/密文', logBlob.indexOf('sk-test-KEY-DO-NOT-LEAK') < 0 && logBlob.indexOf('enc:') < 0, 'key in audit');
    check('审计里没有记录原值（主机名/密码/手机号）', logBlob.indexOf(SECRET_HOST) < 0
      && logBlob.indexOf(SECRET_PWD) < 0 && logBlob.indexOf(SECRET_PHONE) < 0, 'raw values in audit');

    // 灌 25 条，看截断
    exchange(replyOk());
    for (let i = 0; i < 25; i++) {
      await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    }
    const capped = meta.get('aiExplainLog');
    check('最多只留 20 条', Array.isArray(capped) && capped.length === 20, capped && capped.length);
    check('留下的是最近 20 条（时间递增、没有乱序）', capped.every((e, i) => i === 0 || String(capped[i - 1].at) <= String(e.at)), 'order broken');

    // 失败也记（但只记 code，不记模型说了什么）
    exchange(replyOk('一段散文，没有三段'));
    await handlers['ai:explain'](null, { collection: 'runs', id: 'r_secret_1' });
    const tail = meta.get('aiExplainLog');
    const last = tail[tail.length - 1] || {};
    check('失败也落审计，code 是 parse-failed', last.code === 'parse-failed' && last.ok === false, last);
    check('失败审计里没有那段散文', JSON.stringify(tail).indexOf('一段散文') < 0, 'prose in audit');
    check('审计条数稳定在 20（截断后继续追加不再增长）', tail.length === 20, tail.length);
  }

  /* ============================================================
   * 9. 解析器：永不抛，认不出就把原文兜进 unsure
   * ============================================================ */
  console.log('\n== 9. parseExplainReply ==');
  {
    const p = prompts.parseExplainReply;
    const std = p(['## 可能原因', '- 断言值类型不符', '- 环境地址下线', '', '## 下一步查什么', '- 单跑一次看状态码', '', '## 我不确定的地方', '- 没写失败时间'].join('\n'));
    check('标准格式：三段都解析出来', std.causes.length === 2 && std.next.length === 1 && std.unsure.length === 1, std);
    check('标准格式：去掉 "- " 前缀', std.causes[0] === '断言值类型不符', std.causes[0]);

    const numbered = p('1. 可能原因\n1) 断言值类型不符\n2. 下一步查什么\n2) 单跑一次\n3. 我不确定的地方\n3) 没写时间');
    check('带编号（1. / 1) / 1、）也能认', numbered.causes.length === 1 && numbered.next.length === 1 && numbered.unsure.length === 1, numbered);

    const md = p('**可能原因**\n- 断言值类型不符\n**下一步查什么**\n- 单跑一次\n**我不确定的地方**\n- 没写时间');
    check('带 markdown 粗体标题也能认', md.causes.length === 1 && md.next.length === 1 && md.unsure.length === 1, md);

    const noHeading = p('- 断言值类型不符\n- 单跑一次看状态码');
    check('整段没有段标题 → 不抛，兜进 unsure', Array.isArray(noHeading.unsure) && noHeading.unsure[0] === prompts.RAW_FALLBACK_MARK, noHeading);
    check('兜底时原文也在（不丢用户等到的东西）', noHeading.unsure.join('\n').indexOf('断言值类型不符') >= 0, noHeading.unsure);

    const missingThird = p('## 可能原因\n- A\n## 下一步查什么\n- B');
    check('缺第三段 → 不抛，前两段照常', missingThird.causes.length === 1 && missingThird.next.length === 1 && Array.isArray(missingThird.unsure) && missingThird.unsure.length === 0, missingThird);

    const junk = p('这次我看不出啥问题，你多跑几次吧。');
    check('整段是废话 → 不抛且把原文兜进 unsure', junk.causes.length === 0 && junk.next.length === 0 && junk.unsure[0] === prompts.RAW_FALLBACK_MARK && junk.unsure.length >= 2, junk);

    check('空串不抛', Array.isArray(p('').unsure) && p('').unsure[0] === prompts.RAW_FALLBACK_MARK);
    check('null / undefined / 数字都不抛', Array.isArray(p(null).unsure) && Array.isArray(p().unsure) && Array.isArray(p(123).unsure));

    const long = p('## 可能原因\n- ' + 'x'.repeat(900) + '\n## 下一步查什么\n- B\n## 我不确定的地方\n- C');
    check('单条超长被截到 500 字', long.causes[0].length <= 501, long.causes[0].length);

    const many = p('## 可能原因\n' + Array.from({ length: 30 }, (_, i) => '- 原因' + i).join('\n'));
    check('单段最多收 20 条', many.causes.length === 20, many.causes.length);

    const bulletNoSpace = p('## 可能原因\n-断言值类型不符\n## 下一步查什么\n- 单跑');
    check('"-" 后没空格的写法也不吞内容', bulletNoSpace.causes.length === 1 && /断言值类型不符/.test(bulletNoSpace.causes[0]), bulletNoSpace.causes);

    const noSection = p('## 可能原因\n## 下一步查什么\n## 我不确定的地方');
    check('三段标题都在但一条内容都没有 → 兜底成原文', noSection.unsure[0] === prompts.RAW_FALLBACK_MARK, noSection);
  }

  /* ============================================================
   * 10. 接线：preload / mockApi / 注册表
   * ============================================================ */
  console.log('\n== 10. 接线（少了这条，界面点了就是白屏） ==');
  {
    check('注册了四个通道', ['ai:config', 'ai:save', 'ai:test', 'ai:explain'].every((c) => typeof handlers[c] === 'function'), Object.keys(handlers));

    const preload = read('electron/preload.js');
    check('preload 暴露 aiExplain，通道名逐字一致', /aiExplain:\s*\(payload\)\s*=>\s*invoke\('ai:explain',\s*payload\)/.test(preload), 'preload drift');
    check('preload 注释里写明「记录由主进程自己读」', /记录由主进程自己读/.test(preload));

    const mock = read('src/mockApi.ts');
    const mockBlock = mock.slice(mock.indexOf('aiExplain'), mock.indexOf('/* ---- Allure 报告（mock）---- */'));
    check('mockApi 有 aiExplain 桩', /aiExplain:\s*async\s*\(/.test(mock), 'mock missing');
    check('mock 注释写明这是 mock / 不联网', /mock/i.test(mockBlock) && /写死的示例/.test(mockBlock), 'mock comment');
    check('mock 的 not-configured 分支 sections 是空数组（和真机同形）',
      /code: 'not-configured'/.test(mockBlock) && /sections: \{ causes: \[\], next: \[\], unsure: \[\] \}/.test(mockBlock), mockBlock.slice(0, 120));
    check('mock 的 ok 分支给出三段示例（预览里也能看排版）',
      /causes: \[/.test(mockBlock) && /next: \[/.test(mockBlock) && /unsure: \[/.test(mockBlock), 'mock sections');

    const src = read('electron/ipc/ipc-ai.js');
    check('ipc-ai 注册了 ai:explain', /handle\('ai:explain'/.test(src));
    const explainBody = src.slice(src.indexOf("handle('ai:explain'"));
    check('通道里第一件事是 assertUnlocked', explainBody.indexOf('assertUnlocked()') >= 0
      && explainBody.indexOf('assertUnlocked()') < explainBody.indexOf('canCall('), 'unlock guard missing');
    check('外发走 forRecord（不是自己写的脱敏）', /forRecord\(/.test(src));
    check('aiExplainLog 键存在且上限 20', /LOG_KEY = 'aiExplainLog'/.test(src) && /LOG_MAX = 20/.test(src));

    const suites = read('scripts/lib/suites.cjs');
    check('本套件登记进 suites.cjs', /'test-ai-explain\.cjs'/.test(suites), 'not registered');

    const ipcUnique = read('scripts/test-ipc-unique.cjs');
    /* 通道数不是本套件的事实源（test-ipc-unique 才是），这里只要求「至少被抬过 139」
     —— 每加一条 ai 通道都会把这个数字往上顶一次，硬断言具体值等于每加一个通道就要来改这里。 */
  check('通道总数被抬过 139（139 = ai:explain 之前）', /const EXPECTED_CHANNELS = 1(?:4[0-9]|[5-9]\d);/.test(ipcUnique), 'channel count');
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
