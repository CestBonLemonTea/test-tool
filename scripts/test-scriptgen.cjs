/* JMeter 脚本生成 + MySQL SQL 生成 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const { generateJmx, splitUrl } = require('../shared/jmxgen.js');
const { parseJmx, checkHealth } = require('../electron/jmx.js');
const sqlgen = require('../shared/sqlgen.js');

/* ============================================================
 * 一、JMeter 脚本生成
 * ============================================================ */

/* ---------- 1. URL 拆分 ---------- */
const u1 = splitUrl('https://api.x.com/api/login');
check('URL 拆分：https', u1.protocol === 'https' && u1.domain === 'api.x.com' && u1.path === '/api/login', u1);
const u2 = splitUrl('http://127.0.0.1:8080/pet?page=1');
check('URL 拆分：端口', u2.port === '8080' && u2.path === '/pet', u2);
const u3 = splitUrl('api.x.com/pet');
check('URL 拆分：无协议补 http', u3.domain === 'api.x.com' && u3.path === '/pet', u3);

/* ---------- 2. 生成 jmx ---------- */
const apis = [
  {
    data: {
      name: '登录',
      method: 'POST',
      url: 'https://test.example.com/api/login',
      headers: 'Content-Type: application/json\nAuthorization: Bearer abc',
      body: '{"username":"admin"}',
      bodyType: 'json'
    }
  },
  {
    data: {
      name: '查用户',
      method: 'GET',
      url: 'http://test.example.com/api/v1/user',
      headers: 'Accept: application/json',
      body: '',
      bodyType: 'none'
    }
  }
];

const gen = generateJmx({
  apis,
  name: '冒烟计划',
  threads: 20,
  rampUp: 3,
  loops: 10,
  rtLimit: 500
});

check('jmx 生成成功', gen.ok === true, gen.message);
check('jmx 文件名', gen.filename === '冒烟计划.jmx', gen.filename);
check('jmx 有 XML 声明', /^<\?xml/.test(gen.xml), gen.xml.slice(0, 30));
check('jmx 有 jmeterTestPlan 根节点', /<jmeterTestPlan/.test(gen.xml), 'no root');

/* ---------- 3. 生成的 jmx 能被自己的解析器解析 ---------- */
const parsed = parseJmx(gen.xml, 't.jmx');
check('解析无错误', parsed.parseError === '', parsed.parseError);
check('测试计划名正确', parsed.testPlanName === '冒烟计划', parsed.testPlanName);
check('1 个线程组', parsed.threadGroups.length === 1, parsed.threadGroups.length);
check('线程数 20', parsed.threadGroups[0].numThreads === '20', parsed.threadGroups[0].numThreads);
check('Ramp 3', parsed.threadGroups[0].rampUp === '3', parsed.threadGroups[0].rampUp);
check('循环 10', parsed.threadGroups[0].loops === '10', parsed.threadGroups[0].loops);
check('2 个采样器', parsed.samplers.length === 2, parsed.samplers.length);
check('采样器方法正确', parsed.samplers[0].method === 'POST' && parsed.samplers[1].method === 'GET', parsed.samplers.map((s) => s.method));
check('采样器路径正确', parsed.samplers[0].path === '/api/login', parsed.samplers[0].path);
check('有响应断言', parsed.responseAssertions.length === 2, parsed.responseAssertions.length);
check('有持续时间断言', parsed.durationAssertions.length === 2, parsed.durationAssertions.length);
check('有 HTTP 头', parsed.headers.length === 2, parsed.headers.length);
check('健康检查 0 问题', checkHealth(parsed).issues.length === 0, checkHealth(parsed).issues);

/* ---------- 4. 持续时长模式 ---------- */
const genDur = generateJmx({ apis, name: '定时计划', duration: 30, rtLimit: 0 });
const parsedDur = parseJmx(genDur.xml, 't2.jmx');
check('定时模式：scheduler=true', parsedDur.threadGroups[0].scheduler === true, parsedDur.threadGroups[0].scheduler);
check('定时模式：duration=30', parsedDur.threadGroups[0].duration === '30', parsedDur.threadGroups[0].duration);
check('rtLimit=0 时不生成持续时间断言', parsedDur.durationAssertions.length === 0, parsedDur.durationAssertions.length);

/* ---------- 5. 生成器边界 ---------- */
check('空接口报错', generateJmx({ apis: [] }).ok === false);
check('单接口也能生成', generateJmx({ apis: [apis[0]] }).ok === true);

/* ---------- 6. XML 转义 ---------- */
const genEsc = generateJmx({
  apis: [{ data: { name: 'A&B<C>', method: 'GET', url: 'http://x.com/a?q=1&b=2', headers: '', body: '', bodyType: 'none' } }],
  name: 'T&T'
});
check('XML 转义 &', !/T&T/.test(genEsc.xml) && /T&amp;T/.test(genEsc.xml), 'not escaped');
check('转义后仍可解析', parseJmx(genEsc.xml, 't3.jmx').parseError === '', parseJmx(genEsc.xml, 't3.jmx').parseError);

/* ============================================================
 * 二、MySQL SQL 生成
 * ============================================================ */

/* ---------- 7. 快照 ---------- */
const snap = sqlgen.genSnapshot({ database: 'test_db', tables: ['t_order', 't_user'], mode: 'table' });
check('快照生成成功', snap.ok === true, snap.message);
check('快照有 USE', /USE `test_db`;/.test(snap.sql), 'no USE');
check('快照有 CREATE TABLE', /CREATE TABLE `bak_t_order_/.test(snap.sql), 'no CREATE');
check('快照有 INSERT SELECT', /INSERT INTO `bak_t_order_.*` SELECT \* FROM `t_order`;/.test(snap.sql), 'no INSERT');

const dump = sqlgen.genSnapshot({ database: 'test_db', tables: ['t_order'], mode: 'dump' });
check('mysqldump 模式', /mysqldump/.test(dump.sql), 'no mysqldump');
check('mysqldump 有库名', /test_db t_order/.test(dump.sql), 'no db');

/* ---------- 8. 清理 ---------- */
const clean1 = sqlgen.genCleanup({
  database: 'test_db',
  tables: [{ name: 't_order', mode: 'delete', where: "create_time < '2026-01-01'" }]
});
check('带条件 DELETE 成功', clean1.ok === true, clean1.message);
check('DELETE 有 WHERE', /DELETE FROM `t_order` WHERE create_time/.test(clean1.sql), 'no WHERE');
check('有外键关闭', /SET FOREIGN_KEY_CHECKS = 0;/.test(clean1.sql), 'no FK off');

// TRUNCATE 未确认 → 拒绝
const clean2 = sqlgen.genCleanup({ database: 'test_db', tables: [{ name: 't_order', mode: 'truncate' }] });
check('TRUNCATE 未确认被拒', clean2.ok === false, clean2.ok);
check('拒绝理由提到整表清空', /整表清空/.test(clean2.message), clean2.message);

// TRUNCATE 已确认 → 通过
const clean3 = sqlgen.genCleanup({ database: 'test_db', tables: [{ name: 't_order', mode: 'truncate' }], confirm: true });
check('TRUNCATE 已确认通过', clean3.ok === true, clean3.message);
check('有 TRUNCATE 语句', /TRUNCATE TABLE `t_order`;/.test(clean3.sql), 'no TRUNCATE');

// DELETE 无 WHERE 未确认 → 拒绝
const clean4 = sqlgen.genCleanup({ database: 'test_db', tables: [{ name: 't_order', mode: 'delete', where: '' }] });
check('无条件 DELETE 未确认被拒', clean4.ok === false, clean4.ok);

/* ---------- 9. 还原 ---------- */
const restore = sqlgen.genRestore({
  database: 'test_db',
  pairs: [{ table: 't_order', backup: 'bak_t_order_20261124_113000', mode: 'truncate-insert' }]
});
check('还原生成成功', restore.ok === true, restore.message);
check('还原先 TRUNCATE', /TRUNCATE TABLE `t_order`;/.test(restore.sql), 'no truncate');
check('还原有 INSERT', /INSERT INTO `t_order` SELECT \* FROM `bak_t_order_/.test(restore.sql), 'no insert');

/* ---------- 10. 安全校验（防 SQL 注入）---------- */
check('非法库名被拒', sqlgen.genSnapshot({ database: 'db; DROP TABLE x', tables: ['t'] }).ok === false);
check('非法表名被拒', sqlgen.genSnapshot({ database: 'db', tables: ['t; DROP TABLE x'] }).ok === false);
check('safeIdent 过滤特殊字符', sqlgen.safeIdent('t_order;DROP') === '', sqlgen.safeIdent('t_order;DROP'));
check('safeIdent 正常表名通过', sqlgen.safeIdent('t_order') === 't_order', sqlgen.safeIdent('t_order'));
check('safeIdent 数字开头被拒', sqlgen.safeIdent('1table') === '', sqlgen.safeIdent('1table'));

/* ---------- 11. 备份表列表 ---------- */
const list = sqlgen.listBackupTables(['t_order', 'bak_t_order_20261124_113000', 'bak_t_user_20261123_090000']);
check('识别出 2 个备份表', list.length === 2, list.length);
check('解析出原表名', list[0].table === 't_order', list[0].table);
check('解析出时间', list[0].stamp === '2026-11-24 11:30:00', list[0].stamp);

/* ---------- 12. IPC 已注册 ---------- */
const mainSrc = require('./_electron-src.cjs').readElectronSource();
check('有 jmxgen:preview', /handle\('jmxgen:preview'/.test(mainSrc), 'no preview');
check('有 jmxgen:save', /handle\('jmxgen:save'/.test(mainSrc), 'no save');
check('有 sqlgen:snapshot', /handle\('sqlgen:snapshot'/.test(mainSrc), 'no snapshot');
check('有 sqlgen:cleanup', /handle\('sqlgen:cleanup'/.test(mainSrc), 'no cleanup');
check('有 sqlgen:restore', /handle\('sqlgen:restore'/.test(mainSrc), 'no restore');

const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
check('preload 有 jmxgenPreview', /jmxgenPreview:/.test(preloadSrc), 'no preview');
check('preload 有 sqlgenSnapshot', /sqlgenSnapshot:/.test(preloadSrc), 'no snapshot');

/* ---------- 13. 前端 + 侧栏 ---------- */
const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'ScriptGenPage.tsx'), 'utf8');
check('页面有 jmx Tab', /tab === 'jmx'/.test(pageSrc), 'no jmx tab');
check('页面有 sql Tab', /tab === 'sql'/.test(pageSrc), 'no sql tab');
check('页面有危险操作确认', /confirmClear/.test(pageSrc), 'no confirm');
check('页面有快照/清理/还原', /snapshot/.test(pageSrc) && /cleanup/.test(pageSrc) && /restore/.test(pageSrc), 'missing mode');

const collections = require('../shared/collections.js');
check('TOOLS 有脚本生成', collections.TOOLS.some((t) => t.key === 'scriptgen'), collections.TOOLS.map((t) => t.key));
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');

/* ============================================================
 * App.tsx 落点检查（评审 §4.6 S4）
 *
 * 旧断言：/route\.key === 'scriptgen'/ —— 守的约定是「侧栏点『脚本生成』，
 * 主内容区真的渲染出页面」，不是「源码里必须写这个表达式」。
 * 改造后路由是「判别联合 + 一处 switch + toolPages 映射表 + <PageMissing> 兜底」，
 * 同一个 key 现在落在两处：TOOL_KEYS 里声明它是工具页、toolPages 里给出组件。
 * 所以这里按「key → 落点」去读；以后再换渲染结构，只要这条约定还在，断言就还站得住。
 * 反过来，**不能**为了让断言变绿去把 switch 改回三元表达式 —— 那是把改造退回去。
 * ============================================================ */

/** 从 head 之后第一个括号开始、括号配平的那一段（跳过字符串与注释）；用来读映射表 / 数组 */
function balancedBlock(src, head) {
  const at = src.indexOf(head);
  if (at < 0) return '';
  const rel = src.slice(at).search(/[[{]/);
  if (rel < 0) return '';
  const start = at + rel;
  const stack = [];
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') {
          i++;
          continue;
        }
        if (src[i] === ch) break;
      }
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch === '[' ? ']' : '}');
      continue;
    }
    if (ch === ']' || ch === '}') {
      stack.pop();
      if (!stack.length) return src.slice(start, i + 1);
    }
  }
  return '';
}

/**
 * 工具页落点：TOOL_KEYS 里有这个 key **且** toolPages 里有 `key: () => <页面/>`。
 * 缺任何一半，运行期都会走到 <PageMissing>（评审 §3.6 A7 要挡的正是「点了空白」）。
 */
function appToolPageLanded(src, key) {
  const keys = balancedBlock(src, 'const TOOL_KEYS');
  const pages = balancedBlock(src, 'const toolPages');
  const inKeys = new RegExp("'" + key + "'").test(keys);
  const inPages = new RegExp('(^|[\\s{,])' + key + '\\s*:\\s*\\(\\s*\\)\\s*=>').test(pages);
  return !!(keys && pages && inKeys && inPages);
}

check('App 有 scriptgen 落点（TOOL_KEYS + toolPages）', appToolPageLanded(appSrc, 'scriptgen'), { toolKeys: !!balancedBlock(appSrc, 'const TOOL_KEYS'), toolPages: !!balancedBlock(appSrc, 'const toolPages') });

/* ============================================================
 * 六、并发场景 / 集合点 / CSV 路径（v0.76.3）
 * ============================================================ */

const presets = require('../shared/jmxPresets.js');
const jmxCsv = require('../shared/jmxCsv.js');

/* ---------- 1. 集合点校验 ---------- */
const syncOff = presets.checkSync({ syncEnabled: false, syncGroupSize: 500, threads: 10 });
check('集合点：没启用就不提示', syncOff.length === 0, syncOff);

const syncOver = presets.checkSync({ syncEnabled: true, syncGroupSize: 500, threads: 100, syncTimeout: 0 });
check('集合点：人数 > 线程数 报 error', syncOver.length === 1 && syncOver[0].level === 'error', syncOver);
check(
  '集合点：人数 > 线程数 且超时 0 要说「卡住不结束」',
  /卡住不结束/.test(syncOver[0].text) && /无限等/.test(syncOver[0].text),
  syncOver[0].text
);

const syncOverTimeout = presets.checkSync({ syncEnabled: true, syncGroupSize: 500, threads: 100, syncTimeout: 3000 });
check(
  '集合点：超时非 0 时不说「卡住」（到点会放行）',
  !/卡住不结束/.test(syncOverTimeout[0].text),
  syncOverTimeout[0].text
);

const syncUnder = presets.checkSync({ syncEnabled: true, syncGroupSize: 300, threads: 500 });
check(
  '集合点：人数 < 线程数 报 warn 并算出波数',
  syncUnder.length === 1 && syncUnder[0].level === 'warn' && /分成 2 波/.test(syncUnder[0].text),
  syncUnder[0].text
);
check('集合点：人数刚好等于线程数不提示', presets.checkSync({ syncEnabled: true, syncGroupSize: 500, threads: 500 }).length === 0);

const syncZero = presets.checkSync({ syncEnabled: true, syncGroupSize: 0, threads: 500 });
check('集合点：人数 0 报 error', syncZero.length === 1 && syncZero[0].level === 'error', syncZero);

/* ---------- 2. 场景预设 ---------- */
const st = presets.applyScenario('steady', { threads: 500, loops: 5 });
check('场景 steady：Ramp-Up 按每秒 50 算', st.threads === 500 && st.rampUp === 10, st);
check('场景 steady：不用集合点、按循环跑', st.syncEnabled === false && st.duration === 0, st);

const fl = presets.applyScenario('flash', { threads: 500 });
check('场景 flash：Ramp-Up 归 0 + 开集合点', fl.rampUp === 0 && fl.syncEnabled === true, fl);
check('场景 flash：集合人数 = 线程数、超时 0', fl.syncGroupSize === 500 && fl.syncTimeout === 0, fl);
check('场景 flash：只跑一圈', fl.loops === 1, fl);

const sk = presets.applyScenario('soak', { threads: 200, loops: 3 });
check('场景 soak：持续 300 秒、不用集合点', sk.duration === 300 && sk.syncEnabled === false, sk);

check('场景 custom：返回 null（不动表单）', presets.applyScenario('custom', {}) === null);
check('场景 未知 key：返回 null', presets.applyScenario('nope', {}) === null);

/* 预设返回的是完整表单值：少一个字段就会让上一个场景的值残留下来 */
const FULL_KEYS = ['threads', 'rampUp', 'loops', 'duration', 'syncEnabled', 'syncGroupSize', 'syncTimeout'];
for (const s of presets.SCENARIOS) {
  const v = presets.applyScenario(s.key, { threads: 100, loops: 2 });
  const missing = FULL_KEYS.filter((k) => !(k in v));
  check('场景 ' + s.key + '：返回完整表单值（不残留）', missing.length === 0, missing);
}

/* ---------- 3. 生成器输出集合点 ---------- */
const genSync = generateJmx({
  apis,
  name: '秒杀计划',
  threads: 500,
  rampUp: 0,
  loops: 1,
  syncTimer: { groupSize: 500, timeout: 0 }
});
check('jmx 带集合点元件', /<SynchronizingTimer /.test(genSync.xml), 'no SynchronizingTimer');
check('jmx 集合点 testname 是中文名称', /testname="集合点（同步定时器）"/.test(genSync.xml));
check('jmx 集合点写 groupSize', /<stringProp name="groupSize">500<\/stringProp>/.test(genSync.xml));
check('jmx 集合点写 timeoutInMs（JMeter 真实属性名）', /<stringProp name="timeoutInMs">0<\/stringProp>/.test(genSync.xml));
check('jmx 集合点紧跟 hashTree', /<\/SynchronizingTimer>\s*\n\s*<hashTree\/>/.test(genSync.xml));

const genNoSync = generateJmx({ apis, name: '无集合点', threads: 10, rampUp: 1, loops: 1 });
check('没用集合点就不生成元件', !/SynchronizingTimer/.test(genNoSync.xml));
check('没用集合点就没有警告', (genNoSync.warnings || []).length === 0, genNoSync.warnings);

const genSyncBad = generateJmx({ apis, name: '凑不满', threads: 100, rampUp: 0, loops: 1, syncTimer: { groupSize: 500, timeout: 0 } });
check('生成器把「凑不满」写进 warnings', (genSyncBad.warnings || []).some((w) => /凑不满/.test(w)), genSyncBad.warnings);

/* 自己生成的必须能自己解析回来（结构合法性的唯一标准） */
const parsedSync = parseJmx(genSync.xml, 'C:/tmp/秒杀计划.jmx');
const syncFound = (parsedSync.syncTimers || [])[0] || {};
check('集合点能被自己的解析器读回', !parsedSync.parseError && parsedSync.syncTimers.length === 1, parsedSync.parseError);
check('读回的集合人数正确', String(syncFound.groupSize) === '500', syncFound);
check('读回的超时正确（读 timeoutInMs 而不是 timeout）', String(syncFound.timeout) === '0', syncFound);

/* ---------- 4. CSV 路径规划 ---------- */
const pRelative = jmxCsv.planCsvPath('data.csv', 'D:\\proj');
check('CSV：裸文件名 → relative', pRelative.kind === 'relative' && pRelative.fileName === 'data.csv', pRelative);

const pSame = jmxCsv.planCsvPath('D:\\proj\\data.csv', 'D:\\proj\\');
check('CSV：和 jmx 同目录 → 只写文件名', pSame.kind === 'same-dir' && pSame.fileName === 'data.csv', pSame);

const pOther = jmxCsv.planCsvPath('D:\\other\\data.csv', 'D:\\proj');
check('CSV：在别处 → copy 并给出目标路径', pOther.kind === 'copy' && pOther.copyTo === 'D:\\proj\\data.csv', pOther);
check('CSV：copy 要带一句人话警告', !!pOther.warning && /复制/.test(pOther.warning), pOther.warning);

const pUnc = jmxCsv.planCsvPath('\\\\srv\\share\\a.csv', 'D:\\proj');
check('CSV：UNC 路径也认作绝对路径', pUnc.kind === 'copy' && pUnc.fileName === 'a.csv', pUnc);

check('CSV：空名字 → none', jmxCsv.planCsvPath('', 'D:\\proj').kind === 'none');
check('CSV：斜杠混写也认作同一目录', jmxCsv.planCsvPath('D:/proj/data.csv', 'D:\\proj').kind === 'same-dir');
check('CSV：大小写不同也算同一目录（Windows）', jmxCsv.planCsvPath('D:\\PROJ\\data.csv', 'd:\\proj').kind === 'same-dir');

/* 生成器用 csvDir 把绝对路径改成文件名 */
const genCsvAbs = generateJmx({
  apis,
  name: '带CSV',
  threads: 10,
  rampUp: 1,
  loops: 1,
  csv: { fileName: 'D:\\other\\phone.csv', variableNames: 'mobile', ignoreFirstLine: true },
  csvDir: 'D:\\proj'
});
check('生成器：CSV 绝对路径改写成文件名', /<stringProp name="filename">phone\.csv<\/stringProp>/.test(genCsvAbs.xml), 'still absolute');
check('生成器：CSV 被搬走时给警告', (genCsvAbs.warnings || []).some((w) => /复制/.test(w)), genCsvAbs.warnings);

const genCsvNoDir = generateJmx({
  apis,
  name: '带CSV-无目录',
  threads: 10,
  rampUp: 1,
  loops: 1,
  csv: { fileName: 'D:\\other\\phone.csv', variableNames: 'mobile' }
});
check('生成器：不知道目录时原样写绝对路径', /phone\.csv/.test(genCsvNoDir.xml));
check('生成器：知道不知道目录都不改变 CSV 元件存在', /<CSVDataSet /.test(genCsvNoDir.xml));

/* ---------- 5. 表头读取 ---------- */
const hdr = jmxCsv.readHeaderNames('\uFEFFmobile,password\r\n13800138000,123456');
check('表头：剥掉 BOM', hdr[0] === 'mobile', hdr);
check('表头：按逗号切并去空白', hdr.length === 2 && hdr[1] === 'password', hdr);
check('表头：带引号的列名去引号', jmxCsv.readHeaderNames('"userName","mobile"')[0] === 'userName');
check('表头：空文件返回空数组', jmxCsv.readHeaderNames('').length === 0);

/* ---------- 6. 接线（源码契约） ---------- */
const dataToolSrc = fs.readFileSync(path.join(__dirname, '../src/pages/DataTool.tsx'), 'utf8');
const scriptGenSrc = fs.readFileSync(path.join(__dirname, '../src/pages/ScriptGenPage.tsx'), 'utf8');
const appSrc2 = fs.readFileSync(path.join(__dirname, '../src/App.tsx'), 'utf8');
const ipcJmxSrc = fs.readFileSync(path.join(__dirname, '../electron/ipc/ipc-jmx.js'), 'utf8');
const ipcRecSrc = fs.readFileSync(path.join(__dirname, '../electron/ipc/ipc-records.js'), 'utf8');

check('「测试数据」有「用作压测参数」按钮', /用作压测参数/.test(dataToolSrc));
/**
 * 路由是判别联合（`{ type: 'tool', key }`），不是字符串。
 * 曾经写成 `onNavigate('scriptgen')` —— 类型检查放过了（页面 props 当时是 `(route: string) => void`），
 * 运行期 `route.type` 是 undefined，直接落到 PageMissing。
 * 这条断言钉死形状：改动后必须是 `onNavigate({ type: 'tool', key: 'scriptgen' })`。
 */
check(
  '「测试数据」点击后写交接并跳转（路由是 {type,key} 对象，不是裸字符串）',
  /setCsvHandoff\(/.test(dataToolSrc) && /onNavigate\(\{\s*type:\s*'tool',\s*key:\s*'scriptgen'\s*\}\)/.test(dataToolSrc)
);
check('「测试数据」的 onNavigate 用 OnNavigate 类型（不再自造 string 签名）', /onNavigate\?:\s*OnNavigate/.test(dataToolSrc) && /import type \{ OnNavigate \} from '\.\.\/route'/.test(dataToolSrc));
check('「测试数据」的表头来自后端回包（不再重读文件）', /headers:\s*Array\.isArray\(res\.headers\)/.test(dataToolSrc));
check('App 给 DataTool 传了 onNavigate', /<DataTool\s+onNavigate=/.test(appSrc2));
check('mock 的 jmxgenPreview 也返回 warnings（预览模式也能看到警告）', /warnings:\s*issues\.map/.test(fs.readFileSync(path.join(__dirname, '../src/mockApi.ts'), 'utf8')));
check('「脚本生成」消费 CSV 交接', /takeCsvHandoff\(\)/.test(scriptGenSrc));
check('「脚本生成」交接时勾上「忽略首行」', /setCsvIgnoreFirst\(true\)/.test(scriptGenSrc));
check('「脚本生成」有场景预设入口', /SCENARIOS\.map/.test(scriptGenSrc) && /pickScenario\(/.test(scriptGenSrc));
check('「脚本生成」集合点即时校验（和生成器同一个函数）', /checkSync\(\{\s*syncEnabled/.test(scriptGenSrc));
check('「脚本生成」把 syncTimer 传给生成通道', /syncTimer:\s*buildSync\(\)/.test(scriptGenSrc));
check('「脚本生成」显示生成器回来的 warnings', /setGenWarnings\(Array\.isArray\(res\.warnings\)/.test(scriptGenSrc));
/**
 * 同一条警告不该并排出现两次。
 * 集合点凑不满在字段旁已经是红字，生成器又把同一句话写进 warnings —— 两处一模一样的字
 * 会让人以为是两个问题。所以渲染前按文本做一次去重（就近那条留着）。
 */
check(
  '「脚本生成」渲染 warnings 前按文本去重（不和就近提示重复）',
  /const shownWarnings = useMemo\(/.test(scriptGenSrc) &&
    /genWarnings\.filter\(\(w\) => !syncIssues\.some\(\(i\) => i\.text === w\)\)/.test(scriptGenSrc) &&
    /shownWarnings\.length/.test(scriptGenSrc)
);
check('ipc-jmx 保存时复制 CSV 到脚本目录', /fs\.copyFileSync\(csvPlan\.copyFrom, csvPlan\.copyTo\)/.test(ipcJmxSrc));
check('ipc-jmx 保存结果回报 csvCopiedTo', /csvCopiedTo:/.test(ipcJmxSrc));
check('ipc-jmx 预览也传 csvDir（预览与保存一致）', /csvDir:\s*String\(payload\.dir/.test(ipcJmxSrc));
/**
 * 「先定目录、再生成」的顺序是这次修的核心：反过来的话，只能把 CSV 绝对路径写进 jmx
 * （因为生成时还不知道脚本会存到哪），换台机器就 FileNotFoundException。
 * 顺序回归不会报错、只会让路径悄悄变回绝对路径，所以用源码顺序钉住。
 */
const saveIdx = ipcJmxSrc.indexOf("handle('jmxgen:save'");
const dialogIdx = ipcJmxSrc.indexOf('showOpenDialog', saveIdx);
const genIdx = ipcJmxSrc.indexOf('generateJmx(', saveIdx);
const copyIdx = ipcJmxSrc.indexOf('copyFileSync', saveIdx);
check(
  'ipc-jmx 保存顺序：先定目录 → 再生成 → 再复制 CSV',
  saveIdx > 0 && dialogIdx > saveIdx && genIdx > dialogIdx && copyIdx > genIdx,
  { saveIdx, dialogIdx, genIdx, copyIdx }
);
check('data:genFile 回包带上表头', /^\s*headers$/m.test(ipcRecSrc) && /^\s*format,$/m.test(ipcRecSrc));

const failed = results.filter((r) => !r.ok);
console.log('===== 脚本生成测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);