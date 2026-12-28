'use strict';
/**
 * 账号「用途」(label)：网站管理 → 账号列表里一个账号的名字（管理员 / 商家 / 普通用户…）。
 *
 * 它不只是展示文字：生成 config.yaml 时它就是 accounts.<用途>.username / password 的键，
 * 登录助手也按这个名字找账号（见 configGen.js / codegen.js）。同一个站点里两个账号用途相同，
 * 生成的 YAML 会出现两个同名键，登录只会命中其中一个。
 *
 * 这里收口「什么叫重名」：编辑表单的软提示、保存时的提示、生成配置时的警告
 * 三处都用这一份口径，免得各自判各自的。
 */

/** 一个账号的「用途」：去首尾空白；空 / null 一律当没填。 */
function accountUsageOf(row) {
  const r = row && typeof row === 'object' ? row : {};
  return String(r.label == null ? '' : r.label).trim();
}

/** 生成 config.yaml 时 accounts 段的键：用途优先，没填用途退回账号名；两者都没填 → ''（不参与查重）。 */
function accountKeyOf(row) {
  const r = row && typeof row === 'object' ? row : {};
  const usage = accountUsageOf(r);
  if (usage) return usage;
  return String(r.account == null ? '' : r.account).trim();
}

/**
 * 找出会撞车的账号键（用途重名，或没填用途时账号名相同）。
 *
 * 只填了密码 / 什么都还没填的占位行不参与：刚点「添加账号」加出来的空行不该报重名；
 * 没填用途也没填账号名的行，生成配置时会退回 `account` 兜底，但那种行本身就没法靠名字区分。
 *
 * @param {Array<{label?: string, account?: string}>} rows
 * @returns {{key: string, count: number}[]} 按首次出现的顺序；没有重名 → []
 */
function duplicateAccountKeys(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const order = [];
  const counts = new Map();
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const key = accountKeyOf(r);
    if (!key) continue;
    if (!counts.has(key)) {
      counts.set(key, 0);
      order.push(key);
    }
    counts.set(key, counts.get(key) + 1);
  }
  return order.filter((k) => counts.get(k) > 1).map((k) => ({ key: k, count: counts.get(k) }));
}

/**
 * 提示文案（编辑表单 / 保存成功后的轻提示共用）。没有重名 → ''。
 * 措辞是「提醒」不是「拦截」：照常保存、照常生成，只是告诉你可能撞键。
 */
function duplicateAccountKeysHint(rows) {
  const dups = duplicateAccountKeys(rows);
  if (!dups.length) return '';
  const which = dups.map((d) => '「' + d.key + '」共 ' + d.count + ' 个').join('、');
  return (
    '账号「用途」重名：' +
    which +
    ' —— 生成 config.yaml 时 accounts 段会出现同名键，登录按用途名查找只会命中其中一个；建议改成不同的用途名'
  );
}

module.exports = { accountUsageOf, accountKeyOf, duplicateAccountKeys, duplicateAccountKeysHint };
