'use strict';
/**
 * 「页面元素 → 代码生成」的联动对齐（v0.72）。
 *
 * ============================================================
 * 为什么要有这一套
 * ============================================================
 * 页面元素模块在 v0.66~v0.71 连改了 6 版（过滤后缀 / raw 原生表达式 /
 * 跨行解析 / 扩展伪类 / 详情页复制）。每一次都只改了「录入」和「实时校验」，
 * **没人回头看「生成」那边跟没跟上」** —— 这次顺着 OpenAPI 的活顺带查了一遍，
 * 挖出两个真问题：
 *
 *   1. **raw 模式下漏 import**：`hasRole` 只按 `mode === 'role'` 判断，
 *      但 raw 的代码里也可能写 `AriaRole.BUTTON` / `PlaywrightAssertions.assertThat(...)`，
 *      结果生成的 .java 里少了那条 import → 编译不过。
 *      （同一处 bug 在 shared/codegen.js 的 POM 和 shared/uiStepGen.js 的积木里各有一份）
 *
 *   2. **raw 静默跨语言**：raw 存的是整段代码（通常从 codegen 抄的 Java 写法），
 *      切到 Python 时被原样输出 —— 生成的 .py 里赫然是
 *      `page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions()...)`。
 *      语法就错的代码比报错更糟（报错至少让人停下来）。
 *
 * 这一套守：**生成器对元素新能力的处理**（import 补齐 + 跨语言警告），
 * 而不是「某个字符串长什么样」。
 */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const codegen = require(path.join(ROOT, 'shared', 'codegen.js'));
const uiGen = require(path.join(ROOT, 'shared', 'uiStepGen.js'));

const RAW_JAVA = 'page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("x"))';

/** 从生成的 Java 里取 import 行 */
const importsOf = (code) =>
  String(code || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.indexOf('import ') === 0);

/* ============================================================
 * 一、POM 生成：raw 用到的类要补 import
 * ============================================================ */

{
  const gen = (elements) => codegen.generate('playwright-java', { page: { name: '测试页', elements } });
  const withRaw = (selector) => gen([{ name: 'el', mode: 'raw', selector }]);

  // AriaRole
  const r1 = withRaw(RAW_JAVA);
  check(
    'POM：raw 用了 AriaRole → 补 options.AriaRole import',
    importsOf(r1.code).some((l) => l.indexOf('com.microsoft.playwright.options.AriaRole') >= 0),
    importsOf(r1.code)
  );

  // PlaywrightAssertions
  const r2 = withRaw('PlaywrightAssertions.assertThat(page.locator("#x")).isVisible()');
  check(
    'POM：raw 用了 PlaywrightAssertions → 补 assertions.PlaywrightAssertions import',
    importsOf(r2.code).some((l) => l.indexOf('com.microsoft.playwright.assertions.PlaywrightAssertions') >= 0),
    importsOf(r2.code)
  );

  // 不回退：role 模式仍然补
  const r3 = gen([{ name: 'btn', mode: 'role', selector: 'button:登录' }]);
  check(
    'POM：role 模式仍然补 AriaRole import（不回退）',
    importsOf(r3.code).some((l) => l.indexOf('options.AriaRole') >= 0),
    importsOf(r3.code)
  );

  // 不多补：纯 css 不该出现 AriaRole
  const r4 = gen([{ name: 'a', mode: 'css', selector: '#a' }]);
  check(
    'POM：纯 css 元素不 import AriaRole（不产生没用的 import）',
    !importsOf(r4.code).some((l) => l.indexOf('AriaRole') >= 0),
    importsOf(r4.code)
  );

  // 词边界：BrowserContext 不该顺带 import Browser
  const r5 = withRaw('page.context().newPage()');
  const imp5 = importsOf(r5.code);
  check(
    'POM：import 扫描有词边界（BrowserContext 不会顺带 import Browser）',
    !(imp5.some((l) => /\.Browser;/.test(l)) && !imp5.some((l) => /\.BrowserContext;/.test(l))),
    imp5
  );
}

/* ============================================================
 * 二、POM 生成：raw 跨语言要警告
 * ============================================================ */

{
  const page = {
    name: '测试页',
    elements: [
      { name: 'ok', mode: 'css', selector: '#a' },
      { name: 'rawEl', mode: 'raw', selector: RAW_JAVA }
    ]
  };

  const java = codegen.generate('playwright-java', { page });
  check('POM：Java 目标下 raw 不报警（Java 写法对 Java 是对的）', (java.warnings || []).length === 0, java.warnings);

  const py = codegen.generate('playwright-python', { page });
  check('POM：Python 目标下 raw 报警（原样输出会语法错）', (py.warnings || []).length >= 1, py.warnings);
  check(
    'POM：警告文案说清「原样输出」',
    (py.warnings || []).some((w) => w.indexOf('原样输出') >= 0),
    py.warnings
  );
  check(
    'POM：Python 产物文件头有醒目提醒（不只是界面弹一下）',
    String(py.code || '').indexOf('⚠️') >= 0 && String(py.code || '').indexOf('原生表达式') >= 0,
    String(py.code || '').slice(0, 300)
  );

  // 没有 raw 的页面不该出警告
  const clean = codegen.generate('playwright-python', {
    page: { name: '干净页', elements: [{ name: 'a', mode: 'css', selector: '#a' }] }
  });
  check('POM：没有 raw 的页面在 Python 下不报警', (clean.warnings || []).length === 0, clean.warnings);
}

/* ============================================================
 * 三、积木生成：同一处 bug 的两份实现都要修
 * ============================================================ */

{
  const step = (mode, selector, lang) =>
    uiGen.generateSteps({
      lang,
      pomMode: 'none',
      steps: [{ actionId: 'click', params: { el: 'el' }, elementMode: mode, elementSelector: selector }]
    });

  const javaRaw = step('raw', RAW_JAVA, 'java');
  check(
    '积木：raw 用了 AriaRole → import 补上（以前只按 mode 判断，会漏）',
    (javaRaw.imports || []).some((i) => i.indexOf('options.AriaRole') >= 0),
    javaRaw.imports
  );

  const pyRaw = step('raw', RAW_JAVA, 'python');
  check(
    '积木：Python 目标下 raw 报警',
    (pyRaw.warnings || []).some((w) => w.indexOf('原生表达式') >= 0),
    pyRaw.warnings
  );

  const javaRole = step('role', 'button:登录', 'java');
  check(
    '积木：role 元素仍然 import AriaRole（不回退）',
    (javaRole.imports || []).some((i) => i.indexOf('options.AriaRole') >= 0),
    javaRole.imports
  );

  const javaCss = step('css', '#btn', 'java');
  check(
    '积木：css 元素不 import AriaRole（不产生没用的 import）',
    !(javaCss.imports || []).some((i) => i.indexOf('AriaRole') >= 0),
    javaCss.imports
  );
}

/* ============================================================
 * 四、元素定位能力的「三处一致」（生成 / 预览 / POM 同一个函数）
 * ============================================================ */

{
  /**
   * 这是本套件最该守的一条：**定位代码只有一个来源**。
   * 只要三处都走 previewLocatorCode，就不会出现「预览是一个样、生成是另一个样」。
   */
  const lm = require(path.join(ROOT, 'shared', 'locatorModes.js'));
  const page = {
    name: '一致性页',
    elements: [
      { name: 'a', mode: 'css', selector: '.studyList a|has-text=面向对象' },
      { name: 'b', mode: 'role', selector: 'button:登录|exact' },
      { name: 'c', mode: 'css', selector: '.row|nth=1' }
    ]
  };
  const pom = String(codegen.generate('playwright-java', { page }).code || '');

  for (const el of page.elements) {
    const expected = lm.previewLocatorCode(el.mode, el.selector, 'java');
    check('POM 里的定位语句与 previewLocatorCode 逐字一致：' + el.name, pom.indexOf(expected) >= 0, {
      expected,
      tail: pom.slice(0, 200)
    });
  }
}

/* ============================================================
 * 五、Java 包名不许漂（评审 §3.3 M5 / §3.6 A9 的遗留真 bug）
 * ============================================================
 * 这个 bug 是「两套代码各说各话」的典型：
 *   · shared/codegen.js 的四个 Java 目标把 `package` **写死在模板里**（com.test.pages 等），
 *     generate() 完全不看入参 packageName；
 *   · shared/uiStepGen.js 的 pomPackageOf(packageName) 算的是 `<用户填的包名>.pages`。
 * 用户在 CodegenPage 填了 com.test.test 之后，积木产物写
 * `import com.test.test.pages.LoginPage;`，页面对象文件里却是 `package com.test.pages;` ——
 * 同一个工程里必然编译不过（cannot find symbol）。
 *
 * 为什么以前一直没被抓到，而且门禁也抓不到：
 *   不填包名时两边都退到 com.test.pages，完全一致；
 *   而填了包名的那种情况，`import 一个不存在的包` 会被 javac 当成「缺外部依赖」放过，
 *   所以 test-generated-syntax 那套永远绿 —— **只有跨模块对账能抓到**。
 * 这一节就是那道对账：两边算出来的包名必须逐字相同。
 * ============================================================ */

{
  /** 从产物里取 `package x.y;` 的包名（取不到返回空串，让断言红得看得懂） */
  const pkgLine = (code) => {
    const m = /(?:^|\n)\s*package\s+([^\s;]+)\s*;/.exec(String(code || ''));
    return m ? m[1] : '';
  };

  /** 四个 Java 目标：key + 它该落的子包 + 一份最小可用输入 */
  const JAVA_TARGETS = [
    {
      key: 'playwright-java',
      sub: 'pages',
      input: { page: { name: 'Login', url: '/login', elements: [{ name: 'u', mode: 'css', selector: '#u' }] } }
    },
    { key: 'java-restassured', sub: 'api', input: { api: { name: 'x', method: 'GET', url: '/pet' } } },
    { key: 'pojo-java', sub: 'model', input: { json: '{"id":1}' } },
    { key: 'java-playwright-base', sub: 'base', input: {} }
  ];

  /** 用户填的包名：正是 bug 现场用的那个 */
  const USER_PKG = 'com.test.test';

  /* 1) 填了包名 → 四个目标各落 <pkg>.<子包>；页面对象那条直接和 pomPackageOf 对账 */
  for (const t of JAVA_TARGETS) {
    const r = codegen.generate(t.key, Object.assign({ packageName: USER_PKG }, t.input));
    const want = t.sub === 'pages' ? uiGen.pomPackageOf(USER_PKG) : USER_PKG + '.' + t.sub;
    check(
      '包名（' + t.key + '）：填 ' + USER_PKG + ' → package ' + want,
      !!r.ok && pkgLine(r.code) === want,
      { got: pkgLine(r.code), want: want, msg: r.message }
    );
  }

  /* 2) 不填包名 → 四个目标仍是各自的老默认值（钉住向后兼容） */
  const DEFAULTS = {
    'playwright-java': 'com.test.pages',
    'java-restassured': 'com.test.api',
    'pojo-java': 'com.test.model',
    'java-playwright-base': 'com.test.base'
  };
  for (const t of JAVA_TARGETS) {
    const r = codegen.generate(t.key, t.input);
    check(
      '包名（' + t.key + '）：不填仍是老默认 ' + DEFAULTS[t.key] + '（向后兼容不许破）',
      !!r.ok && pkgLine(r.code) === DEFAULTS[t.key],
      { got: pkgLine(r.code), msg: r.message }
    );
  }
  check(
    '不填包名 与 传空串 的产物逐字一样（兼容性不是靠猜的）',
    JAVA_TARGETS.every(
      (t) =>
        codegen.generate(t.key, t.input).code ===
        codegen.generate(t.key, Object.assign({ packageName: '' }, t.input)).code
    ),
    'diff'
  );
  check(
    '不填包名时页面对象包 == pomPackageOf(空)（两边默认值同源）',
    pkgLine(codegen.generate('playwright-java', JAVA_TARGETS[0].input).code) === uiGen.pomPackageOf(''),
    { java: pkgLine(codegen.generate('playwright-java', JAVA_TARGETS[0].input).code), pom: uiGen.pomPackageOf('') }
  );

  /* 3) 端到端：积木产物里的 POM import 必须指到页面对象**真实所在**的包 */
  {
    const pageObj = codegen.generate(
      'playwright-java',
      Object.assign({ packageName: USER_PKG }, JAVA_TARGETS[0].input)
    );
    const cls = (/public class\s+([^\s{]+)/.exec(String(pageObj.code || '')) || [])[1] || '';
    const bricks = uiGen.generateSteps({
      lang: 'java',
      pomMode: 'generated',
      pomClass: cls,
      packageName: USER_PKG,
      pageName: 'Login',
      steps: [{ actionId: 'click', params: { el: 'u' }, elementMode: 'css', elementSelector: '#u' }]
    });
    const wantImport = 'import ' + pkgLine(pageObj.code) + '.' + cls + ';';
    check(
      '积木 fileCode 的 POM import 与页面对象 package 一致（M5 漂移的正脸）',
      !!cls && String(bricks.fileCode || '').indexOf(wantImport) >= 0,
      { want: wantImport, imports: bricks.imports, pkg: pkgLine(pageObj.code) }
    );
  }

  /* 4) 已经以子包结尾就不再叠一层（com.test.pages 不许变成 com.test.pages.pages） */
  check(
    '包名：填 com.test.pages 时页面对象仍是 com.test.pages（不叠第二层）',
    pkgLine(
      codegen.generate(
        'playwright-java',
        Object.assign({ packageName: 'com.test.pages' }, JAVA_TARGETS[0].input)
      ).code
    ) === uiGen.pomPackageOf('com.test.pages'),
    pkgLine(codegen.generate('playwright-java', Object.assign({ packageName: 'com.test.pages' }, JAVA_TARGETS[0].input)).code)
  );
  check(
    '包名：填 com.test.api 时接口类不变成 com.test.api.api',
    pkgLine(codegen.generate('java-restassured', { packageName: 'com.test.api', api: JAVA_TARGETS[1].input.api }).code) ===
      'com.test.api',
    pkgLine(codegen.generate('java-restassured', { packageName: 'com.test.api', api: JAVA_TARGETS[1].input.api }).code)
  );

  /* 5) 末尾多一个点不算错（和 uiStepGen 对同一个输入给同一个答案） */
  check(
    '包名：com.test.test.（末尾多一个点）与不带点等价',
    pkgLine(codegen.generate('playwright-java', Object.assign({ packageName: 'com.test.test.' }, JAVA_TARGETS[0].input)).code) ===
      uiGen.pomPackageOf(USER_PKG),
    pkgLine(codegen.generate('playwright-java', Object.assign({ packageName: 'com.test.test.' }, JAVA_TARGETS[0].input)).code)
  );

  /* 6) 非法包名 → 返回 {ok:false, message}，而不是交一份编译不过的文件 */
  const BAD_PKGS = ['../evil', 'com..test', '.com.test', 'com .test', 'com/时间', 'com\\test', 'com.new.test', 'com;test'];
  for (const t of JAVA_TARGETS) {
    const bad = BAD_PKGS.map((p) => codegen.generate(t.key, Object.assign({ packageName: p }, t.input)));
    check(
      '包名（' + t.key + '）：非法包名一律拒绝（不产出编译不过的文件）',
      bad.every((r) => r.ok === false && /包名/.test(String(r.message || ''))) ,
      bad.map((r) => ({ ok: r.ok, msg: r.message }))
    );
  }
  check(
    '包名：拦路径穿越（../evil）后不会把 .. 带进 package 语句',
    codegen.generate('playwright-java', Object.assign({ packageName: '../evil' }, JAVA_TARGETS[0].input)).ok === false,
    'not rejected'
  );

  /* 7) 校验器本身的行为（单独导出，便于别人复用同一套规则） */
  check('isSafeJavaPackage 放行 com.test.test', codegen.isSafeJavaPackage('com.test.test') === true);
  check(
    'isSafeJavaPackage 放行中文包名（Java 允许 Unicode 标识符，和 isSafeIdent 同一取舍）',
    codegen.isSafeJavaPackage('com.测试') === true
  );
  check(
    'isSafeJavaPackage 拦空段 / 关键字 / 路径 / 空格',
    ['com..test', '.com', 'com.', 'com.new.test', '../evil', 'com/时间', 'com test', ''].every(
      (p) => codegen.isSafeJavaPackage(p) === false
    ),
    ['com..test', '.com', 'com.new.test', '../evil', 'com/时间', 'com test', '']
  );
  check(
    'javaPackageOf 是这一节被断言的那份规则来源（四个目标都有子包后缀）',
    ['page', 'api', 'model', 'base'].every((k) => !!codegen.JAVA_SUB_PACKAGE[k]),
    codegen.JAVA_SUB_PACKAGE
  );
}

/* ============================================================
 * 六、链路：界面填的包名真的能走到产物里（M5 的另一半）
 * ============================================================
 * 第五节守的是「生成器认不认 packageName」；这一节守的是
 * 「界面上填的东西有没有真的送到生成器」。
 *
 * 上一版就是断在这条链上：shared/codegen.js 已经支持 packageName 了，可
 * CodegenPage 没有输入框、ipc-codegen.js 只拼 {className,page,json,sql} ——
 * 包名在 IPC 那层就被丢掉了。于是「包名能不能改」从「模板里写死」变成了
 * 「界面上够不着」，症状一模一样（页面对象与积木产物各写各的包，同工程编译不过）。
 *
 * 这一节只认真实行为：handler 是**真注册、真调用**的（不是 grep 源码），
 * 界面那侧断「payload 里确实出现了 packageName 这个键」，以及界面自带的那份
 * 校验规则与 shared/codegen.js 逐项对账 —— 副本可以有，漂了必须红。
 * ============================================================ */

async function linkChecks() {
  const fs = require('fs');
  const os = require('os');
  const esbuild = require('esbuild');
  const pagePath = path.join(ROOT, 'src', 'pages', 'CodegenPage.tsx');
  const pageSrc = fs.readFileSync(pagePath, 'utf8');

  /** 从产物里取 `package x.y;` */
  const pkgOf = (code) => {
    const m = /(?:^|\n)\s*package\s+([^\s;]+)\s*;/.exec(String(code || ''));
    return m ? m[1] : '';
  };

  /* ---------- 6.1 IPC 层：真调 handler ---------- */
  const handlers = {};
  require(path.join(ROOT, 'electron', 'ipc', 'ipc-codegen.js')).register({
    handle: (ch, fn) => {
      handlers[ch] = fn;
    },
    // 预览不写文件、不弹框；save 的用例都显式给 dir，所以这两个桩正常不会被调到
    dialog: {
      showOpenDialog: async () => ({ canceled: true }),
      showMessageBox: async () => ({ response: 2 })
    },
    // 本节的 payload 都自带 apiData / page，不走查库那条路
    // （v0.81.0：生成前会问一次 sites 列表，所以 list 也得给，虽然本节用不到）
    store: { get: () => null, list: () => [] },
    fs,
    path,
    getWindow: () => null,
    assertUnlocked: () => {}, // 锁屏断言不是本节的事（见 test-security）
    assertPathIn: () => null, // 目录守卫同样不是本节的事（见 test-security）
    rememberPicked: () => {}
  });

  const preview = handlers['codegen:preview'];
  const save = handlers['codegen:save'];
  check(
    '链路：codegen:preview / codegen:save 都注册上了（下面断言的是真 handler，不是源码字符串）',
    typeof preview === 'function' && typeof save === 'function',
    [typeof preview, typeof save]
  );

  /*
   * 预加载那一层也要看一眼：它要是按白名单挑键（而不是整包透传），
   * 新加的 packageName 会在半路被丢掉 —— 而且界面、handler、生成器三边全绿，
   * 只有真机保存出来的文件包名不对。这种「中间层悄悄过滤」只能靠断言守着。
   */
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  check(
    '链路：preload 把整个 payload 透传（不是按白名单挑键，否则 packageName 会在半路被丢掉）',
    /codegenPreview: \(payload\) => invoke\('codegen:preview', payload\)/.test(preloadSrc) &&
      /codegenSave: \(payload\) => invoke\('codegen:save', payload\)/.test(preloadSrc),
    'payload not forwarded wholesale'
  );

  const PAGE = { name: 'Login', url: '/login', elements: [{ name: 'u', mode: 'css', selector: '#u' }] };
  const API = { name: '查宠物', method: 'GET', url: '/pet' };

  const withPkg = await preview({}, { targetKey: 'playwright-java', packageName: 'com.test.test', page: PAGE });
  check(
    '链路：预览带 com.test.test → 页面对象 package 是 com.test.test.pages',
    !!withPkg && withPkg.ok === true && pkgOf(withPkg.code) === 'com.test.test.pages',
    { got: pkgOf(withPkg.code), msg: withPkg && withPkg.message }
  );

  const noPkg = await preview({}, { targetKey: 'playwright-java', page: PAGE });
  check(
    '链路：预览不传 packageName → 仍是老默认 com.test.pages（向后兼容不许破）',
    !!noPkg && noPkg.ok === true && pkgOf(noPkg.code) === 'com.test.pages',
    { got: pkgOf(noPkg.code), msg: noPkg && noPkg.message }
  );

  const emptyPkg = await preview({}, { targetKey: 'playwright-java', packageName: '   ', page: PAGE });
  check(
    '链路：传空白串等于不传（trim 之后走默认，不会被当成一个空包名）',
    !!emptyPkg && emptyPkg.ok === true && pkgOf(emptyPkg.code) === 'com.test.pages',
    { got: pkgOf(emptyPkg.code) }
  );

  const apiPkg = await preview({}, { targetKey: 'java-restassured', packageName: 'com.test.test', apiData: API });
  check(
    '链路：接口目标同样透传（落 <pkg>.api）',
    !!apiPkg && apiPkg.ok === true && pkgOf(apiPkg.code) === 'com.test.test.api',
    { got: pkgOf(apiPkg.code), msg: apiPkg && apiPkg.message }
  );

  const pyPkg = await preview({}, { targetKey: 'python-pytest', packageName: 'com.test.test', apiData: API });
  check(
    '链路：Python 目标传了包名也不炸、产物里不出现 package 行（那边没有包的概念）',
    !!pyPkg && pyPkg.ok === true && pkgOf(pyPkg.code) === '',
    { ok: pyPkg && pyPkg.ok, pkg: pkgOf(pyPkg.code), msg: pyPkg && pyPkg.message }
  );

  const badPkg = await preview({}, { targetKey: 'playwright-java', packageName: '../evil', page: PAGE });
  check(
    '链路：非法包名到主进程也被拒（生成器是第二道闸，不产出编译不过的文件）',
    !!badPkg && badPkg.ok === false && /包名/.test(String(badPkg.message || '')),
    badPkg
  );

  /* ---------- 6.2 保存：重新生成那一路要带，inline 那一路不许覆盖 ---------- */
  const TMP = path.join(os.tmpdir(), 'tt-codegen-link-' + Date.now());
  try {
    const savedGen = await save({}, {
      targetKey: 'playwright-java',
      packageName: 'com.test.test',
      page: PAGE,
      dir: path.join(TMP, 'gen')
    });
    const savedText = savedGen && savedGen.ok && fs.existsSync(savedGen.file) ? fs.readFileSync(savedGen.file, 'utf8') : '';
    check(
      '链路：codegen:save（重新生成）落盘的 package 也带上了 packageName',
      !!savedGen && savedGen.ok === true && pkgOf(savedText) === 'com.test.test.pages',
      { ok: savedGen && savedGen.ok, pkg: pkgOf(savedText), msg: savedGen && savedGen.message }
    );

    /*
     * inline 分支（积木「保存到文件」）：传进来的 code 是**完整文件**，package 行已经在
     * 文本里。哪怕 payload 里同时塞了 packageName，写盘内容也必须和传进来的逐字一致 ——
     * 否则用户看到的面板里是一份包名、磁盘上是另一份。
     */
    const INLINE = 'package com.mine;\n\npublic class MineTest {\n}\n';
    const savedInline = await save({}, {
      targetKey: 'playwright-java',
      packageName: 'com.test.test',
      code: INLINE,
      filename: 'MineTest.java',
      dir: path.join(TMP, 'inline')
    });
    const inlineText =
      savedInline && savedInline.ok && fs.existsSync(savedInline.file) ? fs.readFileSync(savedInline.file, 'utf8') : '';
    check(
      '链路：inline（积木直接写盘）写的就是传进来的文本，不被 packageName 改写',
      !!savedInline && savedInline.ok === true && inlineText === INLINE,
      { ok: savedInline && savedInline.ok, text: inlineText.slice(0, 80), msg: savedInline && savedInline.message }
    );
    check(
      '链路：inline 产物里不会冒出界面那份包名（两份包名不许打架）',
      inlineText.indexOf('com.test.test') < 0 && inlineText.indexOf('com.mine') >= 0,
      inlineText.slice(0, 120)
    );
  } finally {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch (e) {
      /* 清理失败不影响断言结果 */
    }
  }

  /* ---------- 6.3 界面：输入框在、值真的进了 payload ---------- */
  /**
   * 从源码里切出一个函数的函数体（切到下一个顶层成员 / 注释块为止）。
   * 为什么要切函数体而不是全文 indexOf：全文里别处也可能出现 packageName，
   * 「这个请求里带没带」必须落到具体的那个 payload 上。
   */
  const fnBody = (marker) => {
    const i = pageSrc.indexOf(marker);
    if (i < 0) return '';
    const rest = pageSrc.slice(i + marker.length);
    const stop = rest.search(/\n {2}(?:\/\*|const |function |return )/);
    return stop < 0 ? rest : rest.slice(0, stop);
  };

  check(
    'CodegenPage：工具条上有受控的「包名」输入框（value / onChange 都接在 pkgInput 上）',
    /value=\{pkgInput\}/.test(pageSrc) && /onChange=\{\(e\) => setPkgInput\(e\.target\.value\)\}/.test(pageSrc),
    'no controlled input'
  );
  check(
    'CodegenPage：包名框只在有包名概念的 Java 目标下渲染（Python 不显示）',
    /const isJavaTarget = !!current && current\.lang === 'java';/.test(pageSrc) &&
      /const pkgDefault = isJavaTarget \? JAVA_DEFAULT_PACKAGES\[kind\] \|\| '' : '';/.test(pageSrc) &&
      /\{showPkgInput \? \(/.test(pageSrc),
    'visibility guard missing'
  );
  check(
    'CodegenPage：切目标不清空手填的包名',
    !/setTargetKey\(v\);[\s\S]{0,400}setPkgInput\(''\)/.test(pageSrc),
    'pkgInput reset on target switch'
  );

  const previewBody = fnBody('const doPreview = async () => {');
  const saveBody = fnBody('const doSave = async () => {');
  check(
    'CodegenPage：预览的 payload 里出现 packageName 这个键',
    /payload\.packageName\s*=/.test(previewBody) && /if \(supportsPackage\) payload\.packageName/.test(previewBody),
    previewBody.slice(0, 160)
  );
  check(
    'CodegenPage：保存的 payload 里出现 packageName 这个键',
    /payload\.packageName\s*=/.test(saveBody) && /if \(supportsPackage\) payload\.packageName/.test(saveBody),
    saveBody.slice(0, 160)
  );
  check(
    'CodegenPage：两个请求都是「包名不合格就不发」',
    /if \(!pkg\.ok\)/.test(previewBody) && /if \(!pkg\.ok\)/.test(saveBody),
    { preview: /if \(!pkg\.ok\)/.test(previewBody), save: /if \(!pkg\.ok\)/.test(saveBody) }
  );

  const bricksBody = fnBody('const doSaveBricks = async (text: string) => {');
  const bricksCall = /api\.codegenSave\(\{([\s\S]*?)\}\)/.exec(bricksBody);
  check(
    'CodegenPage：积木直接写盘那条**不发** packageName（发过去就会覆盖用户代码里的 package）',
    !!bricksCall && bricksCall[1].indexOf('packageName') < 0,
    bricksCall ? bricksCall[1] : 'codegenSave 调用没找到'
  );

  /* ---------- 6.4 三处用的是同一个实现（不再是「副本靠对账」） ---------- */
  /*
   * 这一节以前是「界面那份副本 vs shared/codegen.js 逐项对账」：合法/非法三十多例、
   * 关键字表逐个喂、落点逐项比。副本已经删了 —— 规则搬进零依赖的 shared/javaPackage.js，
   * 生成器 / uiStepGen / 渲染层 require 到的是**同一个模块对象**。
   *
   * 所以断言也换口径：「两边答案一样」在同函数的情况下是必然的，等于假绿；
   * 这里只认三件硬事实：
   *   · 界面真的从 shared/javaPackage import（不是又抄一份）；
   *   · codegen / uiStepGen / 界面拿到的是同一个函数对象（===，不是「结果碰巧相等」）；
   *   · 这个模块零依赖、能按浏览器规矩打包（否则渲染层根本 import 不了，M5 的老坑）。
   */
  const javaPkgPath = path.join(ROOT, 'shared', 'javaPackage.js');
  const javaPkgSrc = fs.readFileSync(javaPkgPath, 'utf8');
  const javaPkg = require(javaPkgPath);

  check(
    '链路：CodegenPage 从 shared/javaPackage 导入包名规则（不再是手抄副本）',
    /import\s*\{[\s\S]{0,200}?\}\s*from\s*'\.\.\/\.\.\/shared\/javaPackage'/.test(pageSrc),
    'no import from shared/javaPackage'
  );
  check(
    '链路：CodegenPage 里的副本删干净了（旧副本的函数名 / 常量名 / 切块标记都不许留）',
    pageSrc.indexOf('isSafeJavaPackageUi') < 0 &&
      pageSrc.indexOf('JAVA_KEYWORDS_UI') < 0 &&
      pageSrc.indexOf('JAVA_PKG_DEFAULT_OF_KIND') < 0 &&
      pageSrc.indexOf('包名规则（浏览器侧副本）') < 0,
    'copy still in CodegenPage'
  );
  check(
    '链路：codegen.js 与 javaPackage.js 是同一个实现（函数对象 ===，不是结果碰巧一样）',
    codegen.isSafeJavaPackage === javaPkg.isSafeJavaPackage &&
      codegen.javaPackageOf === javaPkg.javaPackageOf &&
      codegen.JAVA_SUB_PACKAGE === javaPkg.JAVA_SUB_PACKAGE,
    {
      isSafe: codegen.isSafeJavaPackage === javaPkg.isSafeJavaPackage,
      javaPackageOf: codegen.javaPackageOf === javaPkg.javaPackageOf,
      subPkg: codegen.JAVA_SUB_PACKAGE === javaPkg.JAVA_SUB_PACKAGE
    }
  );
  /*
   * 零依赖这条要**去掉注释再看**：这个文件头的注释里就写着 `require('ejs')`（讲为什么搬出来），
   * 直接 grep 全文会把这句注释当成依赖。
   */
  const javaPkgCode = javaPkgSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  check(
    '链路：javaPackage.js 零依赖（去掉注释后没有 require / import，渲染层 import 它不会把 fs 拖进包）',
    !/\brequire\s*\(/.test(javaPkgCode) && !/^\s*import\s/m.test(javaPkgCode),
    'javaPackage.js has dependencies'
  );
  {
    /*
     * 光 grep 源码还不够硬：真拿 esbuild 按浏览器的规矩打一遍。
     * 谁又偷偷 require('fs') / 引了 ejs，这里当场红 —— 而不是等到 build.mjs --preview 才发现。
     * uiStepGen 一起打：它现在 require 了 javaPackage，必须仍然能进浏览器包。
     */
    const browserBuild = (file) => {
      try {
        esbuild.buildSync({
          entryPoints: [file],
          bundle: true,
          platform: 'browser',
          format: 'iife',
          write: false,
          logLevel: 'silent'
        });
        return { ok: true, message: '' };
      } catch (e) {
        return { ok: false, message: String((e && e.message) || e) };
      }
    };
    const jpBuild = browserBuild(javaPkgPath);
    check('链路：shared/javaPackage.js 能按 --platform=browser 打包（零依赖自证）', jpBuild.ok, jpBuild.message);
    const uiBuild = browserBuild(path.join(ROOT, 'shared', 'uiStepGen.js'));
    check(
      '链路：shared/uiStepGen.js 拉上 javaPackage 后仍能进浏览器包（没偷偷引入 fs）',
      uiBuild.ok,
      uiBuild.message
    );
  }
  {
    /* uiStepGen 的包名不再自己拼：pomPackageOf 的答案必须等于 javaPackageOf('page', …) */
    const BASES = ['', 'com.acme', 'com.test.pages', 'com.acme.', 'com.测试'];
    const pomMismatch = BASES.map((b) => ({
      b,
      pom: uiGen.pomPackageOf(b),
      of: javaPkg.javaPackageOf('page', b).pkg
    })).filter((r) => r.pom !== r.of);
    check(
      '链路：uiStepGen.pomPackageOf 直接走 javaPackageOf（页面对象包与积木 import 同源）',
      pomMismatch.length === 0,
      pomMismatch
    );
  }
  check(
    '链路：四个默认包由 root + 子包后缀算出来，与 javaPackageOf(kind, "") 逐字一致',
    ['page', 'api', 'model', 'base'].every(
      (k) => javaPkg.JAVA_DEFAULT_PACKAGES[k] === javaPkg.javaPackageOf(k, '').pkg
    ),
    javaPkg.JAVA_DEFAULT_PACKAGES
  );

  /*
   * 关键字表还在（只是不在 codegen 里了）：从 javaPackage.js 的源码里抽出来逐个喂。
   * 手写样本永远抽不全 51 个，抽表才是真的「少一个 / 多一个当场红」。
   */
  const kwBlock = /const JAVA_KEYWORDS = new Set\(\[([\s\S]*?)\]\);/.exec(javaPkgSrc);
  const kwList = kwBlock ? (kwBlock[1].match(/'[a-z]+'/g) || []).map((s) => s.slice(1, -1)) : [];
  check('链路：从 javaPackage.js 抽到关键字表（抽不到说明那行被改写了）', kwList.length >= 50, kwList.length);
  check(
    '链路：每个 Java 关键字在包名里都被判非法（' + kwList.length + ' 个逐个喂）',
    kwList.every((kw) => javaPkg.isSafeJavaPackage('com.' + kw + '.x') === false),
    kwList.filter((kw) => javaPkg.isSafeJavaPackage('com.' + kw + '.x'))
  );

  /* ---------- 6.5 界面这一份包名真的喂到两个积木面板（M5 的最后一米） ---------- */
  check(
    'CodegenPage：包名框在积木视图里也显示（它是这一页唯一的包名来源）',
    /const showPkgInput = supportsPackage;/.test(pageSrc) && /\{showPkgInput \? \(/.test(pageSrc),
    'visibility guard missing'
  );
  check(
    'CodegenPage：同一个包名值喂给 BricksPanel 与 ApiBricksPanel（不许两份 state）',
    (pageSrc.match(/packageName=\{panelPackage\}/g) || []).length === 2,
    'panel packageName prop missing'
  );

  /* ---------- 6.5.1 验收口径：com.acme 从页面一路走到积木产物 + 页面对象 ---------- */
  {
    /*
     * 「页面填 com.acme → 积木 fileCode 里是 import com.acme.pages.XxxPage;
     *   而后端生成的页面对象写 package com.acme.pages;」
     * 两头都真跑一遍，不是比字符串有没有出现。
     */
    const PAGE_IN = {
      page: { name: 'Login', url: '/login', elements: [{ name: 'u', mode: 'css', selector: '#u' }] }
    };
    const pageObj = codegen.generate('playwright-java', Object.assign({ packageName: 'com.acme' }, PAGE_IN));
    const cls = (/public class\s+([^\s{]+)/.exec(String(pageObj.code || '')) || [])[1] || '';
    const bricksFile = uiGen.generateSteps({
      lang: 'java',
      pomMode: 'generated',
      pomClass: cls,
      packageName: 'com.acme',
      pageName: 'Login',
      steps: [{ actionId: 'click', params: { el: 'u' }, elementMode: 'css', elementSelector: '#u' }]
    }).fileCode;
    check(
      '验收：com.acme → 页面对象 package com.acme.pages；积木 fileCode import com.acme.pages.' + cls + ';',
      !!cls && pkgOf(pageObj.code) === 'com.acme.pages' && String(bricksFile).indexOf('import com.acme.pages.' + cls + ';') >= 0,
      {
        pagePkg: pkgOf(pageObj.code),
        cls,
        imports: String(bricksFile)
          .split('\n')
          .filter((l) => l.indexOf('import ') === 0)
      }
    );
  }

  /* ---------- 6.6 规则本身：合法 / 非法 / 落点 / 边界（都打在唯一实现上） ---------- */
  const OK_SAMPLES = ['com.test.test', 'com.test.pages', 'com.测试', 'a', 'a.b.c', '_x.y', '$x.y'];
  const BAD_SAMPLES = [
    'com.test.test.123a', // 段首是数字
    'com..test',
    '.com',
    'com.',
    'com .test',
    'com/test',
    'com\\test',
    'com;test',
    'com:test',
    'com..',
    '../evil',
    'com.test.test.', // 末尾多点：isSafeJavaPackage 本身判非法（削点在 javaPackageOf 那层）
    'com.new.test',
    'com.class.x',
    'com.int',
    'com.null.x',
    'com.true',
    'com.void',
    'package.com',
    '',
    '   '
  ];
  check(
    '链路：合法包名放行（' + OK_SAMPLES.length + ' 例，含中文 / $ / _ / 单段）',
    OK_SAMPLES.every((p) => javaPkg.isSafeJavaPackage(p) === true),
    OK_SAMPLES.filter((p) => javaPkg.isSafeJavaPackage(p) !== true)
  );
  check(
    '链路：非法包名一律拒（' + BAD_SAMPLES.length + ' 例：空段 / 关键字 / 路径 / 空格 / 末尾点）',
    BAD_SAMPLES.every((p) => javaPkg.isSafeJavaPackage(p) === false),
    BAD_SAMPLES.filter((p) => javaPkg.isSafeJavaPackage(p) !== false)
  );

  /* 四个目标的落点：位置 + 不叠层 + 末尾多一个点 + 默认 */
  const kindOf = (key) => ((codegen.listTargets() || []).find((t) => t && t.key === key) || {}).kind;
  const PKG_CASES = [
    ['playwright-java', 'com.test.test', 'com.test.test.pages'],
    ['playwright-java', 'com.test.pages', 'com.test.pages'], // 已经带子包：不叠第二层
    ['playwright-java', 'com.test.test.', 'com.test.test.pages'], // 末尾多点
    ['playwright-java', '', 'com.test.pages'],
    ['playwright-java', 'com.测试', 'com.测试.pages'],
    ['java-restassured', 'com.test.test', 'com.test.test.api'],
    ['java-restassured', 'com.test.api', 'com.test.api'],
    ['pojo-java', 'x.y', 'x.y.model'],
    ['java-playwright-base', 'com.acme.base', 'com.acme.base']
  ];
  const pkgMismatch = PKG_CASES.map(([key, base, want]) => {
    const res = javaPkg.javaPackageOf(kindOf(key), base);
    return { key, base, got: res.ok ? res.pkg : '(拒绝)', want };
  }).filter((r) => r.got !== r.want);
  check(
    '链路：四个目标的落点（含不叠层 / 末尾点 / 默认）—— ' + PKG_CASES.length + ' 例',
    pkgMismatch.length === 0,
    pkgMismatch
  );

  /* 非法输入：规则层拒绝 ⇔ 生成器拒绝（同一道闸，不给出「凑合能编译」的文件） */
  const BAD_INPUTS = ['../evil', 'com..test', '.com.test', 'com test', 'com/new', 'com.new.test', 'com;x'];
  const gateMismatch = BAD_INPUTS.filter((p) => {
    const modOk = javaPkg.javaPackageOf('page', p).ok;
    const genOk = codegen.generate('playwright-java', { packageName: p, page: PAGE }).ok;
    return modOk !== false || genOk !== false;
  });
  check(
    '链路：非法包名在规则层与生成器层都被拒（同一批 ' + BAD_INPUTS.length + ' 例）',
    gateMismatch.length === 0,
    gateMismatch
  );
  check(
    '链路：留空 = 默认（规则层给 ok + explicit=false，请求里就是「不带包名」）',
    javaPkg.javaPackageOf('page', '').ok === true &&
      javaPkg.javaPackageOf('page', '').explicit === false &&
      javaPkg.javaPackageOf('page', '').pkg === 'com.test.pages',
    javaPkg.javaPackageOf('page', '')
  );
  check(
    '链路：末尾多一个点算合法（削点在 javaPackageOf 那层，用户不白挨一次红）',
    javaPkg.javaPackageOf('page', 'com.test.test.').ok === true &&
      javaPkg.javaPackageOf('page', 'com.test.test.').pkg === 'com.test.test.pages' &&
      codegen.generate('playwright-java', { packageName: 'com.test.test.', page: PAGE }).ok === true,
    javaPkg.javaPackageOf('page', 'com.test.test.')
  );
}

/* ============================================================
 * 七、元素名治理：中文名 / 重名 / 关键字 不许再产出坏代码（P1）
 * ============================================================
 * 修复前的实测输入（用户报的原始 case）：
 *   [{name:'用户名输入框',selector:'#u'}, {name:'Login',selector:'#a'}, {name:'login',selector:'#b'}]
 * Java 生成 `public Locator 框()` + 两个 `public Locator login()`（编译不过），
 * Python 生成两个 `def login`（后者覆盖前者，第一个元素静默消失），
 * 而且 warnings 是空数组 —— 前端 doSave 会直接把它写进磁盘。
 */
{
  const ELS = [
    { name: '用户名输入框', selector: '#u' },
    { name: 'Login', selector: '#a' },
    { name: 'login', selector: '#b' }
  ];
  const java = codegen.generate('playwright-java', { page: { name: 'login', url: '/login', elements: ELS } });
  const py = codegen.generate('playwright-python', { page: { name: 'login', url: '/login', elements: ELS } });

  const javaNames = (String(java.code || '').match(/public Locator (\w+)\(\)/g) || []).map((s) => s.slice('public Locator '.length, -2));
  const pyNames = (String(py.code || '').match(/def (\w+)\(self\) -> Locator/g) || []).map((s) => s.slice(4, -17));

  check('P1：中文名不再被 camel 削成一个字（Java）', javaNames[0] === 'el1', javaNames);
  check('P1：Java 三个元素就是三个不同方法（重名不会被覆盖）', new Set(javaNames).size === 3, javaNames);
  check('P1：Python 三个元素就是三个不同方法（后者不再覆盖前者）', new Set(pyNames).size === 3 && pyNames.length === 3, pyNames);
  check('P1：重名自动加后缀 login / login2', javaNames[1] === 'login' && javaNames[2] === 'login2', javaNames);
  check(
    'P1：Java 与 Python 两个目标的方法名一致（同一份 elements 构造）',
    javaNames.join(',') === pyNames.join(','),
    { javaNames, pyNames }
  );

  /* 改名必须说清楚：每条都带行号 + 原名 + 改成什么（前端 warnings 通道直接展示） */
  const warns = java.warnings || [];
  check('P1：改名有 warnings 回报（不再静默）', warns.length === 3, warns);
  check('P1：中文名那条说清了行号与原名', warns.some((w) => w.indexOf('第 1 个元素「用户名输入框」') >= 0 && w.indexOf('el1') >= 0), warns);
  check('P1：重名那条指出和谁撞了', warns.some((w) => w.indexOf('第 3 个元素「login」和第 2 个元素重名') >= 0 && w.indexOf('login2') >= 0), warns);
  check('P1：Python 目标给同一批 warnings', (py.warnings || []).length === warns.length, py.warnings);

  /* 原名字必须留在注释里，否则代码里只剩 el1/el2，用户对不上台账 */
  check('P1：被改名的元素把原名写进注释（Java）', String(java.code).indexOf('原元素名：用户名输入框') >= 0, 'no origName');
  check('P1：被改名的元素把原名写进注释（Python）', String(py.code).indexOf('原元素名：用户名输入框') >= 0, 'no origName');

  /* 关键字：`class` 不能直接当方法名（Java 编译不过 / Python 语法错） */
  const kw = codegen.generate('playwright-java', { page: { name: 'kw', url: '/k', elements: [{ name: 'class', selector: '#c' }] } });
  check('P1：关键字元素名补下划线（class → class_）', /public Locator class_\(\)/.test(String(kw.code)), String(kw.code).slice(0, 400));
  check('P1：关键字改名也有警告', (kw.warnings || []).some((w) => w.indexOf('关键字') >= 0), kw.warnings);

  /* 后缀本身也会撞上后面元素自己起的名字：[login, login, login2] */
  const nest = codegen.generate('playwright-java', {
    page: { name: 'n', url: '/n', elements: [{ name: 'login', selector: '#1' }, { name: 'login', selector: '#2' }, { name: 'login2', selector: '#3' }] }
  });
  const nestNames = (String(nest.code || '').match(/public Locator (\w+)\(\)/g) || []).map((s) => s.slice('public Locator '.length, -2));
  check('P1：自动后缀撞上后面的原名字时也保持唯一（login/login/login2）', new Set(nestNames).size === 3 && nestNames.length === 3, nestNames);

  /* 合法名字一个都不能动（不能为了修 bug 把正常路径改坏） */
  const ok = codegen.generate('playwright-java', {
    page: { name: 'ok', url: '/o', elements: [{ name: 'usernameInput', selector: '#u', desc: '用户名' }, { name: 'submitBtn', selector: '#s' }] }
  });
  check(
    'P1：合法名字保持原样、不产生任何警告',
    /public Locator usernameInput\(\)/.test(String(ok.code)) && /public Locator submitBtn\(\)/.test(String(ok.code)) && (ok.warnings || []).length === 0,
    { warnings: ok.warnings, names: String(ok.code).match(/public Locator \w+\(\)/g) }
  );
}

/* ============================================================
 * 说话
 * ============================================================ */
function report() {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log('  FAIL  ' + r.name + '  -> ' + r.extra);
  console.log('');
  console.log((results.length - failed.length) + '/' + results.length + ' passed' + (failed.length ? '，' + failed.length + ' 项失败' : ''));
  process.exit(failed.length ? 1 : 0);
}

linkChecks().then(report, (e) => {
  // 链路那一节自己跑挂了也要说清楚，别让整份套件静默退出 0
  check('六、链路 这一节本身没炸', false, String((e && e.stack) || e));
  report();
});

