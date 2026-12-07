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
 * 报错原文里能看出来（ETIMEDOUT / ECONNRESET）。脚本本身不走代理，请先确认能联网。
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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

function get(url, follow, range) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'update-probe' };
    if (range) headers.Range = range;
    const req = https.request(url, { headers, timeout: 25000 }, (res) => {
      if (follow && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(res.headers.location, follow, range));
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

  const results = [];
  const check = (n, ok, extra) => results.push({ n, ok, extra: ok ? '' : JSON.stringify(extra) });
  const base = 'https://github.com/' + REPO;

  // 1) 302 重定向拿最新 tag
  const r1 = await retry('302', () => get(base + '/releases/latest', false));
  const tag = ((r1.headers.location || '').match(/\/tag\/([^/?#]+)/) || [])[1] || '';
  check('302 拿到最新 tag = ' + EXPECT_TAG, r1.status >= 300 && r1.status < 400 && tag === EXPECT_TAG, [r1.status, tag]);

  // 2) latest.yml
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
  const r4 = await retry('exe', () =>
    get(base + '/releases/download/' + tag + '/' + (url ? url[1] : 'x.exe'), true, 'bytes=0-1023')
  );
  check('安装包可下载（200/206）', r4.status === 200 || r4.status === 206, r4.status);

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
