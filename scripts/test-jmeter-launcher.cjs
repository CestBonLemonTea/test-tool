/**
 * 启动 JMeter 的那条路（v0.78.1）：GUI 用 jmeterw.cmd 不弹控制台 + jmeter.log 判活。
 *
 * 为什么值得单开一个套件：
 *  1. 这处改动换的是「真正被 spawn 的脚本」——错了不会报错，只会**安静地启动另一个东西**，
 *     或者更糟：在 detached 形态下把启动变成抽奖（实测 windowsHide:true 只有 1/3 成功）。
 *  2. 有一条负面结论必须钉死：**黑框不该靠 windowsHide 解决**。半年后有人看到
 *     `windowsHide: false` 会觉得是漏写，顺手改成 true —— 那不是优化，是把启动率从 3/3 打到 1/3。
 *  3. jmeterw 用 `start` 把 javaw 甩出去，cmd 立刻退出。它只适用于 GUI；
 *     拿去跑 CLI 压测（-n -t）输出会全丢。注释里留了提醒，这里也验一下还在。
 *  4. 判成功不能只看 'spawn' 事件 —— 那只证明 cmd 被拉起来了。jmeterw 下 java 崩了
 *     连个窗口都不给看，所以必须以 bin\jmeter.log 被重写为准（v0.78.1 补的）。
 *
 * 真机行为见 _scratch/2026-12-08/probe-jmeter-hide*.cjs（3 轮 × 4 种组合 + 枚举窗口）
 * 与 probe-lead-launch.cjs（开关开/关各一轮，7/7 命中）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sharedHelpers = require(path.join(ROOT, 'electron', 'shared-helpers.js'));
const SRC = fs.readFileSync(path.join(ROOT, 'electron', 'shared-helpers.js'), 'utf8');
const IPC_SETTINGS = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-settings.js'), 'utf8');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
const ENV_CARD = fs.readFileSync(path.join(ROOT, 'src', 'components', 'EnvCard.tsx'), 'utf8');
const MOCK_SRC = fs.readFileSync(path.join(ROOT, 'src', 'mockApi.ts'), 'utf8');
const JMX_PAGE = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'JmxPage.tsx'), 'utf8');
const JMX_HANDOFF = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ScriptTemplatesDrawer.tsx'), 'utf8');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-jmeter-launcher-'));
const noSave = () => {};

/** 造一个假的 JMeter bin 目录（只放启动脚本，不启动任何东西） */
function makeBin(name, withWrapper) {
  const dir = path.join(tmp, name, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const bat = path.join(dir, 'jmeter.bat');
  const wra = path.join(dir, 'jmeterw.cmd');
  fs.writeFileSync(bat, '@echo off\r\n', 'utf8');
  if (withWrapper) fs.writeFileSync(wra, '@echo off\r\n', 'utf8');
  return { dir, bat, wra };
}

async function main() {
  /**
   * waitJmeterLog 内部的轮询定时器是 unref 的（生产上是对的：主程序要退出时不该被它拖着）。
   * 副作用是测试里 `await waitJmeterLog(...)` 时事件循环空了、Node 会**静默退出**（exit 0 且什么都不打印）。
   * 所以这里放一个 ref 的定时器把事件循环撑住，跑完再清掉。
   */
  const keeper = setInterval(() => {}, 200);

  /* ---------- 1. 挑启动器：三件事，各一条 ---------- */
  const full = makeBin('full', true);
  const bare = makeBin('bare', false);

  {
    const r = sharedHelpers.resolveJmeterLauncher(full.bat, {});
    check('有 jmeterw.cmd + 没设过开关 → 用它（默认开）', r.exec === full.wra && r.quiet === true, r);
  }
  {
    // undefined 必须按「开」算：老用户的配置里根本没有这个键
    const r = sharedHelpers.resolveJmeterLauncher(full.bat, { jmeterHideConsole: undefined });
    check('老配置（没有这个键）也按开处理', r.exec === full.wra && r.quiet === true, r);
  }
  {
    const r = sharedHelpers.resolveJmeterLauncher(full.bat, { jmeterHideConsole: false });
    check('明确关掉 → 回 jmeter.bat，quiet=false', r.exec === full.bat && r.quiet === false, r);
  }
  {
    const r = sharedHelpers.resolveJmeterLauncher(bare.bat, {});
    check('老版本 JMeter 没有 jmeterw.cmd → 老实回退，不报错', r.exec === bare.bat && r.quiet === false, r);
  }
  {
    // 用户要是本来就把 jmeterPath 指到 jmeterw.cmd 上，别拼出个 jmeterw\jmeterw.cmd
    const r = sharedHelpers.resolveJmeterLauncher(full.wra, {});
    check('设置里本来就指向 jmeterw.cmd → 不会二次拼接', r.exec === full.wra && r.quiet === true, r);
  }
  check('非 Windows 不走这条（源码里有平台判断）', /process\.platform !== 'win32'/.test(SRC), 'platform guard missing');

  /* ---------- 2. prepareLaunch：改的是「真正执行什么」 ---------- */
  const jmxDir = path.join(tmp, 'plans');
  fs.mkdirSync(jmxDir, { recursive: true });
  const jmx = path.join(jmxDir, '测试计划.jmx');
  fs.writeFileSync(jmx, '<?xml version="1.0"?>\n', 'utf8');

  {
    const settings = { jmeterPath: full.bat };
    const plan = sharedHelpers.prepareLaunch(settings, noSave, jmx);
    check('prepareLaunch 成功', plan.ok === true, plan);
    if (plan.ok) {
      check('执行的是 jmeterw.cmd', /jmeterw\.cmd$/i.test(plan.bat), plan.bat);
      check('回执里 jmeter 仍是设置里那个 jmeter.bat（界面/版本/报错按它说）', plan.jmeter === full.bat, plan.jmeter);
      check('quiet 标记 = true', plan.quiet === true, plan.quiet);
      check('参数还是 -t + 脚本（jmeterw 会原样转发，真机验过）', plan.args.length === 2 && plan.args[0] === '-t' && plan.args[1] === jmx, plan.args);
      check('工作目录 = bin（jmx 里的相对路径照旧按它算）', plan.cwd === full.dir, plan.cwd);
      check('展示用 command 指向真正执行的脚本', plan.command.indexOf('jmeterw.cmd') >= 0 && plan.command.indexOf('测试计划.jmx') >= 0, plan.command);
    }
  }
  {
    const settings = { jmeterPath: full.bat, jmeterHideConsole: false };
    const plan = sharedHelpers.prepareLaunch(settings, noSave, jmx);
    check('关掉开关后执行的是 jmeter.bat', plan.ok && /jmeter\.bat$/i.test(plan.bat), plan.ok ? plan.bat : plan);
    check('关掉后 quiet = false', plan.ok && plan.quiet === false, plan.ok ? plan.quiet : plan);
    check('关掉后 command 里不再有 jmeterw', plan.ok && plan.command.indexOf('jmeterw') < 0, plan.ok ? plan.command : plan);
  }
  {
    const settings = { jmeterPath: bare.bat };
    const plan = sharedHelpers.prepareLaunch(settings, noSave, '');
    check('回退路径也照常启动（不带脚本）', plan.ok && /jmeter\.bat$/i.test(plan.bat) && plan.args.length === 0, plan);
    check('回退时 jmeter 与 bat 是同一个文件', plan.ok && plan.jmeter === plan.bat, plan.ok ? [plan.jmeter, plan.bat] : plan);
  }

  /* ---------- 3. 换脚本不等于绕过注入防线 ----------
   *
   * `path.join(dirname, 'jmeterw.cmd')` 不会清洗目录名里的字符。
   * Windows 文件名允许 `& `，所以「设置里那个 bat 能过校验」不代表衍生的那个也能。
   */
  {
    const evil = path.join(tmp, 'a & b', 'bin');
    fs.mkdirSync(evil, { recursive: true });
    fs.writeFileSync(path.join(evil, 'jmeter.bat'), '@echo off\r\n', 'utf8');
    fs.writeFileSync(path.join(evil, 'jmeterw.cmd'), '@echo off\r\n', 'utf8');
    const p1 = sharedHelpers.prepareLaunch({ jmeterPath: path.join(evil, 'jmeter.bat') }, noSave, jmx);
    check('目录名带 & 的启动脚本被拒（开关开着）', p1.ok === false && p1.code === 'BAD_PATH', p1);
    const p2 = sharedHelpers.prepareLaunch({ jmeterPath: path.join(evil, 'jmeter.bat'), jmeterHideConsole: false }, noSave, jmx);
    check('目录名带 & 的启动脚本被拒（开关关着，行为不变）', p2.ok === false && p2.code === 'BAD_PATH', p2);
  }
  {
    const p = sharedHelpers.prepareLaunch({ jmeterPath: full.bat }, noSave, path.join(jmxDir, '不存在.jmx'));
    check('脚本不存在 → JMX_NOT_FOUND（不是拿 jmeterw 掩盖掉）', p.ok === false && p.code === 'JMX_NOT_FOUND', p);
  }
  {
    // 本机会自动探测到 JMeter（JMETER_HOME / PATH / 常见安装位置），所以「找不到」这条
    // 在这里造不出来 —— 只验「换启动器不会把入参校验的顺序搞乱」：
    // 脚本路径非法必须先报 BAD_PATH，不能被 JMETER_NOT_FOUND 盖掉。
    const p = sharedHelpers.prepareLaunch({ jmeterPath: '' }, noSave, jmx + '|calc');
    check('开关不影响入参校验顺序（非法脚本路径先被拒）', p.ok === false && p.code === 'BAD_PATH', p);
  }

  /* ---------- 4. 负面结论必须钉死：别用 windowsHide 去藏黑框 ---------- */
  check(
    'spawnJmeter 的 windowsHide 仍然是 false（改成 true 会让启动变成 1/3）',
    /windowsHide:\s*false/.test(SRC),
    '实测 detached + windowsHide:true 只有 1/3 能起来；黑框要靠 jmeterw.cmd 解决，不是靠这个参数'
  );
  check(
    '注释里留着「CLI 压测不能用 jmeterw」的提醒',
    /-n -t/.test(SRC) && /jmeterw/.test(SRC),
    '半年后有人会把 jmeterw 接到 CLI 压测上，输出会全丢'
  );
  check(
    '同步/异步两条启动回执共用 launchOk（口径不许分叉）',
    (SRC.match(/(?:return|done\()\s*launchOk\(plan\)/g) || []).length === 2,
    'two return shapes diverge'
  );
  check(
    '回执带 launcher + quiet（排查时能看出这次到底用了哪个启动器）',
    /launcher:\s*plan\.bat/.test(SRC) && /quiet:\s*!!plan\.quiet/.test(SRC),
    'no launcher field in the reply'
  );

  /* ---------- 5. 设置项本身：默认值 / 布尔收口 / 界面 ---------- */
  {
    const pub = sharedHelpers.publicSettings({});
    check('publicSettings 默认 jmeterHideConsole = true', pub.jmeterHideConsole === true, pub.jmeterHideConsole);
    const pub2 = sharedHelpers.publicSettings({ jmeterHideConsole: false });
    check('publicSettings 关掉后 = false', pub2.jmeterHideConsole === false, pub2.jmeterHideConsole);
  }
  /* v0.95.0：默认值和白名单搬到了 shared/settings-schema.js，
     原来这两条 grep 的是 main.js 的 DEFAULT_SETTINGS 和 ipc-settings.js 的 allowed 数组。
     改成断言 schema 里的对应条目（比 grep 强：直接看这张表登记了什么）。 */
  const settingsSchema = require(path.join(ROOT, 'shared', 'settings-schema.js'));
  check('schema 的默认设置里有这个键（true）', settingsSchema.DEFAULTS.jmeterHideConsole === true, settingsSchema.DEFAULTS.jmeterHideConsole);
  check('settings:set 白名单收了这个键', settingsSchema.ALLOWED_KEYS.indexOf('jmeterHideConsole') >= 0, 'not in allowed list');
  check(
    'settings:set 把它收成真布尔（备份里可能是字符串 "false"）',
    /patch\.jmeterHideConsole !== 'false'/.test(IPC_SETTINGS),
    'string "false" is truthy -> 用户明明关了却还在用 jmeterw'
  );
  check('设置页有开关（同 JMeter 那一行）', /jmeterHideConsole/.test(ENV_CARD) && /<Switch/.test(ENV_CARD), 'switch not rendered');
  check('开关有无障碍名（读屏读不到 Tooltip）', /aria-label="启动 JMeter 界面时隐藏控制台窗口"/.test(ENV_CARD), 'no aria-label');
  /*
   * v0.99.0：mockApi 的默认值从 schema 的 DEFAULTS 派生，源码里不再有
   * `jmeterHideConsole: true` 这行字面量。改成断言**真实派生值**：
   * 真跑一遍 mockApi，看它给预览用的默认值到底是不是「开」。
   */
  {
    const mockSettingsJm = require('./lib/mock-settings.cjs').loadMockSettings();
    const schemaJm = require('../shared/settings-schema.js');
    check('mock 能被真实加载（esbuild 打包 + 假 window）', mockSettingsJm.ok, mockSettingsJm.error);
    check(
      '预览 mock 里也有这个键且默认开（= schema.DEFAULTS，mock 与真机一致）',
      mockSettingsJm.ok && mockSettingsJm.defaults.jmeterHideConsole === true &&
        mockSettingsJm.defaults.jmeterHideConsole === schemaJm.DEFAULTS.jmeterHideConsole,
      mockSettingsJm.ok ? mockSettingsJm.defaults.jmeterHideConsole : mockSettingsJm.error
    );
  }
  /**
   * 踩坑 #100：mock 的 init 回执是一份**手抄的白名单**，加新键总会漏。
   * 漏了的表现是「开关点下去、后端存了、界面不动」—— 界面读的是 init 回执，
   * 里面没有这个键 → undefined → `!== false` → 又显示成开。（这次就是这么踩到的）
   */
  check(
    'mock 的 init 回执里透传了这个键（不然开关点了不动）',
    /settings\.jmeterHideConsole/.test(MOCK_SRC),
    'init whitelist missed the new key -> switch looks stuck'
  );

  /* ---------- 6. 判活：bin\jmeter.log 有没有被重写 ----------
   *
   * spawn 事件只能证明「cmd 被拉起来了」，证明不了 JMeter 跑起来了。
   * jmeterw 上尤其致命：start + javaw，cmd 立刻退出、报错连窗口都不给看。
   */
  const liveBin = makeBin('live', true);
  const logFile = path.join(liveBin.dir, 'jmeter.log');
  {
    check('没有 jmeter.log 时 mtime 取 0（不抛）', sharedHelpers.jmeterLogMtimeOf(liveBin.bat) === 0, sharedHelpers.jmeterLogMtimeOf(liveBin.bat));
    fs.writeFileSync(logFile, 'JMeter startup\n', 'utf8');
    const t = sharedHelpers.jmeterLogMtimeOf(liveBin.bat);
    check('有 jmeter.log 时能读到 mtime', t > 0, t);
    check('日志跟启动脚本同目录（jmeterw 也算 bin 里）', sharedHelpers.jmeterLogMtimeOf(liveBin.wra) === t, 'log path derived from the launcher dir');
  }

  /* 6.1 文件一直不动 → 超时返回 false（这条就是「没起来」） */
  const still = sharedHelpers.jmeterLogMtimeOf(liveBin.bat);
  const dead = await sharedHelpers.waitJmeterLog(liveBin.bat, still, 300);
  check('日志一直不更新 → 判「没起来」', dead === false, dead);

  /* 6.2 文件被重写 → true（正常机器 1~2 秒就写完，轮询会立刻返回） */
  const before = sharedHelpers.jmeterLogMtimeOf(liveBin.bat);
  setTimeout(() => fs.utimesSync(logFile, new Date(), new Date(before + 5000)), 60);
  const alive = await sharedHelpers.waitJmeterLog(liveBin.bat, before, 3000);
  check('日志被重写 → 判「起来了」', alive === true, alive);

  /* 6.3 基线 0（一开始没有日志文件）、后来出现 → 也算起来了 */
  const fresh = makeBin('fresh', false);
  const fp = path.join(fresh.dir, 'jmeter.log');
  setTimeout(() => fs.writeFileSync(fp, 'created\n', 'utf8'), 60);
  const appeared = await sharedHelpers.waitJmeterLog(fresh.bat, 0, 3000);
  check('基线没有日志、后来出现 → 判「起来了」', appeared === true, appeared);

  /* 6.4 失败回执：code、日志路径、以及 jmeterw 下的「关掉开关看黑框」提示 */
  const planQuiet = { bat: liveBin.wra, jmeter: liveBin.bat, quiet: true, command: '"x"' };
  const rq = sharedHelpers.jmeterNotReadyResult(planQuiet, 8000);
  check('失败回执 code = JMETER_NOT_READY', rq.ok === false && rq.code === 'JMETER_NOT_READY', rq);
  check('失败回执说清了要去看哪个日志', /jmeter\.log/.test(rq.message) && rq.message.indexOf(liveBin.dir) >= 0, rq.message);
  check(
    'jmeterw 启动失败时提示「关掉不弹控制台再试一次」',
    rq.message.indexOf('不弹控制台') >= 0,
    'javaw 的报错没有窗口可看，这条提示是唯一的出路'
  );
  const planPlain = { bat: liveBin.bat, jmeter: liveBin.bat, quiet: false, command: '"x"' };
  const rp = sharedHelpers.jmeterNotReadyResult(planPlain, 8000);
  check('普通 jmeter.bat 失败时不塞那条提示（黑框里本来就看得见）', rp.message.indexOf('不弹控制台') < 0, rp.message);
  check('失败回执带 launcher（排查时知道这次用的哪个脚本）', rq.launcher === liveBin.wra, rq.launcher);

  /* 6.5 接线方向：基线在 spawn 之前取、spawn 之后走 judge 而不是直接报成功 */
  const iBase = SRC.indexOf('const baseLog = jmeterLogMtimeOf(plan.bat)');
  // 同步版 launchJmeter 里也有一模一样的 `child = spawnJmeter(plan)`，从异步函数开头往后找
  const iSpawn = SRC.indexOf('child = spawnJmeter(plan)', SRC.indexOf('function launchJmeterAsync'));
  check('日志基线在 spawn 之前取（否则拿到的是新进程写过的）', iBase > 0 && iSpawn > iBase, { iBase, iSpawn });
  check(
    "spawn 事件之后走判活，不再直接报成功",
    /child\.once\('spawn',[\s\S]{0,400}?judge\(\)/.test(SRC) && !/child\.once\('spawn'[\s\S]{0,300}?done\(launchOk/.test(SRC),
    'spawn 事件里直接报成功 = 回到「拉起就算成功」'
  );
  check(
    '等不到 spawn 事件也不报成功（改成用日志判活）',
    /等不到 spawn 事件，改用 jmeter\.log 判活/.test(SRC),
    'old behaviour: no spawn event -> assume success'
  );
  check('判活有超时上限（8 秒），不会一直挂着', /JMETER_READY_TIMEOUT_MS = 8000/.test(SRC), 'no deadline');

  /* ---------- 7. 前端认得这两个东西 ---------- */
  check('压力脚本页对 JMETER_NOT_READY 有单独文案', /JMETER_NOT_READY/.test(JMX_PAGE), 'user would wait for a window that never opens');
  check('脚本抽屉把后端 message 透出来了（判活失败要能看见原因）', /res\.message/.test(JMX_HANDOFF), 'drawer swallows the reason');

  clearInterval(keeper);
}

main()
  .catch((e) => {
    console.error('TEST CRASH', e);
    results.push({ name: 'SUITE CRASH', ok: false, extra: String((e && e.message) || e) });
  })
  .then(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    let pass = 0;
    for (const r of results) {
      if (r.ok) pass++;
      console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '   -> ' + r.extra));
    }
    console.log('');
    console.log('  ' + pass + '/' + results.length + ' passed');
    // 只用 exitCode，不 process.exit()：stdout 是管道时同步 exit 会把还没刷出去的
    // 输出（就是上面这几行）截掉，run-unit 拿不到 "N/M passed" 就会判这条套件「零断言」。
    process.exitCode = pass === results.length && results.length > 0 ? 0 : 1;
  });
