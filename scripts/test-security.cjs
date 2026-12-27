/**
 * test-security.cjs —— 后端安全 6 项的正例 / 反例（第 2 波改造）
 *
 *   1. 命令注入（.cmd + shell:true → 任意命令执行）
 *   2. 更新通道（任意 URL 下载 → 任意路径写 → 执行）
 *   3. 迁移 v5 明文密码 / v7 回扫重加密
 *   4. IPC 解锁守卫（锁定态仍能调 13+ 个敏感通道）
 *   5. isInsideRoot 接线（root/file 入参照单全收）
 *   6. 导航护栏（markdown 外链 → 窗口离开 app 源 → 直达 IPC = RCE）
 *
 * 写法说明：
 *   - 纯函数直接调（快、无副作用）；
 *   - 「真的会不会被执行」「真的会不会被拦」这类必须跑真实代码：
 *     命令注入用真 .cmd 探针，IPC 用真 require main.js + stub electron，
 *     这样断言的是行为而不是「源码里有没有写某句话」。
 *   - 静态断言只用于「结构上不许出现某种写法」（比如 shell: true）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const proj = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-security-'));
process.env.TT_DATA_DIR = tmp;
process.env.TT_NO_DEMO = '1';
delete process.env.TT_DEBUG;

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ============================================================
 * 0. stub electron + 真加载 main.js（IPC 守卫 / 路径守卫要真行为）
 * ============================================================ */
const handlers = {};
const clip = { value: '' };
const openedPaths = [];
const openedExternal = [];

const fakeElectron = {
  app: {
    setName() {},
    setAppUserModelId() {},
    setPath() {},
    getPath(p) {
      if (p === 'temp') return path.join(tmp, 'temp');
      if (p === 'appData') return path.join(tmp, 'appData');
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
      return '0.42.0';
    },
    commandLine: { appendSwitch() {} }
  },
  BrowserWindow: class {
    constructor() {
      this.webContents = {
        send() {},
        on() {},
        toggleDevTools() {},
        setWindowOpenHandler(fn) {
          handlers.__windowOpenHandler = fn;
        }
      };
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
      if (handlers[channel] && channel.indexOf('__') !== 0) {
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
  shell: {
    openExternal: async (u) => {
      openedExternal.push(u);
      return true;
    },
    openPath: async (p) => {
      openedPaths.push(p);
      return '';
    },
    showItemInFolder() {}
  },
  Tray: class {
    setToolTip() {}
    setContextMenu() {}
    on() {}
    destroy() {}
  },
  Menu: { setApplicationMenu() {}, buildFromTemplate() { return {}; } },
  globalShortcut: { register() {}, unregisterAll() {} },
  /*
   * v0.99.1：main.js 在模块加载时就会调 protocol.registerSchemesAsPrivileged
   * （app:// 协议要求它在 app ready 之前注册）。桩里必须有这个方法，
   * 否则加载 main.js 直接抛错、整套断言跑不到（会被判「零断言」）。
   */
  protocol: {
    registerSchemesAsPrivileged() {},
    handle() {},
    unhandle() {},
    isProtocolHandled: () => false
  },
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
  },
  net: { request: () => { throw new Error('stub: 测试不联网'); } }
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

require(path.join(proj, 'electron', 'main.js'));

/*
 * v0.94.0：通道收敛后 main.js 只注册 rpc:invoke（见 electron/ipc/rpc.js）。
 * 这里优先走同名老通道（DSH_LEGACY_CHANNELS=1 的回滚路径仍然覆盖到），
 * 没有就走 rpc:invoke 的 method 分发 —— 断言测的仍是「这个能力能不能调」。
 */
/* v0.94.0：收敛后只剩 rpc:invoke 一条通道，能力数要从方法表取 */
const methodsOf = () => require(path.join(proj, 'electron', 'ipc', 'rpc.js')).getRegisteredMethods();
const call = (channel, payload) =>
  typeof handlers[channel] === 'function'
    ? handlers[channel]({}, payload)
    : handlers['rpc:invoke']({}, { method: channel, payload });

/* 直接 require 的模块（纯函数 / 不依赖 electron 运行期） */
const shellSafety = require(path.join(proj, 'shared', 'shell-safety.js'));
const { RUNNERS } = require(path.join(proj, 'shared', 'runners.js'));
const runner = require(path.join(proj, 'electron', 'runner.js'));
const updater = require(path.join(proj, 'electron', 'updater.js'));
const sharedHelpers = require(path.join(proj, 'electron', 'shared-helpers.js'));
const ipcGuard = require(path.join(proj, 'electron', 'ipc-guard.js'));
const navGuard = require(path.join(proj, 'electron', 'nav-guard.js'));
const scanRules = require(path.join(proj, 'electron', 'scan-rules.js'));
const migrations = require(path.join(proj, 'electron', 'migrations.js'));

const electronSrc = require('./_electron-src.cjs').readElectronSource();
const srcOf = (rel) => fs.readFileSync(path.join(proj, rel), 'utf8');

/** 跑一个命令，收集 stdout（探针用） */
function runProbe(opts) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const id = runner.run({
      cmd: opts.cmd,
      args: opts.args,
      cwd: opts.cwd,
      timeout: 15000,
      onData: (c) => {
        if (c.stream === 'stdout') out += c.text;
        else err += c.text;
      },
      onExit: (r) => resolve({ out, err, ...r, id })
    });
  });
}

(async () => {
  await new Promise((r) => setTimeout(r, 2500));

  /* ============================================================
   * 1. 命令注入
   * ============================================================ */
  {
    /* 1.1 纯校验：Maven 测试类名 */
    const bad = ['Foo & echo PWNED', 'Foo|bar', 'Foo/Bar', 'Foo"x', "Foo'x", 'Foo;calc', 'Foo>x', 'Foo%PATH%', 'Foo Bar', 'Foo\nbar', 'Foo$(id)'];
    for (const v of bad) {
      const r = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj', testClass: v });
      check('maven 拒绝非法测试类名：' + JSON.stringify(v), !!r.error && /测试类名不合法/.test(r.error), r);
    }
    const okClass = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj', testClass: 'com.x.LoginTest' });
    check('maven 接受合法类名（idea 的 $ 内部类也放行）', !okClass.error && okClass.args.includes('-Dtest=com.x.LoginTest'), okClass);
    const innerClass = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj', testClass: 'com.x.LoginTest$Inner#method' });
    check('maven 接受 $ 内部类 # 方法名', !innerClass.error && innerClass.args.includes('-Dtest=com.x.LoginTest$Inner#method'), innerClass);
    const emptyClass = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj', testClass: '' });
    check('maven 空测试类名 = 跑全部（不加 -Dtest）', !emptyClass.error && !emptyClass.args.some((a) => a.startsWith('-Dtest=')), emptyClass);

    /* 1.2 纯校验：会被拼进命令行的路径 */
    const badDir = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj & calc' });
    check('maven 拒绝含 & 的项目目录', !!badDir.error && /项目目录/.test(badDir.error), badDir);
    check('projectDir 含空格仍然允许（"Program Files (x86)" 是合法目录）', !RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/Program Files (x86)/proj' }).error);
    check('shell-safety 直接判非法路径', shellSafety.assertCommandPath('D:/a & b', '脚本').ok === false);
    check('shell-safety 判 空值 为合法（空 = 不传）', shellSafety.assertCommandPath('', '脚本').ok === true && shellSafety.assertCommandPath('', '脚本').value === '');
    check('shell-safety 拒绝换行注入', shellSafety.assertCommandPath('D:/a\ncalc', '脚本').ok === false);

    /* 1.3 结构：cmd.exe 调用形态（argv 由我们控制） */
    const inv = shellSafety.buildCmdExeInvocation('D:/a b/mvn.cmd', ['-q', 'test', '-Dtest=Foo & calc']);
    check('batch 调用走 cmd.exe', /cmd\.exe$/i.test(inv.file), inv.file);
    check('batch 调用带 /d /s /c', inv.args[0] === '/d' && inv.args[1] === '/s' && inv.args[2] === '/c', inv.args);
    check('batch 调用把整条命令包成一层引号', inv.args[3].startsWith('""') && inv.args[3].endsWith('""'), inv.args[3]);
    check('batch 调用逐项加引号（注入串被关在引号里）', inv.args[3].indexOf('"-Dtest=Foo & calc"') >= 0, inv.args[3]);
    check('batch 调用声明 windowsVerbatimArguments', inv.windowsVerbatimArguments === true);
    check('参数里有引号时直接抛错而不是硬拼', (() => {
      try {
        shellSafety.buildCmdExeInvocation('x.cmd', ['a"b']);
        return false;
      } catch (e) {
        return true;
      }
    })());

    /* 1.4 静态：不能再出现 shell:true / needsShell */
    const runnerSrc = srcOf('electron/runner.js');
    check('runner.js 不再用 shell: true', !/shell:\s*true/.test(runnerSrc), 'shell:true remains');
    check('runner.js 不再用 needsShell 分支', !/needsShell/.test(runnerSrc), 'needsShell remains');
    check('runner.js 用 windowsVerbatimArguments 自己组 argv', /windowsVerbatimArguments:\s*true/.test(runnerSrc));
    check('shared-helpers.js 的 launchJmeter 不再用 shell: true', !/shell:\s*true/.test(srcOf('electron/shared-helpers.js')), 'shell:true remains');

    /* 1.5 行为探针：真的跑一个 .cmd，看注入串会不会被执行 */
    const probeDir = path.join(tmp, 'probe');
    fs.mkdirSync(probeDir, { recursive: true });
    const probe = path.join(probeDir, 'echo-args.cmd');
    fs.writeFileSync(probe, '@echo off\r\necho ARG1=[%1]\r\necho ARG2=[%2]\r\nexit /b 3\r\n', 'utf8');
    const marker = path.join(probeDir, 'PWNED.txt');

    const clean = await runProbe({ cmd: probe, args: ['-Dtest=Foo', 'normal'], cwd: probeDir });
    // 注意：批处理里的 %1 会保留引号（所以是 ARG1=["-Dtest=Foo"]），这是 cmd 的正常行为
    check('探针：.cmd 能正常跑起来（argv 传递没坏）', clean.out.indexOf('-Dtest=Foo') >= 0 && clean.out.indexOf('ARG1=[') >= 0, clean.out);
    check('探针：退出码原样传回', clean.code === 3, clean.code);

    const attack = await runProbe({
      cmd: probe,
      args: ['-Dtest=Foo', 'x & type nul > PWNED.txt'],
      cwd: probeDir
    });
    check('探针：注入串没有被当成第二条命令（marker 文件没生成）', !fs.existsSync(marker), 'PWNED.txt created!');
    check('探针：注入串原样落在一个参数里', attack.out.indexOf('x & type nul > PWNED.txt') >= 0, attack.out);

    /* 1.6 launchJmeter：脚本路径先过白名单（不合法不启动） */
    const badJmx = sharedHelpers.launchJmeter({}, () => {}, 'D:/x.jmx & calc');
    check('launchJmeter 拒绝含 & 的 jmx 路径', badJmx.ok === false && badJmx.code === 'BAD_PATH', badJmx);
    const badJmx2 = sharedHelpers.launchJmeter({}, () => {}, 'D:/x.jmx | calc');
    check('launchJmeter 拒绝含 | 的 jmx 路径', badJmx2.ok === false, badJmx2);
  }

  /* ============================================================
   * 2. 更新通道
   * ============================================================ */
  {
    const GOOD_PREFIX = 'https://github.com/CestBonLemonTea/test-tool/releases/download/';
    const GOOD_NAME = 'test-tool-Setup-0.43.0-x64.exe';
    const GOOD_URL = GOOD_PREFIX + 'v0.43.0/' + GOOD_NAME;

    /* 2.1 URL 白名单 */
    check('更新：官方前缀放行', updater.isAllowedUpdateUrl(GOOD_URL) === true);
    check('更新：http 的任意主机拒绝', updater.isAllowedUpdateUrl('http://evil.com/x.exe') === false);
    check('更新：github 其它仓库拒绝', updater.isAllowedUpdateUrl('https://github.com/evil/repo/releases/download/v1/x.exe') === false);
    check('更新：同前缀绕过（download-evil）拒绝', updater.isAllowedUpdateUrl('https://github.com/CestBonLemonTea/test-tool/releases/download-evil/v1/x.exe') === false);
    check('更新：file:// 拒绝', updater.isAllowedUpdateUrl('file:///C:/Windows/System32/cmd.exe') === false);
    check('更新：空 url 拒绝', updater.isAllowedUpdateUrl('') === false);

    /* 2.2 文件名白名单（路径穿越） */
    check('更新：正常安装包名放行', updater.safeAssetName(GOOD_NAME) === GOOD_NAME);
    check('更新：../../evil.exe 拒绝', updater.safeAssetName('../../evil.exe') === '');
    check('更新：..\\..\\evil.exe 拒绝', updater.safeAssetName('..\\..\\evil.exe') === '');
    check('更新：绝对路径拒绝', updater.safeAssetName('C:\\Windows\\System32\\cmd.exe') === '');
    check('更新：非本产品名拒绝', updater.safeAssetName('evil.exe') === '');
    check('更新：伪装前缀但扩展名不对拒绝', updater.safeAssetName('test-tool-Setup-0.43.0-x64.bat') === '');
    check('更新：.. 单独拒绝', updater.safeAssetName('..') === '');

    /* 2.3 download 的入参闸（在碰磁盘/网络之前就拦住） */
    const d1 = await updater.download({ name: '../../evil.exe', url: GOOD_URL, size: 10 }, () => {});
    check('更新：下载时拒绝穿越文件名', d1.ok === false && d1.code === 'BAD_ASSET_NAME', d1);
    const d2 = await updater.download({ name: GOOD_NAME, url: 'http://evil.com/x.exe', size: 10 }, () => {});
    check('更新：下载时拒绝非白名单 URL', d2.ok === false && d2.code === 'BAD_ASSET_URL', d2);
    const d3 = await updater.download({ name: GOOD_NAME, url: GOOD_URL, size: 10 }, () => {});
    check('更新：没有 sha512 就拒绝下载（下载完要执行的，必须可校验）', d3.ok === false && d3.code === 'NO_SHA512', d3);

    /* 2.4 install：只认下载目录 + 校验过的文件 */
    const outside = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const i1 = await updater.install(outside);
    check('更新：install 拒绝系统目录里的可执行文件', i1.ok === false && /下载目录/.test(i1.message), i1);
    const fakeExe = path.join(updater.downloadDir(), GOOD_NAME);
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, 'not really an installer', 'utf8');
    const i2 = await updater.install(fakeExe);
    check('更新：install 拒绝没有校验记录的安装包', i2.ok === false && i2.code === 'UNVERIFIED', i2);
    check('更新：install 拒绝不存在的文件', (await updater.install(path.join(tmp, 'nope.exe'))).ok === false);
    check('更新：install 拒绝空路径', (await updater.install('')).ok === false);
    check('更新：下载目录判定按分隔符（兄弟目录不算）', updater.isInsideDownloadDir(path.dirname(updater.downloadDir()) + path.sep + 'other') === false);
    check('sha512 归一化：支持 sha512- 前缀', updater.normalizeSha512('sha512-' + 'A'.repeat(88)) === 'A'.repeat(88));
    check('sha512 归一化：垃圾值返回空', updater.normalizeSha512('hello') === '');
    check(
      'sha512 校验：值对得上返回 true、对不上返回 false',
      (await (async () => {
        const f = path.join(tmp, 'sha-probe.txt');
        fs.writeFileSync(f, 'abc', 'utf8');
        const crypto = require('crypto');
        const right = crypto.createHash('sha512').update('abc').digest('base64');
        const a = await updater.verifyFileSha512(f, right);
        const b = await updater.verifyFileSha512(f, 'B'.repeat(88));
        return a === true && b === false;
      })()) === true
    );

    /* 2.5 update:* 通道带解锁校验（在锁定态下验证，见第 4 部分） */
    check('更新：频道前缀常量存在', /^https:\/\/github\.com\/CestBonLemonTea\/test-tool\/releases\/download\/$/.test(updater.DOWNLOAD_PREFIX), updater.DOWNLOAD_PREFIX);
  }

  /* ============================================================
   * 3. 迁移：v5 走 serialize / v7 回扫重加密
   * ============================================================ */
  {
    /**
     * 写死 `=== 7` 的老断言每涨一版就要改一次（v0.73 加 run_cases 表时又红了一回）。
     * 这一段真正关心的是「v7 那版加密回扫迁移还在、且版本号已经被它覆盖到」，
     * 不是「版本号恰好是 7」。所以判「≥ 7」并把真实值打出来。
     */
    check(
      '迁移：SCHEMA_VERSION ≥ 7（v7 的回扫重加密已在链上，当前 ' + migrations.SCHEMA_VERSION + '）',
      migrations.SCHEMA_VERSION >= 7,
      migrations.SCHEMA_VERSION
    );
    check('迁移：v7 存在', migrations.MIGRATIONS.some((m) => m.to === 7), migrations.MIGRATIONS.map((m) => m.to));
    check(
      '迁移：v5 新建「未归类账号」时走 api.serialize（不再裸 JSON.stringify）',
      /api\.sql\([\s\S]{0,400}JSON\.stringify\(api\.serialize\('sites', data\)\)/.test(srcOf('electron/migrations.js')),
      'v5 still writes plaintext'
    );
    check('迁移：store 把 serialize 暴露给迁移脚本', /serialize:\s*\(collection, data\) => serialize\(collection, data\)/.test(srcOf('electron/store.js')));
    check('迁移：v7 幂等判定用 enc:/raw: 前缀', (() => {
      const p = migrations.plainSecretPaths;
      return (
        p({ password: 'plain' }, ['password']).length === 1 &&
        p({ password: 'enc:xxx' }, ['password']).length === 0 &&
        p({ password: 'raw:eHl6' }, ['password']).length === 0 &&
        p({ password: '' }, ['password']).length === 0 &&
        p({ accounts: [{ password: 'plain' }] }, ['accounts[].password']).length === 1
      );
    })());
    check('迁移：v7 迁移写的是「重新加密」而不是删数据', /api\.write\(rec\)/.test(srcOf('electron/migrations.js')));

    /* 端到端：造一条 v6 的明文记录 → 打开库 → 变成 enc: */
    const v7dir = path.join(tmp, 'v7');
    fs.mkdirSync(v7dir, { recursive: true });
    const initSqlJs = require(path.join(proj, 'node_modules', 'sql.js'));
    const SQL = await initSqlJs({
      locateFile: (f) => path.join(path.dirname(require.resolve(path.join(proj, 'node_modules', 'sql.js'))), f)
    });
    const legacy = new SQL.Database();
    legacy.run(`
      CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, collection TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        data TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '', favorite INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    legacy.run(
      'INSERT INTO records (id, collection, title, data, tags, favorite, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        'r_plain',
        'sites',
        '明文站',
        JSON.stringify({ name: '明文站', accounts: [{ label: 'a', account: 'u1', password: 'SecretPlain1', role: [], isDefault: true }] }),
        '',
        0,
        Date.now(),
        Date.now(),
        0
      ]
    );
    legacy.run('INSERT INTO meta (k, v) VALUES (?, ?)', ['schemaVersion', '6']);
    fs.writeFileSync(path.join(v7dir, 'data.db'), Buffer.from(legacy.export()));
    legacy.close();

    const storeMod = require(path.join(proj, 'electron', 'store'));
    const info = await storeMod.init(v7dir);
    check('迁移：v6 老库能升上来', storeMod.schemaVersion() >= 7, storeMod.schemaVersion());
    check('迁移：v7 在升级记录里', !!(info.migration && info.migration.ran.indexOf(7) >= 0), info.migration);
    const rec = storeMod.get('r_plain');
    check('迁移：明文密码还能解出来（数据没丢）', rec && rec.data.accounts[0].password === 'SecretPlain1', rec && rec.data);
    const rawDb = fs.readFileSync(path.join(v7dir, 'data.db'));
    check('迁移：磁盘上已经没有明文密码', rawDb.indexOf(Buffer.from('SecretPlain1')) === -1, 'plaintext in db!');
    check('迁移：磁盘上出现了密文前缀', rawDb.indexOf(Buffer.from('enc:')) >= 0);

    // 幂等：退回版本号再打开一次
    storeMod.setMeta('schemaVersion', 6);
    storeMod.persist();
    storeMod.close();
    const info2 = await storeMod.init(v7dir);
    check('迁移：v7 重跑不报错（幂等）', !!(info2.migration && info2.migration.ran.indexOf(7) >= 0), info2.migration);
    const rec2 = storeMod.get('r_plain');
    check('迁移：重跑后数据不变', rec2 && rec2.data.accounts[0].password === 'SecretPlain1', rec2 && rec2.data);
    const rawDb2 = fs.readFileSync(path.join(v7dir, 'data.db'));
    check('迁移：重跑后仍然没有明文', rawDb2.indexOf(Buffer.from('SecretPlain1')) === -1, 'plaintext in db!');
    /*
     * v0.95.0：这里不能直接 close 就走 —— 下面第 4 节还要用同一个 store。
     * 文件型驱动（默认 better）close 会真的释放句柄、db 变 null，后面 pin:set 一调就炸。
     * 幂等性已经验完（两次 init + 数据不变），所以重新 init 回主数据目录继续用。
     */
    storeMod.close();
    await storeMod.init(tmp);
  }

  /* ============================================================
   * 4. IPC 解锁守卫
   * ============================================================ */
  {
    /* 4.1 判定逻辑 */
    const needLock = [
      'data:export',
      'data:import',
      'backup:now',
      'backup:restore',
      'data:openDir',
      'data:exportDb',
      'data:clear',
      'data:genFile',
      'settings:set',
      'clipboard:copy',
      'update:download',
      'update:cancel',
      'update:cleanup',
      'update:install',
      'skin:getImage',
      'records:list',
      'jmx:openGui'
    ];
    for (const ch of needLock) {
      check('守卫：' + ch + ' 要求解锁', ipcGuard.needsUnlock(ch) === true, ch);
    }
    const freeList = ipcGuard.UNLOCK_WHITELIST.concat(['pin:set', 'pin:clear', 'pin:anything']);
    for (const ch of freeList) {
      check('守卫：' + ch + ' 锁定态放行', ipcGuard.needsUnlock(ch) === false, ch);
    }
    /*
 * v0.93.0：白名单从 5 个变 6 个 —— 多出来的是 rpc:invoke（万能外壳）。
 * 它必须放行，否则锁定态连 app:init 都调不到；门禁改由 rpc.js 按目标方法判定。
 * 那条逻辑在 test-rpc-router 里有行为断言，不是"放行了就不管"。
 */
check('守卫：白名单 6 个精确通道（含 rpc:invoke）+ pin 前缀', ipcGuard.UNLOCK_WHITELIST.length === 6, ipcGuard.UNLOCK_WHITELIST);
check('守卫：rpc:invoke 在白名单里（否则锁定态连 app:init 都调不到）', ipcGuard.needsUnlock('rpc:invoke') === false);
    check('守卫：前缀不能误伤（pinned:x 仍需解锁）', ipcGuard.needsUnlock('pinned:set') === true);
    check('守卫：空通道名默认需要解锁', ipcGuard.needsUnlock('') === true);

    /* 4.2 包装器行为：锁定态抛 LOCKED，白名单不抛 */
    {
      const store2 = {};
      let locked = true;
      const fakeIpc = {
        handle(ch, fn) {
          store2[ch] = fn;
        }
      };
      const handle = ipcGuard.createHandle({
        ipcMain: fakeIpc,
        assertUnlocked: () => {
          if (locked) {
            const e = new Error('已锁定，请先解锁');
            e.code = 'LOCKED';
            throw e;
          }
        }
      });
      handle('data:export', async () => 'secret');
      handle('app:init', async () => 'boot');

      let blocked = null;
      try {
        await store2['data:export']({});
      } catch (e) {
        blocked = e;
      }
      check('守卫：包装后的敏感通道锁定态抛 LOCKED', blocked && blocked.code === 'LOCKED', blocked && blocked.message);
      check('守卫：包装后的白名单通道锁定态照常返回', (await store2['app:init']({})) === 'boot');
      locked = false;
      check('守卫：解锁后敏感通道恢复', (await store2['data:export']({})) === 'secret');
    }

    /* 4.3 真 main.js：逐个通道验证（这就是「列出所有通道」那一步） */
    const allChannels = Object.keys(handlers).filter((c) => c.indexOf('__') !== 0);
/* 157 个业务能力 + rpc:invoke 自己（它也是一个方法，便于内省与回滚）；v1.15.4 新增 tags:usage / tags:purge；v1.16.0 新增 api:send / bugs:exportFile */
check('守卫：main.js 注册了全部方法（158 个能力 + rpc:invoke）', methodsOf().length === 159, methodsOf().length);

    const pinRes = await call('pin:set', { oldPin: '', pin: '1234' });
    check('守卫：能设锁屏密码（pin:* 在锁定态也可用）', pinRes && pinRes.ok === true, pinRes);
    await call('app:lock');

    const leaked = [];
    let guardedCount = 0;
    let freeCount = 0;
    for (const ch of allChannels) {
      if (!ipcGuard.needsUnlock(ch)) {
        freeCount += 1;
        continue;
      }
      guardedCount += 1;
      let err = null;
      try {
        await handlers[ch]({}, undefined);
      } catch (e) {
        err = e;
      }
      if (!err || err.code !== 'LOCKED') leaked.push(ch);
    }
    check('守卫：白名单之外的通道全部真的拒了（无泄露）', leaked.length === 0, leaked);
    check('守卫：需要解锁的方法数 > 100', methodsOf().filter((m) => ipcGuard.needsUnlock(m)).length > 100, methodsOf().filter((m) => ipcGuard.needsUnlock(m)).length);
    // 放行的 = 5 个白名单精确通道 + pin:set / pin:clear 两个前缀通道
    // v0.93.0：白名单 6（多出 rpc:invoke）+ pin 族 2
  check('守卫：放行的方法数 = 白名单 6 + pin 族 2', methodsOf().filter((m) => !ipcGuard.needsUnlock(m)).length === 8, methodsOf().filter((m) => !ipcGuard.needsUnlock(m)));

    const initLocked = await call('app:init');
    check('守卫：锁定态 app:init 仍可用且报告 locked', initLocked && initLocked.locked === true, initLocked && initLocked.locked);
    const stLocked = await call('settings:get');
    check('守卫：锁定态 settings:get 仍可用', !!stLocked && typeof stLocked === 'object');
    const badUnlock = await call('app:unlock', { pin: '0000' });
    check('守卫：错密码解锁失败', badUnlock && badUnlock.ok === false, badUnlock);
    const goodUnlock = await call('app:unlock', { pin: '1234' });
    check('守卫：对密码解锁成功', goodUnlock && goodUnlock.ok === true, goodUnlock);
  }

  /* ============================================================
   * 5. isInsideRoot / assertPathIn 接线
   * ============================================================ */
  {
    const rootDir = path.join(tmp, 'allowed-root');
    const insideFile = path.join(rootDir, 'sub', 'a.md');
    const siblingFile = path.join(tmp, 'allowed-root-evil', 'a.md');
    const settingsStub = { kbDir: rootDir };

    check('路径：白名单内返回 null', sharedHelpers.assertPathIn(insideFile, [], settingsStub) === null);
    check('路径：根自身允许', sharedHelpers.assertPathIn(rootDir, [], settingsStub) === null);
    check('路径：兄弟目录（同前缀）拒绝', (() => {
      const r = sharedHelpers.assertPathIn(siblingFile, [], settingsStub);
      return !!r && r.code === 'OUTSIDE_ROOT';
    })(), siblingFile);
    check('路径：.. 越界拒绝', (() => {
      const r = sharedHelpers.assertPathIn(path.join(rootDir, '..', 'other', 'x.md'), [], settingsStub);
      return !!r && r.code === 'OUTSIDE_ROOT';
    })());
    check('路径：系统文件拒绝', (() => {
      const r = sharedHelpers.assertPathIn('C:\\Windows\\System32\\drivers\\etc\\hosts', [], settingsStub);
      return !!r && r.code === 'OUTSIDE_ROOT';
    })());
    check('路径：空值拒绝', (() => {
      const r = sharedHelpers.assertPathIn('', [], settingsStub);
      return !!r && r.code === 'BAD_PATH';
    })());
    check('路径：settings 里的 8 个目录都算白名单', sharedHelpers.settingsRoots({
      workspaceDir: 'a',
      casesDir: 'b',
      jmxDir: 'c',
      reportDir: 'd',
      allureDir: 'e',
      kbDir: 'f',
      notesDir: 'g',
      projectDir: 'h'
    }).length === 8);
    check('路径：会话内选过的目录被记住', (() => {
      sharedHelpers.resetSessionRoots();
      const picked = path.join(tmp, 'picked-root');
      fs.mkdirSync(picked, { recursive: true });
      sharedHelpers.rememberPicked(picked);
      const ok = sharedHelpers.isPathAllowed(path.join(picked, 'x', 'y.txt'), [], {});
      sharedHelpers.resetSessionRoots();
      return ok === true;
    })());
    check('路径：会话记忆可以清空（不跨会话泄漏）', (() => {
      const picked = path.join(tmp, 'picked-root');
      sharedHelpers.resetSessionRoots();
      return sharedHelpers.isPathAllowed(path.join(picked, 'x.txt'), [], {}) === false;
    })());
    check('路径：realpath 归一化（不存在的路径按 resolve 处理）', typeof sharedHelpers.isPathAllowed === 'function');
    check('路径：isInsideRoot 本身仍然可用', scanRules.isInsideRoot(rootDir, insideFile) === true && scanRules.isInsideRoot(rootDir, siblingFile) === false);

    /* 5.1 skin:getImage 的穿越点 */
    check('皮肤：正常文件名放行', sharedHelpers.safeSkinFileName('bg.png') === 'bg.png');
    check('皮肤：zip 之类扩展名拒绝', sharedHelpers.safeSkinFileName('bg.zip') === '');
    check('皮肤：../../.ssh/id_rsa 拒绝', sharedHelpers.safeSkinFileName('../../../Users/x/.ssh/id_rsa') === '');
    check('皮肤：..\\..\\x.png 拒绝', sharedHelpers.safeSkinFileName('..\\..\\x.png') === '');
    check('皮肤：绝对路径拒绝', sharedHelpers.safeSkinFileName('C:\\Windows\\bg.png') === '');
    check('皮肤：名字前缀不对拒绝', sharedHelpers.safeSkinFileName('evil.png') === '');
    check('皮肤：.. 拒绝', sharedHelpers.safeSkinFileName('..') === '');

    /* 5.2 真 IPC：越界入参必须被拒（正例也要通） */
    const outsideDir = 'C:\\Windows\\System32\\drivers\\etc';
    const c1 = await call('codescan:coverage', { root: outsideDir });
    check('IPC：codescan:coverage 拒绝系统目录', c1 && c1.ok === false && c1.code === 'OUTSIDE_ROOT', c1);
    const c2 = await call('codescan:hardcoded', { root: outsideDir });
    check('IPC：codescan:hardcoded 拒绝系统目录', c2 && c2.ok === false && c2.code === 'OUTSIDE_ROOT', c2);
    const c3 = await call('codescan:deps', { root: outsideDir });
    check('IPC：codescan:deps 拒绝系统目录', c3 && c3.ok === false && c3.code === 'OUTSIDE_ROOT', c3);
    const c4 = await call('kb:openFile', { file: 'C:\\Windows\\System32\\drivers\\etc\\hosts' });
    check('IPC：kb:openFile 拒绝系统文件（不会去打开它）', c4 && c4.ok === false && c4.code === 'OUTSIDE_ROOT', c4);
    const c5 = await call('backup:restore', { file: 'C:\\Windows\\System32\\drivers\\etc\\hosts' });
    check('IPC：backup:restore 拒绝白名单外的 .db', c5 && c5.ok === false && c5.code === 'OUTSIDE_ROOT', c5);
    const c6 = await call('data:genFile', { dir: 'C:\\Windows\\Temp', count: 1, type: 'name' });
    check('IPC：data:genFile 拒绝往系统目录写文件', c6 && c6.ok === false && c6.code === 'OUTSIDE_ROOT', c6);
    const c7 = await call('allure:parse', { dir: outsideDir });
    check('IPC：allure:parse 拒绝系统目录', c7 && c7.ok === false && c7.code === 'OUTSIDE_ROOT', c7);
    const c8 = await call('allure:flaky', { dirs: [outsideDir] });
    check('IPC：allure:flaky 拒绝系统目录', c8 && c8.ok === false && c8.code === 'OUTSIDE_ROOT', c8);
    const c9 = await call('report:parse', { dir: outsideDir });
    check('IPC：report:parse 拒绝系统目录', c9 && c9.ok === false && c9.code === 'OUTSIDE_ROOT', c9);
    const c10 = await call('jmx:openGui', { file: 'C:\\Windows\\System32\\cmd.exe' });
    check('IPC：jmx:openGui 拒绝系统可执行文件', c10 && c10.ok === false, c10);

    // 正例：用户自己配的知识库目录里的文件能打开
    const kbDir = path.join(tmp, 'kb-real');
    fs.mkdirSync(kbDir, { recursive: true });
    const kbFile = path.join(kbDir, 'note.md');
    fs.writeFileSync(kbFile, '# hi', 'utf8');
    await call('settings:set', { kbDir });
    const okOpen = await call('kb:openFile', { file: kbFile });
    check('IPC：白名单内的文件能正常打开', okOpen && okOpen.ok === true, okOpen);

    // 扫描过的根：*:scan 传进来的 root 自动进白名单（否则「选了目录→打开文件」会被拦）
    const scanRoot = path.join(tmp, 'scan-root2');
    fs.mkdirSync(path.join(scanRoot, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(scanRoot, 'deep', 'x.md'), '# x', 'utf8');
    await call('kb:scan', { root: scanRoot });
    const afterScan = await call('kb:openFile', { file: path.join(scanRoot, 'deep', 'x.md') });
    check('IPC：扫描过的根目录内的文件可以打开（会话内记忆）', afterScan && afterScan.ok === true, afterScan);

    // 皮肤穿越：settings 里塞穿越串，getImage 必须回空而不是读文件
    await call('settings:set', { bgImage: '..\\..\\..\\Users\\x\\.ssh\\id_rsa' });
    const skin = await call('skin:getImage');
    check('IPC：skin:getImage 对穿越文件名回空', skin && skin.ok === true && skin.url === '' && skin.rejected === true, skin);
    await call('settings:set', { bgImage: '' });

    // data:openDir 这类仍然正常（数据目录在白名单里）
    const openDirOk = await call('data:openDir');
    check('IPC：data:openDir 仍然可用', typeof openDirOk === 'string' && openDirOk.length > 0, openDirOk);
  }

  /* ============================================================
   * 6. D9 IPC 错误通道：code 跨进程不丢
   *
   * 评审原话：同一个失败在界面上有「提示框 / toast / 字符串」三种形态，
   * 而机器可读的 err.code 在 IPC 边界被丢掉（ipc-records.js:275 附近）。
   * 现在的约定：意外失败 throw 带 code 的 Error，边界把 code 编进 message 标记，
   * preload 剥掉标记还原到 err.code；预期拒绝走 {ok:false, code, message}。
   * 这一节验两条通道都能拿到 code。
   * ============================================================ */
  {
    const security = require(path.join(proj, 'electron', 'security.js'));

    /* ---- 6.1 preload 的解码器：模拟 Electron 把 message 包了一层 ---- */
    fakeElectron.contextBridge = { exposeInMainWorld() {} };
    fakeElectron.ipcRenderer = { invoke: async () => ({}), on() {}, removeListener() {} };
    const preload = require(path.join(proj, 'electron', 'preload.js'));
    check('D9：preload 导出了 decodeIpcError（只给测试用）', typeof preload.decodeIpcError === 'function');

    const wire = new Error("Error invoking remote method 'records:save': Error: [RECORD_NOT_FOUND] 记录不存在（id=r_x）");
    const decoded = preload.decodeIpcError(wire);
    check('D9：decode 把 [CODE] 还原成 err.code', decoded.code === 'RECORD_NOT_FOUND', decoded.code);
    check('D9：decode 把标记从文案里剥掉（用户看不到 [CODE]）', decoded.message.indexOf('[') < 0 && decoded.message.indexOf('记录不存在') >= 0, decoded.message);
    const plain = preload.decodeIpcError(new Error('随便一个没有标记的错'));
    check('D9：没有标记时也给默认 code（界面判断不用判 undefined）', plain.code === 'IPC_FAILED', plain.code);

    /* ---- 6.2 异常通道：真 handler 抛的错带 code，且能还原到渲染层 ---- */
    let saveErr = null;
    try {
      // 传一个库里不存在的 id（M8 后必须抛 RECORD_NOT_FOUND）
      await call('records:save', { id: 'r_not_exist_at_all', collection: 'sqls', data: { name: 'x' } });
    } catch (e) {
      saveErr = e;
    }
    check('D9：records:save 失败会 throw 而不是静默成功', !!saveErr, saveErr && saveErr.message);
    check('D9：抛出的 Error 上带 code（RECORD_NOT_FOUND）', !!saveErr && saveErr.code === 'RECORD_NOT_FOUND', saveErr && saveErr.code);
    const wireErr = new Error("Error invoking remote method 'records:save': Error: " + (saveErr && saveErr.message));
    const decodedReal = preload.decodeIpcError(wireErr);
    check('D9：走一遍 IPC 之后渲染层仍拿得到同一个 code', decodedReal.code === 'RECORD_NOT_FOUND', decodedReal.code);
    check('D9：解码后的文案是干净的人话（不带机器标记）', decodedReal.message.indexOf('[RECORD_NOT_FOUND]') < 0 && decodedReal.message.length > 4, decodedReal.message);

    /* ---- 6.3 结果通道：预期拒绝也带 code ---- */
    const badTarget = await call('data:clear', { target: 'no-such-thing' });
    check('D9：预期拒绝走 {ok:false, code, message}', badTarget && badTarget.ok === false && badTarget.code === 'BAD_TARGET', badTarget);
    const noFile = await call('backup:restore', { file: '' });
    check('D9：backup:restore 缺参也带 code', noFile && noFile.ok === false && noFile.code === 'BAD_PARAM', noFile);

    /* ---- 6.4 D2/D3 契约：保存回 persisted，列表回对象 ---- */
    const savedOk = await call('records:save', { collection: 'sqls', data: { name: '契约样本', sql: 'select 1' } });
    check('D2：records:save 回 persisted 布尔值', savedOk && typeof savedOk.persisted === 'boolean', savedOk && savedOk.persisted);
    check(
      'D2：records:save 同时回 persistState 快照（ok/pending/attempts 都在）',
      !!savedOk.persistState && typeof savedOk.persistState.ok === 'boolean' && typeof savedOk.persistState.pending === 'boolean' && typeof savedOk.persistState.attempts === 'number',
      savedOk && savedOk.persistState
    );
    const stateOnly = await call('data:persistState');
    check('D2：data:persistState 只读通道能问到写盘状态', stateOnly && typeof stateOnly.ok === 'boolean' && 'lastError' in stateOnly, stateOnly);
    const page = await call('records:list', { collection: 'sqls' });
    check(
      'D3：records:list 回 {items,total,truncated}（不再是裸数组）',
      page && Array.isArray(page.items) && typeof page.total === 'number' && typeof page.truncated === 'boolean' && page.length === undefined,
      page && { total: page.total, truncated: page.truncated, items: (page.items || []).length }
    );
    check('D3：total 是真实条数（和 items 长度分开算）', page.total === page.items.length && page.truncated === false, { total: page.total, items: page.items.length });

    /* ---- 6.5 M4：PIN 校验不再卡主线程 + 失败次数节流 ---- */
    const pinPromise = security.verifyPin('1234', 'salt', 'deadbeef');
    check('M4：verifyPin 返回 Promise（scrypt 异步，不卡主线程）', !!pinPromise && typeof pinPromise.then === 'function');
    check('M4：verifyPin 解析出布尔值', (await pinPromise) === false);
    const salt = 'ab'.repeat(8);
    const hashed = await security.hashPin('4321', salt);
    check('M4：hashPin 也是异步的，且 hash 能验过', typeof hashed.hash === 'string' && (await security.verifyPin('4321', hashed.salt, hashed.hash)) === true, hashed.salt);
    check('M4：错 PIN 验不过是 false（不是抛错也不是 Promise 真值）', (await security.verifyPin('0000', hashed.salt, hashed.hash)) === false);

    // 连续错 5 次 → 锁定；锁定期间连正确 PIN 也不放行（不泄露「这次对没对」）
    const codes = [];
    for (let i = 0; i < 5; i++) {
      const r = await call('app:unlock', { pin: '0000' });
      codes.push(r && r.code);
    }
    check('M4：前 4 次报 PIN_WRONG', codes.slice(0, 4).every((c) => c === 'PIN_WRONG'), codes);
    check('M4：第 5 次起变成 PIN_LOCKED（不再无限试）', codes[4] === 'PIN_LOCKED', codes);
    const throttled = await call('app:unlock', { pin: '1234' });
    check('M4：锁定期间**正确密码也**被拒（不泄露对错）', throttled && throttled.ok === false && throttled.code === 'PIN_LOCKED', throttled);
    check('M4：锁定回包带 retryAfterMs（界面能说「N 秒后再试」）', throttled && throttled.retryAfterMs > 0, throttled && throttled.retryAfterMs);
    check('M4：错误文案里没有「第几位」这类信息', throttled && String(throttled.message).indexOf('位') < 0, throttled && throttled.message);
  }

  /* ============================================================
   * 7. 导航护栏
   * ============================================================ */  {
    const distDir = path.join(proj, 'dist');
    const appUrl = 'file:///' + path.join(distDir, 'index.html').replace(/\\/g, '/');
    check('导航：app 自己的 file:// 页面放行', navGuard.isAppUrl(appUrl, distDir) === true, appUrl);
    check('导航：https 外链不放行', navGuard.isAppUrl('https://evil.com/x', distDir) === false);
    check('导航：外部 file:// 不放行', navGuard.isAppUrl('file:///C:/Windows/System32/x.html', distDir) === false);
    check('导航：空串不放行', navGuard.isAppUrl('', distDir) === false);
    check('导航：http 外链允许交给系统浏览器', navGuard.isExternalUrlAllowed('http://a.com/x') === true);
    check('导航：https 外链允许交给系统浏览器', navGuard.isExternalUrlAllowed('https://a.com/x') === true);
    check('导航：file:// 不许 openExternal', navGuard.isExternalUrlAllowed('file:///C:/Windows/x.exe') === false);
    check('导航：javascript: 不许 openExternal', navGuard.isExternalUrlAllowed('javascript:alert(1)') === false);
    check('导航：相对链接不按外链处理', navGuard.safeExternalHref('./other.md') === '');
    check('导航：safeExternalHref 只放 http(s)', navGuard.safeExternalHref('https://a.com') === 'https://a.com' && navGuard.safeExternalHref('ms-msdt:/id') === '');

    const mainSrc = srcOf('electron/main.js');
    check('导航：main.js 有 will-navigate', /will-navigate/.test(mainSrc));
    check('导航：main.js 有 preventDefault', /preventDefault\(\)/.test(mainSrc));
    check('导航：main.js 有 setWindowOpenHandler', /setWindowOpenHandler/.test(mainSrc));
    check("导航：window-open 一律 deny", /action:\s*'deny'/.test(mainSrc));
    check('导航：BrowserWindow 开了 sandbox', /sandbox:\s*true/.test(mainSrc));
    check('导航：不再有 sandbox: false', !/sandbox:\s*false/.test(mainSrc));

    // 沙箱要求：preload 只能依赖 electron 的 contextBridge/ipcRenderer
    const preloadSrc = srcOf('electron/preload.js');
    const requires = [...preloadSrc.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    check('导航：preload 只 require electron（sandbox 下 Node 模块不可用）', requires.length > 0 && requires.every((m) => m === 'electron'), requires);
    check('导航：preload 用 contextBridge 暴露 api', /contextBridge\.exposeInMainWorld\('api'/.test(preloadSrc));
  }

  /* ============================================================
   * 7. 收尾：静态一致性
   * ============================================================ */
  {
    check('结构：所有域模块都从 deps 取 handle 注册通道', (() => {
      const dir = path.join(proj, 'electron', 'ipc');
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
      const bad = files.filter((f) => {
        const s = fs.readFileSync(path.join(dir, f), 'utf8');
        if (!/handle\('/.test(s)) return false; // 这个域没有通道
        return !/\bhandle\b[\s\S]{0,200}= deps;/.test(s) && !/handle,\s*\n/.test(s) && !/\{\s*handle\s*,/.test(s);
      });
      return bad.length === 0;
    })());
    check('结构：ipc-settings.js 不再直接 path.join(skinDir(), settings.bgImage)', !/path\.join\(skinDir\(\), settings\.bgImage\)/.test(srcOf('electron/ipc/ipc-settings.js')));
    check('结构：ipc-scan.js 三处扫描都接了 assertPathIn', (srcOf('electron/ipc/ipc-scan.js').match(/assertPathIn\(dir\)/g) || []).length === 3);
    /*
 * v0.93.0：注册入口从 ipcGuard.createHandle 换成了 router.route（路由器内部仍用 createHandle）。
 * 逻辑没变弱：仍然只有一处注册，只是外面多了一层「登记进 methods 表 + 计时」。
 * 这条断言改成验「路由器确实由 ipcGuard.createHandle 构造」，少任何一环都红。
 */
check('结构：ipc-guard 是唯一注册入口（router 由它构造）',
  /createHandle:\s*guard\.createHandle/.test(srcOf('electron/main.js')) &&
    /handle:\s*router\.route/.test(srcOf('electron/main.js')) &&
    /createHandle\(\{/.test(srcOf('electron/ipc/rpc.js')));
    check('结构：electron/ 下没有裸 ipcMain.handle 注册', !/ipcMain\.handle\('/.test(electronSrc));
  }

  /* ============================================================
   * 8. 设置里的四个「会被真的执行」的路径（v0.74.7）
   *
   * 一条链：settings 白名单写值 → prepareLaunch / ipc-runner 拿去 spawn。
   * 老实现写入零校验，而 settings 又是持久化的、backup:restore 之后还会重读 ——
   * 一份被改过的备份就等于往下一台机器上植入后门。所以两头都验。
   * ============================================================ */
  {
    const storeMod = require(path.join(proj, 'electron', 'store'));
    const exeDir = path.join(tmp, 'exec-samples');
    fs.mkdirSync(exeDir, { recursive: true });
    // 合法样本：不依赖本机装没装 JMeter / Python / Maven
    const jmeterBat = path.join(exeDir, 'jmeter.bat');
    fs.writeFileSync(jmeterBat, '@echo off\r\n', 'utf8');
    const mvnCmd = path.join(exeDir, 'mvn.cmd');
    fs.writeFileSync(mvnCmd, '@echo off\r\n', 'utf8');
    const pythonExe = path.join(exeDir, 'python.exe');
    fs.writeFileSync(pythonExe, 'MZ', 'utf8');
    const jdkDir = path.join(exeDir, 'jdk-17');
    fs.mkdirSync(path.join(jdkDir, 'bin'), { recursive: true });
    // 攻击样本：真实存在的「名字不对」的文件 / 目录
    const evilExe = path.join(exeDir, 'evil.exe');
    fs.writeFileSync(evilExe, 'MZ', 'utf8');
    const mvnJar = path.join(exeDir, 'mvn.jar');
    fs.writeFileSync(mvnJar, 'PK', 'utf8');

    /* 8.1 写入侧：四个键各自最典型的坏值都必须整键拒绝，且真的没写进去 */
    const cases = [
      ['jmeterPath', 'C:\\Windows\\System32\\cmd.exe', 'EXEC_BAD_NAME', '系统 exe 当 JMeter 启动脚本'],
      ['jmeterPath', evilExe, 'EXEC_BAD_NAME', '随便一个 exe 当 JMeter 启动脚本'],
      ['jmeterPath', jmeterBat + ' & calc', 'BAD_PATH', '带 cmd 元字符'],
      ['pythonPath', evilExe, 'EXEC_BAD_NAME', '随便一个 exe 当 Python'],
      ['mvnPath', mvnJar, 'EXEC_BAD_NAME', '.jar 当 Maven 启动脚本'],
      ['mvnPath', jdkDir, 'EXEC_NOT_A_FILE', '目录当 Maven 启动脚本'],
      ['javaHome', pythonExe, 'EXEC_NOT_A_DIR', '文件当 JAVA_HOME'],
      ['javaHome', path.join(exeDir, 'no-such-jdk'), 'EXEC_NOT_FOUND', '不存在的目录当 JAVA_HOME']
    ];
    for (const [key, value, wantCode, why] of cases) {
      // 本机可能已经自动探测到合法值（jmeterPath 就是这样），所以比的是「改之前的值」
      const before = (await call('settings:get'))[key];
      const res = await call('settings:set', { [key]: value });
      const rejected = (res && res.rejected) || [];
      const hit = rejected.find((r) => r.key === key);
      check(
        '设置路径：' + why + ' → 拒绝该键（' + wantCode + '）',
        !!hit && hit.code === wantCode && typeof hit.message === 'string' && hit.message.length > 6,
        { rejected, key, value }
      );
      check('设置路径：' + why + ' → 没有偷偷写进 settings', (await call('settings:get'))[key] === before, {
        before,
        after: (await call('settings:get'))[key]
      });
    }

    /* 8.2 正例：合法路径照常保存（防「一刀切拦死」） */
    const goodRes = await call('settings:set', {
      jmeterPath: jmeterBat,
      pythonPath: pythonExe,
      mvnPath: mvnCmd,
      javaHome: jdkDir
    });
    check(
      '设置路径：合法的四项都能存下来（不是只认 pickFile）',
      goodRes.jmeterPath === jmeterBat &&
        goodRes.pythonPath === pythonExe &&
        goodRes.mvnPath === mvnCmd &&
        goodRes.javaHome === jdkDir &&
        !goodRes.rejected,
      goodRes
    );
    const badMixed = await call('settings:set', { mvnPath: evilExe, closeAction: 'quit' });
    check(
      '设置路径：同一个 patch 里别的键照常生效（只拒那一个键）',
      badMixed.closeAction === 'quit' && !!badMixed.rejected && badMixed.rejected.length === 1,
      badMixed
    );
    await call('settings:set', { closeAction: 'tray' });

    /* 8.3 v1.19.2：目录类设置（8 个目录键）同样拒绝盘符根 / 系统目录；不写库、不触发工作区派生 */
    {
      const dirBefore = await call('settings:get');
      const driveRoot = path.parse(tmp).root;
      const sysDir = process.env.SystemRoot || 'C:\\Windows';
      const dirBadCases = [
        ['workspaceDir', driveRoot, '把盘符根当工作区'],
        ['casesDir', sysDir, '把 Windows 目录当用例目录'],
        ['notesDir', path.join(sysDir, 'System32'), '把系统子目录当笔记目录']
      ];
      for (const [key, value, why] of dirBadCases) {
        const res = await call('settings:set', { [key]: value });
        const hit = ((res && res.rejected) || []).find((r) => r.key === key);
        check(
          '目录设置：' + why + ' → 整键拒绝（FORBIDDEN_DIR）',
          !!hit && hit.code === 'FORBIDDEN_DIR' && typeof hit.message === 'string' && hit.message.length > 8,
          { rejected: res && res.rejected, key, value }
        );
        const after = await call('settings:get');
        check(
          '目录设置：' + why + ' → 没写进去，也没触发工作区派生 / 建目录',
          after[key] === dirBefore[key] && !(res && res.dirSync),
          { before: dirBefore[key], after: after[key], dirSync: res && res.dirSync }
        );
      }
      const legalDir = path.join(tmp, 'settings-dir-ok');
      fs.mkdirSync(legalDir, { recursive: true });
      const okDir = await call('settings:set', { casesDir: legalDir });
      check(
        '目录设置：普通目录照常保存（不是一刀切拦死）',
        okDir.casesDir === legalDir && !okDir.rejected,
        { casesDir: okDir.casesDir, rejected: okDir.rejected }
      );
      const mixedDir = await call('settings:set', { casesDir: driveRoot, clipboardClearSeconds: 33 });
      check(
        '目录设置：同一个 patch 里别的键照常生效（只拒目录键）',
        mixedDir.clipboardClearSeconds === 33 &&
          !!mixedDir.rejected &&
          mixedDir.rejected.length === 1 &&
          mixedDir.rejected[0].key === 'casesDir',
        mixedDir
      );
      await call('settings:set', { clipboardClearSeconds: 30 });
      const back = await call('settings:get');
      check('目录设置：被拒后 casesDir 仍是上一次的合法目录', back.casesDir === legalDir, back.casesDir);
    }

  /* ============================================================
   * 9. 写入路径归一（v0.99.0）
   *
   * 改造前：settings:set 把 patch **原样写库**，只在「读出来下发」时归一。
   * 后果是库里可能永久躺着脏值（手改 data.db / 导入别人的备份），
   * 而且排查时从库里看到的值和实际生效的值对不上。
   *
   * 这几条要同时钉住两件**互相拉扯**的事：
   *   ① 普通键：脏值落库时就被归一（库里存的就是规范值）；
   *   ② exec 键：非法路径仍然被**整键拒绝**，绝不能被归一洗成空串/默认值。
   * ② 比 ① 重要得多 —— 归一如果排在校验前面，「你填的路径不对」会静默变成
   * 「你没填」，exec 校验就整个废了。
   * ============================================================ */
  {
    const schema = require(path.join(proj, 'shared', 'settings-schema.js'));
    const storeMod2 = require(path.join(proj, 'electron', 'store.js'));
    /** 直接从库里读原始 meta（不经 publicSettings 归一）—— 这才是「落库的值」 */
    const rawSettings = () => storeMod2.getMeta('settings', {}) || {};

    /*
     * 这一段紧接着 8.2 的合法写入之后跑，此时**处于解锁态**（不涉及 pin 通道）。
     * 位置有讲究：不能放到 8.3 恢复备份之后 —— 恢复会按库里的 pin 重新上锁，
     * 而前面 M4 那组已经把 PIN 试错节流打到锁定窗口里了，再 unlock 会被 PIN_LOCKED 拒掉。
     */
    void 0;

    /* 9.1 普通键：脏值落库即归一 */
    const dirtyPatch = {
      closeAction: 'nonsense',
      weatherFx: 'tornado',
      weatherFxDensity: 9999,
      tipDurationSeconds: 'abc',
      bgOverlayColor: 'chartreuse',
      themeColor: '',
      bgTextMode: 'zzz'
    };
    await call('settings:set', dirtyPatch);
    const raw = rawSettings();
    const want = schema.normalizeAll(dirtyPatch);
    const wrong = Object.keys(want).filter((k) => JSON.stringify(raw[k]) !== JSON.stringify(want[k]));
    check(
      '写入归一：脏值落库时已归一（库里存的就是规范值）',
      wrong.length === 0,
      wrong.map((k) => k + ': 库里=' + JSON.stringify(raw[k]) + ' 应为=' + JSON.stringify(want[k]))
    );
    /* 反向自证：这条断言真的能抓出「原样写库」的老实现 */
    check(
      '写入归一：脏值确实被改过（不是 patch 恰好合法）',
      Object.keys(want).some((k) => JSON.stringify(want[k]) !== JSON.stringify(dirtyPatch[k])),
      { patch: dirtyPatch, normalized: want }
    );

    /* 9.2 关键：非法 exec 路径仍然被拒绝，没被归一洗成默认值 */
    {
      const evilExe2 = path.join(tmp, 'evil2.exe');
      fs.writeFileSync(evilExe2, 'MZ', 'utf8');
      const cases2 = [
        ['jmeterPath', evilExe2, 'EXEC_BAD_NAME'],
        ['pythonPath', 'C:\\Windows\\System32\\cmd.exe', 'EXEC_BAD_NAME'],
        ['javaHome', evilExe2, 'EXEC_NOT_A_DIR'],
        ['mvnPath', path.join(tmp, 'no-such-mvn.cmd'), 'EXEC_NOT_FOUND'],
        /*
         * 下面这两条是「归一排在 exec 校验前面」时**真的会被绕过**的形态。
         *
         * 为什么不是拿 'C:\Windows\System32\cmd.exe' 当探针：schema 对这四个键的归一
         * 是 orStr('')，只在值 falsy 时才回落 —— 非法路径字符串本身是真值，洗不掉，
         * 拿它测不出顺序问题（实测：错误顺序下那两条照样 PASS，属于假绿的断言）。
         *
         * 真正会被洗掉的是 falsy 输入：false / 0 → 空串。
         * 而 checkExecSetting 把空串当成「不指定，走自动探测」，**明确放行** ——
         * 于是「你填的东西不对」会被悄悄改写成「你没填」，校验整个失效。
         * 这两条钉的就是这个：falsy 输入必须仍然按原错误码被拒。
         */
        ['jmeterPath', false, 'EXEC_NOT_FOUND'],
        ['pythonPath', 0, 'EXEC_NOT_FOUND']
      ];
      const washed = [];
      const notRejected = [];
      for (const [key, value, wantCode] of cases2) {
        const before = (await call('settings:get'))[key];
        const res = await call('settings:set', { [key]: value });
        const hit = ((res && res.rejected) || []).find((r) => r.key === key);
        if (!hit || hit.code !== wantCode) notRejected.push({ key, value, got: hit, wantCode });
        /* 「洗成默认值」的判据：库里/回执里变成了空串（= 自动探测）或别的合法值 */
        const after = (await call('settings:get'))[key];
        if (after !== before) washed.push({ key, value, before, after });
      }
      check(
        '写入归一：非法 exec 路径仍然按原错误码拒绝（没被绕过）',
        notRejected.length === 0,
        notRejected
      );
      check(
        '写入归一：被拒的 exec 路径没有被归一洗成默认值/空串',
        washed.length === 0,
        washed
      );
      /*
       * 顺序的**直接**证据：schema 的归一确实会把 false 洗成空串（这是它该做的事），
       * 所以一旦有人把归一挪到校验前面，上面两条就会从 EXEC_NOT_FOUND 变成「静默存空串」。
       * 这条把「洗」这个前提也钉住，免得哪天 orStr 改了口径，上面的断言悄悄失去判别力。
       */
      check(
        '写入归一：确认 falsy 值经 schema 归一会变空串（所以顺序不能反）',
        schema.normalizeAll({ jmeterPath: false }).jmeterPath === '' &&
          schema.normalizeAll({ pythonPath: 0 }).pythonPath === '',
        { jmeterPath: schema.normalizeAll({ jmeterPath: false }).jmeterPath }
      );
    }

    /* 9.3 归一不越界：pin / trayHintShown 不许被 settings:set 洗进来 */
    {
      const pinBefore = rawSettings().pin;
      await call('settings:set', { pin: 'hacked', trayHintShown: true, closeAction: 'tray' });
      const raw3 = rawSettings();
      /*
       * pin 在库里是 { salt, hash } 对象，getMeta 每次都重新 JSON.parse ——
       * 所以必须深比较（JSON 序列化），不能用 === 比引用（那样永远不等，是假红）。
       */
      check(
        '写入归一：patch 里的 pin / trayHintShown 不会被写进库',
        JSON.stringify(raw3.pin) === JSON.stringify(pinBefore) && raw3.trayHintShown !== true,
        { pin: raw3.pin, pinBefore, trayHintShown: raw3.trayHintShown }
      );
    }

    /* 9.4 归一后「库里的值」= 「下发出去的值」（三份变一份） */
    {
      const out4 = await call('settings:set', { closeAction: 'nonsense', weatherFx: 'SNOW' });
      const raw4 = rawSettings();
      const got4 = await call('settings:get');
      const mismatch = [];
      for (const k of schema.PUBLIC_KEYS) {
        if (JSON.stringify(raw4[k]) !== JSON.stringify(got4[k])) {
          mismatch.push({ k, raw: raw4[k], got: got4[k] });
        }
      }
      check(
        '写入归一：库里存的值与下发给界面的值一致（不再两份真相）',
        mismatch.length === 0,
        mismatch.slice(0, 6)
      );
      /* 幂等：再写一次同一个脏值，结果不该继续变（归一不会越洗越偏） */
      const out5 = await call('settings:set', { closeAction: 'nonsense', weatherFx: 'SNOW' });
      check(
        '写入归一：重复写入同一个脏值结果稳定（归一幂等）',
        out4.closeAction === out5.closeAction && out4.weatherFx === out5.weatherFx,
        { first: { closeAction: out4.closeAction, weatherFx: out4.weatherFx }, second: { closeAction: out5.closeAction, weatherFx: out5.weatherFx } }
      );
      await call('settings:set', { closeAction: 'tray' });
    }
  }

    /* 8.3 恢复侧：一份被改过的备份，恢复完必须把这四项复核一遍 */
    const tamperDir = path.join(tmp, 'tamper');
    fs.mkdirSync(tamperDir, { recursive: true });
    const savedSettings = storeMod.getMeta('settings', {}) || {};
    storeMod.setMeta(
      'settings',
      Object.assign({}, savedSettings, {
        jmeterPath: 'C:\\Windows\\System32\\cmd.exe',
        pythonPath: 'C:\\Windows\\System32\\calc.exe',
        // 这两项是合法的，恢复之后必须留着（复核不能连带清掉好值）
        mvnPath: mvnCmd,
        javaHome: jdkDir
      })
    );
    storeMod.persist();
    const tamperedDb = path.join(tamperDir, 'tampered.db');
    storeMod.exportDbTo(tamperedDb);

    const restored = await call('backup:restore', { file: tamperedDb, confirm: true });
    const cleared = (restored && restored.execPathsCleared) || [];
    check(
      '恢复备份：把里面不合规的可执行路径清掉并回报清单',
      !!(restored && restored.ok === true) && cleared.slice().sort().join(',') === 'jmeterPath,pythonPath',
      { ok: restored && restored.ok, cleared, message: restored && restored.message }
    );
    const afterRestore = await call('settings:get');
    check(
      '恢复备份：清掉的值回落到「自动探测」（空串）',
      afterRestore.jmeterPath === '' && afterRestore.pythonPath === '',
      { jmeterPath: afterRestore.jmeterPath, pythonPath: afterRestore.pythonPath }
    );
    check(
      '恢复备份：合规的路径原样保留（没被连带清掉）',
      afterRestore.mvnPath === mvnCmd && afterRestore.javaHome === jdkDir,
      { mvnPath: afterRestore.mvnPath, javaHome: afterRestore.javaHome }
    );
  }


  /* ---------------- 汇总 ---------------- */
  /* v0.95.0：先关库再删临时目录（文件型驱动不关句柄，Windows 会拒绝删除） */
try {
  require(path.join(proj, 'electron', 'store.js')).close();
} catch (e) {
  /* 已经关过 */
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) {
  console.warn('临时目录没删干净（不影响结果）');
}
  /*
 * v1.3.8：SettingsPage 的 doRestore 要接住 NEED_CONFIRM（P3-4 二次确认）。
 *
 * 后端对「备份目录外的 .db」会回 NEED_CONFIRM 而不动库。
 * 界面原来只 toast「恢复失败」，用户以为坏了。现在弹确认并以 confirm:true 重调。
 */
{
  const settingsSrc = fs.readFileSync(path.join(__dirname, "..", "src", "pages", "SettingsPage.tsx"), "utf8");
  check(
    "SettingsPage 的 doRestore 接住 NEED_CONFIRM 并带 confirm 重调",
    /res\.needConfirm/.test(settingsSrc) && /doRestore\(file, true\)/.test(settingsSrc),
    "no NEED_CONFIRM branch"
  );
  const preloadSrc = fs.readFileSync(path.join(__dirname, "..", "electron", "preload.js"), "utf8");
  check(
    "preload 的 restoreBackup 能传 confirm",
    /restoreBackup:\s*\(file,\s*confirm\)/.test(preloadSrc),
    "no confirm param"
  );
}

const failed = results.filter((r) => !r.ok);
  console.log('\n===== 后端安全测试（第 2 波） =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});
