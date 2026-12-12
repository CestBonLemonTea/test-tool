/* 品牌图标：外链文件版（v0.85.0 起不再内联 base64） */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const exists = (...p) => fs.existsSync(path.join(root, ...p));

const sidebarSrc = read('src', 'components', 'Sidebar.tsx');
const cssSrc = read('src', 'styles.css');
const brandTs = read('src', 'assets', 'brand.ts');
const buildSrc = read('scripts', 'build.mjs');

/* ---------- 1. 组件 ---------- */
check('导入了 BRAND_ICON', /import \{ BRAND_ICON \}/.test(sidebarSrc), 'no import');
check('brand-mark 里有 img', /brand-mark-img/.test(sidebarSrc), 'no img');
check('不再用闪电图标', !/ThunderboltFilled/.test(sidebarSrc), 'still used');
check('img 有 alt（无障碍）', /<img[^>]*alt=/.test(sidebarSrc), 'no alt');

/* ---------- 2. 资源：只导出路径（v0.85.0 把 40 KB base64 搬出 app.js）---------- */
check('brand.ts 导出 BRAND_ICON', /export const BRAND_ICON/.test(brandTs), 'no export');
check('**不再内联 data URI**（这 40 KB 会陪着每帧解析）', !/data:image\/png;base64,/.test(brandTs), 'still data uri');
check('导出的是 ./brand.png 路径', /BRAND_ICON\s*=\s*['"]\.\/brand\.png['"]/.test(brandTs), brandTs.slice(-200));
check('brand.ts 已经瘦到 2 KB 以内（原来是 40 KB）', brandTs.length < 2048, brandTs.length);

/* 源图（唯一事实源）：build/brand.png 必须存在、是 128x128 的正方形 PNG */
{
  const png = path.join(root, 'build', 'brand.png');
  check('build/brand.png 存在（换图只改这一个文件）', fs.existsSync(png), 'no source png');
  if (fs.existsSync(png)) {
    const buf = fs.readFileSync(png);
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    check('build/brand.png 是合法 PNG', isPng, buf.slice(0, 4).toString('hex'));
    check('图片不是空壳', buf.length > 5000, buf.length);
    if (isPng && buf.length > 24) {
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      check('图标是正方形', w === h, { w, h });
      check('图标尺寸 128', w === 128, w);
    }
  }
}

/* ---------- 3. 样式 ---------- */
check('CSS 有 brand-mark-img', /\.brand-mark-img/.test(cssSrc), 'no css');
check('图片 cover 裁切', /object-fit:\s*cover/.test(cssSrc), 'no cover');
check('不再有紫色渐变', !/\.brand-mark \{[^}]*linear-gradient/.test(cssSrc), 'still gradient');
check('圆角保留', /\.brand-mark \{[^}]*border-radius/.test(cssSrc), 'no radius');
/*
 * v0.91.0：尺寸从「写死 36px」改成「宽度 56px + 高度靠 align-self: stretch 跟随三行文字」。
 * 这条断言也跟着变严：要求 ① 宽度是 56 ② 必须有 align-self: stretch（高度跟着文字块走）
 * ③ **不许**再写死 height —— 写死高度就回到「图标和文字块不等高」的老问题。
 */
check(
  '品牌图标尺寸跟着三行文字走（宽 56px + align-self: stretch 等高、不写死高度）',
  /\.brand-mark \{[^}]*width:\s*56px/.test(cssSrc) &&
    /\.brand-mark \{[^}]*align-self:\s*stretch/.test(cssSrc) &&
    !/\.brand-mark \{[^}]*height:\s*\d+px/.test(cssSrc),
  'size not 56 / stretch, or height hardcoded'
);

/* ---------- 4. 构建链路：图标得真的被拷进产物 ---------- */
check('build.mjs 会把 brand.png 拷进产物', /copyFileSync\(brandPng/.test(buildSrc), 'not copied');
check('正式包与预览包都拷（两处 copyFileSync）', (buildSrc.match(/copyFileSync\(brandPng/g) || []).length === 2, (buildSrc.match(/copyFileSync\(brandPng/g) || []).length);

/* ---------- 5. 产物护栏：app.js 里不许再出现 base64 图标 ----------
   这一段只在构建过之后才有意义（test-bundle 已经要求 dist 存在且不旧），
   所以按「产物在就查、不在就跳过并说明」处理，不额外给干净环境加门槛。 */
{
  const appJs = path.join(root, 'dist', 'app.js');
  if (fs.existsSync(appJs)) {
    const bundle = fs.readFileSync(appJs, 'utf8');
    check('dist/app.js 里搜不到内联 PNG base64（省下的 40 KB 真搬走了）', bundle.indexOf('data:image/png;base64,') < 0, 'still embedded');
    check('dist/brand.png 跟着产出（否则侧栏图标会空）', exists('dist', 'brand.png'), 'missing');
  } else {
    check('dist 未构建，跳过产物检查（先跑 npm run build:renderer）', true);
  }
}

const failed = results.filter((r) => !r.ok);
console.log('===== 品牌图标测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
