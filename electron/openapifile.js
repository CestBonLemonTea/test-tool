'use strict';
/**
 * OpenAPI 文件解析（JSON / YAML）。
 *
 * 和 electron/openapi.js 的区别：
 *   openapi.js   是「同步到接口记录」用（写数据库）
 *   本文件       是「直接生成代码骨架」用（不写库，只读文件）
 *
 * 为什么要单独做：
 *   用户可能只有一份 openapi.json/yaml，不想污染接口记录表，
 *   只想生成几个测试类骨架。
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const openapi = require('./openapi');

/** 文件大小上限（和 apis:sync 一致） */
const MAX_SIZE = 40 * 1024 * 1024;

/**
 * 只认这三种扩展名（v0.74.7）。
 *
 * 老实现是「.yaml/.yml 走 YAML，其它全当 JSON，JSON 失败再拿 YAML 试一把」——
 * 等于对任何文件都跑一遍 YAML 解析。而 YAML 能解析的东西远比 OpenAPI 多，
 * 锚点/别名还会被展开成图，正是那个「521 字节 → 77MB」的入口。
 * 用户手上就三种文件（Apifox 导出 .json，手写 .yaml/.yml），收窄没有副作用。
 */
const ALLOWED_EXT = ['.json', '.yaml', '.yml'];

/**
 * 解析前的别名数量预检（v0.74.7）。
 *
 * 数的是 YAML 的锚点 `&name` 和别名 `*name`。刻意带上前导分隔符
 * （行首 / 空白 / `,` `[` `{`），这样描述里 markdown 的 `**加粗**`、`- '*.js'`
 * 这类不会误判成别名 —— 假警报会让人直接忽略这个检查。
 *
 * 为什么是 500：正常导出里锚点只用来复用几个基础 schema，几十个已经算多；
 * 而十来层嵌套别名就足够把展开量做成指数级。500 留了 10 倍余量，
 * 又远低于「解析完才发现内存爆掉」的那个点。
 */
const MAX_YAML_ALIASES = 500;
const ALIAS_TOKEN_RE = /(?:^|[\s,[{])[&*][A-Za-z_][\w-]*/gm;

/**
 * 读文件并解析成对象。
 * @param {string} filePath
 * @returns {{ok: boolean, doc?: any, message?: string, code?: string}}
 */
function loadFile(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return { ok: false, message: '没给文件路径' };
  if (!fs.existsSync(p)) return { ok: false, message: '文件不存在' };

  const ext = path.extname(p).toLowerCase();
  if (ALLOWED_EXT.indexOf(ext) < 0) {
    return {
      ok: false,
      code: 'BAD_FILE_EXT',
      message: '只支持 OpenAPI 的 .json / .yaml / .yml 文件（当前是「' + (ext || '无扩展名') + '」）'
    };
  }

  let raw;
  try {
    const st = fs.statSync(p);
    if (st.size > MAX_SIZE) return { ok: false, message: '文件超过 40MB，先在 Apifox 里只导出要测的目录' };
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    return { ok: false, message: '读文件失败：' + (e && e.message) };
  }

  // 去 BOM
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

  const isYaml = ext !== '.json';

  /**
   * 别名预检必须在 yaml.load **之前**：等到解析完再数就已经把内存吃掉了。
   */
  if (isYaml) {
    const aliasCount = (raw.match(ALIAS_TOKEN_RE) || []).length;
    if (aliasCount > MAX_YAML_ALIASES) {
      return {
        ok: false,
        code: 'DOC_TOO_COMPLEX',
        message:
          'YAML 里的锚点/别名太多（' +
          aliasCount +
          ' 个，上限 ' +
          MAX_YAML_ALIASES +
          '），展开会吃掉大量内存，已拒绝。请让开发重新导出（别用 &/* 复用节点）'
      };
    }
  }

  try {
    if (isYaml) return { ok: true, doc: yaml.load(raw) };
    return { ok: true, doc: JSON.parse(raw) };
  } catch (e) {
    // 不再「JSON 失败就当 YAML 再试一把」：扩展名决定解析器，错了就说清楚
    return { ok: false, message: '解析失败：' + (e && e.message) };
  }
}

/**
 * 解析 OpenAPI 文件，返回接口列表（**不写数据库**）。
 *
 * @param {string} filePath
 * @returns {{ok: boolean, items?: any[], doc?: string, file?: string, message?: string, code?: string}}
 */
function parseFile(filePath) {
  const loaded = loadFile(filePath);
  if (!loaded.ok) return loaded;

  const doc = loaded.doc;
  if (!doc || typeof doc !== 'object') {
    return { ok: false, message: '文件内容不是合法的 OpenAPI 文档' };
  }

  // 先做版本检查（parseOpenApi 对 Swagger 2.0 会抛错）
  const ver = String(doc.openapi || doc.swagger || '');
  if (doc.swagger && !doc.openapi) {
    return { ok: false, message: '这是 Swagger 2.0，请在 Apifox 里重新导出为 OpenAPI 3' };
  }
  if (!ver.startsWith('3.')) {
    return { ok: false, message: '不是 OpenAPI 3 文档（openapi 字段：' + (ver || '缺失') + '）' };
  }
  if (!doc.paths || !Object.keys(doc.paths).length) {
    return { ok: false, message: '文档里没有 paths（没有接口）' };
  }

  // 交给既有的解析器（它返回 {items, stats, doc}，失败时抛异常）
  let parsed;
  try {
    parsed = openapi.parseOpenApi(doc);
  } catch (e) {
    /**
     * code 原样带上去：DOC_TOO_COMPLEX（超预算）和「文档本身不对」是两回事，
     * 界面要能给出不同的下一步（前者让开发拆小，后者让用户换文件）。
     */
    return { ok: false, message: '解析失败：' + (e && e.message), code: (e && e.code) || 'PARSE_FAILED' };
  }
  if (!parsed || !Array.isArray(parsed.items)) {
    return { ok: false, message: '解析结果为空' };
  }
  if (!parsed.items.length) {
    return { ok: false, message: '文档里没有可用的接口' };
  }

  // 给每个 item 一个稳定的临时 id（前端选完直接用它生成，不用查库）
  const items = (parsed.items || []).map((it, i) => Object.assign({}, it, { tmpId: `tmp-${i}` }));

  return {
    ok: true,
    items,
    doc: parsed.doc || '',
    file: filePath
  };
}

module.exports = { parseFile, loadFile };