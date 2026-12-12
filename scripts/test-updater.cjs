/* 更新模块测试：版本比较 + 取消/清理/错误处理
 *
 * 注意：真实网络检查需要 Electron 的 net 模块（走系统代理），
 * 纯 Node 环境跑不了。所以这里只测纯逻辑，真实 API 用单独的脚本验证。
 */
const path = require('path');
const Module = require('module');

const origResolve = Module._resolveFilename;
const stubPath = path.join(__dirname, '_stub-electron.cjs');
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return stubPath;
  return origResolve.call(this, request, ...args);
};

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const { compareVersion, checkUpdate, download, cancel, cleanup, ensureProxy, readWindowsProxy } = require('../electron/updater.js');

/* ---------- 1. 版本比较 ---------- */
check('相同版本返回 0', compareVersion('0.25.0', '0.25.0') === 0);
check('新版大于旧版', compareVersion('0.26.0', '0.25.0') === 1);
check('旧版小于新版', compareVersion('0.25.0', '0.26.0') === -1);
check('带 v 前缀也能比', compareVersion('v0.26.0', '0.25.0') === 1);
check('主版本号优先', compareVersion('1.0.0', '0.99.99') === 1);
check('补丁号比较', compareVersion('0.25.1', '0.25.0') === 1);
check('位数不同也能比', compareVersion('0.25', '0.25.0') === 0);
check('0.25.0.1 大于 0.25.0', compareVersion('0.25.0.1', '0.25.0') === 1);
check('空值当 0', compareVersion('', '0.0.0') === 0);
check('非法值不崩', typeof compareVersion('abc', 'def') === 'number');

(async () => {
  /* ---------- 2. 网络失败时优雅降级 ---------- */
  const res = await checkUpdate();
  check('网络失败时返回 ok:false', res.ok === false, res);
  check('网络失败时有 message', typeof res.message === 'string' && res.message.length > 0, res.message);

  /* ---------- 3. 取消 / 清理 ---------- */
  const c1 = cancel();
  check('无下载时取消不报错', c1 && c1.ok === true, c1);

  const cl = cleanup();
  check('清理不报错', cl && cl.ok === true, cl);

  /* ---------- 4. 下载参数校验 ---------- */
  const d1 = await download(null, () => {});
  check('无 asset 时下载报错', d1 && d1.ok === false && /没有可下载/.test(d1.message), d1);

  const d2 = await download({ name: 'x.exe', size: 100, url: '' }, () => {});
  check('空 url 时下载报错', d2 && d2.ok === false, d2);

  /* ---------- 5. v0.73.2：更新请求要走系统代理 ---------- */
  /**
   * 用户实测：浏览器能开 GitHub Release，平台内更新却报「没有拿到 sha512」。
   * 定位结论：latest.yml 会 302 到 release-assets.githubusercontent.com，
   * 直连不可达；浏览器走系统代理能通，而 Electron 的 net 没走。
   * 所以这里守三件事：能读注册表、Electron 说 DIRECT 时会补设、只设一次。
   */
  const rule = readWindowsProxy();
  check(
    'readWindowsProxy 返回空或 host:port 形态（不返回奇形怪状的值）',
    rule === '' || /^[\w.\-]+:\d+$/.test(rule),
    rule
  );

  const px1 = await ensureProxy();
  check(
    'ensureProxy 有明确 mode（electron / registry / none）',
    px1 && ['electron', 'registry', 'none'].indexOf(px1.mode) >= 0,
    px1
  );

  // stub 里 resolveProxy 报 DIRECT；若本机注册表真有代理，应该走 registry 分支并补设
  if (rule) {
    check('Electron 说 DIRECT 但注册表有代理 → 补设到 session', px1.mode === 'registry', px1);
    const stub = require(path.join(__dirname, '_stub-electron.cjs'));
    const calls = stub.session.defaultSession._setProxyCalls || [];
    check('setProxy 收到了 proxyRules', calls.length >= 1 && !!calls[0].proxyRules, calls);
    check('设的规则和注册表一致', calls.length >= 1 && calls[0].proxyRules === rule, calls[0]);
  } else {
    check('本机没有系统代理 → mode 为 none（不去瞎设）', px1.mode === 'none', px1);
  }

  // 幂等：再调一次不应重复设置
  const stub2 = require(path.join(__dirname, '_stub-electron.cjs'));
  const before = (stub2.session.defaultSession._setProxyCalls || []).length;
  await ensureProxy();
  const after = (stub2.session.defaultSession._setProxyCalls || []).length;
  check('ensureProxy 幂等（不会每次请求都重设代理）', after === before, { before, after });

  /* ---------- 8. 取消下载必须让 Promise 落地（v0.87.1 真实 bug）----------
   *
   * 用户实测：点「下载 v0.87.0」→ 取消 → 界面卡在「下载中」，进度条不动、
   * 下载和检查更新都点不动；切到别的页再回来才恢复。
   *
   * 根因：cancel() 走 req.abort()，而 abort **不保证**触发 'error'。
   * 只挂 res.end / req.error 的话，中断后 done() 永远不调用 →
   * downloadSegment 的 Promise 一直 pending → Promise.all 不结算 →
   * 主进程 download() 不 resolve → 渲染进程那个 await 一直挂着。
   *
   * 这两条「中断也算结算」的接线必须一直挂着，所以钉在测试里。
   */
  {
    const { EventEmitter } = require('events');
    const fs = require('fs');
    const { wireAbortSettle } = require('../electron/updater.js');

    const mk = (isCancelled) => {
      const target = new EventEmitter();
      let hits = 0;
      wireAbortSettle(target, () => isCancelled, () => { hits += 1; });
      return { target, hits: () => hits };
    };

    const a = mk(true);
    a.target.emit('abort');
    check('请求 abort → 回调（不然 promise 永远挂着）', a.hits() === 1, a.hits());

    const b = mk(true);
    b.target.emit('aborted');
    check('响应 aborted → 回调', b.hits() === 1, b.hits());

    const c = mk(true);
    c.target.emit('close');
    check('已取消时 close 也算中断（abort 之后有时只来 close）', c.hits() === 1, c.hits());

    const d = mk(false);
    d.target.emit('close');
    check('**没取消**时 close 不算中断（正常下载完成也会 close）', d.hits() === 0, d.hits());

    // 幂等由调用方的 settled 守卫负责，helper 本身不吞事件 —— 这里钉住约定
    const e = mk(true);
    e.target.emit('abort');
    e.target.emit('aborted');
    check('helper 每次事件都回调（幂等由调用方的 settled 负责）', e.hits() === 2, e.hits());

    let threw = false;
    try {
      wireAbortSettle(null, () => true, () => {});
      wireAbortSettle({}, () => true, () => {});
    } catch (err) {
      threw = true;
    }
    check('没有 on 的事件源传入不抛（防御性）', threw === false);

    const updaterSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'updater.js'), 'utf8');
    check('downloadSegment 里 req 与 res 两处都接线了', (updaterSrc.match(/wireAbortSettle\(/g) || []).length >= 3, 'wire up missing');
    check('中断回调带 cancelled:true（上层据此把界面切回「发现新版本」）', /cancelled:\s*true/.test(updaterSrc), 'no cancelled flag');

    /* 界面兜底：主进程哪天又没结算，也不能让用户对着点不动的按钮发呆 */
    const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
    const cancelBlock = settingsSrc.slice(settingsSrc.indexOf('const doCancelDownload'), settingsSrc.indexOf('const doInstallUpdate'));
    check('取消路径带兜底复位定时器（window.setTimeout）', /window\.setTimeout/.test(cancelBlock), 'no watchdog');
    check('兜底复位会作废这一轮（downloadSeq += 1）', /downloadSeq\.current \+= 1/.test(cancelBlock), 'no seq bump');
    check('兜底复位把状态切回 found', /setUpdateState\('found'\)/.test(cancelBlock), 'no reset');
    check('进度回调受轮次号保护（晚到的进度不许改界面）', (settingsSrc.match(/downloadSeq\.current !== seq/g) || []).length >= 3, 'no seq guard');
  }

  /* ---------- 9. 「先退出，再装」（v0.88.1）----------
   *
   * 用户实测：点「退出并安装」之后，安装包自己弹「平台还在运行，请先退出」。
   * 根因是顺序反了 —— 原来 shell.openPath 立刻拉起安装器，600ms 后才 quit，
   * NSIS 一启动就找同名进程，找到就拦。
   *
   * 现在交给一个等待进程：Wait-Process 盯我们的 pid → Start-Process 拉安装器。
   * 这两条断言钉的是**顺序与转义**，钉不住「真的等到了」（那要真装一次）。
   */
  {
    const fs = require('fs');
    const path = require('path');
    const { buildWaitAndLaunchCommand } = require('../electron/updater.js');

    const cmd = buildWaitAndLaunchCommand(4321, 'C:\\Users\\me\\AppData\\Local\\Temp\\test-tool-update\\test-tool-Setup-1.2.3-x64.exe');
    check('等待进程用 powershell（-Command 内联，不吃执行策略）', cmd.file === 'powershell.exe' && cmd.args.indexOf('-Command') >= 0, cmd.file);
    check('命令里有 Wait-Process 且盯着我们的 pid', /Wait-Process -Id 4321/.test(cmd.command), cmd.command);
    check('命令里先等待、后 Start-Process（顺序不能反）', cmd.command.indexOf('Wait-Process') < cmd.command.indexOf('Start-Process'), cmd.command);
    check('路径用单引号包住（含空格也不用转义）', cmd.command.indexOf("'C:\\Users\\me\\") >= 0, cmd.command);
    check('路径里的单引号按 PowerShell 规矩转义成两个', buildWaitAndLaunchCommand(1, "C:\\a'b\\x.exe").command.indexOf("'C:\\a''b\\x.exe'") >= 0, buildWaitAndLaunchCommand(1, "C:\\a'b\\x.exe").command);
    check('脏 pid 不产出 NaN', /Wait-Process -Id 0/.test(buildWaitAndLaunchCommand(NaN, 'x').command), buildWaitAndLaunchCommand(NaN, 'x').command);
    check('参数表里带上 -NonInteractive / -WindowStyle Hidden（不闪窗）', cmd.args.indexOf('-NonInteractive') >= 0 && cmd.args.indexOf('Hidden') >= 0, cmd.args);

    const updaterSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'updater.js'), 'utf8');
    const installBlock = updaterSrc.slice(updaterSrc.indexOf('async function install'), updaterSrc.indexOf('module.exports'));
    check('install() 走「等待退出后再装」', /launchWhenExited\(target\)/.test(installBlock), 'not deferred');
    check('install() 返回 deferred 标记（日志能区分两条路径）', /deferred:\s*true/.test(installBlock) && /deferred:\s*false/.test(installBlock), 'no flag');
    check('兜底仍在：等待进程起不来时还能 openPath', /shell\.openPath\(target\)/.test(installBlock), 'no fallback');
    check('四道闸一个没少（路径 / 文件名 / 校验记录 / 重新算 sha512）', /isInsideDownloadDir\(target\)/.test(installBlock) && /safeAssetName\(/.test(installBlock) && /UNVERIFIED/.test(installBlock) && /verifyFileSha512\(target, expected\)/.test(installBlock), 'gate removed');

    const miscSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-misc.js'), 'utf8');
    const installIpc = miscSrc.slice(miscSrc.indexOf("handle('update:install'"), miscSrc.indexOf("handle('apis:sync'"));
    check('IPC 在 ok 后置 isQuitting 再 quit（绕过托盘）', /app\.isQuitting = true/.test(installIpc) && /app\.quit\(\)/.test(installIpc), 'no quit');
    check('退出延时缩短到 150ms（不再等安装器先起）', /150\)/.test(installIpc), 'still 600ms');
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 更新模块测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
