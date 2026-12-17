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
 *   4. v1.7.0 起「按草稿新建流程」走这里：只认 ui 草稿、只认动作清单里还在的动作，
 *      产出的是 flows 集合那条记录该长的样子，真正写库由面板在用户点「确认新建」后才做。
 */

import { errorTextOf as baseErrorTextOf } from './explainText';
import { actionById } from '../../../shared/uiActions';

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

/** 和 src/components/ui-bricks/brickHelpers.ts 的 FlowRecordData 对齐 */
export type FlowRecordDataFromDraft = {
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

export type FlowRecordBuildResult =
  | { ok: true; name: string; stepCount: number; data: FlowRecordDataFromDraft }
  | { ok: false; code: 'not-ui' | 'no-steps' | 'no-known-steps'; message: string };

/**
 * 草稿 → 一条 flows 记录的 data。
 *
 * 写库前最后一道本地闸：
 *   · 只认 ui 草稿（接口流程的数据形状不一样，这里不硬拼，明确拒绝）；
 *   · 动作 ID 必须在 shared/uiActions 里还存在（模型编的、老版本删掉的一律丢）；
 *   · 参数只留动作定义里有的 key，boolean 类型归一成真布尔，其余转成去空白的字符串，
 *     空串不要；对象 / 数组这类脏值直接丢（服务端解析过一遍，这里再兜一层）；
 *   · 步骤上限 30 步；一步都不剩就失败，不建空壳流程。
 */
export function buildFlowRecordFromDraft(draft: FlowDraft | null): FlowRecordBuildResult {
  if (!draft || typeof draft !== 'object') {
    return { ok: false, code: 'no-steps', message: '还没有可用草稿，先让模型草拟一次。' };
  }
  const d = normalizeDraft(draft, 'ui');
  if (!d) return { ok: false, code: 'no-steps', message: '还没有可用草稿，先让模型草拟一次。' };
  if (d.kind !== 'ui') {
    return {
      ok: false,
      code: 'not-ui',
      message: '接口流程草稿暂时不支持「按草稿新建」，请复制草稿后到接口积木里手动新建。'
    };
  }
  const out: Array<{ actionId: string; params: Record<string, any> }> = [];
  for (const s of d.steps) {
    if (out.length >= FLOW_RECORD_MAX_STEPS) break;
    const def: any = s && s.actionId ? actionById(s.actionId) : null;
    if (!def || !def.id) continue;
    const params: Record<string, any> = {};
    const defs: any[] = Array.isArray(def.params) ? def.params : [];
    for (const p of defs) {
      if (!p || !p.key) continue;
      if (!s.params || !Object.prototype.hasOwnProperty.call(s.params, p.key)) continue;
      const raw = s.params[p.key];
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
    out.push({ actionId: String(def.id), params });
  }
  if (!out.length) {
    return {
      ok: false,
      code: 'no-known-steps',
      message: '草稿里没有动作清单里还存在的步骤，建不了流程；换个说法再让模型草拟一次。'
    };
  }
  const name = d.name.trim() || 'AI 草稿流程';
  const data: FlowRecordDataFromDraft = {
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
