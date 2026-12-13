'use strict';
/**
 * 加载 src/mockApi.ts 导出的默认设置（给测试用）。
 *
 * ============================================================
 * 为什么要有这个文件（v0.99.0）
 * ============================================================
 * 预览链路的默认设置原来在 mockApi.ts 里手抄一份字面量，于是有 4 个套件
 * 各写一条正则去 grep 那些字面量（`closeAction: 'tray'`、`weatherFx: 'none'`、
 * `jmeterHideConsole: true`、`tipDurationSeconds: 5` …）。
 *
 * 那份字面量现在**从 shared/settings-schema.js 的 DEFAULTS 派生**（只留一张
 * 「预览覆盖表」是手写的）。再 grep 字面量就变成测「源码里有没有这行文本」，
 * 而不是测「mock 的默认值对不对」—— 而且 schema 一改值，这些断言会和实现一起
 * 静默漂移（正则还在，值早就不一样了）。
 *
 * 所以统一改成**真跑一遍 mockApi**：esbuild 打一份 bundle，喂个假 window 拿导出值。
 * 四个套件共用这一份加载逻辑，别再各写一遍 esbuild 调用。
 *
 * ⚠ 只在测试里用（依赖 devDependency esbuild）。src/ 和 electron/ 都不许引它。
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MOCK_ENTRY = path.join(ROOT, 'src', 'mockApi.ts');

/**
 * 加载 mockApi 的导出（不执行 installMockIfNeeded，不碰任何全局）。
 *
 * mockApi 顶层没有副作用（只有常量表和函数声明），所以 new Function 里跑一遍
 * 只要喂 `window` 一个全局就够 —— document / navigator 都在函数体内用到，
 * 顶层不碰。
 *
 * @returns {{ok: true, defaults: object, overrides: object} | {ok: false, error: string}}
 */
function loadMockSettings() {
  try {
    const esbuild = require('esbuild');
    const out = esbuild.buildSync({
      entryPoints: [MOCK_ENTRY],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent'
    });
    const code = out.outputFiles[0].text;
    const mod = { exports: {} };
    const fakeWindow = {};
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', 'window', code)(mod, mod.exports, require, fakeWindow);
    if (!mod.exports.MOCK_SETTINGS_DEFAULTS || !mod.exports.MOCK_PREVIEW_OVERRIDES) {
      return { ok: false, error: 'mockApi 没有导出 MOCK_SETTINGS_DEFAULTS / MOCK_PREVIEW_OVERRIDES' };
    }
    return {
      ok: true,
      defaults: mod.exports.MOCK_SETTINGS_DEFAULTS,
      overrides: mod.exports.MOCK_PREVIEW_OVERRIDES
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

module.exports = { loadMockSettings, MOCK_ENTRY, ROOT };
