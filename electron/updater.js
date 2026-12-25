'use strict';
/**
 * 应用内更新：检查 → 下载 → 启动安装器
 *
 * ============================================================
 * 检查更新的三种方式（v0.26.7 重写）
 * ============================================================
 * 问题：GitHub API 匿名限流 60 次/小时，用户点几次就 403。
 *
 * 方案演进：
 *   1. GitHub API `/releases/latest` → 消耗配额，会 403
 *   2. **重定向法**（首选）：请求 `releases/latest` 不跟随重定向，
 *      从 302 的 Location 头拿 tag（`.../releases/tag/v0.26.6`）
 *      → **零配额消耗**，永远不会 403
 *   3. API 兜底：重定向法失败时再试 API
 *
 * 下载链接是固定格式，不用 API 也能拼：
 *   https://github.com/{repo}/releases/download/{tag}/{assetName}
 *
 * 其他设计：
 *   - 多连接分段下载（4 并发，绕过 CDN 单连接限速）
 *   - 可取消 / 断点续传 / 速度显示
 *
 * ============================================================
 * 安全（v0.43.0 修补，原实现是 Critical）
 * ============================================================
 * 老实现把渲染进程给的 asset 直接当命令用：
 *   path.join(dir, asset.name) → 传 `..\..\..\Windows\System32\x.exe` 就写到任意路径；
 *   shell.openPath(exePath)    → 传什么就执行什么；
 *   没有 host 白名单、没有 sha512 校验、update:* 也没有解锁校验。
 *
 * 现在四处收紧：
 *   1. 文件名只认 `test-tool-Setup-*.exe` 的 basename（path.basename + 白名单）；
 *   2. url 必须以本仓库的 Release 下载前缀开头，别的一律拒绝；
 *   3. 下载完用官方 latest.yml 里的 sha512 校验，install 前再校验一次；
 *   4. install 只接受下载目录内的路径（见 ipc-misc 的 update:install 还带解锁守卫）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const yaml = require('js-yaml');
const { shell, app, net, session } = require('electron');

const REPO = 'CestBonLemonTea/test-tool';
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const REDIRECT_LATEST = `https://github.com/${REPO}/releases/latest`;
const DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download`;
/** 允许下载的唯一前缀（含末尾斜杠，避免 `.../download-evil/` 这种同前缀绕过） */
const DOWNLOAD_PREFIX = DOWNLOAD_BASE + '/';

/**
 * 安装包文件名白名单。
 * electron-builder 的 nsis 产物固定叫 `test-tool-Setup-<version>-x64.exe`。
 */
const ASSET_NAME_RE = /^test-tool-Setup-[\w.\-]+\.exe$/i;

/** 最近一次「下载 + 校验通过」的安装包（install 只认它） */
let pendingInstall = null;
/** 下载从创建落盘文件到 Promise 结算为止；这期间清理缓存必须让路 */
let downloadInFlight = false;

/* ============================================================
 * v0.73.2：让更新请求跟随系统代理
 * ============================================================
 * 用户实测：浏览器能打开 GitHub Releases，平台内更新却报「没有拿到 sha512」。
 *
 * 实测定位（2026-11-29）：
 *   直连 https://github.com/.../releases/download/v0.73.0/latest.yml  → ETIMEDOUT
 *   走系统代理 127.0.0.1:7897（HKCU Internet Settings 里 ProxyEnable=1）→ HTTP 302 ✓
 *
 * 也就是说**系统有代理、浏览器走代理能通、Electron 的 net 没走**。
 * 而 latest.yml 的地址会 302 到 release-assets.githubusercontent.com，
 * 那个域名直连基本不可达 —— 于是「能检查到新版本（github.com 可能部分可达），
 * 但取不到校验文件」。
 *
 * 做法：先问 Electron（resolveProxy），它说 DIRECT 但 Windows 注册表里配了代理时，
 * 显式把 proxyRules 设上去。只影响网络代理，不碰任何数据。
 */
let proxySettled = null;

/** 读 Windows 的系统代理（HKCU Internet Settings）；读不到返回空串 */
function readWindowsProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true }
    );
    const enable = (/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out) || [])[1];
    const server = (/ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out) || [])[1];
    if (!enable || parseInt(enable, 16) !== 1 || !server) return '';
    // ProxyServer 可能形如 "http=127.0.0.1:7897;https=127.0.0.1:7897"，
    // 取 https 那条（没有就用整串）
    const m = /https=([^;\s]+)/i.exec(server);
    const rule = (m ? m[1] : server).trim();
    // Chromium 的 proxyRules 语法：`host:port` 会同时用于 http/https
    return /^[\w.\-]+:\d+$/.test(rule) ? rule : '';
  } catch (e) {
    return '';
  }
}

/**
 * 确保更新请求走系统代理（幂等，只做一次）。
 * @returns {Promise<{mode: string, detail: string}>}
 *   mode: electron（Electron 自己识别到了） / registry（从注册表补的） / none
 */
async function ensureProxy() {
  if (proxySettled) return proxySettled;
  try {
    const ses = session.defaultSession;
    let resolved = '';
    try {
      resolved = String(await ses.resolveProxy('https://github.com'));
    } catch (e) {
      resolved = '';
    }
    if (resolved && !/^DIRECT/i.test(resolved)) {
      proxySettled = { mode: 'electron', detail: resolved };
      return proxySettled;
    }
    // Electron 认为直连，但 Windows 上另有系统代理设置
    const rule = readWindowsProxy();
    if (rule) {
      await ses.setProxy({ proxyRules: rule });
      proxySettled = { mode: 'registry', detail: rule };
      return proxySettled;
    }
    proxySettled = { mode: 'none', detail: resolved || 'DIRECT' };
    return proxySettled;
  } catch (e) {
    proxySettled = { mode: 'none', detail: String((e && e.message) || e) };
    return proxySettled;
  }
}


/** 并发连接数 */
const CONCURRENCY = 4;
/** 小于这个大小不分段 */
const MIN_SEGMENT_SIZE = 2 * 1024 * 1024;

let activeReqs = [];
let cancelled = false;

/* ============================================================
 * 安全校验小工具（导出给 scripts/test-security.cjs 单测）
 * ============================================================ */

/**
 * 下载地址白名单。
 *
 * 用**完整前缀**（含末尾 `/`）比较，防止
 * `https://github.com/CestBonLemonTea/test-tool/releases/download-evil/x.exe`
 * 这类同前缀绕过。
 *
 * @param {string} url
 * @returns {boolean}
 */
function isAllowedUpdateUrl(url) {
  const u = String(url === undefined || url === null ? '' : url).trim();
  if (!u) return false;
  if (!u.startsWith(DOWNLOAD_PREFIX)) return false;
  // 前缀之后还必须有内容，且不许空白/引号（GitHub 的 URL 里不会出现）
  const rest = u.slice(DOWNLOAD_PREFIX.length);
  if (!rest || /[\s<>"]/.test(rest)) return false;
  return true;
}

/**
 * 安装包文件名白名单：只留 basename，且必须匹配 test-tool-Setup-*.exe。
 *
 * 这一条挡的是路径穿越（`..\..\evil.exe`）和「任意可执行文件」（`calc.exe`）。
 *
 * @param {string} name
 * @returns {string} 合法文件名，或空串（= 不合法）
 */
function safeAssetName(name) {
  const raw = String(name === undefined || name === null ? '' : name).trim();
  if (!raw) return '';
  // 先把任何分隔符挡掉（path.basename 在不同平台行为不同，不能只靠它）
  if (raw.indexOf('/') >= 0 || raw.indexOf('\\') >= 0) return '';
  if (raw === '.' || raw === '..') return '';
  if (path.basename(raw) !== raw) return '';
  if (!ASSET_NAME_RE.test(raw)) return '';
  return raw;
}

/** base64 形式的 sha512 归一化（兼容 electron-builder 的 `sha512-xxx` 写法） */
function normalizeSha512(value) {
  let s = String(value === undefined || value === null ? '' : value).trim();
  if (!s) return '';
  if (/^sha512-/i.test(s)) s = s.slice(7);
  // base64 的 sha512 固定 88 字符（含结尾 =）
  if (!/^[A-Za-z0-9+/=]{40,120}$/.test(s)) return '';
  return s;
}

/** 算文件的 sha512（base64，和 latest.yml 一致） */
function sha512OfFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const rs = fs.createReadStream(file);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('base64')));
    rs.on('error', reject);
  });
}

/**
 * 校验文件 sha512 是否等于期望值。
 * @param {string} file
 * @param {string} expected base64 的 sha512
 * @returns {Promise<boolean>}
 */
async function verifyFileSha512(file, expected) {
  const want = normalizeSha512(expected);
  if (!want) return false;
  try {
    const got = await sha512OfFile(file);
    return got === want;
  } catch (e) {
    return false;
  }
}

/**
 * 拉取某个 tag 的 latest.yml，取出安装包的 sha512。
 *
 * 为什么必须校验：安装包下载完是直接交给 shell.openPath 执行的。
 * 没有完整性校验，中间人/镜像劫持就能让「更新」变成任意代码执行。
 *
 * @param {string} tag 例如 v0.43.0
 * @returns {Promise<{ok: boolean, sha512?: string, name?: string, size?: number, message?: string}>}
 */
async function fetchLatestManifest(tag) {
  const t = String(tag || '').trim();
  if (!/^v?[\d.]+$/.test(t)) return { ok: false, message: '版本号不合法：' + t };
  const url = `${DOWNLOAD_PREFIX}${t}/latest.yml`;
  let res;
  try {
    res = await netGet(url);
  } catch (e) {
    /**
     * v0.73.2：网络类失败时把「代理状态」一并说出来。
     *
     * latest.yml 的地址会 302 到 release-assets.githubusercontent.com，
     * 这个域名在需要代理的网络里直连基本不可达。而用户往往以为「浏览器能开
     * GitHub，平台就该能下」—— 差别就在浏览器走系统代理、而这里要显式把它带上。
     */
    const px = proxySettled || { mode: 'none', detail: '' };
    const hint =
      px.mode === 'none'
        ? '。（没有检测到系统代理。如果这台机器需要代理才能访问 GitHub，请先开代理再重试；也可以到 Releases 页面手动下载）'
        : '（已使用代理 ' + px.detail + '，若仍失败请检查代理是否放行 release-assets.githubusercontent.com）';
    return { ok: false, message: '取 latest.yml 失败：' + String((e && e.message) || e) + hint };
  }
  if (res.status !== 200) return { ok: false, message: '取 latest.yml 失败（HTTP ' + res.status + '）' };

  let doc;
  try {
    doc = yaml.load(res.body.toString('utf8'));
  } catch (e) {
    return { ok: false, message: 'latest.yml 解析失败' };
  }
  if (!doc || typeof doc !== 'object') return { ok: false, message: 'latest.yml 内容为空' };

  const files = Array.isArray(doc.files) ? doc.files : [];
  let hit = null;
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    const n = safeAssetName(f.url);
    if (n) {
      hit = { name: n, sha512: normalizeSha512(f.sha512), size: Number(f.size) || 0 };
      break;
    }
  }
  if (!hit && doc.path) {
    const n = safeAssetName(doc.path);
    if (n) hit = { name: n, sha512: normalizeSha512(doc.sha512), size: 0 };
  }
  if (!hit) return { ok: false, message: 'latest.yml 里没有合法的安装包条目' };
  if (!hit.sha512) return { ok: false, message: 'latest.yml 里没有 sha512，无法校验完整性' };
  return { ok: true, name: hit.name, sha512: hit.sha512, size: hit.size };
}

/** 语义化版本比较 */
function compareVersion(a, b) {
  const pa = String(a || '0')
    .replace(/^v/i, '')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0')
    .replace(/^v/i, '')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 用 Electron net 发 GET，返回 { status, headers, body, url } */
function netGet(url, extraHeaders, redirectMode) {
  return new Promise((resolve, reject) => {
    let req;
    /**
     * v0.73.2：所有更新请求先确保走系统代理。
     *
     * 放在 netGet 里而不是各个调用点，是因为这里有三个调用方
     * （取 latest.yml / 解析 Release 页面 / GitHub API），
     * 分散加容易漏一个 —— 而漏掉任何一个都会表现成「更新失败」。
     * ensureProxy 自己是幂等的（只真正设置一次）。
     */
    Promise.resolve(ensureProxy())
      .catch(() => null)
      .then(() => {
        try {
          req = net.request({ method: 'GET', url, redirect: redirectMode || 'follow' });
        } catch (e) {
          return reject(e);
        }
        req.setHeader('User-Agent', 'test-tool-updater');
        if (extraHeaders) {
          for (const k of Object.keys(extraHeaders)) req.setHeader(k, extraHeaders[k]);
        }

        const chunks = [];
        req.on('response', (res) => {
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
              url: res.url || ''
            })
          );
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
      });
  });
}

/**
 * 方式 1：解析 Release 页面（零配额）。
 *
 * 为什么不用 `redirect: 'manual'` 读 Location 头：
 *   Electron 的 net 模块在 manual 模式下实测报 `ERR_CONNECTION_CLOSED`。
 *
 * 改用 `redirect: 'follow'` 跟到最终页面，从 HTML 里解析 tag：
 *   页面里一定有 `<a href="/CestBonLemonTea/test-tool/releases/tag/v0.26.8">`
 */
async function checkByRedirect() {
  const res = await netGet(REDIRECT_LATEST, null, 'follow');
  if (res.status !== 200) {
    return { ok: false, message: `Release 页面返回 ${res.status}` };
  }
  const html = res.body ? res.body.toString('utf8') : '';
  // 优先找 canonical / og:url 里的 tag
  let m = /\/releases\/tag\/(v[\d.]+)/.exec(html);
  if (!m) {
    // 兜底：找页面标题里的版本号
    m = /releases\/tag\/([\d.]+)/.exec(html);
  }
  if (!m) return { ok: false, message: '页面里找不到版本号' };
  const tag = m[1].startsWith('v') ? m[1] : 'v' + m[1];
  return { ok: true, tag, latest: tag.replace(/^v/i, '') };
}

/**
 * 方式 2：API 兜底（消耗配额）。
 */
async function checkByApi() {
  const res = await netGet(API_LATEST, { Accept: 'application/vnd.github+json' });
  if (res.status === 403) {
    return { ok: false, message: 'GitHub API 限流（每小时 60 次），请稍后再试' };
  }
  if (res.status === 404) return { ok: false, message: '仓库还没有发布任何 Release' };
  if (res.status !== 200) return { ok: false, message: `GitHub API 返回 ${res.status}` };
  const rel = JSON.parse(res.body.toString('utf8'));
  const tag = String(rel.tag_name || '');
  const latest = tag.replace(/^v/i, '');
  const asset = (rel.assets || []).find((a) => /Setup/i.test(a.name) && /\.exe$/i.test(a.name));
  return {
    ok: true,
    tag,
    latest,
    asset: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url } : null,
    notes: rel.body || '',
    publishedAt: rel.published_at || ''
  };
}

/** 检查结果缓存（避免高频请求） */
let lastCheck = null;
/** 缓存有效期：10 分钟 */
const CACHE_TTL = 10 * 60 * 1000;

/** 检查更新 */
async function checkUpdate(force) {
  const current = app.getVersion();

  // 缓存命中：10 分钟内重复点「检查更新」直接用上次结果
  if (!force && lastCheck && Date.now() - lastCheck.at < CACHE_TTL) {
    return Object.assign({}, lastCheck.data, { cached: true });
  }

  try {
    // 优先用页面解析（不消耗 API 配额）
    let info = await checkByRedirect();
    if (!info.ok) {
      // 兜底：API（消耗配额，但只在页面解析失败时用）
      info = await checkByApi();
    }
    if (!info.ok) return { ok: false, message: info.message };

    const latest = info.latest;
    const tag = info.tag || 'v' + latest;

    // 附件名是固定格式：test-tool-Setup-{version}-x64.exe
    const rawAsset =
      info.asset ||
      {
        name: `test-tool-Setup-${latest}-x64.exe`,
        size: 0,
        url: `${DOWNLOAD_BASE}/${tag}/test-tool-Setup-${latest}-x64.exe`
      };

    /**
     * 把 asset 收敛成「我们可以安全下载 + 校验」的形态：
     *   - name 必须过白名单；不合法就回落到固定命名，
     *     绝不把渲染进程/api 给的怪名字带到文件系统上；
     *   - url 必须落在本仓库的 Release 下载前缀内；
     *   - sha512 从官方 latest.yml 取（取不到就标记 integrity.ok=false，
     *     download() 会拒绝下载）。
     */
    const wantedName = safeAssetName(rawAsset.name) || `test-tool-Setup-${latest}-x64.exe`;
    const wantedUrl = isAllowedUpdateUrl(rawAsset.url) ? String(rawAsset.url).trim() : `${DOWNLOAD_BASE}/${tag}/${wantedName}`;

    /**
     * 初值的形状要和 fetchLatestManifest 的返回对齐（含 sha512 / name / size 这些可选字段），
     * 否则 tsc 会把这里推断成「只有 ok + message 的窄对象」，
     * 下面 `manifest = await fetchLatestManifest(tag)` 就赋不进去（TS2322）。
     *
     * @type {{ok: boolean, sha512?: string, name?: string, size?: number, message?: string}}
     */
    let manifest = { ok: false, message: '没有取到 latest.yml' };
    try {
      manifest = await fetchLatestManifest(tag);
    } catch (e) {
      manifest = { ok: false, message: String((e && e.message) || e) };
    }

    const result = {
      ok: true,
      hasNew: compareVersion(latest, current) > 0,
      current,
      latest,
      asset: {
        name: wantedName,
        size: Number(rawAsset.size) || manifest.size || 0,
        url: wantedUrl,
        sha512: manifest.ok ? manifest.sha512 : ''
      },
      // 界面可以据此提示「这次更新有完整性校验 / 没有」；没有时下载会被拒绝
      integrity: {
        ok: !!manifest.ok,
        message: manifest.ok ? '' : manifest.message || '没有拿到官方 sha512'
      },
      notes: info.notes || '',
      publishedAt: info.publishedAt || ''
    };

    lastCheck = { at: Date.now(), data: result };
    return result;
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) };
  }
}

/** 取消当前下载 */
function cancel() {
  cancelled = true;
  for (const r of activeReqs) {
    try {
      r.abort();
    } catch (e) {
      /* ignore */
    }
  }
  activeReqs = [];
  return { ok: true };
}

function downloadDir() {
  const dir = path.join(app.getPath('temp'), 'test-tool-update');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    /* ignore */
  }
  return dir;
}

/** 更新目录里的单个文件；目录本身、子目录不碰。返回是否真的删掉了。 */
function removeCacheFile(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 清掉旧的安装包：只认本产品的 Setup exe，别的文件不动。
 * 正在写入的下载、以及已经校验通过待安装的那个包都跳过。
 */
function pruneOldInstallers(keepName) {
  if (downloadInFlight) return { ok: false, busy: true, removed: [], skipped: [] };
  const dir = downloadDir();
  const removed = [];
  const skipped = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: true, removed, skipped };
  }
  for (const name of names) {
    if (!ASSET_NAME_RE.test(name)) continue;
    const pendingName = pendingInstall && pendingInstall.file ? path.basename(pendingInstall.file) : '';
    if (name === keepName || name === pendingName) continue;
    if (removeCacheFile(path.join(dir, name))) removed.push(name);
    else skipped.push(name);
  }
  return { ok: true, removed, skipped };
}

/** 探测远端文件：总大小 + 是否支持 Range */
function probe(url) {
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({ method: 'GET', url, redirect: 'follow' });
    } catch (e) {
      return resolve({ ok: false, message: String((e && e.message) || e) });
    }
    req.setHeader('User-Agent', 'test-tool-updater');
    req.setHeader('Range', 'bytes=0-0');
    activeReqs.push(req);

    let settled = false;
    /* idle 计时器：收到数据就重置；超时把这一段判失败（上层负责重试） */
    let idleTimer = null;
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        try {
          req.abort();
        } catch (e) {
          /* 已经结束 */
        }
        /*
         * v0.99.2：probe 只探文件大小、不下载字节，这里**没有 received 变量**。
         * 原来从 downloadSegment 抄 idle 实现时把这个字段一起带过来了 ——
         * 一旦超时触发就 ReferenceError（checkJs 抓到的）。
         */
        done({
          ok: false,
          code: 'SEGMENT_TIMEOUT',
          message: '分段下载超时（' + Math.round(SEGMENT_IDLE_TIMEOUT_MS / 1000) + ' 秒没有任何数据）'
        });
      }, SEGMENT_IDLE_TIMEOUT_MS);
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    const done = (v) => {
      if (settled) return;
      clearIdle();
      settled = true;
      const at = activeReqs.indexOf(req);
      if (at >= 0) activeReqs.splice(at, 1);
      try {
        req.abort();
      } catch (e) {
        /* ignore */
      }
      resolve(v);
    };

    wireAbortSettle(req, () => cancelled, () => done({ ok: false, cancelled: true, message: '已取消' }));
    req.on('response', (res) => {
      const code = res.statusCode;
      const cr = res.headers['content-range'];
      let total = 0;
      let supportsRange = false;
      if (code === 206 && cr) {
        const m = /\/(\d+)\s*$/.exec(String(cr));
        if (m) total = Number(m[1]);
        supportsRange = true;
      } else if (code === 200) {
        total = Number(res.headers['content-length']) || 0;
        supportsRange = false;
      }
      res.on('data', () => {});
      res.on('end', () => done({ ok: true, total, supportsRange }));
      res.on('error', () => done({ ok: false, message: '探测失败' }));
    });
    req.on('error', (e) => done({ ok: false, message: String((e && e.message) || e) }));
    req.end();
  });
}

/** 下载单个分段 */
/**
 * 接线：请求 / 响应被中断时，也必须让上层 Promise 落地。
 *
 * ============================================================
 * 为什么必须有这一层（v0.87.1 的真实 bug）
 * ============================================================
 * 「取消下载」走的是 `req.abort()`。而 abort **不保证**触发 'error' ——
 * 只挂 `res.on('end')` 和 `req.on('error')` 的话，中断之后 done() 永远不被调用：
 *   `downloadSegment` 的 Promise 一直 pending → `Promise.all` 永不结算 →
 *   主进程的 `download()` 永远不 resolve → 渲染进程那个 `await` 一直挂着。
 * 用户看到的就是：点了取消，进度条还在、按钮全部没反应；
 * 切到别的页再回来（组件重建、本地状态回到初始值）才恢复。
 *
 * 抽成纯函数是为了能单测：给一个假 EventEmitter 就能钉住
 * 「abort / aborted 一定回调」和「close 只在确实取消时才算中断」。
 *
 * @param {{on: (ev: string, fn: (...a: any[]) => void) => any, once?: (ev: string, fn: (...a: any[]) => void) => any}} target req 或 res（任何带 on/once 的事件源）
 * @param {() => boolean} isCancelled 只有用户真的取消了，close 才算异常中断
 * @param {() => void} onAbort 中断时的回调（调用方自己用 settled 做幂等）
 */
function wireAbortSettle(target, isCancelled, onAbort) {
  if (!target || typeof target.on !== 'function') return;
  target.on('abort', onAbort);
  target.on('aborted', onAbort);
  // close 在正常完成时也会触发，所以只有「确实取消了」才当成中断
  const onClose = () => {
    if (isCancelled()) onAbort();
  };
  if (typeof target.once === 'function') target.once('close', onClose);
  else target.on('close', onClose);
}

function downloadSegment(url, start, end, filePath, onBytes) {
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({ method: 'GET', url, redirect: 'follow' });
    } catch (e) {
      return resolve({ ok: false, received: 0, message: String((e && e.message) || e) });
    }
    activeReqs.push(req);
    req.setHeader('User-Agent', 'test-tool-updater');
    req.setHeader('Range', `bytes=${start}-${end}`);

    let received = 0;
    let settled = false;
    let ws = null;
    /*
     * v0.99.2：**这一段自己的 idle 计时器**。
     *
     * 原来这里直接调 resetIdle()，而 resetIdle 定义在 probe() 的作用域里 ——
     * 跨函数引用，运行时 ReferenceError（checkJs 抓到的真 bug）。
     * 每段下载有自己的 req / received，计时器本来也该是本段的。
     */
    let idleTimer = null;
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        try {
          req.abort();
        } catch (e) {
          /* 已经结束 */
        }
        done({
          ok: false,
          received,
          code: 'SEGMENT_TIMEOUT',
          message: '分段下载超时（' + Math.round(SEGMENT_IDLE_TIMEOUT_MS / 1000) + ' 秒没有任何数据）'
        });
      }, SEGMENT_IDLE_TIMEOUT_MS);
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    const done = (v) => {
      if (settled) return;
      clearIdle();
      settled = true;
      // 取消 / 出错时把写流收掉：不然文件句柄留到进程退出才释放
      if (ws && !(v && v.ok)) {
        try {
          ws.destroy();
        } catch (e) {
          /* ignore */
        }
      }
      const i = activeReqs.indexOf(req);
      if (i >= 0) activeReqs.splice(i, 1);
      resolve(v);
    };

    // 请求被中断（abort 不一定触发 error，见函数头）
    wireAbortSettle(req, () => cancelled, () => done({ ok: false, received, cancelled: true, message: '已取消' }));

    req.on('response', (res) => {
      // 响应被中断：aborted / 取消后的 close
      wireAbortSettle(res, () => cancelled, () => done({ ok: false, received, cancelled: true, message: '已取消' }));

      resetIdle();
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.on('data', () => {});
        return done({ ok: false, received: 0, message: `HTTP ${res.statusCode}` });
      }
      ws = fs.createWriteStream(filePath, { flags: 'r+', start });
      // 写流自己出错（磁盘满 / 被杀软锁住 / 超时后 destroy 又收到写入）也必须落地，
      // 否则未处理的 'error' 会把主进程带走（debug.log 里那条 ERR_STREAM_DESTROYED）
      ws.on('error', (e) => done({ ok: false, received, message: String((e && e.message) || e) }));
      res.on('data', (chunk) => {
        resetIdle();
        // settled：超时 / 取消已经 destroy 过写流，后面再来的 data 一律不碰它
        if (settled || cancelled || !ws || ws.destroyed) return;
        const buf = Buffer.from(chunk);
        received += buf.length;
        try {
          ws.write(buf);
        } catch (e) {
          return done({ ok: false, received, message: String((e && e.message) || e) });
        }
        if (onBytes) onBytes(buf.length);
      });
      res.on('end', () => {
        if (settled || !ws || ws.destroyed) return;
        try {
          ws.end(() => done({ ok: true, received }));
        } catch (e) {
          done({ ok: false, received, message: String((e && e.message) || e) });
        }
      });
      res.on('error', (e) => done({ ok: false, received, message: String((e && e.message) || e) }));
    });
    req.on('error', (e) => done({ ok: false, received, message: String((e && e.message) || e) }));
    req.end();
  });
}

/** 多连接分段下载 */
function download(asset, onProgress) {
  return new Promise(async (resolve) => {
    if (!asset || !asset.url) return resolve({ ok: false, message: '没有可下载的安装包' });

    /**
     * 三道闸（都在碰磁盘/网络之前）：
     *   1. 文件名白名单 → 挡住 `..\..\evil.exe` 和 `calc.exe`；
     *   2. URL 前缀白名单 → 挡住任意主机的下载；
     *   3. sha512 必须存在 → 没有校验值就不下载（下载完是要执行的）。
     */
    const safeName = safeAssetName(asset.name);
    if (!safeName) {
      return resolve({
        ok: false,
        code: 'BAD_ASSET_NAME',
        message: '安装包名不合法（只接受 test-tool-Setup-*.exe）：' + String(asset.name || '')
      });
    }
    if (!isAllowedUpdateUrl(asset.url)) {
      return resolve({
        ok: false,
        code: 'BAD_ASSET_URL',
        message: '下载地址不在允许的更新通道内：' + String(asset.url || '')
      });
    }
    const expectedSha = normalizeSha512(asset.sha512);
    if (!expectedSha) {
      return resolve({
        ok: false,
        code: 'NO_SHA512',
        message: '没有拿到官方 latest.yml 的 sha512，无法校验安装包完整性，已拒绝下载'
      });
    }

    cancelled = false;
    activeReqs = [];
    const dir = downloadDir();
    const file = path.join(dir, safeName);
    // 双保险：即使白名单被绕过，落点也必须在下载目录内
    if (!isInsideDownloadDir(file)) {
      return resolve({ ok: false, code: 'BAD_ASSET_NAME', message: '安装包落点不在下载目录内，已拒绝' });
    }
    pendingInstall = null;

    const info = await probe(asset.url);
    if (!info.ok) {
      return resolve(
        info.cancelled ? { ok: false, cancelled: true, message: '已取消' } : { ok: false, message: '探测文件失败：' + (info.message || '') }
      );
    }
    if (cancelled) return resolve({ ok: false, cancelled: true, message: '已取消' });
    const total = info.total || Number(asset.size) || 0;
    if (!total) return resolve({ ok: false, message: '拿不到文件大小' });

    const useMulti = info.supportsRange && total >= MIN_SEGMENT_SIZE;
    const parts = useMulti ? CONCURRENCY : 1;
    const segSize = Math.ceil(total / parts);

    // 开新下载前先清掉之前留下的旧版本安装包（同名的下面会被截断重写）
    pruneOldInstallers(safeName);
    downloadInFlight = true;
    const discardPartial = async () => {
      // Windows 上失败分支的写流是异步关闭的：刚 destroy 完立刻 unlink 可能报占用，短暂重试几次
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (removeCacheFile(file)) return true;
        let exists = true;
        try {
          fs.lstatSync(file);
        } catch (e) {
          exists = false;
        }
        if (!exists) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };
    const settle = (result) => {
      downloadInFlight = false;
      resolve(result);
    };
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      const fd = fs.openSync(file, 'w');
      fs.ftruncateSync(fd, total);
      fs.closeSync(fd);
    } catch (e) {
      return settle({ ok: false, message: '创建文件失败：' + ((e && e.message) || e) });
    }

    let received = 0;
    const samples = [];
    const pushSample = () => {
      const now = Date.now();
      samples.push({ t: now, b: received });
      while (samples.length > 2 && now - samples[0].t > 3000) samples.shift();
    };
    const speedNow = () => {
      if (samples.length < 2) return 0;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt <= 0) return 0;
      return Math.max(0, (last.b - first.b) / dt);
    };
    pushSample();

    const onBytes = (n) => {
      received += n;
      pushSample();
      if (onProgress) {
        const speed = speedNow();
        const remain = Math.max(0, total - received);
        const eta = speed > 0 ? Math.round(remain / speed) : 0;
        onProgress({
          // 下限也要夹：分段重试会回滚字节，received 可能短暂为负 → 百分比会算出负数
        pct: Math.max(0, Math.min(100, Math.round((received / total) * 100))),
          received,
          total,
          speed,
          eta,
          connections: parts
        });
      }
    };

    /*
     * v0.91.8：单段重试 + 进度回滚。
     * 以前一段失败就整包失败（代理抖一下就白下 120MB）。现在最多试 3 次，退避 300 / 600ms。
     * **失败那一轮已计入 received 的字节必须减回去**，否则重试会把进度顶过 100%。
     */
    const runSegment = async (start, end) => {
      for (let attempt = 1; attempt <= SEGMENT_MAX_ATTEMPTS; attempt += 1) {
        let attemptBytes = 0;
        const r = await downloadSegment(asset.url, start, end, file, (n) => {
          attemptBytes += n;
          onBytes(n);
        });
        if (r && r.ok) return r;
        if (cancelled || (r && r.cancelled)) return r;
        if (attemptBytes) onBytes(-attemptBytes);
        if (attempt >= SEGMENT_MAX_ATTEMPTS) return r;
        await new Promise((res) => setTimeout(res, 300 * attempt));
        if (cancelled) return { ok: false, cancelled: true, message: '已取消' };
      }
      return { ok: false, message: '分段下载失败' };
    };

    const tasks = [];
    for (let i = 0; i < parts; i++) {
      const start = i * segSize;
      const end = Math.min(total - 1, start + segSize - 1);
      if (start > end) break;
      tasks.push(runSegment(start, end));
    }

    const results = await Promise.all(tasks);

    if (cancelled) {
      await discardPartial();
      return settle({ ok: false, cancelled: true, message: '已取消' });
    }

    const bad = results.find((r) => !r.ok);
    if (bad) {
      await discardPartial();
      return settle({ ok: false, message: '下载失败：' + (bad.message || '未知错误') });
    }

    let actual = 0;
    try {
      actual = fs.statSync(file).size;
    } catch (e) {
      await discardPartial();
      return settle({ ok: false, message: '下载完成但文件读不到' });
    }
    if (actual !== total) {
      await discardPartial();
      return settle({ ok: false, message: `文件大小不符（期望 ${total}，实际 ${actual}）` });
    }

    /**
     * 完整性：拿 latest.yml 的 sha512 比一次。
     * 不一致说明文件被替换（镜像/CDN/中间人），删掉并拒绝。
     */
    const gotSha = await sha512OfFile(file).catch(() => '');
    if (gotSha !== expectedSha) {
      await discardPartial();
      return settle({
        ok: false,
        code: 'SHA512_MISMATCH',
        message: '安装包校验失败（sha512 不一致），已删除，请重试'
      });
    }

    // 记下来：install() 只认这一次校验通过的文件
    pendingInstall = { file, sha512: expectedSha };
    settle({ ok: true, file, sha512: gotSha });
  });
}

/**
 * 清理更新缓存。正在下载时拒绝（不能把写了一半的文件从下载器脚下抽走）；
 * 已校验通过、正等着「立即安装并重启」的那个安装包保留，其余缓存文件尽量删，
 * 被占用删不掉的记在 skipped 里，下次启动或手动再清。返回实际删除项与释放字节。
 */
function cleanup() {
  if (downloadInFlight) return { ok: false, busy: true, removed: [], skipped: [], kept: [], freedBytes: 0 };
  const dir = downloadDir();
  const removed = [];
  const skipped = [];
  const kept = [];
  let freedBytes = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: true, removed, skipped, kept, freedBytes };
  }
  const pendingPath = pendingInstall && pendingInstall.file ? pendingInstall.file : '';
  for (const f of names) {
    const full = path.join(dir, f);
    if (pendingPath && path.resolve(full).toLowerCase() === path.resolve(pendingPath).toLowerCase()) {
      kept.push(f);
      continue;
    }
    let size = 0;
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      size = st.size;
    } catch (e) {
      continue;
    }
    if (removeCacheFile(full)) {
      removed.push(f);
      freedBytes += size;
    } else {
      skipped.push(f);
    }
  }
  return { ok: true, removed, skipped, kept, freedBytes };
}

/** 设置页显示的更新缓存概况（只读，不创建/删除任何文件之外的东西） */
function cacheInfo() {
  const dir = path.join(app.getPath('temp'), 'test-tool-update');
  const files = [];
  let totalBytes = 0;
  let installerCount = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) continue;
        files.push({ name, size: st.size });
        totalBytes += st.size;
        if (ASSET_NAME_RE.test(name)) installerCount += 1;
      } catch (e) {
        /* 文件恰好在清理/消失，忽略这一项 */
      }
    }
  } catch (e) {
    /* 目录还不存在 = 空缓存 */
  }
  return {
    ok: true,
    dir,
    totalBytes,
    fileCount: files.length,
    installerCount,
    downloading: downloadInFlight,
    pendingName: pendingInstall && pendingInstall.file ? path.basename(pendingInstall.file) : ''
  };
}

/** 路径是否落在下载目录内（用 resolved 路径按分隔符比较，兄弟目录不算） */
function isInsideDownloadDir(p) {
  const dir = downloadDir();
  const root = path.resolve(dir);
  const target = path.resolve(String(p || ''));
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.toLowerCase().startsWith(prefix.toLowerCase());
}

'use strict';
/**
 * 等待器批处理（v0.89.4 最终方案：cmd 当载体 + PowerShell 查进程）。
 *
 * ============================================================
 * 为什么绕了三圈（三轮真实反馈，每一圈都记在这儿）
 * ============================================================
 * 第一版 `shell.openPath` + 延时退出：安装器先起、进程还在 → 安装包弹「平台还在运行」。
 * 第二版 `powershell -Command Wait-Process`：spawn 失败只发 error 事件，没监听 = 静默成功 → 「只退不装」。
 * 第三版批处理 + `tasklist | find`：tasklist 在 detached 隐藏控制台里不返回 → helper 活着但卡死。
 * 第四版用我们自己的 Node（`process.execPath` + ELECTRON_RUN_AS_NODE）当等待器：
 *   **它确实等到了、也确实拉起了安装器，但安装包还是弹「平台还在运行」** ——
 *   因为等待器本身就是一个 `$INSTDIR\test-tool.exe`！
 *   NSIS 的判断不是按名字，是按**路径**：
 *     Get-CimInstance Win32_Process | ? { $_.Path.StartsWith('$INSTDIR') }
 *   等待器一跑，这条就命中，于是安装器认为「程序还在运行」。
 *
 * 所以等待器必须**不是安装目录里的 exe**，同时还必须**熬得过主进程退出**。
 * 实测结论：
 *   · 直接 spawn `cmd /c 批处理`  → 活下去（cmd 是控制台宿主，父进程退出不影响它）
 *   · 直接 spawn `powershell.exe` → 跟着父进程一起死（连第一行都没写出来）
 *   · `start` / `Start-Process` 中转 → 也死
 * 于是：**cmd 当载体**（System32 里，路径不命中 NSIS 那条判断），
 * 循环里再调 `powershell -Command "Get-Process ..."` 查存活（它是 cmd 的子进程，不需要自己存活）。
 * 顺带避开了 tasklist（会卡）和代码页（批处理内容全 ASCII，参数走环境变量）。
 *
 * v1.14.0：进程退出后不再直接 start 安装包，而是拉起 update-progress.ps1 小窗；
 * 小窗以 /S 静默启动 NSIS 并报告分阶段进度（不确定阶段只播动画，不编百分比）。
 *
 * `TT_WAIT_NOOP` 只给自动化测试用：置 1 时不真的启动安装包，只写日志。
 * 生产代码永远不设它 —— 测试里 `start` 一个假安装包会弹窗，不能那么干。
 *
 * @param {string} target 安装包绝对路径（只写进注释，实际值运行时从 env 读）
 * @returns {string} 批处理文本（纯 ASCII）
 */
function buildWaiterBatch(target) {
  // 注释里只留 ASCII：整份批处理要按 ascii 写盘（中文路径由环境变量传，不落进文件）
  const note = String(target || '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[^\x20-\x7e]/g, '?');
  return [
    '@echo off',
    'setlocal',
    'rem test-tool updater waiter (v0.89.4). target: ' + note,
    'rem NOTE: keep this file pure ASCII - it is written with encoding=ascii.',
    '>>"%TT_WAIT_LOG%" echo [%TIME%] waiter start pid=%TT_WAIT_PID%',
    'set /a polls=0',
    ':wait',
    'set /a polls+=1',
    'if %polls% gtr 240 (',
    '  >>"%TT_WAIT_LOG%" echo [%TIME%] give up after 240 polls',
    '  exit /b 3',
    ')',
    'powershell -NoProfile -NonInteractive -Command "if (Get-Process -Id %TT_WAIT_PID% -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"',
    'if errorlevel 1 (',
    '  ping -n 2 127.0.0.1 >nul',
    '  goto wait',
    ')',
    '>>"%TT_WAIT_LOG%" echo [%TIME%] pid gone, starting update progress',
    'if defined TT_WAIT_NOOP (',
    '  >>"%TT_WAIT_LOG%" echo [%TIME%] noop mode, skip launch',
    ') else (',
    '  >>"%TT_WAIT_LOG%" echo [%TIME%] progress helper launch issued',
    '  powershell -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%TT_WAIT_SCRIPT%"',
    '  >>"%TT_WAIT_LOG%" echo [%TIME%] progress helper returned',
    ')',
    'endlocal',
    ''
  ].join('\r\n');
}

/** 启动握手的等待上限：等待器第一行日志都不出现，说明它压根没起来 */
const LAUNCH_HANDSHAKE_MS = 1200;

/**
 * 等待器的隐藏启动器（v1.13.2）。
 *
 * 为什么不直接 spawn(cmd, { detached: true, windowsHide: true })：
 * Win11 默认终端是 Windows Terminal 时，这两个选项一起用会弹出一个**可见的**
 * 终端窗口（Node 22 实测）。打包跑 npm test 时 test-updater 的真跑段就是这样
 * 连闪了几个黑框；自动更新点「退出并安装」用的也是这条路，同样会闪。
 *
 * 改让 GUI 子系统的 wscript.exe 当外壳（它本身没有控制台），再用
 * WshShell.Run(cmd, 0, False)：0 = SW_HIDE，False = 不等它退出。
 * 脚本内纯 ASCII，批处理路径经 WScript.Arguments(0) 传入，返回值与握手不变。
 *
 * @returns {string} VBScript 文本（纯 ASCII）
 */
function buildWaiterLauncher() {
  return [
    'Option Explicit',
    'Dim sh, cmd',
    'Set sh = CreateObject("WScript.Shell")',
    'cmd = Chr(34) & sh.ExpandEnvironmentStrings("%ComSpec%") & Chr(34) & " /d /c " & Chr(34) & WScript.Arguments(0) & Chr(34)',
    'sh.Run cmd, 0, False',
    ''
  ].join('\r\n');
}

/** 等待器启动器文件名（写在下载目录里，随批处理一起落盘） */
const WAITER_LAUNCHER_NAME = 'launch-waiter-hidden.vbs';

/** 半静默更新小窗脚本：从 asar 读出后复制到下载目录再交给 PowerShell 执行 */
const UPDATE_PROGRESS_NAME = 'update-progress.ps1';

/**
 * 以不可见的方式起等待器（v1.13.2：wscript.exe 外壳 + WshShell.Run 的 SW_HIDE）。
 * detached 是必须的：等待器要熬过父进程退出；wscript 是 GUI 子系统，
 * 不加 windowsHide（那个组合正是黑框的来源）。
 *
 * @param {string} batchPath wait-and-install.cmd 的绝对路径
 * @param {string} dir 下载目录（启动器 VBS 写在这里）
 * @param {NodeJS.ProcessEnv} env 透传给等待器的环境（TT_WAIT_*）
 * @returns {import('child_process').ChildProcess}
 */
function spawnWaiter(batchPath, dir, env) {
  const launcherPath = path.join(dir, WAITER_LAUNCHER_NAME);
  fs.writeFileSync(launcherPath, buildWaiterLauncher(), 'ascii');
  return spawn('wscript.exe', ['//B', '//NoLogo', launcherPath, batchPath], {
    detached: true,
    stdio: 'ignore',
    env
  });
}

/**
 * 分段下载的 idle 超时（v0.92.0）。
 * 代理抖动 / 连接半开时 net.request 既不发 data 也不发 error —— 没有这个计时器，
 * Promise.all 永远不结算：进度条停在 0%、按钮全无响应，用户只能强杀进程。
 */
const SEGMENT_IDLE_TIMEOUT_MS = 30000;
/** 单个分段最多试几次（首发 1 次 + 重试 2 次） */
const SEGMENT_MAX_ATTEMPTS = 3;

/**
 * 起一个脱手的等待器（cmd 批处理）去装；**等到它写下第一行日志才算成功**，
 * 起不来就让调用方退回「直接拉起安装包」。
 *
 * 返回类型必须包 Promise：async 函数吐出来的永远是 Promise，
 * 写成裸对象会让 `const r = await launchWhenExited(...)` 被推断成对象本身，
 * 下游 `r.ok` 看着对、其实是在 Promise 上取的属性（tsc 报 TS1064 就是在指这个）。
 *
 * @param {string} target 安装包绝对路径
 * @returns {Promise<{ ok: boolean, message?: string, log?: string }>}
 */
async function launchWhenExited(target) {
  const dir = downloadDir();
  const batchPath = path.join(dir, 'wait-and-install.cmd');
  const progressPath = path.join(dir, UPDATE_PROGRESS_NAME);
  const logPath = path.join(dir, 'launcher.log');
  try {
    try {
      fs.unlinkSync(logPath);
    } catch (e) {
      /* 上次的日志，删掉免得握手误判 */
    }
    fs.writeFileSync(progressPath, fs.readFileSync(path.join(__dirname, UPDATE_PROGRESS_NAME)));
    fs.writeFileSync(batchPath, buildWaiterBatch(target), 'ascii');

    let spawnError = '';
    // v1.13.2：不再直接 spawn(cmd, { detached, windowsHide }) —— 那会在 Win11 终端上弹可见窗口
    const child = spawnWaiter(
      batchPath,
      dir,
      Object.assign({}, process.env, {
        TT_WAIT_PID: String(process.pid),
        TT_WAIT_TARGET: target,
        TT_WAIT_LOG: logPath,
        TT_WAIT_SCRIPT: progressPath,
        TT_WAIT_RELAUNCH: process.execPath
      })
    );
    // spawn 失败不会抛，只会发 'error'：不接住就是「静默成功」（v0.88.1 的坑）
    child.on('error', (e) => {
      spawnError = String((e && e.message) || e);
    });
    child.unref();

    // 等它写下第一行日志（证明它真的跑起来了）
    const deadline = Date.now() + LAUNCH_HANDSHAKE_MS;
    while (Date.now() < deadline) {
      if (spawnError) return { ok: false, message: '启动等待器失败：' + spawnError, log: logPath };
      try {
        if (fs.statSync(logPath).size > 0) return { ok: true, log: logPath };
      } catch (e) {
        /* 还没写，下一轮再看 */
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return { ok: false, message: '等待器没有按时起来（日志里没有第一行）', log: logPath };
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e), log: logPath };
  }
}

async function install(exePath) {
  const target = String(exePath === undefined || exePath === null ? '' : exePath).trim();
  if (!target) return { ok: false, code: 'BAD_PATH', message: '缺少安装包路径' };
  if (!fs.existsSync(target)) {
    return { ok: false, code: 'NOT_FOUND', message: '安装包不存在：' + target };
  }

  // 1. 落点必须在下载目录内（挡住「传 C:\Windows\System32\cmd.exe」）
  if (!isInsideDownloadDir(target)) {
    return { ok: false, code: 'OUTSIDE_DOWNLOAD_DIR', message: '只允许启动下载目录内的安装包：' + target };
  }
  // 2. 文件名必须是本产品的安装包
  const name = safeAssetName(path.basename(target));
  if (!name) {
    return { ok: false, code: 'BAD_ASSET_NAME', message: '安装包名不合法，已拒绝启动：' + path.basename(target) };
  }
  // 3. 必须就是本次下载并校验通过的那个文件
  const expected =
    pendingInstall && pendingInstall.file && path.resolve(pendingInstall.file) === path.resolve(target)
      ? pendingInstall.sha512
      : '';
  if (!expected) {
    return {
      ok: false,
      code: 'UNVERIFIED',
      message: '这个安装包没有完成完整性校验（请重新下载），已拒绝启动安装器'
    };
  }
  // 4. 再校验一次：防止下载完到点安装之间文件被替换
  const okSha = await verifyFileSha512(target, expected);
  if (!okSha) {
    return { ok: false, code: 'SHA512_MISMATCH', message: '安装包在下载后被改动过（sha512 不一致），已拒绝启动' };
  }

  /*
   * 启动方式：**先退出，再装**（v0.88.1）。
   *
   * 原先是 shell.openPath(立即拉起) + 600ms 后 quit —— 安装器先到、进程还在，
   * NSIS 于是弹「程序还在运行」。现在交给等待进程：它等我们真退出，再 Start-Process。
   */
  const launched = await launchWhenExited(target);
  if (launched.ok) {
    pendingInstall = null; // 这一份已经交给启动器了，别让第二次点击复用旧回执
    return { ok: true, file: target, deferred: true, launcherLog: launched.log || '' };
  }

  /*
   * 兜底：等待进程没起来（v0.88.1 上线后真实发生过：点了「退出并安装」，程序退了但
   * 安装器没起）。这时**立刻拉起安装包**——安装器自己会弹「程序还在运行，是否关闭」，
   * 用户点一下照样能装。宁可多一次确认，也不能「只退不装」。
   */
  const err = await shell.openPath(target);
  if (err) return { ok: false, message: err };
  pendingInstall = null;
  return {
    ok: true,
    file: target,
    deferred: false,
    message: '等待进程没起来（' + (launched.message || '未知') + '），已改为直接启动安装包',
    launcherLog: launched.log || ''
  };
}

module.exports = {
  compareVersion,
  checkUpdate,
  download,
  cancel,
  cleanup,
  cacheInfo,
  pruneOldInstallers,
  install,
  // 安全相关的纯函数（单测用，不参与业务）
  isAllowedUpdateUrl,
  safeAssetName,
  normalizeSha512,
  verifyFileSha512,
  fetchLatestManifest,
  isInsideDownloadDir,
  downloadDir,
  // 「中断必须让 Promise 落地」的接线（v0.87.1 取消后卡死的根因，单测直接钉）
  wireAbortSettle,
  // 「先退出再装」的等待器（v0.89.4：cmd 当载体 + PowerShell 查进程，见函数头那圈演进）
  buildWaiterBatch,
  buildWaiterLauncher,
  spawnWaiter,
  launchWhenExited,
  DOWNLOAD_PREFIX,
  ASSET_NAME_RE,
  // v0.73.2：代理探测（单测用；readWindowsProxy 只读注册表，不产生副作用）
  ensureProxy,
  readWindowsProxy
};
