/*
 * 生产包「不含 mock」护栏测试。
 *
 * 背景（P0）：
 *   src/api.ts 曾经在模块加载时无条件调 installMockIfNeeded()，
 *   没有 window.api 就打印一行 console 然后切成内存库。
 *   后果是 preload 一旦失效（asar 漏文件 / 沙箱策略变化），
 *   生产环境不报错、静默降级为假数据 —— 用户把真实账号密码录进去，重启全没。
 *
 * 这道护栏盯三件事：
 *   1. 正式包 dist/app.js 里一个 mock 符号都不许有；
 *   2. 预览包 dist/preview/preview.js 里 mock 必须还在（别把预览弄坏）；
 *   3. package.json 的 build.files 必须排除 dist/preview/**（否则预览包被打进安装包，等于白干）。
 *
 * 产物不存在时先自动构建一次：这样 `npm test` 在干净工作区也能跑，
 * 而不会因为「文件不在，跳过检查」变成一条永远绿的假护栏。
 *
 * 产物**存在但比 src/ 旧**时则直接判红（T8）：
 * 这条护栏的结论是「这个包能发给用户」，拿旧产物查出来的绿是假的。
 * 判据与 GUI 冒烟共用 scripts/lib/artifacts.cjs，不再各写一套。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkStale } = require('./lib/artifacts.cjs');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ============================================================
 * 0. 准备产物
 * ============================================================ */
/**
 * v0.98.0：产物是 ESM + 代码分割，体积必须量「入口 + 全部 chunk」。
 *
 * 只量 app.js 会让预算假性宽松（入口 424KB，实际首屏还要静态拉 1.4MB 的 chunk）。
 *   total      —— 入口 + 所有 chunk（真实交付体积，预算判据）
 *   firstPaint —— 入口 + 入口静态 import 的 chunk（首屏真要解析的）
 *   lazy       —— 被动态 import 的 chunk（点开对应页面才加载）
 */
function collectJsBytes() {
  const entry = path.join(ROOT, 'dist', 'app.js');
  const out = { total: 0, firstPaint: 0, lazy: 0, chunks: 0, lazyFiles: [], firstPaintFiles: [] };
  if (!fs.existsSync(entry)) return out;
  out.total = fs.statSync(entry).size;
  out.firstPaint = out.total;
  const chunkDir = path.join(ROOT, 'dist', 'chunks');
  if (!fs.existsSync(chunkDir)) return out;
  const files = fs.readdirSync(chunkDir).filter((x) => x.endsWith('.js'));
  out.chunks = files.length;
  const entrySrc = fs.readFileSync(entry, 'utf8');
  const dynamic = new Set([...entrySrc.matchAll(/import\("\.\/(chunks\/[^"]+)"\)/g)].map((m) => m[1]));
  for (const name of files) {
    const rel = 'chunks/' + name;
    const size = fs.statSync(path.join(chunkDir, name)).size;
    out.total += size;
    if (dynamic.has(rel)) {
      out.lazy += size;
      out.lazyFiles.push({ name, size });
    } else {
      out.firstPaint += size;
      out.firstPaintFiles.push({ name, size });
    }
  }
  return out;
}

const appPath = path.join(ROOT, 'dist', 'app.js');
const previewJsPath = path.join(ROOT, 'dist', 'preview', 'preview.js');
const previewHtmlPath = path.join(ROOT, 'dist', 'preview', 'preview.html');

/** 产物缺失时构建一次（打印出来，不做隐形动作） */
function ensureArtifact(file, args) {
  if (fs.existsSync(file)) return true;
  console.log('[准备] 产物不存在，先构建一次：' + path.relative(ROOT, file));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), ...args], {
    cwd: ROOT,
    stdio: 'inherit'
  });
  return r.status === 0 && fs.existsSync(file);
}

const appOk = ensureArtifact(appPath, []);
check('dist/app.js 存在（正式产物）', appOk, 'build 失败或产物缺失');
const previewOk = ensureArtifact(previewJsPath, ['--preview']);
check('dist/preview/preview.js 存在（预览产物）', previewOk, 'build --preview 失败或产物缺失');

/**
 * 体积/预算清单一类的东西，由下面第 4 节填，report() 负责打印。
 * 为什么要这个中转变量：产物拿不到时上面就提前 report() 退出了，
 * 那时第 4 节的 const 还在 TDZ（暂时性死区）里 —— report() 直接引用会抛 ReferenceError，
 * 把「构建失败」这个真原因盖成一行看不懂的报错。所以这里先留个空位，填过才打印。
 */
let budgetInfo = null;

if (!appOk || !previewOk) {
  // 产物都拿不到，后面的内容断言没有意义，直接报失败
  report();
  process.exit(1);
}

/*
 * 新鲜度：产物必须不旧于源码。
 * 只判「文件在不在」时，改了 src/ 不重建 dist 会在旧包上跑出全绿 ——
 * 而这套的结论是「这批产物可以发给用户」，所以过期就是失败。
 *
 * 时间基准只取 esbuild 真写过的两个 js（理由见 lib/artifacts.cjs 的注释：
 * copyFileSync 会把源文件 mtime 一起搬过来，html/css 当不了钟表）。
 */
const staleness = checkStale({
  artifacts: ['dist/app.js', 'dist/preview/preview.js']
});
check(
  'dist 产物不旧于源码（改完 src/ shared/ 必须重建，别拿旧包验护栏）',
  !staleness.stale,
  staleness.reason + '；先跑 npm run build:renderer（预览产物用 npm run build:preview）'
);
if (!staleness.stale) {
  console.log('[新鲜度] ' + staleness.reason);
}

const appSrc = fs.readFileSync(appPath, 'utf8');
const previewSrc = fs.readFileSync(previewJsPath, 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.mjs'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'src', 'api.ts'), 'utf8');

/* ============================================================
 * 1. 正式包：一个 mock 符号都不许有
 * ============================================================ */
/** 命中即视为泄漏的哨兵（都是 mockApi 独有的字符串） */
const LEAK_NEEDLES = [
  'installMockIfNeeded',
  'Admin@123',
  '[mock]',
  '未检测到 Electron API，使用内存数据预览'
];

const leaks = LEAK_NEEDLES.filter((n) => appSrc.includes(n));
check('正式包不含 installMockIfNeeded', !appSrc.includes('installMockIfNeeded'), 'mock 入口被打进生产包');
check('正式包不含种子密码 Admin@123', !appSrc.includes('Admin@123'), 'mock 种子账号泄漏');
check('正式包不含 mock 日志前缀 [mock]', !appSrc.includes('[mock]'), 'mock 代码被打进生产包');
check('正式包不含 mock 提示语', !appSrc.includes('未检测到 Electron API，使用内存数据预览'), 'mock 代码被打进生产包');
check('正式包 mock 哨兵命中数 = 0', leaks.length === 0, leaks);

/*
 * 压缩之后，上面那批哨兵里**哪些还有判别力**（实施 minify 时实测的坑，别当废话）：
 *   minify-identifiers 会把函数名改成 tN / eM 这种。`installMockIfNeeded` 是标识符，
 *   一旦 mock 真被打进压缩包，它也会被改名 —— 拿它去查压缩产物**永远是「没命中」，是假绿**。
 *   实测（--preview 入口 + --minify 打一份真含 mock 的包）：installMockIfNeeded 不在，Admin@123 / [mock] / 提示语都在。
 *   所以真正兜底的判据是**字符串字面量**（esbuild 不会改字符串内容）。
 *   installMockIfNeeded 那条继续留着：它对未压缩产物（预览包、临时关压缩的包）仍然有效。
 */
const STRING_NEEDLES = ['Admin@123', '[mock]', '未检测到 Electron API，使用内存数据预览'];
const stringHits = STRING_NEEDLES.filter((n) => appSrc.includes(n));
check('正式包不含 mock 的字符串哨兵（压缩后唯一可靠的判据）', stringHits.length === 0, stringHits);

/*
 * 根因守卫：api.ts 不能再 import mockApi（这条边一存在，摇树就废了）。
 *
 * 只查**代码**、不查注释：文件头本来就应该写着「这里不能 import ./mockApi」这种说明，
 * 拿整份源码正则去扫会把正当注释判成违规（v0.73 实测踩到：注释里提了一句 installMockIfNeeded 就红了）。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let mode = 'code';
  let quote = '';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && n === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && n === '*') { mode = 'block'; i += 2; continue; }
      if (c === '"' || c === "'" || c === '`') { mode = 'str'; quote = c; }
      out += c; i += 1; continue;
    }
    if (mode === 'str') {
      out += c;
      if (c === '\\') { out += n || ''; i += 2; continue; }
      if (c === quote) mode = 'code';
      i += 1; continue;
    }
    if (mode === 'line') { if (c === '\n') { mode = 'code'; out += c; } i += 1; continue; }
    if (mode === 'block') { if (c === '*' && n === '/') { mode = 'code'; i += 2; } else i += 1; continue; }
  }
  return out;
}

const apiCode = stripComments(apiSrc);
check(
  'src/api.ts 不 import mockApi',
  !/from\s+['"]\.\/mockApi['"]/.test(apiCode) && !/installMockIfNeeded\s*\(/.test(apiCode),
  '入口副作用还在，mock 会重新进包'
);
check('src/api.ts 从 platform/api 透传', /from\s+['"]\.\/platform\/api['"]/.test(apiSrc), 'api 入口没切到 platform/api');

/* 正式页不能被预览页覆盖 */
const indexHtml = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
check('dist/index.html 仍指向 ./app.js', /src="\.\/app\.js"/.test(indexHtml), '正式页脚本引用不对');
check('dist/index.html 不指向 preview.js', !/preview\.js/.test(indexHtml), '正式页被预览产物污染');

/* ============================================================
 * 2. 预览包：mock 必须还在（别把预览弄坏）
 * ============================================================ */
check('预览包含 installMockIfNeeded', previewSrc.includes('installMockIfNeeded'), '预览入口没装 mock');
check('预览包含种子数据（Admin@123）', previewSrc.includes('Admin@123'), '预览数据缺失');
check('预览包和正式包确实不同', previewSrc !== appSrc, '两个产物内容相同');

const previewHtml = fs.readFileSync(previewHtmlPath, 'utf8');
check('preview.html 指向 ./preview.js', /src="\.\/preview\.js"/.test(previewHtml), '预览页脚本引用不对');
check('preview.html 不引用 ./app.js', !/src="\.\/app\.js"/.test(previewHtml), '预览页还在加载正式脚本');

/* ============================================================
 * 3. 打包配置：预览产物不能进安装包
 * ============================================================ */
const files = (pkg.build && pkg.build.files) || [];
check('build.files 含 "!dist/preview/**"', files.includes('!dist/preview/**'), files.join(', '));

/*
 * electron-builder 的 files 按顺序匹配，排除必须排在包含之后；
 * 顺序反了 "!dist/preview/**" 会被后面的 "dist/**\/*" 再包含回来。
 */
const includeIdx = files.indexOf('dist/**/*');
const excludeIdx = files.indexOf('!dist/preview/**');
check('排除规则排在 dist/**/* 之后', excludeIdx > includeIdx && includeIdx >= 0, { includeIdx, excludeIdx });

/* 双入口构建脚本本身要还在 */
check('build.mjs 有 preview 入口', /index\.preview\.tsx/.test(buildSrc), 'preview 入口丢失');
check('build.mjs 产出 preview.js', /preview\.js/.test(buildSrc), 'preview 产物名丢失');

/*
 * 构建参数守卫（只查**代码**，不查注释）：
 *   build.mjs 的注释里大量出现「--minify」「--sourcemap」这些字样（就是在解释为什么这么配），
 *   拿整份源码正则去扫会把注释判成违规 —— 和 src/api.ts 那条守卫踩的是同一个坑，所以先剥注释。
 */
const buildCode = stripComments(buildSrc);
check('build.mjs 正式包开 --minify', /--minify/.test(buildCode), 'minify 被摘掉了，产物体积会回到 4.4MB');
check('build.mjs 产 --metafile', /--metafile/.test(buildCode), 'metafile 被摘掉了，超预算时没法定位是谁变大的');
check('build.mjs 不开 --sourcemap', !/--sourcemap/.test(buildCode), 'sourcemap 会把源码明文打进安装包');

/* ============================================================
 * 4. 体积预算：单包不许无限长大（评审报告 A4 / I6）
 * ============================================================ */

const MB = 1024 * 1024;

/**
 * 预算为什么是 2.0 MB = 2,097,152 字节（数字来历，别照抄别的项目）：
 *
 *   基准实测（2026-11-29，esbuild 0.28.2，本机 node 22，同一份 src 前后脚各打一次）：
 *     首次基准 13:37   未压缩 4,607,117 字节（4.39 MB） → --minify 后 1,932,111 字节（1.84 MB），降 58.1%
 *     定稿前复测 13:53 未压缩 4,619,169 字节（4.40 MB） → --minify 后 1,939,281 字节（1.85 MB），降 58.0%
 *     （两次差 ~7KB 是因为当天 src/ 一直在被改；降幅稳定在 58%，本身就是个可复现的结论）
 *
 *   A × 1.1 = 1.84 × 1.1 ≈ 2.03 MB，取整到最近的 0.1MB → 2.0 MB。
 *   预算比实测高 8.5%（约 161 KB）：一个页面压缩后大概 20~40 KB，够正常加几个页面。
 *   再宽就没意义了 —— 预算要能提前拦住「不知不觉翻倍」，而不是等它翻完了再说。
 *
 *   **2026-12-08（v0.79.0）抬到 2.1 MB 的账**：加「背景天气特效」时 metafile 实测新增
 *     6,835 字节（shared/weatherFx.js 4,264 + src/components/WeatherLayer.tsx 2,571），
 *     而 v0.78.1 的产物离 2.0 MB 只剩 5,079 字节，于是超了 0.1%（1,756 字节）。
 *     这是「一次性新增一个完整功能切片」，按上面第一条抬；抬到 2.1 MB 后余量 ~100 KB，
 *     仍然拦得住「不知不觉翻倍」。下次再超，请先看 metafile，别习惯性抬。
 *
 * 什么时候该抬这个数（抬的时候必须把理由补进这段注释，别只改常量）：
 *   · 新增了正经重量级依赖（图表库、markdown 渲染器之类）：先看 metafile 确认它值这个体积；
 *   · 一次性新增一批页面（一个完整功能切片）。
 * 什么时候不该抬：
 *   · 「就是代码变多了」。先跑 node scripts/build.mjs 看结尾的前 5 模块 ——
 *     多半是某个页面把整块 antd 组件/图标拖进来了，或者有人把大字符串（base64 图片、模板）塞进 src/。
 *     这类要查原因，不是抬预算：抬一次成本为零的东西就不叫护栏了。
 *
 * 判据用「字节数 ≤ 预算」，不用「降幅 ≥ X%」：降幅会被基线漂移带偏，字节数是绝对值，不会骗人。
 *
 * 抬预算记录：
 *   · 2.1 → 2.15 MB（v0.83.0）：上线结论三态 + 外发策略 + 脱敏三块新逻辑。
 *     按 metafile 查过，增长是散的（CollectionPage / RecordDetail / RecordForm 各长一点，
 *     外加 shared/verdict|sharePolicy|redact 三个新模块），不是哪个页面拖进了整块依赖，
 *     也不是有人把大字符串塞进 src/。一次性功能切片，按上面第二条抬。
 */
/*
 * v0.98.0：判据从「单个 app.js」改成「入口 + 全部 chunk 的总和」。
 * 预算值不动（2.15MB）—— 拆包不改变交付体积，只改变首屏要解析多少。
 */
/*
*   · 2.15 → 2.25 MB（v1.16.0）：一口气加了四个功能切片（窄门发一次 + 契约结构 diff + 记入执行账本、
*     报告回归对比、缺陷台账（集合 + 步骤表 + 三种导出）、全局快捷窗）。实测 four 新模块都是
*     业务代码（ApiSendPanel / schemaDiff / reportDiff / bugExport / QuickPalette 等）和 ReportPage /
*     RecordDetail / CollectionPage 的正常增长，不是拖进了整块 antd 或塞了 base64；按第二条「一次性
*     新增一批页面/完整功能切片」抬。2.25 MB 后余量约 60 KB（2.6%），仍拦得住翻倍级膨胀。
*/
/*
*   · 2.25 → 2.45 MB（v1.18.0）：第三梯队四个小工具一次进来（反向引用面板 BackRefsPanel / 环境对比体检
*     EnvCompareButton / 测试数据池 DataPoolCard + DataTool 保存载入 / 数据体检 DataHealthCard），外加
*     v1.17.0 的数据脱敏卡片（Toolbox）—— 都是业务组件与纯函数模块（shared/backRefs、envCheck、dataPool、
*     dataHealth），不是把整块 antd 或 base64 塞进 src/。实测入口 + 全部 chunk 合计 2.27 MB（超 2.25 约 1.1%），
*     按第二条「一次性新增一批页面/完整功能切片」抬到 2.45 MB；余量约 180 KB（7%），仍拦得住翻倍级膨胀。
*/
const APP_BUDGET_BYTES = Math.round(2.45 * MB);

/**
 * 预算判据：**真实断言和"方向自检"必须共用这一个函数**。
 * 原来那条自检是 `APP_BUDGET_BYTES <= APP_BUDGET_BYTES && APP_BUDGET_BYTES + 1 > APP_BUDGET_BYTES`，
 * 常量自己和自己比，恒真 —— 等于没验。抽成函数后，自检验的就是真正在用的那个判据。
 */
const withinBudget = (bytes, budget) => bytes <= budget;

/* v0.98.0：预算判据用「入口 + 全部 chunk」的总和 */
const jsBytes = collectJsBytes();
const appBytes = jsBytes.total;
const appMb = appBytes / MB;
const budgetMb = APP_BUDGET_BYTES / MB;
const overPct = ((appBytes / APP_BUDGET_BYTES - 1) * 100).toFixed(1);
const overBytes = appBytes - APP_BUDGET_BYTES;

check(
  `dist/app.js 体积 ≤ 预算 ${budgetMb.toFixed(1)} MB`,
  withinBudget(appBytes, APP_BUDGET_BYTES),
  `当前 ${appMb.toFixed(2)} MB / 预算 ${budgetMb.toFixed(2)} MB / 超了 ${overPct}%（多 ${overBytes} 字节）。` +
    '先确认产物是这次构建的（动过 build.mjs 就得 npm run build:renderer 重建，别拿没压缩的旧包下结论）；' +
    '再定位是谁变大的：下面已按 dist/meta.json 打印体积前 10 模块，' +
    '也可以直接跑 node scripts/build.mjs 看结尾的前 5 模块；确认是正常增长再抬 APP_BUDGET_BYTES，并在注释里写清理由'
);

/*
 * 压缩真的生效了吗（判据取「换行密度」，不取「有没有注释」）：
 *   注释在 esbuild 里默认就被剥掉，开不开 --minify 都一样 —— 拿「注释残留」当判据测不出任何东西（实测是假绿）。
 *   有区分度的是换行密度：未压缩产物 4.5MB / 107,086 行 ≈ 43 字节每行；
 *   压缩后 1.9MB / 914 行 ≈ 2,100 字节每行。差 50 倍，阈值 200 稳稳分开两边，也不怕源码风格变化误报。
 *   这条断言的意义：万一有人把 --minify 从 build.mjs 摘掉，体积预算会红，但红的原因可能被误读成
 *   「代码变多了」；这条会直接指出「是没压缩」。
 */
const appNewlines = (appSrc.match(/\n/g) || []).length;
const bytesPerLine = appBytes / Math.max(appNewlines, 1);
budgetInfo = { appBytes, budgetBytes: APP_BUDGET_BYTES, bytesPerLine };
check(
  '正式包确实压缩过（换行密度 ≥ 200 字节/行）',
  bytesPerLine >= 200,
  `当前 ${bytesPerLine.toFixed(0)} 字节/行（未压缩约 43）—— build.mjs 里的 --minify 可能被摘掉了`
);

/* sourcemap 明确不开：asar 一条命令就能解包，带 map 等于把 src/ 的 TSX 源码和注释明文发出去，而且只会更大 */
check('正式包没有 sourceMappingURL', !appSrc.includes('sourceMappingURL'), 'sourcemap 被打开了，源码会外泄');
check('dist/app.js.map 不存在', !fs.existsSync(path.join(ROOT, 'dist', 'app.js.map')), 'sourcemap 文件被产出了');

/* metafile：体积超限时唯一的「是谁变大的」依据，管线断了这条护栏就只剩一个数字 */
const metaPath = path.join(ROOT, 'dist', 'meta.json');
let meta = null;
try {
  meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
} catch (e) {
  meta = null;
}
const metaKey = meta && meta.outputs ? Object.keys(meta.outputs).find((k) => /(^|[\\/])app\.js$/.test(k)) : '';
check(
  'dist/meta.json 存在且含 app.js 的模块明细',
  !!(metaKey && meta.outputs[metaKey].inputs && Object.keys(meta.outputs[metaKey].inputs).length),
  'metafile 没产出或内容不对：build.mjs 的 --metafile 被摘掉了？超预算时就没法定位是谁变大的'
);

/*
 * metafile 必须是「这一次构建」的：meta 里的产物体积要和 dist/app.js 实际字节数对得上。
 * 为什么单独断言：meta.json 是独立文件，可能被别的构建路径覆盖成过期明细
 * （先打 preview、或临时关压缩重建都会）。这时超限打印的「前 10 模块占比」会指错方向 ——
 * 实测踩到过一次 4.40MB 的产物配着 1.84MB 的占比表，比不给数据更误导。
 */
const metaBytes = metaKey ? meta.outputs[metaKey].bytes || 0 : 0;
/*
 * v0.98.0：拆包后 appBytes 是入口与 chunk 的总和，而 meta 里那条输出只是入口。
 * 判据改成「meta 的入口字节数 = 磁盘上的入口字节数」——语义没变（仍是同一次构建），
 * 只是把比较对象从总和改回入口。
 */
const entryBytes = fs.statSync(appPath).size;
check('dist/meta.json 与 dist/app.js 是同一份构建（入口字节数一致）', metaBytes === entryBytes, { metaBytes, entryBytes });

/** 超预算时按 metafile 打印体积前 count 大模块，直接把「凶手」摆到眼前 */
function printTopModules(count) {
  if (!metaKey) {
    console.log('[定位] 读不到 dist/meta.json，先跑 node scripts/build.mjs 重建一次');
    return;
  }
  const out = meta.outputs[metaKey];
  const total = out.bytes || appBytes;
  const mods = Object.entries(out.inputs || {})
    .map(([file, info]) => ({ file: file.replace(/\\/g, '/'), bytes: info.bytesInOutput || 0 }))
    .sort((a, b) => b.bytes - a.bytes);
  console.log(`[定位] 体积前 ${count} 模块（占产物 ${(total / MB).toFixed(2)} MB 的比例）：`);
  mods.slice(0, count).forEach((m, i) => {
    const pct = ((m.bytes / total) * 100).toFixed(1).padStart(5) + '%';
    console.log(`        ${String(i + 1).padStart(2)}. ${pct}  ${(m.bytes / 1024).toFixed(1).padStart(7)} KB  ${m.file}`);
  });
}

if (appBytes > APP_BUDGET_BYTES) printTopModules(10);

/* ============================================================
 * 5. 反向验证：护栏本身能抓住泄漏样本
 * ============================================================ */
{
  const bad = "function installMockIfNeeded(){console.log('[mock] 未检测到 Electron API，使用内存数据预览')}var p='Admin@123';";
  const hitBad = LEAK_NEEDLES.filter((n) => bad.includes(n));
  check('能抓住泄漏的坏样本', hitBad.length === LEAK_NEEDLES.length, hitBad);

  const good = 'function mount(){createRoot(document.getElementById("root"))}';
  const hitGood = LEAK_NEEDLES.filter((n) => good.includes(n));
  check('正常包不误报', hitGood.length === 0, hitGood);

  /*
   * 压缩后的坏样本：标识符已经被改名（installMockIfNeeded 不见了），但字符串还在。
   * 两条一起断言，把「压缩产物上靠标识符查是假绿、靠字符串查才是真的」这件事钉在门禁里：
   * 将来谁把 STRING_NEEDLES 删了只留标识符断言，下面第二条就得红。
   */
  const badMin = '(()=>{function a(){console.log("[mock] 未检测到 Electron API，使用内存数据预览")}a();var c="Admin@123"})();';
  const hitMin = STRING_NEEDLES.filter((n) => badMin.includes(n));
  check('能抓住「压缩后」的泄漏样本（字符串哨兵不受改名影响）', hitMin.length === STRING_NEEDLES.length, hitMin);
  check(
    '压缩样本里标识符确实已被改名（证明标识符断言不能单独兜底）',
    !badMin.includes('installMockIfNeeded'),
    '样本不真实'
  );
}

/*
 * 体积预算的反向验证没法在这里做（要真去改 BUILD 产出一个超预算的包），
 * 所以做的是「判定与文案」这一层：确认超限时算出来的百分比/差额是给执行人看的，不是 NaN。
 * 真实反向验证的手法记录在交付说明里：把 build.mjs 的 minify 改成 false 重建 → 本套件必须红。
 */
{
  const sampleBytes = APP_BUDGET_BYTES + 104857; // 超 0.1 MB
  const samplePct = ((sampleBytes / APP_BUDGET_BYTES - 1) * 100).toFixed(1);
  /**
   * 这里原来钉的是 '5.0'（2.0 MB 预算下超 0.1 MB = 5.0%）。预算一抬到 2.1 MB 它就变 4.8，
   * 于是护栏自己先红了 —— 典型的「断言写成了常量的影子」。
   * 要验的是「算出来是个看得懂的数」，不是那个数具体等于几，所以改成量级与有限性。
   */
  const pct = Number(samplePct);
  check(
    '超预算时能算出「超了 Z%」（文案不会变 NaN）',
    Number.isFinite(pct) && pct > 0 && pct < 20,
    samplePct
  );
  /*
   * 双向验真实判据：预算本身算通过、多 1 字节算超。
   * 只验一个方向不够 —— 判据写成 `>=` 或 `<` 都能蒙对一半。
   */
  /*
   * v0.98.0：拆包之后必须能看出「首屏 / 懒加载」各占多少。
   * 没有这几条，谁也说不清"这次拆包到底让首屏变小了没有"。
   */
  {
    const js = collectJsBytes();
    check('有代码分割（chunks/ 下至少 1 个文件）', js.chunks >= 1, js.chunks);
    check('首屏体积 = 入口 + 静态 chunk（不是只算入口）', js.firstPaint > 0 && js.firstPaint <= js.total, JSON.stringify({ firstPaint: js.firstPaint, total: js.total }));
    check('懒加载 chunk 确实存在（重页面拆出去了）', js.lazy > 0 && js.lazyFiles.length >= 3, JSON.stringify(js.lazyFiles.map((x) => x.name)));
    check('懒加载体积占总量的 5%~60%', js.lazy / js.total >= 0.05 && js.lazy / js.total <= 0.6, ((js.lazy / js.total) * 100).toFixed(1) + '%');
    check('首屏比总量小（拆包真的减轻了首屏）', js.firstPaint < js.total, JSON.stringify({ firstPaint: js.firstPaint, total: js.total }));
  }

  check(
    '预算判定方向正确（咬住 withinBudget 本身，不是常量的影子）',
    withinBudget(APP_BUDGET_BYTES, APP_BUDGET_BYTES) === true &&
      withinBudget(APP_BUDGET_BYTES + 1, APP_BUDGET_BYTES) === false &&
      withinBudget(APP_BUDGET_BYTES - 1, APP_BUDGET_BYTES) === true,
    'withinBudget 方向写反了'
  );
}

report();
process.exit(results.filter((r) => !r.ok).length ? 1 : 0);

function report() {
  const failed = results.filter((r) => !r.ok);
  console.log('===== 生产包护栏：mock 隔离 + 体积预算 =====');
  console.log('app.js 体积:', fs.existsSync(appPath) ? fs.statSync(appPath).size + ' 字节' : '(缺失)');
  if (budgetInfo) {
    console.log(
      '  └ 预算 ' + budgetInfo.budgetBytes + ' 字节，已占 ' +
        ((budgetInfo.appBytes / budgetInfo.budgetBytes) * 100).toFixed(1) + '%；' +
        '换行密度 ' + budgetInfo.bytesPerLine.toFixed(0) + ' 字节/行（未压缩约 43）'
    );
  }
  console.log('preview.js 体积:', fs.existsSync(previewJsPath) ? fs.statSync(previewJsPath).size + ' 字节' : '(缺失)');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
}
