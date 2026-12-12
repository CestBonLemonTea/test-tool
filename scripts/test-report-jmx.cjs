/*
 * 报告分析页的「压测报告」模式 + 压测脚本页的「查看测试报告」入口（v0.80.1）。
 *
 * 为什么值得单独一套：
 *  1. 这一版把两个页面接起来了（压测跑完 → 报告分析看指标），接错的表现是
 *     「点了没反应」「跳到报告页还是上一次的 allure 报告」，界面上很难看出是哪一环断的。
 *  2. 「打开结果目录」的语义变了：主按钮进平台报告，原文件目录进 hover 下拉。
 *     这条最容易在后续重构里被人「顺手」改回平铺两个按钮 —— 用户明确要求过这个主次。
 *  3. `report:parse` 只认白名单目录，是 `report:scan` 顺手登记的。跳转路径没人扫过就会
 *     稳定报「不在允许范围内」；所以「解析前先扫一次」是功能的一部分，不是优化。
 *
 * 跑法：源码文本断言（这几个都是 tsx，跑起来要整套 antd/react 环境，
 * 而这里要钉的是「接线对不对」，不是组件渲染结果）。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const reportPage = read('src/pages/ReportPage.tsx');
const jmxPage = read('src/pages/JmxPage.tsx');
const summary = read('src/components/JmxReportSummary.tsx');
const importModal = read('src/components/ImportReportModal.tsx');
const handoff = read('src/features/allure/handoff.ts');
const css = read('src/styles.css');

/* ============================================================
 * 1. 交接槽：压测报告走同一个槽，只是 kind 不同
 * ============================================================ */
check('handoff 导出 setJmxReportHandoff', /export function setJmxReportHandoff/.test(handoff), 'no export');
check(
  "setJmxReportHandoff 写入 kind: 'jmeter'",
  /kind:\s*'jmeter'/.test(handoff.slice(handoff.indexOf('setJmxReportHandoff'), handoff.indexOf('setJmxReportHandoff') + 400)),
  'kind not jmeter'
);
check('useAllureHandoff 把 kind 交给消费端', /onDir\(h\.dir,\s*h\.from,\s*h\.kind\)/.test(handoff), 'kind not passed');

/* ============================================================
 * 2. 压测脚本页：主按钮进平台报告，下拉给原文件
 * ============================================================ */
check('JmxPage 引入 Dropdown', /from 'antd'/.test(jmxPage) && /\bDropdown\b/.test(jmxPage.slice(0, 2000)), 'Dropdown not imported');
check('JmxPage 引入 setJmxReportHandoff', /import \{ setJmxReportHandoff \} from '\.\.\/features\/allure\/handoff'/.test(jmxPage), 'no import');
check('主按钮文案「查看测试报告」', /查看测试报告/.test(jmxPage), 'label missing');
check(
  '主按钮点下去写交接槽 + 跳报告页',
  /setJmxReportHandoff\(\{ dir: runResult\.dir/.test(jmxPage) &&
    /onNavigate\(\{ type: 'tool', key: 'report' \}\)/.test(jmxPage),
  'handoff/navigate missing'
);
check('下拉由 hover 触发', /trigger=\{\['hover'\]\}/.test(jmxPage), 'not hover');
check(
  '主按钮与下拉合成一个分裂按钮（Dropdown.Button）',
  /<Dropdown\.Button/.test(jmxPage),
  'not a split button — 两半画成两个控件时主次不清'
);
check('下拉项「打开原文件目录」', /打开原文件目录/.test(jmxPage), 'menu item missing');
check(
  '旧的平铺「打开结果目录」按钮已经不在（改成菜单项）',
  !/>\s*打开结果目录\s*</.test(jmxPage),
  'old flat button still there'
);

/* ============================================================
 * 3. 报告分析页：JMeter 模式
 * ============================================================ */
check("有 mode 状态（'allure' | 'jmeter'）", /useState<'allure' \| 'jmeter'>/.test(reportPage), 'no mode state');
check('解析走 api.reportParse', /api\.reportParse\(target\)/.test(reportPage), 'no reportParse');
check('扫描同时拿压测跑批', /api\.reportScan\(\)/.test(reportPage), 'no reportScan');
check(
  '解析前先扫一次（白名单是 scan 登记上的）',
  /const scanned = await api\.reportScan\(\)/.test(reportPage) &&
    reportPage.indexOf('api.reportScan()') < reportPage.indexOf('api.reportParse(target)'),
  'scan not before parse'
);
check('交接过来的 kind 优先于猜测', /kind \|\| \(jmxReports\.some/.test(reportPage), 'kind not honored');
check('下拉分组含「压测跑批（JMeter）」', /压测跑批（JMeter）/.test(reportPage), 'group missing');
check('下拉仍标注 allure-results', /allure-results/.test(reportPage), 'allure label lost');
/*
 * v0.91.3：守卫从「只按 mode」升级成「mode + 真的有解析结果」。
 * 用户批注：没报告内容时不该出现一颗永远灰着的归档按钮。
 */
check(
  '压测模式不渲染归档按钮，且 Allure 模式没有解析结果时也不渲染',
  /\{mode === 'allure' && summary \? \(/.test(reportPage) &&
    /<AllureArchive dir=\{dir\} summary=\{summary\} ready=\{resultIsCurrent\}/.test(reportPage) &&
    !/mode === 'allure' \? <AllureArchive/.test(reportPage),
  'archive render guard changed'
);
check('压测模式渲染 JmxReportSummary', /<JmxReportSummary report=\{jmx\.data\}/.test(reportPage), 'no summary');
check('能打开原文件目录', /api\.jmxReveal\(jmx\.dir\)/.test(reportPage), 'no reveal');
check('能打开 HTML 报告', /api\.jmxOpenFile\(jmx\.data\.files\.htmlIndex\)/.test(reportPage), 'no html open');
check(
  '失败不清屏：错误和上一次的结果各存一处',
  /jmx\.error && jmx\.data/.test(reportPage),
  'error/data not separated'
);
check('压测模式下不渲染 allure 三态链', /mode === 'jmeter' \? null : showSkeleton \?/.test(reportPage), 'allure states not gated');

/* ============================================================
 * 4. 摘要组件只有一份实现（导入弹窗与报告页共用）
 * ============================================================ */
check('JmxReportSummary 导出默认组件', /export default function JmxReportSummary/.test(summary), 'no default export');
check('ImportReportModal 复用它', /import JmxReportSummary, \{ fmtMs, fmtNum \}/.test(importModal), 'not reused');
check(
  'ImportReportModal 不再自己定义 fmtMs（同一逻辑两份实现）',
  !/^const fmtMs =/m.test(importModal),
  'duplicated fmtMs'
);
check('ReportPage 也复用它', /import JmxReportSummary/.test(reportPage), 'report page not reusing');

/* ============================================================
 * 5. 样式：头部排版（长路径要省略号）
 * ============================================================ */
check('.report-jmx-head 存在', /\.report-jmx-head\s*\{/.test(css), 'no style');
check(
  '标题块允许收缩（否则省略号永远不触发）',
  /\.report-jmx-head > div:first-child\s*\{[\s\S]{0,120}min-width:\s*0/.test(css),
  'min-width:0 missing'
);
check('标题单行省略', /\.report-jmx-title\s*\{[\s\S]{0,200}text-overflow:\s*ellipsis/.test(css), 'no ellipsis');

/* ============================================================
 * 6. 压测运行态不能跟着组件走（v0.81.0 审查修的两条 P0）
 *
 * 这两条都是「用户看不出哪里错了」的类型：
 *  - 跑完 A 点开 B，抽屉顶着 A 的摘要和目录 —— 看着正常，点「查看测试报告」跳的是 A。
 *  - 跑着的时候切走页面，回来显示「未在运行」，取消按钮消失 —— 而 JMeter 还在后台跑。
 * 所以钉的不是渲染，是「身份活在组件外面」这件事。
 * ============================================================ */
check('运行身份活在模块作用域', /const runSession = \{ id: '', file: '', startedAt: 0 \}/.test(jmxPage), 'no module-level session');
check(
  'startRun 记下这一轮属于哪个脚本',
  (() => {
    const s = jmxPage.indexOf('const startRun');
    const a = jmxPage.indexOf("runFileRef.current = String(f.file || '')", s);
    return s >= 0 && a > s;
  })(),
  'not recorded'
);
check('换脚本时先收起面板（状态不清，回来还能接着看）', /runFileRef\.current !== String\(f\.file \|\| ''\)[\s\S]{0,80}?setRunOpen\(false\)/.test(jmxPage), 'leaks previous run');
check('离开页面不主动收提示条', !/dismissTip/.test(jmxPage), 'still dismissing on unmount');
check(
  '重挂载从模块作用域恢复运行中状态',
  /if \(!runSession\.id\) return;[\s\S]{0,400}?setRunBusy\(true\)/.test(jmxPage),
  'no restore'
);
check('跑完的退出事件只清模块状态', /api\.onJmxRunExit\([\s\S]{0,400}?runSession\.id = ''/.test(jmxPage), 'session not cleared');
check('页面顶部常驻「仍在运行」（抽屉关着也取得到消）', /压测仍在运行（已运行/.test(jmxPage), 'no banner');
check('收起面板后有回头路', /查看本次压测/.test(jmxPage), 'no way back');
check('进度不再编百分比，改说采样次数', /已执行 \$\{[^}]*\} 次采样/.test(jmxPage) && !/percent=\{runPhase\.progress\}/.test(jmxPage), 'fake progress back');
check('线程组不再静默截断', /另有 \{enabled\.length - 2\} 个已启用/.test(jmxPage), 'silently truncated');
check('健康列按最严重的问题取色与文案', /issues\.find\(\(i: any\) => i\.level === 'error'\)/.test(jmxPage), 'uses issues[0]');

/* ---------- 汇总（run-unit 按 "X/Y passed" 判分，别改成中文） ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 报告分析页压测模式测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
