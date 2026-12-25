'use strict';
/**
 * shared/reportDiff.js —— 两份 Allure 报告的回归对比（纯函数，不碰 fs / electron）。
 *
 * 用途：「报告分析 → Flaky 追踪」里把最近两次执行放一起比：
 *   新增失败（红了）/ 已修复（绿了）/ 仍失败（还红着）/ 新增通过（这次多出来的绿）
 *   / 消失（基准有、本次没了）。
 *
 * 为什么放 shared/：主进程（electron/ipc/ipc-allure.js）直接 require 它算 diff，
 * 单测也能脱离 Electron 直接跑；它只用 JS 内建，渲染层真要引也不违规。
 *
 * ============================================================
 * 口径（唯一事实源，改之前先看这里）
 * ============================================================
 * 1. **key**：`t.fullName || t.name`（与 electron/allure.js 的 trackFlaky 同一条）。
 *    两个都为空的条目直接忽略 —— 没有身份的东西没法配对。
 *
 * 2. **状态归并**（输入状态先转小写再比）：
 *      failed / broken  → 失败（broken = 异常/报错，同样算挂）
 *      passed           → 通过
 *      skipped / unknown / 空 / 不认识的 → 其他（不算失败也不算通过）
 *
 * 3. **同一份报告里同一个 key 出现多次**（重跑 / 重试会产生多条 result）：
 *    按「失败 > 通过 > 其他」取最严重的那个状态，只要有一轮挂了就算这次挂了；
 *    同级取先出现的那条。统计数（oldStats/newStats）仍按原始条目逐条计数，
 *    与 allure.summarize 的 total 对齐。
 *
 * 4. **分类**（old = 基准，new = 本次）：
 *      newFail     本次失败，基准不是失败（基准通过，或基准里根本没有这个 key）
 *      fixed       基准失败，本次通过
 *      stillFail   基准失败，本次也失败
 *      newPass     本次通过，基准里没有这个 key（真正的「新增通过用例」）
 *      disappeared 基准里有，本次没有
 *    其余组合不进任何桶（既不红也不绿）：
 *      - 两次都通过：没变化；
 *      - 两次都 skipped/unknown：没变化；
 *      - 基准通过/其他 → 本次 skipped/unknown：本次没给出结论，不算修复也不算失败；
 *      - 基准 skipped/unknown → 本次通过：基准里它已经存在，不算「新增通过」；
 *      - 基准 failed/broken → 本次 skipped/unknown：本次没跑出结论，不算修复、也不算仍失败；
 *      - 基准没有 → 本次 skipped/unknown：同上，不单列。
 *    即：skipped / unknown 永远不会被算成失败或通过，只作为 oldStatus/status 展示。
 *
 * 5. **排序**：每个桶内部按 key 的码点升序（`<` / `>` 比较，不依赖 locale），
 *    同一份输入永远得到同一顺序，方便测试也方便人对着看。
 *
 * 6. **输出体积**：只回桶里的条目摘要 `{ key, name, status, oldStatus, suite }`，
 *    不带 trace / steps / attachments 这些大字段。
 *    - status：本次的原始状态（passed/failed/broken/skipped/unknown）；disappeared 为 ''；
 *    - oldStatus：基准的原始状态；基准里没有时为 ''；
 *    - suite：Allure 的 suite 标签（可能为空串），给界面做小字用。
 *    另附 oldStats / newStats 两份计数（total/passed/failed/broken/skipped/unknown），
 *    给「基准 / 本次」两张卡显示总数、通过、失败数用。
 */

/** 状态归类：失败 / 通过 / 其他 */
const FAIL = 'fail';
const PASS = 'pass';
const OTHER = 'other';

/** 同一 key 多条结果时的合并优先级：失败 > 通过 > 其他 */
const RANK = { [FAIL]: 3, [PASS]: 2, [OTHER]: 1 };

/** 原始状态（小写化）→ 归类 */
function classOf(status) {
  const s = String(status === undefined || status === null ? '' : status)
    .trim()
    .toLowerCase();
  if (s === 'failed' || s === 'broken') return FAIL;
  if (s === 'passed') return PASS;
  return OTHER;
}

/** 计数（形状对齐 allure.summarize 的前几个字段；不含耗时） */
function emptyStats() {
  return { total: 0, passed: 0, failed: 0, broken: 0, skipped: 0, unknown: 0 };
}

function countStats(tests) {
  const s = emptyStats();
  for (const t of Array.isArray(tests) ? tests : []) {
    if (!t || typeof t !== 'object') continue;
    s.total++;
    const st = String(t.status || '').trim().toLowerCase();
    if (st === 'passed') s.passed++;
    else if (st === 'failed') s.failed++;
    else if (st === 'broken') s.broken++;
    else if (st === 'skipped') s.skipped++;
    else s.unknown++;
  }
  return s;
}

/**
 * 把 tests 数组按 key 建索引（同 key 多条 → 取最严重状态，见文件头第 3 条）。
 * @returns {Map<string, {key:string, name:string, status:string, cls:string, suite:string}>}
 */
function indexTests(tests) {
  const map = new Map();
  for (const t of Array.isArray(tests) ? tests : []) {
    if (!t || typeof t !== 'object') continue;
    const rawKey = t.fullName || t.name;
    const key = rawKey === undefined || rawKey === null ? '' : String(rawKey);
    if (!key.trim()) continue;
    const status = String(t.status === undefined || t.status === null ? '' : t.status)
      .trim()
      .toLowerCase();
    const cls = classOf(status);
    const name = String(t.name || key);
    const suite = String(t.suite || '');
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { key, name, status, cls, suite });
    } else if (RANK[cls] > RANK[prev.cls]) {
      // 更严重的覆盖状态；name/suite 保留先出现那条的（同 key 的名字本来就一样）
      map.set(key, { key, name: prev.name || name, status, cls, suite: prev.suite || suite });
    }
  }
  return map;
}

/** 桶内排序：key 码点升序（稳定、与 locale 无关） */
function byKey(a, b) {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

/** 生成一条摘要（只挑小字段，绝不把整条 test 塞进去） */
function makeItem(entry, status, oldStatus) {
  return {
    key: entry.key,
    name: entry.name,
    status,
    oldStatus,
    suite: entry.suite || ''
  };
}

/**
 * 对比两份报告的用例列表。
 *
 * @param {any[]} oldTests 基准（较早）那次执行的 tests
 * @param {any[]} newTests 本次（较新）那次执行的 tests
 * @returns {{
 *   ok: true,
 *   summary: { newFail:number, fixed:number, stillFail:number, newPass:number, disappeared:number },
 *   newFail: any[], fixed: any[], stillFail: any[], newPass: any[], disappeared: any[],
 *   oldStats: {total:number, passed:number, failed:number, broken:number, skipped:number, unknown:number},
 *   newStats: {total:number, passed:number, failed:number, broken:number, skipped:number, unknown:number}
 * }}
 */
function diffReports(oldTests, newTests) {
  const oldList = Array.isArray(oldTests) ? oldTests : [];
  const newList = Array.isArray(newTests) ? newTests : [];
  const oldMap = indexTests(oldList);
  const newMap = indexTests(newList);

  const buckets = { newFail: [], fixed: [], stillFail: [], newPass: [], disappeared: [] };

  // 先走本次报告：newFail / fixed / stillFail / newPass 都从这边出
  for (const [key, n] of newMap) {
    const o = oldMap.get(key);
    if (n.cls === FAIL && (!o || o.cls !== FAIL)) {
      // 基准通过 / 基准是 skipped 等非失败 / 基准根本没有 → 都算「这次新红的」
      buckets.newFail.push(makeItem(n, n.status, o ? o.status : ''));
    } else if (o && o.cls === FAIL && n.cls === PASS) {
      buckets.fixed.push(makeItem(n, n.status, o.status));
    } else if (o && o.cls === FAIL && n.cls === FAIL) {
      buckets.stillFail.push(makeItem(n, n.status, o.status));
    } else if (!o && n.cls === PASS) {
      buckets.newPass.push(makeItem(n, n.status, ''));
    }
    // 其余组合（双通过、各种 skipped/unknown 变化）不进桶，口径见文件头第 4 条
  }

  // 再走基准：本次里没有的 key → disappeared
  for (const [key, o] of oldMap) {
    if (!newMap.has(key)) buckets.disappeared.push(makeItem(o, '', o.status));
  }

  buckets.newFail.sort(byKey);
  buckets.fixed.sort(byKey);
  buckets.stillFail.sort(byKey);
  buckets.newPass.sort(byKey);
  buckets.disappeared.sort(byKey);

  return {
    ok: true,
    summary: {
      newFail: buckets.newFail.length,
      fixed: buckets.fixed.length,
      stillFail: buckets.stillFail.length,
      newPass: buckets.newPass.length,
      disappeared: buckets.disappeared.length
    },
    newFail: buckets.newFail,
    fixed: buckets.fixed,
    stillFail: buckets.stillFail,
    newPass: buckets.newPass,
    disappeared: buckets.disappeared,
    oldStats: countStats(oldList),
    newStats: countStats(newList)
  };
}

module.exports = { diffReports, classOf, countStats, FAIL, PASS, OTHER };
