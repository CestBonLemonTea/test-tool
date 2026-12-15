'use strict';
/**
 * jmeter-run.js —— 在平台里点一下就把一份 .jmx 跑成一次命令行压测（`-n` 非 GUI 模式）。
 *
 * ============================================================
 * 为什么单独一个模块（而不是塞进 ipc-jmx.js）
 * ============================================================
 * 这个域里原来只有「用 JMeter 界面打开脚本」（GUI）。命令行压测是另一件事：
 * 起进程、等十几秒、再解析报告，中间还要能取消 —— 和「打开个窗口」不是一类活。
 * 但**形状照抄 electron/runner.js**（调试运行器）：runId + 输出事件 + 退出事件 + 取消，
 * 前端写起来和「代码运行」面板是同一套心智，不用学第二遍。
 *
 * ============================================================
 * 几个必须踩准的坑（都是本机实测过的）
 * ============================================================
 * 1. **只能用 jmeter.bat，不能用 jmeterw.cmd**。
 *    jmeterw.cmd 是为了「GUI 不弹黑框」写的，它内部用 `start` 把 java 甩到后台，
 *    stdout 会全部丢掉 —— GUI 场景正好，命令行场景等于没有输出、也拿不到退出码。
 *    见 shared-helpers.js 里 resolveJmeterLauncher 的注释。
 *
 * 2. Windows 上 Node 不能直接 spawn .bat（ENOENT / 参数不转义）。
 *    这里不自己拼命令行，交给 runner.run → shared/shell-safety.js 的
 *    buildCmdExeInvocation（`cmd.exe /d /s /c ""C:\a b\jmeter.bat" "-n" ..."`），
 *    中文路径和空格都靠它那一层引号。
 *
 * 3. **工作目录（cwd）= jmx 所在目录，不是本次输出目录**。
 *    规格里写的是「cwd 设为 outDir」，但同一份规格也要求「先确认 CSV 相对路径的解析基准」。
 *    确认结果：shared/jmxCsv.js 的注释写明，JMeter 的 CSV Data Set 里 `<filename>`
 *    是**相对 .jmx 所在目录**解析的（v0.76.3 就是按这个假设生成的 jmx）。
 *    所以 cwd 一旦挪到 outDir，「脚本和 csv 放一起」的脚本会在压测时 FileNotFoundException。
 *    输出路径（-l / -j / -o）我们全部传绝对路径，本来就不依赖 cwd。
 *    → 结论：cwd 用 jmx 目录，让相对路径的基准保持「脚本在哪、csv 在哪」。
 *
 * 4. `-l` 的 jtl 文件和 `-o` 的报告目录**都必须不存在**，否则 JMeter 直接报错退出。
 *    所以每次跑都新建：
 *      <报告根>/<jmx 文件名（不含扩展名）>/<yyyyMMdd-HHmmss>-<4 位随机>/
 *    目录名带秒级时间戳 + 随机尾巴，同一秒点两次也不会撞车。
 *
 * 5. 输出编码：jmeter.bat 往 stdout 打的中文是 GBK 字节。
 *    runner.run 已经是「StringDecoder('utf8')，出替换符就整块退回 TextDecoder('gbk')」，
 *    中文大多能出来；但**不保证**（跨块多字节、控制台代码页不同都会糊）。
 *    所以这里的取舍是：
 *      - 控制台面板**不以中文日志为主角**，主角是「阶段状态 + result.jtl 行数增长」；
 *      - 原始日志同时**逐字落盘**（<outDir>\jmeter-run.log 由 JMeter 自己写，
 *        stdout/stderr 另存一份 jmeter-stdout.log 给我们自己看），用户点「打开日志」看原文。
 *    宁可少显示几个字，也不要在界面上印一堆「锟斤拷」。
 *
 * 6. 取消必须杀进程树：`taskkill /PID <pid> /T /F`（buildTaskkillArgs）。
 *    只杀 cmd.exe 的话 java 还在压，报告目录会一直长。
 *    取消后**一定要发 exit 事件**（canceled:true），否则前端面板永远转圈。
 *
 * 7. 超时保护：默认 30 分钟，超时按取消处理，回执里 timedOut:true、文案「超时中止」。
 *
 * 8. 假成功是红线：jmeterPath 没配 / 不是 .bat / 文件不存在 / java 起不来 / 退出码非 0，
 *    一律 ok:false + code + 人话文案，并把 stderr 尾巴带回去。
 */
const fsDefault = require('fs');
const pathDefault = require('path');
const runner = require('./runner');
const jtl = require('./jtl');
const { buildCmdExeInvocation } = require('../shared/shell-safety');
/**
 * 落盘脱敏（P2-3）：压测的 stdout/stderr 里会出现请求 URL、响应片段、断言原文，
 * 落在 outDir 里就是一份明文副本（报告目录还可能被整个打包发出去）。
 * 只脱落盘那一份，**推给界面的那一份保持原样**（同 ipc-runner.js 的汇聚器）。
 */
const { maskText } = require('../shared/redact');

/* ========================================================================== *
 * 零、形状声明（JSDoc typedef，纯注释，运行时零成本）
 *
 * 为什么要写这一层：本文件的 fs / path / spawn 全是**可注入**的（测试里传替身），
 * 所以不能直接标成 `typeof import('fs')` —— 替身本来就只有 basename / existsSync
 * 这几个成员。下面按「本文件真正用到的那几个成员」描述形状，替身和真模块都装得下。
 * ========================================================================== */

/**
 * 本文件用到的 fs 成员子集（真 fs 和测试替身都满足）。
 *
 * @typedef {object} FsLike
 * @property {(p:string) => boolean} existsSync
 * @property {(p:string, opts?:{recursive?:boolean}) => (string|undefined)} mkdirSync
 * @property {(p:string) => {size?:number, isFile?:() => boolean}} statSync
 * @property {(p:string, flags?:string) => number} openSync
 * @property {(fd:number, buf:Buffer, offset:number, len:number, pos:number) => number} readSync
 * @property {(fd:number) => void} closeSync
 * @property {(p:string, data:string|Buffer, options?:string|{encoding?:string, flag?:string}) => void} writeFileSync
 */

/**
 * 本文件用到的 path 成员子集。
 *
 * @typedef {object} PathLike
 * @property {(p:string) => string} basename
 * @property {(p:string) => string} dirname
 * @property {(...parts:string[]) => string} join
 */

/**
 * 一次压测的输出路径集合（start 回执和 run-exit 事件共用同一份）。
 *
 * @typedef {object} RunOutPaths
 * @property {string} jtl      result.jtl
 * @property {string} log      jmeter-run.log（JMeter 自己写的运行日志）
 * @property {string} html     html-report 目录（`-o` 的目标，内含 index.html）
 * @property {string} [stdout] jmeter-stdout.log（我们自己存的 stdout/stderr）
 */

/** @typedef {{lines:number, bytes:number}} JtlTick */

/**
 * result.jtl 行数观察器。tests 只用到 tick，但 lines()/bytes() 是公开接口，一起描述。
 *
 * @typedef {object} JtlWatcher
 * @property {() => JtlTick} tick
 * @property {() => number} lines
 * @property {() => number} bytes
 */

/**
 * createRunner 的内部运行状态（一个 runId 一份）。
 *
 * @typedef {object} RunState
 * @property {string} runId
 * @property {string} jmxFile
 * @property {string} dir
 * @property {RunOutPaths} paths
 * @property {number} startedAt
 * @property {number} timeoutMs
 * @property {boolean} finished
 * @property {ReturnType<typeof setInterval>|null} heartbeat
 * @property {string} stderrTail
 * @property {unknown} inner   runner.run 返回的句柄（只回传给 cancelRun，自己不碰）
 * @property {JtlWatcher} watcher
 * @property {ReturnType<typeof createStdoutLog>|null} [stdoutLog] stdout/stderr 镜像日志（脱敏后落盘；null = 不落盘）
 * @property {boolean} [canceled]
 */

/**
 * finish() / start 里接到的退出信息。
 *
 * @typedef {object} RunExitInfo
 * @property {number|null} [code]       退出码（null = 没拿到，例如被取消）
 * @property {string|null} [signal]     kill 信号
 * @property {boolean} [timedOut]
 * @property {boolean} [canceled]
 * @property {string} [error]
 * @property {{samples?:number}|null} [report] jtl.parseReportDir 的返回值
 * @property {string} [parseError]
 * @property {string} [message]         覆盖默认文案（不传就按 code / error 生成）
 */

/**
 * 收尾时发给渲染进程的 `jmx:run-exit` 事件载荷。
 *
 * @typedef {object} RunExitEvent
 * @property {string} runId
 * @property {boolean} ok
 * @property {number|null} code
 * @property {string|null} signal
 * @property {number} duration
 * @property {boolean} timedOut
 * @property {boolean} canceled
 * @property {number} timeoutMs
 * @property {string} phase
 * @property {string} jmxFile
 * @property {string} dir
 * @property {RunOutPaths} paths
 * @property {string|null} htmlIndex
 * @property {number|null} samples
 * @property {object|null} report
 * @property {string} parseError
 * @property {string} stderrTail
 * @property {string} stdoutLog
 * @property {string} message
 */

/**
 * runner.run 的输出分块（runner 里 onData 的参数）。
 *
 * @typedef {object} RunChunk
 * @property {string} [stream]
 * @property {string} [text]
 */

/**
 * createRunner 的依赖包（全部可注入，测试用假件跑完整流程）。
 *
 * @typedef {object} RunnerDeps
 * @property {FsLike} [fs]
 * @property {PathLike} [path]
 * @property {(opts:object) => unknown} [spawnRun]
 * @property {(id:unknown) => void} [cancelRun]
 * @property {(dir:string) => ({samples?:number}|null)} [parseReportDir]
 * @property {() => number} [now]
 * @property {() => number} [rand]
 * @property {(channel:string, payload:object) => void} [send]
 * @property {typeof setInterval} [setInterval]
 * @property {typeof clearInterval} [clearInterval]
 */

/**
 * createRunner 的入参。
 *
 * @typedef {object} StartOpts
 * @property {string} jmxFile
 * @property {{jmeterPath?:string, reportDir?:string}} [settings]
 * @property {number} [timeoutMs]
 * @property {boolean} [persistLog] 是否把 stdout/stderr 镜像日志落盘（缺省 true，已脱敏；false = 整份不写）
 */

/**
 * 「没有在这次跑里定位到结果」用的失败对象。start 里有些步骤（前置检查）不产出 runId，
 * 它们的失败对象不该被当成 start 成功回执的一部分。
 *
 * @typedef {object} StartFailure
 * @property {boolean} ok
 * @property {string} code
 * @property {string} message
 */

/**
 * start 的成功回执（只有真正起来之后才有 runId / dir / paths）。
 *
 * @typedef {object} StartOk
 * @property {boolean} ok
 * @property {string} runId
 * @property {string} dir
 * @property {RunOutPaths} paths
 */

/** 单次压测的硬上限：30 分钟。超时按取消处理（杀树 + 回执 timedOut） */
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
/** 运行中「心跳」间隔：用来看 result.jtl 长了多少（顺便让面板知道还活着） */
const HEARTBEAT_MS = 1000;
/** 目录撞名时的重试次数（时间戳到秒，理论上不会撞；留几次兜底） */
const MAX_DIR_ATTEMPTS = 5;
/** 带回前端的 stderr 尾巴长度（字符） */
const STDERR_TAIL_CHARS = 2000;
/** 输出目录随机尾巴的字母表：去掉 l/o/0/1，人眼抄路径时不会认错 */
const TAIL_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** 阶段常量（前端按这个渲染阶段条） */
const PHASES = ['prepare', 'running', 'reporting', 'done', 'failed', 'canceled'];

/**
 * stdout/stderr 镜像日志的落盘上限（P2-3）。
 *
 * 为什么 8 MB：`jmeter-stdout.log` 只是给「界面面板崩了 / 输出太长」时兜底的副本，
 * 真正的证据在 result.jtl + html-report 里。原来这个文件**根本没人写**
 * （buildRunDir 起了名字、exit 事件也报了路径，但全程没有落盘的代码）——
 * 补上落盘时就顺手给了上限，免得一次 30 分钟的压测把报告目录塞满。
 */
const STDOUT_LOG_MAX_BYTES = 8 * 1024 * 1024;

/** 把上限写成人话（8 MB / 512 KB）：撞线说明里用，别出现「0 MB 上限」这种话 */
function logLimitLabel(bytes) {
  return bytes >= 1024 * 1024
    ? Math.round(bytes / (1024 * 1024)) + ' MB'
    : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/** 落盘脱敏：抽出来当纯函数，测试可以直接喂字符串（不碰 fs） */
function scrubLogText(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw) return raw;
  try {
    const r = maskText(raw);
    return r && typeof r.value === 'string' ? r.value : raw;
  } catch (e) {
    // 脱敏器炸了不能把压测弄挂：退回原文（调用方会记一句错误）
    return raw;
  }
}

/**
 * stdout/stderr 镜像日志的落盘器（一次压测一个）。
 *
 * 两个要点：
 *   1. **落盘前脱敏** —— 压测输出里带请求 URL、响应片段、断言原文，
 *      落在报告目录里就是一份明文副本（报告还会被整个打包发出去）；
 *   2. **可以不落盘** —— 传 `null` 就是完全不建文件（`persist:false`）。
 *
 * 只攒到最后一个换行再落盘：跨块的手机号 / JWT / 鉴权头不会被切成半截认不出。
 *
 * @param {{filePath?:string, fs?:FsLike, maxBytes?:number}} [opts]
 * @returns {{write:(t:string)=>void, close:()=>void, bytes:number, error:string, path:string}}
 */
function createStdoutLog(opts) {
  /** @type {{filePath?:string, fs?:FsLike, maxBytes?:number}} */
  const o = opts || {};
  const fs = o.fs || fsDefault;
  const filePath = String(o.filePath == null ? '' : o.filePath);
  const maxBytes = o.maxBytes || STDOUT_LOG_MAX_BYTES;
  let buf = '';
  let written = 0;
  let capped = false;
  let closed = false;
  let error = '';

  const append = (text) => {
    if (!text || capped) return;
    try {
      /*
       * flag:'a' 追加（不是 'w'）。第一块写时文件才出现 —— 没输出就不留空文件。
       * 注意第 3 个参数是老式 encoding 字符串，flag 必须放 options 对象里，
       * 写成 writeFileSync(p, data, 'utf8', 'a') 是不会追加的（第 4 参数是 mode，会被忽略）。
       */
      const bytes = Buffer.byteLength(text, 'utf8');
      const room = maxBytes - written;
      const sliced = bytes > room ? Buffer.from(text, 'utf8').slice(0, room).toString('utf8') : text;
      fs.writeFileSync(filePath, sliced, { encoding: 'utf8', flag: 'a' });
      const wrote = Buffer.byteLength(sliced, 'utf8');
      written += wrote;
      if (wrote < bytes) {
        capped = true;
        try {
          fs.writeFileSync(
            filePath,
            '\n[stdout 日志已达 ' + logLimitLabel(maxBytes) + ' 上限，之后的输出没有写进这个文件]\n',
            { encoding: 'utf8', flag: 'a' }
          );
        } catch (e) {
          error = String((e && e.message) || e);
        }
      }
    } catch (e) {
      error = String((e && e.message) || e);
    }
  };

  return {
    /**
     * 收一段输出（原文；内部会先按换行攒齐再脱敏落盘）。
     * @param {string} text
     */
    write(text) {
      if (closed || capped) return;
      const s = String(text === undefined || text === null ? '' : text);
      if (!s) return;
      buf += s;
      const cut = buf.lastIndexOf('\n') + 1;
      if (cut <= 0) return;
      const ready = buf.slice(0, cut);
      buf = buf.slice(cut);
      append(scrubLogText(ready));
    },
    close() {
      if (closed) return;
      closed = true;
      if (buf) {
        const rest = buf;
        buf = '';
        append(scrubLogText(rest));
      }
    },
    get bytes() {
      return written;
    },
    get error() {
      return error;
    },
    get path() {
      return filePath;
    }
  };
}

/* ========================================================================== *
 * 一、纯函数：目录名 / 命令拼装 / 环境检查（全部好测，不碰真实进程）
 * ========================================================================== */

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

/**
 * 目录名里的时间戳：本地时间 `yyyyMMdd-HHmmss`。
 * 用本地时间而不是 UTC：用户在资源管理器里看到的时间和自己的钟对得上。
 *
 * @param {number} [ms] 毫秒时间戳，默认取当前时间
 * @returns {string}
 */
function stampOf(ms) {
  const d = new Date(typeof ms === 'number' ? ms : Date.now());
  return (
    String(d.getFullYear()) +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    '-' +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

/**
 * 4 位随机尾巴。
 *
 * @param {() => number} [rand] 随机源（测试注入；默认 Math.random）
 * @returns {string}
 */
function tailOf(rand) {
  const r = typeof rand === 'function' ? rand : Math.random;
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    const v = Math.floor(r() * TAIL_ALPHABET.length) % TAIL_ALPHABET.length;
    out += TAIL_ALPHABET[v];
  }
  return out;
}

/**
 * jmx 文件名 → 输出子目录名（去掉扩展名）。
 *
 * Windows 上目录名不允许 `< > : " | ? * \ /`，文件名里出现这些字符的脚本
 * 本来就存不下来，但用户从别处拷来的名字可能带空格/点，这里统一收一下：
 *   - 非法字符换成 `_`；
 *   - 去掉结尾的空格和点（Windows 会静默吃掉，导致目录名对不上）；
 *   - 空了就退回 `jmx`。
 *
 * @param {string} file jmx 文件名或完整路径
 * @param {PathLike} [path] path 模块替身（测试注入）
 * @returns {string}
 */
function jmxBaseName(file, path) {
  const p = path || pathDefault;
  const base = p.basename(String(file == null ? '' : file));
  const stripped = base.replace(/\.jmx$/i, '');
  const safe = stripped.replace(/[<>:"|?*\\/]/g, '_').replace(/[ .]+$/, '').trim();
  return safe || 'jmx';
}

/**
 * 算这次跑的目录。
 *
 * 结构（规格第 5 条）：`<报告根>\<jmx 文件名>\<yyyyMMdd-HHmmss>-<4 位随机>\`
 *
 * 撞名（已经存在）就换一个随机尾巴重试；重试 MAX_DIR_ATTEMPTS 次还在
 * → 直接拒绝（宁可报错，也不往一个已有结果的目录里塞东西 —— `-o` 也要求目标不存在）。
 *
 * @param {{
 *   reportDir?: string,
 *   jmxFile?: string,
 *   now?: number,
 *   rand?: () => number,
 *   fs?: FsLike,
 *   path?: PathLike
 * }} opts
 * @returns {{ok:true, dir:string, name:string, stamp:string, tail:string, jtlPath:string, logPath:string, stdoutPath:string, htmlDir:string}
 *          |{ok:false, code:string, message:string}}
 */
function buildRunDir(opts) {
  const o = opts || {};
  const fs = o.fs || fsDefault;
  const path = o.path || pathDefault;
  const root = String(o.reportDir == null ? '' : o.reportDir).trim();
  if (!root) {
    return { ok: false, code: 'NO_REPORT_DIR', message: '还没有指定压测报告目录（设置 → 目录配置 → 压测报告）' };
  }
  const name = jmxBaseName(o.jmxFile, path);
  const stamp = stampOf(o.now);
  const exists = (p) => {
    try {
      return !!fs.existsSync(p);
    } catch (e) {
      return true; // 读不了就当存在：宁可换名字，也不要覆盖
    }
  };

  for (let attempt = 0; attempt < MAX_DIR_ATTEMPTS; attempt += 1) {
    const tail = tailOf(o.rand);
    // 目录**直接建在报告根下面**（不再套一层计划名）：`压测报告` 页的扫描只认一层子目录
    // （electron/jtl.js:462 scanReportRoot），多套一层就跑完看不见结果。
    // 所以「哪个计划」这件事交给目录名前缀来表达：<计划名>-<时间戳>-<4位随机>。
    const dir = path.join(root, name + '-' + stamp + '-' + tail);
    if (exists(dir)) continue;
    return {
      ok: true,
      dir,
      name,
      stamp,
      tail,
      jtlPath: path.join(dir, 'result.jtl'),
      logPath: path.join(dir, 'jmeter-run.log'),
      stdoutPath: path.join(dir, 'jmeter-stdout.log'),
      htmlDir: path.join(dir, 'html-report')
    };
  }
  return { ok: false, code: 'DIR_EXISTS', message: '同秒的输出目录已经存在，换一秒再试（目录名：' + name + '-' + stamp + '-****）' };
}

/**
 * 拼 JMeter 的命令行。
 *
 * 只看这一个函数的返回值就能知道**跑的是哪条命令**（测试直接断言 args），
 * 真正的 spawn 交给 runner.run（.bat 的引号封装在 shared/shell-safety.js）。
 *
 * @param {{
 *   jmeterPath?: string,
 *   jmxFile?: string,
 *   paths?: {jtlPath?: string, logPath?: string, htmlDir?: string},
 *   path?: PathLike
 * }} opts
 * @returns {{cmd:string, args:string[], cwd:string, paths:object}}
 */
function buildRunCommand(opts) {
  const o = opts || {};
  const path = o.path || pathDefault;
  const p = o.paths || {};
  const jmxFile = String(o.jmxFile == null ? '' : o.jmxFile);
  return {
    cmd: String(o.jmeterPath == null ? '' : o.jmeterPath),
    args: ['-n', '-t', jmxFile, '-l', p.jtlPath, '-j', p.logPath, '-o', p.htmlDir],
    // 见文件头第 3 条：cwd 必须是 jmx 所在目录，CSV 相对路径才解析得对
    cwd: path.dirname(jmxFile),
    paths: p
  };
}

/**
 * 把命令展开成「真正会被 spawn 的那串东西」（cmd.exe + 逐项引号）。
 * 给测试用：断言中文路径 / 空格被正确包进引号。
 *
 * @param {{cmd:string, args:string[]}} command
 * @returns {{file:string, args:string[], windowsVerbatimArguments:boolean}}
 */
function previewInvocation(command) {
  return buildCmdExeInvocation(command.cmd, command.args || []);
}

/**
 * 环境检查：jmeterPath 必须存在、必须是 .bat、不能是 jmeterw.cmd。
 *
 * 为什么单独拦 jmeterw.cmd：用户完全可能照着旧文档把它填进来（GUI 那条路支持它），
 * 命令行下它会 `start` 掉 java、立刻返回 0 —— 看起来「跑完了」，其实什么都没跑。
 * 这正是历史上犯过的「假成功」，必须在入口就挡住。
 *
 * @param {{jmeterPath?: string, fs?: FsLike}} opts
 * @returns {{ok:true, bat:string}|{ok:false, code:string, message:string}}
 */
function checkEnvironment(opts) {
  const o = opts || {};
  const fs = o.fs || fsDefault;
  const raw = String(o.jmeterPath == null ? '' : o.jmeterPath).trim();
  if (!raw) {
    return { ok: false, code: 'NO_JMETER', message: '还没有指定 JMeter（设置 → 压测 → JMeter 路径，指到 bin\\jmeter.bat）' };
  }
  if (!/\.bat$/i.test(raw)) {
    if (/\.cmd$/i.test(raw)) {
      return {
        ok: false,
        code: 'BAD_JMETER',
        message: '命令行压测要用 jmeter.bat，不能用 jmeterw.cmd（它会丢掉输出和退出码）。请把设置里的路径改成 bin\\jmeter.bat'
      };
    }
    return { ok: false, code: 'BAD_JMETER', message: 'JMeter 路径要指到 bin\\jmeter.bat，当前是：' + raw };
  }
  try {
    if (!fs.existsSync(raw)) return { ok: false, code: 'NO_JMETER_FILE', message: 'JMeter 不存在：' + raw };
    const st = fs.statSync(raw);
    if (st && typeof st.isFile === 'function' && !st.isFile()) {
      return { ok: false, code: 'BAD_JMETER', message: '这不是一个文件：' + raw };
    }
  } catch (err) {
    return { ok: false, code: 'NO_JMETER_FILE', message: '读不到 JMeter：' + ((err && err.message) || err) };
  }
  // 同目录下应该有 jmeter（无扩展名的 shell 脚本）+ lib/，但那是加固项，不是必需 ——
  // 只检查到「文件存在」为止，免得把绿色版/自定义安装误判成不可用。
  return { ok: true, bat: raw };
}

/**
 * 报告根检查：必须有值；不存在就建（用户自己配的目录，创建是安全的）。
 *
 * @param {{reportDir?: string, fs?: FsLike}} opts
 * @returns {{ok:true, root:string, created:boolean}|{ok:false, code:string, message:string}}
 */
function checkReportRoot(opts) {
  const o = opts || {};
  const fs = o.fs || fsDefault;
  const root = String(o.reportDir == null ? '' : o.reportDir).trim();
  if (!root) {
    return {
      ok: false,
      code: 'NO_REPORT_DIR',
      message: '还没有指定压测报告目录，去 设置 → 目录配置 → 压测报告 选一个'
    };
  }
  let created = false;
  try {
    created = !fs.existsSync(root);
    fs.mkdirSync(root, { recursive: true });
  } catch (err) {
    return { ok: false, code: 'NO_REPORT_DIR', message: '压测报告目录建不出来：' + ((err && err.message) || err) };
  }
  return { ok: true, root, created };
}

/**
 * result.jtl 行数观察器（增量读，只读新增的那点字节）。
 *
 * 为什么不用「每秒 statSync 一下大小」：大小只能说明「在长」，行数才对应「跑了多少请求」，
 * 面板上写「已记录 320 次请求」比「已写 41 KB」有用。
 * 为什么不用 readFileSync 整读：压测跑久了 jtl 能到几百 MB。
 *
 * @param {{jtlPath?: string, fs?: FsLike, maxBytesPerTick?: number}} opts
 * @returns {JtlWatcher}
 */
function createJtlWatcher(opts) {
  const o = opts || {};
  const fs = o.fs || fsDefault;
  const jtlPath = String(o.jtlPath == null ? '' : o.jtlPath);
  const maxPerTick = o.maxBytesPerTick || 256 * 1024;
  let offset = 0;
  let lines = 0;
  let bytes = 0;

  const tick = () => {
    try {
      if (!fs.existsSync(jtlPath)) return { lines, bytes };
      const size = fs.statSync(jtlPath).size || 0;
      bytes = size;
      if (size <= offset) return { lines, bytes };
      const readTo = Math.min(size, offset + maxPerTick);
      const len = readTo - offset;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(jtlPath, 'r');
      try {
        fs.readSync(fd, buf, 0, len, offset);
      } finally {
        fs.closeSync(fd);
      }
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 10) lines += 1;
      }
      offset = readTo;
      return { lines, bytes };
    } catch (e) {
      return { lines, bytes };
    }
  };

  return { tick, lines: () => lines, bytes: () => bytes };
}

/**
 * 留一段 stderr 尾巴。
 *
 * 退出码非 0 时，用户最需要看的恰恰是最后那几行（java 起不来 / 参数错 / 文件锁），
 * 全量回传会让 IPC 报文大到没边，所以只留尾巴。
 *
 * @param {string} prev 之前的尾巴
 * @param {string} chunk 新来的一段
 * @param {number} [max]
 * @returns {string}
 */
function keepTail(prev, chunk, max) {
  const limit = max || STDERR_TAIL_CHARS;
  const merged = String(prev || '') + String(chunk || '');
  return merged.length <= limit ? merged : merged.slice(merged.length - limit);
}

/* ========================================================================== *
 * 二、跑起来：runId + 输出事件 + 退出事件 + 取消（形状对齐 runner:run）
 * ========================================================================== */

/**
 * 造一个「一次只跑一个」的压测运行器。
 *
 * 为什么一次只允许一个：压测是重活（几百 MB 内存 + 一堆线程），同时跑两份
 * 报告目录会互相打乱，用户也分不清哪个面板对应哪次。真想并发就等上一次结束。
 *
 * deps 全是可注入的，测试里可以拿假的 spawnRun 跑完整流程（不真起 JMeter）：
 *   fs / path        文件系统与路径
 *   spawnRun         (opts) => id，默认 runner.run
 *   cancelRun        (id) => void，默认 runner.cancel
 *   parseReportDir   (dir) => report，默认 jtl.parseReportDir
 *   now / rand       时间与随机源
 *   send             (channel, payload) => void，把事件发给渲染进程
 *
 * @param {RunnerDeps} deps
 * @returns {{start:(opts:StartOpts) => (StartOk|StartFailure),
 *            cancel:(runId?:string) => ({ok:boolean, code?:string, message?:string}),
 *            active:() => ({runId:string, dir:string, paths:RunOutPaths, jmxFile:string}|null),
 *            runId:() => string}}
 */
function createRunner(deps) {
  /** @type {RunnerDeps} */
  const d = deps || {};
  /** @type {FsLike} */
  const fs = /** @type {FsLike} */ (d.fs || fsDefault);
  /** @type {PathLike} */
  const path = d.path || pathDefault;
  const spawnRun = d.spawnRun || runner.run;
  const cancelRun = d.cancelRun || runner.cancel;
  const parseReportDir = d.parseReportDir || jtl.parseReportDir;
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const rand = typeof d.rand === 'function' ? d.rand : Math.random;
  const send = typeof d.send === 'function' ? d.send : () => {};
  const setTimer = d.setInterval || setInterval;
  const clearTimer = d.clearInterval || clearInterval;

  /** 当前这次跑的状态；null = 空闲
   * @type {RunState|null} */
  let active = null;
  let seq = 0;

  /**
   * @param {string} channel
   * @param {object} payload
   */
  const emit = (channel, payload) => {
    try {
      send(channel, payload);
    } catch (e) {
      /* 渲染进程没了（关窗/刷新）不该把主进程带崩 */
    }
  };

  /**
   * @param {RunState} state
   * @param {string} name
   * @param {string} [message]
   * @param {object} [extra] 附加字段（progress / samples / bytes…）
   */
  const phase = (state, name, message, extra) => {
    if (PHASES.indexOf(name) < 0) return;
    emit(
      'jmx:run-phase',
      Object.assign(
        {
          runId: state.runId,
          phase: name,
          message: String(message || ''),
          dir: state.dir,
          elapsedMs: now() - state.startedAt
        },
        extra || {}
      )
    );
  };

  /**
   * 收尾：只收一次。
   *
   * @param {RunState} state
   * @param {RunExitInfo} info { ok, code, signal, timedOut, canceled, error, report, parseError }
   */
  const finish = (state, info) => {
    if (state.finished) return;
    state.finished = true;
    // 收尾先把 stdout 镜像日志写完关掉：尾巴那半行也得落下去（否则丢最后一段输出）
    if (state.stdoutLog) {
      try {
        state.stdoutLog.close();
      } catch (e) {
        /* 落盘失败不影响收尾 */
      }
      state.stdoutLog = null;
    }
    if (state.heartbeat) {
      try {
        clearTimer(state.heartbeat);
      } catch (e) {
        /* 忽略 */
      }
      state.heartbeat = null;
    }
    if (active === state) active = null;

    const duration = now() - state.startedAt;
    const canceled = !!info.canceled;
    const timedOut = !!info.timedOut;
    const exitCode = info.code === undefined ? null : info.code;
    const ok = !canceled && !timedOut && !info.error && exitCode === 0 && !!info.report;
    const finalPhase = canceled ? 'canceled' : ok ? 'done' : 'failed';

    let message = info.message || '';
    if (!message) {
      if (canceled) message = '已取消压测';
      else if (timedOut) message = '超时中止（超过 ' + Math.round(state.timeoutMs / 60000) + ' 分钟）';
      else if (info.error) message = String(info.error);
      else if (exitCode !== 0) message = 'JMeter 退出码 ' + exitCode + '，压测没跑成';
      else if (!info.report) message = '压测跑完了，但报告解析失败' + (info.parseError ? '：' + info.parseError : '');
      else message = '压测完成';
    }

    phase(state, finalPhase, message, { progress: finalPhase === 'done' ? 100 : undefined });

    /** @type {RunExitEvent} */
    const exitEvent = {
      runId: state.runId,
      ok,
      code: exitCode,
      signal: info.signal === undefined ? null : info.signal,
      duration,
      timedOut,
      canceled,
      timeoutMs: state.timeoutMs,
      phase: finalPhase,
      jmxFile: state.jmxFile,
      dir: state.dir,
      paths: state.paths,
      /** HTML 报告入口（`-o` 目录下的 index.html）：前端「打开 HTML 报告」直接用它 */
      htmlIndex: state.paths && state.paths.html ? path.join(state.paths.html, 'index.html') : null,
      samples: info.report && typeof info.report.samples === 'number' ? info.report.samples : null,
      report: info.report || null,
      parseError: String(info.parseError || ''),
      stderrTail: state.stderrTail,
      stdoutLog: state.paths ? state.paths.stdout : null,
      message
    };

    emit('jmx:run-exit', exitEvent);
  };

  return {
    /**
     * 开始一次压测。
     *
     * @param {StartOpts} opts
     * @returns {StartOk|StartFailure}
     */
    start(opts) {
      /** @type {StartOpts} */
      const o = /** @type {StartOpts} */ (opts || {});
      const jmxFile = String(o.jmxFile == null ? '' : o.jmxFile);
      const settings = o.settings || {};

      if (active) {
        return { ok: false, code: 'BUSY', message: '已经有一次压测在跑，等它结束或先点「取消」' };
      }
      if (!jmxFile) return { ok: false, code: 'NO_JMX', message: '没有指定要跑的 jmx 文件' };
      try {
        if (!fs.existsSync(jmxFile)) return { ok: false, code: 'NO_JMX', message: 'jmx 文件不存在：' + jmxFile };
      } catch (err) {
        return { ok: false, code: 'NO_JMX', message: '读不到 jmx 文件：' + ((err && err.message) || err) };
      }

      const env = checkEnvironment({ jmeterPath: settings.jmeterPath, fs });
      if (env.ok !== true) return { ok: false, code: env.code, message: env.message };

      const rootInfo = checkReportRoot({ reportDir: settings.reportDir, fs });
      if (rootInfo.ok !== true) return { ok: false, code: rootInfo.code, message: rootInfo.message };

      const built = buildRunDir({ reportDir: rootInfo.root, jmxFile, now: now(), rand, fs, path });
      if (built.ok !== true) return { ok: false, code: built.code, message: built.message };

      const command = buildRunCommand({ jmeterPath: env.bat, jmxFile, paths: built, path });

      // 输出目录本身可以建（-j 日志要落在里面）；result.jtl / html-report 由 JMeter 建，
      // 我们**不能碰** —— 它们存在与否正是 JMeter 判断「能不能写」的依据。
      try {
        fs.mkdirSync(built.dir, { recursive: true });
      } catch (err) {
        return { ok: false, code: 'MKDIR_FAILED', message: '建输出目录失败：' + ((err && err.message) || err) };
      }

      seq += 1;
      /** 对外回执用的路径集合（html 是目录，其余是文件）—— exit 事件和 start 回执共用同一份
       * @type {RunOutPaths} */
      const outPaths = { jtl: built.jtlPath, log: built.logPath, html: built.htmlDir, stdout: built.stdoutPath };
      /**
       * 要不要把 stdout/stderr 镜像落盘（P2-3）。
       * 缺省落盘（已脱敏）；显式 `persistLog:false` 就整份不写 ——
       * 压测输出里可能带账号密码 / cookie / 鉴权头，报告目录还可能被打包发出去。
       */
      const persistLog = o.persistLog !== false;
      const stdoutLog = persistLog ? createStdoutLog({ filePath: built.stdoutPath, fs }) : null;
      if (!persistLog) outPaths.stdout = '';
      /** @type {RunState} */
      const state = {
        runId: 'jmx-run-' + seq + '-' + now(),
        jmxFile,
        dir: built.dir,
        paths: outPaths,
        startedAt: now(),
        timeoutMs: Math.max(1000, Number(o.timeoutMs) || RUN_TIMEOUT_MS),
        finished: false,
        heartbeat: null,
        stderrTail: '',
        inner: '',
        stdoutLog,
        watcher: createJtlWatcher({ jtlPath: built.jtlPath, fs })
      };
      active = state;

      phase(state, 'prepare', '正在准备运行环境…', { progress: 5 });
      phase(state, 'running', 'JMeter 正在压测…', { progress: 10 });

      // 心跳：报「已经记录了多少次请求」。断流也别慌，watcher 内部吞异常。
      state.heartbeat = setTimer(() => {
        if (state.finished) return;
        const t = state.watcher.tick();
        phase(state, 'running', 'JMeter 正在压测…', { progress: 40, samples: t.lines, bytes: t.bytes });
      }, HEARTBEAT_MS);
      if (state.heartbeat && typeof state.heartbeat.unref === 'function') state.heartbeat.unref();

      const onData = (chunk) => {
        if (!chunk) return;
        if (chunk.stream === 'stderr') state.stderrTail = keepTail(state.stderrTail, chunk.text);
        // 落盘镜像是**脱敏后的**（createStdoutLog 内部过 maskText），界面那一份保持原样
        if (state.stdoutLog) state.stdoutLog.write(String(chunk.text || ''));
        emit('jmx:run-output', { runId: state.runId, stream: chunk.stream || 'stdout', text: String(chunk.text || '') });
      };

      /** @param {RunExitInfo} res */
      const onExit = (res) => {
        const r = res || {};
        if (state.finished) return;
        // 退出后的固定流程：先把 jtl 行数收尾，再解析报告 —— 这一段可能十几秒，
        // 所以先发一个 reporting 阶段，别让面板看起来卡死。
        const t = state.watcher.tick();
        phase(state, 'reporting', '正在生成压测报告…', { progress: 60, samples: t.lines, bytes: t.bytes });

        let report = null;
        let parseError = '';
        if (!r.timedOut && !state.canceled && r.code === 0) {
          try {
            report = parseReportDir(state.dir);
          } catch (err) {
            parseError = String((err && err.message) || err);
          }
        }

        finish(state, {
          code: r.code === undefined ? null : r.code,
          signal: r.signal === undefined ? null : r.signal,
          timedOut: !!r.timedOut,
          canceled: !!state.canceled,
          error: r.error || '',
          report,
          parseError
        });
      };

      try {
        state.inner = spawnRun({
          cmd: command.cmd,
          args: command.args,
          cwd: command.cwd,
          timeout: state.timeoutMs,
          onData,
          onExit
        });
      } catch (err) {
        finish(state, { code: -1, error: '起不来 JMeter：' + ((err && err.message) || err) });
        return { ok: false, code: 'SPAWN_FAILED', message: '起不来 JMeter：' + ((err && err.message) || err) };
      }

      return { ok: true, runId: state.runId, dir: state.dir, paths: outPaths };
    },

    /**
     * 取消当前这次压测（杀进程树，连带 java）。
     *
     * 注意：runner.cancel 不会回调 onExit，所以这里**自己**把 exit 事件发出去，
     * 否则前端面板会一直转圈等一个永远不来的退出事件。
     *
     * @param {string} [runId] 不传 = 取消当前正在跑的那次
     * @returns {{ok:boolean, code?:string, message?:string}}
     */
    cancel(runId) {
      if (!active) return { ok: false, code: 'NOT_RUNNING', message: '现在没有在跑的压测' };
      if (runId && String(runId) !== active.runId) {
        return { ok: false, code: 'NOT_RUNNING', message: '要取消的这次压测已经结束了' };
      }
      const state = active;
      state.canceled = true;
      if (state.inner) {
        try {
          cancelRun(state.inner);
        } catch (e) {
          /* 进程已经自己退了：照样走收尾，别把取消弄成异常 */
        }
      }
      finish(state, { code: null, canceled: true });
      return { ok: true };
    },

    /** 当前正在跑的状态（给「打开日志」之类要用目录的地方） */
    active() {
      return active ? { runId: active.runId, dir: active.dir, paths: active.paths, jmxFile: active.jmxFile } : null;
    },

    runId() {
      return active ? active.runId : '';
    }
  };
}

module.exports = {
  RUN_TIMEOUT_MS,
  HEARTBEAT_MS,
  MAX_DIR_ATTEMPTS,
  STDERR_TAIL_CHARS,
  PHASES,
  stampOf,
  tailOf,
  jmxBaseName,
  buildRunDir,
  buildRunCommand,
  previewInvocation,
  checkEnvironment,
  checkReportRoot,
  createJtlWatcher,
  keepTail,
  createRunner,
  scrubLogText,
  createStdoutLog,
  STDOUT_LOG_MAX_BYTES
};
