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
const { CASE_RESULT_KEY, cleanCaseState } = require('../../shared/caseStatus');

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, shell, getWindow, getSettings, saveSettings, assertUnlocked, assertPathIn, rememberPicked, store } = deps;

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

  // ---- 用例通过状态（只存本地 meta，不写回用例 md） ----
  const readResults = () => {
    const raw = store.getMeta(CASE_RESULT_KEY, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.fingerprint !== 'string') continue;
      out[k] = { fingerprint: v.fingerprint, passed: v.passed === true, manual: v.passed === true && v.manual === true, checked: Array.isArray(v.checked) ? v.checked.filter((x) => Number.isInteger(x) && x >= 0 && x <= 100000) : [] };
    }
    return out;
  };

  handle('cases:statusAll', async () => {
    assertUnlocked();
    return { ok: true, items: readResults() };
  });

  handle('cases:statusSet', async (e, { key, fingerprint, state } = {}) => {
    assertUnlocked();
    const k = typeof key === 'string' ? key : '';
    const fp = typeof fingerprint === 'string' ? fingerprint : '';
    if (!k || k.length > 2000 || !/^[0-9a-f]{16}$/.test(fp)) {
      return { ok: false, code: 'BAD_ARGUMENT', message: '用例身份或指纹不合法，本次状态没有保存' };
    }
    const clean = cleanCaseState(state);
    if (!clean) return { ok: false, code: 'BAD_ARGUMENT', message: '状态格式不合法，本次没有保存' };
    const all = readResults();
    if (!clean.passed && !clean.checked.length) delete all[k];
    else all[k] = { fingerprint: fp, passed: clean.passed, manual: clean.manual, checked: clean.checked };
    store.setMeta(CASE_RESULT_KEY, all);
    return { ok: true, key: k, state: all[k] ? { passed: all[k].passed, manual: all[k].manual, checked: all[k].checked } : { passed: false, manual: false, checked: [] } };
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
