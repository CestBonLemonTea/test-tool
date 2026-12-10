'use strict';
/**
 * 环境地址解析（shared/envResolve.js）单测 —— v0.81.0「接口环境管理」数据层。
 *
 * 为什么单独一个套件：
 *   这个文件决定「完整地址 = 哪个根地址 + 哪条路径」。判错的后果比崩溃隐蔽：
 *   · 多拼一个 / 或少拼一段 → 请求打到别的路由，接口一跑就 404，但界面看起来是对的；
 *   · 拿不到地址时悄悄用别的环境顶上 → 测的是 A 环境，以为在测 B。
 *   所以每条边界都钉死，尤其「不 fallback」这条。
 *
 * 纯 unit 档：只读仓库文件 + 内存运算，不碰磁盘、不碰 electron。
 */
const path = require('path');
const {
  joinUrl,
  splitUrl,
  isAbsoluteUrl,
  apiPathOf,
  resolveApiUrl,
  matchSiteByHost,
  siteBaseUrlOf,
  originOf
} = require(path.join(__dirname, '..', 'shared', 'envResolve.js'));
/**
 * v0.82.0：环境变量 → 生成代码。同一份实现（shared/envResolve.js），
 * 这里只测「纯函数这一层」，越界/回执/密钥读法的行为都在这个文件里钉死；
 * 「接线对不对」在 test-codegen-env.cjs（走真 IPC 入口）。
 */
const {
  parseEnvVariables,
  parseKeyValueText,
  siteVariables,
  envSecretExpr,
  substituteEnvVars,
  makeEnvLedger,
  VAR_MAX_DEPTH,
  VAR_MAX_VALUE
} = require(path.join(__dirname, '..', 'shared', 'envResolve.js'));

const results = [];
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ============================================================
 * 1. joinUrl：拼地址
 * ============================================================ */
check('双斜杠：根地址带尾斜杠 + 路径带头斜杠 → 只有一个 /', joinUrl('https://a.com/', '/api/x') === 'https://a.com/api/x', joinUrl('https://a.com/', '/api/x'));
check('两边都没有斜杠也能拼', joinUrl('https://a.com', '/api/x') === 'https://a.com/api/x', joinUrl('https://a.com', '/api/x'));
check('根地址没有尾斜杠 + 路径没有头斜杠', joinUrl('https://a.com', 'api/x') === 'https://a.com/api/x', joinUrl('https://a.com', 'api/x'));
check(
  '根地址带子路径：https://a.com/v1 + /api/x',
  joinUrl('https://a.com/v1', '/api/x') === 'https://a.com/v1/api/x',
  joinUrl('https://a.com/v1', '/api/x')
);
check(
  '根地址带子路径 + 尾斜杠 + 路径无头斜杠',
  joinUrl('https://a.com/v1/', 'api/x') === 'https://a.com/v1/api/x',
  joinUrl('https://a.com/v1/', 'api/x')
);
check('路径里连续斜杠压成一个', joinUrl('https://a.com', '//api//x') === 'https://a.com/api/x', joinUrl('https://a.com', '//api//x'));
check('路径带 query 原样保留', joinUrl('https://a.com', '/api/x?y=1') === 'https://a.com/api/x?y=1', joinUrl('https://a.com', '/api/x?y=1'));
check('根地址带 query 时丢弃（根地址不该带参）', joinUrl('https://a.com/v1?x=1', '/api') === 'https://a.com/v1/api', joinUrl('https://a.com/v1?x=1', '/api'));

check('path 为空 → 返回根地址（去尾斜杠）', joinUrl('https://a.com/v1/', '') === 'https://a.com/v1', joinUrl('https://a.com/v1/', ''));
check('path 只有斜杠 → 返回根地址（去尾斜杠）', joinUrl('https://a.com/', '/') === 'https://a.com', joinUrl('https://a.com/', '/'));
check('根地址为空 → 只给路径（不编占位符）', joinUrl('', '/api/x') === '/api/x', joinUrl('', '/api/x'));
check('根地址没写协议 → 只给路径（拼出来必然错）', joinUrl('a.com', '/api/x') === '/api/x', joinUrl('a.com', '/api/x'));
check('路径本身是绝对地址 → 原样返回，不叠两个域名', joinUrl('https://a.com', 'https://b.com/x') === 'https://b.com/x', joinUrl('https://a.com', 'https://b.com/x'));
check('两边都空 → 空串', joinUrl(null, null) === '', joinUrl(null, null));
check('空白字符被 trim', joinUrl('  https://a.com/  ', '  /api/x  ') === 'https://a.com/api/x', joinUrl('  https://a.com/  ', '  /api/x  '));

/* ============================================================
 * 2. splitUrl：拆地址（base / path）
 * ============================================================ */
check(
  '规格原文样例：https://a.com/v1/api/x?y=1',
  eq(splitUrl('https://a.com/v1/api/x?y=1'), { base: 'https://a.com/v1', path: '/api/x?y=1' }),
  splitUrl('https://a.com/v1/api/x?y=1')
);
check('只有主机 → path 是 /', eq(splitUrl('https://a.com/'), { base: 'https://a.com', path: '/' }), splitUrl('https://a.com/'));
check(
  '普通两段路径（/api/refund）：第一段不像版本号 → base 只到主机',
  eq(splitUrl('https://a.com/api/refund'), { base: 'https://a.com', path: '/api/refund' }),
  splitUrl('https://a.com/api/refund')
);
check('只有一段（/api）：同上', eq(splitUrl('https://a.com/api'), { base: 'https://a.com', path: '/api' }), splitUrl('https://a.com/api'));
check(
  '版本前缀 + 只剩一段（/v1/api）：版本归 base',
  eq(splitUrl('https://a.com/v1/api'), { base: 'https://a.com/v1', path: '/api' }),
  splitUrl('https://a.com/v1/api')
);
check(
  '非版本前缀的中间段（/beta/api/x）→ base 只到主机，不吞 /beta',
  eq(splitUrl('https://a.com/beta/api/x'), { base: 'https://a.com', path: '/beta/api/x' }),
  splitUrl('https://a.com/beta/api/x')
);
check(
  '带小版本的版本前缀（/v2.1/api/x）',
  eq(splitUrl('https://a.com/v2.1/api/x'), { base: 'https://a.com/v2.1', path: '/api/x' }),
  splitUrl('https://a.com/v2.1/api/x')
);
check(
  '带端口 + 版本前缀',
  eq(splitUrl('http://a.com:8080/v1/x'), { base: 'http://a.com:8080/v1', path: '/x' }),
  splitUrl('http://a.com:8080/v1/x')
);
check('hash 留在 path 里（joinUrl 能还原）', eq(splitUrl('https://a.com/v1/api#top'), { base: 'https://a.com/v1', path: '/api#top' }), splitUrl('https://a.com/v1/api#top'));
check('splitUrl + joinUrl 往返一致', joinUrl(splitUrl('https://a.com/v1/api/x?y=1').base, splitUrl('https://a.com/v1/api/x?y=1').path) === 'https://a.com/v1/api/x?y=1');
check('非 http/https 不认（返回空）', eq(splitUrl('ftp://a.com/x'), { base: '', path: '' }), splitUrl('ftp://a.com/x'));
check('相对路径不认（返回空）', eq(splitUrl('/api/x'), { base: '', path: '' }), splitUrl('/api/x'));
check('非法地址不抛异常', eq(splitUrl('http://'), { base: '', path: '' }), splitUrl('http://'));
check('空值不抛异常', eq(splitUrl(null), { base: '', path: '' }), splitUrl(null));

/* ============================================================
 * 3. isAbsoluteUrl
 * ============================================================ */
check('https 是绝对地址', isAbsoluteUrl('https://a.com/x') === true);
check('http 是绝对地址', isAbsoluteUrl('http://a.com') === true);
check('相对路径不是', isAbsoluteUrl('/api/x') === false);
check('裸域名不是', isAbsoluteUrl('a.com') === false);
check('空串不是', isAbsoluteUrl('') === false);
check('null 不是', isAbsoluteUrl(null) === false);
check('其它协议也算「一整条地址」（不该再拿环境去拼）', isAbsoluteUrl('ftp://a.com/x') === true);

/* ============================================================
 * 4. apiPathOf：接口记录里的路径
 * ============================================================ */
check('优先 path 字段', apiPathOf({ path: '/a/b', url: 'https://x.com/z' }) === '/a/b', apiPathOf({ path: '/a/b', url: 'https://x.com/z' }));
check(
  '没有 path 时用 url（相对路径原样）',
  apiPathOf({ path: '', url: '/api/x' }) === '/api/x',
  apiPathOf({ path: '', url: '/api/x' })
);
check('没有 path 时用 url（无前导斜杠也不动）', apiPathOf({ url: 'api/x' }) === 'api/x', apiPathOf({ url: 'api/x' }));
check(
  'url 是绝对地址 → 剥成完整 pathname（保留 query，便于身份判定）',
  apiPathOf({ url: 'https://a.com/v1/api/x?y=1' }) === '/v1/api/x?y=1',
  apiPathOf({ url: 'https://a.com/v1/api/x?y=1' })
);
check('绝对地址带 hash 也保留', apiPathOf({ url: 'https://a.com/api/x#h' }) === '/api/x#h', apiPathOf({ url: 'https://a.com/api/x#h' }));
check('只有主机 → /', apiPathOf({ url: 'https://a.com' }) === '/', apiPathOf({ url: 'https://a.com' }));
check('记录包装对象（{data}）也认', apiPathOf({ id: 'r1', data: { path: '/api/x' } }) === '/api/x', apiPathOf({ id: 'r1', data: { path: '/api/x' } }));
check('空对象 → 空串', apiPathOf({}) === '', apiPathOf({}));
check('null → 空串', apiPathOf(null) === '', apiPathOf(null));

/* ============================================================
 * 5. resolveApiUrl：五种 reason
 * ============================================================ */
check(
  'ok：路径 + 当前环境根地址',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: 'https://test.com/v1' }), {
    url: 'https://test.com/v1/api/x',
    reason: 'ok'
  }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: 'https://test.com/v1' })
);
check(
  'ok：带 query 的路径',
  eq(resolveApiUrl({ url: '/api/x?y=1' }, { baseUrl: 'https://test.com/v1' }), {
    url: 'https://test.com/v1/api/x?y=1',
    reason: 'ok'
  }),
  resolveApiUrl({ url: '/api/x?y=1' }, { baseUrl: 'https://test.com/v1' })
);
check(
  'absolute：接口自己就是完整地址，不被当前环境改写',
  eq(resolveApiUrl({ url: 'https://prod.com/api/x' }, { baseUrl: 'https://test.com' }), {
    url: 'https://prod.com/api/x',
    reason: 'absolute'
  }),
  resolveApiUrl({ url: 'https://prod.com/api/x' }, { baseUrl: 'https://test.com' })
);
check(
  'absolute：没有当前环境也照样给地址（这条不依赖环境）',
  eq(resolveApiUrl({ url: 'https://prod.com/api/x' }, null), { url: 'https://prod.com/api/x', reason: 'absolute' }),
  resolveApiUrl({ url: 'https://prod.com/api/x' }, null)
);
check(
  'absolute：path 字段被填成整条地址也认',
  eq(resolveApiUrl({ path: 'https://prod.com/a' }, { baseUrl: 'https://test.com' }), {
    url: 'https://prod.com/a',
    reason: 'absolute'
  }),
  resolveApiUrl({ path: 'https://prod.com/a' }, { baseUrl: 'https://test.com' })
);
check(
  'no-site：没有当前环境 → 不给地址（不 fallback）',
  eq(resolveApiUrl({ url: '/api/x' }, null), { url: '', reason: 'no-site' }),
  resolveApiUrl({ url: '/api/x' }, null)
);
check(
  'no-base：既没填根地址、地址里也没有域名 → 不给地址（不借别的环境）',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: '' }), { url: '', reason: 'no-base' }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: '' })
);
check(
  'no-base（负向）：url 只有路径 /admin，派不出域名 → 仍是 no-base',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: '', url: '/admin' }), { url: '', reason: 'no-base' }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: '', url: '/admin' })
);
check(
  'no-base：根地址没写协议也算没有（拼出来必然错）',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: 'test.com' }), { url: '', reason: 'no-base' }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: 'test.com' })
);
check(
  '手填的根地址优先（哪怕写得不对），不会被 url 的域名顶掉',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: 'test.com', url: 'https://auto.example.com/admin' }), {
    url: '',
    reason: 'no-base'
  }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: 'test.com', url: 'https://auto.example.com/admin' })
);
check(
  'ok（派生）：baseUrl 留空 + url 是完整地址 → 用 url 的 origin 拼',
  eq(resolveApiUrl({ url: '/api/x' }, { baseUrl: '', url: 'https://auto.example.com/admin' }), {
    url: 'https://auto.example.com/api/x',
    reason: 'ok'
  }),
  resolveApiUrl({ url: '/api/x' }, { baseUrl: '', url: 'https://auto.example.com/admin' })
);
check(
  'ok（派生）：baseUrl 缺字段也一样（导入模板只给了 url）',
  eq(resolveApiUrl({ url: '/api/x' }, { url: 'https://auto.example.com:8443/v1/admin' }), {
    url: 'https://auto.example.com:8443/api/x',
    reason: 'ok'
  }),
  resolveApiUrl({ url: '/api/x' }, { url: 'https://auto.example.com:8443/v1/admin' })
);
check(
  'ok（派生）：url 上的路径 /v1 不进根地址（origin 只取协议+主机+端口）',
  eq(resolveApiUrl({ url: '/api/x' }, { url: 'https://auto.example.com/v1/admin' }), {
    url: 'https://auto.example.com/api/x',
    reason: 'ok'
  }),
  resolveApiUrl({ url: '/api/x' }, { url: 'https://auto.example.com/v1/admin' })
);
check(
  'no-path：接口没路径',
  eq(resolveApiUrl({}, { baseUrl: 'https://test.com' }), { url: '', reason: 'no-path' }),
  resolveApiUrl({}, { baseUrl: 'https://test.com' })
);
check(
  'no-path：路径只有空白',
  eq(resolveApiUrl({ url: '   ' }, { baseUrl: 'https://test.com' }), { url: '', reason: 'no-path' }),
  resolveApiUrl({ url: '   ' }, { baseUrl: 'https://test.com' })
);
check(
  '站点记录包装对象（{id,data:{baseUrl}}）也认',
  eq(resolveApiUrl({ data: { url: '/api/x' } }, { id: 's1', data: { baseUrl: 'https://t.com' } }), {
    url: 'https://t.com/api/x',
    reason: 'ok'
  }),
  resolveApiUrl({ data: { url: '/api/x' } }, { id: 's1', data: { baseUrl: 'https://t.com' } })
);
{
  const reasons = new Set([
    resolveApiUrl({ url: '/x' }, { baseUrl: 'https://a.com' }).reason,
    resolveApiUrl({ url: 'https://b.com/x' }, null).reason,
    resolveApiUrl({ url: '/x' }, null).reason,
    resolveApiUrl({ url: '/x' }, { baseUrl: '' }).reason,
    resolveApiUrl({}, { baseUrl: 'https://a.com' }).reason
  ]);
  check('reason 只可能是这五个值', eq([...reasons].sort(), ['absolute', 'no-base', 'no-path', 'no-site', 'ok']), [...reasons]);
}

/* ============================================================
 * 5.5 siteBaseUrlOf / originOf：根地址「留空 = 从地址派生」
 *
 * 为什么单独钉：派生是**读侧**行为。写盘时必须保持「留空就是留空」，
 * 否则「自动」会变成「自定义」——用户以后改地址，根地址不再跟着变。
 * ============================================================ */
check('siteBaseUrlOf：手填的根地址原样返回', siteBaseUrlOf({ data: { baseUrl: 'https://manual.com/v1' } }) === 'https://manual.com/v1', siteBaseUrlOf({ data: { baseUrl: 'https://manual.com/v1' } }));
check(
  'siteBaseUrlOf：baseUrl 留空 → 从 url 派生 origin',
  siteBaseUrlOf({ data: { baseUrl: '', url: 'https://auto.com/admin' } }) === 'https://auto.com',
  siteBaseUrlOf({ data: { baseUrl: '', url: 'https://auto.com/admin' } })
);
check('siteBaseUrlOf：baseUrl 缺字段 → 派生', siteBaseUrlOf({ url: 'https://auto.com:8443/x' }) === 'https://auto.com:8443', siteBaseUrlOf({ url: 'https://auto.com:8443/x' }));
check('siteBaseUrlOf：url 只有路径 → 派生不出来，空串', siteBaseUrlOf({ data: { url: '/admin' } }) === '', siteBaseUrlOf({ data: { url: '/admin' } }));
check('siteBaseUrlOf：什么都没有 → 空串（不抛）', siteBaseUrlOf(null) === '' && siteBaseUrlOf({}) === '', siteBaseUrlOf({}));
check('siteBaseUrlOf：手填的优先于派生', siteBaseUrlOf({ data: { baseUrl: 'https://manual.com', url: 'https://auto.com/x' } }) === 'https://manual.com');
{
  // 派生必须是只读的：跑一次之后记录里不许多出 baseUrl
  const rec = { id: 'x', data: { url: 'https://auto.com/admin' } };
  siteBaseUrlOf(rec);
  check('siteBaseUrlOf：派生值不回写 data（留空还是留空）', rec.data.baseUrl === undefined, rec.data);
}
check('originOf：只取协议+主机', originOf('https://a.com/x/y?z=1') === 'https://a.com', originOf('https://a.com/x/y?z=1'));
check('originOf：file: 不是 http(s) → 空串', originOf('file:///C:/x') === '', originOf('file:///C:/x'));
check('originOf：非法地址 → 空串', originOf('http://') === '' && originOf('not a url') === '', originOf('http://'));
check('拿不到根地址时 joinUrl 不编占位符（连环兜底）', joinUrl(siteBaseUrlOf({ data: { url: '/admin' } }), '/api/x') === '/api/x');

/* ============================================================
 * 6. matchSiteByHost：按 host（+端口）归环境
 * ============================================================ */
const siteA = { id: 'a', data: { baseUrl: 'https://test.example.com' } };
const siteB = { id: 'b', data: { baseUrl: 'https://test.example.com:8443' } };
const siteC = { id: 'c', data: { baseUrl: 'https://staging.example.com/' } };
const siteNoBase = { id: 'd', data: {} };
const siteNoScheme = { id: 'e', data: { baseUrl: 'test.example.com' } };
const allSites = [siteA, siteB, siteC, siteNoBase, siteNoScheme];

check('http 访问 https 环境也算命中（协议不参与）', matchSiteByHost(allSites, 'http://test.example.com/api/x') === siteA);
check('host 大小写不敏感', matchSiteByHost(allSites, 'https://TEST.example.com/api') === siteA);
check('尾部斜杠不影响', matchSiteByHost(allSites, 'https://test.example.com/') === siteA);
check('路径随便写都只看 host', matchSiteByHost(allSites, 'https://test.example.com/a/b/c?x=1') === siteA);
check('端口精确相等的优先（目标 8443 命中带 8443 的那条）', matchSiteByHost(allSites, 'https://test.example.com:8443/api') === siteB);
check('目标没写端口时命中没写端口的那条', matchSiteByHost([siteB, siteA], 'https://test.example.com/api') === siteA);
check('另一台主机', matchSiteByHost(allSites, 'https://staging.example.com/x') === siteC);
check('没有匹配 → null（绝不自动新建站点）', matchSiteByHost(allSites, 'https://other.com/api') === null);
check('相对地址不参与匹配', matchSiteByHost(allSites, '/api/x') === null);
check('非 http(s) 不参与匹配', matchSiteByHost(allSites, 'ftp://test.example.com/x') === null);
check('sites 不是数组 → null', matchSiteByHost(null, 'https://test.example.com/x') === null);
check('站点没填 baseUrl 被跳过', matchSiteByHost([siteNoBase], 'https://test.example.com/x') === null);
check('baseUrl 没写协议被跳过（拼不出可信 host）', matchSiteByHost([siteNoScheme], 'https://test.example.com/x') === null);
{
  // 只填了 url 的站点（导入模板的形状）：host 从 url 派生，必须参与匹配
  const byUrl = { id: 'u', data: { url: 'https://u.example.com/admin' } };
  check('只填 url 的站点也能按派生 host 命中', matchSiteByHost([byUrl], 'https://u.example.com/api') === byUrl, matchSiteByHost([byUrl], 'https://u.example.com/api'));
  const pathOnly = { id: 'p', data: { url: '/admin' } };
  check('url 只有路径的站点仍被跳过（派不出 host）', matchSiteByHost([pathOnly], 'https://u.example.com/x') === null);
}
check('裸字段对象（{baseUrl}）也能匹配', matchSiteByHost([{ baseUrl: 'https://n.example.com' }], 'https://n.example.com/api') !== null);
check('返回的是原对象（调用方还能拿到 id/title）', matchSiteByHost([siteC], 'https://staging.example.com/').id === 'c');

/* ============================================================
 * 7. 与身份判定对齐（host 不进身份，但路径必须完整）
 * ============================================================ */
{
  const { apiIdentityOf } = require(path.join(__dirname, '..', 'shared', 'apiIdentity.js'));
  const rel = apiIdentityOf('apis', { method: 'POST', url: '/api/refund' });
  const abs = apiIdentityOf('apis', { method: 'POST', url: 'https://test.example.com/v1/api/refund' });
  check('同一接口不同环境 → 身份相同（路径说了算）', rel === 'POST /api/refund', rel);
  check('老记录绝对地址的身份里 host 不算', abs === 'POST /v1/api/refund', abs);
  check('apiPathOf 给出的完整路径能直接用于身份判定', apiIdentityOf('apis', { method: 'POST', url: apiPathOf({ url: 'https://x.com/v1/api/refund' }) }) === 'POST /v1/api/refund');
}

/* ============================================================
 * 8. 四处接线（源码断言）
 *
 * 为什么查源码：这一组防的是「函数写对了，但没人调用」。
 * 地址拼装错会打到 404，可「压根没接上」更安静 —— 界面上还是那条老地址，
 * 谁都不会发现环境白存了。纯函数测不到调用点，只能对源码下断言。
 * 断言写成「关键行必须出现」，不锁格式细节（换行/顺序可变）。
 * ============================================================ */
{
  const fs = require('fs');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  const utilsSrc = read('src/utils.ts');
  check(
    '① buildCurl 收第二个参数（复制时能用环境地址覆盖记录里的地址）',
    /export function buildCurl\(\s*rec:\s*[^,)]+,\s*urlOverride/.test(utilsSrc)
  );

  const cpSrc = read('src/components/CollectionPage.tsx');
  check('② 列表复制走 buildCurl(r, envUrlOf(r))', /buildCurl\(r,\s*envUrlOf\(r\)\)/.test(cpSrc));
  check('③ 列表字段剔掉 url 列（避免和「完整地址」列重复）', /listFieldsWithEnv\(conf\)/.test(cpSrc));

  const rdSrc = read('src/components/RecordDetail.tsx');
  check('④ 详情复制也传环境地址', /buildCurl\(record,\s*envUrlOf\(record\)\)/.test(rdSrc));

  const bricksSrc = read('src/components/api-bricks/ApiBricksPanel.tsx');
  check('⑤ 接口积木的 BaseUrl 空着才自动填（用户填过就不动）', /baseUrlTouched/.test(bricksSrc) && /envBaseUrl/.test(bricksSrc));
  check('⑥ 接口积木的 placeholder 说清「留空跟随当前环境」', /留空就跟随当前环境/.test(bricksSrc));

  const storeSrc = read('src/features/env/store.ts');
  check('⑦ 渲染层只有一份取址入口 envUrlOf', /export function envUrlOf/.test(storeSrc));

  const resolveSrc = read('src/features/env/resolve.ts');
  check(
    '⑧ 渲染层的 resolve.ts 是 shared 的薄壳（不许自己再实现一遍拼地址）',
    /from '\.\.\/\.\.\/\.\.\/shared\/envResolve'/.test(resolveSrc) && !/function joinUrl/.test(resolveSrc)
  );
}

/* ============================================================
 * 9. parseEnvVariables：站点记录里的「环境变量」表
 *
 * 为什么这么多边界：这张表是**手填**的（界面上一行一个），
 * 里面什么样都可能出现。解析器一旦抛异常，整条生成链路就断了；
 * 一旦把不合法的 key 放进表，占位正则又匹配不到它 —— 两边都得钉死。
 * ============================================================ */
{
  check(
    '存盘形状（JSON 字符串）能解析',
    eq(parseEnvVariables('[{"key":"host","value":"https://a.com"},{"key":"token","value":"t","secret":true}]'), [
      { key: 'host', value: 'https://a.com', secret: false },
      { key: 'token', value: 't', secret: true }
    ]),
    parseEnvVariables('[{"key":"host","value":"https://a.com"}]')
  );
  check('已经是数组也认', parseEnvVariables([{ key: 'a', value: 1 }])[0].value === '1');
  check('{key: value} 对象也认', eq(parseEnvVariables({ host: 'h' }), [{ key: 'host', value: 'h', secret: false }]));
  check(
    '对象里嵌套 {value, secret} 也认',
    eq(parseEnvVariables({ token: { value: 't', secret: true } }), [{ key: 'token', value: 't', secret: true }])
  );
  check('坏 JSON → 空表（绝不抛）', eq(parseEnvVariables('{not json'), []));
  check('空串 → 空表', eq(parseEnvVariables(''), []));
  check('null → 空表', eq(parseEnvVariables(null), []));
  check('数字这种垃圾形状 → 空表', eq(parseEnvVariables(42), []));
  check('值缺失时按空串（不是 undefined）', parseEnvVariables([{ key: 'a' }])[0].value === '');
  check(
    '非法 key 丢掉（含空格 / 中文 / 以数字开头）',
    eq(parseEnvVariables([{ key: 'a b' }, { key: '中文' }, { key: '1x' }, { key: 'ok_1' }]).map((v) => v.key), ['ok_1']),
    parseEnvVariables([{ key: 'a b' }, { key: '中文' }, { key: '1x' }, { key: 'ok_1' }])
  );
  check('重复 key 取第一个（先写的赢）', eq(parseEnvVariables([{ key: 'a', value: '1' }, { key: 'a', value: '2' }]).map((v) => v.value), ['1']));
  check(
    'secret 写成字符串 "true" 也算密钥（写漏一次就泄密，宁可多读一次配置）',
    parseEnvVariables([{ key: 't', value: 'x', secret: 'true' }])[0].secret === true
  );
  check('secret 写成 "false" 不算', parseEnvVariables([{ key: 't', value: 'x', secret: 'false' }])[0].secret === false);
  check('非对象项丢掉（数组里混了 null / 字符串）', eq(parseEnvVariables([null, 'x', { key: 'a', value: '1' }]).length, 1));
  {
    const many = [];
    for (let i = 0; i < 300; i += 1) many.push({ key: 'v' + i, value: String(i) });
    check('变量表有上限（200 条，防贴错东西）', parseEnvVariables(many).length === 200, parseEnvVariables(many).length);
  }
}

check('siteVariables：{id,data:{variables}} 包装形状', siteVariables({ id: 's1', data: { variables: '[{"key":"a","value":"1"}]' } })[0].value === '1');
check('siteVariables：裸字段形状', siteVariables({ variables: '[{"key":"a","value":"2"}]' })[0].value === '2');
check('siteVariables：站点没填变量 → 空表', eq(siteVariables({ data: {} }), []));
check('siteVariables：null 也不抛', eq(siteVariables(null), []));

/* ============================================================
 * 9.5 v0.82.2：KEY=VALUE 纯文本（界面与生成器共用 parseKeyValueText）
 *
 * 为什么这条重要：v0.81.0 交付时界面那份的文本分支是死代码（`list` 永不为 null），
 * 富文本记录在界面上显示 0 行、生成时替换成 0 个变量 —— 两头都「看起来正常」。
 * 现在解析只此一份，两个调用方各自的策略（界面不过滤名字、生成器有 VAR_KEY_RE）分开测。
 ============================================================ */
check(
  'parseKeyValueText：一行一条，第一个 = 之前是名字、之后整段是值',
  JSON.stringify(parseKeyValueText('token=a=b')) === JSON.stringify([{ key: 'token', value: 'a=b' }]),
  JSON.stringify(parseKeyValueText('token=a=b'))
);
check(
  'parseKeyValueText：# 注释 / 空行 / 名字为空 / 没有 = 的行都跳过',
  JSON.stringify(parseKeyValueText('# 说明\n\n=v\nnoequals\n  k  =  v  ')) === JSON.stringify([{ key: 'k', value: 'v' }]),
  JSON.stringify(parseKeyValueText('# 说明\n\n=v\nnoequals\n  k  =  v  '))
);
check('parseKeyValueText：空输入 → 空表（不抛）', eq(parseKeyValueText(null), []) && eq(parseKeyValueText(''), []));
check(
  'parseEnvVariables：纯文本记录现在读得出来（这条以前返回空数组）',
  JSON.stringify(parseEnvVariables('token=abc\ntenant=1001')) ===
    JSON.stringify([
      { key: 'token', value: 'abc', secret: false },
      { key: 'tenant', value: '1001', secret: false }
    ]),
  JSON.stringify(parseEnvVariables('token=abc\ntenant=1001'))
);
check(
  'parseEnvVariables：文本里的变量名仍按 VAR_KEY_RE 收口（界面能填中文名，生成时不算变量）',
  parseEnvVariables('中文名=1\nok_name=2').length === 1,
  JSON.stringify(parseEnvVariables('中文名=1\nok_name=2'))
);
check(
  'parseEnvVariables：JSON 形状优先级不变（是 JSON 就按 JSON 读，别把 JSON 当文本切）',
  parseEnvVariables('{"token":"abc"}')[0].value === 'abc'
);
check(
  'parseEnvVariables：坏 JSON 落文本分支也不炸（没有 = 就是空表）',
  eq(parseEnvVariables('[{"key":"a"'), [])
);

/* ============================================================
 * 10. envSecretExpr：密钥变量「读配置」的写法
 ============================================================ */
check('java → System.getProperty(键, 空默认)', envSecretExpr('java', 'token') === 'System.getProperty("token", "")', envSecretExpr('java', 'token'));
check('python → os.environ.get(大写, 空默认)', envSecretExpr('python', 'token') === 'os.environ.get("TOKEN", "")', envSecretExpr('python', 'token'));
check('python：点/横线降成下划线再大写', envSecretExpr('python', 'env.api-key') === 'os.environ.get("ENV_API_KEY", "")', envSecretExpr('python', 'env.api-key'));
check('js → process.env（本仓库暂没有 JS 目标，留着给将来）', envSecretExpr('js', 'token') === "(process.env.TOKEN || '')");
check('不认识的语言 → null（调用方要原样保留 + 告警）', envSecretExpr('ruby', 'token') === null);
check('非法变量名 → null（绝不拼进代码）', envSecretExpr('java', 'a"b') === null);

/* ============================================================
 * 11. substituteEnvVars：占位替换
 ============================================================ */
{
  const vars = [
    { key: 'host', value: 'https://real.com', secret: false },
    { key: 'uid', value: '42', secret: false },
    { key: 'token', value: 'SECRET-PLAIN', secret: true }
  ];

  check('普通变量直接换成值', substituteEnvVars('/api/user/{{uid}}', { vars }) === '/api/user/42');
  check('同一个占位出现两次都换', substituteEnvVars('{{uid}}-{{uid}}', { vars }) === '42-42');
  check('占位里面带空格也认（{{ uid }}）', substituteEnvVars('x={{ uid }}', { vars }) === 'x=42');
  check('一个占位都没有 → 原样返回', substituteEnvVars('/api/x', { vars }) === '/api/x');
  check('非字符串输入不抛（null → 空串）', substituteEnvVars(null, { vars }) === '');

  {
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('/api/user/{{nobody}}', { vars, ledger });
    check('取不到值的占位**原样保留**（不换空串，否则会打错接口）', out === '/api/user/{{nobody}}', out);
    check('取不到值进 missing', eq(ledger.missing, ['nobody']), ledger.missing);
    check('取不到值有一条警告（文案点出占位名）', ledger.warnings.length === 1 && /nobody/.test(ledger.warnings[0]), ledger.warnings);
    check('取不到值不算 used', eq(ledger.used, []), ledger.used);
  }

  {
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('/api/u/{{uid}}', { vars, ledger });
    check('换上了进 used', eq(ledger.used, ['uid']), ledger.used);
    check('普通变量不进 secrets', eq(ledger.secrets, []), ledger.secrets);
    check('换上了就不留占位', out === '/api/u/42');
  }

  {
    // 密钥：默认（落代码那一遍）换成读配置的片段，明文绝不出现
    const ledger = makeEnvLedger();
    const javaOut = substituteEnvVars('?t={{token}}', { vars, ledger, kind: 'java' });
    check(
      'java 密钥 → 拼进双引号字面量的读配置片段（收尾的那个引号由模板给）',
      javaOut === '?t=" + System.getProperty("token", "") + "',
      javaOut
    );
    check('java 密钥的明文不在结果里（这是硬要求：绝不泄密）', javaOut.indexOf('SECRET-PLAIN') < 0);
    check('密钥进 secrets 回执', eq(ledger.secrets, ['token']), ledger.secrets);
    check('密钥也算 used', eq(ledger.used, ['token']), ledger.used);

    const pyLedger = makeEnvLedger();
    const pyOut = substituteEnvVars('?t={{token}}', { vars, ledger: pyLedger, kind: 'python' });
    check('python 密钥 → os.environ.get', pyOut === '?t=" + os.environ.get("TOKEN", "") + "', pyOut);
    check('python 密钥的明文不在结果里', pyOut.indexOf('SECRET-PLAIN') < 0);
  }

  {
    // keepSecrets：先拼地址那一遍（IPC）用，占位留着，后面的 layer 再换
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('/api/{{token}}/x', { vars, ledger, keepSecrets: true });
    check('keepSecrets：密钥占位原样留', out === '/api/{{token}}/x', out);
    check('keepSecrets：密钥不记 used（这一遍没换）', eq(ledger.used, []), ledger.used);
  }

  {
    // displayMode：注释 / docstring 用
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('{{token}} 与 {{uid}}', { vars, ledger, displayMode: true });
    check('displayMode：普通变量照样换、密钥保留占位', out === '{{token}} 与 42', out);
    check('displayMode：密钥不记任何账', eq(ledger.used, ['uid']) && eq(ledger.secrets, []), ledger);
  }

  {
    // 值里还能套占位（递归），但层数有上限
    const chain = [
      { key: 'a', value: '{{b}}', secret: false },
      { key: 'b', value: '{{c}}', secret: false },
      { key: 'c', value: '{{d}}', secret: false },
      { key: 'd', value: 'deep', secret: false }
    ];
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('{{a}}', { vars: chain, ledger });
    check('递归替换有上限（' + VAR_MAX_DEPTH + ' 层），到顶保留占位', out === '{{d}}', out);
    check('到顶的占位进 missing 并说明原因', ledger.missing.indexOf('d') >= 0 && /层/.test(ledger.warnings.join('')), ledger);
  }

  {
    // 自引用（a → {{a}}）不能无限转
    const self = [{ key: 'a', value: '{{a}}', secret: false }];
    const out = substituteEnvVars('{{a}}', { vars: self, ledger: makeEnvLedger() });
    check('自引用不会死循环（到深度上限停住）', out === '{{a}}', out);
  }

  {
    // 单值 8KB 上限
    const big = [{ key: 'cert', value: 'x'.repeat(VAR_MAX_VALUE + 1), secret: false }];
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('{{cert}}', { vars: big, ledger });
    check('值超过 8KB → 不替换、原样保留', out === '{{cert}}', out.slice(0, 20));
    check('超长值的警告说明是尺寸问题', /KB/.test(ledger.warnings.join('')), ledger.warnings);
  }

  {
    // 不认识的 kind（将来加别的语言）：密钥原样保留 + 告警，不泄密
    const ledger = makeEnvLedger();
    const out = substituteEnvVars('{{token}}', { vars, ledger, kind: 'ruby' });
    check('不认识的目标语言 → 密钥保留占位（宁可让用户手填）', out === '{{token}}', out);
    check('不认识的目标语言 → 有告警', ledger.warnings.length === 1, ledger.warnings);
  }
}

/* ---------- 汇总 ---------- */
const failed = results.filter((r) => !r.ok);
console.log('===== 环境地址解析测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
