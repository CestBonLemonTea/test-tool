import React, { useEffect, useRef } from 'react';
import {
  PRESETS,
  isAnimated,
  createField,
  resolveKind,
  stepField,
  swayX,
  petalColor,
  petalInnerColor
} from '../../shared/weatherFx';

type Props = {
  /** 档位：'none' | 'snow' | 'rain' | 'sakura'（脏值一律按关闭处理，见 resolveKind） */
  kind?: string;
  /** 当前主题主色，只用来给樱花瓣掺色，别的档位用不到 */
  primary?: string;
};

/** 颜色：浅色底（--bg #f4f5fa）上要看得见，所以雪不是纯白、雨不是纯黑 */
const FLAKE_FILL = 'rgba(255,255,255,0.92)';
const FLAKE_EDGE = 'rgba(148,157,180,0.55)';
const RAIN_INK = '110,126,158'; // rgb 三元组，alpha 逐层各给

/**
 * 背景天气特效（v0.79.0）。
 *
 * 挂载位置见 src/App.tsx：`.app` 的第一个子节点，`position: fixed` 全屏、
 * `pointer-events: none`、`z-index: 1`。
 *   - 为什么在内容**之上**：这个界面几乎每页都是白底面板铺满（.pg-surface / --panel），
 *     垫在下面的话粒子只会在几像素的内边距里露头，等于没开。
 *     压在上面、粒子本身半透明，观感是「雪落在玻璃上」，鼠标点击照常穿透。
 *   - 为什么 z-index 只给 1：antd 的弹窗 / 下拉 / 气泡都是 1000+，
 *     粒子必须落在它们下面，否则开会话弹窗时雪会飘在输入框上。
 *
 * 性能预算（三条，缺一条就会被人说「开了特效卡」）：
 *   1. 设备像素比夹在 2 以内：4K + 200% 缩放下 1:1 分配画布会多花 4 倍显存。
 *   2. 页面不可见（document.hidden）就停 rAF：最小化到托盘还满速跑是纯浪费电。
 *   3. 系统开了「减少动态效果」就不跑循环，只画一帧静态的。
 *
 * 逻辑全在 shared/weatherFx.js（纯函数、可单测），这里只负责画。
 */
export default function WeatherLayer({ kind, primary }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const k = resolveKind(kind);
    const cv = canvasRef.current;
    if (!cv || k === 'none') return;

    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let field: any[] = [];
    let raf = 0;
    let last = 0;

    // 花瓣两色在挂载时算一次：掺了主题色，主题变了 effect 会重跑（依赖里有 primary）
    const outer = petalColor(primary);
    const inner = petalInnerColor(primary);

    /** 按窗口尺寸铺画布（逻辑尺寸 × dpr），并重建粒子 */
    const resize = () => {
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      cv.width = Math.round(width * dpr);
      cv.height = Math.round(height * dpr);
      cv.style.width = width + 'px';
      cv.style.height = height + 'px';
      // 所有绘制都用 CSS px 坐标，缩放交给 transform —— 这样物理和尺寸无关
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      field = createField(k, width, height);
    };

    const drawFlake = (p: any) => {
      const x = swayX(p);
      ctx.beginPath();
      ctx.arc(x, p.y, p.r, 0, Math.PI * 2);
      ctx.globalAlpha = p.alpha;
      ctx.fillStyle = FLAKE_FILL;
      ctx.fill();
      // 描一圈冷灰：浅底上纯白雪花几乎看不见，必须靠边线勾出轮廓
      ctx.globalAlpha = Math.min(1, p.alpha + 0.15);
      ctx.strokeStyle = FLAKE_EDGE;
      ctx.lineWidth = Math.max(0.5, p.r * 0.35);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };

    const drawDrop = (p: any) => {
      // 雨滴画成一小段斜线：vy 方向和 slant 一致，看起来才是「落」不是「飘」
      const dx = p.len * PRESETS.rain.slant;
      ctx.globalAlpha = p.alpha;
      ctx.strokeStyle = 'rgb(' + RAIN_INK + ')';
      ctx.lineWidth = p.w;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - dx, p.y - p.len);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };

    const drawSplash = (p: any) => {
      if (p.r <= 0.2) return;
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife) * p.alpha;
      ctx.strokeStyle = 'rgb(' + RAIN_INK + ')';
      ctx.lineWidth = 1;
      ctx.beginPath();
      // 半圆：落地溅起的水圈，只画上半边（下半边在屏幕外/被裁掉）
      ctx.arc(p.x, p.y, p.r, Math.PI, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };

    const drawPetal = (p: any) => {
      const x = swayX(p);
      ctx.save();
      ctx.translate(x, p.y);
      ctx.rotate(p.rot);
      // 花瓣 = 两个椭圆拼的叶片形：比圆更像花，比贴图省事（不引入图片资源）
      ctx.globalAlpha = p.alpha;
      ctx.fillStyle = outer;
      ctx.beginPath();
      ctx.ellipse(0, 0, p.r, p.r * 0.62, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = p.alpha * 0.75;
      ctx.fillStyle = inner;
      ctx.beginPath();
      ctx.ellipse(-p.r * 0.18, -p.r * 0.12, p.r * 0.55, p.r * 0.3, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.globalAlpha = 1;
    };

    const frame = (now: number) => {
      if (!last) last = now;
      const dt = (now - last) / 1000;
      last = now;
      stepField(field, dt, width, height);
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < field.length; i++) {
        const p = field[i];
        if (!p) continue;
        if (p.type === 'flake') drawFlake(p);
        else if (p.type === 'drop') drawDrop(p);
        else if (p.type === 'splash') drawSplash(p);
        else if (p.type === 'petal') drawPetal(p);
      }
      raf = window.requestAnimationFrame(frame);
    };

    const start = () => {
      if (raf) return;
      last = 0;
      raf = window.requestAnimationFrame(frame);
    };
    const stop = () => {
      if (!raf) return;
      window.cancelAnimationFrame(raf);
      raf = 0;
    };

    resize();

    if (reduce) {
      // 尊重系统设置：不跑循环，画一帧静态的（画布空着更像「坏了」）
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < field.length; i++) {
        const p = field[i];
        if (p.type === 'flake') drawFlake(p);
        else if (p.type === 'drop') drawDrop(p);
        else if (p.type === 'petal') drawPetal(p);
      }
    } else {
      start();
    }

    const onResize = () => {
      const was = raf;
      stop();
      resize();
      if (reduce) return;
      if (was) start();
    };
    const onVisible = () => {
      if (reduce) return;
      if (document.hidden) stop();
      else start();
    };

    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      stop();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [kind, primary]);

  // 关闭时连 canvas 都不挂 —— 少一个全屏合成层，比挂个空画布干净
  if (!isAnimated(kind)) return null;
  return <canvas ref={canvasRef} className="weather-layer" aria-hidden="true" />;
}
