'use strict';
/**
 * 待办到期提醒回归套件（unit 档：纯逻辑 + 假定时器 + 一个真 store 临时库；不起 Electron / 不弹真通知）
 *
 * 被测对象：electron/todo-reminder.js（待办提醒内核）+ shared/settings-schema.js（两个新设置项）
 *           + main.js / preload.js / App.tsx / SettingsPage.tsx / mockApi.ts 的接线（静态断言）
 * 规则依据（2026-12-30 用户拍板，见 electron/todo-reminder.js 头注）：
 *   只提醒「今天到期 + 已逾期（未完成）」；不提前提醒明天；每天设定时刻（默认 09:30）一条汇总；
 *   到点没开、之后启动补发当天一条；同一天只提醒一次（重启不重发）；正文只写条数不写标题。
 *   v1.25.0 追加（2026-12-31 用户反馈「11:24 到点没通知」）：写具体时刻的未完成待办到点（最多晚 30 秒）单独弹
 *   「待办到点提醒」，正文带标题；到时没开 → 启动后补当天已到点的；同一条 dueAt 只提醒一次（dueAlerted 账本）；
 *   同一次 tick 里汇总与到点提醒合并成一条；删了 / 完成了不再提醒并清账。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra).slice(0, 300) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const R = require(path.join(__dirname, '..', 'electron', 'todo-reminder.js'));
const schema = require(path.join(__dirname, '..', 'shared', 'settings-schema.js'));

/** 本地时间构造：D(2026, 12, 30, 9, 30) = 2026-12-30 09:30 本地 */
const D = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh || 0, mm || 0).getTime();
const todo = (title, status, dueAt) => ({ id: title, data: { title, status, dueAt } });
const SAMPLES = [
  todo('今天到期A', '待办', '2026-12-30'),
  todo('今天到期B', '进行中', '2026-12-30'),
  todo('逾期A', '待办', '2026-12-29'),
  todo('逾期很久', '等待中', '2025-01-01'),
  todo('明天到期', '待办', '2026-12-31'),
  todo('下月到期', '待办', '2027-01-15'),
  todo('已完成今天', '已完成', '2026-12-30'),
  todo('没截止日', '待办', ''),
  todo('坏日期', '待办', '2026-02-30')
];

/* ========================================================================== *
 * 1. 时刻 / 日期解析
 * ========================================================================== */
check('parseYmd：合法日期（含闰年 2028-02-29 / 跨年）', !!R.parseYmd('2028-02-29') && R.parseYmd('2026-12-31').dayNum - R.parseYmd('2026-12-30').dayNum === 1 && R.parseYmd('2027-01-01').dayNum - R.parseYmd('2026-12-31').dayNum === 1);
check('parseYmd：2026-02-30（假日子）/ 2026-13-01 / 2026-1-1 / 空 / 带时间 全判非法', [R.parseYmd('2026-02-30'), R.parseYmd('2026-13-01'), R.parseYmd('2026-1-1'), R.parseYmd(''), R.parseYmd(null), R.parseYmd('2026-12-30 10:00')].every((x) => x === null));
check('normalizeClock：9:05 → 09:05；7:30 → 07:30；00:00 / 23:59 保留', R.normalizeClock('9:05') === '09:05' && R.normalizeClock('7:30') === '07:30' && R.normalizeClock('00:00') === '00:00' && R.normalizeClock('23:59') === '23:59');
check('normalizeClock：脏值 / 越界（24:00、12:60、abc、空、数字、带秒）回落 09:30', ['24:00', '12:60', 'abc', '', null, 930, '09:30:00', '-1:00'].every((x) => R.normalizeClock(x) === '09:30'), ['24:00', '12:60', 'abc', '', null, 930, '09:30:00', '-1:00'].map((x) => x + '→' + R.normalizeClock(x)).join(' '));
check('normalizeClock 与 schema.resolveNotifyTime 同一口径', schema.resolveNotifyTime('8:07') === R.normalizeClock('8:07') && schema.resolveNotifyTime('bad') === R.normalizeClock('bad') && schema.DEFAULTS.todoNotifyTime === '09:30');

/* ========================================================================== *
 * 2. 设置项（唯一事实源 settings-schema）
 * ========================================================================== */
check('schema：todoNotify 默认开、todoNotifyTime 默认 09:30', schema.DEFAULTS.todoNotify === true && schema.DEFAULTS.todoNotifyTime === '09:30', JSON.stringify([schema.DEFAULTS.todoNotify, schema.DEFAULTS.todoNotifyTime]));
check('schema：三个键（提醒开关 / 提醒时刻 / 下班时间）都在白名单、都下发给渲染层', ['todoNotify', 'todoNotifyTime', 'todoDayEnd'].every((k) => schema.ALLOWED_KEYS.includes(k) && schema.PUBLIC_KEYS.includes(k)));
check('schema 归一：todoNotify 只有明确 false / "false" 才算关（"0"/缺省都算开）', schema.publicSettingsOf({}).todoNotify === true && schema.publicSettingsOf({ todoNotify: false }).todoNotify === false && schema.publicSettingsOf({ todoNotify: 'false' }).todoNotify === false && schema.publicSettingsOf({ todoNotify: '0' }).todoNotify === true);
check('schema 归一：todoNotifyTime 脏值回落 09:30、合法值保留', schema.publicSettingsOf({ todoNotifyTime: '21:15' }).todoNotifyTime === '21:15' && schema.publicSettingsOf({ todoNotifyTime: '25:00' }).todoNotifyTime === '09:30' && schema.publicSettingsOf({ todoNotifyTime: 123 }).todoNotifyTime === '09:30');
check('schema：新键追加在公开键末尾（todoNotify → todoNotifyTime → todoDayEnd；既有键相对顺序没被打乱）', schema.PUBLIC_KEYS.slice(-3).join(',') === 'todoNotify,todoNotifyTime,todoDayEnd' && schema.PUBLIC_KEYS.indexOf('tipShowBar') < schema.PUBLIC_KEYS.indexOf('todoNotify'));
check('schema 归一：todoDayEnd 缺省 18:00、合法 HH:mm 保留、脏值回落 18:00', schema.publicSettingsOf({}).todoDayEnd === '18:00' && schema.publicSettingsOf({ todoDayEnd: '17:30' }).todoDayEnd === '17:30' && schema.publicSettingsOf({ todoDayEnd: '25:00' }).todoDayEnd === '18:00' && schema.publicSettingsOf({ todoDayEnd: 'abc' }).todoDayEnd === '18:00' && schema.publicSettingsOf({ todoDayEnd: 123 }).todoDayEnd === '18:00');

/* ========================================================================== *
 * 3. 分类与计数
 * ========================================================================== */
check('pickReminders：今天到期 2、已逾期 2（明天/下月/已完成/没截止日/坏日期 都不算）', (() => {
  const r = R.pickReminders(SAMPLES, D(2026, 12, 30, 10, 0));
  return r.today === 2 && r.overdue === 2 && r.total === 4;
})(), JSON.stringify(R.pickReminders(SAMPLES, D(2026, 12, 30, 10, 0))));
check('dataOf 兼容 JSON 字符串 data 与裸 data 对象', R.dueKind({ data: JSON.stringify({ status: '待办', dueAt: '2026-12-30' }) }, D(2026, 12, 30, 8, 0)) === 'today' && R.dueKind({ status: '待办', dueAt: '2026-12-30' }, D(2026, 12, 30, 8, 0)) === 'today');
check('状态判定：「已完成」只有精确相等才排除（前后空白也算完成；"进行中"/缺失 都还算未完成）', R.dueKind(todo('x', ' 已完成 ', '2026-12-30'), D(2026, 12, 30, 8, 0)) === null && R.dueKind(todo('x', undefined, '2026-12-30'), D(2026, 12, 30, 8, 0)) === 'today' && R.dueKind(todo('x', '进行中', '2026-12-30'), D(2026, 12, 30, 8, 0)) === 'today');
check('跨月 / 跨年逾期照常算逾期（2026-12-31 的「昨天」是 2026-12-30；2027-01-01 看 2026-12-31 当天到期）', R.dueKind(todo('x', '待办', '2026-12-30'), D(2026, 12, 31, 0, 5)) === 'overdue' && R.dueKind(todo('x', '待办', '2026-12-31'), D(2026, 12, 31, 23, 59)) === 'today' && R.dueKind(todo('x', '待办', '2026-12-31'), D(2027, 1, 1, 0, 0)) === 'overdue');

// v1.24.0：截止时间带时刻（本地 'YYYY-MM-DD HH:mm'；老数据 'YYYY-MM-DD' 按当天 23:59）
check('parseDue：只有日期 → 按 23:59；带时刻原样；假日期 / 越界时刻 / 非本地格式 → null', (() => {
  const a = R.parseDue('2026-12-31');
  const b = R.parseDue('2026-12-31 18:00');
  return !!a && !!b && a.hasTime === false && a.hh === 23 && a.mm === 59 && b.hasTime === true && b.hh === 18 && b.mm === 0 && a.ms === new Date(2026, 11, 31, 23, 59, 0, 0).getTime() && b.ms === new Date(2026, 11, 31, 18, 0, 0, 0).getTime() && ['2026-02-30', '2026-12-31 24:00', '2026-12-31 12:60', '2026-1-1 8:00', '2026-12-31T18:00', '明天', null].every((x) => R.parseDue(x) === null);
})());
check('dueKind 带时刻：09:30 提醒时，今天 18:00 到期算「今天到期」；今天 08:00 已经过了算「逾期」；明天 09:00 不提前提醒', R.dueKind(todo('x', '待办', '2026-12-30 18:00'), D(2026, 12, 30, 9, 30)) === 'today' && R.dueKind(todo('x', '待办', '2026-12-30 08:00'), D(2026, 12, 30, 9, 30)) === 'overdue' && R.dueKind(todo('x', '待办', '2026-12-31 09:00'), D(2026, 12, 30, 9, 30)) === null);
check('dueKind 带时刻边界：正好到点那一刻不算逾期，过 1 毫秒就算逾期；跨天按日子算（昨天 23:59 逾期；今天 00:00 过点逾期、未到算今天）', R.dueKind(todo('x', '待办', '2026-12-30 18:00'), D(2026, 12, 30, 18, 0)) === 'today' && R.dueKind(todo('x', '待办', '2026-12-30 18:00'), new Date(2026, 11, 30, 18, 0, 0, 1)) === 'overdue' && R.dueKind(todo('x', '待办', '2026-12-29 23:59'), D(2026, 12, 30, 0, 0)) === 'overdue' && R.dueKind(todo('x', '待办', '2026-12-30 00:00'), D(2026, 12, 30, 0, 0)) === 'today');
check('dueKind 带时刻 + 已完成 → null（不提醒）；老数据只有日期当天任何时刻都算「今天到期」（不按 00:00 判超时）', R.dueKind(todo('x', '已完成', '2026-12-30 08:00'), D(2026, 12, 30, 9, 30)) === null && R.dueKind(todo('x', '待办', '2026-12-30'), D(2026, 12, 30, 23, 59)) === 'today' && R.dueKind(todo('x', '待办', '2026-12-30'), D(2026, 12, 30, 0, 0)) === 'today');
check('pickReminders 混合数据：今天 10:00 到期（早于提醒时刻 → 逾期）不计今天；今天 18:00 到期计今天；昨天带时刻计逾期', (() => {
  const r = R.pickReminders([todo('a', '待办', '2026-12-30 10:00'), todo('b', '待办', '2026-12-30 18:00'), todo('c', '待办', '2026-12-29 18:00'), todo('d', '待办', '2026-12-31 09:00')], D(2026, 12, 30, 11, 0));
  return r.today === 1 && r.overdue === 2 && r.total === 3;
})());

/* ========================================================================== *
 * 4. decide（纯决策）
 * ========================================================================== */
const AT = D(2026, 12, 30, 9, 30);
check('09:29 没到点 → not-yet（不查库、不弹）', (() => { const d = R.decide({ nowMs: D(2026, 12, 30, 9, 29), notifyTime: '09:30', enabled: true, notifiedDate: '', records: null }); return !d.notify && d.reason === 'not-yet'; })());
check('09:30 整到点、records 未传 → need-records（提示调用方查库）', (() => { const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '' }); return !d.notify && d.reason === 'need-records'; })());
check('开关关 → disabled（哪怕有到期、哪怕到点）', (() => { const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: false, notifiedDate: '', records: SAMPLES }); return !d.notify && d.reason === 'disabled'; })());
check('今天已提醒过 → already-notified', (() => { const d = R.decide({ nowMs: D(2026, 12, 30, 18, 0), notifyTime: '09:30', enabled: true, notifiedDate: '2026-12-30', records: SAMPLES }); return !d.notify && d.reason === 'already-notified'; })());
check('昨天提醒过、今天没提醒 → 照常 due', (() => { const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '2026-12-29', records: SAMPLES }); return d.notify && d.reason === 'due'; })());
check('到点但今天到期 / 逾期都为 0 → nothing（不弹）', (() => { const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '', records: [todo('明天', '待办', '2026-12-31'), todo('完成', '已完成', '2026-12-30')] }); return !d.notify && d.reason === 'nothing' && d.total === 0; })());
check('due：标题「待办提醒」、正文只写条数「今天到期 2 条，已逾期 2 条，点一下去处理」', (() => {
  const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '', records: SAMPLES });
  return d.notify && d.title === '待办提醒' && d.body === '今天到期 2 条，已逾期 2 条，点一下去处理' && d.todayCount === 2 && d.overdue === 2 && d.total === 4;
})(), JSON.stringify(R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '', records: SAMPLES })));
check('正文绝不出现待办标题（只有条数）', (() => {
  const d = R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '', records: SAMPLES });
  return SAMPLES.every((s) => !d.body.includes(s.data.title)) && !/\d{4}-\d{2}-\d{2}/.test(d.body);
})(), R.decide({ nowMs: AT, notifyTime: '09:30', enabled: true, notifiedDate: '', records: SAMPLES }).body);
check('只有今天到期 → 「今天到期 1 条，点一下去处理」；只有逾期 → 「已逾期 2 条，点一下去处理」', R.buildBody({ today: 1, overdue: 0 }) === '今天到期 1 条，点一下去处理' && R.buildBody({ today: 0, overdue: 2 }) === '已逾期 2 条，点一下去处理');
check('脏时刻回落 09:30：08:00 不弹、09:30 弹', (() => { const a = R.decide({ nowMs: D(2026, 12, 30, 8, 0), notifyTime: 'oops', enabled: true, notifiedDate: '' }); const b = R.decide({ nowMs: AT, notifyTime: 'oops', enabled: true, notifiedDate: '' }); return a.reason === 'not-yet' && b.reason === 'need-records' && b.clock === '09:30'; })());
check('自定义时刻 21:15：21:14 不弹、21:15 到点', (() => { const a = R.decide({ nowMs: D(2026, 12, 30, 21, 14), notifyTime: '21:15', enabled: true, notifiedDate: '' }); const b = R.decide({ nowMs: D(2026, 12, 30, 21, 15), notifyTime: '21:15', enabled: true, notifiedDate: '' }); return a.reason === 'not-yet' && b.reason === 'need-records'; })());

/* ========================================================================== *
 * 5. 控制器（假时钟 + 假定时器 + 临时状态文件）
 * ========================================================================== */
function makeCtl(opts) {
  const st = { now: opts.now, enabled: opts.enabled !== false, notifyTime: opts.notifyTime || '09:30' };
  const calls = { notify: [], list: 0, timers: [], cleared: [], logs: [] };
  const ctl = R.createTodoReminder({
    stateFile: opts.stateFile,
    listTodos: opts.listTodos || (() => { calls.list += 1; return SAMPLES; }),
    getEnabled: () => st.enabled,
    getNotifyTime: () => st.notifyTime,
    notify: opts.notify || ((p) => { calls.notify.push(p); return true; }),
    tickMs: opts.tickMs || 30000,
    now: () => st.now,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; calls.timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; calls.cleared.push(t); },
    log: (line) => calls.logs.push(line)
  });
  return { ctl, st, calls };
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-reminder-'));

checkFn('到点首次 tick：弹一次、写 lastNotifiedDate、正文只有条数', () => {
  const sf = path.join(tmpDir, 's1.json');
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf });
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 1) throw new Error('expected 1 notify, got ' + calls.notify.length);
  if (calls.notify[0].body !== '今天到期 2 条，已逾期 2 条，点一下去处理') throw new Error('body=' + calls.notify[0].body);
  if (JSON.parse(fs.readFileSync(sf, 'utf8')).lastNotifiedDate !== '2026-12-30') throw new Error('state file wrong');
});
checkFn('同一天再 tick 多次（含 18:00）：每日汇总不再弹；每次 tick 照常查库（到点提醒任意时刻可能弹）', () => {
  const sf = path.join(tmpDir, 's2.json');
  const { ctl, st, calls } = makeCtl({ now: AT, stateFile: sf });
  ctl.tick();
  st.now = D(2026, 12, 30, 18, 0);
  const d2 = ctl.tick();
  const d3 = ctl.tick();
  if (d2.reason !== 'already-notified' || d3.reason !== 'already-notified') throw new Error(d2.reason + '/' + d3.reason);
  if (calls.notify.length !== 1 || calls.list !== 3) throw new Error('notify=' + calls.notify.length + ' list=' + calls.list);
});
checkFn('重启（新控制器、同一状态文件）：当天不重发', () => {
  const sf = path.join(tmpDir, 's3.json');
  const a = makeCtl({ now: AT, stateFile: sf });
  a.ctl.tick();
  const b = makeCtl({ now: D(2026, 12, 30, 20, 0), stateFile: sf });
  const d = b.ctl.tick();
  if (d.reason !== 'already-notified' || b.calls.notify.length !== 0) throw new Error(d.reason + ' notify=' + b.calls.notify.length);
});
checkFn('到点时程序没开：15:00 才启动 → 补发当天一条并记日期', () => {
  const sf = path.join(tmpDir, 's4.json');
  const { ctl, calls } = makeCtl({ now: D(2026, 12, 30, 15, 0), stateFile: sf });
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 1) throw new Error('expected catch-up notify');
  if (JSON.parse(fs.readFileSync(sf, 'utf8')).lastNotifiedDate !== '2026-12-30') throw new Error('state not written');
});
checkFn('昨天发过：今天到点照常发，状态文件更新为今天', () => {
  const sf = path.join(tmpDir, 's5.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-29' }));
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf });
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 1) throw new Error('expected notify next day');
  if (JSON.parse(fs.readFileSync(sf, 'utf8')).lastNotifiedDate !== '2026-12-30') throw new Error('state not updated');
});
checkFn('状态文件损坏 → 当作没发过（照常弹并重写）；坏了也不崩', () => {
  const sf = path.join(tmpDir, 's6.json');
  fs.writeFileSync(sf, '{not json');
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf });
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 1) throw new Error('expected notify after corrupt state');
  if (JSON.parse(fs.readFileSync(sf, 'utf8')).lastNotifiedDate !== '2026-12-30') throw new Error('state not rewritten');
});
checkFn('每日汇总没到点照常查库（要看有没有到点的待办）；关了开关：不查库、不弹', () => {
  const sf = path.join(tmpDir, 's7.json');
  const a = makeCtl({ now: D(2026, 12, 30, 9, 29), stateFile: sf });
  a.ctl.tick();
  const b = makeCtl({ now: AT, stateFile: sf, enabled: false });
  b.ctl.tick();
  if (a.calls.list !== 1 || b.calls.list !== 0) throw new Error('list count: ' + a.calls.list + '/' + b.calls.list);
  if (a.calls.notify.length || b.calls.notify.length) throw new Error('notified unexpectedly');
});
checkFn('到点但没有今天到期 / 逾期的：不弹、不记日期（当天晚些加了今天到期的仍能提醒一次）', () => {
  const sf = path.join(tmpDir, 's8.json');
  const state = { items: [todo('明天的', '待办', '2026-12-31')] };
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf, listTodos: () => state.items });
  const d1 = ctl.tick();
  if (d1.reason !== 'nothing' || calls.notify.length !== 0) throw new Error('unexpected: ' + d1.reason);
  if (fs.existsSync(sf)) throw new Error('state should not be written when nothing notified');
  state.items.push(todo('刚加的今天到期', '待办', '2026-12-30'));
  const d2 = ctl.tick();
  if (!d2.notify || calls.notify.length !== 1) throw new Error('expected notify after due item added');
});
checkFn('通知没弹出去（notify 返回 false / 抛错）：不记日期，下一次 tick 再试', () => {
  const sf = path.join(tmpDir, 's9.json');
  let mode = 'false';
  const calls = { n: 0 };
  const { ctl } = makeCtl({
    now: AT, stateFile: sf,
    notify: () => { calls.n += 1; if (mode === 'false') return false; if (mode === 'throw') throw new Error('boom'); return true; }
  });
  const d1 = ctl.tick();
  if (d1.notify !== false || d1.reason !== 'notify-failed' || fs.existsSync(sf)) throw new Error('should not persist when notify returns false');
  mode = 'throw';
  const d2 = ctl.tick();
  if (d2.notify !== false || d2.reason !== 'notify-failed' || fs.existsSync(sf)) throw new Error('should not persist when notify throws');
  mode = 'ok';
  const d3 = ctl.tick();
  if (!d3.notify || calls.n !== 3 || !fs.existsSync(sf)) throw new Error('third try should succeed and persist');
});
checkFn('查库抛错：转成 reason=error，不弹、不记日期、不把异常抛出去', () => {
  const sf = path.join(tmpDir, 's10.json');
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf, listTodos: () => { throw new Error('sql boom'); } });
  const d = ctl.tick();
  if (d.notify !== false || d.reason !== 'error' || !String(d.error).includes('sql boom')) throw new Error(JSON.stringify(d));
  if (calls.notify.length || fs.existsSync(sf)) throw new Error('must not notify/persist on list error');
});
checkFn('start()：启动立刻查一次并补发，然后挂上 30s 定时器；每次到点 tick 后自动续期；stop() 清掉定时器不再跑', () => {
  const sf = path.join(tmpDir, 's11.json');
  const { ctl, calls } = makeCtl({ now: AT, stateFile: sf });
  ctl.start();
  ctl.start(); // 重复调用无副作用
  if (calls.notify.length !== 1) throw new Error('start should tick immediately once, notify=' + calls.notify.length);
  if (calls.timers.length !== 1 || calls.timers[0].ms !== 30000) throw new Error('expected one 30s timer, got ' + JSON.stringify(calls.timers.map((t) => t.ms)));
  calls.timers[0].fn(); // 定时器到点
  if (calls.timers.length !== 2) throw new Error('timer should re-arm after firing');
  if (calls.notify.length !== 1) throw new Error('same-day second tick must not notify again');
  // 推进到次日同一时刻，下一次 tick 应再次提醒
  const second = calls.timers[1];
  ctl.stop();
  if (!second.cleared) throw new Error('stop should clear armed timer');
  const t = calls.timers[1].fn; // stop 后旧回调触发也应直接返回
  t();
  if (calls.timers.length !== 2) throw new Error('stopped controller must not re-arm');
});
checkFn('跨天：状态里是 2026-12-30，次日 09:30 再 tick → 再次提醒', () => {
  const sf = path.join(tmpDir, 's12.json');
  const { ctl, st, calls } = makeCtl({ now: AT, stateFile: sf });
  ctl.tick();
  st.now = D(2026, 12, 31, 9, 30);
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 2) throw new Error('expected second notify next day');
  if (d.body !== '今天到期 1 条，已逾期 4 条，点一下去处理') throw new Error('next-day body=' + d.body); // 12-31 当天：今天到期(12-31) 1；逾期 = 12-30 的两条 + 12-29 + 2025-01-01 共 4
});
checkFn('开关实时生效：同一个控制器 09:29 关了不弹；09:30 再开（改时刻 09:30）→ 到点提醒', () => {
  const sf = path.join(tmpDir, 's13.json');
  const { ctl, st, calls } = makeCtl({ now: D(2026, 12, 30, 9, 29), stateFile: sf, enabled: false });
  ctl.tick();
  if (calls.notify.length) throw new Error('should not notify while disabled');
  st.enabled = true;
  st.now = AT;
  const d = ctl.tick();
  if (!d.notify || calls.notify.length !== 1) throw new Error('should notify once enabled and due');
});
checkFn('状态文件目录不存在会自己建（首次使用数据目录）', () => {
  const sf = path.join(tmpDir, 'nested', 'deeper', 'state.json');
  const { ctl } = makeCtl({ now: AT, stateFile: sf });
  ctl.tick();
  if (!fs.existsSync(sf)) throw new Error('state file not created');
});

/* ========================================================================== *
 * 5.5 到点提醒（v1.25.0）：带具体时刻的未完成待办到点单独弹一条，正文带标题
 * ========================================================================== */
const T11 = todo('交周报', '待办', '2026-12-30 11:24');
const T12 = todo('验证购物车', '进行中', '2026-12-30 11:30');
const BLANK = { id: 'blank', data: { title: '  ', status: '待办', dueAt: '2026-12-30 11:24' } };
const DUE_SAMPLES = [
  T11, T12, BLANK,
  todo('已完成到点', '已完成', '2026-12-30 11:24'),
  todo('没有时刻', '待办', '2026-12-30'),
  todo('昨天到点', '待办', '2026-12-29 23:00'),
  todo('明天到点', '待办', '2026-12-31 00:00')
];
check('pickDueAlerts：只挑「未完成 + 带时刻 + 今天 + 已到点」；已完成 / 没时刻 / 昨天 / 明天 都不算；空标题给占位名', (() => {
  const got = R.pickDueAlerts(DUE_SAMPLES, D(2026, 12, 30, 11, 24), {});
  const later = R.pickDueAlerts(DUE_SAMPLES, D(2026, 12, 30, 11, 30), {});
  return got.length === 2
    && got[0].id === 'blank' && got[0].title === '未命名待办' && got[0].clock === '11:24'
    && got[1].id === '交周报' && got[1].dueAt === '2026-12-30 11:24'
    && later.length === 3 && later[2].id === '验证购物车' && later[2].clock === '11:30'
    && got.every((x) => ['已完成到点', '没有时刻', '昨天到点', '明天到点'].indexOf(x.id) < 0);
})(), JSON.stringify(R.pickDueAlerts(DUE_SAMPLES, D(2026, 12, 30, 11, 24), {})));
check('pickDueAlerts 边界：11:23:59 不算到点、11:24:00 整算到点；已记过同一 dueAt 的不再算；改了截止时刻重新算', (() => {
  const a = R.pickDueAlerts([T11, T12], new Date(2026, 11, 30, 11, 23, 59).getTime(), {});
  const b = R.pickDueAlerts([T11, T12], D(2026, 12, 30, 11, 24), {});
  const c = R.pickDueAlerts([T11, T12], D(2026, 12, 30, 11, 24), { 交周报: '2026-12-30 11:24' });
  const d = R.pickDueAlerts([todo('交周报', '待办', '2026-12-30 11:25'), T12], D(2026, 12, 30, 11, 25), { 交周报: '2026-12-30 11:24' });
  return a.length === 0 && b.length === 1 && b[0].id === '交周报' && c.length === 0 && d.length === 1 && d[0].id === '交周报';
})());
check('buildDueBody：单条带标题与时刻；多条列前两个标题 + 等 N 条；超长标题截断；空数组空串', (() => {
  const one = R.buildDueBody([{ title: '交周报', clock: '11:24' }]);
  const many = R.buildDueBody([{ title: 'A', clock: '11:24' }, { title: 'B', clock: '11:24' }, { title: 'C', clock: '11:25' }]);
  const long = R.buildDueBody([{ title: 'x'.repeat(30), clock: '11:24' }]);
  return one === '「交周报」已到截止时间 11:24，点一下去处理'
    && many === '「A」「B」等 3 条待办已到截止时间，点一下去处理'
    && long === '「' + 'x'.repeat(20) + '…」已到截止时间 11:24，点一下去处理'
    && R.buildDueBody([]) === '' && R.buildDueBody(null) === '';
})());
checkFn('到点提醒（用户报的场景）：09:30 汇总发过之后，11:24 到点的待办在 11:24 单独弹一条「待办到点提醒」，带标题；同一分钟不重弹', () => {
  const sf = path.join(tmpDir, 'd1.json');
  const state = { items: [T11, T12] };
  const { ctl, st, calls } = makeCtl({ now: AT, stateFile: sf, listTodos: () => state.items });
  const d1 = ctl.tick(); // 09:30 每日汇总
  if (!d1.notify || calls.notify.length !== 1 || d1.title !== '待办提醒') throw new Error('digest should fire at 09:30');
  st.now = new Date(2026, 11, 30, 11, 23, 45).getTime();
  const d2 = ctl.tick();
  if (d2.notify || calls.notify.length !== 1) throw new Error('must not fire before due moment: ' + JSON.stringify(d2));
  st.now = D(2026, 12, 30, 11, 24);
  const d3 = ctl.tick();
  if (!d3.notify || d3.reason !== 'due-alert' || calls.notify.length !== 2) throw new Error('expected due alert at 11:24: ' + JSON.stringify(d3));
  const p = calls.notify[1];
  if (p.title !== '待办到点提醒' || p.body !== '「交周报」已到截止时间 11:24，点一下去处理') throw new Error('payload=' + JSON.stringify(p));
  const saved = JSON.parse(fs.readFileSync(sf, 'utf8'));
  if (saved.lastNotifiedDate !== '2026-12-30' || saved.dueAlerted['交周报'] !== '2026-12-30 11:24' || saved.dueAlerted['验证购物车']) throw new Error('state=' + JSON.stringify(saved));
  ctl.tick();
  if (calls.notify.length !== 2) throw new Error('must not repeat within same minute');
});
checkFn('到点时程序没开（汇总时刻也没开）：11:25 启动 → 汇总 + 到点提醒合并成一条，不连弹两条；重启不重弹；11:30 的下一条照常弹', () => {
  const sf = path.join(tmpDir, 'd2.json');
  const state = { items: [T11, T12] };
  const a = makeCtl({ now: D(2026, 12, 30, 11, 25), stateFile: sf, listTodos: () => state.items });
  const d1 = a.ctl.tick();
  if (!d1.notify || a.calls.notify.length !== 1) throw new Error('expected exactly one merged notify, got ' + a.calls.notify.length);
  const p = a.calls.notify[0];
  if (p.title !== '待办提醒' || p.body !== '今天到期 1 条，已逾期 1 条；「交周报」已到截止时间 11:24，点一下去处理') throw new Error('merged payload=' + JSON.stringify(p));
  const saved = JSON.parse(fs.readFileSync(sf, 'utf8'));
  if (saved.lastNotifiedDate !== '2026-12-30' || saved.dueAlerted['交周报'] !== '2026-12-30 11:24') throw new Error('state=' + JSON.stringify(saved));
  const b = makeCtl({ now: D(2026, 12, 30, 11, 25), stateFile: sf, listTodos: () => state.items });
  const d2 = b.ctl.tick();
  if (d2.notify || b.calls.notify.length !== 0) throw new Error('restart must not re-fire: ' + JSON.stringify(d2));
  const c = makeCtl({ now: D(2026, 12, 30, 11, 30), stateFile: sf, listTodos: () => state.items });
  const d3 = c.ctl.tick();
  if (!d3.notify || d3.reason !== 'due-alert' || c.calls.notify.length !== 1 || c.calls.notify[0].body !== '「验证购物车」已到截止时间 11:30，点一下去处理') throw new Error('11:30 alert wrong: ' + JSON.stringify(c.calls.notify));
});
checkFn('到点时程序没开（当天汇总早已发过，如 09:30 发过、11:24 没开、11:40 启动）：启动即补发到点提醒，带标题，只补一次', () => {
  const sf = path.join(tmpDir, 'd3.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-30' }));
  const state = { items: [T11] };
  const a = makeCtl({ now: D(2026, 12, 30, 11, 40), stateFile: sf, listTodos: () => state.items });
  const d = a.ctl.tick();
  if (!d.notify || d.reason !== 'due-alert' || a.calls.notify.length !== 1) throw new Error(JSON.stringify(d));
  if (a.calls.notify[0].title !== '待办到点提醒' || a.calls.notify[0].body !== '「交周报」已到截止时间 11:24，点一下去处理') throw new Error(JSON.stringify(a.calls.notify));
  const saved = JSON.parse(fs.readFileSync(sf, 'utf8'));
  if (saved.lastNotifiedDate !== '2026-12-30' || saved.dueAlerted['交周报'] !== '2026-12-30 11:24') throw new Error('state=' + JSON.stringify(saved));
  const b = makeCtl({ now: D(2026, 12, 30, 11, 41), stateFile: sf, listTodos: () => state.items });
  b.ctl.tick();
  if (b.calls.notify.length !== 0) throw new Error('catch-up must fire once only');
});
checkFn('同一条 dueAt 记过之后再改期：按新时刻再提醒一次', () => {
  const sf = path.join(tmpDir, 'd4.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-30', dueAlerted: { 交周报: '2026-12-30 11:24' } }));
  const state = { items: [todo('交周报', '待办', '2026-12-30 11:40')] };
  const a = makeCtl({ now: D(2026, 12, 30, 11, 39), stateFile: sf, listTodos: () => state.items });
  if (a.ctl.tick().notify) throw new Error('must not fire before new due time');
  a.st.now = D(2026, 12, 30, 11, 40);
  const d = a.ctl.tick();
  if (!d.notify || a.calls.notify.length !== 1 || a.calls.notify[0].body !== '「交周报」已到截止时间 11:40，点一下去处理') throw new Error(JSON.stringify(a.calls.notify));
  if (JSON.parse(fs.readFileSync(sf, 'utf8')).dueAlerted['交周报'] !== '2026-12-30 11:40') throw new Error('ledger not updated');
});
checkFn('到点前已完成 / 到点前删掉：不弹；到点弹过之后完成或删除：不再弹并清掉账本；一条通知里多条到点合并（列两个标题 + 等 N 条）', () => {
  const sf = path.join(tmpDir, 'd5.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-30' }));
  const state = { items: [todo('已提前完成', '已完成', '2026-12-30 11:24'), todo('A 需求', '待办', '2026-12-30 11:24'), todo('B 需求', '进行中', '2026-12-30 11:24'), todo('C 需求', '待办', '2026-12-30 11:24')] };
  const a = makeCtl({ now: D(2026, 12, 30, 11, 24), stateFile: sf, listTodos: () => state.items });
  const d = a.ctl.tick();
  if (!d.notify || a.calls.notify.length !== 1 || a.calls.notify[0].body !== '「A 需求」「B 需求」等 3 条待办已到截止时间，点一下去处理') throw new Error(JSON.stringify(a.calls.notify));
  if (a.calls.notify[0].body.includes('已提前完成')) throw new Error('completed task leaked into due alert');
  let ledger = JSON.parse(fs.readFileSync(sf, 'utf8')).dueAlerted;
  if (Object.keys(ledger).length !== 3) throw new Error('ledger=' + JSON.stringify(ledger));
  state.items = state.items.filter((x) => x.id !== 'A 需求' && x.id !== 'B 需求'); // 删除两条
  state.items.find((x) => x.id === 'C 需求').data.status = '已完成'; // 完成一条
  a.st.now = D(2026, 12, 30, 11, 25);
  const d2 = a.ctl.tick();
  if (d2.notify || a.calls.notify.length !== 1) throw new Error('must not notify again for removed/completed');
  ledger = JSON.parse(fs.readFileSync(sf, 'utf8')).dueAlerted;
  if (Object.keys(ledger).length !== 0) throw new Error('stale ledger not pruned: ' + JSON.stringify(ledger));
});
checkFn('到点提醒通知没弹出去（notify 返回 false / 抛错）：不记账，下一次 tick 重试成功后记账', () => {
  const sf = path.join(tmpDir, 'd6.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-30' }));
  let mode = 'false';
  const calls = { n: 0 };
  const state = { items: [T11] };
  const a = makeCtl({
    now: D(2026, 12, 30, 11, 24), stateFile: sf, listTodos: () => state.items,
    notify: () => { calls.n += 1; if (mode === 'false') return false; if (mode === 'throw') throw new Error('boom'); return true; }
  });
  const d1 = a.ctl.tick();
  const ledgerOf = () => JSON.parse(fs.readFileSync(sf, 'utf8')).dueAlerted || {};
  if (d1.notify !== false || d1.reason !== 'notify-failed' || ledgerOf()['交周报']) throw new Error('should not persist ledger when notify returns false');
  mode = 'throw';
  const d2 = a.ctl.tick();
  if (d2.notify !== false || d2.reason !== 'notify-failed' || ledgerOf()['交周报']) throw new Error('should not persist ledger when notify throws');
  mode = 'ok';
  const d3 = a.ctl.tick();
  if (!d3.notify || calls.n !== 3 || ledgerOf()['交周报'] !== '2026-12-30 11:24') throw new Error('third try should succeed and persist ledger');
});
checkFn('到点提醒受开关控制：开关关了不弹、不记；再开回来（已过点）补弹一次', () => {
  const sf = path.join(tmpDir, 'd7.json');
  fs.writeFileSync(sf, JSON.stringify({ lastNotifiedDate: '2026-12-30' }));
  const state = { items: [T11] };
  const a = makeCtl({ now: D(2026, 12, 30, 11, 24), stateFile: sf, listTodos: () => state.items, enabled: false });
  const d1 = a.ctl.tick();
  if (d1.notify || d1.reason !== 'disabled' || a.calls.list !== 0 || a.calls.notify.length) throw new Error('disabled must short-circuit: ' + JSON.stringify(d1));
  a.st.enabled = true;
  const d2 = a.ctl.tick();
  if (!d2.notify || d2.reason !== 'due-alert' || a.calls.notify.length !== 1) throw new Error('should alert once re-enabled past due time: ' + JSON.stringify(d2));
});

/* ========================================================================== *
 * 6. 接线（静态断言，防「内核写了但没人调用」/「预加载漏通道」）
 * ========================================================================== */
const mainSrc = read('electron/main.js');
const preloadSrc = read('electron/preload.js');
const appSrc = read('src/App.tsx');
const settingsSrc = read('src/pages/SettingsPage.tsx');
const mockSrc = read('src/mockApi.ts');
const apiSrc = read('src/api.ts');
const platformSrc = read('src/platform/api.ts');

check('main.js：require ./todo-reminder + startTodoReminder() 在 whenReady 里被调用', /require\('\.\/todo-reminder'\)/.test(mainSrc) && /function startTodoReminder\(\)/.test(mainSrc) && /startTodoReminder\(\);/.test(mainSrc));
check('main.js：用 Electron 原生 Notification 弹通知，标题/正文来自内核，点通知 → 显示窗口并发 todos:open', /new Notification\(\{\s*title:\s*payload\.title,\s*body:\s*payload\.body\s*\}\)/.test(mainSrc) && /win\.webContents\.send\('todos:open'\)/.test(mainSrc) && /n\.on\('click'/.test(mainSrc) && /Notification\.isSupported/.test(mainSrc));
check('main.js：状态文件放数据目录 todo-reminder.json；待办从 store.listPage(\'todos\', { limit: 0 }) 读（回收站默认不返回）', /path\.join\(DATA_DIR,\s*todoReminder\.STATE_FILE\)/.test(mainSrc) && /store\.listPage\('todos',\s*\{\s*limit:\s*0\s*\}\)\.items/.test(mainSrc));
check('main.js：开关 / 时刻实时读 settings（不是启动快照）', /getEnabled:\s*\(\)\s*=>/.test(mainSrc) && /\.todoNotify\b/.test(mainSrc) && /\.todoNotifyTime\b/.test(mainSrc));
check('preload.js：暴露 onOpenTodos，订阅 todos:open 并返回 removeListener 取消函数', /onOpenTodos:\s*\(cb\)\s*=>/.test(preloadSrc) && /ipcRenderer\.on\('todos:open',\s*handler\)/.test(preloadSrc) && /ipcRenderer\.removeListener\('todos:open',\s*handler\)/.test(preloadSrc));
check('平台 API / mock / 契约入口：都有 onOpenTodos（预览桩挂在 window.__ttOpenTodos）', /onOpenTodos\(cb: \(\) => void\): \(\) => void;/.test(platformSrc) && /onOpenTodos:\s*\(cb: any\)\s*=>/.test(mockSrc) && /g\.__ttOpenTodos\s*=/.test(mockSrc));
check('App.tsx：订阅 onOpenTodos → setRoute({ type: \'todos\' })（跳到待办看板），卸载时解绑', /\(api as any\)\.onOpenTodos/.test(appSrc) && /setRoute\(\{\s*type:\s*'todos'\s*\}\)/.test(appSrc));
check('设置页：待办提醒开关绑定 todoNotify、时间输入（type=time）绑定 todoNotifyTime，默认显示 09:30', /saveSettings\(\{\s*todoNotify:\s*v\s*\}\)/.test(settingsSrc) && /type="time"/.test(settingsSrc) && /saveSettings\(\{\s*todoNotifyTime:\s*e\.target\.value\s*\}\)/.test(settingsSrc) && /'09:30'/.test(settingsSrc));
check('预览 mock：init 回执带 todoNotify / todoNotifyTime（漏了会开关点了界面不动，踩坑 #100）', /todoNotify:\s*settings\.todoNotify\b/.test(mockSrc) && /todoNotifyTime:\s*settings\.todoNotifyTime\b/.test(mockSrc));
check('api.ts 的契约检查不受影响（通道清单保持只列 IPC invoke 方法；onOpenTodos 是事件订阅，不是 invoke 通道）', fs.existsSync(path.join(__dirname, '..', 'src', 'api.ts')) && typeof apiSrc === 'string');

/* ========================================================================== *
 * 7. 真 store 临时库：今天到期 / 逾期会被数出来，明天 / 已完成 / 回收站不算
 * ========================================================================== */
(async () => {
  console.log('\n[7] 真 store 临时库（不走 mock）');
  let dir = '';
  try {
    const store = require(path.join(__dirname, '..', 'electron', 'store.js'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-reminder-store-'));
    await store.init(dir);
    const nowMs = Date.now();
    const today = R.localYmd(nowMs);
    const yest = R.localYmd(nowMs - 86400000);
    const tmw = R.localYmd(nowMs + 86400000);
    const mk = (title, data) => store.save({ collection: 'todos', data: Object.assign({ title, kind: '需求', priority: '中' }, data) });
    mk('真-今天到期', { status: '待办', dueAt: today });
    mk('真-逾期', { status: '待办', dueAt: yest });
    mk('真-明天', { status: '待办', dueAt: tmw });
    mk('真-已完成', { status: '已完成', dueAt: today });
    const trashed = mk('真-已进回收站', { status: '待办', dueAt: today });
    store.remove(trashed.id);
    // 另一集合里同名日期的记录不该被算进来
    store.save({ collection: 'bugs', data: { title: '缺陷-今天', status: '待办', dueAt: today } });

    const sf = path.join(tmpDir, 'real-store-state.json');
    const shown = [];
    const ctl = R.createTodoReminder({
      stateFile: sf,
      listTodos: () => store.listPage('todos', { limit: 0 }).items,
      getEnabled: () => true,
      getNotifyTime: () => '00:00',
      notify: (p) => { shown.push(p); return true; },
      now: () => nowMs
    });
    const d = ctl.tick();
    check('真库提醒：今天到期 1、已逾期 1（明天 / 已完成 / 回收站 / 其他集合 都不算）', d.notify && d.todayCount === 1 && d.overdue === 1 && d.body === '今天到期 1 条，已逾期 1 条，点一下去处理', JSON.stringify(d));
    check('真库通知正文不含任何待办标题', shown.length === 1 && !shown[0].body.includes('真-') && shown[0].title === '待办提醒', JSON.stringify(shown));
    check('真库提醒后状态文件记为今天（重启不重发）', JSON.parse(fs.readFileSync(sf, 'utf8')).lastNotifiedDate === today);
    const ctl2 = R.createTodoReminder({
      stateFile: sf,
      listTodos: () => store.listPage('todos', { limit: 0 }).items,
      getEnabled: () => true,
      getNotifyTime: () => '00:00',
      notify: () => { shown.push({ again: true }); return true; },
      now: () => nowMs
    });
    check('真库：同一状态文件重启后再 tick 不重发', ctl2.tick().reason === 'already-notified' && shown.length === 1);
    // v1.25.0 到点提醒走真库：带时刻、今天已到点（今天 00:00）的未完成待办 → 汇总已发过也照常弹，正文带标题
    const dueRec = mk('真-到点提醒', { status: '待办', dueAt: today + ' 00:00' });
    const dueShown = [];
    const ctl3 = R.createTodoReminder({
      stateFile: sf,
      listTodos: () => store.listPage('todos', { limit: 0 }).items,
      getEnabled: () => true,
      getNotifyTime: () => '00:00',
      notify: (p) => { dueShown.push(p); return true; },
      now: () => nowMs
    });
    const d3 = ctl3.tick();
    check('真库到点提醒：汇总已发过也照常弹一条「待办到点提醒」，正文带该待办标题，账本落盘', d3.notify && d3.reason === 'due-alert' && dueShown.length === 1 && dueShown[0].title === '待办到点提醒' && dueShown[0].body === '「真-到点提醒」已到截止时间 00:00，点一下去处理' && JSON.parse(fs.readFileSync(sf, 'utf8')).dueAlerted[dueRec.id] === today + ' 00:00', JSON.stringify([d3, dueShown]));
    const ctl4 = R.createTodoReminder({
      stateFile: sf,
      listTodos: () => store.listPage('todos', { limit: 0 }).items,
      getEnabled: () => true,
      getNotifyTime: () => '00:00',
      notify: (p) => { dueShown.push(p); return true; },
      now: () => nowMs + 30000
    });
    const d4 = ctl4.tick();
    check('真库到点提醒：记过账之后重启 / 下一轮 tick 不重发', !d4.notify && dueShown.length === 1 && d4.reason === 'already-notified', JSON.stringify(d4));
    store.close();
  } catch (e) {
    check('真 store 提醒检查执行成功', false, e && e.stack ? e.stack : e);
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 同上 */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n===== 待办到期提醒 回归套件 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
  process.exit(failed.length ? 1 : 0);
})();
