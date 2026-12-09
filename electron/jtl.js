'use strict';
/**
 * 压测报告解析（只读）
 *
 * 支持两种输入，优先用 JMeter 自己算好的 statistics.json：
 *   1. html-report/statistics.json —— JMeter 生成的 H5 报告数据（权威，但分位含义随配置变）
 *   2. result.jtl —— 原始样本（CSV 或 XML），自己算分位
 *
 * 口径（2026-12 修正）：同一张卡片里的数字必须能互相验算。
 *   - durationS 是**采样窗口**：从第一个样本开始，到最后一个样本**结束**（含它自己的耗时）。
 *     只拿「最后一个样本的开始时间 - 第一个」会漏掉最后一波请求，窗口偏小。
 *   - tps 是**采样数/秒**，不是事务数/秒；只保留一个公式 `tps = samples / durationS`。
 *     以前吞吐取 statistics.json、时长取 jtl，两者分母不同，用户拿计算器一乘就对不上样本数。
 *   - 分位数按 JMeter HTML 报告的规则取：名次 = round(n × p/100)（1-based），
 *     取数组下标时减 1 并夹到 [0, n-1]。为什么要跟原生一致：用户会拿报告里的 P95 来核对，
 *     差一个样本位就会被当成「平台算错了」，一处不可信，后面所有数字都不信。
 *   - statistics.json 的 pct1/pct2/pct3 **保留**，但必须带真实分位标签：标签来自 jmx 里
 *     aggregate_rpt_pct1/2/3（用户可改成 80/90/95），读不到才回落 90/95/99。
 *     p90/p95/p99 仍从 jtl 自己算，口径固定，不随用户配置漂移。
 *   - 样本数/错误率继续用 statistics.json（无歧义）。
 */
const fs = require('fs');
const path = require('path');

/* ------------------------------------------------------------------ *
 * jtl 解析
 * ------------------------------------------------------------------ */

/** CSV 行切分：JMeter 的 label/URL 里可能有逗号，但默认不加引号，按逗号切即可 */
function splitCsvLine(line) {
  // 有引号时按标准 CSV 处理
  if (line.indexOf('"') < 0) return line.split(',');
  const out = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuote = !inQuote;
      }
    } else if (ch === ',' && !inQuote) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * 与 JMeter 同口径的分位数（org.apache.jorphan.math.StatCalculator#getPercentPoint）：
 *   名次 rank = round(n × p/100)，是 1-based 的「第几名」；
 *   数组下标 = rank - 1，夹到 [0, n-1]（n × p/100 四舍五入成 0 时取最小样本）。
 * 用四舍五入而不是 floor，是为了和 JMeter 报表逐位一致。
 *
 * @param {number[]} sorted 升序样本
 * @param {number} p 0..1 的分位（0.95 = P95）
 */
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.round(sorted.length * p)));
  return sorted[rank - 1];
}

/**
 * 解析 jtl（CSV 格式）。
 * 列顺序不固定（由 jmeter.save.saveservice.* 决定），必须按表头名取。
 */
function parseJtlCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('jtl 文件是空的或只有表头');

  const header = splitCsvLine(lines[0]).map((h) => h.trim());
  const idx = {};
  header.forEach((h, i) => {
    idx[h] = i;
  });

  for (const need of ['timeStamp', 'elapsed', 'success']) {
    if (idx[need] === undefined) {
      throw new Error(`jtl 缺少必需列「${need}」，可能不是 JMeter 的 CSV 结果文件`);
    }
  }

  let n = 0;
  let fails = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;
  let lastElapsed = 0;
  let maxThreads = 0;
  const elapsed = [];
  const byLabel = new Map();

  for (let i = 1; i < lines.length; i++) {
    const c = splitCsvLine(lines[i]);
    const ts = Number(c[idx.timeStamp]);
    const el = Number(c[idx.elapsed]);
    if (!Number.isFinite(ts) || !Number.isFinite(el)) continue;

    const ok = String(c[idx.success] || '').trim().toLowerCase() === 'true';
    const label = idx.label !== undefined ? String(c[idx.label] || '').trim() : '(未命名)';

    n++;
    if (!ok) fails++;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) {
      maxTs = ts;
      lastElapsed = el;
    } else if (ts === maxTs && el > lastElapsed) {
      // 同一毫秒开始的多个样本：窗口要覆盖最晚结束的那个
      lastElapsed = el;
    }
    elapsed.push(el);

    // 并发取 grpThreads / allThreads 的最大值
    for (const key of ['allThreads', 'grpThreads']) {
      if (idx[key] === undefined) continue;
      const t = Number(c[idx[key]]);
      if (Number.isFinite(t) && t > maxThreads) maxThreads = t;
    }

    let b = byLabel.get(label);
    if (!b) {
      b = { label, n: 0, fails: 0, elapsed: [] };
      byLabel.set(label, b);
    }
    b.n++;
    if (!ok) b.fails++;
    b.elapsed.push(el);
  }

  if (!n) throw new Error('jtl 里没有有效样本');

  const sorted = elapsed.slice().sort((a, b) => a - b);
  // 采样窗口 = 首个样本开始 → 最后一个样本结束（maxTs + 该样本 elapsed）
  const durationS = (maxTs + lastElapsed - minTs) / 1000;

  return {
    source: 'jtl',
    samples: n,
    fails,
    errRate: (fails / n) * 100,
    /** 采样窗口（秒）：首样本开始到末样本结束，含末样本耗时 */
    durationS,
    /** 采样数/秒（不是事务数/秒）：恒等于 samples / durationS */
    tps: durationS > 0 ? n / durationS : 0,
    concurrency: maxThreads || 0,
    avg: elapsed.reduce((a, b) => a + b, 0) / n,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    labels: Array.from(byLabel.values())
      .map((b) => {
        const s = b.elapsed.slice().sort((x, y) => x - y);
        return {
          label: b.label,
          samples: b.n,
          fails: b.fails,
          errRate: (b.fails / b.n) * 100,
          avg: b.elapsed.reduce((x, y) => x + y, 0) / b.n,
          p95: percentile(s, 0.95)
        };
      })
      .sort((a, b) => b.samples - a.samples)
  };
}

/** 解析 jtl（XML 格式，output_format=xml 时） */
function parseJtlXml(text) {
  const { DOMParser } = require('@xmldom/xmldom');
  const doc = new DOMParser({
    errorHandler: { warning: () => {}, error: () => {}, fatalError: () => {} }
  }).parseFromString(String(text || ''), 'text/xml');
  const root = doc && doc.documentElement;
  if (!root) throw new Error('jtl XML 解析失败');

  const samples = [];
  const nodes = root.getElementsByTagName('httpSample');
  const all = nodes.length ? nodes : root.getElementsByTagName('sample');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    samples.push({
      ts: Number(el.getAttribute('ts')),
      elapsed: Number(el.getAttribute('t')),
      label: el.getAttribute('lb') || '(未命名)',
      ok: el.getAttribute('s') === 'true',
      threads: Number(el.getAttribute('na')) || 0
    });
  }
  if (!samples.length) throw new Error('jtl XML 里没有样本');

  let fails = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;
  let lastElapsed = 0;
  let maxThreads = 0;
  const elapsed = [];
  const byLabel = new Map();

  for (const s of samples) {
    if (!Number.isFinite(s.ts) || !Number.isFinite(s.elapsed)) continue;
    if (!s.ok) fails++;
    if (s.ts < minTs) minTs = s.ts;
    if (s.ts > maxTs) {
      maxTs = s.ts;
      lastElapsed = s.elapsed;
    } else if (s.ts === maxTs && s.elapsed > lastElapsed) {
      lastElapsed = s.elapsed;
    }
    if (s.threads > maxThreads) maxThreads = s.threads;
    elapsed.push(s.elapsed);
    let b = byLabel.get(s.label);
    if (!b) {
      b = { label: s.label, n: 0, fails: 0, elapsed: [] };
      byLabel.set(s.label, b);
    }
    b.n++;
    if (!s.ok) b.fails++;
    b.elapsed.push(s.elapsed);
  }

  const n = elapsed.length;
  const sorted = elapsed.slice().sort((a, b) => a - b);
  const durationS = (maxTs + lastElapsed - minTs) / 1000;

  return {
    source: 'jtl-xml',
    samples: n,
    fails,
    errRate: (fails / n) * 100,
    /** 采样窗口（秒）：首样本开始到末样本结束，含末样本耗时 */
    durationS,
    /** 采样数/秒（不是事务数/秒）：恒等于 samples / durationS */
    tps: durationS > 0 ? n / durationS : 0,
    concurrency: maxThreads || 0,
    avg: elapsed.reduce((a, b) => a + b, 0) / n,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    labels: Array.from(byLabel.values())
      .map((b) => {
        const s = b.elapsed.slice().sort((x, y) => x - y);
        return {
          label: b.label,
          samples: b.n,
          fails: b.fails,
          errRate: (b.fails / b.n) * 100,
          avg: b.elapsed.reduce((x, y) => x + y, 0) / b.n,
          p95: percentile(s, 0.95)
        };
      })
      .sort((a, b) => b.samples - a.samples)
  };
}

function parseJtl(text) {
  const head = String(text || '').slice(0, 400).trim();
  if (head.startsWith('<?xml') || head.startsWith('<testResults')) return parseJtlXml(text);
  return parseJtlCsv(text);
}

/* ------------------------------------------------------------------ *
 * statistics.json（JMeter H5 报告的数据）
 * ------------------------------------------------------------------ */

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 从 jmx 里读 JMeter 报告的分位配置 aggregate_rpt_pct1/2/3。
 * 这三个通常是 user.properties 里的值，但平台会把它们写进 jmx 的测试计划属性；
 * 读不到就按 JMeter 默认的 90/95/99 —— 关键是**标签和数值必须一起给**，
 * 否则 pct2 会被误当成 P95（用户那份 pct2 就不是）。
 *
 * @param {string} jmxText
 * @returns {number[]} 三个真实分位标签（百分数）
 */
function readPctLabels(jmxText) {
  const text = String(jmxText || '');
  const defaults = [90, 95, 99];
  return defaults.map((dflt, i) => {
    const re = new RegExp('name=["\']aggregate_rpt_pct' + (i + 1) + '["\'][^>]*>\\s*([0-9]+(?:\\.[0-9]+)?)', 'i');
    const m = re.exec(text);
    const n = m ? Number(m[1]) : NaN;
    return Number.isFinite(n) && n > 0 && n <= 100 ? n : dflt;
  });
}

/**
 * jmx 里配置的并发线程数：取「启用的普通线程组」中最大的 numThreads。
 * 与 jmx.checkHealth 的口径一致；setup/teardown 组只跑一轮，不代表压测并发。
 * 解析失败返回 0（调用方再回落 jtl 的 maxThreads，都不行就如实标未知）。
 */
function jmxThreadCount(jmxText, jmxFile) {
  if (!jmxText) return 0;
  try {
    const { parseJmx } = require('./jmx');
    const plan = parseJmx(jmxText, jmxFile || '');
    return plan.threadGroups
      .filter((t) => t.enabled && t.type === 'thread')
      .reduce((max, t) => Math.max(max, Number(t.numThreads) || 0), 0);
  } catch (e) {
    return 0;
  }
}

/**
 * 解析 statistics.json（JMeter H5 报告的数据）。
 *
 * 与 jtl 分支保持**同一个口径**：
 *   - durationS 读 Total.durationS / durationMs / duration（毫秒），没有就按 JMeter
 *     自己的吞吐反推 `samples / throughput`（并标 durationDerived，说明这是回落的窗口）；
 *   - tps 恒等于 samples / durationS，不再直接把 throughput 当 TPS 塞进去，
 *     否则时长和 TPS 来自两套分母，乘回去对不上样本数；
 *   - pct1/pct2/pct3 保留，并带上 pctLabels（来自 jmx，读不到是 90/95/99）。
 *
 * @param {string|object} json
 * @param {{pctLabels?:number[]}} [opts]
 */
function parseStatistics(json, opts) {
  let data;
  try {
    data = typeof json === 'string' ? JSON.parse(json) : json;
  } catch (e) {
    throw new Error('statistics.json 不是合法 JSON');
  }
  const total = data && data.Total;
  if (!total) throw new Error('statistics.json 里没有 Total 节点');

  const options = opts || {};
  const pctLabels =
    Array.isArray(options.pctLabels) && options.pctLabels.length === 3 ? options.pctLabels.slice() : [90, 95, 99];

  const labels = Object.keys(data)
    .filter((k) => k !== 'Total')
    .map((k) => {
      const d = data[k] || {};
      return {
        label: k,
        samples: Number(d.sampleCount) || 0,
        fails: Number(d.errorCount) || 0,
        errRate: Number(d.errorPct) || 0,
        avg: Number(d.meanResTime) || 0,
        p50: numOrNull(d.medianResTime),
        pct1: numOrNull(d.pct1ResTime),
        pct2: numOrNull(d.pct2ResTime),
        pct3: numOrNull(d.pct3ResTime),
        p95: null // 不从 statistics.json 取：pct2 的分位随配置变，见文件头
      };
    })
    .sort((a, b) => b.samples - a.samples);

  const samples = Number(total.sampleCount) || 0;
  const throughput = Number(total.throughput) || 0;

  // 窗口优先级：显式秒数 → 毫秒 → 用 JMeter 吞吐反推（标明是回落的）
  let durationS = numOrNull(total.durationS);
  if (!(durationS > 0)) {
    const ms = numOrNull(total.durationMs !== undefined ? total.durationMs : total.duration);
    durationS = ms > 0 ? ms / 1000 : null;
  }
  let durationDerived = false;
  if (!(durationS > 0) && throughput > 0 && samples > 0) {
    durationS = samples / throughput;
    durationDerived = true;
  }

  return {
    source: 'statistics.json',
    samples,
    fails: Number(total.errorCount) || 0,
    errRate: Number(total.errorPct) || 0,
    /** 采样数/秒（不是事务数/秒）：恒等于 samples / durationS */
    tps: durationS > 0 ? samples / durationS : 0,
    avg: Number(total.meanResTime) || 0,
    /** 中位响应时间（JMeter 的 medianResTime，与分位同一算法） */
    p50: numOrNull(total.medianResTime),
    min: Number(total.minResTime) || 0,
    max: Number(total.maxResTime) || 0,
    /** 真实分位值 + 它们的标签：pct1/2/3 不是固定的 P90/P95/P99 */
    pct1: numOrNull(total.pct1ResTime),
    pct2: numOrNull(total.pct2ResTime),
    pct3: numOrNull(total.pct3ResTime),
    pctLabels,
    kbpsIn: numOrNull(total.receivedKBytesPerSec),
    kbpsOut: numOrNull(total.sentKBytesPerSec),
    /** 采样窗口（秒）；durationDerived=true 表示 statistics 没给时长，用吞吐反推 */
    durationS: durationS > 0 ? durationS : null,
    durationDerived,
    /** JMeter 原始吞吐（采样数/秒）——仅供核对，平台展示用上面的 tps */
    throughput,
    concurrency: 0,
    labels
  };
}

/* ------------------------------------------------------------------ *
 * 目录扫描：一次跑 = 一个目录
 * ------------------------------------------------------------------ */

/**
 * 在一个目录里找报告文件。
 * 支持两种布局：
 *   <dir>/result.jtl + <dir>/html-report/statistics.json
 *   <dir>/*.jtl + <dir>/statistics.json
 * 顺带找 *.jmx：它用来补两个 jtl/statistics 都没有的信息——jmx 里配置的线程数和
 * aggregate_rpt_pct1/2/3 分位标签。找不到不影响解析，只是这两项回落。
 */
function findReportFiles(dir) {
  const out = { jtl: '', statistics: '', htmlIndex: '', jmx: '', dir };
  if (!dir || !fs.existsSync(dir)) return out;

  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }

  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isFile()) {
      if (/\.jtl$/i.test(ent.name) && !out.jtl) out.jtl = full;
      if (/\.jmx$/i.test(ent.name) && !out.jmx) out.jmx = full;
      if (/^statistics\.json$/i.test(ent.name) && !out.statistics) out.statistics = full;
      if (/^index\.html$/i.test(ent.name) && !out.htmlIndex) out.htmlIndex = full;
    } else if (ent.isDirectory()) {
      // html-report/ 子目录
      const sub = path.join(full, 'statistics.json');
      if (fs.existsSync(sub) && !out.statistics) out.statistics = sub;
      const subIdx = path.join(full, 'index.html');
      if (fs.existsSync(subIdx) && !out.htmlIndex) out.htmlIndex = subIdx;
      // 子目录里也可能有 jtl / jmx
      if (!out.jtl) {
        try {
          const inner = fs.readdirSync(full).find((f) => /\.jtl$/i.test(f));
          if (inner) out.jtl = path.join(full, inner);
        } catch (e) {
          /* ignore */
        }
      }
      if (!out.jmx) {
        try {
          const innerJmx = fs.readdirSync(full).find((f) => /\.jmx$/i.test(f));
          if (innerJmx) out.jmx = path.join(full, innerJmx);
        } catch (e) {
          /* ignore */
        }
      }
    }
  }
  return out;
}

/**
 * 解析一个「跑批目录」。
 * 样本数/错误率用 statistics.json；分位从 jtl 自己算（口径固定，不随用户配置漂移）；
 * 时长与 TPS 用同一个分母，见文件头的口径说明。
 *
 * @param {string} dir
 * @param {{jmxFile?:string}} [opts] 显式指定 jmx（跑批输出目录通常不复制 jmx，
 *   调用方可以从跑批状态里带过来）；不给就在目录里找 *.jmx。
 */
function parseReportDir(dir, opts) {
  const options = opts || {};
  const files = findReportFiles(dir);
  if (!files.jtl && !files.statistics) {
    throw new Error('这个目录里没找到 result.jtl 或 statistics.json');
  }

  // jmx 只做补充：显式给的读不到要报出来（否则并发/分位标签悄悄降级，用户以为是对齐的）
  const errors = [];
  const jmxPath = options.jmxFile || files.jmx;
  let jmxText = '';
  if (jmxPath) {
    try {
      jmxText = fs.readFileSync(jmxPath, 'utf8');
    } catch (e) {
      if (options.jmxFile) errors.push('jmx: 读不到 ' + jmxPath);
    }
  }

  let stat = null;
  let jtl = null;

  if (files.statistics) {
    try {
      stat = parseStatistics(fs.readFileSync(files.statistics, 'utf8'), {
        pctLabels: jmxText ? readPctLabels(jmxText) : undefined
      });
    } catch (e) {
      errors.push('statistics.json: ' + ((e && e.message) || e));
    }
  }
  if (files.jtl) {
    try {
      jtl = parseJtl(fs.readFileSync(files.jtl, 'utf8'));
    } catch (e) {
      errors.push('jtl: ' + ((e && e.message) || e));
    }
  }

  if (!stat && !jtl) throw new Error(errors.join('；') || '报告解析失败');

  // jmx 里配置的并发：比 jtl 的 maxThreads 更接近「计划压多少」，优先用它
  const jmxThreads = jmxText ? jmxThreadCount(jmxText, jmxPath) : 0;

  // 合并：无歧义的用 statistics，分位/时长/并发用 jtl
  const merged = {
    dir,
    files,
    sources: [],
    samples: 0,
    fails: 0,
    errRate: 0,
    tps: 0,
    durationS: null,
    concurrency: 0,
    avg: 0,
    min: 0,
    max: 0,
    p50: null,
    p90: null,
    p95: null,
    p99: null,
    labels: [],
    warnings: errors
  };

  if (stat) {
    merged.sources.push('statistics.json');
    merged.samples = stat.samples;
    merged.fails = stat.fails;
    merged.errRate = stat.errRate;
    merged.avg = stat.avg;
    merged.min = stat.min;
    merged.max = stat.max;
    merged.labels = stat.labels.slice();
    // 有 jtl 时 p50 用 jtl 的（同一次跑，口径统一）；这里只是没有 jtl 时的兜底
    if (stat.p50 != null) merged.p50 = stat.p50;
    if (stat.durationS != null) merged.durationS = stat.durationS;
    // pct1/2/3 只在真拿到值时出现，并永远跟标签一起出现
    if (stat.pct1 != null || stat.pct2 != null || stat.pct3 != null) {
      merged.pct1 = stat.pct1;
      merged.pct2 = stat.pct2;
      merged.pct3 = stat.pct3;
      merged.pctLabels = stat.pctLabels.slice();
    }
    if (stat.kbpsIn != null) merged.kbpsIn = stat.kbpsIn;
    if (stat.kbpsOut != null) merged.kbpsOut = stat.kbpsOut;
    if (stat.durationDerived) merged.durationDerived = true;
  }
  if (jtl) {
    merged.sources.push(jtl.source);
    if (!stat) {
      merged.samples = jtl.samples;
      merged.fails = jtl.fails;
      merged.errRate = jtl.errRate;
      merged.avg = jtl.avg;
      merged.min = jtl.min;
      merged.max = jtl.max;
      merged.labels = jtl.labels.slice();
    } else {
      // statistics 有标签但没 p95，用 jtl 的补上
      const byLabel = new Map(jtl.labels.map((l) => [l.label, l]));
      merged.labels = merged.labels.map((l) => {
        const hit = byLabel.get(l.label);
        return hit ? Object.assign({}, l, { p95: hit.p95 }) : l;
      });
    }
    // 窗口以 jtl 为准（它含末样本耗时）；没有 jtl 才用 statistics 的
    merged.durationS = jtl.durationS;
    delete merged.durationDerived;
    merged.p50 = jtl.p50;
    merged.p90 = jtl.p90;
    merged.p95 = jtl.p95;
    merged.p99 = jtl.p99;
  }
  // 并发优先级：jmx 配置 > jtl 采样到的最大线程 > 未知（0）
  merged.concurrency = jmxThreads || (jtl ? jtl.concurrency : 0) || 0;

  // 单一分母：展示的样本数 ÷ 展示的窗口。以前 TPS 取 statistics.throughput、
  // 时长取 jtl，两者一乘不等于样本数，用户拿计算器一按就发现对不上。
  merged.tps =
    merged.durationS > 0 ? merged.samples / merged.durationS : stat ? stat.tps : jtl ? jtl.tps : 0;

  return merged;
}

/** 扫描根目录下所有「跑批目录」（一层子目录） */
function scanReportRoot(root) {
  const out = { root: root || '', reports: [], errors: [] };
  if (!root) {
    out.error = '未配置报告目录';
    return out;
  }
  if (!fs.existsSync(root)) {
    out.error = '目录不存在：' + root;
    return out;
  }

  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    out.error = String((e && e.message) || e);
    return out;
  }

  // 根目录自己就是一个跑批目录
  const selfFiles = findReportFiles(root);
  if (selfFiles.jtl || selfFiles.statistics) {
    try {
      const r = parseReportDir(root);
      r.name = path.basename(root);
      r.mtime = fs.statSync(root).mtimeMs;
      out.reports.push(r);
    } catch (e) {
      out.errors.push({ dir: root, message: String((e && e.message) || e) });
    }
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    // html-report 是父目录的附属产物，不是独立跑批
    if (/^html-report$/i.test(ent.name)) continue;
    const full = path.join(root, ent.name);
    const files = findReportFiles(full);
    if (!files.jtl && !files.statistics) continue;
    try {
      const r = parseReportDir(full);
      r.name = ent.name;
      r.mtime = fs.statSync(full).mtimeMs;
      out.reports.push(r);
    } catch (e) {
      out.errors.push({ dir: full, message: String((e && e.message) || e) });
    }
  }

  out.reports.sort((a, b) => b.mtime - a.mtime);

  // 去重：根目录自己那条可能是「借」了某个子目录的 jtl（findReportFiles 会往下一层找），
  // 这样同一个 jtl 会被列两次 —— 一条叫 TestResult（根），一条叫计划名-时间戳（真目录）。
  // 只保留真目录那条。
  const childJtls = new Set(out.reports.filter((r) => r.dir !== root).map((r) => r.files && r.files.jtl).filter(Boolean));
  out.reports = out.reports.filter((r) => !(r.dir === root && r.files && childJtls.has(r.files.jtl)));
  return out;
}

module.exports = {
  parseJtl,
  parseJtlCsv,
  parseJtlXml,
  parseStatistics,
  findReportFiles,
  parseReportDir,
  scanReportRoot
};
