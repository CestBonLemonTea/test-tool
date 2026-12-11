'use strict';

/**
 * 测试执行的「上线结论」三态 —— 纯数据 + 纯函数，零依赖（主进程 / 渲染进程 / node 测试共用）。
 *
 * ============================================================
 * 为什么在 result / conclusion 之外再加这两个字段
 * ============================================================
 * runs 里原来有两样东西：
 *   · result     —— 「正常 / 异常 / 未判定」，说的是**这次跑得怎么样**；
 *   · conclusion —— 自由文本，想到什么写什么。
 * 这两样合起来仍然回答不了「所以这版到底能不能发」：
 *   「异常 3 条，都不影响主流程」和「异常 3 条，正好在支付链路上」在 result 里长得一样，
 *   结论却相反。三态 verdict 就是把这句最要紧的判断从散文里抽出来，变成能筛、能染色的一个值。
 *
 * ============================================================
 * 三条口径（改之前先看这三条）
 * ============================================================
 * 1. **空 = 未判定，不是错误**。「还没人看」是中间态，不是数据坏了：
 *    validateVerdict({}) 必须返回 ok —— 否则每一份旧数据、每一条刚记下来的执行都存不进去。
 * 2. **有条件上线 / 不能上线 必须写条件**。只点一个红点不写遗留问题，
 *    等于「口头说一声不算过」：半年后没人知道当时卡在哪，也没人知道该跟谁。
 * 3. 不认识的值**不静默回落**。这是个三选一的枚举，出现第四个值只能是脏数据 / 写错 key，
 *    保存时拦住并说人话，比悄悄当成「未判定」让用户以为存上了强。
 *
 * 判定只认 data.verdict 一个字段，不猜 conclusion 里的措辞 —— 自然语言不做解析。
 */

/** 三态取值：value 是存库的原值，label 给人看，tone 给 antd Tag 上色（green / orange / red） */
const VERDICTS = [
  { value: 'pass', label: '可上线', tone: 'green' },
  { value: 'conditional', label: '有条件上线', tone: 'orange' },
  { value: 'blocked', label: '不能上线', tone: 'red' }
];

/** 需要写「上线条件」的两态：有条件上线、不能上线 */
const CONDITIONAL_VERDICTS = ['conditional', 'blocked'];

/** 「上线条件」字段的 label —— 报错文案和字段定义共用一份，免得改了字段名报错还叫旧名字 */
const CONDITIONS_LABEL = '上线条件';

/** 取值归一：去空白、转小写；非字符串（null / 数字 / 对象）一律当空 */
function normalize(data) {
  const raw = data && data.verdict;
  if (raw === undefined || raw === null) return '';
  const v = String(raw).trim().toLowerCase();
  return v;
}

/**
 * 这条执行是哪种结论：认得的返回 { value, label, tone }，没写 / 不认得返回 null。
 * 详情页拿它直接画 Tag：`const v = verdictOf(data); if (v) <Tag color={v.tone}>{v.label}</Tag>`。
 */
function verdictOf(data) {
  const v = normalize(data);
  if (!v) return null;
  return VERDICTS.find((x) => x.value === v) || null;
}

/** 是不是「必须写条件」的两态（未判定 / 不认得的值都不算） */
function needsConditions(data) {
  return CONDITIONAL_VERDICTS.indexOf(normalize(data)) >= 0;
}

/** 「上线条件」里的字，去掉空白后还算不算写了东西 */
function conditionsText(data) {
  const raw = data && data.conditions;
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

/**
 * 保存前校验。返回 { ok, error }：error 是给用户看的一句人话（ok 时为空串）。
 *
 * 只在**有结论**时提要求：
 *   · 没写结论          → ok（未判定是合法中间态）
 *   · 可上线            → ok（条件可以不写，写了也不拦）
 *   · 有条件上线 / 不能上线 且没写条件 → 不 ok，说清楚要写什么
 *   · 认不出的值        → 不 ok（不静默降级成未判定）
 */
function validateVerdict(data) {
  const v = normalize(data);
  if (!v) return { ok: true, error: '' };

  const opt = VERDICTS.find((x) => x.value === v);
  if (!opt) {
    const allowed = VERDICTS.map((x) => x.label).join(' / ');
    return { ok: false, error: '上线结论只能是『' + allowed + '』三选一，现在这个值认不出来：' + v };
  }

  if (CONDITIONAL_VERDICTS.indexOf(v) < 0) return { ok: true, error: '' };

  if (conditionsText(data)) return { ok: true, error: '' };

  return {
    ok: false,
    error: '结论是『' + opt.label + '』，必须把遗留问题写进『' + CONDITIONS_LABEL + '』（遗留问题、风险、跟进人；口头说一声不算过）'
  };
}

module.exports = {
  VERDICTS,
  CONDITIONAL_VERDICTS,
  CONDITIONS_LABEL,
  verdictOf,
  needsConditions,
  validateVerdict
};
