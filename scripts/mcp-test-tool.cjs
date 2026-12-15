#!/usr/bin/env node
'use strict';
/**
 * mcp-test-tool.cjs —— 测试工作台的只读 MCP 服务（stdio / JSON-RPC 2.0）
 *
 * 设计约束（照 docs 里的硬规矩来）：
 *   1. 只读：把 data.db 拷到临时文件再用 sql.js 读，读完立刻删临时文件；
 *      全程不打开原库、不监听端口、不联网、不写 data.db。
 *   2. 不引第三方 MCP SDK：协议就 initialize / tools/list / tools/call 三个方法，
 *      手写比装包省事，也少一个供应链风险。
 *   3. 脱敏 / 外发策略是另外两个模块（shared/sharePolicy.js、shared/redact.js）。
 *      它们是「延迟 require + try/catch」：缺失或抛错时降级成本地最保守策略，
 *      并把降级写进结果的 warnings，绝不假装已经脱敏。
 *   4. 输出一律是 MCP 的 content:[{type:'text', text}]，文本里是缩进 JSON。
 *
 * 调试用环境变量：
 *   TT_DATA_DIR              指定数据目录（测试用）
 *   TT_MCP_FORCE_DEGRADE=1   强制走降级路径（测试降级逻辑用，不影响正常使用）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'test-tool';
const SERVER_VERSION = '1.0.0';
const APP_NAME = '测试工作台';
const MAX_SEARCH = 20;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const FORCE_DEGRADE = process.env.TT_MCP_FORCE_DEGRADE === '1';

/* ============================================================
 * 数据目录 / 只读打开
 * ============================================================ */

/** 和 electron/main.js 的 resolveDataDir 保持同一套顺序 */
function resolveDataDir() {
  if (process.env.TT_DATA_DIR) return process.env.TT_DATA_DIR;
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (portableDir && fs.existsSync(path.join(portableDir, 'portable.marker'))) {
    return path.join(portableDir, 'data');
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, APP_NAME);
}

function resolveDbPath() {
  return path.join(resolveDataDir(), 'data.db');
}

class DbMissingError extends Error {}

let sqlPromise = null;
function loadSqlJs() {
  if (!sqlPromise) {
    const initSqlJs = require('sql.js');
    sqlPromise = initSqlJs({
      locateFile: (file) => path.join(path.dirname(require.resolve('sql.js')), file)
    });
  }
  return sqlPromise;
}

/**
 * 每次调用都重新读一次库（readFileSync → sql.js 内存库）。
 *
 * P2-4：原来这里是「把整库 copyFileSync 到 %TEMP%\tt-mcp-<pid>-<ts>.db，读完再 unlink」。
 * 那样做有两个毛病，都只能靠「别造那个文件」解决：
 *   1. **崩溃就留一份完整的库副本**在 %TEMP% 里（进程被杀 / 断电 / 蓝屏时 finally 不跑），
 *      而那份副本是**没脱敏的整库** —— 比接口返回值危险得多；
 *   2. 每个工具调用都要多一次全量拷贝 + 删除，库大的时候纯属浪费。
 *
 * 现在改成：直接 readFileSync 进内存交给 sql.js。
 * 语义与原来的「拷一份再读」等价 —— 原来拷的也只有 data.db 这一个文件（没带 -wal/-shm），
 * 和 readFileSync 读到的字节一模一样；我们还是**只读**，不打开原库、不写原库、不加锁。
 */
async function openDb() {
  const src = resolveDbPath();
  if (!fs.existsSync(src)) {
    throw new DbMissingError('找不到 data.db（' + src + '），先打开测试工作台跑一次');
  }
  let buf;
  try {
    buf = fs.readFileSync(src);
  } catch (e) {
    throw new DbMissingError('读不了 data.db（' + src + '）：' + ((e && e.message) || e));
  }
  const SQL = await loadSqlJs();
  return new SQL.Database(buf);
}

/**
 * 这个库有没有设 PIN 锁屏密码（P2-4）。
 *
 * MCP 是**另一个进程**，主进程那套「锁屏门禁」（解锁态才放行 40+ 个敏感通道）管不到它；
 * 但它的数据来源就是同一个 data.db —— 换句话说：设了 PIN、界面锁着，外部 AI 客户端
 * 照样能把整库读出来。所以这里补一条同源的门禁：**有 PIN 就不服务**，除非用户显式
 * 开了环境变量（他知道自己在绕过锁屏，自己负责）。
 *
 * 读法：`meta` 表里 `settings` 那行是 JSON，其中 `pin` 非空 = 设过 PIN。
 * 任何一步读不到都按「没有 PIN」处理 —— MCP 不能因为读不到设置就整个不干活。
 *
 * @param {object} db sql.js 数据库句柄
 * @returns {boolean}
 */
function hasPinConfigured(db) {
  try {
    const rows = all(db, "SELECT v FROM meta WHERE k = 'settings'");
    if (!rows.length) return false;
    const raw = rows[0].v;
    const settings = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const pin = settings && settings.pin;
    if (!pin) return false;
    if (typeof pin === 'string') return pin.trim().length > 0;
    if (typeof pin === 'object') return !!(pin.hash || pin.salt);
    return !!pin;
  } catch (e) {
    return false;
  }
}

/** 允许绕过 PIN 门禁的显式开关（默认关；开了之后在结果里照样带一条 warning 提示） */
const ALLOW_WITH_PIN = process.env.TT_MCP_ALLOW_PIN === '1';

/** 这一次调用里「确实碰到了设过 PIN 的库、并且靠豁免放行了」——给结果补一条 warning */
let pinBypassed = false;

/**
 * 打开库 + 过 PIN 门禁。
 *
 * @returns {Promise<object>} sql.js 数据库句柄
 * @throws {DbMissingError} 没库 / 设了 PIN 且没开豁免（两种情况都不该回任何数据）
 */
async function openDbGated() {
  const db = await openDb();
  if (hasPinConfigured(db)) {
    if (ALLOW_WITH_PIN) {
      pinBypassed = true;
      return db;
    }
    try {
      db.close();
    } catch (e) {
      /* 关不掉也不影响结论 */
    }
    throw new DbMissingError(
      '这个库里设了 PIN 锁屏密码，MCP 服务默认不读（它不走主进程，绕过了锁屏门禁）。' +
        '要么在测试工作台里关掉锁屏密码，要么给 MCP 配置加环境变量 TT_MCP_ALLOW_PIN=1（明确接受绕过锁屏）。'
    );
  }
  return db;
}

/**
 * 标题脱敏（P2-4）。
 *
 * 标题是用户自己起的名字，最常见的是「客户A-生产-172.16.3.4-登录」这种 ——
 * 里面是客户名和**内网地址**。原来这里只对 `data` 过脱敏，`title` 原样回给外部客户端，
 * 于是 6 个工具全都在漏标题（search_records / get_record / get_element / get_jmx_detail / search_cases…）。
 *
 * 走 redact.js 的同一套规则（maskText 吃主机名/手机号/JWT/邮箱…，maskPath 折 Windows 路径），
 * 但 **maskText 只认带协议头的主机名**：`https://172.16.3.4/x` 会被换成 host-N，
 * 标题里那个裸的 `172.16.3.4` 认不出。标题恰恰是裸 IP 最常见的地方，所以本文件补一条
 * 裸 IPv4 打码（只在本文件内、只用于标题出口；不改 shared/redact.js）。
 *
 * 取不到 redact 模块时**原样返回** —— 这里不重写一份降级正则，因为隔壁 data 那一侧的
 * 降级会把情况写进 warnings，标题跟着一起降级是同一件事，没必要做两套口径。
 *
 * @param {string} title
 * @returns {string}
 */
function maskTitle(title) {
  const s = String(title === undefined || title === null ? '' : title);
  if (!s) return s;
  let out = s;
  try {
    const mod = require('../shared/redact.js');
    if (mod && typeof mod.maskText === 'function') {
      const r = mod.maskText(out);
      if (r && typeof r.value === 'string') out = r.value;
    }
    if (mod && typeof mod.maskPath === 'function') {
      const p = mod.maskPath(out);
      if (p && typeof p.value === 'string') out = p.value;
    }
  } catch (e) {
    /* 脱敏模块不可用：退回原文（和 data 一侧同样处理：模块缺失会被写进 warnings） */
  }
  // 裸 IPv4（前面不是数字/点，后面也不是）：maskText 只认带协议头的主机名，标题里这形态最常见。
  // 先打 v4 再走 maskPath/正则都不受影响，因为打出来的 `***` 不含数字和点。
  out = out.replace(BARE_IPV4_RE, '***');
  return out;
}

/** 裸 IPv4：四段 0-255，前后都不能再粘着数字或点（避免把 1.2.3.4.5 这种版本串切一半） */
const BARE_IPV4_RE = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/g;

function all(db, sql, params) {
  const stmt = db.prepare(sql);
  try {
    if (params) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

/** 老库可能没有 deleted_at（虽然迁移 v6 会补），查不到就退一步不筛 */
function selectRecords(db, sql, params) {
  try {
    return all(db, sql, params);
  } catch (e) {
    if (/no such column/i.test(String(e && e.message))) {
      const relaxed = sql.replace(/\s+AND\s+COALESCE\(deleted_at,\s*0\)\s*=\s*0/gi, '');
      return all(db, relaxed, params);
    }
    throw e;
  }
}

function parseData(row) {
  try {
    const v = JSON.parse(row.data || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    return {};
  }
}

/* ============================================================
 * 外发策略 / 脱敏（两个模块都是延迟 require）
 * ============================================================ */

function fallbackIsBlocked(data) {
  if (!data || typeof data !== 'object') return false;
  const v = data.sharePolicy;
  if (typeof v === 'string' && /^(never|block|blocked|deny|forbidden|no-?export)$/i.test(v.trim())) return true;
  if (v && typeof v === 'object' && (v.never === true || v.blocked === true || v.allow === false)) return true;
  if (data.sharePolicy === false && data.shareNever === true) return true;
  if (data.blocked === true || data.shareBlocked === true) return true;
  return false;
}

/**
 * 返回 { blocked, reason, warnings }。
 * 策略模块自己抛错时按「拦截」处理 —— 安全侧宁可错杀，不可漏放。
 */
function checkBlocked(data) {
  const warnings = [];
  if (!FORCE_DEGRADE) {
    let isBlocked = null;
    let loadError = null;
    try {
      const mod = require('../shared/sharePolicy.js');
      if (typeof mod.isBlocked === 'function') isBlocked = mod.isBlocked;
      else loadError = 'isBlocked 未导出';
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') loadError = e.message;
    }
    if (isBlocked) {
      try {
        const blocked = !!isBlocked(data);
        return { blocked, reason: blocked ? '这条记录标记为「禁止外发」，已拦截' : '', warnings };
      } catch (e) {
        return {
          blocked: true,
          reason: '外发策略模块调用失败，已按最保守方式拦截',
          warnings: ['策略模块异常：' + e.message]
        };
      }
    }
    if (loadError) warnings.push('策略模块异常（' + loadError + '），外发判定已降级为本地规则');
    else warnings.push('外发策略模块缺失，外发判定已降级为本地规则');
  } else {
    warnings.push('外发策略模块缺失，外发判定已降级为本地规则（强制降级模式）');
  }
  const blocked = fallbackIsBlocked(data);
  return { blocked, reason: blocked ? '这条记录标记为「禁止外发」，已拦截' : '', warnings };
}

const SECRET_KEY_RE = /(password|passwd|pwd|secret|token|credential|cookie|authorization|api[-_]?key|access[-_]?key|private[-_]?key)/i;

/**
 * 降级脱敏：密钥类字段一律 ***；URL 主机一律换成 host-N（同一主机编号稳定）。
 * 这是「最保守」不是「最好」—— 宁可多打码，也不能把密码漏出去。
 */
function fallbackMask(data) {
  const hits = [];
  const hostMap = new Map();

  function maskUrl(str) {
    return str.replace(/\b(https?|wss?|ftp):\/\/([^\s/?#]+)/gi, (m, scheme, host) => {
      let n = hostMap.get(host);
      if (!n) {
        n = hostMap.size + 1;
        hostMap.set(host, n);
      }
      return scheme + '://host-' + n;
    });
  }

  function walk(v, p) {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, p + '[' + i + ']'));
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        const childPath = p ? p + '.' + k : k;
        const val = v[k];
        if (SECRET_KEY_RE.test(k) && (typeof val === 'string' || typeof val === 'number')) {
          out[k] = '***';
          hits.push(childPath);
        } else {
          out[k] = walk(val, childPath);
        }
      }
      return out;
    }
    if (typeof v === 'string') return maskUrl(v);
    return v;
  }

  return { data: walk(data, ''), hits };
}

function hitsToLine(hits) {
  if (!hits || !hits.length) return '';
  const labels = hits.slice(0, 10).map((h) => {
    if (typeof h === 'string') return h;
    if (h && typeof h === 'object') {
      return [h.path || h.key || h.field, h.kind || h.rule].filter(Boolean).join(' ');
    }
    return String(h);
  });
  const more = hits.length > 10 ? ' 等 ' + hits.length + ' 处' : '';
  return '脱敏命中：' + labels.join('、') + more;
}

function maskData(collection, data) {
  const warnings = [];
  if (!FORCE_DEGRADE) {
    let maskEverything = null;
    let loadError = null;
    try {
      const mod = require('../shared/redact.js');
      if (typeof mod.maskEverything === 'function') maskEverything = mod.maskEverything;
      else loadError = 'maskEverything 未导出';
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') loadError = e.message;
    }
    if (maskEverything) {
      try {
        const r = maskEverything(collection, data);
        // 兼容两种返回形态：{value, hits}（shared/redact.js 现行）与 {data, hits}
        let masked = r;
        if (r && typeof r === 'object') {
          if (r.value !== undefined) masked = r.value;
          else if (r.data !== undefined) masked = r.data;
        }
        const hits = r && Array.isArray(r.hits) ? r.hits : [];
        return { data: masked, hits, warnings };
      } catch (e) {
        warnings.push('脱敏模块调用失败，已按最保守方式处理');
      }
    } else if (loadError) {
      warnings.push('脱敏模块异常（' + loadError + '），已按最保守方式处理');
    }
  }
  const r = fallbackMask(data);
  if (!warnings.length) warnings.push('脱敏模块缺失，已按最保守方式处理');
  return { data: r.data, hits: r.hits, warnings };
}

/** 「禁止外发」的统一文案：forRecord 只回 warnings，没有 reason 字段，这里补回去 */
const BLOCKED_REASON = '这条记录标记为「禁止外发」，已拦截';

/**
 * 一条记录的统一出口：先判能不能外发，再脱敏。
 * 返回 { blocked, reason, data, warnings, hits }
 *
 * v0.85.0 起这里**只是 shared/shareForModel.js 的适配层**：判定与打码都收敛到那边，
 * 本文件不再有第二份实现（「同一逻辑多份实现」正是这个项目的老毛病）。
 * 下面留着的 checkBlocked / maskData 只走一条路：TT_MCP_FORCE_DEGRADE=1 的强制降级，
 * 那条是用来**模拟「模块真的缺失」**的，让 forRecord 自己降级反而测不到这段链路。
 */
function prepareRecord(collection, data) {
  if (!FORCE_DEGRADE) {
    let forRecord = null;
    try {
      const mod = require('../shared/shareForModel.js');
      if (typeof mod.forRecord === 'function') forRecord = mod.forRecord;
    } catch (e) {
      forRecord = null;
    }
    if (forRecord) {
      let r = null;
      try {
        r = forRecord(collection, data);
      } catch (e) {
        r = null; // 落到下面的本地兜底，不把异常抛给协议层
      }
      if (r && typeof r === 'object') {
        const blocked = r.blocked === true || r.allowed === false;
        return {
          blocked,
          reason: blocked ? BLOCKED_REASON : '',
          data: blocked ? null : r.data === undefined ? null : r.data,
          warnings: Array.isArray(r.warnings) ? r.warnings : [],
          hits: Array.isArray(r.hits) ? r.hits : []
        };
      }
    }
  }

  /* ---- 强制降级 / 新模块缺失 / 调用抛错：走 v0.84.0 的老实现（本地兜底） ---- */
  const gate = checkBlocked(data);
  if (gate.blocked) {
    return { blocked: true, reason: gate.reason, data: null, warnings: gate.warnings, hits: [] };
  }
  const masked = maskData(collection, data);
  return {
    blocked: false,
    reason: '',
    data: masked.data,
    warnings: gate.warnings.concat(masked.warnings),
    hits: masked.hits
  };
}

/* ============================================================
 * 摘要（search_records 只回一句话，不整包回 data）
 * ============================================================ */

const SUMMARY_FIELDS = {
  sites: ['name', 'url', 'env'],
  apis: ['name', 'method', 'url', 'module'],
  sqls: ['name', 'db', 'sql'],
  runs: ['name', 'kind', 'result', 'ranAt'],
  pages: ['name', 'url', 'project'],
  flows: ['name', 'pageName', 'kind']
};

function shortValue(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.map(shortValue).filter(Boolean).join('、');
  if (typeof v === 'object') return '';
  return String(v);
}

function summarize(collection, data) {
  if (!data || typeof data !== 'object') return '';
  const picks = SUMMARY_FIELDS[collection] || Object.keys(data);
  const parts = [];
  for (const key of picks) {
    let s = shortValue(data[key]);
    if (!s) continue;
    if (s.length > 60) s = s.slice(0, 60) + '…';
    parts.push(key === 'name' ? s : key + '=' + s);
    if (parts.length >= 3) break;
  }
  return parts.join(' · ');
}

/* ============================================================
 * 工具实现
 * ============================================================ */

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function requireString(args, key, label) {
  const v = args && args[key];
  if (typeof v !== 'string' || !v.trim()) throw new RpcError(-32602, '参数 ' + key + ' 必填' + (label ? '（' + label + '）' : ''));
  return v.trim();
}

function optionalString(args, key) {
  const v = args && args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

async function searchRecords(args) {
  const query = requireString(args, 'query', '搜索关键词');
  const collection = optionalString(args, 'collection');
  const db = await openDbGated();
  const pattern = '%' + escapeLike(query) + '%';
  const where = [
    "(title LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')",
    'COALESCE(deleted_at, 0) = 0'
  ];
  const params = [pattern, pattern, pattern];
  if (collection) {
    where.push('collection = ?');
    params.push(collection);
  }
  const rows = selectRecords(
    db,
    'SELECT id, collection, title, data, updated_at FROM records WHERE ' +
      where.join(' AND ') +
      ' ORDER BY updated_at DESC LIMIT ' +
      MAX_SEARCH,
    params
  );
  db.close();

  const items = [];
  const warnings = [];
  for (const row of rows) {
    const data = parseData(row);
    const rec = prepareRecord(row.collection, data);
    warnings.push(...rec.warnings);
    if (rec.blocked) {
      items.push({ id: row.id, collection: row.collection, blocked: true, note: '禁止外发，已拦截' });
      continue;
    }
    const item = {
      id: row.id,
      collection: row.collection,
      title: maskTitle(row.title),
      updatedAt: row.updated_at,
      summary: summarize(row.collection, rec.data)
    };
    const hitLine = hitsToLine(rec.hits);
    if (hitLine) warnings.push(row.id + ' ' + hitLine);
    items.push(item);
  }
  return {
    query,
    collection: collection || null,
    count: items.length,
    items,
    warnings: dedupe(warnings)
  };
}

async function getRecord(args) {
  const id = requireString(args, 'id', '记录 id');
  const db = await openDbGated();
  const rows = selectRecords(
    db,
    'SELECT id, collection, title, data, tags, favorite, deleted_at, created_at, updated_at FROM records WHERE id = ? AND COALESCE(deleted_at, 0) = 0',
    [id]
  );
  db.close();
  if (!rows.length) return { found: false, id, message: '没有 id 为 ' + id + ' 的记录（也可能已被软删除）' };

  const row = rows[0];
  const rec = prepareRecord(row.collection, parseData(row));
  if (rec.blocked) {
    return { found: true, blocked: true, id: row.id, collection: row.collection, message: rec.reason, warnings: rec.warnings };
  }
  const hitLine = hitsToLine(rec.hits);
  return {
    found: true,
    id: row.id,
    collection: row.collection,
    title: maskTitle(row.title),
    tags: row.tags || '',
    favorite: !!row.favorite,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    data: rec.data,
    warnings: dedupe(rec.warnings.concat(hitLine ? [hitLine] : []))
  };
}

async function listRecords(args) {
  const collection = requireString(args, 'collection', '集合 key');
  let limit = DEFAULT_LIMIT;
  const raw = args && args.limit;
  if (raw !== undefined && raw !== null && raw !== '') {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) throw new RpcError(-32602, '参数 limit 必须是正整数');
    limit = Math.min(Math.floor(n), MAX_LIMIT);
  }
  const db = await openDbGated();
  const rows = selectRecords(
    db,
    'SELECT id, collection, title, data, updated_at FROM records WHERE collection = ? AND COALESCE(deleted_at, 0) = 0 ORDER BY updated_at DESC LIMIT ' +
      limit,
    [collection]
  );
  db.close();
  const items = [];
  const warnings = [];
  for (const row of rows) {
    const gate = checkBlocked(parseData(row));
    warnings.push(...gate.warnings);
    if (gate.blocked) {
      items.push({ id: row.id, blocked: true, note: '禁止外发，已拦截' });
      continue;
    }
    items.push({ id: row.id, title: maskTitle(row.title), updatedAt: row.updated_at });
  }
  return { collection, count: items.length, items, warnings: dedupe(warnings) };
}

/** 元素的形态两种都认：数组，或旧的多行文本「名字 = 定位器」 */
function parseElements(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return [];
    try {
      list = JSON.parse(text);
    } catch (e) {
      return text
        .split(/\r?\n/)
        .map((line) => {
          const m = /^([^=:：]+)\s*[=:：]\s*(.+)$/.exec(line.trim());
          return m ? { name: m[1].trim(), selector: m[2].trim() } : null;
        })
        .filter(Boolean);
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({
      name: String(x.name || '').trim(),
      selector: String(x.selector || '').trim(),
      mode: String(x.mode || '').trim(),
      desc: String(x.desc || x.note || '').trim()
    }))
    .filter((x) => x.name || x.selector);
}

function inferMode(el) {
  if (el.mode) return el.mode;
  const s = el.selector || '';
  return /^\/|^\(\s*\/|^\.\/\//.test(s) ? 'xpath' : 'css';
}

function lastCheckOf(el, pageData) {
  const candidates = [
    ['element.lastCheck', el.lastCheck],
    ['element.verifiedAt', el.verifiedAt],
    ['element.lastVerified', el.lastVerified],
    ['element.checkResult', el.checkResult],
    ['page.lastCheck', pageData && pageData.lastCheck]
  ];
  for (const [where, value] of candidates) {
    if (value !== undefined && value !== null && value !== '') {
      return { available: true, source: where, value };
    }
  }
  return {
    available: false,
    note: '元素数据里没有最近校验结果（平台不把校验结果写进 data，只做即时校验）'
  };
}

function matchElements(pageData, needle) {
  const n = needle.toLowerCase();
  return parseElements(pageData.elements).filter(
    (el) => el.name.toLowerCase() === n || el.name.toLowerCase().includes(n) || el.selector.toLowerCase() === n
  );
}

async function getElement(args) {
  const id = optionalString(args, 'id');
  const name = optionalString(args, 'name');
  if (!id && !name) throw new RpcError(-32602, '参数 id 或 name 至少给一个');

  const db = await openDbGated();
  const items = [];
  const warnings = [];

  // 1) 老数据：elements 集合里一条一个元素
  const elementRows = selectRecords(
    db,
    "SELECT id, collection, title, data, updated_at FROM records WHERE collection = 'elements' AND COALESCE(deleted_at, 0) = 0",
    []
  );
  for (const row of elementRows) {
    const data = parseData(row);
    const list = parseElements(data.elements !== undefined ? data.elements : [data]);
    const matched = list.filter((el) => {
      if (id) return row.id === id;
      return el.name.toLowerCase() === name.toLowerCase() || el.name.toLowerCase().includes(name.toLowerCase());
    });
    for (const el of matched) {
      const rec = prepareRecord(row.collection, data);
      warnings.push(...rec.warnings);
      if (rec.blocked) {
        items.push({ blocked: true, reason: rec.reason, page: { id: row.id, title: maskTitle(row.title) } });
        continue;
      }
      items.push({
        source: 'elements',
        element: { name: el.name, selector: el.selector, mode: inferMode(el), desc: el.desc },
        page: { id: row.id, title: maskTitle(row.title) },
        lastCheck: lastCheckOf(el, rec.data)
      });
    }
  }

  // 2) 真实数据模型：元素在 pages 记录的 data.elements 里
  const pageRows = selectRecords(
    db,
    "SELECT id, collection, title, data, updated_at FROM records WHERE collection = 'pages' AND COALESCE(deleted_at, 0) = 0",
    []
  );
  for (const row of pageRows) {
    const pageData = parseData(row);
    let matched = [];
    if (id) {
      if (row.id === id) matched = parseElements(pageData.elements);
    } else if (String(row.title || '').toLowerCase().includes(name.toLowerCase())) {
      matched = parseElements(pageData.elements);
    } else {
      matched = matchElements(pageData, name);
    }
    if (!matched.length) continue;
    const rec = prepareRecord(row.collection, pageData);
    warnings.push(...rec.warnings);
    if (rec.blocked) {
      items.push({ blocked: true, reason: rec.reason, page: { id: row.id, title: maskTitle(row.title) } });
      continue;
    }
    const maskedList = parseElements(rec.data.elements);
    for (const el of maskedList) {
      if (!matched.some((m) => m.name === el.name && m.selector === el.selector)) continue;
      items.push({
        source: 'pages',
        element: { name: el.name, selector: el.selector, mode: inferMode(el), desc: el.desc },
        page: { id: row.id, title: maskTitle(row.title), url: rec.data.url || '' },
        lastCheck: lastCheckOf(el, rec.data)
      });
    }
  }
  db.close();

  return {
    query: { id: id || null, name: name || null },
    count: items.length,
    items,
    message: items.length ? undefined : '没找到匹配的元素（元素放在 pages 记录的 data.elements 里；老库也可能有 elements 集合）',
    warnings: dedupe(warnings)
  };
}

async function getJmxDetail(args) {
  const id = optionalString(args, 'id');
  const name = optionalString(args, 'name');
  if (!id && !name) throw new RpcError(-32602, '参数 id 或 name 至少给一个');

  const db = await openDbGated();
  const rows = selectRecords(
    db,
    "SELECT id, collection, title, data, updated_at FROM records WHERE collection = 'jmx' AND COALESCE(deleted_at, 0) = 0",
    []
  );
  db.close();

  if (!rows.length) {
    return {
      found: false,
      message:
        '数据库里没有 jmx 集合的记录。压测脚本是以 .jmx 文件存放在本机 jmx 目录里的，本服务只读 data.db，不读文件系统。'
    };
  }

  const pick = rows.filter((row) => {
    if (id) return row.id === id;
    return String(row.title || '').toLowerCase().includes(name.toLowerCase());
  });
  if (!pick.length) {
    return { found: false, id: id || null, name: name || null, message: 'jmx 集合里没有匹配的记录' };
  }

  const items = [];
  const warnings = [];
  for (const row of pick) {
    const data = parseData(row);
    const rec = prepareRecord(row.collection, data);
    warnings.push(...rec.warnings);
    if (rec.blocked) {
      items.push({ id: row.id, blocked: true, reason: rec.reason });
      continue;
    }
    const d = rec.data || {};
    const count = (v) => (Array.isArray(v) ? v.length : 0);
    items.push({
      id: row.id,
      title: maskTitle(row.title),
      updatedAt: row.updated_at,
      summary: {
        threadGroups: count(d.threadGroups),
        samplers: count(d.samplers),
        assertions: count(d.assertions),
        csvDataSets: count(d.csvDataSets || d.csv)
      },
      data: d
    });
  }
  return { found: true, count: items.length, items, warnings: dedupe(warnings) };
}

async function searchCases(args) {
  const query = requireString(args, 'query', '搜索关键词');
  const db = await openDbGated();
  const pattern = '%' + escapeLike(query) + '%';
  const rows = selectRecords(
    db,
    "SELECT id, collection, title, data, updated_at FROM records WHERE collection = 'cases' AND (title LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\') AND COALESCE(deleted_at, 0) = 0 ORDER BY updated_at DESC LIMIT " +
      MAX_SEARCH,
    [pattern, pattern, pattern]
  );
  db.close();

  if (!rows.length) {
    return {
      query,
      count: 0,
      items: [],
      message:
        '数据库里没有匹配的 cases 记录。用例索引是由文档目录扫描生成的（electron/cases.js），不落 data.db；本服务只读数据库，所以搜不到。'
    };
  }

  const items = [];
  const warnings = [];
  for (const row of rows) {
    const data = parseData(row);
    const rec = prepareRecord(row.collection, data);
    warnings.push(...rec.warnings);
    if (rec.blocked) {
      items.push({ id: row.id, blocked: true, note: '禁止外发，已拦截' });
      continue;
    }
    const d = rec.data || {};
    items.push({
      id: row.id,
      title: maskTitle(row.title),
      module: d.module || d.dir || d.fileTitle || '',
      path: d.path || d.file || d.filePath || '',
      updatedAt: row.updated_at
    });
  }
  return { query, count: items.length, items, warnings: dedupe(warnings) };
}

/* ============================================================
 * 工具清单（JSON Schema）
 * ============================================================ */

const TOOLS = [
  {
    name: 'search_records',
    description: '按关键词模糊搜索平台记录（标题 / 内容 / 标签），返回最多 20 条摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        collection: { type: 'string', description: '可选，限定集合：sites/sqls/runs/apis/pages/flows' }
      },
      required: ['query'],
      additionalProperties: false
    },
    handler: searchRecords
  },
  {
    name: 'get_record',
    description: '按 id 取一条完整记录（密钥打码、禁止外发的会被拦）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '记录 id' } },
      required: ['id'],
      additionalProperties: false
    },
    handler: getRecord
  },
  {
    name: 'list_records',
    description: '列出一个集合的记录标题，按更新时间倒序。',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: '集合 key，如 sites/apis' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '最多返回几条，默认 20，上限 50' }
      },
      required: ['collection'],
      additionalProperties: false
    },
    handler: listRecords
  },
  {
    name: 'get_element',
    description: '按 id 或元素名查页面元素的定位表达式、定位方式和最近校验结果。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '页面或元素记录的 id（二选一）' },
        name: { type: 'string', description: '元素名或页面名（二选一）' }
      },
      additionalProperties: false
    },
    handler: getElement
  },
  {
    name: 'get_jmx_detail',
    description: '按 id 或名称取一条 jmx 记录里的线程组、采样器、断言、CSV 明细。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'jmx 记录 id（二选一）' },
        name: { type: 'string', description: 'jmx 脚本名（二选一）' }
      },
      additionalProperties: false
    },
    handler: getJmxDetail
  },
  {
    name: 'search_cases',
    description: '在用例索引里按关键词搜用例，返回标题、模块和路径。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '搜索关键词' } },
      required: ['query'],
      additionalProperties: false
    },
    handler: searchCases
  }
];

const TOOL_MAP = TOOLS.reduce((acc, t) => {
  acc[t.name] = t;
  return acc;
}, {});

function dedupe(list) {
  return Array.from(new Set(list.filter(Boolean)));
}

/* ============================================================
 * JSON-RPC / MCP 协议
 * ============================================================ */

function send(obj) {
  if (!obj) return;
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch (e) {
    /* stdout 断了就没什么可做的 */
  }
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
}

function textResult(obj, isError) {
  const result = { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
  if (isError) result.isError = true;
  return result;
}

async function handleRequest(msg) {
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'initialize') {
    return {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
  if (method === 'tools/call') {
    const name = params.name;
    if (typeof name !== 'string' || !name) throw new RpcError(-32602, '缺少工具名（params.name）');
    const tool = TOOL_MAP[name];
    if (!tool) throw new RpcError(-32602, '未知工具：' + name);
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    try {
      pinBypassed = false;
      const out = await tool.handler(args);
      /*
       * 走 TT_MCP_ALLOW_PIN=1 绕过了 PIN 门禁时，每个结果都要把这件事说出来 ——
       * 静默放行等于让用户以为锁屏还在保护着这份库。
       */
      if (pinBypassed && out && typeof out === 'object') {
        const ws = Array.isArray(out.warnings) ? out.warnings.slice() : [];
        ws.push('这个库设了 PIN 锁屏密码，本次是通过 TT_MCP_ALLOW_PIN=1 明确绕过门禁读取的');
        out.warnings = dedupe(ws);
      }
      const isError = out && (out.blocked === true || out.found === false);
      return textResult(out, isError);
    } catch (e) {
      if (e instanceof RpcError) throw e;
      if (e instanceof DbMissingError) return textResult({ ok: false, error: e.message, dbPath: resolveDbPath() }, true);
      return textResult({ ok: false, error: '工具执行失败：' + (e && e.message ? e.message : String(e)) }, true);
    }
  }
  throw new RpcError(-32601, '未知方法：' + method);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (msg.jsonrpc !== '2.0') {
    if (hasId) sendError(msg.id, -32600, 'Invalid Request：jsonrpc 必须是 2.0');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (!msg.method) {
    if (hasId) sendError(msg.id, -32600, 'Invalid Request：缺 method');
    return;
  }
  try {
    const result = await handleRequest(msg);
    if (!hasId) return; // 通知不回响应
    send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    if (!hasId) return;
    if (e instanceof RpcError) sendError(msg.id, e.code, e.message);
    else sendError(msg.id, -32603, 'Internal error：' + (e && e.message ? e.message : String(e)));
  }
}

function handleLine(line) {
  const text = line.trim();
  if (!text) return;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (Array.isArray(parsed)) {
    if (!parsed.length) {
      sendError(null, -32600, 'Invalid Request：空批次');
      return;
    }
    Promise.all(parsed.map((m) => handleMessage(m))).then(() => {
      /* 每个响应各自 write，不额外包批次数组 */
    });
    return;
  }
  handleMessage(parsed);
}

function main() {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', handleLine);
  rl.on('close', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdout.on('error', (e) => {
    if (e && e.code === 'EPIPE') process.exit(0);
  });
}

if (require.main === module) main();
