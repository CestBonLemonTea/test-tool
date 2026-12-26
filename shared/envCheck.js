'use strict';

/**
 * 环境对比 + 环境体检（v1.18.0「第三梯队小工具」的数据层）。
 *
 * 纯函数、零依赖（只复用同目录的 envResolve.js 解析环境变量）、CommonJS：
 * 渲染层 import、测试脚本 require 用的是同一份实现。
 *
 * 两条硬约束（别在后面的改动里破掉）：
 *   1. **不泄露密钥**：账号密码只以「已设置 / 未设置」出现；secret 变量的值
 *      一律显示成 `***`，比较签名里也只留「有没有值」，明文既不进展示文本、
 *      也不进比较签名。单测会把密码和密钥明文逐条断言「不出现在输出里」。
 *   2. **不编造数据**：账号记录里没有「最近改密时间」、也没有「上次验证结果」，
 *      所以体检只做离线静态检查（地址 / 账号 / 变量有没有漏填），
 *      连通检测交给界面上的手点按钮，本文件不发任何网络请求。
 */

const { parseEnvVariables } = require('./envResolve.js');

/** 空值统一占位（展示文本用；比较时两边都空也算一致） */
const DASH = '—';

/** 账号摘要里永不出现密码本身，只说有没有 */
const PWD_SET = '密码已设置';
const PWD_UNSET = '密码未设置';

/** 变量归一化后按 key 排序：比较用的稳定顺序（纯 ASCII 比较，不依赖运行环境的 locale） */
function byKey(a, b) {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

/** 任意值 → 去两端空白的字符串；null / undefined → '' */
function str(v) {
  return v == null ? '' : String(v).trim();
}

/** 错误/非法文本截断，避免一条超长脏数据把提示撑爆 */
function clip(s, max) {
  const t = String(s == null ? '' : s);
  const n = max || 80;
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 取一条站点记录的字段对象（`data` 内层）。
 *
 * 兼容两种入参：
 *   · 记录形状 `{ id, data: { name, url, ... } }`（api.records('sites') 给的就是这个）
 *   · 裸字段对象 `{ name, url, ... }`（单测 / 其它调用方手搓的）
 * `data` 是 null / 字符串 / 数组这些坏形状时当空对象处理；绝不抛异常。
 */
function siteFieldsOf(site) {
  if (!site || typeof site !== 'object' || Array.isArray(site)) return {};
  if (Object.prototype.hasOwnProperty.call(site, 'data')) {
    const d = site.data;
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  }
  return site;
}

/* ============================================================
 * 账号：解析 + 摘要 + 不含密码的签名
 * ============================================================ */

/** 标签：tags 在前、老数据里的 role 并进后面（与 AccountsEditor.accountTagsOf 同一口径） */
function accountTagsOf(row) {
  const pick = (v) =>
    Array.isArray(v)
      ? v
          .map((x) => str(x))
          .filter((s) => s.length > 0)
      : [];
  const out = [];
  for (const v of pick(row && row.tags).concat(pick(row && row.role))) {
    if (out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

/**
 * 解析账号存储值：JSON 字符串（界面存盘的形状）或已经解析好的数组都认。
 * 坏 JSON / 非数组 / 数组里的非对象项一律丢掉 —— 当「没有账号」，不抛错。
 *
 * 返回的行只在本模块内部用：password 只取「有没有值」，不会出现在任何输出里。
 */
function parseAccountRows(raw) {
  let arr = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return [];
    try {
      arr = JSON.parse(text);
    } catch (e) {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const password = x.password == null ? '' : String(x.password);
    out.push({
      label: str(x.label),
      account: str(x.account),
      /** 只留布尔：空白密码不算「已设置」（与体检的 empty-password 同一口径） */
      hasPassword: password.trim().length > 0,
      isDefault: !!x.isDefault,
      note: str(x.note),
      tags: accountTagsOf(x)
    });
  }
  return out;
}

/**
 * 一行账号的展示摘要：`标签 · 账号名 · 默认 · 密码已设置`。
 * **不含密码值**，也不含备注 / 标签（那些只进比较签名，避免把长文本铺进表格）。
 */
function accountDigest(row) {
  const head = [row.label, row.account].filter(Boolean).join(' · ') || '（未填写账号）';
  const parts = [head];
  if (row.isDefault) parts.push('默认');
  parts.push(row.hasPassword ? PWD_SET : PWD_UNSET);
  return parts.join(' · ');
}

/**
 * 单个账号的比较签名：只含「密码有没有」，不含密码本身。
 * 密码换个值但两边都设置了，签名不变（比较的是账号配置是否一致，不是密码是否同一个）。
 */
function accountSignature(row) {
  return JSON.stringify([
    row.label,
    row.account,
    row.hasPassword ? 'pwd:1' : 'pwd:0',
    row.isDefault ? 'default:1' : 'default:0',
    row.note,
    row.tags.slice().sort()
  ]);
}

/** 账号集合视图：展示文本按原顺序，比较签名排序后比（顺序不同不算差异） */
function accountView(raw) {
  const rows = parseAccountRows(raw);
  if (!rows.length) return { text: DASH, sig: '[]' };
  return {
    text: rows.map(accountDigest).join('\n'),
    sig: JSON.stringify(rows.map(accountSignature).sort())
  };
}

/* ============================================================
 * 环境变量：按 key 排序展示；secret 只显示 ***，签名只留有无值
 * ============================================================ */

function variableView(raw) {
  let list;
  try {
    list = parseEnvVariables(raw);
  } catch (e) {
    // parseEnvVariables 本身不该抛；这里再兜一层，坏数据当没有变量
    list = [];
  }
  const sorted = list.slice().sort(byKey);
  if (!sorted.length) return { text: DASH, sig: '[]', items: [] };
  const lines = [];
  const sig = [];
  for (const v of sorted) {
    if (v.secret) {
      // 密钥：展示永远是 ***，不管有没有值；比较只看「有没有值」
      lines.push(v.key + '=***');
      sig.push([v.key, 'secret', v.value.trim().length > 0 ? 'has' : 'none']);
    } else {
      lines.push(v.key + '=' + v.value);
      sig.push([v.key, 'plain', v.value]);
    }
  }
  return { text: lines.join('\n'), sig: JSON.stringify(sig), items: sorted };
}

/* ============================================================
 * diffSites：两个环境并排对比
 * ============================================================ */

/** 对比字段的固定顺序（界面列顺序、测试顺序都以这份为准） */
const DIFF_FIELDS = [
  { key: 'name', label: '名称' },
  { key: 'url', label: '访问地址' },
  { key: 'baseUrl', label: '根地址' },
  { key: 'env', label: '环境' },
  { key: 'accounts', label: '账号' },
  { key: 'variables', label: '环境变量' },
  { key: 'note', label: '备注' }
];

/** 普通单行字段：去空白；空 → 「—」 */
function plainTextView(v) {
  return str(v) || DASH;
}

/** 备注：非空时原样保留（多行、首尾空白都不动），只把 null / undefined / 空串显示成「—」 */
function noteTextView(v) {
  if (v === null || v === undefined) return DASH;
  const s = String(v);
  return s === '' ? DASH : s;
}

/**
 * 并排对比两个站点记录。
 *
 * @param {any} a 站点 A（`{data:{...}}` 或裸字段对象；坏数据当空）
 * @param {any} b 站点 B
 * @returns {{rows: Array<{key:string,label:string,aText:string,bText:string,same:boolean}>, diffCount:number}}
 *
 * 规则：
 *   · 固定 7 行：名称 / 访问地址 / 根地址 / 环境 / 账号 / 环境变量 / 备注；
 *   · 空 / null 展示「—」；
 *   · 账号：展示 `标签 · 账号 · 默认 · 密码已设置/未设置`，多行用换行分隔；
 *     比较签名不含密码、排序后比较（列表顺序不同不算差异；密码有无不同才算）；
 *   · 环境变量：按 key 排序成 `key=value`；secret 的值一律 `***`，签名只留 has/none；
 *   · 备注：原样展示（多行保留），比较精确到每个字符；
 *   · 输出里**永远没有**账号密码明文或 secret 变量原值。
 */
function diffSites(a, b) {
  const da = siteFieldsOf(a);
  const db = siteFieldsOf(b);

  const aa = accountView(da.accounts);
  const ab = accountView(db.accounts);
  const va = variableView(da.variables);
  const vb = variableView(db.variables);

  const nameA = plainTextView(da.name);
  const nameB = plainTextView(db.name);
  const urlA = plainTextView(da.url);
  const urlB = plainTextView(db.url);
  const baseA = plainTextView(da.baseUrl);
  const baseB = plainTextView(db.baseUrl);
  const envA = plainTextView(da.env);
  const envB = plainTextView(db.env);
  const noteA = noteTextView(da.note);
  const noteB = noteTextView(db.note);

  // 每个字段：展示文本 + 比较签名。普通字段的签名 = 去空白后的原值（两边都空都是 ''）
  const cells = {
    name: [nameA, nameB, str(da.name) === str(db.name)],
    url: [urlA, urlB, str(da.url) === str(db.url)],
    baseUrl: [baseA, baseB, str(da.baseUrl) === str(db.baseUrl)],
    env: [envA, envB, str(da.env) === str(db.env)],
    accounts: [aa.text, ab.text, aa.sig === ab.sig],
    variables: [va.text, vb.text, va.sig === vb.sig],
    note: [noteA, noteB, noteA === noteB]
  };

  const rows = DIFF_FIELDS.map((f) => {
    const c = cells[f.key];
    return { key: f.key, label: f.label, aText: c[0], bText: c[1], same: c[2] };
  });
  return { rows, diffCount: rows.filter((r) => !r.same).length };
}

/* ============================================================
 * envHealth：逐站离线静态体检
 * ============================================================ */

/** 同站问题的固定输出顺序（先地址、再账号、再变量、最后跨站重复） */
const HEALTH_CODE_ORDER = [
  'missing-url',
  'missing-base',
  'bad-url',
  'host-mismatch',
  'no-accounts',
  'no-default',
  'empty-password',
  'empty-secret-var',
  'dup-base'
];

/**
 * 根地址归一：去两端空白、转小写、去掉末尾所有斜杠。
 * 只用于「重复根地址」判定；空值 → ''（不参与分组）。
 * 例如 `HTTPS://A.com///` → `https://a.com`。
 */
function normalizeBase(raw) {
  return str(raw).toLowerCase().replace(/\/+$/, '');
}

/**
 * 解析成 URL 对象；只认 http / https（api:send 也只放行这两种）。
 * 非 http(s) / 空 / 解析失败 / 没有主机名 → null（不抛）。
 */
function parseHttpUrl(raw) {
  const s = str(raw);
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.host) return null;
    return u;
  } catch (e) {
    return null;
  }
}

/**
 * 连通检测的目标地址：根地址优先，没填退回访问地址（只看字段原值，不自动派生）。
 * 只认能解析的 http(s)；不行就返回 ok:false + reason，由界面禁用按钮并提示。
 *
 * @returns {{url:string, ok:boolean, reason:''|'empty'|'bad-url'}}
 */
function connectTargetOf(site) {
  const d = siteFieldsOf(site);
  const raw = str(d.baseUrl) || str(d.url);
  if (!raw) return { url: '', ok: false, reason: 'empty' };
  if (!parseHttpUrl(raw)) return { url: raw, ok: false, reason: 'bad-url' };
  return { url: raw, ok: true, reason: '' };
}

/**
 * 静态体检。只读传进来的站点记录，不联网、不写任何东西。
 *
 * @param {Array<any>} sites 站点记录（`{id, data:{...}}`；非数组当空）
 * @param {number} [now] 预留给将来的时效类检查；当前**没有任何时间类规则**——
 *                       账号没有存「最近改密时间 / 上次验证结果」，不编造「多久没换密码」。
 * @returns {Array<{siteId:string, siteName:string, level:'warn'|'info', code:string, text:string}>}
 *
 * 规则（按 sites 顺序；同站按 HEALTH_CODE_ORDER 固定顺序）：
 *   missing-url       warn  访问地址为空
 *   missing-base      warn  根地址为空
 *   bad-url           warn  非空但不是合法 http(s) 地址（url / baseUrl 各报各的）
 *   host-mismatch     info  url 与 baseUrl 都能解析且 host（含端口）不同
 *   no-accounts       warn  没有任何账号（含 accounts 坏数据）
 *   no-default        info  有账号但没有默认账号
 *   empty-password    info  有账号名但密码为空（逐账号一条，带账号名）
 *   empty-secret-var  warn  secret 变量值为空（逐变量一条，只带变量名）
 *   dup-base          info  baseUrl 归一后与其它站点重复（每个涉及的站点一条）
 *
 * text 里不会出现任何账号密码或 secret 变量的值。
 */
function envHealth(sites, now) {
  // now 预留给将来的时效类检查；当前没有任何时间类规则（不编造数据）
  void now;
  const list = Array.isArray(sites) ? sites : [];

  // 先扫一遍根地址分组：key = 归一后的 baseUrl，value = 涉及的站点下标
  const baseGroups = new Map();
  list.forEach((site, idx) => {
    const d = siteFieldsOf(site);
    const norm = normalizeBase(d.baseUrl);
    if (!norm) return;
    if (!baseGroups.has(norm)) baseGroups.set(norm, []);
    baseGroups.get(norm).push(idx);
  });

  const out = [];
  list.forEach((site) => {
    const rec = site && typeof site === 'object' && !Array.isArray(site) ? site : {};
    const d = siteFieldsOf(site);
    const siteId = rec.id === undefined || rec.id === null ? '' : String(rec.id);
    const siteName = str(d.name) || '（未命名站点）';
    const local = [];
    const push = (level, code, text) => local.push({ level, code, text });

    const urlRaw = str(d.url);
    const baseRaw = str(d.baseUrl);

    // a. 必填地址
    if (!urlRaw) push('warn', 'missing-url', '访问地址（url）为空');
    if (!baseRaw) push('warn', 'missing-base', '根地址（baseUrl）为空，拼接接口地址时会缺前缀');

    // bad-url：非空但不是 http(s)（用 new URL 容错）
    const urlObj = parseHttpUrl(urlRaw);
    const baseObj = parseHttpUrl(baseRaw);
    if (urlRaw && !urlObj) push('warn', 'bad-url', '访问地址不是合法的 http(s) 地址：' + clip(urlRaw, 80));
    if (baseRaw && !baseObj) push('warn', 'bad-url', '根地址不是合法的 http(s) 地址：' + clip(baseRaw, 80));

    // b. 主机不一致：两边都能解析才比；host 含端口，协议不参与
    if (urlObj && baseObj && urlObj.host.toLowerCase() !== baseObj.host.toLowerCase()) {
      push(
        'info',
        'host-mismatch',
        '访问地址的主机（' + urlObj.host + '）和根地址的主机（' + baseObj.host + '）不一样，确认一下是不是同一套环境'
      );
    }

    // c ~ e. 账号
    const accounts = parseAccountRows(d.accounts);
    if (!accounts.length) {
      push('warn', 'no-accounts', '还没有配置账号');
    } else {
      if (!accounts.some((a) => a.isDefault)) push('info', 'no-default', '有账号，但没设默认账号');
      for (const a of accounts) {
        if (a.account && !a.hasPassword) {
          push('info', 'empty-password', '账号「' + a.account + '」没设密码');
        }
      }
    }

    // f. 密钥变量没值（只报变量名，绝不带值）
    for (const v of variableView(d.variables).items) {
      if (v.secret && !v.value.trim()) push('warn', 'empty-secret-var', '密钥变量 ' + v.key + ' 没有值');
    }

    // g. 根地址重复：只在至少两个站点共用时，给每个涉及的站点各一条
    const norm = normalizeBase(baseRaw);
    const group = norm ? baseGroups.get(norm) : null;
    if (group && group.length > 1) {
      push('info', 'dup-base', '根地址和另外 ' + (group.length - 1) + ' 个站点相同：' + norm);
    }

    // 同站按固定 code 顺序输出（同一 code 内保持账号 / 变量的原始顺序）
    local.sort((x, y) => HEALTH_CODE_ORDER.indexOf(x.code) - HEALTH_CODE_ORDER.indexOf(y.code));
    for (const it of local) out.push({ siteId, siteName, level: it.level, code: it.code, text: it.text });
  });

  return out;
}

module.exports = {
  diffSites,
  envHealth,
  normalizeBase,
  connectTargetOf,
  siteFieldsOf,
  DIFF_FIELDS,
  HEALTH_CODE_ORDER
};
