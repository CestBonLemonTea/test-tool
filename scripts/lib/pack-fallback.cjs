#!/usr/bin/env node
/**
 * pack-fallback.cjs —— electron-builder 撞上「输出目录被占用」时的自动降级。
 *
 * 为什么需要它（真踩过两次，v0.76.3 / v0.76.4）：
 *   electron-builder 打 nsis 时会先清空 release\win-unpacked 再重新写。
 *   如果那里面的 resources\app.asar 正被别的进程拿着，它就死在
 *
 *     ⨯ EBUSY: resource busy or locked, unlink '...\release\win-unpacked\resources\app.asar'
 *
 *   而且**不是残留的旧版进程**：用 Restart Manager 查，持有者就是当前会话的宿主
 *   （实测 DeepSeek Harness 主进程）。它拿着文件时只允许「读写」，不允许「删 / 改名」，
 *   所以 electron-builder 的 unlink 一定失败，regardless of 代码对不对。
 *
 * 降级做法（三步，每一步都可验证，不掩盖真实失败）：
 *   1) 换到**工作区外**的临时目录重新跑 electron-builder —— 宿主只咬工作区里见过的 asar，
 *      换个它没见过的新路径就不会被占；
 *   2) 把临时产物搬回 release\win-unpacked：
 *      没被占的文件直接覆盖，被占的文件用「按字节就地写」而不是「删了再建」；
 *   3) 再跑 verify:asar（27 项，含「安装包 = 当前源码」的 sha512 逐字节比对）。
 *
 * 重要的边界：
 *   · 只在日志里确实出现 EBUSY/unlink 时才被调用（pack.ps1 判断），
 *     测试失败、类型错误、缺依赖这些**不会**走到这里 —— 不允许「打包失败就换个法子凑绿」。
 *   · 搬完必须做 sha256 比对；对不上直接判失败，不继续。
 *
 * 用法（一般不手敲，pack.ps1 会调）：
 *   node scripts/lib/pack-fallback.cjs
 *   node scripts/lib/pack-fallback.cjs --target=portable   # 需要 portable 包时
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const RELEASE = path.join(ROOT, 'release');
const DEST_WIN = path.join(RELEASE, 'win-unpacked');
const DEST_RES = path.join(DEST_WIN, 'resources');

const args = process.argv.slice(2);
const targetArg = (args.find((a) => a.startsWith('--target=')) || '').split('=')[1] || 'nsis';

function log(msg) {
  console.log('[降级] ' + msg);
}

function fail(msg) {
  console.error('[降级] 失败：' + msg);
  process.exit(1);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 判断一个文件是不是被别的进程咬住了。
 *
 * 不能用「独占打开」来测：Node/libuv 开文件默认带 FILE_SHARE_READ|WRITE|DELETE，
 * 就算别人正拿着也照样成功，测出来永远是「没被占」。而 Windows 对「改名」这件事
 * 卡得很死 —— 文件有打开的句柄就不许改名。所以用一个**改过去再改回来**的探针，
 * 既准确又不动内容。
 */
function isLocked(file) {
  const probe = file + '.__lockprobe';
  try {
    fs.renameSync(file, probe);
  } catch (e) {
    return true;
  }
  try {
    fs.renameSync(probe, file);
  } catch (e) {
    fail('探针改名成功但改不回来，需要人工处理：' + probe);
  }
  return false;
}

/** 用「就地写」覆盖一个被占用的文件：不删、不建，只改内容。 */
function overwriteInPlace(destFile, srcFile) {
  const buf = fs.readFileSync(srcFile);
  const fd = fs.openSync(destFile, 'r+');
  try {
    fs.ftruncateSync(fd, 0);
    let off = 0;
    while (off < buf.length) {
      off += fs.writeSync(fd, buf, off, buf.length - off, off);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 递归拷贝目录，跳过指定的文件名（那些单独就地写）。 */
function copyTree(srcDir, destDir, skipNames) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      copyTree(s, d, skipNames);
      continue;
    }
    if (skipNames.has(ent.name)) continue;
    fs.copyFileSync(s, d);
  }
}

function runElectronBuilder(outDir) {
  const cli = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
  if (!fs.existsSync(cli)) fail('找不到 electron-builder：' + cli);
  const argv = ['--win', targetArg, '--x64', '--config.directories.output=' + outDir];
  log('重新构建到工作区外：' + outDir);
  log('  ' + cli + ' ' + argv.join(' '));
  const r = spawnSync(cli, argv, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) fail('electron-builder 启动失败：' + r.error.message);
  if (r.status !== 0) fail('electron-builder 退出码 ' + r.status);
}

function runVerify() {
  log('跑 verify:asar（安装包 = 当前源码）');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['run', 'verify:asar'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) fail('verify:asar 启动失败：' + r.error.message);
  if (r.status !== 0) fail('verify:asar 未通过（退出码 ' + r.status + '）—— 这次降级没有换来一个可信的安装包');
}

function main() {
  if (!fs.existsSync(DEST_WIN)) fail('release\\win-unpacked 不存在，这不该走降级（先正常跑一次）');

  /* ---- 1. 先记下哪些文件被占着（占着的那几个待会儿单独就地写） ---- */
  const locked = new Set();
  if (fs.existsSync(DEST_RES)) {
    for (const ent of fs.readdirSync(DEST_RES, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const f = path.join(DEST_RES, ent.name);
      if (isLocked(f)) {
        locked.add(ent.name);
        log('被占用：resources\\' + ent.name + '（稍后按字节就地覆盖）');
      }
    }
  }
  if (locked.size === 0) {
    log('注意：现在没探到被占用的文件。仍按降级流程走，覆盖行为与正常打包等价。');
  }

  /* ---- 2. 换到工作区外重新构建 ---- */
  const out = path.join(os.tmpdir(), 'test-tool-pack-' + Date.now());
  runElectronBuilder(out);

  const builtWin = path.join(out, 'win-unpacked');
  const builtRes = path.join(builtWin, 'resources');
  if (!fs.existsSync(builtRes)) fail('临时构建没有产出 resources 目录：' + builtRes);

  /* ---- 3. 搬回 release\win-unpacked ---- */
  log('搬回 release\\win-unpacked（跳过 ' + (locked.size || 0) + ' 个被占文件）');
  copyTree(builtWin, DEST_WIN, locked);

  for (const name of locked) {
    const src = path.join(builtRes, name);
    const dest = path.join(DEST_RES, name);
    if (!fs.existsSync(src)) {
      log('  包内没有 ' + name + '，保持原样');
      continue;
    }
    overwriteInPlace(dest, src);
    const a = sha256(src);
    const b = sha256(dest);
    if (a !== b) fail(name + ' 就地覆盖后 sha256 不一致（' + a.slice(0, 12) + ' vs ' + b.slice(0, 12) + '）');
    log('  ' + name + ' 就地覆盖完成，sha256=' + a.slice(0, 12));
  }

  /* ---- 4. 安装包 / 清单搬回 release 根 ---- */
  for (const ent of fs.readdirSync(out, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (!/\.(exe|blockmap|yml)$/i.test(ent.name)) continue;
    const src = path.join(out, ent.name);
    const dest = path.join(RELEASE, ent.name);
    fs.copyFileSync(src, dest);
    log('搬回 ' + ent.name);
  }

  /* ---- 5. 验收（红就是红，不吞） ---- */
  runVerify();

  /* ---- 6. 清临时目录（删不掉不致命） ---- */
  try {
    fs.rmSync(out, { recursive: true, force: true });
  } catch (e) {
    log('临时目录没删干净（不影响产物）：' + out);
  }

  console.log('');
  log('完成：release\\win-unpacked 与 release\\*' + targetArg + '* 都已更新，verify:asar 通过。');
  process.exit(0);
}

main();
