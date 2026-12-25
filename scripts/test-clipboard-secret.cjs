/* 敏感剪贴板到期清空：纯逻辑用假定时器 + 假剪贴板真跑（不碰系统剪贴板）。
 * 覆盖到期清理、顺序、设置秒数、新复制取消旧任务、外部改动不误伤、读回失败/换行差异兜底。 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createSecretClipboard, normalizeClipboardText } = require(path.join(__dirname, '..', 'electron', 'clipboard-secret.js'));

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function setup(opts = {}) {
  let board = opts.initial || '';
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  const calls = [];
  const h = {
    crlf: false,
    throwRead: false,
    throwEmpty: false,
    throwClear: false,
    throwSettings: false,
    settings: Object.prototype.hasOwnProperty.call(opts, 'settings') ? opts.settings : { clipboardClearSeconds: 30 }
  };
  h.clipboard = {
    writeText(s) {
      calls.push('write:' + s);
      if (s === '' && h.throwEmpty) throw new Error('write empty failed');
      board = String(s);
    },
    readText() {
      if (h.throwRead) throw new Error('read failed');
      return h.crlf ? board.replace(/\r\n|\r|\n/g, '\r\n') : board;
    },
    clear() {
      calls.push('clear');
      if (h.throwClear) throw new Error('clear failed');
      board = '';
    }
  };
  const setTimer = (fn, ms) => {
    const id = nextId++;
    tasks.set(id, { fn, at: now + ms });
    return id;
  };
  const clearTimer = (id) => { tasks.delete(id); };
  h.secret = createSecretClipboard({
    clipboard: h.clipboard,
    getSettings: () => {
      if (h.throwSettings) throw new Error('settings unavailable');
      return h.settings;
    },
    setTimer,
    clearTimer
  });
  h.advance = async (ms) => {
    const target = now + ms;
    for (;;) {
      let pick = null;
      for (const [id, t] of tasks) {
        if (t.at <= target && (!pick || t.at < pick.t.at || (t.at === pick.t.at && id < pick.id))) pick = { id, t };
      }
      if (!pick) break;
      tasks.delete(pick.id);
      now = pick.t.at;
      pick.t.fn();
      await flush();
    }
    now = target;
  };
  h.calls = calls;
  h.pending = () => tasks.size;
  h.setBoard = (s) => { board = s; };
  Object.defineProperty(h, 'board', { get: () => board });
  h.clearCalls = () => calls.filter((x) => x === 'clear').length;
  return h;
}

(async () => {
// 1. 归一规则只抹平换行
check('换行比较：LF 与 Windows 的 CRLF 视为同一份文本', normalizeClipboardText('line1\nline2') === normalizeClipboardText('line1\r\nline2'));
check('换行比较不改正文：行尾空格仍算不同内容', normalizeClipboardText('secret ') !== normalizeClipboardText('secret'));

// 2. 普通复制不设定时器
{
  const h = setup();
  await h.secret.copy('普通文本', false);
  check('普通复制：写入原文、不设定时器、不清空', h.board === '普通文本' && h.pending() === 0 && await h.advance(60000) === undefined && h.board === '普通文本' && h.clearCalls() === 0);
}

// 3. 默认 30 秒：差 1ms 都还不清，到点才清
{
  const h = setup({ settings: undefined });
  const ret = await h.secret.copy('SuperSecret123', true);
  check('敏感复制默认 30 秒：回执带实际清空秒数、只挂一个定时器、未到期原文仍在', !!ret && ret.ok === true && ret.clearAfterSeconds === 30 && h.pending() === 1 && h.board === 'SuperSecret123' && await h.advance(29999) === undefined && h.board === 'SuperSecret123' && h.pending() === 1, ret);
  await h.advance(1);
  check('到 30 秒：先写空文本再 clear，剪贴板被清空且定时器归零', h.board === '' && h.pending() === 0 && h.clearCalls() === 1 && h.calls.join('|') === 'write:SuperSecret123|write:|clear', h.calls);
}

// 4. 按设置秒数走
{
  const h = setup({ settings: { clipboardClearSeconds: 15 } });
  await h.secret.copy('p15', true);
  await h.advance(14999);
  check('设置 15 秒：14.999 秒时仍保留原文', h.board === 'p15' && h.pending() === 1);
  await h.advance(1);
  check('设置 15 秒：到 15 秒立即清空', h.board === '' && h.pending() === 0 && h.clearCalls() === 1);
}
{
  const h = setup({ settings: { clipboardClearSeconds: '20' } });
  await h.secret.copy('p20', true);
  await h.advance(20000);
  check('设置值是字符串 "20" 时也按 20 秒清空', h.board === '' && h.clearCalls() === 1);
}
{
  const h = setup({ settings: { clipboardClearSeconds: 0 } });
  await h.secret.copy('p0', true);
  await h.advance(120000);
  check('设置为 0（不清空）：不挂定时器，原文保留', h.pending() === 0 && h.board === 'p0' && h.clearCalls() === 0);
}
{
  const h = setup({ settings: { clipboardClearSeconds: -5 } });
  await h.secret.copy('pneg', true);
  await h.advance(120000);
  check('异常负数秒数按不清空处理，不建立立即触发的任务', h.pending() === 0 && h.board === 'pneg');
}
{
  const h = setup();
  h.settings = {};
  await h.secret.copy('pdefault', true);
  await h.advance(29999);
  const still = h.board === 'pdefault';
  await h.advance(1);
  check('设置对象里缺省该键：仍按默认 30 秒保护', still && h.board === '' && h.clearCalls() === 1);
}
{
  const h = setup();
  h.throwSettings = true;
  await h.secret.copy('pthrow', true);
  await h.advance(29999);
  const still = h.board === 'pthrow';
  await h.advance(1);
  check('读取设置抛错：不放弃保护，仍按默认 30 秒清空', still && h.board === '' && h.clearCalls() === 1);
}

// 5. 新复制取消旧任务
{
  const h = setup();
  await h.secret.copy('old-secret', true);
  await h.advance(10000);
  await h.secret.copy('后来的普通内容', false);
  await h.advance(30000);
  check('密码之后又复制了别的内容：旧任务取消，不把新内容清掉', h.board === '后来的普通内容' && h.pending() === 0 && h.clearCalls() === 0 && h.calls.join('|') === 'write:old-secret|write:后来的普通内容');
}
{
  const h = setup();
  await h.secret.copy('secret-A', true);
  await h.advance(10000);
  await h.secret.copy('secret-B', true);
  await h.advance(19999);
  const before = h.board === 'secret-B' && h.pending() === 1;
  await h.advance(1);
  const afterOldDue = h.board === 'secret-B' && h.pending() === 1;
  await h.advance(10000);
  check('连复制两次密码：第一次的到期时间不清第二次；第二次到期才清', before && afterOldDue && h.board === '' && h.pending() === 0 && h.clearCalls() === 1 && h.calls.join('|') === 'write:secret-A|write:secret-B|write:|clear', h.calls);
}
{
  const h = setup();
  await h.secret.copy('same-secret', true);
  await h.advance(20000);
  await h.secret.copy('same-secret', true);
  await h.advance(20000);
  const still = h.board === 'same-secret' && h.pending() === 1;
  await h.advance(10000);
  check('重复复制同一个密码：期限从最近一次复制重新算 30 秒', still && h.board === '' && h.clearCalls() === 1);
}
{
  const h = setup();
  await h.secret.copy('to-cancel', true);
  h.secret.cancel();
  await h.advance(60000);
  check('cancel()：取消待执行的清空任务，内容保持不动', h.pending() === 0 && h.board === 'to-cancel' && h.clearCalls() === 0);
}

// 6. 不误伤用户之后自己复制的内容
{
  const h = setup();
  await h.secret.copy('my-password', true);
  await h.advance(5000);
  h.setBoard('用户从别处复制的新内容');
  await h.advance(25000);
  check('到期前用户从外部复制了别的内容：不清、不调用 clear', h.board === '用户从别处复制的新内容' && h.clearCalls() === 0 && h.pending() === 0);
}

// 7. 兼容与失败兜底
{
  const h = setup();
  h.crlf = true;
  await h.secret.copy('line1\nline2', true);
  await h.advance(30000);
  check('读回文本是 CRLF、原文是 LF：仍认作自己写的密码并清空', h.board === '' && h.clearCalls() === 1);
}
{
  const h = setup();
  h.throwRead = true;
  await h.secret.copy('pwd-read-fail', true);
  await h.advance(30000);
  check('读回失败无法确认归属：按敏感内容处理，照样写空并 clear', h.board === '' && h.clearCalls() === 1 && h.calls.slice(-2).join('|') === 'write:|clear');
}
{
  const h = setup();
  h.throwEmpty = true;
  await h.secret.copy('pwd-empty-fail', true);
  await h.advance(30000);
  check('写空文本失败：不中断，继续调用 clear() 把剪贴板清掉', h.throwEmpty && h.board === '' && h.clearCalls() === 1 && h.calls.slice(-2).join('|') === 'write:|clear', h.calls);
}
{
  const h = setup();
  h.throwClear = true;
  await h.secret.copy('pwd-clear-fail', true);
  await h.advance(30000);
  check('clear() 抛错：前面的「写入空文本」已经生效，剪贴板仍为空', h.board === '' && h.calls.slice(-2).join('|') === 'write:|clear' && h.clearCalls() === 1);
}

// 8. 接线：IPC 真的走这套逻辑
{
  const miscPath = path.join(__dirname, '..', 'electron', 'ipc', 'ipc-misc.js');
  const src = fs.readFileSync(miscPath, 'utf8');
  check('ipc-misc 接线：clipboard:copy 交给 createSecretClipboard，不再手写旧定时器', /createSecretClipboard\s*\(\s*\{\s*clipboard\s*,\s*getSettings\s*\}\s*\)/.test(src) && /handle\('clipboard:copy'[^\n]*secretClipboard\.copy\(\s*text\s*,\s*!!secret\s*\)/.test(src) && !/clipboardTimer\s*=\s*setTimeout/.test(src));
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
  check('preload 仍把 secret 布尔值透传给剪贴板通道', /copy:\s*\(text,\s*secret\)\s*=>\s*invoke\('clipboard:copy',\s*\{\s*text,\s*secret:\s*!!secret\s*\}\)/.test(preloadSrc));
}

let pass = 0;
for (const r of results) {
  if (r.ok) { pass++; console.log('  |   PASS  ' + r.name); }
  else console.log('  |   FAIL  ' + r.name + '  -> ' + r.extra);
}
console.log('\n  |  ' + pass + '/' + results.length + ' passed');
process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
