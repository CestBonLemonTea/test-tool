/**
 * test-share-policy.cjs —— v0.83「敏感集合加外发策略」
 *
 * 背景（用户要求的原意）：sites / sqls / apis / runs 这四个集合里装的是真实地址、
 * 账号、SQL 和执行数据。以前「这条能不能发给模型 / 外部服务」只活在人的记忆里，
 * 换个人接手就说不清。现在每条记录带一个 sharePolicy：
 *   open 可外发 / masked 脱敏后可外发 / never 禁止外发。
 *
 * 关键口径：**没写 = masked**。默认给「可外发」等于把全库真实数据一次性划成能发的，
 * 出事时没人记得自己「没勾过」；默认取保守那一档，想放开的人自己改。
 *
 * 这个套件盯四件事：
 *   1. 三档取值与文案（label / tone）；
 *   2. 默认值与非法值回落 —— 认不出的值不许变成 open；
 *   3. isBlocked / needsMask 的判定；
 *   4. 只有那四个集合有 sharePolicy 字段，其它集合一个都不许多。
 *
 * 只读源码 + 跑纯函数，不起 Electron、不碰数据库。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const failed = [];

function check(name, cond, extra) {
  const ok = !!cond;
  results.push({ name, ok });
  if (!ok) failed.push({ name, extra });
  console.log('  |   ' + (ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  -> ' + JSON.stringify(extra)));
}

/** 读文件（一律 utf8，别用 Get-Content 那套） */
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const sp = require(path.join(ROOT, 'shared', 'sharePolicy.js'));
const { SHARE_POLICIES, DEFAULT_POLICY, SENSITIVE_COLLECTIONS, policyOf, isBlocked, needsMask } = sp;
const { COLLECTIONS, COLLECTION_MAP } = require(path.join(ROOT, 'shared', 'collections.js'));

const values = SHARE_POLICIES.map((p) => p.value);

/* ---------- 1. 三档取值 ---------- */
check('SHARE_POLICIES 正好三档', SHARE_POLICIES.length === 3, values);
check('取值是 open / masked / never', values.join(',') === 'open,masked,never', values);
check('label：可外发', (SHARE_POLICIES[0] || {}).label === '可外发', (SHARE_POLICIES[0] || {}).label);
check('label：脱敏后可外发', (SHARE_POLICIES[1] || {}).label === '脱敏后可外发', (SHARE_POLICIES[1] || {}).label);
check('label：禁止外发', (SHARE_POLICIES[2] || {}).label === '禁止外发', (SHARE_POLICIES[2] || {}).label);
check(
  'tone 是 green / orange / red',
  SHARE_POLICIES.map((p) => p.tone).join(',') === 'green,orange,red',
  SHARE_POLICIES.map((p) => p.tone)
);

/* ---------- 2. 默认值：没写就是 masked ---------- */
check('DEFAULT_POLICY 是 masked（不是 open）', DEFAULT_POLICY === 'masked', DEFAULT_POLICY);
check('没写策略 → masked', policyOf({}) === 'masked', policyOf({}));
check('data 是 undefined → masked', policyOf(undefined) === 'masked', policyOf(undefined));
check('sharePolicy 是空串 → masked', policyOf({ sharePolicy: '' }) === 'masked', policyOf({ sharePolicy: '' }));
check('sharePolicy 是空白 → masked', policyOf({ sharePolicy: '   ' }) === 'masked', policyOf({ sharePolicy: '   ' }));
check('policyOf 永远返回三档之一', values.indexOf(policyOf({})) >= 0);

/* ---------- 3. 非法值回落：绝不变成 open ---------- */
check('非法值 public → 回落 masked', policyOf({ sharePolicy: 'public' }) === 'masked', policyOf({ sharePolicy: 'public' }));
check('非法值 null → 回落 masked', policyOf({ sharePolicy: null }) === 'masked');
check('非法值数字 1 → 回落 masked', policyOf({ sharePolicy: 1 }) === 'masked', policyOf({ sharePolicy: 1 }));
check('非法值对象 → 回落 masked', policyOf({ sharePolicy: { v: 'open' } }) === 'masked', policyOf({ sharePolicy: { v: 'open' } }));
check('合法值大小写 / 空白归一', policyOf({ sharePolicy: ' NEVER ' }) === 'never', policyOf({ sharePolicy: ' NEVER ' }));

/* ---------- 4. open / masked / never 的判定 ---------- */
check('open 不算禁止外发', isBlocked({ sharePolicy: 'open' }) === false);
check('masked 不算禁止外发', isBlocked({ sharePolicy: 'masked' }) === false);
check('没写不算禁止外发（默认 masked）', isBlocked({}) === false);
check('never 是禁止外发', isBlocked({ sharePolicy: 'never' }) === true);

check('open 不需要脱敏', needsMask({ sharePolicy: 'open' }) === false);
check('masked 需要脱敏', needsMask({ sharePolicy: 'masked' }) === true);
check('没写（默认档）需要脱敏', needsMask({}) === true);
check('非法值回落的那档需要脱敏', needsMask({ sharePolicy: 'xxx' }) === true);
check('never 不套脱敏（先被禁止外发拦下）', needsMask({ sharePolicy: 'never' }) === false && isBlocked({ sharePolicy: 'never' }) === true);

/* ---------- 5. 敏感集合清单 ---------- */
check('SENSITIVE_COLLECTIONS 正好四个', SENSITIVE_COLLECTIONS.length === 4, SENSITIVE_COLLECTIONS);
check(
  '四个是 sites / sqls / apis / runs',
  SENSITIVE_COLLECTIONS.slice().sort().join(',') === 'apis,runs,sites,sqls',
  SENSITIVE_COLLECTIONS
);
check('清单里没有重复', new Set(SENSITIVE_COLLECTIONS).size === SENSITIVE_COLLECTIONS.length);
check(
  '清单里的名字在 COLLECTION_MAP 里都真存在',
  SENSITIVE_COLLECTIONS.every((k) => !!COLLECTION_MAP[k]),
  SENSITIVE_COLLECTIONS.filter((k) => !COLLECTION_MAP[k])
);

/* ---------- 6. 四个集合都真有 sharePolicy 字段 ---------- */
const fieldOf = (key, fieldKey) => {
  const c = COLLECTION_MAP[key];
  return c && Array.isArray(c.fields) ? c.fields.filter((f) => f.key === fieldKey)[0] : null;
};

SENSITIVE_COLLECTIONS.forEach((key) => {
  const f = fieldOf(key, 'sharePolicy');
  check(key + ' 有 sharePolicy 字段', !!f, COLLECTION_MAP[key] && COLLECTION_MAP[key].fields.map((x) => x.key));
  check(key + ' 的 sharePolicy 是 select', (f || {}).type === 'select', (f || {}).type);
  check(
    key + ' 的选项就是 SHARE_POLICIES（没抄第二份）',
    ((f || {}).options || []).map((o) => o.value).join(',') === values.join(','),
    ((f || {}).options || []).map((o) => o.value)
  );
  check(key + ' 的默认值是 masked', (f || {}).default === 'masked', (f || {}).default);
  check(
    key + ' 的 hint 说清是「能不能发给模型 / 外部服务」',
    /外发|外部服务/.test(String((f || {}).hint || '')) && /模型|服务/.test(String((f || {}).hint || '')),
    (f || {}).hint
  );
});

/* ---------- 7. 其它集合一个都不许多 ---------- */
const others = COLLECTIONS.map((c) => c.key).filter((k) => SENSITIVE_COLLECTIONS.indexOf(k) < 0);
check('还有其它集合（不是只剩这四个）', others.length > 0, others);
others.forEach((key) => {
  check(key + ' 没有 sharePolicy 字段', !fieldOf(key, 'sharePolicy'), key);
});

/* ---------- 8. 源文件口径 ---------- */
const src = read('shared/sharePolicy.js');
check('sharePolicy.js 零 require（能被前端直接打包）', !/require\s*\(/.test(src), 'has require');
check('sharePolicy.js 用 CommonJS 导出', /module\.exports\s*=/.test(src));
check('collections.js 从 sharePolicy.js 取选项与默认值', /require\('\.\/sharePolicy\.js'\)/.test(read('shared/collections.js')));

/* ---------- 汇总 ---------- */
console.log('');
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
  console.log('');
}
console.log(results.length - failed.length + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
