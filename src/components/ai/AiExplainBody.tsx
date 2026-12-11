import React from 'react';
import AiSourceMark from './AiSourceMark';
import { errorTextOf, filledSections, type ExplainResult } from './explainText';

/**
 * 失败原因解释的**结果区**（纯展示：不调通道、不持有状态）。
 *
 * 为什么和面板拆开：面板那半边负责「配没配 / 发请求 / 防连点」，这半边只负责
 * 「拿到结果以后画什么」。拆开以后这半边能脱离 Electron 单独渲染成 HTML 做断言
 * （空段不画、三段标题、来源标记、脱敏行都在不在），不用起窗口。
 *
 * 三条界面纪律：
 *   - 没有内容的段**整节不渲染**；三段全空要说「模型没给出可用的内容」，不许留白；
 *   - 失败态先说是哪一类问题（按 code 分层），再把主进程给的 message 原文照显；
 *   - 三段标题固定为「可能原因 / 下一步查什么 / 我不确定的地方」，不写成「结论」「判定」。
 *
 * 渲染的**总开关是三段有没有内容，不是 `ok`**（契约订正）：
 *   `code === 'parse-failed'` 时 `ok` 是 false，但主进程会把原始回复兜进
 *   `sections.unsure`（首行是固定标记）。这种情况要把原文显示出来 —— 不然用户
 *   只看到「解析失败」，手上什么线索都没有。其它错误码的 sections 保证是三个空数组，
 *   那些只显示 code 文案 + message。
 */
export default function AiExplainBody({
  result,
  recordId,
  kindLabel,
  at,
  open
}: {
  result: ExplainResult;
  recordId: string;
  kindLabel?: string;
  /** 发起时间（毫秒戳）：来源标记显示的是「什么时候问的」 */
  at: number;
  /** 结果区展开 / 收起 */
  open: boolean;
}) {
  /** 真·失败（没有任何内容可显示）：只给分层文案 + 原文 message */
  const sections = filledSections(result.sections);
  const hasContent = sections.length > 0;

  if (!result.ok && !hasContent) {
    const errText = errorTextOf(String(result.code || ''));
    return (
      <div className="ai-explain-error">
        <div className="ai-explain-error-title">{errText.title}</div>
        {result.message ? <div className="ai-explain-error-msg">{result.message}</div> : null}
        <div className="ai-explain-error-hint">{errText.hint}</div>
      </div>
    );
  }

  /* 收起时整块不渲染，不留一个空壳（头部那行按钮还在，点「展开」就回来） */
  if (!open) return null;

  const meta = result.meta || {};
  const hits = String(meta.hits || '').trim();
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);
  /**
   * 「模型没按三段格式回」：这条提示必须显眼（黄底一条），
   * 否则下面那段原文会被当成整理过的结论读 —— 正是规划里最怕的那件事。
   */
  const rawNote = result.code === 'parse-failed' && hasContent;
  const errText = errorTextOf(String(result.code || ''));

  return (
    <div className="ai-explain-body">
      <AiSourceMark
        source="失败原因解释"
        model={String(meta.model || '')}
        at={at}
        refLabel={kindLabel || '记录'}
        refId={recordId}
        ms={meta.ms}
      />

      {rawNote ? (
        <div className="ai-explain-raw-note">
          <b>模型没按三段格式回。</b>下面是它的原文，没有整理过，别当结论读 —— 先自己看一眼再决定信不信。
          {errText.hint ? <span className="ai-explain-raw-hint">{errText.hint}</span> : null}
        </div>
      ) : null}

      {sections.length ? (
        sections.map((s) => (
          <div className="ai-section" key={s.label}>
            <div className="ai-section-title">{s.label}</div>
            <ul className="ai-section-list">
              {s.items.map((it, i) => (
                <li className="ai-section-item" key={i}>
                  <span className="ai-section-num">{i + 1}</span>
                  <span className="ai-section-text">{it}</span>
                </li>
              ))}
            </ul>
          </div>
        ))
      ) : (
        /* 三段全空：明确说没给出内容，而不是留一片空白让人以为坏了 */
        <div className="ai-explain-empty">
          模型没给出可用的内容（三段都是空的）。这条先按自己的判断来，或者多补点信息再问一次。
        </div>
      )}

      {/* ok:false 但仍显示了内容（parse-failed）：主进程那句 message 原文照显在下面 */}
      {!result.ok && result.message ? <div className="ai-explain-error-msg">{result.message}</div> : null}

      {hits ? <div className="ai-explain-note">外发前已脱敏：{hits}</div> : null}
      {warnings.length ? (
        <div className="ai-explain-warn">
          这次是降级路径跑的：
          {warnings.map((w, i) => (
            <div className="ai-explain-warn-item" key={i}>
              {w}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
