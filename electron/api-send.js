'use strict';
/**
 * api-send.js —— 接口记录「发一次」的底层实现（v1.16.0，批 A）。
 *
 * 这是整个应用**唯一**由用户手动触发、替渲染层发一次 HTTP 请求的地方。
 * 纯 Node（不 require('electron')），方便单测直接起本地 http server 打过来。
 *
 * ============================================================
 * 硬约束（改之前先读）
 * ============================================================
 *   1. 一次只发一条：入参就是一条请求 { method, url, headers, body, timeoutMs }，
 *      这里没有队列、没有重试、没有重定向跟随（3xx 原样回给界面，由人决定下一步）。
 *   2. 手动才发：模块加载时不发任何请求；只有 sendRequest() 被调用才动网络。
 *   3. 不落盘、不打日志：不写文件、不 console.log、不碰 debug.log。
 *   4. 永不抛未捕获异常：任何失败都 resolve 成 { ok:false, code, message }。
 *   5. 超时真的能中止：定时器到点直接 req.destroy()，把 socket 掐掉，不是「假装超时」。
 *
 * ============================================================
 * 返回形状（固定）
 * ============================================================
 * 成功：
 *   { ok:true, url, method, status, statusText, durationMs, sizeBytes,
 *     headers, bodyText, truncated, contentType }
 *   · sizeBytes   响应体的**实际总字节数**（截断时仍是完整收到的字节数）
 *   · truncated   文本响应超过上限被截断时为 true；二进制响应不截断 bodyText（只给提示），恒为 false
 *   · bodyText    文本响应 → 解出来的文本（最多 MAX_BODY_BYTES）；二进制 → 一行可读提示
 *   · headers     响应头（Node 原样，小写键）
 * 失败：
 *   { ok:false, code:'TIMEOUT'|'NETWORK'|'BAD_URL'|'BAD_METHOD', message }
 *
 * ============================================================
 * 几个口径
 * ============================================================
 *   · method 白名单 GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS（大小写不敏感，统一存大写）；
 *     留空按 GET。
 *   · url 只认 http/https；其它协议 / 解析不了 → BAD_URL。
 *   · 超时默认 10000ms，上限 30000ms（传大了按 30000 算，非法/≤0 按默认）。
 *   · 请求头最多 50 个；Host / Content-Length / Transfer-Encoding 由这里接管，调用方传了也忽略。
 *   · body 只在非 GET/HEAD 时发送；没有 Content-Type 且 body 以 { 或 [ 开头 → 自动 application/json。
 *     （渲染层也会做同样的判断，这里是兜底：直接调本模块的调用方同样受益。）
 *   · 文本判定看响应 Content-Type：text/*、*json*、*xml*、*javascript*、表单、yaml、graphql 算文本；
 *     没有 Content-Type 也按文本尝试解码。其它（image/png、application/octet-stream…）算二进制，
 *     bodyText 只给 `[二进制响应 N 字节，content-type=…]`，不把乱码塞给界面。
 *   · 字符集按 UTF-8 解码（charset 声明不参与转码）；截断只发生在字节边界，
 *     多字节字符被切半时去掉尾部残缺的替换符，避免界面把截断误读成响应里有乱码。
 */

const http = require('http');
const https = require('https');

/** 允许的请求方法（顺序即提示文案里的顺序） */
const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 30000;
/** 文本响应最多留 1 MB，超了截断并标 truncated */
const MAX_BODY_BYTES = 1024 * 1024;
/** 请求头上限（和渲染层 parseHeaderLines 的口径一致） */
const MAX_HEADERS = 50;

/** 这些头由底层自己接管，不让调用方覆盖（大小写不敏感） */
const MANAGED_HEADERS = ['host', 'content-length', 'transfer-encoding'];

/** RFC 7230 token：合法请求头名字 */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** 请求地址过长时截断到提示文案里能读的长度 */
function clip(s, max) {
  const t = String(s == null ? '' : s);
  const n = max || 160;
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 失败统一形状（只含 ok/code/message 三个键） */
function fail(code, message) {
  return { ok: false, code, message: String(message == null ? '' : message) };
}

/**
 * 归一化请求方法。
 * 空 → GET；不在白名单 → { ok:false, code:'BAD_METHOD', message }。
 */
function normalizeMethod(raw) {
  const m = String(raw == null ? '' : raw).trim().toUpperCase();
  if (!m) return { ok: true, method: 'GET' };
  if (ALLOWED_METHODS.indexOf(m) < 0) {
    return fail('BAD_METHOD', '不支持的请求方法：' + clip(m, 40) + '（只支持 ' + ALLOWED_METHODS.join(' / ') + '）');
  }
  return { ok: true, method: m };
}

/** 超时：缺省/非法/≤0 → 默认 10000；超过上限按 30000 算 */
function normalizeTimeout(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.floor(n), MAX_TIMEOUT_MS));
}

/**
 * 解析并校验请求地址：只放行 http/https，且必须能解析出主机名。
 * 返回 { ok:true, url: URL } 或失败对象。
 */
function parseTargetUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return fail('BAD_URL', '缺少请求地址（url 为空）');
  if (s.length > 8192) return fail('BAD_URL', '请求地址太长（超过 8192 个字符）');
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return fail('BAD_URL', '请求地址不是合法的 URL：' + clip(s));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return fail('BAD_URL', '只支持 http/https 地址（收到的是 ' + u.protocol + '）');
  }
  if (!u.hostname) return fail('BAD_URL', '请求地址里没有主机名：' + clip(s));
  return { ok: true, url: u };
}

/**
 * 请求头归一化：接受对象 / 多行文本 / 字符串数组三种形态，统一成一个普通对象。
 * 非法名字、被接管的头、空值一律跳过；同名（大小写不敏感）后者覆盖前者；最多 MAX_HEADERS 个。
 */
function normalizeHeaders(raw) {
  const out = {};
  const seen = {}; // lowerName → 当前 out 里用的原始 key
  let count = 0;

  const put = (nameRaw, valueRaw) => {
    if (count >= MAX_HEADERS) return;
    const name = String(nameRaw == null ? '' : nameRaw).trim();
    if (!name || !HEADER_NAME_RE.test(name)) return;
    const lower = name.toLowerCase();
    if (MANAGED_HEADERS.indexOf(lower) >= 0) return;
    if (valueRaw === undefined || valueRaw === null) return;
    // 头值里不许有换行（防请求头注入）；数组按 HTTP 语义用逗号拼起来
    const value = Array.isArray(valueRaw) ? valueRaw.map((v) => String(v)).join(', ') : String(valueRaw);
    if (/[\r\n]/.test(value)) return;
    if (seen[lower] && seen[lower] !== name) delete out[seen[lower]];
    out[name] = value.trim();
    seen[lower] = name;
    count += 1;
  };

  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const idx = t.indexOf(':');
      if (idx <= 0) continue;
      put(t.slice(0, idx), t.slice(idx + 1));
    }
  } else if (Array.isArray(raw)) {
    for (const line of raw) {
      if (typeof line !== 'string') continue;
      const t = line.trim();
      const idx = t.indexOf(':');
      if (idx <= 0) continue;
      put(t.slice(0, idx), t.slice(idx + 1));
    }
  } else if (raw && typeof raw === 'object') {
    for (const k of Object.keys(raw)) put(k, raw[k]);
  }
  return out;
}

/**
 * 响应 Content-Type 是不是「文本类」。
 * 空（服务端没声明）按文本尝试解码；其余按 mime 里有没有 text / json / xml / javascript 等关键词判。
 */
function isTextualContentType(contentType) {
  const mime = String(contentType == null ? '' : contentType)
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!mime) return true;
  if (mime.indexOf('text/') === 0) return true;
  if (mime.indexOf('json') >= 0 || mime.indexOf('xml') >= 0) return true;
  if (mime.indexOf('javascript') >= 0 || mime.indexOf('ecmascript') >= 0) return true;
  if (mime === 'application/x-www-form-urlencoded' || mime === 'application/graphql') return true;
  if (mime === 'application/yaml' || mime === 'application/x-yaml') return true;
  return false;
}

/**
 * 发一次 HTTP 请求。永远 resolve，不 reject、不抛同步异常。
 * @param {{method?: string, url?: string, headers?: any, body?: any, timeoutMs?: number}} payload
 * @returns {Promise<object>}
 */
function sendRequest(payload) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    /** 统一落定口：先到先得，后面的 error/close/timeout 全部忽略 */
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(obj);
    };

    try {
      const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};

      const m = normalizeMethod(input.method);
      if (!m.ok) return finish(m);
      const method = m.method;

      const t = parseTargetUrl(input.url);
      if (!t.ok) return finish(t);
      const target = t.url;

      const timeoutMs = normalizeTimeout(input.timeoutMs);
      const headers = normalizeHeaders(input.headers);

      // body：只在非 GET/HEAD 时带；对象给个顺手的兜底（序列化成 JSON），字符串原样
      let bodyBuf = null;
      if (method !== 'GET' && method !== 'HEAD' && input.body !== undefined && input.body !== null && input.body !== '') {
        let bodyText;
        if (typeof input.body === 'string') bodyText = input.body;
        else if (Buffer.isBuffer(input.body)) bodyBuf = input.body;
        else if (typeof input.body === 'object') bodyText = JSON.stringify(input.body);
        else bodyText = String(input.body);
        if (!bodyBuf && bodyText) bodyBuf = Buffer.from(bodyText, 'utf8');
      }
      if (bodyBuf && bodyBuf.length) {
        const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
        // 没写 Content-Type 又长得像 JSON：替用户补上（不覆盖手写的）
        if (!hasContentType && /^\s*[\[{]/.test(bodyBuf.toString('utf8', 0, Math.min(bodyBuf.length, 64)))) {
          headers['Content-Type'] = 'application/json';
        }
        headers['Content-Length'] = String(bodyBuf.length);
      }

      const started = Date.now();
      const lib = target.protocol === 'https:' ? https : http;
      let req = null;

      timer = setTimeout(() => {
        // 超时：先落定成 TIMEOUT，再掐连接 —— 顺序反了的话 destroy 触发的 error 会抢先把 code 变成 NETWORK
        finish(
          fail('TIMEOUT', '请求超时：' + timeoutMs + ' ms 内没有收到完整响应，连接已中止')
        );
        try {
          if (req) req.destroy();
        } catch (e) {
          /* 已经断了就算了 */
        }
      }, timeoutMs);

      req = lib.request(
        target,
        {
          method,
          headers,
          // 不复用连接：每次手动发送都是一次独立请求，不让上一次的 keep-alive 状态影响这一次
          agent: false
        },
        (res) => {
          const status = Number(res.statusCode) || 0;
          const statusText = String(res.statusMessage || '');
          const resHeaders = {};
          for (const k of Object.keys(res.headers || {})) resHeaders[k] = res.headers[k];
          const contentType = String(resHeaders['content-type'] || '');
          const textual = isTextualContentType(contentType);

          const chunks = [];
          let kept = 0;
          let total = 0;

          res.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            // 文本：最多留 MAX_BODY_BYTES 字节（多出来的只计数不留存）；二进制：一个字节都不留
            if (textual && kept < MAX_BODY_BYTES) {
              const room = MAX_BODY_BYTES - kept;
              const part = buf.length <= room ? buf : buf.subarray(0, room);
              chunks.push(part);
              kept += part.length;
            }
          });

          res.on('end', () => {
            const durationMs = Date.now() - started;
            let bodyText;
            let truncated = false;
            if (textual) {
              truncated = total > MAX_BODY_BYTES;
              bodyText = Buffer.concat(chunks, kept).toString('utf8');
              // 截断可能切在多字节字符中间：去掉尾部被切半留下的「」，不把截断伪装成响应乱码
              if (truncated) bodyText = bodyText.replace(/\uFFFD+$/, '');
            } else {
              bodyText = '[二进制响应 ' + total + ' 字节，content-type=' + (contentType || '未知') + ']';
            }
            finish({
              ok: true,
              url: target.href,
              method,
              status,
              statusText,
              durationMs,
              sizeBytes: total,
              headers: resHeaders,
              bodyText,
              truncated,
              contentType
            });
          });

          res.on('error', (err) => {
            finish(fail('NETWORK', '读取响应失败：' + (err && err.message ? err.message : String(err))));
          });

          // 连接在收完之前被对端掐断：明确报网络错误，而不是回一份看着像成功的半截响应
          res.on('close', () => {
            if (!res.complete) finish(fail('NETWORK', '连接提前关闭，响应没有收完整'));
          });
        }
      );

      req.on('error', (err) => {
        const msg = err && err.message ? err.message : String(err);
        finish(fail('NETWORK', '网络错误：' + msg));
      });

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    } catch (e) {
      // 兜底：任何同步异常（非法头值、URL 处理异常…）都变成失败对象，绝不往外抛
      finish(fail('NETWORK', '发送失败：' + (e && e.message ? e.message : String(e))));
    }
  });
}

module.exports = {
  sendRequest,
  normalizeMethod,
  normalizeTimeout,
  normalizeHeaders,
  parseTargetUrl,
  isTextualContentType,
  ALLOWED_METHODS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_HEADERS
};
