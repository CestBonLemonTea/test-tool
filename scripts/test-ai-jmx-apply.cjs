'use strict';
/**
 * AI 建议应用首批（JMX 审查的结构化 edit + 「应用所选」）—— v1.11.0
 *
 * 守五块：
 *   1. 单一事实源：白名单 / 范围 / 上限只在 shared/jmxEditRules.js；jmx-writeback.js 直接复用同一对象；
 *   2. 提示词与解析：JMX 审查提示词说明可选 edit；parseJmxReviewReply 只保留合法 edit（白名单四字段、
 *      范围、脱敏占位符拒收、重复目标丢弃），问题本身照样保留；意图审查 / 配置检查永远没有 edit；
 *   3. 界面纯逻辑（jmxApply.ts）：对着当前 editable 再核 index / name / from；对不上或占位符一律不可应用，
 *      生成 before → after 文案；buildApplyRows 对混合 issues 只给合法可应用行；
 *   4. 与真实写回联调：解析出的 edit → 转成 writeback payload → jmx-writeback 写盘成功、只改目标、有备份、
 *      STALE 不写；写回 IPC 自己拒绝 `***` / `host-N` 占位符（AI 与手动共用同一道闸）；
 *   5. 接线：ipc-ai 的 reviewJmx 换用 parseJmxReviewReply 且仍只读；AiReviewPanel 有勾选 / 应用所选（N 项）/
 *      页内确认条且不直接调 jmxWriteback / 不弹 Modal；JmxPage 传 editable + onApplyEdits；ScriptGenPage 仍然只读。
 *
 * 跑法：node scripts/test-ai-jmx-apply.cjs（纯 unit：临时目录 + esbuild 转译，不起 Electron、不联网）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const rules = require(path.join(ROOT, 'shared', 'jmxEditRules.js'));
const wb = require(path.join(ROOT, 'electron', 'jmx-writeback.js'));
const prompts = require(path.join(ROOT, 'shared', 'aiPrompts.js'));
const { generateJmx } = require(path.join(ROOT, 'shared', 'jmxgen.js'));

/* ============================================================
 * 1. 单一事实源：写回模块与解析器共用 shared/jmxEditRules.js
 * ============================================================ */
{
  const wbSrc = fs.readFileSync(path.join(ROOT, 'electron', 'jmx-writeback.js'), 'utf8');
  check('jmx-writeback 与 jmxEditRules 的 EDITABLE_FIELDS 是同一对象（没有第二份）', wb.EDITABLE_FIELDS === rules.EDITABLE_FIELDS);
  check(
    '上限 / 范围常量同源（MAX_EDITS / MAX_ASSERTION_LEN / INT_* / RAMPUP / LOOP_FOREVER / MAX_BYTES）',
    wb.MAX_EDITS === rules.MAX_EDITS &&
      wb.MAX_ASSERTION_LEN === rules.MAX_ASSERTION_LEN &&
      wb.INT_MIN === rules.INT_MIN &&
      wb.INT_MAX === rules.INT_MAX &&
      wb.RAMPUP_MIN === rules.RAMPUP_MIN &&
      wb.LOOP_FOREVER === rules.LOOP_FOREVER &&
      wb.MAX_BYTES === rules.MAX_BYTES
  );
  check('白名单仍然只有 4 个字段（thread: numThreads/rampUp/loops；assertion: value）', JSON.stringify(Object.keys(rules.EDITABLE_FIELDS).sort()) === JSON.stringify(['assertion', 'thread']) && JSON.stringify(Object.keys(rules.EDITABLE_FIELDS.thread).sort()) === JSON.stringify(['loops', 'numThreads', 'rampUp']) && JSON.stringify(Object.keys(rules.EDITABLE_FIELDS.assertion)) === JSON.stringify(['value']));
  check('jmx-writeback 源码里不再内联定义 EDITABLE_FIELDS / MAX_EDITS', !/const\s+EDITABLE_FIELDS\s*=/.test(wbSrc) && !/const\s+MAX_EDITS\s*=/.test(wbSrc));
  check('占位符判定：*** / host-N 算；普通数字与 myhost-1 / host-1x 不算', rules.containsMaskPlaceholder('***') === true && rules.containsMaskPlaceholder('host-12') === true && rules.containsMaskPlaceholder('host-1 和 ***') === true && rules.containsMaskPlaceholder('200') === false && rules.containsMaskPlaceholder('myhost-1') === false && rules.containsMaskPlaceholder('host-1x') === false);
}

/* ============================================================
 * 2. 提示词
 * ============================================================ */
{
  const sys = prompts.JMX_SYSTEM_PROMPT;
  check('JMX system 说明 edit 是可选字段并给出结构', /可选字段 edit/.test(sys) && /"kind":"thread"/.test(sys) && /"kind":"assertion"/.test(sys));
  check('JMX system 写清 4 个可编辑字段与取值约束', /numThreads\|rampUp\|loops/.test(sys) && /1\.\.1000000/.test(sys) && /-1/.test(sys) && /500/.test(sys));
  check('JMX system 要求 from 是看到的当前值、name 是 testname 原文', /from 必须是你在这份 XML 里亲眼看到的当前值/.test(sys) && /testname 的原文/.test(sys));
  check('JMX system 禁止把脱敏占位符当 to、禁止编造旧值', /不许出现 `\*\*\*` \/ `host-1`/.test(sys) && /不许为了凑 edit 而编造旧值/.test(sys));
  check('意图审查 system 不提 edit（不引导模型给可应用提案）', !/可选字段 edit|numThreads\|rampUp/.test(prompts.INTENT_SYSTEM_PROMPT));
  check('配置检查 system 不提 edit', !/可选字段 edit|numThreads\|rampUp/.test(prompts.CONFIG_SYSTEM_PROMPT));
}

/* ============================================================
 * 3. parseJmxReviewReply：合法 edit 保留、非法只降级为只读
 * ============================================================ */
const replyOf = (items, maxLine) => prompts.parseJmxReviewReply(JSON.stringify(items), maxLine === undefined ? 200 : maxLine);
const oneEdit = (edit) => replyOf([{ line: 12, problem: '线程数偏小', fix: '把 5 调到 50', edit }]);
{
  const goodThread = { kind: 'thread', index: 1, name: ' 用户模块 ', field: 'numThreads', from: 5, to: 50 };
  const goodAssert = { kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '201' };
  const a = oneEdit(goodThread);
  check('合法线程 edit 保留并归一（name 去首尾空白）', a.jsonOk === true && a.issues.length === 1 && a.issues[0].edit && JSON.stringify(a.issues[0].edit) === JSON.stringify({ kind: 'thread', index: 1, field: 'numThreads', name: '用户模块', from: 5, to: 50 }), a);
  const b = oneEdit(goodAssert);
  check('合法断言 edit 保留', b.issues.length === 1 && b.issues[0].edit && b.issues[0].edit.kind === 'assertion' && b.issues[0].edit.from === '200' && b.issues[0].edit.to === '201', b);
  const quoted = oneEdit({ kind: 'thread', index: '2', name: '门店模块', field: 'loops', from: '3', to: '-1' });
  check('数字字符串（"3" / "-1"）归一成数字', quoted.issues[0].edit && quoted.issues[0].edit.index === 2 && quoted.issues[0].edit.from === 3 && quoted.issues[0].edit.to === -1, quoted);
  const ramp = oneEdit({ kind: 'thread', index: 0, name: 'A', field: 'rampUp', from: 0, to: 0 });
  check('from === to 是空改动，edit 被丢掉只留只读建议', ramp.issues.length === 1 && !ramp.issues[0].edit && ramp.warnings.some((w) => /edit/.test(w)), ramp);
  const edgeRamp = oneEdit({ kind: 'thread', index: 0, name: 'A', field: 'rampUp', from: '0', to: 1000000 });
  check('rampUp 下界 0 / 上界 1000000 合法', edgeRamp.issues[0].edit && edgeRamp.issues[0].edit.from === 0 && edgeRamp.issues[0].edit.to === 1000000, edgeRamp);
  const edgeThreads = oneEdit({ kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 1000000 });
  check('numThreads 1..1000000 边界合法', !!edgeThreads.issues[0].edit && edgeThreads.issues[0].edit.from === 1 && edgeThreads.issues[0].edit.to === 1000000, edgeThreads);
  const edgeLoops = oneEdit({ kind: 'thread', index: 0, name: 'A', field: 'loops', from: 1, to: -1 });
  check('loops 允许 -1（永久循环）', edgeLoops.issues[0].edit && edgeLoops.issues[0].edit.to === -1, edgeLoops);
  const numAssert = oneEdit({ kind: 'assertion', index: 1, name: '断言A', field: 'value', from: 200, to: 500 });
  check('断言 from/to 给数字也收成字符串', numAssert.issues[0].edit && numAssert.issues[0].edit.from === '200' && numAssert.issues[0].edit.to === '500', numAssert);

  const plain = replyOf([{ line: 3, problem: '只读建议', fix: '手动改' }]);
  check('不带 edit 的问题照常保留且没有 edit 键', plain.jsonOk === true && plain.issues.length === 1 && JSON.stringify(plain.issues[0]) === JSON.stringify({ line: 3, problem: '只读建议', fix: '手动改' }), plain);
  const nullEdit = replyOf([{ line: 3, problem: 'p', fix: 'f', edit: null }]);
  check('edit 为 null 当作没给，不产生警告', nullEdit.issues.length === 1 && !('edit' in nullEdit.issues[0]) && nullEdit.warnings.length === 0, nullEdit);

  const badEdits = [
    ['未知 kind', { kind: 'plugin', index: 0, name: 'A', field: 'value', from: 'x', to: 'y' }],
    ['白名单外字段（thread.duration）', { kind: 'thread', index: 0, name: 'A', field: 'duration', from: 30, to: 60 }],
    ['跨类型字段（assertion.numThreads）', { kind: 'assertion', index: 0, name: 'A', field: 'numThreads', from: 1, to: 2 }],
    ['index 负数', { kind: 'thread', index: -1, name: 'A', field: 'numThreads', from: 1, to: 2 }],
    ['index 小数', { kind: 'thread', index: 1.5, name: 'A', field: 'numThreads', from: 1, to: 2 }],
    ['index 非数字', { kind: 'thread', index: 'x', name: 'A', field: 'numThreads', from: 1, to: 2 }],
    ['缺 name', { kind: 'thread', index: 0, field: 'numThreads', from: 1, to: 2 }],
    ['空 name', { kind: 'thread', index: 0, name: '   ', field: 'numThreads', from: 1, to: 2 }],
    ['name 含 ***', { kind: 'thread', index: 0, name: '***组', field: 'numThreads', from: 1, to: 2 }],
    ['name 含 host-N', { kind: 'thread', index: 0, name: 'host-1组', field: 'numThreads', from: 1, to: 2 }],
    ['线程 from 缺失', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', to: 2 }],
    ['线程 from 非整数', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: '1.5', to: 2 }],
    ['线程 from 越界', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 0, to: 2 }],
    ['线程 to 非整数', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: '2.5' }],
    ['线程 numThreads to=0', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 0 }],
    ['线程 numThreads to=1000001', { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 1000001 }],
    ['线程 rampUp to=-1', { kind: 'thread', index: 0, name: 'A', field: 'rampUp', from: 0, to: -1 }],
    ['线程 loops to=0', { kind: 'thread', index: 0, name: 'A', field: 'loops', from: 1, to: 0 }],
    ['线程 loops to=-2', { kind: 'thread', index: 0, name: 'A', field: 'loops', from: 1, to: -2 }],
    ['断言 to 空串', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: '' }],
    ['断言 from 空串', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '', to: '201' }],
    ['断言 to 含 <', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: '<b>' }],
    ['断言 to 含 >', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: 'a>b' }],
    ['断言 to 超 500 字', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: 'x'.repeat(501) }],
    ['断言 to 含控制字符', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: 'ok\u0001bad' }],
    ['断言 to 是 ***', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: '***' }],
    ['断言 to 是 host-1', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: 'host-1' }],
    ['断言 to 里夹着 host-3', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: 'http://host-3/api' }],
    ['断言 from 是脱敏占位符', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '***', to: '201' }],
    ['断言 from === to', { kind: 'assertion', index: 0, name: 'A', field: 'value', from: '200', to: '200' }],
    ['edit 不是对象（字符串）', 'thread.numThreads=50']
  ];
  let allBadStripped = true;
  let allBadWarned = true;
  const missed = [];
  for (const [label, edit] of badEdits) {
    const r = oneEdit(edit);
    if (!(r.jsonOk === true && r.issues.length === 1 && r.issues[0].problem && !('edit' in r.issues[0]))) {
      allBadStripped = false;
      missed.push(label + ' still has edit');
    }
    if (!r.warnings.some((w) => /edit/.test(w))) {
      allBadWarned = false;
      missed.push(label + ' no warning');
    }
  }
  check('所有非法 edit 都被丢掉、问题照常保留为只读建议', allBadStripped, missed.slice(0, 6));
  check('每条被丢的 edit 都有 warning 说明', allBadWarned, missed.slice(0, 6));
  const arrEdit = oneEdit([{ kind: 'thread' }]);
  check('edit 是数组也当非法（只认对象）', arrEdit.issues.length === 1 && !('edit' in arrEdit.issues[0]) && arrEdit.warnings.some((w) => /edit/.test(w)), arrEdit);

  const dup = replyOf([
    { line: 1, problem: 'A', fix: 'f', edit: { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 2 } },
    { line: 2, problem: 'B', fix: 'f', edit: { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 3 } },
    { line: 3, problem: 'C', fix: 'f', edit: { kind: 'thread', index: 0, name: 'A', field: 'loops', from: 1, to: 5 } }
  ]);
  check('同一目标同一字段只保留第一条 edit', dup.issues.length === 3 && !!dup.issues[0].edit && !dup.issues[1].edit && dup.issues[1].problem === 'B' && dup.warnings.some((w) => /同一目标同一字段|同一目标/.test(w)), dup);
  check('同一目标的不同字段可以各带一条 edit', !!dup.issues[2].edit && dup.issues[2].edit.field === 'loops', dup.issues[2]);

  const intentSame = prompts.parseReviewIssuesReply(JSON.stringify([{ line: 1, problem: 'A', fix: 'f', edit: { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 2 } }]), 10);
  check('意图审查的老解析器永远不产出 edit', intentSame.issues.length === 1 && !('edit' in intentSame.issues[0]) && intentSame.warnings.length === 0, intentSame);
  const cfgSame = prompts.parseConfigReviewReply(JSON.stringify({ yaml: [{ line: 1, problem: 'A', fix: 'f', edit: { kind: 'thread', index: 0, name: 'A', field: 'numThreads', from: 1, to: 2 } }], testng: [] }), { yaml: 10, testng: 10 });
  check('配置检查的解析器永远不产出 edit', cfgSame.issues.length === 1 && !('edit' in cfgSame.issues[0]), cfgSame);

  let threw = false;
  for (const v of [undefined, null, 42, '', '[]', '{"issues":[]}', 'bad', '[{"line":1,"problem":"p","fix":"f","edit":1}]']) {
    try {
      prompts.parseJmxReviewReply(v, 10);
    } catch (e) {
      threw = true;
    }
  }
  check('parseJmxReviewReply 任何脏输入都不抛', threw === false);
}

/* ============================================================
 * 4. 界面纯逻辑 jmxApply.ts
 * ============================================================ */
let A = null;
let loadErr = '';
try {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ai', 'jmxApply.ts'), 'utf8');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  const req = (id) => {
    if (id === '../../../shared/jmxEditRules') return require(path.join(ROOT, 'shared', 'jmxEditRules.js'));
    return require(id);
  };
  new Function('require', 'module', 'exports', out.code)(req, mod, mod.exports);
  A = mod.exports;
} catch (e) {
  loadErr = String((e && e.stack) || e);
}
check('jmxApply.ts 能被 esbuild 转成 CJS 并加载', !!A, loadErr);

const editable = {
  stamp: '100:200',
  groups: [
    { index: 0, type: 'setup', name: 'setUp 登录准备', numThreads: 1, rampUp: 0, loops: null },
    { index: 1, type: 'thread', name: '用户模块', numThreads: 5, rampUp: 1, loops: 3 }
  ],
  assertions: [
    { index: 0, name: '响应断言-状态码200', testField: 'Assertion.response_code', value: '200' },
    { index: 1, name: '断言-返回体成功', testField: 'Assertion.response_data', value: '' }
  ]
};
if (A) {
  const t = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('线程 edit：from 与 editable 一致 → 可应用，change 的 from/to 是字符串', t.usable === true && t.change && JSON.stringify(t.change) === JSON.stringify({ kind: 'thread', index: 1, field: 'numThreads', from: '5', to: '50' }) && t.label === '线程组「用户模块」线程数 5 → 50', t);
  const a = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '201' }, editable);
  check('断言 edit：值一致 → 可应用，label 带引号展示 before→after', a.usable === true && a.change && a.change.from === '200' && a.change.to === '201' && a.label === '断言「响应断言-状态码200」值 "200" → "201"', a);
  const strFrom = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: '5', to: '50' }, editable);
  check('线程 from/to 给数字字符串也接受', strFrom.usable === true && strFrom.change && strFrom.change.from === '5' && strFrom.change.to === '50', strFrom);
  const mockEd = { stamp: 'm', groups: [{ index: 1, type: 'thread', name: '用户模块', numThreads: '10', rampUp: '2', loops: '1' }], assertions: [{ index: 0, name: '响应断言-状态码200', testField: 'resp_code', value: '200' }] };
  const mockChk = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 10, to: 20 }, mockEd);
  check('预览 mock 的字符串数值 editable 也能校验并归一', mockChk.usable === true && mockChk.change && mockChk.change.from === '10' && mockChk.change.to === '20', mockChk);

  const stale = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 10, to: 50 }, editable);
  check('from 与当前文件值对不上 → 不可应用，原因点明旧值', stale.usable === false && /旧值对不上/.test(stale.reason), stale);
  const assertStale = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '201', to: '202' }, editable);
  check('断言 from 对不上 → 不可应用', assertStale.usable === false && /旧值对不上/.test(assertStale.reason), assertStale);
  const noTarget = A.checkJmxEdit({ kind: 'thread', index: 9, name: '用户模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('index 指向不存在的对象 → 不可应用', noTarget.usable === false && /找不到/.test(noTarget.reason), noTarget);
  const wrongName = A.checkJmxEdit({ kind: 'thread', index: 1, name: '门店模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('name 与 editable 里该 index 的名字对不上 → 不可应用（防指错对象）', wrongName.usable === false && /名字对不上/.test(wrongName.reason), wrongName);
  const noName = A.checkJmxEdit({ kind: 'thread', index: 1, field: 'numThreads', from: 5, to: 50 }, editable);
  check('缺 name → 不可应用', noName.usable === false && /缺少目标名字/.test(noName.reason), noName);
  const wrongType = A.checkJmxEdit({ kind: 'thread', index: 1, type: 'setup', name: '用户模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('线程 type 对不上 → 不可应用', wrongType.usable === false && /类型对不上/.test(wrongType.reason), wrongType);
  const goodType = A.checkJmxEdit({ kind: 'thread', index: 1, type: 'thread', name: '用户模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('线程 type 对得上 → 可应用', goodType.usable === true, goodType);
  const nullLoop = A.checkJmxEdit({ kind: 'thread', index: 0, name: 'setUp 登录准备', field: 'loops', from: 1, to: 2 }, editable);
  check('目标字段在文件里为 null → 不可应用', nullLoop.usable === false && /没有这一项/.test(nullLoop.reason), nullLoop);
  const emptyAssert = A.checkJmxEdit({ kind: 'assertion', index: 1, name: '断言-返回体成功', field: 'value', from: 'x', to: 'y' }, editable);
  check('断言值在文件里为空 → 不可应用', emptyAssert.usable === false && /没有这一项/.test(emptyAssert.reason), emptyAssert);
  const badField = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'duration', from: 5, to: 50 }, editable);
  check('白名单外字段 → 不可应用', badField.usable === false && /白名单/.test(badField.reason), badField);
  const badKind = A.checkJmxEdit({ kind: 'plugin', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 50 }, editable);
  check('未知 kind → 不可应用', badKind.usable === false && /不支持的修改类型/.test(badKind.reason), badKind);
  const noEditable = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 50 }, null);
  check('没拿到 editable → 不可应用', noEditable.usable === false && /可编辑信息/.test(noEditable.reason), noEditable);
  const badTo = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 0 }, editable);
  check('新值越界（线程数 0）→ 不可应用', badTo.usable === false && /允许范围/.test(badTo.reason), badTo);
  const badTo2 = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 'abc' }, editable);
  check('新值不是整数 → 不可应用', badTo2.usable === false && /必须是整数/.test(badTo2.reason), badTo2);
  const sameTo = A.checkJmxEdit({ kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 5 }, editable);
  check('新值等于现值 → 不可应用（不需要改）', sameTo.usable === false && /一样/.test(sameTo.reason), sameTo);
  const maskTo = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '***' }, editable);
  check('新值是脱敏占位符（绕过解析器直接送进来）→ 不可应用', maskTo.usable === false && /脱敏占位符/.test(maskTo.reason), maskTo);
  const hostTo = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: 'host-7' }, editable);
  check('新值是 host-N → 不可应用', hostTo.usable === false && /脱敏占位符/.test(hostTo.reason), hostTo);
  const emptyTo = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '' }, editable);
  check('断言新值空 → 不可应用', emptyTo.usable === false && /不能为空/.test(emptyTo.reason), emptyTo);
  const ltTo = A.checkJmxEdit({ kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '<x>' }, editable);
  check('断言新值含 < → 不可应用', ltTo.usable === false && /不能包含/.test(ltTo.reason), ltTo);

  const issues = [
    { line: 1, problem: '可应用的线程数', fix: 'f', edit: { kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 50 } },
    { line: 2, problem: '只有文字', fix: '手动改' },
    { line: 3, problem: '旧值对不上', fix: 'f', edit: { kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 6, to: 50 } },
    { line: 4, problem: '可应用的断言', fix: 'f', edit: { kind: 'assertion', index: 0, name: '响应断言-状态码200', field: 'value', from: '200', to: '201' } },
    { line: 5, problem: '重复目标', fix: 'f', edit: { kind: 'thread', index: 1, name: '用户模块', field: 'numThreads', from: 5, to: 60 } }
  ];
  const rows = A.buildApplyRows(issues, editable);
  check('buildApplyRows 只给带 edit 的建议产生行（无 edit 的不出现）', rows.length === 4 && rows.map((r) => r.issueIndex).join(',') === '0,2,3,4', rows);
  check('buildApplyRows 的可用性：合法可应用，旧值对不上不可用，重复目标只第一条可用', rows[0].usable === true && rows[0].change.to === '50' && rows[1].usable === false && /旧值对不上/.test(rows[1].reason) && rows[2].usable === true && rows[2].change.kind === 'assertion' && rows[3].usable === false && /同一项目同一字段|同一目标/.test(rows[3].reason), rows);
  check('buildApplyRows 对非数组 / null 不炸', A.buildApplyRows(null, editable).length === 0 && A.buildApplyRows([], editable).length === 0);
}

/* ============================================================
 * 5. 与真实 jmx-writeback 联调：解析 → 校验 → 写回 → 读回
 * ============================================================ */
async function integration() {
  if (!A) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-ai-jmx-apply-'));
  const file = path.join(dir, 'ai-apply.jmx');
  const gen = generateJmx({
    apis: [{ data: { name: '登录', method: 'POST', url: 'https://t.example.com/api/login', headers: 'Content-Type: application/json', body: '{}', bodyType: 'json' } }],
    name: 'AI应用联调',
    threads: 5,
    rampUp: 1,
    loops: 1,
    rtLimit: 500
  });
  fs.writeFileSync(file, gen.xml, 'utf8');
  try {
    const beforeEd = wb.buildEditable(fs.readFileSync(file), fs.statSync(file));
    const tg = beforeEd.groups.find((g) => g.type === 'thread' && g.numThreads !== null) || beforeEd.groups[0];
    const as = beforeEd.assertions.find((a) => a.value !== '') || beforeEd.assertions[0];
    check('联调前置：生成的 jmx 有可编辑的线程组与断言', !!tg && typeof tg.numThreads === 'number' && !!as && !!as.value, { tg, as });
    if (!tg || !as) return;

    const reply = JSON.stringify([
      {
        line: 1,
        problem: '并发线程数偏小',
        fix: '把线程数调大',
        edit: { kind: 'thread', index: tg.index, name: tg.name, field: 'numThreads', from: tg.numThreads, to: tg.numThreads + 45 }
      },
      {
        line: 2,
        problem: '断言期望值可能写错',
        fix: '改成期望值',
        edit: { kind: 'assertion', index: as.index, name: as.name, field: 'value', from: as.value, to: '201' }
      },
      { line: 3, problem: '结构问题：建议换插件（不可应用）', fix: '手动改' }
    ]);
    const parsed = prompts.parseJmxReviewReply(reply, gen.xml.split(/\r?\n/).length);
    const rows = A.buildApplyRows(parsed.issues, beforeEd);
    check('联调：解析 + 渲染校验后两条可应用、第三条只读', parsed.issues.length === 3 && rows.length === 2 && rows.every((r) => r.usable === true), { issues: parsed.issues, rows });
    if (!rows.length || rows.some((r) => !r.usable)) return;
    const edits = rows.map((r) => {
      const c = r.change;
      const payload = { kind: c.kind, index: c.index, field: c.field, value: c.to };
      if (c.kind === 'thread') payload.type = tg.type;
      payload.name = c.kind === 'thread' ? tg.name : as.name;
      return payload;
    });
    const original = fs.readFileSync(file);
    const res = wb.writeback(file, beforeEd.stamp, edits);
    check('联调：真实 jmx-writeback 写回成功', res && res.ok === true, res);
    if (res && res.ok) {
      check('联调：返回 2 条 changes，from/to 是旧值→新值', Array.isArray(res.changes) && res.changes.length === 2 && res.changes.some((c) => c.kind === 'thread' && c.field === 'numThreads' && c.from === String(tg.numThreads) && c.to === String(tg.numThreads + 45)) && res.changes.some((c) => c.kind === 'assertion' && c.field === 'value' && c.from === as.value && c.to === '201'), res.changes);
      check('联调：同目录生成了备份，内容与写回前逐字节一致', typeof res.backup === 'string' && fs.existsSync(res.backup) && fs.readFileSync(res.backup).equals(original), res.backup);
      const afterEd = wb.buildEditable(fs.readFileSync(file), fs.statSync(file));
      const tg2 = afterEd.groups.find((g) => g.index === tg.index);
      const as2 = afterEd.assertions.find((a) => a.index === as.index);
      check('联调：读回文件，线程数与断言值已是新值', tg2 && tg2.numThreads === tg.numThreads + 45 && as2 && as2.value === '201', { tg2, as2 });
      const afterBuf = fs.readFileSync(file);
      check('联调：其它字节没被重排（写入后文件仍以原 XML 头开始）', afterBuf.subarray(0, 5).toString('utf8') === original.subarray(0, 5).toString('utf8'));
      const old = A.checkJmxEdit({ kind: 'thread', index: tg.index, name: tg.name, field: 'numThreads', from: tg.numThreads, to: tg.numThreads + 100 }, afterEd);
      check('联调：写回后旧提案的 from 对不上新 editable → 不可再次应用', old.usable === false && /旧值对不上/.test(old.reason), old);
      const staleRes = wb.writeback(file, beforeEd.stamp, edits);
      check('联调：旧 stamp 再写回 → STALE 且不写盘', staleRes.ok === false && staleRes.code === 'STALE', staleRes);
    }

    const curEd = wb.buildEditable(fs.readFileSync(file), fs.statSync(file));
    const bytesBeforeBad = fs.readFileSync(file);
    const listBefore = fs.readdirSync(dir).sort().join(',');
    for (const [label, value] of [['***', '***'], ['host-7', 'host-7'], ['带占位符的串', 'a***b']]) {
      const bad = wb.writeback(file, curEd.stamp, [{ kind: 'assertion', index: as.index, field: 'value', value }]);
      check('写回闸：断言值含脱敏占位符（' + label + '）→ BAD_VALUE 且不写盘', bad && bad.ok === false && bad.code === 'BAD_VALUE' && /脱敏占位符/.test(bad.message), bad);
    }
    check('写回闸：以上被拒后文件内容不变、目录里没有新增备份', fs.readFileSync(file).equals(bytesBeforeBad) && fs.readdirSync(dir).sort().join(',') === listBefore, fs.readdirSync(dir));
    const okRes = wb.writeback(file, curEd.stamp, [{ kind: 'assertion', index: as.index, field: 'value', value: '2xx' }]);
    check('写回闸：普通断言值（2xx）仍可正常写回（闸只拦占位符）', okRes && okRes.ok === true, okRes);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      /* 临时目录清不掉不影响结论 */
    }
  }
}

/* ============================================================
 * 6. 接线与边界（源码静态断言）
 * ============================================================ */
function wiring() {
  const ipc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-ai.js'), 'utf8');
  const panel = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ai', 'AiReviewPanel.tsx'), 'utf8');
  const page = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'JmxPage.tsx'), 'utf8');
  const scriptGen = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'ScriptGenPage.tsx'), 'utf8');
  const mock = fs.readFileSync(path.join(ROOT, 'src', 'mockApi.ts'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');

  const jmxHandler = (() => {
    const at = ipc.indexOf("handle('ai:reviewJmx'");
    if (at < 0) return '';
    const next = ipc.indexOf("handle('ai:reviewConfig'", at);
    return ipc.slice(at, next > at ? next : undefined);
  })();
  check('ipc-ai：reviewJmx 使用 parseJmxReviewReply（保留 edit）', /parseJmxReviewReply\(res\.content, maxLine\)/.test(jmxHandler) && !/parseReviewIssuesReply\(res\.content/.test(jmxHandler));
  check('ipc-ai：reviewIntent 仍用 parseReviewIssuesReply（invariant 不被 edit 污染）', /parseReviewIssuesReply\(res\.content, maxLine\)/.test(ipc));
  check('ipc-ai：reviewJmx 处理器仍然只读（不调 jmxWriteback / 不写文件 / 不写库）', jmxHandler.length > 500 && !/jmxWriteback|jmx-writeback|writeFileSync|saveRecord/.test(jmxHandler));
  check('preload：aiReviewJmx 仍是同一通道调用（没新开通道）', /aiReviewJmx:\s*\(payload\)\s*=>\s*invoke\('ai:reviewJmx',\s*payload\)/.test(preload));
  check('preload 注释说明 edit 可选与写回仍走 jmxWriteback', /edit\?/.test(preload) && /写回由界面在你勾选确认后调 jmxWriteback/.test(preload));

  check('AiReviewPanel 引入 Checkbox 与 jmxApply 的 buildApplyRows', /import\s*\{\s*Button,\s*Checkbox\s*\}\s*from\s*'antd'/.test(panel) && /import\s*\{\s*buildApplyRows,[^}]*\}\s*from\s*'\.\/jmxApply'/.test(panel));
  check('AiReviewPanel 接受 editable / onApplyEdits 两个可选 props', /editable\?:\s*any/.test(panel) && /onApplyEdits\?:\s*\(changes:\s*JmxAiChange\[\]\)/.test(panel));
  check('AiReviewPanel 只勾选 usable 的行，默认不勾选（sel 初始空数组）', /const \[sel, setSel\] = useState<number\[\]>\(\[\]\)/.test(panel) && /if \(!row \|\| !row\.usable \|\| applying\) return;/.test(panel));
  check('AiReviewPanel 行内有勾选框与「应用后：before → after」', /<Checkbox[\s\S]{0,320}className="ai-review-apply-check"/.test(panel) && /应用后：\{row\.label\}/.test(panel));
  check('AiReviewPanel 文案：应用所选（N 项）', /应用所选（' \+ pickedRows\.length \+ ' 项）/.test(panel));
  check('AiReviewPanel 有页内确认条与确认写回 / 取消按钮、默认不勾选提示', /className="ai-review-apply-confirm"/.test(panel) && /确认写回/.test(panel) && /默认不勾选；只应用你勾选的条目/.test(panel));
  check('AiReviewPanel 只通过 props.onApplyEdits 写回（自己不调 api.jmxWriteback / 不发请求 / 不写库）', /await props\.onApplyEdits\(changes\)/.test(panel) && !/api\.jmxWriteback/.test(panel) && !/\bfetch\s*\(|window\.api|platform\/api/.test(panel) && !/saveRecord|\brecords:/.test(panel));
  check('AiReviewPanel 仍不弹 Modal、不用 useCallback', !/\bModal\b/.test(panel) && !/useCallback/.test(panel));
  check('AiReviewPanel 成功写回后清空 sel / confirming / result，等页面重载详情', /setConfirming\(false\);\s*setSel\(\[\]\);\s*setResult\(null\);/.test(panel));
  check('AiReviewPanel 失败保留勾选并展示错误（applyFail）', /setApplyFail\(\{\s*code:/.test(panel) && /写回没成功（\{applyFail\.code\}）/.test(panel) && /applyFail\.code === 'STALE'/.test(panel));
  check('AiReviewPanel 意图审查仍无应用入口（canApply 仅 jmx）', /const canApply = variant === 'jmx' && !!props\.editable && typeof props\.onApplyEdits === 'function';/.test(panel));

  check('JmxPage 传 editable={info.editable} 与 onApplyEdits={applyAiEdits}', /<AiReviewPanel\s+variant="jmx"\s+xml=\{String\(info\.xml\)\}\s+fileName=\{detail\.file\}\s+editable=\{info\.editable\}\s+onApplyEdits=\{applyAiEdits\}/.test(page));
  check('JmxPage：applyAiEdits 复用 doWriteback（不另写一套写回）', /const applyAiEdits = async \(changes: EditChange\[\]\) => \{[\s\S]{0,400}return doWriteback\(changes\);/.test(page));
  check('JmxPage：doWriteback 仍走 api.jmxWriteback + stamp，并返回 ok/code/message', /api\.jmxWriteback\(\{\s*file: detail\.fullPath,\s*stamp: editSource\.stamp,/.test(page) && /return \{ ok: true \};/.test(page) && /return \{ ok: false, \.\.\.fail \};/.test(page) && /code: 'NO_TARGET'/.test(page));
  check('JmxPage：写回成功仍重新 loadInfo / 同步列表', /await loadInfo\(detail\.fullPath\);\s*return \{ ok: true \};/.test(page));

  check('ScriptGenPage 仍是纯只读调用（没传 editable / onApplyEdits）', /<AiReviewPanel variant="jmx" xml=\{jmxCode\} fileName=\{jmxFile\} \/>/.test(scriptGen) && !/AiReviewPanel[^>]*onApplyEdits/.test(scriptGen));

  check('mockApi：aiReviewJmx 示例带一条 thread edit，且 from 来自当前 jmxEditable（预览可应用）', /issues,\s*meta:/.test(mock) && /edit:\s*\{\s*kind:\s*'thread',\s*index:\s*Number\(tg\.index\),\s*name:\s*String\(tg\.name\),\s*field:\s*'numThreads',\s*from:\s*curN,\s*to:\s*curN \+ 10\s*\}/.test(mock));
  check('mockApi：jmxWriteback 没有因为本次改动放宽（仍是内存模拟同一形状）', /jmxWriteback:\s*async \(payload\?: any\) => \{/.test(mock));

  const styles = fs.readFileSync(path.join(ROOT, 'src', 'styles', '05-features.css'), 'utf8');
  check('样式片段定义了应用区的类（勾选 / before→after / 确认条）', /\.ai-review-apply-check\s*\{/.test(styles) && /\.ai-review-apply-diff\s*\{/.test(styles) && /\.ai-review-apply-confirm\s*\{/.test(styles));
  const aggregated = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
  check('src/styles.css 已重建包含新样式（不是只改了片段）', aggregated.indexOf('.ai-review-apply-confirm') >= 0);
}

(async () => {
  await integration();
  wiring();
  const failed = results.filter((r) => !r.ok);
  console.log('===== AI 建议应用首批（JMX）=====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
  console.log((results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
