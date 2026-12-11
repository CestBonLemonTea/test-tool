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
 * 6. 一句话摘要
 * ============================================================ */

const KIND_LABEL = {
  secret: '密钥',
  token: '密钥串',
  jwt: '令牌',
  idcard: '身份证',
  phone: '手机号',
  email: '邮箱',
  host: '主机名'
};

/** 固定顺序：同一批数据每次摘要措辞一致，日志 diff 才看得懂 */
const KIND_ORDER = ['secret', 'token', 'jwt', 'idcard', 'phone', 'email', 'host'];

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
  summarizeHits
};
