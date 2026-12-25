import React, { useMemo, useState } from 'react';
import { Button, Input, Modal, Popconfirm, Select, Spin, Tag } from 'antd';
import CodeBlock from './CodeBlock';
import { toast } from '../msg';
import { diffJsonStructure, parseJsonText } from '../../shared/schemaDiff';

/**
 * ApiSendPanel —— 接口记录「发一次」的结果面板（v1.16.0，批 A）。
 *
 * 位置：详情正文最上方（状态行 → 本次响应 → 结构对比 → 三个动作按钮）。
 * 只有用户点了头部「发一次」并且有结果（或正在发）时才由 RecordDetail 挂载；
 * 切换记录 / 关闭详情时 RecordDetail 会把状态清掉，面板随之卸载 —— 不另开窗口、不弹抽屉。
 *
 * 分工（为什么保存逻辑不在这里）：
 *   · 本组件只负责「看」和「发起意图」：渲染状态行 / 带行号的响应 / 结构对比表 / 记账小 Modal；
 *   · 真正的写库（回填 respExample + 留旧快照 respExamplePrev → onRecordUpdated；记入 runs）
 *     在 RecordDetail 里做 —— 那里拿着 record 的最新数据，也是唯一知道 onRecordUpdated 的地方。
 *   · 这样面板可以纯展示地复用，不会出现「两份保存口径」。
 *
 * 硬约束：
 *   1. 只有点按钮才动作：回填要 Popconfirm 确认；记账要弹 Modal 再点「记入」—— 发送完成绝不自动写任何东西；
 *   2. 带行号：本次响应用 CodeBlock（行号槽 + 高亮）显示 pretty 文本；
 *      结构对比的 line 由 shared/schemaDiff.js 对同一份 JSON.stringify(v, null, 2) 推算，两边行号严格对得上；
 *   3. 不发请求：本文件不调 sendApi，只消费 RecordDetail 传进来的结果。
 */

/** 主进程/预览桩回包的统一形状（渲染层视角，字段都可缺省，normalizeSendResult 会兜） */
export type ApiSendResultView = {
  ok: boolean;
  status?: number;
  statusText?: string;
  durationMs?: number;
  sizeBytes?: number;
  headers?: Record<string, any>;
  contentType?: string;
  bodyText?: string;
  truncated?: boolean;
  url?: string;
  method?: string;
  code?: string;
  message?: string;
  error?: string;
};

/** 执行账本小 Modal 的草稿（kind 固定 api、apiRef 固定当前记录，不让改也不让空） */
export type RunLedgerDraft = {
  name: string;
  result: 'ok' | 'bad' | 'unknown';
  scene: string;
  conditions: string;
  conclusion: string;
};

export type ApiSendPanelProps = {
  /** 本次发送结果（失败也是这个形状：ok:false + code + message） */
  result: ApiSendResultView;
  /** 正在发送：只显示加载行 */
  pending?: boolean;
  /** 当前接口记录 id（记账时作 apiRef） */
  recordId: string;
  /** 当前接口记录标题（记账预填标题用） */
  recordTitle: string;
  /** 记录里已有的响应示例原文（旧），结构对比的基线；空/非 JSON → 没有可比的响应示例 */
  oldExample: string;
  /**
   * 回填为响应示例。RecordDetail 负责：确认后的保存（含旧快照）→ onRecordUpdated?.(saved) → toast。
   * 返回 true 表示保存成功。
   */
  onBackfill: (text: string) => Promise<boolean> | boolean;
  /** 复制文本（走 RecordDetail 内部的 copy 助手 → api.copy） */
  onCopy: (text: string) => void;
  /** 记入执行账本：RecordDetail 负责 api.saveRecord({collection:'runs', ...})，失败会 throw */
  onLogRun: (draft: RunLedgerDraft) => Promise<any>;
};

/* ============================================================
 * 纯函数助手（导出便于单测 / 调用方复核；不依赖 React）
 * ============================================================ */

export const MAX_SEND_HEADERS = 50;
/** 这些头由主进程接管，渲染层解析时直接跳过（大小写不敏感） */
export const SKIP_SEND_HEADERS = ['host', 'content-length'];
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * 把记录里的 headers 多行文本解析成请求头对象。
 *   · 一行一个 `Name: value`（按第一个冒号切，值里可以有冒号）；
 *   · 空行忽略；没有冒号 / 名字不合法的行忽略；
 *   · 跳过 Host / Content-Length（由主进程/底层按真实目标与 body 计算）；
 *   · 最多 50 个（大小写不敏感去重，同名后者覆盖前者；超出部分直接不解析）。
 */
export function parseHeaderLines(text: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof text !== 'string' || !text) return out;
  const keyByLower: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    if (Object.keys(out).length >= MAX_SEND_HEADERS) break;
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!name || !HEADER_NAME_RE.test(name)) continue;
    const lower = name.toLowerCase();
    if (SKIP_SEND_HEADERS.indexOf(lower) >= 0) continue;
    if (keyByLower[lower] && keyByLower[lower] !== name) delete out[keyByLower[lower]];
    out[name] = value;
    keyByLower[lower] = name;
  }
  return out;
}

/**
 * 构造传给主进程 api:send 的参数（渲染层这一侧）。
 *   · method 取 data.method，缺省 GET，统一大写；
 *   · headers 来自 data.headers 多行文本；
 *   · body 只在非 GET / HEAD 时带（空串不带）；
 *   · 没写 Content-Type 且 body 以 { 或 [ 开头 → 自动补 application/json（不覆盖手写的）。
 */
export function buildApiSendPayload(data: any, absoluteUrl: string): {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
} {
  const d = data && typeof data === 'object' ? data : {};
  const method = String(d.method || 'GET').trim().toUpperCase() || 'GET';
  const headers = parseHeaderLines(d.headers);
  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const rawBody = d.body;
    if (typeof rawBody === 'string' && rawBody !== '') body = rawBody;
    else if (rawBody && typeof rawBody === 'object') body = JSON.stringify(rawBody);
  }
  if (body) {
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (!hasContentType && /^\s*[\[{]/.test(body)) headers['Content-Type'] = 'application/json';
  }
  const payload: { method: string; url: string; headers?: Record<string, string>; body?: string } = {
    method,
    url: String(absoluteUrl || '')
  };
  if (Object.keys(headers).length) payload.headers = headers;
  if (body !== undefined) payload.body = body;
  return payload;
}

/**
 * 统一主进程回包 / 预览桩 / 异常兜底的形状。
 * 预览桩（mockApi.sendApi）回的是 `body` 且没有 contentType —— 这里兼容成 bodyText，
 * 并把 content-type 从 headers 里补出来，面板只认一种形状。
 */
export function normalizeSendResult(raw: any): ApiSendResultView {
  const r = raw && typeof raw === 'object' ? raw : {};
  const headers = r.headers && typeof r.headers === 'object' ? r.headers : {};
  const ctRaw = r.contentType || headers['content-type'] || headers['Content-Type'] || '';
  const bodyText = typeof r.bodyText === 'string' ? r.bodyText : typeof r.body === 'string' ? r.body : '';
  const statusNum = Number(r.status);
  const durNum = Number(r.durationMs);
  const sizeNum = Number(r.sizeBytes);
  return {
    ok: r.ok === true,
    status: Number.isFinite(statusNum) && statusNum > 0 ? statusNum : undefined,
    statusText: r.statusText == null ? '' : String(r.statusText),
    durationMs: Number.isFinite(durNum) && durNum >= 0 ? durNum : undefined,
    sizeBytes: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : undefined,
    headers,
    contentType: String(ctRaw || ''),
    bodyText,
    truncated: r.truncated === true,
    url: r.url == null ? '' : String(r.url),
    method: r.method == null ? '' : String(r.method),
    code: r.code == null ? '' : String(r.code),
    message: String(r.message || r.error || '')
  };
}

/** 主进程对二进制响应的 bodyText 约定：`[二进制响应 N 字节，content-type=…]` */
export function isBinaryPlaceholder(text: any): boolean {
  return typeof text === 'string' && /^\[二进制响应 \d+ 字节，content-type=/.test(text);
}

/** 人类可读的大小（状态行用） */
export function formatBytes(n: any): string {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1024) return num + ' B';
  if (num < 1024 * 1024) return (num / 1024).toFixed(1) + ' KB';
  return (num / 1048576).toFixed(2) + ' MB';
}

/** 状态码分档（决定状态行/标签的颜色语义） */
export function statusTone(status?: number): 'ok' | 'redirect' | 'client' | 'server' | 'none' {
  const s = Number(status);
  if (!Number.isFinite(s) || s <= 0) return 'none';
  if (s >= 200 && s < 300) return 'ok';
  if (s >= 300 && s < 400) return 'redirect';
  if (s >= 400 && s < 500) return 'client';
  return 'server';
}

const TONE_COLOR: Record<string, string> = {
  ok: 'success',
  redirect: 'blue',
  client: 'warning',
  server: 'error',
  none: 'default'
};

/** 变化的展示文案：number → string / 已删除（原 number） / 新增 array */
export function formatChange(c: any): string {
  if (!c) return '';
  if (c.kind === 'removed') return '已删除（原 ' + (c.from || '未知') + '）';
  if (c.kind === 'added') return '新增 ' + (c.to || '未知');
  return (c.from || '?') + ' → ' + (c.to || '?');
}

export type SendDiffAnalysis =
  | { state: 'none'; message: string }
  | { state: 'same'; message: string }
  | { state: 'changed'; message?: string; changes: any[]; breaking: number; added: number };

/**
 * 结构对比分析（纯函数）：
 *   本次响应（新）vs 记录里已有的 respExample（旧）。
 *   · 请求失败 / 二进制 → 不对比
 *   · 旧示例为空 / 不是合法 JSON / 不是对象或数组 → 「没有可比的响应示例」
 *   · 新响应不是 JSON（或被截断成不完整 JSON）→ 明确提示无法对比
 *   · 无变化 → 「结构没变」
 */
export function analyzeSendDiff(result: ApiSendResultView | null | undefined, oldExample: any): SendDiffAnalysis {
  if (!result || result.ok !== true) return { state: 'none', message: '请求没有成功，没有可对比的响应' };
  const rawText = typeof result.bodyText === 'string' ? result.bodyText : '';
  if (isBinaryPlaceholder(rawText)) return { state: 'none', message: '本次响应是二进制，无法对比结构' };

  const oldRaw = oldExample == null ? '' : String(oldExample);
  if (!oldRaw.replace(/^\uFEFF/, '').trim()) return { state: 'none', message: '没有可比的响应示例' };
  const oldParsed = parseJsonText(oldRaw);
  if (!oldParsed.ok) return { state: 'none', message: '没有可比的响应示例（记录里的响应示例不是合法 JSON）' };
  const oldVal = oldParsed.value;
  if (oldVal === null || typeof oldVal !== 'object') {
    return { state: 'none', message: '没有可比的响应示例（记录里的响应示例不是对象或数组）' };
  }

  if (!rawText.trim()) return { state: 'none', message: '本次响应体为空，无法对比结构' };
  const newParsed = parseJsonText(rawText);
  if (!newParsed.ok) {
    return {
      state: 'none',
      message: result.truncated
        ? '本次响应体超过 1 MB 已被截断，JSON 不完整，无法对比结构'
        : '本次响应不是合法的 JSON，无法对比结构'
    };
  }

  const diff: any = diffJsonStructure(oldVal, newParsed.value);
  if (!diff || !diff.ok) {
    return { state: 'none', message: (diff && diff.reason) || '无法对比结构' };
  }
  if (!Array.isArray(diff.changes) || !diff.changes.length) return { state: 'same', message: '结构没变' };
  return {
    state: 'changed',
    changes: diff.changes,
    breaking: Number(diff.breaking) || 0,
    added: Number(diff.added) || 0
  };
}

/**
 * 生成「复制对比结果」用的纯文本：带 # 序号、行号、字段路径、变化、判定 —— 粘进缺陷单/聊天窗口就能读。
 * 没有可比结果（none）时不生成（按钮禁用），这里仍兜底返回一行原因。
 */
export function buildDiffCopyText(title: string, analysis: SendDiffAnalysis | null | undefined): string {
  const lines: string[] = [];
  const name = String(title || '').trim();
  lines.push('结构对比：本次响应 vs 响应示例' + (name ? '（' + name + '）' : ''));
  if (!analysis || analysis.state === 'none') {
    lines.push(analysis ? analysis.message : '没有可对比的结果');
    return lines.join('\n');
  }
  if (analysis.state === 'same') {
    lines.push('结构没变（0 处变化）');
    return lines.join('\n');
  }
  lines.push('共 ' + analysis.changes.length + ' 处变化：⚠ 破坏性 ' + analysis.breaking + '，新增 ' + analysis.added);
  analysis.changes.forEach((c: any, i: number) => {
    const lineText = c.line === null || c.line === undefined ? '行：—' : '行：第 ' + c.line + ' 行';
    const judge = c.breaking ? '⚠ 破坏性' : '非破坏';
    lines.push('#' + (i + 1) + '\t' + lineText + '\t字段：' + String(c.path || '') + '\t变化：' + formatChange(c) + '\t判定：' + judge);
  });
  return lines.join('\n');
}

/** 记账预填标题：接口手动验证-<记录标题>-MM-DD（本地日期） */
export function defaultLedgerName(recordTitle: any, now?: Date): string {
  const d = now instanceof Date ? now : new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const t = String(recordTitle == null ? '' : recordTitle).trim() || '接口';
  return '接口手动验证-' + t + '-' + mm + '-' + dd;
}

/** 记账预填结果：2xx 且请求成功 → ok；其余（非 2xx / 超时 / 网络错误）→ bad（可改） */
export function defaultLedgerResult(result: ApiSendResultView | null | undefined): 'ok' | 'bad' {
  const s = Number(result && result.status);
  if (result && result.ok === true && Number.isFinite(s) && s >= 200 && s < 300) return 'ok';
  return 'bad';
}

/** 记账预填场景：发一次 · 状态码 200；没有状态码的失败 → 发一次 · 请求失败（TIMEOUT 等） */
export function defaultLedgerScene(result: ApiSendResultView | null | undefined): string {
  const s = Number(result && result.status);
  if (result && result.ok === true && Number.isFinite(s) && s > 0) return '发一次 · 状态码 ' + s;
  const code = result && result.code ? String(result.code) : 'NETWORK';
  return '发一次 · 请求失败（' + code + '）';
}

/* ============================================================
 * 组件
 * ============================================================ */

export default function ApiSendPanel({
  result,
  pending,
  recordId,
  recordTitle,
  oldExample,
  onBackfill,
  onCopy,
  onLogRun
}: ApiSendPanelProps) {
  const [filling, setFilling] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerSaving, setLedgerSaving] = useState(false);
  const [draft, setDraft] = useState<RunLedgerDraft>({
    name: '',
    result: 'bad',
    scene: '',
    conditions: '',
    conclusion: ''
  });

  const oldRaw = oldExample == null ? '' : String(oldExample);
  const rawText = typeof result.bodyText === 'string' ? result.bodyText : '';
  const failed = !pending && !result.ok;
  const binary = !failed && isBinaryPlaceholder(rawText);

  /** 响应文本的两种可读形态：JSON → pretty；非 JSON 文本 → 原文；其余 → 不可读 */
  const view = useMemo(() => {
    if (pending) return { kind: 'pending' as const, text: '' };
    if (failed) return { kind: 'failed' as const, text: '' };
    if (binary) return { kind: 'binary' as const, text: rawText };
    if (!rawText) return { kind: 'empty' as const, text: '' };
    if (!rawText.trim()) return { kind: 'text' as const, text: rawText };
    const parsed = parseJsonText(rawText);
    if (parsed.ok) {
      // 与 shared/schemaDiff.js 的行号索引同一句序列化：行号必须对得上
      return { kind: 'json' as const, text: JSON.stringify(parsed.value, null, 2) };
    }
    return { kind: 'text' as const, text: rawText };
  }, [pending, failed, binary, rawText]);

  const analysis = useMemo(() => analyzeSendDiff(result, oldRaw), [result, oldRaw]);
  const diffText = useMemo(
    () => (analysis.state === 'changed' || analysis.state === 'same' ? buildDiffCopyText(recordTitle, analysis) : ''),
    [analysis, recordTitle]
  );

  /** 回填内容：JSON → pretty；非 JSON 文本 → 原文；二进制 / 截断 / 空 / 失败 → 不可回填 */
  const fillText = view.kind === 'json' || view.kind === 'text' ? view.text : '';
  const canFill = !pending && !failed && !binary && !result.truncated && !!fillText;
  const alreadySame = canFill && fillText === oldRaw;
  const backfillDisabled = !canFill || alreadySame || filling;
  const backfillTip = pending
    ? '正在发送，等结果回来再回填'
    : failed
      ? '请求没有成功，没有可回填的响应'
      : binary
        ? '二进制响应不能回填为响应示例'
        : result.truncated
          ? '响应体超过 1 MB 已被截断，内容不完整，不能回填为响应示例'
          : !fillText
            ? '响应体为空，没有可回填的内容'
            : alreadySame
              ? '记录里的响应示例已经是这份内容了'
              : '把这次响应写进记录的「响应示例」（会先确认；旧示例原文存进 respExamplePrev）';

  const copyDisabled = !diffText || pending;
  const copyTip = pending
    ? '正在发送，等结果回来再复制'
    : diffText
      ? '复制结构对比结果（带行号、字段路径、变化、判定）'
      : '这次没有可比的结构结果可复制';

  const doBackfill = async () => {
    if (backfillDisabled || !canFill) return;
    setFilling(true);
    try {
      // 保存 / 旧快照 / onRecordUpdated / toast 全在 RecordDetail 的 onBackfill 里
      await onBackfill(fillText);
    } catch (e) {
      /* RecordDetail 已 toast 错误；这里不让异常冒到 React 事件循环里 */
    } finally {
      setFilling(false);
    }
  };

  const openLedger = () => {
    setDraft({
      name: defaultLedgerName(recordTitle, new Date()),
      result: defaultLedgerResult(result),
      scene: defaultLedgerScene(result),
      conditions: '',
      conclusion: ''
    });
    setLedgerOpen(true);
  };

  const submitLedger = async () => {
    if (ledgerSaving) return;
    const name = String(draft.name || '').trim();
    if (!name) {
      toast('给这条执行记录起个标题', 'warning');
      return;
    }
    if (!recordId) {
      toast('当前没有接口记录可关联，记不了账', 'warning');
      return;
    }
    setLedgerSaving(true);
    try {
      await onLogRun({
        name,
        result: draft.result,
        scene: String(draft.scene || '').trim(),
        conditions: String(draft.conditions || '').trim(),
        conclusion: String(draft.conclusion || '').trim()
      });
      toast('已记入执行账本');
      setLedgerOpen(false);
    } catch (e: any) {
      toast('记入执行账本失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setLedgerSaving(false);
    }
  };

  const tone = statusTone(result.status);

  return (
    <div className="api-send-panel" role="region" aria-label="发一次结果">
      {pending ? (
        <div className="api-send-pending" role="status">
          <Spin size="small" />
          <span>正在发送请求…</span>
        </div>
      ) : failed ? (
        <div className="api-send-status is-failed" role="alert">
          <Tag color="error" className="api-send-code">
            {result.code || 'NETWORK'}
          </Tag>
          <span className="api-send-fail-msg">{result.message || '请求失败'}</span>
        </div>
      ) : (
        <div className={'api-send-status is-' + tone}>
          <Tag color={TONE_COLOR[tone] || 'default'} className="api-send-code">
            {result.status} {result.statusText || ''}
          </Tag>
          <span className="api-send-metric">
            耗时 <b>{result.durationMs === undefined ? '—' : result.durationMs + ' ms'}</b>
          </span>
          <span className="api-send-metric">
            大小 <b>{formatBytes(result.sizeBytes)}</b>
          </span>
          {result.truncated ? (
            <Tag color="orange" bordered={false} className="api-send-trunc">
              响应体超过 1 MB，已截断
            </Tag>
          ) : null}
        </div>
      )}

      {!pending && (result.method || result.url) ? (
        <div className="api-send-req mono" title={String(result.method || '') + ' ' + String(result.url || '')}>
          {result.method} {result.url}
        </div>
      ) : null}

      {!pending && !failed ? (
        <>
          <div className="api-send-section">
            <div className="api-send-section-title">本次响应</div>
            {view.kind === 'json' ? (
              <CodeBlock code={view.text} lang="json" copyable={false} maxHeight="none" collapseAt={80} />
            ) : view.kind === 'text' ? (
              <CodeBlock code={view.text} lang="plain" copyable={false} maxHeight="none" collapseAt={80} />
            ) : view.kind === 'binary' ? (
              <div className="api-send-binary">{view.text}<span className="api-send-binary-note">（二进制内容不按文本展示）</span></div>
            ) : (
              <div className="api-send-note muted">响应体为空（状态码 {result.status}）</div>
            )}
          </div>

          <div className="api-send-section">
            <div className="api-send-section-title">
              结构对比
              <span className="api-send-section-sub muted">本次响应 vs 记录里的响应示例</span>
            </div>
            {analysis.state === 'none' ? (
              <div className="api-send-note muted">{analysis.message}</div>
            ) : analysis.state === 'same' ? (
              <div className="api-send-same">结构没变</div>
            ) : (
              <>
                <div className="api-send-diff-sum">
                  <Tag color="error" bordered={false} className="api-send-chip">
                    ⚠ 破坏性 {analysis.breaking}
                  </Tag>
                  <Tag color="blue" bordered={false} className="api-send-chip">
                    新增 {analysis.added}
                  </Tag>
                  <span className="api-send-diff-total muted">共 {analysis.changes.length} 处变化</span>
                </div>
                <div className="api-send-diff-wrap">
                  <table className="jmx-table api-send-diff">
                    <thead>
                      <tr>
                        <th className="api-send-diff-no">#</th>
                        <th className="api-send-diff-line">行</th>
                        <th>字段路径</th>
                        <th>变化</th>
                        <th>判定</th>
                      </tr>
                    </thead>
                    <tbody>
                      {analysis.changes.map((c: any, i: number) => (
                        <tr key={i} className={c.breaking ? 'is-breaking' : 'is-added'}>
                          <td className="api-send-diff-no">{i + 1}</td>
                          <td className="api-send-diff-line">
                            {c.line === null || c.line === undefined ? '—' : '第 ' + c.line + ' 行'}
                          </td>
                          <td className="mono api-send-diff-path">{c.path}</td>
                          <td className="mono api-send-diff-change">{formatChange(c)}</td>
                          <td className="api-send-diff-judge">
                            {c.breaking ? (
                              <span className="api-send-judge is-breaking">⚠ 破坏性</span>
                            ) : (
                              <span className="api-send-judge is-safe">非破坏</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      ) : null}

      {!pending ? (
        <div className="api-send-actions">
          <span className="api-send-tip-wrap" title={backfillTip}>
            <Popconfirm
              title="用这次响应覆盖「响应示例」？"
              description="只有点确认才会写入记录；旧示例不会丢，原文会存进 respExamplePrev。"
              okText="确认回填"
              cancelText="取消"
              disabled={backfillDisabled}
              onConfirm={doBackfill}
            >
              <Button size="small" type="primary" loading={filling} disabled={backfillDisabled}>
                回填为响应示例
              </Button>
            </Popconfirm>
          </span>
          <span className="api-send-tip-wrap" title={copyTip}>
            <Button
              size="small"
              disabled={copyDisabled}
              onClick={() => {
                if (!diffText) return;
                onCopy(diffText);
              }}
            >
              复制对比结果
            </Button>
          </span>
          <span className="api-send-actions-gap" />
          <span className="api-send-tip-wrap" title="把这次「发一次」的结果记进执行账本（弹窗确认才写入，不会自动记账）">
            <Button size="small" onClick={openLedger}>
              记入执行账本
            </Button>
          </span>
        </div>
      ) : null}

      <Modal
        open={ledgerOpen}
        title="记入执行账本"
        okText="记入"
        cancelText="取消"
        confirmLoading={ledgerSaving}
        onOk={submitLedger}
        onCancel={() => {
          if (!ledgerSaving) setLedgerOpen(false);
        }}
        width={480}
        destroyOnClose
        className="api-send-ledger-modal"
      >
        <div className="api-send-ledger">
          <div className="api-send-ledger-fixed">
            <span>
              类型：<Tag color="blue" bordered={false}>接口测试（api）</Tag>
            </span>
            <span className="api-send-ledger-ref">
              关联接口：<span className="mono">{recordId}</span>
              {recordTitle ? ' · ' + recordTitle : ''}
            </span>
          </div>
          <div className="api-send-field">
            <label htmlFor="api-send-run-name">标题</label>
            <Input
              id="api-send-run-name"
              value={draft.name}
              maxLength={120}
              placeholder="这条执行记录的标题"
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            />
          </div>
          <div className="api-send-field">
            <label htmlFor="api-send-run-result">结果</label>
            <Select
              id="api-send-run-result"
              value={draft.result}
              style={{ width: '100%' }}
              onChange={(v) => setDraft((d) => ({ ...d, result: v as RunLedgerDraft['result'] }))}
              options={[
                { value: 'ok', label: '正常（ok）' },
                { value: 'bad', label: '异常（bad）' },
                { value: 'unknown', label: '未判定（unknown）' }
              ]}
            />
          </div>
          <div className="api-send-field">
            <label htmlFor="api-send-run-scene">场景 / 脚本</label>
            <Input
              id="api-send-run-scene"
              value={draft.scene}
              maxLength={200}
              onChange={(e) => setDraft((d) => ({ ...d, scene: e.target.value }))}
            />
          </div>
          <div className="api-send-field">
            <label htmlFor="api-send-run-conditions">条件 / 遗留问题（可空）</label>
            <Input.TextArea
              id="api-send-run-conditions"
              rows={2}
              value={draft.conditions}
              placeholder="可空，例如：需要先登录 / 依赖测试账号"
              onChange={(e) => setDraft((d) => ({ ...d, conditions: e.target.value }))}
            />
          </div>
          <div className="api-send-field">
            <label htmlFor="api-send-run-conclusion">结论 / 备注（可空）</label>
            <Input.TextArea
              id="api-send-run-conclusion"
              rows={2}
              value={draft.conclusion}
              placeholder="可空，例如：手工确认返回正常，待补自动化断言"
              onChange={(e) => setDraft((d) => ({ ...d, conclusion: e.target.value }))}
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}
