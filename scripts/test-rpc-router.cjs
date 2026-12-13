'use strict';
/**
 * 路由器行为测试（v0.93.0）
 *
 * 这里真跑 createRouter：造一个假 ipcMain，注册方法，然后
 *   · 走老通道（register 出来的 handler）
 *   · 走 rpc:invoke 外壳
 * 两条路径都必须：正常返回原样、抛错带 [CODE]、LOCKED 原样、观测记录 +1。
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const guard = require(path.join(ROOT, 'electron', 'ipc-guard.js'));
const { createRouter } = require(path.join(ROOT, 'electron', 'ipc', 'rpc.js'));

const results = [];
const check = (name, ok, extra) =>
  results.push({ name, ok: !!ok, extra: ok ? '' : extra === undefined ? '' : String(extra) });

async function main() {
  const handlers = new Map();
  const fakeIpc = { handle: (ch, fn) => handlers.set(ch, fn) };
  let locked = false;

  const router = createRouter({
    ipcMain: fakeIpc,
    createHandle: guard.createHandle,
    needsUnlock: guard.needsUnlock,
    assertUnlocked: () => {
      if (locked) throw Object.assign(new Error('已锁定'), { code: 'LOCKED' });
    }
  });

  /* 注册三种方法 */
  router.route('demo:ok', async (e, payload) => ({ ok: true, echo: payload }), { ipc: true });
  router.route('demo:boom', async () => {
    throw Object.assign(new Error('读文件失败'), { code: 'ENOENT' });
  }, { ipc: true });
  router.route('demo:bare', async () => {
    throw new Error('纯文本错误');
  }, { ipc: true });
  router.route('app:init', async () => ({ ok: true, version: 'x' }), { ipc: true }); // 白名单通道
  router.route('rpc:invoke', async (e, p) => router.invoke(e, p), { ipc: true });
  router.route('debug:ipcStats', async () => ({ ok: true, stats: router.snapshot() }), { ipc: true });

  /* ---------- 零、收敛语义：默认只登记方法、不注册通道 ---------- */
  router.route('probe:noChannel', async () => ({ ok: true }));
  check('默认不注册 IPC 通道（只有 { ipc: true } 才注册）', !handlers.has('probe:noChannel'), [...handlers.keys()].join(','));
  check('rpc:invoke 是唯一显式注册的通道之一', handlers.has('rpc:invoke'), [...handlers.keys()].join(','));

  /* ---------- 一、老通道照旧可用 ---------- */
  {
    const r = await handlers.get('demo:ok')(null, 'hi');
    check('老通道：正常返回原样（不包壳）', r && r.ok === true && r.echo === 'hi', JSON.stringify(r));
  }
  {
    let msg = '';
    let code = '';
    try {
      await handlers.get('demo:boom')(null);
    } catch (e) {
      msg = e.message;
      code = e.code;
    }
    check('老通道：抛错带 [CODE] 前缀', /^\[ENOENT\]/.test(msg), msg);
    check('老通道：err.code 保留', code === 'ENOENT', code);
  }

  /* ---------- 二、rpc:invoke 分发 ---------- */
  {
    const r = await handlers.get('rpc:invoke')(null, { method: 'demo:ok', payload: 42 });
    check('rpc：能按方法名分发并透传 payload', r && r.echo === 42, JSON.stringify(r));
  }
  {
    let code = '';
    try {
      await handlers.get('rpc:invoke')(null, { method: 'nope:nothing' });
    } catch (e) {
      code = e.code;
    }
    check('rpc：未知方法 → NO_SUCH_METHOD（不是静默 undefined）', code === 'NO_SUCH_METHOD', code);
  }
  {
    let code = '';
    try {
      await handlers.get('rpc:invoke')(null, { method: 'demo:bare' });
    } catch (e) {
      code = e.code;
    }
    check('rpc：裸错兜底成 IPC_FAILED', code === 'IPC_FAILED', code);
  }

  /* ---------- 三、解锁门禁按目标方法判定（不能借外壳绕过） ---------- */
  {
    locked = true;
    let blocked = false;
    try {
      await handlers.get('rpc:invoke')(null, { method: 'demo:ok' });
    } catch (e) {
      blocked = e.code === 'LOCKED';
    }
    check('rpc：锁定态调普通方法 → LOCKED', blocked, 'not blocked');

    const okInit = await handlers.get('rpc:invoke')(null, { method: 'app:init' });
    check('rpc：锁定态仍可调白名单方法（app:init）', okInit && okInit.ok === true, JSON.stringify(okInit));
    locked = false;
  }

  /* ---------- 四、观测 ---------- */
  {
    const snap = router.snapshot();
    check('观测：方法数 = 已登记数（含 probe 那条）', snap.methods === 7, snap.methods);
    check('观测：样本数 = 调用次数（含失败）', snap.samples >= 7, snap.samples);
    check('观测：最慢列表有内容', Array.isArray(snap.slowest) && snap.slowest.length > 0, JSON.stringify(snap.slowest).slice(0, 60));
    check('观测：聚合里能看出失败次数', Array.isArray(snap.aggregated) && snap.aggregated.some((x) => x.failed > 0), JSON.stringify(snap.aggregated).slice(0, 80));
    const stat = await handlers.get('debug:ipcStats')(null);
    check('debug:ipcStats 能拿到快照', stat && stat.ok === true && !!stat.stats, JSON.stringify(stat).slice(0, 60));
  }

  /* ---------- 五、登记表防重 ---------- */
  {
    let threw = false;
    try {
      router.route('demo:ok', /* 显式要通道 */ async () => ({}));
    } catch (e) {
      threw = /重复登记/.test(String(e && e.message));
    }
    check('同一通道重复登记 → 直接抛（防止后者静默覆盖）', threw);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 领域路由（rpc:invoke / 观测 / 门禁）=====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('套件自身炸了:', e && e.stack ? e.stack : e);
  process.exit(1);
});
