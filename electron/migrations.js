'use strict';

/**
 * 数据结构版本 + 迁移脚本
 *
 * 什么时候要把版本 +1：
 *   - 字段改名 / 拆分 / 合并（老数据里的字段名对不上新 schema）
 *   - 集合（collection）改名或合并
 *   - 加密范围（SECRET_KEYS）变化，需要把老明文重新加密
 *   - records 表本身的结构变化
 *   - 新增一张跟记录有关的表（比如用例↔接口关联表）
 *
 * 什么时候不用动：
 *   - 只加新字段 → 老记录取出来是空值，界面能正常显示，编辑一次就补上了
 *   - 只加新集合 → 新集合没有历史数据
 *   - 改标签文案 / 改默认值 / 调 UI
 *
 * 迁移执行时机：store.init 打开已有数据库时，版本号落后就先做一份
 * data-before-v{旧版本}-{时间}.db 备份，再按 to 从小到大依次执行。
 */

const { OPTION_SETS, SECRET_KEYS } = require('../shared/collections');

/**
 * 当前数据结构版本。
 *
 * v8：新增用例级执行结果表 run_cases（评审报告 §3.2「建议的数据模型补充」）。
 * v9：新增代码生成台账 codegen_outputs（v0.74.0，供 testng.xml 选用测试类）。
 *     同样是**纯新增一张表**，迁移脚本只建表，records 一个字不动。
 * v10：新增配置台账 config_outputs（代码生成页的「选择已有配置」要能看到
 *     平台自己生成过哪些 config.yaml；此前 config:save 只写盘、不记账）。
 *     涨版本的理由 = 命中本文件顶部第一条判据「新增一张跟记录有关的表」：
 *     这张表记的是「哪个记录/页面产出的哪份配置」，和 records 是同一层事实。
 *     升级路径与 v8/v9 完全一致，只建表不搬数据：
 *       · v9（或更老）的库打开 → migrate() 按 to 升序跑到 v10 →
 *         CREATE TABLE IF NOT EXISTS config_outputs + 唯一索引 → setMeta → persist；
 *       · 新库（第一次安装）由 store.init 直接 db.run(CONFIG_OUTPUTS_DDL)，不跑迁移；
 *       · 迁移脚本**不碰 records**：不搬、不改、不删一行，所以「老库打开后原数据
 *         不丢」是结构上保证的，不靠脚本小心；
 *       · 向下兼容：v10 的库被 v9 程序打开时，store.assertNotDowngraded 会拦下启动
 *         （DB_VERSION_TOO_NEW），不会出现「旧程序在新库上跑迁移」的破坏性场景。
 *     唯一的坑在 DDL 里：唯一键 filename 必须 NOT NULL，且所有参与唯一索引的列都要
 *     NOT NULL DEFAULT ''（SQLite 里 NULL 互不相等，漏一个唯一索引就形同虚设）。
 *
 * ============================================================
 * 2026-11-29 评审批（D1~D13）**没有涨版本**，这里记一下原因，免得下次有人以为漏了
 * ============================================================
 * 这一批改的全是「怎么写盘 / 怎么判定失败 / 怎么加锁」这一层：
 *   · 写盘路径（D1/D2/D5）、备份轮转（D4/D6）、恢复原子性（D7）
 *   · 启动版本保护（D8）、数据目录 pid 锁（D13）
 *   · 乐观锁（D10 复用已有的 records.updated_at）、导入去重（D12 复用 collection+title+内容哈希）
 * 一条都没动**表的形状**：records / meta / case_api_links 的列与索引一个字都没变，
 * 老库照原样打开、老数据照原样读出。所以按本文件顶部的判据「只加字段 / 只改行为 → 不动版本」，
 * 那一批当时把 SCHEMA_VERSION 保持在 7（v8 是后来为 run_cases 涨的，见下一段）。
 *
 * ------------------------------------------------------------
 * v8 为什么必须涨版本（和上面那一批的区别）
 * ------------------------------------------------------------
 * v8 新增了一张**跟记录有关的表**（run_cases，用例级执行结果），正好命中本文件第一条判据
 * 「新增一张跟记录有关的表」→ 7 涨到 8。上面那一批改的是写盘/加锁行为，一行 DDL 都没有。
 *
 * v8 的升级路径：
 *   · v7（或更老）的库打开 → migrate() 按 to 升序跑到 v8 → CREATE TABLE IF NOT EXISTS
 *     run_cases + 建索引 → setMeta('schemaVersion', 8) → persist()；
 *   · v8 的迁移脚本**只建表**：不搬、不改、不删 records 里任何一行，所以「老库打开后
 *     原数据不丢」是结构上保证的，不靠脚本小心；
 *   · 新库（第一次安装）由 store.init 直接 db.run(RUN_CASES_DDL) 建好，不跑迁移；
 *   · 向下兼容：v8 的库被 v7 程序打开时，store.assertNotDowngraded 会拦下启动
 *     （DB_VERSION_TOO_NEW），不会出现「旧程序在新库上跑迁移」的破坏性场景。
 *
 * 升级路径（谁读这个数字）：
 *   1. store.init → migrate()：`meta.schemaVersion < SCHEMA_VERSION` 就按 to 升序跑脚本，
 *      跑之前先落一份 data-before-v{旧版本}-*.db（出事了能整库退回）；
 *   2. store.init → assertNotDowngraded()：`meta.schemaVersion` 或 `PRAGMA user_version`
 *      **大于** SCHEMA_VERSION 时抛 DB_VERSION_TOO_NEW，启动中止、磁盘不动
 *      —— 这一条就是 D8，防的是「回滚安装包后用旧程序打开新库」（v5 那种带 DELETE 的
 *      迁移脚本在新结构上跑一遍，用户的字段就真没了）。
 *
 * 为什么还要往 PRAGMA user_version 里写一份（store.syncUserVersion）：
 *   meta 表可能被写坏 / 被别的工具删掉，SQLite 自带的 user_version 是最后一道便宜保险。
 *   两处口径必须一起前进：**加迁移时只改 SCHEMA_VERSION 一个常量**，
 *   meta 与 user_version 都由 store 自动同步，不要手写。
 */
const SCHEMA_VERSION = 13;

/**
 * 用例级执行结果表 run_cases（唯一事实源，DDL 只写这一份）。
 *
 * 为什么要有这张表（评审报告 §3.2）：
 *   runs 记录里只有「这次跑了 N 条、挂了 M 条」的汇总，用例明细在归档时被整体丢弃，
 *   于是「这条用例上次通过吗」永远回答不了。ipc-allure 归档时手里**已经有**
 *   parsed.tests（每条 name/status/duration/stack），落库只差这一张表。
 *
 * ============================================================
 * 和报告里那段 SQL 的差异（重要，别再按报告改回去）
 * ============================================================
 * 报告写的是 `ALTER TABLE runs ADD COLUMN env_snapshot TEXT` —— 那是按
 * 「有一个物理 runs 表」的假设写的。本库**没有 runs 表**：runs 只是 records 里
 * collection='runs' 的一个集合，data 是加密后的 JSON 文本。给不存在的表 ALTER
 * 会直接炸；而且「这次执行的环境」本来就该跟着那条记录走，再单开一张表就是两份事实。
 *
 * 所以环境快照按本库实际模型落地：写进记录 data.envSnapshot（ipc-allure 归档时填），
 * 不新增表、不新增列。它没写进 shared/collections.js 的 runs.fields，是因为
 * 它是「归档那一刻冻结的事实」，不给表单编辑（表单里能改的只有 env 本身）。
 *
 * UNIQUE(run_id, case_id, case_name) 的边界：
 *   同一个 run 重写不该翻倍。但 SQLite 里 NULL 互不相等，case_id 认不出来（存 NULL）
 *   时这条唯一键**不生效**，所以写入端还必须先按 run_id 整体 DELETE 再插
 *   （见 store.saveRunCases）。两条一起才叫幂等，少一条都会翻倍。
 */
const RUN_CASES_DDL = `
CREATE TABLE IF NOT EXISTS run_cases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL,
  case_id     TEXT,
  case_name   TEXT NOT NULL,
  status      TEXT NOT NULL,
  duration_ms INTEGER,
  message     TEXT,
  stack       TEXT,
  source      TEXT,
  UNIQUE(run_id, case_id, case_name)
);
CREATE INDEX IF NOT EXISTS idx_run_cases_run ON run_cases(run_id);
`;

/**
 * 用例 ↔ 接口关联表（唯一事实源，DDL 只写这一份）
 *
 * file_path + case_title 是软键：解析时按这两个字段回找当前用例，
 * 用例被改名/删除时关联不会炸，只会显示「已失效」。
 * case_index 是冗余字段，只在同文件同名用例时用于消歧，不参与唯一键。
 */
const LINK_DDL = `
CREATE TABLE IF NOT EXISTS case_api_links (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path   TEXT NOT NULL,
  case_title  TEXT NOT NULL,
  case_index  INTEGER,
  api_id      TEXT NOT NULL,
  source      TEXT,
  created_at  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_link ON case_api_links(file_path, case_title, api_id);
`;

/**
 * 回收站相关 DDL（唯一事实源，DDL 只写这一份）
 *
 * deleted_at 这一列由迁移 v6 补（ALTER TABLE 幂等），索引这里单独建。
 * 为什么不把索引塞进 store.js 的 SCHEMA：
 *   老库的 records 表还没有 deleted_at 列时，
 *   `CREATE INDEX ... ON records(deleted_at)` 会在建表那一步就炸，
 *   根本轮不到迁移补列。所以索引必须在「迁移之后」再建 —— store.ensureTrashSchema()。
 */
const TRASH_DDL = `
CREATE INDEX IF NOT EXISTS idx_records_deleted ON records(deleted_at);
`;

/**
 * 代码生成台账（v9）。
 *
 * 解决什么问题：testng.xml 要列 `com.xxx.LoginTest`，但平台此前**不知道
 * 自己生成过哪些类** —— 于是只能让人手输，手输就会打错包名，
 * 跑起来 ClassNotFound 而 IDE 里那个类看着好好的。
 *
 * 两个来源都往这张表里写：
 *   1. 代码生成时自动记一条（source = 'generated'）；
 *   2. 扫描用户指定目录时把已有 `*Test.java` 收进来（source = 'scanned'）。
 *
 * 唯一键是 `fqn`：同一个类名重复生成/重复扫描都只更新最后时间，不翻倍。
 * 唯一的注意点：SQLite 的 NULL 互不相等，所以 package_name 不允许 NULL
 * （没有 package 的类存空串），否则唯一索引形同虚设。
 */
const CODEGEN_OUTPUTS_DDL = `
CREATE TABLE IF NOT EXISTS codegen_outputs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  fqn          TEXT NOT NULL,
  class_name   TEXT NOT NULL,
  package_name TEXT NOT NULL DEFAULT '',
  language     TEXT NOT NULL DEFAULT '',
  target       TEXT NOT NULL DEFAULT '',
  source       TEXT NOT NULL DEFAULT 'generated',
  source_name  TEXT NOT NULL DEFAULT '',
  created_at   INTEGER,
  updated_at   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_codegen_fqn ON codegen_outputs(fqn);
CREATE INDEX IF NOT EXISTS idx_codegen_lang ON codegen_outputs(language);
`;

/**
 * 配置台账（v10）。
 *
 * 解决什么问题：代码生成页要能「下拉选择已有的配置」，但平台此前**不记得
 * 自己生成过哪些 config.yaml** —— `config:save` 只往磁盘写文件，没有台账，
 * 于是那个下拉永远是空的（用户只能靠记忆手打文件名/目录）。
 *
 * 写入来源只有一个（v10 这一版）：`config:save` 落盘成功后记一条。
 * 以后若要「扫描已有配置文件」，照 codegen_outputs 的 source 字段模式再加，不必动表。
 *
 * 唯一键是 `filename`（如 config-test.yaml）：同名配置重复生成只更新时间和
 * 上次保存位置，不翻倍 —— 一张表里同一个文件名出现两次，下拉框就会重复，
 * 选哪个其实是同一份文件。
 *
 * 为什么所有列都 NOT NULL DEFAULT ''：
 *   SQLite 里 NULL 互不相等，唯一索引上只要有一列能是 NULL，重复行就能钻进去
 *   （同名配置会翻倍）。filename 是唯一键本体，其余列是「缺元数据时的空值」，
 *   统一给空串而不是 NULL，写入端就不用到处判空。
 *   language 允许 'java' / 'python' / 'both'，也允许空串（见上）。
 */
const CONFIG_OUTPUTS_DDL = `
CREATE TABLE IF NOT EXISTS config_outputs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL,
  env_name    TEXT NOT NULL DEFAULT '',
  language    TEXT NOT NULL DEFAULT '',
  block_keys  TEXT NOT NULL DEFAULT '',
  saved_path  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER,
  updated_at  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_config_filename ON config_outputs(filename);
CREATE INDEX IF NOT EXISTS idx_config_env ON config_outputs(env_name);
`;

/**
 * run(api) 里可用的工具：
 *
 *   api.records(collection)   读某个集合的记录（data 已解密，可改）
 *   api.allRecords()          读全部记录
 *   api.write(rec)            写回一条（按当前 SECRET_KEYS 重新加密，title 自动重算）
 *   api.serialize(coll, data) 按 SECRET_KEYS 加密（**新建记录手写 INSERT 时必须用**）
 *   api.renameCollection(a,b) 集合改名
 *   api.sql(stmt, params)     直接执行 SQL（不传 params 时支持多条语句）
 *   api.query(stmt, params)   查 SQL
 *   api.getMeta / api.setMeta
 */
const MIGRATIONS = [
  {
    to: 2,
    note: '测试账号新增「环境」字段，按所属站点回填',
    run(api) {
      const envBySite = new Map();
      for (const site of api.records('sites')) {
        const env = (site.data || {}).env || '';
        if (env) envBySite.set(site.id, env);
      }
      for (const acc of api.records('accounts')) {
        const data = acc.data || {};
        if (data.env) continue; // 已经填过的不动
        // 有归属站点就跟着站点，没有就归到「其他」，至少能筛出来
        data.env = envBySite.get(data.site) || 'other';
        api.write(acc);
      }
    }
  },
  {
    to: 3,
    note: '新增用例 ↔ 接口关联表 case_api_links（只建表，不动记录）',
    run(api) {
      api.sql(LINK_DDL);
    }
  },
  {
    to: 4,
    note: '环境/角色改为多选：老数据里的字符串转数组，并把历史值收进选项配置',
    run(api) {
      // 选项配置：老值都得在选项里，否则下拉框看不见它们（用户还得手敲一遍）
      const envItems = [];
      const envSeen = new Set();
      const roleItems = [];
      const roleSeen = new Set();
      const pushUnique = (list, seen, v) => {
        const s = String(v || '').trim();
        if (!s || seen.has(s)) return;
        seen.add(s);
        list.push(s);
      };

      const asArray = (v) => {
        if (Array.isArray(v)) return v.filter((x) => x !== undefined && x !== null && String(x).trim() !== '');
        if (v === undefined || v === null || String(v).trim() === '') return [];
        return [v];
      };

      for (const coll of ['sites', 'accounts']) {
        for (const rec of api.records(coll)) {
          const data = rec.data || {};
          const beforeEnv = data.env;
          const beforeRole = data.role;
          let touched = false;

          if (!Array.isArray(beforeEnv)) {
            data.env = asArray(beforeEnv);
            touched = true;
          }
          if (coll === 'accounts' && !Array.isArray(beforeRole)) {
            data.role = asArray(beforeRole);
            touched = true;
          }
          for (const e of asArray(beforeEnv)) pushUnique(envItems, envSeen, e);
          for (const r of asArray(beforeRole)) pushUnique(roleItems, roleSeen, r);

          if (touched) api.write(rec);
        }
      }

      // 标签也顺手收一遍（历史记录里已经用过的标签，下拉框直接可选）
      const tagItems = [];
      const tagSeen = new Set();
      for (const rec of api.allRecords()) {
        const tags = Array.isArray(rec.tags) ? rec.tags : String(rec.tags || '').split(',');
        for (const t of tags) pushUnique(tagItems, tagSeen, t);
      }

      // 环境选项：保留默认项，把自定义值按 {value,label,color} 补进去
      const envDefaults = (OPTION_SETS.env.defaults || []).map((o) => ({ ...o }));
      const envOpt = envDefaults.slice();
      const envOptSeen = new Set(envOpt.map((o) => o.value));
      for (const v of envItems) {
        if (envOptSeen.has(v)) continue;
        envOptSeen.add(v);
        envOpt.push({ value: v, label: v, color: 'default' });
      }

      api.setMeta('opt.env', envOpt);
      api.setMeta('opt.role', roleItems);
      api.setMeta('opt.tags', tagItems.slice(0, 300));
    }
  },
  {
    to: 5,
    note: '账号合并进站点：accounts 集合 → sites.accounts 数组，删掉 accounts 集合',
    run(api) {
      // 幂等：如果 accounts 集合已经空了，说明迁移跑过（或本来就没数据），
      // 只做「清空旧字段」的收尾，不重复搬数据。
      const legacyAccounts = api.records('accounts');

      // 1. 按站点分组收集账号
      const bySite = new Map(); // siteId -> AccountRow[]
      const orphans = []; // 没有归属站点的账号

      for (const acc of legacyAccounts) {
        const d = acc.data || {};
        const row = {
          label: String(d.name || '').trim(),
          account: String(d.account || '').trim(),
          password: String(d.password || ''),
          role: Array.isArray(d.role) ? d.role : d.role ? [d.role] : [],
          isDefault: false,
          note: String(d.note || '').trim()
        };
        const siteId = String(d.site || '').trim();
        if (siteId) {
          if (!bySite.has(siteId)) bySite.set(siteId, []);
          bySite.get(siteId).push(row);
        } else {
          orphans.push(row);
        }
      }

      // 2. 写回每个站点
      for (const site of api.records('sites')) {
        const d = site.data || {};
        const existing = Array.isArray(d.accounts) ? d.accounts.slice() : [];

        // 站点自己原来填的 account/password 也搬进来（作为第一个账号）
        const legacyAccount = String(d.account || '').trim();
        const legacyPassword = String(d.password || '');
        if (legacyAccount || legacyPassword) {
          existing.unshift({
            label: '默认账号',
            account: legacyAccount,
            password: legacyPassword,
            role: [],
            isDefault: true,
            note: '从「网站管理」的账号/密码字段迁移'
          });
        }

        // 追加关联到本站点的账号
        const linked = bySite.get(site.id) || [];
        for (const row of linked) existing.push(row);

        // 去重：同一个 account + role 只留一条（老数据里常有重复录入）
        const seen = new Set();
        const deduped = [];
        for (const a of existing) {
          const key = `${a.account || ''}|${(a.role || []).join(',')}`;
          // 空账号不参与去重（可能是占位行）
          if (!a.account) {
            deduped.push(a);
            continue;
          }
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(a);
        }
        existing.length = 0;
        existing.push(...deduped);

        // 保证有且只有一个默认账号
        if (existing.length) {
          const hasDefault = existing.some((a) => a.isDefault);
          if (!hasDefault) existing[0].isDefault = true;
          // 多个默认只留第一个
          let seenDefault = false;
          for (const a of existing) {
            if (a.isDefault) {
              if (seenDefault) a.isDefault = false;
              else seenDefault = true;
            }
          }
        }

        d.accounts = existing;
        // 清空旧字段（不删数据，留空）
        d.account = '';
        d.password = '';
        api.write(site);
      }

      // 3. 没有归属站点的账号：建一个「未归类」站点装它们
      //    注意：api.write 只做 UPDATE（需要 id），新建记录必须用 api.sql 直接 INSERT
      if (orphans.length) {
        orphans[0].isDefault = true;
        const now = Date.now();
        const newId = 'r_' + now.toString(36) + Math.random().toString(36).slice(2, 8);
        const data = {
          name: '未归类账号',
          url: '',
          env: ['other'],
          accounts: orphans,
          note: '从「测试账号」迁移过来，原来没有关联站点'
        };
        /**
         * 加密（v0.43.0 修补）：
         *   这里原先是 `JSON.stringify(data)` —— 直接写明文，
         *   于是「未归类账号」这个站点的 accounts[].password 在 data.db 里是明文，
         *   而其它站点都是 enc:/raw:。同一份数据两套存法，安全和搜索都失效。
         *
         *   现在统一走 api.serialize（= store.serialize，按 SECRET_KEYS 加密）。
         *   幂等性不受影响：下面的 DELETE 会把 accounts 集合清空，重跑时没有
         *   orphans，不会再插一条。
         */
        api.sql(
          'INSERT INTO records (id, collection, title, data, tags, favorite, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [newId, 'sites', '未归类账号', JSON.stringify(api.serialize('sites', data)), '', 0, now, now]
        );
      }

      // 4. 删掉 accounts 集合的所有记录
      api.sql("DELETE FROM records WHERE collection = 'accounts'");
    }
  },
  {
    to: 6,
    note: '回收站：records 加 deleted_at（0 = 未删除，老数据按未删除处理）',
    run(api) {
      /**
       * 幂等：字段已经存在就跳过。
       * 用 PRAGMA 查而不是 try/catch 吞异常 —— 吞异常会把「磁盘坏了」
       * 这类真错误一起掩盖掉。
       */
      const cols = api.query('PRAGMA table_info(records)').map((c) => String(c.name));
      if (cols.indexOf('deleted_at') < 0) {
        api.sql('ALTER TABLE records ADD COLUMN deleted_at INTEGER NOT NULL DEFAULT 0');
      }
      // 老数据没有这一列时补出来是 NULL 的话，统一按「未删除」处理
      api.sql('UPDATE records SET deleted_at = 0 WHERE deleted_at IS NULL');
      api.sql(TRASH_DDL);
    }
  },
  {
    to: 7,
    /**
     * 回扫明文密码（v0.43.0 修补，High）。
     *
     * 起因：v5 建「未归类账号」站点时绕过 serialize 直接 INSERT，
     * 那批 accounts[].password 在 data.db 里是**明文**（没有 enc:/raw: 前缀）。
     * 已经升到 v6 的用户不会重跑 v5，所以必须有一条独立迁移把它们补加密。
     *
     * 做法：
     *   - 看**磁盘上的原文**（rec.raw.data），不是解密后的 data ——
     *     security.decrypt 对没有前缀的值是原样返回，光看 data 分不出明文还是密文；
     *   - 有任何一个 secret 字段缺前缀就整条走 api.write()，
     *     它内部会按 SECRET_KEYS 重新加密所有密码字段；
     *   - 幂等：写过之后磁盘上都有前缀了，第二次跑一条都不会动。
     *
     * 注意：空字符串不算明文（security.encrypt('') === ''，本来就不落密文）。
     */
    note: '回扫没有 enc:/raw: 前缀的密码字段并重新加密（v5 迁移遗留的明文）',
    run(api) {
      let fixed = 0;
      for (const rec of api.allRecords()) {
        const secrets = SECRET_KEYS[rec.collection] || [];
        if (!secrets.length) continue;

        let raw = {};
        try {
          raw = JSON.parse((rec.raw && rec.raw.data) || '{}');
        } catch (e) {
          continue; // 坏数据不碰，交给上层处理
        }
        const plain = plainSecretPaths(raw, secrets);
        if (!plain.length) continue;

        // hydrate 出来的 data 里这些字段是明文，serialize 会把它们重新加密
        api.write(rec);
        fixed += 1;
      }
      if (fixed) console.log('[迁移 v7] 重新加密了 ' + fixed + ' 条记录里的明文密码');
    }
  },
  {
    to: 8,
    /**
     * 用例级执行结果表（评审报告 §3.2）。
     *
     * 幂等：DDL 全是 IF NOT EXISTS，重跑一万次也只有一个结果。
     * 不碰 records：v8 是纯新增，没有任何老数据要搬 —— 这也是「老库打开后原数据不丢」
     * 的保证（迁移里唯一的写操作是建表）。
     * 环境快照不走这里，见 RUN_CASES_DDL 顶部那段：本库没有 runs 表，
     * 环境快照落在记录 data.envSnapshot 上。
     */
    note: '新增用例级执行结果表 run_cases（归档 Allure 报告时写入用例明细）',
    run(api) {
      api.sql(RUN_CASES_DDL);
    }
  },
  {
    to: 9,
    /**
     * 代码生成台账（v0.74.0）。
     *
     * 纯新增，同样只建表不搬数据：老库打开后 records 一个字不动。
     * 为什么要这张表：testng.xml 需要一份「平台生成过哪些测试类」的清单，
     * 此前完全没有这个事实源（见 CODEGEN_OUTPUTS_DDL 的注释）。
     */
    note: '新增代码生成台账 codegen_outputs（记录生成过的测试类，供 testng.xml 选用）',
    run(api) {
      api.sql(CODEGEN_OUTPUTS_DDL);
    }
  },
  {
    to: 10,
    /**
     * 配置台账（v10）。
     *
     * 纯新增，同样只建表不搬数据：老库打开后 records 一个字不动。
     * 为什么要这张表：代码生成页的「选择已有配置」需要「平台生成过哪些
     * config.yaml」这个事实源，而 config:save 此前只写盘、不记账（见
     * CONFIG_OUTPUTS_DDL 的注释）。
     * 幂等：DDL 全是 IF NOT EXISTS，重跑一万次也只有一个结果。
     */
    note: '新增配置台账 config_outputs（记录生成过的 config.yaml，供「选择已有配置」使用）',
    run(api) {
      api.sql(CONFIG_OUTPUTS_DDL);
    }
  },
  {
    to: 11,
    /**
     * 列表查询的复合索引（v11）。
     *
     * 纯新增索引，不搬数据、不改表结构 —— 老库打开后 records 一个字节不动，
     * 只是从此不必「取出整集合再排序」。
     *
     * 列序为什么是这样：等值条件列在前（collection, deleted_at），
     * 排序列在后，且 **方向必须和 ORDER BY 一致**（favorite DESC, updated_at DESC）——
     * 方向不一致时 SQLite 用不上索引来排序，等于白建。
     */
    note: '新增索引 idx_records_list(collection, deleted_at, favorite DESC, updated_at DESC)：列表页不再全量排序',
    run(api) {
      /*
       * 先探测列再建索引。
       *
       * 正常升级路径里 v6 已经把 deleted_at 补上了，这里只是兜底；
       * 但**恢复外来库**（data-safety 那条链路）会遇到「user_version 报得很高、
       * 表结构其实还停在上古版本」的库 —— 直接建索引会抛 no such column，
       * 整个恢复流程跟着失败。缺列就跳过：等真正补齐后再建也不迟，
       * 而且索引缺失只是慢，不影响正确性。
       */
      let cols = [];
      try {
        cols = api.query('PRAGMA table_info(records)') || [];
      } catch (e) {
        cols = [];
      }
      const has = (name) => cols.some((c) => c && c.name === name);
      if (!has('collection') || !has('deleted_at') || !has('favorite') || !has('updated_at')) return;
      api.sql('CREATE INDEX IF NOT EXISTS idx_records_list ON records(collection, deleted_at, favorite DESC, updated_at DESC);');
    }
  },
  {
    to: 12,
    /**
     * 老 `raw:` 记录重加密（v1.3.8）。
     *
     * P3-3 修复前，DPAPI 不可用时 encrypt() 会退化成 `raw:` + base64 ——
     * 那层 base64 读一下就能解回明文，等于「写了密文的壳，存的还是明文」。
     * v1.3.7 起不再降级，但历史数据仍在库里。这条迁移把它们转成真正的 `enc:`。
     *
     * 幂等 + 可重试：
     *   · 跑过一次后没有 raw: 了，再跑一条都不动；
     *   · **DPAPI 不可用时跳过那一条**（encrypt 会抛 ENCRYPT_UNAVAILABLE）——
     *     那不算失败，只是这台机器现在不能加密，下次能加密时再处理。
     *     这里吞掉该错误，不让迁移链断掉（否则后面的迁移全跑不了）。
     */
    note: '把 DPAPI 退化时代留下的 raw: 弱编码记录重新加密成 enc:',
    run(api) {
      let fixed = 0;
      let skipped = 0;
      for (const rec of api.allRecords()) {
        const secrets = SECRET_KEYS[rec.collection] || [];
        if (!secrets.length) continue;

        let raw = {};
        try {
          raw = JSON.parse((rec.raw && rec.raw.data) || '{}');
        } catch (e) {
          continue; // 坏数据不碰，交给上层处理
        }

        /* 这条有没有 raw: 前缀的密钥字段 */
        const hasRaw = rawSecretPaths(raw, secrets).length > 0;
        if (!hasRaw) continue;

        /* hydrate 出来的 data 里这些字段是明文，serialize 会重新加密成 enc: */
        try {
          api.write(rec);
          fixed += 1;
        } catch (e) {
          if (e && e.code === 'ENCRYPT_UNAVAILABLE') {
            /* DPAPI 不可用：跳过这条，不是失败 */
            skipped += 1;
            continue;
          }
          throw e;
        }
      }
      if (fixed) console.log('[迁移 v12] 重新加密了 ' + fixed + ' 条 raw: 弱编码记录');
      if (skipped) console.log('[迁移 v12] DPAPI 不可用，跳过 ' + skipped + ' 条（下次能加密时会继续处理）');
    }
  },
  {
    to: 13,
    /**
     * 网站管理的环境标签从多选收敛为单选。
     *
     * 一个 URL 基本只对应一个环境，多选是历史包袱。旧数据里 env 是数组：
     * 取第一个非空值作为唯一环境；空数组 / 全是空值归一为空字符串。
     * 已经是字符串的记录不动，所以重复跑不会改坏数据。
     * 被舍弃的其它环境值不丢：v4 早已把历史值收进 opt.env 选项集。
     */
    note: '网站管理的环境标签改为单选：旧数组取第一个非空值，空数组归一为空字符串',
    run(api) {
      let fixed = 0;
      for (const rec of api.records('sites')) {
        const data = rec.data || {};
        if (!Array.isArray(data.env)) continue;
        const first = data.env.find((x) => x !== undefined && x !== null && String(x).trim() !== '');
        data.env = first === undefined ? '' : String(first).trim();
        api.write(rec);
        fixed += 1;
      }
      if (fixed) console.log('[迁移 v13] 把 ' + fixed + ' 个站点的环境标签从数组收敛为单选');
    }
  }
];

/**
 * 找出这条记录里「磁盘上是 raw: 弱编码」的密钥字段路径（v1.3.8，v12 迁移用）。
 *
 * 和 plainSecretPaths 是同一套遍历，只是判据反过来：那边找「没有前缀」（明文），
 * 这边找「raw: 前缀」——DPAPI 退化时代留下的弱编码，base64 可直解。
 *
 * 复用同一个 asSecretArray，所以字符串形态的 accounts/variables 也能扫到。
 *
 * @param {object} raw 磁盘上 data 列的 JSON 解析结果
 * @param {string[]} secretPaths SECRET_KEYS[collection]
 * @returns {string[]}
 */
function rawSecretPaths(raw, secretPaths) {
  const out = [];
  if (!raw || typeof raw !== 'object') return out;
  const isRaw = (v) => typeof v === 'string' && v.startsWith('raw:');
  for (const p of secretPaths) {
    const arrMatch = /^(\w+)\[\]\.(\w+)$/.exec(p);
    if (arrMatch) {
      const key = arrMatch[1];
      const arr = asSecretArray(raw[key]);
      if (arr === null) {
        const whole = raw[key];
        if (isRaw(whole)) out.push(p + '#-1');
        continue;
      }
      arr.forEach((item, i) => {
        if (item && typeof item === 'object' && isRaw(item[arrMatch[2]])) out.push(p + '#' + i);
      });
      continue;
    }
    if (isRaw(raw[p])) out.push(p);
  }
  return out;
}

/**
 * 找出这条记录里「磁盘上是明文」的密码字段路径。
 *
 * 支持两种路径写法（和 store.applySecretPath 一致）：
 *   'password'            顶层字段
 *   'accounts[].password' 数组元素里的字段
 *
 * P0-1：数组元素字段还可能是 **JSON 字符串形态**（前端 `siteFields.tsx / AccountsEditor`
 * 存盘就是这个形状；迁移 v5 搬过来的老记录才是数组）。原来的 `if (!Array.isArray(arr)) continue`
 * 把字符串形态整条跳过 —— 结果是「新建站点填了密码 → 明文入库」这条链路上，v7 的回扫
 * 一条都扫不到，明文就这么一直待在库里。
 *
 * 所以这里先做形状归一化：字符串形态先 `JSON.parse` 成数组再逐条判定。
 * **解析不了的整串不静默跳过**：非空整串本身就是一个「没有 enc:/raw: 前缀的值」→
 * 按明文算，push 一条路径（下标 `-1` 表示「整串形态，不认识内部结构」）。
 *
 * 说明：这个函数是**只读**的（不改 raw），判定口径与 store.applySecretPath 必须一致，
 * 否则会出现「v7 说没明文、store 说已加密」这种两边打架。
 *
 * @param {object} raw 磁盘上 data 列的 JSON 解析结果
 * @param {string[]} secretPaths SECRET_KEYS[collection]
 * @returns {string[]} 明文路径（空数组 = 这条没问题）
 */
function plainSecretPaths(raw, secretPaths) {
  const out = [];
  if (!raw || typeof raw !== 'object') return out;
  for (const p of secretPaths) {
    const arrMatch = /^(\w+)\[\]\.(\w+)$/.exec(p);
    if (arrMatch) {
      const key = arrMatch[1];
      const arr = asSecretArray(raw[key]);
      if (arr === null) {
        // 整串形态（非 JSON / 数组字面量解析不出）：整串按明文值判定，不静默跳过
        const whole = raw[key];
        if (typeof whole === 'string' && whole.trim() && isPlainSecretValue(whole)) out.push(p + '#-1');
        continue;
      }
      arr.forEach((item, i) => {
        if (item && typeof item === 'object' && isPlainSecretValue(item[arrMatch[2]])) {
          out.push(p + '#' + i);
        }
      });
      continue;
    }
    if (isPlainSecretValue(raw[p])) out.push(p);
  }
  return out;
}

/**
 * 把一个「数组型字段」取成可遍历的数组（形状归一化，只读）。
 *
 * 返回约定（和 store 侧 readSecretArray 的三态对齐，但只区分「有没有结构」）：
 *   • 数组 / 可解析的 JSON 数组字符串 → 那个数组
 *   • 没这个字段 / 空串            → 空数组（`[]`，长度 0 → 没什么可判定的）
 *   • 非 JSON 的整串（`KEY=VALUE` 文本、解析不了的脏串）→ `null`
 *     （由调用方决定怎么处理：这里=按明文算，不静默跳过）
 */
function asSecretArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    if (text.charAt(0) === '[') {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {
        return null; // 看着像数组但解析不了 → 交给调用方按明文拦截
      }
    }
    return null;
  }
  return null;
}

/** 值存在、非空、且没有 enc:/raw: 前缀 → 认为是明文 */
function isPlainSecretValue(v) {
  if (v === undefined || v === null) return false;
  const s = String(v);
  if (!s) return false;
  return !(s.startsWith('enc:') || s.startsWith('raw:'));
}

module.exports = {
  SCHEMA_VERSION,
  MIGRATIONS,
  LINK_DDL,
  TRASH_DDL,
  RUN_CASES_DDL,
  CODEGEN_OUTPUTS_DDL,
  CONFIG_OUTPUTS_DDL,
  plainSecretPaths,
  rawSecretPaths,
  isPlainSecretValue
};
