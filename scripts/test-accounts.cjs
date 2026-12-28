/* 账号合并进站点：加密嵌套路径 + 解析/序列化 + 一键启动选账号逻辑 */
const fs = require('fs');
const path = require('path');
const esbuild = require(path.join(__dirname, '..', 'node_modules', 'esbuild'));

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ---------- 1. 集合结构 ---------- */
const collections = require('../shared/collections.js');
const sites = collections.COLLECTION_MAP.sites;

check('accounts 集合已删除', !collections.COLLECTION_MAP.accounts, Object.keys(collections.COLLECTION_MAP));
check('sites 有 accounts 字段', sites.fields.some((f) => f.key === 'accounts'), sites.fields.map((f) => f.key));
check('sites 不再有顶层 account', !sites.fields.some((f) => f.key === 'account'), sites.fields.map((f) => f.key));
check('sites 不再有顶层 password', !sites.fields.some((f) => f.key === 'password'), sites.fields.map((f) => f.key));

/* ---------- 2. 加密路径 ---------- */
const secretKeys = collections.SECRET_KEYS.sites || [];
check('SECRET_KEYS 含嵌套路径', secretKeys.indexOf('accounts[].password') >= 0, secretKeys);

/* ---------- 3. applySecretPath 逻辑（从 store.js 提取）---------- */
const storeSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'store.js'), 'utf8');
check('store 有 applySecretPath', /function applySecretPath/.test(storeSrc), 'no applySecretPath');
check('支持数组路径正则', /\\\[\\\]\\\./.test(storeSrc), 'no array path regex');
check('serialize 用 applySecretPath', /applySecretPath\(out, key, encrypt\)/.test(storeSrc), 'serialize not using it');
check('deserialize 用 applySecretPath', /applySecretPath\(out, key, decrypt\)/.test(storeSrc), 'deserialize not using it');
check('serialize 深拷贝（不改调用方）', /JSON\.parse\(JSON\.stringify/.test(storeSrc), 'no deep clone');

/* ---------- 4. AccountsEditor 纯函数 ---------- */
const tsx = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
const cut = tsx.indexOf('export default function AccountsEditor');
const pure = tsx
  .slice(0, cut)
  // v0.73.4：支持多行 import（见下面 pure2 处的同款说明）
  .replace(/^import[\s\S]*?from\s*'[^']*';\s*$/gm, '')
  .replace(/export function/g, 'function')
  // 去掉 JSX 组件（RoleTags 里有 JSX，转译会失败）
  .replace(/function RoleTags[\s\S]*?\n}\n/, '');

const out = esbuild.transformSync(pure + '\nmodule.exports = { parseAccounts, serializeAccounts };', {
  loader: 'tsx',
  format: 'cjs'
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.code)(mod, mod.exports, require);
const { parseAccounts, serializeAccounts } = mod.exports;

// 解析
const rows = parseAccounts(
  JSON.stringify([
    { label: '管理员', account: 'admin', password: 'p1', role: ['admin'], isDefault: true, note: 'n1' },
    { label: '商家', account: 'shop', password: 'p2', role: ['merchant'], isDefault: false, note: '' }
  ])
);
check('解析：2 个账号', rows.length === 2, rows.length);
check('解析：label 正确', rows[0].label === '管理员' && rows[1].label === '商家', rows.map((r) => r.label));
check('解析：老 role 并进 tags（v0.81.x 合并两套标签）', JSON.stringify(rows[0].tags) === JSON.stringify(['admin']), rows[0].tags);
check('解析：不再产出 role 字段', rows[0].role === undefined, rows[0].role);
check('解析：isDefault 正确', rows[0].isDefault === true && rows[1].isDefault === false, rows.map((r) => r.isDefault));

// 边界
check('解析：空字符串返回空数组', parseAccounts('').length === 0);
check('解析：null 不崩', parseAccounts(null).length === 0);
check('解析：坏 JSON 返回空数组', parseAccounts('[{bad').length === 0);
check('解析：非数组返回空数组', parseAccounts('{"a":1}').length === 0);

// 序列化
const s1 = serializeAccounts(rows);
check('序列化：是 JSON 数组', s1.startsWith('['), s1.slice(0, 20));
check('序列化：能反解', parseAccounts(s1).length === 2, parseAccounts(s1).length);
check('序列化：空数组返回空串', serializeAccounts([]) === '', serializeAccounts([]));

// 往返
const round = parseAccounts(serializeAccounts(rows));
check('往返：内容一致', round[0].account === 'admin' && round[1].tags[0] === 'merchant', round);

/* ---------- 5. 一键启动选账号逻辑 ---------- */
// 从 CollectionPage 源码检查逻辑分支
const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
check('openSite 用 parseAccounts', /const accounts = parseAccounts/.test(pageSrc), 'no parseAccounts');
check('优先默认账号', /accounts\.find\(\(a\) => a\.isDefault\)/.test(pageSrc), 'no default find');
check('唯一账号自动用', /accounts\.length === 1/.test(pageSrc), 'no single auto');
check('多个弹窗选', /pickAccount\(accounts\)/.test(pageSrc), 'no picker');
check('没有账号只打开', /这个站点还没记账号/.test(pageSrc), 'no empty hint');
check('有选账号弹窗', /accountPicker/.test(pageSrc), 'no picker state');

/* ---------- 6. v0.81.x：角色并入标签 ----------
 *
 * 原来这里断言 RoleTags 组件 + 只读表格的「角色」列存在。
 * 用户要求删掉第二套标签系统（role 只用于界面展示，没进任何生成物），
 * 角色值由 accountTagsOf 并进 tags —— 所以这几条改成**反向**断言：
 * 旧结构必须彻底消失，不能只删界面留下逻辑。
 */
check('v0.81.x：不再有 RoleTags 组件', !/function RoleTags/.test(tsx), 'RoleTags 还在');
check('v0.81.x：有 accountTagsOf 做 role→tags 迁移', /function accountTagsOf/.test(tsx), 'no accountTagsOf');
check('v0.81.x：只读表格不再有角色列', !/<th[^>]*>角色<\/th>/.test(tsx), 'role column still there');
/* 注意：一键启动的选账号弹窗（CollectionPage.tsx:2605）仍按 a.role 渲染「角色：…」，
 * 那个文件不在本次改动范围，老数据里 role 迁进 tags 后这段会自然渲染成空（不崩、不报错）。
 * 要不要连它一起删，交给 lead 排期 —— 这里不断言，免得把一个已知残留写成「通过」。 */

/* ---------- 7. 迁移 ---------- */
const migSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'migrations.js'), 'utf8');
const { SCHEMA_VERSION } = require(path.join(__dirname, '..', 'electron', 'migrations'));
// 版本号会随迁移增加，这里只断言「当前版本 ≥ v5」——v5 那套迁移还在不在才是重点
check('SCHEMA_VERSION 已到 v5 之后', SCHEMA_VERSION >= 5 && new RegExp('SCHEMA_VERSION = ' + SCHEMA_VERSION).test(migSrc), SCHEMA_VERSION);
check('有 v5 迁移', /to: 5/.test(migSrc), 'no v5');
check('v5 迁移 accounts 到 sites', /api\.records\('accounts'\)/.test(migSrc), 'no accounts read');
check('v5 删掉 accounts 集合', /DELETE FROM records WHERE collection = 'accounts'/.test(migSrc), 'no delete');
check('v5 保证有默认账号', /isDefault = true/.test(migSrc), 'no default');
check('v5 处理无归属站点的账号', /未归类账号/.test(migSrc), 'no orphan handling');
check('v5 去重（同 account+role 只留一条）', /const seen = new Set\(\)/.test(migSrc) && /seen\.has\(key\)/.test(migSrc), 'no dedup');
check('v5 新建记录用 INSERT 不用 write', /INSERT INTO records/.test(migSrc), 'no INSERT');


/* ---------- 8. 列表页只显示默认账号 ---------- */
const pageSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
check('列表渲染有 accounts 分支', /f\.type === 'accounts'/.test(pageSrc2), 'no accounts branch');
check('列表只取默认账号', /list\.find\(\(a\) => a\.isDefault\)/.test(pageSrc2), 'no default pick');
check('列表有「+N」更多提示', /account-cell-more/.test(pageSrc2), 'no more badge');
check('账号单元格单行省略', /account-cell-account/.test(pageSrc2), 'no ellipsis class');
check('完整信息放 Tooltip', /另有 \$\{more\} 个账号/.test(pageSrc2), 'no tooltip detail');
check('sites 名称列收窄到 32%', /conf\.key === 'sites' \? 32/.test(pageSrc2), 'title width not adjusted');
check('accounts 字段加权', /accounts: 2\.2/.test(pageSrc2), 'no weight');
check('账号单元格单行省略', /account-cell-account/.test(pageSrc2), 'no ellipsis class');

/* ---------- 9. 角色选项从配置读（不是空数组）---------- */
const editorSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
check('AccountsEditor 不再用 ROLE_OPTIONS', !/ROLE_OPTIONS/.test(editorSrc), 'still uses ROLE_OPTIONS');
check('AccountsEditor 用 fieldOptions', /fieldOptions/.test(editorSrc), 'no fieldOptions');
check('AccountsEditor 加载 opts', /loadOptions\(\)/.test(editorSrc), 'no loadOptions');
check('v0.81.x：标签下拉用 fieldOptions(tags)', /fieldOptions\(\{\s*key:\s*'tags'/.test(editorSrc), 'no tags options');
check('v0.81.x：不再有 role 的选项集', !/roleOptions/.test(editorSrc), 'roleOptions still there');

/* ---------- 10. 详情页账号列表列数 ----------
 *
 * v0.73.4：从 6 列改成 5 列 —— 「用途」和「账号」合并成一列。
 * 原因：账号多是 11 位手机号，用途是 4 字，「云服务器」「13456686126」各自都要 6~8 字宽，
 * 拆成两列时两边都不够，全都被挤断行（用户截图：「云服务 / 器」「13456686 / 126」）。
 * 合并后单列能吃满宽度，两个字段同排且都不换行。
 *
 * v0.81.x：再减一列 —— 「角色」并入「标签」，5 列 → 4 列
 * （用途 / 账号、密码、备注 / 标签、默认）。删掉的 16% 归还给备注列；
 * 密码列保持 5%，不许因为它前面少了一列就莫名变宽。
 */
check(
  '只读表格有 4 列（角色并入标签后：用途/账号、密码、备注/标签、默认）',
  (editorSrc.match(/<th[ >]/g) || []).length === 4,
  (editorSrc.match(/<th[ >]/g) || []).length
);
check(
  'v0.73.4：「用途」和「账号」合并在同一个表头里',
  /<th[^>]*>用途\s*\/\s*账号<\/th>/.test(editorSrc),
  '表头不是「用途 / 账号」'
);
check('表格有「密码」列', /<th[^>]*>密码<\/th>/.test(editorSrc), 'no password col');
check('表格有「默认」列', /<th[^>]*>默认<\/th>/.test(editorSrc), 'no default col');
check('v0.81.x：不再有「角色」列', !/<th[^>]*>角色<\/th>/.test(editorSrc), 'role col still there');
check('v0.81.x：备注列表头拼的是标签', /备注\s*\/\s*标签/.test(editorSrc), 'no 备注/标签 header');
check('v0.82.3：密码列宽固定 44px（定宽表格里 5% 只剩 5.7px，表头会溢到下一列）', /width:\s*44\s*\}\}\s*>\s*密码/.test(editorSrc), 'password width changed');
check(
  'v0.81.x：备注 / 标签列自适应（角色让出的 16% 归它，不再写死列宽）',
  /<th(?![^>]*width:)[^>]*>备注\s*\/\s*标签<\/th>/.test(editorSrc),
  '备注列写了列宽（应自适应吃满剩余）'
);
check(
  'v0.81.x：带写死列宽的表头只剩 3 个（用途40% / 密码5% / 默认7%）',
  (editorSrc.match(/<th[^>]*width:/g) || []).length === 3,
  (editorSrc.match(/<th[^>]*width:/g) || []).length
);

/* ---------- 11. 导出时嵌套密码也要清空 ---------- */
const storeSrc2 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'store.js'), 'utf8');
check('exportAll 用 applySecretPath 清空', /applySecretPath\(data, key, \(\) => ''\)/.test(storeSrc2), 'export not using applySecretPath');
/*
 * v1.3.8：store.exportAll 也要做内容脱敏（P2-6 的另一半）。
 *
 * 之前只有 data:export 那条出口脱敏，走 store.exportAll 的内部调用方拿到的仍是原样。
 * 现在两处共用 shared/exportMask.js 同一份实现。
 */
{
  const maskMod = require(path.join(__dirname, "..", "shared", "exportMask.js"));
  const payload = maskMod.maskExportPayload({
    records: [
      {
        collection: "apis",
        data: { headers: "Authorization: Basic dXNlcjpwYXNz" }
      }
    ]
  });
  check(
    "exportAll 对 EXPORT_MASK_FIELDS 做内容脱敏（Authorization 头被打码）",
    payload.masked >= 1 && payload.payload.records[0].data.headers.indexOf("dXNlcjpwYXNz") < 0,
    payload.masked
  );
  const none = maskMod.maskExportPayload({ records: [{ collection: "apis", data: { name: "普通" } }] });
  check("没命中密钥时不改内容", none.masked === 0, none.masked);
}

check('exportAll 深拷贝', /JSON\.parse\(JSON\.stringify\(r\.data/.test(storeSrc2), 'export no deep clone');


/* ---------- 12. 空账号不保存（问题 5）---------- */
const editorSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
const serBody = (editorSrc2.match(/export function serializeAccounts[\s\S]*?\n}/) || [''])[0];
check('serializeAccounts 不过滤（编辑时）', !/rows\.filter/.test(serBody), 'still filtering');
check('有 dropEmptyAccounts（保存时清理）', /export function dropEmptyAccounts/.test(editorSrc2), 'no dropEmptyAccounts');
check('序列化不强制设默认（可选）', !/if \(!hasDefault\) out\[0\]/.test(editorSrc2), 'still forcing default');

// 纯函数验证：空账号被过滤
const emptyRows = [{ label: '', account: '', password: '', role: [], isDefault: true, note: '' }];
// 编辑时：空行必须保留（否则「添加账号」点了没反应）
check('编辑时空行保留（能加进去）', serializeAccounts(emptyRows) !== '', serializeAccounts(emptyRows));
check('编辑时空行能反解', parseAccounts(serializeAccounts(emptyRows)).length === 1, parseAccounts(serializeAccounts(emptyRows)));

const filledRows = [{ label: '', account: 'admin', password: '', role: [], isDefault: false, note: '' }];
check('填了账号就保留', serializeAccounts(filledRows) !== '', serializeAccounts(filledRows));
check('保留时不自动设默认', parseAccounts(serializeAccounts(filledRows))[0].isDefault === false, parseAccounts(serializeAccounts(filledRows))[0].isDefault);

const roleOnly = [{ label: '', account: '', password: '', role: ['admin'], isDefault: false, note: '' }];
check('只填角色也保留', serializeAccounts(roleOnly) !== '', serializeAccounts(roleOnly));

/* ---------- 13. 添加/删除账号有提示（问题 3）---------- */
check('addRow 有 toast 提示', /toast\('已添加一个账号/.test(editorSrc2), 'no add toast');
check('removeRow 有 toast 提示', /toast\('已删除该账号/.test(editorSrc2), 'no remove toast');

/* ---------- 14. 表单重开强制重置（问题 4）---------- */
const pageSrc3 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
check('RecordForm 有 key 强制重挂载', /key=\{.*formSeq/.test(pageSrc3), 'no key');
check('有 formSeq 状态', /const \[formSeq, setFormSeq\]/.test(pageSrc3), 'no formSeq');
check('打开表单时 formSeq +1', /setFormSeq\(\(n\) => n \+ 1\)/.test(pageSrc3), 'no increment');

/* ---------- 15. 导入导出同步调整（问题 2）---------- */
const storeSrc3 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'store.js'), 'utf8');
check('导出用 applySecretPath 清空嵌套密码', /applySecretPath\(data, key, \(\) => ''\)/.test(storeSrc3), 'export not fixed');
check('导入用 serialize 加密', /JSON\.stringify\(serialize\(item\.collection/.test(storeSrc3), 'import not encrypting');


/* ---------- 16. dropEmptyAccounts（保存时清理）---------- */
check('有 dropEmptyAccounts 导出', /export function dropEmptyAccounts/.test(editorSrc2), 'no export');

// 从源码提取 dropEmptyAccounts 测试
/**
 * v0.73.4：import 去除要支持**多行**写法。
 *
 * 原来只写 `^import .*$`（单行），一旦 AccountsEditor 把 options 的导入改成
 * 多行 `import {\n  ...\n} from '../options';`，这里就只删掉第一行 `import {`，
 * 剩下的 `mergeOptionCache\n} from '../options';` 留在源码里 → esbuild 报
 * `Unexpected "}"`，整个套件挂掉。
 *
 * 换句话说：这条测试偷偷依赖了「import 必须写一行」。改成跨行匹配，
 * 以后谁排版都不会被误伤。
 */
const pure2 = editorSrc2
  .slice(0, editorSrc2.indexOf('export default function AccountsEditor'))
  .replace(/^import[\s\S]*?from\s*'[^']*';\s*$/gm, '')
  .replace(/export function/g, 'function')
  .replace(/function RoleTags[\s\S]*?\n}\n/, '');
const out2 = esbuild.transformSync(pure2 + '\nmodule.exports = { parseAccounts, serializeAccounts, dropEmptyAccounts };', {
  loader: 'tsx',
  format: 'cjs'
});
const mod2 = { exports: {} };
new Function('module', 'exports', 'require', out2.code)(mod2, mod2.exports, require);
const { dropEmptyAccounts } = mod2.exports;

check('dropEmptyAccounts：全空返回空串', dropEmptyAccounts(JSON.stringify([{ label: '', account: '', password: '', role: [], isDefault: true, note: '' }])) === '', 'not empty');
check('dropEmptyAccounts：有账号保留', dropEmptyAccounts(JSON.stringify([{ label: '', account: 'admin', password: '', role: [], isDefault: true, note: '' }])) !== '', 'dropped');
check('dropEmptyAccounts：只填备注保留', dropEmptyAccounts(JSON.stringify([{ label: '', account: '', password: '', role: [], isDefault: false, note: '备注' }])) !== '', 'dropped');
check('dropEmptyAccounts：只填角色保留', dropEmptyAccounts(JSON.stringify([{ label: '', account: '', password: '', role: ['admin'], isDefault: false, note: '' }])) !== '', 'dropped');
check('dropEmptyAccounts：混合时只留非空', parseAccounts(dropEmptyAccounts(JSON.stringify([
  { label: '', account: '', password: '', role: [], isDefault: true, note: '' },
  { label: '管理员', account: 'admin', password: 'p', role: [], isDefault: false, note: '' }
]))).length === 1, 'wrong count');

/* ---------- 17. 保存时调用 dropEmptyAccounts ---------- */
const formSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'RecordForm.tsx'), 'utf8');
check('RecordForm 保存时清理空账号', /dropEmptyAccounts\(String\(payload\[f\.key\]\)\)/.test(formSrc), 'not called');
check('RecordForm 用 payload 保存', /data: payload/.test(formSrc), 'not using payload');


/* ---------- 18. 搜索排除密码（问题 1）---------- */
const storeSrc4 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'store.js'), 'utf8');
check('有 searchableDataExpr', /function searchableDataExpr/.test(storeSrc4), 'no helper');
check('搜索用 searchableDataExpr', /searchableDataExpr\(collection\)/.test(storeSrc4), 'not used');
check('用 json_set 置空密码', /json_set\(data/.test(storeSrc4), 'no json_set');
check('嵌套数组字段整体排除', /split\('\[\]'\)\[0\]/.test(storeSrc4), 'no nested handling');

/* ---------- 19. openUrl 自动补协议（问题 2）---------- */
const mainSrc = require('./_electron-src.cjs').readElectronSource();
check('openUrl 自动补 https', /u = 'https:\/\/' \+ u/.test(mainSrc), 'no auto protocol');
check('openUrl 仍限制 http/https', /if \(!\/\^https\?:/.test(mainSrc), 'no protocol guard');
check('openUrl 去掉多余斜杠', mainSrc.indexOf("replace(/^\\/+/") >= 0, 'no slash trim');

/* ---------- 20. 备注/标签双模式（问题 3）---------- */
const editorSrc3 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
check('AccountRow 有 tags 字段', /tags: string\[\]/.test(editorSrc3), 'no tags field');
check('parseAccounts 解析 tags', /tags: accountTagsOf\(x\)/.test(editorSrc3), 'not parsed');
// v1.20.0：两样不再二选一 —— 备注和标签可以同时填，编辑态两处 disabled 都已拿掉
check('备注填了则标签不禁用（两样可并存）', !/disabled=\{r\.tags\.length > 0\}/.test(editorSrc3), 'note still disabled');
check('标签选了则备注不禁用（两样可并存）', !/disabled=\{String\(r\.note \|\| ''\)\.trim\(\)\.length > 0\}/.test(editorSrc3), 'tags still disabled');
check('标签用 mode=tags（可自定义）', /mode="tags"/.test(editorSrc3), 'no tags mode');
check('表头是「备注 / 标签」', /备注 \/ 标签/.test(editorSrc3), 'no header');
check('dropEmptyAccounts 把 tags 算非空', /accountTagsOf\(r\)\.length/.test(editorSrc3), 'tags not counted');


/* ---------- 21. 前端搜索也排除密码（关键：之前漏了）---------- */
const pageSrc4 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
check('前端有 searchableText 函数', /function searchableText/.test(pageSrc4), 'no searchableText');
check('前端搜索用 searchableText', /searchableText\(r\.data/.test(pageSrc4), 'not used');
check('前端不再直接 JSON.stringify(data)', !/JSON\.stringify\(r\.data \|\| \{\}\)/.test(pageSrc4), 'still stringify');
/*
 * P2-1（原两条断言失效，改写而不是删）：
 *   旧断言锁的是「数组分支里 `ik === 'password'`」「顶层 `k === 'password'`」这两句硬编码比较，
 *   而报告说病根正是「只跳过三个键、和 store.js 的 SECRET_KEYS 不同源」。
 *   现在排除表改成从 shared/collections 的 SECRET_KEYS 派生，所以断言改成：
 *     ① 数组叶子的排除键是 password（不再是 `ik === 'password'` 那句）；
 *     ② 顶层排除集合含 password / secret / token 三个老键；
 *     ③ 排除路径真的从 SECRET_KEYS 来（和主进程 searchableDataExpr 同一张表）。
 */
check('searchableText 数组叶子排除 password', /arraySkip\[m\[1\]\]\.add\(m\[2\]\)/.test(pageSrc4) && /\['password'\]/.test(pageSrc4), 'no array password exclusion');
check('searchableText 顶层排除 password / secret / token', /new Set<string>\(\['password', 'secret', 'token'\]\)/.test(pageSrc4), 'no top-level exclusion');
check(
  'searchableText 排除表从 SECRET_KEYS 派生（与 store.js 同源）',
  /import \{[^}]*SECRET_KEYS[^}]*\} from '\.\.\/\.\.\/shared\/collections'/.test(pageSrc4) &&
    /SECRET_KEYS as any\)\[conf\.key\]/.test(pageSrc4),
  'not derived from SECRET_KEYS'
);

/* ---------- 22. 后端搜索排除密码 ---------- */
check('后端用 json_set 置空', /json_set\(data/.test(storeSrc4), 'no json_set');
check('后端排除嵌套数组字段', /split\('\[\]'\)\[0\]/.test(storeSrc4), 'no nested exclusion');


/* ---------- 23. 默认账号是可选的（不是必填）---------- */
const editorSrc4 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
check('serializeAccounts 不强制设默认', !/if \(!hasDefault\) out\[0\]\.isDefault = true/.test(editorSrc4), 'still forcing');
check('addRow 不自动设默认', /isDefault: false, note: '', tags: \[\]/.test(editorSrc4), 'addRow still auto-default');
check('removeRow 不自动补默认', !/next\[0\] = Object\.assign\(\{\}, next\[0\], \{ isDefault: true \}\)/.test(editorSrc4), 'removeRow still auto-fills');
check('setDefault 支持取消', /wasDefault \? false : idx === i/.test(editorSrc4), 'cannot unset');
check('Checkbox 不再 disabled', !/disabled=\{r\.isDefault\}/.test(editorSrc4), 'checkbox still disabled');

// 纯函数：没设默认时保持没默认
const noDefault = [{ label: 'A', account: 'a', password: '', role: [], isDefault: false, note: '', tags: [] }];
check('没设默认 → 序列化后还是没默认', parseAccounts(serializeAccounts(noDefault))[0].isDefault === false, parseAccounts(serializeAccounts(noDefault))[0].isDefault);

// 多个默认 → 只留第一个
const twoDefaults = [
  { label: 'A', account: 'a', password: '', role: [], isDefault: true, note: '', tags: [] },
  { label: 'B', account: 'b', password: '', role: [], isDefault: true, note: '', tags: [] }
];
const deduped = parseAccounts(serializeAccounts(twoDefaults));
check('多个默认 → 只留第一个', deduped[0].isDefault === true && deduped[1].isDefault === false, deduped.map((r) => r.isDefault));

/* ---------- 24. 一键启动：没默认时弹窗选 ---------- */
const pageSrc5 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
check('一键启动优先默认账号', /accounts\.find\(\(a\) => a\.isDefault\)/.test(pageSrc5), 'no default pick');
check('唯一账号自动用', /accounts\.length === 1/.test(pageSrc5), 'no single auto');
check('多个且没默认 → 弹窗', /pickAccount\(accounts\)/.test(pageSrc5), 'no picker');


/* ---------- 25. searchableText 必须处理 JSON 字符串（关键 bug）---------- */
const pageSrc6 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
/*
 * P2-1：形状识别从「只认 `[`」扩到「`[` 或 `{`」——
 * siteFields 的 variables 还认 `{KEY: 值}` 这种字典形态（JSON 对象），
 * 只认数组会让对象字符串绕过排除。断言跟着改，不删。
 */
check(
  'searchableText 处理 JSON 字符串（数组 / 对象两种开头都认）',
  /typeof v === 'string' && \/\^\[\[\{\]\/\.test\(v\.trim\(\)\)/.test(pageSrc6),
  'no string parse'
);
check('searchableText 先 parse 再判断数组', /JSON\.parse\(v\)/.test(pageSrc6), 'no JSON.parse');

// 纯函数验证：accounts 是字符串时也要排除密码
const stSrc = (pageSrc6.match(/function searchableText[\s\S]*?\n}/) || [''])[0];
const stOut = esbuild.transformSync(stSrc + '\nmodule.exports = { searchableText };', {
  loader: 'tsx',
  format: 'cjs'
});
const stMod = { exports: {} };
new Function('module', 'exports', 'require', stOut.code)(stMod, stMod.exports, require);
const { searchableText } = stMod.exports;

// 关键场景：accounts 是 JSON 字符串（真实存储格式）
const dataWithStringAccounts = {
  name: '测试站点',
  accounts: JSON.stringify([
    { label: '管理员', account: '7777', password: 'apple', role: [], isDefault: true, note: '', tags: [] }
  ]),
  note: '备注'
};
const hay1 = searchableText(dataWithStringAccounts).toLowerCase();
check('字符串 accounts：搜不到密码', !hay1.includes('apple'), hay1);
check('字符串 accounts：能搜到账号名', hay1.includes('7777'), hay1);
check('字符串 accounts：能搜到站点名', hay1.includes('测试站点'), hay1);

// 数组格式也要正常
const dataWithArrayAccounts = {
  name: '测试站点2',
  accounts: [{ label: '管理员', account: '8888', password: 'banana', role: [], isDefault: true, note: '', tags: [] }]
};
const hay2 = searchableText(dataWithArrayAccounts).toLowerCase();
check('数组 accounts：搜不到密码', !hay2.includes('banana'), hay2);
check('数组 accounts：能搜到账号名', hay2.includes('8888'), hay2);

// 顶层密码字段
const dataWithTopPassword = { name: 'x', password: 'secret123', note: 'y' };
const hay3 = searchableText(dataWithTopPassword).toLowerCase();
check('顶层 password：搜不到', !hay3.includes('secret123'), hay3);

/* ---------- 25.1 P2-1：variables[].value 与 SECRET_KEYS 同源排除 ---------- */
{
  const siteSecrets = (require('../shared/collections.js').SECRET_KEYS.sites || []).slice();
  check('P2-1：SECRET_KEYS.sites 声明了 variables[].value', siteSecrets.indexOf('variables[].value') >= 0, siteSecrets);

  const siteData = {
    name: '生产站',
    accounts: JSON.stringify([{ label: '管理员', account: '7777', password: 'apple', isDefault: true }]),
    variables: JSON.stringify([
      { key: 'TOKEN', value: 'SECRET-VAR-VALUE', secret: true },
      { key: 'tenant', value: '1001' }
    ])
  };
  const haySite = searchableText(siteData, siteSecrets).toLowerCase();
  check('P2-1：变量值（密钥）进不了搜索索引', !haySite.includes('secret-var-value'), haySite);
  /*
   * variables[].value 在 SECRET_KEYS 里是一条路径 → **整个 value 列都排除**
   * （前端按叶子排除，变量名还能按 key 搜；主进程 searchableDataExpr 对嵌套路径是
   *  整段 variables 排除 —— 后端更宽，不会出现「前端搜得到、后端搜不到」的漏网值）。
   */
  check('P2-1：非密钥变量值同样不进索引（路径来自 SECRET_KEYS）', !haySite.includes('1001'), haySite);
  check('P2-1：账号密码仍然排除', !haySite.includes('apple'), haySite);
  check('P2-1：变量名照常能搜到（不把整个 variables 抹掉）', haySite.includes('token') && haySite.includes('tenant'), haySite);

  // 数组形态的 variables 也走同一套规则（不能只处理字符串形态）
  const arrSite = { name: 'S', variables: [{ key: 'TOKEN', value: 'ARRAY-SECRET', secret: true }] };
  check('P2-1：数组形态 variables 的值同样排除', !searchableText(arrSite, siteSecrets).includes('ARRAY-SECRET'), searchableText(arrSite, siteSecrets));

  // 不传 secretPaths 的老调用方：仍能兜住账号密码（accounts 叶子默认排除）
  check('P2-1：不传 paths 时仍排除 accounts[].password', !searchableText(dataWithStringAccounts).includes('apple'), searchableText(dataWithStringAccounts));
}

/* ---------- 26. P2-2：复制路径统一 secret=true / recordToText 脱敏 ---------- */
{
  const cpSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'CollectionPage.tsx'), 'utf8');
  const rdSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'RecordDetail.tsx'), 'utf8');
  check(
    'P2-2：列表页 cURL 复制走 secret=true（定时清空剪贴板）',
    /copy\(buildCurl\(r,\s*envUrlOf\(r\)\),\s*true,/.test(cpSrc),
    'list curl copy still secret=false'
  );
  check(
    'P2-2：列表页整条复制走 secret=true',
    /copy\(recordToText\(r,\s*conf,\s*linkMap\),\s*true,/.test(cpSrc),
    'list recordToText copy still secret=false'
  );
  check(
    'P2-2：详情页 cURL 复制走 secret=true（与 json / text 对齐）',
    /copy\(buildCurl\(record,\s*envUrlOf\(record\)\),\s*true,/.test(rdSrc),
    'detail curl copy still secret=false'
  );
  check(
    'v1.15.2：详情页复制提示按主进程回执给实际秒数（不再写死 30 秒）',
    /clipboardHint\(label, receipt\)/.test(rdSrc) && /JSON 已复制/.test(rdSrc),
    'dynamic clipboard hint missing'
  );

  // recordToText：账号密码 / 密钥变量 / secret 字段必须打码
  const utilsSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils.ts'), 'utf8');
  const uOut = esbuild.transformSync(
    utilsSrc2.replace(/^import[^;]+;$/gm, '') + '\nmodule.exports = { recordToText };',
    { loader: 'ts', format: 'cjs' }
  );
  const uMod = { exports: {} };
  new Function('module', 'exports', 'require', uOut.code)(uMod, uMod.exports, require);
  const recToText = uMod.exports.recordToText;

  const confT = {
    name: '网站管理',
    titleField: 'name',
    fields: [
      { key: 'name', label: '名称', type: 'text' },
      { key: 'accounts', label: '账号列表', type: 'accounts' },
      { key: 'variables', label: '环境变量', type: 'envvars' },
      { key: 'password', label: '密码', type: 'secret' }
    ]
  };
  const recT = {
    title: '站点A',
    data: {
      name: '站点A',
      accounts: JSON.stringify([{ label: '管理员', account: 'admin', password: 'PASSWORD-PLAIN', isDefault: true }]),
      variables: JSON.stringify([
        { key: 'TOKEN', value: 'TOKEN-PLAIN', secret: true },
        { key: 'host', value: 'https://x.com' }
      ]),
      password: 'TOP-PLAIN'
    }
  };
  const plain = recToText(recT, confT, {});
  check('P2-2：recordToText 不拼密码明文', !plain.includes('PASSWORD-PLAIN'), plain);
  check('P2-2：recordToText 不拼变量密钥明文', !plain.includes('TOKEN-PLAIN'), plain);
  check('P2-2：recordToText 不拼 secret 字段明文', !plain.includes('TOP-PLAIN'), plain);
  check('P2-2：recordToText 非密钥变量照常可读', plain.includes('https://x.com'), plain);
  check('P2-2：secret 字段值被替换成打码占位', /密码: ••••••/.test(plain), plain);
}

/* ---------- v0.73.4：账号编辑器里的自定义标签要进选项表 ---------- */
/**
 * 病历（用户反馈）：账号 A 输入自定义标签并保存后，账号 B 的标签候选里没有它，
 * 刷新重进也没有。根因是 `Select mode="tags"` 只把新值存进**当前账号那一行的 tags 字段**，
 * 从来没进过「设置 → 选项配置 → 标签」这张表。
 */
{
  const editorSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
  check(
    'v0.73.4：账号编辑器导入了 appendOptionValue（新标签/新角色要进选项集）',
    /import[\s\S]{0,200}appendOptionValue[\s\S]{0,80}from\s*'\.\.\/options'/.test(editorSrc),
    'no appendOptionValue import'
  );
  check(
    'v0.81.x：rememberOption 只剩一套（key 固定 tags，role 那套已删）',
    /const rememberOption = async \(\s*values:\s*string\[\]/.test(editorSrc) && !/'role'/.test(editorSrc),
    'rememberOption 还带 role 分支'
  );
  check(
    'v0.73.4：标签会写进选项表（api.saveOptions 拿 key 变量，tags 与 role 同一条通道）',
    /api\.saveOptions\(\s*key\s*,/.test(editorSrc),
    'no saveOptions(key)'
  );
  check(
    'v0.73.4：写盘后同步进程内缓存（其它页面立刻能选到新值）',
    /mergeOptionCache\(\s*key\s*,/.test(editorSrc),
    'no mergeOptionCache(key)'
  );
  check(
    'v0.73.4：标签 onChange 同时做两件事（存本行 + 收进选项表）',
    /setCell\(i, 'tags', v\)/.test(editorSrc) && /rememberOption\(v as string\[\]\)/.test(editorSrc),
    'tags onChange 没同时处理'
  );
  /* 用户第二轮反馈：「我发现角色字段也有这个问题」—— 现在角色没了，这条通道只剩 tags 一条 */
  check(
    'v0.81.x：角色字段已删（不再有 setCell(i, \'role\') / rememberOption(\'role\')）',
    !/setCell\(i, 'role'/.test(editorSrc) && !/rememberOption\('role'/.test(editorSrc),
    'role 通道还在'
  );
  check(
    'v0.81.x：不再有绑到 r.role 的 Select（角色输入框已删）',
    !/value=\{r\.role\}/.test(editorSrc),
    'role Select 还在'
  );

  /*
   * 反向：appendOptionValue 对「已存在」和「空值」必须返回 null，
   * 否则每敲一次都会写盘、把列表写脏。
   */
  const optSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'options.ts'), 'utf8');
  check('appendOptionValue 仍在 options.ts（单一事实源）', /export function appendOptionValue/.test(optSrc), 'missing');
}

/* ---------- v0.73.5：去掉「保存」按钮 + 账号可点复制 ---------- */
{
  const optEditorSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'OptionEditor.tsx'), 'utf8');
  // 只数 JSX 里的按钮文字，不算注释（注释里会写「保存」二字解释为什么删）
  const btnSaveCount = (optEditorSrc.match(/>\s*保存\s*</g) || []).length;
  check('v0.73.5：选项配置里没有「保存」按钮了（改了就存，不留按钮）', btnSaveCount === 0, btnSaveCount);
  check(
    'v0.73.5：改名走失焦落盘（不是每个字符都写盘）',
    /onBlur=\{\(\) => persist\('env'/.test(optEditorSrc) && /onBlur=\{\(\) => persist\(cfg\.key/.test(optEditorSrc),
    '改名没有 onBlur 保存'
  );
  check(
    'v0.73.5：改环境颜色立即落盘（选颜色是一次性动作）',
    /persist\('env', next, '环境'\)/.test(optEditorSrc),
    '改色没有即时保存'
  );

  const editorSrc3 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'AccountsEditor.tsx'), 'utf8');
  check(
    'v0.73.5：账号文字可点复制（有 copyAccount 且绑定到单元格）',
    /const copyAccount = async/.test(editorSrc3) && /onClick=\{\(\) => copyAccount\(r\.account\)\}/.test(editorSrc3),
    '没有点账号复制'
  );
  check(
    'v0.73.5：点账号复制走 api.copy(值, true) —— 与密码共用「30 秒后自动清空」同一套机制',
    /api\.copy\(v, true\)/.test(editorSrc3),
    '账号复制没有共用敏感模式'
  );
  check(
    'v1.15.2：账号与密码用同一个回执提示（秒数随设置，不写死）',
    /clipboardHint\('密码已复制', receipt\)/.test(editorSrc3) && /clipboardHint\('账号已复制', receipt\)/.test(editorSrc3),
    '两处提示文案不一致'
  );
  check(
    'v0.73.5：账号可键盘触达（role=button + tabIndex + Enter/Space）',
    /role="button"/.test(editorSrc3) && /tabIndex=\{0\}/.test(editorSrc3) && /e\.key === 'Enter'/.test(editorSrc3),
    '键盘不可达'
  );
}

/* ---------- v0.73.4：设置页「添加」要立即落盘 ---------- */
/**
 * 用户复现路径：「设置添加角色 → 回去编辑 → 复现问题」。
 *
 * 根因在 OptionEditor：`添加` 只改本地列表，`保存` 才写盘，而那个保存按钮
 * 在每组右上角、离输入框很远 —— 列表里已经出现新角色了，用户当然以为已生效，
 * 结果回编辑页看不到。
 *
 * 修法：添加 / 删除都立即 persist（写盘 + invalidateOptions），保存按钮保留（幂等）。
 */
{
  const optEditorSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'OptionEditor.tsx'), 'utf8');
  check(
    'v0.73.4：OptionEditor 有 persist（轻量保存：只写一个 key，不拉全量覆盖别的组）',
    /const persist = async \(key: string, items: any\[\], label: string(?:, okText\?: string)?\)/.test(optEditorSrc),
    'no persist helper'
  );
  check(
    'v0.73.4：persist 会 invalidateOptions（否则编辑页还拿旧缓存）',
    /const persist[\s\S]{0,400}invalidateOptions\(\)/.test(optEditorSrc),
    'persist 没清缓存'
  );
  check(
    'v0.73.4：添加选项后立即落盘（addString 里调 persist）',
    /const addString = \([\s\S]{0,700}persist\(key, next, label\)/.test(optEditorSrc),
    'addString 没 persist'
  );
  check(
    'v1.15.4：删标签改为先查用量再落盘（askRemoveTag 里调 api.tagUsage，无人在用时 persist 候选移除）',
    /const askRemoveTag = async \(tag: string\)[\s\S]{0,900}api\.tagUsage\(tag\)[\s\S]{0,700}persist\('tags', next, '标签'/.test(optEditorSrc),
    'askRemoveTag 没查用量或没 persist'
  );
  check(
    'v0.73.4：添加环境也立即落盘（addEnv 里调 persist）',
    /const addEnv = \(\) => \{[\s\S]{0,700}persist\('env'/.test(optEditorSrc),
    'addEnv 没 persist'
  );
  // 反向：persist 不能顺手 applyAll —— 那会覆盖用户正在编辑的其它选项组
  const persistBody = (() => {
    const at = optEditorSrc.indexOf('const persist = async');
    return at >= 0 ? optEditorSrc.slice(at, at + 700) : '';
  })();
  check(
    'v0.73.4：persist 里不调 applyAll（避免覆盖其它组未保存的改动）',
    !!persistBody && !/applyAll\(\)/.test(persistBody),
    persistBody ? persistBody.slice(0, 200) : 'persist 没找到'
  );
}

const failed = results.filter((r) => !r.ok);
console.log('===== 账号合并测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
