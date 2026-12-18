/**
 * 「流程模板草稿」的界面纯逻辑（第二批只读 AI）。
 *
 * 为什么单独拆一份：跟 reviewText.ts 一样，把能直接算对错的部分（结果整形、
 * 按错误码分层、复制出去的纯文本）和 React 隔开，esbuild 转一下就能在 Node 里断言。
 *
 * 四条硬口径：
 *   1. 草稿只是给人看的草稿 —— 这里没有任何写库动作，只产出文字 / 一条待保存的记录数据；
 *   2. 失败也不吃掉 meta（脱敏摘要 / 降级提示照带），认不出的错误码也要说人话；
 *   3. 复制文本第一行必须写明「模型生成，以人判断为准」；
 *   4. v1.7.0 起「按草稿新建流程」走这里：只认动作清单里还在的动作（ui 认 uiActions、
 *      api 认 apiActions），产出的是 flows 集合那条记录该长的样子，真正写库由面板在用户点
 *      「确认新建」后才做。v1.9.0 起接口流程（api）也走这里：必须至少有一条带 path 的 call，
 *      快照字段按 call 的 snapshot 清单白名单保留，少了请求地址就不建。
 */

import { errorTextOf as baseErrorTextOf } from './explainText';
import { actionById } from '../../../shared/uiActions';
import { actionById as apiActionById } from '../../../shared/apiActions';

export type FlowDraftKind = 'ui' | 'api';

export type FlowDraftStep = {
  actionId: string;
  action: string;
  params: Record<string, any>;
};

export type FlowDraft = {
  name: string;
  kind: FlowDraftKind;
  pageName: string;
  note: string;
  steps: FlowDraftStep[];
};

export type FlowDraftMeta = {
  model?: string;
  ms?: number;
  /** 外发前脱敏摘要（主进程生成，形如「已脱敏 2 处」） */
  hits?: string;
  /** 非空 = 这次走了降级路径 / 有截断等提醒，用户得知道 */
  warnings?: string[];
};

export type FlowDraftResult = {
  ok: boolean;
  code: string;
  message: string;
  draft: FlowDraft | null;
  meta: FlowDraftMeta;
};

/** 本通道特有的错误码；既有码（not-configured / timeout / network / http-NNN 等）复用 explainText 那一套 */
const FLOW_DRAFT_ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'no-description': {
    title: '还没写流程描述',
    hint: '先用一句话说清想做什么（比如「打开登录页，输入账号密码，点登录」），再让模型草拟。'
  },
  'capability-off': {
    title: '「流程模板草稿」这条能力关着，这次没发出去',
    hint: '到 设置 → AI 接入 的能力开关里，把「流程模板草稿」重新打开，再回来试。'
  },
  'parse-failed': {
    title: '模型回了话，但没按约定的格式回',
    hint: '再点一次试试；每次都这样，多半是这个模型不擅长按约定的 JSON 回草稿，换一个模型看看。'
  },
  'bad-response': {
    title: '模型这次没给出能用的回复',
    hint: '上面那行原文写了它回了什么（不是 JSON、空响应、或服务端报错）。再点一次；每次都这样，先看原文，再换个模型试试。'
  },
  exception: {
    title: '调用通道时出了意外',
    hint: '再点一次；一直这样就记下下面那行原文，多半是主进程故障。'
  }
};

/** 按 code 给出「这是哪一类 + 先干嘛」；认不出的落到 explainText 的兜底文案 */
export function errorTextOf(code: string): { title: string; hint: string } {
  const own = FLOW_DRAFT_ERROR_TEXT[String(code || '')];
  if (own) return own;
  return baseErrorTextOf(String(code || ''));
}

function textOf(v: any): string {
  return v === undefined || v === null ? '' : String(v).trim();
}

function cleanMeta(raw: any): FlowDraftMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: FlowDraftMeta = {};
  if (raw.model !== undefined && raw.model !== null) out.model = String(raw.model);
  const ms = Number(raw.ms);
  if (raw.ms !== undefined && raw.ms !== null && Number.isFinite(ms) && ms >= 0) out.ms = ms;
  if (raw.hits !== undefined && raw.hits !== null) out.hits = String(raw.hits);
  out.warnings = Array.isArray(raw.warnings)
    ? raw.warnings.map((w: any) => textOf(w)).filter(Boolean)
    : [];
  return out;
}

/** 只留对象形状的步骤；参数不是普通对象就当空对象，不炸也不编 */
function cleanSteps(raw: any): FlowDraftStep[] {
  if (!Array.isArray(raw)) return [];
  const out: FlowDraftStep[] = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const params =
      it.params && typeof it.params === 'object' && !Array.isArray(it.params) ? it.params : {};
    out.push({
      actionId: textOf(it.actionId),
      action: textOf(it.action),
      params
    });
  }
  return out;
}

/** 把草稿字段收拾成界面能直接读的结构；不是对象就返回 null（不硬造一份假草稿） */
export function normalizeDraft(raw: any, fallbackKind: FlowDraftKind = 'ui'): FlowDraft | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind: FlowDraftKind = raw.kind === 'api' ? 'api' : raw.kind === 'ui' ? 'ui' : fallbackKind;
  return {
    name: textOf(raw.name),
    kind,
    pageName: textOf(raw.pageName),
    note: textOf(raw.note),
    steps: cleanSteps(raw.steps)
  };
}

/**
 * 通道回来的东西整形一次：缺字段不炸，统一成界面看得懂的结构。
 * 失败分支也保留能读的草稿与 meta（提醒 / 脱敏摘要不能被吞掉）。
 */
export function normalizeFlowDraft(raw: any, fallbackKind: FlowDraftKind = 'ui'): FlowDraftResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'bad-response', message: '通道没回任何东西', draft: null, meta: {} };
  }
  const meta = cleanMeta(raw.meta);
  const message = raw.message ? String(raw.message) : '';
  if (raw.ok === true) {
    const draft = normalizeDraft(raw.draft, fallbackKind);
    if (!draft) {
      return { ok: false, code: 'bad-response', message: '通道说成功了，但没带回草稿内容', draft: null, meta };
    }
    return { ok: true, code: 'ok', message, draft, meta };
  }
  const draft = normalizeDraft(raw.draft, fallbackKind);
  return {
    ok: false,
    code: raw.code ? String(raw.code) : 'bad-response',
    message,
    draft,
    meta
  };
}

/** 参数值上屏：字符串原样，对象 / 数组 / 数字等转成 JSON 文本，别显示成 [object Object] */
export function formatParamValue(v: any): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
}

export type FlowDraftCopyInput = {
  draft: FlowDraft;
  meta?: FlowDraftMeta;
};

/**
 * 复制出去的纯文本：第一行先声明是模型生成的、以人判断为准；
 * 随后写清名称 / 类型 / 页面 / 备注，再逐条列步骤。
 * 每步的 actionId 和 params 都按 JSON 字符串化，贴到别处不会丢结构。
 */
export function buildFlowDraftText(input: FlowDraftCopyInput): string {
  const src = input && input.draft;
  const d = normalizeDraft(src, src && src.kind === 'api' ? 'api' : 'ui');
  if (!d) return '模型生成，以人判断为准。下面只是草稿，不会自动保存。\n（没有可复制的草稿）';
  const meta = cleanMeta((input && input.meta) || {});
  const lines: string[] = [];
  lines.push('模型生成，以人判断为准。下面只是草稿，不会自动保存。');
  lines.push('流程名：' + (d.name || '(未命名)'));
  lines.push('类型：' + (d.kind === 'api' ? '接口流程（api）' : 'UI 流程（ui）'));
  lines.push('页面：' + (d.pageName || '(未指定)'));
  lines.push('备注：' + (d.note || '(无)'));
  const modelBits: string[] = [];
  if (meta.model) modelBits.push('模型：' + meta.model);
  if (typeof meta.ms === 'number') modelBits.push('耗时：' + meta.ms + 'ms');
  if (modelBits.length) lines.push(modelBits.join(' · '));
  const hits = String(meta.hits || '').trim();
  if (hits) lines.push('外发前已脱敏：' + hits);
  const warnings = meta.warnings || [];
  if (warnings.length) lines.push('提醒：' + warnings.join('；'));
  lines.push('');
  lines.push('步骤（' + d.steps.length + ' 步）：');
  if (!d.steps.length) lines.push('（模型没拆出可用的步骤）');
  d.steps.forEach((s, i) => {
    lines.push((i + 1) + '. actionId=' + JSON.stringify(s.actionId || '') + ' · ' + (s.action || '(未命名动作)'));
    lines.push('   参数：' + JSON.stringify(s.params || {}));
  });
  return lines.join('\n');
}

/* ============================================================
 * v1.7.0：草稿 → flows 集合记录数据（「按草稿新建流程」用）
 * ============================================================ */

/** 一次最多建多少步（和模型那边的上限一致，超出的截掉） */
export const FLOW_RECORD_MAX_STEPS = 30;

/** 接口快照认得的 HTTP 方法（只认这些，其它一律当 GET；生成器按方法名直接展开） */
const FLOW_HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

/** 和 src/components/ui-bricks/brickHelpers.ts 的 FlowRecordData 对齐 */
export type UiFlowRecordDataFromDraft = {
  name: string;
  kind: 'ui';
  pageId: string;
  pageName: string;
  steps: string;
  pomMode: 'none';
  pomClass: string;
  pomVar: string;
  note: string;
};

/** 和 src/components/api-bricks/apiBrickHelpers.ts 的 ApiFlowRecordData 对齐 */
export type ApiFlowRecordDataFromDraft = {
  name: string;
  kind: 'api';
  baseUrl: string;
  testName: string;
  steps: string;
  note: string;
};

export type FlowRecordDataFromDraft = UiFlowRecordDataFromDraft | ApiFlowRecordDataFromDraft;

export type FlowRecordBuildResult =
  | { ok: true; name: string; stepCount: number; data: FlowRecordDataFromDraft }
  | { ok: false; code: 'no-steps' | 'no-known-steps' | 'no-api-snapshot'; message: string };

/** 单行文本：去首尾空白、把连续空白压成一个空格；对象 / 数组这类脏值当空 */
function singleLine(raw: any): string {
  if (raw === undefined || raw === null || typeof raw === 'object') return '';
  return String(raw).replace(/\s+/g, ' ').trim();
}

/** 多行文本（请求头 / 请求体）：保留换行，只统一换行符并去首尾空白 */
function multiLine(raw: any): string {
  if (raw === undefined || raw === null || typeof raw === 'object') return '';
  return String(raw).replace(/\r\n?/g, '\n').trim();
}

/**
 * 请求头统一成多行文本 `Key: Value`。
 * 模型给字符串就逐行规整；给数组（接口快照的 [{k,v}] 形状）就拼回多行文本。
 * 空行、没名字的行丢掉；没冒号的行按「只有名字」保留（和生成器 normalizeHeaders 一个口径）。
 */
function headerLines(raw: any): string {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const h of raw) {
      if (!h || typeof h !== 'object') continue;
      const k = singleLine(h.k !== undefined ? h.k : h.name !== undefined ? h.name : h.key);
      if (!k) continue;
      const v = h.v !== undefined ? h.v : h.value !== undefined ? h.value : '';
      out.push(k + ':' + (v === undefined || v === null || typeof v === 'object' ? '' : ' ' + singleLine(v)));
    }
    return out.join('\n');
  }
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * 草稿 → 一条 flows 记录的 data。
 *
 * 写库前最后一道本地闸：
 *   · ui 草稿只认 shared/uiActions 里还在的动作；api 草稿只认 shared/apiActions 里还在的动作；
 *   · 参数只留动作定义里有的 key（api 的 call 再加 snapshot 清单里的接口快照字段 ——
 *     apiName / method / path / headers / body），清单外的一律丢；
 *   · ui 参数里 boolean 类型归一成真布尔，其余转成去空白的字符串，空串不要；
 *     api 的 method 转大写（认不出的方法回落 GET），headers / body 保留多行文本，
 *     空值不要；对象 / 数组这类脏值直接丢（服务端解析过一遍，这里再兜一层）；
 *   · 接口流程里至少得有一条带 path（请求地址）的 call，一条都没有就拒绝 ——
 *     没有地址的接口流程建出来也跑不了，不如说清楚缺什么；
 *   · 步骤上限 30 步；一步都不剩就失败，不建空壳流程。
 */
export function buildFlowRecordFromDraft(draft: FlowDraft | null): FlowRecordBuildResult {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, code: 'no-steps', message: '还没有可用草稿，先让模型草拟一次。' };
  }
  const d = normalizeDraft(draft, 'ui');
  if (!d) return { ok: false, code: 'no-steps', message: '还没有可用草稿，先让模型草拟一次。' };
  const apiMode = d.kind === 'api';
  const lookup: (id: string) => any = apiMode ? apiActionById : actionById;
  const out: Array<{ actionId: string; params: Record<string, any> }> = [];
  let apiCallOk = false;
  for (const s of d.steps) {
    if (out.length >= FLOW_RECORD_MAX_STEPS) break;
    const def: any = s && s.actionId ? lookup(s.actionId) : null;
    if (!def || !def.id) continue;
    const rawParams = s.params && typeof s.params === 'object' ? s.params : {};
    const params: Record<string, any> = {};
    const snapKeys: string[] = Array.isArray(def.snapshot) ? def.snapshot.map(String) : [];
    const defs: any[] = Array.isArray(def.params) ? def.params : [];
    for (const p of defs) {
      if (!p || !p.key) continue;
      if (!Object.prototype.hasOwnProperty.call(rawParams, p.key)) continue;
      const raw = rawParams[p.key];
      if (raw === undefined || raw === null || typeof raw === 'object') continue;
      if (p.type === 'boolean') {
        const b = typeof raw === 'boolean' ? raw : ['true', '1', 'yes', 'on'].indexOf(String(raw).trim().toLowerCase()) >= 0;
        params[String(p.key)] = b;
      } else {
        const v = String(raw).trim();
        if (!v) continue;
        params[String(p.key)] = v;
      }
    }
    for (const key of snapKeys) {
      if (!Object.prototype.hasOwnProperty.call(rawParams, key)) continue;
      const raw = rawParams[key];
      let v = '';
      if (key === 'method') {
        const m = singleLine(raw).toUpperCase();
        v = FLOW_HTTP_METHODS.indexOf(m) >= 0 ? m : 'GET';
      } else if (key === 'headers') {
        v = headerLines(raw);
      } else if (key === 'body') {
        v = multiLine(raw);
      } else {
        v = singleLine(raw);
      }
      if (!v) continue;
      params[key] = v;
    }
    if (apiMode && String(def.id) === 'call') {
      const hasPath = !!params.path;
      // 调用接口没给地址 → 这一步没用了，不写进记录（headless 的 call 只会生成一条缺地址的告警）
      if (!hasPath) continue;
      if (!params.method) params.method = 'GET';
      apiCallOk = true;
    }
    out.push({ actionId: String(def.id), params });
  }
  if (!out.length) {
    return {
      ok: false,
      code: 'no-known-steps',
      message: '草稿里没有动作清单里还存在的步骤，建不了流程；换个说法再让模型草拟一次。'
    };
  }
  if (apiMode && !apiCallOk) {
    return {
      ok: false,
      code: 'no-api-snapshot',
      message: '草稿里没有带请求地址（path）的接口调用步骤，建不了接口流程；让模型补上 method / path 再草拟一次，或复制草稿后到接口积木里手动新建。'
    };
  }
  const name = d.name.trim() || 'AI 草稿流程';
  if (apiMode) {
    const data: ApiFlowRecordDataFromDraft = {
      name,
      kind: 'api',
      baseUrl: '',
      testName: '',
      steps: JSON.stringify(out),
      note: d.note.trim()
    };
    return { ok: true, name, stepCount: out.length, data };
  }
  const data: UiFlowRecordDataFromDraft = {
    name,
    kind: 'ui',
    pageId: '',
    pageName: d.pageName.trim(),
    steps: JSON.stringify(out),
    pomMode: 'none',
    pomClass: '',
    pomVar: '',
    note: d.note.trim()
  };
  return { ok: true, name, stepCount: out.length, data };
}
