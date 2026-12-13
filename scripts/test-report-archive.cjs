/* 报告归档到「测试执行」：
 *   后端 allure:archive（写 runs 一条 + reportDir 锚点 + 幂等策略 + 清晰错误）
 *   前端「关联报告」入口、归档按钮、两页互跳的交接槽
 *
 * 风格和 test-main.cjs 一致：stub 掉 electron，真 require main.js，
 * 用临时数据目录 + 临时 allure-results，不碰任何本机真实资产。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const tmp = path.join(os.tmpdir(), 'tt-archive-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });

const handlers = {};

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
      handlers[channel] = fn;
    }
  },
  clipboard: { writeText() {}, readText() { return ''; }, clear() {} },
  shell: { openExternal: async () => true, openPath: async () => '' },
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
  }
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
const methodsOf = () => require(path.join(ROOT, 'electron', 'ipc', 'rpc.js')).getRegisteredMethods();
const call = (channel, payload) =>
  typeof handlers[channel] === 'function'
    ? handlers[channel]({}, payload)
    : handlers['rpc:invoke']({}, { method: channel, payload });

/** 造一个 allure-results 目录（stop - start = 单条耗时） */
function writeAllureDir(root, name, cases) {
  const dir = path.join(root, name, 'allure-results');
  fs.mkdirSync(dir, { recursive: true });
  cases.forEach((c, i) => {
    fs.writeFileSync(
      path.join(dir, 'c' + i + '-result.json'),
      JSON.stringify({
        uuid: name + '-' + i,
        name: c.name || '用例' + i,
        fullName: c.fullName || 'demo.' + name + '.' + i,
        status: c.status,
        start: c.start,
        stop: c.stop,
        // 失败原因 / 堆栈：用例明细（run_cases）要把这两个字段带进库
        statusDetails: c.message || c.trace ? { message: c.message || '', trace: c.trace || '' } : undefined,
        labels: [{ name: 'suite', value: '归档用例' }]
      }),
      'utf8'
    );
  });
  return dir;
}

/* D3（2026-11-29 评审）：records:list 回 {items,total,truncated}，不再回裸数组。
 * 这里统一取 .items，下面 runs[0] / .find / .length 的用法一个都不用改。 */
const readRuns = async () => (await call('records:list', { collection: 'runs' })).items;
const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();

/**
 * 去掉注释再断言「没写死集合 key」。
 * 组件里的注释会写「旧实现写的是 xxx」，直接匹配源码会把说明文字当成代码。
 */
function stripComments(src) {
  return String(src || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/([^:'"`])\/\/.*$/gm, '$1');
}

(async () => {
  // 等 main.js 的 whenReady → store.init 跑完（和 test-main 同一个节奏）
  await new Promise((r) => setTimeout(r, 2500));
  const init = await call('app:init');
  check('应用已启动且未锁定（能调 IPC）', init && init.locked === false, init && init.locked);

  /* ---------------------------------------------------------------- *
   * 1. 通道 / 预加载存在
   * ---------------------------------------------------------------- */
  const { readElectronSource } = require('./_electron-src.cjs');
  const electronSrc = readElectronSource();
  check("后端注册了 ipcMain.handle('allure:archive')", /handle\('allure:archive'/.test(electronSrc), 'no channel');
  check('runs:cases 在运行时真的注册成了方法', methodsOf().indexOf('runs:cases') >= 0, methodsOf().filter((m) => /^runs:|^allure:/.test(m)));

  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  check('preload 暴露 allureArchive', /allureArchive:\s*\(payload\)\s*=>\s*invoke\('allure:archive'/.test(preloadSrc), 'no preload');

  /* 归档域源码：第 3.6 节（用例明细）和第 5 节（实现要点）都要看，读一次省事 */
  const ipcAllureSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-allure.js'), 'utf8');
  /* store 实例：main.js 里 require 的就是同一个模块，这里拿来验库级行为（明细 / 迁移） */
  const store = require(path.join(ROOT, 'electron', 'store.js'));

  const mockSrc = fs.readFileSync(path.join(ROOT, 'src', 'mockApi.ts'), 'utf8');
  check('浏览器预览的 mock 也实现了 allureArchive', /allureArchive:\s*async/.test(mockSrc), 'no mock');

  /* ---------------------------------------------------------------- *
   * 2. 归档行为：通过 / 失败 / 耗时 / 结果判定 / kind / reportDir
   * ---------------------------------------------------------------- */
  const allureRoot = path.join(tmp, 'allure-root');
  // 4 条用例：2 通过 / 1 失败 / 1 跳过；最后一条 stop=4000 用来验执行时间
  const mixedDir = writeAllureDir(allureRoot, 'run-mixed', [
    { status: 'passed', start: 1000, stop: 2000 },
    { status: 'passed', start: 2000, stop: 2500 },
    { status: 'failed', start: 2500, stop: 4000, name: '登录失败' },
    { status: 'skipped', start: 4000, stop: 4000 }
  ]);
  const passDir = writeAllureDir(allureRoot, 'run-pass', [{ status: 'passed', start: 5000, stop: 6000 }]);

  // 路径守卫只认白名单目录：把报告根目录配成 allureDir（用户真实操作也是这个顺序）
  await call('settings:set', { allureDir: allureRoot });

  const before = await readRuns();
  check('归档前测试执行是空的', before.length === 0, before.length);

  const a1 = await call('allure:archive', {
    dir: mixedDir,
    name: '登录回归-1125',
    env: 'test',
    passCount: 2,
    failCount: 1,
    total: 4,
    duration: 5000,
    note: '失败是环境超时'
  });
  check('归档返回 ok 且带记录 id', !!(a1 && a1.ok && a1.id), a1);

  const runs1 = await readRuns();
  check('归档后 runs 多了一条', runs1.length === 1, runs1.length);
  const r1 = runs1[0] || { data: {} };
  check('reportDir 原样存下来（关联报告的锚点）', norm(r1.data.reportDir) === norm(mixedDir), r1.data.reportDir);
  check('passCount 存对', r1.data.passCount === 2, r1.data.passCount);
  check('failCount 存对', r1.data.failCount === 1, r1.data.failCount);
  check('duration 存对（毫秒，前端传的优先）', r1.data.duration === 5000, r1.data.duration);
  check('有失败 → result = bad', r1.data.result === 'bad', r1.data.result);
  check("kind 用 'api'（runs 只有 api/perf 两档）", r1.data.kind === 'api', r1.data.kind);
  check('标题用传入的名称', r1.title === '登录回归-1125', r1.title);
  check('env 存对', r1.data.env === 'test', r1.data.env);
  check('备注落进「结论」', r1.data.conclusion === '失败是环境超时', r1.data.conclusion);
  check('执行时间取最后一条用例的 stop', r1.data.ranAt === 4000, r1.data.ranAt);
  check('首次归档 duplicated = false', a1.duplicated === false, a1.duplicated);
  check('返回里带统计（含跳过 = 4-2-1）', a1.counts && a1.counts.total === 4 && a1.counts.skipped === 1, a1.counts);

  /* 全过的一份：不传统计和名称，验证「回落到重新解析」+ 默认名 */
  const a2 = await call('allure:archive', { dir: passDir });
  check('全过的报告 result = ok', a2 && a2.ok && a2.result === 'ok', a2);
  const runs2 = await readRuns();
  check('归档后 runs 有两条', runs2.length === 2, runs2.length);
  const r2 = runs2.find((r) => norm(r.data.reportDir) === norm(passDir)) || { data: {} };
  check('没传统计时用解析结果（1 通过 0 失败）', r2.data.passCount === 1 && r2.data.failCount === 0, [r2.data.passCount, r2.data.failCount]);
  check('没传 duration 时用解析出的总耗时 1000ms', r2.data.duration === 1000, r2.data.duration);
  check('没传名称时自动生成「Allure 归档-月-日 时:分」', /^Allure 归档-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(r2.title || '')), r2.title);
  check('没传 env 时默认 test', r2.data.env === 'test', r2.data.env);

  /* ---------------------------------------------------------------- *
   * 3. 幂等：同一个 reportDir 再归档 → 新建一条 + duplicated 提示
   * ---------------------------------------------------------------- */
  const dup = await call('allure:archive', {
    dir: mixedDir,
    name: '登录回归-1125（复核）',
    env: 'staging',
    passCount: 2,
    failCount: 1,
    total: 4,
    duration: 5000
  });
  const runs3 = await readRuns();
  check('重复归档仍返回 ok', !!(dup && dup.ok), dup);
  check('重复归档新建一条（不覆盖原记录）', runs3.length === 3, runs3.length);
  check('重复归档的 id 和第一次不同', dup.id !== a1.id, [dup.id, a1.id]);
  check('重复归档返回 duplicated = true', dup.duplicated === true, dup.duplicated);
  check('重复归档回报已归档次数 = 1', dup.duplicates === 1, dup.duplicates);
  check('两条同目录记录都在，结论各自保留', runs3.filter((r) => norm(r.data.reportDir) === norm(mixedDir)).length === 2, runs3.length);
  const dupRecord = runs3.find((r) => r.id === dup.id) || { data: {} };
  check('第二条记录的环境按新传的存（staging）', dupRecord.data.env === 'staging', dupRecord.data.env);

  /* ---------------------------------------------------------------- *
   * 3.5 账本口径（v0.50.x）：kind 不再写死 api，可记成 UI 测试
   *     不传 kind = 老行为（api）；传 ui 存 ui；乱传回落 api
   * ---------------------------------------------------------------- */
  const a3 = await call('allure:archive', { dir: passDir, name: 'UI 冒烟-1125', kind: 'ui' });
  check('归档可以记成 UI 测试（kind 不再写死 api）', !!(a3 && a3.ok) && a3.kind === 'ui', a3 && a3.kind);
  const uiRec = (await readRuns()).find((r) => r.id === (a3 && a3.id)) || { data: {} };
  check('落库的 kind 是 ui', uiRec.data.kind === 'ui', uiRec.data.kind);
  const a4 = await call('allure:archive', { dir: passDir, name: '乱传类型-1125', kind: 'nonsense' });
  check('不认识的 kind 回落到 api（不写脏值）', !!(a4 && a4.ok) && a4.kind === 'api', a4 && a4.kind);

  /* ---------------------------------------------------------------- *
   * 3.6 用例明细（v8 run_cases，评审报告 §3.2）
   *
   * 以前归档只写 runs 汇总，parsed.tests 整体丢弃 →「这条用例上次通过吗」永远
   * 回答不了。现在明细跟着记录一起落库，通道 runs:cases 读回来。
   * ---------------------------------------------------------------- */
  const casesDir = writeAllureDir(allureRoot, 'run-cases', [
    // 1 通过 / 1 失败（带原因+堆栈）/ 1 跳过（start==stop，报告没给耗时）
    { name: '登录成功', status: 'passed', start: 1000, stop: 1128 },
    {
      name: '登录失败-密码错',
      status: 'failed',
      start: 1200,
      stop: 1400,
      message: '预期 200，实际 401',
      trace: 'at demo.LoginTest.login(LoginTest.java:42)'
    },
    { name: '旧接口（下游未部署）', status: 'skipped', start: 1500, stop: 1500 }
  ]);

  const a5 = await call('allure:archive', { dir: casesDir, name: '用例明细-1129' });
  check('归档带明细的报告 → ok + 记录 id', !!(a5 && a5.ok && a5.id), a5);

  const cases = await call('runs:cases', { runId: a5.id });
  check('runs:cases 返回 3 条明细', Array.isArray(cases) && cases.length === 3, cases);

  const c0 = (Array.isArray(cases) && cases[0]) || {};
  check('明细字段：case_id 用 Allure 的 uuid', c0.case_id === 'run-cases-0', c0.case_id);
  check('明细字段：case_name 原样落库', c0.case_name === '登录成功', c0.case_name);
  check('明细字段：status 小写归一（passed）', c0.status === 'passed', c0.status);
  check('明细字段：duration_ms = stop - start（128）', c0.duration_ms === 128, c0.duration_ms);
  check('明细字段：通过的没有 message / stack', c0.message === null && c0.stack === null, [c0.message, c0.stack]);
  check('明细字段：source 用 Allure 的 fullName', c0.source === 'demo.run-cases.0', c0.source);

  const c1 = (Array.isArray(cases) && cases[1]) || {};
  check('失败用例的 case_name / status / 耗时落库', c1.case_name === '登录失败-密码错' && c1.status === 'failed' && c1.duration_ms === 200, c1);
  check('失败原因（statusDetails.message）落进 message', c1.message === '预期 200，实际 401', c1.message);
  check('失败堆栈（statusDetails.trace）落进 stack', /LoginTest\.java:42/.test(String(c1.stack)), c1.stack);

  const c2 = (Array.isArray(cases) && cases[2]) || {};
  check('报告没给耗时（start == stop）→ duration_ms 是 null，不是 0', c2.duration_ms === null, c2.duration_ms);
  check('skipped 用例的 status 落库', c2.status === 'skipped', c2.status);

  const runRec5 = (await readRuns()).find((r) => r.id === a5.id) || { data: {} };
  check(
    '归档记录写了环境快照 data.envSnapshot（报告里的 env_snapshot 按本库模型落在这里）',
    !!(runRec5.data.envSnapshot && runRec5.data.envSnapshot.env === 'test'),
    runRec5.data.envSnapshot
  );
  check(
    '环境快照冻结了时间 + 报告根目录（能回答「这轮用什么环境跑的」）',
    !!(runRec5.data.envSnapshot && runRec5.data.envSnapshot.capturedAt > 0 && norm(runRec5.data.envSnapshot.allureDir) === norm(allureRoot)),
    runRec5.data.envSnapshot
  );
  check('环境快照不夹带设置里的秘密（只白名单几个路径字段）', !!runRec5.data.envSnapshot && Object.keys(runRec5.data.envSnapshot).every((k) => ['env', 'capturedAt', 'projectDir', 'allureDir', 'javaHome', 'mvnPath', 'pythonPath', 'jmeterPath'].indexOf(k) >= 0), Object.keys(runRec5.data.envSnapshot || {}));

  /* 同一份报告再归档一次：两条执行各自 3 条，谁也不串到谁身上，也不翻倍 */
  const a6 = await call('allure:archive', { dir: casesDir, name: '用例明细-1129（二次）' });
  const cases6 = await call('runs:cases', { runId: a6.id });
  const cases5b = await call('runs:cases', { runId: a5.id });
  check('同一份报告归档两次 → 两条执行各自 3 条明细（不翻倍、不串味）', cases6.length === 3 && cases5b.length === 3, [cases6.length, cases5b.length]);
  check('两次归档是两条不同的执行记录', a5.id !== a6.id, [a5.id, a6.id]);

  /* 真正的幂等：同一个 runId 反复写明细 → 先删后插，不翻倍 */
  const idemId = 'r_idem_probe';
  const probeRows = [
    { case_id: 'p1', case_name: '甲', status: 'passed', duration_ms: 10 },
    { case_id: 'p2', case_name: '乙', status: 'failed', duration_ms: 20, message: '炸了' }
  ];
  store.saveRunCases(idemId, probeRows);
  store.saveRunCases(idemId, probeRows);
  check('同一 runId 写两次明细 → 仍是 2 条（先删后插，幂等）', store.runCases(idemId).length === 2, store.runCases(idemId).length);

  /* case_id 认不出来（手工补的用例）→ 存 NULL，并能原样读回 */
  store.saveRunCases(idemId, [{ case_id: null, case_name: '手工补的用例', status: 'passed', duration_ms: 0, message: null, stack: null, source: null }]);
  const manual = store.runCases(idemId);
  check('case_id 认不出时存 NULL 且能读回 null', manual.length === 1 && manual[0].case_id === null, manual);
  check('case_id 为 NULL 不影响其余字段', manual[0] && manual[0].case_name === '手工补的用例' && manual[0].status === 'passed', manual[0]);
  check('duration_ms 传 0 读回 null（0 和「没给」不是一回事）', manual[0] && manual[0].duration_ms === null, manual[0] && manual[0].duration_ms);
  check('明细读写接口是 store 上的公开方法', typeof store.runCases === 'function' && typeof store.saveRunCases === 'function');

  /* 半份数据必须不可能：明细写失败 → 整笔回滚，连执行记录都不该留 */
  {
    const origSaveCases = store.saveRunCases;
    const runsBefore = (await readRuns()).length;
    store.saveRunCases = () => {
      throw new Error('模拟明细写失败');
    };
    const atomic = await call('allure:archive', { dir: casesDir, name: '半份数据探测' });
    store.saveRunCases = origSaveCases;
    const runsAfter = (await readRuns()).length;
    check('明细写失败 → 归档回 ok:false + SAVE_FAILED（不假装成功）', !!(atomic && atomic.ok === false && atomic.code === 'SAVE_FAILED'), atomic);
    check('明细写失败 → 执行记录跟着回滚，没有半份数据', runsAfter === runsBefore, [runsBefore, runsAfter]);
    check('回滚之后明细表里也没有这条执行（按名字找不到）', !store.listPage('runs').items.some((r) => r.title === '半份数据探测'));
  }

  check('空 runId → 返回 []（不抛）', JSON.stringify(await call('runs:cases', {})) === '[]', await call('runs:cases', {}));
  check('未知 runId → 返回 []（不抛）', JSON.stringify(await call('runs:cases', { runId: 'r_不存在' })) === '[]', await call('runs:cases', { runId: 'r_不存在' }));
  check('运行时注册了 runs:cases（方法表口径）', methodsOf().indexOf('runs:cases') >= 0, methodsOf().slice(0, 5));
  check('preload 暴露 runsCases(runId)', /runsCases:\s*\(runId\)\s*=>\s*invoke\('runs:cases'/.test(preloadSrc), 'no preload runsCases');
  check('归档把 parsed.tests 写进 run_cases（不再整体丢弃）', /toRunCases\(parsed\.tests\)/.test(ipcAllureSrc) && /saveRunCases\(/.test(ipcAllureSrc), 'no run cases write');
  check('写记录与写用例明细在同一个事务里（不留半份数据）', /withTransaction\(\(\)\s*=>\s*\{[\s\S]{0,300}saveRunCases\(/.test(ipcAllureSrc), 'not in one tx');

  /* ---------------------------------------------------------------- *
   * 4. 错误：缺目录 / 目录不存在 / 不是 allure 目录 / 越界
   * ---------------------------------------------------------------- */
  const runsBeforeErr = (await readRuns()).length;

  const noDir = await call('allure:archive', {});
  check('缺目录 → ok:false + NO_DIR', noDir && noDir.ok === false && noDir.code === 'NO_DIR', noDir);

  const missingDir = path.join(allureRoot, 'nope', 'allure-results');
  const notExist = await call('allure:archive', { dir: missingDir });
  check('目录不存在 → 明确错误', notExist && notExist.ok === false && notExist.code === 'DIR_NOT_FOUND', notExist);
  check('目录不存在的错误文案说得出是哪个目录', /不存在/.test(String(notExist.message || '')) && String(notExist.message || '').indexOf('allure-results') >= 0, notExist.message);

  const emptyDir = path.join(allureRoot, 'empty-run', 'allure-results');
  fs.mkdirSync(emptyDir, { recursive: true });
  const notAllure = await call('allure:archive', { dir: emptyDir });
  check('空目录 → 明确错误（不是 allure-results）', notAllure && notAllure.ok === false && notAllure.code === 'NOT_ALLURE_DIR', notAllure);
  check('不是 allure 目录的错误文案可读', /不是 allure-results 目录/.test(String(notAllure.message || '')), notAllure.message);

  const outsideRoot = path.join(os.tmpdir(), 'tt-outside-' + Date.now(), 'allure-results');
  fs.mkdirSync(outsideRoot, { recursive: true });
  fs.writeFileSync(
    path.join(outsideRoot, 'z-result.json'),
    JSON.stringify({ uuid: 'z', name: 'Z', status: 'passed', start: 1, stop: 2, labels: [] }),
    'utf8'
  );
  const outside = await call('allure:archive', { dir: outsideRoot });
  check('白名单外的目录被守卫拒绝', outside && outside.ok === false && outside.code === 'OUTSIDE_ROOT', outside);

  check('报错的这几次都没有写脏记录', (await readRuns()).length === runsBeforeErr, (await readRuns()).length);

  /* ---------------------------------------------------------------- *
   * 5. 后端实现要点（按源码断言，防止以后改回去）
   * ---------------------------------------------------------------- */
  // ipcAllureSrc 在上面第 1 节读好了（用例明细那段也要用）
  check('归档逻辑解析目录后再写库（不采信前端统计）', /allure\.parseAllureDir\(dir\)/.test(ipcAllureSrc), 'no re-parse');
  check('result 判定有 ok / bad / unknown 三种', /'bad'/.test(ipcAllureSrc) && /'ok'/.test(ipcAllureSrc) && /'unknown'/.test(ipcAllureSrc));
  check('幂等策略写明了「新建一条 + duplicated」', /duplicated:\s*duplicates > 0/.test(ipcAllureSrc), 'no duplicated flag');
  check('目录比较做了大小写/斜杠归一化', /function dirKey/.test(ipcAllureSrc), 'no dirKey');

  /* ---------------------------------------------------------------- *
   * 6. 前端：关联报告入口（runs 有、其余 4 个集合没有）
   * ---------------------------------------------------------------- */
  const { COLLECTIONS } = require('../shared/collections.js');
  const runsConf = COLLECTIONS.find((c) => c.key === 'runs');
  const linked = runsConf && runsConf.capabilities && runsConf.capabilities.linkedReport;
  check('runs 配了 capabilities.linkedReport → reportDir', !!linked && linked.field === 'reportDir', linked);
  // equals 归一化成数组（v0.50.x）：Allure 归档现在有 api / ui 两档，两档都要能回报告；
  // 压测（perf）的 reportDir 指向 JMeter 报告，报告分析页解析不了，必须排除
  const whenKinds =
    linked && linked.when && Array.isArray(linked.when.equals)
      ? linked.when.equals
      : [linked && linked.when ? linked.when.equals : ''];
  check(
    '关联报告在 api / ui 上给入口、压测不给（目录里是 JMeter 报告，解析不了）',
    !!linked && !!linked.when && linked.when.field === 'kind' && whenKinds.indexOf('api') >= 0 && whenKinds.indexOf('ui') >= 0 && whenKinds.indexOf('perf') < 0,
    linked && linked.when
  );
  const others = COLLECTIONS.filter((c) => c.key !== 'runs');
  check('其余集合都没有 linkedReport（列表不受影响）', others.every((c) => !(c.capabilities && c.capabilities.linkedReport)), others.map((c) => c.key));
  check('reportDir 字段不再限定只给压测（api 记录也要能看）', (() => {
    const f = runsConf.fields.find((x) => x.key === 'reportDir');
    return !!f && !f.onlyFor && !!f.formHidden && !!String(f.formHiddenReason || '').trim();
  })(), runsConf.fields.find((x) => x.key === 'reportDir'));

  const capsSrc = fs.readFileSync(path.join(ROOT, 'src', 'features', 'collections', 'capabilities.ts'), 'utf8');
  check('capabilities 暴露 linkedReport（页面不按集合 key 写 if/else）', /linkedReport:\s*LinkedReportCapability \| null/.test(capsSrc), 'no linkedReport');
  check('linkedReport 会校验字段真实存在', /function asLinkedReport/.test(capsSrc), 'no validator');

  const collectionSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'CollectionPage.tsx'), 'utf8');
  const collectionCode = stripComments(collectionSrc);
  check('列表渲染了「关联报告」图标', /title-report-link/.test(collectionCode) && /FileTextOutlined/.test(collectionCode), 'no icon');
  check('只有存在报告目录时才渲染图标', /linkedReportDir\(r\)\s*\?/.test(collectionCode), 'unguarded');
  check('入口按能力里的 when 条件过滤（压测不挂）', /cap\.when/.test(collectionCode), 'no when check');
  check('点图标不进详情（stopPropagation）', /e\.stopPropagation\(\);\s*\n\s*openLinkedReport\(r\)/.test(collectionCode), 'no stopPropagation');
  check('读取目录靠 caps.linkedReport，不硬编码 runs', /caps\.linkedReport/.test(collectionCode) && !/conf\.key === 'runs'/.test(collectionCode), 'hardcoded');

  /* ---------------------------------------------------------------- *
   * 7. 前端：归档按钮（独立组件，便于接入正在改的 ReportPage）
   * ---------------------------------------------------------------- */
  const archivePath = path.join(ROOT, 'src', 'components', 'AllureArchive.tsx');
  const archiveSrc = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : '';
  check('归档按钮组件存在', archiveSrc.length > 0, 'missing');
  check('按钮文案是「归档到执行记录」', /归档到执行记录/.test(archiveSrc), 'no label');
  check('按钮调 allure:archive', /api\.allureArchive\(/.test(archiveSrc), 'no invoke');
  check('预填自动生成的名称', /defaultName\(new Date\(\)\)/.test(archiveSrc), 'no prefill');
  check('环境下拉用共享的 ENV_OPTIONS', /ENV_OPTIONS/.test(archiveSrc), 'no env options');
  check('有备注输入（写进结论）', /Input\.TextArea/.test(archiveSrc), 'no note');
  check('摘要显示「N 个用例，x 通过 / y 失败 / z 跳过」', /\{counts\.total\} 个用例/.test(archiveSrc) && /counts\.failed/.test(archiveSrc) && /counts\.skipped/.test(archiveSrc), 'no summary');
  check('成功后给「去测试执行」的入口', /去「测试执行」页查看/.test(archiveSrc) && /type: 'collection', key: 'runs'/.test(archiveSrc), 'no link');
  check('重复归档时提示「之前归档过 N 次」', /duplicated/.test(archiveSrc) && /duplicates/.test(archiveSrc), 'no dup hint');

  const reportSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'ReportPage.tsx'), 'utf8');
  const reportWired = /AllureArchive/.test(reportSrc);
  // 报告页正在被别人改（步骤展示）：没接入不算失败，但要在汇总里喊出来
  if (!reportWired) console.log('  NOTE  报告页还没接入 <AllureArchive />（见交付 notes 的 3 行补丁）');

  /* ---------------------------------------------------------------- *
   * 8. 互跳：模块级交接槽 + App 的导航传参
   * ---------------------------------------------------------------- */
  const handoffPath = path.join(ROOT, 'src', 'features', 'allure', 'handoff.ts');
  const handoffSrc = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
  check('有 allure 的交接槽模块', /export function setAllureHandoff/.test(handoffSrc) && /export function takeAllureHandoff/.test(handoffSrc), 'no handoff');
  /**
   * v0.73（评审报告 §4.6 S1）：交接槽实现从「每个 feature 自己写一份 pending 变量」
   * 收成了 features/handoff/createSlot.ts 一个原语，allure 这份只剩薄封装。
   * 所以断言不能再盯 `pending = null; return value;` 那段字面代码（它已经挪走了），
   * 改成盯**真正的语义**：take 必须「先取值、再清槽、过期不返回」——
   * 盯原语本身，三个 feature 一起受益；顺带确认 allure 确实走上了这个原语。
   */
  const slotPath = path.join(ROOT, 'src', 'features', 'handoff', 'createSlot.ts');
  const slotSrc = fs.existsSync(slotPath) ? fs.readFileSync(slotPath, 'utf8') : '';
  check(
    '交接槽取完即清空（只能消费一次）',
    /const v = value;/.test(slotSrc) && /clear\(\);/.test(slotSrc) && /return isExpired \? null : v;/.test(slotSrc),
    'createSlot 的 take 不再「取值→清槽→过期不返回」'
  );
  check('allure 交接槽复用统一原语（不再自己写一份）', /createSlot</.test(handoffSrc) && /slot\.take\(/.test(handoffSrc), 'allure handoff 没走 createSlot');
  check('交接槽提供了挂载即消费的钩子', /export function useAllureHandoff/.test(handoffSrc), 'no hook');
  check('测试执行点图标时写入交接槽', /setAllureHandoff\(\{\s*dir/.test(collectionCode), 'no set');

  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
  check('App 给 CollectionPage 传了 onNavigate', /<CollectionPage[\s\S]{0,600}onNavigate=\{setRoute\}/.test(appSrc), 'no onNavigate');
  check('App 给 ReportPage 传了 onNavigate', /<ReportPage onNavigate=\{setRoute\}/.test(appSrc), 'no onNavigate');

  /* ---------------------------------------------------------------- *
   * 9. v8 迁移：老库（没有 run_cases 表）打开后自动建表，原数据不丢
   *
   * 为什么放在最后：这一段会把 store 重新开到另一个数据目录（同一个模块实例），
   * 上面那些 IPC 断言依赖 main.js 已经 init 好的那个目录，先跑完再换。
   * ---------------------------------------------------------------- */
  {
    const migrations = require(path.join(ROOT, 'electron', 'migrations.js'));
    check(
  /* v0.74.0：v9 新增 codegen_outputs（生成台账），run_cases 是 v8 加的；
   * 这条只钉「schema 不会比 run_cases 更旧」，具体版本号由 test-migrate 守 */
  'SCHEMA_VERSION >= 8（run_cases 已在该版本引入）',
  migrations.SCHEMA_VERSION >= 8,
  migrations.SCHEMA_VERSION
);
    check('迁移表里有 v8（只建表，不动记录）', migrations.MIGRATIONS.some((m) => m.to === 8), migrations.MIGRATIONS.map((m) => m.to));

    const initSqlJs = require(path.join(ROOT, 'node_modules', 'sql.js'));
    const SQLmod = await initSqlJs({
      locateFile: (f) => path.join(path.dirname(require.resolve(path.join(ROOT, 'node_modules', 'sql.js'))), f)
    });

    /** 读一个 .db 里的表/索引名（外开一个句柄，不动 store 的内存库） */
    const namesOf = (file) => {
      const h = new SQLmod.Database(new Uint8Array(fs.readFileSync(file)));
      try {
        const res = h.exec("SELECT name FROM sqlite_master WHERE type IN ('table','index')");
        return res.length ? res[0].values.map((v) => String(v[0])) : [];
      } finally {
        h.close();
      }
    };

    const legacyDir = path.join(tmp, 'legacy-v7');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyDb = path.join(legacyDir, 'data.db');
    // 造一个 v7 的库：records 有 deleted_at，**没有 run_cases 表**
    const ldb = new SQLmod.Database();
    ldb.run(`
CREATE TABLE records (id TEXT PRIMARY KEY, collection TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '', favorite INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX idx_records_collection ON records(collection);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE case_api_links (id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL, case_title TEXT NOT NULL, case_index INTEGER, api_id TEXT NOT NULL, source TEXT, created_at INTEGER);
CREATE UNIQUE INDEX idx_link ON case_api_links(file_path, case_title, api_id);
CREATE INDEX idx_records_deleted ON records(deleted_at);
`);
    const seedNow = Date.now();
    ldb.run(
      'INSERT INTO records (id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['r_legacy_run', 'runs', '老归档-1120', JSON.stringify({ name: '老归档-1120', kind: 'api', result: 'ok', env: 'test' }), '', 0, 0, seedNow, seedNow]
    );
    ldb.run('INSERT INTO records (id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      'r_legacy_site',
      'sites',
      '老站点',
      JSON.stringify({ name: '老站点', url: 'https://old.test.local' }),
      '老标签',
      1,
      0,
      seedNow,
      seedNow
    ]);
    ldb.run('INSERT INTO meta (k, v) VALUES (?, ?)', ['schemaVersion', '7']);
    fs.writeFileSync(legacyDb, Buffer.from(ldb.export()));
    ldb.close();

    check('造出来的老库确实没有 run_cases 表', namesOf(legacyDb).indexOf('run_cases') < 0, namesOf(legacyDb));

    const info = await store.init(legacyDir);
    const names = namesOf(legacyDb);
    check('v7 老库打开后自动建了 run_cases 表', names.indexOf('run_cases') >= 0, names);
    check('索引 idx_run_cases_run 也建了', names.indexOf('idx_run_cases_run') >= 0, names);
    check('迁移真的跑了 v8', !!(info.migration && info.migration.ran.indexOf(8) >= 0), info.migration);
    check(
  /* v0.74.0：schema 涨到 9（新增 codegen_outputs）。这条只要求「不低于 8」，
   * 精确版本号归 test-migrate.cjs 守 —— 否则每加一张表都要改这里，纯噪音 */
  '库里的 schema 版本 >= 8',
  store.schemaVersion() >= 8,
  store.schemaVersion()
);
    check('原数据不丢：老归档记录还在', (store.get('r_legacy_run') || {}).title === '老归档-1120', (store.get('r_legacy_run') || {}).title);
    check('原数据不丢：老站点连同标签都在', (() => {
      const s = store.get('r_legacy_site');
      return !!s && s.title === '老站点' && s.tags[0] === '老标签';
    })(), store.get('r_legacy_site'));
    check('老归档没有明细 → runsCases 回 []（不是报错）', JSON.stringify(store.runCases('r_legacy_run')) === '[]', store.runCases('r_legacy_run'));

    // 重开一次：不崩、不重复建、数据仍在（迁移+建表的幂等）
    const info2 = await store.init(legacyDir);
    check('再打开一次不崩，且不再跑迁移（已是 v8）', !info2.migration || info2.migration.ran.length === 0, info2.migration);
    check('再打开后表还在、数据还在', namesOf(legacyDb).indexOf('run_cases') >= 0 && (store.get('r_legacy_run') || {}).title === '老归档-1120');

    // 强行退回 v7 再开一次：v8 必须能重跑（幂等），数据一个都不能少
    store.setMeta('schemaVersion', 7);
    store.persist();
    const info3 = await store.init(legacyDir);
    check('v8 迁移可以重跑（幂等，不报错）', !!(info3.migration && info3.migration.ran.indexOf(8) >= 0), info3.migration);
    check('重跑迁移后老数据仍在', (store.get('r_legacy_run') || {}).title === '老归档-1120' && (store.get('r_legacy_site') || {}).title === '老站点');

    // 新表在老库上真能用：写一条明细再读回来
    store.saveRunCases('r_legacy_run', [{ case_id: 'legacy-1', case_name: '老报告里的用例', status: 'passed', duration_ms: 5 }]);
    const legacyCases = store.runCases('r_legacy_run');
    check('老库升级后 run_cases 能正常写读', legacyCases.length === 1 && legacyCases[0].case_name === '老报告里的用例', legacyCases);
    store.close();
  }

  /* ---------------------------------------------------------------- */
  const failed = results.filter((r) => !r.ok);
  console.log('\n===== 报告归档测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(outsideRoot), { recursive: true, force: true });
  } catch (e) {
    /* 临时目录删不掉不影响结论 */
  }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});