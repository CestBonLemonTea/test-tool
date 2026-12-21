'use strict';
/**
 * test-release-cleanup.cjs —— 发版成功后自动清理 release/ 旧产物（只保留最新一版）
 *
 * 守四块：
 *   1. clean-release.cjs 纯函数：versionOf / keepVersion 的版本识别与优先级；
 *   2. cleanRelease 在临时目录里的真实行为：
 *        · 只保留当前版本 Setup exe + blockmap + docs zip、latest.yml、builder-debug.yml / builder-effective-config.yaml、最新一份 pack-*.log；
 *        · 删掉旧版本产物、旧日志、win-unpacked/；不认识的文件不动；release/ 之外的文件不动；
 *        · --dry-run 只报告不删；--keep-unpacked 保留 win-unpacked/；--keep 显式指定优先；认不出版本时拒绝清理；
 *        · 幂等：第二次跑没有旧产物可清；
 *   3. release.cjs 接线：真发且 3 个附件都上传 OK 后才调用 cleanRelease({ root: ROOT, keep: VERSION })；
 *      --check / --verify / --note 与上传失败路径不清理；清理失败返回非 0 并提示手动重跑；
 *   4. package.json 暴露 clean:release / clean:release:dry 手动入口。
 *
 * 跑法：node scripts/test-release-cleanup.cjs（unit 档：临时目录，不联网、不碰真实 release/）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { cleanRelease, keepVersion, versionOf } = require('./clean-release.cjs');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const noop = () => {};
const tmpDirs = [];
function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-clean-release-'));
  tmpDirs.push(d);
  return d;
}
function writeFile(file, content, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mtime) fs.utimesSync(file, mtime, mtime);
}
function fixture() {
  const root = mkTmp();
  const rel = path.join(root, 'release');
  fs.mkdirSync(rel, { recursive: true });
  writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  writeFile(path.join(root, 'keep-me.txt'), 'outside release');
  const old = new Date('2026-01-01T00:00:00Z');
  const fresh = new Date('2026-12-21T12:00:00Z');
  writeFile(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe'), 'old-exe');
  writeFile(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe.blockmap'), 'old-blockmap');
  writeFile(path.join(rel, 'test-tool-docs-1.0.0.zip'), 'old-docs');
  writeFile(path.join(rel, 'test-tool-Setup-2.0.0-x64.exe'), 'new-exe');
  writeFile(path.join(rel, 'test-tool-Setup-2.0.0-x64.exe.blockmap'), 'new-blockmap');
  writeFile(path.join(rel, 'test-tool-docs-2.0.0.zip'), 'new-docs');
  writeFile(path.join(rel, 'latest.yml'), 'version: 2.0.0\nfiles:\n  - url: test-tool-Setup-2.0.0-x64.exe\n');
  writeFile(path.join(rel, 'builder-debug.yml'), 'debug: true\n');
  writeFile(path.join(rel, 'builder-effective-config.yaml'), 'appId: test\n');
  writeFile(path.join(rel, 'pack-20260101-000000.log'), 'old log', old);
  writeFile(path.join(rel, 'pack-20261221-192009.log'), 'new log', fresh);
  writeFile(path.join(rel, 'win-unpacked', 'resources', 'app.asar'), 'asar-bytes');
  writeFile(path.join(rel, 'win-unpacked', 'electron.exe'), 'exe-bytes');
  writeFile(path.join(rel, 'notes.txt'), 'unknown file');
  writeFile(path.join(rel, 'custom.bin'), 'unknown binary');
  return { root, rel };
}
const exists = (p) => fs.existsSync(p);

try {
  /* ---------- 1. 版本识别 ---------- */
  check('versionOf：Setup exe → 版本号', versionOf('test-tool-Setup-1.2.3-x64.exe') === '1.2.3');
  check('versionOf：Setup blockmap → 版本号', versionOf('test-tool-Setup-1.2.3-x64.exe.blockmap') === '1.2.3');
  check('versionOf：docs zip → 版本号', versionOf('test-tool-docs-1.2.3.zip') === '1.2.3');
  check('versionOf：不认识的文件 → 空串', versionOf('notes.txt') === '' && versionOf('latest.yml') === '' && versionOf('test-tool-Setup-x64.exe') === '');

  {
    const { root, rel } = fixture();
    check('keepVersion：优先读 package.json 的 version', keepVersion(root, rel) === '2.0.0', keepVersion(root, rel));
    fs.unlinkSync(path.join(root, 'package.json'));
    check('keepVersion：没有 package.json 时回落 latest.yml', keepVersion(root, rel) === '2.0.0', keepVersion(root, rel));
    fs.writeFileSync(path.join(rel, 'latest.yml'), 'files: []\n');
    check('keepVersion：两处都没有 → 空串', keepVersion(root, rel) === '');
  }

  /* ---------- 2. dry-run：只报告不删 ---------- */
  {
    const { root, rel } = fixture();
    const logs = [];
    const errs = [];
    const r = cleanRelease({ root, dryRun: true, log: (m) => logs.push(m), error: (m) => errs.push(m) });
    check('dry-run：ok=true、dryRun=true、keep=2.0.0', r.ok === true && r.dryRun === true && r.keep === '2.0.0', r);
    check('dry-run：列出要删的旧产物（旧 exe/blockmap/docs/旧日志/win-unpacked）',
      ['test-tool-Setup-1.0.0-x64.exe', 'test-tool-Setup-1.0.0-x64.exe.blockmap', 'test-tool-docs-1.0.0.zip', 'pack-20260101-000000.log', 'win-unpacked/'].every((n) => r.removed.includes(n)), r.removed);
    check('dry-run：保留清单含当前版本三件套 + latest.yml + 两个诊断文件 + 最新日志',
      ['test-tool-Setup-2.0.0-x64.exe', 'test-tool-Setup-2.0.0-x64.exe.blockmap', 'test-tool-docs-2.0.0.zip', 'latest.yml', 'builder-debug.yml', 'builder-effective-config.yaml', 'pack-20261221-192009.log'].every((n) => r.kept.includes(n)), r.kept);
    check('dry-run：不认识的文件列入 ignored（notes.txt / custom.bin）', r.ignored.includes('notes.txt') && r.ignored.includes('custom.bin'), r.ignored);
    check('dry-run：旧文件一个都没删、win-unpacked 还在', exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe')) && exists(path.join(rel, 'test-tool-docs-1.0.0.zip')) && exists(path.join(rel, 'pack-20260101-000000.log')) && exists(path.join(rel, 'win-unpacked', 'resources', 'app.asar')));
    check('dry-run：报告了将释放的字节数（>0）', r.bytes > 0, r.bytes);
    check('dry-run：没有报错', errs.length === 0, errs);
  }

  /* ---------- 3. 真删：只保留最新一版 ---------- */
  {
    const { root, rel } = fixture();
    const errs = [];
    const r = cleanRelease({ root, log: noop, error: (m) => errs.push(m) });
    check('真删：ok=true、keep=2.0.0、无失败项', r.ok === true && r.keep === '2.0.0' && r.failed.length === 0, r);
    check('真删：旧版本 exe / blockmap / docs zip 已删', !exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe')) && !exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe.blockmap')) && !exists(path.join(rel, 'test-tool-docs-1.0.0.zip')));
    check('真删：当前版本 exe / blockmap / docs zip 保留', exists(path.join(rel, 'test-tool-Setup-2.0.0-x64.exe')) && exists(path.join(rel, 'test-tool-Setup-2.0.0-x64.exe.blockmap')) && exists(path.join(rel, 'test-tool-docs-2.0.0.zip')));
    check('真删：latest.yml / builder-debug.yml / builder-effective-config.yaml 保留', exists(path.join(rel, 'latest.yml')) && exists(path.join(rel, 'builder-debug.yml')) && exists(path.join(rel, 'builder-effective-config.yaml')));
    check('真删：旧打包日志删掉、只留最新一份', !exists(path.join(rel, 'pack-20260101-000000.log')) && exists(path.join(rel, 'pack-20261221-192009.log')));
    check('真删：win-unpacked/ 整个目录删掉', !exists(path.join(rel, 'win-unpacked')));
    check('真删：没有占用残留（leftovers / warnings 为空）', Array.isArray(r.leftovers) && r.leftovers.length === 0 && Array.isArray(r.warnings) && r.warnings.length === 0, { leftovers: r.leftovers, warnings: r.warnings });
    check('真删：不认识的文件不动（notes.txt / custom.bin）', exists(path.join(rel, 'notes.txt')) && exists(path.join(rel, 'custom.bin')));
    check('真删：release/ 之外的文件不动（keep-me.txt）', exists(path.join(root, 'keep-me.txt')));
    check('真删：报告释放字节数 >0、无报错', r.bytes > 0 && errs.length === 0, { bytes: r.bytes, errs });
    const left = fs.readdirSync(rel).sort();
    check('真删后 release/ 只剩：当前三件套 + latest.yml + 两个诊断文件 + 最新日志 + 两个未知文件',
      JSON.stringify(left) === JSON.stringify(['builder-debug.yml', 'builder-effective-config.yaml', 'custom.bin', 'latest.yml', 'notes.txt', 'pack-20261221-192009.log', 'test-tool-Setup-2.0.0-x64.exe', 'test-tool-Setup-2.0.0-x64.exe.blockmap', 'test-tool-docs-2.0.0.zip'].sort()), left);

    const again = cleanRelease({ root, log: noop, error: (m) => errs.push(m) });
    check('幂等：第二次跑没有旧产物可清、ok=true、removed 为空', again.ok === true && again.removed.length === 0, again);
  }

  /* ---------- 4. --keep-unpacked 保留中间产物 ---------- */
  {
    const { root, rel } = fixture();
    const r = cleanRelease({ root, keepUnpacked: true, log: noop, error: noop });
    check('--keep-unpacked：win-unpacked/ 保留，旧产物照样删', r.ok === true && exists(path.join(rel, 'win-unpacked', 'resources', 'app.asar')) && !exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe')), r);
  }

  /* ---------- 5. --keep 显式指定优先（且容忍前导 v） ---------- */
  {
    const { root, rel } = fixture();
    const r = cleanRelease({ root, keep: 'v1.0.0', log: noop, error: noop });
    check('--keep v1.0.0：保留 1.0.0、删掉 2.0.0（显式优先于 package.json）', r.ok === true && r.keep === '1.0.0' && exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe')) && !exists(path.join(rel, 'test-tool-Setup-2.0.0-x64.exe')), r);
  }

  /* ---------- 6. 认不出版本 → 拒绝清理，一个都不删 ---------- */
  {
    const { root, rel } = fixture();
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(path.join(rel, 'latest.yml'), 'files: []\n');
    const errs = [];
    const r = cleanRelease({ root, log: noop, error: (m) => errs.push(m) });
    check('认不出版本：ok=false、error 说明原因、旧文件一个没删', r.ok === false && /认不出版本号/.test(r.error) && exists(path.join(rel, 'test-tool-Setup-1.0.0-x64.exe')) && exists(path.join(rel, 'win-unpacked')), { r, errs });
  }

  /* ---------- 7. 没有 release/ 目录 → 跳过且 ok ---------- */
  {
    const root = mkTmp();
    const r = cleanRelease({ root, log: noop, error: noop });
    check('没有 release/ 目录：跳过、ok=true、skipped=true', r.ok === true && r.skipped === true, r);
  }

  /* ---------- 8. release.cjs 接线（静态断言） ---------- */
  {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'release.cjs'), 'utf8');
    /* 去掉块注释再断言：文件头说明里也写了 cleanRelease(...) 的调用形态，不能把注释当接线 */
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
    check('release.cjs 引入 clean-release.cjs 的 cleanRelease', /const\s*\{\s*cleanRelease\s*\}\s*=\s*require\('\.\/clean-release\.cjs'\)/.test(src));
    const cleanIdx = code.indexOf('cleanRelease({ root: ROOT, keep: VERSION })');
    const uploadLoopIdx = code.indexOf('for (const a of ASSETS)');
    const failedIdx = code.indexOf('if (failed)');
    check('release.cjs 只调用一次 cleanRelease({ root: ROOT, keep: VERSION })', cleanIdx > 0 && (code.match(/cleanRelease\(/g) || []).length === 1, { cleanIdx, count: (code.match(/cleanRelease\(/g) || []).length });
    check('清理在附件上传循环之后、且在上传失败判断之后', cleanIdx > uploadLoopIdx && failedIdx > uploadLoopIdx && cleanIdx > failedIdx, { uploadLoopIdx, failedIdx, cleanIdx });
    const failedToClean = code.slice(failedIdx, cleanIdx);
    check('上传失败时先 return 1，不走到清理', /本次不清理/.test(failedToClean) && /return 1;/.test(failedToClean) && failedToClean.indexOf('return 1;') < failedToClean.length, failedToClean.slice(0, 160));
    check('清理失败时返回非 0 并提示手动重跑 clean-release.cjs', /if \(!cleaned\.ok\) \{[\s\S]*?发布已成功，但清理旧产物失败[\s\S]*?clean-release\.cjs --dry-run[\s\S]*?return 1;\s*\}/.test(code));
    check('win-unpacked 被占用时只警告不判失败（cleaned.warnings 分支 return 0）', /if \(cleaned\.warnings && cleaned\.warnings\.length\) \{[\s\S]*?被占用未删（不影响本次发布）[\s\S]*?return 0;\s*\}/.test(code));
    check('clean-release.cjs 对 win-unpacked 逐个文件删、被占的记 leftovers（不再 rmSync 一抛就停）', /walkRemove/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'clean-release.cjs'), 'utf8')) && /result\.leftovers\.push/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'clean-release.cjs'), 'utf8')) && !/fs\.rmSync\(unpackedDir/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'clean-release.cjs'), 'utf8')));
    check('--note / --verify / --check 三个只读模式都在清理之前 return（不会误删）', code.indexOf("if (mode === 'note')") < cleanIdx && code.indexOf("if (mode === 'verify')") < cleanIdx && code.indexOf("if (mode === 'check')") < cleanIdx);
    check('clean-release.cjs 可被 require（有 require.main 守卫，不会一 require 就 process.exit）', /if \(require\.main === module\) process\.exit\(main\(\)\)/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'clean-release.cjs'), 'utf8')));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    check('package.json 暴露 clean:release 与 clean:release:dry 手动入口', pkg.scripts['clean:release'] === 'node scripts/clean-release.cjs' && pkg.scripts['clean:release:dry'] === 'node scripts/clean-release.cjs --dry-run', { a: pkg.scripts['clean:release'], b: pkg.scripts['clean:release:dry'] });
  }
} finally {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch (e) {
      /* 临时目录删不掉不算失败 */
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log('===== 发版后自动清理 release/ 旧产物 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
