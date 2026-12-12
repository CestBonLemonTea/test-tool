'use strict';
/**
 * v0.77.1 新增：「压测脚本」→「脚本生成」的参数交接到底带了什么。
 *
 * 起因（用户 2026-12-08 反馈）：点「基于这个重新生成」后，源脚本里的
 * **持续时长 / 断言元件 / CSV 数据源**都没带过去，而 toast 还说「已带过线程数 /
 * Ramp-Up / 循环 / 域名 / 端口」—— 参数少带一个，跑出来的就不是同一个压测，
 * 但界面上看起来「都对上了」。这一套件把映射规则逐条钉住，包括「带不过去时
 * 必须留一条 note」，防止再出现「静默丢弃」。
 *
 * 两个层次：
 *   A) 行为层：用 esbuild 把 src/features/jmx/handoff.ts 当真模块载入，
 *      配真实 parseJmx 产物，验 buildHandoff 的输出与 notes；
 *   B) 接线层：源码断言（ScriptGenPage 消费哪些字段、常驻提示条、toast 时长）。
 *
 * 只读仓库源码 + os.tmpdir()，属 unit 档。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ============================================================
 * 极简 TS 载入器：只够加载 handoff.ts → handoff/createSlot.ts 这条两跳链
 * （两个文件都是纯 TS，不 import react / antd）。遇到没登记的相对依赖直接报错，
 * 而不是返回空对象 —— 空桩会让下面的行为断言全部假绿。
 * ============================================================ */
function loadTs(absFile, seen) {
  const abs = path.resolve(absFile);
  const visited = seen || new Set();
  if (visited.has(abs)) throw new Error('循环依赖：' + abs);
  visited.add(abs);
  const { code } = esbuild.transformSync(fs.readFileSync(abs, 'utf8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'node18',
    charset: 'utf8'
  });
  const mod = { exports: {} };
  const requireStub = (id) => {
    const base = path.resolve(path.dirname(abs), id);
    const cands = [base, base + '.ts', base + '.js', path.join(base, 'index.ts')];
    for (const c of cands) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return loadTs(c, visited);
    }
    throw new Error('测试载入器没有覆盖这个依赖：' + id + '（来自 ' + path.relative(ROOT, abs) + '）');
  };
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports || {};
}

const handoff = loadTs(path.join(ROOT, 'src', 'features', 'jmx', 'handoff.ts'));
const { buildHandoff, splitAssertRule, assertionsToElements, rtLimitOf, csvOf, headerNoteOf } = handoff;

const jmx = require('../electron/jmx.js');
const { generateJmx } = require('../shared/jmxgen.js');

/* ============================================================
 * 一、splitAssertRule：ResponseAssertion.test_type 是位或
 * ============================================================ */
{
  const eq = splitAssertRule('8');
  check('test_type=8 → 相等、不取反', eq.base === 8 && eq.invert === false, eq);
  /*
   * JMeter 常量：1=匹配 2=包含 4=取反 8=相等 16=子串。
   * 所以 12 = 相等|取反（真·不等于），而 10 = 相等|包含 —— 两种规则同时勾，
   * 生成器表达不了。一开始我把 10 当成「相等+取反」写进断言，跑出来才发现不对。
   */
  const notEq = splitAssertRule('12');
  check('test_type=12 → 相等 + 取反（位或解析）', notEq.base === 8 && notEq.invert === true, notEq);
  const both = splitAssertRule('10');
  check('test_type=10 → 相等|包含（不是取反）', both.base === 10 && both.invert === false, both);
  const contains = splitAssertRule('2');
  check('test_type=2 → 包含', contains.base === 2 && contains.invert === false, contains);
  const notContains = splitAssertRule('6');
  check('test_type=6 → 包含 + 取反', notContains.base === 2 && notContains.invert === true, notContains);
  const empty = splitAssertRule('');
  check('test_type 缺失 → 默认按相等（和 JMeter 默认一致）', empty.base === 8 && empty.invert === false, empty);
}

/* ============================================================
 * 二、assertionsToElements：只映射生成器真能表达的两种
 * ============================================================ */
{
  const notes = [];
  const els = assertionsToElements(
    [
      { name: '状态码', enabled: true, field: 'Assertion.response_code', matchRule: '8', patterns: ['200'] },
      { name: '业务码', enabled: true, field: 'Assertion.response_data', matchRule: '2', patterns: ['"code":0', '"msg":"ok"'] }
    ],
    notes
  );
  check('状态码断言 → statusAssert', els.length === 3 && els[0].kind === 'statusAssert' && els[0].values.expected === '200', els);
  check('响应体包含 → 每个 pattern 一条 bodyAssert', els.filter((e) => e.kind === 'bodyAssert').length === 2, els);
  check('能映射时不产生 note', notes.length === 0, notes);

  const notes2 = [];
  const els2 = assertionsToElements(
    [
      // 生成器只能生成「等于」，这里用「匹配」→ 必须留 note，不能假装支持
      { name: '状态码匹配', enabled: true, field: 'Assertion.response_code', matchRule: '1', patterns: ['2..'] },
      // 响应体用「等于」→ 生成器只有包含
      { name: '整体相等', enabled: true, field: 'Assertion.response_data', matchRule: '8', patterns: ['{}'] },
      // 字段不支持
      { name: '响应消息', enabled: true, field: 'Assertion.response_message', matchRule: '8', patterns: ['OK'] },
      // 停用的断言不该带
      { name: '停用的', enabled: false, field: 'Assertion.response_code', matchRule: '8', patterns: ['200'] },
      // 没写期望值
      { name: '空值', enabled: true, field: 'Assertion.response_code', matchRule: '8', patterns: [] }
    ],
    notes2
  );
  check('映射不了的一律不生成元件', els2.length === 0, els2);
  check('带不过去的断言逐条留 note（4 条）', notes2.length === 4, notes2);
  check('note 里说明了具体是哪个断言', notes2.some((n) => n.indexOf('状态码匹配') >= 0), notes2);
  check('停用的断言既不生成也不留 note', !notes2.some((n) => n.indexOf('停用的') >= 0), notes2);
  check('没写期望值的断言有明确提示', notes2.some((n) => n.indexOf('没写期望值') >= 0), notes2);

  const notes3 = [];
  const els3 = assertionsToElements(
    [
      { name: 'a', enabled: true, field: 'Assertion.response_data', matchRule: '2', patterns: ['x'] },
      { name: 'b', enabled: true, field: 'Assertion.response_data', matchRule: '2', patterns: ['x'] }
    ],
    notes3
  );
  check('重复的 bodyAssert 去重（不重复生成）', els3.length === 1, els3);

  const inv = assertionsToElements(
    [{ name: '非200', enabled: true, field: 'Assertion.response_code', matchRule: '12', patterns: ['200'] }],
    []
  );
  check('取反位带进元件参数', inv.length === 1 && inv[0].values.invert === true, inv);
}

/* ============================================================
 * 三、rtLimitOf / csvOf / headerNoteOf
 * ============================================================ */
{
  const rt = rtLimitOf([
    { enabled: true, duration: '800' },
    { enabled: true, duration: '500' },
    { enabled: false, duration: '100' },
    { enabled: true, duration: '' }
  ]);
  check('RT 上限取最严（最小）那条', rt === 500, rt);
  check('全是停用/空值 → 0（不生成断言）', rtLimitOf([{ enabled: false, duration: '500' }, { enabled: true, duration: '' }]) === 0);

  const n1 = [];
  const c1 = csvOf(
    [
      { name: '一号', enabled: true, filename: 'a.csv', variableNames: 'id,title', ignoreFirstLine: true, recycle: false, stopThread: true },
      { name: '二号', enabled: true, filename: 'b.csv', variableNames: 'x' }
    ],
    n1
  );
  check('多个 CSV 只带第一条', !!c1 && c1.file === 'a.csv', c1);
  check('多 CSV 时留 note 说明只带了哪个', n1.some((n) => n.indexOf('只带了') >= 0), n1);
  check('ignoreFirstLine 一起带（否则表头会被当第一条数据）', c1.ignoreFirst === true, c1);
  check('recycle / stopThread 透传', c1.recycle === false && c1.stopThread === true, c1);

  const n2 = [];
  check('没有 CSV → undefined', csvOf([], n2) === undefined && n2.length === 0);
  const n3 = [];
  check('CSV 没文件名 → 不带 + note', csvOf([{ enabled: true, filename: '' }], n3) === undefined && n3.length === 1, n3);
  const n4 = [];
  const c4 = csvOf([{ enabled: true, filename: 'a.csv', variableNames: '' }], n4);
  check('CSV 变量名为空 → note 提醒去填', !!c4 && n4.some((n) => n.indexOf('变量名') >= 0), n4);

  const hn = headerNoteOf([{ enabled: true, headers: [{ name: 'Content-Type', value: 'application/json' }] }]);
  check('HTTP 头带不过去时给出说明（含头名）', /\u300c头\u300d|HTTP 头/.test(hn) && hn.indexOf('Content-Type') >= 0, hn);
  check('没有头时不产生说明', headerNoteOf([]) === '' && headerNoteOf([{ enabled: false, headers: [{ name: 'A', value: '1' }] }]) === '');
}

/* ============================================================
 * 四、端到端：generateJmx 造脚本 → parseJmx 解析 → buildHandoff
 * ============================================================ */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'test-jmx-handoff-'));
const API = {
  id: 1,
  name: '商品详情',
  method: 'GET',
  // generateJmx 取的是 `api.data || api`（sampleXml 的 d），所以头和 url 都放 data 里
  data: { url: 'http://127.0.0.1:8080/api/v1/product/detail', headers: 'Content-Type: application/json' }
};

/** 生成一份 jmx 并解析；返回 { parsed, xml }，需要手改的文件（模拟 JMeter 存出来的）用 xml */
function makeJmx(opts) {
  const gen = generateJmx(Object.assign({ apis: [API] }, opts));
  if (!gen.ok) throw new Error('生成失败：' + gen.message);
  const file = path.join(TMP, 'src-' + Math.random().toString(36).slice(2) + '.jmx');
  fs.writeFileSync(file, gen.xml, 'utf8');
  return { parsed: jmx.parseJmx(gen.xml, file), xml: gen.xml };
}

{
  const { parsed } = makeJmx({
    name: '快速上手模板-商品详情压测',
    threads: 11,
    rampUp: 3,
    loops: 6,
    duration: 30,
    onError: 'startnextloop',
    rtLimit: 500,
    csv: { fileName: '示例参数.csv', variableNames: 'id,title', ignoreFirstLine: true },
    nativeElements: [
      { kind: 'statusAssert', values: { expected: '200' } },
      { kind: 'bodyAssert', values: { keyword: '"code":0' } }
    ]
  });

  const h = buildHandoff('x.jmx', parsed);

  check('带线程数', h.threads === 11, h.threads);
  check('带 Ramp-Up', h.rampUp === 3, h.rampUp);
  /*
   * 用了调度器时生成器把 LoopController.loops 写成 -1（按时间跑），
   * parseJmx 读回来就是 -1 —— 不能把它填进「循环次数」（表单最小值 1）。
   */
  check('按时间跑时不带循环次数（loops=-1 不能填进表单）', h.loops === undefined, h.loops);
  // 用户反馈的问题 1 就是这一条：原来 duration 整个没带
  check('带持续时长（回归：原来整个丢了）', h.duration === 30, h.duration);
  check('带「出错时」策略', h.onError === 'startnextloop', h.onError);
  check('带测试计划名（重新生成后名字一致）', h.planName === '快速上手模板-商品详情压测', h.planName);
  check('带 RT 上限', h.rtLimit === 500, h.rtLimit);
  check('带域名', h.domain === '127.0.0.1', h.domain);
  check('带端口', h.port === '8080', h.port);

  // 用户反馈的问题 3：元件没导过去
  const kinds = (h.elements || []).map((e) => e.kind).sort();
  check('带响应断言元件（状态码 + 业务码）', kinds.join(',') === 'bodyAssert,statusAssert', kinds);
  check('断言参数完整', (h.elements || []).some((e) => e.kind === 'statusAssert' && e.values.expected === '200'), h.elements);

  check('带 CSV 数据源', !!h.csv && h.csv.file === '示例参数.csv', h.csv);
  check('CSV 变量名一起带', h.csv.vars === 'id,title', h.csv);
  check('CSV 跳过首行一起带（parseJmx 新解析的字段）', h.csv.ignoreFirst === true, h.csv);

  check('HTTP 头带不过去时留 note', (h.notes || []).some((n) => n.indexOf('Content-Type') >= 0), h.notes);
  check('notes 去重', new Set(h.notes || []).size === (h.notes || []).length, h.notes);
}

{
  /*
   * 「循环次数 + 持续时长」同时存在：JMeter 允许（先到者停），生成器只能保一样。
   * 生成器本身写不出这种文件，所以手改 XML 模拟 —— 这正是用户那份
   * 「JMeter5_快速上手模板.jmx」（循环 6 + 30 秒）的真实形态。
   */
  const { xml } = makeJmx({ name: '循环加时长', threads: 6, rampUp: 1, loops: 6 });
  const patched = xml
    .replace('<boolProp name="ThreadGroup.scheduler">false</boolProp>', '<boolProp name="ThreadGroup.scheduler">true</boolProp>')
    .replace('<stringProp name="ThreadGroup.duration"></stringProp>', '<stringProp name="ThreadGroup.duration">30</stringProp>');
  const parsed = jmx.parseJmx(patched, path.join(TMP, 'both.jmx'));
  const h = buildHandoff('both.jmx', parsed);
  check('循环 6 + 30 秒：两项都读到', h.loops === 6 && h.duration === 30, { loops: h.loops, duration: h.duration });
  check('两项互斥时留 note 说明循环次数不生效', (h.notes || []).some((n) => n.indexOf('循环次数不生效') >= 0), h.notes);
}

{
  // 只用循环、不用调度器：不该出现 duration / 互斥 note
  const { parsed } = makeJmx({ name: '纯循环', threads: 5, rampUp: 1, loops: 3 });
  const h = buildHandoff('loop.jmx', parsed);
  check('没用调度器时 duration 为 undefined', h.duration === undefined, h.duration);
  check('纯循环场景不产生互斥 note', !(h.notes || []).some((n) => n.indexOf('持续时长') >= 0), h.notes);
  // 生成器必定带一条「响应断言-状态码200」，所以这里应该是 1 条而不是空数组
  check('默认状态码断言照样带过去', (h.elements || []).length === 1 && h.elements[0].kind === 'statusAssert', h.elements);
  check('没有 CSV 时不生成 csv 字段', h.csv === undefined, h.csv);
}

{
  // parseJmx 的 ignoreFirstLine 解析（新加的那个字段）单独钉一次：
  // 生成器写 false 时不能读成 true（老代码是 undefined，undefined !== 'true' 也是 false，
  // 所以必须同时验 true 和 false 两个方向，否则「永远 false」也会假绿）
  const on = makeJmx({ name: 'csv-on', csv: { fileName: 'a.csv', variableNames: 'x', ignoreFirstLine: true } }).parsed;
  const off = makeJmx({ name: 'csv-off', csv: { fileName: 'a.csv', variableNames: 'x', ignoreFirstLine: false } }).parsed;
  check('parseJmx 读出 ignoreFirstLine=true', !!(on.csvs[0] && on.csvs[0].ignoreFirstLine === true), on.csvs[0]);
  check('parseJmx 读出 ignoreFirstLine=false', !!(off.csvs[0] && off.csvs[0].ignoreFirstLine === false), off.csvs[0]);
}

/* ============================================================
 * 四·一、挑哪一组当压测参数来源
 *
 * 真实脚本里 setUp / tearDown 线程组通常排在最前面且默认启用，它们的
 * 线程数是 1、Ramp-Up 是 0。按「第一个启用组」挑，表单会变成
 * 「1 线程」、循环/时长全丢 —— 这是浏览器里端到端跑出来的真实问题，
 * 不是假想（mock 的「测试计划.jmx」就是 setUp 在前）。
 * ============================================================ */
{
  const detail = {
    threadGroups: [
      { name: 'setUp 登录准备', type: 'setup', enabled: true, numThreads: 1, rampUp: 0, loops: '' },
      { name: '用户模块', type: 'thread', enabled: true, numThreads: 10, rampUp: 2, loops: 3 },
      { name: '门店模块', type: 'thread', enabled: false, numThreads: 5, rampUp: 1, loops: 3 }
    ]
  };
  const h = buildHandoff('load.jmx', detail);
  check('setUp 排第一时仍取 thread 组的线程数', h.threads === 10, h.threads);
  check('setUp 排第一时仍取 thread 组的 Ramp-Up', h.rampUp === 2, h.rampUp);
  check('setUp 排第一时仍取 thread 组的循环次数', h.loops === 3, h.loops);
}

{
  // 退路：整个脚本只有 setUp（罕见但合法），不能返回空对象
  const only = buildHandoff('only-setup.jmx', {
    threadGroups: [{ name: 'setUp', type: 'setup', enabled: true, numThreads: 2, rampUp: 1, loops: 1 }]
  });
  check('只有 setUp 时退回它（不返回空参数）', only.threads === 2, only.threads);
  check('只有 setUp 时不崩、文件名字段仍在', only.file === 'only-setup.jmx', only.file);
}

/* ============================================================
 * 五、接线：两页 + toast 时长
 * ============================================================ */
{
  const gen = read('src/pages/ScriptGenPage.tsx');
  const jmxPage = read('src/pages/JmxPage.tsx');

  check('ScriptGenPage 消费持续时长', /setDuration\(h\.duration\)/.test(gen), 'no duration');
  check('ScriptGenPage 消费 RT 上限', /setRtLimit\(h\.rtLimit\)/.test(gen), 'no rtLimit');
  check('ScriptGenPage 消费出错策略', /setOnError\(h\.onError\)/.test(gen), 'no onError');
  check('ScriptGenPage 消费测试计划名', /setPlanName\(h\.planName\)/.test(gen), 'no planName');
  check('ScriptGenPage 消费 CSV 五项', /setCsvFile\(h\.csv\.file\)/.test(gen) && /setCsvIgnoreFirst\(h\.csv\.ignoreFirst\)/.test(gen) && /setCsvRecycle\(h\.csv\.recycle\)/.test(gen) && /setCsvStopThread\(h\.csv\.stopThread\)/.test(gen), 'csv partial');
  check('ScriptGenPage 消费断言元件', /setNativeElements\(\(prev\) => prev\.concat\(added\)\)/.test(gen), 'no elements');
  check('带过来的元件会自动展开「附加元件」分组', /setOpenSec\(\(s\) => \(\{ \.\.\.s, native: true \}\)\)/.test(gen), 'section not opened');
  check('带过来的 CSV 会自动展开「CSV 参数化」分组', /setOpenSec\(\(s\) => \(\{ \.\.\.s, csv: true \}\)\)/.test(gen), 'csv section not opened');

  /*
   * 长提示改为常驻条（用户反馈：toast 太短，没看完就没了）。
   * v0.78.0：Alert 换成一行紧凑条 —— 原来的 <ul> 在左列吃 1/4 屏，
   * 信息量只有一条待办。现在一行摘要 + 「N 条提醒」弹层看全。
   */
  check('交接待办用常驻条（不是只发 toast）', /scriptgen-handoff-tip/.test(gen) && !/scriptgen-handoff-alert/.test(gen), 'no persistent bar');
  check('待办条列出 notes', /\{\(handoff\.notes \|\| \[\]\)\.map/.test(gen), 'notes not listed');
  check('没选接口时提示「还差一步」', /还差一步/.test(gen), 'no hint');
  check('待办条可关闭', /onClick=\{\(\) => setHandoffDismissed\(true\)\}/.test(gen), 'not closable');
  check(
    '待办条只有一行：摘要 + 「N 条提醒」弹层，不再铺开 <ul>',
    /className="scriptgen-handoff-main"/.test(gen) &&
      /<Popover[\s\S]{0,1400}?\{handoffTipCount\} 条提醒/.test(gen) &&
      /className="scriptgen-handoff-close"/.test(gen),
    'not compact'
  );
  check(
    '「N 条提醒」的数字和弹层条目数一致（没选接口时多一条「还差一步」）',
    /const handoffTipCount = \(handoff\?\.notes\?\.length \|\| 0\) \+ \(apiIds\.length === 0 \? 1 : 0\)/.test(gen),
    'count mismatch'
  );
  check(
    '摘要超长省略（不把左列撑高）',
    /\.scriptgen-handoff-main \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/.test(read('src/styles.css')),
    'no ellipsis'
  );
  check(
    'ScriptGenPage 不再重复发「已带入 …」toast（回执只由 JmxPage 发）',
    // 注意别误伤「测试数据 → 用作压测参数」那条 CSV toast，它带的是 CSV「…」
    !/toast\('已带入「/.test(gen) && !/carried\.join/.test(gen),
    'duplicate toast'
  );

  // 关键回归：抽屉里 info（归一化）优先会让断言/CSV 静默丢光
  check('JmxPage 取数优先用行数据（含断言/CSV），不是归一化的 info', /const src = \(f && f\.threadGroups\) \? f :/.test(jmxPage), 'info priority regression');
  check('JmxPage 的交接 toast 不写死参数清单', /carried\.push\('断言'\)|carried\.push\(h\.elements\.length/.test(jmxPage), 'hardcoded');

  const msg = read('src/msg.ts');
  
  /*
 * v0.91.7：语义反转 —— 提示停留时长由**设置**决定（滑杆 3~20 秒，默认 5）。
 * 原来这两条把「按字数伸缩 + 短提示固定 1.8 秒」当契约，正是用户「拉了滑杆没反应」的根源。
 */
check('toast 时长取设置里的值（不再自己按字数算）', /durationMs: getTipPrefs\(\)\.durationMs/.test(msg), 'not from prefs');
check('按字数伸缩那一套已删除（注释之外不许再出现）', !/toastDurationMs|toastDuration\(|TOAST_MIN_MS/.test(msg.replace(/\/\*[\s\S]*?\*\//g, '')), 'old duration logic back');
}

/* ============================================================
 * 六、局部编辑的「入口要显眼」（用户原话：差点没找到）
 *
 * 只把折叠区展开还不够 —— 它在抽屉深处，展开了用户仍然看不见。
 * 所以入口挪到抽屉标题栏，点完还要滚过去。
 * ============================================================ */
{
  const jmxPage = read('src/pages/JmxPage.tsx');
  check('抽屉标题栏有「改参数」入口', /onClick=\{focusEdit\}>\s*改参数\s*<\/Button>/.test(jmxPage), 'no header entry');
  check('入口用 EditOutlined 图标（和「用 JMeter 编辑」区分）', /icon=\{<EditOutlined \/>\} onClick=\{focusEdit\}/.test(jmxPage), 'no icon');
  check('点入口会展开编辑区', /const focusEdit = \(\) => \{\s*setEditOpen\(true\);/.test(jmxPage), 'not expanding');
  check('展开后滚动到编辑区（不然还是看不见）', /scrollIntoView\(\{ block: 'start'/.test(jmxPage), 'no scroll');
  check('编辑区挂了 ref', /<section className="jmx-section" ref=\{editSectionRef\}>/.test(jmxPage), 'no ref');
  check('折叠时标题上标出「可改几组」，让人知道里面有东西可动', /可改 \{editGroups\.length\} 组线程参数/.test(jmxPage), 'no count tag');
  check('折叠时的说明列出能改哪些项', /线程数 \/ Ramp-Up \/ 循环 \/ 持续时长 \/ 断言期望值/.test(jmxPage), 'vague hint');
  check(
    '抽屉标题不换行（按钮变多后曾被挤成两行）',
    // v0.78.0：规则拆成多行写，所以要按「声明都在」判断，别钉死单行格式
    /\.jmx-drawer-title h2 \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/.test(read('src/styles.css')),
    'title wraps'
  );
  check(
    '标题允许收缩（min-width: auto 会让省略号永不触发）',
    /\.jmx-drawer-title h2 \{[^}]*min-width: 0;[^}]*flex: 1 1 auto;/.test(read('src/styles.css')),
    'title cannot shrink'
  );
  check(
    '次级操作挪到正文顶部工具条（标题栏只留主操作）',
    (() => {
      // v0.81.0：窗口式正则太脆——工具条里插一个「查看本次压测」就会因为字数超限误红。
      // 改成先切出工具条这一段，再按顺序找四个按钮文字。
      const start = jmxPage.indexOf('<div className="jmx-actions">');
      if (start < 0) return false;
      const end = jmxPage.indexOf('打开文件', start);
      if (end < 0) return false;
      const bar = jmxPage.slice(start, end + 8);
      const seq = ['改参数', '基于这个重新生成', '复制摘要', '打开文件'].map((k) => bar.indexOf(k));
      return seq.every((i, k) => i >= 0 && (k === 0 || i > seq[k - 1]));
    })(),
    'actions not moved'
  );
  check(
    '标题栏的 extra 里不再有「改参数 / 复制摘要 / 打开文件」',
    !/extra=\{[\s\S]{0,600}?改参数[\s\S]{0,600}?<\/Drawer>/.test(jmxPage.slice(jmxPage.indexOf('extra={'), jmxPage.indexOf('extra={') + 900)),
    'still crowded'
  );
  check('工具条有独立样式（带分隔线，和概览分开）', /\.jmx-actions \{[^}]*border-bottom: 1px solid/.test(read('src/styles.css')), 'no css');
}

/* ============================================================
 * 收尾
 * ============================================================ */
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch (e) {
  /* 临时目录清不掉不影响结论 */
}

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log('  ✗ ' + r.name + '  ' + r.extra);
console.log('');
console.log(`${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
