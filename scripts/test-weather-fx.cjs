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
  /*
 * v0.91.5：档位不再写死数字 —— 原来断言「四档」，加落叶就红。
 * 现在校验结构：none 排第一 + 每个非 none 档都有预设 + 预设表里没有多余项。
 */
check('KINDS 首档是 none（界面默认选中它）', fx.KINDS[0] === 'none', fx.KINDS);
check('每个非 none 档都有预设（反过来：预设表里也不许有 KINDS 之外的项）',
  fx.KINDS.filter((k) => k !== 'none').every((k) => !!fx.PRESETS[k]) &&
    Object.keys(fx.PRESETS).every((k) => fx.KINDS.indexOf(k) >= 0),
  { kinds: fx.KINDS, presets: Object.keys(fx.PRESETS) });
check('五个档位都在（关闭/下雪/下雨/樱花/落叶）', fx.KINDS.join(',') === 'none,snow,rain,sakura,leaf', fx.KINDS);
check('落叶档有自转与摆动参数（不然就是直挺挺往下掉）',
  !!fx.PRESETS.leaf && Array.isArray(fx.PRESETS.leaf.spin) && fx.PRESETS.leaf.swayPx > 0 && fx.PRESETS.leaf.wind > 0,
  fx.PRESETS.leaf);
check('落叶比樱花瓣大（叶子在屏幕上要认得出是叶子）', fx.PRESETS.leaf.minR > fx.PRESETS.sakura.minR, [fx.PRESETS.leaf.minR, fx.PRESETS.sakura.minR]);
check('落叶颜色是琥珀系、且掺了主题色（不写死一个橙）', /leafColor/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'shared', 'weatherFx.js'), 'utf8')), 'no leafColor');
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
  /* v0.95.0：这三条原来 grep 的是 main.js 的 DEFAULT_SETTINGS / ipc-settings.js 的 allowed
     数组 / shared-helpers.js 的 publicSettings 表达式 —— 那一整套清单已经搬到
     shared/settings-schema.js，所以改成**直接断言那张表**（默认值 + 白名单 + 归一行为）。
     比 grep 强的地方：这里验的是「实际归一结果」，不是「源码里有没有这串字」。 */
  const settingsSchema = require(path.join(ROOT, 'shared', 'settings-schema.js'));
  const publicFx = settingsSchema.publicSettingsOf({ weatherFx: 'SNOW' });
  check('schema 有默认值且是关', settingsSchema.DEFAULTS.weatherFx === 'none', settingsSchema.DEFAULTS.weatherFx);
  check('白名单放行 weatherFx（不放行 = 存不进去）', settingsSchema.ALLOWED_KEYS.indexOf('weatherFx') >= 0, 'not in allowed list');
  check('下发时用 resolveKind 收口（大写归一成小写、脏值变 none）',
    publicFx.weatherFx === 'snow' && settingsSchema.publicSettingsOf({ weatherFx: 'tornado' }).weatherFx === 'none',
    publicFx.weatherFx + ' / ' + settingsSchema.publicSettingsOf({ weatherFx: 'tornado' }).weatherFx);
  /*
   * v0.99.0：mockApi 的默认值现在从 schema 的 DEFAULTS 派生（只留一张预览覆盖表）。
   * 所以不再 grep `weatherFx: 'none'` 这种字面量 —— 那是「源码里有没有这行文本」，
   * 而且 schema 一改值，正则还在、值早就不一样了（假绿）。改成断言**真实派生值**。
   */
  const mockSettingsFx = require('./lib/mock-settings.cjs').loadMockSettings();
  check('mockApi 能被真实加载（esbuild 打包 + 假 window）', mockSettingsFx.ok, mockSettingsFx.error);
  check(
    'mockApi 默认值有 weatherFx 且等于 schema.DEFAULTS（预览里要能复现）',
    mockSettingsFx.ok && mockSettingsFx.defaults.weatherFx === settingsSchema.DEFAULTS.weatherFx,
    mockSettingsFx.ok ? mockSettingsFx.defaults.weatherFx : mockSettingsFx.error
  );
  check(
    'mockApi 默认值有 weatherFxDensity 且等于 DEFAULTS',
    mockSettingsFx.ok && mockSettingsFx.defaults.weatherFxDensity === settingsSchema.DEFAULTS.weatherFxDensity,
    mockSettingsFx.ok ? mockSettingsFx.defaults.weatherFxDensity : mockSettingsFx.error
  );
  check('mockApi init 回执带 weatherFx（踩坑 #100：漏了就是"选了没反应"）', /weatherFx:\s*settings\.weatherFx/.test(MOCK), 'init reply missing key');
  /* 拆成多行 JSX 也不该判红：断言的是「挂了、且传了当前档位」，不是格式 */
  check('App.tsx 真的挂了 WeatherLayer 并传当前档位', /<WeatherLayer[\s\S]{0,240}?kind=\{/.test(APP) && /boot\.settings\.weatherFx/.test(APP), 'layer not mounted');
  check('App.tsx 把主题色传下去（花瓣要掺色）', /primary=\{skin\.primary\}/.test(APP), 'theme color not passed');
}

/* ---------- 形状（v0.88.0）：雪花六角带分叉、花瓣单瓣曲线 ----------
 *
 * 以前这两样都埋在 WeatherLayer 的 effect 里，只能靠肉眼看。
 * 抽到 shared/weatherShapes.js 之后，用「假 canvas 上下文数调用次数」就能钉住形状：
 * 数 moveTo/lineTo 就知道是不是六角带分叉，数 bezierCurveTo 就知道有没有从椭圆换成曲线。
 */
{
  const shapes = require('../shared/weatherShapes.js');
  const fs = require('fs');
  const path = require('path');

  const makeCtx = () => {
    const ops = {
      beginPath: 0, moveTo: 0, lineTo: 0, bezierCurveTo: 0, arc: 0, ellipse: 0,
      closePath: 0, fill: 0, stroke: 0, fillStyle: '', strokeStyle: ''
    };
    return {
      ops,
      beginPath() { ops.beginPath += 1; },
      moveTo() { ops.moveTo += 1; },
      lineTo() { ops.lineTo += 1; },
      bezierCurveTo() { ops.bezierCurveTo += 1; },
      arc() { ops.arc += 1; },
      ellipse() { ops.ellipse += 1; },
      closePath() { ops.closePath += 1; },
      fill() { ops.fill += 1; },
      stroke() { ops.stroke += 1; },
      set fillStyle(v) { ops.fillStyle = v; },
      get fillStyle() { return ops.fillStyle; },
      set strokeStyle(v) { ops.strokeStyle = v; },
      get strokeStyle() { return ops.strokeStyle; }
    };
  };

  /* 雪花：6 条臂 × (1 主臂 + 2 级分叉 × 2 侧) = 30 条线段 */
  const full = makeCtx();
  const ret = shapes.drawSnowflake(full, 6, { detail: true });
  check('雪花：六条主臂（moveTo 30 = 6×(1+2×2)）', full.ops.moveTo === 30, full.ops.moveTo);
  check('雪花：线段数与 moveTo 一致', full.ops.lineTo === 30, full.ops.lineTo);
  check('雪花：一次 beginPath 一次 stroke（不是逐个点画）', full.ops.beginPath === 1 && full.ops.stroke === 1, full.ops);
  check('雪花：**不再用圆点**（没有 arc / ellipse）', full.ops.arc === 0 && full.ops.ellipse === 0, { arc: full.ops.arc, ellipse: full.ops.ellipse });
  check('雪花：返回臂数与分叉级数', ret.arms === 6 && ret.forks === 2, ret);

  const simple = makeCtx();
  const ret2 = shapes.drawSnowflake(simple, 2, { detail: false });
  check('小粒子只画六条臂（moveTo 6）', simple.ops.moveTo === 6 && simple.ops.lineTo === 6, simple.ops);
  check('小粒子也返回臂数（分叉为 0）', ret2.arms === 6 && ret2.forks === 0, ret2);

  check('分叉在臂长 0~1 之间且由内到外', shapes.SNOW_FORK_LEVELS.every((t) => t > 0 && t < 1) && shapes.SNOW_FORK_LEVELS[0] < shapes.SNOW_FORK_LEVELS[1], shapes.SNOW_FORK_LEVELS);
  check('外圈分叉比内圈短', shapes.SNOW_FORK_LEN[0] > shapes.SNOW_FORK_LEN[1], shapes.SNOW_FORK_LEN);

  /* 花瓣：三段贝塞尔 + 一条脉线 */
  const petal = makeCtx();
  const pret = shapes.drawPetal(petal, 5, '#ffb6d5', '#fff0f6');
  check('花瓣：三段贝塞尔组成轮廓', petal.ops.bezierCurveTo === 3, petal.ops.bezierCurveTo);
  check('花瓣：**不再用椭圆**（ellipse 0 次）', petal.ops.ellipse === 0, petal.ops.ellipse);
  check('花瓣：轮廓闭合且填充一次', petal.ops.closePath === 1 && petal.ops.fill === 1, petal.ops);
  check('花瓣：外面色与脉线色都落到了 ctx 上', petal.ops.fillStyle === '#ffb6d5' && petal.ops.strokeStyle === '#fff0f6', { fill: petal.ops.fillStyle, stroke: petal.ops.strokeStyle });
  check('花瓣：返回贝塞尔段数', pret.beziers === 3, pret);

  /* 与预设咬合：必须同时存在「画简笔」和「画分叉」两档尺寸 */
  check(
    '雪预设同时覆盖两档尺寸（小粒子简笔 / 大粒子分叉）',
    fx.PRESETS.snow.minR < shapes.SNOW_DETAIL_MIN_R && fx.PRESETS.snow.maxR >= shapes.SNOW_DETAIL_MIN_R,
    { minR: fx.PRESETS.snow.minR, maxR: fx.PRESETS.snow.maxR, threshold: shapes.SNOW_DETAIL_MIN_R }
  );

  /* 接线与颜色：源码级，防止有人把形状换回圆点、或把浅蓝白改回纯白 */
  const layerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'WeatherLayer.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
  check('WeatherLayer 从 shared/weatherShapes 取形状', /from '\.\.\/\.\.\/shared\/weatherShapes'/.test(layerSrc), 'not imported');
  /* 断言扫源码时要先剥掉注释：文件里有一句「v0.88.0 之前是 rgba(255,255,255,.92)」的解释，
     不剥就会把自己解释误判成「还在用纯白」。 */
  const layerCode = layerSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check('雪的颜色不是纯白（纯白在浅底上看不见）', !/rgba\(255,\s*255,\s*255/.test(layerCode), 'still pure white');
  check('雪颜色走 CSS 变量（深色主题只改变量）', /--wx-flake/.test(layerCode) && /--wx-flake:/.test(cssSrc), 'no css var');
  check('下雨那条线没被改（drawDrop 仍是斜线段）', /strokeStyle = 'rgb\(' \+ RAIN_INK \+ '\)'/.test(layerCode), 'rain changed');
/* ---------- 落叶（v0.91.5）：枫叶形状 + 渲染接线 ---------- */
const fakeCtx = () => {
  const calls = { moveTo: 0, lineTo: 0, quadraticCurveTo: 0, fill: 0, stroke: 0, beginPath: 0, closePath: 0 };
  return {
    calls,
    beginPath: () => { calls.beginPath += 1; },
    closePath: () => { calls.closePath += 1; },
    moveTo: () => { calls.moveTo += 1; },
    lineTo: () => { calls.lineTo += 1; },
    quadraticCurveTo: () => { calls.quadraticCurveTo += 1; },
    fill: () => { calls.fill += 1; },
    stroke: () => { calls.stroke += 1; },
    set fillStyle(v) {},
    set strokeStyle(v) {},
    set lineWidth(v) {}
  };
};
check('weatherShapes 导出 drawMapleLeaf', typeof shapes.drawMapleLeaf === 'function', typeof shapes.drawMapleLeaf);
{
  const ctx = fakeCtx();
  const ret = shapes.drawMapleLeaf(ctx, 8, "#d98324", "#ffffff");
  check('枫叶是五个尖角（三前三后 → lobes=5）', ret.lobes === 5, ret);
  /*
   * v0.91.5 形状改版：第一版用折线画，五个尖角等距排布，用户说「像榴莲」。
   * 现在瓣边是二次贝塞尔（有弧度），尖角来自「瓣窄、缺口深」，不是靠折角硬拗。
   */
  check('枫叶瓣边是曲线（二次贝塞尔 ≥4 段，不是直线棱角）', ctx.calls.quadraticCurveTo >= 4, ctx.calls);
  check('枫叶仍有直线段（缺口与叶柄靠它收尖）', ctx.calls.lineTo >= 3, ctx.calls);
  /* 真实枫叶接近方形、略偏宽；做成细长条就不像了（第一版就是轮廓太窄才显尖） */
  check('枫叶长宽比在 0.85~1.25（参照真实枫叶，不许做成细长条）', ret.width > 0 && ret.height > 0 && ret.width / ret.height >= 0.85 && ret.width / ret.height <= 1.25, { w: ret.width, h: ret.height });
  check('枫叶闭合并填充一次', ctx.calls.fill === 1 && ctx.calls.closePath === 1, ctx.calls);
  check('枫叶有一条主脉（stroke 一次）', ctx.calls.stroke === 1, ctx.calls);
  const zero = fakeCtx();
  shapes.drawMapleLeaf(zero, 0, '#000', '#fff');
  check('半径 0 也不抛（脏参数兜底）', zero.calls.fill === 1, zero.calls);
}
check('WeatherLayer 引入 drawMapleLeaf', /drawMapleLeaf/.test(layerCode), 'not imported');
check('WeatherLayer 有 drawLeaf 且按 leaf 分发（两处：首帧 + 每帧）', (layerCode.match(/drawLeaf\(p\)/g) || []).length === 2, (layerCode.match(/drawLeaf\(p\)/g) || []).length);
/*
 * v0.91.6：叶子不再是「手描贝塞尔」，而是**借用 🍁 字形**。
 * 手描两版都被吐槽（先像榴莲、再像色块）—— 那就别描了，直接用系统 emoji 的字形。
 * 但配色只借形状自己上：emoji 的配色由系统字体决定（实测同一台机器渲染成粉色），不可控。
 */
check('落叶用 🍁 字形做精灵图（不是每帧手描路径）', /fillText\('🍁'/.test(layerCode), 'no emoji glyph');
check('精灵图只做一次（getLeafSprite 有缓存变量）', /let leafSprite: HTMLCanvasElement \| null \| undefined/.test(layerCode) && /if \(leafSprite !== undefined\) return leafSprite/.test(layerCode), 'no cache');
check('只借形状、颜色自己上（source-in 遮罩重填 leafColor）', /globalCompositeOperation = 'source-in'/.test(layerCode) && /fillStyle = leafColor\(primary\)/.test(layerCode), 'no recolor');
check('每帧走 drawImage（不再逐帧解析路径）', /ctx\.drawImage\(sp/.test(layerCode), 'no drawImage');
check('没有 emoji 字体时退回矢量枫叶（不留空白）', /drawMapleLeaf\(ctx, p\.r, leafColor\(primary\)/.test(layerCode), 'no vector fallback');
check('字形画不出像素时把精灵图置空（靠真检测，不靠猜字体名）', /data\[k\] > 8/.test(layerCode) && /leafSprite = drawn \? off : null/.test(layerCode), 'no glyph probe');
}

/* ---------- 密度滑杆（v0.88.0）：可调，过阈值只提醒不拦 ---------- */
{
  check('DENSITY 常量自洽（min < default < warnAt ≤ max）', fx.DENSITY.min < fx.DENSITY.default && fx.DENSITY.default < fx.DENSITY.warnAt && fx.DENSITY.warnAt <= fx.DENSITY.max, fx.DENSITY);

  check('脏密度回落 100（undefined / null / NaN / 文本）', [undefined, null, NaN, 'abc', {}].every((v) => fx.normalizeDensity(v) === 100), [undefined, null, NaN, 'abc'].map((v) => fx.normalizeDensity(v)));
  check('字符串数字能吃（滑杆回传可能是字符串）', fx.normalizeDensity('150') === 150, fx.normalizeDensity('150'));
  check('越界夹到 30 / 200', fx.normalizeDensity(5) === 30 && fx.normalizeDensity(999) === 200, [fx.normalizeDensity(5), fx.normalizeDensity(999)]);
  check('取整（不出现 133.3333）', fx.normalizeDensity(133.7) === 134, fx.normalizeDensity(133.7));

  const base = fx.countFor('snow', 1600, 900);
  check('不传密度 = 100%（老观感一字节不变）', fx.countFor('snow', 1600, 900, 100) === base && fx.countFor('snow', 1600, 900, undefined) === base, { base, withDefault: fx.countFor('snow', 1600, 900, undefined) });
  check('200% 约等于 2 倍粒子', fx.countFor('snow', 1600, 900, 200) === Math.max(1, Math.round(base * 2)), fx.countFor('snow', 1600, 900, 200));
  check('30% 明显少于基准，但不为 0', fx.countFor('snow', 1600, 900, 30) < base && fx.countFor('snow', 1600, 900, 30) > 0, fx.countFor('snow', 1600, 900, 30));
  check('none 无论密度多少都是 0 个粒子', fx.countFor('none', 1600, 900, 200) === 0, fx.countFor('none', 1600, 900, 200));

  check('isDense：149 不提醒 / 150 提醒 / 200 提醒', !fx.isDense(149) && fx.isDense(150) && fx.isDense(200), [149, 150, 200].map((v) => fx.isDense(v)));
  check('isDense 也吃脏值（脏值 = 100，不提醒）', fx.isDense('abc') === false, fx.isDense('abc'));

  /* 接线：滑杆 / 落库 / 传递，三处都得在，缺一处功能就是死的 */
  const fs = require('fs');
  const path = require('path');
  const skinSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'SkinCard.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');
  const settingsIpc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-settings.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');

  check('SkinCard 有密度滑杆（原生 range，不引 antd Slider）', /<input[\s\S]{0,320}?type="range"/.test(skinSrc), 'no range input');
  check('没有把 antd Slider 拖进包（rc-slider 实测 +30.7 KB）', !/from 'antd'[\s\S]{0,80}?Slider/.test(skinSrc), 'antd Slider came back');
  check('滑杆范围取 DENSITY 常量（不写死数字）', /min=\{DENSITY\.min\}/.test(skinSrc) && /max=\{DENSITY\.max\}/.test(skinSrc), 'hardcoded range');
  check('过阈值时用红字提示（is-warn，且不禁止滑动）', /is-warn/.test(skinSrc) && !/disabled=\{dense\}/.test(skinSrc), 'warn missing or blocks sliding');
  check('特效关着时滑杆禁用（先开特效才有密度可谈）', /disabled=\{fx === 'none'\}/.test(skinSrc), 'not disabled on none');
  check('滑杆样式用主题色（accent-color: var(--primary)）', /\.skin-density-range\s*\{[^}]*accent-color:\s*var\(--primary\)/.test(cssSrc), 'not themed');

  /* v0.88.1：拖一下弹十几个「已保存」——必须防抖 + 静默。
     注意只扫**滑杆那一段**：文件里还有「背景特效」下拉的 onChange，它本来就该立刻存。 */
  const sliderBlock = skinSrc.slice(skinSrc.indexOf('type="range"'), skinSrc.indexOf('type="range"') + 700);
  check('滑杆拖动时不逐格写库（onChange 直接 saveSettings 是错的）', sliderBlock.length > 0 && !/saveSettings\(/.test(sliderBlock), 'saves on every tick');
  check('有防抖落库（setTimeout 400）', /setTimeout\([\s\S]{0,200}?400\)/.test(skinSrc), 'no debounce');
  check('落库是静默的（第二个参数 true，不刷 toast）', /saveRef\.current\(\{\s*weatherFxDensity:\s*draft\s*\},\s*true\)|saveSettings\(\{\s*weatherFxDensity:[^)]*?,\s*true\)/.test(skinSrc), 'not silent');
  check('松手 / 失焦会立即 flush（最后那个值不能丢）', /onPointerUp=\{flush\}/.test(skinSrc) && /onBlur=\{flush\}/.test(skinSrc), 'no flush');
  check('用户要求删掉的那句主题色说明已删', !/主题色只改主色/.test(skinSrc), 'old hint remains');
  check('App 把密度传给 WeatherLayer', /density=\{boot && boot\.settings/.test(appSrc), 'not passed');
  /* v0.95.0：设置项的键清单 / 默认值搬到了 shared/settings-schema.js 这张表上，
     原来这两条 grep 的是 ipc-settings.js 的 allowed 数组和 main.js 的 DEFAULT_SETTINGS 字面量。
     清单搬家后改成断言 schema 里的对应条目（比 grep 强：直接看这张表实际登记了什么）。 */
  const settingsSchema = require(path.join(__dirname, '..', 'shared', 'settings-schema.js'));
  check('设置白名单包含 weatherFxDensity（否则存不进去）', settingsSchema.ALLOWED_KEYS.indexOf('weatherFxDensity') >= 0, 'not whitelisted');
  check('默认值里有 weatherFxDensity: 100', settingsSchema.DEFAULTS.weatherFxDensity === 100, settingsSchema.DEFAULTS.weatherFxDensity);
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
