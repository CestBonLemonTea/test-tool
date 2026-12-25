/*
 * 批 B：回归对比（Run Diff）测试套件
 *
 * 三块证据：
 *   1. shared/reportDiff.js 纯函数直测 —— 全部分类口径（新增失败/已修复/仍失败/新增通过/消失）、
 *      key 用 fullName、broken 算失败、skipped/unknown 规则、空输入、只有一边有、重复 key、输出体积；
 *   2. electron/ipc/ipc-allure.js 的 allure:flaky **真实 handler** —— 用假 deps 注册后拿临时
 *      allure-results 目录直接调：返回仍带老字段 flaky/runs/errors，且 diff 按执行时间取最早 vs 最新；
 *   3. 源码级断言 —— ReportPage 真的展示四个数、分组、建缺陷走 api.saveRecord(collection:'bugs')、
 *      样式片段存在且已进聚合文件。
 *
 * 零依赖：node:assert + 手写 check，末行打印 `X passed, Y failed, 0 skipped`（run-unit 靠它判分）。
 * 跑法：node scripts/test-report-diff.cjs
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { diffReports, classOf } = require('../shared/reportDiff.js');
const ipcAllure = require('../electron/ipc/ipc-allure.js');

/* ============================================================
 * 1. 纯函数：全部分类
 * ============================================================ */
checkFn('全部分类：newFail / fixed / stillFail / newPass / disappeared 各归各桶', () => {
  const oldTests = [
    { fullName: 'suite.login', name: '登录', status: 'passed' },
    { fullName: 'suite.pay', name: '支付', status: 'failed' },
    { fullName: 'suite.search', name: '搜索', status: 'broken' },
    { fullName: 'suite.stable', name: '稳定通过', status: 'passed' },
    { fullName: 'suite.legacy', name: '老用例', status: 'passed' },
    { fullName: 'suite.wasBroken', name: '原来异常', status: 'broken' }
  ];
  const newTests = [
    { fullName: 'suite.login', name: '登录', status: 'failed' },
    { fullName: 'suite.pay', name: '支付', status: 'passed' },
    { fullName: 'suite.search', name: '搜索', status: 'failed' },
    { fullName: 'suite.stable', name: '稳定通过', status: 'passed' },
    { fullName: 'suite.wasBroken', name: '原来异常', status: 'passed' },
    { fullName: 'suite.freshPass', name: '新通过的', status: 'passed' },
    { fullName: 'suite.freshFail', name: '新挂的', status: 'broken' }
  ];
  const d = diffReports(oldTests, newTests);
  assert.strictEqual(d.ok, true);
  assert.deepStrictEqual(d.summary, { newFail: 2, fixed: 2, stillFail: 1, newPass: 1, disappeared: 1 });
  assert.deepStrictEqual(d.newFail.map((x) => x.key).sort(), ['suite.freshFail', 'suite.login']);
  assert.deepStrictEqual(d.fixed.map((x) => x.key).sort(), ['suite.pay', 'suite.wasBroken']);
  assert.deepStrictEqual(d.stillFail.map((x) => x.key), ['suite.search']);
  assert.deepStrictEqual(d.newPass.map((x) => x.key), ['suite.freshPass']);
  assert.deepStrictEqual(d.disappeared.map((x) => x.key), ['suite.legacy']);
  // 稳定通过的既不在红桶也不在绿桶
  const all = [].concat(d.newFail, d.fixed, d.stillFail, d.newPass, d.disappeared).map((x) => x.key);
  assert.ok(!all.includes('suite.stable'));
});

checkFn('item 带 { key, name, status, oldStatus }，status/oldStatus 是原始状态', () => {
  const d = diffReports(
    [
      { fullName: 'a', name: 'A', status: 'passed' },
      { fullName: 'b', name: 'B', status: 'failed' },
      { fullName: 'c', name: 'C', status: 'broken' },
      { fullName: 'gone', name: 'Gone', status: 'skipped' }
    ],
    [
      { fullName: 'a', name: 'A', status: 'broken' },
      { fullName: 'b', name: 'B', status: 'passed' },
      { fullName: 'c', name: 'C', status: 'failed' },
      { fullName: 'np', name: 'NP', status: 'passed' }
    ]
  );
  const nf = d.newFail.find((x) => x.key === 'a');
  assert.strictEqual(nf.name, 'A');
  assert.strictEqual(nf.status, 'broken');
  assert.strictEqual(nf.oldStatus, 'passed');
  const absent = d.newFail.find((x) => x.key === 'np');
  assert.strictEqual(absent, undefined); // np 是 passed，不该进 newFail
  const fresh = d.newPass.find((x) => x.key === 'np');
  assert.strictEqual(fresh.oldStatus, ''); // 基准里没有 → 空串
  assert.strictEqual(fresh.status, 'passed');
  const fx = d.fixed.find((x) => x.key === 'b');
  assert.strictEqual(fx.oldStatus, 'failed');
  assert.strictEqual(fx.status, 'passed');
  const sf = d.stillFail.find((x) => x.key === 'c');
  assert.strictEqual(sf.oldStatus, 'broken');
  assert.strictEqual(sf.status, 'failed');
  const gone = d.disappeared.find((x) => x.key === 'gone');
  assert.strictEqual(gone.status, ''); // 本次没有 → 空串
  assert.strictEqual(gone.oldStatus, 'skipped');
});

/* ============================================================
 * 2. 纯函数：key 口径 / broken / skipped / unknown
 * ============================================================ */
checkFn('key 用 fullName；没有 fullName 才退回 name', () => {
  const d = diffReports(
    [
      { fullName: 'pkg.Class.methodA', name: '同名用例', status: 'passed' },
      { name: '只有 name 的用例', status: 'passed' }
    ],
    [
      { fullName: 'pkg.Class.methodA', name: '改名了但 fullName 没变', status: 'failed' },
      { name: '只有 name 的用例', status: 'failed' }
    ]
  );
  assert.strictEqual(d.summary.newFail, 2);
  assert.deepStrictEqual(d.newFail.map((x) => x.key).sort(), ['pkg.Class.methodA', '只有 name 的用例']);
});

checkFn('fullName 相同但 name 改了：仍按同一个 key 配对（不会当成消失+新增）', () => {
  const d = diffReports(
    [{ fullName: 'pkg.T.case1', name: '旧标题', status: 'failed' }],
    [{ fullName: 'pkg.T.case1', name: '新标题', status: 'failed' }]
  );
  assert.strictEqual(d.summary.stillFail, 1);
  assert.strictEqual(d.summary.disappeared, 0);
  assert.strictEqual(d.summary.newFail, 0);
  assert.strictEqual(d.stillFail[0].key, 'pkg.T.case1');
});

checkFn('fullName 为空串时退回 name', () => {
  const d = diffReports([{ fullName: '', name: '空fullName', status: 'passed' }], [{ fullName: '', name: '空fullName', status: 'failed' }]);
  assert.strictEqual(d.summary.newFail, 1);
  assert.strictEqual(d.newFail[0].key, '空fullName');
});

checkFn('broken 算失败：passed→broken 是新增失败，broken→broken 是仍失败，broken→passed 是已修复', () => {
  const d = diffReports(
    [
      { fullName: 'p2b', name: 'p2b', status: 'passed' },
      { fullName: 'b2b', name: 'b2b', status: 'broken' },
      { fullName: 'b2p', name: 'b2p', status: 'broken' }
    ],
    [
      { fullName: 'p2b', name: 'p2b', status: 'broken' },
      { fullName: 'b2b', name: 'b2b', status: 'broken' },
      { fullName: 'b2p', name: 'b2p', status: 'passed' }
    ]
  );
  assert.ok(d.newFail.some((x) => x.key === 'p2b'));
  assert.ok(d.stillFail.some((x) => x.key === 'b2b'));
  assert.ok(d.fixed.some((x) => x.key === 'b2p'));
  assert.strictEqual(d.fixed.find((x) => x.key === 'b2p').oldStatus, 'broken');
  assert.strictEqual(d.summary.fixed, 1);
  // 基准 broken、本次干脆没跑（消失）：不算修复，归 disappeared
  const d2 = diffReports([{ fullName: 'x', name: 'x', status: 'broken' }], []);
  assert.strictEqual(d2.summary.fixed, 0);
  assert.strictEqual(d2.summary.disappeared, 1);
});

checkFn('classOf：failed/broken→fail，passed→pass，skipped/unknown/空/乱写→other', () => {
  assert.strictEqual(classOf('failed'), 'fail');
  assert.strictEqual(classOf('BROKEN'), 'fail');
  assert.strictEqual(classOf('passed'), 'pass');
  assert.strictEqual(classOf('skipped'), 'other');
  assert.strictEqual(classOf('unknown'), 'other');
  assert.strictEqual(classOf(''), 'other');
  assert.strictEqual(classOf(undefined), 'other');
  assert.strictEqual(classOf('weird'), 'other');
});

checkFn('skipped / unknown 不算失败也不算通过：各种组合都不进红/绿桶', () => {
  const d = diffReports(
    [
      { fullName: 'p2s', name: 'p2s', status: 'passed' },
      { fullName: 's2p', name: 's2p', status: 'skipped' },
      { fullName: 'u2p', name: 'u2p', status: 'unknown' },
      { fullName: 'f2s', name: 'f2s', status: 'failed' },
      { fullName: 'f2u', name: 'f2u', status: 'failed' },
      { fullName: 's2s', name: 's2s', status: 'skipped' },
      { fullName: 's2f', name: 's2f', status: 'skipped' },
      { fullName: 'u2b', name: 'u2b', status: 'unknown' }
    ],
    [
      { fullName: 'p2s', name: 'p2s', status: 'skipped' },
      { fullName: 's2p', name: 's2p', status: 'passed' },
      { fullName: 'u2p', name: 'u2p', status: 'passed' },
      { fullName: 'f2s', name: 'f2s', status: 'skipped' },
      { fullName: 'f2u', name: 'f2u', status: 'unknown' },
      { fullName: 's2s', name: 's2s', status: 'skipped' },
      { fullName: 's2f', name: 's2f', status: 'failed' },
      { fullName: 'u2b', name: 'u2b', status: 'broken' },
      { fullName: 'newSkip', name: 'newSkip', status: 'skipped' },
      { fullName: 'newUnknown', name: 'newUnknown', status: 'unknown' }
    ]
  );
  const inBuckets = (k) =>
    [].concat(d.newFail, d.fixed, d.stillFail, d.newPass, d.disappeared).some((x) => x.key === k);
  // 不进任何桶的：通过/其他 → skipped/unknown、skipped/unknown → 通过、双 skipped、全新 skipped/unknown
  for (const k of ['p2s', 's2p', 'u2p', 'f2s', 'f2u', 's2s', 'newSkip', 'newUnknown']) {
    assert.ok(!inBuckets(k), k + ' 不应进任何桶');
  }
  // 唯一例外：基准不是失败（skipped/unknown）、本次真的失败了 → 属于「新增失败」
  assert.ok(d.newFail.some((x) => x.key === 's2f'));
  assert.ok(d.newFail.some((x) => x.key === 'u2b'));
  assert.strictEqual(d.summary.newFail, 2);
  assert.strictEqual(d.summary.fixed, 0);
  assert.strictEqual(d.summary.stillFail, 0);
  assert.strictEqual(d.summary.newPass, 0);
  assert.strictEqual(d.summary.disappeared, 0);
});

checkFn('newPass 只在基准里没有这个 key 时出现（基准通过的不算新增通过）', () => {
  const d = diffReports(
    [{ fullName: 'oldPass', name: 'oldPass', status: 'passed' }],
    [
      { fullName: 'oldPass', name: 'oldPass', status: 'passed' },
      { fullName: 'brandNew', name: 'brandNew', status: 'passed' }
    ]
  );
  assert.deepStrictEqual(d.newPass.map((x) => x.key), ['brandNew']);
  assert.strictEqual(d.summary.newPass, 1);
});

checkFn('disappeared：基准有、本次没有（不管基准是什么状态）', () => {
  const d = diffReports(
    [
      { fullName: 'gonePass', name: 'gonePass', status: 'passed' },
      { fullName: 'goneFail', name: 'goneFail', status: 'failed' },
      { fullName: 'goneSkip', name: 'goneSkip', status: 'skipped' }
    ],
    []
  );
  assert.deepStrictEqual(d.disappeared.map((x) => x.key).sort(), ['goneFail', 'gonePass', 'goneSkip']);
  assert.strictEqual(d.summary.disappeared, 3);
  assert.strictEqual(d.summary.fixed, 0); // 消失 ≠ 修复
  assert.strictEqual(d.summary.newFail, 0);
});

/* ============================================================
 * 3. 纯函数：空输入 / 只有一边 / 异常输入 / 重复 key / 排序 / 体积
 * ============================================================ */
checkFn('空输入：两边都空 → ok:true、全 0、各桶空数组、stats 全 0', () => {
  const d = diffReports([], []);
  assert.strictEqual(d.ok, true);
  assert.deepStrictEqual(d.summary, { newFail: 0, fixed: 0, stillFail: 0, newPass: 0, disappeared: 0 });
  for (const k of ['newFail', 'fixed', 'stillFail', 'newPass', 'disappeared']) assert.deepStrictEqual(d[k], []);
  assert.strictEqual(d.oldStats.total, 0);
  assert.strictEqual(d.newStats.total, 0);
});

checkFn('非数组 / null / undefined 当作空列表，不抛', () => {
  for (const bad of [null, undefined, {}, 'x', 42]) {
    const d = diffReports(bad, bad);
    assert.strictEqual(d.ok, true);
    assert.deepStrictEqual(d.summary, { newFail: 0, fixed: 0, stillFail: 0, newPass: 0, disappeared: 0 });
  }
  const onlyNew = diffReports(null, [{ fullName: 'n', name: 'n', status: 'failed' }]);
  assert.strictEqual(onlyNew.summary.newFail, 1);
  const onlyOld = diffReports([{ fullName: 'o', name: 'o', status: 'failed' }], undefined);
  assert.strictEqual(onlyOld.summary.disappeared, 1);
});

checkFn('只有基准有：全部 disappeared，其余桶为空', () => {
  const d = diffReports(
    [
      { fullName: 'a', name: 'a', status: 'passed' },
      { fullName: 'b', name: 'b', status: 'failed' }
    ],
    []
  );
  assert.strictEqual(d.summary.disappeared, 2);
  assert.strictEqual(d.summary.newFail + d.summary.fixed + d.summary.stillFail + d.summary.newPass, 0);
  assert.strictEqual(d.oldStats.total, 2);
  assert.strictEqual(d.newStats.total, 0);
});

checkFn('只有本次有：失败的进 newFail（oldStatus 为空），通过的进 newPass，skipped 不进桶', () => {
  const d = diffReports(
    [],
    [
      { fullName: 'f', name: 'f', status: 'failed' },
      { fullName: 'b', name: 'b', status: 'broken' },
      { fullName: 'p', name: 'p', status: 'passed' },
      { fullName: 's', name: 's', status: 'skipped' }
    ]
  );
  assert.deepStrictEqual(d.newFail.map((x) => x.key).sort(), ['b', 'f']);
  assert.ok(d.newFail.every((x) => x.oldStatus === ''));
  assert.deepStrictEqual(d.newPass.map((x) => x.key), ['p']);
  assert.strictEqual(d.summary.disappeared, 0);
  assert.strictEqual(d.summary.fixed + d.summary.stillFail, 0);
});

checkFn('没有 key 的条目（fullName/name 都空）被忽略', () => {
  const d = diffReports(
    [
      { fullName: '', name: '', status: 'failed' },
      { status: 'passed' }
    ],
    [{ fullName: '', name: '', status: 'passed' }]
  );
  assert.strictEqual(d.summary.newFail + d.summary.fixed + d.summary.stillFail + d.summary.newPass + d.summary.disappeared, 0);
});

checkFn('同一份报告里同 key 多条（重试）：取最严重状态（失败 > 通过 > 其他）', () => {
  // 基准：先挂后过（重试后过了）→ 基准按失败算；本次：过 → fixed
  const oldRetry = [
    { fullName: 'r1', name: 'r1', status: 'failed' },
    { fullName: 'r1', name: 'r1', status: 'passed' }
  ];
  const d1 = diffReports(oldRetry, [{ fullName: 'r1', name: 'r1', status: 'passed' }]);
  assert.strictEqual(d1.summary.fixed, 1);
  assert.strictEqual(d1.fixed[0].oldStatus, 'failed');
  // 本次：先过后挂 → 本次按失败算；基准通过 → newFail
  const d2 = diffReports([{ fullName: 'r2', name: 'r2', status: 'passed' }], [
    { fullName: 'r2', name: 'r2', status: 'passed' },
    { fullName: 'r2', name: 'r2', status: 'broken' }
  ]);
  assert.strictEqual(d2.summary.newFail, 1);
  assert.strictEqual(d2.newFail[0].status, 'broken');
  // 本次：failed + skipped → 仍是失败（失败优先于其他）
  const d3 = diffReports([{ fullName: 'r3', name: 'r3', status: 'passed' }], [
    { fullName: 'r3', name: 'r3', status: 'skipped' },
    { fullName: 'r3', name: 'r3', status: 'failed' }
  ]);
  assert.strictEqual(d3.summary.newFail, 1);
  // 统计数仍按原始条目计数（与 allure.summarize 对齐）
  assert.strictEqual(d1.oldStats.total, 2);
  assert.strictEqual(d1.oldStats.failed, 1);
  assert.strictEqual(d1.oldStats.passed, 1);
});

checkFn('排序稳定：桶内按 key 码点升序，不依赖输入顺序', () => {
  const mk = (names) => names.map((n) => ({ fullName: n, name: n, status: 'failed' }));
  const a = diffReports([], mk(['z', 'a', 'm', 'B', 'a2']));
  const b = diffReports([], mk(['a2', 'B', 'm', 'z', 'a']));
  assert.deepStrictEqual(a.newFail.map((x) => x.key), ['B', 'a', 'a2', 'm', 'z']);
  assert.deepStrictEqual(a.newFail.map((x) => x.key), b.newFail.map((x) => x.key));
});

checkFn('stats：oldStats/newStats 按原始状态计数（broken 单列，total=原始条目数）', () => {
  const d = diffReports(
    [
      { fullName: 'a', name: 'a', status: 'passed' },
      { fullName: 'b', name: 'b', status: 'failed' },
      { fullName: 'c', name: 'c', status: 'broken' },
      { fullName: 'd', name: 'd', status: 'skipped' },
      { fullName: 'e', name: 'e', status: 'unknown' }
    ],
    [{ fullName: 'a', name: 'a', status: 'passed' }]
  );
  assert.deepStrictEqual(d.oldStats, { total: 5, passed: 1, failed: 1, broken: 1, skipped: 1, unknown: 1 });
  assert.deepStrictEqual(d.newStats, { total: 1, passed: 1, failed: 0, broken: 0, skipped: 0, unknown: 0 });
});

checkFn('输出不含整份 tests 明细（体积小、只有摘要字段）', () => {
  const heavy = {
    fullName: 'pkg.T.big',
    name: '大用例',
    status: 'failed',
    suite: '回归',
    trace: 'x'.repeat(20000),
    message: 'boom',
    attachments: [{ name: 'screenshot', source: 'a.png', type: 'image/png' }],
    steps: [{ name: 'step', status: 'failed', steps: [] }],
    duration: 123
  };
  const d = diffReports([{ ...heavy, status: 'passed' }], [heavy]);
  const s = JSON.stringify(d);
  assert.ok(s.length < 800, 'diff 输出过大：' + s.length);
  assert.ok(!/trace|attachments|steps|screenshot|boom/.test(s), '摘要里漏了大字段');
  assert.deepStrictEqual(Object.keys(d.newFail[0]).sort(), ['key', 'name', 'oldStatus', 'status', 'suite']);
  assert.strictEqual(d.newFail[0].suite, '回归');
  assert.strictEqual(d.newFail[0].name, '大用例');
});

/* ============================================================
 * 4. IPC：allure:flaky 真实 handler（假 deps + 临时 allure-results）
 * ============================================================ */
const tmp = path.join(os.tmpdir(), 'tt-report-diff-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });

const handlers = {};
ipcAllure.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  assertUnlocked: () => {},
  // 只模拟一种拒绝：路径里带 outside 的一律 OUTSIDE_ROOT（其余放行）
  assertReadablePath: (p) => (String(p).includes('outside') ? { ok: false, code: 'OUTSIDE_ROOT', message: '越界' } : null),
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  getWindow: () => null,
  getSettings: () => ({}),
  store: {}
});

const callFlaky = (payload) => handlers['allure:flaky']({}, payload);

/** 在 dir 里写一份 allure-result-json */
function writeResult(dir, t, start, stop, idx) {
  fs.mkdirSync(dir, { recursive: true });
  const uuid = 'u' + idx;
  const body = {
    uuid,
    name: t.name,
    fullName: t.fullName,
    status: t.status,
    start,
    stop,
    statusDetails: { message: 'm', trace: 't' },
    labels: []
  };
  fs.writeFileSync(path.join(dir, uuid + '-result.json'), JSON.stringify(body), 'utf8');
}
function makeReport(dir, baseTime, list) {
  list.forEach((t, i) => writeResult(dir, t, baseTime + i, baseTime + i + 10, dir.length + '_' + baseTime + '_' + i));
}

(async () => {
  try {
    check('handler：注册了 allure:flaky', typeof handlers['allure:flaky'] === 'function');

    // 基准（较早，t≈1000）与本次（较新，t≈5000）
    const dOld = path.join(tmp, 'run-old');
    const dNew = path.join(tmp, 'run-new');
    makeReport(dOld, 1000, [
      { fullName: 's.A', name: 'A登录', status: 'passed' },
      { fullName: 's.B', name: 'B支付', status: 'failed' },
      { fullName: 's.C', name: 'C搜索', status: 'broken' },
      { fullName: 's.D', name: 'D稳定', status: 'passed' },
      { fullName: 's.E', name: 'E跳过', status: 'skipped' },
      { fullName: 's.F', name: 'F消失', status: 'passed' }
    ]);
    makeReport(dNew, 5000, [
      { fullName: 's.A', name: 'A登录', status: 'failed' },
      { fullName: 's.B', name: 'B支付', status: 'passed' },
      { fullName: 's.C', name: 'C搜索', status: 'broken' },
      { fullName: 's.D', name: 'D稳定', status: 'passed' },
      { fullName: 's.E', name: 'E跳过', status: 'passed' },
      { fullName: 's.H', name: 'H新通过', status: 'passed' },
      { fullName: 's.I', name: 'I新挂', status: 'broken' }
    ]);

    const r1 = await callFlaky({ dirs: [dOld, dNew] });
    check('handler：两份目录 ok:true、runs=2', r1 && r1.ok === true && r1.runs === 2, JSON.stringify(r1 && { ok: r1.ok, runs: r1.runs }));
    check('handler：老字段 flaky 仍在（A、B 过/挂交替 → 2 条，history 各 2 条）', Array.isArray(r1.flaky) && r1.flaky.length === 2 && r1.flaky.every((f) => Array.isArray(f.history) && f.history.length === 2), JSON.stringify(r1.flaky));
    check('handler：老字段 errors 仍是空数组', Array.isArray(r1.errors) && r1.errors.length === 0, r1.errors);
    check('handler：返回带 diff 字段', !!r1.diff && r1.diff.ok === true, r1.diff);
    check('handler：diff 分类正确（newFail=2/fixed=1/stillFail=1/newPass=1/disappeared=1）', !!r1.diff && r1.diff.summary.newFail === 2 && r1.diff.summary.fixed === 1 && r1.diff.summary.stillFail === 1 && r1.diff.summary.newPass === 1 && r1.diff.summary.disappeared === 1, r1.diff && r1.diff.summary);
    check('handler：diff.newFail 是 A登录 + I新挂', !!r1.diff && r1.diff.newFail.map((x) => x.key).join(',') === 's.A,s.I', r1.diff && r1.diff.newFail);
    check('handler：diff 附带 oldDir/newDir（基准=较早那份）', !!r1.diff && r1.diff.oldDir === dOld && r1.diff.newDir === dNew, r1.diff && [r1.diff.oldDir, r1.diff.newDir]);
    check('handler：diff 带两份统计 oldStats/newStats', !!r1.diff && r1.diff.oldStats.total === 6 && r1.diff.newStats.total === 7 && r1.diff.oldStats.passed === 3 && r1.diff.newStats.passed === 4, r1.diff && [r1.diff.oldStats, r1.diff.newStats]);

    // 传参顺序反过来：handler 仍按报告执行时间取最早当基准、最新当本次
    const rRev = await callFlaky({ dirs: [dNew, dOld] });
    check('handler：dirs 倒序传入时，仍按执行时间把较早的当基准', !!rRev.diff && rRev.diff.oldDir === dOld && rRev.diff.newDir === dNew && rRev.diff.summary.newFail === 2 && rRev.diff.summary.fixed === 1, rRev.diff && [rRev.diff.oldDir, rRev.diff.newDir, rRev.diff.summary]);

    // 3 份目录：取最早 vs 最新（中间那份不参与对比）
    const dMid = path.join(tmp, 'run-mid');
    makeReport(dMid, 3000, [{ fullName: 's.M', name: 'M中间', status: 'failed' }]);
    const r3 = await callFlaky({ dirs: [dMid, dNew, dOld] });
    check('handler：>2 份目录取最早 vs 最新（oldDir=dOld/newDir=dNew，中间那份不计入 diff）', !!r3.diff && r3.diff.oldDir === dOld && r3.diff.newDir === dNew && r3.diff.summary.disappeared === 1 && r3.diff.newFail.length === 2 && r3.runs === 3, r3.diff && [r3.diff.oldDir, r3.diff.newDir, r3.diff.summary]);
    check('handler：>2 份时 flaky 仍按全部 runs 算（含中间那份）', Array.isArray(r3.flaky) && r3.runs === 3, r3.flaky);

    // 只有 1 份：diff 为 null，老行为不变
    const rOne = await callFlaky({ dirs: [dOld] });
    check('handler：单份目录 → 不产出 diff（null），runs=1、flaky 照旧', rOne && rOne.ok === true && rOne.runs === 1 && rOne.diff === null && Array.isArray(rOne.flaky), rOne && { runs: rOne.runs, diff: rOne.diff });

    // 2 份里 1 份坏目录：runs=1、errors 有记录、diff 为 null
    const dBad = path.join(tmp, 'not-allure');
    fs.mkdirSync(dBad, { recursive: true });
    const rBad = await callFlaky({ dirs: [dOld, dBad] });
    check('handler：两份里只有 1 份解析成功 → diff 为 null、errors 记下坏目录', rBad && rBad.ok === true && rBad.runs === 1 && rBad.diff === null && rBad.errors.length === 1 && rBad.errors[0].dir === dBad, rBad && { runs: rBad.runs, diff: rBad.diff, errors: rBad.errors });

    // 空列表 / 越界路径：老错误契约不变，diff 为 null
    const rEmpty = await callFlaky({ dirs: [] });
    check('handler：空目录列表 → ok:false、flaky:[]、diff:null', rEmpty && rEmpty.ok === false && Array.isArray(rEmpty.flaky) && rEmpty.diff === null, rEmpty);
    const rOut = await callFlaky({ dirs: [path.join(tmp, 'outside-x'), dOld] });
    check('handler：越界目录整单拒绝（OUTSIDE_ROOT、flaky:[]、diff:null）', rOut && rOut.ok === false && rOut.code === 'OUTSIDE_ROOT' && Array.isArray(rOut.flaky) && rOut.diff === null, rOut);
  } catch (e) {
    check('handler 测试执行不崩', false, e && e.stack ? e.stack : e);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {
      /* 临时目录删不掉不影响结论 */
    }
  }

  /* ============================================================
   * 5. 源码级断言：ipc / 页面 / 样式
   * ============================================================ */
  const ipcSrc = read('electron/ipc/ipc-allure.js');
  check('ipc 源码：require 了 shared/reportDiff', /require\('\.\.\/\.\.\/shared\/reportDiff'\)/.test(ipcSrc), 'no require');
  check('ipc 源码：allure:flaky 里调 diffReports(base.tests, cur.tests)', /diffReports\(base\.tests,\s*cur\.tests\)/.test(ipcSrc), 'diffReports not called');
  check('ipc 源码：返回对象里带 diff 字段', /flaky:\s*allure\.trackFlaky\(runs\),\s*errors,\s*diff\s*\n/.test(ipcSrc), 'diff not returned');
  check('ipc 源码：至少 2 份解析成功才算 diff（有 parsed.length >= 2 判据）', /parsed\.length >= 2/.test(ipcSrc), 'no >=2 guard');
  check('ipc 源码：trackFlaky(runs) 原样保留', /flaky:\s*allure\.trackFlaky\(runs\)/.test(ipcSrc), 'trackFlaky changed');
  check('ipc 源码：按用例最大 stop 取报告时间', /Math\.max\(m,\s*Number\(t\.stop\) \|\| 0\)/.test(ipcSrc), 'no report time');

  const page = read('src/pages/ReportPage.tsx');
  const pageCode = page.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  check('页面：有 DiffResult / DiffItem 类型', /type DiffResult = \{/.test(page) && /type DiffItem = \{/.test(page), 'no diff types');
  check('页面：doFlaky 里把 res.diff 存进状态', /setDiff\(res\.diff \|\| null\)/.test(page), 'res.diff not stored');
  check('页面：仍走 api.allureFlaky(picked)（没另开 IPC）', /api\.allureFlaky\(picked\)/.test(page), 'no allureFlaky call');
  check('页面：原有 flaky 列表还在（.flaky-row / .flaky-history / flaky-dot）', /className="flaky-row"/.test(page) && /className="flaky-history"/.test(page) && /className="flaky-dot"/.test(page), 'flaky list removed');
  check('页面：原有「不稳定」Tag 还在', /<Tag color="orange">不稳定<\/Tag>/.test(page), 'flaky tag removed');
  check('页面：视图仍是 view === \'flaky\'（没另造入口）', /view === 'flaky'/.test(page), 'flaky view gone');
  check('页面：基准 / 本次两张卡', /tag="基准"/.test(page) && /tag="本次"/.test(page) && (page.match(/<DiffReportCard/g) || []).length === 2, 'cards missing');
  check('页面：卡片显示总数 / 通过 / 失败数', /总数 <b>\{st\.total\}<\/b>/.test(page) && /通过 <b>\{st\.passed\}<\/b>/.test(page) && /失败 <b>\{fail\}<\/b>/.test(page), 'stats missing');
  check('页面：失败数 = failed + broken', /\(st\.failed \|\| 0\) \+ \(st\.broken \|\| 0\)/.test(page), 'fail not failed+broken');
  check('页面：四个数展示（+N 新增失败 / N 已修复 / N 仍失败 / +N 新增通过）', /\+{diff\.summary\.newFail\}<\/b> 新增失败/.test(pageCode) && /\{diff\.summary\.fixed\}<\/b> 已修复/.test(pageCode) && /\{diff\.summary\.stillFail\}<\/b> 仍失败/.test(pageCode) && /\+{diff\.summary\.newPass\}<\/b> 新增通过/.test(pageCode), 'four numbers missing');
  check('页面：四个数颜色类（newfail/fixed/stillfail/newpass）', /rdiff-chip-newfail/.test(page) && /rdiff-chip-fixed/.test(page) && /rdiff-chip-stillfail/.test(page) && /rdiff-chip-newpass/.test(page), 'tone classes missing');
  check(
    '页面：分组列出 新增失败 / 仍失败 / 已修复 / 新增通过',
    /rdiff-tone-newfail">新增失败</.test(page) && /title: '仍失败'/.test(page) && /title: '已修复'/.test(page) && /title: '新增通过'/.test(page),
    'groups missing'
  );
  check('页面：已修复空组文案「这次没有修好的用例」', /这次没有修好的用例/.test(page), 'empty fixed text missing');
  check('页面：新增失败行有「建缺陷」按钮 + 用例名', /建缺陷/.test(page) && /rdiff-row-name/.test(page) && /it\.name/.test(page), 'bug button/name missing');
  check('页面：建缺陷调 api.saveRecord，collection 是 bugs', /api\.saveRecord\(\{[\s\S]{0,200}collection: 'bugs'/.test(page), 'saveRecord/bugs missing');
  check('页面：缺陷字段契约 name/severity/status/caseRef/note 齐全', /name: it\.name \|\| it\.key/.test(page) && /severity: '一般'/.test(page) && /status: '待处理'/.test(page) && /caseRef: it\.key/.test(page) && /note:/.test(page), 'bug fields missing');
  check('页面：成功 toast「已建缺陷：xxx」', /toast\('已建缺陷：' \+/.test(page), 'success toast missing');
  check('页面：失败 toast 报错但不致命（catch 住）', /toast\('建缺陷失败：' \+/.test(page), 'error toast missing');
  check('页面：防连点（bugBusy 锁 + 同条按钮 loading + 已建置灰）', /if \(bugBusy\) return;/.test(page) && /loading=\{bugBusy === it\.key\}/.test(page) && /disabled=\{!!bugBusy \|\| !!bugDone\[it\.key\]\}/.test(page), 'busy guard missing');

  const cssPath = path.join(ROOT, 'src/styles/07-report-diff.css');
  check('样式：src/styles/07-report-diff.css 存在', fs.existsSync(cssPath));
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '';
  check('样式：四个数的颜色类都有定义（红/绿/橙/灰）', ['.rdiff-chip-newfail', '.rdiff-chip-fixed', '.rdiff-chip-stillfail', '.rdiff-chip-newpass'].every((c) => css.includes(c)), 'chip css missing');
  check('样式：卡片 / 行 / 分组 / 空组文案类都有定义', ['.rdiff-card', '.rdiff-row', '.rdiff-group', '.rdiff-empty'].every((c) => css.includes(c)), 'layout css missing');
  check('样式：颜色走令牌（用 var(--danger*/--success*/--warning*) 而非写死色值）', /var\(--danger-soft\)/.test(css) && /var\(--success-soft\)/.test(css) && /var\(--warning-soft\)/.test(css) && !/#[0-9a-fA-F]{3,6}\b/.test(css), 'hardcoded color in css');
  const aggregate = read('src/styles.css');
  check('样式：聚合文件已包含回归对比片段（build:styles 跑过）', aggregate.includes('.rdiff-chip-newfail') && aggregate.includes('.rdiff-summary'), 'aggregate not rebuilt');

  /* ============================================================
   * 汇总
   * ============================================================ */
  const failed = results.filter((r) => !r.ok);
  console.log('===== 回归对比（Run Diff）测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
  process.exit(failed.length ? 1 : 0);
})();
