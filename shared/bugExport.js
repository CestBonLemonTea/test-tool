'use strict';

/**
 * bugExport.js —— 缺陷清单导出（v1.16.0，批 C）。
 *
 * 纯函数、零 Node 依赖：主进程 / 渲染层 / 单测都能直接 require。
 * 只做「记录数组 → 文本」，不碰文件、不弹框（落盘在 electron/ipc/ipc-bug-export.js，
 * 复制走 api.copy，界面在 src/components/BugExportModal.tsx）。
 *
 * 三个产出口径：
 *   · buildBugMarkdown —— 给人看的清单：开头一行标题 + 引用块概况 + 表格 + 可选「详情」附录；
 *   · buildBugCsv(..., { platform: 'generic' }) —— 通用 CSV：中文列头，Excel 直接打开；
 *   · buildBugCsv(..., { platform: 'jira' })    —— Jira CSV：列头严格为
 *       Summary, Issue Type, Priority, Description, Labels, Created
 *     （没有禅道 —— 用户明确去掉了）。
 *
 * 几个约定（改之前先看）：
 *   1. 入参 bugs 是记录行 `{ id, data, tags, created_at, ... }`；也接受扁平的 data 对象
 *      （没有 data 字段时把本身当 data），单测 / 其它调用方都方便。
 *   2. opts.scope：'open'（默认，未关闭）/ 'all'（全部）。**过滤在 builder 里做**，
 *      调用方把整批记录传进来即可；「未关闭」= 状态不是「已关闭」也不是「不修」。
 *   3. opts.linkMap：id → 标题。siteId / apiRef / runRef 在导出里显示可读名字；
 *      map 里找不到（或没传）时退回 id 本身 —— 不静默丢关联。
 *   4. opts.now：导出时间（Date / 时间戳 / 可解析字符串），缺省取当前时间。
 *      单测传固定值就能钉住输出，不会因为跑测试的时刻不同而飘。
 *   5. 步骤（data.steps）里的空行一律忽略：空白不留痕，空步骤不占编号。
 *   6. CSV 行分隔用 \r\n（RFC 4180）；只有含逗号 / 引号 / 换行的格子才加双引号，
 *      内部双引号翻倍。BOM 不在这里拼 —— 存文件时由 IPC 按 bom:true 写，
 *      复制到剪贴板的是不带 BOM 的纯文本（预览区看到的也就是它）。
 */

const { COLLECTION_MAP } = require('./collections.js');

/** 取 bugs 字段定义里的选项值（唯一事实源是 shared/collections.js）；字段丢了就用兜底表 */
function optionValues(key, fallback) {
  // COLLECTION_MAP 在 collections.js 里是 reduce 出来的对象字面量，checkJs 推成 {} —— 这里显式按任意键表读
  const map = /** @type {Record<string, any>} */ (COLLECTION_MAP);
  const bugConf = map && map.bugs;
  const field =
    bugConf && Array.isArray(bugConf.fields) ? bugConf.fields.find((f) => f && f.key === key) : null;
  const list =
    field && Array.isArray(field.options)
      ? field.options
          .map((o) => (o && typeof o === 'object' ? o.value : o))
          .filter((v) => v !== undefined && v !== null && String(v) !== '')
          .map((v) => String(v))
      : [];
  return list.length ? list : fallback.slice();
}

/** 严重级 5 档（从重到轻），顺序取自集合定义 */
const SEVERITY_VALUES = optionValues('severity', ['致命', '严重', '一般', '轻微', '建议']);
/** 状态 5 档 */
const STATUS_VALUES = optionValues('status', ['待处理', '处理中', '已修待验', '已关闭', '不修']);
const DEFAULT_SEVERITY = '一般';
const DEFAULT_STATUS = '待处理';
/** 「已关闭」= 这两种状态；导出默认范围「未关闭」把这两类排除在外 */
const CLOSED_STATUSES = ['已关闭', '不修'];

/** 严重级 → Jira Priority（需求钉死的映射，别改） */
const JIRA_PRIORITY = {
  致命: 'Highest',
  严重: 'High',
  一般: 'Medium',
  轻微: 'Low',
  建议: 'Lowest'
};
const JIRA_ISSUE_TYPE = 'Bug';

/** 通用 CSV 列头（中文，Excel 可读） */
const GENERIC_HEADER = [
  '标题',
  '严重级',
  '状态',
  '发现环境',
  '关联接口',
  '关联用例',
  '发现日期',
  '修复版本',
  '复现步骤',
  '预期结果',
  '备注'
];

/** Jira CSV 列头（严格按这 6 列、这个英文名、这个顺序） */
const JIRA_HEADER = ['Summary', 'Issue Type', 'Priority', 'Description', 'Labels', 'Created'];

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

const pad2 = (n) => String(n).padStart(2, '0');

/** 任意入参 → Date；解析不了返回 null */
function asDate(value) {
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number' && isFinite(value)) {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** 导出时间：YYYY-MM-DD HH:mm（本地时区，和原型一致到分钟） */
function fmtDateTime(value) {
  const d = asDate(value) || new Date();
  return (
    d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
  );
}

function ymdOf(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

/** 记录行 → data 对象；扁平 data 也认 */
function dataOf(bug) {
  if (bug && typeof bug === 'object' && bug.data && typeof bug.data === 'object' && !Array.isArray(bug.data)) {
    return bug.data;
  }
  return bug && typeof bug === 'object' ? bug : {};
}

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** 标题统一成单行文本（标题里的换行折成空格，免得把 Markdown 表格 / CSV 行撑断） */
function titleOf(bug) {
  const d = dataOf(bug);
  const raw = d.name !== undefined && d.name !== null && d.name !== '' ? d.name : bug && bug.title;
  return str(raw).replace(/\s*\r?\n\s*/g, ' ').trim();
}

function severityOf(bug) {
  const v = str(dataOf(bug).severity).trim();
  return v || DEFAULT_SEVERITY;
}

function statusOf(bug) {
  const v = str(dataOf(bug).status).trim();
  return v || DEFAULT_STATUS;
}

function tagsOf(bug) {
  const raw = bug && Array.isArray(bug.tags) ? bug.tags : [];
  const out = [];
  for (const t of raw) {
    const s = str(t).trim();
    if (s) out.push(s);
  }
  return out;
}

/**
 * 步骤清洗：入参可以是数组（{step, expect} 或纯字符串）、JSON 字符串、多行文本或空。
 * 返回 [{step, expect}]，每格 trim；**step 与 expect 都为空的行直接丢掉**（导出忽略空步骤）。
 * 哪怕某行只填了预期、没填步骤也会保留 —— 那是用户真写了的内容，不替他删。
 */
function cleanSteps(value) {
  let raw = value;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    try {
      raw = JSON.parse(s);
    } catch (e) {
      raw = s.split(/\r?\n/).map((line) => ({ step: line, expect: '' }));
    }
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw) {
    let step = '';
    let expect = '';
    if (it && typeof it === 'object') {
      step = str(it.step).trim();
      expect = str(it.expect).trim();
    } else if (typeof it === 'string') {
      step = it.trim();
    }
    if (!step && !expect) continue;
    out.push({ step, expect });
  }
  return out;
}

function stepsOf(bug) {
  return cleanSteps(dataOf(bug).steps);
}

/** 发现日期：优先 foundAt（YYYY-MM-DD 或可解析日期），没有就看记录的创建时间；都没有返回 '' */
function dateOf(bug) {
  const d = dataOf(bug);
  const raw = d.foundAt;
  if (raw !== undefined && raw !== null && String(raw).trim()) {
    const s = String(raw).trim();
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
    const dt = asDate(raw);
    if (dt) return ymdOf(dt);
  }
  const created = asDate(bug && bug.created_at);
  return created ? ymdOf(created) : '';
}

/** 表格里的日期照原型写 MM-DD；空值给破折号 */
function shortDate(ymd) {
  return ymd ? ymd.slice(5) : '—';
}

/** id → 可读名字（linkMap 里没有就退回 id 本身） */
function linkName(id, linkMap) {
  const key = str(id).trim();
  if (!key) return '';
  const hit = linkMap && typeof linkMap === 'object' ? linkMap[key] : '';
  const name = str(hit).trim();
  return name || key;
}

/** Markdown 表格 / 行内文本：换行压成空格、竖线转义；空值给 — */
function mdCell(value) {
  const s = str(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
  return s || '—';
}

/** Markdown 行内文本（不转义竖线，用于标题 / 步骤正文） */
function mdText(value) {
  const s = str(value).replace(/\s*\r?\n\s*/g, ' ').trim();
  return s || '—';
}

/** Jira 标签 token：不能带空白 —— 空白折成 -，分号 / 逗号也换成 -（标签里不该出现分隔符） */
function labelToken(value) {
  return str(value)
    .trim()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[;；,，]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/* ------------------------------------------------------------------ *
 * 范围 / 判定（界面统计和 builder 共用同一口径）
 * ------------------------------------------------------------------ */

/** 算不算「已关闭」：状态是 已关闭 / 不修 之一 */
function isClosedBug(bug) {
  return CLOSED_STATUSES.indexOf(statusOf(bug)) >= 0;
}

/**
 * 按范围取记录。
 * @param {any[]} bugs
 * @param {'open'|'all'} [scope] 缺省 open（未关闭）
 */
function selectBugs(bugs, scope) {
  const list = Array.isArray(bugs) ? bugs.filter((b) => b && typeof b === 'object') : [];
  if (scope === 'all') return list.slice();
  return list.filter((b) => !isClosedBug(b));
}

/** 各状态条数（按状态定义顺序；未出现的不列） */
function countByStatus(bugs) {
  const counts = {};
  for (const s of STATUS_VALUES) counts[s] = 0;
  for (const b of Array.isArray(bugs) ? bugs : []) {
    if (!b || typeof b !== 'object') continue;
    const s = statusOf(b);
    counts[s] = (counts[s] || 0) + 1;
  }
  return counts;
}

/* ------------------------------------------------------------------ *
 * Markdown 清单
 * ------------------------------------------------------------------ */

/**
 * 缺陷清单（Markdown）。
 *
 * @param {any[]} bugs 整批记录（builder 内部按 opts.scope 过滤）
 * @param {{
 *   scope?: 'open'|'all',
 *   now?: Date|number|string,
 *   linkMap?: Record<string,string>,
 *   details?: boolean
 * }} [opts] details 缺省 true：附「详情」附录（复现步骤 + 预期，每条一屏）
 * @returns {string}
 */
function buildBugMarkdown(bugs, opts) {
  const o = opts || {};
  const scope = o.scope === 'all' ? 'all' : 'open';
  const list = selectBugs(bugs, scope);
  const linkMap = o.linkMap || {};
  const withDetails = o.details !== false;
  const n = list.length;

  const lines = [];
  lines.push(scope === 'all' ? '# 缺陷清单（全部 ' + n + ' 条）' : '# 缺陷清单（未关闭 ' + n + ' 条）');

  // 概况引用块：导出时间 · 共 N 条 · 状态：待处理 a / 处理中 b …（只列有数的状态，按状态顺序）
  const counts = countByStatus(list);
  const order = STATUS_VALUES.slice();
  for (const b of list) {
    const s = statusOf(b);
    if (order.indexOf(s) < 0) order.push(s);
  }
  const statusText = order
    .filter((s) => counts[s])
    .map((s) => s + ' ' + counts[s])
    .join(' / ');
  const summary = ['导出时间：' + fmtDateTime(o.now), '共 ' + n + ' 条'];
  if (statusText) summary.push('状态：' + statusText);
  lines.push('> ' + summary.join(' · '));
  lines.push('');

  // 清单表格：列顺序照原型
  lines.push('| # | 标题 | 严重级 | 状态 | 环境 | 关联接口 | 发现日期 |');
  lines.push('|---|---|---|---|---|---|---|');
  list.forEach((b, i) => {
    const d = dataOf(b);
    lines.push(
      '| ' + (i + 1) +
      ' | ' + mdCell(titleOf(b)) +
      ' | ' + mdCell(severityOf(b)) +
      ' | ' + mdCell(statusOf(b)) +
      ' | ' + mdCell(linkName(d.siteId, linkMap)) +
      ' | ' + mdCell(linkName(d.apiRef, linkMap)) +
      ' | ' + shortDate(dateOf(b)) +
      ' |'
    );
  });

  if (withDetails) {
    lines.push('');
    lines.push('## 详情');
    list.forEach((b, i) => {
      const d = dataOf(b);
      const ymd = dateOf(b);
      lines.push('');
      lines.push('### ' + (i + 1) + '. ' + mdText(titleOf(b)));
      lines.push('- 严重级：' + mdText(severityOf(b)) + '　状态：' + mdText(statusOf(b)) + '　发现日期：' + (ymd || '—'));
      lines.push(
        '- 环境：' + mdText(linkName(d.siteId, linkMap) || '—') +
        '　关联接口：' + mdText(linkName(d.apiRef, linkMap) || '—') +
        '　关联执行：' + mdText(linkName(d.runRef, linkMap) || '—')
      );
      const steps = stepsOf(b);
      if (steps.length) {
        lines.push('- 复现步骤：');
        steps.forEach((r, idx) => {
          lines.push('  ' + (idx + 1) + '. ' + mdText(r.step || '（未填步骤）'));
          if (r.expect) lines.push('     预期：' + mdText(r.expect));
        });
      }
    });
  }

  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * CSV（通用 / Jira）
 * ------------------------------------------------------------------ */

/**
 * CSV 单元格转义（RFC 4180）：含逗号 / 双引号 / 回车 / 换行时用双引号包住，内部 " → ""。
 * 不含这些字符的原样输出（不在所有格子上无谓加引号）。
 */
function csvEscape(value) {
  const s = str(value);
  if (!/[",\r\n]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function csvRowsToText(rows) {
  return rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
}

/** 通用 CSV：步骤 / 预期合进两个中文列；多步在单元格里按行排，保留原来的步骤号 */
function genericRow(bug, linkMap) {
  const d = dataOf(bug);
  const steps = stepsOf(bug);
  const stepLines = [];
  const expectLines = [];
  steps.forEach((r, i) => {
    if (r.step) stepLines.push((i + 1) + '. ' + r.step);
    if (r.expect) expectLines.push((i + 1) + '. ' + r.expect);
  });
  return [
    titleOf(bug),
    severityOf(bug),
    statusOf(bug),
    linkName(d.siteId, linkMap),
    linkName(d.apiRef, linkMap),
    str(d.caseRef).trim(),
    dateOf(bug),
    str(d.fixedIn).trim(),
    stepLines.join('\n'),
    expectLines.join('\n'),
    str(d.note).trim()
  ];
}

/**
 * Jira Description：纯文本、带换行。
 * 结构：原始标题 / 步骤 N + 缩进两格的「预期：…」/ 备注（有才写）。
 */
function jiraDescription(bug) {
  const d = dataOf(bug);
  const lines = ['原始标题：' + titleOf(bug)];
  const steps = stepsOf(bug);
  steps.forEach((r, i) => {
    if (r.step) lines.push('步骤 ' + (i + 1) + '：' + r.step);
    if (r.expect) lines.push('  预期：' + r.expect);
  });
  const note = str(d.note).trim();
  if (note) lines.push('备注：' + note);
  return lines.join('\n');
}

/** Jira Labels：环境名 + 记录的标签；每个 token 不许带空白，多个用空格分隔，去重 */
function jiraLabels(bug, linkMap) {
  const d = dataOf(bug);
  const tokens = [];
  const env = labelToken(linkName(d.siteId, linkMap));
  if (env) tokens.push(env);
  for (const t of tagsOf(bug)) {
    const tok = labelToken(t);
    if (tok) tokens.push(tok);
  }
  const seen = new Set();
  const out = [];
  for (const t of tokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out.join(' ');
}

function jiraRow(bug, linkMap, fallbackDay) {
  const sev = severityOf(bug);
  return [
    titleOf(bug),
    JIRA_ISSUE_TYPE,
    JIRA_PRIORITY[sev] || JIRA_PRIORITY[DEFAULT_SEVERITY],
    jiraDescription(bug),
    jiraLabels(bug, linkMap),
    dateOf(bug) || fallbackDay
  ];
}

/**
 * 缺陷 CSV。
 *
 * @param {any[]} bugs 整批记录（builder 内部按 opts.scope 过滤，缺省未关闭）
 * @param {{ platform?: 'generic'|'jira', scope?: 'open'|'all', now?: Date|number|string, linkMap?: Record<string,string> }} [opts]
 * @returns {string} 文本（不带 BOM；行分隔 \r\n）
 */
function buildBugCsv(bugs, opts) {
  const o = opts || {};
  const platform = o.platform === 'jira' ? 'jira' : 'generic';
  const scope = o.scope === 'all' ? 'all' : 'open';
  const list = selectBugs(bugs, scope);
  const linkMap = o.linkMap || {};
  if (platform === 'jira') {
    const when = asDate(o.now) || new Date();
    const fallbackDay = ymdOf(when);
    const rows = [JIRA_HEADER.slice()];
    for (const b of list) rows.push(jiraRow(b, linkMap, fallbackDay));
    return csvRowsToText(rows);
  }
  const rows = [GENERIC_HEADER.slice()];
  for (const b of list) rows.push(genericRow(b, linkMap));
  return csvRowsToText(rows);
}

/**
 * 保存时的默认文件名（不含目录；目录由保存框决定，默认桌面）。
 * 例：缺陷清单-未关闭-2026-12-26.md / 缺陷清单-全部-Jira-2026-12-26.csv
 */
function bugExportFileName(opts) {
  const o = opts || {};
  const platform = o.platform === 'jira' ? 'jira' : o.platform === 'generic' ? 'generic' : 'md';
  const scopeLabel = o.scope === 'all' ? '全部' : '未关闭';
  const when = asDate(o.now) || new Date();
  const stamp = ymdOf(when);
  if (platform === 'jira') return '缺陷清单-' + scopeLabel + '-Jira-' + stamp + '.csv';
  if (platform === 'generic') return '缺陷清单-' + scopeLabel + '-通用-' + stamp + '.csv';
  return '缺陷清单-' + scopeLabel + '-' + stamp + '.md';
}

module.exports = {
  SEVERITY_VALUES,
  STATUS_VALUES,
  DEFAULT_SEVERITY,
  DEFAULT_STATUS,
  CLOSED_STATUSES,
  JIRA_PRIORITY,
  GENERIC_HEADER,
  JIRA_HEADER,
  buildBugMarkdown,
  buildBugCsv,
  bugExportFileName,
  selectBugs,
  isClosedBug,
  countByStatus,
  cleanSteps,
  csvEscape,
  dataOf,
  titleOf,
  severityOf,
  statusOf,
  dateOf,
  fmtDateTime
};
