/**
 * 「流程模板草稿」的界面纯逻辑（第二批只读 AI）。
 *
 * 为什么单独拆一份：跟 reviewText.ts 一样，把能直接算对错的部分（结果整形、
 * 按错误码分层、复制出去的纯文本）和 React 隔开，esbuild 转一下就能在 Node 里断言。
 *
 * 三条硬口径：
 *   1. 草稿只是给人看的草稿 —— 这里没有任何写库动作，只产出文字；
 *   2. 失败也不吃掉 meta（脱敏摘要 / 降级提示照带），认不出的错误码也要说人话；
 *   3. 复制文本第一行必须写明「模型生成，以人判断为准」。
 */

import { errorTextOf as baseErrorTextOf } from './explainText';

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
    title: '通道回了，但不是一份能看的草稿',
    hint: '草稿结构缺了或者类型不对。再点一次；一直都这样就看一眼主进程日志。'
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
