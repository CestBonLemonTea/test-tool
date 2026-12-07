/**
 * 压测场景预设（v0.76.3）。
 *
 * 为什么要有这个文件：
 *   场景要同时被三处用到 —— 「脚本生成」页的按钮、集合点的校验提示、单元测试里的行为锁定。
 *   三处各写一份参数表，改一个「秒杀」的循环次数就得改三个地方，迟早不一致。
 *   这里只放「参数怎么算」这一层，不带任何 UI 依赖，Node 侧和测试都能直接 require。
 *
 * 为什么要有「场景」这个概念，而不是让用户自己填：
 *   常规加压和秒杀冲击**不是快慢之分，是两种业务**：
 *     - Ramp-Up 是把线程均匀铺开（每秒起一批），测的是「负载慢慢涨上来」时的表现；
 *     - 集合点是让线程先跑到一起、凑满人数再同一毫秒放行，测的是「瞬时冲击」。
 *   用户拿 Ramp-Up = 0 去模拟秒杀，得到的其实是「进程一瞬间起了 500 个线程然后各自乱跑」，
 *   首请求时间差能拉到几百毫秒 —— 和真的秒杀差一个量级，而且结果看起来还挺像。
 *   把这个语义封装成预设，比多给两个数字输入框有用。
 */

/** 取整数并夹在区间内，非法值退回默认 */
function int(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 常规加压：Ramp-Up 里均匀起线程。
 *
 * 每秒 50 个是常用档（500 线程 → 10 秒），对应文章的「10 秒 ramp-up」。
 * 线程少的时候按比例缩，最少 1 秒 —— Ramp-Up = 0 会让 JMeter 在同一瞬间
 * 起满所有线程，那就变成「伪集合点」了，不该伪装成常规加压。
 */
const STEADY_PER_SECOND = 50;

/** 稳定性时长（秒）：5 分钟。再长用户自己改，预设只给一个能跑起来的起点。 */
const SOAK_SECONDS = 300;

/**
 * 场景定义。
 *
 * apply(s) 返回**完整**的一组表单值（不是 patch）：
 *   只返回 patch 的话，切场景时上一个场景留下的字段会残留在表单里，
 *   看起来像「预设没生效」，实际是没被覆盖的旧值。
 *
 * @param {object} s 当前表单值 { threads, loops }
 */
const SCENARIOS = [
  {
    key: 'steady',
    label: '常规加压',
    hint: '线程在 Ramp-Up 时间内均匀启动（约每秒 50 个），测负载逐步上涨时的表现。',
    apply(s = {}) {
      const threads = int(s.threads, 1, 10000, 100);
      const rampUp = Math.max(1, Math.round(threads / STEADY_PER_SECOND));
      return {
        threads,
        rampUp,
        loops: int(s.loops, 1, 1000000, 5),
        duration: 0,
        syncEnabled: false,
        syncGroupSize: threads,
        syncTimeout: 0
      };
    }
  },
  {
    key: 'flash',
    label: '秒杀冲击',
    hint: '线程先跑到集合点等齐，凑满人数后同一毫秒一起发出——测的是瞬时冲击，不是平均吞吐。',
    apply(s = {}) {
      const threads = int(s.threads, 1, 10000, 100);
      return {
        threads,
        // Ramp-Up 归 0：人都由集合点统一放行，再铺开就没有「同一毫秒」了
        rampUp: 0,
        loops: 1,
        duration: 0,
        syncEnabled: true,
        syncGroupSize: threads,
        // 0 = 无限等。设成非 0 的话超时后 JMeter 会放行，集合点就形同虚设
        syncTimeout: 0
      };
    }
  },
  {
    key: 'soak',
    label: '稳定性',
    hint: '固定并发持续跑 5 分钟，看内存、连接数、错误率会不会随时间爬升。',
    apply(s = {}) {
      const threads = int(s.threads, 1, 10000, 100);
      return {
        threads,
        rampUp: 10,
        loops: int(s.loops, 1, 1000000, 5),
        duration: SOAK_SECONDS,
        syncEnabled: false,
        syncGroupSize: threads,
        syncTimeout: 0
      };
    }
  }
];

const SCENARIO_MAP = {};
for (const s of SCENARIOS) SCENARIO_MAP[s.key] = s;

/** 自定义：不套任何预设，用户填什么就是什么 */
const CUSTOM_KEY = 'custom';

/**
 * 应用场景。
 * @param {string} key 场景 key；'custom' 或不认识的值返回 null（调用方不要动表单）
 * @returns {{threads:number,rampUp:number,loops:number,duration:number,syncEnabled:boolean,syncGroupSize:number,syncTimeout:number}|null}
 */
function applyScenario(key, state = {}) {
  const s = SCENARIO_MAP[String(key || '')];
  return s ? s.apply(state) : null;
}

/**
 * 集合点校验：算出一组「用户现在这么配会不会出问题」的提示。
 *
 * 为什么必须有这条：
 *   SynchronizingTimer 的语义是「凑满 groupSize 个线程才放行」。
 *   groupSize > 线程数时，线程永远凑不满 → **所有线程卡在定时器上等到超时**，
 *   而 timeout 默认 0（无限等），于是压测永远不结束 —— 界面上看起来在跑，
 *   实际一个请求都没发出去。
 *
 * @param {{syncEnabled?: boolean, syncGroupSize?: number, syncTimeout?: number, threads?: number}} v
 * @returns {Array<{level: 'error'|'warn', text: string}>}
 */
function checkSync(v = {}) {
  const out = [];
  if (!v.syncEnabled) return out;
  const threads = int(v.threads, 1, 10000, 1);
  const groupSize = int(v.syncGroupSize, 0, 1000000, 0);
  const timeout = int(v.syncTimeout, 0, 3600000, 0);

  if (groupSize <= 0) {
    out.push({ level: 'error', text: '集合点人数必须大于 0，否则这个定时器等于没加。' });
  } else if (groupSize > threads) {
    out.push({
      level: 'error',
      text:
        '集合人数（' +
        groupSize +
        '）大于线程数（' +
        threads +
        '）：JMeter 永远凑不满，所有线程会一直等到超时' +
        (timeout === 0 ? '——而超时是 0（无限等），压测会卡住不结束、一个请求都不发出去。' : '。')
    });
  }
  if (groupSize > 0 && groupSize < threads) {
    out.push({
      level: 'warn',
      text:
        '集合人数（' +
        groupSize +
        '）小于线程数（' +
        threads +
        '）：每凑满 ' +
        groupSize +
        ' 个放行一批，剩下的线程各自等下一批，冲击会分成 ' +
        Math.ceil(threads / groupSize) +
        ' 波。'
    });
  }
  return out;
}

module.exports = {
  SCENARIOS,
  SCENARIO_MAP,
  CUSTOM_KEY,
  STEADY_PER_SECOND,
  SOAK_SECONDS,
  applyScenario,
  checkSync,
  int
};
