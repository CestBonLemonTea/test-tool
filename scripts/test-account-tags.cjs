/**
 * test-account-tags.cjs —— v0.81.x「账号的角色并入标签」
 *
 * 背景（用户需求原文的意思）：账号行上原来有两套**同构**的多选自由文本 ——
 * 「角色」（role）和「标签」（tags）。role 只用于界面展示和配置页的账号选项，
 * 没进任何生成物，属于第二套标签系统，用户要求删掉。
 *
 * 这个套件盯三件事：
 *   1. accountTagsOf()：老数据（tags 空、role 有值）的迁移口径 ——
 *      tags 优先、role 追加、去重、不覆盖用户已有标签；
 *   2. AccountsEditor 的列定义：角色列真的没了，密码列没被挤宽；
 *   3. ConfigPage 的账号选项文案：「用途 · 账号」，不再是「用途 · 角色」。
 *
 * 只读源码 + 跑纯函数，不起 Electron、不碰数据库。
 */
const fs = require('fs');
const { COLLECTIONS } = require(require('path').join(__dirname, '..', 'shared', 'collections.js'));
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const results = [];
const failed = [];

function check(name, cond, extra) {
  const ok = !!cond;
  results.push({ name, ok });
  if (!ok) failed.push({ name, extra });
  console.log('  |   ' + (ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  -> ' + JSON.stringify(extra)));
}

/** 读文件（一律 utf8，别用 Get-Content 那套） */
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/**
 * 从源码里切出一个顶层函数并 eval 出来。
 *
 * 为什么不整文件转译：这几个组件里都有 `import ... from 'antd'` 和 JSX，
 * 整份 require 会去加载 React/antd，测试环境里没必要也不稳。
 * 纯函数在文件里是顶格的 `export function xxx`，切到配平的 `}` 就够了。
 *
 * @param src       源码
 * @param name      函数名
 * @param bodyMark  参数表结束后紧跟的那几个字符（用来定位函数体的 `{`，
 *                  因为 TS 参数类型里也有花括号，不能盲数）
 */
function extractFn(src, name, bodyMark) {
  const start = src.indexOf('export function ' + name);
  if (start < 0) throw new Error('找不到函数 ' + name);
  const mark = src.indexOf(bodyMark, start);
  if (mark < 0) throw new Error('找不到 ' + name + ' 的函数体起点：' + bodyMark);
  const open = mark + bodyMark.indexOf('{');
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1).replace(/^export\s+/, '');
    }
  }
  throw new Error(name + ' 花括号没配平');
}

/** 把一段 TS 源码转成 cjs 并执行，返回 module.exports */
function loadPure(tsSource, exportNames) {
  const out = esbuild.transformSync(tsSource + '\nmodule.exports = { ' + exportNames.join(', ') + ' };', {
    loader: 'tsx',
    format: 'cjs'
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.code)(mod, mod.exports, require);
  return mod.exports;
}

const editorSrc = read('src/components/AccountsEditor.tsx');
const configSrc = read('src/pages/ConfigPage.tsx');
const detailSrc = read('src/components/RecordDetail.tsx');

/* ---------- 0. 三个改过的文件至少还得能转译（项目里没有 tsc，这条就是语法闸） ---------- */
for (const [rel, src] of [
  ['src/components/AccountsEditor.tsx', editorSrc],
  ['src/pages/ConfigPage.tsx', configSrc],
  ['src/components/RecordDetail.tsx', detailSrc]
]) {
  let ok = true;
  let err = '';
  try {
    esbuild.transformSync(src, { loader: 'tsx' });
  } catch (e) {
    ok = false;
    err = e.message;
  }
  check('语法：' + path.basename(rel) + ' 能转译', ok, err);
}

/* ---------- 1. accountTagsOf：迁移口径 ---------- */
const tagsOf = loadPure(extractFn(editorSrc, 'accountTagsOf', ': string[] {'), ['accountTagsOf']).accountTagsOf;

check('accountTagsOf 是导出的纯函数', typeof tagsOf === 'function', typeof tagsOf);

// 1.1 老数据：tags 空、role 有值 → role 搬进 tags
check(
  '老数据：tags 为空时 role 搬进 tags',
  JSON.stringify(tagsOf({ tags: [], role: ['管理员', '只读'] })) === JSON.stringify(['管理员', '只读']),
  tagsOf({ tags: [], role: ['管理员', '只读'] })
);
// 1.2 tags 完全缺失（老得连 tags 字段都没有）
check(
  '老数据：连 tags 字段都没有也不崩',
  JSON.stringify(tagsOf({ role: ['运维'] })) === JSON.stringify(['运维']),
  tagsOf({ role: ['运维'] })
);
// 1.3 tags 有值、role 也有值 → tags 在前，role 追加（不覆盖用户已有标签）
check(
  '合并：tags 在前、role 追加，不覆盖已有标签',
  JSON.stringify(tagsOf({ tags: ['生产', '海外'], role: ['管理员'] })) === JSON.stringify(['生产', '海外', '管理员']),
  tagsOf({ tags: ['生产', '海外'], role: ['管理员'] })
);
// 1.4 去重：两套里同名的只留一次
check(
  '去重：tags 与 role 重名只留一份',
  JSON.stringify(tagsOf({ tags: ['管理员'], role: ['管理员', '只读', '管理员'] })) === JSON.stringify(['管理员', '只读']),
  tagsOf({ tags: ['管理员'], role: ['管理员', '只读', '管理员'] })
);
// 1.5 tags 优先：只会追加，不会被 role 顶掉
check(
  'tags 优先：role 无法覆盖 tags 里的值',
  JSON.stringify(tagsOf({ tags: ['b'], role: ['a'] })) === JSON.stringify(['b', 'a']),
  tagsOf({ tags: ['b'], role: ['a'] })
);
// 1.6 只有 tags
check(
  '只有 tags：原样返回',
  JSON.stringify(tagsOf({ tags: ['只读'] })) === JSON.stringify(['只读']),
  tagsOf({ tags: ['只读'] })
);
// 1.7 空值族：null / undefined / {} / 两套都空 → []
for (const [label, input, expect] of [
  ['null', null, '[]'],
  ['undefined', undefined, '[]'],
  ['空对象', {}, '[]'],
  ['两套都空数组', { tags: [], role: [] }, '[]'],
  ['字符串不算数组', { tags: '管理员', role: '只读' }, '[]']
]) {
  const got = JSON.stringify(tagsOf(input));
  check('空值：' + label + ' → []', got === expect, got);
}
// 1.8 脏值：空串 / 纯空格 / 非字符串一律丢掉
check(
  '脏值：空串与纯空格被丢掉',
  JSON.stringify(tagsOf({ tags: ['', '   ', '真标签'], role: ['  ', '角色'] })) === JSON.stringify(['真标签', '角色']),
  tagsOf({ tags: ['', '   ', '真标签'], role: ['  ', '角色'] })
);
check(
  '脏值：数字转字符串、null 丢掉',
  JSON.stringify(tagsOf({ tags: [1, null, 'x'] })) === JSON.stringify(['1', 'x']),
  tagsOf({ tags: [1, null, 'x'] })
);
// 1.9 首尾空格被 trim（否则选项表里会出现肉眼看不出的重复项）
check(
  'trim：首尾空格被去掉',
  JSON.stringify(tagsOf({ tags: [' 生产 '], role: [' 管理员 '] })) === JSON.stringify(['生产', '管理员']),
  tagsOf({ tags: [' 生产 '], role: [' 管理员 '] })
);
// 1.10 幂等：已迁移的行（role 已消失）再算一次，结果必须和只带 tags 时一致
check(
  '幂等：已迁移的行再算一次结果不变',
  JSON.stringify(tagsOf({ tags: ['管理员', '只读'], role: ['管理员'] })) === JSON.stringify(tagsOf({ tags: ['管理员', '只读'] })),
  'not idempotent'
);

/* ---------- 2. 迁移走完整条链路：parse → serialize 后 role 消失 ---------- */
const editorFns = loadPure(
  editorSrc.slice(0, editorSrc.indexOf('export default function AccountsEditor')).replace(/^import[\s\S]*?from\s*'[^']*';\s*$/gm, '').replace(/^export\s+/gm, ''),
  ['parseAccounts', 'serializeAccounts', 'accountTagsOf']
);
const parsed = editorFns.parseAccounts(
  JSON.stringify([{ label: '管理员', account: 'admin', password: 'p', role: ['管理员', '只读'], isDefault: true, note: '' }])
);
check('链路：parseAccounts 把老 role 收进 tags', JSON.stringify(parsed[0].tags) === JSON.stringify(['管理员', '只读']), parsed[0].tags);
check('链路：parseAccounts 不再产出 role 字段', parsed[0].role === undefined, parsed[0].role);
const saved = JSON.parse(editorFns.serializeAccounts(parsed));
check('链路：serializeAccounts 写回的是 tags', JSON.stringify(saved[0].tags) === JSON.stringify(['管理员', '只读']), saved[0].tags);
check('链路：写回的 JSON 里没有 role 键', !('role' in saved[0]), Object.keys(saved[0]));
check(
  '链路：保存后再读一遍 tags 不变（二次保存不会翻倍）',
  JSON.stringify(editorFns.parseAccounts(editorFns.serializeAccounts(parsed))[0].tags) === JSON.stringify(['管理员', '只读']),
  'second round changed'
);

/* ---------- 3. AccountsEditor：列定义里不再有角色 ---------- */
check('列：没有「角色」表头', !/<th[^>]*>角色<\/th>/.test(editorSrc), 'role column still there');
check('列：一共 4 列（用途/账号、密码、备注/标签、默认）', (editorSrc.match(/<th[ >]/g) || []).length === 4, (editorSrc.match(/<th[ >]/g) || []).length);
check('列：备注列表头是「备注 / 标签」', /<th[^>]*>备注\s*\/\s*标签<\/th>/.test(editorSrc), 'no 备注/标签 header');
check('列：密码列宽固定 44px（v0.82.3 定宽表格里百分比会把「密码」表头挤溢）', /<th[^>]*>密码<\/th>/.test(editorSrc) && /width:\s*44\s*\}\}>密码/.test(editorSrc.replace(/\s*\n\s*/g, '')), 'password width changed');
check('列：备注 / 标签列不写死宽度（自适应吃掉剩下的宽度）', /<th(?![^>]*width:)[^>]*>备注\s*\/\s*标签<\/th>/.test(editorSrc), 'notes column has fixed width');
check('列：带写死宽度只剩 3 个表头（40% / 44px / 48px）', (editorSrc.match(/<th[^>]*width:/g) || []).length === 3, (editorSrc.match(/<th[^>]*width:/g) || []).length);
check('编辑器：不再有绑到 r.role 的输入框', !/value=\{r\.role\}/.test(editorSrc), 'role input still there');
check('编辑器：不再有 setCell(i, \'role\')', !/setCell\(i, 'role'/.test(editorSrc), 'role setCell still there');
check('编辑器：不再有 RoleTags 组件', !/function RoleTags/.test(editorSrc), 'RoleTags still exists');
check('编辑器：灰字摘要拼的是标签（不再是「角色：」）', !/角色：/.test(editorSrc) && /标签：/.test(editorSrc), 'summary text not migrated');

/* ---------- 3.5 账号行：密码按钮的读屏名字 + 备注/标签都要显示（v0.81.x） ----------
 *
 * 两个都是用户报的真问题：
 *   · 只读视图密码按钮的 aria-label 读的是 r.username / r.name —— AccountRow 里根本没有
 *     这两个字段，读屏永远念「复制「这个账号」的密码」，一行多个账号时分不清是哪一个；
 *   · 「备注 / 标签」列写成 `r.note ? note : tags ? tags : '—'`，两样都填时标签被吞。
 *
 * 断言按**真实代码**（剥注释）比对，钉住最终形状：名字取 label / account、
 * 备注单行省略 + title、标签最多 2 个 + 「+N」，两者同排不换行。
 */
const editorCode = stripComments(editorSrc);

check(
  '密码按钮：aria-label 从 label / account 取名（不再是 r.username / r.name）',
  editorCode.indexOf("'复制「' + (r.label || r.account || '这个账号') + '」的密码'") >= 0,
  (editorCode.match(/aria-label=\{[^}]*\}/g) || []).slice(0, 6)
);
check(
  '密码按钮：代码里不再出现 r.username / r.name（那两个字段不存在，读屏只会念兜底）',
  !/r\.username/.test(editorCode) && !/r\.name\b/.test(editorCode),
  (editorCode.match(/r\.username|r\.name\b/g) || []).slice(0, 4)
);

check(
  '备注/标签：两样都可能显示（不再是 note ? note : tags 的二选一）',
  /r\.note \|\| \(r\.tags && r\.tags\.length\) \?/.test(editorCode) && !/r\.note\s*\?\s*\(\s*r\.note\s*\)\s*:\s*r\.tags/.test(editorCode),
  'still either-or'
);
check(
  '备注：单行省略（className="muted ellipsis"）+ title 给全文',
  /className="muted ellipsis"\s+title=\{r\.note\}/.test(editorCode),
  (editorCode.match(/className="[^"]*ellipsis"[^>]{0,40}/g) || []).slice(0, 4)
);
check(
  '标签：最多 2 个，多的折成「+N」',
  /r\.tags\.slice\(0, 2\)/.test(editorCode) && /\+{r\.tags\.length - 2}/.test(editorCode),
  (editorCode.match(/slice\(0, 2\)|\+\{r\.tags/g) || [])
);
check(
  '备注 + 标签同排不换行（flex + nowrap，文本自己省略）',
  /flexWrap: 'nowrap'/.test(editorCode) && /whiteSpace: 'nowrap'/.test(editorCode),
  'wrap style missing'
);
check('备注/标签：两样都没有时仍是破折号', /'—'/.test(editorCode), 'no dash fallback');

/* ---------- 3.6 长备注要能截断：这张表必须定宽布局（v0.82.3） ----------
 *
 * 病（用户截图）：备注写「中山市车海洋汽车服务有限公司」时，整张表被撑宽、
 * 「默认」列被顶到容器外面。auto 布局不会把列压到 min-content 以下 ——
 * 中文长串的 min-content 就是它自己那一整串，而备注那层的 .ellipsis
 * 拿到的是「别人分剩下的宽度」，表宽一失控就永远分不到能截断的宽度。
 *
 * 钉两件事：① .accounts-table 声明 table-layout: fixed；
 *          ② 单元格收住溢出（定宽布局下溢出会画到隔壁格子上）。
 * 反向盯一句：别把 fixed 加到 .jmx-table 全局去 —— 那边靠列自己让位，
 * 全局定宽会让「报告」列被压成「T…」，v0.82.0 刚修过。
 */
const styleSrc = read('src/styles.css');
const styleNoComment = styleSrc.replace(/\/\*[\s\S]*?\*\//g, '');
const accountsTableBlock = (styleNoComment.match(/\.accounts-table\s*\{[^}]*\}/) || [''])[0];
check(
  '长备注：.accounts-table 用 table-layout: fixed（否则长串把「默认」列顶出容器）',
  /table-layout:\s*fixed/.test(accountsTableBlock),
  accountsTableBlock
);
const accountsTdBlock = (styleNoComment.match(/\.accounts-table td\s*\{[^}]*\}/) || [''])[0];
check(
  '长备注：单元格 overflow: hidden（定宽下溢出会画到隔壁格子）',
  /overflow:\s*hidden/.test(accountsTdBlock),
  accountsTdBlock
);
const jmxTableBlock = (styleNoComment.match(/\.jmx-table\s*\{[^}]*\}/) || [''])[0];
check(
  '长备注：没把 table-layout: fixed 加到 .jmx-table 全局（报告列会被压成「T…」）',
  !/table-layout/.test(jmxTableBlock),
  jmxTableBlock
);


/* ---------- 4. ConfigPage：账号选项文案「用途 · 账号」 ---------- */
const optionTextOf = loadPure(extractFn(configSrc, 'accountOptionTextOf', '): string {'), ['accountOptionTextOf']).accountOptionTextOf;

check('配置页：accountOptionTextOf 是导出的纯函数', typeof optionTextOf === 'function', typeof optionTextOf);
check('配置页：文案形状是「用途 · 账号」', optionTextOf({ label: '管理员', account: '13456686126' }) === '管理员 · 13456686126', optionTextOf({ label: '管理员', account: '13456686126' }));
check('配置页：只有账号时只显示账号', optionTextOf({ label: '', account: 'admin' }) === 'admin', optionTextOf({ label: '', account: 'admin' }));
check('配置页：只有用途时只显示用途', optionTextOf({ label: '管理员', account: '' }) === '管理员', optionTextOf({ label: '管理员', account: '' }));
check('配置页：两样都空给破折号（不留空标签）', optionTextOf({}) === '—', optionTextOf({}));
check('配置页：null 不崩', optionTextOf(null) === '—', optionTextOf(null));
/** 去掉注释，只留真实代码 —— 注释里提到旧文案不算违规 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

check('配置页：代码里不再拼「用途 · 角色」', !/用途\s*·\s*角色/.test(stripComments(configSrc)), 'still 用途 · 角色');
check('配置页：账号行挂上了完整文案（title）', /title=\{accountOptionTextOf\(a\)\}/.test(configSrc), 'no title');
check('配置页：SiteAccount 不再有 role 字段', !/role:\s*string\[\]/.test(configSrc), 'role field still there');
check('配置页：readSiteAccounts 不再读 a.role', !/a\.role/.test(configSrc), 'still reads a.role');

/* ---------- 5. RecordDetail：根地址的「自动」口径 ---------- */
check('详情：导入了 siteBaseUrlSourceOf', /siteBaseUrlSourceOf/.test(detailSrc), 'no siteBaseUrlSourceOf');
check('详情：导入了 siteBaseUrlOf 取派生地址', /siteBaseUrlOf/.test(detailSrc), 'no siteBaseUrlOf');
check('详情：auto 时挂灰色小标「自动」', /自动\s*<\/Tag>/.test(detailSrc) && /source === 'auto'/.test(detailSrc), 'no 自动 tag');
check('详情：none 时仍是破折号', /source === 'none'/.test(detailSrc) && /muted">—/.test(detailSrc), 'none branch missing');
/*
 * v0.92.3：能力开关化后不再按集合 key 判定。现在验**两件事**：
 *   ① 配置里 sites 声明了 envUrlHint、apis 没有（否则「只对站点生效」无从谈起）；
 *   ② 详情组件读的是这个能力，而不是写死 conf.key。
 */
check(
  '详情：只对站点集合生效（配置声明 + 代码读能力，两边都验）',
  (() => {
    const sites = COLLECTIONS.find((c) => c.key === 'sites');
    const apis = COLLECTIONS.find((c) => c.key === 'apis');
    const confOk = !!(sites && sites.capabilities && sites.capabilities.envUrlHint === true) &&
      !(apis && apis.capabilities && apis.capabilities.envUrlHint);
    const codeOk = /caps\.envUrlHint/.test(detailSrc) && !/conf\.key === 'sites'/.test(detailSrc);
    return confOk && codeOk;
  })(),
  'capabilities.envUrlHint 未接通'
);

/* ---------- 汇总 ---------- */
console.log('');
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
  console.log('');
}
console.log(results.length - failed.length + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
