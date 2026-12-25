import React, { useEffect, useRef, useState } from 'react';
import { Input } from 'antd';

/* ========================================================================== *
 * 纯逻辑区（不碰 React / antd，scripts/test-bugs-ledger.cjs 会把这一段单独转译出来测）
 *
 * 复现步骤步骤表的全部「规则」都在这里：
 *   · 值形状 Array<{ step, expect }>；空值 / 非数组 → 默认 2 行空行；
 *   · 回车：不是最后一行 → 只跳下一行；最后一行 → 追加一行并跳过去；
 *   · 删行：删到只剩 0 行时留 1 行空行（不然表格没了、连输入框都找不到）；
 *   · 粘贴多行文本 → 按行拆成多步（第一行替换当前格，其余插在当前行后面）；
 *   · 保存：trim 后丢掉「步骤和预期都为空」的行（空行不落库）。
 * ========================================================================== */

export type StepRow = { step: string; expect: string };

/** 空值时默认给几行空行 */
export const STEPS_MIN_ROWS = 2;

/** 把任意存值读成行数组（编辑用，不 trim、不补行） */
function readStepRows(value: any, trim: boolean): StepRow[] {
  let raw = value;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    try {
      raw = JSON.parse(s);
    } catch (e) {
      // 不是 JSON：当多行文本认（一行一步）
      raw = s.split(/\r?\n/).map((line) => ({ step: line, expect: '' }));
    }
  }
  if (!Array.isArray(raw)) return [];
  const out: StepRow[] = [];
  for (const it of raw) {
    let step = '';
    let expect = '';
    if (it && typeof it === 'object') {
      step = it.step === undefined || it.step === null ? '' : String(it.step);
      expect = it.expect === undefined || it.expect === null ? '' : String(it.expect);
    } else if (typeof it === 'string') {
      step = it;
    }
    if (trim) {
      step = step.trim();
      expect = expect.trim();
    }
    out.push({ step, expect });
  }
  return out;
}

/**
 * 编辑器拿到的行：空值（undefined / '' / []）→ 2 行空行；有内容就照实显示。
 * 不做 trim —— 用户打字时输入结尾的空格不能被吃掉。
 */
export function stepsToRows(value: any): StepRow[] {
  const rows = readStepRows(value, false);
  while (rows.length < STEPS_MIN_ROWS) rows.push({ step: '', expect: '' });
  return rows;
}

/**
 * 保存前的归一化：每格 trim，丢掉「步骤和预期都为空」的行。
 * 返回全新的普通对象数组（值形状就是落库形状 Array<{step, expect}>），全空时返回 []。
 */
export function normalizeSteps(value: any): StepRow[] {
  return readStepRows(value, true).filter((r) => r.step !== '' || r.expect !== '');
}

/** 末尾追加一行空行 */
export function addStepRow(rows: StepRow[]): StepRow[] {
  const base = Array.isArray(rows) ? rows : [];
  return base.concat([{ step: '', expect: '' }]);
}

/** 删掉第 index 行；删空了就留一行空行（表格不能没有输入框） */
export function removeStepRow(rows: StepRow[], index: number): StepRow[] {
  const base = Array.isArray(rows) ? rows : [];
  if (index < 0 || index >= base.length) return base.slice();
  const next = base.filter((_, i) => i !== index);
  return next.length ? next : [{ step: '', expect: '' }];
}

/** 改某一格；field 只认 step / expect */
export function updateStepCell(rows: StepRow[], index: number, field: 'step' | 'expect', value: string): StepRow[] {
  const base = Array.isArray(rows) ? rows : [];
  if (index < 0 || index >= base.length) return base.slice();
  return base.map((r, i) => (i === index ? Object.assign({}, r, { [field]: String(value === undefined || value === null ? '' : value) }) : r));
}

/**
 * 在「步骤」格里按回车后的结果（纯函数，不碰 DOM）。
 *   · 当前行不是最后一行 → 行不变，焦点去下一行（focusIndex = index + 1）；
 *   · 当前行是最后一行   → 追加一行空行，焦点去新行（focusIndex = 原来的行数）。
 * 返回的 rows 与入参是同一个引用时 = 没有新增行。
 */
export function enterStepRow(rows: StepRow[], index: number): { rows: StepRow[]; focusIndex: number } {
  const base = Array.isArray(rows) ? rows : [];
  if (index < 0 || index >= base.length) return { rows: base, focusIndex: -1 };
  if (index < base.length - 1) return { rows: base, focusIndex: index + 1 };
  return { rows: base.concat([{ step: '', expect: '' }]), focusIndex: base.length };
}

/** 粘贴进来的文本按行拆：统一换行、每行 trim、丢掉空行 */
export function splitPastedSteps(text: string): string[] {
  return String(text === undefined || text === null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * 粘贴多行文本到第 index 行的「步骤」格：
 *   · 只有一行（或全是空行）→ applied:false，交回浏览器默认粘贴（单行正常插入）；
 *   · 多行 → 第一行替换当前步骤格（保留这一行原有的预期），其余行依次插在当前行后面，
 *     每行一步、预期留空；焦点落到最后一条新插入的行。
 */
export function pasteSteps(rows: StepRow[], index: number, text: string): { rows: StepRow[]; focusIndex: number; applied: boolean } {
  const base = Array.isArray(rows) ? rows : [];
  const lines = splitPastedSteps(text);
  if (lines.length <= 1 || index < 0 || index >= base.length) return { rows: base, focusIndex: index, applied: false };
  const next = base.slice();
  next[index] = { step: lines[0], expect: next[index] && next[index].expect ? next[index].expect : '' };
  const inserted: StepRow[] = lines.slice(1).map((line) => ({ step: line, expect: '' }));
  next.splice(index + 1, 0, ...inserted);
  return { rows: next, focusIndex: index + inserted.length, applied: true };
}

/* ========================================================================== *
 * 组件区
 * ========================================================================== */

type Props = {
  value: any;
  onChange: (next: StepRow[]) => void;
};

/**
 * 复现步骤与预期 —— 两列表格编辑器（v1.16.0）。
 *
 * 列宽：步骤 60% / 预期结果 40%（CSS grid 3fr : 2fr，行号列和删行按钮另算）。
 * 受控组件：行数据就是 RecordForm 的 data.steps；每次编辑都把「当前所有行」原样回传，
 * 保存时由 RecordForm 调 normalizeSteps 去空行（见上面的纯逻辑）。
 *
 * 光标：挂载时如果拿到的是空值（新建 / 老缺陷没填过步骤），第一行步骤格自动聚焦 ——
 * 新建缺陷走的是「快速新建」（只有标题 + 严重级），所以这里通常是「编辑一条还没写步骤的缺陷」时触发。
 */
export default function StepsTableEditor({ value, onChange }: Props) {
  const rows = stepsToRows(value);

  // 只认挂载那一刻的初值决定要不要自动聚焦第一行（之后用户自己把行删空不该再抢焦点）
  const autoFocusFirst = useRef<boolean | null>(null);
  if (autoFocusFirst.current === null) {
    autoFocusFirst.current = rows.every((r) => r.step.trim() === '' && r.expect.trim() === '');
  }

  const tickRef = useRef(1);
  const [focusReq, setFocusReq] = useState<{ index: number; tick: number } | null>(() =>
    autoFocusFirst.current ? { index: 0, tick: 1 } : null
  );
  const stepRefs = useRef<any[]>([]);

  const requestFocus = (index: number) => {
    tickRef.current += 1;
    setFocusReq({ index, tick: tickRef.current });
  };

  useEffect(() => {
    if (!focusReq) return;
    const el: any = stepRefs.current[focusReq.index];
    if (!el) return;
    if (typeof el.focus === 'function') el.focus();
    // 跳到已有内容的那一行时，光标落到文字末尾（接着往下写，而不是原地插在开头）
    try {
      const native: HTMLInputElement | null = el.input || el;
      if (native && typeof native.setSelectionRange === 'function' && native.value) {
        const end = native.value.length;
        native.setSelectionRange(end, end);
      }
    } catch (e) {
      /* 光标位置只是顺手优化，设不了不影响聚焦 */
    }
  }, [focusReq, rows.length]);

  const handleEnter = (index: number, event: any) => {
    // 中文输入法组字时按回车是在上屏，不是「下一步」
    if (event && event.nativeEvent && event.nativeEvent.isComposing) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    const res = enterStepRow(rows, index);
    if (res.rows !== rows) onChange(res.rows);
    if (res.focusIndex >= 0) requestFocus(res.focusIndex);
  };

  const handlePaste = (index: number, event: any) => {
    const text = event && event.clipboardData ? event.clipboardData.getData('text/plain') : '';
    if (!/[\r\n]/.test(String(text || ''))) return; // 单行粘贴走默认行为
    const res = pasteSteps(rows, index, String(text || ''));
    if (!res.applied) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    onChange(res.rows);
    requestFocus(res.focusIndex);
  };

  const handleAdd = () => {
    const next = addStepRow(rows);
    onChange(next);
    requestFocus(next.length - 1);
  };

  return (
    <div className="bug-steps" role="group" aria-label="复现步骤与预期">
      <div className="bug-steps-head">
        <div className="bug-steps-col-no">#</div>
        <div className="bug-steps-col-step">步骤</div>
        <div className="bug-steps-col-exp">预期结果</div>
        <div className="bug-steps-col-del" aria-hidden="true" />
      </div>
      {rows.map((row, i) => (
        <div className="bug-steps-row" key={i}>
          <div className="bug-steps-col-no" aria-label={'第 ' + (i + 1) + ' 步'}>
            {i + 1}
          </div>
          <div className="bug-steps-col-step">
            <Input
              ref={(el: any) => {
                stepRefs.current[i] = el;
              }}
              variant="borderless"
              className="bug-steps-input"
              value={row.step}
              placeholder="输入步骤…"
              aria-label={'第 ' + (i + 1) + ' 步'}
              onChange={(e) => onChange(updateStepCell(rows, i, 'step', e.target.value))}
              onPressEnter={(e) => handleEnter(i, e)}
              onPaste={(e) => handlePaste(i, e)}
            />
          </div>
          <div className="bug-steps-col-exp">
            <Input
              variant="borderless"
              className="bug-steps-input"
              value={row.expect}
              placeholder="可空"
              aria-label={'第 ' + (i + 1) + ' 步的预期结果'}
              onChange={(e) => onChange(updateStepCell(rows, i, 'expect', e.target.value))}
              onPressEnter={(e) => handleEnter(i, e)}
            />
          </div>
          <div className="bug-steps-col-del">
            <button
              type="button"
              className="bug-steps-del"
              title={'删除第 ' + (i + 1) + ' 步'}
              aria-label={'删除第 ' + (i + 1) + ' 步'}
              onClick={() => onChange(removeStepRow(rows, i))}
            >
              ×
            </button>
          </div>
        </div>
      ))}
      <div className="bug-steps-foot">
        <button type="button" className="bug-steps-add" onClick={handleAdd}>
          <span className="bug-steps-add-plus">＋</span> 加一步
        </button>
      </div>
    </div>
  );
}
