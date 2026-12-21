'use strict';
/**
 * 发版到 GitHub Releases —— 唯一入口。
 *
 * 用法：
 *   node scripts/release.cjs --check    只做本地预检（不发），确认附件齐、说明在
 *   node scripts/release.cjs --verify   只查线上现状（这个 tag 有没有发、发了什么）
 *   node scripts/release.cjs            真发：建/复用 release + 上传 3 个附件
 *                                       + 成功后自动清理 release/ 旧产物（只保留最新一版）
 *
 * 版本号从 package.json 读，**不在这里写死**。
 * 发布说明从 scripts/release-notes/v<version>.md 读，那是给人看的文案，
 * 不该埋在代码里（以前写死在 _scratch 的一次性脚本中，目录一清就没了）。
 *
 * 说明文件里可以放占位符 {{ASSETS_TABLE}}，脚本会替换成真实的附件名与大小 ——
 * 附件名带版本号，手抄必然漂。
 *
 * 前提（跨会话也成立）：
 *   · 已跑过 scripts\pack.ps1，release\ 里有安装包与 latest.yml
 *   · 已跑过 npm run package:docs，release\ 里有文档包
 *   · 改动已 commit 并 push —— 否则 tag 会指向旧 commit，源码包和安装包不是一份代码
 *   · 本机 git 凭据里存有 github.com 的 token（git credential fill 能取到）
 *
 * 发版成功后自动清理（2026-12-21 用户定的硬规矩，v1.12.0 起）：
 *   3 个附件全部上传 OK 后，自动调用 clean-release.cjs 的 cleanRelease({ root: ROOT, keep: VERSION })：
 *   只保留当前版本的安装包 / blockmap / 文档包 / latest.yml / builder-debug.yml + 最新一份 pack-*.log，
 *   删掉旧版本产物、旧日志与 win-unpacked/。--check / --verify / --note 与上传失败时不清理。
 *   清理失败不会把已发布的 release 说成没发，但会以非 0 退出并提示手动重跑 clean-release.cjs。
 *   win-unpacked/ 里被占用删不掉的文件（实测 DSH 宿主会拿着 resources/app.asar）只警告、不判失败，
 *   其余能删的全删；占用进程退出后再跑 npm run clean:release 即可清干净。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const { cleanRelease } = require('./clean-release.cjs');

const REPO = 'CestBonLemonTea/test-tool';
const ROOT = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT, 'release');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const TAG = 'v' + VERSION;

const INSTALLER = 'test-tool-Setup-' + VERSION + '-x64.exe';
const DOCS = 'test-tool-docs-' + VERSION + '.zip';
const ASSETS = [
  { file: path.join(RELEASE_DIR, INSTALLER), required: true },
  { file: path.join(RELEASE_DIR, 'latest.yml'), required: true },
  { file: path.join(RELEASE_DIR, DOCS), required: false, note: 'npm run package:docs 生成' }
];

const mode = process.argv.includes('--check')
  ? 'check'
  : process.argv.includes('--verify')
    ? 'verify'
    : process.argv.includes('--note')
      ? 'note'
      : 'publish';

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return (Math.round((bytes / 1024 / 1024) * 10) / 10).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

/**
 * 本地有没有未推送的提交（v0.76.0）。
 *
 * 为什么必须拦：GitHub 建 tag 时指向**远端 HEAD**。本地有没推的提交时，
 * tag 会指向旧代码 —— 线上源码包和安装包不是同一份，而这件事从 Release 页面
 * 上完全看不出来。
 *
 * 真实事故（v0.75.0 发版时）：`git status` 显示 ahead 2，是我自己多看了一眼
 * 才发现的。这种「靠人记得看」的检查不该存在。
 *
 * 为什么不用 `git status` 的文本：那是给人看的，格式会随 git 版本变。
 * 用 `git rev-list --count @{u}..HEAD` 拿数字，稳定。
 *
 * @returns {{ ok: boolean, ahead?: number, message: string }}
 */
function checkUnpushed() {
  const git = (args) =>
    execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  /* 1. 有没有上游分支（新分支还没 push 过时没有） */
  let upstream = '';
  try {
    upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  } catch (e) {
    return {
      ok: false,
      message:
        '当前分支没有上游分支（还没 push 过）。\n' +
        '  发版前必须先推送：git push -u origin <分支>\n' +
        '  否则 GitHub 上的 tag 会指向旧代码，线上源码包和安装包不是同一份。'
    };
  }

  /* 2. 领先几个提交 */
  let ahead = 0;
  try {
    ahead = Number(git(['rev-list', '--count', '@{u}..HEAD'])) || 0;
  } catch (e) {
    return { ok: false, message: '查未推送提交失败：' + String((e && e.message) || e).slice(0, 200) };
  }

  if (ahead > 0) {
    let list = '';
    try {
      list = git(['log', '--oneline', '@{u}..HEAD']);
    } catch (e) {
      /* 拿不到明细不影响拦截 */
    }
    return {
      ok: false,
      ahead,
      message:
        '本地有 ' + ahead + ' 个提交没推送（相对 ' + upstream + '）：\n' +
        (list ? list.split('\n').map((l) => '    ' + l).join('\n') + '\n' : '') +
        '  发版前必须先推送：git push\n' +
        '  否则 GitHub 上的 tag 会指向旧代码，线上源码包和安装包不是同一份。'
    };
  }

  return { ok: true, ahead: 0, message: '' };
}

/** git credential 里取 token（前提：本机 push 过，凭据管理器里有） */
function gitToken() {
  let out;
  try {
    out = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT,
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (e) {
    return null;
  }
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('password=')) return line.slice('password='.length);
  }
  return null;
}

function api(token, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        hostname: 'api.github.com',
        path: urlPath,
        method,
        headers: Object.assign(
          {
            Authorization: 'token ' + token,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'test-tool-release'
          },
          data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
        )
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(b);
          } catch (e) {
            parsed = b;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function uploadAsset(token, uploadUrl, file) {
  const buf = fs.readFileSync(file);
  const url = new URL(uploadUrl + '?name=' + encodeURIComponent(path.basename(file)));
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          Authorization: 'token ' + token,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'test-tool-release',
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length
        }
      },
      (r) => {
        let b = '';
        r.on('data', (c) => (b += c));
        r.on('end', () => resolve({ status: r.statusCode, body: b, bytes: buf.length }));
      }
    );
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
}

/** 附件表由脚本生成：名字里带版本号，手抄一定漂 */
function assetsTable() {
  const rows = ['| 文件 | 大小 | 说明 |', '|---|---|---|'];
  for (const a of ASSETS) {
    if (!fs.existsSync(a.file)) continue;
    const size = fmtSize(fs.statSync(a.file).size);
    const name = path.basename(a.file);
    let desc = '文档包';
    if (name === 'latest.yml') desc = '应用内更新用（含安装包 sha512），**别删**';
    else if (name === INSTALLER) desc = '**主下载**：安装向导，可选安装路径';
    rows.push('| ' + (name === INSTALLER ? '**' + name + '**' : name) + ' | ' + size + ' | ' + desc + ' |');
  }
  return rows.join('\n');
}

function noteBody() {
  const noteFile = path.join(ROOT, 'scripts', 'release-notes', TAG + '.md');
  if (!fs.existsSync(noteFile)) {
    console.error('缺发布说明：' + noteFile);
    console.error('  发版文案是给人看的，必须单独写一份。最小内容：');
    console.error('    ## ' + TAG + '\n\n    （这一版改了什么、升级要注意什么）\n\n    ### 下载\n\n    {{ASSETS_TABLE}}');
    return null;
  }
  const raw = fs.readFileSync(noteFile, 'utf8');
  return raw.indexOf('{{ASSETS_TABLE}}') >= 0 ? raw.replace('{{ASSETS_TABLE}}', assetsTable()) : raw;
}

async function main() {
  console.log('版本: ' + VERSION + '   tag: ' + TAG);

  /* ---- 只看渲染后的正文（发版前过一遍）---- */
  if (mode === 'note') {
    const body = noteBody();
    if (body === null) return 2;
    console.log('\n-------- 以下是会写进 release 的正文 --------\n');
    console.log(body);
    return 0;
  }

  /* ---- 本地预检：附件齐不齐 —— 缺了就别去 GitHub 上留半成品 ---- */
  const missing = ASSETS.filter((a) => a.required && !fs.existsSync(a.file));
  const optionalMissing = ASSETS.filter((a) => !a.required && !fs.existsSync(a.file));
  for (const a of ASSETS) {
    const ok = fs.existsSync(a.file);
    console.log('  ' + (ok ? '[有] ' : '[缺] ') + path.basename(a.file) + (ok ? '  ' + fmtSize(fs.statSync(a.file).size) : ''));
  }
  for (const a of optionalMissing) {
    console.log('  提示：' + path.basename(a.file) + ' 缺失，' + (a.note || '可选'));
  }
  if (missing.length) {
    console.error('\n必需附件缺失，先跑 scripts\\pack.ps1。');
    return 2;
  }

  /*
   * ---- 本地有未推送的提交 → 拒绝发版（v0.76.0）----
   *
   * 为什么必须拦：GitHub 建 tag 时指向的是**远端 HEAD**。
   * 本地有没推的提交时，tag 会指向旧代码 —— 线上源码包和安装包不是同一份，
   * 而这件事从 Release 页面上完全看不出来。
   */
  const pushCheck = checkUnpushed();
  if (!pushCheck.ok) {
    console.error('\n' + pushCheck.message);
    return 2;
  }
  console.log('  [ok] 本地提交都已推送（tag 会指向新代码）');

  const token = gitToken();
  if (!token) {
    console.error('\n取不到 GitHub token（git credential fill 失败）。');
    console.error('  前提：本机 push 过这个仓库，凭据管理器里有 github.com 的凭据。');
    return 2;
  }

  const existing = await api(token, 'GET', '/repos/' + REPO + '/releases/tags/' + TAG);

  if (mode === 'verify') {
    if (existing.status !== 200) {
      console.log('\n线上还没有 ' + TAG + '（HTTP ' + existing.status + '）');
      return 1;
    }
    const r = existing.body;
    console.log('\n' + TAG + '：draft=' + r.draft + ' prerelease=' + r.prerelease + ' 发布于 ' + r.published_at);
    console.log('附件 ' + r.assets.length + ' 个：');
    for (const a of r.assets) console.log('  - ' + a.name + '  ' + fmtSize(a.size) + '  state=' + a.state);
    console.log('页面: ' + r.html_url);
    return 0;
  }

  const body = noteBody();
  if (body === null) return 2;

  if (mode === 'check') {
    if (existing.status === 200) {
      console.log('\n线上已存在 ' + TAG + '：' + existing.body.html_url + '（重复发布会走复用/409）');
    } else if (existing.status === 404) {
      console.log('\n线上还没有 ' + TAG + '，可以发。');
    } else {
      console.log('\n查线上状态失败 HTTP ' + existing.status + '：' + String(JSON.stringify(existing.body)).slice(0, 200));
    }
    console.log('预检通过（--check 不发任何东西）。');
    return 0;
  }

  /* ---- 真发 ---- */
  let rel;
  if (existing.status === 200) {
    console.log('\nRelease 已存在，复用: ' + existing.body.html_url);
    rel = existing.body;
  } else if (existing.status === 404) {
    const created = await api(token, 'POST', '/repos/' + REPO + '/releases', {
      tag_name: TAG,
      name: TAG,
      body,
      draft: false,
      prerelease: false
    });
    if (created.status !== 201) {
      console.error('创建失败 HTTP ' + created.status + '：' + String(JSON.stringify(created.body)).slice(0, 300));
      return 1;
    }
    rel = created.body;
    console.log('创建成功: ' + rel.html_url);
  } else {
    console.error('查询 Release 失败 HTTP ' + existing.status);
    return 1;
  }

  const uploadUrl = String(rel.upload_url || '').replace('{?name,label}', '');
  if (!uploadUrl) {
    console.error('返回体里没有 upload_url，放弃上传');
    return 1;
  }

  let failed = 0;
  for (const a of ASSETS) {
    if (!fs.existsSync(a.file)) continue;
    /* 409 = 同名附件已存在（重跑脚本的正常情况），不算失败 */
    const res = await uploadAsset(token, uploadUrl, a.file);
    const ok = res.status === 201 || res.status === 409;
    console.log('  ' + (ok ? '上传 OK  ' : '上传失败 ') + path.basename(a.file) + '  (' + res.status + ', ' + fmtSize(res.bytes) + ')');
    if (!ok) {
      failed += 1;
      console.error('    ' + String(res.body).slice(0, 200));
    }
  }

  console.log('\n完成: ' + rel.html_url);
  console.log('自查: node scripts/release.cjs --verify');
  if (failed) {
    console.error('\n有 ' + failed + ' 个附件上传失败：本次不清理 release/ 旧产物（保留现场，修好后重跑）。');
    return 1;
  }

  /*
   * ---- 发版成功后自动清理旧产物（只保留最新一版）----
   * 2026-12-21 用户定的硬规矩：以前写在接续指南里靠人记，换对话就忘；现在由发版入口强制执行。
   * 只有真发且 3 个附件都上传 OK 才走到这里；--check / --verify / --note 与失败路径都不清理。
   */
  console.log('\n---- 发版后清理 release/ 旧产物（只保留最新一版 ' + VERSION + '）----');
  const cleaned = cleanRelease({ root: ROOT, keep: VERSION });
  if (!cleaned.ok) {
    console.error('\n发布已成功，但清理旧产物失败：' + (cleaned.error || '未知原因'));
    console.error('  修好后手动重跑：node scripts/clean-release.cjs --dry-run 看清单，再去掉 --dry-run 真删');
    return 1;
  }
  if (cleaned.warnings && cleaned.warnings.length) {
    console.warn('\n清理完成，但有 ' + cleaned.warnings.length + ' 项被占用未删（不影响本次发布）：');
    for (const w of cleaned.warnings) console.warn('  ! ' + w);
    return 0;
  }
  console.log('清理完成：release/ 只保留 ' + VERSION + ' 的安装包 / blockmap / 文档包 / latest.yml / builder-debug.yml + 最新一份打包日志；win-unpacked/ 已删。');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error('异常: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
