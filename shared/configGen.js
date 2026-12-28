'use strict';
/**
 * 配置 YAML 生成器（纯函数，零依赖）。
 *
 * ============================================================
 * 为什么手写 YAML 而不是用 js-yaml 序列化
 * ============================================================
 * 1. **注释**：生成物开头要写「密码是占位符，请设这些环境变量」。
 *    序列化器加不了注释，而这句提示恰恰是最容易被忽略、后果最严重的一条。
 * 2. **顺序**：YAML 的键顺序应当跟着积木顺序走（环境→库→账号→浏览器），
 *    方便人读；序列化器按对象键序输出，容易和 UI 上看到的顺序不符。
 * 3. **占位符不能被引号包起来**：`${DB_PASSWORD}` 必须原样输出，
 *    序列化器在遇到特殊字符时会加引号，某些读取方（Spring 占位符替换）
 *    就认不出来了。
 *
 * 代价是要自己处理标量转义 —— 集中在 yamlScalar 一处，且有测试盯着。
 *
 * ============================================================
 * 密码策略（与 configBlocks.js 的 secret 标记呼应）
 * ============================================================
 * secret 类字段**永远不输出真实值**，只输出 `${ENV_NAME}`。
 * 调用方就算把明文传进来也会被忽略 —— 这一层是兜底，不依赖 UI 正确性。
 */

const { blockByKey } = require('./configBlocks.js');
const { accountKeyOf, duplicateAccountKeysHint } = require('./accountLabels.js');

/** 生成器版本号（写进文件头，方便以后按版本做迁移） */
const CONFIG_SCHEMA_VERSION = 1;

/**
 * 本地时间戳 `YYYY-MM-DD HH:mm:ss`。
 *
 * 不用 toISOString()：那是 UTC，中国时区会写成早 8 小时的值，
 * 用户看一眼就觉得「这文件是旧的」。
 */
function localStamp(d) {
  const t = d instanceof Date ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    t.getFullYear() +
    '-' +
    p(t.getMonth() + 1) +
    '-' +
    p(t.getDate()) +
    ' ' +
    p(t.getHours()) +
    ':' +
    p(t.getMinutes()) +
    ':' +
    p(t.getSeconds())
  );
}

/**
 * YAML 标量转义。
 *
 * 只处理「不加引号会被误读」的情况：
 *   · 空值            → ""（空字符串，不是 null）
 *   · 纯数字 / 布尔    → 原样（不加引号，别把 30000 变成 "30000"）
 *   · 含 : # @ ` 等    → 双引号包裹
 *   · 首尾空白         → 双引号包裹
 */
function yamlScalar(v) {
  if (v === null || v === undefined) return '""';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '""';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const s = String(v);
  if (!s) return '""';
  /**
   * 环境变量占位符 `${XXX}`：**原样输出，不加引号**。
   *
   * YAML 里这是合法的 plain scalar（以 `$` 开头，`{` 在中间不构成 flow mapping）；
   * 实测 `password: ${DB_PASSWORD}` 解析出来就是字符串 `${DB_PASSWORD}`。
   * 不加引号有两个好处：一是文件干净，二是 Spring 的占位符替换、
   * 某些 shell 风格的读取方都认裸值。
   */
  if (/^\$\{[A-Za-z0-9_]+\}$/.test(s)) return s;
  // 纯数字字符串：保持带引号，避免 "0001" 被读成 1
  if (/^-?\d+$/.test(s)) return '"' + s + '"';
  // 布尔样子的字符串也要加引号（否则 yes/no 在 YAML 1.1 里是布尔）
  if (/^(true|false|yes|no|on|off|null)$/i.test(s)) return '"' + s + '"';
  // 含可能被误读的字符、或首尾有空白 → 双引号；内部双引号转义
  if (/[:#@`{}\[\],&*!|>'"%\s]/.test(s) || /^\s|\s$/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }
  return s;
}

/** secret 字段的占位符：`${ENV_NAME}`，绝不输出真实值 */
function secretPlaceholder(envName, fallbackKey) {
  const name = String(envName || '').trim();
  if (name) return '${' + name + '}';
  const k = String(fallbackKey || 'SECRET').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  return '${' + k + '}';
}

/**
 * 把 camelCase / 任意 key 变成环境变量名：testAdminPassword → TEST_ADMIN_PASSWORD
 *
 * ⚠️ 中文 label 会转成空串（非 ASCII 全被剥掉），这时**必须回退**，
 * 否则会生成 `${ACCOUNT_}` 这种看不出是哪条、还会互相撞车的名字。
 * 调用方通过 fallbacks 传候选（如账号名 admin / 手机号），取第一个能转出字的。
 */
function envNameOf(key, prefix, fallbacks) {
  const toSnake = (input) =>
    String(input || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toUpperCase()
      .replace(/^_+|_+$/g, '');

  const candidates = [key].concat(Array.isArray(fallbacks) ? fallbacks : []);
  let body = '';
  for (const c of candidates) {
    const s = toSnake(c);
    if (s) {
      body = s;
      break;
    }
  }
  if (!body) body = 'SECRET';
  return prefix ? String(prefix).toUpperCase() + '_' + body : body;
}

/** 缩进 */
function pad(n) {
  return '  '.repeat(n);
}

/**
 * 生成一行 `key: value`。
 */
function line(indent, key, value) {
  return pad(indent) + key + ': ' + yamlScalar(value);
}

/**
 * 收集本次生成会用到哪些环境变量（写进文件头注释）。
 * @returns {{name: string, what: string}[]}
 */
function collectSecrets(blocks) {
  const out = [];
  const db = blocks.db || {};
  if (db.host || db.database) {
    out.push({ name: 'DB_PASSWORD', what: '数据库密码' });
  }
  const acc = blocks.accounts || {};
  const items = Array.isArray(acc.items) ? acc.items : [];
  for (const it of items) {
    const label = String((it && it.label) || (it && it.account) || 'account').trim();
    // 中文用途名转不出 ASCII，用账号名兜底（如「管理员」→ ACCOUNT_ADMIN）
    const key = envNameOf(label, 'ACCOUNT', [String((it && it.account) || '').trim()]);
    out.push({ name: key, what: '账号「' + label + '」的密码' });
  }
  return out;
}

/**
 * 已勾选积木的填写值（左侧表单填什么这里就有什么，没填的字段不出现）。
 *
 * 每个字段都写成 `string|number|boolean` 的可选值：表单值本来就是这个三样之一，
 * 具体怎么转（数字 / 布尔 / 字符串）由生成器按字段自己判，不在这里收紧。
 *
 * @typedef {object} ConfigBlocks
 * @property {{name?: string, baseUrl?: string, apiPrefix?: string}} [env]
 * @property {{driver?: string, host?: string, port?: string|number, database?: string, user?: string, charset?: string}} [db]
 * @property {{loginPath?: string, userSelector?: string, passwordSelector?: string, submitSelector?: string, defaultAccount?: string, successCheck?: string}} [login]
 * @property {{items?: Array<{label?: string, account?: string}>}} [accounts]
 * @property {{name?: string, headless?: boolean|string, timeoutMs?: string|number, slowMo?: string|number, viewport?: string, retry?: string|number}} [browser]
 * @property {{allureDir?: string, logLevel?: string, screenshotOnFail?: boolean|string}} [report]
 * @property {{items?: Array<string>|string}} [variables]
 */

/**
 * 生成 config.yaml。
 *
 * @param {object} [input]
 * @param {ConfigBlocks} [input.blocks]   已勾选积木的填写值，形如 { env: {...}, db: {...}, ... }
 * @param {string} [input.generatedAt] 时间戳（测试时可注入固定值）
 * @param {string} [input.toolVersion] 平台版本，写进文件头
 * @param {string} [input.commentLang] 'zh' | 'en'，注释语言（默认 zh）
 * @returns {{ok: boolean, code: string, filename: string, warnings: string[], secrets: {name:string,what:string}[]}}
 */
function generateConfig(input = {}) {
  const blocks = input && input.blocks ? input.blocks : {};
  const warnings = [];

  /* ---------- 1. 必选校验 ---------- */
  const env = blocks.env || {};
  if (!String(env.name || '').trim()) {
    warnings.push('缺少「环境标识」：代码里靠它选环境，生成后请补上 env.name');
  }
  if (!String(env.baseUrl || '').trim()) {
    return {
      ok: false,
      code: '',
      filename: 'config.yaml',
      warnings: warnings.concat(['缺少「根地址」：没有 baseUrl 的配置跑不起来，这是必填项']),
      secrets: []
    };
  }

  const secrets = collectSecrets(blocks);
  /**
   * v0.74.1：本地时间，不是 UTC。
   *
   * 原来用 toISOString()，在中国时区会写出比实际早 8 小时的时间戳
   * （用户看到「生成于 04:50」而他 12:50 刚点生成，会以为文件是旧的）。
   */
  const at = String(input.generatedAt || localStamp());
  const ver = String(input.toolVersion || '').trim();
  const envName = String(env.name || 'default').trim();

  /* ---------- 1.5 勾了却没填的块：必须说清楚它不会出现在 YAML 里 ---------- */
  /**
   * 为什么要有这个提示：用户在左侧勾上「数据库连接」，右侧预览里却看不到 db 段
   * （因为必填的 host/database/user 是空的，生成器就不会输出空段）。
   * 没有提示的话，第一反应是「这个功能坏了」。
   */
  const dbIn = blocks.db || {};
  if (blocks.db && !String(dbIn.host || '').trim() && !String(dbIn.database || '').trim()) {
    warnings.push('勾选了「数据库连接」但没填主机和库名 —— YAML 里不会出现 db 段');
  }
  const brIn = blocks.browser || {};
  if (blocks.browser && !String(brIn.name || '').trim() && brIn.timeoutMs === undefined) {
    warnings.push('勾选了「浏览器与超时」但没填任何值 —— YAML 里不会出现 browser 段');
  }
  const rpIn = blocks.report || {};
  if (blocks.report && !Object.keys(rpIn).length) {
    warnings.push('勾选了「报告与日志」但没填任何值 —— YAML 里不会出现 report 段');
  }

  /* ---------- 2. 文件头（含最关键的占位符说明） ---------- */
  const out = [];
  out.push('# ============================================================');
  out.push('# 自动化测试配置 · 环境：' + envName);
  out.push('# 由「测试工作台」' + (ver ? ' v' + ver : '') + ' 生成于 ' + at);
  out.push('# ============================================================');
  out.push('#');
  out.push('# ⚠️ 密码字段是**环境变量占位符**，本文件里没有真实密码。');
  if (secrets.length) {
    out.push('#    运行前请先设置：');
    for (const s of secrets) {
      out.push('#      ' + s.name.padEnd(28) + s.what);
    }
  } else {
    out.push('#    本次没有密码类字段。');
  }
  out.push('#');
  out.push('# 读取示例：');
  out.push('#    Java    Config.get("env.baseUrl")');
  out.push('#    Python  config["env"]["baseUrl"]');
  out.push('#');
  out.push('# 换环境改这一行即可（多份配置各自独立，互不影响）');
  out.push('');

  /* ---------- 3. meta + env ----------
   * 为什么分成 meta 和 env 两段：
   *   版本/时间戳属于「文件自身」，环境地址属于「这一次运行的目标」，
   *   混在一起以后做多环境合并时会打架。
   */
  out.push('meta:');
  out.push(line(1, 'schema', CONFIG_SCHEMA_VERSION));
  out.push(line(1, 'generator', 'test-tool' + (ver ? ' v' + ver : '')));
  out.push(line(1, 'generatedAt', at));
  out.push('');
  out.push('env:');
  out.push(line(1, 'name', envName));
  out.push(line(1, 'baseUrl', env.baseUrl));
  if (String(env.apiPrefix || '').trim()) {
    out.push(line(1, 'apiPrefix', String(env.apiPrefix).trim()));
  }
  out.push('');

  /* ---------- 4. 数据库 ---------- */
  const db = blocks.db || {};
  if (db.host || db.database) {
    out.push('# 数据库：用例取数 / 造数用');
    out.push('db:');
    if (String(db.driver || '').trim()) out.push(line(1, 'driver', String(db.driver).trim()));
    if (String(db.host || '').trim()) out.push(line(1, 'host', String(db.host).trim()));
    if (db.port !== undefined && db.port !== null && String(db.port).trim() !== '') {
      const n = Number(db.port);
      out.push(line(1, 'port', Number.isFinite(n) ? n : String(db.port)));
    }
    if (String(db.database || '').trim()) out.push(line(1, 'database', String(db.database).trim()));
    if (String(db.user || '').trim()) out.push(line(1, 'user', String(db.user).trim()));
    // 密码：永远占位符，忽略传入的明文
    out.push(line(1, 'password', secretPlaceholder('DB_PASSWORD', 'DB_PASSWORD')));
    if (String(db.charset || '').trim()) out.push(line(1, 'charset', String(db.charset).trim()));
    out.push('');
  }

  /* ---------- 4.5 登录页元素（v0.74.4：生成登录辅助靠它） ---------- */
  const lg = blocks.login || {};
  if (String(lg.userSelector || '').trim() || String(lg.passwordSelector || '').trim()) {
    out.push('# 登录页元素：生成的登录辅助类按这些选择器操作');
    out.push('login:');
    if (String(lg.loginPath || '').trim()) out.push(line(1, 'loginPath', String(lg.loginPath).trim()));
    if (String(lg.userSelector || '').trim()) out.push(line(1, 'userSelector', String(lg.userSelector).trim()));
    if (String(lg.passwordSelector || '').trim())
      out.push(line(1, 'passwordSelector', String(lg.passwordSelector).trim()));
    if (String(lg.submitSelector || '').trim()) out.push(line(1, 'submitSelector', String(lg.submitSelector).trim()));
    if (String(lg.defaultAccount || '').trim()) out.push(line(1, 'defaultAccount', String(lg.defaultAccount).trim()));
    if (String(lg.successCheck || '').trim()) out.push(line(1, 'successCheck', String(lg.successCheck).trim()));
    out.push('');
  }

  /* ---------- 5. 账号 ---------- */
  const acc = blocks.accounts || {};
  const accItems = Array.isArray(acc.items) ? acc.items.filter((x) => x && (x.label || x.account)) : [];
  if (accItems.length) {
    // 用途重名只提醒、不拦生成：生成的 accounts 段会出现两个同名键（见 shared/accountLabels.js）
    const dupHint = duplicateAccountKeysHint(accItems);
    if (dupHint) warnings.push(dupHint);
    out.push('# 测试账号：username 来自「网站管理」，password 是环境变量占位符');
    out.push('accounts:');
    for (const it of accItems) {
      const label = accountKeyOf(it) || 'account';
      const account = String(it.account || '').trim();
      // 环境变量名：先试中文保留原名（剥不出 ASCII 时用账号兜底）
      const envKey = envNameOf(label, 'ACCOUNT', [account]);
      out.push(pad(1) + yamlScalar(label) + ':');
      out.push(line(2, 'username', account));
      out.push(line(2, 'password', '${' + envKey + '}'));
    }
    out.push('');
  }

  /* ---------- 6. 浏览器 ---------- */
  const br = blocks.browser || {};
  if (br.name || br.timeoutMs !== undefined || br.headless !== undefined) {
    out.push('# UI 自动化运行参数');
    out.push('browser:');
    if (String(br.name || '').trim()) out.push(line(1, 'name', String(br.name).trim()));
    if (br.headless !== undefined && br.headless !== null && br.headless !== '') {
      out.push(line(1, 'headless', br.headless === true || br.headless === 'true'));
    }
    if (br.timeoutMs !== undefined && br.timeoutMs !== null && String(br.timeoutMs).trim() !== '') {
      const n = Number(br.timeoutMs);
      out.push(line(1, 'timeoutMs', Number.isFinite(n) ? n : String(br.timeoutMs)));
    }
    if (br.slowMo !== undefined && br.slowMo !== null && String(br.slowMo).trim() !== '') {
      const n = Number(br.slowMo);
      out.push(line(1, 'slowMo', Number.isFinite(n) ? n : String(br.slowMo)));
    }
    if (String(br.viewport || '').trim()) out.push(line(1, 'viewport', String(br.viewport).trim()));
    if (br.retry !== undefined && br.retry !== null && String(br.retry).trim() !== '') {
      const n = Number(br.retry);
      out.push(line(1, 'retry', Number.isFinite(n) ? n : String(br.retry)));
    }
    out.push('');
  }

  /* ---------- 7. 报告 ---------- */
  const rp = blocks.report || {};
  if (String(rp.allureDir || '').trim() || String(rp.logLevel || '').trim() || rp.screenshotOnFail !== undefined) {
    out.push('# 报告与日志');
    out.push('report:');
    if (String(rp.allureDir || '').trim()) out.push(line(1, 'allureDir', String(rp.allureDir).trim()));
    if (String(rp.logLevel || '').trim()) out.push(line(1, 'logLevel', String(rp.logLevel).trim()));
    if (rp.screenshotOnFail !== undefined && rp.screenshotOnFail !== null && rp.screenshotOnFail !== '') {
      out.push(line(1, 'screenshotOnFail', rp.screenshotOnFail === true || rp.screenshotOnFail === 'true'));
    }
    out.push('');
  }

  /* ---------- 8. 自定义变量 ---------- */
  const va = blocks.variables || {};
  const vars = Array.isArray(va.items) ? va.items : String(va.items || '').split(/\r?\n/);
  const pairs = [];
  for (const raw of vars) {
    const t = String(raw || '').trim();
    if (!t || t.charAt(0) === '#') continue;
    const eq = t.indexOf('=');
    if (eq <= 0) {
      warnings.push('自定义变量这一行不是 key=value，已跳过：' + t);
      continue;
    }
    pairs.push([t.slice(0, eq).trim(), t.slice(eq + 1).trim()]);
  }
  if (pairs.length) {
    out.push('# 自定义常量');
    out.push('variables:');
    for (const [k, v] of pairs) {
      out.push(line(1, k, v));
    }
    out.push('');
  }

  /* ---------- 9. 收尾 ---------- */
  while (out.length && out[out.length - 1] === '') out.pop();
  const code = out.join('\n') + '\n';

  return {
    ok: true,
    code,
    filename: 'config-' + envName.replace(/[^\w.-]+/g, '-') + '.yaml',
    warnings,
    secrets
  };
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  localStamp,
  yamlScalar,
  secretPlaceholder,
  envNameOf,
  collectSecrets,
  generateConfig
};
