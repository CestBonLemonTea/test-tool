/**
 * AI 面板不可用时的提示条（v0.100.3）。
 *
 * 为什么需要它：原来四个面板都是 `if (avail !== 'yes') return null` ——
 * 配置不全就**整块消失**，一个字都不说。结果是「我明明配好了，按钮呢？」
 * 和「这功能不存在」在界面上完全无法区分。
 *
 * 现在改成留一行小字，说清「为什么现在不能点」：
 *   · 未启用 → 提示去设置打开
 *   · 缺项   → 直接说缺哪个（服务地址 / 模型名 / API Key）
 *   · 读配置失败 → 说读不到，让人知道是故障不是没配
 */
import React from 'react';
import { Alert } from 'antd';

export type AiUnavailableReason =
  | { kind: 'off' }
  | { kind: 'missing'; text: string }
  | { kind: 'error'; text: string };

/**
 * @param {{ reason: AiUnavailableReason, what: string }} props
 *   what —— 这个面板本来是干什么的（如「让模型解释一下」），让人知道错过了什么
 */
export default function AiUnavailableHint({ reason, what }: { reason: AiUnavailableReason; what: string }) {
  if (reason.kind === 'off') {
    return (
      <div className="ai-unavail">
        <span className="ai-unavail-tag">AI 未启用</span>
        <span className="ai-unavail-text">
          「{what}」需要先在 <b>设置 → AI 接入</b> 打开开关并填好服务地址和模型名。
          开关关着时平台一行网络请求都不发。
        </span>
      </div>
    );
  }
  if (reason.kind === 'missing') {
    return (
      <div className="ai-unavail">
        <span className="ai-unavail-tag ai-unavail-tag-warn">AI 差一步</span>
        <span className="ai-unavail-text">{reason.text}（填好后这里会出现「{what}」）</span>
      </div>
    );
  }
  return (
    <Alert
      type="warning"
      showIcon
      style={{ margin: '8px 0', fontSize: 12 }}
      message="读不到 AI 配置"
      description={reason.text + '（这通常是主进程故障，不是你没配）'}
    />
  );
}
