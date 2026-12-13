'use strict';
/**
 * 数据库驱动抽象（v0.94.0，ADR-001 第 1~3 步）
 *
 * 目标：把「内存库 + 全量导出」换成可替换的驱动，让 better-sqlite3（真 WAL，增量写盘）
 * 能接进来，同时保持 sql.js 作为回退 —— 两个驱动要跑**同一套** store 逻辑与测试。
 *
 * 关键取舍：驱动对外暴露的接口**长得像 sql.js**（run / prepare / export / close），
 * 这样 store.js 里 28 处调用几乎不用改，风险最小。better 驱动内部用 shim 适配。
 *
 *   openSqlJs(bytesOrNull)  → { run, prepare, export, close, name:'sqljs', fileBacked:false }
 *   openBetter(filePath)    → { ...同接口, name:'better', fileBacked:true }
 *
 * 为什么 better 是 fileBacked：它直接开文件、用 WAL 增量写。此时「整库导出再写盘」
 * 不但多余，还会把 WAL 里的内容丢掉 —— 所以 store 见到 fileBacked 就跳过 persist()。
 */
const fs = require('fs');
const path = require('path');

/* ---------------- sql.js 驱动 ---------------- */
async function openSqlJs(bytes) {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs({
    locateFile: (f) => path.join(path.dirname(require.resolve('sql.js')), f)
  });
  const db = bytes && bytes.length ? new SQL.Database(new Uint8Array(bytes)) : new SQL.Database();
  return {
    name: 'sqljs',
    fileBacked: false,
    raw: db,
    run(sql, params) {
      // 不传 params 走直通（一次可执行多条语句）；带 params 才是单条预处理
      if (params === undefined) db.run(sql);
      else db.run(sql, params);
    },
    prepare(sql) {
      return db.prepare(sql);
    },
    /** 上一次 run 影响的行数（sql.js 原生就有；better 侧要自己记） */
    getRowsModified() {
      return db.getRowsModified();
    },
    /** 整库快照（persist 用它写盘） */
    export() {
      return db.export();
    },
    /** 多语句执行；返回 sql.js 那种 [{ columns, values }] —— 完整性检查/表名/列名都靠它 */
    exec(sql) {
      return db.exec(sql);
    },
    close() {
      if (db && typeof db.close === 'function') db.close();
    }
  };
}

/* ---------------- 句柄登记表（防止进程退出时析构顺序出问题） ---------------- */
/**
 * 所有打开的 better 句柄。
 *
 * 为什么需要：进程退出时如果还有句柄没关，better 的析构会在 libuv 已经收尾之后跑，
 * Windows 上会直接断言失败（UV_HANDLE_CLOSING），表现为「测试全过但进程崩了」。
 * 统一登记 + 退出前关掉，就不会踩这个顺序问题。
 */
const openHandles = new Set();
let exitHookBound = false;
function bindExitHook() {
  if (exitHookBound) return;
  exitHookBound = true;
  process.once('exit', () => {
    for (const h of [...openHandles]) {
      try {
        h.close();
      } catch (e) {
        /* 已经关了 */
      }
    }
    openHandles.clear();
  });
}

/* ---------------- better-sqlite3 驱动 ---------------- */
function openBetter(filePath) {
  const Database = require('better-sqlite3');
  const db = new Database(filePath);
  bindExitHook();
  openHandles.add(db);
  /*
   * v0.95.0：开 WAL —— 这是换型的主要收益（增量写盘、读写不互斥）。
   * 不开的话默认还是 rollback journal，等于只换了 API 没换存储模型。
   */
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  } catch (e) {
    console.error('[db-driver] 开 WAL 失败（退回默认日志模式）', e);
  }
  /** 上一次写影响的行数（sql.js 有 getRowsModified，better 要自己记） */
  let lastChanges = 0;

  /**
   * sql.js 的 prepare 语义（bind → step → getAsObject → free）用数组一次性取行来模拟。
   * 够用：store 里只有 all() 一处用 prepare，而且是「全取一遍」。
   */
  const makeStatement = (sql) => {
    let rows = null;
    let cursor = -1;
    let bound = [];
    return {
      bind(params) {
        bound = Array.isArray(params) ? params : params === undefined ? [] : [params];
      },
      step() {
        if (rows === null) {
          const stmt = db.prepare(sql);
          rows = stmt.reader ? stmt.all(...bound) : [];
        }
        cursor += 1;
        return cursor < rows.length;
      },
      getAsObject() {
        return rows && cursor >= 0 && cursor < rows.length ? { ...rows[cursor] } : {};
      },
      free() {
        rows = null;
        cursor = -1;
      }
    };
  };

  return {
    name: 'better',
    fileBacked: true,
    raw: db,
    path: filePath,
    run(sql, params) {
      if (params === undefined) {
        db.exec(sql);
        lastChanges = db.prepare('SELECT changes() AS n').get().n;
      } else {
        const info = db.prepare(sql).run(params);
        lastChanges = info.changes;
      }
      return lastChanges;
    },
    /** 与 sql.js 对齐：上一次写影响的行数 */
    getRowsModified() {
      return lastChanges;
    },
    prepare: makeStatement,
    /** 整库快照：备份/导出用（不参与日常写盘，因为文件本来就是最新的） */
    export() {
      return db.serialize();
    },
    /**
     * 多语句执行 + **sql.js 形状的返回值**。
     *
     * store 里查表名/列名/完整性都写成 `handle.exec('PRAGMA …')[0].values`，
     * 那是 sql.js 的形状。better-sqlite3 的 exec 不返回行，所以这里自己拼：
     * prepare → raw().all() 拿二维数组，columns() 拿列名。
     * 只支持「能返回结果集的 PRAGMA / SELECT」；DDL 用 run() 或 raw exec。
     */
    exec(sql) {
      const text = String(sql).trim();
      if (!/^\s*(select|pragma)/i.test(text)) {
        db.exec(text);
        return [];
      }
      try {
        const stmt = db.prepare(text);
        const columns = stmt.columns().map((c) => c.name);
        const values = stmt.raw().all().map((row) => row.slice());
        return [{ columns, values }];
      } catch (e) {
        // 有些 PRAGMA（比如 integrity_check）用 prepare 取不到，退回 db.pragma
        const m = /^pragma\s+([a-z_]+)/i.exec(text);
        if (m) {
          const rows = db.pragma(m[1]);
          if (!Array.isArray(rows)) return [{ columns: [m[1]], values: [[rows]] }];
          const keys = rows.length ? Object.keys(rows[0]) : [m[1]];
          return [{ columns: keys, values: rows.map((r) => keys.map((k) => r[k])) }];
        }
        throw e;
      }
    },
    pragma(sql, opts) {
      // 注意第二个参数要透传：db.pragma('journal_mode', { simple: true }) 才是标量
      return db.pragma(sql, opts);
    },
    close() {
      try {
        db.close();
      } catch (e) {
        /* 已经关过 */
      } finally {
        openHandles.delete(db);
      }
    }
  };
}

/**
 * 按环境变量选驱动。默认仍是 sql.js —— 换默认要等双驱动测试跑绿之后再单独一步做。
 * @returns {'sqljs'|'better'}
 */
/**
 * 选驱动。**默认 better**（v0.95.0 起）：WAL + 增量写盘。
 * DSH_DB_DRIVER=sqljs 可回到纯内存驱动（排障/降级用）。
 */
function pickDriverName(env) {
  const v = String((env || process.env).DSH_DB_DRIVER || '').toLowerCase();
  if (v === 'sqljs') return 'sqljs';
  return 'better';
}

module.exports = { openSqlJs, openBetter, pickDriverName };
