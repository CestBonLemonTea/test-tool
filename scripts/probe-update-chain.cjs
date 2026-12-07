'use strict';
/**
 * 应用内更新链路验证（带重试，抗 GitHub 瞬时 5xx / ECONNRESET）。
 *
 * 为什么需要它：Release 页面看起来一切正常，不等于应用内能更新。
 * 以前这条链路只有发版后手工跑一次临时脚本，脚本住在 `_scratch` 里 ——
 * 被 tidy-root 清掉之后，「验证」这一步就悄悄消失了；而且它把仓库名写死成常量，
 * 账号改名那次就白跑了一轮假失败。所以搬进 scripts/，两个来源都不写死：
 *   · 仓库 = `git remote get-url origin`（唯一的真相）
 *   · 版本 = `package.json`（或命令行第一个参数）
 *
 * 依次验证 9 项：
 *   1. `/releases/latest` 能 302 出最新 tag，且 = 本地版本
 *   2. `latest.yml` 能下载（200）
 *   3. 版本号一致
 *   4. 含安装包条目
 *   5. 含 sha512
 *   6. 本地安装包存在
 *   7. sha512 与 latest.yml 一致
 *   8. size 与 latest.yml 一致
 *   9. 安装包真能下载（只取 1 KB）
 *
 * 用法：
 *   node scripts/probe-update-chain.cjs            # 版本取 package.json
 *   node scripts/probe-update-chain.cjs v0.76.1    # 指定 tag
 *
 * 退出码：0 全通过 / 1 有失败或不满足前提。
 *
 * 网络前提：`github.com/releases/latest` 与 `release-assets.githubusercontent.com`
 * 在部分网络下需要代理，直连会超时 —— 那是网络问题，不是打包问题，
 * 报错原文里能看出来（ETIMEDOUT / ECONNRESET）。
 *
 * v0.76.3 起本脚本**自己会用系统代理**（与应用内 updater 的口径一致）：
 *   1. 优先 `PROBE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` 环境变量
 *   2. 否则读注册表 `Internet Settings` 的 ProxyEnable + ProxyServer（Windows 就是这里配的）
 *   3. 都没有才直连
 * 走代理时用 CONNECT 隧道；拿不到隧道就退回直连，不会默默当成成功。
 * 打印 `代理: ...` 一行说明这次到底走没走代理。
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LOCAL = path.join(ROOT, 'release');

/** 从 git remote 取 owner/repo —— 账号改名不用改这个文件 */
function repoFromRemote() {
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const m = /github\.com[:/]([^/]+)\/([^/\s]+?)(?:\.git)?$/i.exec(url);
  if (!m) throw new Error('从 git remote 里解析不出 GitHub 仓库：' + url);
  return m[1] + '/' + m[2];
}

function localVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
}

/**
 * 取代理地址：环境变量优先，其次 Windows 注册表。
 * 返回形如 `http://127.0.0.1:7897`，没有则空串（直连）。
 */
function systemProxy() {
  const env = process.env.PROBE_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  if (env) return /^https?:\/\//.test(env) ? env : 'http://' + env;
  if (process.platform !== 'win32') return '';
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const out = execFileSync('reg', ['query', key], { encoding: 'utf8' });
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    if (!enabled) return '';
    const m = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out);
    if (!m) return '';
    const s = m[1].trim();
    const first = s.indexOf('=') >= 0 ? (/https?=([^;]+)/i.exec(s) || [])[1] || '' : s;
    if (!first) return '';
    return /^https?:\/\//.test(first) ? first : 'http://' + first;
  } catch (e) {
    return '';
  }
}

const PROXY = systemProxy();

/** 通过 HTTP 代理开一条到 host:port 的 CONNECT 隧道，返回已握手的 tls socket */
function tunnel(host, port) {
  return new Promise((resolve, reject) => {
    const u = new URL(PROXY);
    const sock = net.connect(Number(u.port) || 80, u.hostname);
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; sock.destroy(); reject(e); } };
    sock.setTimeout(20000);
    sock.once('error', fail);
    sock.once('timeout', () => fail(new Error('proxy connect timeout')));
    sock.once('connect', () => {
      sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n');
      let buf = '';
      const onData = (d) => {
        buf += d.toString('latin1');
        if (buf.indexOf('\r\n\r\n') < 0) return;
        sock.removeListener('data', onData);
        if (!/^HTTP\/1\.[01] 200/i.test(buf)) return fail(new Error('proxy CONNECT ' + buf.split('\r\n')[0]));
        if (settled) return;
        settled = true;
        sock.setTimeout(0);
        resolve(tls.connect({ socket: sock, servername: host, rejectUnauthorized: true }));
      };
      sock.on('data', onData);
    });
  });
}

/**
 * 网络层优先用 curl，其次退回 node https。
 * 为什么要这样：这台机器上 node 自己走 CONNECT + TLS 时，代理会返回一个
 * `301` 且 Location 就是原地址（响应里没有 server 头、connection: close），
 * 于是一直原地打转；同一个代理下 curl 能正常拿到 302 → /tag/vX。
 * curl 存在就用 curl（这是探针，不是产品代码，怎么稳怎么来），
 * 没有 curl 的机器仍然走 node https。
 */
const HAVE_CURL = (() => {
  try {
    execFileSync('curl', ['--version'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
})();

function curlGet(url, follow, range) {
  const tag = process.pid + '-' + Math.random().toString(36).slice(2, 8);
  const hf = path.join(os.tmpdir(), 'probe-h-' + tag + '.txt');
  const bf = path.join(os.tmpdir(), 'probe-b-' + tag + '.bin');
  const args = ['-sS', '--max-time', '40', '-A', 'update-probe', '-D', hf, '-o', bf, '-w', '%{http_code}'];
  if (follow) args.push('-L', '--max-redirs', '5');
  if (PROXY) args.push('--proxy', PROXY);
  // curl 的 -r 只认 `0-1023`，不认 `bytes=0-1023`（写成后者会发出畸形 Range，被 CDN 回 501）
  if (range) args.push('-r', String(range).replace(/^bytes=/i, ''));
  args.push(url);
  try {
    let status = 0;
    try {
      const out = execFileSync('curl', args, { encoding: 'utf8', timeout: 90000 });
      status = Number(String(out).trim().slice(-3)) || 0;
    } catch (e) {
      // curl 退 22/28 等：响应体/头仍然落盘了，能读就读，读不到就按失败上抛
      const printed = String((e.stdout || '') + (e.stderr || '')).trim();
      const code = /(\d{3})/.exec(printed.split(/\s+/).pop() || '');
      status = code ? Number(code[1]) : 0;
      if (!fs.existsSync(hf)) throw e;
    }
    const rawHead = fs.existsSync(hf) ? fs.readFileSync(hf, 'utf8') : '';
    const blocks = rawHead.split(/\r?\n\r?\n/).filter((s) => /^HTTP\//.test(s.trim()));
    const last = blocks.length ? blocks[blocks.length - 1] : '';
    const headers = {};
    for (const line of last.split(/\r?\n/).slice(1)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const body = fs.existsSync(bf) ? fs.readFileSync(bf) : Buffer.alloc(0);
    return { status, headers, body };
  } finally {
    try { fs.rmSync(hf, { force: true }); } catch (e) { /* 临时文件删不掉不影响结果 */ }
    try { fs.rmSync(bf, { force: true }); } catch (e) { /* 同上 */ }
  }
}

async function get(url, follow, range, hops) {
  if (HAVE_CURL) return curlGet(url, follow, range);
  const depth = hops || 0;
  if (depth > 6) throw new Error('重定向太多次，可能是死循环：' + url);
  const u = new URL(url);
  const headers = { 'User-Agent': 'update-probe', Accept: '*/*' };
  if (range) headers.Range = range;
  let socket = null;
  if (PROXY) {
    try {
      socket = await tunnel(u.hostname, Number(u.port) || 443);
    } catch (e) {
      // 代理拿不到隧道 -> 退回直连，让真正的错误暴露成超时/连接失败，而不是假成功
      socket = null;
    }
  }
  return new Promise((resolve, reject) => {
    const opts = { headers, timeout: 25000 };
    if (socket) opts.createConnection = () => socket;
    const req = https.request(url, opts, (res) => {
      if (follow && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        console.log('   重定向 ' + res.statusCode + ' ' + u.hostname + ' -> ' + new URL(next).hostname);
        if (next === url) {
          // 原地打转：把这一跳当结果返回，交给断言去判 FAIL，别无限递归
          return resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
        }
        return resolve(get(next, follow, range, depth + 1));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function retry(label, fn, tries) {
  let last;
  for (let i = 0; i < (tries || 3); i++) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw new Error(label + ' 失败：' + String((last && (last.code || last.message)) || last));
}

(async () => {
  const REPO = repoFromRemote();
  const argTag = process.argv[2];
  const EXPECT_TAG = (argTag || 'v' + localVersion()).replace(/^v/, 'v');
  const EXPECT_VER = EXPECT_TAG.replace(/^v/, '');
  console.log('仓库: ' + REPO + '   目标版本: ' + EXPECT_TAG);
  console.log('代理: ' + (PROXY || '直连（没读到代理配置）'));
  console.log('网络层: ' + (HAVE_CURL ? 'curl' : 'node https'));

  const results = [];
  const check = (n, ok, extra) => results.push({ n, ok, extra: ok ? '' : JSON.stringify(extra) });
  const base = 'https://github.com/' + REPO;
  const t0 = Date.now();
  const log = (m) => console.log('[' + ((Date.now() - t0) / 1000).toFixed(1) + 's] ' + m);

  // 1) 302 重定向拿最新 tag
  log('1) 取 releases/latest');
  const r1 = await retry('302', () => get(base + '/releases/latest', false));
  const tag = ((r1.headers.location || '').match(/\/tag\/([^/?#]+)/) || [])[1] || '';
  check('302 拿到最新 tag = ' + EXPECT_TAG, r1.status >= 300 && r1.status < 400 && tag === EXPECT_TAG, [r1.status, tag]);

  // 2) latest.yml
  log('2) 下载 latest.yml（tag=' + (tag || '空') + '）');
  const r2 = await retry('latest.yml', () => get(base + '/releases/download/' + tag + '/latest.yml', true));
  check('latest.yml 可下载（200）', r2.status === 200, r2.status);
  const text = r2.body.toString('utf8');
  const ver = /version:\s*(\S+)/.exec(text);
  const url = /url:\s*(\S+)/.exec(text);
  const sha = /sha512:\s*(\S+)/.exec(text);
  const size = /size:\s*(\d+)/.exec(text);
  check('latest.yml 版本 = ' + EXPECT_VER, !!ver && ver[1] === EXPECT_VER, ver && ver[1]);
  check('latest.yml 含安装包条目', !!url && /^test-tool-Setup-[\w.\-]+\.exe$/i.test(url[1]), url && url[1]);
  check('latest.yml 含 sha512', !!sha);

  // 3) 与本地安装包比对
  const localFile = path.join(LOCAL, url ? url[1] : 'missing.exe');
  check('本地安装包存在', fs.existsSync(localFile), localFile);
  if (fs.existsSync(localFile) && sha) {
    const buf = fs.readFileSync(localFile);
    const actual = crypto.createHash('sha512').update(buf).digest('base64');
    check('sha512 与 latest.yml 一致', actual === sha[1], [actual.slice(0, 12), sha[1].slice(0, 12)]);
    if (size) check('size 与最新 yml 一致', buf.length === Number(size[1]), [buf.length, size[1]]);
  }

  // 4) 安装包能下载（只取 1KB）
  log('4) 取安装包前 1KB');
  const r4 = await retry('exe', () =>
    get(base + '/releases/download/' + tag + '/' + (url ? url[1] : 'x.exe'), true, 'bytes=0-1023')
  );
  check('安装包可下载（200/206）', r4.status === 200 || r4.status === 206, r4.status);
  log('断言行' + (results.filter((r) => !r.ok).length ? '有 FAIL' : '全 PASS'));

  console.log('===== 应用内更新链路 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.n + (r.extra ? '  -> ' + r.extra : ''));
  const bad = results.filter((r) => !r.ok).length;
  console.log('\n' + (results.length - bad) + ' passed, ' + bad + ' failed');
  if (bad) {
    console.log('\n排查顺序：先看报错原文。');
    console.log('  · ECONNRESET / ETIMEDOUT  → 网络/代理问题（release-assets.githubusercontent.com 常不可直连）');
    console.log('  · 版本号对不上            → package.json 与 latest.yml 不是同一版，可能是打包后又改了代码');
    console.log('  · sha512 对不上           → 上传的 exe 与 latest.yml 不是同一次构建');
  }
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('探针失败：', String((e && e.message) || e));
  process.exit(1);
});
