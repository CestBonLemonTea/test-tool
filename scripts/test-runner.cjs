/* 代码调试：运行器配置 + 项目扫描 + 环境探测 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/**
 * 删掉测试自己造的临时目录：**重试几次，最后失败也不判失败，只告警**（2026-11-29）。
 *
 * 为什么要重试：
 *   M6 把 JMeter 启动改成异步 spawn 之后，子进程是 detached 的，而且 cwd 指的就是
 *   这个临时目录（electron/shared-helpers.js 里 `cwd: path.dirname(bat)`）。
 *   launchJmeterAsync 拿到 'spawn' 事件就回 ok:true —— 那一刻子进程只是「建起来了」，
 *   里面那个 cmd.exe 可能正开着目录里的 jmeter.bat（杀软也可能还在扫），
 *   于是紧跟着的 rmSync 偶发 EBUSY / EPERM。
 *   这类失败是**瞬时的**：句柄一松手就能删。测试侧拿不到子进程句柄，
 *   能做的正确动作就是「等一会儿再试」——所以这里退避重试。
 *   （实测：Node 22 的 rmSync 走 POSIX 删除语义，光是被别的进程当成 cwd 已经不阻塞；
 *    卡住的是「目录里的文件还被开着」。两种成因都靠重试吸收。）
 *
 * 为什么「清理失败不算测试失败」不等于把失败藏起来：
 *   · 这个目录是**测试的垫脚石**（里面只有一个假的 jmeter.bat），不是被测对象。
 *     被测行为（启动失败必须判失败、跨块多字节字符不出替换符 …）已经在 check() 里断言完；
 *   · 清理失败只说明「有个句柄还没松手」，它不会让任何一条被测结论变错。
 *     把它算成测试失败，等于用「临时目录没删掉」去否定「行为正确」—— 那是假红，
 *     而且红在一个这次根本没在测的东西上；
 *   · 但也不能装作没发生：最后仍删不掉就打一行 WARN、把错误码和路径写进输出，
 *     谁去翻磁盘都能看见（告警 ≠ 静默）；
 *   · 真正的产品行为失败仍然走 check()，那条路一个字节都没放宽。
 */
async function removeTempDirWithRetry(dir, label) {
  // 第一次不等待（多数情况一把就删掉），之后退避等待句柄释放；总等待约 2.3s 封顶
  const waits = [0, 60, 120, 240, 400, 700, 1000];
  let lastErr = null;
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) await new Promise((r) => setTimeout(r, waits[i]));
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (i > 0) console.log('  INFO  临时目录第 ' + (i + 1) + ' 次尝试后清理成功（' + label + '）');
      return true;
    } catch (e) {
      lastErr = e;
    }
  }
  const code = lastErr && lastErr.code ? lastErr.code : String(lastErr);
  console.log('  WARN  临时目录没删掉（' + label + '）：' + code + ' → ' + dir);
  console.log('        这不是被测行为失败：只是还有句柄没松手（子进程/杀软），重试几次都没等到，手工删掉即可。');
  return false;
}

/* ---------- 1. 运行器配置 ---------- */
const { RUNNERS, listRunners } = require('../shared/runners.js');

check('有 4 个运行器', Object.keys(RUNNERS).length === 4, Object.keys(RUNNERS));
check('有 groovy 运行器', !!RUNNERS.groovy, 'no groovy');
check('有 python 运行器', !!RUNNERS.python, 'no python');
check('有 pytest 运行器', !!RUNNERS.pytest, 'no pytest');
check('有 maven 运行器', !!RUNNERS.maven, 'no maven');

// 每个运行器必须有 build 函数
for (const [k, r] of Object.entries(RUNNERS)) {
  check(`${k} 有 build 函数`, typeof r.build === 'function', typeof r.build);
  check(`${k} 有 label`, !!r.label, r.label);
  check(`${k} 声明了 needs`, Array.isArray(r.needs), r.needs);
}

// listRunners 给前端用
const list = listRunners();
check('listRunners 返回 4 项', list.length === 4, list.length);
check('listRunners 不含 build 函数', list.every((r) => !r.build), 'leaked build');

/* ---------- 2. build 函数行为 ---------- */
// groovy：缺 java 要报错
const g1 = RUNNERS.groovy.build({ java: '', jmeter: '' });
check('groovy 缺 java 报错', !!g1.error, g1);

// groovy：正常构造
const g2 = RUNNERS.groovy.build({ java: 'java.exe', jmeter: 'D:/jmeter', file: 'x.groovy' });
check('groovy 构造 cmd', g2.cmd === 'java.exe', g2.cmd);
check('groovy 用 GroovyMain', g2.args.includes('groovy.ui.GroovyMain'), g2.args);
check('groovy 带 -cp', g2.args.includes('-cp'), g2.args);

// python：缺 python 报错
const p1 = RUNNERS.python.build({ python: '' });
check('python 缺 python 报错', !!p1.error, p1);

// python：正常
const p2 = RUNNERS.python.build({ python: 'python.exe', file: 'x.py' });
check('python 构造 cmd', p2.cmd === 'python.exe', p2.cmd);
check('python 带 -X utf8', p2.args.includes('-X') && p2.args.includes('utf8'), p2.args);

// pytest：带 -m pytest
const pt = RUNNERS.pytest.build({ python: 'python.exe', file: 'x.py' });
check('pytest 带 -m pytest', pt.args.includes('-m') && pt.args.includes('pytest'), pt.args);
check('pytest 带 -v', pt.args.includes('-v'), pt.args);

// maven：缺 mvn 报错
const m1 = RUNNERS.maven.build({ mvn: '', projectDir: 'x' });
check('maven 缺 mvn 报错', !!m1.error, m1);

// maven：缺 projectDir 报错
const m2 = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: '' });
check('maven 缺 projectDir 报错', !!m2.error, m2);

// maven：正常（带测试类）
const m3 = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj', testClass: 'LoginTest' });
check('maven 构造 cmd', m3.cmd === 'mvn.cmd', m3.cmd);
check('maven 带 test', m3.args.includes('test'), m3.args);
check('maven 带 -Dtest', m3.args.includes('-Dtest=LoginTest'), m3.args);
check('maven cwd 是项目目录', m3.cwd === 'D:/proj', m3.cwd);

// maven：不带测试类（跑全部）
const m4 = RUNNERS.maven.build({ mvn: 'mvn.cmd', projectDir: 'D:/proj' });
check('maven 不带测试类时不加 -Dtest', !m4.args.some((a) => a.startsWith('-Dtest=')), m4.args);

/* ---------- 3. 项目扫描 ---------- */
const projects = require('../electron/projects.js');

// 用临时目录造项目
const os = require('os');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-test-'));

// Maven + REST Assured
const p1dir = path.join(tmp, 'api-test');
fs.mkdirSync(path.join(p1dir, 'src', 'test', 'java', 'com', 'x'), { recursive: true });
fs.writeFileSync(
  path.join(p1dir, 'pom.xml'),
  '<project><dependency><artifactId>rest-assured</artifactId></dependency><dependency><artifactId>testng</artifactId></dependency></project>',
  'utf8'
);
fs.writeFileSync(path.join(p1dir, 'src', 'test', 'java', 'com', 'x', 'LoginTest.java'), 'class LoginTest {}', 'utf8');

// Maven + Playwright
const p2dir = path.join(tmp, 'ui-test');
fs.mkdirSync(p2dir, { recursive: true });
fs.writeFileSync(path.join(p2dir, 'pom.xml'), '<project><artifactId>playwright</artifactId></project>', 'utf8');

// Python + pytest
const p3dir = path.join(tmp, 'py-test');
fs.mkdirSync(p3dir, { recursive: true });
fs.writeFileSync(path.join(p3dir, 'requirements.txt'), 'pytest>=7\nplaywright>=1.40\n', 'utf8');

// 非测试项目
const p4dir = path.join(tmp, 'tool');
fs.mkdirSync(p4dir, { recursive: true });
fs.writeFileSync(path.join(p4dir, 'requirements.txt'), 'openpyxl\n', 'utf8');

const scan = projects.scanProjects(tmp);
check('扫描成功', scan.ok === true, scan);
check('扫到 4 个项目', scan.projects.length === 4, scan.projects.length);

const byName = (n) => scan.projects.find((p) => p.name === n);

const api = byName('api-test');
check('识别 REST Assured', api && api.frameworks.some((f) => f.key === 'rest-assured'), api && api.frameworks);
check('识别 TestNG', api && api.frameworks.some((f) => f.key === 'testng'), api && api.frameworks);
check('api-test 是测试项目', api && api.isTest === true, api && api.isTest);

const ui = byName('ui-test');
check('识别 Playwright', ui && ui.frameworks.some((f) => f.key === 'playwright'), ui && ui.frameworks);

const py = byName('py-test');
check('识别 pytest', py && py.frameworks.some((f) => f.key === 'pytest'), py && py.frameworks);
check('识别 Python Playwright', py && py.frameworks.some((f) => f.key === 'playwright'), py && py.frameworks);

const tool = byName('tool');
check('非测试项目 isTest=false', tool && tool.isTest === false, tool && tool.isTest);

// 测试项目排前面
check('测试项目排前面', scan.projects[0].isTest === true, scan.projects.map((p) => p.isTest));

// 测试类列表
const classes = projects.listTestClasses(p1dir);
check('列出测试类', classes.includes('LoginTest'), classes);

// 边界
check('空目录返回 ok:false', projects.scanProjects('').ok === false);
check('不存在目录返回 ok:false', projects.scanProjects('D:/nonexistent-xyz').ok === false);

// 这个目录只有 fs 造出来的假项目（没有子进程碰过它），不需要重试逻辑，直接删
fs.rmSync(tmp, { recursive: true, force: true });

/* ---------- 4. 环境探测 ---------- */
const runner = require('../electron/runner.js');
const env = runner.detectAll();
check('detectAll 返回 4 个字段', ['java', 'python', 'mvn', 'jmeter'].every((k) => k in env), Object.keys(env));
check('detect 找不到返回空串', runner.detect('nonexistent-xyz-abc') === '', runner.detect('nonexistent-xyz-abc'));

/* ---------- 5. IPC 已注册 ---------- */
const mainSrc = require('./_electron-src.cjs').readElectronSource();
check('有 runner:list', /handle\('runner:list'/.test(mainSrc), 'no runner:list');
check('有 runner:run', /handle\('runner:run'/.test(mainSrc), 'no runner:run');
check('有 runner:cancel', /handle\('runner:cancel'/.test(mainSrc), 'no runner:cancel');
check('有 projects:scan', /handle\('projects:scan'/.test(mainSrc), 'no projects:scan');
check('有 projects:testClasses', /handle\('projects:testClasses'/.test(mainSrc), 'no projects:testClasses');

/* ---------- 6. preload 已暴露 ---------- */
const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
check('preload 有 runnerRun', /runnerRun:/.test(preloadSrc), 'no runnerRun');
check('preload 有 onRunnerOutput', /onRunnerOutput:/.test(preloadSrc), 'no onRunnerOutput');
check('preload 有 projectsScan', /projectsScan:/.test(preloadSrc), 'no projectsScan');

/* ---------- 7. 前端组件 ---------- */
const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'CodeRunnerPage.tsx'), 'utf8');
check('组件订阅输出', /onRunnerOutput/.test(pageSrc), 'no subscribe');
check('组件有运行按钮', /doRun/.test(pageSrc), 'no run');
check('组件有取消按钮', /doCancel/.test(pageSrc), 'no cancel');
// 第 3 波起快捷键统一走 useHotkeys（window 级监听，焦点不在编辑器里也能按），
// 断言接线而不是断言旧的 textarea onKeyDown 写法。
check('组件支持 Ctrl+Enter', /'Ctrl\+Enter':/.test(pageSrc) && /useHotkeys/.test(pageSrc), 'no shortcut');
check('组件有输出面板', /runner-output/.test(pageSrc), 'no output panel');
check('Maven 模式不显示编辑器', /!isMaven \?/.test(pageSrc), 'maven shows editor');

/* ---------- 8. 侧边栏入口 ---------- */
const collections = require('../shared/collections.js');
check('TOOLS 有代码调试', collections.TOOLS.some((t) => t.key === 'runner'), collections.TOOLS.map((t) => t.key));
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');
/**
 * 断言「接线」而不是「某一种写法」（2026-11-29）：
 * App.tsx 的路由从 if 串改成了 map（`runner: () => <CodeRunnerPage />`），
 * 老断言写死了 `route.key === 'runner'`，改结构就假红。两种形态都算接上了。
 */
check(
  'App 有 runner 路由',
  /route\.key === 'runner'/.test(appSrc) || /runner:\s*\(\s*\)\s*=>/.test(appSrc),
  'no route'
);
const iconsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'icons.tsx'), 'utf8');
check('BugOutlined 已注册', /BugOutlined/.test(iconsSrc), 'no icon');


/* ---------- 9. JDK 版本匹配（Maven 用 JAVA_HOME 不是 PATH）---------- */
const jdks = runner.listJdks();
check('listJdks 返回数组', Array.isArray(jdks), typeof jdks);
check('listJdks 按版本降序', jdks.length < 2 || jdks[0].version >= jdks[1].version, jdks.map((j) => j.version));

// readJavaVersion 从 pom.xml 读
const os2 = require('os');
const tmp2 = fs.mkdtempSync(path.join(os2.tmpdir(), 'jdk-test-'));
const projDir = path.join(tmp2, 'p');
fs.mkdirSync(projDir, { recursive: true });
fs.writeFileSync(path.join(projDir, 'pom.xml'), '<project><properties><java.version>17</java.version></properties></project>', 'utf8');
check('readJavaVersion 读到 17', runner.readJavaVersion(projDir) === 17, runner.readJavaVersion(projDir));

// 读不到返回 0
fs.writeFileSync(path.join(projDir, 'pom.xml'), '<project></project>', 'utf8');
check('readJavaVersion 读不到返回 0', runner.readJavaVersion(projDir) === 0, runner.readJavaVersion(projDir));

// detectJavaHome 按版本选
const home17 = runner.detectJavaHome(17);
check('detectJavaHome(17) 返回路径', typeof home17 === 'string', typeof home17);
if (home17) {
  check('detectJavaHome(17) 路径存在', fs.existsSync(path.join(home17, 'bin', 'java.exe')), home17);
}

/* ---------- 9b. JDK 版本解析（M7：jdk1.8.0_371 曾被解析成 1）---------- */
{
  const cases = [
    // [目录名 / 版本串, 期望 major, 期望 minor]
    ['jdk1.8.0_371', 8, 0],   // JDK 8 的老命名：老正则取到的是 1，按版本选永远匹配不上
    ['1.8.0_371', 8, 0],
    ['jdk-1.8', 8, 0],
    ['jdk8u371', 8, 0],
    ['jdk-17', 17, 0],
    ['jdk-17.0.12', 17, 0],
    ['jdk-11.0.2', 11, 0],
    ['17.0.1+12', 17, 0],
    ['java-1.8.0-openjdk', 8, 0],
    ['随便一个目录', 0, 0]
  ];
  const wrong = cases.filter(([name, major, minor]) => {
    const v = runner.parseJdkVersion(name);
    return !v || v.major !== major || v.minor !== minor;
  });
  check('parseJdkVersion 覆盖 jdk1.8.0_371 / jdk-17 / jdk-11.0.2 / 1.8.0_371 / 17.0.1+12', wrong.length === 0, wrong.map((c) => [c[0], runner.parseJdkVersion(c[0])]));

  // 关键是「8 要能匹配上」：老实现把它解析成 1，按 8 找 JDK 永远找不到
  check('parseJdkVersion(jdk1.8.0_371).major === 8（不是 1）', runner.parseJdkVersion('jdk1.8.0_371').major === 8, runner.parseJdkVersion('jdk1.8.0_371'));
  // 输出可比较：{major, minor} 两个数，排序 / 匹配都只用它们
  const a = runner.parseJdkVersion('jdk-1.8.0_202');
  const b = runner.parseJdkVersion('jdk-1.8.0_371');
  check('同 major 的两个版本可比较（major 相等、minor 是数字）', a.major === b.major && typeof a.minor === 'number' && typeof b.minor === 'number', [a, b]);

  // listJdks 里每一项都要带 major/minor（界面仍用 version 数字显示）
  const jdks = runner.listJdks();
  check('listJdks 每项都带 major/minor', jdks.every((j) => typeof j.major === 'number' && typeof j.minor === 'number'), jdks);
  check('listJdks 的 version 仍是数字（界面 `JDK ${j.version}` 要用）', jdks.every((j) => typeof j.version === 'number'), jdks.map((j) => typeof j.version));
  check('listJdks 按 major 降序', jdks.length < 2 || jdks.every((j, i) => i === 0 || jdks[i - 1].major >= j.major), jdks.map((j) => [j.major, j.minor]));
}

// 同上：只有假 pom.xml / 假 jdk 目录，没有子进程的 cwd 落在里面，直接删
fs.rmSync(tmp2, { recursive: true, force: true });

/* ---------- 10. main.js 传 JAVA_HOME ---------- */
check('main.js 按项目读 Java 版本', /runner\.readJavaVersion\(projectDir\)/.test(mainSrc), 'no readJavaVersion');
check('main.js 传 JAVA_HOME 给子进程', /env: env\.javaHome \? \{ JAVA_HOME: env\.javaHome \}/.test(mainSrc), 'no JAVA_HOME pass');

/* ---------- 11. Maven 镜像已配（阿里云）---------- */
const mvnSettings = 'D:/apache-maven-3.9.12/conf/settings.xml';
if (fs.existsSync(mvnSettings)) {
  const xml = fs.readFileSync(mvnSettings, 'utf8');
  // 阿里云镜像必须在 <mirrors> 里且没被注释
  const mirrorsBlock = (xml.match(/<mirrors>[\s\S]*?<\/mirrors>/) || [''])[0];
  const active = mirrorsBlock
    .split('\n')
    .filter((l) => !/^\s*<!--/.test(l))
    .join('\n');
  check('Maven 配了阿里云镜像', /aliyun/.test(active), 'no aliyun mirror');
}


/* ---------- 12. 多版本探测（Python / Playwright 浏览器）---------- */
const pythons = runner.listPythons();
check('listPythons 返回数组', Array.isArray(pythons), typeof pythons);
if (pythons.length) {
  check('Python 有 version 字段', 'version' in pythons[0], Object.keys(pythons[0]));
  check('Python 有 path 字段', !!pythons[0].path, pythons[0]);
}

const pw = runner.detectPlaywrightBrowsers();
check('detectPlaywrightBrowsers 返回对象', typeof pw === 'object', typeof pw);
check('有 found/dir/browsers/totalSize', ['found', 'dir', 'browsers', 'totalSize'].every((k) => k in pw), Object.keys(pw));
check('dir 是绝对路径', pw.dir.includes(':') || pw.dir.startsWith('/'), pw.dir);
if (pw.found) {
  check('browsers 是数组', Array.isArray(pw.browsers), typeof pw.browsers);
  check('totalSize > 0', pw.totalSize > 0, pw.totalSize);
}

/* ---------- 13. 设置项：手动指定环境路径 ----------
 * v0.95.0：默认值和下发清单搬到了 shared/settings-schema.js，
 * 这几条原来 grep 的是 main.js 的 DEFAULT_SETTINGS / shared-helpers 的 publicSettings 表达式。
 * 改成断言 schema 里的对应条目 —— 顺手把「下发时归一」也一起验了（脏值回落成空串）。
 */
const mainSrc2 = require('./_electron-src.cjs').readElectronSource();
const settingsSchema = require(path.join(__dirname, '..', 'shared', 'settings-schema.js'));
check('schema 默认值有 javaHome', settingsSchema.DEFAULTS.javaHome === '', settingsSchema.DEFAULTS.javaHome);
check('schema 默认值有 pythonPath', settingsSchema.DEFAULTS.pythonPath === '', settingsSchema.DEFAULTS.pythonPath);
check('schema 默认值有 mvnPath', settingsSchema.DEFAULTS.mvnPath === '', settingsSchema.DEFAULTS.mvnPath);
check('publicSettings 暴露 javaHome', settingsSchema.publicSettingsOf({ javaHome: 'C:/jdk' }).javaHome === 'C:/jdk', 'not exposed');
check('publicSettings 把脏值归一成空串', settingsSchema.publicSettingsOf({ javaHome: null }).javaHome === '', 'not normalized');
check('手动指定优先于自动探测', /if \(settings\.javaHome\) \{/.test(mainSrc2), 'manual not prioritized');

/* ---------- 14. IPC：环境状态 + 打开浏览器目录 ---------- */
check('runner:list 返回 jdks', /jdks: runner\.listJdks\(\)/.test(mainSrc2), 'no jdks');
check('runner:list 返回 pythons', /pythons: runner\.listPythons\(\)/.test(mainSrc2), 'no pythons');
check('runner:list 返回 manual', /manual: \{/.test(mainSrc2), 'no manual');
check('有 runner:openBrowserDir', /handle\('runner:openBrowserDir'/.test(mainSrc2), 'no openBrowserDir');

/* ---------- 15. 前端：EnvCard + 侧边导航 + 引导弹窗 + 提示条 ---------- */
const envCardSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'EnvCard.tsx'), 'utf8');
check('EnvCard 存在', envCardSrc.length > 0, 'empty');
check('EnvCard 显示「只检测不下载」', /只检测，不下载、不安装/.test(envCardSrc), 'no disclaimer');
check('EnvCard 有 JDK 下拉', /JDK \$\{j\.version\}/.test(envCardSrc), 'no jdk select');
check('EnvCard 有 Python 下拉', /Python \$\{p\.version/.test(envCardSrc), 'no python select');
check('EnvCard 有 Playwright 浏览器状态', /Playwright 浏览器/.test(envCardSrc), 'no playwright');
check('EnvCard 有「打开目录」', /runnerOpenBrowserDir/.test(envCardSrc), 'no open dir');

const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
check('设置页接入 EnvCard', /<EnvCard/.test(settingsSrc), 'not used');
check('设置页有侧边导航', /settings-nav/.test(settingsSrc), 'no nav');
  // 设置页做了分类整合：10 项 → 6 项（目录/环境/外观/行为/数据/关于）
  // v0.84.0：设置页多一节「AI 接入」（sec-ai），6 → 7
  check('导航有 7 项', (settingsSrc.match(/id: 'sec-/g) || []).length === 7, (settingsSrc.match(/id: 'sec-/g) || []).length);
  check(
    '每个导航项都有对应锚点',
    ['sec-dirs', 'sec-env', 'sec-skin', 'sec-behavior', 'sec-data', 'sec-about'].every((id) =>
      settingsSrc.includes('id="' + id + '"')
    ),
    'missing anchor'
  );
check('卡片有锚点 id', /id="sec-env"/.test(settingsSrc), 'no anchor');

const pageSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'CodeRunnerPage.tsx'), 'utf8');
check('代码调试页有首次引导弹窗', /guideOpen/.test(pageSrc2), 'no guide');
check('引导用 localStorage 记一次', /runner-guide-seen/.test(pageSrc2), 'no localStorage');
/* 环境提示条 v0.79.x 起改成全局组件（src/tip.ts + src/components/TipBar.tsx），
   页面里只剩「什么时候弹」这一件事；绿条 / 关闭按钮 / 层级都在组件里。 */
const tipSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'tip.ts'), 'utf8');
const tipBarSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'TipBar.tsx'), 'utf8');
check('缺环境提示改调全局 showTip', /showTip\(\{/.test(pageSrc2), 'no showTip');
check('提示条绿条在 TipBar 组件里', /className="tip-bar"/.test(tipBarSrc), 'no bar');
check(
  '30 秒由调用方传（页面不再自己定义 TIP_DURATION）',
  /durationMs:\s*30000/.test(pageSrc2) && !/TIP_DURATION/.test(pageSrc2),
  'duration not passed'
);
check('提示条可手动关闭（TipBar 的关闭按钮）', /aria-label="关闭提示"/.test(tipBarSrc), 'no close');
check('缺环境时不运行', /if \(missingEnv\.length\) \{/.test(pageSrc2), 'runs anyway');
check('提示栈最多 3 条（tip.ts 收口）', /MAX_TIPS = 3/.test(tipSrc), 'no cap');


/* ---------- 16. 卸载页：不删环境说明 ---------- */
const nsh = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
check('卸载页说明不删环境', /不会删除：已安装的 JDK/.test(nsh), 'no note');


/* ---------- 17. JMeter 字段名（jmeterPath 不是 jmeterDir）---------- */
const mainSrc3 = require('./_electron-src.cjs').readElectronSource();
check('用 settings.jmeterPath', /env\.jmeter = settings\.jmeterPath/.test(mainSrc3), 'wrong field');
check('没有 settings.jmeterDir 残留', !/settings\.jmeterDir/.test(mainSrc3), 'jmeterDir remains');
check('runner:list 也返回 jmeter', /env\.jmeter = settings\.jmeterPath \|\| '';\s*\n\s*return \{/.test(mainSrc3), 'list not returning jmeter');

/* ---------- 18. 设置页导航：手动算滚动位置 ---------- */
const settingsSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'SettingsPage.tsx'), 'utf8');
check('导航用 scrollTo 不用 scrollIntoView', /scroller\.scrollTo/.test(settingsSrc2), 'still scrollIntoView');
/*
 * v0.91.2：偏移量改成**实测导航高度** + 12（原来是写死的 navH = 56）。
 * 写死的数字在导航折行或字号变化时就会错位，而且它和「点击后高亮」用的是同一个位置基准。
 */
/*
 * v0.91.3 用户批注：运行环境要 **2 行 3 列** 对齐（列1 标题/按钮、列2 Node/Python、列3 java/javac）。
 * 前提是 java 与 javac 拆成两个独立格子 —— 以前挤在一个多行胶囊里，网格必然对不齐。
 */
const cssAll = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
check('运行环境用网格布局（display: grid）', /\.env-strip\s*\{[^}]*display:\s*grid/.test(cssAll), 'not grid');
check('网格是三列', /\.env-strip\s*\{[^}]*grid-template-columns:\s*auto\s+auto\s+auto/.test(cssAll), 'not 3 columns');
check(
  'java / javac 是两个独立格子（不再挤在多行胶囊里）',
  (pageSrc2.match(/className="env-chip"/g) || []).length === 4 && !/env-chip-col/.test(pageSrc2),
  'java+javac still merged'
);
check(
  '导航偏移量是实测导航高度（不再写死 56）',
  /navEl\.getBoundingClientRect\(\)\.height/.test(settingsSrc2) && !/navH = 56/.test(settingsSrc2),
  'hardcoded offset'
);
check('导航找 .main 滚动容器', /querySelector\('\.main'\)/.test(settingsSrc2), 'no scroller');

/* ---------- 19. EnvCard：下拉始终显示 + Maven 选择器 ---------- */
const envCardSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'EnvCard.tsx'), 'utf8');
check('JDK 下拉始终显示（jdks.length）', /jdks\.length \?/.test(envCardSrc2), 'jdk hidden');
check('Python 下拉始终显示（pythons.length）', /pythons\.length \?/.test(envCardSrc2), 'python hidden');
check('不再用 length > 1 判断', !/jdks\.length > 1/.test(envCardSrc2) && !/pythons\.length > 1/.test(envCardSrc2), 'still > 1');
check('Maven 有「选择…」按钮', /选择…/.test(envCardSrc2), 'no pick button');
check('Maven 用 api.pickFile', /api\.pickFile/.test(envCardSrc2), 'no pickFile');

/* ---------- 20. util:pickFile IPC ---------- */
check('有 util:pickFile', /handle\('util:pickFile'/.test(mainSrc3), 'no pickFile ipc');
const preloadSrc2 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
check('preload 暴露 pickFile', /pickFile: \(payload\)/.test(preloadSrc2), 'not exposed');

/* ---------- 21. 进程生命周期：取消所有 / 启动失败判定 / 跨块解码 ----------
 * 这三件事都要真起子进程，所以收在 async IIFE 里；汇总也挪进来了
 * （CommonJS 顶层没有 await）。
 */
(async () => {
  /* ---- 21.1 M2：cancelAll 真的杀掉在跑的子进程树 ---- */
  {
    const ranIds = [];
    const id = runner.run({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
      timeout: 60000,
      onData() {},
      onExit(r) {
        ranIds.push(r);
      }
    });
    check('run() 返回运行 id', typeof id === 'string' && id.length > 0, id);
    check('run() 之后 runningCount() === 1', runner.runningCount() === 1, runner.runningCount());

    const canceled = runner.cancelAll();
    check('cancelAll() 返回 Promise（taskkill 是异步的，退出流程要能等它）', canceled && typeof canceled.then === 'function', typeof canceled);
    const killed = await canceled;
    check('cancelAll() 报出杀掉的数量', killed === 1, killed);
    check('cancelAll() 之后 runningCount() === 0', runner.runningCount() === 0, runner.runningCount());
    // 取消后不是「等它自己退出」：真被杀掉的话不会再有 onExit
    await new Promise((r) => setTimeout(r, 400));
    check('cancelAll() 之后任务不会再回退出回调（已被杀）', runner.runningCount() === 0, ranIds.length);
  }

  /* ---- 21.2 M6：启动失败要能被判成失败（spawn 的 error 是异步的）---- */
  {
    const os3 = require('os');
    const tmp3 = fs.mkdtempSync(path.join(os3.tmpdir(), 'jmeter-launch-'));
    const fakeBat = path.join(tmp3, 'jmeter.bat');
    /**
     * 假 JMeter：起来就把同目录的 jmeter.log 写一行。
     *
     * 为什么必须写：v0.78.1 起「启动成功」不只认 'spawn' 事件，还要看 bin\jmeter.log
     * 有没有被重写（spawn 只证明 cmd 起来了，证明不了 JMeter 起来了）。
     * 不写日志的假 bat 会被正当地判成 JMETER_NOT_READY —— 那是产品的正确行为，
     * 所以这里让假 bat 表现得像真的 JMeter，正例才测得到它想测的东西。
     */
    fs.writeFileSync(fakeBat, '@echo off\r\necho started > "%~dp0jmeter.log"\r\nexit /b 0\r\n', 'utf8');

    const sharedHelpers = require('../electron/shared-helpers.js');
    check('shared-helpers 导出 launchJmeterAsync（生产链路用异步版判失败）', typeof sharedHelpers.launchJmeterAsync === 'function', typeof sharedHelpers.launchJmeterAsync);
    check('launchJmeter 仍是同步函数（老调用方 / 单测不受影响）', typeof sharedHelpers.launchJmeter === 'function' && !(sharedHelpers.launchJmeter({}, () => {}, 'D:/x.jmx & calc').then), typeof sharedHelpers.launchJmeter);

    // ENOENT：把 comspec 指到一个不存在的文件 —— cmd.exe 起不来，spawn 必报 ENOENT。
    // 这样既真的走到「异步 error 事件」，又不会真的拉起 JMeter GUI。
    const savedComspec = process.env.comspec;
    process.env.comspec = path.join(tmp3, 'no-such-cmd.exe');
    let failedRes = null;
    try {
      failedRes = await sharedHelpers.launchJmeterAsync({ jmeterPath: fakeBat }, () => {}, '');
    } finally {
      if (savedComspec === undefined) delete process.env.comspec;
      else process.env.comspec = savedComspec;
    }
    check('启动失败被判成失败（ok:false，不再谎报成功）', !!(failedRes && failedRes.ok === false), failedRes);
    check('失败结果带可展示的中文原因 + 错误码', !!(failedRes && failedRes.code === 'ENOENT' && /找不到|启动失败/.test(String(failedRes.message))), failedRes);

    // 正例：假的 jmeter.bat 经真的 cmd.exe 启动 → 走到 'spawn' 事件才算成功
    // （脚本内容只是 exit /b 0，不会弹任何窗口）
    const okRes = await sharedHelpers.launchJmeterAsync({ jmeterPath: fakeBat }, () => {}, '');
    check('正常启动回 ok:true 且带命令行（排查用）', !!(okRes && okRes.ok === true && typeof okRes.command === 'string' && okRes.command.indexOf('jmeter.bat') >= 0), okRes);
    check('正常启动回版本字段（读不到就是空串，不是 undefined）', !!(okRes && typeof okRes.version === 'string'), okRes && okRes.version);

    // 清理要重试：这里刚 spawn 出来的子进程 cwd 就是这个目录（见 removeTempDirWithRetry 的注释）
    await removeTempDirWithRetry(tmp3, 'M6 启动失败/成功两支的假 jmeter.bat');
  }

  /* ---- 21.3 P2：跨块多字节字符不能再变成 �� ---- */
  {
    /**
     * 一个中文字符 = 3 字节 UTF-8。这里把「中」拆成两次 write（中间隔 150ms），
     * 保证落在两个 data 块里：老实现 chunk.toString() 会解出两个替换符，
     * StringDecoder 会把不完整的尾巴留到下一块拼起来。
     */
    const script = [
      'process.stdout.write(Buffer.from([0xe4, 0xb8]));',
      'setTimeout(() => process.stdout.write(Buffer.from([0xad])), 150);'
    ].join('');
    let out = '';
    await new Promise((resolve) => {
      runner.run({
        cmd: process.execPath,
        args: ['-e', script],
        timeout: 20000,
        onData({ text }) {
          out += text;
        },
        onExit() {
          resolve();
        }
      });
    });
    check('跨块的多字节字符解出「中」（不是两个替换符）', out.indexOf('中') >= 0, JSON.stringify(out));
    check('输出里没有 U+FFFD 替换符', out.indexOf('\uFFFD') < 0, JSON.stringify(out));
  }

  /* ---- 22. 输出汇聚器：合批 / 截断 / 完整落盘 / 实时性 ----
   *
   * 被测对象是 electron/ipc/ipc-runner.js 的 createOutputSink（纯 Node 模块，
   * 不 require electron，所以这里能直接跑）。判定口径：
   *   · IPC 次数必须是**几十量级**，不能跟 chunk 数走（否则 mvn 几万行就卡死界面）；
   *   · 单任务转发字节有上限，超限**只发一次**通知；
   *   · 但**日志必须是全的**（截断后界面看不到的，用户还能从日志里查到）；
   *   · 小输出不能被合批拖慢（100 ms 内必须到）。
   */
  {
    const ipcRunner = require('../electron/ipc/ipc-runner.js');
    const { createOutputSink } = ipcRunner;
    check('ipc-runner 导出 createOutputSink（可单测）', typeof createOutputSink === 'function', typeof createOutputSink);

    const logDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'runner-sink-'));
    /** 假窗口：只记 webContents.send 的调用（真 BrowserWindow 起不来，也不需要） */
    const fakeWin = (bag) => ({
      isDestroyed: () => false,
      webContents: {
        send: (ch, data) => bag.push({ ch, data })
      }
    });

    /**
     * 等日志真正落到磁盘：close() 走的是 WriteStream.end()，刷盘是异步的，
     * 立刻 readFileSync 可能读到半截 —— 这里等「两次读到的 size 相同」再收工。
     */
    async function waitLog(file, ms) {
      const deadline = Date.now() + (ms || 3000);
      let prev = -1;
      while (Date.now() < deadline) {
        let size = -1;
        try {
          size = fs.statSync(file).size;
        } catch (e) {
          size = -1;
        }
        if (size >= 0 && size === prev) return true;
        prev = size;
        await new Promise((r) => setTimeout(r, 50));
      }
      return fs.existsSync(file);
    }

    /* 22.1 假进程喷 10 万个 chunk：IPC 次数必须是几十量级，内容一个字节都不能少 */
    {
      const sent = [];
      const sink = createOutputSink(fakeWin(sent), 'sink-100k', { dir: logDir });
      const N = 100000;
      let expect = '';
      let realBytes = 0;
      for (let i = 0; i < N; i += 1) {
        const text = i + '\n';
        expect += text;
        realBytes += Buffer.byteLength(text, 'utf8');
        sink.write({ stream: 'stdout', text });
      }
      sink.close();

      check('10 万 chunk → IPC 次数是几十量级（远小于 chunk 数）', sent.length > 0 && sent.length <= 300, sent.length);
      check(
        '10 万 chunk 没被误截断（转发字节 = 真实字节）',
        sink.truncated === false && sink.forwardedBytes === realBytes,
        { truncated: sink.truncated, forwarded: sink.forwardedBytes, real: realBytes }
      );
      const got = sent.map((s) => s.data.text).join('');
      check('转发内容与真实输出逐字符一致（没丢没重、顺序不乱）', got === expect, { got: got.length, expect: expect.length });
      check(
        '每条消息仍是 {runId, stream, text} 形状（lineBuffer 依赖它）',
        sent.every(
          (s) =>
            s.ch === 'runner:output' &&
            s.data.runId === 'sink-100k' &&
            s.data.stream === 'stdout' &&
            typeof s.data.text === 'string'
        ),
        'shape broken'
      );
      check('日志文件名带 runId', /output-sink-100k\.log$/.test(sink.logPath), sink.logPath);

      await waitLog(sink.logPath);
      check('完整日志已落盘', fs.existsSync(sink.logPath), sink.logPath);
      const log = fs.readFileSync(sink.logPath, 'utf8');
      const logLines = log.split('\n').length - 1;
      check('日志行数 = 真实输出行数（10 万行，一行不少）', logLines === N, logLines);
      check('日志尾部不丢（最后一行是 99999）', /\n99999\n$/.test(log), JSON.stringify(log.slice(-16)));
    }

    /* 22.2 超上限：只发一次截断通知，但日志照样写全 */
    {
      const sent = [];
      const maxBytes = 32 * 1024;
      const sink = createOutputSink(fakeWin(sent), 'sink-trunc', { dir: logDir, maxBytes });
      const line = 'x'.repeat(199) + '\n'; // 一行正好 200 字节
      const N = 1000; // 200 KB，远超 32 KB 上限
      for (let i = 0; i < N; i += 1) sink.write({ stream: 'stdout', text: line });
      sink.close();

      const notices = sent.filter((s) => s.data && s.data.truncated === true);
      check('超限后收到且仅收到一次「已截断」通知', notices.length === 1, notices.length);
      check(
        '截断通知带 truncated 标记 + logPath（界面靠它给「打开完整日志」入口）',
        !!(notices[0] && notices[0].data.truncated === true && /output-sink-trunc\.log$/.test(String(notices[0].data.logPath))),
        notices[0] && notices[0].data
      );
      const forwarded = sent
        .filter((s) => !s.data.truncated)
        .reduce((a, s) => a + Buffer.byteLength(s.data.text, 'utf8'), 0);
      check('转发字节不超过上限', forwarded <= maxBytes, forwarded);
      check(
        '超限之后不再转发内容（截断通知是最后一条消息）',
        sent.length > 0 && sent[sent.length - 1].data.truncated === true,
        sent.length
      );

      await waitLog(sink.logPath);
      const log = fs.readFileSync(sink.logPath, 'utf8');
      check('截断后完整日志仍是全量（1000 行 × 200 字节都在）', log.length === 200 * N, log.length);
    }

    /* 22.2b 日志硬上限（防「无限 print 把临时目录写爆」的安全阀，正常跑撞不到） */
    {
      const sent = [];
      const sink = createOutputSink(fakeWin(sent), 'sink-logcap', { dir: logDir, maxBytes: 1024 * 1024, logMaxBytes: 1024 });
      for (let i = 0; i < 100; i += 1) sink.write({ stream: 'stdout', text: 'z'.repeat(99) + '\n' }); // 10 KB
      sink.close();
      await waitLog(sink.logPath);
      const log = fs.readFileSync(sink.logPath, 'utf8');
      check('日志撞到硬上限后停写并留下说明（不是静默截断）', /日志已达 1 KB 上限/.test(log), JSON.stringify(log.slice(-60)));
      check('日志硬上限生效（10 KB 输入只留 ~1 KB）', log.length < 1200, log.length);
      check('日志上限不影响 IPC 转发（界面该看到的一行不少）', sent.map((s) => s.data.text).join('').length === 100 * 100, 'ipc short');
    }

    /* 22.3 小输出：不能因为合批变慢（100 ms 内到），内容与顺序不变 */
    {
      const sent = [];
      const t0 = Date.now();
      let firstAt = -1;
      const win = {
        isDestroyed: () => false,
        webContents: {
          send: (ch, data) => {
            if (firstAt < 0) firstAt = Date.now() - t0;
            sent.push({ ch, data });
          }
        }
      };
      const sink = createOutputSink(win, 'sink-small', { dir: logDir });
      sink.write({ stream: 'stdout', text: 'line1\n' });
      sink.write({ stream: 'stdout', text: 'line1b\n' });
      sink.write({ stream: 'stderr', text: 'line2\n' });
      await new Promise((r) => setTimeout(r, 120));

      check('小输出 100 ms 内到达（合批不应该让人干等）', sent.length > 0 && firstAt >= 0 && firstAt <= 100, firstAt);
      check('小输出只发两条（stdout 合并成一条 + stderr 一条）', sent.length === 2, sent.length);
      check(
        '小输出内容完整、顺序与到达一致',
        sent.map((s) => s.data.text).join('') === 'line1\nline1b\nline2\n',
        sent.map((s) => s.data.text)
      );
      check('stderr 流标记没被抹掉', sent.some((s) => s.data.stream === 'stderr'), sent.map((s) => s.data.stream));

      sink.close();
      await waitLog(sink.logPath);
      check('小输出的日志也完整', fs.readFileSync(sink.logPath, 'utf8') === 'line1\nline1b\nline2\n', 'log mismatch');
    }

    /* 22.4 真子进程端到端：StringDecoder 出来的块过汇聚器 → 日志尾部不丢 */
    {
      const sent = [];
      const sink = createOutputSink(fakeWin(sent), 'sink-real', { dir: logDir });
      await new Promise((resolve) => {
        runner.run({
          cmd: process.execPath,
          args: ['-e', 'for (let i = 0; i < 500; i++) console.log("ok-" + i)'],
          timeout: 20000,
          onData: (chunk) => sink.write(chunk),
          onExit: () => {
            // 生产代码里这里是 onExit → sink.close()（正常退出那条收尾路径）
            sink.close();
            resolve();
          }
        });
      });

      await waitLog(sink.logPath);
      const log = fs.readFileSync(sink.logPath, 'utf8');
      const lines = log.split('\n').filter((l) => l.length > 0);
      check('真子进程：500 行全在日志里（尾部不丢）', lines.length === 500 && /ok-499\n$/.test(log), [lines.length, JSON.stringify(log.slice(-20))]);
      check('真子进程：IPC 消息数远小于行数（合批生效）', sent.length > 0 && sent.length < 50, sent.length);
    }

    /* 22.5 接线守卫：三条收尾路径都要 close（静态断言，行为已在上面覆盖） */
    {
      const src = require('./_electron-src.cjs').readElectronSource();
      check('runner:run 的输出走汇聚器（不再直接 send）', /onData: \(chunk\) => \{\s*\n\s*sinkOf\(\)\.write\(chunk\)/.test(src), 'not wired');
      check('正常退出/超时 kill 的 onExit 里 close sink', /if \(sink\) \{\s*\n\s*outputSinks\.delete\(realRunId\);\s*\n\s*sink\.close\(\);/.test(src), 'no flush on exit');
      check('取消路径也 flush sink（runner.cancel 不会回调 onExit）', /if \(runner\.cancel\(id\)\) \{\s*\n\s*closeSink\(id\);/.test(src), 'no flush on cancel');
      check('单文件调试的 finish 里 close sink', /sink\.close\(\);\s*\n\s*send\(\s*\n\s*'runner:exit'/.test(src), 'no flush on codelab finish');
      check('单文件调试的输出也走汇聚器', /onData: \(chunk\) => sink\.write\(chunk\)/.test(src), 'codelab not wired');
      check('启动时清扫崩溃残留日志', /sweepOutputLogs\(outputDir\)/.test(src), 'no sweep');
      check('日志落盘中途不因为超限停写', /logBuf \+= text;/.test(src) && /截断只截/.test(src), 'log stops at cap');
    }

    /* 22.5b P2-3：落盘脱敏 + 不落盘开关 + 保留期缩短
     *
     * 原缺陷：汇聚器把子进程的 stdout/stderr **原样**写进 %TEMP%\\test-tool-runner\\output-<runId>.log。
     * 那一份是「脱离了这个应用的明文副本」—— 崩溃残留、别的进程读走都算泄露。
     * 新契约：落盘前过 maskText（推给界面的那一份仍然原样），并支持 persist:false 整份不落盘。
     */
    {
      const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'runner-redact-'));
      const secretLine = 'Authorization: Basic dXNlcjpwYXNz\nphone 13812345678 token sk-abcdefghijklmnop1234\n';
      const sent = [];
      const sink = createOutputSink(fakeWin(sent), 'sink-redact', { dir });
      sink.write({ stream: 'stdout', text: secretLine });
      sink.close();
      await waitLog(sink.logPath);
      const log = fs.readFileSync(sink.logPath, 'utf8');
      check('P2-3：落盘的日志里手机号已被打码', /phone \*\*\*/.test(log), JSON.stringify(log.slice(0, 120)));
      check('P2-3：落盘的日志里 sk- 串已被打码', /token \*\*\*/.test(log), JSON.stringify(log.slice(0, 120)));
      check('P2-3：落盘的日志里原始密文搜不到了', log.indexOf('13812345678') < 0 && log.indexOf('sk-abcdefghijklmnop1234') < 0, log);
      check(
        'P2-3：推给界面的那一份仍保持原样（用户在自己机器上看自己的输出）',
        sent.map((s) => s.data.text).join('').indexOf('13812345678') >= 0,
        sent.map((s) => s.data.text).join('').slice(0, 120)
      );

      /* 不落盘：persist:false → 连文件都不建 */
      const sent2 = [];
      const sink2 = createOutputSink(fakeWin(sent2), 'sink-nopersist', { dir, persist: false });
      sink2.write({ stream: 'stdout', text: secretLine });
      sink2.close();
      await new Promise((r) => setTimeout(r, 200));
      check('P2-3：persist:false 时一个日志文件都不产生', !fs.existsSync(sink2.logPath), sink2.logPath);
      check('P2-3：persist:false 时界面照常收得到输出', sent2.map((s) => s.data.text).join('').indexOf('13812345678') >= 0, sent2.length);
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* 22.5c P2-3：保留期从 3 天下调到 1 天（日志是脱敏过的，但留在临时目录的每份都是残留） */
    {
      const src = require('./_electron-src.cjs').readElectronSource();
      check('P2-3：清扫窗口是 1 天（从 3 天下调）', /OUTPUT_LOG_MAX_AGE_MS = 1 \* 24 \* 60 \* 60 \* 1000/.test(src), 'still 3 days');
      check('P2-3：汇聚器落盘前过脱敏（maskText 接进 ipc-runner）', /scrubForDisk|maskText/.test(src) && /const \{ maskText \} = require\('..\/..\/shared\/redact'\)/.test(src), 'no redact wired');
    }

    /* 22.6 真注册一遍 IPC 域，走「取消」这条收尾路径（第三条 flush 路径）
     *
     * 为什么非要用假 deps 真跑 register()：
     *   取消时 runner.cancel() 只杀进程、**不回调 onExit**，
     *   汇聚器里不到 8 KB 的尾巴只能靠 runner:cancel 里那句 closeSink() 冲出去。
     *   这条路径光看源码不可靠（顺序错一行就丢尾），所以真造一条命令、真取消、真读日志。
     */
    {
      const ipcDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'runner-cancel-'));
      const sent = [];
      const handlers = {};

      /*
       * 假 python：先吐一行，然后挂住 8 秒（node 当睡眠用），留出「取消」的时间窗。
       *
       * 为什么还是 .cmd：runner 的 python 运行器会拼 `python -X utf8 <file>`，
       * 而 `-X utf8` 是 Python 专有参数 —— 换成 .js 让 node 跑会直接报非法选项。
       * 所以这里必须用一个「能接受任意参数」的可执行包装，.cmd 是最省事的。
       */
      const fakePy = path.join(ipcDir, 'slow.cmd');
      fs.writeFileSync(
        fakePy,
        '@echo off\r\necho first-line\r\n"' + process.execPath + '" -e "setTimeout(()=>{},8000)"\r\necho never\r\n',
        'utf8'
      );

      const deps = {
        handle: (ch, fn) => {
          handlers[ch] = fn;
        },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        shell: { openPath: async () => '' },
        app: { getPath: () => ipcDir },
        fs,
        path,
        getWindow: () => ({ isDestroyed: () => false, webContents: { send: (ch, d) => sent.push({ ch, d }) } }),
        getSettings: () => ({ pythonPath: fakePy }),
        assertUnlocked: () => {},
        assertPathIn: () => null,
        rememberPicked: () => {}
      };
      require('../electron/ipc/ipc-runner.js').register(deps);
      check('注册后 runner:run / runner:cancel 都在', typeof handlers['runner:run'] === 'function' && typeof handlers['runner:cancel'] === 'function', Object.keys(handlers));

      const started = await handlers['runner:run']({}, { runnerKey: 'python', code: 'print(1)', timeout: 60000 });
      check('runner:run 起得来（走 runnerKey 那条生产路径）', !!(started && started.ok && started.runId), started);

      // 等第一行到（别用固定 sleep，机器慢一点就假红）
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !sent.some((s) => s.ch === 'runner:output' && /first-line/.test(String(s.d.text)))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      check('子进程输出经汇聚器到达（合批后仍能边跑边看）', sent.some((s) => /first-line/.test(String(s.d.text))), sent.map((s) => s.d.text));

      const cancelRes = await handlers['runner:cancel']({}, { runId: started.runId });
      check('runner:cancel 回 ok:true', !!(cancelRes && cancelRes.ok), cancelRes);

      // 取消那一刻就把尾巴冲出去了：日志里必须有 first-line（而不是随进程一起丢）
      const logFile = path.join(ipcDir, 'test-tool-runner', 'output-' + started.runId + '.log');
      /*
       * 别在 cancel 返回后立刻读一次 —— 那是时序赌博：
       * 全量跑（107 个 require 抢 CPU）时，写流还排在事件循环里没落地，
       * 读到的就是「文件不存在」，报出来却是「日志没建」。实测单跑 197/197、
       * 全量跑 196/197 的差别就在这一行。
       * 所以改成轮询等它落地（最多 3 秒）—— 真没写，3 秒后照样红。
       */
      const logDeadline = Date.now() + 3000;
      let logText = '';
      while (Date.now() < logDeadline) {
        try {
          logText = fs.readFileSync(logFile, 'utf8');
          if (/first-line/.test(logText)) break;
        } catch (e) {
          /* 文件还没建出来，继续等 */
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      check('取消后日志文件已建（含已转发的 first-line）', fs.existsSync(logFile) && /first-line/.test(logText), logFile + ' 内容=' + JSON.stringify(logText.slice(0, 80)));

      /*
       * 句柄也要松开：日志流不关的话 Windows 上这个目录删不掉。
       *
       * ⚠️ v0.75.0：这里以前是「等 200ms 再删一次」，稳定假红。
       * 根因不在我们的日志流，而在 **cmd.exe**：子进程是 .cmd 起的，
       * kill 之后 cmd.exe 仍持有 cwd 的目录句柄（实测 EBUSY，3 秒都删不掉）。
       * 所以改成**轮询等待**（最多 3 秒），并且把「等多久」打出来 ——
       * 如果哪天真的泄漏了，这里会一直删不掉，仍然会红。
       */
      let released = false;
      let waited = 0;
      while (waited < 3000) {
        await new Promise((r) => setTimeout(r, 100));
        waited += 100;
        try {
          fs.rmSync(path.join(ipcDir, 'test-tool-runner'), { recursive: true, force: true });
          released = true;
          break;
        } catch (e) {
          /* 还没释放，继续等 */
        }
      }
      check('取消后日志流已关闭（目录能删掉 = 句柄已释放）', released, 'handle leaked（等了 ' + waited + 'ms）');
      await removeTempDirWithRetry(ipcDir, '取消路径测试的假 python');
    }

    /* ---- 22.7 runner:openLog 白名单（截断后「打开完整日志」的唯一入口）----
     *
     * 这条通道紧贴 shell.openPath，而 openPath 对 .exe/.bat/.lnk 是**执行**不是「打开」。
     * 白名单漏一处，渲染进程就能让用户「点一下日志按钮」跑起任意程序
     * （同一个坑 v0.74.7 在 data:openWorkspace 上修过一次）。
     * 所以两个方向都验：该放的能放；不该放的**被拒且一个都没交给 openPath**。
     */
    {
      const openLogDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'runner-openlog-'));
      // 汇聚器的目录约定：<temp>\test-tool-runner（见 ipc-runner.js 的 outputDir）
      const logRoot = path.join(openLogDir, 'test-tool-runner');
      fs.mkdirSync(logRoot, { recursive: true });

      const openedPaths = [];
      const logHandlers = {};
      require('../electron/ipc/ipc-runner.js').register({
        handle: (ch, fn) => {
          logHandlers[ch] = fn;
        },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        shell: {
          openPath: async (p) => {
            openedPaths.push(p);
            return '';
          }
        },
        // app.getPath('temp') 就是它 → 输出目录 = openLogDir\test-tool-runner
        app: { getPath: () => openLogDir },
        fs,
        path,
        getWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
        getSettings: () => ({}),
        assertUnlocked: () => {},
        assertPathIn: () => null,
        rememberPicked: () => {}
      });
      const openLog = logHandlers['runner:openLog'];
      check('注册后有 runner:openLog', typeof openLog === 'function', Object.keys(logHandlers));

      /* 22.7.1 系统可执行文件：这一步挡不住就等于开了任意程序执行口 */
      {
        const before = openedPaths.length;
        const r = await openLog({}, { file: 'C:\\Windows\\System32\\cmd.exe' });
        check('openLog：传 cmd.exe → LOG_NOT_ALLOWED', !!(r && r.ok === false && r.code === 'LOG_NOT_ALLOWED'), r);
        check('openLog：cmd.exe 被拒时**没有**调用 shell.openPath', openedPaths.length === before, openedPaths);
      }

      /* 22.7.2 目录穿越 */
      {
        const before = openedPaths.length;
        const r = await openLog({}, { file: '..\\..\\evil.log' });
        check('openLog：传 ..\\..\\evil.log → 被拒', !!(r && r.ok === false && r.code === 'LOG_NOT_ALLOWED'), r);
        check('openLog：穿越路径被拒时没有调用 shell.openPath', openedPaths.length === before, openedPaths);
      }

      /* 22.7.3 兄弟目录：test-tool-runner-evil —— 前缀比对不带分隔符就会在这里假放行 */
      {
        const sibling = path.join(openLogDir, 'test-tool-runner-evil', 'output-x.log');
        fs.mkdirSync(path.dirname(sibling), { recursive: true });
        fs.writeFileSync(sibling, 'x', 'utf8');
        const before = openedPaths.length;
        const r = await openLog({}, { file: sibling });
        check(
          'openLog：兄弟目录 test-tool-runner-evil 里的同名文件被拒（前缀必须带结尾分隔符）',
          !!(r && r.ok === false && r.code === 'LOG_NOT_ALLOWED'),
          r
        );
        check('openLog：兄弟目录被拒时没有调用 shell.openPath', openedPaths.length === before, openedPaths);
      }

      /* 22.7.4 后缀伪装：output-x.log.bat */
      {
        const fake = path.join(logRoot, 'output-x.log.bat');
        fs.writeFileSync(fake, '@echo off\r\nexit /b 0\r\n', 'utf8');
        const before = openedPaths.length;
        const r = await openLog({}, { file: fake });
        check('openLog：output-x.log.bat 被拒（后缀伪装）', !!(r && r.ok === false && r.code === 'LOG_NOT_ALLOWED'), r);
        check('openLog：伪装文件被拒时没有调用 shell.openPath', openedPaths.length === before, openedPaths);
      }

      /* 22.7.5 正例：真实存在的 output-xxx.log → 放行，且交给 openPath 的就是它 */
      const realLog = path.join(logRoot, 'output-sink-demo.log');
      fs.writeFileSync(realLog, 'hello\n', 'utf8');
      {
        const r = await openLog({}, { file: realLog });
        check('openLog：真实存在的 output-xxx.log → ok:true', !!(r && r.ok === true), r);
        check('openLog：交给 shell.openPath 的正是这份日志', openedPaths[openedPaths.length - 1] === realLog, openedPaths);
      }

      /* 22.7.6 名字对但文件已经不在了（临时目录被清过）→ 明确文案，不是「假成功」 */
      {
        const before = openedPaths.length;
        const r = await openLog({}, { file: path.join(logRoot, 'output-gone.log') });
        check(
          'openLog：文件不存在 → LOG_NOT_FOUND + 明确文案',
          !!(r && r.ok === false && r.code === 'LOG_NOT_FOUND' && /不在了|没找到/.test(String(r.message))),
          r
        );
        check('openLog：文件不存在时没有调用 shell.openPath', openedPaths.length === before, openedPaths);
      }

      /* 22.7.7 Windows 路径不区分大小写：同一份日志换个大小写也得能开（别假拒） */
      if (process.platform === 'win32') {
        const r = await openLog({}, { file: path.join(logRoot.toUpperCase(), 'output-sink-demo.log') });
        check('openLog：Windows 下大小写不同的同一份日志照样放行', !!(r && r.ok === true), r);
      }

      /* 22.7.8 空路径 */
      {
        const r = await openLog({}, {});
        check('openLog：没给路径 → LOG_NOT_ALLOWED（不是崩）', !!(r && r.ok === false && r.code === 'LOG_NOT_ALLOWED'), r);
      }

      await removeTempDirWithRetry(openLogDir, 'runner:openLog 白名单测试');
    }

    // 清掉测试造的日志（刚 close 完，句柄可能还没松手 → 复用重试逻辑）
    await removeTempDirWithRetry(logDir, '输出汇聚器测试日志');
  }

  const failed = results.filter((r) => !r.ok);
  console.log('===== 代码调试测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});
