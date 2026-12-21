'use strict';
/**
 * jmxEditRules.js —— 「AI 建议应用所选」与手动局部编辑共用的同一份白名单 / 范围（唯一事实源）。
 *
 * 为什么单独拆出来：
 *   · electron/jmx-writeback.js（主进程写盘守门）原本自己在文件里定义这套常量；
 *   · shared/aiPrompts.js（AI 回复解析，主进程与测试都 require）也要按同一套规则清洗模型给的 edit；
 *   · 两者不能各写一份：模型能改的字段必须**恰好等于**手动可改的字段，否则「应用所选」会
 *     悄悄放宽写盘闸门。这里只放纯数据 + 纯函数，不 require electron / fs / path。
 *
 * 字段形状（AI 的 edit 与手动编辑的 edits[] 用同一组键，AI 多一个 `from` 用来核对旧值）：
 *   { kind: 'thread' | 'assertion', index: 非负整数, field: 白名单内的字段名, to: 新值 }
 *   thread   字段：numThreads / rampUp / loops
 *   assertion 字段：value
 */

/** 单次最多 50 条修改（防渲染进程序列化一整份文件过来） */
const MAX_EDITS = 50;
/** 断言值长度上限（字符数） */
const MAX_ASSERTION_LEN = 500;
/** 线程数 / 爬坡 / 循环的整数范围（产品口径，含端点） */
const INT_MIN = 1;
const INT_MAX = 1000000;
/** JMeter 的「永久循环」：LoopController.loops = -1（勾了 infinite 时 JMeter 就写 -1） */
const LOOP_FOREVER = -1;
/** 爬坡允许 0（JMeter 本身允许「不爬坡，立刻全部启动」） */
const RAMPUP_MIN = 0;
/** 超过这个大小的文件不在「局部编辑」范围内（detail 也用同一个口径） */
const MAX_BYTES = 5 * 1024 * 1024;

/** 备份保留策略的**默认值**（用户拍板：默认只留最近 10 份） */
const KEEP_BACKUPS = 10;
const KEEP_MIN = 1;
const KEEP_MAX = 100;

/**
 * 闸 2：显式字段白名单（唯一事实源）
 *
 * 键是前端契约里的 field，值是 jmx 里的 prop 名。
 * 想加字段必须改这里 + 写测试；「顺手多支持一个」就是闸失效的开始。
 */
const EDITABLE_FIELDS = {
  thread: {
    numThreads: 'ThreadGroup.num_threads',
    rampUp: 'ThreadGroup.ramp_time',
    loops: 'LoopController.loops'
  },
  assertion: {
    value: 'Asserion.test_strings'
  }
};

/**
 * 线程组三个字段各自的合法区间（唯一事实源；错误信息也从这里取 desc）。
 *
 *   numThreads  1..1000000
 *   rampUp      0..1000000   （JMeter 允许 ramp=0：不爬坡，立刻起满）
 *   loops       -1（永久循环）或 1..1000000
 *
 * loops 不是「连续区间」：0 非法、-1 合法、-2 以下非法，所以用断言函数而不是 min/max。
 * 注意 loops 的 -1 只是**值**合法；写回时仍只落在该线程组的 main_controller 里
 * （见 jmx-writeback.js 的 findMainController），不会碰到别处的循环控制器。
 */
const THREAD_VALUE_RULE = {
  numThreads: { test: (n) => n >= INT_MIN && n <= INT_MAX, desc: INT_MIN + '..' + INT_MAX },
  rampUp: { test: (n) => n >= RAMPUP_MIN && n <= INT_MAX, desc: RAMPUP_MIN + '..' + INT_MAX },
  loops: { test: (n) => n === LOOP_FOREVER || (n >= INT_MIN && n <= INT_MAX), desc: LOOP_FOREVER + '（永久循环）或 ' + INT_MIN + '..' + INT_MAX }
};

/** 给人类看的一句话：允许改什么（NOT_EDITABLE 的报错文案从这里来） */
function describeAllowed() {
  return '线程组 numThreads/rampUp/loops、响应断言 value';
}

/** 某个 kind.field 是否在白名单里 */
function isEditableField(kind, field) {
  const k = String(kind == null ? '' : kind);
  const f = String(field == null ? '' : field);
  return Object.prototype.hasOwnProperty.call(EDITABLE_FIELDS, k) && Object.prototype.hasOwnProperty.call(EDITABLE_FIELDS[k], f);
}

/** 脱敏占位符：模型看到的文本里 `***` / `host-N` 是打码后的值，不能当成真实改动写回 */
function containsMaskPlaceholder(value) {
  const s = String(value == null ? '' : value);
  return s.indexOf('***') >= 0 || /(?:^|[^A-Za-z0-9])host-\d+(?:$|[^A-Za-z0-9])/.test(s);
}

module.exports = {
  MAX_EDITS,
  MAX_ASSERTION_LEN,
  INT_MIN,
  INT_MAX,
  LOOP_FOREVER,
  RAMPUP_MIN,
  MAX_BYTES,
  KEEP_BACKUPS,
  KEEP_MIN,
  KEEP_MAX,
  EDITABLE_FIELDS,
  THREAD_VALUE_RULE,
  describeAllowed,
  isEditableField,
  containsMaskPlaceholder
};
