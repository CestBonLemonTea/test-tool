'use strict';
/**
 * 领域路由（v0.93.0，评审 P2「143 通道收敛」的第一层）
 *
 * 问题：144 个通道平铺在 19 个域文件里，preload 里也是平铺的 144 个函数。
 * 每加一个能力要改三处（域模块 + preload + 渲染层），而 19 个域里其实有大量同构动作
 * （挑目录、台账 CRUD、开关设置）。
 *
 * 这一层做三件事，**不动任何域模块**：
 *   1. 每个 `handle(channel, fn)` 除了照旧注册同名通道（preload 完全不用改），
 *      还把它登记进一张 methods 表；
 *   2. 新增一个 `rpc:invoke` 通道：`{ method, payload }` → 走同一张表分发，
 *      统一做解锁门禁 + 错误整形 + 耗时记录。新功能走它，preload 不再跟着长；
 *   3. 环形缓冲记录每次调用 { channel, ms, ok, code } —— 排查「哪个通道慢」时不用再加日志。
 *
 * 为什么不直接把 144 个通道改名：preload 与渲染层全在用它，改名等于一次断代。
 * 老通道保留为薄封装（就是这里注册的那个），新功能走 rpc:invoke，跨两个版本再下线旧的。
 */
const { toIpcError } = require('./ipc-errors');

/** 观测环形缓冲上限：够看最近一屏调用，又不会吃内存 */
const MAX_STATS = 2000;

/**
 * 最后一个创建出来的 router（诊断/测试用）。
 *
 * 为什么要有它：收敛之后 IPC 表面只剩 rpc:invoke 一条，
 * 而测试要验「某个能力到底注册没注册」——只能问方法表，不能再数通道。
 */
let lastRouter = null;

/** 取当前已注册的方法名（没建过 router 就返回空数组） */
function getRegisteredMethods() {
  /*
   * 优先读 globalThis 上那份：测试为了 stub electron 会清模块缓存，
   * 于是 rpc.js 可能有两个实例，只读模块级变量会拿到空表（实测）。
   */
  const shared = globalThis.__DSH_IPC_METHODS;
  if (Array.isArray(shared) && shared.length) return shared.slice();
  return lastRouter ? [...lastRouter.methods.keys()] : [];
}

/** 把方法表同步到 globalThis（诊断用，跨模块实例可读） */
function publishMethods(api) {
  try {
    globalThis.__DSH_IPC_METHODS = [...api.methods.keys()];
  } catch (e) {
    /* 只读环境就算了 */
  }
}

function createRouter(deps) {
  const { createHandle, needsUnlock, assertUnlocked } = deps || {};
  if (typeof createHandle !== 'function') throw new Error('createRouter 需要 createHandle');
  if (typeof needsUnlock !== 'function') throw new Error('createRouter 需要 needsUnlock');

  /** channel → { fn, domain } */
  const methods = new Map();
  const stats = [];

  /* 老通道的注册入口（与原 ipcGuard.createHandle 行为完全一致：锁定门禁 + 错误整形） */
  const register = createHandle({ ipcMain: deps.ipcMain, assertUnlocked });

  const record = (channel, ms, ok, code) => {
    stats.push({ channel, ms, ok, code: code || '' });
    if (stats.length > MAX_STATS) stats.shift();
  };

  /**
   * 注册一个方法 = 注册同名老通道 + 记进表。
   * @param {string} channel 形如 'records:list'
   * @param {Function} fn handler
   * @param {{ ipc?: boolean }} [opts] 缺省 = 只登记进 methods 表、**不**注册独立 IPC 通道；
   *   传 `{ ipc: true }` 才注册（v0.94.0 收敛后只有 rpc:invoke 走这条）
   */
  function route(channel, fn, opts) {
    if (!channel || typeof fn !== 'function') throw new Error('route(channel, fn) 参数不合法：' + String(channel));
    if (methods.has(channel)) throw new Error('方法重复登记：' + channel);
    const domain = String(channel).split(':')[0];
    methods.set(channel, { fn, domain });

    /*
     * v0.94.0：默认**不再为每个方法注册一条 IPC 通道** —— 全仓只留 rpc:invoke 一条。
     * opts.ipc === true 才注册（rpc:invoke 自己需要）。
     * DSH_LEGACY_CHANNELS=1 可退回老行为（每条通道都注册），用于回滚排障。
     */
    const legacy = String(process.env.DSH_LEGACY_CHANNELS || '') === '1';
    if (!legacy && !(opts && opts.ipc)) return channel;

    /*
     * 老通道：外面再包一层计时。注意**不能**改变原有语义 ——
     * register 已经做了「锁定门禁 + LOCKED 原样抛 + 其余整形」，这里只观测不干预。
     */
    register(channel, async (event, ...args) => {
      const started = Date.now();
      try {
        const out = await fn(event, ...args);
        record(channel, Date.now() - started, true, '');
        return out;
      } catch (err) {
        record(channel, Date.now() - started, false, (err && err.code) || 'IPC_FAILED');
        throw err;
      }
    });
  }

  /**
   * 统一分发（rpc:invoke 的实现）。
   *
   * 解锁门禁按**目标方法**判定，而不是按 'rpc:invoke' 这个外壳 ——
   * 否则要么整条 rpc 被锁死，要么能借它绕过门禁（那才是安全缺口）。
   */
  async function invoke(event, payload) {
    const input = payload || {};
    const method = String(input.method || '');
    const target = methods.get(method);
    if (!target) {
      throw toIpcError(Object.assign(new Error('没有这个方法：' + method), { code: 'NO_SUCH_METHOD' }), 'NO_SUCH_METHOD');
    }
    if (needsUnlock(method)) assertUnlocked();
    const started = Date.now();
    try {
      const out = await target.fn(event, input.payload);
      record('rpc:' + method, Date.now() - started, true, '');
      return out;
    } catch (err) {
      record('rpc:' + method, Date.now() - started, false, (err && err.code) || 'IPC_FAILED');
      if (err && err.code === 'LOCKED') throw err;
      throw toIpcError(err, 'IPC_FAILED');
    }
  }

  /** 观测快照：总数 / 失败数 / 最慢的 10 个 / 方法数 */
  function snapshot() {
    const slowest = stats
      .slice()
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((x) => ({ channel: x.channel, ms: x.ms, ok: x.ok, code: x.code }));
    const byChannel = new Map();
    for (const s of stats) {
      const cur = byChannel.get(s.channel) || { count: 0, failed: 0, totalMs: 0, maxMs: 0 };
      cur.count += 1;
      if (!s.ok) cur.failed += 1;
      cur.totalMs += s.ms;
      cur.maxMs = Math.max(cur.maxMs, s.ms);
      byChannel.set(s.channel, cur);
    }
    const aggregated = [...byChannel.entries()]
      .map(([channel, v]) => ({
        channel,
        count: v.count,
        failed: v.failed,
        avgMs: Math.round(v.totalMs / Math.max(1, v.count)),
        maxMs: v.maxMs
      }))
      .sort((a, b) => b.maxMs - a.maxMs)
      .slice(0, 20);
    return { methods: methods.size, samples: stats.length, slowest, aggregated };
  }

  const api = { route, invoke, snapshot, methods, stats };
  lastRouter = api;
  publishMethods(api);
  return api;
}

/** 诊断用：拿最后一个 router（测试里要对比某个方法的函数本体） */
function __routerOf() {
  return lastRouter;
}

module.exports = { createRouter, MAX_STATS, getRegisteredMethods, publishMethods, __routerOf };
