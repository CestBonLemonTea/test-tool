'use strict';
/**
 * clean-release.cjs —— 发版后清理旧产物，**只保留最新一版**（2026-11-26 用户定的规矩）
 *
 * 规则原文：
 *   每次推送完成后，删除旧版产物，只保留最新一版。
 *
 * v1.12.0 起（2026-12-21）：**不再靠人记** —— `scripts/release.cjs` 真发成功（3 个附件都上传 OK）
 * 后会自动调用本文件的 `cleanRelease({ root, keep: VERSION })`；`--check` / `--verify` / `--note`
 * 与上传失败时都不会清理。手动清理仍可用：
 *   npm run clean:release            # 真删
 *   npm run clean:release -- --dry-run
 *
 * 保留什么（白名单，宁多留不误删）：
 *   · 最新版本的 `test-tool-Setup-<ver>-x64.exe` 与 `.blockmap`
 *   · 最新版本的 `test-tool-docs-<ver>.zip`
 *   · `latest.yml`（应用内更新用，**永远不能删**）
 *   · `builder-debug.yml` / `builder-effective-config.yaml`（electron-builder 自己的诊断文件，很小）
 *
 * 删什么：
 *   · 其它版本的 `test-tool-Setup-*` / `test-tool-docs-*` / 其 blockmap
 *   · **旧打包日志** `pack-*.log`：只留最新一份（排查刚那次打包用）。v0.89.5 起
 *   · **`win-unpacked/` 目录**（345 MB 左右）：打包中间产物，asar 验证完就没用了。v0.89.5 起
 *     注意：删了它之后 `verify:asar` 会回退出码 2（无法验证）—— 那是「重新打包后再验」的意思，
 *     不是失败。想留着就加 `--keep-unpacked`。
 *
 * 版本号来源优先级：
 *   1. `--keep <ver>` 显式指定（release.cjs 自动清理时传当前 package.json 的版本）
 *   2. package.json 的 version（最可信：打的就是这一版）
 *   3. `latest.yml` 里的 version
 *
 * 用法：
 *   node scripts/clean-release.cjs                 # 真删
 *   node scripts/clean-release.cjs --dry-run       # 只报告，不删
 *   node scripts/clean-release.cjs --keep-unpacked # 保留 win-unpacked（想再跑一次 verify:asar 时）
 *
 * 安全：只动 `release/` 里的**产物文件**、`pack-*.log`、以及 `win-unpacked/` 这一个目录；
 * 其它文件、其它目录一律不碰。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/** 永远保留的文件名（不分版本） */
const ALWAYS_KEEP = new Set(['latest.yml', 'builder-debug.yml', 'builder-effective-config.yaml']);

/** 产物文件名模式（只有这两种会被当作「可清理」） */
const ARTIFACT_RE = /^test-tool-(Setup-[\w.\-]+-x64\.exe(?:\.blockmap)?|docs-[\d.]+\.zip)$/i;

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? String(argv[i + 1]).replace(/^v/, '') : '';
}

function keepVersion(root = ROOT, relDir = path.join(root, 'release')) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.version) return String(pkg.version);
  } catch (e) {
    /* 落到 latest.yml */
  }
  try {
    const yml = fs.readFileSync(path.join(relDir, 'latest.yml'), 'utf8');
    const m = /^version:\s*(\S+)/m.exec(yml);
    if (m) return m[1];
  } catch (e) {
    /* 什么都没有 */
  }
  return '';
}

/** 这个文件名属于哪个版本（认不出返回空串） */
function versionOf(name) {
  let m = /^test-tool-Setup-([\d.]+)-x64\.exe(?:\.blockmap)?$/i.exec(name);
  if (m) return m[1];
  m = /^test-tool-docs-([\d.]+)\.zip$/i.exec(name);
  if (m) return m[1];
  return '';
}

/**
 * 清理旧产物（可编程调用，release.cjs 发版成功后自动调它）。
 *
 * @param {object} [opts]
 * @param {string} [opts.root]         仓库根（默认本脚本上一级）
 * @param {string} [opts.relDir]       release 目录（默认 <root>/release；测试可传临时目录）
 * @param {string} [opts.keep]         保留哪个版本（默认读 package.json → latest.yml）
 * @param {boolean} [opts.dryRun]      只报告不删
 * @param {boolean} [opts.keepUnpacked] 保留 win-unpacked/
 * @param {(msg: string) => void} [opts.log]
 * @param {(msg: string) => void} [opts.error]
 * @returns {{ ok: boolean, keep: string, dryRun: boolean, skipped: boolean, kept: string[], removed: string[], ignored: string[], failed: string[], leftovers: string[], warnings: string[], bytes: number, error: string }}
 */
function cleanRelease(opts = {}) {
  const root = opts.root || ROOT;
  const relDir = opts.relDir || path.join(root, 'release');
  const dryRun = opts.dryRun === true;
  const keepUnpacked = opts.keepUnpacked === true;
  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const error = typeof opts.error === 'function' ? opts.error : console.error;
  const keep = String(opts.keep || keepVersion(root, relDir) || '').replace(/^v/, '');

  const result = {
    ok: false,
    keep,
    dryRun,
    skipped: false,
    kept: [],
    removed: [],
    ignored: [],
    failed: [],
    leftovers: [],
    warnings: [],
    bytes: 0,
    error: ''
  };

  if (!fs.existsSync(relDir)) {
    log('没有 release/ 目录，跳过。');
    result.ok = true;
    result.skipped = true;
    return result;
  }
  if (!keep) {
    const msg = '认不出版本号（package.json / latest.yml 都没有），为避免误删，本次不清理。';
    error(msg);
    result.error = msg;
    return result;
  }

  const files = fs.readdirSync(relDir).filter((n) => {
    try {
      return fs.statSync(path.join(relDir, n)).isFile();
    } catch (e) {
      return false;
    }
  });

  const keepList = [];
  const dropList = [];
  const ignored = [];

  // 打包日志：按时间倒序，只留最新一份
  const logFiles = files
    .filter((n) => /^pack-.*\.log$/i.test(n))
    .map((n) => {
      let at = 0;
      try {
        at = fs.statSync(path.join(relDir, n)).mtimeMs;
      } catch (e) {
        /* ignore */
      }
      return { name: n, at };
    })
    .sort((a, b) => b.at - a.at);
  const keepLog = logFiles.length ? logFiles[0].name : '';

  for (const name of files) {
    if (ALWAYS_KEEP.has(name)) {
      keepList.push(name);
      continue;
    }
    if (/^pack-.*\.log$/i.test(name)) {
      if (name === keepLog) keepList.push(name);
      else dropList.push({ name, ver: '旧打包日志' });
      continue;
    }
    if (!ARTIFACT_RE.test(name)) {
      ignored.push(name);
      continue;
    }
    const ver = versionOf(name);
    if (!ver) {
      ignored.push(name);
      continue;
    }
    if (ver === keep) keepList.push(name);
    else dropList.push({ name, ver });
  }

  /*
   * win-unpacked：electron-builder 的中间产物（约 345 MB）。
   * 留着的唯一用途是再跑一次 `verify:asar`；发完版就没必要了。
   * 但**只认这一个名字**，别的目录一律不碰。
   */
  let unpackedDir = '';
  const unpackedPath = path.join(relDir, 'win-unpacked');
  try {
    if (!keepUnpacked && fs.statSync(unpackedPath).isDirectory()) unpackedDir = unpackedPath;
  } catch (e) {
    /* 没有就没有 */
  }

  log('保留版本：' + keep);
  log('');
  log('保留：');
  for (const n of keepList) log('  · ' + n);
  if (unpackedDir) log('  （win-unpacked/ 会删；想留着跑 verify:asar 就加 --keep-unpacked）');
  else if (keepUnpacked) log('  （--keep-unpacked：win-unpacked/ 保留）');
  if (ignored.length) {
    log('');
    log('不认识、不动：');
    for (const n of ignored) log('  ? ' + n);
  }

  result.kept = keepList;
  result.ignored = ignored;

  if (!dropList.length && !unpackedDir) {
    log('');
    log('没有旧产物需要清理。');
    result.ok = true;
    return result;
  }

  log('');
  log((dryRun ? '[dry-run] 将删除 ' : '删除 ') + dropList.length + ' 个旧产物：');
  let bytes = 0;
  for (const { name, ver } of dropList) {
    const full = path.join(relDir, name);
    let size = 0;
    try {
      size = fs.statSync(full).size;
    } catch (e) {
      size = 0;
    }
    bytes += size;
    if (!dryRun) {
      try {
        fs.unlinkSync(full);
      } catch (e) {
        const msg = '  删除失败 ' + name + '：' + String((e && e.message) || e);
        error(msg);
        result.failed.push(name);
        continue;
      }
    }
    result.removed.push(name);
    log('  - ' + (ver.charAt(0) === 'v' ? ver : (ver === '旧打包日志' ? '' : 'v' + ver)) + '  ' + name + '  ' + (size / 1024 / 1024).toFixed(1) + ' MB');
  }

  /*
   * win-unpacked：递归算一下体积再删（它是目录，上面那套按文件大小的口径管不到）。
   *
   * 为什么逐个文件删、删不掉就跳过（2026-12-21 实测）：
   *   DSH 宿主进程会拿着 release\win-unpacked\resources\app.asar（约 39 MB），
   *   直接 fs.rmSync(recursive) 会在第一个被占文件上抛 EBUSY 并停下，留下 297 MB 的其余文件。
   *   这里改成「能删的全删，被占的记进 leftovers / warnings」——发版本身已经成功，
   *   不能因为宿主占着一个中间产物就把发版判失败；宿主退出后再跑一次 clean-release 即可清干净。
   */
  if (unpackedDir) {
    let dirBytes = 0;
    let leftoverBytes = 0;
    const walkRemove = (d) => {
      let entries = [];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) {
          walkRemove(full);
          try {
            fs.rmdirSync(full);
          } catch (err) {
            /* 目录里还有被占文件，留着 */
          }
          continue;
        }
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch (err) {
          /* ignore */
        }
        dirBytes += size;
        if (dryRun) continue;
        try {
          fs.unlinkSync(full);
        } catch (err) {
          leftoverBytes += size;
          result.leftovers.push(path.relative(relDir, full).replace(/\\/g, '/'));
        }
      }
    };
    walkRemove(unpackedDir);
    if (dryRun) {
      bytes += dirBytes;
      result.removed.push('win-unpacked/');
    } else {
      bytes += dirBytes - leftoverBytes;
      try {
        fs.rmdirSync(unpackedDir);
        result.removed.push('win-unpacked/');
      } catch (e) {
        /* 还有被占文件，目录留着 */
      }
      if (result.leftovers.length) {
        const msg = 'win-unpacked/ 有 ' + result.leftovers.length + ' 个文件被占用删不掉（' + result.leftovers.slice(0, 3).join('、') + (result.leftovers.length > 3 ? '…' : '') + '，约 ' + (leftoverBytes / 1024 / 1024).toFixed(1) + ' MB）；已删掉其余文件，关闭占用进程后可重跑 npm run clean:release 清掉剩余';
        result.warnings.push(msg);
        error('  ' + msg);
      }
    }
    log('  - win-unpacked/（打包中间产物）  ' + ((dryRun ? dirBytes : dirBytes - leftoverBytes) / 1024 / 1024).toFixed(1) + ' MB' + (result.leftovers.length ? '（另有 ' + (leftoverBytes / 1024 / 1024).toFixed(1) + ' MB 被占用未删）' : ''));
  }

  result.bytes = bytes;
  result.ok = result.failed.length === 0;
  if (!result.ok) {
    result.error = '有 ' + result.failed.length + ' 项删不掉：' + result.failed.join('、');
    error(result.error);
  }
  log('');
  log((dryRun ? '将释放 ' : '已释放 ') + (bytes / 1024 / 1024).toFixed(1) + ' MB');
  return result;
}

function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run');
  const keepUnpacked = argv.includes('--keep-unpacked');
  const keepArg = argValue(argv, '--keep');
  const r = cleanRelease({ keep: keepArg || undefined, dryRun, keepUnpacked });
  return r.ok ? 0 : 1;
}

if (require.main === module) process.exit(main());

module.exports = { cleanRelease, keepVersion, versionOf, ALWAYS_KEEP, ARTIFACT_RE };
