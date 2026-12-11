'use strict';

/**
 * 「外发策略」—— 一条记录能不能发给模型 / 外部服务。纯数据 + 纯函数，零依赖。
 *
 * ============================================================
 * 为什么默认是「脱敏后可外发」而不是「可外发」
 * ============================================================
 * 没写策略的老数据占绝大多数。默认给「可外发」等于把库里所有真实地址、账号、SQL
 * 一次性划成能外发的——出事的时候没人记得自己「没勾过」。默认取保守那一档，
 * 想放开的人自己改，说不通的才需要解释。
 *
 * 另外：这是**声明**，不是脱敏实现。本工具是纯本地的，这里只回答
 * 「这条记录属于哪一档、能不能发」，真正打码的地方各自读 policyOf 之后自己做。
 *
 * 口径：
 *   open    可外发          —— 本来就是公开/示例数据，随便发；
 *   masked  脱敏后可外发    —— 先盖掉地址、账号、密钥等再发（默认档）；
 *   never   禁止外发        —— 真实生产数据，一个字都不许出去。
 * 不认识的取值（手改 JSON、备份导入的旧结构）一律回落 DEFAULT_POLICY，
 * 不抛错也不当成 open —— 猜错的代价不对称。
 */

/** 三档策略：value 存库原值，label 给人看，tone 给 antd Tag 上色 */
const SHARE_POLICIES = [
  { value: 'open', label: '可外发', tone: 'green' },
  { value: 'masked', label: '脱敏后可外发', tone: 'orange' },
  { value: 'never', label: '禁止外发', tone: 'red' }
];

/** 没写 / 认不出时的口径：默认保守，没写就是脱敏后才能出 */
const DEFAULT_POLICY = 'masked';

/** 表单字段的灰字说明（四个集合共用一份，改口径只改这里） */
const SHARE_POLICY_HINT = '这条记录能不能发给模型/外部服务：没写按「脱敏后可外发」算，禁止外发的别往外部粘贴';

/**
 * 承载真实地址 / 账号 / SQL / 执行数据的四个集合 —— 只有它们有 sharePolicy 字段。
 * 别的集合（页面元素、流程）不放这个字段：那是本工具自己的操作步骤，不是外部资产。
 */
const SENSITIVE_COLLECTIONS = ['sites', 'sqls', 'apis', 'runs'];

const POLICY_VALUES = SHARE_POLICIES.map((p) => p.value);

/** 归一：去空白、转小写；非字符串一律当没写 */
function normalize(data) {
  const raw = data && data.sharePolicy;
  if (raw === undefined || raw === null) return '';
  const v = String(raw).trim().toLowerCase();
  return POLICY_VALUES.indexOf(v) >= 0 ? v : '';
}

/**
 * 这条记录的策略：认得的取值原样返回，没写或不认得回落 DEFAULT_POLICY。
 * 返回值一定是 SHARE_POLICIES 里的某个 value —— 调用方不用再判 undefined。
 */
function policyOf(data) {
  return normalize(data) || DEFAULT_POLICY;
}

/** 禁止外发：一个字都不许出本机 */
function isBlocked(data) {
  return policyOf(data) === 'never';
}

/** 外发前必须先脱敏：masked（含默认档）算，open 不算、never 已经被拦下也不算 */
function needsMask(data) {
  return policyOf(data) === 'masked';
}

/** 给界面用：策略的完整三元组（label / tone 直接画 Tag）；永远有值 */
function policyInfo(data) {
  const v = policyOf(data);
  return SHARE_POLICIES.find((p) => p.value === v) || null;
}

module.exports = {
  SHARE_POLICIES,
  DEFAULT_POLICY,
  SHARE_POLICY_HINT,
  SENSITIVE_COLLECTIONS,
  policyOf,
  isBlocked,
  needsMask,
  policyInfo
};
