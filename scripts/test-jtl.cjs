/* jtl / statistics.json 解析测试
 *
 * 主体用临时目录自造的夹具（不依赖本机有没有压测报告），把口径钉死：
 *   - TPS × 时长 = 样本数（同一个分母，不再一边取 throughput 一边取 jtl 时长）
 *   - 分位数按 JMeter 的 round(n×p) 名次规则（旧实现是 floor，差一个样本位）
 *   - pct1/2/3 与真实分位标签一起给出；并发优先 jmx 的 numThreads
 * 真实报告目录（REPORT_ROOT 或默认 Documents/测试工作台/jmx）存在时才额外跑一段，
 * 不存在就显式 SKIP —— 不拿「没跑」冒充「通过」。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseJtl,
  parseJtlCsv,
  parseJtlXml,
  parseStatistics,
  findReportFiles,
  parseReportDir,
  scanReportRoot
} = require('../electron/jtl.js');

/* 压测结果目录改过名：`TestResult` 是新名字，`压测结果` 是旧名字。
   测试数据目录按「谁存在用谁」找，名字清单从 workspace-derive.js 里拿，不在测试里另抄一份。 */
const { REPORT_DIR_NAMES } = require('../electron/workspace-derive.js');
const DEFAULT_JMX_ROOT = path.join(os.homedir(), 'Documents', '测试工作台', 'jmx');
const pickReportRoot = () => {
  for (const name of REPORT_DIR_NAMES) {
    const dir = path.join(DEFAULT_JMX_ROOT, name);
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(DEFAULT_JMX_ROOT, 'TestResult');
};
const ROOT = process.env.REPORT_ROOT || pickReportRoot();

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
/* 可选增强/需要本机数据的用例：没有就显式跳过，不能让「静默跳过」混进全绿 */
const skipped = [];
const skip = (name) => skipped.push(name);
const approx = (a, b, eps) => Math.abs(a - b) <= (eps === undefined ? 1e-9 : eps);

/* ---------- 0. 夹具 ---------- */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-jtl-test-'));
const mkdir = (name) => {
  const d = path.join(TMP, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

/* 100 个样本：第 i 个 elapsed=i，最后一行 elapsed=500（用来看窗口是否算到末样本耗时，
   也用来区分 round 与 floor：P99 应为 98，floor 会取到 500）。2 条失败 → 错误率 2%。 */
const JTL_CSV = (() => {
  const rows = ['timeStamp,elapsed,label,responseCode,success,allThreads'];
  for (let i = 0; i < 100; i++) {
    const ts = 1000 + i * 1000;
    const el = i === 99 ? 500 : i;
    const ok = i === 10 || i === 90 ? 'false' : 'true';
    rows.push(`${ts},${el},商品详情,${ok === 'true' ? 200 : 500},${ok},7`);
  }
  return rows.join('\n') + '\n';
})();

const STAT_JSON = (withDuration) => ({
  商品详情: {
    sampleCount: 100,
    errorCount: 2,
    errorPct: 2,
    meanResTime: 53.51,
    medianResTime: 50,
    minResTime: 0,
    maxResTime: 500,
    pct1ResTime: 7,
    pct2ResTime: 8,
    pct3ResTime: 9,
    throughput: 20,
    receivedKBytesPerSec: 12.5,
    sentKBytesPerSec: 3.5
  },
  Total: Object.assign(
    {
      sampleCount: 100,
      errorCount: 2,
      errorPct: 2,
      meanResTime: 53.51,
      medianResTime: 50,
      minResTime: 0,
      maxResTime: 500,
      pct1ResTime: 7,
      pct2ResTime: 8,
      pct3ResTime: 9,
      throughput: 20,
      receivedKBytesPerSec: 12.5,
      sentKBytesPerSec: 3.5
    },
    withDuration ? { durationMs: 10000 } : {}
  )
});

/* 最小可用 jmx：线程组 20 线程 + 报告分位配置 80/90/95（故意不是默认的 90/95/99） */
const JMX = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.5">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="夹具计划" enabled="true">
      <boolProp name="TestPlan.functional_mode">false</boolProp>
    </TestPlan>
    <hashTree>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="线程组" enabled="true">
        <stringProp name="ThreadGroup.num_threads">20</stringProp>
        <stringProp name="ThreadGroup.ramp_time">5</stringProp>
        <boolProp name="ThreadGroup.scheduler">false</boolProp>
      </ThreadGroup>
      <hashTree>
        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="商品详情" enabled="true">
          <stringProp name="HTTPSampler.domain">127.0.0.1</stringProp>
          <stringProp name="HTTPSampler.path">/product</stringProp>
          <stringProp name="HTTPSampler.method">GET</stringProp>
        </HTTPSamplerProxy>
        <hashTree/>
      </hashTree>
    </hashTree>
    <stringProp name="aggregate_rpt_pct1">80</stringProp>
    <stringProp name="aggregate_rpt_pct2">90</stringProp>
    <stringProp name="aggregate_rpt_pct3">95</stringProp>
  </hashTree>
</jmeterTestPlan>
`;

/* 目录 A：jtl + statistics.json + jmx（完整跑批） */
const DIR_FULL = mkdir('full');
fs.writeFileSync(path.join(DIR_FULL, 'result.jtl'), JTL_CSV);
fs.writeFileSync(path.join(DIR_FULL, 'statistics.json'), JSON.stringify(STAT_JSON(true)));
fs.writeFileSync(path.join(DIR_FULL, 'plan.jmx'), JMX);

/* 目录 B：只有 jtl（没有 jmx/statistics） */
const DIR_JTL_ONLY = mkdir('jtl-only');
fs.writeFileSync(path.join(DIR_JTL_ONLY, 'result.jtl'), JTL_CSV);

/* 目录 C：只有 statistics.json，但带了时长 */
const DIR_STAT = mkdir('stat-only');
fs.writeFileSync(path.join(DIR_STAT, 'statistics.json'), JSON.stringify(STAT_JSON(true)));

/* 目录 D：只有 statistics.json，且没有时长（要靠吞吐反推窗口） */
const DIR_STAT_NODUR = mkdir('stat-nodur');
fs.writeFileSync(path.join(DIR_STAT_NODUR, 'statistics.json'), JSON.stringify(STAT_JSON(false)));

/* ---------- 1. 完整目录：口径自洽 ---------- */
const files = findReportFiles(DIR_FULL);
check('找到 result.jtl', !!files.jtl, files);
check('找到 statistics.json', !!files.statistics, files);
check('找到 jmx（并发/分位标签靠它）', !!files.jmx, files);

const rep = parseReportDir(DIR_FULL);
console.log('=== 完整目录解析结果 ===');
console.log(JSON.stringify({
  sources: rep.sources,
  samples: rep.samples,
  tps: rep.tps,
  durationS: rep.durationS,
  concurrency: rep.concurrency,
  p50: rep.p50,
  p90: rep.p90,
  p95: rep.p95,
  p99: rep.p99,
  pct1: rep.pct1,
  pct2: rep.pct2,
  pct3: rep.pct3,
  pctLabels: rep.pctLabels,
  kbpsIn: rep.kbpsIn,
  kbpsOut: rep.kbpsOut
}, null, 1));

check('两个来源都记了', rep.sources.length === 2 && rep.sources.includes('jtl'), rep.sources);
check('样本数 100', rep.samples === 100, rep.samples);
check('失败数 2', rep.fails === 2, rep.fails);
check('错误率 2%', approx(rep.errRate, 2), rep.errRate);

// 窗口 = 首样本开始(1000) → 末样本结束(100000+500)：99.5s；旧实现会给 99s
check('采样窗口含末样本耗时（99.5s）', approx(rep.durationS, 99.5, 1e-9), rep.durationS);
// TPS 只来自 samples/durationS；旧实现取 statistics 的 throughput=20，乘 99.5 得 1990 ≠ 100
check('TPS = 样本数 / 窗口（不再混用 statistics 吞吐）', approx(rep.tps, 100 / 99.5, 1e-9), rep.tps);
check('TPS × 时长 = 样本数（能对上）', approx(rep.tps * rep.durationS, rep.samples, 1e-9), {
  tps: rep.tps,
  durationS: rep.durationS,
  samples: rep.samples
});

// round(n×p) 名次：P50→第50名=49，P90→89，P95→94，P99→98；floor 会得到 50/90/95/500
check('P50 按 JMeter 名次规则 = 49', rep.p50 === 49, rep.p50);
check('P90 按 JMeter 名次规则 = 89', rep.p90 === 89, rep.p90);
check('P95 按 JMeter 名次规则 = 94', rep.p95 === 94, rep.p95);
check('P99 按 JMeter 名次规则 = 98（floor 会错取 500）', rep.p99 === 98, rep.p99);
check('min/max 上屏', rep.min === 0 && rep.max === 500, { min: rep.min, max: rep.max });

check('并发优先取 jmx 的 numThreads=20', rep.concurrency === 20, rep.concurrency);
check('按接口拆出 1 个', rep.labels.length === 1 && rep.labels[0].label === '商品详情', rep.labels);
check('接口级 p95 也补上了', rep.labels[0].p95 === 94, rep.labels[0]);

check('保留 statistics 的 pct1/2/3', rep.pct1 === 7 && rep.pct2 === 8 && rep.pct3 === 9, {
  pct1: rep.pct1,
  pct2: rep.pct2,
  pct3: rep.pct3
});
check('pct 带真实分位标签（jmx 的 80/90/95）', JSON.stringify(rep.pctLabels) === '[80,90,95]', rep.pctLabels);
check('kbpsIn/kbpsOut 上屏', rep.kbpsIn === 12.5 && rep.kbpsOut === 3.5, { in: rep.kbpsIn, out: rep.kbpsOut });
check('没有解析警告', rep.warnings.length === 0, rep.warnings);

/* ---------- 2. 只有 jtl ---------- */
const jtlOnly = parseJtl(JTL_CSV);
check('单独解析 jtl 成功', jtlOnly.samples === 100, jtlOnly.samples);
check('jtl 窗口同样含末样本耗时', approx(jtlOnly.durationS, 99.5, 1e-9), jtlOnly.durationS);
check('jtl 内部 TPS 与窗口一致', approx(jtlOnly.tps * jtlOnly.durationS, jtlOnly.samples, 1e-9), jtlOnly.tps);
check('jtl 带并发数（allThreads=7）', jtlOnly.concurrency === 7, jtlOnly.concurrency);

const dirJtlOnly = parseReportDir(DIR_JTL_ONLY);
check('没有 jmx 时并发回落 jtl 的 maxThreads=7', dirJtlOnly.concurrency === 7, dirJtlOnly.concurrency);
check('没有 statistics 时 p50 仍可算', dirJtlOnly.p50 === 49, dirJtlOnly.p50);

/* 显式 jmxFile：跑批目录没复制 jmx 时，由调用方带过来 */
const dirWithJmxOpt = parseReportDir(DIR_JTL_ONLY, { jmxFile: path.join(DIR_FULL, 'plan.jmx') });
check('显式 jmxFile 也能拿到并发 20', dirWithJmxOpt.concurrency === 20, dirWithJmxOpt.concurrency);

/* ---------- 3. 只有 statistics.json ---------- */
const statOnly = parseStatistics(JSON.stringify(STAT_JSON(true)));
check('单独解析 statistics 成功', statOnly.samples === 100, statOnly.samples);
check('statistics 不提供 p95（避免误读 pct2）', statOnly.labels[0].p95 === null, statOnly.labels[0]);
// 原断言锁的是旧错口径（durationS 恒为 null、tps 直接等于 throughput）；
// 现在 statistics 自己的时长也要读出来，TPS 也必须用 samples/duration 算
check('statistics 的时长读出来（durationMs=10000 → 10s）', approx(statOnly.durationS, 10, 1e-9), statOnly.durationS);
check('statistics 的 TPS = 100/10，不是原始 throughput=20', approx(statOnly.tps, 10, 1e-9), {
  tps: statOnly.tps,
  throughput: statOnly.throughput
});
check('statistics 的 pct 数值与标签分开给', statOnly.pct2 === 8 && JSON.stringify(statOnly.pctLabels) === '[90,95,99]', {
  pct2: statOnly.pct2,
  pctLabels: statOnly.pctLabels
});
check('statistics 的中位/min/max/kbps 都在', statOnly.p50 === 50 && statOnly.min === 0 && statOnly.max === 500 && statOnly.kbpsIn === 12.5 && statOnly.kbpsOut === 3.5, statOnly);

const statNoDur = parseStatistics(JSON.stringify(STAT_JSON(false)));
check('statistics 无时长时用吞吐反推并标记', approx(statNoDur.durationS, 5, 1e-9) && statNoDur.durationDerived === true, {
  durationS: statNoDur.durationS,
  derived: statNoDur.durationDerived
});
check('反推窗口下 TPS 仍等于 samples/窗口（=20）', approx(statNoDur.tps, 20, 1e-9), statNoDur.tps);

const repStat = parseReportDir(DIR_STAT);
check('只有 statistics 的目录：并发如实标未知（0）', repStat.concurrency === 0, repStat.concurrency);
check('只有 statistics 的目录：TPS 仍与窗口自洽', approx(repStat.tps * repStat.durationS, repStat.samples, 1e-9), {
  tps: repStat.tps,
  durationS: repStat.durationS,
  samples: repStat.samples
});
const repStatNoDur = parseReportDir(DIR_STAT_NODUR);
check('statistics 无时长时目录级也带 durationDerived', repStatNoDur.durationDerived === true, repStatNoDur.durationDerived);

/* ---------- 4. XML jtl 同口径 ---------- */
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testResults version="1.2">
  <httpSample t="100" lt="0" ts="1000" s="true" lb="商品详情" rc="200" rm="OK" tn="线程 1-1" dt="text" na="3"/>
  <httpSample t="50" lt="0" ts="2000" s="false" lb="商品详情" rc="500" rm="err" tn="线程 1-2" dt="text" na="5"/>
</testResults>`;
const xmlRep = parseJtlXml(XML);
check('XML 窗口含末样本耗时（1.05s）', approx(xmlRep.durationS, 1.05, 1e-9), xmlRep.durationS);
check('XML 的 TPS 与窗口自洽', approx(xmlRep.tps * xmlRep.durationS, xmlRep.samples, 1e-9), xmlRep.tps);
check('XML 解析失败数 1', xmlRep.fails === 1, xmlRep.fails);

/* ---------- 5. 容错 ---------- */
let threw = false;
try {
  parseJtlCsv('a,b,c\n1,2,3');
} catch (e) {
  threw = /缺少必需列/.test(e.message);
}
check('缺列的 jtl 报明确错误', threw);

threw = false;
try {
  parseStatistics('{bad json');
} catch (e) {
  threw = /不是合法 JSON/.test(e.message);
}
check('坏 JSON 报明确错误', threw);

threw = false;
try {
  parseReportDir(path.join(TMP, '不存在'));
} catch (e) {
  threw = /没找到/.test(e.message);
}
check('空目录报明确错误', threw);

/* ---------- 6. 真实报告目录（有就跑，没有显式跳过） ---------- */
if (fs.existsSync(ROOT)) {
  const rf = findReportFiles(ROOT);
  console.log('\n=== 真实报告目录 ===');
  console.log(JSON.stringify({ root: ROOT, jtl: rf.jtl, statistics: rf.statistics }, null, 1));
  check('真实目录能找到 jtl 或 statistics', !!(rf.jtl || rf.statistics), rf);
  const realRep = parseReportDir(ROOT);
  check('真实目录的 TPS × 时长 = 样本数', approx(realRep.tps * realRep.durationS, realRep.samples, 1e-6), {
    tps: realRep.tps,
    durationS: realRep.durationS,
    samples: realRep.samples
  });
  check('真实目录的 P95 有值', realRep.p95 > 0, realRep.p95);
  const scan = scanReportRoot(ROOT);
  check('扫描根目录能识别出报告', scan.reports.length >= 1, scan.reports.length);
} else {
  skip('真实报告目录（' + ROOT + ' 不存在，可用 REPORT_ROOT 指定）');
}

/* ---------- 7. 大文件性能 ---------- */
const BIG = process.env.BIG_JTL || path.join(os.tmpdir(), 'test-tool-big.jtl');
if (fs.existsSync(BIG)) {
  const t0 = Date.now();
  const big = parseJtl(fs.readFileSync(BIG, 'utf8'));
  const ms = Date.now() - t0;
  console.log(`\n大文件解析耗时: ${ms}ms`);
  check('大文件能在 3 秒内解析完', ms < 3000, ms);
  check('大文件 P95 合理', big.p95 > 0 && big.p95 < 1000, big.p95);
} else {
  skip('大文件性能（没有 ' + BIG + '，可用 BIG_JTL 指定）');
}

/* 夹具清理：临时目录都在 os.tmpdir() 下，跑完就删 */
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch (e) {
  /* 删不掉不影响结果 */
}

const failed = results.filter((r) => !r.ok);
console.log('\n===== jtl 解析测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
for (const name of skipped) console.log('  SKIP  ' + name);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
process.exit(failed.length ? 1 : 0);
