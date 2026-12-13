import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const started = Date.now();

/**
 * 双入口构建。
 *
 *   默认        src/index.tsx          → dist/app.js                 正式包（零 mock 代码，压缩）
 *   --preview   src/index.preview.tsx  → dist/preview/preview.js     浏览器预览（内存假数据，不压缩）
 *
 * 为什么必须是双入口，而不是给 esbuild 加个 --define 开关：
 *   esbuild 对「带顶层副作用的模块」不做摇树。只要 `import './mockApi'` 这条边还在，
 *   mockApi 整块就会被打进 dist/app.js —— 实测 3.62MB 的包里带着种子账号密码
 *   Admin@123 和 installMockIfNeeded。只有从入口层面把这条边断开，
 *   才能做到构建期确定性隔离，而不是靠运行时判断。
 *
 * 为什么正式包压缩、预览包不压缩（评审报告 I6 / A4）：
 *   · 正式包是发给用户的，体积直接等于下载量和解包时间：实测 4,607,117 → 1,932,111 字节（−58.1%；
 *     当天复测 4,619,169 → 1,939,281，降幅稳定在 58%），用户侧零收益，纯亏。所以正式包默认开 --minify。
 *   · 预览包只在本地浏览器里对着源码点界面；压缩后调用栈全是 tN、eM 这种名字，排查反而更慢。
 *     两个入口用途不同，压缩策略也就不同。
 *
 * 为什么用整体 `--minify`，而不是手写三项：
 *   `--minify` 等价于 `--minify-whitespace --minify-identifiers --minify-syntax`。
 *   两种写法实测产物字节完全相同（都是 1,932,111 B），但整体开关少一个
 *   「以后新增压缩项忘了加」的漏配面，所以这里用整体开关，压缩到什么程度交给 esbuild 的默认值。
 *
 * 为什么明确不开 --sourcemap：
 *   1. 泄露源码：安装包是 asar，`npx asar extract` 一条命令就能解开；带 sourcemap 等于把 src/
 *      的 TSX 源码、内部注释、接口路径明文发出去。这个项目的注释里写满了内部约定和历史病历。
 *   2. 只会更大：sourcemap 通常比产物本身还大，和这次「减体积」的目标正好相反。
 *   3. 排错不需要它：要读压缩前的代码，直接 `node scripts/build.mjs --preview` 打一份不压缩的产物即可；
 *      真要临时对比，把下面的 minify 改成 false 手动打一次，别提交。
 *
 * 为什么加 --metafile（写 dist/meta.json）：
 *   压缩完 1.84MB 仍然是 1201 个模块拼起来的，只看一个总数没人知道是谁把它撑大的。
 *   metafile 记录了每个输入模块对产物的贡献字节数，构建结束时直接打印前 5 名；
 *   scripts/test-bundle.cjs 的体积预算断言超限时也读它，把前 10 名打出来 —— 让人一眼看见「是谁变大的」。
 *   ⚠ dist/meta.json 约 1.6MB，是构建产物、不该进安装包：package.json 的 build.files 里
 *   那条 `dist/**` 通配会把整个 dist 打进去，需要在那边补一条 `!dist/meta.json`（package.json 不归本脚本管，故只在此备注）。
 */
const previewMode = process.argv.includes('--preview');

const outdir = path.join(root, 'dist');
const previewDir = path.join(outdir, 'preview');
const entry = path.join(root, 'src', previewMode ? 'index.preview.tsx' : 'index.tsx');
/*
 * v0.98.0：改成 --outdir + --splitting 之后，esbuild 产的是「入口 + 若干 chunk」，
 * 不再是单一文件。入口文件名固定（app.js / preview.js），chunk 落在 chunks/ 下。
 * 这里仍保留 outfile 变量名（入口路径），下面统计体积时用它指代入口文件。
 */
const entryName = previewMode ? 'preview' : 'app';
const buildDir = previewMode ? previewDir : outdir;
const outfile = path.join(buildDir, entryName + '.js');
const metaPath = path.join(outdir, 'meta.json');
/** 压缩开关：正式包开，预览包关（理由见文件头） */
const minify = !previewMode;

if (!existsSync(entry)) {
  console.error('[build] 找不到入口：' + entry);
  process.exit(1);
}
mkdirSync(path.dirname(outfile), { recursive: true });

const exe = path.join(root, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe');
if (!existsSync(exe)) {
  console.error('[build] 找不到 esbuild.exe，请先 npm install');
  process.exit(1);
}

const args = [
  entry,
  '--bundle',
  `--outdir=${buildDir}`,
  '--platform=browser',
  '--target=chrome120',
  '--format=esm',
  '--splitting',
  `--entry-names=${entryName}`,
  '--chunk-names=chunks/[name]-[hash]',
  '--jsx=automatic',
  '--charset=utf8',
  '--loader:.ts=ts',
  '--loader:.tsx=tsx',
  '--define:process.env.NODE_ENV="production"',
  '--log-level=warning'
];

/*
 * 正式包：压缩 + 产 metafile。预览包两者都不加 ——
 *   预算护栏只盯正式包；预览包多写一份 1.6MB 的 meta 只会让本地构建变慢，
 *   而且会把 dist/meta.json 覆盖成「只有 preview.js」的明细，正式包的体积统计就没了。
 *
 * metafile 与 --minify **分开判断**：即使临时关掉压缩（排查问题时），也要产一份和当前产物对得上的明细。
 * 否则体积护栏超限时读到的是上一次构建的旧明细，打印出来的模块占比全对不上产物
 * （反向验证时实测踩到：4.40MB 的产物配着 1.84MB 的占比表，指错方向比不指还糟）。
 */
if (!previewMode) {
  args.push('--metafile=' + metaPath);
}
if (minify) {
  args.push('--minify');
}

/*
 * v1.0.0：**构建前清空 chunks/**。
 *
 * chunk 文件名带内容 hash（`chunks/[name]-[hash]`），而 esbuild 只写新文件、不删旧文件 ——
 * 每改一次代码就多留一份永远加载不到的旧 chunk。后果有两个：
 *   ① 体积统计虚高（实测虚报了 108KB，把预算顶红了）；
 *   ② 安装包里塞着历史版本的代码片段。
 *
 * 只清 chunks/ 这一层：dist 根下的 app.js / styles.css / brand.png / meta.json 是固定名，
 * 会被下一次写入覆盖；先删掉反而留出一个"文件不存在"的窗口。
 */
const chunkDir = path.join(buildDir, 'chunks');
if (existsSync(chunkDir)) {
  for (const name of readdirSync(chunkDir)) {
    try {
      rmSync(path.join(chunkDir, name), { recursive: true, force: true });
    } catch (e) {
      /* 单个删不掉不影响构建，esbuild 会覆盖同名文件 */
    }
  }
}

const result = spawnSync(exe, args, { cwd: root, stdio: 'inherit' });
if (result.status !== 0) {
  console.error('[build] esbuild 失败，exit=' + result.status);
  process.exit(result.status || 1);
}

const htmlSrc = path.join(root, 'src', 'index.html');
const cssSrc = path.join(root, 'src', 'styles.css');
/* 品牌图标：v0.85.0 起不再内联进 app.js，改成一份真实文件跟着走。
   正式包放 dist/brand.png、预览包放 dist/preview/brand.png（路径都是 ./brand.png）。 */
const brandPng = path.join(root, 'build', 'brand.png');

if (previewMode) {
  // 预览页从正式 index.html 派生，只换脚本，保证骨架屏 / DOM 结构两边一致
  const html = readFileSync(htmlSrc, 'utf8');
  /*
   * v0.98.0：产物是 ESM 了，script 必须带 type="module"。
   * 同时把 ./app.js 换成 ./preview.js —— 两个替换一起做，避免中间态。
   */
  const previewHtml = html
    .replace(/<script src="\.\/app\.js"><\/script>/, '<script type="module" src="./preview.js"></script>')
    .replace(/src="\.\/app\.js"/, 'src="./preview.js"');
  if (previewHtml === html) {
    console.error('[build] index.html 里没找到 src="./app.js"，预览页脚本没替换成功');
    process.exit(1);
  }
  writeFileSync(path.join(previewDir, 'preview.html'), previewHtml, 'utf8');
  // 预览页是独立目录，样式表也是相对路径，得跟着放一份
  copyFileSync(cssSrc, path.join(previewDir, 'styles.css'));
  if (existsSync(brandPng)) copyFileSync(brandPng, path.join(previewDir, 'brand.png'));
  else console.error('[build] 缺 build/brand.png，预览里侧栏图标会空（不影响构建）');
  console.log(`[build] preview ok in ${Date.now() - started}ms -> dist/preview/ (${formatSize(outfile)})`);
} else {
  copyFileSync(htmlSrc, path.join(outdir, 'index.html'));
  copyFileSync(cssSrc, path.join(outdir, 'styles.css'));
  if (existsSync(brandPng)) copyFileSync(brandPng, path.join(outdir, 'brand.png'));
  else console.error('[build] 缺 build/brand.png，正式包里侧栏图标会空（不影响构建）');
  console.log(`[build] renderer ok in ${Date.now() - started}ms -> dist/ (${formatSize(outfile)})`);
  reportTopModules();
}

/**
 * 构建结束时打印「产物里前 5 大模块」。
 *
 * 定位是**诊断**，不参与判定：读不到 metafile 只打印一行提示，不让构建挂掉。
 * 构建成功但元数据坏了，该红的是 scripts/test-bundle.cjs 里的 metafile 断言，不是这里。
 */
function reportTopModules() {
  let meta;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (e) {
    console.log('[build] 读不到 metafile（' + path.relative(root, metaPath) + '），跳过体积构成统计');
    return;
  }
  const outs = meta.outputs || {};
  const key = Object.keys(outs).find((k) => path.basename(k) === path.basename(outfile));
  if (!key) {
    console.log('[build] metafile 里没有 ' + path.basename(outfile) + ' 这条输出，跳过体积构成统计');
    return;
  }
  const total = outs[key].bytes || statSync(outfile).size;
  const mods = Object.entries(outs[key].inputs || {})
    .map(([file, info]) => ({ file: file.replace(/\\/g, '/'), bytes: info.bytesInOutput || 0 }))
    .sort((a, b) => b.bytes - a.bytes);
  if (!mods.length) {
    console.log('[build] metafile 里没有模块明细，跳过体积构成统计');
    return;
  }
  console.log(`[build] 体积前 5 模块（占产物 ${formatBytes(total)} 的比例，全量明细见 dist/meta.json）：`);
  mods.slice(0, 5).forEach((m, i) => {
    const pct = ((m.bytes / total) * 100).toFixed(1).padStart(5) + '%';
    console.log(`         ${i + 1}. ${pct}  ${formatKb(m.bytes).padStart(10)}  ${m.file}`);
  });
}

/** 体积打印：MB 保留两位，便于和改动前对比 */
function formatSize(file) {
  return formatBytes(statSync(file).size);
}

/** formatSize 的「字节数」版本：模块级统计没有文件可 stat，但格式要一致 */
function formatBytes(bytes) {
  return (bytes / 1048576).toFixed(2) + ' MB / ' + bytes + ' 字节';
}

/** 模块级用 KB：单个模块多在几十 KB，按 MB 打印会全变成 0.0x，看不出差别 */
function formatKb(bytes) {
  return (bytes / 1024).toFixed(1) + ' KB';
}
