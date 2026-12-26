'use strict';
/**
 * shared/redactTool.js —— 工具箱「数据脱敏」卡片的纯函数（v1.17.0；v1.19.0 分层脱敏：标识保留头尾、凭证整段抹）。
 *
 * 为什么单独一层而不是在 Toolbox.tsx 里调 maskText：
 *   1. 手动贴进来的东西最常见的是一段 JSON（接口响应 / 请求体）。直接对 JSON 文本
 *      跑 `redact.maskText` 会出事：`"Authorization": "Bearer abc..."` 那条规则只吃
 *      凭证本体，但 Bearer 后面的 `\S+` 会把结尾的引号、逗号甚至整段一起吞掉 ——
 *      实测输出不再是合法 JSON（JSON.parse 直接 Bad Control character）。
 *      所以「能 parse 成对象 / 数组」的输入先按结构走：字段名脱敏（maskByName）→
 *      再对字符串叶子跑文本规则 → 重新 stringify，保证输出仍是合法 JSON。
 *   2. 「账号类也打码」是用户拍板的工具内行为（默认开、可关）：全站 secretWords
 *      口径里 username / account 不算密钥（有它的道理：记录导出 / AI 外发不该随便
 *      动账号），所以只在这个工具里额外识别账号类字段，**不改全站引擎口径**。
 *   3. v1.19.0 起「打码形状」分两层（用户反馈：全都抹成 *** 太粗暴，标识类要保留一点辨识度）：
 *        · 凭证类 —— 密码 / token / Cookie / Authorization / apiKey / JWT / Bearer /
 *          PEM 私钥 / URL 里的密钥参数 —— 仍然整段 `***`（不保留任何头尾：短凭证留头尾
 *          等于白留，而且随机串保留头尾也没有「辨识」价值）；
 *        · 标识类 —— 手机号、邮箱、身份证、账号类原始值 —— 保留小部分头尾/域名：
 *            手机号 11 位   13800138000   → 138****8000   （前 3 + 4 个 * + 后 4）
 *            邮箱           asd@fgh.com   → ***@fgh.com   （本地部分整体抹掉，保留 @域名）
 *            身份证 18 位   110101199001011234 → 110101********1234（前 6 + 8 个 * + 后 4）
 *            账号           qa_li → q***i；admin → a***n；zhangsan → zh***an
 *                           （长度 ≥6 保留头 2 尾 2；3–5 保留头 1 尾 1；≤2 整体 ***）
 *          账号位置如果放的是邮箱 / 手机号 / 身份证，交给内容规则按上面的形状打（不再按账号形状二次打）。
 *   4. 标识类的部分打码由本文件先做（`maskTextPartial`），随后仍交给 `redact.maskText` 处理
 *      其余全部规则（凭证、令牌、PEM、URL 主机 host-N、敏感 query、带前缀 hex、name=value）。
 *      共享引擎 `shared/redact.js` 一字未改 —— AI 外发 / 导出 / 运行输出仍是原来的整段 ***。
 *
 * 规则边界（界面上也要写）：
 *   · 只按已有规则打码：密码 / 令牌 / Cookie / Authorization / 手机号 / 邮箱 /
 *     身份证 / JWT / URL 里的密钥参数 等；姓名、地址、订单号、工号这类不在规则里的
 *     不会动 —— 它不是「保证不泄露」的合规产品，发之前自己再扫一眼。
 *   · 部分打码不可逆，但会保留少量头尾字符 —— 发之前想一下「头尾被看到能不能接受」。
 *   · 幂等：已经打过码的值（含 `*`）再跑一次不重复处理、不计数。
 *   · 纯函数、零依赖（只用 shared/redact.js），不写盘、不发请求、不落日志。
 */

const redact = require('./redact.js');
if (!redact || typeof redact.maskText !== 'function' || typeof redact.maskByName !== 'function') {
  throw new Error('redactTool.js 需要 shared/redact.js 的 maskText / maskByName');
}

const MASK = redact.MASK || '***';

/* ========================================================================== *
 * 〇、标识类的部分打码形状（v1.19.0）
 * ========================================================================== */

/*
 * 这三个正则和 shared/redact.js 的 RULES 里 idcard / phone / email 完全同口径
 * （前后边界、位数、字符集都一样），只是替换成的形状不同 —— 共享引擎不改，
 * 工具箱这边先做部分打码；已被打过码的值带 `*`，共享引擎的对应规则自然不会再命中。
 */
const IDCARD_RE = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g;
const PHONE_RE = /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/g;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;

/** 账号值「本身就是标识」时交给内容规则去按标识形状打（邮箱/手机号/身份证），不再按账号形状二次打 */
const FULL_IDCARD_RE = /^\d{17}[\dXx]$/;
const FULL_PHONE_RE = /^1[3-9]\d{9}$/;
const FULL_EMAIL_RE = /^[\w.+-]+@[\w-]+\.[\w.]+$/;

/** 手机号 11 位：保留前 3 后 4，中间 4 位换成 ****（例：13800138000 → 138****8000） */
function partialPhone(m) {
  const s = String(m);
  return s.slice(0, 3) + '****' + s.slice(-4);
}

/** 邮箱：本地部分整体 ***，保留 @域名（例：asd@fgh.com → ***@fgh.com） */
function partialEmail(m) {
  const s = String(m);
  const at = s.lastIndexOf('@');
  if (at <= 0) return MASK;
  return '***' + s.slice(at);
}

/** 身份证 18 位：保留前 6 后 4，中间 8 位换成 ********（例：110101199001011234 → 110101********1234） */
function partialIdCard(m) {
  const s = String(m);
  return s.slice(0, 6) + '********' + s.slice(-4);
}

/**
 * 账号类原始值：保留小部分头尾，中间 ***。
 *   len ≥ 6：头 2 + *** + 尾 2（zhangsan → zh***an）
 *   3–5   ：头 1 + *** + 尾 1（qa_li → q***i；admin → a***n）
 *   ≤ 2   ：整体 ***（太短，留头尾等于没打）
 */
function partialAccount(value) {
  const chars = Array.from(String(value === undefined || value === null ? '' : value).trim());
  const len = chars.length;
  if (len <= 2) return MASK;
  if (len <= 5) return chars[0] + MASK + chars[len - 1];
  return chars.slice(0, 2).join('') + MASK + chars.slice(len - 2).join('');
}

function looksLikeIdentifier(s) {
  return FULL_IDCARD_RE.test(s) || FULL_PHONE_RE.test(s) || FULL_EMAIL_RE.test(s);
}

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

/** 原始值（字符串 / 数字）才当成账号；对象 / 数组 / 布尔 / null 不动；带 * 的视为已打码（幂等） */
function accountPrimitive(v) {
  if (typeof v === 'number') return true;
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (s.includes('*')) return false; // 已经打过码（*** 或部分形状）：幂等
  return true;
}

/**
 * 结构里的账号字段：命中就把**这一层的原始值**换成部分打码形状（不整棵子树抹平）。
 * 值是邮箱 / 手机号 / 身份证形状时跳过账号层，交给后面的内容规则按标识形状打。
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
      if (typeof v === 'string' && looksLikeIdentifier(v.trim())) continue;
      node[k] = partialAccount(v);
      hits.push({ path: childTrail, kind: 'account' });
      continue;
    }
    maskAccountsInTree(v, childTrail, hits);
  }
  return node;
}

/* ========================================================================== *
 * 二、文本规则：先做标识类的部分打码，再交给共享引擎处理其余（凭证仍整段 ***）
 * ========================================================================== */

/**
 * 对一段文本做脱敏（工具箱口径）：
 *   ① 标识类（身份证 / 手机号 / 邮箱）→ 部分打码；
 *   ② 其余全部交给 shared/redact.js 的 maskText（Bearer、JWT、各类令牌、PEM、
 *      URL 主机与敏感 query、带密钥语义前缀的 hex、name=value 凭证）—— 这些仍是整段 ***。
 * 幂等：第①步产出的形状都带 `*`，共享引擎的对应规则不会再命中；其它规则本身幂等。
 *
 * @param {string} text
 * @returns {{value:string, hits:Array<{path:string, kind:string}>}}
 */
function maskTextPartial(text) {
  if (typeof text !== 'string' || !text) return { value: text, hits: [] };

  const hits = [];
  let out = text;

  const rules = [
    { kind: 'idcard', re: IDCARD_RE, mask: partialIdCard },
    { kind: 'phone', re: PHONE_RE, mask: partialPhone },
    { kind: 'email', re: EMAIL_RE, mask: partialEmail }
  ];
  for (const rule of rules) {
    out = out.replace(rule.re, function (m) {
      if (m.includes('*')) return m; // 已打过码（例如 ***@fgh.com / 138****8000）不重复处理 → 幂等
      const masked = rule.mask(m);
      if (masked === m) return m;
      hits.push({ path: '', kind: rule.kind });
      return masked;
    });
  }

  const rest = redact.maskText(out);
  for (const h of rest.hits || []) hits.push({ path: '', kind: h.kind || 'secret' });
  return { value: rest.value, hits };
}

function maskStringLeaves(node, trail, hits) {
  if (typeof node === 'string') {
    const r = maskTextPartial(node);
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
 *   · 值可以是双引号 / 单引号包着，也可以是裸值（到空白、中英文逗号/分号/顿号/句号、
 *     &、}、] 等为止 —— v1.19.0 补上中文标点，避免把「账号：admin，密码已重置」整句吞掉）；
 *   · 名字前面不能紧贴字母数字下划线（myusername 不算）；名字后面必须紧跟分隔符
 *     （loginUrl= 不算 login）；
 *   · 值里已经带 * 的不再命中（幂等；也避免把前面内容规则打出的 ***@域名 / 138****8000 二次打码）。
 * 为什么文本也做：贴进来的往往不是严格 JSON（日志里 `username=qa_li`、cURL 的
 * `"username":"qa_li"` 被转义过等），不能只靠 JSON 分支。
 */
const ACCOUNT_TEXT_RE =
  /(^|[^A-Za-z0-9_])(["']?)(username|user_name|loginName|login_name|login|accountName|account_name|account|user|uid|账号|帐号|用户名|登录名|登录账号)\2(\s*[:=：]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;&}\]，；。、！？）】」』]+))/gi;

function maskAccountPairsInText(text, hits) {
  if (!text) return text;
  return text.replace(ACCOUNT_TEXT_RE, function (m, pre, q, key, sep, dq, sq, bare) {
    const val = dq !== undefined ? dq : sq !== undefined ? sq : bare;
    if (val === undefined || val === null) return m;
    const v = String(val).trim();
    if (!v || v.includes('*')) return m;
    const masked = partialAccount(v);
    hits.push({ path: '', kind: 'account' });
    const wrapped = dq !== undefined ? '"' + masked + '"' : sq !== undefined ? "'" + masked + "'" : masked;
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
  // 按字段名认密钥（password / token / Cookie / Authorization / sessionId …）→ 整段 ***
  const byName = redact.maskByName(tree);
  for (const h of byName.hits || []) hits.push({ path: h.path || '', kind: h.kind || 'secret' });
  // 再对每个字符串叶子跑内容规则（手机号/邮箱/身份证部分打码；其余凭证类整段 ***）
  const value = maskStringLeaves(byName.value, '', hits);
  return { value, hits };
}

function redactPlainText(text, maskAccounts) {
  const t = maskTextPartial(text);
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
 *   · 标识类（手机号/邮箱/身份证/账号）是部分打码；凭证类（密码/令牌/Cookie/Authorization…）整段 ***；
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

module.exports = { redactPasted, isAccountKey, ACCOUNT_KEYS, partialAccount, maskTextPartial };
