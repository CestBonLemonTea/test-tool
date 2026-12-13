'use strict';
/**
 * 背景天气特效（v0.79.0）——**纯逻辑，零 DOM、零依赖**。
 *
 * 为什么单独抽一个 shared 模块：
 *   粒子怎么生、怎么走、飘出屏幕从哪边回来，这些是纯算术，
 *   可以在 node 里直接测（scripts/test-weather-fx.cjs）。
 *   画布上那点 drawImage / arc 的调用留在 src/components/WeatherLayer.tsx，
 *   那边只负责「把 given 的坐标画出来」，不再自己发明物理。
 *   （这个项目已经吃过「同一逻辑两份实现」的亏，比如高亮器和生成器各写一份后缀处理。）
 *
 * 为什么参数写死在这里，而不是让界面传一堆数字：
 *   雪 / 雨 / 樱花三档的观感差异靠的是「数量 + 速度 + 尺寸」的组合，
 *   摊到界面上做十根滑杆只会让人调出难看的东西。界面上只有一个下拉：
 *   关闭 / 雪 / 雨 / 樱花。要改观感就改这张表，改完三个场景一起变。
 *
 * 界面取词也从这里拿（KIND_OPTIONS）：常量测试和界面各写一份是两套事实源，
 * 上次「GROOVY_CATEGORIES 测了、抽屉读的是另一个常量」就是这么翻的。
 */

/** 可选值。'none' 必须排第一：它就是「关闭」，界面上默认选中它。 */
const KINDS = ['none', 'snow', 'rain', 'sakura', 'leaf'];

/**
 * 三档预设。
 *
 * count 是**基准数量**，实际按画布面积缩放（见 countFor），
 * 因为 1920 宽的屏和 1280 宽的屏同样的 90 片雪看起来密度完全不同。
 */
const PRESETS = {
  snow: {
    // 雪：比雨慢、比雨大。数量不用多，多了像噪点。
    count: 80,
    /*
     * 半径上限从 3.0 提到 6.0（v0.88.0）：雪花画成六角带分叉之后，
     * 3px 的半径连两条分叉都塞不下，看起来跟圆点没区别。
     * 小的仍是「简笔六角」、大的才画分叉 —— 近处的雪花有形状、远处的还是细密小点，
     * 这本来就是真雪的层次。minR 也从 1.1 提到 1.8，否则线条细到看不见。
     */
    minR: 1.8,
    maxR: 6.0,
    minVy: 14,
    maxVy: 38,
    /** 横向风速（px/s），整场统一，让雪有「一起往一边偏」的感觉 */
    wind: 9,
    /** 每片自己的左右摆幅 / 频率，叠在风速上才有「飘」而不是「斜线」 */
    swayPx: 12,
    swayHz: 0.45,
    alpha: [0.5, 0.92]
  },
  rain: {
    // 雨：三层景深。远层细密慢、近层粗快，落地还要溅一下。
    count: 110,
    layers: [
      { weight: 0.5, len: 9, vy: 520, width: 0.7, alpha: 0.2 },
      { weight: 0.32, len: 16, vy: 760, width: 1.0, alpha: 0.3 },
      { weight: 0.18, len: 26, vy: 1040, width: 1.5, alpha: 0.42 }
    ],
    /** 斜雨的角度：vx/vy，0.12 ≈ 7°，能看出斜但不夸张 */
    slant: 0.12,
    /** 近层落地才溅水花，远层不溅（否则满屏小白点） */
    splashLayer: 2,
    splashLife: 0.32,
    splashR: 7
  },
  sakura: {
    // 樱花：少而慢，转着走。数量一多就变成粉色的雪。
    count: 22,
    minR: 3.2,
    maxR: 6.4,
    minVy: 16,
    maxVy: 30,
    wind: 22,
    swayPx: 26,
    swayHz: 0.28,
    /** 花瓣自转（rad/s），正负都有，不然整齐得像盖章 */
    spin: [0.8, 2.4],
    alpha: [0.55, 0.9]
  },
  leaf: {
    // 落叶：比樱花更少、更大、更快，横着飘得更远（叶子比花瓣重，风一吹是「滑过去」不是「飘下来」）
    count: 16,
    /* v0.91.5：叶子比花瓣大一圈，否则枫叶轮廓在屏幕上糊成一个点 */
    minR: 10,
    maxR: 18,
    minVy: 22,
    maxVy: 46,
    wind: 30,
    swayPx: 34,
    swayHz: 0.22,
    /** 自转比樱花瓣慢：叶子翻转要能看出「正反两面」 */
    spin: [0.5, 1.7],
    alpha: [0.6, 0.95]
  }
};

/** 界面下拉的文案（顺序即显示顺序） */
const KIND_OPTIONS = [
  { value: 'none', label: '关闭' },
  { value: 'snow', label: '下雪' },
  { value: 'rain', label: '下雨' },
  { value: 'sakura', label: '樱花' },
  { value: 'leaf', label: '落叶' }
];

/**
 * 兜住脏值。
 *
 * 老配置 / 手改过的 state 文件里可能出现 'SNOW'、''、null、
 * 甚至以后降级版本删掉的档位。这里一律当「关闭」，
 * 而不是让 canvas 去跑一个不认识的 kind（那会画出一片空白，还查不出为什么）。
 */
function resolveKind(v) {
  if (typeof v !== 'string') return 'none';
  const k = v.trim().toLowerCase();
  return KINDS.indexOf(k) >= 0 ? k : 'none';
}

/** 该档位是否要画东西（'none' 就是不用挂 canvas） */
function isAnimated(kind) {
  return resolveKind(kind) !== 'none';
}

/**
 * 按当前画布尺寸折算数量。
 *
 * 基准点取 1600×900（开发机的窗口尺寸）；缩放开方是为了「大屏多一点、但别翻倍」，
 * 再夹在 [0.6, 1.8] 之间 —— 4K 屏也不至于自己把自己跑卡。
 */
function countFor(kind, width, height, density) {
  const k = resolveKind(kind);
  if (k === 'none') return 0;
  const base = PRESETS[k].count;
  const w = Number(width) > 0 ? Number(width) : 1600;
  const h = Number(height) > 0 ? Number(height) : 900;
  const scale = Math.sqrt((w * h) / (1600 * 900));
  const clamped = Math.min(1.8, Math.max(0.6, scale));
  // 密度（v0.88.0）：用户可调 30%~200%，默认 100%（= 与老版本完全一致）
  const factor = normalizeDensity(density) / 100;
  return Math.max(1, Math.round(base * clamped * factor));
}

/* ============================================================
 * 密度（v0.88.0）
 * ============================================================
 * 背景特效是纯装饰，但粒子多了真的会掉帧（尤其是 4K + 150% 缩放）。
 * 与其一刀切，不如给个滑杆：想要氛围就往右拉，机器吃力就往左拉。
 *
 * 阈值为什么这么定：基准是 80（雪）/ 110（雨，还带落地水花）/ 22（樱花瓣），
 * 再乘屏幕缩放系数（0.6~1.8）。150% 时雨在 1080p 上大约 165 个粒子/帧，
 * 那是「能看出卡」的边缘，所以从 150% 开始红字提醒，而不是禁止拉满。
 */
const DENSITY = {
  min: 30,
  max: 200,
  /** 默认 100 = 与 v0.88.0 之前完全一致（老用户不动就是老观感） */
  default: 100,
  /** 超过它就在界面上红字提醒（不拦，用户自己决定） */
  warnAt: 150
};

/**
 * 密度归一：非数字 / 脏值 → 默认 100；超出范围夹到 [30,200]。
 * **不做小数**：粒子数是整数，滑杆也按整数存，免得设置里出现 133.3333。
 */
function normalizeDensity(v) {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return DENSITY.default;
  return Math.round(Math.min(DENSITY.max, Math.max(DENSITY.min, n)));
}

/** 这个密度要不要红字提醒（≥ 阈值；用户仍然可以这么设） */
function isDense(density) {
  return normalizeDensity(density) >= DENSITY.warnAt;
}

/** 均匀随机；rand 可注入，测试里换成固定序列就得到确定的结果 */
function pick(rand, lo, hi) {
  const r = typeof rand === 'function' ? rand() : Math.random();
  // rand() 返回 1 的极端情况（某些伪随机会）也夹住，否则会越界
  const t = r >= 1 ? 0.999999 : r < 0 ? 0 : r;
  return lo + (hi - lo) * t;
}

/** 从层权重里挑一层（雨用） */
function pickLayer(rand, layers) {
  const r = typeof rand === 'function' ? rand() : Math.random();
  const t = r >= 1 ? 0.999999 : r < 0 ? 0 : r;
  let acc = 0;
  for (let i = 0; i < layers.length; i++) {
    acc += layers[i].weight;
    if (t < acc) return i;
  }
  return layers.length - 1;
}

/** 生一只粒子（对外不直接用，但测试要能单独造） */
function makeParticle(kind, width, height, rand, layerIndex) {
  const k = resolveKind(kind);
  const p = PRESETS[k];
  if (!p) return null;

  if (k === 'rain') {
    const li = typeof layerIndex === 'number' ? layerIndex : pickLayer(rand, p.layers);
    const layer = p.layers[li];
    return {
      type: 'drop',
      layer: li,
      x: pick(rand, -width * 0.1, width * 1.1),
      // 起始 y 铺满整屏（不是全从顶上开始），否则一打开是「一块空白天花板往下砸」
      y: pick(rand, -height * 0.1, height),
      vy: layer.vy * pick(rand, 0.92, 1.08),
      len: layer.len * pick(rand, 0.85, 1.15),
      w: layer.width,
      alpha: layer.alpha * pick(rand, 0.85, 1.15)
    };
  }

  if (k === 'sakura' || k === 'leaf') {
    return {
      type: k === 'leaf' ? 'leaf' : 'petal',
      x: pick(rand, 0, width),
      y: pick(rand, -height * 0.1, height),
      vy: pick(rand, p.minVy, p.maxVy),
      r: pick(rand, p.minR, p.maxR),
      alpha: pick(rand, p.alpha[0], p.alpha[1]),
      /** 摆动相位 / 频率 / 幅度，逐只有别 */
      phase: pick(rand, 0, Math.PI * 2),
      hz: p.swayHz * pick(rand, 0.7, 1.3),
      sway: p.swayPx * pick(rand, 0.6, 1.4),
      /** 自转角 & 角速度：rot 决定「侧着还是正着」，spin 决定转多快 */
      rot: pick(rand, 0, Math.PI * 2),
      spin: pick(rand, p.spin[0], p.spin[1]) * (rand && rand() < 0.5 ? -1 : 1),
      t: 0
    };
  }

  // snow（兜底也走这条：resolveKind 已经把未知值变成 none，这里只可能是 snow）
  return {
    type: 'flake',
    x: pick(rand, 0, width),
    y: pick(rand, -height * 0.1, height),
    vy: pick(rand, p.minVy, p.maxVy),
    r: pick(rand, p.minR, p.maxR),
    alpha: pick(rand, p.alpha[0], p.alpha[1]),
    phase: pick(rand, 0, Math.PI * 2),
    hz: p.swayHz * pick(rand, 0.7, 1.3),
    sway: p.swayPx * pick(rand, 0.6, 1.4)
  };
}

/**
 * 建一整场。
 *
 * @param {string} kind      'snow' | 'rain' | 'sakura'（其它一律当关闭，返回 []）
 * @param {number} width     画布逻辑宽（CSS px，**不是** devicePixelRatio 后的物理宽）
 * @param {number} height    画布逻辑高
 * @param {function} [rand]  随机源，默认 Math.random；测试传固定序列
 * @param {number} [density] 密度百分比（30~200，默认 100）；非数字按默认值走
 * @returns {Array}          粒子数组（可为空）
 */
function createField(kind, width, height, rand, density) {
  const k = resolveKind(kind);
  if (k === 'none') return [];
  const w = Number(width) > 0 ? Number(width) : 1600;
  const h = Number(height) > 0 ? Number(height) : 900;
  const n = countFor(k, w, h, density);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = makeParticle(k, w, h, rand);
    if (p) out.push(p);
  }
  return out;
}

/**
 * 时间步长钳制。
 *
 * 切到别的窗口再回来时，rAF 的 dt 可能是好几秒 —— 不钳的话
 * 满屏粒子会一帧跳到底部，看起来像「闪了一下」。
 * 50ms ≈ 20fps，再低就不是动画了。
 */
function clampDt(dt) {
  const v = Number(dt);
  if (!isFinite(v) || v <= 0) return 0;
  return Math.min(0.05, v);
}

/**
 * 走一帧（**原地修改**粒子，返回同一数组）。
 *
 * 为什么原地改：每帧新建几百个对象会让 GC 每秒跑好几次，
 * 在测试工作台这种同时开着长任务窗口的环境里，卡顿会被归因到别处去。
 *
 * @param {Array} field      createField 的返回值
 * @param {number} dt        秒（先过 clampDt）
 * @param {number} width     逻辑宽
 * @param {number} height    逻辑高
 * @param {function} [rand]  随机源（雨滴重生时要重新取 x），默认 Math.random
 * @returns {Array}          同一数组
 */
function stepField(field, dt, width, height, rand) {
  if (!Array.isArray(field) || !field.length) return field;
  const d = clampDt(dt);
  if (!d) return field;
  const w = Number(width) > 0 ? Number(width) : 1600;
  const h = Number(height) > 0 ? Number(height) : 900;

  for (let i = 0; i < field.length; i++) {
    const p = field[i];

    if (p.type === 'drop') {
      p.y += p.vy * d;
      p.x += p.vy * PRESETS.rain.slant * d;
      if (p.y - p.len > h) {
        // 近层落地溅一下：把水花塞进数组尾部（下一帧就开始演）
        if (p.layer === PRESETS.rain.splashLayer) {
          field.push({
            type: 'splash',
            x: p.x,
            y: h - 1,
            r: 0,
            life: PRESETS.rain.splashLife,
            maxLife: PRESETS.rain.splashLife,
            alpha: p.alpha
          });
        }
        // 重新从顶上生一条，x 重新随机
        p.y = -p.len - pick(rand, 0, 40);
        p.x = pick(rand, -w * 0.1, w * 1.1);
      }
      continue;
    }

    if (p.type === 'splash') {
      p.life -= d;
      if (p.life <= 0) {
        // 用 null 占位、最后统一过滤：边遍历边 splice 会漏掉刚被 push 的元素
        field[i] = null;
        continue;
      }
      // 半径随剩余寿命收放：先弹开一点再收
      const t = 1 - p.life / p.maxLife;
      p.r = PRESETS.rain.splashR * Math.sin(t * Math.PI);
      continue;
    }

    // flake / petal 共用：下落 + 正弦摆动
    p.t = (p.t || 0) + d;
    p.y += p.vy * d;
    const windKey = p.type === 'petal' ? 'sakura' : p.type === 'leaf' ? 'leaf' : 'snow';
    p.x += PRESETS[windKey].wind * d;
    if (p.type === 'petal' || p.type === 'leaf') p.rot += p.spin * d;
    // 摆动直接算进「本帧位移」里，不累加到 p.x，避免长时间跑偏
    // （所以舞台坐标 = p.x + sin(...)*sway，见 render 侧）

    if (p.y - (p.r || 0) > h) {
      p.y = -(p.r || 0) - pick(rand, 0, 30);
      p.x = pick(rand, 0, w);
    }
    // 横向绕回：风会一路往右推，飘出右边就从左边进来
    if (p.x > w + 40) p.x = -40;
    else if (p.x < -40) p.x = w + 40;
  }

  // 清掉寿终的水花
  for (let i = field.length - 1; i >= 0; i--) {
    if (!field[i]) field.splice(i, 1);
  }
  return field;
}

/** 摆动后的实际 x（渲染侧要用它，逻辑侧不存，避免累积误差） */
function swayX(p) {
  if (!p || (p.type !== 'flake' && p.type !== 'petal')) return p ? p.x : 0;
  return p.x + Math.sin((p.t || 0) * (p.hz || 0) * Math.PI * 2 + (p.phase || 0)) * (p.sway || 0);
}

/**
 * hex 混色（纯函数）。
 *
 * 只为了「樱花粉里掺一点当前主题色」，让 5 套主题下都不违和。
 * 不做 gamma 校正：这两个颜色明度都高，线性插值的差别肉眼看不出。
 */
function mixHex(a, b, t) {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return typeof a === 'string' && parseHex(a) ? a : '#f4a8bd';
  const k = Math.min(1, Math.max(0, Number(t) || 0));
  const ch = (i) => Math.round(pa[i] + (pb[i] - pa[i]) * k);
  const hx = (n) => (n < 16 ? '0' : '') + n.toString(16);
  return '#' + hx(ch(0)) + hx(ch(1)) + hx(ch(2));
}

/** #rgb / #rrggbb → [r,g,b]；不合法返回 null */
function parseHex(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^#/, '');
  if (s.length === 3) {
    const r = parseInt(s[0] + s[0], 16);
    const g = parseInt(s[1] + s[1], 16);
    const b = parseInt(s[2] + s[2], 16);
    return isFinite(r) && isFinite(g) && isFinite(b) ? [r, g, b] : null;
  }
  if (s.length === 6) {
    const r = parseInt(s.slice(0, 2), 16);
    const g = parseInt(s.slice(2, 4), 16);
    const b = parseInt(s.slice(4, 6), 16);
    return isFinite(r) && isFinite(g) && isFinite(b) ? [r, g, b] : null;
  }
  return null;
}

/**
 * 花瓣主色 = 樱花粉掺一点主题色。
 *
 * 为什么不让花瓣纯跟主题色：樱花是具象东西，绿主题下开绿花只会让人困惑；
 * 为什么又不写死一个粉：那样换主题时花瓣是全场唯一不听话的颜色。
 * 掺 14% 是个折中 —— 肉眼看还是粉，但紫主题下偏紫红、红主题下更红。
 */
function petalColor(primary) {
  return mixHex('#f4a8bd', primary, 0.14);
}

/** 花瓣内侧浅色（叠在花瓣上做层次） */
function petalInnerColor(primary) {
  return mixHex(petalColor(primary), '#ffffff', 0.42);
}

/**
 * 落叶主色 = 琥珀色掺一点主题色（v0.91.5）。
 * 和花瓣同一套思路：具象东西不纯跟主题色（绿主题下不能长绿叶子），
 * 但掺 12% 主题色能保证换主题时它不会变成全场唯一不听话的颜色。
 */
function leafColor(primary) {
  return mixHex('#d98324', primary, 0.12);
}

/** 叶脉浅色 */
function leafInnerColor(primary) {
  return mixHex(leafColor(primary), '#ffffff', 0.38);
}

module.exports = {
  KINDS,
  KIND_OPTIONS,
  PRESETS,
  DENSITY,
  normalizeDensity,
  isDense,
  resolveKind,
  isAnimated,
  countFor,
  createField,
  stepField,
  clampDt,
  swayX,
  mixHex,
  parseHex,
  petalColor,
  petalInnerColor,
  leafColor,
  leafInnerColor
};
