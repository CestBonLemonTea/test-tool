/**
 * test-run-verdict.cjs —— v0.83「测试执行加结论三态」
 *
 * 背景（用户要求的原意）：runs 里原来只有 result（正常 / 异常 / 未判定）和自由文本
 * conclusion。result 说的是「这次跑得怎么样」，说不出「所以这版能不能发」——
 * 「异常 3 条都不影响主流程」和「异常 3 条正好在支付链路上」在 result 里长得一样。
 * 所以加一个三态的 verdict（可上线 / 有条件上线 / 不能上线），外加一个必填的
 * conditions（上线条件 / 遗留问题）：后两态不写清楚遗留问题、风险、跟进人，就是口头说一声。
 *
 * 这个套件盯四件事：
 *   1. shared/verdict.js 的取值与文案（三态、label、tone）；
 *   2. 空结论 = 未判定，必须合法（否则旧数据一条都存不进去）；
 *   3. 有条件上线 / 不能上线 缺条件要被拒，且 error 文案说人话；
 *   4. collections.js 里 runs 真的有这两个字段，且没跟 result 混在一起。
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

const { VERDICTS, verdictOf, needsConditions, validateVerdict } = require(path.join(ROOT, 'shared', 'verdict.js'));
const { COLLECTION_MAP, RUN_RESULT_OPTIONS } = require(path.join(ROOT, 'shared', 'collections.js'));

const values = VERDICTS.map((v) => v.value);

/* ---------- 1. 取值表：就三态，顺序和文案都别漂 ---------- */
check('VERDICTS 正好三态', VERDICTS.length === 3, values);
check('取值是 pass / conditional / blocked', values.join(',') === 'pass,conditional,blocked', values);
check('label：可上线', (VERDICTS.find((v) => v.value === 'pass') || {}).label === '可上线');
check('label：有条件上线', (VERDICTS.find((v) => v.value === 'conditional') || {}).label === '有条件上线');
check('label：不能上线', (VERDICTS.find((v) => v.value === 'blocked') || {}).label === '不能上线');
check(
  'tone 是 antd Tag 能认的三种颜色',
  VERDICTS.map((v) => v.tone).join(',') === 'green,orange,red',
  VERDICTS.map((v) => v.tone)
);

/* ---------- 2. verdictOf：未判定是 null，不是假值对象 ---------- */
check('verdictOf({}) 是 null（未判定）', verdictOf({}) === null, verdictOf({}));
check('verdictOf(undefined) 是 null', verdictOf(undefined) === null, verdictOf(undefined));
check('verdictOf({verdict:""}) 是 null', verdictOf({ verdict: '' }) === null, verdictOf({ verdict: '' }));
check('verdictOf({verdict:"pass"}) 拿到可上线', (verdictOf({ verdict: 'pass' }) || {}).label === '可上线');
check('verdictOf 认得 conditional', (verdictOf({ verdict: 'conditional' }) || {}).label === '有条件上线');
check('verdictOf 认得 blocked', (verdictOf({ verdict: 'blocked' }) || {}).label === '不能上线');
check('verdictOf 不认得的值返回 null（不瞎猜）', verdictOf({ verdict: 'shipped' }) === null, verdictOf({ verdict: 'shipped' }));
check('verdictOf 容忍前后空白 / 大小写', (verdictOf({ verdict: '  PASS ' }) || {}).value === 'pass', verdictOf({ verdict: '  PASS ' }));

/* ---------- 3. needsConditions：只有需要写条件的两态 ---------- */
check('conditional 需要条件', needsConditions({ verdict: 'conditional' }) === true);
check('blocked 需要条件', needsConditions({ verdict: 'blocked' }) === true);
check('pass 不要求条件', needsConditions({ verdict: 'pass' }) === false);
check('未判定不要求条件', needsConditions({}) === false);

/* ---------- 4. validateVerdict：空结论合法，缺条件才拒 ---------- */
check('空结论 → ok（未判定是合法中间态）', validateVerdict({}).ok === true, validateVerdict({}));
check('空结论的 error 是空串', validateVerdict({}).error === '', validateVerdict({}).error);
check('可上线不需要条件就 ok', validateVerdict({ verdict: 'pass' }).ok === true, validateVerdict({ verdict: 'pass' }));
check(
  '可上线写了条件也不拦',
  validateVerdict({ verdict: 'pass', conditions: '先把回归跑完' }).ok === true
);

const condNo = validateVerdict({ verdict: 'conditional' });
check('有条件上线缺条件 → 被拒', condNo.ok === false, condNo);
check('缺条件的文案点到「有条件上线」', condNo.error.indexOf('有条件上线') >= 0, condNo.error);
check('缺条件的文案点到「上线条件」', condNo.error.indexOf('上线条件') >= 0, condNo.error);

const blockNo = validateVerdict({ verdict: 'blocked', conditions: '   ' });
check('不能上线 + 条件全是空白 → 被拒', blockNo.ok === false, blockNo);
check('不能上线的文案点到「不能上线」', blockNo.error.indexOf('不能上线') >= 0, blockNo.error);
check('文案里说明要写遗留问题 / 风险 / 跟进人', /遗留问题/.test(blockNo.error) && /风险/.test(blockNo.error) && /跟进人/.test(blockNo.error), blockNo.error);

const blockOk = validateVerdict({ verdict: 'blocked', conditions: '支付回归没跑，3 条 P1 未修；张伟跟进，下周复测' });
check('不能上线写了条件 → ok', blockOk.ok === true, blockOk);
check('通过时 error 是空串', blockOk.error === '', blockOk.error);
check('有条件上线写了条件 → ok', validateVerdict({ verdict: 'conditional', conditions: '限内部账号，压测补一轮' }).ok === true);

const unknown = validateVerdict({ verdict: 'maybe' });
check('认不出的取值 → 被拒（不静默当成未判定）', unknown.ok === false, unknown);
check('认不出的报文列了合法取值', /可上线/.test(unknown.error) && /不能上线/.test(unknown.error), unknown.error);

/* ---------- 5. collections.js：runs 真有这两个字段，且没跟 result 混淆 ---------- */
const runs = COLLECTION_MAP.runs;
const fieldOf = (key) => (runs && runs.fields ? runs.fields.filter((f) => f.key === key)[0] : null);

check('runs 集合存在', !!runs);
check('runs 有 verdict 字段', !!fieldOf('verdict'), runs && runs.fields.map((f) => f.key));
check('runs 有 conditions 字段', !!fieldOf('conditions'));
check('verdict 的 label 是「上线结论」', (fieldOf('verdict') || {}).label === '上线结论', (fieldOf('verdict') || {}).label);
check('verdict 是 select', (fieldOf('verdict') || {}).type === 'select');
check(
  'verdict 的选项就是 VERDICTS 那份（没抄第二份）',
  ((fieldOf('verdict') || {}).options || []).map((o) => o.value).join(',') === values.join(','),
  ((fieldOf('verdict') || {}).options || []).map((o) => o.value)
);
check('verdict 不设 default（没选就是未判定）', (fieldOf('verdict') || {}).default === undefined, (fieldOf('verdict') || {}).default);
check('conditions 是 textarea', (fieldOf('conditions') || {}).type === 'textarea', (fieldOf('conditions') || {}).type);
check(
  'conditions 的 label 带「上线条件」',
  String((fieldOf('conditions') || {}).label || '').indexOf('上线条件') >= 0,
  (fieldOf('conditions') || {}).label
);
check(
  'conditions 的 hint 讲清「这两种必填」',
  /必填/.test(String((fieldOf('conditions') || {}).hint || '')) && /遗留问题/.test(String((fieldOf('conditions') || {}).hint || '')),
  (fieldOf('conditions') || {}).hint
);
check('result 字段还在（没被改掉）', !!fieldOf('result'));
check(
  'result 仍是原来那三选项（ok / bad / unknown）',
  (RUN_RESULT_OPTIONS || []).map((o) => o.value).join(',') === 'ok,bad,unknown',
  (RUN_RESULT_OPTIONS || []).map((o) => o.value)
);
check('conclusion 自由文本还在（没被 verdict 取代）', !!fieldOf('conclusion'));
check('verdict 和 result 是两个不同字段', !!fieldOf('verdict') && !!fieldOf('result') && fieldOf('verdict') !== fieldOf('result'));
check(
  'verdict 排在 conclusion 之前（字段顺序：结论上面）',
  runs.fields.findIndex((f) => f.key === 'verdict') < runs.fields.findIndex((f) => f.key === 'conclusion'),
  runs.fields.map((f) => f.key)
);

/* ---------- 6. 源文件里别把两件事写反（防止以后有人把 verdict 塞进 result） ---------- */
const verdictSrc = read('shared/verdict.js');
const collectionsSrc = read('shared/collections.js');
check('verdict.js 零 require（能被前端直接打包）', !/require\s*\(/.test(verdictSrc), 'has require');
check('verdict.js 用 CommonJS 导出', /module\.exports\s*=/.test(verdictSrc));
check('collections.js 从 shared/verdict.js 取 VERDICTS（唯一取值源）', /require\('\.\/verdict\.js'\)/.test(collectionsSrc));
check('详情页画 Tag 用的是 verdictOf', /verdictOf/.test(read('src/components/RecordDetail.tsx')));
check('保存前调了 validateVerdict', /validateVerdict/.test(read('src/components/RecordForm.tsx')));

/* ---------- 汇总 ---------- */
console.log('');
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
  console.log('');
}
console.log(results.length - failed.length + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
