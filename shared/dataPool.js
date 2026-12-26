'use strict';

/**
 * 测试数据池（v1.18.0）—— 纯函数，零依赖、零 require。
 *
 * 「测试数据」页多字段组合生成的结果，以前关掉页面就没了。这里把一批数据
 * 存成「数据集」记录（集合 datasets）：有名字 + 列 + 行，能载入回多字段模式、
 * 能复制 CSV、能关联用例 / 执行记录，跟着备份走。
 *
 * 为什么要单独一个纯函数模块：
 *   · DataTool 页（TSX）跑不了 node 测试，编码 / 解码 / CSV 这些规则放这里能直接单测；
 *   · 存进去的是 JSON 字符串（columns / rows），写坏了读出来就是一堆乱码 ——
 *     编码时严格校验、解码时容错并给出「哪里坏了」，两边都在这一个文件里，口径不分家。
 *
 * 存储形状（datasets 记录的 data）：
 *   {
 *     name:     '回归用-老用户账号',        // 必填
 *     columns:  '["userName","mobile"]',    // JSON 字符串数组：列名，顺序即列顺序
 *     rows:     '[["张三","13800138000"]]',  // JSON 二维字符串数组：每行宽度 = 列数
 *     caseRef:  'TC-ORDER-012',             // 可选
 *     runRef:   'r_xxxx',                   // 可选：runs 记录的 id（link 字段）
 *     note:     '…'                         // 可选
 *   }
 *
 * 为什么不是直接把数组存进 data：通用表单 / 导出 / 导入模板都按字符串字段处理，
 * JSON 字符串和 accounts / elements / steps 这些结构化字段是同一套存法。
 */

/**
 * 各项上限。
 *
 * 字节上限必须和主进程写库前的字节闸对齐（electron/store.js）：
 *   · type 为 code / textarea 的字段算大文本，单字段 ≤ 256 KB；
 *   · 一条记录 data 序列化后 ≤ 1 MB。
 * 主进程那道闸超了会直接抛 RECORD_FIELD_TOO_LARGE / RECORD_TOO_LARGE、一个字节都不写。
 * 这里提前按同一套阈值拦，报错才能说到点子上（「少存几行 / 拆成两个数据集」），
 * 而不是等主进程甩回来一句「库是纯内存的」。scripts/test-data-pool.cjs 钉住了两边相等。
 */
const LIMITS = Object.freeze({
  /** 数据集名称最多多少个字符 */
  name: 80,
  /** 单个列名最多多少个字符 */
  colName: 64,
  /** 关联用例（TC 编号 / 用例名）最多多少个字符 */
  caseRef: 100,
  /** 关联执行（runs 记录 id）最多多少个字符 */
  runRef: 100,
  /** 备注最多多少个字符 */
  note: 500,
  /** 最多多少列 */
  columns: 100,
  /** 最多多少行（再多就不是「一批测试数据」了，该拆或者走文件导出） */
  rows: 5000,
  /** 单个大文本字段（columns / rows 各自）的 UTF-8 字节上限：256 KB */
  fieldBytes: 256 * 1024,
  /** 整条记录 data 的 UTF-8 字节上限：1 MB */
  recordBytes: 1024 * 1024
});

/** 任何值 → 文本：null / undefined 当空串，其余 String()（数字 / 布尔也能落成字符串） */
function textOf(v) {
  return v === null || v === undefined ? '' : String(v);
}

/**
 * 字符串的 UTF-8 字节数（等价于 Buffer.byteLength(str, 'utf8')，但不依赖 Buffer / TextEncoder）。
 *
 * 渲染进程（浏览器 / Electron renderer）里没有 Buffer，所以手算：
 *   1 字节：0x00~0x7F；2 字节：0x80~0x7FF；3 字节：其余 BMP；
 *   代理对（高位 D800~DBFF + 低位 DC00~DFFF）合起来是一个码点，占 4 字节。
 */
function utf8Bytes(str) {
  const s = textOf(str);
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        // 落单的高位代理：按替换符算 3 字节（和 Buffer.byteLength 一致）
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 字节数 → 人看的文本（给报错用：296 KB / 1.0 MB） */
function bytesText(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return Math.ceil(bytes / 1024) + ' KB';
}

/**
 * 编码：把「名称 + 列 + 行 + 可选项」校验并打包成 datasets 记录的 data（字段全是字符串）。
 *
 * 不抛异常：所有问题都收进 errors（中文、可直接展示），调用方看 ok 决定存不存。
 * 校验规则：
 *   · name：去首尾空白后非空，≤ LIMITS.name；
 *   · columns：字符串数组，非空、≤ LIMITS.columns；每列去空白后非空、≤ LIMITS.colName、不能重名；
 *   · rows：二维数组，非空、≤ LIMITS.rows；每行必须是数组且宽度 = 列数；
 *           单元格一律转字符串（null / undefined → 空串）；一个值都没有的空行（[]）拒收；
 *           注意「整行都是空串」不算空行 —— 空字符串是合法的边界测试值，照常住里存；
 *   · caseRef / runRef / note：可选，去空白后不超过各自上限；
 *   · 字节闸：rows 序列化后 ≤ 256 KB、整条 data ≤ 1 MB（对齐主进程写库闸）。
 *
 * @param {{name?:any, columns?:any, rows?:any, caseRef?:any, runRef?:any, note?:any}} input
 * @returns {{ok:boolean, errors:string[], data:null|{name:string, columns:string, rows:string, caseRef:string, runRef:string, note:string}}}
 */
function encodeDataset(input) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = [];

  /* ---------- name ---------- */
  const name = textOf(src.name).trim();
  if (!name) {
    errors.push('数据集名称不能为空');
  } else if (name.length > LIMITS.name) {
    errors.push('数据集名称太长：最多 ' + LIMITS.name + ' 个字符（当前 ' + name.length + ' 个）');
  }

  /* ---------- columns ---------- */
  const rawCols = Array.isArray(src.columns) ? src.columns : null;
  const columns = [];
  if (!rawCols) {
    errors.push('列定义必须是数组');
  } else {
    if (rawCols.length === 0) errors.push('至少要有一列');
    if (rawCols.length > LIMITS.columns) {
      errors.push('列太多了：最多 ' + LIMITS.columns + ' 列（当前 ' + rawCols.length + ' 列）');
    }
    const seen = Object.create(null);
    rawCols.forEach((raw, i) => {
      const at = i + 1;
      if (typeof raw !== 'string') {
        errors.push('第 ' + at + ' 列的名字必须是文本');
        columns.push('');
        return;
      }
      const col = raw.trim();
      columns.push(col);
      if (!col) {
        errors.push('第 ' + at + ' 列的名字不能为空');
        return;
      }
      if (col.length > LIMITS.colName) {
        errors.push('第 ' + at + ' 列的名字太长：最多 ' + LIMITS.colName + ' 个字符（当前 ' + col.length + ' 个）');
      }
      if (seen[col] !== undefined) {
        errors.push('列名重复：「' + col + '」（第 ' + (seen[col] + 1) + ' 列和第 ' + at + ' 列）');
      } else {
        seen[col] = i;
      }
    });
  }

  /* ---------- rows ---------- */
  const rawRows = Array.isArray(src.rows) ? src.rows : null;
  const rows = [];
  if (!rawRows) {
    errors.push('行数据必须是数组');
  } else {
    if (rawRows.length === 0) errors.push('还没有数据行，至少要有一行');
    if (rawRows.length > LIMITS.rows) {
      errors.push('行数太多了：最多 ' + LIMITS.rows + ' 行（当前 ' + rawRows.length + ' 行），可以拆成多个数据集');
    }
    const width = rawCols ? rawCols.length : -1;
    let bad = 0;
    // 行级报错最多列 5 条（否则几千行坏数据会把弹窗刷爆），多出来的合并成一句
    const addRowErr = (msg) => {
      bad += 1;
      if (bad <= 5) errors.push(msg);
    };
    rawRows.forEach((raw, i) => {
      const at = i + 1;
      if (!Array.isArray(raw)) {
        rows.push([]);
        addRowErr('第 ' + at + ' 行不是数组');
        return;
      }
      const cells = raw.map(textOf);
      rows.push(cells);
      // 空行 = 一个值都没有（[]）。整行都是空串（['','']）是合法的边界数据，不拦。
      if (raw.length === 0) {
        addRowErr('第 ' + at + ' 行是空行（没有任何值）');
        return;
      }
      if (width >= 0 && raw.length !== width) {
        addRowErr('第 ' + at + ' 行有 ' + raw.length + ' 个值，和列数（' + width + '）对不上');
      }
    });
    if (bad > 5) errors.push('…另有 ' + (bad - 5) + ' 行也有问题（只列前 5 条）');
  }

  /* ---------- 可选字段 ---------- */
  const caseRef = textOf(src.caseRef).trim();
  if (caseRef.length > LIMITS.caseRef) {
    errors.push('关联用例太长：最多 ' + LIMITS.caseRef + ' 个字符（当前 ' + caseRef.length + ' 个）');
  }
  const runRef = textOf(src.runRef).trim();
  if (runRef.length > LIMITS.runRef) {
    errors.push('关联执行太长：最多 ' + LIMITS.runRef + ' 个字符（当前 ' + runRef.length + ' 个）');
  }
  const note = textOf(src.note).trim();
  if (note.length > LIMITS.note) {
    errors.push('备注太长：最多 ' + LIMITS.note + ' 个字符（当前 ' + note.length + ' 个）');
  }

  if (errors.length) return { ok: false, errors, data: null };

  /* ---------- 序列化 + 字节闸（对齐 electron/store.js） ---------- */
  const data = {
    name,
    columns: JSON.stringify(columns),
    rows: JSON.stringify(rows),
    caseRef,
    runRef,
    note
  };
  const rowsBytes = utf8Bytes(data.rows);
  if (rowsBytes > LIMITS.fieldBytes) {
    errors.push(
      '行数据太大：序列化后约 ' +
        bytesText(rowsBytes) +
        '，超过单字段上限 ' +
        bytesText(LIMITS.fieldBytes) +
        ' —— 请减少行数或列数，或者拆成多个数据集'
    );
  }
  const totalBytes = utf8Bytes(JSON.stringify(data));
  if (totalBytes > LIMITS.recordBytes) {
    errors.push(
      '整条数据集太大：序列化后约 ' +
        bytesText(totalBytes) +
        '，超过单条上限 ' +
        bytesText(LIMITS.recordBytes) +
        ' —— 请减少行数或拆成多个数据集'
    );
  }
  if (errors.length) return { ok: false, errors, data: null };
  return { ok: true, errors: [], data };
}

/** 把「解析出来的行」规整成字符串二维数组；不是数组的行丢掉并记一笔（容错，不抛） */
function normalizeDecodedRows(list, errors) {
  const out = [];
  let dropped = 0;
  for (const raw of list) {
    if (!Array.isArray(raw)) {
      dropped += 1;
      continue;
    }
    out.push(raw.map(textOf));
  }
  if (dropped) errors.push('有 ' + dropped + ' 行不是数组，已忽略');
  return out;
}

/** 解码时也走的结构校验：和编码同一套口径（列名非空 / 不重名、行宽对得上、没有空行） */
function checkDecodedShape(columns, rows, errors) {
  const seen = Object.create(null);
  columns.forEach((col, i) => {
    const at = i + 1;
    if (!col) {
      errors.push('第 ' + at + ' 列的名字为空');
      return;
    }
    if (seen[col] !== undefined) {
      errors.push('列名重复：「' + col + '」（第 ' + (seen[col] + 1) + ' 列和第 ' + at + ' 列）');
    } else {
      seen[col] = i;
    }
  });

  if (!columns.length || !rows.length) return;
  const width = columns.length;
  let bad = 0;
  const add = (msg) => {
    bad += 1;
    if (bad <= 3) errors.push(msg);
  };
  rows.forEach((row, i) => {
    const at = i + 1;
    if (row.length === 0) {
      add('第 ' + at + ' 行是空行（没有任何值）');
      return;
    }
    if (row.length !== width) {
      add('第 ' + at + ' 行有 ' + row.length + ' 个值，和列数（' + width + '）对不上');
    }
  });
  if (bad > 3) errors.push('…另有 ' + (bad - 3) + ' 行也有问题（只列前 3 条）');
}

/**
 * 解码：datasets 记录的 data → {name, columns, rows, caseRef, runRef, note, errors, ok}。
 *
 * 容错优先（备份可能是手改的 / 老版本写的 / 字段缺了）：
 *   · 坏 JSON、不是数组、缺字段 → 对应项当空，错误收进 errors，绝不抛；
 *   · columns / rows 原本就是数组（不是 JSON 字符串）也认；
 *   · 单元格一律转字符串，不是数组的行忽略；
 *   · name 缺失显示成「(未命名)」（不单列为错误：记录本身还在，改名即可）；
 *   · ok = 结构完整可用（能载入回多字段、能复制 CSV）；大小 / 长度上限不在这里卡。
 *
 * @param {any} raw datasets 记录的 data
 * @returns {{name:string, columns:string[], rows:string[][], caseRef:string, runRef:string, note:string, errors:string[], ok:boolean}}
 */
function decodeDataset(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const errors = [];
  const name = textOf(d.name).trim() || '(未命名)';
  const caseRef = textOf(d.caseRef).trim();
  const runRef = textOf(d.runRef).trim();
  const note = textOf(d.note).trim();

  /* ---------- columns ---------- */
  let columns = [];
  let colsBroken = false;
  const rawCols = d.columns;
  if (rawCols === undefined || rawCols === null || rawCols === '') {
    colsBroken = true;
    errors.push('缺少列定义');
  } else if (Array.isArray(rawCols)) {
    columns = rawCols.map((x) => textOf(x).trim());
  } else if (typeof rawCols === 'string') {
    try {
      const parsed = JSON.parse(rawCols);
      if (Array.isArray(parsed)) columns = parsed.map((x) => textOf(x).trim());
      else {
        colsBroken = true;
        errors.push('列定义不是数组');
      }
    } catch (e) {
      colsBroken = true;
      errors.push('列定义不是合法 JSON');
    }
  } else {
    colsBroken = true;
    errors.push('列定义格式不认识');
  }
  if (!colsBroken && columns.length === 0) errors.push('列定义是空的');

  /* ---------- rows ---------- */
  let rows = [];
  let rowsBroken = false;
  const rawRows = d.rows;
  if (rawRows === undefined || rawRows === null || rawRows === '') {
    rowsBroken = true;
    errors.push('缺少行数据');
  } else if (Array.isArray(rawRows)) {
    rows = normalizeDecodedRows(rawRows, errors);
  } else if (typeof rawRows === 'string') {
    try {
      const parsed = JSON.parse(rawRows);
      if (Array.isArray(parsed)) rows = normalizeDecodedRows(parsed, errors);
      else {
        rowsBroken = true;
        errors.push('行数据不是数组');
      }
    } catch (e) {
      rowsBroken = true;
      errors.push('行数据不是合法 JSON');
    }
  } else {
    rowsBroken = true;
    errors.push('行数据格式不认识');
  }
  if (!rowsBroken && rows.length === 0) errors.push('没有可用的数据行');

  checkDecodedShape(columns, rows, errors);

  return {
    name,
    columns,
    rows,
    caseRef,
    runRef,
    note,
    errors,
    ok: errors.length === 0
  };
}

/** 单个 CSV 单元格：含逗号 / 引号 / 换行（含 \r）就包双引号，里面的引号翻倍；其余原样 */
function csvCell(v) {
  const t = textOf(v);
  return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

/**
 * 列 + 行 → CSV 文本（第一行是表头）。
 *
 * @param {string[]} columns 列名（表头顺序）
 * @param {string[][]} rows  数据行
 * @param {{bom?: boolean}} [opts] bom=true 时开头加 \uFEFF（给 Excel 直接打开用；复制到剪贴板不需要）
 * @returns {string} 以 \n 换行、末尾不带换行的 CSV 文本
 *
 * 转义按 RFC 4180 的最小集：值里有逗号、双引号、\n、\r 才包引号，引号写成两个；
 * 空值就是空（两个逗号挨着），中文原样输出。和 DataTool 页「导出 CSV」同一套规则，
 * 只是那边是下载文件（带 BOM）、这边是复制进剪贴板（默认不带 BOM）。
 */
function toCsvText(columns, rows, opts) {
  const cols = Array.isArray(columns) ? columns : [];
  const list = Array.isArray(rows) ? rows : [];
  const lines = [cols.map(csvCell).join(',')];
  for (const row of list) {
    lines.push((Array.isArray(row) ? row : []).map(csvCell).join(','));
  }
  const body = lines.join('\n');
  return opts && opts.bom ? '\uFEFF' + body : body;
}

/**
 * 给 UI 用的一句话摘要：「4 列 × 50 行」。非数组一律按 0 算（坏数据也不炸）。
 */
function summaryOf(columns, rows) {
  const c = Array.isArray(columns) ? columns.length : 0;
  const r = Array.isArray(rows) ? rows.length : 0;
  return c + ' 列 × ' + r + ' 行';
}

module.exports = {
  LIMITS,
  utf8Bytes,
  encodeDataset,
  decodeDataset,
  toCsvText,
  summaryOf
};
