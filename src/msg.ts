import { DEFAULT_DURATION_MS, getTipPrefs, showTip } from './tip';

/**
 * 全局轻提示（v0.90.0 起走右下角的 TipBar，不再是 antd message）。
 *
 * 为什么改：全仓 393 处调 `toast()`，但 antd message 是**顶部居中**、右下角 TipBar 是另一套，
 * 同一个动作能同时弹两条、位置还不一样（用户原话「把全局的 toast 都做到右下角」）。
 * 现在 `showTip()` 是唯一出口：颜色、位置、倒计时全归 TipBar 管，调用点一处没动。
 *
 * 为什么保留 `toast(content, type)` 这个壳：393 个调用点不该为一次观感统一改一遍。
 */

export type ToastType = 'success' | 'error' | 'info' | 'warning';

/**
 * 停留时长下限（毫秒）。
 *
 * 「已保存 / 已复制」这种两三个字的提示，按字数算出来只有 1.8 秒；
 * 但用户的「停留时长」设置也可能是 3 秒起步 —— 下限压在这里是为了防止
 * 将来有人把 toastDuration 调得比 1.2 秒还短（那样连看清都来不及）。
 */
export const TOAST_MIN_MS = 1200;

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

/**
 * toast 最终停留多久（毫秒）。
 *
 * 两步：① 按字数算出来的秒数（toastDuration）；② 拿用户的「停留时长」当**上限**夹一下。
 *
 * 为什么设置是上限而不是固定值：393 处调用多是「已保存 / 已复制」这种一眼扫完的短提示，
 * 全都统一成 8 秒的话，它们会赖着不走把卡片堆满（TipBar 最多只留 3 条，后面来的把前面的挤掉）。
 * 反过来，长提示本来要 6 秒，用户设了 4 秒就按 4 秒收 —— 设置就是用户明确表达的上限。
 *
 * @param capMs 上限（毫秒），调用方传 getTipPrefs().durationMs
 */
export function toastDurationMs(content: string, capMs: number = DEFAULT_DURATION_MS): number {
  const cap = isFinite(capMs) && capMs > 0 ? capMs : DEFAULT_DURATION_MS;
  /*
   * 这个对象是老 antd message 载荷的形状（那边的字段就叫 duration，单位是秒）。
   * 现在不调 message 了，但「按字数伸缩」的秒数仍然只有 toastDuration 一个来源，
   * 毫秒由它换算一次，别处不要再自己乘 1000。
   */
  const payload = { duration: toastDuration(content) };
  return Math.max(TOAST_MIN_MS, Math.min(payload.duration * 1000, cap));
}

/**
 * 弹一条轻提示（走右下角 TipBar）。
 *
 * `light: true` 是给渲染侧的标记：这种卡片只有一行字，内边距收窄，
 * 不至于在一行字下面空出一块（详情卡才需要那个高度）。
 */
export function toast(content: string, type: ToastType = 'success') {
  const text = String(content == null ? '' : content);
  showTip({
    type,
    content: text,
    durationMs: toastDurationMs(text, getTipPrefs().durationMs),
    light: true
  });
}
