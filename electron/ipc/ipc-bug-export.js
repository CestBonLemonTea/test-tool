'use strict';

/**
 * ipc-bug-export.js —— 缺陷清单导出落盘（v1.16.0，批 C）。
 *
 * 只干一件事：把渲染层拼好的清单文本存成用户挑的文件。
 *   · 文本由 shared/bugExport.js 生成（渲染层预览、复制、保存用的是同一份文本）；
 *   · 这里不重新拼内容、不读库、不发请求 —— 纯本地写文件；
 *   · CSV 的 UTF-8 BOM 由这里按入参 bom:true 加（\uFEFF 前缀，Excel 打开中文不乱码）；
 *     预览 / 复制走的是不带 BOM 的纯文本。
 *
 * 入参：{ filename: string, content: string, bom?: boolean }
 * 返回：{ ok:true, file }                                  写成功
 *       { ok:false, canceled:true }                        用户在保存框点了取消
 *       { ok:false, message }                              写盘失败（给出原因，不抛）
 *
 * 通道名 bugs:exportFile 走 deps.handle（默认要求已解锁，白名单里没有它）。
 * electron/main.js 按文件名自动加载 electron/ipc/*.js，本文件导出 register(deps) 即被注册。
 */

/**
 * 文件名清洗：只取最后一段（不接受路径 —— 存哪儿由保存框定），去掉 Windows 非法字符。
 * 空名兜底成「缺陷清单.md」。
 * @param {any} raw
 * @returns {string}
 */
function safeBaseName(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  const parts = text.split(/[\\/]/);
  const base = parts[parts.length - 1] || '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  return cleaned || '缺陷清单.md';
}

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, fs, path, app, getWindow } = deps;

  handle('bugs:exportFile', async (e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    const content = p.content === undefined || p.content === null ? '' : String(p.content);
    const name = safeBaseName(p.filename);

    const isCsv = /\.csv$/i.test(name);
    const isMd = /\.md$/i.test(name);
    /** @type {{name: string, extensions: string[]}[]} */
    const filters = isCsv
      ? [{ name: 'CSV', extensions: ['csv'] }]
      : isMd
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : [{ name: 'Markdown', extensions: ['md'] }, { name: 'CSV', extensions: ['csv'] }];

    /** 默认落在桌面（和「导出 / 下载模板」一致）；app 拿不到桌面就只给文件名 */
    let defaultPath = name;
    try {
      const desktop = app && typeof app.getPath === 'function' ? String(app.getPath('desktop') || '') : '';
      if (desktop) defaultPath = path.join(desktop, name);
    } catch (err) {
      /* 取不到桌面目录不致命：保存框照样能选位置 */
    }

    const result = await dialog.showSaveDialog(getWindow ? getWindow() : undefined, {
      title: '保存缺陷清单',
      defaultPath,
      filters
    });
    if (!result || result.canceled || !result.filePath) return { ok: false, canceled: true };
    const filePath = String(result.filePath);

    // BOM 只在调用方明确要求时加；内容自己已经带了就不叠第二份
    let text = content;
    if (p.bom === true && text.charAt(0) !== '\uFEFF') text = '\uFEFF' + text;

    try {
      fs.writeFileSync(filePath, text, 'utf8');
    } catch (err) {
      return { ok: false, message: '写文件失败：' + String((err && err.message) || err) };
    }
    return { ok: true, file: filePath };
  });
}

module.exports = { register, safeBaseName };
