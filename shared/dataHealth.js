'use strict';

/**
 * 数据体检（v1.18.0）—— 纯函数、零依赖、**只读**。
 *
 * ============================================================
 * 它做什么
 * ============================================================
 * 渲染层把各集合的记录（api.records）和全部用例↔接口关联（api.linksAll）
 * 原样丢进来，这里只做「看」：找重复接口、孤儿关联、孤儿引用、空关键字段、
 * 很旧的执行记录，返回一份分组报告。**不返回任何可执行的写操作，也不改入参**。
 *
 * ============================================================
 * 为什么放 shared/ 而不是组件里
 * ============================================================
 * 这些判断全是「给一份数据、算一份结果」，和 React / antd / IPC 无关：
 *   · 放这里，scripts/test-data-health.cjs 可以纯 node require 直接跑，不用起组件；
 *   · 组件只负责取数（api.records / api.linksAll）和渲染。
 * 所以本文件**零依赖**：不 require 任何模块，也不碰主进程、文件系统、页面代码。
 *
 * ============================================================
 * 返回形状（给 DataHealthCard 用）
 * ============================================================
 *   {
 *     total: number,                 // 所有分组 items 数之和
 *     counts: { dupApis, orphanLinks, orphanRefs, emptyFields, staleRuns },
 *     groups: [
 *       {
 *         key, title, level: 'warn' | 'info', desc,
 *         items: [{ key, title, detail, collection?, recordId?, nav? }]
 *       }
 *     ]
 *   }
 *
 * 约定：
 *   · 分组 key 固定、顺序固定（见 GROUP_ORDER 注释）；**没命中的组不出现**；
 *   · 每条 item 的 key 在组内唯一（React 列表 key 直接用）；
 *   · 能定位到某条记录的 item 带 collection + recordId，并附 nav（Route 形状，
 *     见 src/route.ts）：{ type:'collection', key, focus:{ kind:'record', collection, id } }；
 *   · 孤儿关联指向的是「用例」不是集合记录，所以不填 recordId；用例文件 + 标题都在时
 *     nav = { type:'cases', focus:{ kind:'case', filePath, caseTitle } }，否则不带 nav（不可点）。
 *
 * ============================================================
 * 数据事实（写之前对着代码核过的）
 * ============================================================
 *   · 记录：{ id, collection?, title?, data:{...} }。id 统一按 String 比对；
 *     同一集合里重复 id（或没有 id）的坏记录直接跳过，不重复计数、不抛错。
 *   · ranAt（runs）：datetime 字段，RecordForm 存的是 dayjs(d).valueOf() —— **毫秒时间戳**。
 *   · flows.steps：**JSON 字符串**，形如
 *       [{ actionId:'call', params:{ apiId:'p1', apiName, method, path, headers, body, as } }, ...]
 *     接口引用在步骤对象的 params.apiId 里（也可能出现 apiIds 数组）；steps 坏了不抛，当没引用。
 *   · links 行（linksAll）：{ id, file_path, case_title, api_id, ... }；api_id 指向已删/已进回收站
 *     的接口时，records('apis') 里已经没有这条，于是就是孤儿。
 *   · datasets 是 v1.18.0 另一个 agent 新增的集合，**可选**：records.datasets 缺省 / 非数组
 *     一律当空数组，只扫描它存在时的 runRef。
 */

/** 一天毫秒数（ranAt 是毫秒时间戳，别按秒算） */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 「很旧的执行记录」阈值：365 天（严格早于 now - 365 天） */
const STALE_DAYS = 365;

/** 分组固定顺序（报告按这个顺序出；只输出有命中的组） */
const GROUP_ORDER = ['dupApis', 'orphanLinks', 'orphanRefs', 'emptyFields', 'staleRuns'];

const GROUP_META = {
  dupApis: {
    title: '重复接口',
    level: 'warn',
    desc: '同一个接口（同方法 + 同地址）存了不止一条：改了一条另一条不会跟着变，用例关联和报告口径就容易对不上。'
  },
  orphanLinks: {
    title: '孤儿关联',
    level: 'warn',
    desc: '用例还挂着一个已经不存在的接口：去看关联时是空的，容易误以为这条用例还覆盖着接口。'
  },
  orphanRefs: {
    title: '孤儿引用',
    level: 'warn',
    desc: '记录里引用的站点 / 接口 / 执行记录 / 页面已经不存在：字段里只剩一个对不上号的 id，看也看不出原来指的是谁。'
  },
  emptyFields: {
    title: '空关键字段',
    level: 'info',
    desc: '连关键字段都是空的：列表里认不出是什么、用的时候也找不到依据，只能逐条补上。'
  },
  staleRuns: {
    title: '很旧的执行记录',
    level: 'info',
    desc: '一年前记下的执行结果：结论早过期了，留着容易被拿去过期的结论去判断现在的版本。'
  }
};

/* ============================================================
 * 小工具：读值一律容错，坏输入当「没填」而不是抛错
 * ============================================================ */

/**
 * 引用值 / id 的归一：字符串去首尾空白；有限数字转字符串；其它（对象 / 布尔 / NaN / null）当空。
 * 之所以只认字符串和有限数字：坏数据里一个对象引用 `[object Object]` 不该被当成某个 id 去报孤儿。
 */
function text(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return '';
}

/** 「空」的口径：undefined / null / 去空白后空串。数字 0、空数组都不算空（按字段值本身判断） */
function isBlank(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** 时间入参归一：数字 / 数字字符串（可带空白）→ 有限数字；其它 → NaN */
function toTimestamp(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** now：缺省 / 非法（NaN、'abc'、{}）时回落 Date.now()，不让整次体检因为一个参数炸掉 */
function normalizeNow(now) {
  if (now instanceof Date) {
    const t = now.getTime();
    return Number.isFinite(t) ? t : Date.now();
  }
  const n = toTimestamp(now);
  return Number.isFinite(n) ? n : Date.now();
}

/** 本地日期 YYYY-MM-DD（给用户看的是「记录于哪一天」，按本机时区，不搞 UTC 偏移） */
function formatYmd(ts) {
  const d = new Date(ts);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/**
 * 归一一整个集合：
 *   · 非数组 → 空数组；
 *   · 非对象元素 / 没有 id 的坏记录 → 跳过；
 *   · id 按 String 比对去重（先出现的赢，后来的重复 id 跳过）；
 *   · data 不是对象 → 当 {}，后面所有字段读取都安全。
 * 返回的是新对象数组，**不改调用方传进来的记录**。
 */
function normalizeCollection(raw) {
  const out = [];
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const id = text(rec.id);
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const data = rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data) ? rec.data : {};
    out.push({ id, data, title: text(rec.title) });
  }
  return out;
}

/** 记录显示名：data.name → title（store 算出来的；'(未命名)' 不算）→ 带集合和 id 的兜底 */
function labelOf(rec, collection) {
  const name = text(rec.data && rec.data.name);
  if (name) return name;
  if (rec.title && rec.title !== '(未命名)') return rec.title;
  return '（未命名 ' + collection + ' ' + rec.id + '）';
}

/** 跳转到某条记录详情的 Route（和 App.tsx 的 record focus 同一形状） */
function recordNav(collection, id) {
  return { type: 'collection', key: collection, focus: { kind: 'record', collection, id } };
}

/** 记录 id 集合（已去重、已 String 化） */
function idSet(list) {
  const s = new Set();
  for (const rec of list) s.add(rec.id);
  return s;
}

/* ============================================================
 * a. dupApis —— 同 method + 同 URL（完全一致才算）
 * ============================================================ */

/**
 * 归一：method 去空白后转大写；url 只去首尾空白（路径大小写敏感，不做 lower / 去尾斜杠之类的模糊匹配）。
 * url 为空的记录不算「重复」：它连地址都没填，归空关键字段那一组，不在这里制造噪音。
 * 一条重复组里每条记录各出一条 item —— 每条都能点回自己那条去处理（删/合并/改名）。
 */
function checkDupApis(apis) {
  const buckets = new Map();
  for (const rec of apis) {
    const method = text(rec.data.method).toUpperCase();
    const url = text(rec.data.url);
    if (!url) continue;
    const k = method + '\u0000' + url;
    if (!buckets.has(k)) buckets.set(k, { method, url, list: [] });
    buckets.get(k).list.push(rec);
  }
  const items = [];
  for (const b of buckets.values()) {
    if (b.list.length < 2) continue;
    const title = (b.method || '（未填方法）') + ' ' + b.url;
    for (const rec of b.list) {
      const others = [];
      for (const other of b.list) {
        if (other !== rec) others.push(labelOf(other, 'apis'));
      }
      items.push({
        key: 'dupApis:' + rec.id,
        title,
        detail: '同方法同地址还有 ' + others.length + ' 条：' + others.join('、'),
        collection: 'apis',
        recordId: rec.id,
        nav: recordNav('apis', rec.id)
      });
    }
  }
  return items;
}

/* ============================================================
 * b. orphanLinks —— 用例还挂着已经不存在的接口
 * ============================================================ */

/**
 * links 里 api_id 不在当前有效 apis 的 id 集合里 → 孤儿行（接口被删或进了回收站都算）。
 * 一条孤儿行一条 item；能定位到用例（file_path + case_title 都有）就带 case focus 的 nav。
 * 坏行（非对象 / 没有 api_id）跳过；同一个 id 的关联行重复出现只算一次。
 */
function checkOrphanLinks(links, apiIds) {
  const items = [];
  const seenRowIds = new Set();
  for (let i = 0; i < links.length; i++) {
    const row = links[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rowId = text(row.id);
    if (rowId) {
      if (seenRowIds.has(rowId)) continue;
      seenRowIds.add(rowId);
    }
    const apiId = text(row.api_id);
    if (!apiId) continue;
    if (apiIds.has(apiId)) continue;
    const caseTitle = text(row.case_title);
    const filePath = text(row.file_path);
    const shown = caseTitle || '（未命名用例）';
    const item = {
      key: 'orphanLinks:' + (rowId || 'row' + i + ':' + apiId),
      title: '用例「' + shown + '」',
      detail:
        '用例「' +
        shown +
        '」还挂着不存在的接口（api_id：' +
        apiId +
        '），接口可能已被删除或进了回收站。' +
        (filePath ? '用例文件：' + filePath : '')
    };
    // 只有文件和标题都在时才跳得到那条用例；缺一个就只显示、不给死按钮
    if (filePath && caseTitle) {
      item.nav = { type: 'cases', focus: { kind: 'case', filePath, caseTitle } };
    }
    items.push(item);
  }
  return items;
}

/* ============================================================
 * c. orphanRefs —— 记录里引用了已经不存在的目标
 * ============================================================ */

/**
 * 流程 steps 的接口引用收集（递归）。
 *
 * 真实形状（apiBrickHelpers.apiFlowRecordData / ApiBricksPanel 保存）：
 *   steps = JSON.stringify([{ actionId:'call', params:{ apiId:'p1', ... } }, ...])
 * 也兼容 steps 已经是数组/对象、以及任意嵌套里出现 apiId / apiIds 的情况。
 * 坏 JSON / 非对象 / 循环引用 / 过深嵌套都当「没找到引用」，绝不抛。
 * 返回 [{ field:'apiId'|'apiIds', id }]，按出现顺序（去重留给调用方按缺失 id 做）。
 */
function collectStepApiRefs(raw) {
  let root = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    try {
      root = JSON.parse(s);
    } catch (e) {
      return [];
    }
  }
  if (!root || typeof root !== 'object') return [];
  const out = [];
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 64) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (key === 'apiId' || key === 'apiIds') {
        const list = Array.isArray(val) ? val : [val];
        for (const v of list) {
          const id = text(v);
          if (id) out.push({ field: key, id });
        }
        continue;
      }
      if (val && typeof val === 'object') walk(val, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * 逐类扫描引用字段，每条断链一条 item，recordId 指向**引用方**记录（点开就能去改掉断链）。
 * 检查顺序固定：apis.siteId → runs.apiRef → bugs.apiRef / siteId / runRef → datasets.runRef
 *              → flows.pageId → flows.steps(apiId / apiIds)。
 * 引用值为空（'' / 空白 / null / undefined）不算孤儿 —— 「没关联」是合法状态。
 */
function checkOrphanRefs(cols) {
  const { apis, sites, runs, bugs, flows, pages, datasets } = cols;
  const apiIds = idSet(apis);
  const siteIds = idSet(sites);
  const runIds = idSet(runs);
  const pageIds = idSet(pages);
  const items = [];

  const push = (collection, rec, field, missingId, targetLabel) => {
    items.push({
      key: 'orphanRefs:' + collection + ':' + rec.id + ':' + field + ':' + missingId,
      title: labelOf(rec, collection),
      detail: '引用了不存在的' + targetLabel + '（' + field + '：' + missingId + '），它可能已被删除或进了回收站。',
      collection,
      recordId: rec.id,
      nav: recordNav(collection, rec.id)
    });
  };

  // 1) 接口 → 站点
  for (const rec of apis) {
    const ref = text(rec.data.siteId);
    if (ref && !siteIds.has(ref)) push('apis', rec, 'siteId', ref, '站点');
  }
  // 2) 执行记录 → 接口
  for (const rec of runs) {
    const ref = text(rec.data.apiRef);
    if (ref && !apiIds.has(ref)) push('runs', rec, 'apiRef', ref, '接口');
  }
  // 3) 缺陷 → 接口 / 站点 / 执行记录
  for (const rec of bugs) {
    const apiRef = text(rec.data.apiRef);
    if (apiRef && !apiIds.has(apiRef)) push('bugs', rec, 'apiRef', apiRef, '接口');
    const siteRef = text(rec.data.siteId);
    if (siteRef && !siteIds.has(siteRef)) push('bugs', rec, 'siteId', siteRef, '站点');
    const runRef = text(rec.data.runRef);
    if (runRef && !runIds.has(runRef)) push('bugs', rec, 'runRef', runRef, '执行记录');
  }
  // 4) 测试数据池（可选集合）→ 执行记录；records.datasets 没有时 datasets 是空数组，自然跳过
  for (const rec of datasets) {
    const ref = text(rec.data.runRef);
    if (ref && !runIds.has(ref)) push('datasets', rec, 'runRef', ref, '执行记录');
  }
  // 5) 流程模板 → 页面
  for (const rec of flows) {
    const ref = text(rec.data.pageId);
    if (ref && !pageIds.has(ref)) push('flows', rec, 'pageId', ref, '页面');
  }
  // 6) 流程模板的步骤 → 接口（apiId / apiIds）
  for (const rec of flows) {
    const refs = collectStepApiRefs(rec.data.steps);
    if (!refs.length) continue;
    const reported = new Set();
    const flowName = labelOf(rec, 'flows');
    for (const ref of refs) {
      if (apiIds.has(ref.id)) continue;
      if (reported.has(ref.id)) continue;
      reported.add(ref.id);
      items.push({
        key: 'orphanRefs:flows:' + rec.id + ':' + ref.field + ':' + ref.id,
        title: flowName,
        detail:
          '流程「' + flowName + '」的步骤引用了不存在的接口（' + ref.field + '：' + ref.id + '），接口可能已被删除或进了回收站。',
        collection: 'flows',
        recordId: rec.id,
        nav: recordNav('flows', rec.id)
      });
    }
  }
  return items;
}

/* ============================================================
 * d. emptyFields —— 空的关键字段（每条记录最多一条汇总）
 * ============================================================ */

/** 各集合的「关键字段」口径 + 输出顺序（顺序就是 detail 里「缺少：…」的字段顺序） */
const EMPTY_FIELD_ORDER = ['apis', 'sites', 'sqls', 'flows', 'pages', 'bugs', 'runs'];

/** 返回这条记录缺的关键字段名数组（空数组 = 不缺） */
function missingKeyFields(collection, d) {
  const miss = [];
  const check = (key) => {
    if (isBlank(d[key])) miss.push(key);
  };
  switch (collection) {
    case 'apis':
      check('url');
      check('name');
      break;
    case 'sites':
      // 站点地址看 url / baseUrl 两者：只要填了其中一个就算有入口，两个都空才算缺
      if (isBlank(d.url) && isBlank(d.baseUrl)) miss.push('url', 'baseUrl');
      break;
    case 'sqls':
      check('sql');
      break;
    case 'flows':
      check('steps');
      check('name');
      break;
    case 'pages':
      check('name');
      check('url');
      break;
    case 'bugs':
      check('name');
      break;
    case 'runs':
      check('name');
      break;
    default:
      break;
  }
  return miss;
}

function checkEmptyFields(cols) {
  const items = [];
  for (const collection of EMPTY_FIELD_ORDER) {
    for (const rec of cols[collection]) {
      const miss = missingKeyFields(collection, rec.data);
      if (!miss.length) continue;
      items.push({
        key: 'emptyFields:' + collection + ':' + rec.id,
        title: labelOf(rec, collection),
        detail: '缺少：' + miss.join('、'),
        collection,
        recordId: rec.id,
        nav: recordNav(collection, rec.id)
      });
    }
  }
  return items;
}

/* ============================================================
 * e. staleRuns —— 很旧的执行记录（ranAt 早于 now - 365 天）
 * ============================================================ */

/**
 * ranAt 有效 = 有限数字（或数字字符串）且 > 0；'' / null / 'abc' / NaN / 0 都当没填，不报。
 * 边界：**严格早于** now - 365 天；正好等于 365 天整不算旧。
 * 天数按整天向下取整（刚过 365 天 1 小时 → 365 天）。
 */
function checkStaleRuns(runs, now) {
  const cutoff = now - STALE_DAYS * DAY_MS;
  const items = [];
  for (const rec of runs) {
    const raw = rec.data.ranAt;
    if (typeof raw !== 'number' && typeof raw !== 'string') continue;
    const at = toTimestamp(raw);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (!(at < cutoff)) continue;
    const days = Math.floor((now - at) / DAY_MS);
    items.push({
      key: 'staleRuns:' + rec.id,
      title: labelOf(rec, 'runs'),
      detail: '距现在 ' + days + ' 天没更新了（记录于 ' + formatYmd(at) + '）',
      collection: 'runs',
      recordId: rec.id,
      nav: recordNav('runs', rec.id)
    });
  }
  return items;
}

/* ============================================================
 * 对外入口
 * ============================================================ */

/**
 * 体检入口。
 *
 * @param {{ records?: Record<string, any[]>, links?: any[], now?: number }} [input]
 *   records：各集合记录数组的 map（缺键 / 非数组当空）；links：api.linksAll() 的行（可选）；
 *   now：毫秒时间戳，缺省 Date.now()。
 * @returns {{ total:number, counts:Record<string,number>, groups:Array<{key:string,title:string,level:'warn'|'info',desc:string,items:any[]}> }}
 */
function auditData(input) {
  const opts = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawRecords =
    opts.records && typeof opts.records === 'object' && !Array.isArray(opts.records) ? opts.records : {};
  const links = Array.isArray(opts.links) ? opts.links : [];
  const now = normalizeNow(opts.now);

  // 每个集合都过一遍归一（缺键当空、坏记录跳过、重复 id 去重）
  const cols = {
    apis: normalizeCollection(rawRecords.apis),
    sites: normalizeCollection(rawRecords.sites),
    sqls: normalizeCollection(rawRecords.sqls),
    flows: normalizeCollection(rawRecords.flows),
    pages: normalizeCollection(rawRecords.pages),
    runs: normalizeCollection(rawRecords.runs),
    bugs: normalizeCollection(rawRecords.bugs),
    datasets: normalizeCollection(rawRecords.datasets)
  };

  const hits = {
    dupApis: checkDupApis(cols.apis),
    orphanLinks: checkOrphanLinks(links, idSet(cols.apis)),
    orphanRefs: checkOrphanRefs(cols),
    emptyFields: checkEmptyFields(cols),
    staleRuns: checkStaleRuns(cols.runs, now)
  };

  const groups = [];
  const counts = {};
  let total = 0;
  for (const key of GROUP_ORDER) {
    const items = hits[key];
    counts[key] = items.length;
    total += items.length;
    if (!items.length) continue; // 没命中的组不出现
    const meta = GROUP_META[key];
    groups.push({ key, title: meta.title, level: meta.level, desc: meta.desc, items });
  }
  return { total, counts, groups };
}

module.exports = { auditData };
