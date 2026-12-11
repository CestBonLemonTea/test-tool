'use strict';
/**
 * 脱敏纯函数（v0.82.6）。
 *
 * ============================================================
 * 这个模块的定位
 * ============================================================
 * 给「把记录发给别人 / 写进日志 / 交给 MCP 服务」之前做的最后一道处理：
 * 密码类字段整体打成 `***`，正文里的手机号 / 邮箱 / 身份证 / 令牌按正则打掉。
 *
 * 三条硬约束（改之前先想清楚）：
 *   1. **纯函数、零依赖**：不 require electron / fs / path，前端也能直接 import；
 *      唯一依赖是 collections.js（纯数据），用来取 secretPaths。
 *   2. **不改入参**：maskRecord / maskEverything 都返回深拷贝后的新对象，
 *      调用方拿到的原对象一个字节都不动（否则「脱敏」会反过来毁掉本地数据）。
 *   3. **幂等**：已经打过码的内容再跑一次，值不变、hits 为空数组。
 *      幂等不是锦上添花 —— 嵌入 → 导出 → 再嵌入时，重复统计会让 UI 谎报数量。
 *
 * 打码形状固定是 `***`（不保留首尾字符）：保留首尾看着「更像真的」，
 * 但三五个字符凑一起就可能拼出原值，尤其密码短的时候。宁可直接抹平。
 *
 * 用法：
 *   const { maskEverything, summarizeHits } = require('./redact');
 *   const { value, hits } = maskEverything('sites', site);
 *   logger.info('站点快照：' + summarizeHits(hits));
 */

const { COLLECTION_MAP } = require('./collections.js');

/** 唯一的打码占位符。别改成「前3后2」，理由见文件头。 */
const MASK = '***';

/* ============================================================
 * 1. 基础：值 / 路径 / 深拷贝
 * ============================================================ */

/**
 * 把一个值打成 `***`。参数只是为了调用处读起来自然，实际不参与计算。
 * @returns {string} 恒为 '***'
 */
function maskValue() {
  return MASK;
}

/**
 * 取某个集合声明的全部 `secretPaths`（拍平成一维数组）。
 *
 * 只认字段上的 `secretPaths`，不认 `type: 'secret'`：
 * 后者是「顶层密钥字段」的老写法，目前 collections.js 里一个都没有，
 * 混在一起会让「列出来的路径」和「实际打的字段」对不上。
 *
 * @param {string|object} collection 集合 key（如 'sites'），也可以直接传集合定义对象
 * @returns {string[]} 例：['accounts[].password', 'variables[].value']；未知集合 → []
 */
function secretPathsOf(collection) {
  const conf = typeof collection === 'string' ? COLLECTION_MAP[collection] : collection;
  if (!conf || !Array.isArray(conf.fields)) return [];
  const out = [];
  for (const f of conf.fields) {
    if (f && Array.isArray(f.secretPaths)) out.push(...f.secretPaths);
  }
  return out;
}

/** 只认「普通对象 / 数组」的深拷贝；Date、Map 这类原样返回（脱敏不碰它们） */
function isPlainObject(v) {
  if (!v || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = clone(value[k]);
    return out;
  }
  return value;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function joinTrail(trail, key) {
  return trail ? trail + '.' + key : String(key);
}

/**
 * 解析 `accounts[].password` 这类路径。
 * 支持：`a.b`、`a[].b`、`a[][]`、`a[0].b`。
 * @returns {Array<{key:string|null, array:boolean, index:number|null}>}
 */
function parsePath(p) {
  const tokens = [];
  for (const seg of String(p || '').split('.')) {
    if (!seg) continue;
    const b = seg.indexOf('[');
    const key = b < 0 ? seg : seg.slice(0, b);
    if (key) tokens.push({ key, array: false, index: null });
    if (b < 0) continue;
    const re = /\[([^\]]*)\]/g;
    let m;
    while ((m = re.exec(seg.slice(b)))) {
      const inner = m[1].trim();
      if (!inner) tokens.push({ key: null, array: true, index: null });
      else if (/^\d+$/.test(inner)) tokens.push({ key: null, array: false, index: Number(inner) });
      else tokens.push({ key: inner, array: false, index: null });
    }
  }
  return tokens;
}

/* ============================================================
 * 2. 按 secretPaths 打码（结构级）
 * ============================================================ */

/** 把一个容器上的某个位置打成 `***`，顺便记一笔命中的具体路径 */
function maskLeafAt(container, key, path, hits) {
  const v = container[key];
  // 空值没什么可泄露的；已经打过码的跳过 —— 这两条就是「幂等」的落点
  if (v === undefined || v === null || v === '') return;
  if (v === MASK) return;
  container[key] = MASK;
  hits.push({ path, kind: 'secret' });
}

function walkMask(node, tokens, i, trail, hits) {
  const tok = tokens[i];
  if (!tok) return;
  const last = i === tokens.length - 1;

  /* 普通字段（可能中途断掉：字段不存在、不是对象、值是 null） */
  if (tok.key !== null) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    if (!hasOwn(node, tok.key)) return;
    const childTrail = joinTrail(trail, tok.key);
    if (last) {
      maskLeafAt(node, tok.key, childTrail, hits);
      return;
    }
    walkMask(node[tok.key], tokens, i + 1, childTrail, hits);
    return;
  }

  /* `[]`：当前节点自己是个数组，逐个元素往下走 */
  if (tok.array) {
    if (!Array.isArray(node)) return;
    node.forEach((item, idx) => {
      const t = trail + '[' + idx + ']';
      if (last) maskLeafAt(node, idx, t, hits);
      else walkMask(item, tokens, i + 1, t, hits);
    });
    return;
  }

  /* `[0]`：只取指定下标 */
  if (tok.index !== null) {
    if (!Array.isArray(node) || tok.index >= node.length) return;
    const t = trail + '[' + tok.index + ']';
    if (last) maskLeafAt(node, tok.index, t, hits);
    else walkMask(node[tok.index], tokens, i + 1, t, hits);
  }
}

/**
 * 按集合的 secretPaths 打码（只打结构，不跑正则 —— 正则那一步在 maskText）。
 *
 * @param {string|object} collection 集合 key 或集合定义
 * @param {any} data 一条记录
 * @returns {{value:any, hits:Array<{path:string, kind:string}>}}
 *   value 是**新对象**，入参不被修改；hits 里 path 是具体到下标的路径（`accounts[0].password`）
 */
function maskRecord(collection, data) {
  const hits = [];
  const value = clone(data);
  for (const p of secretPathsOf(collection)) {
    walkMask(value, parsePath(p), 0, '', hits);
  }
  return { value, hits };
}

/* ============================================================
 * 3. 地址：主机名换成 host-N
 * ============================================================
 * 为什么只换主机名：路径和查询串是排查问题的关键信息（哪个接口、哪个单号），
 * 主机名才是「这是哪家公司 / 哪个环境」。端口保留，因为 :8080 往往就是「测试环境」的线索。
 *
 * 编号按**首次出现的顺序**递推（host-1、host-2…），同一个主机名永远同一个号：
 * 随机编号会让同一份数据两次导出对不上，日志里也没法对照。
 */
const hostSeq = new Map();

/** 把 authority 拆成「主机部分」和「端口部分」，IPv6 的字面量带方括号 */
function splitHostPort(hostPart) {
  if (hostPart.charAt(0) === '[') {
    const close = hostPart.indexOf(']');
    if (close < 0) return { host: hostPart, port: '' };
    return { host: hostPart.slice(0, close + 1), port: hostPart.slice(close + 1) };
  }
  const c = hostPart.indexOf(':');
  return c < 0
    ? { host: hostPart, port: '' }
    : { host: hostPart.slice(0, c), port: hostPart.slice(c) };
}

/**
 * 主机名换成 `host-N`，协议 / 端口 / 路径 / 查询串 / 锚点原样保留。
 * 非 URL（含相对路径、mailto 这种没有 `//` 的）原样返回。
 *
 * @param {string} url
 * @returns {string}
 */
function maskUrl(url) {
  if (typeof url !== 'string' || !url) return url;

  // 先用 URL 判一次「这是不是合法 URL」，失败就原样返回
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return url;
  }
  if (!parsed.hostname) return url;

  // 用字符串替换而不是 url.toString()：后者会补尾部斜杠、重排百分号编码，
  // 把「原样保留路径和查询串」这条承诺破坏掉。
  const schemeAt = url.indexOf('://');
  if (schemeAt < 0) return url;
  const authStart = schemeAt + 3;

  let authEnd = url.length;
  for (const ch of ['/', '?', '#']) {
    const k = url.indexOf(ch, authStart);
    if (k >= 0 && k < authEnd) authEnd = k;
  }
  const authority = url.slice(authStart, authEnd);
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at + 1) : '';
  const { host, port } = splitHostPort(authority.slice(at + 1));
  if (!host) return url;

  // 已经是 host-N 的，不再分配新号 —— 这是 maskText 幂等的关键
  if (/^host-\d+$/.test(host)) return url;

  const key = host.toLowerCase();
  let n = hostSeq.get(key);
  if (!n) {
    n = hostSeq.size + 1;
    hostSeq.set(key, n);
  }
  return url.slice(0, authStart) + userinfo + 'host-' + n + port + url.slice(authEnd);
}

/* ============================================================
 * 4. 文本：正则打码
 * ============================================================
 * 顺序有讲究：
 *   地址先换（否则 host 里的字母会被后面的规则误伤），
 *   身份证先于手机号（18 位里可能嵌着 11 位手机号的形状），
 *   Bearer 单独处理（要保留 `Bearer ` 这个词，只吃掉后面那串凭证）。
 *
 * 每条规则都带边界：
 *   · 手机号前面不能是数字、后面不能是数字 —— 否则订单号 / 时间戳 / 端口会被切片；
 *   · 16 进制串前后不能是字母数字 —— 否则长哈希的一部分会被截出来打码，反而留下半截。
 */

/** 一串匹配到的片段整体换成 ***；已经是 *** 的不重复计数 */
function makeReplacer(kind, hits) {
  return function replacer(m) {
    if (m === MASK) return m;
    hits.push({ path: '', kind });
    return MASK;
  };
}

const RULES = [
  // 身份证 18 位（末位可能是 X）
  { kind: 'idcard', re: /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g },
  // 中国大陆手机号
  { kind: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  // 邮箱
  { kind: 'email', re: /[\w.+-]+@[\w-]+\.[\w.]+/g },
  // 裸 JWT（三段、前两段都以 eyJ 起头）
  { kind: 'jwt', re: /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g },
  // sk- 开头的密钥
  { kind: 'token', re: /sk-[A-Za-z0-9]{16,}/g },
  // 32 / 40 / 64 位连续十六进制（MD5 / SHA1 / SHA256）
  { kind: 'token', re: /(?<![0-9A-Za-z])(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40}|[0-9a-fA-F]{32})(?![0-9A-Za-z])/g }
];

/** 文本里的 URL：匹配后再把尾部的标点还回去（「见 https://x.com。」里的句号不是地址） */
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT = /[.,;:!?)}\]>"'。，；：！？）】」』]+$/;

/**
 * 对一段文本做脱敏：先换地址主机名，再按正则打码。
 *
 * @param {string} text
 * @returns {{value:string, hits:Array<{path:string, kind:string}>}}
 *   hits 里 path 恒为 ''（文本没有字段路径，调用方可自行补上下文）
 */
function maskText(text) {
  if (typeof text !== 'string' || !text) return { value: text, hits: [] };

  const hits = [];
  let out = text;

  out = out.replace(URL_RE, function (m) {
    const tail = (TRAILING_PUNCT.exec(m) || [''])[0];
    const body = tail ? m.slice(0, m.length - tail.length) : m;
    const masked = maskUrl(body);
    if (masked !== body) hits.push({ path: '', kind: 'host' });
    return masked + tail;
  });

  // Bearer：只吃凭证本体，保留 `Bearer ` 前缀
  out = out.replace(/(Bearer\s+)(\S+)/g, function (m, head, token) {
    if (token === MASK) return m;
    hits.push({ path: '', kind: 'jwt' });
    return head + MASK;
  });

  for (const rule of RULES) {
    out = out.replace(rule.re, makeReplacer(rule.kind, hits));
  }

  return { value: out, hits };
}

/* ============================================================
 * 5. 组合入口
 * ============================================================ */

/**
 * 对结构里**每个字符串**跑一遍 maskText（密钥字段此时已经是 `***`，不会被二次计数）。
 * @returns {any} 新的结构
 */
function mapStrings(node, trail, hits) {
  if (typeof node === 'string') {
    const r = maskText(node);
    for (const h of r.hits) hits.push({ path: trail, kind: h.kind });
    return r.value;
  }
  if (Array.isArray(node)) {
    return node.map((v, i) => mapStrings(v, trail + '[' + i + ']', hits));
  }
  if (isPlainObject(node)) {
    const out = {};
    for (const k of Object.keys(node)) out[k] = mapStrings(node[k], joinTrail(trail, k), hits);
    return out;
  }
  return node;
}

/**
 * 主入口：结构打码 + 文本打码，hits 合并。
 *
 * 顺序是先结构后文本：密钥字段先变成 `***`，就不会被正则阶段重复算一次，
 * hits 的数量才对得上「界面说几处、日志里几行」。
 *
 * @param {string|object} collection 集合 key 或集合定义
 * @param {any} data 一条记录
 * @returns {{value:any, hits:Array<{path:string, kind:string}>}}
 */
function maskEverything(collection, data) {
  const rec = maskRecord(collection, data);
  const hits = rec.hits.slice();
  const value = mapStrings(rec.value, '', hits);
  return { value, hits };
}

/* ============================================================
 * 6. 按字段名打码（v0.85.0）
 * ============================================================
 * 为什么需要这一层：maskRecord 只认 collections.js 里声明的 secretPaths，
 * maskText 只认「值的形状」（11 位数字、eyJ 开头…）。
 * 字段名叫 `token`、值却是 `abc123` 的，两道都拦不住 —— 这是规划里点名的真洞。
 *
 * **故意不塞进 maskEverything**：test-redact.cjs 的 96 项锁着 hit 数量，
 * 合并进去那批断言必红。需要这一层的调用方（shared/shareForModel.js）自己叠加，
 * 两类命中分开计数，谁的功劳算谁的。
 *
 * 两种真实形状都要盖：
 *   a) `headers: [{name, value}]`（还有 `{key, value}` / `{name, val}`）—— 按 name 判，
 *      命中就把**同一项的** value 打成 `***`，name 本身留着（它是选择器不是秘密）；
 *   b) body / 普通对象里的键名命中 —— 该键的值整体打成 `***`，
 *      值是对象 / 数组也一起抹平（留着结构等于把「有哪些字段」也发出去了）。
 */

/**
 * 命中就打码的字段名。比较前统一小写、去掉 `-` 和 `_`：
 * 于是 `X-API-Key`、`x_api_key`、`xApiKey` 都归一到同一个词。
 */
const SECRET_KEY_WORDS = [
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'api-key',
  'apikey',
  'session',
  'sessionid',
  'csrf',
  'x-api-key'
];

/** 归一后的词表（api-key/apikey、set-cookie 重复归一，Set 自动去重） */
const SECRET_NAME_SET = new Set(SECRET_KEY_WORDS.map((w) => w.toLowerCase().replace(/[-_]/g, '')));

/** header 条目里「名字」可能挂在哪个键上 */
const HEADER_NAME_KEYS = ['name', 'key'];
/** header 条目里「值」可能挂在哪个键上 */
const HEADER_VALUE_KEYS = ['value', 'val'];

/** 字段名归一：小写 + 去掉 `-` / `_`（`X-API-Key` → `xapikey`） */
function normalizeName(name) {
  return String(name === undefined || name === null ? '' : name)
    .toLowerCase()
    .replace(/[-_]/g, '');
}

/** 这个字段名是不是密钥类（不区分大小写、忽略 `-` / `_`） */
function isSecretName(name) {
  return SECRET_NAME_SET.has(normalizeName(name));
}

/**
 * 判断一个对象是不是「header 条目」形状。
 * @returns {{nameKey:string, valueKey:string}|null} 命中 `{name|key, value|val}` 才返回
 */
function headerShapeOf(node) {
  let nameKey = null;
  for (const k of HEADER_NAME_KEYS) {
    if (hasOwn(node, k) && typeof node[k] === 'string') {
      nameKey = k;
      break;
    }
  }
  if (!nameKey) return null;
  for (const k of HEADER_VALUE_KEYS) {
    if (hasOwn(node, k)) return { nameKey, valueKey: k };
  }
  return null;
}

/**
 * 递归按名打码（就地改传入的**副本**，调用方给的是 clone 的结果）。
 * 空值 / 已经是 `***` 的一律跳过 —— 这两条就是本函数的幂等落点。
 */
function walkByName(node, trail, hits) {
  if (Array.isArray(node)) {
    node.forEach((item, idx) => {
      const t = trail + '[' + idx + ']';
      node[idx] = walkByName(item, t, hits);
    });
    return node;
  }
  if (!isPlainObject(node)) return node;

  const shape = headerShapeOf(node);
  for (const k of Object.keys(node)) {
    const childTrail = joinTrail(trail, k);
    const v = node[k];
    // 形状 a：整条是 header 条目，且它的 name 命中词表
    const byHeaderName = !!shape && k === shape.valueKey && isSecretName(node[shape.nameKey]);
    if (byHeaderName || isSecretName(k)) {
      if (v === undefined || v === null || v === '') continue;
      if (v === MASK) continue;
      node[k] = MASK;
      hits.push({ path: childTrail, kind: 'secret' });
      continue;
    }
    node[k] = walkByName(v, childTrail, hits);
  }
  return node;
}

/**
 * 按字段名打码：字段名命中词表就把值打成 `***`（含 headers 的 `{name, value}` 形状）。
 *
 * @param {any} data 任意结构（记录 / 一段已解析的响应）
 * @returns {{value:any, hits:Array<{path:string, kind:string}>}}
 *   value 是**新对象**，入参一个字节都不动；hits 的 kind 恒为 'secret'，
 *   path 具体到位置（`headers[0].value`、`body.token`）；幂等。
 */
function maskByName(data) {
  const hits = [];
  const value = walkByName(clone(data), '', hits);
  return { value, hits };
}

/* ============================================================
 * 7. 路径脱敏（v0.85.0）
 * ============================================================
 * 路径本身就是情报：`D:\AI_Workspace\客户A项目\src\Order.java` 一眼看出甲方是谁、
 * 内部工程叫什么。只给 digest / paste 出口用 —— 记录出口走的是集合脱敏，不掺这个。
 *
 * 折叠规则（按规划原文）：
 *   盘符（或 UNC 的 `\\server\share`）保留不动；
 *   中间**每一段**换成 `…`；最后两段（父目录 + 文件名含后缀）原样保留。
 *   剩余段 ≤2 段时没有「中间段」，原样返回 —— 别把 `D:\src\Order.java` 也折了，
 *   那种路径折完反而没法用。
 *
 * 幂等：折完的路径（`D:\…\…\src\Order.java`）再跑一次，折叠结果与原串相同 → 不计数。
 */

/** 路径尾部可能粘着的标点（`见 D:\a\b\c.java。` 里的句号不是文件名） */
const PATH_TRAILING_PUNCT = /[.,;:!?)}\]>"'。，；：！？）】」』]+$/;

/**
 * 文本里疑似 Windows 绝对路径的片段：
 *   盘符起头 `X:\` / `X:/`，或者 UNC 起头 `\\server\share`。
 * 尾部吃到空白 / 引号 / 尖括号 / 逗号 / 分号 / 竖线为止（中文标点由 PATH_TRAILING_PUNCT 剥）。
 *
 * 开头那个 lookbehind 是必须的：没有它 `https://x/api` 里的 `s:/` 会被当成 `S:` 盘符，
 * 把 URL 折成 `https:/…/api` —— 地址已经被 maskText 换成 host-N 了，不能再毁一次。
 */
const WIN_PATH_RE = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s"'`]+[\\/][^\\/\s"'`]+)[^\s"'`<>,;|]*/g;

/** 折叠 `…` 用这个字符（半个省略号，明确表示「这里被吃掉了」） */
const PATH_ELLIPSIS = '…';

/**
 * 折一条「纯路径」字符串。
 * @param {string} p 例：`D:\a\b\c\Order.java`、`\\srv\share\a\b\c.java`
 * @returns {string|null} 折好的路径；不需要折（段数太少 / 不是绝对路径）→ null
 */
function foldPath(p) {
  let head = '';
  let sep = '\\';
  let body = '';
  let m;

  if ((m = /^([A-Za-z]:)([\\/])([\s\S]*)$/.exec(p))) {
    head = m[1];
    sep = m[2];
    body = m[3];
  } else if ((m = /^(\\\\[^\\/]+[\\/][^\\/]+)([\\/]?)([\s\S]*)$/.exec(p))) {
    // UNC：`\\server\share` 是「谁共享的」，属于前缀，不许动
    head = m[1];
    sep = m[2] || '\\';
    body = m[3];
  } else {
    return null;
  }

  const segs = body.split(/[\\/]+/).filter(Boolean);
  // 盘符 / `\\server\share` 之外还剩 ≤2 段：没有中间段可换，原样
  if (segs.length < 3) return null;

  const keep = segs.slice(-2);
  const middles = segs.slice(0, segs.length - 2).map(() => PATH_ELLIPSIS);
  return head + sep + middles.concat(keep).join(sep);
}

/**
 * 把文本里的 Windows 绝对路径折叠掉（中间段换 `…`，保留盘符 + 最后两段）。
 * 非路径字符串、非字符串入参原样返回。
 *
 * @param {string} text 可以是一整条路径，也可以是夹在文本/命令里的路径
 * @returns {{value:string, hits:Array<{path:string, kind:string}>}} hits 的 kind 恒为 'path'
 */
function maskPath(text) {
  if (typeof text !== 'string' || !text) return { value: text, hits: [] };
  const hits = [];
  const value = text.replace(WIN_PATH_RE, function (m) {
    const tail = (PATH_TRAILING_PUNCT.exec(m) || [''])[0];
    const body = tail ? m.slice(0, m.length - tail.length) : m;
    const folded = foldPath(body);
    if (!folded || folded === body) return m;
    hits.push({ path: '', kind: 'path' });
    return folded + tail;
  });
  return { value, hits };
}

/* ============================================================
 * 8. 一句话摘要
 * ============================================================ */

const KIND_LABEL = {
  secret: '密钥',
  token: '密钥串',
  jwt: '令牌',
  idcard: '身份证',
  phone: '手机号',
  email: '邮箱',
  host: '主机名',
  path: '路径'
};

/** 固定顺序：同一批数据每次摘要措辞一致，日志 diff 才看得懂（新 kind 只能追加在末尾） */
const KIND_ORDER = ['secret', 'token', 'jwt', 'idcard', 'phone', 'email', 'host', 'path'];

/**
 * hits → 一行中文摘要，给 UI 和日志用。
 * @param {Array<{path:string, kind:string}>} hits
 * @returns {string} 例：`已脱敏 3 处（密钥 2、手机号 1）`
 */
function summarizeHits(hits) {
  const list = Array.isArray(hits) ? hits.filter(Boolean) : [];
  if (!list.length) return '未发现需要脱敏的内容';

  const counts = Object.create(null);
  for (const h of list) {
    const k = h.kind || 'secret';
    counts[k] = (counts[k] || 0) + 1;
  }

  const parts = [];
  for (const k of KIND_ORDER) {
    if (counts[k]) parts.push(KIND_LABEL[k] + ' ' + counts[k]);
  }
  for (const k of Object.keys(counts)) {
    if (KIND_ORDER.indexOf(k) < 0) parts.push(k + ' ' + counts[k]);
  }

  return '已脱敏 ' + list.length + ' 处（' + parts.join('、') + '）';
}

module.exports = {
  MASK,
  maskValue,
  secretPathsOf,
  maskRecord,
  maskUrl,
  maskText,
  maskEverything,
  maskByName,
  maskPath,
  summarizeHits
};
