'use strict';
/**
 * 构建产物判据（唯一事实源）
 *
 * ============================================================
 * 为什么要把这段抽出来（T8）
 * ============================================================
 * 原来「dist 是不是旧的」这套判断只写在 test-gui-smoke.cjs 里，
 * test-bundle.cjs 则是「文件存在即通过」——于是改了 src/ 没重建 dist 时：
 *   · GUI 冒烟会自己重建（碰巧对）；
 *   · 生产包护栏拿**旧产物**去查 mock，全绿。
 * 同一件事两个说法，等于没有护栏。搬到这里后两边共用一份判据，
 * 谁想改「构建输入」都有唯一落点，不会再出现「一边认 src/ 一边不认」。
 *
 * ============================================================
 * 为什么这里还兼作 `npm run verify:asar` 的入口
 * ============================================================
 * verify-asar.cjs 必须用 Electron 本体跑（普通 node 读不了 asar），
 * 而 `npm run` 里跨平台地设 `ELECTRON_RUN_AS_NODE=1` 又要靠 shell 语法
 * （cmd 的 `set "X=1" &&` 在 PowerShell 下不成立）。所以用一个 CommonJS 入口
 * 自己 spawn electron.exe 并透传退出码 —— 零新依赖、零 shell 依赖。
 *
 * 用法：
 *   node scripts/lib/artifacts.cjs --verify-asar     # 等同于 npm run verify:asar
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

/**
 * 构建输入：改了这些就必须重建 dist。
 *   src/  —— renderer 入口、页面、样式、index.html 全在这里
 *   shared/ —— 前后端共用模块，会被打进 renderer 包
 * node_modules 不算：那是依赖，不是源码（更新依赖靠 npm，不靠 rebuild dist）。
 */
const BUILD_INPUTS = ['src', 'shared'];

/**
 * 后端专用的 shared 模块：**不参与**产物新鲜度判断。
 *
 * 为什么需要：`shared/` 里大部分模块前后端共用（会被打进渲染包），但有几个只有主进程 require。
 * 改它们不会让 dist/app.js 变旧，却会触发「先重建再验」的假红 —— 而假红多了，真红就没人看了。
 *
 * 这份清单**自证**：checkStale() 会现场确认每个文件都没被 src/ 引用；
 * 哪天有人把它 import 进渲染层，这条会立刻报错（而不是悄悄漏检）。
 *
 * v0.99.0：`shared/settings-schema.js` 从这份清单里**删掉**了。
 * 它本来是后端专用的（只有 ipc-settings / main / shared-helpers 三个主进程文件 require），
 * 但预览链路（src/mockApi.ts）现在要从它的 DEFAULTS 派生默认值 —— 它本来就是零 node 内建的纯逻辑，
 * 文件头也写着「将来渲染层想直接读默认值也不会炸」，正好用上。
 * 留在清单里会让 checkBuildInputs 报「被 src/ 引用了但被列为后端专用」，
 * 而且更实际的问题是：改了它必须重建 dist，留在这儿就会漏检（拿旧产物验新源码）。
 * 现在清单是空的 —— 这是**真实状态**，不是被绕过：反向自证那条对空清单天然通过。
 */
const BACKEND_ONLY_SHARED = [];


/** 遍历目录时跳过的子目录：依赖与静态资源不参与新旧判断 */
const SKIP_DIRS = ['node_modules', 'assets'];

function rel(p) {
  return path.relative(ROOT, p) || p;
}

function formatMtime(ms) {
  if (!ms) return '(无)';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
  );
}

/**
 * 递归取目录里最新的文件修改时间，并记下是哪个文件最新（报错时要说清是谁比谁新）。
 * @returns {{at: number, file: string}}
 */
/**
 * 自证：清单里的文件必须真的没被 src/ 引用（被引用就该算构建输入）。
 * @returns {string[]} 违规说明（空 = 清单可信）
 */
function verifyBackendOnlyList() {
  const problems = [];
  const collect = (dir, out) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) collect(p, out);
      else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  const srcFiles = collect(path.join(ROOT, 'src'), []);
  const srcText = srcFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  for (const relPath of BACKEND_ONLY_SHARED) {
    const base = path.basename(relPath).replace(/\.js$/, '');
    if (srcText.indexOf(base) >= 0) {
      problems.push(relPath + ' 被 src/ 引用了，但它被列为后端专用 —— 要么改回构建输入，要么从清单里删掉');
    }
  }
  return problems;
}

function newestMtime(dir) {
  let newest = 0;
  let newestFile = '';
  /* Windows 上 path.relative 是反斜杠，清单里是正斜杠 —— 归一后再比 */
  const normPath = (x) => String(x).split(path.sep).join('/');
  const backendOnly = new Set(BACKEND_ONLY_SHARED.map(normPath));
  const walk = (p) => {

    let entries;
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.indexOf(e.name) >= 0) continue;
        walk(full);
      } else {
        try {
          /* 后端专用文件不参与新鲜度判断（清单自证见 verifyBackendOnlyList） */
    if (backendOnly.has(normPath(rel(full)))) continue;
    const t = fs.statSync(full).mtimeMs;
          if (t > newest) {
            newest = t;
            newestFile = full;
          }
        } catch (e2) {
          /* 读不到就算了，不影响判断 */
        }
      }
    }
  };
  walk(dir);
  return { at: newest, file: newestFile };
}

/**
 * 源码侧「最新改动时刻」。
 * @param {string[]} [extraFiles] 额外的单文件输入（如 src/index.html，正常情况下已被 src/ 覆盖）
 * @param {string} [base] 根目录（只给自测用）
 */
function newestSourceMtime(extraFiles, base) {
  const root = base || ROOT;
  let at = 0;
  let file = '';
  for (const input of BUILD_INPUTS) {
    const dir = path.join(root, input);
    if (!fs.existsSync(dir)) continue;
    const r = newestMtime(dir);
    if (r.at > at) {
      at = r.at;
      file = r.file;
    }
  }
  for (const f of extraFiles || []) {
    const abs = path.isAbsolute(f) ? f : path.join(root, f);
    try {
      const t = fs.statSync(abs).mtimeMs;
      if (t > at) {
        at = t;
        file = abs;
      }
    } catch (e) {
      /* 额外输入不存在就不算 */
    }
  }
  return { at, file };
}

/**
 * 产物侧「构建时刻」。
 * 多个产物取**最早**那个：只要有一个是旧的，整批就算旧（构建是一次性写全的）。
 * @param {string[]} files 相对 base 或绝对路径
 * @param {string} [base] 根目录（只给自测用）
 */
function artifactBuiltAt(files, base) {
  const root = base || ROOT;
  let builtAt = 0;
  let file = '';
  const missing = [];
  for (const f of files) {
    const abs = path.isAbsolute(f) ? f : path.join(root, f);
    if (!fs.existsSync(abs)) {
      missing.push(abs);
      continue;
    }
    const t = fs.statSync(abs).mtimeMs;
    if (!builtAt || t < builtAt) {
      builtAt = t;
      file = abs;
    }
  }
  return { at: builtAt, file, missing };
}

/**
 * 「产物是不是比源码旧」—— 本文件存在的理由。
 *
 * 判不准时倾向判旧（stale=true）：宁可让人多跑一次构建，
 * 也不要拿旧产物去证明新源码没问题。
 *
 * ⚠ 传进来的 artifacts 必须包含**构建器真写过**的产物（esbuild 产出的 app.js / preview.js）。
 * 为什么不能拿 dist/index.html、dist/styles.css 当时间基准：build.mjs 用的是 copyFileSync，
 * 而 Windows 的 CopyFile 会把源文件的 last-write-time 一起复制过去 ——
 * 重建完它们的 mtime 仍然等于 src 里的那个，永远看着像旧的（v0.73 实测踩到）。
 * 这两个文件只适合做「存在性」检查，不适合当钟表。
 *
 * @param {{artifacts: string[], inputs?: string[], extraSourceFiles?: string[], root?: string}} opts
 *        root 只给自测用（在临时目录里造「新源码 / 旧产物」两种情形），生产调用一律用仓库根。
 * @returns {{stale: boolean, srcAt: number, builtAt: number, srcFile: string, builtFile: string,
 *            missing: string[], artifacts: string[], reason: string}}
 */
function checkStale(opts) {
  const base = (opts && opts.root) || ROOT;
  const artifacts = (opts && opts.artifacts) || [];
  const built = artifactBuiltAt(artifacts, base);
  const src = newestSourceMtime((opts && opts.extraSourceFiles) || [], base);

  if (built.missing.length) {
    return {
      stale: true,
      srcAt: src.at,
      builtAt: built.at,
      srcFile: src.file,
      builtFile: built.file,
      missing: built.missing,
      artifacts,
      reason: '产物缺失：' + built.missing.map(rel).join('、')
    };
  }
  if (!src.at) {
    // 一个源码文件都没读到：要么路径配错了，要么被人搬走了 —— 这种时候「通过」毫无意义
    return {
      stale: true,
      srcAt: 0,
      builtAt: built.at,
      srcFile: '',
      builtFile: built.file,
      missing: [],
      artifacts,
      reason: '读不到任何构建输入（' + BUILD_INPUTS.join('/') + '），无法判断产物是否过期'
    };
  }
  if (src.at > built.at) {
    return {
      stale: true,
      srcAt: src.at,
      builtAt: built.at,
      srcFile: src.file,
      builtFile: built.file,
      missing: [],
      artifacts,
      reason:
        '源码 ' + rel(src.file) + '（' + formatMtime(src.at) + '）比产物 ' + rel(built.file) + '（' + formatMtime(built.at) + '）新'
    };
  }
  return {
    stale: false,
    srcAt: src.at,
    builtAt: built.at,
    srcFile: src.file,
    builtFile: built.file,
    missing: [],
    artifacts,
    reason: '产物（' + formatMtime(built.at) + '）不旧于源码（' + formatMtime(src.at) + '）'
  };
}

/* ============================================================
 * asar 验收入口（Electron 本体才能读 asar）
 * ============================================================ */

const ASAR_VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-asar.cjs');

/** electron 可执行文件（Windows 是 electron.exe，其它平台是 electron） */
function findElectronExe() {
  const dir = path.join(ROOT, 'node_modules', 'electron', 'dist');
  for (const name of ['electron.exe', 'electron']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/**
 * 用 Electron 本体跑 verify-asar.cjs，并原样透传它的退出码。
 * 退出码语义与 verify-asar.cjs 一致：0 PASS / 1 FAIL / 2 无法验证（绝不假绿）。
 */
function runAsarVerify() {
  const exe = findElectronExe();
  if (!exe) {
    console.log('===== 无法验证（CANNOT VERIFY，不算通过）=====');
    console.log('  - 找不到 node_modules/electron/dist/electron(.exe)，请先 npm install');
    console.log('RESULT: CANNOT VERIFY（无法验证）');
    return 2;
  }
  if (!fs.existsSync(ASAR_VERIFY_SCRIPT)) {
    console.log('===== 无法验证（CANNOT VERIFY，不算通过）=====');
    console.log('  - 找不到 ' + rel(ASAR_VERIFY_SCRIPT));
    console.log('RESULT: CANNOT VERIFY（无法验证）');
    return 2;
  }
  const r = spawnSync(exe, [ASAR_VERIFY_SCRIPT], {
    cwd: ROOT,
    stdio: 'inherit',
    // verify-asar.cjs 用 process.versions.electron + 这个变量判断「真在 Electron 里」
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' })
  });
  if (r.error || r.status === null) {
    // 子进程根本没起来（EPERM/ETIMEDOUT/spawn 失败）：这不是「验证通过」，也不是「验证失败」
    console.log('===== 无法验证（CANNOT VERIFY，不算通过）=====');
    console.log('  - 拉起 electron 失败：' + ((r.error && (r.error.code || r.error.message)) || 'status=null'));
    console.log('RESULT: CANNOT VERIFY（无法验证）');
    return 2;
  }
  return r.status;
}

module.exports = {
  BACKEND_ONLY_SHARED,
  verifyBackendOnlyList,
  ROOT,
  BUILD_INPUTS,
  newestMtime,
  newestSourceMtime,
  artifactBuiltAt,
  checkStale,
  formatMtime,
  rel,
  findElectronExe,
  runAsarVerify
};

if (require.main === module) {
  if (process.argv.indexOf('--verify-asar') >= 0) {
    process.exit(runAsarVerify());
  }
  console.log('用法：node scripts/lib/artifacts.cjs --verify-asar');
  console.log('  （npm run verify:asar 就是这个入口；它会拉起 Electron 跑 scripts/verify-asar.cjs）');
  process.exit(2);
}
