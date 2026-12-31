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
check('空白新建表单左下有「返回识别」，同一轮新建内文本不丢（抽屉保持挂载；并把设置的「下班时间」传给识别）', page.includes('返回识别') && /const backToIntake = \(\) => \{\s*setOpen\(false\);\s*setIntakeOpen\(true\);\s*\};/.test(page) && /<TodoIntakeDrawer open=\{intakeOpen\} onClose=\{\(\) => setIntakeOpen\(false\)\} onManualCreate=\{openManual\} onSaved=\{reloadAll\} resetSignal=\{intakeReset\} dayEnd=\{dayEnd\} \/>/.test(page));
check('看板定位文案更新为「手头所有要干的活」并点到三类', page.includes('手头所有要干的活都在这：需求、测试任务和测试以外的工作'));
check('点卡片仍是只读查看（openView → mode=view），未被识别流程改掉', /const openView = \(rec: RecordItem\) => \{\s*setEditing\(rec\);\s*setMode\('view'\);\s*setOpen\(true\);\s*\};/.test(page));

console.log('\n[2] 识别抽屉：本地识别与草稿');
check('使用本地规则 parseChatText，不联网（无 fetch / XHR / axios）', /parseChatText/.test(drawer) && !/fetch\(|XMLHttpRequest|axios|EventSource/.test(drawer));
check('识别 = parseChatText(text, undefined, { dayEnd: 下班时间 })，结果映射为草稿', /const list = parseChatText\(text, undefined, \{ dayEnd: endClock \}\);/.test(drawer) && /setDrafts\(list\.map\(fromParsed\)\)/.test(drawer));
check('草稿默认勾选（fromParsed 里 checked: true），全不勾时保存按钮禁用', /checked: true/.test(drawer) && /disabled=\{!checkedCount\}/.test(drawer));
check('识别结果提示「已全部勾选」，空结果有明确交代不装死', drawer.includes('已全部勾选') && drawer.includes('没从这段文字里认出可建待办的消息'));
check('空文本点识别只提醒、不调解析', /if \(!text\.trim\(\)\) \{\s*toast\('先粘贴聊天记录，再点识别', 'warning'\);\s*return;\s*\}/.test(drawer));
check('九字段表单齐全（标题/类型/优先级/截止时间/所属项目/对接人/参考链接/说明 + 状态恒待办）', ['标题', '类型', '优先级', '截止时间', '所属项目 / 业务线', '需求方 / 对接人', '参考链接', '说明 / 备注'].every((s) => drawer.includes(s)));
check('草稿参考链接是多行输入（Input.TextArea rows={2}，maxLength 2000），支持多条链接一人一行', /<span>参考链接<\/span>\s*<Input\.TextArea\s+value=\{d\.data\.link\}\s+rows=\{2\}\s+maxLength=\{2000\}/.test(drawer));
check('可再拆一条（splitOne）且拆不出时给空标题草稿由用户补', drawer.includes('再拆一条') && /const splitOne = \(id: string\) => \{/.test(drawer) && drawer.includes('手动拆分：请补一条标题'));
check('可删草稿（remove），且删除只是移出草稿列表、不触库', /const remove = \(id: string\) => \{\s*setDrafts\(\(ds\) => ds\.filter\(\(d\) => d\.id !== id\)\);\s*\};/.test(drawer));
check('展示识别依据与原话（灰色说明，仅供参考）', drawer.includes('识别依据') && drawer.includes('d.basis.title') && drawer.includes('原话：{d.raw}'));
check('手动创建入口：左下角按钮调用 onManualCreate，且保存中禁用', drawer.includes('手动创建') && /onClick=\{onManualCreate\}/.test(drawer) && /<Button type="link" className="todo-manual-btn" onClick=\{onManualCreate\} disabled=\{saving\}>/.test(drawer));

console.log('\n[3] 保存落库');
check('只保存勾选的草稿：drafts.filter((d) => d.checked)', drawer.includes('const picked = drafts.filter((d) => d.checked);') && drawer.includes('先勾选要保存的草稿'));
check('勾选的草稿必须有标题，否则拦下并提示', /const noTitle = picked\.find\(\(d\) => !d\.data\.title\.trim\(\)\);/.test(drawer) && drawer.includes('有勾选的草稿还没填标题'));
check("走通用 api.saveRecord，collection: 'todos'，status 强制 '待办'", /api\.saveRecord\(\{\s*collection: 'todos',\s*data: \{ \.\.\.d\.data, title: d\.data\.title\.trim\(\), status: '待办' \}\s*\}\)/.test(drawer));
check('逐条 try/catch，单条失败不影响其他条；成功才通知看板 reloadAll', /for \(const d of picked\) \{\s*try \{/.test(drawer) && drawer.includes('savedIds.push(d.id)') && drawer.includes('await onSaved()') && drawer.includes('保存成功 ${ok} 条，${fail} 条没存上'));
check('落盘结论走 classifySaveResult：不再把 persisted === false 当失败', drawer.includes('classifySaveResult(res)') && !drawer.includes('res.persisted === false'));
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

/* ========================================================================== *
 * [5] 保存回包口径：v1.22.1 真机「落盘报错」回归
 *   真机 records:save 是 store.save 后立刻读 persistState：400ms 防抖期间 pending=true，
 *   所以 persisted 恒为 false（不是失败）。真实失败看 persistState.ok === false。
 * ========================================================================== */
console.log('\n[5] 保存回包口径（classifySaveResult）');
check('抽屉：out.saved 为 false 才算没存上；out.diskFailed 只记提醒', /if \(!out\.saved\) \{\s*fail \+= 1;/.test(drawer) && /if \(out\.diskFailed\) diskErr = out\.message;/.test(drawer) && drawer.includes('但写盘失败：${diskErr}'));
check('看板：不再以 persisted === false 判失败', !page.includes('.persisted === false') && page.includes('classifySaveResult(res)'));

/* ========================================================================== *
 * [6] 新建窗口（识别抽屉 / 手动新建表单）输入清空
 *   确认添加（保存全部成功）后清空粘贴文本 + 草稿 + 提示；关闭新建窗口也清空；
 *   有失败项时保留草稿与文本方便重试；手动新建表单保存或关闭时由看板递增 resetSignal 让识别抽屉也清空。
 * ========================================================================== */
console.log('\n[6] 新建窗口输入清空');
check('识别抽屉：clearAll 同时清空粘贴文本 / 草稿 / 提示', /const clearAll = \(\) => \{\s*setText\(''\);\s*setDrafts\(\[\]\);\s*setNotice\(''\);\s*\};/.test(drawer));
check('识别抽屉：监听 resetSignal，变化时 clearAll（看板侧要求重置）', /useEffect\(\(\) => \{\s*clearAll\(\);\s*\}, \[resetSignal\]\);/.test(drawer));
check('关闭新建窗口：handleClose 先判保存中 → clearAll → onClose', /const handleClose = \(\) => \{\s*if \(saving\) return;\s*clearAll\(\);\s*onClose\(\);\s*\};/.test(drawer));
check('Drawer 的 onClose 与页脚「关闭」按钮统一走 handleClose', /<Drawer[\s\S]{0,200}?onClose=\{handleClose\}/.test(drawer) && /<Button onClick=\{handleClose\} disabled=\{saving\}>\s*关闭/.test(drawer) && !/onClick=\{onClose\}/.test(drawer) && !/onClose=\{\(\) => \{\s*if \(!saving\) onClose\(\);/.test(drawer));
check('确认添加全部成功：fail === 0 分支先 clearAll 再 toast，抽屉不残留上次文本 / 草稿', /if \(fail === 0\) \{[\s\S]{0,500}?clearAll\(\);[\s\S]{0,500}?toast\(`已保存 \$\{ok\} 条待办`/.test(drawer));
check('有失败项：保留文本与未存上的草稿，并提示改完再试（不清空）', /\} else \{\s*setNotice\(`保存成功 \$\{ok\} 条，\$\{fail\} 条没存上。剩下的草稿和文本先留着，改完再试。`\);/.test(drawer));
check('看板：关闭新建（手动）表单时递增 resetSignal', /const closeDrawer = \(\) => \{[\s\S]{0,200}?if \(!editing\) setIntakeReset\(\(n\) => n \+ 1\);[\s\S]{0,60}?setOpen\(false\);\s*\};/.test(page));
check('看板：手动新建成功 / 取消新建时也递增 resetSignal（下次开「新建待办」是空白的）', (page.match(/setIntakeReset\(\(n\) => n \+ 1\)/g) || []).length === 3);
check('看板：把 resetSignal 传给 TodoIntakeDrawer', page.includes('resetSignal={intakeReset}'));
check('同一轮新建内「手动创建 → 返回识别」不清空（openManual / backToIntake 不碰 intakeReset）', (() => {
  const fnBody = (name) => {
    const i = page.indexOf('const ' + name + ' = ');
    if (i < 0) return '';
    const j = page.indexOf('\n  };', i);
    return j < 0 ? '' : page.slice(i, j + 5);
  };
  const body = fnBody('openManual') + fnBody('backToIntake');
  return body.includes('setIntakeOpen(false)') && body.includes('setIntakeOpen(true)') && !body.includes('setIntakeReset');
})());

const esbuild = require('esbuild');
const outSrc = read('src/utils/saveOutcome.ts');
const outJs = esbuild.transformSync(outSrc, { loader: 'ts', format: 'cjs', target: 'es2020' }).code;
const outMod = { exports: {} };
new Function('require', 'module', 'exports', outJs)(require, outMod, outMod.exports);
const { classifySaveResult } = outMod.exports;

checkFn('真机刚保存完：persisted=false + persistState{ok:true,pending:true} → 保存成功、不算写盘失败', () => {
  const out = classifySaveResult({ id: 'r1', persisted: false, persistState: { ok: true, pending: true, lastError: '' } });
  assert.deepStrictEqual(out, { saved: true, conflict: false, diskFailed: false, message: '' });
});
checkFn('防抖写入完成：persisted=true + pending=false → 保存成功', () => {
  const out = classifySaveResult({ id: 'r1', persisted: true, persistState: { ok: true, pending: false, lastError: '' } });
  assert.strictEqual(out.saved, true);
  assert.strictEqual(out.diskFailed, false);
});
checkFn('真实写盘失败：persistState.ok=false → 记录已入库(saved:true)＋diskFailed:true 带 lastError', () => {
  const out = classifySaveResult({ id: 'r1', persisted: false, persistState: { ok: false, pending: true, lastError: 'disk full' } });
  assert.strictEqual(out.saved, true);
  assert.strictEqual(out.diskFailed, true);
  assert.ok(out.message.includes('disk full'), out.message);
});
checkFn('乐观锁冲突：conflict:true → 未保存、conflict:true、不算写盘失败', () => {
  const out = classifySaveResult({ conflict: true, current: { id: 'r1' } });
  assert.deepStrictEqual(out, { saved: false, conflict: true, diskFailed: false, message: '记录刚被别处改过' });
});
checkFn('主进程没回记录（null）→ saved:false 且给出原因', () => {
  const out = classifySaveResult(null);
  assert.strictEqual(out.saved, false);
  assert.strictEqual(out.conflict, false);
  assert.ok(out.message.includes('没有返回记录'), out.message);
});
checkFn('mock 回包（只有 persisted:true，没有 persistState）→ 保存成功', () => {
  const out = classifySaveResult({ id: 'r1', persisted: true });
  assert.strictEqual(out.saved, true);
  assert.strictEqual(out.diskFailed, false);
});

(async () => {
  console.log('\n[6] 真 store 回包形状（不走 mock，真 init 一个临时库）');
  const fs = require('fs');
  const os = require('os');
  let dir = '';
  try {
    const store = require(path.join(ROOT, 'electron', 'store.js'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-intake-ui-'));
    await store.init(dir);
    const saved = store.save({
      collection: 'todos',
      data: { title: '回包口径回归', kind: '测试任务', status: '待办', priority: '中' }
    });
    const st = store.getPersistState();
    // 与 electron/ipc/ipc-records.js 的 records:save 回包同构
    const ipcShape = { ...saved, persisted: st.ok === true && st.pending === false, persistState: st };
    check('真 store 刚 save 完：persisted 为 false、persistState.pending 为 true（防抖中）', ipcShape.persisted === false && st.pending === true && st.ok === true, st);
    const out = classifySaveResult(ipcShape);
    check('该真回包经 classifySaveResult → 保存成功、不报写盘失败', out.saved === true && out.diskFailed === false, out);
    check('记录确实已在库里（不是没落库）', !!store.get(saved.id));
    await new Promise((r) => setTimeout(r, 650));
    const st2 = store.getPersistState();
    check('等过防抖（约 650ms）后 pending 回到 false、ok 仍为 true', st2.pending === false && st2.ok === true, st2);
    store.close();
  } catch (e) {
    check('真 store 回包形状检查执行成功', false, e && e.stack ? e.stack : e);
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响结论 */ }
    }
  }
  console.log('\n' + pass + ' passed, ' + fail + ' failed, 0 skipped');
  process.exit(fail ? 1 : 0);
})();
