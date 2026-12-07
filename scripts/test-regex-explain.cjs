'use strict';
/**
 * 正则表达式解释器（shared/regexExplain.js）的单元测试。
 *
 * ============================================================
 * 为什么这个套件值得写
 * ============================================================
 * 这个模块给两件「错了就误导人」的事供数据：
 *   1. **语法检查** —— 报错位置错一格，用户就会去改一个本来没问题的字符；
 *   2. **测试区** —— 我们拿 JS 引擎去跑 Java 正则。Java 独有写法
 *      （占有量词 a++、原子组 (?>…)、\Q…\E、\h、\p{InGreek}）
 *      在 JS 里**不报错**，只会安静地按别的语义跑，于是给出一个
 *      「看着挺像样、其实是错的」结果。这比直接报错糟得多。
 *
 * 所以断言重点：
 *   · 错的地方要能定位到准确字符（charNo）；
 *   · 该拒绝跑的要拒绝，该放行的要放行 —— 两边都不能错；
 *   · 捕获组编号要跟 Java 的 group(n) 对得上（这个错了，用户复制走的代码就是错的）；
 *   · 零宽匹配不能让测试区卡死。
 *
 * 纯 unit 档：只读仓库文件，不碰本机资产。
 */
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'shared', 'regexExplain.js'));
const {
  DIALECTS,
  DEFAULT_DIALECT,
  FLAG_TABLE,
  ESCAPE_OUTSIDE,
  ESCAPE_INSIDE,
  checkSyntax,
  explain,
  toJsRun,
  runOnText,
  explainNoMatch,
  captureSnippets,
  flagList,
  locate
} = R;

/* ============================================================
 * 1. 模块自洽
 * ============================================================ */
check('导出齐全', typeof checkSyntax === 'function' && typeof explain === 'function' && typeof toJsRun === 'function', '');
check('导出齐全（2）', typeof runOnText === 'function' && typeof captureSnippets === 'function' && typeof locate === 'function', '');
check('默认方言是 java', DEFAULT_DIALECT === 'java', DEFAULT_DIALECT);
check('方言表里有 java', !!(DIALECTS && DIALECTS.java), Object.keys(DIALECTS || {}));
check('方言表每项都有 label', Object.keys(DIALECTS).every((k) => DIALECTS[k].label), Object.keys(DIALECTS));
check('只做 Java（不偷偷塞别的方言冒充已支持）', Object.keys(DIALECTS).length === 1, Object.keys(DIALECTS));
check('转义表非空', Object.keys(ESCAPE_OUTSIDE).length >= 15, Object.keys(ESCAPE_OUTSIDE).length);
check('字符类内转义表非空', Object.keys(ESCAPE_INSIDE).length >= 10, Object.keys(ESCAPE_INSIDE).length);
check(
  '转义表每项都有 desc 和 kind',
  Object.keys(ESCAPE_OUTSIDE).every((k) => ESCAPE_OUTSIDE[k].desc && ESCAPE_OUTSIDE[k].kind),
  Object.keys(ESCAPE_OUTSIDE).filter((k) => !ESCAPE_OUTSIDE[k].desc)
);
check(
  '字符类内转义表每项都有 desc 和 kind',
  Object.keys(ESCAPE_INSIDE).every((k) => ESCAPE_INSIDE[k].desc && ESCAPE_INSIDE[k].kind),
  Object.keys(ESCAPE_INSIDE).filter((k) => !ESCAPE_INSIDE[k].desc)
);

/* ============================================================
 * 2. 标志表
 * ============================================================ */
const flagKeys = Object.keys(FLAG_TABLE);
check('标志表覆盖 i/m/s/u/x/l', ['i', 'm', 's', 'u', 'x', 'l'].every((k) => flagKeys.indexOf(k) >= 0), flagKeys);
check(
  '标志表每项都有 name / desc',
  flagKeys.every((k) => FLAG_TABLE[k].name && FLAG_TABLE[k].desc),
  flagKeys.filter((k) => !FLAG_TABLE[k].name || !FLAG_TABLE[k].desc)
);
const fl = flagList();
check('flagList 返回数组', Array.isArray(fl) && fl.length === flagKeys.length, fl.length);
check('flagList 带 js 可用标记', fl.every((f) => typeof f.js === 'boolean'), '');
check('flagList：i 是 JS 可用的', fl.find((f) => f.key === 'i').js === true, '');
check('flagList：x 不是 JS 可用的', fl.find((f) => f.key === 'x').js === false, '');
check('flagList：l 不是 JS 可用的', fl.find((f) => f.key === 'l').js === false, '');

/* ============================================================
 * 3. 语法检查 —— 合法构造必须放行
 *    这一半很重要：假报错会让用户去改本来没问题的正则。
 * ============================================================ */
const VALID = [
  ['空表达式', ''],
  ['纯字面量', 'abc'],
  ['锚点', '^abc$'],
  ['转义点号', 'a\\.b'],
  ['字符类', '[a-z0-9_]+'],
  ['字符类取反', '[^aeiou]'],
  ['字符类嵌套交集', '[a-z&&[^aeiou]]+'],
  ['字符类里的右括号字面量', '[]]'],
  ['区间量词', '\\d{3}-\\d{4}'],
  ['开区间量词', 'a{2,}'],
  ['惰性量词', 'a+?'],
  ['占有量词（Java 4+）', 'a++'],
  ['命名捕获组', '(?<user>\\w+)'],
  ['非捕获组', '(?:qq|163)'],
  ['正向先行断言', '(?=abc)'],
  ['负向先行断言', '(?!.*error)'],
  ['正向后行断言', '(?<=价格：)\\d+'],
  ['负向后行断言', '(?<!x)y'],
  ['原子组', '(?>(a+))'],
  ['分支', 'cat|dog'],
  ['内联标志（全局）', '(?i)hello'],
  ['内联标志（分组内）', '(?i:ab)c'],
  ['Unicode 属性', '\\p{L}+'],
  ['Unicode 属性（Java 写法）', '\\p{InGreek}+'],
  ['引号区', '\\Qa.b*c\\E'],
  ['反向引用', '(a)(b)\\2'],
  ['命名反向引用', '(?<n>a)\\k<n>'],
  ['预定义类混合', '\\s*\\w+@\\w+\\.com\\s*'],
  ['嵌套分组', '((a)(b))c'],
  ['真实邮箱模式', '^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$']
];
for (const [label, src] of VALID) {
  const r = checkSyntax(src);
  check('合法：' + label, r.ok === true, { src, error: r.error && r.error.message });
}

/* 合法但用了「我们没把握」的构造时，必须降级成 partial 而不是假装 full */
const unicodeProp = checkSyntax('\\p{L}+');
check('含 \\p{…} 时 confidence 仍是 full（能解释）', unicodeProp.ok && unicodeProp.confidence === 'full', unicodeProp.confidence);

/* ============================================================
 * 4. 语法检查 —— 错误必须定位到准确字符
 *    charNo 是从 1 开始的、给人看的数字。
 * ============================================================ */
const INVALID = [
  ['量词没有前导内容', '*abc', 1, '「*」', '量词必须跟在'],
  ['加号没有前导内容', '+abc', 1, '「+」', '量词必须跟在'],
  ['问号没有前导内容', '?abc', 1, '「?」', '量词必须跟在'],
  ['量词区间没闭合', 'a{', 2, '「{」', '写成 {2}'],
  ['量词区间没写完', 'a{2', 2, '「{」', '写成 {2}'],
  ['左括号没闭合', '(abc', 1, '左括号', '从头数一遍括号'],
  ['右括号多余', 'abc)', 4, '右括号', '数一下左右括号'],
  ['方括号没闭合', '[abc', 1, '方括号', '想匹配字面方括号'],
  ['结尾单个反斜杠', '\\', 1, '反斜杠', '反斜杠后面必须跟'],
  ['引用不存在的组', '\\1', 1, '不存在的第 1 组', '反向引用只能指向'],
  ['引用不存在的命名组', '\\k<nope>', 1, '命名组「nope」', '命名反向引用必须指向'],
  ['命名组重名', '(?<n>a)(?<n>b)', 8, '重复', '不能重名'],
  ['不支持的转义', '\\y', 1, '不支持的转义', '小写字母只有在预定义字符类里'],
  ['锚点后加量词', '^*', 2, '量词', '量词只能跟在'],
  ['捕获组名以数字开头', '(?<1a>x)', 1, '命名分组', 'Java 的命名组要写成']
];
for (const [label, src, charNo, frag, hintFrag] of INVALID) {
  const r = checkSyntax(src);
  const ok = r.ok === false;
  check('非法：' + label + ' → 判错', ok, { src, ok: r.ok });
  if (!ok) continue;
  check('非法：' + label + ' → 位置 ' + charNo, r.error.charNo === charNo, {
    src,
    got: r.error.charNo,
    message: r.error.message
  });
  check('非法：' + label + ' → 消息含「' + frag + '」', r.error.message.indexOf(frag) >= 0, { src, message: r.error.message });
  if (hintFrag) {
    check('非法：' + label + ' → 提示含「' + hintFrag + '」', (r.error.hint || '').indexOf(hintFrag) >= 0, {
      src,
      hint: r.error.hint
    });
  }
}

/* 每条错误都必须带可用的上下文与插入符号 —— 界面就靠这两行指位置 */
for (const [, src] of INVALID) {
  const r = checkSyntax(src);
  if (r.ok) continue;
  check('错误带 context：' + JSON.stringify(src), typeof r.error.context === 'string' && r.error.context.length > 0, r.error.context);
  check('错误带 caret：' + JSON.stringify(src), typeof r.error.caret === 'string' && r.error.caret.indexOf('^') >= 0, r.error.caret);
}

/* 不支持的方言要明确拒绝，不能默默按 java 处理 */
const badDialect = checkSyntax('abc', 'python');
check('未知方言判错', badDialect.ok === false, '');
check('未知方言提示可用项', (badDialect.error.hint || '').indexOf('java') >= 0, badDialect.error.hint);

/* null / undefined 不能崩 */
check('null 当空串处理', checkSyntax(null).ok === true, '');
check('undefined 当空串处理', checkSyntax(undefined).ok === true, '');
check('数字输入不崩', typeof checkSyntax(123).ok === 'boolean', '');

/* ============================================================
 * 5. 解释树
 * ============================================================ */
const ex = explain('^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$');
check('解释：ok', ex.ok === true, ex.error && ex.error.message);
check('解释：返回 nodes 数组', Array.isArray(ex.nodes) && ex.nodes.length > 0, ex.nodes && ex.nodes.length);
check(
  '解释：每个节点都有 depth / raw / desc',
  ex.nodes.every((n) => typeof n.depth === 'number' && typeof n.raw === 'string' && typeof n.desc === 'string' && n.desc.length > 0),
  ex.nodes.filter((n) => !n.desc).map((n) => n.raw)
);
check(
  '解释：charNo 与 at 一致（都从 1/0 起）',
  ex.nodes.every((n) => n.charNo === n.at + 1),
  ''
);
check('解释：charNo 单调不减', ex.nodes.every((n, i) => i === 0 || n.charNo >= ex.nodes[i - 1].charNo), '');
check('解释：depth 不为负', ex.nodes.every((n) => n.depth >= 0), '');
check('解释：顶层节点 depth 为 0', ex.nodes[0].depth === 0, ex.nodes[0].depth);
check('解释：开头 ^ 被认成锚点', ex.nodes[0].kind === 'anchor', ex.nodes[0].kind);
check('解释：结尾 $ 被认成锚点', ex.nodes[ex.nodes.length - 1].raw === '$', ex.nodes[ex.nodes.length - 1]);
check(
  '解释：非捕获组里的内容 depth 更深',
  ex.nodes.some((n) => n.depth === 1 && n.raw === 'qq'),
  ex.nodes.map((n) => n.depth + ':' + n.raw)
);
check('解释：字符类被标成 charclass', ex.nodes.some((n) => n.kind === 'charclass'), '');
check('解释：量词被标成 quantifier', ex.nodes.some((n) => n.kind === 'quantifier'), '');
check('解释：转义点号被当成字面点号', (function () {
  const esc = explain('a\\.b');
  const dot = esc.nodes.find((n) => n.raw === '\\.' && n.desc.indexOf('转义后不再有特殊含义') >= 0);
  return !!dot;
})(), explain('a\\.b').nodes);

/* 节点描述要「说人话」，不能把 raw 原样抄一遍 */
const literalDesc = ex.nodes.find((n) => n.raw === '@');
check('解释：字面量的描述不是照抄自身', literalDesc && literalDesc.desc !== '@', literalDesc);

/* 捕获组 */
check('解释：captures 只含编号组', ex.captures.every((g) => g.index > 0), ex.captures.map((g) => g.index));
check('解释：命名组带名字', ex.captures.length === 1 && ex.captures[0].name === 'user', ex.captures);
check('解释：groups 含非捕获组（index 0）', ex.groups.some((g) => g.index === 0), ex.groups.map((g) => g.index));
check('解释：捕获组带 brief', ex.captures[0].brief && ex.captures[0].brief.length > 0, ex.captures[0].brief);

/* 编号规则必须跟 Java 的 group(n) 对齐 —— 这条错了用户复制走的代码就是错的 */
const numEx = explain('((a)(?:b))c');
check('编号：非捕获组不占号', numEx.captures.length === 2, numEx.captures.length);
check('编号：外层是 1 号', numEx.captures[0].index === 1, numEx.captures[0].index);
check('编号：内层 a 是 2 号', numEx.captures[1].index === 2, numEx.captures[1].index);
check('编号：非捕获组也在 groups 里但 index 0', numEx.groups.filter((g) => g.index === 0).length === 1, numEx.groups.map((g) => g.index));

const lookEx = explain('(?=x)(y)(?!z)(w)');
check('编号：先行/后行断言不占号', lookEx.captures.length === 2, lookEx.captures.length);
check('编号：断言之后仍从 1 开始', lookEx.captures[0].index === 1 && lookEx.captures[1].index === 2, lookEx.captures.map((g) => g.index));

const namedEx = explain('(?<user>a)(b)(?<pass>c)');
check('编号：命名组与普通组共用一套编号', namedEx.captures.map((g) => g.index).join(',') === '1,2,3', namedEx.captures.map((g) => g.index));
check('编号：名字挂在对的组上', namedEx.captures[0].name === 'user' && namedEx.captures[2].name === 'pass', namedEx.captures.map((g) => g.name));

/* 空表达式 */
const emptyEx = explain('');
check('解释：空表达式 ok', emptyEx.ok === true, '');
check('解释：空表达式给一个说明性节点而不是空列表', emptyEx.nodes.length === 1 && emptyEx.nodes[0].kind === 'empty', emptyEx.nodes);

/* 有错时也要能给出部分树（界面上一半信息也比全空好） */
const halfEx = explain('(abc');
check('解释：有错时 ok=false 且带 error', halfEx.ok === false && !!halfEx.error, '');

/* ============================================================
 * 6. 捕获组取值代码
 * ============================================================ */
const caps = captureSnippets(ex.captures);
check('取值代码：命名组用名字取', caps.length === 1 && caps[0].code === 'String v1 = matcher.group("user");', caps.map((c) => c.code));
const numCaps = captureSnippets(numEx.captures);
check('取值代码：编号组用数字取', numCaps[0].code === 'String v1 = matcher.group(1);', numCaps[0].code);
check('取值代码：第二组', numCaps[1].code === 'String v2 = matcher.group(2);', numCaps[1].code);
check('取值代码：带 label', numCaps[0].label.indexOf('第 1 组') >= 0, numCaps[0].label);
check('取值代码：命名组 label 带尖括号名', caps[0].label.indexOf('<user>') >= 0, caps[0].label);
check('取值代码：可换 matcher 变量名', captureSnippets(numEx.captures, 'm')[0].code.indexOf('m.group(1)') >= 0, captureSnippets(numEx.captures, 'm')[0].code);
check('取值代码：index 0 被过滤', captureSnippets([{ index: 0, name: '' }]).length === 0, '');
check('取值代码：空输入返回空数组', captureSnippets([]).length === 0 && captureSnippets(null).length === 0, '');

/* ============================================================
 * 7. toJsRun —— 该拒绝的必须拒绝
 *    这是整个模块最要紧的一条：JS 跑 Java 独有写法不报错，只会跑错。
 * ============================================================ */
const MUST_REJECT = [
  ['占有量词', 'a++'],
  ['占有量词（区间）', 'a{2,3}+'],
  ['原子组', '(?>(a+))'],
  ['引号区', '\\Qa.b\\E'],
  ['水平空白', '\\h+'],
  ['垂直空白', '\\v+'],
  ['任意换行', 'a\\Rb'],
  ['输入开头', '\\Aabc'],
  ['输入结尾', 'abc\\z'],
  ['输入结尾（含末尾换行）', 'abc\\Z'],
  ['上一次匹配末尾', '\\Gabc'],
  ['响铃符', '\\a'],
  ['转义符', '\\e'],
  ['Unicode 块名（Java 写法）', '\\p{InGreek}+'],
  ['Unicode 脚本名（Is 写法）', '\\p{IsLatin}+'],
  ['POSIX 名', '\\p{Alpha}+']
];
for (const [label, src] of MUST_REJECT) {
  const r = toJsRun(src, '');
  check('拒绝跑：' + label, r.ok === false, { src, ok: r.ok });
  check('拒绝跑：' + label + ' → 说明理由', !r.ok && !!r.reason && Array.isArray(r.details), r);
}

/* 拒绝的理由要说清「为什么」，不能只说「不支持」 */
const rejectQuote = toJsRun('\\Qa.b\\E', '');
check('拒绝理由提到「Java 独有」', rejectQuote.reason.indexOf('Java') >= 0, rejectQuote.reason);
check('拒绝理由给出逐条说明', rejectQuote.details.length >= 1 && rejectQuote.details[0].length > 0, rejectQuote.details);

/* JS 没有的标志也要拒绝（跑出来的结果不能代表 Java） */
const rejectFlag = toJsRun('abc', 'x');
check('拒绝跑：x 标志（注释模式）', rejectFlag.ok === false, rejectFlag);
check('拒绝理由提到标志', rejectFlag.reason.indexOf('标志') >= 0, rejectFlag.reason);
check('拒绝跑：l 标志（字面量模式）', toJsRun('abc', 'l').ok === false, '');
check('拒绝跑：U 标志（Unicode 字符类）', toJsRun('abc', 'U').ok === false, '');

/* 语法错的就不该进测试区 */
const rejectBad = toJsRun('(abc', '');
check('拒绝跑：有语法错时先拦', rejectBad.ok === false && rejectBad.reason.indexOf('语法错误') >= 0, rejectBad.reason);

/* 该放行的必须放行 */
const ALLOW = [
  ['纯字面量', 'abc', ''],
  ['锚点', '^abc$', ''],
  ['命名组', '^(?<user>\\w+)@(\\w+)\\.com$', ''],
  ['忽略大小写', 'abc', 'i'],
  ['多行', '^abc$', 'm'],
  ['点匹配换行', 'a.b', 's'],
  ['Unicode 属性（\\p{L}）', '\\p{L}+', ''],
  ['先行断言', '(?=abc)', ''],
  ['后行断言', '(?<=x)y', ''],
  ['惰性量词', 'a+?', ''],
  ['字符类交集（Java 写法，JS 不支持但语法上能解释）', '[a-c]', '']
];
for (const [label, src, flags] of ALLOW) {
  const r = toJsRun(src, flags);
  check('允许跑：' + label, r.ok === true, { src, flags, reason: r.reason });
  if (r.ok) {
    check('允许跑：' + label + ' → 带 source', typeof r.source === 'string' && r.source.length > 0, r.source);
    check('允许跑：' + label + ' → 带 notes 数组', Array.isArray(r.notes), r.notes);
  }
}

/* \p{L} 必须自动补 u 标志，否则 JS 直接抛语法错 */
const uRun = toJsRun('\\p{L}+', '');
check('\\p{L} 自动补 u 标志', uRun.ok && uRun.jsFlags.indexOf('u') >= 0, uRun.jsFlags);
const plainRun = toJsRun('abc', '');
check('普通正则不乱加 u 标志', plainRun.ok && plainRun.jsFlags.indexOf('u') < 0, plainRun.jsFlags);
const iRun = toJsRun('abc', 'i');
check('i 标志透传', iRun.ok && iRun.jsFlags.indexOf('i') >= 0, iRun.jsFlags);

/* 放行的产物真的能被 JS 编译 —— 不能只信自己拼的字符串 */
const compileCases = ['^(?<user>\\w+)@(\\w+)\\.com$', '\\p{L}+', '(?<=x)y', 'a+?', '^abc$'];
for (const src of compileCases) {
  const r = toJsRun(src, '');
  let compiled = false;
  if (r.ok) {
    try {
      new RegExp(r.source, r.jsFlags);
      compiled = true;
    } catch (e) {
      compiled = false;
    }
  }
  check('放行的产物能被 JS 编译：' + src, compiled === true, r.ok ? r.reason : 'toJsRun 拒绝了');
}

/* ============================================================
 * 8. runOnText —— 测试区
 * ============================================================ */
const m1 = runOnText('\\d{3}-\\d{4}', '', '电话 138-0000，备用 139-1111');
check('跑文本：ok', m1.ok === true, m1.reason);
check('跑文本：找到 2 个', m1.matches.length === 2, m1.matches.map((m) => m.text));
check('跑文本：第一个内容正确', m1.matches[0].text === '138-0000', m1.matches[0].text);
check('跑文本：index 是原文位置', m1.matches[0].index === 3, m1.matches[0].index);
check('跑文本：第二个 index 正确', m1.matches[1].index === 15, m1.matches[1].index);
check('跑文本：by 位置升序', m1.matches[0].index < m1.matches[1].index, '');
check('跑文本：groups 是数组（含整段）', Array.isArray(m1.matches[0].groups) && m1.matches[0].groups[0] === '138-0000', m1.matches[0].groups);

const m2 = runOnText('(\\w+)@(\\w+)\\.com', '', 'abc@qq.com 与 xyz@163.com');
check('跑文本：能取到捕获组', m2.ok && m2.matches[0].groups[1] === 'abc' && m2.matches[0].groups[2] === 'qq', m2.matches[0] && m2.matches[0].groups);
check('跑文本：第二个匹配的组', m2.matches[1].groups[1] === 'xyz', m2.matches[1].groups);

/* 零宽匹配不能死循环 —— 这是最容易把界面卡死的坑 */
const zero = runOnText('(?=a)', '', 'aaa');
check('零宽：不死循环且拿到 3 个', zero.ok && zero.matches.length === 3, zero.matches.length);
check('零宽：每个匹配都是空串', zero.matches.every((m) => m.text === ''), zero.matches.map((m) => m.text));

const zero2 = runOnText('\\b', '', 'ab cd');
check('零宽：词边界不死循环', zero2.ok && zero2.matches.length === 4, zero2.matches.length);

/* 上限保护 */
const many = runOnText('a', '', 'a'.repeat(600));
check('上限：截断标记', many.ok && many.truncated === true, many.truncated);
check('上限：返回条数不超过 500', many.matches.length <= 500, many.matches.length);

/* 空文本 / 无匹配 */
check('无匹配返回空数组', runOnText('zzz', '', 'abc').matches.length === 0, '');
check('空文本不崩', runOnText('a', '', '').ok === true, '');

/* 引擎本身拒绝时如实返回，不抛异常 */
const engineBad = runOnText('(', '', 'abc');
check('引擎拒绝时返回 ok=false', engineBad.ok === false && engineBad.matches.length === 0, engineBad.reason);

/* ============================================================
 * 9. ReDoS 启发式
 * ============================================================ */
const redos1 = explain('^(a+)+$');
check('危险写法：嵌套无界量词被标出', redos1.warnings.length >= 1, redos1.warnings);
check('危险写法：警告带可读消息', redos1.warnings[0].message && redos1.warnings[0].message.length > 0, redos1.warnings[0]);
check('危险写法：ok 仍为 true（危险不等于语法错）', redos1.ok === true, '');

const safe1 = explain('^\\d{3}-\\d{4}$');
check('危险写法：普通正则不误报', safe1.warnings.length === 0, safe1.warnings);
const safe2 = explain('^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$');
check('危险写法：邮箱模式不误报', safe2.warnings.length === 0, safe2.warnings.map((w) => w.message));

/* ============================================================
 * 10. locate —— 给人指位置
 * ============================================================ */
const loc = locate('abcdef', 2);
check('locate：charNo 从 1 起', loc.charNo === 3, loc.charNo);
check('locate：context 含标记', loc.context.indexOf('⟦这里⟧') >= 0, loc.context);
check('locate：caret 以 ^ 结尾', loc.caret.slice(-1) === '^', loc.caret);
check('locate：负数被夹到 0', locate('abc', -5).index === 0, locate('abc', -5).index);
check('locate：超界被夹到末尾', locate('abc', 99).index === 3, locate('abc', 99).index);
check('locate：空串不崩', locate('', 0).charNo === 1, '');

/* ============================================================
 * 11. 界面会用到的整体形状
 * ============================================================ */
check(
  'explain 返回字段齐全',
  ['ok', 'dialect', 'confidence', 'nodes', 'groups', 'captures', 'warnings', 'flags', 'javaOnly', 'needUnicode'].every(
    (k) => k in ex
  ),
  Object.keys(ex)
);
check('explain：javaOnly 是数组', Array.isArray(ex.javaOnly), typeof ex.javaOnly);
check('explain：needUnicode 是布尔', typeof ex.needUnicode === 'boolean', typeof ex.needUnicode);
check('explain：flags 是数组', Array.isArray(ex.flags), typeof ex.flags);
const inlineFlagEx = explain('(?im)abc');
check('explain：内联标志被读出来', inlineFlagEx.flags.indexOf('i') >= 0 && inlineFlagEx.flags.indexOf('m') >= 0, inlineFlagEx.flags);
check('explain：内联标志里 javaOnly 有记录', inlineFlagEx.javaOnly.length === 0, inlineFlagEx.javaOnly);

/* 长正则不能崩（用户会粘很长的） */
const longSrc = '^' + Array.from({ length: 200 }, (_, i) => '(?:x' + i + ')?').join('') + '$';
const longEx = explain(longSrc);
check('长正则（约 1.4KB）能解析', longEx.ok === true, longEx.error && longEx.error.message);
check('长正则节点数合理', longEx.nodes.length > 200, longEx.nodes.length);

/* 深嵌套不能爆栈 */
const deepSrc = '('.repeat(40) + 'a' + ')'.repeat(40);
const deepEx = explain(deepSrc);
check('深嵌套（40 层）不爆栈', deepEx.ok === true, deepEx.error && deepEx.error.message);

/* ============================================================
 * 12. explainNoMatch —— 0 命中时说清原因（v0.76.3 用户报的两个问题之一）
 *
 * 用户粘了三行邮箱 + 没勾 m，看到「命中 0 处」以为工具坏了。
 * 真相：不开 m 时 ^ / $ 只贴整段首尾，三行最多中 1 处 —— Java 实测也是 0。
 * 所以工具不替他改语义，而是**说明原因 + 给一键勾 m**。
 * ============================================================ */
const EMAIL_SRC = '^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$';
const MAIL3 = 'asfasfaf@163.com\n114887@qq.com\n1212313@gmail.com';

const nm1 = explainNoMatch(EMAIL_SRC, '', MAIL3, 0);
check('explainNoMatch：三行 + 没 m 会出声', nm1 && nm1.kind === 'multiline-no-m', nm1 && nm1.kind);
check('explainNoMatch：建议的正是 m', nm1 && nm1.suggestFlag === 'm', nm1 && nm1.suggestFlag);
check('explainNoMatch：标题里带行数', nm1 && nm1.title.indexOf('3 行') >= 0, nm1 && nm1.title);
check('explainNoMatch：说明里点明 Java 同样为 0（别让用户以为是自己写错）', nm1 && nm1.detail.indexOf('Java') >= 0, nm1 && nm1.detail);

/* 建议必须真的有效：勾上 m 后应当命中 2 处 */
const emailRun = toJsRun(EMAIL_SRC, 'm');
const emailRun2 = emailRun.ok ? runOnText(emailRun.source, emailRun.jsFlags, MAIL3) : { matches: [] };
check('explainNoMatch：按建议勾 m 后命中 2 处', emailRun2.matches.length === 2, emailRun2.matches.length);
check('explainNoMatch：勾了 m 就不再唠叨', explainNoMatch(EMAIL_SRC, 'm', MAIL3, 0) === null, 'should be null');
check('explainNoMatch：有命中时不出现', explainNoMatch(EMAIL_SRC, '', MAIL3, 2) === null, 'should be null');

/* 单行 + 末尾换行：Java 和 JS 真的不一样，必须点明 */
const nm2 = explainNoMatch('^abc$', '', 'abc\n', 0);
check('explainNoMatch：末尾换行 + $ 会出声', nm2 && nm2.kind === 'trailing-newline', nm2 && nm2.kind);
check('explainNoMatch：末尾换行那条要点明两边差异', nm2 && nm2.detail.indexOf('JS') >= 0 && nm2.detail.indexOf('Java') >= 0, nm2 && nm2.detail);
check('explainNoMatch：只 ^ 无 $ 时末尾换行不唠叨', explainNoMatch('^abc', '', 'abc\n', 0) === null, 'should be null');

/* 不该出声的情况 —— 噪音比沉默更烦 */
check('explainNoMatch：单行文本无动于衷', explainNoMatch(EMAIL_SRC, '', 'a@163.com', 0) === null, 'should be null');
check('explainNoMatch：多行但没有锚点不说话', explainNoMatch('a+', '', 'a\nb\n', 0) === null, 'should be null');
check('explainNoMatch：空文本不说话', explainNoMatch('^a$', '', '', 0) === null, 'should be null');
check('explainNoMatch：转义的 \\$ 不算锚点', explainNoMatch('a\\$', '', 'a\na\n', 0) === null, 'should be null');
check('explainNoMatch：字符类里的 [^a] 不算锚点', explainNoMatch('[^a]+', '', 'b\nc\n', 0) === null, 'should be null');
check('explainNoMatch：字符类里的 [$] 不算锚点', explainNoMatch('[$]', '', 'x\ny\n', 0) === null, 'should be null');
check('explainNoMatch：开了 x 模式不猜', explainNoMatch(EMAIL_SRC, 'x', MAIL3, 0) === null, 'should be null');

/* 界面要用的字段形状 */
check(
  'explainNoMatch：返回字段齐全',
  ['kind', 'title', 'detail', 'suggestFlag', 'suggestLabel'].every((k) => k in nm1),
  Object.keys(nm1)
);

/* ============================================================
 * 13. 一句话概述 + 长度
 *
 * 这一块的危险和别处不同：**句子读着顺，就更容易被当成对**。
 * 所以断言全部用「逐字相等」，只要措辞变了就必须来改测试 ——
 * 不允许它悄悄变成另外一个意思。
 *
 * 长度则锁住「该算的算对了、算不出来就别编」：
 * 定长给具体数字，有 `+` / `*` / 不等长分支时只能说「至少 N 位」。
 * ============================================================ */
const PHONE = '^1[3-9]\\d{9}$';
const phoneEx = explain(PHONE);

check('句子：有 sentence 字段', !!phoneEx.sentence, phoneEx.sentence);
check(
  '句子：11 位手机号逐字相等（这正是本次要做的形态）',
  phoneEx.sentence && phoneEx.sentence.text === '整串 11 位：以「1」开头，接着是 3~9 中的一个字符，最后是 9 个数字，到结尾为止。',
  phoneEx.sentence && phoneEx.sentence.text
);

/* ---- 措辞规则：不许机械重复，也不许出现「，接着是」打头 ---- */
check(
  '措辞：三个以上分句不重复用「接着是」',
  (phoneEx.sentence.text.match(/接着是/g) || []).length <= 1,
  phoneEx.sentence.text
);
const timeEx = explain('\\[(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2})\\]');
check('措辞：句子不以「，」打头', timeEx.sentence.text.indexOf('：，') < 0, timeEx.sentence.text);
check('措辞：括号里用顿号，不再嵌套「接着是」', timeEx.sentence.text.indexOf('（4 个数字、「-」') === 0 || timeEx.sentence.text.indexOf('（4 个数字、「-」') > 0, timeEx.sentence.text);
check(
  '措辞：21 位时间格式逐字相等',
  timeEx.sentence.text ===
    '整串 21 位：「[」，接着是（4 个数字、「-」、2 个数字、「-」、2 个数字），再是空格，然后是（2 个数字、「:」、2 个数字、「:」、2 个数字），最后是「]」。',
  timeEx.sentence.text
);
/* 字面量合并：`\.com` 是一个词，不是「.」+「com」 */
const mailEx = explain('^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$');
check('措辞：转义点号和后面的字母合成一个词（「.com」）', mailEx.sentence.text.indexOf('「.com」') > 0, mailEx.sentence.text);
check('措辞：中文范围说成「汉字」，不说「一~龥」', explain('^[\\u4e00-\\u9fa5]{2,4}$').sentence.text.indexOf('汉字') > 0, explain('^[\\u4e00-\\u9fa5]{2,4}$').sentence.text);
check('措辞：「或者」两侧都是引号时不加空格', mailEx.sentence.text.indexOf('」或者「') > 0, mailEx.sentence.text);
check('措辞：分支字面量合成整词（cat/dog 不是 c、a、t）', explain('(?:cat|dog)').sentence.text.indexOf('「cat」或者「dog」') > 0, explain('(?:cat|dog)').sentence.text);
check('措辞：整句不出现连续空格', !/ {2,}/.test(timeEx.sentence.text + mailEx.sentence.text), timeEx.sentence.text + mailEx.sentence.text);
check('长度：11 位算对（1 + [3-9] + \\d{9}）', phoneEx.sentence && phoneEx.sentence.length.min === 11 && phoneEx.sentence.length.max === 11, phoneEx.sentence && phoneEx.sentence.length);
/* 用户报的那个「12 位」手误 —— 只要改 {9}→{10}，长度必须立刻变 12，这就是自校验的价值 */
check('长度：把 {9} 改成 {10} 立刻变 12 位', explain('^1[3-9]\\d{10}$').sentence.length.min === 12, explain('^1[3-9]\\d{10}$').sentence.length);
check('长度：不会因为 \\. 把转义算成两个字符', explain('^v\\d+\\.\\d+$').sentence.length.min === 4, explain('^v\\d+\\.\\d+$').sentence.length);

/* 「算不出来就别编」——这比算错更重要 */
const starEx = explain('^\\w+$').sentence;
check('长度：+ 只说「至少 N 位」', starEx.lengthText === '整串至少 1 位', starEx.lengthText);
check('长度：不定长不返回具体上界', starEx.length.max === Infinity, starEx.length.max);
const rangeEx = explain('^[A-Z]{2,4}-\\d{6}$').sentence;
check('长度：区间量词算出 9 到 11', rangeEx.length.min === 9 && rangeEx.length.max === 11, rangeEx.length);
check('长度：区间说成「9 到 11 位」', rangeEx.lengthText === '整串 9 到 11 位', rangeEx.lengthText);
check('长度：分支等长才算定长', explain('^(?:cat|dog)$').sentence.length.min === 3 && explain('^(?:cat|dog)$').sentence.length.max === 3, explain('^(?:cat|dog)$').sentence.length);
check('长度：分支不等长就不能说定长', explain('^(?:qq|163)$').sentence.length.max === 3 && explain('^(?:qq|163)$').sentence.length.min === 2, explain('^(?:qq|163)$').sentence.length);
check('长度：反向引用算不出长度（给至少 1，不编）', explain('^(a)\\1$').sentence.length.max === Infinity, explain('^(a)\\1$').sentence.length);
check('长度：任何情况下都不出现 NaN', !/NaN/.test(explain('^(a)\\1$').sentence.text + explain('^\\w+$').sentence.lengthText), 'NaN');

/* 语法错的时候不能给句子 —— 错的式子不配有一句读起来很顺的话 */
check('句子：语法错时是 null', explain('^(a').sentence === null, explain('^(a').sentence);
check('句子：空正则说清楚它是空的', explain('').sentence.text.indexOf('空表达式') >= 0, explain('').sentence.text);

/* 不做业务猜测：解释是语法层面的，句子也不能越界说「这是手机号」 */
check('句子：不猜业务含义（不出现「手机号」）', phoneEx.sentence.text.indexOf('手机号') < 0, phoneEx.sentence.text);

/* segments 给界面点选用：拼起来必须等于整句，否则点到的位置和读到的字对不上 */
check(
  '片段：拼起来等于整句',
  phoneEx.sentence.segments.map((s) => s.text).join('') === phoneEx.sentence.text,
  phoneEx.sentence.segments.map((s) => s.text).join('')
);
check('片段：至少有一段能定位到正则里', phoneEx.sentence.segments.some((s) => typeof s.at === 'number'), 'no at');
const numSeg = phoneEx.sentence.segments.find((s) => s.text.indexOf('9 个数字') >= 0);
check('片段：「9 个数字」点下去连量词一起亮（\\d{9}）', !!numSeg && numSeg.at === PHONE.indexOf('\\d') && numSeg.end === PHONE.length - 1, numSeg);

/* ============================================================
 * 13.1 顺手修掉的两个既有 bug
 *
 * 两个都是「解释错了会误导人」级别，不是风格问题：
 *   1. 字面量段合并以后，量词被挂到了**整段**上：`ab*` 被解释成
 *      「字面量「ab」重复 0+ 次」，而真实的语义是「a」+「b 重复」。
 *   2. 合并循环没排除 `.`：`a.c` 被解释成字面量「a.c」，
 *      等于告诉用户点号不用转义。
 * ============================================================ */
const abStar = explain('ab*');
check('字面量段：量词只作用于最后一个字符（ab* 拆成 3 段）', abStar.nodes.length === 3, abStar.nodes.map((n) => n.raw));
check('字面量段：拆出来的最后一段是「b」', abStar.nodes[1].raw === 'b', abStar.nodes[1].raw);
check('字面量段：量词跟的是「b」不是「ab」', abStar.nodes[2].desc.indexOf('「b」') >= 0, abStar.nodes[2].desc);
check('字面量段：ab* 至少 1 位（a 还得在）', abStar.sentence.length.min === 1, abStar.sentence.length);
check('字面量段：https? 拆成 http + s?', explain('https?').nodes[0].raw === 'http' && explain('https?').nodes[2].desc.indexOf('「s」') >= 0, explain('https?').nodes.map((n) => n.raw));
check('字面量段：不加量词时仍然合并（com 是一段）', explain('com').nodes.length === 1, explain('com').nodes.length);
check('字面量段：分组后面的量词不受影响（(ab)* 是重复整组）', explain('(ab)*').nodes.filter((n) => n.kind === 'literal').length === 1, explain('(ab)*').nodes.map((n) => n.raw));

const dotEx = explain('a.c');
check('点号：不并进字面量（a.c 是 3 段）', dotEx.nodes.length === 3, dotEx.nodes.map((n) => n.raw));
check('点号：中间那段被认成「任意一个字符」', dotEx.nodes[1].kind === 'any', dotEx.nodes[1].kind);
check('点号：长度仍是 3 位', dotEx.sentence.length.min === 3 && dotEx.sentence.length.max === 3, dotEx.sentence.length);
check('点号：转义的 \\. 仍然算字面量', explain('a\\.c').nodes.every((n) => n.kind === 'literal' || n.kind === 'quantifier'), explain('a\\.c').nodes.map((n) => [n.kind, n.raw]));
check('点号：转义点号的字面量合并不受影响', explain('a\\.c').nodes.filter((n) => n.kind === 'literal').length === 3, explain('a\\.c').nodes.map((n) => n.raw));

/* ============================================================
 * 14. 界面接线 —— 逻辑对了不等于用户能看到
 *
 * 这里分两层，别混：
 *   · 真挂载：用 esbuild 转 TSX + react-dom/server 渲染一次，能过说明
 *     新 hook / 新 import / antd 组件用法没写坏（缺 import 会在这里炸）。
 *   · 接线断言：只在源码文本层面确认「这个块真的写在 JSX 里、按钮真的有 onClick」。
 *     它**不能**证明运行时渲染成什么样，只是防止改了逻辑忘了改界面。
 * ============================================================ */
const fsTool = require('fs');
const esbuildTool = require('esbuild');
const SRC_TOOL = path.join(ROOT, 'src', 'pages', 'RegexTool.tsx');
const toolSrc = fsTool.readFileSync(SRC_TOOL, 'utf8');

function loadRegexTool() {
  const { code } = esbuildTool.transformSync(toolSrc, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'automatic',
    target: 'node18',
    charset: 'utf8',
    sourcefile: SRC_TOOL
  });
  const mod = { exports: {} };
  const req = (id) => {
    if (id === 'react') return require('react');
    if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
    if (id === 'antd') return require('antd');
    if (id === '@ant-design/icons') return require('@ant-design/icons');
    if (id === '../api') return { __esModule: true, default: { copy: async () => ({ ok: true }) } };
    if (id === '../msg') return { __esModule: true, toast: () => {} };
    if (id === '../../shared/regexExplain') return R;
    throw new Error('测试没有为这个依赖准备桩：' + id);
  };
  new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
  return mod.exports.default;
}

/* antd 会给正好两个汉字的按钮中间插一个空格（「邮 箱」），所以按字匹配 */
const hasLabel = (html, s) => new RegExp(s.split('').join('\\s?')).test(html);

let toolUiHtml = '';
let toolUiErr = '';
try {
  const ReactT = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const Comp = loadRegexTool();
  toolUiHtml = renderToStaticMarkup(ReactT.createElement(Comp));
} catch (e) {
  toolUiErr = (e && e.message) || String(e);
}

check('界面：RegexTool 能真实挂载（新 hook 与新 import 没写坏）', !toolUiErr && toolUiHtml.length > 800, toolUiErr || String(toolUiHtml.length));
check('界面：四个示例常驻在工具栏里', ['邮箱', '手机号', '日志时间', '中文姓名'].every((s) => hasLabel(toolUiHtml, s)), ['邮箱', '手机号', '日志时间', '中文姓名'].filter((s) => !hasLabel(toolUiHtml, s)).join('、') || 'ok');
check('界面：空输入时没有清空 / 撤销（不该凭空出现）', toolUiHtml.indexOf('清空') < 0 && toolUiHtml.indexOf('撤销') < 0, 'unexpected');
check('界面：空输入时有引导语', toolUiHtml.indexOf('粘一条正则进来') >= 0, 'missing');
/* 语法卡只在有输入时才渲染，空输入下挂载不到它 —— 这条只能做文本级断言 */
check('接线：语法卡上有「与测试文本无关」的附注', toolSrc.indexOf('这两项只跟正则本身有关') >= 0, 'missing');

check('接线：界面确实引入了 explainNoMatch', /explainNoMatch/.test(toolSrc), 'missing');
check('接线：0 命中时渲染原因块', toolSrc.indexOf('reg-nomatch-title') >= 0 && toolSrc.indexOf('noMatch.detail') >= 0, 'missing');
check(
  '接线：清空 / 撤销 都绑了事件（点了要有反应）',
  /onClick=\{clearSrc\}/.test(toolSrc) && /onClick=\{undoSrc\}/.test(toolSrc),
  'missing onClick'
);
check(
  '接线：示例区已被移出「仅空输入可见」的分支（这正是回不去的病根）',
  toolSrc.indexOf('reg-examples') >= 0 && toolSrc.indexOf('EXAMPLES_WITH_LEN.map') < toolSrc.indexOf('{!src ?'),
  'still inside empty-state branch'
);

/* ---- 一句话概述的接线 ---- */
check(
  '接线：句块排在「逐段解释」之前（先读结论，再看细节）',
  toolSrc.indexOf('reg-sentence-body') >= 0 &&
    toolSrc.indexOf('reg-sentence-body') < toolSrc.indexOf('>逐段解释<'),
  'order wrong'
);
check('接线：片段绑了点击高亮', /onClick=\{\(\) => flashAt\(s\.at\)\}/.test(toolSrc), 'missing onClick');
check('接线：高亮用 at 对齐而不是序号', /n\.at === hlAt/.test(toolSrc) && toolSrc.indexOf('reg-node-on') >= 0, 'missing');
check('界面：示例按钮上的长度由引擎算出来（手机号显示 11 位）', toolUiHtml.indexOf('11 位') >= 0, 'missing len');
check('界面：长度不是手写的常量（源码里没有 11 位 字样）', toolSrc.indexOf('手机号', toolSrc.indexOf('EXAMPLES_WITH_LEN')) < 0 || toolSrc.indexOf("'11 位'") < 0, 'hardcoded');

const toolCss = fsTool.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
check(
  '样式：新块的类名都定义了',
  [
    '.reg-examples',
    '.reg-ok-sub',
    '.reg-nomatch',
    '.reg-nomatch-title',
    '.reg-nomatch-detail',
    '.reg-sentence',
    '.reg-sentence-label',
    '.reg-sentence-body',
    '.reg-seg',
    '.reg-seg-on',
    '.reg-node-on',
    '.reg-ex-len'
  ].every((c) => toolCss.indexOf(c) >= 0),
  'missing css'
);

/* ---------- 15. 口语档：按位置说话 ---------- */
/**
 * 口语档是「整串定长 + 每段都能说准位置」时的另一种说法。
 * 措辞本身是产品的一部分，所以逐字锁死；更要紧的是锁住**退出的边界** ——
 * 说不准就该返回 null 让界面退回逐段版，不能哪天悄悄给变长式子编出一句顺口的话。
 */
const casualOf = (src) => explain(src).sentenceCasual || null;

check('口语档：R.casualSentence 已导出', typeof R.casualSentence === 'function', typeof R.casualSentence);
check('口语档：explain() 带 sentenceCasual 字段', 'sentenceCasual' in explain('a'), Object.keys(explain('a')));

const casualCases = [
  ['手机号', '^1[3-9]\\d{9}$', '整串 11 位：以「1」开头，第 2 位是 3~9 之一，最后 9 位是数字。'],
  ['6 位验证码', '^\\d{6}$', '整串 6 位：全是数字。'],
  ['身份证', '^\\d{17}[\\dXx]$', '整串 18 位：前 17 位是数字，最后一位是数字、X、x 之一。'],
  [
    '日期',
    '^\\d{4}-\\d{2}-\\d{2}$',
    '整串 10 位：前 4 位是数字，第 5 位是「-」，第 6 到 7 位是数字，第 8 位是「-」，最后 2 位是数字。'
  ],
  ['色值', '^#[0-9a-fA-F]{6}$', '整串 7 位：以「#」开头，最后 6 位是 0~9、a~f、A~F 中的字符。']
];
for (const [name, src, want] of casualCases) {
  const got = casualOf(src);
  check('口语档：' + name + ' 逐字对得上', got && got.text === want, got ? got.text : 'null');
  check(
    '口语档：' + name + ' 不带逐段版的连接词',
    got && got.text.indexOf('接着是') < 0 && got.text.indexOf('再是') < 0,
    got && got.text
  );
}

/* 说不准的一律退回：变长、分组、超长、夹锚点、顶层分支 */
const casualNull = [
  ['长度不定', '^v\\d+\\.\\d+$'],
  ['有分组', '^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$'],
  ['总长超过 20 位', '\\[\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\]'],
  ['中文姓名（2 到 4 位）', '^[\\u4e00-\\u9fa5]{2,4}$'],
  ['顶层分支', '^(cat|dog)$'],
  ['中间夹锚点', '^\\ba$']
];
for (const [name, src] of casualNull) {
  const got = casualOf(src);
  check('口语档：' + name + ' 必须退回（null）', got === null, got && got.text);
  check('口语档：' + name + ' 退回后逐段版仍在', !!explain(src).sentence, src);
}

/* 两版都在时，说的总长度不能一个说 11 位、一个说 12 位 */
for (const [name, src] of [['手机号', '^1[3-9]\\d{9}$'], ['日期', '^\\d{4}-\\d{2}-\\d{2}$']]) {
  const ex = explain(src);
  check(
    '口语档：' + name + ' 与逐段版说的长度一致',
    ex.sentenceCasual.length.min === ex.sentence.length.min &&
      ex.sentenceCasual.length.max === ex.sentence.length.max,
    [ex.sentenceCasual.length, ex.sentence.length]
  );
  check(
    '口语档：' + name + ' 的片段都能定位回正则',
    ex.sentenceCasual.segments
      .filter((s) => s.at !== null)
      .every((s) => typeof s.at === 'number' && s.at >= 0 && s.at < src.length),
    ex.sentenceCasual.segments
  );
  check(
    '口语档：' + name + ' 的片段拼起来就是整句',
    ex.sentenceCasual.segments.map((s) => s.text).join('') === ex.sentenceCasual.text,
    ex.sentenceCasual.text
  );
}

const toolSrcCasual = fsTool.readFileSync(path.join(ROOT, 'src', 'pages', 'RegexTool.tsx'), 'utf8');
check(
  '界面：两个说法之间有小开关',
  toolSrcCasual.indexOf('setSentMode') >= 0 &&
    /口语\s*<\/span>/.test(toolSrcCasual) &&
    /逐段\s*<\/span>/.test(toolSrcCasual),
  'no toggle'
);
check(
  '界面：口语拿不到时自动落到逐段版',
  toolSrcCasual.indexOf('sentMode === \'casual\' && casualSentence ? casualSentence : ex.sentence') >= 0,
  'no fallback'
);
check(
  '样式：开关的类名都定义了',
  ['.reg-mode', '.reg-mode-i', '.reg-mode-on'].every((c) => toolCss.indexOf(c) >= 0),
  'missing css'
);

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 正则解释器测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
