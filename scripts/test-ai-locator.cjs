/**
 * test-ai-locator.cjs —— 阶段 4「元素定位建议」（ai:suggestLocators + shared/aiPrompts.js 的定位那一套
 * + src/components/ai/AiLocatorPanel.tsx 的判据）
 *
 * 规划 §4 阶段 4 的三句话：
 *   ① 输入一段 HTML 片段（forPaste）；输出 2~3 个候选（css / xpath）；
 *   ② **每个候选都跑一次现有校验**并显示命中元素个数，只有校验通过的才给「采纳」；
 *   ③ 给不出就直说（跨 iframe、动态 class），不许硬凑。
 *
 * ②③ 里「跑校验」那一步在真窗口里（要起浏览器），这个套件守的是**能在这台机器上钉死的那部分**：
 *   · 通道侧：外发闸门、进入条件、错误分层、候选清洗、只读、审计；
 *   · 界面侧：`verdictOf` 的唯一条款 —— `found === 1 && visible && !inIframe` 才 usable，
 *     其余一律「不能用」+ 原因（不是灰掉不解释）。
 *
 * 另外几条必须有回执的：
 *   1. **提示词原文里搜不到原值**（主机名 / 令牌 / 手机号 / 本地路径），
 *      而且这句话打在**真实 fetch 的 body** 上，不是打在脱敏函数的返回值上；
 *   2. `html` 空 → `no-html`、fetch **0 次**（没有片段时模型只会凭空编选择器）；
 *   3. `no-candidate`（回了但一条都不靠谱）和 `parse-failed`（压根没按格式回）是**两种 code**，
 *      两种都要有断言 —— 混成一个，用户会以为「模型坏了」，其实是它在照规矩说「没特征」；
 *   4. 超长 HTML 只发前 8000 字符，并且 warning 要写明这件事；
 *   5. 只读：`store.save` / `store.remove` 计数 0，连跑两遍候选逐字相同；
 *   6. 审计 `aiLocatorLog` ≤20 条、不含 prompt / 回复 / 密钥。
 *
 * 跑法：node scripts/test-ai-locator.cjs
 * 不起 Electron、不联网：security / store / fetch 三个都换成假的。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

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
/** 这个通道必须只读：任何一次写库都会从这里被抓出来 */
let saveCalls = 0;
let removeCalls = 0;
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v),
  get: () => null,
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
function replyJson(list) {
  return '```json\n' + JSON.stringify(list, null, 2) + '\n```';
}

const GOOD_LIST = [
  { mode: 'css', selector: '#username', reason: 'input 上有唯一的 id（模型独有标记-LOC）' },
  { mode: 'xpath', selector: "//button[@type='submit']", reason: '按 type 与标签定位，抗 class 变化' },
  { mode: 'css', selector: 'form.login-form input[name="username"]', reason: '挂在表单上，页面里只有它一个' }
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
function userTextOf(call) {
  const b = bodyOf(call);
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  return String((msgs[1] && msgs[1].content) || '');
}

/* ---------- 夹具：一段到处都是敏感值的 HTML 片段（用户从 DevTools 里抠出来的那种） ---------- */
const SECRET_HOST = 't-boss.chehaiyang.com';
/**
 * 令牌用 JWT 形状：redact.js 认这种值形状（`eyJ…` 三段）。
 * 别换成 `sk-test-xxx-yyy` 那种带连字符的假串 —— 脱敏规则认不出来，
 * 测试会红，但红的是「这条用例的形状不真实」，不是产品漏了。
 */
const SECRET_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJsb2NhbC10ZXN0In0.c2lnbmF0dXJlLWlzLWZha2U';
const SECRET_PHONE = '13812345678';
const SECRET_DIR = 'D:\\AI_Workspace\\客户A项目\\allure\\report';
const API_KEY = 'sk-test-KEY-DO-NOT-LEAK-0001';

const HTML_FRAGMENT =
  '<div class="login-form" data-env="https://' +
  SECRET_HOST +
  '/api">' +
  '<input id="username" name="username" type="text" placeholder="手机号 ' +
  SECRET_PHONE +
  '" />' +
  '<input type="hidden" name="csrf" value="' +
  SECRET_TOKEN +
  '" />' +
  '<div class="note">本地报告：' +
  SECRET_DIR +
  '\\index.html</div>' +
  '<button type="submit" class="btn btn-primary">登录</button>' +
  '</div>';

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

const CAND_KEYS = ['mode', 'reason', 'selector'];

/* ============================================================
 * 界面侧：把 AiLocatorPanel.tsx 转成 CJS 加载（照 test-ai-assert-ui.cjs 的做法）
 * ============================================================ */
function loadPanelSource(file) {
  const src = fs.readFileSync(file, 'utf8');
  const { code } = esbuild.transformSync(src, { loader: 'tsx', format: 'cjs', target: 'node18', charset: 'utf8', jsx: 'transform' });
  const reactStub = {
    createElement: () => null,
    Fragment: '__fragment__',
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useMemo: (f) => (typeof f === 'function' ? f() : undefined),
    useCallback: (f) => f
  };
  reactStub.default = reactStub;
  const antdStub = {
    Button: () => null,
    Input: Object.assign(() => null, { TextArea: () => null }),
    Modal: () => null,
    Space: () => null,
    Tag: () => null,
    Tooltip: () => null
  };
  /*
   * v0.64：面板宽度改读 src/dialogWidth.ts（纯常量 + 纯函数，无 import）。
   * 它是 .ts，不能直接 require —— 用同一个 esbuild 转一次，给**真实现**而不是常量副本，
   * 免得以后调档位时本套件读到旧数字还以为通过了。
   */
  const dwSrc = esbuild.transformSync(fs.readFileSync(path.join(ROOT, 'src', 'dialogWidth.ts'), 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'node18',
    charset: 'utf8'
  }).code;
  const dwMod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', dwSrc)(require, dwMod, dwMod.exports);

  const stubs = {
    react: reactStub,
    antd: antdStub,
    '../../api': { default: {} },
    './AiSourceMark': { default: () => null },
    './explainText': { errorTextOf: () => ({ title: 't', hint: 'h' }) },
    '../../dialogWidth': dwMod.exports
  };
  const mod = { exports: {} };
  const requireStub = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return require(id);
  };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports;
}

const PANEL_REL = 'src/components/ai/AiLocatorPanel.tsx';
const panel = loadPanelSource(path.join(ROOT, PANEL_REL));

async function main() {
  /* ============================================================
   * 1. 提示词：只许 JSON 数组 + 禁令写死在 system 里
   * ============================================================ */
  console.log('\n== 1. buildLocatorMessages：禁令必须写在 system 原文里 ==');
  {
    const msgs = prompts.buildLocatorMessages({
      pageName: '登录页',
      pageUrl: '/login',
      elementName: '登录按钮',
      html: '<button id="go">登录</button>'
    });
    check('返回恰好两条消息', Array.isArray(msgs) && msgs.length === 2, msgs && msgs.length);
    check('第一条 system、第二条 user', msgs[0].role === 'system' && msgs[1].role === 'user', [msgs[0].role, msgs[1].role]);

    const sys = msgs[0].content;
    check('system 要求「只输出一个 JSON 数组」', /只输出一个 JSON 数组/.test(sys), 'json-only missing');
    check('system 三个字段名都写死（mode / selector / reason）', ['"mode"', '"selector"', '"reason"'].every((k) => sys.indexOf(k) >= 0), 'fields missing');
    check('system 写明 mode 只有 css / xpath', /mode 只能是 css 或 xpath/.test(sys), 'mode rule missing');
    check('system 写明条数是 2~3 条、最多 3 条', /2~3 条/.test(sys) && /最多 3 条/.test(sys), 'count rule missing');
    check('system 有「不许编造」这条禁令（删了这里会红）', /不许编造/.test(sys), 'no-fabricate missing');
    check('system 有「动态 class」这条禁令（删了这里会红）', /动态 class/.test(sys), 'dynamic class missing');
    check('system 点名了自动生成的 id 例子（el-id-1234 / react-select）', /el-id-1234/.test(sys) && /react-select/.test(sys), 'auto id example missing');
    check('system 禁止 Playwright 的 getBy 语法', /getByRole/.test(sys) && /不许给 Playwright 的 getBy/.test(sys), 'getBy ban missing');
    check('system 允许空数组并说明「不许硬凑」', /空数组 \[\]/.test(sys) && /不许硬凑/.test(sys), 'empty array hint missing');
    check('system 提到 iframe / shadow DOM 这两种「给不出」的情形', /iframe/.test(sys) && /shadow DOM/.test(sys), 'iframe hint missing');
    check('system 说明 *** 是脱敏痕迹', /\*\*\*/.test(sys), 'mask hint missing');

    const user = msgs[1].content;
    /* ---- 2026-12-28：定位思路「角色 → 名字 → 范围」，别带测试数据 ---- */
    check('system 写明挑选顺序：先认角色 → 再认名字 → 再收范围', /先认角色/.test(sys) && /再认名字/.test(sys) && /再收范围/.test(sys), 'pick order missing');
    check('「角色」点名原生标签和显式 role 属性', /原生标签/.test(sys) && /\[role="button"\]/.test(sys) && /\[role="dialog"\]/.test(sys), 'role guidance missing');
    check('「名字」要求整段锚定，并点出「登录」会撞「退出登录」', /整段锚定/.test(sys) && /立即登录/.test(sys) && /退出登录/.test(sys), 'anchor guidance missing');
    check('给出 CSS 锚定写法：:text-is / [aria-label] / name', /button:text-is\("立即登录"\)/.test(sys) && /\[aria-label="立即登录"\]/.test(sys) && /input\[name="username"\]/.test(sys), 'css anchored examples missing');
    check('给出 XPath 锚定写法：normalize-space 整段等于', /\/\/button\[normalize-space\(\.\)="立即登录"\]/.test(sys), 'xpath anchored example missing');
    check('说明 :text-is / :has-text 是平台认的 CSS 扩展，仍不许 getBy 与 >> 链式', /平台认的 CSS 扩展写法/.test(sys) && /:text-is\(\)/.test(sys) && /:has-text\(\)/.test(sys) && /getBy 系列和 >> 链式/.test(sys), 'css extension note missing');
    check('「范围」要求用最近的稳定祖先容器，并把容器示例落在 dialog 上', /稳定祖先容器/.test(sys) && /\[@role="dialog"\]\/\/button\[normalize-space\(\.\)="确定"\]/.test(sys), 'scope guidance missing');
    check('「别带测试数据」点出手机号/身份证/订单号等，并给出 getByText("13800138000") 反例', /别带测试数据/.test(sys) && /手机号/.test(sys) && /身份证号/.test(sys) && /getByText\("13800138000"\)/.test(sys) && /换一条数据就失效/.test(sys), 'test-data guidance missing');
    check('说明元素除了测试数据外没有稳定特征就不给这条', /除了测试数据之外没有稳定特征/.test(sys) && /就别给这一条/.test(sys), 'test-data fallback missing');
    check('禁止位置序号当主定位（(//button)[2] / :nth-child(3)）', /位置序号不当主定位/.test(sys) && /\(\/\/button\)\[2\]/.test(sys) && /:nth-child\(3\)/.test(sys), 'nth guidance missing');
    check('要求每条候选在片段内唯一命中，不唯一别给', /唯一命中/.test(sys) && /仍然不唯一就别给/.test(sys), 'unique guidance missing');
    check('reason 要求说清角色 / 名字 / 范围', /点明用的是什么角色、什么名字、限定在哪个范围/.test(sys), 'reason guidance missing');
    check('新指引排在「硬性禁令」之前、且在禁令之外单独成段', sys.indexOf('怎么挑定位特征') > 0 && sys.indexOf('怎么挑定位特征') < sys.indexOf('硬性禁令'), 'order wrong');
    check('禁令没有被新指引冲掉：仍是 5 条编号 + 中文收尾', /^1\. 不许编造/m.test(sys) && /^5\. 片段里的值经过脱敏/m.test(sys) && /语言：中文/.test(sys), 'ban list damaged');
    check('user 消息不重复灌新指引（只在 system 里）', user.indexOf('怎么挑定位特征') < 0 && user.indexOf('13800138000') < 0, 'guidance leaked to user');

    check('user 带页面名称 / 地址 / 元素名', /页面名称：登录页/.test(user) && /页面地址：\/login/.test(user) && /登录按钮/.test(user), 'context missing');
    check('user 里带上了 HTML 片段原文', user.indexOf('<button id="go">登录</button>') >= 0, 'html missing');
    check('user 提示「片段可能只有目标元素本身」', /只有目标元素本身/.test(user), 'partial-fragment hint missing');

    const bare = prompts.buildLocatorMessages({ html: '<i></i>' });
    check('入参缺页面信息就给占位文案（不编一个）', /（未提供）/.test(bare[1].content), bare[1].content.slice(0, 160));
    check('null / undefined 入参也不抛', typeof prompts.buildLocatorMessages()[0].content === 'string' && typeof prompts.buildLocatorMessages(null)[0].content === 'string');

    const huge = prompts.buildLocatorMessages({ html: 'x'.repeat(9000) });
    check('超长片段在这一层也被截断并注明', /已截断/.test(huge[1].content) && huge[1].content.length < 9400, huge[1].content.length);

    check('常量：一次最多 3 条', prompts.LOCATOR_MAX_COUNT === 3, prompts.LOCATOR_MAX_COUNT);
    check('常量：只允许 css / xpath', prompts.LOCATOR_CANDIDATE_MODES.join(',') === 'css,xpath', prompts.LOCATOR_CANDIDATE_MODES);
    check('常量：HTML 上限 8000', prompts.LOCATOR_HTML_MAX_CHARS === 8000, prompts.LOCATOR_HTML_MAX_CHARS);
    check('常量：selector 上限 500', prompts.LOCATOR_SELECTOR_MAX_CHARS === 500, prompts.LOCATOR_SELECTOR_MAX_CHARS);

    /* 提示词敢推荐 :text-is / :has-text，前提是平台真能拆 —— 这里直接拿真实解析器对账 */
    const { parsePwSelector } = require(path.join(ROOT, 'shared', 'locatorModes.js'));
    const eq = parsePwSelector('button:text-is("立即登录")');
    check('推荐的 CSS :text-is 写法平台能拆：base=button + textEquals「立即登录」', eq.base === 'button' && eq.filters.some((f) => f.kind === 'textEquals' && f.value === '立即登录'), JSON.stringify(eq));
    const eqScoped = parsePwSelector('form#login button:text-is("登录")');
    check('带祖先范围的 :text-is 写法也能拆：base=form#login button', eqScoped.base === 'form#login button' && eqScoped.filters.some((f) => f.kind === 'textEquals' && f.value === '登录'), JSON.stringify(eqScoped));
    const has = parsePwSelector('button:has-text("提交")');
    check('推荐的 CSS :has-text 写法平台能拆：base=button + textContains「提交」', has.base === 'button' && has.filters.some((f) => f.kind === 'textContains' && f.value === '提交'), JSON.stringify(has));
  }

  /* ============================================================
   * 2. 核心验收：外发的字节里搜不到原值（判据落在真实 fetch 的 body 上）
   * ============================================================ */
  console.log('\n== 2. 外发的字节里搜不到原值 ==');
  {
    await configureCallable();
    exchange();

    const r = await handlers['ai:suggestLocators'](null, {
      html: HTML_FRAGMENT,
      elementName: '用户名输入框',
      pageName: '登录页',
      pageUrl: 'https://' + SECRET_HOST + '/login'
    });
    check('正常路径 ok=true / code=ok', r.ok === true && r.code === 'ok', r.code);
    check('只发了一次请求（不重试）', calls.length === 1, calls.length);

    const call = calls[0] || { url: '', opts: {} };
    const prompt = promptTextOf(call);
    const wholeBody = String(call.opts && call.opts.body);
{
  /* v0.91.4：5 条逐个 indexOf → 1 条全量扫描 */
  const leaked = [['主机名', SECRET_HOST], ['令牌', SECRET_TOKEN], ['手机号', SECRET_PHONE], ['项目名', '客户A项目'], ['工作区名', 'AI_Workspace']]
    .filter(([, v]) => prompt.indexOf(v) >= 0 || wholeBody.indexOf(v) >= 0);
  check('请求体里一个原值都没有（主机名/令牌/手机号/项目名/工作区名）', leaked.length === 0, leaked.map(([k]) => k));
}

    check('请求体里没有密钥明文', wholeBody.indexOf(API_KEY) < 0, 'api key leaked');
    check('脱敏不是整段抹掉：稳定的结构化信息还在', prompt.indexOf('name="username"') >= 0, 'structure lost');
    check('页面里的可见文字还在（模型要靠它判断元素）', prompt.indexOf('登录') >= 0, 'label lost');
    check('password / token 之类的位置留下 *** 占位', /\*\*\*/.test(prompt), 'no mask token');
    check('主机名换成 host-N 化名（不是把整条地址删掉）', /host-\d+/.test(prompt), 'no host-N');
    check('回执里也搜不到原值', JSON.stringify(r).indexOf(SECRET_HOST) < 0
      && JSON.stringify(r).indexOf(SECRET_TOKEN) < 0 && JSON.stringify(r).indexOf(SECRET_PHONE) < 0, 'leak in response');
    check('meta.hits 是脱敏摘要（说明真走了那一层）', /^已脱敏 \d+ 处（/.test(String(r.meta.hits)) || r.meta.hits === '未发现需要脱敏的内容', r.meta.hits);
    check('页面地址里的主机名同样被打码（pageUrl 也过闸门）', nowLeaksHost(prompt), 'pageUrl leaked');
    check('候选里的人为标记原样保留（说明解析没动内容）', r.candidates.some((c) => c.reason.indexOf('模型独有标记-LOC') >= 0), r.candidates);
  }

  /* ============================================================
   * 3. 没有 HTML 片段：一个字都不发
   * ============================================================ */
  console.log('\n== 3. 没有 HTML 片段就别问模型 ==');
  {
    await configureCallable();
    /* 上一节已经落过一条审计：这一节要从「0 条」开始数（no-html 一条都不该加） */
    meta.delete('aiLocatorLog');
    exchange();
    const empty = await handlers['ai:suggestLocators'](null, { html: '   ' });
    check('空白片段 → code=no-html', empty.ok === false && empty.code === 'no-html', empty.code);
    check('空白片段 → fetch 0 次', calls.length === 0, calls.length);
    check('no-html 的 candidates 是空数组', Array.isArray(empty.candidates) && empty.candidates.length === 0, empty.candidates);
    check('no-html 的文案说清「怎么复制元素」', /DevTools/.test(empty.message) && /Copy/.test(empty.message), empty.message);
    check('no-html 不落审计（没发就不记）', !meta.get('aiLocatorLog') || meta.get('aiLocatorLog').length === 0, meta.get('aiLocatorLog'));

    exchange();
    const missing = await handlers['ai:suggestLocators'](null, {});
    check('压根没传 html → no-html 且 fetch 0 次', missing.code === 'no-html' && calls.length === 0, [missing.code, calls.length]);

    exchange();
    const notString = await handlers['ai:suggestLocators'](null, { html: { a: 1 } });
    check('html 不是字符串 → no-html（不把对象塞进提示词）', notString.code === 'no-html' && calls.length === 0, [notString.code, calls.length]);
  }

  /* ============================================================
   * 4. 没配好：一次 fetch 都不发
   * ============================================================ */
  console.log('\n== 4. 没配好：一次 fetch 都不发 ==');
  {
    meta.delete('aiKey');
    await handlers['ai:save'](null, { enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-x' });
    exchange();
    const off = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('关着 → not-configured', off.ok === false && off.code === 'not-configured', off.code);
    check('关着 → fetch 0 次', calls.length === 0, calls.length);
    const expectOff = aiCfg.describeState({ enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true }).text;
    check('关着的文案照抄 describeState（不另写一套）', off.message === expectOff, [off.message, expectOff]);
    check('not-configured 的 candidates 是空数组', off.candidates.length === 0, off.candidates);

    await configureCallable();
    meta.set('aiKey', 'enc:');
    exchange();
    const badKey = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('密钥解不出来 → not-configured 且不发请求', badKey.code === 'not-configured' && calls.length === 0, [badKey.code, calls.length]);
    check('解不出来的文案提示「重新填一次」', /重新填/.test(badKey.message), badKey.message);
  }

  /* ============================================================
   * 5. 正常路径：候选的形状 + 请求的形状
   * ============================================================ */
  console.log('\n== 5. 正常路径：候选与请求 ==');
  {
    await configureCallable();
    meta.delete('aiLocatorLog');
    exchange();
    const r = await handlers['ai:suggestLocators'](null, {
      html: HTML_FRAGMENT,
      elementName: '用户名输入框',
      pageName: '登录页',
      pageUrl: 'https://' + SECRET_HOST + '/login'
    });

    check('给回 3 条候选', Array.isArray(r.candidates) && r.candidates.length === 3, r.candidates && r.candidates.length);
    check('每条候选的字段就是约定的三个', r.candidates.every((c) => Object.keys(c).sort().join(',') === CAND_KEYS.join(',')), r.candidates[0]);
    check('mode 只有 css / xpath', r.candidates.every((c) => ['css', 'xpath'].indexOf(c.mode) >= 0), r.candidates.map((c) => c.mode));
    check('两种 mode 都出现（css + xpath）', ['css', 'xpath'].every((m) => r.candidates.some((c) => c.mode === m)), r.candidates.map((c) => c.mode));
    check('selector 原样保留（不额外加引号 / 不加 xpath= 前缀）', r.candidates[1].selector === "//button[@type='submit']", r.candidates[1].selector);
    check('reason 是中文解释、没被清掉', r.candidates.every((c) => c.reason.length > 0), r.candidates.map((c) => c.reason));
    check('meta.model 是配置里的模型名', r.meta.model === 'deepseek-chat', r.meta.model);
    check('meta.ms 是数字', typeof r.meta.ms === 'number' && r.meta.ms >= 0, r.meta.ms);
    check('meta.warnings 是数组', Array.isArray(r.meta.warnings), r.meta.warnings);
    check('干净的回复不产生 warning', r.meta.warnings.length === 0, r.meta.warnings);
    check('message 说清「逐个跑实时校验」', /实时校验/.test(r.message), r.message);
    check('message 带耗时', /ms/.test(r.message), r.message);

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
    check('user 里带上了元素名（上下文，帮它对号）', /用户名输入框/.test(userTextOf(call)), userTextOf(call).slice(0, 200));
    check('回执里没有密钥明文/密文', JSON.stringify(r).indexOf(API_KEY) < 0 && JSON.stringify(r).indexOf('enc:') < 0, 'key leaked');

    /* 围栏 / 前后带解释 / 裸数组 / 单对象，四种形状都要认 */
    exchange(replyOk('好的，我看了这段片段，候选如下：\n' + JSON.stringify(GOOD_LIST.slice(0, 2)) + '\n以上，仅供参考。'));
    const withProse = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('前后有解释文字的 JSON 也能解析', withProse.ok === true && withProse.candidates.length === 2, withProse.candidates && withProse.candidates.length);

    exchange(replyOk(JSON.stringify(GOOD_LIST.slice(0, 1))));
    const bare = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('裸数组（没有围栏）也能解析', bare.ok === true && bare.candidates.length === 1, bare.candidates && bare.candidates.length);

    exchange(replyOk(JSON.stringify({ mode: 'css', selector: '#username', reason: '单条也不套数组' })));
    const single = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('单对象（模型只给一条）也能解析', single.ok === true && single.candidates.length === 1, single.candidates);
  }

  /* ============================================================
   * 6. 清洗：坏的丢掉、好的照留
   * ============================================================ */
  console.log('\n== 6. 清洗：宁可少给，不许给一条落不了地的 ==');
  {
    await configureCallable();

    const mixed = [
      { mode: 'getByRole', selector: 'button', reason: '乱写的 mode' },
      { mode: 'css', selector: '', reason: 'selector 是空的' },
      { mode: 'css', selector: '#a' + 'x'.repeat(520), reason: '超长，基本是整段 DOM 抄回来了' },
      { mode: 'xpath', selector: '//div[\n@id="x"]', reason: '带换行' },
      { mode: 'css', selector: 'div，span', reason: '带中文标点' },
      { mode: 'css', selector: 'form input[name="username"]', reason: '这条是合法的，必须留下（模型独有标记-KEEP）' },
      { mode: 'css', selector: 'form input[name="username"]', reason: '和上面重复' }
    ];
    exchange(replyOk(replyJson(mixed)));
    const r = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });

    check('5 条坏的全丢掉、1 条合法的留下来', r.ok === true && r.candidates.length === 1, r.candidates && r.candidates.length);
    check('留下来的就是那条合法的', r.candidates[0] && /模型独有标记-KEEP/.test(r.candidates[0].reason), r.candidates);
    check('5 条坏的 + 1 条重复，各记一条 warning（共 6 条）', r.meta.warnings.length === 6, r.meta.warnings);
    check('warning 里点明 mode 不是 css / xpath', r.meta.warnings.some((w) => /不是 css \/ xpath/.test(w)), r.meta.warnings);
    check('warning 里点明 selector 是空的', r.meta.warnings.some((w) => /没给 selector/.test(w)), r.meta.warnings);
    check('warning 里点明 selector 超长', r.meta.warnings.some((w) => /超过 500 的上限/.test(w)), r.meta.warnings);
    check('warning 里点明 selector 带换行', r.meta.warnings.some((w) => /有换行/.test(w)), r.meta.warnings);
    check('warning 里点明 selector 带中文标点', r.meta.warnings.some((w) => /中文标点/.test(w)), r.meta.warnings);
    check('warning 里点明重复（同 mode + selector 只留一条）', r.meta.warnings.some((w) => /重复/.test(w)), r.meta.warnings);
    check('warning 都带「第 N 条」（能对上模型给的顺序）', r.meta.warnings.every((w) => /^第 \d+ 条/.test(w)), r.meta.warnings);

    /* 超过 3 条：截断，并记 warning */
    const five = [
      { mode: 'css', selector: '#a', reason: 'r1' },
      { mode: 'xpath', selector: '//a', reason: 'r2' },
      { mode: 'css', selector: '.b', reason: 'r3' },
      { mode: 'css', selector: '.c', reason: 'r4' },
      { mode: 'css', selector: '.d', reason: 'r5' }
    ];
    exchange(replyOk(replyJson(five)));
    const capped = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('超过 3 条只留前 3 条', capped.ok === true && capped.candidates.length === 3, capped.candidates && capped.candidates.length);
    check('截断记一条 warning，写明模型给了 5 条', capped.meta.warnings.some((w) => /超过 3 条/.test(w) && /5 条/.test(w)), capped.meta.warnings);
    check('留下的就是前三条（顺序没被打乱）', capped.candidates.map((c) => c.selector).join(',') === '#a,//a,.b', capped.candidates.map((c) => c.selector));

    /* 全部不合格 → no-candidate（不是 parse-failed） */
    exchange(replyOk(replyJson([{ mode: 'getByRole', selector: 'x' }, { mode: 'css', selector: '' }])));
    const allBad = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('全部不合格 → code=no-candidate', allBad.ok === false && allBad.code === 'no-candidate', allBad.code);
    check('全部不合格 → candidates 空数组', allBad.candidates.length === 0, allBad.candidates);
    check('全部不合格的 message 带被丢掉的原因', /不是 css \/ xpath/.test(allBad.message), allBad.message);
    check('全部不合格另有「一条都没通过检查」的 warning', allBad.meta.warnings.some((w) => /一条都没通过检查/.test(w)), allBad.meta.warnings);
  }

  /* ============================================================
   * 7. no-candidate 与 parse-failed 必须分开
   * ============================================================ */
  console.log('\n== 7. 「回了但不靠谱」vs「压根没按格式回」 ==');
  {
    await configureCallable();

    exchange(replyOk('[]'));
    const emptyArr = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('模型回空数组 → no-candidate', emptyArr.ok === false && emptyArr.code === 'no-candidate', emptyArr.code);
    check('空数组的 warning 说明「它认为没有稳定特征」', emptyArr.meta.warnings.some((w) => /没有能稳定定位的特征/.test(w)), emptyArr.meta.warnings);
    check('空数组的文案引导「换个更完整的片段」', /更完整的片段/.test(emptyArr.message), emptyArr.message);

    exchange(replyOk('这段片段里只有动态 class，我确实给不出稳定定位。'));
    const prose = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('散文（没 JSON）→ parse-failed', prose.ok === false && prose.code === 'parse-failed', prose.code);
    check('散文的 warning 说「找不到 JSON 数组」', prose.meta.warnings.some((w) => /找不到 JSON 数组/.test(w)), prose.meta.warnings);
    check('parse-failed 的 message 说「没按 JSON 数组的格式回」', /没按 JSON 数组的格式回/.test(prose.message), prose.message);

    check('两个 code 确实不同（不是同一个分支）', prose.code !== emptyArr.code, [prose.code, emptyArr.code]);

    exchange(replyOk('```json\n[{"mode": "css", "selector": "#a"\n```'));
    const broken = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('坏 JSON（括号没闭合）→ parse-failed 且不抛', broken.code === 'parse-failed' && broken.candidates.length === 0, broken.code);
    check('坏 JSON 的 warning 说「JSON 解析不出来」', broken.meta.warnings.some((w) => /JSON 解析不出来/.test(w)), broken.meta.warnings);

    exchange(replyOk(JSON.stringify({ note: '这段没有稳定特征' })));
    const noList = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('回的是 JSON 但没有数组 → parse-failed', noList.code === 'parse-failed', noList.code);
    check('没有数组的 warning 点明「里面没有数组」', noList.meta.warnings.some((w) => /没有数组/.test(w)), noList.meta.warnings);
  }

  /* ============================================================
   * 8. 错误分层：超时 / 网络 / HTTP / 不是 JSON / 没有 content
   * ============================================================ */
  console.log('\n== 8. 错误分层（模型没连上 / 答得不认识） ==');
  {
    await configureCallable();
    const seen = [];
    const run = async (fn) => {
      exchange(fn);
      const r = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
      seen.push({ code: r.code, text: r.message });
      return r;
    };

    const to = await run(async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    check('超时 → code=timeout', to.code === 'timeout', to.code);
    check('超时的文案说清「不是模型说给不出」', /超时/.test(to.message) && /没问到/.test(to.message), to.message);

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

    const errBody = await run(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: 'model not found' } }) }));
    check('响应体里带 error → bad-response 且带上那句错', errBody.code === 'bad-response' && /model not found/.test(errBody.message), errBody.message);

    const failures = [to, ne, h500, h401, notJson, noContent, errBody];
    check('每种失败的 candidates 都是空数组', failures.every((x) => Array.isArray(x.candidates) && x.candidates.length === 0), failures.map((x) => x.candidates));
    check('每种失败的文案互不相同（不许都退化成「出错了」）', new Set(seen.map((x) => x.text)).size === seen.length, seen.map((x) => x.code + ':' + x.text));
    check('没有一条文案是「出错了」这种泛泛的话', seen.every((x) => !/^出错了|未知错误/.test(x.text)), seen);
    check('每条失败都带了 meta.hits（审计要用）', failures.every((x) => typeof x.meta.hits === 'string'), 'missing hits');
  }

  /* ============================================================
   * 9. 截断：超 8000 只发前 8000，并写明
   * ============================================================ */
  console.log('\n== 9. 超长片段只发前 8000 字符 ==');
  {
    await configureCallable();
    const head = '<div class="wrap"><span>a</span>';
    let big = head;
    while (big.length < 8200) big += '<span class="s">x</span>';
    big += 'MARKER-AFTER-8000';
    exchange();
    const r = await handlers['ai:suggestLocators'](null, { html: big });
    const call = calls[0] || { opts: {} };
    const user = userTextOf(call);
    check('超长片段照常成功（不是拒答）', r.ok === true && r.candidates.length === 3, [r.code, r.candidates && r.candidates.length]);
    check('8000 之后的标记没有发出去', user.indexOf('MARKER-AFTER-8000') < 0, 'sent beyond cap');
    check('发出去的 HTML 部分约等于 8000 字符', user.length < 8000 + 800 && user.length > 7000, user.length);
    check('warning 写明「只发了前 8000 个字符」', r.meta.warnings.some((w) => /只发了前 8000 个字符/.test(w)), r.meta.warnings);
    check('warning 里带上原片段的长度（能对上用户粘的那段）', r.meta.warnings.some((w) => new RegExp('有 ' + big.length + ' 个字符').test(w)), r.meta.warnings);

    /* 截断发生在脱敏之后：8000 附近的密钥不会因为被切断而漏出去 */
    const near = 'x'.repeat(7980) + ' ' + SECRET_TOKEN + ' tail';
    exchange();
    const cut = await handlers['ai:suggestLocators'](null, { html: near });
    const cutUser = userTextOf(calls[0] || { opts: {} });
    check('切在 8000 边上的令牌也没有半截漏出去', cutUser.indexOf(SECRET_TOKEN.slice(0, 20)) < 0, 'half token leaked');
    check('这次照常出回执（不是拒答）', typeof cut.code === 'string', cut.code);
  }

  /* ============================================================
   * 10. 只读：跑两遍，store.save 0 次、回执逐字相同
   * ============================================================ */
  console.log('\n== 10. 绝不写库（只回候选，落库是界面点「采纳」之后的事） ==');
  {
    await configureCallable();
    const beforeCount = saveCalls;
    const beforeRemove = removeCalls;

    exchange();
    const first = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT, elementName: '用户名' });
    exchange();
    const second = await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT, elementName: '用户名' });

    check('两次都成功（连跑两遍是常态）', first.ok === true && second.ok === true, [first.code, second.code]);
    check('store.save 调用次数为 0', saveCalls === beforeCount, saveCalls - beforeCount);
    check('store.remove 调用次数为 0', removeCalls === beforeRemove, removeCalls - beforeRemove);
    check('两次候选逐字相同（同输入同输出，没有发散）', JSON.stringify(first.candidates) === JSON.stringify(second.candidates), [first.candidates, second.candidates]);

    exchange(async () => {
      throw new Error('boom');
    });
    await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('失败路径同样不写库', saveCalls === beforeCount && removeCalls === beforeRemove, [saveCalls - beforeCount, removeCalls - beforeRemove]);

    exchange(replyOk('[]'));
    await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    check('no-candidate 路径同样不写库', saveCalls === beforeCount, saveCalls - beforeCount);

    check('ipc-ai 里这个通道没有 save / remove / upsert 调用', (function () {
      const src = read('electron/ipc/ipc-ai.js');
      const body = src.slice(src.indexOf("handle('ai:suggestLocators'"));
      const end = body.indexOf("handle('ai:clusterNotes'");
      return !/\bstore\.save\(|\bstore\.remove\(|upsert/.test(end > 0 ? body.slice(0, end) : body);
    })(), 'write call in handler');
  }

  /* ============================================================
   * 11. 审计：只落元信息，最多 20 条
   * ============================================================ */
  console.log('\n== 11. 审计（aiLocatorLog） ==');
  {
    await configureCallable();
    meta.delete('aiLocatorLog');

    exchange();
    await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT, pageUrl: 'https://' + SECRET_HOST + '/login' });
    exchange();
    await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });

    const log = meta.get('aiLocatorLog');
    check('跑两次就有两条审计', Array.isArray(log) && log.length === 2, log && log.length);

    const entry = (log || [])[0] || {};
    check('审计字段就是约定的那八个', Object.keys(entry).sort().join(',') === 'at,code,count,hits,model,ms,ok', Object.keys(entry));
    check('审计记了模型名与耗时', entry.model === 'deepseek-chat' && typeof entry.ms === 'number', entry);
    check('审计记了候选条数（成本能看出来）', entry.count === 3, entry.count);
    check('审计记了 ok / code', entry.ok === true && entry.code === 'ok', entry);
    check('审计时间是 ISO 字符串', /^\d{4}-\d{2}-\d{2}T/.test(String(entry.at)), entry.at);
    check('审计不记页面地址（片段场景也没有记录 id）', !('id' in entry) && !('collection' in entry) && !('pageUrl' in entry), Object.keys(entry));

    const logBlob = JSON.stringify(log);
    check('审计里没有 prompt 正文', logBlob.indexOf('下面是从页面上抠下来') < 0, 'prompt in audit');
    check('审计里没有模型回复正文', logBlob.indexOf('模型独有标记-LOC') < 0, 'reply in audit');
    check('审计里没有候选的 selector（说明没抄回复）', logBlob.indexOf('#username') < 0 && logBlob.indexOf('//button') < 0, 'candidate in audit');
    check('审计里没有密钥明文/密文', logBlob.indexOf(API_KEY) < 0 && logBlob.indexOf('enc:') < 0, 'key in audit');
    check('审计里没有片段原值（主机名/令牌/手机号）', logBlob.indexOf(SECRET_HOST) < 0
      && logBlob.indexOf(SECRET_TOKEN) < 0 && logBlob.indexOf(SECRET_PHONE) < 0, 'raw values in audit');

    exchange();
    for (let i = 0; i < 25; i += 1) {
      await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    }
    const capped = meta.get('aiLocatorLog');
    check('最多只留 20 条', Array.isArray(capped) && capped.length === 20, capped && capped.length);
    check('留下的是最近 20 条（时间不倒序）', capped.every((e, i) => i === 0 || String(capped[i - 1].at) <= String(e.at)), 'order broken');

    exchange(replyOk('一段散文，没有 JSON 数组'));
    await handlers['ai:suggestLocators'](null, { html: HTML_FRAGMENT });
    const tail = meta.get('aiLocatorLog');
    const last = tail[tail.length - 1] || {};
    check('失败也落审计，code 是 parse-failed', last.code === 'parse-failed' && last.ok === false, last);
    check('失败审计里没有那段散文', JSON.stringify(tail).indexOf('一段散文') < 0, 'prose in audit');
    check('审计条数稳定在 20', tail.length === 20, tail.length);
  }

  /* ============================================================
   * 12. parseLocatorReply 本身：永不抛、四种形状都吃、清洗逐条
   * ============================================================ */
  console.log('\n== 12. parseLocatorReply ==');
  {
    const p = prompts.parseLocatorReply;

    const fenced = p(GOOD_REPLY);
    check('围栏 JSON：三条都解析出来', fenced.candidates.length === 3, fenced.candidates.length);
    check('围栏 JSON：不产生 warning', fenced.warnings.length === 0, fenced.warnings);
    check('围栏 JSON：jsonOk=true', fenced.jsonOk === true, fenced.jsonOk);

    check('{candidates:[…]} 这种形状也认', p(JSON.stringify({ candidates: GOOD_LIST.slice(0, 1) })).candidates.length === 1);
    check('单对象也认', p(JSON.stringify({ mode: 'xpath', selector: '//a', reason: 'r' })).candidates.length === 1);

    const upper = p(replyJson([{ mode: 'CSS', selector: '#a', reason: 'r' }]));
    check('mode 大写 CSS → 归一成 css', upper.candidates[0] && upper.candidates[0].mode === 'css', upper.candidates);

    const empty = p('');
    check('空串 → 空候选 + 一条 warning，不抛', empty.candidates.length === 0 && empty.warnings.length === 1, empty);
    check('空串的 warning 说「回复是空的」', /回复是空的/.test(empty.warnings[0]), empty.warnings);
    check('空串 jsonOk=false（调用方据此判 parse-failed）', empty.jsonOk === false, empty.jsonOk);

    const nul = p(null);
    const undef = p();
    const num = p(123);
    check('null / undefined / 数字都不抛，都回空候选', [nul, undef, num].every((x) => Array.isArray(x.candidates) && x.candidates.length === 0), [nul, undef, num]);

    const arr = p('[]');
    check('空数组：jsonOk=true 且 candidates 空（这是 no-candidate，不是 parse-failed）', arr.jsonOk === true && arr.candidates.length === 0, arr);

    const noArray = p('{"a":1}');
    check('JSON 里没有数组 → 空候选 + jsonOk=false', noArray.candidates.length === 0 && noArray.jsonOk === false, noArray);

    const longSel = p(replyJson([{ mode: 'css', selector: '#a' + 'y'.repeat(520), reason: 'r' }]));
    check('selector 超过 500 字符被丢掉（不截断，直接不要）', longSel.candidates.length === 0 && /超过 500/.test(longSel.warnings[0]), longSel.warnings);

    const longReason = p(replyJson([{ mode: 'css', selector: '#a', reason: 'x'.repeat(400) }]));
    check('reason 超长被截到 200 字', longReason.candidates[0].reason.length <= 201, longReason.candidates[0].reason.length);

    const weird = p(replyJson([
      { mode: 'css', selector: 'a\r\nb', reason: 'CRLF' },
      { mode: 'css', selector: 'a「b」', reason: '中文引号' },
      { mode: 'css', selector: 123, reason: '数字 selector 转文本' }
    ]));
    check('CRLF 的 selector 丢掉', weird.warnings.some((w) => /有换行/.test(w)), weird.warnings);
    check('中文引号的 selector 丢掉', weird.warnings.some((w) => /中文标点/.test(w)), weird.warnings);
    check('数字 selector 当文本处理（123 → "123"）', weird.candidates.length === 1 && weird.candidates[0].selector === '123', weird.candidates);

    const three = p(replyJson(GOOD_LIST));
    check('正好 3 条不截断', three.candidates.length === 3 && three.warnings.length === 0, three);
  }

  /* ============================================================
   * 13. 界面判据：只有 found===1 && visible && !inIframe 才可采纳
   * ============================================================ */
  console.log('\n== 13. 界面判据（verdictOf / hitTextOf） ==');
  {
    const { verdictOf, hitTextOf, candidatesFromReply, adoptRowOf, uniqueName, LOCATOR_MODE_LABEL } = panel;

    check('导出齐全（构件能加载、判据可单测）', ['verdictOf', 'hitTextOf', 'candidatesFromReply', 'adoptRowOf', 'uniqueName'].every((k) => typeof panel[k] === 'function'), Object.keys(panel));

    const ok = verdictOf({ ok: true, found: 1, total: 1, visible: true });
    check('命中 1 个 + 可见 + 不在 iframe → 可采纳', ok.usable === true && ok.label === '可采纳', ok);
    check('可采纳时给一句理由（不是只说「可以」）', /命中唯一一个/.test(ok.why), ok.why);

    const multi = verdictOf({ ok: true, found: 3, total: 3, visible: true });
    check('命中 3 个 → 不能用', multi.usable === false && multi.label === '不能用', multi);
    check('命中多个时说清「会落到第一个上」', /命中 3 个/.test(multi.why), multi.why);

    const none = verdictOf({ ok: true, found: 0, total: 0, visible: true, reason: 'not-found' });
    check('命中 0 个 → 不能用', none.usable === false && /没找到/.test(none.why), none);

    const invisible = verdictOf({ ok: true, found: 1, total: 1, visible: false });
    check('命中 1 个但不可见 → 不能用', invisible.usable === false && /不可见/.test(invisible.why), invisible);

    const iframe = verdictOf({ ok: true, found: 0, total: 0, visible: true, inIframe: true, reason: 'in-iframe' });
    check('在 iframe 里 → 不能用', iframe.usable === false && /iframe/.test(iframe.why), iframe);

    const shadow = verdictOf({ ok: true, found: 0, visible: true, reason: 'shadow-dom' });
    check('在 shadow DOM 里 → 不能用', shadow.usable === false && /shadow DOM/.test(shadow.why), shadow);

    const down = verdictOf({ ok: false, message: '没找到浏览器：请先安装 Microsoft Edge' });
    check('浏览器没起来 → 不能用，并带上后端那句话', down.usable === false && /Microsoft Edge/.test(down.why), down);

    const idle = verdictOf(undefined);
    check('还没校验 → 不能采纳（但措辞是「还没校验」，不是「不能用」）', idle.usable === false && idle.label === '还没校验', idle);

    check('visible 缺省（老回执没有这个字段）不挡采纳', verdictOf({ ok: true, found: 1 }).usable === true, verdictOf({ ok: true, found: 1 }));
    check('inIframe 优先于命中个数（先说得更根本的原因）', /iframe/.test(verdictOf({ ok: true, found: 1, inIframe: true }).why), verdictOf({ ok: true, found: 1, inIframe: true }));

    /* 事实文案：命中几个要一眼读出来 */
    check('hitTextOf：命中 1 个', hitTextOf({ ok: true, found: 1 }) === '命中 1 个', hitTextOf({ ok: true, found: 1 }));
    check('hitTextOf：命中 3 个', hitTextOf({ ok: true, found: 3 }) === '命中 3 个', hitTextOf({ ok: true, found: 3 }));
    check('hitTextOf：没找到', hitTextOf({ ok: true, found: 0 }) === '没找到', hitTextOf({ ok: true, found: 0 }));
    check('hitTextOf：在 iframe 里', hitTextOf({ ok: true, inIframe: true }) === '在 iframe 里', hitTextOf({ ok: true, inIframe: true }));
    check('hitTextOf：校验没跑起来', hitTextOf({ ok: false, message: 'x' }) === '校验没跑起来', hitTextOf({ ok: false }));
    check('hitTextOf：还没校验', hitTextOf(undefined) === '还没校验', hitTextOf(undefined));

    /* 回包 → 候选（脏数据不许白屏） */
    const fromReply = candidatesFromReply({ ok: true, candidates: GOOD_LIST.concat([{ mode: 'css', selector: '' }]) });
    check('candidatesFromReply 丢掉空 selector', fromReply.length === 3, fromReply.length);
    check('candidatesFromReply 最多 3 条', candidatesFromReply({ candidates: GOOD_LIST.concat(GOOD_LIST.map((c) => ({ mode: c.mode, selector: c.selector + 'x' }))) }).length === 3);
    check('candidatesFromReply 对乱写的 mode 兜成 css', candidatesFromReply({ candidates: [{ mode: 'role', selector: '#a' }] })[0].mode === 'css', candidatesFromReply({ candidates: [{ mode: 'role', selector: '#a' }] }));
    check('candidatesFromReply 对空回包不抛', candidatesFromReply(undefined).length === 0 && candidatesFromReply(null).length === 0);

    /* 采纳 → 一行元素（desc 必须能看出是 AI 给的） */
    const row = adoptRowOf({ mode: 'css', selector: '#username', reason: 'r' }, 'usernameInput');
    check('采纳行的字段就是编辑器那四列', Object.keys(row).sort().join(',') === 'desc,mode,name,selector', Object.keys(row));
    check('采纳行带上定位方式与定位值（原样，不改写）', row.mode === 'css' && row.selector === '#username', row);
    check('采纳行的说明写「AI 建议」（三个月后分得清哪行是模型给的）', row.desc === 'AI 建议', row.desc);
    check('元素名空着就给 el1', adoptRowOf({ mode: 'css', selector: '#a', reason: '' }, '').name === 'el1', adoptRowOf({ mode: 'css', selector: '#a', reason: '' }, ''));

    /* 撞名不许覆盖别人那一行 */
    check('撞名加序号（el1 已占用 → el12）', uniqueName('el1', ['el1']) === 'el12', uniqueName('el1', ['el1']));
    check('不撞名就用原名', uniqueName('usernameInput', ['el1', 'el2']) === 'usernameInput', uniqueName('usernameInput', ['el1']));
    check('空名字兜底成 el1', uniqueName('', []) === 'el1', uniqueName('', []));
    check('空名字且 el1 被占 → el12', uniqueName('', ['el1']) === 'el12', uniqueName('', ['el1']));
    check('Set 形状也认（编辑器传的是数组，别的调用方可能传 Set）', uniqueName('el1', new Set(['el1'])) === 'el12', uniqueName('el1', new Set(['el1'])));

    check('定位方式中文名只有 CSS / XPath 两项', Object.keys(LOCATOR_MODE_LABEL).join(',') === 'css,xpath', Object.keys(LOCATOR_MODE_LABEL));
  }

  /* ============================================================
   * 14. 界面源码守卫：接线、会话复用、不写库、「不能用」要显式
   * ============================================================ */
  console.log('\n== 14. 界面接线（源码守卫） ==');
  {
    const src = read(PANEL_REL);

    check('面板里有「生成候选」入口（textarea + 按钮）', /生成候选/.test(src) && /TextArea/.test(src), 'entry missing');
    check('占位文案说清「从 DevTools 里把目标元素复制出来」', /DevTools/.test(src) && /Copy element|Copy/.test(src), 'placeholder missing');
    check('调用的是 aiSuggestLocators 通道', /aiSuggestLocators/.test(src), 'channel missing');
    check('校验用 sniffStart 起会话', /'sniffStart'/.test(src), 'sniffStart missing');
    check('后续候选用 sniffHighlight（不每个候选都起浏览器）', /'sniffHighlight'/.test(src), 'sniffHighlight missing');
    check('结束时 sniffStop（幂等，面板关掉也收）', /'sniffStop'/.test(src), 'sniffStop missing');
    check('没有页面地址就明说「先填上」，不硬编一个 url', /还没有页面地址/.test(src), 'no-url message missing');
    check('失败候选显式写「不能用」（不是只把按钮灰掉）', /不能用/.test(src), 'unusable label missing');
    check('失败候选的说明用危险色（不是灰色）', /var\(--danger\)/.test(src), 'danger color missing');
    check('采纳按钮只在 verdict.usable 时可点', /disabled=\{!verdict\.usable\}/.test(src), 'adopt guard missing');
    check('界面不写库（没有 saveRecord / records:save）', !/saveRecord|records:save/.test(src), 'write from ui');
    check('复用 explainText 的错误分层（不另写一份 code → 文案）', /from '\.\/explainText'/.test(src) && /errorTextOf/.test(src), 'explainText not reused');
    check('复用 AiSourceMark 来源标记', /from '\.\/AiSourceMark'/.test(src) && /<AiSourceMark/.test(src), 'source mark missing');
    check('canCall 为假时不渲染（返回 null）', /if \(!props\.canCall\) return null/.test(src), 'canCall guard missing');

    const editor = read('src/components/PageElementsEditor.tsx');
    check('PageElementsEditor 引了 AiLocatorPanel', /import AiLocatorPanel from '\.\/ai\/AiLocatorPanel'/.test(editor), 'import missing');
    check('入口按钮文案是「AI 定位建议」', /AI 定位建议/.test(editor), 'button missing');
    check('入口和「▶ 按顺序校验 / ⚡ 快速识别」在同一排', /快速识别[\s\S]{0,400}AI 定位建议/.test(editor), 'toolbar placement');
    check('canCall 为假时整块不渲染（aiLocatorReady 判两次：按钮 + 面板）', (editor.match(/aiLocatorReady \?/g) || []).length >= 2, 'ready guard');
    check('采纳只插一行：不自动保存', !/adoptAiLocator[\s\S]{0,900}saveRecord/.test(editor), 'adopt saves');
    check('采纳时把已有元素名传进去防撞名', /takenNames=\{rows\.map/.test(editor), 'takenNames missing');

    const css = read('src/styles.css');
    check('styles.css 有 .ai-locator-candidate', /\.ai-locator-candidate/.test(css), 'css missing');
    check('styles.css 里「不能用」那行有危险色的左边线（视觉上和灰色区分开）', /\.ai-locator-verdict\.is-unusable[\s\S]{0,200}--danger/.test(css), 'unusable css');

    const preload = read('electron/preload.js');
    check('preload 暴露 aiSuggestLocators，通道名逐字一致',
      /aiSuggestLocators:\s*\(payload\)\s*=>\s*invoke\('ai:suggestLocators',\s*payload\)/.test(preload), 'preload drift');
    check('preload 注释写明只回候选、不写库', /只回候选/.test(preload) && /绝不写库/.test(preload), 'preload comment');

    const mock = read('src/mockApi.ts');
    const mockBlock = mock.slice(mock.indexOf('aiSuggestLocators'), mock.indexOf('/* ---- Allure 报告（mock）---- */'));
    check('mockApi 有 aiSuggestLocators 桩', /aiSuggestLocators:\s*async\s*\(/.test(mock), 'mock missing');
    check('mock 注释写明这是 mock / 写死的示例', /mock/i.test(mockBlock) && /写死/.test(mockBlock), 'mock comment');
    check('mock 先用 canCall 判（和真机同一套口径）', /snap\.canCall/.test(mockBlock) && /snap\.state\.text/.test(mockBlock), 'mock canCall');
    check('mock 的 not-configured 分支 candidates 是空数组', /code: 'not-configured'/.test(mockBlock) && /candidates: \[\]/.test(mockBlock), mockBlock.slice(0, 120));
    check('mock 给 3 条候选', (mockBlock.match(/mode: '/g) || []).length === 3, mockBlock);
    check('mock 覆盖 css 与 xpath 两种', /mode: 'css'/.test(mockBlock) && /mode: 'xpath'/.test(mockBlock), 'kinds');
    check('mock 有一条故意「命中多个」（好看「不能用」长什么样）', /命中多个|故意给一个很宽的选择器/.test(mockBlock), 'multi-hit case missing');

    const ipc = read('electron/ipc/ipc-ai.js');
    check('ipc-ai 注册了 ai:suggestLocators', /handle\('ai:suggestLocators'/.test(ipc));
    const body = ipc.slice(ipc.indexOf("handle('ai:suggestLocators'"));
    check('通道里第一件事是 assertUnlocked', body.indexOf('assertUnlocked()') >= 0 && body.indexOf('assertUnlocked()') < body.indexOf('canCall('), 'unlock guard missing');
    check('外发仍走 forPaste（不自己写脱敏）', /forPaste\(/.test(body), 'forPaste missing');
    check('审计键是 aiLocatorLog，上限 20', /LOG_KEY_LOCATOR = 'aiLocatorLog'/.test(ipc) && /LOG_MAX_LOCATOR = 20/.test(ipc));
    check('先脱敏再截断（不是先截断）', body.indexOf('forPaste(') < body.indexOf('LOCATOR_HTML_MAX_CHARS'), 'truncate before mask');
    check('no-candidate 与 parse-failed 是两个分支', /'no-candidate'/.test(body) && /'parse-failed'/.test(body) && /reply\.jsonOk/.test(body), 'code split missing');

    check('本套件登记进 suites.cjs', /'test-ai-locator\.cjs'/.test(read('scripts/lib/suites.cjs')), 'not registered');
    check('通道总数被抬到 143 以上（143 = 原 142 + ai:suggestLocators）', /const EXPECTED_CHANNELS = 1(?:4[3-9]|[5-9]\d);/.test(read('scripts/test-ipc-unique.cjs')), 'channel count');
  }
}

/** pageUrl 里的主机名也不许原样出去（它和片段一起进提示词） */
function nowLeaksHost(prompt) {
  return prompt.indexOf(SECRET_HOST) < 0;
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
