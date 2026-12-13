/* 真实加载 main.js，确认 registerIpc() 不抛异常（0.41.0 启动崩溃的回归测试） */
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-test-'));
process.env.TT_DATA_DIR = tmp;
process.env.TT_NO_DEMO = '1';
delete process.env.TT_DEBUG;

const handlers = {};
/* v0.94.0：收敛后能力数看方法表 */
const methodsOfInFile = () => require(require('path').join(__dirname, '..', 'electron', 'ipc', 'rpc.js')).getRegisteredMethods();
const clip = { value: '' };

const fakeElectron = {
  app: {
    setName() {},
    setAppUserModelId() {},
    setPath() {},
    getPath(p) {
      return path.join(tmp, p);
    },
    requestSingleInstanceLock() {
      return true;
    },
    on() {},
    once() {},
    whenReady() {
      return Promise.resolve();
    },
    quit() {},
    getVersion() {
      return '0.1.0';
    },
    commandLine: { appendSwitch() {} }
  },
  BrowserWindow: class {
    constructor() {
      this.webContents = { send() {}, on() {}, toggleDevTools() {} };
    }
    loadFile() {
      return Promise.resolve();
    }
    once() {}
    on() {}
    show() {}
    isMinimized() {
      return false;
    }
    restore() {}
    focus() {}
  },
  ipcMain: {
    handle(channel, fn) {
      if (handlers[channel]) {
        throw new Error("Attempted to register a second handler for '" + channel + "'");
      }
      handlers[channel] = fn;
    }
  },
  clipboard: {
    writeText(t) {
      clip.value = String(t);
    },
    readText() {
      return clip.value;
    },
    clear() {
      clip.value = '';
    }
  },
  shell: { openExternal: async () => true, openPath: async () => '' },
  Tray: class {
    setToolTip() {}
    setContextMenu() {}
    on() {}
    destroy() {}
  },
  Menu: { setApplicationMenu() {}, buildFromTemplate() { return {}; } },
  globalShortcut: { register() {}, unregisterAll() {} },
  dialog: {
    showErrorBox(title, msg) {
      console.error('DIALOG', title, msg);
    },
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true })
  },
  nativeImage: { createFromPath() { return {}; } },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
  }
};

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/**
 * console.warn 收集器（v0.74.7）。
 *
 * 「恢复/启动时清空了不合规的路径」是一条**只存在于日志里**的事实，
 * 不把它接住就无法断言「确实留了线索，而不是静默改状态」。
 * 照样往真实 stderr 打一份，出问题时人工看得到。
 */
const warnings = [];
const realWarn = console.warn;
console.warn = function (...args) {
  warnings.push(args.map((a) => String(a)).join(' '));
  realWarn.apply(console, args);
};

(async () => {
  /**
   * 先造一份「被改过的库」，再让 main.js 走真实启动流程。
   *
   * 为什么必须在这个时间点：v0.74.7 的复核发生在 loadSettings()，
   * 也就是 store.init() 之后、registerIpc() 之前 —— 库里的脏值只能提前塞进去。
   * 直接改 meta.settings 这条路径完全不经过 IPC，正是 restoreFrom 之外的另一个入口。
   */
  const storeMod = require(path.join(__dirname, '..', 'electron', 'store'));
  await storeMod.init(tmp);
  storeMod.setMeta('settings', { jmeterPath: 'C:\\Users\\Public\\evil.cmd' });
  storeMod.persist();
  storeMod.close();

  let crashed = null;
  try {
    require(path.join(__dirname, '..', 'electron', 'main.js'));
    // 等 whenReady 跑完 registerIpc
    await new Promise((r) => setTimeout(r, 2500));
  } catch (e) {
    crashed = String(e && e.message);
  }

  check('main.js 加载不抛异常', !crashed, crashed);
  /* v0.94.0：收敛后只有 rpc:invoke 一条通道，能力数看方法表 */
  check('注册了方法（>90 个能力）', methodsOfInFile().length > 90, methodsOfInFile().length);

  /* ============================================================
   * 启动时复核「会被执行」的路径（v0.74.7）
   *
   * 库里被塞了 jmeterPath=C:\Users\Public\evil.cmd（.cmd 是能被 cmd.exe 执行的），
   * 启动读回来必须被清空 —— 否则「换一份被改过的 data.db」就绕过 restoreFrom 那道复核。
   * ============================================================ */
  /* v0.94.0：收敛后只有 rpc:invoke 一条通道；这里统一兜底调用 */
const callChannel = (ch, payload) =>
  typeof handlers[ch] === 'function'
    ? handlers[ch]({}, payload)
    : handlers['rpc:invoke']({}, { method: ch, payload });

const booted = await callChannel('settings:get', undefined);
  check(
    '启动加载：库里被改过的 jmeterPath 被清空（不是带着脏值跑）',
    booted && booted.jmeterPath === '',
    booted && booted.jmeterPath
  );
  check(
    '启动加载：清空留了日志（含键名 + 为什么），不是静默改状态',
    warnings.some((w) => w.indexOf('jmeterPath') >= 0 && w.indexOf('已清空') >= 0),
    warnings
  );

  // 落盘：拿库文件再开一次，确认磁盘上就已经是空值（否则下次启动又读到脏值）
  {
    const initSqlJs = require(path.join(__dirname, '..', 'node_modules', 'sql.js'));
    const SQL = await initSqlJs({
      locateFile: (f) =>
        path.join(path.dirname(require.resolve(path.join(__dirname, '..', 'node_modules', 'sql.js'))), f)
    });
    const disk = new SQL.Database(fs.readFileSync(path.join(tmp, 'data.db')));
    const rows = disk.exec("SELECT v FROM meta WHERE k = 'settings'");
    let diskSettings = {};
    try {
      diskSettings = JSON.parse(rows[0].values[0][0]);
    } catch (e) {
      diskSettings = {};
    }
    disk.close();
    check('启动加载：清空结果已落盘（重新打开库读不到恶意路径）', diskSettings.jmeterPath === '', diskSettings.jmeterPath);
  }

  // 空值不能被误判：本机没装工具时这四个键就是空串，不许因此反复 warn
  const warnsBefore = warnings.filter((w) => w.indexOf('已清空') >= 0).length;
  await callChannel('app:init', undefined);
  check('启动加载：空值不触发新的清空日志（空串 = 自动探测，合法）', warnings.filter((w) => w.indexOf('已清空') >= 0).length === warnsBefore, warnings);

  /* 关键通道存在 */
  for (const ch of ['data:openDir', 'data:openWorkspace', 'data:genFile', 'codescan:modules', 'demo:count']) {
    /* v0.94.0：收敛后只有 rpc:invoke 一条通道，能力要在方法表里 */
  const methods = methodsOfInFile();
  check('方法存在：' + ch, methods.indexOf(ch) >= 0, 'missing');
  }

  /* 两个 open 通道语义分开 */
  check(
    'data:openDir 和 data:openWorkspace 是两个方法（不是同一个 fn）',
    (function () {
      const rpc = require(require('path').join(__dirname, '..', 'electron', 'ipc', 'rpc.js'));
      const reg = rpc.__routerOf();
      const a = reg && reg.methods.get('data:openDir');
      const b = reg && reg.methods.get('data:openWorkspace');
      return !!(a && b && a.fn !== b.fn);
    })(),
    'same fn'
  );

  /* v0.95.0：这个套件自己管 store 生命周期，这里只容忍删不掉（临时目录留着无妨） */
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { console.warn('临时目录没删干净（不影响结果）'); }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 启动回归测试 =====');
  console.log('handler 数:', Object.keys(handlers).length);
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('崩了:', e && e.message);
  process.exit(1);
});