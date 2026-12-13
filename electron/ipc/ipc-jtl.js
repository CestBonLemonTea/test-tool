'use strict';
/**
 * ipc-jtl.js —— 压测报告（jtl / statistics.json）域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 通道前缀是 report:（历史原因，前端一直这么调），不是 jtl:。
 */
const jtlReport = require('../jtl');
const { acceptScanRoot } = require('../shared-helpers');

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, getWindow, getSettings, saveSettings, assertUnlocked, assertPathIn, rememberPicked } = deps;

  /** 解析入口的路径守卫：见 ipc-allure.js 同名变量（历史 reportDir 重启后要能解析） */
  const assertReadablePath = typeof deps.assertReadablePath === 'function' ? deps.assertReadablePath : deps.assertPathIn;

  // ---- 压测报告导入（jtl / statistics.json）----

  /** 扫描报告根目录，列出所有可导入的跑批 */
  handle('report:scan', async (e, { root } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const dir = (root && String(root).trim()) || settings.reportDir;
    // 扫描根守卫 + 记进会话白名单（v0.50.0 的 P0 修复，见 ipc-knowledge.js kb:scan）
    const badSeed = acceptScanRoot(dir);
    if (badSeed) return badSeed;
    return jtlReport.scanReportRoot(dir);
  });

  /** 选一个跑批目录，解析并返回预览（不写库） */
  handle('report:pick', async () => {
    assertUnlocked();
    const settings = getSettings();
    const result = await dialog.showOpenDialog(getWindow(), {
      title: '选择压测结果目录（含 result.jtl 或 html-report）',
      properties: ['openDirectory'],
      defaultPath: settings.reportDir || undefined
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    const dir = result.filePaths[0];
    // 用户明确选过的目录 → 本会话可信根（随后 report:parse 拿同一个目录才不会被拦）
    rememberPicked(dir);
    try {
      const parsed = jtlReport.parseReportDir(dir);
      return { ok: true, report: parsed };
    } catch (err) {
      return { ok: false, message: (err && err.message) || '解析失败' };
    }
  });

  /**
   * 解析指定目录（扫描列表里点某一条时用）。
   * jmxFile 可选：跑批输出目录通常不复制 jmx，而并发线程数和分位标签（pct1/2/3）
   * 只有 jmx 里才有。给了就一并读，缺口径缺字段会降级但不会瞎编；不给就只看目录。
   */
  handle('report:parse', async (e, { dir, jmxFile } = {}) => {
    assertUnlocked();
    if (!dir) return { ok: false, message: '缺少目录' };
    // 入参守卫：只解析可信目录。report:scan 扫过的根进会话白名单，
    // 库里 runs.reportDir 里已归档的目录也认 —— 否则重开软件点历史跑批必失败
    const bad = assertReadablePath(String(dir));
    if (bad) return bad;
    let jmxPath = '';
    if (jmxFile) {
      // jmx 走同一套可信路径守卫：解析时读它，等于把它的内容带进报告
      const badJmx = assertReadablePath(String(jmxFile));
      if (badJmx) return badJmx;
      jmxPath = String(jmxFile);
    }
    try {
      return { ok: true, report: jtlReport.parseReportDir(String(dir), jmxPath ? { jmxFile: jmxPath } : undefined) };
    } catch (err) {
      return { ok: false, message: (err && err.message) || '解析失败' };
    }
  });

  handle('report:pickDir', async () => {
    assertUnlocked();
    const settings = getSettings();
    const result = await dialog.showOpenDialog(getWindow(), {
      title: '选择压测报告根目录',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    settings.reportDir = result.filePaths[0];
    saveSettings();
    return { ok: true, dir: settings.reportDir };
  });
}

module.exports = { register };