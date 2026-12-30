'use strict';

const { app, BrowserWindow, ipcMain, clipboard, shell, Tray, Menu, globalShortcut, dialog, nativeImage, protocol, net, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const store = require('./store');
const demo = require('./demo');
const updater = require('./updater');
const todoReminder = require('./todo-reminder');
const sharedHelpers = require('./shared-helpers');
const ipcGuard = require('./ipc-guard');
const navGuard = require('./nav-guard');
const workspaceDerive = require('./workspace-derive');
// 设置项的唯一事实源（v0.95.0）：默认值 / 归一 / 白名单 / 下发清单都在那张表上
const settingsSchema = require('../shared/settings-schema');
// app:// 协议（v0.97.0）：让页面有正常 origin，为将来的 ESM 拆包铺路；
// 这一版只换加载方式，产物仍是单个 IIFE，功能零变化。
const appProtocol = require('./app-protocol');

/**
 * 本文件（以及 ipc-misc 的 update:install）会在 app 上挂一个自定义标记。
 *
 * `isQuitting` **不是** Electron 的 API，是我们自己的约定：托盘菜单「退出」和
 * 「装完更新主动退出」都会先把它置 true，好让 `createWindow` 里那条
 * `win.on('close')` 认出「这次是真要退」，从而不把窗口缩到托盘。
 *
 * 为什么不给整个 app 标 any（ipc-deps.js 里那么做是因为那边是裸透传）：
 * 这里 app 的方法（getPath / quit / on…）都用得上，标 any 等于把
 * 「你把 app.getPathh 拼错了」这种错也一并放过。所以只把多出来的那一个字段
 * 声明出来，其余仍走 Electron 自己的类型。
 *
 * @typedef {import('electron').App & {isQuitting?: boolean}} AppWithQuitFlag
 */

/** @type {AppWithQuitFlag} */
const appWithFlag = app;

/** 回退开关：万一 app:// 在某个环境白屏，用 TT_LEGACY_FILE_PROTOCOL=1 先跑起来 */
const USE_APP_PROTOCOL = String(process.env.TT_LEGACY_FILE_PROTOCOL || '') !== '1';

/*
 * 必须在 app ready **之前**注册特权 —— 晚了 Electron 会忽略，
 * 表现是 app:// 被当成普通未知协议，页面白屏且控制台只说 "Failed to load"。
 *   standard     —— 有正常的 origin（app://bundle），CSP 的 self 才有意义
 *   secure       —— 视为安全上下文（crypto.subtle / 剪贴板 API 等要用）
 *   supportFetchAPI / corsEnabled —— 将来 ESM import() 必须靠这两项
 */
if (USE_APP_PROTOCOL) {
  try {
    // Electron 45 起特权注册在 protocol 上（app.registerSchemesAsPrivileged 已移除）
    appProtocol.registerPrivileged(protocol);
  } catch (e) {
    console.error('[app://] 特权注册失败，将回退 file://', e);
  }
}

const DEBUG = process.env.TT_DEBUG === '1';
if (DEBUG) app.commandLine.appendSwitch('remote-debugging-port', '9222');

const APP_NAME = '测试工作台';
app.setName(APP_NAME);
app.setAppUserModelId('com.testtool.workbench');

let win = null;
let tray = null;
let locked = true;
/** @type {Record<string, any>} */
let settings = {};
/** 待办到期提醒控制器（v1.23.0）：whenReady 里 startTodoReminder() 创建 —— 零 Electron 依赖的内核在 ./todo-reminder.js */
let todoReminderCtl = null;
/** 当前正在跑的代码任务 id（runner:output 事件要用） */
let currentRunId = '';
let initialized = false;

/**
 * 上一次 loadSettings() 清掉了哪几个「会被真的执行」的路径设置（v0.74.7）。
 *
 * 为什么记在这里而不是让 backup:restore 自己再查一遍：
 *   恢复流程就是「换库 → loadSettings()」，复核已经跟着 loadSettings 跑完了。
 *   再查第二遍只会查到空结果，回执就会谎报「什么都没清」（第一次跑测试就是这么炸的）。
 *   所以唯一事实源是 loadSettings 里那一次复核，这里只负责把结论留下。
 */
let lastExecPathsCleared = [];

/**
 * 默认目录：放在「文档」下，跟着用户走。
 * 不写死 D:\你的工作区 —— 换机器/换人 clone 下来，首次启动指向自己的文档目录。
 * 用户可以在设置里改成任意路径，改完存库，这里只是首次启动的兜底。
 */
function defaultWorkspaceDir() {
  try {
    return path.join(app.getPath('documents'), '测试工作台');
  } catch (e) {
    return '';
  }
}

/**
 * 默认设置值：**从 shared/settings-schema.js 派生**（v0.95.0 收口）。
 *
 * 这里原来是 31 个键的手写对象，和 ipc-settings.js 的 allowed 白名单、
 * shared-helpers.js 的 publicSettings() 是三份要人工对齐的清单 ——
 * 漏一处不报错，只表现为「设置改了不生效」。
 * 现在唯一事实源是 shared/settings-schema.js 的 SETTINGS 表：
 * 加一个设置只改那一处，默认值 / 归一规则 / 能不能写 / 下发不下发跟着一起变。
 *
 * 各键的含义（备份保留份数管两处、closeAction 为什么默认 tray、
 * workspaceDir 的 1 级→2 级推导、tipDurationSeconds 的 3~20 …）都写成
 * schema 表上的注释了，读设置项定义请直接看那个文件。
 */
const DEFAULT_SETTINGS = settingsSchema.DEFAULTS;

function resolveDataDir() {
  if (process.env.TT_DATA_DIR) return process.env.TT_DATA_DIR;
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (portableDir && fs.existsSync(path.join(portableDir, 'portable.marker'))) {
    return path.join(portableDir, 'data');
  }
  return path.join(app.getPath('appData'), APP_NAME);
}

// Chromium 运行时数据（缓存、锁文件）也要落在可写目录，否则单实例锁会拿不到
const DATA_DIR = (() => {
  try {
    const dir = resolveDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const runtime = path.join(dir, 'runtime');
    fs.mkdirSync(runtime, { recursive: true });
    app.setPath('userData', runtime);
    return dir;
  } catch (e) {
    return app.getPath('userData');
  }
})();

/**
 * 日志上限（P2-7）：startup.log / debug.log 都是「一直 append、从来没删」。
 *
 * 一份 2026-12 的实测：debug.log 12 KB，跑一年就是几 MB；更麻烦的是
 * 堆栈里带着绝对路径（`C:\Users\<用户名>\AppData\Roaming\…`）和调用参数 ——
 * 我们给窗口标题打码、给 AI 出口脱敏，却把明文路径写进了同目录的日志。
 *
 * 所以两条一起改（写前脱敏 + 超过上限砍半）。
 *
 * 实现**不在这个文件里**：脱敏 + 上限只有一份，在 electron/store.js
 * （`scrubLogText` / `appendLogFile`，两个都要被 main 和 store 自己写日志用）。
 * 抄第二份就是「改一处漏五处」的老毛病，P0-1 那批问题全是这么来的。
 */

/**
 * 启动诊断日志：无条件写（不依赖 TT_DEBUG）。
 * 出问题时看 %APPDATA%\测试工作台\startup.log 就知道卡在哪一步。
 */
function logStartup(msg) {
  store.appendLogFile(path.join(DATA_DIR, 'startup.log'), msg);
}

/**
 * 调试日志（TT_DEBUG=1 才写）。堆栈 / 路径一律过脱敏（P2-7）。
 *
 * 单独一个入口是必须的：原来 6 处直接往 debug.log 追加（各自拼字符串、各自带堆栈），
 * 改一处漏五处（脱敏就白做了）。
 */
function debugLog(msg) {
  store.appendLogFile(path.join(DATA_DIR, 'debug.log'), msg);
}

/** 日志文本脱敏（转发 store 那一份，别在 main 里再抄一套） */
function scrubLogText(text) {
  return store.scrubLogText(text);
}

/** 自检关闭标记：`TT_SELFCHECK` 只在非正式包上生效（P3-6） */
function selfcheckEnabled() {
  if (String(process.env.TT_SELFCHECK || '') !== '1') return false;
  try {
    /* 正式包（asar 打包）一律禁用：这个开关的作用是排查白屏，
       但它会把 body 前 100 字写进 cwd 下的 _selfcheck.json —— 那不是该进正式包的能力 */
    if (app && app.isPackaged) return false;
  } catch (e) {
    return false;
  }
  return true;
}

/**
 * 单实例锁（P2，2026-11-29 评审）。
 *
 * 老写法的问题：锁失败只调了一次 app.quit()，**模块继续往下跑** ——
 * app.whenReady() 照样注册、store.init 照样开库、registerIpc 照样注册 100 多个通道、
 * 窗口/tray/热键照样建。第二个实例于是在退出前先把数据目录、端口、热键全抢一遍，
 * 极端情况下两个进程同时写同一个 sqlite（这次另一个代理在做的「数据目录 pid 锁」
 * 才是那件事的正解；这里只管 Electron 自己的单实例锁）。
 *
 * 现在：锁失败 → 提示一句 → 立刻结束本模块，初始化链一步都不走。
 * （CommonJS 里顶层 return 是合法的，等价于「这个模块到此为止」。）
 */
if (!app.requestSingleInstanceLock()) {
  // 锁失败时给明确提示：首次用户不知道有托盘，会以为启动失败
  try {
    dialog.showMessageBoxSync({
      type: 'info',
      title: '测试工作台已在运行',
      message: '程序已经在运行了',
      detail: '如果没看到窗口，请检查系统托盘（右下角），或按 Ctrl+Alt+T 唤起。',
      buttons: ['知道了']
    });
  } catch (e) {
    /* 弹框失败也要退出 */
  }
  logStartup('single instance lock failed, quit without initializing');
  app.quit();
  /*
   * v0.100.0：这里的顶层 `return` 是**故意的**（CommonJS 模块顶层 return 合法，
   * 等价于"本模块到此为止"，初始化链一步都不走）。
   * Node 实测确认：只执行到 app.quit()，后面的 whenReady / store.init 都不跑。
   *
   * tsc 在 allowJs 下按 ESM 语义判，报 TS1108「return outside function」—— 是误报。
   * 改结构不行：后面有大量模块级声明，包进 IIFE 会改变作用域。
   * 所以用带理由的 @ts-expect-error；它要求下一行**确实有错**，
   * 哪天 tsc 不报了，这条注解本身会变红提醒我们删掉。
   */
  // @ts-expect-error CommonJS 顶层 return 合法，tsc 按 ESM 判属误报（见上）
  return;
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

function loadSettings() {
  const saved = store.getMeta('settings', {}) || {};
  settings = Object.assign({}, DEFAULT_SETTINGS, saved);

  /**
   * 目录推导（1 级 → 2 级）收口在 electron/workspace-derive.js。
   *
   * 优先级：
   *   1. 用户显式配的 2 级目录（他自己填的，一个字都不动）
   *   2. 工作区下的子目录（settings.workspaceDir + 子目录名）
   *   3. 默认的「文档\测试工作台」
   *
   * 老实现是「先填默认值、再按工作区推导」，而推导条件是 if (!settings[key]) ——
   * 默认值已经把字段填满，工作区推导永远不生效（这就是「配了工作区子目录不动」的一半原因）。
   * 现在一处实现（workspace-derive.js）两个入口共用：启动时补默认值（不建目录），
   * 用户在设置页改工作区时立即重算 + 建目录（见 ipc-settings.js 的 settings:set）。
   */
  workspaceDerive.applyStartupDefaults(settings, defaultWorkspaceDir());

  /**
   * 备份保留份数生效（数据层 + jmx 写回共用一个数）。
   * 这里收一次：设置里存了脏值（比如手改 settings 成 0）也不能变成「一份都不留」。
   */
  settings.backupKeep = store.setBackupKeep(settings.backupKeep);
  settings.autoBackup = store.setAutoBackup(settings.autoBackup);

  // 代码项目目录：默认 {文档}\Project（和「文档\测试工作台」同级）
  if (!settings.projectDir) {
    const base = defaultWorkspaceDir();
    const guess = path.join(path.dirname(base || ''), 'Project');
    if (base && fs.existsSync(guess)) settings.projectDir = guess;
  }

  locked = !!settings.pin;

  /**
   * 四个「会被真的执行」的路径复核（v0.74.7）。
   *
   * backup:restore 之后已经复核过一次，但这里是同源的另一半：
   * 直接改 meta.settings（或拿一份被改过的 data.db 顶替整库）根本不经过 IPC，
   * 启动时读回来就生效。所以读完立刻过一遍，不合规的清空。
   *
   * 清空后必须 **立刻落盘**：不落盘的话下次启动又读到同一个脏值。
   * 空串（= 走自动探测，本机还没装工具时就是它）在 recheckExecSettings 里已经跳过，
   * 不会反复 warn。这里刻意不弹窗 —— 启动弹窗是噪音，日志里留一行够排查了。
   */
  lastExecPathsCleared = sharedHelpers.recheckExecSettings(settings);
  if (lastExecPathsCleared.length) saveSettings();

  return settings;
}

function saveSettings() {
  store.setMeta('settings', settings);
  store.persist();
}

function assertUnlocked() {
  if (locked) {
    /**
     * LOCKED 这个 code 是和 ipc-guard / rpc.js 约定的：IPC 层看到它就不再包装，
     * 原样抛回渲染层（域模块据此提示「请先解锁」而不是「未知错误」）。
     * TS 的 Error 上没有 code，所以这里显式声明一次。
     *
     * @type {Error & {code?: string}}
     */
    const err = new Error('已锁定，请先解锁');
    err.code = 'LOCKED';
    throw err;
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.ico');
  /** app 自己的页面目录（导航护栏用） */
  const distDir = path.join(__dirname, '..', 'dist');
  win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: APP_NAME,
    backgroundColor: '#f4f5fa',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      /**
       * sandbox: true（v0.43.0）
       *
       * 原来是 false，等于渲染进程崩了就是个普通进程。preload.js 只用
       * contextBridge + ipcRenderer（**没有任何 Node 模块 require**），
       * 沙箱里完全够用。改完必须回归 preload 的 window.api 是否仍然可用
       * （test-security.cjs 静态校验 preload 不依赖 Node，真机由冒烟覆盖）。
       */
      sandbox: true,
      spellcheck: false
    }
  });

  /**
   * 导航护栏（High：markdown 外链 → RCE）
   *
   * 知识库/笔记的 markdown 用 innerHTML 渲染，DOMPurify 会保留 <a href>。
   * 没有这两道口子的话：点外链 → 窗口导航到 evil.com → 那个页面还握着
   * 已注入的 window.api → 直接调任意 IPC（导出整库、装更新）。
   *
   * 规则：
   *   - will-navigate：只放行 app 自己的 file:// 页面（dist/ 下），其余拦掉，
   *     http/https 的转系统浏览器；
   *   - setWindowOpenHandler：一律 deny（不新开窗），http/https 同样转
   *     shell.openExternal —— 外部页面永远进不了这个 BrowserWindow。
   */
  win.webContents.on('will-navigate', (event, url) => {
    if (navGuard.isAppUrl(url, distDir)) return;
    event.preventDefault();
    logStartup('blocked navigation: ' + url);
    if (navGuard.isExternalUrlAllowed(url)) {
      shell.openExternal(url).catch(() => {});
    }
  });

  // typeof 兜底：测试桩里的 webContents 只实现了最小接口
  if (typeof win.webContents.setWindowOpenHandler === 'function') {
    win.webContents.setWindowOpenHandler(({ url }) => {
      logStartup('blocked window.open: ' + url);
      if (navGuard.isExternalUrlAllowed(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
  }

  Menu.setApplicationMenu(null);
  /*
   * v0.97.0：默认走 app://（正常 origin）；回退开关打开时仍用 file://。
   * 两条路径都保留是有意的 —— 白屏时用户能立刻自救，而不用等我发新版。
   */
  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  if (USE_APP_PROTOCOL) {
    win.loadURL(appProtocol.entryUrl()).catch((e) => {
      console.error('[app://] loadURL 失败，回退 file://', e);
      logStartup('[app://] loadURL 失败，回退 file://: ' + ((e && e.message) || e));
      win.loadFile(distIndex);
    });
  } else {
    logStartup('[app://] 已按 TT_LEGACY_FILE_PROTOCOL=1 回退 file://');
    win.loadFile(distIndex);
  }

  /**
   * 窗口显示的三重保险。
   *
   * 原来只有 `ready-to-show` 一个触发点，如果它没触发（渲染进程加载失败、
   * GPU 崩溃、事件在监听器绑定前就发了），窗口永远不出现——但进程活着、
   * 托盘有图标，用户会以为启动失败。
   */
  let shown = false;
  const showOnce = (reason) => {
    if (shown || !win) return;
    shown = true;
    logStartup('window shown (' + reason + ')');
    win.show();
  };

  win.once('ready-to-show', () => showOnce('ready-to-show'));

  // 保险 1：加载失败也要显示，让用户看到错误而不是黑屏
  win.webContents.on('did-fail-load', (e, code, desc, url) => {
    logStartup('did-fail-load code=' + code + ' desc=' + desc + ' url=' + url);
    showOnce('did-fail-load');
  });

  /*
   * 启动自检（v0.97.0，只在 TT_SELFCHECK=1 时生效）。
   *
   * app:// 换掉 file:// 之后，最坏的表现是白屏，而日志里只有一句 did-fail-load。
   * 这个钩子把页面真实状态写进 json，用来区分：
   *   协议没加载 / IPC 没起来 / React 挂载失败 —— 三种白屏原因，一眼分得清。
   * 正常启动不写任何文件。
   *
   * P3-6：它会把 `document.body.innerText` 前 100 字写进 cwd 下的 _selfcheck.json ——
   * 页面里可能有记录标题、客户名、内网地址。两道收口：
   *   ① **正式包（app.isPackaged）直接禁用**：排查白屏的能力不该随安装包发出去；
   *   ② 开发模式下写之前过 scrub（路径折叠 + 正则打码），不把页面明文原样落盘。
   */
  if (selfcheckEnabled()) {
    const outFile = path.join(process.cwd(), '_selfcheck.json');
    win.webContents.on('did-finish-load', async () => {
      try {
        const info = await win.webContents.executeJavaScript(
          'JSON.stringify({' +
            'href: location.href,' +
            'origin: location.origin,' +
            'title: document.title,' +
            'hasApi: typeof window.api === "object",' +
            'rootChildren: (document.getElementById("root")||{children:[]}).children.length,' +
            'hasSidebar: !!document.querySelector(".sidebar"),' +
            'hasNavItem: !!document.querySelector(".nav-item"),' +
            'navCount: document.querySelectorAll(".nav-item").length,' +
            'bootDone: !document.getElementById("boot") || document.getElementById("boot").className.indexOf("done")>=0,' +
            'bodyHead: (document.body.innerText||"").slice(0,100)' +
            '}'
        );
        /* 写盘前 scrub：bodyHead / title 可能带记录标题、客户名、内网地址 */
        const parsed = JSON.parse(info);
        if (parsed && typeof parsed === 'object') {
          for (const k of Object.keys(parsed)) {
            if (typeof parsed[k] === 'string') parsed[k] = scrubLogText(parsed[k]);
          }
        }
        fs.writeFileSync(outFile, JSON.stringify({ ok: true, info: parsed }, null, 2), 'utf8');
        logStartup('[selfcheck] 页面状态已写入 ' + outFile);
      } catch (e) {
        try {
          fs.writeFileSync(
            outFile,
            JSON.stringify({ ok: false, error: scrubLogText(String((e && e.message) || e)) }, null, 2),
            'utf8'
          );
        } catch (e2) {
          /* 忽略 */
        }
      }
    });
  }

  // 保险 2：渲染进程崩溃也要显示
  win.webContents.on('render-process-gone', (e, details) => {
    logStartup('render-process-gone reason=' + (details && details.reason));
    showOnce('render-process-gone');
  });

  // 保险 3：3 秒还没 ready 就强制显示（宁可白屏也别让用户以为没启动）
  setTimeout(() => {
    if (!shown) {
      logStartup('3s timeout, forcing show');
      showOnce('timeout');
    }
  }, 3000);

  win.on('closed', () => {
    win = null;
  });

  /**
   * 点 X 时的行为，由设置 closeAction 决定：
   *   'tray'  → 隐藏到托盘（程序继续跑，热键/托盘能唤回）
   *   'quit'  → 直接退出程序
   * 默认 'tray'：本地工具常驻托盘更顺手（热键 Ctrl+Alt+T 随时唤）。
   */
  win.on('close', (e) => {
    const action = settings.closeAction === 'quit' ? 'quit' : 'tray';
    if (action === 'quit') return; // 走默认关闭流程
    if (appWithFlag.isQuitting) return; // 托盘菜单「退出」时放行
    e.preventDefault();
    win.hide();
    logStartup('window hidden to tray');

    /**
     * 首次缩托盘时提示一次。
     *
     * 为什么需要：
     *   用户点 X 后以为关了，实际进程还在（托盘的正常行为）。
     *   结果装新版本时看到「程序正在运行」觉得是 bug（踩坑 #93）。
     *   提示一次就能让用户记住「缩托盘 = 还在跑」。
     *
     * 只提示一次，之后不再打扰。
     */
    if (!settings.trayHintShown) {
      settings.trayHintShown = true;
      try {
        store.setMeta('settings', settings);
        store.persist();
      } catch (err) {
        /* 存不上也不影响功能 */
      }
      try {
        if (tray && typeof tray.displayBalloon === 'function') {
          tray.displayBalloon({
            title: '已缩到托盘，程序还在跑',
            content: '右键托盘图标可退出；Ctrl+Alt+T 唤回窗口。装新版本前记得先退出。'
          });
        }
      } catch (err) {
        logStartup('tray balloon failed: ' + (err && err.message));
      }
    }
  });

  if (DEBUG) {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12') win.webContents.toggleDevTools();
    });
  }
}

/**
 * v1.16.0：全局快捷窗（Quick Palette）—— 托盘「快速搜索」与全局热键 Ctrl+Alt+K 共用。
 *
 *   1. 把主窗口拉起来：被最小化先 restore，再 show + focus；
 *   2. 往渲染层发 `palette:open`，由 src/components/QuickPalette.tsx 打开搜索浮层。
 *
 * 锁屏（locked === true）时**只把窗口显示出来**（看到的是锁屏页），绝不下发 palette:open ——
 * 否则浮层会越过锁屏让人搜到记录。
 *
 * 窗口不存在时要先 createWindow()。新窗口的渲染层还没订阅事件（要等 boot 完成、
 * 解锁态下 QuickPalette 挂载并打上 data-tt-palette="ready" 标记），所以这里等
 * did-finish-load 之后再轮询这个标记，就绪才发；等不到也最多等 8 秒后补发一次。
 */
function openQuickPalette() {
  /** 把窗口拉起来；窗口不存在 / 已销毁返回 false */
  const reveal = (w) => {
    if (!w) return false;
    if (typeof w.isDestroyed === 'function' && w.isDestroyed()) return false;
    if (typeof w.isMinimized === 'function' && w.isMinimized()) w.restore();
    w.show();
    w.focus();
    return true;
  };

  const notify = (w) => {
    if (locked) return; // 锁屏期间绝不下发 palette:open
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return;
    try {
      w.webContents.send('palette:open');
    } catch (e) {
      logStartup('palette:open send failed: ' + ((e && e.message) || e));
    }
  };

  if (win) {
    reveal(win);
    notify(win);
    return;
  }

  /* 窗口不存在（极少见：窗口被真正销毁但进程还在）→ 新建，等渲染层订阅好了再发 */
  createWindow();
  const created = win;
  if (!created || !created.webContents) return;
  if (locked) return; // 新窗口显示的是锁屏页，不发 palette:open

  let sent = false;
  const fire = () => {
    if (sent) return;
    sent = true;
    if (win !== created) return;
    notify(created);
  };
  const probe = (attempt) => {
    if (sent) return;
    if (win !== created) return;
    if (typeof created.isDestroyed === 'function' && created.isDestroyed()) return;
    if (attempt >= 80) {
      fire();
      return;
    }
    let check = null;
    try {
      if (typeof created.webContents.executeJavaScript === 'function') {
        check = created.webContents.executeJavaScript(
          "document.documentElement.getAttribute('data-tt-palette') === 'ready'"
        );
      }
    } catch (e) {
      check = null;
    }
    if (check && typeof check.then === 'function') {
      check.then(
        (ok) => {
          if (ok) fire();
          else setTimeout(() => probe(attempt + 1), 100);
        },
        () => setTimeout(() => probe(attempt + 1), 100)
      );
      return;
    }
    /* 没有 executeJavaScript（测试桩等）：给渲染层一点挂载时间后直接发 */
    setTimeout(fire, 300);
  };
  if (typeof created.webContents.once === 'function') {
    created.webContents.once('did-finish-load', () => probe(0));
  } else {
    setTimeout(fire, 300);
  }
}

function createTray() {
  const trayPath = path.join(__dirname, '..', 'build', 'tray.png');
  if (!fs.existsSync(trayPath)) return;
  try {
    tray = new Tray(nativeImage.createFromPath(trayPath));
    tray.setToolTip(APP_NAME);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: () => { if (win) { win.show(); win.focus(); } else createWindow(); } },
        { label: '快速搜索  Ctrl+Alt+K', click: () => openQuickPalette() },
        { label: '立即锁定', click: () => { locked = true; if (win) win.webContents.send('app:locked'); } },
        { type: 'separator' },
        { label: '退出', click: () => { appWithFlag.isQuitting = true; app.quit(); } }
      ])
    );
    tray.on('double-click', () => {
      if (win) {
        win.show();
        win.focus();
      }
    });
  } catch (e) {
    console.error('[tray] init failed', e);
  }
}

/**
 * 注册所有 IPC 域。
 *
 * 每个域一个模块，放在 electron/ipc/ 下，模块导出 register(deps)。
 * 这里按文件名排序自动加载 —— 以后新增域不用再回来改 main.js。
 *
 * 为什么这么改（踩坑 #103）：
 *   新增通道和已有通道撞名（data:openDir 注册两次），
 *   Electron 第二次注册直接抛异常，应用启动崩溃。
 *   现在通道清单由 scripts/test-ipc-unique.cjs 扫整个 electron 目录兜住，
 *   重复一定在测试阶段就被拦住。
 *
 * deps 里只放各域真正需要的东西：
 *   - 模块级对象（ipcMain/app/store/dialog/shell/path/fs/clipboard）
 *   - 运行期状态一律用函数取值（getWindow/getSettings/isLocked/setLocked），
 *     因为 win / settings 会被重新赋值，直接传引用会拿到旧值
 *   - 跨域共用的 helper 从 shared-helpers.js 来
 *
 * **handle(channel, fn) 是唯一的注册方式**（v0.43.0）：
 *   默认要求已解锁，白名单在 electron/ipc-guard.js 里。
 *   各域模块一律用 `const { handle } = deps` 注册通道，不再直接 ipcMain.handle ——
 *   否则「锁屏不是安全边界」那个缺口会立刻回潮（scripts/test-ipc-unique.cjs 有护栏）。
 */
/*
 * v0.93.0（评审 P2 · 143 通道收敛）：所有域注册改走领域路由。
 * 域模块里的 `handle(channel, fn)` 一行没改 —— deps 注入的 handle 现在是 router.route，
 * 它做同样的事（注册同名通道 + 锁定门禁 + 错误整形），额外登记进 methods 表供 rpc:invoke 使用。
 */
function buildRouter(base) {
  const guard = require('./ipc-guard');
  const { createRouter } = require('./ipc/rpc');
  return createRouter({
    ipcMain: base.ipcMain,
    createHandle: guard.createHandle,
    needsUnlock: guard.needsUnlock,
    assertUnlocked: base.assertUnlocked
  });
}

function registerIpc() {
  const dir = path.join(__dirname, 'ipc');
  /** 路径守卫额外放行的根：数据目录自己（含 backups/、skin/） */
  const extraRoots = () => [DATA_DIR, store.backupDir].filter(Boolean);

  /**
   * 库里已经被用户认可的报告目录（runs.reportDir）。
   *
   * 为什么从库里取而不是从会话白名单取：会话白名单是内存，重启即空，
   * 而「测试执行」记录是落盘的 —— 用户第二天打开软件还点同一条记录，
   * 靠的就是这里。目录来源是 allure:archive / 压测报告导入，都经过一次
   * 主进程自己的解析 + 用户点「归档 / 导入」，属于既有的信任链。
   *
   * 走 listPage(limit:Infinity) 的理由同 ipc-allure.js 的 readAllRuns：
   * 老的 list() 有 5000 条上限，记录一多，早期归档的报告目录就「无端越界」了。
   * 退化路径（只实现了 list 的注入方）拿 list 的结果，至少不比以前差。
   */
  const recordedReportDirs = () => {
    let rows = [];
    try {
      if (typeof store.listPage === 'function') {
        rows = (store.listPage('runs', { limit: Infinity }) || {}).items || [];
      } else if (typeof store.list === 'function') {
        rows = store.list('runs') || [];
      }
    } catch (e) {
      // 库还没初始化（启动竞态）不该把解析入口整个打死：退回「只认会话 / 设置根」的老行为
      return [];
    }
    const out = [];
    for (const r of rows) {
      const d = r && r.data && r.data.reportDir;
      const s = String(d == null ? '' : d).trim();
      if (s) out.push(s);
    }
    return out;
  };

  const router = buildRouter({ ipcMain, assertUnlocked });

  const deps = {
    ipcMain,
    dialog,
    shell,
    app,
    store,
    path,
    fs,
    clipboard,
    getWindow: () => win,
    getSettings: () => settings,
    publicSettings: () => sharedHelpers.publicSettings(settings),
    loadSettings,
    saveSettings,
    dataDir: DATA_DIR,
    resolveDataDir,
    isLocked: () => locked,
    setLocked: (value) => {
      locked = !!value;
    },
    assertUnlocked,
    /**
     * 统一注册入口（默认带解锁守卫）。
     * 白名单见 electron/ipc-guard.js 的 UNLOCK_WHITELIST。
     */
    // v0.93.0：router.route 承担原来的 createHandle 职责（+ methods 表 + 观测）
    handle: router.route,
    /**
     * 路径归属守卫：不在「设置里的目录 / 会话内选过扫过的目录 / 数据目录」内
     * 一律返回 { ok:false, code:'OUTSIDE_ROOT' }。
     * 用法：`const bad = assertPathIn(dir); if (bad) return bad;`
     */
    assertPathIn: (target, moreRoots) =>
      sharedHelpers.assertPathIn(target, extraRoots().concat(Array.isArray(moreRoots) ? moreRoots : []), settings),
    isPathAllowed: (target, moreRoots) =>
      sharedHelpers.isPathAllowed(target, extraRoots().concat(Array.isArray(moreRoots) ? moreRoots : []), settings),
    /**
     * 「只读解析」的路径守卫：比 assertPathIn 多认「库里已归档的报告目录」，
     * 所以重开软件还能点开历史报告（reportDir 的持久化信任，见 shared-helpers.js）。
     * 只给解析类通道用；任何会落盘的通道仍然用上面的 assertPathIn。
     */
    assertReadablePath: (target) => sharedHelpers.assertReadablePath(target, settings, extraRoots().concat(recordedReportDirs())),
    /** 库里已归档的报告目录（测试 / 排查用：想确认到底是哪些目录被当成可信根） */
    recordedReportDirs,
    /** dialog 选过 / 显式扫描过的目录记进本会话白名单 */
    rememberPicked: sharedHelpers.rememberPicked,
    rememberRoot: sharedHelpers.rememberRoot,
    /**
     * backup:restore 之后要回报「这次恢复清掉了哪几个执行路径」（v0.74.7）。
     * 复核本体在 loadSettings() 里（恢复流程必然会走它），这里只读结论 ——
     * 另起一次复核只会查到空结果，然后谎报「什么都没清」。
     */
    lastClearedExecPaths: () => lastExecPathsCleared,
    detectJmeter: () => sharedHelpers.detectJmeter(settings, saveSettings),
    jmeterVersionOf: sharedHelpers.jmeterVersionOf,
    /**
     * M6：注入**异步版**启动（launchJmeterAsync）。
     * 同步版的 spawn error 是异步事件、抓不到，启动失败会被报成成功；
     * 异步版等到子进程真的建起来（'spawn' 事件）才回 ok，ENOENT/EACCES 一律判失败。
     */
    launchJmeter: (jmxFile) => sharedHelpers.launchJmeterAsync(settings, saveSettings, jmxFile),
    logStartup
  };
  /* ---------- v0.93.0：统一分发 + 调用观测 ---------- */
  /* 唯一保留的 IPC 通道：所有方法都从这里进（v0.94.0 收敛） */
  router.route('rpc:invoke', async (event, payload) => router.invoke(event, payload), { ipc: true });
  /*
   * 这里不传第三个参数 `{ ipc: true }`：
   *   route() 的 opts 缺省 = 只登记进 methods 表，**不**注册独立 IPC 通道。
   *   debug:ipcStats 是纯诊断入口（preload / 渲染层零引用），不需要独立通道，
   *   需要时经 rpc:invoke 分发即可。
   *
   * v0.100.0：rpc.js 的 route() 已补上 `@param {{ ipc?: boolean }} [opts]`，
   * 所以这里不再需要 @ts-expect-error。
   */
  router.route('debug:ipcStats', async () => ({ ok: true, stats: router.snapshot() }));

  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js')).sort()) {
    const mod = require(path.join(dir, f));
    if (typeof mod.register === 'function') mod.register(deps);
  }
}

/**
 * 把 store.init() 的返回值整理成一行写进 startup.log（P1-3）。
 *
 * 为什么值得单独写：init 会告诉我们三件「启动时发生过但界面上看不见」的事
 *   - 结构版本从几升到几、跑了哪些迁移脚本、迁移前的备份在哪
 *   - integrity_check 的结果（库是不是烂了）
 *   - 是不是回落到了备份（主库坏了才会发生）
 * 以前这些信息全丢（`await store.init(DATA_DIR)` 的返回值没人接），
 * 出问题时只能瞎猜「用户那台机器到底升级过没有」。
 */
function storeInitSummary(info) {
  if (!info) return 'store init 没有返回信息';
  const parts = ['db=' + store.dbPath];
  const m = info.migration;
  if (m) {
    parts.push(`schema v${m.from} → v${m.to}`);
    parts.push(m.ran.length ? '跑了迁移 ' + m.ran.join('/') : '无脚本需要跑');
    if (m.backupFile) parts.push('迁移前备份=' + m.backupFile);
  } else {
    parts.push('schema 未迁移（新库或版本已是最新）');
  }
  if (info.backupFile) parts.push('每日备份=' + info.backupFile);
  if (info.integrity && !info.integrity.ok) parts.push('完整性检查失败=' + info.integrity.messages.join('; '));
  if (info.recovered) parts.push('已回落到备份=' + info.recoveredFrom + (info.quarantined ? '（坏库已隔离到 ' + info.quarantined + '）' : ''));
  return parts.join(' | ');
}

/**
 * 启动问题提示（P1-3）：主库坏了、这一轮跑的是备份，必须让用户知道。
 * 不弹之类的「默默用备份」是最不能接受的那种降级。
 */
function notifyStoreInit(info) {
  if (!info || !info.recovered) return;
  const detail = [
    '主数据库打不开或没通过完整性检查（' + ((info.integrity && info.integrity.messages) || []).join('; ') + '）。',
    '已经自动回落到最近的可用备份：' + path.basename(info.recoveredFrom || ''),
    '坏掉的库文件已保留在备份目录，没有删除。',
    '',
    '备份目录：' + store.backupDir
  ].join('\n');
  logStartup('recovered from backup: ' + info.recoveredFrom);
  if (typeof dialog.showMessageBox !== 'function') return;
  Promise.resolve(
    dialog.showMessageBox(win || undefined, {
      type: 'warning',
      title: '数据库已从备份恢复',
      message: '主数据库有问题，本次使用的是备份数据',
      detail,
      buttons: ['知道了', '打开备份目录'],
      defaultId: 0,
      cancelId: 0
    })
  )
    .then((res) => {
      if (res && res.response === 1) shell.openPath(store.backupDir).catch(() => {});
    })
    .catch(() => {
      /* 提示失败不能影响启动 */
    });
}

/**
 * 待办到期提醒（v1.23.0）：每天在设定时刻（settings.todoNotifyTime，默认 09:30）发一条 Windows 系统通知，
 * 只汇总「今天到期 + 已逾期（未完成）」的条数；正文不列标题。规则细节见 ./todo-reminder.js 顶部注释。
 *
 * 为什么通知在**主进程**建：渲染层没有系统通知能力；主进程在托盘常驻期间一直活着，窗口隐藏着也能弹。
 * 点击通知：把窗口叫出来（从托盘隐藏 / 最小化里恢复）并发 'todos:open'，渲染层 App.tsx 订阅后跳到待办看板。
 */
function showTodoReminderNotice(payload) {
  try {
    if (typeof Notification !== 'function') return false;
    if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) return false;
    const n = new Notification({ title: payload.title, body: payload.body });
    n.on('click', () => {
      try {
        if (!win) createWindow();
        if (!win) return;
        if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
        win.show();
        win.focus();
        win.webContents.send('todos:open');
      } catch (e) {
        logStartup('todo reminder click failed: ' + ((e && e.message) || e));
      }
    });
    n.show();
    return true;
  } catch (e) {
    logStartup('todo reminder notify failed: ' + ((e && e.message) || e));
    return false;
  }
}

function startTodoReminder() {
  try {
    if (todoReminderCtl) return;
    // 设置对象每次 loadSettings 会被整体换掉：闭包里实时读变量（不能先取出来存着，那会读到启动时的旧值）
    const live = () => /** @type {any} */ (settings);
    todoReminderCtl = todoReminder.createTodoReminder({
      stateFile: path.join(DATA_DIR, todoReminder.STATE_FILE),
      // 全部未删除待办；已删除的记录 listPage 默认就不返回
      listTodos: () => (store.listPage('todos', { limit: 0 }).items || []),
      getEnabled: () => {
        return (/** @type {any} */ (settingsSchema.normalizeAll({ todoNotify: live().todoNotify }))).todoNotify !== false;
      },
      getNotifyTime: () => todoReminder.normalizeClock(live().todoNotifyTime),
      notify: showTodoReminderNotice,
      log: (line) => logStartup('todo-reminder: ' + line)
    });
    todoReminderCtl.start();
    logStartup('todo reminder started');
  } catch (e) {
    logStartup('todo reminder start failed: ' + ((e && e.message) || e));
  }
}

app.whenReady().then(async () => {
  logStartup('=== app ready, version=' + app.getVersion() + ' ===');

  /* v0.97.0：把 app:// 挂到 dist 目录上（回退开关打开时跳过） */
  if (USE_APP_PROTOCOL) {
    try {
      appProtocol.install(app, { protocol, net, distDir: path.join(__dirname, '..', 'dist'), logger: logStartup });
      logStartup('[app://] 已启用，入口 ' + appProtocol.entryUrl());
    } catch (e) {
      console.error('[app://] 安装失败，回退 file://', e);
      logStartup('[app://] 安装失败: ' + ((e && e.message) || e));
    }
  }
  let initInfo = null;
  try {
    initInfo = await store.init(DATA_DIR);
    logStartup('store init ok | ' + storeInitSummary(initInfo));
    loadSettings();
    logStartup('settings loaded, casesDir=' + settings.casesDir);

    /**
     * 更新缓存自动清理：上个版本留下的安装包、更新小窗的脚本/日志都在临时目录里。
     * 启动时没有下载/待安装，能删的直接删；仍被占用的跳过并留给下次，不能影响开库和建窗。
     */
    try {
      const cache = updater.cleanup();
      if ((cache.removed && cache.removed.length) || (cache.skipped && cache.skipped.length)) {
        logStartup('update cache: removed=' + (cache.removed || []).length + ', skipped=' + (cache.skipped || []).length);
      }
    } catch (e) {
      logStartup('update cache cleanup failed: ' + ((e && e.message) || e));
    }

    /**
     * 首次启动写入示例数据（只写一次）。
     *
     * 放这里而不是 registerIpc 之后：
     *   窗口创建时会读列表，示例数据得在那之前就落库，
     *   否则首屏空白、要手动刷新才看得到。
     */
    try {
      // 测试时可设 TT_NO_DEMO=1 关掉（否则测试库会混进示例数据）
      if (process.env.TT_NO_DEMO === '1') {
        logStartup('demo seed disabled by TT_NO_DEMO');
      } else {
      const demoRoot = path.join(DATA_DIR, 'demo');
      const seed = demo.seedDemo(store, demoRoot);
      if (seed.seeded) {
        logStartup('demo seeded: ' + seed.records + ' records, files=' + JSON.stringify(seed.files));
        store.persist();
      } else {
        logStartup('demo already seeded, skip');
      }
      }
    } catch (e) {
      // 示例数据写失败不能影响启动
      logStartup('demo seed failed: ' + (e && e.message));
    }

    registerIpc();
    logStartup('ipc registered');
    createWindow();
    logStartup('window created');
    // 主库坏了才提示（要用备份、坏文件在哪），正常启动不打扰
    notifyStoreInit(initInfo);
    createTray();
    logStartup('tray created');
    try {
      globalShortcut.register('Control+Alt+T', () => {
        if (!win) createWindow();
        else {
          win.show();
          win.focus();
        }
      });
    } catch (e) {
      /* 热键被占用时忽略 */
    }
    /*
     * v1.16.0：全局快捷窗 Ctrl+Alt+K。
     * 被别的程序占用时 register 返回 false（不抛错）—— 记一行日志就好，静默降级：
     * 托盘菜单「快速搜索  Ctrl+Alt+K」是同一入口，仍然可用。
     */
    try {
      const paletteShortcutOk = globalShortcut.register('Control+Alt+K', () => openQuickPalette());
      if (!paletteShortcutOk) logStartup('global shortcut Control+Alt+K not registered (occupied or failed)');
    } catch (e) {
      logStartup('global shortcut Control+Alt+K failed: ' + ((e && e.message) || e));
    }
    initialized = true;
    // 待办到期提醒（v1.23.0）：启动即查一次（到点时没开 → 现在补发当天一条），之后内核每 30 秒看一次表
    startTodoReminder();
    logStartup('startup complete');
    if (DEBUG) debugLog('ready, db=' + store.dbPath);
  } catch (err) {
    logStartup('FATAL ' + ((err && err.stack) || err));
    debugLog('FATAL ' + ((err && err.stack) || err));
    dialog.showErrorBox('启动失败', String((err && err.stack) || err));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  store.close();
  app.quit();
});

/**
 * 退出前把**本进程起的子进程树**统一杀掉（M2）。
 *
 * 为什么要收口成一个函数：以前散在各处、而且 runner.cancelAll() 全仓零调用点 ——
 * 在跑的 Maven / Groovy / pytest 子进程树在主进程退出后继续活着，
 * 占着 target/ 和端口，下次启动直接报「文件被占用」。
 *
 * 这里杀什么、不杀什么：
 *   · runner 管的代码调试任务（mvn / java / python）→ 杀，`taskkill /T /F` 连树杀；
 *   · JMeter GUI（shared-helpers.launchJmeter）→ **不杀**：detached 启动的独立窗口，
 *     用户自己关。退出时连它一起杀等于把用户正在看的 JMeter 也关了；
 *   · 浏览器嗅探 / Playwright 会话 → 归 ipc-sniff.js 域自己管（它有自己的 before-quit），
 *     这里不重复处理，免得两处各杀一半。
 *
 * @returns {{pending: number, done: Promise<number>}} pending = 同步就能知道「有没有东西在跑」
 */
function shutdownChildProcesses() {
  let runnerRef;
  try {
    // 懒 require：单测里 main.js 被加载时不必把 runner 也拽起来
    runnerRef = require('./runner');
  } catch (e) {
    logStartup('shutdown: require runner failed: ' + (e && e.message));
    return { pending: 0, done: Promise.resolve(0) };
  }
  try {
    // runningCount() 是同步的：没东西在跑就不拦退出（不给用户加无谓延迟）
    const pending = typeof runnerRef.runningCount === 'function' ? runnerRef.runningCount() : 0;
    const done = Promise.resolve(runnerRef.cancelAll()).then((n) => (typeof n === 'number' ? n : pending));
    return { pending, done };
  } catch (e) {
    logStartup('shutdown: cancelAll failed: ' + (e && e.message));
    return { pending: 0, done: Promise.resolve(0) };
  }
}

/** 退出流程最多等这么久（taskkill 卡在杀软/网络盘上时也不能让程序退不掉） */
const QUIT_KILL_TIMEOUT = 3000;

/** before-quit 只允许「拦一次」：防止 preventDefault + 二次 quit 造成的退出循环 */
let quitting = false;

app.on('before-quit', (event) => {
  /**
   * 先做同步收尾：store.flushPersist() 是「用户最后那笔修改」，绝不能被下面的
   * 异步等子进程拖住（哪怕 taskkill 卡住，数据也已经落盘了）。
   *
   * 用 flushPersist 而不是 persist()（v0.73，评审报告 D5/D2）：
   *   1) 它会把还压在 400ms 防抖队列里的那笔改动**立刻**写掉 ——
   *      退出前 400ms 内改的东西，persist() 根本不在队列里等它；
   *   2) 它顺带取消指数退避重试定时器并回 {ok, state}，不会在磁盘满时
   *      把异常抛进退出流程（那会让「退出」变成「卡住 + 弹错误」）。
   * 返回值的 ok 仍然要记：写失败就是用户最后那次修改真丢了。
   */
  let finalPersist = null;
  try {
    finalPersist = typeof store.flushPersist === 'function' ? store.flushPersist() : (store.persist(), null);
    if (finalPersist && finalPersist.ok === false) {
      console.error('[main] final persist failed', finalPersist.state && finalPersist.state.lastError);
      debugLog('PERSIST_FAILED ' + ((finalPersist.state && finalPersist.state.lastError) || 'unknown'));
    }
  } catch (e) {
    /**
     * 退出前这一笔写失败 = 用户最后那次修改真丢了，不能静默。
     * 控制台留一份，debug.log 再留一份（用户反馈丢数据时靠它定位）。
     */
    console.error('[main] final persist failed', e);
    debugLog('PERSIST_FAILED ' + ((e && e.stack) || e));
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  globalShortcut.unregisterAll();

  /**
   * 再收子进程（M2）。taskkill 是异步的：有东西在跑就必须
   * preventDefault → 杀完 → app.exit()，否则 taskkill 还没落地主进程就没了（等于没杀）。
   * 没东西在跑时**不拦**，走正常退出流程。
   */
  if (quitting) return;
  quitting = true;

  const shutdown = shutdownChildProcesses();
  if (!shutdown.pending) return;

  event.preventDefault();
  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => resolve(shutdown.pending), QUIT_KILL_TIMEOUT);
    if (t && typeof t.unref === 'function') t.unref();
  });
  Promise.race([shutdown.done, timeout])
    .catch(() => 0)
    .then((n) => {
      if (n) logStartup('before-quit: killed ' + n + ' child process tree(s)');
    })
    .catch(() => {})
    .then(() => {
      // app.exit 跳过后续 will-quit，避免再次进 before-quit 转圈
      try {
        app.exit(0);
      } catch (e) {
        app.quit();
      }
    });
});

app.on('activate', () => {
  if (!win) createWindow();
});

/**
 * 兜底异常（P2，2026-11-29 评审）。
 *
 * 老写法只 console.error —— 打包后的应用没有控制台，等于**静默吞掉**：
 * 用户看到的是「某个功能点了没反应」，我们手里一条线索都没有。
 *
 * 现在三件事，都是「不能默默继续跑」的最低要求：
 *   1. 写 debug.log（带完整堆栈，反馈问题时能直接要这个文件）；
 *   2. 立刻 persist 一次 —— 异常可能已经把内存状态弄脏了，但「脏着落盘」
 *      也比「整段未落盘的修改全丢」好，而且这份快照是排查的第一手现场；
 *   3. 弹一次对话框，明确告诉用户「程序遇到内部错误，请重启」，不要假装没事。
 * 只弹一次：一个异常链会连着抛好几次，弹一堆框反而挡住用户。
 */
let crashNotified = false;

process.on('uncaughtException', (err) => {
  const stack = (err && err.stack) || String(err);
  console.error('[main] uncaught', err);
  debugLog('UNCAUGHT ' + stack);
  logStartup('UNCAUGHT ' + String((err && err.message) || err));
  try {
    store.persist();
  } catch (e) {
    debugLog('PERSIST_FAILED ' + ((e && e.stack) || e));
  }
  if (!crashNotified) {
    crashNotified = true;
    try {
      if (dialog && typeof dialog.showErrorBox === 'function') {
        dialog.showErrorBox(
          '程序遇到内部错误',
          '测试工作台刚刚遇到一个内部错误，请重启程序后再继续。\n\n' +
            '你刚才的输入已经尽量保存了；如果重启后数据不对，把下面的日志文件发给开发：\n' +
            path.join(DATA_DIR, 'debug.log') +
            '\n\n' +
            String((err && err.message) || err)
        );
      }
    } catch (e) {
      /* 弹框失败就只能靠日志了 */
    }
  }
});
