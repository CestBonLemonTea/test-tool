'use strict';
/**
 * 待办到期提醒内核（v1.23.0）——零 Electron 依赖，纯 Node，单测可直接 require。
 *
 * 规则（用户 2026-12-30 拍板）：
 *   · 只提醒两类未完成待办：**今天到期**、**已逾期**；不提前提醒「明天到期」。
 *     截止时间有两种写法（v1.24.0 起支持时刻，本地时间，不存时区）：
 *       - 'YYYY-MM-DD HH:mm'：过了这个时刻就算逾期；当天还没到算今天到期（到点前提醒一次，如 09:30 提醒今天 18:00 到期）；
 *       - 'YYYY-MM-DD'（老数据 / 只选了日期）：按当天 23:59 截止，当天一整天都算今天到期。
 *     口径与看板 TodoBoardPage.dueInfo 一致：状态 === '已完成' 不提醒；没填截止时间 / 格式非法不提醒。
 *   · 每天在设定时刻（默认 09:30，本地时间）只发**一条汇总**通知；到点时程序没开，之后启动补发（仍是当天一条）。
 *   · 同一天发过就不再发：数据目录 todo-reminder.json 记 lastNotifiedDate，重启不重发。
 *   · 通知正文只说条数，不列待办标题（锁屏上看到的也只是条数）。
 *   · 关了开关 / 今天没有今天到期或逾期的待办 → 不弹、不记日期（关了再开、或者下午新加了今天到期的，当天到点后仍会提醒一次）。
 *
 * 主进程接线在 electron/main.js 的 startTodoReminder()：
 *   listTodos 读 store.listPage('todos', { limit: 0 }).items（已自动滤掉回收站），
 *   开关 / 时刻实时读 settings.todoNotify / settings.todoNotifyTime。
 */

const fs = require('fs');
const path = require('path');
// 时刻归一与设置项共用同一份实现（settings-schema 是零 Node 依赖纯模块，主进程 / 渲染层都能 require）
const { resolveNotifyTime } = require('../shared/settings-schema');

const DEFAULT_TIME = '09:30';
/** 主进程多久看一次表：30 秒足够（分钟级精度），每次只在「已到点且今天没提醒过」时才查库 */
const TICK_MS = 30 * 1000;
const STATE_FILE = 'todo-reminder.json';
const TITLE = '待办提醒';

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 严格解析 'YYYY-MM-DD'：格式对 + 是真实存在的日子（2026-02-30 不算）→ { y, m, d, dayNum }。
 * dayNum 用 UTC 口径的「第几天」，只拿来做日期差，避开夏令时 23h / 25h 的坑。
 */
function parseYmd(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw == null ? '' : raw).trim());
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d, dayNum: Math.round(dt.getTime() / 86400000) };
}

/**
 * 解析截止时间：'YYYY-MM-DD' 或 'YYYY-MM-DD HH:mm'（本地时间）→ { y, m, d, dayNum, hasTime, hh, mm, ms }。
 * 日期 / 时刻必须是真实存在的值，否则 null。只有日期时 hh=23 mm=59 ms=当天 23:59:00.000（本地）。
 */
function parseDue(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(String(raw == null ? '' : raw).trim());
  if (!m) return null;
  const ymd = parseYmd(m[1] + '-' + m[2] + '-' + m[3]);
  if (!ymd) return null;
  const hasTime = m[4] !== undefined;
  const hh = hasTime ? +m[4] : 23;
  const mm = hasTime ? +m[5] : 59;
  if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return null;
  const ms = new Date(ymd.y, ymd.m - 1, ymd.d, hh, mm, 0, 0).getTime();
  return { y: ymd.y, m: ymd.m, d: ymd.d, dayNum: ymd.dayNum, hasTime, hh, mm, ms };
}

/** 本地日期 'YYYY-MM-DD' */
function localYmd(nowMs) {
  const dt = new Date(nowMs);
  return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
}

/** 本地时刻 'HH:mm'（24 小时制，零填充，字符串比较即时间先后） */
function localHm(nowMs) {
  const dt = new Date(nowMs);
  return pad2(dt.getHours()) + ':' + pad2(dt.getMinutes());
}

/**
 * 归一提醒时刻：'H:mm' / 'HH:mm'，0<=时<=23、0<=分<=59 → 'HH:mm'；脏值回落 fallback（缺省 09:30）。
 * 实现只有一份：shared/settings-schema.js 的 resolveNotifyTime（设置项归一也用它与渲染层 / 自检同口径）。
 */
function normalizeClock(raw, fallback) {
  return resolveNotifyTime(raw, fallback);
}

/** 取一条记录的 data 对象（兼容对象 / JSON 字符串 / 直接就是 data 的裸对象） */
function dataOf(rec) {
  if (!rec || typeof rec !== 'object') return {};
  let d = rec.data !== undefined ? rec.data : rec;
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch (e) {
      d = null;
    }
  }
  return d && typeof d === 'object' ? d : {};
}

/**
 * 一条待办属于哪类提醒：'today' | 'overdue' | null（不提醒）。
 * 已完成 → null；截止时间格式非法 → null；截止日在明天及以后 → null（不提前提醒明天）。
 * 带时刻的：更早的日子 / 今天已过时刻 → overdue；今天还没到 → today。
 */
function dueKind(rec, nowMs) {
  const d = dataOf(rec);
  if (String(d.status == null ? '' : d.status).trim() === '已完成') return null;
  const due = parseDue(d.dueAt);
  if (!due) return null;
  const now = parseYmd(localYmd(nowMs));
  if (!now) return null;
  const diff = due.dayNum - now.dayNum;
  if (diff < 0) return 'overdue';
  if (diff === 0) {
    if (!due.hasTime) return 'today';
    return nowMs > due.ms ? 'overdue' : 'today';
  }
  return null;
}

/** 数出今天到期 / 已逾期各多少条（回收站里的记录由调用方的 listTodos 先行滤掉） */
function pickReminders(records, nowMs) {
  let today = 0;
  let overdue = 0;
  for (const rec of Array.isArray(records) ? records : []) {
    const k = dueKind(rec, nowMs);
    if (k === 'today') today += 1;
    else if (k === 'overdue') overdue += 1;
  }
  return { today, overdue, total: today + overdue };
}

/** 通知正文：只写条数，不写标题 */
function buildBody(r) {
  const parts = [];
  if (r.today > 0) parts.push('今天到期 ' + r.today + ' 条');
  if (r.overdue > 0) parts.push('已逾期 ' + r.overdue + ' 条');
  return parts.join('，') + '，点一下去处理';
}

/**
 * 是否该提醒（纯函数，不碰磁盘 / 不弹通知）。
 *
 * @param {{nowMs:number, notifyTime?:string, enabled?:boolean, notifiedDate?:string, records?:object[]|null}} input
 *   records 不传 / null：只做开关与时刻的短路判断，返回 reason='need-records' 表示「该查库了」。
 * @returns {{notify:boolean, reason:string, today:string, clock:string, todayCount:number, overdue:number, total:number, title:string, body:string}}
 *   reason: disabled | already-notified | not-yet | nothing | due | need-records
 */
function decide(input) {
  const { nowMs, notifyTime, enabled, notifiedDate, records } = input || {};
  const clock = normalizeClock(notifyTime);
  const today = localYmd(nowMs);
  const base = { notify: false, reason: '', today, clock, todayCount: 0, overdue: 0, total: 0, title: '', body: '' };
  if (enabled === false) return Object.assign(base, { reason: 'disabled' });
  if (notifiedDate === today) return Object.assign(base, { reason: 'already-notified' });
  if (localHm(nowMs) < clock) return Object.assign(base, { reason: 'not-yet' });
  if (records === undefined || records === null) return Object.assign(base, { reason: 'need-records' });
  const r = pickReminders(records, nowMs);
  base.todayCount = r.today;
  base.overdue = r.overdue;
  base.total = r.total;
  if (!r.total) return Object.assign(base, { reason: 'nothing' });
  return Object.assign(base, { notify: true, reason: 'due', title: TITLE, body: buildBody(r) });
}

/**
 * @typedef {object} ReminderOptions
 * @property {() => object[]} listTodos   返回全部未删除待办（回收站里不返回）
 * @property {() => boolean} getEnabled
 * @property {() => string} getNotifyTime
 * @property {(msg: {title: string, body: string}) => (boolean|void)} notify  返回 false 表示没弹出去（不记日期，下次再试）
 * @property {string} [stateFile]         lastNotifiedDate 落盘位置；不传 = 只记内存（测试用）
 * @property {number} [tickMs]
 * @property {() => number} [now]
 * @property {(fn: () => void, ms: number) => any} [setTimer]
 * @property {(t: any) => void} [clearTimer]
 * @property {(line: string) => void} [log]
 * @property {boolean} [unref]            定时器 unref（单测里不拖住事件循环）
 */

/**
 * 控制器：把 decide 接到真实定时器 / 通知回调 / 状态文件上。
 *
 * @param {ReminderOptions} [opts]
 */
function createTodoReminder(opts) {
  const o = /** @type {ReminderOptions} */ (opts || {});
  const now = o.now || (() => Date.now());
  const setTimer = o.setTimer || setTimeout;
  const clearTimer = o.clearTimer || clearTimeout;
  const tickMs = Number(o.tickMs) > 0 ? Number(o.tickMs) : TICK_MS;
  const log = o.log || (() => {});
  const stateFile = o.stateFile || '';
  let memoryDate = '';
  let timer = null;
  let running = false;

  function readNotifiedDate() {
    if (memoryDate) return memoryDate;
    if (!stateFile) return '';
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      memoryDate = j && typeof j.lastNotifiedDate === 'string' ? j.lastNotifiedDate : '';
    } catch (e) {
      memoryDate = '';
    }
    return memoryDate;
  }

  function writeNotifiedDate(ymd) {
    memoryDate = ymd;
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ lastNotifiedDate: ymd }), 'utf8');
    } catch (e) {
      // 落盘失败只记日志：内存里已经记住，进程活着不会再重复弹；重启后最多再提醒一次
      log('state write failed: ' + ((e && e.message) || e));
    }
  }

  /** 检查一次并（该弹就）弹。返回 decide 的结论；出错不抛，转成 reason='error' / 'notify-failed' */
  function tick() {
    try {
      const nowMs = now();
      const enabled = o.getEnabled() !== false;
      const notifyTime = o.getNotifyTime();
      const notifiedDate = readNotifiedDate();
      const pre = decide({ nowMs, notifyTime, enabled, notifiedDate });
      if (pre.reason !== 'need-records') return pre;
      let records;
      try {
        records = o.listTodos();
      } catch (e) {
        const msg = (e && e.message) || String(e);
        log('list todos failed: ' + msg);
        return Object.assign(pre, { reason: 'error', error: msg });
      }
      const d = decide({ nowMs, notifyTime, enabled, notifiedDate, records });
      if (!d.notify) return d;
      let shown;
      try {
        shown = o.notify({ title: d.title, body: d.body });
      } catch (e) {
        const msg = (e && e.message) || String(e);
        log('notify failed: ' + msg);
        return Object.assign(d, { notify: false, reason: 'notify-failed', error: msg });
      }
      if (shown === false) return Object.assign(d, { notify: false, reason: 'notify-failed' });
      writeNotifiedDate(d.today);
      log('notified ' + d.today + ': today=' + d.todayCount + ', overdue=' + d.overdue);
      return d;
    } catch (e) {
      const msg = (e && e.message) || String(e);
      log('tick failed: ' + msg);
      return { notify: false, reason: 'error', error: msg };
    }
  }

  function arm() {
    if (!running) return;
    timer = setTimer(() => {
      if (!running) return;
      tick();
      arm();
    }, tickMs);
    if (o.unref && timer && typeof timer.unref === 'function') timer.unref();
  }

  /** 启动：立刻查一次（补发），然后每 tickMs 查一次。重复调用无副作用 */
  function start() {
    if (running) return;
    running = true;
    tick();
    arm();
  }

  function stop() {
    running = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  return { tick, start, stop, readNotifiedDate };
}

module.exports = {
  DEFAULT_TIME,
  TICK_MS,
  STATE_FILE,
  TITLE,
  parseYmd,
  parseDue,
  localYmd,
  localHm,
  normalizeClock,
  dataOf,
  dueKind,
  pickReminders,
  buildBody,
  decide,
  createTodoReminder
};
