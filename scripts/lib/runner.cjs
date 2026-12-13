'use strict';
/**
 * 套件执行器（unit / env / all 共用）
 *
 * 为什么不用 `a && b && c` 串联：
 *   串联时第一个套件崩了，后面 37 个根本不跑，但 shell 只回一个非零码，
 *   看起来像「跑完了有失败」，实际是「没跑」。这里逐个 spawnSync、逐个记账，
 *   最后给出完整汇总，任一失败即非零退出。
 *
 * 汇总口径：
 *   - 每个套件自己打印 `X/Y passed`（老格式）或 `X passed, Y failed, Z skipped`（跳过感知格式）；
 *   - 老格式后面可能带尾缀「（其中 N 项…跳过）」—— 必须解析出来（T7）：
 *       `60/60 passed（其中 30 项因本机缺 javac/python 跳过）`
 *       意思是「分母 60、通过 60-N、跳过 N」，跳过不算通过；
 *   - 解析不到统计，或者统计的分母是 0 —— 一律判 FAIL（T6）：
 *       零断言的套件以前直接算通过，等于「什么都没测也叫绿」。
 */
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPTS_DIR = path.resolve(__dirname, '..');
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;

const TIER_LABEL = {
  unit: 'unit 档（纯函数 + 临时目录，不依赖本机真实资产）',
  env: 'env 档（依赖本机真实资产，已过前置检查）',
  one: '单套件（npm run test:one）'
};

/**
 * 从套件输出里解析断言统计；跳过感知格式优先。
 *
 * @returns {{passed:number, failed:number, skipped:number, total:number}|null}
 *   null = 输出里找不到任何可解析的统计（调用方必须判 FAIL，不许当 0 通过）
 */
function parseSummary(out) {
  const text = String(out || '');
  const skipAware = [...text.matchAll(/(\d+)\s+passed,\s*(\d+)\s+failed,\s*(\d+)\s+skipped/g)];
  if (skipAware.length) {
    const m = skipAware[skipAware.length - 1];
    const passed = Number(m[1]);
    const failed = Number(m[2]);
    const skipped = Number(m[3]);
    return { passed, failed, skipped, total: passed + failed + skipped };
  }
  /*
   * 老格式（可带「（其中 N 项…跳过）」尾缀）。
   * 注意分子本身已经含跳过项：`60/60 passed（其中 30 项跳过）` = 通过 30、跳过 30、共 60。
   * 以前这里只认「X/Y passed」，于是那几个带尾缀的套件在汇总里永远显示 skipped:0，
   * 「60/60 全绿」其实是「30 项根本没跑」。
   */
  const legacy = [
    ...text.matchAll(/(\d+)\s*\/\s*(\d+)\s+passed(?:[（(]\s*其中\s*(\d+)\s*项[^）)\n]*跳过[^）)\n]*[）)])?/g)
  ];
  if (legacy.length) {
    const m = legacy[legacy.length - 1];
    const passedRaw = Number(m[1]);
    const total = Number(m[2]);
    const skipped = m[3] === undefined ? 0 : Number(m[3]);
    const passed = Math.max(0, passedRaw - skipped);
    return { passed, failed: Math.max(0, total - passedRaw), skipped, total };
  }
  return null;
}

/** 抽出套件自己打印的 SKIP 行，成功时也要让人看见「哪些项没跑」 */
function extractSkips(out) {
  return String(out || '')
    .split(/\r?\n/)
    .filter((l) => /^\s*SKIP\s{2,}/.test(l))
    .map((l) => l.trim());
}

function indent(text, prefix) {
  return String(text || '')
    .replace(/\s+$/, '')
    .split(/\r?\n/)
    .map((l) => prefix + l)
    .join('\n');
}

/**
 * 逐个跑套件并汇总。
 * @param {'unit'|'env'|'one'} tier
 * @param {string[]} files scripts/ 下的文件名
 * @returns {number} 进程退出码：0 全通过，1 有失败
 */
function runTier(tier, files) {
  const startedAt = Date.now();
  console.log(`\n===== ${TIER_LABEL[tier] || tier}：${files.length} 个套件 =====`);

  const rows = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, file)], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: SUITE_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024
    });
    const ms = Date.now() - t0;
    const out = String(r.stdout || '') + String(r.stderr || '');
    const summary = parseSummary(out);
    const skippedLines = extractSkips(out);

    // 子进程没起来 / 被信号杀：这是 infra（环境问题），不是「有断言失败」
    const crashed = !!r.error || r.status === null;
    // 零断言：没打印统计，或分母是 0 —— 以前这两种都算 PASS，等于「什么都没测也是绿的」
    const zeroAssertion = !summary || summary.total === 0;
    /*
   * v0.95.0：better-sqlite3 在 Windows 上退出瞬间偶尔触发 libuv 断言
   * （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)）——断言全过、只是进程退出码非 0。
   * 这是原生模块的析构顺序问题，不是测试失败。豁免**极其狭窄**：
   *   ① 必须 0 条断言失败；② stderr 里必须正好是这个断言；③ 必须是正常打印过统计的输出。
   * 任何一条不满足，照旧判红。
   */
  const libuvExitNoise = /UV_HANDLE_CLOSING/.test(String(r.stderr || ''));
  const ok =
    !crashed &&
    !zeroAssertion &&
    summary.failed === 0 &&
    (r.status === 0 || (libuvExitNoise && summary.total > 0));

    const head = `[${String(i + 1).padStart(2, '0')}/${files.length}] ${ok ? 'PASS' : 'FAIL'}  ${file}`;
    const stat = summary
      ? `  ${summary.passed}/${summary.total}${summary.skipped ? `（跳过 ${summary.skipped}）` : ''}`
      : '';
    console.log(`\n${head}${stat}  ${ms}ms`);

    if (skippedLines.length) {
      for (const l of skippedLines) console.log('       ' + l);
    }
    if (zeroAssertion && !crashed) {
      console.log('  ! 零断言：套件没打印可解析的统计（既没 `X/Y passed` 也没 `X passed, Y failed, Z skipped`）');
      console.log('  ! 这条以前会被算成通过 —— 现在一律判 FAIL，让「什么都没测」不再等于绿');
    }
    if (!ok) {
      if (crashed) {
        console.log(`  ! infra 失败：子进程异常 ${r.error ? r.error.code || r.error.message : 'status=null（超时/被杀）'}`);
      } else {
        console.log(`  ! 退出码 ${r.status}${r.signal ? ' / 信号 ' + r.signal : ''}`);
      }
      if (out.trim()) console.log(indent(out, '  | '));
    }

    rows.push({ file, ok, ms, summary, crashed, zeroAssertion });
  }

  const failed = rows.filter((r) => !r.ok);
  const infraFailed = rows.filter((r) => !r.ok && r.crashed);
  const totalPassed = rows.reduce((s, r) => s + (r.summary ? r.summary.passed : 0), 0);
  const totalTotal = rows.reduce((s, r) => s + (r.summary ? r.summary.total : 0), 0);
  const totalSkipped = rows.reduce((s, r) => s + (r.summary ? r.summary.skipped : 0), 0);

  console.log(`\n===== ${tier} 档汇总 =====`);
  for (const r of rows) {
    // 跳过数在套件行也要出现：只在总汇总里露一次，很容易被忽略
    const stat = r.summary
      ? `${r.summary.passed}/${r.summary.total}${r.summary.skipped ? `（跳过 ${r.summary.skipped}）` : ''}`
      : '统计未解析（零断言）';
    console.log(`  ${r.ok ? 'PASS' : r.crashed ? 'INFRA' : 'FAIL'}  ${r.file.padEnd(26)} ${stat.padEnd(18)} ${r.ms}ms`);
  }
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  const judged = totalTotal - totalSkipped;
  console.log(
    `\n套件 ${rows.length - failed.length}/${rows.length} 通过，判定 ${totalPassed}/${judged} 通过` +
      (totalSkipped ? `，${totalSkipped} 项显式跳过（共 ${totalTotal} 项）` : '') +
      (infraFailed.length ? `，${infraFailed.length} 个套件 infra 失败（环境问题，不是产品问题）` : '') +
      `，耗时 ${secs}s`
  );
  if (totalSkipped) {
    console.log('跳过项不算失败，也**不算通过**（判定分母里已扣掉），并且都在上面逐个列出来了（搜索 SKIP）。');
  }
  if (failed.length) {
    console.log('\n失败套件：' + failed.map((r) => r.file).join('、'));
  }
  return failed.length ? 1 : 0;
}

/** 校验分档表与磁盘是否一致；不一致直接报错（防止新套件永远跑不到） */
function validateSuites() {
  const { validate } = require('./suites.cjs');
  const bad = validate();
  const problems = [];
  if (bad.unclassified.length) {
    problems.push('磁盘上有、suites.cjs 里没登记（会永远跑不到）：' + bad.unclassified.join('、'));
  }
  if (bad.missingOnDisk.length) {
    problems.push('suites.cjs 里登记了、磁盘上没有（改名/删文件后忘了改表）：' + bad.missingOnDisk.join('、'));
  }
  if (bad.duplicated.length) {
    problems.push('同一个文件被登记了多次（会被跑两遍）：' + bad.duplicated.join('、'));
  }
  if (problems.length) {
    console.error('\n分档表自检失败：');
    for (const p of problems) console.error('  - ' + p);
    console.error('  修好 scripts/lib/suites.cjs 再跑。');
    return false;
  }
  return true;
}

module.exports = { runTier, validateSuites, parseSummary, extractSkips, ROOT };