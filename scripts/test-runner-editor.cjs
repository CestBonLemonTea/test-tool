'use strict';
/**
 * 「代码调试」页代码编辑器（src/components/CodeEditor.tsx）测试
 *
 * ============================================================
 * 这份测试盯什么
 * ============================================================
 * 1. **页面真的换上了编辑器**：CodeRunnerPage 里不再有那块裸 textarea，改成 <CodeEditor>；
 *    插入模板还得能从 ref 里拿到 selectionStart（这条一丢，导入模板就插到末尾去了）。
 * 2. **语言映射真跑**：把 CodeEditor.tsx 用 esbuild 转成 CJS，直接调 editorLangFor()
 *    —— groovy / pytest / python / java / javascript / maven 六种输入逐个对结果。
 *    不是正则猜，是真执行。
 * 3. **高亮真的调了**：CodeEditor 从 shared/codeHighlight.js 引 highlight，
 *    在 useMemo 里按 value+langKey 记忆；页面把 editorLang 传下去。
 *    顺手真跑一遍 highlight，确认 groovy / python 都能出 token（不然语言传对了也是白传）。
 * 4. **两层重叠的规矩不能丢**：pre 在高亮层（absolute + pointer-events:none）、
 *    textarea 文字透明但光标可见、两边都 white-space:pre 不折行、
 *    textarea wrap="off"、onScroll 把 scrollTop / scrollLeft 抄给 pre。
 * 5. **不许写死颜色**：CodeEditor 里一个十六进制颜色都不能有（换主题会变黑块，
 *    模板抽屉的 #1e2233 就是反例）。
 * 6. **Ctrl+Enter 还在**：页面走 useHotkeys（不是 textarea.onKeyDown，避免触发两次），
 *    并且 CodeEditor 不自己再挂一份 keydown。
 * 7. **placeholder 两句文案都还在**（groovy / 非 groovy），且是渲染出来的、不是丢了。
 *
 * 跑法：npm run test:one -- test-runner-editor.cjs
 */
const fs = require('fs');
const path = require('path');
const esbuild = require(path.join(__dirname, '..', 'node_modules', 'esbuild'));

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'src', 'pages', 'CodeRunnerPage.tsx');
const EDITOR = path.join(ROOT, 'src', 'components', 'CodeEditor.tsx');
const HIGHLIGHT = path.join(ROOT, 'shared', 'codeHighlight.js');

const results = [];
const check = (name, cond, extra) => {
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
};

const read = (p) => fs.readFileSync(p, 'utf8');
const pageSrc = read(PAGE);
const editorSrc = read(EDITOR);
const { highlight } = require(HIGHLIGHT);

/* ============================================================
 * 1. 页面接线：裸 textarea 没了，换成 CodeEditor
 * ============================================================ */
check('页面文件存在且引用了 CodeEditor', /import CodeEditor[^\n]*from '\.\.\/components\/CodeEditor'/.test(pageSrc), 'no import');
check('页面里不再有裸 <textarea> 编辑器', !/<textarea/.test(pageSrc), 'bare textarea remains');
check('页面用 <CodeEditor 渲染代码区', /<CodeEditor/.test(pageSrc), 'component not mounted');
check('编辑器仍挂在 !isMaven 分支（Maven 模式不显示）', /!\s*isMaven\s*\?/.test(pageSrc), 'maven branch changed');

/* 插入模板：必须还能拿到真实 textarea 的选区 */
check('插入模板仍读 textareaRef.current 的 selectionStart', /textareaRef\.current/.test(pageSrc) && /selectionStart/.test(pageSrc), 'selection lost');
check('editorLang 由 editorLangFor 算出', /editorLangFor\(\s*runnerKey/.test(pageSrc), 'mapping not used');
check('页面把 editorLang 传给编辑器', /lang=\{editorLang\}/.test(pageSrc), 'lang not passed');

/* ============================================================
 * 2. 语言映射：真跑 CodeEditor 里的 editorLangFor
 * ============================================================ */
function loadEditorModule() {
  const built = esbuild.buildSync({
    entryPoints: [EDITOR],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'transform',
    write: false,
    external: ['react']
  });
  const code = built.outputFiles[0].text;
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(require, mod, mod.exports, EDITOR, path.dirname(EDITOR));
  return mod.exports;
}

let editorMod = null;
try {
  editorMod = loadEditorModule();
} catch (e) {
  check('CodeEditor.tsx 能被 esbuild 转成模块', false, String(e && e.message).slice(0, 200));
}
check('CodeEditor.tsx 能被 esbuild 转成模块', !!(editorMod && typeof editorMod.editorLangFor === 'function'), 'editorLangFor missing');

if (editorMod && typeof editorMod.editorLangFor === 'function') {
  const map = editorMod.editorLangFor;
  check('Groovy(JMeter) → groovy', map('groovy', '') === 'groovy', map('groovy', ''));
  check('pytest → python', map('pytest', '') === 'python', map('pytest', ''));
  check('python → python', map('python', '') === 'python', map('python', ''));
  check('java（单文件）→ java', map('java', 'java') === 'java', map('java', 'java'));
  // 高亮器没有 javascript 词表：认不出来就交回 'auto'，让 detectLang 按内容兜底
  check('javascript → auto（不硬塞错语言）', map('javascript', 'javascript') === 'auto', map('javascript', 'javascript'));
  check('maven → auto（本来就不显示编辑器）', map('maven', '') === 'auto', map('maven', ''));
  // 大小写 / 空值不能炸
  check('GROOVY 大写也认', map('GROOVY', '') === 'groovy', map('GROOVY', ''));
  check('空 runnerKey 不抛错且回 auto', map('', '') === 'auto', map('', ''));
}

/* ============================================================
 * 3. 高亮真的调了，而且语言跟着运行器走
 * ============================================================ */
check('换编辑器没把 highlight 丢掉', /import \{[^}]*highlight[^}]*\} from '\.\.\/\.\.\/shared\/codeHighlight\.js'/.test(editorSrc), 'highlight not imported');
check('highlight 在 useMemo 里按 value + langKey 记忆', /useMemo\(\(\)\s*=>\s*highlight\(value,\s*langKey\)/.test(editorSrc), 'no memo');
check('langKey 随 tex/lang 变化（auto 时 detectLang 兜底）', /detectLang\(value\)/.test(editorSrc) && /normalizeLang\(lang\)/.test(editorSrc), 'langKey broken');

// 真跑两种语言，确认 token 真的分出来了（否则语言传对也没用）
{
  const groovy = 'def name = "abc"\nif (vars.get("x")) { println name }';
  const gToks = highlight(groovy, 'groovy');
  check('highlight(groovy) 出 keyword token', gToks.some((t) => t.type === 'keyword' && t.text === 'def'), 'no def keyword');
  check('highlight(groovy) 出 string token', gToks.some((t) => t.type === 'string'), 'no string');
  check('highlight 无损（拼回去等于原文）', gToks.map((t) => t.text).join('') === groovy, 'lossy');

  const py = 'import pytest\n\ndef test_a():\n    assert 1 == 1';
  const pToks = highlight(py, 'python');
  check('highlight(python) 出 keyword token', pToks.some((t) => t.type === 'keyword'), 'no keyword');
  check('highlight(python) 无损', pToks.map((t) => t.text).join('') === py, 'lossy');
}

/* ============================================================
 * 4. 两层重叠结构 + 滚动同步
 * ============================================================ */
check('高亮层是 <pre aria-hidden>', /<pre\s+ref=\{preRef\}\s+aria-hidden="true"/.test(editorSrc), 'no pre layer');
check('高亮层不吃鼠标（pointer-events: none）', /pointerEvents:\s*'none'/.test(editorSrc), 'pre intercepts clicks');
check('textarea 文字透明但光标保留', /color:\s*'transparent'/.test(editorSrc) && /caretColor:\s*'var\(--text\)'/.test(editorSrc), 'caret hidden');
check('两层都不折行（white-space: pre）', (editorSrc.match(/whiteSpace:\s*(FOX\.whiteSpace|'pre')/g) || []).length >= 2, 'wrapping differs');
check('textarea 用 wrap="off"', /wrap="off"/.test(editorSrc), 'textarea wraps');
check('textarea 在文档流里决定高度（不是 absolute）', !/position:\s*'absolute'[\s\S]{0,200}?textarea/.test(editorSrc), 'textarea absolute');
check('onScroll 把 scrollTop / scrollLeft 抄给高亮层', /pre\.scrollTop = ta\.scrollTop/.test(editorSrc) && /pre\.scrollLeft = ta\.scrollLeft/.test(editorSrc), 'scroll not synced');
check('末尾空行补偿一行（textarea 多出的那行）', /paddingBottom:\s*ONE_LINE/.test(editorSrc), 'trailing line mismatch');
check('token 复用 .code-block-tok.is-* 配色', /'code-block-tok is-' \+ t\.type/.test(editorSrc), 'token classes lost');
check('选区背景半透明（否则选中时透明字把下层盖住、什么都看不见）', /textarea::selection\{background:color-mix\(/.test(editorSrc), 'selection opaque → invisible text');
check('选区样式只作用于本组件 .ced-wrap', /\.ced-wrap textarea::selection/.test(editorSrc) && !/^\s*textarea::selection/m.test(editorSrc), 'selection style leaks globally');
check('pre 宽高跟 textarea 客户区走（ResizeObserver + clientWidth/clientHeight）', /new ResizeObserver/.test(editorSrc) && /ta\.clientHeight/.test(editorSrc) && /ta\.clientWidth/.test(editorSrc), 'box not synced');
check('外部 textareaRef 仍被赋上真 textarea（插入模板要用）', /textareaRef\.current = el/.test(editorSrc), 'textareaRef not bridged');

/* ============================================================
 * 5. 不许写死颜色（styles.css 的变量才能跟主题）
 * ============================================================ */
const hexColors = editorSrc.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
check('CodeEditor 里没有十六进制颜色', hexColors.length === 0, hexColors);
check('背景 / 边框 / 文字都取 CSS 变量', /background:\s*focused \? 'var\(--surface\)' : 'var\(--bg-subtle\)'/.test(editorSrc) && /'var\(--primary\)'/.test(editorSrc) && /color:\s*'var\(--text\)'/.test(editorSrc), 'hardcoded theme colors');
check('没有 rbga/rgb 写死底色', !/rgba?\(\s*\d+\s*,/.test(editorSrc), 'rgb() found');

/* ============================================================
 * 6. Ctrl+Enter 绑定还在（全局 useHotkeys，不重复挂 textarea）
 * ============================================================ */
check('页面仍有 useHotkeys', /useHotkeys\(/.test(pageSrc), 'hotkeys gone');
check("页面仍绑 'Ctrl+Enter' 且指向运行", /'Ctrl\+Enter':\s*\(\)\s*=>\s*\{\s*\n?\s*void doRun\(\)/.test(pageSrc), 'Ctrl+Enter lost');
check('CodeEditor 不再自己挂 onKeyDown（避免双触发）', !/onKeyDown=/.test(editorSrc), 'duplicate keydown');
check('编辑器保留 aria-keyshortcuts 提示', /aria-keyshortcuts="Control\+Enter"/.test(editorSrc), 'a11y hint lost');

/* ============================================================
 * 7. placeholder 两句文案都在，并且是组件渲染的
 * ============================================================ */
check('页面保留 groovy 那句 placeholder', pageSrc.indexOf('右上角「导入模板」可插入现成断言/提取器') >= 0, 'groovy hint lost');
check('页面保留非 groovy 那句 placeholder', /'在这里写代码，Ctrl\+Enter 运行'/.test(pageSrc), 'plain hint lost');
check('placeholder 真的传进编辑器并渲染', /placeholder=\{/.test(pageSrc) && /!value && placeholder/.test(editorSrc), 'placeholder dropped');
check('空内容提示用主题色 var(--muted)', /color:\s*'var\(--muted\)'/.test(editorSrc), 'hint color hardcoded');

/* ============================================================
 * 收尾
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 代码调试页编辑器测试 =====');
for (const r of results) {
  if (!r.ok) console.log('  FAIL  ' + r.name + (r.extra ? '  -> ' + r.extra : ''));
}
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
