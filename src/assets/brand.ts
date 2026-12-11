/**
 * 品牌图标 —— **只导出路径，不再内联 base64**（v0.85.0）。
 *
 * 来源：用户提供的立绘（_scratch/keep/IMG_20261119_154550.png，实为 WebP 2560x2144），
 * 裁成正方形 + 缩放到 128x128（完整包住帽子 / 双手 / 毛衣领口）。
 * 生成方式见 _scratch/2026-11-27/icon-apply.py（v0.67 换图时重跑那个脚本）。
 *
 * ============================================================
 * 为什么从 data URI 改成外链文件
 * ============================================================
 * 以前这里躺着一串 40 KB 的 base64，陪着 app.js 一起被解析 —— 而它只是一张
 * 侧栏左上角 36px 的小图。v0.85.0 发版时 app.js 已经顶到预算的 99.2%（只剩 18 KB），
 * 搬走这 40 KB 是最便宜的余量来源：图片进 `dist/brand.png`，JS 里只留一行路径。
 *
 * 现在**唯一的事实源是 `build/brand.png`**（构建时由 scripts/build.mjs 拷进 dist/）。
 * 换图流程：换 `build/brand.png` → `npm run build:renderer`，不用再动这个文件。
 * 以前那句「src/assets/brand.ts 和 build/brand.png 必须一起改」的坑，到这里结束了。
 *
 * 路径写 `./brand.png`（相对 index.html 所在目录）：正式包在 `dist/`、预览包在
 * `dist/preview/`，两边都会各拷一份，所以同一行路径两边都对。
 */
export const BRAND_ICON = './brand.png';
