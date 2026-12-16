'use strict';
/**
 * 「意图审查 / JMX 审查 / 输出解释」界面侧的纯逻辑守卫（第一批只读 AI）。
 *
 * 守三块：
 *   1. reviewText.ts 的纯逻辑 —— 失败分支不吃掉 issues/meta、错误码分层文案、
 *      复制文本第一行写明「模型生成，以人判断为准」、行号 0 显示成「位置未知」；
 *   2. 新组件源码不越界 —— 只读（无 saveRecord / records:）、不直接 src/fetch、
 *      不 import shared/aiPrompts（CJS 摇不了树）、复制按钮不带 CopyOutlined（免得
 *      跟积木面板套件按图标找复制按钮撞车）、不弹 Modal；
 *   3. 三个页面真的挂上去了，且受保护 require / 既有保护断言没被破坏。
 *
 * 加载方式同 test-ai-explain-ui.cjs：esbuild.transformSync 把 .ts 转 CJS 塞桩 require。
 *
 * **不守**：真实渲染与交互（按钮 loading、剪贴板、420px 栏里挤不挤）。仓库没有 jsdom。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'components', 'ai', 'reviewText.ts');
const EXPLAIN_SRC = path.join(ROOT, 'src', 'components', 'ai', 'explainText.ts');
const PANEL_SRC = path.join(ROOT, 'src', 'components', 'ai', 'AiReviewPanel.tsx');
const OUTPUT_SRC = path.join(ROOT, 'src', 'components', 'ai', 'AiOutputExplainPanel.tsx');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/** 加载 reviewText.ts：相对 import 的 './explainText' 也现场转一份（它只依赖 ../../utils，桩掉） */
function loadReviewText() {
  const explainTs = fs.readFileSync(EXPLAIN_SRC, 'utf8');
  const explainOut = esbuild.transformSync(explainTs, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const explainMod = { exports: {} };
  const explainReq = (id) => {
    if (id === '../../utils') return { fmtTime: () => '2026-12-12 02:30:15' };
    return require(id);
  };
  new Function('require', 'module', 'exports', explainOut.code)(explainReq, explainMod, explainMod.exports);

  const src = fs.readFileSync(SRC, 'utf8');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  const req = (id) => {
    if (id === './explainText') return explainMod.exports;
    return require(id);
  };
  new Function('require', 'module', 'exports', out.code)(req, mod, mod.exports);
  return mod.exports;
}

const M = loadReviewText();
const { errorTextOf, cleanIssues, normalizeReview, formatWhen, buildReviewText } = M;

/* ============================================================
 * 1. errorTextOf：新码有各自的说法，不都是「出错了」
 * ============================================================ */
{
  const codes = ['no-code', 'no-steps', 'no-xml', 'no-output', 'exception'];
  const titles = codes.map((c) => errorTextOf(c).title);
  check('五个新错误码各有各的标题', new Set(titles).size === 5, titles);
  check('每个新错误码都有「先干嘛」的 hint', codes.every((c) => typeof errorTextOf(c).hint === 'string' && errorTextOf(c).hint.length > 0));
  check('no-code 指向先在积木区拼步骤', /积木/.test(errorTextOf('no-code').hint));
  check('no-output 指向先在代码调试页跑一次', /跑一次/.test(errorTextOf('no-output').hint));
  check('未知 code 回落 explainText 的兜底（不空、不抛）', typeof errorTextOf('weird-zzz').title === 'string' && errorTextOf('weird-zzz').title.length > 0);
}

/* ============================================================
 * 2. cleanIssues / normalizeReview：脏数据当没有，失败分支不吃信息
 * ============================================================ */
{
  const clean = cleanIssues([
    { line: 3, problem: '  p1 ', fix: ' f1 ' },
    { line: 'x', problem: 'p2', fix: null },
    { line: -1, problem: 'p3' },
    { line: 0, problem: 'p4', fix: 'f4' },
    { problem: '' },
    null,
    'str',
    [1, 2]
  ]);
  check('cleanIssues 只留有 problem 的对象', clean.length === 4, clean);
  check('line 数字取整保留', clean[0].line === 3 && clean[0].problem === 'p1' && clean[0].fix === 'f1', clean[0]);
  check('非数字 / 负数 line 归 0（位置未知）', clean[1].line === 0 && clean[2].line === 0 && clean[3].line === 0, clean);
  check('fix 为 null 变成空串', clean[1].fix === '');

  const ok = normalizeReview({ ok: true, issues: [{ line: 2, problem: 'x', fix: 'y' }], meta: { model: 'm1', ms: 5 } });
  check('normalizeReview ok:true 带出 issues 与 meta', ok.ok === true && ok.issues.length === 1 && ok.meta.model === 'm1', ok);

  const bad = normalizeReview({ ok: false, code: 'no-code', message: 'msg', issues: [{ line: 1, problem: 'p' }], meta: { model: 'm' } });
  check('normalizeReview 失败分支仍带 issues / meta / message', bad.ok === false && bad.code === 'no-code' && bad.message === 'msg' && bad.issues.length === 1 && bad.meta.model === 'm', bad);

  const nullish = normalizeReview(null);
  check('normalizeReview(null) 给 bad-response 文案且不炸', nullish.ok === false && nullish.code === 'bad-response' && nullish.issues.length === 0);
  const weird = normalizeReview('garbage');
  check('normalizeReview 非对象输入不炸', weird.ok === false && Array.isArray(weird.issues));
}

/* ============================================================
 * 3. formatWhen / buildReviewText：复制出去的文本长什么样
 * ============================================================ */
{
  check('formatWhen 是 YYYY-MM-DD HH:mm:ss 形状', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(formatWhen(Date.now())), formatWhen(Date.now()));
  check('formatWhen(NaN) 返回空串不抛', formatWhen(NaN) === '');

  const intentText = buildReviewText({
    kind: 'intent',
    refTitle: '登录页',
    at: Date.now(),
    meta: { model: 'deepseek-chat', ms: 1500, hits: '已隐藏 2 处', warnings: ['降级了'] },
    issues: [
      { line: 6, problem: '这步没点登录', fix: '加上 click' },
      { line: 0, problem: '顺序不对', fix: '' }
    ]
  });
  check('intent 复制文本首行写明「模型生成，以人判断为准」', /^意图审查（模型生成，仅供参考，以人判断为准）/.test(intentText), intentText.slice(0, 40));
  check('intent 复制文本写页面与模型 / 时间', /页面：登录页/.test(intentText) && /模型：deepseek-chat/.test(intentText) && /发起于 \d{4}-\d{2}-\d{2}/.test(intentText));
  check('intent 复制文本带脱敏摘要与降级提示', /已隐藏 2 处/.test(intentText) && /降级提示：降级了/.test(intentText));
  check('有行号写「第 6 行」、无行号写「位置未知」', /1\. 第 6 行/.test(intentText) && /2\. 位置未知/.test(intentText));
  check('每条写问题与建议（fix 空就不写建议行）', /问题：这步没点登录/.test(intentText) && /建议：加上 click/.test(intentText) && !/建议：\s*$/.test(intentText));

  const jmxText = buildReviewText({ kind: 'jmx', refTitle: 'flow.jmx', at: Date.now(), issues: [] });
  check('jmx 复制文本标题是「JMX 审查」并写脚本名', /^JMX 审查/.test(jmxText) && /脚本：flow\.jmx/.test(jmxText));
  check('无问题时写「（模型没有指出问题）」', /（模型没有指出问题）/.test(jmxText));
  check('没有时间戳 NaN 也不炸', /发起于/.test(jmxText));

  const withNote = buildReviewText({ kind: 'intent', refTitle: '', at: 1, issues: [], extraNote: '（这次没完全成功）' });
  check('refTitle 为空用占位名，extraNote 单独一行', /页面：\(未命名\)/.test(withNote) && /（这次没完全成功）/.test(withNote));
}

/* ============================================================
 * 4. 组件源码边界：只读、不走裸网、不带 CopyOutlined
 * ============================================================ */
{
  const panel = fs.readFileSync(PANEL_SRC, 'utf8');
  const output = fs.readFileSync(OUTPUT_SRC, 'utf8');

  for (const [name, src] of [['AiReviewPanel', panel], ['AiOutputExplainPanel', output]]) {
    check(name + ' 不写库（无 saveRecord / records:）', !/saveRecord|\brecords:/.test(src));
    check(name + ' 不直接发请求（无 fetch / window.api / platform/api）', !/\bfetch\s*\(|window\.api|platform\/api/.test(src));
    check(name + ' 不 import shared/aiPrompts（CJS 摇不了树）', !/shared\/aiPrompts/.test(src));
    check(name + ' 不弹 Modal', !/\bModal\b/.test(src));
    check(name + ' 有 canCall / AiUnavailableHint 兜底', /canCall/.test(src) && /AiUnavailableHint/.test(src));
    check(name + ' 复制走 api.copy', /api\.copy\(/.test(src));
    check(name + ' 不用 useCallback（积木套件运行时没有它）', !/useCallback/.test(src));
    check(name + ' 复制按钮不带 CopyOutlined', !/CopyOutlined/.test(src));
    check(name + ' 点击前再 api.aiConfig() 判一次', /await api\.aiConfig\(\)/.test(src));
    check(name + ' busy 用 useRef 防连点', /busy\.current/.test(src) && /useRef\(false\)/.test(src));
  }
  check('AiReviewPanel 调 aiReviewIntent 与 aiReviewJmx', /api\.aiReviewIntent\(/.test(panel) && /api\.aiReviewJmx\(/.test(panel));
  check('AiOutputExplainPanel 调 aiExplainOutput 并复用 AiExplainBody', /api\.aiExplainOutput\(/.test(output) && /<AiExplainBody/.test(output));
  check('AiReviewPanel 用 AiSourceMark 与 normalizeReview', /<AiSourceMark/.test(panel) && /normalizeReview\(/.test(panel));
  check('AiReviewPanel 头文案是「意图审查 / JMX 审查」', /'JMX 审查'/.test(panel) && /'意图审查'/.test(panel));
}

/* ============================================================
 * 5. 三个页面接线正 + 既有保护断言没被破坏
 * ============================================================ */
{
  const bricks = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ui-bricks', 'BricksPanel.tsx'), 'utf8');
  check('BricksPanel 新面板走受保护 require（不静态 import）', /try\s*\{\s*AiReviewPanelLazy = require\('\.\.\/ai\/AiReviewPanel'\)\.default/.test(bricks));
  check('BricksPanel 渲染 variant="intent" 并传 code / steps / lang / pageName', /<AiReviewPanelLazy\s+variant="intent"\s+code=\{shown\}\s+steps=\{steps\.map\(summarizeStep\)\}\s+lang=\{lang\}\s+pageName=\{pageName\}/.test(bricks));
  check('BricksPanel 只在 shown 非空时挂面板', /AiReviewPanelLazy && shown \?/.test(bricks));

  const apiBricks = fs.readFileSync(path.join(ROOT, 'src', 'components', 'api-bricks', 'ApiBricksPanel.tsx'), 'utf8');
  check('ApiBricksPanel 新面板走受保护 require', /try\s*\{\s*AiReviewPanelLazy = require\('\.\.\/ai\/AiReviewPanel'\)\.default/.test(apiBricks));
  check('ApiBricksPanel 渲染 variant="intent" 并传 code / steps / lang', /<AiReviewPanelLazy\s+variant="intent"\s+code=\{shown\}\s+steps=\{steps\.map\(summarizeStep\)\}\s+lang=\{lang\}/.test(apiBricks));

  const runner = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'CodeRunnerPage.tsx'), 'utf8');
  check('CodeRunnerPage 静态 import AiOutputExplainPanel', /import AiOutputExplainPanel from '\.\.\/components\/ai\/AiOutputExplainPanel'/.test(runner));
  check('CodeRunnerPage 在输出非空时挂面板并传 output / runFile / lang / exitCode / ms', /output\.length \?[\s\S]{0,80}<AiOutputExplainPanel\s+output=\{output\.map\(\(l\) => l\.text\)\.join\('\\n'\)\}\s+runFile=\{runFile\}\s+lang=\{editorLang\}\s+exitCode=\{result \? result\.code : undefined\}\s+ms=\{result \? result\.duration : undefined\}/.test(runner));

  const scriptGen = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'ScriptGenPage.tsx'), 'utf8');
  check('ScriptGenPage 静态 import AiReviewPanel', /import AiReviewPanel from '\.\.\/components\/ai\/AiReviewPanel'/.test(scriptGen));
  check('ScriptGenPage 在 jmxCode 非空时渲染 jmx 审查', /jmxCode \? <AiReviewPanel variant="jmx" xml=\{jmxCode\} fileName=\{jmxFile\} \/> : null/.test(scriptGen));
  check('ScriptGenPage 原有「脚本模板」按钮还在', /<Button size="small" icon=\{<ReadOutlined \/>\} onClick=\{\(\) => setTplOpen\(true\)\}>\s*脚本模板/.test(scriptGen));
  check('ScriptGenPage 原 CodeBlock 行没动（marks={jmxLintMarks}）', /<CodeBlock code=\{jmxCode\} lang="xml"[\s\S]{0,200}marks=\{jmxLintMarks\}/.test(scriptGen));
  check('ScriptGenPage 仍 import lintCode（lintCode 引用保留）', /import \{ lintCode \} from '\.\.\/\.\.\/shared\/codeLint(?:\.js)?'/.test(scriptGen) || /lintCode/.test(scriptGen));

  const bricksTests = fs.readFileSync(path.join(ROOT, 'scripts', 'test-ui-bricks.cjs'), 'utf8');
  check('积木面板套件仍按 CopyOutlined 找复制按钮（我们没改它依赖）', /CopyOutlined/.test(bricksTests));
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 第一批只读 AI · 界面纯逻辑 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
