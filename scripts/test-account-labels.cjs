/**
 * test-account-labels.cjs —— v1.20.0「账号备注/标签不再二选一 + 用途重名软提醒」
 *
 * 盯三件事：
 *   1. shared/accountLabels.js：用途重名的唯一口径 —— 用途优先、没填用途退回账号名、
 *      空行（刚添加还没填）不参与；提示文案只在真有重名时给，措辞是提醒不是拦截。
 *   2. 编辑表单 AccountsEditor（真实 React + antd 服务端渲染 + 源码断言）：
 *      · 备注输入框、标签下拉都不再带 disabled —— 两样可以同时填；placeholder 改成「选或新建标签（可多个）」；
 *      · 有重名才渲染 .account-dup-hint（role="status"），没重名 / 空行不出现；
 *      · 只读视图仍把备注和标签并排显示；数据层 parse/serialize 原样保留两样。
 *   3. 保存与生成时的提醒（不拦）：RecordForm 保存成功后追加黄色 toast、没有 return 拦截；
 *      generateConfig 照常 ok:true 生成，warnings 里多一条重名提示；ConfigPage 照旧展示 yamlResult.warnings。
 *
 * 只读源码 + 跑纯函数 + SSR，不起 Electron、不连数据库。
 */
const fs = require('fs');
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

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const editorSrc = read('src/components/AccountsEditor.tsx');
const formSrc = read('src/components/RecordForm.tsx');
const configPageSrc = read('src/pages/ConfigPage.tsx');
const cssSrc = read('src/styles/03-pages.css');

/* ============================================================
 * 0. 语法闸 + 新模块
 * ============================================================ */
for (const [rel, src] of [
  ['src/components/AccountsEditor.tsx', editorSrc],
  ['src/components/RecordForm.tsx', formSrc]
]) {
  let ok = true;
  let err = '';
  try {
    esbuild.transformSync(src, { loader: 'tsx', jsx: 'automatic', target: 'node18' });
  } catch (e) {
    ok = false;
    err = e.message;
  }
  check('语法：' + path.basename(rel) + ' 能转译', ok, err);
}

const L = require(path.join(ROOT, 'shared', 'accountLabels.js'));
const { accountUsageOf, accountKeyOf, duplicateAccountKeys, duplicateAccountKeysHint } = L;
check('shared/accountLabels.js 导出四个函数', [accountUsageOf, accountKeyOf, duplicateAccountKeys, duplicateAccountKeysHint].every((f) => typeof f === 'function'));
check(
  'shared/accountLabels.js 被编辑表单 / 保存流程 / 配置生成三处共同引用（同一口径）',
  /from '\.\.\/\.\.\/shared\/accountLabels\.js'/.test(editorSrc) &&
    /from '\.\.\/\.\.\/shared\/accountLabels\.js'/.test(formSrc) &&
    /require\('\.\/accountLabels\.js'\)/.test(read('shared/configGen.js')),
  '引用没接齐'
);

/* ---------- 1. 用途口径 ---------- */
check('accountUsageOf：去首尾空白', accountUsageOf({ label: '  管理员 ' }) === '管理员', accountUsageOf({ label: '  管理员 ' }));
check('accountUsageOf：空 / null / 非对象一律空串', accountUsageOf({ label: null }) === '' && accountUsageOf(null) === '' && accountUsageOf({}) === '');
check('accountKeyOf：有用填写用途', accountKeyOf({ label: ' 管理员 ', account: 'admin' }) === '管理员', accountKeyOf({ label: ' 管理员 ', account: 'admin' }));
check('accountKeyOf：没填用途退回账号名', accountKeyOf({ label: '', account: ' admin ' }) === 'admin', accountKeyOf({ label: '', account: ' admin ' }));
check('accountKeyOf：全空白也退回账号名', accountKeyOf({ label: '   ', account: 'admin' }) === 'admin', accountKeyOf({ label: '   ', account: 'admin' }));
check('accountKeyOf：两样都没填 → 空串（不参与查重）', accountKeyOf({ label: '', account: '' }) === '' && accountKeyOf({}) === '');

/* ---------- 2. 查重正反例 ---------- */
const J = (x) => JSON.stringify(x);
check('查重：用途各不相同时 → 空数组', J(duplicateAccountKeys([{ label: '管理员', account: 'admin' }, { label: '商家', account: 'shop' }])) === '[]');
check('查重：空数组 / 非数组不崩', J(duplicateAccountKeys([])) === '[]' && J(duplicateAccountKeys(null)) === '[]' && J(duplicateAccountKeys(undefined)) === '[]');
check('查重：两个「管理员」→ 命中 1 条 count 2', J(duplicateAccountKeys([{ label: '管理员', account: 'admin' }, { label: '管理员', account: 'admin2' }])) === J([{ key: '管理员', count: 2 }]));
check(
  '查重：三个同名 → count 3；首尾空白算同一个名字',
  J(duplicateAccountKeys([{ label: '管理员' }, { label: ' 管理员 ' }, { label: '管理员' }])) === J([{ key: '管理员', count: 3 }]),
  duplicateAccountKeys([{ label: '管理员' }, { label: ' 管理员 ' }, { label: '管理员' }])
);
check(
  '查重：多组重名按首次出现顺序返回',
  J(duplicateAccountKeys([{ label: 'B' }, { label: 'A' }, { label: 'B' }, { label: 'A' }, { label: 'C' }, { label: 'A' }])) === J([{ key: 'B', count: 2 }, { key: 'A', count: 3 }])
);
check(
  '查重：刚点「添加账号」的全空行 / 只填密码的行不参与（不误报）',
  J(duplicateAccountKeys([{ label: '', account: '', password: '', note: '', tags: [] }, { label: '', account: '', password: '', note: '', tags: [] }, { label: '管理员', account: 'admin' }, { label: '', account: '', password: 'x', note: '', tags: [] }])) === '[]'
);
check(
  '查重：都没填用途、账号名同为 admin → 生成时都会变成 accounts.admin，同样算重名',
  J(duplicateAccountKeys([{ label: '', account: 'admin' }, { label: '', account: 'admin' }])) === J([{ key: 'admin', count: 2 }]),
  duplicateAccountKeys([{ label: '', account: 'admin' }, { label: '', account: 'admin' }])
);
check(
  '查重：一个填了用途 admin、另一个没填用途但账号名是 admin → 撞键',
  J(duplicateAccountKeys([{ label: 'admin', account: 'a1' }, { label: '', account: 'admin' }])) === J([{ key: 'admin', count: 2 }])
);
check(
  '不误报：用途「管理员」+ 账号 admin，与另一条用途不同的账号（admin2）',
  J(duplicateAccountKeys([{ label: '管理员', account: 'admin' }, { label: '普通用户', account: 'admin2' }])) === '[]'
);
check('标签写了「管理员」但用途不同 → 不算重名（标签不参与）', J(duplicateAccountKeys([{ label: '管理员', account: 'admin', tags: ['管理员'] }, { label: '商家', account: 'shop', tags: ['管理员'] }])) === '[]');

/* ---------- 3. 提示文案 ---------- */
check('提示：没有重名 → 空串（不打扰）', duplicateAccountKeysHint([{ label: '管理员', account: 'admin' }]) === '');
const hint = duplicateAccountKeysHint([{ label: '管理员', account: 'admin' }, { label: '管理员', account: 'admin2' }]);
check('提示：点名是「用途」重名、哪个名字、几个', hint.indexOf('账号「用途」重名') === 0 && hint.indexOf('「管理员」共 2 个') > 0, hint);
check('提示：说明后果是 accounts 段同名键、登录只命中一个', hint.indexOf('accounts 段会出现同名键') > 0 && hint.indexOf('登录按用途名查找只会命中其中一个') > 0, hint);
check('提示：给的是建议，不是「不能保存 / 不允许」', hint.indexOf('建议改成不同的用途名') > 0 && !/不能保存|不允许|必须改/.test(hint), hint);

/* ============================================================
 * 4. generateConfig 真跑：重名只警告、照常生成
 * ============================================================ */
const { generateConfig } = require(path.join(ROOT, 'shared', 'configGen.js'));
const baseEnv = { env: { name: 'test', baseUrl: 'https://x.local' } };
const dupGen = generateConfig({
  blocks: {
    ...baseEnv,
    accounts: { items: [{ label: '管理员', account: 'admin' }, { label: '管理员', account: 'admin2' }] }
  }
});
const dupWarn = (dupGen.warnings || []).filter((w) => w.indexOf('账号「用途」重名') >= 0);
check('生成：用途重名时 ok 仍是 true（只提醒、不拦生成）', dupGen.ok === true, dupGen.warnings);
check('生成：warnings 里有一条重名提示，点名「管理员」共 2 个', dupWarn.length === 1 && dupWarn[0].indexOf('「管理员」共 2 个') > 0, dupGen.warnings);
check('生成：accounts 段照常写出（两份都在，没被悄悄删掉）', dupGen.code.indexOf('accounts:') >= 0 && (dupGen.code.match(/^  "?管理员"?:$/gm) || []).length === 2, dupGen.code.split('\n').filter((l) => l.indexOf('管理员') >= 0));

const okGen = generateConfig({
  blocks: {
    ...baseEnv,
    accounts: { items: [{ label: '管理员', account: 'admin' }, { label: '商家', account: 'shop' }] }
  }
});
check('生成：用途不重名 → 没有这条警告', okGen.ok === true && !(okGen.warnings || []).some((w) => w.indexOf('账号「用途」重名') >= 0), okGen.warnings);

const noLabelGen = generateConfig({ blocks: { ...baseEnv, accounts: { items: [{ label: '', account: 'admin' }, { account: 'admin' }] } } });
check('生成：没填用途的两条同账号名 → 同样警告（键退回账号名）', noLabelGen.ok === true && (noLabelGen.warnings || []).some((w) => w.indexOf('「admin」共 2 个') > 0), noLabelGen.warnings);

const fallbackGen = generateConfig({ blocks: { ...baseEnv, accounts: { items: [{ label: '', account: 'admin' }] } } });
check('生成：单条没填用途 → 键仍退回账号名 admin，无重名警告', fallbackGen.ok === true && /^  admin:$/m.test(fallbackGen.code) && !(fallbackGen.warnings || []).some((w) => w.indexOf('重名') >= 0), fallbackGen.code);

check(
  'ConfigPage 仍把 yamlResult.warnings 逐条渲染出来（重名提示能被用户看到）',
  /yamlResult\.warnings\.length/.test(configPageSrc) && /yamlResult\.warnings\.map/.test(configPageSrc)
);

/* ============================================================
 * 5. 编辑表单源码断言：二选一限制真的拿掉了
 * ============================================================ */
const noteTagSlice = (() => {
  const a = editorSrc.indexOf('<div className="note-tag-row">');
  const b = a >= 0 ? editorSrc.indexOf('</div>', a) : -1;
  return a >= 0 && b > a ? editorSrc.slice(a, b) : '';
})();
check('源码：找到备注 / 标签同一行的编辑区', noteTagSlice.length > 100 && noteTagSlice.indexOf('<Input') >= 0 && noteTagSlice.indexOf('mode="tags"') >= 0);
check(
  '备注输入框没有 disabled（填了标签也能写备注）',
  /value=\{r\.note\}[\s\S]{0,240}?placeholder="限制、注意事项…"[\s\S]{0,160}?onChange=\{\(e\) => setCell\(i, 'note'/.test(noteTagSlice) && !/disabled=\{r\.tags\.length > 0\}/.test(noteTagSlice)
);
check(
  '标签下拉没有 disabled（写了备注也能选标签）',
  /value=\{r\.tags\}[\s\S]{0,200}?onChange=\{\(v\) => \{/.test(noteTagSlice) && !/disabled=\{String\(r\.note/.test(noteTagSlice) && !/disabled=/.test(noteTagSlice)
);
check('标签 placeholder 改成「选或新建标签（可多个）」，不再说「或选标签」', noteTagSlice.indexOf('placeholder="选或新建标签（可多个）"') >= 0 && noteTagSlice.indexOf('或选标签') < 0);
check('标签仍走 mode="tags" 多选自由输入，且新值仍写进全局选项表', /mode="tags"/.test(noteTagSlice) && /rememberOption\(v as string\[\]\)/.test(noteTagSlice));
check('旧的「二选一」注释已改写成说明两者可并存', !/二选一：填了备注就不能选标签/.test(editorSrc) && /备注和标签不再二选一/.test(editorSrc));

/* ---------- 6. 编辑表单源码：重名软提示接线 ---------- */
check('AccountsEditor 引用 accountLabels 的查重 + 文案', /duplicateAccountKeys,\s*duplicateAccountKeysHint/.test(editorSrc) && /duplicateAccountKeys\(rows\)/.test(editorSrc));
check(
  '有重名时才渲染 .account-dup-hint（role="status"），文案带「不拦你保存」',
  /\{dupHint \? \(\s*<div className="account-dup-hint" role="status">[\s\S]{0,220}?\{dupHint\}（不拦你保存）/.test(editorSrc)
);
check(
  '重名提示只是提示：编辑态没有因为重名 return / 禁用保存按钮',
  !/dupUses\.length[^\n]*return/.test(editorSrc) && !/dupHint[^\n]*disabled/.test(editorSrc)
);
check('样式：.accounts-editor .account-dup-hint 已写进源样式（软黄底 + 文字色 + 图标色）', /\.accounts-editor \.account-dup-hint\s*\{/.test(cssSrc) && /\.accounts-editor \.account-dup-hint > \.anticon\s*\{/.test(cssSrc));

/* ============================================================
 * 7. 真实 React + antd 服务端渲染 AccountsEditor
 * ============================================================ */
function makeRenderer() {
  const cache = new Map();
  const fakeApi = new Proxy({}, { get: () => async () => ({}) });
  function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs);
    const src = fs.readFileSync(abs, 'utf8');
    const loader = /\.tsx$/.test(abs) ? 'tsx' : 'ts';
    const { code } = esbuild.transformSync(src, {
      loader,
      format: 'cjs',
      jsx: 'automatic',
      target: 'node18',
      charset: 'utf8',
      sourcefile: abs
    });
    const mod = { exports: {} };
    cache.set(abs, mod.exports);
    const req = (id) => {
      if (id === 'react') return require('react');
      if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
      if (id === 'antd') return require('antd');
      if (id === '@ant-design/icons') return require('@ant-design/icons');
      if (id === '../api' || id === './api') return { __esModule: true, default: fakeApi };
      if (id === '../msg') return { toast: () => {} };
      if (id === '../utils/clipboardHint') return { clipboardHint: (s) => s };
      if (id.startsWith('.')) {
        const base = path.resolve(path.dirname(abs), id);
        const hit = ['.tsx', '.ts', '.js', '.json'].map((ext) => base + ext).filter((p) => fs.existsSync(p))[0] || (fs.existsSync(base) ? base : null);
        if (!hit) throw new Error('测试找不到模块：' + id + '（来自 ' + abs + '）');
        const rel = path.relative(ROOT, hit).replace(/\\/g, '/');
        if (rel.indexOf('shared/') === 0) return require(hit);
        return load(hit);
      }
      return require(id);
    };
    new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    cache.set(abs, mod.exports);
    return mod.exports;
  }
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const mod = load(path.join(ROOT, 'src/components/AccountsEditor.tsx'));
  return { mod, React, renderToStaticMarkup };
}

let R = null;
let loadErr = '';
try {
  R = makeRenderer();
} catch (e) {
  loadErr = (e && e.stack) || String(e);
}
check('AccountsEditor 能被真实加载（React + antd + 共享模块）', !!R, loadErr.slice(0, 400));

if (R) {
  const { mod, React, renderToStaticMarkup } = R;
  const Editor = mod.default;
  const mk = (rows, readOnly) => {
    try {
      return renderToStaticMarkup(React.createElement(Editor, { value: JSON.stringify(rows), onChange: () => {}, readOnly: !!readOnly }));
    } catch (e) {
      return '<!--THROW-->' + ((e && e.message) || e);
    }
  };
  const admin = { label: '管理员', account: 'admin', password: 'p1', isDefault: false, note: '', tags: [] };
  const admin2 = { label: '管理员', account: 'admin2', password: 'p2', isDefault: false, note: '', tags: [] };

  /* ---- 编辑态：不重名 ---- */
  const uniqueHtml = mk([admin, { label: '商家', account: 'shop', password: 'p3', isDefault: false, note: '', tags: [] }]);
  check('SSR 编辑态：不重名时不出现 .account-dup-hint', uniqueHtml.indexOf('account-dup-hint') < 0 && uniqueHtml.indexOf('账号「用途」重名') < 0, uniqueHtml.slice(0, 300));

  /* ---- 编辑态：重名 ---- */
  const dupHtml = mk([admin, admin2]);
  check('SSR 编辑态：两个「管理员」→ 出现 .account-dup-hint（role="status"）', dupHtml.indexOf('class="account-dup-hint"') >= 0 && dupHtml.indexOf('role="status"') >= 0, dupHtml.slice(0, 300));
  check('SSR 编辑态：提示里点名「管理员」共 2 个', dupHtml.indexOf('账号「用途」重名') >= 0 && dupHtml.indexOf('「管理员」共 2 个') >= 0);
  check('SSR 编辑态：提示末尾带「不拦你保存」且有警告图标', dupHtml.indexOf('建议改成不同的用途名（不拦你保存）') >= 0 && /account-dup-hint[\s\S]{0,200}?anticon/.test(dupHtml));

  /* ---- 编辑态：备注 / 标签两样都能填 ---- */
  const bothRow = { label: '管理员', account: 'admin', password: 'p1', isDefault: false, note: '仅测试环境有效', tags: ['测试专用', '管理员'] };
  const bothHtml = mk([bothRow]);
  check('SSR 编辑态：备注和标签都渲染出来（两样可以同时存在）', bothHtml.indexOf('仅测试环境有效') >= 0 && bothHtml.indexOf('测试专用') >= 0 && bothHtml.indexOf('管理员') >= 0);
  const noteInputTag = (bothHtml.match(/<input[^>]*placeholder="限制、注意事项…"[^>]*>/) || [''])[0];
  check('SSR 编辑态：备注输入框没有被 disabled（有标签时也能写备注）', noteInputTag.length > 0 && !/\bdisabled\b/.test(noteInputTag) && !noteInputTag.includes('disabled=""'), noteInputTag);
  check('SSR 编辑态：标签下拉没有被禁用（有备注时也能选标签）', bothHtml.indexOf('ant-select-disabled') < 0 && bothHtml.indexOf('ant-select-multiple') >= 0 && bothHtml.indexOf('测试专用') >= 0, bothHtml.indexOf('ant-select-disabled'));
  const emptyTagsHtml = mk([{ label: '商家', account: 'shop', password: 'p3', isDefault: false, note: '只写了备注', tags: [] }]);
  check('SSR 编辑态：只写了备注、标签为空时，标签下拉仍可点且显示新 placeholder「选或新建标签（可多个）」', emptyTagsHtml.indexOf('ant-select-disabled') < 0 && emptyTagsHtml.indexOf('选或新建标签（可多个）') >= 0 && emptyTagsHtml.indexOf('或选标签') < 0, emptyTagsHtml.slice(0, 200));
  check('SSR 编辑态：旧的「或选标签」placeholder 不再出现', bothHtml.indexOf('或选标签') < 0);

  /* ---- 编辑态：空行不误报 ---- */
  const emptyHtml = mk([{ label: '', account: '', password: '', isDefault: false, note: '', tags: [] }, { label: '', account: '', password: '', isDefault: false, note: '', tags: [] }]);
  check('SSR 编辑态：两行刚添加的空账号不报重名', emptyHtml.indexOf('account-dup-hint') < 0 && emptyHtml.indexOf('账号「用途」重名') < 0 && emptyHtml.indexOf('还没有账号') < 0);
  const blankHtml = mk([]);
  check('SSR 编辑态：一个账号都没有时不报重名、仍显示空态提示与添加按钮', blankHtml.indexOf('account-dup-hint') < 0 && blankHtml.indexOf('还没有账号') >= 0 && blankHtml.indexOf('添加账号') >= 0);

  /* ---- 只读态：两样并排显示 ---- */
  const roHtml = mk([bothRow], true);
  check('SSR 只读态：备注和标签并排显示（老行为不回退）', roHtml.indexOf('仅测试环境有效') >= 0 && roHtml.indexOf('测试专用') >= 0 && roHtml.indexOf('管理员') >= 0);
  check('SSR 只读态：不渲染编辑用的重名提示（只读不是输入场景）', roHtml.indexOf('account-dup-hint') < 0);

  /* ---- 数据层：备注 + 标签并存能存能读 ---- */
  const ser = JSON.parse(mod.serializeAccounts([bothRow]));
  check('数据层：serializeAccounts 同时保留备注和标签', ser.length === 1 && ser[0].note === '仅测试环境有效' && J(ser[0].tags) === J(['测试专用', '管理员']), ser);
  const back = mod.parseAccounts(JSON.stringify(ser));
  check('数据层：parseAccounts 读回来两样都在', back.length === 1 && back[0].note === '仅测试环境有效' && J(back[0].tags) === J(['测试专用', '管理员']), back);
  const dropped = mod.dropEmptyAccounts(JSON.stringify([{ label: '管理员', account: 'admin', password: '', isDefault: false, note: '', tags: [] }, { label: '', account: '', password: '', isDefault: false, note: '只写了备注', tags: [] }, { label: '', account: '', password: '', isDefault: false, note: '', tags: ['只写了标签'] }]));
  check('数据层：保存前清理留着「只有备注」或「只有标签」的行，只丢全空行', dropped.indexOf('只写了备注') >= 0 && dropped.indexOf('只写了标签') >= 0 && dropped.split('"label":"管理员"').length === 2, dropped);
}

/* ============================================================
 * 8. 保存成功后的提醒（RecordForm）：存在、是 warning、在成功后、不是拦截
 * ============================================================ */
check('RecordForm 引用 accountLabels 与 parseAccounts', /import AccountsEditor, \{[^}]*parseAccounts[^}]*\} from '\.\/AccountsEditor'/.test(formSrc) && /import\s*\{\s*duplicateAccountKeysHint\s*\}\s*from '\.\.\/\.\.\/shared\/accountLabels\.js'/.test(formSrc));
const saveSlice = (() => {
  const a = formSrc.indexOf('const save = async () => {');
  const b = formSrc.indexOf('const saved = await api.saveRecord', a);
  const c = formSrc.indexOf('} catch', b);
  return formSrc.slice(a, c);
})();
check(
  '保存流程：每个 accounts 字段在 dropEmptyAccounts 之后用 parseAccounts + duplicateAccountKeysHint 查重',
  /dropEmptyAccounts\(String\(payload\[f\.key\]\)\);\s*const dupHint = duplicateAccountKeysHint\(parseAccounts\(String\(payload\[f\.key\]\)\)\);\s*if \(dupHint\) accountDupHints\.push\(dupHint\);/.test(saveSlice)
);
check(
  '保存流程：重名不会提前 return（api.saveRecord 仍会被调用）',
  saveSlice.indexOf('api.saveRecord') > saveSlice.indexOf('accountDupHints.push(dupHint)') && !/if \(dupHint\)[^\n]*return/.test(saveSlice) && !/accountDupHints\.length[^\n]*return/.test(saveSlice)
);
check(
  '保存流程：成功提示之后逐条追加 warning toast（不拦你保存，只是提醒）',
  /toast\(record && record\.id \? '已保存' : '已新增'\);\s*for \(const h of accountDupHints\) toast\(h, 'warning'\);\s*onSaved\(saved\);/.test(saveSlice)
);
check('保存流程：toast 是 warning 类型（黄色），不会盖掉成功提示的栈（TipBar 最多 3 条）', /toast\(h, 'warning'\)/.test(saveSlice) && /MAX_TIPS = 3/.test(read('src/tip.ts')));

/* ---------- 汇总 ---------- */
console.log('');
console.log('===== 账号备注/标签解禁 + 用途重名软提醒（v1.20.0）=====');
console.log(results.length - failed.length + '/' + results.length + ' passed');
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + (typeof f.extra === 'string' ? f.extra : JSON.stringify(f.extra))));
}
process.exit(failed.length ? 1 : 0);
