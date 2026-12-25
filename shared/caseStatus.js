'use strict';
/**
 * 用例通过状态的唯一纯逻辑源（主进程、渲染层、预览、测试共用）。
 *
 * 只存本地 meta（键 CASE_RESULT_KEY），绝不写回用例 md。
 * 一条记录 = 用例指纹 + 每条预期是否勾选 + 整条是否通过 + 是否手动确认整条通过：
 *   - passed 为 true、manual 为 false：逐条勾满自动推导出的通过；
 *   - passed 为 true、manual 为 true ：手动点过整条标签，独立于底下勾选多少；
 *   - 取消任意一条时，自动推导的通过会回灰，手动确认的整条通过保持绿色。
 * 整条指纹变了，旧记录直接当不存在（不删除文件，不拿旧通过冒充新内容）。
 */

const CASE_RESULT_KEY = 'caseResults.v1';

function normText(v) {
  return String(v == null ? '' : v)
    .replace(/\u00a0/g, ' ')
    .replace(/[；;]\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

function hashHex(str) {
  // 双路 32 位滚动哈希拼 64 位十六进制，足够本机状态去重；不用 Node crypto，浏览器预览也能跑。
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) ^ (h2 >>> 13);
  }
  h1 = (h1 ^ (h2 >>> 16)) >>> 0;
  h2 = (h2 ^ (h1 >>> 15)) >>> 0;
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function normItem(x) {
  if (!x || typeof x !== 'object') return normText(x);
  const extras = [];
  if (x.label) extras.push('label:' + normText(x.label));
  if (Number.isInteger(x.resultNo)) extras.push('resultNo:' + x.resultNo);
  if (Number.isInteger(x.no)) extras.push('no:' + x.no);
  return extras.concat([normText(x.text)]).join('|');
}

/** 用例指纹：只覆盖解析后的实质字段，排版空白/行尾分号变化不算变更；任何内容/顺序/标签/归属变化都算。 */
function caseFingerprint(c) {
  const x = c || {};
  const payload = [
    'tc-status-v1',
    normText(x.kind),
    normText(x.id),
    normText(x.module),
    normText(x.branch),
    normText(x.title),
    normText(x.risk),
    normText(x.type),
    x.corePath ? 1 : 0,
    listOf(x.tpIds).map(normText),
    listOf(x.tags).map(normText),
    listOf(x.pre).map(normItem),
    listOf(x.steps).map(normItem),
    listOf(x.expects).map(normItem),
    listOf(x.assertions).map((a) => [normText(a && a.dim), normText(a && a.text)]),
    listOf(x.covers).map(normText),
    listOf(x.notes).map(normItem),
    listOf(x.checklist).map((it) => [normText(it && it.text), it && it.done ? 1 : 0]),
    listOf(x.chainMeta).map(normText)
  ];
  return hashHex(JSON.stringify(payload));
}

function caseIdentity(c) {
  const x = c || {};
  const tp = listOf(x.tpIds).map(normText).filter(Boolean).join('+') || normText(x.tpId);
  if (tp) return 'tp:' + tp;
  const title = normText(x.title);
  return title ? 'title:' + title : 'idx:' + (Number(x.index) || 0);
}

function stampCaseStatus(cases, relPath) {
  const seen = {};
  const list = listOf(cases);
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const base = normRelPath(relPath) + '\x1f' + caseIdentity(c);
    const n = Object.prototype.hasOwnProperty.call(seen, base) ? seen[base] + 1 : 0;
    seen[base] = n;
    c.statusKey = n ? base + '\x1f' + n : base;
    c.fingerprint = caseFingerprint(c);
  }
  return list;
}

function blankState() {
  return { passed: false, manual: false, checked: [] };
}

function cleanChecked(value) {
  const seen = {};
  const out = [];
  for (const raw of listOf(value)) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 100000) continue;
    if (seen[raw]) continue;
    seen[raw] = 1;
    out.push(raw);
  }
  out.sort((a, b) => a - b);
  return out;
}

/** 把存储记录清洗成当前可用状态；指纹不符或结构不对一律当作未标记。 */
function resolveCaseState(entry, fingerprint, expectCount) {
  if (!entry || typeof entry !== 'object' || !fingerprint || entry.fingerprint !== fingerprint) return blankState();
  if (!(Number(expectCount) > 0)) return blankState();
  const checked = cleanChecked(entry.checked).filter((i) => i < Number(expectCount));
  const manual = entry.passed === true && entry.manual === true;
  // 自动通过的唯一依据是「预期全勾满」；手动通过的整条标签才可以独立于勾选数。
  const passed = entry.passed === true && (manual || checked.length === Number(expectCount));
  return { passed, manual, checked };
}

/** 整条「通过」标签：灰 -> 绿（手动确认并全勾）；绿 -> 清空回灰。空壳用例永远拒绝。 */
function toggleWholeState(state, expectCount) {
  const total = Number(expectCount) || 0;
  if (total <= 0) return blankState();
  const cur = state || blankState();
  if (cur.passed) return blankState();
  const all = [];
  for (let i = 0; i < total; i++) all.push(i);
  return { passed: true, manual: true, checked: all };
}

/** 单条预期：勾满自动通过；取消时自动通过回灰，手动确认的整条通过保持绿色。 */
function toggleExpectState(state, index, expectCount) {
  const total = Number(expectCount) || 0;
  const cur = state || blankState();
  const i = Number(index);
  if (total <= 0 || !Number.isInteger(i) || i < 0 || i >= total) return { passed: !!cur.passed, manual: !!cur.manual, checked: cleanChecked(cur.checked).filter((x) => x < total) };
  const set = new Set(cleanChecked(cur.checked).filter((x) => x < total));
  if (set.has(i)) set.delete(i);
  else set.add(i);
  const checked = Array.from(set).sort((a, b) => a - b);
  if (cur.passed && cur.manual) return { passed: true, manual: true, checked };
  return { passed: checked.length === total, manual: false, checked };
}

/** IPC 写入前的白名单清洗；返回 null 表示参数不合法。 */
function cleanCaseState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checked = cleanChecked(raw.checked);
  const passed = raw.passed === true;
  return { passed, manual: passed && raw.manual === true, checked };
}

module.exports = {
  CASE_RESULT_KEY,
  normText,
  normRelPath,
  caseIdentity,
  caseFingerprint,
  stampCaseStatus,
  blankState,
  resolveCaseState,
  toggleWholeState,
  toggleExpectState,
  cleanCaseState
};
