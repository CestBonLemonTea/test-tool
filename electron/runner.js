'use strict';
/**
 * 代码运行器：spawn 子进程跑脚本，流式返回输出。
 *
 * ============================================================
 * 设计要点
 * ============================================================
 * 1. **流式输出**
 *    不等跑完再返回，边跑边推（IPC event）。用户能实时看到进度。
 *
 * 2. **Windows 的 .cmd 坑**
 *    Node 不能直接 spawn `.bat` / `.cmd`（CVE-2024-27980），必须经 cmd.exe。
 *    老实现开了 shell 模式 —— 那等于把 argv 拼成一个字符串交给 cmd，
 *    **参数不转义**，`-Dtest=Foo & calc` 会执行任意命令（Critical，已实测）。
 *    现在改成 `cmd.exe /d /s /c ""mvn.cmd" "-q" "test"'`，参数逐个加引号，
 *    argv 由我们控制（见 shared/shell-safety.js 的 buildCmdExeInvocation）。
 *
 * 3. **中文乱码**
 *    Windows 控制台默认 GBK，Node 按 UTF-8 解会乱码。
 *    用 `iconv-lite` 转（或让子进程输出 UTF-8）。
 *
 * 4. **超时 kill**
 *    跑 5 分钟没结束就杀，防止卡死。
 *    注意：Windows 上 kill 要连子进程（`taskkill /t`）。
 *
 * 5. **环境探测**
 *    自动找 java / python / mvn 路径，找不到就报错让用户配。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StringDecoder } = require('string_decoder');
const { buildTaskkillArgs } = require('../shared/codelab');
const { buildCmdExeInvocation } = require('../shared/shell-safety');

/** 默认超时：5 分钟 */
const DEFAULT_TIMEOUT = 5 * 60 * 1000;

/**
 * 杀掉一个进程**和它的整棵进程树**。
 *
 * 为什么不能只 `proc.kill()`（Windows）：
 *   java / mvn / taskkill 这些程序自己还会 fork 孙子进程，
 *   Node 的 kill 只打到直接子进程。父进程一死，孙子进程变成孤儿继续跑，
 *   端口被占、临时文件被锁，用户点「再跑一次」就失败，只能重启应用。
 *   所以 Windows 统一走 `taskkill /PID <pid> /T /F`（/T = 连树一起）。
 *
 * @param {import('child_process').ChildProcess} proc
 * @returns {boolean} 是否发出过 kill（进程可能已经自己退出了）
 */
function killTree(proc) {
  if (!proc || !proc.pid) return false;
  try {
    if (process.platform === 'win32') {
      const args = buildTaskkillArgs(proc.pid);
      if (!args.length) return false;
      spawn('taskkill', args, { windowsHide: true });
      return true;
    }
    proc.kill('SIGKILL');
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * killTree 的可等待版本（退出流程用）。
 *
 * 为什么需要「等」：taskkill 本身是异步进程，`spawn` 完立刻 app.exit() 的话
 * taskkill 还没把树杀干净，主进程就没了 —— 可见结果和没杀一样（下次启动照样占文件）。
 *
 * 上限 5 秒：退出流程宁可放行也不能挂死（taskkill 在杀软/网络盘上偶尔会卡）。
 * @param {import('child_process').ChildProcess} proc
 * @returns {Promise<boolean>}
 */
function killTreeAsync(proc) {
  return new Promise((resolve) => {
    if (!proc || !proc.pid) return resolve(false);
    try {
      if (process.platform !== 'win32') {
        proc.kill('SIGKILL');
        return resolve(true);
      }
      const args = buildTaskkillArgs(proc.pid);
      if (!args.length) return resolve(false);
      const tk = spawn('taskkill', args, { windowsHide: true });
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => done(true), 5000);
      if (timer && typeof timer.unref === 'function') timer.unref();
      tk.on('error', () => done(false));
      tk.on('close', () => done(true));
    } catch (e) {
      resolve(false);
    }
  });
}

/** 当前正在跑的进程（id → { proc, timer }） */
const running = new Map();

let seq = 0;

/**
 * 探测可执行文件路径。
 * @param {string} name 命令名（java / python / mvn）
 * @returns {string} 绝对路径，找不到返回空串
 */
function detect(name) {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];

  // 1. 先看 PATH
  const pathDirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch (e) {
        /* ignore */
      }
    }
  }

  // 2. 常见安装位置（Windows）
  if (isWin) {
    const candidates = {
      java: [
        'C:\\Program Files\\Common Files\\Oracle\\Java\\javapath\\java.exe',
        'C:\\Program Files\\Java\\jdk-17\\bin\\java.exe'
      ],
      python: [
        path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
        'D:\\python\\python.exe',
        'C:\\Python312\\python.exe'
      ],
      mvn: ['D:\\apache-maven-3.9.12\\bin\\mvn.cmd', 'C:\\apache-maven\\bin\\mvn.cmd']
    };
    for (const c of candidates[name] || []) {
      try {
        if (fs.existsSync(c)) return c;
      } catch (e) {
        /* ignore */
      }
    }
  }

  return '';
}

/**
 * 探测所有运行器需要的环境。
 * @returns {{java: string, python: string, mvn: string, jmeter: string}}
 */
/**
 * 探测 JAVA_HOME。
 *
 * 为什么需要：Maven 用 JAVA_HOME 决定 JDK 版本，不是 PATH 里的 java。
 * 用户系统里 JAVA_HOME 可能指向 JDK 8，而项目要求 17 → 编译报「无效目标发行版」。
 *
 * 策略：
 *   1. 用户级 JAVA_HOME（优先，用户自己配的）
 *   2. 系统级 JAVA_HOME
 *   3. 从 PATH 里的 java 反推（java.exe 在 {JAVA_HOME}/bin/java.exe）
 */
/**
 * 从目录名 / 版本串里解析 JDK 版本（M7）。
 *
 * 为什么不能用一条 `/(?:jdk-?)(\d+)/` 了事：
 *   JDK 8 的目录名是 `jdk1.8.0_371` —— 老正则取到的是**1**，
 *   于是「按 pom.xml 要 8 选 JAVA_HOME」永远匹配不上（要么用错 JDK，
 *   要么退回到 JAVA_HOME 环境变量的旧版本 → 编译报「无效的目标发行版」）。
 *
 * 输出可比较的 {major, minor}：
 *   jdk1.8.0_371  → {8, 0}   （1.x 是 JDK 8 及以前的老命名，major 取第二段）
 *   1.8.0_371     → {8, 0}
 *   jdk-17        → {17, 0}
 *   jdk-17.0.12   → {17, 0}  （Java 9 起是 feature 版本，第二个数是 interim，通常 0）
 *   jdk-11.0.2    → {11, 0}
 *   17.0.1+12     → {17, 0}  （build 号不要）
 *   jdk8u371      → {8, 0}
 *
 * @param {string} name
 * @returns {{major: number, minor: number}}
 */
function parseJdkVersion(name) {
  const s = String(name === undefined || name === null ? '' : name).trim();
  const m = /(\d+)(?:[._\-](\d+))?(?:[._\-](\d+))?/.exec(s);
  if (!m) return { major: 0, minor: 0 };
  const first = Number(m[1]);
  const second = m[2] === undefined ? 0 : Number(m[2]);
  const third = m[3] === undefined ? 0 : Number(m[3]);
  // 1.8.0_x 这种老命名：真正的 feature 版本在第二段
  if (first === 1 && m[2] !== undefined) return { major: second, minor: third };
  return { major: first, minor: second };
}

/**
 * 找所有已安装的 JDK。
 * @returns {{version: number, major: number, minor: number, home: string, name: string}[]} 按版本降序
 */
function listJdks() {
  const roots = ['D:\\Java', 'C:\\Program Files\\Java', 'C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Microsoft'];
  const out = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const home = path.join(root, ent.name);
      const javaExe = path.join(home, 'bin', 'java.exe');
      if (!fs.existsSync(javaExe)) continue;
      // 从目录名猜版本：jdk-17 / jdk1.8.0_371 / jdk-17.0.12 / jdk-11.0.2
      const v = parseJdkVersion(ent.name);
      /**
       * version 保持数字（界面里 `JDK ${j.version}` 直接显示，改成对象会显示 [object Object]），
       * major/minor 是给比较和匹配用的成对字段。
       */
      out.push({ version: v.major, major: v.major, minor: v.minor, home, name: ent.name });
    }
  }
  /**
   * 同版本里把 jdk- 排在 jre- 前面：Maven 要的是 JDK（javac），
   * 只装了 JRE 的目录给了它，编译一样会失败（顺带说明，这里不硬过滤，
   * 因为有些机器目录名就叫 jre 但其实是完整 JDK）。
   */
  const rank = (j) => (/^jre/i.test(String(j.name)) ? 1 : 0);
  return out.sort(
    (a, b) => b.major - a.major || b.minor - a.minor || rank(a) - rank(b) || String(a.name).localeCompare(String(b.name))
  );
}

/**
 * 探测 JAVA_HOME。
 *
 * 为什么需要：Maven 用 JAVA_HOME 决定 JDK 版本，不是 PATH 里的 java。
 * 用户系统里 JAVA_HOME 可能指向 JDK 8，而项目要求 17 → 编译报「无效目标发行版」。
 *
 * @param {number} [wantVersion] 项目要求的 Java 版本（从 pom.xml 读）
 * @returns {string} JAVA_HOME 路径
 */
function detectJavaHome(wantVersion) {
  const jdks = listJdks();

  // 1. 项目要求了版本 → 找匹配的（比较 major：pom 里写 8，目录可能叫 jdk1.8.0_371）
  const want = Number(wantVersion) || 0;
  if (want) {
    const hit = jdks.find((j) => j.major === want);
    if (hit) return hit.home;
  }

  // 2. 环境变量
  const fromEnv = process.env.JAVA_HOME || '';
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'bin', 'java.exe'))) return fromEnv;

  // 3. 从 java 路径反推
  const javaPath = detect('java');
  if (javaPath) {
    const home = path.dirname(path.dirname(javaPath));
    if (fs.existsSync(path.join(home, 'bin', 'java.exe'))) return home;
  }

  // 4. 最高版本
  return jdks.length ? jdks[0].home : '';
}

/**
 * 从 pom.xml 读项目要求的 Java 版本。
 * @param {string} projectDir
 * @returns {number} 版本号，读不到返回 0
 */
function readJavaVersion(projectDir) {
  try {
    const pom = fs.readFileSync(path.join(projectDir, 'pom.xml'), 'utf8');
    // <java.version>17</java.version> 或 <maven.compiler.source>17</maven.compiler.source>
    const m = /<(?:java\.version|maven\.compiler\.(?:source|target|release))>\s*(\d+)/.exec(pom);
    return m ? Number(m[1]) : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 找所有已安装的 Python。
 *
 * 常见位置：
 *   - PATH 里的 python / python3
 *   - %LOCALAPPDATA%\Programs\Python\Python3xx
 *   - D:\python / C:\Python3xx
 *   - py launcher（Windows）
 *
 * @returns {{version: string, path: string, name: string}[]} 按版本降序
 */
function listPythons() {
  const out = [];
  const seen = new Set();

  const push = (exePath, name) => {
    if (!exePath || seen.has(exePath)) return;
    try {
      if (!fs.existsSync(exePath)) return;
    } catch (e) {
      return;
    }
    seen.add(exePath);
    // 从路径猜版本：Python312 / python3.12 / python.exe
    const m = /(?:Python|python)[- ]?(\d+)\.(\d+)/i.exec(exePath) || /Python(\d)(\d+)/i.exec(exePath);
    const version = m ? `${m[1]}.${m[2]}` : '';
    out.push({ version, path: exePath, name: name || path.basename(exePath) });
  };

  // 1. PATH 里的
  push(detect('python'), 'python');
  push(detect('python3'), 'python3');

  // 2. 常见安装目录
  const roots = [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python'),
    'D:\\python',
    'C:\\Python312',
    'C:\\Python311',
    'C:\\Python310'
  ];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        push(path.join(root, ent.name, 'python.exe'), ent.name);
      } else if (/^python\.exe$/i.test(ent.name)) {
        push(path.join(root, ent.name), path.basename(root));
      }
    }
  }

  // 路径里没版本号的，跑一次 --version 拿（同步，最多 2 秒）
  for (const item of out) {
    if (item.version) continue;
    try {
      const res = require('child_process').spawnSync(item.path, ['--version'], {
        timeout: 2000,
        encoding: 'utf8',
        windowsHide: true
      });
      const text = String(res.stdout || '') + String(res.stderr || '');
      const m = /Python\s+(\d+)\.(\d+)/i.exec(text);
      if (m) item.version = `${m[1]}.${m[2]}`;
    } catch (e) {
      /* ignore */
    }
  }

  // 按版本降序（空版本排最后）
  return out.sort((a, b) => {
    const va = a.version ? Number(a.version.split('.')[0]) * 100 + Number(a.version.split('.')[1] || 0) : -1;
    const vb = b.version ? Number(b.version.split('.')[0]) * 100 + Number(b.version.split('.')[1] || 0) : -1;
    return vb - va;
  });
}

/**
 * 探测 Playwright 浏览器缓存。
 *
 * Java 和 Python 的 Playwright 共享同一个缓存目录：
 *   Windows: %LOCALAPPDATA%\ms-playwright
 *   macOS:   ~/Library/Caches/ms-playwright
 *   Linux:   ~/.cache/ms-playwright
 *
 * @returns {{found: boolean, dir: string, browsers: {name: string, size: number}[], totalSize: number}}
 */
function detectPlaywrightBrowsers() {
  const isWin = process.platform === 'win32';
  const dir = isWin
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
      : path.join(os.homedir(), '.cache', 'ms-playwright');

  if (!fs.existsSync(dir)) return { found: false, dir, browsers: [], totalSize: 0 };

  const browsers = [];
  let totalSize = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { found: false, dir, browsers: [], totalSize: 0 };
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    // 跳过 .links / .settings 这类元数据目录
    if (ent.name.startsWith('.')) continue;
    // 只认 chromium-* / firefox-* / webkit-*
    if (!/^(chromium|firefox|webkit)/i.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    let size = 0;
    try {
      size = dirSize(full);
    } catch (e) {
      size = 0;
    }
    browsers.push({ name: ent.name, size });
    totalSize += size;
  }

  return { found: browsers.length > 0, dir, browsers, totalSize };
}

/** 递归算目录大小（字节） */
function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) total += dirSize(full);
      else total += fs.statSync(full).size;
    } catch (e) {
      /* ignore */
    }
  }
  return total;
}

function detectAll() {
  return {
    java: detect('java'),
    python: detect('python'),
    mvn: detect('mvn'),
    javaHome: detectJavaHome(),
    playwright: detectPlaywrightBrowsers(),
    jmeter: '' // 由调用方从 settings 里取
  };
}

/**
 * 跑一个命令，流式回调输出。
 *
 * @param {object} opts
 * @param {string} opts.cmd 可执行文件
 * @param {string[]} opts.args 参数
 * @param {string} [opts.cwd] 工作目录
 * @param {object} [opts.env] 额外环境变量
 * @param {number} [opts.timeout] 超时（毫秒）
 * @param {(chunk: {stream: 'stdout'|'stderr', text: string}) => void} opts.onData 输出回调
 * @param {(result: {code: number|null, signal: string|null, duration: number, timedOut: boolean, error?: string}) => void} opts.onExit 退出回调
 *   error 只在「spawn 本身就抛了」（cmd 不存在等同步异常）时出现：
 *   那种情况没有子进程，拿不到 code / signal，只能把 message 带出去。
 * @returns {string} 运行 id（可用于 cancel）
 */
function run(opts) {
  const id = `run-${++seq}-${Date.now()}`;
  const started = Date.now();
  const timeout = opts.timeout || DEFAULT_TIMEOUT;

  // Windows 的 .cmd / .bat 必须经 cmd.exe（Node 不允许直接执行批处理），
  // 但**不能**开 shell 模式 —— 那条路上 argv 会被拼成一串、参数不转义，
  // 等于把调用方传进来的值当命令执行。这里改成显式 cmd.exe + 逐项加引号。
  const isWin = process.platform === 'win32';
  const isBatch = isWin && /\.(cmd|bat)$/i.test(opts.cmd);

  let proc;
  try {
    if (isBatch) {
      const inv = buildCmdExeInvocation(opts.cmd, opts.args || []);
      proc = spawn(inv.file, inv.args, {
        cwd: opts.cwd || process.cwd(),
        env: Object.assign({}, process.env, opts.env || {}),
        windowsVerbatimArguments: true,
        windowsHide: true
      });
    } else {
      proc = spawn(opts.cmd, opts.args || [], {
        cwd: opts.cwd || process.cwd(),
        env: Object.assign({}, process.env, opts.env || {}),
        windowsHide: true
      });
    }
  } catch (e) {
    opts.onExit({ code: -1, signal: null, duration: 0, timedOut: false, error: String(e && e.message) });
    return id;
  }

  let timedOut = false;

  // 超时 kill（连进程树一起杀，见 killTree）
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc);
  }, timeout);

  /**
   * 输出解码（P2：跨块多字节字符）。
   *
   * 老实现是 `chunk.toString('utf8')` —— 一个中文字符 3 个字节，
   * 如果 stdout 的块边界正好切在它中间，两块各解一次就是两个 U+FFFD（界面上的「锟斤拷」）。
   * StringDecoder 会把不完整的尾巴**留到下一块**再拼，这才是流式解码的正确姿势。
   *
   * 为什么还留着 GBK 回退：Windows 控制台上有些程序（含 mvn 的输出转发）
   * 吐的是 GBK 字节，UTF-8 解出来是替换符，那就按块退回 GBK —— 这条路上
   * 跨块的多字节字符仍可能坏（GBK 是 2 字节，边界更密），但那是「源程序编码」问题，
   * 不是这次要修的 P2；至少不会因为解码状态被污染而越错越多。
   */
  const decodeChunk = (decoder, buf) => {
    const text = decoder.write(buf);
    if (text.indexOf('\uFFFD') < 0) return text;
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch (e) {
      return text;
    }
  };
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');

  proc.stdout.on('data', (buf) => {
    opts.onData({ stream: 'stdout', text: decodeChunk(stdoutDecoder, buf) });
  });
  proc.stderr.on('data', (buf) => {
    opts.onData({ stream: 'stderr', text: decodeChunk(stderrDecoder, buf) });
  });

  /**
   * 收尾只允许发生一次。
   *
   * 真实 bug：spawn 失败时 `error` 会先触发、随后 `close` 也可能触发，
   * 两个监听各自调一次 onExit → 前端收到两条 `runner:exit`，
   * 完成 toast 弹两次、状态被写两遍。这里用 settled 标志把收尾收口成一条路。
   */
  let settled = false;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    running.delete(id);
    // 解码器里可能还压着半个多字节字符（进程被杀在字符中间）：冲出来再收尾，
    // 不然最后一行输出会少半句
    try {
      const restOut = stdoutDecoder.end();
      if (restOut) opts.onData({ stream: 'stdout', text: restOut });
      const restErr = stderrDecoder.end();
      if (restErr) opts.onData({ stream: 'stderr', text: restErr });
    } catch (e) {
      /* 解码器收尾失败不影响退出回调 */
    }
    opts.onExit(result);
  };

  proc.on('error', (err) => {
    finish({
      code: -1,
      signal: null,
      duration: Date.now() - started,
      timedOut,
      error: String(err && err.message)
    });
  });

  proc.on('close', (code, signal) => {
    finish({
      code,
      signal,
      duration: Date.now() - started,
      timedOut
    });
  });

  running.set(id, { proc, timer });
  return id;
}

/**
 * 取消一个正在跑的任务。
 * @param {string} id
 * @returns {boolean} 是否找到并取消
 */
function cancel(id) {
  const hit = running.get(id);
  if (!hit) return false;
  // 取消也要杀整棵树：否则孙子进程留在后台继续占端口
  killTree(hit.proc);
  clearTimeout(hit.timer);
  running.delete(id);
  return true;
}

/** 现在有几个任务在跑（退出流程用它决定「要不要拦一下等杀干净」） */
function runningCount() {
  return running.size;
}

/**
 * 取消所有正在跑的任务（**进程退出时调用**）。
 *
 * M2：这个函数以前全仓零调用点 —— 于是在跑的 Maven / JMeter 子进程树
 * 在主进程退出后继续活着，占着 target/ 和端口，下次启动直接报文件占用。
 *
 * 返回 Promise：`taskkill /T /F` 是异步子进程，调用方（main.js 的 before-quit）
 * 必须等它收工再退出，否则等于没杀。
 *
 * @returns {Promise<number>} 真正杀掉的任务数
 */
function cancelAll() {
  const ids = Array.from(running.keys());
  const kills = [];
  for (const id of ids) {
    const hit = running.get(id);
    if (!hit) continue;
    // 取消也要杀整棵树：否则孙子进程留在后台继续占端口
    kills.push(killTreeAsync(hit.proc));
    clearTimeout(hit.timer);
    running.delete(id);
  }
  return Promise.all(kills).then(() => ids.length);
}

module.exports = {
  run,
  cancel,
  cancelAll,
  runningCount,
  killTree,
  killTreeAsync,
  detect,
  detectAll,
  detectJavaHome,
  detectPlaywrightBrowsers,
  listJdks,
  parseJdkVersion,
  listPythons,
  readJavaVersion,
  DEFAULT_TIMEOUT
};
