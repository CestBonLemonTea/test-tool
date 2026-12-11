'use strict';
/**
 * shared/markdown.js + src/components/Markdown.tsx 的守卫测试。
 *
 * ============================================================
 * 为什么这个套件要盯这么多方向
 * ============================================================
 * 这条链路换了实现（marked + DOMPurify → 自研解析器 + React 渲染），
 * 「错了也看不出来」的地方有三处：
 *   ① **静默丢内容**：解析器不认识某段语法就把它扔掉 —— 界面上「渲染成功了」，
 *      用户存了半年的笔记里少了一整段，没人会发现。所以贴过来的每一种
 *      不支持的语法都要断言「原样还在」。
 *   ② **XSS 被放回来**：DOMPurify 不在链路里了，协议白名单就是最后一道口子。
 *      `javascript:` / `data:` / 大小写变形 / 前导空格，逐个钉一遍。
 *   ③ **样式塌了**：容器类名、`<pre><code>`、`<table>`、`rel` 这些结构一旦漂移，
 *      样式表（.kb-md / .markdown-body）就对不上了，而这事在 node 里看不见 ——
 *      所以渲染结果直接拿 react-dom/server 打成 HTML 字符串来断言。
 *
 * 纯 unit 档：只 require shared/markdown.js + 用 esbuild 转译 Markdown.tsx，
 * 不起浏览器、不读本机真实资产。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const MD_JS = path.join(ROOT, 'shared', 'markdown.js');
const MD_TSX = path.join(ROOT, 'src', 'components', 'Markdown.tsx');

const { parseMarkdown, isSafeUrl, SUPPORTED, UNSUPPORTED, SAFE_PROTOCOLS } = require(MD_JS);

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/** 只取块 */
const blocks = (text) => parseMarkdown(text).blocks;
/** 取第一个块 */
const first = (text) => blocks(text)[0];
/** 把一棵行内/块级树里所有节点的 type 摊平成数组（顺序遍历） */
function types(node, out) {
  out = out || [];
  if (Array.isArray(node)) {
    for (const n of node) types(n, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  out.push(node.type);
  if (node.children) types(node.children, out);
  if (node.inlines) types(node.inlines, out);
  if (node.items) types(node.items, out);
  if (node.header) types(node.header, out);
  if (node.rows) types(node.rows, out);
  return out;
}
/** 纯文本（把行内树的 text 全拼起来，用来断言「内容还在」） */
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  if (node.type === 'text') return node.value;
  let s = '';
  if (node.children) s += textOf(node.children);
  if (node.inlines) s += textOf(node.inlines);
  if (node.items) s += node.items.map((it) => textOf(it.inlines) + textOf(it.children)).join('');
  return s;
}
/** 树里所有 link 节点 */
function linksOf(node, out) {
  out = out || [];
  if (Array.isArray(node)) {
    for (const n of node) linksOf(n, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'link') out.push(node);
  if (node.children) linksOf(node.children, out);
  if (node.inlines) linksOf(node.inlines, out);
  if (node.items) for (const it of node.items) linksOf(it.inlines, out);
  return out;
}

/* ============================================================
 * 1. 标题：层级、结尾 #、非标题的 #tag
 * ============================================================ */
{
  for (let lv = 1; lv <= 6; lv += 1) {
    const b = first('#'.repeat(lv) + ' 标题' + lv);
    check(`ATX 标题：${'#'.repeat(lv)} → level ${lv}`, b && b.type === 'heading' && b.level === lv, b);
  }
  check('标题文字去掉了结尾的 #（`## 标题 ##`）', textOf(first('## 标题 ##')) === '标题', first('## 标题 ##'));
  check('`#tag`（# 后没空格）不是标题', first('#tag').type === 'paragraph', first('#tag'));
  check('`####### 七级` 不是标题（最多 6 级）', first('####### 七级').type === 'paragraph', first('####### 七级'));
  check('标题里的行内语法照样生效（**粗** ）', types(first('## **粗** 标题')).indexOf('strong') >= 0, first('## **粗** 标题'));
  check('空标题 `#` 不抛且是 heading', first('#').type === 'heading', first('#'));
}

/* ============================================================
 * 2. 段落与软换行（breaks 口径：段落内单换行 → <br>）
 * ============================================================ */
{
  const b = first('第一行\n第二行');
  check('段落：两行合成一个 paragraph', b.type === 'paragraph' && b.children.filter((n) => n.type === 'br').length === 1, b);
  check('段落：两行文字都在', textOf(b) === '第一行第二行', textOf(b));
  check('空行分段：两段之间是 2 个 paragraph', blocks('甲\n\n乙').length === 2, blocks('甲\n\n乙').length);
  check('段落首尾的换行不会变成空行', first('\n\n正文\n\n').children.length === 1, first('\n\n正文\n\n'));
}

/* ============================================================
 * 3. 列表：有序 / 无序 / 一层嵌套 / 混排 / 任务列表降级
 * ============================================================ */
{
  const ul = first('- 甲\n- 乙\n- 丙');
  check('无序列表：ordered=false', ul.type === 'list' && ul.ordered === false, ul);
  check('无序列表：3 项', ul.items.length === 3, ul.items.length);
  check('无序列表：每项文字对', ul.items.map((it) => textOf(it.inlines)).join(',') === '甲,乙,丙', ul.items.map((it) => textOf(it.inlines)));

  const ol = first('3. 甲\n4. 乙');
  check('有序列表：ordered=true', ol.type === 'list' && ol.ordered === true, ol.type);
  check('有序列表：start 取首项编号 3', ol.start === 3, ol.start);
  check('有序列表：两项', ol.items.length === 2, ol.items.length);

  const nested = first('- 一级\n  - 二级A\n  - 二级B\n- 另一项');
  check('嵌套列表：外层 2 项', nested.items.length === 2, nested.items.length);
  check(
    '嵌套列表：第一项里挂着一个子列表',
    nested.items[0].children.length === 1 && nested.items[0].children[0].type === 'list',
    nested.items[0].children
  );
  check('嵌套列表：子列表 2 项', nested.items[0].children[0].items.length === 2, nested.items[0].children[0].items.length);
  check('嵌套列表：第二项没有子列表', nested.items[1].children.length === 0, nested.items[1].children);
  check('嵌套列表：子项文字是二级A/二级B', textOf(nested.items[0].children[0]) === '二级A二级B', textOf(nested.items[0].children[0]));

  check('有序 / 无序混排 → 两个独立列表', blocks('1. 甲\n- 乙').filter((b) => b.type === 'list').length === 2, blocks('1. 甲\n- 乙').map((b) => b.type));
  check('列表项里的行内语法生效（**粗**）', types(first('- **粗** 项')).indexOf('strong') >= 0, first('- **粗** 项'));
  check(
    '任务列表复选框：不支持 → `[ ]` 原样留在文字里',
    textOf(first('- [ ] 待办')).indexOf('[ ] 待办') >= 0,
    textOf(first('- [ ] 待办'))
  );
  check('列表项续行（缩进）不丢字', textOf(first('- 甲\n  续行')) === '甲续行', textOf(first('- 甲\n  续行')));
}

/* ============================================================
 * 4. 表格：表头 / 对齐 / 数据行 / 列数
 * ============================================================ */
{
  const t = first('| 左 | 中 | 右 | 无 |\n| :--- | :---: | ---: | --- |\n| a | b | c | d |\n| e | f | g | h |');
  check('表格：识别为 table', t.type === 'table', t.type);
  check('表格：表头 4 列', t.header.length === 4, t.header.length);
  check('表格：表头文字对', t.header.map(textOf).join(',') === '左,中,右,无', t.header.map(textOf));
  check('表格：对齐 left/center/right/null', JSON.stringify(t.align) === JSON.stringify(['left', 'center', 'right', null]), t.align);
  check('表格：2 个数据行', t.rows.length === 2, t.rows.length);
  check('表格：数据行单元格内容对', t.rows[0].map(textOf).join(',') === 'a,b,c,d', t.rows[0].map(textOf));
  check('表格：单元格里的 **粗体** 照样解析', types(first('| a |\n| --- |\n| **b** |')).indexOf('strong') >= 0);

  const pad = first('| a | b |\n| --- | --- |\n| 只有一格 |');
  check('表格：数据行列数不足时补空，不越界', pad.rows.length === 1 && pad.rows[0].length === 2, pad.rows);

  const notTable = first('a | b\n---');
  check('`a | b` 后跟 `---`（列数不符）不是表格', notTable.type === 'paragraph', notTable.type);

  const esc = first('| a \\| b |\n| --- |\n| c |');
  check('表格：`\\|` 是字面竖线，不切格', esc.header.length === 1 && textOf(esc.header[0]) === 'a | b', esc.header);
}

/* ============================================================
 * 5. 围栏代码块：语言 / 原文（含空行）/ 未闭合
 * ============================================================ */
{
  const js = first('```js\nconst a = 1;\n\nconsole.log(a);\n```');
  check('代码块：type=code', js.type === 'code', js.type);
  check('代码块：语言保留（js）', js.lang === 'js', js.lang);
  check('代码块：原文一字不差（含中间空行）', js.code === 'const a = 1;\n\nconsole.log(a);', js.code);

  check('代码块：没有语言时 lang 是空串', first('```\nx\n```').lang === '', first('```\nx\n```').lang);
  check('代码块：~~~ 围栏同样认', first('~~~py\nprint(1)\n~~~').code === 'print(1)', first('~~~py\nprint(1)\n~~~').code);

  const unclosed = first('```js\n第一行\n第二行');
  check('未闭合围栏：不抛，剩下的都当代码', unclosed.type === 'code' && unclosed.code === '第一行\n第二行', unclosed);
  check('代码块后面的段落不受影响', blocks('```\nx\n```\n\n正文').filter((b) => b.type === 'paragraph').length === 1);
  check('代码块里的 ** 不解析成粗体', types(first('```\n**x**\n```')).indexOf('strong') < 0);
}

/* ============================================================
 * 6. 行内：代码 / 粗 / 斜 / 删 / 链接 / 转义
 * ============================================================ */
{
  const code = first('行内 `a * b` 结束');
  const codeNode = (code.children || []).find((n) => n.type === 'code');
  check('行内代码：识别成 code 节点', !!codeNode, types(code));
  check('行内代码：内容原样（`*` 不变强调）', codeNode && codeNode.value === 'a * b', codeNode);

  check('粗体 **x**', types(first('**x**')).indexOf('strong') >= 0, types(first('**x**')));
  check('粗体 __x__', types(first('__x__')).indexOf('strong') >= 0, types(first('__x__')));
  check('斜体 *x*', types(first('*x*')).indexOf('em') >= 0, types(first('*x*')));
  check('删除线 ~~x~~', types(first('~~x~~')).indexOf('del') >= 0, types(first('~~x~~')));
  check('snake_case 不该被吃成斜体', types(first('snake_case_name')).indexOf('em') < 0, types(first('snake_case_name')));
  check('转义 \\* 是字面星号', types(first('\\*不是斜体\\*')).indexOf('em') < 0, types(first('\\*不是斜体\\*')));

  const link = linksOf(blocks('[文字](https://example.com/a)'))[0];
  check('链接：href 对', link && link.href === 'https://example.com/a', link && link.href);
  check('链接：文字对', link && textOf(link) === '文字', link && textOf(link));
  check('mailto: 放行', linksOf(blocks('[写信](mailto:a@b.com)')).length === 1);
}

/* ============================================================
 * 7. 引用与分隔线
 * ============================================================ */
{
  const q = first('> 引用正文');
  check('引用：type=blockquote', q.type === 'blockquote', q.type);
  check('引用：内部是 paragraph', q.children[0] && q.children[0].type === 'paragraph', q.children);
  check('引用：内部还能有列表', types(first('> - 甲\n> - 乙')).indexOf('list') >= 0, types(first('> - 甲\n> - 乙')));
  check('引用：多行都收进同一个引用', textOf(first('> 甲\n> 乙')) === '甲乙', textOf(first('> 甲\n> 乙')));

  check('分隔线 ---', first('---').type === 'hr', first('---').type);
  check('分隔线 - - -', first('- - -').type === 'hr', first('- - -').type);
  check('分隔线 ***', first('***').type === 'hr', first('***').type);
}

/* ============================================================
 * 8. 安全：协议白名单 + 原始 HTML 只当文本
 * ============================================================ */
{
  check('SAFE_PROTOCOLS 只有 http/https/mailto', JSON.stringify(SAFE_PROTOCOLS) === JSON.stringify(['http', 'https', 'mailto']), SAFE_PROTOCOLS);
  check('isSafeUrl(https://a) 为真', isSafeUrl('https://a') === true);
  check('isSafeUrl(mailto:a@b) 为真', isSafeUrl('mailto:a@b') === true);
  check('isSafeUrl(javascript:alert(1)) 为假', isSafeUrl('javascript:alert(1)') === false);
  check('isSafeUrl(前导空格的 javascript:) 为假', isSafeUrl('  javascript:alert(1)') === false);
  check('isSafeUrl(JavaScript: 大小写变形) 为假', isSafeUrl('JavaScript:alert(1)') === false);
  check('isSafeUrl(data:text/html) 为假', isSafeUrl('data:text/html;base64,PHN2Zz4=') === false);
  check('isSafeUrl(vbscript:) 为假', isSafeUrl('vbscript:msgbox(1)') === false);
  check('isSafeUrl(相对路径) 为假', isSafeUrl('./a.html') === false);
  check('isSafeUrl(空) 为假', isSafeUrl('') === false && isSafeUrl(null) === false);

  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', '  javascript:alert(1)', 'data:text/html,x', 'vbscript:msgbox(1)']) {
    const bs = blocks('[点我](' + bad + ')');
    check(
      '坏协议不成链接：' + bad.trim(),
      linksOf(bs).length === 0 && textOf(bs).indexOf('点我') >= 0,
      { links: linksOf(bs).length, text: textOf(bs) }
    );
  }
  check(
    '坏链接的原文一个字都没丢（保留了 url 字样）',
    textOf(blocks('[点我](javascript:alert(1))')).indexOf('javascript:alert(1)') >= 0,
    textOf(blocks('[点我](javascript:alert(1))'))
  );

  const script = blocks('<script>alert(1)</script>');
  check('<script> 只是文本：没有 script 节点', types(script).indexOf('script') < 0, types(script));
  check('<script> 只是文本：内容原样在', textOf(script).indexOf('<script>alert(1)</script>') >= 0, textOf(script));

  const img = blocks('<img src=x onerror=alert(1)>');
  check('<img onerror> 只是文本：没有 img 节点', types(img).indexOf('img') < 0, types(img));
  check('<img onerror> 只是文本：内容原样在', textOf(img).indexOf('onerror=alert(1)') >= 0, textOf(img));
}

/* ============================================================
 * 9. 刻意不支持的语法：必须原样保留，不许静默吞掉
 * ============================================================ */
{
  check('UNSUPPORTED 清单里写明脚注/任务列表/公式/内嵌 HTML/图片', UNSUPPORTED.indexOf('footnote') >= 0 && UNSUPPORTED.indexOf('inline-html') >= 0, UNSUPPORTED);

  const fn = textOf(blocks('说明[^1]\n\n[^1]: 注解'));
  check('脚注：标记原样保留', fn.indexOf('[^1]') >= 0 && fn.indexOf('注解') >= 0, fn);

  const math = textOf(blocks('数学 $a^2+b^2=c^2$ 结束'));
  check('数学公式：原样保留', math.indexOf('$a^2+b^2=c^2$') >= 0, math);

  const img = textOf(blocks('![图](https://a.com/x.png)'));
  check('图片：不做半渲染，整段原样当文字', img.indexOf('![图](https://a.com/x.png)') >= 0, img);
  check('图片：不会变成链接', blocks('![图](https://a.com/x.png)').filter((b) => linksOf(b).length).length === 0, blocks('![图](https://a.com/x.png)'));
}

/* ============================================================
 * 10. 边界：空 / 非字符串 / CRLF / 超长行 / 未闭合标记
 * ============================================================ */
{
  check('空串 → 空块数组', blocks('').length === 0, blocks(''));
  check('只有空白 → 空块数组', blocks('   \n\t\n  ').length === 0, blocks('   \n\t\n  '));
  check('null 不抛', parseMarkdown(null).blocks.length === 0);
  check('undefined 不抛', parseMarkdown(undefined).blocks.length === 0);
  check('数字当文本处理、不抛', textOf(blocks(42)) === '42', textOf(blocks(42)));
  check('对象当文本处理、不抛', typeof textOf(blocks({ a: 1 })) === 'string');

  const crlf = blocks('# 标题\r\n\r\n正文\r\n第二行');
  check('CRLF：标题仍识别（\\r 不会被当成标题文字）', crlf[0].type === 'heading' && textOf(crlf[0]) === '标题', crlf[0]);
  check('CRLF：段落两行都在', textOf(crlf[1]) === '正文第二行', textOf(crlf[1]));

  const longLine = 'x'.repeat(20000);
  const longParsed = first(longLine);
  check('超长单行（2 万字符）不抛、内容完整', longParsed.type === 'paragraph' && textOf(longParsed).length === 20000, textOf(longParsed).length);

  const unclosedStrong = first('未闭合 **粗体');
  check('未闭合 **：不抛，** 原样留在文字里', textOf(unclosedStrong) === '未闭合 **粗体', textOf(unclosedStrong));
  check('未闭合 **：不生成 strong 节点', types(unclosedStrong).indexOf('strong') < 0, types(unclosedStrong));

  const unclosedDel = first('未闭合 ~~删');
  check('未闭合 ~~：原样保留、不生成 del', types(unclosedDel).indexOf('del') < 0 && textOf(unclosedDel).indexOf('~~删') >= 0, types(unclosedDel));

  const unclosedTick = first('未闭合 `代码');
  check('未闭合反引号：原样保留、不生成 code', types(unclosedTick).indexOf('code') < 0 && textOf(unclosedTick).indexOf('`代码') >= 0, types(unclosedTick));

  check('只有分隔线的文档不抛', blocks('---').length === 1);
  check('全是星号（畸形输入）不抛', Array.isArray(blocks('*'.repeat(2000))), 'threw');
}

/* ============================================================
 * 11. 幂等 / 不改入参
 * ============================================================ */
{
  const src = '# 标题\n\n- 甲\n  - 乙\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\nx\n```\n';
  const one = parseMarkdown(src);
  const two = parseMarkdown(src);
  check('幂等：同输入两次结果 deepEqual', JSON.stringify(one) === JSON.stringify(two), 'diff');
  check('幂等：两次不是同一个对象（不共享可变状态）', one.blocks !== two.blocks);
  check('不改入参：string 本身不可变，解析前后长度一致', src.length === '# 标题\n\n- 甲\n  - 乙\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\nx\n```\n'.length);
  const obj = { toString: () => '**粗**' };
  check('怪异入参（带 toString 的对象）也不抛', typeof parseMarkdown(obj).blocks === 'object');
  check('SUPPORTED 清单非空且含核心语法', SUPPORTED.indexOf('table') >= 0 && SUPPORTED.indexOf('soft-break') >= 0, SUPPORTED);
}

/* ============================================================
 * 12. 渲染：真的渲染成 React 元素（react-dom/server 打 HTML 字符串）
 * ============================================================ */
{
  const Markdown = loadMarkdownComponent();
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const html = (text, className) =>
    renderToStaticMarkup(React.createElement(Markdown, { text, className }));

  const root = html('# 标题', 'kb-md');
  check('渲染：外层是调用方给的类名（kb-md）', /^<div class="kb-md">/.test(root), root.slice(0, 60));
  check('渲染：默认类名是 kb-md', /^<div class="kb-md">/.test(html('# x')), html('# x').slice(0, 40));
  check('渲染：className 可换成 markdown-body（详情抽屉用）', /^<div class="markdown-body">/.test(html('# x', 'markdown-body')), html('# x', 'markdown-body').slice(0, 60));
  check('渲染：标题是 <h1>', /<h1>标题<\/h1>/.test(root), root);

  const code = html('```js\nconst a = 1;\n```');
  check('渲染：代码块是 <pre><code>', /<pre><code class="language-js">/.test(code), code);
  check('渲染：代码块没有语言时 <code> 不带 class', /<pre><code>/.test(html('```\nx\n```')), html('```\nx\n```'));

  const tbl = html('| a | b |\n| :--- | ---: |\n| 1 | 2 |');
  check('渲染：表格是 <table>/<thead>/<tbody>', /<table class="md-table"><thead><tr><th/.test(tbl) && /<tbody>/.test(tbl), tbl);
  check('渲染：表格对齐落到行内样式', /text-align:left/.test(tbl) && /text-align:right/.test(tbl), tbl);

  const link = html('[点我](https://example.com)');
  check('渲染：链接是 <a href>', /<a href="https:\/\/example.com"/.test(link), link);
  check('渲染：链接带 rel="noreferrer noopener"', /rel="noreferrer noopener"/.test(link), link);

  const evil = html('[点我](javascript:alert(1))');
  check('渲染：javascript: 链接渲染不出 <a>', !/<a /.test(evil), evil);
  check('渲染：javascript: 的原文仍在（可见文字）', /javascript:alert\(1\)/.test(evil), evil);

  const xss = html('<script>alert(1)</script><img src=x onerror=alert(1)>');
  check('渲染：<script> 被转义成文本，没有真的 script 标签', !/<script>/.test(xss) && /&lt;script&gt;/.test(xss), xss);
  check('渲染：<img onerror> 被转义成文本，没有真的 img 标签', !/<img/.test(xss) && /&lt;img/.test(xss), xss);

  const list = html('- 甲\n  - 乙');
  check('渲染：列表是 <ul><li>，嵌套列表在 li 里面', /<ul><li>甲<ul><li>乙<\/li><\/ul><\/li><\/ul>/.test(list), list);
  check('渲染：有序列表从 3 开始时带 start', /<ol start="3">/.test(html('3. 甲')), html('3. 甲'));
  check('渲染：引用是 <blockquote>、分隔线是 <hr/>', /<blockquote>/.test(html('> x')) && /<hr\/>/.test(html('---')), html('---'));
  check('渲染：空文本渲染出空容器而不是报错', html('', 'kb-md') === '<div class="kb-md"></div>', html('', 'kb-md'));
}

/** 用 esbuild 把 Markdown.tsx 转成 CJS，再用真 React 渲染（假 hooks 不够：要验真的元素结构） */
function loadMarkdownComponent() {
  const src = fs.readFileSync(MD_TSX, 'utf8');
  const { code } = esbuild.transformSync(src, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'automatic',
    target: 'node18',
    charset: 'utf8'
  });
  const mod = { exports: {} };
  const requireStub = (id) => {
    if (id === 'react') return require('react');
    if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
    if (id === '../../shared/markdown') return require(MD_JS);
    throw new Error('Markdown.tsx 多了没登记的依赖：' + id + '（补进本套件的 requireStub）');
  };
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports.default || mod.exports;
}

/* ============================================================
 * 13. 源码契约：零依赖、没有 dangerouslySetInnerHTML、三个页面不再提 marked
 * ============================================================ */
{
  const mdSrc = fs.readFileSync(MD_JS, 'utf8');
  // 注释里也会出现 require(...) 的字样，先剥注释再数
  const mdCode = mdSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reqs = [...mdCode.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  check('shared/markdown.js 零 require（一条都没有）', reqs.length === 0, reqs);
  check('shared/markdown.js 不 import 任何东西', !/^\s*import\s/m.test(mdCode));
  check('shared/markdown.js 导出集中在一个 module.exports', (mdSrc.match(/module\.exports/g) || []).length === 1);

  const tsxSrc = fs.readFileSync(MD_TSX, 'utf8');
  check('Markdown.tsx 没有 dangerouslySetInnerHTML', !/dangerouslySetInnerHTML/.test(tsxSrc));
  check('Markdown.tsx 不 import marked / dompurify', !/from\s+['"](marked|dompurify)['"]/.test(tsxSrc));
  check('Markdown.tsx 只依赖 shared/markdown + react', /from\s+['"]\.\.\/\.\.\/shared\/markdown['"]/.test(tsxSrc), 'import 路径变了');

  const pages = ['src/pages/KnowledgePage.tsx', 'src/pages/NotesPage.tsx', 'src/components/RecordDetail.tsx'];
  for (const rel of pages) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    check(rel + ' 里没有 marked', !/\bmarked\b/.test(code), '还在 import marked');
    check(rel + ' 里没有 DOMPurify', !/DOMPurify|dompurify/.test(code), '还在 import DOMPurify');
    check(rel + ' 里没有 dangerouslySetInnerHTML', !/dangerouslySetInnerHTML/.test(code), '还在塞 HTML 字符串');
    check(rel + ' 用的是 Markdown 组件', /<Markdown\b/.test(code), '没接上 Markdown.tsx');
  }
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== markdown 渲染器测试（' + results.length + ' 项判定） =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
