import dayjs from 'dayjs';
import { ENV_OPTIONS, METHOD_OPTIONS } from '../shared/collections';

export function fmtTime(ts: number, full = false): string {
  if (!ts) return '-';
  return dayjs(ts).format(full ? 'YYYY-MM-DD HH:mm:ss' : 'MM-DD HH:mm');
}

export function dayjsValue(v: string) {
  return v ? dayjs(v) : null;
}

export function envOf(value: string) {
  return ENV_OPTIONS.find((e: any) => e.value === value) || null;
}

export function methodOf(value: string) {
  return METHOD_OPTIONS.find((e: any) => e.value === value) || null;
}

/** 风险标签 → AntD 颜色（兼容 [高风险] 与 [🔴高] 两种历史写法） */
export function riskTone(risk: string) {
  if (!risk) return '';
  if (risk.indexOf('🔴') >= 0 || risk.indexOf('高') >= 0) return 'red';
  if (risk.indexOf('🟡') >= 0 || risk.indexOf('中') >= 0) return 'gold';
  if (risk.indexOf('🟢') >= 0 || risk.indexOf('低') >= 0) return 'green';
  return '';
}

/**
 * 把接口记录拼成可直接粘贴执行的 cURL。
 *
 * urlOverride（v0.81.0）：接口记录可能只存路径 `/api/refund`，完整地址要按当前环境
 * 拼出来再复制 —— 拼装规则在 shared/envResolve.js，调用方算好传进来。
 * 不传就退回记录里原本的 url（老记录存整条地址时行为不变）。
 */
export function buildCurl(rec: any, urlOverride?: string): string {
  const d = rec.data || {};
  const method = String(d.method || 'GET').toUpperCase();
  const url = String(urlOverride == null ? d.url || '' : urlOverride || '');
  if (!url) return '';
  const parts = [`curl -X ${method} '${url}'`];
  const headers = String(d.headers || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const h of headers) {
    const idx = h.indexOf(':');
    if (idx > 0) {
      parts.push(`-H '${h.slice(0, idx).trim()}: ${h.slice(idx + 1).trim()}'`);
    }
  }
  const body = String(d.body || '').trim();
  if (body && method !== 'GET') {
    parts.push(`--data-raw '${body.replace(/'/g, `'\\''`)}'`);
  }
  return parts.join(' \\\n  ');
}

/** 取出 SQL / Body 里的 {{变量}} */
export function extractVars(text: string): string[] {
  const out: string[] = [];
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || '')))) {
    const name = m[1];
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function fillVars(text: string, map: Record<string, string>): string {
  return String(text || '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, name) => {
    const v = map[name];
    return v === undefined || v === '' ? all : v;
  });
}

/* ------------------------------------------------------------------ *
 * SQL 片段：把选中的一段文字变成 {{变量}}
 *
 * 纯函数，单独放在这里是为了能单测（scripts/test-recycle.cjs）。
 * 组件那边只负责「记住选区和选中时的文字」「弹框改名」「写回 data」。
 * ------------------------------------------------------------------ */

/** 变量行（和 VarsEditor 的存储格式一致） */
export type VarRow = { name: string; value: string; desc: string };

/** 变换失败的原因：没选中 / 正文变了 / 已经是变量 */
export type ConvertReason = 'empty' | 'changed' | 'already';

export type ConvertResult = {
  ok: boolean;
  reason?: ConvertReason;
  /** 替换后的正文（失败时原样返回） */
  text: string;
  /** 替换后的光标位置（落在 }} 后面；失败时停在选区起点） */
  cursor: number;
  /** 变量名（失败时可能为空串；already 时是里面那个名字） */
  varName: string;
  /** 追加变量后的变量表（失败时原样返回） */
  vars: VarRow[];
};

/** 合法的变量名：字母/数字/下划线/点/横线，且不以数字开头 */
export const VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** 数字占比：'SO20261124001' 这种一长串数字的是单号，不是变量名 */
function digitRatio(s: string): number {
  const text = String(s || '');
  if (!text.length) return 1;
  let n = 0;
  for (const ch of text) if (ch >= '0' && ch <= '9') n++;
  return n / text.length;
}

function normalizeVars(list: any): VarRow[] {
  const arr = Array.isArray(list) ? list : [];
  return arr
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({ name: String(x.name || ''), value: String(x.value || ''), desc: String(x.desc || '') }));
}

/**
 * 猜一个没被占用的变量名。
 *
 *   'orderNo'       → orderNo（是英文标识符，直接用）
 *   'SO20261124001' → var1（虽然字面上也符合「字母开头」，但那是单号不是名字 ——
 *                     数字占比超过一半就当成值，不硬拿来当变量名）
 *   已存在 orderNo  → orderNo2 / orderNo3…
 *   已存在 var1     → var2
 */
export function suggestVarName(selected: string, existingVars: any = []): string {
  const used = new Set(normalizeVars(existingVars).map((v) => v.name.trim()).filter(Boolean));
  const raw = String(selected === undefined || selected === null ? '' : selected).trim();
  const looksLikeName = VAR_NAME_PATTERN.test(raw) && digitRatio(raw) <= 0.5;

  // 不像变量名（中文、纯数字、带空格、一长串数字的单号…）→ var 打头，从 1 数
  if (!looksLikeName) {
    let n = 1;
    while (used.has('var' + n)) n++;
    return 'var' + n;
  }
  if (!used.has(raw)) return raw;
  let n = 2;
  while (used.has(raw + n)) n++;
  return raw + n;
}

/**
 * 把 text[start, end) 换成 {{变量名}}，同时往变量表里追加一条定义。
 *
 * @param text         正文
 * @param start        选区起点
 * @param end          选区终点
 * @param existingVars 已有变量（[{name,value,desc}]）
 * @param expected     点按钮那一刻「原文里选中的那段」。传了就做防错位校验：
 *                     正文已经变了（用户又敲了字/换了选区）就返回 reason='changed'，
 *                     别按旧坐标去替换，否则会切错地方。
 * @param preferredName 用户在弹框里改过的名字；不传就自动猜
 */
export function convertSelectionToVar(
  text: string,
  start: number,
  end: number,
  existingVars: any = [],
  expected?: string,
  preferredName?: string
): ConvertResult {
  const src = text === undefined || text === null ? '' : String(text);
  const vars = normalizeVars(existingVars);

  // 坐标夹到正文范围内：textarea 的 selectionStart 偶尔会比 value 长（受控组件时序）
  const from = Math.max(0, Math.min(src.length, Number(start) || 0));
  const to = Math.max(from, Math.min(src.length, Number(end) || 0));
  const selected = src.slice(from, to);

  const fail = (reason: ConvertReason, varName = ''): ConvertResult => ({
    ok: false,
    reason,
    text: src,
    cursor: from,
    varName,
    vars
  });

  if (!selected.trim()) return fail('empty');

  // 幂等：选中的本来就是 {{xxx}}，不再包一层
  const already = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(selected.trim());
  if (already) return fail('already', already[1]);

  // 防错位：当时选中的文字和现在这段必须一致
  if (expected !== undefined && expected !== null && expected !== selected) return fail('changed');

  const name = String(preferredName || '').trim() || suggestVarName(selected, vars);
  const replacement = `{{${name}}}`;
  const next = src.slice(0, from) + replacement + src.slice(to);
  return {
    ok: true,
    text: next,
    // 光标落在 }} 后面，接着往下写
    cursor: from + replacement.length,
    varName: name,
    vars: vars.concat([{ name, value: '', desc: '' }])
  };
}

/** 整条文本里敏感值的占位（和界面上的打码一致） */
const MASKED_SECRET = '••••••';

/**
 * 整条记录转成便于粘贴的文本。
 * linkMap 是「关联记录 id → 可读标签」，缺省时保留原始 id（老调用方兼容）。
 *
 * P2-2：默认**脱敏**（账号密码 / 密钥变量 / secret 字段一律打码）——
 * 这段文本会进剪贴板、会被粘给聊天窗口或外部工具，明文密码跟着走就是外泄。
 * 确实要明文时由调用方显式传 `{ showSecrets: true }`（目前没有调用方这么做）。
 */
export function recordToText(
  rec: any,
  conf: any,
  linkMap: Record<string, string> = {},
  opts: { showSecrets?: boolean } = {}
): string {
  const showSecrets = !!(opts && opts.showSecrets);
  const d = rec.data || {};
  const lines: string[] = [`【${conf.name}】${rec.title}`];

  /** options 里的 label */
  const label = (f: any, x: any) => (f.options || []).find((o: any) => o.value === x)?.label || String(x);

  /**
   * 账号列表 → 人话。
   *
   * 存的是 JSON 字符串，直接 String() 出来是一串 [{"label":"管理员",...}]，
   * 粘给人看很丑（用户要求「账号：123 密码：456」这种）。
   */
  const fmtAccounts = (raw: any): string => {
    let list: any[] = [];
    try {
      list = JSON.parse(String(raw || '[]'));
    } catch (e) {
      return String(raw || '');
    }
    if (!Array.isArray(list) || !list.length) return '';
    return list
      .filter((a) => a && (a.account || a.label))
      .map((a) => {
        const head = String(a.label || '账号');
        const acc = String(a.account || '—');
        // P2-2：密码默认打码（以前直接把明文拼进文本）
        const pwd = a.password ? `  密码：${showSecrets ? a.password : MASKED_SECRET}` : '';
        const role = Array.isArray(a.role) && a.role.length ? `  角色：${a.role.join('/')}` : '';
        const def = a.isDefault ? '（默认）' : '';
        const note = a.note ? `  备注：${a.note}` : '';
        return `  ${head}${def}：账号 ${acc}${pwd}${role}${note}`;
      })
      .join('\n');
  };

  /**
   * 变量表 → 人话（同理，存的是 JSON）。
   */
  const fmtVars = (raw: any): string => {
    let list: any[] = [];
    try {
      list = JSON.parse(String(raw || '[]'));
    } catch (e) {
      return String(raw || '');
    }
    if (!Array.isArray(list) || !list.length) return '';
    return list
      .filter((v) => v && v.name)
      .map((v) => {
        // P2-2：标了密钥的变量值默认打码（和详情里 EnvVarsView 的显示口径一致）
        const visible = showSecrets || !v.secret;
        const val = v.value ? ` = ${visible ? v.value : MASKED_SECRET}` : '';
        const desc = v.desc ? `   // ${v.desc}` : '';
        return `  {{${v.name}}}${val}${desc}`;
      })
      .join('\n');
  };

  /**
   * 环境变量（sites.variables，type: 'envvars'）→ 人话。
   *
   * P2-2：这个字段以前没分支，掉进最后的 `String(v)` —— 一条记录复制出去就是
   * 整段 JSON，连「标了密钥」的值都明文带着走。这里按 siteFields 的读法
   * （数组 / 对象 / KEY=VALUE 文本三种形状都认）展开，**标了 secret 的值打码**
   * （和详情里 EnvVarsView 的显示口径一致）。
   * 注意：存储层靠 secretPaths `variables[].value` 把**所有**值加密，那是落盘策略；
   * 给人看的文本按每行的「密钥」标记打码，否则 host / tenant 这类非密钥值也没法读。
   */
  const fmtEnvVars = (raw: any): string => {
    let list: any = raw;
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) return '';
      if (text.charAt(0) === '[' || text.charAt(0) === '{') {
        try {
          list = JSON.parse(text);
        } catch (e) {
          list = undefined;
        }
      } else {
        list = undefined;
      }
    }
    const isSecret = (x: any) => !!(x && (x.secret === true || x.secret === 'true' || x.secret === 1));
    const lineOf = (key: string, value: string, secret: boolean) =>
      `  ${key || '—'} = ${value ? (secret ? MASKED_SECRET : value) : ''}`;

    if (Array.isArray(list)) {
      return list
        .filter((x) => x && typeof x === 'object')
        .map((x) => lineOf(String(x.key != null ? x.key : x.name || ''), String(x.value == null ? '' : x.value), isSecret(x)))
        .join('\n');
    }
    if (list && typeof list === 'object') {
      return Object.keys(list)
        .map((k) => {
          const v = (list as any)[k];
          if (v && typeof v === 'object') return lineOf(k, String(v.value == null ? '' : v.value), isSecret(v));
          return lineOf(k, String(v == null ? '' : v), false);
        })
        .join('\n');
    }
    // 认不出的形状（含 KEY=VALUE 纯文本）：原样给出，别替人猜哪些是密钥
    return typeof raw === 'string' ? raw : '';
  };

  for (const f of conf.fields) {
    if (f.key === conf.titleField) continue;
    const v = d[f.key];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && !v.length) continue;

    // 账号列表：多行展开
    if (f.type === 'accounts') {
      const txt = fmtAccounts(v);
      if (txt) lines.push(`${f.label}:\n${txt}`);
      continue;
    }

    // 变量表：多行展开
    if (f.type === 'vars') {
      const txt = fmtVars(v);
      if (txt) lines.push(`${f.label}:\n${txt}`);
      continue;
    }

    // 环境变量（网站管理）：密钥行的值默认打码
    if (f.type === 'envvars') {
      const txt = fmtEnvVars(v);
      if (txt) lines.push(`${f.label}:\n${txt}`);
      continue;
    }

    // 顶层 secret 字段：一律只报打码后的值，别把明文拼进文本
    if (f.type === 'secret') {
      lines.push(`${f.label}: ${showSecrets ? String(v) : MASKED_SECRET}`);
      continue;
    }

    // 指标表 / 场景：存的是 JSON，尽量给个可读形式
    if (f.type === 'metrics' || f.type === 'scene') {
      try {
        const obj = typeof v === 'string' ? JSON.parse(v) : v;
        lines.push(`${f.label}: ${JSON.stringify(obj)}`);
      } catch (e) {
        lines.push(`${f.label}: ${String(v)}`);
      }
      continue;
    }

    const text =
      f.type === 'link'
        ? linkMap[String(v)] || String(v)
        : Array.isArray(v)
        ? v.map((x: any) => label(f, x)).join(' / ')
        : f.type === 'select'
        ? label(f, v)
        : String(v);
    lines.push(`${f.label}: ${text}`);
  }

  if (rec.tags && rec.tags.length) lines.push(`标签: ${rec.tags.join(', ')}`);
  return lines.join('\n');
}

export function hasSecretValue(rec: any, conf: any): boolean {
  const d = rec.data || {};
  return conf.fields.some((f: any) => f.type === 'secret' && d[f.key]);
}

/* ------------------------------------------------------------------ *
 * 回收站
 * ------------------------------------------------------------------ */

/**
 * 回收站保留天数。
 * 必须和主进程的 store.TRASH_RETENTION_DAYS 保持一致 ——
 * 界面上写「30 天后自动清除」，真清理却按别的天数来，就是骗人。
 */
export const TRASH_RETENTION_DAYS = 30;

/**
 * 距离自动清除还剩几天。
 *
 * 向上取整：刚删的显示「30 天」，剩 20.3 天显示「21 天」。
 * 不用 Math.floor —— 剩 0.4 天时会显示「0 天后清除」，用户以为马上就没了。
 */
export function trashDaysLeft(deletedAt: number, now: number = Date.now()): number {
  if (!deletedAt) return TRASH_RETENTION_DAYS;
  const left = TRASH_RETENTION_DAYS - (now - deletedAt) / 86400000;
  return Math.max(0, Math.ceil(left));
}

/** 时间偏移单位 */
export const TIME_UNITS = [
  { value: 'second', label: '秒', ms: 1000 },
  { value: 'minute', label: '分钟', ms: 60000 },
  { value: 'hour', label: '小时', ms: 3600000 },
  { value: 'day', label: '天', ms: 86400000 },
  { value: 'week', label: '周', ms: 604800000 }
];

/** 毫秒差 → 「1 天 2 小时 3 分 4 秒」 */
export function fmtDuration(ms: number): string {
  const abs = Math.abs(ms);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const minutes = Math.floor((abs % 3600000) / 60000);
  const seconds = Math.floor((abs % 60000) / 1000);
  const parts: string[] = [];
  if (days) parts.push(`${days} 天`);
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分`);
  if (seconds || !parts.length) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}
