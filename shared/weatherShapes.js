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
 * @param {CanvasRenderingContext2D} ctx canvas 2D 上下文（测试里传记录参数的假对象）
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
 * @param {CanvasRenderingContext2D} ctx canvas 2D 上下文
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

/**
 * 枫叶形状（v0.91.5）—— 给「落叶」档位用，接口和 drawPetal 一模一样：
 *   drawMapleLeaf(ctx, r, outer, inner) → { lobes, points }
 *
 * 为什么用折线而不是贝塞尔：叶子在屏幕上是 5~10px，贝塞尔的弧度根本看不出来，
 * 反而要多算一堆控制点；五个尖角 + 深缺口的折线轮廓在小尺寸下辨识度更高
 * （远看是「一片有尖角的黄褐色叶子」，而不是「一坨色块」）。
 *
 * 角度定义（0 = 正上，顺时针为正）：五个尖角在 0 / ±0.95 / ±1.75 rad，
 * 尖角之间是三个深缺口 —— 这就是枫叶「三前两后 + V 形裂」的骨架。
 */
/**
 * 枫叶轮廓（v0.91.5）。坐标是「以半径为 1」的单位坐标，(0,-1) 是叶尖、(0,0.95) 是叶柄根。
 *
 * 为什么用显式点表而不是极坐标算角度：枫叶不是「五等分的星」——
 * 顶尖最长、两侧的尖次长且明显更宽、下面两个小尖几乎贴着叶柄；
 * 角度一调就要重算一堆 sin/cos，点表则能直接照着样子摆。
 * 前三个点（叶尖 → 右缺口 → 右上尖）定下了整片叶子的「三前两后」骨架。
 */
/**
 * 枫叶右半边（单位坐标，r=1；(0,-1) 是叶尖，(0,0.96) 是叶柄底）。左半边由它镜像出来。
 *
 * 为什么只写半边：枫叶左右完全对称，写两遍容易两侧不对称（改一边忘另一边）。
 * 为什么用二次贝塞尔而不是折线：v0.91.5 第一版用折线，5 个尖角等距排布，
 * 用户看了一眼说「像榴莲」—— 折线画出来是均匀的星星，枫叶的关键恰恰是**不**均匀：
 * 中间一瓣最长、两侧横着张开、下面两小瓣贴着叶柄，瓣与瓣之间是深 V 缺口。
 * 曲率让每个瓣的边缘微微内收，尖角才像叶尖而不是刺。
 *
 * 段格式（长度随命令而变，所以是可变长元组）：
 *   ['M', x, y] / ['L', x, y]  → 两点
 *   ['Q', cx, cy, x, y]        → 四点（控制点 + 终点）
 *
 * @type {Array<[string, number, number] | [string, number, number, number, number]>}
 */
const MAPLE_HALF = [
  ['M', 0, -1],
  ['Q', 0.28, -0.88, 0.24, -0.46],
  ['L', 0.8, -0.62],
  ['Q', 0.6, -0.36, 0.48, -0.14],
  ['L', 1, 0.14],
  ['Q', 0.62, 0.26, 0.4, 0.36],
  ['L', 0.5, 0.6],
  ['Q', 0.24, 0.54, 0.1, 0.68],
  ['L', 0.07, 1.02],
  ['L', -0.07, 1.02]
];

/**
 * 画一片枫叶（路径闭合并填充；调用方负责 save/restore 与旋转）。
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} r 半径（像素）
 * @param {string} outer 叶面颜色
 * @param {string} inner 叶脉颜色
 * @returns {{ lobes: number, segments: number, points: number, width: number, height: number }} 形状统计 + 单位包围盒折算后的实际宽高（测试用它卡长宽比）
 */
function drawMapleLeaf(ctx, r, outer, inner) {
  const radius = Math.max(0.5, Number(r) || 0);
  const S = (v) => v * radius;
  let curves = 0;
  let lines = 0;

  ctx.beginPath();
  for (let i = 0; i < MAPLE_HALF.length; i += 1) {
    const s = MAPLE_HALF[i];
    if (s[0] === 'M') ctx.moveTo(S(s[1]), S(s[2]));
    else if (s[0] === 'L') {
      ctx.lineTo(S(s[1]), S(s[2]));
      lines += 1;
    } else {
      ctx.quadraticCurveTo(S(s[1]), S(s[2]), S(s[3]), S(s[4]));
      curves += 1;
    }
  }
  // 镜像回到叶尖（跳过第 0 段 M，x 取反）
  for (let i = MAPLE_HALF.length - 1; i >= 1; i -= 1) {
    const s = MAPLE_HALF[i];
    if (s[0] === 'Q') {
      ctx.quadraticCurveTo(S(-s[1]), S(s[2]), S(-s[3]), S(s[4]));
      curves += 1;
    } else {
      ctx.lineTo(S(-s[1]), S(s[2]));
      lines += 1;
    }
  }
  ctx.closePath();
  ctx.fillStyle = outer;
  ctx.fill();

  // 三条脉：主脉 + 两条斜脉。小尺寸下没有脉就只是一块琥珀色
  ctx.beginPath();
  ctx.moveTo(0, radius * 0.86);
  ctx.lineTo(0, -radius * 0.86);
  ctx.moveTo(0, radius * 0.12);
  ctx.lineTo(radius * 0.52, -radius * 0.28);
  ctx.moveTo(0, radius * 0.12);
  ctx.lineTo(-radius * 0.52, -radius * 0.28);
  ctx.strokeStyle = inner;
  ctx.lineWidth = Math.max(0.5, radius * 0.08);
  ctx.stroke();

  // 包围盒按单位点表算（左右镜像对称，宽度 = 2 × 最大 |x|）
  const maxAbsX = Math.max(
    ...MAPLE_HALF.map((s) => (s[0] === 'Q' ? Math.max(Math.abs(s[1]), Math.abs(s[3])) : Math.abs(s[1])))
  );
  const minY = Math.min(...MAPLE_HALF.map((s) => (s[0] === 'Q' ? Math.min(s[2], s[4]) : s[2])));
  const maxY = Math.max(...MAPLE_HALF.map((s) => (s[0] === 'Q' ? Math.max(s[2], s[4]) : s[2])));

  return {
    lobes: 5,
    segments: curves + lines,
    points: MAPLE_HALF.length * 2 - 1,
    width: maxAbsX * 2 * radius,
    height: (maxY - minY) * radius
  };
}

module.exports = {
  SNOW_ARMS,
  SNOW_FORK_LEVELS,
  SNOW_FORK_ANGLE,
  SNOW_FORK_LEN,
  SNOW_DETAIL_MIN_R,
  drawSnowflake,
  drawPetal,
  drawMapleLeaf,
  MAPLE_HALF
};
