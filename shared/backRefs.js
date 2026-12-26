'use strict';

/**
 * 反向引用（「被谁引用」）—— 纯函数、零依赖（只借同目录的 verdict.js 取结论文案）。
 *
 * 场景：改或删一条接口 / 页面 / 站点 / 执行之前，先看「谁还挂着它」。
 *   · 接口记录 ← 关联用例（links 表）、流程模板（steps 里 apiId 快照）、执行（apiRef）、缺陷（apiRef）
 *   · 页面元素 ← 流程模板（pageId）
 *   · 网站管理 ← 接口记录（siteId）、缺陷记录（siteId）
 *   · 测试执行 ← 缺陷记录（runRef）
 *
 * 只做「精确命中」：所有 id 先归一成字符串再全等比较，绝不用 includes / 前缀匹配 ——
 * 否则 r_1 会把 r_10、r_1x 全算进来，影响面就成了吓唬人。
 *
 * 不抛错：坏 JSON、缺字段、非对象条目一律当「没有引用」，详情页不能因为一条脏数据变白屏。
 * 不碰 IO：读库、跳转由组件负责；这里只认入参，方便单测。
 */

const { verdictOf } = require('./verdict.js');

/** 支持「被谁引用」的集合：只有它们会被别的东西挂着 */
const REF_COLLECTIONS = ['apis', 'pages', 'sites', 'runs'];

/** 分组标题（组件直接读 groups[].label，不再维护第二份文案） */
const LABELS = {
  cases: '关联用例',
  flows: '流程模板',
  runs: '执行记录',
  bugs: '缺陷记录',
  apis: '接口记录'
};

/** 只有普通对象算「一条记录 / 一份 data」；数组、null、标量都不算 */
function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 任意值 → 用于比较的 id 字符串；空值 / 非字符串数字一律当「没有 id」 */
function idOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'string') return value.trim() ? value : '';
  return '';
}

/** 文本字段归一：null / undefined → ''，其余转字符串 */
function str(v) {
  return v === undefined || v === null ? '' : String(v);
}

/**
 * 支持不支持看集合名；非字符串（null / undefined / 数字）一律不支持。
 */
function supportsRefs(collection) {
  return typeof collection === 'string' && REF_COLLECTIONS.indexOf(collection) >= 0;
}

/* ============================================================
 * 一、各关系 → 统一条目 { title, sub, nav, recordId?, collection? }
 * ============================================================ */

/** 记录型条目：nav 只描述「去哪条记录」，路由形状由组件按 src/route.ts 转换 */
function recordItem(collection, rec, title, sub) {
  const recordId = str(rec.id);
  return {
    title,
    sub,
    nav: { kind: 'record', collection, id: recordId },
    recordId,
    collection
  };
}

/**
 * apis ← 用例关联（links 表）。
 * links 的 api_id 落库是字符串，但调用方/测试可能给数字，统一归一；
 * 指向已删接口的过滤是 store.links.forApi 的事，这里只认入参。
 */
function caseItems(id, links) {
  const out = [];
  for (const l of Array.isArray(links) ? links : []) {
    if (!isObj(l)) continue;
    if (idOf(l.api_id) !== id) continue;
    const filePath = str(l.file_path);
    const caseTitle = str(l.case_title);
    out.push({
      // 脏关联（标题为空）也给个能认出来的名字，别渲染成一条空白行
      title: caseTitle || '(未命名用例)',
      sub: filePath,
      nav: { kind: 'case', filePath, caseTitle },
      collection: 'cases'
    });
  }
  return out;
}

/**
 * 把流程的 data.steps 解成可遍历的值；坏 JSON / 非数组标量 / 缺字段一律 null（= 无引用）。
 * steps 正常是 JSON 字符串（apiFlowRecordData 写的），也容忍已经解好的数组 / 对象。
 */
function stepsOf(flow) {
  const data = isObj(flow.data) ? flow.data : {};
  let steps = data.steps;
  if (typeof steps === 'string') {
    if (!steps.trim()) return null;
    try {
      steps = JSON.parse(steps);
    } catch (e) {
      return null; // 坏 JSON：当没有引用，不抛
    }
  }
  if (!steps || typeof steps !== 'object') return null;
  return steps;
}

/**
 * 递归找「值等于目标 id」的字符串 / 数字。
 *   · 精确全等，不做子串；
 *   · 只看值不看键名 —— 接口流程的 call 步骤是 params.apiId，将来换键名也照样认；
 *   · seen 防环（调用方直接塞循环对象也不至于栈溢出）；深度封顶 32 层，正常 steps 远小于它。
 */
function containsId(value, id, seen, depth) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' || typeof value === 'number') return idOf(value) === id;
  if (typeof value !== 'object') return false;
  if (depth > 32) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) if (containsId(v, id, seen, depth + 1)) return true;
    return false;
  }
  for (const k of Object.keys(value)) {
    if (containsId(value[k], id, seen, depth + 1)) return true;
  }
  return false;
}

/** apis ← 流程模板：steps 里任何一层引用了这条接口 */
function flowItemsBySteps(id, flows) {
  const out = [];
  for (const f of Array.isArray(flows) ? flows : []) {
    if (!isObj(f)) continue;
    const steps = stepsOf(f);
    if (steps === null) continue;
    if (!containsId(steps, id, new Set(), 0)) continue;
    const d = isObj(f.data) ? f.data : {};
    out.push(recordItem('flows', f, str(d.name) || '(未命名流程)', str(d.kind)));
  }
  return out;
}

/** pages ← 流程模板：data.pageId 精确等于页面 id（积木区保存时写入的关联页面） */
function flowItemsByPage(id, flows) {
  const out = [];
  for (const f of Array.isArray(flows) ? flows : []) {
    if (!isObj(f)) continue;
    const d = isObj(f.data) ? f.data : {};
    if (idOf(d.pageId) !== id) continue;
    out.push(recordItem('flows', f, str(d.name) || '(未命名流程)', str(d.kind)));
  }
  return out;
}

/** ranAt 可能是毫秒时间戳，也可能是手填的日期文本；能认成时间就格式化，认不出原样显示 */
function ranAtText(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    return '';
  }
  if (typeof raw === 'string') return raw.trim();
  return '';
}

/** 执行条目的副标题：执行时间 · 上线结论（没写结论就只显示时间） */
function runSub(data) {
  const parts = [];
  const at = ranAtText(data.ranAt);
  if (at) parts.push(at);
  const v = verdictOf(data);
  if (v) parts.push(v.label);
  return parts.join(' · ');
}

/** apis ← 测试执行：data.apiRef === 接口 id */
function runItems(id, runs) {
  const out = [];
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!isObj(r)) continue;
    const d = isObj(r.data) ? r.data : {};
    if (idOf(d.apiRef) !== id) continue;
    out.push(recordItem('runs', r, str(d.name) || '(未命名执行)', runSub(d)));
  }
  return out;
}

/** 缺陷条目的副标题：严重级 · 状态（让「哪条缺陷挂着它」一眼能分辨） */
function bugSub(data) {
  return [str(data.severity).trim(), str(data.status).trim()].filter(Boolean).join(' · ');
}

/**
 * 缺陷记录 ← 接口 / 站点 / 执行：按 field 指定的那一个引用字段精确命中。
 * field 只取 'apiRef' | 'siteId' | 'runRef'（collections.js 里 bugs 的三条 link）。
 */
function bugItems(id, bugs, field) {
  const out = [];
  for (const b of Array.isArray(bugs) ? bugs : []) {
    if (!isObj(b)) continue;
    const d = isObj(b.data) ? b.data : {};
    if (idOf(d[field]) !== id) continue;
    out.push(recordItem('bugs', b, str(d.name) || '(未命名缺陷)', bugSub(d)));
  }
  return out;
}

/**
 * 接口记录 ← 站点：data.siteId === 站点 id。
 * title 优先「方法 + 路径」（和接口列表的名称格一个口径），sub 才是接口名；
 * 既没方法也没路径的老记录退回名称当 title，不重复显示。
 */
function apiItems(id, apis) {
  const out = [];
  for (const a of Array.isArray(apis) ? apis : []) {
    if (!isObj(a)) continue;
    const d = isObj(a.data) ? a.data : {};
    if (idOf(d.siteId) !== id) continue;
    const method = str(d.method).trim().toUpperCase();
    const url = str(d.url).trim();
    const head = [method, url].filter(Boolean).join(' ');
    const name = str(d.name).trim() || str(a.title).trim();
    out.push(recordItem('apis', a, head || name || '(未命名接口)', head ? name : ''));
  }
  return out;
}

/* ============================================================
 * 二、对外入口
 * ============================================================ */

/**
 * 汇总「谁引用了 target」。
 *
 * @param {{collection:string,id:string|number}} target 被看的记录
 * @param {{records?:Object<string,any[]>,links?:any[]}} [sources]
 *        records：{ apis, flows, runs, bugs, ... }，缺的键当空数组；
 *        links  ：api.linksForApi(id) 的返回（[{ id, file_path, case_title, api_id, ... }]）
 * @returns {{total:number, groups:{key:string,label:string,items:any[]}[]}}
 *          只含有条目的分组；顺序固定为 用例 → 流程 → 执行 → 缺陷（接口）/ 按关系表。
 */
function collectRefs(target, sources) {
  const empty = { total: 0, groups: [] };
  if (!isObj(target)) return empty;
  const collection = str(target.collection);
  const id = idOf(target.id);
  if (!id || !supportsRefs(collection)) return empty;

  const src = isObj(sources) ? sources : {};
  const recs = isObj(src.records) ? src.records : {};
  const listOf = (key) => (Array.isArray(recs[key]) ? recs[key] : []);
  const links = Array.isArray(src.links) ? src.links : [];

  const groups = [];
  const add = (key, items) => {
    if (items.length) groups.push({ key, label: LABELS[key] || key, items });
  };

  if (collection === 'apis') {
    add('cases', caseItems(id, links));
    add('flows', flowItemsBySteps(id, listOf('flows')));
    add('runs', runItems(id, listOf('runs')));
    add('bugs', bugItems(id, listOf('bugs'), 'apiRef'));
  } else if (collection === 'pages') {
    add('flows', flowItemsByPage(id, listOf('flows')));
  } else if (collection === 'sites') {
    add('apis', apiItems(id, listOf('apis')));
    add('bugs', bugItems(id, listOf('bugs'), 'siteId'));
  } else if (collection === 'runs') {
    add('bugs', bugItems(id, listOf('bugs'), 'runRef'));
  }

  let total = 0;
  for (const g of groups) total += g.items.length;
  return { total, groups };
}

module.exports = { supportsRefs, collectRefs };
