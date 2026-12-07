/**
 * 打包脚本自身的守卫（pack.ps1 + pack-fallback.cjs）。
 *
 * 为什么值得单开一个套件：
 *  1. `pack.ps1` 是唯一的打包入口，它坏掉的表现是「看起来在跑，最后红了」或者更糟
 *     ——「红了但没人看懂」。这台机器上真出过两次 EBUSY，每次都要手工绕，
 *     所以把绕法固化成脚本，再把它钉住。
 *  2. Windows PowerShell 5.1 读**无 BOM 的 UTF-8 .ps1** 会按 GBK 解码，中文引号被吞，
 *     整个脚本语法错。而我（AI）改文件时用的编辑器会顺手把 BOM 抹掉 —— 这次就是这么
 *     把 pack.ps1 改坏的。所以「所有 .ps1 必须带 BOM」必须是测试，不能是记忆。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });

const packPs1 = fs.readFileSync(path.join(ROOT, 'scripts', 'pack.ps1'));
const packText = packPs1.toString('utf8');
const fbPath = path.join(ROOT, 'scripts', 'lib', 'pack-fallback.cjs');
const fbText = fs.existsSync(fbPath) ? fs.readFileSync(fbPath, 'utf8') : '';

/* ---------- 1. 编码：所有 .ps1 必须带 UTF-8 BOM ---------- */
function listPs1(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'release' || ent.name === '.git') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) listPs1(p, out);
    else if (/\.ps1$/i.test(ent.name)) out.push(p);
  }
  return out;
}
const ps1Files = listPs1(ROOT, []);
check('找到了打包脚本（不是空跑）', ps1Files.length >= 1, ps1Files.length);
for (const f of ps1Files) {
  const buf = fs.readFileSync(f);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  check(
    'UTF-8 BOM 存在：' + path.relative(ROOT, f).split(path.sep).join('/'),
    hasBom,
    'PowerShell 5.1 会把无 BOM 的 UTF-8 当 GBK 读，中文引号被吞 -> 语法错'
  );
}

/* ---------- 2. pack.ps1：结构还在 ---------- */
check('pack.ps1 是唯一入口（读 package.json 用显式 UTF-8）', /\[IO\.File\]::ReadAllText/.test(packText), 'BOM/编码的坑会回来');
check('pack.ps1 失败即非 0 退出', /exit \$code/.test(packText), 'no exit code propagation');
check('pack.ps1 有 -SkipFallback 开关', /\$SkipFallback/.test(packText), 'no escape hatch');
check('pack.ps1 调用了降级脚本', /lib\\pack-fallback\.cjs/.test(packText), 'fallback not wired');

/* ---------- 3. 降级只在「文件被占用」时触发，不吞真问题 ---------- */
check(
  '只在日志出现 EBUSY 时才降级（不吞测试失败 / 一致性失败）',
  /Select-String -Path \$log -Pattern 'EBUSY' -Quiet/.test(packText),
  '降级没有前置条件 -> 会把红看成绿'
);
check('降级只在主链失败后触发', /\$code -ne 0 -and -not \$SkipFallback/.test(packText), 'fallback runs unconditionally');
check('降级之后仍然检查退出码', /\$code = \$LASTEXITCODE/.test(packText), 'fallback exit code swallowed');

/* ---------- 4. pack-fallback.cjs：手法与边界 ---------- */
check('降级脚本存在', fbText.length > 0, fbPath);
check('构建输出到工作区外（os.tmpdir）', /os\.tmpdir\(\)/.test(fbText), 'must not build inside the repo');
check('用「改名再改回来」探测占用（独占打不开是测不出来的）', /renameSync\(file, probe\)/.test(fbText), 'no lock probe');
check('被占文件用就地覆盖而不是删了重建', /ftruncateSync/.test(fbText) && /openSync\(destFile, 'r\+'\)/.test(fbText), 'no in-place overwrite');
check('覆盖后做 sha256 比对', /sha256\(src\)/.test(fbText) && /sha256\(dest\)/.test(fbText), 'no hash verification');
check('搬完必须再跑 verify:asar', /verify:asar/.test(fbText), 'no re-verify');
check('verify 失败要判死（不继续报成功）', /verify:asar 未通过/.test(fbText), 'verify failure ignored');
check('拷贝时跳过被占文件（否则拷贝本身就会失败）', /skipNames\.has\(ent\.name\)/.test(fbText), 'no skip set');
check('降级结束清理临时目录', /rmSync\(out, \{ recursive: true, force: true \}\)/.test(fbText), 'temp not cleaned');

/* ---------- 5. 两条链路产出的文件名一致（降级不能改产物名） ---------- */
check('降级支持 nsis（与 pack.ps1 的 dist:installer 一致）', /--target=|'nsis'/.test(fbText) && /nsis/.test(fbText), 'target mismatch');
check('降级只搬 exe / blockmap / yml（不搬别的进 release 根）', /\\\.\(exe\|blockmap\|yml\)/.test(fbText), 'artifact filter missing');

/* ---------- 6. 占用方「只许读」时的诚实降级（实测踩到） ----------
 *
 * 第一版降级默认「被占文件总能就地写」，真跑一次才发现：占用方若以 share=Read
 * 打开，连 `open(..., 'r+')` 都会被拒（EBUSY），于是整条降级崩在中间 ——
 * 临时目录白建、安装包搬了一半。所以这一节钉住「写不进去也得说清楚」。
 */
const verifyText = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-asar.cjs'), 'utf8');

check(
  '就地写失败不抛栈（认 EBUSY/EPERM/EACCES 后返回 false）',
  /e\.code === 'EBUSY' \|\| e\.code === 'EPERM' \|\| e\.code === 'EACCES'/.test(fbText) && /return false;/.test(fbText),
  '占用方不放行写入时会在中途崩掉'
);
check('写不进去的文件记进 stale 列表', /stale\.push\(name\)/.test(fbText), 'stale file not tracked');
check('写不进去时不拿旧 asar 冒充验收', /stale\.indexOf\('app\.asar'\) >= 0/.test(fbText), 'verifies the stale asar -> false red or false green');
check('真验「打进安装包的那一份」（TT_ASAR_PATH 透传）', /TT_ASAR_PATH = asarOverride/.test(fbText), 'verify target not redirected');
check(
  'verify-asar 认得 TT_ASAR_PATH，且只接受 .asar',
  /process\.env\.TT_ASAR_PATH/.test(verifyText) && /必须指向 \.asar 文件/.test(verifyText),
  'override unvalidated -> could silently verify the wrong thing'
);
check(
  '有文件没刷新时必须明说（含「别单独跑 verify:asar」的提醒）',
  /别单独跑 npm run verify:asar/.test(fbText),
  'silent partial success'
);
check('main 被 try/catch 包住，失败打印一行而不是整段栈', /catch \(e\) \{[\s\S]{0,200}降级\] 失败/.test(fbText), 'raw stack instead of a usable message');

/* ---------- 输出 ---------- */
let pass = 0;
for (const r of results) {
  if (r.ok) pass++;
  console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '   -> ' + r.extra));
}
console.log('');
console.log('  ' + pass + '/' + results.length + ' passed');
process.exit(pass === results.length ? 0 : 1);
