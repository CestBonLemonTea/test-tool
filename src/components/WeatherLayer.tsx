import React, { useEffect, useRef } from 'react';
import {
  PRESETS,
  isAnimated,
  createField,
  resolveKind,
  stepField,
  swayX,
  petalColor,
  petalInnerColor,
  leafColor,
  leafInnerColor
} from '../../shared/weatherFx';
import {
  drawSnowflake,
  drawPetal as drawPetalShape,
  drawMapleLeaf,
  SNOW_DETAIL_MIN_R
} from '../../shared/weatherShapes';

type Props = {
  /** 档位：'none' | 'snow' | 'rain' | 'sakura'（脏值一律按关闭处理，见 resolveKind） */
  kind?: string;
  /** 当前主题主色，只用来给樱花瓣掺色，别的档位用不到 */
  primary?: string;
  /** 密度百分比（30~200，默认 100 = 与老版本一致）；隐藏设置里的滑杆调的就是它 */
  density?: number;
};

/**
 * 兜底颜色（正常情况下从 CSS 变量 --wx-flake / --wx-flake-edge 取，见 effect 里）。
 *
 * 雪**不是纯白**：v0.88.0 之前是 rgba(255,255,255,.92)，压在这个项目的浅底
 * （--bg #f4f5fa）上几乎看不见，全靠描边撑着。现在改成**浅蓝白 #d6e8fa** ——
 * 浅底上有形状、将来出深色主题也不用换色（这也是选它而不是纯白的原因）。
 */
const FLAKE_FILL = 'rgba(214,232,250,0.95)';
const FLAKE_EDGE = 'rgba(122,152,192,0.5)';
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
export default function WeatherLayer({ kind, primary, density }: Props) {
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

    /*
     * 雪的颜色从 CSS 变量读（v0.88.0）：浅色主题是「浅蓝白」，将来出深色主题时
     * 只要覆盖 --wx-flake / --wx-flake-edge 两个变量，这里一行都不用改。
     * 读不到（SSR / 预览）就用兜底常量，不影响观感。
     */
    const readVar = (name: string, fallback: string) => {
      try {
        const v = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return v || fallback;
      } catch (e) {
        return fallback;
      }
    };
    const flakeFill = readVar('--wx-flake', FLAKE_FILL);
    const flakeEdge = readVar('--wx-flake-edge', FLAKE_EDGE);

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
      field = createField(k, width, height, undefined, density);
    };

    /**
     * 雪花：六角带分叉（v0.88.0 之前是个白圆点）。
     *
     * 为什么画两遍：浅蓝白压在浅底上对比度很低，画成实心圆还行、画成细线就发飘。
     * 先铺一遍更宽更淡的「晕」（冷灰蓝），再压一遍细的主描边，
     * 浅底上轮廓清楚、深色底上也不会显得脏。
     * 小粒子（半径 < SNOW_DETAIL_MIN_R）不画分叉 —— 3px 画分叉只会糊成一团。
     */
    const drawFlake = (p: any) => {
      const x = swayX(p);
      const detail = p.r >= SNOW_DETAIL_MIN_R;
      ctx.save();
      ctx.translate(x, p.y);
      ctx.rotate(p.rot || 0);
      ctx.lineCap = 'round';

      ctx.globalAlpha = p.alpha * 0.4;
      ctx.lineWidth = Math.max(0.9, p.r * 0.36);
      ctx.strokeStyle = flakeEdge;
      drawSnowflake(ctx, p.r, { detail });

      ctx.globalAlpha = p.alpha;
      ctx.lineWidth = Math.max(0.6, p.r * 0.15);
      ctx.strokeStyle = flakeFill;
      drawSnowflake(ctx, p.r, { detail });

      ctx.restore();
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

    /**
     * 樱花花瓣：单瓣曲线（v0.88.0 起）。
     *
     * 以前是两个椭圆拼的「叶片」——像叶子不像花瓣：对称、圆头、没有缺口。
     * 现在走 shared/weatherShapes.js 的贝塞尔轮廓：一头尖、一头圆、根部带缺口，
     * 中间一条浅色脉。颜色仍然由主题主色派生（五套主题各自出不同粉/紫，这点不变）。
     */
    const drawPetal = (p: any) => {
      const x = swayX(p);
      ctx.save();
      ctx.translate(x, p.y);
      ctx.rotate(p.rot);
      ctx.globalAlpha = p.alpha;
      drawPetalShape(ctx, p.r, outer, inner);
      ctx.restore();
      ctx.globalAlpha = 1;
    };
    /**
     * 落叶（v0.91.5）：运动学和花瓣完全一样（下落 + 摆动 + 自转），只是画法换成枫叶轮廓。
     * 颜色不跟花瓣走 —— 绿主题下开绿花只是怪，长绿叶子是错（见 weatherFx 的 leafColor）。
     */
    /**
     * 🍁 精灵图：整页只做一次。字形画不出像素时返回 null（调用方退回矢量枫叶）。
     * 用 emoji 而不是手工路径 —— 用户要的就是这个 emoji 的样子。
     */
    let leafSprite: HTMLCanvasElement | null | undefined;
    const getLeafSprite = () => {
      if (leafSprite !== undefined) return leafSprite;
      const size = 128;
      const off = document.createElement('canvas');
      off.width = size;
      off.height = size;
      const c = off.getContext('2d');
      if (!c) {
        leafSprite = null;
        return null;
      }
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.font = Math.round(size * 0.84) + 'px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
      c.fillText('🍁', size / 2, size / 2 + size * 0.03);
      /*
       * 只借形状、颜色自己上：emoji 字形的配色由系统字体决定（实测同一台机器上
       * Chrome 渲染成粉色），不可控。用 source-in 把字形当遮罩重填一遍，
       * 得到「形状 = 🍁、颜色 = 主题琥珀」的叶子。
       */
      c.globalCompositeOperation = 'source-in';
      c.fillStyle = leafColor(primary);
      c.fillRect(0, 0, size, size);
      c.globalCompositeOperation = 'source-over';
      const data = c.getImageData(0, 0, size, size).data;
      let drawn = false;
      for (let k = 3; k < data.length; k += 4) {
        if (data[k] > 8) {
          drawn = true;
          break;
        }
      }
      leafSprite = drawn ? off : null;
      return leafSprite;
    };

    const drawLeaf = (p: any) => {
      const x = swayX(p);
      const sp = getLeafSprite();
      ctx.save();
      ctx.translate(x, p.y);
      ctx.rotate(p.rot);
      ctx.globalAlpha = p.alpha;
      if (sp) {
        // emoji 自带配色，不再乘主题色；尺寸按半径换算（叶子本体约占 emoji 的 86%）
        const d = p.r * 2.6;
        ctx.drawImage(sp, -d / 2, -d / 2, d, d);
      } else {
        // 兜底：系统没有 emoji 字体时用矢量枫叶
        drawMapleLeaf(ctx, p.r, leafColor(primary), leafInnerColor(primary));
      }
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
        else if (p.type === 'leaf') drawLeaf(p);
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
        else if (p.type === 'leaf') drawLeaf(p);
      }
    } else {
      start();
    }

    /*
     * v0.92.1（P1-9）：resize 去抖。
     *
     * 原来每个 resize 事件都 stop → resize → start，而 resize() 里要 createField
     * 重建整场粒子；拖窗口时等于每帧重建一次上百个对象，掉帧，雪还会「重来一次」。
     * 现在 150ms 去抖：拖动过程中的中间态全部合并，停手后重建一次。
     */
    let resizeTimer: any = null;
    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        const was = raf;
        stop();
        resize();
        if (reduce) return;
        if (was) start();
      }, 150);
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
      if (resizeTimer) clearTimeout(resizeTimer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [kind, primary, density]);

  // 关闭时连 canvas 都不挂 —— 少一个全屏合成层，比挂个空画布干净
  if (!isAnimated(kind)) return null;
  return <canvas ref={canvasRef} className="weather-layer" aria-hidden="true" />;
}
