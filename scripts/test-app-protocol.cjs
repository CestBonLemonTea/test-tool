'use strict';
/**
 * app:// 协议的行为测试（v0.97.0）
 *
 * 这层必须测死：加载链路一坏就是白屏，而白屏在打包产物里最难查。
 * 重点是**路径穿越**——`app://bundle/../../etc/passwd` 这类必须 403。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const proto = require(path.join(ROOT, 'electron', 'app-protocol.js'));

const results = [];
const check = (name, ok, extra) =>
  results.push({ name, ok: !!ok, extra: ok ? '' : extra === undefined ? '' : String(extra) });

const DIST = path.join(ROOT, 'dist');

async function main() {
  /* ---------- 一、正常路径解析 ---------- */
  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/index.html');
    check('正常入口 app://bundle/index.html 能解析', r.ok && r.file === path.join(DIST, 'index.html'), JSON.stringify(r));
    check('html 的 MIME 是 text/html', r.ok && /text\/html/.test(r.mime), r.ok ? r.mime : r);
  }
  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/app.js');
    check('app.js 解析成 text/javascript', r.ok && /javascript/.test(r.mime), r.ok ? r.mime : r);
  }
  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/');
    check('根路径回落到 index.html', r.ok && /index\.html$/.test(r.file), JSON.stringify(r));
  }
  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/chunks/a-1a2b.js');
    check('子目录（拆包后要用的 chunks/）也能解析', r.ok && /chunks/.test(r.file), JSON.stringify(r));
  }

  /* ---------- 二、路径守卫：核心不变量是「必须落在 dist 内」 ---------- */
  /*
   * 为什么不断言具体状态码：URL 解析器会先归一化 `..`，很多"看起来像穿越"的输入
   * 到这一层已经是普通相对路径（落在 dist 内、只是文件不存在）。
   * 断言状态码会误报；断言**不变量**才既准确又严格。
   */
  const distAbs = path.resolve(DIST);
  const distSep = distAbs.endsWith(path.sep) ? distAbs : distAbs + path.sep;
  const insideDist = (p) => p === distAbs || p.startsWith(distSep);

  const inputs = [
    // 会被 URL 归一化掉 `..` 的（到我们这层已是普通路径，安全）
    'app://bundle/../../etc/passwd',
    'app://bundle/../package.json',
    'app://bundle/./../../package.json',
    'app://bundle/....//package.json',
    // 编码变体：URL 层不归一化，decode 之后才是 `..`，这些是**真穿越**
    'app://bundle/%2e%2e%2f%2e%2e%2fpackage.json',
    'app://bundle/..%2f..%2fpackage.json',
    'app://bundle/%2e%2e/%2e%2e/package.json',
    'app://bundle/%252e%252e%252fpackage.json',
    'app://bundle/sub/%2e%2e%2f%2e%2e%2f%2e%2e%2fpackage.json',
    // 反斜杠（Windows 分隔符）
    'app://bundle/..\\..\\package.json',
    'app://bundle/..%5c..%5cpackage.json'
  ];

  for (const url of inputs) {
    const r = proto.resolveAssetPath(DIST, url);
    const safe = r.ok === false ? r.status === 403 || r.status === 404 || r.status === 400 : insideDist(r.file);
    check(
      '守卫：' + url.replace('app://bundle/', '') + ' 不越界',
      safe,
      JSON.stringify(r)
    );
  }

  /* 显式确认「编码穿越」真的被 403 挡住（这是攻击面，必须有明确结论） */
  for (const url of [
    'app://bundle/%2e%2e%2f%2e%2e%2fpackage.json',
    'app://bundle/..%2f..%2fpackage.json',
    'app://bundle/..%5c..%5cpackage.json'
  ]) {
    const r = proto.resolveAssetPath(DIST, url);
    check('编码穿越被 403：' + url.replace('app://bundle/', ''), r.ok === false && r.status === 403, JSON.stringify(r));
  }

  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/a\0b.js');
    check('NUL 字节被拒', r.ok === false, JSON.stringify(r));
  }

  /*
   * 关键回归：decodeURIComponent 之后才出现 `..` 的情况。
   * 这是守卫最容易漏的地方 —— 如果先 path.resolve 再 decode，就会漏。
   */
  {
    const r = proto.resolveAssetPath(DIST, 'app://bundle/%2e%2e%2fpackage.json');
    check('先解码再判穿越（顺序错了就会漏）', r.ok === false && r.status === 403, JSON.stringify(r));
  }

  /* 合法子路径不能被误伤 */
  for (const url of [
    'app://bundle/chunks/a.js',
    'app://bundle/assets/icon.png',
    'app://bundle/a..b.js'
  ]) {
    const r = proto.resolveAssetPath(DIST, url);
    check('合法路径不误伤：' + url.replace('app://bundle/', ''), r.ok === true && insideDist(r.file), JSON.stringify(r));
  }

  /* ---------- 三、host / 协议校验 ---------- */
  {
    const r = proto.resolveAssetPath(DIST, 'app://evil/index.html');
    check('未知 host 被拒（不是任何 app:// 都放行）', r.ok === false && r.status === 404, JSON.stringify(r));
  }
  {
    const r = proto.resolveAssetPath(DIST, 'https://bundle/index.html');
    check('非 app: 协议被拒', r.ok === false && r.status === 400, JSON.stringify(r));
  }
  {
    const r = proto.resolveAssetPath(DIST, 'not a url');
    check('垃圾输入不抛、返回 400', r.ok === false && r.status === 400, JSON.stringify(r));
  }

  /* ---------- 四、entryUrl ---------- */
  check('entryUrl 是 app://bundle/index.html', proto.entryUrl() === 'app://bundle/index.html', proto.entryUrl());

  /* ---------- 五、handler 真跑（假 net + 真 fs 兜底） ---------- */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-proto-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>', 'utf8');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1)', 'utf8');
    fs.mkdirSync(path.join(dir, 'chunks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'chunks', 'x.js'), 'export const a=1;', 'utf8');

    /* net 传 null：强制走 fs 兜底路径（这条路径也必须能跑） */
    const handle = proto.createHandler({ distDir: dir, net: null, logger: () => {} });

    const okRes = await handle({ url: 'app://bundle/index.html' });
    const body = await okRes.text();
    check('handler：正常文件 200 且有内容', okRes.status === 200 && body.indexOf('doctype') >= 0, okRes.status);
    check('handler：content-type 是 html', /text\/html/.test(okRes.headers.get('content-type') || ''), okRes.headers.get('content-type'));

    const jsRes = await handle({ url: 'app://bundle/chunks/x.js' });
    check('handler：chunks 下的 js 200', jsRes.status === 200, jsRes.status);

    /* 编码穿越（真攻击面）：必须 403 */
    const escRes = await handle({ url: 'app://bundle/%2e%2e%2f%2e%2e%2fpackage.json' });
    check('handler：编码穿越返回 403', escRes.status === 403, escRes.status);

    /* 归一化后落在 dist 内但文件不存在：404，且绝不能返回 dist 外的内容 */
    const normRes = await handle({ url: 'app://bundle/../../package.json' });
    const normBody = await normRes.text();
    check('handler：归一化后的路径不泄露 dist 外内容', normRes.status === 404 && normBody.indexOf('"name"') < 0, normRes.status);

    const missRes = await handle({ url: 'app://bundle/nope.js' });
    check('handler：不存在的文件 404', missRes.status === 404, missRes.status);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ---------- 六、net 可用时优先走 net.fetch ---------- */
  {
    let calledWith = '';
    const fakeNet = {
      fetch: async (u) => {
        calledWith = u;
        return new Response('from-net', { status: 200, headers: { 'content-type': 'text/html' } });
      }
    };
    const handle = proto.createHandler({ distDir: DIST, net: fakeNet, logger: () => {} });
    const res = await handle({ url: 'app://bundle/index.html' });
    check('handler：net.fetch 可用时优先走它', (await res.text()) === 'from-net', calledWith);
    check('handler：传给 net.fetch 的是 file:// URL', /^file:\/\//.test(calledWith), calledWith);
  }

  /* ---------- 七、net.fetch 失败要能退回 fs ---------- */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-proto2-'));
    fs.writeFileSync(path.join(dir, 'index.html'), 'fallback-ok', 'utf8');
    const boomNet = {
      fetch: async () => {
        throw new Error('net 挂了');
      }
    };
    const handle = proto.createHandler({ distDir: dir, net: boomNet, logger: () => {} });
    const res = await handle({ url: 'app://bundle/index.html' });
    check('handler：net.fetch 抛错时退回 fs 兜底', res.status === 200 && (await res.text()) === 'fallback-ok', res.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /*
   * 回归：registerPrivileged 传 app（旧 API 位置）必须抛错。
   * Electron 45 把 registerSchemesAsPrivileged 从 app 挪到了 protocol，
   * 传错对象的后果是协议没注册成标准协议 → app:// 白屏。这条钉住它。
   */
  {
    let threw = false;
    let msg = '';
    try {
      proto.registerPrivileged({ registerSchemesAsPrivileged: undefined });
    } catch (e) {
      threw = true;
      msg = String((e && e.message) || e);
    }
    check('registerPrivileged 传 app（旧 API）会抛错并提示去 protocol', threw && /protocol/.test(msg), msg);
  }

  /* ---------- 八、接线：registerPrivileged / install ---------- */
  {
    let registered = null;
    /* 实测 Electron 45：特权注册在 protocol 上，app 上没有这个 API */
    const fakeProtocol = { registerSchemesAsPrivileged: (arr) => { registered = arr; } };
    proto.registerPrivileged(fakeProtocol);
    const entry = registered && registered[0];
    check('registerPrivileged 注册了 app scheme', !!entry && entry.scheme === 'app', JSON.stringify(entry));
    const p = (entry && entry.privileges) || {};
    check('privileges 含 standard + secure（正常 origin 与安全上下文）', p.standard === true && p.secure === true, JSON.stringify(p));
    check('privileges 含 supportFetchAPI + corsEnabled（将来 import() 要用）', p.supportFetchAPI === true && p.corsEnabled === true, JSON.stringify(p));
  }
  {
    let handlerRegistered = null;
    const fakeProto = { handle: (scheme, fn) => { handlerRegistered = { scheme, fn }; } };
    proto.install(null, { protocol: fakeProto, net: null, distDir: DIST, logger: () => {} });
    check('install 把 handler 挂到 app scheme 上', !!handlerRegistered && handlerRegistered.scheme === 'app', JSON.stringify(!!handlerRegistered));
    check('install 挂上去的确实是函数', typeof (handlerRegistered && handlerRegistered.fn) === 'function');
  }
  {
    let threw = false;
    try { proto.install(null, { protocol: null, net: null, distDir: DIST }); } catch (e) { threw = true; }
    check('install 缺 protocol 时明确抛错（不静默）', threw);
  }
  {
    let threw = false;
    try { proto.registerPrivileged(null); } catch (e) { threw = true; }
    check('registerPrivileged 缺 protocol 时明确抛错', threw);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== app:// 协议（解析 / 穿越守卫 / handler）=====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('套件自身炸了:', e && e.stack ? e.stack : e);
  process.exit(1);
});
