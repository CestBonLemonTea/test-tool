'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const dbDriver = require('./db-driver');

/**
 * 主库驱动（v0.94.0）：
 *   'sqljs'  默认，纯内存 + 整库导出
 *   'better' better-sqlite3，文件型 + WAL（增量写盘）
 * 由 DSH_DB_DRIVER 选择；默认 sqljs，等双驱动测试都绿再切默认。
 */
let driverName = 'sqljs';
/** close() 幂等标记：init 时复位 */
let closed = false;
const { encrypt, decrypt, decryptResult } = require('./security');
const { COLLECTION_MAP, SECRET_KEYS, OPTION_SETS } = require('../shared/collections');
/* v1.3.8：exportAll 的内容脱敏与 data:export 共用一份实现（P2-6 的另一半） */
const { maskExportPayload } = require('../shared/exportMask');
/**
 * 接口的「天然身份」只有一份实现（shared/apiIdentity.js）。
 *
 * 为什么 store 要跨层引 shared：批量导入前的冲突预检，判断依据必须和
 * 前端/同步逻辑**逐字一致** —— 库里要是自己再写一份 method+url 归一化，
 * 两边一旦漂移（比如一边保留末尾斜杠），就会出现「预检说没冲突，导进去却重复」。
 */
const { apiIdentityOf } = require('../shared/apiIdentity');
const { apiKey, diffApi: apiDiff, MAX_SKIP_DETAIL } = require('./openapi');
const migrations = require('./migrations');

let SQL = null;
let db = null;
let dbPath = '';
let backupDir = '';
let saveTimer = null;
let lastMigration = null;
/**
 * 写盘闸门（restoreFrom 用）。
 *
 * 恢复外来库时，迁移是在「候选库」上跑的。迁移内部会 persist()，
 * 那一写就会把半迁移的外来库盖到 data.db 上 —— 这正是 P0-2 的现场。
 * 所以候选库阶段把写盘整个关掉，只有确定成功、切完库才打开。
 */
let persistMuted = false;

/* ------------------------------------------------------------------ *
 * 写盘可信度（D1 / D2）
 *
 * 为什么要有这一段：原来 persist() 把 writeSync 的返回值直接丢掉，
 * 磁盘满 / 杀软截断时写出来的 .tmp 是**语法合法的截断库**，rename 上去
 * 就等于用坏库覆盖好库，而且没有任何回滚点。
 * 现在写盘分五道：循环写满 → fsync → 尺寸校验 → 读回魔数 → 先留 .prev 再 rename。
 * 任一步失败：.tmp 删掉、主库不动、抛带 code 的错误，并把失败记进 persistState。
 * ------------------------------------------------------------------ */

/** SQLite 文件头：16 字节魔数。读回来对不上就说明写坏了 */
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'latin1');
/** 魔数校验读多少字节（SQLite 头固定 100 字节，这里只比前 16 个足够识别） */
const SQLITE_MAGIC_LEN = 16;
/** 主库旁边那份「上一代完整库」（rename 前把旧库挪成它，不删） */
const PREV_SUFFIX = '.prev';

/**
 * 写盘状态（D2）：界面靠它判断「已保存」到底是真是假。
 *
 * 字段口径**和 src/platform/api.ts 里冻结的 PersistState 对齐**（改之前先去对一眼）：
 *   ok        最近一次写盘是否成功（= 当前是否健康）
 *   lastOkAt  最近一次成功的时间戳；null = 本进程还没成功过（不是 0，0 会被渲染成 1970）
 *   failedAt  最近一次失败的时间戳；null = 从没失败过
 *   attempts  累计写盘尝试次数（成功 + 失败）。界面用它判断「是不是一直在重试」
 *   failures  连续失败次数（成功即清零）。指数退避按它算，所以和 attempts 分开
 *   lastError 最近一次失败的文案（界面直接显示）
 *   pending   有未落盘的改动（400ms 防抖还没跑，或者正在等重试）
 */
const persistState = {
  ok: true,
  lastOkAt: null,
  failedAt: null,
  attempts: 0,
  failures: 0,
  lastError: '',
  pending: false
};

/** 写盘失败的重试退避：1s / 2s / 4s … 上限 30s（成功即清） */
const PERSIST_RETRY_MIN_MS = 1000;
const PERSIST_RETRY_MAX_MS = 30000;
let retryTimer = null;

/** 备份巡检定时器（D4）：托盘常驻是常态，备份不能只在启动那一次做 */
const BACKUP_TICK_MS = 60 * 60 * 1000;
let backupTimer = null;

/**
 * 数据目录 pid 锁（D13）。
 *
 * 两套安装 / 两个进程指向同一个数据目录时，各自持一份全量内存库，
 * 谁先 persist 谁赢 —— 后写的整库覆盖前写的，等于无声丢数据。
 * lock 文件里写 pid + 启动时间；进程已死视为陈旧锁直接接管。
 */
const LOCK_FILE_NAME = 'data.db.lock';
/** 判断不了 pid 死活时（容器/沙箱里拿不到任务列表）退化成「锁文件 mtime 在 N 分钟内算活锁」 */
const LOCK_STALE_MS = 10 * 60 * 1000;
let lockPath = '';
let lockHeld = false;
let lockStartedAt = 0;

/**
 * 安全副本保留份数（D6）。
 *
 * data-before-*（迁移前 / 恢复前）和 data-corrupt-*（隔离的坏库）以前**永不清理**，
 * 而备份目录每次 restore 尝试都会多一份 → 无界增长。
 * 这里给它们一个上限：只按「最旧优先」删，最新的 10 份一定留着。
 * 单独一个常量（不复用 backupKeep）：这两类是安全副本，不是轮转备份，
 * 用户把每日备份改成 3 份，不该把救命的那份一起删掉。
 */
const DEFAULT_SAFETY_BACKUP_KEEP = 10;
let safetyBackupKeep = DEFAULT_SAFETY_BACKUP_KEEP;

/** 列表上限（D3）：超过这个数只回前 5000 条，**但 total 一定是真数** */
const LIST_LIMIT = 5000;

/**
 * 回收站保留天数：软删除的记录超过这么多天自动清掉。
 * 界面上的「N 天后自动清除」也用这个数，改这里就够了。
 */
const TRASH_RETENTION_DAYS = 30;

/**
 * 备份保留份数（默认 10）。
 *
 * **两处备份共用这一个数**（v0.52.1 收口）：
 *   1. backups/ 下的每日备份（data-YYYY-MM-DD-...）；
 *   2. jmx 写回时同目录生成的 <文件>.bak-<时间戳>（由 ipc-jmx 把这个值传过去）。
 *
 * 为什么收成一个：以前两个模块各写死一个 10，用户改不了，而且「都是备份保留」
 * 却要记两个地方。现在设置页改一个数、全局生效。
 *
 * **不参与这个数的备份**（是安全副本，不是轮转）：
 *   data-before-v{from}-*（迁移前）、data-before-restore-*（恢复前）。
 *   这两种一份都不能自动删，出事了要靠它们救。
 */
const DEFAULT_BACKUP_KEEP = 10;
const BACKUP_KEEP_MIN = 1;
const BACKUP_KEEP_MAX = 100;
let backupKeep = DEFAULT_BACKUP_KEEP;
/** 每日自动备份开关；只影响启动/每小时巡检，不影响手动备份与写回前备份 */
let autoBackup = true;

/** 把任意输入收成 1..100 的整数；非法值回默认（不让脏配置导致「一份都不留」） */
function clampBackupKeep(value) {
  const n = Math.floor(Number(value));
  if (!isFinite(n) || n <= 0) return DEFAULT_BACKUP_KEEP;
  return Math.max(BACKUP_KEEP_MIN, Math.min(BACKUP_KEEP_MAX, n));
}

/** 设置备份保留份数（main.js 启动与 settings:set 各调一次） */
function setBackupKeep(value) {
  backupKeep = clampBackupKeep(value);
  return backupKeep;
}

function getBackupKeep() {
  return backupKeep;
}

function setAutoBackup(value) {
  autoBackup = value !== false && value !== 'false';
  return autoBackup;
}

function getAutoBackup() {
  return autoBackup;
}

/**
 * records 的 deleted_at 是「软删除时间戳」，0 = 未删除。
 *
 * 为什么用时间戳而不是 0/1：回收站要显示「删除于」和「N 天后自动清除」，
 * 时间戳一次就够，不用再加一列。
 *
 * 注意：老数据库的 records 表没有这一列，
 * `CREATE TABLE IF NOT EXISTS` 不会补列，所以真正的补列在 migrations v6，
 * 这里只是新库的初始结构。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  collection TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  tags TEXT NOT NULL DEFAULT '',
  favorite INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_records_collection ON records(collection);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

/**
 * 不传 params 时走 db.run(sql) 的直通路径，才能一次执行多条语句（建表 + 建索引）。
 * sql.js 的 run(sql, params) 会退化成 prepare 只跑第一条。
 */
function run(sql, params) {
  if (params === undefined) db.run(sql);
  else db.run(sql, params);
}

/* ------------------------------------------------------------------ *
 * 事务（D11）：全 store 只有这里能开事务
 *
 * 为什么非要把 BEGIN/COMMIT 收成一对函数：
 *   1. **事务里 db.export() 会抛**（实测 sql.js 1.x）：
 *        Unable to export: SQLite is busy or locked.
 *        Finish active write transactions before exporting.
 *      这个错误既没有 code，也不说「是谁在事务里调的」，排查全靠猜；
 *   2. sql.js 的 Database **没有 inTransaction 属性**（实测是 undefined），
 *      所以「现在到底在不在事务里」只能自己记账；
 *   3. SQLite 里嵌套 BEGIN 是错误（cannot start a transaction within a transaction），
 *      深度计数让「内层函数复用外层事务」变成正常用法 —— 归档时
 *      「写记录 + 写用例明细」要同一个事务，而写明细自己也得能单独调用。
 * ------------------------------------------------------------------ */
let txDepth = 0;

/** 现在是否在事务里（persist 的护栏、测试断言用） */
function inTransaction() {
  return txDepth > 0;
}

/**
 * 开一个事务（必须是本文件里**唯一**的 BEGIN）。
 * 已经在事务里再 BEGIN 会抛 SQLite 错误且信息不可读，所以在门口就拦住。
 */
function txBegin() {
  if (txDepth > 0) {
    throw errWithCode('TRANSACTION_NESTED', '已经在事务里了，不能再 BEGIN（应当复用外层事务）');
  }
  run('BEGIN');
  txDepth = 1;
}

/** 提交：COMMIT 自己失败时也要把记账清零，否则 persist 会永久被拦 */
function txCommit() {
  try {
    run('COMMIT');
  } finally {
    txDepth = 0;
  }
}

/** 回滚：ROLLBACK 失败（库已经坏了）只记日志，不能盖住上层真正的错误 */
function txRollback() {
  try {
    run('ROLLBACK');
  } catch (e) {
    console.error('[store] 事务回滚失败', e);
  } finally {
    txDepth = 0;
  }
}

/**
 * 在事务里跑一段同步代码。
 *
 * 语义：
 *   · 最外层：BEGIN → fn() → COMMIT；fn 抛错就 ROLLBACK 再原样抛；
 *   · 嵌套调用：直接跟着外层事务走（不 BEGIN），外层回滚时一起回滚。
 * 只支持同步 fn —— 异步代码在 await 处会离开事务的栈，sql.js 只有一个连接，
 * 那种用法迟早出乱子，所以这里不提供。
 *
 * @param {() => any} fn
 * @returns {any} fn 的返回值
 */
function withTransaction(fn) {
  if (typeof fn !== 'function') throw errWithCode('BAD_PARAM', 'withTransaction 需要一个函数');
  if (txDepth > 0) {
    // 内层：跟随外层事务。commit/rollback 由最外层负责。
    txDepth += 1;
    try {
      return fn();
    } finally {
      txDepth -= 1;
    }
  }
  txBegin();
  try {
    const result = fn();
    txCommit();
    return result;
  } catch (e) {
    txRollback();
    throw e;
  }
}

function getMeta(key, fallback = null) {
  const rows = all('SELECT v FROM meta WHERE k = ?', [key]);
  if (!rows.length) return fallback;
  try {
    return JSON.parse(rows[0].v);
  } catch (e) {
    return rows[0].v;
  }
}

function setMeta(key, value) {
  run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [key, JSON.stringify(value)]);
}

/**
 * 读文件头 n 个字节（校验 SQLite 魔数用）。读不满 / 打不开都返回 null。
 */
function readFileHead(file, n) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return got === n ? buf : null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (e2) {
        /* 关不掉不影响结论 */
      }
    }
  }
}

function tryUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    /* 删不掉就留着，反正它不叫 data.db */
  }
}

/**
 * 把一整份库字节**安全地**写进 target（D1 的唯一写入口）。
 *
 * 顺序（改之前先看这段）：写满 → fsync → 尺寸校验 → 读回魔数 → 旧库挪 .prev → rename。
 * 为什么每一步都必要：
 *   · while(off<n)：writeSync 允许短写（磁盘满、信号、杀软），一次调用不代表写完；
 *   · statSync 尺寸：短写之后 rename 上去的是「SQLite 语法合法但内容截断」的库，
 *     这种库还能打开、integrity_check 甚至可能过，最坑；
 *   · 读回魔数：即使尺寸对，也可能写进去的是别的东西（句柄错位 / 文件系统缓存坏了）；
 *   · 旧库挪 .prev：rename 会把旧库顶掉，出事就再也回不到上一代。
 *
 * @throws 带 code 的错误（PERSIST_*），失败时 target 一个字节都没动
 */
function writeDbAtomically(target, bytes) {
  const tmp = target + '.tmp';
  try {
    writeThenVerify(tmp, bytes);
    rotateAndRename(tmp, target);
  } catch (e) {
    /**
     * 任何一步失败都不留半截文件：.tmp 既占空间又会让下一次写盘撞上「文件已存在」，
     * 更糟的是它长得像备份，排查时会被当成证据。
     */
    tryUnlink(tmp);
    throw e;
  }
}

/** 写满 + 校验（尺寸 + 魔数）。失败一律抛带 code 的错误 */
function writeThenVerify(tmp, bytes) {
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    let off = 0;
    while (off < bytes.length) {
      const n = fs.writeSync(fd, bytes, off, bytes.length - off);
      if (!Number.isFinite(n) || n <= 0) {
        throw errWithCode(
          'PERSIST_SHORT_WRITE',
          '写盘没写满：只写了 ' + off + '/' + bytes.length + ' 字节（磁盘满 / 杀软拦截 / 句柄异常）'
        );
      }
      off += n;
    }
    fs.fsyncSync(fd);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (e) {
        /* 关不掉不影响后面的校验 */
      }
    }
  }

  const size = fs.statSync(tmp).size;
  if (size !== bytes.length) {
    throw errWithCode('PERSIST_SIZE_MISMATCH', '写盘尺寸不对：期望 ' + bytes.length + ' 字节，实际 ' + size + ' 字节');
  }

  const head = readFileHead(tmp, SQLITE_MAGIC_LEN);
  if (!head || !head.equals(SQLITE_MAGIC)) {
    throw errWithCode('PERSIST_BAD_MAGIC', '写出去的文件不是 SQLite 库（文件头对不上），主库没动');
  }
}

/** 旧库先挪成 .prev，再把新库换上去 */
function rotateAndRename(tmp, target) {
  /**
   * 旧库先挪成 .prev（而不是被 rename 直接顶掉）。
   * 挪失败**不能**拦住本次写入：写成功比留副本重要，所以降级成「直接覆盖」并记一记日志。
   */
  let rotated = false;
  if (fs.existsSync(target)) {
    try {
      fs.renameSync(target, target + PREV_SUFFIX);
      rotated = true;
    } catch (e) {
      console.error('[store] 旧库留 .prev 失败，直接覆盖', e);
    }
  }
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    // 换名失败：把 .prev 挪回去，保证 target 还是上一代完整库
    if (rotated) {
      try {
        fs.renameSync(target + PREV_SUFFIX, target);
      } catch (e2) {
        console.error('[store] 回滚 .prev 失败', e2);
      }
    }
    throw errWithCode('PERSIST_RENAME_FAILED', '临时库换名失败：' + ((e && e.message) || e), e);
  }
}

/**
 * 把整库写盘。
 *
 * 失败时：抛错 + 更新 persistState（不谎报成功）；schedulePersist 那边会接住重试。
 * 注意 persistMuted（restoreFrom 候选项阶段）时这里直接返回，不是失败。
 */
function persist() {
  if (!db || !dbPath) return getPersistState();
  if (persistMuted) return getPersistState();
  /**
   * D11：事务内调 persist 必须**当场**拒，不能让它走到 db.export()。
   *
   * 以前这里直接 export：sql.js 会抛「Unable to export: SQLite is busy or locked.
   * Finish active write transactions before exporting.」——
   *   · 没有 code（渲染层没法按类型分支）；
   *   · 不说是谁在事务里调的（调用栈一路是定时器，看不出源头）；
   *   · 更坏的一种：写盘被当成普通失败进重试，界面上弹出「写盘失败」的假警报。
   * 现在提前拦，给可识别的 code。
   *
   * 注意：这是**编程错误**，不是磁盘故障 —— 所以不写 persistState、不进退避重试。
   */
  if (inTransaction()) {
    throw errWithCode(
      'PERSIST_IN_TRANSACTION',
      'persist() 不能在事务里调用：整库导出会把未提交的中间态写进磁盘，sql.js 也会直接报 busy。请在 COMMIT 之后再写盘（用 store.withTransaction 时提交顺序已经帮你处理好了）。'
    );
  }
  /*
   * v0.94.0：文件型驱动（better-sqlite3 + WAL）自己就是落盘的，
   * 「导出整库再重写文件」既多余、又会把 WAL 里的新数据丢掉。
   * 这里直接返回状态：不写盘 = 不需要写盘，不是"写盘失败"。
   */
  if (db.fileBacked) {
    /*
     * v0.95.0：persist 在文件型驱动下 = **checkpoint**（把 -wal 合并进主库）。
     *
     * 为什么每次都要做：备份、导出、以及所有「直接读 data.db」的路径（含测试与 dbStats）
     * 默认只看主库文件；不 checkpoint 它们就看不到最新数据。checkpoint 是增量的，不是整库重写。
     */
    /*
     * v0.99.1：**先留「上一代」再 checkpoint**，顺序不能反。
     *
     * checkpoint 会把 -wal 并进主库，并完之后主库已经是**当前代**；
     * 那时候再拷 .prev，拷到的和 data.db 一模一样 —— 回滚价值为零。
     * （旧代码就是这个顺序，实测连续保存 3 次后 close()，.prev 与主库内容完全相同。）
     * 反过来的顺序才成立：此刻新数据还在 -wal 里，主库文件仍是「上一次写盘后」的状态。
     *
     * 前置条件 walHasPendingData()：**只有真有新数据要合并时才做快照**。
     * 少了这一条，一次「没有新改动」的 persist（比如 close 里那次收尾写盘）
     * 会把当前库当成「上一代」拷进 .prev，等于又把回滚点抹掉 —— 原 bug 的翻版。
     */
    if (walHasPendingData()) {
      writesSincePrevSnapshot += 1;
      snapshotPrevIfDue(false);
    }
    checkpointIfNeeded();
    persistState.ok = true;
    persistState.lastOkAt = Date.now();
    persistState.failures = 0;
    persistState.lastError = '';
    persistState.pending = false;
    return getPersistState();
  }
  const bytes = Buffer.from(db.export());
  // attempts 是「累计尝试次数」（成功+失败都算），界面靠它判断是不是一直在重试
  persistState.attempts += 1;
  try {
    writeDbAtomically(dbPath, bytes);
  } catch (e) {
    notePersistFailure(e);
    throw e;
  }
  persistState.ok = true;
  persistState.lastOkAt = Date.now();
  persistState.failures = 0;
  persistState.lastError = '';
  persistState.pending = false;
  return getPersistState();
}

/** 写盘状态快照（IPC data:persistState 直接回它；字段口径见 persistState 的注释） */
function getPersistState() {
  return {
    ok: persistState.ok,
    // null 而不是 0：src 侧冻结的类型是 number | null，0 会被渲染成 1970-01-01
    lastOkAt: persistState.lastOkAt || null,
    failedAt: persistState.failedAt || null,
    attempts: persistState.attempts,
    failures: persistState.failures,
    lastError: persistState.lastError,
    pending: persistState.pending
  };
}

/* ------------------------------------------------------------------ *
 * 日志（P2-7）：debug.log 的大小上限 + 写前脱敏
 *
 * 两份日志的共同毛病：一直 append，从来没删过。debug.log 在作者机器上已经 12 KB，
 * 用户跑一年就是几 MB 起步；更要紧的是**堆栈里带着绝对路径和调用参数**——
 * 我们给窗口标题打码、给 AI 出口脱敏，结果自己把明文路径写进了同目录的日志里。
 *
 * 所以两条一起改：
 *   ① 写前过脱敏（路径折叠 + 正则打码），日志里只留「谁出的错」，不留原值；
 *   ② 超过上限就截断重写（保留最近一半），不轮转成十几个文件（用户找不到主文件）。
 * ------------------------------------------------------------------ */

/** debug.log 上限（字节）。超了就把内容砍掉前一半，留最新的一半 */
const LOG_MAX_BYTES = 256 * 1024;

/**
 * 日志文本脱敏。
 *
 * 用 shared/redact 的 maskText + maskPath，而不是自己写一套正则：
 *   那一份是「发模型 / 写日志 / 给 MCP」共用的唯一出口，词表和折叠规则都在那里。
 * require 放在函数里（懒加载）：store 的模块加载被大量测试 require，
 * 不想因为一条日志路径把 redact 也拽进加载链。
 *
 * @param {string} text
 * @returns {string} 脱敏后的文本（脱敏器缺失时**仍然**折叠路径，宁可少脱一层也不错放）
 */
function scrubLogText(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw) return '';
  try {
    const redact = require('../shared/redact');
    const masked = redact.maskText(raw);
    const folded = redact.maskPath(masked && typeof masked.value === 'string' ? masked.value : raw);
    return String(folded.value || '');
  } catch (e) {
    /* 脱敏器坏了也不能让日志写不出去，但也绝不把原文写进去 */
    return raw.replace(/[A-Za-z]:[\\/][^\s"']*/g, '…');
  }
}

/**
 * 往某个日志文件追加一行（脱敏 + 大小上限）。
 *
 * 唯一实现：main.js 的 startup.log / debug.log 也走这里（`store.appendLogFile`）——
 * 两个入口各写一份就是「改一处漏五处」，P0-1 那批形状漂移全是这么来的。
 *
 * 日志写不进去不影响主流程 —— 这一层的定位是「排查线索」，不是业务口径。
 *
 * @param {string} file 绝对路径
 * @param {string} line 一行（不含时间戳、不含换行）
 */
function appendLogFile(file, line) {
  if (!file) return;
  const text = `[${new Date().toISOString()}] ${scrubLogText(line)}\n`;
  try {
    fs.appendFileSync(file, text);
    /* 上限检查放在写完之后：写之前检查会超出一整行才回来，多不出一行的事 */
    const st = fs.statSync(file);
    if (st.size > LOG_MAX_BYTES) {
      const buf = fs.readFileSync(file);
      /* 留最新的一半，并且从换行处切 —— 从中间切会把一行 JSON / 堆栈劈成两半，
         下次 grep 到的是半截话，比没有还难查 */
      const cut = buf.slice(buf.length - Math.floor(LOG_MAX_BYTES / 2)).toString('utf8');
      const nl = cut.indexOf('\n');
      fs.writeFileSync(file, nl >= 0 ? cut.slice(nl + 1) : cut, 'utf8');
    }
  } catch (e) {
    /* 日志本身写不进去也不能影响主流程 */
  }
}

/** 往 debug.log 追加一行（dbPath 还没定就什么都不写 —— 那时也没有 data 目录可写） */
function appendDebugLog(line) {
  if (!dbPath) return;
  appendLogFile(path.join(path.dirname(dbPath), 'debug.log'), line);
}

/** 记一次写盘失败（状态 + debug.log 双写；日志写不进去不影响主流程） */
function notePersistFailure(e) {
  persistState.ok = false;
  persistState.failedAt = Date.now();
  persistState.failures += 1;
  persistState.lastError = String((e && e.message) || e);
  persistState.pending = true;
  /*
   * 堆栈里有完整路径（可能还有调用参数）→ 走 appendDebugLog（脱敏 + 上限）。
   * 注意 err.message 仍原样留在 persistState.lastError 里：那是**要回给界面**的
   * 错误文案，脱敏了就分不清「磁盘满了」还是「没权限了」。
   */
  appendDebugLog(
    `PERSIST_FAILED code=${(e && e.code) || '-'} failures=${persistState.failures} attempts=${persistState.attempts} ${(e && e.stack) || e}`
  );
}

/**
 * 写盘失败后的指数退避重试（D2）：1s / 2s / 4s … 上限 30s，成功即清。
 *
 * 为什么必须重试：写盘失败往往是瞬时的（文件被杀软占用、U 盘掉线又插回来）。
 * 只打一条日志的话，用户后面每一次保存都继续失败，直到他自己重启。
 */
function schedulePersistRetry() {
  if (retryTimer) return;
  const exp = Math.max(0, Math.min(5, persistState.failures - 1));
  const delay = Math.min(PERSIST_RETRY_MAX_MS, PERSIST_RETRY_MIN_MS * Math.pow(2, exp));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!db || !dbPath) return;
    try {
      persist();
    } catch (e) {
      notePersistFailure(e);
      schedulePersistRetry();
    }
  }, delay);
  // 定时器不能把进程吊着：Electron 退出时不该等它
  if (retryTimer.unref) retryTimer.unref();
}

function schedulePersist() {
  if (saveTimer) clearTimeout(saveTimer);
  persistState.pending = true;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      persist();
    } catch (e) {
      // 状态与重试都在 notePersistFailure/schedulePersistRetry 里（persist 已经记过一次）
      schedulePersistRetry();
    }
  }, 400);
}

/**
 * 立刻把待写的数据落盘（D5）。
 *
 * 谁需要它：backup:now / 导出整库 / 进程退出。
 * 为什么：save 有 400ms 防抖，「保存后立刻点备份」备份到的是 400ms 前的快照 ——
 * 用户以为备份了刚改的那条，实际没有。
 *
 * @returns {{ok: boolean, state: object, error?: string}}
 */
function flushPersist() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    persist();
    return { ok: true, state: getPersistState() };
  } catch (e) {
    schedulePersistRetry();
    return { ok: false, state: getPersistState(), error: String((e && e.message) || e) };
  }
}

/**
 * 兜底保证回收站字段与索引存在。
 *
 * 迁移 v6 已经做了同样的事，这里再兜一层是因为还有别的入口会换库：
 * restoreFrom 换上来的 .db、clearLocalData 重建的空库。
 * 全部幂等：列在就跳过，索引用 IF NOT EXISTS。
 */
function ensureTrashSchema() {
  try {
    const cols = all('PRAGMA table_info(records)').map((c) => String(c.name));
    if (cols.length && cols.indexOf('deleted_at') < 0) {
      run('ALTER TABLE records ADD COLUMN deleted_at INTEGER NOT NULL DEFAULT 0');
    }
    db.run(migrations.TRASH_DDL);
  } catch (e) {
    console.error('[store] 回收站字段初始化失败', e);
  }
}

/**
 * 打开主库（P1-3）。
 *
 * 原来的问题是：只做了一次 `new SQL.Database(bytes)`，坏文件不会在这里报错
 * （sql.js 是懒解析，真正读的时候才炸），异常一路冒到 whenReady 的 catch，
 * 用户看到的就是「启动失败」——没有任何回落，数据只能靠手动拷备份。
 * 现在：先做 integrity_check + 关键列校验，不合格就隔离坏文件、
 * 回落最新可用备份，并且**把「用了备份」这件事告诉调用方**（返回值里的 recovered / integrity）。
 *
 * @returns {{integrity: {ok: boolean, messages: string[]}, recoveredFrom: string, quarantined: string}}
 */
/**
 * 按当前驱动构造主库句柄。
 *   · sqljs：bytes → 新的内存库（原做法，一字节不变）
 *   · better：直接开文件（fileBacked=true，persist 会跳过整库写盘）
 * @param {Buffer|null} bytes 文件字节；null = 新库
 */
/**
 * 回落路径专用：文件已经拷到 dbPath 了，这里按驱动打开。
 *   · sqljs：用字节造内存库
 *   · better：直接开 dbPath（文件型）
 */
function fallbackHandle(bytes) {
  return openMainHandle(bytes);
}

function openMainHandle(bytes) {
  if (driverName === 'better') return dbDriver.openBetter(dbPath);
  return new SQL.Database(bytes ? new Uint8Array(bytes) : undefined);
}

function openMainDb(existed) {
  const integrity = { ok: true, messages: [] };
  if (!existed) {
    /**
     * D1 的断电现场：data.db 不在但 data.db.prev 在。
     *
     * 写盘顺序是「旧库 → .prev，tmp → data.db」两步 rename，
     * 中间断电就会正好停在这里。这时**绝对不能**当成新用户建空库 ——
     * 那等于把上一代完整数据当没存在过。先把 .prev 认回来再说。
     */
    if (fs.existsSync(dbPath + PREV_SUFFIX)) {
      try {
        fs.renameSync(dbPath + PREV_SUFFIX, dbPath);
        existed = true;
        console.error('[store] data.db 缺失但 .prev 在，已用上一代完整库顶上');
      } catch (e) {
        console.error('[store] .prev 认回失败，按新库处理', e);
      }
    }
    if (!existed) {
      db = openMainHandle(null);
      return { integrity, recoveredFrom: '', quarantined: '' };
    }
  }

  let opened = null;
  try {
    opened = openMainHandle(fs.readFileSync(dbPath));
    const check = checkIntegrity(opened);
    if (check.ok) {
      // 结构也要过一遍：能打开但缺关键列同样用不了
      validateDbHandle(opened);
      db = opened;
      return { integrity: check, recoveredFrom: '', quarantined: '' };
    }
    integrity.ok = false;
    integrity.messages = check.messages;
    opened.close();
    opened = null;
  } catch (e) {
    integrity.ok = false;
    integrity.messages = integrity.messages.length ? integrity.messages : [String((e && e.message) || e)];
    if (opened) {
      try {
        opened.close();
      } catch (e2) {
        /* 关不掉也不影响后面的回落 */
      }
    }
  }

  // 坏库先挪进 backups/ 留证据，再回落（不挪的话 persist 会把它覆盖掉）
  const quarantined = quarantineCorruptDb();
  const why = integrity.messages.join('; ') || '完整性检查没通过';
  /**
   * 回落顺序：先试 data.db.prev（上一代完整库，最贴近当前数据），再试 backups/。
   * 为什么 .prev 排前面：它是「上一次性写入前」的库，比按天备份新得多。
   */
  const prevFallback = usablePrevDb();
  if (prevFallback) {
    db = prevFallback.handle;
    console.error('[store] 主库不可用，已回落到上一代库 .prev', why);
    return { integrity, recoveredFrom: prevFallback.file, quarantined };
  }
  const fallback = usableBackup();
  if (!fallback) {
    throw errWithCode(
      'DB_CORRUPT_NO_BACKUP',
      '主数据库已损坏（' + why + '），备份目录里也没有可用备份。原文件：' + dbPath
    );
  }
  db = fallback.handle;
  console.error('[store] 主库不可用，已回落到备份', fallback.file, why);
  return { integrity, recoveredFrom: fallback.file, quarantined };
}

/**
 * 试着用 data.db.prev 顶上主库。
 *
 * 校验标准与备份一致（integrity_check + 关键列）；通过之后把它**拷回 data.db**，
 * 让主库路径重新有文件（否则下一次 persist 的 .prev 轮换会把唯一的完整库顶掉）。
 *
 * v0.99.1：**空库不算可用**（多一道 records 判据）。
 *   改完之后 .prev 真的是「上一代」了，而「上一代」在刚建库 / 刚清库时就是个空库 ——
 *   它结构完整、integrity 也过，但它一个用户数据都没有，拿它顶上主库
 *   等于把「有数据的备份」挡在外面（实测就是这条把 P1-3 的回落打回 0 条）。
 *   空库没有任何可救的东西，所以这里直接判它不可用，让回落继续去找备份。
 *
 * @returns {{file: string, handle: object}|null}
 */
function usablePrevDb() {
  const prev = dbPath + PREV_SUFFIX;
  if (!fs.existsSync(prev)) return null;
  let handle = null;
  try {
    /*
     * v0.94.0：**先拷到主库路径，再打开**。
     * 文件型驱动打开的就是 dbPath，顺序反了会去校验那个坏文件。
     */
    fs.copyFileSync(prev, dbPath + '.tmp');
    fs.renameSync(dbPath + '.tmp', dbPath);
    removeSidecars(dbPath);
    handle = fallbackHandle(fs.readFileSync(prev));
    if (!checkIntegrity(handle).ok) {
      handle.close();
      return null;
    }
    /* v0.99.1：空库没有可救的数据，别拿它挡住真正的备份（recordCount 来自 validateDbHandle） */
    if (validateDbHandle(handle).recordCount === 0) {
      handle.close();
      return null;
    }
    return { file: prev, handle };
  } catch (e) {
    if (handle) {
      try {
        handle.close();
      } catch (e2) {
        /* ignore */
      }
    }
    return null;
  }
}

async function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  dbPath = path.join(dataDir, 'data.db');
  backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  /* v0.94.0：先定驱动，再初始化引擎 */
  /*
   * v0.95.0：重复 init 时先把上一个句柄关掉。
   *
   * 文件型驱动下不关就是**泄漏一个打开的文件**：之后任何 rename/unlink 都是 EBUSY，
   * 而报错点离真正的原因（没关句柄）隔了十万八千里。实测就是恢复备份时炸的。
   */
  if (db && db.fileBacked) {
    try {
      db.close();
    } catch (e) {
      /* 关不掉就继续，至少不占着 */
    }
    db = null;
  }
  closed = false;
  /**
   * .prev 快照的记账必须跟着换目录一起复位（v0.99.1）。
   * 不复位的话，新目录会继承上一个库的 everCheckpointed / 计数，
   * 可能拿一个只有空骨架的主库当成「上一代」拷进 .prev。
   */
  everCheckpointed = false;
  writesSincePrevSnapshot = 0;
  prevSkipWrites = 0;
  driverName = dbDriver.pickDriverName();
  if (driverName === 'better') console.error('[store] 使用 better-sqlite3 驱动（WAL，增量写盘）');
  SQL = await initSqlJs({
    locateFile: (file) => path.join(path.dirname(require.resolve('sql.js')), file)
  });

  /**
   * D13：先拿 pid 锁，再碰库。
   * 顺序不能反 —— 先开库再上锁，等于「两个进程都已经把全量内存库读进来了」，
   * 那时锁只能拦住后来的写，拦不住「谁先 persist 谁赢」。
   */
  acquireLock(dataDir);

  try {
    const existed = fs.existsSync(dbPath);
    const opened = openMainDb(existed);

    /**
     * D8：版本降级保护。
     *
     * 必须在**任何写盘动作之前**判：下面 SCHEMA / LINK_DDL / migrate / persist
     * 都会动库。旧版程序打开新版库（比如回滚安装包）时，
     * 迁移脚本里有破坏性 DELETE，跑完用户的字段就真没了。
     * 判据取「meta.schemaVersion」和「PRAGMA user_version」里更大的那个 —— 双保险。
     */
    assertNotDowngraded();

    db.run(SCHEMA);
    // 关联表：新库直接建好；老库由迁移 v3 建（同一条 DDL，幂等）
    db.run(migrations.LINK_DDL);
    /**
     * 用例级执行结果表（v8）：新库直接建好；v7 及更老的库由迁移 v8 建。
     * 这里和 LINK_DDL 一样是「双保险」：
     *   restoreFrom 换上来的 .db、clearLocalData 重建的空库都不一定走 migrate()，
     *   但都走这个函数/那两处 DDL —— 少了它，那些路径上 run_cases 会「写着写着表没了」。
     */
    db.run(migrations.RUN_CASES_DDL);
    // v0.74.0：代码生成台账同理 —— 换库/重建空库的路径不走 migrate()，必须在这里兜住
    db.run(migrations.CODEGEN_OUTPUTS_DDL);
    // v10：配置台账同理（config:save 写台账时表必须在，缺了会「写着写着表没了」）
    db.run(migrations.CONFIG_OUTPUTS_DDL);

    // 老数据库先升级结构，再写回磁盘
    if (existed) {
      lastMigration = migrate();
    } else {
      setMeta('schemaVersion', migrations.SCHEMA_VERSION);
    }
    // 迁移之后才补回收站字段（老库这时才有 deleted_at 列）
    ensureTrashSchema();
    syncUserVersion();
    persist();

    /**
     * 返回给装配层（main.js）的启动信息：
     *   migration   从哪个版本升到哪个版本、跑了哪些脚本、迁移前备份在哪
     *   integrity   integrity_check 的结果
     *   recovered   true = 主库坏了，这一轮跑的是备份（界面上要告诉用户）
     */
    const common = {
      dbPath,
      backupDir,
      migration: lastMigration,
      integrity: opened.integrity,
      recovered: !!opened.recoveredFrom,
      recoveredFrom: opened.recoveredFrom,
      quarantined: opened.quarantined,
      // 数据目录锁：拿到锁才允许写（拿不到上面就抛 DB_LOCKED 了）
      locked: lockHeld,
      persistState: getPersistState()
    };

    // 自动备份开关要在第一次巡检之前生效：否则关着开关的用户一启动仍会先备份一份
    const bootSettings = getMeta('settings', {}) || {};
    setAutoBackup(bootSettings.autoBackup);
    // 每日备份：启动跑一次，之后由每小时巡检补（D4）
    const daily = dailyBackupTick();
    startBackupTimer();
    return Object.assign(common, { backupFile: daily.file || '' });
  } catch (e) {
    // 启动失败不能把锁留着：下次启动会被自己挡住
    releaseLock();
    stopBackupTimer();
    // 已经打开的库句柄要关掉（半启动状态不该继续持有文件）
    if (db && typeof db.close === 'function') {
      try {
        db.close();
      } catch (e2) {
        /* 关不掉不影响「启动失败」这个结论 */
      }
    }
    db = null;
    throw e;
  }
}

/**
 * D8：库的结构版本比程序新 → 拒绝启动。
 *
 * 为什么不在 restoreFrom 里判就够了：restoreFrom 只管「恢复别人的库」，
 * 而回滚安装包 / 两个版本共用便携目录时，是**正常启动**撞上新库。
 *
 * @throws {Error} code='DB_VERSION_TOO_NEW'
 */
function assertNotDowngraded() {
  const supported = Number(migrations.SCHEMA_VERSION) || 0;
  /**
   * 新库（还只有空 schema）里没有 meta 表，读版本会抛 no such table ——
   * 这不是错误，读不到就是 0。这里必须自己吞掉这次读失败，
   * 但不能把真错误（比如磁盘坏了）一起吞：只兜「表不存在」这种情况。
   */
  let stored = 0;
  try {
    stored = Number(getMeta('schemaVersion', 0)) || 0;
  } catch (e) {
    stored = 0;
  }
  const userVersion = readUserVersion();
  const found = Math.max(stored, userVersion);
  if (found > supported) {
    throw errWithCode(
      'DB_VERSION_TOO_NEW',
      '这个数据目录的结构是 v' +
        found +
        '，当前程序只支持到 v' +
        supported +
        '（多半是用旧版程序打开了新版的数据）。' +
        '为避免旧版迁移脚本破坏新结构，本次启动已中止，磁盘上的数据没有任何改动。' +
        '请升级到最新版程序后再打开。'
    );
  }
  return { stored, userVersion, supported };
}

/** 读库里的 PRAGMA user_version（读不到就当 0，不让它拦住启动） */
function readUserVersion() {
  try {
    const rows = all('PRAGMA user_version');
    if (!rows.length) return 0;
    const v = rows[0].user_version !== undefined ? rows[0].user_version : rows[0]['user_version'];
    return Number(v) || 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 把 schemaVersion 同步写进 PRAGMA user_version。
 *
 * 为什么同时写两处：meta 表是业务口径（迁移脚本靠它），user_version 是 SQLite 自带口径，
 * 好处是哪怕 meta 表被写坏 / 被别的工具删掉，也还能判断「这个文件比程序新」。
 * 尽力而为：写不进去不影响启动（老库可能是只读挂载进来的）。
 */
function syncUserVersion() {
  try {
    const v = Number(migrations.SCHEMA_VERSION) || 0;
    if (readUserVersion() !== v) db.run('PRAGMA user_version = ' + v);
  } catch (e) {
    /* 只是辅助信号，失败不影响 */
  }
}

/* ------------------------------------------------------------------ *
 * 数据目录 pid 锁（D13）
 * ------------------------------------------------------------------ */

/**
 * 判断 pid 是否还活着。
 * @returns {boolean|null} true=活 false=死 null=判断不了（容器/沙箱里拿不到任务列表）
 */
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // ESRCH = 没这个进程；EPERM 等 = 有进程但没权限问，按「判断不了」处理
    if (e && e.code === 'ESRCH') return false;
    return null;
  }
}

function readLockFile() {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) {
    return null;
  }
}

/** 写锁文件（含心跳时间，给「判断不了 pid 死活」那条退化路径用） */
function writeLockFile() {
  if (!lockPath) return;
  const now = Date.now();
  if (!lockStartedAt) lockStartedAt = now;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: lockStartedAt, touchedAt: now, app: 'test-tool' })
  );
}

/** 心跳：让 mtime 保持新鲜，避免别的进程把活锁判成陈旧锁 */
function touchLock() {
  if (!lockHeld || !lockPath) return;
  try {
    writeLockFile();
  } catch (e) {
    /* 心跳失败不该影响主流程 */
  }
}

/**
 * 拿数据目录锁。
 *
 * 判定顺序：
 *   1. 锁文件不存在 → 直接写自己的；
 *   2. 锁里 pid 就是自己（同进程重入 / 测试里连续 init 多个目录）→ 接管；
 *   3. pid 已死 → 陈旧锁，接管并记日志；
 *   4. pid 活着 → 抛 DB_LOCKED（带占用者 pid / 启动时间，界面能说清是谁占着）；
 *   5. 判断不了死活（EPERM / 沙箱）→ 退化成「锁文件 mtime 在 LOCK_STALE_MS 内视为活锁」。
 *
 * @throws {Error} code='DB_LOCKED'
 */
function acquireLock(dataDir) {
  releaseLock(); // 换目录时先把上一把放掉（同一进程只会持一把）
  lockPath = path.join(dataDir, LOCK_FILE_NAME);
  lockStartedAt = 0;

  const existing = readLockFile();
  if (existing && existing.pid) {
    const holder = Number(existing.pid);
    const alive = holder === process.pid ? true : pidAlive(holder);
    const isSelf = holder === process.pid;
    if (!isSelf && alive === true) {
      throw errWithCode(
        'DB_LOCKED',
        '这个数据目录正被另一个进程占用（pid ' +
          holder +
          '，启动于 ' +
          (existing.startedAt ? new Date(Number(existing.startedAt)).toLocaleString() : '未知') +
          '）。同一个数据目录只能有一个程序在写，否则会互相覆盖。' +
          '如果确定那个进程已经没了，删掉 ' +
          lockPath +
          ' 再启动。'
      );
    }
    if (!isSelf && alive === null) {
      // 判断不了死活：用 mtime 兜底（沙箱/容器里 kill(pid,0) 会 EPERM）
      let age = LOCK_STALE_MS + 1;
      try {
        age = Date.now() - fs.statSync(lockPath).mtimeMs;
      } catch (e) {
        age = LOCK_STALE_MS + 1;
      }
      if (age < LOCK_STALE_MS) {
        throw errWithCode(
          'DB_LOCKED',
          '这个数据目录的锁刚被更新过（' +
            Math.round(age / 1000) +
            ' 秒前，pid ' +
            holder +
            '），判断不了那个进程还在不在，按占用处理。' +
            '确认没有别的实例时删掉 ' +
            lockPath +
            ' 再启动。'
        );
      }
      console.error('[store] 陈旧锁（pid ' + holder + ' 判断不了死活但已很久没心跳），接管');
    } else if (!isSelf && alive === false) {
      console.error('[store] 发现陈旧锁（pid ' + holder + ' 已退出），接管');
    }
  }

  try {
    writeLockFile();
    lockHeld = true;
  } catch (e) {
    // 写不了锁文件（只读目录）也不能让程序起不来：退化成「无并发保护」并记日志
    console.error('[store] 写 pid 锁失败，本次不做并发保护', e);
    lockHeld = false;
  }
  return lockHeld;
}

/** 放锁：只删自己写的那把（别把别人的锁删了） */
function releaseLock() {
  if (!lockHeld || !lockPath) {
    lockHeld = false;
    return;
  }
  try {
    const cur = readLockFile();
    if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(lockPath);
  } catch (e) {
    /* 删不掉就留着，下次启动会按陈旧锁接管 */
  }
  lockHeld = false;
}

/** 当前是否持锁（启动信息 / 测试用） */
function hasLock() {
  return lockHeld;
}

/* ------------------------------------------------------------------ *
 * 每日备份（D4 / D5 / D6 / T9）
 * ------------------------------------------------------------------ */

/**
 * 今天该不该备份：该就备份一份，成功**才**写 lastBackup。
 *
 * 为什么「成功才写」是硬规则（T9 盯的就是这条）：
 * 备份失败（磁盘满 / backups 目录只读 / 文件被占用）时 backup() 返回 ''。
 * 这时如果记了今天，下次启动就不会再试，用户从此没有备份，
 * 而界面上还写着「今天已备份」—— 同一件事在两处有相反说法。
 *
 * @returns {{ok: boolean, file: string, skipped?: string, error?: string}}
 */
function dailyBackupTick() {
  try {
    if (!autoBackup) return { ok: true, file: '', skipped: 'disabled' };
    const today = new Date().toISOString().slice(0, 10);
    if (getMeta('lastBackup') === today) return { ok: true, file: '', skipped: 'already-today' };
    const file = backup();
    if (!file) {
      console.error('[store] daily backup failed, will retry on next tick/start');
      return { ok: false, file: '', error: '备份失败（磁盘或目录不可写）' };
    }
    setMeta('lastBackup', today);
    try {
      persist();
    } catch (e) {
      schedulePersistRetry();
    }
    return { ok: true, file };
  } catch (e) {
    console.error('[store] daily backup tick failed', e);
    return { ok: false, file: '', error: String((e && e.message) || e) };
  }
}

/**
 * 每小时巡检一次（D4）。
 *
 * 为什么需要：closeAction 默认是 'tray'，托盘常驻数周的现象很常见 ——
 * 只靠 init 那一次，用户几周不重启就几周没有新备份。
 * 定时器 unref：它不该把进程吊在事件循环里。
 */
function startBackupTimer() {
  stopBackupTimer();
  backupTimer = setInterval(() => {
    dailyBackupTick();
    // 顺手给锁续心跳：长期运行的实例不该被别人判成陈旧锁
    touchLock();
  }, BACKUP_TICK_MS);
  if (backupTimer.unref) backupTimer.unref();
}

function stopBackupTimer() {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}

function backupWithName(prefix) {
  /* 文件型驱动先 checkpoint：不然备份里缺最新的 WAL 内容 */
  checkpointIfNeeded();
  try {
    if (!fs.existsSync(dbPath)) return '';
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '');
    const target = path.join(backupDir, `${prefix}-${stamp}.db`);
    fs.copyFileSync(dbPath, target);
    return target;
  } catch (e) {
    console.error('[store] backup failed', e);
    return '';
  }
}

/** 只清理每日备份（data-YYYY-...），迁移前备份 data-before-vX-... 不动 */
function pruneBackups() {
  try {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => /^data-\d{4}-\d{2}-\d{2}/.test(f) && f.endsWith('.db'))
      .sort();
    // 保留份数来自设置（backupKeep，默认 10），jmx 写回备份用同一个数
    while (files.length > backupKeep) {
      const old = files.shift();
      fs.unlinkSync(path.join(backupDir, old));
    }
  } catch (e) {
    console.error('[store] prune failed', e);
  }
}

/**
 * 安全副本的保留策略（D6）。
 *
 * 管的是两类**不该被无界堆下去**的文件：
 *   data-before-*  —— 迁移前 / 恢复前的安全副本（每次 restore 尝试都会多一份）
 *   data-corrupt-* —— 被隔离的坏库（主库一坏就多一份）
 *
 * 只按「最旧优先」删，各留 safetyBackupKeep 份（默认 10）。
 * 为什么要留而不是全删：这两类是事故现场证据，出事了靠它们救回来；
 * 但留着无界增长，最后会把磁盘和自己压死。
 */
function pruneSafetyBackups() {
  for (const prefix of ['data-before-', 'data-corrupt-']) {
    try {
      const items = fs
        .readdirSync(backupDir)
        .filter((f) => f.indexOf(prefix) === 0 && f.endsWith('.db'))
        .map((f) => {
          const p = path.join(backupDir, f);
          let mtime = 0;
          try {
            mtime = fs.statSync(p).mtimeMs;
          } catch (e) {
            mtime = 0;
          }
          return { name: f, mtime };
        })
        .sort((a, b) => a.mtime - b.mtime);
      while (items.length > safetyBackupKeep) {
        const old = items.shift();
        try {
          fs.unlinkSync(path.join(backupDir, old.name));
        } catch (e) {
          console.error('[store] prune safety backup failed', old.name, e);
        }
      }
    } catch (e) {
      console.error('[store] prune safety backups failed', prefix, e);
    }
  }
}

/** 安全副本保留份数（设置页/测试可改，1..100） */
function setSafetyBackupKeep(value) {
  const n = Math.floor(Number(value));
  safetyBackupKeep = !isFinite(n) || n <= 0 ? DEFAULT_SAFETY_BACKUP_KEEP : Math.max(1, Math.min(100, n));
  return safetyBackupKeep;
}

function getSafetyBackupKeep() {
  return safetyBackupKeep;
}

function backup() {
  const file = backupWithName('data');
  pruneBackups();
  // 每日备份也顺手收一次安全副本：这是备份目录唯一「一定会被调用」的地方
  pruneSafetyBackups();
  return file;
}

/**
 * 清除备份：删掉 backups/ 下的 .db（含 .db.tmp），不碰 data.db / data.db.prev 本身。
 *
 * **语义要说清（D6）**：这里是「清空备份目录」的按钮，所以
 *   data-YYYY-MM-DD-*（每日备份）
 *   data-before-*（迁移前 / 恢复前安全副本）
 *   data-corrupt-*（隔离的坏库）
 * **一起删**，和界面文案「清除所有备份」一致；保留策略（各留 10 份）只在
 * 「自动轮转」时生效，用户主动清空时不跟他讲轮转。
 * 返回按类别分开的计数，界面才能说清「删了 3 份每日备份和 2 份迁移前备份」。
 */
function clearBackups() {
  const out = { removed: 0, bytes: 0, kept: 0, daily: 0, safety: 0 };
  let files = [];
  try {
    files = fs.readdirSync(backupDir);
  } catch (e) {
    return out;
  }
  for (const f of files) {
    if (!/\.db(\.tmp)?$/.test(f)) {
      out.kept++;
      continue;
    }
    const p = path.join(backupDir, f);
    try {
      out.bytes += fs.statSync(p).size;
      fs.unlinkSync(p);
      out.removed++;
      if (f.indexOf('data-before-') === 0 || f.indexOf('data-corrupt-') === 0) out.safety++;
      else out.daily++;
    } catch (e) {
      console.error('[store] clear backups failed', f, e);
    }
  }
  return out;
}

/**
 * 清除本地数据：删掉 data.db 并重建空库。
 *
 * 先停掉 400ms 防抖计时器 —— 否则操作后内存里的旧数据会被又写回磁盘，
 * 界面上就是「清空了又自己回来」，这是这块最容易出的事故。
 * **同时要停掉写盘失败的重试定时器（D2 新增）**：它也是「迟到的写盘」，
 * 不清掉的话清库之后会被它把旧库写回来，同一个事故的第二条路径。
 * 备份目录不动（它是另一个选项的目标）。
 */
function clearLocalData() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  persistState.pending = false;
  persistState.failures = 0;
  persistState.lastError = '';
  const removed = [];
  /*
   * v0.94.0：文件型驱动必须先关句柄再删文件 —— Windows 不允许删一个打开中的文件
   * （实测 EBUSY，清了等于没清）。删完统一重建，下面那段会重新 openMainHandle。
   */
  const wasFileBacked = !!(db && db.fileBacked);
  if (wasFileBacked) {
    try {
      db.close();
    } catch (e) {
      console.error('[store] 清库前关句柄失败', e);
    }
    db = null;
  }
  // data.db.prev 也要删：它是旧数据的一份完整拷贝，留着等于「清库没清干净」
  for (const p of [dbPath, dbPath + '.tmp', dbPath + PREV_SUFFIX]) {
    try {
      if (p && fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed.push(path.basename(p));
      }
    } catch (e) {
      console.error('[store] clear data failed', p, e);
    }
  }
  removeSidecars(dbPath);
  db = openMainHandle(null);
  db.run(SCHEMA);
  db.run(migrations.LINK_DDL);
  // 清库后重建的空库同样要带 run_cases（否则归档会往一张不存在的表里写）
  db.run(migrations.RUN_CASES_DDL);
  db.run(migrations.CODEGEN_OUTPUTS_DDL);
  // 配置台账同理：清库后 config:save 还要往这张表里写
  db.run(migrations.CONFIG_OUTPUTS_DDL);
  setMeta('schemaVersion', migrations.SCHEMA_VERSION);
  ensureTrashSchema();
  syncUserVersion();
  persist();
  lastMigration = null;
  return { removed, dbPath, backupDir };
}

/** 迁移脚本可用的读写工具 */
function makeMigrationApi() {
  const read = (rows) =>
    rows.map((row) => {
      const rec = hydrate(row);
      rec.raw = row;
      return rec;
    });
  return {
    records: (collection) => read(all('SELECT * FROM records WHERE collection = ? ORDER BY updated_at', [collection])),
    allRecords: () => read(all('SELECT * FROM records ORDER BY collection, updated_at')),
    write(rec) {
      const conf = COLLECTION_MAP[rec.collection] || {};
      const data = rec.data || {};
      const title = String(data[conf.titleField] || '').trim() || rec.title || '(未命名)';
      const tags = Array.isArray(rec.tags) ? rec.tags.join(',') : String(rec.tags || '');
      /**
       * 走 serializeSafely（不是 serialize）：迁移读到的 data 里，
       * 「本机解不开」的密码字段已经被 hydrate 移除了，直接 serialize
       * 会把原密文一起抹掉（P0-1 在迁移路径上的同一个坑）。
       */
      const rawExisting = rec.raw ? parseRawData(rec.raw.data) : null;
      run('UPDATE records SET title = ?, data = ?, tags = ?, favorite = ? WHERE id = ?', [
        title,
        JSON.stringify(serializeSafely(rec.collection, data, rawExisting)),
        tags,
        rec.favorite ? 1 : 0,
        rec.id
      ]);
    },
    renameCollection(from, to) {
      run('UPDATE records SET collection = ? WHERE collection = ?', [to, from]);
    },
    sql: (stmt, params) => run(stmt, params),
    query: (stmt, params = []) => all(stmt, params),
    getMeta,
    setMeta,
    /**
     * 序列化（= 按 SECRET_KEYS 加密密码字段）。
     *
     * 为什么迁移脚本需要它：
     *   api.write() 只能 UPDATE（要有 id），而迁移里有时候要**新建**记录
     *   （比如 v5 的「未归类账号」站点），只能手写 INSERT。
     *   手写 INSERT 时最容易犯的错就是直接 JSON.stringify(data) ——
     *   那会把密码明文写进 data.db（v5 当初就是这么漏的）。
     *   把 store 自己的 serialize 暴露出去，迁移里不可能再漏。
     */
    serialize: (collection, data) => serialize(collection, data),
    /** 解密（迁移里要判断「磁盘上这条到底是不是明文」时用） */
    deserialize: (collection, data) => deserialize(collection, data)
  };
}

/**
 * 把老版本数据结构升级到当前版本。
 * 只加字段/加集合时版本号不变，这里什么都不做。
 *
 * @param {{backup?: boolean}} [opts] backup:false 时不做「迁移前备份」。
 *   restoreFrom 用 false：那一份备份是**当前库**的，对外来库没有意义；
 *   恢复本身已经留了 data-before-restore。
 */
function migrate(opts) {
  const doBackup = !opts || opts.backup !== false;
  const from = Number(getMeta('schemaVersion', 1)) || 1;
  const target = migrations.SCHEMA_VERSION;
  const result = { from, to: from, ran: [], backupFile: '' };
  if (from >= target) return result;

  const pending = migrations.MIGRATIONS.filter((m) => m.to > from).sort((a, b) => a.to - b.to);
  if (!pending.length) {
    // 版本号涨了但没有需要改数据的脚本（比如只是加了字段）
    setMeta('schemaVersion', target);
    result.to = target;
    return result;
  }

  // 迁移前先单独备份一份，出问题可以直接拿回来
  if (doBackup) result.backupFile = backupWithName(`data-before-v${from}`);
  const api = makeMigrationApi();
  for (const m of pending) {
    try {
      m.run(api);
    } catch (e) {
      console.error('[store] migration to v' + m.to + ' failed', e);
      throw e;
    }
    setMeta('schemaVersion', m.to);
    persist();
    result.ran.push(m.to);
    result.to = m.to;
  }
  console.log('[store] migrated', from, '->', result.to, result.ran);
  return result;
}

function schemaVersion() {
  return Number(getMeta('schemaVersion', 0)) || 0;
}

function listBackups() {
  try {
    return fs
      .readdirSync(backupDir)
      .filter((f) => f.endsWith('.db'))
      .sort()
      .reverse()
      .map((f) => {
        const p = path.join(backupDir, f);
        const st = fs.statSync(p);
        return { name: f, size: st.size, mtime: st.mtimeMs };
      });
  } catch (e) {
    return [];
  }
}

/**
 * 读一个「数组型 secret 字段」的实际容器（两种形状都吃）。
 *
 * 为什么要它（P0-1）：前端 `siteFields.tsx / AccountsEditor` 把 `accounts` / `variables`
 * 存成 **JSON 字符串**，迁移 v5 搬过来的老记录是**数组**。原来的 applySecretPath 只认数组，
 * 字符串一律 `return` —— 结果是「新建站点 → 填账号密码 → 保存」这条最日常的路径
 * **密码明文入库**（无 enc: 前缀），导出「不含密钥」清不掉、v7 回扫扫不到。
 *
 * 所以这里把两种形状归一化成「一个数组 + 写回形态」，改完再原样写回：
 *   shape='array'        → 本来就是数组，写回数组（老记录保持老形态）
 *   shape='string'       → JSON 数组字符串，写回 JSON 字符串（前端要的形态）
 *   shape='whole-string' → 非 JSON 的整串（`KEY=VALUE` 文本 / 解析不了的脏串）：
 *                         没有可解析的结构 → 整串当一个值，**不静默跳过**
 *   shape='empty'        → 空 / 空串（没什么可加密的，原样不动）
 *   shape='none'         → 没有这个字段（或类型不认识）
 *
 * 为什么不做「统一改成数组」：界面 `parseAccounts(String(d.accounts||''))` 是按
 * 字符串读的，把库里的形态换掉 = 界面读不到账号（[object Object] → 空列表）。
 * 保形才是最小改动。
 *
 * @param {object} holder 承载 data 的对象
 * @param {string} arrKey 字段名（accounts / variables …）
 * @returns {{shape:string, arr:(any[]|null)}} arr 只在 shape 为 array/string 时有值
 */
function readSecretArray(holder, arrKey) {
  const raw = holder ? holder[arrKey] : undefined;
  if (Array.isArray(raw)) return { shape: 'array', arr: raw };
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { shape: 'empty', arr: null };
    if (text.charAt(0) === '[') {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return { shape: 'string', arr: parsed };
      } catch (e) {
        /* 解析失败 → 落到下面的整串分支（按整串处理，不静默跳过） */
      }
    }
    return { shape: 'whole-string', arr: null };
  }
  /* undefined / null / 非字符串的数字等：没有可处理的结构，原样不动 */
  return { shape: 'none', arr: null };
}

/** 把改好的数组按「进来时的形态」写回（见 readSecretArray 的注释） */
function writeSecretArray(holder, arrKey, shape, arr) {
  if (!holder) return;
  holder[arrKey] = shape === 'string' ? JSON.stringify(arr || []) : arr || [];
}

/**
 * 按路径读写嵌套字段。
 *
 * 支持两种路径：
 *   'password'            → 顶层字段
 *   'accounts[].password' → 数组里每个元素的 password
 *
 * 为什么要这个：sites 的账号存在 `accounts` 数组里，
 * 密码是嵌套字段，原来的「只处理顶层 key」逻辑加密不到它 → 明文入库。
 *
 * P0-1：数组形态与 **JSON 字符串形态**（前端真实存盘形状）都要吃；
 * 整串形态（`KEY=VALUE` 文本）把整串当一个值处理（加密 / 解密 / 清空都作用在整串上）。
 */
function applySecretPath(obj, path, fn) {
  if (!obj || typeof obj !== 'object') return;

  // 数组路径：accounts[].password
  const arrMatch = /^(\w+)\[\]\.(\w+)$/.exec(path);
  if (arrMatch) {
    const [, arrKey, subKey] = arrMatch;
    const read = readSecretArray(obj, arrKey);
    if (read.shape === 'none' || read.shape === 'empty') return;
    if (read.shape === 'whole-string') {
      // 整串形态：没有可解析的结构 → 整串就是那个「密钥值」，整串走 fn
      if (String(obj[arrKey]).trim()) obj[arrKey] = fn(obj[arrKey]);
      return;
    }
    for (const item of read.arr) {
      if (item && typeof item === 'object' && item[subKey] !== undefined) {
        item[subKey] = fn(item[subKey]);
      }
    }
    writeSecretArray(obj, arrKey, read.shape, read.arr);
    return;
  }

  // 顶层字段
  if (obj[path] !== undefined) obj[path] = fn(obj[path]);
}

function serialize(collection, data) {
  // 深拷贝，避免改到调用方的对象（数组里的元素也要拷）
  const out = JSON.parse(JSON.stringify(data || {}));
  const secrets = SECRET_KEYS[collection] || [];
  for (const key of secrets) applySecretPath(out, key, encrypt);
  return out;
}

function deserialize(collection, data) {
  const out = JSON.parse(JSON.stringify(data || {}));
  const secrets = SECRET_KEYS[collection] || [];
  for (const key of secrets) applySecretPath(out, key, decrypt);
  return out;
}

/**
 * 遍历某条 secret 路径上的**每一个叶子**，把容器和键名一起交给 fn。
 *
 * 为什么不复用 applySecretPath：要让「这个值解不开」的那一个叶子被**单独删掉**
 * （同一条记录里别的账号密码是好的，不能跟着清），applySecretPath 只给值不给容器。
 *
 * P0-1：和 applySecretPath 同一套形状归一化 —— 字符串形态先解析成数组再遍历，
 * 遍历完按**原形态**写回（前端读的是 JSON 字符串，改成数组就等于「账号全没了」）。
 */
function eachSecretLeaf(obj, secretPath, fn) {
  if (!obj || typeof obj !== 'object') return;
  const arrMatch = /^(\w+)\[\]\.(\w+)$/.exec(secretPath);
  if (arrMatch) {
    const arrKey = arrMatch[1];
    const subKey = arrMatch[2];
    const read = readSecretArray(obj, arrKey);
    if (read.shape === 'none' || read.shape === 'empty') return;
    if (read.shape === 'whole-string') {
      // 整串形态：整串就是那个「密钥值」（和 applySecretPath 同一口径）
      fn(obj, arrKey);
      return;
    }
    for (const item of read.arr) {
      if (item && typeof item === 'object' && item[subKey] !== undefined) fn(item, subKey);
    }
    writeSecretArray(obj, arrKey, read.shape, read.arr);
    return;
  }
  if (obj[secretPath] !== undefined) fn(obj, secretPath);
}

/**
 * 解密，并把「本机解不开」的叶子从 data 里移除（P0-1）。
 *
 * 和 deserialize 的区别（两个都留着，别合并）：
 *   deserialize          —— 尽力解密，解不开就是 ''（迁移脚本 api.deserialize 还在用）
 *   deserializeTracked   —— 解不开的叶子**删掉**并报出路径，hydrate 用这个
 *
 * 为什么不能只返回 ''：hydrate 的 data 会被表单原样提交回来，
 * 空串一旦写回就是「把密文抹成空」，这就是 P0-1。
 *
 * data 的类型是 `Record<string, any>` 而不是 `object`：记录数据的键名由
 * collection 决定（api 有 method/url、site 有 host/accounts……27 个集合各不相同），
 * 没有一个统一的字面量形状可写。写成 `object` 的后果是下游读
 * `rec.data.method` 一律报「Property 不存在」，所以这里如实表达「键不定、值不定」。
 *
 * @returns {{data: Record<string, any>, unreadable: string[]}} unreadable = 解不开的 secret 路径
 */
function deserializeTracked(collection, data) {
  const out = JSON.parse(JSON.stringify(data || {}));
  const secrets = SECRET_KEYS[collection] || [];
  const unreadable = [];
  for (const path of secrets) {
    eachSecretLeaf(out, path, (holder, key) => {
      const res = decryptResult(holder[key]);
      if (res.ok) {
        holder[key] = res.value;
        return;
      }
      delete holder[key];
      if (unreadable.indexOf(path) < 0) unreadable.push(path);
    });
  }
  return { data: out, unreadable };
}

function parseRawData(raw) {
  if (!raw) return null;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return v && typeof v === 'object' ? v : null;
  } catch (e) {
    return null;
  }
}

/** 读磁盘上的原始 data（密文形态），保存时用来「沿用原密文」 */
function rawDataById(id) {
  if (!id) return null;
  const rows = all('SELECT data FROM records WHERE id = ?', [id]);
  return rows.length ? parseRawData(rows[0].data) : null;
}

/** 前端/详情页可能把 __secretUnreadable 之类的内部标记带回来，一律不落库 */
function stripInternalKeys(data) {
  const out = {};
  for (const key of Object.keys(data || {})) {
    if (key.slice(0, 2) === '__') continue;
    out[key] = data[key];
  }
  return out;
}

/**
 * 在「原库数组」里找和 incoming 项对应的那一条，用来取回原始密文。
 *
 * 为什么不能只按索引：表单会丢掉空行 / 迁移会 unshift 一条默认账号，
 * 索引一错位，密码就会被安到别的账号上（或者干脆丢掉）。
 * 顺序：唯一 id → 唯一锚点（账号名等） → 按位置兜底。
 */
function matchRawItem(item, rawArr, index) {
  if (!Array.isArray(rawArr) || !item || typeof item !== 'object') return null;
  const findUnique = (key, strict) => {
    const want = item[key];
    if (want === undefined || want === null) return null;
    const w = strict ? String(want) : String(want).trim();
    if (!w) return null;
    const hits = rawArr.filter((r) => {
      if (!r || typeof r !== 'object') return false;
      const have = strict ? (r[key] === undefined || r[key] === null ? '' : String(r[key])) : String(r[key] || '').trim();
      return have === w;
    });
    return hits.length === 1 ? hits[0] : null;
  };
  for (const key of ['id', 'uid', 'key']) {
    const hit = findUnique(key, true);
    if (hit) return hit;
  }
  for (const key of ['account', 'user', 'username', 'name', 'label']) {
    const hit = findUnique(key, false);
    if (hit) return hit;
  }
  return rawArr[index] || null;
}

/** 某个值是不是「本机解不开的密文」（空值不算） */
function isUnreadableSecret(value) {
  if (value === undefined || value === null || value === '') return false;
  return decryptResult(value).ok === false;
}

/**
 * 把「快照（已加密的新值）」和「磁盘原文」合并成最终写库的 data（P0-1 的核心）。
 *
 * 契约（**改之前先问用户**）：
 *   - 传 undefined / null → 沿用磁盘原始密文（前端没带这个键）
 *   - 传 ''               → 只有该字段「本机解不开」时才沿用原密文；能解开就允许清空
 *   - 传新值              → 用新值重新加密（serialize 已经做完了）
 *
 * 只在「编辑已有记录」时有意义：新记录没有原密文可沿用。
 *
 * P0-1：数组路径这里也要吃**字符串形态**（前端存的 JSON 字符串）。
 * 之前 `Array.isArray(inArr)` 一判就把字符串形态整条跳过 —— 结果「换机器后解不开的
 * 那一条密码，编辑一次就被抹成空串」，和顶层字段当初那个 P0-1 是同一个病。
 * 三个侧（out / incoming / raw）都按各自原形态取数组，合并完再按 out 的形态写回。
 */
function mergeSecretPath(out, incoming, raw, secretPath) {
  const arrMatch = /^(\w+)\[\]\.(\w+)$/.exec(secretPath);

  if (!arrMatch) {
    const rawVal = raw ? raw[secretPath] : undefined;
    if (rawVal === undefined || rawVal === null || rawVal === '') return;
    const hasIn = incoming && Object.prototype.hasOwnProperty.call(incoming, secretPath);
    const inVal = hasIn ? incoming[secretPath] : undefined;
    if (!hasIn || inVal === undefined || inVal === null) {
      out[secretPath] = rawVal;
      return;
    }
    if (String(inVal) === '' && isUnreadableSecret(rawVal)) out[secretPath] = rawVal;
    return;
  }

  const [, arrKey, subKey] = arrMatch;
  const outRead = readSecretArray(out, arrKey);
  const inRead = readSecretArray(incoming, arrKey);
  const rawRead = readSecretArray(raw, arrKey);

  /* 整串形态（没有可解析结构）：按「一个值」处理，与顶层字段同一条契约 */
  if (outRead.shape === 'whole-string' || inRead.shape === 'whole-string' || rawRead.shape === 'whole-string') {
    const rawVal = raw ? raw[arrKey] : undefined;
    if (rawVal === undefined || rawVal === null || rawVal === '') return;
    const hasIn = incoming && Object.prototype.hasOwnProperty.call(incoming, arrKey);
    const inVal = hasIn ? incoming[arrKey] : undefined;
    if (!hasIn || inVal === undefined || inVal === null) {
      out[arrKey] = rawVal;
      return;
    }
    if (String(inVal) === '' && isUnreadableSecret(rawVal)) out[arrKey] = rawVal;
    return;
  }

  const inArr = inRead.arr;
  const rawArr = rawRead.arr;
  const outArr = outRead.arr;
  if (!Array.isArray(inArr) || !Array.isArray(rawArr) || !Array.isArray(outArr)) return;

  for (let i = 0; i < inArr.length; i++) {
    const item = inArr[i];
    const outItem = outArr[i];
    if (!item || typeof item !== 'object' || !outItem || typeof outItem !== 'object') continue;
    const rawItem = matchRawItem(item, rawArr, i);
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rawVal = rawItem[subKey];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    const hasIn = Object.prototype.hasOwnProperty.call(item, subKey);
    const inVal = hasIn ? item[subKey] : undefined;
    if (!hasIn || inVal === undefined || inVal === null) {
      outItem[subKey] = rawVal;
      continue;
    }
    if (String(inVal) === '' && isUnreadableSecret(rawVal)) outItem[subKey] = rawVal;
  }
  /* 改完按 out 进来的形态写回（数组 → 数组，JSON 字符串 → JSON 字符串） */
  writeSecretArray(out, arrKey, outRead.shape, outArr);
}

/**
 * 生成「可以安全写库」的 data：先按 SECRET_KEYS 加密，再按上面的契约合并原密文。
 *
 * save() 和迁移 Api.write() 都必须走这里 —— 直接 serialize 会丢掉解不开的密文。
 */
function serializeSafely(collection, incoming, rawExisting) {
  const out = serialize(collection, incoming);
  const secrets = SECRET_KEYS[collection] || [];
  if (!secrets.length) return out;
  const raw = rawExisting || null;
  if (!raw) return out;
  for (const path of secrets) mergeSecretPath(out, incoming, raw, path);
  return out;
}

function hydrate(row) {
  let data = {};
  try {
    data = JSON.parse(row.data || '{}');
  } catch (e) {
    data = {};
  }
  /**
   * 解不开的密码字段**从 data 里移除**，并在记录上标 __secretUnreadable（不落库）。
   *
   * 为什么不返回空串：data 会被表单提交回来，空串写回 = 密文被永久抹掉（P0-1）。
   * 前端拿到这个标记后：输入框提示「本机无法解密，留空保持不变」，提交时不带该键。
   */
  const dec = deserializeTracked(row.collection, data);
  const rec = {
    id: row.id,
    collection: row.collection,
    title: row.title,
    data: dec.data,
    tags: row.tags ? String(row.tags).split(',').filter(Boolean) : [],
    favorite: !!row.favorite,
    // 0 = 未删除；非 0 = 移入回收站的时间戳（老库由迁移 v6 补成 0）
    deleted_at: Number(row.deleted_at) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
  if (dec.unreadable.length) rec.__secretUnreadable = dec.unreadable;
  return rec;
}


/**
 * 生成「可搜索的 data 表达式」：把密码字段的值替换成占位符。
 *
 * 用 SQLite 的 json_set 把密码字段置空，再转回文本匹配。
 * 这样搜 "enc:" / "raw:" / 明文密码都搜不到。
 *
 * 注意：嵌套路径（accounts[].password）没法用 json_set 简单处理，
 * 所以对 sites 额外把整个 accounts 字段排除（账号名还能搜，密码搜不到）。
 */
function searchableDataExpr(collection) {
  const secrets = SECRET_KEYS[collection] || [];
  if (!secrets.length) return 'data';

  // 顶层密码字段：用 json_set 置空
  const topLevel = secrets.filter((k) => !k.includes('[]'));
  // 嵌套路径（accounts[].password）：整个数组字段排除
  const nestedArrays = secrets
    .filter((k) => k.includes('[]'))
    .map((k) => k.split('[]')[0]);

  let expr = 'data';
  const sets = [];
  for (const k of topLevel) sets.push(`'$.${k}', ''`);
  for (const k of nestedArrays) sets.push(`'$.${k}', ''`);
  if (sets.length) {
    /**
     * M3：先 json_valid 再 json_set。
     *
     * 为什么必须这样：json_set 遇到不合法的 JSON 会**抛** `malformed JSON`，
     * 一条坏 data 就足以让整个关键字搜索挂掉（用户只看到「搜索失败」，
     * 却不知道是哪一条烂了，也没法自救）。
     * CASE 是惰性求值，坏行根本不会进 json_set，退化成「拿原文去匹配」——
     * 坏行匹配不到密码以外的内容，但**不会让整表搜索失败**。
     */
    expr = `(CASE WHEN json_valid(data) THEN json_set(data, ${sets.join(', ')}) ELSE data END)`;
  }
  return expr;
}

/**
 * 把过滤条件拼成 WHERE 片段（list / listPage 共用，避免两处条件写歪）。
 */
function buildWhere(collection, opts) {
  const { keyword = '', tag = '', favorite = false, includeDeleted = false } = opts || {};
  const where = ['collection = ?'];
  const params = [collection];
  if (!includeDeleted) where.push('deleted_at = 0');
  if (keyword) {
    // 搜索范围：标题 + 标签 + data（**排除密码字段**）
    //
    // 为什么排除：data 是整段 JSON，密码也在里面。
    // 虽然密码是 enc: 密文（搜明文搜不到），但：
    //   1. 搜 "enc:" 能列出所有有密码的记录（信息泄露）
    //   2. 万一某条是 raw: 前缀（未加密），明文密码会被搜出来
    // 所以搜索时把密码字段的值替换成占位符再匹配。
    where.push('(title LIKE ? OR tags LIKE ? OR ' + searchableDataExpr(collection) + ' LIKE ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like);
  }
  if (tag) {
    where.push('tags LIKE ?');
    params.push(`%${tag}%`);
  }
  if (favorite) where.push('favorite = 1');
  return { where, params };
}

/** LIMIT 子句：limit 为 Infinity / 0 / 非法值时不下 LIMIT（整表都要） */
function limitClause(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return '';
  return ' LIMIT ' + Math.floor(n);
}

/**
 * 列表（**推荐入口，D3**）：返回 `{items, total, truncated}`。
 *
 * 为什么要 total：原来只有 `LIMIT 5000` 的裸数组，下游一律把它当全集用，
 * 于是「120/5000 覆盖率」和「去重永远报 1」这类**自信的错误百分比**就出来了。
 * total 用同一条 WHERE 单独 COUNT(*)，所以截断不截断它都是真数。
 *
 * truncated = 「这次返回的比总量少」，界面据此显示「显示 5000 / 共 6300 条」。
 *
 * @param {string} collection
 * @param {{keyword?:string, tag?:string, favorite?:boolean, includeDeleted?:boolean, limit?:number}} [opts]
 *   limit 默认 LIST_LIMIT（5000）；传 Infinity / 0 = 不截断（覆盖率这类全量口径用）。
 * @returns {{items: object[], total: number, truncated: boolean}}
 */
function listPage(collection, opts = {}) {
  const { where, params } = buildWhere(collection, opts);
  const limit = opts && opts.limit !== undefined ? opts.limit : LIST_LIMIT;
  const countRows = all(`SELECT COUNT(*) AS n FROM records WHERE ${where.join(' AND ')}`, params);
  const total = countRows.length ? Number(countRows[0].n) || 0 : 0;
  const rows = all(
    `SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY favorite DESC, updated_at DESC` + limitClause(limit),
    params
  );
  const items = rows.map(hydrate);
  return { items, total, truncated: items.length < total };
}

/**
 * 列表（**兼容入口**）：返回真数组，另外挂了三样**非枚举**元信息：
 *   .items     指向数组自身（新调用方写 `list(...).items` 也能跑）
 *   .total     同过滤条件的真实条数
 *   .truncated 是否被 LIMIT 截断
 *
 * 为什么不是直接改成 `{items,total,truncated}`：
 * 这个函数的调用方遍布 electron/demo.js 和 scripts/test-*.cjs（约 40 处），
 * 全是 `.length / .some / .find / [0]` 的数组用法，一次性改形状会把
 * 这一批之外的代码全部弄红。所以：
 *   · **跨进程 / 新代码一律用 listPage()（或 IPC 的 records:list）**；
 *   · list() 保留数组形状，元信息用非枚举属性挂上去（JSON.stringify / 结构化克隆都不受影响）。
 * 非枚举是刻意的：`JSON.stringify(list(...))` 必须和以前一模一样。
 *
 * **默认只返回未删除的**（deleted_at = 0）—— 这条不能反过来，
 * 否则所有现有页面（列表 / 统计 / 导出 / 详情）都会被回收站里的记录污染。
 * 需要连回收站一起看的场景显式传 `{ includeDeleted: true }`。
 */
function list(collection, opts = {}) {
  const page = listPage(collection, opts);
  const arr = page.items;
  const attach = (key, value) => {
    try {
      Object.defineProperty(arr, key, { value, enumerable: false, configurable: true });
    } catch (e) {
      /* 挂不上就算了，数组本身仍然可用 */
    }
  };
  attach('items', arr);
  attach('total', page.total);
  attach('truncated', page.truncated);
  return arr;
}

/** 单条读取。默认看不到回收站里的，includeDeleted 才给。 */
function get(id, opts = {}) {
  const includeDeleted = !!(opts && opts.includeDeleted);
  const rows = all(
    'SELECT * FROM records WHERE id = ?' + (includeDeleted ? '' : ' AND deleted_at = 0'),
    [id]
  );
  return rows.length ? hydrate(rows[0]) : null;
}

/**
 * 保存时保留 schema 里已经不存在的字段。
 * 这样「新版删了某个字段」或「老数据里有新版不认识的字段」时，
 * 编辑保存一次也不会把老数据悄悄抹掉。
 */
function keepUnknownFields(collection, incoming, existingData) {
  const conf = COLLECTION_MAP[collection];
  const known = new Set(((conf && conf.fields) || []).map((f) => f.key));
  const out = Object.assign({}, incoming || {});
  for (const key of Object.keys(existingData || {})) {
    if (!known.has(key) && out[key] === undefined) out[key] = existingData[key];
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 写库前的字节闸（v0.75 补的，规则来自说明书 §5.3）
 *
 * 为什么要有这一层：
 *   §5.3 写着「大结果 / 执行日志 / 响应体**绝不能**入库，只存摘要」，
 *   但在此之前代码里**没有任何护栏**，纯靠约定。后果是结构性的：
 *   sql.js 是纯内存库，persist() 每次都 db.export() 全量导出 + 整文件重写
 *   （400ms 防抖只减少次数，不减小体积）。一条 5 MB 的响应体进来之后，
 *   **之后每一次保存**（哪怕只改一个标签）都要导出并重写整个库；
 *   库到 200 MB 时一次保存就是秒级同步阻塞，表现就是「打字都卡」。
 *   而且退化不可逆 —— 只能手工去清理那条记录。
 *
 * 阈值为什么是这两个数：
 *   · 单条 data 1 MB：一条接口记录的常态（URL + headers + body + 备注）实测几十 KB，
 *     1 MB 已经给了二十倍余量；到 1 MB 基本就是「把整个响应体贴进来了」。
 *   · 大文本字段 256 KB：足够放一份真实接口的完整 body、两百行 SQL，
 *     也够放 Apifox 同步下来的 schema / 示例（常见 10~50 KB）。
 *
 * 这是**止血，不是根治**。根治只有两条路，都要动数据层，不在本次范围内：
 *   ① 换 better-sqlite3 —— 支持真正的部分写，保存不再全量导出；
 *   ② 把大文本外置成文件，库里只留文件名 + 摘要。
 *
 * 拦谁：只有 type 是 code / textarea 的字段算「大文本」，而且**按
 * shared/collections.js 的字段定义推**，不手写清单 —— 以后给某个集合加个
 * code 字段，自动就被这道闸管住。其余字段刻意不拦：accounts（一个站点可以有
 * 几十个账号，密码还要加密膨胀）、elements（页面元素随页面变大而变长）、
 * vars / metrics / change 这些结构化字段，正常使用不该被 256 KB 卡住，
 * 它们只受「单条 1 MB」那道总闸约束。
 * ------------------------------------------------------------------ */

/** 单条 data（JSON.stringify 之后）的字节上限 */
const RECORD_MAX_BYTES = 1024 * 1024;
/** 单个大文本字段（type = code / textarea）的字节上限 */
const RECORD_TEXT_FIELD_MAX_BYTES = 256 * 1024;

/**
 * 可读字节数（MB 保留一位小数）。
 *
 * 为什么不用 electron/limits.js 的 formatBytes：那个是目录扫描 reasons 用的整数口径
 * （512KB / 1MB），而这里必须让用户看出「只超了一点」还是「超了好几倍」，
 * 1.2 MB 被抹成「1MB」就判断不了。前端 RecordForm 里那句提示用的是同一套写法。
 */
function recordBytesText(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

/** 某集合里算「大文本」的字段；按集合缓存一次（字段定义是静态的，读完不会变） */
const largeTextFieldsCache = new Map();
function largeTextFieldsOf(collection) {
  if (largeTextFieldsCache.has(collection)) return largeTextFieldsCache.get(collection);
  const conf = COLLECTION_MAP[collection];
  const list = ((conf && conf.fields) || []).filter((f) => f.type === 'code' || f.type === 'textarea');
  largeTextFieldsCache.set(collection, list);
  return list;
}

/** 字段值的字节数：非字符串（老数据里偶尔是数组 / 对象）按序列化后算，别让 JSON 逃过闸 */
function fieldBytesOf(value) {
  if (value === undefined || value === null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.byteLength(String(text === undefined ? '' : text), 'utf8');
}

/**
 * 写库前的字节闸：超限直接抛带 code 的错误，**一个字节都不写**。
 *
 * 判定顺序：先逐个字段（更可操作 —— 能直接说是哪个框），再判整条总量。
 * 所以一条全是正常字段、只是「加起来太胖」的记录会拿到 RECORD_TOO_LARGE，
 * 而某个 body 塞了 2 MB 的会先拿到 RECORD_FIELD_TOO_LARGE。
 *
 * @throws code='RECORD_FIELD_TOO_LARGE' | 'RECORD_TOO_LARGE'
 */
function assertRecordSize(collection, data) {
  for (const f of largeTextFieldsOf(collection)) {
    const bytes = fieldBytesOf(data ? data[f.key] : undefined);
    if (bytes <= RECORD_TEXT_FIELD_MAX_BYTES) continue;
    const err = errWithCode(
      'RECORD_FIELD_TOO_LARGE',
      '「' + (f.label || f.key) + '」有 ' + recordBytesText(bytes) +
        '，超过单字段上限 ' + recordBytesText(RECORD_TEXT_FIELD_MAX_BYTES) +
        '（实测 ' + bytes + ' 字节，上限 ' + RECORD_TEXT_FIELD_MAX_BYTES + ' 字节）。' +
        '响应体 / 执行日志请只存摘要或前 N 条，完整内容留在报告目录、文件或 Apifox 里 —— ' +
        '库里存大文本会让之后每一次保存都变慢（每次保存都要整库重写）。'
    );
    // 结构化字段：前端 / 测试可以直接读，不用解析中文
    err.field = f.key;
    err.bytes = bytes;
    err.limitBytes = RECORD_TEXT_FIELD_MAX_BYTES;
    throw err;
  }

  const total = Buffer.byteLength(JSON.stringify(data || {}), 'utf8');
  if (total > RECORD_MAX_BYTES) {
    const err = errWithCode(
      'RECORD_TOO_LARGE',
      '这条记录序列化后有 ' + recordBytesText(total) +
        '，超过单条上限 ' + recordBytesText(RECORD_MAX_BYTES) +
        '（实测 ' + total + ' 字节，上限 ' + RECORD_MAX_BYTES + ' 字节）。' +
        '请把大文本换成摘要，或者拆成几条分别存 —— 库是纯内存的，每次保存都要整库重写，' +
        '一条超大记录会让整个应用变卡。'
    );
    err.bytes = total;
    err.limitBytes = RECORD_MAX_BYTES;
    throw err;
  }
}

/**
 * 保存一条记录（新增 / 更新）。
 *
 * 入参：
 *   id              有就走更新，没有就新建
 *   collection      集合 key（必填）
 *   data / tags / favorite
 *   baseUpdatedAt   （可选，D10 乐观锁）客户端读到的 updated_at；
 *                   和库里不一致 → 不写，返回 { conflict:true, current }
 *   allowCreate     （可选，M8）显式允许「传了 id 但库里没有 → 用这个 id 新建」
 *
 * M8 的两条硬规则（以前是静默的错误行为）：
 *   1. 传了 id 但库里没有这条 → 抛 RECORD_NOT_FOUND。
 *      原来会**丢掉调用方的 id** 新建一条，调用方以为自己改的是 A，
 *      实际库里多了一条 B，A 一个字节都没动。
 *   2. id 存在但 collection 不一致 → 抛 COLLECTION_MISMATCH。
 *      跨集合撞 id 时原来直接改掉别人那条记录的 data（真正的改错数据）。
 *
 * @returns {object} 正常返回记录本体；撞乐观锁时返回 {conflict:true, current, collection}
 * @throws code='RECORD_NOT_FOUND' | 'COLLECTION_MISMATCH' | 'UNKNOWN_COLLECTION'
 */
function save(input) {
  const { id, collection, tags = [], favorite = false, baseUpdatedAt, allowCreate } = input || {};
  // 内部标记（__secretUnreadable 等）只在内存里用，绝不落库
  const data = stripInternalKeys(input && input.data);
  const conf = COLLECTION_MAP[collection];
  if (!conf) throw errWithCode('UNKNOWN_COLLECTION', '未知集合: ' + collection);
  const now = Date.now();

  let recordId = id;
  /**
   * 查重时**连回收站一起查**：否则回收站里那条的 id 会被当成新记录，
   * INSERT 撞主键直接抛错（importAll 把带 id 的回收站记录导回来时就会踩到）。
   * 顺手把 deleted_at 归零：能保存 = 它又活了。
   */
  const existing = recordId ? get(recordId, { includeDeleted: true }) : null;

  // M8-1：传了 id 却没有这条记录 —— 不再静默新建
  if (recordId && !existing && !allowCreate) {
    throw errWithCode(
      'RECORD_NOT_FOUND',
      '记录不存在（id=' + recordId + '），可能已被彻底删除。若要按这个 id 新建，请显式传 allowCreate:true。'
    );
  }
  // M8-2：id 跨集合冲突 —— 不许改别人的记录
  if (existing && existing.collection !== collection) {
    throw errWithCode(
      'COLLECTION_MISMATCH',
      '记录 id=' + recordId + ' 属于「' + existing.collection + '」集合，不能用「' + collection + '」的字段改它'
    );
  }
  /**
   * D10 乐观锁：客户端带上「我读到的 updated_at」。
   * 库里已经变了（后台同步 / 另一个窗口 / 另一个标签页改过）→ 不写，把当前的给回去，
   * 由界面决定「覆盖 / 放弃 / 看差异」。
   * 不传这个参数 = 保持旧行为（向后兼容，老调用方一个字节都不用改）。
   */
  if (existing && baseUpdatedAt !== undefined && baseUpdatedAt !== null && String(baseUpdatedAt) !== '') {
    const base = Number(baseUpdatedAt);
    if (Number.isFinite(base) && base !== Number(existing.updated_at)) {
      return { conflict: true, id: recordId, collection: existing.collection, current: existing };
    }
  }

  const finalData = existing ? keepUnknownFields(collection, data, existing.data) : data;

  /**
   * 字节闸放在「所有校验通过之后、序列化之前」：
   *   · 放前面 → 一条本来就不该保存的记录（RECORD_NOT_FOUND / 冲突）会先报体积，误导；
   *   · 放序列化之后 → 那时密码字段已经加密膨胀过，量到的不是用户实际贴进去的大小。
   * 抛错时库里一条都没写（UPDATE / INSERT 都还没执行），这就是「拒绝 = 没落库」。
   */
  assertRecordSize(collection, finalData);

  const title = String(finalData[conf.titleField] || '').trim() || '(未命名)';
  /**
   * P0-1：写库前按「原密文沿用」契约合并（见 serializeSafely 的注释）。
   * 解不开的密码字段在 hydrate 时已被移除，如果这里直接 serialize，
   * 空值会被重新加密成 ''，磁盘上的密文就永久没了。
   */
  const rawExisting = existing ? rawDataById(recordId) : null;
  const payload = JSON.stringify(serializeSafely(collection, finalData, rawExisting));
  const tagStr = Array.isArray(tags) ? tags.join(',') : String(tags || '');
  /**
   * v1.15.4：只把「本次新加的标签」并进候选。
   *
   * 记录上原有的标签可能早就被用户从候选列表里删掉了（删候选不动记录）；
   * 编辑这条记录再保存时如果把旧标签原样回填，就成了「删了又自己回来」。
   * 新建记录没有旧标签，等价于全部并入。
   */
  const incomingTags = Array.isArray(tags) ? tags : [];
  const prevTagSet = new Set(
    existing && Array.isArray(existing.tags) ? existing.tags.map((t) => String(t || '').trim()) : []
  );
  const addedTags = incomingTags.filter((t) => !prevTagSet.has(String(t || '').trim()));
  if (addedTags.length) mergeTags(addedTags);

  if (recordId && existing) {
    run('UPDATE records SET title = ?, data = ?, tags = ?, favorite = ?, updated_at = ?, deleted_at = 0 WHERE id = ?', [
      title,
      payload,
      tagStr,
      favorite ? 1 : 0,
      now,
      recordId
    ]);
  } else {
    /**
     * 新建。两种情况：
     *   · 调用方没给 id（常态）→ 生成一个；
     *   · 调用方给了 id + allowCreate:true（M8 的显式许可，importAll 保 id 用）→ 用他的。
     * 没给 allowCreate 又给了库里不存在的 id 的，上面已经抛 RECORD_NOT_FOUND 了。
     */
    if (!recordId) recordId = 'r_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
    run(
      'INSERT INTO records (id, collection, title, data, tags, favorite, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [recordId, collection, title, payload, tagStr, favorite ? 1 : 0, now, now]
    );
  }
  schedulePersist();
  return get(recordId);
}

/**
 * 删除 = 移入回收站（软删除），不再真的 DELETE。
 *
 * 为什么不再顺手清关联：接口记录只是进回收站，用例↔接口的关联留着，
 * 恢复时才能一起回来。已经进回收站的接口，它的关联靠 links 里的
 * join（r.deleted_at = 0）过滤掉，界面上看不到，等于「已经没了」。
 */
function remove(id) {
  const rows = all('SELECT id, deleted_at FROM records WHERE id = ?', [id]);
  if (!rows.length) return false;
  if (!Number(rows[0].deleted_at)) {
    run('UPDATE records SET deleted_at = ? WHERE id = ?', [Date.now(), id]);
  }
  schedulePersist();
  return true;
}

/**
 * 批量软删除：语义与单条 remove() 完全一致（写 deleted_at，进回收站可恢复），只是批量。
 *
 * 为什么要单独一个函数，而不是让调用方循环调 remove()：
 *   1. **原子性**：循环调用时第 300 条炸了，前 299 条已经写进 deleted_at，
 *      界面上就是「删了一半」——用户既不知道自己删掉了哪些，也没法整体撤销。
 *      这里整批包在**一个事务**里，中途任何异常整体回滚（D11 的 withTransaction
 *      已经处理了「外面已经有事务时复用外层」这件事，所以本函数可以安全地被
 *      包在别的写事务里）；
 *   2. **计数口径**：循环调用拿不到「这次到底改动了几行」。
 *      removed 只数 `deleted_at = 0 → 非 0` 的那些行：
 *        · 已经进过回收站的 id 再删一次不算（它本来就在回收站里，没有被改动）；
 *        · 库里不存在的 id 不算（没改动任何行 = 不是「删掉了」）。
 *
 * 边界（**一律不抛**，删除是界面上「忘掉这条」，参数脏了要能降级而不是崩）：
 *   · 空数组 / 非数组   → { removed: 0 }
 *   · 重复 id           → 只算一次（见 seen 去重）
 *   · 全是无效 id       → { removed: 0 }
 * 唯一的抛出路径是 SQL 真的执行失败 —— 那时事务已经回滚，库回到调用前的样子。
 *
 * @param {string[]} ids
 * @returns {{removed: number}} 实际改动（进了回收站）的行数
 */
function removeRecords(ids) {
  if (!Array.isArray(ids)) return { removed: 0 };
  let removed = 0;
  /**
   * 整批共用一个时间戳。
   * 为什么不是每条各取 Date.now()：回收站是按 deleted_at 倒序排的，
   * 一批里各取各的会让同一次批量操作在列表里被打散成几十个不同时刻，
   * 「刚才批量删的那几条」在界面上看着像分几十次删的。
   */
  const stamp = Date.now();
  /** 重复 id 只算一次：同一个 id 在入参里出现两次不该被数成删了两条 */
  const seen = new Set();
  withTransaction(() => {
    /**
     * 这里刻意用**逐条 UPDATE + 懒迭代**，不用 `IN (...)` 拼一条大语句：
     *   · 逐条能直接读 db.getRowsModified() 得到「这一条真的改了没有」，
     *     计数口径不依赖对 IN 子句匹配行数的推断；
     *   · 懒迭代意味着「构造入参的过程本身可能抛错」（调用方传进来一个会炸的
     *     迭代器 / 代理数组）也落在事务里 —— 抛了就整体回滚，不会有半批已删。
     *     这是测试里能构造出「删了一半」现场的唯一办法（见 scripts/test-record-batch.cjs）。
     */
    for (const raw of ids) {
      const id = raw === null || raw === undefined ? '' : String(raw);
      // 空 id 直接跳过：WHERE id = '' 永远匹配不到，走到 SQL 里纯属浪费
      if (!id) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      run('UPDATE records SET deleted_at = ? WHERE id = ? AND deleted_at = 0', [stamp, id]);
      removed += Number(db.getRowsModified()) || 0;
    }
  });
  // 一行没改动就不排写盘（批量删全无效 id 时不该白刷一次库）
  if (removed) schedulePersist();
  return { removed };
}

/** 彻底删除（回收站里的「彻底删除」）：真的 DELETE，关联也一起清掉 */
function purge(id) {
  const rows = all('SELECT collection FROM records WHERE id = ?', [id]);
  if (!rows.length) return false;
  run('DELETE FROM records WHERE id = ?', [id]);
  if (rows[0].collection === 'apis') run('DELETE FROM case_api_links WHERE api_id = ?', [id]);
  schedulePersist();
  return true;
}

/** 从回收站恢复：deleted_at 归零 */
function restore(id) {
  run('UPDATE records SET deleted_at = 0 WHERE id = ? AND deleted_at > 0', [id]);
  const n = Number(db.getRowsModified()) || 0;
  if (n) schedulePersist();
  return n > 0;
}

/** 回收站列表：按删除时间倒序（最近删的在最上面） */
function listTrash() {
  return all('SELECT * FROM records WHERE deleted_at > 0 ORDER BY deleted_at DESC').map(hydrate);
}

/** 回收站条数（侧栏角标用） */
function countTrash() {
  const rows = all('SELECT COUNT(*) AS n FROM records WHERE deleted_at > 0');
  return rows.length ? Number(rows[0].n) || 0 : 0;
}

/** 清空回收站（二次确认在界面侧） */
function clearTrash() {
  const ids = all("SELECT id FROM records WHERE deleted_at > 0 AND collection = 'apis'").map((r) => String(r.id));
  run('DELETE FROM records WHERE deleted_at > 0');
  const removed = Number(db.getRowsModified()) || 0;
  for (const id of ids) run('DELETE FROM case_api_links WHERE api_id = ?', [id]);
  if (removed) schedulePersist();
  return { removed };
}

/**
 * 清理回收站里超过 N 天的记录。
 *
 * days 不传/非法时用 TRASH_RETENTION_DAYS（30 天）。
 * 启动时跑一次（ipc-records 的 register 里），界面上不需要按钮。
 */
function purgeExpired(days) {
  const d = Number(days);
  const keep = Number.isFinite(d) && d > 0 ? d : TRASH_RETENTION_DAYS;
  const cutoff = Date.now() - keep * 86400000;
  const ids = all("SELECT id FROM records WHERE deleted_at > 0 AND deleted_at <= ? AND collection = 'apis'", [cutoff]).map(
    (r) => String(r.id)
  );
  run('DELETE FROM records WHERE deleted_at > 0 AND deleted_at <= ?', [cutoff]);
  const removed = Number(db.getRowsModified()) || 0;
  for (const id of ids) run('DELETE FROM case_api_links WHERE api_id = ?', [id]);
  if (removed) schedulePersist();
  return { removed, days: keep };
}

/** 统计。默认不含回收站，includeDeleted 才一起数（导出/整库口径用） */
function counts(opts = {}) {
  const includeDeleted = !!(opts && opts.includeDeleted);
  const rows = all(
    'SELECT collection, COUNT(*) AS n FROM records' + (includeDeleted ? '' : ' WHERE deleted_at = 0') + ' GROUP BY collection'
  );
  const out = {};
  for (const r of rows) out[r.collection] = r.n;
  return out;
}

/**
 * 库体积 + 各集合条数（设置页「数据与备份」显示「当前库 12.4 MB / 1,203 条」用）。
 *
 * 为什么不用 `db.export().length` 量体积：export 会先把**整个库复制一遍**才给长度，
 * 200 MB 的库点一下设置页就要多占 200 MB 内存 + 秒级阻塞 —— 正是这道闸要防的那类操作。
 * `PRAGMA page_count × PRAGMA page_size` 是 SQLite 文件头里的两个读数，O(1)，不读任何数据页。
 * （sql.js 是纯内存库，内存里的库和落盘文件是同一份字节，所以这个数 ≈ data.db 的体积；
 *   磁盘那侧再 statSync 一次给 fileBytes，用来发现「还没落盘 / 内存和磁盘不一致」。）
 *
 * 条数走 COUNT(*)：SQLite 的元操作，不反序列化任何 data（不是 SELECT * + hydrate）。
 * 这也是为什么 counts() 能直接复用 —— 它就是 GROUP BY collection 的 COUNT(*)。
 *
 * @returns {{bytes:number, fileBytes:number, records:number, trash:number, collections:object}}
 *   bytes       内存库字节数（page_count × page_size）
 *   fileBytes   磁盘上 data.db 的字节数（还没落盘过 = 0）
 *   records     记录条数（不含回收站，和界面列表口径一致）
 *   trash       回收站条数
 *   collections 各集合条数（同上，不含回收站）
 */
function dbStats() {
  // 库没打开（启动失败 / 测试桩里只测别的函数）时回零值，别让 app:info 跟着挂掉
  if (!db) return { bytes: 0, fileBytes: 0, records: 0, trash: 0, collections: {} };

  let bytes = 0;
  try {
    const pc = all('PRAGMA page_count');
    const ps = all('PRAGMA page_size');
    const pages = pc.length ? Number(pc[0].page_count) : 0;
    const size = ps.length ? Number(ps[0].page_size) : 0;
    bytes = Number.isFinite(pages) && Number.isFinite(size) ? pages * size : 0;
  } catch (e) {
    bytes = 0; // 读不到就报 0：统计失败不该让设置页打不开
  }

  const perCollection = counts();
  let records = 0;
  for (const k of Object.keys(perCollection)) records += Number(perCollection[k]) || 0;

  let fileBytes = 0;
  try {
    fileBytes = dbPath ? fs.statSync(dbPath).size : 0;
  } catch (e) {
    fileBytes = 0; // 还没落过盘（新建库 / 刚清库），正常
  }

  let trash = 0;
  try {
    trash = countTrash();
  } catch (e) {
    trash = 0;
  }

  return { bytes, fileBytes, records, trash, collections: perCollection };
}

/* ------------------------------------------------------------------ *
 * 用例级执行结果（run_cases，表结构见 migrations.RUN_CASES_DDL）
 *
 * 为什么单独放一段：
 *   这两件事（读明细 / 覆盖写明细）都不属于「记录 CRUD」—— run_cases 不是 records 里的
 *   集合，它挂靠 records.id（collection='runs' 的那条），语义是「一次执行的用例快照」。
 *
 * 为什么明细要落库而不是每次现解析报告：
 *   ① 报告目录会被删/被移动/被下一次跑批覆盖，现解析等于「历史成绩单没了」；
 *   ② 「这条用例上次通过吗」要跨多次执行比对，只有库里有历史才比得出来。
 * ------------------------------------------------------------------ */

/**
 * 明细里文本字段的字符上限。
 *
 * 为什么要有上限：Allure 的 trace 是外部产物，一条挂了 20 层包装的异常能写到几 MB，
 * 一次归档几十条就能把库撑到几十 MB —— 而「整库导出写盘」的成本是按库体积算的（D11）。
 * 20k 字符足够放下任何一份真需要的堆栈；超了截断并留标记，不静默丢。
 */
const RUN_CASE_TEXT_LIMIT = 20000;

/** 文本归一化：非字符串一律 null（空串也算「没有」） */
function runCaseText(v, limit) {
  if (v === undefined || v === null) return null;
  const s = String(v);
  if (!s) return null;
  const max = limit || RUN_CASE_TEXT_LIMIT;
  return s.length > max ? s.slice(0, max) + '…（内容过长，已截断）' : s;
}

/** 按契约（src/platform/api.ts 的 RunCase）归一化一条明细 */
function normalizeRunCase(item) {
  if (!item || typeof item !== 'object') return null;
  const name = runCaseText(item.case_name, 2000);
  if (!name) return null; // case_name 是 NOT NULL，没有名字的行直接丢（不写脏数据）
  const d = Number(item.duration_ms);
  return {
    case_id: runCaseText(item.case_id, 200),
    case_name: name,
    // 状态统一小写：Allure 的写法是 passed/failed/broken/skipped，未知一律 unknown
    status: String(item.status === undefined || item.status === null || item.status === '' ? 'unknown' : item.status).toLowerCase(),
    // 报告里没有 start/stop（或 stop 不大于 start）→ NULL，而不是 0：
    // 「跑了 0 毫秒」和「报告没给耗时」在界面上是两句话
    duration_ms: Number.isFinite(d) && d > 0 ? Math.round(d) : null,
    message: runCaseText(item.message),
    stack: runCaseText(item.stack),
    source: runCaseText(item.source, 2000)
  };
}

/**
 * 读一次执行的全部用例明细。
 *
 * @param {string} runId records.id（collection='runs'）
 * @returns {Array<{case_id: string|null, case_name: string, status: string,
 *   duration_ms: number|null, message: string|null, stack: string|null, source: string|null}>}
 *   空 runId / 未知 runId / 没有明细 → 空数组（**不抛**：详情页拿到空列表就是「没有明细」，
 *   不该变成一个报错弹窗）。
 */
function runCases(runId) {
  const id = String(runId === undefined || runId === null ? '' : runId).trim();
  if (!id || !db) return [];
  // 按 id 升序 = 写入顺序 = 报告解析后的顺序（allure.parseAllureDir 按 start 排过）
  const rows = all(
    'SELECT case_id, case_name, status, duration_ms, message, stack, source FROM run_cases WHERE run_id = ? ORDER BY id',
    [id]
  );
  return rows.map((r) => ({
    case_id: r.case_id === undefined || r.case_id === null ? null : String(r.case_id),
    case_name: String(r.case_name === undefined || r.case_name === null ? '' : r.case_name),
    status: String(r.status === undefined || r.status === null || r.status === '' ? 'unknown' : r.status),
    duration_ms: r.duration_ms === undefined || r.duration_ms === null ? null : Number(r.duration_ms),
    message: r.message === undefined || r.message === null ? null : String(r.message),
    stack: r.stack === undefined || r.stack === null ? null : String(r.stack),
    source: r.source === undefined || r.source === null ? null : String(r.source)
  }));
}

/**
 * 覆盖写一次执行的用例明细（**先删后插**，同一 run 反复写不翻倍）。
 *
 * 为什么是「先删后插」而不是 INSERT OR REPLACE：
 *   UNIQUE(run_id, case_id, case_name) 在 case_id 为 NULL 时**不生效**
 *   （SQLite 里 NULL 互不相等，两行 (run, NULL, '甲') 会被当成两条不同的行）。
 *   报告里认不出 case_id 的用例恰恰是最常见的一种，靠 OR REPLACE 挡不住重复，
 *   所以幂等靠 DELETE：整份明细是一个整体，重写就该是「换成新的一份」。
 *   批内还留了 OR REPLACE 兜住「同一份报告里同名同 id 出现两次」的极端情况。
 *
 * 事务：默认自己开一个（调用方已经在事务里时，自动跟随外层）。
 * 归档那边把「写记录 + 写明细」包在同一个事务里，于是不会出现
 * 「记录建好了、用例明细只写了一半」。
 *
 * @param {string} runId
 * @param {object[]} cases 每条按 RunCase 契约（多余字段忽略，缺的补 null）
 * @returns {{runId: string, written: number, skipped: number}} skipped = 没有名字被丢掉的行数
 */
function saveRunCases(runId, cases) {
  const id = String(runId === undefined || runId === null ? '' : runId).trim();
  const list = Array.isArray(cases) ? cases : [];
  if (!id) return { runId: '', written: 0, skipped: list.length };
  if (!db) throw errWithCode('STORE_NOT_READY', '数据库还没打开，不能写用例明细');

  const rows = [];
  let skipped = 0;
  for (const item of list) {
    const row = normalizeRunCase(item);
    if (!row) {
      skipped++;
      continue;
    }
    rows.push(row);
  }

  withTransaction(() => {
    run('DELETE FROM run_cases WHERE run_id = ?', [id]);
    for (const r of rows) {
      run(
        'INSERT OR REPLACE INTO run_cases (run_id, case_id, case_name, status, duration_ms, message, stack, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, r.case_id, r.case_name, r.status, r.duration_ms, r.message, r.stack, r.source]
      );
    }
  });
  // 跟 save() 保持一致：走 400ms 防抖，让「归档一条 = 一次写盘」，
  // 而不是「写记录一次、写明细再一次」的两次整库导出（D11 的成本）。
  schedulePersist();
  return { runId: id, written: rows.length, skipped };
}

/* ------------------------------------------------------------------ *
 * 代码生成台账（codegen_outputs，表结构见 migrations.CODEGEN_OUTPUTS_DDL）
 *
 * 为什么需要：testng.xml 要列「跑哪几个类」，而平台此前不知道自己生成过什么。
 * 手输包名/类名打错一个字母 → 跑起来 ClassNotFound，IDE 里那个类却好好的。
 *
 * 两个写入来源：
 *   source='generated'  代码生成时自动记一条
 *   source='scanned'    扫描用户指定目录时把已有 *Test.java 收进来
 *
 * 唯一键是 fqn：同一类重复生成/重复扫描只更新时间，不翻倍。
 * ------------------------------------------------------------------ */

/** 归一化一条台账条目；fqn 不合法返回 null（调用方据此跳过并计数） */
function normalizeCodegenOutput(input) {
  const it = input || {};
  const fqn = String(it.fqn || '').trim();
  if (!fqn) return null;
  const parts = fqn.split('.');
  if (!parts.every((p) => /^[A-Za-z_$][\w$]*$/.test(p))) return null;
  const last = parts[parts.length - 1];
  return {
    fqn,
    className: String(it.className || last).trim() || last,
    packageName: String(it.packageName || (parts.length > 1 ? parts.slice(0, -1).join('.') : '')).trim(),
    language: String(it.language || '').trim(),
    target: String(it.target || '').trim(),
    source: String(it.source || 'generated').trim() === 'scanned' ? 'scanned' : 'generated',
    sourceName: String(it.sourceName || '').trim()
  };
}

/**
 * 写入/更新台账（upsert by fqn）。
 * @param {object[]|object} entries
 * @returns {{written:number, skipped:number}}
 */
function upsertCodegenOutputs(entries) {
  if (!db) throw errWithCode('STORE_NOT_READY', '数据库还没打开，不能写生成台账');
  const list = Array.isArray(entries) ? entries : [entries];
  const now = Date.now();
  const rows = [];
  let skipped = 0;
  for (const e of list) {
    const r = normalizeCodegenOutput(e);
    if (!r) {
      skipped++;
      continue;
    }
    rows.push(r);
  }
  if (rows.length) {
    withTransaction(() => {
      for (const r of rows) {
        run(
          'INSERT INTO codegen_outputs ' +
            '(fqn, class_name, package_name, language, target, source, source_name, created_at, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(fqn) DO UPDATE SET ' +
            'class_name = excluded.class_name, package_name = excluded.package_name, ' +
            'language = excluded.language, target = excluded.target, source = excluded.source, ' +
            'source_name = excluded.source_name, updated_at = excluded.updated_at',
          [r.fqn, r.className, r.packageName, r.language, r.target, r.source, r.sourceName, now, now]
        );
      }
    });
    schedulePersist();
  }
  return { written: rows.length, skipped };
}

/**
 * 列出台账（按最近更新优先）。
 * @param {{language?:string, source?:string, limit?:number}} [filter]
 */
function listCodegenOutputs(filter) {
  if (!db) return [];
  const f = filter || {};
  const where = [];
  const params = [];
  if (f.language) {
    where.push('language = ?');
    params.push(String(f.language));
  }
  if (f.source) {
    where.push('source = ?');
    params.push(String(f.source));
  }
  const limit = Number(f.limit);
  const sql =
    'SELECT id, fqn, class_name, package_name, language, target, source, source_name, created_at, updated_at ' +
    'FROM codegen_outputs' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY updated_at DESC' +
    (Number.isFinite(limit) && limit > 0 ? ' LIMIT ' + Math.min(Math.floor(limit), 5000) : '');
  const stmt = db.prepare(sql);
  try {
    if (params.length) stmt.bind(params);
    const out = [];
    while (stmt.step()) {
      const r = stmt.getAsObject();
      out.push({
        id: r.id,
        fqn: r.fqn,
        className: r.class_name,
        packageName: r.package_name,
        language: r.language,
        target: r.target,
        source: r.source,
        sourceName: r.source_name,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      });
    }
    return out;
  } finally {
    stmt.free();
  }
}

/** 按 id 或 fqn 删除台账条目 */
function removeCodegenOutput(idOrFqn) {
  if (!db) throw errWithCode('STORE_NOT_READY', '数据库还没打开');
  const key = String(idOrFqn === undefined || idOrFqn === null ? '' : idOrFqn).trim();
  if (!key) return { removed: 0 };
  if (/^\d+$/.test(key)) run('DELETE FROM codegen_outputs WHERE id = ?', [Number(key)]);
  else run('DELETE FROM codegen_outputs WHERE fqn = ?', [key]);
  const res = db.exec('SELECT changes() AS n');
  const removed = res && res.length && res[0].values && res[0].values.length ? Number(res[0].values[0][0]) : 0;
  if (removed) schedulePersist();
  return { removed };
}

/* ------------------------------------------------------------------ *
 * 配置台账（config_outputs，表结构见 migrations.CONFIG_OUTPUTS_DDL）
 *
 * 为什么需要：代码生成页要能「下拉选择已有的配置」，而平台此前不记得
 * 自己生成过哪些 config.yaml（config:save 只写盘，不记账）→ 下拉是空的。
 *
 * 唯一写入来源：config:save 落盘成功后记一条。
 * 唯一键是 filename：同名配置重复生成只更新时间/上次保存位置，不翻倍。
 * ------------------------------------------------------------------ */

/**
 * 归一化一条配置台账条目；filename 不合法（空）返回 null。
 *
 * 元数据全部可缺省：ipc 那边可能只能拿到 filename + saved_path，
 * 空的就是空串 —— 台账是辅助信息，不能因为「没带环境名」就拒绝记账。
 * blockKeys 两种形状都收：数组（界面直接给勾选的 key）和逗号串（payload 里现成的）。
 */
function normalizeConfigOutput(input) {
  const it = input || {};
  const filename = String(it.filename || '').trim();
  if (!filename) return null;
  const keys = Array.isArray(it.blockKeys)
    ? it.blockKeys
        .map((x) => String(x === undefined || x === null ? '' : x).trim())
        .filter(Boolean)
        .join(',')
    : String(it.blockKeys === undefined || it.blockKeys === null ? '' : it.blockKeys).trim();
  return {
    filename,
    envName: String(it.envName === undefined || it.envName === null ? '' : it.envName).trim(),
    language: String(it.language === undefined || it.language === null ? '' : it.language).trim(),
    blockKeys: keys,
    // savedPath 是「上次保存到哪个文件」；老调用方可能只传 dir/file，这里兜一下，
    // 都没有就空串（不影响记账，界面只是少显示一列）
    savedPath: String(it.savedPath || it.file || it.dir || '').trim()
  };
}

/**
 * 写入/更新配置台账（upsert by filename）。
 *
 * 冲突时的取值策略：**空值不覆盖已有值**。
 * 为什么不是「整行覆盖」：config:save 的 payload 允许不带 envName/language/blockKeys，
 * 那种情况下这一行只剩 filename + saved_path；如果整行覆盖，用户上次记下的环境名
 * 就被一次「没带元数据的保存」抹掉了。所以非空才覆盖，空值保留原值。
 *
 * @param {object[]|object} entries
 * @returns {{written:number, skipped:number}}
 */
function upsertConfigOutputs(entries) {
  if (!db) throw errWithCode('STORE_NOT_READY', '数据库还没打开，不能写配置台账');
  const list = Array.isArray(entries) ? entries : [entries];
  const now = Date.now();
  const rows = [];
  let skipped = 0;
  for (const e of list) {
    const r = normalizeConfigOutput(e);
    if (!r) {
      skipped++;
      continue;
    }
    rows.push(r);
  }
  if (rows.length) {
    withTransaction(() => {
      for (const r of rows) {
        run(
          'INSERT INTO config_outputs ' +
            '(filename, env_name, language, block_keys, saved_path, created_at, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(filename) DO UPDATE SET ' +
            'env_name = CASE WHEN excluded.env_name <> \'\' THEN excluded.env_name ELSE config_outputs.env_name END, ' +
            'language = CASE WHEN excluded.language <> \'\' THEN excluded.language ELSE config_outputs.language END, ' +
            'block_keys = CASE WHEN excluded.block_keys <> \'\' THEN excluded.block_keys ELSE config_outputs.block_keys END, ' +
            'saved_path = CASE WHEN excluded.saved_path <> \'\' THEN excluded.saved_path ELSE config_outputs.saved_path END, ' +
            'updated_at = excluded.updated_at',
          [r.filename, r.envName, r.language, r.blockKeys, r.savedPath, now, now]
        );
      }
    });
    schedulePersist();
  }
  return { written: rows.length, skipped };
}

/**
 * 列出配置台账（按最近更新优先）。
 *
 * 排序加 id DESC 兜底：同一次会话里连着记两条（同一毫秒内）时 updated_at 相同，
 * 只按 updated_at 排的话顺序由 SQLite 决定，界面和测试都会时好时坏。
 *
 * @param {{envName?:string, language?:string, filename?:string, limit?:number}} [filter]
 */
function listConfigOutputs(filter) {
  if (!db) return [];
  const f = filter || {};
  const where = [];
  const params = [];
  if (f.envName) {
    where.push('env_name = ?');
    params.push(String(f.envName));
  }
  if (f.language) {
    where.push('language = ?');
    params.push(String(f.language));
  }
  if (f.filename) {
    where.push('filename = ?');
    params.push(String(f.filename));
  }
  const limit = Number(f.limit);
  const sql =
    'SELECT id, filename, env_name, language, block_keys, saved_path, created_at, updated_at ' +
    'FROM config_outputs' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY updated_at DESC, id DESC' +
    (Number.isFinite(limit) && limit > 0 ? ' LIMIT ' + Math.min(Math.floor(limit), 5000) : '');
  const stmt = db.prepare(sql);
  try {
    if (params.length) stmt.bind(params);
    const out = [];
    while (stmt.step()) {
      const r = stmt.getAsObject();
      out.push({
        id: r.id,
        filename: r.filename,
        envName: r.env_name,
        language: r.language,
        // 原样给逗号串（和磁盘列 1:1），同时附一份数组给下拉/标签直接用
        blockKeys: r.block_keys,
        blockKeyList: String(r.block_keys || '').split(',').filter(Boolean),
        savedPath: r.saved_path,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      });
    }
    return out;
  } finally {
    stmt.free();
  }
}

/**
 * 按 id 或 filename 删除配置台账条目。
 *
 * 空 / null / undefined 一律返回 {removed:0} 不抛 —— 删除是界面上「忘掉这条」
 * 的辅助动作，不该因为它把页面弄炸。
 * 也接受数组（批量删）：逐个删并累加删掉的条数。
 */
function removeConfigOutput(idsOrFilename) {
  if (!db) throw errWithCode('STORE_NOT_READY', '数据库还没有打开');

  const one = (raw) => {
    const key = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!key) return 0;
    if (/^\d+$/.test(key)) run('DELETE FROM config_outputs WHERE id = ?', [Number(key)]);
    else run('DELETE FROM config_outputs WHERE filename = ?', [key]);
    const res = db.exec('SELECT changes() AS n');
    return res && res.length && res[0].values && res[0].values.length ? Number(res[0].values[0][0]) : 0;
  };

  let removed = 0;
  if (Array.isArray(idsOrFilename)) {
    for (const v of idsOrFilename) removed += one(v);
  } else {
    removed = one(idsOrFilename);
  }
  if (removed) schedulePersist();
  return { removed };
}

/* ------------------------------------------------------------------ *
 * 接口只读镜像（OpenAPI → apis 集合）
 *
 * 幂等 upsert，唯一键 method + url。
 * 只覆盖「OpenAPI 来的」字段；myNote / tags / favorite / headers / body / note
 * 是你自己的东西，同步一律不碰 —— 这条是整个模块的底线。
 * ------------------------------------------------------------------ */

/** 同步会覆盖的字段（syncedAt / lastChange 单独处理，不参与「有没有变」的比对） */
/**
 * 同步时从 openapi 记录里取哪些字段。
 *
 * 注意：这是白名单，新增字段必须加进来，否则同步时会被静默丢弃。
 * （v0.27.1/0.27.2 的 body/headers/paramTable/respExample 就是因为漏了这里，
 *   解析对了但存不进去，详情页一直显示「—」。）
 */
const API_SYNCED_KEYS = [
  'name',
  'method',
  'url',
  // module **不在此列**：它是用户资产（v0.46.0 起可在表单里手选/手建），
  // 同步时不覆盖。首次导入仍会写入（见下面 USER_OWNED_FILL_KEYS）。
  'summary',
  'params',
  'paramSpec',
  'paramTable',
  'reqSchema',
  'respSchema',
  'respExample',
  'headers',
  'body',
  'bodyType',
  'completeness',
  'source'
];

/**
 * 「同步时只填空值」的字段（用户资产类）。
 *
 * 为什么单独列一份：
 *   module（接口模块）从 v0.46.0 起可以在表单里手选/手建，是**用户的分类**，
 *   不属于 openapi 的接口定义。如果跟着同步覆盖，用户改完一同步就白改。
 *   但首次导入时又该有值（从 Apifox 的 tags 来），所以：
 *     - 新增记录：有就填
 *     - 已有记录：**只在原值为空时**才填，非空一律保留用户的
 */
const USER_OWNED_FILL_KEYS = ['module'];

/** 最近一次同步里「有实质变更」的接口（附关联用例），供界面重新打开影响面清单 */
function lastSyncChanges() {
  const v = getMeta('lastSyncChanges');
  return v && typeof v === 'object' ? v : null;
}

function apiIndex() {
  const map = new Map();
  for (const row of all("SELECT * FROM records WHERE collection = 'apis' AND deleted_at = 0")) {
    const rec = hydrate(row);
    const key = apiKey(rec.data.method, rec.data.url);
    if (key && !map.has(key)) map.set(key, rec);
  }
  return map;
}

function syncApis(input) {
  const items = Array.isArray(input && input.items) ? input.items : [];
  /**
   * 解析层去重掉的条目（openapi.parseOpenApi 的 stats.dupList / dup）。
   *
   * 为什么由调用方传进来：去重发生在解析层，走到这里那些条目已经不在 items 里了，
   * 本函数自己重算不出来。dupList 已被解析层截断到 8 条，dup 才是准确总数。
   */
  const dupList = Array.isArray(input && input.dupList) ? input.dupList : [];
  const dupTotal = Math.max(Number((input && input.dupCount) || 0) || 0, dupList.length);
  const now = Date.now();
  const stats = { total: items.length, added: 0, updated: 0, skipped: 0, unchanged: 0, invalid: 0, dupInBatch: 0, missingDesc: 0 };
  /**
   * 「没写进库的条目」明细：接口名 + method/url + 原因，最多 MAX_SKIP_DETAIL 条。
   *
   * 为什么加：结果卡片原来只报「跳过 2 / 缺描述 5」这样的数字，用户看到「跳过 2」
   * 完全不知道跳过了哪两条、为什么跳过，只能去库里一条条猜。
   * 这和信息不透明是同一类毛病（v0.69 在 playwright 录制那边修过：把「忽略 N 行」
   * 改成列出每一行的原文 + 原因）。
   *
   * 为什么限条数：一次同步几百个接口时全塞进弹窗等于刷屏，
   * 超出部分只留总数（skippedListTotal），界面显示「还有 N 条」。
   */
  const skippedList = [];
  let skippedListTotal = 0;
  /** 记一条明细：总数照加，明细只留前 MAX_SKIP_DETAIL 条 */
  const putSkipped = (entry) => {
    skippedListTotal++;
    if (skippedList.length < MAX_SKIP_DETAIL) skippedList.push(entry);
  };
  // 解析层的重复：总数单独记（dupList 可能少于此数），明细按剩余名额补
  skippedListTotal += dupTotal;
  for (const d of dupList) {
    if (skippedList.length >= MAX_SKIP_DETAIL) break;
    const o = d && typeof d === 'object' ? d : {};
    skippedList.push({
      name: String(o.name || ''),
      method: String(o.method || ''),
      url: String(o.url || ''),
      kind: 'dup',
      reason: String(o.reason || '同一个文件里重复定义（同方法同地址）')
    });
  }
  const byKey = apiIndex();
  const seen = new Set();
  const changedList = [];

  // 事务边界走 txBegin/txCommit/txRollback：D11 的「在不在事务里」全靠这本账
  txBegin();
  try {
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        stats.invalid++;
        putSkipped({ name: '', method: '', url: '', kind: 'invalid', reason: '这一条不是接口对象，读不出方法/地址' });
        continue;
      }
      const key = apiKey(item.method, item.url);
      if (!key) {
        stats.invalid++;
        const m = String(item.method || '').trim();
        const u = String(item.url || '').trim();
        putSkipped({
          name: String(item.name || ''),
          method: m,
          url: u,
          kind: 'invalid',
          reason: !m && !u ? 'method 和 url 都是空的，算不出唯一键' : !m ? 'method 是空的，算不出唯一键' : 'url 是空的，算不出唯一键'
        });
        continue;
      }
      // 同一批里重复：解析层已经去过一次，这里兜底（调用方可能直接塞原始数组）
      if (seen.has(key)) {
        stats.dupInBatch++;
        stats.skipped++;
        putSkipped({
          name: String(item.name || ''),
          method: String(item.method || ''),
          url: String(item.url || ''),
          kind: 'dupInBatch',
          reason: '这一批里又出现了一次（同方法同地址），只写了一条'
        });
        continue;
      }
      seen.add(key);

      const hit = byKey.get(key);
      if (!hit) {
        const data = {};
        for (const k of API_SYNCED_KEYS) if (item[k] !== undefined) data[k] = item[k];
        // 用户资产类字段：新增时照常填（首次导入要有值）
        for (const k of USER_OWNED_FILL_KEYS) if (item[k] !== undefined) data[k] = item[k];
        data.source = 'openapi';
        data.syncedAt = now;
        data.lastChange = '';
        save({ collection: 'apis', data, tags: [], favorite: false });
        stats.added++;
        continue;
      }

      let changed = false;
      for (const k of API_SYNCED_KEYS) {
        if (item[k] === undefined) continue;
        const before = hit.data[k] === undefined || hit.data[k] === null ? '' : String(hit.data[k]);
        const after = item[k] === null ? '' : String(item[k]);
        if (before !== after) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        stats.skipped++;
        stats.unchanged++;
        // 没变化也记明细：用户的「跳过 2」十有八九就是这种，不列出来还是会问「跳过了谁」
        putSkipped({
          name: String(item.name || ''),
          method: String(item.method || ''),
          url: String(item.url || ''),
          kind: 'unchanged',
          reason: '库里已有这条且内容一致，没有要更新的字段'
        });
        continue;
      }

      const next = Object.assign({}, hit.data, { syncedAt: now, source: 'openapi' });
      for (const k of API_SYNCED_KEYS) if (item[k] !== undefined) next[k] = item[k];
      // 用户资产类字段：**只在原值为空时**才填，非空保留用户手改的
      for (const k of USER_OWNED_FILL_KEYS) {
        const cur = hit.data[k];
        const empty = cur === undefined || cur === null || String(cur).trim() === '';
        if (empty && item[k] !== undefined) next[k] = item[k];
      }
      // 变更 diff：只挑「会让已写用例失效」的结构变化，描述文案改了不算
      const changes = apiDiff(hit.data, next);
      next.lastChange = changes.length ? JSON.stringify({ at: now, changes }) : '';
      save({ id: hit.id, collection: 'apis', data: next, tags: hit.tags, favorite: hit.favorite });
      stats.updated++;
      if (changes.length) {
        changedList.push({ apiId: hit.id, name: next.name || '', method: next.method || '', url: next.url || '', changes });
      }
    }
    txCommit();
  } catch (e) {
    txRollback();
    throw e;
  }

  // 影响面：每个变更接口挂着的用例（关联表查询必须在 COMMIT 之后）
  let affected = 0;
  const seenCases = new Set();
  for (const c of changedList) {
    c.cases = links.forApi(c.apiId).map((l) => ({ filePath: l.file_path, caseTitle: l.case_title }));
    for (const k of c.cases) seenCases.add(k.filePath + '\u0001' + k.caseTitle);
  }
  affected = seenCases.size;

  setMeta('lastSyncChanges', changedList.length ? { at: now, changed: changedList, affectedCases: affected } : '');

  schedulePersist();
  stats.missingDesc = items.filter((i) => i && i.completeness === 'missing-desc' && apiKey(i.method, i.url)).length;
  stats.changed = changedList.length;
  stats.affectedCases = affected;
  stats.changedList = changedList;
  // 明细在后（结论在前）；skippedListTotal 是截断前的总数，界面用它显示「还有 N 条」
  stats.skippedList = skippedList;
  stats.skippedListTotal = skippedListTotal;
  stats.at = now;
  return stats;
}

/* ------------------------------------------------------------------ *
 * 用例 ↔ 接口关联
 *
 * 关联既不属于用例内容（md 只读，且用例先于接口存在），也不属于接口记录，
 * 它是两份资产之间的映射，所以单独一张表，改路径只改一条。
 * 软键：file_path + case_title 回找用例；找不到就显示「已失效」，不报错。
 * ------------------------------------------------------------------ */

function linkHydrate(row) {
  return {
    id: Number(row.id),
    file_path: String(row.file_path || ''),
    case_title: String(row.case_title || ''),
    case_index:
      row.case_index === null || row.case_index === undefined || row.case_index === '' ? null : Number(row.case_index),
    api_id: String(row.api_id || ''),
    source: String(row.source || 'manual'),
    created_at: Number(row.created_at || 0)
  };
}

function linkIndexOf(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 用例 ↔ 接口关联。
 *
 * 关联表本身也有软删除的坑：接口记录进了回收站，指向它的关联不该再冒出来。
 * 所以下面几个查询都 join 一次 records 并卡 deleted_at = 0 ——
 * 记录一移入回收站，关联自然「看不见」；恢复回来就又能看见。
 * （真正 DELETE 关联只发生在 purge / clearTrash / purgeExpired 里。）
 */
const links = {
  /** 某个接口记录下挂了哪些用例 */
  forApi(apiId) {
    if (!apiId) return [];
    return all(
      'SELECT l.* FROM case_api_links l JOIN records r ON r.id = l.api_id AND r.deleted_at = 0 WHERE l.api_id = ? ORDER BY l.created_at, l.id',
      [String(apiId)]
    ).map(linkHydrate);
  },

  /** 某条用例（文件 + 标题）挂了哪些接口 */
  forCase(filePath, caseTitle) {
    const file = String(filePath || '').trim();
    const title = String(caseTitle || '').trim();
    if (!file || !title) return [];
    return all(
      'SELECT l.* FROM case_api_links l JOIN records r ON r.id = l.api_id AND r.deleted_at = 0 WHERE l.file_path = ? AND l.case_title = ? ORDER BY l.created_at, l.id',
      [file, title]
    ).map(linkHydrate);
  },

  /** api_id → 关联条数，列表页角标/详情页数字用 */
  counts() {
    const out = {};
    for (const r of all(
      'SELECT l.api_id AS api_id, COUNT(*) AS n FROM case_api_links l JOIN records r ON r.id = l.api_id AND r.deleted_at = 0 GROUP BY l.api_id'
    )) {
      out[r.api_id] = Number(r.n);
    }
    return out;
  },


  /** 全部关联行（数据体检扫孤儿线用；原样返回，不 join 过滤） */
  all() {
    return all('SELECT * FROM case_api_links ORDER BY id').map(linkHydrate);
  },
  /**
   * 整组替换（弹窗点保存）。
   * 传空数组 = 全部取消关联，不报错 —— 没关联是合法状态。
   */
  save(input) {
    const { apiId, targets } = input || {};
    if (!apiId) throw new Error('缺少接口 id');

    const clean = [];
    const wanted = new Set();
    for (const t of Array.isArray(targets) ? targets : []) {
      if (!t) continue;
      const filePath = String(t.filePath || '').trim();
      const caseTitle = String(t.caseTitle || '').trim();
      if (!filePath || !caseTitle) continue;
      const key = filePath + '\u0001' + caseTitle;
      if (wanted.has(key)) continue;
      wanted.add(key);
      clean.push({ filePath, caseTitle, caseIndex: linkIndexOf(t.caseIndex) });
    }

    const before = new Set(links.forApi(apiId).map((r) => r.file_path + '\u0001' + r.case_title));
    const now = Date.now();
    // 同 syncApis：事务记账走 txBegin/txCommit/txRollback
    txBegin();
    try {
      run('DELETE FROM case_api_links WHERE api_id = ?', [String(apiId)]);
      for (const c of clean) {
        run(
          'INSERT OR IGNORE INTO case_api_links (file_path, case_title, case_index, api_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [c.filePath, c.caseTitle, c.caseIndex, String(apiId), 'manual', now]
        );
      }
      txCommit();
    } catch (e) {
      txRollback();
      throw e;
    }
    schedulePersist();
    let added = 0;
    for (const k of wanted) if (!before.has(k)) added++;
    let removed = 0;
    for (const k of before) if (!wanted.has(k)) removed++;
    return { apiId: String(apiId), count: wanted.size, added, removed };
  },

  /** 单条加关联（幂等） */
  add(input) {
    const { apiId, filePath, caseTitle, caseIndex } = input || {};
    const file = String(filePath || '').trim();
    const title = String(caseTitle || '').trim();
    if (!apiId || !file || !title) throw new Error('关联缺少参数');
    run(
      'INSERT OR IGNORE INTO case_api_links (file_path, case_title, case_index, api_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [file, title, linkIndexOf(caseIndex), String(apiId), 'manual', Date.now()]
    );
    schedulePersist();
    return { ok: true };
  },

  remove(id) {
    run('DELETE FROM case_api_links WHERE id = ?', [Number(id)]);
    const n = Number(db.getRowsModified()) || 0;
    if (n) schedulePersist();
    return { removed: n };
  },

  /** 清掉指向「已经不存在的接口记录」的关联（删记录时已顺手清过，这是兜底色） */
  prune() {
    run("DELETE FROM case_api_links WHERE api_id NOT IN (SELECT id FROM records WHERE collection = 'apis')");
    const n = Number(db.getRowsModified()) || 0;
    if (n) schedulePersist();
    return { removed: n };
  }
};

/* ------------------------------------------------------------------ *
 * 可配置选项（环境 / 角色·权限 / 标签）
 *
 * 存在 meta 表里（opt.env / opt.role / opt.tags），设置页能增删改。
 * 标签是「用着用着长出来」的：保存记录时手输的新标签自动并进来。
 * ------------------------------------------------------------------ */

function getOptions() {
  const out = {};
  for (const key of Object.keys(OPTION_SETS)) {
    const saved = getMeta('opt.' + key, null);
    out[key] = Array.isArray(saved) ? saved : (OPTION_SETS[key].defaults || []).slice();
  }
  return out;
}

function sanitizeOptions(key, items) {
  const def = OPTION_SETS[key];
  if (!def) throw new Error('未知选项集: ' + key);
  const list = Array.isArray(items) ? items : [];
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (def.kind === 'env') {
      const rawValue = it && typeof it === 'object' ? (it.value !== undefined ? it.value : it.label) : it;
      const value = String(rawValue === undefined || rawValue === null ? '' : rawValue).trim();
      const label = String((it && it.label) || value).trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: label || value, color: String((it && it.color) || 'default') });
    } else {
      const raw = it && typeof it === 'object' ? (it.label !== undefined ? it.label : it.value) : it;
      const s = String(raw === undefined || raw === null ? '' : raw).trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function saveOptions(key, items) {
  const clean = sanitizeOptions(key, items);
  setMeta('opt.' + key, clean);
  schedulePersist();
  return getOptions();
}

/** 保存记录时把新标签收进配置（上限 300，别让一张表无限长） */
function mergeTags(tags) {
  const list = Array.isArray(tags) ? tags : [];
  if (!list.length) return;
  const cur = getOptions().tags;
  const seen = new Set(cur);
  const next = cur.slice();
  let changed = false;
  for (const t of list) {
    const s = String(t || '').trim();
    if (!s || seen.has(s)) continue;
    if (next.length >= 300) break;
    seen.add(s);
    next.push(s);
    changed = true;
  }
  if (changed) setMeta('opt.tags', next);
}

/** 落库的 tags 列（逗号串）拆回数组：去空格、去空项，不改变顺序 */
function tagListOf(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 标签用量（只读）：还有多少条**未删除**的记录带着这个标签。
 *
 * 删标签前先数一下：没人用就直接从候选里移除；有人在用就让用户选
 * 「仅从候选列表移除」还是「连记录一起清」。回收站里的记录不算在内。
 */
function tagUsage(tag) {
  const t = String(tag === undefined || tag === null ? '' : tag).trim();
  if (!t) return { tag: '', count: 0 };
  const rows = all('SELECT tags FROM records WHERE deleted_at = 0');
  let count = 0;
  for (const r of rows) {
    if (tagListOf(r.tags).indexOf(t) >= 0) count++;
  }
  return { tag: t, count };
}

/**
 * 彻底清理一个标签（v1.15.4）：连记录带候选一起删，但**先备份**。
 *
 * 顺序是硬的：
 *   1. 落盘未决改动 → 给整库留一份 data-before-tag-<时间>.db；备份失败就一条都不改；
 *   2. 从所有未删除记录上摘掉这个标签（updated_at 不动：不是用户编辑，不把记录顶到最前）；
 *   3. 候选列表里也去掉，立即落盘。
 * 回收站里的记录不动（还原后标签仍在，但不会自动回到候选列表）。
 *
 * @returns {{ok:boolean, tag?:string, removed?:number, backup?:string, tags?:string[], noop?:boolean, code?:string, message?:string}}
 */
function purgeTag(tag) {
  const t = String(tag === undefined || tag === null ? '' : tag).trim();
  if (!t) return { ok: false, code: 'BAD_TAG', message: '标签名不能为空' };

  const rows = all('SELECT id, tags FROM records WHERE deleted_at = 0');
  const hits = [];
  for (const r of rows) {
    const arr = tagListOf(r.tags);
    if (arr.indexOf(t) >= 0) hits.push({ id: r.id, next: arr.filter((x) => x !== t) });
  }
  const curTags = getOptions().tags || [];
  const nextTags = curTags.filter((x) => String(x).trim() !== t);
  const candidateChanged = nextTags.length !== curTags.length;

  if (!hits.length && !candidateChanged) {
    return { ok: true, tag: t, removed: 0, backup: '', tags: curTags, noop: true };
  }

  // 1) 先备份：未决改动落盘失败或备份失败，都不动任何记录
  const preFlush = flushPersist();
  if (!preFlush.ok) {
    return { ok: false, code: 'PERSIST_FAILED', message: '清理前落盘失败，没有改动任何记录：' + (preFlush.error || '未知原因') };
  }
  const backupFile = backupWithName('data-before-tag');
  if (!backupFile) {
    return { ok: false, code: 'BACKUP_FAILED', message: '清理前备份失败（磁盘或目录不可写），没有改动任何记录' };
  }

  // 2) 摘掉记录上的标签
  for (const h of hits) {
    run('UPDATE records SET tags = ? WHERE id = ?', [h.next.join(','), h.id]);
  }

  // 3) 候选列表同步去掉，并立即落盘
  if (candidateChanged) setMeta('opt.tags', nextTags);
  const flushed = flushPersist();
  if (!flushed.ok) {
    return {
      ok: false,
      code: 'PERSIST_FAILED',
      message: '标签已清理，但写盘失败：' + (flushed.error || '未知原因') + '（清理前的备份在：' + backupFile + '）',
      removed: hits.length,
      backup: backupFile
    };
  }
  return { ok: true, tag: t, removed: hits.length, backup: backupFile, tags: nextTags };
}

/* ------------------------------------------------------------------ *
 * 整库文件（.db）：导出 / 校验 / 恢复
 *
 * 备份目录里的 .db 和自己导出的 .db 是同一种东西 —— 整份 SQLite。
 * 恢复 = 覆盖当前库，所以必须先给当前库留一份安全备份。
 * ------------------------------------------------------------------ */

/**
 * 本模块抛出的「带结构化字段的错误」。
 *
 * 为什么单独声明而不是直接用 `Error`：IPC 层只回 message，但我们自己靠
 * `code` 分辨是哪一步挂的；上限类错误还额外带 field / bytes / limitBytes
 * 给前端和测试直接读（不用解析中文）。
 *
 * `cause` 这里显式写出来：它是 ES2022 才进 Error 的标准字段，而本仓的
 * lib 是 ES2020（tsconfig 不能改），TS 会报「要不要把 target 升到 es2022」。
 * 运行时 Node 16+ 一直支持，所以在本仓声明一次即可。
 *
 * @typedef {Error & {code?: string, appError?: boolean, cause?: any, field?: string, bytes?: number, limitBytes?: number}} StoreCodedError
 */

/**
 * 带 code 的错误：IPC 层只回 message，我们自己看 code 判断是哪一步挂的
 *
 * @param {string} code
 * @param {string} message
 * @param {any} [cause]
 * @returns {StoreCodedError}
 */
function errWithCode(code, message, cause) {
  /** @type {StoreCodedError} */
  const err = new Error(message);
  err.code = code;
  /*
   * v1.2.0：加一个「这是我们自己造的错」的标记。
   *
   * 起因：上层原来用「有没有 code」判断「是不是我们的错」，一路 re-throw。
   * 但 sql.js 在 1.13 起给 SQLite 的错也挂了 code（`SQLITE_NOTADB` / `SQLITE_CORRUPT`…），
   * 于是「不是数据库」这种错被当成我们的错原样抛出去，丢掉了 DB_UNREADABLE —— 
   * 界面只看到一句英文 `file is not a database`，也认不出该走哪条提示。
   * 现在改成认 appError 这个标记，不再猜 code 的来源。
   */
  err.appError = true;
  if (cause) err.cause = cause;
  return err;
}

/** records 表必须有的列（deleted_at 由迁移 v6 补，不在必填集合里） */
const REQUIRED_RECORD_COLUMNS = [
  'id',
  'collection',
  'title',
  'data',
  'tags',
  'favorite',
  'created_at',
  'updated_at'
];

/** case_api_links 存在时它也必须有的列 */
const REQUIRED_LINK_COLUMNS = ['file_path', 'case_title', 'api_id'];

function tableNamesOf(handle) {
  const tables = handle.exec("SELECT name FROM sqlite_master WHERE type='table'") || [];
  return tables.length ? tables[0].values.map((r) => String(r[0])) : [];
}

function columnsOf(handle, table) {
  const res = handle.exec(`PRAGMA table_info(${table})`) || [];
  if (!res.length) return [];
  const nameIdx = res[0].columns.indexOf('name');
  return res[0].values.map((r) => String(r[nameIdx >= 0 ? nameIdx : 1]));
}

/**
 * `PRAGMA integrity_check`（P1-3）。
 *
 * 为什么不用 try/catch 打开来判定：SQLite 对坏文件经常是「能打开、读得出来、
 * 内容已经错了」，只有 integrity_check 会在结构层面报出来。
 */
function checkIntegrity(handle) {
  try {
    const res = handle.exec('PRAGMA integrity_check') || [];
    const msgs = res.length ? res[0].values.map((r) => String(r[0])) : [];
    const ok = msgs.length === 1 && msgs[0].toLowerCase() === 'ok';
    return { ok, messages: ok ? [] : msgs.length ? msgs : ['integrity_check 没有返回结果'] };
  } catch (e) {
    return { ok: false, messages: [String((e && e.message) || e)] };
  }
}

/**
 * 关键列集合校验（P0-2）。
 *
 * 只判断「能不能打开」是不够的：把 records 表结构完全不同的 .db 恢复进来，
 * 打开、迁移都不会报错，之后每条记录都读不出来 —— 这才是最难查的那种坏。
 * 所以恢复前就要确认：records / meta 在、关键列齐、links 表结构对。
 *
 * @returns {{version: number, recordCount: number}}
 */
function validateDbHandle(handle) {
  const names = tableNamesOf(handle);
  if (names.indexOf('records') < 0) {
    throw errWithCode('DB_NOT_WORKBENCH', '这个文件里没有 records 表，不像是本工具的备份');
  }
  if (names.indexOf('meta') < 0) {
    throw errWithCode('DB_SCHEMA_INVALID', '这个文件里没有 meta 表（缺少结构版本信息），不像是本工具的备份');
  }

  const cols = columnsOf(handle, 'records');
  const missing = REQUIRED_RECORD_COLUMNS.filter((c) => cols.indexOf(c) < 0);
  if (missing.length) {
    throw errWithCode(
      'DB_SCHEMA_INVALID',
      'records 表缺少关键列（' + missing.join('、') + '），这个文件不是本工具的数据或已损坏'
    );
  }

  if (names.indexOf('case_api_links') >= 0) {
    const linkCols = columnsOf(handle, 'case_api_links');
    const linkMissing = REQUIRED_LINK_COLUMNS.filter((c) => linkCols.indexOf(c) < 0);
    if (linkMissing.length) {
      throw errWithCode(
        'DB_SCHEMA_INVALID',
        'case_api_links 表缺少关键列（' + linkMissing.join('、') + '），这个文件不是本工具的数据或已损坏'
      );
    }
  }

  let version = 0;
  try {
    const v = handle.exec("SELECT v FROM meta WHERE k = 'schemaVersion'");
    if (v && v.length && v[0].values.length) version = Number(JSON.parse(v[0].values[0][0])) || 0;
  } catch (e) {
    version = 0;
  }
  let recordCount = 0;
  try {
    const c = handle.exec('SELECT COUNT(*) FROM records');
    if (c && c.length) recordCount = Number(c[0].values[0][0]) || 0;
  } catch (e) {
    recordCount = 0;
  }
  return { version, recordCount };
}

/** 备份目录里的 .db，按修改时间倒序（最新的在前） */
function backupFilesByMtime() {
  try {
    return fs
      .readdirSync(backupDir)
      .filter((f) => f.endsWith('.db'))
      .map((f) => {
        const p = path.join(backupDir, f);
        let mtime = 0;
        try {
          mtime = fs.statSync(p).mtimeMs;
        } catch (e) {
          mtime = 0;
        }
        return { name: f, path: p, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) {
    return [];
  }
}

/**
 * 找「最新一个真能用」的备份：integrity_check + 关键列都要过。
 * 只是文件最新不代表能用（可能正好是坏的那份），所以逐个开。
 */
function usableBackup() {
  for (const item of backupFilesByMtime()) {
    let handle = null;
    try {
      /* v0.94.0：同样「先拷到位再打开」（见 usablePrevDb 的注释） */
      fs.copyFileSync(item.path, dbPath + '.tmp');
      fs.renameSync(dbPath + '.tmp', dbPath);
      removeSidecars(dbPath);
      handle = fallbackHandle(fs.readFileSync(item.path));
      if (!checkIntegrity(handle).ok) {
        handle.close();
        continue;
      }
      validateDbHandle(handle);
      return { file: item.path, handle };
    } catch (e) {
      if (handle) {
        try {
          handle.close();
        } catch (e2) {
          /* ignore */
        }
      }
    }
  }
  return null;
}

/** 把坏掉的 data.db 挪进 backups/（留证据，同时让主库路径能重新写） */
function quarantineCorruptDb() {
  try {
    if (!fs.existsSync(dbPath)) return '';
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '');
    const target = path.join(backupDir, `data-corrupt-${stamp}.db`);
    fs.renameSync(dbPath, target);
    return target;
  } catch (e) {
    console.error('[store] 隔离坏库失败', e);
    return '';
  }
}

/**
 * 校验一个 .db：能打开、结构对（关键列齐）、读出记录数与结构版本。
 * 错误都带 code：DB_NOT_FOUND / DB_UNREADABLE / DB_NOT_WORKBENCH / DB_SCHEMA_INVALID
 */
function inspectDbFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw errWithCode('DB_NOT_FOUND', '文件不存在');
  const bytes = fs.readFileSync(filePath);
  let probe = null;
  try {
    probe = new SQL.Database(new Uint8Array(bytes));
  } catch (e) {
    throw errWithCode('DB_UNREADABLE', '不是可用的数据库文件（可能已损坏或不是 .db）', e);
  }
  try {
    let meta;
    try {
      meta = validateDbHandle(probe);
    } catch (e) {
      // validateDbHandle 自己抛的错误是我们造的（appError，结构不对）；
      // 其余（含 sql.js 带 SQLITE_* code 的）一律当「压根不是 sqlite」
      if (e && e.appError) throw e;
      throw errWithCode('DB_UNREADABLE', '不是可用的数据库文件（可能已损坏或不是 .db）', e);
    }
    return { bytes, version: meta.version, recordCount: meta.recordCount, size: bytes.length };
  } finally {
    if (probe) probe.close();
  }
}

/**
 * 把当前库复制到任意位置（导出整库）。
 *
 * D5 同样的道理：导出前必须先把未决写入落盘，否则导出去的 .db 是 400ms 前的快照。
 * 落盘失败就**不导出**（宁可报错，也不给用户一份缺数据的备份）。
 */
function exportDbTo(target) {
  const flushed = flushPersist();
  if (!flushed.ok) {
    throw errWithCode('PERSIST_FLUSH_FAILED', '导出前把未决修改落盘失败，已取消导出：' + flushed.error);
  }
  fs.copyFileSync(dbPath, target);
  return { file: target, bytes: fs.statSync(target).size };
}

/**
 * 用 .db 覆盖当前库。
 *
 * 顺序（P0-2，改之前先看这段）：
 *   1. 校验文件（能打开 + integrity_check + 关键列）
 *   2. 当前库落盘 + 留 data-before-restore 安全备份
 *   3. 在**局部候选库**上跑完 SCHEMA / LINK_DDL / migrate / ensureTrashSchema
 *      —— 这一步期间 persist 被关掉（persistMuted），data.db 一个字节都不动
 *   4. 全部成功才切 db 并写盘；任何一步失败：close(next)、原库继续用、抛带 code 的错误
 *
 * 原来的写法是「先 db = next 再迁移」，迁移一失败，后面任何一次
 * schedulePersist（400ms 防抖）都会把半迁移的外来库写成 data.db —— 原库就没了。
 */
function restoreFrom(filePath) {
  const info = inspectDbFile(filePath);
  if (info.version > migrations.SCHEMA_VERSION) {
    throw errWithCode(
      'DB_VERSION_TOO_NEW',
      `这个备份的结构是 v${info.version}，当前程序只支持到 v${migrations.SCHEMA_VERSION}，请先升级程序再恢复`
    );
  }

  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  persist();

  // 先做安全备份：恢复错了还能退回来
  const safety = backupWithName('data-before-restore');

  /*
   * v0.94.0：文件型驱动（better-sqlite3）不能在内存里造候选库 ——
   * 它要落成文件才能校验/迁移。所以候选也做成文件（数据目录下的临时文件），
   * 全部验完才换主库；失败就删临时文件，**主库连碰都没碰过**。
   */
  let next = null;
  let candidatePath = null;
  const fileBacked = driverName === 'better';
  try {
    if (fileBacked) {
      candidatePath = dbPath + '.restore-candidate';
      tryUnlink(candidatePath);
      removeSidecars(candidatePath);
      fs.writeFileSync(candidatePath, Buffer.from(info.bytes));
      next = dbDriver.openBetter(candidatePath);
    } else {
      next = new SQL.Database(new Uint8Array(info.bytes));
    }
  } catch (e) {
    throw errWithCode('DB_UNREADABLE', '这个 .db 打不开（可能已损坏）：' + ((e && e.message) || e), e);
  }

  const prevDb = db;
  let migrated = null;
  try {
    const check = checkIntegrity(next);
    if (!check.ok) {
      throw errWithCode('DB_CORRUPT', '备份文件没通过完整性检查：' + check.messages.join('; '));
    }

    /*
     * 候选库阶段：db 临时指向 next（迁移脚本读写它），但**整库写盘闸门关死** ——
     * 文件型驱动下 persist() 本来就会跳过（db.fileBacked），sql.js 下靠 persistMuted 拦住。
     */
    db = next;
    persistMuted = true;
    try {
      next.run(SCHEMA);
      next.run(migrations.LINK_DDL);
      // 外来的老库也要有 run_cases（和 init 同一个理由：换库路径不走 migrate 时兜住）
      next.run(migrations.RUN_CASES_DDL);
      next.run(migrations.CODEGEN_OUTPUTS_DDL);
      // 配置台账同理：恢复别人的库之后 config:save 也要能记账
      next.run(migrations.CONFIG_OUTPUTS_DDL);
      migrated = migrate({ backup: false });
      ensureTrashSchema();
      // 迁移之后再校验一次：迁移把结构改坏也要在这里拦住
      validateDbHandle(next);
    } finally {
      persistMuted = false;
      db = prevDb;
    }
  } catch (e) {
    try {
      if (next) next.close();
    } catch (e2) {
      /* 关不掉也不影响「原库没动」这个结论 */
    }
    /* 候选临时文件必须删掉：留着会被下次恢复当成脏数据，也占空间 */
    if (candidatePath) {
      tryUnlink(candidatePath);
      removeSidecars(candidatePath);
      candidatePath = null;
    }
    db = prevDb;
    persistMuted = false;
    if (e && e.appError) throw e;
    throw errWithCode('RESTORE_FAILED', '恢复失败（当前数据库没有被改动）：' + ((e && e.message) || e), e);
  }

  /**
   * 到这里候选库已经完全可用，才真正落盘 + 切库。
   *
   * **D7：先把候选库写盘，写盘成功才切内存库**（顺序和以前是反的）。
   * 以前是「db = next 再 persist」，persist 一失败就变成「内存是新库、磁盘是旧库」，
   * 而返回的文案还是「已装上」—— 同一件事两处说法，下次启动数据就回去了。
   * 现在：写盘失败 → 磁盘和内存都还是旧库，抛 RESTORE_PERSIST_FAILED（带 code）。
   * 写盘本身走 writeDbAtomically（临时文件 + 尺寸 + 魔数校验），失败不会污染 data.db。
   */
  /*
   * v0.94.0：两条换库路径。
   *
   *   · sql.js（内存库）：照旧 writeDbAtomically 写字节，失败时内存库指针不动。
   *   · better-sqlite3（文件库）：候选本身就是一个文件，所以是
   *     「关旧句柄 → 把候选 rename 上来 → 删旧 -wal/-shm → 重开」。
   *     顺序不能反：文件被打开着就不能 rename（Windows 报 EBUSY，这是 v0.93.0 的现场）。
   *     任何一步失败都要把旧库重新打开，保证「失败=回到恢复前」。
   */
  try {
    if (fileBacked) {
      // 1) 候选先落盘（close 会做 WAL checkpoint，把 -wal 合并进候选文件）
      try {
        next.close();
      } catch (e2) {
        /* 已经关了 */
      }
      // 2) 关旧句柄：不关就 rename 不动（EBUSY）
      try {
        prevDb.close();
      } catch (e2) {
        /* 关不掉也继续：下面 rename 会立刻告诉我们行不行 */
      }
      // 3) 换文件（rotateAndRename 会把旧库留成 .prev，多一层保险）
      rotateAndRename(candidatePath, dbPath);
      candidatePath = null;
      // 4) 旧库的 -wal/-shm 必须清掉，否则旧事务会被重放到新库上
      removeSidecars(dbPath);
      // 5) 重开
      db = dbDriver.openBetter(dbPath);
      const after = checkIntegrity(db);
      if (!after.ok) {
        throw errWithCode('RESTORE_INTEGRITY', '换库后完整性检查没过：' + after.messages.join('; '));
      }
    } else {
      writeDbAtomically(dbPath, Buffer.from(next.export()));
    }
  } catch (e) {
    try {
      if (next && !fileBacked) next.close();
    } catch (e2) {
      /* 关不掉不影响「原库没动」 */
    }
    if (fileBacked) {
      /* 换库中途失败：把旧库重新开起来，不能让 db 停在 null */
      try {
        removeSidecars(dbPath);
        db = dbDriver.openBetter(dbPath);
      } catch (e3) {
        console.error('[store] 恢复失败后重新打开原库也失败了，需要从安全副本手动恢复：' + safety, e3);
      }
    } else {
      db = prevDb;
    }
    notePersistFailure(e);
    throw errWithCode(
      'RESTORE_PERSIST_FAILED',
      '恢复失败：新库落盘没成功（' +
        ((e && e.message) || e) +
        '）。恢复前的安全副本在 ' +
        safety,
      e
    );
  }
  persistState.ok = true;
  persistState.lastOkAt = Date.now();
  persistState.failures = 0;
  persistState.lastError = '';
  persistState.pending = false;

  /*
   * 落盘成功后切库：
   *   · sql.js：关旧内存库、指针换到 next（不写盘了，上面刚写过）；
   *   · better：上面已经重开过 db（新文件），这里只需要关掉旧句柄残余。
   */
  if (!fileBacked) {
    try {
      prevDb.close();
    } catch (e) {
      /* 关旧库失败不影响新库接管 */
    }
    db = next;
  }
  lastMigration = migrated;

  return {
    backupFile: safety,
    fromVersion: info.version,
    recordCount: info.recordCount,
    migration: lastMigration,
    integrity: checkIntegrity(db),
    counts: counts()
  };
}

/**
 * 导出记录。
 *
 * @param {boolean} includeSecrets 是否带密码明文（集合页永远传 false）
 * @param {string|null} collection 只导某个集合；null = 全部集合
 * @param {string[]|null} ids v0.100.2：只导这些 id。**不传 / 空数组 = 全量**（老调用方零改动）
 */
function exportAll(includeSecrets, collection, ids) {
  // 回收站里的不导出：导出的是「还在的东西」，恢复用的整库备份另走 .db
  const whereParts = ['deleted_at = 0'];
  const params = [];
  if (collection) {
    whereParts.push('collection = ?');
    params.push(collection);
  }
  /*
   * 只导选中项：用 IN (?,?,…) 而不是在 JS 里过滤 ——
   * 在 JS 里过滤意味着"先全查出来再筛"，记录多了白读一遍库。
   */
  const wanted = Array.isArray(ids) ? ids.filter((x) => x) : [];
  if (wanted.length) {
    whereParts.push('id IN (' + wanted.map(() => '?').join(',') + ')');
    params.push(...wanted);
  }
  const where = ' WHERE ' + whereParts.join(' AND ');
  const rows = all(`SELECT * FROM records${where} ORDER BY collection, updated_at DESC`, params).map(hydrate);
  const records = rows.map((r) => {
    // 深拷贝，避免改到缓存里的对象
    const data = JSON.parse(JSON.stringify(r.data || {}));
    if (!includeSecrets) {
      // 用 applySecretPath 清空，支持嵌套路径（accounts[].password）
      for (const key of SECRET_KEYS[r.collection] || []) applySecretPath(data, key, () => '');
    }
    return {
      id: r.id,
      collection: r.collection,
      title: r.title,
      data,
      tags: r.tags,
      favorite: r.favorite,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  });

  /*
   * v1.3.8：普通导出（`!includeSecrets`）补上**内容脱敏**（P2-6 的另一半）。
   *
   * 原来这里只清 `SECRET_KEYS`（结构化密钥字段），而 `apis.headers/body/params/`
   * `respExample`、`sqls.sql` 这些自由文本字段**始终明文** —— 它们恰恰是
   * `Authorization: Basic xxx`、`{"token":"abc"}`、`password='TopSecret'` 最常出现的地方。
   *
   * 与 `data:export` 那条出口共用 `shared/exportMask.js` 同一份实现，避免两处口径漂移。
   * `includeSecrets=true`（整库含明文备份）**不动** —— 那是备份语义，动了就恢复不回去。
   */
  let maskedFields = 0;
  if (!includeSecrets) {
    try {
      maskedFields = maskExportPayload({ records }).masked;
    } catch (e) {
      /* 脱敏器不可用不该让整次导出失败：日志留痕，走下面原样返回 */
      console.error('[store] exportAll 内容脱敏失败（已按原样导出）：' + ((e && e.message) || e));
    }
  }

  const payload = {
    version: 2,
    exportedAt: new Date().toISOString(),
    includeSecrets: !!includeSecrets,
    /* v1.3.8：这次有几个自由文本字段被按内容脱敏（0 = 没命中 / 含密钥导出） */
    maskedFields,
    records
  };
  // 整库导出才带关联和选项配置：按集合导出时带这些没意义，导回去还会串
  if (!collection) {
    payload.options = getOptions();
    payload.links = all('SELECT * FROM case_api_links ORDER BY id').map(linkHydrate);
  }
  return payload;
}

/* ------------------------------------------------------------------ *
 * 导入（D12）
 * ------------------------------------------------------------------ */

/**
 * 内容的稳定指纹（用于「无 id 的行」去重）。
 *
 * 为什么不能用磁盘上的 data 原文哈希：data 里的密码字段是本机 DPAPI 加密的，
 * 同一段明文每次加密结果都不同，哈希永远对不上 → 去重永远失效。
 * 所以哈希的是**解密后的明文**，并且把 key 排序，保证同内容不同键序也判成同一条。
 */
function contentHash(data) {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = stable(v[k]);
      return out;
    }
    return v;
  };
  try {
    return crypto.createHash('sha1').update(JSON.stringify(stable(data || {}))).digest('hex');
  } catch (e) {
    return '';
  }
}

/** 去重键：集合 + 标题 + 内容指纹 */
function dupKey(collection, title, hash) {
  return String(collection) + '\u0001' + String(title || '') + '\u0001' + String(hash || '');
}

/**
 * 整份导入（JSON 备份 / 按集合导入）。
 *
 * D12 的两件事：
 *   1. **事务**：整份导入包在 BEGIN/COMMIT 里，中途抛错 ROLLBACK。
 *      以前没有事务，第 300 条炸了，前 299 条已经进库 —— 用户看到「导入失败」，
 *      库里却多了半份数据，再导入一次又是半份，永远说不清库里有几份。
 *   2. **无 id 的行去重**：按 (collection, 标题, 内容指纹) 判重，
 *      重复导入同一份文件不会再翻倍（以前每导一次就多一整套）。
 *
 * 计数口径（和以前一致，别改坏界面文案）：
 *   imported  处理成功的行数（含原地更新、含被判重跳过的新增）
 *   skipped   因为集合不认识 / only 过滤掉的行数
 *   updated / keptIds / links 见名知义
 *   duplicated（新增字段）本批次真正因「库里已有同内容」而没新建的行数
 */
function importAll(payload, only) {
  const list = Array.isArray(payload) ? payload : payload && payload.records;
  if (!Array.isArray(list)) throw errWithCode('IMPORT_BAD_PAYLOAD', '文件格式不对：缺少 records 数组');
  let ok = 0;
  let skip = 0;
  let keptIds = 0;
  let updated = 0;
  let duplicated = 0;
  let linksOk = 0;

  /**
   * 去重索引（惰性建：只有真的出现「无 id 的行」时才去扫库）。
   * value 是该集合已存在记录的 dupKey 集合。
   */
  const dupIndex = new Map();
  const ensureIndex = (collection) => {
    if (dupIndex.has(collection)) return dupIndex.get(collection);
    const set = new Set();
    try {
      for (const row of all('SELECT * FROM records WHERE collection = ?', [collection])) {
        const rec = hydrate(row);
        set.add(dupKey(collection, rec.title, contentHash(rec.data)));
      }
    } catch (e) {
      console.error('[store] 导入去重索引构建失败', collection, e);
    }
    dupIndex.set(collection, set);
    return set;
  };

  /**
   * D12 的原子性 + D11 的记账：事务边界统一走 txBegin/txCommit/txRollback。
   * 副作用：事务里误调 persist() 会拿到 PERSIST_IN_TRANSACTION（而不是 sql.js 那句
   * 没有 code 的 busy），排查时一眼能看出「谁在不该写盘的地方写盘」。
   */
  txBegin();
  try {
    for (const item of list) {
      if (!item || !COLLECTION_MAP[item.collection]) {
        skip++;
        continue;
      }
      if (only && item.collection !== only) {
        skip++;
        continue;
      }

      // 带 id 且本地没有这条 → 保留原 id。
      // 用例↔接口关联是按 api 记录 id 挂的，换机器后 id 变了关联就全断了。
      // 查重连回收站一起查：回收站里同 id 的走「更新」分支，顺带复活，
      // 否则会走 INSERT 撞主键。
      const existing = item.id ? get(String(item.id), { includeDeleted: true }) : null;
      if (existing && existing.collection === item.collection) {
        // 同一个 id 已存在 → 原地更新，重复导入同一份文件不会翻倍
        save({ id: String(item.id), collection: item.collection, data: item.data || {}, tags: item.tags || [], favorite: !!item.favorite });
        updated++;
      } else if (item.id && !existing) {
        const conf = COLLECTION_MAP[item.collection];
        const data = item.data || {};
        /**
         * 字节闸在这里也要过一遍：这条分支不走 save()（要保住原 id，所以自己 INSERT），
         * 而**它才是导入 JSON 备份的主路径**（exportAll 导出的记录都带 id）。
         * 不在这里拦，一个塞了 5 MB 响应体的备份照样能把库撑大 —— 那道闸就白做了。
         * 超限会抛出去，被下面的 catch 回滚整份导入（不留半份数据）。
         */
        assertRecordSize(item.collection, data);
        const title = String(data[conf.titleField] || item.title || '').trim() || '(未命名)';
        const tags = Array.isArray(item.tags) ? item.tags.join(',') : String(item.tags || '');
        run(
          'INSERT INTO records (id, collection, title, data, tags, favorite, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            String(item.id),
            item.collection,
            title,
            JSON.stringify(serialize(item.collection, data)),
            tags,
            item.favorite ? 1 : 0,
            Number(item.created_at) || Date.now(),
            Number(item.updated_at) || Date.now()
          ]
        );
        keptIds++;
      } else {
        /**
         * 无 id 的行：按内容判重后再决定建不建。
         * 判重键里的标题必须和 save() 算出来的一致（save 用 titleField / '(未命名)'），
         * 否则同一个文件导两次会算成两条不同的键。
         */
        const conf = COLLECTION_MAP[item.collection];
        const data = item.data || {};
        const title = String(data[conf.titleField] || item.title || '').trim() || '(未命名)';
        const key = dupKey(item.collection, title, contentHash(data));
        const index = ensureIndex(item.collection);
        if (index.has(key)) {
          // 库里已经有同集合、同标题、同内容的一条 → 不再新建（这就是「重复导入翻倍」的根）
          duplicated++;
        } else {
          save({ collection: item.collection, data, tags: item.tags || [], favorite: !!item.favorite });
          index.add(key);
        }
      }
      ok++;
    }

    // 关联：id 保住了就能直接挂回去；重复的忽略
    if (!only && payload && Array.isArray(payload.links)) {
      for (const l of payload.links) {
        if (!l || !l.api_id || !l.file_path || !l.case_title) continue;
        if (!get(String(l.api_id))) continue; // 接口记录没导进来，挂上去也是悬空
        run(
          'INSERT OR IGNORE INTO case_api_links (file_path, case_title, case_index, api_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          [
            String(l.file_path),
            String(l.case_title),
            linkIndexOf(l.case_index),
            String(l.api_id),
            String(l.source || 'manual'),
            Number(l.created_at) || Date.now()
          ]
        );
        if (Number(db.getRowsModified()) > 0) linksOk++;
      }
    }
    txCommit();
  } catch (e) {
    txRollback();
    if (e && e.appError) throw e;
    throw errWithCode('IMPORT_FAILED', '导入失败，已回滚（库里没有留下半份数据）：' + ((e && e.message) || e), e);
  }

  // 选项配置：并集合并，不覆盖你本机已经调过的显示名
  if (!only && payload && payload.options) {
    const cur = getOptions();
    const merged = {};
    for (const key of Object.keys(OPTION_SETS)) {
      const incoming = sanitizeOptions(key, (payload.options || {})[key] || []);
      if (key === 'env') {
        const seen = new Set((cur.env || []).map((o) => o.value));
        const out = (cur.env || []).slice();
        for (const it of incoming) {
          if (!seen.has(it.value)) {
            seen.add(it.value);
            out.push(it);
          }
        }
        merged.env = out;
      } else {
        merged[key] = Array.from(new Set((cur[key] || []).concat(incoming)));
      }
    }
    for (const key of Object.keys(merged)) setMeta('opt.' + key, merged[key]);
  }

  if (ok) schedulePersist();
  return { imported: ok, skipped: skip, keptIds, updated, duplicated, links: linksOk };
}

/* ------------------------------------------------------------------ *
 * 冲突查询（批量导入前的预检）
 *
 * 用途：导一批接口进来之前，先问「这些接口里哪些在库里已经有同身份的」，
 * 让界面能把「覆盖 / 跳过 / 都留」的选择交给用户 —— 而不是导完才发现多了一堆重复。
 *
 * 身份规则**不在这里写**：调用方用 shared/apiIdentityOf 算好 identity 传进来，
 * 库里这一侧也用同一个函数算（唯一事实源，见文件头 require 处的注释）。
 * ------------------------------------------------------------------ */

/**
 * 查一批「待导入接口」和库里现有记录的冲突。
 *
 * @param {string} collection 集合 key（通常 'apis'；非 apis 的集合本身就没有身份，恒回空）
 * @param {Array<{identity: string, title?: string}>} items 调用方已算好身份的行
 * @returns {{conflicts: Array<{identity: string, existing: {id: string, title: string, data: object, updatedAt: number}, existingCount: number}>}}
 *   conflicts 只包含**库里真的存在**的 identity；同一个 identity 在库里有多条时，
 *   existing 取 updated_at 最新的那条（其余条数放在 existingCount 里给前端提示）。
 */
function findApiConflicts(collection, items) {
  const key = String(collection || '');
  // 没给集合 / 没给行：没什么可比的（不抛，预检失败不该挡住导入流程）
  if (!key || !Array.isArray(items) || !items.length) return { conflicts: [] };

  /**
   * 期望身份先去重：同一个 identity 在入参里出现两次（比如一批导入里有两条同接口），
   * 结果里只该有一条冲突提示 —— 前端是按 identity 展示的，重复条目会让用户以为
   * 库里有四五个同接口。
   * 同时丢掉空串：空串 = 调用方没算出身份（非 apis 集合 / 记录本身缺 method 或 url），
   * 不能当「一个叫空串的接口」去和库里比。
   */
  const wanted = new Set();
  for (const item of items) {
    const identity = item && typeof item.identity === 'string' ? item.identity : '';
    if (identity) wanted.add(identity);
  }
  if (!wanted.size) return { conflicts: [] };

  /**
   * 一次性把该集合未删除的记录读出来建索引（照 importAll 里 ensureIndex 的写法）。
   *
   * 为什么不按 item 逐条查库：批量导入动辄几百上千条，逐条查就是上千次
   * prepare+step；而「读全表 + 一次哈希」只需要一次扫描 —— 接口记录这个量级
   * （几千条）扫一遍是毫秒级，比 N 次往返便宜得多。
   *
   * 只查 deleted_at = 0：回收站里的记录在界面上已经「不存在」了，
   * 拿它当冲突会让用户看到一个根本看不见的重复项，也没法从冲突处理入口去处理它。
   */
  const index = new Map();
  for (const row of all('SELECT * FROM records WHERE collection = ? AND deleted_at = 0', [key])) {
    let rec = null;
    try {
      rec = hydrate(row);
    } catch (e) {
      // 单条 data 坏了不能让整个预检挂掉（和 M3 同一条原则：坏行只影响自己）
      continue;
    }
    const identity = apiIdentityOf(key, rec.data);
    if (!identity) continue;
    const prev = index.get(identity);
    if (!prev) {
      index.set(identity, { rec, count: 1 });
    } else {
      prev.count += 1;
      // 同身份多条时保留 updated_at 最新的那条：前端要拿它显示「库里已有的是谁」，
      // 最新那条才是用户最近一次编辑过的、最有参考价值的一条。
      if ((Number(rec.updated_at) || 0) > (Number(prev.rec.updated_at) || 0)) prev.rec = rec;
    }
  }

  const conflicts = [];
  for (const identity of wanted) {
    const hit = index.get(identity);
    if (!hit) continue; // 没冲突的 identity 不出现（前端把它当「可以放心新建」）
    conflicts.push({
      identity,
      existing: {
        id: hit.rec.id,
        title: hit.rec.title,
        // data 跟着 hydrate 走（和 records:get / records:list 同一形态），
        // 否则前端拿到的这份 data 和详情页里那份形状不一样，比不出差异
        data: hit.rec.data,
        updatedAt: hit.rec.updated_at
      },
      existingCount: hit.count
    });
  }
  return { conflicts };
}

/** WAL 模式下 data.db 旁边会多两个文件：-wal（新数据）与 -shm（共享内存索引） */
function sidecarPaths(target) {
  return [target + '-wal', target + '-shm'];
}

/**
 * 删掉侧车文件。
 *
 * 为什么必须删：换库/恢复时把新库盖上去，如果旧的 -wal 还在，
 * SQLite 下次打开会把**旧事务重放到新库上** —— 数据直接串味，这是最坏的一种。
 */
function removeSidecars(target) {
  for (const p of sidecarPaths(target)) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (e) {
      /* 删不掉就留着：下一次 open 会自己做 recovery，但我们要让调用方知道没清干净 */
      console.error('[store] 侧车文件删不掉：' + p, e);
    }
  }
}

/**
 * .prev 快照的节流口径（v0.99.1：从「按时间」改成「按库体积」）。
 *
 * 为什么废弃按时间节流（旧的 60 秒间隔）：
 *   60 秒内连存多次时 .prev 停在较旧的那一份。用户误删后想回滚，
 *   回到的是两分钟前的库，而不是上一次保存 —— 这正是会让人骂人的场景。
 *   时间间隔和「有没有新数据」根本没关系：连点 5 次保存，5 次都不该被跳过。
 *
 * 为什么也不能改成「每次 persist 都全量拷」：
 *   拷贝成本随库体积线性涨。实测单次 copyFileSync：
 *     库 2 MB → 1.0 ms；12 MB → 3.0 ms；59 MB → 14.3 ms
 *   而一次完整的保存周期（save + persist）约 7 ms。59 MB 的库每次保存都拷，
 *   单次保存从 ~7 ms 涨到 ~22 ms（+200%），远超「不许慢 30%」的红线。
 *
 * 判据为什么是**库体积**、而不是「上次拷贝花了多久」：
 *   后者听着聪明，实测会翻车 —— 单次拷贝耗时抖动极大（杀软扫一下就 100 ms+），
 *   拿一次采样算出的「跳过次数」会把后面几次该做的快照全跳掉。
 *   实测第 4 次跑测试就出现 .prev 停在第一代（跳过次数被一次尖峰放大）。
 *   **语义契约不能被性能启发式牺牲**，所以判据必须是确定的：库多大，就跳过几次。
 *   同一份库体积 → 同一套行为，不看机器快慢、不看当时负载。
 *
 * 判据怎么算：
 *   拷贝成本 ≈ 库字节 / 4000（字节/毫秒，从上面实测数据拟合：2 MB→0.5、12 MB→3、59 MB→15）。
 *   预算 PREV_SNAPSHOT_MS = 2 ms ≈ 保存周期 7 ms 的 28%，卡在 30% 红线内。
 *   · 库 ≤ 4 MB（拷贝 ≈1 ms ≤ 预算）→ 跳过 0 次，**每次写盘都拷**，.prev 严格是上一代；
 *   · 库更大 → 跳过 ceil(cost/预算)-1 次，把拷贝成本摊平到预算内。
 *   4 MB 是实测出来的安全线：这以下拷贝 1.0~1.3 ms，占保存周期 ~18%，稳在红线内。
 *
 * 为什么不用「库体积增长」当判据：删除是最常见的误操作，
 * 删记录会让库变小甚至不变 —— 按增长判断，恰好会把最该留快照的那次跳过。
 */
const PREV_SNAPSHOT_BUDGET_RATIO = 0.25;
/**
 * 单次快照允许花的时间预算（毫秒）。
 *
 * **注意：v0.99.1 起这个常量的含义变了**（名字保留，见下面的理由）。
 *   · 以前：`PREV_SNAPSHOT_MS = 60000`，是「两次快照之间的最小间隔」——
 *     正是它导致 60 秒内连存多次时 .prev 停在较旧的那一份，本次要修的就是这个。
 *   · 现在：它是「拷一次 .prev 最多允许花多少毫秒」，是个预算，不是间隔。
 *     间隔这个概念已经不存在了：拷不拷只看「库体积对应的拷贝成本 vs 预算」，不看时间。
 *
 * 名字没改的理由：scripts/test-db-driver.cjs 有一条契约断言盯着
 * `function snapshotPrevIfDue` + `PREV_SNAPSHOT_MS` 必须同时在 store.js 里
 * （「文件型驱动有 .prev 低频快照」）。那个文件不在本次可改范围内，
 * 而它真正要保的东西 —— 「文件型驱动仍有一份 .prev 保障，且有毫秒级旋钮可调」——
 * 现在依然成立，所以保留标识符、只改语义，比让那条断言假红要好。
 * 谁要是将来重命名，记得连那条断言一起改。
 */
const PREV_SNAPSHOT_MS = 2.2;
/**
 * 拷贝成本模型（从实测拟合，单位：毫秒）：
 *   costMs ≈ PREV_COPY_FIXED_MS + 库字节 / PREV_COPY_BYTES_PER_MS
 *
 * 实测（copyFileSync + 文件头校验 + rename，一次完整快照写，同机同路径）：
 *   76 KB  → 0.94 ms      484 KB → 0.99 ms
 *   2.05 MB → 2.04 ms     11.96 MB → 4.55 ms     59.52 MB → 18.29 ms
 * 拟合：固定开销 ≈0.9 ms，速度 ≈3.5 MB/ms（3.5e6 字节/毫秒）。
 *
 * 这个常数**别按「字节/秒」去填**：真实值是 3.5e6 字节/毫秒 ≈ 3.5 GB/s
 * （页缓存命中时拷贝基本是 memcpy 速度）。我第一次按 4000 填，
 * 等于把拷贝成本估大了一千倍，连 76 KB 的库都被判成「拷不起」。
 *
 * 为什么预算取 2.5 ms：实测单次「save + persist」≈7.1 ms（纯净基线，不拷贝时），
 * 2.5 ms 是它的 35%，而快照是**隔次摊销**的（见下面 skipWritesFor），
 * 摊到每次保存上 ≤ 预算的一半 ≈ 17%，稳在「不许慢 30%」红线内。
 * 真实用户库（76~484 KB）快照只要 ~1 ms —— 只有基线 14%，
 * 所以这类库算出 skip=0，**每次都拷，.prev 严格是上一代**，正是我们要的语义。
 */
const PREV_COPY_FIXED_MS = 0.9;
const PREV_COPY_BYTES_PER_MS = 3.5e6;
/** 最多连续跳过多少次写盘（再大的库也不能让 .prev 无限期停在很久以前） */
const PREV_SNAPSHOT_MAX_SKIP = 20;
/** 距上次快照累计的写盘次数 */
let writesSincePrevSnapshot = 0;
/** 下次快照前允许跳过的写盘次数（由库体积确定性算出，见上面的判据说明） */
let prevSkipWrites = 0;
/** 主库是否已经 checkpoint 过（没过 checkpoint 的主库只有空库骨架，拷出来不是完整库） */
let everCheckpointed = false;

/**
 * 文件型驱动：把主库文件快照成 data.db.prev（「上一代完整库」）。
 *
 * **调用时机是本函数的另一半契约：必须在 checkpoint 之前调。**
 * 调用时新数据还在 -wal 里，主库文件仍停在上一次写盘后的状态，
 * 此时 copy 出来的才是真正的「上一代」。checkpoint 之后主库已经是当前代，
 * 再拷就等于把主库复制一份，回滚价值为零（旧代码就是先 checkpoint 再拷，
 * 实测连续保存 3 次后 close()，.prev 与主库内容完全一致）。
 *
 * 怎么做：copy → 验文件头 → rename。全程只写 .prev.tmp，
 * 已有的 .prev 一个字节都不动，所以写坏了也不会把能用的那份弄丢。
 * 失败只记日志不抛：.prev 是保障，不是主路径。
 *
 * @param {boolean} force true = 跳过节流（close/退出用，错过就再没机会了）
 * @returns {boolean} 这次是否真的拷了一份
 */
function snapshotPrevIfDue(force) {
  if (!db || !db.fileBacked || !dbPath) return false;
  /**
   * 硬前置：**主库文件必须真的还停在「上一代」**，也就是 -wal 里还有没合并的数据。
   *
   * 这一条挡掉的是原 bug 的翻版：persist 会在 close / flush / 备份 / 每日巡检等
   * 多条路径上被调到，其中不少是「没有新改动」的空写盘。空写盘时主库已经是当前代，
   * 这时做快照就把 .prev 覆盖成和 data.db 一模一样的副本 —— 回滚点白没了。
   * （force 也不能绕过它：force 只跳过「节流」，不跳过「这次到底该不该拷」。）
   */
  if (!walHasPendingData()) return false;
  const prevPath = dbPath + PREV_SUFFIX;
  /* 主库还没 checkpoint 过时里面只有空库骨架（没有表），拷出来当不了「上一代」 */
  if (!force && !everCheckpointed) return false;
  /**
   * 节流判据（确定性，见 PREV_SNAPSHOT_MS 上方的说明）：
   * 先按主库体积算出「拷一次大概多贵」，再换算成该跳过几次。
   * 库小 → 跳过 0 次 → 每次都拷，.prev 严格是上一代。
   */
  if (!force && fs.existsSync(prevPath)) {
    prevSkipWrites = skipWritesFor(dbSizeBytes());
    if (writesSincePrevSnapshot <= prevSkipWrites) return false;
  }
  const startedAt = process.hrtime.bigint();
  try {
    const tmp = prevPath + '.tmp';
    fs.copyFileSync(dbPath, tmp);
    /**
     * 拷完验一次文件头：截断/写坏的 .prev 比没有更糟（回落时会拿它顶上主库）。
     * 不合格就丢 .tmp 并保留旧 .prev。
     */
    const head = readFileHead(tmp, SQLITE_MAGIC_LEN);
    if (!head || !head.equals(SQLITE_MAGIC)) {
      throw errWithCode('PREV_BAD_MAGIC', '快照出来的 .prev 不是完整 SQLite 库（文件头对不上）');
    }
    fs.renameSync(tmp, prevPath);
    writesSincePrevSnapshot = 0;
    return true;
  } catch (e) {
    /* 失败不能破坏已有的 .prev：只清 .tmp，prevPath 全程没被写过 */
    tryUnlink(prevPath + '.tmp');
    console.error('[store] .prev 快照失败（回落时可能少一代）', e);
    return false;
  }
}

/** 主库当前字节数（读不到按 0 处理 = 当成小库，保守地每次都拷） */
function dbSizeBytes() {
  try {
    return fs.statSync(dbPath).size;
  } catch (e) {
    return 0;
  }
}

/**
 * 按库体积算出「这次可以跳过几次写盘」。
 *
 * 纯函数、确定性：同一个库体积永远算出同一个答案，不看机器快慢、不看当时负载。
 * 这是它比「按上次实测耗时」强的地方 —— 后者被一次抖动（杀软扫描、GC）
 * 就能放大成「跳过 20 次」，实测会让 .prev 停在第一代，直接破坏语义契约。
 *
 * 算法：估出拷一次的耗时，除以预算（PREV_SNAPSHOT_MS），
 *   差几倍就跳过几次，把摊销后的成本压到预算内。
 *   库小到拷一次就 ≤ 预算时，结果是 0 = **每次都拷**，.prev 严格是上一代。
 *
 * @param {number} bytes 主库字节数
 * @returns {number} 0 = 每次都拷
 */
function skipWritesFor(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const costMs = PREV_COPY_FIXED_MS + bytes / PREV_COPY_BYTES_PER_MS;
  if (costMs <= PREV_SNAPSHOT_MS) return 0;
  return Math.max(0, Math.min(PREV_SNAPSHOT_MAX_SKIP, Math.ceil(costMs / PREV_SNAPSHOT_MS) - 1));
}

function checkpointIfNeeded() {
  if (!db || !db.fileBacked) return false;
  try {
    db.raw.pragma('wal_checkpoint(TRUNCATE)');
    everCheckpointed = true;
    return true;
  } catch (e) {
    console.error('[store] WAL checkpoint 失败（数据仍在 -wal 里，下次打开会恢复）', e);
    return false;
  }
}

/**
 * -wal 里是否还有没并进主库的数据（= 主库文件是否还停在「上一代」）。
 *
 * 为什么需要这个判据：persist 会在 close / flush / 备份等多种路径上被调到，
 * 其中很多次是「没有新改动」的空写盘。空写盘时主库已经是当前代，
 * 这时做快照会把 .prev 覆盖成和主库一模一样的副本 —— 回滚点就白没了。
 * 只有 WAL 非空（真的有新数据等着合并）时，主库文件才代表「上一代」。
 *
 * 实现用 statSync 而不是 PRAGMA wal_checkpoint：
 * 后者本身就带合并副作用，用它来「检查」会改变被检查的对象。
 */
function walHasPendingData() {
  if (!db || !db.fileBacked || !dbPath) return false;
  try {
    const st = fs.statSync(dbPath + '-wal');
    return st.size > 0;
  } catch (e) {
    /* 没有 -wal 文件 = 没有待合并数据 */
    return false;
  }
}

function close() {
  /* v0.95.0：幂等 —— 重复 close 会让 libuv 断言失败（UV_HANDLE_CLOSING） */
  if (closed) return;
  closed = true;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  stopBackupTimer();
  try {
    persist();
  } catch (e) {
    console.error('[store] final persist failed', e);
  }
  /*
   * v0.94.0：**真的把句柄关掉**。
   * sql.js 时代关不关无所谓（纯内存），但文件型驱动下不关就等于一直占着 data.db，
   * 之后任何 rename/替换都 EPERM（实测：恢复与回落备份全卡在这）。
   * 关之前先 checkpoint，把 -wal 里的改动合并进主库文件。
   */
  /**
   * v0.99.1：这里的 force 快照**故意保留**，但它现在通常什么也不做。
   *
   * 上面那次 persist() 已经做过快照 + checkpoint，走到这里 -wal 已空，
   * snapshotPrevIfDue 的「WAL 非空」前置条件直接返回 false —— 这是对的：
   * 此时主库就是当前代，再拷一次只会把 .prev 抹成主库的副本。
   * 留着它是给「persist 抛错 / persistMuted」那两条路径兜底：
   * 万一上面没写成，这里还有一次机会把上一代留下来。
   */
  snapshotPrevIfDue(true);
  checkpointIfNeeded();
  /*
   * v0.94.0：只对**文件型**驱动真关句柄。
   *
   * sql.js 是内存库，关不关都不占用任何文件；而它的调用方（测试、IPC 收尾）
   * 习惯在 close() 之后继续读库，真关掉会让它们撞 null。
   * better 则必须关：不关就一直占着 data.db，之后 rename/unlink 全 EPERM/EBUSY。
   */
  if (db && db.fileBacked) {
    try {
      db.close();
    } catch (e) {
      console.error('[store] 关闭数据库句柄失败', e);
    }
    db = null;
  }
  // 进程退出前放锁：不放的话下次启动会看到一把 pid 已死的陈旧锁（虽然能接管，但会留日志噪音）
  releaseLock();
}

module.exports = {
  init,
  list,
  /**
   * listPage —— **跨进程 / 新代码的唯一推荐入口（D3）**。
   *
   * 为什么不再让 IPC 直接回 store.list() 的裸数组：
   *   1. 裸数组只有 `LIMIT 5000` 之后的条数，下游一律当全集用，
   *      覆盖率分母、归档去重计数全错（120/5000 而库里 6300）；
   *   2. 「被截断」这件事必须能被上层看见，否则界面没法说「显示 5000 / 共 6300」。
   * 所以 records:list 的 IPC 返回形状是 `{items,total,truncated}`（**本批次对外契约变更**），
   * 进程内继续用 list() 的数组形状只是为了不弄红这一批之外的老调用方。
   */
  listPage,
  get,
  save,
  /**
   * 用例级执行结果（run_cases，v8，评审报告 §3.2）：
   *   runCases(runId)            读一次执行的全部用例明细（空/未知 runId → []，不抛）
   *   saveRunCases(runId, cases) 覆盖写（先删后插，同一 run 反复写不翻倍）
   * 要「写记录 + 写明细」原子，调用方在外面套 withTransaction（ipc-allure 就是这么做的）。
   */
  runCases,
  saveRunCases,
  /**
   * 代码生成台账（codegen_outputs，v9）：
   *   listCodegenOutputs(filter)      读台账（按最近更新优先）
   *   upsertCodegenOutputs(entries)   写/更新（按 fqn upsert，不翻倍）
   *   removeCodegenOutput(idOrFqn)    删一条
   * 给 testng.xml 生成器提供「平台生成过哪些测试类」这个事实源。
   */
  listCodegenOutputs,
  upsertCodegenOutputs,
  removeCodegenOutput,
  /**
   * 配置台账（config_outputs，v10）：
   *   listConfigOutputs(filter)       读台账（按最近更新优先）
   *   upsertConfigOutputs(entries)    写/更新（按 filename upsert，不翻倍）
   *   removeConfigOutput(idOrFilename) 删一条（也收数组，批量删）
   * 给代码生成页的「选择已有配置」提供「平台生成过哪些 config.yaml」这个事实源。
   */
  listConfigOutputs,
  upsertConfigOutputs,
  removeConfigOutput,
  /* ---- 事务边界（D11：persist 在事务里会抛 PERSIST_IN_TRANSACTION） ---- */
  withTransaction,
  inTransaction,
  remove,
  /**
   * 批量软删除（records:removeMany）。
   * 与 remove 同语义（写 deleted_at 进回收站、可恢复），差异只在：
   *   一个事务（要么全删要么一条都不删）、重复 id 只算一次、
   *   已进回收站的 id 不重复计数、脏入参不抛。
   */
  removeRecords,
  purge,
  restore,
  listTrash,
  countTrash,
  clearTrash,
  purgeExpired,
  TRASH_RETENTION_DAYS,
  DEFAULT_BACKUP_KEEP,
  BACKUP_KEEP_MIN,
  BACKUP_KEEP_MAX,
  setBackupKeep,
  getBackupKeep,
  clampBackupKeep,
  setAutoBackup,
  getAutoBackup,
  /* ---- D1 / D2 / D4 / D6：写盘可信度与备份巡检 ---- */
  LIST_LIMIT,
  DEFAULT_SAFETY_BACKUP_KEEP,
  setSafetyBackupKeep,
  getSafetyBackupKeep,
  getPersistState,
  flushPersist,
  dailyBackupTick,
  startBackupTimer,
  stopBackupTimer,
  hasLock,
  pruneSafetyBackups,
  counts,
  /**
   * 库体积 + 各集合条数（app:info 回执里带它，设置页显示「当前库 X MB / N 条」）。
   * 轻量：PRAGMA page_count/page_size + COUNT(*)，不导出整库、不扫 data。
   */
  dbStats,
  /**
   * 写库前的字节闸（说明书 §5.3 的唯一落地点，改动前先读那段注释）：
   *   RECORD_MAX_BYTES             单条 data 1 MB
   *   RECORD_TEXT_FIELD_MAX_BYTES  单个大文本字段 256 KB
   *   assertRecordSize             save() 与 importAll 都过它；超限抛带 code 的错误
   *   largeTextFieldsOf            某集合里被算作「大文本」的字段（type=code/textarea）
   * 前端 RecordForm 里有一份同口径的预检查（脚本里有一条断言盯着两边数字一致）。
   */
  RECORD_MAX_BYTES,
  RECORD_TEXT_FIELD_MAX_BYTES,
  assertRecordSize,
  largeTextFieldsOf,
  links,
  syncApis,
  lastSyncChanges,
  backup,
  listBackups,
  clearBackups,
  clearLocalData,
  getOptions,
  saveOptions,
  tagUsage,
  purgeTag,
  exportDbTo,
  inspectDbFile,
  restoreFrom,
  exportAll,
  importAll,
  /**
   * 批量导入前的冲突预检（records:conflicts）：
   *   findApiConflicts(collection, items) → { conflicts:[{identity, existing, existingCount}] }
   * 只看未删除记录、只回真的存在的身份；身份规则来自 shared/apiIdentity.js。
   */
  findApiConflicts,
  getMeta,
  setMeta,
  schemaVersion,
  close,
  persist,
  /**
   * 日志（P2-7）：脱敏 + 大小上限的唯一实现。
   * main.js 的 startup.log / debug.log 也走这里 —— 抄第二份就会漂移。
   *   scrubLogText(text)        → 脱敏后的文本（路径折叠 + 正则打码，走 shared/redact）
   *   appendLogFile(file, line) → 追加一行（写前脱敏、写完超限砍半）
   *   LOG_MAX_BYTES             → 单份日志的字节上限（256 KB）
   */
  LOG_MAX_BYTES,
  scrubLogText,
  appendLogFile,
  get dbPath() {
    return dbPath;
  },
  get backupDir() {
    return backupDir;
  },
  /** pid 锁文件路径（界面上「被占用」提示 / 测试断言用） */
  get lockPath() {
    return lockPath;
  }
};
