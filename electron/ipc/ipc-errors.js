'use strict';
/**
 * IPC 错误整形（v0.91.8）。
 *
 * 这个文件**不许 require 任何业务模块**：它是所有通道的公共内核，
 * 被 ipc-guard（唯一的注册入口）和 ipc-records（历史 ipcWrap）共同引用。
 * 之前它住在 ipc-records.js 里，而 main.js 是按文件名顺序自动加载域的 ——
 * 把「内核」放在某个业务域里，谁改个文件名就会让整片通道崩掉。
 */

/**
 * 把任意异常变成带 [CODE] 前缀的 Error（渲染层靠 code 分支，不靠字符串）。
 *
 * @param {any} err 原始异常（可能是 Error / 字符串 / 对象）
 * @param {string} [fallbackCode] 取不到 code 时的兜底
 * @returns {Error & { code: string }} 带 code 的新异常
 */
function toIpcError(err, fallbackCode) {
  const code = String((err && err.code) || fallbackCode || 'IPC_FAILED');
  const raw = String((err && err.message) || err || '未知错误');
  const prefix = '[' + code + ']';
  /** @type {Error & { code: string }} */
  const err2 = /** @type {any} */ (new Error(raw.indexOf(prefix) === 0 ? raw : prefix + ' ' + raw));
  err2.code = code;
  if (err && err.stack) err2.stack = err.stack;
  return err2;
}

/**
 * handler 包装：意外失败统一成带 code 的异常。
 *
 * @template {(...args: any[]) => any} F
 * @param {F} fn 原 handler
 * @returns {(...args: any[]) => Promise<any>} 包装后的 handler
 *
 *
 * LOCKED 原样抛出（不加工）：ipc-guard 的解锁守卫靠 code='LOCKED' 被上层识别，
 * 这一层不该动它的语义，也不该把它变成结果对象。
 */
function ipcWrap(fn) {
  return async function wrapped(event, ...args) {
    try {
      return await fn(event, ...args);
    } catch (err) {
      if (err && err.code === 'LOCKED') throw err;
      throw toIpcError(err, 'IPC_FAILED');
    }
  };
}

module.exports = { toIpcError, ipcWrap };
