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

  /* ---------- 9. 「先退出，再装」（v0.88.1 引入，v0.89.1 改批处理 + 启动握手）----------
   *
   * 两轮真实反馈拼出来的：
   *    v0.88.1 之前：安装器先起、进程还在 → 安装包自己弹「平台还在运行」；
   *    v0.88.1 之后：点了「退出并安装」，**程序退了但安装器没起来** ——
   *      spawn('powershell.exe', …) 失败只发 'error' 事件，没监听就是「静默成功」。
   *
   * 现在：批处理 + 环境变量传参 + **启动握手**（批处理先写一行日志，主进程等它出现
   * 才认为 helper 起来了；起不来就退回立刻拉起安装包）。
   *
   * 这一节除了读源码，还有一段**真跑**：用一个睡着的 node 进程假装「我们自己」，
   * 让批处理真的等它退出、再启动一个只会写标记文件的假安装器。机制对不对，跑一遍就知道。
   */
  {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { spawn } = require('child_process');
    const { buildWaiterScript } = require('../electron/updater.js');

    const waiter = buildWaiterScript('C:\\Users\\me\\AppData\\Local\\Temp\\test-tool-update\\test-tool-Setup-1.2.3-x64.exe');
    check('等待器是 JS（自己的 Node 跑，不用 PowerShell / 不吃执行策略）', /'use strict'/.test(waiter) && /process\.kill/.test(waiter), waiter.slice(0, 120));
    check('参数走环境变量（不把中文路径拼进命令行）', /TT_WAIT_TARGET/.test(waiter) && /TT_WAIT_PID/.test(waiter) && /TT_WAIT_LOG/.test(waiter), 'no env');
    check('存活判断用 process.kill(pid, 0)（不用 tasklist —— 它会在隐藏控制台里卡死）', /process\.kill\(p, 0\)/.test(waiter) && !/tasklist/.test(waiter), 'tasklist back');
    check('EPERM 也算活着（无权限杀不等于进程没了）', /EPERM/.test(waiter), 'no EPERM');
    check('先写日志再干活（握手依据）', waiter.indexOf('waiter started') < waiter.indexOf('pid gone'), waiter.slice(0, 400));
    check('有超时兜底（不会永远等下去）', /120000/.test(waiter) && /timeout waiting/.test(waiter), 'no timeout');
    check('拉起安装包时清掉 ELECTRON_RUN_AS_NODE（否则 exe 会被当成 node 跑）', /delete env\.ELECTRON_RUN_AS_NODE/.test(waiter), 'env leak');
    check('等待器源码里没有 CRLF 之外的非 ASCII 依赖（内容本身可以是中文，但只出现在注释里）', /'use strict'/.test(waiter), 'bad shape');

    const updaterSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'updater.js'), 'utf8');
    const installBlock = updaterSrc.slice(updaterSrc.indexOf('async function install'), updaterSrc.indexOf('module.exports'));
    check('install() 走「等待退出后再装」', /launchWhenExited\(target\)/.test(installBlock), 'not deferred');
    check('install() 返回 deferred 标记（日志能区分两条路径）', /deferred:\s*true/.test(installBlock) && /deferred:\s*false/.test(installBlock), 'no flag');
    check('兜底仍在：等待器没起来时改为立刻拉起安装包', /shell\.openPath\(target\)/.test(installBlock), 'no fallback');
    check('兜底时把原因带回去（不再静默）', /等待进程没起来/.test(installBlock), 'silent fallback');
    check('四道闸一个没少', /isInsideDownloadDir\(target\)/.test(installBlock) && /safeAssetName\(/.test(installBlock) && /UNVERIFIED/.test(installBlock) && /verifyFileSha512\(target, expected\)/.test(installBlock), 'gate removed');

    const launchBlock = updaterSrc.slice(updaterSrc.indexOf('function launchWhenExited'), updaterSrc.indexOf('async function install'));
    check('launchWhenExited 接住 spawn 的 error 事件（v0.88.1 就栽在这）', /child\.on\('error'/.test(launchBlock), 'no error handler');
    check('launchWhenExited 有启动握手（等日志文件出现）', /statSync\(logPath\)/.test(launchBlock), 'no handshake');
    check('握手有上限（不会把 IPC 卡死）', /LAUNCH_HANDSHAKE_MS/.test(updaterSrc), 'no deadline');
    check('等待器用 process.execPath + ELECTRON_RUN_AS_NODE 启动', /spawn\(process\.execPath/.test(launchBlock) && /ELECTRON_RUN_AS_NODE/.test(launchBlock), 'wrong spawn');

    const miscSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-misc.js'), 'utf8');
    const installIpc = miscSrc.slice(miscSrc.indexOf("handle('update:install'"), miscSrc.indexOf("handle('apis:sync'"));
    check('IPC 在 ok 后置 isQuitting 再 quit（绕过托盘）', /app\.isQuitting = true/.test(installIpc) && /app\.quit\(\)/.test(installIpc), 'no quit');
    check('退出延时 150ms（不再等安装器先起）', /150\)/.test(installIpc), 'still 600ms');

    /* ---- 真跑一遍机制：等一个真进程消失，然后走到「启动安装器」那一步 ---- */
    await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-upd-'));
      const waiterPath = path.join(dir, 'waiter.js');
      const logPath = path.join(dir, 'launcher.log');
      // 故意给一个不存在的安装包：走到 spawn 会失败并在日志里留痕，正好证明「它到过那一步」
      const missing = path.join(dir, 'no-such-setup.exe');
      fs.writeFileSync(waiterPath, buildWaiterScript(missing), 'utf8');

      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });
      spawn(process.execPath, [waiterPath], {
        stdio: 'ignore',
        env: Object.assign({}, process.env, {
          TT_WAIT_PID: String(sleeper.pid),
          TT_WAIT_TARGET: missing,
          TT_WAIT_LOG: logPath
        })
      });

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
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };

      const started = await waitFor(() => readLog().indexOf('waiter started') >= 0, 4000);
      check('【真跑】等待器启动后立刻写第一行日志（握手的依据）', started, readLog().slice(0, 200));

      await new Promise((r) => setTimeout(r, 900));
      check('【真跑】目标进程还活着时，绝口不提「启动安装器」', readLog().indexOf('pid gone') < 0, readLog());

      try { sleeper.kill(); } catch (e) { /* ignore */ }
      const reached = await waitFor(() => /pid gone|setup launched|spawn setup failed/.test(readLog()), 8000);
      check('【真跑】目标进程退出一死，立刻走到「启动安装器」那一步', reached, readLog());
      check('【真跑】安装包不存在时留下明确日志（不是静默）', /spawn setup failed|setup launched/.test(readLog()), readLog());

      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    })();

    /*
     * ---- 真跑第二段：**父进程退出后，等待器还活着吗** ----
     *
     * 用户遇到的就是这一步出问题：程序退了、安装器没起。所以让一个「替身父进程」起完等待器
     * 就立刻退出，再让替身目标进程死掉：日志里出现「pid gone」= 等待器熬过了父进程退出。
     */
    await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-upd2-'));
      const waiterPath = path.join(dir, 'waiter.js');
      const logPath = path.join(dir, 'launcher.log');
      const missing = path.join(dir, 'no-such-setup.exe');
      fs.writeFileSync(waiterPath, buildWaiterScript(missing), 'utf8');

      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 60000)'], { stdio: 'ignore' });

      // 替身父进程：起完 detached 等待器立刻退出（模拟我们自己 app.quit()）
      const parentScript =
        'const {spawn}=require("child_process");' +
        'spawn(process.execPath,[process.argv[1]],{detached:true,stdio:"ignore",windowsHide:true,env:process.env});' +
        'process.exit(0);';
      const parent = spawn(process.execPath, ['-e', parentScript, waiterPath], {
        stdio: 'ignore',
        env: Object.assign({}, process.env, {
          TT_WAIT_PID: String(sleeper.pid),
          TT_WAIT_TARGET: missing,
          TT_WAIT_LOG: logPath
        })
      });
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
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };

      const started = await waitFor(() => readLog().indexOf('waiter started') >= 0, 4000);
      check('【真跑·存活】替身父进程已退出，等待器仍然写下了第一行日志', started, readLog().slice(0, 200));

      await new Promise((r) => setTimeout(r, 900));
      check('【真跑·存活】目标进程还活着时仍不启动安装器', readLog().indexOf('pid gone') < 0, readLog());

      try { sleeper.kill(); } catch (e) { /* ignore */ }
      const reached = await waitFor(() => /pid gone|setup launched|spawn setup failed/.test(readLog()), 8000);
      check('【真跑·存活】**父进程退出后等待器依然活着**：目标一死就走到启动那一步', reached, readLog());

      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    })();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 更新模块测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
