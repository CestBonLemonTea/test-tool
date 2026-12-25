'use strict';
/**
 * ipc-allure.js —— Allure 报告解析域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 解析 allure-results → 失败聚类 + Flaky 追踪。
 */
const allure = require('../allure');
const { diffReports } = require('../../shared/reportDiff');
const { acceptScanRoot } = require('../shared-helpers');

/**
 * 归档进 runs 时用的 kind（调用方传什么就用什么，只认 api / ui）。
 *
 * 原实现把 'api' 写死，理由是「runs 只有 api / perf 两档」。但 Allure 报告本来就
 * 既可能是接口（REST Assured / pytest）也可能是 UI（Playwright / Selenium），
 * 一律记成「接口测试」就是账本口径错了 —— 「压测能记、UI 不能记」的不对称
 * 只是从「能不能记」换成了「记成哪一档」。
 *
 * 现在的口径：
 *   - payload.kind 是 api / ui 就用它（空 / 不认识的值一律回落到 api，老调用方不变）；
 *   - 不传 kind 时行为与之前完全一致（api），老记录、老调用方零影响。
 *
 * 加一个 kind 值要同步对齐**三处**，这次一次性做完：
 *   1. RUN_KIND_OPTIONS（shared/collections.js）—— 下拉和列表筛选的唯一选项源；
 *   2. 字段裁剪：passCount / failCount 用 onlyFor.alsoKinds 让 api、ui 共用；
 *   3. 关联报告筛选：capabilities.linkedReport.when 里 api / ui 都能回报告分析页。
 */
const DEFAULT_ARCHIVE_KIND = 'api';
const ARCHIVE_KINDS = ['api', 'ui'];

/** 归一化归档类型：只认白名单，其余一律回落到默认值 */
function resolveArchiveKind(v) {
  const k = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  return ARCHIVE_KINDS.indexOf(k) >= 0 ? k : DEFAULT_ARCHIVE_KIND;
}

/** 两位补零（默认名称里用） */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 默认归档名称：「Allure 归档-11-25 09:40」。
 *
 * 为什么带时间而不是只写目录名：同一次跑批可能一天归档两次（不同结论），
 * 列表里能按时间区分开；目录名太长，标题列放不下。
 */
function defaultArchiveName(now) {
  const d = now instanceof Date && !isNaN(now.getTime()) ? now : new Date();
  return 'Allure 归档-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

/** 目录路径归一化（Windows 大小写不敏感、斜杠不统一，比较前先抹平） */
function dirKey(dir) {
  return String(dir || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 只接受非负有限数，其余一律当「没传」 */
function nonNegativeInt(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

/**
 * 取全部 runs 记录（D3）。
 *
 * 为什么不能直接用 `store.list('runs')`：它有 LIMIT 5000，
 * 而「同一个报告目录归档过几次」这种计数必须看全量，否则就是假数。
 * 退化路径：只实现了 list 的注入方（测试桩）就拿 list 的结果，至少不比以前差。
 */
function readAllRuns(store) {
  if (store && typeof store.listPage === 'function') return store.listPage('runs', { limit: Infinity }).items || [];
  return (store && typeof store.list === 'function' && store.list('runs')) || [];
}

/* ------------------------------------------------------------------ *
 * 用例明细：Allure 解析结果 → run_cases（评审报告 §3.2）
 *
 * 为什么在这里做映射：归档时手里已经有 parsed.tests（每条 name/status/
 * message/trace/duration/fullName），以前整体丢掉，于是「这条用例上次通过吗」
 * 变成一个永远回答不了的问题。映射只做「字段改名 + 空值归一」，不改判定。
 *
 * 字段口径（和 src/platform/api.ts 里冻结的 RunCase 一一对应）：
 *   case_id     ← tests[].id（Allure 的 uuid，没有 uuid 时是文件名）；认不出 = null
 *   case_name   ← tests[].name（NOT NULL：没有名字的给「(未命名)」）
 *   status      ← tests[].status（allure.js 已归一成 passed/failed/broken/skipped/unknown）
 *   duration_ms ← stop - start；报告里没有 start/stop（或 stop 不大于 start）= null
 *   message     ← tests[].message（statusDetails.message 的一行）
 *   stack       ← tests[].trace（statusDetails.trace）
 *   source      ← tests[].fullName（类#方法，用来「在项目中定位」）
 * ------------------------------------------------------------------ */

/** 单条用例 → run_cases 的一行（不做长度截断，截断在 store.saveRunCases 里统一做） */
function toRunCase(t) {
  const src = t || {};
  const start = Number(src.start);
  const stop = Number(src.stop);
  // stop 必须大于 start 才算「报告给了耗时」：相等就是「跑了 0 毫秒」和「没给」分不开
  const hasRange = Number.isFinite(start) && Number.isFinite(stop) && stop > start;
  return {
    case_id: String(src.id || '').trim() || null,
    case_name: String(src.name || '').trim() || '(未命名)',
    status: String(src.status || 'unknown').toLowerCase(),
    duration_ms: hasRange ? stop - start : null,
    message: String(src.message || '') || null,
    stack: String(src.trace || '') || null,
    source: String(src.fullName || '') || null
  };
}

/** 整份报告的用例明细 */
function toRunCases(tests) {
  return (Array.isArray(tests) ? tests : []).map(toRunCase);
}

/**
 * 环境快照（评审报告 §3.2 里写成 `ALTER TABLE runs ADD COLUMN env_snapshot`）。
 *
 * 本库没有 runs 表（runs 是 records 里的集合），所以快照落在记录 data.envSnapshot 上，
 * 见 migrations.js 的 RUN_CASES_DDL 注释。这里只从**设置里真拿得到**的东西取值，
 * 不编字段：本库设置里没有 baseUrl / 分支 / 镜像这三个来源，就先不写，
 * 等哪天有来源了再往这个白名单里加 —— 空着比编一个假值强。
 *
 * 白名单是刻意的：settings 里还有锁屏密码哈希之类的东西，绝不能整包快照进记录。
 */
const ENV_SNAPSHOT_KEYS = ['projectDir', 'allureDir', 'javaHome', 'mvnPath', 'pythonPath', 'jmeterPath'];

function buildEnvSnapshot(settings, env) {
  const s = settings || {};
  const out = {
    // 归档那一刻的环境口径（记录上的 env 字段用户以后能改，快照不跟着变）
    env: String(env || '').trim() || 'test',
    capturedAt: Date.now()
  };
  for (const k of ENV_SNAPSHOT_KEYS) {
    const v = String(s[k] === undefined || s[k] === null ? '' : s[k]).trim();
    if (v) out[k] = v;
  }
  return out;
}

/**
 * 空的统计口径（解析结果里 summary 缺省时用它）。
 *
 * 为什么是常量而不是每次写 `|| {}`：`||` 会把 `parsed.summary` 的类型并上 `{}`，
 * 于是 `sum.failed` 之类的读取全被判定为「属性不存在」。用同一个常量兜底，
 * 兜底语义（缺省算 0）不变，形状也保得住。
 */
const EMPTY_SUMMARY = { total: 0, passed: 0, failed: 0, broken: 0, skipped: 0, duration: 0 };

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, getWindow, getSettings, store, assertUnlocked, assertPathIn, rememberPicked } = deps;

  /**
   * 解析入口的路径守卫。
   *
   * 为什么不用 assertPathIn：它只认「本会话选过/扫过」的目录，而「测试执行」里
   * 存的 reportDir 是**上一次运行**归档的 —— 重开软件点开历史报告时，
   * 会话白名单早就空了，会稳定报「不在允许范围内」。
   * assertReadablePath 多认「库里已归档的报告目录」（main.js 注入），
   * 重启后依然能解析；盘符根 / 系统目录 / 越界路径照样拒绝。
   *
   * 退化到 assertPathIn 只是给「注入方没提供新守卫」的测试桩兜底：
   * 行为退回到改之前的样子，不会变成全放行。
   */
  const assertReadablePath = typeof deps.assertReadablePath === 'function' ? deps.assertReadablePath : deps.assertPathIn;

  /** 扫描根目录下所有 allure-results */
  handle('allure:scan', async (e, { root } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    // 优先级：显式传的 root > 设置里的 allureDir > 项目目录
    const dir =
      (root && String(root).trim()) || settings.allureDir || settings.projectDir || '';
    // 扫描根守卫 + 记进会话白名单（v0.50.0 的 P0 修复，见 ipc-knowledge.js kb:scan）
    const badSeed = acceptScanRoot(dir);
    if (badSeed) return badSeed;
    return allure.scanAllureRoots(dir);
  });

  /** 选 allure-results 目录 */
  handle('allure:pickDir', async () => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: '选择 allure-results 目录',
      properties: ['openDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    // 这个目录不写进 settings，必须记进会话白名单，否则随后的 allure:parse 会被守卫拦掉
    rememberPicked(picked.filePaths[0]);
    return { ok: true, dir: picked.filePaths[0] };
  });

  /**
   * 解析 allure-results 目录。
   *
   * 返回：用例列表 + 汇总 + 失败聚类。
   */
  handle('allure:parse', async (e, { dir } = {}) => {
    assertUnlocked();
    const d = String(dir || '').trim();
    if (!d) return { ok: false, message: '缺少目录' };
    // 入参守卫：只解析可信目录（v0.43.0 起；v0.75.x 起还把库里已归档的 reportDir 算回来，
    // 否则重开软件点历史报告必然失败 —— 见 assertReadablePath 的注释）
    const bad = assertReadablePath(d);
    if (bad) return bad;
    const res = allure.parseAllureDir(d);
    if (!res.ok) return res;
    return Object.assign({}, res, {
      clusters: allure.clusterFailures(res.tests)
    });
  });

  /**
   * Flaky 追踪：解析多个 allure-results 目录，比对同一用例的通过/失败。
   *
   * payload: { dirs: string[] }
   *
   * 返回：{ ok, runs, flaky, errors, diff }
   *   - flaky：老字段，形状/口径一点没动（trackFlaky(runs)）；
   *   - diff：回归对比（v1.16.0），只有**至少 2 个目录解析成功**时才有值，否则为 null。
   *     基准 = 较早早报，本次 = 较新报告：按每份报告里用例的最大 stop（执行结束时间）
   *     排序取最早 vs 最新；时间全缺（都是 0）或打平时按 dirs 传入顺序兜底
   *     （dirs[0] 当基准、最后一个当本次）。>2 份时同样取最早 vs 最新。
   *     对比口径见 shared/reportDiff.js 文件头。
   */
  handle('allure:flaky', async (e, { dirs } = {}) => {
    assertUnlocked();
    const list = Array.isArray(dirs) ? dirs : [];
    if (!list.length) return { ok: false, message: '缺少目录列表', flaky: [], diff: null };

    // 逐个校验：只要有一个越界就整单拒绝（不静默跳过，否则用户以为少了几次跑批）
    // 这里和 allure:parse 同一条口径：历史报告目录也算可信（重开软件后要比对 flaky）
    for (const d of list) {
      const bad = assertReadablePath(String(d));
      if (bad) return Object.assign({}, bad, { flaky: [], diff: null });
    }

    const runs = [];
    /** 解析成功的那几份：dirs 顺序 + tests + 报告执行时间（max stop，缺省 0） */
    const parsed = [];
    const errors = [];
    for (const d of list) {
      const res = allure.parseAllureDir(String(d));
      if (res.ok) {
        runs.push(res.tests);
        const at = (res.tests || []).reduce((m, t) => Math.max(m, Number(t.stop) || 0), 0);
        parsed.push({ dir: String(d), tests: res.tests, at });
      } else {
        errors.push({ dir: d, message: res.message });
      }
    }

    /*
     * 回归对比：至少 2 份解析成功才比（1 份没有「基准」可言）。
     * 排序：按执行时间升序（Array.prototype.sort 稳定，打平保持 dirs 传入顺序），
     * 第一份当基准、最后一份当本次 —— 时间全缺时自然退化成 dirs[0] vs 最后一个。
     */
    let diff = null;
    if (list.length >= 2 && parsed.length >= 2) {
      const ordered = parsed.slice().sort((a, b) => a.at - b.at);
      const base = ordered[0];
      const cur = ordered[ordered.length - 1];
      diff = diffReports(base.tests, cur.tests);
      // 附带两份报告的身份：界面要显示「哪份是基准、哪份是本次」，
      // 也让调用方不用猜 handler 是按时间还是按传入顺序定的基准。
      diff.oldDir = base.dir;
      diff.newDir = cur.dir;
      diff.oldAt = base.at;
      diff.newAt = cur.at;
    }

    return {
      ok: true,
      runs: runs.length,
      flaky: allure.trackFlaky(runs),
      errors,
      diff
    };
  });

  /**
   * 归档到「测试执行」——把一次 Allure 解析结果写成一条 runs 记录（v0.46.1）。
   *
   * 为什么要这个通道：
   *   压测报告能一键填进 runs，Allure 报告分析完什么都不留 ——
   *   同一句「跑完留痕」，压测有、接口/UI 测试没有。这里是补上的那一半。
   *
   * payload:
   *   dir        报告目录（必填，必须在白名单内）
   *   name       标题，空 = 自动生成「Allure 归档-11-25 09:40」
   *   kind       类型：api / ui（空或不认识 = api），见 resolveArchiveKind
   *   env        环境，空 = test
   *   passCount  通过数（前端解析结果）
   *   failCount  失败数（failed + broken；前端解析结果）
   *   total      总数
   *   duration   总耗时（毫秒）
   *   note       备注，落进「结论」字段
   *
   * 返回：{ ok, id, duplicated, duplicates, counts, ... }
   *
   * 幂等：**同一个 reportDir 重复归档会新建一条**，返回里带 duplicated:true。
   *   理由：runs 的语义是「跑一次记一笔」的流水账，同一次跑批完全可能想留两条
   *   不同结论（比如先按「失败待查」记一条，排查完再补一条「已复核：环境问题」）。
   *   直接覆盖会悄悄改掉用户已经写下的结论，比多一条更难解释。
   *   duplicated 只是提示，不拦人。
   */
  handle('allure:archive', async (e, payload = {}) => {
    assertUnlocked();
    const p = payload || {};
    const dir = String(p.dir || '').trim();
    if (!dir) return { ok: false, code: 'NO_DIR', message: '缺少报告目录' };

    // 入参守卫：归档会把 dir 写进执行记录，和 allure:parse 同一条口径
    // （写的是数据库记录、读的是报告目录 —— 报告目录只读，不涉及往用户目录落文件，所以用读侧判定）
    const bad = assertReadablePath(dir);
    if (bad) return bad;

    /**
     * 不直接采信前端传的统计：先把目录当 allure-results 真解析一遍。
     * 这样「目录被删了 / 选的不是 allure-results」在写库之前就能拦下来，
     * 不会在「测试执行」里留下一条指向不存在报告的记录。
     */
    const parsed = allure.parseAllureDir(dir);
    if (!parsed.ok) {
      if (String(parsed.message || '').indexOf('目录不存在') >= 0) {
        return { ok: false, code: 'DIR_NOT_FOUND', message: '报告目录不存在：' + dir + '（可能已经被移动或删除）' };
      }
      return {
        ok: false,
        code: 'NOT_ALLURE_DIR',
        message: '这不是 allure-results 目录：' + dir + '（' + (parsed.message || '解析失败') + '）'
      };
    }

    /*
     * 这里原来写的是 `parsed.summary || {}`：`||` 把类型变成了
     * `{total,passed,failed,broken,skipped,duration} | {}` 的联合，
     * 于是下面 sum.failed / sum.broken 全报「属性不存在 on type '{}'」。
     * 改成按 null/undefined 判，既保住原有的兜底语义（解析失败时 summary 缺省），
     * 类型上也留得住 sum 的具体形状。
     */
    const sum = parsed.summary == null ? EMPTY_SUMMARY : parsed.summary;
    // broken 也是「没通过」，和界面上「失败」的统计口径一致
    const summaryFailed = (Number(sum.failed) || 0) + (Number(sum.broken) || 0);

    let passCount = nonNegativeInt(p.passCount);
    let failCount = nonNegativeInt(p.failCount);
    let total = nonNegativeInt(p.total);
    let duration = nonNegativeInt(p.duration);
    if (passCount === null) passCount = Number(sum.passed) || 0;
    if (failCount === null) failCount = summaryFailed;
    if (total === null) total = Number(sum.total) || 0;
    if (duration === null) duration = Number(sum.duration) || 0;
    // 总数至少要装得下「通过 + 失败」，否则「跳过」会被算成负数
    if (total < passCount + failCount) total = passCount + failCount;

    // 结果判定：全过 → ok；有失败 → bad；其余（比如全都跳过）→ unknown
    let result = 'unknown';
    if (failCount > 0) result = 'bad';
    else if (total > 0 && passCount >= total) result = 'ok';

    // 执行时间：取最后一条用例的结束时间（allure 的 start/stop 就是毫秒时间戳）
    const ranAt =
      parsed.tests.reduce((max, t) => {
        const end = Number(t.stop) || Number(t.start) || 0;
        return end > max ? end : max;
      }, 0) || Date.now();

    const name = String(p.name || '').trim() || defaultArchiveName(new Date());
    const kind = resolveArchiveKind(p.kind);
    const env = String(p.env || '').trim() || 'test';
    // runs 里没有独立的「备注」字段，人话备注就落进「结论」
    const conclusion = String(p.note || '').trim();

    const data = {
      name,
      kind,
      result,
      ranAt,
      env,
      passCount,
      failCount,
      // 总耗时（毫秒）。runs 里 duration 字段目前是按压测「时长」写的文本字段、
      // 只对 perf 展示，但数据要留着：归档记录能自己说清这次跑了多久。
      duration,
      // 关键锚点：测试执行列表靠它跳回「报告分析」
      reportDir: dir,
      /**
       * 环境快照（评审报告 §3.2 的 env_snapshot）。
       * 报告那段 SQL 是 `ALTER TABLE runs ADD COLUMN env_snapshot` —— 本库没有 runs 表，
       * 所以按本库实际模型落在记录 data 上（详见 migrations.js 的 RUN_CASES_DDL 注释）。
       */
      envSnapshot: buildEnvSnapshot(getSettings(), env),
      conclusion
    };

    /**
     * 归档前先数一遍同一个目录已经归档过几次（只用于提示，不拦人）。
     *
     * D3：这里原来拿 `store.list('runs')` 的数组去 filter，而那个数组最多 5000 条，
     * 归档记录一多，数出来的「已归档过几次」就是**偏小的假数**（报告里说「去重永远报 1」）。
     * 现在走 listPage + limit:Infinity：要么拿全，要么退化（只实现了 list 的注入方）。
     */
    const key = dirKey(dir);
    const runs = readAllRuns(store);
    const duplicates = runs.filter((r) => r && r.data && dirKey(r.data.reportDir) === key).length;

    /**
     * 写记录 + 写用例明细放在**同一个事务**里（§3.2）：
     *   以前只写记录，parsed.tests 整体丢掉，于是「这条用例上次通过吗」永远回答不了。
     *   现在明细跟着记录一起落库 —— 要么都成，要么一条都不留，
     *   不会出现「执行记录建好了、用例明细只写了一半」这种半份数据。
     * 写盘仍然是事务提交后的一次防抖导出（store.saveRunCases 只 schedulePersist），
     * 不是「记录一次整库导出 + 明细再一次」（D11 的成本按次数算）。
     */
    const runCaseRows = toRunCases(parsed.tests);
    let saved = null;
    try {
      store.withTransaction(() => {
        saved = store.save({ collection: 'runs', data, tags: [], favorite: false });
        // 明细挂在刚拿到的 id 上；同一 run 重写是「先删后插」，不会翻倍
        store.saveRunCases(saved.id, runCaseRows);
      });
    } catch (err) {
      return {
        ok: false,
        code: 'SAVE_FAILED',
        message: '写入执行记录失败（已回滚，没有留下半份数据）：' + String((err && err.message) || err)
      };
    }
    if (!saved || !saved.id) {
      return { ok: false, code: 'SAVE_FAILED', message: '写入执行记录失败：没有拿到记录 id' };
    }

    return {
      ok: true,
      id: saved.id,
      name,
      kind,
      result,
      dir,
      duplicated: duplicates > 0,
      duplicates,
      counts: {
        total,
        passCount,
        failCount,
        skipped: Math.max(0, total - passCount - failCount),
        duration
      }
    };
  });

  /**
   * 一次执行的用例明细（评审报告 §3.2，通道 runs:cases）。
   *
   * 为什么返回**裸数组**而不是 `{ok:false,...}`：
   *   这是详情页的只读列表，「没有明细」是正常状态而不是失败 ——
   *   拿空数组就是「这条执行没有明细」，不该变成一个报错弹窗。
   *   所以：空 runId → []，未知 runId → []，一律不抛。
   *
   * 契约（已冻结，见 src/platform/api.ts 的 RunCase）：
   *   Array<{ case_id: string|null, case_name: string, status: string,
   *           duration_ms: number|null, message: string|null,
   *           stack: string|null, source: string|null }>
   * preload 暴露的方法名是 runsCases(runId)。
   *
   * 数据来源是 v8 的 run_cases 表（归档时写入），不是每次现解析报告目录：
   * 报告目录会被删、被移动、被下一次跑批覆盖，现解析等于「历史成绩单随磁盘消失」。
   * 本版之前归档的老记录没有明细，这里就回 []（回填历史归档是另一件事，没做）。
   */
  handle('runs:cases', async (e, { runId } = {}) => {
    assertUnlocked();
    return store.runCases(String(runId === undefined || runId === null ? '' : runId).trim());
  });
}

module.exports = { register };
