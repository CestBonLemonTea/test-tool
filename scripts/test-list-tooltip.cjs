/*
 * 列表悬停提示（v0.76.4）
 *
 * 覆盖三件事：
 *   1. OverflowTip：只有**真的被截断**才弹（正例：长文；反例：短文本不弹）
 *   2. rowTips：SQL 片段 / 页面元素 / 流程模板的摘要内容（正例 + 异常入参 + 边界差一）
 *   3. 接线：集合页名称格与普通格都走它们；账号表改成整格提示后不再泄露密码
 *
 * 为什么要跑真代码而不是只 grep 源码：
 *   摘要里「前 12 行」「还有 N 条」这类边界最容易写错（差一、把行数说成条数），
 *   只断言源码里有这个字符串等于没测。所以把 rowTips.ts 和它依赖的
 *   features/elements/logic.ts 用 esbuild 转成 CommonJS 直接跑。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require(path.join(__dirname, '..', 'node_modules', 'esbuild'));

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ---------- 依赖 1：features/elements/logic.ts（纯函数，无 JSX） ---------- */
// 它唯一的**值**导入是 shared/locatorModes（normalizeMode 靠 LOCATOR_MODES 判合法值）。
// 这里不能把 import 删掉——删了 LOCATOR_MODES 就是 undefined，parseElements 里
// normalizeMode 抛错又被内层 try/catch 吞掉，元素会被静默解析成空数组。
// 正确做法：保留 import，给求值时注入一个只认 locatorModes 的假 require。
const logicOut = esbuild.transformSync(
  read('src/features/elements/logic.ts') + '\nmodule.exports = { parseElements };',
  { loader: 'ts', format: 'cjs' }
);
const fakeRequire = (id) => {
  if (/locatorModes/.test(id)) return require(path.join(ROOT, 'shared', 'locatorModes.js'));
  throw new Error('logic.ts 出现了预期外的依赖：' + id);
};
const logicMod = { exports: {} };
new Function('module', 'exports', 'require', logicOut.code)(logicMod, logicMod.exports, fakeRequire);
const { parseElements } = logicMod.exports;
check('依赖 parseElements 可用', typeof parseElements === 'function', typeof parseElements);

/* ---------- 依赖 2/3：两套动作注册表（plain CJS，直接 require） ---------- */
const uiActions = require(path.join(ROOT, 'shared', 'uiActions.js'));
const apiActions = require(path.join(ROOT, 'shared', 'apiActions.js'));

/* ---------- 被测：components/rowTips.ts ---------- */
// 三行 import 换成注入变量，其余原样跑（这样测的是真源码，不是复制品）
const rowBody = read('src/components/rowTips.ts').replace(/^import[^\n]*\n/gm, '');
check('rowTips 的 import 都被换掉了（无残留）', !/^import\s/m.test(rowBody), 'import left');
const rowPrelude =
  'const { parseElements } = __logic;\n' +
  'const { actionById: uiActionById } = __ui;\n' +
  'const { actionById: apiActionById } = __api;\n';
const rowOut = esbuild.transformSync(rowPrelude + rowBody + '\nmodule.exports = { rowTipOf, actionLabel, ROW_TIPS };', {
  loader: 'ts',
  format: 'cjs'
});
const rowMod = { exports: {} };
new Function('module', 'exports', '__logic', '__ui', '__api', rowOut.code)(
  rowMod,
  rowMod.exports,
  logicMod.exports,
  uiActions,
  apiActions
);
const { rowTipOf, actionLabel, ROW_TIPS } = rowMod.exports;

/* ============================================================
 * 1. OverflowTip：放不下才弹
 * ============================================================ */
const overflowSrc = read('src/components/OverflowTip.tsx');
check('OverflowTip 组件存在且默认导出', /export default/.test(overflowSrc), 'no default export');
check(
  'OverflowTip 用 scrollWidth/clientWidth 判断截断',
  /scrollWidth\s*>\s*\w+\.clientWidth/.test(overflowSrc),
  'no overflow measure'
);
check(
  'OverflowTip 是受控 open（量完才决定弹不弹）',
  /\bopen=\{open\}/.test(overflowSrc) && /setOpen\(true\)/.test(overflowSrc),
  'not controlled'
);
check('OverflowTip 离开时自己关（受控后 antd 不会再关）', /onMouseLeave=\{onLeave\}/.test(overflowSrc), 'no onMouseLeave');
check('OverflowTip 多行靠 pre-line 显示', /whiteSpace:\s*'pre-line'/.test(overflowSrc), 'no pre-line');
check('OverflowTip 支持 maxWidth（长 SQL 不横穿屏幕）', /maxWidth/.test(overflowSrc), 'no maxWidth');

/* ============================================================
 * 2. rowTips：集合覆盖范围
 * ============================================================ */
for (const key of ['sqls', 'pages', 'flows']) {
  check('ROW_TIPS 含 ' + key, Object.prototype.hasOwnProperty.call(ROW_TIPS, key), Object.keys(ROW_TIPS));
}
// 反例：这几类已有更贴题的提示，再叠一层摘要等于同格子两个气泡
check('sites 不做摘要（账号格已有专属提示）', !Object.prototype.hasOwnProperty.call(ROW_TIPS, 'sites'), Object.keys(ROW_TIPS));
check('apis 不做摘要（地址格走截断提示）', !Object.prototype.hasOwnProperty.call(ROW_TIPS, 'apis'), Object.keys(ROW_TIPS));
check('未知集合返回空串（调用方退回 OverflowTip）', rowTipOf('nope', { a: 1 }) === '', rowTipOf('nope', { a: 1 }));
check('数据传 undefined 不炸', rowTipOf('sqls', undefined) === 'SQL：（空）', rowTipOf('sqls', undefined));

/* ============================================================
 * 3. SQL 片段摘要
 * ============================================================ */
const longSql = Array.from({ length: 20 }, (_, i) => 'select ' + (i + 1)).join('\n');
const sqlTip = rowTipOf('sqls', { db: 'test_order', sql: longSql, note: 'order_no 上有索引' });
check('sqls 摘要带库名', /库 \/ 环境：test_order/.test(sqlTip), sqlTip.slice(0, 80));
check('sqls 摘要只显示前 12 行', (sqlTip.match(/^select /gm) || []).length === 12, (sqlTip.match(/^select /gm) || []).length);
check('sqls 摘要说明总行数', /共 20 行/.test(sqlTip), sqlTip.slice(-60));
check('sqls 摘要带备注', /备注：order_no 上有索引/.test(sqlTip), sqlTip.slice(-60));

const emptySqlTip = rowTipOf('sqls', {});
check('sqls 空数据不出现 undefined', !/undefined/.test(emptySqlTip), emptySqlTip);
check('sqls 空 SQL 明说（空）', /SQL：（空）/.test(emptySqlTip), emptySqlTip);

// 边界：正好 12 行不该说「共 12 行」
const exact12 = Array.from({ length: 12 }, () => 'x').join('\n');
check('sqls 正好 12 行不报总行数（边界差一）', !/共 12 行/.test(rowTipOf('sqls', { sql: exact12 })), rowTipOf('sqls', { sql: exact12 }));

/* ============================================================
 * 4. 页面元素摘要
 * ============================================================ */
const els = JSON.stringify(
  Array.from({ length: 8 }, (_, i) => ({ name: 'el' + (i + 1), selector: '#sel' + (i + 1), mode: 'css' }))
);
const pageTip = rowTipOf('pages', { url: 'https://x.local/login', project: 'OTA', elements: els, note: '演示' });
check('pages 摘要带页面地址', /页面地址：https:\/\/x\.local\/login/.test(pageTip), pageTip.slice(0, 80));
check('pages 摘要报告元素总数', /元素定位器 8 个/.test(pageTip), pageTip.slice(0, 120));
check('pages 摘要只列 6 条', (pageTip.match(/^· /gm) || []).length === 6, (pageTip.match(/^· /gm) || []).length);
check('pages 摘要说还有几条', /还有 2 条/.test(pageTip), pageTip.slice(-40));
check('pages 空数据不出现 undefined', !/undefined/.test(rowTipOf('pages', {})), rowTipOf('pages', {}));
check('pages 元素为空时明说没填', /元素定位器：（没填）/.test(rowTipOf('pages', {})), rowTipOf('pages', {}));

// 反例：超长定位器必须截断，否则一行横穿屏幕
const longSel = 'div > ' + 'x'.repeat(200);
const longTip = rowTipOf('pages', { elements: JSON.stringify([{ name: 'a', selector: longSel, mode: 'css' }]) });
check('pages 超长定位器被截断', longTip.indexOf('x'.repeat(80)) < 0 && /…/.test(longTip), longTip.slice(0, 120));

// 边界：正好 6 条不说「还有 0 条」
const six = JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ name: 'e' + i, selector: '#s' + i, mode: 'css' })));
check('pages 正好 6 条不报省略（边界差一）', !/还有 0 条/.test(rowTipOf('pages', { elements: six })), '边界差一');

/* ============================================================
 * 5. 流程模板摘要（两套动作注册表都要能翻中文）
 * ============================================================ */
const uiTip = rowTipOf('flows', {
  pageName: '登录页',
  testName: 'LoginTest',
  steps: JSON.stringify([{ actionId: 'goto' }, { actionId: 'click' }])
});
check('flows 摘要带所属页面', /所属页面：登录页/.test(uiTip), uiTip);
check('flows 摘要带测试类名', /测试类：LoginTest/.test(uiTip), uiTip);
check('flows UI 动作翻成中文', /打开地址/.test(uiTip) && /点击/.test(uiTip), uiTip);

const apiTip = rowTipOf('flows', { steps: JSON.stringify([{ actionId: 'call' }, { actionId: 'assert-status' }]) });
check('flows 接口动作翻成中文（另一套注册表）', /调用接口/.test(apiTip) && /断言状态码/.test(apiTip), apiTip);

const unkTip = rowTipOf('flows', { steps: JSON.stringify([{ actionId: 'no-such-action' }]) });
check('flows 未知动作原样显示 id（不假装认识）', /no-such-action/.test(unkTip), unkTip);
check('flows 空 actionId 说未知动作', /（未知动作）/.test(actionLabel('')), actionLabel(''));

// 反例：steps 是坏 JSON 时列表不能白屏
let threw = false;
let badTip = '';
try {
  badTip = rowTipOf('flows', { steps: '{不是 JSON' });
} catch {
  threw = true;
}
check('flows 坏 JSON 不抛错', !threw, 'threw');
check('flows 坏 JSON 如实说明', /没读到/.test(badTip), badTip);

// 边界：正好 8 步不说「还有 0 步」，9 步要报 1 步
const eight = JSON.stringify(Array.from({ length: 8 }, () => ({ actionId: 'goto' })));
const nine = JSON.stringify(Array.from({ length: 9 }, () => ({ actionId: 'goto' })));
check('flows 正好 8 步不报省略（边界差一）', !/还有 0 步/.test(rowTipOf('flows', { steps: eight })), '边界差一');
check('flows 9 步报还有 1 步', /还有 1 步/.test(rowTipOf('flows', { steps: nine })), rowTipOf('flows', { steps: nine }));

/* ============================================================
 * 6. 接线：集合页
 * ============================================================ */
const collSrc = read('src/components/CollectionPage.tsx');
check('集合页引入 rowTips', /from '\.\/rowTips'/.test(collSrc), 'no import');
check('集合页名称格先问摘要', /rowTipOf\(conf\.key,\s*r\.data\)/.test(collSrc), 'not wired');
check('传入的是 r.data 不是整行（字段都挂在 data 下）', !/rowTipOf\(conf\.key,\s*r\)/.test(collSrc), 'whole row passed');
check(
  '普通格子走 OverflowTip（url / link / 文本三处）',
  (collSrc.match(/<OverflowTip /g) || []).length >= 3,
  (collSrc.match(/<OverflowTip /g) || []).length
);
check('名称格截断兜底也走 OverflowTip', /<OverflowTip className="t"/.test(collSrc), 'title cell not covered');
check('名称格不再留原生 title（避免双气泡）', !/className="t"\s+title=/.test(collSrc), 'native title kept');

/* ============================================================
 * 7. 接线：账号表（详情抽屉）
 * ============================================================ */
const accSrc = read('src/components/AccountsEditor.tsx');
check('账号表有整行摘要函数', /const rowTip = \(r: AccountRow\)/.test(accSrc), 'no rowTip');
check('账号表整格包 Tooltip', /\{rowTip\(r\)\}/.test(accSrc) && /whiteSpace: 'pre-line'/.test(accSrc), 'not wrapped');
check('账号表有内联容器（列宽不被挤窄）', /className="acct-who-inner"/.test(accSrc), 'no inner');
check('账号表明说密码不显示', /已填写（不在这里显示）/.test(accSrc), 'password hint missing');
// 反例：提示里绝不能拼接密码变量本身（截图、录屏会带出去）
check('账号表提示不拼接密码明文', !/密码：\$\{r\.password\}/.test(accSrc), 'password leaked');
check('账号表提示说明可点复制', /点账号即可复制/.test(accSrc), 'no copy hint');
check('账号表不再单给账号一个 Tooltip（避免嵌套气泡）', !/<Tooltip title="点一下复制账号">/.test(accSrc), 'nested tooltip kept');
check(
  '账号表去掉原生 title',
  !/title=\{r\.account\}/.test(accSrc) && !/title=\{r\.label/.test(accSrc),
  'native title kept'
);

const cssSrc = read('src/styles.css');
check('styles 有 .acct-who-inner', /\.accounts-table \.acct-who-inner\s*\{/.test(cssSrc), 'no css');
check(
  '.acct-who-inner 用 width:100%（百分比仍对列宽算）',
  /\.accounts-table \.acct-who-inner\s*\{[\s\S]{0,200}?width:\s*100%/.test(cssSrc),
  'no width'
);

const failed = results.filter((r) => !r.ok);
console.log('===== 列表悬停提示测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
