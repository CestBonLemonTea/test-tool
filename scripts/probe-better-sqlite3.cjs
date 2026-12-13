'use strict';
/**
 * better-sqlite3 可行性探测（P2 · sql.js 换型的前置证据）
 *
 * 为什么需要这个脚本而不是"我记得它不行"：
 *   换型最大的未知是「原生模块能不能在 Electron 的 ABI 下跑」。此前的前提是
 *   「better-sqlite3 要 node-gyp 重编译 → 需要 VS 工具链 → 这台机器没有」。
 *   但 v13 起它用 N-API（ABI 稳定），预编译二进制可能直接可用。
 *
 * 这个脚本做三件事（不依赖仓库依赖，自己找已安装的 better-sqlite3）：
 *   1. 纯 Node 下开库、建表、读写；
 *   2. 打印 Electron 的 ABI，和纯 Node 的 ABI 对比；
 *   3. 提示怎么在 Electron 里复验（--electron 时需要用户手动跑 electron）。
 *
 * 用法：
 *   node scripts/probe-better-sqlite3.cjs              纯 Node 探测
 *   node scripts/probe-better-sqlite3.cjs --electron   同时打印 Electron 侧命令
 *
 * 退出码：0 = 可用；1 = 不可用（会打印具体缺什么）。
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');

const candidates = [
  path.join(ROOT, 'node_modules', 'better-sqlite3'),
  'D:/AI_Workspace/_scratch/bs3probe/node_modules/better-sqlite3'
];

function findPackage() {
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'package.json'))) return c;
    } catch (e) {
      /* 忽略 */
    }
  }
  return '';
}

function main() {
  console.log('=== better-sqlite3 可行性探测 ===');
  console.log('node ABI:', process.versions.modules, ' electron:', process.versions.electron || '(不是 Electron)');

  const pkgDir = findPackage();
  if (!pkgDir) {
    console.log('✗ 没找到 better-sqlite3（先在临时目录 npm install better-sqlite3 再回来跑）');
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  console.log('找到:', pkgDir);
  console.log('版本:', pkg.version);

  let Database;
  try {
    Database = require(pkgDir);
  } catch (e) {
    console.log('✗ require 失败:', String(e && e.message).split('\n')[0]);
    process.exit(1);
  }

  /* 真开一个库：绑定是懒加载的，只有这一步才会暴露 ABI 不匹配 */
  try {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t(id TEXT PRIMARY KEY, v INTEGER)');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('a', 42);
    const row = db.prepare('SELECT v FROM t WHERE id = ?').get('a');
    console.log('✓ 绑定可用，读写正常:', JSON.stringify(row));
    db.close();
  } catch (e) {
    console.log('✗ 绑定加载/执行失败:', String(e && e.message).split('\n')[0]);
    console.log('  → 需要在目标 ABI 上 rebuild（npm rebuild better-sqlite3 --runtime=electron --target=45）');
    process.exit(1);
  }

  if (process.argv.includes('--electron')) {
    console.log('\n在 Electron 里复验（把 <probe.cjs> 换成任意会真开库的脚本）：');
    console.log('  node_modules\\.bin\\electron.cmd <probe.cjs>');
    console.log('  Electron 的 ABI 与 Node 不同；N-API 模块能跨 ABI，老式 node-gyp 模块不能。');
  }

  console.log('\n结论：原生绑定在 ABI', process.versions.modules, '下可用。');
  process.exit(0);
}

main();
