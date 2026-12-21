'use strict';
/**
 * shared/redact.js 的守卫测试（v0.82.6）。
 *
 * ============================================================
 * 为什么这个套件要写得这么啰嗦
 * ============================================================
 * 脱敏库有两个「错了也看不出来」的方向：
 *   ① **漏打**：悄悄放过去一个手机号 / 密码，界面上一切正常，数据已经出去了；
 *   ② **误打**：把订单号、时间戳、端口打成 ***，用户拿到的记录没法排查问题。
 *
 * 所以除了每条规则的正例，还必须有一组**负向对照**（订单号 / 端口 / 时间 / UUID 不许动），
 * 以及**幂等**断言 —— 幂等破了会让 UI 谎报「已脱敏 N 处」，而值其实没变。
 *
 * 纯 unit 档：只 require shared/redact.js（顺带读它自己的源码验零依赖），无 IO、无 electron。
 */
const path = require('path');
const fs = require('fs');

const R = require(path.join(__dirname, '..', 'shared', 'redact.js'));
const { MASK, maskValue, secretPathsOf, maskRecord, maskUrl, maskText, maskEverything, maskByName, summarizeHits } = R;

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const kinds = (hits) => hits.map((h) => h.kind).join(',');
const countKind = (hits, kind) => hits.filter((h) => h.kind === kind).length;

/* ============================================================
 * 1. maskValue：恒为 ***
 * ============================================================ */
check('常量 MASK 是 ***', MASK === '***', MASK);
check('maskValue() 返回 ***', maskValue() === '***', maskValue());
check('maskValue(任意值) 也返回 ***（不保留首尾字符）', maskValue('admin123') === '***', maskValue('admin123'));

/* ============================================================
 * 2. secretPathsOf：只取 secretPaths 并拍平
 * ============================================================ */
{
  const sites = secretPathsOf('sites');
  check('sites 正好两条 secretPaths', sites.length === 2, sites);
  check(
    'sites 的内容 = accounts[].password + variables[].value',
    JSON.stringify(sites) === JSON.stringify(['accounts[].password', 'variables[].value']),
    sites
  );
  const apis = secretPathsOf('apis');
  check('apis 没有 secretPaths → 空数组', Array.isArray(apis) && apis.length === 0, apis);
  check('未知集合 → 空数组（不抛）', secretPathsOf('nope').length === 0);
  check('undefined → 空数组（不抛）', secretPathsOf().length === 0);
  check('每次返回新数组（调用方改了不污染下一次）', secretPathsOf('sites') !== secretPathsOf('sites'));
}

/* ============================================================
 * 3. maskRecord：嵌套结构 + 缺字段 + 空值
 * ============================================================ */
{
  const data = {
    name: '站点A',
    accounts: [
      { account: 'admin', password: 'p@ss' },
      { account: 'viewer', password: 'v2' }
    ]
  };
  const { value, hits } = maskRecord('sites', data);

  check('嵌套：第 1 个账号的 password 打成 ***', value.accounts[0].password === MASK, value.accounts[0]);
  check('嵌套：第 2 个账号的 password 也打成 ***', value.accounts[1].password === MASK, value.accounts[1]);
  check('嵌套：account 字段不动', value.accounts[0].account === 'admin', value.accounts[0].account);
  check('嵌套：顶层 name 不动', value.name === '站点A', value.name);
  check('多元素数组各记一条 hit', hits.length === 2, hits);
  check('hit 的 path 具体到下标（0）', hits[0] && hits[0].path === 'accounts[0].password', hits[0]);
  check('hit 的 path 具体到下标（1）', hits[1] && hits[1].path === 'accounts[1].password', hits[1]);
  check('hits 的 kind 都是 secret', kinds(hits) === 'secret,secret', kinds(hits));

  /* ---- 缺字段 / 类型不对：一律不炸 ---- */
  const missing = maskRecord('sites', { name: '只有名字' });
  check('缺 accounts 字段 → 0 条 hit', missing.hits.length === 0, missing.hits);

  const notArray = maskRecord('sites', { accounts: 'oops' });
  check('accounts 不是数组 → 原样保留且不炸', notArray.value.accounts === 'oops', notArray.value);
  check('accounts 不是数组 → 0 条 hit', notArray.hits.length === 0, notArray.hits);

  const withNull = maskRecord('sites', { accounts: [null, { password: 'p' }] });
  check('数组里有 null 元素 → 跳过不炸', withNull.value.accounts[0] === null, withNull.value.accounts[0]);
  check('数组里有 null 元素 → 后面的元素照打', withNull.value.accounts[1].password === MASK, withNull.value.accounts[1]);
  check('null 元素不产生 hit', withNull.hits.length === 1, withNull.hits);

  const empty = maskRecord('sites', { accounts: [{ password: '' }] });
  check('空字符串密码不打码（没什么可泄露）', empty.value.accounts[0].password === '' && empty.hits.length === 0, empty);

  check('data 为 null → value 为 null、hits 空', maskRecord('sites', null).value === null && maskRecord('sites', null).hits.length === 0);
  check('data 为 undefined → 不炸', maskRecord('sites', undefined).value === undefined);

  const vars = maskRecord('sites', { variables: [{ key: 'TOKEN', value: 'abc123' }] });
  check('variables[].value 同样被打码', vars.value.variables[0].value === MASK, vars.value.variables);
  check('variables 的 hit path 带下标', vars.hits[0] && vars.hits[0].path === 'variables[0].value', vars.hits[0]);

  const unknown = maskRecord('apis', { name: 'x', url: '/api/refund' });
  check('没声明 secretPaths 的集合 → 不动结构', unknown.value.url === '/api/refund' && unknown.hits.length === 0, unknown);
}

/* ============================================================
 * 4. 深拷贝：打完码原对象一个字节都不能变
 * ============================================================ */
{
  const data = { accounts: [{ account: 'admin', password: 'p@ss' }], note: '原始备注' };
  const { value } = maskRecord('sites', data);
  check('深拷贝：原对象的 password 仍是明文', data.accounts[0].password === 'p@ss', data.accounts[0]);
  check('深拷贝：返回值不是同一个引用', value !== data);
  check('深拷贝：嵌套数组也不是同一个引用', value.accounts !== data.accounts);
  check('深拷贝：嵌套对象也不是同一个引用', value.accounts[0] !== data.accounts[0]);
  check('深拷贝：未涉及的字段值相等', value.note === data.note, value.note);
}

/* ============================================================
 * 5. maskUrl：主机换 host-N，其余原样
 * ============================================================ */
{
  // 这一条必须是本进程里第一次 maskUrl —— 编号从 host-1 开始，用来钉死示例
  const first = maskUrl('https://t-boss.chehaiyang.com/api/refund?x=1');
  check(
    'maskUrl：示例地址 → https://host-1/api/refund?x=1',
    first === 'https://host-1/api/refund?x=1',
    first
  );

  const withPort = maskUrl('https://api.example.com:8443/v1/ping?q=1');
  check(
    'maskUrl：端口保留（:8443 不许丢）',
    /^https:\/\/host-\d+:8443\/v1\/ping\?q=1$/.test(withPort),
    withPort
  );
  check('maskUrl：查询串原样保留', withPort.indexOf('?q=1') > 0, withPort);

  const again = maskUrl('https://t-boss.chehaiyang.com/other/path');
  check('maskUrl：同一个主机稳定映射到同一个 N', again === 'https://host-1/other/path', again);

  const n1 = Number((withPort.match(/host-(\d+)/) || [])[1]);
  check('maskUrl：不同主机拿到不同的号', n1 !== 1, withPort);

  check('maskUrl：相对路径原样返回', maskUrl('/api/refund') === '/api/refund');
  check('maskUrl：非 URL 原样返回', maskUrl('这不是地址') === '这不是地址');
  check('maskUrl：空串原样返回', maskUrl('') === '');
  check('maskUrl：非字符串原样返回（不炸）', maskUrl(null) === null && maskUrl(123) === 123);
  check('maskUrl：已是 host-N 的不再重新编号', maskUrl('https://host-1/x') === 'https://host-1/x');
}

/* ============================================================
 * 6. maskText：六类正向
 * ============================================================ */
{
  const phone = maskText('联系 13812345678 处理');
  check('手机号：被打成 ***', phone.value === '联系 *** 处理', phone.value);
  check('手机号：hit 的 kind 是 phone', kinds(phone.hits) === 'phone', phone.hits);

  const email = maskText('发给 qa.team+1@example.com 吧');
  check('邮箱：整串被打码', email.value === '发给 *** 吧', email.value);
  check('邮箱：hit 的 kind 是 email', kinds(email.hits) === 'email', email.hits);

  const idcard = maskText('身份证 11010519491231002X 已登记');
  check('身份证：18 位带 X 被打码', idcard.value === '身份证 *** 已登记', idcard.value);
  check('身份证：hit 的 kind 是 idcard', kinds(idcard.hits) === 'idcard', idcard.hits);

  const jwt = maskText('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-def');
  check('JWT：裸 JWT 被打码', !/eyJ/.test(jwt.value) && /\*\*\*/.test(jwt.value), jwt.value);
  check('JWT：hit 的 kind 是 jwt', kinds(jwt.hits) === 'jwt', jwt.hits);

  const bearer = maskText('Authorization: Bearer abcdef123456');
  check('Bearer：只吃掉凭证，保留 Bearer 前缀', bearer.value === 'Authorization: Bearer ***', bearer.value);
  check('Bearer：记为 jwt 类', countKind(bearer.hits, 'jwt') === 1, bearer.hits);

  const sk = maskText('key=sk-abcdefghijklmnop1234');
  check('sk- 密钥：被打码', sk.value === 'key=***', sk.value);
  check('sk- 密钥：记为 token 类', kinds(sk.hits) === 'token', sk.hits);

  const hex64 = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const h64 = maskText('hash=' + hex64);
  check('64 位十六进制：被打码', h64.value === 'hash=***', h64.value);
  check('64 位十六进制：记为 token 类', kinds(h64.hits) === 'token', h64.hits);

  const h32 = maskText('md5=d41d8cd98f00b204e9800998ecf8427e');
  check('32 位十六进制：被打码', h32.value === 'md5=***', h32.value);

  const h40 = maskText('sha1=da39a3ee5e6b4b0d3255bfef95601890afd80709');
  check('40 位十六进制：被打码', h40.value === 'sha1=***', h40.value);

  const multi = maskText('手机 13900001111，邮箱 qa@example.com');
  check('同一段文本里多处命中', multi.hits.length === 2, multi.hits);
  check('多处命中：摘要里两类都在', /手机号 1/.test(summarizeHits(multi.hits)) && /邮箱 1/.test(summarizeHits(multi.hits)), summarizeHits(multi.hits));

  const urlText = maskText('见 https://t-boss.chehaiyang.com/api/refund?x=1。');
  check('文本里的地址：主机被打码、句号保留', urlText.value === '见 https://host-1/api/refund?x=1。', urlText.value);
  check('文本里的地址：hits 记 host', kinds(urlText.hits) === 'host', urlText.hits);

  check('非字符串输入不炸', maskText(null).value === null && maskText(undefined).hits.length === 0);
}

/* ============================================================
 * 7. 负向对照：这些东西一个都不许打
 * ============================================================ */
{
  const order = maskText('订单号 20261210120000');
  check('负向：14 位订单号不被当手机号/身份证', order.value === '订单号 20261210120000' && order.hits.length === 0, order);

  const port = maskText('监听 :8080 端口');
  check('负向：端口 :8080 不动', port.value === '监听 :8080 端口' && port.hits.length === 0, port);

  const time = maskText('时间 12:30:45');
  check('负向：时间 12:30:45 不动', time.value === '时间 12:30:45' && time.hits.length === 0, time);

  const uuid = maskText('550e8400-e29b-41d4-a716-446655440000');
  check('负向：UUID 不动', uuid.value === '550e8400-e29b-41d4-a716-446655440000' && uuid.hits.length === 0, uuid);

  const oldId = maskText('旧身份证 110105491231002');
  check('负向：15 位老身份证不动（不是 18 位）', oldId.hits.length === 0, oldId);

  const longHash = maskText('长哈希 abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789aa');
  check('负向：超过 64 位的十六进制不被截断打码', longHash.hits.length === 0, longHash);
}

/* ============================================================
 * 8. 幂等：第二次值不变、hits 为空
 * ============================================================ */
{
  const once = maskText('手机 13812345678 / 邮箱 qa@example.com / 见 https://a-host.example.com/x');
  const twice = maskText(once.value);
  check('幂等：maskText 第二次值不变', twice.value === once.value, { a: once.value, b: twice.value });
  check('幂等：maskText 第二次 hits 为空', twice.hits.length === 0, twice.hits);

  const data = { accounts: [{ password: 'p@ss' }] };
  const r1 = maskRecord('sites', data);
  const r2 = maskRecord('sites', r1.value);
  check('幂等：maskRecord 第二次值不变', JSON.stringify(r2.value) === JSON.stringify(r1.value), r2.value);
  check('幂等：maskRecord 第二次 hits 为空', r2.hits.length === 0, r2.hits);

  const e1 = maskEverything('sites', {
    accounts: [{ account: 'admin', password: 'p@ss', note: '手机 13900001111' }],
    note: '接口 https://t-boss.chehaiyang.com/api/x',
    contact: 'qa@example.com'
  });
  const e2 = maskEverything('sites', e1.value);
  check('幂等：maskEverything 第二次值不变', JSON.stringify(e2.value) === JSON.stringify(e1.value), e2.value);
  check('幂等：maskEverything 第二次 hits 为空', e2.hits.length === 0, e2.hits);
  check('幂等：第一次确实有命中（否则上一条是假绿）', e1.hits.length >= 4, e1.hits);
}

/* ============================================================
 * 9. summarizeHits：一行中文摘要
 * ============================================================ */
{
  const s = summarizeHits([{ path: 'a', kind: 'secret' }, { path: 'b', kind: 'secret' }, { path: '', kind: 'phone' }]);
  check('摘要：数量与分类都对', s === '已脱敏 3 处（密钥 2、手机号 1）', s);
  check('空 hits → 明确的「未发现」文案', summarizeHits([]).indexOf('未发现') === 0, summarizeHits([]));
  check('非数组输入不炸', typeof summarizeHits() === 'string' && summarizeHits().indexOf('未发现') === 0);
  const many = summarizeHits([
    { path: '', kind: 'email' },
    { path: '', kind: 'idcard' },
    { path: '', kind: 'jwt' },
    { path: '', kind: 'token' },
    { path: '', kind: 'host' }
  ]);
  check('摘要：五类标签都在且总数正确', many.indexOf('已脱敏 5 处') === 0 && /身份证 1/.test(many) && /主机名 1/.test(many), many);
}

/* ============================================================
 * 10. maskEverything：主入口（结构和文本一起打）
 * ============================================================ */
{
  const data = {
    name: '站点A',
    url: 'https://t-boss.chehaiyang.com/admin',
    accounts: [{ account: 'admin', password: 'p@ss', note: '手机 13900001111' }],
    note: '有问题找 qa@example.com'
  };
  const { value, hits } = maskEverything('sites', data);

  check('主入口：password 变 ***', value.accounts[0].password === MASK, value.accounts[0]);
  check('主入口：正文里的手机号被打码', value.accounts[0].note === '手机 ***', value.accounts[0].note);
  check('主入口：地址主机被打码', /^https:\/\/host-\d+\/admin$/.test(value.url), value.url);
  check('主入口：备注里的邮箱被打码', value.note === '有问题找 ***', value.note);
  check('主入口：account 字段不动', value.accounts[0].account === 'admin', value.accounts[0].account);
  check('主入口：hits 覆盖 secret/phone/host/email', ['secret', 'phone', 'host', 'email'].every((k) => countKind(hits, k) === 1), hits);
  check('主入口：hits 的 path 指向具体字段', hits.some((h) => h.path === 'accounts[0].password') && hits.some((h) => h.path === 'note'), hits);
  check('主入口：原对象没被改', data.accounts[0].password === 'p@ss' && data.url === 'https://t-boss.chehaiyang.com/admin', data);
  check('主入口：数字/布尔字段原样保留', maskEverything('sites', { n: 3, b: false }).value.n === 3);
  check('主入口：位置参数错也不炸', maskEverything('nope', { x: 1 }).value.x === 1);
}

/* ============================================================
 * 11. v1.3.7：审查报告 P0-2 / P1-1 / P1-2 / P1-6 / P3-1 的新契约
 * ============================================================
 * 这一组断言都是「报告里点名的漏 + 误伤」，判据落在真实输入的真实输出上，
 * 不测内部函数名 —— 内部怎么拆是脱敏库自己的事。
 */
{
  console.log('\n== 11. v1.3.7 新增：字符串形态字段 / 鉴权头 / 词表 / URL / 误伤 ==');

  /* ---- P0-2：JSON 字符串形态的 accounts / variables ---- */
  const strVars = { variables: JSON.stringify([{ key: 'TOKEN', value: 'abc-123', secret: true }]) };
  const strVarsOut = maskRecord('sites', strVars);
  check('P0-2：字符串形态 variables 的 value 被打成 ***', strVarsOut.value.variables.indexOf('abc-123') < 0 && strVarsOut.value.variables.indexOf('***') > 0, strVarsOut.value.variables);
  check('P0-2：字符串形态命中记 hit（path 具体到下标）', strVarsOut.hits.some((h) => h.path === 'variables[0].value' && h.kind === 'secret'), strVarsOut.hits);
  check('P0-2：写回的仍是 JSON 字符串（保形，没被改成对象）', typeof strVarsOut.value.variables === 'string' && JSON.parse(strVarsOut.value.variables)[0].key === 'TOKEN', typeof strVarsOut.value.variables);
  check('P0-2：入参一个字节都没改', strVars.variables.indexOf('abc-123') > 0, strVars.variables);

  const strAcc = maskRecord('sites', { accounts: JSON.stringify([{ account: 'admin', password: 'SuperSecret123!' }]) });
  check('P0-2：字符串形态 accounts 的 password 被打成 ***', strAcc.value.accounts.indexOf('SuperSecret123!') < 0, strAcc.value.accounts);

  const strVarsTwice = maskRecord('sites', strVarsOut.value);
  check('P0-2：字符串形态幂等（第二次值不变、hits 空）', JSON.stringify(strVarsTwice.value) === JSON.stringify(strVarsOut.value) && strVarsTwice.hits.length === 0, strVarsTwice);

  const notJson = maskRecord('sites', { variables: 'oops 不是 JSON' });
  check('P0-2：非 JSON 字符串原样保留（没被当成结构）', notJson.value.variables === 'oops 不是 JSON' && notJson.hits.length === 0, notJson);

  const jsonNoHit = maskRecord('sites', { variables: JSON.stringify({ a: 1 }) });
  check('P0-2：是 JSON 但没命中 → 原串一字不动（不重排格式）', jsonNoHit.value.variables === JSON.stringify({ a: 1 }) && jsonNoHit.hits.length === 0, jsonNoHit.value);

  const strDeep = maskEverything('sites', { variables: JSON.stringify([{ key: 'TOKEN', value: 'abc-123' }]) });
  check('P0-2：maskEverything 同样命中字符串形态字段', strDeep.hits.length >= 1 && strDeep.value.variables.indexOf('abc-123') < 0, strDeep);

  /* ---- P1-1：文本鉴权头 ---- */
  const authBasic = maskText('Authorization: Basic dXNlcjpwYXNz');
  check('P1-1：Authorization: Basic 的凭证被打码', authBasic.value === 'Authorization: Basic ***', authBasic.value);
  check('P1-1：Basic 的 hit kind 是 secret', kinds(authBasic.hits) === 'secret', authBasic.hits);
  const xApiKey = maskText('X-Api-Key: abc123');
  check('P1-1：X-Api-Key 的值被打码', xApiKey.value === 'X-Api-Key: ***', xApiKey.value);
  const cookieLine = maskText('Cookie: sid=abcdef123456; uid=7');
  check('P1-1：Cookie 的值被打码', cookieLine.value.indexOf('abcdef123456') < 0 && cookieLine.value.indexOf('Cookie: ***') === 0, cookieLine.value);
  check('P1-1：非敏感头不打（Content-Type 负向对照）', maskText('Content-Type: application/json').hits.length === 0, maskText('Content-Type: application/json'));
  check('P1-1：多行头逐行打码', maskText('Authorization: Basic zzz\nX-Api-Key: abc123').value === 'Authorization: Basic ***\nX-Api-Key: ***', maskText('Authorization: Basic zzz\nX-Api-Key: abc123').value);
  check('P1-1：curl 一行里的多个 -H 都打（引号里的值不吞后面的参数）', maskText('curl -H "X-Api-Key: k1" -H "Cookie: c1" "https://x/y"').value.indexOf('k1') < 0, maskText('curl -H "X-Api-Key: k1" -H "Cookie: c1" "https://x/y"').value);
  check('P1-1：JSON 里的 token 键值也被打', maskText('{"token":"abc123"}').value === '{"token":"***"}', maskText('{"token":"abc123"}').value);
  check('P1-1：文本鉴权头幂等（第二次 hits 空、值不变）', maskText(xApiKey.value).hits.length === 0 && maskText(xApiKey.value).value === xApiKey.value);
  check('P1-1：小写 bearer 的凭证也打', maskText('authorization: bearer abcdef123456').value.indexOf('abcdef123456') < 0, maskText('authorization: bearer abcdef123456').value);

  /* ---- P1-2：词表补齐 ---- */
  const newWords = ['accessKey', 'privateKey', 'clientSecret', 'credential', 'credentials', 'secretKey', 'secret_key', 'Access-Key'];
  const missed = newWords.filter((w) => {
    const o = {};
    o[w] = 'opaque-value';
    return R.maskByName(o).value[w] !== '***';
  });
  check('P1-2：accessKey / privateKey / clientSecret / credential / secretKey 都在词表里', missed.length === 0, missed);

  /* ---- P1-6：URL 与规则覆盖 ---- */
  const urlQuery = maskUrl('https://api.example.com/v1/ping?token=abc123&q=1');
  check('P1-6：查询串里的 token 值被打码（参数名留着）', urlQuery.indexOf('token=***') > 0 && urlQuery.indexOf('abc123') < 0, urlQuery);
  check('P1-6：查询串里不敏感的参数原样保留', urlQuery.indexOf('q=1') > 0, urlQuery);
  check('P1-6：userinfo（user:pass）整段打码', maskUrl('https://admin:SuperSecret@api.example.com:8443/p').indexOf('SuperSecret') < 0, maskUrl('https://admin:SuperSecret@api.example.com:8443/p'));
  check('P1-6：jdbc:mysql:// 这种复合 scheme 也认', maskUrl('jdbc:mysql://db.internal:3306/prod?password=pw123').indexOf('db.internal') < 0, maskUrl('jdbc:mysql://db.internal:3306/prod?password=pw123'));
  check('P1-6：redis:// 的 userinfo 也打码', maskUrl('redis://:pwd123@cache.internal:6379/0').indexOf('pwd123') < 0, maskUrl('redis://:pwd123@cache.internal:6379/0'));
  check('P1-6：maskUrl 幂等（第二次不变）', maskUrl(urlQuery) === urlQuery, [maskUrl(urlQuery), urlQuery]);

  check('P1-6：AKIA 云访问密钥被打码', maskText('key=AKIAIOSFODNN7EXAMPLE').value === 'key=***', maskText('key=AKIAIOSFODNN7EXAMPLE').value);
  check('P1-6：ghp_ 令牌被打码', maskText('ghp_' + 'a'.repeat(36)).value === '***', maskText('ghp_' + 'a'.repeat(36)).value);
  check('P1-6：xoxb 令牌被打码', maskText('xoxb-123456789012-abcdefghijkl').value === '***', maskText('xoxb-123456789012-abcdefghijkl').value);
  const pem = maskText('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----');
  check('P1-6：PEM 私钥整块被打码', pem.value === '***' && pem.hits.length === 1, pem);
  check('P1-6：文本里的 jdbc 连接串也打', maskText('url=jdbc:mysql://db.internal:3306/prod?password=pw123').value.indexOf('db.internal') < 0, maskText('url=jdbc:mysql://db.internal:3306/prod?password=pw123').value);

  /* ---- P3-1：误伤收窄 ---- */
  const boolName = maskByName({ variables: [{ key: 'TOKEN', value: 'abc', secret: true }] });
  check('P3-1：布尔 secret:true 不再被打成 ***', boolName.value.variables[0].secret === true, boolName.value.variables[0]);
  check('P3-1：同一个对象的 value 照常打码（布尔不打不等于不打 value）', boolName.value.variables[0].value === MASK, boolName.value.variables[0]);
  check('P3-1：布尔标志位不产生 hit', boolName.hits.every((h) => h.path === 'variables[0].value'), boolName.hits);

  const hexBare = maskText('trace abcdef0123456789abcdef0123456789');
  check('P3-1：裸 32 位十六进制（traceId 语义）不再被误打', hexBare.hits.length === 0 && hexBare.value === 'trace abcdef0123456789abcdef0123456789', hexBare);
  const hexSha1 = maskText('sha1 da39a3ee5e6b4b0d3255bfef95601890afd80709');
  check('P3-1：裸 40 位十六进制不再被误打', hexSha1.hits.length === 0, hexSha1);
  const hexKey = maskText('token=abcdef0123456789abcdef0123456789');
  check('P3-1：带密钥语义前缀的哈希照旧打（收窄不是放弃）', hexKey.value === 'token=***', hexKey.value);
  check('P3-1：11 位编号不粘着字母数字时仍按手机号打（订单号 20261210120000 本来就不打）', maskText('订单号 20261210120000').hits.length === 0);
  check('P3-1：版本号（0.25.0.1）不被当裸 IPv4 打', maskText('版本 0.25.0.1').hits.length === 0, maskText('版本 0.25.0.1'));
  const bareIp = maskText('客户A-生产-172.16.3.4-登录');
  check('P1-4 依赖：裸内网 IP 被打码（标题里最常见的那种）', bareIp.value.indexOf('172.16.3.4') < 0, bareIp.value);
}

/* ============================================================
 * 12. 零依赖契约（硬规矩：shared/ 里带 node 依赖会构建失败）
 * ============================================================ */
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'shared', 'redact.js'), 'utf8');
  check('不 require electron', !/require\(\s*['"]electron['"]\s*\)/.test(src));
  check('不 require fs / path / os', !/require\(\s*['"](fs|path|os|node:fs|node:path)['"]\s*\)/.test(src));
  // 注释里也出现了 require(...) 的字样（用法示例），先剥注释再数依赖
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reqs = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  check('只 require 本地模块（不带 node_modules 依赖）', reqs.every((t) => t.charAt(0) === '.'), reqs);
  check('依赖只有本地纯模块 collections.js + secretWords.js', reqs.length === 2 && reqs[0] === './collections.js' && reqs[1] === './secretWords.js', reqs);
}

/* ============================================================
 * 13. 脱敏收敛（P3-5）：词表只有一份 —— shared/secretWords.js
 * ============================================================
 * 「什么名字算密钥」原来有两份：redact.js 的精确词表 + 标记，外加 shareForModel.js 兜底里的
 * FB_SECRET_RE（更宽）。两边口径漂移（P1-2）。现在只有 shared/secretWords.js 这一份：
 * redact.js 直接读它，shareForModel.js 的兜底也惰性读它。
 */
{
  const W = require(path.join(__dirname, '..', 'shared', 'secretWords.js'));
  const wsSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'secretWords.js'), 'utf8');
  const redactSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'redact.js'), 'utf8');
  const shareSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'shareForModel.js'), 'utf8');
  const codeOnly = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  check('词表模块导出 isSecretName / normalizeName 与三张表', typeof W.isSecretName === 'function' && typeof W.normalizeName === 'function' && Array.isArray(W.SECRET_KEY_WORDS) && Array.isArray(W.SECRET_NAME_MARKERS) && Array.isArray(W.SECRET_NAME_META_SUFFIX));
  check('词表模块零依赖（代码里不 require 任何模块）', !/require\s*\(/.test(codeOnly(wsSrc)));

  for (const [name, src] of [['redact.js', redactSrc], ['shareForModel.js', shareSrc]]) {
    const code = codeOnly(src);
    const hit = code.match(/SECRET_KEY_WORDS|SECRET_NAME_MARKERS|SECRET_NAME_META_SUFFIX|SECRET_KEY_RE|FB_SECRET_RE/);
    check(name + '：代码里不再定义第二份词表或第二条宽正则', !hit, hit && hit[0]);
    check(name + '：明确 require 了 ./secretWords.js', /require\(\s*['"]\.\/secretWords\.js['"]\s*\)/.test(code));
  }
  check('redact.js 用的是词表模块导出的同一个 isSecretName', /const isSecretName = secretWords\.isSecretName;/.test(redactSrc));

  /* 原来只有兜底认的宽口径（FB_SECRET_RE 能匹配、旧主路径匹配不到）—— 现在主路径也认 */
  const widened = ['mySecret', 'oldPwd', 'csrfToken', 'apiKeyHeader', 'cookieName'];
  const missed = widened.filter((w) => maskByName({ [w]: 'opaque' }).value[w] !== '***');
  check('合并后主路径认原来只有兜底认的名字（mySecret / oldPwd / csrfToken / apiKeyHeader / cookieName）', missed.length === 0, missed);
  check('归一后两边同一套判定：normalizeName 去掉 - 和 _', W.normalizeName('X-Api-Key') === 'xapikey' && W.isSecretName('X-Api-Key') === true);
  check('passphrase 在主路径与词表里都算密钥', maskByName({ passphrase: 'hunter2' }).value.passphrase === MASK && W.isSecretName('passphrase') === true);

  const text = maskText('mySecret: abc123\noldPwd: hunter2\ncsrfToken: tok-999');
  check('文本按名同样吃合并后的词表', text.value.indexOf('abc123') < 0 && text.value.indexOf('hunter2') < 0 && text.value.indexOf('tok-999') < 0, text.value);

  /* 收窄保留：元信息后缀、布尔标志位照旧不打 */
  const meta = maskByName({ passwordHint: '提示文本', tokenLabel: '展示名', passwordMinLength: 8, secret: true });
  check('元信息后缀与布尔标志位仍不打（P3-1 收窄保留）', meta.value.passwordHint === '提示文本' && meta.value.tokenLabel === '展示名' && meta.value.passwordMinLength === 8 && meta.value.secret === true, meta.value);

  /* 普通字段名负向对照：合并后的宽标记不能把日常字段打成密钥 */
  const plain = ['note', 'account', 'amount', 'title', 'pageId', 'method', 'orderId', 'keyboard', 'bypass'];
  const hurt = plain.filter((w) => maskByName({ [w]: 'ok' }).value[w] !== 'ok');
  check('普通字段名不被误伤（note / account / amount / title / pageId / method / orderId / keyboard / bypass）', hurt.length === 0, hurt);
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 脱敏库测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
