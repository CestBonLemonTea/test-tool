/*
 * 测试执行面板（v0.80）：分栏布局 + 报告摘要 + 行内指标 + 顶部聚合条。
 *
 * 为什么这么测：
 *   归因那句话（「3/5 条失败都是同一个错误」）和通过率、P95 这类数字，全是纯函数算出来的，
 *   只 grep 源码里有没有这个函数名等于没测——阈值差一、把 failed+broken 漏算、把跳过算成失败，
 *   这些错源码看起来都对。所以 shared/runSummary.js 直接 require 进来跑真数据。
 *
 *   界面部分（分栏开关、抽屉退役、空态、重试）没法在 node 里跑 React，
 *   退一步断言「结构必须长这样」，尤其盯两件容易回归的事：
 *     1) 只有 runs 走分栏，别的集合还得是抽屉（开关从集合配置来，不是散落的 if）；
 *     2) 没挂报告 / 解析失败，界面得给出路（选择目录 / 去报告分析 / 重试），不许白屏。
 *
 * 零依赖（只用 node 自带），最后一行打印 `X/Y passed`。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const S = require(path.join(ROOT, 'shared', 'runSummary.js'));
check(
  '依赖 shared/runSummary.js 导出齐全',
  typeof S.isFailed === 'function' &&
    typeof S.errorSignature === 'function' &&
    typeof S.failedCases === 'function' &&
    typeof S.describeFailures === 'function' &&
    typeof S.aggregateRuns === 'function',
  Object.keys(S)
);

/* ============================================================
 * 1. 失败判定：broken 也算挂，skipped 不算
 * ============================================================ */
check('failed 算失败', S.isFailed({ status: 'failed' }) === true);
check('broken 算失败（别漏）', S.isFailed({ status: 'BROKEN' }) === true);
check('skipped 不算失败（跳过是没跑）', S.isFailed({ status: 'skipped' }) === false);
check('passed 不算失败', S.isFailed({ status: 'passed' }) === false);
check('空值不炸', S.isFailed(null) === false && S.isFailed({}) === false);

/* ============================================================
 * 2. 错误指纹：同一类错误要能对上，不同类不能误合并
 * ============================================================ */
const sigA = S.errorSignature('java.lang.NullPointerException: user "张三" id=123 at 0x7ff1');
const sigB = S.errorSignature("java.lang.NullPointerException: user '李四' id=999 at 0x8aa2");
check('同类型报错（不同字面量）指纹相同', sigA === sigB, [sigA, sigB]);
check(
  '指纹抹掉字面量/数字/十六进制',
  sigA.indexOf('张三') < 0 && sigA.indexOf('123') < 0 && sigA.indexOf('0x7ff1') < 0,
  sigA
);
check('不同错误指纹不同', S.errorSignature('连接超时') !== S.errorSignature('断言失败'));
check('多行只取首行', S.errorSignature('第一行\n第二行') === '第一行');
check('空报错指纹是空串', S.errorSignature('') === '' && S.errorSignature(null) === '');

/* ============================================================
 * 3. 失败 top5 + 一句归因
 * ============================================================ */
const many = {
  tests: Array.from({ length: 9 }, (_, i) => ({
    name: 'case-' + i,
    status: i < 6 ? 'failed' : 'passed',
    message: i < 4 ? 'HTTP 500 for request id=' + i : i === 4 ? '断言失败：期望 200 实际 500' : '连接超时',
    suite: 'UserApi'
  }))
};
const top = S.failedCases(many, 5);
check('top5 只取 5 条', top.items.length === 5, top.items.length);
check('失败总数照实报（6 条，不受 top5 截断影响）', top.total === 6, top.total);
check('用例名取 name', top.items[0].name === 'case-0', top.items[0].name);

const noMsgTop = S.failedCases({ tests: [{ name: 'x', status: 'failed' }] }, 5);
check('没写失败信息时给占位文案', /没写失败信息/.test(noMsgTop.items[0].message), noMsgTop.items[0].message);

check('没有失败用例 → 明确说没有', /没有失败/.test(S.describeFailures([]).text));
check('0 条时 focus=none', S.describeFailures([]).focus === 'none');

const single = S.describeFailures([{ name: '登录失败', pattern: 'p', suite: 'Auth' }]);
check('只挂 1 条 → 直接报用例名', single.focus === 'single' && /登录失败/.test(single.text), single.text);

// 同一类错误 3/5（>= 60%）→ 应该归因到错误
const concErr = S.describeFailures([
  { name: 'a', pattern: 'NullPointer', suite: 'A' },
  { name: 'b', pattern: 'NullPointer', suite: 'A' },
  { name: 'c', pattern: 'NullPointer', suite: 'B' },
  { name: 'd', pattern: 'Timeout', suite: 'B' },
  { name: 'e', pattern: 'Timeout', suite: 'C' }
]);
check('3/5 同一错误 → focus=error', concErr.focus === 'error', concErr.focus);
check('归因句带出「同一个错误」和错误骨架', /3\/5/.test(concErr.text) && /NullPointer/.test(concErr.text), concErr.text);

// 有原文时归因句要给人话，不能把分组指纹（<str>/<n> 占位符）摆给用户看
const concMsg = S.describeFailures([
  { name: 'a', pattern: 'Cannot invoke <str> because <str> is null', message: 'Cannot invoke "Response.getStatusCode()" because "response" is null', suite: 'A' },
  { name: 'b', pattern: 'Cannot invoke <str> because <str> is null', message: 'Cannot invoke "Response.getStatusCode()" because "r2" is null', suite: 'A' },
  { name: 'c', pattern: 'Cannot invoke <str> because <str> is null', message: '', suite: 'B' },
  { name: 'd', pattern: 'Timeout', message: 'timed out', suite: 'B' },
  { name: 'e', pattern: 'Timeout', message: 'timed out', suite: 'C' }
]);
check(
  '归因句用真实报错原文，不用 <str> 指纹',
  !/<str>|<n>/.test(concMsg.text) && /getStatusCode/.test(concMsg.text),
  concMsg.text
);

// 错误各不相同但都落在同一个模块 → 归因到 suite
const concSuite = S.describeFailures([
  { name: 'a', pattern: 'E1', suite: 'UserApi' },
  { name: 'b', pattern: 'E2', suite: 'UserApi' },
  { name: 'c', pattern: 'E3', suite: 'UserApi' },
  { name: 'd', pattern: 'E4', suite: 'Other' },
  { name: 'e', pattern: 'E5', suite: 'Other' }
]);
check('错误分散但同模块（3/5 过半）→ focus=suite', concSuite.focus === 'suite', concSuite.focus);
check('归因句带出模块名', /UserApi/.test(concSuite.text), concSuite.text);

/*
 * 小样本不归因（v0.80 修 P0）。
 * 旧实现拿 60% 当阈值：2 条挂 1 条 = 50% < 60%，永远落到「失败分散在 N 类错误里」，
 * 而单人工作台跑 2 条挂 1 条是常态 —— 那句归因纯属废话，还假装分析了。
 * 现在 <5 条直接列清单，不假装归因。
 */
const twoFails = S.describeFailures([
  { name: '登录', pattern: 'E1', suite: 'A' },
  { name: '下单', pattern: 'E2', suite: 'B' }
]);
check('2 条失败 → 不做归因，focus=list', twoFails.focus === 'list', twoFails.focus);
check('2 条失败 → 文案直接列出挂了哪几条', /挂了 2 条/.test(twoFails.text) && /登录/.test(twoFails.text), twoFails.text);

const fourFails = S.describeFailures([
  { name: 'a', pattern: 'E1', suite: 'A' },
  { name: 'b', pattern: 'E1', suite: 'A' },
  { name: 'c', pattern: 'E2', suite: 'B' },
  { name: 'd', pattern: 'E3', suite: 'C' }
]);
check('4 条（<5）也不归因：不当「集中在同一错误」', fourFails.focus === 'list', fourFails.focus);
check('阈值常量导出，界面/测试共用同一个数', S.MIN_FAILURES_FOR_ATTRIBUTION === 5, S.MIN_FAILURES_FOR_ATTRIBUTION);

// 一半对一半不算集中（「≥2 且过半」的边界：3/6 = 50% 不算过半）
const halfEven = S.describeFailures([
  { name: 'a', pattern: 'E1', suite: 'A' },
  { name: 'b', pattern: 'E1', suite: 'A' },
  { name: 'c', pattern: 'E1', suite: 'A' },
  { name: 'd', pattern: 'E2', suite: 'B' },
  { name: 'e', pattern: 'E3', suite: 'C' },
  { name: 'f', pattern: 'E4', suite: 'D' }
]);
check('3/6 正好一半 → 判为分散（不是「集中」）', halfEven.focus === 'scattered', halfEven.focus);
check('分散时文案不硬编共性', /没有明显共性/.test(halfEven.text), halfEven.text);

// 4/6 过半（不是 60%）→ 集中：3/5 这种「过半但没到六成」用户也认主要就这一个
const overHalf = S.describeFailures([
  { name: 'a', pattern: 'E1', suite: 'A' },
  { name: 'b', pattern: 'E1', suite: 'A' },
  { name: 'c', pattern: 'E1', suite: 'A' },
  { name: 'd', pattern: 'E1', suite: 'B' },
  { name: 'e', pattern: 'E2', suite: 'C' },
  { name: 'f', pattern: 'E2', suite: 'D' }
]);
check('4/6 过半 → focus=error（阈值是「过半」，不是 60%）', overHalf.focus === 'error', overHalf.focus);

/* ============================================================
 * 4. 顶部聚合条：两组量纲分开算，谁也不许相加
 *
 * 旧断言把两组合起来比（passed 39+10+5+390+91），它之所以能过，正是因为
 * 实现把「条用例」和「个采样」加在了一块 —— 断言和实现一起错。现在钉住：
 * 功能组只数条用例、压测组只数采样、顶层不再有混算出来的 passRate。
 * ============================================================ */
const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-09T12:00:00+08:00').getTime();
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const runs = [
  // 3 天前：接口执行，39 过 3 挂（挂的是「登录接口」）
  { id: '1', title: '登录接口 回归', ranAt: at(3), data: { kind: 'api', passCount: 39, failCount: 3, apiRef: 'a1' } },
  // 1 天前：同一条接口又挂 1 条
  { id: '2', title: '登录接口 回归', ranAt: at(1), data: { kind: 'api', passCount: 10, failCount: 1, apiRef: 'a1' } },
  // 2 天前：页面执行，全过
  { id: '3', title: '下单流程', ranAt: at(2), data: { kind: 'ui', passCount: 5, failCount: 0 } },
  // 1 天前：压测，2.5% 错误率 / 400 样本 → 10 条失败，p95 最慢
  { id: '4', title: '网关压测', ranAt: at(1), data: { kind: 'perf', errRate: 2.5, samples: 400, tps: 41.2, p95: 980 } },
  // 1 天前：压测，更快但错误率更高
  { id: '5', title: '旧网关压测', ranAt: at(1), data: { kind: 'perf', errRate: 9, samples: 100, tps: 12, p95: 300 } },
  // 30 天前：窗外的，不该进「近 7 天」
  { id: '6', title: '老记录', ranAt: at(30), data: { kind: 'api', passCount: 1, failCount: 99 } },
  // 没填执行时间：不进统计，但要报出条数
  { id: '7', title: '没填时间', data: { kind: 'api', passCount: 2, failCount: 0 } }
];
const agg = S.aggregateRuns(runs, { days: 7, now: NOW, labelOf: (it) => it.title });
check('近 7 天只算窗口内（5 条）', agg.total === 5, agg.total);
check('没填时间的不进窗口', agg.undated === 1, agg.undated);
check(
  '顶层不再有混算的通过率（两套量纲不许相加）',
  agg.passRate === undefined && agg.passed === undefined && agg.failed === undefined,
  Object.keys(agg)
);
check('功能组通过条数 = 39+10+5（压测采样不进这组）', agg.functional.passed === 39 + 10 + 5, agg.functional.passed);
check('功能组失败条数 = 3+1', agg.functional.failed === 3 + 1, agg.functional.failed);
check(
  '功能通过率 = 54/58 ≈ 93.1（不是被采样稀释后的 98%）',
  agg.functional.passRate === Math.round((54 / 58) * 1000) / 10,
  agg.functional.passRate
);
check('功能组只统计 api/ui 次数', agg.functional.runs === 3, agg.functional.runs);
check('压测组采样总数 = 400+100', agg.perf.samples === 500, agg.perf.samples);
check('压测组失败采样 = 10+9（按错误率×样本反推）', agg.perf.fails === 19, agg.perf.fails);
check(
  '采样错误率 = 19/500 = 3.8（单独一组，不与功能组混）',
  agg.perf.errRate === Math.round((19 / 500) * 1000) / 10,
  agg.perf.errRate
);
check('压测组只统计 perf 次数', agg.perf.runs === 2, agg.perf.runs);
check(
  '功能失败最多是「登录接口 回归」(4)',
  agg.functional.worst && agg.functional.worst.label === '登录接口 回归' && agg.functional.worst.count === 4,
  agg.functional.worst
);
check(
  '压测错误最多也要统计（旧实现只在 api/ui 分支写，压测永远是空）',
  agg.perf.worst && agg.perf.worst.label === '网关压测' && agg.perf.worst.count === 10,
  agg.perf.worst
);
check('最慢 P95 取窗口内最大（980）', agg.slowest && agg.slowest.p95 === 980, agg.slowest);

// 认不出 kind 的记录只进 other，不进任何一组的分母：宁可不报，不能乱报
const aggOdd = S.aggregateRuns(
  [
    { id: 'x', title: '怪记录', ranAt: at(1), data: { kind: '', passCount: 5, failCount: 5 } },
    { id: 'y', title: '接口', ranAt: at(1), data: { kind: 'api', passCount: 1, failCount: 0 } }
  ],
  { days: 7, now: NOW, labelOf: (it) => it.title }
);
check('认不出 kind 的记录只进 other', aggOdd.other === 1 && aggOdd.functional.runs === 1, [aggOdd.other, aggOdd.functional.runs]);
check('认不出 kind 的副业数字不进分母（1/1 而不是 6/11）', aggOdd.functional.passRate === 100, aggOdd.functional.passRate);

check('窗口内没有记录时空着说，不除以 0', S.aggregateRuns([], { now: NOW }).functional.passRate === null);
check('空列表不炸', S.aggregateRuns(null, { now: NOW }).total === 0);

/* ============================================================
 * 5. 开关来自集合配置：只有 runs 走分栏
 * ============================================================ */
const collections = require(path.join(ROOT, 'shared', 'collections.js'));
const list = Array.isArray(collections) ? collections : collections.COLLECTIONS || collections.collections || [];
const runsConf = list.filter((c) => c && c.key === 'runs')[0];
check('collections 里找得到 runs', !!runsConf, list.map((c) => c && c.key).slice(0, 20));
/*
 * v1.2.0：runs 不再配 layout='split'。
 * 用户口径「测试执行-筛选与其他资产页同步，放在列表上方」——v1.1.0 把详情搬去居中窗口后，
 * 右栏只剩一张筛选卡，列表被挤到 2/3 宽，和别的资产页反着来。删掉配置后
 * CollectionPage 的 sideRail 恒为 null、表格上方的通栏折叠筛选恒渲染。
 * 框架那套 split 分支仍然在（下面还有断言守着），只是当前没有集合用它。
 */
check('runs 不再走分栏（筛选回到列表上方）', runsConf && runsConf.layout === undefined, runsConf && runsConf.layout);
check('runs 配了顶部聚合条 statsBar=runs', runsConf && runsConf.statsBar === 'runs', runsConf && runsConf.statsBar);
check(
  'runs 配了报告摘要（目录字段 + 两种报告类型）',
  runsConf &&
    runsConf.reportSummary &&
    runsConf.reportSummary.dirField === 'reportDir' &&
    Array.isArray(runsConf.reportSummary.allureKinds) &&
    Array.isArray(runsConf.reportSummary.jmeterKinds),
  runsConf && runsConf.reportSummary
);
check(
  'runs 配了行内指标，api/ui 与 jmeter 分开',
  runsConf &&
    Array.isArray(runsConf.rowMetrics) &&
    runsConf.rowMetrics.length === 2 &&
    runsConf.rowMetrics[0].items[0].field === 'passCount' &&
    runsConf.rowMetrics[1].items[1].suffix === '%',
  runsConf && runsConf.rowMetrics
);
const splitKeys = list.filter((c) => c && c.layout === 'split').map((c) => c.key);
check('全项目没有集合再走分栏（v1.2.0 起统一「筛选在列表上方」）', splitKeys.length === 0, splitKeys);

/* ============================================================
 * 6. 界面结构：分栏 / 抽屉退役 / 空态 / 重试都必须在
 * ============================================================ */
const pageSrc = read('src/components/CollectionPage.tsx');
/** v1.1.0：详情改窗口后，几条断言要看 RecordDetail 源码 */
const detailSrc = read('src/components/RecordDetail.tsx');
/**
 * v1.2.0：筛选的卡体从 CollectionPage 抽成了共用组件；v1.3.0 又从「折叠卡」
 * 改成「浮层」（FilterCard.tsx → FilterPopover.tsx）。信号搬家两次，意图不变 ——
 * 下面几条断言跟着改看新文件，不是把断言删掉。
 */
const filterCardSrc = read('src/components/FilterPopover.tsx');
const widthSrc = read('src/dialogWidth.ts');
check('分栏开关读配置（conf.layout === split）', /conf\.layout === 'split'/.test(pageSrc));
/*
 * v0.92.1（P1-7）：分栏必须同时看窗口宽度。
 * 只读配置的话，1080 窗口下正文只剩 ~448px，而表格 min-width 760 —— 必然横向滚。
 */
check(
  '分栏有最小窗口宽度断点（低于它就回抽屉模式）',
  /const SPLIT_MIN_W = \d+;/.test(pageSrc) && /winW >= SPLIT_MIN_W/.test(pageSrc),
  'split ignores window width'
);
check(
  '断点取值合理（1100~1400，别写成 800 形同虚设）',
  (() => {
    const m = /const SPLIT_MIN_W = (\d+);/.exec(pageSrc);
    const v = m ? Number(m[1]) : 0;
    return v >= 1100 && v <= 1400;
  })(),
  (() => { const m = /const SPLIT_MIN_W = (\d+);/.exec(pageSrc); return m ? m[1] : 'none'; })()
);
check('没有把集合名写死进 if（key === runs）', !/(conf\.)?key\s*===\s*['"]runs['"]/.test(pageSrc));
/* v1.1.0：详情改成居中窗口（用户提的需求），不再有"常驻右栏"。
 * 原意图 = 用户点行能看到详情；现在由窗口承接。 */
check('详情走窗口模式（window prop 传给 RecordDetail）', /<RecordDetail[^>]*\swindow\b/.test(pageSrc), 'no window mode');
/* v1.1.0：抽屉外壳保留但不再触发。原意图 = 不要两份详情并存。 */
check('详情只挂一处（不会抽屉与窗口并存）', (pageSrc.match(/<RecordDetail/g) || []).length === 1, (pageSrc.match(/<RecordDetail/g) || []).length);
/* v1.1.0：不再有右栏空态（没选记录时窗口根本不打开）。
 * 原意图 = 别让人对着空白右栏猜。 */
check('没选记录时不渲染详情（open 守卫）', /open=\{!!record\}/.test(detailSrc), 'no open guard');
check('列表行插了「本次结果」列', /key: 'row-metrics'|row-metrics/.test(pageSrc));
check('顶部聚合条按 statsBar 开关渲染', /conf\.statsBar !== 'runs'/.test(pageSrc) && /runs-stats/.test(pageSrc));
check(
  '聚合条四项齐全（近 N 天 / 通过率 / 失败最多 / 最慢 P95）',
  /近 \{runStats\.days\} 天/.test(pageSrc) &&
    /通过率/.test(pageSrc) &&
    /失败最多/.test(pageSrc) &&
    /最慢 P95/.test(pageSrc)
);
check('详情里内嵌 RunReportSummary', /<RunReportSummary/.test(pageSrc));
check('「选择报告目录」走现有的导入入口（setReportOpen）', /onArchive=\{\(\) => setReportOpen\(true\)\}/.test(pageSrc));
check('「去报告分析」导航到 report', /type: 'tool', key: 'report'/.test(pageSrc));

check('RecordDetail 支持内嵌（inline）', /inline\?: boolean/.test(detailSrc) && /inline \? \(/.test(detailSrc));
check('RecordDetail 支持插槽（extraBody）', /extraBody\?: React\.ReactNode/.test(detailSrc) && /\{extraBody \|\| null\}/.test(detailSrc));
check('内嵌时不再渲染 Drawer（同一个详情两套壳会双弹）', /\) : \(\s*<Drawer/.test(detailSrc));

const summarySrc = read('src/components/RunReportSummary.tsx');
check('api/ui 走 allure:parse', /allureParse\(/.test(summarySrc));
check('jmeter 走 report:parse', /reportParse\(/.test(summarySrc));
check('jmeter 复用 JmxReportSummary', /<JmxReportSummary/.test(summarySrc));
check('归因句来自纯函数，不在界面里拼长文案', /describeFailures\(/.test(summarySrc));
check('失败 top5 用 failedCases', /failedCases\(/.test(summarySrc));
check('解析失败给「重试」', /retryLabel|重试/.test(summarySrc));
check('没挂报告时给两个动作（选择目录 / 去报告分析）', /选择报告目录/.test(summarySrc) && /去报告分析/.test(summarySrc));
check('没有把「加载中」当「没挂报告」糊过去', /status === 'loading'/.test(summarySrc));

const cssSrc = read('src/styles.css');
/* 【v1.3.0 撤除】原「分栏 CSS 存在」：.collection-body--split / .collection-rail /
 * .collection-detail 一整套随右栏下线，分栏布局已经不存在，这条钉子钉在空气上。 */
check('聚合条 CSS 存在', /\.runs-stats\s*\{/.test(cssSrc));
check('行内指标 CSS 存在', /\.row-metric\s*\{/.test(cssSrc));
check('报告摘要 CSS 存在', /\.run-fail\s*\{/.test(cssSrc));

/* ============================================================
 * 7. 审查修复的钉子（v0.80）：列宽算法 / 高亮 / 类名 / 术语
 * ============================================================ */
/*
 * 列宽：v0.81.1 起固定像素列（更新时间 104 / 执行时间 152 / 操作 112 / 勾选 40）
 * 在**两种布局里**都要先从可分配宽度里扣掉，再按权重分剩下的 ——
 * 只扣分栏那种，非分栏时窄窗口就会把「时间 + 4 个图标」压成「引入…」「引用…」。
 * 这三条分别钉：固定列有定额、固定列不进权重池、分配走带下限的 allocateWidths。
 */
check(
  '固定像素列两种布局都扣（不是只在分栏时算 fixedPx）',
  /const fixedPx =/.test(pageSrc) &&
    /FIXED_UPDATED_W/.test(pageSrc) &&
    /FIXED_TIME_W/.test(pageSrc) &&
    /FIXED_OP_W/.test(pageSrc) &&
    /FIXED_CHECK_W/.test(pageSrc) &&
    !/const fixedPx = isSplitLayout/.test(pageSrc)
);
check(
  '固定列不进权重池（执行时间在两种布局里都是 0 权重，旧的 UPDATED_WEIGHT/OP_WEIGHT 常量已删）',
  /if \(key === 'ranAt'\) return 0/.test(pageSrc) &&
    !/(UPDATED_WEIGHT|OP_WEIGHT)\s*=/.test(pageSrc) &&
    !/isSplitLayout \? 0 : UPDATED_WEIGHT/.test(pageSrc)
);
/*
  列宽这一段钉的是「怎么算」，不是「算出来的数字」。
  v0.80.0 用 calc(P% - 比例×fixedPx)，但 antd 表头/表体是两张 table，
  表头那张的 colgroup 是它自己量完写回的数字（实测 127.25px ×4，四列全被摊成等宽），
  表体才是我们的 calc() → 表头表体错位、ellipsis 也失效。
  v0.81.1 进一步发现光按权重切还不够（没有下限 → 变量/引用白占 33px 还截字），
  改成「定额列先扣 → 标题按比例但有下限 → 其余列交给 shared/columnWidths 抬下限、让亏空」。
*/
check(
  '列宽走 allocateWidths + 下限表（不能回到「只按权重切百分比」）',
  /allocateWidths\(/.test(pageSrc) &&
    /from '\.\.\/\.\.\/shared\/columnWidths'/.test(pageSrc) &&
    /FIELD_MIN_PX/.test(pageSrc) &&
    !/calc\(\$\{p\.toFixed\(2\)\}% - /.test(pageSrc)
);
check(
  '表格宽度用 ResizeObserver 量（不是只靠 window.resize）',
  /new ResizeObserver\(measure\)/.test(pageSrc) && /ro\.observe\(el\)/.test(pageSrc)
);
check(
  'antd Table ref 不是 DOM 节点，得取 nativeElement（直接 observe 会白屏）',
  /holder\.nativeElement \|\| holder/.test(pageSrc) && /el instanceof Element/.test(pageSrc)
);
/* 【v1.3.0 撤除】原「分栏时表格放开 760px 地板」：没有分栏了，表格永远拿整宽，
 * 760px 地板本身仍由 .collection-table 那条规则守着（见 02-shell.css）。 */

/*
 * 【v0.91.0 改写】当前行高亮。
 *
 * 改前：只认 `rowClassName={(r) => (detail && r.id === detail.id` 这一串字面量。
 * 为什么要改：B 改版把「点行高亮」和「右栏详情」都收进了右栏这一列（详情在上、
 *   筛选在下），行高亮的判据没变但调用点周围的结构变了；旧的逐字正则一旦有人
 *   为了排版把箭头函数换行/改名就会误报红，而它其实什么都没守住。
 * 改后：同时钉三件事（等价，且更严）——
 *   ① rowClassName 真的按「当前详情的 id」比（不是按索引、不是恒等 true）；
 *   ② 高亮用的类名和 CSS 里那条 !important 规则对得上；
 *   ③ 详情是真的存在同一个对象上（`detail &&` 兜住 null，否则空态每行都会被高亮）。
 */
check(
  '当前行高亮：按详情 id 判 + 类名和 CSS 对得上（空态不高亮）',
  /rowClassName=\{\(r\) => \(detail && r\.id === detail\.id \? 'ant-table-row-active' : ''\)\}/.test(pageSrc) &&
    /\.ant-table-row-active > td\s*\{[^}]*background:\s*var\(--fill\)\s*!important/.test(cssSrc),
  'row highlight wiring changed'
);

/*
 * 【v1.3.0 撤除】原「右栏一列 sticky + max-height，详情 flex:1 吃剩余高度」。
 *
 * 那套高度契约是给「右栏常驻详情」用的：右栏 sticky 钉在视口、详情正文自己滚。
 * 右栏整列删掉之后（详情回到抽屉、筛选变浮层）没有承担者了，
 * --pg-chrome-h 也随之失去唯一消费者（变量仍留在 :root，删它要连带改 tokens 段的注释，
 * 留给下次清理，不在本轮扩大面）。
 */
/*
  页头/标签栏/状态栏的固定高度合计只能有一个定义点。
  以前 207px 直接写在 calc(100vh - 207px) 里，改页头高度得回来找魔数 —— 现在钉住它不许再出现硬编码。
  v0.89.0：PageShell 页头从「44 + 4 + 40 = 88」并成 72px 渐变条，整块省 16px，
  所以 207 → 191。这条断言除了钉数值，还要求它和 --pg-strip-h 对得上：
  页头再改高度而忘了改 chrome，右栏就会多算/少算一截。
*/
const chromeH = /--pg-chrome-h:\s*(\d+)px/.exec(cssSrc);
const chromeHead = /--pg-strip-h:\s*(\d+)px/.exec(cssSrc);
check(
  '固定高度魔数收敛成 --pg-chrome-h（calc 里不许再写 207px）',
  !!chromeH && !/calc\(100vh - 207px\)/.test(cssSrc)
);
check(
  '--pg-chrome-h 与 72px 顶部条对得上（191 = 207 - 88 + 72）',
  !!chromeH && !!chromeHead && Number(chromeH[1]) === 207 - 88 + Number(chromeHead[1]),
  { chromeH: chromeH && chromeH[1], stripH: chromeHead && chromeHead[1] }
);
/*
  「12-09 12:48」里的空格是天然断行点，列宽差几像素就折成两行。
  datetime 单元格必须带 cell-time（nowrap），时间列权重也不能退回 1.1（94px 就会折）。
*/
/*
 * 【v0.91.0 改写】时间列「不折行 + 定额宽度」。
 *
 * 改前：`/ranAt: 152/` 直接钉数值 152。
 * 为什么要改：右栏从 420 收到 340（详情 + 筛选同列）之后，「多窄才算窄」这一档
 *   整体下移了 80px（NARROW_SPLIT_W 1440 → 1360），砍列逻辑跟着重算。
 *   如果只把断言改成「随便一个数字」就等于放宽；这里改成钉**这对数字的搭配**：
 *   右栏 340px ↔ 阈值 1360（340 = 420-80、1360 = 1440-80，同一张表宽口径）。
 * 改后：cell-time 仍 nowrap + 定额 152（内容宽度没变），外加把「340/1360 成对」
 *   这条新契约钉住，并且要求两处砍列判断都用同一个常量（不是各写一个 1440）。
 */
check(
  '时间列不折行 + 定额宽度（cell-time nowrap；152px 装得下「2026-12-09 12:17」）',
  /if \(f\.type === 'datetime'\)[\s\S]{0,160}className="muted cell-time"/.test(pageSrc) &&
    /\.cell-time\s*\{[^}]*white-space:\s*nowrap/.test(cssSrc) &&
    /ranAt: 152/.test(pageSrc)
);
/* v1.3.0：右栏 340px 那半条随右栏下线，这里只保留「两档砍列阈值成对出现」——
 * 常量仍被 CollectionPage 用来决定砍哪几列，魔数不许各写一个。 */
check(
  '两档砍列阈值成对使用 1360 / 1640（不许各写一个魔数）',
  /const NARROW_SPLIT_W = 1360/.test(pageSrc) &&
    /const WIDE_SPLIT_W = 1640/.test(pageSrc) &&
    /winW < NARROW_SPLIT_W/.test(pageSrc) &&
    /winW < WIDE_SPLIT_W/.test(pageSrc) &&
    !/winW < 1440/.test(pageSrc)
);

/* v1.1.0：Esc 交给 Modal 自己处理，状态栏不再需要两套文案。
 * 原意图 = 按 Esc 能关掉详情。 */
check('窗口关闭有出口（onCancel → onClose）', /onCancel=\{[\s\S]{0,160}?onClose\(\)/.test(detailSrc), 'no onCancel→onClose');

check(
  '失败列表类名和样式表对齐（run-fail-list，不再挂死类名 run-report-fails）',
  /className="run-fail-list"/.test(summarySrc) && !/className="run-report-fails"/.test(summarySrc)
);
check('失败列表间距挂在容器上（相邻选择器那条已失效）', /\.run-fail-list\s*\{[^}]*margin-top/.test(cssSrc));
check('.run-report-head .spacer 有 flex:1（之前是空气占位）', /\.run-report-head \.spacer\s*\{[^}]*flex:\s*1/.test(cssSrc));
/* 只看 .report-metrics 自己那段规则：styles.css 里别处还有 grid + auto-fit（那是别处的正确用法，
   全局否定会把它们一起判红） */
const reportMetricsRule = (cssSrc.match(/\.report-metrics\s*\{[^}]*\}/) || [''])[0];
check(
  '指标改成胶囊条（flex-wrap 换行，不再是 auto-fit 网格）',
  /flex-wrap:\s*wrap/.test(reportMetricsRule) && !/auto-fit/.test(reportMetricsRule)
);
check(
  '胶囊整枚 nowrap（标签和值不会被拆成两行，v0.81 换掉 76px 标签列的原因）',
  /\.metric-pill\s*\{[^}]*white-space:\s*nowrap/.test(cssSrc) && !/\.report-metrics \.muted\s*\{[^}]*min-width/.test(cssSrc)
);
check(
  '四种色调都定义了（neutral 走默认 --tone，其余三个显式覆盖）',
  /\.metric-pill\s*\{[^}]*--tone:\s*var\(--muted\)/.test(cssSrc) &&
    ['primary', 'danger', 'success', 'latency'].every((t) => new RegExp('\\.metric-pill\\.tone-' + t + '\\s*\\{[^}]*--tone:').test(cssSrc))
);
check(
  '分位拆成 P90/P95/P99 三枚（不再挤成「13 ms / 20 ms / 30 ms」）',
  ['P90', 'P95', 'P99'].every((p) =>
    new RegExp("pill\\('latency', '" + p + "'").test(read('src/components/JmxReportSummary.tsx'))
  )
);
check(
  '错误率是唯一按好坏换色的指标（有错红、零错绿，不是只有坏的时候才上色）',
  /pill\(report\.fails \? 'danger' : 'success', '错误'/.test(read('src/components/JmxReportSummary.tsx'))
);
check('详情保留报告告警（不许传 showWarnings={false}）', !/showWarnings=\{false\}/.test(summarySrc));
check('聚合条写明「统计基于最近 N 条」', /统计基于最近/.test(pageSrc));

const jmxSrc = read('src/components/JmxReportSummary.tsx');
check('压测表给横向滚动兜底（420px 栏里不再裁列）', /scroll=\{compact \? \{ x: 380 \} : \{ x: 520 \}\}/.test(jmxSrc));
check('压测摘要支持 compact 窄栏模式', /compact\?: boolean/.test(jmxSrc) && /compact = false/.test(jmxSrc));
check('压测摘要默认按脚本顺序（不像旧版强制按错误率降序）', /dataSource=\{labels\}/.test(jmxSrc) && /sorter: byErrDesc/.test(jmxSrc));
check(
  '术语按 JMeter 对齐：按采样器（label）',
  /按采样器（label）统计/.test(jmxSrc) && !/按接口统计（错误率高的排前面）/.test(jmxSrc)
);
check('「重点」Tag 改成「错误率过半」（含义不再靠猜）', /错误率过半/.test(jmxSrc) && !/>\s*重点\s*</.test(jmxSrc));
check('.jmx-report 不再是空气钩子（有窄栏适配规则）', /\.jmx-report,/.test(cssSrc) || /\.jmx-report\s*\{/.test(cssSrc));

/* ============================================================
 * 8. v0.91.0 改版的钉子（A：侧栏；B：右栏详情 + 筛选卡）
 *
 * 这一组全部是**加严**：改版把「工具条那排 chip」「左侧标签卡」「页头环境组」
 * 三样东西删掉了，删掉的东西最容易悄悄长回来（下次谁觉得「顺手」就又加一份），
 * 所以每一样都留一条「不许回来」的断言；同时把新结构的顺序、折叠默认值、
 * 计数口径逐条钉住。
 * ============================================================ */
const sideSrc = read('src/components/Sidebar.tsx');
const envSrc = read('src/features/env/EnvSwitcher.tsx');
const appSrc = read('src/App.tsx');

/* ---- v1.1.0：右栏结构已取消（详情改居中窗口） ----
 *
 * 原来这组断言钉「.collection-rail 里详情在上、筛选在下」。
 * 重构后详情走窗口，右栏那套顺序不存在了 —— 但原来要守的意图还在：
 *   ① 详情仍要能打开（由窗口承接）
 *   ② 不能出现两份详情（抽屉 + 窗口并存）
 *   ③ 窗口要够宽，字段不被挤成一条
 * 三条分别断言，不依赖已删除的结构。
 */
{
  check('详情走窗口模式（window prop）', /<RecordDetail[^>]*\swindow\b/.test(pageSrc), 'no window mode');
  check('详情只挂一处（抽屉与窗口不并存）', (pageSrc.match(/<RecordDetail/g) || []).length === 1, (pageSrc.match(/<RecordDetail/g) || []).length);
/*
 * v1.2.0：详情窗不再写死 840，改成和编辑窗同一口径 dialogWidthOf(conf)（缺省 xl）。
 * 原来这条守的是「窗够宽、字段别挤成两行」，意图照旧：宽度仍必须 ≥ 800。
 */
check(
  '窗口宽度够看字段（>=800px；详情窗走 dialogWidthOf，缺省 xl=860）',
  /width=\{dialogWidthOf\(conf\)\}/.test(detailSrc) && /xl:\s*860/.test(widthSrc),
  'modal too narrow'
);
}

/* ---- B2：筛选浮层默认收起，且展开不占页面高度 ---- */
check(
  '筛选浮层默认收起（open 初值 false，交给 antd Popover 的受控 open）',
  /const \[open, setOpen\] = useState\(false\)/.test(filterCardSrc) &&
    /<Popover[\s\S]{0,200}open=\{open\}/.test(filterCardSrc),
  'filter popover not collapsed by default'
);
check(
  '浮层开关状态只存组件内存（不写设置库、不写 localStorage）',
  !/saveSettings\([\s\S]{0,80}(filterOpen|setOpen)/.test(pageSrc) &&
    !/localStorage[\s\S]{0,40}(filterOpen|setOpen)/.test(pageSrc)
);
/* 用户原话：「展开不会挤走下方列表」。这条靠两层保证：浮层是 Popover（脱离页面流），
 * 且工具行里没有再把筛选卡塞回去（页面里不许出现 collection-filter-bar / 折叠卡）。 */
check(
  '筛选展开不挤列表（Popover 浮层 + 页面里不再有通栏筛选条）',
  /trigger="click"/.test(filterCardSrc) &&
    /placement="bottomRight"/.test(filterCardSrc) &&
    !/collection-filter-bar/.test(pageSrc),
  'filter still in page flow'
);
/* 用户要「可多选」：同维多选 → values 是数组，行上带勾选框 */
check(
  '筛选支持多选（values 是数组 + 每行有勾选态）',
  /values: string\[\]/.test(filterCardSrc) &&
    /d\.values\.indexOf\(r\.value\) >= 0/.test(filterCardSrc) &&
    /filter-tick/.test(filterCardSrc),
  'single-select behaviour back'
);

/* ---- B3：筛选行有计数，0 也渲染 ---- */
check(
  '筛选行有计数胶囊，且 0 计数照样渲染（有 is-zero 只是压淡，不是不渲染）',
  /className=\{'filter-count' \+ \(r\.count \? '' : ' is-zero'\)\}/.test(filterCardSrc) &&
    /\.filter-count\.is-zero/.test(cssSrc) &&
    !/r\.count\s*&&\s*<span className="filter-count"/.test(filterCardSrc)
);

/* ---- B4：计数口径提示存在（对着「已载入记录」而不是全库） ---- */
/* v1.3.1：口径从「按当前 N 条统计」改成「已载入 N 条，叠加其它筛选与关键词（非全库）」，
 * 因为计数底表现在真的吃别的维度和关键词了，提示得跟实际口径一致。 */
check(
  '筛选卡写明计数口径（已载入 N 条 + 叠加其它筛选 + 非全库）',
  /'已载入 ' \+ all\.length \+ ' 条，叠加其它筛选与关键词（非全库）'/.test(pageSrc) &&
    /\{note\}/.test(filterCardSrc),
  'missing count-scope hint'
);

/* ---- B4b：计数底表 = 「其它维度 + 关键词」，本维自身不算 ----
 * 实测 bug：搜「退款」列表 0 行，浮层还写「测试 2 / 预发 1」——计数和列表两套口径，
 * 用户会直接认定这个数是假的。下面三条钉住新口径，别让 countOf 退回只遍历 all。 */
const countBaseSrc = (pageSrc.match(/const countBases = useMemo\([\s\S]*?\n  \}, \[all, dimFilters, kw, hayIndex\]\);/) || [''])[0];
check(
  '计数底表吃关键词（浮层计数跟着搜索走）',
  /matchHay\(readHay\(hayIndex, r\.id\), kw\)/.test(countBaseSrc),
  'count ignores keyword'
);
check(
  '计数底表吃其它维度，本维自身跳过（同维多选不互相抵消）',
  /if \(k === key\) continue;/.test(countBaseSrc) && /vals\.some\(/.test(countBaseSrc),
  'count ignores other dims'
);
check(
  '「全部」行按维度单独算（CollectionPage 传 totalOf，不再拿 all.length 兜底）',
  /totalOf=\{totalOf\}/.test(pageSrc) &&
    /const totalOf = \(key: string\) => countBases\(key\)\.length/.test(pageSrc),
  'totalOf missing'
);

/* ---- B5：顶部 chip 行已移除 ---- */
check(
  '工具条不再有 chip 行（全部/收藏/环境分段/标签下拉全删）',
  !/pg-chip/.test(pageSrc) &&
    !/<Segmented/.test(pageSrc) &&
    !/pg-tag-filter/.test(pageSrc) &&
    !/className="pg-aside-toggle"/.test(pageSrc),
  'chip row came back'
);

/* ---- B6：左侧标签卡已移除 ---- */
check(
  '左侧那张标签小卡已移除（collection-aside / 折叠状态一起下线）',
  !/collection-aside/.test(pageSrc) &&
    !/collection-body--folded/.test(pageSrc) &&
    !/const \[asideOpen/.test(pageSrc) &&
    !/\.collection-aside\s*\{/.test(cssSrc),
  'left tag panel came back'
);

/* ---- B10：撤除（v1.3.0）----
 * 原钉「detail-in 入场动画仍在」。那套动画只挂在 .collection-detail-body 上，
 * 随右栏常驻详情一起下线；现在是「详情不再依赖旧类名」这条否定断言在守
 * （见 test-skin.cjs）。 */

/* ---- A：侧栏品牌块 / 分组标签 / 环境块 ---- */
check(
  '侧栏品牌块三行（工作台 / 版本号 / 本地存储）',
  /<b>工作台<\/b>/.test(sideSrc) && /brand-ver/.test(sideSrc) && /本地存储/.test(sideSrc)
);
check(
  '版本号从 build 注入的 boot.version 取（不写死）',
  /version\?: string/.test(sideSrc) && /'v' \+ version/.test(sideSrc) && /version=\{boot && boot\.version\}/.test(appSrc)
);
check(
  '侧栏分组是分段标签，且一次只渲染当前分组（不是 4 组全列）',
  /className="nav-tabs"/.test(sideSrc) &&
    /activeGroup\.items\.map\(/.test(sideSrc) &&
    !/groups\.map\(\(group\)/.test(sideSrc) &&
    /\.nav-tabs\s*\{/.test(cssSrc)
);
check(
  '分组标签只存组件内存（不落设置库 / localStorage）',
  !/api\.saveSettings/.test(sideSrc) && !/window\.localStorage/.test(sideSrc) && !/localStorage\.setItem/.test(sideSrc)
);
/*
 * v0.91.0 用户批注：连通性测试按钮和复制按钮**都去掉了**（复制改成点地址文字，
 * 这个能力本来就有）。环境标签搬到标题行右端。要求换成三条等价项：
 *   ① 环境块还在（标题 + 下拉 + 地址可点复制）
 *   ② 标签在标题行里（`.side-env-head` 内，且靠右）
 *   ③ **不许**再出现那两颗按钮的类名/DOM（防止"优化"回来）
 */
check(
  '侧栏环境块：标题 + 下拉 + 地址（点文字即复制）',
  /<EnvSwitcher \/>/.test(sideSrc) &&
    /side-env/.test(envSrc) &&
    /当前环境/.test(envSrc) &&
    /env-bar-base--copy/.test(envSrc) &&
    /\.side-env\s*\{/.test(cssSrc)
);
check(
  '环境标签在标题行右端（不是跟着地址折行）',
  /className=\{'env-bar-tag side-env-tag'/.test(envSrc) &&
    /\.side-env-head \.side-env-tag\s*\{[^}]*margin-left:\s*auto/.test(cssSrc) &&
    !/side-env-row[^}]*env-bar-tag/.test(cssSrc.split('.side-env-row .env-bar-tag').join(''))
);
check(
  '连通性测试 / 复制按钮已移除（复制靠点地址文字）',
  !/side-env-test/.test(envSrc) &&
    !/side-env-copy/.test(envSrc) &&
    !/side-env-test|side-env-copy/.test(cssSrc) &&
    /onClick=\{copyBaseUrl\}/.test(envSrc),
  'buttons came back'
);
check(
  '页头环境组已删除（App 不再渲染 EnvSwitcher，不存在两处真源）',
  !/<EnvSwitcher/.test(appSrc) && !/from '\.\/features\/env\/EnvSwitcher'/.test(appSrc),
  'page-header env group came back'
);
check(
  '环境块复用同一套 env-bar 类（颜色/复制态/生产黄底没有另起一套）',
  /env-bar-tag/.test(envSrc) && /env-bar--prod/.test(envSrc) && /\.env-bar--prod \.env-bar-base/.test(cssSrc)
);

const failed = results.filter((r) => !r.ok);
console.log('===== 测试执行面板（分栏 / 报告摘要 / 聚合条 / 右栏筛选）=====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
