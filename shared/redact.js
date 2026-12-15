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

/**
 * 「JSON 字符串形态的容器」→ 解析后的数组 / 普通对象；不是就返回 null。
 *
 * 为什么必须有这一步（v1.3.7，审查报告 P0-2）：
 *   sites.accounts / sites.variables 在正常表单路径下存的是 **JSON 字符串**
 *   （[{"account":"admin","password":"…"}]），而 secretPaths 的走法要求数组 / 对象。
 *   少了这一步，结构打码一条都命中不了，整段明文直接外发给模型 / MCP。
 *
 * 只认 trim 后以 `[` / `{` 开头且 JSON.parse 成功、结果是数组或普通对象的情况：
 *   · `5` / `"abc"` / `true` / `null` 这些不是容器，直接放弃（不当 JSON 处理）；
 *   · 解析失败（裸文本）返回 null，调用方按普通字符串处理；
 *   · 超大字符串不解析（脱敏是外发前最后一道工序，不能被一个 10MB 的正文拖死）。
 *
 * @param {any} s
 * @returns {Array|Object|null}
 */
const JSON_STRING_MAX_CHARS = 1000000;
function parseJsonContainer(s) {
  if (typeof s !== 'string' || !s) return null;
  if (s.length > JSON_STRING_MAX_CHARS) return null;
  const t = s.trim();
  if (!t) return null;
  const c = t.charAt(0);
  if (c !== '[' && c !== '{') return null;
  try {
    const v = JSON.parse(s);
    if (Array.isArray(v)) return v;
    if (isPlainObject(v)) return v;
    return null;
  } catch (e) {
    return null;
  }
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
  /*
   * 空值没什么可泄露的；已经打过码的跳过 —— 这两条就是「幂等」的落点。
   * 布尔同样跳过（P3-1 的同一条口径）：`password: true` 这种是标志位不是秘密，
   * 抹掉之后下游读不出「这里原来是个密钥字段」。
   */
  if (v === undefined || v === null || v === '') return;
  if (typeof v === 'boolean') return;
  if (v === MASK) return;
  container[key] = MASK;
  hits.push({ path, kind: 'secret' });
}

/**
 * 按路径打码，返回处理后的节点（**可能换掉引用** —— JSON 字符串要还原成字符串）。
 *
 * @param {any} node 当前节点
 * @param {Array<{key:string|null, array:boolean, index:number|null}>} tokens 路径段
 * @param {number} i 当前段下标
 * @param {string} trail 命中路径前缀
 * @param {Array<{path:string, kind:string}>} hits 命中累加器
 * @returns {any} 处理后的节点（除了 JSON 字符串被 stringify 回去，其余是就地改）
 */
function walkMask(node, tokens, i, trail, hits) {
  const tok = tokens[i];
  if (!tok) return node;
  const last = i === tokens.length - 1;

  /* 字符串形态的容器（P0-2）：解析 → 递归 → 真有命中才 stringify 回去。
   * 「真有命中才写回」是两条硬约束的落点：
   *   · 没命中时原字符串一个字节都不动（否则等于把用户的 JSON 格式重排了）；
   *   · 幂等：打码后写回的是同一串，第二次跑命中为空、值不变。 */
  if (typeof node === 'string') {
    const parsed = parseJsonContainer(node);
    if (!parsed) return node;
    const before = hits.length;
    const next = walkMask(parsed, tokens, i, trail, hits);
    if (hits.length === before) return node;
    return JSON.stringify(next);
  }

  /* 普通字段（可能中途断掉：字段不存在、不是对象、值是 null） */
  if (tok.key !== null) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    if (!hasOwn(node, tok.key)) return node;
    const childTrail = joinTrail(trail, tok.key);
    if (last) {
      maskLeafAt(node, tok.key, childTrail, hits);
      return node;
    }
    node[tok.key] = walkMask(node[tok.key], tokens, i + 1, childTrail, hits);
    return node;
  }

  /* `[]`：当前节点自己是个数组，逐个元素往下走 */
  if (tok.array) {
    if (!Array.isArray(node)) return node;
    node.forEach((item, idx) => {
      const t = trail + '[' + idx + ']';
      if (last) maskLeafAt(node, idx, t, hits);
      else node[idx] = walkMask(item, tokens, i + 1, t, hits);
    });
    return node;
  }

  /* `[0]`：只取指定下标 */
  if (tok.index !== null) {
    if (!Array.isArray(node) || tok.index >= node.length) return node;
    const t = trail + '[' + tok.index + ']';
    if (last) maskLeafAt(node, tok.index, t, hits);
    else node[tok.index] = walkMask(node[tok.index], tokens, i + 1, t, hits);
  }
  return node;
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
  let value = clone(data);
  for (const p of secretPathsOf(collection)) {
    value = walkMask(value, parsePath(p), 0, '', hits);
  }
  return { value, hits };
}

/* ============================================================
 * 3. 地址：主机名换成 host-N
 * ============================================================
 * 主机名换成 host-N；端口 / 路径保留 —— 路径是排查问题的关键信息（哪个接口、哪个单号），
 * 主机名才是「这是哪家公司 / 哪个环境」；:8080 往往就是「测试环境」的线索。
 *
 * v1.3.7 补了两个口子（审查报告 P1-6）：
 *   · **userinfo**（`https://user:pass@host/`）：整段打成 `***` —— 那两段就是账号密码；
 *   · **查询串里的敏感参数**（`?token=…&password=…`）：值打成 `***`，参数名留着
 *     （留着才知道这里原来有个 token，而且不敏感的参数照常可读）。
 *
 * 编号按**首次出现的顺序**递推（host-1、host-2…），同一个主机名永远同一个号：
 * 随机编号会让同一份数据两次导出对不上，日志里也没法对照。
 */
const hostSeq = new Map();

/**
 * 查询串里「值不能明文出去」的参数名。
 * 比对前统一小写、去掉 `-` / `_` —— 于是 `access_token` / `accessToken` / `access-token`
 * 归到同一个词，和 isSecretName 的口径一致。
 */
const SECRET_QUERY_NAMES = [
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'password',
  'passwd',
  'pwd',
  'secret',
  'client_secret',
  'key',
  'api_key',
  'apikey',
  'access_key',
  'private_key',
  'session',
  'sessionid',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'code',
  'sig',
  'signature',
  'sign',
  'passphrase'
];

/** 精确匹配用的（code / sig / key 这些不能按子串判，否则 zipcode / design 全中）。 */
const SECRET_QUERY_SET = new Set(SECRET_QUERY_NAMES.map((w) => w.toLowerCase().replace(/[-_]/g, '')));

/** 子串匹配用的（token / secret / password … 出现在参数名里就算）。 */
const SECRET_QUERY_MARKERS = ['token', 'secret', 'password', 'passwd', 'pwd', 'apikey', 'accesskey', 'privatekey', 'credential', 'session', 'authorization', 'signature'];

/** 这个查询参数名是不是「值不能明文出去」 */
function isSecretQueryName(name) {
  const n = String(name === undefined || name === null ? '' : name)
    .toLowerCase()
    .replace(/[-_]/g, '');
  if (!n) return false;
  if (SECRET_QUERY_SET.has(n)) return true;
  for (const m of SECRET_QUERY_MARKERS) if (n.indexOf(m) >= 0) return true;
  return false;
}

/**
 * 把查询串（不含 `?`）里的敏感参数值换成 `***`。
 * @param {string} query 例：`token=abc123&q=1`
 * @param {Array<{path:string, kind:string}>} hits
 * @returns {string}
 */
function maskQuery(query, hits) {
  if (!query) return query;
  return query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const key = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if (!val || val === MASK) return pair;
      if (!isSecretQueryName(key)) return pair;
      hits.push({ path: '', kind: 'secret' });
      return key + '=' + MASK;
    })
    .join('&');
}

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
 * 主机名换成 `host-N`；userinfo 与敏感查询参数值打成 `***`；协议 / 端口 / 路径 / 锚点保留。
 * 非 URL（含相对路径、mailto 这种没有 `//` 的）原样返回。
 *
 * **不走 `new URL` 做「是不是地址」的判定**（v1.3.7）：`URL` 解析不了 `jdbc:mysql://…`
 * 这种带冒号的复合 scheme（hostname 直接是空串），于是那类连接串整条原样放过去（P1-6）。
 * 改成字符串级解析：`scheme://authority/path?query#hash`，host 长得像主机就换号。
 *
 * @param {string} url
 * @returns {string}
 */
function maskUrl(url) {
  return maskUrlParts(url, []).value;
}

/**
 * maskUrl 的实现体：顺手把「打了什么」记进 hits —— 主机换号记 `host`，
 * userinfo / 敏感查询参数记 `secret`（maskText 的摘要要分得出这两类）。
 *
 * @param {string} url
 * @param {Array<{path:string, kind:string}>} hits
 * @returns {{value:string}}
 */
function maskUrlParts(url, hits) {
  const same = { value: url };
  if (typeof url !== 'string' || !url) return same;

  // 用字符串替换而不是 url.toString()：后者会补尾部斜杠、重排百分号编码，
  // 把「原样保留路径和查询串」这条承诺破坏掉。
  const schemeAt = url.indexOf('://');
  if (schemeAt <= 0) return same;
  // scheme 必须像个协议名（`https` / `jdbc:mysql` 都算；带空格的不是地址）
  if (!/^[A-Za-z][A-Za-z0-9+.:-]*$/.test(url.slice(0, schemeAt))) return same;
  const authStart = schemeAt + 3;

  let authEnd = url.length;
  for (const ch of ['/', '?', '#']) {
    const k = url.indexOf(ch, authStart);
    if (k >= 0 && k < authEnd) authEnd = k;
  }
  const authority = url.slice(authStart, authEnd);
  const at = authority.lastIndexOf('@');
  const rawUserinfo = at >= 0 ? authority.slice(0, at) : '';
  const { host, port } = splitHostPort(authority.slice(at + 1));
  if (!host) return same;
  /*
   * host 得长得像主机：字母数字 / 点 / 短横 / 下划线 / 百分号，IPv6 带方括号，
   * **还要认 Unicode 字母**（中文域名 / 国际化域名，内网测试站很常见 —— 原来用
   * `new URL()` 会被转成 punycode 从而打码，换成字符串解析之后这里要是只认 ASCII
   * 就成了新的漏打）。
   */
  if (!/^\[[0-9A-Fa-f:.%]+\]$/.test(host) && !/^[\p{L}\p{N}._~%-]+$/u.test(host)) return same;

  // userinfo（user:pass）整段打码。已经是 *** 的不再动 —— 幂等落点
  let userinfo = '';
  if (at >= 0) {
    userinfo = MASK + '@';
    if (rawUserinfo && rawUserinfo !== MASK) hits.push({ path: '', kind: 'secret' });
  }

  // 查询串里的敏感参数：值打码
  let rest = url.slice(authEnd);
  let queryHead = '';
  let queryBody = '';
  let queryTail = '';
  const q = rest.indexOf('?');
  if (q >= 0) {
    queryHead = '?';
    const afterQ = rest.slice(q + 1);
    const h = afterQ.indexOf('#');
    queryBody = h >= 0 ? afterQ.slice(0, h) : afterQ;
    queryTail = h >= 0 ? afterQ.slice(h) : '';
    rest = rest.slice(0, q);
  }
  const qBefore = hits.length;
  if (queryBody) queryBody = maskQuery(queryBody, hits);
  const queryChanged = hits.length > qBefore;

  // 已经是 host-N 的，不再分配新号 —— 这是 maskText 幂等的关键
  const hostIsAlias = /^host-\d+$/.test(host);
  let hostPart = host;
  if (!hostIsAlias) {
    const key = host.toLowerCase();
    let n = hostSeq.get(key);
    if (!n) {
      n = hostSeq.size + 1;
      hostSeq.set(key, n);
    }
    hostPart = 'host-' + n;
    hits.push({ path: '', kind: 'host' });
  }

  const value = url.slice(0, authStart) + userinfo + hostPart + port + rest + (queryHead ? queryHead + queryBody + queryTail : '');
  if (!queryChanged && hostIsAlias && !userinfo) return same;
  return { value };
}

/* ============================================================
 * 4. 文本：正则打码
 * ============================================================
 * 顺序有讲究：
 *   地址先换（否则 host 里的字母会被后面的规则误伤），
 *   「名 : 值」按名打码排在值形状规则之后（`Authorization: Bearer x` 先由 Bearer 变成
 *     `Bearer ***`，按名那一层看到已经打过的值就不再重复计一次 —— hits 才对得上），
 *   PEM 私钥整段（跨行）排在最后兜底。
 *
 * 每条规则都带边界：
 *   · 手机号 / 身份证前后都不能粘字母数字 —— 否则订单号 / 时间戳 / 端口会被切片；
 *   · 十六进制串前后不能是字母数字，**而且要看上下文**（见 HEX 那一条）。
 */

/** 一串匹配到的片段整体换成 ***；已经是 *** 的不重复计数 */
function makeReplacer(kind, hits) {
  return function replacer(m) {
    if (m === MASK) return m;
    hits.push({ path: '', kind });
    return MASK;
  };
}

/**
 * 十六进制哈希（MD5 / SHA1 / SHA256）的打码条件（P3-1）。
 *
 * 原来是一条「32/40/64 位纯十六进制一律打码」的无条件规则，实测把 **traceId /
 * 校验和 / 文件摘要** 也一起抹平 —— 那些恰恰是排查问题时要对照的东西。实测审查报告
 * 点名的误伤就在这类。
 *
 * 收窄后的口径：只有当哈希**带着密钥语义的前缀**（`token=` / `hash=` / `"secret":"…"`
 * / `md5=` / `sha1=` …）才打码。`=` / `:` 之后紧贴着的那一串才处理，普通英文句子里
 * 夹着的哈希原样保留。
 *
 * ⚠️ 这条是「少打一点」的方向，理由：哈希本身不是凭证（不可逆）；真凭证会以
 * `token=` / JSON 键名的形式出现 —— 那些路径已经被按名打码接住了。
 */
const HEX_CONTEXT_RE = /([A-Za-z0-9_.-]*(?:hash|md5|sha1|sha256|sha512|token|key|secret|sign|signature|digest|checksum|password|passwd|pwd|credential|session)[A-Za-z0-9_.-]*[ \t]*[:=][ \t]*["']?)([0-9a-fA-F]{64}|[0-9a-fA-F]{40}|[0-9a-fA-F]{32})(?![0-9A-Za-z])/gi;

const RULES = [
  // 身份证 18 位（末位可能是 X）
  { kind: 'idcard', re: /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g },
  /*
   * 裸 IPv4（不带协议头）：`客户A-生产-172.16.3.4-登录` 这种标题/备注里最常见。
   * 带协议头的那种由 maskUrl 换成 host-N 了，这条只管「裸着的」。
   * 四段 1-255（首段不许是 0），前后都不能再粘数字或点。
   * 首段排除 0 是 P3-1 的同类误伤收窄：`0.0.0.0` / `0.25.0.1` 这种版本号形态会一起中，
   * 而 0.0.0.0/8 是保留网段、本来也没什么「哪台机器」的情报。
   */
  {
    kind: 'host',
    re: /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d?)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/g
  },
  // 中国大陆手机号（前后都不能粘字母数字：`SO13812345678` 这种编号不是手机号）
  { kind: 'phone', re: /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/g },
  // 邮箱
  { kind: 'email', re: /[\w.+-]+@[\w-]+\.[\w.]+/g },
  // 裸 JWT（三段、前两段都以 eyJ 起头）
  { kind: 'jwt', re: /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g },
  // AWS 访问密钥（AKIA / ASIA 开头的 20 位）
  { kind: 'token', re: /(?<![0-9A-Za-z])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/g },
  // GitHub 个人令牌（ghp_ / gho_ / ghu_ / ghs_ / ghr_）
  { kind: 'token', re: /(?<![0-9A-Za-z])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![0-9A-Za-z])/g },
  // Slack 令牌（xoxb- / xoxp- / xoxa- / xoxr- / xoxs-）
  { kind: 'token', re: /(?<![0-9A-Za-z-])xox[baprs]-[A-Za-z0-9-]{10,}/g },
  // sk- 开头的密钥（含 sk-ant-… 这种带短横的形态）。
  // 左边界的 lookbehind 带上 `-`：否则 `task-queue-worker-pool-01` 里的 `sk-` 会被误打。
  { kind: 'token', re: /(?<![0-9A-Za-z-])sk-[A-Za-z0-9_-]{16,}/g }
];

/** 文本里的 URL：任意 `scheme://`，匹配后再把尾部的标点还回去（「见 https://x.com。」里的句号不是地址） */
const URL_RE = /[A-Za-z][A-Za-z0-9+.:-]*:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCT = /[.,;:!?)}\]>"'。，；：！？）】」』]+$/;

/**
 * PEM 私钥块（跨行）：从 `-----BEGIN … PRIVATE KEY-----` 到对应的 END 一律抹平。
 * 没有 END 的（被截断的日志）就把 BEGIN 到文本末尾一起抹平 —— 半截私钥也是私钥。
 */
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/** 只剩开头那一行（正文被上一轮吃掉了 / 被截断了）单独处理，保证幂等 */
const PEM_HEAD_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;

/**
 * 鉴权头里已经写明的认证方案（`Bearer xxx` / `Basic xxx`）。
 * 打码时保留方案名、只吃掉凭证 —— 「Bearer ***」比「***」多一条信息，且两处已有断言锁着它。
 */
const AUTH_SCHEME_RE = /^(Bearer|Basic|Digest|Token|ApiKey|Api-Key|Negotiate|NTLM|OAuth|JWT|SSO)\s+\S/i;

/** 给「名 : 值」里的值算打码结果：认证方案名留着，其余整个 *** */
function maskHeaderValue(value) {
  const m = AUTH_SCHEME_RE.exec(value);
  if (m) return m[1] + ' ' + MASK;
  return MASK;
}

/**
 * 按字段名打码「名: 值 / 名 = 值」这一层（P1-1）。
 *
 * 为什么需要：`maskText` 原来只认「值的形状」（11 位手机号 / eyJ / sk-…），
 * 于是 `Authorization: Basic dXNlcjpwYXNz`、`X-Api-Key: abc123`、`Cookie: sid=…`
 * 这种「头名 + 短值」整段放过 —— 而 apis.headers 就是它们的家。
 *
 * 三处形态都要盖：
 *   a) 行首写法：`Authorization: Basic xxx`（多行文本一行一个头）；
 *   b) 引号包裹写法：curl 的 `-H "Authorization: Basic xxx"`；
 *   c) JSON 写法：`{"token":"abc"}`（值带引号，键名也带引号）。
 *
 * 只替换值，头名 / 键名原样保留（它是选择器不是秘密，留着才看得出这里原来有 `X-Api-Key`）。
 * 已经是 `***` 的值跳过 —— 幂等落点。
 *
 * @param {string} text
 * @param {Array<{path:string, kind:string}>} hits
 * @returns {string}
 */
function maskNamePairs(text, hits) {
  let out = text;

  /* c) JSON 写法：`"token": "abc"` / `"token": 123` —— 键名带引号，
   * 值可以是带引号的串，也可以是不带引号的数字（`{"pin":123456}` 这种真实写法）。 */
  out = out.replace(
    /(["'])([A-Za-z][A-Za-z0-9_-]{0,39})\1([ \t]*[:=][ \t]*)(?:(["'])([^"'\r\n]*)\4|(\d{3,}))/g,
    function (m, q1, name, sep, q2, strVal, numVal) {
      const value = strVal !== undefined ? strVal : numVal;
      if (!value) return m;
      if (value === MASK) return m;
      if (!isSecretName(name)) return m;
      const masked = maskHeaderValue(value);
      if (masked === value) return m;
      hits.push({ path: '', kind: 'secret' });
      // 带引号的原样带回引号；数字值写成带引号的 `"***"`（JSON 里比裸 *** 更安全）
      if (q2) return q1 + name + q1 + sep + q2 + masked + q2;
      return q1 + name + q1 + sep + '"' + masked + '"';
    }
  );

  /*
   * a) b) 头写法 / curl 写法 / 等号写法：`X-Api-Key: abc123`、`-H "Authorization: Basic xxx"`、
   * `password='SqlSecret'`、`token=abc`。
   *
   * 值只吃「一个 token」（可带认证方案前缀）：遇到空白 / 逗号 / 分号 / 引号 / 换行就停。
   * 为什么不整行吃掉：curl 一行里塞了好几个 `-H "…"`，整行吃会让第二个头没机会被单独计数，
   * 而且把后面照常可读的参数（`-d "phone=…"`）一起吞了。
   */
  out = out.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{0,39})([ \t]*[:=][ \t]*)(?:(Bearer|Basic|Digest|Token|ApiKey|Api-Key|Negotiate|NTLM|OAuth|JWT|SSO)[ \t]+)?((?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'\r\n]+))/gi,
    function (m, name, sep, scheme, value) {
      if (!value) return m;
      if (!isSecretName(name)) return m;
      const bare = /^["']([^"']*)["']$/.exec(value);
      const target = bare && bare[1] !== undefined ? bare[1] : value;
      if (!target || target === MASK) return m;
      const masked = maskHeaderValue(target);
      if (masked === target) return m;
      hits.push({ path: '', kind: 'secret' });
      const head = scheme ? scheme + ' ' : '';
      const quoted = bare ? m.slice(m.length - value.length, m.length - value.length + 1) : '';
      const q = quoted === '"' || quoted === "'" ? quoted : '';
      return name + sep + head + q + masked + q;
    }
  );

  return out;
}

/**
 * 对一段文本做脱敏：先换地址主机名，再按规则打码，最后按「名: 值」兜一层。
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
    const masked = maskUrlParts(body, hits).value;
    return masked + tail;
  });

  // Bearer / Basic：只吃凭证本体，保留方案名前缀（大小写不敏感 —— `bearer xxx` 一样打）
  out = out.replace(/(Bearer\s+)(\S+)/gi, function (m, head, token) {
    if (token === MASK) return m;
    hits.push({ path: '', kind: 'jwt' });
    return head + MASK;
  });
  /*
   * Basic 不在这里另起一条裸规则：`basic usage` / `Basic authentication` 这种普通英文
   * 会被误伤（base64 字符集覆盖全部字母数字，正则分不出来）。它由下面的 maskNamePairs
   * 按「`Authorization: Basic xxx`」这种带头名的写法接住 —— 真实用法两者总是一起出现。
   */

  for (const rule of RULES) {
    out = out.replace(rule.re, makeReplacer(rule.kind, hits));
  }

  // 十六进制哈希：只在带密钥语义前缀时才打（P3-1 误伤收窄）
  out = out.replace(HEX_CONTEXT_RE, function (m, head, hex) {
    if (hex === MASK) return m;
    hits.push({ path: '', kind: 'token' });
    return head + MASK;
  });

  // 鉴权头 / JSON 键值：`X-Api-Key: abc123`、`"token":"abc"`（P1-1）
  out = maskNamePairs(out, hits);

  // PEM 私钥（跨行）—— 放在最后：前面规则把内容换掉之后不会再误伤整段
  out = out.replace(PEM_RE, function (m) {
    if (m === MASK) return m;
    hits.push({ path: '', kind: 'secret' });
    return MASK;
  });
  out = out.replace(PEM_HEAD_RE, function (m) {
    hits.push({ path: '', kind: 'secret' });
    return MASK;
  });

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
 *
 * v1.3.7（审查报告 P1-2）：把 shareForModel 兜底里的 FB_SECRET_RE 词表并进来 ——
 * 那份比这里宽（accessKey / privateKey / clientSecret / credential / secretKey 全在），
 * 于是「真模块」反而比「降级兜底」漏得多。现在词表只有这一份（兜底那份仍是它自己的
 * 拷贝，理由见那边注释：redact.js 挂了它还得能跑）。
 */
const SECRET_KEY_WORDS = [
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'secret_key',
  'secretkey',
  'client_secret',
  'clientsecret',
  'password',
  'passwd',
  'pwd',
  'api-key',
  'apikey',
  'api_key',
  'access_key',
  'accesskey',
  'private_key',
  'privatekey',
  'credential',
  'credentials',
  'session',
  'sessionid',
  'session_key',
  'csrf',
  'x-api-key',
  'x-auth-token',
  'auth-token',
  'passphrase'
];

/** 归一后的词表（api-key/apikey、set-cookie 重复归一，Set 自动去重） */
const SECRET_NAME_SET = new Set(SECRET_KEY_WORDS.map((w) => w.toLowerCase().replace(/[-_]/g, '')));

/**
 * 子串形态的字段名标记：字段名**包含**这些词就算密钥类。
 *
 * 为什么要它：`SECRET_KEY_WORDS` 是精确匹配，盖不住 `accessKeyId` / `awsSecretAccessKey`
 * / `x-api-key-header` 这种「词 + 后缀」的真实字段名。子串匹配只对**足够长、不会误伤**
 * 的词开（`pwd`、`key`、`sig` 这种短的仍走精确匹配 —— 否则 `keyboard` / `passwordHint`
 * 之类会被连带打掉）。
 */
const SECRET_NAME_MARKERS = [
  'password',
  'passwd',
  'passphrase',
  'secretkey',
  'clientsecret',
  'accesskey',
  'privatekey',
  'credential',
  'authorization',
  'accesstoken',
  'refreshtoken',
  'sessionid',
  'sessionkey'
];

/**
 * 「密钥词 + 这些后缀」是**元信息**不是密钥本身：`passwordHint`（密码提示）、
 * `passwordMinLength`（长度规则）、`tokenLabel`（展示用名）打掉只会让界面读不懂。
 * 子串匹配前先看结尾是不是这些词（P3-1 的同类误伤）。
 */
const SECRET_NAME_META_SUFFIX = ['hint', 'label', 'placeholder', 'length', 'minlength', 'maxlength', 'policy', 'rule', 'tip', 'example', 'sample'];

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
  const n = normalizeName(name);
  if (!n) return false;
  if (SECRET_NAME_SET.has(n)) return true;
  for (const sfx of SECRET_NAME_META_SUFFIX) {
    if (n.length > sfx.length && n.slice(-sfx.length) === sfx) return false;
  }
  for (const m of SECRET_NAME_MARKERS) if (n.indexOf(m) >= 0) return true;
  return false;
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
 *
 * v1.3.7 两处改动：
 *   · **JSON 字符串也认**（P0-2）：`variables` 存的是 `[{"key":"TOKEN","value":"…"}]`
 *     这串字符串，按名那一层原来只认 plain object，于是整条跳过；
 *     现在解析后递归，**真有命中**才 stringify 回去（没命中不动原串，保格式 + 幂等）。
 *   · **布尔 / null 不打**（P3-1）：`secret: true` 是标志位不是秘密，原来被打成 `***`
 *     之后界面反而读不出「这个变量是密钥」。字符串 / 数字 / 对象 / 数组照旧打
 *     （对象和数组整体抹平是既有契约：留着结构等于把「有哪些字段」也发出去）。
 */
function walkByName(node, trail, hits) {
  if (typeof node === 'string') {
    const parsed = parseJsonContainer(node);
    if (!parsed) return node;
    const before = hits.length;
    const next = walkByName(parsed, trail, hits);
    if (hits.length === before) return node;
    return JSON.stringify(next);
  }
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
      // 布尔 / null 是标志位，不是秘密（P3-1：`secret: true` 打掉之后就读不出来了）
      if (typeof v === 'boolean') continue;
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
