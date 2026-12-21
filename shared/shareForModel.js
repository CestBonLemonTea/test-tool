'use strict';
/**
 * 外发统一出口（v0.85.0）。
 *
 * ============================================================
 * 这个模块存在的理由
 * ============================================================
 * 「把东西发给模型 / 外部服务」以前是一处一补：MCP 那边写了一份，别处再写一份，
 * 补漏一处就出事。这里把出口收敛成三个，语义不同，**不许混用**：
 *
 *   forRecord(collection, data) → {allowed, blocked, data, hits, warnings}
 *     一条库里的记录。先问外发策略（never 直接拦），再脱敏（集合 secretPaths +
 *     正文正则 + 按名打码）。「解释失败记录」「断言建议」都走它。
 *
 *   forPaste(text) → {data, hits}
 *     用户手动粘的 curl / HTML 片段。**没有集合上下文，强制脱敏，不提供「可外发」档**，
 *     因为这里压根不知道这段文本属于哪条记录，没资格判 open。
 *
 *   forDigest(payload, fields) → {data, hits, blocked, warnings}
 *     聚合出口（压测报告解读那种）。**按字段白名单只挑该发的**，再对挑出来的值脱敏 ——
 *     能少发就少发，不是「全发再脱敏」。
 *     v0.85.0 补了两件（原来漏的）：① 聚合来源本身也可能是条记录，所以**照样问外发策略**
 *     （never → blocked:true、data 为空对象）；② 挑出来的值再叠一层**按名打码** ——
 *     白名单挑中了 `{token: 'abc123'}` 这种，光靠值形状（11 位数字 / eyJ 开头）是认不出的。
 *
 * 三条共同承诺：返回**新对象**、不改入参、**幂等**（同输入跑两次，值不变、第二次 hits 空）。
 *
 * ============================================================
 * 降级（缺件不许崩，但只许往「拦」的方向降）
 * ============================================================
 * 依赖是**惰性 require + try/catch**：
 *   · redact.js 缺失 / 导出不全 / 调用抛错 → 用本文件里的「最保守本地打码」顶上
 *     （按名命中的字段一律 ***、地址主机一律 ***、整条 Windows 路径一律 ***），并写警告；
 *     「什么名字算密钥」不在这里另抄一份：兜底惰性 require ./secretWords.js，与 redact.js
 *     读同一份词表；连词表也不可用 → 按名判定一律视为命中（键名一律打码，只许往「拦」的方向降）；
 *   · sharePolicy.js 缺失 / 导出不全 → **一律拦截**（blocked:true、data:null）。
 *     v1.3.7 改（审查报告 P1-3）：原来是「用本地规则判一下、判不出就放行」，
 *     那等于「sharePolicy.js 被误删 / 打包缺失」时 never 记录退化成可外发。
 *     判据不对称：错拦一次的代价是「这个功能暂时用不了」，漏放一次的代价是「生产数据出去了」。
 *   · sharePolicy.js 加载了但**调用**抛错 → 同样按「拦截」处理（口径同上，一直如此）。
 * 这条链路跟 scripts/mcp-test-tool.cjs 的 checkBlocked / maskData 是同一套口径。
 *
 * 零依赖：本文件只 require 同目录的 ./redact.js、./sharePolicy.js、./secretWords.js
 * （都是纯函数 / 纯数据模块），不碰 fs / path / electron —— 前端也可能直接 import。
 */

/** 唯一的打码占位符，和 redact.js 保持一致（那边缺失时也要能用，所以本地再写一份字面量） */
const MASK = '***';

/* ============================================================
 * 1. 依赖惰性加载 + 降级开关
 * ============================================================ */

/** undefined = 还没试过；null = 试过但不可用；对象 = 可用 */
const deps = {
  redact: undefined,
  redactError: '',
  words: undefined,
  wordsError: '',
  policy: undefined,
  policyError: ''
};

function errText(e) {
  if (!e) return '未知错误';
  if (e.code === 'MODULE_NOT_FOUND') return '模块缺失（' + (e.message || e.code) + '）';
  return e.message ? String(e.message) : String(e);
}

/**
 * 取 shared/redact.js；不可用返回 null（并把原因留在 deps 里，只诊断一次）。
 * 「导出不全」也算不可用 —— 半个库比没有库更危险（会以为自己脱敏了）。
 */
function loadRedact() {
  if (deps.redact === undefined) {
    try {
      const mod = require('./redact.js');
      const need = ['maskEverything', 'maskText', 'maskPath', 'maskByName'];
      const missing = need.filter((n) => !mod || typeof mod[n] !== 'function');
      if (missing.length) {
        deps.redact = null;
        deps.redactError = '导出不全（缺 ' + missing.join(' / ') + '）';
      } else {
        deps.redact = mod;
      }
    } catch (e) {
      deps.redact = null;
      deps.redactError = errText(e);
    }
  }
  return deps.redact;
}

/** 取 shared/sharePolicy.js；不可用返回 null（口径见文件头） */
function loadPolicy() {
  if (deps.policy === undefined) {
    try {
      const mod = require('./sharePolicy.js');
      if (!mod || typeof mod.isBlocked !== 'function') {
        deps.policy = null;
        deps.policyError = '导出不全（缺 isBlocked）';
      } else {
        deps.policy = mod;
      }
    } catch (e) {
      deps.policy = null;
      deps.policyError = errText(e);
    }
  }
  return deps.policy;
}

/**
 * 取 shared/secretWords.js（「什么名字算密钥」的唯一词表）；不可用返回 null（原因留在 deps）。
 * 兜底路径只在 redact.js 不可用 / 调用抛错时才走到这里，所以它也必须自己惰性加载 ——
 * 但拿到的是与主路径同一份 isSecretName，不另抄正则（口径漂移正是审查报告 P1-2 的来源）。
 */
function loadWords() {
  if (deps.words === undefined) {
    try {
      const mod = require('./secretWords.js');
      if (!mod || typeof mod.isSecretName !== 'function') {
        deps.words = null;
        deps.wordsError = '导出不全（缺 isSecretName）';
      } else {
        deps.words = mod;
      }
    } catch (e) {
      deps.words = null;
      deps.wordsError = errText(e);
    }
  }
  return deps.words;
}

/* ============================================================
 * 2. 最保守的本地兜底（只在依赖不可用时用）
 * ============================================================
 * 这一档宁可多打码：认不出来的一律抹平，反正出错的方向是「信息少一点」而不是「漏出去」。
 * 跟 redact.js 的差别：地址不换 host-N 而是直接 ***，路径不折叠而是整条 ***
 * —— 折一半还得判断段数，兜底代码越短越不容易出第二个 bug。
 * 「什么名字算密钥」不再有差别：按名判定走 fbNameIsSecret → shared/secretWords.js 的同一个函数。
 */

const FB_HOST_RE = /\b(https?|wss?|ftp):\/\/([^\s/?#]+)/gi;
const FB_BEARER_RE = /(Bearer\s+)(\S+)/g;
const FB_JWT_RE = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g;
const FB_SK_RE = /sk-[A-Za-z0-9]{16,}/g;
const FB_HEX_RE = /(?<![0-9A-Za-z])(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40}|[0-9a-fA-F]{32})(?![0-9A-Za-z])/g;
// 开头的 lookbehind 同 redact.js：别把 `https://` 里的 `s:/` 当盘符（同上）
const FB_PATH_RE = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s"'`]+[\\/][^\\/\s"'`]+)[^\s"'`<>,;|]*/g;
const FB_TRAILING_PUNCT = /[.,;:!?)}\]>"'。，；：！？）】」』]+$/;
// 兜底也要拦这几类「值的形状」—— 脱敏库坏了不代表手机号能出去
const FB_IDCARD_RE = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g;
const FB_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const FB_EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;

/** header 条目形状（跟 redact.js 的 headerShapeOf 同口径，故意分开写：那边坏了这边还得能跑） */
function fbHeaderShape(node) {
  let nameKey = null;
  for (const k of ['name', 'key']) {
    if (Object.prototype.hasOwnProperty.call(node, k) && typeof node[k] === 'string') {
      nameKey = k;
      break;
    }
  }
  if (!nameKey) return null;
  for (const k of ['value', 'val']) {
    if (Object.prototype.hasOwnProperty.call(node, k)) return { nameKey, valueKey: k };
  }
  return null;
}

/**
 * 兜底路径的「这个名字算不算密钥」。
 *   · 词表可用 → 用 shared/secretWords.js 的 isSecretName（与 redact.js 主路径同一个函数、同一份词表）；
 *   · 词表不可用 → 返回 true（fail-closed：不知道哪些算密钥，就按「键名一律打码」处理）。
 * 不在这里另写一条宽正则 —— 那正是收敛前「兜底比主路径更宽」的来源。
 */
function fbNameIsSecret(words, name) {
  if (!words) return true;
  try {
    return !!words.isSecretName(name);
  } catch (e) {
    return true;
  }
}

/**
 * 兜底版的「JSON 字符串容器」解析（和 redact.js 的 parseJsonContainer 同口径，故意分开写：
 * 那边是红的模块，这边还得能自己跑）。
 * @returns {Array|Object|null}
 */
function fbParseJsonContainer(s) {
  if (typeof s !== 'string' || !s || s.length > 1000000) return null;
  const t = s.trim();
  if (!t) return null;
  const c = t.charAt(0);
  if (c !== '[' && c !== '{') return null;
  try {
    const v = JSON.parse(s);
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto === Object.prototype || proto === null) return v;
    }
    return null;
  } catch (e) {
    return null;
  }
}

/** 兜底文本脱敏：地址主机 / Bearer / JWT / sk- / 长十六进制 / 整条 Windows 路径，一律 *** */
function fbMaskText(text, hits, trail) {
  if (typeof text !== 'string' || !text) return text;
  const words = loadWords();
  let out = text;

  out = out.replace(FB_HOST_RE, function (m, scheme, host) {
    if (host === MASK) return m;
    hits.push({ path: trail || '', kind: 'host' });
    return scheme + '://' + MASK;
  });

  out = out.replace(FB_BEARER_RE, function (m, head, token) {
    if (token === MASK) return m;
    hits.push({ path: trail || '', kind: 'jwt' });
    return head + MASK;
  });

  out = out.replace(FB_PATH_RE, function (m) {
    const tail = (FB_TRAILING_PUNCT.exec(m) || [''])[0];
    hits.push({ path: trail || '', kind: 'path' });
    return MASK + tail;
  });

  const push = (kind) => function (m) {
    if (m === MASK) return m;
    hits.push({ path: trail || '', kind });
    return MASK;
  };
  out = out.replace(FB_IDCARD_RE, push('idcard'));
  out = out.replace(FB_PHONE_RE, push('phone'));
  out = out.replace(FB_EMAIL_RE, push('email'));
  out = out.replace(FB_JWT_RE, push('jwt'));
  out = out.replace(FB_SK_RE, push('token'));
  out = out.replace(FB_HEX_RE, push('token'));

  /*
   * 鉴权头 / 键名对（P1-1 的兜底）：`Authorization: Basic xxx`、`X-Api-Key: abc123`、
   * `"token":"abc"`。按名判定走 fbNameIsSecret（同一份词表；词表也不可用时一律打码）。
   */
  out = out.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{0,39})([ \t]*[:=][ \t]*)(?:(Bearer|Basic|Digest|Token|ApiKey|Api-Key|Negotiate|NTLM|OAuth|JWT|SSO)[ \t]+)?((?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'\r\n]+))/gi,
    function (m, name, sep, scheme, value) {
      if (!value || !fbNameIsSecret(words, name)) return m;
      const bare = /^["']([^"']*)["']$/.exec(value);
      const target = bare && bare[1] !== undefined ? bare[1] : value;
      if (!target || target === MASK) return m;
      hits.push({ path: trail || '', kind: 'secret' });
      const head = scheme ? scheme + ' ' : '';
      const q = bare ? value.charAt(0) : '';
      return name + sep + head + q + MASK + q;
    }
  );

  return out;
}

/** 兜底结构脱敏：密钥类键名 → ***，header 按 name 判，字符串走 fbMaskText */
function fallbackMask(data) {
  const words = loadWords();
  const hits = [];

  function walk(node, trail) {
    /*
     * JSON 字符串形态的容器（P0-2 的兜底）：`variables: '[{"key":"TOKEN","value":"…"}]'`。
     * 解析 → 递归 → **真有命中才写回**（没命中不动原串：保住格式，也保住幂等）。
     */
    if (typeof node === 'string') {
      const parsed = fbParseJsonContainer(node);
      if (parsed) {
        const before = hits.length;
        const next = walk(parsed, trail);
        if (hits.length > before) return JSON.stringify(next);
        return node;
      }
      return fbMaskText(node, hits, trail);
    }
    if (Array.isArray(node)) return node.map((v, i) => walk(v, trail + '[' + i + ']'));
    if (node && typeof node === 'object') {
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return node;
      const shape = fbHeaderShape(node);
      const out = {};
      for (const k of Object.keys(node)) {
        const t = trail ? trail + '.' + k : k;
        const v = node[k];
        const byHeader = !!shape && k === shape.valueKey && fbNameIsSecret(words, node[shape.nameKey]);
        if (byHeader || fbNameIsSecret(words, k)) {
          // 布尔标志位不是秘密（P3-1）：兜底也要按这个口径，别把 `secret:true` 抹掉
          if (v === undefined || v === null || v === '' || v === MASK || typeof v === 'boolean') {
            out[k] = v;
            continue;
          }
          out[k] = MASK;
          hits.push({ path: t, kind: 'secret' });
          continue;
        }
        out[k] = walk(v, t);
      }
      return out;
    }
    return node;
  }

  return { value: walk(data, ''), hits };
}

/** 词表本身不可用时往 warnings 里补一句（可用则什么都不加） */
function pushWordsWarning(warnings) {
  if (loadWords()) return;
  warnings.push('脱敏词表异常（' + deps.wordsError + '），按名判定已收紧为「键名一律打码」');
}

/* ============================================================
 * 3. 出口一：一条记录
 * ============================================================ */

/**
 * 记录出口：先判能不能外发，再脱敏（集合 secretPaths + 正文正则 + 按名打码）。
 *
 * @param {string|object} collection 集合 key（如 'sites'）或集合定义
 * @param {any} data 一条记录
 * @returns {{allowed:boolean, blocked:boolean, data:any, hits:Array<{path:string,kind:string}>, warnings:string[]}}
 *   blocked=true 时 data 恒为 null、hits 恒为空数组 —— 别再给调用方留「顺手用一下 data」的机会。
 */
function forRecord(collection, data) {
  const warnings = [];

  /* ---- ① 能不能发 ---- */
  const policy = loadPolicy();
  if (!policy) {
    /*
     * 策略模块不可用 → **直接拦截**（P1-3）。
     * 原来这里走 fallbackIsBlocked：认得出 never 就拦，认不出就放行 —— 那是 fail-open，
     * 而「sharePolicy.js 被误删 / 打包缺失」恰恰是它最可能发生的时刻。
     * 判据不对称：错拦一次 = 功能暂时用不了（用户还能改 sharePolicy 或修模块）；
     * 漏放一次 = 标了「禁止外发」的记录出去了，收不回来。
     */
    warnings.push('外发策略模块异常（' + deps.policyError + '），已按「拦截」处理：未知策略一律不外发');
    return { allowed: false, blocked: true, data: null, hits: [], warnings };
  } else {
    let blocked = false;
    try {
      blocked = !!policy.isBlocked(data);
    } catch (e) {
      return {
        allowed: false,
        blocked: true,
        data: null,
        hits: [],
        warnings: warnings.concat('外发策略模块调用失败，已按「拦截」处理：' + errText(e))
      };
    }
    if (blocked) return { allowed: false, blocked: true, data: null, hits: [], warnings };
  }

  /* ---- ② 打码 ---- */
  const redact = loadRedact();
  let value;
  let hits;

  if (!redact) {
    warnings.push('脱敏模块异常（' + deps.redactError + '），已降级为本地最保守打码');
    pushWordsWarning(warnings);
    const fb = fallbackMask(data);
    value = fb.value;
    hits = fb.hits;
  } else {
    try {
      const base = redact.maskEverything(collection, data) || {};
      value = base.value !== undefined ? base.value : base.data;
      hits = Array.isArray(base.hits) ? base.hits.slice() : [];

      // 按名打码在这一档叠加：值形状认不出「字段名叫 token、值是 abc123」这种
      let byName;
      try {
        byName = redact.maskByName(value);
      } catch (e) {
        byName = fallbackMask(value);
        warnings.push('按名打码调用失败，已用本地规则兜底：' + errText(e));
        pushWordsWarning(warnings);
      }
      value = byName.value;
      hits = hits.concat(byName.hits || []);
    } catch (e) {
      warnings.push('脱敏模块调用失败，已降级为本地最保守打码：' + errText(e));
      pushWordsWarning(warnings);
      const fb = fallbackMask(data);
      value = fb.value;
      hits = fb.hits;
    }
  }

  return { allowed: true, blocked: false, data: value, hits, warnings };
}

/* ============================================================
 * 4. 出口二：手动粘贴的文本
 * ============================================================ */

/**
 * 粘贴出口：**强制脱敏，没有「可外发」档**。
 *
 * @param {string} text 用户粘进来的 curl / HTML 片段 / 报错日志
 * @returns {{data:any, hits:Array<{path:string,kind:string}>}}
 *   非字符串入参原样返回、hits 空（调用方传错了不该炸，也不该悄悄换成字符串）。
 */
function forPaste(text) {
  if (typeof text !== 'string' || !text) return { data: text, hits: [] };

  const redact = loadRedact();
  if (!redact) {
    const hits = [];
    return { data: fbMaskText(text, hits, ''), hits };
  }

  try {
    const t = redact.maskText(text);
    // 路径脱敏排在正文脱敏之后：先让正则把地址/手机号吃掉，再折路径，互不干扰
    const p = redact.maskPath(t.value);
    return { data: p.value, hits: (t.hits || []).concat(p.hits || []) };
  } catch (e) {
    const hits = [];
    return { data: fbMaskText(text, hits, ''), hits };
  }
}

/* ============================================================
 * 5. 出口三：聚合摘要（只发白名单字段）
 * ============================================================ */

/** 只对「挑出来的值」做脱敏：字符串走 maskText + maskPath，嵌套结构递归 */
function digestValue(node, trail, redact, hits) {
  if (typeof node === 'string') {
    if (!node) return node;
    if (redact) {
      try {
        const t = redact.maskText(node);
        const p = redact.maskPath(t.value);
        for (const h of t.hits || []) hits.push({ path: trail, kind: h.kind });
        for (const h of p.hits || []) hits.push({ path: trail, kind: h.kind });
        return p.value;
      } catch (e) {
        /* 落到下面的兜底 */
      }
    }
    return fbMaskText(node, hits, trail);
  }
  if (Array.isArray(node)) return node.map((v, i) => digestValue(v, trail + '[' + i + ']', redact, hits));
  if (node && typeof node === 'object') {
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) return node;
    const out = {};
    for (const k of Object.keys(node)) out[k] = digestValue(node[k], trail + '.' + k, redact, hits);
    return out;
  }
  return node;
}

/**
 * 聚合出口：**按字段白名单只挑该发的**，再对挑出来的值脱敏。
 *
 * @param {any} payload 原始对象（整份报告、一类失败样本…）
 * @param {string[]} fields 允许发出去的字段名
 * @returns {{data:object, hits:Array<{path:string,kind:string}>, blocked:boolean, warnings:string[]}}
 *   `fields` 为空数组 / 非数组 / payload 不是对象 → `data: {}`。
 *   **返回空对象而不是原样返回**：原样返回就是「白名单没生效、全发了」，那是最坏的漏发。
 *   被外发策略拦下时 `blocked: true` 且 `data` 也是空对象（聚合出口没有「半个 data」这种东西）。
 */
function forDigest(payload, fields) {
  const empty = { data: {}, hits: [], blocked: false, warnings: [] };
  if (!Array.isArray(fields) || !fields.length) return empty;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return empty;

  const warnings = [];
  const deny = (ws) => ({ data: {}, hits: [], blocked: true, warnings: ws || warnings });

  /* ---- ① 聚合来源也可能是一条记录：照样先问策略 ---- */
  const policy = loadPolicy();
  if (!policy) {
    /* 同 forRecord：策略模块不可用 → 直接拦（P1-3，不再 fail-open） */
    warnings.push('外发策略模块异常（' + deps.policyError + '），已按「拦截」处理：未知策略一律不外发');
    return deny();
  } else {
    let blocked = false;
    try {
      blocked = !!policy.isBlocked(payload);
    } catch (e) {
      return deny(warnings.concat('外发策略模块调用失败，已按「拦截」处理：' + errText(e)));
    }
    if (blocked) return deny();
  }

  /* ---- ② 按白名单挑字段，挑出来的值先做正文脱敏 ---- */
  const redact = loadRedact();
  const allow = fields.filter((f) => typeof f === 'string' && f);
  const hits = [];
  const out = {};
  for (const f of allow) {
    if (!Object.prototype.hasOwnProperty.call(payload, f)) continue;
    out[f] = digestValue(payload[f], f, redact, hits);
  }

  if (!redact) {
    warnings.push('脱敏模块异常（' + deps.redactError + '），已降级为本地最保守打码');
    pushWordsWarning(warnings);
    const fb = fallbackMask(out);
    return { data: fb.value, hits: hits.concat(fb.hits), blocked: false, warnings };
  }

  /* ---- ③ 按名打码：`{token: 'abc123'}` 这种光看值形状认不出 ---- */
  try {
    const byName = redact.maskByName(out);
    return { data: byName.value, hits: hits.concat(byName.hits || []), blocked: false, warnings };
  } catch (e) {
    warnings.push('按名打码调用失败，已用本地规则兜底：' + errText(e));
    pushWordsWarning(warnings);
    const fb = fallbackMask(out);
    return { data: fb.value, hits: hits.concat(fb.hits), blocked: false, warnings };
  }
}

module.exports = {
  MASK,
  forRecord,
  forPaste,
  forDigest
};
