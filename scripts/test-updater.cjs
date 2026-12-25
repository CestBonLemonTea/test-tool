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

    /* 取消兜底与进度轮次保护已搬到 updateStore（切页不断流）：断言跟到新家，防止搬家时丢掉 */
    const updateStoreSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'features', 'update', 'updateStore.ts'), 'utf8');
    const cancelBlock = updateStoreSrc.slice(updateStoreSrc.indexOf('export async function cancelUpdateDownload'), updateStoreSrc.indexOf('export async function installReadyUpdate'));
    check('取消路径带兜底复位定时器（window.setTimeout）', /window\.setTimeout/.test(cancelBlock), 'no watchdog');
    check('兜底复位会作废这一轮（seq += 1）', /seq \+= 1/.test(cancelBlock), 'no seq bump');
    check('兜底复位把状态切回 found', /state: 'found'/.test(cancelBlock), 'no reset');
    check('进度回调受轮次号保护（晚到的进度不许改界面）', (updateStoreSrc.match(/mine !== seq/g) || []).length >= 3, 'no seq guard');
    const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
    check('设置页取消按钮走常驻 store，而不是自己发请求', /cancelUpdateDownload\(/.test(settingsSrc) && !/api\.updateCancel/.test(settingsSrc), 'cancel bypass store');
  }

  /* ---------- 9. 「先退出，再装」（v0.88.1 起，v0.89.4 定稿）----------
   *
   * 三轮真实反馈拼出来的，别把结论推翻：
   *   ① `shell.openPath` + 延时退出  → 安装器先起、进程还在 → 安装包弹「平台还在运行」；
   *   ② `powershell -Command Wait-Process` → spawn 失败只发 error，没监听 = 静默成功 → 「只退不装」；
   *   ③ 批处理 + `tasklist | find` → tasklist 在 detached 隐藏控制台里卡死；
   *   ④ 自己的 Node（process.execPath + ELECTRON_RUN_AS_NODE）当等待器 →
   *      等到了、也拉起了，但**安装包依旧弹「平台还在运行」**：
   *      NSIS 的判断是按路径（Get-CimInstance ... $_.Path.StartsWith('$INSTDIR')），
   *      而那个等待器就是 $INSTDIR\test-tool.exe，等于自己举报自己。
   *
   * 定稿：**cmd 当载体**（在 System32，路径不命中）+ 循环里用 PowerShell 查存活（cmd 的子进程）。
   * v1.13.2：载体外面再套一层 wscript.exe（GUI 子系统，没有控制台）隐藏启动，见 buildWaiterLauncher。
   * 本节除了读源码，还有两段**真跑**：机制本身、以及「父进程退出后等待器还活着」，都走生产同一个 spawnWaiter。
   */
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { spawn } = require('child_process');
    const { buildWaiterBatch, buildWaiterLauncher, spawnWaiter } = require('../electron/updater.js');

    const batch = buildWaiterBatch('C:\\Users\\me\\AppData\\Local\\Temp\\test-tool-update\\test-tool-Setup-1.2.3-x64.exe');
    check('等待器用 PowerShell 查进程存活', /powershell -NoProfile[\s\S]{0,200}?Get-Process -Id %TT_WAIT_PID%/.test(batch), batch.slice(0, 240));
    check('**不许用 tasklist**（它在 detached 隐藏控制台里会卡死）', !/tasklist/.test(batch), 'tasklist came back');
    check('批处理是纯 ASCII（按 ascii 写盘，中文路径走环境变量）', /^[\x09\x0a\x0d\x20-\x7e]*$/.test(batch), 'non-ascii');
    check('参数走环境变量（不把中文路径拼进命令行）', /%TT_WAIT_PID%/.test(batch) && /%TT_WAIT_LOG%/.test(batch) && /%TT_WAIT_SCRIPT%/.test(batch), 'no env');
    check('先写日志再干活（握手依据）', batch.indexOf('waiter start') < batch.indexOf(':wait'), batch);
    check('最后才拉起更新小窗（v1.14.0 起不再直接 start 会弹向导的安装包）', /powershell -NoProfile -STA[\s\S]*?-File "%TT_WAIT_SCRIPT%"/.test(batch) && !/start "" "%TT_WAIT_TARGET%"/.test(batch), batch);
    check('有轮询上限（不会永远等下去）', /polls% gtr 240/.test(batch), 'no cap');
    check('留了测试钩子 TT_WAIT_NOOP（生产不设，测试里不能真弹安装包）', /TT_WAIT_NOOP/.test(batch), 'no noop hook');

    const launcher = buildWaiterLauncher();
    check('隐藏启动器是纯 ASCII 的 VBScript（wscript 是 GUI 子系统，本身没有控制台）',
      /^[\x09\x0a\x0d\x20-\x7e]*$/.test(launcher) && /CreateObject\("WScript\.Shell"\)/.test(launcher), launcher);
    check('启动器用 SW_HIDE 起 cmd 且不等它退出（sh.Run cmd, 0, False）',
      /sh\.Run cmd, 0, False/.test(launcher), launcher);
    check('启动器从环境取 ComSpec、批处理路径走参数（中文与空格路径不落进 VBS）',
      /ExpandEnvironmentStrings\("%ComSpec%"\)/.test(launcher) && /WScript\.Arguments\(0\)/.test(launcher), launcher);

    const updaterSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'updater.js'), 'utf8');
    const launchBlock = updaterSrc.slice(updaterSrc.indexOf('function launchWhenExited'), updaterSrc.indexOf('async function install'));
    check(
      '**等待器不是安装目录里的 exe**（wscript 外壳 + cmd 载体，别用 process.execPath —— NSIS 按路径判「在运行」）',
      /spawnWaiter\(/.test(launchBlock) && !/spawn\(process\.execPath/.test(launchBlock) && !/spawn\(process\.env\.ComSpec/.test(launchBlock),
      'waiter still runs as app exe'
    );
    const waiterSpawnBlock = updaterSrc.slice(updaterSrc.indexOf('function spawnWaiter'), updaterSrc.indexOf('async function launchWhenExited'));
    check('spawnWaiter 用 wscript.exe 起 GUI 外壳（不是控制台程序）',
      /spawn\('wscript\.exe'/.test(waiterSpawnBlock), 'not wscript');
    check('等待器 detached 启动（熬过父进程退出），且不再用 detached + windowsHide 组合（Win11 终端会弹窗）',
      /detached:\s*true/.test(waiterSpawnBlock) && !/windowsHide/.test(waiterSpawnBlock), 'visible console combo back');
    check('launchWhenExited 接住 spawn 的 error 事件', /child\.on\('error'/.test(launchBlock), 'no error handler');
    check('launchWhenExited 有启动握手（等日志文件出现）', /statSync\(logPath\)/.test(launchBlock), 'no handshake');
    check('握手有上限（不会把 IPC 卡死）', /LAUNCH_HANDSHAKE_MS/.test(updaterSrc), 'no deadline');

    const installBlock = updaterSrc.slice(updaterSrc.indexOf('async function install'), updaterSrc.indexOf('module.exports'));
    check('install() 走「等待退出后再装」', /launchWhenExited\(target\)/.test(installBlock), 'not deferred');
    check('install() 返回 deferred 标记', /deferred:\s*true/.test(installBlock) && /deferred:\s*false/.test(installBlock), 'no flag');
    check('兜底仍在：等待器没起来时改为立刻拉起安装包', /shell\.openPath\(target\)/.test(installBlock), 'no fallback');
    check('兜底时把原因带回去（不再静默）', /等待进程没起来/.test(installBlock), 'silent fallback');
    check('四道闸一个没少', /isInsideDownloadDir\(target\)/.test(installBlock) && /safeAssetName\(/.test(installBlock) && /UNVERIFIED/.test(installBlock) && /verifyFileSha512\(target, expected\)/.test(installBlock), 'gate removed');

    /* ---- v1.14.0：半静默小窗（PowerShell + WinForms，真实脚本在 electron/update-progress.ps1） ---- */
    const psBuf = fs.readFileSync(path.join(__dirname, '..', 'electron', 'update-progress.ps1'));
    const psSrc = psBuf.toString('utf8');
    check('小窗脚本存在、是 UTF-8 带 BOM（Windows PowerShell 5.1 读中文 UI 的必要条件）',
      psBuf[0] === 0xEF && psBuf[1] === 0xBB && psBuf[2] === 0xBF && /正在更新 测试工作台/.test(psSrc), 'no bom/ui text');
    check('小窗是自己画的 WinForms 卡片（无边框、圆角、白底、置顶）',
      /System\.Windows\.Forms\.Form/.test(psSrc) && /FormBorderStyle\]::None/.test(psSrc) && /TopMost = \$true/.test(psSrc) && /New-RoundedPath/.test(psSrc), 'not custom form');
    check('动画不闪：通过 WinForms 自己的 protected setter 打开双缓冲，且安装/请求提权动画帧只让进度条区域失效（不整窗擦白重画）',
      /\$script:dbProp = \[System\.Windows\.Forms\.Control\]\.GetProperty\('DoubleBuffered', \$script:nonPublic\)/.test(psSrc) &&
        /\$script:dbProp\.SetValue\(\$form, \$true, \$null\)/.test(psSrc) && !/\$form\.UpdateStyles\(\)/.test(psSrc) &&
        /\$script:barInvalidRect = New-Object System\.Drawing\.Rectangle/.test(psSrc) &&
        /\$form\.Invalidate\(\$script:barInvalidRect\)/.test(psSrc), 'flicker guard missing');
    check('安装入口是静默 NSIS：/S + runas + 隐藏窗口（只弹 UAC，不再一步步点向导）',
      /\$psi\.Arguments = '\/S'/.test(psSrc) && /\$psi\.Verb = 'runas'/.test(psSrc) && /ProcessWindowStyle\]::Hidden/.test(psSrc), 'not silent');
    check('只有安装器退出码为 0 才走成功分支', /\$code -eq 0\) \{ Complete-Uinstall 'installer' \}/.test(psSrc) && /Set-Ufail \('安装器返回错误/.test(psSrc), 'exit code unchecked');
    check('不确定的安装阶段只播不确定动画、不伪造百分比或文件数（安装中右侧是「请稍候」）',
      /\$script:state -eq 'installing'\) \{ \$status = '正在安装更新'; \$right = '请稍候'/.test(psSrc) && /\$script:anim % 1000/.test(psSrc) && /只有「安装器已退出/.test(psSrc) && !/\d+\s*\/\s*\d+\s*个文件/.test(psSrc.replace(/^\s*#.*$/gm, '')), 'fake percent');
    check('100% 只在 done 状态整条填满后显示', /if \(\$script:state -eq 'done'\) \{[^}]*DrawString\(\$right/.test(psSrc) || (/\$script:state -eq 'done'\) \{ \$status = '更新完成，正在启动'; \$right = '100%'/.test(psSrc) && /\$g\.FillPath\(\$bBlue, \$track\)/.test(psSrc)), 'done progress missing');
    check('装完自动重新打开应用；打不开时明确让用户手动开（不谎报失败也没把人晾着）',
      /Start-Process -FilePath \$script:relaunch/.test(psSrc) && /请手动打开测试工作台/.test(psSrc), 'no relaunch');
    check('失败不静默：窗口留在原地显示原因，可点「重试」或 × 回到旧版本',
      /function Set-Ufail/.test(psSrc) && /'重试'/.test(psSrc) && /user clicked retry/.test(psSrc) && /old app reopened after failure\/cancel/.test(psSrc), 'error state missing');
    check('安装中不响应关闭（避免用户以为点了 × 就取消了静默安装）', /\$script:state -ne 'error'\) \{ return \} # 安装中不提供关闭/.test(psSrc), 'close allowed while installing');
    check('updater 把脚本从 asar 复制到下载目录再交路径给等待器（PowerShell 不能直接执行 asar 里的文件）',
      /fs\.writeFileSync\(progressPath, fs\.readFileSync\(path\.join\(__dirname, UPDATE_PROGRESS_NAME\)\)\)/.test(launchBlock) && /TT_WAIT_SCRIPT: progressPath/.test(launchBlock) && /TT_WAIT_RELAUNCH: process\.execPath/.test(launchBlock), 'not copied');
    const settingsSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
    check('设置页的安装确认文案讲清楚新体验：会退出→更新小窗→静默装完并自动打开，UAC 仍要点是',
      /随后出现一个更新小窗，静默完成安装并自动打开新版本/.test(settingsSrc2) && /UAC 确认框，点「是」即可；安装阶段不用再点下一步/.test(settingsSrc2), 'old copy');

    const miscSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-misc.js'), 'utf8');
    const installIpc = miscSrc.slice(miscSrc.indexOf("handle('update:install'"), miscSrc.indexOf("handle('apis:sync'"));
    check('IPC 在 ok 后置 isQuitting 再 quit（绕过托盘）', /app\.isQuitting = true/.test(installIpc) && /app\.quit\(\)/.test(installIpc), 'no quit');
    check('退出延时 150ms（不再等安装器先起）', /150\)/.test(installIpc), 'still 600ms');

    /* ---- 真跑一：机制本身（等一个真进程消失） ---- */
    await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-upd-'));
      const batchPath = path.join(dir, 'wait.cmd');
      const logPath = path.join(dir, 'launcher.log');
      fs.writeFileSync(batchPath, buildWaiterBatch('C:/no/such/setup.exe'), 'ascii');

      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });
      spawnWaiter(batchPath, dir, Object.assign({}, process.env, {
        TT_WAIT_PID: String(sleeper.pid),
        TT_WAIT_TARGET: 'C:/no/such/setup.exe',
        TT_WAIT_LOG: logPath,
        TT_WAIT_NOOP: '1'
      }));

      const readLog = () => {
        try {
          return fs.readFileSync(logPath, 'utf8');
        } catch (e) {
          return '';
        }
      };
      const waitFor = async (fn, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 150));
        }
        return false;
      };

      check('【真跑】等待器启动后立刻写第一行日志', await waitFor(() => readLog().indexOf('waiter start') >= 0, 5000), readLog().slice(0, 200));
      await new Promise((r) => setTimeout(r, 2200));
      check('【真跑】目标进程还活着时，绝口不提「启动安装包」', readLog().indexOf('pid gone') < 0, readLog());

      try { sleeper.kill(); } catch (e) { /* ignore */ }
      check('【真跑】目标一死就走到启动那一步', await waitFor(() => /pid gone/.test(readLog()), 12000), readLog());
      check('【真跑】noop 钩子生效（测试里不会真弹安装包）', await waitFor(() => /noop mode/.test(readLog()), 2000), readLog());

      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    })();

    /* ---- 真跑二：「父进程退出后等待器还活着」——用户踩的就是这一步 ---- */
    await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-upd2-'));
      const batchPath = path.join(dir, 'wait.cmd');
      const logPath = path.join(dir, 'launcher.log');
      fs.writeFileSync(batchPath, buildWaiterBatch('C:/no/such/setup.exe'), 'ascii');

      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });
      const env = Object.assign({}, process.env, {
        TT_WAIT_PID: String(sleeper.pid),
        TT_WAIT_TARGET: 'C:/no/such/setup.exe',
        TT_WAIT_LOG: logPath,
        TT_WAIT_NOOP: '1'
      });

      // 替身父进程：走生产的 spawnWaiter（wscript 隐藏外壳）起完等待器立刻退出（模拟 app.quit()）
      const updaterPath = path.join(__dirname, '..', 'electron', 'updater.js');
      const parentScript =
        'const {spawnWaiter}=require(process.argv[2]);' +
        'spawnWaiter(process.argv[1],process.argv[3],process.env);' +
        'process.exit(0);';
      const parent = spawn(process.execPath, ['-e', parentScript, batchPath, updaterPath, dir], { stdio: 'ignore', env });
      await new Promise((r) => parent.on('exit', r));

      const readLog = () => {
        try {
          return fs.readFileSync(logPath, 'utf8');
        } catch (e) {
          return '';
        }
      };
      const waitFor = async (fn, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 150));
        }
        return false;
      };

      check('【真跑·存活】替身父进程已退出，等待器仍然写下了第一行日志', await waitFor(() => readLog().indexOf('waiter start') >= 0, 5000), readLog().slice(0, 200));
      await new Promise((r) => setTimeout(r, 2200));
      check('【真跑·存活】目标活着时不启动', readLog().indexOf('pid gone') < 0, readLog());

      try { sleeper.kill(); } catch (e) { /* ignore */ }
      check('【真跑·存活】**父进程退出后等待器依然活着**：目标一死就走到启动那一步', await waitFor(() => /pid gone/.test(readLog()), 12000), readLog());

      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    })();
  }

  
/*
 * v0.91.8（P0-5 / P0-6）：两处健壮性修复的接线断言。
 * 这两条是源码级（网络故障没法在单测里稳定复现），但钉的是很具体的不变量：
 * 少了任何一条，对应故障就会原样回来。
 */
{
  const fsMod = require('fs');
  const pathMod = require('path');
  const u = fsMod.readFileSync(pathMod.join(__dirname, '..', 'electron', 'updater.js'), 'utf8');

  /* P0-5：idle 超时 */
  check('分段下载有 idle 超时常量（默认 30 秒）', /const SEGMENT_IDLE_TIMEOUT_MS = 30000;/.test(u), 'no idle timeout');
  check('超时后会 abort 请求并带 SEGMENT_TIMEOUT 码',
    /req\.abort\(\)/.test(u) && /code: 'SEGMENT_TIMEOUT'/.test(u), 'no abort/code');
  check('每收到一块数据就重置 idle 计时（否则大文件正常下载也会被判超时）',
    /res\.on\('data'[\s\S]{0,120}?resetIdle\(\)/.test(u), 'idle not reset on data');
  check('settle 时清掉计时器（不留悬挂 timer）',
    /const done = \(v\) => \{[\s\S]{0,80}?clearIdle\(\)/.test(u), 'timer leak');

  /* P0-5：重试与进度回滚 */
  check('部分失败会重试（最多 ' + 3 + ' 次）', /const SEGMENT_MAX_ATTEMPTS = 3;/.test(u) && /attempt <= SEGMENT_MAX_ATTEMPTS/.test(u), 'no retry');
  check('失败那一轮的字节要回滚（不然重试会把进度顶过 100%）',
    /if \(attemptBytes\) onBytes\(-attemptBytes\)/.test(u), 'no rollback');
  check('取消后不再重试', /cancelled \|\| \(r && r\.cancelled\)\) return r;/.test(u), 'retries after cancel');

  /* P0-6：忙等 → await */
  check('launchWhenExited 是 async 且调用点 await',
    /async function launchWhenExited\(target\)/.test(u) && /await launchWhenExited\(target\)/.test(u), 'still sync');
  check('自旋忙等已删除（不再堵主线程 1.2 秒）',
    !/\/\* spin \*\//.test(u) && /await new Promise\(\(r\) => setTimeout\(r, 40\)\)/.test(u), 'busy wait back');
}

/*
 * v0.99.2：作用域断言（checkJs 抓出两个真 bug 之后补的）。
 *
 * 为什么原来的断言没抓住：它们是跨全文正则，只能证明「文件里有这两样」，
 * 证明不了「调用点在定义点的作用域内」。这里按函数体切片再判。
 */
{
  const updaterSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'electron', 'updater.js'), 'utf8');
  const sliceFn = (name, nextNames) => {
    const i = updaterSrc.indexOf('function ' + name);
    if (i < 0) return '';
    let end = updaterSrc.length;
    for (const n of nextNames) {
      const j = updaterSrc.indexOf('function ' + n, i + 10);
      if (j > 0 && j < end) end = j;
    }
    return updaterSrc.slice(i, end);
  };
  const probeBody = sliceFn('probe', ['downloadSegment', 'download']);
  const segBody = sliceFn('downloadSegment', ['download']);

  check('每个函数自己的作用域：downloadSegment 自己定义 resetIdle（不是跨函数借用）',
    segBody.indexOf('resetIdle()') >= 0 && /const resetIdle\s*=/.test(segBody),
    'resetIdle 定义不在 downloadSegment 内 —— 运行时 ReferenceError');

  check('每个函数自己的作用域：probe 的 idle 回调不引用不存在的 received',
    !/done\(\{[\s\S]{0,150}?received,/.test(probeBody) || /let received|const received/.test(probeBody),
    'probe 里用了 received 却没定义 —— 超时触发时 ReferenceError');

  check('probe 与 downloadSegment 各有一份 idle 计时器（互不借用）',
    /const resetIdle\s*=/.test(probeBody) && /const resetIdle\s*=/.test(segBody),
    (probeBody.match(/const resetIdle/g) || []).length + ' / ' + (segBody.match(/const resetIdle/g) || []).length);

  /*
   * v1.3.11 真实 bug（debug.log 的 ERR_STREAM_DESTROYED）：
   * 超时 / 取消后 done() 会 destroy 写流，但 res 的 data 回调只判了 cancelled、
   * 没判 settled/destroyed，后面再来一块数据就往死流上写；而且 ws 没挂 error 监听，
   * 未处理的 'error' 事件直接冒成 uncaughtException 弹窗。
   */
  check('downloadSegment 的写流挂了 error 监听',
    /ws\.on\('error'/.test(segBody),
    'ws 没有 error 监听 —— 写流报错会冒成 uncaughtException');

  check('downloadSegment 的 data 回调有 settled / destroyed 守卫',
    /if\s*\(\s*settled\s*\|\|\s*cancelled\s*\|\|\s*!ws\s*\|\|\s*ws\.destroyed\s*\)\s*return/.test(segBody),
    'data 回调没有判 settled/destroyed —— 向已销毁的流写入会抛 ERR_STREAM_DESTROYED');

  check('downloadSegment 的 res end 回调判了 settled / destroyed',
    /res\.on\('end'[\s\S]{0,120}if\s*\(\s*settled\s*\|\|\s*!ws\s*\|\|\s*ws\.destroyed\s*\)\s*return/.test(segBody),
    'res end 回调没有守卫 —— 超时后比的 end 仍会去 end 已销毁的流');
}

const failed = results.filter((r) => !r.ok);
  console.log('===== 更新模块测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
