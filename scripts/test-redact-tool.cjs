/*
 * 工具箱「数据脱敏」测试套件（v1.17.0 建立；v1.18.1 加版式护栏；v1.19.0 分层脱敏：标识保留头尾、凭证整段抹）
 *
 * 四块证据：
 *   1. shared/redactTool.js 纯函数 —— JSON 分支（输出仍合法 JSON；密码/令牌/头整段 ***；手机号/邮箱/身份证/账号
 *      部分打码且形状固定；账号开关；嵌套数组、对象型 user、空值、未在规则内的不动；幂等；不改入参）；
 *      纯文本分支（邮箱/手机号/身份证部分；账号 name=value 部分；凭证仍 ***；中文标点不吞后文；裸词边界）；
 *   2. 分层口径 —— 标识类保留头尾/域名；凭证类（password/token/Cookie/Authorization/JWT/Bearer/PEM…）不保留任何字符；
 *      共享引擎 shared/redact.js 没被改（仍整段 ***，AI 外发/导出/运行输出不受影响）；
 *   3. shared/redact.js 的 summarizeHits 认识 account → 「账号 N」；
 *   4. Toolbox.tsx / 03-pages.css / styles.css 的源码与样式契约（卡片布局、文案、纯本地：redactTool 只 require ./redact.js）。
 *
 * 零依赖：node:assert 不用，手写 check / checkFn，末行打印 `X passed, Y failed, 0 skipped`。
 * 跑法：node scripts/test-redact-tool.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const redact = require('../shared/redact.js');
const { redactPasted, isAccountKey, partialAccount, maskTextPartial } = require('../shared/redactTool.js');

const SAMPLE_JSON = JSON.stringify(
  {
    username: 'qa_li',
    account: 'admin',
    password: 'Abc@123456',
    token: 'tok_live_9f8e7d',
    accessToken: 'at_1234567890abcdef',
    refresh_token: 'rt_1234567890abcdef',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer abc.def.ghi',
      Cookie: 'JSESSIONID=ABC123; uid=1001'
    },
    phone: '13800138000',
    email: 'qa@example.com',
    idCard: '110101199001011234',
    note: '订单号 SO202612260001，收货人张三',
    profile: { id: '1001', name: '张三' }
  },
  null,
  2
);

/* ============================================================
 * 1. JSON 分支：输出仍是合法 JSON；凭证整段抹、标识部分打
 * ============================================================ */
checkFn('JSON 分支：输出仍是合法 JSON（Authorization: "Bearer xxx" 不再吞引号/括号）', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (r.kind !== 'json') throw new Error('kind=' + r.kind);
  JSON.parse(r.value); // 抛错即失败
});

checkFn('凭证类：password / token / accessToken / refresh_token 一律整段 ***（不保留头尾）', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  for (const k of ['password', 'token', 'accessToken', 'refresh_token']) {
    if (!out.includes('"' + k + '": "***"')) throw new Error(k + ' 没整段打码');
  }
  if (out.includes('Abc@') || out.includes('tok_live') || out.includes('at_123456') || out.includes('rt_123456')) {
    throw new Error('凭证头尾残留在输出里');
  }
});

checkFn('凭证类：Authorization / Cookie / Bearer 整段 ***；非敏感头保留', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (!out.includes('"Authorization": "***"')) throw new Error('Authorization 没打码');
  if (!out.includes('"Cookie": "***"')) throw new Error('Cookie 没打码');
  if (out.includes('abc.def.ghi') || out.includes('JSESSIONID') || out.includes('Bearer')) throw new Error('凭证残留在输出里');
  if (!out.includes('"Content-Type": "application/json"')) throw new Error('非敏感头被误伤');
});

checkFn('标识类：手机号 → 138****8000（前 3 后 4，中间 4 个 *），不残留完整原值', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (out.includes('13800138000')) throw new Error('手机号完整原值残留');
  if (!out.includes('"phone": "138****8000"')) throw new Error('手机号形状不对');
});

checkFn('标识类：邮箱 → ***@域名（本地部分整体抹掉、保留域名）', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (out.includes('qa@example.com')) throw new Error('邮箱完整原值残留');
  if (out.includes('qa@')) throw new Error('邮箱本地部分残留');
  if (!out.includes('"email": "***@example.com"')) throw new Error('邮箱形状不对');
});

checkFn('标识类：身份证 → 110101********1234（前 6 后 4，中间 8 个 *）', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (out.includes('110101199001011234')) throw new Error('身份证完整原值残留');
  if (!out.includes('"idCard": "110101********1234"')) throw new Error('身份证形状不对');
});

checkFn('标识类：自由文本里出现的手机号 / 邮箱 / 身份证同样部分打码（note 字段）', () => {
  const r = redactPasted(JSON.stringify({ note: '联系人 13800138000，邮箱 asd@fgh.com，证件 44030119900101123X，订单 SO202612260001' }));
  const o = JSON.parse(r.value).note;
  if (!o.includes('138****8000')) throw new Error('文本里的手机号没部分打: ' + o);
  if (!o.includes('***@fgh.com')) throw new Error('文本里的邮箱没部分打: ' + o);
  if (!o.includes('440301********123X')) throw new Error('文本里的身份证没部分打（末位 X 保留）: ' + o);
  if (o.includes('13800138000') || o.includes('asd@fgh.com') || o.includes('44030119900101123X')) throw new Error('完整标识残留: ' + o);
  if (!o.includes('订单 SO202612260001')) throw new Error('普通业务文本被误伤: ' + o);
});

checkFn('账号类（username / account）默认部分打码：qa_li→q***i、admin→a***n；可关', () => {
  const on = redactPasted(SAMPLE_JSON).value;
  const o = JSON.parse(on);
  if (o.username !== 'q***i') throw new Error('username 形状不对: ' + o.username);
  if (o.account !== 'a***n') throw new Error('account 形状不对: ' + o.account);
  const off = redactPasted(SAMPLE_JSON, { maskAccounts: false }).value;
  if (!off.includes('"username": "qa_li"') || !off.includes('"account": "admin"')) throw new Error('关掉后账号应保留原值');
  // 关掉账号后，密码 / 令牌 / 手机号仍然要打——开关只影响账号这一层
  if (!off.includes('"password": "***"') || !off.includes('"token": "***"')) throw new Error('关账号把密钥也弄丢了');
  if (!off.includes('"phone": "138****8000"')) throw new Error('关账号把手机号也放跑了');
  JSON.parse(off);
});

checkFn('账号类形状：长度 ≥6 头 2 尾 2；3–5 头 1 尾 1；≤2 整体 ***（大小写 / 下划线 / 连字符 / 中文键都认）', () => {
  const s = JSON.stringify({
    userName: 'alice001',
    user_name: 'bob_0002',
    'login-name': 'carol003',
    loginName: 'dave0004',
    login: 'eve005',
    account_name: 'frank006',
    accountName: 'grace007',
    uid: 100120,
    账号: 'zhangsan',
    account: 'ab',
    user: 'abc'
  });
  const r = redactPasted(s);
  const o = JSON.parse(r.value);
  const want = {
    userName: 'al***01',
    user_name: 'bo***02',
    'login-name': 'ca***03',
    loginName: 'da***04',
    login: 'ev***05',
    account_name: 'fr***06',
    accountName: 'gr***07',
    uid: '10***20',
    账号: 'zh***an',
    account: '***',
    user: 'a***c'
  };
  for (const k of Object.keys(want)) if (o[k] !== want[k]) throw new Error(k + ' 应为 ' + want[k] + '，实际 ' + JSON.stringify(o[k]));
  for (const raw of ['alice001', 'bob_0002', 'carol003', 'dave0004', 'eve005', 'frank006', 'grace007', '100120', 'zhangsan']) {
    if (r.value.includes(raw)) throw new Error('账号原值残留: ' + raw);
  }
});

checkFn('JSON 分支：对象型的 user 不整棵抹平（只认原始值的账号字段；内部 password 仍整段 ***）', () => {
  const r = redactPasted(JSON.stringify({ user: { id: '1001', name: '张三', password: 'x123456' } }));
  const o = JSON.parse(r.value);
  if (!o.user || typeof o.user !== 'object') throw new Error('user 对象被整个打码了');
  if (o.user.password !== '***') throw new Error('user.password 没打码');
  if (o.user.name !== '张三') throw new Error('user.name 不该动');
});

checkFn('JSON 分支：嵌套数组里的账号部分打码 + 密钥整段 ***', () => {
  const r = redactPasted(JSON.stringify({ accounts: [{ username: 'alice_one', password: 'p1pass' }, { username: 'bob_two2', password: 'p2pass' }] }));
  const o = JSON.parse(r.value);
  if (o.accounts[0].username !== 'al***ne' || o.accounts[1].username !== 'bo***o2') throw new Error('数组里的账号形状不对: ' + JSON.stringify(o.accounts.map((x) => x.username)));
  if (o.accounts[0].password !== '***' || o.accounts[1].password !== '***') throw new Error('数组里的密码没整段打码');
});

checkFn('账号位置放的是邮箱 / 手机号 / 身份证 → 按标识形状打（***@域名 / 138****8000 / 110101********1234），不再二次打码', () => {
  const r = redactPasted(JSON.stringify({ username: 'asd@fgh.com', loginName: '13800138000', uid: '110101199001011234' }));
  const o = JSON.parse(r.value);
  if (o.username !== '***@fgh.com') throw new Error('邮箱型账号不对: ' + o.username);
  if (o.loginName !== '138****8000') throw new Error('手机号型账号不对: ' + o.loginName);
  if (o.uid !== '110101********1234') throw new Error('身份证型账号不对: ' + o.uid);
  if (r.hits.some((h) => h.kind === 'account')) throw new Error('标识型账号不该再记 account 命中');
  const kinds = r.hits.map((h) => h.kind).sort().join(',');
  if (kinds !== 'email,idcard,phone') throw new Error('命中类别不对: ' + kinds);
});

checkFn('JSON 分支：账号是空串 / null / 布尔时不算命中', () => {
  const r = redactPasted(JSON.stringify({ username: '', account: null, uid: true, password: 'A123456' }));
  const o = JSON.parse(r.value);
  if (o.username !== '' || o.account !== null || o.uid !== true) throw new Error('空值 / 布尔被误改');
  if (o.password !== '***') throw new Error('password 没整段打码');
  const acctHits = r.hits.filter((h) => h.kind === 'account').length;
  if (acctHits !== 0) throw new Error('账号命中数应为 0，实际 ' + acctHits);
});

checkFn('JSON 分支：没在规则里的不硬猜（订单号 / 姓名保留）——并在界面里明确告知边界与分层口径', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (!r.value.includes('订单号 SO202612260001')) throw new Error('订单号被误伤');
  if (!r.value.includes('张三')) throw new Error('姓名被误伤（引擎本来就不认姓名）');
  const src = read('src/pages/Toolbox.tsx');
  if (!src.includes('不是万能的') || !src.includes('转发前请自己再扫一眼')) throw new Error('界面缺「不是万能」边界提示');
  if (!src.includes('保留一点头尾或域名') || !src.includes('凭证仍然整段抹成 ***')) throw new Error('界面缺「标识保留头尾 / 凭证整段抹」的说明');
});

checkFn('JSON 分支：摘要带「账号」标签且总数 = hits 数（含账号）', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (r.count !== r.hits.length) throw new Error('count 与 hits 不一致');
  if (!/^已脱敏 \d+ 处（/.test(r.summary)) throw new Error('摘要格式不对: ' + r.summary);
  if (!/账号 2/.test(r.summary)) throw new Error('摘要里没有账号 2: ' + r.summary);
  if (!/密钥/.test(r.summary)) throw new Error('摘要里没有密钥: ' + r.summary);
  if (!/手机号/.test(r.summary) || !/邮箱/.test(r.summary) || !/身份证/.test(r.summary)) throw new Error('摘要里缺标识类别: ' + r.summary);
  const off = redactPasted(SAMPLE_JSON, { maskAccounts: false });
  if (/账号/.test(off.summary)) throw new Error('关掉账号后摘要不该有账号: ' + off.summary);
  if (off.count !== r.count - 2) throw new Error('关账号后命中数应少 2');
});

checkFn('幂等：对脱敏结果再脱一次 → 0 命中、摘要「未发现」、输出一字不变（JSON 与文本都验）', () => {
  const first = redactPasted(SAMPLE_JSON);
  const second = redactPasted(first.value);
  if (second.count !== 0) throw new Error('第二次还有命中: ' + JSON.stringify(second.hits.slice(0, 5)));
  if (second.summary !== '未发现需要脱敏的内容') throw new Error('第二次摘要: ' + second.summary);
  if (second.value !== first.value) throw new Error('第二次输出变了');
  // 账号开关关掉、标识已被部分打码的稿子再跑也不重复打
  const off1 = redactPasted(SAMPLE_JSON, { maskAccounts: false });
  const off2 = redactPasted(off1.value, { maskAccounts: false });
  if (off2.count !== 0 || off2.value !== off1.value) throw new Error('关账号稿件二次脱敏有命中: ' + off2.summary);
  // 文本分支
  const t1 = redactPasted('username=qa_li password=Abc@123456 phone 13800138000 email asd@fgh.com');
  const t2 = redactPasted(t1.value);
  if (t2.count !== 0 || t2.value !== t1.value) throw new Error('文本分支不幂等: ' + t2.summary);
});

checkFn('入参不被修改；JSON 带 BOM 也认；JSON 标量走文本分支', () => {
  const obj = { username: 'qa_li', password: 'Abc@123456' };
  const s = JSON.stringify(obj);
  redactPasted(s);
  if (obj.username !== 'qa_li' || obj.password !== 'Abc@123456') throw new Error('入参被改');
  if (s.indexOf('username') < 0) throw new Error('原字符串被改');
  const bom = '\uFEFF' + JSON.stringify({ username: 'qa_li' });
  const rb = redactPasted(bom);
  if (rb.kind !== 'json' || !rb.value.includes('"username": "q***i"')) throw new Error('BOM JSON 没认或账号形状不对: ' + rb.value);
  const scalar = redactPasted('"just a string 13800138000"');
  if (scalar.kind !== 'text' || scalar.value.includes('13800138000') || !scalar.value.includes('138****8000')) {
    throw new Error('JSON 标量分支不对: ' + JSON.stringify({ kind: scalar.kind, v: scalar.value }));
  }
});

checkFn('空入参 / 纯空白：kind=empty、0 命中、不改内容', () => {
  for (const v of ['', '   \n\t ', undefined, null]) {
    const r = redactPasted(v);
    if (r.kind !== 'empty' || r.count !== 0 || r.value !== (v === undefined || v === null ? '' : String(v))) throw new Error('空入参返回不对: ' + JSON.stringify(r));
    if (r.summary !== '未发现需要脱敏的内容') throw new Error('空入参摘要: ' + r.summary);
  }
});

/* ============================================================
 * 2. 纯文本分支：日志 / cURL / 非严格 JSON
 * ============================================================ */
checkFn('文本分支：username= / "username":"…" / 账号：… 都按账号部分打码；密码整段 ***；中文逗号后的内容保留', () => {
  const s = 'login username=qa_li&x=1\n{"username":"qa_li","password":"Abc@123456"}\n账号：admin，密码已重置';
  const r = redactPasted(s);
  if (r.kind !== 'text') throw new Error('应走文本分支');
  if (r.value.includes('qa_li') || r.value.includes('admin')) throw new Error('账号原值残留: ' + r.value);
  if (!r.value.includes('username=q***i&x=1')) throw new Error('name=value 账号形状不对或后续参数被吞: ' + r.value);
  if (!r.value.includes('"username":"q***i"')) throw new Error('JSON 样式账号形状不对: ' + r.value);
  if (!r.value.includes('"password":"***"')) throw new Error('password 没整段打码: ' + r.value);
  if (!r.value.includes('账号：a***n，密码已重置')) throw new Error('中文标点后的正文被吞或账号形状不对: ' + r.value);
});

checkFn('文本分支：关掉账号开关 → username 留着，但密码 / token 整段 ***、手机号部分打码', () => {
  const s = 'username=qa_li password=Abc@123456 token=tok_live_9f8e7d phone 13800138000';
  const r = redactPasted(s, { maskAccounts: false });
  if (!r.value.includes('username=qa_li')) throw new Error('关掉后 username 应保留: ' + r.value);
  if (!r.value.includes('password=***') || !r.value.includes('token=***')) throw new Error('其它脱敏项丢了: ' + r.value);
  if (r.value.includes('13800138000') || !r.value.includes('phone 138****8000')) throw new Error('手机号没按部分形状打: ' + r.value);
});

checkFn('文本分支：邮箱 / 手机号 / 身份证夹在句子里也按标识形状打（身份证末位 X 保留）', () => {
  const r = redactPasted('联系 asd@fgh.com / 13800138000，证件 11010119900101123X，订单 SO202612260001');
  if (!r.value.includes('asd@fgh.com') === false) throw new Error('邮箱没打: ' + r.value);
  if (!r.value.includes('***@fgh.com') || !r.value.includes('138****8000') || !r.value.includes('110101********123X')) throw new Error('标识形状不对: ' + r.value);
  if (!r.value.includes('订单 SO202612260001')) throw new Error('业务编号被误伤: ' + r.value);
});

checkFn('文本分支：账号值是邮箱时不二次打码（账号：asd@fgh.com → 账号：***@fgh.com）', () => {
  const r = redactPasted('账号：asd@fgh.com，请查收');
  if (!r.value.includes('账号：***@fgh.com，请查收')) throw new Error('输出不对: ' + r.value);
  if (r.hits.some((h) => h.kind === 'account')) throw new Error('邮箱型账号不该记 account 命中: ' + JSON.stringify(r.hits));
});

checkFn('文本分支：Authorization Bearer / JWT / 私钥 / 密钥参数等凭证仍然整段 ***', () => {
  const r = redactPasted('Authorization: Bearer abc.def.ghi\nX-Api-Key: k_short_secret\njwt eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjF9.abcdef123456\ncall https://api.example.com/v2/order?access_token=abc123&page=2');
  const v = r.value;
  if (!v.includes('Authorization: Bearer ***')) throw new Error('Bearer 没整段打: ' + v);
  if (!v.includes('X-Api-Key: ***')) throw new Error('X-Api-Key 没整段打: ' + v);
  if (v.includes('eyJhbGci') || v.includes('abcdef123456') || v.includes('abc.def.ghi') || v.includes('k_short_secret') || v.includes('abc123')) throw new Error('凭证残留: ' + v);
  if (!/https:\/\/host-\d+\/v2\/order\?access_token=\*\*\*&page=2/.test(v)) throw new Error('URL 主机/query 处理不对: ' + v);
});

checkFn('文本分支：裸词 usernameXXX= / loginUrl= 不算账号（名字边界）；英文逗号后的普通参数保留', () => {
  const r = redactPasted('myusername=keep_me loginUrl=https://example.com', { maskAccounts: true });
  if (!r.value.includes('myusername=keep_me')) throw new Error('myusername 被误当账号');
  if (r.hits.some((h) => h.kind === 'account')) throw new Error('loginUrl / myusername 不应算账号命中');
  const r2 = redactPasted('username=qa_li,next=1');
  if (!r2.value.includes('username=q***i,next=1')) throw new Error('英文逗号后的参数被吞: ' + r2.value);
});

checkFn('已记录的边角：裸 query 片段（没有 URL 前缀）仍会被 password 规则整段吃掉——多抹不漏，带完整 URL/JSON 就正常', () => {
  const r = redactPasted('password=Abc123456&token=tok_live_9f8e7d&page=2');
  if (r.value !== 'password=***') throw new Error('裸 query 行为变了: ' + JSON.stringify(r.value));
  if (r.value.includes('Abc123456') || r.value.includes('tok_live')) throw new Error('有残留');
});

/* ============================================================
 * 2b. 形状函数直接测
 * ============================================================ */
checkFn('partialAccount：≥6 头 2 尾 2 / 3–5 头 1 尾 1 / ≤2 整体 ***（含中文与数字）', () => {
  const want = {
    'qa_li': 'q***i',
    admin: 'a***n',
    zhangsan: 'zh***an',
    abcdef: 'ab***ef',
    ab: '***',
    a: '***',
    '': '***',
    张三: '***',
    张三丰: '张***丰',
    1001: '1***1',
    100120: '10***20'
  };
  for (const k of Object.keys(want)) {
    const got = partialAccount(k);
    if (got !== want[k]) throw new Error(JSON.stringify(k) + ' → ' + got + '，期望 ' + want[k]);
  }
});

checkFn('maskTextPartial：手机号 / 邮箱 / 身份证部分；Bearer / password= 仍整段 ***；结果幂等', () => {
  const r = maskTextPartial('phone 13800138000 mail asd@fgh.com id 110101199001011234 Authorization: Bearer abc.def.ghi password=Abc@123456');
  const want = 'phone 138****8000 mail ***@fgh.com id 110101********1234 Authorization: Bearer *** password=***';
  if (r.value !== want) throw new Error('输出: ' + r.value);
  const kinds = r.hits.map((h) => h.kind).join(',');
  if (kinds !== 'idcard,phone,email,secret,jwt,secret' && kinds !== 'idcard,phone,email,jwt,secret') throw new Error('hits 类别: ' + kinds);
  const again = maskTextPartial(r.value);
  if (again.hits.length !== 0 || again.value !== r.value) throw new Error('不幂等: ' + JSON.stringify(again.hits));
});

checkFn('共享引擎未被修改：redact.maskText / maskByName 仍整段 ***（AI 外发 / 导出 / 运行输出保持原样）', () => {
  const t = redact.maskText('phone 13800138000 mail asd@fgh.com id 110101199001011234');
  if (t.value !== 'phone *** mail *** id ***') throw new Error('redact.maskText 被改了: ' + t.value);
  const b = redact.maskByName({ password: 'Abc@123456', phone: '13800138000' });
  if (b.value.password !== '***' || b.value.phone !== '13800138000') throw new Error('redact.maskByName 被改了');
});

checkFn('isAccountKey：账号类认、密钥类 / 普通名字不认', () => {
  for (const k of ['username', 'userName', 'user_name', 'loginName', 'login-name', 'login', 'account', 'accountName', 'user', 'uid', '账号', '用户名', '登录名']) {
    if (!isAccountKey(k)) throw new Error(k + ' 应算账号类');
  }
  for (const k of ['password', 'token', 'accessToken', 'email', 'phone', 'name', 'note', 'userId', 'accountType']) {
    if (isAccountKey(k)) throw new Error(k + ' 不该算账号类');
  }
});

/* ============================================================
 * 3. 引擎摘要认识 account
 * ============================================================ */
check('redact.summarizeHits：account → 「账号 N」', redact.summarizeHits([{ path: '', kind: 'account' }]) === '已脱敏 1 处（账号 1）', redact.summarizeHits([{ path: '', kind: 'account' }]));
check('redact.summarizeHits：混入 account 不影响已有类别措辞', /密钥 1/.test(redact.summarizeHits([{ kind: 'secret' }, { kind: 'account' }])) && /账号 1/.test(redact.summarizeHits([{ kind: 'secret' }, { kind: 'account' }])));

/* ============================================================
 * 4. UI / 样式 / 本地边界
 * ============================================================ */
const toolbox = read('src/pages/Toolbox.tsx');
const toolCss = read('src/styles/03-pages.css');
const allCss = read('src/styles.css');

check('Toolbox：import redactPasted（复用 shared/redactTool.js）', /import\s*\{\s*redactPasted\s*\}\s*from\s*'\.\.\/\.\.\/shared\/redactTool'/.test(toolbox));
check('Toolbox：数据脱敏卡片存在（标题 + 整行宽；v1.18.1 起带 redact-card 钩子类）', toolbox.includes('数据脱敏') && /<div className="tool-card wide[^"]*">\s*<div className="tool-card-title">[\s\S]{0,80}数据脱敏/.test(toolbox.replace(/\r/g, '')));
check('Toolbox：有「一键脱敏」按钮 + 清空 + 复制结果', toolbox.includes('一键脱敏') && />\s*清空\s*<\/Button>/.test(toolbox) && toolbox.includes('已复制脱敏结果'));
check('Toolbox：账号类开关默认开（useState(true)）+ 可切换 + 切换后重算', /const \[redactAccounts, setRedactAccounts\] = useState\(true\)/.test(toolbox) && toolbox.includes('账号类也打码') && /toggleRedactAccounts[\s\S]{0,260}redactPasted\(redactIn, \{ maskAccounts: v \}\)/.test(toolbox));
check('Toolbox：输入改了会把旧结果清掉（不留过期脱敏稿）', /if \(redactRes\) setRedactRes\(null\)/.test(toolbox));
check('Toolbox：结果标 JSON 时写明「已识别为 JSON · 输出仍是合法 JSON」', toolbox.includes('已识别为 JSON · 输出仍是合法 JSON'));
check('Toolbox：有「不是万能的 / 转发前请自己再扫一眼 / 只在本页内存里」提示', toolbox.includes('不是万能的') && toolbox.includes('转发前请自己再扫一眼') && toolbox.includes('只在本页内存里'));
check('Toolbox：说明写明「手机号/邮箱/身份证/账号保留头尾或域名，密码/令牌/Cookie 等凭证仍整段 ***」', toolbox.includes('保留一点头尾或域名') && toolbox.includes('凭证仍然整段抹成 ***') && toolbox.includes('脱敏形状：手机号 138****8000、邮箱 ***@fgh.com、身份证 110101********1234'));
check('Toolbox：空输入点一键脱敏 → toast 提醒，不把空串当结果', /if \(!redactIn\.trim\(\)\) \{[\s\S]{0,120}toast\('先粘贴要脱敏的内容'/.test(toolbox));
check('Toolbox：说明卡片仍保留「数据脱敏只用内置规则在本机打码」', toolbox.includes('数据脱敏只用内置规则在本机打码'));
check('样式：.redact-grid 两栏 + 1180 退回单栏；summary / badge / toggle / note 都在', ['.redact-grid', 'minmax(0, 1fr) minmax(0, 1fr)', '@media (max-width: 1180px)', '.redact-summary.has-hit', '.redact-badge', '.redact-toggle', '.redact-note'].every((t) => toolCss.includes(t)));
check('聚合 styles.css 已重拼（含 .redact-grid）', allCss.includes('.redact-grid') && allCss.includes('.redact-summary.has-hit'));

/* ---------- v1.18.1 版式返工：左右对称、固定几何 ---------- */
const cardSrc = (() => {
  const a = toolbox.indexOf('redact-card');
  const b = toolbox.indexOf('{/* 数据体检（v1.18.0）');
  return a >= 0 && b > a ? toolbox.slice(a, b) : '';
})();
check('v1.18.1 版式：左右各一个 .redact-pane，且各自都有 标签行 + 文本框 + 操作条（部件一一对应）', (cardSrc.match(/className="redact-pane"/g) || []).length === 2 && (cardSrc.match(/className="redact-pane-head"/g) || []).length === 2 && (cardSrc.match(/className="code-area redact-area"/g) || []).length === 2 && (cardSrc.match(/className="redact-bar"/g) || []).length === 2, cardSrc.length);
check('v1.18.1 版式：两个 textarea 都改成固定 rows、不再 autoSize（一边内容多也不会把另一边撑高）', !cardSrc.includes('autoSize') && (cardSrc.match(/rows=\{9\}/g) || []).length === 2);
check('v1.18.1 版式：摘要 / JSON 徽标 / 闲置提示放在两栏下面的 .redact-status，不再塞进右列顶上', cardSrc.includes('redact-status') && (() => {
  const g = cardSrc.indexOf('className="redact-grid"');
  const st = cardSrc.indexOf('className="redact-status"');
  if (g < 0 || st < 0 || st < g) return false;
  const insideGrid = cardSrc.slice(g, st);
  return !insideGrid.includes('redact-summary') && !insideGrid.includes('redact-badge') && !insideGrid.includes('redact-idle');
})());
check('v1.18.1 版式：CSS 用固定几何锁对齐 —— pane-head 高 22px / area 固定 196px 且不可拖拽 / bar 最小高 24px / 两列 stretch', /\.redact-pane-head\s*\{[^}]*height:\s*22px;/.test(toolCss) && /\.redact-area\s*\{[^}]*height:\s*196px !important;[^}]*min-height:\s*196px !important;[^}]*resize:\s*none !important;/.test(toolCss) && /\.redact-bar\s*\{[^}]*min-height:\s*24px;/.test(toolCss) && /\.redact-grid\s*\{[^}]*align-items:\s*stretch;/.test(toolCss));
check('v1.18.1 版式：左列开关靠右、右列提示靠右；摘要行独立带虚线分隔；≤720 窄屏文本框同步缩到 168px', /\.redact-toggle\s*\{[^}]*margin-left:\s*auto;/.test(toolCss) && /\.redact-bar-hint\s*\{[^}]*margin-left:\s*auto;/.test(toolCss) && /\.redact-status\s*\{[^}]*border-top:\s*1px dashed var\(--line-card\);/.test(toolCss) && /@media \(max-width: 720px\)\s*\{[\s\S]*?\.redact-area\s*\{[^}]*height:\s*168px !important;[^}]*min-height:\s*168px !important;/.test(toolCss));

check('v1.19.1 修复星号连字：.code-area 文本框禁用 liga/calt（Cascadia Code / JetBrains Mono 的 *** 连字会把中间星抬高），片段与聚合 styles.css 都生效；脱敏两个框都带 code-area', /\.code-area,\s*\.code-area textarea\s*\{[^}]*font-variant-ligatures:\s*none !important;[^}]*font-feature-settings:\s*'liga' 0,\s*'calt' 0 !important;/.test(toolCss) && allCss.includes('font-variant-ligatures: none !important;') && allCss.includes("font-feature-settings: 'liga' 0, 'calt' 0 !important;") && (cardSrc.match(/className=\"code-area redact-area\"/g) || []).length === 2);

checkFn('本地边界：shared/redactTool.js 只 require ./redact.js，不碰 electron / fs / http / 存储', () => {
  const src = read('shared/redactTool.js');
  const reqs = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  if (JSON.stringify(reqs) !== JSON.stringify(['./redact.js'])) throw new Error('require 列表: ' + JSON.stringify(reqs));
  if (/localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|ipcRenderer|writeFile|console\./.test(src)) throw new Error('检测到联网/存储/日志调用');
});

check('Toolbox 的脱敏状态只在组件内存（redactIn/redactRes 都是 useState，不落 api.saveSettings / localStorage）', !/redact[InResA-Za-z]*[^\n]*localStorage/.test(toolbox) && !/saveSettings\([^)]*redact/i.test(toolbox));

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 工具箱 · 数据脱敏 测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
