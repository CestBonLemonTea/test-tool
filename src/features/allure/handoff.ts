/**
 * 「测试执行」→「报告分析」的一次性目录交接。
 *
 * 机制说明见 features/handoff/createSlot.ts（评审报告 §4.6 S1：一次性交接原来有
 * 2 套机制 × 4 份实现，现在统一走 createSlot，本文件只剩「钩子怎么写」这层业务）。
 *
 * 方向说明：
 *   测试执行 --(点「关联报告」图标)--> 报告分析：把 reportDir 带过去自动解析
 *   报告分析 --(归档成功)--> 测试执行：不需要交接槽，直接切 route 就行，
 *   但用户可能马上又想回报告页，所以两边的导航都用同一种 route 切换。
 *
 * 为什么这里**不加 TTL**（和 jmx 的 30s 不一样）：
 *   槽里只有「要打开的目录」一个值，报告分析页拿到它也只是把目录填进输入框并解析一次，
 *   不会覆盖用户在其它表单里的输入 —— 晚到一会儿最多是多解析一个目录，
 *   却不会悄悄改掉用户手上的东西。用户想让目录「别自动填了」，那是关掉页面的问题，
 *   不是过期时间能解决的，所以不引入额外规则。
 *
 * 注意：只在渲染进程内存里，不过 IPC、不落盘，页面关闭即丢。
 */

import { useEffect } from 'react';
import { createSlot } from '../handoff/createSlot';

export type AllureHandoff = {
  /** 要打开并自动解析的报告目录 */
  dir: string;
  /** 来源提示：从哪条执行记录跳过来的（只有文案用途） */
  from?: string;
  /**
   * 报告类型（v0.80.1）。不传 = 'allure'，保住老调用方（测试执行的「关联报告」）。
   * 'jmeter' 是压测脚本页跑完点「查看测试报告」带过来的跑批目录 ——
   * 里面是 result.jtl / statistics.json，报告分析页要走压测那条解析路。
   */
  kind?: 'allure' | 'jmeter';
};

/** 待交接的目录槽位（无 TTL；排空即清） */
const slot = createSlot<AllureHandoff>();

/** 跳转前写入（value 为空 / 没有 dir 一律当成「取消交接」） */
export function setAllureHandoff(value: AllureHandoff | null): void {
  if (value && value.dir) slot.set(value);
  else slot.clear();
}

/**
 * 压测报告交接：压测脚本页跑完 →「查看测试报告」→ 报告分析页。
 *
 * 和 allure 共用同一个槽位是**故意的**：两者都是「把某个目录带去报告分析页」，
 * 两套槽 = 两套排空时机 = 迟早出现「上个页面留的目录串到这次」。
 * 差别只在 kind，消费端按它选解析路径。
 */
export function setJmxReportHandoff(value: { dir: string; from?: string } | null): void {
  if (value && value.dir) slot.set({ dir: value.dir, from: value.from, kind: 'jmeter' });
  else slot.clear();
}

/** 目标页挂载时取出并清空 —— 只能消费一次，避免来回切页面时反复覆盖用户选的目录 */
export function takeAllureHandoff(): AllureHandoff | null {
  return slot.take();
}

/** 主动清空（跳转被取消 / 用户手动换了目录时用；四个实现统一都有 clear） */
export function clearAllureHandoff(): void {
  slot.clear();
}

/**
 * 目标页的「挂载即消费」钩子：报告分析页写一行就够了。
 *
 *   useAllureHandoff((dir) => { setDir(dir); doParse(dir); });
 *
 * 依赖故意留空 —— 交接只发生在跳转那一刻，之后用户在页面里换目录
 * 不该被这个钩子覆盖回去。
 */
export function useAllureHandoff(
  onDir: (dir: string, from?: string, kind?: 'allure' | 'jmeter') => void
): void {
  useEffect(() => {
    const h = takeAllureHandoff();
    if (h && h.dir) onDir(h.dir, h.from, h.kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
