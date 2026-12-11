/**
 * 断言建议（`docs/AI接入规划.md` §4 阶段 3）的纯逻辑：kind 中文名、候选的主体文字、
 * 置信度分档、错误分层文案、候选 → 积木步骤、加入积木的回执文本。
 *
 * 为什么单独一个文件（同 `explainText.ts` 的理由）：
 *   这些都是「能算对错」的部分，跟 React 无关，esbuild 转一下就能在 Node 里断言，
 *   不必起 Electron 窗口。候选行长什么样、哪个 kind 能进积木、0 勾选时走不走提交，
 *   这些都能在这里钉死。
 *
 * 两条不能破的规矩：
 *   1. **kind → 积木动作只有一个事实源**：`assertionToBrick`（shared/aiPrompts.js）。
 *      这个文件只是「调它 + 把结果包成积木步骤」，绝不自己再写一张
 *      `status → assert-status` 的表 —— 两份映射迟早出现「勾了却没东西落进流程」。
 *   2. **英文 kind 不露给用户**：界面上只出现中文名（状态码 / 字段值 / 包含文本 /
 *      响应头 / 响应耗时），`body-contains` 这种字符串留在代码里。
 */

/* 错误分层复用失败原因解释那一套口径（配置问题 / 超时 / 网络 / http-NNN 都同一句话），
   断言特有的码（no-response / parse-failed / bad-response）在下面单独补 —— 不复制粘贴。 */
import { errorTextOf as explainErrorText } from './explainText';
/* 唯一的映射入口：候选 → 积木参数 */
import { assertionToBrick } from '../../../shared/assertionBricks';
/* 只借类型，不借实现（esbuild 会把 import type 整行抹掉，不增加产物体积） */
import type { ApiBricksStep } from '../api-bricks/apiBrickHelpers';

/** 通道回来的候选（字段名是契约里的，五个，一个不多） */
export type AssertionCandidate = {
  kind: string;
  path: string;
  expect: string;
  reason: string;
  confidence: string;
};

export type AssertionMeta = {
  model?: string;
  ms?: number;
  /** 脱敏摘要（主进程 summarizeHits 生成），形如「已脱敏 7 处（密钥 3）」 */
  hits?: string;
  /** 非空 = 这次走的是降级路径 */
  warnings?: string[];
};

export type AssertionResult = {
  ok: boolean;
  code: string;
  message: string;
  /** `ok === false` 时这里**一定是空数组**：模型回的半成品不许当候选读 */
  candidates: AssertionCandidate[];
  /** 因为 `ok === false` 被丢掉的条数（用来跟用户说清「它回了，但不算」） */
  dropped: number;
  meta: AssertionMeta;
};

const text = (v: any): string => String(v === undefined || v === null ? '' : v).trim();

/* ============================================================
 * 一、kind 的中文名
 * ============================================================ */

/**
 * 五个 kind 的中文名（**只有这五个**，与 shared/aiPrompts.js 的 ASSERTION_KINDS 一一对应）。
 * 界面上永远拿这张表说话，不把英文 kind 直接丢给用户。
 */
export const ASSERTION_KIND_LABELS: Record<string, string> = {
  status: '状态码',
  json: '字段值',
  'body-contains': '包含文本',
  header: '响应头',
  time: '响应耗时'
};

/** 认不出的 kind 用这个：既不炸，也不假装认识（那时它也进不了积木） */
export const UNKNOWN_KIND_LABEL = '未知类别';

/** kind → 中文名；空 / 不认识的一律「未知类别」 */
export function kindLabelOf(kind: any): string {
  return ASSERTION_KIND_LABELS[text(kind).toLowerCase()] || UNKNOWN_KIND_LABEL;
}

/* ============================================================
 * 二、候选的主体文字（path 或 expect）
 * ============================================================ */

/** 主体的一段：`mono` 为真的用等宽字体（字段路径、期望值这种要能逐字对照的） */
export type SubjectPart = { text: string; mono: boolean };

/**
 * 按 kind 组装「这一条在断言什么」的主体文字。
 *
 * 只把「要照着核对的字面值」标成 mono：
 *   - status        `HTTP 200`
 *   - json          `$.code` 应等于 `0`
 *   - body-contains 响应体包含 `「success」`
 *   - header        `Content-Type` 应为 `application/json`
 *   - time          响应耗时 ≤ `2000 ms`
 * 认不出的 kind 原样露出 path / expect（不吞信息，但也标不出哪部分是值）。
 */
export function subjectParts(candidate: any): SubjectPart[] {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const kind = text(c.kind).toLowerCase();
  const path = text(c.path);
  const expect = text(c.expect);

  if (kind === 'status') return [{ text: 'HTTP ' + (expect || '?'), mono: true }];
  if (kind === 'json') {
    return [
      { text: path || '?', mono: true },
      { text: ' 应等于 ', mono: false },
      { text: expect || '?', mono: true }
    ];
  }
  if (kind === 'body-contains') {
    return [
      { text: '响应体包含 ', mono: false },
      { text: '「' + (expect || '?') + '」', mono: true }
    ];
  }
  if (kind === 'header') {
    return [
      { text: path || '?', mono: true },
      { text: ' 应为 ', mono: false },
      { text: expect || '?', mono: true }
    ];
  }
  if (kind === 'time') return [{ text: '响应耗时 ≤ ' + (expect || '?') + ' ms', mono: true }];

  /* 未知 kind：把有的东西照原样摆出来，别为了让界面整齐而丢信息 */
  return [{ text: path || expect || '(没给内容)', mono: true }];
}

/** 主体文字的纯文本（复制 / 测试用） */
export function subjectText(candidate: any): string {
  return subjectParts(candidate)
    .map((p) => p.text)
    .join('');
}

/* ============================================================
 * 三、置信度三档
 * ============================================================ */

export type ConfidenceView = {
  level: 'high' | 'mid' | 'low';
  /** 中文名：高 / 中 / 低 */
  label: string;
  /** 不看颜色也能分的字形（实心点个数）：●●● / ●●○ / ●○○ —— 三档不许只剩颜色差异 */
  mark: string;
  /** 一句话解释这一档是什么意思 */
  hint: string;
};

const CONFIDENCE_VIEWS: Record<string, ConfidenceView> = {
  high: { level: 'high', label: '高', mark: '●●●', hint: '值像是契约的一部分，固定住收益最大' },
  mid: { level: 'mid', label: '中', mark: '●●○', hint: '大概率该固定，但值可能随环境变' },
  low: { level: 'low', label: '低', mark: '●○○', hint: '只值得看一眼，别当硬要求' }
};

/**
 * confidence → 三档视图。
 * 缺省 / 认不出 → **中**，与 shared/aiPrompts.js 的 normConfidence 同一口径：
 * 不许把「没给」伪装成「高」（那会让人高估机器的判断）。
 */
export function confidenceOf(candidate: any): ConfidenceView {
  const raw = text(candidate && candidate.confidence).toLowerCase();
  return CONFIDENCE_VIEWS[raw] || CONFIDENCE_VIEWS.mid;
}

/* ============================================================
 * 四、通道回来的东西整形
 * ============================================================ */

/**
 * 把通道回包整成界面能直接画的结构。
 *
 * 关键一条（跟 `normalizeExplain` 同精神）：**`ok !== true` 时一条候选都不留**。
 * `parse-failed` 时主进程可能带回来半截 JSON，那些东西拿来当候选读会让人
 * 把模型的半成品当成「可以勾的断言」—— 这条线必须在纯逻辑里划死，而不是靠界面自觉。
 */
export function normalizeAssertions(raw: any): AssertionResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'bad-response', message: '通道没回任何东西', candidates: [], dropped: 0, meta: {} };
  }

  const list = Array.isArray(raw.candidates) ? raw.candidates : [];
  const cleaned: AssertionCandidate[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const kind = text(item.kind);
    /* kind 都没给：连「这是什么断言」都说不出来，当没有（reason/expect 齐全也没用） */
    if (!kind) continue;
    cleaned.push({
      kind,
      path: text(item.path),
      expect: text(item.expect),
      reason: text(item.reason),
      confidence: text(item.confidence)
    });
  }

  const ok = raw.ok === true;
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  return {
    ok,
    code: raw.code ? String(raw.code) : ok ? 'ok' : 'bad-response',
    message: raw.message ? String(raw.message) : '',
    candidates: ok ? cleaned : [],
    dropped: ok ? 0 : cleaned.length,
    meta
  };
}

/* ============================================================
 * 五、错误分层
 * ============================================================ */

/**
 * 断言建议特有的三种码。其余（not-configured / blocked / no-record / timeout /
 * network / http-NNN / bad-response …）直接复用 `explainText.errorTextOf`——
 * 那套文案讲的是「这次为什么没成」，和功能是解释还是断言无关，口径必须一致。
 *
 * 想彻底收成一份表，本该给 `errorTextOf` 加一个「场景」参数；本轮写入范围只有
 * 这几个文件，所以先在此处覆盖差异项，**不复制**通用的那七条。
 */
const ASSERT_ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'no-response': {
    title: '这条记录没有响应体，没法从它提断言',
    hint: '先在记录里补一条响应示例（有响应 Schema 也行），保存后再回来生成。'
  },
  'parse-failed': {
    title: '模型回的话解析不出候选断言',
    hint: '这次回复不合格，不当候选读（下面那段只用于排查）。再点一次一般就好；每次都这样说明这个模型跟这套提示词不合。'
  },
  'bad-response': {
    title: '对方回了，但不是候选断言该有的结构',
    hint: '候选得是数组、每条带 kind / path / expect / reason / confidence。换个模型试试；每次都这样就查 AI 通道日志。'
  }
};

/** ok:false 时按 code 给「哪一类问题 + 先干嘛」 */
export function errorTextOfAssert(code: any): { title: string; hint: string } {
  const key = text(code);
  const hit = ASSERT_ERROR_TEXT[key];
  if (hit) return hit;
  /* 成功码不该走到这里；真要走到，也别显示成错误 */
  if (key === 'ok') return { title: '这次是成功的', hint: '' };
  return explainErrorText(key);
}

/* ============================================================
 * 六、候选 → 积木步骤
 * ============================================================ */

/** 积木步骤（结构照抄 apiBrickHelpers 的 ApiBricksStep：key + actionId + params） */
export type AssertionBrickStep = ApiBricksStep;

export type BuildBrickResult = {
  steps: AssertionBrickStep[];
  /** 转不过去的条目（kind 没有对应积木动作等），界面要说出来而不是悄悄少几条 */
  skipped: { index: number; kind: string; error: string }[];
};

/**
 * 候选 → 积木步骤。**每一条都过 `assertionToBrick`**，这里不判断 kind，
 * 也不拼参数名 —— 参数名只有 shared/apiActions.js 说了算。
 *
 * key 只用于界面列表（要唯一）：`<prefix>-<下标>`，prefix 由调用方带上时间/序号，
 * 这样连点两次「加入积木」不会撞出两个一样的 key。
 */
export function buildBrickSteps(
  candidates: AssertionCandidate[],
  opts: { prefix?: string } = {}
): BuildBrickResult {
  const prefix = text(opts.prefix) || 'ai-assert';
  const steps: AssertionBrickStep[] = [];
  const skipped: { index: number; kind: string; error: string }[] = [];

  (Array.isArray(candidates) ? candidates : []).forEach((c, i) => {
    const brick: any = assertionToBrick(c);
    if (!brick || !brick.actionId) {
      skipped.push({
        index: i,
        kind: text(c && c.kind),
        error: text(brick && brick.error) || '这个类别没有对应的积木动作'
      });
      return;
    }
    steps.push({ key: prefix + '-' + i, actionId: String(brick.actionId), params: Object.assign({}, brick.params) });
  });

  return { steps, skipped };
}

/** 断言的积木统一落在「主体步骤」段（前置是登录/造数，后置是清理，都不是断言该待的地方） */
export const BRICK_PHASE_LABEL = '主体步骤段';

/**
 * 这一条能不能进积木 —— 判据同样只认 `assertionToBrick`（它说没有对应动作就是没有）。
 * 界面据此决定勾选框能不能勾，不自己再对一遍 kind 名单。
 */
export function canJoin(candidate: any): boolean {
  const brick: any = assertionToBrick(candidate);
  return !!(brick && brick.actionId);
}

/** 一条都不勾就不许提交：这条判断单独成函数，好被测试直接钉住 */
export function joinGuard(selectedCount: number): { proceed: boolean; hint: string } {
  const n = Number(selectedCount);
  if (!Number.isFinite(n) || n <= 0) return { proceed: false, hint: '先勾选要加的断言' };
  return { proceed: true, hint: '' };
}

/**
 * 加入积木后的回执文本：加了几条、加到哪一段、有没有被替换的旧交接、有没有转不过去的。
 * 回执要说全这三件事 —— 只说「已加入」等于让用户自己去数。
 */
export function joinReceiptText(input: { count: number; skipped?: number; replaced?: number }): string {
  const count = Number(input && input.count) || 0;
  const skipped = Number(input && input.skipped) || 0;
  const replaced = Number(input && input.replaced) || 0;
  let out = '已把 ' + count + ' 条断言放进积木（' + BRICK_PHASE_LABEL + '）';
  if (skipped > 0) out += '，另有 ' + skipped + ' 条类别对不上积木，没放进去';
  if (replaced > 0) out += '，交接槽里原有 ' + replaced + ' 条还没取用，被这次替换了';
  return out;
}

/* ============================================================
 * 七、脱敏摘要 / 降级提示
 * ============================================================ */

/** `meta.hits` → 一行灰字的文本；空就返回空串（界面据此决定画不画） */
export function hitsOf(meta: AssertionMeta | undefined): string {
  return text(meta && meta.hits);
}

/** `meta.warnings` → 去掉空项的数组（非空说明这次是降级路径跑的） */
export function warningsOf(meta: AssertionMeta | undefined): string[] {
  const list = (meta && Array.isArray(meta.warnings) && meta.warnings) || [];
  return list.map((w) => text(w)).filter(Boolean);
}
