'use strict';
/* 更新包缓存（v1.15.2）：失败/取消删残包、启动清旧包、待安装包保留、设置页概况。
 * 全程用独立沙盒与假 Electron net，不碰真实 %TEMP%\test-tool-update。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const Module = require('module');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-update-cache-test-'));
const stub = require('./_stub-electron.cjs');
stub.app.getPath = (name) => (name === 'temp' ? sandbox : path.join(sandbox, 'stub-other'));
const cacheDir = path.join(sandbox, 'test-tool-update');
fs.mkdirSync(cacheDir, { recursive: true });
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return require.resolve('./_stub-electron.cjs');
  return origResolve.call(this, request, ...args);
};
const updater = require('../electron/updater.js');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (name, content) => fs.writeFileSync(path.join(cacheDir, name), content);
const exists = (name) => fs.existsSync(path.join(cacheDir, name));

/* ---------- 假下载通道 ---------- */
const netState = { mode: 'success', requests: [], partialSent: false };
function fakeRequest(opts) {
  const req = new EventEmitter();
  req.headers = {};
  req.aborted = false;
  req.setHeader = (k, v) => { req.headers[k] = v; };
  req.abort = () => {
    if (req.aborted) return;
    req.aborted = true;
    req.emit('abort');
  };
  req.end = () => {
    const range = String(req.headers.Range || req.headers.range || '');
    netState.requests.push(range);
    process.nextTick(() => {
      if (range === 'bytes=0-0') {
        if (netState.mode === 'probe-hang') return; // 留给取消用例：探测阶段被中止
        const res = new EventEmitter();
        res.statusCode = 206;
        res.headers = { 'content-range': 'bytes 0-0/64' };
        req.emit('response', res);
        res.emit('end');
        return;
      }
      const res = new EventEmitter();
      res.statusCode = 206;
      res.headers = {};
      req.emit('response', res);
      if (netState.mode === 'fail') {
        res.emit('data', Buffer.from('partial!'));
        setTimeout(() => res.emit('error', new Error('boom')), 2);
      } else if (netState.mode === 'cancel' || netState.mode === 'probe-hang') {
        res.emit('data', payload.subarray(0, 8));
        netState.partialSent = true;
        // 不发 end：等用户取消时 abort
      } else {
        res.emit('data', payload);
        res.emit('end');
      }
    });
  };
  return req;
}
const payload = Buffer.alloc(64, 7);
const goodSha = crypto.createHash('sha512').update(payload).digest('base64');
stub.net.request = fakeRequest;
const urlFor = (name) => updater.DOWNLOAD_PREFIX + 'v1.99.0/' + name;
const asset = (name) => ({ name, size: payload.length, url: urlFor(name), sha512: goodSha });
const waitFor = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pred()) return true;
    await sleep(10);
  }
  return false;
};

(async () => {
  try {
    /* ---------- 1. 概况 + 整体清理 ---------- */
    write('test-tool-Setup-1.10.0-x64.exe', 'old-installer');
    write('test-tool-Setup-1.13.0-x64.exe', 'new-installer');
    write('update-progress.ps1', 'progress-script');
    write('launcher.log', '1234567890');
    fs.mkdirSync(path.join(cacheDir, 'keep-subdir'), { recursive: true });
    const info0 = updater.cacheInfo();
    check('cacheInfo：固定目录就是 temp\\test-tool-update', info0.dir === cacheDir && info0.ok === true, info0);
    check('cacheInfo：文件数/安装包数/总字节准确', info0.fileCount === 4 && info0.installerCount === 2 && info0.totalBytes === Buffer.byteLength('old-installer') + Buffer.byteLength('new-installer') + Buffer.byteLength('progress-script') + 10, info0);
    check('cacheInfo：没有待安装包、不在下载中', info0.pendingName === '' && info0.downloading === false, info0);
    const freed0 = info0.totalBytes;
    const cl0 = updater.cleanup();
    check('cleanup：全部缓存文件被删并报告释放字节', cl0.ok === true && cl0.removed.length === 4 && cl0.skipped.length === 0 && cl0.freedBytes === freed0, cl0);
    check('cleanup：安装包/脚本/日志都不在了', !exists('test-tool-Setup-1.10.0-x64.exe') && !exists('test-tool-Setup-1.13.0-x64.exe') && !exists('update-progress.ps1') && !exists('launcher.log'));
    check('cleanup：子目录不碰', fs.existsSync(path.join(cacheDir, 'keep-subdir')));
    const infoEmpty = updater.cacheInfo();
    check('cacheInfo：清空后文件数为 0', infoEmpty.fileCount === 0 && infoEmpty.totalBytes === 0 && infoEmpty.installerCount === 0, infoEmpty);

    /* ---------- 2. 开新下载前只清旧安装包 ---------- */
    write('test-tool-Setup-1.10.0-x64.exe', 'old');
    write('test-tool-Setup-1.13.0-x64.exe', 'current');
    write('note.txt', 'not-an-installer');
    const pr = updater.pruneOldInstallers('test-tool-Setup-1.13.0-x64.exe');
    check('pruneOldInstallers：删掉旧版本 exe，保留同名目标', pr.ok === true && pr.removed.indexOf('test-tool-Setup-1.10.0-x64.exe') >= 0 && exists('test-tool-Setup-1.13.0-x64.exe'), pr);
    check('pruneOldInstallers：不删非安装包文件', exists('note.txt'));
    updater.cleanup();

    /* ---------- 3. 下载失败：重试后删掉写了一半的残包 ---------- */
    const failName = 'test-tool-Setup-1.98.0-x64.exe';
    netState.mode = 'fail';
    netState.requests = [];
    const rFail = await updater.download(asset(failName), () => {});
    check('下载失败：返回失败且不是取消', rFail.ok === false && !rFail.cancelled && /下载失败/.test(rFail.message), rFail);
    check('下载失败：残包已立即删除', !exists(failName));
    const infoFail = updater.cacheInfo();
    check('下载失败：缓存概况恢复为空、不在下载中、无待安装包', infoFail.fileCount === 0 && infoFail.downloading === false && infoFail.pendingName === '', infoFail);

    /* ---------- 4. 下载中不能清缓存；取消后删残包并落下 busy ---------- */
    const cancelName = 'test-tool-Setup-1.97.0-x64.exe';
    netState.mode = 'cancel';
    netState.requests = [];
    netState.partialSent = false;
    const pending = updater.download(asset(cancelName), () => {});
    check('取消用例：确实开始写目标安装包', await waitFor(() => netState.partialSent && exists(cancelName)), { req: netState.requests });
    const during = updater.cacheInfo();
    check('下载中：cacheInfo 标出正在下载与文件', during.downloading === true && during.installerCount === 1, during);
    const busyClean = updater.cleanup();
    check('下载中：cleanup 拒绝并返回 busy，残包不被抽走', busyClean.ok === false && busyClean.busy === true && exists(cancelName), busyClean);
    const busyPrune = updater.pruneOldInstallers('');
    check('下载中：pruneOldInstallers 同样让路', busyPrune.ok === false && busyPrune.busy === true, busyPrune);
    updater.cancel();
    const rCancel = await pending;
    check('取消下载：返回 cancelled:true', rCancel.ok === false && rCancel.cancelled === true, rCancel);
    check('取消下载：未下完的残包已删除', !exists(cancelName));
    const infoCancel = updater.cacheInfo();
    check('取消后：不再标下载中', infoCancel.downloading === false && infoCancel.fileCount === 0, infoCancel);

    /* ---------- 5. 刚打开就取消探测：不留下文件、不卡住 ---------- */
    const probeName = 'test-tool-Setup-1.96.0-x64.exe';
    netState.mode = 'probe-hang';
    netState.requests = [];
    const pProbe = updater.download(asset(probeName), () => {});
    check('探测阶段：请求已发出', await waitFor(() => netState.requests.length === 1), netState.requests);
    updater.cancel();
    const rProbe = await Promise.race([pProbe, sleep(1000).then(() => ({ timeout: true }))]);
    check('探测阶段取消：立即返回 cancelled，不留文件', rProbe.cancelled === true && rProbe.ok === false && !exists(probeName), rProbe);

    /* ---------- 6. 校验通过：标记待安装，清理时保留它 ---------- */
    const okName = 'test-tool-Setup-1.95.0-x64.exe';
    netState.mode = 'success';
    netState.requests = [];
    const rOk = await updater.download(asset(okName), () => {});
    check('下载成功：校验通过并返回文件', rOk.ok === true && rOk.file === path.join(cacheDir, okName) && rOk.sha512 === goodSha, rOk);
    const infoOk = updater.cacheInfo();
    check('下载成功：概况标出待安装包', infoOk.pendingName === okName && infoOk.installerCount === 1 && infoOk.downloading === false, infoOk);
    write('test-tool-Setup-1.94.0-x64.exe', 'stale');
    write('launcher.log', 'old-log');
    const pr2 = updater.pruneOldInstallers('');
    check('待安装包受保护：pruneOldInstallers 不删它', pr2.ok === true && exists(okName) && pr2.removed.indexOf(okName) === -1, pr2);
    updater.cleanup();
    check('待安装包受保护：手动 cleanup 也保留它', exists(okName), fs.readdirSync(cacheDir));
    write('test-tool-Setup-1.93.0-x64.exe', 'another-stale');
    const clOk = updater.cleanup();
    check('清理其余缓存：报告 kept 与释放字节', clOk.ok === true && clOk.kept.indexOf(okName) >= 0 && clOk.removed.indexOf('test-tool-Setup-1.93.0-x64.exe') >= 0 && clOk.freedBytes > 0 && exists(okName), clOk);

    /* ---------- 7. 再开新下载：上一次的待安装包会被当作旧包清掉 ---------- */
    netState.mode = 'fail';
    const fail2Name = 'test-tool-Setup-1.92.0-x64.exe';
    await updater.download(asset(fail2Name), () => {});
    check('开新下载：上一次待安装的旧包被清掉，新失败残包也没留下', !exists(okName) && !exists(fail2Name), fs.readdirSync(cacheDir));

    /* ---------- 8. 源码接线：启动清理 + 设置页入口 + 未解锁调用仍走守卫[WHITELIST?] ---------- */
    const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
    const misc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-misc.js'), 'utf8');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
    check('接线：main 启动时调用更新缓存清理且异常不外抛', /const updater = require\('\.\/updater'\)/.test(src) && /updater\.cleanup\(\)/.test(src) && /update cache cleanup failed/.test(src), 'main missing cleanup');
    check('接线：IPC 提供概况/清理/打开目录三条', /handle\('update:cacheInfo'/.test(misc) && /handle\('update:cleanup'/.test(misc) && /handle\('update:openDir'/.test(misc) && /shell\.openPath\(updater\.downloadDir\(\)\)/.test(misc), 'ipc-misc missing');
    check('接线：preload 暴露 updateCacheInfo / updateOpenDir', /updateCacheInfo:\s*\(\) => invoke\('update:cacheInfo'\)/.test(preload) && /updateOpenDir:\s*\(\) => invoke\('update:openDir'\)/.test(preload), 'preload missing');
  } catch (e) {
    check('测试过程未抛异常', false, String((e && e.stack) || e));
  } finally {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
    } catch (e) {
      /* 清沙盒失败不影响判定 */
    }
  }
  const failed = results.filter((r) => !r.ok);
  console.log('===== 更新包缓存 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();
