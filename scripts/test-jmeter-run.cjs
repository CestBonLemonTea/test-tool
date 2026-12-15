/**
 * 命令行压测（v0.80.0）：在平台里点一下就跑。
 *
 * 为什么值得单开一个套件：
 *  1. 这条路的失败方式全是「安静地成功」——用 jmeterw.cmd 会 `start` 掉 java 立刻返回 0；
 *     目录已存在时 `-o` 直接报错；cmd 被杀而 java 还在压。这些都不会自己冒出来喊。
 *  2. 真正被 spawn 的是 `cmd.exe /d /s /c "<一串引号>"`，中文路径 + 空格只要少一层引号就废，
 *     而这种错只会在用户机器上出现。
 *  3. 事件形状（runId / phase / exit）是前端面板的唯一依据，错了面板就永远转圈。
 *
 * 不真跑 JMeter：压测要数据、要几分钟，这里用假的 spawnRun 走完整流程，
 * 只对「真正会执行的命令行」做一次真进程验证（假 .bat，立刻退出）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });

const jr = require(path.join(ROOT, 'electron', 'jmeter-run.js'));
const { buildCmdExeInvocation } = require(path.join(ROOT, 'shared', 'shell-safety.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-jmeter-run-'));

/* ========================================================================== *
 * 工具：造一套「假世界」——真实文件系统，但不启动任何 JMeter
 * ========================================================================== */
function makeWorld(name) {
  const base = path.join(tmp, name);
  const jmxDir = path.join(base, '脚本');
  const reportRoot = path.join(base, '结果');
  fs.mkdirSync(jmxDir, { recursive: true });
  fs.mkdirSync(reportRoot, { recursive: true });
  const jmxFile = path.join(jmxDir, '登录压测.jmx');
  fs.writeFileSync(jmxFile, '<jmx/>', 'utf8');
  const bat = path.join(base, 'bin', 'jmeter.bat');
  fs.mkdirSync(path.dirname(bat), { recursive: true });
  fs.writeFileSync(bat, '@echo off\r\n', 'utf8');
  return { jmxFile, reportRoot, bat };
}

/** 造一个只记录事件的假运行器（spawnRun / cancelRun / parseReportDir 全注入） */
function makeFakeRunner(opts) {
  const o = opts || {};
  const events = [];
  const calls = { spawn: [], cancel: [], parse: [] };
  const runner = jr.createRunner({
    send: (channel, payload) => events.push({ channel, payload }),
    spawnRun: (cue) => {
      calls.spawn.push(cue);
      return 'inner-1';
    },
    cancelRun: (id) => calls.cancel.push(id),
    parseReportDir: (dir) => {
      calls.parse.push(dir);
      if (o.parseThrows) throw new Error('统计文件坏了');
      return { samples: 120, fails: 6, errRate: 5, tps: 12 };
    },
    now: () => 1700000000000,
    rand: () => 0.5,
    // 心跳定时器换成 no-op：测试里不该有真的 1 秒定时器在跑
    setInterval: () => null,
    clearInterval: () => {}
  });
  return { runner, events, calls };
}

async function main() {
  /* ======================================================================== *
   * 0. 模块形状：常量被谁引用、名字对不对
   * ======================================================================== */
  check(
    '导出 start/cancel 所需的全部纯函数',
    ['buildRunDir', 'buildRunCommand', 'checkEnvironment', 'checkReportRoot', 'createRunner', 'keepTail', 'createJtlWatcher', 'previewInvocation', 'stampOf', 'tailOf', 'jmxBaseName'].every(
      (k) => typeof jr[k] === 'function'
    ),
    Object.keys(jr)
  );
  check('超时上限是 30 分钟', jr.RUN_TIMEOUT_MS === 30 * 60 * 1000, jr.RUN_TIMEOUT_MS);
  check('心跳 1 秒一次', jr.HEARTBEAT_MS === 1000, jr.HEARTBEAT_MS);
  check(
    '阶段常量含 prepare/running/reporting/done 且含 failed/canceled',
    ['prepare', 'running', 'reporting', 'done', 'failed', 'canceled'].every((p) => jr.PHASES.indexOf(p) >= 0),
    jr.PHASES
  );

  /* ======================================================================== *
   * 1. 目录名：结构、去扩展名、唯一性
   * ======================================================================== */
  {
    const s = jr.stampOf(new Date(2026, 0, 2, 3, 4, 5).getTime());
    check('时间戳是 yyyyMMdd-HHmmss', s === '20260102-030405', s);
  }
  {
    const seen = new Set();
    for (let i = 0; i < 200; i += 1) seen.add(jr.tailOf());
    const first = [...seen][0] || '';
    check('随机尾巴 4 位', first.length === 4, first);
    check('随机尾巴避开易混字符 l/o/0/1', [...seen].every((t) => !/[lo01]/.test(t)), [...seen].slice(0, 5));
    check('随机尾巴有足够的取值空间（200 次不重样）', seen.size > 180, seen.size);
  }
  {
    check('jmxBaseName 去掉 .jmx 扩展名', jr.jmxBaseName('C:\\a\\登录压测.jmx') === '登录压测', jr.jmxBaseName('C:\\a\\登录压测.jmx'));
    check('jmxBaseName 大小写不敏感', jr.jmxBaseName('x\\Login.JMX') === 'Login', jr.jmxBaseName('x\\Login.JMX'));
    check('jmxBaseName 收掉 Windows 非法字符', jr.jmxBaseName('a\\b<c>d|e?.jmx') === 'b_c_d_e_', jr.jmxBaseName('a\\b<c>d|e?.jmx'));
    check('jmxBaseName 去掉结尾空格和点', jr.jmxBaseName('a\\名字 . .jmx') === '名字', JSON.stringify(jr.jmxBaseName('a\\名字 . .jmx')));
    check('jmxBaseName 空名字退回 jmx', jr.jmxBaseName('a\\...jmx') === 'jmx', jr.jmxBaseName('a\\...jmx'));
  }
  {
    const r = jr.buildRunDir({
      reportDir: 'D:\\结果根',
      jmxFile: 'D:\\脚本\\登录.jmx',
      now: new Date(2026, 0, 2, 3, 4, 5).getTime(),
      rand: () => 0
    });
    check('目录 = <根>\\<脚本名>-<时间戳>-<4位>（直接建在报告根下）', r.ok && r.dir === path.join('D:\\结果根', '登录-20260102-030405-' + r.tail), r);
    check(
      '输出目录只有一层：压测报告页的扫描（jtl.js scanReportRoot）只认一层子目录',
      r.ok && path.dirname(r.dir) === 'D:\\结果根',
      r.dir
    );
    check('目录名尾巴是 4 位', r.ok && /-\w{4}$/.test(r.dir) && r.tail.length === 4, r.dir);
    check(
      'jtl/log/html 都落在这个目录里',
      r.ok && r.jtlPath === path.join(r.dir, 'result.jtl') && r.logPath === path.join(r.dir, 'jmeter-run.log') && r.htmlDir === path.join(r.dir, 'html-report'),
      r
    );
  }
  {
    // 撞名一次：第一次判存在 → 换尾巴再来
    const seenDirs = [];
    const fakeFs = {
      existsSync: (p) => {
        seenDirs.push(p);
        return seenDirs.length < 2;
      }
    };
    const r = jr.buildRunDir({ reportDir: 'R', jmxFile: 'a.jmx', fs: fakeFs, rand: () => 0.5 });
    check('目录已存在时换一个名字重试', r.ok && seenDirs.length === 2, { tries: seenDirs.length, r });
  }
  {
    // 一直撞名：试满 MAX_DIR_ATTEMPTS 次就拒绝（不覆盖已有结果）
    let tries = 0;
    const fakeFs = {
      existsSync: () => {
        tries += 1;
        return true;
      }
    };
    const r = jr.buildRunDir({ reportDir: 'R', jmxFile: 'a.jmx', fs: fakeFs, rand: () => 0.5 });
    check('连续撞名 MAX_DIR_ATTEMPTS 次后拒绝（不往已有结果的目录里塞）', !r.ok && r.code === 'DIR_EXISTS', r);
    check('拒绝时尝试次数 == MAX_DIR_ATTEMPTS', tries === jr.MAX_DIR_ATTEMPTS, { tries, max: jr.MAX_DIR_ATTEMPTS });
  }
  {
    const r = jr.buildRunDir({ reportDir: '  ', jmxFile: 'a.jmx' });
    check('结果根为空 → NO_REPORT_DIR（不猜默认值）', r.code === 'NO_REPORT_DIR', r);
  }

  /* ======================================================================== *
   * 2. 命令拼装：必须 jmeter.bat、五个参数齐全、引号正确、cwd 是 jmx 目录
   * ======================================================================== */
  const cnRoot = 'D:\\压测 结果';
  const cnJmx = 'D:\\AI 脚本\\登录 压测.jmx';
  const cnBat = 'D:\\jmeter 5.4\\bin\\jmeter.bat';
  {
    const paths = jr.buildRunDir({ reportDir: cnRoot, jmxFile: cnJmx, now: 1700000000000, rand: () => 0.3 });
    check('buildRunDir 对中文+空格路径不报错', paths.ok, paths);
    const cmd = jr.buildRunCommand({ jmeterPath: cnBat, jmxFile: cnJmx, paths });
    check('可执行文件就是 jmeter.bat', /jmeter\.bat$/i.test(cmd.cmd), cmd.cmd);
    check('绝不用 jmeterw.cmd（它会 start 掉 java、丢掉输出）', !/jmeterw/i.test(cmd.cmd), cmd.cmd);
    check(
      '参数齐全且顺序是 -n -t <jmx> -l <jtl> -j <log> -o <html>',
      cmd.args.join(' ') === ['-n', '-t', cnJmx, '-l', paths.jtlPath, '-j', paths.logPath, '-o', paths.htmlDir].join(' ') && cmd.args.length === 9,
      cmd.args
    );
    check('带 -n（非 GUI 模式）', cmd.args.indexOf('-n') >= 0, cmd.args);
    check('cwd 是 jmx 所在目录（CSV 相对路径按它解析）', cmd.cwd === path.dirname(cnJmx), cmd.cwd);
    check('jtl 路径就是 -l 参数、html 就是 -o 参数（没有第三套路径）', cmd.paths.jtlPath === cmd.args[4] && cmd.paths.htmlDir === cmd.args[8], cmd.args);

    const inv = jr.previewInvocation(cmd);
    const line = inv.args[inv.args.length - 1] || '';
    check('走 cmd.exe /d /s /c 封装，不是直接 spawn .bat', /\/d$/i.test(inv.args[0]) && /\/s$/i.test(inv.args[1]) && /\/c$/i.test(inv.args[2]), inv.args);
    check('外层整串再包一层引号（cmd /s 的规矩）', line.charAt(0) === '"' && line.charAt(line.length - 1) === '"', line);
    check('含空格的 jmeter 路径被引号包住', line.indexOf('"' + cnBat + '"') >= 0, line);
    check('含中文+空格的 jmx 路径被引号包住', line.indexOf('"' + cnJmx + '"') >= 0, line);
    check('含中文+空格的 -l 目标被引号包住', line.indexOf('"' + paths.jtlPath + '"') >= 0, line);
    check('windowsVerbatimArguments 打开（引号由我们自己负责）', inv.windowsVerbatimArguments === true, inv);
    check('cmd 走 ComSpec（找不到就退回 cmd.exe）', /cmd(\.exe)?$/i.test(inv.file), inv.file);
  }
  {
    // 真进程：假 .bat 把参数原样 echo 出来，验证 cmd.exe 那一层没把参数吃掉/截断
    const bin = path.join(tmp, 'bin 空格');
    fs.mkdirSync(bin, { recursive: true });
    const bat = path.join(bin, 'jmeter.bat');
    fs.writeFileSync(bat, '@echo off\r\necho ARGS:%*\r\n', 'utf8');
    const paths = jr.buildRunDir({ reportDir: path.join(tmp, '结果 根'), jmxFile: cnJmx, now: 1700000000000, rand: () => 0.4 });
    const cmd = jr.buildRunCommand({ jmeterPath: bat, jmxFile: cnJmx, paths });
    const inv = buildCmdExeInvocation(cmd.cmd, cmd.args);
    const out = await new Promise((resolve) => {
      let buf = '';
      const ch = spawn(inv.file, inv.args, { windowsVerbatimArguments: true, windowsHide: true });
      ch.stdout.on('data', (d) => (buf += d.toString('latin1')));
      ch.on('exit', (code) => resolve({ code, buf }));
      ch.on('error', (e) => resolve({ code: -1, buf: String((e && e.message) || e) }));
    });
    check('真 spawn 假 jmeter.bat 能跑通（cmd.exe 那层没炸）', out.code === 0, out);
    check('参数没被 cmd 吃掉：-n/-t/-l/-j/-o 都到了脚本里', /-n/.test(out.buf) && /-t/.test(out.buf) && /-l/.test(out.buf) && /-j/.test(out.buf) && /-o/.test(out.buf), out.buf.slice(0, 200));
    check('out 目录里的 result.jtl 名字完整传到了脚本（没被空格截断）', /result\.jtl/.test(out.buf) && /html-report/.test(out.buf), out.buf.slice(0, 300));
  }

  /* ======================================================================== *
   * 3. 环境检查：宁可报错，不许假成功
   * ======================================================================== */
  {
    check('空路径 → NO_JMETER', jr.checkEnvironment({ jmeterPath: '' }).code === 'NO_JMETER');
    check('不存在 → NO_JMETER_FILE', jr.checkEnvironment({ jmeterPath: path.join(tmp, 'nope', 'jmeter.bat') }).code === 'NO_JMETER_FILE');
    const w = jr.checkEnvironment({ jmeterPath: 'C:\\apache-jmeter\\bin\\jmeterw.cmd' });
    check('jmeterw.cmd 被明确拒绝（BAD_JMETER）', !w.ok && w.code === 'BAD_JMETER', w);
    check('拒绝 jmeterw 时告诉用户换成 jmeter.bat', /jmeter\.bat/.test(w.message), w.message);
    const sh = jr.checkEnvironment({ jmeterPath: 'C:\\x\\jmeter.sh' });
    check('非 .bat 后缀 → BAD_JMETER', !sh.ok && sh.code === 'BAD_JMETER', sh);
    const dirAsBat = path.join(tmp, 'dirbat');
    fs.mkdirSync(path.join(dirAsBat, 'jmeter.bat'), { recursive: true });
    const d = jr.checkEnvironment({ jmeterPath: path.join(dirAsBat, 'jmeter.bat') });
    check('同名目录不算文件 → BAD_JMETER', !d.ok && d.code === 'BAD_JMETER', d);
    const good = path.join(tmp, 'jmeter 5.4', 'bin', 'jmeter.bat');
    fs.mkdirSync(path.dirname(good), { recursive: true });
    fs.writeFileSync(good, '@echo off\r\n', 'utf8');
    const g = jr.checkEnvironment({ jmeterPath: good });
    check('正常的 jmeter.bat 通过检查且路径原样返回', g.ok && g.bat === good, g);
  }

  /* ======================================================================== *
   * 4. 报告根：空要报错；不存在要能建；已存在照用
   * ======================================================================== */
  {
    check('结果根为空 → NO_REPORT_DIR 且提示去设置', jr.checkReportRoot({ reportDir: '' }).code === 'NO_REPORT_DIR');
    const missing = path.join(tmp, 'auto', 'root');
    const r = jr.checkReportRoot({ reportDir: missing });
    check('结果根不存在 → 自动建出来', r.ok && r.created === true && fs.existsSync(missing), r);
    const again = jr.checkReportRoot({ reportDir: missing });
    check('已存在 → created:false（不重复建）', again.ok && again.created === false, again);
  }

  /* ======================================================================== *
   * 5. result.jtl 行数观察器：面板「已执行 N 次采样」靠它
   * ======================================================================== */
  {
    const jtlPath = path.join(tmp, 'watch', 'result.jtl');
    fs.mkdirSync(path.dirname(jtlPath), { recursive: true });
    const w = jr.createJtlWatcher({ jtlPath });
    check('jtl 还不存在时 tick 不抛、返回 0', w.tick().lines === 0, w.tick());
    fs.writeFileSync(jtlPath, 'a\nb\nc\n', 'utf8');
    const t1 = w.tick();
    check('写 3 行 → 报 3 行', t1.lines === 3, t1);
    check('同时报字节数（面板顺带显示）', t1.bytes === 6, t1);
    fs.appendFileSync(jtlPath, 'd\ne\n', 'utf8');
    const t2 = w.tick();
    check('追加 2 行 → 累积 5 行（增量读，不整读）', t2.lines === 5, t2);
    check('再 tick 一次没有新增 → 行数不变', w.tick().lines === 5, w.tick());
  }

  /* ======================================================================== *
   * 6. stderr 尾巴：退出码非 0 时要能看见最后那几行
   * ======================================================================== */
  {
    check('短文本不截断', jr.keepTail('', 'hello') === 'hello', jr.keepTail('', 'hello'));
    const long = 'x'.repeat(3000);
    check('超长只留尾巴（长度=上限）', jr.keepTail('', long, 100).length === 100, jr.keepTail('', long, 100).length);
    check('留下的是最后一段，不是开头', jr.keepTail('', 'abc' + 'y'.repeat(500), 10) === 'yyyyyyyyyy', jr.keepTail('', 'abc' + 'y'.repeat(500), 10));
  }

  /* ======================================================================== *
   * 6b. P2-3：压测日志落盘脱敏 + 可不落盘
   *
   * 原缺陷：jmeter-run.js 的 buildRunDir 起了 `jmeter-stdout.log` 的名字、exit 事件也报了路径，
   * 但**从来没有人写它**（全仓搜不到落盘代码）—— 所以「JMeter 日志含请求/响应/断言原文」
   * 这件事实际落在 JMeter 自己的 `jmeter-run.log`（`-j` 参数，由 JMeter 写，我们管不到内容）上。
   * 现在补的这条：我们自己那份 stdout/stderr 镜像日志，落盘前一律过 maskText，
   * 并给一个「整份不落盘」的开关（persistLog:false）。
   * ======================================================================== */
  {
    /* 6b.1 纯函数：脱敏器本身 */
    check(
      'P2-3：scrubLogText 把手机号打成 ***',
      jr.scrubLogText('resp phone 13812345678\n') === 'resp phone ***\n',
      jr.scrubLogText('resp phone 13812345678\n')
    );
    check(
      'P2-3：scrubLogText 把 sk- 密钥打成 ***',
      jr.scrubLogText('header token sk-abcdefghijklmnop1234\n') === 'header token ***\n',
      jr.scrubLogText('header token sk-abcdefghijklmnop1234\n')
    );
    check(
      'P2-3：scrubLogText 把 URL 主机换成 host-N（协议/路径保留）',
      /^https:\/\/host-\d+\/api\/refund\n$/.test(jr.scrubLogText('https://api.example.com/api/refund\n')),
      jr.scrubLogText('https://api.example.com/api/refund\n')
    );
    check('P2-3：scrubLogText 对空/非串不炸', jr.scrubLogText('') === '' && jr.scrubLogText(null) === '', 'bad');

    /* 6b.2 落盘器：写进去的是脱敏后的内容 */
    const d = path.join(tmp, 'logscrub');
    fs.mkdirSync(d, { recursive: true });
    const f1 = path.join(d, 'stdout1.log');
    const lg = jr.createStdoutLog({ filePath: f1 });
    lg.write('Authorization: Basic dXNlcjpwYXNz\n');
    lg.write('resp phone 13812345678 token sk-abcdefghijklmnop1234\n');
    lg.close();
    const text1 = fs.readFileSync(f1, 'utf8');
    check('P2-3：落盘的 stdout 镜像里手机号已打码', /phone \*\*\*/.test(text1), text1.slice(0, 120));
    check('P2-3：落盘的 stdout 镜像里 sk- 串已打码', /token \*\*\*/.test(text1), text1.slice(0, 120));
    check('P2-3：落盘的 stdout 镜像里原始值搜不到', text1.indexOf('13812345678') < 0 && text1.indexOf('sk-abcdefghijklmnop1234') < 0, text1);

    /* 6b.3 跨块：半个 token 在上一块，落盘前要先攒齐（否则脱不掉） */
    const f2 = path.join(d, 'stdout2.log');
    const lg2 = jr.createStdoutLog({ filePath: f2 });
    lg2.write('phone 1381234');
    lg2.write('5678 end\n');
    lg2.close();
    check(
      'P2-3：跨块的手机号也打掉了（先按行攒齐再脱敏）',
      fs.readFileSync(f2, 'utf8') === 'phone *** end\n',
      JSON.stringify(fs.readFileSync(f2, 'utf8'))
    );

    /* 6b.4 不落盘：persistLog:false → 连文件都不建，回执里也没路径 */
    const w = makeWorld('flow-nopersist');
    const { runner, events, calls } = makeFakeRunner();
    const r = runner.start({
      jmxFile: w.jmxFile,
      settings: { jmeterPath: w.bat, reportDir: w.reportRoot },
      persistLog: false
    });
    check('P2-3：persistLog:false 时 start 回执里 stdout 路径是空串', r.ok && r.paths && r.paths.stdout === '', r && r.paths);
    const cue = calls.spawn[0];
    cue.onData({ stream: 'stdout', text: 'resp phone 13812345678\n' });
    cue.onExit({ code: 0, signal: null });
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('P2-3：persistLog:false 时 exit 事件里 stdoutLog 是空串（不是路径）', exit && exit.payload.stdoutLog === '', exit && exit.payload.stdoutLog);
    check(
      'P2-3：persistLog:false 时输出目录里没有 jmeter-stdout.log',
      !fs.existsSync(path.join(exit.payload.dir, 'jmeter-stdout.log')),
      fs.existsSync(exit.payload.dir) ? fs.readdirSync(exit.payload.dir) : '(no dir)'
    );
  }

  /* ======================================================================== *
   * 7. 完整流程（假 spawnRun）：事件形状、解析、取消、超时、忙
   * ======================================================================== */
  {
    const w = makeWorld('flow-ok');
    const { runner, events, calls } = makeFakeRunner();
    const r = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    check('start 返回 runId + 目录 + 三份产物路径', r.ok && !!r.runId && !!r.dir && !!r.paths.jtl && !!r.paths.log && !!r.paths.html, r);
    check('输出目录真的被建出来了', fs.existsSync(r.dir), r.dir);
    check('一次只跑一个：start 之后 active() 非空', !!runner.active(), runner.active());

    const cue = calls.spawn[0] || {};
    check('spawn 拿到 cmd=jmeter.bat', /jmeter\.bat$/i.test(cue.cmd || ''), cue.cmd);
    check('spawn 拿到 cwd=jmx 目录', cue.cwd === path.dirname(w.jmxFile), cue.cwd);
    check('spawn 带上超时上限（runner 自己也会兜一层）', cue.timeout === jr.RUN_TIMEOUT_MS, cue.timeout);
    check('spawn 之前就发了 prepare 阶段', events.some((e) => e.channel === 'jmx:run-phase' && e.payload.phase === 'prepare'), events.map((e) => e.channel));

    cue.onData({ stream: 'stdout', text: 'summary = 120' });
    cue.onData({ stream: 'stderr', text: 'WARN xyz' });
    cue.onExit({ code: 0, signal: null });

    const out = events.filter((e) => e.channel === 'jmx:run-output');
    check('stdout 被翻成 jmx:run-output 事件', out.length === 2 && out[0].payload.stream === 'stdout', out.length);
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('退出后发了 jmx:run-exit', !!exit, events.map((e) => e.channel));
    check('exit.ok = true（退出码 0 + 解析到报告）', exit && exit.payload.ok === true, exit && exit.payload);
    check('exit.phase = done', exit && exit.payload.phase === 'done', exit && exit.payload.phase);
    check('exit 带回样本数/错误率/报告对象', exit && exit.payload.samples === 120 && exit.payload.report && exit.payload.report.errRate === 5, exit && exit.payload.samples);
    check('parseReportDir 收到的是本次输出目录', calls.parse.length === 1 && calls.parse[0] === r.dir, calls.parse);
    check('exit 给了 HTML 报告入口（打开 HTML 报告按钮用）', exit && /index\.html$/.test(exit.payload.htmlIndex || ''), exit && exit.payload.htmlIndex);
    check(
      '退出前先发 reporting 阶段（十几秒那段别让人以为卡死）',
      events.some((e) => e.channel === 'jmx:run-phase' && e.payload.phase === 'reporting'),
      events.filter((e) => e.channel === 'jmx:run-phase').map((e) => e.payload.phase)
    );
    const ids = new Set(events.map((e) => e.payload.runId));
    check('所有事件的 runId 一致（前端靠它认自己那一次）', ids.size === 1 && ids.has(r.runId), [...ids]);
    check('跑完之后 active() 归空', runner.active() === null, runner.active());
    check('同一次运行只发一个 exit 事件', events.filter((e) => e.channel === 'jmx:run-exit').length === 1, events.length);
  }
  {
    // 退出码非 0：要带 stderr 尾巴、不许说成功
    const w = makeWorld('flow-fail');
    const { runner, events, calls } = makeFakeRunner();
    const r = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    const cue = calls.spawn[0];
    cue.onData({ stream: 'stderr', text: 'java.lang.RuntimeException: 打不开 jmx\n' });
    cue.onExit({ code: 1, signal: null });
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('退出码非 0 → ok:false', exit && exit.payload.ok === false, exit && exit.payload);
    check('message 里带退出码（不许笼统说失败）', exit && /退出码 1/.test(exit.payload.message), exit && exit.payload.message);
    check('回执带 stderr 尾巴', exit && /RuntimeException/.test(exit.payload.stderrTail || ''), exit && exit.payload.stderrTail);
    check('没解析报告（跑挂了就别拿旧结果充数）', calls.parse.length === 0, calls.parse);
    check('runId 与 start 返回的一致', exit && exit.payload.runId === r.runId, exit && exit.payload.runId);
  }
  {
    // 解析失败：跑是跑完了，但报告没解析出来 → 也不许说成功
    const w = makeWorld('flow-parse-bad');
    const { runner, events, calls } = makeFakeRunner({ parseThrows: true });
    runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    calls.spawn[0].onExit({ code: 0, signal: null });
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('报告解析抛错 → ok:false', exit && exit.payload.ok === false, exit && exit.payload);
    check('parseError 带出原因', exit && /统计文件坏了/.test(exit.payload.parseError || ''), exit && exit.payload.parseError);
    check('message 说清是「跑完了但报告解析失败」', exit && /报告解析失败/.test(exit.payload.message), exit && exit.payload.message);
  }
  {
    // 取消：杀树 + 补发 exit(canceled)
    const w = makeWorld('flow-cancel');
    const { runner, events, calls } = makeFakeRunner();
    const r = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    const c = runner.cancel(r.runId);
    check('cancel 返回 ok', c && c.ok === true, c);
    check('cancel 调用了 runner.cancel(innerId)（taskkill /T /F 在 runner 里）', calls.cancel.length === 1 && calls.cancel[0] === 'inner-1', calls.cancel);
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('runner.cancel 不回调 onExit，所以自己补发 exit', !!exit, events.map((e) => e.channel));
    check('补发的 exit 带 canceled:true', exit && exit.payload.canceled === true, exit && exit.payload);
    check('取消后 phase=canceled、ok=false', exit && exit.payload.phase === 'canceled' && exit.payload.ok === false, exit && exit.payload);
    check('取消后 active() 归空（可以再跑下一次）', runner.active() === null, runner.active());
    check('取消后再取消一次 → NOT_RUNNING', runner.cancel(r.runId).code === 'NOT_RUNNING', runner.cancel(r.runId));
  }
  {
    // 超时：runner 报 timedOut → 明确说「超时中止」
    const w = makeWorld('flow-timeout');
    const { runner, events, calls } = makeFakeRunner();
    runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot }, timeoutMs: 5000 });
    calls.spawn[0].onExit({ code: null, timedOut: true });
    const exit = events.filter((e) => e.channel === 'jmx:run-exit')[0];
    check('超时 → ok:false', exit && exit.payload.ok === false, exit && exit.payload);
    check('超时文案写明「超时中止」', exit && /超时中止/.test(exit.payload.message), exit && exit.payload.message);
    check('超时回执带 timedOut:true', exit && exit.payload.timedOut === true, exit && exit.payload.timedOut);
  }
  {
    // 忙：第二次 start 必须被拒（两份压测同时跑会把结果目录搞乱）
    const w = makeWorld('flow-busy');
    const { runner } = makeFakeRunner();
    runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    const second = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: w.reportRoot } });
    check('第二次 start → BUSY', second.code === 'BUSY', second);
    runner.cancel('');
  }
  {
    // 入口检查：jmx 不存在 / jmeter 没配 / 结果根没配
    const w = makeWorld('flow-guards');
    const { runner } = makeFakeRunner();
    check('jmx 路径为空 → NO_JMX', runner.start({ jmxFile: '', settings: { jmeterPath: w.bat, reportDir: w.reportRoot } }).code === 'NO_JMX');
    check('jmx 文件不存在 → NO_JMX', runner.start({ jmxFile: path.join(tmp, 'no.jmx'), settings: { jmeterPath: w.bat, reportDir: w.reportRoot } }).code === 'NO_JMX');
    const noJm = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: '', reportDir: w.reportRoot } });
    check('jmeter 没配 → NO_JMETER', noJm.code === 'NO_JMETER', noJm);
    const noRoot = runner.start({ jmxFile: w.jmxFile, settings: { jmeterPath: w.bat, reportDir: '' } });
    check('结果根没配 → NO_REPORT_DIR', noRoot.code === 'NO_REPORT_DIR', noRoot);
    check('被拒的 start 不会留下 active', runner.active() === null, runner.active());
  }

  /* ======================================================================== *
   * 8. 接线：IPC 通道、白名单、preload、前端入口
   * ======================================================================== */
  const IPC_JMX = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'ipc-jmx.js'), 'utf8');
  const IPC_GUARD = fs.readFileSync(path.join(ROOT, 'electron', 'ipc-guard.js'), 'utf8');
  const PRELOAD = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  const JMX_PAGE = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'JmxPage.tsx'), 'utf8');
  const MOCK = fs.readFileSync(path.join(ROOT, 'src', 'mockApi.ts'), 'utf8');

  check('ipc-jmx 注册 jmx:run', /handle\('jmx:run'/.test(IPC_JMX), 'no jmx:run handler');
  check('ipc-jmx 注册 jmx:runCancel', /handle\('jmx:runCancel'/.test(IPC_JMX), 'no jmx:runCancel handler');
  check('jmx:run 的入参先过 assertPathIn（会被 jmeter.bat 当脚本执行）', /handle\('jmx:run'[\s\S]{0,300}?assertPathIn\(/.test(IPC_JMX), 'jmx:run 没有路径校验');
  check('jmx:run 在白名单 PATH_PARAM_CHANNELS 里登记', /channel:\s*'jmx:run'/.test(IPC_GUARD), 'not registered in PATH_PARAM_CHANNELS');
  check('白名单登记的是 file 参数 + assertPathIn', /channel:\s*'jmx:run',\s*param:\s*'file',\s*guard:\s*'assertPathIn'/.test(IPC_GUARD), 'wrong guard entry');
  check('preload 暴露 jmxRun / jmxRunCancel', /jmxRun:\s*\(/.test(PRELOAD) && /jmxRunCancel:\s*\(/.test(PRELOAD), 'preload missing');
  check(
    'preload 暴露 output / phase / exit 三个订阅且返回退订函数',
    ['onJmxRunOutput', 'onJmxRunPhase', 'onJmxRunExit'].every((n) => new RegExp(n + ':\\s*\\(cb').test(PRELOAD)) && /removeListener/.test(PRELOAD),
    'preload subscribe shape'
  );
  check(
    'mockApi 补齐 jmxRun 一族（否则浏览器预览里按钮点了没反应）',
    ['jmxRun', 'jmxRunCancel', 'onJmxRunOutput', 'onJmxRunPhase', 'onJmxRunExit'].every((n) => MOCK.indexOf(n + ':') >= 0),
    'mockApi missing'
  );
  check('JmxPage 有「运行」入口并调用 api.jmxRun', /api\.jmxRun\(/.test(JMX_PAGE), 'no run entry');
  check('JmxPage 订阅了三个事件（否则面板永远不更新）', ['onJmxRunOutput', 'onJmxRunPhase', 'onJmxRunExit'].every((n) => JMX_PAGE.indexOf(n) >= 0), 'missing subscription');
  check('JmxPage 用 tip 的 showTip/updateTip/dismissTip 做进度（不自造提示条）', /from '\.\.\/tip'/.test(JMX_PAGE) && /updateTip\(JMX_RUN_TIP_ID/.test(JMX_PAGE), 'tip not wired');
  check('JmxPage 的进度条 id 是固定的（同一次运行反复 update 同一条）', /JMX_RUN_TIP_ID\s*=\s*'jmeter-run'/.test(JMX_PAGE), 'tip id not constant');
  check('JmxPage 提供取消按钮与「打开结果目录」', /cancelRun/.test(JMX_PAGE) && /打开结果目录/.test(JMX_PAGE), 'panel actions missing');
  check('前端/主进程都没有硬编码这台机器的结果根（换机不能废）', !/AI_Workspace\\\\jmx/i.test(JMX_PAGE) && !/AI_Workspace\\\\jmx/i.test(IPC_JMX), 'hardcoded local path found');
  check('样式写在全局 styles.css（独立 css 打包后没人引用）', /jmx-run-panel/.test(fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8')), 'styles not in styles.css');
  check(
    '完成/失败只提示一次：不再额外 toast 同一句话（提示条和 antd message 会并排打架）',
    !/toast\(`压测完成：/.test(JMX_PAGE) && !/toast\(msg, 'error'\)/.test(JMX_PAGE),
    'duplicated completion toast'
  );

  /* ---- 跟「压测报告」页的对接：跑完的目录必须能被 scanReportRoot 认出来 ---- */
  {
    const jtl = require(path.join(ROOT, 'electron', 'jtl.js'));
    const root = path.join(tmp, 'TestResult');
    const runDir = path.join(root, '登录-20260102-030405-abcd');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'result.jtl'),
      'timeStamp,elapsed,label,responseCode,success\n1600000000000,100,登录,200,true\n1600000000100,120,登录,200,true\n',
      'utf8'
    );
    const scanned = jtl.scanReportRoot(root);
    const hit = scanned.reports.find((r) => r.name === '登录-20260102-030405-abcd');
    check('跑完的目录直接躺在报告根下 → 压测报告页扫得到（不再套一层脚本名）', !!hit, 'reports=' + scanned.reports.map((r) => r.name).join(',') + ' errors=' + JSON.stringify(scanned.errors));
    check('扫出来的能解析出样本数', !!hit && hit.samples === 2, hit && hit.samples);
    check(
      '同一个 jtl 只列一次（根目录不会再借子目录的 jtl 冒充一条跑批）',
      scanned.reports.filter((r) => r.files && /result\.jtl$/i.test(r.files.jtl || '')).length === 1,
      'reports=' + scanned.reports.map((r) => r.name).join(',')
    );
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ========================================================================== *
 * 汇总
 * ========================================================================== */
main()
  .catch((e) => {
    console.error('TEST CRASH', e);
    results.push({ name: 'SUITE CRASH', ok: false, extra: String((e && e.message) || e) });
  })
  .then(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {
      /* 清理失败不影响结论 */
    }
    let pass = 0;
    for (const r of results) {
      if (r.ok) pass++;
      console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '   -> ' + r.extra));
    }
    console.log('');
    console.log('  ' + pass + '/' + results.length + ' passed');
    // 用 exitCode 而不是 process.exit()：stdout 是管道时同步退出会截掉上面的汇总行
    process.exitCode = pass === results.length && results.length > 0 ? 0 : 1;
  });
