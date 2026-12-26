/*
 * v1.18.0 第三梯队「测试数据池」测试套件
 *
 * 三块证据：
 *   1. shared/dataPool.js 纯函数 —— 编码成功 / 各自失败原因（空名、空列、列名重复或空白、
 *      行宽不匹配、空行、超上限、字节闸）、解码坏数据容错、CSV 转义（逗号 / 引号 / 换行 / 中文 / 空）、
 *      round-trip、摘要、UTF-8 字节数；
 *   2. shared/collections.js 的 datasets 集合契约（key / name / group / icon / 字段 / 隐藏标记 / capabilities）；
 *   3. 源码契约：DataTool.tsx（保存入口、大数量预览禁用、载入写回多字段、原有功能文案没丢）、
 *      DataPoolCard.tsx（载入 / 复制 CSV / 删除 / 保存弹窗 / Popconfirm / Modal / saveRecord → datasets）、
 *      12-datapool.css（.datapool- 前缀、只用令牌、不写死颜色、不写 11.5px、窄窗口适配）、
 *      以及字节闸和 electron/store.js 的阈值对齐。
 *
 * 零依赖：只用 node 内置 fs / path + 本地纯函数模块。末行打印 `X passed, Y failed, 0 skipped`。
 * 跑法：node scripts/test-data-pool.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra).slice(0, 300) });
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
const must = (cond, msg) => {
  if (!cond) throw new Error(msg || 'assert failed');
};
const eq = (got, want, msg) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error((msg || 'eq') + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
  }
};

const dp = require('../shared/dataPool.js');
const { LIMITS, utf8Bytes, encodeDataset, decodeDataset, toCsvText, summaryOf } = dp;

/** 一份正常的多字段结果（3 列 × 2 行） */
const goodInput = () => ({
  name: '回归用-老用户账号',
  columns: ['userName', 'mobile', 'email'],
  rows: [
    ['张三', '13800138000', 'zhang@example.com'],
    ['李四', '13900139000', 'li@example.com']
  ],
  caseRef: 'TC-ORDER-012',
  runRef: 'r_abc123',
  note: '给回归用'
});
const withPatch = (patch) => Object.assign(goodInput(), patch || {});
/** 失败回执的形状：ok=false、data=null、errors 里有命中 re 的一条 */
const failsWith = (r, re) =>
  !!r && r.ok === false && r.data === null && Array.isArray(r.errors) && r.errors.some((m) => re.test(m));

/* ============================================================
 * 1. 模块契约：纯函数、零依赖
 * ============================================================ */
const dpSrc = read('shared/dataPool.js');
check('shared/dataPool.js 可 require，五个函数 + LIMITS 都在', ['encodeDataset', 'decodeDataset', 'toCsvText', 'summaryOf', 'utf8Bytes'].every((k) => typeof dp[k] === 'function') && !!LIMITS && typeof LIMITS === 'object', Object.keys(dp));
check('LIMITS：名称 80 / 列名 64 / 用例 100 / 执行 100 / 备注 500 / 列 100 / 行 5000', LIMITS.name === 80 && LIMITS.colName === 64 && LIMITS.caseRef === 100 && LIMITS.runRef === 100 && LIMITS.note === 500 && LIMITS.columns === 100 && LIMITS.rows === 5000, LIMITS);
check('LIMITS：单字段 256 KB / 单条 1 MB', LIMITS.fieldBytes === 256 * 1024 && LIMITS.recordBytes === 1024 * 1024, LIMITS);
checkFn('shared/dataPool.js 零 require（去掉注释后连 require 字样都没有）', () => {
  const code = dpSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  must(!/require\s*\(/.test(code), '出现了 require(');
  must(!/\b(import|export)\s/.test(code), '出现了 ESM 语句');
});
checkFn('shared/dataPool.js 不碰 electron / fs / 网络 / 存储 / Buffer / 日志', () => {
  const code = dpSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const hit = code.match(/electron|ipcRenderer|\bfs\b|writeFile|readFile|fetch\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB|\bBuffer\b|TextEncoder|process\.|console\./);
  must(!hit, '检测到不该出现的调用：' + (hit && hit[0]));
});
check('shared/dataPool.js 用 CommonJS 导出', /module\.exports\s*=/.test(dpSrc));

/* ============================================================
 * 2. encodeDataset：成功路径
 * ============================================================ */
checkFn('编码成功：名称 / 列名 / 可选项去首尾空白，data 正好六个字符串字段', () => {
  const r = encodeDataset({
    name: '  回归用-老用户账号  ',
    columns: [' userName ', 'mobile', ' email'],
    rows: [['张三', '13800138000', 'z@example.com'], ['李四', '13900139000', 'l@example.com']],
    caseRef: ' TC-ORDER-012 ',
    runRef: ' r_abc123 ',
    note: ' 给回归用 '
  });
  must(r.ok === true, 'ok=' + r.ok + ' errors=' + JSON.stringify(r.errors));
  eq(r.errors, [], 'errors');
  must(!!r.data && typeof r.data === 'object', 'data 缺失');
  eq(Object.keys(r.data).sort(), ['caseRef', 'columns', 'name', 'note', 'rows', 'runRef'], 'data keys');
  must(Object.keys(r.data).every((k) => typeof r.data[k] === 'string'), 'data 字段必须都是字符串');
  eq(r.data.name, '回归用-老用户账号');
  eq(r.data.caseRef, 'TC-ORDER-012');
  eq(r.data.runRef, 'r_abc123');
  eq(r.data.note, '给回归用');
  eq(JSON.parse(r.data.columns), ['userName', 'mobile', 'email']);
  eq(JSON.parse(r.data.rows), [['张三', '13800138000', 'z@example.com'], ['李四', '13900139000', 'l@example.com']]);
});

checkFn('编码成功：可选字段全空也合法（caseRef / runRef / note 成空串）', () => {
  const r = encodeDataset({ name: '最小数据集', columns: ['a'], rows: [['1']] });
  must(r.ok === true, JSON.stringify(r.errors));
  eq([r.data.caseRef, r.data.runRef, r.data.note], ['', '', '']);
  eq(r.data.name, '最小数据集');
});

checkFn('编码成功：单元格里的数字 / 布尔转字符串，null / undefined 当空串', () => {
  const r = encodeDataset({ name: '混合值', columns: ['id', 'ok', 'gone', 'zero'], rows: [[1, true, null, undefined], [0, false, '', 'x']] });
  must(r.ok === true, JSON.stringify(r.errors));
  eq(JSON.parse(r.data.rows), [['1', 'true', '', ''], ['0', 'false', '', 'x']]);
});

checkFn('编码成功：值里的逗号 / 引号 / 换行 / 制表符原样进 rows（不丢字符）', () => {
  const rows = [['x,y', 'he said "hi"'], ['line1\nline2', '\ttab\t'], ['  前后留空格  ', '']];
  const r = encodeDataset({ name: '特殊字符', columns: ['a', 'b'], rows });
  must(r.ok === true, JSON.stringify(r.errors));
  eq(JSON.parse(r.data.rows), rows);
});

checkFn('编码成功：空字符串是合法边界值 —— 整行都是空串也照收（只有 [] 才算空行）', () => {
  const rows = [['', ''], ['x', 'y']];
  const r = encodeDataset({ name: '空串边界值', columns: ['a', 'b'], rows });
  must(r.ok === true, JSON.stringify(r.errors));
  eq(JSON.parse(r.data.rows), rows);
  // 单列 boundary 造数的第一行就是空串：同样能存
  const r2 = encodeDataset({ name: '单列边界', columns: ['edge'], rows: [[''], ['1'], ['a'.repeat(1000)]] });
  must(r2.ok === true, JSON.stringify(r2.errors));
  eq(JSON.parse(r2.data.rows), [[''], ['1'], ['a'.repeat(1000)]]);
});

checkFn('编码成功：名称正好 80 字、可选项正好到上限都收', () => {
  const r = encodeDataset({ name: '名'.repeat(80), columns: ['列'.repeat(64)], rows: [['v']], caseRef: 'C'.repeat(100), runRef: 'r'.repeat(100), note: '注'.repeat(500) });
  must(r.ok === true, JSON.stringify(r.errors));
  eq(r.data.name.length, 80);
  eq(r.data.note.length, 500);
});

checkFn('编码成功：边界值 —— 正好 5000 行收下', () => {
  const rows = Array.from({ length: 5000 }, () => ['v']);
  const r = encodeDataset({ name: '满 5000 行', columns: ['c'], rows });
  must(r.ok === true, JSON.stringify(r.errors).slice(0, 200));
  eq(JSON.parse(r.data.rows).length, 5000);
});

checkFn('编码成功：200 行 × 8 列的常见造数结果远在字节闸内', () => {
  const cols = ['userName', 'mobile', 'email', 'idCard', 'address', 'company', 'bank', 'date'];
  const rows = Array.from({ length: 200 }, (_, i) => cols.map((c) => c + '_' + i + '_示例值'));
  const r = encodeDataset({ name: '200 行常规数据', columns: cols, rows });
  must(r.ok === true, JSON.stringify(r.errors));
  must(utf8Bytes(r.data.rows) < LIMITS.fieldBytes, 'rows 应远小于 256 KB');
});

/* ============================================================
 * 3. encodeDataset：各自失败原因（errors 中文可读、data 必为 null）
 * ============================================================ */
checkFn('失败：没传参 / null / 空对象 → 一次列全（名称 + 列 + 行），不抛', () => {
  for (const bad of [undefined, null, {}, 'str', 42]) {
    const r = encodeDataset(bad);
    must(r.ok === false && r.data === null, '输入 ' + JSON.stringify(bad) + ' 应失败');
    must(r.errors.length >= 3, '应列出多条原因：' + JSON.stringify(r.errors));
    must(r.errors.some((m) => /名称不能为空/.test(m)), '缺名称原因');
    must(r.errors.some((m) => /列定义必须是数组/.test(m)), '缺列原因');
    must(r.errors.some((m) => /行数据必须是数组/.test(m)), '缺行原因');
  }
});

checkFn('失败：名称为空 / 全空白', () => {
  must(failsWith(encodeDataset(withPatch({ name: '' })), /数据集名称不能为空/), '空串');
  must(failsWith(encodeDataset(withPatch({ name: '   \t\n ' })), /数据集名称不能为空/), '全空白');
});

checkFn('失败：名称超 80 字（81 字报「太长」并带当前长度）', () => {
  const r = encodeDataset(withPatch({ name: '名'.repeat(81) }));
  must(failsWith(r, /数据集名称太长：最多 80 个字符（当前 81 个）/), JSON.stringify(r.errors));
});

checkFn('失败：列缺失 / 不是数组 / 空数组', () => {
  must(failsWith(encodeDataset(withPatch({ columns: undefined })), /列定义必须是数组/));
  must(failsWith(encodeDataset(withPatch({ columns: 'a,b' })), /列定义必须是数组/));
  must(failsWith(encodeDataset(withPatch({ columns: [] })), /至少要有一列/));
});

checkFn('失败：列名空白 / 不是文本', () => {
  must(failsWith(encodeDataset(withPatch({ columns: ['a', '   '], rows: [['1', '2']] })), /第 2 列的名字不能为空/));
  must(failsWith(encodeDataset(withPatch({ columns: ['a', 123], rows: [['1', '2']] })), /第 2 列的名字必须是文本/));
  must(failsWith(encodeDataset(withPatch({ columns: [null], rows: [['1']] })), /第 1 列的名字必须是文本/));
});

checkFn('失败：列名重复（原样重复 / 去空白后重复都抓）', () => {
  must(failsWith(encodeDataset(withPatch({ columns: ['id', 'id'], rows: [['1', '2']] })), /列名重复：「id」（第 1 列和第 2 列）/));
  must(failsWith(encodeDataset(withPatch({ columns: ['id', ' id '], rows: [['1', '2']] })), /列名重复：「id」/));
});

checkFn('失败：列名超 64 字', () => {
  must(failsWith(encodeDataset(withPatch({ columns: ['x'.repeat(65)], rows: [['1']] })), /第 1 列的名字太长：最多 64 个字符/));
});

checkFn('失败：列数超 100', () => {
  const cols = Array.from({ length: 101 }, (_, i) => 'c' + i);
  const r = encodeDataset({ name: '列太多', columns: cols, rows: [cols.map(() => 'v')] });
  must(failsWith(r, /列太多了：最多 100 列（当前 101 列）/), JSON.stringify(r.errors));
});

checkFn('失败：行缺失 / 不是数组 / 空数组', () => {
  must(failsWith(encodeDataset(withPatch({ rows: undefined })), /行数据必须是数组/));
  must(failsWith(encodeDataset(withPatch({ rows: '1,2' })), /行数据必须是数组/));
  must(failsWith(encodeDataset(withPatch({ rows: [] })), /还没有数据行/));
});

checkFn('失败：某一行不是数组', () => {
  const r = encodeDataset(withPatch({ columns: ['a', 'b'], rows: [['1', '2'], 'oops', null] }));
  must(failsWith(r, /第 2 行不是数组/), JSON.stringify(r.errors));
  must(failsWith(r, /第 3 行不是数组/), JSON.stringify(r.errors));
});

checkFn('失败：行宽和列数对不上（多了少了都报，带行号与个数）', () => {
  const r = encodeDataset(withPatch({ columns: ['a', 'b'], rows: [['1'], ['1', '2', '3']] }));
  must(failsWith(r, /第 1 行有 1 个值，和列数（2）对不上/), JSON.stringify(r.errors));
  must(failsWith(r, /第 2 行有 3 个值，和列数（2）对不上/), JSON.stringify(r.errors));
});

checkFn('失败：空行（一个值都没有的 []）', () => {
  const r = encodeDataset(withPatch({ columns: ['a', 'b'], rows: [['ok', 'x'], []] }));
  must(failsWith(r, /第 2 行是空行（没有任何值）/), JSON.stringify(r.errors));
  must(failsWith(encodeDataset(withPatch({ columns: ['a'], rows: [[]] })), /第 1 行是空行（没有任何值）/), '首行空数组也要报');
});

checkFn('失败：行级报错最多列 5 条，其余合并成一句（不刷屏）', () => {
  const rows = Array.from({ length: 20 }, () => ['只有一个值']);
  const r = encodeDataset(withPatch({ columns: ['a', 'b'], rows }));
  must(r.ok === false, '应失败');
  const rowMsgs = r.errors.filter((m) => /行有 \d+ 个值/.test(m));
  eq(rowMsgs.length, 5, '行级明细条数');
  must(r.errors.some((m) => /另有 15 行也有问题/.test(m)), JSON.stringify(r.errors));
});

checkFn('失败：行数超 5000', () => {
  const rows = Array.from({ length: 5001 }, () => ['v']);
  const r = encodeDataset({ name: '行太多', columns: ['c'], rows });
  must(failsWith(r, /行数太多了：最多 5000 行（当前 5001 行）/), JSON.stringify(r.errors));
});

checkFn('失败：关联用例 / 关联执行 / 备注超长', () => {
  must(failsWith(encodeDataset(withPatch({ caseRef: 'C'.repeat(101) })), /关联用例太长：最多 100 个字符/));
  must(failsWith(encodeDataset(withPatch({ runRef: 'r'.repeat(101) })), /关联执行太长：最多 100 个字符/));
  must(failsWith(encodeDataset(withPatch({ note: '注'.repeat(501) })), /备注太长：最多 500 个字符/));
});

checkFn('失败：行数据超过单字段 256 KB（提前拦住，提示减行 / 拆数据集）', () => {
  // 每个汉字 3 字节：200 行 × 1000 字 ≈ 600 KB > 256 KB
  const rows = Array.from({ length: 200 }, () => ['字'.repeat(1000)]);
  const r = encodeDataset({ name: '太大', columns: ['长文本'], rows });
  must(r.ok === false && r.data === null, '应被字节闸拦下');
  must(failsWith(r, /行数据太大：序列化后约 \d+ KB，超过单字段上限 256 KB/), JSON.stringify(r.errors));
});

checkFn('失败：多处问题一次列全（名称 + 行都要说）', () => {
  const r = encodeDataset({ name: '  ', columns: ['a'], rows: [], note: '注'.repeat(501) });
  must(r.ok === false, '应失败');
  eq(r.errors.length, 3, JSON.stringify(r.errors));
  must(r.errors.some((m) => /名称不能为空/.test(m)) && r.errors.some((m) => /还没有数据行/.test(m)) && r.errors.some((m) => /备注太长/.test(m)), JSON.stringify(r.errors));
});

/* ============================================================
 * 4. decodeDataset：round-trip + 坏数据容错
 * ============================================================ */
checkFn('round-trip：encode → decode，六个字段原样回来、ok=true、errors 空', () => {
  const enc = encodeDataset(goodInput());
  must(enc.ok, JSON.stringify(enc.errors));
  const d = decodeDataset(enc.data);
  must(d.ok === true, JSON.stringify(d.errors));
  eq(d.errors, []);
  eq(d.name, '回归用-老用户账号');
  eq(d.columns, ['userName', 'mobile', 'email']);
  eq(d.rows, goodInput().rows);
  eq([d.caseRef, d.runRef, d.note], ['TC-ORDER-012', 'r_abc123', '给回归用']);
});

checkFn('round-trip：带逗号 / 引号 / 换行 / 中文 / 空值的特殊数据不丢不变', () => {
  const rows = [['张三', '他说："你好，世界"', '1,000', ''], ['李四', '第一行\n第二行', '  前后有空格  ', ' plain ']];
  const enc = encodeDataset({ name: '特殊字符 round-trip', columns: ['姓名', '备注', '金额', '空列'], rows });
  must(enc.ok, JSON.stringify(enc.errors));
  const d = decodeDataset(enc.data);
  must(d.ok === true, JSON.stringify(d.errors));
  eq(d.columns, ['姓名', '备注', '金额', '空列']);
  eq(d.rows, rows);
  // 再编码一次也稳定（幂等）
  const enc2 = encodeDataset(d);
  must(enc2.ok === true, JSON.stringify(enc2.errors));
  eq(enc2.data, enc.data, '第二次编码应完全一致');
});

checkFn('解码容错：null / undefined / 字符串 / 空对象都不抛，给空列空行 + 原因', () => {
  for (const bad of [undefined, null, 'garbage', 42, {}]) {
    const d = decodeDataset(bad);
    must(d && typeof d === 'object', '应返回对象');
    eq(d.ok, false, '输入 ' + JSON.stringify(bad));
    eq(d.columns, [], 'columns');
    eq(d.rows, [], 'rows');
    eq(d.name, '(未命名)', 'name 兜底');
    must(d.errors.length >= 2, '应给出至少两条原因：' + JSON.stringify(d.errors));
  }
});

checkFn('解码容错：columns 是坏 JSON → 当空、报「不是合法 JSON」，但 rows 仍照常解析出来', () => {
  const d = decodeDataset({ name: '坏列', columns: 'not-json{', rows: '[["1","2"]]' });
  eq(d.ok, false);
  eq(d.columns, []);
  eq(d.rows, [['1', '2']], 'rows 应仍能读出来给排查用');
  must(d.errors.some((m) => /列定义不是合法 JSON/.test(m)), JSON.stringify(d.errors));
});

checkFn('解码容错：rows 是坏 JSON → 当空、报「不是合法 JSON」，columns 保留', () => {
  const d = decodeDataset({ name: '坏行', columns: '["a","b"]', rows: '[[["oops' });
  eq(d.ok, false);
  eq(d.columns, ['a', 'b']);
  eq(d.rows, []);
  must(d.errors.some((m) => /行数据不是合法 JSON/.test(m)), JSON.stringify(d.errors));
});

checkFn('解码容错：JSON 合法但不是数组（对象 / null）→ 当空并说明', () => {
  const d1 = decodeDataset({ name: 'x', columns: '{"a":1}', rows: '[["1"]]' });
  eq(d1.ok, false);
  eq(d1.columns, []);
  must(d1.errors.some((m) => /列定义不是数组/.test(m)), JSON.stringify(d1.errors));
  const d2 = decodeDataset({ name: 'x', columns: '["a"]', rows: '{"a":1}' });
  eq(d2.ok, false);
  eq(d2.rows, []);
  must(d2.errors.some((m) => /行数据不是数组/.test(m)), JSON.stringify(d2.errors));
  const d3 = decodeDataset({ name: 'x', columns: 'null', rows: '["1"]' });
  eq(d3.ok, false);
  eq(d3.columns, []);
  eq(d3.rows, []);
});

checkFn('解码容错：字段格式不认识（数字 / 对象）→ 当空并说明', () => {
  const d = decodeDataset({ name: 'x', columns: 123, rows: { a: 1 } });
  eq(d.ok, false);
  eq(d.columns, []);
  eq(d.rows, []);
  must(d.errors.some((m) => /列定义格式不认识/.test(m)) && d.errors.some((m) => /行数据格式不认识/.test(m)), JSON.stringify(d.errors));
});

checkFn('解码容错：本来就是数组（不是 JSON 字符串）也认', () => {
  const d = decodeDataset({ name: '原生数组', columns: ['姓名', '手机'], rows: [['张三', '13800138000']] });
  must(d.ok === true, JSON.stringify(d.errors));
  eq(d.columns, ['姓名', '手机']);
  eq(d.rows, [['张三', '13800138000']]);
});

checkFn('解码容错：存储里的数字 / null 单元格转字符串、null 当空串', () => {
  const d = decodeDataset({ name: '混合值', columns: '["a","b","c"]', rows: '[[1,2,null],[0,false,"x"]]' });
  must(d.ok === true, JSON.stringify(d.errors));
  eq(d.rows, [['1', '2', ''], ['0', 'false', 'x']]);
});

checkFn('解码容错：不是数组的行被忽略并报数', () => {
  const d = decodeDataset({ name: 'x', columns: '["a","b"]', rows: '[["1","2"],"oops",["3","4"]]' });
  eq(d.ok, false);
  eq(d.rows, [['1', '2'], ['3', '4']]);
  must(d.errors.some((m) => /有 1 行不是数组，已忽略/.test(m)), JSON.stringify(d.errors));
});

checkFn('解码校验：行宽对不上 → ok=false 并指出行号（载入 / 复制会被禁用）', () => {
  const d = decodeDataset({ name: 'x', columns: '["a","b"]', rows: '[["1","2"],["3"]]' });
  eq(d.ok, false);
  must(d.errors.some((m) => /第 2 行有 1 个值，和列数（2）对不上/.test(m)), JSON.stringify(d.errors));
});

checkFn('解码校验：列名重复 / 列名为空 → ok=false', () => {
  const d1 = decodeDataset({ name: 'x', columns: '["a"," a "]', rows: '[["1","2"]]' });
  eq(d1.ok, false);
  must(d1.errors.some((m) => /列名重复：「a」/.test(m)), JSON.stringify(d1.errors));
  const d2 = decodeDataset({ name: 'x', columns: '["a","  "]', rows: '[["1","2"]]' });
  eq(d2.ok, false);
  must(d2.errors.some((m) => /第 2 列的名字为空/.test(m)), JSON.stringify(d2.errors));
});

checkFn('解码校验：空行（[]）→ ok=false；整行空串仍算合法数据', () => {
  const d = decodeDataset({ name: 'x', columns: '["a","b"]', rows: '[["1","2"],[]]' });
  eq(d.ok, false);
  must(d.errors.some((m) => /第 2 行是空行（没有任何值）/.test(m)), JSON.stringify(d.errors));
  const ok = decodeDataset({ name: '空串行', columns: '["a","b"]', rows: '[["",""],["x","y"]]' });
  eq(ok.ok, true, JSON.stringify(ok.errors));
  eq(ok.rows, [['', ''], ['x', 'y']]);
});

checkFn('解码校验：列定义是空数组 / 行是空数组 → 空数据，ok=false', () => {
  const d1 = decodeDataset({ name: 'x', columns: '[]', rows: '[["1"]]' });
  eq(d1.ok, false);
  must(d1.errors.some((m) => /列定义是空的/.test(m)), JSON.stringify(d1.errors));
  const d2 = decodeDataset({ name: 'x', columns: '["a"]', rows: '[]' });
  eq(d2.ok, false);
  must(d2.errors.some((m) => /没有可用的数据行/.test(m)), JSON.stringify(d2.errors));
});

checkFn('解码校验：缺少 name 不拦 —— 显示「(未命名)」，数据没问题仍可载入', () => {
  const d = decodeDataset({ name: '   ', columns: '["a"]', rows: '[["1"]]' });
  eq(d.name, '(未命名)');
  eq(d.ok, true, JSON.stringify(d.errors));
});

checkFn('解码补齐：缺 columns / rows 字段分别报「缺少列定义 / 缺少行数据」', () => {
  const d1 = decodeDataset({ name: 'x', rows: '[["1"]]' });
  eq(d1.ok, false);
  must(d1.errors.some((m) => /缺少列定义/.test(m)), JSON.stringify(d1.errors));
  const d2 = decodeDataset({ name: 'x', columns: '["a"]' });
  eq(d2.ok, false);
  must(d2.errors.some((m) => /缺少行数据/.test(m)), JSON.stringify(d2.errors));
});

/* ============================================================
 * 5. toCsvText / summaryOf / utf8Bytes
 * ============================================================ */
check('CSV：基本形状（表头 + 每行一条，\\n 换行，末尾不带换行）', toCsvText(['a', 'b'], [['1', '2'], ['3', '4']]) === 'a,b\n1,2\n3,4');
check('CSV：默认不带 BOM；bom:true 才加 \\uFEFF', !toCsvText(['a'], [['1']]).startsWith('\uFEFF') && toCsvText(['a'], [['1']], { bom: true }) === '\uFEFFa\n1');
check('CSV：值里有逗号 → 包双引号', toCsvText(['a', 'b'], [['x,y', 'z']]) === 'a,b\n"x,y",z');
check('CSV：值里有双引号 → 包引号且引号翻倍', toCsvText(['a'], [['he said "hi"']]) === 'a\n"he said ""hi"""');
check('CSV：值里有 \\n → 包引号、换行保留', toCsvText(['a'], [['line1\nline2']]) === 'a\n"line1\nline2"');
check('CSV：值里有 \\r\\n → 也包引号', toCsvText(['a'], [['x\r\ny']]) === 'a\n"x\r\ny"');
check('CSV：表头自己带逗号 / 引号也照同样规则转义', toCsvText(['a,b', 'c"d'], [['1', '2']]) === '"a,b","c""d"\n1,2');
check('CSV：中文原样输出（不需要引号就不包）', toCsvText(['姓名', '手机'], [['张三', '13800138000']]) === '姓名,手机\n张三,13800138000');
check('CSV：空值就是空（两个逗号挨着，不写 ""）', toCsvText(['a', 'b', 'c'], [['', 'x', ''], ['y', '', '']]) === 'a,b,c\n,x,\ny,,');
check('CSV：null / undefined 单元格当空', toCsvText(['a', 'b'], [[null, undefined]]) === 'a,b\n,');
check('CSV：没有数据行时只出表头；空列空行 → 空串', toCsvText(['a', 'b']) === 'a,b' && toCsvText(['a', 'b'], []) === 'a,b' && toCsvText([], []) === '');
check('CSV：非数组入参不炸（按空处理）', toCsvText(null, null) === '' && toCsvText(['a'], null) === 'a' && toCsvText(['a'], [null]) === 'a\n');

/** 最小 CSV 解析器（只给 round-trip 断言用）：支持引号、引号翻倍、引号内换行 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

checkFn('CSV round-trip：逗号 / 引号 / 换行 / 中文 / 前后空格 / 空值解析回来一字不差', () => {
  const columns = ['姓名', '备注', '金额'];
  const rows = [
    ['张三', '他说："你好，世界"', '1,000'],
    ['李四', '第一行\n第二行', ''],
    ['王五', '  前后有空格  ', '"引号"'],
    ['', '纯空姓名但整行不空', '0']
  ];
  const parsed = parseCsv(toCsvText(columns, rows));
  eq(parsed[0], columns, '表头');
  eq(parsed.slice(1), rows, '数据行');
});

checkFn('CSV round-trip：数据集编码后再导 CSV，行数列数与源数据一致', () => {
  const enc = encodeDataset(goodInput());
  must(enc.ok, JSON.stringify(enc.errors));
  const d = decodeDataset(enc.data);
  const parsed = parseCsv(toCsvText(d.columns, d.rows, { bom: false }));
  eq(parsed, [d.columns].concat(d.rows));
});

check('summaryOf：N 列 × M 行', summaryOf(['a', 'b', 'c', 'd'], Array.from({ length: 50 }, () => [])) === '4 列 × 50 行');
check('summaryOf：空 / 非数组按 0 算', summaryOf([], []) === '0 列 × 0 行' && summaryOf(null, undefined) === '0 列 × 0 行');

checkFn('utf8Bytes：ASCII 1 / 中文 3 / emoji 4，和 Buffer.byteLength 逐项一致', () => {
  eq(utf8Bytes(''), 0);
  eq(utf8Bytes('abc'), 3);
  eq(utf8Bytes('中文'), 6);
  eq(utf8Bytes('😀'), 4);
  eq(utf8Bytes('a中😀'), 8);
  eq(utf8Bytes(null), 0);
  for (const s of ['hello', '回归用-老用户账号', '😀😀😀', 'ＡＢＣ１２３', 'e\u0301', 'x'.repeat(300), '中文English混合123']) {
    eq(utf8Bytes(s), Buffer.byteLength(s, 'utf8'), '与 Buffer 对齐：' + s.slice(0, 12));
  }
});

/* ============================================================
 * 6. shared/collections.js：datasets 集合契约
 * ============================================================ */
const cs = require('../shared/collections.js');
const ds = cs.COLLECTION_MAP.datasets;
const dsField = (key) => (ds && Array.isArray(ds.fields) ? ds.fields.filter((f) => f.key === key)[0] : null);

check('COLLECTIONS 里有 datasets 集合（COLLECTION_MAP 同步）', !!ds && cs.COLLECTIONS.some((c) => c.key === 'datasets'), cs.COLLECTIONS.map((c) => c.key));
check('key=datasets / name=数据池 / group=资产', !!ds && ds.key === 'datasets' && ds.name === '数据池' && ds.group === '资产', ds && { key: ds.key, name: ds.name, group: ds.group });
check('desc 是简短一句（非空、≤ 20 字、不是 A / B / C… 式罗列）', !!ds && typeof ds.desc === 'string' && ds.desc.trim().length > 0 && ds.desc.length <= 20 && !/…\s*$/.test(ds.desc) && !/\/.*\/.*\//.test(ds.desc), ds && ds.desc);
check('icon 是 src/icons.tsx 里已存在的键（不新增图标资源）', !!ds && new RegExp('\\b' + ds.icon + '\\b').test(read('src/icons.tsx')), ds && ds.icon);
check('titleField=name，titlePlaceholder 合适（如：…）', !!ds && ds.titleField === 'name' && typeof ds.titlePlaceholder === 'string' && /^如：/.test(ds.titlePlaceholder), ds && ds.titlePlaceholder);

check('字段最小集正好是 name / columns / rows / caseRef / runRef / note', !!ds && JSON.stringify(ds.fields.map((f) => f.key)) === JSON.stringify(['name', 'columns', 'rows', 'caseRef', 'runRef', 'note']), ds && ds.fields.map((f) => f.key));
check('字段 key 不重复', !!ds && new Set(ds.fields.map((f) => f.key)).size === ds.fields.length);
check('name：text + 必填', !!dsField('name') && dsField('name').type === 'text' && dsField('name').required === true, dsField('name'));
check('caseRef：text，可选（不 required）', !!dsField('caseRef') && dsField('caseRef').type === 'text' && !dsField('caseRef').required, dsField('caseRef'));
check('runRef：link → runs，可选', !!dsField('runRef') && dsField('runRef').type === 'link' && dsField('runRef').linkTo === 'runs' && !dsField('runRef').required, dsField('runRef'));
check('note：textarea，可选', !!dsField('note') && dsField('note').type === 'textarea' && !dsField('note').required, dsField('note'));

for (const key of ['columns', 'rows']) {
  const f = dsField(key);
  check(key + '：type 是 code / textarea（大文本，受写库闸管）', !!f && ['code', 'textarea'].indexOf(f.type) >= 0, f && f.type);
  check(key + '：隐藏于通用表单（formHidden + hideInForm）', !!f && f.formHidden === true && f.hideInForm === true, f && { formHidden: f.formHidden, hideInForm: f.hideInForm });
  check(key + '：详情里也不铺 JSON（hideInDetail）', !!f && f.hideInDetail === true, f && f.hideInDetail);
  check(key + '：写明 formHiddenReason（详情 / 表单一致性检查要求）', !!f && typeof f.formHiddenReason === 'string' && f.formHiddenReason.trim().length > 0, f && f.formHiddenReason);
}

check('datasets 没有 sharePolicy 字段（非敏感集合，不外发）', !dsField('sharePolicy'));
check('capabilities：不收藏、不打开外链、复制文本、页头动作齐全（导入 / 模板 / 导出 / 刷新）', !!ds && !!ds.capabilities && ds.capabilities.favorite === false && ds.capabilities.open === null && ds.noFavorite === true && Array.isArray(ds.capabilities.copyKinds) && ds.capabilities.copyKinds.indexOf('text') >= 0 && ['importData', 'importTemplate', 'exportData', 'refresh'].every((a) => ds.capabilities.headerActions.indexOf(a) >= 0), ds && ds.capabilities);
check('集合 key 不重复、全部挂「资产」组、link 目标都存在', (() => {
  const keys = new Set(cs.COLLECTIONS.map((c) => c.key));
  return keys.size === cs.COLLECTIONS.length && cs.COLLECTIONS.every((c) => c.group === '资产') && cs.COLLECTIONS.every((c) => c.fields.filter((f) => f.type === 'link').every((f) => keys.has(f.linkTo)));
})(), cs.COLLECTIONS.map((c) => c.group));

checkFn('编码出的 data 键和 collections 里 datasets 的字段一一对应（存得进 datasets 记录）', () => {
  const enc = encodeDataset(goodInput());
  must(enc.ok, JSON.stringify(enc.errors));
  eq(Object.keys(enc.data).sort(), ds.fields.map((f) => f.key).sort());
});

/* ============================================================
 * 7. 源码契约：DataTool.tsx + DataPoolCard.tsx
 * ============================================================ */
const dataTool = read('src/pages/DataTool.tsx');
const card = read('src/components/DataPoolCard.tsx');

check('DataTool：引入 DataPoolCard / DataPoolSaveModal 组件', /import DataPoolCard, \{ DataPoolSaveModal \} from '\.\.\/components\/DataPoolCard'/.test(dataTool));
check('DataTool：页面里渲染了数据池卡片（refreshKey + onLoad 回调）', /<DataPoolCard\s+refreshKey=\{poolRefresh\}\s+onLoad=\{loadDataset\}/.test(dataTool));
check('DataTool：渲染保存弹窗（open / columns / rows 都接上）', /<DataPoolSaveModal[\s\S]{0,160}?open=\{poolSaveOpen\}[\s\S]{0,160}?columns=\{activeFieldNames\}[\s\S]{0,80}?rows=\{multiRows\}/.test(dataTool));
check('DataTool：多字段模式有「保存为数据池」按钮', /保存为数据池/.test(dataTool) && /<Button[\s\S]{0,260}?保存为数据池[\s\S]{0,40}?<\/Button>/.test(dataTool));
check('DataTool：按钮仅在有完整可存结果时可用（disabled={!canSavePool}）', /disabled=\{!canSavePool\}/.test(dataTool));
check('DataTool：canSavePool 排除空表 / 无快照 / 大数量预览 / 正在生成', /const canSavePool =[\s\S]{0,220}?multiRows\.length > 0[\s\S]{0,80}?!!multiSnap[\s\S]{0,80}?!multiPartial[\s\S]{0,60}?!busyFile/.test(dataTool));
check('DataTool：禁用原因写进 Tooltip（大数量预览 / 没生成 / 正在生成都说明）', /poolSaveHint/.test(dataTool) && /当前只是大数量预览/.test(dataTool) && /先在「多字段组合」里生成一批数据/.test(dataTool));
check('DataTool：大数量分支把预览标成 partial（不会把截断的 200 行当完整数据集）', /n > LARGE_THRESHOLD[\s\S]{0,1500}?putMultiRows\([\s\S]{0,260}?\{ partial: true \}/.test(dataTool));
check('DataTool：生成到文件成功后清掉预览行与 partial 标记', /setMultiSnap\(null\);[\s\S]{0,80}?setMultiPartial\(false\);/.test(dataTool));
check('DataTool：字段一改作废旧结果时也清 partial / 载入提示', /toast\('字段已改，请重新生成', 'warning'\)/.test(dataTool) && /setLoadedFromPool\(false\)/.test(dataTool));
check('DataTool：有 loadDataset 载入处理，切回 multi 模式并清 lastExport', /const loadDataset = \(ds: \{ name: string; columns: string\[\]; rows: string\[\]\[ \] \}\)/.test(dataTool) || /const loadDataset = \(ds:/.test(dataTool), 'no loadDataset');
check('DataTool：载入用列名重建 fields（nameAuto:false，不会被自动改名冲掉）', /makeField\(\{ name: col, type: 'name', fixed: '', nameAuto: false \}\)/.test(dataTool));
check('DataTool：载入时快照指纹用新字段表算好显式传入（否则会被 effect 当成字段改过而清空）', /setFields\(nextFields\);[\s\S]{0,260}?setMode\('multi'\);[\s\S]{0,160}?putMultiRows\([\s\S]{0,260}?\{ sig: fieldsSignature\(nextFields\) \}/.test(dataTool));
check('DataTool：载入后提示并滚回结果面板', /已载入「\$\{ds\.name\}」到多字段组合/.test(dataTool) && /scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/.test(dataTool));
check('DataTool：保存成功后关窗 + 让数据池列表重拉', /onSaved=\{\(\) => \{[\s\S]{0,120}?setPoolSaveOpen\(false\);[\s\S]{0,80}?setPoolRefresh\(\(n\) => n \+ 1\);/.test(dataTool));
check('DataPoolCard：从 shared/dataPool 引入纯函数', /import \{ LIMITS, decodeDataset, encodeDataset, summaryOf, toCsvText \} from '\.\.\/\.\.\/shared\/dataPool'/.test(card));
check('DataPoolCard：mount / refreshKey 变化时拉 api.records(\'datasets\')', /api\.records\('datasets'\)/.test(card) && /\}, \[reload, refreshKey\]\)/.test(card));
check('DataPoolCard：兼容 records 回包（数组 / {items}）并用 decodeDataset 解码', /function listItems\(res: any\)/.test(card) && /decodeDataset\(r && r\.data\)/.test(card));
check('DataPoolCard：按 updated_at 倒序展示', /next\.sort\(\(a, b\) => b\.updatedAt - a\.updatedAt\)/.test(card));
check('DataPoolCard：每条显示名称 + N 列 × M 行 + 关联标签 + 备注（截断）', /className="datapool-name"/.test(card) && /summaryOf\(it\.columns, it\.rows\)/.test(card) && /关联用例：\{it\.caseRef\}/.test(card) && /关联执行：\{runText\}/.test(card) && /className="datapool-note muted" title=\{it\.note\}/.test(card));
check('DataPoolCard：关联执行显示 runs 标题，取不到退回 id', /runTitles\[it\.runRef\] \|\| it\.runRef/.test(card) && /api\.records\('runs'\)\.catch\(\(\) => null\)/.test(card));
check('DataPoolCard：有「载入」入口，解码失败的禁用，点击把副本交给 onLoad', /className="datapool-actions"|className="datapool-ops"/.test(card) && />\s*载入\s*<\/Button>/.test(card) && /disabled=\{!it\.ok \|\| !onLoad\}/.test(card) && /onLoad\(\{ name: it\.name, columns: it\.columns\.slice\(\), rows: it\.rows\.map\(\(r\) => r\.slice\(\)\) \}\)/.test(card));
check('DataPoolCard：有「复制 CSV」—— toCsvText 后调 api.copy(text, false) + toast', />\s*复制 CSV\s*<\/Button>/.test(card) && /toCsvText\(it\.columns, it\.rows, \{ bom: false \}\)/.test(card) && /await api\.copy\(text, false\)/.test(card) && /已复制「' \+ it\.name \+ '」的 CSV/.test(card));
check('DataPoolCard：有「删除」—— Popconfirm 确认 → api.removeRecord（移回收站）→ 刷新 + toast', /<Popconfirm/.test(card) && /onConfirm=\{\(\) => removeItem\(it\)\}/.test(card) && /await api\.removeRecord\(it\.id\)/.test(card) && /已移入回收站，可在回收站里恢复/.test(card) && /void reload\(\);/.test(card));
check('DataPoolCard：删除文案写明会进回收站、可恢复；危险按钮用 danger 样式', /会移入回收站，之后可以在回收站里恢复。/.test(card) && /okButtonProps=\{\{ danger: true \}\}/.test(card) && /\bdanger\b/.test(card));
check('DataPoolCard：拉取失败不崩 —— 保留旧列表并给原因 + 重试；首次失败给失败文案', /setError\(errText\(e\)\)/.test(card) && /message=\{items\.length \? '数据池刷新失败/.test(card) && /onClick=\{\(\) => void reload\(\)\}/.test(card));
check('DataPoolCard：空态用统一 StateEmpty（no-data + 下一步）', /<StateEmpty[\s\S]{0,120}?kind="no-data"[\s\S]{0,160}?object="数据集"/.test(card));
check('DataPoolCard：保存弹窗用 Modal，宽度走 DIALOG_W 档位', /<Modal\b/.test(card) && /width=\{DIALOG_W\.sm\}/.test(card) && /import \{ DIALOG_W \} from '\.\.\/dialogWidth'/.test(card));
check('DataPoolCard：弹窗有名称（必填 *）/ 关联用例 / 关联执行 / 备注 四个输入', /数据集名称<span className="datapool-req">\*<\/span>/.test(card) && /关联用例（可选）/.test(card) && /关联执行（可选）/.test(card) && /备注（可选）/.test(card) && /<Input\.TextArea/.test(card));
check('DataPoolCard：关联执行是 runs 下拉（可搜索 / 可清空）', /api\.records\('runs'\)/.test(card) && /showSearch/.test(card) && /allowClear/.test(card) && /optionFilterProp="label"/.test(card));
check('DataPoolCard：runs 加载失败退化成普通 Input（不拦保存）', /runsState === 'failed' \? \([\s\S]{0,420}?<Input[\s\S]{0,220}?id="datapool-save-run"/.test(card) && /不影响保存/.test(card));
check('DataPoolCard：保存前调 encodeDataset 校验；不通过就地列 errors、不调保存', /const enc = encodeDataset\(\{ name, columns, rows, caseRef, runRef, note \}\)/.test(card) && /if \(!enc\.ok \|\| !enc\.data\) \{[\s\S]{0,200}?setErrors\(enc\.errors/.test(card) && /<Alert[\s\S]{0,200}?className="datapool-form-err"[\s\S]{0,160}?message="还不能保存"/.test(card));
check('DataPoolCard：保存走 api.saveRecord → collection datasets，payload 形状正确（新建不传 id）', /api\.saveRecord\(\{\s*collection: 'datasets',\s*data: enc\.data,\s*tags: \[\],\s*favorite: false\s*\}\)/.test(card) && !/api\.saveRecord\(\{\s*id:/.test(card));
check('DataPoolCard：保存成功 toast + 回调 onSaved（DataTool 据此刷新列表、关窗）+ 处理 persisted=false', /toast\('已存入数据池：' \+ enc\.data\.name\)/.test(card) && /if \(onSaved\) onSaved\(saved\)/.test(card) && /saved\.persisted === false/.test(card));
check('DataPoolCard：保存失败（主进程拒了）就地提示 + toast，不静默', /setErrors\(\['保存失败：' \+ msg\]\)/.test(card) && /toast\('保存失败：' \+ msg, 'error'\)/.test(card));
check('DataPoolCard：不直接碰 localStorage / saveSettings（数据只走 records API）', !/localStorage|sessionStorage|saveSettings/.test(card));

/* ---- DataTool 原有功能没被搞坏（关键文案 + 关键结构） ---- */
const KEEP_TEXTS = ['多字段组合', '单类型', '复制（TSV）', '复制全部', '导出 CSV', '导出 JSON', '用作压测参数', '添加字段', '生成并导出', '默认按类型自动命名', '字段已改，请重新生成'];
const missingTexts = KEEP_TEXTS.filter((t) => dataTool.indexOf(t) < 0);
check('DataTool 原有功能关键文案都还在', missingTexts.length === 0, missingTexts);
check('DataTool：TYPES 下拉虚拟化仍只关 2 处（没在页面里乱加 Select）', (dataTool.match(/virtual=\{false\}/g) || []).length === 2, (dataTool.match(/virtual=\{false\}/g) || []).length);
check('DataTool：大数量阈值 / 预览常量未动（200 / 200）', /LARGE_THRESHOLD = 200/.test(dataTool) && /PREVIEW_ROWS = 200/.test(dataTool));
check('DataTool：generateToFile 仍在，大数量仍走文件，且距阈值判断 1500 字内', /generateToFile/.test(dataTool) && /n > LARGE_THRESHOLD[\s\S]{0,1500}?generateToFile/.test(dataTool));
check('DataTool：导出 CSV 仍带 BOM + 引号转义', /\\uFEFF/.test(dataTool) && /replace\(\/"\/g, '""'\)/.test(dataTool));
check('DataTool：Ctrl+Enter 热键、字段行 key、删除 / 复制 aria-label 都还在', /useHotkeys\(\{\s*'Ctrl\+Enter'/.test(dataTool) && /<tr key=\{f\.id\}>/.test(dataTool) && /aria-label=\{'删除字段 ' \+/.test(dataTool) && /aria-label=\{'复制第 ' \+/.test(dataTool));
check('DataTool：仍用统一空状态 StateEmpty，没有旧空状态写法', /components\/states\/StateEmpty/.test(dataTool) && !/className="empty-state"|className="empty-tip"/.test(dataTool));
check('DataTool：多字段预览列 / 行 key 仍按内容，不用纯下标', /key=\{previewKey\(row\.join\('\\u0001'\), i\)\}/.test(dataTool) && /key=\{activeFieldNames\[j\] \|\| j\}/.test(dataTool));

/* ============================================================
 * 8. 样式契约：12-datapool.css
 * ============================================================ */
const css = read('src/styles/12-datapool.css');
check('样式：写了 .datapool- 前缀的类（不是空占位）', /\.datapool-[a-z-]+/.test(css));
check('样式：卡片 / 条目 / 操作区 / 表单 / 载入提示 / 备注截断 类都在', ['.datapool-card', '.datapool-item', '.datapool-ops', '.datapool-form', '.datapool-loaded-tip', '.datapool-note', '.datapool-save-wrap'].every((c) => css.indexOf(c) >= 0), ['.datapool-card', '.datapool-item', '.datapool-ops', '.datapool-form', '.datapool-loaded-tip', '.datapool-note', '.datapool-save-wrap'].filter((c) => css.indexOf(c) < 0));
check('样式：备注截断用了 ellipsis + nowrap + overflow hidden', /\.datapool-note\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/.test(css));
check('样式：没有任何 hex 色值', !/#[0-9a-fA-F]{3,8}\b/.test(css), (css.match(/#[0-9a-fA-F]{3,8}\b/g) || []).join(','));
check('样式：没有 rgb / rgba / hsl 硬编码', !/\b(rgba?|hsla?)\s*\(/.test(css), (css.match(/\b(rgba?|hsla?)\s*\(/g) || []).join(','));
check('样式：不写半像素字号（没有 11.5px 这类写法）', !/11\.5px/.test(css));
check('样式：颜色声明一律走 var(--…) 令牌', (() => {
  const decls = [...css.matchAll(/(?:^|[;{\s])(color|background|background-color|border-color|fill|stroke)\s*:\s*([^;]+);/g)].map((m) => m[2].trim());
  return decls.length >= 8 && decls.every((v) => /^var\(--[a-z0-9-]+\)$/.test(v) || v === 'none' || v === 'transparent' || v === 'inherit');
})(), '存在非令牌颜色写法');
check('样式：含窄窗口适配（@media max-width）', /@media\s*\(max-width:\s*720px\)/.test(css));
check('样式：build-styles 的 ORDER 已登记 12-datapool.css（lead 重拼时会被收进聚合文件）', /'12-datapool\.css'/.test(read('scripts/build-styles.cjs')));

/* ============================================================
 * 9. 字节闸：encodeDataset 的 LIMITS 和 electron/store.js 对齐
 * ============================================================ */
const storeSrc = read('electron/store.js');
check('store.js：单条上限常量仍是 1024 * 1024 = LIMITS.recordBytes', /const RECORD_MAX_BYTES = 1024 \* 1024;/.test(storeSrc) && LIMITS.recordBytes === 1024 * 1024);
check('store.js：单字段上限常量仍是 256 * 1024 = LIMITS.fieldBytes', /const RECORD_TEXT_FIELD_MAX_BYTES = 256 \* 1024;/.test(storeSrc) && LIMITS.fieldBytes === 256 * 1024);
check('datasets 的 columns / rows 是 textarea → 确实会被 store 的大文本闸管到（所以 LIMITS 必须对齐）', !!dsField('columns') && dsField('columns').type === 'textarea' && !!dsField('rows') && dsField('rows').type === 'textarea');

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 测试数据池（v1.18.0）测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
