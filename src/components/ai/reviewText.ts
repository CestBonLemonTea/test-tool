/**
 * 第一批只读 AI（意图审查 / JMX 审查 / 输出解释）的界面纯逻辑。
 *
 * 为什么单独一个文件：跟 explainText.ts 一样，这里放的是「能算对错」的部分 ——
 * 造结果的整形、错误码分层文案、复制出去的纯文本长什么样，跟 React 无关。
 * esbuild 转一下就能在 Node 里直接断言，不必起 Electron 窗口。
 *
 * 规则跟 explainText.ts 一致：
 *   - 失败分支不许把已有的信息吃掉（issues / meta 照带）；
 *   - 认不出的 code 也不许只显示「出错了」；
 *   - 复制文本第一行必须写明「模型生成、以人判断为准」。
 */

import { errorTextOf as baseErrorTextOf } from './explainText';

/**
 * JMX 审查的可选「可直接应用」的修改提案（服务器已做静态清洗；界面还要对着 editable 再核一遍）。
 * 意图审查不会带 edit（后端 parseReviewIssuesReply 不看它）。
 */
export type ReviewEdit = {
  kind: string;
  index: number;
  field: string;
  name?: string;
  type?: string;
  from: string | number;
  to: string | number;
};

/** 一条审查意见：哪一行、什么问题、怎么改（line 为 0 表示位置未知）；edit 只有 JMX 审查可能有 */
export type ReviewIssue = { line: number; problem: string; fix: string; edit?: ReviewEdit };

export type ReviewMeta = {
  model?: string;
  ms?: number;
  /** 脱敏摘要（主进程 summarizeHits 生成） */
  hits?: string;
  /** 非空 = 这次是降级路径跑的，用户得知道 */
  warnings?: string[];
};

export type ReviewResult = {
  ok: boolean;
  code?: string;
  message?: string;
  issues: ReviewIssue[];
  meta: ReviewMeta;
};

export type ReviewKind = 'intent' | 'jmx';

/**
 * 本批通道特有的错误码：既有码（not-configured / timeout / network /
 * parse-failed / http-NNN）复用 explainText 那一套，这里只补新的。
 */
const REVIEW_ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'no-code': {
    title: '还没有生成的代码可审查',
    hint: '先在代码生成页把积木步骤拼出来、生成预览，再来让模型对照意图看一遍。'
  },
  'no-steps': {
    title: '还没有步骤列表，没法判断对错',
    hint: '回到积木区把「想做什么」的步骤拼好（哪怕一两条），再回来让模型看。'
  },
  'no-xml': {
    title: '还没有 JMX 脚本可审查',
    hint: '先在脚本生成页生成一份 .jmx 预览，再来让模型只读看一遍。'
  },
  'no-output': {
    title: '还没有运行输出可解释',
    hint: '先在代码调试页跑一次，拿到输出再来让模型看一遍。'
  },
  exception: {
    title: '调用通道时出了意外',
    hint: '再点一次；一直都这样就把下面那行原文记下来，多半是主进程故障。'
  }
};

/** 按 code 给出「哪一类 + 先干嘛」；认不出的 code 落 explainText 的兜底文案 */
export function errorTextOf(code: string): { title: string; hint: string } {
  const own = REVIEW_ERROR_TEXT[String(code || '')];
  if (own) return own;
  return baseErrorTextOf(code);
}

/** 只留「有问题描述」的条目：脏数据一律当没有（不炸、不编） */
export function cleanIssues(raw: any): ReviewIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewIssue[] = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const problem = String((it as any).problem === undefined || (it as any).problem === null ? '' : (it as any).problem).trim();
    if (!problem) continue;
    const fixRaw = (it as any).fix;
    const fix = fixRaw === undefined || fixRaw === null ? '' : String(fixRaw).trim();
    const n = Number((it as any).line);
    const line = Number.isFinite(n) && n >= 0 && Math.floor(n) === n ? n : 0;
    const item: ReviewIssue = { line, problem, fix };
    if ((it as any).edit && typeof (it as any).edit === 'object' && !Array.isArray((it as any).edit)) {
      item.edit = (it as any).edit;
    }
    out.push(item);
  }
  return out;
}

/**
 * 通道回来的东西整形一次：缺字段不炸，一律变成界面上看得懂的结构。
 * 失败分支也带出 issues / meta（即便后端当前失败时恒为空数组，契约上不许吃掉）。
 */
export function normalizeReview(r: any): ReviewResult {
  if (!r || typeof r !== 'object') {
    return { ok: false, code: 'bad-response', message: '通道没回任何东西', issues: [], meta: {} };
  }
  if (r.ok === true) {
    return { ok: true, code: 'ok', issues: cleanIssues(r.issues), meta: r.meta || {} };
  }
  return {
    ok: false,
    code: r.code || 'bad-response',
    message: r.message ? String(r.message) : '',
    issues: cleanIssues(r.issues),
    meta: r.meta || {}
  };
}

function pad2(n: number): string {
  return (n < 10 ? '0' : '') + n;
}

/** 本地时间 YYYY-MM-DD HH:mm:ss（不依赖 utils/dayjs，纯函数好测） */
export function formatWhen(at: number): string {
  const d = new Date(Number(at));
  if (!Number.isFinite(d.getTime())) return '';
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ':' +
    pad2(d.getSeconds())
  );
}

export type CopyReviewInput = {
  kind: ReviewKind;
  /** 对谁说的：JMX 审查是文件名，意图审查是页面名 */
  refTitle: string;
  /** 可选的编号（通常不传，留空就不写括号） */
  refId?: string;
  /** 发起时间（毫秒戳） */
  at: number;
  meta?: ReviewMeta;
  issues: ReviewIssue[];
  /** 额外说明（比如「原文兜底，没整理过」），有就单独占一行 */
  extraNote?: string;
};

/** 复制出去的纯文本：标题行 + 对象 + 模型/时间，再逐条编号 */
export function buildReviewText(input: CopyReviewInput): string {
  const kind: ReviewKind = input.kind === 'jmx' ? 'jmx' : 'intent';
  const title = kind === 'jmx' ? 'JMX 审查' : '意图审查';
  const lines: string[] = [];
  lines.push(title + '（模型生成，仅供参考，以人判断为准）');
  const refLabel = kind === 'jmx' ? '脚本' : '页面';
  const refTitle = input.refTitle || '(未命名)';
  const refId = input.refId ? '（' + input.refId + '）' : '';
  lines.push(refLabel + '：' + refTitle + refId);
  const meta = input.meta || {};
  const ms = typeof meta.ms === 'number' && meta.ms > 0 ? ' · 耗时 ' + (meta.ms / 1000).toFixed(1) + ' 秒' : '';
  lines.push('模型：' + (meta.model || '没回') + ' · 发起于 ' + formatWhen(input.at) + ms);
  if (String(meta.hits || '').trim()) lines.push('外发前已脱敏：' + String(meta.hits).trim());
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);
  if (warnings.length) lines.push('降级提示：' + warnings.join('；'));
  if (String(input.extraNote || '').trim()) lines.push(String(input.extraNote).trim());

  if (!input.issues.length) {
    lines.push('');
    lines.push('（模型没有指出问题）');
    return lines.join('\n');
  }
  input.issues.forEach((it, i) => {
    lines.push('');
    lines.push(i + 1 + '. ' + (it.line > 0 ? '第 ' + it.line + ' 行' : '位置未知'));
    lines.push('   问题：' + it.problem);
    if (it.fix) lines.push('   建议：' + it.fix);
  });
  return lines.join('\n');
}
