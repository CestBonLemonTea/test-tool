/*
 * test-quick-palette.cjs —— 全局快捷窗 Quick Palette（v1.16.0）验收套件
 *
 * 四块：
 *   1. 纯逻辑（shared/quickPalette.js，Node 直接 require 真跑）：
 *      模块目录、匹配（标题/标签/关键字段/多词/大小写）、分组顺序（模块→记录→动作）、
 *      记录每组限 8 条 + more、空查询只出模块、空态、键盘索引 moveIndex、记录跳转带 focus。
 *   2. 源码契约：main.js 注册 Control+Alt+K / 托盘菜单项 / 发 palette:open / 锁定时不发；
 *      App 挂载在锁屏分支之后；组件订阅 onQuickSearch 并调用取消订阅；preload / api / mock 接口在位；
 *      样式片段落进聚合文件。
 *   3. main.js 真行为（子进程 + stub electron 真加载 electron/main.js，走真实 app ready 启动）：
 *      · 热键 & 托盘「快速搜索」都能发 palette:open 并把窗口 show + focus；
 *      · 最小化时先 restore 再 show；
 *      · 托盘「立即锁定」后（locked=true）热键 / 托盘只显示窗口，绝不发 palette:open；
 *      · 窗口被销毁（win=null）后触发：新建窗口 → did-finish-load → 探测渲染层就绪标记 → 发 palette:open，
 *        did-finish-load 之前不发。
 *   4. 热键被占用（register 返回 false）的独立子进程：启动不抛错、托盘入口仍在且能用。
 *
 * 说明：
 *   · 本套件不改 scripts/lib/suites.cjs（由 lead 统一登记）。
 *   · 子进程走 execFileSync，不会把 main.js 的模块状态带进父进程；每个模式各起一个干净进程。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const MARKER = '@@PALETTE_BOOT@@';

/* ========================================================================== *
 * 子进程入口：stub electron → 真 require electron/main.js → 观察真实启动后的行为
 * ========================================================================== */
async function runBootChild(mode) {
  const tmp = path.join(os.tmpdir(), 'tt-palette-boot-' + process.pid + '-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });

  const handlers = {};
  const state = {
    shortcuts: {},
    registerCalls: [],
    trayTemplate: null,
    windows: [],
    dialogError: ''
  };

  class FakeBrowserWindow {
    constructor() {
      const self = this;
      this._events = {};
      this._minimized = false;
      this._destroyed = false;
      this.calls = [];
      this.sent = [];
      this.execScripts = [];
      this.webContents = {
        on(ch, cb) {
          (self._events['wc:' + ch] = self._events['wc:' + ch] || []).push(cb);
        },
        once(ch, cb) {
          (self._events['wc:once:' + ch] = self._events['wc:once:' + ch] || []).push(cb);
        },
        send(ch, ...args) {
          self.sent.push({ channel: ch, args });
        },
        executeJavaScript(script) {
          self.execScripts.push(String(script));
          return Promise.resolve(true);
        },
        setWindowOpenHandler() {},
        toggleDevTools() {}
      };
      state.windows.push(this);
    }
    on(ch, cb) {
      (this._events[ch] = this._events[ch] || []).push(cb);
    }
    once(ch, cb) {
      (this._events['once:' + ch] = this._events['once:' + ch] || []).push(cb);
      if (ch === 'ready-to-show') setTimeout(() => this.fireOnce(ch), 0);
    }
    fireOnce(ch, ...args) {
      const list = this._events['once:' + ch] || [];
      this._events['once:' + ch] = [];
      for (const cb of list) cb(...args);
    }
    fire(ch, ...args) {
      const list = this._events[ch] || [];
      for (const cb of list) cb(...args);
    }
    fireWebContentsOnce(ch, ...args) {
      const list = this._events['wc:once:' + ch] || [];
      this._events['wc:once:' + ch] = [];
      for (const cb of list) cb(...args);
    }
    loadURL() {
      this.calls.push('loadURL');
      return Promise.resolve();
    }
    loadFile() {
      this.calls.push('loadFile');
      return Promise.resolve();
    }
    show() {
      this.calls.push('show');
    }
    hide() {
      this.calls.push('hide');
    }
    focus() {
      this.calls.push('focus');
    }
    isMinimized() {
      return this._minimized;
    }
    restore() {
      this.calls.push('restore');
      this._minimized = false;
    }
    isDestroyed() {
      return this._destroyed;
    }
    destroy() {
      this._destroyed = true;
    }
  }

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
        return '1.16.0';
      },
      commandLine: { appendSwitch() {} }
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle(channel, fn) {
        handlers[channel] = fn;
      }
    },
    clipboard: { writeText() {}, readText: () => '', clear() {} },
    shell: { openExternal: async () => true, openPath: async () => '' },
    Tray: class {
      setToolTip() {}
      setContextMenu(menu) {
        /* Menu.buildFromTemplate 的桩返回 { template }，真实 Electron 返回 Menu 实例 */
        state.trayTemplate = Array.isArray(menu) ? menu : (menu && Array.isArray(menu.template) ? menu.template : null);
      }
      on() {}
      destroy() {}
      displayBalloon() {}
    },
    Menu: {
      setApplicationMenu() {},
      buildFromTemplate(template) {
        return { template };
      }
    },
    globalShortcut: {
      register(accel, cb) {
        state.registerCalls.push(accel);
        state.shortcuts[accel] = cb;
        /* 模拟「被别的程序占用」：Electron 的 register 此时返回 false，不抛错 */
        if (mode === 'occupied' && accel === 'Control+Alt+K') return false;
        return true;
      },
      unregisterAll() {}
    },
    protocol: {
      registerSchemesAsPrivileged() {},
      handle() {},
      unhandle() {},
      isProtocolHandled: () => false
    },
    dialog: {
      showErrorBox(title, msg) {
        state.dialogError = title + ': ' + msg;
      },
      showSaveDialog: async () => ({ canceled: true }),
      showOpenDialog: async () => ({ canceled: true })
    },
    nativeImage: { createFromPath: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
    }
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return origLoad.apply(this, arguments);
  };

  process.env.TT_DATA_DIR = tmp;
  delete process.env.TT_DEBUG;
  delete process.env.TT_SELFCHECK;
  process.env.TT_NO_DEMO = '1';

  const checks = [];
  const ck = (name, cond, extra) =>
    checks.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, timeoutMs) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return true;
      await sleep(25);
    }
    return false;
  };

  try {
    require(path.join(ROOT, 'electron', 'main.js'));
    const started = await waitFor(
      () => !!state.trayTemplate && state.windows.length > 0 && typeof state.shortcuts['Control+Alt+K'] === 'function',
      15000
    );
    ck('子进程：main.js 完成启动（托盘 / 窗口 / 热键就位）', started, {
      dialogError: state.dialogError,
      windows: state.windows.length,
      registerCalls: state.registerCalls,
      hasTray: !!state.trayTemplate
    });

    if (started) {
      /* 等 ready-to-show 的 show 先发生，免得混进后面的调用记录 */
      await sleep(80);

      const template = state.trayTemplate || [];
      const labels = template.map((i) => i && i.label).filter(Boolean);
      const itemOf = (label) => template.find((i) => i && i.label === label && typeof i.click === 'function');
      const paletteItem = itemOf('快速搜索  Ctrl+Alt+K');

      ck('托盘：模板里有「快速搜索  Ctrl+Alt+K」菜单项', !!paletteItem, labels);
      ck(
        '托盘：顺序为 显示主窗口 → 快速搜索 → 立即锁定',
        labels.indexOf('显示主窗口') >= 0 &&
          labels.indexOf('显示主窗口') < labels.indexOf('快速搜索  Ctrl+Alt+K') &&
          labels.indexOf('快速搜索  Ctrl+Alt+K') < labels.indexOf('立即锁定'),
        labels
      );
      ck(
        '热键：注册了 Control+Alt+K（以及原有的 Control+Alt+T）',
        state.registerCalls.includes('Control+Alt+K') && state.registerCalls.includes('Control+Alt+T'),
        state.registerCalls
      );

      const win = state.windows[0];

      if (mode === 'occupied') {
        /* ---- 热键被占用：register 返回 false ---- */
        ck('占用：启动未因热键失败而报错弹框', !state.dialogError, state.dialogError);
        ck('占用：托盘「快速搜索」仍然存在', !!paletteItem, labels);
        win.sent.length = 0;
        win.calls.length = 0;
        if (paletteItem) paletteItem.click();
        ck(
          '占用：托盘入口仍能打开快捷窗（show + focus + palette:open）',
          win.calls.includes('show') && win.calls.includes('focus') && win.sent.some((m) => m.channel === 'palette:open'),
          { calls: win.calls, sent: win.sent }
        );
      } else {
        /* ---- 正常注册 ---- */
        const hotkey = state.shortcuts['Control+Alt+K'];

        /* 1. 解锁 + 窗口已存在（常驻托盘） */
        win.sent.length = 0;
        win.calls.length = 0;
        hotkey();
        ck('解锁热键：发 palette:open', win.sent.some((m) => m.channel === 'palette:open'), win.sent);
        ck('解锁热键：窗口 show + focus', win.calls.includes('show') && win.calls.includes('focus'), win.calls);
        ck('解锁热键：未最小化时不调用 restore', !win.calls.includes('restore'), win.calls);

        /* 2. 最小化 + 托盘入口 */
        win._minimized = true;
        win.sent.length = 0;
        win.calls.length = 0;
        if (paletteItem) paletteItem.click();
        ck(
          '托盘入口：被最小化时先 restore 再 show',
          win.calls.includes('restore') && win.calls.indexOf('restore') < win.calls.indexOf('show'),
          win.calls
        );
        ck('托盘入口：发 palette:open', win.sent.some((m) => m.channel === 'palette:open'), win.sent);
        ck('restore 之后窗口不再是最小化', win.isMinimized() === false);

        /* 3. 窗口不存在（被销毁）：新建 → did-finish-load → 探到就绪标记 → 发 */
        win.fire('closed');
        const before = state.windows.length;
        win.sent.length = 0;
        hotkey();
        ck('无窗口：重新创建 BrowserWindow', state.windows.length === before + 1, state.windows.length);
        const win2 = state.windows[state.windows.length - 1];
        ck('新窗口：did-finish-load 之前不发 palette:open', !win2.sent.some((m) => m.channel === 'palette:open'), win2.sent);
        win2.fireWebContentsOnce('did-finish-load');
        await sleep(60);
        ck(
          '新窗口：did-finish-load 后探测渲染层就绪标记（data-tt-palette）',
          win2.execScripts.length >= 1 && /data-tt-palette/.test(win2.execScripts[0]),
          win2.execScripts
        );
        ck('新窗口：渲染层就绪后发 palette:open', win2.sent.some((m) => m.channel === 'palette:open'), win2.sent);

        /* 4. 锁定（托盘「立即锁定」把主进程 locked 置 true）后：只显示窗口，绝不发 palette:open */
        win2.sent.length = 0;
        win2.calls.length = 0;
        const lockItem = itemOf('立即锁定');
        if (lockItem) lockItem.click();
        ck('托盘「立即锁定」：仍向渲染层发 app:locked', win2.sent.some((m) => m.channel === 'app:locked'), win2.sent);

        win2.sent.length = 0;
        win2.calls.length = 0;
        win2._minimized = true;
        hotkey();
        ck(
          '锁定时热键：仍把窗口拉起来（restore + show + focus）',
          win2.calls.includes('restore') && win2.calls.includes('show') && win2.calls.includes('focus'),
          win2.calls
        );
        ck('锁定时热键：绝不发 palette:open', !win2.sent.some((m) => m.channel === 'palette:open'), win2.sent);

        win2.sent.length = 0;
        win2.calls.length = 0;
        if (paletteItem) paletteItem.click();
        ck(
          '锁定时托盘「快速搜索」：只显示窗口、不发任何消息',
          win2.calls.includes('show') && win2.calls.includes('focus') && win2.sent.length === 0,
          { calls: win2.calls, sent: win2.sent }
        );

        /* 5. 锁定时窗口不存在：新建窗口（显示锁屏），同样不发 palette:open */
        win2.fire('closed');
        win2.sent.length = 0;
        const beforeLocked = state.windows.length;
        hotkey();
        const win3 = state.windows[state.windows.length - 1];
        if (win3) win3.fireWebContentsOnce('did-finish-load');
        await sleep(60);
        ck('锁定时无窗口：新建了窗口', state.windows.length === beforeLocked + 1, state.windows.length);
        ck(
          '锁定时无窗口：新窗口只显示锁屏，不发 palette:open',
          !!win3 && !win3.sent.some((m) => m.channel === 'palette:open'),
          win3 ? win3.sent : null
        );
      }
    }
  } catch (e) {
    ck('子进程未抛异常', false, String((e && e.stack) || e));
  }

  const payload = JSON.stringify({ mode, checks });
  await new Promise((resolve) => process.stdout.write('\n' + MARKER + payload + '\n', resolve));
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    /* 临时目录清不掉不影响结果 */
  }
  process.exit(0);
}

/* ========================================================================== *
 * 父进程：纯逻辑 + 源码契约 + 调子进程收 main.js 行为回执
 * ========================================================================== */
function runParent() {
  const results = [];
  const check = (name, cond, extra) =>
    results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });
  const section = (title) => console.log('\n--- ' + title + ' ---');
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const model = require(path.join(ROOT, 'shared', 'quickPalette.js'));
  const collections = require(path.join(ROOT, 'shared', 'collections.js'));
  const {
    DEFAULT_RECORD_LIMIT,
    GROUP_ORDER,
    GROUP_LABELS,
    FIXED_PAGES,
    buildModules,
    buildActions,
    buildRecordItems,
    searchPalette,
    moveIndex
  } = model;

  try {
    /* ================================================================== *
     * 1. 纯逻辑：目录 / 匹配 / 分组 / 键盘
     * ================================================================== */
    section('1. 纯逻辑（shared/quickPalette.js）');

    const modules = buildModules();
    const actions = buildActions();
    const allIds = modules.map((m) => m.id);
    const expectedModuleCount = collections.COLLECTIONS.length + collections.TOOLS.length + FIXED_PAGES.length;
    check(
      '模块目录 = 全部集合 + 9 个工具 + 6 个固定页（集合清单来自 collections.js，新增集合自动可搜）',
      modules.length === expectedModuleCount && collections.TOOLS.length === 9 && FIXED_PAGES.length === 6 && expectedModuleCount >= 21,
      { got: modules.length, collections: collections.COLLECTIONS.length, tools: collections.TOOLS.length, pages: FIXED_PAGES.length }
    );
    check('模块 id 全部唯一', new Set(allIds).size === allIds.length, allIds.length);
    check(
      '集合模块的 nav 是 { type:collection, key }',
      collections.COLLECTIONS.every((c) => {
        const hit = modules.find((m) => m.id === 'module:collection:' + c.key);
        return hit && hit.title === c.name && same(hit.nav, { type: 'collection', key: c.key }) && !!hit.desc;
      })
    );
    check(
      '工具模块的 nav 是 { type:tool, key }',
      collections.TOOLS.every((t) => {
        const hit = modules.find((m) => m.id === 'module:tool:' + t.key);
        return hit && hit.title === t.name && same(hit.nav, { type: 'tool', key: t.key }) && !!hit.desc;
      })
    );
    check(
      '固定页（cases/jmx/kb/notes/trash/settings）都在且 nav 是 { type }',
      ['cases', 'jmx', 'kb', 'notes', 'trash', 'settings'].every((k) => {
        const hit = modules.find((m) => m.id === 'module:page:' + k);
        return hit && same(hit.nav, { type: k }) && !!hit.title && !!hit.desc;
      }),
      modules.filter((m) => m.kind === 'page').map((m) => m.nav)
    );

    /* ---- 例：输入「网站」→ 网站管理（模块）+ 匹配的站点记录 ---- */
    const recordsMap = {
      sites: [
        { id: 's1', collection: 'sites', title: '退款后台', tags: ['网站', '核心'], data: { env: 'test' } },
        { id: 's2', collection: 'sites', title: '运营后台', tags: [], data: { env: 'prod' } }
      ],
      apis: [
        {
          id: 'a1',
          collection: 'apis',
          title: '创建退款单',
          tags: ['支付'],
          data: { env: 'staging', method: 'post', url: '/api/refund', module: '退款' }
        },
        { id: 'a2', collection: 'apis', title: '查询订单', tags: [], data: { method: 'GET', url: '/api/order' } }
      ],
      sqls: [{ id: 'q1', collection: 'sqls', title: '按订单号查退款流水', tags: [], data: { db: 'test_order' } }]
    };
    const recordItems = buildRecordItems(recordsMap);
    check('记录摊平：5 条原始记录 → 5 个条目', recordItems.length === 5, recordItems.length);
    check(
      '记录条目：标题 / 所属集合 / 环境副标题正确（站点 + 接口）',
      (() => {
        const s1 = recordItems.find((r) => r.recordId === 's1');
        const a1 = recordItems.find((r) => r.recordId === 'a1');
        const a2 = recordItems.find((r) => r.recordId === 'a2');
        return (
          s1 &&
          s1.title === '退款后台' &&
          s1.desc === '网站管理 · 测试' &&
          a1 &&
          a1.desc === '接口记录 · 预发 · POST /api/refund' &&
          a2 &&
          a2.desc === '接口记录 · GET /api/order'
        );
      })(),
      recordItems.map((r) => r.title + ' | ' + r.desc)
    );

    const qWebsite = searchPalette({ query: '网站', modules, records: recordItems, actions });
    check(
      '搜索「网站」：分组为 模块 → 记录',
      same(qWebsite.groups.map((g) => g.id), ['modules', 'records']),
      qWebsite.groups.map((g) => g.id)
    );
    check(
      '搜索「网站」：第一个模块是「网站管理」→ { type:collection, key:sites }',
      qWebsite.groups[0] &&
        qWebsite.groups[0].items[0] &&
        qWebsite.groups[0].items[0].title === '网站管理' &&
        same(qWebsite.groups[0].items[0].nav, { type: 'collection', key: 'sites' }),
      qWebsite.groups[0] && qWebsite.groups[0].items[0]
    );
    check(
      '搜索「网站」：记录组只含匹配的站点记录（标签「网站」命中 s1，不命中 s2）',
      (() => {
        const grp = qWebsite.groups.find((g) => g.id === 'records');
        return !!grp && grp.items.length === 1 && grp.items[0].recordId === 's1';
      })(),
      qWebsite.groups.find((g) => g.id === 'records')
    );
    check(
      '搜索「网站」：flat 顺序为先模块后记录（键盘连续移动）',
      qWebsite.flat.length === qWebsite.groups.reduce((n, g) => n + g.items.length, 0) &&
        qWebsite.flat[0].group === 'modules' &&
        qWebsite.flat[qWebsite.flat.length - 1].group === 'records',
      qWebsite.flat.map((i) => i.id)
    );

    /* ---- 工具 / 固定页 / 动作 ---- */
    const qTool = searchPalette({ query: '代码调试', modules, records: [], actions });
    const toolHit = qTool.flat.find((i) => i.id === 'module:tool:runner');
    check(
      '工具：「代码调试」命中 runner，nav={ type:tool, key:runner }',
      !!toolHit && toolHit.title === '代码调试' && same(toolHit.nav, { type: 'tool', key: 'runner' }),
      qTool.flat.map((i) => i.id)
    );
    const qCode = searchPalette({ query: '代码', modules, records: [], actions });
    check(
      '工具：模糊词「代码」同时命中 代码生成 / 代码调试 / 代码体检',
      ['codegen', 'runner', 'codescan'].every((k) => qCode.flat.some((i) => i.id === 'module:tool:' + k)),
      qCode.flat.filter((i) => i.kind === 'tool').map((i) => i.title)
    );
    check(
      '固定页：逐个按标题都能搜到，nav 为对应的 { type }',
      FIXED_PAGES.every((p) => {
        const r = searchPalette({ query: p.name, modules, records: [], actions });
        const hit = r.flat.find((i) => i.id === 'module:page:' + p.key);
        return !!hit && same(hit.nav, { type: p.key });
      }),
      FIXED_PAGES.map((p) => p.name)
    );
    check(
      '固定页：「设置」→ { type:settings }；「压测」→ 压测脚本 { type:jmx }',
      (() => {
        const s = searchPalette({ query: '设置', modules, records: [], actions }).flat.find((i) => i.id === 'module:page:settings');
        const j = searchPalette({ query: '压测脚本', modules, records: [], actions }).flat.find((i) => i.id === 'module:page:jmx');
        return !!s && same(s.nav, { type: 'settings' }) && !!j && same(j.nav, { type: 'jmx' });
      })()
    );
    check(
      '大小写不敏感：「json」/「JSON」都能命中 JSON 工具',
      ['json', 'JSON', 'Json'].every((q) =>
        searchPalette({ query: q, modules, records: [], actions }).flat.some((i) => i.id === 'module:tool:json')
      )
    );
    const qMulti = searchPalette({ query: '接口 curl', modules, records: [], actions });
    check(
      '多词（空格分隔）= 同时满足：接口 + curl → 接口记录',
      qMulti.flat.some((i) => i.id === 'module:collection:apis'),
      qMulti.flat.map((i) => i.title)
    );
    check(
      '多词：只满足其中一个词不算命中（「接口 zzz」→ 无结果）',
      searchPalette({ query: '接口 zzz', modules, records: [], actions }).flat.length === 0
    );

    /* ---- 无结果 / 空态 ---- */
    const qNone = searchPalette({ query: 'zzz不存在的关键词', modules, records: recordItems, actions });
    check('无匹配：groups/flat/total 全空，empty=false（是「有输入但没搜到」）', qNone.groups.length === 0 && qNone.flat.length === 0 && qNone.total === 0 && qNone.empty === false, qNone);
    check('查询只有空白：按空查询处理', searchPalette({ query: '   ', modules, records: recordItems, actions }).empty === true);

    /* ---- 空查询：只出模块 ---- */
    const qEmpty = searchPalette({ query: '', modules, records: recordItems, actions });
    check(
      '空查询：只出「模块」一组，不铺记录、不出动作',
      qEmpty.empty === true &&
        same(qEmpty.groups.map((g) => g.id), ['modules']) &&
        qEmpty.groups[0].items.length === modules.length &&
        qEmpty.flat.every((i) => i.kind !== 'record' && i.kind !== 'action'),
      qEmpty.groups.map((g) => g.id + ':' + g.items.length)
    );
    check('空查询：模块全部可见、无截断（more=0）', qEmpty.groups[0].more === 0 && qEmpty.groups[0].total === modules.length);

    /* ---- 记录：标题 / 标签 / 关键字段匹配 ---- */
    const recSearch = (query) => searchPalette({ query, modules: [], records: recordItems, actions: [] }).flat.map((r) => r.recordId);
    check('记录按标题匹配：「运营后台」→ s2', same(recSearch('运营后台'), ['s2']), recSearch('运营后台'));
    check('记录按标题模糊：「退款」→ s1 / a1 / q1 三条', same(recSearch('退款').slice().sort(), ['a1', 'q1', 's1']), recSearch('退款'));
    check('记录按标签匹配：「核心」→ s1；「支付」→ a1', same(recSearch('核心'), ['s1']) && same(recSearch('支付'), ['a1']), { a: recSearch('核心'), b: recSearch('支付') });
    check('记录按接口关键字段匹配：/api/refund → a1；test_order → q1', same(recSearch('/api/refund'), ['a1']) && same(recSearch('test_order'), ['q1']), { a: recSearch('/api/refund'), b: recSearch('test_order') });
    check('记录关键字段大小写不敏感：POST → a1', same(recSearch('POST'), ['a1']), recSearch('POST'));
    check('记录多词 AND：「退款 支付」→ 只有 a1', same(recSearch('退款 支付'), ['a1']), recSearch('退款 支付'));
    check('记录不匹配环境值之类的非搜索字段：查「预发」不出 a1', recSearch('预发').indexOf('a1') < 0, recSearch('预发'));
    const hitRecord = qWebsite.flat.find((i) => i.kind === 'record');
    check(
      '记录跳转带 focus：{ type:collection, key, focus:{ kind:record, collection, id } }',
      !!hitRecord &&
        same(hitRecord.nav, {
          type: 'collection',
          key: 'sites',
          focus: { kind: 'record', collection: 'sites', id: 's1' }
        }),
      hitRecord && hitRecord.nav
    );

    /* ---- 记录限条：默认 8 条 + more ---- */
    const manySites = [];
    for (let i = 0; i < 12; i++) manySites.push({ id: 'm' + i, collection: 'sites', title: '压测记录 ' + i, tags: [], data: {} });
    const manyItems = buildRecordItems({ sites: manySites });
    const qMany = searchPalette({ query: '压测记录', modules, records: manyItems, actions });
    const manyGroup = qMany.groups.find((g) => g.id === 'records');
    check('记录分组默认最多 8 条，total=12、more=4', DEFAULT_RECORD_LIMIT === 8 && !!manyGroup && manyGroup.items.length === 8 && manyGroup.total === 12 && manyGroup.more === 4, manyGroup && { len: manyGroup.items.length, total: manyGroup.total, more: manyGroup.more });
    check('被截掉的记录不进 flat（键盘不会选到看不见的项）', qMany.flat.length === qMany.groups.reduce((n, g) => n + g.items.length, 0) && qMany.flat.length === 8, qMany.flat.length);
    const qLimit3 = searchPalette({ query: '压测记录', modules, records: manyItems, actions, limit: 3 });
    check('limit 可覆盖：limit=3 → 显示 3 条、more=9', qLimit3.groups[0].items.length === 3 && qLimit3.groups[0].more === 9, qLimit3.groups[0].more);
    check('未截断时 more=0（「退款」记录组 3 条）', (() => { const g = searchPalette({ query: '退款', modules: [], records: recordItems, actions: [] }).groups[0]; return g.more === 0 && g.total === 3; })());

    /* ---- 分组顺序：模块 → 记录 → 动作 ---- */
    const synth = {
      modules: [{ id: 'm1', group: 'modules', kind: 'collection', title: 'M', desc: '', haystack: '共同词 模块', nav: { type: 'collection', key: 'x' } }],
      records: [{ id: 'r1', group: 'records', kind: 'record', title: 'R', desc: '', haystack: '共同词 记录', nav: null }],
      actions: [{ id: 'a1', group: 'actions', kind: 'action', title: 'A', desc: '', haystack: '共同词 动作', nav: null }]
    };
    const qOrder = searchPalette({ query: '共同词', modules: synth.modules, records: synth.records, actions: synth.actions });
    check('三组都命中时顺序固定：模块 → 记录 → 动作', same(qOrder.groups.map((g) => g.id), ['modules', 'records', 'actions']) && same(GROUP_ORDER, ['modules', 'records', 'actions']), qOrder.groups.map((g) => g.id));
    check('分组标题：模块 / 记录 / 动作', same(qOrder.groups.map((g) => g.label), ['模块', '记录', '动作']) && GROUP_LABELS.records === '记录', qOrder.groups.map((g) => g.label));
    check('flat 按分组顺序连续排列（跳过分组标题）', same(qOrder.flat.map((i) => i.id), ['m1', 'r1', 'a1']), qOrder.flat.map((i) => i.id));
    const qOrder2 = searchPalette({ query: '共同词', modules: synth.modules, records: [], actions: synth.actions });
    check('某组为空时不出现空组：只剩 模块 → 动作', same(qOrder2.groups.map((g) => g.id), ['modules', 'actions']), qOrder2.groups.map((g) => g.id));

    /* ---- 动作组 ---- */
    check(
      '动作：只有「立即锁定」一条，kind=action / action=lock / nav=null',
      actions.length === 1 && actions[0].title === '立即锁定' && actions[0].kind === 'action' && actions[0].action === 'lock' && actions[0].nav === null,
      actions
    );
    const qLock = searchPalette({ query: '锁定', modules, records: recordItems, actions });
    check(
      '动作：查「锁定」出动作组（记录无匹配时分组只有 动作）',
      same(qLock.groups.map((g) => g.id), ['actions']) && qLock.groups[0].items[0].action === 'lock',
      qLock.groups.map((g) => g.id + ':' + g.items.map((i) => i.title).join(','))
    );
    const qLock2 = searchPalette({ query: '锁定', modules: [], records: [{ id: 'r', haystack: '锁定 记录', title: '锁定测试', kind: 'record' }], actions });
    check('动作组排在记录组之后', same(qLock2.groups.map((g) => g.id), ['records', 'actions']), qLock2.groups.map((g) => g.id));
    check('动作：查「lock」也能命中（别名）', searchPalette({ query: 'lock', modules: [], records: [], actions }).flat.some((i) => i.action === 'lock'));

    /* ---- 键盘索引 moveIndex ---- */
    check('moveIndex：空列表恒 -1', moveIndex(0, 1, 0) === -1 && moveIndex(-1, -1, 0) === -1);
    check('moveIndex：从 -1 向下到 0，向上到最后一条', moveIndex(-1, 1, 5) === 0 && moveIndex(-1, -1, 5) === 4);
    check('moveIndex：向下到底回绕 4→0', moveIndex(4, 1, 5) === 0 && moveIndex(3, 1, 5) === 4);
    check('moveIndex：向上到头回绕 0→4', moveIndex(0, -1, 5) === 4 && moveIndex(1, -1, 5) === 0);
    check('moveIndex：越界当前值按取模回到合法范围', moveIndex(9, 1, 5) === 0 && moveIndex(-5, 1, 5) === 0);
    check('moveIndex：单条列表上下都停在 0', moveIndex(0, 1, 1) === 0 && moveIndex(0, -1, 1) === 0);
    check(
      '键盘走一遍「网站」结果：第 1 项模块、第 2 项记录，再按 ↓ 回到模块',
      (() => {
        const n = qWebsite.flat.length;
        const first = moveIndex(-1, 1, n);
        const second = moveIndex(first, 1, n);
        const third = moveIndex(second, 1, n);
        return n === 2 && first === 0 && second === 1 && third === 0 && qWebsite.flat[first].id === 'module:collection:sites' && qWebsite.flat[second].recordId === 's1';
      })(),
      qWebsite.flat.map((i) => i.id)
    );
    check(
      '纯函数不改入参：搜索前后记录数组长度不变',
      recordItems.length === 5 && modules.length === expectedModuleCount && manyItems.length === 12,
      { records: recordItems.length, modules: modules.length, many: manyItems.length }
    );

    /* ================================================================== *
     * 2. 源码契约
     * ================================================================== */
    section('2. 源码契约（main / App / 组件 / 预加载 / 样式）');

    const mainSrc = read('electron/main.js');
    const trayStart = mainSrc.indexOf('function createTray()');
    const trayEnd = mainSrc.indexOf('function buildRouter', trayStart);
    const traySrc = trayStart >= 0 && trayEnd > trayStart ? mainSrc.slice(trayStart, trayEnd) : '';
    check('main.js：createTray 里加了「快速搜索  Ctrl+Alt+K」→ openQuickPalette()', /label:\s*'快速搜索  Ctrl\+Alt\+K'\s*,\s*click:\s*\(\)\s*=>\s*openQuickPalette\(\)/.test(traySrc), traySrc.slice(0, 600));
    check(
      'main.js：托盘顺序 显示主窗口 → 快速搜索 → 立即锁定',
      traySrc.indexOf('显示主窗口') >= 0 &&
        traySrc.indexOf('显示主窗口') < traySrc.indexOf('快速搜索  Ctrl+Alt+K') &&
        traySrc.indexOf('快速搜索  Ctrl+Alt+K') < traySrc.indexOf('立即锁定')
    );
    check('main.js：定义了 openQuickPalette()', /function openQuickPalette\(\)\s*\{/.test(mainSrc));
    check('main.js：注册了全局热键 Control+Alt+K → openQuickPalette()', /globalShortcut\.register\('Control\+Alt\+K',\s*\(\)\s*=>\s*openQuickPalette\(\)\)/.test(mainSrc));
    check(
      'main.js：Control+Alt+K 注册包在 try/catch 里，返回 false 只记日志不抛错',
      (() => {
        const i = mainSrc.indexOf("globalShortcut.register('Control+Alt+K'");
        if (i < 0) return false;
        const around = mainSrc.slice(Math.max(0, i - 260), i + 420);
        return /try\s*\{[\s\S]*globalShortcut\.register\('Control\+Alt\+K'[\s\S]*catch\s*\(/.test(around) && /return false/.test(around) === false && /if\s*\(!paletteShortcutOk\)\s*logStartup/.test(around);
      })(),
      mainSrc.slice(mainSrc.indexOf("globalShortcut.register('Control+Alt+K'") - 200, mainSrc.indexOf("globalShortcut.register('Control+Alt+K'") + 200)
    );
    check('main.js：保留原有 Control+Alt+T 注册与 globalShortcut.unregisterAll()', mainSrc.indexOf("globalShortcut.register('Control+Alt+T'") >= 0 && mainSrc.indexOf('globalShortcut.unregisterAll()') >= 0);
    const openStart = mainSrc.indexOf('function openQuickPalette()');
    const openEnd = mainSrc.indexOf('function createTray()', openStart);
    const openSrc = openStart >= 0 && openEnd > openStart ? mainSrc.slice(openStart, openEnd) : '';
    check('openQuickPalette：有锁屏守卫 if (locked) return，且位于 send 之前', openSrc.indexOf('if (locked) return') >= 0 && openSrc.indexOf("webContents.send('palette:open')") > openSrc.indexOf('if (locked) return'));
    check(
      'openQuickPalette：最小化时 restore，再 show + focus',
      /isMinimized\(\)\)\s*w\.restore\(\)/.test(openSrc) && /w\.show\(\)\s*;\s*w\.focus\(\)/.test(openSrc)
    );
    check('openQuickPalette：窗口不存在时 createWindow() 并等 did-finish-load', openSrc.indexOf('createWindow()') >= 0 && openSrc.indexOf("did-finish-load") >= 0);
    check('openQuickPalette：发事件前判 isDestroyed（不对已销毁 win 调用）', /isDestroyed\(\)/.test(openSrc));
    check('openQuickPalette：只发送 palette:open 这一种事件给渲染层（锁屏另由 app:locked 处理）', (mainSrc.match(/webContents\.send\('palette:open'\)/g) || []).length === 1 && (openSrc.match(/webContents\.send\('palette:open'\)/g) || []).length === 1);

    const preloadSrc = read('electron/preload.js');
    check(
      "preload.js：监听 'palette:open' 并返回取消订阅函数",
      /ipcRenderer\.on\('palette:open', handler\)/.test(preloadSrc) && /return \(\) => ipcRenderer\.removeListener\('palette:open', handler\)/.test(preloadSrc)
    );
    const apiTs = read('src/platform/api.ts');
    check('api.ts：RendererApi 声明 onQuickSearch(cb) => 取消订阅函数', /onQuickSearch\(cb: \(data\?: any\) => void\): \(\) => void;/.test(apiTs));
    const mockTs = read('src/mockApi.ts');
    check('mockApi.ts：有 onQuickSearch 桩（v1.16.1 起挂到 globalThis.__ttQuickSearch 供预览走查触发，返回取消订阅函数）', /onQuickSearch:\s*\(cb: any\)\s*=>\s*\{[\s\S]{0,420}__ttQuickSearch[\s\S]{0,220}return \(\) =>/.test(mockTs));

    const compSrc = read('src/components/QuickPalette.tsx');
    check('QuickPalette.tsx：订阅 api.onQuickSearch，并在卸载时调用取消订阅', /onQuickSearch/.test(compSrc) && /typeof off === 'function'/.test(compSrc) && /off\(\)/.test(compSrc));
    check('QuickPalette.tsx：用 shared/quickPalette.js 的纯逻辑（不自己重写匹配）', /from '\.\.\/\.\.\/shared\/quickPalette'/.test(compSrc) && /searchPalette\(/.test(compSrc) && /moveIndex\(/.test(compSrc));
    check('QuickPalette.tsx：打开时清空输入并聚焦（autoFocus + focus()）', /autoFocus/.test(compSrc) && /inputRef\.current\.focus\(\)/.test(compSrc) && /setQuery\(''\)/.test(compSrc));
    check(
      'QuickPalette.tsx：键盘 ↑↓ / Enter / Esc 都在（含输入法组词保护）',
      compSrc.indexOf("e.key === 'ArrowDown'") >= 0 &&
        compSrc.indexOf("e.key === 'ArrowUp'") >= 0 &&
        compSrc.indexOf("e.key === 'Enter'") >= 0 &&
        compSrc.indexOf("e.key === 'Escape'") >= 0 &&
        /isComposing/.test(compSrc)
    );
    check('QuickPalette.tsx：点背景关闭（target === currentTarget → close）', /e\.target === e\.currentTarget/.test(compSrc));
    check('QuickPalette.tsx：鼠标 hover 高亮（onMouseEnter → setActive）', /onMouseEnter=\{\(\)\s*=>\s*\{[\s\S]*?setActive\(idx\)/.test(compSrc));
    check('QuickPalette.tsx：点击条目打开（onClick → choose）', /onClick=\{\(\)\s*=>\s*choose\(item\)\}/.test(compSrc));
    check('QuickPalette.tsx：订阅就绪标记 data-tt-palette 写入/清除', /setAttribute\('data-tt-palette', 'ready'\)/.test(compSrc) && /removeAttribute\('data-tt-palette'\)/.test(compSrc));
    check(
      'QuickPalette.tsx：无障碍（dialog / listbox / option / aria-label / aria-selected / aria-activedescendant）',
      /role="dialog"/.test(compSrc) &&
        /role="listbox"/.test(compSrc) &&
        /role="option"/.test(compSrc) &&
        /aria-label=/.test(compSrc) &&
        /aria-selected=/.test(compSrc) &&
        /aria-activedescendant=/.test(compSrc)
    );
    check('QuickPalette.tsx：选非动作项时把 item.nav 原样交给 onNavigate（跳转含记录 focus）', /onNavigate\(item\.nav as Route\)/.test(compSrc) && /setOpen\(false\)/.test(compSrc));
    check('QuickPalette.tsx：动作「锁定」走 onLock 回调（不自己另写锁定状态）', /item\.kind === 'action'/.test(compSrc) && /item\.action === 'lock'/.test(compSrc) && /onLock\(\)/.test(compSrc));
    check('QuickPalette.tsx：记录经 api.records(key) 拉取，按 COLLECTIONS 的 key 遍历', /api\.records\(key\)/.test(compSrc) && /COLLECTIONS/.test(compSrc));
    check('QuickPalette.tsx：空态提示（无匹配 / 加载中）', /没有找到匹配/.test(compSrc) && /正在加载记录/.test(compSrc));
    check('QuickPalette.tsx：未传入未转义的 HTML（无 dangerouslySetInnerHTML）', !/dangerouslySetInnerHTML/.test(compSrc));

    const appSrc = read('src/App.tsx');
    check("App.tsx：import QuickPalette from './components/QuickPalette'", /import QuickPalette from '\.\/components\/QuickPalette';/.test(appSrc));
    const paletteMounts = appSrc.match(/<QuickPalette\b/g) || [];
    check('App.tsx：恰好挂载一处 <QuickPalette onNavigate={setRoute} onLock={doLock} />', paletteMounts.length === 1 && /<QuickPalette onNavigate=\{setRoute\} onLock=\{doLock\} \/>/.test(appSrc), paletteMounts.length);
    const lockBranch = /if \(locked\) \{\s*return <LockScreen hasPin=\{!!boot\.settings\.hasPin\} onUnlock=\{onUnlock\} \/>;\s*\}/.exec(appSrc);
    const mountIdx = appSrc.indexOf('<QuickPalette');
    check('App.tsx：锁屏分支原样返回 LockScreen（不含浮层）', !!lockBranch);
    check('App.tsx：浮层挂载点在锁屏分支之后（锁屏时不会渲染浮层）', !!lockBranch && mountIdx > lockBranch.index);
    const appReturnIdx = appSrc.lastIndexOf('return (\n    <div className="app">');
    check('App.tsx：浮层在正常解锁后的主界面 return 里', appReturnIdx >= 0 && mountIdx > appReturnIdx);
    check('LockScreen.tsx：没有引入/渲染 QuickPalette（锁屏页自身不带浮层）', !/QuickPalette/.test(read('src/components/LockScreen.tsx')));

    const routeSrc = read('src/route.ts');
    check("route.ts：Focus 支持 { kind:'record'; collection; id }（记录跳转的契约）", /\{\s*kind:\s*'record';\s*collection:\s*string;\s*id:\s*string\s*\}/.test(routeSrc));

    const cssSrc = read('src/styles/09-palette.css');
    check('09-palette.css：全屏蒙层 .qp-overlay（fixed + inset:0 + 半透明深色底）', /\.qp-overlay\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*background:\s*rgba\(/.test(cssSrc));
    check('09-palette.css：居中白色圆角卡片 .qp-card（var(--surface) + var(--radius-card)）', /\.qp-card\s*\{[^}]*background:\s*var\(--surface\);[^}]*border-radius:\s*var\(--radius-card\)/.test(cssSrc));
    check('09-palette.css：高亮项用主题令牌 var(--primary-soft) / var(--primary-text)', /\.qp-item\.active\s*\{[^}]*background:\s*var\(--primary-soft\)/.test(cssSrc) && /\.qp-item\.active \.qp-item-title\s*\{[^}]*color:\s*var\(--primary-text\)/.test(cssSrc));
    check('09-palette.css：尊重 prefers-reduced-motion（关闭动画）', /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation:\s*none;/.test(cssSrc));
    const buildStyles = require(path.join(__dirname, 'build-styles.cjs'));
    /* v1.21.0：需求待办看板样式 14-todos.css 追加在 13-datahealth.css 之后，成为新的收尾片段 */
    check('build-styles：ORDER 登记了 09-palette.css，v1.18.0 的四个片段（10/11/12/13）都在、13 之后由 14-todos 收尾', ['09-palette.css', '10-backrefs.css', '11-envcheck.css', '12-datapool.css', '13-datahealth.css', '14-todos.css'].every((f) => buildStyles.ORDER.includes(f)) && buildStyles.ORDER[buildStyles.ORDER.length - 1] === '14-todos.css', buildStyles.ORDER);
    const aggregated = read('src/styles.css');
    check('styles.css 聚合文件已包含快捷窗样式（已跑 build:styles）', aggregated.indexOf('.qp-overlay {') >= 0 && aggregated.indexOf('.qp-item.active {') >= 0);
    check('styles.css 聚合文件与片段拼接完全一致', aggregated === buildStyles.compose());

    /* ================================================================== *
     * 3. main.js 真行为（子进程回执）
     * ================================================================== */
    section('3. main.js 真实启动行为（stub electron 子进程）');

    const runBoot = (mode) => {
      const out = execFileSync(process.execPath, [__filename, '--boot-child', mode], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 90000,
        env: Object.assign({}, process.env, { TT_NO_DEMO: '1' })
      });
      const line = String(out)
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.indexOf(MARKER) === 0);
      if (!line) throw new Error('子进程没有输出结果标记（mode=' + mode + '）：' + String(out).slice(-600));
      return JSON.parse(line.slice(MARKER.length));
    };

    const okBoot = runBoot('ok');
    for (const c of okBoot.checks) check(c.name, c.ok, c.extra);

    const occupiedBoot = runBoot('occupied');
    for (const c of occupiedBoot.checks) check(c.name, c.ok, c.extra);
  } catch (e) {
    check('测试运行未抛异常', false, String((e && e.stack) || e));
  }

  /* ---- 汇总 ---- */
  const failed = results.filter((x) => !x.ok);
  console.log('\n===== 全局快捷窗（Quick Palette v1.16.0） =====');
  for (const x of results) console.log((x.ok ? '  PASS  ' : '  FAIL  ') + x.name + (x.extra ? '  -> ' + x.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}

if (process.argv[2] === '--boot-child') {
  runBootChild(process.argv[3] || 'ok').catch((e) => {
    try {
      process.stdout.write('\n' + MARKER + JSON.stringify({ mode: process.argv[3], checks: [{ name: '子进程异常', ok: false, extra: String((e && e.stack) || e) }] }) + '\n');
    } catch (e2) {
      /* 忽略 */
    }
    process.exit(1);
  });
} else {
  runParent();
}
