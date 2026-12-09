import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CheckCircleFilled,
  CloseCircleFilled,
  CloseOutlined,
  ExclamationCircleFilled,
  InfoCircleFilled
} from '@ant-design/icons';
import { dismissTip, getTips, subscribeTips } from '../tip';
import type { TipOptions, TipType } from '../tip';
// 样式在 src\styles.css 末尾的「通用提示条（TipBar）」那一段，这里**不 import .css**。
// 原因是构建侧只拷 styles.css（scripts\build.mjs:105/117/121），import 出来的
// dist\app.css 没有任何页面引用 —— 开发能跑、打包就没样式。

/**
 * 全局提示条宿主（App 根挂一次）。
 *
 * 数据来自 src/tip.ts 的模块级 store：页面调 `showTip(...)` 往栈里塞一条，
 * 这里用 useSyncExternalStore 订阅并渲染。**不经过 props、不经过 context**，
 * 所以任何页面（包括还没挂载的）都能弹，弹完也能在切页之后继续存在。
 *
 * 层级：z-index 900，压在 antd 的弹窗 / 下拉 / 抽屉（1000+）之下。
 *   为什么不做成最上层：提示是「后台通知」，它的优先级永远低于用户正在操作的弹窗 ——
 *   压在上面会挡住 Modal 的标题栏和抽屉的关闭按钮。
 *
 * 绿条两种模式（跟原来的 env-tip 一致）：
 *   durationMs > 0 → 宽度按剩余时间从 100% 收到 0（100ms 一拍，配 CSS 的 .1s linear 过渡）
 *   只给 progress  → 宽度固定为 progress，不自动收
 * 两条都给了 → 按时间收（durationMs 说了算），这是契约里写死的优先级。
 */
const TYPE_ICON: Record<TipType, React.ReactNode> = {
  info: <InfoCircleFilled />,
  success: <CheckCircleFilled />,
  warning: <ExclamationCircleFilled />,
  error: <CloseCircleFilled />
};

/** 没有「开始时间」记录时按满宽画：那是刚入栈的第一帧，还没来得及记账 */
function widthOf(t: TipOptions, startedAt: number, now: number): string {
  const dur = Number(t.durationMs) || 0;
  if (dur > 0 && startedAt > 0) {
    // 夹在 0-100：定时器抖动可能算出 -0.5%，写进 style 就是非法值
    const pct = Math.max(0, Math.min(100, 100 * (1 - (now - startedAt) / dur)));
    return pct + '%';
  }
  if (typeof t.progress === 'number') return Math.max(0, Math.min(100, t.progress)) + '%';
  return '100%';
}

export default function TipBarHost() {
  /**
   * 第三个参数是「服务端快照」，渲染进程里用不到，但给同一个 getTips 才不会在
   * 首帧和服务端值之间来回跳（React 会对两者做一致性检查）。
   */
  const list = useSyncExternalStore(subscribeTips, getTips, getTips);

  /**
   * 倒计时是**渲染侧**的事：store 只负责到点把条目删掉（它才是唯一事实源），
   * 这里只负责「这一拍该画多宽」。now 每 100ms 推进一次，绿条靠 CSS 过渡补平滑。
   */
  const [now, setNow] = useState(() => Date.now());
  /** id → 这条从什么时候开始倒计时；同 id 被更新（对象换了）就重新计时 */
  const startedRef = useRef<Map<string, { obj: TipOptions; at: number }>>(new Map());

  useEffect(() => {
    const map = startedRef.current;
    const alive = new Set(list.map((t) => String(t.id)));
    // 走了的条目必须从记录里删掉：否则同 id 再弹一次会以为「还在倒计时中」
    for (const id of Array.from(map.keys())) {
      if (!alive.has(id)) map.delete(id);
    }
    const at = Date.now();
    for (const t of list) {
      const key = String(t.id);
      const rec = map.get(key);
      // 引用变了 = 被 updateTip 更新过（store 每次都造新对象）→ 计时重来
      if (!rec || rec.obj !== t) map.set(key, { obj: t, at });
    }
  }, [list]);

  const ticking = list.some((t) => (Number(t.durationMs) || 0) > 0);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [ticking]);

  if (!list.length) return null;

  return (
    <div className="tip-stack" role="status" aria-live="polite" aria-atomic="false">
      {list.map((t) => {
        const type: TipType = t.type || 'info';
        const rec = startedRef.current.get(String(t.id));
        return (
          <div key={t.id} className={'tip-card tip-card--' + type}>
            <span className="tip-icon" aria-hidden="true">
              {TYPE_ICON[type]}
            </span>
            <div className="tip-body">
              <div className="tip-text">{t.content}</div>
              {t.detail ? <div className="tip-detail">{t.detail}</div> : null}
            </div>
            <button
              type="button"
              className="tip-close"
              aria-label="关闭提示"
              onClick={() => dismissTip(t.id)}
            >
              <CloseOutlined />
            </button>
            <div
              className="tip-bar"
              aria-hidden="true"
              style={{ width: widthOf(t, rec ? rec.at : 0, now) }}
            />
          </div>
        );
      })}
    </div>
  );
}
