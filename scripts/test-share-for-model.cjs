'use strict';
/**
 * shared/shareForModel.js 的守卫测试（v0.85.0）。
 *
 * ============================================================
 * 为什么这个套件不能只测「有没有打码」
 * ============================================================
 * 三个出口的语义**不一样**，混用就是漏洞：
 *   · forRecord 会放行（allowed:true），因为它知道这条记录的策略；
 *   · forPaste 没有集合上下文，**没有放行档**，只能强制脱敏；
 *   · forDigest 是白名单，写错成「原样返回」等于什么都没挑。
 *
 * 所以除了正向命中，必须钉死这几条：
 *   ① `never` 的记录必须返回 `data:null`，不许留「顺手用一下 data」的缝；
 *   ② 依赖被改坏 / 缺失时不许崩，且**照样拦 never**（降级不是放水）；
 *   ③ 幂等（第二次 hits 为空）+ 不改入参（深比较）—— 破了这两条，UI 会谎报数量、本地数据会被毁。
 *
 * 纯 unit 档：只 require shared/ 下的纯函数 + 在 os.tmpdir() 里造临时目录（降级用例要复制文件）。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const SHARED = path.join(__dirname, '..', 'shared');
const R = require(path.join(SHARED, 'redact.js'));
const S = require(path.join(SHARED, 'shareForModel.js'));

const { MASK, maskByName, maskPath, summarizeHits } = R;
const { forRecord, forPaste, forDigest } = S;

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const kinds = (hits) => hits.map((h) => h.kind).join(',');
const countKind = (hits, kind) => hits.filter((h) => h.kind === kind).length;
const hasPath = (hits, p) => hits.some((h) => h.path === p);
const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* 一条「什么雷都踩一遍」的记录：集合密钥字段 + 正文手机号 + 地址主机 + header 凭证 + body 密钥名 */
const makeRecord = () => ({
  name: '退款站点',
  url: 'https://t-boss.chehaiyang.com/api/refund',
  accounts: [{ account: 'admin', password: 'p@ss' }],
  note: '有问题找 qa@example.com',
  headers: [{ name: 'Authorization', value: 'Bearer abcdef123456' }],
  body: { token: 'abc123', amount: 100 }
});

/* ============================================================
 * 1. forRecord：正常路径（默认档 masked）
 * ============================================================ */
{
  const rec = makeRecord();
  const r = forRecord('sites', rec);

  check('forRecord：默认档放行（allowed:true / blocked:false）', r.allowed === true && r.blocked === false, r);
  check('forRecord：集合密钥字段 password 打成 ***', r.data.accounts[0].password === MASK, r.data.accounts[0]);
  check('forRecord：正文邮箱被打码', r.data.note === '有问题找 ***', r.data.note);
  check('forRecord：地址主机被打码', /^https:\/\/host-\d+\/api\/refund$/.test(r.data.url), r.data.url);
  check('forRecord：header 里的凭证按名打成 ***', r.data.headers[0].value === MASK, r.data.headers[0]);
  check('forRecord：body.token 按名打成 ***', r.data.body.token === MASK, r.data.body);
  check('forRecord：非密钥字段一个都不动', r.data.name === '退款站点' && r.data.body.amount === 100 && r.data.accounts[0].account === 'admin', r.data);
  check('forRecord：hits 三条来源都在', hasPath(r.hits, 'accounts[0].password') && hasPath(r.hits, 'headers[0].value') && hasPath(r.hits, 'body.token'), r.hits);
  check('forRecord：集合密钥 与 按名打码 的 hits 合并（不互相覆盖）', countKind(r.hits, 'secret') >= 2, r.hits);
  check('forRecord：warnings 是空数组（正常时不许吵）', Array.isArray(r.warnings) && r.warnings.length === 0, r.warnings);
  check('forRecord：不改入参（原记录仍是明文）', rec.accounts[0].password === 'p@ss' && rec.headers[0].value === 'Bearer abcdef123456' && rec.body.token === 'abc123', rec);
  check('forRecord：返回值不是同一个引用', r.data !== rec && r.data.accounts !== rec.accounts && r.data.body !== rec.body);
}

/* ============================================================
 * 2. forRecord：三种策略档的差别 + never 一个字都不带出去
 * ============================================================ */
{
  const never = forRecord('sites', { sharePolicy: 'never', name: '生产库', accounts: [{ password: 'p' }] });
  check('never：allowed=false', never.allowed === false, never);
  check('never：blocked=true', never.blocked === true, never);
  check('never：data 恒为 null（不给顺手用的缝）', never.data === null, never.data);
  check('never：hits 恒为空数组', Array.isArray(never.hits) && never.hits.length === 0, never.hits);

  const open = forRecord('sites', { sharePolicy: 'open', accounts: [{ password: 'p' }] });
  check('open：放行', open.allowed === true && open.blocked === false, open);
  check('open：照样脱敏（open 只免拦截，不免打码）', open.data.accounts[0].password === MASK, open.data);

  const masked = forRecord('sites', { sharePolicy: 'masked', accounts: [{ password: 'p' }] });
  check('masked：放行且打码', masked.allowed === true && masked.data.accounts[0].password === MASK, masked);

  const unwritten = forRecord('sites', { name: '没写策略的老数据', accounts: [{ password: 'p' }] });
  check('未写策略：按默认档（masked）放行并打码', unwritten.allowed === true && unwritten.data.accounts[0].password === MASK, unwritten);

  const bogus = forRecord('sites', { sharePolicy: '随便写的值', accounts: [{ password: 'p' }] });
  check('非法策略值：回落默认档（不当 open）', bogus.allowed === true && bogus.data.accounts[0].password === MASK, bogus);

  const nonSensitive = forRecord('apis', { method: 'POST', url: '/api/refund' });
  check('没策略字段的集合：照常放行', nonSensitive.allowed === true && nonSensitive.data.method === 'POST', nonSensitive);
}

/* ============================================================
 * 3. forRecord：按名打码真的接上了（两种形状）
 * ============================================================ */
{
  const r = forRecord('apis', { method: 'POST', headers: [{ name: 'X-Api-Key', value: 'k-123' }], body: { 'x-api-key': 'k-456', note: 'ok' } });
  check('记录出口：headers[0] 的 name 命中 → value 打成 ***', r.data.headers[0].value === MASK, r.data.headers);
  check('记录出口：headers 的 name 本身保留（它是选择器不是秘密）', r.data.headers[0].name === 'X-Api-Key', r.data.headers[0]);
  check('记录出口：body 里的 x-api-key 键命中 → 值打成 ***', r.data.body['x-api-key'] === MASK, r.data.body);
  check('记录出口：同层普通字段不动', r.data.body.note === 'ok', r.data.body);
  check('记录出口：按名的 hit path 具体到键', hasPath(r.hits, 'body.x-api-key') && hasPath(r.hits, 'headers[0].value'), r.hits);
  check('记录出口：按名的 hit kind 是 secret', countKind(r.hits, 'secret') === 2, r.hits);
}

/* ============================================================
 * 4. maskByName：词表 + 两种真实形状 + 幂等
 * ============================================================ */
{
  const two = maskByName({ headers: [{ name: 'Authorization', value: 'Bearer x' }], body: { token: 'abc123' } });
  check('maskByName：形状 a（headers 数组）命中', two.value.headers[0].value === MASK, two.value.headers);
  check('maskByName：形状 b（普通对象键名）命中', two.value.body.token === MASK, two.value.body);
  check('maskByName：hit path = headers[0].value / body.token', hasPath(two.hits, 'headers[0].value') && hasPath(two.hits, 'body.token'), two.hits);
  check('maskByName：hits 的 kind 恒为 secret', kinds(two.hits) === 'secret,secret', two.hits);

  const kv = maskByName([{ key: 'TOKEN', value: 'abc' }]);
  check('maskByName：{key, value} 形状也认', kv.value[0].value === MASK, kv.value);
  check('maskByName：根数组的路径带下标', hasPath(kv.hits, '[0].value'), kv.hits);

  const nv = maskByName({ name: 'X-Api-Key', val: 'abc' });
  check('maskByName：{name, val} 形状也认', nv.value.val === MASK, nv.value);

  const words = [
    'authorization', 'cookie', 'set-cookie', 'token', 'access_token', 'refresh_token', 'secret',
    'password', 'passwd', 'pwd', 'api-key', 'apikey', 'session', 'sessionid', 'csrf', 'x-api-key'
  ];
  const missed = words.filter((w) => {
    const one = {};
    one[w] = 'v';
    return maskByName(one).value[w] !== MASK;
  });
  check('maskByName：词表 16 个词逐个命中', missed.length === 0, missed);
  check('maskByName：大小写不敏感（Authorization / X-API-Key）', maskByName({ Authorization: 'v' }).value.Authorization === MASK && maskByName({ 'X-API-Key': 'v' }).value['X-API-Key'] === MASK);
  check('maskByName：下划线写法同样命中（access_token / session_id 归一）', maskByName({ access_token: 'v' }).value.access_token === MASK && maskByName({ Session_Id: 'v' }).value.Session_Id === MASK);

  const objVal = maskByName({ session: { sid: '1', uid: 2 } });
  check('maskByName：值是对象也整体抹平（不留结构）', objVal.value.session === MASK, objVal.value);
  const arrVal = maskByName({ cookie: ['a=1', 'b=2'] });
  check('maskByName：值是数组也整体抹平', arrVal.value.cookie === MASK, arrVal.value);

  const empty = maskByName({ token: '', password: null });
  check('maskByName：空值 / null 跳过（没什么可泄露）', empty.value.token === '' && empty.value.password === null && empty.hits.length === 0, empty);

  const already = maskByName({ token: MASK });
  check('maskByName：已经是 *** 的跳过（幂等落点）', already.value.token === MASK && already.hits.length === 0, already);

  const plain = maskByName({ name: '站点A', value: 'x', url: '/api/refund' });
  check('maskByName：非密钥键一个都不动（负向对照）', deepEq(plain.value, { name: '站点A', value: 'x', url: '/api/refund' }) && plain.hits.length === 0, plain);

  const src = { headers: [{ name: 'Cookie', value: 'a=1' }] };
  maskByName(src);
  check('maskByName：不改入参', src.headers[0].value === 'a=1', src);
  check('maskByName：非对象入参原样返回（不炸）', maskByName('纯字符串').value === '纯字符串' && maskByName(null).value === null);
}

/* ============================================================
 * 5. maskPath：折叠规则 + 边界
 * ============================================================ */
{
  const long = maskPath('D:\\AI_Workspace\\客户A项目\\src\\Order.java');
  check('maskPath：中间每一段换 …，保留盘符与最后两段', long.value === 'D:\\…\\…\\src\\Order.java', long.value);
  check('maskPath：hits 的 kind 是 path', kinds(long.hits) === 'path', long.hits);

  const short = maskPath('D:\\src\\Order.java');
  check('maskPath：段数太少原样返回（别把短路径也折了）', short.value === 'D:\\src\\Order.java' && short.hits.length === 0, short);

  const twoSeg = maskPath('D:\\a\\b');
  check('maskPath：只有两段时原样返回', twoSeg.value === 'D:\\a\\b' && twoSeg.hits.length === 0, twoSeg);

  const unc = maskPath('\\\\srv01\\share\\a\\b\\c.java');
  check('maskPath：UNC 保留 \\\\server\\share 前缀', unc.value === '\\\\srv01\\share\\…\\b\\c.java', unc.value);

  const uncShort = maskPath('\\\\srv01\\share');
  check('maskPath：只有前缀的 UNC 原样返回', uncShort.value === '\\\\srv01\\share' && uncShort.hits.length === 0, uncShort);

  const inText = maskPath('双击 D:\\a\\b\\c.java 打开');
  check('maskPath：文本里夹着的路径也能折', inText.value === '双击 D:\\…\\b\\c.java 打开', inText.value);

  const withPunct = maskPath('见 D:\\a\\b\\c.java。');
  check('maskPath：尾部的句号留着（不是文件名的一部分）', withPunct.value === '见 D:\\…\\b\\c.java。', withPunct.value);

  const fwd = maskPath('D:/a/b/c/Order.java');
  check('maskPath：正斜杠写法同样处理且分隔符保留', fwd.value === 'D:/…/…/c/Order.java', fwd.value);

  const notPath = maskPath('/api/refund');
  check('maskPath：普通 POSIX 路径不动', notPath.value === '/api/refund' && notPath.hits.length === 0, notPath);
  check('maskPath：非字符串原样返回', maskPath(null).value === null && maskPath(123).value === 123 && maskPath('').hits.length === 0);

  const twice = maskPath(long.value);
  check('maskPath：已折叠的再跑一次值不变、hits 空（幂等）', twice.value === long.value && twice.hits.length === 0, twice);
}

/* ============================================================
 * 6. forPaste：强制脱敏，没有放行档
 * ============================================================ */
{
  const curl = 'curl https://t-boss.chehaiyang.com/api/refund -H "Authorization: Bearer abcdef123456" -d "phone=13900001111"';
  const r = forPaste(curl);
  check('forPaste：地址主机被打码', /curl https:\/\/host-\d+\/api\/refund/.test(r.data), r.data);
  check('forPaste：Bearer 凭证被打码', r.data.indexOf('Authorization: Bearer ***') > 0, r.data);
  check('forPaste：正文里的手机号被打码', r.data.indexOf('13900001111') < 0 && r.data.indexOf('phone=***') > 0, r.data);
  check('forPaste：hits 有命中（否则上面几条是假绿）', r.hits.length >= 3, r.hits);

  const withPath = forPaste('读取 D:\\AI_Workspace\\客户A项目\\src\\Order.java 报错');
  check('forPaste：路径被折叠（返回的是 data，不是 value）', withPath.data === '读取 D:\\…\\…\\src\\Order.java 报错', withPath.data);
  check('forPaste：路径的 hit kind 是 path', countKind(withPath.hits, 'path') === 1, withPath.hits);

  check('forPaste：非字符串原样返回、hits 空', forPaste(123).data === 123 && forPaste(null).data === null && forPaste(undefined).hits.length === 0);
  check('forPaste：空串原样返回', forPaste('').data === '' && forPaste('').hits.length === 0);
}

/* ============================================================
 * 7. forDigest：白名单只挑该发的
 * ============================================================ */
{
  const payload = {
    name: '压测报告',
    error: '连接超时，联系人 13900001111',
    secretField: 'p@ss',
    detail: { file: 'D:\\AI_Workspace\\客户A项目\\src\\Order.java' },
    samples: ['接口 https://t-boss.chehaiyang.com/api/x']
  };
  const r = forDigest(payload, ['name', 'error', 'detail']);
  check('forDigest：只保留白名单字段', deepEq(Object.keys(r.data).sort(), ['detail', 'error', 'name']), Object.keys(r.data));
  check('forDigest：白名单外的字段一个都不出现', r.data.secretField === undefined && r.data.samples === undefined, r.data);
  check('forDigest：挑出来的字符串照样脱敏', r.data.error === '连接超时，联系人 ***', r.data.error);
  check('forDigest：嵌套结构递归脱敏', r.data.detail.file === 'D:\\…\\…\\src\\Order.java', r.data.detail);
  check('forDigest：hits 记到具体字段路径', hasPath(r.hits, 'error') && hasPath(r.hits, 'detail.file'), r.hits);
  check('forDigest：不改入参', payload.error.indexOf('13900001111') > 0 && payload.detail.file.indexOf('客户A项目') > 0, payload);

  const none = forDigest(payload, []);
  check('forDigest：fields 空数组 → 空对象（不是原样返回）', deepEq(none.data, {}) && none.hits.length === 0, none);
  check('forDigest：fields 非数组 → 空对象', deepEq(forDigest(payload, 'name').data, {}) && deepEq(forDigest(payload).data, {}));
  check('forDigest：payload 不是对象 → 空对象', deepEq(forDigest(null, ['name']).data, {}) && deepEq(forDigest('文本', ['name']).data, {}));
  check('forDigest：白名单里的字段不存在 → 直接略过（不报错、不补位）', deepEq(forDigest({ a: 1 }, ['a', 'zzz']).data, { a: 1 }));
  check('forDigest：数字 / 布尔 / null 原样保留', deepEq(forDigest({ n: 3, b: false, z: null }, ['n', 'b', 'z']).data, { n: 3, b: false, z: null }));

  const nested = forDigest({ samples: [{ msg: 'qa@example.com 失败' }] }, ['samples']);
  check('forDigest：数组里的嵌套对象也递归', nested.data.samples[0].msg === '*** 失败', nested.data);
  check('forDigest：数组元素的 hit path 带下标', hasPath(nested.hits, 'samples[0].msg'), nested.hits);
}

/* ============================================================
 * 7b. forDigest 补的两个洞（v0.85.0 后半）
 * ============================================================
 *   ① 聚合来源本身可能是条记录 → 照样要问外发策略，never 一个字段都不许出；
 *   ② 白名单挑中的值要过「按名打码」—— `{token: 'abc123'}` 光看值形状认不出来。
 */
{
  const never = forDigest({ sharePolicy: 'never', name: '生产库', error: '超时' }, ['name', 'error']);
  check('forDigest：never 的来源被拦（blocked:true）', never.blocked === true, never);
  check('forDigest：被拦时 data 是空对象，一个字段都不留', deepEq(never.data, {}) && never.hits.length === 0, never);
  check('forDigest：被拦时不把原值塞进 hits 或其他字段', JSON.stringify(never).indexOf('生产库') < 0, never);

  const ok = forDigest({ name: '压测报告', error: '超时' }, ['name']);
  check('forDigest：普通来源 blocked:false 且 warnings 为空', ok.blocked === false && ok.warnings.length === 0, ok);

  // 按名打码：值形状认不出的那种
  const byName = forDigest({ detail: { token: 'abc123', count: 3 } }, ['detail']);
  check('forDigest：白名单里的 {token:…} 被按名打码', byName.data.detail.token === MASK, byName.data);
  check('forDigest：同层非密钥字段不受牵连', byName.data.detail.count === 3, byName.data);
  check('forDigest：按名命中记到具体路径', hasPath(byName.hits, 'detail.token'), byName.hits);

  const headersShape = forDigest({ req: { headers: [{ name: 'X-API-Key', value: 'opaque0value1' }] } }, ['req']);
  check('forDigest：header 形状按 name 命中', headersShape.data.req.headers[0].value === MASK, headersShape.data);
  check('forDigest：header 的 name 自己留着（它是选择器不是秘密）', headersShape.data.req.headers[0].name === 'X-API-Key', headersShape.data);

  const topLevel = forDigest({ token: 'abc123', name: 'x' }, ['token', 'name']);
  check('forDigest：白名单顶层字段名命中也被打码', topLevel.data.token === MASK && topLevel.data.name === 'x', topLevel.data);

  const d1 = forDigest({ detail: { token: 'abc123' }, error: '手机 13812345678' }, ['detail', 'error']);
  const d2 = forDigest(d1.data, ['detail', 'error']);
  check('forDigest（含按名打码）：第二次值不变', deepEq(d2.data, d1.data), d2.data);
  check('forDigest（含按名打码）：第二次 hits 为空', d2.hits.length === 0, d2.hits);
  check('forDigest（含按名打码）：第一次确实有命中', d1.hits.length >= 2, d1.hits);
}

/* ============================================================
 * 8. 幂等：三个出口各跑两遍
 * ============================================================ */
{
  const r1 = forRecord('sites', makeRecord());
  const r2 = forRecord('sites', r1.data);
  check('幂等：forRecord 第二次值不变', deepEq(r2.data, r1.data), r2.data);
  check('幂等：forRecord 第二次 hits 为空', r2.hits.length === 0, r2.hits);
  check('幂等：第一次确实有命中（否则上一条是假绿）', r1.hits.length >= 4, r1.hits);

  const p1 = forPaste('手机 13812345678 / 邮箱 qa@example.com / D:\\a\\b\\c.java');
  const p2 = forPaste(p1.data);
  check('幂等：forPaste 第二次值不变', p2.data === p1.data, { a: p1.data, b: p2.data });
  check('幂等：forPaste 第二次 hits 为空', p2.hits.length === 0, p2.hits);

  const d1 = forDigest({ a: '手机 13812345678', b: 'D:\\a\\b\\c.java' }, ['a', 'b']);
  const d2 = forDigest(d1.data, ['a', 'b']);
  check('幂等：forDigest 第二次值不变', deepEq(d2.data, d1.data), d2.data);
  check('幂等：forDigest 第二次 hits 为空', d2.hits.length === 0, d2.hits);
}

/* ============================================================
 * 9. 降级：依赖被改坏 / 缺失时不许崩，且照样拦 never
 * ============================================================
 * 做法：把 shared/ 下五个纯函数 / 纯数据模块复制到 os.tmpdir()，在副本里弄坏某一个，
 * 再 require 副本 —— 路径不同就是独立的模块实例，不污染本进程里已经加载的真身。
 */
function makeSandbox(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-for-model-'));
  for (const f of ['collections.js', 'redact.js', 'secretWords.js', 'sharePolicy.js', 'shareForModel.js']) {
    fs.copyFileSync(path.join(SHARED, f), path.join(dir, f));
  }
  mutate(dir);
  return dir;
}

{
  // A. redact.js 还在，但导出被改成空的（比缺失更阴险：require 不抛）
  const dirA = makeSandbox((d) => fs.writeFileSync(path.join(d, 'redact.js'), "'use strict';\nmodule.exports = {};\n", 'utf8'));
  const SA = require(path.join(dirA, 'shareForModel.js'));

  const deg = SA.forRecord('sites', { sharePolicy: 'masked', accounts: [{ password: 'p@ss' }], note: '手机 13900001111' });
  check('降级 A：redact 被改坏时不崩，记录照常放行', deg.allowed === true && deg.blocked === false, deg);
  check('降级 A：兜底仍把 password 打成 ***', deg.data.accounts[0].password === MASK, deg.data);
  check('降级 A：兜底仍吃掉手机号', deg.data.note === '手机 ***', deg.data);
  check('降级 A：warnings 说清降级原因', deg.warnings.some((w) => /脱敏模块/.test(w)), deg.warnings);

  const degNever = SA.forRecord('sites', { sharePolicy: 'never', name: '生产库', accounts: [{ password: 'p' }] });
  check('降级 A：redact 坏了也必须仍然拦 never', degNever.allowed === false && degNever.blocked === true && degNever.data === null, degNever);

  const degPaste = SA.forPaste('token Bearer abcdef123456 来自 D:\\a\\b\\c.java');
  check('降级 A：forPaste 走兜底也不崩', typeof degPaste.data === 'string' && degPaste.data.indexOf('abcdef123456') < 0, degPaste);

  // B. redact.js 整个不见了（MODULE_NOT_FOUND）
  const dirB = makeSandbox((d) => fs.unlinkSync(path.join(d, 'redact.js')));
  const SB = require(path.join(dirB, 'shareForModel.js'));
  const degB = SB.forRecord('sites', { accounts: [{ password: 'p' }] });
  check('降级 B：redact.js 缺失时也不崩', degB.allowed === true && degB.data.accounts[0].password === MASK, degB);
  check('降级 B：warnings 里点出脱敏模块', degB.warnings.some((w) => /脱敏模块/.test(w)), degB.warnings);
  check('降级 B：never 照样拦', SB.forRecord('sites', { sharePolicy: 'never' }).data === null);

  // C. sharePolicy.js 导出被改坏 → **一律拦截**（v1.3.7 / P1-3 的新契约）
  const dirC = makeSandbox((d) => fs.writeFileSync(path.join(d, 'sharePolicy.js'), "'use strict';\nmodule.exports = {};\n", 'utf8'));
  const SC = require(path.join(dirC, 'shareForModel.js'));

  const c1 = SC.forRecord('sites', { sharePolicy: 'never', accounts: [{ password: 'p' }] });
  check('降级 C：策略模块导出不全时本地规则仍拦 never', c1.allowed === false && c1.blocked === true && c1.data === null, c1);

  /*
   * v1.3.7（审查报告 P1-3）：原来这条断言的是「普通记录照旧放行」——
   * 那是 fail-open：策略模块不可用时，认不出策略的记录就当可外发。
   * 现在改成 fail-closed：**任何记录**在策略模块不可用时都不许出去。
   * 错拦的代价是「这个功能暂时用不了」，漏放的代价是「生产数据出去了」——判据不对称。
   */
  const c2 = SC.forRecord('sites', { accounts: [{ password: 'p' }] });
  check(
    '降级 C：策略模块不可用时普通记录也拦（P1-3：不再 fail-open）',
    c2.allowed === false && c2.blocked === true && c2.data === null,
    c2
  );
  check('降级 C：warnings 里点出策略模块', c2.warnings.some((w) => /策略模块/.test(w)), c2.warnings);
  check(
    '降级 C：拦截时一个字节的 data 都不带出去（没有「顺手用一下」的缝）',
    c2.data === null && JSON.stringify(c2).indexOf('p@ss') < 0 && JSON.stringify(c2).indexOf('"p"') < 0,
    c2
  );

  const c3 = SC.forDigest({ sharePolicy: 'never', name: '生产库' }, ['name']);
  check('降级 C：策略模块坏了 forDigest 仍拦 never', c3.blocked === true && deepEq(c3.data, {}), c3);

  const c4 = SC.forDigest({ name: '压测报告', error: '超时' }, ['name']);
  check('降级 C：forDigest 也 fail-closed（普通来源同样拦，data 空对象）', c4.blocked === true && deepEq(c4.data, {}), c4);
}

/* ============================================================
 * 9b. v1.3.7：字符串形态的 accounts / variables（审查报告 P0-2 / P2-8）
 * ============================================================
 * 根因：sites.accounts / variables 在正常表单路径下是 **JSON 字符串**
 * （`[{"account":"admin","password":"…"}]`），而 walkMask 只认 Array、
 * walkByName 只认 plain object —— 于是一条 secretPath 都命中不了，整段明文外发给模型 / MCP。
 * 这一组断言就是钉死「字符串形态也必须命中、密码必须被打码」。
 */
{
  const varsStr = JSON.stringify([{ key: 'TOKEN', value: 'abc-123', secret: true }]);
  const r = forRecord('sites', { variables: varsStr });

  check('P0-2：字符串形态 variables 经 forRecord 后 hits 非空', r.hits.length > 0, r.hits);
  check('P0-2：密码打码（data 里搜不到 abc-123）', JSON.stringify(r.data).indexOf('abc-123') < 0, r.data);
  check('P0-2：命中的 path 具体到下标', hasPath(r.hits, 'variables[0].value'), r.hits);
  check('P0-2：写回仍是 JSON 字符串（形状没变）', typeof r.data.variables === 'string' && r.data.variables.indexOf('***') > 0, r.data.variables);
  check('P0-2：非密钥字段保留（key 还是 TOKEN）', JSON.parse(r.data.variables)[0].key === 'TOKEN', r.data.variables);
  check('P0-2：入参一个字节都没改', varsStr.indexOf('abc-123') > 0, varsStr);

  const accStr = JSON.stringify([{ account: 'admin', password: 'SuperSecret123!' }]);
  const ra = forRecord('sites', { accounts: accStr });
  check('P0-2：字符串形态 accounts 的密码被 forRecord 打码', ra.hits.length > 0 && JSON.stringify(ra.data).indexOf('SuperSecret123!') < 0, ra);
  check('P0-2：accounts 命中的 path = accounts[0].password', hasPath(ra.hits, 'accounts[0].password'), ra.hits);

  const twice = forRecord('sites', r.data);
  check('P0-2：字符串形态幂等（第二次 hits 空、data 不变）', twice.hits.length === 0 && deepEq(twice.data, r.data), twice);

  check('P0-2：非 JSON 字符串不当结构（原样保留）', forRecord('sites', { variables: 'oops' }).data.variables === 'oops', forRecord('sites', { variables: 'oops' }).data);

  /* P2-8：forDigest 同受 P0-2 / P1-1 影响 */
  const dg = forDigest({ variables: varsStr }, ['variables']);
  check('P2-8：forDigest 的字符串形态 variables 也被打码', dg.hits.length > 0 && JSON.stringify(dg.data).indexOf('abc-123') < 0, dg);
  const dgAuth = forDigest({ err: 'X-Api-Key: abc123' }, ['err']);
  check('P2-8：forDigest 的样本里鉴权头被打码', dgAuth.data.err.indexOf('abc123') < 0 && dgAuth.hits.length > 0, dgAuth);

  /* 降级路径（redact.js 坏了）也要盖住字符串形态 —— 兜底是同一套口径的备份实现 */
  const dirS = makeSandbox((d) => fs.writeFileSync(path.join(d, 'redact.js'), "'use strict';\nmodule.exports = {};\n", 'utf8'));
  const SS = require(path.join(dirS, 'shareForModel.js'));
  const fbStr = SS.forRecord('sites', { variables: varsStr });
  check('P0-2：redact 不可用时兜底也认字符串形态（value 打码）', fbStr.allowed === true && JSON.stringify(fbStr.data).indexOf('abc-123') < 0, fbStr);
  check('P0-2：兜底路径 hits 也非空', fbStr.hits.length > 0, fbStr.hits);
  const fbAuth = SS.forRecord('apis', { headers: 'X-Api-Key: abc123' });
  check('P1-1：兜底路径也打鉴权头', JSON.stringify(fbAuth.data).indexOf('abc123') < 0, fbAuth);
}

/* ============================================================
 * 10. 摘要：新 kind 补了中文名，老顺序不动
 * ============================================================ */
{
  const line = summarizeHits([{ path: '', kind: 'secret' }, { path: '', kind: 'path' }]);
  check('摘要：path 有中文名「路径」', /路径 1/.test(line) && /密钥 1/.test(line), line);
  check('摘要：path 排在已有 kind 之后（没打乱老顺序）', line.indexOf('密钥') < line.indexOf('路径'), line);
}

/* ============================================================
 * 11. 零依赖契约（shared/ 带 Node 依赖前端一 import 就构建失败）
 * ============================================================ */
{
  const src = fs.readFileSync(path.join(SHARED, 'shareForModel.js'), 'utf8');
  check('外发出口不 require electron', !/require\(\s*['"]electron['"]\s*\)/.test(src));
  check('外发出口不 require fs / path / os', !/require\(\s*['"](fs|path|os|node:fs|node:path)['"]\s*\)/.test(src));
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reqs = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]).sort();
  check('只 require 三个本地纯函数 / 纯数据模块', deepEq(reqs, ['./redact.js', './secretWords.js', './sharePolicy.js']), reqs);
}

/* ============================================================
 * 12. 脱敏收敛（P3-5）：主路径与兜底共用同一份词表
 * ============================================================
 * 收敛前：主路径 redact.js 自己有一份词表，兜底 shareForModel.js 另有一条 FB_SECRET_RE。
 * 兜底认的 mySecret / oldPwd / csrfToken / apiKeyHeader / cookieName 主路径不认；
 * 主路径认的 passphrase 兜底又不认 —— 谁更严全看走的是哪条路。
 * 现在两侧都读 shared/secretWords.js 的 isSecretName，下面分别钉死「两边答案一致」。
 */
{
  // 「redact.js 坏了、词表还在」的副本 → 之后所有 forRecord 都走本地兜底
  const dirW = makeSandbox((d) => fs.writeFileSync(path.join(d, 'redact.js'), "'use strict';\nmodule.exports = {};\n", 'utf8'));
  const SW = require(path.join(dirW, 'shareForModel.js'));

  /* ---- 原来只有兜底认的名字：主路径现在也得认 ---- */
  const widened = ['mySecret', 'oldPwd', 'csrfToken', 'apiKeyHeader', 'cookieName', 'passphrase'];
  const primaryMiss = widened.filter((w) => maskByName({ [w]: 'opaque' }).value[w] !== MASK);
  check('主路径 maskByName 认这批名字（mySecret / oldPwd / csrfToken / apiKeyHeader / cookieName / passphrase）', primaryMiss.length === 0, primaryMiss);

  const extra = { mySecret: 'v1', oldPwd: 'v2', csrfToken: 'v3', apiKeyHeader: 'v4', cookieName: 'v5', passphrase: 'v6' };
  const primary = forRecord('apis', { body: extra });
  const fallback = SW.forRecord('apis', { body: extra });
  const stillPlain = Object.keys(extra).filter((k) => primary.data.body[k] !== MASK);
  check('主路径 forRecord：这批字段的值全部打码', stillPlain.length === 0, primary.data.body);
  check('兜底 forRecord：同一输入结果与主路径逐字一致（不再「兜底更宽 / 更窄」）', deepEq(fallback.data, primary.data), { fallback: fallback.data, primary: primary.data });
  check('兜底走的真是降级路径（redact 坏了仍有告警）', fallback.warnings.some((w) => /脱敏模块/.test(w)), fallback.warnings);

  /* ---- 方向反过来那一个：passphrase 以前只有主路径认 ---- */
  const fbPhrase = SW.forPaste('passphrase: hunter2');
  const primaryPhrase = forPaste('passphrase: hunter2');
  check('兜底文本：passphrase 也按名打码（以前只有主路径认）', fbPhrase.data.indexOf('hunter2') < 0 && fbPhrase.data.indexOf('passphrase') === 0, fbPhrase.data);
  check('主路径文本：passphrase 同样打码', primaryPhrase.data.indexOf('hunter2') < 0 && primaryPhrase.data.indexOf('***') > 0, primaryPhrase.data);

  /* ---- 两边「不打」的也一致：元信息后缀、布尔标志位（P3-1 收窄保留） ---- */
  const metaData = { passwordHint: '提示文本', tokenLabel: '展示名', passwordMinLength: 8, secret: true };
  const pm = forRecord('apis', { body: metaData });
  const fm = SW.forRecord('apis', { body: metaData });
  check(
    '主路径：passwordHint / tokenLabel / passwordMinLength / 布尔 secret 不打',
    pm.data.body.passwordHint === '提示文本' && pm.data.body.tokenLabel === '展示名' && pm.data.body.passwordMinLength === 8 && pm.data.body.secret === true,
    pm.data.body
  );
  check('兜底：同一组元信息 / 布尔与主路径逐字一致', deepEq(fm.data.body, pm.data.body), fm.data.body);

  /* ---- 兜底不是「一律打码」：redact 坏了但词表在，普通字段照常保留 ---- */
  const normal = SW.forRecord('apis', { note: '普通说明', amount: 100 });
  check('redact 坏了但词表在：普通字段照常保留', normal.data.note === '普通说明' && normal.data.amount === 100, normal.data);
  check('redact 坏了但词表在：warnings 不误报词表异常', !normal.warnings.some((w) => /词表/.test(w)), normal.warnings);

  /* ---- 词表本身也没了（缺失 / 导出被改坏）→ 兜底 fail-closed：键名一律打码 ---- */
  const breakWordList = [
    ['缺失', (d) => fs.unlinkSync(path.join(d, 'secretWords.js'))],
    ['导出被改坏', (d) => fs.writeFileSync(path.join(d, 'secretWords.js'), "'use strict';\nmodule.exports = {};\n", 'utf8')]
  ];
  for (const [label, mutate] of breakWordList) {
    const dirN = makeSandbox((d) => {
      mutate(d);
    });
    const SN = require(path.join(dirN, 'shareForModel.js'));
    const r = SN.forRecord('apis', { name: '普通名字', body: { plainField: 'secret-value-123', note: 'ok' }, favorite: true });
    const dumped = JSON.stringify(r.data);
    check(`词表${label}：记录照常放行不崩`, r.allowed === true && r.blocked === false, r);
    check(`词表${label}：不知道什么算密钥 → 键名一律打码（普通字段的明文也不出去）`, dumped.indexOf('secret-value-123') < 0 && dumped.indexOf('普通名字') < 0 && dumped.indexOf('"ok"') < 0, r.data);
    check(`词表${label}：布尔标志位仍保留（不是秘密）`, r.data.favorite === true, r.data);
    check(`词表${label}：warnings 点出词表异常`, r.warnings.some((w) => /词表/.test(w)), r.warnings);
    check(`词表${label}：never 照样拦`, SN.forRecord('apis', { sharePolicy: 'never', name: 'x' }).data === null);
    const p = SN.forPaste('whateverField: plainvalue123');
    check(`词表${label}：forPaste 兜底同样按名一律打码`, p.data.indexOf('plainvalue123') < 0, p.data);
  }
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 外发统一出口测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
