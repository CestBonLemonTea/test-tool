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
check('默认时长 8000', DEFAULT_DURATION_MS === 8000, DEFAULT_DURATION_MS);

/* ============================================================
 * 2. 基本行为：默认值 / 归一化
 * ============================================================ */
dismissTip();
const id1 = showTip({ content: '第一条' });
check('showTip 返回 id', typeof id1 === 'string' && id1.length > 0, id1);
check('无 DOM 也能调（栈里已经有 1 条）', getTips().length === 1, getTips().length);
check('content 原样保留', getTips()[0].content === '第一条', getTips()[0].content);
check('type 默认 info', getTips()[0].type === 'info', getTips()[0].type);
check('durationMs 默认 8000（生效值）', getTips()[0].durationMs === 8000, getTips()[0].durationMs);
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

  /* ---------- 汇总（run-unit 按 "X/Y passed" 判分，别改成中文） ---------- */
  const failed = results.filter((r) => !r.ok);
  console.log('===== 通用提示条（TipBar）测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
