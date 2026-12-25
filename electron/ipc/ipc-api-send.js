'use strict';
/**
 * ipc-api-send.js —— 接口记录「发一次」域的 IPC（v1.16.0，批 A）。
 *
 * 只有一个通道：`api:send`（preload 的 sendApi 走 rpc:invoke → 这里）。
 * main.js 会按文件名自动加载 electron/ipc/*.js 里导出 register 的模块，不需要改 main.js。
 *
 * 约定：
 *   · 注册一律走 deps.handle（默认带解锁守卫：锁屏态调不到网络出口）；
 *   · 业务失败不抛异常，回 { ok:false, code, message }（与 electron/api-send.js 同形）；
 *   · 真正的发送逻辑全在 electron/api-send.js（纯 Node，可单测），这里只做参数闸门 + 转手。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
const { sendRequest } = require('../api-send');

function register(deps) {
  const { handle } = deps;

  handle('api:send', async (e, payload = {}) => {
    // 参数不合法（null / 数组 / 字符串…）：直接回失败对象，不进网络层
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, code: 'BAD_URL', message: '参数不合法：api:send 需要一个请求参数对象 { method, url, headers, body, timeoutMs }' };
    }
    // sendRequest 自己保证永不抛：失败也 resolve 成 { ok:false, code, message }
    return sendRequest(payload);
  });
}

module.exports = { register };
