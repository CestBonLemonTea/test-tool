'use strict';
/**
 * 压测报告 → AI 可解读分组（v1.0.4）
 *
 * 背景：用户 mock 了带失败的压测报告仍找不到 AI 按钮。
 * 根因是「报告分析」页有两种视图，而 `mode === 'jmeter'` 从来没有 AI 入口 ——
 * `clusterFailures` 只存在于 electron/allure.js，压测报告不产聚类。
 *
 * v1.0.4 把「错误率 > 0 的采样器」映射成 `ai:clusterNotes` 能吃的 clusters 结构。
 * 这个套件钉住那份映射：
 *   · 每项必须带 key（采样器名）和 count（失败数）
 *   · samples 里必须有错误率（模型判"这类失败多严重"就靠它）
 *   · 全通过的采样器必须被过滤（不发给模型凑数）
 *   · 空 / null / 缺字段 都不许抛
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log('PASS  ' + name);
  } else {
    failed += 1;
    console.log('FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 130) : ''));
  }
}

/*
 * 从 ReportPage.tsx 里把 `jmxClusterInputs` 抽出来单独跑。
 *
 * 为什么不 import 整个 ReportPage：它连带 antd / 一堆组件，还要 DOM，
 * 而这段逻辑是纯函数。用正则把函数体切出来，转成 CJS 跑 —— 逻辑仍是源码那一份，
 * 不是这里抄一遍（抄一遍就失去意义了）。
 */
const pagePath = path.join(ROOT, 'src', 'pages', 'ReportPage.tsx');
const pageSrc = fs.readFileSync(pagePath, 'utf8');

const fnStart = pageSrc.indexOf('function jmxClusterInputs(');
if (fnStart < 0) {
  console.log('FAIL  找不到 jmxClusterInputs（函数被改名或删除，请同步本测试）');
  process.exit(1);
}
/* 函数结尾：从起点往后数大括号 */
let depth = 0;
let i = pageSrc.indexOf('{', fnStart);
let end = -1;
for (; i < pageSrc.length; i += 1) {
  if (pageSrc[i] === '{') depth += 1;
  else if (pageSrc[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }
}
if (end < 0) {
  console.log('FAIL  jmxClusterInputs 大括号不配对');
  process.exit(1);
}

const fnSrc = pageSrc.slice(fnStart, end);
const tmpTs = path.join(os.tmpdir(), 'jmx-ai-' + process.pid + '.ts');
fs.writeFileSync(tmpTs, fnSrc + '\nexport { jmxClusterInputs };\n', 'utf8');

const tmpJs = path.join(os.tmpdir(), 'jmx-ai-' + process.pid + '.cjs');
const code = esbuild.transformSync(fs.readFileSync(tmpTs, 'utf8'), {
  loader: 'ts',
  format: 'cjs',
  target: 'node20'
}).code;
/* export → module.exports */
fs.writeFileSync(tmpJs, code.replace(/exports\.jmxClusterInputs\s*=/g, 'module.exports.jmxClusterInputs ='), 'utf8');

const { jmxClusterInputs } = require(tmpJs);
try {
  fs.unlinkSync(tmpTs);
  fs.unlinkSync(tmpJs);
} catch (e) {
  /* 忽略 */
}

console.log('===== 压测报告 → AI 可解读分组 =====\n');

/* 用户截图里的真实数据 */
const real = [
  { name: 'POST /api/seckill/submit', samples: 14400, fails: 8400, errRate: 58.33, p95: 3433 },
  { name: 'GET /api/product/list', samples: 12000, fails: 2400, errRate: 20, p95: 5106 },
  { name: 'GET /api/product/detail', samples: 10800, fails: 1200, errRate: 11.11, p95: 827 },
  { name: 'GET /api/order/list', samples: 9600, fails: 5400, errRate: 56.25, p95: 12489 },
  { name: 'POST /api/auth/login', samples: 7200, fails: 300, errRate: 4.17, p95: 140 },
  { name: 'POST /api/cart/add', samples: 6000, fails: 300, errRate: 5, p95: 111 }
];

const out = jmxClusterInputs(real);
check('失败的采样器全部都映射出来（6/6）', out.length === 6, out.length);
check('key 用采样器名（不是索引）', out[0].key === 'POST /api/seckill/submit', out[0].key);
check('count 用失败数（不是样本数）', out[0].count === 8400, out[0].count);
check('samples 里带错误率（模型判严重程度靠它）', /错误率 58\.33%/.test(out[0].samples[0]), out[0].samples[0]);
check('samples 里带 P95（模型判性能问题靠它）', /P95 3433ms/.test(out[0].samples[0]), out[0].samples[0]);

/* 全通过的报告不该发任何东西给模型 */
const allPass = [
  { name: 'GET /api/books', samples: 2000, fails: 0, errRate: 0 },
  { name: 'GET /api/authors', samples: 2000, fails: 0, errRate: 0 }
];
check('全通过的采样器被过滤（不发给模型凑数）', jmxClusterInputs(allPass).length === 0, jmxClusterInputs(allPass).length);

/* 边界：不许抛 */
check('空数组 → 空', jmxClusterInputs([]).length === 0);
check('null → 空（不抛）', jmxClusterInputs(null).length === 0);
check('undefined → 空（不抛）', jmxClusterInputs(undefined).length === 0);
check('非数组 → 空（不抛）', jmxClusterInputs({}).length === 0);
check('缺 name 的项被过滤（key 为空没有意义）', jmxClusterInputs([{ samples: 10, fails: 5, errRate: 50 }]).length === 0);

/* fails 缺失时用 samples × errRate 兜底 */
{
  const r = jmxClusterInputs([{ name: 'X', samples: 1000, errRate: 10 }]);
  check('fails 缺失时用 samples×errRate 估算 count', r.length === 1 && r[0].count === 100, r[0] && r[0].count);
}

console.log('\n' + passed + '/' + (passed + failed) + ' passed');
process.exit(failed ? 1 : 0);
