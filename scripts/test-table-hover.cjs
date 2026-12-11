'use strict';
/**
 * 表格行悬停（v0.76.4）。
 *
 * 起因：用户指着「接口记录」列表说「这个行悬停的阴影效果，给账号列表也加上，而且所有类似的页面都加上」。
 *
 * 为什么值得单独一道测试：
 *   antd 的 <Table> 自带行悬停，自己写的 <table>（.jmx-table / .tpl-table）没有 ——
 *   于是同一个应用里两种观感。补一条 CSS 很容易，**难的是以后新增表格时不会再漏**：
 *   所以这里既盯 CSS 规则本身，也把所有 .tsx 里的 <table> 扫一遍，
 *   凡是没挂 .jmx-table / .tpl-table 的裸表格直接判红。
 *
 * 顺带盯两个容易写错的点：
 *   1. 颜色必须是 CSS 变量。写死 #f5f5f5 的话切深色主题会变成一块惨白。
 *   2. 只加在 tbody 上。加到 tr 上会把表头也点亮，看起来像整行被选中。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const css = read('src', 'styles.css');

/** 去掉 CSS 注释：注释里会写「原本写死 --bg-subtle」，那是解释不是规则 */
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '');

/* ---------- 1. 规则本身 ---------- */
check(
  '.jmx-table 的行有悬停规则',
  /\.jmx-table\s+tbody\s+tr:hover[\s\S]{0,240}?background:\s*var\(--[\w-]+\)/.test(cssCode),
  'no .jmx-table row hover'
);
check(
  '.tpl-table 的行也有（模板库抽屉不是 .jmx-table）',
  /\.tpl-table\s+tbody\s+tr:hover[\s\S]{0,240}?background:\s*var\(--[\w-]+\)/.test(cssCode),
  'no .tpl-table row hover'
);
check(
  '.md-table 的行也有悬停（markdown 内容表格；进了白名单就得真有规则）',
  /\.md-table\s+tbody\s+tr:hover[\s\S]{0,240}?background:\s*var\(--[\w-]+\)/.test(cssCode),
  'no .md-table row hover'
);
check(
  '行悬停只打在 tbody 上（表头不该跟着亮）',
  !/thead\s+tr:hover/.test(cssCode),
  'thead hover present'
);
check(
  '没写死色值（写死的话切深色主题会变惨白）',
  !/tbody\s+tr:hover\s*\{[^}]*(#[0-9a-fA-F]{3,8}|rgba?\()/.test(cssCode),
  'hardcoded color'
);
check(
  '用的是全站 hover 底色 --fill（和其它 7 处 hover 一致）',
  /\.jmx-table\s+tbody\s+tr:hover[\s\S]{0,240}?background:\s*var\(--fill\)/.test(cssCode),
  'not --fill'
);

/* ---------- 2. 别又分裂成两套底色 ---------- */
// v0.76.4 之前 .data-multi-table 单独用过 --bg-subtle，两张表两种底色；已合并成一条
const trHoverRules = cssCode.match(/^\s*[^\n{}]*tbody\s+tr:hover[^{]*\{[^}]*\}/gm) || [];
check(
  '行悬停规则只有一处（不允许多张表各写一套底色）',
  trHoverRules.length === 1,
  trHoverRules
);

/* ---------- 3. 覆盖度：所有 <table> 都得在这两条选择器名下 ---------- */
function walkTsx(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', 'dist', 'release', 'release2', 'release3'].includes(e.name)) continue;
      out.push(...walkTsx(f));
    } else if (/\.tsx$/.test(f)) out.push(f);
  }
  return out;
}

const tables = [];
for (const f of walkTsx(path.join(ROOT, 'src'))) {
  const src = fs.readFileSync(f, 'utf8');
  const re = /<table\b[^>]*className="([^"]*)"/g;
  let m;
  while ((m = re.exec(src))) {
    tables.push({ file: path.relative(ROOT, f).replace(/\\/g, '/'), cls: m[1] });
  }
  // 反例：<table> 没写 className 就必然漏掉悬停
  const bare = /<table\b(?![^>]*className=)[^>]*>/.test(src);
  if (bare) tables.push({ file: path.relative(ROOT, f).replace(/\\/g, '/'), cls: '(无 className)' });
}

check('扫到了表格（不然覆盖度检查是空的、等于没测）', tables.length >= 10, tables.length);

/**
 * 覆盖度口径：应用自己的数据表必须挂 .jmx-table / .tpl-table；
 * markdown 渲染器产出的内容表格（src/components/Markdown.tsx）挂的是 .md-table，
 * 和这两条选择器一起算通过。
 *
 * 为什么 markdown 表格不挂 .jmx-table：
 *   .jmx-table 是「数据表」那套（只有下边框 + 行悬停），而 markdown 表格的样式
 *   由 .kb-md / .markdown-body 两套规则决定（1px 全边框）。
 *   styles.css 里 .jmx-table 写在 .markdown-body th/td 之后，同一优先级后者被覆盖，
 *   详情抽屉里的 markdown 表格会突然只剩底线。所以给它单独一个类名。
 */
const covered = tables.filter((t) => /(^|\s)(jmx-table|tpl-table|md-table)(\s|$)/.test(t.cls));
const missed = tables.filter((t) => !covered.includes(t));
check(
  '所有 <table> 都挂了 .jmx-table / .tpl-table（markdown 内容表格用 .md-table）',
  missed.length === 0,
  missed.map((t) => t.file + ' :: ' + t.cls)
);

/* 用户点名的那张：详情抽屉里的账号表 */
const acct = tables.find((t) => /accounts-table/.test(t.cls));
check('账号表在覆盖范围内（用户点名的那张）', !!acct && /jmx-table/.test(acct.cls), acct);

/* ---------- 4. 变量真的存在 ---------- */
const fillDefs = (cssCode.match(/--fill\s*:/g) || []).length;
check('--fill 至少定义了一处（主题里没删掉）', fillDefs >= 1, fillDefs);

/* ---------- 5. 接线：账号表确实在详情抽屉里被渲染 ---------- */
const detail = read('src', 'components', 'RecordDetail.tsx');
check('详情抽屉渲染 AccountsEditor', /<AccountsEditor\b/.test(detail), 'not rendered');
const accountsEditor = read('src', 'components', 'AccountsEditor.tsx');
check('AccountsEditor 的表格带 accounts-table 类', /className="jmx-table accounts-table"/.test(accountsEditor), 'class changed');

const failed = results.filter((r) => !r.ok);
console.log('===== 表格行悬停测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
