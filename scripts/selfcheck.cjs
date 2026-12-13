/**
 * 提交前自检：把「踩过的坑」变成可执行检查。
 *
 * 名字说明：叫 selfcheck 而不是 preflight —— 因为 scripts/lib/preflight.cjs 已经存在
 * （那个是「env 档的环境变量前置检查」），两个 preflight 会让人分不清（坑 #103 通道撞名的同类问题）。
 *
 * 为什么需要这个：
 *   144 条踩坑笔记里，「怎么防」大多是「要注意 xxx」的文字提醒，
 *   下一轮对话就忘（坑 #18 自己都这么写）。这个脚本把能自动化的那部分做成硬检查。
 *
 * 用法：
 *   node scripts/selfcheck.cjs              # 全部检查
 *   node scripts/selfcheck.cjs --fix-hint   # 错误时给修复提示
 *   node scripts/selfcheck.cjs --json       # 机器可读
 *
 * 检查项（每条对应一个踩过的坑）：
 *   1. 类型与未定义标识符 → #115 调了从未定义也没导入的函数（esbuild 不查，运行时才炸）
 *   2. 前端越界           → #121 shared/ 带 Node 依赖，前端一 import 就构建失败
 *   3. 脚本语法           → #8  临时脚本写坏（含中文/引号的 node -e 教训）
 *   4. 硬编码本机路径     → #14 测试写死绝对路径，换机器就红
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = [];

function add(level, check, file, line, message, hint) {
  results.push({ level, check, file, line, message, hint });
}

/* ============================================================
 * 1. 类型检查（用真正的 tsc，不用自制扫描器）
 *
 * 为什么不用正则扫「未定义调用」：
 *   试过，误报率 90%+（async ( / 类方法 / props 解构 全被当调用）。
 *   假警报比没有检查更糟 —— 人会学会忽略它。
 *
 * 只报「关键错误码」，其余（类型推断/环境缺失）忽略：
 *   因为项目本来就不做类型检查（esbuild 转译），
 *   我们只要它能抓住「代码根本跑不起来」的那类问题。
 * ============================================================ */
const CRITICAL_CODES = {
  1003: '语法错误',
  1005: '语法错误（缺分号/括号）',
  1109: '表达式预期',
  1160: '未闭合的模板字符串',
  2300: '重复声明同一个标识符',
  2304: '找不到这个名字（没导入/拼错）',
  2440: '重复的 import',
  2451: '重复定义',
  2552: '调用时缺参数',
  2554: '参数个数不对',
  2555: '参数个数不对',
  2732: '找不到模块'
};

function checkTypes() {
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) {
    add('warn', '类型检查', 'tsconfig.preflight.json', 0, '没装 typescript，跳过类型检查',
      'npm install -D typescript');
    return;
  }

  let out = '';
  try {
    out = execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.preflight.json', '--noEmit'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe'
    });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }

  const lines = out.split('\n');
  for (const l of lines) {
    const m = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/.exec(l.trim());
    if (!m) continue;
    const code = parseInt(m[4].replace('TS', ''), 10);
    if (!CRITICAL_CODES[code]) continue;
    add('error', '类型检查', m[1], +m[2], '[' + m[4] + ' ' + CRITICAL_CODES[code] + '] ' + m[5],
      '这类错误意味着代码跑不起来。对应坑 #115（esbuild 不查未定义标识符）');
  }
}

/* ============================================================
 * 2. 前端越界（#121）
 *
 * src/ 里 import 的 shared/ 模块，不能 require Node 内置或 Node-only 包。
 * 这条 tsc 查不出来（它是运行时/打包时的约束）。
 * ============================================================ */
const NODE_ONLY = ['fs', 'path', 'os', 'child_process', 'crypto', 'http', 'https', 'net', 'ejs', 'electron'];

function findFrontendImports() {
  const files = [];
  function walk(dir) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = dir + '/' + e.name;
      if (e.isDirectory()) {
        if (/node_modules|dist/.test(e.name)) continue;
        walk(rel);
      } else if (/\.(tsx?|jsx?)$/.test(e.name)) {
        files.push(rel);
      }
    }
  }
  walk('src');

  const graph = new Map();
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const re = /from\s+['"]([^'"]*shared[^'"]*)['"]/g;
    let m;
    while ((m = re.exec(src))) {
      const hit = /shared\/([\w.-]+)/.exec(m[1]);
      if (!hit) continue;
      const key = 'shared/' + hit[1];
      if (!graph.has(key)) graph.set(key, new Set());
      graph.get(key).add(f);
    }
  }

  for (const [mod, users] of graph) {
    const p = path.join(ROOT, mod);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');
    const reqRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    const bad = new Set();
    while ((m = reqRe.exec(src))) {
      const dep = m[1].replace(/^node:/, '');
      if (NODE_ONLY.includes(dep)) bad.add(dep);
    }
    for (const dep of bad) {
      add('error', '前端越界', mod, 0,
        '含 Node 依赖「' + dep + '」，但被前端 import：' + [...users].slice(0, 3).join(', '),
        '拆成零依赖模块，或只让主进程 require。对应坑 #121');
    }
  }
}

/* ============================================================
 * 3. 脚本语法（#8）
 * ============================================================ */
/**
 * 主进程内核的类型检查（P1-12，v0.92.1）。
 *
 * 背景：渲染层有 tsc 兜着，主进程 700KB 一行都没查过。整个 electron/ipc 打开是 540 个错
 * （模块依赖都没标类型），只能渐进。这里先钉住「所有通道都会经过」的两个文件：
 * ipc-errors.js（错误整形）与 ipc-guard.js（唯一注册入口）。
 *
 * 判据用「退出码 + 错误行」而不是只看退出码：tsc 有些情况会 exit 0 但打进 stderr。
 */
/**
 * 主进程 checkJs 的**错误基线**（v0.100.0）。
 *
 * 为什么用基线而不是「必须 0 错」：
 *   把 `electron/**` 全量纳入 checkJs 之后有 159 个错，分几批清要好几轮。
 *   门禁不能等清完才开 —— 那期间的错误里会混进**新增**的，没人看得见。
 *   基线的作用：立刻拦住新增，同时允许逐步减少。
 *
 * 规则：
 *   · 当前 > 基线 → 红（有人加了新的，去修）
 *   · 当前 = 基线 → 绿
 *   · 当前 < 基线 → 绿，并提示「可以调低基线了」
 *   · **基线只许降不许升**；真要调高，在下面写清理由（review 时会被问）
 *
 * 调低记录：
 *   v0.100.0 建基线时 159（四路并行清理中）→ 同一版本内清到 0，基线随之归零。
 *   现在就是「必须 0 错」：基线机制保留着，将来若有历史遗留再临时抬高，但要写理由。
 */
const CHECKJS_BASELINE = 0;

function checkMainTypes() {
  const cfg = path.join(ROOT, 'tsconfig.preflight-main.json');
  if (!fs.existsSync(cfg)) {
    add('warn', '主进程类型', 'tsconfig.preflight-main.json', 0, '配置文件不见了，跳过主进程类型检查');
    return;
  }
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  let text = "";
  try {
    // tsc 有错时退出码非 0，execFileSync 会抛；错误信息在 err.stdout 里
    execFileSync(process.execPath, [tscBin, '-p', cfg, '--noEmit'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    text = String((e && e.stdout) || "") + String((e && e.stderr) || "");
  }
  const lines = text.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
  for (const line of lines.slice(0, 20)) {
    const m = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line.trim());
    if (!m) {
      add('error', '主进程类型', 'electron/ipc', 0, line.trim().slice(0, 180));
      continue;
    }
    add('error', '主进程类型', m[1], +m[2], '[' + m[3] + '] ' + m[4], '这两个文件是所有 IPC 通道的公共内核，类型错了影响面是全局的');
  }
  /*
   * v0.100.0：基线比较（见 CHECKJS_BASELINE 的注释）。
   * 逐条错误已经 add 了，这里再给一条汇总，说明「是新增还是存量」。
   */
  const total = lines.length;
  if (total > CHECKJS_BASELINE) {
    add('error', '主进程类型', 'electron/', 0,
      '新增了 ' + (total - CHECKJS_BASELINE) + ' 个类型错误（基线 ' + CHECKJS_BASELINE + '，当前 ' + total + '）：先修掉新加的这些');
  } else if (total < CHECKJS_BASELINE) {
    add('warn', '主进程类型', 'scripts/selfcheck.cjs', 0,
      '类型错误比基线少了 ' + (CHECKJS_BASELINE - total) + ' 个（基线 ' + CHECKJS_BASELINE + '，当前 ' + total + '）：可以把 CHECKJS_BASELINE 调低到 ' + total);
  }

  if (lines.length > 20) {
    add('error', '主进程类型', 'electron/ipc', 0, '还有 ' + (lines.length - 20) + ' 条没列出来，先修前面这些');
  }
}

/**
 * 设置项接线自检（P1-10 前置，v0.92.1；v0.95.0 改成查唯一事实源）。
 *
 * 一个设置从「界面能改」到「真的生效」要经过：
 *   schema 里那条登记 → ipc-settings.js 的写库白名单 → main.js 的默认值
 *   → shared-helpers.js 的下发归一 → 渲染层消费者。
 *
 * v0.95.0 之前前三处都是手写的长清单，要人工对齐，漏一处不报错、只表现为
 * 「设置了不生效」——最难查的那类。现在前三处全部从 shared/settings-schema.js
 * 派生，**清单搬家了，所以这个检查的重点也变了**：
 *   ① 白名单里的每个键都要有默认值（schema 里 default 必须存在）；
 *   ② 不在白名单里的键必须显式 writable:false + 写清 why（豁免要留痕，不能靠沉默）；
 *   ③ 每个白名单键至少要在 src/ 里被引用一次（否则存进去了也没人读）；
 *   ④ 三处必须**真的**从 schema 派生 —— 谁又抄回一份手写清单，这里就红；
 *   ⑤ 「会被真的执行」的 4 个路径键，schema 与 shared-helpers.EXEC_SETTING_RULES 键集一致；
 *   ⑥ publicSettingsOf 实际吐出来的键 = schema 里标了 public 的键（防止归一里漏键）。
 */
function checkSettingsWiring() {
  const readFile = (p) => fs.readFileSync(p, 'utf8');
  const schemaPath = path.join(ROOT, 'shared', 'settings-schema.js');
  if (!fs.existsSync(schemaPath)) {
    add('error', '设置接线', 'shared/settings-schema.js', 0,
      '设置项的唯一事实源不见了（键清单/默认值/归一都在这张表上）');
    return;
  }
  let schema = null;
  try {
    schema = require(schemaPath);
  } catch (e) {
    add('error', '设置接线', 'shared/settings-schema.js', 0, '加载失败：' + (e && e.message));
    return;
  }

  const { SETTINGS, DEFAULTS, ALLOWED_KEYS, PUBLIC_KEYS, EXEC_KEYS } = schema;
  const keys = Object.keys(SETTINGS || {});
  if (!keys.length) {
    add('error', '设置接线', 'shared/settings-schema.js', 0, 'SETTINGS 是空的，跳到下面的检查没有意义');
    return;
  }

  /* ① 白名单里的键必须有默认值（新装用户读到 undefined = 界面一片空） */
  for (const k of ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, k)) {
      add('error', '设置接线', 'shared/settings-schema.js', 0,
        '白名单里有 ' + k + '，但 DEFAULTS 没有它的默认值（新装用户读到 undefined）');
    }
  }

  /*
   * ② 不在白名单里的键，必须**明说**自己不接受写入，并写清为什么。
   * 重构前这里是硬编码的 INTERNAL_KEYS = {pin, trayHintShown}；
   * 现在豁免跟着键走（writable:false + why），再加一个内部键不用改这个脚本。
   */
  const allowedSet = new Set(ALLOWED_KEYS);
  for (const k of keys) {
    const spec = SETTINGS[k] || {};
    if (!allowedSet.has(k) && spec.writable !== false) {
      add('error', '设置接线', 'shared/settings-schema.js', 0,
        'SETTINGS 有 ' + k + '，但它既不在 ALLOWED_KEYS 里也没标 writable:false（界面上改了存不进去）');
    }
    if (spec.writable === false && !spec.why) {
      add('error', '设置接线', 'shared/settings-schema.js', 0,
        k + ' 标了 writable:false（不给界面写），但没写 why —— 豁免必须留一行理由，否则下一个人会以为忘了加白名单');
    }
    // 默认值必须真的登记过（undefined 也算漏登记：新装用户读到的就是 undefined）
    if (!Object.prototype.hasOwnProperty.call(spec, 'default')) {
      add('error', '设置接线', 'shared/settings-schema.js', 0, k + ' 没有 default（DEFAULTS 会漏掉它）');
    }
  }

  /* ③ 每个白名单键至少有一个渲染层消费者（否则就是死设置） */
  /* 自备一个递归收集：selfcheck 里没有现成的 walk（原来只在 findFrontendImports 内部有） */
  const collect = (dir, out) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) collect(p, out);
      else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  const srcFiles = collect(path.join(ROOT, 'src'), []);
  const srcText = srcFiles.map((p) => readFile(p)).join('\n');
  for (const k of ALLOWED_KEYS) {
    if (srcText.indexOf(k) < 0) {
      add('error', '设置接线', 'src/', 0, '设置项 ' + k + ' 在主进程能存，但 src/ 里没有任何地方读它（死设置）');
    }
  }

  /*
   * ④ 三处必须真的从 schema 派生。
   * 这是这次重构最容易被下一次改动悄悄推翻的地方：谁在 IPC / main 里
   * 再抄一份 ['autoLockMinutes', …] 或 { autoLockMinutes: 10, … }，
   * 两份就会开始漂移，而这个检查是唯一能当场发现的地方。
   */
  const ipcSrc = readFile(path.join(ROOT, 'electron', 'ipc', 'ipc-settings.js'));
  if (!/require\(\s*'\.\.\/\.\.\/shared\/settings-schema'\s*\)/.test(ipcSrc)) {
    add('error', '设置接线', 'electron/ipc/ipc-settings.js', 0, '没有 require shared/settings-schema（白名单断线了）');
  }
  if (/const\s+allowed\s*=\s*\[/.test(ipcSrc)) {
    add('error', '设置接线', 'electron/ipc/ipc-settings.js', 0,
      '又出现手写的 allowed 数组了 —— 白名单只能从 schema 的 ALLOWED_KEYS 派生');
  }
  const mainSrc = readFile(path.join(ROOT, 'electron', 'main.js'));
  if (!/require\(\s*'\.\.\/shared\/settings-schema'\s*\)/.test(mainSrc)) {
    add('error', '设置接线', 'electron/main.js', 0, '没有 require shared/settings-schema（默认值断线了）');
  }
  if (/const\s+DEFAULT_SETTINGS\s*=\s*\{/.test(mainSrc)) {
    add('error', '设置接线', 'electron/main.js', 0,
      'main.js 里又出现手写的 DEFAULT_SETTINGS 字面量了 —— 默认值只能取 schema 的 DEFAULTS');
  }
  const helpersSrc = readFile(path.join(ROOT, 'electron', 'shared-helpers.js'));
  if (!/settingsSchema\.publicSettingsOf\(settings\)/.test(helpersSrc)) {
    add('error', '设置接线', 'electron/shared-helpers.js', 0,
      'publicSettings() 没有走 schema 的 publicSettingsOf（归一清单断线了）');
  }

  /* ⑤ 「会被真的执行」的 4 个路径：schema 的标记必须和真校验器同一套键 */
  const execBlock = /const EXEC_SETTING_RULES = \{([\s\S]*?)\n\};/.exec(helpersSrc);
  if (!execBlock) {
    add('error', '设置接线', 'electron/shared-helpers.js', 0, '没找到 EXEC_SETTING_RULES（可执行路径的真校验器不见了）');
  } else {
    const execKeys = [...execBlock[1].matchAll(/^\s{2}([A-Za-z0-9_]+):\s*\{/gm)].map((m) => m[1]);
    const schemaSet = new Set(EXEC_KEYS);
    const realSet = new Set(execKeys);
    for (const k of execKeys) {
      if (!schemaSet.has(k)) {
        add('error', '设置接线', 'shared/settings-schema.js', 0, k + ' 在 EXEC_SETTING_RULES 里，但 schema 没标 exec:true');
      }
    }
    for (const k of EXEC_KEYS) {
      if (!realSet.has(k)) {
        add('error', '设置接线', 'electron/shared-helpers.js', 0, k + ' 在 schema 里标了 exec:true，但 EXEC_SETTING_RULES 没有它（校验会被跳过）');
      }
    }
  }

  /* ⑥ 实际下发出来的键必须正好是标了 public 的那些（多一个 = 泄露内部状态，少一个 = 界面读到 undefined） */
  let emitted = [];
  try {
    emitted = Object.keys(schema.publicSettingsOf({}));
  } catch (e) {
    add('error', '设置接线', 'shared/settings-schema.js', 0, 'publicSettingsOf({}) 抛错：' + (e && e.message));
  }
  const emittedSet = new Set(emitted);
  for (const k of PUBLIC_KEYS) {
    if (!emittedSet.has(k)) {
      add('error', '设置接线', 'shared/settings-schema.js', 0, k + ' 标了 public，但 publicSettingsOf 没吐出来（归一里漏了）');
    }
  }
  for (const k of emitted) {
    if (PUBLIC_KEYS.indexOf(k) < 0) {
      add('error', '设置接线', 'shared/settings-schema.js', 0, 'publicSettingsOf 吐出了 ' + k + '，但它没标 public（内部状态不该下发）');
    }
  }
}

/**
 * 样式聚合文件与片段的一致性（P2 · styles.css 拆分，v0.92.2）。
 *
 * 拆分方案是「片段是源、src/styles.css 是生成物」（29 个套件都读聚合文件，
 * 让它们改读片段没有收益只有改动面）。代价是多了一个能漂移的地方：
 * 有人手改了聚合文件、或改了片段忘了重拼。这里把漂移变成红灯。
 */
function checkStylesAggregate() {
  const buildStyles = require(path.join(ROOT, 'scripts', 'build-styles.cjs'));
  const expected = buildStyles.compose();
  if (!expected) {
    add('error', '样式聚合', 'src/styles/', 0, '片段缺失，拼不出聚合文件（检查 src/styles/ 下的 5 个片段）');
    return;
  }
  const actual = fs.readFileSync(buildStyles.OUT, 'utf8');
  if (actual !== expected) {
    add('error', '样式聚合', 'src/styles.css', 0, '聚合文件与片段拼接结果不一致（改了片段忘了 npm run build:styles？）', '跑 npm run build:styles 重拼');
  }
}

/**
 * 文档相对链接可达性（P2 · 文档拆分，v0.92.2）。
 *
 * 拆分把内容挪到了 docs/changelog.md 与 docs/pitfalls/README.md，
 * 而 docs/ 之间互相引用很多（「见 §8」「见 §12」）。以后谁再挪文件，
 * 链接就会指向不存在的路径 —— 接手的人点进去 404，比没文档更糟。
 */
function checkDocsLinks() {
  const docsDir = path.join(ROOT, 'docs');
  const mdFiles = [];
  const collectMd = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) collectMd(p);
      else if (e.name.endsWith(".md")) mdFiles.push(p);
    }
  };
  collectMd(docsDir);
  mdFiles.push(path.join(ROOT, 'README.md'));

  let bad = 0;
  for (const file of mdFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const links = [...text.matchAll(/\]\((\.{1,2}\/[^)#\s]+)\)/g)].map((m) => m[1]);
    for (const link of links) {
      const target = path.resolve(path.dirname(file), link);
      if (!fs.existsSync(target)) {
        add('error', '文档链接', path.relative(ROOT, file), 0, '引用了不存在的文件：' + link);
        bad += 1;
      }
    }
  }
  return bad;
}

/**
 * 构建输入清单的自证（v0.96.0）。
 *
 * scripts/lib/artifacts.cjs 里有一份「后端专用 shared 模块」清单：改它们不需要重建渲染包。
 * 这条检查保证那份清单**不会变成漏检后门** —— 一旦清单里的文件被 src/ 引用了，立刻红。
 */
function checkBuildInputs() {
  const artifacts = require(path.join(ROOT, 'scripts', 'lib', 'artifacts.cjs'));
  const problems = artifacts.verifyBackendOnlyList();
  for (const p of problems) add('error', '构建输入', 'shared/', 0, p);
}

/**
 * 共享层边界（评审 P2 第 14 条，v0.99.0）。
 *
 * 背景：`shared/` 里混着两类模块 ——
 *   · 前后端共用的纯函数（可以被 src/ import）
 *   · 只有主进程能用的（require 了 fs/path/ejs，浏览器里跑不了）
 * 渲染层误引后者的后果：ejs/fs 被打进浏览器包，包变大且运行到那行才炸，
 * 而**构建不会报错**。这条规矩以前靠 5 个文件各写一遍注释维持，说明撞过 5 次。
 *
 * 现在把它变成断言：src/ 里不许出现对这些模块的 import。
 * 同时反向自证：清单里的模块必须**真的**依赖 node 内建 —— 否则清单过期，应当删掉。
 */
const SHARED_BACKEND_ONLY = [
  { rel: 'shared/codegen.js', why: "顶部 require('ejs') → fs，渲染层一引就把模板引擎打进浏览器包" },
  { rel: 'shared/runners.js', why: "require('path')，浏览器里没有 path" }
];

/** node 内建 / 后端专属依赖：出现在 shared 模块里就说明它不能进浏览器 */
const NODE_ONLY_DEPS = ['fs', 'path', 'os', 'child_process', 'ejs', 'js-yaml', 'electron'];

function checkSharedBoundary() {
  /* ① 反向自证：清单里的模块必须真的 require 了 node 内建 */
  for (const item of SHARED_BACKEND_ONLY) {
    const abs = path.join(ROOT, item.rel.split('/').join(path.sep));
    if (!fs.existsSync(abs)) {
      add('error', '共享层边界', item.rel, 0, '清单里的文件不存在了（改名或删除），请更新 SHARED_BACKEND_ONLY');
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    const hasNodeOnly = NODE_ONLY_DEPS.some((d) => new RegExp("require\\(\\s*'" + d + "'\\s*\\\)").test(text));
    if (!hasNodeOnly) {
      add('warn', '共享层边界', item.rel, 0, '清单说它是后端专用，但它已经不 require 任何 node 内建了 —— 可能可以放开给渲染层，请复核后更新清单');
    }
  }

  /* ② 正向禁令：src/ 里不许 import 这些模块 */
  const collect = (dir, out) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) collect(p, out);
      else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  const srcFiles = collect(path.join(ROOT, 'src'), []);
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const item of SHARED_BACKEND_ONLY) {
      const base = item.rel.split('/').pop().replace(/\.js$/, '');
      /* 匹配 import ... from "<任意相对路径>/<base>" 与 require("<...>/<base>") */
      const re = new RegExp('(?:from|require\\()\\s*[\'"]\\S*' + base + '[\'"]');
      if (re.test(text)) {
        add('error', '共享层边界', path.relative(ROOT, file), 0, '渲染层 import 了后端专用模块 ' + item.rel + '：' + item.why);
      }
    }
  }
}

function checkScriptSyntax() {
  const files = [];
  const scriptsDir = path.join(ROOT, 'scripts');
  for (const f of fs.readdirSync(scriptsDir)) {
    if (/\.(cjs|mjs)$/.test(f)) files.push(path.join(scriptsDir, f));
  }

  // 最近 1 天的 _scratch 脚本（临时脚本最容易写坏）
  // 为什么只扫 1 天：翻旧账没意义（两天前的坏脚本早就是废弃产物），
  // 而且一上来报一堆历史错误会让人直接忽略这个工具 —— 假警报比没有检查更糟。
  // 注意层级：ROOT 是 Project/test-tool，_scratch 在工作区根（再上两级）
  const scratch = path.resolve(ROOT, '..', '..', '_scratch');
  if (fs.existsSync(scratch)) {
    const cutoff = Date.now() - 1 * 864e5;
    for (const d of fs.readdirSync(scratch)) {
      const abs = path.join(scratch, d);
      if (!fs.statSync(abs).isDirectory()) continue;
      for (const f of fs.readdirSync(abs)) {
        if (!/\.(cjs|mjs)$/.test(f)) continue;
        const fp = path.join(abs, f);
        if (fs.statSync(fp).mtimeMs < cutoff) continue;
        files.push(fp);
      }
    }
  }

  let bad = 0;
  for (const abs of files) {
    try {
      execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
    } catch (e) {
      const msg = String(e.stderr || e.message)
        .split('\n')
        .filter((l) => l.trim())
        .slice(0, 3)
        .join(' ');
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      add('error', '脚本语法', rel, 0, msg.slice(0, 180),
        '这是「写完没跑一遍」的典型。对应坑 #8：临时脚本一律写成 .cjs 文件，别用 node -e');
      bad++;
    }
  }
  return { checked: files.length, bad };
}

/* ============================================================
 * 4. 硬编码本机路径（#14）
 *
 * 只报「这个路径在你机器上真的存在」的情况。
 * 为什么要这样：测试里故意用了大量假路径（D:/nonexistent-xyz、D:\不存在的目录、
 * C:\Windows\System32\cmd.exe 用于注入测试），全报的话 51 条警告里 48 条是误报。
 * 假警报比没有检查更糟 —— 人会学会忽略它。
 * ============================================================ */
function checkHardcodedPaths() {
  const abs = path.join(ROOT, 'scripts');
  for (const f of fs.readdirSync(abs)) {
    if (!/^test-.*\.cjs$/.test(f)) continue;
    const src = fs.readFileSync(path.join(abs, f), 'utf8');
    src.split('\n').forEach((l, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
      const m = /['"`]([A-Za-z]:[\\/][^'"`\n]{3,})['"`]/.exec(l);
      if (!m) return;
      const p = m[1];
      // 只报「用户自己的工作区/个人目录」——系统路径和工具路径是测试夹具，故意的
      const isUserPath = /^[A-Za-z]:[\\/](AI_Workspace|Users[\\/](?!Public|Default))/.test(p);
      if (!isUserPath) return;
      let exists = false;
      try {
        exists = fs.existsSync(p);
      } catch (e) {
        exists = false;
      }
      if (!exists) return;
      add('warn', '硬编码路径', 'scripts/' + f, i + 1, '写死了本机真实路径：' + p.slice(0, 70),
        '改成环境变量或 path.resolve(__dirname, "..")。对应坑 #14');
    });
  }
}

/* ============================================================
 * 主流程
 * ============================================================ */
function main() {
  const json = process.argv.includes('--json');
  const showHint = process.argv.includes('--fix-hint');
  // --no-types 跳过 tsc（约 15 秒）。只给「自测其他检查项」用，正常提交别加。
  const skipTypes = process.argv.includes('--no-types');

  if (!skipTypes) checkTypes();
  if (!skipTypes) checkMainTypes();
  checkSettingsWiring();
  checkStylesAggregate();
  checkDocsLinks();
  checkBuildInputs();
  checkSharedBoundary();
  findFrontendImports();
  const syn = checkScriptSyntax();
  checkHardcodedPaths();

  const errs = results.filter((r) => r.level === 'error');
  const warns = results.filter((r) => r.level === 'warn');

  if (json) {
    console.log(JSON.stringify({ errors: errs, warnings: warns }, null, 2));
  } else {
    console.log('=== 提交前自检 ===');
    console.log('  脚本 ' + syn.checked + ' 个 / 检查项 10 类');
    console.log('');

    if (!results.length) {
      console.log('  ✓ 全部通过');
    } else {
      for (const r of results) {
        console.log('  ' + (r.level === 'error' ? '✗' : '⚠') + ' [' + r.check + '] ' + r.file + (r.line ? ':' + r.line : ''));
        console.log('     ' + r.message);
        if (showHint && r.hint) console.log('     → ' + r.hint);
      }
    }

    console.log('');
    console.log('  错误 ' + errs.length + ' / 警告 ' + warns.length);
    if (!results.length) {
      console.log('');
      console.log('  说明：类型检查只报「代码跑不起来」的那类（未定义名字/重复声明/参数个数），');
      console.log('        类型推断和环境缺失的报错被忽略——项目本来就不做严格类型检查。');
    }
  }

  if (errs.length) process.exit(1);
}

main();