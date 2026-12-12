'use strict';
/**
 * audit-suites.cjs —— 测试套件体检（只读，不改任何东西）
 *
 * 为什么要这个工具：
 *   断言数量只增不减是常态（这轮之前 10284 项），但「堆」有两种完全不同的性质：
 *     · 有意义的增长 —— 新功能带来新契约；
 *     · 纯粹的重复 —— 同一份共享模块被四五个页面套件各验一遍，
 *       或者同一句话在一个套件里写了两三遍。
 *   第二种会稀释信号：真出问题时淹没在几千条 PASS 里，看着更「安全」而已。
 *
 * 它会报三样：
 *   1. 规模：套件数 / 断言数 / 各自最大的几个套件
 *   2. 跨套件重复：同一句断言的标题出现在 2 个以上套件（强重复信号）
 *   3. 套件内近重复：同一套件里标题归一化后撞车（**有误报**：HTTP 500/502 这类
 *      把数字抹平后会撞，得看原文再决定，不许照着名单乱删）
 *
 * 用法：
 *   npm run audit:suites
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'scripts');

/** 从源码里抠出 check('标题', ...) 的第一个参数（支持单引号 / 双引号 / 模板串） */
function extractChecks(src) {
  const names = [];
  const re = /\bcheck\(\s*(?:'([^']*)'|`([^`]*)`|"([^"]*)")/g;
  let m;
  while ((m = re.exec(src))) names.push(m[1] || m[2] || m[3] || '');
  return names;
}

/** 标题归一化：抹掉空白、括号里的补充说明、以及数字（用于找出「同一句话」） */
function normalize(name) {
  return String(name)
    .replace(/\s+/g, '')
    .replace(/[（(].*?[)）]/g, '')
    .replace(/[\d.]+/g, '#');
}

function main() {
  const files = fs
    .readdirSync(DIR)
    .filter((f) => /^test-.*\.cjs$/.test(f))
    .filter((f) => f !== 'test-preflight.cjs' && f !== 'test-selfcheck.cjs')
    .sort();

  const perSuite = [];
  const byKey = new Map();

  for (const f of files) {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    const names = extractChecks(src);
    perSuite.push({ suite: f, count: names.length, kb: Math.round(src.length / 1024) });
    for (const n of names) {
      const k = normalize(n);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push({ suite: f, raw: n });
    }
  }

  const cross = [];
  for (const [key, list] of byKey) {
    const suites = [...new Set(list.map((x) => x.suite))];
    if (suites.length > 1) cross.push({ key, suites, raw: list[0].raw });
  }
  cross.sort((a, b) => b.suites.length - a.suites.length);

  const intra = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    const seen = new Map();
    for (const n of extractChecks(src)) {
      const k = normalize(n);
      if (!seen.has(k)) seen.set(k, []);
      seen.get(k).push(n);
    }
    for (const [k, list] of seen) if (list.length > 1) intra.push({ suite: f, key: k, count: list.length });
  }

  const total = perSuite.reduce((s, x) => s + x.count, 0);
  console.log('=== 规模 ===');
  console.log('套件 ' + files.length + ' 个 / 具名断言 ' + total + ' 条');
  console.log('');
  console.log('=== 最大的 10 个套件 ===');
  perSuite
    .slice()
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
    .forEach((x) => console.log('  ' + String(x.count).padStart(4) + '  ' + x.suite + '  (' + x.kb + 'KB)'));
  console.log('');
  console.log('=== 跨套件重复（同一句断言写在多个套件里）===');
  console.log('  共 ' + cross.length + ' 组；前 15 组：');
  cross.slice(0, 15).forEach((c) => console.log('  · ' + c.suites.length + ' 个套件  ' + c.raw.slice(0, 56)));
  console.log('');
  console.log('=== 套件内近重复（有误报：数字被抹平会撞，看原文再决定）===');
  console.log('  共 ' + intra.length + ' 处');
  intra.slice(0, 10).forEach((d) => console.log('  · ' + d.suite + ' ×' + d.count + '  ' + d.key.slice(0, 44)));
  return 0;
}

process.exit(main());
