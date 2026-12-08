let holder: any = null;

export function bindMessage(messageApi: any) {
  holder = messageApi;
}

/**
 * toast 停留时长（秒）按字数伸缩。
 *
 * 原来是写死的 1.8 秒：短提示刚好，长提示（比如交接时那句「已带入……，选好接口就能
 * 重新生成」）根本读不完就消失了。用户实际反馈的就是这个 —— 提示说了，但看不见。
 *
 * 规则：14 字以内还是 1.8 秒（短提示不该变慢），之后每多 26 字加 1 秒，最长 6 秒。
 * 为什么不到更长：真正需要反复看的内容不该放在 toast 里（那是 Alert 的活），
 * 这里只保证「一眼扫得完」。
 */
export function toastDuration(content: string): number {
  const len = String(content == null ? '' : content).length;
  if (len <= 14) return 1.8;
  return Math.min(6, 1.8 + (len - 14) / 26);
}

export function toast(content: string, type: 'success' | 'error' | 'info' | 'warning' = 'success') {
  if (holder) holder.open({ type, content, duration: toastDuration(content) });
}
