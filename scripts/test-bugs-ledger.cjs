'use strict';
/**
 * v1.16.0 批 C：缺陷台账（bugs 集合）回归套件。
 *
 * 覆盖四层，全部是「纯函数 + 源码断言 + 临时目录」，不碰任何本机真实资产：
 *   1. shared/collections.js —— bugs 集合的字段契约（key / 类型 / 选项顺序 / 默认值 / linkTo / listFields）；
 *   2. StepsTableEditor.tsx 的纯逻辑区 —— 默认 2 行、回车（非末行只跳 / 末行加行）、删行、粘多行、保存去空行；
 *   3. shared/bugExport.js —— Markdown / 通用 CSV / Jira CSV 的表头、映射、转义、范围、关联名、忽略空步骤；
 *   4. electron/ipc/ipc-bug-export.js + preload / mockApi / 界面接线 —— 真写临时文件验证 BOM 与取消分支。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
const check = (name, ok, detail) => {
  if (ok) {
    passed += 1;
    console.log('PASS  ' + name);
  } else {
    failed += 1;
    console.log('FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 220) : ''));
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const j = (v) => JSON.stringify(v);

/* ========================================================================== *
 * 1. 集合契约（shared/collections.js）
 * ========================================================================== */
console.log('===== 1. bugs 集合契约 =====');
const collections = require(path.join(ROOT, 'shared', 'collections.js'));
const bugs = (collections.COLLECTIONS || []).find((c) => c.key === 'bugs');
const field = (key) => (bugs && bugs.fields ? bugs.fields.find((f) => f.key === key) : null);
const valuesOf = (key) => ((field(key) || {}).options || []).map((o) => (o && typeof o === 'object' ? o.value : o));

check('COLLECTIONS 里有 bugs 集合（挂在「资产」组）', !!bugs && bugs.group === '资产', bugs && bugs.group);
check('bugs.name = 缺陷记录 / icon = BugOutlined / desc 是简短一句（≤20 字）',
  !!bugs && bugs.name === '缺陷记录' && bugs.icon === 'BugOutlined' && !!bugs.desc && String(bugs.desc).length <= 20 && !/…\s*$/.test(bugs.desc),
  bugs && { name: bugs.name, icon: bugs.icon, desc: bugs.desc, len: bugs.desc && String(bugs.desc).length });
check('titleField = name，且 name 字段是必填 text', bugs && bugs.titleField === 'name' && field('name') && field('name').type === 'text' && field('name').required === true, field('name'));

const expectedKeys = ['name', 'severity', 'status', 'siteId', 'apiRef', 'runRef', 'caseRef', 'foundAt', 'fixedIn', 'steps', 'note'];
check('字段齐全且顺序照契约：' + expectedKeys.join(' / '), !!bugs && same(bugs.fields.map((f) => f.key), expectedKeys), bugs && bugs.fields.map((f) => f.key));

check('severity：select，5 档严格按 致命/严重/一般/轻微/建议 排序，默认「一般」',
  field('severity') && field('severity').type === 'select' && same(valuesOf('severity'), ['致命', '严重', '一般', '轻微', '建议']) && field('severity').default === '一般',
  field('severity'));
check('status：select，5 档严格按 待处理/处理中/已修待验/已关闭/不修 排序，默认「待处理」',
  field('status') && field('status').type === 'select' && same(valuesOf('status'), ['待处理', '处理中', '已修待验', '已关闭', '不修']) && field('status').default === '待处理',
  field('status'));
check('severity / status 的每个选项都有 value 和 label（下拉可读、落库是中文标签）',
  ['severity', 'status'].every((k) => (field(k).options || []).every((o) => o && typeof o === 'object' && String(o.value) === String(o.label) && !!o.value)));

check('siteId → link to sites', field('siteId') && field('siteId').type === 'link' && field('siteId').linkTo === 'sites');
check('apiRef → link to apis', field('apiRef') && field('apiRef').type === 'link' && field('apiRef').linkTo === 'apis');
check('runRef → link to runs', field('runRef') && field('runRef').type === 'link' && field('runRef').linkTo === 'runs');
check('caseRef 是可空 text', field('caseRef') && field('caseRef').type === 'text' && !field('caseRef').required);
check('foundAt 是 date，且标了 defaultToday（新建默认今天）', field('foundAt') && field('foundAt').type === 'date' && field('foundAt').defaultToday === true, field('foundAt'));
check('fixedIn 是 text', field('fixedIn') && field('fixedIn').type === 'text');
check('steps：新字段类型 steps，label 就叫「复现步骤与预期」（无括注、无 hint / placeholder 说明）',
  field('steps') && field('steps').type === 'steps' && field('steps').label === '复现步骤与预期' && field('steps').hint === undefined && field('steps').placeholder === undefined,
  field('steps'));
check('note 是 textarea', field('note') && field('note').type === 'textarea');

check('listFields = 严重级 / 状态 / 发现环境 / 关联接口 / 发现日期（都是真字段）',
  !!bugs && same(bugs.listFields, ['severity', 'status', 'siteId', 'apiRef', 'foundAt']) && bugs.listFields.every((k) => !!field(k)),
  bugs && bugs.listFields);
check('capabilities：收藏开启 + 页头菜单含导入/导出/刷新（全量 JSON 备份仍走「导出」）',
  !!bugs && !!bugs.capabilities && bugs.capabilities.favorite === true && ['importData', 'importTemplate', 'exportData', 'refresh'].every((a) => bugs.capabilities.headerActions.includes(a)),
  bugs && bugs.capabilities);
check('bugs 没有负责人 / 指派人 / 流转一类字段（单人使用）',
  !!bugs && !bugs.fields.some((f) => /assign|owner|assignee|负责人|指派|流转|处理人/i.test(String(f.key) + ' ' + String(f.label))),
  bugs && bugs.fields.map((f) => f.key));
check('link 目标集合都存在（sites / apis / runs）',
  ['sites', 'apis', 'runs'].every((k) => collections.COLLECTIONS.some((c) => c.key === k)));

/* ========================================================================== *
 * 2. 步骤表纯逻辑（从 StepsTableEditor.tsx 的纯逻辑区转译出来跑）
 * ========================================================================== */
console.log('\n===== 2. 步骤表纯逻辑 =====');
const editorSrc = read('src/components/StepsTableEditor.tsx');
const helperStart = editorSrc.indexOf('export type StepRow');
const compMark = editorSrc.indexOf(' * 组件区');
const helperEnd = editorSrc.lastIndexOf('/*', compMark);
const pureTs = editorSrc.slice(helperStart, helperEnd);
const helperNames = ['STEPS_MIN_ROWS', 'stepsToRows', 'normalizeSteps', 'addStepRow', 'removeStepRow', 'updateStepCell', 'enterStepRow', 'splitPastedSteps', 'pasteSteps'];
const helperOut = esbuild.transformSync(pureTs + '\nmodule.exports = { ' + helperNames.join(', ') + ' };', { loader: 'tsx', format: 'cjs' });
const helperMod = { exports: {} };
new Function('module', 'exports', 'require', helperOut.code)(helperMod, helperMod.exports, require);
const S = helperMod.exports;

const blank = { step: '', expect: '' };
check('纯逻辑区转译成功，9 个导出都在', helperNames.every((n) => S[n] !== undefined), Object.keys(S));
check('STEPS_MIN_ROWS = 2', S.STEPS_MIN_ROWS === 2);
for (const empty of [undefined, null, '', '   ', [], '[]', {}]) {
  check('空值 ' + j(empty) + ' → 默认 2 行空行', same(S.stepsToRows(empty), [blank, blank]), S.stepsToRows(empty));
}
{
  const rows = [blank, blank];
  const r1 = S.enterStepRow(rows, 0);
  check('回车（第 1 行、共 2 行）：不新增行，只跳到下一行', r1.rows === rows && r1.rows.length === 2 && r1.focusIndex === 1, r1.focusIndex);
  const r2 = S.enterStepRow(rows, 1);
  check('回车（最后一行）：自动新增一行并跳过去（焦点 = 新行下标 2）', r2.rows.length === 3 && r2.focusIndex === 2 && same(r2.rows[2], blank) && rows.length === 2, r2);
  const filled = [{ step: '一', expect: '' }, { step: '二', expect: '' }, { step: '三', expect: '' }];
  const r3 = S.enterStepRow(filled, 0);
  check('回车（中间行，共 3 行）：只跳到下一行，原数组不动', r3.rows === filled && r3.focusIndex === 1 && r3.rows.length === 3);
  const r4 = S.enterStepRow(filled, 2);
  check('回车（3 行时在最后一行）：变 4 行，focusIndex = 3', r4.rows.length === 4 && r4.focusIndex === 3 && same(r4.rows[3], blank));
  check('回车：越界下标不动也不崩', S.enterStepRow(rows, 9).focusIndex === -1 && S.enterStepRow([], 0).rows.length === 0);
}
{
  const rows = [{ step: 'A', expect: 'a' }, { step: 'B', expect: '' }, { step: 'C', expect: 'c' }];
  const del = S.removeStepRow(rows, 1);
  check('删行（×）：删中间行，行号自然重排为 1、2', same(del, [{ step: 'A', expect: 'a' }, { step: 'C', expect: 'c' }]) && same(rows.map((r) => r.step), ['A', 'B', 'C']));
  const only = S.removeStepRow([{ step: 'only', expect: '' }], 0);
  check('删到只剩 0 行时留 1 行空行（表格不会消失）', same(only, [blank]), only);
  const added = S.addStepRow(del);
  check('「＋ 加一步」：末尾追加一行空行', added.length === 3 && same(added[2], blank) && same(added[0], del[0]));
  const upd = S.updateStepCell(del, 0, 'expect', '新预期');
  check('改格子只动目标行目标列（不可变更新）', upd[0].expect === '新预期' && upd[0].step === 'A' && del[0].expect === 'a' && upd[1] === del[1]);
}
{
  const rows = [{ step: '老步骤', expect: '老预期' }, blank];
  const lines = '第一行\r\n第二行\n\n  第三行  \n';
  check('splitPastedSteps：统一换行、逐行 trim、丢空行', same(S.splitPastedSteps(lines), ['第一行', '第二行', '第三行']), S.splitPastedSteps(lines));
  const one = S.pasteSteps(rows, 0, '只有一行');
  check('单行粘贴不接管（applied:false，交给浏览器默认插入）', one.applied === false && one.rows === rows);
  const multi = S.pasteSteps(rows, 0, lines);
  check('多行粘贴到第 1 行：第一行替换当前格（保留原预期），其余按行拆成多步插在后面',
    multi.applied === true && same(multi.rows, [
      { step: '第一行', expect: '老预期' },
      { step: '第二行', expect: '' },
      { step: '第三行', expect: '' },
      blank
    ]) && multi.focusIndex === 2,
    multi);
  check('只有空行的粘贴不接管', S.pasteSteps(rows, 0, '\n\r\n').applied === false);
}
{
  const raw = [
    { step: '  打开登录页  ', expect: '  页面正常  ' },
    blank,
    { step: '   ', expect: '只有预期' },
    { step: '  只有步骤 ', expect: '   ' }
  ];
  const norm = S.normalizeSteps(raw);
  check('保存归一：trim + 丢掉「步骤和预期都为空」的行，只留 step / expect 两个键',
    same(norm, [
      { step: '打开登录页', expect: '页面正常' },
      { step: '', expect: '只有预期' },
      { step: '只有步骤', expect: '' }
    ]) && norm.every((r) => same(Object.keys(r).sort(), ['expect', 'step'])),
    norm);
  check('保存归一：全空 → []（不存一堆空行）', same(S.normalizeSteps([blank, blank]), []) && same(S.normalizeSteps(''), []) && same(S.normalizeSteps(undefined), []));
  check('stepsToRows 读回已存数组：保留原文，不足 2 行时补空行给下一步（不删内容）', same(S.stepsToRows([{ step: 'a', expect: '' }]), [{ step: 'a', expect: '' }, blank]) && same(S.stepsToRows([{ step: 'a', expect: 'b' }, { step: 'c', expect: '' }]), [{ step: 'a', expect: 'b' }, { step: 'c', expect: '' }]));
  check('stepsToRows 能读 JSON 字符串形态的老值（同样不足 2 行补空行）', same(S.stepsToRows('[{"step":"甲","expect":"乙"}]'), [{ step: '甲', expect: '乙' }, blank]));
}

/* ========================================================================== *
 * 3. 导出（shared/bugExport.js）
 * ========================================================================== */
console.log('\n===== 3. 导出：Markdown / 通用 CSV / Jira CSV =====');
const X = require(path.join(ROOT, 'shared', 'bugExport.js'));
const NOW = new Date(2026, 11, 26, 15, 42, 0); // 本地时间 2026-12-26 15:42
const linkMap = { s1: '预发站点', s2: '测试站点', a1: '订单详情', a2: '批量退款', r1: '回归-12-26 15:30' };
const b1 = {
  id: 'b1', tags: ['接口契约'], created_at: new Date(2026, 11, 26, 9, 0).getTime(),
  data: {
    name: '订单详情接口 amount 从数字变字符串', severity: '致命', status: '待处理', siteId: 's1', apiRef: 'a1', runRef: 'r1',
    caseRef: 'TC-ORDER-012', foundAt: '2026-12-26', fixedIn: '',
    steps: [
      { step: '预发调「订单详情」接口，orderNo=SO202612260001', expect: '返回 200，code=0' },
      { step: '看 data.amount 的值', expect: '应该是数字 99.9，不是字符串 "99.90"' },
      { step: '   ', expect: '   ' }
    ],
    note: '已和开发确认'
  }
};
const b2 = { id: 'b2', tags: [], data: { name: '批量退款偶发 500（并发 20 时）', severity: '严重', status: '处理中', siteId: 's2', apiRef: 'a2', foundAt: '2026-12-25', steps: [] } };
const b3 = {
  id: 'b3', tags: [], data: {
    name: '导出 Excel 中文列名乱码', severity: '一般', status: '已修待验', siteId: 's1', apiRef: 'a1', caseRef: 'TC-EXPORT-001',
    foundAt: '2026-12-24', fixedIn: 'v1.16.1',
    steps: [{ step: '打开导出', expect: '文件名正常' }, { step: '用 Excel 打开', expect: '中文不乱码' }], note: '重试一次'
  }
};
const b4 = { id: 'b4', tags: [], data: { name: '已关闭的老问题', severity: '轻微', status: '已关闭', foundAt: '2026-12-20' } };
const b5 = { id: 'b5', tags: [], data: { name: '产品确认不修的问题', severity: '建议', status: '不修', foundAt: '2026-12-18' } };
const b6 = { id: 'b6', tags: [], data: { name: '只填了标题的缺陷' } };
const ALL = [b1, b2, b3, b4, b5, b6];
const NOW_STR = '2026-12-26 15:42';

/* ---------- 3.1 范围 ---------- */
check('未关闭 = 排除「已关闭」「不修」（默认只导 4 条：b1 b2 b3 b6）',
  same(X.selectBugs(ALL, 'open').map((b) => b.id), ['b1', 'b2', 'b3', 'b6']) && same(X.selectBugs(ALL).map((b) => b.id), ['b1', 'b2', 'b3', 'b6']),
  X.selectBugs(ALL, 'open').map((b) => b.id));
check('scope=all 全部 6 条；isClosedBug 只认 已关闭 / 不修', X.selectBugs(ALL, 'all').length === 6 && X.isClosedBug(b4) && X.isClosedBug(b5) && !X.isClosedBug(b1) && !X.isClosedBug(b6));

/* ---------- 3.2 Markdown ---------- */
{
  const md = X.buildBugMarkdown(ALL, { now: NOW, linkMap });
  const lines = md.split('\n');
  check('MD 开头：# 缺陷清单（未关闭 4 条）', lines[0] === '# 缺陷清单（未关闭 4 条）', lines[0]);
  check('MD 概况行：> 导出时间：… · 共 4 条 · 状态：待处理 2 / 处理中 1 / 已修待验 1',
    lines[1] === '> 导出时间：' + NOW_STR + ' · 共 4 条 · 状态：待处理 2 / 处理中 1 / 已修待验 1', lines[1]);
  check('MD 表头：| # | 标题 | 严重级 | 状态 | 环境 | 关联接口 | 发现日期 |', md.includes('\n| # | 标题 | 严重级 | 状态 | 环境 | 关联接口 | 发现日期 |\n|---|---|---|---|---|---|---|\n'));
  check('MD 第 1 行：关联显示可读名字（预发站点 / 订单详情），日期 MM-DD（12-26）',
    md.includes('| 1 | 订单详情接口 amount 从数字变字符串 | 致命 | 待处理 | 预发站点 | 订单详情 | 12-26 |'));
  check('MD 表格不出现关联 id（用 linkMap 解析后的名字）', !md.includes('| s1 |') && !md.includes('| a1 |') && !md.includes('| r1 |'));
  check('MD 第 2 行：处理中 / 测试站点 / 批量退款 / 12-25',
    md.includes('| 2 | 批量退款偶发 500（并发 20 时） | 严重 | 处理中 | 测试站点 | 批量退款 | 12-25 |'));
  check('MD 缺省值：只填标题的记录 → 一般 / 待处理 / — / — / —',
    md.includes('| 4 | 只填了标题的缺陷 | 一般 | 待处理 | — | — | — |'));
  check('MD 默认范围不含已关闭 / 不修', !md.includes('已关闭的老问题') && !md.includes('产品确认不修的问题'));
  check('MD 默认附「详情」附录', md.includes('\n## 详情\n') && md.includes('### 1. 订单详情接口 amount 从数字变字符串'));
  check('MD 附录：严重级/状态/发现日期 一行', md.includes('- 严重级：致命　状态：待处理　发现日期：2026-12-26'));
  check('MD 附录：环境 / 关联接口 / 关联执行（可读名字）一行', md.includes('- 环境：预发站点　关联接口：订单详情　关联执行：回归-12-26 15:30'));
  check('MD 附录：步骤带预期（编号 + 预期行）',
    md.includes('- 复现步骤：\n  1. 预发调「订单详情」接口，orderNo=SO202612260001\n     预期：返回 200，code=0\n  2. 看 data.amount 的值\n     预期：应该是数字 99.9，不是字符串 "99.90"\n'));
  check('MD 附录：空步骤行被忽略（不出现「未填步骤」占位）', !md.includes('未填步骤'));
  const b2Sec = md.slice(md.indexOf('### 2. 批量退款偶发 500'), md.indexOf('### 3. 导出 Excel'));
  check('MD 附录：没有步骤的缺陷不写「复现步骤」段', b2Sec.length > 0 && !b2Sec.includes('复现步骤'));
  check('MD 附录：b6 的空关联写 —，不写 id', md.includes('### 4. 只填了标题的缺陷') && md.includes('- 严重级：一般　状态：待处理　发现日期：—') && md.endsWith('- 环境：—　关联接口：—　关联执行：—'), md.slice(-90));

  const mdAll = X.buildBugMarkdown(ALL, { now: NOW, linkMap, scope: 'all' });
  check('MD scope=all → # 缺陷清单（全部 6 条），状态行含 已关闭 1 / 不修 1，含两条已关闭记录',
    mdAll.startsWith('# 缺陷清单（全部 6 条）\n') &&
    mdAll.includes('> 导出时间：' + NOW_STR + ' · 共 6 条 · 状态：待处理 2 / 处理中 1 / 已修待验 1 / 已关闭 1 / 不修 1\n') &&
    mdAll.includes('已关闭的老问题') && mdAll.includes('产品确认不修的问题'));
  const mdNoDetails = X.buildBugMarkdown(ALL, { now: NOW, linkMap, details: false });
  check('MD details:false → 不附详情附录（表格仍在）', !mdNoDetails.includes('## 详情') && !mdNoDetails.includes('- 复现步骤：') && mdNoDetails.includes('| # | 标题 |'));
  const mdEmpty = X.buildBugMarkdown([], { now: NOW });
  check('MD 空列表：0 条、不写空的状态段', mdEmpty.startsWith('# 缺陷清单（未关闭 0 条）\n> 导出时间：' + NOW_STR + ' · 共 0 条\n\n| # | 标题 |') && !mdEmpty.includes('状态：'));

  const tricky = { id: 't', data: { name: 'A|B 竖线\n换行', severity: '一般', status: '待处理', steps: [{ step: '含|竖线', expect: '预期\n两行' }] } };
  const mdTricky = X.buildBugMarkdown([tricky], { now: NOW });
  check('MD 表格单元格转义：标题里的 | 变 \\|、换行压成空格', mdTricky.includes('| 1 | A\\|B 竖线 换行 | 一般 | 待处理 | — | — | — |'), mdTricky.split('\n').slice(4, 6));
  check('MD 附录文本把换行压成空格（步骤 / 预期）', mdTricky.includes('  1. 含|竖线\n     预期：预期 两行'));
  const fallback = X.buildBugMarkdown([{ id: 'x', data: { name: '未知关联', apiRef: 'a-gone' } }], { now: NOW, linkMap, details: false });
  check('MD linkMap 找不到的关联退回 id 本身（不静默丢）', fallback.includes('| 1 | 未知关联 | 一般 | 待处理 | — | a-gone | — |'), fallback.split('\n')[4]);
}

/* ---------- CSV 解析器（RFC 4180 往返验证转义） ---------- */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') {
      inQ = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell); cell = ''; rows.push(row); row = []; i++;
    } else if (ch === '\n') {
      row.push(cell); cell = ''; rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/* ---------- 3.3 通用 CSV ---------- */
{
  const csv = X.buildBugCsv(ALL, { platform: 'generic', now: NOW, linkMap });
  const grid = parseCsv(csv);
  const expectedHeader = ['标题', '严重级', '状态', '发现环境', '关联接口', '关联用例', '发现日期', '修复版本', '复现步骤', '预期结果', '备注'];
  check('通用 CSV 列头（中文 11 列）严格一致', csv.split('\r\n')[0] === expectedHeader.join(',') && same(grid[0], expectedHeader), csv.split('\r\n')[0]);
  check('通用 CSV 行分隔 \\r\\n，默认未关闭 → 1 表头 + 4 行', csv.includes('\r\n') && grid.length === 5, grid.length);
  const rowOf = (name) => grid.find((r) => r[0] === name) || [];
  check('通用 CSV b3 整行：中文列值、用例/修复版本/备注都对，步骤+预期各自合成一个单元格（多步换行）',
    same(rowOf('导出 Excel 中文列名乱码'), ['导出 Excel 中文列名乱码', '一般', '已修待验', '预发站点', '订单详情', 'TC-EXPORT-001', '2026-12-24', 'v1.16.1', '1. 打开导出\n2. 用 Excel 打开', '1. 文件名正常\n2. 中文不乱码', '重试一次']),
    rowOf('导出 Excel 中文列名乱码'));
  check('通用 CSV b1：空步骤行被忽略（只有 1. / 2.），含 " 的预期正确往返',
    rowOf(b1.data.name)[8] === '1. 预发调「订单详情」接口，orderNo=SO202612260001\n2. 看 data.amount 的值' &&
    rowOf(b1.data.name)[9] === '1. 返回 200，code=0\n2. 应该是数字 99.9，不是字符串 "99.90"' &&
    !rowOf(b1.data.name)[8].includes('3.'));
  check('通用 CSV 无步骤 / 缺省值：空字段落成空串，默认 一般 / 待处理',
    same(rowOf('只填了标题的缺陷'), ['只填了标题的缺陷', '一般', '待处理', '', '', '', '', '', '', '', '']), rowOf('只填了标题的缺陷'));
  check('通用 CSV 含换行的单元格被双引号包住', csv.includes('"1. 打开导出\n2. 用 Excel 打开"'));
  const csvAll = X.buildBugCsv(ALL, { platform: 'generic', scope: 'all', now: NOW, linkMap });
  check('通用 CSV scope=all → 6 条（含已关闭 / 不修）', parseCsv(csvAll).length === 7 && csvAll.includes('已关闭的老问题') && csvAll.includes('产品确认不修的问题'));
  const csvDefault = X.buildBugCsv(ALL, { now: NOW, linkMap });
  check('通用 CSV 缺省 platform 也是通用格式（且默认只导未关闭）', csvDefault.split('\r\n')[0] === expectedHeader.join(',') && !csvDefault.includes('已关闭的老问题'));

  const esc = [
    [X.csvEscape('plain'), 'plain'],
    [X.csvEscape('a,b'), '"a,b"'],
    [X.csvEscape('say "hi"'), '"say ""hi"""'],
    [X.csvEscape('line1\nline2'), '"line1\nline2"'],
    [X.csvEscape('line1\r\nline2'), '"line1\r\nline2"'],
    [X.csvEscape(null), ''],
    [X.csvEscape(0), '0']
  ];
  check('csvEscape：逗号 / 引号 / 换行才加引号，内部 " → ""；普通文本不无谓加引号', esc.every(([a, b]) => a === b), esc.filter(([a, b]) => a !== b));

  const nasty = {
    id: 'n1', data: {
      name: '登录, "验证码" 复用', severity: '一般', status: '待处理', siteId: 's1',
      steps: [{ step: 'a,b', expect: 'c"d' }, { step: '第二行', expect: 'x,y\n第二行预期' }],
      note: '第一行, 带逗号\n第二行 "引号"'
    }
  };
  const raw = X.buildBugCsv([nasty], { platform: 'generic', now: NOW, linkMap });
  const round = parseCsv(raw)[1] || [];
  check('通用 CSV 转义往返：含逗号 + 引号 + 换行的标题 / 步骤 / 预期 / 备注解析回来一字不差',
    round[0] === nasty.data.name && round[8] === '1. a,b\n2. 第二行' && round[9] === '1. c"d\n2. x,y\n第二行预期' && round[10] === nasty.data.note,
    round);
  check('通用 CSV 原始文本里引号翻倍、含逗号/换行的格子加引号', raw.includes('"登录, ""验证码"" 复用"') && raw.includes('"1. a,b\n2. 第二行"') && raw.includes('"1. c""d\n2. x,y\n第二行预期"'), raw);
}

/* ---------- 3.4 Jira CSV ---------- */
{
  const jira = X.buildBugCsv(ALL, { platform: 'jira', now: NOW, linkMap });
  const firstLine = jira.split('\r\n')[0];
  // CSV 的列分隔符是逗号本身（RFC 4180 不在逗号后加空格）；6 个列名逐字是 Summary / Issue Type / Priority / Description / Labels / Created
  check('Jira CSV 列头严格：Summary,Issue Type,Priority,Description,Labels,Created（6 列名与顺序一字不差）', firstLine === 'Summary,Issue Type,Priority,Description,Labels,Created', firstLine);
  const grid = parseCsv(jira);
  check('Jira CSV 默认未关闭 → 1 表头 + 4 行', grid.length === 5 && !jira.includes('已关闭的老问题') && !jira.includes('产品确认不修的问题'), grid.length);
  check('Jira：每一行都是 6 列且 Issue Type = Bug', grid.slice(1).every((r) => r.length === 6 && r[1] === 'Bug'));

  const sevBugs = X.SEVERITY_VALUES.map((sev, i) => ({ id: 's' + i, tags: [], data: { name: '缺陷-' + sev, severity: sev, status: '待处理', foundAt: '2026-12-26' } }));
  const sevRows = parseCsv(X.buildBugCsv(sevBugs, { platform: 'jira', now: NOW })).slice(1);
  check('Jira Priority 映射：致命=Highest · 严重=High · 一般=Medium · 轻微=Low · 建议=Lowest（顺序跟着 5 档）',
    same(sevRows.map((r) => r[2]), ['Highest', 'High', 'Medium', 'Low', 'Lowest']),
    sevRows.map((r) => r[2]));
  check('Jira Priority 缺省严重级 → Medium', parseCsv(X.buildBugCsv([{ id: 'x', data: { name: '缺省' } }], { platform: 'jira', now: NOW }))[1][2] === 'Medium');
  check('Jira Created = 发现日期 YYYY-MM-DD', sevRows.every((r) => r[5] === '2026-12-26'));
  const noDate = { id: 'nd', data: { name: '没填发现日期', severity: '一般', status: '待处理' } };
  check('Jira Created 缺 foundAt → 回退到导出当天（YYYY-MM-DD）', parseCsv(X.buildBugCsv([noDate], { platform: 'jira', now: NOW }))[1][5] === '2026-12-26');
  const createdBug = { id: 'cb', created_at: new Date(2026, 11, 20, 10, 0).getTime(), data: { name: '有创建时间', severity: '一般', status: '待处理' } };
  check('Jira Created 缺 foundAt 但有 created_at → 用创建那天', parseCsv(X.buildBugCsv([createdBug], { platform: 'jira', now: NOW }))[1][5] === '2026-12-20');

  const jiraB1 = parseCsv(X.buildBugCsv([b1], { platform: 'jira', now: NOW, linkMap }));
  check('Jira Description（b1）：原始标题 / 步骤 N / 缩进两格的预期 / 备注，带换行',
    jiraB1[1][3] === [
      '原始标题：订单详情接口 amount 从数字变字符串',
      '步骤 1：预发调「订单详情」接口，orderNo=SO202612260001',
      '  预期：返回 200，code=0',
      '步骤 2：看 data.amount 的值',
      '  预期：应该是数字 99.9，不是字符串 "99.90"',
      '备注：已和开发确认'
    ].join('\n'),
    jiraB1[1][3]);
  check('Jira Summary = 原始标题（含逗号可正常往返）', jiraB1[1][0] === b1.data.name);
  const rawB1 = X.buildBugCsv([b1], { platform: 'jira', now: NOW, linkMap });
  check('Jira CSV 原文：Description 带换行被引号包住，内部引号翻倍', rawB1.includes('"原始标题：订单详情接口 amount 从数字变字符串\n步骤 1：') && rawB1.includes('不是字符串 ""99.90""'));
  const emptySteps = parseCsv(X.buildBugCsv([b2, b6], { platform: 'jira', now: NOW, linkMap }));
  check('Jira Description：没有步骤 → 不写「步骤 / 预期」行', emptySteps[1][3] === '原始标题：批量退款偶发 500（并发 20 时）' && emptySteps[2][3] === '原始标题：只填了标题的缺陷', [emptySteps[1][3], emptySteps[2][3]]);
  const b2note = { id: 'b2n', data: { name: '有备注没步骤', severity: '严重', status: '待处理', note: '已和开发确认' } };
  check('Jira Description：只有备注 → 原始标题 + 备注', parseCsv(X.buildBugCsv([b2note], { platform: 'jira', now: NOW }))[1][3] === '原始标题：有备注没步骤\n备注：已和开发确认');

  const labelBug = { id: 'l1', tags: ['接口契约', '回归 用例', '预发站点', '回归 用例'], data: { name: '标签检查', severity: '一般', status: '待处理', siteId: 's1' } };
  const labels = parseCsv(X.buildBugCsv([labelBug], { platform: 'jira', now: NOW, linkMap }))[1][4];
  check('Jira Labels：环境 + 标签，空格分隔，去重；带空格的标签变 - 连接（无空格 token）', labels === '预发站点 接口契约 回归-用例', labels);
  const labelBug2 = { id: 'l2', tags: ['a;b', 'x,y', '   spaced   tag  '], data: { name: '标签检查2', severity: '一般', status: '待处理', siteId: 's3' } };
  const labels2 = parseCsv(X.buildBugCsv([labelBug2], { platform: 'jira', now: NOW, linkMap: { s3: '预发布 站点' } }))[1][4];
  check('Jira Labels：环境名带空格 / 标签带分号逗号空白 → 都是无空格 token，空格分隔多个', labels2 === '预发布-站点 a-b x-y spaced-tag', labels2);
  check('Jira Labels：每个 token 都不含空白', labels2.split(' ').every((t) => t.length > 0 && !/\s/.test(t)) && !/[;；,，]/.test(labels2));
  const noLabel = parseCsv(X.buildBugCsv([b6], { platform: 'jira', now: NOW, linkMap }))[1][4];
  check('Jira Labels：既没环境也没标签 → 空串', noLabel === '', noLabel);

  const nastyJ = { id: 'nj', tags: ['带,逗号'], data: { name: '退款, "偶发" 500', severity: '严重', status: '待处理', foundAt: '2026-12-25', steps: [{ step: '并发 20', expect: '全部成功' }], note: '含 "引号", 和逗号' } };
  const rawJ = X.buildBugCsv([nastyJ], { platform: 'jira', now: NOW });
  const roundJ = parseCsv(rawJ)[1] || [];
  check('Jira CSV 转义往返：标题含逗号+引号、备注含引号+逗号、Description 多行、Labels 还原',
    roundJ[0] === nastyJ.data.name && roundJ[3] === '原始标题：退款, "偶发" 500\n步骤 1：并发 20\n  预期：全部成功\n备注：含 "引号", 和逗号' && roundJ[4] === '带-逗号',
    roundJ);
  check('Jira CSV 原文：标题引号翻倍并加引号', rawJ.includes('"退款, ""偶发"" 500"'));
  const jiraAll = X.buildBugCsv(ALL, { platform: 'jira', scope: 'all', now: NOW, linkMap });
  check('Jira CSV scope=all → 6 条', parseCsv(jiraAll).length === 7 && jiraAll.includes('已关闭的老问题') && jiraAll.includes('产品确认不修的问题'));
  check('导出口径不含禅道（Jira 列头里没有禅道 / Bug标题 之类的列）', !/禅道/.test(jira) && !jira.includes('Bug标题'));

  const fn = (o) => X.bugExportFileName(Object.assign({ now: NOW }, o));
  check('保存文件名：缺陷清单-未关闭-2026-12-26.md / 通用 .csv / Jira .csv',
    fn({ platform: 'md', scope: 'open' }) === '缺陷清单-未关闭-2026-12-26.md' &&
    fn({ platform: 'generic', scope: 'all' }) === '缺陷清单-全部-通用-2026-12-26.csv' &&
    fn({ platform: 'jira', scope: 'open' }) === '缺陷清单-未关闭-Jira-2026-12-26.csv',
    [fn({ platform: 'md' }), fn({ platform: 'generic', scope: 'all' }), fn({ platform: 'jira' })]);
}
check('cleanSteps：字符串 / JSON / 数组都认，空行（含只有空格的）全丢', same(X.cleanSteps([{ step: ' a ', expect: ' b ' }, { step: '', expect: '   ' }, { step: '', expect: '只有预期' }]), [{ step: 'a', expect: 'b' }, { step: '', expect: '只有预期' }]) && same(X.cleanSteps('[{"step":"甲","expect":"乙"}]'), [{ step: '甲', expect: '乙' }]) && same(X.cleanSteps(''), []));

/* ========================================================================== *
 * 4. IPC 落盘（electron/ipc/ipc-bug-export.js）—— 真写临时目录
 * ========================================================================== */
console.log('\n===== 4. IPC：bugs:exportFile =====');
(async () => {
  const ipc = require(path.join(ROOT, 'electron', 'ipc', 'ipc-bug-export.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-export-'));
  try {
    check('safeBaseName：只取文件名段（路径被剥掉）、非法字符换 _、空名兜底', ipc.safeBaseName('..\\..\\evil.md') === 'evil.md' && ipc.safeBaseName('a/b/c.csv') === 'c.csv' && ipc.safeBaseName('a:b?.csv') === 'a_b_.csv' && ipc.safeBaseName('') === '缺陷清单.md' && ipc.safeBaseName('  ' ) === '缺陷清单.md', [ipc.safeBaseName('..\\..\\evil.md'), ipc.safeBaseName('a:b?.csv')]);

    const handlers = {};
    let lastDialog = null;
    let dialogReply = null;
    const deps = {
      handle: (channel, fn) => { handlers[channel] = fn; },
      dialog: { showSaveDialog: async (win, opts) => { lastDialog = opts; return dialogReply; } },
      fs, path,
      app: { getPath: (name) => (name === 'desktop' ? tmp : '') },
      getWindow: () => null
    };
    ipc.register(deps);
    check('register 注册了通道 bugs:exportFile（走 deps.handle）', typeof handlers['bugs:exportFile'] === 'function' && Object.keys(handlers).length === 1, Object.keys(handlers));

    /* ① CSV：bom:true → UTF-8 BOM + 原文；默认路径=桌面+文件名；过滤器给 CSV */
    const csvName = '缺陷清单-未关闭-2026-12-26.csv';
    const csvOut = path.join(tmp, csvName);
    dialogReply = { canceled: false, filePath: csvOut };
    const csvText = '标题,严重级\r\n登录,一般\r\n';
    const r1 = await handlers['bugs:exportFile'](null, { filename: csvName, content: csvText, bom: true });
    const bytesCsv = fs.readFileSync(csvOut);
    check('CSV 保存成功：回执 {ok:true, file}', r1 && r1.ok === true && r1.file === csvOut, r1);
    check('CSV 文件 = EF BB BF + 原文（UTF-8 带 BOM）', bytesCsv[0] === 0xef && bytesCsv[1] === 0xbb && bytesCsv[2] === 0xbf && bytesCsv.slice(3).toString('utf8') === csvText, [...bytesCsv.slice(0, 6)]);
    check('保存框：默认落在桌面 + 文件名，过滤器 CSV', lastDialog && lastDialog.defaultPath === path.join(tmp, csvName) && same(lastDialog.filters, [{ name: 'CSV', extensions: ['csv'] }]), lastDialog);

    /* ② Markdown：不带 BOM，原文落盘；过滤器 md */
    const mdName = '缺陷清单-全部-2026-12-26.md';
    const mdOut = path.join(tmp, mdName);
    dialogReply = { canceled: false, filePath: mdOut };
    const mdText = '# 缺陷清单（全部 1 条）\n> 导出时间：2026-12-26 15:42 · 共 1 条\n';
    const r2 = await handlers['bugs:exportFile'](null, { filename: mdName, content: mdText });
    const bytesMd = fs.readFileSync(mdOut);
    check('Markdown 保存成功且不写 BOM（首字节就是 #）', r2.ok === true && bytesMd[0] === 0x23 && bytesMd.toString('utf8') === mdText && same(lastDialog.filters, [{ name: 'Markdown', extensions: ['md'] }]), [...bytesMd.slice(0, 4)]);

    /* ③ 已经带 BOM 的内容不叠第二份 */
    const b0Name = 'already-bom.csv';
    const b0Out = path.join(tmp, b0Name);
    dialogReply = { canceled: false, filePath: b0Out };
    await handlers['bugs:exportFile'](null, { filename: b0Name, content: '\uFEFFx,y\r\n', bom: true });
    const bytesB0 = fs.readFileSync(b0Out);
    check('内容已带 \\uFEFF 时不重复加 BOM（只有一个 BOM，后接原文）', bytesB0.length === 8 && bytesB0.slice(0, 3).toString('hex') === 'efbbbf' && bytesB0.slice(3).toString('utf8') === 'x,y\r\n' && bytesB0.slice(3, 6).toString('hex') !== 'efbbbf', [...bytesB0]);

    /* ④ 取消：不写文件、回 {ok:false,canceled:true} */
    const cancelOut = path.join(tmp, 'canceled.md');
    dialogReply = { canceled: true };
    const r4 = await handlers['bugs:exportFile'](null, { filename: 'canceled.md', content: 'x' });
    check('用户取消保存框 → {ok:false, canceled:true}，不写文件', r4 && r4.ok === false && r4.canceled === true && !fs.existsSync(cancelOut), r4);
    dialogReply = { canceled: false, filePath: '' };
    const r4b = await handlers['bugs:exportFile'](null, { filename: 'canceled.md', content: 'x' });
    check('filePath 为空同样按取消处理', r4b.ok === false && r4b.canceled === true);

    /* ⑤ 写盘失败：回 {ok:false, message}，不抛 */
    const failHandlers = {};
    ipc.register({
      handle: (ch, fn) => { failHandlers[ch] = fn; },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path.join(tmp, 'locked.csv') }) },
      fs: { writeFileSync: () => { throw new Error('EACCES: permission denied'); } },
      path,
      app: { getPath: () => tmp },
      getWindow: () => null
    });
    const r5 = await failHandlers['bugs:exportFile'](null, { filename: 'locked.csv', content: 'x', bom: true });
    check('写盘失败 → {ok:false, message 含原因}（不抛异常）', r5 && r5.ok === false && /写文件失败/.test(r5.message) && r5.message.includes('EACCES'), r5);

    /* ⑥ 入参防御：空 payload 不崩；filename 带路径只用于兜底名，文件位置仍由保存框决定 */
    dialogReply = { canceled: true };
    const r6 = await handlers['bugs:exportFile'](null, undefined);
    check('空 payload 不崩（按取消/空内容处理）', r6 && r6.ok === false && r6.canceled === true && lastDialog.defaultPath === path.join(tmp, '缺陷清单.md'), { r6, defaultPath: lastDialog && lastDialog.defaultPath });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ======================================================================== *
   * 5. 接线断言（只读源码，确认界面 / 预加载 / mock 真的接上了）
   * ======================================================================== */
  console.log('\n===== 5. 接线与界面源码断言 =====');
  const formSrc = read('src/components/RecordForm.tsx');
  check('RecordForm：新建时 date 字段标了 defaultToday → 用 dayjs 灌今天 YYYY-MM-DD；其余仍吃 f.default',
    formSrc.includes("raw !== undefined ? raw : f.defaultToday ? dayjs().format('YYYY-MM-DD') : f.default || ''"));
  check('RecordForm：select 的默认值仍由 f.default 灌（severity 一般 / status 待处理 开箱生效）', /raw !== undefined \? raw : f\.defaultToday/.test(formSrc) && /f\.default \|\| ''/.test(formSrc));
  check('RecordForm：renderField 有 case steps → <StepsTableEditor value / onChange>', formSrc.includes("case 'steps':") && formSrc.includes('<StepsTableEditor value={v} onChange={(next) => set(f.key, next)} />'));
  check('RecordForm：保存前把 steps 归一化（normalizeSteps，空行不落库）', formSrc.includes("if (f.type === 'steps') payload[f.key] = normalizeSteps(payload[f.key]);"));

  check('StepsTableEditor：两列表头「步骤」「预期结果」+ 行号列 #', editorSrc.includes('>步骤</div>') && editorSrc.includes('>预期结果</div>') && editorSrc.includes('>#</div>'));
  check('StepsTableEditor：行号自动 i + 1、行尾 × 删行、＋ 加一步', editorSrc.includes('{i + 1}') && editorSrc.includes('title={\'删除第 \' + (i + 1) + \' 步\'}') && editorSrc.includes('加一步') && />\s*×\s*</.test(editorSrc));
  check('StepsTableEditor：表格下方没有任何说明文案（行号自动 / 回车说明 / 预期可空解释都不出现）', !/行号自动|把一段带换行|开发问|回车 =|按回车加一行/.test(editorSrc));
  check('StepsTableEditor：预期列表头无「（可空）」括注；输入框 placeholder 是「可空」', !editorSrc.includes('（可空）') && editorSrc.includes('placeholder="可空"'));
  const css = read('src/styles/08-bugs.css');
  check('08-bugs.css：步骤表用 grid 3fr : 2fr（步骤 60% / 预期 40%），带行号列与删行列', css.includes('grid-template-columns: 36px minmax(0, 3fr) minmax(0, 2fr) 32px') && css.includes('.bug-steps-del') && css.includes('.bug-steps-add'));
  const cssNoVarFallback = css.replace(/var\([^)]*\)/g, '');
  check('08-bugs.css：导出弹窗 / 快速新建样式都在，且颜色全走令牌（十六进制只出现在 var() 兜底里）',
    css.includes('.bug-export-preview') && css.includes('.bug-export-pill.is-on') && css.includes('.bug-quick-pill') && !/#[0-9a-fA-F]{3,6}\b|rgba?\(/.test(cssNoVarFallback) && !cssNoVarFallback.includes('#'),
    cssNoVarFallback.match(/#[0-9a-fA-F]{3,6}\b|rgba?\([^)]*\)/g));
  check('样式已重拼进 src/styles.css（跑过 npm run build:styles）', read('src/styles.css').includes('.bug-steps-head') && read('src/styles.css').includes('.bug-export-preview'));

  const modalSrc = read('src/components/BugExportModal.tsx');
  const modalCode = modalSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  check('BugExportModal：只有三个格式 Markdown 清单 / 通用 CSV / Jira CSV，没有禅道', modalCode.includes('Markdown 清单') && modalCode.includes('通用 CSV') && modalCode.includes('Jira CSV') && !modalCode.includes('禅道') && !/zen|zentao/i.test(modalCode));
  check('BugExportModal：默认范围未关闭、默认格式 md、默认附详情', modalSrc.includes("useState<Scope>('open')") && modalSrc.includes("useState<Format>('md')") && modalSrc.includes('useState(true)'));
  check('BugExportModal：预览文本直接来自 buildBugMarkdown / buildBugCsv（同一份文本用于复制和保存）',
    modalSrc.includes('buildBugMarkdown(all, { scope, linkMap, details })') && modalSrc.includes('buildBugCsv(all, { platform: format, scope, linkMap })') &&
    modalSrc.includes('api.copy(text, false)') && modalSrc.includes('api.exportBugsFile({ filename, content: text, bom: isCsv })'));
  check('BugExportModal：按钮文案随格式变（复制 Markdown / 复制 CSV，保存 .md / 保存 .csv）+ 取消', modalSrc.includes("'保存 .csv' : '保存 .md'") && modalSrc.includes("'复制 CSV' : '复制 Markdown'") && modalSrc.includes('取消'));

  const pageSrc = read('src/components/CollectionPage.tsx');
  check('CollectionPage：导入 BugExportModal，只在 bugs 集合挂导出清单按钮 + 弹窗',
    pageSrc.includes("import BugExportModal from './BugExportModal';") && pageSrc.includes('导出清单') && pageSrc.includes('conf.key === \'bugs\' ? (') && pageSrc.includes('records={all}') && pageSrc.includes('linkMap={linkMap}'));
  check('CollectionPage：快速新建缺陷（标题 + 严重级）调 api.saveRecord 写 bugs，字段名是契约里的 name/severity/status',
    pageSrc.includes("collection: 'bugs'") && pageSrc.includes('severity: bugQuickSeverity || bugDefaultSeverity') && pageSrc.includes('status: bugDefaultStatus') && pageSrc.includes('新建缺陷') && pageSrc.includes('保存（Enter）'));
  check('CollectionPage：快速新建的严重级选项 / 默认值来自字段定义（不在页面里写死枚举）', pageSrc.includes('fieldOptions(bugSeverityField, opts)') && pageSrc.includes('(bugSeverityField && bugSeverityField.default) || '));
  check('CollectionPage：快速新建也把发现日期默认今天（foundAt: today，和 RecordForm defaultToday 同口径）',
    pageSrc.includes('foundAt: today') && pageSrc.includes("now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())"));
  check('CollectionPage：快速新建弹窗打开后聚焦标题框；标题回车 / 严重级上回车都能提交；关闭不把焦点还给触发按钮（防止回车被按钮重放成「再开一次空弹窗」）',
    pageSrc.includes('ref={bugQuickInputRef}') && pageSrc.includes('focusTriggerAfterClose={false}') && pageSrc.includes('afterOpenChange={(opened: boolean) => {') && pageSrc.includes("e.key === 'Enter'") && pageSrc.includes('saveBugQuick(false)'));

  const preloadSrc = read('electron/preload.js');
  const preloadHits = preloadSrc.match(/^\s{2}exportBugsFile: \(payload\) => invoke\('bugs:exportFile', payload\),\s*$/gm) || [];
  check('preload：两空格缩进一行 exportBugsFile → invoke bugs:exportFile（满足 test-mock-coverage 正则）', preloadHits.length === 1);
  check('preload：exportBugsFile 只有这一处引用', (preloadSrc.match(/exportBugsFile/g) || []).length === 1, (preloadSrc.match(/exportBugsFile/g) || []).length);
  const mockSrc = read('src/mockApi.ts');
  const mockHits = mockSrc.match(/^\s{2,}exportBugsFile: async \(payload: any\) => \(\{ ok: true, file: String\(\(payload && payload\.filename\) \|\| ''\) \}\),\s*$/gm) || [];
  check('mockApi：有同名 exportBugsFile stub（回 {ok:true, file: payload.filename}）', mockHits.length === 1 && /const api = \{/.test(mockSrc));

  /* ---------- 汇总 ---------- */
  console.log('\n' + passed + '/' + (passed + failed) + ' passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
