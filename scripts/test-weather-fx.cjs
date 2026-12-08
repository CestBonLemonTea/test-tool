/**
 * 背景天气特效（v0.79.0）：shared/weatherFx.js 的纯逻辑 + 四处接线。
 *
 * 为什么值得单独一套：
 *  1. 粒子物理是纯算术，能在 node 里跑，没必要推到界面上去看（那边看得见也说不准）。
 *  2. 「脏值当关闭」这条要求必须钉死：resolveKind 一旦松，canvas 会去跑一个不认识的档位，
 *     表现是一片空白 —— 不报错、不白屏，就是什么都没发生，最难查。
 *  3. 性能三条（dpr 上限 / 切页面停 rAF / 尊重减少动态效果）没有测试盯着，
 *     半年后有人「顺手优化」掉一条，只有用户会发现"开了特效掉帧"。
 *  4. 踩坑 #100（init 回执是手抄白名单，加键必漏）刚踩过一次：
 *     weatherFx 漏在回执里，表现是"下拉选了雪、存进去了、界面一点雪都没有"。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const fx = require(path.join(ROOT, 'shared', 'weatherFx.js'));

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const WEATHER = read('src', 'components', 'WeatherLayer.tsx');
const APP = read('src', 'App.tsx');
const SKIN = read('src', 'components', 'SkinCard.tsx');
const CSS = read('src', 'styles.css');
const MAIN = read('electron', 'main.js');
const HELPERS = read('electron', 'shared-helpers.js');
const IPC_SETTINGS = read('electron', 'ipc', 'ipc-settings.js');
const MOCK = read('src', 'mockApi.ts');

/** 固定种子的伪随机：同一序列 → 同一结果，测试才谈得上「确定性」 */
function seeded(seed) {
  let s = seed >>> 0;
  return function rand() {
    // 线性同余（数值只要求「看起来随机」，不求统计质量）
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/* ================= 1. 档位收口 ================= */
{
  check('KINDS 四档，none 排第一（界面默认选中它）', fx.KINDS.length === 4 && fx.KINDS[0] === 'none', fx.KINDS);
  check('snow/rain/sakura 都在 KINDS 里', ['snow', 'rain', 'sakura'].every((k) => fx.KINDS.indexOf(k) >= 0), fx.KINDS);
  check("'snow' → snow", fx.resolveKind('snow') === 'snow');
  check('大小写 / 前后空格都收得住', fx.resolveKind('  SNOW ') === 'snow', fx.resolveKind('  SNOW '));
  check("'' / null / undefined → none（脏值不许画出空白）", ['', null, undefined].every((v) => fx.resolveKind(v) === 'none'));
  check('不认识的档位 → none', fx.resolveKind('aurora') === 'none' && fx.resolveKind('snowflake') === 'none');
  check('非字符串 → none', fx.resolveKind(123) === 'none' && fx.resolveKind({}) === 'none');
  check('isAnimated: none 为 false，其余为 true', fx.isAnimated('none') === false && fx.isAnimated('rain') === true);
  check('isAnimated 也吃脏值（脏值当关闭）', fx.isAnimated('NOPE') === false);
}

/* ================= 2. 界面取词只有一份源 ================= */
{
  const opts = fx.KIND_OPTIONS;
  check('KIND_OPTIONS 与 KINDS 一一对应且顺序一致', opts.length === fx.KINDS.length && opts.every((o, i) => o.value === fx.KINDS[i]), opts.map((o) => o.value));
  check('每个选项都有中文文案（下拉里不许出现英文 value）', opts.every((o) => typeof o.label === 'string' && /[\u4e00-\u9fa5]/.test(o.label)), opts);
  check('SkinCard 从 shared 取词，不是自己写一份', /KIND_OPTIONS/.test(SKIN) && /from '\.\.\/\.\.\/shared\/weatherFx'/.test(SKIN), 'SkinCard has its own label list');
  check('SkinCard 存的就是 weatherFx 这个键名', /saveSettings\(\{ weatherFx: v \}\)/.test(SKIN), 'key name drifted');
}

/* ================= 3. 数量随面积缩放并夹住 ================= */
{
  check('none 数量为 0', fx.countFor('none', 1600, 900) === 0);
  check('1600×900 就是预设基准数', fx.countFor('snow', 1600, 900) === fx.PRESETS.snow.count, fx.countFor('snow', 1600, 900));
  const big = fx.countFor('snow', 3840, 2160);
  const small = fx.countFor('snow', 800, 500);
  check('4K 比基准多，但夹在 1.8 倍以内', big > fx.PRESETS.snow.count && big <= Math.round(fx.PRESETS.snow.count * 1.8), big);
  check('小窗比基准少，但不少于 0.6 倍', small < fx.PRESETS.snow.count && small >= Math.round(fx.PRESETS.snow.count * 0.6), small);
  check('尺寸非法时用基准，不产出 0 或 NaN', fx.countFor('snow', 0, -5) > 0 && Number.isFinite(fx.countFor('snow', NaN, undefined)), fx.countFor('snow', 0, -5));
  check('樱花明显比雪少（多了就是粉色的雪）', fx.countFor('sakura', 1600, 900) < fx.countFor('snow', 1600, 900));
  check('雨比雪密（雨丝细，靠数量出密度）', fx.countFor('rain', 1600, 900) > fx.countFor('snow', 1600, 900));
}

/* ================= 4. 造场：确定性与字段完整性 ================= */
{
  check('none 造出空数组（不挂 canvas 的前提）', fx.createField('none', 1600, 900).length === 0);
  const a = fx.createField('snow', 1600, 900, seeded(7));
  const b = fx.createField('snow', 1600, 900, seeded(7));
  check('同一种子 → 同一场（可复现）', JSON.stringify(a) === JSON.stringify(b));
  check('雪的片数 = countFor', a.length === fx.countFor('snow', 1600, 900), a.length);
  check(
    '雪片字段齐全且都在预设范围内',
    a.every(
      (p) =>
        p.type === 'flake' &&
        Number.isFinite(p.x) &&
        Number.isFinite(p.y) &&
        p.r >= fx.PRESETS.snow.minR &&
        p.r <= fx.PRESETS.snow.maxR &&
        p.vy >= fx.PRESETS.snow.minVy &&
        p.vy <= fx.PRESETS.snow.maxVy &&
        p.alpha >= fx.PRESETS.snow.alpha[0] &&
        p.alpha <= fx.PRESETS.snow.alpha[1]
    ),
    JSON.stringify(a[0])
  );
  check(
    '雪片起始 y 铺满整屏（不是全从顶上开始砸下来）',
    a.some((p) => p.y > 0) && a.some((p) => p.y > 450),
    'all flakes start at the top'
  );

  const rain = fx.createField('rain', 1600, 900, seeded(3));
  const layers = new Set(rain.map((p) => p.layer));
  check('雨分三层景深（远/中/近）', layers.size === 3, [...layers]);
  check('三层都真的出现过（不是权重写错只剩一层）', [0, 1, 2].every((i) => layers.has(i)), [...layers]);
  check('近层比远层粗且快', fx.PRESETS.rain.layers[2].vy > fx.PRESETS.rain.layers[0].vy && fx.PRESETS.rain.layers[2].width > fx.PRESETS.rain.layers[0].width);
  check('雨滴字段：有长度、有斜度参数', rain.every((p) => p.len > 0) && fx.PRESETS.rain.slant > 0);

  const sak = fx.createField('sakura', 1600, 900, seeded(11));
  check('樱花瓣带自转（角和角速度）', sak.every((p) => Number.isFinite(p.rot) && Number.isFinite(p.spin) && p.spin !== 0), JSON.stringify(sak[0]));
  check('樱花瓣自转有正有负（不然整场像盖章）', sak.some((p) => p.spin > 0) && sak.some((p) => p.spin < 0));
}

/* ================= 5. 走一帧：回绕 / 出生 / 溅落 / 寿命 ================= */
{
  check('clampDt: 负数/NaN/0 一律 0', fx.clampDt(-1) === 0 && fx.clampDt(NaN) === 0 && fx.clampDt(0) === 0);
  check('clampDt: 大跳变钳到 50ms（切窗口回来不许一帧到底）', fx.clampDt(10) === 0.05, fx.clampDt(10));
  check('clampDt: 正常值原样返回', fx.clampDt(0.016) === 0.016);

  // 单只雪：一直往下落，越过底部就回到顶上
  // 判据是 `y - r > height`（整个圆都出画面才算落干净），所以起点要设到 101 才够
  const one = fx.createField('snow', 100, 100, seeded(5)).slice(0, 1);
  one[0].y = 101;
  one[0].r = 2;
  one[0].vy = 30;
  one[0].x = 50;
  fx.stepField(one, 0.05, 100, 100, seeded(9));
  check('落到底部后从顶上重生（y 变负）', one[0].y < 0, one[0].y);

  // 横向绕回：风一路往右推，飘出去从左边回来
  const side = fx.createField('snow', 100, 100, seeded(5)).slice(0, 1);
  side[0].x = 145;
  side[0].y = 10;
  side[0].vy = 0;
  fx.stepField(side, 0.05, 100, 100, seeded(9));
  check('飘出右边 → 从左边绕回', side[0].x < 0, side[0].x);

  // 位移上限 = vy × 50ms（钳制真的生效）
  const cap = fx.createField('snow', 100, 400, seeded(5)).slice(0, 1);
  cap[0].x = 50;
  cap[0].y = 10;
  cap[0].vy = 40;
  const before = cap[0].y;
  fx.stepField(cap, 10, 100, 400, seeded(9));
  check('dt 传 10 秒时只走 50ms 的量', Math.abs(cap[0].y - before - 40 * 0.05) < 1e-6, cap[0].y - before);

  // 雨：近层落地溅水花，水花会自己消失
  const drops = fx.createField('rain', 400, 200, seeded(13));
  const dropCount = drops.filter((p) => p.type === 'drop').length;
  const near = drops.filter((p) => p.type === 'drop' && p.layer === fx.PRESETS.rain.splashLayer).slice(0, 3);
  near.forEach((p) => {
    p.y = 400; // 已经掉到屏幕外
    p.vy = 800;
  });
  fx.stepField(drops, 0.02, 400, 200, seeded(17));
  const splashes = drops.filter((p) => p.type === 'splash');
  check('近层落地溅出水花', splashes.length >= near.length, splashes.length);
  check('水花半径靠剩余寿命推算，不超过上限', splashes.every((p) => p.r >= 0 && p.r <= fx.PRESETS.rain.splashR + 1e-9), JSON.stringify(splashes[0]));
  check('远处那层不溅水（否则满屏小白点）', splashes.length <= near.length, splashes.length + ' > ' + near.length);

  // 水花寿命：单独留一条雨滴，落地后把它挪走，场上就只剩水花
  const lone = fx.createField('rain', 400, 200, seeded(13));
  const d0 = lone.filter((p) => p.type === 'drop' && p.layer === fx.PRESETS.rain.splashLayer)[0];
  lone.length = 0;
  lone.push(d0);
  d0.y = 400;
  d0.vy = 800;
  fx.stepField(lone, 0.05, 400, 200, seeded(29));
  const sp = lone.filter((p) => p.type === 'splash');
  check('落地后场上出现一朵水花', sp.length === 1, sp.length);
  d0.y = -500; // 让它别再落地
  d0.vy = 0;
  const r0 = sp[0].r;
  fx.stepField(lone, 0.05, 400, 200, seeded(31));
  check('水花先张开（半径随寿命变大）', lone[1].r > r0, r0 + ' -> ' + (lone[1] && lone[1].r));
  for (let i = 0; i < 12; i++) fx.stepField(lone, 0.05, 400, 200, seeded(37));
  check('水花寿命到了会消失（0.32s ÷ 50ms ≈ 7 帧）', lone.every((p) => p.type !== 'splash'), lone.length);

  // 长跑：雨滴是原地复用的，元素不会越堆越多
  for (let i = 0; i < 40; i++) fx.stepField(drops, 0.05, 400, 200, seeded(19));
  check('40 帧后雨滴条数不变（重生是复用，不是新增）', drops.filter((p) => p.type === 'drop').length === dropCount, drops.filter((p) => p.type === 'drop').length + ' vs ' + dropCount);
  check('水花数量稳定在上限内（不会每帧攒一朵）', drops.filter((p) => p.type === 'splash').length <= dropCount, drops.filter((p) => p.type === 'splash').length);
  check('长跑之后没有残留的 null 占位', drops.every((p) => p && typeof p === 'object'), 'null leaked into the array');

  // 摆动：实际绘制点相对基准点有偏移，但不超过摆幅
  const sway = fx.createField('snow', 300, 300, seeded(23));
  const s0 = sway[0];
  s0.t = 0;
  s0.phase = 0;
  s0.sway = 20;
  s0.hz = 0.5;
  const x0 = fx.swayX(s0);
  s0.t = 0.5; // 四分之一周期
  const x1 = fx.swayX(s0);
  check('摆动相位变化会改变绘制 x', Math.abs(x1 - x0) > 1, x0 + ' -> ' + x1);
  check('摆幅不超过预设上限', Math.abs(fx.swayX(s0) - s0.x) <= s0.sway + 1e-6, fx.swayX(s0) - s0.x);
  check('雨滴没有摆动（swayX 原样返回 x）', fx.swayX({ type: 'drop', x: 12 }) === 12);
  check('swayX 吃 null 也不炸', fx.swayX(null) === 0);
}

/* ================= 6. 颜色：花瓣掺主题色，别的档位不掺 ================= */
{
  check('parseHex 认 #rgb 与 #rrggbb', JSON.stringify(fx.parseHex('#abc')) === JSON.stringify([170, 187, 204]) && fx.parseHex('#6c5ce7')[0] === 108);
  check('parseHex 认不带 # 的写法', fx.parseHex('6c5ce7')[1] === 92);
  check('parseHex 对脏值返回 null', fx.parseHex('') === null && fx.parseHex('#12') === null && fx.parseHex(null) === null && fx.parseHex('#gggggg') === null);
  check('mixHex: t=0 就是前者，t=1 就是后者', fx.mixHex('#000000', '#ffffff', 0) === '#000000' && fx.mixHex('#000000', '#ffffff', 1) === '#ffffff');
  check('mixHex: t 越界会夹住', fx.mixHex('#000000', '#ffffff', 5) === '#ffffff' && fx.mixHex('#000000', '#ffffff', -3) === '#000000');
  check('mixHex: 一半就是中灰附近', fx.mixHex('#000000', '#ffffff', 0.5) === '#808080', fx.mixHex('#000000', '#ffffff', 0.5));
  const p1 = fx.petalColor('#6c5ce7');
  const p2 = fx.petalColor('#cc3636');
  check('petalColor 输出合法十六进制', /^#[0-9a-f]{6}$/i.test(p1), p1);
  check('不同主题色 → 不同花瓣色（跟着主题走）', p1 !== p2, p1 + ' / ' + p2);
  check('花瓣仍然是粉色系（红分量最高）', fx.parseHex(p1)[0] > fx.parseHex(p1)[1] && fx.parseHex(p1)[0] > fx.parseHex(p1)[2], p1);
  check('不传主题色也不崩，落到默认粉', fx.petalColor(undefined) === fx.petalColor('#6c5ce7') || /^#[0-9a-f]{6}$/i.test(fx.petalColor(undefined)), fx.petalColor(undefined));
  check('内层色比外层浅（有层次）', fx.parseHex(fx.petalInnerColor('#1a7f4b'))[1] > fx.parseHex(fx.petalColor('#1a7f4b'))[1]);
}

/* ================= 7. 渲染侧的三条性能纪律 ================= */
{
  check('设备像素比夹在 2 以内（4K@200% 不会白烧 4 倍显存）', /Math\.min\(2,\s*Math\.max\(1,\s*window\.devicePixelRatio/.test(WEATHER), 'dpr not capped');
  check('页面不可见就停 rAF（最小化到托盘不许满速跑）', /document\.hidden/.test(WEATHER) && /visibilitychange/.test(WEATHER), 'no visibility pause');
  check('系统「减少动态效果」时只画一帧', /prefers-reduced-motion/.test(WEATHER), 'reduced motion ignored');
  check('卸载时取消 rAF 并摘监听（不摘就是内存泄漏）', /cancelAnimationFrame/.test(WEATHER) && /removeEventListener\('visibilitychange'/.test(WEATHER), 'cleanup missing');
  check('窗口尺寸变化会重建画布', /addEventListener\('resize'/.test(WEATHER) && /cv\.width =/.test(WEATHER), 'no resize handling');
  check('关闭档位时连 canvas 都不挂', /if \(!isAnimated\(kind\)\) return null/.test(WEATHER), 'empty canvas still mounted');
  check('画布不吃鼠标事件（否则整页点不动）', /pointer-events:\s*none/.test(CSS) && /\.weather-layer/.test(CSS), 'pointer-events missing');
  check('画布层次在内容之上、antd 弹窗之下（z-index 1）', /\.weather-layer\s*\{[^}]*z-index:\s*1/.test(CSS), 'z-index wrong');
}

/* ================= 8. 四处接线（少一处就是「存了但没生效」） ================= */
{
  check('main.js 有默认值且是关', /weatherFx:\s*'none'/.test(MAIN), 'default missing');
  check('ipc-settings 白名单放行 weatherFx（不放行 = 存不进去）', /'weatherFx'/.test(IPC_SETTINGS), 'not in allowed list');
  check('publicSettings 用 resolveKind 收口（不是裸取旧值）', /resolveWeatherKind\(settings\.weatherFx\)/.test(HELPERS), 'no normalization');
  check('mockApi 默认值有 weatherFx（预览里要能复现）', /weatherFx:\s*'none'/.test(MOCK), 'mock default missing');
  check('mockApi init 回执带 weatherFx（踩坑 #100：漏了就是"选了没反应"）', /weatherFx:\s*settings\.weatherFx/.test(MOCK), 'init reply missing key');
  check('App.tsx 真的挂了 WeatherLayer 并传当前档位', /<WeatherLayer kind=\{/.test(APP) && /boot\.settings\.weatherFx/.test(APP), 'layer not mounted');
  check('App.tsx 把主题色传下去（花瓣要掺色）', /primary=\{skin\.primary\}/.test(APP), 'theme color not passed');
}

/** ---------- 汇总 ---------- */
let pass = 0;
for (const r of results) {
  if (r.ok) pass++;
  console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '   -> ' + r.extra));
}
console.log('');
console.log('  ' + pass + '/' + results.length + ' passed');
// 只用 exitCode 不 process.exit：stdout 是管道时同步退出会截掉上面几行
process.exitCode = pass === results.length && results.length > 0 ? 0 : 1;
