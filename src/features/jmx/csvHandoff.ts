/**
 * 「测试数据」→「脚本生成」的 CSV 参数交接（v0.76.3）。
 *
 * 为什么要有这个（而不是让用户自己再填一遍）：
 *   在「测试数据」生成 10 万账号 → 去「脚本生成」用起来，中间要手抄三样东西：
 *   CSV 文件路径、变量名（还得回页面看表头）、勾「跳过首行」。
 *   抄错任何一个的表现都是「脚本生成了、一跑就报 FileNotFoundException」或
 *   「每行数据都是空的」。这三样生成端本来就知道，没有理由让用户手抄。
 *
 * 机制复用 features/handoff/createSlot.ts（和其他几处交接同一套语义：一次性、带 TTL）。
 * TTL 和 jmx 交接同为 30 秒，理由也一样：带过去的会**覆盖**目标页里的 CSV 配置，
 * 迟到几分钟的交接会把用户刚填好的东西悄悄改掉。
 */

import { createSlot } from '../handoff/createSlot';

export type CsvHandoff = {
  /** CSV 的绝对路径（生成时落在工作区目录） */
  file: string;
  /** 表头 = JMeter 变量名候选 */
  headers: string[];
  count: number;
  mode: 'single' | 'multi';
};

const TTL_MS = 30 * 1000;

const slot = createSlot<CsvHandoff>({ ttlMs: TTL_MS });

export function clearCsvHandoff(): void {
  slot.clear();
}

export function setCsvHandoff(value: CsvHandoff): void {
  slot.set(value || null);
}

export function takeCsvHandoff(now: number = Date.now()): CsvHandoff | null {
  return slot.take(now);
}

/**
 * 从 data:genFile 的返回值拼交接数据。
 *
 * 只接受 `.csv`：JMeter 的 CSV Data Set 读的就是 CSV，把 json 路径接过去
 * 会让用户以为能直接用（跑起来每行是一条 JSON，变量全是空的）。
 *
 * @returns 交接数据；不是 CSV 或没有表头时返回 null（调用方据此不跳转）
 */
export function buildCsvHandoff(res: any): CsvHandoff | null {
  if (!res || res.ok === false) return null;
  const file = String(res.file || '').trim();
  if (!file) return null;
  if (!/\.csv$/i.test(file)) return null;
  const headers = Array.isArray(res.headers)
    ? res.headers.map((h: any) => String(h == null ? '' : h).trim()).filter(Boolean)
    : [];
  if (!headers.length) return null;
  return {
    file,
    headers,
    count: Number(res.count) || 0,
    mode: res.mode === 'multi' ? 'multi' : 'single'
  };
}

/**
 * 变量名写回表单的形态（逗号分隔）。
 *
 * 顺带剥掉 BOM：`faker.toCsv` 为了 Excel 显示加了口 \uFEFF，如果表头是
 * 从文件里读出来的，第一个名字会变成 `\uFEFFmobile`，JMeter 里就是
 * `${\uFEFFmobile}` —— 复制过来看着一样，取不到值。现在表头走 IPC 直接给，
 * 本来没这个字符，但交接数据可能来自别处，剥一层不吃亏。
 */
export function csvVariableNames(headers: string[]): string {
  return (Array.isArray(headers) ? headers : [])
    .map((h) => String(h == null ? '' : h).replace(/^\uFEFF/, '').trim())
    .filter(Boolean)
    .join(',');
}

/** 是不是「英文字母/数字/下划线」这种省心的变量名 */
export function isPlainVarName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name == null ? '' : name).trim());
}

/**
 * 表头不省心时给一句人话（返回空串 = 不用提示）。
 *
 * 为什么要提示而不是自动改名：CSV 里已经写死了中文表头，我们这边改名
 * 会让「文件里的列名」和「脚本里的变量名」对不上，那才是真的取不到值。
 * 想用英文名只能在生成端选「多字段组合」并给字段起英文名。
 */
export function headerHint(headers: string[], mode: 'single' | 'multi'): string {
  const list = (Array.isArray(headers) ? headers : []).map((h) => String(h || '').trim()).filter(Boolean);
  if (!list.length) return '';
  if (list.some((h) => h.indexOf('${') >= 0)) {
    return '表头里带了 ${...}，JMeter 会把它当变量引用再解析一次，变量名取不到值。建议回「测试数据」重新生成。';
  }
  if (mode === 'single') {
    return '单类型生成的表头是中文（' + list[0] + '），JMeter 里的变量名就是 ${' + list[0] + '}。想用英文名就用「多字段组合」生成，字段名填 mobile 之类。';
  }
  if (list.some((h) => !isPlainVarName(h))) {
    return '表头里有非英文字段名（' + list.filter((h) => !isPlainVarName(h)).join('、') + '），变量名会照用这些字，能用但不方便。';
  }
  return '';
}
