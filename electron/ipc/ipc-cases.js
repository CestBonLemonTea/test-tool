'use strict';
/**
 * ipc-cases.js —— 用例索引 + OpenAPI 文件解析域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 用例索引用文件为准、只读；OpenAPI 文件解析也不写接口记录表
 * （要写库走 apis:sync，见 ipc-misc.js）。
 */
const caseIndex = require('../cases');
const { pickPaths } = require('./dialog-pick');
const openapifile = require('../openapifile');
const { acceptScanRoot } = require('../shared-helpers');

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, shell, getWindow, getSettings, saveSettings, assertUnlocked, assertPathIn, rememberPicked } = deps;

  // ---- 用例索引（只读，文件为准） ----
  handle('cases:scan', async (e, { root } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const dir = (root && String(root).trim()) || settings.casesDir;
    // 扫描根守卫 + 记进会话白名单（v0.50.0 的 P0 修复，见 ipc-knowledge.js kb:scan）
    const badSeed = acceptScanRoot(dir);
    if (badSeed) return badSeed;
    return caseIndex.scanCases(dir, {});
  });

  handle('cases:openFile', async (e, { file }) => {
    assertUnlocked();
    if (!file) return { ok: false, message: '缺少文件路径' };
    // 入参守卫：只打开白名单目录内的文件（v0.43.0）
    const bad = assertPathIn(String(file));
    if (bad) return bad;
    const err = await shell.openPath(String(file));
    return { ok: !err, message: err || '' };
  });

  handle('cases:reveal', async (e, { file }) => {
    assertUnlocked();
    if (!file) return { ok: false };
    const bad = assertPathIn(String(file));
    if (bad) return bad;
    shell.showItemInFolder(String(file));
    return { ok: true };
  });

  handle('cases:pickDir', async () => {
    assertUnlocked();
    const settings = getSettings();
    // v0.92.3：对话框调用收口到 dialog-pick（副作用仍在本通道）
    const picked = await pickPaths(deps, { title: '选择用例目录', kind: 'dir' });
    if (!picked.ok) return { ok: false };
    settings.casesDir = picked.paths[0];
    saveSettings();
    rememberPicked(settings.casesDir);
    return { ok: true, dir: settings.casesDir };
  });

  /* ==================== OpenAPI 文件直接解析 ==================== *
   * 只读文件生成代码骨架，**不写接口记录表**。
   * --------------------------------------------------------- */

  /** 选 OpenAPI 文件（json / yaml / yml） */
  handle('openapi:pickFile', async () => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: '选择 OpenAPI 文件',
      filters: [{ name: 'OpenAPI', extensions: ['json', 'yaml', 'yml'] }],
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    // 用户明确选过的文件 → 本会话可信根（openapi:parseFile 要读它）
    rememberPicked(picked.filePaths[0]);
    return { ok: true, file: picked.filePaths[0] };
  });

  /** 解析 OpenAPI 文件，返回接口列表（不写库） */
  handle('openapi:parseFile', async (e, { file } = {}) => {
    assertUnlocked();
    /**
     * 入参守卫（v0.50.0）：不校验就能让主进程读任意文件（内容会回给界面）。
     * 只认白名单目录内的文件 —— openapi:pickFile 选过的文件已在白名单里。
     */
    const bad = assertPathIn(String(file || ''));
    if (bad) return bad;
    return openapifile.parseFile(String(file || ''));
  });
}

module.exports = { register };