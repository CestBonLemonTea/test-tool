/*
 * v1.18.0「数据体检」测试套件
 *
 * 三块证据：
 *   1. shared/dataHealth.js 纯函数 —— 五类检查（dupApis / orphanLinks / orphanRefs / emptyFields / staleRuns）
 *      逐条正例 + 反例 + 边界；坏输入不抛；去重 / String id / total = 各 items 之和 / 组顺序固定；
 *   2. DataHealthCard.tsx / Toolbox.tsx / App.tsx 源码契约 —— 卡片与按钮文案、只读（只调 records + linksAll）、
 *      手动点击才扫、onNavigate 接线、原有「数据脱敏」等卡片文案仍在；
 *   3. 13-datahealth.css 样式契约 —— .datahealth- 前缀、只走 tokens（无 hex / rgba）、无 11.5px、
 *      无 .ant-* 全局覆盖、hover / focus-visible / 窄屏换行。
 *
 * 零依赖：node:assert + 手写 check，末行打印 `X passed, Y failed, 0 skipped`。
 * 跑法：node scripts/test-data-health.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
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

const { auditData } = require('../shared/dataHealth.js');

const DAY = 86400000;
/** 固定「现在」：2026-12-26 12:00:00（本地时间），让天数 / 日期断言可复现 */
const NOW = new Date(2026, 11, 26, 12, 0, 0).getTime();

/** 造一条记录（title 默认抄 name，跟 store 的 titleField 行为一致） */
const R = (id, data, title) => ({
  id,
  title: title !== undefined ? title : (data && data.name) || '',
  data
});
const audit = (records, links, now) => auditData({ records, links, now: now === undefined ? NOW : now });
const group = (res, key) => res.groups.find((g) => g.key === key) || null;
const keysOf = (res) => res.groups.map((g) => g.key);
const clone = (v) => JSON.parse(JSON.stringify(v));
const ymd = (ts) => {
  const d = new Date(ts);
  return (
    d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  );
};
const isRecordNav = (nav, collection, id) =>
  !!nav &&
  nav.type === 'collection' &&
  nav.key === collection &&
  !!nav.focus &&
  nav.focus.kind === 'record' &&
  nav.focus.collection === collection &&
  nav.focus.id === id;

/* ============================================================
 * 0. 干净数据：0 命中 → total 0、groups 空、counts 全 0
 * ============================================================ */
const CLEAN = {
  records: {
    sites: [
      R('s1', { name: '管理后台', url: 'https://admin.example.com' }),
      R('s2', { name: '开放平台', baseUrl: 'https://open.example.com' })
    ],
    apis: [
      R('a1', { name: '登录', method: 'POST', url: '/api/login', siteId: 's1' }),
      R('a2', { name: '下单', method: 'GET', url: '/api/order', siteId: 's2' })
    ],
    sqls: [R('q1', { name: '查订单', sql: 'select 1' })],
    flows: [
      R('f1', { name: '登录流程', pageId: 'pg1', steps: JSON.stringify([{ actionId: 'goto', params: { url: '/login' } }]) }),
      R('f2', {
        name: '接口流程',
        kind: 'api',
        steps: JSON.stringify([
          { actionId: 'call', params: { apiId: 'a1', apiName: '登录' } },
          { actionId: 'call', params: { apiId: 'a2', apiName: '下单' } }
        ])
      })
    ],
    pages: [R('pg1', { name: '登录页', url: '/login' })],
    runs: [R('r1', { name: '回归', ranAt: NOW - DAY, apiRef: 'a1' })],
    bugs: [R('b1', { name: '一个小问题', apiRef: 'a1', siteId: 's1', runRef: 'r1' })],
    datasets: [R('d1', { name: '订单池', runRef: 'r1' })]
  },
  links: [{ id: 1, file_path: 'cases/login.md', case_title: '登录成功', api_id: 'a1' }]
};

checkFn('干净数据：total 0、groups 空、counts 五项全 0', () => {
  const res = audit(CLEAN.records, CLEAN.links);
  assert.deepStrictEqual(res.groups, []);
  assert.strictEqual(res.total, 0);
  assert.deepStrictEqual(res.counts, { dupApis: 0, orphanLinks: 0, orphanRefs: 0, emptyFields: 0, staleRuns: 0 });
});

checkFn('干净数据：不传 links（可选）也不误报孤儿关联', () => {
  const res = audit(CLEAN.records);
  assert.strictEqual(res.total, 0);
  assert.deepStrictEqual(res.groups, []);
});

/* ============================================================
 * 1. dupApis —— 同 method + 同 URL（归一后完全一致）
 * ============================================================ */
checkFn('dupApis：method 去空白转大写 + url 去空白后相同 → 2 条各出一条可点 item', () => {
  const records = {
    apis: [
      R('a1', { name: '登录', method: ' get ', url: ' /api/x ' }),
      R('a2', { name: '登录副本', method: 'GET', url: '/api/x' })
    ]
  };
  const res = audit(records);
  assert.deepStrictEqual(keysOf(res), ['dupApis']);
  assert.strictEqual(res.total, 2);
  const g = group(res, 'dupApis');
  assert.strictEqual(g.title, '重复接口');
  assert.strictEqual(g.level, 'warn');
  assert.ok(typeof g.desc === 'string' && g.desc.length > 8);
  assert.strictEqual(g.items.length, 2);
  const [i1, i2] = g.items;
  assert.strictEqual(i1.title, 'GET /api/x');
  assert.strictEqual(i1.detail, '同方法同地址还有 1 条：登录副本');
  assert.strictEqual(i2.title, 'GET /api/x');
  assert.strictEqual(i2.detail, '同方法同地址还有 1 条：登录');
  assert.strictEqual(i1.collection, 'apis');
  assert.strictEqual(i1.recordId, 'a1');
  assert.strictEqual(i2.recordId, 'a2');
  assert.ok(isRecordNav(i1.nav, 'apis', 'a1'));
  assert.ok(isRecordNav(i2.nav, 'apis', 'a2'));
  assert.notStrictEqual(i1.key, i2.key);
});

checkFn('dupApis：3 条重复 → 3 条 item，detail 的「还有 N 条」与名单都是「除自己外」', () => {
  const res = audit({
    apis: [
      R('a1', { name: '甲', method: 'GET', url: '/api/x' }),
      R('a2', { name: '乙', method: 'get', url: '/api/x' }),
      R('a3', { name: '丙', method: 'GET ', url: '/api/x ' })
    ]
  });
  const g = group(res, 'dupApis');
  assert.strictEqual(g.items.length, 3);
  assert.strictEqual(g.items[0].detail, '同方法同地址还有 2 条：乙、丙');
  assert.strictEqual(g.items[1].detail, '同方法同地址还有 2 条：甲、丙');
  assert.strictEqual(g.items[2].detail, '同方法同地址还有 2 条：甲、乙');
  assert.strictEqual(res.total, 3);
});

checkFn('dupApis 反例：同 URL 不同 method / URL 大小写或尾斜杠不同 / 只有一条 → 不算重复', () => {
  const res = audit({
    apis: [
      R('a1', { name: '一', method: 'GET', url: '/api/x' }),
      R('a2', { name: '二', method: 'POST', url: '/api/x' }),
      R('a3', { name: '三', method: 'GET', url: '/api/X' }),
      R('a4', { name: '四', method: 'GET', url: '/api/x/' }),
      R('a5', { name: '五', method: 'DELETE', url: '/api/only-one' })
    ]
  });
  assert.strictEqual(group(res, 'dupApis'), null);
  assert.strictEqual(res.total, 0);
});

checkFn('dupApis：url 为空的记录不算重复（归空关键字段），不制造「空地址重复」噪音', () => {
  const res = audit({
    apis: [
      R('a1', { name: '甲', method: 'GET', url: '' }),
      R('a2', { name: '乙', method: 'GET', url: '   ' })
    ]
  });
  assert.strictEqual(group(res, 'dupApis'), null);
  assert.strictEqual(group(res, 'emptyFields').items.length, 2);
});

checkFn('dupApis：都没填 method 但 url 相同 → 仍按「同方法（空）同地址」算重复，title 标明未填方法', () => {
  const res = audit({
    apis: [
      R('a1', { name: '甲', url: '/api/x' }),
      R('a2', { name: '乙', url: '/api/x' })
    ]
  });
  const g = group(res, 'dupApis');
  assert.ok(g && g.items.length === 2);
  assert.strictEqual(g.items[0].title, '（未填方法） /api/x');
});

checkFn('dupApis：别的集合里同 URL 不会串进来；每条记录只算一次（重复 id 已去重）', () => {
  const res = audit({
    apis: [R('a1', { name: '甲', method: 'GET', url: '/api/x' })],
    runs: [
      R('r1', { name: '跑1', ranAt: NOW, apiRef: 'a1' }),
      R('r2', { name: '跑2', ranAt: NOW, apiRef: 'a1' })
    ]
  });
  assert.strictEqual(group(res, 'dupApis'), null);
  assert.strictEqual(res.total, 0);
});

/* ============================================================
 * 2. orphanLinks —— 用例还挂着不存在的接口
 * ============================================================ */
checkFn('orphanLinks：api_id 不在当前有效 apis → 一条孤儿一条 item，带用例 focus 的 nav', () => {
  const res = audit(
    { apis: [R('a1', { name: '登录', method: 'GET', url: '/api/login' })] },
    [
      { id: 1, file_path: '模块A/用例.md', case_title: '登录成功', api_id: 'ghost' },
      { id: 2, file_path: '模块A/用例.md', case_title: '登录成功', api_id: 'a1' }
    ]
  );
  assert.deepStrictEqual(keysOf(res), ['orphanLinks']);
  assert.strictEqual(res.total, 1);
  const g = group(res, 'orphanLinks');
  assert.strictEqual(g.title, '孤儿关联');
  assert.strictEqual(g.level, 'warn');
  const it = g.items[0];
  assert.ok(it.title.includes('登录成功'));
  assert.ok(it.detail.includes('用例「登录成功」还挂着不存在的接口'));
  assert.ok(it.detail.includes('api_id：ghost'));
  assert.ok(it.detail.includes('模块A/用例.md'));
  assert.strictEqual(it.collection, undefined);
  assert.strictEqual(it.recordId, undefined);
  assert.deepStrictEqual(it.nav, {
    type: 'cases',
    focus: { kind: 'case', filePath: '模块A/用例.md', caseTitle: '登录成功' }
  });
});

checkFn('orphanLinks：同一孤儿接口挂多个用例 → 每个用例一条 item，key 唯一', () => {
  const res = audit(
    { apis: [] },
    [
      { id: 11, file_path: 'a.md', case_title: '用例甲', api_id: 'ghost' },
      { id: 12, file_path: 'a.md', case_title: '用例乙', api_id: 'ghost' }
    ]
  );
  const g = group(res, 'orphanLinks');
  assert.strictEqual(g.items.length, 2);
  assert.notStrictEqual(g.items[0].key, g.items[1].key);
  assert.ok(g.items[0].detail.includes('用例甲') && g.items[0].detail.includes('ghost'));
  assert.ok(g.items[1].detail.includes('用例乙') && g.items[1].detail.includes('ghost'));
});

checkFn('orphanLinks：缺 file_path 或 case_title 时仍算孤儿，但不可点（不给死按钮）', () => {
  const res = audit(
    { apis: [] },
    [
      { id: 21, file_path: '', case_title: '只有标题', api_id: 'ghost' },
      { id: 22, file_path: 'only-file.md', case_title: '   ', api_id: 'ghost' }
    ]
  );
  const g = group(res, 'orphanLinks');
  assert.strictEqual(g.items.length, 2);
  assert.strictEqual(g.items[0].nav, undefined);
  assert.strictEqual(g.items[1].nav, undefined);
  assert.ok(g.items[0].title.includes('只有标题'));
  assert.ok(g.items[1].title.includes('（未命名用例）'));
  assert.ok(g.items[1].detail.includes('api_id：ghost'));
});

checkFn('orphanLinks：坏行（null / 非对象 / 空 api_id）跳过不抛；links 非数组当空', () => {
  const bad = audit({ apis: [] }, [null, undefined, 'x', 42, [], { id: 1 }, { id: 2, api_id: '' }, { id: 3, api_id: '   ' }]);
  assert.strictEqual(bad.total, 0);
  assert.deepStrictEqual(bad.groups, []);
  for (const v of [undefined, null, 'links', 42, { id: 1, api_id: 'ghost' }]) {
    const r = audit({ apis: [] }, v);
    assert.strictEqual(r.total, 0);
  }
});

checkFn('orphanLinks：同 id 的重复关联行只算一次；不同 id 指向同一孤儿 api 各算一次', () => {
  const dupRow = audit(
    { apis: [] },
    [
      { id: 31, file_path: 'a.md', case_title: '用例', api_id: 'ghost' },
      { id: 31, file_path: 'a.md', case_title: '用例', api_id: 'ghost' }
    ]
  );
  assert.strictEqual(group(dupRow, 'orphanLinks').items.length, 1);
  const twoRows = audit(
    { apis: [] },
    [
      { id: 32, file_path: 'a.md', case_title: '用例', api_id: 'ghost' },
      { id: 33, file_path: 'a.md', case_title: '用例', api_id: 'ghost' }
    ]
  );
  assert.strictEqual(group(twoRows, 'orphanLinks').items.length, 2);
});

checkFn('orphanLinks：id 用 String 比对（数字 id 42 与 "42" 视为同一接口；指向已删接口的才报）', () => {
  const ok = audit({ apis: [R(42, { name: '数字 id 接口', method: 'GET', url: '/n' })] }, [
    { id: 41, file_path: 'a.md', case_title: '用例', api_id: '42' }
  ]);
  assert.strictEqual(ok.total, 0);
  const orphan = audit({ apis: [R('42', { name: '字符串 id 接口', method: 'GET', url: '/n' })] }, [
    { id: 43, file_path: 'a.md', case_title: '用例', api_id: 43 }
  ]);
  const g = group(orphan, 'orphanLinks');
  assert.ok(g && g.items.length === 1);
  assert.ok(g.items[0].detail.includes('api_id：43'));
  assert.strictEqual(g.items[0].nav.focus.caseTitle, '用例');
});

/* ============================================================
 * 3. orphanRefs —— 引用方记录里指向已不存在的目标
 * ============================================================ */
checkFn('orphanRefs：apis.siteId 不存在 → 定位到接口记录，detail 写清字段和目标 id', () => {
  const res = audit({
    apis: [R('a1', { name: '登录接口', method: 'GET', url: '/api/login', siteId: 's_gone' })],
    sites: [R('s1', { name: '站点', url: 'https://x' })]
  });
  assert.deepStrictEqual(keysOf(res), ['orphanRefs']);
  const g = group(res, 'orphanRefs');
  assert.strictEqual(g.title, '孤儿引用');
  assert.strictEqual(g.level, 'warn');
  assert.strictEqual(g.items.length, 1);
  const it = g.items[0];
  assert.strictEqual(it.title, '登录接口');
  assert.ok(it.detail.includes('引用了不存在的站点'));
  assert.ok(it.detail.includes('siteId：s_gone'));
  assert.strictEqual(it.collection, 'apis');
  assert.strictEqual(it.recordId, 'a1');
  assert.ok(isRecordNav(it.nav, 'apis', 'a1'));
});

checkFn('orphanRefs：apis.siteId 指向存在的站点 / 空值（""、null、undefined、纯空白）都不算孤儿', () => {
  const res = audit({
    apis: [
      R('a1', { name: '一', method: 'GET', url: '/1', siteId: 's1' }),
      R('a2', { name: '二', method: 'GET', url: '/2', siteId: '' }),
      R('a3', { name: '三', method: 'GET', url: '/3', siteId: null }),
      R('a4', { name: '四', method: 'GET', url: '/4' }),
      R('a5', { name: '五', method: 'GET', url: '/5', siteId: '   ' })
    ],
    sites: [R('s1', { name: '站点', url: 'https://x' })]
  });
  assert.strictEqual(res.total, 0);
  assert.deepStrictEqual(res.groups, []);
});

checkFn('orphanRefs：runs.apiRef 断链 → 定位到执行记录', () => {
  const res = audit({
    runs: [R('r1', { name: '回归', ranAt: NOW, apiRef: 'a_gone' })],
    apis: [R('a1', { name: '在的', method: 'GET', url: '/a' })]
  });
  const g = group(res, 'orphanRefs');
  assert.ok(g && g.items.length === 1);
  const it = g.items[0];
  assert.ok(it.detail.includes('引用了不存在的接口'));
  assert.ok(it.detail.includes('apiRef：a_gone'));
  assert.strictEqual(it.collection, 'runs');
  assert.strictEqual(it.recordId, 'r1');
  assert.ok(isRecordNav(it.nav, 'runs', 'r1'));
  // 反例：指向存在的接口 / 空引用
  const clean = audit({
    runs: [R('r1', { name: '回归', ranAt: NOW, apiRef: 'a1' }), R('r2', { name: '回归2', ranAt: NOW, apiRef: '' })],
    apis: [R('a1', { name: '在的', method: 'GET', url: '/a' })]
  });
  assert.strictEqual(clean.total, 0);
});

checkFn('orphanRefs：bugs 的 apiRef / siteId / runRef 三条断链各出一条，recordId 都是这条缺陷', () => {
  const res = audit({
    bugs: [R('b1', { name: '金额变字符串', apiRef: 'x_api', siteId: 'x_site', runRef: 'x_run' })]
  });
  const g = group(res, 'orphanRefs');
  assert.strictEqual(g.items.length, 3);
  const details = g.items.map((x) => x.detail).join('\n');
  assert.ok(details.includes('不存在的接口') && details.includes('apiRef：x_api'));
  assert.ok(details.includes('不存在的站点') && details.includes('siteId：x_site'));
  assert.ok(details.includes('不存在的执行记录') && details.includes('runRef：x_run'));
  for (const it of g.items) {
    assert.strictEqual(it.collection, 'bugs');
    assert.strictEqual(it.recordId, 'b1');
    assert.strictEqual(it.title, '金额变字符串');
    assert.ok(isRecordNav(it.nav, 'bugs', 'b1'));
  }
  assert.strictEqual(new Set(g.items.map((x) => x.key)).size, 3);
  // 反例：三条都指到存在的记录 / 留空
  const clean = audit({
    bugs: [R('b1', { name: '好缺陷', apiRef: 'a1', siteId: 's1', runRef: 'r1' }), R('b2', { name: '没关联', apiRef: '', siteId: null, runRef: undefined })],
    apis: [R('a1', { name: 'A', method: 'GET', url: '/a' })],
    sites: [R('s1', { name: 'S', url: 'https://s' })],
    runs: [R('r1', { name: 'R', ranAt: NOW })]
  });
  assert.strictEqual(clean.total, 0);
});

checkFn('orphanRefs：datasets（可选集合）的 runRef 断链会报；records.datasets 缺失 / 非数组时静默忽略', () => {
  const hit = audit({
    datasets: [R('d1', { name: '订单池', runRef: 'r_gone' })],
    runs: []
  });
  const g = group(hit, 'orphanRefs');
  assert.ok(g && g.items.length === 1);
  const it = g.items[0];
  assert.ok(it.detail.includes('不存在的执行记录'));
  assert.ok(it.detail.includes('runRef：r_gone'));
  assert.strictEqual(it.collection, 'datasets');
  assert.strictEqual(it.recordId, 'd1');
  assert.ok(isRecordNav(it.nav, 'datasets', 'd1'));
  // 反例：run 存在；datasets 缺键 / 非数组 / null 都不抛、不报
  const clean = audit({
    datasets: [R('d1', { name: '订单池', runRef: 'r1' })],
    runs: [R('r1', { name: 'R', ranAt: NOW })]
  });
  assert.strictEqual(clean.total, 0);
  for (const bad of [undefined, null, 'oops', 42, { d1: true }]) {
    const r = audit({ datasets: bad, runs: [] });
    assert.strictEqual(r.total, 0);
  }
});

checkFn('orphanRefs：flows.pageId 断链 → 定位到流程模板', () => {
  const res = audit({
    flows: [R('f1', { name: '登录流程', pageId: 'pg_gone', steps: JSON.stringify([{ actionId: 'goto', params: { url: '/login' } }]) })],
    pages: [R('pg1', { name: '登录页', url: '/login' })]
  });
  const g = group(res, 'orphanRefs');
  assert.ok(g && g.items.length === 1);
  const it = g.items[0];
  assert.ok(it.detail.includes('不存在的页面'));
  assert.ok(it.detail.includes('pageId：pg_gone'));
  assert.strictEqual(it.collection, 'flows');
  assert.strictEqual(it.recordId, 'f1');
  assert.ok(isRecordNav(it.nav, 'flows', 'f1'));
  // 反例：页面在 / 空 pageId
  const clean = audit({
    flows: [
      R('f1', { name: '登录流程', pageId: 'pg1', steps: '[]' }),
      R('f2', { name: '接口流程', kind: 'api', steps: '[]' }),
      R('f3', { name: '空', pageId: '', steps: '[]' })
    ],
    pages: [R('pg1', { name: '登录页', url: '/login' })]
  });
  assert.strictEqual(clean.total, 0);
});

checkFn('orphanRefs：flows.steps（JSON 字符串）里的 params.apiId 断链 → detail 写流程名 + 缺的 id', () => {
  const steps = JSON.stringify([
    { actionId: 'call', params: { apiId: 'a1', apiName: '登录', method: 'POST', path: '/api/login', as: 'loginResp' } },
    { actionId: 'call', params: { apiId: 'ghost_api', apiName: '已删接口', method: 'GET', path: '/api/old', as: 'oldResp' } }
  ]);
  const res = audit({
    flows: [R('f1', { name: '接口流程-1125', kind: 'api', steps })],
    apis: [R('a1', { name: '登录', method: 'POST', url: '/api/login' })]
  });
  const g = group(res, 'orphanRefs');
  assert.ok(g && g.items.length === 1);
  const it = g.items[0];
  assert.ok(it.detail.includes('流程「接口流程-1125」'));
  assert.ok(it.detail.includes('不存在的接口'));
  assert.ok(it.detail.includes('apiId：ghost_api'));
  assert.strictEqual(it.title, '接口流程-1125');
  assert.strictEqual(it.collection, 'flows');
  assert.strictEqual(it.recordId, 'f1');
  assert.ok(isRecordNav(it.nav, 'flows', 'f1'));
  // 反例：引用的接口都在
  const clean = audit({
    flows: [R('f1', { name: '接口流程', kind: 'api', steps: JSON.stringify([{ actionId: 'call', params: { apiId: 'a1' } }]) })],
    apis: [R('a1', { name: '登录', method: 'POST', url: '/api/login' })]
  });
  assert.strictEqual(clean.total, 0);
});

checkFn('orphanRefs：flows.steps 的 apiId 为数字 / apiIds 数组也认；重复缺的同一个 id 只算一次', () => {
  const steps = JSON.stringify([
    { actionId: 'call', params: { apiId: 42 } },
    { actionId: 'call', params: { apiIds: ['42', 'ghost1', 'ghost2', ''] } },
    { actionId: 'call', params: { apiId: 'ghost1' } },
    { actionId: 'other', params: { apiId: '', apiIds: null } }
  ]);
  const res = audit({
    flows: [R('f1', { name: '批量流程', kind: 'api', steps })],
    apis: [R(42, { name: '数字接口', method: 'GET', url: '/42' })]
  });
  const g = group(res, 'orphanRefs');
  assert.strictEqual(g.items.length, 2);
  const d = g.items.map((x) => x.detail).join('\n');
  assert.ok(d.includes('apiIds：ghost1'));
  assert.ok(d.includes('apiIds：ghost2'));
  assert.ok(!d.includes('apiId：42') && !d.includes('apiIds：42'), '数字 42 对应的接口存在，不该报');
  assert.notStrictEqual(g.items[0].key, g.items[1].key);
});

checkFn('orphanRefs：flows.steps 嵌套任意深度里的 apiId 也扫得到；steps 已是数组/对象也接受', () => {
  const res = audit({
    flows: [
      R('f1', { name: '深嵌套', kind: 'api', steps: JSON.stringify([{ a: { b: { c: { apiId: 'deep_ghost' } } } }]) }),
      R('f2', { name: '已经是数组', kind: 'api', steps: [{ actionId: 'call', params: { apiId: 'arr_ghost' } }] })
    ]
  });
  const g = group(res, 'orphanRefs');
  assert.strictEqual(g.items.length, 2);
  const d = g.items.map((x) => x.detail).join('\n');
  assert.ok(d.includes('deep_ghost'));
  assert.ok(d.includes('arr_ghost'));
  assert.ok(d.includes('流程「深嵌套」'));
  assert.ok(d.includes('流程「已经是数组」'));
});

checkFn('orphanRefs：flows.steps 坏 JSON / 空 / 怪类型 / 循环对象都不抛，也不误报', () => {
  const cyclic = [];
  cyclic.push(cyclic);
  const weird = [
    'not json {',
    '{bad',
    '',
    '   ',
    'null',
    '123',
    '"just a string"',
    '{}',
    '[]',
    null,
    undefined,
    42,
    true,
    cyclic
  ];
  for (const steps of weird) {
    const res = audit({ flows: [R('f1', { name: '坏步骤流程', steps, kind: 'api' })] });
    assert.strictEqual(group(res, 'orphanRefs'), null, '不该把坏 steps 当断链: ' + String(steps));
  }
});

/* ============================================================
 * 4. emptyFields —— 空关键字段（每记录最多一条汇总）
 * ============================================================ */
checkFn('emptyFields：apis 缺 url / name（含空白 / null / undefined）→ 一条汇总 item', () => {
  const res = audit({
    apis: [
      R('a1', { method: 'GET' }), // url + name 都缺
      R('a2', { name: '有名字', method: 'GET', url: '' }), // 只缺 url
      R('a3', { name: '   ', method: 'GET', url: null }) // 两个都缺
    ]
  });
  const g = group(res, 'emptyFields');
  assert.strictEqual(g.title, '空关键字段');
  assert.strictEqual(g.level, 'info');
  assert.strictEqual(g.items.length, 3, '每记录最多一条，不按字段拆');
  assert.strictEqual(g.items[0].detail, '缺少：url、name');
  assert.strictEqual(g.items[0].title, '（未命名 apis a1）');
  assert.strictEqual(g.items[0].collection, 'apis');
  assert.strictEqual(g.items[0].recordId, 'a1');
  assert.ok(isRecordNav(g.items[0].nav, 'apis', 'a1'));
  assert.strictEqual(g.items[1].detail, '缺少：url');
  assert.strictEqual(g.items[1].title, '有名字');
  assert.strictEqual(g.items[2].detail, '缺少：url、name');
  assert.strictEqual(g.items[2].title, '（未命名 apis a3）');
});

checkFn('emptyFields：apis 只缺 name → 「缺少：name」；字段齐全 / 非关键字段为空都不算', () => {
  const res = audit({
    apis: [
      R('a1', { url: '/api/x', method: 'GET' }),
      R('a2', { name: '齐的', url: '/api/y', method: 'GET', note: '', headers: '', siteId: '' })
    ]
  });
  const g = group(res, 'emptyFields');
  assert.strictEqual(g.items.length, 1);
  assert.strictEqual(g.items[0].detail, '缺少：name');
  assert.strictEqual(g.items[0].title, '（未命名 apis a1）');
});

checkFn('emptyFields：sites —— url 与 baseUrl 都空才算缺；填了任意一个就不算', () => {
  const res = audit({
    sites: [
      R('s1', { name: '两个都空', url: '', baseUrl: '   ' }),
      R('s2', { name: '只有 url', url: 'https://a' }),
      R('s3', { name: '只有 baseUrl', url: '', baseUrl: 'https://b' }),
      R('s4', { name: 'url 空白 baseUrl 有', url: '  ', baseUrl: 'https://c' })
    ]
  });
  const g = group(res, 'emptyFields');
  assert.strictEqual(g.items.length, 1);
  assert.strictEqual(g.items[0].detail, '缺少：url、baseUrl');
  assert.strictEqual(g.items[0].recordId, 's1');
});

checkFn('emptyFields：sqls 只认 sql；flows 认 steps 与 name；pages 认 name 与 url；bugs / runs 认 name', () => {
  const res = audit({
    sqls: [
      R('q1', { name: '查订单', sql: '   ' }),
      R('q2', { name: '查退款', sql: 'select 2' }),
      R('q3', { sql: 'select 3' }) // sql 有、name 空 → sqls 不查 name，不算缺
    ],
    flows: [
      R('f1', { name: '', steps: '' }),
      R('f2', { name: '有名字', steps: '[]' }),
      R('f3', { name: '缺步骤' }),
      R('f4', { name: '   ', steps: '[]' }),
      R('f5', { name: '空数组字符串', steps: '  ' })
    ],
    pages: [
      R('pg1', { url: '/login' }),
      R('pg2', { name: '登录页' }),
      R('pg3', { name: '登录页', url: '/login' }),
      R('pg4', { name: '  ', url: null })
    ],
    bugs: [R('b1', { name: '' }), R('b2', { name: '有名字' })],
    runs: [R('r1', { name: undefined, ranAt: NOW }), R('r2', { name: '有名字', ranAt: NOW })]
  });
  const g = group(res, 'emptyFields');
  const byId = {};
  for (const it of g.items) byId[it.collection + ':' + it.recordId] = it;
  assert.strictEqual(g.items.length, 10);
  assert.strictEqual(byId['sqls:q1'].detail, '缺少：sql');
  assert.strictEqual(byId['sqls:q3'], undefined, 'sqls 不把空 name 当空关键字段');
  assert.strictEqual(byId['flows:f1'].detail, '缺少：steps、name');
  assert.strictEqual(byId['flows:f3'].detail, '缺少：steps');
  assert.strictEqual(byId['flows:f4'].detail, '缺少：name');
  assert.strictEqual(byId['flows:f5'].detail, '缺少：steps');
  assert.strictEqual(byId['flows:f2'], undefined, 'steps "[]" 是非空字符串，不按空串处理');
  assert.strictEqual(byId['pages:pg1'].detail, '缺少：name');
  assert.strictEqual(byId['pages:pg2'].detail, '缺少：url');
  assert.strictEqual(byId['pages:pg4'].detail, '缺少：name、url');
  assert.strictEqual(byId['pages:pg4'].title, '（未命名 pages pg4）');
  assert.strictEqual(byId['bugs:b1'].detail, '缺少：name');
  assert.strictEqual(byId['runs:r1'].detail, '缺少：name');
  assert.strictEqual(byId['pages:pg3'], undefined);
  assert.strictEqual(byId['bugs:b2'], undefined);
  assert.strictEqual(byId['runs:r2'], undefined);
});

checkFn('emptyFields：datasets 不在「空关键字段」检查范围内；显示名优先 data.name，其次 title', () => {
  const res = audit({
    datasets: [R('d1', {})],
    apis: [R('a1', { url: '', name: '' }, '自定义标题'), R('a2', { url: '', name: '' }, '(未命名)')]
  });
  const g = group(res, 'emptyFields');
  assert.strictEqual(g.items.length, 2);
  assert.strictEqual(g.items[0].title, '自定义标题');
  assert.strictEqual(g.items[1].title, '（未命名 apis a2）');
  assert.ok(g.items.every((x) => x.collection === 'apis'));
});

/* ============================================================
 * 5. staleRuns —— ranAt 早于 now - 365 天
 * ============================================================ */
checkFn('staleRuns：400 天前的执行记录 → detail 写天数与记录日期，可点回 runs 记录', () => {
  const at = NOW - 400 * DAY;
  const res = audit({ runs: [R('r_old', { name: '老回归', ranAt: at })] });
  assert.deepStrictEqual(keysOf(res), ['staleRuns']);
  const g = group(res, 'staleRuns');
  assert.strictEqual(g.title, '很旧的执行记录');
  assert.strictEqual(g.level, 'info');
  assert.strictEqual(g.items.length, 1);
  const it = g.items[0];
  assert.strictEqual(it.title, '老回归');
  assert.strictEqual(it.detail, '距现在 400 天没更新了（记录于 ' + ymd(at) + '）');
  assert.ok(/^距现在 \d+ 天没更新了（记录于 \d{4}-\d{2}-\d{2}）$/.test(it.detail));
  assert.strictEqual(it.collection, 'runs');
  assert.strictEqual(it.recordId, 'r_old');
  assert.ok(isRecordNav(it.nav, 'runs', 'r_old'));
});

checkFn('staleRuns：365 天边界 —— 正好 365 天整不算旧，早 1 毫秒算旧（365 天），晚 1 毫秒不算', () => {
  const cutoff = NOW - 365 * DAY;
  const atCut = audit({ runs: [R('r1', { name: '正好一年', ranAt: cutoff })] });
  assert.strictEqual(atCut.total, 0);
  const justOld = audit({ runs: [R('r2', { name: '刚过一年', ranAt: cutoff - 1 })] });
  const g = group(justOld, 'staleRuns');
  assert.ok(g && g.items.length === 1);
  assert.ok(g.items[0].detail.startsWith('距现在 365 天没更新了（记录于 '));
  const justNew = audit({ runs: [R('r3', { name: '差一点', ranAt: cutoff + 1 })] });
  assert.strictEqual(justNew.total, 0);
  const recent = audit({ runs: [R('r4', { name: '昨天', ranAt: NOW - DAY }), R('r5', { name: '现在', ranAt: NOW }), R('r6', { name: '未来', ranAt: NOW + DAY })] });
  assert.strictEqual(recent.total, 0);
});

checkFn('staleRuns：天数向下取整（365 天多一点仍是 365 天），数字字符串 ranAt 也认', () => {
  const a = NOW - (400 * DAY + 5 * 3600 * 1000);
  const res = audit({ runs: [R('r1', { name: '四百天零五小时', ranAt: a }), R('r2', { name: '字符串时间', ranAt: String(NOW - 500 * DAY) })] });
  const g = group(res, 'staleRuns');
  assert.strictEqual(g.items.length, 2);
  assert.strictEqual(g.items[0].detail, '距现在 400 天没更新了（记录于 ' + ymd(a) + '）');
  assert.ok(g.items[1].detail.startsWith('距现在 500 天没更新了（记录于 '));
});

checkFn('staleRuns：ranAt 非法（空串 / 字母 / NaN / Infinity / null / 对象 / 数组 / 布尔 / 0 / 负数）不抛也不报', () => {
  const bads = ['', '   ', 'abc', NaN, Infinity, -Infinity, null, undefined, {}, [], true, false, 0, -1000];
  const runs = bads.map((v, i) => R('r' + i, { name: '非法时间' + i, ranAt: v }));
  const res = audit({ runs });
  assert.strictEqual(group(res, 'staleRuns'), null);
  assert.strictEqual(res.total, 0);
});

checkFn('staleRuns：只报旧的；没名字的旧记录 title 用兜底显示名', () => {
  const old = NOW - 500 * DAY;
  const res = audit({
    runs: [
      R('r_new', { name: '新的', ranAt: NOW - 10 * DAY }),
      R('r_old', { name: '旧的', ranAt: old }),
      R('r_nameless', { ranAt: old })
    ]
  });
  const g = group(res, 'staleRuns');
  assert.strictEqual(g.items.length, 2);
  assert.deepStrictEqual(g.items.map((x) => x.recordId), ['r_old', 'r_nameless']);
  assert.strictEqual(g.items[1].title, '（未命名 runs r_nameless）');
});

/* ============================================================
 * 6. 容错 / 去重 / 聚合 / 不改入参
 * ============================================================ */
checkFn('坏入参：auditData() / null / 字符串 / 数字 / 数组 / 空对象 → 不抛，返回空报告', () => {
  for (const bad of [undefined, null, 'x', 42, [], true]) {
    const res = auditData(bad);
    assert.strictEqual(res.total, 0);
    assert.deepStrictEqual(res.groups, []);
    assert.deepStrictEqual(res.counts, { dupApis: 0, orphanLinks: 0, orphanRefs: 0, emptyFields: 0, staleRuns: 0 });
  }
  assert.strictEqual(auditData().total, 0);
  assert.strictEqual(auditData({}).total, 0);
});

checkFn('坏入参：records 不是对象 / records 各值不是数组 / now 非法 → 当空处理不抛', () => {
  for (const records of [null, 'x', 42, [], { apis: null, sites: 'oops', runs: 5, bugs: { length: 2 }, flows: true, pages: {}, sqls: 0 }]) {
    const res = auditData({ records, links: [], now: 'not-a-number' });
    assert.strictEqual(res.total, 0);
    assert.deepStrictEqual(res.groups, []);
  }
});

checkFn('坏记录：null / 原始值 / 数组 / 缺 id / 空 id / 对象 id 跳过；data 非对象当 {} 不抛', () => {
  const res = audit({
    apis: [null, undefined, 1, 'x', true, [], { title: '没 id', data: {} }, { id: '', data: {} }, { id: '   ', data: {} }, { id: {}, data: {} }, { id: [], data: {} }]
  });
  assert.strictEqual(res.total, 0);
  const res2 = audit({ apis: [{ id: 'a1', data: null }, { id: 'a2', data: 'bad' }, { id: 'a3' }] });
  const g = group(res2, 'emptyFields');
  assert.strictEqual(g.items.length, 3);
  assert.ok(g.items.every((x) => x.detail === '缺少：url、name'));
  assert.ok(g.items.every((x) => x.title.indexOf('a') >= 0));
});

checkFn('重复 id 去重：同集合里同一 id 出现两次只算一条（不把自己算成重复接口 / 不双报）', () => {
  const same = audit({
    apis: [
      R('a1', { name: '登录', method: 'GET', url: '/api/x' }),
      R('a1', { name: '登录', method: 'GET', url: '/api/x' })
    ]
  });
  assert.strictEqual(same.total, 0);
  const numStr = audit({
    apis: [
      R(42, { name: '甲', method: 'GET', url: '/api/x' }),
      R('42', { name: '乙', method: 'GET', url: '/api/x' })
    ]
  });
  assert.strictEqual(numStr.total, 0);
  const empty = audit({
    apis: [R('b', {}), R('b', { name: '后来者', url: '/x' })],
    runs: [R('r1', { name: '', ranAt: NOW - 500 * DAY }), R('r1', { name: '重复', ranAt: NOW - 500 * DAY })]
  });
  assert.strictEqual(group(empty, 'emptyFields').items.length, 2, 'apis b + runs r1');
  assert.strictEqual(group(empty, 'emptyFields').items[0].detail, '缺少：url、name');
  assert.strictEqual(group(empty, 'staleRuns').items.length, 1);
});

checkFn('聚合：五类同时命中 → groups 顺序固定（dupApis→orphanLinks→orphanRefs→emptyFields→staleRuns）、counts/total 对得上', () => {
  const records = {
    apis: [
      R('a1', { name: '登录A', method: 'GET', url: '/api/login', siteId: 's_missing' }),
      R('a2', { name: '登录B', method: ' get ', url: ' /api/login ' }),
      R('a3', { name: '坏接口' })
    ],
    sites: [],
    sqls: [R('q1', { name: '查订单', sql: '' })],
    flows: [R('f1', { name: '接口流程', kind: 'api', steps: JSON.stringify([{ actionId: 'call', params: { apiId: 'missing_api' } }]) })],
    pages: [],
    runs: [
      R('r_old', { name: '老回归', ranAt: NOW - 400 * DAY, apiRef: 'missing_api' }),
      R('r_bad', { ranAt: NOW })
    ],
    bugs: [R('b1', { name: '缺陷1', siteId: 's_missing', apiRef: 'missing_api', runRef: 'r_missing' })],
    datasets: [R('d1', { name: '订单池', runRef: 'r_missing' })]
  };
  const links = [{ id: 1, file_path: 'a.md', case_title: '用例A', api_id: 'ghost_api' }];
  const res = audit(records, links);
  assert.deepStrictEqual(keysOf(res), ['dupApis', 'orphanLinks', 'orphanRefs', 'emptyFields', 'staleRuns']);
  assert.deepStrictEqual(
    res.groups.map((g) => g.level),
    ['warn', 'warn', 'warn', 'info', 'info']
  );
  assert.deepStrictEqual(
    res.groups.map((g) => g.title),
    ['重复接口', '孤儿关联', '孤儿引用', '空关键字段', '很旧的执行记录']
  );
  assert.strictEqual(new Set(res.groups.map((g) => g.desc)).size, 5);
  assert.ok(res.groups.every((g) => g.desc && g.desc.length > 10));
  assert.deepStrictEqual(res.counts, { dupApis: 2, orphanLinks: 1, orphanRefs: 7, emptyFields: 3, staleRuns: 1 });
  assert.strictEqual(res.total, 14);
  assert.strictEqual(
    res.groups.reduce((n, g) => n + g.items.length, 0),
    res.total
  );
  for (const g of res.groups) {
    assert.strictEqual(g.items.length, res.counts[g.key]);
    const keys = g.items.map((x) => x.key);
    assert.ok(keys.every((k) => typeof k === 'string' && k.length > 0));
    assert.strictEqual(new Set(keys).size, keys.length, g.key + ' 组内有重复 key');
    for (const it of g.items) {
      assert.ok(typeof it.title === 'string' && it.title.length > 0);
      assert.ok(typeof it.detail === 'string' && it.detail.length > 0);
      if (g.key !== 'orphanLinks') {
        assert.ok(it.collection && it.recordId, g.key + ' 的 item 要能定位到记录');
        assert.ok(isRecordNav(it.nav, it.collection, it.recordId));
      }
    }
  }
  assert.deepStrictEqual(group(res, 'dupApis').items.map((x) => x.recordId), ['a1', 'a2']);
  assert.deepStrictEqual(group(res, 'orphanRefs').items.map((x) => x.collection + ':' + x.recordId), [
    'apis:a1',
    'runs:r_old',
    'bugs:b1',
    'bugs:b1',
    'bugs:b1',
    'datasets:d1',
    'flows:f1'
  ]);
  assert.deepStrictEqual(group(res, 'emptyFields').items.map((x) => x.collection + ':' + x.recordId), ['apis:a3', 'sqls:q1', 'runs:r_bad']);
  assert.deepStrictEqual(group(res, 'staleRuns').items.map((x) => x.recordId), ['r_old']);
});

checkFn('默认现在：不传 now 用 Date.now() —— 400 天前算旧、10 天前不算；now 非法也回落当前时间', () => {
  const realNow = Date.now();
  for (const extra of [{}, { now: undefined }, { now: 'not-a-number' }, { now: null }]) {
    const res = auditData({
      records: {
        runs: [
          R('r_old', { name: '一年前', ranAt: realNow - 400 * DAY }),
          R('r_new', { name: '十天前', ranAt: realNow - 10 * DAY })
        ]
      },
      ...extra
    });
    const g = group(res, 'staleRuns');
    assert.ok(g && g.items.length === 1, 'JSON ' + JSON.stringify(extra));
    assert.strictEqual(g.items[0].recordId, 'r_old');
  }
});

checkFn('records 缺键当空数组：只传 links 时 apis 为空 → 挂着 api_id 的关联行按孤儿报（不抛）', () => {
  const res = auditData({ links: [{ id: 1, file_path: 'a.md', case_title: '用例', api_id: 'p1' }] });
  const g = group(res, 'orphanLinks');
  assert.ok(g && g.items.length === 1);
  assert.ok(g.items[0].detail.includes('api_id：p1'));
});

checkFn('只输出命中的组：只有 staleRuns 命中时 groups 只有它', () => {
  const res = audit({ runs: [R('r1', { name: '老', ranAt: NOW - 400 * DAY })] });
  assert.deepStrictEqual(keysOf(res), ['staleRuns']);
  assert.strictEqual(res.counts.dupApis, 0);
  assert.strictEqual(res.total, 1);
});

checkFn('不修改入参：records / links 传给 auditData 前后深比较一致', () => {
  const input = {
    records: clone(CLEAN.records),
    links: clone(CLEAN.links),
    now: NOW
  };
  // 故意放坏数据与可被误改的引用
  input.records.apis.push(R('a_bad', { name: '', method: ' get ', url: ' /api/login ', siteId: 's_gone' }));
  input.records.flows.push(R('f_bad', { name: '坏流程', steps: '{bad json', pageId: 'pg_gone' }));
  input.links.push({ id: 9, file_path: '', case_title: '', api_id: 'ghost' });
  const before = clone(input);
  const res = auditData(input);
  assert.ok(res.total > 0);
  assert.deepStrictEqual(input, before);
});

/* ============================================================
 * 7. 源码契约：shared/dataHealth.js
 * ============================================================ */
const dataHealthSrc = read('shared/dataHealth.js');
const cardSrc = read('src/components/DataHealthCard.tsx');
const toolboxSrc = read('src/pages/Toolbox.tsx');
const appSrc = read('src/App.tsx');
const cssSrc = read('src/styles/13-datahealth.css');

checkFn('shared/dataHealth.js：纯函数零依赖（无 require / import / fs / electron / 网络 / 存储 / 日志）', () => {
  assert.ok(!/\brequire\s*\(/.test(dataHealthSrc), '不应有 require 调用');
  assert.ok(!/^\s*import\s/m.test(dataHealthSrc), '不应有 import');
  assert.ok(!/\b(electron|ipcRenderer|fs|http|https|fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB)\b/.test(dataHealthSrc));
  assert.ok(!/console\./.test(dataHealthSrc));
  assert.ok(/module\.exports\s*=\s*\{[^}]*auditData/.test(dataHealthSrc), '应导出 auditData');
});

checkFn('shared/dataHealth.js：不含任何写入 API 名字', () => {
  assert.ok(!/saveRecord|removeRecord|deleteRecord|removeRecords|saveSettings|linkSave|linkRemove|linksRemove|\.prune\b|\.delete\b|\.remove\b|\.save\b/.test(dataHealthSrc));
});

/* ============================================================
 * 8. 源码契约：DataHealthCard.tsx / Toolbox.tsx / App.tsx
 * ============================================================ */
checkFn('DataHealthCard：import auditData（shared）+ OnNavigate（route）+ api', () => {
  assert.ok(/import\s*\{\s*auditData\s*\}\s*from\s*'\.\.\/\.\.\/shared\/dataHealth'/.test(cardSrc));
  assert.ok(/import type \{ OnNavigate \} from '\.\.\/route'/.test(cardSrc));
  assert.ok(/import api from '\.\.\/api'/.test(cardSrc));
});

checkFn('DataHealthCard：文案齐全（数据体检 / 开始体检 / 重新体检 / 去看看 / 只读说明 / 干净态 / 截断与关联表提示）', () => {
  for (const t of [
    '数据体检',
    '开始体检',
    '重新体检',
    '去看看',
    '只在本机读取记录做检查，不会修改或删除任何数据',
    '数据很干净：没发现这些问题 ✓',
    '关联表没读到',
    '只扫了已载入的前',
    '还有未载入数据',
    '部分集合只扫了已载入的记录',
    '体检没跑成'
  ]) {
    assert.ok(cardSrc.includes(t), '缺少文案：' + t);
  }
});

checkFn('DataHealthCard：只读 —— 只调用 api.records 与 api.linksAll，没有任何写入 API / 存储 / 定时器 / 日志', () => {
  // 注释里也会提到这两个只读通道，所以按「出现过的不同方法名」比对：只允许 records / linksAll
  const calls = [...new Set([...cardSrc.matchAll(/\bapi\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))];
  assert.deepStrictEqual(calls.slice().sort(), ['linksAll', 'records']);
  const forbidden = /saveRecord|removeRecord|deleteRecord|removeRecords|saveSettings|savesSettings|linkSave|linkRemove|linksRemove|linkPrune|linksPrune|trashPurge|clearTrash|\.save\b|\.remove\b|\.delete\b|\.prune\b|localStorage|sessionStorage|indexedDB|setInterval|setTimeout|console\./i;
  const m = cardSrc.match(forbidden);
  assert.strictEqual(m, null, '命中禁止项：' + (m && m[0]));
});

checkFn('DataHealthCard：取数用 Promise.allSettled 容错，truncated/total 读回包，linksAll catch 成空数组', () => {
  assert.ok(cardSrc.includes('Promise.allSettled'));
  assert.ok(/\.catch\(\(e: any\) => \(\{ ok: false, rows: \[\], error:/.test(cardSrc));
  assert.ok(cardSrc.includes('truncated') && cardSrc.includes('total'));
  assert.ok(/auditData\(\{ records, links: linksRes\.rows, now \}\)/.test(cardSrc));
  assert.ok(cardSrc.includes("COLLECTION_KEYS = ['apis', 'sites', 'sqls', 'flows', 'pages', 'runs', 'bugs', 'datasets']"));
});

checkFn('DataHealthCard：手动点击才扫（useEffect 里不调 runAudit / 读接口，无轮询），结果只在 useState', () => {
  assert.ok(cardSrc.includes('onClick={runAudit}'));
  const effects = [...cardSrc.matchAll(/useEffect\(\(\)\s*=>\s*\{([\s\S]*?)\},\s*\[\]\)/g)].map((m) => m[1]);
  assert.ok(effects.length >= 1, '应能找到 useEffect（清理用）');
  for (const body of effects) {
    assert.ok(!/runAudit|api\.records|api\.linksAll/.test(body), 'useEffect 里不应自动扫描');
  }
  assert.ok(cardSrc.includes('useState<ScanReport | null>(null)'));
  assert.ok(!/localStorage|sessionStorage|saveSettings/.test(cardSrc));
});

checkFn('DataHealthCard：onNavigate 可选 —— 没传不渲染按钮；有 nav 或 collection+recordId 才出「去看看」', () => {
  assert.ok(/const route = onNavigate \? routeOf\(item\) : null;/.test(cardSrc));
  assert.ok(cardSrc.includes('const routeOf =') || cardSrc.includes('function routeOf'));
  assert.ok(cardSrc.includes('if (item.nav) return item.nav;'));
  assert.ok(cardSrc.includes('if (item.collection && item.recordId)'));
  assert.ok(/onClick=\{\(\) => onNavigate && onNavigate\(route\)\}/.test(cardSrc));
  assert.ok(cardSrc.includes('{route ? ('));
});

checkFn('DataHealthCard：加载中 loading + 加载文案；重新体检按钮在结果出来后替换开始体检', () => {
  assert.ok(/loading=\{loading\}/.test(cardSrc));
  assert.ok(cardSrc.includes("report ? '重新体检' : '开始体检'"));
  assert.ok(cardSrc.includes('正在读取本地记录，逐项检查…'));
});

checkFn('Toolbox：接进 DataHealthCard、签名接收 onNavigate、有「数据体检」整行宽卡片与副标题', () => {
  assert.ok(toolboxSrc.includes("import DataHealthCard from '../components/DataHealthCard';"));
  assert.ok(toolboxSrc.includes("import type { OnNavigate } from '../route';"));
  assert.ok(/export default function Toolbox\(\{ onNavigate \}: \{ onNavigate\?: OnNavigate \}\)/.test(toolboxSrc));
  assert.ok(toolboxSrc.includes('<DataHealthCard onNavigate={onNavigate} />'));
  assert.ok(toolboxSrc.includes('数据体检'));
  assert.ok(toolboxSrc.includes('查重复接口 / 孤儿引用 / 空关键字段 / 陈年执行记录，只读不改数据'));
  // 「数据体检」卡片是 .tool-card.wide，且紧贴在卡片标题之后、DataHealthCard 之前
  const cardBlock = /<div className="tool-card wide">\s*<div className="tool-card-title">\s*数据体检\s*<span className="muted"[\s\S]{0,400}?<\/span>\s*<\/div>\s*<DataHealthCard onNavigate=\{onNavigate\} \/>\s*<\/div>/.exec(toolboxSrc);
  assert.ok(cardBlock, '数据体检卡片结构不对（应为 .tool-card.wide + 标题 + DataHealthCard）');
});

checkFn('Toolbox：布局顺序 —— 数据脱敏之后、正则表达式之前；原有卡片 / 文案 / 脱敏逻辑全部还在', () => {
  const iRedact = toolboxSrc.indexOf('<div className="tool-card-title">\n          数据脱敏');
  const iHealth = toolboxSrc.indexOf('数据体检');
  const iRegex = toolboxSrc.indexOf('正则表达式');
  assert.ok(iRedact > 0 && iHealth > iRedact && iRegex > iHealth, '顺序应为 数据脱敏 → 数据体检 → 正则表达式');
  for (const t of [
    '时间计算',
    'Base64',
    'URL 编解码',
    '哈希',
    '时间戳',
    '随机密码 / UUID',
    '数据脱敏',
    '一键脱敏',
    '账号类也打码',
    '复制结果',
    '已识别为 JSON · 输出仍是合法 JSON',
    '数据脱敏只用内置规则在本机打码',
    '正则表达式',
    '说明',
    '离线可用'
  ]) {
    assert.ok(toolboxSrc.includes(t), 'Toolbox 原有文案丢了：' + t);
  }
  assert.ok(toolboxSrc.includes("import { redactPasted } from '../../shared/redactTool';"));
  assert.ok(/const doRedact = \(\) => \{[\s\S]{0,400}redactPasted\(redactIn, \{ maskAccounts: redactAccounts \}\)/.test(toolboxSrc));
  assert.ok(/const toggleRedactAccounts = \(v: boolean\) => \{/.test(toolboxSrc));
});

checkFn('App.tsx：toolbox 路由传 onNavigate={setRoute}（只此一处），不再是无参 <Toolbox />', () => {
  assert.ok(appSrc.includes('toolbox: () => <Toolbox onNavigate={setRoute} />'));
  assert.ok(!appSrc.includes('toolbox: () => <Toolbox />'));
  assert.strictEqual((appSrc.match(/toolbox:\s*\(\)\s*=>/g) || []).length, 1);
  assert.ok(appSrc.includes("import Toolbox from './pages/Toolbox';"));
  // 参考写法仍在：其它页面照样拿到 setRoute
  assert.ok(appSrc.includes('data: () => <DataTool onNavigate={setRoute} />'));
  assert.ok(appSrc.includes('codescan: () => <CodeScanPage onNavigate={setRoute} />'));
  assert.ok(appSrc.includes('report: () => <ReportPage onNavigate={setRoute} />'));
});

/* ============================================================
 * 9. 样式契约：src/styles/13-datahealth.css
 * ============================================================ */
checkFn('13-datahealth.css：.datahealth- 前缀的布局 / 分组 / 条目 / 按钮 / 成功 / 错误 / 提示类都在', () => {
  for (const sel of [
    '.datahealth-root',
    '.datahealth-bar',
    '.datahealth-note',
    '.datahealth-summary',
    '.datahealth-summary-total',
    '.datahealth-chip.datahealth-warn',
    '.datahealth-chip.datahealth-info',
    '.datahealth-groups',
    '.datahealth-group',
    '.datahealth-group-head',
    '.datahealth-group-title',
    '.datahealth-group-count',
    '.datahealth-group-desc',
    '.datahealth-items',
    '.datahealth-item',
    '.datahealth-item-main',
    '.datahealth-item-title',
    '.datahealth-item-detail',
    '.datahealth-go',
    '.datahealth-clean',
    '.datahealth-clean-title',
    '.datahealth-clean-meta',
    '.datahealth-notice',
    '.datahealth-error',
    '.datahealth-foot'
  ]) {
    assert.ok(cssSrc.includes(sel), 'CSS 缺少选择器：' + sel);
  }
});

checkFn('13-datahealth.css：hover / focus-visible / 窄屏换行 / 减少动效都在', () => {
  assert.ok(/\.datahealth-item:hover/.test(cssSrc));
  assert.ok(/\.datahealth-go:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--primary\)/.test(cssSrc));
  assert.ok(cssSrc.includes('@media (max-width: 720px)'));
  assert.ok(/@media \(max-width: 720px\)\s*\{[\s\S]*?flex-wrap:\s*wrap/.test(cssSrc));
  assert.ok(cssSrc.includes('@media (prefers-reduced-motion: reduce)'));
});

checkFn('13-datahealth.css：颜色只用 var(--…) tokens —— 无 hex / rgb / rgba / hsl，无 .ant-* 全局覆盖，无 11.5px / !important', () => {
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(cssSrc), '出现 hex 颜色');
  assert.ok(!/\brgba?\s*\(/i.test(cssSrc), '出现 rgb/rgba');
  assert.ok(!/\bhsla?\s*\(/i.test(cssSrc), '出现 hsl/hsla');
  assert.ok(!/\.ant-/.test(cssSrc), '不应覆盖 .ant-* 类');
  assert.ok(!/11\.5px/.test(cssSrc), '不应写 11.5px');
  assert.ok(!/!important/.test(cssSrc), '不应 !important');
  // 所有着色属性（color / background / border* / outline）的值都必须带 var(--token)
  const declRe = /(?:^|[;{\s])(color|background|background-color|border|border-color|border-top|border-bottom|outline)\s*:\s*([^;]+);/g;
  let m;
  let checked = 0;
  while ((m = declRe.exec(cssSrc))) {
    const val = m[2].trim();
    if (/^(none|inherit|transparent)$/.test(val)) continue;
    checked++;
    assert.ok(/var\(--[a-z0-9-]+/.test(val), '非 token 颜色：' + m[1] + ': ' + val);
  }
  assert.ok(checked > 20, '检查到的着色声明太少：' + checked);
  // warn 用 warning 系 token，info 用 muted，成功态用 success 系
  assert.ok(cssSrc.includes('var(--warning)') && cssSrc.includes('var(--warning-soft)') && cssSrc.includes('var(--warning-line)'));
  assert.ok(cssSrc.includes('var(--muted)'));
  assert.ok(cssSrc.includes('var(--success-soft)') && cssSrc.includes('var(--success-line)') && cssSrc.includes('var(--success-text)'));
});

checkFn('13-datahealth.css：组件里用到的 datahealth- 类名在 CSS 里都有定义；所有类名以 datahealth- 开头', () => {
  const used = new Set([...cardSrc.matchAll(/\bdatahealth-[a-z0-9-]+/g)].map((m) => m[0]));
  assert.ok(used.size >= 20, '组件里的 datahealth- 类名太少：' + used.size);
  for (const cls of used) {
    assert.ok(cssSrc.includes('.' + cls), 'CSS 缺少类：.' + cls);
  }
  // 组件里新写的样式类都得是 datahealth- 前缀；只复用全站既有的 muted / mono 工具类
  const sharedUtils = new Set(['muted', 'mono']);
  const classNames = [...cardSrc.matchAll(/className="([^"]+)"/g)].map((m) => m[1]);
  for (const raw of classNames) {
    for (const c of raw.split(/\s+/).filter(Boolean)) {
      assert.ok(c.startsWith('datahealth-') || sharedUtils.has(c), '组件 className 不是 datahealth- 前缀：' + c);
    }
  }
  // CSS 里所有类选择器都以 .datahealth- 开头
  const selectors = [...cssSrc.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((m) => m[1]);
  for (const c of selectors) assert.ok(c.startsWith('datahealth-'), 'CSS 出现非 datahealth- 类：.' + c);
});

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 工具箱 · 数据体检 测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
