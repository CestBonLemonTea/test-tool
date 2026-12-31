'use strict';
/**
 * v1.21.0 需求待办看板回归套件（unit 档：纯函数 + 源码契约，不碰真实资产、不起浏览器）
 *
 * 覆盖四层：
 *   1. shared/collections.js —— todos 集合契约（九字段顺序 / 选项 / 默认值 / 不走通用表格的能力位）；
 *   2. TodoBoardPage.tsx 纯逻辑区 —— toData 兜底、dueInfo 截止口径（当天不算逾期 / 已完成不标红）、isOverdue、isWebLink；
 *   3. 页面源码契约 —— 点卡片只读（查看块里没有任何可编辑控件）、编辑态才有 Form、持久化走通用 saveRecord 且带上 tags/favorite/baseUpdatedAt；
 *   4. 接线与样式 —— 路由 / 侧栏（资产组第一项）/ 预览种子 / 样式聚合顺序 / 契约校验脚本同步。
 *
 * 界面真交互（点击、保存、拖拽、筛选）由浏览器 E2E 验证，不在本套件里重复。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const esbuild = require('esbuild');
const dayjs = require('dayjs');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra).slice(0, 260) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const vals = (field) => ((field && field.options) || []).map((o) => (o && typeof o === 'object' ? o.value : o));

/* ========================================================================== *
 * 1. todos 集合契约（shared/collections.js）
 * ========================================================================== */
console.log('===== 1. todos 集合契约 =====');
const collections = require(path.join(ROOT, 'shared', 'collections.js'));
const todos = collections.COLLECTIONS.find((c) => c.key === 'todos');
const f = (key) => (todos && todos.fields ? todos.fields.find((x) => x.key === key) : null);

check('COLLECTIONS 里有 todos，且 key 不重复', !!todos && collections.COLLECTIONS.filter((c) => c.key === 'todos').length === 1);
check('todos 挂在「资产」组，名字「需求待办」，图标 CheckSquareOutlined，标题字段 title',
  !!todos && todos.group === '资产' && todos.name === '需求待办' && todos.icon === 'CheckSquareOutlined' && todos.titleField === 'title',
  todos && { group: todos.group, name: todos.name, icon: todos.icon, titleField: todos.titleField });
check('集合总数 9（本次新增第 9 个：todos）', collections.COLLECTIONS.length === 9, collections.COLLECTIONS.length);

const EXPECTED_KEYS = ['title', 'kind', 'status', 'priority', 'dueAt', 'project', 'requester', 'link', 'note'];
check('九个字段且顺序照契约：' + EXPECTED_KEYS.join(' / '), !!todos && same(todos.fields.map((x) => x.key), EXPECTED_KEYS), todos && todos.fields.map((x) => x.key));
check('title：必填 text', !!f('title') && f('title').type === 'text' && f('title').required === true, f('title'));
check('kind：select，三档 需求 / 测试任务 / 其他工作，默认 需求', !!f('kind') && f('kind').type === 'select' && same(vals(f('kind')), ['需求', '测试任务', '其他工作']) && f('kind').default === '需求', f('kind'));
check('status：select，四列严格按 待办/进行中/等待中/已完成 排序，默认 待办（没有已取消/阻塞）',
  !!f('status') && f('status').type === 'select' && same(vals(f('status')), ['待办', '进行中', '等待中', '已完成']) && f('status').default === '待办', f('status'));
check('priority：select，高/中/低，默认 中', !!f('priority') && f('priority').type === 'select' && same(vals(f('priority')), ['高', '中', '低']) && f('priority').default === '中', f('priority'));
check('dueAt：date（只存日期）', !!f('dueAt') && f('dueAt').type === 'date', f('dueAt'));
check('project / requester：text；link（支持多条，一条一行）/ note：textarea', ['project', 'requester'].every((k) => f(k) && f(k).type === 'text') && ['link', 'note'].every((k) => f(k) && f(k).type === 'textarea'));
check('select 选项都是 {value,label} 且 value === label（落库就是中文标签）',
  ['kind', 'status', 'priority'].every((k) => (f(k).options || []).every((o) => o && typeof o === 'object' && String(o.value) === String(o.label))));
check('字段九宫格里没有「负责人/指派人/工时/来源单号」这类没确认过的字段',
  !todos.fields.some((x) => /assign|owner|assignee|工时|工单号|source/i.test(String(x.key) + ' ' + String(x.label))), todos.fields.map((x) => x.key));
check('不走通用表格收藏：noFavorite / capabilities.favorite=false，页头动作全是通用导入导出刷新',
  todos.noFavorite === true && !!todos.capabilities && todos.capabilities.favorite === false && ['importData', 'importTemplate', 'exportData', 'refresh'].every((a) => todos.capabilities.headerActions.includes(a)), todos.capabilities);
check('listFields 都是真字段；filterField = status', same(todos.listFields, ['kind', 'status', 'priority', 'dueAt', 'project']) && todos.listFields.every((k) => !!f(k)) && todos.filterField === 'status', todos.listFields);

/* ========================================================================== *
 * 2. 纯逻辑区（从 TodoBoardPage.tsx 切出来，esbuild 去类型后真跑）
 * ========================================================================== */
console.log('\n===== 2. 纯逻辑：toData / dueInfo / isOverdue / isWebLink =====');
const pageSrc = read('src/pages/TodoBoardPage.tsx');
const logicStart = pageSrc.indexOf("const COLLECTION = 'todos';");
const logicEnd = pageSrc.indexOf('type Props = {');
check('能从 TodoBoardPage.tsx 切出纯逻辑区', logicStart > 0 && logicEnd > logicStart, { logicStart, logicEnd });
const logicJs = esbuild.transformSync(pageSrc.slice(logicStart, logicEnd), { loader: 'ts', format: 'cjs' }).code;
const logic = new Function('require', 'module', 'exports', 'dayjs', logicJs + '\nreturn { STATUSES, KINDS, PRIORITIES, toData, dueInfo, isOverdue, isWebLink, linkLines, isValidYmd, isValidDue, parseDue, dueToFormDayjs, dayEndDayjs, DONE_FOLD_N, visibleDone, sortDoneRecent };')(require, {}, { exports: {} }, dayjs);

check('四列与类型/优先级常量与契约一致',
  same([...logic.STATUSES], ['待办', '进行中', '等待中', '已完成']) && same([...logic.KINDS], ['需求', '测试任务', '其他工作']) && same([...logic.PRIORITIES], ['高', '中', '低']));
check('isValidYmd：合法日期 true；空串 / 非补零 / 带时间 / 乱写 false',
  logic.isValidYmd('2027-01-10') === true && logic.isValidYmd('') === false && logic.isValidYmd('2027-1-5') === false && logic.isValidYmd('2027-01-10 08:00') === false && logic.isValidYmd('next week') === false);

console.log('\n===== 2b. 截止时间：日期+时刻（v1.24.0） =====');
checkFn('parseDue：合法日期 与 日期+时刻；真实日期/时刻校验；只有日期按 23:59', () => {
  const a = logic.parseDue('2027-01-10');
  const b = logic.parseDue('2027-01-10 18:00');
  assert.ok(a && b);
  assert.strictEqual(a.hasTime, false);
  assert.deepStrictEqual([a.hh, a.mm], [23, 59]);
  assert.strictEqual(b.hasTime, true);
  assert.deepStrictEqual([b.hh, b.mm], [18, 0]);
  assert.ok(a.ms > b.ms, '只有日期的 23:59 晚于当天 18:00');
  for (const bad of ['2026-02-30', '2027-01-10 24:00', '2027-01-10 12:60', '2027-1-5 8:00', '2027-01-10T08:00', '明天']) assert.strictEqual(logic.parseDue(bad), null, bad);
  assert.strictEqual(logic.isValidDue('2027-01-10 08:00'), true);
  assert.strictEqual(logic.isValidDue('2027-01-10 8:00'), false);
});
checkFn('dueInfo 带时刻：到点前「今天 HH:mm 到期」不算逾期；过了时刻「已超时」算逾期', () => {
  const d = { status: '待办', dueAt: '2026-12-31 18:00' };
  const before = logic.dueInfo(d, new Date(2026, 11, 31, 17, 59, 59).getTime());
  const at = logic.dueInfo(d, new Date(2026, 11, 31, 18, 0, 0).getTime());
  const after = logic.dueInfo(d, new Date(2026, 11, 31, 18, 0, 1).getTime());
  assert.deepStrictEqual(before, { text: '今天 18:00 到期', over: false, today: true });
  assert.deepStrictEqual(at, { text: '今天 18:00 到期', over: false, today: true });
  assert.deepStrictEqual(after, { text: '今天 18:00 已超时', over: true, today: false });
  assert.strictEqual(logic.isOverdue({ status: '待办', dueAt: '2026-12-31 18:00' }), false);
});
checkFn('dueInfo 带时刻：昨天/更早 → 逾期 N 天；明天 → 明天 HH:mm 到期；再往后 → 还有 N 天；已完成不标红', () => {
  const now = new Date(2026, 11, 31, 10, 0, 0).getTime();
  assert.deepStrictEqual(logic.dueInfo({ status: '待办', dueAt: '2026-12-30 18:00' }, now), { text: '逾期 1 天', over: true, today: false });
  assert.deepStrictEqual(logic.dueInfo({ status: '待办', dueAt: '2026-12-28 09:00' }, now), { text: '逾期 3 天', over: true, today: false });
  assert.deepStrictEqual(logic.dueInfo({ status: '待办', dueAt: '2027-01-01 09:30' }, now), { text: '明天 09:30 到期', over: false, today: false });
  assert.deepStrictEqual(logic.dueInfo({ status: '待办', dueAt: '2027-01-05 09:30' }, now), { text: '还有 5 天', over: false, today: false });
  assert.deepStrictEqual(logic.dueInfo({ status: '已完成', dueAt: '2026-12-28 09:00' }, now), { text: '截止 2026-12-28 09:00', over: false, today: false });
});
checkFn('dueInfo 老数据只有日期：口径不变（当天一整天都是「今天到期」，不按 00:00 算超时）', () => {
  const d = { status: '待办', dueAt: '2026-12-31' };
  assert.deepStrictEqual(logic.dueInfo(d, new Date(2026, 11, 31, 23, 59, 59).getTime()), { text: '今天到期', over: false, today: true });
  assert.deepStrictEqual(logic.dueInfo(d, new Date(2026, 11, 31, 0, 0, 0).getTime()), { text: '今天到期', over: false, today: true });
  assert.strictEqual(logic.isOverdue(d, new Date(2026, 11, 31, 23, 59, 59).getTime()), false);
});
checkFn('dueToFormDayjs：带时刻原样；老数据只有日期按「下班时间」补时刻；脏值 null；dayEnd 缺省 18:00', () => {
  const a = logic.dueToFormDayjs('2027-01-10 09:30', '17:30');
  assert.strictEqual(a.format('YYYY-MM-DD HH:mm'), '2027-01-10 09:30');
  const b = logic.dueToFormDayjs('2027-01-10', '17:30');
  assert.strictEqual(b.format('YYYY-MM-DD HH:mm'), '2027-01-10 17:30');
  assert.strictEqual(logic.dueToFormDayjs('2027-01-10', '乱写').format('YYYY-MM-DD HH:mm'), '2027-01-10 18:00');
  assert.strictEqual(logic.dueToFormDayjs('下周', '17:30'), null);
  assert.strictEqual(logic.dayEndDayjs('17:30').format('HH:mm'), '17:30');
});

const FULL = {
  title: '对账报表导出', kind: '其他工作', status: '等待中', priority: '高', dueAt: '2027-01-10',
  project: '订单中心', requester: '产品-李敏', link: 'https://docs.example.local/x', note: '说明'
};
checkFn('toData：九字段齐全时原样带出', () => {
  assert.deepStrictEqual(logic.toData({ id: 'a', title: FULL.title, data: { ...FULL } }), { ...FULL });
});
checkFn('toData：字段首尾空白被 trim', () => {
  const d = logic.toData({ id: 'a', data: { ...FULL, title: '  带空格  ', project: ' 订单中心 ', requester: ' 李敏 ', link: '  https://a  ', note: '  备注  ', kind: ' 需求 ', status: ' 待办 ', priority: ' 低 ' } });
  assert.strictEqual(d.title, '带空格');
  assert.strictEqual(d.project, '订单中心');
  assert.strictEqual(d.requester, '李敏');
  assert.strictEqual(d.link, 'https://a');
  assert.strictEqual(d.note, '备注');
  assert.strictEqual(d.kind, '需求');
  assert.strictEqual(d.status, '待办');
  assert.strictEqual(d.priority, '低');
});
checkFn('toData：空 data / null 不抛，全部落到合法默认值', () => {
  const d = logic.toData({ id: 'x', title: '老记录只有标题', data: null });
  assert.deepStrictEqual(d, { title: '老记录只有标题', kind: '需求', status: '待办', priority: '中', dueAt: '', project: '', requester: '', link: '', note: '' });
});
checkFn('toData：多条参考链接按行保留，Windows 的 \\r\\n 统一成 \\n', () => {
  const d = logic.toData({ id: 'a', data: { ...FULL, link: '  https://a.example/1\r\nhttps://b.example/2\rhttps://c.example/3  ' } });
  assert.strictEqual(d.link, 'https://a.example/1\nhttps://b.example/2\nhttps://c.example/3');
});
checkFn('linkLines：一条一行、去空行与行首尾空白；空串 / 纯空白 → []；单条 → 一行', () => {
  assert.deepStrictEqual(logic.linkLines('https://a\n\n  https://b  \r\n文档路径'), ['https://a', 'https://b', '文档路径']);
  assert.deepStrictEqual(logic.linkLines(''), []);
  assert.deepStrictEqual(logic.linkLines('   \n  '), []);
  assert.deepStrictEqual(logic.linkLines('https://only'), ['https://only']);
});
checkFn('toData：不认识的枚举值/非法截止日被归位（不把脏值带进看板）', () => {
  const d = logic.toData({ id: 'x', data: { title: 't', kind: '缺陷', status: '已取消', priority: '紧急', dueAt: '2027/01/10', project: 123, requester: null, link: undefined, note: { a: 1 } } });
  assert.strictEqual(d.kind, '需求');
  assert.strictEqual(d.status, '待办');
  assert.strictEqual(d.priority, '中');
  assert.strictEqual(d.dueAt, '');
  assert.strictEqual(d.project, '123');
  assert.strictEqual(d.requester, '');
  assert.strictEqual(d.link, '');
  assert.ok(typeof d.note === 'string');
});

const ymd = (offset) => dayjs().startOf('day').add(offset, 'day').format('YYYY-MM-DD');
const base = { ...FULL, status: '待办' };
const due = (over) => logic.dueInfo({ ...base, ...over });
check('dueInfo：没填截止日 → 未设截止，不逾期', (() => { const r = due({ dueAt: '' }); return r.text === '未设截止' && r.over === false && r.today === false; })());
check('dueInfo：逾期 3 天 → 「逾期 3 天」+ over', (() => { const r = due({ dueAt: ymd(-3) }); return r.text === '逾期 3 天' && r.over === true && r.today === false; })());
check('dueInfo：截止日当天 → 「今天到期」，不算逾期（over=false, today=true）', (() => { const r = due({ dueAt: ymd(0) }); return r.text === '今天到期' && r.over === false && r.today === true; })());
check('dueInfo：明天 → 「明天到期」，不算逾期', (() => { const r = due({ dueAt: ymd(1) }); return r.text === '明天到期' && r.over === false && r.today === false; })());
check('dueInfo：还有 5 天 → 「还有 5 天」', (() => { const r = due({ dueAt: ymd(5) }); return r.text === '还有 5 天' && r.over === false; })());
check('isOverdue：未完成 + 过期 = true；今天到期 = false；明天 = false', logic.isOverdue({ ...base, dueAt: ymd(-1) }) === true && logic.isOverdue({ ...base, dueAt: ymd(0) }) === false && logic.isOverdue({ ...base, dueAt: ymd(1) }) === false);
check('dueInfo：状态「已完成」即使截止日已过也只显示日期，不标红不算逾期', (() => {
  const past = ymd(-3);
  const r = due({ status: '已完成', dueAt: past });
  return r.text === '截止 ' + past && r.over === false && r.today === false && logic.isOverdue({ ...base, status: '已完成', dueAt: past }) === false;
})());
check('dueInfo：已完成但没设截止日 → 仍是「未设截止」', due({ status: '已完成', dueAt: '' }).text === '未设截止');
check('dueInfo：非 YYYY-MM-DD 的脏值 → 原样「截止 xxx」、不炸不标红', (() => { const r = due({ dueAt: '下周' }); return r.text === '截止 下周' && r.over === false; })());
check('isWebLink：http/https 可点；javascript: / ftp: / 相对路径 / 空串不可点',
  logic.isWebLink('https://docs.example.local/a') === true && logic.isWebLink('HTTP://x') === true && logic.isWebLink('javascript:alert(1)') === false && logic.isWebLink('ftp://x') === false && logic.isWebLink('docs/a.md') === false && logic.isWebLink('') === false);

/* ========================================================================== *
 * 3. 页面源码契约：只读查看 / 编辑才可改 / 持久化不丢字段
 * ========================================================================== */
console.log('\n===== 3. 页面源码契约 =====');
const viewMark = "{mode === 'view' && view && editing ? (";
const viewStart = pageSrc.indexOf(viewMark);
const formStart = pageSrc.indexOf('<Form<TodoFormValues>', viewStart);
const viewBlock = viewStart >= 0 && formStart > viewStart ? pageSrc.slice(viewStart, formStart) : '';
check('抽屉是按 mode 二选一：查看块与编辑 Form 互斥（mode === view ? 只读块 : Form）', viewStart > 0 && formStart > viewStart && pageSrc.indexOf('<Form<TodoFormValues>') === formStart);
check('查看块包含 .todo-view，且里面没有任何可编辑控件（无 Form / Input / Select / DatePicker / TextArea / contentEditable）',
  viewBlock.includes('className="todo-view"') && !/<(Form|Input|Input\.TextArea|Select|DatePicker|TextArea)\b/.test(viewBlock) && !/contentEditable/.test(viewBlock), viewBlock.length);
check('查看块把状态/优先级/类型、截止、项目、对接人、参考链接、说明都展示出来',
  ['view.status', 'view.priority', 'view.kind', 'view.dueAt', 'view.project', 'view.requester', 'view.link', 'view.note'].every((k) => viewBlock.includes(k)));
check('查看块参考链接逐行渲染（linkLines(view.link).map），只把 http(s) 渲染成 <a>（isWebLink 把关，带 noopener noreferrer）', viewBlock.includes('linkLines(view.link).map') && viewBlock.includes('isWebLink(u) ?') && viewBlock.includes('rel="noopener noreferrer"'));
check('抽屉标题在查看态带「只读」pill', pageSrc.includes('{mode === \'view\' ? <span className="todo-mode-pill">只读</span> : null}'));
check('查看态底部按钮：删除 / 关闭 / 编辑（编辑按钮进入编辑态）', pageSrc.includes("deleteConfirm('删除')") && pageSrc.includes('<Button onClick={closeDrawer}>关闭</Button>') && pageSrc.includes('onClick={enterEdit}'));
check('编辑态底部按钮：删除到回收站 / 取消 / 保存；保存才 form.submit()', pageSrc.includes("deleteConfirm('删除到回收站')") && pageSrc.includes('onClick={cancelEdit}') && pageSrc.includes('onClick={() => form.submit()}'));
check('新建走 openNew（空表单进入编辑态）；编辑走 enterEdit', /const openNew = \(\) => \{/.test(pageSrc) && pageSrc.includes('enterEdit'));
check('编辑取消/新建关闭不落库：closeDrawer / cancelEdit 里没有 saveRecord', (() => {
  const a = pageSrc.indexOf('const closeDrawer = ');
  const b = pageSrc.indexOf('const handleFinish = ');
  const seg = a > 0 && b > a ? pageSrc.slice(a, b) : '';
  return seg.length > 50 && !/saveRecord/.test(seg);
})());
check('表单校验：标题必填（whitespace）+ 最多 200 字，提示「标题不能为空」', pageSrc.includes("{ required: true, whitespace: true, message: '标题不能为空' }") && pageSrc.includes("message: '标题最多 200 个字'"));
check('表单九字段齐全（title/kind/status/priority/dueAt/project/requester/link/note 的 Form.Item name）',
  EXPECTED_KEYS.every((k) => new RegExp('Form\\.Item[^>]*name="' + k + '"', 's').test(pageSrc) || pageSrc.includes('name="' + k + '"')), EXPECTED_KEYS.filter((k) => !pageSrc.includes('name="' + k + '"')));
check('编辑表单参考链接是多行输入（Form.Item name="link" 内是 Input.TextArea rows={3}，maxLength 2000）', /<Form\.Item name="link" label="参考链接">\s*<Input\.TextArea rows=\{3\}[^>]*maxLength=\{2000\}/.test(pageSrc));
check('保存走通用 api.saveRecord(payload)，没有新 IPC', pageSrc.includes('await api.saveRecord(payload)') && pageSrc.includes('await api.records(COLLECTION)') && pageSrc.includes('await api.removeRecord(editing.id)'));
check('更新时带回原 tags / favorite（否则 store.save 会按默认值清空）', pageSrc.includes('tags: rec && Array.isArray(rec.tags) ? rec.tags : []') && pageSrc.includes('favorite: !!(rec && rec.favorite)'));
check('更新时带 baseUpdatedAt 做乐观锁；落盘结论走 classifySaveResult（不再把 persisted === false 当失败）', pageSrc.includes('payload.baseUpdatedAt = rec.updated_at') && pageSrc.includes('classifySaveResult(res)') && pageSrc.includes('if (out.conflict)') && !pageSrc.includes('res.persisted === false'));
check('乐观锁冲突：提示 + 重读，不拿旧值硬覆盖', pageSrc.includes('这条待办刚被别处改过，已重新载入最新内容') && pageSrc.includes('return null'));
check('拖动/菜单改状态只改 status，其余字段由 toData 当前值回写（changeStatus 用 { ...cur, status: next }）', pageSrc.includes('const saved = await persist(rec, { ...cur, status: next });'));
check('保存成功/删除/快速添加都走全仓 toast（TipBar），并刷新列表与侧栏角标',
  pageSrc.includes("savedToast('已保存', saved)") && pageSrc.includes("savedToast('已创建待办', saved)") && pageSrc.includes("savedToast('已添加到待办', saved)") && pageSrc.includes("toast('已移到回收站，可在「回收站」恢复', 'success')") && pageSrc.includes('await reloadAll();'));
check('写盘失败（persistState.ok === false）只提醒、不当作保存失败：savedToast 降级为 warning 并带原因', pageSrc.includes('if (saved.diskFailed)') && pageSrc.includes('写盘失败：${saved.message}') && pageSrc.includes('先别关软件'));
check('逾期标红只给未完成卡片（标签里 isOverdue / viewDue.over 控制）', pageSrc.includes('const od = isOverdue(d);') || pageSrc.includes('isOverdue(d)'));
check('项目筛选项从现有待办现算（不单独维护配置）', pageSrc.includes('const projects = useMemo(') && pageSrc.includes('from existing') === false && pageSrc.includes('return Array.from(set).sort'));

/* ========================================================================== *
 * 4. 接线、种子、样式与脚本同步
 * ========================================================================== */
console.log('\n===== 4. 接线 / 种子 / 样式 / 脚本 =====');
const appSrc = read('src/App.tsx');
const routeSrc = read('src/route.ts');
const sidebarSrc = read('src/components/Sidebar.tsx');
const stylesOrder = require('./build-styles.cjs').ORDER;
const todosCss = read('src/styles/14-todos.css');
const aggCss = read('src/styles.css');

check('App.tsx 引入 TodoBoardPage，并在「按路由对象派发」与「switch」两处都接到 todos',
  appSrc.includes("import TodoBoardPage from './pages/TodoBoardPage'") && appSrc.includes("if (route.key === 'todos') return <TodoBoardPage onCounts={refreshCounts} settings={boot && boot.settings} />") && appSrc.includes("case 'todos':") && (appSrc.match(/<TodoBoardPage onCounts=\{refreshCounts\} settings=\{boot && boot\.settings\} \/>/g) || []).length === 2);
check('route.ts 的 Route 联合类型有 { type: \'todos\' }', routeSrc.includes("type: 'todos'"));
check('侧栏把 todos 提到「资产」组第一项（orderedAssets），点击走 onNavigate({ type: \'todos\' })', sidebarSrc.includes("const todoItem = assetItems.find((c: any) => c.key === 'todos');") && sidebarSrc.includes("const orderedAssets = todoItem ? [todoItem, ...assetItems.filter((c: any) => c.key !== 'todos')] : assetItems;") && sidebarSrc.includes("onNavigate({ type: 'todos' })"));
check('侧栏高亮：todos 路由或按 collection=todos 跳进来都选中「需求待办」', sidebarSrc.includes("if (item.key === 'todos') return route.type === 'todos' || (route.type === 'collection' && route.key === 'todos');"));

const mockSrc = read('src/mockApi.ts');
const seedBlock = mockSrc.slice(mockSrc.indexOf('todos: ['), mockSrc.indexOf('/** 预览模式的压测报告'));
check('预览种子 9 条：待办 4 / 进行中 3 / 等待中 1 / 已完成 1',
  (seedBlock.match(/collection: 'todos'/g) || []).length === 9 &&
  (seedBlock.match(/status: '待办'/g) || []).length === 4 && (seedBlock.match(/status: '进行中'/g) || []).length === 3 &&
  (seedBlock.match(/status: '等待中'/g) || []).length === 1 && (seedBlock.match(/status: '已完成'/g) || []).length === 1,
  { total: (seedBlock.match(/collection: 'todos'/g) || []).length });
check('预览种子覆盖三种截止态：逾期(-1) / 今天(0) / 未来(2/5/6/8/14)', ['dayFromNow(-1)', 'dayFromNow(0)', 'dayFromNow(2)', 'dayFromNow(5)', 'dayFromNow(14)'].every((s) => seedBlock.includes(s)));
check('预览种子三档都有（需求 / 测试任务 / 其他工作）', seedBlock.includes("kind: '需求'") && seedBlock.includes("kind: '测试任务'") && seedBlock.includes("kind: '其他工作'"));

check('样式片段 14-todos.css 登记在 build-styles.ORDER 末尾（聚合 styles.css 最后一段）', stylesOrder[stylesOrder.length - 1] === '14-todos.css' && ['13-datahealth.css', '14-todos.css'].every((x) => stylesOrder.includes(x)), stylesOrder);
check('聚合 styles.css 已包含待办看板样式（.todo-board / .todo-col / .todo-card / .todo-view / .todo-form）', ['.todo-board', '.todo-col', '.todo-card', '.todo-view', '.todo-form'].every((c) => aggCss.includes(c)));
checkFn('14-todos.css：页面用到的 todo- 类名样式里都有定义，颜色声明全走主题令牌（无 hex / rgb / rgba）', () => {
  assert.ok(todosCss.length > 2000, '14-todos.css 太短：' + todosCss.length);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(todosCss) && !/rgba?\(/.test(todosCss), '出现硬编码颜色');
  const used = new Set((pageSrc.match(/\btodo-[a-z0-9-]+/g) || []));
  assert.ok(used.size >= 25, '页面里 todo- 类名太少：' + used.size);
  const missing = [...used].filter((c) => !todosCss.includes('.' + c));
  assert.deepStrictEqual(missing, [], '样式里找不到：' + missing.join(','));
});
check('14-todos.css 给卡片上的可点元素定义了 :focus-visible 键盘焦点样式', todosCss.includes(':focus-visible'));
check('看板窄屏策略：四列网格固定最小宽度 892px，由 .todo-board-wrap 横向滚动兜底（不挤扁四列）', todosCss.includes('min-width: 892px') && /\.todo-board-wrap\s*\{[^}]*overflow:\s*auto/.test(todosCss));

check('verify-asar.cjs 集合数同步为 9 且断言 todos 存在', read('scripts/verify-asar.cjs').includes('汇总 9 个集合') || read('scripts/verify-asar.cjs').includes('COLLECTIONS.length !== 9') || /length\s*!==\s*9/.test(read('scripts/verify-asar.cjs')), '见 verify-asar.cjs 集合校验');
check('verify-asar.cjs 有「缺少 todos 集合」断言', read('scripts/verify-asar.cjs').includes("缺少 todos 集合"));
check('test-gui-smoke.cjs 的 expectedRoutes 含「需求待办」', read('scripts/test-gui-smoke.cjs').includes('需求待办'));
check('test-quick-palette.cjs 已把 14-todos.css 当新收尾片段', read('scripts/test-quick-palette.cjs').includes('14-todos.css'));

/* ========================================================================== *
 * 「已完成」列折叠（v1.24.0）
 * ========================================================================== */
console.log('\n===== 已完成列折叠：最近 8 条 + 搜索/筛选全展开 =====');
check('折叠条数上限 DONE_FOLD_N = 8', logic.DONE_FOLD_N === 8, logic.DONE_FOLD_N);
{
  const many = Array.from({ length: 23 }, (_, i) => ({ id: 't' + i }));
  const c = logic.visibleDone(many, false, false);
  check('23 条、未展开、无筛选 → 只显示前 8 条，隐藏 15 条', c.shown.length === 8 && c.hidden === 15 && c.shown[0].id === 't0' && c.shown[7].id === 't7', { shown: c.shown.length, hidden: c.hidden });
  const e = logic.visibleDone(many, true, false);
  check('点过展开 → 23 条全显示，隐藏 0', e.shown.length === 23 && e.hidden === 0, { shown: e.shown.length, hidden: e.hidden });
  const f = logic.visibleDone(many, false, true);
  check('搜索/筛选生效 → 不折叠，命中全部显示（即使没点过展开）', f.shown.length === 23 && f.hidden === 0, { shown: f.shown.length, hidden: f.hidden });
  const c8 = logic.visibleDone(many.slice(0, 8), false, false);
  check('刚好 8 条 → 全显示，不出现展开按钮', c8.shown.length === 8 && c8.hidden === 0, { shown: c8.shown.length, hidden: c8.hidden });
  const c5 = logic.visibleDone(many.slice(0, 5), false, false);
  check('5 条 → 全显示，隐藏 0', c5.shown.length === 5 && c5.hidden === 0);
  const c1 = logic.visibleDone(many.slice(0, 1), false, false);
  check('1 条 → 全显示，隐藏 0', c1.shown.length === 1 && c1.hidden === 0);
}
{
  const input = [
    { id: 'a', updated_at: '2026-12-30T09:00:00.000Z' },
    { id: 'b', updated_at: '2026-12-31T10:00:00.000Z' },
    { id: 'c', updated_at: '2026-12-29T18:00:00.000Z' },
    { id: 'd', updated_at: '' }
  ];
  const before = input.map((x) => x.id).join(',');
  const sorted = logic.sortDoneRecent(input);
  check('已完成列按最近更新倒序（新完成的排最前，空时间垫底）', sorted.map((x) => x.id).join(',') === 'b,a,c,d', sorted.map((x) => x.id).join(','));
  check('排序不改原数组（返回副本）', input.map((x) => x.id).join(',') === before);
}
check('折叠只作用于「已完成」列：待办 / 进行中 / 等待中不折叠', /st === '已完成' \? visibleDone\(list, doneExpanded, hasFilter\) : null/.test(pageSrc) && /\(fold \? fold\.shown : list\)\.map\(renderCard\)/.test(pageSrc));
check('展开按钮只在「已完成」+ 无搜索/筛选 + 超过 8 条时出现', pageSrc.includes("st === '已完成' && !hasFilter && list.length > DONE_FOLD_N"));
check('展开按钮带 aria-expanded，文案写清剩余条数 / 收起', pageSrc.includes('aria-expanded={doneExpanded}') && pageSrc.includes("'展开其余 ' + (list.length - DONE_FOLD_N) + ' 条'") && pageSrc.includes("'收起，只看最近 ' + DONE_FOLD_N + ' 条'"));
check('展开状态只存组件 state（不写库、不动数据结构）', pageSrc.includes('const [doneExpanded, setDoneExpanded] = useState(false)') && !/data\.\w*expanded|dueAt[\s\S]{0,40}doneExpanded/i.test(pageSrc));
check('byStatus 对「已完成」列调用 sortDoneRecent', pageSrc.includes('map.已完成 = sortDoneRecent(map.已完成)'));
check('hasFilter 覆盖搜索框 / 类型 / 优先级 / 项目 / 只看逾期五项', /const hasFilter = !!\(q\.trim\(\) \|\| kind \|\| priority \|\| project \|\| overdueOnly\)/.test(pageSrc));
check('看板锁定一屏高：.todo-board 设 height:100% + grid-template-rows:minmax(0,1fr)，列体 overflow-y:auto 真正生效', /\.todo-board\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)[^}]*height:\s*100%[^}]*min-height:\s*0/s.test(todosCss) && /\.todo-col-body\s*\{[^}]*overflow-y:\s*auto/s.test(todosCss));
check('展开/收起按钮有 hover 与 :focus-visible 样式', /\.todo-col-more-btn:hover\s*\{/.test(todosCss) && /\.todo-col-more-btn:focus-visible\s*\{/.test(todosCss));

/* ========================================================================== *
 * 汇总
 * ========================================================================== */
const failed = results.filter((r) => !r.ok);
console.log('===== 需求待办看板 回归套件 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
