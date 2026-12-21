/**
 * JMX 审查「应用所选」的界面纯逻辑（不碰 React、不发请求、不写文件）。
 *
 * 为什么要有这一层：主进程解析（shared/aiPrompts.js 的 parseJmxReviewReply）只做静态清洗
 * （白名单、整数范围、脱敏占位符）；真正能不能应用还要对着**当前文件的 jmx:detail.editable**
 * 再核一遍：
 *   · index 指向的线程组 / 响应断言还在不在、名字对不对得上（防止指错对象）；
 *   · from 是否等于文件里现在的值（对不上说明模型看错了或文件已变 → 这条不能应用）；
 *   · 新值是否合法（与手动局部编辑同一套规则，来自 shared/jmxEditRules.js）。
 * 不通过的一律只是只读建议；通过的才给出 before → after 文案，等用户勾选并确认后，
 * 由挂载页交给既有写入口 jmx:writeback（备份 + 乐观锁 + 原子写）。
 */
import {
  THREAD_VALUE_RULE,
  MAX_ASSERTION_LEN,
  isEditableField,
  containsMaskPlaceholder
} from '../../../shared/jmxEditRules';

export type JmxAiChange = {
  kind: 'thread' | 'assertion';
  index: number;
  field: string;
  from: string;
  to: string;
};

export type JmxApplyCheck =
  | { usable: true; change: JmxAiChange; label: string }
  | { usable: false; reason: string };

/** 一条带 edit 的建议的校验结果（issueIndex 指向 issues 数组下标） */
export type JmxApplyRow = {
  issueIndex: number;
  usable: boolean;
  reason: string;
  change: JmxAiChange | null;
  label: string;
};

export const JMX_FIELD_LABEL: Record<string, string> = {
  numThreads: '线程数',
  rampUp: 'Ramp-Up（秒）',
  loops: '循环次数',
  value: '值'
};

function fieldLabel(field: string): string {
  return JMX_FIELD_LABEL[field] || field;
}

function targetOf(editable: any, kind: string, index: number): any {
  const list = kind === 'thread' ? editable && editable.groups : editable && editable.assertions;
  if (!Array.isArray(list)) return null;
  return list.find((x: any) => x && Number(x.index) === index) || null;
}

/** before → after 一句人话：「线程组「用户模块」线程数 10 → 20」/「断言「…」值 "200" → "201"」 */
export function describeJmxChange(change: JmxAiChange, editable: any): string {
  const target = targetOf(editable, change.kind, change.index);
  const name = target && target.name ? String(target.name) : '#' + (change.index + 1);
  const label = fieldLabel(change.field);
  if (change.kind === 'thread') {
    return '线程组「' + name + '」' + label + ' ' + change.from + ' → ' + change.to;
  }
  return '断言「' + name + '」' + label + ' ' + JSON.stringify(change.from) + ' → ' + JSON.stringify(change.to);
}

/**
 * 校验一条模型给的 edit 是否能应用到当前 editable 上。
 * 任何一条不满足 → usable:false + 人话原因（面板只展示不应用）。
 */
export function checkJmxEdit(raw: any, editable: any): JmxApplyCheck {
  if (!editable || typeof editable !== 'object') {
    return { usable: false, reason: '还没拿到当前文件的可编辑信息，不能应用（先重新打开详情）' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { usable: false, reason: '没有可用的修改提案' };
  }
  const kind = String(raw.kind == null ? '' : raw.kind).trim();
  const field = String(raw.field == null ? '' : raw.field).trim();
  const owner = kind === 'thread' ? '线程组' : kind === 'assertion' ? '响应断言' : '';
  if (!owner) return { usable: false, reason: '不支持的修改类型' };
  if (!isEditableField(kind, field)) return { usable: false, reason: '不在可编辑白名单内（只支持线程组 numThreads / rampUp / loops、响应断言 value）' };

  const idx = Number(raw.index);
  if (!Number.isInteger(idx) || idx < 0) return { usable: false, reason: '目标序号不是非负整数' };
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    return { usable: false, reason: '缺少目标名字，没法核对改的是哪一项' };
  }
  const target = targetOf(editable, kind, idx);
  if (!target) return { usable: false, reason: owner + ' #' + (idx + 1) + ' 在文件里找不到（可能文件已经改过）' };
  const targetName = String(target.name == null ? '' : target.name);
  if (String(raw.name).trim() !== targetName) {
    return {
      usable: false,
      reason: owner + ' #' + (idx + 1) + ' 的名字对不上（文件里是「' + targetName + '」，模型说的是「' + String(raw.name) + '」）'
    };
  }
  if (kind === 'thread' && raw.type !== undefined && raw.type !== null && String(raw.type) !== '') {
    const hitType = String(target.type || 'thread');
    if (String(raw.type) !== hitType) {
      return {
        usable: false,
        reason: '线程组 #' + (idx + 1) + ' 的类型对不上（文件里是「' + hitType + '」，模型说的是「' + String(raw.type) + '」）'
      };
    }
  }

  const curRaw = target[field];
  if (curRaw === undefined || curRaw === null || String(curRaw) === '') {
    return { usable: false, reason: owner + '「' + targetName + '」的' + fieldLabel(field) + '在文件里没有这一项' };
  }

  let from = '';
  let to = '';
  if (kind === 'thread') {
    const curN = Number(curRaw);
    if (!Number.isSafeInteger(curN)) return { usable: false, reason: '文件里这个' + fieldLabel(field) + '不是整数，不能应用' };
    const fromRaw = raw.from;
    const fromN = typeof fromRaw === 'number' ? fromRaw : typeof fromRaw === 'string' && fromRaw.trim() !== '' ? Number(fromRaw) : NaN;
    if (!Number.isSafeInteger(fromN)) return { usable: false, reason: '模型给的旧值不是整数' };
    if (fromN !== curN) {
      return { usable: false, reason: '旧值对不上（文件里现在是 ' + curN + '，模型说是 ' + String(raw.from) + '）' };
    }
    const toRaw = raw.to;
    const toStr = typeof toRaw === 'number' ? String(toRaw) : typeof toRaw === 'string' ? toRaw.trim() : '';
    if (!/^-?\d+$/.test(toStr)) return { usable: false, reason: '新值必须是整数' };
    const toN = Number(toStr);
    const rule = (THREAD_VALUE_RULE as any)[field];
    if (!rule || !Number.isSafeInteger(toN) || !rule.test(toN)) {
      return { usable: false, reason: '新值超出允许范围' + (rule && rule.desc ? '（' + rule.desc + '）' : '') };
    }
    if (toN === curN) return { usable: false, reason: '新值和文件里的现值一样，不需要改' };
    from = String(curN);
    to = String(toN);
  } else {
    const curS = String(curRaw);
    const fromS = typeof raw.from === 'string' ? raw.from : typeof raw.from === 'number' && Number.isFinite(raw.from) ? String(raw.from) : '';
    const toS = typeof raw.to === 'string' ? raw.to : typeof raw.to === 'number' && Number.isFinite(raw.to) ? String(raw.to) : '';
    if (fromS !== curS) {
      return { usable: false, reason: '旧值对不上（文件里现在是 ' + JSON.stringify(curS) + '，模型说是 ' + JSON.stringify(raw.from) + '）' };
    }
    if (!toS) return { usable: false, reason: '新值不能为空' };
    if (toS.length > MAX_ASSERTION_LEN) return { usable: false, reason: '新值超过 ' + MAX_ASSERTION_LEN + ' 字上限' };
    if (toS.indexOf('<') >= 0 || toS.indexOf('>') >= 0) return { usable: false, reason: '新值不能包含 < 或 >' };
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(toS)) return { usable: false, reason: '新值含控制字符' };
    if (containsMaskPlaceholder(toS)) return { usable: false, reason: '新值是脱敏占位符（*** / host-N 之类），不能写回文件' };
    if (toS === curS) return { usable: false, reason: '新值和文件里的现值一样，不需要改' };
    from = curS;
    to = toS;
  }

  const change: JmxAiChange = { kind: kind as 'thread' | 'assertion', index: idx, field, from, to };
  return { usable: true, change, label: describeJmxChange(change, editable) };
}

/**
 * 把 issues 里带 edit 的条目逐条对着 editable 校验，返回带 issueIndex 的行。
 * 没带 edit 的 issue 不产生行（就是只读建议）；同一目标同一字段只允许第一条可用。
 */
export function buildApplyRows(issues: any, editable: any): JmxApplyRow[] {
  if (!Array.isArray(issues)) return [];
  const rows: JmxApplyRow[] = [];
  const seen = new Set<string>();
  issues.forEach((it: any, i: number) => {
    if (!it || typeof it !== 'object' || !it.edit) return;
    const chk = checkJmxEdit(it.edit, editable);
    if (!chk.usable) {
      const bad = chk as { usable: false; reason: string };
      rows.push({ issueIndex: i, usable: false, reason: bad.reason, change: null, label: '' });
      return;
    }
    const key = chk.change.kind + ':' + chk.change.index + ':' + chk.change.field;
    if (seen.has(key)) {
      rows.push({ issueIndex: i, usable: false, reason: '和前面某条建议改的是同一项目同一字段，只保留第一条', change: null, label: '' });
      return;
    }
    seen.add(key);
    rows.push({ issueIndex: i, usable: true, reason: '', change: chk.change, label: chk.label });
  });
  return rows;
}
