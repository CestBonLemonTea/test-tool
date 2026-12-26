/*
 * v1.18.0 第三梯队「反向引用 / 影响面」测试套件
 *
 * 三块证据：
 *   1. shared/backRefs.js 纯函数 —— supportsRefs；四种集合（apis / pages / sites / runs）的
 *      每条引用关系：正确命中 + 不命中 + 子串不误伤 + 数字/字符串 id 归一 + 空 id + 坏数据不抛；
 *      返回的 total / groups / items（title、sub、nav）形状；
 *   2. src/components/BackRefsPanel.tsx 的边界契约 —— 只读它该读的集合、Promise.allSettled 各自容错、
 *      cancelled 防过期回包、ErrorBoundary 兜渲染异常、文案齐全、路由形状与 src/route.ts 一致；
 *   3. 接线与样式 —— CollectionPage 的 extraBody 同时保留报告摘要并挂上 BackRefsPanel；
 *      10-backrefs.css 的类前缀、hover / focus-visible、只用设计令牌（不写死颜色 / 11.5px 字号）。
 *
 * 零依赖：node:assert 不用，手写 check / checkFn，末行打印 `X passed, Y failed, 0 skipped`。
 * 不依赖 DOM / jsdom：组件只做源码静态断言 + 纯函数实测。
 * 跑法：node scripts/test-backrefs.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');

const results = [];
let skipped = 0;
const check = (name, cond, extra) => {
  // 防呆：把 () => {...} 这种「没调用的函数」当条件传进来时，函数对象永远是真值 —— 直接报错，不静默通过
  if (typeof cond === 'function') throw new Error('check() 收到了函数而不是布尔结果（该用 checkFn）：' + name);
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
};
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};
const eq = (actual, expected, label) => {
  if (actual !== expected) {
    throw new Error((label ? label + '：' : '') + '期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
  }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { supportsRefs, collectRefs } = require('../shared/backRefs.js');

/* ============================================================
 * 0. supportsRefs：只有四种「会被别人挂着」的集合
 * ============================================================ */
check('supportsRefs：apis / pages / sites / runs → true', ['apis', 'pages', 'sites', 'runs'].every((k) => supportsRefs(k) === true));
check(
  'supportsRefs：flows / bugs / cases / sqls / config / 空串 → false',
  ['flows', 'bugs', 'cases', 'sqls', 'config', ''].every((k) => supportsRefs(k) === false)
);
check(
  'supportsRefs：null / undefined / 数字 / 对象 → false（不抛）',
  supportsRefs(null) === false && supportsRefs(undefined) === false && supportsRefs(1) === false && supportsRefs({}) === false
);

/* ============================================================
 * 1. 夹具：一本「什么都有」的假账本
 * ============================================================ */
const API_ID = 'r_api_1';
const SITE_ID = 'r_site_7';
const PAGE_ID = 'r_page_1';
const RUN_ID = 'r_run_3';

/** 接口流程的一步：call 里带接口快照，引用键是 params.apiId（apiBrickHelpers.apiSnapshot） */
const callStep = (apiId) =>
  JSON.stringify([{ actionId: 'call', params: { apiId, apiName: '某接口', method: 'POST', path: '/api/x', as: 'r1' } }]);

function makeSources() {
  const links = [
    { id: 1, api_id: API_ID, file_path: 'cases/refund.md', case_title: '退款-正常退款' },
    { id: 2, api_id: 'r_api_10', file_path: 'cases/a.md', case_title: '子串-后面多一位' },
    { id: 3, api_id: 'r_api_1x', file_path: 'cases/b.md', case_title: '子串-后面多字符' },
    { id: 4, api_id: 'xr_api_1', file_path: 'cases/c.md', case_title: '子串-前面多字符' },
    { id: 5, api_id: 4242, file_path: 'cases/num.md', case_title: '数字接口 id 的用例' },
    { id: 6, api_id: 'r_api_2', file_path: 'cases/d.md', case_title: '别的接口' },
    { id: 7, api_id: API_ID, file_path: 'cases/untitled.md', case_title: '' },
    null,
    'rubbish',
    { id: 8, api_id: null, file_path: 'cases/x.md', case_title: '没有接口 id' }
  ];

  const flows = [
    // UI 流程：只挂页面，不引用接口
    {
      id: 'r_f1',
      data: {
        name: '登录页流程',
        kind: 'ui',
        pageId: PAGE_ID,
        steps: JSON.stringify([{ actionId: 'click', params: { selector: '#login' } }])
      }
    },
    // 接口流程：call 步骤的 params.apiId 命中
    { id: 'r_f2', data: { name: '下单接口流程', kind: 'api', steps: callStep(API_ID) } },
    // 数组里嵌套命中（将来若改存 apiIds: [] 也认）
    {
      id: 'r_f3',
      data: { name: '批量调用流程', kind: 'api', steps: JSON.stringify([{ actionId: 'call', params: { apiIds: ['r_api_9', API_ID] } }]) }
    },
    // 各种「像但不是」：子串、坏 JSON、标量、缺字段、data 为 null
    { id: 'r_f4', data: { name: '只引用子串接口', kind: 'api', steps: callStep('r_api_10') } },
    { id: 'r_f5', data: { name: '坏 JSON 流程', kind: 'api', steps: '{ this is not json' } },
    { id: 'r_f6', data: { name: 'steps 是 null 字面量', kind: 'api', steps: 'null' } },
    { id: 'r_f7', data: { name: 'steps 是字符串标量', kind: 'api', steps: '"r_api_1"' } },
    { id: 'r_f8', data: { name: 'steps 是数字标量', kind: 'api', steps: '123' } },
    { id: 'r_f9', data: null },
    { id: 'r_f10', data: { name: '没有 steps', kind: 'ui' } },
    // 命中但没写名字 → 兜底标题
    { id: 'r_f11', data: { name: '', kind: 'api', steps: callStep(API_ID) } },
    // 数字型 apiId：只在目标是数字/数字字符串时命中
    { id: 'r_f12', data: { name: '数字 apiId 流程', kind: 'api', steps: JSON.stringify([{ actionId: 'call', params: { apiId: 4242 } }]) } },
    // 多层嵌套（对象 → 对象 → 对象）里命中
    {
      id: 'r_f13',
      data: { name: '深层嵌套引用', kind: 'api', steps: JSON.stringify([{ actionId: 'call', params: { meta: { retry: { from: { apiId: API_ID } } } } }]) }
    },
    // 已经解好的数组（不是 JSON 字符串）也容忍
    { id: 'r_f14', data: { name: 'steps 已解开的流程', kind: 'api', steps: [{ actionId: 'call', params: { apiId: API_ID } }] } },
    // 前后都带多余字符的子串：不能命中
    { id: 'r_f15', data: { name: '前后缀子串流程', kind: 'api', steps: callStep('x' + API_ID + 'x') } },
    // ---- 页面引用的专用夹具 ----
    { id: 'r_fp2', data: { name: '子串页面流程', kind: 'ui', pageId: 'r_page_10' } },
    { id: 'r_fp3', data: { name: '数字页面流程', kind: 'ui', pageId: 777 } },
    // 只在 steps 里出现页面 id、pageId 是空的：pages → flows 只认 pageId，不算引用
    { id: 'r_fp4', data: { name: '只在步骤里出现页面 id', kind: 'api', pageId: '', steps: JSON.stringify({ pageId: PAGE_ID, apiId: 'r_api_9' }) } },
    { id: 'r_fp5', data: { name: '', kind: 'ui', pageId: PAGE_ID } },
    null,
    'rubbish'
  ];

  const runs = [
    { id: 'r_run_1', data: { name: '下单回归', apiRef: API_ID, ranAt: 1700000000000, verdict: 'pass' } },
    { id: 'r_run_2', data: { name: '子串执行', apiRef: 'r_api_10', ranAt: '2026-12-01 10:00' } },
    { id: 'r_run_3', data: { apiRef: API_ID } }, // 没名字 → 兜底；同时它是 runs → bugs 的目标
    // 别的字段等于接口 id，但 apiRef 没挂：不能算到接口头上
    { id: 'r_run_4', data: { name: '只挂了站点', siteId: API_ID } },
    { id: 'r_run_5', data: { name: '数字 apiRef 执行', apiRef: 4242, ranAt: '不是时间的文本', verdict: 'conditional' } },
    { id: 'r_run_6', data: null },
    null
  ];

  const bugs = [
    // 一条缺陷同时挂了接口 / 站点 / 执行：三种目标都能沿自己的字段找到它
    {
      id: 'r_bug_1',
      data: { name: '退款金额变成字符串', severity: '严重', status: '待处理', apiRef: API_ID, siteId: SITE_ID, runRef: RUN_ID }
    },
    { id: 'r_bug_2', data: { name: '子串接口的缺陷', apiRef: 'r_api_10', siteId: 'r_site_70', runRef: 'r_run_30' } },
    { id: 'r_bug_3', data: { apiRef: API_ID, severity: '轻微', status: '已关闭' } }, // 没名字 → 兜底
    // 只有 siteId 等于接口 id、没有 apiRef：不算接口的引用
    { id: 'r_bug_4', data: { name: '只挂站点', siteId: API_ID } },
    { id: 'r_bug_5', data: { name: '站点缺陷', siteId: SITE_ID } },
    { id: 'r_bug_6', data: { name: '数字引用缺陷', apiRef: 4242, siteId: 777, runRef: 888 } },
    { id: 'r_bug_7', data: null },
    'not-an-object',
    null
  ];

  const apis = [
    { id: 'r_a1', title: '创建退款单', data: { name: '创建退款单', method: 'post', url: '/api/refund', siteId: SITE_ID } },
    { id: 'r_a2', title: '订单详情', data: { name: '订单详情', method: 'GET', url: '/api/order', siteId: 'r_site_70' } },
    { id: 'r_a3', data: { name: '别的站点接口', method: 'GET', url: '/api/other', siteId: 'r_site_8' } },
    // 没方法 / 没路径 / 没名字 → 兜底标题，且不重复显示副标题
    { id: 'r_a4', data: { siteId: SITE_ID } },
    // 只有名称：标题退回名称，副标题留空（不重复）
    { id: 'r_a5', data: { name: '只有名称的接口', siteId: SITE_ID } },
    // 只有方法：标题是方法本身，副标题给名称
    { id: 'r_a6', data: { name: '只写方法', method: 'get', siteId: SITE_ID } },
    { id: 'r_a8', data: { name: '数字站点接口', method: 'DELETE', url: '/api/n', siteId: 777 } },
    null,
    'rubbish'
  ];

  return { records: { apis, flows, runs, bugs }, links };
}

/** 按 key 取分组（找不到返回 undefined），断言用 */
const groupOf = (result, key) => (result.groups || []).find((g) => g.key === key);
const titlesOf = (result, key) => ((groupOf(result, key) || { items: [] }).items || []).map((x) => x.title);

/* ============================================================
 * 2. apis → 关联用例（links）
 * ============================================================ */
checkFn('apis → cases：只命中 api_id 全等的行，子串一行都不误伤', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const g = groupOf(r, 'cases');
  if (!g) throw new Error('缺少 cases 分组');
  eq(g.label, '关联用例', '分组 label');
  eq(g.items.length, 2, '命中条数');
  eq(g.items[0].title, '退款-正常退款');
  eq(g.items[0].sub, 'cases/refund.md');
  if (!same(g.items[0].nav, { kind: 'case', filePath: 'cases/refund.md', caseTitle: '退款-正常退款' })) {
    throw new Error('nav 形状不对：' + JSON.stringify(g.items[0].nav));
  }
});

checkFn('apis → cases：标题为空的脏关联给兜底名，仍带 filePath / caseTitle', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const it = groupOf(r, 'cases').items[1];
  eq(it.title, '(未命名用例)', '兜底标题');
  eq(it.nav.filePath, 'cases/untitled.md');
  eq(it.nav.caseTitle, '');
});

checkFn('apis → cases：links 里的 api_id 是数字也能被字符串 id 命中（归一）', () => {
  const r = collectRefs({ collection: 'apis', id: '4242' }, makeSources());
  eq(titlesOf(r, 'cases').join('|'), '数字接口 id 的用例');
});

checkFn('apis → cases：links 里多余 / 脏的行（null、字符串、api_id 为空）被跳过不抛', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, { records: {}, links: [null, 'x', 3, { api_id: null, case_title: 'a' }, { case_title: 'b' }] });
  eq(r.total, 0);
  eq(r.groups.length, 0);
});

/* ============================================================
 * 3. apis → 流程模板（递归扫 data.steps）
 * ============================================================ */
checkFn('apis → flows：params.apiId / 嵌套数组 / 深层对象 全部命中；坏 JSON、标量、子串全部不中', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const g = groupOf(r, 'flows');
  if (!g) throw new Error('缺少 flows 分组');
  eq(g.label, '流程模板');
  eq(
    g.items.map((x) => x.title).join('|'),
    ['下单接口流程', '批量调用流程', '(未命名流程)', '深层嵌套引用', 'steps 已解开的流程'].join('|')
  );
});

checkFn('apis → flows：条目带 sub=kind、nav=record/flows、recordId、collection', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const it = groupOf(r, 'flows').items[0];
  eq(it.sub, 'api', 'sub');
  if (!same(it.nav, { kind: 'record', collection: 'flows', id: 'r_f2' })) throw new Error('nav=' + JSON.stringify(it.nav));
  eq(it.recordId, 'r_f2');
  eq(it.collection, 'flows');
});

checkFn('apis → flows：坏 JSON / null / 字符串字面量 / 数字字面量 / 缺 steps / data 非对象 都不命中也不抛', () => {
  const bad = [
    { id: 'b1', data: { name: '坏 JSON', steps: '{ this is not json' } },
    { id: 'b2', data: { name: 'null', steps: 'null' } },
    { id: 'b3', data: { name: '字符串', steps: '"' + API_ID + '"' } },
    { id: 'b4', data: { name: '数字', steps: '123' } },
    { id: 'b5', data: { name: '空串', steps: '' } },
    { id: 'b6', data: { name: '缺 steps' } },
    { id: 'b7', data: null },
    { id: 'b8', data: 'not-object' },
    null,
    'rubbish'
  ];
  const r = collectRefs({ collection: 'apis', id: API_ID }, { records: { flows: bad } });
  eq(r.total, 0);
  eq(r.groups.length, 0);
});

checkFn('apis → flows：循环引用对象不炸栈（不含目标 → 不命中；含目标 → 命中）', () => {
  const loop = { params: {} };
  loop.params.self = loop;
  const r1 = collectRefs({ collection: 'apis', id: 'r_api_not_there' }, { records: { flows: [{ id: 'r_fc1', data: { name: '循环步骤', kind: 'api', steps: loop } }] } });
  eq(r1.total, 0);
  const loop2 = { params: { apiId: API_ID } };
  loop2.params.self = loop2;
  const r2 = collectRefs({ collection: 'apis', id: API_ID }, { records: { flows: [{ id: 'r_fc2', data: { name: '循环但有引用', kind: 'api', steps: loop2 } }] } });
  eq(r2.total, 1);
});

checkFn('apis → flows：数字 apiId 被字符串 / 数字目标都命中', () => {
  const src = makeSources();
  eq(titlesOf(collectRefs({ collection: 'apis', id: 4242 }, src), 'flows').join('|'), '数字 apiId 流程');
  eq(titlesOf(collectRefs({ collection: 'apis', id: '4242' }, src), 'flows').join('|'), '数字 apiId 流程');
});

/* ============================================================
 * 4. apis → 执行记录 / 缺陷记录（data.apiRef）
 * ============================================================ */
checkFn('apis → runs：data.apiRef 全等命中，没名字兜底，副标题带结论', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const g = groupOf(r, 'runs');
  if (!g) throw new Error('缺少 runs 分组');
  eq(g.label, '执行记录');
  eq(g.items.map((x) => x.title).join('|'), '下单回归|(未命名执行)');
  const first = g.items[0];
  eq(first.collection, 'runs');
  eq(first.recordId, 'r_run_1');
  if (!same(first.nav, { kind: 'record', collection: 'runs', id: 'r_run_1' })) throw new Error('nav=' + JSON.stringify(first.nav));
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · 可上线$/.test(first.sub)) throw new Error('sub=' + first.sub);
  // 没写 ranAt / verdict 的执行：sub 为空串，不显示 undefined
  eq(g.items[1].sub, '');
  eq(g.items[1].recordId, 'r_run_3');
});

checkFn('apis → runs：子串 apiRef、只在别的字段出现接口 id 的执行都不算', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const ids = groupOf(r, 'runs').items.map((x) => x.recordId);
  if (ids.indexOf('r_run_2') >= 0) throw new Error('子串 apiRef r_api_10 被误算');
  if (ids.indexOf('r_run_4') >= 0) throw new Error('只有 siteId 相等的执行被误算');
});

checkFn('apis → runs：数字 apiRef 被字符串 / 数字目标命中，文本 ranAt 原样保留', () => {
  const r = collectRefs({ collection: 'apis', id: 4242 }, makeSources());
  const g = groupOf(r, 'runs');
  eq(g.items.length, 1);
  eq(g.items[0].title, '数字 apiRef 执行');
  eq(g.items[0].sub, '不是时间的文本 · 有条件上线');
});

checkFn('apis → bugs：data.apiRef 全等命中，没名字兜底，副标题=严重级 · 状态', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  const g = groupOf(r, 'bugs');
  if (!g) throw new Error('缺少 bugs 分组');
  eq(g.label, '缺陷记录');
  eq(g.items.map((x) => x.title).join('|'), '退款金额变成字符串|(未命名缺陷)');
  eq(g.items[0].sub, '严重 · 待处理');
  eq(g.items[0].collection, 'bugs');
  eq(g.items[1].sub, '轻微 · 已关闭');
  eq(g.items[0].nav.collection, 'bugs');
  eq(g.items[0].recordId, 'r_bug_1');
});

checkFn('apis → bugs：子串 apiRef、只有 siteId 相等的缺陷不算', () => {
  const ids = groupOf(collectRefs({ collection: 'apis', id: API_ID }, makeSources()), 'bugs').items.map((x) => x.recordId);
  if (ids.indexOf('r_bug_2') >= 0) throw new Error('子串 apiRef r_api_10 被误算');
  if (ids.indexOf('r_bug_4') >= 0) throw new Error('只有 siteId 相等的缺陷被误算');
});

/* ============================================================
 * 5. apis 汇总：total、分组顺序与计数
 * ============================================================ */
checkFn('apis 汇总：total 等于各分组条目数之和，只含有条目的分组，顺序固定', () => {
  const r = collectRefs({ collection: 'apis', id: API_ID }, makeSources());
  eq(r.groups.map((g) => g.key).join('|'), 'cases|flows|runs|bugs');
  eq(r.groups.map((g) => g.label).join('|'), '关联用例|流程模板|执行记录|缺陷记录');
  eq(r.groups.map((g) => g.items.length).join('|'), '2|5|2|2');
  eq(r.total, 11);
  const sum = r.groups.reduce((n, g) => n + g.items.length, 0);
  eq(sum, r.total, '计数对账');
});

checkFn('apis 汇总：数字目标 4242（每种关系各一条）→ total 4，各分组计数 1', () => {
  const r = collectRefs({ collection: 'apis', id: 4242 }, makeSources());
  eq(r.groups.map((g) => g.key + ':' + g.items.length).join('|'), 'cases:1|flows:1|runs:1|bugs:1');
  eq(r.total, 4);
  const s = collectRefs({ collection: 'apis', id: '4242' }, makeSources());
  eq(s.total, 4, '字符串形式同样命中');
});

checkFn('apis 汇总：只有一类引用时 groups 只含那一个分组（不输出空分组）', () => {
  const r = collectRefs(
    { collection: 'apis', id: 'r_only' },
    { records: { flows: [], runs: [], bugs: [] }, links: [{ api_id: 'r_only', file_path: 'a.md', case_title: '唯一用例' }] }
  );
  eq(r.groups.length, 1);
  eq(r.groups[0].key, 'cases');
  eq(r.total, 1);
});

/* ============================================================
 * 6. pages → 流程模板（data.pageId）
 * ============================================================ */
checkFn('pages → flows：只认 data.pageId 全等，标题兜底，sub=kind', () => {
  const r = collectRefs({ collection: 'pages', id: PAGE_ID }, makeSources());
  eq(r.groups.map((g) => g.key + ':' + g.label).join('|'), 'flows:流程模板');
  eq(r.total, 2);
  const g = r.groups[0];
  eq(g.items.map((x) => x.title).join('|'), '登录页流程|(未命名流程)');
  eq(g.items[0].sub, 'ui');
  if (!same(g.items[0].nav, { kind: 'record', collection: 'flows', id: 'r_f1' })) throw new Error('nav=' + JSON.stringify(g.items[0].nav));
});

checkFn('pages → flows：子串 pageId、只在 steps 里提到页面 id 的流程都不算', () => {
  const ids = groupOf(collectRefs({ collection: 'pages', id: PAGE_ID }, makeSources()), 'flows').items.map((x) => x.recordId);
  if (ids.indexOf('r_fp2') >= 0) throw new Error('pageId r_page_10 子串被误算');
  if (ids.indexOf('r_fp4') >= 0) throw new Error('只在 steps 里出现页面 id 的流程被误算（pages 只认 pageId）');
});

checkFn('pages → flows：数字 pageId 被字符串 / 数字目标命中', () => {
  const src = makeSources();
  eq(titlesOf(collectRefs({ collection: 'pages', id: 777 }, src), 'flows').join('|'), '数字页面流程');
  eq(titlesOf(collectRefs({ collection: 'pages', id: '777' }, src), 'flows').join('|'), '数字页面流程');
});

checkFn('pages：不会把 apis 的 flows 命中混进来（同一条流程里 steps 引用了接口，但页面目标是另一个人）', () => {
  // r_f2 的 steps 引用了 API_ID；拿 API_ID 当「页面 id」去查，pageId 都不等 → 0
  const r = collectRefs({ collection: 'pages', id: API_ID }, makeSources());
  eq(r.total, 0);
  eq(r.groups.length, 0);
});

/* ============================================================
 * 7. sites → 接口记录 + 缺陷记录（data.siteId）
 * ============================================================ */
checkFn('sites → apis：data.siteId 全等，title=方法 + 路径，sub=接口名，nav 指向接口记录', () => {
  const r = collectRefs({ collection: 'sites', id: SITE_ID }, makeSources());
  eq(r.groups.map((g) => g.key + ':' + g.label).join('|'), 'apis:接口记录|bugs:缺陷记录');
  eq(r.groups.map((g) => g.items.length).join('|'), '4|2');
  eq(r.total, 6);
  const g = r.groups[0];
  eq(g.items.map((x) => x.title).join('|'), 'POST /api/refund|(未命名接口)|只有名称的接口|GET');
  eq(g.items[0].sub, '创建退款单');
  if (!same(g.items[0].nav, { kind: 'record', collection: 'apis', id: 'r_a1' })) throw new Error('nav=' + JSON.stringify(g.items[0].nav));
  eq(g.items[0].recordId, 'r_a1');
  eq(g.items[0].collection, 'apis');
  // 兜底 / 不重复副标题
  eq(g.items[1].sub, '', '既没名字也没方法路径：sub 空');
  eq(g.items[2].sub, '', '标题退回名称：sub 不再重复名称');
  eq(g.items[3].sub, '只写方法', '只有方法时副标题给名称');
});

checkFn('sites → apis：子串 siteId（r_site_70 / r_site_8）不误伤', () => {
  const ids = groupOf(collectRefs({ collection: 'sites', id: SITE_ID }, makeSources()), 'apis').items.map((x) => x.recordId);
  if (ids.indexOf('r_a2') >= 0) throw new Error('r_site_70 子串被误算');
  if (ids.indexOf('r_a3') >= 0) throw new Error('别的站点 r_site_8 被误算');
});

checkFn('sites → bugs：data.siteId 全等命中；子串 siteId、只有 apiRef/runRef 相等的缺陷不算', () => {
  const g = groupOf(collectRefs({ collection: 'sites', id: SITE_ID }, makeSources()), 'bugs');
  eq(g.items.map((x) => x.recordId).join('|'), 'r_bug_1|r_bug_5');
  eq(g.items[0].title, '退款金额变成字符串');
  eq(g.items[1].title, '站点缺陷');
  const ids = g.items.map((x) => x.recordId);
  if (ids.indexOf('r_bug_2') >= 0) throw new Error('siteId r_site_70 子串被误算');
  if (ids.indexOf('r_bug_3') >= 0) throw new Error('只有 apiRef 相等的缺陷被算成站点引用');
});

checkFn('sites：数字 siteId 被字符串 / 数字目标命中', () => {
  const src = makeSources();
  eq(titlesOf(collectRefs({ collection: 'sites', id: 777 }, src), 'apis').join('|'), 'DELETE /api/n');
  eq(titlesOf(collectRefs({ collection: 'sites', id: '777' }, src), 'bugs').join('|'), '数字引用缺陷');
  eq(collectRefs({ collection: 'sites', id: '777' }, src).total, 2);
});

/* ============================================================
 * 8. runs → 缺陷记录（data.runRef）
 * ============================================================ */
checkFn('runs → bugs：data.runRef 全等命中，只有 bugs 一个分组', () => {
  const r = collectRefs({ collection: 'runs', id: RUN_ID }, makeSources());
  eq(r.groups.map((g) => g.key + ':' + g.label).join('|'), 'bugs:缺陷记录');
  eq(r.total, 1);
  const it = r.groups[0].items[0];
  eq(it.title, '退款金额变成字符串');
  eq(it.sub, '严重 · 待处理');
  if (!same(it.nav, { kind: 'record', collection: 'bugs', id: 'r_bug_1' })) throw new Error('nav=' + JSON.stringify(it.nav));
});

checkFn('runs → bugs：子串 runRef、只有 siteId 相等的缺陷不算', () => {
  const src = makeSources();
  eq(collectRefs({ collection: 'runs', id: 'r_run_30' }, src).total, 1, '仅 r_bug_2 的 runRef=r_run_30（不是目标 r_run_3）');
  const r = collectRefs({ collection: 'runs', id: RUN_ID }, src);
  const ids = r.groups[0].items.map((x) => x.recordId);
  if (ids.indexOf('r_bug_2') >= 0) throw new Error('runRef r_run_30 子串被误算');
  if (ids.indexOf('r_bug_4') >= 0 || ids.indexOf('r_bug_5') >= 0) throw new Error('没有 runRef 的缺陷被误算');
});

/* ============================================================
 * 9. 空 id / 不支持的集合 / 缺 sources：一律空结果，绝不抛
 * ============================================================ */
checkFn('空 id（空串 / null / undefined / 纯空白）：哪怕账本里全是引用也返回空结果', () => {
  for (const bad of ['', null, undefined, '   ']) {
    for (const collection of ['apis', 'pages', 'sites', 'runs']) {
      const r = collectRefs({ collection, id: bad }, makeSources());
      eq(r.total, 0, collection + ' id=' + JSON.stringify(bad));
      eq(r.groups.length, 0, collection + ' id=' + JSON.stringify(bad));
    }
  }
});

checkFn('空 / 畸形 target：null、字符串、{}、缺 id、id 是对象或布尔 → 空结果不抛', () => {
  const src = makeSources();
  const badTargets = [null, undefined, 'apis', 42, {}, { collection: 'apis' }, { collection: 'apis', id: {} }, { collection: 'apis', id: true }, { id: API_ID }];
  for (const t of badTargets) {
    const r = collectRefs(t, src);
    eq(r.total, 0, 'target=' + JSON.stringify(t));
    eq(r.groups.length, 0);
  }
});

checkFn('不支持的集合（flows / bugs / cases / sqls）：账本里有同 id 的记录也返回空', () => {
  const src = makeSources();
  for (const collection of ['flows', 'bugs', 'cases', 'sqls', 'config', '']) {
    const r = collectRefs({ collection, id: 'r_f1' }, src);
    eq(r.total, 0, collection);
    eq(r.groups.length, 0, collection);
  }
});

checkFn('缺 sources / records / links：缺的键当空数组，返回 {total:0,groups:[]}', () => {
  for (const s of [undefined, null, {}, { records: null }, { records: {}, links: null }, { links: 'not-array' }, 'rubbish']) {
    const r = collectRefs({ collection: 'apis', id: API_ID }, s);
    eq(r.total, 0, 'sources=' + JSON.stringify(s));
    eq(r.groups.length, 0);
  }
});

checkFn('坏 records：各键不是数组 / 条目不是对象 → 不抛，按空处理', () => {
  const bad = { apis: 'not-array', flows: { 0: { id: 'x' } }, runs: null, bugs: 42 };
  for (const collection of ['apis', 'pages', 'sites', 'runs']) {
    const r = collectRefs({ collection, id: API_ID }, { records: bad, links: 'not-array' });
    eq(r.total, 0, collection);
    eq(r.groups.length, 0);
  }
  // 数组里混着 null / 字符串 / 数字也不抛
  const r2 = collectRefs(
    { collection: 'apis', id: API_ID },
    { records: { flows: [null, 'x', 1, []], runs: [null, 'x'], bugs: [null, 1] }, links: [null, 'x'] }
  );
  eq(r2.total, 0);
});

checkFn('纯函数：不改入参（深度序列化前后一致）', () => {
  const src = makeSources();
  const before = JSON.stringify(src);
  collectRefs({ collection: 'apis', id: API_ID }, src);
  collectRefs({ collection: 'pages', id: PAGE_ID }, src);
  collectRefs({ collection: 'sites', id: SITE_ID }, src);
  collectRefs({ collection: 'runs', id: RUN_ID }, src);
  eq(JSON.stringify(src), before, '入参被改动');
});

/* ============================================================
 * 10. 组件源码契约（BackRefsPanel.tsx）
 * ============================================================ */
const panelSrc = read('src/components/BackRefsPanel.tsx');
const pageSrc = read('src/components/CollectionPage.tsx');
const cssSrc = read('src/styles/10-backrefs.css');
const sharedSrc = read('shared/backRefs.js');

checkFn('shared/backRefs.js：只 require 同目录纯模块 verdict.js，不碰 electron / fs / http / 存储 / 日志', () => {
  const reqs = [...sharedSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  if (!same(reqs, ['./verdict.js'])) throw new Error('require 列表: ' + JSON.stringify(reqs));
  if (/electron|require\(['"](fs|http|https|path|child_process)['"]\)|localStorage|sessionStorage|fetch\(|XMLHttpRequest|ipcRenderer|console\./.test(sharedSrc)) {
    throw new Error('检测到非纯函数依赖');
  }
});

checkFn('BackRefsPanel：默认导出 BackRefsPanel，props 接 record / onNavigate / onOpenCase', () => {
  if (!/export default function BackRefsPanel\(\{ record, onNavigate, onOpenCase \}: BackRefsProps\)/.test(panelSrc)) throw new Error('默认导出或解构签名不对');
  // v1.18.0 合并：全项目禁止 `onNavigate?: (route: any) => void`（test-codegen-switch 守着），统一用 route.ts 的 OnNavigate
    if (!/onNavigate\?: OnNavigate/.test(panelSrc) || !/import type \{ OnNavigate \} from '\.\.\/route'/.test(panelSrc)) throw new Error('onNavigate 类型不对（应为 OnNavigate）');
  if (!/onOpenCase\?: \(filePath: string, caseTitle: string\) => void/.test(panelSrc)) throw new Error('onOpenCase 类型不对');
});

checkFn('BackRefsPanel：复用 shared/backRefs 的 collectRefs + supportsRefs', () => {
  if (!/import\s*\{\s*collectRefs,\s*supportsRefs\s*\}\s*from\s*'\.\.\/\.\.\/shared\/backRefs'/.test(panelSrc)) {
    throw new Error('没从 ../../shared/backRefs 引入 collectRefs / supportsRefs');
  }
});

checkFn('BackRefsPanel：不支持的集合（或空 id）直接 return null，不请求不占地方', () => {
  if (!/if \(!supportsRefs\(collection\) \|\| !id\) return null;/.test(panelSrc)) throw new Error('外层没在请求前短路');
});

checkFn('BackRefsPanel：按集合只读该读的来源 —— apis=linksForApi+flows/runs/bugs；pages=flows；sites=apis+bugs；runs=bugs', () => {
  const need = ["api.linksForApi(id)", "readRecords('flows')", "readRecords('runs')", "readRecords('bugs')", "readRecords('apis')"];
  for (const s of need) if (!panelSrc.includes(s)) throw new Error('缺少读取：' + s);
  // linksForApi 只给 apis 用：只出现一次调用点
  const calls = panelSrc.split('api.linksForApi(').length - 1;
  if (calls !== 1) throw new Error('api.linksForApi 调用点数量=' + calls);
  if (!/collection === 'apis'[\s\S]{0,400}api\.linksForApi\(id\)/.test(panelSrc)) throw new Error('linksForApi 没放在 apis 分支里');
  if (!/collection === 'pages'[\s\S]{0,80}readRecords\('flows'\)/.test(panelSrc)) throw new Error('pages 分支不对');
  if (!/collection === 'sites'[\s\S]{0,120}readRecords\('apis'\),\s*readRecords\('bugs'\)/.test(panelSrc)) throw new Error('sites 分支不对');
  if (!/collection === 'runs'[\s\S]{0,60}readRecords\('bugs'\)/.test(panelSrc)) throw new Error('runs 分支不对');
});

checkFn('BackRefsPanel：Promise.allSettled 各自容错；全部失败 → 一行 muted「引用检查暂时不可用」', () => {
  if (!panelSrc.includes('Promise.allSettled')) throw new Error('没用 Promise.allSettled');
  if (!/引用检查暂时不可用/.test(panelSrc)) throw new Error('缺少不可用文案');
  if (!/failed === settled\.length[\s\S]{0,120}setPhase\('failed'\)/.test(panelSrc)) throw new Error('全部失败时没进 failed 态');
  if (!/phase === 'failed'[\s\S]{0,80}className="backrefs-note muted"[\s\S]{0,40}引用检查暂时不可用/.test(panelSrc)) throw new Error('不可用时不是一行 muted 文案');
});

checkFn('BackRefsPanel：部分来源失败时不拍胸脯 —— 有引用标「可能不全」，零引用标「暂时看不全」', () => {
  if (!panelSrc.includes('有的引用来源没读到，可能不全')) throw new Error('缺「可能不全」');
  if (!panelSrc.includes('有的引用来源没读到，暂时看不全')) throw new Error('缺「暂时看不全」');
  if (!panelSrc.includes('setPartial(failed > 0)')) throw new Error('partial 没按失败来源数设置');
});

checkFn('BackRefsPanel：cancelled 标志 + effect 清理，换记录/卸载后不 setState', () => {
  if (!/let cancelled = false;/.test(panelSrc)) throw new Error('缺少 cancelled');
  if (!/if \(cancelled\) return;/.test(panelSrc)) throw new Error('回包没判 cancelled');
  if (!/return \(\) => \{\s*cancelled = true;\s*\};/.test(panelSrc)) throw new Error('缺少 effect 清理');
  // 读取状态的是 collection / id 两个原始值，不是整个 record 对象
  if (!/\}, \[collection, id\]\);/.test(panelSrc)) throw new Error('effect 依赖不是 [collection, id]');
  if (!/key=\{collection \+ ':' \+ id\}/.test(panelSrc)) throw new Error('缺少按记录 key 重建（防旧状态串台）');
});

checkFn('BackRefsPanel：渲染异常有 ErrorBoundary 兜底（getDerivedStateFromError → null），不拖垮详情', () => {
  if (!panelSrc.includes('getDerivedStateFromError')) throw new Error('缺少 getDerivedStateFromError');
  if (!/class BackRefsBoundary extends React\.Component/.test(panelSrc)) throw new Error('缺少 ErrorBoundary 类');
  if (!/return this\.state\.failed \? null : this\.props\.children;/.test(panelSrc)) throw new Error('兜底返回的不是 null');
});

checkFn('BackRefsPanel：文案齐全 —— 标题 / 总数「N 处」/ 加载中 / 安心文案 / 提醒', () => {
  const need = ['被谁引用', '{total} 处', '正在看谁引用了它…', '没有别的记录引用它', '改或删之前先看这里'];
  for (const s of need) if (!panelSrc.includes(s)) throw new Error('缺少文案：' + s);
});

checkFn('BackRefsPanel：用例优先 onOpenCase(filePath, caseTitle)，没有才走 cases 路由（kind: case）', () => {
  if (!/if \(onOpenCase\) return \(\) => onOpenCase\(filePath, caseTitle\);/.test(panelSrc)) throw new Error('没有优先调 onOpenCase');
  if (!/if \(onNavigate\) \{[\s\S]{0,160}type: 'cases', focus: \{ kind: 'case', filePath, caseTitle \}/.test(panelSrc)) throw new Error('cases 兜底路由不对');
});

checkFn('BackRefsPanel：其它记录走 onNavigate 的真实 route 形状（collection + key + focus.kind=record）', () => {
  if (!panelSrc.includes("onNavigate({ type: 'collection', key: collection, focus: { kind: 'record', collection, id } })")) {
    throw new Error('记录跳转的 route 形状不对');
  }
});

checkFn('BackRefsPanel：记录条目用原生 <button type="button">，可键盘（Enter/Space 原生触发）；无回调时退化成纯文本不装按钮', () => {
  if (!panelSrc.includes('<button') || !/type="button"/.test(panelSrc)) throw new Error('没用原生 button type=button');
  if (!panelSrc.includes('className="backrefs-item"')) throw new Error('缺可点条目类名');
  if (!panelSrc.includes('className="backrefs-item is-static"')) throw new Error('缺静态退化条目');
});

checkFn('BackRefsPanel：路由形状与 src/route.ts 对齐（Focus 只用了 record / case 两种 kind）', () => {
  const routeSrc = read('src/route.ts');
  if (!routeSrc.includes("{ kind: 'record'; collection: string; id: string }")) throw new Error('Focus 没有 record 形状');
  if (!routeSrc.includes("{ kind: 'case'; filePath: string; caseTitle: string }")) throw new Error('Focus 没有 case 形状');
  if (!routeSrc.includes("(FocusHolder & { type: 'collection'; key: string })")) throw new Error('Route 没有 collection 形状');
  if (!routeSrc.includes("(FocusHolder & { type: 'cases' })")) throw new Error('Route 没有 cases 形状');
});

/* ============================================================
 * 11. 接线（CollectionPage.tsx）与样式（10-backrefs.css）
 * ============================================================ */
checkFn('CollectionPage：import BackRefsPanel（相对路径 ./BackRefsPanel）', () => {
  if (!/import BackRefsPanel from '\.\/BackRefsPanel';/.test(pageSrc)) throw new Error('没有引入 BackRefsPanel');
});

checkFn('CollectionPage：extraBody 保留了报告摘要（conf.reportSummary 条件 + RunReportSummary）并挂上 BackRefsPanel', () => {
  const start = pageSrc.indexOf('extraBody:');
  const end = pageSrc.indexOf('extraActions:', start);
  if (start < 0 || end < 0 || end <= start) throw new Error('找不到 extraBody 区段');
  const body = pageSrc.slice(start, end);
  if (!/extraBody: detail \? \(/.test(body)) throw new Error('extraBody 不再以 detail 为总开关');
  if (!/conf\.reportSummary \? \(/.test(body)) throw new Error('reportSummary 条件被改坏');
  if (!body.includes('<RunReportSummary') || !body.includes('record={detail}')) throw new Error('RunReportSummary 没了');
  if (!body.includes('onArchive={() => setReportOpen(true)}')) throw new Error('报告摘要的归档回调没了');
  if (!/onGoReport=\{onNavigate \? \(\) => onNavigate\(\{ type: 'tool', key: 'report' \}\) : undefined\}/.test(body)) throw new Error('报告摘要的「去报告分析」回调没了');
  if (!body.includes('<BackRefsPanel record={detail} onNavigate={onNavigate} onOpenCase={onOpenCase} />')) throw new Error('BackRefsPanel 没挂上或 props 不对');
  if (!/\) : null,\s*$/.test(body.trimEnd())) throw new Error('extraBody 收尾不是 : null');
});

checkFn('CollectionPage：没有改动 RecordDetail 的插槽用法（{extraBody || null} 仍在，由详情负责渲染）', () => {
  const detailSrc = read('src/components/RecordDetail.tsx');
  if (!/\{extraBody \|\| null\}/.test(detailSrc)) throw new Error('RecordDetail 的 {extraBody || null} 不见了');
  if (!pageSrc.includes('<RecordDetail {...detailProps} window />')) throw new Error('窗口模式的 RecordDetail 用法变了');
});

check('样式：10-backrefs.css 已写入真实规则（不再是占位注释）', cssSrc.replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 200);

checkFn('样式：面板 / 标题 / 计数 / 提醒 / 分组 / 条目 hover + focus-visible 都在', () => {
  const need = [
    '.backrefs {',
    '.backrefs-head',
    '.backrefs-title',
    '.backrefs-count',
    '.backrefs-hint',
    '.backrefs-note',
    '.backrefs-groups',
    '.backrefs-group-head',
    '.backrefs-group-label',
    '.backrefs-group-count',
    '.backrefs-list',
    '.backrefs-item',
    '.backrefs-item.is-static',
    '.backrefs-item-title',
    '.backrefs-item-sub',
    'button.backrefs-item:hover',
    'button.backrefs-item:focus-visible'
  ];
  for (const s of need) if (!cssSrc.includes(s)) throw new Error('缺少选择器：' + s);
});

checkFn('样式：颜色只用 var(--…) 令牌，不写死 hex / rgb(a) / hsl(a)', () => {
  const body = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const hit = body.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  if (hit) throw new Error('写死了颜色：' + hit[0]);
});

checkFn('样式：字号只用 var(--fs-*) 令牌，不出现 11.5px 这类写死字号', () => {
  const body = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/11\.5px/.test(body)) throw new Error('出现 11.5px');
  const sizes = [...body.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
  if (!sizes.length) throw new Error('没有任何 font-size');
  const bad = sizes.filter((v) => !/^var\(--fs-[a-z0-9-]+\)$/.test(v));
  if (bad.length) throw new Error('写死的字号：' + JSON.stringify(bad));
});

checkFn('样式：所有选择器都带 .backrefs 前缀，不污染其它面板', () => {
  const body = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = body
    .split('}')
    .map((chunk) => chunk.split('{')[0].trim())
    .filter(Boolean);
  if (!selectors.length) throw new Error('没解析到选择器');
  const bad = selectors.filter((sel) => !sel.includes('.backrefs'));
  if (bad.length) throw new Error('越界选择器：' + JSON.stringify(bad));
});

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 反向引用（被谁引用）测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${skipped} skipped`);
process.exit(failed.length ? 1 : 0);
