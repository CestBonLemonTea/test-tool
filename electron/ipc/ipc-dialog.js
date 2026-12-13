'use strict';
/**
 * 通用文件/目录选择（v0.92.3 通道收敛第一阶段）。
 *
 * 新功能一律走 `dialog:pick`，别再新增 `xxx:pickDir` —— 那些老通道保留兼容，
 * 但每多一个就多一份重复的对话框配置。
 *
 * 这个通道**没有副作用**：它只返回路径。选完要不要存进设置、要不要记白名单，
 * 由调用方自己决定（这样它才能被任意页面复用）。
 */
const { pickPaths } = require('./dialog-pick');

module.exports = function register(deps) {
  const { handle } = deps;

  handle('dialog:pick', async (e, payload = {}) => {
    const r = await pickPaths(deps, payload);
    return r;
  });
};
