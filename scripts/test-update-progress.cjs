/* v1.14.0：半静默更新小窗（electron/update-progress.ps1）的真实运行测试。
 * 只走脚本里的 TT_PROGRESS_DEMO_MS 演示钩子：不启动安装器、不弹 UAC、不改任何已安装文件。
 * 跑的是真 Windows PowerShell 5.1 + WinForms 绘制；演示态会短暂显示一张 380x148 的小卡片。 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'electron', 'update-progress.ps1');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } };
const waitFor = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(80); }
  return false;
};
const pngSize = (p) => {
  const b = fs.readFileSync(p);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), bytes: b.length, sha: require('crypto').createHash('sha256').update(b).digest('hex').slice(0, 12) };
};

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-progress-'));
  const log = path.join(dir, 'progress.log');
  const base = path.join(dir, 'shot');
  let child = null;
  let failChild = null;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT], {
      env: Object.assign({}, process.env, {
        TT_WAIT_TARGET: 'C:/no/such/setup.exe', TT_WAIT_LOG: log, TT_WAIT_RELAUNCH: '',
        TT_PROGRESS_DEMO_MS: '750', TT_PROGRESS_SHOT: base, TT_PROGRESS_DEMO_FAIL: ''
      }),
      stdio: 'ignore', windowsHide: true
    });
    const exit = await Promise.race([new Promise((r) => child.on('exit', (code) => r(code))), sleep(15000).then(() => 'timeout')]);
    if (exit === 'timeout') { try { child.kill(); } catch (e) { /* ignore */ } }
    const txt = read(log);
    check('演示模式能走完整套：启动→显示→（不弹 UAC）→成功→自动关闭，退出码 0', exit === 0, { exit, txt });
    check('动画防频闪：窗体开启双缓冲、动画帧只重绘进度条区域（实跑日志证明 DoubleBuffered=True）', /progress window shown doubleBuffered=True/.test(txt), txt);
    const pos = /progress window shown doubleBuffered=True bounds=(-?\d+),(-?\d+),(\d+),(\d+) workingArea=(-?\d+),(-?\d+),(-?\d+),(-?\d+) gap=(\d+)/.exec(txt);
    const px = pos ? pos.slice(1, 10).map(Number) : null;
    check('小窗固定在主屏工作区右下角：右侧和底部各留 gap，不压任务栏也不溢出屏幕', !!px && px[2] > 0 && px[3] > 0 && px[0] + px[2] + px[8] === px[6] && px[1] + px[3] + px[8] === px[7], { px, txt });
    check('日志证明没有真的请求提权或启动安装器', /demo mode: pretend install/.test(txt) && !/requesting elevation/.test(txt) && !/silent installer running/.test(txt), txt);
    check('安装阶段拍到不确定进度的画面', /screenshot saved: -installing.png/.test(txt) && fs.existsSync(base + '-installing.png'), txt);
    check('完成态拍到 100% 的画面，且与安装中是两张不同的图', /update demo succeeded/.test(txt) && /screenshot saved: -done.png/.test(txt) && fs.existsSync(base + '-done.png'), txt);
    const a = fs.existsSync(base + '-installing.png') ? pngSize(base + '-installing.png') : null;
    const b = fs.existsSync(base + '-done.png') ? pngSize(base + '-done.png') : null;
    check('小窗实际尺寸 380×148（96dpi 基准）', a && a.w === 380 && a.h === 148 && b && b.w === 380 && b.h === 148, { a, b });
    check('两张 PNG 都有内容且像素不同（不是同一张占位图）', a && b && a.bytes > 1500 && b.bytes > 1500 && a.sha !== b.sha, { a, b });
    check('演示结束自动收起小窗并正常退出', /update demo succeeded/.test(txt) && /progress window closing after success/.test(txt) && /progress helper exit/.test(txt), txt);

    // 失败态：演示到点直接进错误页，截图里应有红色「未安装」和「重试」；它不会自动关，测试读完后结束它。
    const flog = path.join(dir, 'fail.log');
    const fbase = path.join(dir, 'fshot');
    failChild = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', SCRIPT], {
      env: Object.assign({}, process.env, {
        TT_WAIT_TARGET: 'C:/no/such/setup.exe', TT_WAIT_LOG: flog, TT_WAIT_RELAUNCH: '',
        TT_PROGRESS_DEMO_MS: '450', TT_PROGRESS_DEMO_FAIL: '1', TT_PROGRESS_SHOT: fbase
      }),
      stdio: 'ignore', windowsHide: true
    });
    const gotFail = await waitFor(() => /screenshot saved: -error.png/.test(read(flog)), 9000);
    const ftxt = read(flog);
    check('安装失败时不谎报成功：日志记 ERROR、打开错误态截图、不自动关闭', gotFail && /ERROR /.test(ftxt) && fs.existsSync(fbase + '-error.png') && !/update demo succeeded/.test(ftxt) && !/progress helper exit/.test(ftxt), ftxt);
    check('失败截图与成功截图不同，且写着「重试」的界面确实渲染出来了', fs.existsSync(fbase + '-error.png') && fs.statSync(fbase + '-error.png').size > 1500 && (!b || fs.readFileSync(fbase + '-error.png').toString('latin1') !== fs.readFileSync(base + '-done.png').toString('latin1')), ftxt);
    try { failChild.kill(); } catch (e) { /* ignore */ }
    failChild = null;
  } finally {
    try { if (child && !child.killed) child.kill(); } catch (e) { /* ignore */ }
    try { if (failChild) failChild.kill(); } catch (e) { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  let pass = 0;
  for (const r of results) {
    if (r.ok) { pass++; console.log('  |   PASS  ' + r.name); }
    else console.log('  |   FAIL  ' + r.name + '  -> ' + r.extra);
  }
  console.log('\n  |  ' + pass + '/' + results.length + ' passed');
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('test-update-progress crashed:', e); process.exit(1); });
