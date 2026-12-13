'use strict';
/**
 * app:// 协议（v0.97.0）
 *
 * 为什么要它：现在用 `win.loadFile()`，页面跑在 `file://` 下。file:// 有两个硬限制：
 *   1. `import()` / `<script type="module">` 会被 CORS 挡（"Cross origin requests are only
 *      supported for protocol schemes"）—— 将来做 ESM 拆包必须先过这一关；
 *   2. file:// 的 origin 是 opaque/null，CSP 的 `'self'` 语义很别扭。
 *
 * app:// 是标准协议（standard + secure + corsEnabled），页面有正常 origin
 * （`app://bundle`），`'self'` 就真的是自己，模块加载也合规。
 *
 * 这一版**只换加载方式，不动产物形态**（仍是单个 IIFE app.js）——
 * 功能零变化，风险隔离在"加载链路"这一层。
 *
 * 路径守卫：`app://bundle/../../etc/passwd` 这类必须挡住。解析后必须落在 distDir 内，
 * 越界返回 403。这一层是本文件最该被测的部分，所以拆成纯函数 resolveAssetPath()。
 */
const path = require('path');
const fs = require('fs');

/** 唯一允许的 host：写死在 URL 里，避免 app://anything/ 都被当成合法 */
const APP_HOST = 'bundle';

/** 扩展名 → MIME。只在走 fs 兜底路径时用；优先让 net.fetch 自己判。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8'
};

/**
 * 把 app:// URL 解析成磁盘路径。**纯函数，不碰 Electron**，方便单测。
 *
 * @param {string} distDir dist 目录的绝对路径
 * @param {string} rawUrl  形如 app://bundle/index.html
 * @returns {{ ok: boolean, file?: string, mime?: string, status?: number, reason?: string }}
 *   全可选字段而不是判别联合：JSDoc 会把字面量 true 放宽成 boolean，
 *   判别联合在 JSDoc 下收窄不了，反而到处报「属性不存在」。
 */
function resolveAssetPath(distDir, rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch (e) {
    return { ok: false, status: 400, reason: 'URL 解析失败' };
  }

  if (u.protocol !== 'app:') return { ok: false, status: 400, reason: '协议不对：' + u.protocol };
  if (u.host !== APP_HOST) return { ok: false, status: 404, reason: '未知 host：' + u.host };

  /* decodeURIComponent 会把 %2e%2e%2f 还原成 ../，所以必须先解码再判穿越 */
  let pathname;
  try {
    pathname = decodeURIComponent(u.pathname || '/');
  } catch (e) {
    return { ok: false, status: 400, reason: '路径编码不合法' };
  }

  // 空路径 / 目录 → index.html（app://bundle/ 这种）
  if (!pathname || pathname === '/') pathname = '/index.html';

  /* Windows 上反斜杠也是分隔符，先归一成正斜杠再处理 */
  const normalized = pathname.replace(/\\/g, '/');

  /* 显式挡掉 NUL 字节（有些老 FS 会把它当截断符） */
  if (normalized.indexOf('\0') >= 0) return { ok: false, status: 400, reason: '路径含 NUL' };

  const distAbs = path.resolve(distDir);
  // 去掉开头的 /，否则 path.join 会把它当绝对路径、直接跳出 distDir
  const rel = normalized.replace(/^\/+/, '');
  const target = path.resolve(distAbs, rel);

  /**
   * 穿越判定用「解析后的绝对路径是否还在 distDir 内」，
   * 而不是看字符串里有没有 `..` —— 后者能被各种编码绕过。
   * 加 path.sep 是为了避免 /dist-evil 被当成 /dist 的子路径。
   */
  const distWithSep = distAbs.endsWith(path.sep) ? distAbs : distAbs + path.sep;
  if (target !== distAbs && !target.startsWith(distWithSep)) {
    return { ok: false, status: 403, reason: '越界：' + rel };
  }

  const ext = path.extname(target).toLowerCase();
  return { ok: true, file: target, mime: MIME[ext] || 'application/octet-stream' };
}

/**
 * 造一个 protocol.handle 用的处理器。
 *
 * 优先 `net.fetch(file://…)`（Electron 官方推荐，MIME 由它判）；
 * 不可用时退回 fs 读 + 自带 MIME 表 —— 兜底路径也必须能跑，否则一个环境差异就是白屏。
 *
 * @param {{ distDir: string, net: any, logger?: (msg: string) => void }} deps
 * @returns {(req: any) => Promise<Response>}
 */
function createHandler(deps) {
  const { distDir, net } = deps || {};
  /** @type {(msg: string) => void} */
  /** @type {(msg: string) => void} */
  /** @type {(msg: string) => void} */
  const log = /** @type {(msg: string) => void} */ (deps && deps.logger) || (() => {});
  if (!distDir) throw new Error('createHandler 需要 distDir');

  return async function handle(req) {
    /* v0.100.0：返回体是全可选字段的对象，所以 if (!ok) 之后读 status/reason 都合法 */
    const resolved = resolveAssetPath(distDir, req && req.url);
    if (!resolved.ok) {
      log('[app://] 拒绝 ' + String(req && req.url) + ' -> ' + resolved.status + ' ' + resolved.reason);
      return new Response('Not allowed: ' + resolved.reason, {
        status: resolved.status,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }

    /* 主路径：交给 net.fetch，MIME / range / 缓存头它都处理 */
    if (net && typeof net.fetch === 'function') {
      try {
        const url = 'file://' + resolved.file.split(path.sep).join('/');
        const res = await net.fetch(url);
        if (res && res.ok) return res;
        log('[app://] net.fetch 返回 ' + (res && res.status) + '，改用 fs 兜底：' + resolved.file);
      } catch (e) {
        log('[app://] net.fetch 失败，改用 fs 兜底：' + ((e && e.message) || e));
      }
    }

    /* 兜底：自己读。打包进 asar 时 fs 也能读（Electron 的 asar 补丁） */
    try {
      const buf = fs.readFileSync(resolved.file);
      return new Response(buf, {
        status: 200,
        headers: { 'content-type': resolved.mime, 'cache-control': 'no-cache' }
      });
    } catch (e) {
      log('[app://] 读文件失败 ' + resolved.file + ' -> ' + ((e && e.message) || e));
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  };
}

/**
 * 注册协议特权。**必须在 app ready 之前调用**，晚了 Electron 会忽略。
 *
 * 注意 API 位置（实测 Electron 45.1.0）：
 *   app.registerSchemesAsPrivileged      → 已移除（undefined）
 *   protocol.registerSchemesAsPrivileged → 正确入口
 * 传错对象会抛错 → 协议没注册成标准协议 → app:// 变未知协议 → **白屏**。
 *
 * @param {any} protocolApi electron 的 protocol 对象（测试里可传桩）
 */
function registerPrivileged(protocolApi) {
  if (!protocolApi || typeof protocolApi.registerSchemesAsPrivileged !== 'function') {
    throw new Error('registerPrivileged 需要 protocol.registerSchemesAsPrivileged（Electron 45 起不在 app 上）');
  }
  protocolApi.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ]);
}

/**
 * 把协议挂到 Electron 上。
 * @param {{ protocol: any, net: any, distDir: string, logger?: Function }} deps
 */
/**
 * 把协议挂到 Electron 上。
 *
 * @param {any} app electron 的 app 对象（当前未使用，保留是为了签名稳定）
 * @param {{ protocol: any, net: any, distDir: string, logger?: (msg: string) => void }} deps
 */
function install(app, deps) {
  const { protocol: protoApi, net: netApi, distDir, logger } = deps || {};
  if (!protoApi || typeof protoApi.handle !== 'function') throw new Error('install 需要 protocol.handle');
  if (!distDir) throw new Error('install 需要 distDir');
  protoApi.handle('app', createHandler({ distDir, net: netApi, logger }));
}

/** 页面入口 URL */
function entryUrl() {
  return 'app://' + APP_HOST + '/index.html';
}

module.exports = { resolveAssetPath, createHandler, registerPrivileged, install, entryUrl, APP_HOST, MIME };
