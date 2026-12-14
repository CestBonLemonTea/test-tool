/*
 * test-scroll-snap.cjs —— 详情内容区「滚动位置对齐整像素」（v1.3.2）
 *
 * 病根不是性能，是**行高天生带小数**：字号 13px × 行高倍数 1.6 = 20.8px，内容总高
 * 因此不是整数。滚轮一格一格滚时浏览器把每格累加进 scrollTop，于是它长期停在
 * .8 / .4 上，重绘时被四舍五入 —— 肉眼看到「偶尔蹦一下」。逐格滚最明显，一甩到底反而不明显。
 *
 * 这个套件守三件事：
 *   1. src/scrollSnap.ts 的行为（真跑：esbuild 转 CJS + 假元素 + 假 rAF）；
 *   2. 三个滚动容器都挂上了（modal 正文 / 内嵌正文 / 抽屉正文往上找祖先）；
 *   3. 反向：不许用 scroll-behavior / scroll-snap 那种「改落点」的手段冒充修复。
 *
 * 只用 process.exitCode（process.exit 会截断管道输出，runner 会判「零断言」）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(p, 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log('  PASS  ' + name);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log('  FAIL  ' + name + (detail === undefined ? '' : '  -> ' + JSON.stringify(detail)));
  }
}

/* 去掉注释再断言：仓库里注释经常把「反例」也写进去，全文匹配会假红 */
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
}

/* ---------------- 1. 真跑 scrollSnap.ts ---------------- */

const SNAP = path.join(ROOT, 'src', 'scrollSnap.ts');
check('src/scrollSnap.ts 存在', fs.existsSync(SNAP));

let mod = { exports: {} };
if (fs.existsSync(SNAP)) {
  const { code: js } = esbuild.transformSync(read(SNAP), {
    loader: 'ts',
    format: 'cjs',
    target: 'node18',
    charset: 'utf8'
  });
  /* 它 import 了 react 的两个 hook：给一个极小的桩，保证纯函数部分能真跑 */
  const fakeReact = {
    useEffect() {},
    useRef(init) {
      return { current: init === undefined ? null : init };
    }
  };
  new Function('require', 'module', 'exports', js)((id) => {
    if (id === 'react') return fakeReact;
    throw new Error('scrollSnap.ts 只该依赖 react，不该 require：' + id);
  }, mod, mod.exports);
}

const { attachPixelScroll, attachNearestScroller } = mod.exports || {};

/** 假滚动容器：只实现被测代码用到的那几个面 */
function mkEl(opts) {
  const o = opts || {};
  const listeners = Object.create(null);
  const el = {
    scrollTop: o.scrollTop || 0,
    scrollHeight: o.scrollHeight === undefined ? 1000 : o.scrollHeight,
    clientHeight: o.clientHeight === undefined ? 400 : o.clientHeight,
    parentElement: o.parentElement || null,
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    fire(type) {
      for (const fn of (listeners[type] || []).slice()) fn({ type });
    },
    count(type) {
      return (listeners[type] || []).length;
    }
  };
  return el;
}

/* 把 rAF 变成可控队列：调用一次 flush 才执行回调，测试不必等真帧 */
let rafQueue = [];
global.requestAnimationFrame = (fn) => {
  rafQueue.push(fn);
  return rafQueue.length;
};
global.cancelAnimationFrame = () => {};
const flushRaf = () => {
  const q = rafQueue;
  rafQueue = [];
  for (const fn of q) fn();
};

if (typeof attachPixelScroll === 'function') {
  /* a) 小数 scrollTop 被拉回整数 */
  {
    const el = mkEl({ scrollTop: 120.8 });
    const off = attachPixelScroll(el);
    el.fire('scroll');
    flushRaf();
    check('小数 scrollTop（120.8）在滚动后被对齐到整数', el.scrollTop === 121, el.scrollTop);
    off();
  }

  /* b) 已经整数就不写（避免和惯性滚动打架） */
  {
    const el = mkEl({ scrollTop: 120 });
    const off = attachPixelScroll(el);
    let writes = 0;
    Object.defineProperty(el, 'scrollTop', {
      get: () => 120,
      set: (v) => {
        writes += 1;
      }
    });
    el.fire('scroll');
    flushRaf();
    check('已经是整数时不再写 scrollTop（不会自己触发自己）', writes === 0, writes);
    off();
  }

  /* c) 差 0.04px 属于噪声，不写 */
  {
    const el = mkEl({ scrollTop: 120 });
    let writes = 0;
    Object.defineProperty(el, 'scrollTop', {
      get: () => 120.04,
      set: () => {
        writes += 1;
      }
    });
    const off = attachPixelScroll(el);
    el.fire('scroll');
    flushRaf();
    check('差 0.04px 的噪声不写回（容差生效）', writes === 0, writes);
    off();
  }

  /* d) 一次滚动只排一次 rAF（别把 rAF 当 scroll 句柄用） */
  {
    const el = mkEl({ scrollTop: 10.6 });
    const off = attachPixelScroll(el);
    rafQueue = [];
    el.fire('scroll');
    el.fire('scroll');
    el.fire('scroll');
    check('连续 3 次 scroll 只排 1 个 rAF（没有事件风暴）', rafQueue.length === 1, rafQueue.length);
    flushRaf();
    check('flush 后落成整数 11', el.scrollTop === 11, el.scrollTop);
    off();
  }

  /* e) unref：解绑后不再监听 */
  {
    const el = mkEl({ scrollTop: 1.5 });
    const off = attachPixelScroll(el);
    off();
    check('unbind 把 scroll 监听摘干净（不留内存泄漏）', el.count('scroll') === 0, el.count('scroll'));
  }

  /* f) 空值不抛 */
  {
    let threw = null;
    try {
      attachPixelScroll(null)();
      attachPixelScroll(undefined)();
    } catch (e) {
      threw = String(e && e.message);
    }
    check('传 null / undefined 不抛（条件渲染时安全）', threw === null, threw);
  }
} else {
  check('scrollSnap.ts 导出了 attachPixelScroll', false, 'missing export');
}

/* ---------------- 2. attachNearestScroller 往上找滚动祖先 ---------------- */
if (typeof attachNearestScroller === 'function') {
  const outerBody = mkEl({ scrollHeight: 2000, clientHeight: 500 });
  const midWrap = mkEl({ parentElement: outerBody });
  const leaf = mkEl({ parentElement: midWrap });
  const styles = new Map();
  styles.set(outerBody, { overflowY: 'auto' });
  styles.set(midWrap, { overflowY: 'visible' });
  styles.set(leaf, { overflowY: 'visible' });
  global.getComputedStyle = (el) => styles.get(el) || { overflowY: 'visible' };

  const off = attachNearestScroller(leaf);
  check('挂到「真正在滚的那个祖先」上（antd Drawer body 这种情况）', outerBody.count('scroll') === 1, outerBody.count('scroll'));
  check('中间那层 overflow:visible 的包层没有被当成滚动容器', midWrap.count('scroll') === 0, midWrap.count('scroll'));
  off();
  check('解绑也解对了人', outerBody.count('scroll') === 0, outerBody.count('scroll'));

  /* 没有可滚祖先 -> 静默不挂 */
  const lonely = mkEl({});
  styles.set(lonely, { overflowY: 'visible' });
  let threw = null;
  try {
    attachNearestScroller(lonely)();
  } catch (e) {
    threw = String(e && e.message);
  }
  check('一路到顶都没有滚动容器时不抛', threw === null, threw);
} else {
  check('scrollSnap.ts 导出了 attachNearestScroller', false, 'missing export');
}

/* ---------------- 3. 接线：三个滚动容器都挂上了 ---------------- */
const detailSrc = read(path.join(ROOT, 'src', 'components', 'RecordDetail.tsx'));
const detailCode = code(detailSrc);

check('RecordDetail 引入了 scrollSnap（不是各写一份）', /from '\.\.\/scrollSnap'/.test(detailCode));
check('弹窗正文挂上了 ref', /className="record-detail-window-body" ref=\{scrollRef\}/.test(detailCode));
check('内嵌正文（分栏详情）挂上了 ref', /className="detail-inline-body" ref=\{scrollRef\}/.test(detailCode));
check('抽屉分支包了一层并往上找滚动祖先', /ref=\{drawerBodyRef\}/.test(detailCode) && /attachNearestScroller\(drawerBodyRef\.current\)/.test(detailCode));
check('换记录时重新挂（抽屉那条的依赖里有 recordId）', /\[recordId\]\)/.test(detailCode));

/* ---------------- 4. 反向：不许用「改落点」的手段冒充修复 ---------------- */
const snapSrc = read(SNAP);
const snapCode = code(snapSrc);
check('没有用 scroll-behavior 冒充（它管的是滚到哪，不是停在 .8 上）', !/scroll-behavior/.test(snapCode));
check('没有用 scroll-snap-type（会把用户手动滚的位置吸到某些点，手感更差）', !/scroll-snap/.test(snapCode));
check('对齐用的是 Math.round + 容差，不是硬写 0', /Math\.round/.test(snapCode) && /EPS/.test(snapCode));
check('监听是 passive 的（不挡滚动线程）', /passive:\s*true/.test(snapCode));

/* ---------------- 5. v1.3.3：详情里只留一条滚动条 ---------------- */
/*
 * 病：详情正文自己滚，里面的代码块（请求 Schema / 参数 JSON）又各带
 * `max-height:260px; overflow:auto`，窗口窄时右侧同时站着两三条滚动条。
 *
 * 契约：三种外壳里的代码块一律 maxHeight='none'，高度交给外层正文统一滚；
 * 超长内容由 CodeBlock 自己的 400 行折叠兜底。任何一处又写回固定高度就算回归。
 */
const jsonToggleSrc = code(read(path.join(ROOT, 'src', 'components', 'JsonTableToggle.tsx')));
const detailCssSrc = read(path.join(ROOT, 'src', 'styles', '03-pages.css'));

check(
  'JsonTableToggle 收 maxHeight 属性（默认 260，详情页可覆盖）',
  /maxHeight\?: number \| string/.test(jsonToggleSrc) && /DEFAULT_MAX_HEIGHT = 260/.test(jsonToggleSrc)
);
check(
  'JsonTableToggle 内部不再写死 260（三处 CodeBlock 都走属性）',
  !/maxHeight=\{260\}/.test(jsonToggleSrc)
);
check(
  '详情把 JsonTableToggle 的 maxHeight 传成 none',
  /<JsonTableToggle[^>]*maxHeight="none"/.test(detailCode),
  'detail still caps inner json block'
);
check(
  '详情的代码字段改用 CodeBlock + maxHeight="none"（顺手拿到复制/折叠）',
  /return <CodeBlock code=\{String\(raw\)\} maxHeight="none" collapseAt=\{DETAIL_COLLAPSE_AT\} \/>/.test(detailCode),
  'code field still uses raw .code-block'
);
check(
  'CSS 兜住仍用裸 .code-block 的分支（三种外壳全覆盖）',
  /\.record-detail-window-body \.code-block,[\s\S]{0,200}\.detail-inline-body \.code-block,[\s\S]{0,200}\.record-detail-drawer \.code-block \{[\s\S]{0,120}max-height: none;[\s\S]{0,80}overflow: visible;/.test(
    detailCssSrc
  ),
  'no drawer-scoped .code-block override'
);
check(
  '抽屉包层带 record-detail-drawer 类（否则那条作用域没有对象）',
  /className="record-detail-drawer"/.test(detailCode)
);

/* ---------------- 6. v1.3.4：关掉限高之后必须换成「按行折」 ---------------- */
/*
 * 病：v1.3.3 把 maxHeight 关成 none 之后，折叠只剩 CodeBlock 的 400 行这一道门槛 ——
 * 95 行的 JSON 整段铺开，用户问「以前会折叠，现在去哪了」。
 *
 * 契约：折叠改成「按行数」且阈值可由调用方指定；详情页用 DETAIL_COLLAPSE_AT（20 行），
 * 依然不产生内部滚动条。谁把 maxHeight 又写回数字，或者把 collapseAt 漏传，都算回归。
 */
const codeBlockSrc = code(read(path.join(ROOT, 'src', 'components', 'CodeBlock.tsx')));
check(
  'CodeBlock 收 collapseAt 属性（默认仍是 400 行）',
  /collapseAt\?: number/.test(codeBlockSrc) && /const COLLAPSE_AT = 400;/.test(codeBlockSrc)
);
check(
  'CodeBlock 的折叠判据用 limit 而不是写死 COLLAPSE_AT',
  /totalLines > limit/.test(codeBlockSrc) && /limitTokens\(tokens, limit\)/.test(codeBlockSrc),
  'still hard-coded 400'
);
check(
  'collapseAt 传 0/负数/非数字时回落默认（不会折成 0 行）',
  /!isFinite\(n\) \|\| n <= 0\) return COLLAPSE_AT/.test(codeBlockSrc),
  'no fallback for bad collapseAt'
);
check(
  '详情页的折叠阈值是常量且落在 8..40 行之间',
  (function () {
    const m = detailCode.match(/const DETAIL_COLLAPSE_AT = (\d+);/);
    if (!m) return false;
    const n = Number(m[1]);
    return n >= 8 && n <= 40;
  })(),
  'DETAIL_COLLAPSE_AT missing or out of range'
);
check(
  '详情把 collapseAt 传给 JsonTableToggle（JSON 视图也要折）',
  /<JsonTableToggle[\s\S]{0,220}collapseAt=\{DETAIL_COLLAPSE_AT\}/.test(detailCode),
  'json toggle gets no collapseAt'
);
check(
  'JsonTableToggle 把 collapseAt 透传给三处 CodeBlock（含 paramTable 兜底）',
  (jsonToggleSrc.match(/collapseAt=\{collapseAt\}/g) || []).length >= 3,
  'collapseAt not forwarded'
);
check(
  '详情没有把 maxHeight 又写回数字（内部滚动条不许回来）',
  !/maxHeight=\{\d+\}/.test(detailCode) && !/maxHeight=\{[a-zA-Z]+\}/.test(detailCode),
  'fixed height is back'
);

console.log('');
console.log(pass + '/' + (pass + fail) + ' passed');
process.exitCode = fail ? 1 : 0;
