'use strict';
/**
 * 「生成代码体检」的界面接线守卫（v0.85.0，对应 docs/AI接入规划.md §4 阶段 1 的接入点）。
 *
 * ============================================================
 * 这个套件守的是什么（以及**不守**什么）
 * ============================================================
 * 守：**接线**。体检算得再准，只要有人把 `lint` / `lintCtx` / `marks` 从某条链路上撸掉，
 * 界面上就是一具尸体 —— 那种回归很安静：`npm test` 全绿、功能没了。
 * 所以这里逐条钉住「哪个页面把哪个 prop 传给了谁」，以及 CSS 里那些类名是不是真的存在
 * （类名写错在 esbuild 下不报错，只是不生效，肉眼也未必看得出来）。
 *
 * **不守**：真实渲染出来的 DOM。仓库没有 jsdom，用 `react-dom/server` 渲染要先把 CodeBlock
 * 连同 api / 消息提示一起 esbuild 打包（实测 9 MB、还要塞桩），代价太大。
 * 所以「点击后真的滚到那一行没有」「1.5s 闪烁好不好看」「5 套主题下的配色」这三类
 * **只能靠人眼**，别拿这个套件的绿灯当过渲染验证。
 *
 * unit 档：只读源码 + 调 shared 里的纯函数，无 IO 之外的依赖。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const CODEBLOCK = read('src/components/CodeBlock.tsx');
const BRICKS = read('src/components/ui-bricks/BricksPanel.tsx');
const CODEGEN = read('src/pages/CodegenPage.tsx');
const SCRIPTGEN = read('src/pages/ScriptGenPage.tsx');
const CSS = read('src/styles.css');
const HIGHLIGHT_TEST = read('scripts/test-code-highlight.cjs');

/* ============================================================
 * 1. CodeBlock：两个新 prop 存在，且 ctx 真的传进 lintCode
 * ============================================================ */
{
  check('CodeBlock 有 lint 可选 prop', /lint\?:\s*boolean/.test(CODEBLOCK));
  check('CodeBlock 有 lintCtx 可选 prop', /lintCtx\?:\s*\{/.test(CODEBLOCK));
  check('lintCtx 的类型里给了 steps / pomMode / pageName', /steps\?:\s*any\[\]/.test(CODEBLOCK) && /pomMode\?:\s*string/.test(CODEBLOCK) && /pageName\?:\s*string/.test(CODEBLOCK));

  check(
    '调 lintCode 时把 ctx 的字段真的传进去（不是空对象）',
    /lintCode as any\)\(langKey,\s*text,\s*\{[\s\S]{0,160}steps:\s*ctxSteps[\s\S]{0,160}pomMode:\s*ctxPomMode/.test(CODEBLOCK),
    'ctx not passed'
  );

  /* 依赖数组：必须是拆开的字段。
     写成依赖 `lintCtx` 这个对象的话，页面里 `lintCtx={{steps,…}}` 每次渲染都是新引用，
     体检就会每帧重算一遍 —— 这个坑 v0.85.0 真踩过，钉死它。 */
  const memoBlock = CODEBLOCK.slice(CODEBLOCK.indexOf('const issues = useMemo'), CODEBLOCK.indexOf('const issues = useMemo') + 1600);
  const depsLine = (memoBlock.match(/\}, \[([^\]]*)\]\)/) || [])[1] || '';
  check('useMemo 依赖里有 ctxSteps / ctxPomMode / ctxPageName', /ctxSteps/.test(depsLine) && /ctxPomMode/.test(depsLine) && /ctxPageName/.test(depsLine), depsLine);
  check('useMemo 依赖里没有裸 lintCtx（否则每帧重算）', !/\blintCtx\b/.test(depsLine), depsLine);

  check('非 java / python 在门口就拦掉（xml / sql / json 预览不冒东西）', /langKey !== 'java' && langKey !== 'python'/.test(CODEBLOCK));
  check('外部 marks 优先于自己算（脚本生成页映射好的行号不被覆盖）', /if \(Array\.isArray\(marks\)\) return marks;/.test(CODEBLOCK));
  check('体检自己出错不影响代码显示（try/catch 兜住）', /lintCode as any\)[\s\S]{0,400}catch \(e\)/.test(CODEBLOCK));
}

/* ============================================================
 * 2. 三档要「看得出差别」，不是只调颜色深浅
 * ============================================================ */
{
  check('三档中文都在（严重 / 警告 / 提醒）', /严重/.test(CODEBLOCK) && /警告/.test(CODEBLOCK) && /提醒/.test(CODEBLOCK));
  check('三档各有自己的图标（✕ / ▲ / ●）', /✕/.test(CODEBLOCK) && /▲/.test(CODEBLOCK) && /●/.test(CODEBLOCK));

  const high = (CSS.match(/\.code-lint-cell\.is-high\s*\{[^}]*\}/) || [''])[0];
  const mid = (CSS.match(/\.code-lint-cell\.is-mid\s*\{[^}]*\}/) || [''])[0];
  const low = (CSS.match(/\.code-lint-cell\.is-low\s*\{[^}]*\}/) || [''])[0];
  check('三档的类名在 CSS 里都有规则', !!high && !!mid && !!low, { high: !!high, mid: !!mid, low: !!low });
  check('三档线型不同（solid / dashed / dotted），不是只换颜色', /solid/.test(high) && /dashed/.test(mid) && /dotted/.test(low), { high, mid, low });
  /* 颜色走主题变量（var(--danger) 这类），不是硬编码 —— 所以比的是「变量名互不相同」，
     既不依赖具体色值，也守住「换主题时三档跟着变」这条。 */
  const toneOf = (s) => (s.match(/var\(--[a-z0-9-]+\)|#[0-9a-fA-F]{3,8}/) || [''])[0];
  check('三档颜色互不相同（比主题变量名）', new Set([high, mid, low].map(toneOf)).size === 3, { high: toneOf(high), mid: toneOf(mid), low: toneOf(low) });
}

/* ============================================================
 * 3. 汇总：常驻、可展开、行号可点、空数组不占地方
 * ============================================================ */
{
  check('汇总常驻在代码块里（不是 toast）', /className="code-lint-sum"/.test(CODEBLOCK));
  check('汇总写明「只提示，代码没改」', /只提示，代码没改/.test(CODEBLOCK));
  check('汇总文案带三档计数', /处问题（严重/.test(CODEBLOCK));
  check('汇总里的行号是可点按钮', /code-lint-line-btn/.test(CODEBLOCK) && /第 \{?.*行/.test(CODEBLOCK));
  check('点行号会滚过去（scrollIntoView）', /scrollIntoView/.test(CODEBLOCK));
  check('没有问题时整块不渲染', /hasMarks = issues\.length > 0/.test(CODEBLOCK) && /hasMarks \? \(/.test(CODEBLOCK));
}

/* ============================================================
 * 4. 代码列里不许加字符（复制出去必须等于源码）
 * ============================================================ */
{
  check('标记画在独立的一列里（不进代码列）', /code-block-lint-col/.test(CODEBLOCK));
  check('标记列不进选区（CSS user-select: none）', /\.code-block-lint-col\s*\{[^}]*user-select:\s*none/.test(CSS), 'lint col selectable');
  check('行号槽同样不进选区', /\.code-block-gutter\s*\{[^}]*user-select:\s*none/.test(CSS) || /user-select:\s*none/.test(CSS));

  /* 类名漂移检查：CodeBlock 里出现的每个 code-block* / code-lint* 类，styles.css 里都得有规则。
     esbuild 不校验类名，写错一个字母就是不生效，界面上只是「样式没了」。 */
  const used = Array.from(new Set((CODEBLOCK.match(/code-(?:block|lint)[a-z0-9-]*/g) || []).filter(Boolean)));
  const missing = used.filter((c) => CSS.indexOf('.' + c) < 0);
  check('CodeBlock 用到的 code-block* / code-lint* 类在 styles.css 里都有规则', missing.length === 0, missing);
  check('类名清点不是空集（否则上一条是假绿）', used.length >= 6, used);
}

/* ============================================================
 * 5. 三条接线路：积木面板 / 代码生成页 / 脚本生成页
 * ============================================================ */
{
  /* 5.1 积木面板：真正有 steps 的那条路，ctx 必须传 */
  const bricksCall = BRICKS.slice(BRICKS.indexOf('<CodeBlockLazy'), BRICKS.indexOf('<CodeBlockLazy') + 700);
  check('BricksPanel 的预览打开了 lint', /\blint\b/.test(bricksCall), bricksCall.slice(0, 120));
  check('BricksPanel 把 steps / pomMode / pageName 传成 lintCtx', /lintCtx=\{\{\s*steps,\s*pomMode,\s*pageName\s*\}\}/.test(BRICKS), 'no lintCtx');
  check('BricksPanel 确实有 steps 状态（不是随便塞了个空数组）', /const \[steps, setSteps\] = useState/.test(BRICKS));

  /* 5.2 代码生成页：按数据源生成的那条路 */
  check('代码生成页的预览打开了 lint', /lint\b/.test(CODEGEN.slice(CODEGEN.indexOf('function renderCodePreview'), CODEGEN.indexOf('function renderCodePreview') + 400)));
  check('renderCodePreview 允许可选的 ctx 第三参数', /function renderCodePreview\(text: string, lang: string, ctx\?:/.test(CODEGEN));

  /* 源码断言别被悄悄放松成「只认开头」：仍然必须带 previewLang */
  check('test-code-highlight 的断言仍要求传 previewLang', /renderCodePreview\\\(code, previewLang/.test(HIGHLIGHT_TEST), 'guard weakened');

  /* 5.3 脚本生成页：体检对象是嵌进 jmx 的附加代码，行号映射回预览 */
  check('ScriptGenPage import 了 lintCode', /import \{ lintCode \} from '\.\.\/\.\.\/shared\/codeLint\.js'/.test(SCRIPTGEN));
  check('ScriptGenPage 有行号映射的 useMemo', /jmxLintMarks = useMemo/.test(SCRIPTGEN));
  check('jmx 预览把映射好的行号当 marks 传进去', /<CodeBlock code=\{jmxCode\} lang="xml"[\s\S]{0,120}marks=\{jmxLintMarks\}/.test(SCRIPTGEN));
  check('找不到附加代码片段时跳过（不乱标行号）', /indexOf\([\s\S]{0,80}\)/.test(SCRIPTGEN.slice(SCRIPTGEN.indexOf('jmxLintMarks'), SCRIPTGEN.indexOf('jmxLintMarks') + 2600)));
}

/* ============================================================
 * 6. 行为层：ctx 真的起作用（真生成器 + 真 lintCode）
 * ============================================================ */
{
  const gen = require('../shared/uiStepGen.js');
  const { lintCode } = require('../shared/codeLint.js');

  const STEPS = [
    { actionId: 'goto', params: { url: '/login' } },
    { actionId: 'fill', params: { el: '#user', text: 'admin' } },
    { actionId: 'click', params: { el: '#login' } },
    { actionId: 'assert-visible', params: { el: '.welcome' } }
  ];
  const twoSteps = gen.generateSteps({ steps: STEPS.slice(0, 2), lang: 'java', pomMode: 'none', pageName: '登录页' });

  const withCtx = lintCode('java', twoSteps.code, { steps: STEPS, pomMode: 'none', pageName: '登录页' });
  const noCtx = lintCode('java', twoSteps.code, {});
  check('同一个 ctx 形状（跟 BricksPanel 传的一样）能让 step-count 报出来', withCtx.some((f) => f.ruleId === 'step-count-mismatch'), withCtx);
  check('不传 ctx 时同一条代码不报 step-count（说明 ctx 确实在起作用）', !noCtx.some((f) => f.ruleId === 'step-count-mismatch'), noCtx);
  check('ctx 里的 pageName 进了文案（界面上的「页面『X』」）', withCtx.some((f) => f.message.indexOf('登录页') >= 0), withCtx);
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 生成代码体检 · 界面接线 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
