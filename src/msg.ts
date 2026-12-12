import { getTipPrefs, showTip } from './tip';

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

/*
 * v0.91.7：删掉「按字数伸缩 + 设置当上限」那一套。
 *
 * 用户实测「拉动倒计时绿条的时长并没有生效」—— 因为按老规则，短提示固定 1.8 秒，
 * 设置只是上限，往上拉对它们毫无作用。滑杆叫「停留时长」，用户自然以为拉了就该变。
 *
 * 现在是**权威值**：设置说 5 秒就停 5 秒，轻提示与常驻提示一视同仁。
 * 代价是长提示不会自动变长 —— 真需要看很久的内容本来就该放正文，不该塞进提示条。
 * `toastDuration` / `toastDurationMs` 随之删除（死代码不留）。
 */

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
    // 由用户的「停留时长」说了算（3~20 秒，默认 5）；0 仍然表示「不自动消失」
    durationMs: getTipPrefs().durationMs,
    light: true
  });
}
