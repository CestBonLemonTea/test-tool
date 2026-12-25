/**
 * 复制成功的提示文案：以主进程回执的实际到期秒数为准。
 *
 * 不能在这里再读一遍设置自己算 —— 「复制这一下」和「以后改设置」可能不是同一个值。
 * 回执说关了（0 秒），就明确告诉用户不会自动清；旧主进程没有回执时不编造秒数。
 */
export type CopyReceipt = { ok?: boolean; clearAfterSeconds?: number } | boolean | null | undefined;

export function clipboardHint(label: string, receipt?: CopyReceipt): string {
  const base = String(label || '已复制');
  if (!receipt || typeof receipt !== 'object') return base;
  const raw = Number(receipt.clearAfterSeconds);
  if (!Number.isFinite(raw) || raw < 0) return base;
  if (raw <= 0) return base + '（未开启自动清空，剪贴板会保留这份内容）';
  const secs = Math.round(raw * 1000) / 1000;
  return base + '，' + secs + ' 秒后自动清空剪贴板';
}
