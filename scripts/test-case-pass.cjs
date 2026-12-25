/*
 * v1.15.0：用例模板 2026-12-18 解析 + 本地「通过 / 未标记」状态。
 * 纯逻辑直接 require 真实模块；界面接线只做静态断言，交互由预览 e2e 另验。
 */
const fs = require('fs');
const path = require('path');
const { parseMarkdown } = require('../electron/cases.js');
const status = require('../shared/caseStatus.js');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const NEW_MD = [
  '# 毛巾机回归样例',
  '> 生成日期：2026-12-24',
  '> 模板：2026-12-18',
  '## 下单模块',
  '### 普通下单',
  '#### [功能][冒烟][高风险][TP-AS-001] 用券下单成功',
  '-前置：',
  '-基础前置：已登录，账号有可用券；',
  '-数据前置：商品库存充足；',
  '-环境（规则）前置：测试环境可访问；',
  '-操作：',
  '1.打开商品详情页；',
  '2.选择可用券并提交订单；',
  '-预期：',
  '-结果1：订单提交成功，页面提示「支付完成」；',
  '-结果2：券状态变为已使用，订单列表出现新订单；',
  '  -三维断言迹：API：code=200｜DB：status=已支付 [覆盖 下单+用券]',
  '  -⬜ 与实测一致；',
  '#### [功能] 旧格式照常能读',
  '-前置：',
  '  - 基础前置：旧格式已经登录',
  '-操作：',
  '  1. 点击旧按钮',
  '-预期：',
  '  - 结果1：旧格式仍是一条预期',
  '  - 三维断言迹：API：code=200',
  ''
].join('\n');

const parsed = parseMarkdown(NEW_MD, '下单模块/TC_new_sample.md');
status.stampCaseStatus(parsed.cases, '下单模块/TC_new_sample.md');
const c1 = parsed.cases[0];
const c2 = parsed.cases[1];
check('新模板两个用例都能解析', parsed.cases.length === 2, parsed.cases.length);
check('标题里的 TP 编号成为正式编号，不进普通标签', c1.tpId === 'TP-AS-001' && c1.tpIds[0] === 'TP-AS-001' && c1.tags.indexOf('TP-AS-001') < 0, c1.tpIds);
check('标题去掉 TP 编号仍保留风险 / 类型', c1.title === '用券下单成功' && c1.risk === '高风险' && c1.type === '功能', { title: c1.title, risk: c1.risk, type: c1.type });
check('新模板三条前置按类别拆开（正文不带类别前缀）', c1.pre.length === 3 && c1.pre.map((x) => x.label).join('|') === '基础前置|数据前置|环境（规则）前置', c1.pre);
check('前置正文去掉行尾分号，内部分号保留', c1.pre[0].text === '已登录，账号有可用券' && c1.pre[1].text === '商品库存充足', c1.pre.map((x) => x.text));
check('新模板两条操作识出序号且正文不重复带序号', c1.steps.length === 2 && c1.steps.map((x) => x.no).join(',') === '1,2' && c1.steps[0].text === '打开商品详情页' && !/^1[.、)]/.test(c1.steps[0].text), c1.steps);
check('新模板只把 -结果N 收进预期，两条且正文纯净', c1.expects.length === 2 && c1.expects.map((x) => x.resultNo).join(',') === '1,2' && c1.expects[0].text === '订单提交成功，页面提示「支付完成」' && c1.expects[1].text === '券状态变为已使用，订单列表出现新订单', c1.expects);
check('断言迹不被算成预期结果，仍解析到 assertions', c1.expects.every((x) => x.text.indexOf('三维断言迹') < 0) && c1.assertions.length === 2 && c1.assertions[0].dim === 'API' && c1.assertions[0].text === 'code=200' && c1.assertions[1].dim === 'DB', c1.assertions);
check('覆盖规则仍能从断言迹里提取', c1.covers.join(',') === '下单,用券', c1.covers);
check('⬜ 收进只读备注，不是预期结果', c1.notes.length === 1 && c1.notes[0].text.indexOf('⬜ 与实测一致') === 0 && c1.expects.length === 2, c1.notes);
check('旧格式用例继续可读，不被新格式正则误吞', c2.title === '旧格式照常能读' && c2.pre.length === 1 && c2.pre[0].text.indexOf('旧格式已经登录') >= 0 && c2.steps.length === 1 && c2.expects.length === 1 && c2.expects[0].text.indexOf('旧格式仍是一条预期') >= 0, c2);
check('每条用例都有稳定身份和 16 位十六进制指纹', /^[0-9a-f]{16}$/.test(c1.fingerprint) && /^[0-9a-f]{16}$/.test(c2.fingerprint) && c1.fingerprint !== c2.fingerprint, [c1.fingerprint, c2.fingerprint]);
check('状态键 = 文件相对路径 + TP 编号', c1.statusKey === '下单模块/TC_new_sample.md\u001ftp:TP-AS-001', c1.statusKey);
check('旧用例无 TP 编号退回 文件 + 标题', c2.statusKey === '下单模块/TC_new_sample.md\u001ftitle:旧格式照常能读', c2.statusKey);
const dup = status.stampCaseStatus([{ title: '同名', tpIds: ['TP-X'] }, { title: '同名', tpIds: ['TP-X'] }], 'a/TC.md');
check('同文件重复 TP 编号不互抢状态（第二条带出现序号）', dup[0].statusKey === 'a/TC.md\u001ftp:TP-X' && dup[1].statusKey === 'a/TC.md\u001ftp:TP-X\u001f1', dup.map((x) => x.statusKey));

// 指纹只认实质内容：排版 / 行尾分号不失效，前置类别或预期号变化也算变更。
const c1Again = parseMarkdown(NEW_MD.replace('2.选择可用券并提交订单；', '2.选择可用券并提交订单;').replace('## 下单模块', '## 下单模块  '), 'x.md').cases[0];
check('只改行尾分号/空白的指纹不变', status.caseFingerprint(c1) === status.caseFingerprint(c1Again), [status.caseFingerprint(c1), status.caseFingerprint(c1Again)]);
const changedExpect = JSON.parse(JSON.stringify(c1)); changedExpect.expects[1].text += '（补充）';
const changedLabel = JSON.parse(JSON.stringify(c1)); changedLabel.pre[0].label = '数据前置';
const changedResultNo = JSON.parse(JSON.stringify(c1)); changedResultNo.expects[0].resultNo = 9;
const changedSteps = JSON.parse(JSON.stringify(c1)); changedSteps.steps.reverse();
check('预期正文变化 → 指纹变化（旧通过失效）', status.caseFingerprint(changedExpect) !== status.caseFingerprint(c1));
check('前置类别变化 → 指纹变化', status.caseFingerprint(changedLabel) !== status.caseFingerprint(c1));
check('结果序号变化 → 指纹变化', status.caseFingerprint(changedResultNo) !== status.caseFingerprint(c1));
check('操作顺序变化 → 指纹变化', status.caseFingerprint(changedSteps) !== status.caseFingerprint(c1));

// 两套兼容：逐条勾选自动推导 + 手动整条确认独立保持
const n = c1.expects.length;
let s = status.blankState();
check('空白状态：未标记、未手动、无勾选', s.passed === false && s.manual === false && s.checked.length === 0, s);
s = status.toggleExpectState(s, 0, n);
check('只勾第 1 条：整条仍未通过', s.passed === false && s.manual === false && s.checked.join(',') === '0', s);
s = status.toggleExpectState(s, 1, n);
check('全部预期勾满：整条自动通过（非手动）', s.passed === true && s.manual === false && s.checked.join(',') === '0,1', s);
s = status.toggleExpectState(s, 0, n);
check('取消一条：自动推导的通过立刻回灰，另一条勾选保留', s.passed === false && s.manual === false && s.checked.join(',') === '1', s);
s = status.toggleWholeState(s, n);
check('点灰色整条标签：手动确认通过并全勾', s.passed === true && s.manual === true && s.checked.join(',') === '0,1', s);
s = status.toggleExpectState(s, 0, n);
check('手动通过的用例：取消任意一条勾选仍保持整条绿色', s.passed === true && s.manual === true && s.checked.join(',') === '1', s);
s = status.toggleExpectState(s, 0, n);
check('手动通过后再补勾一条：仍手动保持通过', s.passed === true && s.manual === true && s.checked.join(',') === '0,1', s);
s = status.toggleWholeState(s, n);
check('再点绿色整条标签：全清回灰', s.passed === false && s.manual === false && s.checked.length === 0, s);
s = status.toggleWholeState(status.blankState(), n);
check('手动通过后全清再走自动推导仍正常', status.toggleWholeState(status.blankState(), n).manual === true && status.toggleExpectState(status.toggleWholeState(status.blankState(), n), 0, n).passed === true);
check('空壳用例（无预期）整条与逐条都拒绝通过', status.toggleWholeState(status.blankState(), 0).passed === false && status.toggleWholeState({ passed: true, manual: true, checked: [] }, 0).passed === false && status.toggleExpectState(status.blankState(), 0, 0).passed === false);
check('越界 / 非整数索引被忽略', JSON.stringify(status.toggleExpectState({ checked: [0] }, -1, 2)) === JSON.stringify({ passed: false, manual: false, checked: [0] }) && status.toggleExpectState(status.blankState(), 2, 2).checked.length === 0);

const fp = status.caseFingerprint(c1);
const good = { fingerprint: fp, passed: true, manual: true, checked: [1, 0, 1, 99, -2] };
let r = status.resolveCaseState(good, fp, n);
check('读取时清洗勾选索引：去重、排序、丢弃越界/负数', r.checked.join(',') === '0,1' && r.passed === true && r.manual === true, r);
r = status.resolveCaseState(good, '0000000000000000', n);
check('指纹不符（实质内容改了）：旧通过记录当不存在', r.passed === false && r.manual === false && r.checked.length === 0, r);
r = status.resolveCaseState(good, fp, 0);
check('无预期结果即使有旧记录也不通过', r.passed === false && r.checked.length === 0, r);
r = status.resolveCaseState({ fingerprint: fp, passed: false, manual: true, checked: [0] }, fp, n);
check('未通过却带 manual 的脏记录不视为手动', r.passed === false && r.manual === false, r);
const totalN = c1.expects.length;
r = status.resolveCaseState({ fingerprint: fp, passed: true, manual: false, checked: [0] }, fp, totalN);
check('脏记录：自动通过（非手动）但预期没全勾 → 回灰', totalN > 1 && r.passed === false && r.manual === false && r.checked.join(',') === '0', { totalN, r });
r = status.resolveCaseState({ fingerprint: fp, passed: true, manual: false, checked: Array.from({ length: totalN }, (_, i) => i) }, fp, totalN);
check('自动通过的合法记录：预期全勾 → 仍为绿色（manual=false）', r.passed === true && r.manual === false, r);
check('cleanCaseState 拒绝空值/数组', status.cleanCaseState(null) === null && status.cleanCaseState([]) === null && status.cleanCaseState('x') === null);
const cleaned = status.cleanCaseState({ passed: 1, manual: true, checked: [1, '1', 1.5, -1, 0, 100001] });
check('cleanCaseState 只认严格 true，manual 必须伴随 passed', cleaned.passed === false && cleaned.manual === false, cleaned);
check('cleanCaseState 清洗数值型勾选并去重（越界/非整数丢弃）', JSON.stringify(cleaned) === JSON.stringify({ passed: false, manual: false, checked: [0, 1] }) && status.cleanCaseState({ passed: true, manual: true, checked: [1, 1, 0] }).checked.join(',') === '0,1');

// 主进程接线：新 IPC 只写本地 meta，不触碰 md。
const ipc = read('electron/ipc/ipc-cases.js');
check('IPC 注册 cases:statusAll / cases:statusSet 两个通道', ipc.includes("'cases:statusAll'") && ipc.includes("'cases:statusSet'"));
check('状态读取走 getMeta(CASE_RESULT_KEY)，缺失安全回空', /getMeta\(\s*CASE_RESULT_KEY\s*,\s*\{\s*\}\s*\)/.test(ipc));
check('状态写入只经 setMeta(CASE_RESULT_KEY, …)，没有 fs/writeFile 调用例 md', /setMeta\(\s*CASE_RESULT_KEY\s*,/.test(ipc) && !/writeFile|fs\.write|appendFile/.test(ipc));
check('写入前校验 key / fingerprint / cleanCaseState，失败不静默', ipc.includes('cleanCaseState') && ipc.includes('fingerprint') && ipc.includes('max') || ipc.includes('message'), '缺少校验');
const preload = read('electron/preload.js');
check('preload 暴露 caseStatusAll / caseStatusSet', /caseStatusAll\s*:/.test(preload) && /caseStatusSet\s*:/.test(preload) && preload.includes('cases:statusAll') && preload.includes('cases:statusSet'));
check('解析器用 shared/caseStatus 打身份（单一事实源）', read('electron/cases.js').includes("require('../shared/caseStatus')") && read('electron/cases.js').includes('stampCaseStatus(cases'));

// 渲染层接线与样式护栏。
const page = read('src/pages/CasePage.tsx');
const tag = read('src/components/CasePassTag.tsx');
const css = read('src/styles/03-pages.css');
const mock = read('src/mockApi.ts');
check('列表标题前渲染 CasePassTag（仅解析出预期的用例）', page.includes("{c.expects.length ? (\n              <CasePassTag") && page.indexOf('passed={statusOfItem(row.file, c).passed}') < page.indexOf('<span className="case-title">{c.title}</span>'));
check('抽屉标题复用同一个 CasePassTag', /detail\.item\.expects\.length \? \(\s*<CasePassTag/.test(page) && page.includes('<div className="case-drawer-title">'));
check('抽屉预期结果逐条 Checkbox，文字不划掉', page.includes('<Checkbox') && page.includes('className="case-expect-check"') && page.includes('checked={checked}') && css.includes('.case-expect-item.is-checked .case-expect-check .ant-checkbox + span { color: var(--text); text-decoration: none; }'));
check('Checkbox 不裁剪：正文完整显示，标「结果N：」来自 resultNo', page.includes("(x.resultNo ? '结果' + x.resultNo + '：' : '') + x.text") && css.includes('white-space: normal'));
check('整条标签灰 / 绿两态复用 antd Tag，灰态 default、绿态 green', tag.includes("color={passed ? 'green' : 'default'}") && tag.includes('case-pass-tag-off') && tag.includes('case-pass-tag-on'));
check('整条标签可点击、可键盘、带 aria-pressed 与提示', tag.includes('role="button"') && tag.includes('tabIndex={0}') && tag.includes('aria-pressed={passed}') && tag.includes("<Tooltip title={tip}>") && /e\.key === 'Enter'/.test(tag) && tag.includes("e.key === ' '"));
check('点标签不冒泡成打开详情抽屉', tag.includes('e.stopPropagation()') && tag.includes('onClick={fire}'));
check('整条标签默认不显示转圈，忙碌时降透明度', css.includes('.case-pass-tag-busy { opacity: 0.55; cursor: progress; }'));
check('状态只在写成功后更新，失败保留原状态并提示', page.includes("if (!res || !res.ok)") && page.includes('用例状态没有保存') && page.includes('setCaseStates((prev)'));
check('只调 cases 状态接口，没有把状态写进 md 或本地存储文件', page.includes('(api as any).caseStatusSet') && page.includes('(api as any).caseStatusAll') && !/localStorage|writeFile|fs\.write/.test(page));
check('状态未加载/该条保存中禁用勾选，避免并发覆盖', page.includes('disabled={!statusReady || busy}') && page.includes('busyKeyRef.current.has(key)'));
check('筛选浮层新增「结果」维度：通过 / 未标记', page.includes("key: 'result'") && page.includes("label: '通过'") && page.includes("label: '未标记'") && page.includes('resultFilters'));
check('通过口径 = 整条标签绿色（手动通过也算），未标记取反', page.includes('statusOfItem(row.file, row.item).passed') && page.includes("o === 'passed' ? passed : o === 'untested' ? !passed : false"));
check('结果维与风险/格式/关键词/目录取交集，清空筛选一并复位', page.includes('countCases(riskFilters, kindFilters, [\'passed\'])') && page.includes('setResultFilters([])'));
check('预览 mock 补齐状态读写且只放内存', mock.includes('caseStatusAll:') && mock.includes('caseStatusSet:') && mock.includes('let caseStatuses') && mock.includes('stampCaseStatus(f.cases, f.relPath)'));
check('页面标记状态行为不修改用例内容：复制仍走同一用例文本', page.includes('caseStatusAll') && page.includes("toast('用例已复制')") && !page.includes('caseSave'));
// 摘要：让 runner 直接显示通过数
const passed = results.filter((x) => x.ok).length;
for (const x of results) {
  if (!x.ok) console.log('  FAIL  ' + x.name + '  -> ' + x.extra);
}
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
