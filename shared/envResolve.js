'use strict';

/**
 * 环境地址解析（v0.81.0「接口环境管理」数据层）。
 *
 * ============================================================
 * 这一版要解决什么
 * ============================================================
 * 以前每条接口记录都存**完整 URL**（https://test.example.com/api/refund），
 * 于是同一个接口在 test / 预发各存一条，而身份判定只认 METHOD + pathname
 * （shared/apiIdentity.js），两条就被判成同一个、互相顶掉。
 *
 * 现在：接口只存**路径**（/api/refund），完整地址 = 当前环境的根地址 + 路径。
 * 换环境就是换一个「当前环境」，接口记录一条就够。
 *
 * ============================================================
 * 硬约束（规格原话，别自作聪明）
 * ============================================================
 * 拿不到地址时**不许拿别的环境顶上**。resolveApiUrl 里没有任何默认环境、
 * 没有任何 fallback —— 拼不出来就返回空串 + 一个 reason，由界面说清楚
 * 「为什么没有地址」。悄悄用当前环境冒充绑定环境，正是这一版要避免的坑。
 *
 * 纯函数、零依赖、CommonJS：主进程（迁移 / 代码生成）和渲染层共用同一份实现，
 * 别在前端再写一套（叫法一变就会两套行为）。
 */

/** http / https 绝对地址（splitUrl / matchSiteByHost 只认这两种协议） */
const HTTP_URL = /^https?:\/\//i;

/** 任意协议的绝对地址（file:、ftp: …；只用于判断「这是不是一整条地址」） */
const ABS_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** 路径第一段是不是版本前缀（v1 / v2 / v1.2 / V1）—— splitUrl 里决定它归 base 还是 path */
const VERSION_PREFIX = /^v\d{1,3}(\.\d{1,3})?$/i;

/** 任意值 → 去空白字符串（null / undefined → ''） */
function toStr(v) {
  return v == null ? '' : String(v).trim();
}

/**
 * 压掉路径里的连续斜杠。
 *
 * 只压「路径段之间」的：协议后面的 `//` 前面是 `:`（https://），
 * 正则排除 `:` 与 `/` 本身，所以 `https://` 不会被压成 `https:/`。
 */
function collapseSlashes(s) {
  return s.replace(/([^:/])\/{2,}/g, '$1/');
}

/**
 * 是不是一条绝对地址（带协议头）。
 *
 * 这里认任意协议：用户从别处粘贴 `file:///C:/x` 也算「一整条地址」，
 * 不该再拿环境根地址去拼它。真正解析 URL 的地方（splitUrl / matchSiteByHost）
 * 只认 http/https —— 那两种才是能拼、能比 host 的。
 */
function isAbsoluteUrl(s) {
  return ABS_URL.test(toStr(s));
}

/**
 * 拼完整地址。
 *
 * 规则（就这几条，写死）：
 *   1. 路径本身是绝对地址 → 原样返回（老记录存的就是整条 URL，拼两个域名就废了）
 *   2. 路径为空 → 返回根地址（去掉尾部斜杠，`https://a.com/` → `https://a.com`）
 *   3. 根地址为空 → 只返回路径（不编占位符）
 *   4. 根地址没写协议（如 `a.com`）→ 只返回路径：拼出来必然是错的，宁可少给
 *   5. 其余 → 去根地址尾部 /、去路径头部 /，中间补一个 /；路径内连续斜杠压成一个
 *
 * 基地址上带的 query / hash 会在拼接时丢掉（根地址带 `?x=1` 没有意义）。
 *
 * @param {string} baseUrl 环境根地址，如 https://a.com/v1
 * @param {string} path    接口路径，如 /api/x
 * @returns {string}
 */
function joinUrl(baseUrl, path) {
  const base = toStr(baseUrl);
  const p = toStr(path);

  if (!p) return base.replace(/\/+$/, '');
  if (isAbsoluteUrl(p)) return p;
  if (!base) return p;
  if (!HTTP_URL.test(base)) return p;

  const baseClean = base.split(/[?#]/)[0].replace(/\/+$/, '');
  const pathClean = p.replace(/^\/+/, '');
  if (!pathClean) return baseClean;
  return collapseSlashes(baseClean + '/' + pathClean);
}

/**
 * 把一条完整地址拆成「环境根地址」+「接口路径」。
 *
 *   https://a.com/v1/api/x?y=1  →  { base: 'https://a.com/v1', path: '/api/x?y=1' }
 *
 * 边界（规格只钉了上面这一个例子，以下是据此定的明确规则）：
 *   · 路径第一段**像版本前缀**（v1 / v2 / v1.2）且后面还有段 → 那一段归 base
 *     （`https://a.com/v1/api/x` → base 带 /v1，path `/api/x`）；
 *     这是为了对上规格里那个样例。
 *   · 其余情况 base 只到主机，整条路径都算 path
 *     （`https://a.com/api/refund` → base `https://a.com`, path `/api/refund`）
 *     —— 一刀切把第一段当 base，会把 `/api/refund` 截成 `/refund`，
 *        拼环境后地址直接打偏（我自己第一版就这么错，测试逮住了）；
 *   · 只有主机：base = 主机，path = '/'
 *   · 非 http/https、解析失败、空值：返回 `{ base: '', path: '' }`（不抛）
 *
 * 保真：joinUrl(base, path) 能还原回原地址（query / hash 都留在 path 里）。
 *
 * @param {string} absoluteUrl
 * @returns {{base: string, path: string}}
 */
function splitUrl(absoluteUrl) {
  const EMPTY = { base: '', path: '' };
  const s = toStr(absoluteUrl);
  if (!HTTP_URL.test(s)) return EMPTY;

  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return EMPTY;
  }

  const origin = u.protocol + '//' + u.host;
  const tail = (u.search || '') + (u.hash || '');
  const segs = String(u.pathname || '/')
    .split('/')
    .filter(Boolean);

  // 第一段是版本前缀、且后面还有段：版本归 base，其余归 path
  if (segs.length >= 2 && VERSION_PREFIX.test(segs[0])) {
    return { base: origin + '/' + segs[0], path: '/' + segs.slice(1).join('/') + tail };
  }

  // 其余：base 只到主机，整条路径都归 path
  return { base: origin, path: (u.pathname || '/') + tail };
}

/**
 * 取接口记录里的「路径」。
 *
 * 优先 `api.path`（新字段），没有就退回 `api.url`（老记录，可能是相对路径也可能是整条地址）。
 * 绝对地址要被剥成**完整 pathname**（含 query/hash）—— 注意这里**不用** splitUrl：
 * splitUrl 的 base 会吃掉路径第一段（见它自己的注释），拿它取 path 会把
 * `/v1/api/x` 截成 `/api/x`，身份判定和拼地址都会错位。
 *
 * 兼容两种入参：记录对象 `{ data: {...} }` 或裸字段对象 `{ path, url }`。
 *
 * @param {object} api
 * @returns {string} 路径（取不到返回 ''）
 */
function apiPathOf(api) {
  const d = (api && api.data) || api || {};
  const p = toStr(d.path);
  if (p) return p;

  const url = toStr(d.url);
  if (!url) return '';
  if (!isAbsoluteUrl(url)) return url;

  if (HTTP_URL.test(url)) {
    try {
      const u = new URL(url);
      return (u.pathname || '/') + (u.search || '') + (u.hash || '');
    } catch (e) {
      /* 解析失败就落到下面的手工剥 */
    }
  }

  // 非 http(s) 或解析失败：手工去掉「协议 + 主机」
  const after = url.slice(url.indexOf('://') + 3);
  const at = after.search(/[/?#]/);
  if (at < 0) return '/';
  const rest = after.slice(at);
  return rest.charAt(0) === '/' ? rest : '/' + rest;
}

/** 一条站点记录里填的根地址（容忍记录被删、字段还没填） */
function siteBaseUrlOf(site) {
  const d = (site && site.data) || site || {};
  return toStr(d.baseUrl);
}

/**
 * 解析一条接口在当前环境下的完整地址。
 *
 * reason 的语义（界面照着说人话，别自己再猜）：
 *   ok        拼出来了
 *   absolute  接口自己就是完整地址，不吃环境
 *   no-site   没有当前环境
 *   no-base   当前环境没填根地址
 *   no-path   接口没路径
 *
 * **不拿别的环境顶上**：这里除了调用方传进来的 currentSite，不看任何其它站点；
 * 接口自己绑了 siteId 的，调用方要先把「绑定的那套环境」解析出来再传进来，
 * 或者自己按绑定关系单独显示（渲染层 apiUrlView 就是这么做的）。
 *
 * @param {object} api         接口记录（`{data}` 或裸字段对象）
 * @param {object} currentSite 当前环境站点（`{data:{baseUrl}}` 或裸字段对象）；没有就传 null
 * @returns {{url: string, reason: 'ok'|'absolute'|'no-site'|'no-base'|'no-path'}}
 */
function resolveApiUrl(api, currentSite) {
  const d = (api && api.data) || api || {};
  const rawPath = toStr(d.path);
  const rawUrl = toStr(d.url);

  // 老记录：只有 url、且是整条地址 → 原样给，不需要环境
  if (!rawPath && rawUrl && isAbsoluteUrl(rawUrl)) {
    return { url: rawUrl, reason: 'absolute' };
  }

  const path = apiPathOf(api);
  if (!path) return { url: '', reason: 'no-path' };
  // path 字段里被填成整条地址（少见但要认）
  if (isAbsoluteUrl(path)) return { url: path, reason: 'absolute' };

  if (!currentSite) return { url: '', reason: 'no-site' };

  const base = siteBaseUrlOf(currentSite);
  if (!base || !HTTP_URL.test(base)) return { url: '', reason: 'no-base' };

  return { url: joinUrl(base, path), reason: 'ok' };
}

/**
 * 按 host（+ 端口）找一条站点。
 *
 * 用途：把一条「老记录里的完整地址」归到某套环境上（比如自动跟随当前环境）。
 *
 * 规则：
 *   · 只认 http/https；协议不参与比较 —— 同一台机器 http 和 https 都算命中；
 *   · 路径、末尾斜杠一概不看（只比主机）；
 *   · 主机名不区分大小写；
 *   · 端口：**精确相等优先**（两边都没有显式端口也算相等），
 *     端口不一致时退回「主机命中就算」——同一 host 上跑两套端口是常见情况，
 *     但目标是 8443 时不该被一条没写端口的同主机记录先截胡。
 *   · 站点没填 baseUrl（或写得不是合法 http 地址）→ 跳过，不参与匹配。
 *
 * 没命中返回 null（**绝不自动新建站点**：造垃圾比留一条绝对地址更麻烦）。
 *
 * @param {Array<object>} sites 站点记录（`{data:{baseUrl}}` 或裸字段对象都行）
 * @param {string} absoluteUrl  一条完整地址
 * @returns {object|null} 命中的那条站点（原样返回，保持调用方的记录形状）
 */
function matchSiteByHost(sites, absoluteUrl) {
  const target = parseHttpUrl(absoluteUrl);
  if (!target) return null;

  const list = Array.isArray(sites) ? sites : [];
  let loose = null;
  for (const site of list) {
    const cand = parseHttpUrl(siteBaseUrlOf(site));
    if (!cand || cand.hostname !== target.hostname) continue;
    if (cand.port === target.port) return site;
    if (!loose) loose = site;
  }
  return loose;
}

/**
 * 解析成「只留 hostname / port」的小结构；非 http(s) 或非法地址 → null。
 * URL 会把 `https://a.com:443` 的端口规范化成空串，正好符合「默认端口等于没写」。
 */
function parseHttpUrl(raw) {
  const s = toStr(raw);
  if (!HTTP_URL.test(s)) return null;
  try {
    const u = new URL(s);
    return { hostname: String(u.hostname || '').toLowerCase(), port: String(u.port || '') };
  } catch (e) {
    return null;
  }
}

module.exports = {
  joinUrl,
  splitUrl,
  isAbsoluteUrl,
  apiPathOf,
  resolveApiUrl,
  matchSiteByHost,
  /* 渲染层也要「这条站点记录填的根地址是多少」（页头胶囊、列表列），
     与其在前端再写一份取值，不如把内部这个助手导出去 —— 一份实现。 */
  siteBaseUrlOf
};
