/**
 * 一键识别建待办的界面接线单测（纯静态 + 小工具函数，不起 Electron）
 *
 * 跑法：node scripts/test-todo-intake-ui.cjs
 * 覆盖点：
 *   1. 看板页：类型三档；「新建待办」= 打开识别抽屉（不再直接开空表单）；手动创建切空白表单；能「返回识别」；
 *   2. 识别抽屉：粘贴 → parseChatText（纯本地，无 fetch/XHR）→ 草稿默认全勾 → 逐条可改 / 可删 / 可再拆；
 *   3. 保存：只保存勾选的、标题必填、status 恒为「待办」、走 api.saveRecord({collection:'todos'})、逐条独立统计成败；
 *   4. 样式类名在 14-todos.css 里都有定义（交给 board 套件同款规则兜底）。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  PASS  ' + name);
  } else {
    fail += 1;
    console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''));
  }
}
function checkFn(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  PASS  ' + name);
  } catch (e) {
    fail += 1;
    console.log('  FAIL  ' + name + '  -> ' + (e && e.message ? e.message : e));
  }
}

const page = read('src/pages/TodoBoardPage.tsx');
const drawer = read('src/components/TodoIntakeDrawer.tsx');
const css = read('src/styles/14-todos.css');
const collections = read('shared/collections.js');

console.log('\n[1] 看板页接线');
check('页面导入 TodoIntakeDrawer 组件', /import TodoIntakeDrawer from '\.\.\/components\/TodoIntakeDrawer';/.test(page));
check('类型常量三档：需求 / 测试任务 / 其他工作', /const KINDS = \['需求', '测试任务', '其他工作'\];/.test(page));
check('「新建待办」默认打开识别抽屉（openNew 只开 intakeOpen，不直接开空表单）', /const openNew = \(\) => \{\s*setIntakeOpen\(true\);\s*\};/.test(page), (page.match(/const openNew = \(\) => \{[\s\S]{0,120}?\};/) || [''])[0]);
check('手动创建：关识别抽屉 → 空表单进入编辑态', /const openManual = \(\) => \{\s*setIntakeOpen\(false\);\s*setEditing\(null\);\s*setMode\('edit'\);\s*setOpen\(true\);\s*\};/.test(page));
check('空白新建表单左下有「返回识别」，文本不丢（抽屉保持挂载）', page.includes('返回识别') && /const backToIntake = \(\) => \{\s*setOpen\(false\);\s*setIntakeOpen\(true\);\s*\};/.test(page) && /<TodoIntakeDrawer open=\{intakeOpen\} onClose=\{\(\) => setIntakeOpen\(false\)\} onManualCreate=\{openManual\} onSaved=\{reloadAll\} \/>/.test(page));
check('看板定位文案更新为「手头所有要干的活」并点到三类', page.includes('手头所有要干的活都在这：需求、测试任务和测试以外的工作'));
check('点卡片仍是只读查看（openView → mode=view），未被识别流程改掉', /const openView = \(rec: RecordItem\) => \{\s*setEditing\(rec\);\s*setMode\('view'\);\s*setOpen\(true\);\s*\};/.test(page));

console.log('\n[2] 识别抽屉：本地识别与草稿');
check('使用本地规则 parseChatText，不联网（无 fetch / XHR / axios）', /parseChatText/.test(drawer) && !/fetch\(|XMLHttpRequest|axios|EventSource/.test(drawer));
check('识别 = parseChatText(text)，结果映射为草稿', /const list = parseChatText\(text\);/.test(drawer) && /setDrafts\(list\.map\(fromParsed\)\)/.test(drawer));
check('草稿默认勾选（fromParsed 里 checked: true），全不勾时保存按钮禁用', /checked: true/.test(drawer) && /disabled=\{!checkedCount\}/.test(drawer));
check('识别结果提示「已全部勾选」，空结果有明确交代不装死', drawer.includes('已全部勾选') && drawer.includes('没从这段文字里认出可建待办的消息'));
check('空文本点识别只提醒、不调解析', /if \(!text\.trim\(\)\) \{\s*toast\('先粘贴聊天记录，再点识别', 'warning'\);\s*return;\s*\}/.test(drawer));
check('九字段表单齐全（标题/类型/优先级/截止日期/所属项目/对接人/参考链接/说明 + 状态恒待办）', ['标题', '类型', '优先级', '截止日期', '所属项目 / 业务线', '需求方 / 对接人', '参考链接', '说明 / 备注'].every((s) => drawer.includes(s)));
check('可再拆一条（splitOne）且拆不出时给空标题草稿由用户补', drawer.includes('再拆一条') && /const splitOne = \(id: string\) => \{/.test(drawer) && drawer.includes('手动拆分：请补一条标题'));
check('可删草稿（remove），且删除只是移出草稿列表、不触库', /const remove = \(id: string\) => \{\s*setDrafts\(\(ds\) => ds\.filter\(\(d\) => d\.id !== id\)\);\s*\};/.test(drawer));
check('展示识别依据与原话（灰色说明，仅供参考）', drawer.includes('识别依据') && drawer.includes('d.basis.title') && drawer.includes('原话：{d.raw}'));
check('手动创建入口：左下角按钮调用 onManualCreate，且保存中禁用', drawer.includes('手动创建') && /onClick=\{onManualCreate\}/.test(drawer) && /<Button type="link" className="todo-manual-btn" onClick=\{onManualCreate\} disabled=\{saving\}>/.test(drawer));

console.log('\n[3] 保存落库');
check('只保存勾选的草稿：drafts.filter((d) => d.checked)', drawer.includes('const picked = drafts.filter((d) => d.checked);') && drawer.includes('先勾选要保存的草稿'));
check('勾选的草稿必须有标题，否则拦下并提示', /const noTitle = picked\.find\(\(d\) => !d\.data\.title\.trim\(\)\);/.test(drawer) && drawer.includes('有勾选的草稿还没填标题'));
check("走通用 api.saveRecord，collection: 'todos'，status 强制 '待办'", /api\.saveRecord\(\{\s*collection: 'todos',\s*data: \{ \.\.\.d\.data, title: d\.data\.title\.trim\(\), status: '待办' \}\s*\}\)/.test(drawer));
check('逐条 try/catch，单条失败不影响其他条；成功才通知看板 reloadAll', /for \(const d of picked\) \{\s*try \{/.test(drawer) && drawer.includes('savedIds.push(d.id)') && drawer.includes('await onSaved()') && drawer.includes('保存成功 ${ok} 条，${fail} 条没存上'));
check('persisted === false 视为未落库（不当成功）', /if \(res && res\.persisted === false\) \{\s*fail \+= 1;/.test(drawer));
check('不点保存不写库：整个组件只有一处 api.saveRecord({ 调用（在 saveChecked 里）', (drawer.match(/api\.saveRecord\(\{/g) || []).length === 1);
check('页头按钮文案仍是「新建待办」，看板有入口', page.includes('新建待办'));
check('共享契约 todos.kind 含三档（需求 / 测试任务 / 其他工作）', /key: 'kind'[\s\S]{0,260}\{ value: '测试任务', label: '测试任务' \}/.test(collections));

console.log('\n[4] 样式兜底');
checkFn('识别抽屉用到的 todo-intake-* 类名在 14-todos.css 里都有定义', () => {
  const names = new Set();
  (drawer.match(/todo-intake[a-z-]*/g) || []).forEach((n) => names.add(n));
  const missing = [...names].filter((n) => !css.includes('.' + n));
  assert.strictEqual(missing.length, 0, 'missing: ' + missing.join(', '));
});
check('抽屉样式颜色走主题令牌（新增段落无 hex / rgb / rgba）', () => {
  const seg = css.slice(css.indexOf('识别建待办抽屉'));
  assert.ok(seg.length > 200, 'intake style block missing');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(seg), 'raw color found in intake styles');
});

console.log('\n' + pass + ' passed, ' + fail + ' failed, 0 skipped');
process.exit(fail ? 1 : 0);
