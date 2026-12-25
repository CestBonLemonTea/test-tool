'use strict';
/**
 * shared/redactTool.js —— 工具箱「数据脱敏」卡片的纯函数（v1.17.0）。
 *
 * 为什么单独一层而不是在 Toolbox.tsx 里调 maskText：
 *   1. 手动贴进来的东西最常见的是一段 JSON（接口响应 / 请求体）。直接对 JSON 文本
 *      跑 `redact.maskText` 会出事：`"Authorization": "Bearer abc..."` 那条规则只吃
 *      凭证本体，但 Bearer 后面的 `\S+` 会把结尾的引号、逗号甚至整段一起吞掉 ——
 *      实测输出不再是合法 JSON（JSON.parse 直接 Bad control character）。
 *      所以「能 parse 成对象 / 数组」的输入先按结构走：字段名脱敏（maskByName）→
 *      再对字符串叶子跑文本规则 → 重新 stringify，保证输出仍是合法 JSON。
 *   2. 「账号类也打码」是用户拍板的工具内行为（默认开、可关）：全站 secretWords
 *      口径里 username / account 不算密钥（有它的道理：记录导出 / AI 外发不该随便
 *      动账号），所以只在这个工具里额外识别账号类字段，**不改全站引擎口径**。
 *
 * 规则边界（界面上也要写）：
 *   · 只按已有规则打码：密码 / 令牌 / Cookie / Authorization / 手机号 / 邮箱 /
 *     身份证 / JWT / URL 里的密钥参数 等；姓名、地址、订单号、工号这类不在规则里的
 *     不会动 —— 它不是「保证不泄露」的合规产品，发之前自己再扫一眼。
 *   · 打码占位符固定 `***`，不可逆；幂等（已打码的再跑一次不重复计数）。
 *   · 纯函数、零依赖（只用 shared/redact.js），不写盘、不发请求、不落日志。
 */

const redact = require('./redact.js');
if (!redact || typeof redact.maskText !== 'function' || typeof redact.maskByName !== 'function') {
  throw new Error('redactTool.js 需要 shared/redact.js 的 maskText / maskByName');
}

const MASK = redact.MASK || '***';

/* ========================================================================== *
 * 一、账号类字段（只作用于这个工具）
 * ========================================================================== */

/**
 * 「账号类」字段名（归一后比较：小写、去掉下划线 / 连字符 / 空白）。
 * 覆盖英文常见写法 + 中文键；只对**原始值（字符串 / 数字）**打码，
 * `user: { ... }` 这种对象不当账号处理（否则会把整个用户档案抹掉）。
 */
const ACCOUNT_KEYS = new Set([
  'username',
  'loginname',
  'login',
  'account',
  'accountname',
  'user',
  'uid',
  '账号',
  '帐号',
  '用户名',
  '登录名',
  '登录账号'
]);

function normName(name) {
  return String(name === undefined || name === null ? '' : name)
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/** 这个字段名算不算「账号类」 */
function isAccountKey(name) {
  return ACCOUNT_KEYS.has(normName(name));
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  // JSON 分支的入参一定来自 JSON.parse，这里只需 JSON 可表达的深拷贝
  return JSON.parse(JSON.stringify(v));
}

/** 原始值（字符串 / 数字）才当成账号；对象 / 数组 / 布尔 / null 不动 */
function accountPrimitive(v) {
  if (typeof v === 'number') return true;
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (s === MASK || /^\*+$/.test(s)) return false; // 已经打过码：幂等
  return true;
}

/**
 * 结构里的账号字段：命中就把**这一层的原始值**换成 ***（不整棵子树抹平）。
 * hits 的 path 用 `data.username` / `accounts[0].loginName` 这种点路径。
 */
function maskAccountsInTree(node, trail, hits) {
  if (Array.isArray(node)) {
    node.forEach((item, idx) => maskAccountsInTree(item, trail + '[' + idx + ']', hits));
    return node;
  }
  if (!isPlainObject(node)) return node;
  for (const k of Object.keys(node)) {
    const v = node[k];
    const childTrail = trail ? trail + '.' + k : k;
    if (isAccountKey(k) && accountPrimitive(v)) {
      node[k] = MASK;
      hits.push({ path: childTrail, kind: 'account' });
      continue;
    }
    maskAccountsInTree(v, childTrail, hits);
  }
  return node;
}

/* ========================================================================== *
 * 二、字符串叶子跑文本规则
 * ========================================================================== */

function maskStringLeaves(node, trail, hits) {
  if (typeof node === 'string') {
    const r = redact.maskText(node);
    for (const h of r.hits || []) hits.push({ path: trail, kind: h.kind || 'secret' });
    return r.value;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = maskStringLeaves(node[i], trail + '[' + i + ']', hits);
    return node;
  }
  if (isPlainObject(node)) {
    for (const k of Object.keys(node)) node[k] = maskStringLeaves(node[k], trail ? trail + '.' + k : k, hits);
    return node;
  }
  return node;
}

/* ========================================================================== *
 * 三、纯文本：账号类 name=value / "name": "value" 的补充规则
 * ========================================================================== */

/*
 * 只认「账号类名字 + 分隔符（: = ：） + 值」这一种形状。
 *   · 值可以是双引号 / 单引号包着，也可以是裸值（到空白、逗号、分号、&、}、] 为止）；
 *   · 名字前面不能紧贴字母数字下划线（myusername 不算）；名字后面必须紧跟分隔符
 *     （loginUrl= 不算 login）；
 *   · 值已经是 *** 的不再命中（幂等）。
 * 为什么文本也做：贴进来的往往不是严格 JSON（日志里 `username=qa_li`、cURL 的
 * `"username":"qa_li"` 被转义过等），不能只靠 JSON 分支。
 */
const ACCOUNT_TEXT_RE =
  /(^|[^A-Za-z0-9_])(["']?)(username|user_name|loginName|login_name|login|accountName|account_name|account|user|uid|账号|帐号|用户名|登录名|登录账号)\2(\s*[:=：]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;&}\]]+))/gi;

function maskAccountPairsInText(text, hits) {
  if (!text) return text;
  return text.replace(ACCOUNT_TEXT_RE, function (m, pre, q, key, sep, dq, sq, bare) {
    const val = dq !== undefined ? dq : sq !== undefined ? sq : bare;
    if (val === undefined || val === null) return m;
    const v = String(val).trim();
    if (!v || v === MASK || /^\*+$/.test(v)) return m;
    hits.push({ path: '', kind: 'account' });
    const wrapped = dq !== undefined ? '"' + MASK + '"' : sq !== undefined ? "'" + MASK + "'" : MASK;
    return pre + (q || '') + key + (q || '') + sep + wrapped;
  });
}

/* ========================================================================== *
 * 四、两个分支
 * ========================================================================== */

function redactStructured(parsed, maskAccounts) {
  const hits = [];
  const tree = clone(parsed);
  if (maskAccounts) maskAccountsInTree(tree, '', hits);
  // 按字段名认密钥（password / token / Cookie / Authorization / sessionId …）
  const byName = redact.maskByName(tree);
  for (const h of byName.hits || []) hits.push({ path: h.path || '', kind: h.kind || 'secret' });
  // 再对每个字符串叶子跑内容规则（手机号 / 邮箱 / 身份证 / JWT / URL 里的密钥参数 …）
  const value = maskStringLeaves(byName.value, '', hits);
  return { value, hits };
}

function redactPlainText(text, maskAccounts) {
  const t = redact.maskText(text);
  const hits = (t.hits || []).map((h) => ({ path: '', kind: h.kind || 'secret' }));
  let value = t.value;
  if (maskAccounts) value = maskAccountPairsInText(value, hits);
  return { value, hits };
}

/* ========================================================================== *
 * 五、对外入口
 * ========================================================================== */

/**
 * 把用户粘贴的内容脱敏。
 *
 * @param {string} input 任意文本（可能是 JSON，也可能是日志 / cURL）
 * @param {{maskAccounts?: boolean}} [opts] maskAccounts 默认 true（账号类也打码）
 * @returns {{ok:true, kind:'json'|'text'|'empty', value:string, hits:Array<{path:string,kind:string}>,
 *            count:number, summary:string}}
 *   · kind='json' 时 value 是合法 JSON（两空格缩进）；kind='text' 时只替换命中片段；
 *   · summary 是 summarizeHits 那一行中文摘要（账号类 kind='account'，标签「账号」）。
 */
function redactPasted(input, opts) {
  const text = input === undefined || input === null ? '' : String(input);
  const maskAccounts = !opts || opts.maskAccounts !== false;

  if (!text.trim()) {
    return { ok: true, kind: 'empty', value: text, hits: [], count: 0, summary: redact.summarizeHits([]) };
  }

  // 能 parse 成对象 / 数组 → 走结构分支（输出永远是合法 JSON）
  let parsed = null;
  let isStructured = false;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    isStructured = parsed !== null && typeof parsed === 'object';
  } catch (e) {
    isStructured = false;
  }

  if (isStructured) {
    const r = redactStructured(parsed, maskAccounts);
    return {
      ok: true,
      kind: 'json',
      value: JSON.stringify(r.value, null, 2),
      hits: r.hits,
      count: r.hits.length,
      summary: redact.summarizeHits(r.hits)
    };
  }

  const r = redactPlainText(text, maskAccounts);
  return {
    ok: true,
    kind: 'text',
    value: r.value,
    hits: r.hits,
    count: r.hits.length,
    summary: redact.summarizeHits(r.hits)
  };
}

module.exports = { redactPasted, isAccountKey, ACCOUNT_KEYS };
