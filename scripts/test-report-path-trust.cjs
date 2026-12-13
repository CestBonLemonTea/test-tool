'use strict';
/**
 * test-report-path-trust.cjs —— 「只读可信根」判定（assertReadablePath）。
 *
 * 这一套守的是用户实测的 bug：
 *   「测试执行」记录里存了 reportDir，当时解析得开；**重开软件再点就失败**。
 *   原因：assertPathIn 只认 settings 目录 + 本会话选过/扫过的目录，后者是内存，
 *   重启即空，于是库里存着的报告目录全部变成「不在允许范围内」。
 *
 * 验三件事：
 *   1. 纯函数：allow / deny 的边界（盘符根、系统目录、.. 逃逸、无关临时目录、
 *      前缀陷阱 C:\a vs C:\ab、不在可信根内但不存在 → 归属先判、不泄露存在性）；
 *   2. 真 IPC：归档过后清空会话白名单（模拟重启）→ 解析同一个 reportDir 仍然成功，
 *      而无关目录照样 OUTSIDE_ROOT；
 *   3. 源码：四个只读解析入口真的用了新守卫，写通道（jmx:writeback 等）没被放宽。
 *
 * 为什么用 node:assert + 自写 check：和 scripts/test-guard-paths.cjs 一个口径，
 * 不引任何第三方依赖，直接 node 跑。
 *
 * 跑法：node scripts/test-report-path-trust.cjs（最后一行打印 X/Y passed）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });

/* ============================================================
 * 0. 纯函数：直接 require shared-helpers（不加载 main.js）
 * ============================================================ */
const sharedHelpers = require(path.join(ROOT, 'electron', 'shared-helpers.js'));

/**
 * 造一个独立的临时目录树，**不放进任何 settings 根**，用来当「无关目录」。
 * 用 realpath 是因为 macOS 的 tmpdir 带 /var → /private/var 联接，
 * 这里要的是「真实路径」，和后端 realOrResolve 的视角一致。
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tt-path-trust-')));

/**
 * 业务目录另起一棵树：TT_DATA_DIR = tmp 会被当成可信根（数据目录自己），
 * 「无关目录」必须落在它外面，否则测的就不是「越界」了。
 */
const bizTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tt-path-biz-')));

function mk(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/* ============================================================
 * 一、纯函数判定
 * ============================================================ */
function pureChecks() {
  const casesDir = mk(path.join(tmp, 'cases'));
  const reportDir = mk(path.join(tmp, 'reports'));
  const kbDir = mk(path.join(tmp, 'kb'));
  const archived = mk(path.join(tmp, 'archived', 'run-1'));
  const unrelated = mk(path.join(tmp, 'unrelated'));
  const settings = { casesDir, reportDir, kbDir };

  const code = (target, extra) => {
    const r = sharedHelpers.assertReadablePath(target, settings, extra);
    return r ? r.code : null;
  };

  // ---- 正例：settings 里的三个根（用例 / 报告 / 知识库）----
  check('报告根自身可解析（根 == 目标也算在范围内）', code(reportDir) === null, code(reportDir));
  check('报告根下的子目录可解析', code(mk(path.join(reportDir, '2026-12-09'))) === null);
  check('用例根下的子目录可解析', code(mk(path.join(casesDir, 'demo'))) === null);
  check('知识库根下的子目录可解析', code(mk(path.join(kbDir, 'doc'))) === null);

  // ---- 正例：库里已归档的 reportDir（重启后唯一的救命绳）----
  check('库里归档过的目录即使不在 settings 里也可解析', code(archived, [path.join(tmp, 'archived')]) === null);

  // ---- 反例一：系统目录（哪怕它真的存在、哪怕被塞进 extraRoots）----
  const sysDir = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  check('C:\\Windows\\System32 被拒', code(path.join(sysDir, 'System32')) === 'OUTSIDE_ROOT', code(path.join(sysDir, 'System32')));
  check(
    '系统目录被当 extraRoots 塞进来也不放行（库被改过也不行）',
    code(path.join(sysDir, 'temp'), [sysDir]) === 'OUTSIDE_ROOT',
    code(path.join(sysDir, 'temp'), [sysDir])
  );

  // ---- 反例二：盘符根 ----
  const driveRoot = path.parse(tmp).root;
  check('盘符根被拒', code(driveRoot) === 'OUTSIDE_ROOT', code(driveRoot));

  // ---- 反例三：.. 逃逸出可信根 ----
  const escape = path.join(reportDir, '..', '..', 'Windows', 'System32');
  check('报告根 + ..\\..\\ 逃逸被拒', code(escape) === 'OUTSIDE_ROOT', code(escape));
  const escapeToUnrelated = path.join(reportDir, '..', 'unrelated');
  check('..\\ 逃回兄弟目录被拒（不是只判前缀字符串）', code(escapeToUnrelated) === 'OUTSIDE_ROOT', code(escapeToUnrelated));

  // ---- 反例四：完全无关的临时目录 ----
  check('完全无关的临时目录被拒', code(unrelated) === 'OUTSIDE_ROOT', code(unrelated));

  // ---- 反例五：前缀陷阱 C:\...\reports 与 C:\...\reports-evil ----
  const sibling = mk(path.join(tmp, 'reports-evil'));
  check(
    '同名前缀的兄弟目录 reports-evil 被拒（按路径分段比较，不是 startsWith）',
    code(sibling) === 'OUTSIDE_ROOT',
    code(sibling)
  );

  // ---- 空入参 ----
  check('空路径 → BAD_PATH（和越界分开）', code('') === 'BAD_PATH', code(''));

  // ---- 归属先判：越界且不存在的路径回 OUTSIDE_ROOT，不当「目录不存在」的存在性探针 ----
  const ghostOutside = path.join(unrelated, 'ghost-' + Date.now());
  check('不存在的越界路径 → OUTSIDE_ROOT（不泄露存在性）', code(ghostOutside) === 'OUTSIDE_ROOT', code(ghostOutside));

  // ---- 可信根内但不存在 → DIR_NOT_FOUND（前端才能说「被移动了」）----
  const ghostInside = path.join(reportDir, 'ghost-' + Date.now());
  const ghostRes = sharedHelpers.assertReadablePath(ghostInside, settings, []);
  check('可信根内但目录不存在 → DIR_NOT_FOUND', !!ghostRes && ghostRes.code === 'DIR_NOT_FOUND', ghostRes);
  check('错误文案说得出是哪个目录、且带「不存在」', !!ghostRes && /不存在/.test(ghostRes.message) && ghostRes.message.indexOf(ghostInside) >= 0, ghostRes && ghostRes.message);

  // ---- 可信根内的**文件** → NOT_A_DIR（解析的是目录）----
  const aFile = path.join(reportDir, 'result.jtl');
  fs.writeFileSync(aFile, 'x', 'utf8');
  const fileRes = sharedHelpers.assertReadablePath(aFile, settings, []);
  check('可信根内的文件 → NOT_A_DIR', !!fileRes && fileRes.code === 'NOT_A_DIR', fileRes);

  // ---- 目录联接 / 符号链接：指向系统目录也要拒（realpath 后才露出来）----
  const link = path.join(reportDir, 'win-link');
  let linked = false;
  try {
    fs.symlinkSync(sysDir, link, 'junction');
    linked = true;
  } catch (e) {
    linked = false;
  }
  if (linked) {
    check('报告根下的联接指向系统目录 → OUTSIDE_ROOT', code(path.join(link, 'System32')) === 'OUTSIDE_ROOT', code(path.join(link, 'System32')));
  } else {
    // 建不出联接（权限）就明说跳过，不假装测过
    results.push({ name: '联接绕过（跳过：本机不允许建 junction）', ok: true, extra: '' });
  }

  // 纯函数不写盘：跑完这里，上面造的目录一个都没被删改
  assert.ok(fs.existsSync(unrelated), '纯函数判定不该动文件系统');
}

/* ============================================================
 * 二、源码：四个只读入口真的换了守卫，写通道没被放宽
 * ============================================================ */
function sourceChecks() {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const helpersSrc = read('electron/shared-helpers.js');
  const allureSrc = read('electron/ipc/ipc-allure.js');
  const jtlSrc = read('electron/ipc/ipc-jtl.js');
  const guardSrc = read('electron/ipc-guard.js');
  const mainSrc = read('electron/main.js');

  check('shared-helpers 导出 assertReadablePath', /assertReadablePath\s*,/.test(helpersSrc));
  check(
    'assertReadablePath 先挡系统目录、再判归属、最后判存在（顺序写死）',
    (() => {
      const body = helpersSrc.slice(helpersSrc.indexOf('function assertReadablePath'));
      const iForbidden = body.indexOf('isForbiddenScanRoot');
      const iAllowed = body.indexOf('isPathAllowed');
      const iStat = body.indexOf('fs.statSync');
      return iForbidden >= 0 && iAllowed > iForbidden && iStat > iAllowed;
    })()
  );
  check('assertReadablePath 用 realOrResolve 归一化（不是纯字符串 startsWith）', /function isPathAllowed[\s\S]{0,400}realOrResolve/.test(helpersSrc));

  /** 抓某个通道的 handler 源码块（从 handle('x' 到下一个 handle(） */
  const blockOf = (src, channel) => {
    const re = /handle\(\s*'([^']+)'/g;
    const hits = [];
    let m;
    while ((m = re.exec(src))) hits.push({ ch: m[1], at: m.index });
    const i = hits.findIndex((h) => h.ch === channel);
    if (i < 0) return '';
    return src.slice(hits[i].at, i + 1 < hits.length ? hits[i + 1].at : src.length);
  };

  for (const ch of ['allure:parse', 'allure:flaky', 'allure:archive']) {
    check(ch + ' 走 assertReadablePath（只读可信根）', blockOf(allureSrc, ch).indexOf('assertReadablePath') >= 0);
    check(ch + ' 不再只用 assertPathIn 当唯一守卫', blockOf(allureSrc, ch).indexOf('assertPathIn(') < 0, ch);
  }
  check('report:parse 走 assertReadablePath', blockOf(jtlSrc, 'report:parse').indexOf('assertReadablePath') >= 0);
  check('report:parse 不再只用 assertPathIn 当唯一守卫', blockOf(jtlSrc, 'report:parse').indexOf('assertPathIn(') < 0);

  // 写通道：一个都不许换成只读档
  const writeRows = guardSrc.match(/\{\s*channel:\s*'(?:jmx:writeback|jmxgen:save|codegen:save|data:genFile|backup:restore)'[\s\S]*?guard:\s*'([a-zA-Z]+)'/g) || [];
  check('ipc-guard 表里 5 个写通道仍然登记 assertPathIn', writeRows.length === 5 && writeRows.every((row) => /guard:\s*'assertPathIn'/.test(row)), writeRows.join(' | '));

  // 四个解析通道登记成 trustedRead（新档位，由 test-guard-paths 的表驱动继续守）
  for (const ch of ['report:parse', 'allure:parse', 'allure:flaky', 'allure:archive']) {
    const re = new RegExp("channel:\\s*'" + ch + "'[\\s\\S]*?guard:\\s*'([a-zA-Z]+)'");
    const m = re.exec(guardSrc);
    check(ch + " 在 ipc-guard 表里登记为 trustedRead", !!m && m[1] === 'trustedRead', m && m[1]);
  }

  check('main.js 把库里 runs.reportDir 作为额外可信根注入', /recordedReportDirs/.test(mainSrc) && /data\.reportDir/.test(mainSrc));
  check('main.js 仍然注入 assertPathIn（写通道的守卫没被删）', /assertPathIn:\s*\(target/.test(mainSrc));
}

/* ============================================================
 * 三、真 IPC：模拟「归档过一次 → 重启 → 再解析」
 * ============================================================ */
const handlers = {};
const fakeElectron = {
  app: {
    setName() {},
    setAppUserModelId() {},
    setPath() {},
    getPath(p) {
      return path.join(tmp, 'electron', p);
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
    commandLine: { appendSwitch() {} },
    isPackaged: false
  },
  BrowserWindow: class {
    constructor() {
      this.webContents = { send() {}, on() {}, toggleDevTools() {}, setWindowOpenHandler() {} };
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
    handle(ch, fn) {
      handlers[ch] = fn;
    }
  },
  clipboard: { writeText() {}, readText: () => '', clear() {} },
  shell: { openExternal: async () => true, openPath: async () => '', showItemInFolder() {} },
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
    showErrorBox() {},
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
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

process.env.TT_DATA_DIR = tmp;
process.env.TT_NO_DEMO = '1';
delete process.env.TT_DEBUG;
require(path.join(ROOT, 'electron', 'main.js'));

/*
 * v0.94.0：通道收敛后 main.js 只注册 rpc:invoke（见 electron/ipc/rpc.js）。
 * 这里优先走同名老通道（DSH_LEGACY_CHANNELS=1 的回滚路径仍然覆盖到），
 * 没有就走 rpc:invoke 的 method 分发 —— 断言测的仍是「这个能力能不能调」。
 */
const call = (channel, payload) =>
  typeof handlers[channel] === 'function'
    ? handlers[channel]({}, payload)
    : handlers['rpc:invoke']({}, { method: channel, payload });

/** 造一份最小可解析的 allure-results */
function writeAllure(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'a-result.json'),
    JSON.stringify({ uuid: 'a', name: 'A', status: 'passed', start: 1, stop: 2, labels: [] }),
    'utf8'
  );
  return dir;
}

async function ipcChecks() {
  await new Promise((r) => setTimeout(r, 2500));
  const init = await call('app:init');
  check('应用已启动且未锁定（能调 IPC）', !!init && init.locked === false, init && init.locked);

  const scanRoot = mk(path.join(bizTmp, 'report-root'));
  const runDir = writeAllure(path.join(scanRoot, 'run-1', 'allure-results'));

  // 先确认「归档不是无条件放行」：没扫过/没归档过的目录一律拒
  const coldParse = await call('allure:parse', { dir: runDir });
  check('未扫过、未归档过的目录 → OUTSIDE_ROOT', coldParse && coldParse.ok === false && coldParse.code === 'OUTSIDE_ROOT', coldParse);

  // 真实入口：先扫根（用户选了目录），再归档
  await call('allure:scan', { root: scanRoot });
  const archived = await call('allure:archive', { dir: runDir, name: '路径信任测试-1' });
  check('扫描后归档成功（记录里写入了 reportDir）', archived && archived.ok === true, archived);

  const runs = (await call('records:list', { collection: 'runs' })).items || [];
  const rec = runs.find((r) => r && r.data && r.data.reportDir === runDir);
  check('库里确实存下了 reportDir', !!rec, runs.map((r) => r && r.data && r.data.reportDir));

  /* ---- 模拟「关掉软件再打开」：会话白名单是内存，清空即可 ----
   * 这一步才是 bug 的现场：修复前，清空之后 parse 必定 OUTSIDE_ROOT */
  sharedHelpers.resetSessionRoots();
  check('会话白名单已清空（模拟重启）', sharedHelpers.sessionRootsSnapshot().length === 0, sharedHelpers.sessionRootsSnapshot());

  const afterRestart = await call('allure:parse', { dir: runDir });
  check('重启后解析库里存着的 reportDir 仍然成功', afterRestart && afterRestart.ok === true, afterRestart && afterRestart.message);

  const afterRestartReport = await call('report:parse', { dir: runDir });
  check('重启后 report:parse 不再报 OUTSIDE_ROOT', !(afterRestartReport && afterRestartReport.code === 'OUTSIDE_ROOT'), afterRestartReport);

  const flaky = await call('allure:flaky', { dirs: [runDir] });
  check('重启后 allure:flaky 不再报 OUTSIDE_ROOT', !(flaky && flaky.code === 'OUTSIDE_ROOT'), flaky);

  // 重启后，**没归档过**的目录仍然拒绝（放宽只针对库里记着的）
  const unrelatedDir = writeAllure(path.join(bizTmp, 'unrelated-parallel', 'allure-results'));
  const coldAfterRestart = await call('allure:parse', { dir: unrelatedDir });
  check('重启后无关目录仍然 OUTSIDE_ROOT', coldAfterRestart && coldAfterRestart.code === 'OUTSIDE_ROOT', coldAfterRestart);

  // 系统目录：不管什么时候都拒
  const sysRes = await call('allure:parse', { dir: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') });
  check('系统目录仍然 OUTSIDE_ROOT', sysRes && sysRes.code === 'OUTSIDE_ROOT', sysRes);

  // 归档过、但目录被删了 → DIR_NOT_FOUND（前端能提示「可能被移动或删除」）
  // 重新扫一次 = 用户又选了一次目录：归档入口本身不是无条件放行，得先有信任来源
  await call('allure:scan', { root: scanRoot });
  const goneDir = writeAllure(path.join(scanRoot, 'run-2', 'allure-results'));
  const archived2 = await call('allure:archive', { dir: goneDir, name: '路径信任测试-2' });
  check('第二份报告归档成功', archived2 && archived2.ok === true, archived2);
  fs.rmSync(path.join(scanRoot, 'run-2'), { recursive: true, force: true });
  sharedHelpers.resetSessionRoots();
  const gone = await call('allure:parse', { dir: goneDir });
  check('记录还在、目录被删 → DIR_NOT_FOUND（不是越界）', gone && gone.code === 'DIR_NOT_FOUND', gone);
  check('DIR_NOT_FOUND 的文案可读（说得出哪个目录、为什么）', !!gone && /不存在/.test(gone.message) && gone.message.indexOf(goneDir) >= 0, gone && gone.message);

  // 盘符根：冷启动也好、有记录也好，一律拒
  const rootRes = await call('allure:parse', { dir: path.parse(tmp).root });
  check('盘符根仍然 OUTSIDE_ROOT', rootRes && rootRes.code === 'OUTSIDE_ROOT', rootRes);
}

/* ============================================================
 * 主流程
 * ============================================================ */
(async () => {
  pureChecks();
  sourceChecks();
  // main.js 已经在上面 require 了；等它 whenReady 注册完再走 IPC
  await ipcChecks();

  const failed = results.filter((r) => !r.ok);
  console.log('===== 只读可信根判定（reportDir 重启后仍可解析） =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  const passed = results.length - failed.length;
  // 最后一行固定口径：X/Y passed（全绿才会匹配这一行；有失败上面已经逐条打印）
  console.log('\n' + passed + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('测试自身崩了：', e);
  console.log('\n0/' + Math.max(results.length, 1) + ' passed');
  process.exit(1);
});
