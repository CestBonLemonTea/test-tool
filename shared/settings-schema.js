'use strict';
/**
 * settings-schema.js —— 设置项的**唯一事实源**（v0.95.0 内部重构）。
 *
 * ============================================================
 * 为什么要有这个文件
 * ============================================================
 * 重构前，一个设置从「界面能改」到「真的生效」要经过 3 处手写清单：
 *   ① electron/ipc/ipc-settings.js 的 allowed 白名单（29 个键的长数组）
 *   ② electron/main.js 的 DEFAULT_SETTINGS（31 个键的默认值对象）
 *   ③ electron/shared-helpers.js 的 publicSettings()（下发哪些键 + 每键归一）
 * 三处都手写，漏一处的表现不是报错，而是「设置了不生效」——最难查的那类。
 * 现在这三处全部从本文件派生，加一个设置只需要在这里加一行，
 * 再在渲染层读它（第 ④ 处消费者仍然是手写的，那个跑不掉也不用跑掉）。
 *
 * ============================================================
 * 这里**不放**什么（刻意留了边界）
 * ============================================================
 * · hasPin —— 由 settings.pin 派生，是业务逻辑（和 PIN 通道的语义绑定），
 *   留在 shared-helpers.publicSettings() 里；
 * · workspaceDir 推导出的 7 个子目录 —— 推导在 electron/workspace-derive.js
 *   （要读磁盘、要建目录），这里只负责「把 settings.casesDir 归一成字符串」；
 * · encryptionAvailable 之类的运行环境探测 —— 和设置项无关，留在原地；
 * · 四个「会被真的执行」的路径（jmeterPath / pythonPath / mvnPath / javaHome）
 *   的**实质校验** —— 它要 fs.statSync 判存在性、要复用 assertCommandPath 判 cmd
 *   注入、要返回 EXEC_NOT_FOUND / EXEC_NOT_A_FILE 这类错误码，这些全在
 *   electron/shared-helpers.js 的 checkExecSetting() 里，一个字都没动。
 *   本文件只用 exec: true 标记「这 4 个键要走那条通道」，
 *   键集与 EXEC_SETTING_RULES 是否一致由 scripts/selfcheck.cjs 兜着。
 *
 * ============================================================
 * 为什么是纯逻辑（零 Node 依赖）
 * ============================================================
 * shared/ 下的模块会被前端 import（踩坑 #121：带 require('fs') 的 shared 模块
 * 一被 src/ 引用就构建失败）。本文件只有 require('./weatherFx')，
 * 那个也是零依赖的纯算术模块，所以将来渲染层想直接读默认值也不会炸。
 */

const { resolveKind, normalizeDensity } = require('./weatherFx');

/* ============================================================
 * 一、归一小工具（每一个都必须与搬迁前的表达式**逐字等价**）
 * ============================================================ */

/** `settings.x || ''` —— 空串 / null / undefined / 0 全部回落（老写法就是这么宽） */
const orStr = (def) => (v) => v || def;

/** `settings.x === undefined ? def : settings.x` —— **不做任何类型转换**，undefined 才补默认 */
const keepOr = (def) => (v) => (v === undefined ? def : v);

/** `settings.x !== false` —— 只有明确的 false 才算关 */
const notFalse = (v) => v !== false;

/** 枚举收口：只认一个值，其余一律回落 */
const oneOf = (only, fallback) => (v) => (v === only ? only : fallback);

/**
 * 提示停留时长（秒，3~20）：脏值回落 5（v0.91.7 从 8 下调），
 * 和 DEFAULT_SETTINGS / 前端 SkinCard 的 normalizeTipPrefs 对齐。
 *
 * 从 electron/shared-helpers.js 原样搬到这里（函数体一个字没改）——
 * 它是「归一」，按这次重构的划法归 schema 管。
 */
const TIP_SECONDS_MIN = 3;
const TIP_SECONDS_MAX = 20;
const TIP_SECONDS_DEFAULT = 5;

function resolveTipSeconds(raw) {
  const n = Math.round(Number(raw));
  if (!isFinite(n) || n <= 0) return TIP_SECONDS_DEFAULT;
  return Math.max(TIP_SECONDS_MIN, Math.min(TIP_SECONDS_MAX, n));
}

/** 待办每日提醒时刻默认值（本地时间 'HH:mm'，v1.23.0） */
const NOTIFY_TIME_DEFAULT = '09:30';
/** 待办默认截止时刻 / 下班时间（本地时间 'HH:mm'，v1.24.0）：没交代时刻的截止日期按它补齐，「下班前」也按它 */
const DAY_END_TIME_DEFAULT = '18:00';

/**
 * 归一提醒时刻：'H:mm' / 'HH:mm'，0<=时<=23、0<=分<=59 → 'HH:mm'；其余（含空串 / 脏值）回落 fallback。
 * 主进程的提醒内核（electron/todo-reminder.js）也 require 这一份，别在别处再抄一份。
 */
function resolveNotifyTime(raw, fallback) {
  const fb = fallback || NOTIFY_TIME_DEFAULT;
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(raw == null ? '' : raw));
  if (!m) return fb;
  const h = +m[1];
  const mi = +m[2];
  if (h > 23 || mi > 59) return fb;
  return String(h).padStart(2, '0') + ':' + m[2];
}

/* ============================================================
 * 二、设置项表
 *
 * 字段说明：
 *   type      仅供人和自检读的说明性类型（不做运行时校验）
 *   default   DEFAULT_SETTINGS 里的默认值（DEFAULTS 由它派生）
 *   normalize 读出来下发给界面时的归一（publicSettingsOf 用它）
 *   public    是否下发给渲染层（缺省 = 下发）
 *   writable  是否能通过 settings:set 写库（缺省 = 能）
 *   exec      是否属于「会被真的执行」的路径（走 checkExecSetting，缺省 = 否）
 *
 * **键的顺序 = 搬迁前 publicSettings() 返回对象的键顺序**，
 * 这样连 JSON 序列化出来的字节都一样，对比脚本可以逐字比。
 * ============================================================ */
const SETTINGS = {
  /* ---------- 路径（用户可配，空串 = 走自动探测 / 走工作区推导）---------- */
  projectDir: { type: 'string', default: '', normalize: orStr('') },
  javaHome: { type: 'string', default: '', normalize: orStr(''), exec: true },
  pythonPath: { type: 'string', default: '', normalize: orStr(''), exec: true },
  mvnPath: { type: 'string', default: '', normalize: orStr(''), exec: true },

  /* ---------- 皮肤：主题色 / 背景图 / 蒙版 ---------- */
  themeColor: { type: 'string', default: 'purple', normalize: orStr('purple') },
  bgImage: { type: 'string', default: '', normalize: orStr('') },
  // 面板透明度：只补 undefined，越界值原样下发（滑杆自己夹，老行为就是这样）
  bgOpacity: { type: 'number', default: 85, normalize: keepOr(85) },
  bgTextMode: { type: 'string', default: 'auto', normalize: orStr('auto') },
  bgOverlay: { type: 'number', default: 35, normalize: keepOr(35) },
  bgOverlayColor: { type: 'string', default: 'dark', normalize: oneOf('light', 'dark') },

  /* ---------- 安全 / 行为 ---------- */
  // 这两个前端要原样显示「自动锁定 10 分钟」，undefined 就让它 undefined（不补默认）
  autoLockMinutes: { type: 'number', default: 10, normalize: (v) => v },
  clipboardClearSeconds: { type: 'number', default: 30, normalize: (v) => v },
  openCopyPassword: { type: 'boolean', default: true, normalize: notFalse },
  // 备份保留份数：1..100 的整数由 store.setBackupKeep() 收（写库时 + 启动时各一次），
  // 这里只补 undefined，不自己再夹一遍（夹就变成两套事实源了）
  backupKeep: { type: 'number', default: 10, normalize: keepOr(10) },
  // 每日自动备份开关：只认明确的 false（含导入的字符串 "false"）；不写 lastBackup 的关闭
  autoBackup: { type: 'boolean', default: true, normalize: (v) => v !== false && v !== 'false' },
  closeAction: { type: 'string', default: 'tray', normalize: oneOf('quit', 'tray') },

  /* ---------- 工作区（1 级 + 7 个 2 级子目录，推导在 workspace-derive.js）---------- */
  workspaceDir: { type: 'string', default: '', normalize: orStr('') },
  casesDir: { type: 'string', default: '', normalize: orStr('') },
  jmxDir: { type: 'string', default: '', normalize: orStr('') },
  reportDir: { type: 'string', default: '', normalize: orStr('') },
  allureDir: { type: 'string', default: '', normalize: orStr('') },
  kbDir: { type: 'string', default: '', normalize: orStr('') },
  notesDir: { type: 'string', default: '', normalize: orStr('') },

  /* ---------- 环境 / 当前站点 ---------- */
  jmeterPath: { type: 'string', default: '', normalize: orStr(''), exec: true },
  // 全局当前环境（sites 记录 id）。空串 = 还没选，界面照实显示「未选环境」——不能兜默认
  currentSiteId: { type: 'string', default: '', normalize: orStr('') },
  jmeterHideConsole: { type: 'boolean', default: true, normalize: notFalse },

  /* ---------- 特效 / 提示条 ---------- */
  // 脏值（'SNOW' / 删掉的档位）一律变 none，收口在 shared/weatherFx.js 的 resolveKind
  weatherFx: { type: 'string', default: 'none', normalize: (v) => resolveKind(v) },
  // 密度 30~200 的整数，脏值回落 100（老用户不动就是老观感）
  weatherFxDensity: { type: 'number', default: 100, normalize: (v) => normalizeDensity(v) },
  tipDurationSeconds: { type: 'number', default: TIP_SECONDS_DEFAULT, normalize: (v) => resolveTipSeconds(v) },
  // 只有明确的 false（含字符串 'false'）才算关；缺键 / 脏值都按开（老配置保持老观感）
  tipShowBar: { type: 'boolean', default: true, normalize: (v) => v !== false && v !== 'false' },

  /* ---------- 待办到期提醒（v1.23.0，主进程定时读；新键追加在公开键末尾，不打乱既有键顺序）---------- */
  // 只有明确的 false（含字符串 'false'）才算关；缺键 / 脏值按开
  todoNotify: { type: 'boolean', default: true, normalize: (v) => v !== false && v !== 'false' },
  // 每天几点提醒（本地时间 'HH:mm'）；脏值回落 09:30
  todoNotifyTime: { type: 'string', default: NOTIFY_TIME_DEFAULT, normalize: (v) => resolveNotifyTime(v) },
  // 下班时间（本地时间 'HH:mm'）：待办只设了日期没设时刻时的默认截止时刻；识别到「下班前」也按它；脏值回落 18:00
  todoDayEnd: { type: 'string', default: DAY_END_TIME_DEFAULT, normalize: (v) => resolveNotifyTime(v, DAY_END_TIME_DEFAULT) },

  /* ============================================================
   * 三、两个**故意**不在白名单里的内部键
   *
   * · pin —— PIN 只能走 pin:set 通道（带旧 PIN 校验 + 试错节流），
   *          能从 settings:set 直接写 = 绕过整套 PIN 保护，所以 writable: false；
   * · trayHintShown —— 「首次缩托盘提示过一次」的纯内部标记，界面不该改。
   * 它们仍然要默认值（新装要给初值），所以在 SETTINGS 里、在 DEFAULTS 里，
   * 但不在 ALLOWED_KEYS 里，也不下发给渲染层。
   * ============================================================ */
  trayHintShown: {
    type: 'boolean',
    default: false,
    public: false,
    writable: false,
    normalize: notFalse,
    why: '托盘提示只显示过一次的内部标记，界面不该改'
  },
  pin: {
    type: 'string|null',
    default: null,
    public: false,
    writable: false,
    normalize: (v) => v,
    why: 'PIN 只能走 pin:set 通道（要旧 PIN 校验 + 试错节流），从 settings:set 可写等于绕过保护'
  }
};

/* ============================================================
 * 四、派生
 * ============================================================ */

const KEYS = Object.keys(SETTINGS);

/** 默认值对象：`settings = Object.assign({}, DEFAULTS, saved)` 用它 */
const DEFAULTS = {};
for (const k of KEYS) DEFAULTS[k] = SETTINGS[k].default;

/** 能通过 settings:set 写库的键（= 搬迁前 ipc-settings.js 里那个 allowed 数组） */
const ALLOWED_KEYS = KEYS.filter((k) => SETTINGS[k].writable !== false);

/** 下发给渲染层的键（= 搬迁前 publicSettings() 返回的那些键，顺序也一致） */
const PUBLIC_KEYS = KEYS.filter((k) => SETTINGS[k].public !== false);

/** 「会被真的执行」的路径键（键集必须与 shared-helpers.EXEC_SETTING_RULES 一致） */
const EXEC_KEYS = KEYS.filter((k) => SETTINGS[k].exec === true);

/** 在白名单之外、但确实要有默认值的内部键 */
const INTERNAL_KEYS = KEYS.filter((k) => SETTINGS[k].writable === false);

/**
 * 把一批「用户提交的 patch」归一成可以直接用的值。
 *
 * 注意：**settings:set 的写库路径不用它**。
 * 老实现是「写库存原值、读出来再归一」（publicSettings 归一），
 * 改成写库就归一等于悄悄改了库里存的内容（比如 closeAction 存的是 'nonsense'，
 * 归一后会变成 'tray'），那不是「行为零变化」。这个函数是给
 * 「需要一份干净的设置快照」的调用方（测试、对比脚本、将来的导入预览）用的。
 *
 * 原型污染（patch.__proto__ / constructor）在这里天然无效：
 * 只认 SETTINGS 自己的键，patch 里多出来的键一律丢掉。
 *
 * @param {object} patch
 * @returns {object} 只含 SETTINGS 里的键（未知键丢弃）
 */
function normalizeAll(patch) {
  const src = patch && typeof patch === 'object' ? patch : {};
  const out = {};
  for (const k of KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    const spec = SETTINGS[k];
    out[k] = spec.normalize ? spec.normalize(src[k]) : src[k];
  }
  return out;
}

/**
 * 下发用的设置快照（搬迁前 publicSettings() 的主体）。
 *
 * 业务派生（hasPin 之类）**不在这里**，由调用方补 —— 见 shared-helpers.publicSettings()。
 *
 * @param {object} settings 活对象（loadSettings() 会整体替换，所以不缓存）
 * @returns {object} 键顺序与搬迁前完全一致
 */
function publicSettingsOf(settings) {
  const out = {};
  for (const k of PUBLIC_KEYS) {
    const spec = SETTINGS[k];
    out[k] = spec.normalize ? spec.normalize(settings[k]) : settings[k];
  }
  return out;
}

module.exports = {
  SETTINGS,
  KEYS,
  DEFAULTS,
  ALLOWED_KEYS,
  PUBLIC_KEYS,
  EXEC_KEYS,
  INTERNAL_KEYS,
  normalizeAll,
  publicSettingsOf,
  resolveTipSeconds,
  TIP_SECONDS_MIN,
  TIP_SECONDS_MAX,
  TIP_SECONDS_DEFAULT,
  resolveNotifyTime,
  NOTIFY_TIME_DEFAULT,
  DAY_END_TIME_DEFAULT
};
