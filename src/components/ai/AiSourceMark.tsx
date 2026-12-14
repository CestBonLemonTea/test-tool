import React from 'react';
import { fmtTime } from '../../utils';

/**
 * 「这是模型说的」来源标记（`docs/AI功能说明.md` §5.4 来源标记）。
 *
 * 为什么单独做成组件、而不是在解释块里写一行灰字：
 *   规划要求每个 AI 功能都带同一套来源标记 —— 哪条记录、什么时候、什么模型。
 *   散着写就是「一处一个样」，三个月后没人分得清哪句是机器说的。
 *   以后断言建议（阶段 3）、定位建议（阶段 4）、报告解读（阶段 5）都从这里拿。
 *
 * 三条硬口径（改之前先读）：
 *   1. 必须能对回**具体那条记录**：`refId` 是库里那一行的主键，不是列表里的行号；
 *   2. 时间是**发起时间**（点按钮那一刻），不是回来的时间 —— 用户拿它对照「我什么时候问的」；
 *   3. 一定要有一句「以人判断为准」的定性提示：这是建议，不是判定。
 */
export type AiSourceMarkProps = {
  /** 谁给的：目前只有「模型解释」 */
  source: string;
  /** 模型名；空串时说「模型名没回」，不硬编一个假的 */
  model: string;
  /** 发起时间（毫秒戳） */
  at: number;
  /** 这条记录叫什么（列表里认得出的那个名字） */
  refLabel: string;
  /** 这条记录的编号（主键），贴进缺陷单时要能对回库里那一条 */
  refId: string;
  /** 这一趟花了多久（毫秒），可空 */
  ms?: number;
  /** 换一句定性提示（默认「只当线索用：以人判断为准」） */
  note?: string;
};

export default function AiSourceMark({ source, model, at, refLabel, refId, ms, note }: AiSourceMarkProps) {
  const took = typeof ms === 'number' && ms > 0 ? '耗时 ' + (ms / 1000).toFixed(1) + ' 秒' : '';
  /*
   * v1.3.5：拆成两行。
   *
   * 原来 5 段全塞一行（来源 · 模型 · 时间 · 耗时 · 记录 id），侧栏宽度下必然折行，
   * 而且「模型生成」标签会被 flex 挤成竖排。现在：
   *   第一行 —— 标签 + 来源 + 模型（这是"谁说的"，一眼要看到）
   *   第二行 —— 时间 · 耗时 · 记录（这是"什么时候、对谁说的"，次要信息）
   */
  const head = [source, model || '模型名没回'].filter(Boolean).join(' · ');
  const sub = [fmtTime(at, true), took, refId ? refLabel + ' ' + refId : ''].filter(Boolean).join(' · ');

  return (
    <div className="ai-source" role="note" aria-label="来源：模型生成">
      <span className="ai-source-tag">模型生成</span>
      <div className="ai-source-text">
        <div className="ai-source-line1" title={head}>
          {head}
        </div>
        {sub ? (
          <div className="ai-source-line2" title={sub}>
            {sub}
          </div>
        ) : null}
      </div>
      {note ? <span className="ai-source-note">{note}</span> : null}
    </div>
  );
}
