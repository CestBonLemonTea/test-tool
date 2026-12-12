'use strict';
/**
 * 天气特效的**形状**（v0.88.0 起从 WeatherLayer.tsx 抽出来，纯函数、可单测）。
 *
 * ============================================================
 * 为什么单独一个文件
 * ============================================================
 * 画形状的代码以前埋在 WeatherLayer 的 effect 里，漂不漂亮只能靠肉眼看。
 * 抽出来之后能拿一个「假 canvas 上下文」把它调一遍，数它画了几条线、有没有用贝塞尔，
 * 于是「雪花必须六角带分叉」「花瓣必须是单瓣曲线」这两条就从口头承诺变成了断言。
 *
 * 约定：本文件**不知道** canvas 是什么，只调用 ctx 的
 *   beginPath / moveTo / lineTo / bezierCurveTo / arc / fill / stroke / closePath
 * 传个记录参数的假对象就能在 Node 里跑（见 test-weather-fx.cjs）。
 *
 * 坐标：调用方负责 translate / rotate，这里一律以 (0,0) 为图形中心、r 为外接半径。
 */

/** 雪花六条臂 */
const SNOW_ARMS = 6;
/**
 * 分叉出现在臂长的哪几个位置（0~1）。
 * 两级分叉是「像图里那种结晶」的关键：只有一条直臂看着像星号，不像雪。
 */
const SNOW_FORK_LEVELS = [0.55, 0.82];
/** 每级分叉张角（弧度）：±35° */
const SNOW_FORK_ANGLE = (35 * Math.PI) / 180;
/** 分叉长度占半径的比例（两级各自递减，近尖端的短） */
const SNOW_FORK_LEN = [0.34, 0.24];

/** 小于这个半径就不画分叉：3px 的雪花画分叉只会糊成一团，反而不像雪 */
const SNOW_DETAIL_MIN_R = 3.2;

/**
 * 画一片六角雪花。
 *
 * @param {object} ctx canvas 2D 上下文（或任何实现了同名方法的对象）
 * @param {number} r 外接半径（px）
 * @param {{ detail?: boolean }} [opts] detail=false 时只画六条臂（小粒子用）
 * @returns {{ arms: number, forks: number }} 臂数与**分叉级数**（给测试数）
 */
function drawSnowflake(ctx, r, opts) {
  const detail = !opts || opts.detail !== false;
  const radius = Math.max(0.5, Number(r) || 0);
  ctx.beginPath();

  for (let i = 0; i < SNOW_ARMS; i += 1) {
    const a = (i * Math.PI * 2) / SNOW_ARMS - Math.PI / 2;
    const dx = Math.cos(a);
    const dy = Math.sin(a);

    // 主臂：从中心到半径
    ctx.moveTo(0, 0);
    ctx.lineTo(dx * radius, dy * radius);

    if (!detail) continue;

    // 两级分叉：沿臂在 t 处开叉，向两侧各偏 SNOW_FORK_ANGLE
    for (let k = 0; k < SNOW_FORK_LEVELS.length; k += 1) {
      const t = SNOW_FORK_LEVELS[k];
      const bx = dx * radius * t;
      const by = dy * radius * t;
      const len = radius * SNOW_FORK_LEN[k];
      for (const sign of [1, -1]) {
        const fa = a + sign * SNOW_FORK_ANGLE;
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(fa) * len, by + Math.sin(fa) * len);
      }
    }
  }

  ctx.stroke();
  return { arms: SNOW_ARMS, forks: detail ? SNOW_FORK_LEVELS.length : 0 };
}

/**
 * 画一片花瓣（形如「一头尖、一头圆、底下带个小缺口」的单瓣）。
 *
 * 为什么不用 ellipse：椭圆拼出来的是「叶片」，两瓣对称、圆头圆尾；
 * 真花瓣是不对称的，尖端是收的、根部有个缺口，这几笔只能靠贝塞尔。
 *
 * @param {object} ctx canvas 2D 上下文
 * @param {number} r 外接半径（px）
 * @param {string} outer 花瓣主色
 * @param {string} inner 脉线 / 内层浅色
 * @returns {{ beziers: number }} 用了几个贝塞尔段（给测试数）
 */
function drawPetal(ctx, r, outer, inner) {
  const radius = Math.max(0.5, Number(r) || 0);

  // 花瓣本体：尖(0,-r) → 右侧外弧 → 根部缺口 → 左侧外弧 → 回到尖
  ctx.beginPath();
  ctx.moveTo(0, -radius);
  ctx.bezierCurveTo(radius * 0.86, -radius * 0.52, radius * 0.78, radius * 0.56, radius * 0.2, radius * 0.9);
  ctx.bezierCurveTo(radius * 0.02, radius * 0.6, -radius * 0.22, radius * 0.38, -radius * 0.44, radius * 0.3);
  ctx.bezierCurveTo(-radius * 0.84, radius * 0.08, -radius * 0.8, -radius * 0.56, 0, -radius);
  ctx.closePath();
  ctx.fillStyle = outer;
  ctx.fill();

  // 一条从尖端往根部走的浅色脉：没有它，小尺寸花瓣是一片纯色
  ctx.beginPath();
  ctx.moveTo(0, -radius * 0.82);
  ctx.lineTo(radius * 0.06, radius * 0.5);
  ctx.strokeStyle = inner;
  ctx.stroke();

  return { beziers: 3 };
}

module.exports = {
  SNOW_ARMS,
  SNOW_FORK_LEVELS,
  SNOW_FORK_ANGLE,
  SNOW_FORK_LEN,
  SNOW_DETAIL_MIN_R,
  drawSnowflake,
  drawPetal
};
