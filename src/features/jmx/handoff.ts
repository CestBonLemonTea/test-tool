/**
 * 「压测脚本」→「脚本生成」的一次性参数交接。
 *
 * 机制说明见 features/handoff/createSlot.ts（评审报告 §4.6 S1：一次性交接原来有
 * 2 套机制 × 4 份实现，现在统一走 createSlot，本文件只剩「参数怎么拼」这层业务）。
 *
 * 对外导出保持兼容：clearHandoffs / setJmxHandoff / takeJmxHandoff /
 * plainDomain / plainPort / plainProtocol / buildHandoff 名字和签名都没变
 * （JmxPage、ScriptGenPage 都在 import）。
 */

import { createSlot } from '../handoff/createSlot';

/**
 * 从源 jmx 带过去、用于预填脚本生成表单的参数。
 *
 * 为什么必须有 port：生成器（shared/jmxgen.js:349-350）里 domain 和 port 是
 * **两个独立来源**：`opts.domain || first.domain` 和 `opts.port || first.port`。
 * 只带 domain 时，port 会退回「第一个选中接口的 URL 端口」——
 * 源脚本跑在 8443，重新生成的脚本却打到 8080，看起来生成了、实际打错服务。
 */
export type JmxHandoff = {
  /** 源脚本文件名（只用于提示文案） */
  file: string;
  /** 源脚本的测试计划名（「线程组-xxx」里的 xxx，重生成后保持一致） */
  planName?: string;
  threads?: number;
  rampUp?: number;
  loops?: number;
  /**
   * 持续时长（秒）。0/缺省 = 源脚本没用调度器。
   *
   * 2026-12-08 补：这一项原来没带，用户点「基于这个重新生成」后表单里
   * 持续时长变回 0（=按循环）、循环次数却带过来了 —— 源脚本明明是「30 秒」，
   * 重新生成的脚本会跑成「循环到天荒地老」。漏一个参数，语义就全变了。
   */
  duration?: number;
  /** 源脚本的「出错时」策略（continue / startnextloop / stopthread） */
  onError?: string;
  domain?: string;
  /** 源脚本里的端口（字符串：8080 / 8443，空 = 没配） */
  port?: string;
  /** 源脚本里的协议（http / https）；生成器取的是接口 URL 的协议，这里只用来对比提示 */
  protocol?: string;
  /** 源脚本的 DurationAssertion → 表单「RT 上限（毫秒）」；多条取最严的那条 */
  rtLimit?: number;
  /**
   * 源脚本的响应断言 → 「附加元件」里能表达的那几种（statusAssert / bodyAssert）。
   *
   * 只带生成器真能表达的：状态码「等于」、响应体「包含」。
   * 正则匹配 / 响应头断言这些生成器拼不出来，走 notes 说清楚，不许静默丢弃。
   */
  elements?: NativeDraft[];
  /** 源脚本的 CSV 数据源（只带第一条：表单只有一个 CSV 槽位） */
  csv?: CsvDraft;
  /**
   * 带不过去 / 带不全的东西，一句一条，界面必须展示出来。
   *
   * 为什么单独一栏而不是混在 toast 里：这些是「你得手工补一下」的待办，
   * 不是「已完成」的通知 —— 通知会消失，待办不该消失。
   */
  notes?: string[];
};

/** 一个待添加的附加元件（不含 id，由目标页分配） */
export type NativeDraft = { kind: string; values: Record<string, any> };

/** CSV 参数化的预填值（字段名与目标页 state 对齐，避免两套叫法） */
export type CsvDraft = {
  file: string;
  vars: string;
  ignoreFirst: boolean;
  recycle: boolean;
  stopThread: boolean;
};


/** 源 jmx 里「域名 / 端口 / 协议」的同一个来源（HTTP 请求默认值，或某个采样器） */
export type JmxSource = { domain?: string; port?: string; protocol?: string };

/**
 * 交接有效期：30 秒（三个 handoff 里只有 jmx 有 TTL，这个差异是刻意的）。
 *
 * 为什么是 jmx 独有：带过去的是一整组表单预填值（线程数 / ramp / 循环 / 域名 / 端口），
 * 目标页会直接盖掉用户手里的输入；allure 带的是「目录」、flows 带的是「流程 id」，
 * 都是目标页要主动打开的东西，晚到一会儿也不会毁掉用户正在编辑的内容。
 *
 * 为什么要有 TTL：用户点了「基于这个重新生成」又立刻切走、几分钟后才回脚本生成页，
 * 这份几分钟前的参数会把刚填好的表单悄悄改掉（看起来像「自己乱填」）。
 * 过期就当没发生过，用户看到的还是自己的表单。
 */
const TTL_MS = 30 * 1000;

const slot = createSlot<JmxHandoff>({ ttlMs: TTL_MS });

/** 主动清空槽位（过期的、或跳转被取消时用） */
export function clearHandoffs(): void {
  slot.clear();
}

/** 跳转前写入 */
export function setJmxHandoff(value: JmxHandoff): void {
  slot.set(value || null);
}

/**
 * 目标页挂载时取出并清空 —— 只能消费一次，避免来回切页面时反复覆盖用户输入。
 * 超过 30 秒的交接直接丢弃（并清槽位），返回 null 让调用方当作「没有交接」处理。
 */
export function takeJmxHandoff(now: number = Date.now()): JmxHandoff | null {
  return slot.take(now);
}

/**
 * 把 ${__P(host,127.0.0.1)} 这种「JMeter 属性占位」还原成默认值。
 * 生成器写域名用的是 ${__P(host,a.com)}，直接塞进表单会让用户以为域名是这个表达式。
 */
export function plainDomain(raw: any): string {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const m = /^\$\{__P\(\s*[^,]+,\s*([^)]*)\)\}$/.exec(s);
  const value = String(m ? m[1] : s).trim();
  // 还是 ${变量} / ${__P(...)} 说明域名靠运行时变量拼，带过去只会生成一份跑不通的新脚本
  if (value.indexOf('${') >= 0) return '';
  return value;
}

/**
 * 端口：和域名同一套还原规则，但只接受**纯数字**。
 * `${port}` 这种运行时变量还原不出具体值 —— 带一个假的过去比不带更糟。
 */
export function plainPort(raw: any): string {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const m = /^\$\{__P\(\s*[^,]+,\s*([^)]*)\)\}$/.exec(s);
  const value = String(m ? m[1] : s).trim();
  return /^\d{1,5}$/.test(value) ? value : '';
}

/** 协议只认 http / https（jmx 里就是这两个字面量） */
export function plainProtocol(raw: any): string {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return s === 'http' || s === 'https' ? s : '';
}

/**
 * 线程数 / rampUp / 循环 / 域名 / 端口 / 协议。
 *
 * 域名、端口、协议**必须来自同一条来源**（extra 传进来的那一条，通常是 HTTP 请求默认值；
 * 默认值没配时 JmxPage 会传第一个采样器）。分开去不同地方找就会拼出
 * 「host 取默认值、port 取采样器」这种混搭 —— 端口打到别的服务上，且很难发现。
 */
export function buildHandoff(file: string, detail: any, extra?: JmxSource): JmxHandoff {
  const groups = detail && Array.isArray(detail.threadGroups) ? detail.threadGroups : [];
  /* 挑哪一组当「压测参数」的来源：
   * setUp / tearDown 线程组的线程数是 1、Ramp-Up 是 0（它们只跑一次），
   * 拿它们当来源会让表单显示「1 线程」、循环/时长全丢 —— 而且脚本里
   * setUp 往往排在第一位，`find(enabled)` 必然先撞上它。
   * 所以先只在 thread 分组里挑，再退到任意启用组，最后才用第一组。 */
  const isLoad = (g: any) => !g || !g.type || String(g.type) === 'thread';
  const tg =
    groups.find((g: any) => g && g.enabled && isLoad(g)) ||
    groups.find((g: any) => g && g.enabled) ||
    groups.find((g: any) => isLoad(g)) ||
    groups[0] ||
    {};
  const out: JmxHandoff = { file: String(file || '') };
  const notes: string[] = [];

  const planName = String((detail && detail.testPlanName) || '').trim();
  if (planName) out.planName = planName;

  const threads = Number(tg.numThreads);
  if (Number.isFinite(threads) && threads > 0) out.threads = threads;

  const rampUp = Number(tg.rampUp);
  if (Number.isFinite(rampUp) && rampUp >= 0) out.rampUp = rampUp;

  // loops = -1 是「按持续时长跑」，不能填进「循环次数」（表单最小值是 1）
  const loops = Number(tg.loops);
  if (Number.isFinite(loops) && loops > 0) out.loops = loops;

  const duration = Number(tg.duration);
  if (Number.isFinite(duration) && duration > 0) {
    out.duration = duration;
    // 生成器里「循环次数」和「持续时长」是互斥的（useDuration 时 loops 写死成 -1）。
    // 源脚本两样都限了（JMeter 的真实语义是「先到者停」），这里只能保留一样，必须说出来。
    if (out.loops) {
      notes.push(
        '源脚本同时限了 ' +
          out.loops +
          ' 次循环和 ' +
          duration +
          ' 秒持续时长（JMeter 是「谁先到谁停」）；生成器的循环与持续时长二选一，' +
          '这里按持续时长生成，循环次数不生效'
      );
    }
  }

  const onError = String(tg.onSampleError || '').trim();
  if (onError === 'continue' || onError === 'startnextloop' || onError === 'stopthread') out.onError = onError;
  else if (onError) notes.push('源脚本的「出错时」是 ' + onError + '，生成器只支持 继续 / 开始下次循环 / 停止线程，已忽略');

  // 候选来源：调用方指定的那条 → 各个采样器（老行为：从采样器兜底找域名）
  const candidates: JmxSource[] = [];
  if (extra) candidates.push(extra);
  const samplers = detail && Array.isArray(detail.samplers) ? detail.samplers : [];
  for (const s of samplers) if (s) candidates.push(s);

  for (const c of candidates) {
    const domain = plainDomain(c.domain);
    if (!domain) continue;
    out.domain = domain;
    const port = plainPort(c.port);
    if (port) out.port = port;
    const protocol = plainProtocol(c.protocol);
    if (protocol) out.protocol = protocol;
    break;
  }

  /* ---- 断言 / CSV / 头：源脚本里能映射成生成器选项的部分 ---- */
  const rtLimit = rtLimitOf(detail && detail.durationAssertions);
  if (rtLimit) out.rtLimit = rtLimit;

  const elements = assertionsToElements(detail && detail.responseAssertions, notes);
  if (elements.length) out.elements = elements;

  const csv = csvOf(detail && detail.csvs, notes);
  if (csv) out.csv = csv;

  const headerNote = headerNoteOf(detail && detail.headers);
  if (headerNote) notes.push(headerNote);

  // 去重（同一个问题不重复念三遍）+ 收尾
  if (notes.length) out.notes = [...new Set(notes)];

  return out;
}

/* ============================================================
 * 下面这几个是「源脚本 → 表单」的映射规则，导出是为了能被测试直接钉住。
 * 映射的原则：**只在生成器真能表达时映射，表达不了就写进 notes**。
 * 静默丢掉一个断言，比带不过去更糟 —— 用户会以为新脚本还在校验。
 * ============================================================ */

/** ResponseAssertion.test_type 的位标记（JMeter 常量）：2=包含 1=匹配 8=相等 16=子串 + 4=取反 */
const ASSERT_CONTAINS = 2;
const ASSERT_EQUALS = 8;
const ASSERT_NOT = 4;

/**
 * '8' / '2' / '10' → 基础规则 + 有没有取反位。
 *
 * 为什么不用 Number 直接比：test_type 是**位或**，'10' 就是「相等 + 取反」，
 * 直接和 8 比会把带取反的断言判成「类型不支持」。
 */
export function splitAssertRule(raw: any): { base: number; invert: boolean } {
  const n = Number(String(raw == null ? '' : raw).trim());
  const rule = Number.isFinite(n) && n > 0 ? n : ASSERT_EQUALS;
  return { base: rule & ~ASSERT_NOT, invert: (rule & ASSERT_NOT) !== 0 };
}

/** 响应断言 → 附加元件（只映射 statusAssert / bodyAssert 这两类） */
export function assertionsToElements(list: any[], notes: string[]): NativeDraft[] {
  const out: NativeDraft[] = [];
  const seen = new Set<string>();
  const push = (kind: string, values: Record<string, any>) => {
    const sig = kind + '|' + JSON.stringify(values);
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push({ kind, values });
  };

  for (const a of Array.isArray(list) ? list : []) {
    if (!a || a.enabled === false) continue;
    const patterns = (Array.isArray(a.patterns) ? a.patterns : [])
      .map((s: any) => String(s == null ? '' : s))
      .filter((s: string) => s.length > 0);
    const { base, invert } = splitAssertRule(a.matchRule);
    const field = String(a.field || '');
    const name = String(a.name || field || '响应断言');

    if (field === 'Assertion.response_code') {
      if (base !== ASSERT_EQUALS) {
        notes.push('响应断言「' + name + '」的状态码用的不是「等于」，生成器只能生成等于，请手工调整');
        continue;
      }
      if (!patterns.length) {
        notes.push('响应断言「' + name + '」没写期望值，已跳过');
        continue;
      }
      push('statusAssert', { expected: patterns.join(','), invert });
      continue;
    }

    if (field === 'Assertion.response_data') {
      if (base !== ASSERT_CONTAINS) {
        notes.push('响应断言「' + name + '」不是「包含」匹配，生成器只能生成包含，请手工补');
        continue;
      }
      for (const p of patterns) push('bodyAssert', { keyword: p, invert });
      continue;
    }

    notes.push('响应断言「' + name + '」校验的是 ' + (field || '未知字段') + '，生成器不支持，请手工补');
  }

  return out;
}

/** DurationAssertion → 表单「RT 上限」：多条取最小的那条（最严的才是真约束） */
export function rtLimitOf(list: any[]): number {
  let best = 0;
  for (const a of Array.isArray(list) ? list : []) {
    if (!a || a.enabled === false) continue;
    const n = Number(String(a.duration == null ? '' : a.duration).trim());
    if (Number.isFinite(n) && n > 0 && (!best || n < best)) best = n;
  }
  return best;
}

/** CSV Data Set → 表单「CSV 参数化」（只带第一条） */
export function csvOf(list: any[], notes: string[]): CsvDraft | undefined {
  const all = (Array.isArray(list) ? list : []).filter((c: any) => c && c.enabled !== false);
  if (!all.length) return undefined;
  if (all.length > 1) {
    notes.push(
      '源脚本有 ' + all.length + ' 个 CSV 数据源，生成器只支持 1 个，只带了「' + (all[0].name || all[0].filename) + '」'
    );
  }
  const c = all[0];
  const file = String(c.filename || '').trim();
  if (!file) {
    notes.push('源脚本的 CSV 数据源没配文件名，没带过来');
    return undefined;
  }
  const vars = String(c.variableNames || '').trim();
  if (!vars) {
    notes.push('源脚本的 CSV 变量名是空的（靠 <变量> 占位取值），生成器要求显式变量名，请到「CSV 参数化」里填');
  }
  return {
    file,
    vars,
    ignoreFirst: !!c.ignoreFirstLine,
    recycle: c.recycle === undefined ? true : !!c.recycle,
    stopThread: !!c.stopThread
  };
}

/**
 * HTTP 信息头带不过去 —— 因为生成器的 headers 来自**所选接口记录**（api.headers），
 * 不是表单字段。这不是缺陷（重生成本来就该以接口记录为准），但源脚本里那组
 * Content-Type: application/json 如果和接口记录不一样，用户必须知道。
 */
export function headerNoteOf(list: any[]): string {
  const managers = (Array.isArray(list) ? list : []).filter((h: any) => h && h.enabled !== false);
  const names: string[] = [];
  for (const m of managers) {
    for (const kv of Array.isArray(m.headers) ? m.headers : []) {
      const k = String((kv && kv.name) || '').trim();
      if (k) names.push(k + ': ' + String((kv && kv.value) || '').trim());
    }
  }
  if (!names.length) return '';
  return (
    '源脚本有 ' +
    names.length +
    ' 个 HTTP 头（' +
    names.slice(0, 3).join('；') +
    (names.length > 3 ? ' …' : '') +
    '）；生成时用的是所选接口记录里的 headers，请确认两边一致'
  );
}
