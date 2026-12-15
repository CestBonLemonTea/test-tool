'use strict';
/**
 * ipc-runner.js —— 代码调试（运行器 + 单文件调试 + 项目扫描）域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 跑代码时输出通过事件流式推给渲染进程：
 *   runner:output  { runId, stream: 'stdout'|'stderr', text }
 *   runner:output  { runId, stream:'stderr', text, truncated:true, logPath, forwardedBytes, totalBytes }
 *                  ↑ 只在「本次运行输出超过 16 MB、已停止推送」时出现**一次**
 *   runner:exit    { runId, code, signal, duration, timedOut, timeoutMs, phase }
 *
 * 输出不再一块一条 IPC：全部经 createOutputSink 合批（8 KB / 50 ms），
 * 超限只截「推给界面」的那条路，磁盘上的完整日志一直是全的（见下面的汇聚器注释）。
 *
 * 两种跑法：
 *   1. 运行器（runnerKey）：Groovy / Python / pytest / Maven —— 配置在 shared/runners.js
 *   2. 单文件调试（lang）：javascript / python / java —— 计划由 shared/codelab.js 生成
 *
 * 为什么单文件调试要单独一条路：
 *   Java 是**两步**（javac 编译 → java 运行），编译失败必须停下，
 *   否则 java 报 "class not found"，用户会去查类名，其实问题在编译。
 *   这套「语言 → 文件 + 步骤」的逻辑抽在 shared/codelab.js 里（纯函数，可单测）。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const runner = require('../runner');
const projects = require('../projects');
const { RUNNERS, listRunners } = require('../../shared/runners');
const codelab = require('../../shared/codelab');
const { acceptScanRoot } = require('../shared-helpers');
/**
 * 落盘脱敏（P2-3）。shared/redact.js 是零依赖纯函数模块（主进程 / 脚本 / 渲染层都能 require），
 * 这里只借它的 `maskText`（正文正则 + 主机名化名），不另写一套规则 —— 两套规则必然漂。
 */
const { maskText } = require('../../shared/redact');
/**
 * 失败对象的唯一约定在 ipc-records.js 里（`{ok:false, code, message}`）。
 * 和 ipc-app.js 一样直接 require 那一份，不在这里抄第二个 fail() ——
 * 抄一份就会漂：改了一处、另一处还是旧文案。
 */
const { fail } = require('./ipc-records');

/**
 * 正在跑的单文件调试任务：runId → { stepId }
 *
 * 为什么要这张表：一段 Java 是「javac 步骤 + java 步骤」两次 spawn，
 * 而 runner:run 返回给前端的是**整段任务的 runId**。
 * 前端点「取消」时拿的是这个 id，得靠它找到当前那一步的真实进程 id 才能杀。
 */
const planRuns = new Map();

/** 单文件调试的任务序号（runId 的一部分，避免同一毫秒撞名） */
let planSeq = 0;

/**
 * 正在跑的任务的输出汇聚器：runId → sink。
 *
 * 为什么要有这张表：`runner.cancel()` 只是杀进程，**不会再回调 onExit**
 * （见 electron/runner.js 的 cancel），sink 里可能还压着不到 8 KB 的尾巴、
 * 日志流也还开着。取消时得靠这张表找到 sink 把最后一段冲出去，
 * 否则「跑一半取消」的场景永远丢最后几行。
 */
const outputSinks = new Map();

/* ============================================================
 * 输出汇聚器：子进程输出 →（合批 + 背压 + 落盘）→ 渲染进程
 * ============================================================ */

/**
 * 合批参数：攒够 8 KB 或经过 50 ms 就发一次，两者先到先发。
 *
 * 为什么不能「每块就发」（改造前的样子）：
 *   mvn 碰到依赖冲突 / 编译错误能喷几万行，每来一块就 webContents.send 一次 =
 *   一次结构化克隆 + 渲染进程一次 setState。主进程和界面一起被拖住，
 *   子进程还在拼命吐 —— 用户看到的是「卡死」，不是「慢」。
 *
 * 为什么是 8 KB / 50 ms：
 *   · 50 ms 比一帧还短，人眼看不出延迟，日志仍然「边跑边看」；
 *   · 8 KB 让突发输出（一次刷几百行）几块就凑满立刻发，不用干等定时器；
 *   · 两者「先到先发」，所以小输出（几行）最迟 50 ms 就到，大输出也不会被定时器拖慢。
 */
const OUTPUT_BATCH_BYTES = 8 * 1024;
const OUTPUT_BATCH_MS = 50;

/**
 * 单任务转发总字节上限 16 MB。
 *
 * 到上限后**只停 IPC，不停落盘**：界面上的日志停在这里，磁盘上的完整日志写到底。
 * 为什么非要留盘：mvn 的关键报错一般压在**最后几行**，
 * 只截断不保留等于让用户丢掉真正要看的东西 —— 那这个改造就是负优化。
 */
const OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

/** 崩溃残留清扫窗口：超过 1 天的 output-*.log 在启动时删掉（见 sweepOutputLogs） */
const OUTPUT_LOG_MAX_AGE_MS = 1 * 24 * 60 * 60 * 1000;

/**
 * 日志文件的硬上限 128 MB：写满之后不再写，只在文件末尾留一行说明。
 *
 * 为什么"完整落盘"还允许有上限：`while (true) print(...)` 这种脚本能把临时目录写到磁盘满，
 * 那是整台机器遭殃（不只是这个应用）。128 MB 已经是转发上限的 8 倍，
 * 真实的 mvn / pytest 输出顶多几十 MB，撞不到这条线；
 * 万一撞到了，文件末尾会明说"后面的没记"，而不是让人以为输出就这么多。
 */
const OUTPUT_LOG_MAX_BYTES = 128 * 1024 * 1024;

/** 把上限值写成人话（16 MB / 32 KB），截断提示里要用 */
function limitLabel(bytes) {
  return bytes >= 1024 * 1024 ? Math.round(bytes / (1024 * 1024)) + ' MB' : Math.round(bytes / 1024) + ' KB';
}

/**
 * codelab 拆出来的一步（javac / java / python / node 的一条命令）。
 *
 * 为什么在本地声明：shared/codelab.js 的 splitSteps 只写 `@returns {{compile:object[], run:object[]}}`，
 * 于是下面 `runner.run({cmd: step.cmd, args: step.args, ...})` 全部报
 * 「Type 'object' is not assignable to '{cmd: string; args: string[]}'」。
 * 那个文件不归本批次改，所以在调用方把一步的形状补齐。
 *
 * @typedef {object} CodelabStep
 * @property {string} cmd 可执行文件（绝对路径或 PATH 上的名字）
 * @property {string[]} args 参数数组（spawn 用，不过 shell）
 * @property {string} [cwd]
 * @property {{[k: string]: string}} [env]
 */

/**
 * 输出汇聚器的可调项（生产的默认值来自文件顶部的 OUTPUT_* 常量）。
 *
 * 全部可选、全是「不传就用默认值」—— 传它们的主要场景是测试想把批量/上限调小，
 * 免得跑一遍要等真的攒够 8KB。
 *
 * @typedef {object} SinkOptions
 * @property {number} [batchBytes] 攒够多少字节就发一批
 * @property {number} [batchMs] 最多攒多少毫秒就发一批
 * @property {number} [maxBytes] 单任务转发上限（超了只发一次「已截断」）
 * @property {number} [logMaxBytes] 落盘日志的大小上限
 * @property {string} [dir] 落盘目录（默认 %TEMP%\test-tool-runner）
 * @property {boolean} [persist] 是否落盘（缺省 true；false = 完全不落盘，见下）
 * @property {(text:string)=>{value:string, hits:Array}} [redactor] 落盘前的脱敏器（缺省 maskText）
 */

/**
 * 造一个输出汇聚器。
 *
 * 规则（改这里之前先读一遍，每条都踩过坑）：
 *   1. **合批**：攒够 batchBytes 或过了 batchMs 才发一次，减少 IPC 次数；
 *   2. **单任务上限**：转发总字节到 maxBytes 就停止转发，只发一次「已截断」通知；
 *   3. **完整落盘**：从第一块起就把**全部**输出写进 `<dir>/output-<runId>.log`，
 *      截断之后继续写 —— 界面看不到的那部分必须能在日志里找到；
 *   4. **三条收尾路径都要 close()**：正常退出 / 超时 kill / 用户取消，
 *      漏一条就丢最后一段输出。
 *
 * 5. **落盘前过脱敏**（P2-3）：日志写到 `%TEMP%` 是一份**脱离了这个应用的明文副本**
 *    —— 崩溃残留、别的进程读到都算泄露。所以落盘前统一过 `maskText`
 *    （主机名化名 / 手机号 / 邮箱 / 身份证 / JWT / sk- 串 / 32-40-64 hex / Bearer）。
 *    只脱落盘的那一份，**推给界面的那一份保持原样**：用户在自己机器上看自己的输出，
 *    打码只会碍事（而且界面侧另有展示遮罩）。
 *    先把一批攒完再脱敏 —— 逐块脱敏会让跨块的密文被切成两半而认不出。
 *
 * 6. **可以不落盘**（`persist:false`）：拿不准的输出内容（含密码的脚本、含 cookie 的回放）
 *    可以整份不落盘，届时连日志文件都不建，截断提示里也不会给 logPath。
 *
 * 保持不变的既有语义：发给渲染进程的仍是 `{stream:'stdout'|'stderr', text}`，
 * 多字节解码仍在 electron/runner.js 里由 StringDecoder 完成（这里只收已成形的文本）。
 *
 * @param {object|Function} win BrowserWindow，或返回它的函数（窗口可能被重建，用函数更稳）
 * @param {string} runId 运行 id（也是日志文件名的一部分）
 * @param {SinkOptions} [options] 仅测试用：调小批量 / 上限，或指定落盘目录
 * @returns {{write: Function, flush: Function, close: Function, logPath: string, truncated: boolean, totalBytes: number, forwardedBytes: number}}
 */
function createOutputSink(win, runId, options) {
  const opts = options || {};
  const batchBytes = opts.batchBytes || OUTPUT_BATCH_BYTES;
  const batchMs = opts.batchMs || OUTPUT_BATCH_MS;
  const maxBytes = opts.maxBytes || OUTPUT_MAX_BYTES;
  const logMaxBytes = opts.logMaxBytes || OUTPUT_LOG_MAX_BYTES;
  // 和临时代码文件同一个约定目录（%TEMP%\test-tool-runner），生产侧显式传 app.getPath('temp')
  const dir = opts.dir || path.join(os.tmpdir(), 'test-tool-runner');
  const logPath = path.join(dir, 'output-' + runId + '.log');
  /** 是否落盘：false = 一个字节都不写（见上面规则 6） */
  const persist = opts.persist !== false;
  /** 落盘前的脱敏器：默认 maskText；传进来一个个都不吐的（测试用）也行 */
  const redactor = typeof opts.redactor === 'function' ? opts.redactor : maskText;

  /** 还没凑够一批的块，按到达顺序排（混流时不打乱 stdout/stderr 的先后） */
  let pending = [];
  let pendingBytes = 0;
  let timer = null;
  /** 子进程累计吐出的字节（含后面被截断、没转发的那部分） */
  let totalBytes = 0;
  /** 真正转发给渲染进程的字节，永远 ≤ maxBytes */
  let forwardedBytes = 0;
  let truncated = false;
  let noticeSent = false;
  let closed = false;

  /** 完整日志的流（第一块输出时才建，没输出的运行不留空文件） */
  let logStream = null;
  /**
   * 落盘缓冲。攒的是**原文**，到 flushLog 才过脱敏 —— 顺序不能反：
   * 逐块脱敏会把跨块的密文切成两半（前半段认不出、后半段落个尾巴），等于没脱。
   */
  let logBuf = '';
  /** logBuf 里攒了多少字节（合批用） */
  let logBytes = 0;
  /** 已经写进日志的总字节（**脱敏之后的**，判 128 MB 硬上限用；脱敏会变短，按原文算会虚高） */
  let logWrittenBytes = 0;
  let logCapped = false;
  let logError = '';
  /**
   * 单行兜底上限：一直不出换行（`print('x'*10MB)` 那种）时不能无限攒 ——
   * 攒到这么多字节就整块刷出去（那一块内部仍然脱敏，只是跨块边界保不住）。
   */
  const LOG_LINE_GUARD_BYTES = 256 * 1024;

  function ensureLog() {
    if (logStream || logError) return logStream;
    try {
      fs.mkdirSync(dir, { recursive: true });
      logStream = fs.createWriteStream(logPath, { flags: 'w' });
      // 必须挂 error：临时目录满 / 被杀软锁住时，未处理的 'error' 事件会把主进程带走
      logStream.on('error', (e) => {
        logError = String((e && e.message) || e);
        logStream = null;
      });
    } catch (e) {
      logError = String((e && e.message) || e);
      logStream = null;
    }
    return logStream;
  }

  /** 脱敏一段原文（脱敏器自己炸了也不能让运行崩：退回原文并按原样写，同时记一句错误） */
  function scrubForDisk(raw) {
    try {
      const r = redactor(raw);
      return r && typeof r.value === 'string' ? r.value : raw;
    } catch (e) {
      logError = '脱敏器异常：' + String((e && e.message) || e);
      return raw;
    }
  }

  /** 往日志里补一行说明（撞上限 / 脱敏器异常时用） */
  function appendNotice(stream, line) {
    if (!stream) return;
    try {
      stream.write(line);
    } catch (e) {
      logError = String((e && e.message) || e);
    }
  }

  /** 把攒着的日志脱敏后刷给磁盘（异步流，不阻塞主进程） */
  function flushLog(final) {
    if (!logBuf) return;
    if (!persist) {
      // 不落盘模式：攒的原文直接丢掉，一个字节都不进磁盘
      logBuf = '';
      logBytes = 0;
      return;
    }
    /*
     * 默认只刷「到最后一个换行为止」的那一段：换行之后的半个 token 留在缓冲里等下一批，
     * 这样跨块的手机号 / JWT / 鉴权头不会被切在半截上（整行都凑齐了再脱敏）。
     * 两条例外必须整块刷完，否则收尾会丢尾巴：
     *   · final（close 那一趟）；
     *   · 一直不出换行且已经攒得很大（`print('x'*10MB)` 那种）—— 凑不出行界就只按块脱敏。
     */
    let cut = logBuf.lastIndexOf('\n') + 1;
    if (final || logBuf.length > LOG_LINE_GUARD_BYTES) cut = logBuf.length;
    if (cut <= 0) return;
    const raw = logBuf.slice(0, cut);
    logBuf = logBuf.slice(cut);
    logBytes = Buffer.byteLength(logBuf, 'utf8');

    const masked = scrubForDisk(raw);
    if (logWrittenBytes >= logMaxBytes) {
      if (!logCapped) {
        logCapped = true;
        appendNotice(ensureLog(), '\n[日志已达 ' + limitLabel(logMaxBytes) + ' 上限，之后的输出没有写进这个文件]\n');
      }
      return;
    }
    let out = masked;
    const room = logMaxBytes - logWrittenBytes;
    if (Buffer.byteLength(masked, 'utf8') > room) {
      // 只截到剩余的额度为止（按字节切，不按字符 —— 中文一刀会切成乱码）
      out = Buffer.from(masked, 'utf8').slice(0, room).toString('utf8');
      logCapped = true;
    }
    const s = ensureLog();
    if (!s) return; // 落盘失败：只在截断提示里如实说一声，不影响运行
    try {
      s.write(out);
      logWrittenBytes += Buffer.byteLength(out, 'utf8');
    } catch (e) {
      logError = String((e && e.message) || e);
    }
    if (logCapped) {
      appendNotice(s, '\n[日志已达 ' + limitLabel(logMaxBytes) + ' 上限，之后的输出没有写进这个文件]\n');
    }
  }

  function sendNow(payload) {
    const w = typeof win === 'function' ? win() : win;
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return false;
    try {
      w.webContents.send('runner:output', Object.assign({ runId }, payload));
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 把攒下的块发出去；相邻同流的块合并，保证 lineBuffer 拿到的还是 {stream,text} */
  function flush(final) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    flushLog(final);
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    pendingBytes = 0;
    let cur = null;
    for (const c of batch) {
      if (cur && cur.stream === c.stream) {
        cur.text += c.text;
        continue;
      }
      if (cur) sendNow({ stream: cur.stream, text: cur.text });
      cur = { stream: c.stream, text: c.text };
    }
    if (cur) sendNow({ stream: cur.stream, text: cur.text });
  }

  function schedule() {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, batchMs);
    // 合批定时器不该拖住进程退出（应用退到 0 个任务时尤其明显）
    if (timer.unref) timer.unref();
  }

  /**
   * 到了上限：先按顺序把「没超限」的那批发完，再发一次截断通知，之后的只落盘。
   * 只发一次（noticeSent 兜住），否则界面会被几百条「已截断」刷屏。
   */
  function markTruncated() {
    if (truncated) return;
    truncated = true;
    flush();
    if (noticeSent) return;
    noticeSent = true;
    /**
     * 文案按「这份日志到底有没有落盘」给：
     *   · 关了落盘（persist:false）→ 明说「这次没有写日志」，不给一条指向不存在文件的路径；
     *   · 落盘失败 → 说清失败原因（否则用户会去一个空路径里找）；
     *   · 正常 → 给完整路径（界面靠它开「打开完整日志」）。
     */
    const where = !persist
      ? '；**这次没有落盘日志**（本次运行关闭了输出日志）'
      : logError
        ? '；**日志落盘失败**：' + logError
        : '；完整日志：' + logPath;
    sendNow({
      stream: 'stderr',
      text:
        '\n[输出过长：已转发 ' + forwardedBytes + ' 字节后停止推送（上限 ' + limitLabel(maxBytes) + '）' +
        where +
        ']\n',
      // 标记字段：界面据 truncated=true 决定「显示截断提示 / 提供打开完整日志的入口」，
      // 同时 logPath 带过去，免得再去猜路径
      truncated: true,
      logPath: persist && !logError ? logPath : '',
      forwardedBytes,
      totalBytes
    });
  }

  /**
   * 收一块输出。
   * @param {{stream?: 'stdout'|'stderr', text?: string}} chunk
   */
  function write(chunk) {
    if (closed) return;
    const text = chunk && chunk.text !== undefined && chunk.text !== null ? String(chunk.text) : '';
    if (!text) return;
    const stream = chunk && chunk.stream === 'stderr' ? 'stderr' : 'stdout';
    const bytes = Buffer.byteLength(text, 'utf8');
    totalBytes += bytes;

    // 落盘先做，而且**不管有没有超限都做**：截断只截「推给界面」的那条路
    if (persist && !logCapped) {
      logBuf += text;
      logBytes += bytes;
    }

    if (!truncated) {
      if (totalBytes > maxBytes) {
        // 这一块就是越线的那块：不转发，只落盘 + 报截断
        markTruncated();
      } else {
        pending.push({ stream, text });
        pendingBytes += bytes;
        forwardedBytes += bytes;
      }
    }

    /*
     * 攒满一批就刷。注意 logBytes 现在是「还没落盘的那部分」的字节数（脱敏后可能变小，
     * 但缓冲本身还是原文，这条判据只看「攒了多少还没写」），和原来同样是合批信号。
     */
    if (pendingBytes >= batchBytes || logBytes >= batchBytes) flush();
    else schedule();
  }

  /**
   * 收尾：把最后一批发出去、把日志写完关掉。可重复调用（后来的 no-op）。
   * **正常退出 / 超时 kill / 用户取消 三条路都必须调它。**
   */
  function close() {
    if (closed) return;
    // final=true：缓冲里最后那半个 token 也得交出去（收尾还攒着就等于丢尾巴）
    flush(true);
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const s = logStream;
    logStream = null;
    if (!s) return;
    try {
      s.end();
    } catch (e) {
      /* 关不上就算了，系统临时目录会自己清 */
    }
  }

  return {
    write,
    flush,
    close,
    logPath,
    get truncated() {
      return truncated;
    },
    get totalBytes() {
      return totalBytes;
    },
    get forwardedBytes() {
      return forwardedBytes;
    }
  };
}

/**
 * 启动清扫：删掉 1 天前的 `output-*.log`。
 *
 * 为什么要清：日志是「跑一次产一个」，正常路径 close() 之后文件就没人再用了；
 * 但**崩溃 / 断电 / 被任务管理器强杀**时没人调 close()，文件会长期躺在临时目录里。
 *
 * 为什么按 mtime 而不是全删：上次崩溃前那份日志可能正是用户在查的证据，
 * 一启动就抹掉太狠。**1 天**（P2-3 从 3 天下调）够覆盖「今天崩了明天来看」，
 * 而日志里是脱敏过的输出 —— 留在临时目录的每一份都是残留风险，别养三天。
 */
function sweepOutputLogs(dir, maxAgeMs) {
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return removed; // 目录都还没建：没什么可清的
  }
  const deadline = Date.now() - (maxAgeMs || OUTPUT_LOG_MAX_AGE_MS);
  for (const ent of entries) {
    if (!ent.isFile() || !/^output-.+\.log$/.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    try {
      if (fs.statSync(full).mtimeMs > deadline) continue;
      fs.rmSync(full, { force: true });
      removed += 1;
    } catch (e) {
      /* 别的进程还开着 / 权限不足：跳过，下次启动再清 */
    }
  }
  return removed;
}

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, shell, app, fs, path, getWindow, getSettings, assertUnlocked, assertPathIn, rememberPicked } = deps;

  /**
   * 输出日志目录：和临时代码文件同一个约定（`%TEMP%\test-tool-runner`，
   * app.getPath('temp') 在 Windows 上就是 %TEMP%），跑完不删 —— 界面要靠它打开完整日志。
   */
  const outputDir = path.join(app.getPath('temp'), 'test-tool-runner');

  /**
   * 造一个汇聚器。窗口用**函数**传进去：win 会被重建（macOS activate），
   * 捕获当时的引用会在窗口重建后把输出发进已经销毁的 webContents。
   *
   * `persist` 由调用方按「这次运行要不要落盘」传（见 runner:run 的 persistOutput）：
   * 输出可能带着密码 / cookie / 鉴权头，落盘就是在 %TEMP% 留一份明文副本（P2-3）。
   */
  const makeSink = (runId, persist) =>
    createOutputSink(getWindow, runId, { dir: outputDir, persist: persist !== false });

  // 启动时清掉崩溃残留的旧日志（只清 1 天前的，见 sweepOutputLogs 的注释）
  try {
    sweepOutputLogs(outputDir);
  } catch (e) {
    /* 清不掉不影响启动，下次再来 */
  }

  /**
   * 探测单文件调试需要的运行时。
   *
   * 和 runner:list 的 env 分开的原因：那边的 java 只回答「有没有 java」；
   * 这边必须把 **java 和 javac 分开报** —— 只装 JRE 时 java 有、javac 没有，
   * 界面上要能直接看出来「需要 JDK 不是 JRE」，而不是等用户点了运行才报错。
   */
  function detectRuntimes() {
    const settings = getSettings();
    const isWin = process.platform === 'win32';
    const exists = (p) => {
      try {
        return !!p && fs.existsSync(p);
      } catch (e) {
        return false;
      }
    };
    const binOf = (home, name) => (home ? path.join(home, 'bin', isWin ? name + '.exe' : name) : '');

    // Node：优先 PATH 里的真 Node；没有就用应用自带的 Electron（挂 ELECTRON_RUN_AS_NODE=1 当 Node 跑）
    const nodeFromPath = runner.detect('node');
    const node = nodeFromPath
      ? { ok: true, path: nodeFromPath, viaElectron: false }
      : { ok: !!process.execPath, path: process.execPath || '', viaElectron: true };

    // Python：设置页手动指定的优先（用户装了非标准路径的 Python）
    const manualPython = String(settings.pythonPath || '').trim();
    const pythonPath =
      manualPython && exists(manualPython) ? manualPython : runner.detect('python') || runner.detect('python3');

    // Java：和 Maven 一致用 JAVA_HOME 那套（detectJavaHome 会挑最合适的 JDK）
    const javaHome = String(settings.javaHome || '').trim() || runner.detectJavaHome();
    const javaFromHome = binOf(javaHome, 'java');
    const javacFromHome = binOf(javaHome, 'javac');
    const javaExe = runner.detect('java') || (exists(javaFromHome) ? javaFromHome : '');
    const javacExe = runner.detect('javac') || (exists(javacFromHome) ? javacFromHome : '');

    return {
      node,
      python: { ok: !!pythonPath, path: pythonPath || '' },
      // java.ok 要求两个都在：只有 JRE 时 java.ok = false，界面据此灰掉 Java
      java: { ok: !!javaExe && !!javacExe, java: javaExe || '', javac: javacExe || '' },
      supported: codelab.SUPPORTED.slice()
    };
  }

  /** 往渲染进程推事件（窗口关了就静默丢弃） */
  function sendToWindow(channel, data) {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  }

  /**
   * 这次运行要不要把输出落盘（P2-3 的「不落盘输出」开关）。
   *
   * 判定口径：只有**明确传 false** 才关；不传 / 传别的（"false" / 0 / null）都按落盘走。
   * 为什么不按 truthy 判：开关是「默认开、要关得显式关」—— 渲染层漏传一个字段时
   * 应当是「照常落盘（已脱敏）」，而不是悄悄变成「这次不留日志、出了问题查不到」。
   *
   * 界面侧那个勾选框不在本批次范围（src/ 归别的批次），所以这一步先把
   * **主进程侧的开关 + 契约**做出来：渲染层传 `{ persistOutput:false }` 即刻生效。
   *
   * @param {{persistOutput?: boolean}} payload
   * @returns {boolean}
   */
  function resolvePersist(payload) {
    return !(payload && payload.persistOutput === false);
  }

  /**
   * 单文件调试：按运行计划跑。
   *
   * 返回得很早（只把 runId 和命令给前端），真正的执行在后台推进，
   * 输出/结束都走事件 —— 和原来的 runner:run 行为一致，
   * 这样「取消」按钮在长脚本里仍然可用。
   */
  function startLanguageRun(lang, payload, timeoutMs) {
    const code = String(payload.code === undefined || payload.code === null ? '' : payload.code);
    if (!code.trim()) return { ok: false, message: '代码是空的，写点东西再点运行' };

    const runtime = detectRuntimes();
    let plan;
    try {
      plan = codelab.buildRunPlan({ lang, code, dir: '', runtime });
    } catch (err) {
      return { ok: false, message: String((err && err.message) || err) };
    }

    // 临时目录：一次运行一个，退出时删（class 文件跟着一起清）
    const dir = path.join(app.getPath('temp'), 'test-tool-codelab', 'run-' + Date.now() + '-' + ++planSeq);
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const f of plan.files) fs.writeFileSync(path.join(dir, f.name), f.content, 'utf8');
    } catch (err) {
      return { ok: false, message: '准备临时目录失败：' + String((err && err.message) || err) };
    }
    // cwd 用真实目录（纯函数里不知道 tmp 在哪）
    for (const step of plan.steps) step.cwd = dir;

    const runId = 'codelab-' + Date.now() + '-' + planSeq;
    const started = Date.now();
    const deadline = started + timeoutMs;
    const entry = { stepId: '', canceled: false };
    planRuns.set(runId, entry);

    const send = (channel, data) => sendToWindow(channel, Object.assign({ runId }, data));

    /**
     * 单文件调试的输出也走汇聚器：一段 Java 跑两次 spawn（javac + java），
     * 输出同样可能很多，而且「取消」时最容易丢最后几行。
     * 日志按**整段任务**一个文件（runId 是任务 id，不是某一步的进程 id）。
     */
    const sink = makeSink(runId, resolvePersist(payload));
    outputSinks.set(runId, sink);

    const finish = (result) => {
      planRuns.delete(runId);
      // 先收尾输出再报结束：否则渲染层收到 runner:exit 时最后一批还没到，
      // 它会先把「已结束」的界面刷出来，尾巴再冒出来就很怪
      outputSinks.delete(runId);
      sink.close();
      send(
        'runner:exit',
        Object.assign({ timeoutMs: timeoutMs, phase: 'run', canceled: entry.canceled }, result)
      );
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* 删不掉就算了，系统临时目录会自己清 */
      }
    };

    /**
     * 跑一步：复用 runner.run（spawn + 解码 + 超时杀进程树都在里面）
     *
     * @param {CodelabStep} step
     */
    const execStep = (step) =>
      new Promise((resolve) => {
        const id = runner.run({
          cmd: step.cmd,
          args: step.args,
          cwd: step.cwd,
          env: step.env,
          // 剩余预算：Java 两步共享同一个超时，编译吃掉的要从运行里扣
          timeout: Math.max(1, deadline - Date.now()),
          onData: (chunk) => sink.write(chunk),
          onExit: (result) => resolve(result)
        });
        entry.stepId = id;
      });

    /*
     * codelab.splitSteps 的 `@returns` 写的是 `{compile:object[], run:object[]}`，
     * 元素类型是裸 object，所以循环里的 step 拿不到 cmd/args。
     * 这里按 CodelabStep 收口（字段来自 shared/codelab.js 里 steps 那个字面量）。
     */
    /** @type {{compile: CodelabStep[], run: CodelabStep[]}} */
    const steps = /** @type {{compile: CodelabStep[], run: CodelabStep[]}} */ (
      /** @type {unknown} */ (codelab.splitSteps(plan))
    );

    // 后台推进，不阻塞 IPC 返回
    (async () => {
      // ---- 1. 编译（只有 Java 有这一步）----
      for (const step of steps.compile) {
        sink.write({ stream: 'stdout', text: '$ ' + codelab.stepCommandLine(step) + '\n' });
        if (deadline - Date.now() <= 0) {
          finish({ code: -1, signal: null, duration: Date.now() - started, timedOut: true, phase: 'compile' });
          return;
        }
        const r = await execStep(step);
        if (entry.canceled) {
          finish({ code: r.code, signal: r.signal, duration: Date.now() - started, timedOut: false, phase: 'compile', message: '已取消' });
          return;
        }
        if (r.timedOut) {
          finish({ code: r.code, signal: r.signal, duration: Date.now() - started, timedOut: true, phase: 'compile' });
          return;
        }
        if (r.code !== 0) {
          // 关键：编译不过就**不再运行**，否则只会看到 "class not found"
          sink.write({
            stream: 'stderr',
            text: '\n[编译失败，已停止运行] javac 报错说明代码本身有问题；继续跑只会得到 "class not found"，所以这里不再执行。\n'
          });
          finish({
            code: r.code,
            signal: r.signal,
            duration: Date.now() - started,
            timedOut: false,
            phase: 'compile',
            message: '编译失败（退出码 ' + r.code + '），已停止运行'
          });
          return;
        }
      }

      // ---- 2. 运行 ----
      let last = { code: 0, signal: null, timedOut: false };
      for (const step of steps.run) {
        sink.write({ stream: 'stdout', text: '$ ' + codelab.stepCommandLine(step) + '\n' });
        if (deadline - Date.now() <= 0) {
          finish({ code: -1, signal: null, duration: Date.now() - started, timedOut: true, phase: 'run' });
          return;
        }
        last = await execStep(step);
        if (entry.canceled) {
          finish({ code: last.code, signal: last.signal, duration: Date.now() - started, timedOut: false, phase: 'run', message: '已取消' });
          return;
        }
        if (last.timedOut) {
          finish({ code: last.code, signal: last.signal, duration: Date.now() - started, timedOut: true, phase: 'run' });
          return;
        }
        if (last.code !== 0 || last.error) {
          finish({
            code: last.code,
            signal: last.signal,
            duration: Date.now() - started,
            timedOut: false,
            phase: 'run',
            message: last.error ? String(last.error) : ''
          });
          return;
        }
      }

      finish({ code: last.code, signal: last.signal, duration: Date.now() - started, timedOut: false, phase: 'run' });
    })().catch((err) => {
      finish({
        code: -1,
        signal: null,
        duration: Date.now() - started,
        timedOut: false,
        phase: 'run',
        message: '运行失败：' + String((err && err.message) || err)
      });
    });

    return {
      ok: true,
      runId,
      lang: plan.lang,
      cmd: plan.steps[0].cmd,
      args: plan.steps[0].args,
      cwd: dir,
      file: plan.files[0] ? plan.files[0].name : '',
      className: plan.className,
      steps: plan.steps.length,
      timeoutMs,
      /** 这次有没有把输出落盘（同 runner:run 的字段：界面据此决定要不要给日志入口） */
      persistOutput: resolvePersist(payload)
    };
  }

  /** 运行器列表 + 完整环境状态（给前端下拉和状态面板） */
  handle('runner:list', async () => {
    assertUnlocked();
    const settings = getSettings();
    const env = runner.detectAll();
    // JMeter 路径从 settings 取（detectAll 里没有）
    env.jmeter = settings.jmeterPath || '';
    return {
      ok: true,
      runners: listRunners(),
      env,
      // 多版本列表（设置页下拉用）
      jdks: runner.listJdks(),
      pythons: runner.listPythons(),
      // 手动指定的路径（空 = 自动）
      manual: {
        javaHome: settings.javaHome || '',
        pythonPath: settings.pythonPath || '',
        mvnPath: settings.mvnPath || ''
      }
    };
  });

  /**
   * 单文件调试的运行环境（Node / Python / Java+javac）。
   *
   * 每次调用都重新探测（不缓存）：用户可能刚装完 JDK 就回来点「重新检测」。
   */
  handle('runner:detect', async () => {
    assertUnlocked();
    return detectRuntimes();
  });

  /** 打开 Playwright 浏览器缓存目录 */
  handle('runner:openBrowserDir', async () => {
    assertUnlocked();
    const pw = runner.detectPlaywrightBrowsers();
    if (!pw.dir) return { ok: false, message: '找不到缓存目录' };
    try {
      fs.mkdirSync(pw.dir, { recursive: true });
      await shell.openPath(pw.dir);
      return { ok: true, dir: pw.dir };
    } catch (e) {
      return { ok: false, message: String(e && e.message) };
    }
  });

  /**
   * 打开「完整输出日志」—— 输出超限被截断后，用户拿到全文的**唯一**入口。
   *
   * 为什么必须白名单，而且**不能**用 assertPathIn：
   *   1. `shell.openPath` 对 .exe/.bat/.lnk 是**执行**而不是「打开」。
   *      渲染进程能直接给路径，不拦就等于开了一个任意程序执行口
   *      —— 同一个坑 v0.74.7 在 data:openWorkspace 上修过一次（见 ipc-records.js 的注释）；
   *   2. 但 assertPathIn 在这里会 100% 越界：它校验的是「会话可信根」
   *      （用户扫过 / 用 dialog 选过的目录），而 %TEMP%\test-tool-runner 是
   *      **应用自己的**临时目录，从来不是扫描根、也永远不会进 rememberPicked。
   *      走那条路 = 这个功能永远打不开日志，等于白做。
   *   所以这里用一条**专用**白名单：只认这个目录 + 这个文件名形状，两条都过才交给 openPath。
   *
   * 校验顺序（每一步堵的不是同一件事，别合并成一条）：
   *   给路径了吗 → 文件名形状对吗 → 规范化后在不在输出目录里 → 到底是不是文件。
   */
  handle('runner:openLog', async (e, payload = {}) => {
    assertUnlocked();
    const raw = String((payload && payload.file) || '').trim();
    if (!raw) return fail('LOG_NOT_ALLOWED', '没给日志路径');

    let target = '';
    let logRoot = '';
    try {
      // resolve 会顺手把 `..\..\evil.log` 这类穿越消掉，之后比较的是真实落点
      target = path.resolve(raw);
      logRoot = path.resolve(outputDir);
    } catch (err) {
      return fail('LOG_NOT_ALLOWED', '日志路径不合法：' + raw);
    }

    /**
     * 文件名白名单：只放行汇聚器造得出来的名字 `output-<runId>.log`。
     * runId 里有 `-` 和字母数字（sink-100k / codelab-1759...-3），所以是 [A-Za-z0-9_-]；
     * 其余一律拒 —— cmd.exe / evil.log / output-x.log.bat 都死在这一步。
     */
    if (!/^output-[A-Za-z0-9_-]+\.log$/.test(path.basename(target))) {
      return fail('LOG_NOT_ALLOWED', '只能打开本程序生成的 output-*.log，已拒绝：' + raw);
    }

    /**
     * 目录落点比对，两个细节都不能省：
     *   · 先统一大小写 —— Windows 路径不区分大小写，直接比会假拒（用户从别处复制来的路径大小写不一定一致）；
     *   · 前缀必须**带结尾分隔符** —— 不带的话 `...\test-tool-runner-evil\output-x.log`
     *     也会命中，那正是「前缀比对写成 startsWith 就完事」的经典翻车点。
     * 另外只认输出目录**第一层**：子目录里的同名文件不是汇聚器写的，没理由替它打开。
     */
    const ci = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rootWithSep = ci(logRoot).replace(/[\\/]+$/, '') + path.sep;
    if (ci(target).indexOf(rootWithSep) !== 0 || ci(path.dirname(target)) !== ci(logRoot)) {
      return fail('LOG_NOT_ALLOWED', '只允许打开输出目录里的日志，已拒绝：' + raw);
    }

    let stat = null;
    try {
      stat = fs.statSync(target);
    } catch (err) {
      stat = null;
    }
    if (!stat) {
      return fail('LOG_NOT_FOUND', '这份日志已经不在了（临时目录会被系统清理），没找到：' + target);
    }
    if (!stat.isFile()) return fail('LOG_NOT_ALLOWED', '不是文件，已拒绝：' + target);

    try {
      const openErr = await shell.openPath(target);
      // openPath 成功回空串、失败回一句错误说明。吞掉它界面就只能说「失败了」，
      // 说清是「没有关联程序」还是「文件被占用」用户才知道下一步做什么
      if (openErr) return fail('LOG_OPEN_FAILED', '打开失败：' + openErr);
      return { ok: true, file: target };
    } catch (err) {
      return fail('LOG_OPEN_FAILED', '打开失败：' + String((err && err.message) || err));
    }
  });

  /** 扫描代码项目目录 */
  handle('projects:scan', async (e, { root } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const dir = (root && String(root).trim()) || settings.projectDir || '';
    // 扫描根守卫 + 记进会话白名单（v0.50.0 的 P0 修复，见 ipc-knowledge.js kb:scan）
    const badSeed = acceptScanRoot(dir);
    if (badSeed) return badSeed;
    return projects.scanProjects(dir);
  });

  /** 列出某个 Maven 项目的测试类 */
  handle('projects:testClasses', async (e, { dir } = {}) => {
    assertUnlocked();
    const d = String(dir || '').trim();
    if (!d) return { ok: false, classes: [], message: '缺少项目目录' };
    /**
     * 入参守卫（v0.50.0）：dir 是渲染进程给的路径，要读目录结构。
     * 正常流程不会踩到：下拉里的项目来自 projects:scan（已进白名单）
     * 或 projects:pickDir（选过即记）。越界回 OUTSIDE_ROOT，并保住 classes 字段形状。
     */
    const bad = assertPathIn(d);
    if (bad) return Object.assign({ classes: [] }, bad);
    return { ok: true, classes: projects.listTestClasses(d) };
  });

  /** 选项目目录 */
  handle('projects:pickDir', async () => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: '选择代码项目目录',
      properties: ['openDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    // 这个目录不一定写进 settings，记进会话白名单（随后 projects:scan/testClasses 用它）
    rememberPicked(picked.filePaths[0]);
    return { ok: true, dir: picked.filePaths[0] };
  });

  /**
   * 跑代码。
   *
   * payload 有两种形态：
   *
   *   A. 单文件调试（lang 有值）
   *      lang        javascript / python / java
   *      code        代码内容
   *      timeout     超时（前端给 5000~60000，**主进程必须再钳一次**）
   *
   *   B. 运行器（runnerKey 有值，老路子）
   *      runnerKey   运行器（groovy / python / pytest / maven）
   *      code        代码内容（临时文件模式）
   *      file        已有文件路径（可选，优先用这个）
   *      projectDir  项目目录（maven 用）
   *      testClass   测试类名（maven 用）
   *      timeout     超时（同样会被钳）
   *
   * 输出通过 runner:output 事件流式推送，结束时推 runner:exit。
   */
  handle('runner:run', async (e, payload = {}) => {
    assertUnlocked();

    // 前端传什么都别信：0 / -1 / "abc" / 999999 都要落在 [1000, 60000]
    const timeoutMs = codelab.clampTimeout(payload.timeout);

    const lang = String(payload.lang || '').trim().toLowerCase();
    if (lang) return startLanguageRun(lang, payload, timeoutMs);

    const settings = getSettings();
    const key = String(payload.runnerKey || '').trim();
    const conf = RUNNERS[key];
    if (!conf) return { ok: false, message: '不认识的运行器：' + key };

    const env = runner.detectAll();
    // JMeter 路径从 settings 取
    // 注意：字段名是 jmeterPath（不是 jmeterDir）
    env.jmeter = settings.jmeterPath || '';

    // 手动指定的路径优先（设置 → 开发环境）
    if (settings.pythonPath) env.python = settings.pythonPath;
    if (settings.mvnPath) env.mvn = settings.mvnPath;

    // Maven 用 JAVA_HOME 决定 JDK 版本（不是 PATH 里的 java）。
    // 优先级：手动指定 > 按 pom.xml 版本自动选
    const projectDir = String(payload.projectDir || '').trim();
    if (settings.javaHome) {
      env.javaHome = settings.javaHome;
    } else if (key === 'maven' && projectDir) {
      const want = runner.readJavaVersion(projectDir);
      env.javaHome = runner.detectJavaHome(want);
    }

    // 代码内容 → 临时文件
    let file = String(payload.file || '').trim();
    let tmpFile = '';
    if (!file && payload.code) {
      const ext = conf.ext || '.txt';
      const tmpDir = path.join(app.getPath('temp'), 'test-tool-runner');
      fs.mkdirSync(tmpDir, { recursive: true });
      tmpFile = path.join(tmpDir, `run-${Date.now()}${ext}`);
      fs.writeFileSync(tmpFile, String(payload.code), 'utf8');
      file = tmpFile;
    }
    if (!file && conf.ext) {
      return { ok: false, message: '没有代码内容' };
    }

    const ctx = {
      java: env.java,
      python: env.python,
      mvn: env.mvn,
      jmeter: env.jmeter,
      projectDir: String(payload.projectDir || '').trim(),
      testClass: String(payload.testClass || '').trim(),
      file
    };

    const built = conf.build(ctx);
    if (built.error) {
      if (tmpFile) fs.rmSync(tmpFile, { force: true });
      return { ok: false, message: built.error };
    }

    // 先占位 runId，runner.run 内部会生成真正的 id
    let realRunId = '';
    /**
     * 汇聚器要等 runner.run() 返回才拿得到真 runId，但这个函数**可能同步**回调 onExit
     * （spawn 直接抛异常那条路），所以做成惰性创建：第一块输出 / 收尾时才建，
     * 而那时 realRunId 一定已经赋值了。
     */
    let sink = null;
    const sinkOf = () => {
      if (!sink) {
        sink = makeSink(realRunId, resolvePersist(payload));
        outputSinks.set(realRunId, sink);
      }
      return sink;
    };

    realRunId = runner.run({
      cmd: built.cmd,
      args: built.args,
      cwd: built.cwd,
      // Maven 需要 JAVA_HOME 才能用对的 JDK
      env: env.javaHome ? { JAVA_HOME: env.javaHome } : undefined,
      timeout: timeoutMs,
      onData: (chunk) => {
        sinkOf().write(chunk);
      },
      onExit: (result) => {
        // 正常退出 / 超时 kill 最终都走到这里：先把尾巴冲出去、日志关掉，再报结束
        if (sink) {
          outputSinks.delete(realRunId);
          sink.close();
        }
        sendToWindow('runner:exit', { runId: realRunId, ...result, timeoutMs, phase: 'run' });
        if (tmpFile) {
          try {
            fs.rmSync(tmpFile, { force: true });
          } catch (err) {
            /* ignore */
          }
        }
      }
    });

    return {
      ok: true,
      runId: realRunId,
      cmd: built.cmd,
      args: built.args,
      cwd: built.cwd,
      timeoutMs,
      /** 这次有没有把输出落盘（界面据此决定要不要给「打开完整日志」入口） */
      persistOutput: resolvePersist(payload)
    };
  });

  /** 取消正在跑的任务 */
  handle('runner:cancel', async (e, { runId } = {}) => {
    assertUnlocked();
    const id = String(runId || '');
    if (!id) return { ok: false };

    /**
     * 取消 = 第三条收尾路径。
     *
     * runner.cancel() 只负责杀进程树，**不会再回调 onExit**，
     * 所以汇聚器里压着的最后一段（可能不到 8 KB、定时器还没到）必须在这里手动冲出去，
     * 日志流也要在这里关掉 —— 否则「跑一半取消」永远丢尾巴，日志文件还一直挂着句柄。
     */
    const closeSink = (key) => {
      const s = outputSinks.get(key);
      if (!s) return;
      outputSinks.delete(key);
      s.close();
    };

    // 运行器模式：runId 就是进程 id
    if (runner.cancel(id)) {
      closeSink(id);
      return { ok: true };
    }

    // 单文件调试：runId 是整段任务的 id，真正在跑的是「当前那一步」
    const entry = planRuns.get(id);
    if (entry && entry.stepId) {
      entry.canceled = true;
      const killed = runner.cancel(entry.stepId);
      // 日志按整段任务的 id 记（sink 也按它注册）；随后 finish() 还会再 close 一次，
      // close() 可重复调用，那边是 no-op
      closeSink(id);
      return { ok: killed };
    }

    // 进程已经自己退了（或根本不存在）：sink 若还在就顺手收尾，别留悬挂的日志流
    closeSink(id);
    return { ok: false };
  });
}

module.exports = { register, createOutputSink, sweepOutputLogs };