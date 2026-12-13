'use strict';
/**
 * 对话框入口（v0.92.3 收敛第一阶段）。
 *
 * 为什么集中：14 个 *:pick* 通道各自抄了一遍 showOpenDialog 的 title/properties/filters。
 * 这里只负责「弹框 + 规范化结果」，**不碰任何副作用**（存设置、拷文件、记白名单留在原通道）。
 */

/** 允许的过滤项：扩展名必须是小写字母数字，最多 12 个 —— 防止把 { name, extensions: ["*"] } 之类传进来 */
const MAX_FILTERS = 4;
const MAX_EXTS = 12;
const EXT_RE = /^[a-z0-9]{1,8}$/;

function sanitizeFilters(filters) {
  if (!Array.isArray(filters)) return undefined;
  const out = [];
  for (const f of filters.slice(0, MAX_FILTERS)) {
    if (!f || typeof f !== 'object') continue;
    const exts = Array.isArray(f.extensions)
      ? f.extensions.map((x) => String(x).toLowerCase().replace(/^\./, "")).filter((x) => EXT_RE.test(x)).slice(0, MAX_EXTS)
      : [];
    if (!exts.length) continue;
    out.push({ name: String(f.name || '文件').slice(0, 40), extensions: exts });
  }
  return out.length ? out : undefined;
}

/**
 * 弹一次系统对话框。
 *
 * @param {{ dialog: any, getWindow: () => any }} deps
 * @param {{ title?: string, kind?: 'dir' | 'file', filters?: any[] }} opts
 * @returns {Promise<{ ok: boolean, canceled?: boolean, paths: string[] }>}
 *   ok=true 表示选到了东西；canceled=true 表示用户取消（不是错误）。
 */
async function pickPaths(deps, opts) {
  const { dialog, getWindow } = deps || {};
  const input = opts || {};
  const kind = input.kind === 'dir' ? 'dir' : 'file';
  const options = {
    title: String(input.title || (kind === 'dir' ? '选择目录' : '选择文件')).slice(0, 60),
    properties: kind === 'dir' ? ['openDirectory'] : ['openFile']
  };
  const filters = sanitizeFilters(input.filters);
  if (kind === 'file' && filters) options.filters = filters;

  const result = await dialog.showOpenDialog(getWindow(), options);
  const paths = (result && result.filePaths) || [];
  if (!result || result.canceled || !paths.length) return { ok: false, canceled: true, paths: [] };
  return { ok: true, paths };
}

module.exports = { pickPaths, sanitizeFilters };
