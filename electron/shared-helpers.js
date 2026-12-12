'use strict';
/**
 * shared-helpers.js —— 多个 IPC 域共用的后端辅助逻辑。
 *
 * 从 main.js 搬迁而来，行为与搬迁前完全一致。
 * 这几个函数被 3 个以上的域用到（app / settings / jmx / jmxgen / jtl），
 * 放这里而不是塞进某一个域，避免域与域之间互相 require。
 *
 * 注意：settings 是 main.js 里的活对象（loadSettings() 会整体替换），
 * 所以这里一律由调用方传进来，**不在本模块里缓存**。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { assertCommandPath, buildCmdExeInvocation } = require('../shared/shell-safety');
const { resolveKind: resolveWeatherKind, normalizeDensity: resolveWeatherDensity } = require('../shared/weatherFx');
const { isInsideRoot } = require('./scan-rules');

function publicSettings(settings) {
  return {
    projectDir: settings.projectDir || '',
    javaHome: settings.javaHome || '',
    pythonPath: settings.pythonPath || '',
    mvnPath: settings.mvnPath || '',
    themeColor: settings.themeColor || 'purple',
    bgImage: settings.bgImage || '',
    bgOpacity: settings.bgOpacity === undefined ? 85 : settings.bgOpacity,
    bgTextMode: settings.bgTextMode || 'auto',
    bgOverlay: settings.bgOverlay === undefined ? 35 : settings.bgOverlay,
    bgOverlayColor: settings.bgOverlayColor === 'light' ? 'light' : 'dark',
    autoLockMinutes: settings.autoLockMinutes,
    clipboardClearSeconds: settings.clipboardClearSeconds,
    openCopyPassword: settings.openCopyPassword !== false,
    // 备份保留份数：每日备份与 jmx 写回共用（默认 10，范围 1..100）
    backupKeep: settings.backupKeep === undefined ? 10 : settings.backupKeep,
    closeAction: settings.closeAction === 'quit' ? 'quit' : 'tray',
    workspaceDir: settings.workspaceDir || '',
    casesDir: settings.casesDir || '',
    jmxDir: settings.jmxDir || '',
    reportDir: settings.reportDir || '',
    allureDir: settings.allureDir || '',
    kbDir: settings.kbDir || '',
    notesDir: settings.notesDir || '',
    jmeterPath: settings.jmeterPath || '',
    // 全局当前环境（sites 记录 id，v0.81.0）。空串 = 还没选；界面照实显示「未选环境」
    currentSiteId: settings.currentSiteId || '',
    // 启动 JMeter GUI 时不弹控制台窗口（Windows 换 jmeterw.cmd）。默认开，老配置里没这个键也算开
    jmeterHideConsole: settings.jmeterHideConsole !== false,
    // 背景天气特效：none / snow / rain / sakura。
    // 用 shared/weatherFx.js 的 resolveKind 收口 —— 存进去的脏值（手改过的 state 文件、
    // 以后删掉的档位）到这里就变成 none，界面不用自己再判一遍
    weatherFx: resolveWeatherKind(settings.weatherFx),
    // 特效密度（v0.88.0）：归一收口在这里 —— 脏值 / 越界值一律回落 100，
    // 界面拿到的永远是个 30~200 的整数（滑杆不用自己再夹一次）
    weatherFxDensity: resolveWeatherDensity(settings.weatherFxDensity),
    /*
     * 提示条（v0.90.0）：停留时长按**秒**存（界面滑杆就是 3~20 秒），
     * 归一收口在这里 —— 脏值（没存过 / 手改过的 state / "12" 这种字符串）回落 8，
     * 越界夹进 3~20，保证前端拿到的永远是个可以直接显示的整数秒。
     * 换算成毫秒只在前端喂 tip.ts 那一处做（tipDurationSeconds * 1000）。
     */
    tipDurationSeconds: resolveTipSeconds(settings.tipDurationSeconds),
    // 只有明确的 false 才算关；缺键 / "false" 字符串 / 脏值都按开（老配置没这个键 = 保持老观感）
    tipShowBar: settings.tipShowBar !== false && settings.tipShowBar !== 'false',
    hasPin: !!settings.pin
  };
}

/** 提示停留时长（秒，3~20）：脏值回落 5（v0.91.7 从 8 下调），和 DEFAULT_SETTINGS / 前端 normalizeTipPrefs 对齐 */
const TIP_SECONDS_MIN = 3;
const TIP_SECONDS_MAX = 20;
const TIP_SECONDS_DEFAULT = 5;

function resolveTipSeconds(raw) {
  const n = Math.round(Number(raw));
  if (!isFinite(n) || n <= 0) return TIP_SECONDS_DEFAULT;
  return Math.max(TIP_SECONDS_MIN, Math.min(TIP_SECONDS_MAX, n));
}

/**
 * 探测 JMeter。优先级：
 *   1. 设置里存的路径
 *   2. 环境变量 JMETER_HOME（指向 JMeter 安装目录，不是 bin）
 *   3. PATH 里的 jmeter
 *   4. 常见安装位置（兜底，不保证存在）
 * 探测到就写回设置，否则设置页永远显示空、用户以为没生效。
 */
function detectJmeter(settings, saveSettings) {
  const candidates = [];
  if (settings.jmeterPath) candidates.push(settings.jmeterPath);

  // 环境变量：JMETER_HOME 指向安装目录
  const home = process.env.JMETER_HOME;
  if (home) {
    candidates.push(path.join(home, 'bin', 'jmeter.bat'));
    candidates.push(path.join(home, 'bin', 'jmeter'));
  }

  // PATH 里的 jmeter（Windows 上可能是 .bat 或 .cmd）
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'jmeter.bat'));
    candidates.push(path.join(dir, 'jmeter.cmd'));
  }

  // 常见安装位置兜底
  for (const drive of ['C:', 'D:', 'E:']) {
    for (const ver of ['5.6.3', '5.5', '5.4.3']) {
      candidates.push(path.join(drive + path.sep, `apache-jmeter-${ver}`, 'bin', 'jmeter.bat'));
    }
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      if (settings.jmeterPath !== c) {
        settings.jmeterPath = c;
        try {
          saveSettings();
        } catch (err) {
          /* 存不下也不影响本次使用 */
        }
      }
      return c;
    }
  }
  return '';
}

/**
 * 读 JMeter 版本（不启动 JMeter）。
 * jar 名不带版本号，所以依次试：目录名 → jmeter.properties 里的注释 → jar 的 MANIFEST。
 */
function jmeterVersionOf(batPath) {
  try {
    const home = path.dirname(path.dirname(batPath));
    // 1) 目录名里通常带版本：apache-jmeter-5.4.3
    const m = /jmeter[-_]?([\d]+\.[\d]+(?:\.[\d]+)?)/i.exec(path.basename(home));
    if (m) return m[1];

    // 2) jmeter.properties 顶部注释
    const propsFile = path.join(home, 'bin', 'jmeter.properties');
    if (fs.existsSync(propsFile)) {
      const head = fs.readFileSync(propsFile, 'utf8').slice(0, 2000);
      const pm = /jmeter[- ]?([\d]+\.[\d]+(?:\.[\d]+)?)/i.exec(head);
      if (pm) return pm[1];
    }

    // 3) jar 的 MANIFEST.MF（zip 里找 Implementation-Version）
    const jar = path.join(home, 'lib', 'ext', 'ApacheJMeter_core.jar');
    if (fs.existsSync(jar)) {
      const buf = fs.readFileSync(jar);
      const text = buf.toString('latin1');
      const vm = /Implementation-Version:\s*([\d.]+)/.exec(text);
      if (vm) return vm[1];
    }
    return '';
  } catch (e) {
    return '';
  }
}

/**
 * 启动 JMeter —— 校验 + 探测（同步，纯参数活，不碰子进程）。
 *
 * Windows 上**不能直接 spawn 一个 .bat**：Node 从 CVE-2024-27980 修复后
 * 禁止直接执行批处理文件，会抛 EINVAL。必须经 cmd.exe。
 *
 * 但**不能**开 shell 模式（v0.42.0 的做法）：那条路上 jmxFile 会被拼进
 * 一个字符串，`x.jmx & calc` 就是两条命令。现在用
 * `cmd.exe /d /s /c ""jmeter.bat" "-t" "x.jmx""`，每个参数单独加引号，
 * 并且先校验脚本路径里没有会被 cmd 解释的字符（见 shared/shell-safety.js）。
 *
 * @returns {{ok:false,code:string,message:string} | {ok:true,bat:string,jmeter:string,quiet:boolean,args:string[],cwd:string,command:string}}
 */
function prepareLaunch(settings, saveSettings, jmxFile) {
  /**
   * 先校验入参，再探 JMeter：
   * 非法脚本路径属于「输入错误」，不管本机装没装 JMeter 都该直接拒绝，
   * 否则没装 JMeter 的机器会返回 JMETER_NOT_FOUND，掩盖掉真实的注入尝试。
   */
  let jmx = '';
  if (jmxFile) {
    const jmxCheck = assertCommandPath(jmxFile, 'JMeter 脚本');
    if (!jmxCheck.ok) return { ok: false, code: jmxCheck.code, message: jmxCheck.message };
    jmx = jmxCheck.value;
    if (!fs.existsSync(jmx)) {
      return { ok: false, code: 'JMX_NOT_FOUND', message: '脚本文件不存在：' + jmx };
    }
  }

  const bat = detectJmeter(settings, saveSettings);
  if (!bat) {
    return {
      ok: false,
      code: 'JMETER_NOT_FOUND',
      message: '没找到 JMeter。请到「设置 → 压测」里点「选择…」指定 jmeter.bat 的路径（通常在 JMeter 安装目录的 bin 下）'
    };
  }

  // 命令行注入防线：启动脚本路径也会被拼进命令行，同样过白名单
  const batCheck = assertCommandPath(bat, 'JMeter 启动脚本');
  if (!batCheck.ok) return { ok: false, code: batCheck.code, message: batCheck.message };

  // 真正要 spawn 的脚本：Windows 上优先 jmeterw.cmd（见 resolveJmeterLauncher）
  const launcher = resolveJmeterLauncher(bat, settings);
  if (launcher.exec !== bat) {
    // 换了脚本 = 换了一条要拼进命令行的路径，同样得验（dirname 不做字符清洗）
    const execCheck = assertCommandPath(launcher.exec, 'JMeter 启动脚本');
    if (!execCheck.ok) return { ok: false, code: execCheck.code, message: execCheck.message };
  }

  const args = jmx ? ['-t', jmx] : [];
  // 只用于界面展示与排查（"命令到底是什么"），实际执行走 argv
  const command = [quoteForDisplay(launcher.exec)].concat(args.map(quoteForDisplay)).join(' ');

  /**
   * bat    = 真正要 spawn 的那个脚本（可能是 jmeterw.cmd）
   * jmeter = 用户配置的 jmeter.bat —— 设置页、版本号、启动失败提示都按它说，
   *          免得用户看到「启动失败：找不到 jmeterw.cmd」再去设置里找一个他没配过的东西
   * quiet  = 这次用的是不是「不带控制台」的启动器
   */
  return {
    ok: true,
    bat: launcher.exec,
    jmeter: bat,
    quiet: launcher.quiet,
    args,
    cwd: path.dirname(launcher.exec),
    command
  };
}

/**
 * 挑「真正去 spawn 的那个启动脚本」。
 *
 * 背景（2026-12-08 真机实测，见 _scratch/2026-12-08/probe-jmeter-hide*.cjs）：
 * Windows 上 jmeter.bat 会先起一个 cmd 窗口、再在里面起 java —— 那个黑框是
 * **java.exe 自己的控制台**，不是 cmd 的残影，拉完一直杵在 JMeter 窗口后面。
 * 两条路：
 *   1. spawn 时加 windowsHide: true —— 实测 detached 形态下 3 轮只起来 1 轮，
 *      另外两轮连 java 进程都没有。这条不能用。
 *   2. 换 jmeterw.cmd —— JMeter 官方给 Windows GUI 用的无控制台启动器，它只做两件事：
 *      `set JM_START=start "Apache_JMeter"` + `set JM_LAUNCH=javaw.exe`。
 *      javaw 是 GUI 子系统，压根没有控制台。实测 3/3 起来、零黑框，
 *      `-t 脚本.jmx` 参数照常转发（GUI 标题直接是脚本名）。
 *
 * ⚠️ 只适用于 **GUI**。CLI 压测（-n -t）绝不能用 jmeterw：javaw 没有控制台，
 * 输出和聚合结果全丢。本函数只被 GUI 启动链路（prepareLaunch）调用，别拿去做别的。
 *
 * 找不到 jmeterw.cmd（JMeter 老版本 / 用户指向的是 jmeter.sh）就老实回退 jmeter.bat，
 * 不报错、不提示 —— 少一个黑框不是值得让启动失败的事。
 */
function resolveJmeterLauncher(bat, settings) {
  if (process.platform !== 'win32') return { exec: bat, quiet: false };
  // 设置里明确关掉才不用它；默认开（老配置里没有这个键，undefined 也按开算）
  if (settings && settings.jmeterHideConsole === false) return { exec: bat, quiet: false };
  const w = path.join(path.dirname(bat), 'jmeterw.cmd');
  if (!fs.existsSync(w)) return { exec: bat, quiet: false };
  return { exec: w, quiet: true };
}

/**
 * spawn 的 error → 能直接展示的失败结果（M6）。
 *
 * 为什么单独一段：spawn 的 ENOENT / EACCES **不会同步抛出**，
 * 只会异步 emit('error')。老实现用 try/catch 接它，那两个分支是永远走不到的死代码 ——
 * 启动失败会被报成「启动成功」，用户看着空桌面等 JMeter。
 */
function spawnFailResult(err, bat) {
  const code = (err && err.code) || '';
  let message = (err && err.message) || '启动 JMeter 失败';
  if (code === 'EINVAL') {
    message = '启动失败（EINVAL）：Windows 不允许直接执行 .bat，已改用 cmd.exe 方式；如果仍失败请检查路径是否含特殊字符';
  } else if (code === 'ENOENT') {
    message = '启动失败：找不到 ' + bat + '，请到设置里重新指定';
  } else if (code === 'EACCES') {
    message = '启动失败：没有执行权限，' + bat;
  }
  return { ok: false, code, message };
}

/** 按平台真正 spawn（返回 child 或抛出同步异常） */
function spawnJmeter(plan) {
  if (process.platform === 'win32') {
    const inv = buildCmdExeInvocation(plan.bat, plan.args);
    return spawn(inv.file, inv.args, {
      cwd: plan.cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true
    });
  }
  return spawn(plan.bat, plan.args, { cwd: plan.cwd, detached: true, stdio: 'ignore' });
}

/**
 * 启动 JMeter（同步返回）—— **保留给「只关心入参校验」的调用方**。
 *
 * ⚠️ 它看不到异步失败：spawn 的 ENOENT / EACCES 在返回之后才到。
 * 生产链路（IPC handler）请用下面的 launchJmeterAsync，那个会等到
 * 子进程真的建起来（'spawn' 事件）才回 ok。
 *
 * @param {object} settings
 * @param {Function} saveSettings
 * @param {string} [jmxFile]
 * @param {(result: {ok:false,code:string,message:string}) => void} [onFail] 异步失败回调
 */
function launchJmeter(settings, saveSettings, jmxFile, onFail) {
  const plan = prepareLaunch(settings, saveSettings, jmxFile);
  if (!plan.ok) return plan;

  let child;
  try {
    child = spawnJmeter(plan);
  } catch (err) {
    return spawnFailResult(err, plan.bat);
  }
  // 异步失败：这里至少不能静默 —— 落日志 + 交给调用方决定怎么提示
  child.on('error', (err) => {
    console.error('[jmeter] spawn error', err);
    if (typeof onFail === 'function') {
      try {
        onFail(spawnFailResult(err, plan.bat));
      } catch (e) {
        /* 回调自己炸了不能再连累启动流程 */
      }
    }
  });
  try {
    child.unref();
  } catch (e) {
    /* ignore */
  }
  return launchOk(plan);
}

/** 启动成功的回执（同步/异步两条路共用，口径必须一致） */
function launchOk(plan) {
  return {
    ok: true,
    // jmeter 保持「用户配置的那个」：界面和日志认的是它
    jmeter: plan.jmeter || plan.bat,
    // 真正执行的脚本（Windows 默认是 jmeterw.cmd）+ 是否无控制台
    launcher: plan.bat,
    quiet: !!plan.quiet,
    version: jmeterVersionOf(plan.jmeter || plan.bat),
    command: plan.command
  };
}

/**
 * 启动 JMeter（异步，**生产链路用这个**）。
 *
 * 判成功分两道，缺一不可：
 *   1. Node 的 'spawn' 事件 —— 子进程真的被创建了（execve 成功）；
 *   2. `bin\jmeter.log` 的 mtime 变了 —— JMeter **自己**真的跑起来了。
 *
 * 为什么必须有第 2 道：第 1 道只证明「cmd.exe 被拉起来了」。
 * jmeter.bat 崩在 java 那一行（JDK 版本不符、ApacheJMeter.jar 缺失、被拦），
 * cmd 照样会正常 exit；换成 jmeterw.cmd 之后更隐蔽 —— 它用 `start` 把 javaw 甩出去，
 * cmd 立刻退出，而 javaw 是 GUI 子系统，**报错连个窗口都不给看**。
 * 只有 jmeter.log 是被重写过的，才说明 JVM 真起来了。
 *
 * 失败口径：'error' 事件（ENOENT / EACCES / EINVAL …），或日志在 8 秒内没动静。
 *
 * @returns {Promise<{ok: boolean, code?: string, message?: string, jmeter?: string, version?: string, command?: string}>}
 */
function launchJmeterAsync(settings, saveSettings, jmxFile) {
  const plan = prepareLaunch(settings, saveSettings, jmxFile);
  if (!plan.ok) return Promise.resolve(plan);

  /**
   * 基线必须在 spawn **之前**取：spawn 之后再取，拿到的可能已经是新起那个写过的。
   * 拿不到（文件不存在）就是 0，之后只要出现非 0 也算「动过了」。
   */
  const baseLog = jmeterLogMtimeOf(plan.bat);

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let judging = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    /** 等到日志真的被重写才算起来；等不到就说没起来（不再默认成功） */
    const judge = () => {
      if (judging || settled) return;
      judging = true;
      waitJmeterLog(plan.bat, baseLog, JMETER_READY_TIMEOUT_MS).then((alive) => {
        if (alive) {
          done(launchOk(plan));
          return;
        }
        done(jmeterNotReadyResult(plan, JMETER_READY_TIMEOUT_MS));
      });
    };

    let child;
    try {
      child = spawnJmeter(plan);
    } catch (err) {
      done(spawnFailResult(err, plan.bat));
      return;
    }

    child.once('spawn', () => {
      // JMeter GUI 是用户要留着的独立窗口：detached + unref，主程序退出不连坐
      try {
        child.unref();
      } catch (e) {
        /* ignore */
      }
      judge();
    });
    child.once('error', (err) => {
      console.error('[jmeter] spawn error', err);
      done(spawnFailResult(err, plan.bat));
    });

    // 'spawn' 事件迟迟不来（杀软拦截 / 网络盘上的 exe）：别再像老版本那样直接报成功，
    // 改用日志判活 —— 至少给出一句有依据的话。
    timer = setTimeout(() => {
      // spawn 事件已经来过、判活已经在跑的话，这个兜底定时器只是到点，不该喊话
      if (settled || judging) return;
      console.warn('[jmeter] 等不到 spawn 事件，改用 jmeter.log 判活');
      try {
        child.unref();
      } catch (e) {
        /* ignore */
      }
      judge();
    }, 5000);
    // 同样不 unref：结算时 done() 会清掉，不会拖住主进程
  });
}

/** 「命令发出去了但没起来」的时长上限（毫秒） */
const JMETER_READY_TIMEOUT_MS = 8000;

/**
 * `bin\jmeter.log` 的 mtime（毫秒）；没有这个文件返回 0。
 *
 * 这是判断「JMeter 到底跑没跑起来」唯一可靠的本地信号：
 * 每次启动 JMeter 都会重写这个日志（实测 5.4.3，GUI 与 CLI 都是）。
 */
function jmeterLogMtimeOf(bat) {
  try {
    return fs.statSync(path.join(path.dirname(bat), 'jmeter.log')).mtimeMs;
  } catch (e) {
    return 0;
  }
}

/**
 * 轮询等 jmeter.log 被重写，返回 true/false。
 *
 * 为什么轮询而不是「睡 3 秒看一次」：正常机器 1~2 秒就写完了，
 * 睡满反而让每次点击都慢 3 秒；而慢机器上固定 3 秒又太紧。
 * 轮询两头都占：快的时候立刻返回，慢的时候还有余量。
 */
function waitJmeterLog(bat, baseMtime, timeoutMs) {
  const deadline = Date.now() + (timeoutMs > 0 ? timeoutMs : JMETER_READY_TIMEOUT_MS);
  return new Promise((resolveP) => {
    let timer = null;
    const finish = (v) => {
      if (timer) clearTimeout(timer);
      resolveP(v);
    };
    const tick = () => {
      const now = jmeterLogMtimeOf(bat);
      if (now !== baseMtime && now !== 0) {
        finish(true);
        return;
      }
      if (Date.now() >= deadline) {
        finish(false);
        return;
      }
      /**
       * 这里的定时器**不能 unref**。
       * unref 之后，凡是「await 这个函数」的调用方（测试、CLI 脚本）在等待期间
       * 事件循环会空掉 —— Node 直接静默退出，退出码 0，一行输出都没有。
       * 在 Electron 主进程里看不出来（它一直活着），在裸 Node 里就是「套件零断言」。
       * 结算时会 clearTimeout，所以不会给主进程留下长尾定时器。
       */
      timer = setTimeout(tick, 250);
    };
    tick();
  });
}

/**
 * 「命令发出去了但 JMeter 没起来」的回执。
 *
 * 特意把可操作的话说全：这个状态最容易被当成「软件坏了」，
 * 其实九成是 JDK 版本 / 杀软拦截 / 安装目录不全，日志里写着原因。
 */
function jmeterNotReadyResult(plan, timeoutMs) {
  const sec = Math.round((timeoutMs > 0 ? timeoutMs : JMETER_READY_TIMEOUT_MS) / 1000);
  const dir = path.dirname(plan.bat);
  const log = path.join(dir, 'jmeter.log');
  let message =
    '命令发出去了，但 ' +
    sec +
    ' 秒内 JMeter 没有启动（' +
    log +
    ' 没有更新）。常见原因：JDK 版本不符、ApacheJMeter.jar 缺失、被杀软拦住。';
  if (plan.quiet) {
    // jmeterw 用 javaw，报错连窗口都不给看 —— 提示用户临时关掉开关去看黑框
    message += '可以先把「设置 → 开发环境 → 不弹控制台」关掉再启动一次，黑框里会直接印出 java 的报错。';
  }
  return {
    ok: false,
    code: 'JMETER_NOT_READY',
    message,
    launcher: plan.bat,
    command: plan.command
  };
}

/** 展示用的引号（不做安全承诺，执行走 argv） */
function quoteForDisplay(p) {
  return '"' + String(p) + '"';
}

/* ==========================================================================
 * 路径归属校验：assertPathIn / isPathAllowed
 *
 * 背景（v0.42.0 的安全缺口）：
 *   scan-rules.js 里早就写好了 isInsideRoot()（realpath 归一化、大小写统一、
 *   兄弟目录拒绝），scripts/test-rules.cjs 也测了越界用例 ——
 *   但**全仓零业务调用**，于是所有 `{ root }` / `{ file }` 入参照单全收。
 *   渲染进程传 `C:\Windows\System32\drivers\etc\hosts` 就能让主进程读它、
 *   传任意目录就能让 shell 打开它。
 *
 * 白名单 = 下面三种「可信根」的并集：
 *   1. 当前 settings 里的目录（工作区 / 用例 / jmx / 报告 / allure / 知识库 /
 *      笔记 / 代码项目）—— 用户自己配的，认定可信；
 *   2. 本次会话里 dialog 明确选过的路径（pickDir / pickFile 的返回值）；
 *   3. 本次会话里显式扫描过的**合法**根目录（*:scan 的 root 参数，
 *      见下面的 acceptScanRoot —— v0.50.0 起必须先过盘符根/系统目录校验）。
 *
 * 2 和 3 是**会话内记忆**：关掉程序就清空，不落盘。
 * ========================================================================== */

/** 参与白名单的 settings 字段（都是用户自己配的目录） */
const DIR_SETTING_KEYS = [
  'workspaceDir',
  'casesDir',
  'jmxDir',
  'reportDir',
  'allureDir',
  'kbDir',
  'notesDir',
  'projectDir'
];

/** 会话内可信根（dialog 选的 + 显式扫描的） */
const sessionRoots = new Set();

/**
 * 归一化：存在就 realpath（拆掉符号链接/目录联接），不存在就 resolve。
 * 目录联接是 Windows 上真实存在的绕过手法：`mklink /J link C:\Windows`
 * 之后 `link\System32\...` 字符串上不像越界，realpath 之后才露出来。
 */
function realOrResolve(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  try {
    return fs.realpathSync(s);
  } catch (e) {
    try {
      return path.resolve(s);
    } catch (e2) {
      return s;
    }
  }
}

function addSessionRoot(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  const real = realOrResolve(s);
  if (real) sessionRoots.add(real);
  return real;
}

/**
 * 记住 dialog 里明确选过的路径。
 * 传目录记目录本身；传文件记它所在的目录（openFile 只要放行所在目录）。
 * @param {string} p
 */
function rememberPicked(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  try {
    if (fs.existsSync(s) && fs.statSync(s).isFile()) return addSessionRoot(path.dirname(s));
  } catch (e) {
    /* 路径不存在就按目录处理 */
  }
  return addSessionRoot(s);
}

/* ==========================================================================
 * 扫描种子校验（v0.50.0 的 P0 修复）
 *
 * 为什么要有这一段（别再改回去）：
 *   v0.43.0 把「把 *:scan 的 root 记成本会话可信根」放在了 ipc-guard.js 的
 *   包装层 —— 只要通道名以 :scan 结尾就无条件记，**root 一个字节都没校验**。
 *   于是渲染进程传一次 root='C:\\'，整个盘就成了本会话的可信根，
 *   后面所有 assertPathIn 全部形同虚设（读 hosts、打开任意 exe 都放行）。
 *
 * 现在的分工：
 *   · ipc-guard.js：只做解锁校验，**不再往会话白名单里塞任何东西**；
 *   · 每个 *:scan handler：先 acceptScanRoot(root) ——
 *       盘符根 / 系统目录 → 直接回 OUTSIDE_ROOT（连扫描一起拒绝）；
 *       其余路径 → 只有「存在且真的是目录」才记进会话白名单。
 *
 * 零配置底线（接续指南 §3.1 #6）没变：用户选**任意业务目录**都能扫、都能记，
 * 只挡「盘符根 + 系统目录」这两类不该当种子的路径。
 * ========================================================================== */

/** `C:` / `C:\` / `D:/` 这类「整盘」写法（`C:` 后面不带分隔符也算） */
const DRIVE_ROOT_RE = /^[A-Za-z]:(?:[\\/]{0,2})$/;

/** `\\server\share` / `\\server\share\`：UNC 的共享根同样是「整盘」 */
const UNC_ROOT_RE = /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/;

/**
 * 这个路径是不是「根」——盘符根 / UNC 共享根 / 文件系统根（POSIX 的 `/`）。
 *
 * 为什么要先做字符串判断再 path.resolve：
 *   `path.resolve('C:')` 在 Windows 上会补成「当前盘的工作目录」，
 *   结果看起来像个普通目录，反而绕过了判断。字符串形态先挡一道。
 *
 * @param {string} p
 * @returns {boolean}
 */
function isDriveRoot(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return false;
  if (DRIVE_ROOT_RE.test(s) || UNC_ROOT_RE.test(s)) return true;
  try {
    const abs = path.resolve(s);
    return path.parse(abs).root === abs;
  } catch (e) {
    return false;
  }
}

/**
 * 永远不该当扫描种子的系统目录（Windows 取环境变量，取不到按盘符兜底）。
 *
 * 只列「系统的」：Windows 安装目录、Program Files 两族、ProgramData。
 * **不列用户目录**（桌面 / 文档 / AppData\Local\Temp）——那是用户放业务数据的
 * 地方，列进去就破了「零配置」底线（测试也都在 tmpdir 里跑）。
 *
 * @returns {string[]}
 */
function systemDirs() {
  const out = [];
  const push = (p) => {
    const s = String(p == null ? '' : p).trim();
    if (s) out.push(s);
  };
  if (process.platform === 'win32') {
    push(process.env.SystemRoot);
    push(process.env.windir);
    push(process.env.ProgramFiles);
    push(process.env['ProgramFiles(x86)']);
    push(process.env.ProgramW6432);
    push(process.env.ProgramData);
    // 环境变量可能被清掉（精简启动 / 测试），按系统盘补一份兜底
    const drive = String(process.env.SystemDrive || 'C:')
      .trim()
      .replace(/[\\/]+$/, '');
    push(drive + '\\Windows');
    push(drive + '\\Program Files');
    push(drive + '\\Program Files (x86)');
    push(drive + '\\ProgramData');
  } else {
    for (const d of ['/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys', '/System', '/Library']) push(d);
  }
  return out;
}

/**
 * 这个路径是不是「绝不能当扫描种子」的路径（盘符根 / 系统目录及其子目录）。
 *
 * 走 realpath：`mklink /J win C:\Windows` 之后扫 `win\System32` 字符串上不像
 * 系统目录，归一化之后才露出来（和 isPathAllowed 同一套防绕过思路）。
 *
 * @param {string} p
 * @returns {boolean}
 */
function isForbiddenScanRoot(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return false;
  if (isDriveRoot(s)) return true;
  const real = realOrResolve(s);
  if (!real) return false;
  for (const sys of systemDirs()) {
    const nr = realOrResolve(sys);
    if (!nr) continue;
    if (isInsideRoot(nr, real)) return true;
  }
  return false;
}

/**
 * *:scan 的 root 入参守卫：盘符根 / 系统目录一律拒绝。
 *
 * @param {string} root
 * @returns {null | {ok: false, code: string, message: string}} null = 通过
 */
function assertScanRoot(root) {
  const s = String(root == null ? '' : root).trim();
  if (!s) return null; // 没给 root = 用设置里的目录，不是渲染进程塞的值
  if (!isForbiddenScanRoot(s)) return null;
  return {
    ok: false,
    code: 'OUTSIDE_ROOT',
    message: '盘符根和系统目录不能当扫描根，已拒绝：' + s
  };
}

/**
 * 记住显式扫描过的根目录（带校验）。
 *
 * 为什么允许这种「间接信任」：界面上的「打开文件 / 定位」按钮拿到的路径
 * 来自扫描结果，扫描根本身就是用户给的。不记的话「选了目录 → 打开文件」
 * 这条正常流程会被守卫拦掉。
 *
 * v0.50.0：只有「存在 + 真的是目录 + 不是盘符根/系统目录」才记。
 * 目录不存在时静默跳过 —— 扫描函数自己会回「目录不存在」，
 * 这里不抢它的错误，也不把一个不存在的路径变成可信根。
 *
 * @param {string} p
 * @returns {string} 真正记进去的路径（没记则空串）
 */
function rememberRoot(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s || isForbiddenScanRoot(s)) return '';
  try {
    if (!fs.statSync(s).isDirectory()) return '';
  } catch (e) {
    return '';
  }
  return addSessionRoot(s);
}

/**
 * 扫描种子的统一入口：**校验 + 记住**，一行搞定。
 *
 * 为什么合成一个函数：分成两步（先 assert 再 remember）就有两次漏写的机会 ——
 * 漏 assert 是安全洞，漏 remember 是「选了目录但打不开文件」的功能故障。
 * 各 *:scan handler 只调这一个。
 *
 * @param {string} root
 * @returns {null | {ok: false, code: string, message: string}} null = 通过（合法根已记住）
 */
function acceptScanRoot(root) {
  const bad = assertScanRoot(root);
  if (bad) return bad;
  rememberRoot(root);
  return null;
}

/** 清空会话内记忆（测试用；正常运行只在进程退出时随进程消失） */
function resetSessionRoots() {
  sessionRoots.clear();
}

/** 当前会话记住的根（测试 / 日志用） */
function sessionRootsSnapshot() {
  return Array.from(sessionRoots);
}

/** settings 里的目录（空值跳过） */
function settingsRoots(settings) {
  const s = settings || {};
  const out = [];
  for (const key of DIR_SETTING_KEYS) {
    const v = String(s[key] == null ? '' : s[key]).trim();
    if (v) out.push(v);
  }
  return out;
}

/**
 * 这个路径是否落在允许的根目录内。
 *
 * @param {string} target 待校验路径
 * @param {string[]} [extraRoots] 额外可信根（数据目录、备份目录…）
 * @param {object} [settings] 当前设置；不传则只看会话内记忆和 extraRoots
 * @returns {boolean}
 */
function isPathAllowed(target, extraRoots, settings) {
  const t = String(target == null ? '' : target).trim();
  if (!t) return false;
  const roots = settingsRoots(settings)
    .concat(Array.from(sessionRoots))
    .concat(Array.isArray(extraRoots) ? extraRoots : []);
  const nt = realOrResolve(t);
  if (!nt) return false;
  for (const r of roots) {
    const root = String(r == null ? '' : r).trim();
    if (!root) continue;
    const nr = realOrResolve(root);
    if (nr && isInsideRoot(nr, nt)) return true;
  }
  return false;
}

/**
 * 入参守卫：路径不在白名单内就返回一个**可以直接回给界面**的错误对象。
 *
 * 为什么返回对象而不是抛异常：
 *   这些 handler 的返回约定是 `{ ok:false, message }`，
 *   抛出去会被 Electron 包成 "Error invoking remote method"，用户看不懂。
 *
 * 用法：
 *   const bad = assertPathIn(dir);
 *   if (bad) return bad;
 *
 * @param {string} target
 * @param {string[]} [extraRoots]
 * @param {object} [settings]
 * @returns {null | {ok: false, code: string, message: string}} null = 通过
 */
function assertPathIn(target, extraRoots, settings) {
  const t = String(target == null ? '' : target).trim();
  if (!t) {
    return { ok: false, code: 'BAD_PATH', message: '缺少路径参数' };
  }
  if (isPathAllowed(t, extraRoots, settings)) return null;
  return {
    ok: false,
    code: 'OUTSIDE_ROOT',
    message: '路径不在允许的目录内，已拒绝：' + t
  };
}

/* ==========================================================================
 * 只读「可信根」判定：assertReadablePath
 *
 * 为什么不能只靠 assertPathIn（用户实测的 bug）：
 *   assertPathIn 的信任 = settings 里的目录 ∪ **本会话** dialog 选过 / 扫描过的目录。
 *   第二项是进程内存（sessionRoots），关掉软件就没了。
 *   而「测试执行」记录把报告目录存进了库（runs.reportDir）：头一次归档时
 *   那个目录恰好在会话白名单里，所以解析得开；重开软件再点同一条记录，
 *   会话白名单已经清空，于是稳定报「不在允许范围内」—— 库里存着的东西打不开。
 *
 * 所以给「读 / 解析」单开一条路，落盘的信任源有两种：
 *   1. settings 里的目录（用户自己在设置页填的，本来就在信任链上）；
 *   2. 调用方传进来的 extraRoots —— 目前是库里 runs.reportDir 那些目录：
 *      它们都经过一次成功的 allure:archive，是用户亲手归档、认可过的目录。
 * 会话内记忆**继续认**（原来就有的信任，修 bug 不该顺手把功能面收窄），
 * 但「重启后还能开」靠的是上面两类落盘的根，不是它。
 *
 * 写操作不许走这里：jmx:writeback / *:save / data:genFile 仍然用 assertPathIn。
 * 写放宽的后果是「一个被改过的库能让主进程往任意目录落文件」，读放宽最多是多读了
 * 用户自己归档过的报告目录 —— 两者不是一个量级的风险，所以必须分开两个函数。
 * ========================================================================== */

/**
 * 解析目录的只读守卫。
 *
 * 返回对象而不是抛异常，理由同 assertPathIn：handler 的返回约定是 {ok:false,message}。
 *
 * 判定顺序（顺序本身就是安全性的一部分）：
 *   1. 空 → BAD_PATH
 *   2. 盘符根 / 系统目录 → OUTSIDE_ROOT（**先于**归属判断：
 *      就算 settings 或库里塞了 C:\Windows 这种根，也不该被当成可信根）
 *   3. 不在任何可信根内 → OUTSIDE_ROOT
 *   4. 在可信根内但目录不存在 → DIR_NOT_FOUND（前端才能提示「可能被移动了」）
 *
 * 为什么不先判存在再判归属：那样会给渲染进程一个「任意路径是否存在」的探测器
 * （不存在 = DIR_NOT_FOUND，存在 = OUTSIDE_ROOT）。归属先判，越界路径一律同一种答案。
 *
 * 「不存在」和「越界」用不同 code 分开，是因为前端给的下一步不一样：
 * 前者让用户去设置页重选目录，后者是拒绝执行。
 *
 * @param {string} target 待解析的目录
 * @param {object} [settings] 当前设置
 * @param {string[]} [extraRoots] 额外可信根（库里已归档的 reportDir）
 * @returns {null | {ok: false, code: string, message: string}} null = 通过
 */
function assertReadablePath(target, settings, extraRoots) {
  const t = String(target == null ? '' : target).trim();
  if (!t) return { ok: false, code: 'BAD_PATH', message: '缺少目录参数' };
  if (isForbiddenScanRoot(t)) {
    return { ok: false, code: 'OUTSIDE_ROOT', message: '盘符根和系统目录不能读，已拒绝：' + t };
  }
  if (!isPathAllowed(t, extraRoots, settings)) {
    return {
      ok: false,
      code: 'OUTSIDE_ROOT',
      message: '路径不在允许解析的目录内（用例根 / 报告根 / 知识库根，或库里已归档的报告目录），已拒绝：' + t
    };
  }
  let st = null;
  try {
    st = fs.statSync(t);
  } catch (e) {
    st = null;
  }
  if (!st) {
    // 文案要带上目录本身：用户看到的是「哪一份报告没了」，不是一句干巴巴的失败
    return { ok: false, code: 'DIR_NOT_FOUND', message: '目录不存在：' + t + '（可能已被移动或删除）' };
  }
  if (!st.isDirectory()) {
    return { ok: false, code: 'NOT_A_DIR', message: '要解析的是目录，这里是个文件：' + t };
  }
  return null;
}

/**
 * 会被**真的当可执行文件启动**的四个设置项（v0.74.7 的 High）。
 *
 * 为什么单独管这四个：
 *   设置白名单里其它键最坏也就是样式不对，这四个值会被拿去 spawn ——
 *   jmeterPath 走本文件的 prepareLaunch / spawnJmeter，
 *   pythonPath / mvnPath / javaHome 在 ipc-runner.js、ipc-sniff.js 里拼成路径再执行。
 *   而 settings 是持久化的（store 的 meta 表），backup:restore 之后还会被重新读回来：
 *   一份被改过的备份 = 往下一台机器上植入后门，所以写入和恢复两头都要过这里。
 *
 * 口径按现有 UI 能录进来的形态定（不要求「必须来自 pickFile」，手输也得放行）：
 *   - jmeterPath  EnvCard 的「选择…」筛的就是 bat/cmd/sh/exe，标准用法是指到
 *                 bin\jmeter.bat；.jar 是引擎本体，直接 spawn 不起来，所以不收；
 *   - pythonPath  EnvCard 的下拉只列探测到的 python.exe；
 *   - mvnPath     EnvCard 既能手输也能选，筛选器含 cmd/bat/exe；
 *   - javaHome    EnvCard 的下拉只列 JDK 安装目录（后面要拼 bin\java.exe）。
 *   - 空串一律放行：它表示「不指定，走自动探测」，是合法状态（不是「清除」，清除也是它）。
 */
const EXEC_SETTING_RULES = {
  jmeterPath: {
    label: 'JMeter 启动脚本',
    dir: false,
    expect: '要指向 JMeter 的启动脚本（一般是 …\\apache-jmeter-x.y.z\\bin\\jmeter.bat）',
    ok: (base) => /^jmeter[\w.-]*\.(?:bat|cmd|sh|exe)$/i.test(base)
  },
  pythonPath: {
    label: 'Python 可执行文件',
    dir: false,
    expect: '要指向 python.exe（python3.exe / python3.11.exe 这类也行）',
    ok: (base) => /^python[\w.-]*\.exe$/i.test(base)
  },
  mvnPath: {
    label: 'Maven 启动脚本',
    dir: false,
    expect: '要指向 mvn.cmd / mvn.bat（Windows 上的 Maven 启动脚本）',
    ok: (base) => /^mvn[\w.-]*\.(?:cmd|bat|exe)$/i.test(base)
  },
  javaHome: {
    label: 'JAVA_HOME（JDK 目录）',
    dir: true,
    expect: '要指向 JDK 安装目录（里面还有一层 bin\\java.exe 的那个）',
    ok: null
  }
};

/**
 * 校验一个「会被执行」的路径设置项。
 *
 * 为什么返回对象而不是抛异常：和 assertPathIn 同一个理由 ——
 * 这些 handler 的返回约定是 `{ ok:false, message }`，
 * 抛出去会被 Electron 包成 "Error invoking remote method"，用户看不懂。
 *
 * @param {string} key EXEC_SETTING_RULES 里的键
 * @param {unknown} value 用户填的值（空串 = 自动探测，直接放行）
 * @returns {{ok: true, value: string} | {ok: false, code: string, message: string}}
 */
function checkExecSetting(key, value) {
  const rule = EXEC_SETTING_RULES[key];
  const raw = String(value === undefined || value === null ? '' : value).trim();
  if (!rule) return { ok: true, value: raw };
  if (!raw) return { ok: true, value: '' };

  // 会被 cmd.exe 解释的字符（& | % ! " …）：和 jmx 脚本路径共用同一套判定
  const cmd = assertCommandPath(raw, rule.label);
  if (!cmd.ok) return cmd;
  const target = cmd.value;

  let st = null;
  try {
    st = fs.statSync(target);
  } catch (e) {
    st = null;
  }
  if (!st) {
    return {
      ok: false,
      code: 'EXEC_NOT_FOUND',
      message: '「' + rule.label + '」指向的' + (rule.dir ? '目录' : '文件') + '不存在：' + target
    };
  }
  if (rule.dir) {
    if (!st.isDirectory()) {
      return { ok: false, code: 'EXEC_NOT_A_DIR', message: '「' + rule.label + '」必须是目录，现在指到了文件：' + target };
    }
    return { ok: true, value: target };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'EXEC_NOT_A_FILE', message: '「' + rule.label + '」必须是文件，现在指到了目录：' + target };
  }
  const base = path.basename(target);
  if (!rule.ok(base)) {
    return { ok: false, code: 'EXEC_BAD_NAME', message: '「' + rule.label + '」的文件名不对（' + base + '）：' + rule.expect };
  }
  return { ok: true, value: target };
}

/**
 * 从库里读回设置之后复核一遍这四个可执行路径（backup:restore 用）。
 *
 * 为什么恢复之后必须复核：
 *   恢复是把**外来的 .db** 变成当前库，里面的 settings 一个字节都没校验过。
 *   不通过的清空（回落到自动探测），并且一定留下日志 —— 这是事后唯一能解释
 *   「怎么 JMeter 突然要重新配」的线索。
 *
 * @param {object} settings 活对象（原地改，和 loadSettings 之后的调用方式一致）
 * @returns {string[]} 被清空的键
 */
function recheckExecSettings(settings) {
  const cleared = [];
  if (!settings || typeof settings !== 'object') return cleared;
  for (const key of Object.keys(EXEC_SETTING_RULES)) {
    const raw = settings[key];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const res = checkExecSetting(key, raw);
    if (res.ok) {
      settings[key] = res.value;
      continue;
    }
    console.warn('[settings] 恢复的设置项 ' + key + ' 不合规，已清空：' + res.message);
    settings[key] = '';
    cleared.push(key);
  }
  return cleared;
}

/**
 * 皮肤背景图文件名白名单。
 *
 * **这是一个真实的路径穿越点**：settings.bgImage 被 path.join(skinDir(), bgImage)
 * 直接拼接，传 `..\..\..\Users\x\.ssh\id_rsa` 就能把私钥读成 data URL 回给界面。
 * 所以只接受「basename + 图片扩展名」，其余一律当空处理。
 *
 * @param {string} name
 * @returns {string} 合法文件名，或空串（= 没有背景图）
 */
const SKIN_FILE_RE = /^bg\.(?:png|jpe?g|webp|gif|bmp)$/i;
function safeSkinFileName(name) {
  const raw = String(name == null ? '' : name).trim();
  if (!raw) return '';
  if (raw.indexOf('/') >= 0 || raw.indexOf('\\') >= 0) return '';
  if (path.basename(raw) !== raw) return '';
  if (raw === '.' || raw === '..') return '';
  if (!SKIN_FILE_RE.test(raw)) return '';
  return raw;
}

module.exports = {
  publicSettings,
  detectJmeter,
  jmeterVersionOf,
  prepareLaunch,
  resolveJmeterLauncher,
  jmeterLogMtimeOf,
  waitJmeterLog,
  jmeterNotReadyResult,
  launchJmeter,
  launchJmeterAsync,
  spawnFailResult,
  DIR_SETTING_KEYS,
  rememberPicked,
  rememberRoot,
  isDriveRoot,
  systemDirs,
  isForbiddenScanRoot,
  assertScanRoot,
  acceptScanRoot,
  resetSessionRoots,
  sessionRootsSnapshot,
  settingsRoots,
  isPathAllowed,
  assertPathIn,
  assertReadablePath,
  EXEC_SETTING_RULES,
  checkExecSetting,
  recheckExecSettings,
  safeSkinFileName
};