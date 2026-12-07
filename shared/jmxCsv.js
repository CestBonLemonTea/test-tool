/**
 * CSV 参数文件的路径规划（v0.76.3）。
 *
 * 为什么需要它：
 *   JMeter 的 CSV Data Set 里 `<filename>` 是**相对 .jmx 所在目录**解析的。
 *   从「测试数据」页生成的文件落在工作区，脚本却可能存到项目目录，
 *   生成器如果照抄用户给的绝对路径 → 换台机器就废；照抄文件名 → 一跑就
 *   FileNotFoundException，而 JMeter GUI 里脚本看上去是好的。
 *   所以写进 jmx 的只能是「相对文件名」，而文件本身要跟脚本待在同一目录。
 *
 * 为什么是纯字符串实现（不 require('path')）：
 *   这个模块要被 Node 侧（ipc-jmx 落盘时）和测试同时用，还要能在浏览器预览里跑
 *   （shared/ 下的文件会被打包进渲染进程）。renderer 里没有 'path'，
 *   而这里的逻辑只是「切分隔符 + 拼目录」，用不着完整 path 语义。
 *   Windows 上 '\' 和 '/' 混用是常态（用户从资源管理器复制出来的就是 '\'），
 *   两边都按分隔符处理。
 */

/** 三种「绝对路径」：盘符 C:\ 、UNC \\server\ 、POSIX /usr/ */
function isAbsolutePath(p) {
  const s = String(p == null ? '' : p);
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s) || (s.charAt(0) === '/' && s.charAt(1) !== '/');
}

/** 只取最后一段（去掉尾部分隔符） */
function baseName(p) {
  const s = String(p == null ? '' : p).replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

/** 只取目录部分（没有分隔符时返回空串） */
function dirName(p) {
  const s = String(p == null ? '' : p).replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i > 0 ? s.slice(0, i) : '';
}

/** 两个目录是不是同一个（Windows 大小写不敏感，末尾分隔符不影响） */
function sameDir(a, b) {
  const norm = (v) => String(v == null ? '' : v).replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  return !!x && x === y;
}

/** 拼目录 + 文件名（沿用 jmxDir 里的分隔符风格，避免同一路径出现两种斜杠） */
function joinPath(dir, name) {
  const d = String(dir == null ? '' : dir).replace(/[\\/]+$/, '');
  if (!d) return String(name);
  const sep = d.indexOf('\\') >= 0 ? '\\' : '/';
  return d + sep + String(name);
}

/**
 * 决定 CSV 该怎么写进 jmx。
 *
 * @param {string} rawName    用户填/交接过来的 CSV 名字（可能是裸文件名、相对路径、绝对路径）
 * @param {string} jmxDir     jmx 将要保存到的目录
 * @returns {{kind: 'none'|'relative'|'same-dir'|'copy', fileName?: string, copyFrom?: string, copyTo?: string, warning?: string}}
 *   - none      没启用 CSV
 *   - relative  用户填的是相对名：原样写进 jmx，是否真的存在于该目录由调用方查
 *   - same-dir  绝对路径但就在 jmx 目录里 → 只写文件名
 *   - copy      绝对路径在别处 → 需要把它复制到 jmx 目录，再写文件名
 */
function planCsvPath(rawName, jmxDir) {
  const raw = String(rawName == null ? '' : rawName).trim();
  if (!raw) return { kind: 'none' };

  if (!isAbsolutePath(raw)) {
    return { kind: 'relative', fileName: raw };
  }

  const base = baseName(raw);
  if (!base) return { kind: 'none' };

  if (sameDir(dirName(raw), jmxDir)) {
    return { kind: 'same-dir', fileName: base };
  }

  return {
    kind: 'copy',
    fileName: base,
    copyFrom: raw,
    copyTo: joinPath(jmxDir, base),
    warning: 'CSV 不在脚本目录，保存时会复制一份到「' + jmxDir + '」——JMeter 按脚本所在目录找它。'
  };
}

/**
 * 从 CSV 首行读出变量名（也要能处理 BOM）。
 *
 * 为什么要有它：交接过来的是文件路径，变量名只能从表头读。
 * 不读表头的话用户还得回「测试数据」页瞄一眼列名，纯属重复劳动。
 * 分隔符只认逗号（我们生成的文件用逗号），但首格要剥掉 UTF-8 BOM。
 *
 * @param {string} text CSV 全文或至少首行
 * @param {string} [delimiter]
 * @returns {string[]} 去空白后的非空变量名
 */
function readHeaderNames(text, delimiter = ',') {
  const s = String(text == null ? '' : text);
  const lineEnd = s.indexOf('\n');
  const first = (lineEnd >= 0 ? s.slice(0, lineEnd) : s).replace(/^\uFEFF/, '').replace(/\r$/, '');
  if (!first.trim()) return [];
  return first
    .split(delimiter)
    .map((v) => v.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

module.exports = {
  isAbsolutePath,
  baseName,
  dirName,
  sameDir,
  joinPath,
  planCsvPath,
  readHeaderNames
};
