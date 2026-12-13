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
  if (lines.length > 20) {
    add('error', '主进程类型', 'electron/ipc', 0, '还有 ' + (lines.length - 20) + ' 条没列出来，先修前面这些');
  }
}

/**
 * 设置项接线自检（P1-10 前置，v0.92.1）。
 *
 * 一个设置从「界面能改」到「真的生效」要经过：
 *   ipc-settings.js 的 allowed 白名单 → main.js 的 DEFAULT_SETTINGS → 渲染层消费者。
 * 三处都是手写的，漏一处的表现不是报错，而是「设置了不生效」——最难查的那类。
 *
 * 这里做三件事（全部只读源码）：
 *   ① allowed 里的每个键，都要在 DEFAULT_SETTINGS 里有默认值；
 *   ② DEFAULT_SETTINGS 里的每个键，都要在 allowed 里（否则界面上改了存不进去）；
 *   ③ 每个 allowed 键至少要在 src/ 里被引用一次（否则存进去了也没人读）。
 */
function checkSettingsWiring() {
  const readFile = (p) => fs.readFileSync(p, 'utf8');
  const ipc = readFile(path.join(ROOT, 'electron', 'ipc', 'ipc-settings.js'));
  const mainSrc = readFile(path.join(ROOT, 'electron', 'main.js'));

  const allowedMatch = /const allowed = \[([\s\S]*?)\];/.exec(ipc);
  if (!allowedMatch) { add('warn', '设置接线', 'electron/ipc/ipc-settings.js', 0, '没找到 allowed 白名单，跳过'); return; }
  const allowed = [...allowedMatch[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);

  // DEFAULT_SETTINGS：从 `const DEFAULT_SETTINGS = {` 到下一个 `};`
  const dIdx = mainSrc.indexOf('const DEFAULT_SETTINGS = {');
  if (dIdx < 0) { add('warn', '设置接线', 'electron/main.js', 0, '没找到 DEFAULT_SETTINGS，跳过'); return; }
  const dEnd = mainSrc.indexOf('\n};', dIdx);
  const dBlock = dEnd > 0 ? mainSrc.slice(dIdx, dEnd) : mainSrc.slice(dIdx, dIdx + 4000);
  const defaults = [...dBlock.matchAll(/^\s*([A-Za-z0-9_]+)\s*:/gm)].map((m) => m[1]);

  /*
   * 这几个键**故意**不在 allowed 白名单里，必须保留：
   *   · pin            —— PIN 只能走 pin:set 通道（带旧 PIN 校验 + 试错节流），
   *                       如果能从 settings:set 直接写，等于绕过了整套 PIN 保护；
   *   · trayHintShown  —— 托盘提示只显示过一次的标记，纯内部状态，界面不该改。
   * 它们出现在 DEFAULT_SETTINGS 里是正常的（新装要给初值），所以豁免。
   */
  const INTERNAL_KEYS = new Set(['pin', 'trayHintShown']);
  const allowedSet = new Set(allowed);
  const defaultSet = new Set(defaults);

  // ① 白名单里的键必须有默认值
  for (const k of allowed) {
    if (!defaultSet.has(k)) {
      add('error', '设置接线', 'electron/main.js', 0, '白名单里有 ' + k + '，但 DEFAULT_SETTINGS 没有默认值（新装用户读到 undefined）');
    }
  }

  // ② 默认值必须在白名单里
  for (const k of defaults) {
    if (INTERNAL_KEYS.has(k)) continue;
    if (!allowedSet.has(k)) {
      add('error', '设置接线', 'electron/ipc/ipc-settings.js', 0, 'DEFAULT_SETTINGS 有 ' + k + '，但 allowed 白名单没有（界面上改了存不进去）');
    }
  }

  // ③ 每个键至少有一个渲染层消费者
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
  for (const k of allowed) {
    if (srcText.indexOf(k) < 0) {
      add('error', '设置接线', 'src/', 0, '设置项 ' + k + ' 在主进程能存，但 src/ 里没有任何地方读它（死设置）');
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
  findFrontendImports();
  const syn = checkScriptSyntax();
  checkHardcodedPaths();

  const errs = results.filter((r) => r.level === 'error');
  const warns = results.filter((r) => r.level === 'warn');

  if (json) {
    console.log(JSON.stringify({ errors: errs, warnings: warns }, null, 2));
  } else {
    console.log('=== 提交前自检 ===');
    console.log('  脚本 ' + syn.checked + ' 个 / 检查项 8 类');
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