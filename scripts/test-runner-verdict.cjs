'use strict';
/**
 * 判分器自测（P1-11）
 *
 * 为什么必须测它：`scripts/lib/runner.cjs` 决定 109 个套件是绿是红。
 * 它把输出解析错了（比如把「其中 N 项跳过」当成通过、或分母算错），
 * 结果就是「全是假绿」——而在此之前它零测试覆盖。
 *
 * 这里全是纯函数测试：喂真实出现过的输出串，验判分结果。
 * 不读源码文本、不依赖磁盘内容（validateSuites 只做登记表与磁盘的双向对账）。
 */
const path = require('path');
const runner = require(path.join(__dirname, '..', 'scripts', 'lib', 'runner.cjs'));
const { parseSummary, extractSkips, validateSuites } = runner;

const results = [];
const check = (name, ok, extra) =>
  results.push({ name, ok: !!ok, extra: ok ? '' : extra === undefined ? '' : String(extra) });

/* ---------- 一、老格式：X/Y passed ---------- */
{
  const r = parseSummary('===== 某套件 =====\n  PASS  a\n  PASS  b\n\n2/2 passed\n');
  check('老格式 2/2 → passed 2 / failed 0 / total 2', r && r.passed === 2 && r.failed === 0 && r.total === 2, JSON.stringify(r));
}
{
  const r = parseSummary('10/12 passed\n');
  check('老格式 10/12 → failed 2（不是 0）', r && r.passed === 10 && r.failed === 2 && r.total === 12, JSON.stringify(r));
}

/* ---------- 二、老格式 + 「其中 N 项跳过」尾缀 ---------- */
{
  /*
   * 历史真坑：`60/60 passed（其中 30 项跳过）` = 跑完 60 项、其中 30 项跳过，
   * 不是「60 项全通过」。以前只认 X/Y，skipped 永远 0 —— 假绿。
   */
  const r = parseSummary('60/60 passed（其中 30 项跳过：缺环境变量）\n');
  check('带跳过尾缀 → passed 30 / skipped 30', r && r.passed === 30 && r.skipped === 30, JSON.stringify(r));
  check('带跳过尾缀 → total 仍是 60（分母不缩）', r && r.total === 60, JSON.stringify(r));
}

/* ---------- 三、新格式：X passed, Y failed, Z skipped ---------- */
{
  const r = parseSummary('5 passed, 1 failed, 2 skipped\n');
  check('新格式三项都读对', r && r.passed === 5 && r.failed === 1 && r.skipped === 2 && r.total === 8, JSON.stringify(r));
}

/* ---------- 四、坏输入：解析不出统计行时返回 null ---------- */
{
  const r = parseSummary('');
  check('空输出 → null（调用方据此判「零断言」为红）', r === null, JSON.stringify(r));
}
{
  const r = parseSummary('脚本崩了：TypeError: x is not a function');
  check('崩溃输出（无统计行）→ null', r === null, JSON.stringify(r));
}

/* ---------- 五、多次打印时取最后一条 ---------- */
{
  const r = parseSummary('1/1 passed\n中间日志\n7/9 passed\n');
  check('出现多次统计行时取最后一条', r && r.passed === 7 && r.failed === 2, JSON.stringify(r));
}

/* ---------- 六、extractSkips：跳过项必须能点名 ---------- */
{
  const out = '  SKIP  缺 JMETER_HOME  → 跳过\n  SKIP  没有 allure 目录  → 跳过\n  PASS  ok\n';
  const skips = extractSkips(out);
  check('extractSkips 抓得到 SKIP 行', Array.isArray(skips) && skips.length === 2, JSON.stringify(skips));
}
{
  const skips = extractSkips('全绿，没有跳过\n');
  check('没有跳过时返回空数组', Array.isArray(skips) && skips.length === 0, JSON.stringify(skips));
}

/* ---------- 七、validateSuites：登记表与磁盘双向对账（真跑）---------- */
{
  /*
   * 返回 boolean：true = 磁盘与 suites.cjs 双向一致。
   * 磁盘上多一个没登记的套件（永远跑不到）、或登记了不存在的文件（每次跑都报错），都会让它变 false。
   */
  check('validateSuites() 通过（磁盘与 suites.cjs 双向一致）', validateSuites() === true, '分档表自检失败，见 stderr');
}

const failed = results.filter((r) => !r.ok);
console.log('===== 判分器自测（runner 纯函数）=====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
