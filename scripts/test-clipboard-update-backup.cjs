/* 2026-12-25 三项体验修复的回归：
 *   1) 复制密码的 toast 按主进程回执（实际清空秒数）生成，不再写死 30 秒；
 *   2) 下载升级的状态搬出设置页：切页不打断，取消兜底与轮次保护仍生效；
 *   3) 每日自动备份开关：schema/主进程/渲染层三处接线，关掉后启动与巡检都不自动备份。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');
const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ---------- 1. 剪贴板提示文案：纯函数 + 真实 secret clipboard 回执 ---------- */
async function testClipboardChain() {
  const src = read('src/utils/clipboardHint.ts');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18' });
  const mod = { exports: {} };
  new Function('module', 'exports', out.code)(mod, mod.exports);
  const hint = mod.exports.clipboardHint;
  check('helper：无回执/布尔回执退回原提示', hint('密码已复制') === '密码已复制' && hint('密码已复制', true) === '密码已复制' && hint('密码已复制', null) === '密码已复制');
  check('helper：回执 15 秒 → 文案写 15 秒而不是 30 秒', hint('密码已复制', { ok: true, clearAfterSeconds: 15 }) === '密码已复制，15 秒后自动清空剪贴板');
  check('helper：回执 0 秒 → 明说不会自动清空', hint('密码已复制', { ok: true, clearAfterSeconds: 0 }) === '密码已复制（未开启自动清空，剪贴板会保留这份内容）');
  check('helper：小数秒按回执精度显示', hint('已复制', { clearAfterSeconds: 1.5 }) === '已复制，1.5 秒后自动清空剪贴板');
  check('helper：负数/脏值不冒充已开启清空', hint('已复制', { clearAfterSeconds: -1 }) === '已复制' && hint('已复制', { clearAfterSeconds: 'abc' }) === '已复制');
  const { createSecretClipboard } = require(path.join(ROOT, 'electron', 'clipboard-secret.js'));
  const mk = (secs) => {
    let text = '';
    let scheduled = null;
    const secret = createSecretClipboard({
      clipboard: { readText: () => text, writeText: (s) => { text = s; }, clear: () => { text = ''; } },
      getSettings: () => ({ clipboardClearSeconds: secs }),
      setTimer: (fn, ms) => { scheduled = { fn, ms }; return 1; },
      clearTimer: () => {}
    });
    return { secret, get scheduled() { return scheduled; } };
  };
  const h15 = mk(15);
  const ret15 = await h15.secret.copy('p', true);
  check('主进程回执：设置 15 秒 → clearAfterSeconds=15，定时器也是 15 秒', ret15 && ret15.ok === true && ret15.clearAfterSeconds === 15 && h15.scheduled.ms === 15000, ret15);
  const h0 = mk(0);
  const ret0 = await h0.secret.copy('p', true);
  check('主进程回执：0 秒 → clearAfterSeconds=0，不挂定时器', ret0 && ret0.ok === true && ret0.clearAfterSeconds === 0 && !h0.scheduled, ret0);
  const h30 = mk(undefined);
  const ret30 = await h30.secret.copy('p', true);
  check('主进程回执：设置缺省 → 默认 30 秒且回执同值', ret30 && ret30.clearAfterSeconds === 30 && h30.scheduled.ms === 30000, ret30);

  /* v1.15.3 线上回归：Electron 45 的 clipboard.readText()/writeText() 返回 Promise。
     旧实现把 Promise 当字符串比对，永远「不是我们写的」→ 到期不清。这里用返回 Promise 的假剪贴板锁死。 */
  const mkAsync = (secs) => {
    let text = '';
    let scheduled = null;
    const calls = [];
    const board = {
      readText: async () => text,
      writeText: async (s) => { calls.push('write:' + s); text = s; },
      clear: () => { calls.push('clear'); text = ''; }
    };
    const secret = createSecretClipboard({
      clipboard: board,
      getSettings: () => ({ clipboardClearSeconds: secs }),
      setTimer: (fn, ms) => { scheduled = { fn, ms }; return 1; },
      clearTimer: () => {}
    });
    return { secret, board, calls, get scheduled() { return scheduled; }, get text() { return text; }, setText: (s) => { text = s; } };
  };
  const a15 = mkAsync(15);
  const retA15 = await a15.secret.copy('Async-Passw0rd!', true);
  const pendingA15 = a15.scheduled && a15.scheduled.ms === 15000 && a15.text === 'Async-Passw0rd!';
  await a15.scheduled.fn();
  check('异步剪贴板（Electron 45）：writeText 完成后才挂 15 秒定时器；readText 返回 Promise 时到期仍能清空', retA15 && retA15.clearAfterSeconds === 15 && !!pendingA15 && a15.text === '' && a15.calls.join('|') === 'write:Async-Passw0rd!|write:|clear', { retA15, pendingA15, calls: a15.calls });

  const aChg = mkAsync(15);
  await aChg.secret.copy('pwd-a', true);
  aChg.setText('用户后来自己复制的内容');
  await aChg.scheduled.fn();
  check('异步剪贴板：到期读到的是别的内容（await 后才比对）→ 清空调用一次都不发', aChg.text === '用户后来自己复制的内容' && aChg.calls.join('|') === 'write:pwd-a', aChg.calls);

  const aNew = mkAsync(15);
  await aNew.secret.copy('pwd-old', true);
  const oldTask = aNew.scheduled.fn;
  await aNew.secret.copy('pwd-new', true);
  await oldTask();
  check('异步剪贴板：旧到期任务在新复制之后才跑 → 作废，不清掉新密码', aNew.text === 'pwd-new' && aNew.calls.join('|') === 'write:pwd-old|write:pwd-new', aNew.calls);

  const aReject = mkAsync(15);
  aReject.board.writeText = async (s) => { if (s === '') throw new Error('write empty rejected'); aReject.calls.push('write:' + s); };
  aReject.board.clear = () => { aReject.calls.push('clear'); throw new Error('clear threw'); };
  await aReject.secret.copy('pwd-reject', true);
  let rejectThrew = false;
  try { await aReject.scheduled.fn(); } catch (e) { rejectThrew = true; }
  check('异步剪贴板：到期写空文本的 Promise 被拒绝、clear 抛错 → 都吞掉不外抛，任务不炸', rejectThrew === false);

  const acc = read('src/components/AccountsEditor.tsx');
  check('账号编辑器：密码/账号复制提示都走实际回执 helper', /clipboardHint\('密码已复制', receipt\)/.test(acc) && /clipboardHint\('账号已复制', receipt\)/.test(acc));
  const col = read('src/components/CollectionPage.tsx');
  const rd = read('src/components/RecordDetail.tsx');
  check('列表页/详情页：复制提示走 clipboardHint，且不再写死「30 秒」', /clipboardHint\(label, receipt\)/.test(col) && /clipboardHint\(label, receipt\)/.test(rd) && !read('src/components/AccountsEditor.tsx').includes('30 秒后自动清空') && !col.includes('30 秒后自动清空') && !rd.includes('30 秒后自动清空'));
  check('列表/详情：打开站点后的密码复制提示也按回执', /clipboardHint\(`已打开，\$\{who\} 的密码已复制`, receipt\)/.test(col) && /clipboardHint\('已用浏览器打开，密码已复制', receipt\)/.test(rd));
  const mock = read('src/mockApi.ts');
  check('预览 copy 返回与真机同形回执（0 秒 = 预览不自动清空）', /copy: async \(text: string\) => \{[\s\S]{0,420}?return \{ ok: true, clearAfterSeconds: 0 \};/.test(mock));
}

/* ---------- 2. 下载升级 store：切页不丢状态、重复点击、失败、取消、兜底、晚到进度 ---------- */
async function testUpdateStore() {
  const src = read('src/features/update/updateStore.ts');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18' });
  const def = () => {
    let resolve;
    let reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
  };
  let checkResult = null;
  let checkImpl = async () => checkResult;
  let cancelImpl = async () => ({ ok: true });
  let downloadImpl = null;
  const calls = { check: [], download: [], cancel: 0, install: [] };
  const handlers = new Map();
  let nextToken = 1;
  const fakeApi = {
    updateCheck: (force) => { calls.check.push(force); return checkImpl(force); },
    updateDownload: (asset) => { calls.download.push(asset); return downloadImpl(asset); },
    updateCancel: () => { calls.cancel += 1; return cancelImpl(); },
    onUpdateProgress: (fn) => { const token = nextToken++; handlers.set(token, fn); return () => { handlers.delete(token); }; },
    updateInstall: async (file) => { calls.install.push(file); return { ok: true }; }
  };
  const timers = [];
  const fakeWindow = { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } };
  const mod = { exports: {} };
  const fakeRequire = (name) => {
    if (name === '../../api') return { __esModule: true, default: fakeApi };
    return require(name);
  };
  new Function('require', 'module', 'exports', 'window', out.code)(fakeRequire, mod, mod.exports, fakeWindow);
  const S = mod.exports;
  const found = (extra = {}) => ({
    ok: true, hasNew: true, latest: '1.16.0', asset: { name: 'test-tool-Setup-1.16.0-x64.exe', size: 100, url: 'https://example.invalid/setup.exe' },
    integrity: { ok: true }, ...extra
  });
  const reset = () => { S.__resetUpdateStoreForTests(); calls.check.length = 0; calls.download.length = 0; calls.cancel = 0; calls.install.length = 0; handlers.clear(); timers.length = 0; checkImpl = async () => checkResult; cancelImpl = async () => ({ ok: true }); };

  reset();
  check('初始是 idle', S.getUpdateSnapshot().state === 'idle');
  {
    const seen = [];
    const unsub = S.subscribeUpdateStore(() => seen.push(S.getUpdateSnapshot().state));
    checkResult = found();
    const res = await S.checkForUpdate(false);
    check('检查到新版：idle→checking→found，info 落地', res.hasNew && S.getUpdateSnapshot().state === 'found' && S.getUpdateSnapshot().info.latest === '1.16.0' && seen.join('>').includes('checking>found'), seen);
    unsub();
  }
  {
    reset();
    const pending = def();
    checkImpl = async () => pending.promise;
    const p = S.checkForUpdate(true);
    check('检查中状态为 checking', S.getUpdateSnapshot().state === 'checking');
    const second = await S.checkForUpdate(true);
    check('检查中重复点：busy 且不再发第二次 IPC', second.busy === true && calls.check.length === 1, { second, calls: calls.check });
    pending.resolve(found());
    await p;
    check('检查结果回来后进 found', S.getUpdateSnapshot().state === 'found');
  }
  {
    reset();
    const pending = def();
    checkResult = found();
    downloadImpl = () => pending.promise;
    await S.checkForUpdate(false);
    const run = S.startUpdateDownload();
    check('开始下载：状态进 downloading，订阅进度，清零旧进度', S.getUpdateSnapshot().state === 'downloading' && S.getUpdateSnapshot().pct === 0 && handlers.size === 1 && calls.download.length === 1);
    const duck = await S.startUpdateDownload();
    check('下载中重复点：busy，不另开一轮', duck.busy === true && calls.download.length === 1, duck);
    const chkBusy = await S.checkForUpdate(true);
    check('下载中不允许检查更新（免得冲掉下载状态）', chkBusy.busy === true && calls.check.length === 1 && S.getUpdateSnapshot().state === 'downloading');
    const handler = Array.from(handlers.values())[0];
    handler({ pct: 42.5, speed: 2048, eta: 3, connections: 4, received: 425, total: 1000 });
    check('进度回调更新 pct/speed/eta/并发数/已收字节', S.getUpdateSnapshot().pct === 42.5 && S.getUpdateSnapshot().speed === 2048 && S.getUpdateSnapshot().eta === 3 && S.getUpdateSnapshot().conns === 4 && S.getUpdateSnapshot().received === 425 && S.getUpdateSnapshot().total === 1000, S.getUpdateSnapshot());
    handler({ pct: 'bad', speed: 0, connections: 1 });
    check('脏 pct 归一为 0，不把 NaN 写进界面', S.getUpdateSnapshot().pct === 0 && S.getUpdateSnapshot().conns === 1);
    pending.resolve({ ok: true, file: 'C:\\Temp\\test-tool-update\\test-tool-Setup-1.16.0-x64.exe' });
    const done = await run;
    check('下载完成：ready、pct=100、记下安装包路径、退订进度', done.ok === true && S.getUpdateSnapshot().state === 'ready' && S.getUpdateSnapshot().pct === 100 && /Setup-1\.16\.0/.test(S.getUpdateSnapshot().file) && handlers.size === 0, S.getUpdateSnapshot());
    const installed = await S.installReadyUpdate();
    check('下载完成后可直接交给主进程安装，且传的是那个文件', installed.ok === true && calls.install.length === 1 && calls.install[0] === S.getUpdateSnapshot().file, calls.install);
  }
  {
    reset();
    checkResult = found();
    await S.checkForUpdate(false);
    const installed = await S.installReadyUpdate();
    check('没下完点安装：拒绝，不发 IPC', installed.ok === false && calls.install.length === 0, installed);
  }
  {
    reset();
    checkResult = found({ integrity: { ok: false, message: 'HTTP 404' } });
    await S.checkForUpdate(false);
    const res = await S.startUpdateDownload();
    check('校验文件拿不到：不发下载，状态 failed 并说明原因', res.ok === false && res.integrity === true && calls.download.length === 0 && S.getUpdateSnapshot().state === 'failed' && /latest\.yml/.test(S.getUpdateSnapshot().error) && /404/.test(S.getUpdateSnapshot().error), S.getUpdateSnapshot());
  }
  {
    reset();
    checkResult = found();
    await S.checkForUpdate(false);
    const pending = def();
    downloadImpl = () => pending.promise;
    const run = S.startUpdateDownload();
    pending.resolve({ ok: false, message: '网络断开' });
    const res = await run;
    check('下载失败回执：failed + 错误原文，进度退订', res.ok === false && S.getUpdateSnapshot().state === 'failed' && S.getUpdateSnapshot().error === '网络断开' && handlers.size === 0, S.getUpdateSnapshot());
  }
  {
    reset();
    checkResult = found();
    await S.checkForUpdate(false);
    downloadImpl = () => Promise.reject(new Error('EPIPE'));
    const res = await S.startUpdateDownload();
    check('下载抛错：被接住成 failed，不炸设置页', res.ok === false && S.getUpdateSnapshot().state === 'failed' && /EPIPE/.test(S.getUpdateSnapshot().error) && handlers.size === 0, { res, snap: S.getUpdateSnapshot() });
  }
  {
    reset();
    checkResult = found();
    await S.checkForUpdate(false);
    const pending = def();
    downloadImpl = () => pending.promise;
    const run = S.startUpdateDownload();
    const handler = Array.from(handlers.values())[0];
    let thrown = null;
    cancelImpl = async () => { throw new Error('cancel rpc failed'); };
    try { await S.cancelUpdateDownload(); } catch (e) { thrown = e; }
    check('取消 RPC 失败仍会抛给界面提示，并已排好兜底', thrown && /cancel rpc failed/.test(thrown.message) && timers.length === 1 && timers[0].ms === 2500, { throw: thrown, timers });
    pending.resolve({ ok: false, cancelled: true });
    await run;
    check('主进程回 cancelled：回到 found，旧进度清零', S.getUpdateSnapshot().state === 'found' && S.getUpdateSnapshot().pct === 0 && S.getUpdateSnapshot().received === 0);
    timers[0].fn();
    check('取消已正常结算后兜底不再改状态', S.getUpdateSnapshot().state === 'found');
    handler({ pct: 77 });
    check('晚到的旧进度被轮次守卫挡住', S.getUpdateSnapshot().pct === 0, S.getUpdateSnapshot());
  }
  {
    reset();
    checkResult = found();
    await S.checkForUpdate(false);
    const pending = def();
    downloadImpl = () => pending.promise;
    const run = S.startUpdateDownload();
    let slowText = '';
    await S.cancelUpdateDownload((text) => { slowText = text; });
    check('取消发出后主进程迟迟不结算：排了 2.5 秒兜底', timers.length >= 1 && timers[timers.length - 1].ms === 2500, timers);
    timers[timers.length - 1].fn();
    check('兜底触发：界面复位到 found、旧进度清零、提示已转达', S.getUpdateSnapshot().state === 'found' && S.getUpdateSnapshot().pct === 0 && /取消已发出/.test(slowText) && handlers.size === 0, { snap: S.getUpdateSnapshot(), slowText });
    pending.resolve({ ok: true, file: 'stale-late.exe' });
    const late = await run;
    check('兜底作废后的晚到成功回执不许把界面改成 ready', late.ok === true && S.getUpdateSnapshot().state === 'found' && S.getUpdateSnapshot().file === '', { late, snap: S.getUpdateSnapshot() });
    const next = def();
    downloadImpl = () => next.promise;
    const again = S.startUpdateDownload();
    check('兜底后可以立刻重试（新一轮 downloading）', S.getUpdateSnapshot().state === 'downloading' && calls.download.length === 2, { state: S.getUpdateSnapshot().state, downloads: calls.download.length });
    next.resolve({ ok: true, file: 'fresh.exe' });
    await again;
    check('重试成功进 ready，路径是新一轮的', S.getUpdateSnapshot().state === 'ready' && S.getUpdateSnapshot().file === 'fresh.exe');
  }
  {
    reset();
    checkImpl = async () => ({ ok: false, message: '没网' });
    const res = await S.checkForUpdate(false);
    check('检查失败：说明原因并回到 idle', res.ok === false && S.getUpdateSnapshot().state === 'idle');
    checkImpl = async () => { throw new Error('DNS 失败'); };
    let thrown = null;
    try { await S.checkForUpdate(false); } catch (e) { thrown = e; }
    check('检查抛错：交给界面提示，状态不能卡在 checking', thrown && /DNS/.test(thrown.message) && S.getUpdateSnapshot().state === 'idle');
  }

  const page = read('src/pages/SettingsPage.tsx');
  check('设置页用 useSyncExternalStore 订阅常驻 store', /useSyncExternalStore\(subscribeUpdateStore, getUpdateSnapshot, getUpdateSnapshot\)/.test(page));
  check('设置页的检查/下载/取消/安装全部走 store，不自己发 IPC 也不设本地进度状态', /await checkForUpdate\(/.test(page) && /await startUpdateDownload\(\)/.test(page) && /await cancelUpdateDownload\(/.test(page) && /await installReadyUpdate\(\)/.test(page) && !/api\.update(Check|Download|Cancel|Install)/.test(page) && !/setUpdateState|setUpdatePct|downloadSeq/.test(page));
  const aboutStart = page.indexOf('id="sec-about"');
  const about = page.slice(aboutStart, page.indexOf('<Modal', aboutStart));
  const aboutActions = about.slice(about.indexOf('icon={<CloudDownloadOutlined />}'), about.indexOf("{updateState === 'latest'"));
  check('关于区：检查更新组在前，缓存按钮组在后，四个按钮同一行', aboutActions.indexOf('检查更新') >= 0 && aboutActions.indexOf('重新检查更新（忽略缓存）') > aboutActions.indexOf('检查更新') && aboutActions.indexOf('打开下载目录') > aboutActions.indexOf('重新检查更新（忽略缓存）') && aboutActions.indexOf('清理更新缓存') > aboutActions.indexOf('打开下载目录'), aboutActions.slice(0, 160));
  check('关于区：解释性文案已砍掉（重试说明、缓存标题与脚注、待安装提示、DPAPI/热键解释）', about.length > 0 && !/重试会从头下载|下载完成后会校验文件完整性|更新包缓存|下载更新时先放在这里|待安装的包会保留|下次启动会自动清掉|DPAPI 异常|唤起窗口/.test(about));
  check('关于区：保留下载目录与缓存概况', /下载目录：\{updateCache/.test(about) && /现有 \$\{updateCache\.fileCount\} 个文件/.test(about) && /暂无缓存文件/.test(about));
}

/* ---------- 3. 每日自动备份开关：schema + 真实 store（临时目录）+ 接线 ---------- */
async function testAutoBackup() {
  const schema = require(path.join(ROOT, 'shared', 'settings-schema.js'));
  check('schema 默认 autoBackup=true 且可写', schema.DEFAULTS.autoBackup === true && schema.ALLOWED_KEYS.includes('autoBackup'));
  check('下发归一：缺省/脏值视为开启，明确 false 或字符串 "false" 才关', schema.publicSettingsOf({}).autoBackup === true && schema.publicSettingsOf({ autoBackup: '0' }).autoBackup === true && schema.publicSettingsOf({ autoBackup: false }).autoBackup === false && schema.publicSettingsOf({ autoBackup: 'false' }).autoBackup === false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-autobackup-'));
  const store = require(path.join(ROOT, 'electron', 'store.js'));
  try {
    await store.init(tmp);
    check('首次启动：默认开启，启动这次巡检就留下今天的备份', store.getAutoBackup() === true && store.listBackups().length >= 1, { auto: store.getAutoBackup(), backups: store.listBackups() });
    store.setAutoBackup(false);
    const namesBefore = store.listBackups().map((b) => b.name).join('|');
    store.setMeta('lastBackup', '2000-01-01');
    const skipped = store.dailyBackupTick();
    const namesAfter = store.listBackups().map((b) => b.name).join('|');
    check('关闭后巡检直接跳过：skipped=disabled，不备份、不写今天的 lastBackup', skipped.ok === true && skipped.skipped === 'disabled' && skipped.file === '' && namesAfter === namesBefore && store.getMeta('lastBackup') === '2000-01-01', { skipped, before: namesBefore, after: namesAfter, last: store.getMeta('lastBackup') });
    const manual = store.backup();
    check('关闭只停自动：手动「立即备份」照常生成文件', !!manual && fs.existsSync(manual) && store.listBackups().some((b) => b.name === path.basename(manual)) && fs.statSync(manual).size > 0, { manual, n: store.listBackups().length });

    store.setMeta('settings', { autoBackup: false, backupKeep: 10 });
    store.persist();
    await store.init(tmp);
    check('重启恢复：init 在第一次巡检前从库里读到 autoBackup=false', store.getAutoBackup() === false, store.getAutoBackup());
    const countAtBoot = store.listBackups().length;
    store.setMeta('lastBackup', '2000-01-01');
    const skippedBoot = store.dailyBackupTick();
    check('关闭状态重启后当天也不会先补一份；日期记账没被改成今天', skippedBoot.skipped === 'disabled' && store.listBackups().length === countAtBoot && store.getMeta('lastBackup') === '2000-01-01', { skippedBoot, countAtBoot, count: store.listBackups().length, last: store.getMeta('lastBackup') });

    const enabled = store.setAutoBackup(true);
    const ran = store.dailyBackupTick();
    const created = ran.file && fs.existsSync(ran.file);
    check('重新打开：立刻补当天这一份，成功后记下今天', enabled === true && ran.ok === true && !!created && store.getMeta('lastBackup') === new Date().toISOString().slice(0, 10), { enabled, ran, last: store.getMeta('lastBackup') });
    const second = store.dailyBackupTick();
    check('同一天再巡检不重复备份', second.skipped === 'already-today');
  } finally {
    try { store.close(); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }

  const schemaSrc = read('shared/settings-schema.js');
  check('schema 声明 autoBackup，默认 true', /autoBackup:\s*\{\s*type:\s*'boolean',\s*default:\s*true/.test(schemaSrc));
  const mainSrc = read('electron/main.js');
  check('主进程 loadSettings 把备份开关同步给 store', /settings\.autoBackup = store\.setAutoBackup\(settings\.autoBackup\)/.test(mainSrc));
  const storeSrc = read('electron/store.js');
  const initAt = storeSrc.indexOf('async function init(dataDir)');
  const initBlock = storeSrc.slice(initAt, initAt + 5000);
  check('store.init 在第一次 dailyBackupTick 之前恢复开关（不是先备份再读设置）', /const bootSettings = getMeta\('settings', \{\}\) \|\| \{\};/.test(initBlock) && /setAutoBackup\(bootSettings\.autoBackup\);/.test(initBlock) && initBlock.indexOf('setAutoBackup(bootSettings.autoBackup)') < initBlock.indexOf('dailyBackupTick()') && initBlock.includes('setAutoBackup(bootSettings.autoBackup)'));
  const dailyAt = storeSrc.indexOf('function dailyBackupTick()');
  const dailyCheck = storeSrc.indexOf('if (!autoBackup)', dailyAt);
  const dailyReadLast = storeSrc.indexOf("getMeta('lastBackup')", dailyAt);
  check('dailyBackupTick：先判开关，关着不读/写 lastBackup', dailyCheck > dailyAt && dailyReadLast > dailyCheck && dailyCheck - dailyAt < 300);
  const ipc = read('electron/ipc/ipc-settings.js');
  const ipcBlock = ipc.slice(ipc.indexOf('if (patch && patch.autoBackup !== undefined)'), ipc.indexOf('if (patch && patch.autoBackup !== undefined)') + 420);
  check('settings:set：立刻生效；重新打开时马上补当天；不碰手动备份', /settings\.autoBackup = store\.setAutoBackup\(settings\.autoBackup\)/.test(ipcBlock) && /if \(settings\.autoBackup\) store\.dailyBackupTick\(\)/.test(ipcBlock));
  const settingsPage = read('src/pages/SettingsPage.tsx');
  check('设置页：备份区有开关，默认开、关闭可关；文案说明手动与写回不受影响', /<Switch[^>]*checked=\{settings\.autoBackup !== false\}[\s\S]{0,180}saveSettings\(\{ autoBackup: checked \}\)/.test(settingsPage) && /每日自动备份/.test(settingsPage) && /手动「立即备份」和 JMX 写回前的备份照常/.test(settingsPage));
  const mock = read('src/mockApi.ts');
  check('预览：初始化透传 autoBackup，保存时与真机同样归一', /autoBackup: settings\.autoBackup,/.test(mock) && /settings\.autoBackup = settings\.autoBackup !== false && settings\.autoBackup !== 'false'/.test(mock));
}

(async () => {
  await testClipboardChain();
  await testUpdateStore();
  await testAutoBackup();
  let pass = 0;
  for (const r of results) {
    if (r.ok) { pass++; console.log('  |   PASS  ' + r.name); }
    else console.log('  |   FAIL  ' + r.name + '  -> ' + r.extra);
  }
  console.log('\n  |  ' + pass + '/' + results.length + ' passed');
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
