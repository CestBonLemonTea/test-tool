/**
 * test-ai-report-notes.cjs —— 阶段 5「压测报告解读」（ai:clusterNotes + shared/aiPrompts.js 的聚类注脚那一套）
 *
 * 规划 §4 阶段 5 的验收是三句：
 *   ① 输入是「已有失败聚类结果 + 每类 3~5 条错误样本」（forDigest，**只发样本不发整份报告**）；
 *   ② 输出是「每类一句大概率是什么 + 建议看哪里」，**不动现有聚类算法与结论，只加注脚**；
 *   ③ 关掉开关后报告页与现在逐像素一致。
 *
 * 这三条里最难自证的是 ①。所以本套件的判据故意硬化：
 *   · 「只发样本」不是靠读代码觉得对，而是**构造一份带着 fullReport / jtl.xml / tests /
 *     password 的入参**去走真实 fetch，然后在那一次的 `opts.body` 上断言：
 *     这些字段的值**一个都没出现**，同时样本里的字**确实出现了**（否则「没出现」可能只是因为压根没发）；
 *   · 「脱敏」也打在同一个 `opts.body` 上（主机名 / 手机号 / 本地路径 / sk- 密钥 / Bearer 令牌），
 *     不是打在脱敏函数的返回值上 —— 后者只能证明「函数说它脱敏了」；
 *   · 「不动结论」用两条钉：返回的 notes 只有 key/note/where 三个字段，且 key 必须能在
 *     入参的那几类里对上；聚类侧的 count / pattern 在通道内**一个字节都不回写**（只读通道）。
 *
 * 另外几件必须有回执的事：
 *   1. 一次请求覆盖全部类：8 类只发 1 次 fetch；超过 8 类取前 8 并记 warning；
 *   2. samples 超过 5 条 / 每条超过 300 字都被截断，且各自记一条 warning；
 *   3. clusters 空 / 非法 → `no-clusters`、**fetch 0 次**；没配置 → `not-configured`、fetch 0 次；
 *   4. 清洗：造不存在的类 / note 空 / where 空 / 同一个 key 重复 → 各自丢掉并记 warning，
 *      **同一批里的合法项照常保留**（别因为一条坏的把整批扔了）；
 *   5. 解析失败（散文 / 空串 / 坏 JSON）→ `notes: []` + `parse-failed`，不抛；
 *   6. 只读：`store.save` / `store.remove` 0 次，跑两遍记录逐字相同；
 *   7. 审计 `aiClusterLog` ≤20 条、不含 prompt 正文、不含模型回复正文、不含密钥；
 *   8. 提示词里必须有「不许合并 / 不许重新归类」的明文禁令（这是阶段 5 最容易被模型违反的一条）。
 *
 * 跑法：node scripts/test-ai-report-notes.cjs
 * 不起 Electron，也不联网：security / store / fetch 三个都换成假的。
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

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const prompts = require(path.join(ROOT, 'shared', 'aiPrompts.js'));

/* ============================================================
 * 0. 三个桩：security（真机是 safeStorage）/ store / fetch
 * ============================================================ */
const security = require(path.join(ROOT, 'electron', 'security.js'));
security.available = () => true;
security.encrypt = (plain) => 'enc:' + Buffer.from(String(plain), 'utf8').toString('base64');
security.decrypt = (enc) => {
  if (!enc || String(enc).indexOf('enc:') !== 0) return '';
  try {
    return Buffer.from(String(enc).slice(4), 'base64').toString('utf8');
  } catch (e) {
    return '';
  }
};

const meta = new Map();
const records = new Map();
/** 这个通道必须只读：任何一次写库都会从这里被抓出来 */
let saveCalls = 0;
let removeCalls = 0;
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v),
  get: (id) => (records.has(id) ? JSON.parse(JSON.stringify(records.get(id))) : null),
  save: () => {
    saveCalls += 1;
    return { ok: true };
  },
  remove: () => {
    removeCalls += 1;
    return { ok: true };
  }
};

const handlers = {};
const ipcAi = require(path.join(ROOT, 'electron', 'ipc', 'ipc-ai.js'));
ipcAi.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  store: fakeStore,
  assertUnlocked: () => {}
});

/* ---------- fetch spy ---------- */
let calls = [];
let responder = null;
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  if (!responder) throw new Error('这个用例没准备 responder');
  return responder(url, opts);
};
function exchange(fn) {
  calls = [];
  responder = fn || null;
}
function bodyOf(call) {
  try {
    return JSON.parse(call.opts.body);
  } catch (e) {
    return {};
  }
}
function promptTextOf(call) {
  const b = bodyOf(call);
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  return msgs.map((m) => String((m && m.content) || '')).join('\n');
}

/** 模型正常回一段（带 ```json 围栏，模型最常这么回） */
function replyJson(list) {
  return '```json\n' + JSON.stringify(list, null, 2) + '\n```';
}
const replyOk = (content) => async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ choices: [{ message: { content: content === undefined ? '[]' : content } }] })
});

/** 刚发出去的那一次请求里，prompt 中的 key 清单（**从真实 body 里抠**，不是我手写的） */
function sentKeysOfLastCall() {
  const call = calls[calls.length - 1];
  const text = call ? promptTextOf(call) : '';
  return [...text.matchAll(/^key：(.*)$/gm)].map((m) => String(m[1]).trim());
}

/**
 * 「照抄 prompt 里那几个 key 各写一条」的 responder。
 *
 * 为什么必须照抄而不是手写 key：带主机名 / 路径的那一类 key 在发出去之前就被脱敏过
 * （`connect to http://t-boss.…` → `connect to http://host-1…`），手写原 key 的话
 * 模型回的东西压根对不上号 —— 那测的就不是真机路径了。
 */
function replyByPromptKeys(makeNote) {
  return async () => {
    const keys = sentKeysOfLastCall();
    const list = keys.map((key, i) => makeNote(key, i)).filter(Boolean);
    return replyOk(replyJson(list))();
  };
}

/* ---------- 夹具：一份真实报告里会长出来的东西（**全是敏感原值**） ---------- */
const SECRET_HOST = 't-boss.chehaiyang.com';
const SECRET_PHONE = '13812345678';
const SECRET_PATH = 'D:\\客户A项目\\logs\\app.log';
const SECRET_SK = 'sk-abcdefghijklmnop123456';
const SECRET_BEARER = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijk';
const SECRET_PASSWORD = 'P@ssw0rd-勿外发';
/** 只该在白名单字段里出现的东西：整份报告 / 用例列表 / 附件 / 其它字段 */
const REPORT_ONLY = 'REPORT-ONLY-不該外發-9f2a';

const KEY_TIMEOUT = 'connect to http://' + SECRET_HOST + ':8080 超时';
const KEY_ASSERT = 'expected:<200> but was:<401>';
const KEY_NPE = 'Cannot invoke "<STR>" because "<STR>" is null';

/** 一类失败（带 samples + 一堆**不该发**的字段） */
function clusterFixture(over) {
  const base = {
    key: KEY_ASSERT,
    count: 5,
    errorRate: 25,
    samples: ['java.lang.AssertionError: expected:<200> but was:<401>'],
    // ↓ 下面这些字段在真实报告里都有，**一个都不许进 prompt**
    fullReport: { tests: [{ name: REPORT_ONLY, message: REPORT_ONLY }], jtl: REPORT_ONLY },
    'jtl.xml': '<testResults>' + REPORT_ONLY + '</testResults>',
    tests: [{ id: '1', name: REPORT_ONLY, message: REPORT_ONLY }],
    attachments: [{ name: REPORT_ONLY, source: REPORT_ONLY }],
    password: SECRET_PASSWORD,
    token: SECRET_BEARER
  };
  return Object.assign(base, over || {});
}

function threeClusters() {
  return [
    clusterFixture({
      key: KEY_TIMEOUT,
      count: 12,
      errorRate: 60,
      samples: [
        'connect to http://' + SECRET_HOST + ':8080 timed out after 3000ms（联系人 ' + SECRET_PHONE + '）',
        'java.net.SocketTimeoutException: connect timed out',
        'at com.example.LoginApiTest.testLogin(' + SECRET_PATH + ':42)',
        'Authorization: Bearer ' + SECRET_BEARER,
        'apiKey=' + SECRET_SK
      ]
    }),
    clusterFixture({ key: KEY_ASSERT, count: 5, errorRate: 25 }),
    clusterFixture({
      key: KEY_NPE,
      count: 3,
      errorRate: 15,
      samples: ['java.lang.NullPointerException: Cannot invoke "Response.getStatusCode()" because "response" is null']
    })
  ];
}

/** 正常回复：三条注脚，key 逐字抄给定的那三个 */
function goodReply() {
  return replyJson([
    { key: KEY_ASSERT, note: '大概率是断言值类型不一致：字符串 "200" 对数字 200（模型独有标记-NOTE）', where: '先看这条用例的断言配置和实际响应体的 code 字段' },
    { key: KEY_TIMEOUT, note: '大概率是建连阶段就超时，请求没到服务端', where: '先看聚合报告里这一类用例的 Average 与 P90，再看网关日志同一时间段的 502' },
    { key: KEY_NPE, note: '大概率是断言前没等响应，拿到 null 就取了状态码', where: '先看失败堆栈第一行，对上是哪一步没拿到响应' }
  ]);
}

/** 把配置写成「已开启且能调」，协议用 ollama（不需要密钥，省掉一堆头） */
function configureOn() {
  meta.set('aiConfig', { enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b', timeoutMs: 5000 });
}
function configureOff() {
  meta.set('aiConfig', { enabled: false, provider: 'ollama', baseUrl: '', model: '', timeoutMs: 5000 });
}

/* ============================================================
 * 1. 提示词模板（buildClusterNoteMessages）
 * ============================================================ */
function section1() {
  console.log('\n== 1. 提示词模板：只输出 JSON 数组 + 不许合并类 ==');
  const input = {
    lang: 'java',
    reportName: 'demo-report',
    clusters: [
      { key: KEY_TIMEOUT, count: 12, errorRate: 60, samples: ['connect timed out', 'SocketTimeoutException'] },
      { key: KEY_ASSERT, count: 5, samples: ['expected:<200> but was:<401>'] }
    ]
  };
  const messages = prompts.buildClusterNoteMessages(input);

  check('第一条是 system', messages[0].role === 'system', messages[0].role);
  check('第二条是 user', messages[1].role === 'user', messages[1].role);
  check('system 与 user 都是非空字符串', String(messages[0].content).length > 100 && String(messages[1].content).length > 50, [
    String(messages[0].content).length,
    String(messages[1].content).length
  ]);

  const sys = String(messages[0].content);
  const user = String(messages[1].content);

  check('system 要求「只输出一个 JSON 数组」', /只输出一个 JSON 数组/.test(sys), sys.slice(0, 200));
  check('system 给出 {"key","note","where"} 三个字段', /"key":\s*"…"/.test(sys) && /"note":\s*"…"/.test(sys) && /"where":\s*"…"/.test(sys), 'field shape');
  check('system 明写「不许合并」（阶段 5 最容易被违反的一条）', /不许合并/.test(sys), 'merge ban missing');
  check('system 明写「不许重新归类」', /重新归类/.test(sys), 'reclassify ban missing');
  check('system 明写「这几类其实是一回事」这种话不许说', /这几类其实是一回事/.test(sys), 'example ban missing');
  check('system 明写不许改聚类结论 / 命中数', /不许改动聚类结论/.test(sys) && /命中用例数/.test(sys), 'conclusion ban missing');
  check('system 明写不许自己造类', /不许自己造一类/.test(sys), 'invent-key ban missing');
  check('system 明写 note 不超过 60 字', /不超过 60 字/.test(sys), 'length rule missing');
  check('system 要求 note 不以「大概率是」开头（界面已有前缀）', /不要\*\*以|不要.*以「大概率」/.test(sys) || /不要.*以「大概率」/.test(sys), 'prefix rule missing');
  check('system 要求 where 不以「先看」开头（界面已有前缀）', /不要以「先看」开头/.test(sys), 'where prefix rule missing');
  check('system 明写 where 要指出具体指标/日志/配置项', /指标 \/ 日志 \/ 配置项/.test(sys), 'where rule missing');
  check('system 明写不许下结论式判定', /不许下结论式判定/.test(sys), 'verdict ban missing');
  check('system 明写不许编造没有的指标', /不许编造报告里没有的指标/.test(sys), 'fabrication ban missing');
  check('system 解释了 <STR>/<N>/<PATH> 这些归一化占位符', /<STR>/.test(sys) && /<PATH>/.test(sys), 'placeholder explain missing');

  check('user 里带上报告名', user.indexOf('demo-report') >= 0, user.slice(0, 120));
  check('user 里带上「第 1 类 / 第 2 类」编号', user.indexOf('【第 1 类】') >= 0 && user.indexOf('【第 2 类】') >= 0, 'numbering missing');
  check('user 里带上每一类的 key 原文', user.indexOf(KEY_TIMEOUT) >= 0 && user.indexOf(KEY_ASSERT) >= 0, 'key missing');
  check('user 里带上命中用例数', user.indexOf('命中用例：12 个') >= 0 && user.indexOf('命中用例：5 个') >= 0, 'count missing');
  check('user 里带上占比（60%）', user.indexOf('占全部失败用例：60%') >= 0, 'errorRate missing');
  check('user 里带上样本编号', user.indexOf('1. connect timed out') >= 0, 'samples missing');
  check('user 里写明「几类就是几条」', /2 类就是 2 条/.test(user), 'count promise missing');
  check('没有 errorRate 的那一类不写 0%（会被读成真值）', user.indexOf('占全部失败用例：0%') < 0, 'fake 0%');
  check('lang=java 时提示技术栈是 Java', /Java/.test(user), 'lang hint missing');
  check('lang 非 java 时不硬说 Java', /Java/.test(String(prompts.buildClusterNoteMessages({ clusters: [{ key: 'k', samples: [] }] })[1].content)) === false, 'lang fallback wrong');

  /* 空 / 畸形入参不炸 */
  const empty = prompts.buildClusterNoteMessages({});
  check('入参为空也只回两条消息（不抛）', empty.length === 2, empty.length);
  check('空聚类时用户消息里写「0 类」', String(empty[1].content).indexOf('聚成了 0 类') >= 0, String(empty[1].content).slice(0, 120));
  const weird = prompts.buildClusterNoteMessages({ clusters: [null, 1, 'x', { key: 'k' }] });
  check('非对象聚类被过滤掉，只剩合法那一条', /【第 1 类】/.test(String(weird[1].content)) && !/【第 2 类】/.test(String(weird[1].content)), 'filter wrong');
  check('没有样本的那一类写「没有给样本」', String(weird[1].content).indexOf('（这一类没有给样本）') >= 0, 'no-sample text missing');

  const many = prompts.buildClusterNoteMessages({
    clusters: [{ key: 'k', samples: ['1', '2', '3', '4', '5', '6', '7'] }]
  });
  check('模板自己也只列前 5 条样本（和主进程同一口径）', String(many[1].content).indexOf('5 条）') >= 0 && String(many[1].content).indexOf('6. ') < 0, 'template sample cap');

  const multiline = prompts.buildClusterNoteMessages({ clusters: [{ key: 'k', samples: ['第一行\n第二行'] }] });
  check('多行样本的续行被缩进（不会被读成另一样本）', String(multiline[1].content).indexOf('\n     第二行') >= 0, 'indent wrong');
}

/* ============================================================
 * 2. parseClusterNotes：围栏 / 裸数组 / 单对象 / 清洗 / 不抛
 * ============================================================ */
function section2() {
  console.log('\n== 2. 解析器：认围栏、认单对象、脏数据只丢那一条 ==');
  const keys = [KEY_TIMEOUT, KEY_ASSERT, KEY_NPE];

  const fenced = prompts.parseClusterNotes(goodReply(), keys);
  check('带 ```json 围栏的回复解析出 3 条', fenced.notes.length === 3, fenced);
  check('围栏回复不产生 warning', fenced.warnings.length === 0, fenced.warnings);
  check('第一条 key 保序对得上', fenced.notes[0].key === KEY_ASSERT, fenced.notes[0]);
  check('每条都有 note 与 where', fenced.notes.every((n) => n.note && n.where), fenced.notes);
  check('返回的对象只有 key / note / where 三个字段', fenced.notes.every((n) => Object.keys(n).join(',') === 'key,note,where'), Object.keys(fenced.notes[0]));

  const bare = prompts.parseClusterNotes(JSON.stringify([{ key: KEY_ASSERT, note: 'n', where: 'w' }]), keys);
  check('裸数组（无围栏）也认', bare.notes.length === 1 && bare.notes[0].key === KEY_ASSERT, bare);

  const prose = prompts.parseClusterNotes('好的，我看了下：\n' + JSON.stringify([{ key: KEY_NPE, note: 'n', where: 'w' }]) + '\n希望有帮助', keys);
  check('前后带解释文字也认（取第一个 [ 到最后一个 ]）', prose.notes.length === 1, prose);

  const single = prompts.parseClusterNotes(JSON.stringify({ key: KEY_NPE, note: 'n', where: 'w' }), keys);
  check('单对象（只有一类时模型常这么回）也认', single.notes.length === 1 && single.notes[0].key === KEY_NPE, single);

  const wrapped = prompts.parseClusterNotes(JSON.stringify({ notes: [{ key: KEY_NPE, note: 'n', where: 'w' }] }), keys);
  check('{notes:[…]} 包一层也认', wrapped.notes.length === 1, wrapped);

  const keyCase = prompts.parseClusterNotes(JSON.stringify([{ key: '  ' + KEY_ASSERT.toUpperCase() + ' ', note: 'n', where: 'w' }]), keys);
  check('key 的大小写与空白容错（抄长 pattern 常多打空格）', keyCase.notes.length === 1 && keyCase.notes[0].key === KEY_ASSERT, keyCase);

  /* ---- 清洗 ---- */
  const mixed = prompts.parseClusterNotes(
    JSON.stringify([
      { key: '这几类其实是一回事', note: 'n', where: 'w' },
      { key: KEY_ASSERT, note: '', where: 'w' },
      { key: KEY_ASSERT, note: 'n', where: '  ' },
      { key: KEY_ASSERT, note: '第一条合法', where: 'w1' },
      { key: KEY_ASSERT, note: '重复的同一类', where: 'w2' },
      { key: KEY_NPE, note: '合法', where: 'w' },
      { key: '', note: 'n', where: 'w' },
      'not-an-object'
    ]),
    keys
  );
  check('造出来的类名被丢掉（不许自己造类）', mixed.notes.every((n) => n.key !== '这几类其实是一回事'), mixed.notes);
  check('note 空的那条被丢掉', mixed.notes.every((n) => n.note !== ''), mixed.notes);
  check('where 空/全空白的那条被丢掉', mixed.notes.every((n) => n.where.trim() !== ''), mixed.notes);
  check('同一个 key 只留第一条（后面的重复项丢掉）', mixed.notes.filter((n) => n.key === KEY_ASSERT).length === 1, mixed.notes);
  check('留下的那一条是**第一条**合法项', mixed.notes.filter((n) => n.key === KEY_ASSERT)[0].note === '第一条合法', mixed.notes);
  check('同一批里的合法项照常保留（两类都在）', mixed.notes.length === 2, mixed.notes);
  check('每条被丢的原因各记一条 warning', mixed.warnings.length >= 6, mixed.warnings);
  check('warning 里说得清是「不在给定的类里」', mixed.warnings.some((w) => /不在给定的 \d+ 类里/.test(w)), mixed.warnings);
  check('warning 里说得清是「note 是空的」', mixed.warnings.some((w) => /note 是空的/.test(w)), mixed.warnings);
  check('warning 里说得清是「where 是空的」', mixed.warnings.some((w) => /where 是空的/.test(w)), mixed.warnings);
  check('warning 里说得清是「同一类只留第一条」', mixed.warnings.some((w) => /只留第一条/.test(w)), mixed.warnings);
  check('warning 里说得清「不是对象」', mixed.warnings.some((w) => /不是一个对象/.test(w)), mixed.warnings);
  check('warning 里说得清「没给 key」', mixed.warnings.some((w) => /没给 key/.test(w)), mixed.warnings);

  const longNote = '一'.repeat(120);
  const clipped = prompts.parseClusterNotes(JSON.stringify([{ key: KEY_ASSERT, note: longNote, where: 'w' }]), keys);
  check('note 超长被截到 60 字以内（+ 省略号）', clipped.notes[0].note.length <= 61, clipped.notes[0].note.length);

  /* ---- 解析失败一律 notes:[] + warning，不抛 ---- */
  const proseOnly = prompts.parseClusterNotes('这几类看起来都是网络问题，建议先看网关。', keys);
  check('散文回复 → 0 条注脚', proseOnly.notes.length === 0, proseOnly);
  check('散文回复 → 记一条「找不到 JSON」的 warning', proseOnly.warnings.some((w) => /找不到 JSON 数组/.test(w)), proseOnly.warnings);
  const emptyText = prompts.parseClusterNotes('', keys);
  check('空串 → 0 条注脚 + warning', emptyText.notes.length === 0 && emptyText.warnings.length === 1, emptyText);
  const brokenJson = prompts.parseClusterNotes('[{"key": "x",,}]', keys);
  check('坏 JSON → 0 条注脚 + warning（不抛）', brokenJson.notes.length === 0 && brokenJson.warnings.some((w) => /解析不出来/.test(w)), brokenJson);
  const notString = prompts.parseClusterNotes(null, keys);
  check('入参不是字符串也不抛', notString.notes.length === 0 && notString.warnings.length === 1, notString);
  const noKeys = prompts.parseClusterNotes(goodReply(), []);
  check('没给允许的 key → 0 条 + warning（无从对号）', noKeys.notes.length === 0 && noKeys.warnings.some((w) => /无从对号/.test(w)), noKeys);
  const emptyArr = prompts.parseClusterNotes('```json\n[]\n```', keys);
  check('模型给空数组 → 0 条注脚 + warning', emptyArr.notes.length === 0 && emptyArr.warnings.some((w) => /空数组/.test(w)), emptyArr);
  const objNoList = prompts.parseClusterNotes('{"foo": 1}', keys);
  check('JSON 里没有数组 → 0 条 + warning', objNoList.notes.length === 0 && objNoList.warnings.some((w) => /没有数组/.test(w)), objNoList);
  check('解析器从不抛（把一堆畸形入参跑一遍）', (() => {
    try {
      [undefined, null, 0, false, {}, [], '```json\n```', '[', '{', '{"notes": 5}'].forEach((v) => prompts.parseClusterNotes(v, [KEY_ASSERT]));
      return true;
    } catch (e) {
      return false;
    }
  })());
}

/* ============================================================
 * 3. 通道：外发闸门（断言打在真实 fetch 的 opts.body 上）
 * ============================================================ */
async function section3() {
  console.log('\n== 3. 外发：prompt 里搜不到任何原值 ==');
/* v0.91.4：这里原来是 6 条各自 indexOf 的断言，合并成 1 条全量扫描（漏了哪个键会被点名） */
function assertPromptClean(prompt, tag) {
  const leaked = [['主机名', SECRET_HOST], ['手机号', SECRET_PHONE], ['Windows 路径', SECRET_PATH], ['项目名', '客户A项目'], ['sk- 密钥', SECRET_SK], ['Bearer 令牌', SECRET_BEARER], ['password 值', SECRET_PASSWORD]]
    .filter(([, v]) => prompt.indexOf(v) >= 0);
  check('prompt 里一个原值都没有（' + tag + '）', leaked.length === 0, leaked.map(([k]) => k));
}
  configureOn();
  exchange(replyByPromptKeys((key, i) => ({ key, note: '注脚-' + i, where: '先看指标-' + i })));
  const r = await handlers['ai:clusterNotes']({}, { clusters: threeClusters(), reportName: 'demo-report', lang: 'java' });

  check('通道注册了 ai:clusterNotes', typeof handlers['ai:clusterNotes'] === 'function', Object.keys(handlers));
  check('第一次调用真的发了请求', calls.length === 1, calls.length);
  check('ok:true 且 code:ok', r.ok === true && r.code === 'ok', r);
  check('一次请求覆盖全部 3 类（不是每类一个请求）', calls.length === 1 && r.notes.length === 3, [calls.length, r.notes.length]);

  const prompt = calls.length ? promptTextOf(calls[0]) : '';
  check('prompt 非空（不然下面的「搜不到」全是假绿）', prompt.length > 200, prompt.length);
  check('prompt 里确实出现了样本（上面的「搜不到」不是因为没发）', prompt.indexOf('SocketTimeoutException') >= 0 && prompt.indexOf('AssertionError') >= 0, 'samples missing');
assertPromptClean(prompt, 'clusterNotes');
  check('主机名被换成了 host-N 化名', /host-\d+/.test(prompt), 'no host alias');
  check('Windows 路径被折叠成 …（不再有整段目录）', prompt.indexOf('客户A项目') < 0 && /D:\\…/.test(prompt), prompt.match(/D:\\[^\s]*/));
  check('meta.hits 是给人看的一句脱敏摘要', /已脱敏|未发现需要脱敏的内容/.test(String(r.meta.hits)), r.meta.hits);
  check('meta.hits 报了处数（不是空话）', /已脱敏 \d+ 处/.test(String(r.meta.hits)), r.meta.hits);
  check('meta 里有 model 与 ms', r.meta.model === 'qwen2.5:7b' && typeof r.meta.ms === 'number', r.meta);
  check('返回的 notes 只含 key/note/where', r.notes.every((n) => Object.keys(n).sort().join(',') === 'key,note,where'), Object.keys(r.notes[0]));

  /* key 被脱敏后要能回填成界面认得的原 key */
  check(
    '三类注脚的 key 都回填成了**原来那三个 key**（界面按它贴卡片）',
    r.notes.map((n) => n.key).join('|') === [KEY_TIMEOUT, KEY_ASSERT, KEY_NPE].join('|'),
    r.notes.map((n) => n.key)
  );
  const timeoutNote = r.notes.find((n) => n.key === KEY_TIMEOUT);
  check('回填后的 key 里仍有原主机名（界面挂着的那张卡就是这个 key）', !!timeoutNote && timeoutNote.key.indexOf(SECRET_HOST) >= 0, timeoutNote && timeoutNote.key);
  check('发出去的 prompt 里那一类的 key 是脱敏版（不含主机名）', prompt.indexOf('key：' + KEY_TIMEOUT) < 0, 'raw key sent');
  check('prompt 里那一类的 key 是 host-N 化名版', /key：connect to http:\/\/host-\d+/.test(prompt), prompt.match(/key：connect[^\n]*/));

  /* ============================================================
   * 3b. v1.3.7（审查报告 P1-4）：报告名也是自由文本，必须脱敏
   * ============================================================
   * 原来 reportName 直接 trim 后就进 prompt —— 「客户A-生产-172.16.3.4-压测」这种
   * 报告名（客户名 + 内网地址）原样外发。现在和记录标题一样过 forPaste。
   */
  {
    configureOn();
    exchange(replyByPromptKeys((key, i) => ({ key, note: '注脚-' + i, where: '先看-' + i })));
    const SECRET_REPORT = '客户A-生产-172.16.3.4-压测 D:\\AI_Workspace\\客户A项目\\report';
    calls.length = 0;
    const rr = await handlers['ai:clusterNotes']({}, { clusters: threeClusters(), reportName: SECRET_REPORT, lang: 'java' });
    check('报告名带敏感值也能正常返回', rr.ok === true, rr.code);
    const p = calls.length ? promptTextOf(calls[0]) : '';
    check('prompt 里有报告名那一行', /报告：/.test(p), p.slice(0, 200));
    check('报告名里的内网地址没进 prompt（P1-4）', p.indexOf('172.16.3.4') < 0, p.slice(0, 300));
    check('报告名里的工作区前缀被折叠掉了（P1-4）', p.indexOf('AI_Workspace') < 0, p.slice(0, 300));
  }
}

/* ============================================================
 * 4. 只发样本：白名单字段之外一个字节都不出去
 * ============================================================ */
async function section4() {
  console.log('\n== 4. 只发样本不发整份报告（forDigest 白名单的直接证据）==');
  configureOn();
  exchange(replyByPromptKeys((key, i) => ({ key, note: '注脚-' + i, where: '先看-' + i })));
  const payload = {
    reportName: 'demo-report',
    // 页面之外还带着整份报告 / 原始 jtl —— 真主进程不许转发它们
    fullReport: { tests: [{ name: REPORT_ONLY }], summary: { total: 999 } },
    'jtl.xml': '<testResults>' + REPORT_ONLY + '</testResults>',
    tests: [{ id: '1', name: REPORT_ONLY, message: REPORT_ONLY }],
    clusters: threeClusters()
  };
  const r = await handlers['ai:clusterNotes']({}, payload);
  const prompt = calls.length ? promptTextOf(calls[0]) : '';

  check('这一趟照常发了一次请求', calls.length === 1 && r.ok === true, [calls.length, r.code]);
  check('prompt 里搜不到 fullReport 的值', prompt.indexOf(REPORT_ONLY) < 0, 'fullReport leaked');
  check('prompt 里搜不到 jtl.xml 的内容', prompt.indexOf('<testResults>') < 0, 'jtl leaked');
  check('prompt 里搜不到用例列表的名字', prompt.indexOf('REPORT-ONLY') < 0, 'tests leaked');
  check('prompt 里没有 "fullReport" 这个字段名', prompt.indexOf('fullReport') < 0, 'field name leaked');
  check('prompt 里没有 "jtl.xml" 这个字段名', prompt.indexOf('jtl.xml') < 0, 'field name leaked');
  check('prompt 里没有 attachments 的内容/字段名', prompt.indexOf('attachments') < 0, 'attachments leaked');
  check('prompt 里不出现用例总数这种「整份报告」的东西（999）', prompt.indexOf('999') < 0, 'summary leaked');
  check('样本照常在 prompt 里（白名单不是把整批都拦掉）', prompt.indexOf('connect timed out') >= 0, 'samples missing');
  check('三类都带上了命中数与占比', prompt.indexOf('命中用例：12 个') >= 0 && prompt.indexOf('占全部失败用例：60%') >= 0, 'meta fields missing');
}

/* ============================================================
 * 5. 截断：samples ≤5 条、每条 ≤300 字，且都记 warning
 * ============================================================ */
async function section5() {
  console.log('\n== 5. 截断：样本条数与单条长度 ==');
  configureOn();
  const many = [];
  for (let i = 1; i <= 9; i += 1) many.push('样本-' + i + '-标记');
  const long = 'L'.repeat(600) + '-尾巴标记';
  exchange(replyOk(replyJson([{ key: 'k-many', note: 'n', where: 'w' }, { key: 'k-long', note: 'n', where: 'w' }])));
  const r = await handlers['ai:clusterNotes']({}, {
    clusters: [
      { key: 'k-many', count: 9, samples: many },
      { key: 'k-long', count: 1, samples: [long] }
    ]
  });
  const prompt = calls.length ? promptTextOf(calls[0]) : '';

  check('9 条样本只发前 5 条', prompt.indexOf('样本-5-标记') >= 0 && prompt.indexOf('样本-6-标记') < 0, 'sample cap');
  check('超量样本记一条 warning（说清给了几条、只发几条）', r.meta.warnings.some((w) => /给了 9 条样本，只发前 5 条/.test(w)), r.meta.warnings);
  check('单条 600 字被截到 300 字', prompt.indexOf('L'.repeat(300)) >= 0 && prompt.indexOf('L'.repeat(301)) < 0, 'char cap');
  check('被截断的尾巴标记没出去', prompt.indexOf('-尾巴标记') < 0, 'tail leaked');
  check('超长样本记一条 warning（说清几条被截断、截到多少字）', r.meta.warnings.some((w) => /1 条样本超过 300 字，已截断/.test(w)), r.meta.warnings);
  check('截断之后照常回 ok', r.ok === true, r.code);
  check('两类都拿到了注脚（截断不影响对号）', r.notes.length === 2, r.notes);
}

/* ============================================================
 * 6. 不发请求的路径：no-clusters / not-configured
 * ============================================================ */
async function section6() {
  console.log('\n== 6. 没有聚类 / 没配置 → 一个请求都不发 ==');
  configureOn();
  exchange(replyOk(goodReply()));

  const empty = await handlers['ai:clusterNotes']({}, { clusters: [] });
  check('clusters 空 → code:no-clusters', empty.code === 'no-clusters', empty.code);
  check('clusters 空 → notes 是空数组', Array.isArray(empty.notes) && empty.notes.length === 0, empty.notes);
  check('clusters 空 → fetch 0 次', calls.length === 0, calls.length);
  check('no-clusters 的 message 说得清为什么', /没有失败聚类|没有可解读|没有失败用例/.test(String(empty.message)), empty.message);

  exchange(replyOk(goodReply()));
  const notArray = await handlers['ai:clusterNotes']({}, { clusters: 'abc' });
  check('clusters 不是数组 → no-clusters、fetch 0 次', notArray.code === 'no-clusters' && calls.length === 0, [notArray.code, calls.length]);

  exchange(replyOk(goodReply()));
  const garbage = await handlers['ai:clusterNotes']({}, { clusters: [null, 1, 'x', {}, { key: '  ' }] });
  check('每一类都没有 key → no-clusters、fetch 0 次', garbage.code === 'no-clusters' && calls.length === 0, [garbage.code, calls.length]);

  exchange(replyOk(goodReply()));
  const noPayload = await handlers['ai:clusterNotes']({});
  check('完全不给 payload 也不炸，回 no-clusters', noPayload.code === 'no-clusters' && calls.length === 0, [noPayload.code, calls.length]);

  configureOff();
  exchange(replyOk(goodReply()));
  const off = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('开关关着 → code:not-configured', off.code === 'not-configured', off.code);
  check('开关关着 → fetch 0 次（一个字都不出去）', calls.length === 0, calls.length);
  check('开关关着 → notes 空数组', off.notes.length === 0, off.notes);
  check('开关关着 → message 是 describeState 那句中文', /未启用|没|配置/.test(String(off.message)) && String(off.message).length > 5, off.message);
  configureOn();
}

/* ============================================================
 * 7. 8 类上限（一次请求，不许多发）
 * ============================================================ */
async function section7() {
  console.log('\n== 7. 最多 8 类，多了取前 8 并记 warning ==');
  configureOn();
  const list = [];
  for (let i = 1; i <= 12; i += 1) list.push({ key: '类-' + i, count: i, samples: ['样本-' + i] });
  exchange(replyOk(replyJson(list.slice(0, 8).map((c) => ({ key: c.key, note: 'n' + c.key, where: 'w' })))));
  const r = await handlers['ai:clusterNotes']({}, { clusters: list });
  const prompt = calls.length ? promptTextOf(calls[0]) : '';

  check('12 类仍然只发 1 次请求', calls.length === 1, calls.length);
  check('超过 8 类取前 8 类', prompt.indexOf('【第 8 类】') >= 0 && prompt.indexOf('【第 9 类】') < 0, 'slice wrong');
  check('只发前 8 类这件事记进了 warning', r.meta.warnings.some((w) => /12 个失败聚类，只发前 8 类/.test(w)), r.meta.warnings);
  check('前 8 类的注脚照常回来', r.notes.length === 8, r.notes.length);
  check('第 9 类之后的注脚不会出现（压根没发出去）', r.notes.every((n) => /^类-[1-8]$/.test(n.key)), r.notes.map((n) => n.key));
}

/* ============================================================
 * 8. 清洗（走真通道）：坏的那条丢掉，合法的照留
 * ============================================================ */
async function section8() {
  console.log('\n== 8. 清洗：造类 / 空 note / 重复 key ==');
  configureOn();
  /** 这一节只测清洗：key 用不含敏感值的两个，免得脱敏把对号也搅进来 */
  const K_ASSERT = 'k-断言失败';
  const K_TIMEOUT = 'k-连接超时';
  const cleanClusters = [
    { key: K_ASSERT, count: 5, samples: ['java.lang.AssertionError: expected 200'] },
    { key: K_TIMEOUT, count: 12, samples: ['java.net.SocketTimeoutException: connect timed out'] }
  ];
  const bad = replyJson([
    { key: K_ASSERT, note: '', where: 'w' },
    { key: '没有这一类的名字', note: 'n', where: 'w' },
    { key: K_ASSERT, note: '合法的一条', where: '先看断言配置' },
    { key: K_TIMEOUT, note: '合法的一条', where: 'w' },
    { key: K_TIMEOUT, note: '重复的', where: 'w' }
  ]);
  exchange(replyOk(bad));
  const r = await handlers['ai:clusterNotes']({}, { clusters: cleanClusters });

  check('清洗后只剩两条合法注脚', r.notes.length === 2 && r.ok === true, r.notes);
  check('造出来的类被丢掉', r.notes.every((n) => n.key !== '没有这一类的名字'), r.notes);
  check('同一个 key 只留第一条', r.notes.filter((n) => n.key === K_TIMEOUT).length === 1, r.notes);
  check('留下的那条是第一条合法的', r.notes.filter((n) => n.key === K_TIMEOUT)[0].note === '合法的一条', r.notes);
  check('空 note 的那条被丢掉，合法的那条照留', r.notes.filter((n) => n.key === K_ASSERT).length === 1, r.notes);
  check('清洗原因进了 meta.warnings', r.meta.warnings.some((w) => /note 是空的/.test(w)) && r.meta.warnings.some((w) => /只留第一条/.test(w)), r.meta.warnings);

  /* 一条都没通过 → parse-failed（不是 ok:true + 空数组） */
  exchange(replyOk(replyJson([{ key: '瞎编的类', note: 'n', where: 'w' }])));
  const none = await handlers['ai:clusterNotes']({}, { clusters: cleanClusters });
  check('一条都没通过 → code:parse-failed', none.code === 'parse-failed', none.code);
  check('一条都没通过 → ok:false 且 notes 空', none.ok === false && none.notes.length === 0, none);
  check('parse-failed 的 message 里带上被丢掉的原因', /不在给定的|已丢掉/.test(String(none.message)), none.message);
}

/* ============================================================
 * 9. 错误分层：没连上 / 答得不认识
 * ============================================================ */
async function section9() {
  console.log('\n== 9. 错误分层：超时 / 网络 / HTTP / 不是 JSON ==');
  configureOn();

  exchange(async () => {
    const e = new Error('timed out');
    e.name = 'TimeoutError';
    throw e;
  });
  const timeout = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('超时 → code:timeout', timeout.code === 'timeout', timeout.code);
  check('超时的 message 说得清「不是模型说看不懂」', /不是「模型说看不懂」/.test(String(timeout.message)), timeout.message);
  check('超时 → notes 空数组', timeout.notes.length === 0, timeout.notes);

  exchange(async () => {
    throw new Error('ECONNREFUSED 127.0.0.1:11434');
  });
  const net = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('连不上 → code:network', net.code === 'network', net.code);
  check('network 的 message 带上原文', /ECONNREFUSED/.test(String(net.message)), net.message);

  exchange(async () => ({ ok: false, status: 500, text: async () => 'internal error' }));
  const http = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('HTTP 500 → code:http-500', http.code === 'http-500', http.code);
  check('HTTP 错误 → notes 空数组', http.notes.length === 0, http.notes);

  exchange(async () => ({ ok: true, status: 200, text: async () => '<html>代理登录页</html>' }));
  const notJson = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('回的不是 JSON → code:bad-response', notJson.code === 'bad-response', notJson.code);
  check('bad-response 的 message 提示地址可能填到网页上', /chat\/completions/.test(String(notJson.message)), notJson.message);

  exchange(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [] }) }));
  const noContent = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('回复里没有 content → code:bad-response', noContent.code === 'bad-response', noContent.code);
  check('没有 content 的 message 提示模型名', /模型名/.test(String(noContent.message)), noContent.message);

  exchange(replyOk('这几类看起来都是网络问题，先看网关吧。'));
  const prose = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check('模型回散文 → code:parse-failed（不抛）', prose.code === 'parse-failed', prose.code);
  check('散文回复 → notes 空数组', prose.notes.length === 0, prose.notes);
  check('散文回复 → ok:false', prose.ok === false, prose.ok);

  exchange(replyOk(''));
  const emptyReply = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  check(
    '空回复 → 连 content 都没有，按 bad-response 说（不抛、notes 空）',
    emptyReply.code === 'bad-response' && emptyReply.notes.length === 0 && emptyReply.ok === false,
    emptyReply
  );
}

/* ============================================================
 * 10. 只读 + 审计
 * ============================================================ */
async function section10() {
  console.log('\n== 10. 只读（不写库）+ 审计不落正文 ==');
  configureOn();
  /* 前面的小节也落过审计：这一节要从空表开始数，否则数的是「上一节留下的条数」 */
  meta.set('aiClusterLog', []);
  records.set('apis-1', { id: 'apis-1', collection: 'apis', title: '接口A', data: { name: '接口A' } });
  const before = JSON.stringify(Array.from(records.entries()));
  const saveBefore = saveCalls;
  const removeBefore = removeCalls;

  exchange(replyOk(goodReply()));
  await handlers['ai:clusterNotes']({}, { clusters: threeClusters(), reportName: 'demo-report' });
  exchange(replyOk(goodReply()));
  await handlers['ai:clusterNotes']({}, { clusters: threeClusters(), reportName: 'demo-report' });

  check('跑两遍 store.save 一次都没调', saveCalls === saveBefore, [saveBefore, saveCalls]);
  check('跑两遍 store.remove 一次都没调', removeCalls === removeBefore, [removeBefore, removeCalls]);
  check('跑两遍记录逐字没变', JSON.stringify(Array.from(records.entries())) === before, 'record changed');

  const log = meta.get('aiClusterLog');
  check('审计落在 aiClusterLog 上', Array.isArray(log) && log.length === 2, log);
  check('审计每条只有元信息（at/clusters/model/ms/hits/ok/code）', (log || []).every((e) => Object.keys(e).sort().join(',') === 'at,clusters,code,hits,model,ms,ok'), Object.keys((log || [{}])[0]));
  check('审计记了「几类」', (log || []).every((e) => e.clusters === 3), (log || []).map((e) => e.clusters));
  check('审计不含 prompt 正文（没有「概率」这类注脚文字）', JSON.stringify(log).indexOf('大概率') < 0, 'prompt leaked into log');
  check('审计不含模型回复正文（没有样本原文）', JSON.stringify(log).indexOf('SocketTimeoutException') < 0 && JSON.stringify(log).indexOf('模型独有标记-NOTE') < 0, 'reply leaked into log');
  check('审计不含主机名', JSON.stringify(log).indexOf(SECRET_HOST) < 0, 'host in log');
  check('审计不含密钥', JSON.stringify(log).indexOf(SECRET_SK) < 0, 'key in log');

  /* 上限：打 22 次，必须只剩 20 条 */
  for (let i = 0; i < 22; i += 1) {
    exchange(replyOk(goodReply()));
    await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  }
  const log2 = meta.get('aiClusterLog');
  check('审计最多 20 条（超出从头丢）', Array.isArray(log2) && log2.length === 20, (log2 || []).length);

  /* 没发请求的路径不落审计 */
  const lenBefore = (meta.get('aiClusterLog') || []).length;
  exchange(replyOk(goodReply()));
  configureOff();
  await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  configureOn();
  check('没配置（一个字都没出去）不落审计', (meta.get('aiClusterLog') || []).length === lenBefore, lenBefore);
  check('no-clusters（没发请求）也不落审计', await (async () => {
    const n = (meta.get('aiClusterLog') || []).length;
    exchange(replyOk(goodReply()));
    await handlers['ai:clusterNotes']({}, { clusters: [] });
    return (meta.get('aiClusterLog') || []).length === n;
  })(), 'audit on no-clusters');

  /* 带密钥的协议：密钥只进请求头，不进 body、不进审计 */
  meta.set('aiConfig', { enabled: true, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', timeoutMs: 5000 });
  meta.set('aiKey', security.encrypt('sk-real-secret-0123456789'));
  exchange(replyOk(goodReply()));
  const withKey = await handlers['ai:clusterNotes']({}, { clusters: threeClusters() });
  const prompt = calls.length ? promptTextOf(calls[0]) : '';
  check('要密钥的协议照常能调通', withKey.ok === true, withKey.code);
  check('密钥只进请求头（Authorization: Bearer …）', /^Bearer sk-real-secret-0123456789$/.test(String(calls[0].opts.headers.authorization)), calls[0].opts.headers.authorization);
  check('密钥不进 prompt', prompt.indexOf('sk-real-secret-0123456789') < 0, 'key in prompt');
  check('密钥不进审计', JSON.stringify(meta.get('aiClusterLog')).indexOf('sk-real-secret-0123456789') < 0, 'key in log');
  check('审计里连密文也不出现', JSON.stringify(meta.get('aiClusterLog')).indexOf('enc:') < 0, 'cipher in log');
  meta.set('aiKey', '');
  configureOn();
}

/* ============================================================
 * 11. 接线：preload / mockApi / 报告页 / 面板 / 注册表 / 通道总数
 * ============================================================ */
function section11() {
  console.log('\n== 11. 接线（少了这条，界面点了就是白屏） ==');
  check('注册了 ai:clusterNotes', typeof handlers['ai:clusterNotes'] === 'function', Object.keys(handlers));
  check('原有的五个 AI 通道都还在', ['ai:config', 'ai:save', 'ai:test', 'ai:explain', 'ai:suggestAssertions'].every((c) => typeof handlers[c] === 'function'), Object.keys(handlers));

  const preload = read('electron/preload.js');
  check('preload 暴露 aiClusterNotes，通道名逐字一致', /aiClusterNotes:\s*\(payload\)\s*=>\s*invoke\('ai:clusterNotes',\s*payload\)/.test(preload), 'preload drift');
  check('preload 注释里写明「只传聚合摘要 / 不传整份报告」', /不传整份报告/.test(preload), 'preload comment');

  const mock = read('src/mockApi.ts');
  const mockBlock = mock.slice(mock.indexOf('aiClusterNotes'), mock.indexOf('/* ---- Allure 报告（mock）---- */'));
  check('mockApi 有 aiClusterNotes 桩', /aiClusterNotes:\s*async\s*\(/.test(mock), 'mock missing');
  check('mock 注释写明这是 mock / 写死的示例', /mock/i.test(mockBlock) && /写死/.test(mockBlock), 'mock comment');
  check('mock 的 not-configured 分支 notes 是空数组（和真机同形）', /code: 'not-configured'/.test(mockBlock) && /notes: \[\]/.test(mockBlock), mockBlock.slice(0, 120));
  check('mock 给 2~3 条注脚', (mockBlock.match(/\bkey,\s*\n?\s*note:/g) || []).length >= 1 || /notes = picked\.map/.test(mockBlock), 'mock notes');
  check('mock 的注脚按传进来的 key 对号（不自己造类）', /picked/.test(mockBlock) && /\(c && c\.key\)/.test(mockBlock), 'mock key mapping');
  check('mock 也回 no-clusters（和真机同形）', /code: 'no-clusters'/.test(mockBlock), 'mock no-clusters');

  const src = read('electron/ipc/ipc-ai.js');
  const body = src.slice(src.indexOf("handle('ai:clusterNotes'"));
  check('ipc-ai 注册了 ai:clusterNotes', /handle\('ai:clusterNotes'/.test(src), 'not registered');
  check('通道里第一件事是 assertUnlocked', body.indexOf('assertUnlocked()') >= 0 && body.indexOf('assertUnlocked()') < body.indexOf('canCall('), 'unlock guard missing');
  check('外发走 forDigest（不自己写脱敏）', /forDigest\(/.test(body), 'forDigest missing');
  check('白名单字段就是 count / errorRate / samples', /'count',\s*\n?\s*'errorRate',\s*\n?\s*'samples'/.test(body), 'whitelist drift');
  check('审计键是 aiClusterLog，上限 20', /LOG_KEY_CLUSTER = 'aiClusterLog'/.test(src) && /LOG_MAX_CLUSTER = 20/.test(src), 'audit key');
  check('通道里没有 save / upsert 之类的写库调用', !/\bstore\.save\(|\bstore\.remove\(|upsert/.test(body), 'write call in handler');
  check('通道里没有逐类发请求的循环 fetch（一次覆盖全部类）', (body.match(/await fetch\(/g) || []).length === 1, (body.match(/await fetch\(/g) || []).length);
  check('截断常量写在主进程（5 条 / 300 字）', /CLUSTER_SAMPLE_KEEP = 5/.test(src) && /CLUSTER_SAMPLE_MAX_CHARS = 300/.test(src), 'clip consts');

  const page = read('src/pages/ReportPage.tsx');
  check('ReportPage 引入了 AiClusterNotesPanel', /import AiClusterNotesPanel/.test(page), 'not imported');
  check('ReportPage 引入 ClusterNoteLine（注脚长在卡片里）', /ClusterNoteLine/.test(page), 'no line');
  const clustersOpen = page.indexOf('<div className="report-clusters">');
  const mapIdx = page.indexOf('clusters.map((c, i) => (');
  const panelIdx = page.indexOf('<AiClusterNotesPanel clusters={noteInputs}');
  const panelClose = panelIdx > 0 ? page.indexOf('/>', panelIdx) : -1;
  const clustersClose = panelIdx > 0 ? page.indexOf('</div>\n          ) : null}', panelIdx) : -1;
  check('面板渲染在聚类卡之后（不是页头、不是页尾）', clustersOpen >= 0 && mapIdx > clustersOpen && panelIdx > mapIdx, [clustersOpen, mapIdx, panelIdx]);
  /*
 * v1.0.2：这条原来用「panelIdx 到容器结束 < 200 字符」来判断「在同一个滚动列里」。
 * 那个阈值是**位置近似**，不是结构判据 —— v1.0.2 给 clusters 为空的情况加了一段
 * 提示（面板后面多了个 <div>），距离变成 293，于是假红。
 *
 * 改成判断**结构**：面板必须在 .report-clusters 开标签之后、且该容器的 </div> 之前，
 * 中间只允许出现面板自身与那个空聚类提示。这才是「同一个滚动列」的真正含义，
 * 也不会因为后面多几行文案就误报。
 */
check('面板在 .report-clusters 同一个滚动列里（容器 flex:1，放外面会被顶到页面底部）',
  (() => {
    if (clustersOpen < 0 || panelIdx < 0) return false;
    if (panelIdx < clustersOpen) return false;              // 面板必须在容器开标签之后
    /* 容器结束位置：从面板往后找第一个收尾的 </div> + ) : null}（即 clusters 条件块结束） */
    const closeAfter = page.indexOf('</div>\n          ) : null}', panelIdx);
    if (closeAfter < 0) return false;
    /* 中间只允许出现：面板自身、空聚类提示 div —— 不允许出现别的兄弟区块（如用例列表） */
    const between = page.slice(panelIdx, closeAfter);
    return between.indexOf('report-tests') < 0 && between.indexOf('report-header') < 0;
  })(),
  [panelIdx, clustersClose]);
  check('面板只在有聚类（noteInputs 非空）时才渲染', /noteInputs\.length \? \(\s*\n\s*<AiClusterNotesPanel/.test(page), 'gate missing');
  const panelJsx = panelIdx > 0 ? page.slice(panelIdx, panelClose > 0 ? panelClose : panelIdx + 200) : '';
  check('面板没传 style / margin（关掉时不留任何布局改动）', panelJsx.length > 0 && !/style=|margin/.test(panelJsx), panelJsx);
  check('页面只传聚合摘要（clusterNoteInputs 只挑 key/count/samples）', /function clusterNoteInputs\(/.test(page), 'no builder');
  check('样本取自用例 message 的首行（堆栈不进 prompt）', /split\('\\n'\)\[0\]/.test(page), 'line pick missing');
  check('注脚渲染在聚类卡内、样本行下面', page.indexOf('noteByKey[c.key]') > page.indexOf('cluster-sample'), 'note placement');

  const panel = read('src/components/ai/AiClusterNotesPanel.tsx');
  /* v1.0.0：改成「没配要说清原因」，与另外三个 AI 面板同一契约 */
check('面板在没配时渲染原因提示（不是静默消失、也不是灰按钮）',
  /AiUnavailableHint/.test(panel) && !/if \(avail !== 'yes'\) return null;/.test(panel),
  'no hint guard');
  check('面板复用 AiSourceMark（统一来源标记）', /import AiSourceMark/.test(panel) && /<AiSourceMark/.test(panel), 'no source mark');
  check('注脚行带「大概率：」「先看：」两段', /大概率：/.test(panel) && /先看：/.test(panel), 'missing labels');
  check('面板按 code 分层给标题与「先干嘛」', /clusterNotesErrorText/.test(panel) && /'no-clusters':/.test(panel) && /'parse-failed':/.test(panel) && /hint:/.test(panel), 'error layering');
  check('面板有「复制」且只拼纯文本', /buildClusterNotesText/.test(panel) && /api\.copy\(/.test(panel), 'copy missing');
  check('面板一次请求覆盖全部类（没有按类循环调用）', (panel.match(/api\.aiClusterNotes\(/g) || []).length === 1, 'per-cluster calls');
  check('渲染进程没有 import shared/aiPrompts（体积红线）', !/from '.*shared\/aiPrompts'/.test(panel) && !/from '.*shared\/aiPrompts'/.test(page), 'prompts imported into renderer');
  check('面板注明「只加批注，不改聚类结论」', /不动聚类结论|聚类结论没动/.test(panel), 'no-verdict note');

  const suites = read('scripts/lib/suites.cjs');
  check('本套件登记进 suites.cjs', /'test-ai-report-notes\.cjs'/.test(suites), 'not registered');

  const ipcUnique = read('scripts/test-ipc-unique.cjs');
  /*
   * 142 是**本阶段那条线**（141 + ai:clusterNotes）的下限。之后的阶段
   * （v0.87.0 的 ai:suggestLocators = 143 起）还会继续加通道，所以这里只钉「被抬到了 142 以上」，
   * 不钉死具体数字 —— 同 test-ai-assert.cjs 对 141 的写法，免得每个新阶段都得回来改这一行。
   */
  check('通道总数被抬到 142 以上（142 = 原 141 + ai:clusterNotes）', /const EXPECTED_CHANNELS = 1(?:4[2-9]|[5-9]\d);/.test(ipcUnique), 'channel count');
}

/* ---------- 汇总 ---------- */
async function main() {
  section1();
  section2();
  await section3();
  await section4();
  await section5();
  await section6();
  await section7();
  await section8();
  await section9();
  await section10();
  section11();
}

main()
  .then(() => {
    global.fetch = realFetch;
    console.log('');
    if (failed.length) {
      console.log('失败项：');
      failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
      console.log('');
    }
    console.log(results.length - failed.length + '/' + results.length + ' passed');
    process.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    global.fetch = realFetch;
    console.error(e);
    process.exit(1);
  });
