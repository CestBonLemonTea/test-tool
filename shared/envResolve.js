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

/**
 * 站点记录里真正被读的字段（`data` 内层）。
 *
 * 本文件所有取站点的地方都兼容两种入参：记录对象 `{ data: {...} }` 或裸字段对象，
 * 所以用 `{ data?: SiteFields } & SiteFields` 这个交叉形状来标注，
 * 两种写法都通得过检查，也不用给 `data` 编造一个不存在的类型。
 *
 * @typedef {object} SiteFields
 * @property {string} [baseUrl] 手填的根地址（留空则从 url 派生）
 * @property {string} [url]     站点地址（派生根地址用）
 * @property {boolean} [asEnv]  是否作为「环境」（只有 === false 才算否）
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
 * @param {{data?: {path?: string, url?: string}, path?: string, url?: string}} api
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

/**
 * 一条站点记录「算不算环境」。
 *
 * 兼容口径（**这条别改**）：只有 `data.asEnv === false` 才不是环境；
 * undefined / null / 缺字段 / 字符串 'false' 一律按「是环境」。
 * 存量记录根本没有 asEnv 字段，如果按「必须是 true 才算」来判，
 * 升级后所有人的环境下拉会一夜清空 —— 那是比需求本身更严重的事故。
 * 严格 `=== false` 也挡住了存盘的字符串 'false'：那是历史数据里的脏值，
 * 不能因为一个字符串让用户在列表里忽然找不到自己的环境。
 *
 * @param {{data?: {asEnv?: boolean}, asEnv?: boolean}} site 站点记录（`{data:{asEnv}}` 或裸字段对象）
 * @returns {boolean}
 */
function siteIsEnv(site) {
  const d = (site && site.data) || site || {};
  return d.asEnv === false ? false : true;
}

/**
 * 取一条地址的 origin（`协议//主机[:端口]`），只认 http / https。
 *
 * 为什么只认这两种：根地址是要去拼接口路径的，`file:` / `ftp:` 拼出来
 * 没有任何意义，宁可返回空串（调用方会落到 no-base）也不给一个假地址。
 * 用 `new URL()` 解析，不自己写正则切字符串 —— 端口、IPv6、大小写这些
 * 手写正则总会漏一种。
 *
 * @param {string} url
 * @returns {string} 如 `https://a.com:8080`；非法 / 非 http(s) / 空 → ''
 */
function originOf(url) {
  const s = toStr(url);
  if (!HTTP_URL.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.host) return '';
    return u.protocol + '//' + u.host;
  } catch (e) {
    return '';
  }
}

/**
 * 一条站点记录的根地址（容忍记录被删、字段还没填）。
 *
 * 用户抱怨「地址和根地址要填两次」，所以这里做**读取侧派生**：
 * 手填的 `baseUrl` 优先；留空就从 `url` 的 origin 派生。
 * 只读不写 —— 派生值**绝不回写** data.baseUrl，否则「自动」就变成了「自定义」，
 * 用户之后改地址时根地址不会跟着变（导入模板就是这个坑）。
 *
 * @param {{data?: SiteFields, baseUrl?: string, url?: string}} site
 * @returns {string} 根地址；手填的和派生的都没有 → ''
 */
function siteBaseUrlOf(site) {
  const d = (site && site.data) || site || {};
  const manual = toStr(d.baseUrl);
  if (manual) return manual;
  return originOf(d.url);
}

/**
 * 根地址是从哪来的 —— 界面靠它显示「自动」标记。
 *
 *   manual  自己填了 baseUrl
 *   auto    没填，从 url 的 origin 派生出来
 *   none    两者都没有（或 url 不是完整地址，派生不出来）
 *
 * @param {{data?: SiteFields, baseUrl?: string, url?: string}} site
 * @returns {'manual'|'auto'|'none'}
 */
function siteBaseUrlSourceOf(site) {
  const d = (site && site.data) || site || {};
  if (toStr(d.baseUrl)) return 'manual';
  if (originOf(d.url)) return 'auto';
  return 'none';
}

/**
 * 解析一条接口在当前环境下的完整地址。
 *
 * reason 的语义（界面照着说人话，别自己再猜）：
 *   ok        拼出来了
 *   absolute  接口自己就是完整地址，不吃环境
 *   no-site   没有当前环境
 *   no-base   拿不到根地址 —— **连地址里的域名都没有**（手填 baseUrl 为空、
 *             url 也不是一条完整地址，比如只有 `/admin`）。只要 url 里有 origin，
 *             这里就会自动派生出根地址、判 ok，不再报 no-base
 *   no-path   接口没路径
 *
 * **不拿别的环境顶上**：这里除了调用方传进来的 currentSite，不看任何其它站点；
 * 接口自己绑了 siteId 的，调用方要先把「绑定的那套环境」解析出来再传进来，
 * 或者自己按绑定关系单独显示（渲染层 apiUrlView 就是这么做的）。
 *
 * @param {{data?: {path?: string, url?: string}, path?: string, url?: string}} api         接口记录（`{data}` 或裸字段对象）
 * @param {{data?: SiteFields, baseUrl?: string, url?: string}|null} currentSite 当前环境站点（`{data:{baseUrl}}` 或裸字段对象）；没有就传 null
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
 *   · 站点没有根地址（手填的和 url 派生的都没有，或写得不是合法 http 地址）→ 跳过，不参与匹配。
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

/* ============================================================
 * 环境变量（v0.82.0）：生成代码前把 {{name}} 换成值
 * ============================================================ */

/**
 * 占位语法：`{{变量名}}`。
 *
 * 为什么名字的字符集要收紧：这段正则会跑在接口地址、请求头、整个请求体上，
 * 名字里要允许引号/花括号的话，替换出来的东西能直接改坏目标代码的字符串字面量
 * （就是注入）。所以只收「能当标识符用」的名字：字母或下划线开头，
 * 后面字母数字 _ . -。点号放行是为了 `env.host` 这种分组写法 ——
 * Java 的 System.getProperty / 环境变量名都认点号。
 */
const VAR_PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.\-]*)\s*\}\}/g;

/**
 * 变量值里允许再写占位（`{{base}}{{path}}`），但只递归这么深。
 *
 * 为什么要上限：值里写占位是合理需求，但「A 的值里有 {{B}}、B 的值里有 {{A}}」
 * 就是死循环，没有上限的话一次生成能把主进程挂死。
 */
const VAR_MAX_DEPTH = 3;

/**
 * 单值 8KB 上限。
 *
 * 为什么要拦：手滑把一个证书 / 整个 JSON 文件贴进 value 是真实发生过的操作，
 * 替换进去的产物是没法看的，而且用户根本不会意识到代码为什么变了个样。
 * 拦住 + 警告，比默默生成一坨强。
 */
const VAR_MAX_VALUE = 8 * 1024;

/** 一套环境最多认这么多变量：姓名表自己撑到几千行时，多半是贴错了东西 */
const VAR_MAX_COUNT = 200;

/** 变量名合法性（和 VAR_PLACEHOLDER 里那一段保持一致） */
const VAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;

/**
 * 「KEY=VALUE」纯文本 → `[{key, value}]`（一行一条）。
 *
 * 为什么单拎出来一份：这条形状**两处都要认** —— 界面的环境变量编辑器
 * （src/features/env/siteFields.tsx 的 parseEnvVars）和生成器（下面的 parseEnvVariables）。
 * 各写一份必然分叉：v0.81.0 交付时界面那份的文本分支就写坏了（`list` 永远不为 null，
 * `if (list == null)` 走不进去），于是「手填 KEY=VALUE」的老记录在界面上显示成 0 行、
 * 生成时替换成 0 个变量。
 *
 * 规则（两侧同一套）：
 *   - 一行一条，第一个 `=` 之前是名字、之后**整段**是值（值里再有 `=` 也保留）；
 *   - 空行、`#` 开头的行跳过；
 *   - 没有 `=`、或 `=` 在行首（名字为空）的行跳过；
 *   - 名字/值两端空白去掉。
 *
 * **不校验变量名合法性**：那是各自调用方的策略 —— 界面允许任意名字（用户可能先写
 * 中文备注），生成器另有 VAR_KEY_RE 收口。放这里会把「界面能填、生成时消失」的
 * 不一致藏起来。
 */
function parseKeyValueText(text) {
  const out = [];
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.charAt(0) === '#') continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    const key = s.slice(0, i).trim();
    if (!key) continue;
    out.push({ key, value: s.slice(i + 1).trim() });
  }
  return out;
}

/**
 * 环境变量表归一化 → `[{key, value, secret}]`。
 *
 * 站点记录里的 `variables` 是 **JSON 字符串**（这是界面存盘的形状），
 * 也兼容已经解析好的数组、以及 `{key: value}` 这种对象 —— 后者是手写配置时最顺的形状。
 * 认不出来的形状一律当「没有变量」：这里**绝不抛异常**，生成链路不该因为
 * 一条脏数据整条崩掉。
 *
 * 重复 key 取第一个（先写的赢），不合法的 key 直接丢掉。
 */
function parseEnvVariables(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    try {
      arr = JSON.parse(s);
    } catch (e) {
      /* 不是 JSON → 按 KEY=VALUE 纯文本读（手填的老记录 / 直接粘贴进来的那一段）。
         解出来是空数组也无所谓：下面 Array.isArray 分支会原样空手返回。 */
      arr = parseKeyValueText(s);
    }
  }

  let list = [];
  if (Array.isArray(arr)) {
    list = arr;
  } else if (arr && typeof arr === 'object') {
    // `{host: 'https://x'}` / `{token: {value: '...', secret: true}}}
    list = Object.keys(arr).map((k) => {
      const v = arr[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return { key: k, value: v.value, secret: v.secret === true };
      }
      return { key: k, value: v };
    });
  } else {
    return [];
  }

  const out = [];
  const seen = Object.create(null);
  for (const item of list) {
    if (out.length >= VAR_MAX_COUNT) break;
    if (!item || typeof item !== 'object') continue;
    const key = toStr(item.key);
    if (!VAR_KEY_RE.test(key) || seen[key]) continue;
    seen[key] = true;
    out.push({
      key,
      value: item.value === undefined || item.value === null ? '' : String(item.value),
      /**
       * `secret` 只认真正的 true。存盘的是 JSON，历史数据里出现过字符串 "true"，
       * 那种当普通变量处理 —— 但**读配置**这件事多写一次不泄密，写漏一次就泄了，
       * 所以这里放宽成「字符串 'true' 也算」更安全。
       */
      secret: item.secret === true || String(item.secret) === 'true'
    });
  }
  return out;
}

/** 站点记录 → 变量表（站点可能是 `{data:{variables}}` 也可能是裸字段） */
function siteVariables(site) {
  const d = (site && site.data) || site || {};
  return parseEnvVariables(d.variables);
}

/**
 * 变量名 → 环境变量名（Python / JS 走 `os.environ` / `process.env`，惯例是大写）。
 * 点名 `env.host` 这种会把点降成下划线：`os.environ.get('ENV_HOST')`。
 */
function varEnvName(name) {
  return String(name || '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

/**
 * 密钥变量的「运行时读取表达式」，按目标语言给。
 *
 * 为什么必须这么做：密钥变量的明文一旦落进生成的代码，产物就会被贴进
 * 群里/提交进 git —— 那个损失不可逆。所以宁可让用户手工填，也不写明文。
 *
 * 注意：**本仓库的 Playwright 目标是 Java / Python**（playwright-java / playwright-python），
 * 没有 JS 目标。需求里写的 `process.env.X || ''` 只对 JS 成立，所以这里按语言给：
 * java → System.getProperty，python → os.environ，js → process.env（暂无人用，留着给将来的 JS 目标）。
 *
 * @param {string} kind 目标语言；只认 java / python / js，其它（含未来的新目标）一律返回 null
 * @param {string} name 变量名
 * @returns {string|null} 读不出来（不认识的语言）→ null，调用方要原样保留占位并告警
 */
function envSecretExpr(kind, name) {
  const n = String(name || '');
  if (!VAR_KEY_RE.test(n)) return null;
  if (kind === 'java') return 'System.getProperty("' + n + '", "")';
  if (kind === 'python') return 'os.environ.get("' + varEnvName(n) + '", "")';
  if (kind === 'js') return '(process.env.' + varEnvName(n) + " || '')";
  return null;
}

/**
 * 回执台账：三个数组 + 给人看的警告，都是去重后的名字/文案。
 *
 * @typedef {object} EnvLedger
 * @property {string[]} used     用到的变量名（去重）
 * @property {string[]} secrets  其中属于密钥的变量名
 * @property {string[]} missing  占位了但没替换掉的变量名
 * @property {string[]} warnings 给人看的告警文案
 */

/**
 * 一条环境变量记录（`parseEnvVariables` 的产物）。
 *
 * @typedef {object} EnvVar
 * @property {string} key     变量名（占位里写的那个）
 * @property {string} value   变量值（可能自己还套着占位）
 * @property {boolean} [secret] 密钥：落代码时不许写明文，只写读配置的表达式
 */

/**
 * @returns {EnvLedger}
 */
function makeEnvLedger() {
  return { used: [], secrets: [], missing: [], warnings: [] };
}

function pushOnce(arr, v) {
  if (arr.indexOf(v) < 0) arr.push(v);
}

function envUse(ledger, name, secret) {
  if (!ledger) return;
  pushOnce(ledger.used, name);
  if (secret) pushOnce(ledger.secrets, name);
}

function envMiss(ledger, name, why) {
  if (!ledger) return;
  pushOnce(ledger.missing, name);
  pushOnce(
    ledger.warnings,
    '环境变量 {{' + name + '}} 没替换（' + why + '），代码里原样留着这个占位，请手工填'
  );
}

/**
 * 把文本里的 `{{name}}` 换成变量值；**取不到就不动它**。
 *
 * 为什么要「原样保留」而不是换成空串：`/api/user/{{uid}}` 换成 `/api/user/`
 * 是一个**语法完全合法、但打错接口**的请求 —— 生成出来的代码能跑、结果错，
 * 这种错最难查。留着占位至少跑起来会 404，用户一眼知道哪儿没填。
 *
 * @typedef {object} EnvSubOpts
 * @property {Array<EnvVar>} [vars]   `[{key,value,secret}]`（见 parseEnvVariables）
 * @property {string} [kind]  密钥变量读配置的写法；**不认识的 kind 会原样传下去**（见函数里的注释），
 *                            所以这里故意放宽成 string，而不是只写三个字面量
 * @property {EnvLedger} [ledger]      回执台账（makeEnvLedger()），会被就地写
 * @property {boolean} [keepSecrets] 密钥变量原样保留（调用方后面还会再替换一次时用）
 * @property {boolean} [displayMode] 注释/docstring 用：密钥变量保留占位，不记任何账
 * @property {boolean} [silentUnknown] 名字不在变量表里时悄悄留着（流程生成用，见下）
 * @property {number} [depth]       递归层数（内部用）
 */

/**
 * @param {string} text
 * @param {EnvSubOpts} opts
 * @returns {string}
 */
function substituteEnvVars(text, opts) {
  const o = opts || {};
  /**
   * 只对「没指定」兜底成 java。**不认识的 kind 原样传下去**：
   * envSecretExpr 会因此返回 null，密钥占位就能原样保留 + 告警 ——
   * 要是这里悄悄归一成 java，将来接一个没测过的目标语言，密钥就会被塞进
   * `System.getProperty(...)`，产出的代码在那种语言里根本编不过。宁可让它显式失败。
   */
  const kind = o.kind === undefined || o.kind === null || o.kind === '' ? 'java' : o.kind;
  const depth = o.depth || 0;
  const s = text === undefined || text === null ? '' : String(text);

  // 快路径：绝大多数记录里一个占位都没有，不该为了它跑一遍正则
  if (s.indexOf('{{') < 0) return s;

  const map = Object.create(null);
  for (const v of Array.isArray(o.vars) ? o.vars : []) map[v.key] = v;

  if (depth >= VAR_MAX_DEPTH) {
    // 到顶了：剩下的占位整段留着，并且**要报到台账上**，别让它悄悄消失
    return s.replace(VAR_PLACEHOLDER, (m, name) => {
      envMiss(o.ledger, name, '变量值里的占位套得太深（最多 ' + VAR_MAX_DEPTH + ' 层）');
      return m;
    });
  }

  return s.replace(VAR_PLACEHOLDER, (m, name) => {
    const v = map[name];
    if (!v) {
      /**
       * `silentUnknown`：不是这套环境的变量就当没看见。
       *
       * 为什么要这个开关：`{{token}}` 在**接口积木**里本来就是「流程变量」的老写法
       * （shared/apiFlowGen.js 的 normalizeRefs 会把它变成 `${token}`）。
       * 如果流程那侧也按「环境变量没定义」告警，用户拼流程时会莫名其妙收到一堆
       * 「环境变量 {{token}} 没替换」——而它压根不是环境变量。
       * 所以：流程生成开这个开关，只替换**确实在变量表里**的名字；单接口生成不开
       * （那里 `{{}}` 就是环境变量，取不到必须喊出来）。
       */
      if (!o.silentUnknown) envMiss(o.ledger, name, '当前环境里没有这个变量');
      return m;
    }
    if (v.value.length > VAR_MAX_VALUE) {
      envMiss(o.ledger, name, '变量的值超过 ' + VAR_MAX_VALUE / 1024 + 'KB');
      return m;
    }
    if (v.secret) {
      // 注释里只显示占位：把表达式塞进 `//` 或 docstring 只会变成一坨噪声
      if (o.displayMode) return m;
      // 调用方还在「先拼地址」的阶段，密钥留到落代码那一遍再换
      if (o.keepSecrets) return m;
      const expr = envSecretExpr(kind, name);
      if (!expr) {
        envMiss(o.ledger, name, '这个生成目标没法安全地读密钥配置');
        return m;
      }
      envUse(o.ledger, name, true);
      /**
       * 这里返回的是「拼进字符串字面量的片段」，不是纯表达式。
       *
       * 因为所有落点都在目标语言的双引号字面量里：
       *   "/api/x?t={{token}}"  →  "/api/x?t=" + System.getProperty("token", "") + ""
       * 直接塞 `System.getProperty(...)` 会变成一串字面文本，读不到配置。
       * 这也是为什么不支持在「非字面量位置」用密钥变量 —— 那种位置本仓库没有。
       */
      return '" + ' + expr + ' + "';
    }
    // 值里还能再套占位，递归一层（深度上限见 VAR_MAX_DEPTH）
    const replaced = substituteEnvVars(v.value, {
      vars: o.vars,
      kind,
      ledger: o.ledger,
      keepSecrets: o.keepSecrets,
      depth: depth + 1
    });
    envUse(o.ledger, name, false);
    return replaced;
  });
}

module.exports = {
  joinUrl,
  splitUrl,
  isAbsoluteUrl,
  apiPathOf,
  resolveApiUrl,
  matchSiteByHost,
  /* 渲染层也要「这条站点记录填的根地址是多少」（页头胶囊、列表列），
     与其在前端再写一份取值，不如把内部这个助手导出去 —— 一份实现。
     注意它会在 baseUrl 留空时从 url 派生（只读，不回写 data）。 */
  siteBaseUrlOf,
  /* 界面显示「自动」标记用：manual / auto / none */
  siteBaseUrlSourceOf,
  /* 只有被「设为环境」的站点才算环境（兼容口径：只有 asEnv === false 才算否） */
  siteIsEnv,
  /** 从一条地址里取 origin（只认 http/https，非法/其它协议 → ''） */
  originOf,
  /* v0.82.0：环境变量 → 生成代码。取值顺序（绑定环境 → 当前环境 → 没有）由
     调用方（electron/ipc/ipc-codegen.js）决定，这里只做「给我一张变量表，替换文本」。 */
  parseEnvVariables,
  /* 界面与生成器共用的「KEY=VALUE 纯文本」解析（见函数注释：分两份写必分叉） */
  parseKeyValueText,
  siteVariables,
  envSecretExpr,
  substituteEnvVars,
  makeEnvLedger,
  VAR_MAX_DEPTH,
  VAR_MAX_VALUE
};
