'use strict';
/**
 * 集合页工具行高度契约（v1.3.2）。
 *
 * ============================================================
 * 为什么单独一个套件
 * ============================================================
 * v1.3.1 把搜索 / 排序 / 筛选从页头 `.pg-bar` 搬到列表上方的 `.collection-tools`，
 * 做成 `position: sticky`，表头靠 `sticky={{ offsetHeader }}` 让位。
 *
 * 问题是**同一个 48px 在三个地方各写了一份**：
 *   ① src/components/CollectionPage.tsx 的 `COLLECTION_TOOLS_H`（JS 侧，喂给 antd）
 *   ② src/styles/02-shell.css 的 `.collection-tools { height }`（工具行实际高度）
 *   ③ src/styles/02-shell.css 的 `.pg-body:has(.collection-tools) … th { top }`
 *      （纯 CSS 表头让位，antd 的 offsetHeader 对我们这套 CSS sticky 不生效）
 *
 * 三处只要有一处跑偏，界面上就是两种固定症状，而且都不报错：
 *   · CSS 高度 > 常量 → 表头钻到工具行底下，第一行数据被盖住半截；
 *   · CSS 高度 < 常量 → 工具行下面空一条缝，滚起来能看到表体从缝里穿过去。
 * v1.3.1 发版当天就因为①和②不相等翻过一次（见 docs/changelog.md）。
 *
 * 所以这里钉的是「源级契约」：读文件做断言，不跑 electron、不起浏览器。
 * 这类数字改错时单元测试不会红、TypeScript 也不会报，只有人能看出来 ——
 * 而这种活最不该靠人眼。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PAGE = path.join(ROOT, 'src', 'components', 'CollectionPage.tsx');
const SHELL = path.join(ROOT, 'src', 'styles', '02-shell.css');
/** 片段顺序与 scripts/build-styles.cjs 的 ORDER 一致；「别处偷偷改高度」要在全片段里查 */
const FRAGMENTS = ['01-tokens.css', '02-shell.css', '03-pages.css', '04-antd.css', '05-features.css'];

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const read = (p) => fs.readFileSync(p, 'utf8');

/**
 * 取某个选择器的规则体，只认「行首 + 选择器 + {」这种整条规则。
 *
 * 必须这么精确：`.collection-tools` 后面还挂着一堆后代规则
 * （`.collection-tools .ant-input-affix-wrapper { height: 30px }`），
 * 拿全文第一个 `height` 会正好取到 30 —— 那样这条测试就成了摆设。
 * 同名规则出现多次时取最后一次（CSS 里后写的赢）。
 */
const ruleBody = (css, sel) => {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp('(?:^|\\n)[ \\t]*' + esc + '\\s*\\{([^}]*)\\}', 'g');
  let body = null;
  let m;
  while ((m = re.exec(css))) body = m[1];
  return body === null ? null : String(body).replace(/\/\*[\s\S]*?\*\//g, '');
};

/* ---------- 1. TS 侧：常量本身 ---------- */
const pageSrc = read(PAGE);
const tsMatch = pageSrc.match(/const\s+COLLECTION_TOOLS_H\s*=\s*(\d+)\s*;/);
const tsH = tsMatch ? Number(tsMatch[1]) : NaN;

check('CollectionPage.tsx 声明了数值常量 COLLECTION_TOOLS_H', !!tsMatch, tsMatch && tsMatch[0]);
check(
  '常量是正整数（48 这种；不能写成表达式或 undefined）',
  Number.isInteger(tsH) && tsH > 0 && tsH < 200,
  tsH
);

/* ---------- 2. CSS 侧：工具行自己的 height ---------- */
const shellSrc = read(SHELL);
const toolsBody = ruleBody(shellSrc, '.collection-tools');
const cssHMatch = toolsBody && toolsBody.match(/(?:^|[\s;])height\s*:\s*(\d+)px\s*;/);
const cssH = cssHMatch ? Number(cssHMatch[1]) : NaN;

check('02-shell.css 里有 `.collection-tools` 整条规则', toolsBody !== null, 'rule not found');
check('该规则里能取到整数 px 的 height', Number.isInteger(cssH), toolsBody && toolsBody.trim().slice(0, 120));

/* ---------- 3. 核心契约：两处必须相等（失败时把两个数印在名字里） ---------- */
check(
  '工具行高度两处一致（CollectionPage.tsx = ' + (Number.isInteger(tsH) ? tsH : '?') +
    'px / 02-shell.css = ' + (Number.isInteger(cssH) ? cssH : '?') + 'px）',
  Number.isInteger(tsH) && Number.isInteger(cssH) && tsH === cssH,
  { COLLECTION_TOOLS_H: tsH, cssHeight: cssH, diff: cssH - tsH }
);

/* ---------- 4. 第三份拷贝：纯 CSS 的表头让位 top 也必须同数 ---------- */
const thBody = ruleBody(shellSrc, '.pg-body:has(.collection-tools) .ant-table-thead > tr > th');
const thTopMatch = thBody && thBody.match(/(?:^|[\s;])top\s*:\s*(\d+)px\s*;/);
const thTop = thTopMatch ? Number(thTopMatch[1]) : NaN;
check(
  '表头让位 top 也等于常量（top = ' + (Number.isInteger(thTop) ? thTop : '?') + 'px / 常量 = ' +
    (Number.isInteger(tsH) ? tsH : '?') + 'px）',
  Number.isInteger(thTop) && thTop === tsH,
  { thTop, tsH }
);

/* ---------- 5. TS 侧接线：这个常量真的交给了 Table ---------- */
const stickyRe = /sticky\s*=\s*\{\{\s*offsetHeader\s*:\s*COLLECTION_TOOLS_H\s*\}\}/g;
/**
 * 必须逐个匹配再筛，不能只取第一个：第 117 行的**注释**里就写着这句话
 * （「所以 `sticky={{ offsetHeader: COLLECTION_TOOLS_H }}` 必须等于 CSS 里…」），
 * 只认第一处会把注释当成接线，测试永远绿。
 * 判据是这处出现落在某个 `<Table` 之后、且中间没有 `</Table`（即确实在 Table 的 props 里）。
 */
let stickyHit = -1;
let tableBefore = false;
let m;
while ((m = stickyRe.exec(pageSrc))) {
  const at = m.index;
  const open = pageSrc.lastIndexOf('<Table', at);
  const close = pageSrc.lastIndexOf('</Table', at);
  if (open > close) {
    stickyHit = at;
    tableBefore = true;
  }
}
check('CollectionPage 把 sticky={{ offsetHeader: COLLECTION_TOOLS_H }} 传给了 Table', stickyHit >= 0, {
  insideTableProps: tableBefore
});
check(
  'offsetHeader 是常量名而不是写死的数字（写死就没有单一事实源）',
  stickyHit >= 0 && !/sticky\s*=\s*\{\{\s*offsetHeader\s*:\s*\d+/.test(pageSrc),
  ''
);

/* ---------- 6. 前提条件：工具行得真是 sticky 且贴顶 ---------- */
check(
  '`.collection-tools` 是 position: sticky + top: 0（offsetHeader 生效的前提）',
  !!toolsBody && /position\s*:\s*sticky/.test(toolsBody) && /(?:^|[\s;])top\s*:\s*0\s*;/.test(toolsBody),
  toolsBody && toolsBody.trim().slice(0, 120)
);

/* ---------- 7. 反向：不许有别的高度写法让实际高度偏离 height ---------- */
check(
  '`.collection-tools` 里没有 min-height / max-height（有的话实际高度就不再等于 height）',
  !!toolsBody && !/(?:min|max)-height\s*:/.test(toolsBody),
  toolsBody && toolsBody.trim().slice(0, 160)
);

/**
 * 全局 border-box 是「height: 48px 就等于渲染出来 48px」的前提：
 * 这条带子有 `border-bottom: 1px`，在 content-box 下实际会变成 49px，
 * 表头就又钻进去 1px（看起来像「差一个像素的缝」，最难查的那种）。
 */
const tokensSrc = read(path.join(ROOT, 'src', 'styles', '01-tokens.css'));
check(
  '全局 box-sizing: border-box（否则 1px 下边框会把实际高度撑成 49）',
  /(?:^|\n)\s*\*\s*\{[^}]*box-sizing\s*:\s*border-box/.test(tokensSrc),
  ''
);

/* ---------- 8. 反向：别的片段不许偷偷再写一份 height ---------- */
const otherHeights = FRAGMENTS.filter((f) => f !== '02-shell.css')
  .map((f) => {
    const body = ruleBody(read(path.join(ROOT, 'src', 'styles', f)), '.collection-tools');
    return body && /(?:^|[\s;])height\s*:/.test(body) ? f + ': ' + body.trim().replace(/\s+/g, ' ') : '';
  })
  .filter(Boolean);
check('其余 4 个样式片段里没有第二份 `.collection-tools` 高度声明', otherHeights.length === 0, otherHeights);

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 集合页工具行高度契约测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exitCode = failed.length ? 1 : 0;
