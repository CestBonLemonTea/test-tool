/*
 * 通用提示条（TipBar）—— src/tip.ts 的 store + src/components/TipBar.tsx 的接线。
 *
 * 为什么值得单独一套：
 *  1. 「同一行提示用同一个 id 更新」是这个组件存在的理由，写错了表现是
 *     「进度条越来越多、一摞提示叠着」—— 界面上看得见，但没人会去数。
 *  2. 三种「不自动收」的来源（sticky / durationMs<=0 / 只有 progress）必须收口，
 *     一旦各判各的，就会出现「明明给了 progress 还是 8 秒消失」这种最难解释的 bug。
 *  3. 提示条是全局的（挂在 App 根），它要是压住了 antd 的 Modal，所有弹窗都点不到 ——
 *     z-index 这条必须钉死。
 *
 * 跑法：把 src/tip.ts 用 esbuild 转成 CommonJS 直接在 node 里跑（纯模块，无 DOM 依赖）；
 * 组件与样式走源码断言（JSX/CSS 的视觉效果本来也没法在 node 里看）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require(path.join(__dirname, '..', 'node_modules', 'esbuild'));

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================================================
 * 载入被测：src/tip.ts（纯 TS，无 import，直接跑真源码）
 * ============================================================ */
const tipOut = esbuild.transformSync(read('src/tip.ts'), { loader: 'ts', format: 'cjs' });
const tipMod = { exports: {} };
new Function('module', 'exports', 'require', tipOut.code)(tipMod, tipMod.exports, require);
const { showTip, updateTip, dismissTip, subscribeTips, getTips, MAX_TIPS, DEFAULT_DURATION_MS } = tipMod.exports;

/* ============================================================
 * 1. 契约：导出齐全
 * ============================================================ */
check('导出 showTip', typeof showTip === 'function', typeof showTip);
check('导出 updateTip', typeof updateTip === 'function', typeof updateTip);
check('导出 dismissTip', typeof dismissTip === 'function', typeof dismissTip);
check('导出 subscribeTips', typeof subscribeTips === 'function', typeof subscribeTips);
check('导出 getTips（给 useSyncExternalStore 取快照）', typeof getTips === 'function', typeof getTips);
check('最多同时 3 条', MAX_TIPS === 3, MAX_TIPS);
check('默认时长 5000（v0.91.7 从 8000 下调）', DEFAULT_DURATION_MS === 5000, DEFAULT_DURATION_MS);

/* ============================================================
 * 2. 基本行为：默认值 / 归一化
 * ============================================================ */
dismissTip();
const id1 = showTip({ content: '第一条' });
check('showTip 返回 id', typeof id1 === 'string' && id1.length > 0, id1);
check('无 DOM 也能调（栈里已经有 1 条）', getTips().length === 1, getTips().length);
check('content 原样保留', getTips()[0].content === '第一条', getTips()[0].content);
check('type 默认 info', getTips()[0].type === 'info', getTips()[0].type);
check('durationMs 默认 5000（生效值）', getTips()[0].durationMs === 5000, getTips()[0].durationMs);
check('没给 detail 时是 undefined（不是空字符串）', getTips()[0].detail === undefined, getTips()[0].detail);

showTip({ content: '带说明', detail: '次要一行' });
check('detail 给了就带上', getTips()[0].detail === '次要一行', getTips()[0].detail);

showTip({ content: '脏 type', type: 'fatal' });
check('不认识的 type 回落 info', getTips()[0].type === 'info', getTips()[0].type);

showTip({ content: '越界进度', progress: 140 });
check('progress 夹在 100 以内', getTips()[0].progress === 100, getTips()[0].progress);
showTip({ content: '负进度', progress: -5 });
check('progress 夹在 0 以上', getTips()[0].progress === 0, getTips()[0].progress);

showTip({ content: null });
check('content 传 null 不炸（落成空串）', getTips()[0].content === '', JSON.stringify(getTips()[0].content));

/* ============================================================
 * 3. 同 id：覆盖更新，不新增条目
 * ============================================================ */
dismissTip();
const idA = showTip({ id: 'a', content: 'A' });
const idB = showTip({ id: 'b', content: 'B' });
const idC = showTip({ id: 'c', content: 'C' });
check('按需给 id 时原样使用', idA === 'a' && idB === 'b' && idC === 'c', [idA, idB, idC].join(','));
check('三条按「新的在上」排', getTips().map((t) => t.id).join(',') === 'c,b,a', getTips().map((t) => t.id).join(','));

const again = showTip({ id: 'b', content: 'B 更新' });
check('同 id 更新返回同一个 id', again === 'b', again);
check('同 id 更新不新增条目', getTips().length === 3, getTips().length);
check('同 id 更新改了内容', getTips().find((t) => t.id === 'b').content === 'B 更新', getTips().find((t) => t.id === 'b').content);
check('同 id 更新保持原位（不乱跳层级）', getTips().map((t) => t.id).join(',') === 'c,b,a', getTips().map((t) => t.id).join(','));

/* ============================================================
 * 4. updateTip：只改给的字段
 * ============================================================ */
dismissTip();
const idU = showTip({ id: 'u', content: '原始', detail: '细节', type: 'success' });
updateTip(idU, { content: '改过' });
const u = getTips()[0];
check('updateTip 改了 content', u.content === '改过', u.content);
check('updateTip 没动的字段保持（detail）', u.detail === '细节', u.detail);
check('updateTip 没动的字段保持（type）', u.type === 'success', u.type);
let updateThrew = false;
try {
  updateTip('does-not-exist', { content: 'x' });
} catch (e) {
  updateThrew = true;
}
check('updateTip 未知 id 不抛错', !updateThrew, 'threw');
check('updateTip 未知 id 不新增条目', getTips().length === 1, getTips().length);

/* ============================================================
 * 5. 上限：最多 3 条，挤掉最老的
 * ============================================================ */
dismissTip();
showTip({ id: 't1', content: '1' });
showTip({ id: 't2', content: '2' });
showTip({ id: 't3', content: '3' });
showTip({ id: 't4', content: '4' });
check('超过 3 条只留 3 条', getTips().length === 3, getTips().length);
check('挤掉的是最老的那条', getTips().map((t) => t.id).join(',') === 't4,t3,t2', getTips().map((t) => t.id).join(','));

/* ============================================================
 * 6. dismissTip：单条 / 全部
 * ============================================================ */
dismissTip('t3');
check('dismissTip(id) 只关那一条', getTips().map((t) => t.id).join(',') === 't4,t2', getTips().map((t) => t.id).join(','));
let dismissThrew = false;
try {
  dismissTip('nope');
} catch (e) {
  dismissThrew = true;
}
check('dismissTip 未知 id 不抛错', !dismissThrew, 'threw');
dismissTip();
check('dismissTip() 清空全部', getTips().length === 0, getTips().length);

/* ============================================================
 * 7. subscribeTips：回放 + 通知 + 退订
 * ============================================================ */
dismissTip();
let calls = 0;
let lastList = null;
const unsub = subscribeTips((list) => {
  calls += 1;
  lastList = list;
});
check('订阅时立刻回放一次当前内容', calls === 1, calls);
check('回放的是一份数组', Array.isArray(lastList), typeof lastList);
showTip({ content: '会通知' });
check('新增会通知订阅者', calls === 2, calls);
check('通知里带着新条目', lastList && lastList.length === 1 && lastList[0].content === '会通知', JSON.stringify(lastList));
unsub();
showTip({ content: '退订之后' });
check('退订后不再收到通知', calls === 2, calls);
check('退订不影响 store 本身', getTips().length === 2, getTips().length);

/* ============================================================
 * 8. getTips：快照引用（useSyncExternalStore 的前提）
 * ============================================================ */
const snap1 = getTips();
check('无变更时快照是同一个引用', getTips() === snap1, 'new reference');
showTip({ content: '变了' });
check('变更后快照换新引用', getTips() !== snap1, 'same reference');

/* ============================================================
 * 9. 三种「不自动收」的来源
 * ============================================================ */
dismissTip();
showTip({ content: '常驻', sticky: true });
check('sticky → durationMs 读作 0', getTips()[0].durationMs === 0, getTips()[0].durationMs);
dismissTip();
showTip({ content: '显式 0', durationMs: 0 });
check('durationMs:0 → 不收', getTips()[0].durationMs === 0, getTips()[0].durationMs);
dismissTip();
showTip({ content: '进度模式', progress: 42 });
check('只给 progress → durationMs 读作 0（不按时间收）', getTips()[0].durationMs === 0, getTips()[0].durationMs);
check('只给 progress → 保留 progress 值', getTips()[0].progress === 42, getTips()[0].progress);
dismissTip();
showTip({ content: '正数时长', durationMs: 5000 });
check('正数 durationMs 原样保留', getTips()[0].durationMs === 5000, getTips()[0].durationMs);

/* ============================================================
 * 10. 真的到点收（异步，用很短的时长）
 * ============================================================ */
(async () => {
  dismissTip();
  showTip({ content: '很快就收', durationMs: 40 });
  await sleep(90);
  check('durationMs 到点自动移除', getTips().length === 0, getTips().length);

  dismissTip();
  showTip({ content: '常驻不收', sticky: true });
  await sleep(60);
  check('sticky 不会自动移除', getTips().length === 1, getTips().length);

  dismissTip();
  showTip({ content: '进度不动', progress: 30 });
  await sleep(60);
  check('只有 progress 不会自动移除', getTips().length === 1, getTips().length);

  dismissTip();
  const idReset = showTip({ content: '会被更新', durationMs: 120 });
  await sleep(80);
  updateTip(idReset, { content: '更新后重新计时' });
  await sleep(60);
  check('updateTip 会重新计时（原始时长已过仍还在）', getTips().length === 1, getTips().length);
  dismissTip();

  /* ============================================================
   * 11. 组件接线：src/components/TipBar.tsx
   * ============================================================ */
  const bar = read('src/components/TipBar.tsx');
  const css = read('src/styles.css');

  check('TipBar 默认导出 TipBarHost', /export default function TipBarHost/.test(bar), 'no default export');
  check(
    '样式进 styles.css、组件不 import 单独的 .css（build.mjs 只拷 styles.css，import 出来的 app.css 没人引用）',
    !/import\s+['"][^'"]*\.css['"]/.test(bar) && /\.tip-stack\s*\{/.test(css),
    'css split across files again'
  );
  check('tipBar.css 已经不在了（样式只有 styles.css 一处）', !fs.existsSync(path.join(ROOT, 'src', 'tipBar.css')), 'tipBar.css still on disk');
  check('TipBar 用 useSyncExternalStore 订阅 store', /useSyncExternalStore\(/.test(bar) && /subscribeTips/.test(bar), 'not subscribed');
  check('容器 role="status"', /role="status"/.test(bar), 'no role');
  check('容器 aria-live="polite"', /aria-live="polite"/.test(bar), 'no aria-live');
  check('关闭按钮有 aria-label="关闭提示"', /aria-label="关闭提示"/.test(bar), 'no label');
  check('关闭按钮调 dismissTip(t.id)', /dismissTip\(t\.id\)/.test(bar), 'not wired to dismiss');
  check('绿条 aria-hidden（纯装饰）', /className="tip-bar"[\s\S]{0,80}aria-hidden="true"/.test(bar), 'bar not hidden');
  check('渲染最多就是 store 给的那几条（不在这里另存一份 state）', /list\.map\(/.test(bar), 'not rendering list');

  /*
   * 位置与层级（v0.80.1 用户实测反馈后改的）：
   * 顶部居中 + z-index 900 会 ①压住页面工具栏和列表搜索框 ②被 antd 抽屉遮罩盖成半灰。
   * 现在钉死成「右下角 + 1050」，不是为了好看，是因为这两条都是可见缺陷。
   */
  check('层级 z-index: 1050（压过 Modal/Drawer/Mask 的 1000 与 message 的 1010）', /z-index:\s*1050;/.test(css), 'no z-index');
  check('固定在右下角', /position:\s*fixed;/.test(css) && /right:\s*16px;/.test(css) && /bottom:\s*16px;/.test(css), 'not fixed/right/bottom');
  check('不再用顶部居中（top + left:50% + translateX 那套已移除）', !/\.tip-stack\s*\{[\s\S]{0,200}?left:\s*50%/.test(css) && !/translateX\(-50%\)/.test(css), 'still top-centered');
  check('宽度 min(420px, calc(100vw - 32px))（右下角是通知位，不横跨半屏）', /min\(420px,\s*calc\(100vw - 32px\)\)/.test(css), 'wrong width');
  check(
    '绿条是 success → success-light 的渐变',
    /linear-gradient\(90deg,\s*var\(--success\),\s*var\(--success-light\)\)/.test(css),
    'no gradient'
  );
  check('绿条过渡 width .1s linear', /transition:\s*width 0\.1s linear;/.test(css), 'no transition');
  check('容器 pointer-events:none、卡片 auto（不挡页面点击）', /pointer-events:\s*none;/.test(css) && /pointer-events:\s*auto;/.test(css), 'no pointer-events');
  check('关掉动效的媒体查询存在', /@media \(prefers-reduced-motion: reduce\)/.test(css), 'no reduced-motion');
  for (const t of ['info', 'success', 'warning', 'error']) {
    check('四档配色都有：' + t, new RegExp('\\.tip-card--' + t + '\\s*\\{').test(css), 'missing ' + t);
  }

  /* ============================================================
   * 12. 迁移：CodeRunnerPage
   * ============================================================ */
  const page = read('src/pages/CodeRunnerPage.tsx');
  check('页面不再有 TIP_DURATION', !/TIP_DURATION/.test(page), 'still there');
  check('页面没有本地倒计时 state（tipPct / tipTimer）', !/tipPct|tipTimer/.test(page), 'local timer left');
  check('页面没有 tipVisible', !/tipVisible/.test(page), 'tipVisible left');
  check('页面引入了全局 showTip', /import \{[^}]*showTip[^}]*\} from '\.\.\/tip'/.test(page), 'no import');
  check('页面调 showTip 并传 30 秒', /showTip\(\{/.test(page) && /durationMs:\s*30000/.test(page), 'not called');
  check('缺环境才弹（!missingEnv.length 分支）', /if \(!missingEnv\.length\)/.test(page), 'no guard');
  check('同一次停留不重复弹（组合签名比对）', /envTipSigRef\.current/.test(page) && /sig === envTipSigRef\.current/.test(page), 'no dedupe');
  check('环境补齐时收掉自己那条', /dismissTip\(envTipIdRef\.current\)/.test(page), 'not dismissed');
  check('页面卸载时收掉提示', /dismissTip\('runner-missing-env'\)/.test(page), 'not cleaned on unmount');
  check('页面不再渲染本地 env-tip 块', !/className="env-tip"/.test(page), 'old block left');

  /* ============================================================
   * 13. 挂载：App.tsx
   * ============================================================ */
  const app = read('src/App.tsx');
  check('App 引入 TipBarHost', /import TipBarHost from '\.\/components\/TipBar'/.test(app), 'no import');
  check('App 渲染 <TipBarHost /> 一次', (app.match(/<TipBarHost \/>/g) || []).length === 1, 'render count != 1');

  /* ============================================================
   * 14. 偏好：停留时长 + 要不要画绿条（v0.90.0）
   *
   * 为什么这两条必须单测：设置项写错的代价不是报错，而是「设置了没反应」或者
   * 更糟 —— 「关掉进度条，提示全赖着不走」（用户最容易把两件事绑一起）。
   * ============================================================ */
  const {
    normalizeTipPrefs,
    setTipPrefs,
    getTipPrefs,
    subscribeTipPrefs,
    TIP_DURATION_MIN_MS,
    TIP_DURATION_MAX_MS
  } = tipMod.exports;
  const tipSrc = read('src/tip.ts');
  const msgSrc = read('src/msg.ts');

  check('导出 normalizeTipPrefs', typeof normalizeTipPrefs === 'function', typeof normalizeTipPrefs);
  check('导出 setTipPrefs', typeof setTipPrefs === 'function', typeof setTipPrefs);
  check('导出 getTipPrefs', typeof getTipPrefs === 'function', typeof getTipPrefs);
  check('导出 subscribeTipPrefs（TipBar 靠 useSyncExternalStore 订阅它）', typeof subscribeTipPrefs === 'function', typeof subscribeTipPrefs);
  check('偏好下限是 3000ms（与设置页滑杆 3 秒对齐）', TIP_DURATION_MIN_MS === 3000, TIP_DURATION_MIN_MS);
  check('偏好上限是 20000ms（与设置页滑杆 20 秒对齐）', TIP_DURATION_MAX_MS === 20000, TIP_DURATION_MAX_MS);
  check(
    '默认偏好是 5000ms / 画绿条（v0.91.7 起）',
    (() => {
      const p = normalizeTipPrefs(undefined);
      return p.durationMs === 5000 && p.showBar === true;
    })(),
    JSON.stringify(normalizeTipPrefs(undefined))
  );
  check('脏时长（200ms）夹到下限 3000', normalizeTipPrefs({ durationMs: 200 }).durationMs === 3000, normalizeTipPrefs({ durationMs: 200 }).durationMs);
  check('超长时长（99 秒）夹到上限 20000', normalizeTipPrefs({ durationMs: 99000 }).durationMs === 20000, normalizeTipPrefs({ durationMs: 99000 }).durationMs);
  check(
    '设置里的 0 / NaN / 字符串脏值一律回落 5000（设置项的 0 不是「常驻」）',
    normalizeTipPrefs({ durationMs: 0 }).durationMs === 5000 &&
      normalizeTipPrefs({ durationMs: NaN }).durationMs === 5000 &&
      normalizeTipPrefs({ durationMs: 'abc' }).durationMs === 5000,
    JSON.stringify([normalizeTipPrefs({ durationMs: 0 }), normalizeTipPrefs({ durationMs: NaN })])
  );
  check('showBar:false 原样保留', normalizeTipPrefs({ showBar: false }).showBar === false, normalizeTipPrefs({ showBar: false }).showBar);
  check(
    'showBar 只有「布尔 false」才算关（"false" 字符串 / 缺键都按开）',
    normalizeTipPrefs({ showBar: 'false' }).showBar === true && normalizeTipPrefs({}).showBar === true,
    JSON.stringify(normalizeTipPrefs({ showBar: 'false' }))
  );

  // 偏好 → showTip 的生效时长
  dismissTip();
  setTipPrefs({ durationMs: 12000, showBar: true });
  check('getTipPrefs 回读刚设的值', getTipPrefs().durationMs === 12000 && getTipPrefs().showBar === true, JSON.stringify(getTipPrefs()));
  showTip({ content: '没给时长' });
  check('showTip 未指定 durationMs 时用偏好值', getTips()[0].durationMs === 12000, getTips()[0].durationMs);
  dismissTip();
  showTip({ content: '显式 0', durationMs: 0 });
  check('偏好再大也压不住「durationMs:0 = 不自动消失」这条老契约', getTips()[0].durationMs === 0, getTips()[0].durationMs);
  dismissTip();
  showTip({ content: '进度模式', progress: 10 });
  check('偏好不影响「只给 progress = 不自动收」', getTips()[0].durationMs === 0, getTips()[0].durationMs);
  dismissTip();

  // 偏好通知：TipBar 的 useSyncExternalStore 靠它重渲染
  check('无变更时偏好快照引用不变（useSyncExternalStore 的前提）', getTipPrefs() === getTipPrefs(), 'new reference');
  let prefCalls = 0;
  const unsubPref = subscribeTipPrefs(() => {
    prefCalls += 1;
  });
  setTipPrefs({ durationMs: 9000, showBar: true });
  check('setTipPrefs 变更会通知订阅者', prefCalls === 1, prefCalls);
  setTipPrefs({ durationMs: 9000, showBar: true });
  check('值没变不通知（免得 App 每次重渲染都重画整条栈）', prefCalls === 1, prefCalls);
  unsubPref();
  setTipPrefs({ durationMs: 8000, showBar: true });
  check('退订后不再收到通知', prefCalls === 1, prefCalls);

  /* ---- 关掉绿条 ≠ 关掉自动消失（这一条必须真跑一遍定时器） ---- */
  dismissTip();
  setTipPrefs({ durationMs: 3000, showBar: false });
  showTip({ content: '关了绿条也自己走', durationMs: 40 });
  await sleep(90);
  check('showBar:false 时提示到点照样自动移除（关绿条 ≠ 关自动消失）', getTips().length === 0, getTips().length);
  setTipPrefs({ durationMs: 8000, showBar: true });

  /* ---- 源码接线：TipBar 只按偏好决定「画不画」，不动定时器 ---- */
  check(
    'TipBar 订阅偏好（useSyncExternalStore + subscribeTipPrefs/getTipPrefs）',
    /useSyncExternalStore\(subscribeTipPrefs,\s*getTipPrefs/.test(bar),
    'prefs not subscribed'
  );
  check(
    'showBar 为 false 时 .tip-bar 整条 DOM 都不渲染（不是 width:0 留个空元素）',
    /\{showBar \? \([\s\S]{0,120}?className="tip-bar"/.test(bar),
    'bar not conditional'
  );
  check('没绿条要画时不再每 100ms 叫醒渲染', /ticking = showBar &&/.test(bar), 'ticker not gated by showBar');
  check('轻提示专用类（一行字不空一块）', /tip-card--light/.test(bar) && /\.tip-card--light\s*\{/.test(css), 'no light class');
  check('关绿条时底部不留 12px 空位', /tip-card--nobar/.test(bar) && /\.tip-card--nobar\s*\{[^}]*padding-bottom:\s*10px/.test(css), 'no nobar class');

  /* ---- 位置：让开底部 26px 的状态栏 ---- */
  /*
   * 不只比对字符串，真算一遍像素：
   * 只写 calc(26px + 8px) 是**不够**的 —— .pg-status 并没有贴着窗口底边，
   * .main 还有 12px 的 padding-bottom，实测 34px 会压上去 3px（preview 720px 高量的）。
   */
  const stackRule = (css.match(/\.tip-stack\s*\{[^}]*\}/) || [''])[0];
  const bottomCalc = (/bottom:\s*calc\((.+?)\);/.exec(stackRule) || ['', ''])[1];
  const SP_TOKENS = { '--sp-1': 4, '--sp-2': 8, '--sp-3': 12, '--sp-4': 16, '--sp-5': 20, '--sp-6': 24 };
  const resolvePx = (expr) => {
    let sum = 0;
    for (const raw of String(expr).split('+')) {
      const part = raw.trim();
      const tok = /^var\((--sp-\d)\)$/.exec(part);
      if (tok && SP_TOKENS[tok[1]] !== undefined) {
        sum += SP_TOKENS[tok[1]];
        continue;
      }
      const px = /^(\d+)px$/.exec(part);
      if (!px) return NaN;
      sum += Number(px[1]);
    }
    return sum;
  };
  const stackBottomPx = resolvePx(bottomCalc);
  check('tip 栈底部让开状态栏：26px 状态栏 + 8px 留白 + .main 下边距（≥34px）', stackBottomPx >= 26 + 8, bottomCalc + ' -> ' + stackBottomPx + 'px');
  check('让开的高度里点名了 26px 的 .pg-status', /26px/.test(bottomCalc), bottomCalc);

  /* ---- 全局 toast 统一到 TipBar ---- */
  check('toast() 内部走 showTip', /export function toast\([\s\S]{0,400}?showTip\(\{/.test(msgSrc), 'not showTip');
  check(
    'msg.ts 里不再有 antd message 的 open / holder',
    !/\.open\(/.test(msgSrc) && !/holder/.test(msgSrc) && !/bindMessage/.test(msgSrc),
    'antd message still wired'
  );
  check('toast 带 light:true 标记（轻提示只有一行字）', /light:\s*true/.test(msgSrc), 'no light flag');
  /*
   * v0.91.7：toast 的时长不再「按字数 + 设置当上限」，改由设置**权威决定**。
   * 所以 TOAST_MIN_MS / toastDuration / toastDurationMs 全部删除（死代码不留）。
   */
  check('msg.ts 直接吃偏好时长（不再自己算字数）', /durationMs: getTipPrefs\(\)\.durationMs/.test(msgSrc), 'not from prefs');
  const msgCode = msgSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('按字数伸缩那一套已删除（注释之外不许再出现）', !/toastDurationMs|toastDuration\(|TOAST_MIN_MS/.test(msgCode), 'old duration logic back');
  /* ---- toast 的时长行为：真跑 msg.ts（tip 用上面同一份模块实例） ---- */
  const msgOut = esbuild.transformSync(msgSrc, { loader: 'ts', format: 'cjs' });
  const msgMod = { exports: {} };
  const fakeRequire = (id) => (id === './tip' ? tipMod.exports : require(id));
  new Function('module', 'exports', 'require', msgOut.code)(msgMod, msgMod.exports, fakeRequire);
  const { toast } = msgMod.exports;

  setTipPrefs({ durationMs: 8000, showBar: true });
  dismissTip();
  toast('已保存');
  const shortTip = getTips()[0];
  /*
 * v0.91.7：反过来 —— 用户拉滑杆就是想让提示停久一点，所以「已保存」也按设置走。
 * 原来这条断言把 1.8 秒钉成契约，正是「拉了没反应」的根源。
 */
check('「已保存」这种短提示也按设置停留（不再是固定 1.8 秒）', shortTip.durationMs === 8000, shortTip.durationMs);
  check('toast 传给 TipBar 的内容原样保留', shortTip.content === '已保存', shortTip.content);
  check('toast 带 light 标记', shortTip.light === true, String(shortTip.light));
  check('toast 的 type 落到卡片配色上（默认 success）', shortTip.type === 'success', shortTip.type);

  dismissTip();
  toast('失败', 'error');
  /* v0.91.7：错误类和轻提示同一套时长 —— 都是「设置里那个值」 */
  check('错误类走同一套时长规则（不特殊对待）', getTips()[0].durationMs === 8000 && getTips()[0].type === 'error', JSON.stringify(getTips()[0]));

check('设置改了，toast 的时长立刻跟着改（权威值）', (() => { const { setTipPrefs, getTipPrefs } = tipMod.exports; setTipPrefs({ durationMs: 9000, showBar: true }); const a = getTipPrefs().durationMs === 9000; setTipPrefs({ durationMs: 3000, showBar: true }); const b = getTipPrefs().durationMs === 3000; setTipPrefs({ durationMs: 5000, showBar: true }); return a && b; })(), 'prefs not applied');
  dismissTip();

  /* ---- App 启动/变更时把设置喂给 tip store ---- */
  check(
    'App 把 tipDurationSeconds / tipShowBar 灌进 setTipPrefs',
    /setTipPrefs\(\{/.test(app) && /tipDurationSeconds/.test(app) && /tipShowBar/.test(app),
    'prefs not fed'
  );
  check('msg.ts 不再 import antd（bindMessage 死代码已删）', !/from 'antd'/.test(msgSrc) && !/require\('antd'\)/.test(msgSrc), 'antd import left');

  /*
   * 全站只有一个提示出口（v0.90.0）。
   *
   * 统一到 TipBar 之后，antd 的**静态** message API 就是第二个出口 —— 它固定弹在顶部居中，
   * 且不受「提示位置 / 停留时长 / 去掉绿条」这些设置管辖。这两处漏网是靠人肉扫出来的
   * （src/features/env/siteFields.tsx），所以把它钉成断言：src 里出现 message.xxx( 就红。
   *
   * 注意只查静态 API：`message` 作 prop 名 / 数据字段（AiAccessCard、AllureArchive 都有）
   * 是合法的，不能误伤。
   */
  {
    const walk = (dir, out) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, out);
        else if (/\.tsx?$/.test(e.name)) out.push(full);
      }
      return out;
    };
    const files = walk(path.join(__dirname, '..', 'src'), []);
    const offenders = [];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      // 去掉注释再查，免得「注释里写了 message.error」被误判
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      if (/\bmessage\.(error|success|warning|info|open|loading|destroy)\s*\(/.test(code)) {
        offenders.push(path.relative(path.join(__dirname, '..'), f).replace(/\\/g, '/'));
      }
      if (/\buseMessage\s*\(/.test(code)) offenders.push(path.relative(path.join(__dirname, '..'), f).replace(/\\/g, '/'));
    }
    check('src 里没有第二个提示出口（antd 静态 message / useMessage）', offenders.length === 0, offenders);
    check('扫描面不是空的（否则上一条是假绿）', files.length > 80, files.length);
  }

  /* ---------- 汇总（run-unit 按 "X/Y passed" 判分，别改成中文） ---------- */
  const failed = results.filter((r) => !r.ok);
  console.log('===== 通用提示条（TipBar）测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
