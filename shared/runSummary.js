'use strict';

/**
 * 「测试执行」记录的报告摘要 / 聚合统计——纯函数，不碰 React、不碰 electron。
 *
 * ============================================================
 * 为什么要单独一个文件
 * ============================================================
 * 1) 详情页要显示「失败 top5 + 一句归因」，列表顶部要显示「近 7 天聚合」，
 *    这两件事都是纯数据计算，塞进 .tsx 里就只能靠读源码猜对不对。
 *    抽到这里，scripts/test-exec-panel.cjs 能直接 require 它做真断言。
 * 2) 归因那句话是**结论**，不是装饰。文案规则必须能被测试固定下来，
 *    否则以后改个措辞就把「集中在同一个错误」说成「没有共性」。
 *
 * 报告数据结构（electron/allure.js 的 parse 返回，ReportPage 也在用）：
 *   { ok, dir, tests: [{ name, status, message, duration, fullName, suite, testClass }],
 *     summary: { total, passed, failed, broken, skipped, duration }, clusters: [] }
 */

/** 哪些状态算「挂了」。skipped 不算——跳过是没跑，不是失败 */
const FAIL_STATUSES = ['failed', 'broken', 'error'];

/** 这条用例算不算失败 */
function isFailed(test) {
  const s = String((test && test.status) || '').toLowerCase();
  return FAIL_STATUSES.indexOf(s) >= 0;
}

/**
 * 把一条报错压成「同一类错误」的指纹。
 *
 * 为什么要压：JUnit 里同一类空指针报错，每条都带着不同的对象名、行号、请求体，
 * 原文一比就对不上，我们会把「10 条都是同一个 NPE」误报成「失败没有共性」。
 * 抹掉引号里的字面量、数字、十六进制，剩下骨架才可比。
 */
function errorSignature(message) {
  const firstLine = String(message || '')
    .split('\n')[0]
    .trim();
  if (!firstLine) return '';
  return firstLine
    // 单双引号一律压成同一个占位符：同一类报错里有的用 "、" 的用 '，
    // 占位符跟着引号走的话，两条本该合并的失败又会被拆成两类
    .replace(/"[^"]*"/g, '<str>')
    .replace(/'[^']*'/g, '<str>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

/** 用例名取哪个：name 最像人话，fullName / testClass 是兜底 */
function testName(test) {
  return String((test && (test.name || test.fullName || test.testClass)) || '(未命名用例)');
}

/**
 * 失败用例列表（默认 top5）：给详情页「失败用例」那块用。
 * message 保留原文——用户要的是「原始报错长什么样」，归因交给 describeFailures。
 */
function failedCases(report, limit) {
  const max = typeof limit === 'number' && limit > 0 ? limit : 5;
  const tests = (report && Array.isArray(report.tests) && report.tests) || [];
  const out = [];
  let total = 0;
  for (let i = 0; i < tests.length; i++) {
    if (!isFailed(tests[i])) continue;
    total += 1;
    if (out.length >= max) continue;
    const msg = String((tests[i] && tests[i].message) || '').trim();
    out.push({
      name: testName(tests[i]),
      message: msg || '（报告里没写失败信息）',
      suite: String((tests[i] && (tests[i].suite || tests[i].testClass)) || ''),
      pattern: errorSignature(msg)
    });
  }
  return { items: out, total: total };
}

/** 按某个键分组计数，返回 [{ key, count }] 按次数降序 */
function rankBy(list, keyOf) {
  const map = new Map();
  for (let i = 0; i < list.length; i++) {
    const k = keyOf(list[i]);
    if (!k) continue;
    map.set(k, (map.get(k) || 0) + 1);
  }
  return Array.from(map.entries())
    .map(([key, count]) => ({ key: key, count: count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * 把报错原文压成一句能给用户看的话：只取首行、空白归一、超长截断带省略号。
 *
 * 为什么不直接显示 errorSignature：那是**分组用的指纹**，里面全是 <str> / <n> 占位符，
 * 直接摆给用户看就像模板没渲染完（实测第一版就是「2/2 条失败都是同一个错误：
 * Cannot invoke <str> because <str> is null」）。归因句要带人话，指纹只用来数条数。
 */
function shortMessage(message) {
  const first = String(message || '')
    .split('\n')[0]
    .replace(/\s+/g, ' ')
    .trim();
  if (!first) return '';
  return first.length > 72 ? first.slice(0, 72) + '…' : first;
}

/**
 * 小样本不做归因的底线。
 *
 * 单人工作台跑 2 条挂 1 条是常态，1/2 = 50%；旧实现用 60% 阈值把它归成
 * 「失败分散在 N 类错误里」——2 条还要教人「逐条看 top5」，纯属废话。
 * 不到 5 条就只报「挂了几条、分别是谁」，归因留给样本足够的时候。
 */
const MIN_FAILURES_FOR_ATTRIBUTION = 5;

/**
 * 一句话归因：失败是集中在同一个错误 / 同一个模块，还是散着。
 *
 * 阈值是「≥2 条且过半」：一半对一半（2/4）不叫集中，用户看到「集中在 X」
 * 会去查 X，查完发现另外一半在别处，那句话就是误导。
 * 不用 60%：3/5 这种「过半但没到六成」的情况，用户第一反应也是「主要就这一个」。
 */
function describeFailures(failed) {
  const list = Array.isArray(failed) ? failed : [];
  const total = list.length;
  if (!total) return { text: '这次没有失败用例', focus: 'none', top: null };

  if (total === 1) {
    return { text: '只挂了 1 条：' + list[0].name, focus: 'single', top: null };
  }

  // 样本太小只列清单，不归因（见 MIN_FAILURES_FOR_ATTRIBUTION 的理由）
  if (total < MIN_FAILURES_FOR_ATTRIBUTION) {
    const names = list
      .slice(0, 5)
      .map((c) => c.name)
      .join('、');
    return {
      text: '挂了 ' + total + ' 条，逐条看更快：' + names + (total > 5 ? ' 等' : ''),
      focus: 'list',
      top: null
    };
  }

  const byError = rankBy(list, (c) => c.pattern);
  const bySuite = rankBy(list, (c) => c.suite);
  const errTop = byError[0];
  const suiteTop = bySuite[0];
  const majority = total / 2;

  if (errTop && errTop.count >= 2 && errTop.count > majority && byError.length <= Math.max(1, Math.ceil(total / 3))) {
    // 拿这一类的第一条真实报错当代表；没有原文时才退回指纹
    const sample =
      list.find((c) => c.pattern === errTop.key && shortMessage(c.message)) || null;
    const shown = sample ? shortMessage(sample.message) : errTop.key;
    return {
      text: errTop.count + '/' + total + ' 条失败都是同一个原因：' + shown,
      focus: 'error',
      top: errTop
    };
  }
  if (suiteTop && suiteTop.count >= 2 && suiteTop.count > majority && bySuite.length <= Math.max(1, Math.ceil(total / 3))) {
    return {
      text: suiteTop.count + '/' + total + ' 条失败集中在「' + suiteTop.key + '」',
      focus: 'suite',
      top: suiteTop
    };
  }
  return {
    text:
      '失败分散在 ' +
      (byError.length || total) +
      ' 类错误里，没有明显共性，逐条看 top5 更快',
    focus: 'scattered',
    top: null
  };
}

/** 「通过 39 / 失败 3」这类行内指标要的数字；没填就返回 null（界面显示 —） */
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

/** 执行时间 → 毫秒；解析不出来当 0，聚合时会被排除，不会冒充「今天」 */
function ranAtMs(item) {
  // 调用方给的可能是扁平记录，也可能是集合页那种 { id, title, data } 的外壳，两种都认
  const raw = (item && (item.ranAt || (item.data && item.data.ranAt))) || '';
  if (!raw) return 0;
  const t = new Date(raw).getTime();
  if (isFinite(t) && t > 0) return t;
  // 「2026-12-09 10:00」在部分浏览器里 new Date 也能吃，实在不行再兜一次
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(raw));
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const t2 = d.getTime();
  return isFinite(t2) ? t2 : 0;
}

/**
 * 顶部聚合条：近 N 天次数、通过率、失败最多的接口 / 场景、最慢 P95。
 *
 * ============================================================
 * 为什么功能执行和压测必须分开统计
 * ============================================================
 * 旧实现把两套量纲加在一起：api/ui 累加「通过 / 失败条数」，
 * 压测用 errRate × samples 反推「采样条数」，然后 passed/failed 直接相加。
 * 结果那条「通过率 98.2%」既不是批次通过率也不是用例通过率——
 * 400 个采样把 3 条失败用例稀释成了 0.7%，看着像没事。
 * 现在返回两组，谁也不许跨组相加：
 *   functional = 功能执行（api/ui）：按用例条数算通过率
 *   perf       = 压测（perf）：按采样条数算错误率
 * 空 kind / 认不出的 kind 只进 total 和 other，不进任何一组的分母（宁可不报，不能乱报）。
 *
 * 「失败最多」两组都统计：功能按 labelOf 给的接口名，压测按 scene（没有 scene 才退回 label）。
 * 旧实现只在 api/ui 分支里写 failByLabel，压测永远不进「失败最多」——压测恰恰是最需要看的那组。
 *
 * 全在前端算：这些只是「已经加载进来的列表」的重新排列，
 * 为它再加一条 IPC 等于让主进程多读一遍盘，不值。
 *
 * labelOf(item) 由页面给（apiRef 是 id，名字只有页面能解析）。
 */
function aggregateRuns(items, options) {
  const opts = options || {};
  const days = typeof opts.days === 'number' && opts.days > 0 ? opts.days : 7;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const labelOf = typeof opts.labelOf === 'function' ? opts.labelOf : (it) => String((it && it.name) || '未命名');
  const start = now - days * 24 * 3600 * 1000;

  const list = (Array.isArray(items) ? items : []).map((it) => ({ item: it, at: ranAtMs(it) }));
  const recent = list.filter((x) => x.at >= start && x.at <= now + 60 * 1000);
  // 没写执行时间的记录不能静默消失——它们只是不进「近 7 天」这四条统计
  const undated = list.filter((x) => !x.at).length;

  // ---- 功能执行（api / ui）：单位是「条用例」 ----
  const fn = { runs: 0, passed: 0, failed: 0, failByLabel: new Map(), worst: null, passRate: null };
  // ---- 压测（perf）：单位是「个采样」，通过率不能和功能组混算 ----
  const pf = { runs: 0, samples: 0, fails: 0, errRate: null, failByScene: new Map(), worst: null, slowest: null };
  // ---- 认不出 kind 的记录：只报条数，不猜它属于哪一组 ----
  let other = 0;

  for (let i = 0; i < recent.length; i++) {
    const it = recent[i].item;
    // 集合页传进来的是 { id, title, data }，字段挂在 data 上；扁平记录也照收
    const d = (it && it.data) || it || {};
    const kind = String(d.kind || '');
    const label = labelOf(it);

    if (kind === 'api' || kind === 'ui') {
      fn.runs += 1;
      const p = numOrNull(d.passCount);
      const f = numOrNull(d.failCount);
      if (p !== null) fn.passed += Math.max(0, p);
      if (f !== null && f > 0) {
        fn.failed += f;
        fn.failByLabel.set(label, (fn.failByLabel.get(label) || 0) + f);
      }
      continue;
    }

    if (kind === 'perf') {
      pf.runs += 1;
      const errRate = numOrNull(d.errRate);
      const samples = numOrNull(d.samples);
      // 压测的「失败最多」按场景（scene）归组：用户关心的是哪个压测场景顶不住
      const scene = sceneOf(d, label);
      // 有样本数才谈得上「多少条失败」；只有错误率的记录只知道「挂了」，记 1 条失败占位，
      // 但不能拿它去算错误率（分母不明），否则又变成拍脑袋的数字。
      let fails = null;
      if (samples !== null && errRate !== null) {
        fails = Math.round((errRate / 100) * samples);
        pf.samples += Math.max(0, samples);
      } else if (errRate !== null && errRate > 0) {
        fails = 1;
      }
      if (fails !== null && fails > 0) {
        pf.fails += fails;
        pf.failByScene.set(scene, (pf.failByScene.get(scene) || 0) + fails);
      }
      const p95 = numOrNull(d.p95);
      if (p95 !== null && (!pf.slowest || p95 > pf.slowest.p95)) pf.slowest = { label: scene, p95: p95 };
      continue;
    }

    other += 1;
  }

  const worstOf = (map) =>
    Array.from(map.entries())
      .map(([label, count]) => ({ label: label, count: count }))
      .sort((a, b) => b.count - a.count)[0] || null;

  fn.worst = worstOf(fn.failByLabel);
  pf.worst = worstOf(pf.failByScene);

  const fnJudged = fn.passed + fn.failed;
  fn.passRate = fnJudged > 0 ? Math.round((fn.passed / fnJudged) * 1000) / 10 : null;
  // 压测的「通过率」只对压测生效，而且名字得叫「采样错误率」，别叫通过率
  pf.errRate = pf.samples > 0 ? Math.round((pf.fails / pf.samples) * 1000) / 10 : null;

  return {
    days: days,
    total: recent.length,
    undated: undated,
    all: list.length,
    other: other,
    functional: fn,
    perf: pf,
    // 最慢 P95 只可能来自压测（功能执行没有采样耗时），保留在顶层方便老调用点取
    slowest: pf.slowest
  };
}

/** 压测记录的场景名：优先 scene，其次 label；只给 P95 那条标签用 */
function sceneOf(d, label) {
  return String((d && d.scene) || '') || label;
}

module.exports = {
  FAIL_STATUSES,
  MIN_FAILURES_FOR_ATTRIBUTION,
  isFailed,
  errorSignature,
  testName,
  failedCases,
  shortMessage,
  describeFailures,
  aggregateRuns,
  ranAtMs,
  numOrNull
};
