'use strict';
/**
 * clean-release.cjs —— 发版后清理旧产物，**只保留最新一版**（2026-11-26 用户定的规矩）
 *
 * 规则原文：
 *   每次推送完成后，删除旧版产物，只保留最新一版。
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
 *   1. `--keep <ver>` 显式指定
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
const REL_DIR = path.join(ROOT, 'release');

/** 永远保留的文件名（不分版本） */
const ALWAYS_KEEP = new Set(['latest.yml', 'builder-debug.yml', 'builder-effective-config.yaml']);

/** 产物文件名模式（只有这两种会被当作「可清理」） */
const ARTIFACT_RE = /^test-tool-(Setup-[\w.\-]+-x64\.exe(?:\.blockmap)?|docs-[\d.]+\.zip)$/i;

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? String(process.argv[i + 1]).replace(/^v/, '') : '';
}

function keepVersion() {
  const explicit = argValue('--keep');
  if (explicit) return explicit;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (pkg.version) return String(pkg.version);
  } catch (e) {
    /* 落到 latest.yml */
  }
  try {
    const yml = fs.readFileSync(path.join(REL_DIR, 'latest.yml'), 'utf8');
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

function main() {
  const dryRun = process.argv.indexOf('--dry-run') >= 0;
  const keep = keepVersion();

  if (!fs.existsSync(REL_DIR)) {
    console.log('没有 release/ 目录，跳过。');
    return 0;
  }
  if (!keep) {
    console.error('认不出版本号（package.json / latest.yml 都没有），为避免误删，本次不清理。');
    return 1;
  }

  const files = fs.readdirSync(REL_DIR).filter((n) => {
    try {
      return fs.statSync(path.join(REL_DIR, n)).isFile();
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
        at = fs.statSync(path.join(REL_DIR, n)).mtimeMs;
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
  const keepUnpacked = process.argv.indexOf('--keep-unpacked') >= 0;
  let unpackedDir = '';
  const unpackedPath = path.join(REL_DIR, 'win-unpacked');
  try {
    if (!keepUnpacked && fs.statSync(unpackedPath).isDirectory()) unpackedDir = unpackedPath;
  } catch (e) {
    /* 没有就没有 */
  }

  console.log('保留版本：' + keep);
  console.log('');
  console.log('保留：');
  for (const n of keepList) console.log('  · ' + n);
  if (unpackedDir) console.log('  （win-unpacked/ 会删；想留着跑 verify:asar 就加 --keep-unpacked）');
  else if (keepUnpacked) console.log('  （--keep-unpacked：win-unpacked/ 保留）');
  if (ignored.length) {
    console.log('');
    console.log('不认识、不动：');
    for (const n of ignored) console.log('  ? ' + n);
  }
  if (!dropList.length && !unpackedDir) {
    console.log('');
    console.log('没有旧产物需要清理。');
    return 0;
  }

  console.log('');
  console.log((dryRun ? '[dry-run] 将删除 ' : '删除 ') + dropList.length + ' 个旧产物：');
  let bytes = 0;
  for (const { name, ver } of dropList) {
    const full = path.join(REL_DIR, name);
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
        console.error('  删除失败 ' + name + '：' + String((e && e.message) || e));
        continue;
      }
    }
    console.log('  - ' + (ver.charAt(0) === 'v' ? ver : (ver === '旧打包日志' ? '' : 'v' + ver)) + '  ' + name + '  ' + (size / 1024 / 1024).toFixed(1) + ' MB');
  }

  /* win-unpacked：递归算一下体积再删（它是目录，上面那套按文件大小的口径管不到） */
  if (unpackedDir) {
    let dirBytes = 0;
    try {
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full);
          else {
            try {
              dirBytes += fs.statSync(full).size;
            } catch (err) {
              /* ignore */
            }
          }
        }
      };
      walk(unpackedDir);
    } catch (e) {
      /* ignore */
    }
    bytes += dirBytes;
    if (!dryRun) {
      try {
        fs.rmSync(unpackedDir, { recursive: true, force: true });
      } catch (e) {
        console.error('  删除失败 win-unpacked/：' + String((e && e.message) || e));
      }
    }
    console.log('  - win-unpacked/（打包中间产物）  ' + (dirBytes / 1024 / 1024).toFixed(1) + ' MB');
  }

  console.log('');
  console.log((dryRun ? '将释放 ' : '已释放 ') + (bytes / 1024 / 1024).toFixed(1) + ' MB');
  return 0;
}

process.exit(main());
