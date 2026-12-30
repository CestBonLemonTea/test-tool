'use strict';
/**
 * 拼接 styles 片段 → src/styles.css（P2 · styles.css 拆分）
 *
 * 为什么需要一个独立脚本而不是塞进 build.mjs：
 *   · build.mjs 是 ESM 构建脚本，跑一次要 300ms+ 还要动 dist/；
 *   · 改样式的时候只想快速重拼，`npm run build:styles` 更顺手；
 *   · 自检（selfcheck）也要调它来验「聚合文件与片段一致」，那时不该顺手构建 dist。
 *
 * 顺序就是 P越前面的文件越先：
 *   01-tokens → 02-shell → 03-pages → 04-antd → 05-features
 * **04-antd 必须排在 03-pages 之后**：antd 的覆盖规则依赖前面已经定义好的容器类。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src', 'styles');
const OUT = path.join(ROOT, 'src', 'styles.css');

const ORDER = ['01-tokens.css', '02-shell.css', '03-pages.css', '04-antd.css', '05-features.css', '06-api-send.css', '07-report-diff.css', '08-bugs.css', '09-palette.css', '10-backrefs.css', '11-envcheck.css', '12-datapool.css', '13-datahealth.css', '14-todos.css'];

/**
 * 纯函数：按 ORDER 拼出聚合文本，**不写盘**。
 * 自检要用它比对「聚合文件是否等于片段拼接」，所以写盘和拼装必须分开。
 * @returns {string} 聚合后的 css 文本（缺片段时返回空串）
 */
function compose() {
  const missing = ORDER.filter((f) => !fs.existsSync(path.join(SRC_DIR, f)));
  if (missing.length) return '';
  const parts = ORDER.map((f) => fs.readFileSync(path.join(SRC_DIR, f), 'utf8').replace(/\s+$/, ''));
  return parts.join('\n\n') + '\n';
}

function build() {
  const text = compose();
  if (!text) {
    console.error('[build:styles] 缺片段，拼不出来');
    process.exitCode = 1;
    return '';
  }
  /*
   * 内容一样就不写盘。
   *
   * 这不只是省事：test-bundle 有一条「dist 产物不旧于源码」的护栏，
   * 而每次 build:preview 都会先跑本脚本 —— 如果无条件重写 src/styles.css，
   * 它的 mtime 就会比 dist/app.js 新，护栏立刻变红（实测踩过）。
   * 内容没变就别碰文件，mtime 保持原样，护栏就不会误报。
   */
  let prev = '';
  try {
    prev = fs.readFileSync(OUT, 'utf8');
  } catch (e) {
    prev = '';
  }
  if (prev === text) return '';
  fs.writeFileSync(OUT, text, 'utf8');
  return text;
}

if (require.main === module) {
  const text = build();
  if (text) {
    const lines = text.split(/\r?\n/).length;
    console.log('[build:styles] src/styles.css 已重拼：' + ORDER.length + ' 个片段 / ' + lines + ' 行 / ' + (Buffer.byteLength(text) / 1024).toFixed(1) + ' KB');
  }
}

module.exports = { build, compose, ORDER, SRC_DIR, OUT };
