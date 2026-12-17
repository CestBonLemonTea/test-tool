/**
 * 失败原因解释（阶段 2）的纯逻辑：三段整形、错误分层文案、复制文本。
 *
 * 为什么单独一个文件：这些是「能算对错」的部分（空段不渲染、code 分类、
 * 复制出来的文本长什么样），跟 React 无关。拆出来之后 esbuild 打个包就能在
 * Node 里跑断言，不必起 Electron 窗口来验。
 */

/* 时间格式只认 src/utils.ts 那一份：详情页别处也是它，两套格式化迟早对不上 */
import { fmtTime } from '../../utils';

/** 三段：字段名是通道契约里的（shared/aiPrompts.js ↔ electron/ipc/ipc-ai.js） */
export type ExplainSections = { causes: string[]; next: string[]; unsure: string[] };

export type ExplainMeta = {
  model?: string;
  ms?: number;
  /** 脱敏摘要，形如「已脱敏 7 处（密钥 3、主机名 1）」；主进程用 summarizeHits 生成 */
  hits?: string;
  /** 非空 = 这次是降级路径跑的，用户得知道 */
  warnings?: string[];
};

export type ExplainResult = {
  ok: boolean;
  code?: string;
  message?: string;
  sections?: ExplainSections;
  meta?: ExplainMeta;
};

/** 三段的标题与顺序：固定，不许按内容重排（用户按位置找东西的） */
export const SECTION_DEFS: { key: keyof ExplainSections; label: string }[] = [
  { key: 'causes', label: '可能原因' },
  { key: 'next', label: '下一步查什么' },
  { key: 'unsure', label: '我不确定的地方' }
];

/**
 * 按 code 分层的文案：`title` 说「这是哪一类问题」，`hint` 说「先干嘛」。
 * 主进程给的 `message` 原文照显（界面上单独一行），这里不替它改口。
 */
const ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'not-configured': {
    title: '模型没配好，这次没发出去',
    hint: '到设置页的「AI 接入」里把开关打开，地址、模型名填全；要密钥的协议还得填密钥。'
  },
  blocked: {
    title: '这条记录被外发策略拦住了',
    hint: '记录的外发策略是「不外发」时，内容一个字节都不离开本机。确实要给模型看，先把这条记录的策略改掉。'
  },
  'no-record': {
    title: '库里找不到这条记录',
    hint: '可能刚在别处被删了。关掉详情重新打开，或者刷新列表再来一次。'
  },
  timeout: {
    title: '模型在超时时间里没把话说完',
    hint: '多半是模型慢或者网络卡。到设置里把这条能力的超时时间调大（比如 30 秒）；等不及就换个更快的模型。'
  },
  network: {
    title: '请求没发到服务端',
    hint: '查两件事：服务地址填的对不对、这台机器能不能访问那个地址（公司网络、代理、本机 Ollama 有没有起来）。'
  },
  'bad-response': {
    title: '模型这次没给出能用的回复',
    hint: '上面那行原文写了它回了什么（不是 JSON、空响应、或服务端报错）。再点一次；每次都这样，先看原文，再换个模型试试。'
  },
  'parse-failed': {
    title: '模型回的话没按约定格式来',
    hint: '再点一次一般就好；每次都这样说明这个模型没照着这套提示词输出，换个模型试试。'
  }
};

/** HTTP 错误按状态码再细分一句：4xx / 5xx 一律一句话带过等于没说 */
function httpHint(status: number): string {
  if (status === 401 || status === 403) return '密钥不对、或者这个密钥没有调这个模型的权限。';
  if (status === 404) return '地址或模型名写错了（有的服务要带 /v1，有的不要）。';
  if (status === 429) return '被限流了，等一会儿再点。';
  if (status >= 500) return '对方服务自己的问题，跟你这条记录无关，隔一阵再试。';
  return '看上面那行原文，状态码能说明是哪一步挂的。';
}

/** ok:false 时按 code 给出「哪一类 + 先干嘛」；认不出的 code 也不许只显示「出错了」 */
export function errorTextOf(code: string): { title: string; hint: string } {
  const m = /^http-(\d{3})$/.exec(String(code || ''));
  if (m) {
    return { title: '服务端回了 HTTP ' + m[1], hint: httpHint(Number(m[1])) };
  }
  const hit = ERROR_TEXT[String(code || '')];
  if (hit) return hit;
  return {
    title: '没拿到能用的结果',
    hint: '这次是意外情况。再点一次；一直都这样就把上面那行原文记下来。'
  };
}

/**
 * 通道回来的三段：只认数组里的非空字符串，别的一律当没有。
 * 三段的标题**始终**返回三条（渲染时按 items 是否为空决定画不画那一节），
 * 这样「全空」这件事可以被上层判出来说一句人话，而不是留一片空白。
 */
export function readSections(raw: any): { label: string; items: string[] }[] {
  const src = raw && typeof raw === 'object' ? raw : {};
  return SECTION_DEFS.map((d) => {
    const list = Array.isArray(src[d.key]) ? src[d.key] : [];
    const items = list.map((s: any) => String(s === null || s === undefined ? '' : s).trim()).filter(Boolean);
    return { label: d.label, items };
  });
}

/** 只留真有内容的三段（没有内容的段不渲染） */
export function filledSections(raw: any): { label: string; items: string[] }[] {
  return readSections(raw).filter((s) => s.items.length > 0);
}

export type CopyInput = {
  recordTitle: string;
  recordId: string;
  /** 发起时间（毫秒戳） */
  at: number;
  meta?: ExplainMeta;
  sections: { label: string; items: string[] }[];
  /** 额外说明（比如「原文兜底，没整理过」），有就单独占一行 */
  extraNote?: string;
};

/**
 * 复制出去的文本：贴进缺陷单要能自证来源 —— 标题行 + 记录编号 + 模型 / 时间，
 * 再按三段分节、编号。空段整节不出现（和界面上看到的一致）。
 */
export function buildExplainText(input: CopyInput): string {
  const meta = input.meta || {};
  const lines: string[] = [];
  lines.push('失败原因解释（模型生成，仅供参考，以人判断为准）');
  lines.push('记录：' + (input.recordTitle || '(未命名)') + '（' + input.recordId + '）');
  const ms = typeof meta.ms === 'number' && meta.ms > 0 ? ' · 耗时 ' + (meta.ms / 1000).toFixed(1) + ' 秒' : '';
  lines.push('模型：' + (meta.model || '没回') + ' · 发起于 ' + fmtTime(input.at, true) + ms);
  if (String(meta.hits || '').trim()) lines.push('外发前已脱敏：' + String(meta.hits).trim());
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);
  if (warnings.length) lines.push('降级提示：' + warnings.join('；'));
  if (String(input.extraNote || '').trim()) lines.push(String(input.extraNote).trim());

  input.sections.forEach((s) => {
    if (!s.items.length) return;
    lines.push('');
    lines.push('【' + s.label + '】');
    s.items.forEach((it, i) => lines.push(i + 1 + '. ' + it));
  });
  return lines.join('\n');
}

/**
 * 通道回来的东西整形一次：缺字段不炸，一律变成界面上看得懂的一句话。
 *
 * **失败分支也要把 sections / meta 带出来**（契约订正）：`parse-failed` 时主进程
 * 会把原始回复兜进 `sections.unsure` 一起回，ok 仍然是 false。
 * 这里要是把它丢掉，界面就只剩「解析失败」四个字，用户手上一点线索都没有。
 */
export function normalizeExplain(r: any): ExplainResult {
  if (!r || typeof r !== 'object') {
    return { ok: false, code: 'bad-response', message: '通道没回任何东西' };
  }
  if (r.ok === true) {
    return { ok: true, code: 'ok', sections: r.sections || {}, meta: r.meta || {} };
  }
  return {
    ok: false,
    code: r.code || 'bad-response',
    message: r.message ? String(r.message) : '',
    sections: r.sections || {},
    meta: r.meta || {}
  };
}
