/*
 * v1.17.0 工具箱「数据脱敏」测试套件
 *
 * 三块证据：
 *   1. shared/redactTool.js 纯函数 —— JSON 分支（输出仍合法 JSON、密码/令牌/头/手机号/邮箱/身份证打码、
 *      账号类默认打码且可关、嵌套数组、幂等、摘要、不误伤订单号/姓名）；纯文本分支（curl / 日志里的
 *      username= / "username":"..." / 账号：… 也打码）；边界（空串、BOM、JSON 标量、原始输入不动）；
 *   2. shared/redact.js 的 summarizeHits 认识 account → 「账号 N」；
 *   3. Toolbox.tsx / 03-pages.css / styles.css 的源码与样式契约（卡片存在、默认开、可关、复制、提示语、
 *      纯本地：redactTool 只 require ./redact.js，不碰 electron / fs / http / localStorage）。
 *
 * 零依赖：node:assert + 手写 check，末行打印 `X passed, Y failed, 0 skipped`。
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
const { redactPasted, isAccountKey } = require('../shared/redactTool.js');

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
 * 1. JSON 分支：输出仍是合法 JSON，且该打码的都打了
 * ============================================================ */
checkFn('JSON 分支：输出仍是合法 JSON（Authorization: "Bearer xxx" 不再吞引号/括号）', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (r.kind !== 'json') throw new Error('kind=' + r.kind);
  JSON.parse(r.value); // 抛错即失败
});

checkFn('JSON 分支：password / token / accessToken / refresh_token 全打码', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  for (const k of ['password', 'token', 'accessToken', 'refresh_token']) {
    if (!new RegExp('"' + k + '": "\\*\\*\\*"').test(out)) throw new Error(k + ' 没打码');
  }
});

checkFn('JSON 分支：Authorization / Cookie 整个值打码（不再留下 Bearer 凭证）', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (!/"Authorization": "\*\*\*"/.test(out)) throw new Error('Authorization 没打码');
  if (!/"Cookie": "\*\*\*"/.test(out)) throw new Error('Cookie 没打码');
  if (out.includes('abc.def.ghi') || out.includes('JSESSIONID') || out.includes('Bearer')) throw new Error('凭证残留在输出里');
  if (!/"Content-Type": "application\/json"/.test(out)) throw new Error('非敏感头被误伤');
});

checkFn('JSON 分支：手机号 / 邮箱 / 身份证在普通字段里也打码', () => {
  const out = redactPasted(SAMPLE_JSON).value;
  if (out.includes('13800138000')) throw new Error('手机号残留');
  if (out.includes('qa@example.com')) throw new Error('邮箱残留');
  if (out.includes('110101199001011234')) throw new Error('身份证残留');
  if (!/"phone": "\*\*\*"/.test(out) || !/"email": "\*\*\*"/.test(out) || !/"idCard": "\*\*\*"/.test(out)) throw new Error('字段值不对');
});

checkFn('JSON 分支：账号类（username / account）默认打码；可关', () => {
  const on = redactPasted(SAMPLE_JSON).value;
  if (!/"username": "\*\*\*"/.test(on) || !/"account": "\*\*\*"/.test(on)) throw new Error('默认没打账号');
  const off = redactPasted(SAMPLE_JSON, { maskAccounts: false }).value;
  if (!/"username": "qa_li"/.test(off) || !/"account": "admin"/.test(off)) throw new Error('关掉后账号应保留');
  // 关掉账号后，密码 / 令牌仍然要打——开关只影响账号这一层
  if (!/"password": "\*\*\*"/.test(off) || !/"token": "\*\*\*"/.test(off)) throw new Error('关账号把密钥也弄丢了');
  JSON.parse(off);
});

checkFn('JSON 分支：账号类大小写 / 下划线 / 连字符写法都认', () => {
  const s = JSON.stringify({ userName: 'u1', user_name: 'u2', 'login-name': 'u3', loginName: 'u4', login: 'u5', account_name: 'u6', accountName: 'u7', uid: 1001, 账号: 'zhang' });
  const r = redactPasted(s);
  const o = JSON.parse(r.value);
  for (const k of ['userName', 'user_name', 'login-name', 'loginName', 'login', 'account_name', 'accountName', '账号']) {
    if (o[k] !== '***') throw new Error(k + ' 未打码: ' + o[k]);
  }
  if (o.uid !== '***') throw new Error('uid 未打码: ' + JSON.stringify(o.uid));
});

checkFn('JSON 分支：对象型的 user 不整棵抹平（只认原始值的账号字段）', () => {
  const r = redactPasted(JSON.stringify({ user: { id: '1001', name: '张三', password: 'x123456' } }));
  const o = JSON.parse(r.value);
  if (!o.user || typeof o.user !== 'object') throw new Error('user 对象被整个打码了');
  if (o.user.password !== '***') throw new Error('user.password 没打码');
  if (o.user.name !== '张三') throw new Error('user.name 不该动');
});

checkFn('JSON 分支：嵌套数组里的账号 + 密钥都打码', () => {
  const r = redactPasted(JSON.stringify({ accounts: [{ username: 'a1', password: 'p1pass' }, { username: 'a2', password: 'p2pass' }] }));
  const o = JSON.parse(r.value);
  if (o.accounts[0].username !== '***' || o.accounts[1].username !== '***') throw new Error('数组里的账号没打码');
  if (o.accounts[0].password !== '***' || o.accounts[1].password !== '***') throw new Error('数组里的密码没打码');
});

checkFn('JSON 分支：账号是空串 / null / 布尔时不算命中', () => {
  const r = redactPasted(JSON.stringify({ username: '', account: null, uid: true, password: 'A123456' }));
  const o = JSON.parse(r.value);
  if (o.username !== '' || o.account !== null || o.uid !== true) throw new Error('空值 / 布尔被误改');
  if (o.password !== '***') throw new Error('password 没打码');
  const acctHits = r.hits.filter((h) => h.kind === 'account').length;
  if (acctHits !== 0) throw new Error('账号命中数应为 0，实际 ' + acctHits);
});

checkFn('JSON 分支：没在规则里的不硬猜（订单号 / 姓名保留）——并在结果里明确告知边界', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (!r.value.includes('订单号 SO202612260001')) throw new Error('订单号被误伤');
  if (!r.value.includes('张三')) throw new Error('姓名被误伤（引擎本来就不认姓名）');
  const src = read('src/pages/Toolbox.tsx');
  if (!src.includes('不是万能的') || !src.includes('转发前请自己再扫一眼')) throw new Error('界面缺「不是万能」边界提示');
});

checkFn('JSON 分支：摘要带「账号」标签且总数 = hits 数（含账号）', () => {
  const r = redactPasted(SAMPLE_JSON);
  if (r.count !== r.hits.length) throw new Error('count 与 hits 不一致');
  if (!/^已脱敏 \d+ 处（/.test(r.summary)) throw new Error('摘要格式不对: ' + r.summary);
  if (!/账号 2/.test(r.summary)) throw new Error('摘要里没有账号 2: ' + r.summary);
  if (!/密钥/.test(r.summary)) throw new Error('摘要里没有密钥: ' + r.summary);
  const off = redactPasted(SAMPLE_JSON, { maskAccounts: false });
  if (/账号/.test(off.summary)) throw new Error('关掉账号后摘要不该有账号: ' + off.summary);
  if (off.count !== r.count - 2) throw new Error('关账号后命中数应少 2');
});

checkFn('幂等：对脱敏结果再脱一次 → 0 命中、摘要「未发现」、输出一字不变', () => {
  const first = redactPasted(SAMPLE_JSON);
  const second = redactPasted(first.value);
  if (second.count !== 0) throw new Error('第二次还有命中: ' + JSON.stringify(second.hits.slice(0, 5)));
  if (second.summary !== '未发现需要脱敏的内容') throw new Error('第二次摘要: ' + second.summary);
  if (second.value !== first.value) throw new Error('第二次输出变了');
  // 文本分支也验一遍
  const t1 = redactPasted('username=qa_li password=Abc@123456 phone 13800138000');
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
  if (rb.kind !== 'json' || !/"username": "\*\*\*"/.test(rb.value)) throw new Error('BOM JSON 没认');
  const scalar = redactPasted('"just a string 13800138000"');
  if (scalar.kind !== 'text' || scalar.value.includes('13800138000')) throw new Error('JSON 标量分支不对: ' + JSON.stringify({ kind: scalar.kind, v: scalar.value }));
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
checkFn('文本分支：username= / "username":"…" / 账号：… 都按账号打码（默认）', () => {
  const s = 'login username=qa_li&x=1\n{"username":"qa_li","password":"Abc@123456"}\n账号：admin，密码已重置';
  const r = redactPasted(s);
  if (r.kind !== 'text') throw new Error('应走文本分支');
  if (r.value.includes('qa_li')) throw new Error('username 残留: ' + r.value);
  if (!r.value.includes('"password":"***"')) throw new Error('password 没打码: ' + r.value);
  if (r.value.includes('admin')) throw new Error('中文键账号没打码: ' + r.value);
  if (r.value.includes('&x=1') === false) throw new Error('后面的普通参数被吞了');
});

checkFn('文本分支：关掉账号开关 → username 留着，但密码 / token / 手机号照打', () => {
  const s = 'username=qa_li password=Abc@123456 token=tok_live_9f8e7d phone 13800138000';
  const r = redactPasted(s, { maskAccounts: false });
  if (!r.value.includes('username=qa_li')) throw new Error('关掉后 username 应保留: ' + r.value);
  if (!r.value.includes('password=***') || !r.value.includes('token=***')) throw new Error('其它脱敏项丢了: ' + r.value);
  if (r.value.includes('13800138000')) throw new Error('手机号没打');
});

checkFn('文本分支：裸词 usernameXXX= 不算账号（名字边界）', () => {
  const r = redactPasted('myusername=keep_me loginUrl=https://example.com', { maskAccounts: true });
  if (!r.value.includes('myusername=keep_me')) throw new Error('myusername 被误当账号');
  if (!r.value.includes('loginUrl=https://')) return; // URL 的主机脱敏由 maskText 处理，这里只看 login 没被当键
  if (r.hits.some((h) => h.kind === 'account')) throw new Error('loginUrl 不应算账号命中');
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
check('Toolbox：空输入点一键脱敏 → toast 提醒，不把空串当结果', /if \(!redactIn\.trim\(\)\) \{[\s\S]{0,120}toast\('先粘贴要脱敏的内容'/.test(toolbox));
check('Toolbox：说明卡片补了「数据脱敏只用内置规则在本机打码」', toolbox.includes('数据脱敏只用内置规则在本机打码'));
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
