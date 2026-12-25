'use strict';
/**
 * schemaDiff.js —— JSON「结构对比」（v1.16.0，批 A · 接口记录「发一次」）。
 *
 * 纯函数、CommonJS、不 require 任何 Node 内置模块：主进程 / 渲染层 / 单测共用同一份口径。
 * 只比**结构**（字段在不在、类型变没变），不比具体值 —— 接口每次返回的订单号、时间本来就会变，
 * 把值不同报成「结构变化」只会淹没真正要看的字段增删与类型变化。
 *
 * ============================================================
 * 对外形状
 * ============================================================
 * diffJsonStructure(oldValue, newValue)
 *   可比较 → { ok:true, changes:[...], breaking, added }
 *     · change：{ path, kind:'removed'|'added'|'type-changed', from?, to?, breaking:boolean, line:number|null }
 *     · breaking：changes 里 breaking===true 的**条数**（removed / type-changed）
 *     · added   ：changes 里 kind==='added' 的**条数**
 *   不可比较（无旧值 / 不是对象或数组 / 无法序列化）→ { ok:false, reason }
 *
 * parseJsonText(text)
 *   空 / 非法 → { ok:false, reason }；合法 → { ok:true, value }
 *
 * ============================================================
 * 口径（写死，测试钉住）
 * ============================================================
 * 1. 类型标签只有六种：null / string / number / boolean / object / array。
 *    breaking 规则：removed、type-changed 是破坏性（true）；added 非破坏（false）。
 *
 * 2. 路径 path：
 *      · 根对象的字段直接写字段名：data.amount、orderNo
 *      · 数组槽位在字段名后加 []：items、items[].skuId、items[].user.name
 *      · 顶层就是数组时没有字段前缀：[]、[].x、[][].y
 *      · 只有「根节点整体类型变了」用 $（object → array 这种）
 *
 * 3. 行号 line：1 起，对应 JSON.stringify(newValue, null, 2) 这份 pretty 文本里的行：
 *      · 对象字段 → 该键所在行；数组元素级变化 → 该元素起始行；根类型变化 → 第 1 行
 *      · 已删除字段（removed）在新响应里不存在 → line:null（界面显示「—」）
 *    行号由 buildLineIndex 按 JSON.stringify(..., null, 2) 的排版逐行推算，
 *    和界面上 CodeBlock 显示的 pretty 文本出自同一份序列化结果，行号严格对得上。
 *
 * 4. 数组（最容易误报的地方）：
 *      · **空数组不推子结构**：新响应里某个数组是 [] → 直接不比了，绝不把旧样本里的
 *        items[].skuId 报成「已删除」；旧数组是空、新数组有元素 → 旧侧没有样本可推，
 *        新出现的形状只算「新增」（非破坏）。
 *      · 非空数组按「元素样本集合」比：把同一槽位观察到的所有元素放在一起取并集。
 *          - 元素全是 object → 对字段并集递归：旧有新的没有 → removed；新旧都有 → 递归；
 *            只有新的有 → added（整棵新子树算一条 added，不再往下拆叶子）。
 *          - 元素是同一类标量（如全是 number）→ 类型相同即无变化（不比具体值）。
 *          - 元素多类型 / 混了对象与标量（mixed）：只比「类型集合」。
 *              类型集合相同 → 无变化（多类型槽位不再递归字段）；
 *              集合不同 → 一条 type-changed，from/to 写成：
 *                单一类型 → 'number' 这种；
 *                多类型   → 'mixed(null|number|string)' 这种（类型按字母序，确定可复现）。
 *          - 数组套数组：逐层展开（路径继续加 []），规则同上。
 *
 * 5. 对象字段的类型按该字段在样本里观察到的所有值汇总（数组元素样本合并时可能一个字段
 *    在不同元素里是不同类型）：全是同一类型 → 该类型；多种 → 上面的 mixed(...) 标签。
 *
 * 6. 只认 JSON 值：调用前先 JSON 往返一次（去掉 undefined 字段、Date 变字符串等），
 *    行号索引基于往返后的新值生成，保证和 pretty 文本严格一致。
 */

/** 六种类型标签（JSON 里能出现的就这六种；undefined 仅防御性保留，不会出现在 JSON.parse 结果里） */
function typeOf(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'object';
}

function isContainer(value) {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 一组观察值的类型集合：去重 + 按字母序（确定、可复现） */
function uniqueTypes(values) {
  const set = new Set();
  for (const v of values) set.add(typeOf(v));
  return Array.from(set).sort();
}

/** 类型集合 → 展示标签：单一类型原样；多类型 → mixed(a|b) */
function labelOfTypes(types) {
  if (!types.length) return 'unknown';
  if (types.length === 1) return types[0];
  return 'mixed(' + types.join('|') + ')';
}

function sameTypeSet(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function childPath(parentPath, key) {
  return parentPath ? parentPath + '.' + key : key;
}

function arrayPath(parentPath) {
  return parentPath ? parentPath + '[]' : '[]';
}

/** 从一组对象样本里取某个字段的全部观察值（缺这个字段的样本跳过） */
function valuesForKey(samples, key) {
  const out = [];
  for (const s of samples) {
    if (isPlainObject(s) && hasOwn(s, key)) out.push(s[key]);
  }
  return out;
}

/** 一组对象样本的字段并集（按首次出现顺序，保证输出顺序稳定） */
function keysUnion(samples) {
  const seen = new Set();
  const out = [];
  for (const s of samples) {
    if (!isPlainObject(s)) continue;
    for (const k of Object.keys(s)) {
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/** 行号索引节点里带某 key 的子节点（保持与新样本一一对应的顺序） */
function keyNodes(nodes, key) {
  const out = [];
  for (const n of nodes || []) {
    if (n && n.keys && hasOwn(n.keys, key)) out.push(n.keys[key]);
  }
  return out;
}

/** 把多个数组样本里的元素摊平成一组元素观察值 */
function flattenArrays(samples) {
  const out = [];
  for (const s of samples) {
    if (Array.isArray(s)) for (const el of s) out.push(el);
  }
  return out;
}

/** 对应 flattenArrays：把多个数组节点的子节点摊平 */
function flattenElemNodes(nodes) {
  const out = [];
  for (const n of nodes || []) {
    if (n && Array.isArray(n.elems)) for (const el of n.elems) out.push(el);
  }
  return out;
}

/**
 * 按 JSON.stringify(value, null, 2) 的排版推算每个节点在 pretty 文本里的行号（1 起）。
 *
 * 为什么不用正则去 pretty 文本里找 "key": —— 同名键（id、name）在不同层级反复出现，
 * 正则只会永远命中第一个；这里顺着值本身的结构走，和 JSON.stringify 的缩进规则一一对应：
 *   · 非空容器：开括号在起始行；每个成员/元素各占一行起（对象成员的值若是非空容器，
 *     它的开括号跟键同一行，子内容从下一行开始）；闭括号单独占一行。
 *   · 标量 / 空对象 {} / 空数组 []：单行，起始行即结束行。
 * 返回的 index 节点：{ line, type, keys?（对象）, elems?（数组）, last（内部：结束行 0 基） }。
 */
function buildLineIndex(value) {
  const pretty = JSON.stringify(value, null, 2);
  function walk(val, startLine) {
    const t = typeOf(val);
    const node = { line: startLine + 1, type: t };
    if (t === 'array') {
      if (!val.length) {
        node.last = startLine;
        return node;
      }
      node.elems = [];
      let cur = startLine;
      for (let i = 0; i < val.length; i += 1) {
        cur += 1;
        const child = walk(val[i], cur);
        node.elems.push(child);
        cur = child.last;
      }
      node.last = cur + 1; // 闭括号那一行
      return node;
    }
    if (t === 'object') {
      const keys = Object.keys(val);
      if (!keys.length) {
        node.last = startLine;
        return node;
      }
      node.keys = Object.create(null);
      let cur = startLine;
      for (const k of keys) {
        cur += 1;
        const child = walk(val[k], cur);
        node.keys[k] = child;
        cur = child.last;
      }
      node.last = cur + 1; // 闭括号那一行
      return node;
    }
    node.last = startLine;
    return node;
  }
  const index = walk(value, 0);
  return { pretty, index };
}

/**
 * 「旧的这条槽位是空数组」时，新形状只能算新增。
 * @param {any[]} elems    新样本里的元素（非空）
 * @param {any[]} elemNodes 与 elems 一一对应的行号节点（{ line, type, last }）
 * @param {string} path    数组槽位路径（已带 []，如 items[]）
 */
function additionsOfNewArray(elems, elemNodes, path) {
  const types = uniqueTypes(elems);
  const firstLine = elemNodes && elemNodes.length ? elemNodes[0].line : null;
  if (types.length === 1 && types[0] === 'object') {
    // 元素是对象：把并集里的每个字段报成一条 added（整棵子树算一条，不再往下拆）
    const changes = [];
    for (const key of keysUnion(elems)) {
      const vals = valuesForKey(elems, key);
      const nodes = keyNodes(elemNodes, key);
      changes.push({
        path: childPath(path, key),
        kind: 'added',
        to: labelOfTypes(uniqueTypes(vals)),
        breaking: false,
        line: nodes.length ? nodes[0].line : null
      });
    }
    return changes;
  }
  if (types.length === 1 && types[0] === 'array') {
    // 数组套数组：继续往下一层展开（路径再加 []）
    const inner = flattenArrays(elems);
    const innerNodes = flattenElemNodes(elemNodes);
    if (!inner.length) {
      return [{ path, kind: 'added', to: 'array', breaking: false, line: firstLine }];
    }
    return additionsOfNewArray(inner, innerNodes, arrayPath(path));
  }
  // 标量数组 / 混合数组：一条 added，to 是类型集合标签（如 number 或 mixed(number|string)）
  return [{ path, kind: 'added', to: labelOfTypes(types), breaking: false, line: firstLine }];
}

/**
 * 核心递归：oldVals / newVals 是同一「槽位」上的观察值集合（非空）。
 *   · 根：单值 [oldRoot] / [newRoot]
 *   · 对象字段：该字段在样本里的全部取值
 *   · 数组元素槽位：所有样本数组摊平后的全部元素
 * newNodes 与 newVals 一一对应（用于取新响应里的行号）。
 */
function diffSlot(oldVals, newVals, path, newNodes) {
  const oldTypes = uniqueTypes(oldVals);
  const newTypes = uniqueTypes(newVals);

  if (!sameTypeSet(oldTypes, newTypes)) {
    const node = newNodes && newNodes.length ? newNodes[0] : null;
    return [
      {
        path: path || '$',
        kind: 'type-changed',
        from: labelOfTypes(oldTypes),
        to: labelOfTypes(newTypes),
        breaking: true,
        line: node && typeof node.line === 'number' ? node.line : 1
      }
    ];
  }

  // 类型集合相同且不止一种类型（mixed）：结构无法对齐，只确认类型集合没变
  if (oldTypes.length !== 1) return [];

  const t = oldTypes[0];

  if (t === 'object') {
    const changes = [];
    const oldKeys = keysUnion(oldVals);
    const newKeys = keysUnion(newVals);
    const newKeySet = new Set(newKeys);

    // 旧侧顺序：先处理删除与共同字段
    for (const key of oldKeys) {
      const oVals = valuesForKey(oldVals, key);
      const cp = childPath(path, key);
      if (!newKeySet.has(key)) {
        changes.push({
          path: cp,
          kind: 'removed',
          from: labelOfTypes(uniqueTypes(oVals)),
          breaking: true,
          line: null // 新响应里已经没有这个字段了
        });
        continue;
      }
      const nVals = valuesForKey(newVals, key);
      const nNodes = keyNodes(newNodes, key);
      const sub = diffSlot(oVals, nVals, cp, nNodes);
      for (const c of sub) changes.push(c);
    }

    // 新侧独有的字段 → added（按新响应里的出现顺序）
    const oldKeySet = new Set(oldKeys);
    for (const key of newKeys) {
      if (oldKeySet.has(key)) continue;
      const nVals = valuesForKey(newVals, key);
      const nNodes = keyNodes(newNodes, key);
      changes.push({
        path: childPath(path, key),
        kind: 'added',
        to: labelOfTypes(uniqueTypes(nVals)),
        breaking: false,
        line: nNodes.length ? nNodes[0].line : null
      });
    }
    return changes;
  }

  if (t === 'array') {
    const oldElems = flattenArrays(oldVals);
    const newElems = flattenArrays(newVals);
    const newElemNodes = flattenElemNodes(newNodes);
    const ap = arrayPath(path);

    // 新响应这里是空数组（或全是空数组）：不比 —— 空数组不推子结构，绝不误报「已删除」
    if (!newElems.length) return [];

    // 旧侧没有任何元素样本：没有可比的结构，新形状只能算「新增」
    if (!oldElems.length) return additionsOfNewArray(newElems, newElemNodes, ap);

    return diffSlot(oldElems, newElems, ap, newElemNodes);
  }

  // 标量 / null：类型相同即结构相同（不比具体值）
  return [];
}

/**
 * JSON 结构对比。
 * @param {any} oldValue 旧的响应示例（已解析成 JS 值，一般是对象或数组）
 * @param {any} newValue 本次响应（已解析）
 * @returns {{ok:true, changes:Array<object>, breaking:number, added:number}|{ok:false, reason:string}}
 */
function diffJsonStructure(oldValue, newValue) {
  if (oldValue === undefined || oldValue === null) return { ok: false, reason: '没有旧的响应示例' };
  if (!isContainer(oldValue)) return { ok: false, reason: '旧的响应示例不是 JSON 对象或数组，无法比较结构' };
  if (newValue === undefined || newValue === null) return { ok: false, reason: '没有新的响应内容' };
  if (!isContainer(newValue)) return { ok: false, reason: '新的响应不是 JSON 对象或数组，无法比较结构' };

  // 统一走一遍 JSON 往返：后续行号索引与 pretty 文本必然基于同一份规范化后的值
  let oldCanon;
  let newCanon;
  try {
    oldCanon = JSON.parse(JSON.stringify(oldValue));
    newCanon = JSON.parse(JSON.stringify(newValue));
  } catch (e) {
    return { ok: false, reason: '内容无法序列化成 JSON：' + (e && e.message ? e.message : String(e)) };
  }
  if (!isContainer(oldCanon) || !isContainer(newCanon)) {
    return { ok: false, reason: '内容不是 JSON 对象或数组，无法比较结构' };
  }

  let changes;
  const oldRootType = typeOf(oldCanon);
  const newRootType = typeOf(newCanon);
  if (oldRootType !== newRootType) {
    // 根节点整体换了类型：一行 type-changed，路径用 $
    changes = [
      { path: '$', kind: 'type-changed', from: oldRootType, to: newRootType, breaking: true, line: 1 }
    ];
  } else {
    const { index } = buildLineIndex(newCanon);
    changes = diffSlot([oldCanon], [newCanon], '', [index]);
  }

  let breaking = 0;
  let added = 0;
  for (const c of changes) {
    if (c.breaking) breaking += 1;
    if (c.kind === 'added') added += 1;
  }
  return { ok: true, changes, breaking, added };
}

/**
 * 容错 JSON 解析：空文本 / 非法文本不抛错，回 { ok:false, reason }。
 * 会去掉开头的 BOM（有些接口/文件带 \uFEFF，直接 JSON.parse 会失败）。
 * @param {any} text
 * @returns {{ok:true, value:any}|{ok:false, reason:string}}
 */
function parseJsonText(text) {
  if (text === undefined || text === null) return { ok: false, reason: '空内容' };
  if (typeof text !== 'string') return { ok: false, reason: '不是文本' };
  const s = text.replace(/^\uFEFF/, '').trim();
  if (!s) return { ok: false, reason: '空内容' };
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch (e) {
    return { ok: false, reason: '不是合法的 JSON' };
  }
}

/** pretty 文本的唯一口径：和行号索引 / 界面 CodeBlock 用的是同一句序列化 */
function prettyJson(value) {
  return JSON.stringify(value, null, 2);
}

module.exports = {
  diffJsonStructure,
  parseJsonText,
  prettyJson,
  typeOf,
  buildLineIndex
};
