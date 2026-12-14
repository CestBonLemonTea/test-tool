/*
 * 滚动位置对齐到整像素（v1.3.2）
 *
 * 病根：详情里的行高来自「字号 × 行高倍数」（例如 13px × 1.6 = 20.8px），内容总高
 * 天生带小数。滚轮一格一格滚时，浏览器把每一格累加进 scrollTop，于是 scrollTop
 * 长期停在 .8 / .4 这种值上；下一次重绘时它被四舍五入到整像素 —— 肉眼看到的就是
 * 「明明只滚了一点，内容却蹦了一下」（逐格滚最明显，一甩到底反而看不出来）。
 *
 * 做法：把 scrollTop 复位到最近的整数。差值极小时不写（< 0.05px），避免和浏览器的
 * 惯性滚动打架、也避免自己触发自己的 scroll 事件死循环 —— 写进去之后下一次回调
 * 差值为 0，自然停下。
 *
 * 为什么不用 scroll-behavior / scroll-snap：那两个管的是「滚到哪」，改不了
 * 「滚完停在 .8 上」这件事；snap 还会把用户手动滚的位置吸到某些点上，手感更差。
 */
import { useEffect, useRef } from 'react';

const EPS = 0.05;

/**
 * 给一个滚动容器挂上「整像素对齐」。返回解绑函数（重复调用安全）。
 * 纯 DOM，不依赖 React，便于单测。
 */
export function attachPixelScroll(el: HTMLElement | null | undefined): () => void {
  if (!el || typeof el.addEventListener !== 'function') return () => {};
  let raf = 0;
  const snap = () => {
    raf = 0;
    const st = el.scrollTop;
    const r = Math.round(st);
    if (Math.abs(st - r) > EPS) el.scrollTop = r;
  };
  const onScroll = () => {
    if (raf) return;
    raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(snap) : (setTimeout(snap, 16) as unknown as number);
  };
  el.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    el.removeEventListener('scroll', onScroll);
    if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    raf = 0;
  };
}

/** 组件里用：拿到 ref 挂到滚动容器上即可，卸载自动解绑。 */
export function usePixelScroll<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  useEffect(() => attachPixelScroll(ref.current), []);
  return ref;
}

/**
 * 从某个元素往上找「真正在滚的那个祖先」（overflow-y 是 auto/scroll 且内容溢出），
 * 挂到它身上。给 antd 内部容器（Drawer body 之类）用：我们拿不到它的 ref。
 */
export function attachNearestScroller(el: HTMLElement | null | undefined): () => void {
  let node: HTMLElement | null = el || null;
  while (node) {
    const s = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
    const oy = s ? s.overflowY : '';
    if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
      return attachPixelScroll(node);
    }
    node = node.parentElement;
  }
  return () => {};
}
