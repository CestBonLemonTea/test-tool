'use strict';
/**
 * 积木式动作拼装：动作库 + 步骤生成器 + 前端积木区。
 *
 * 这个套件不只做「源码里有没有这个词」的守卫：
 *   1. 动作库是纯数据，逐条校验模板占位符和参数定义对得上（能抓 `%text%` 写成 `%txt%` 的拼写错误）；
 *   2. 生成器**真跑**：把同一组步骤分别按 none / generated / existing 生成 Java / Python，
 *      逐字比对产物，并验证定位器确实复用了 shared/locatorModes.js（不是又写了一套）；
 *   3. 前端用 esbuild 把 TSX 转成 CJS + 一个极小的 hooks 运行时**真渲染**：
 *      切生成目标 → 积木区只在该目标下出现 → 点积木 → 填参数 → 加步骤 → 结果 textarea 出代码。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const CODEGEN = path.join(ROOT, 'src', 'pages', 'CodegenPage.tsx');
const BRICKS = path.join(ROOT, 'src', 'components', 'ui-bricks', 'BricksPanel.tsx');
const ACTION_MODAL = path.join(ROOT, 'src', 'components', 'ui-bricks', 'ActionParamModal.tsx');

const {
  UI_ACTIONS,
  UI_ACTION_CATEGORIES,
  UI_PARAM_TYPES,
  actionById,
  actionsByCategory
} = require('../shared/uiActions.js');
const gen = require('../shared/uiStepGen.js');

/* ============================================================
 * 一、动作库
 * ============================================================ */

check('动作库至少 13 个动作', UI_ACTIONS.length >= 13, UI_ACTIONS.length);
check(
  '每个动作都有 id/category/name/params/java/python',
  UI_ACTIONS.every(
    (a) =>
      a &&
      typeof a.id === 'string' &&
      a.id &&
      typeof a.category === 'string' &&
      typeof a.name === 'string' &&
      Array.isArray(a.params) &&
      typeof a.java === 'string' &&
      typeof a.python === 'string'
  ),
  UI_ACTIONS.filter((a) => !(a.id && a.category && a.name && a.params && a.java && a.python)).map((a) => a.id)
);
check(
  '动作 id 唯一',
  new Set(UI_ACTIONS.map((a) => a.id)).size === UI_ACTIONS.length,
  UI_ACTIONS.map((a) => a.id)
);
check(
  '每个动作的分类都在 UI_ACTION_CATEGORIES 里',
  UI_ACTIONS.every((a) => UI_ACTION_CATEGORIES.some((c) => c.key === a.category)),
  UI_ACTIONS.filter((a) => !UI_ACTION_CATEGORIES.some((c) => c.key === a.category)).map((a) => a.id)
);
check(
  // v0.59 顺序：导航打头（流程得先开页面），工具垫尾（它们是补充手法，不是业务动作）
  '分类顺序是 导航/断言/鼠标/键盘/表单/等待/工具',
  UI_ACTION_CATEGORIES.map((c) => c.key).join(',') === 'nav,assert,mouse,keyboard,form,wait,tool',
  UI_ACTION_CATEGORIES.map((c) => c.key)
);
check(
  '每个分类至少有一个动作',
  UI_ACTION_CATEGORIES.every((c) => UI_ACTIONS.some((a) => a.category === c.key)),
  UI_ACTION_CATEGORIES.map((c) => c.key)
);
check(
  '参数 type 只能是 element/text/number/boolean/select',
  UI_ACTIONS.every((a) => (a.params || []).every((p) => UI_PARAM_TYPES.indexOf(p.type) >= 0)),
  UI_ACTIONS.flatMap((a) =>
    (a.params || []).filter((p) => UI_PARAM_TYPES.indexOf(p.type) < 0).map((p) => a.id + '.' + p.key + ':' + p.type)
  )
);
/**
 * 纯注释模板（v0.76.2 起「退出 iframe」就是），语言风格校验要放行。
 *
 * 原来的断言是「Java 模板必须以 ; 或 } 收尾」—— 对纯注释来说这条没有意义：
 * 注释不是语句，没有可分号收尾的东西。但放行不能变成「随便写」，
 * 所以加了三个约束：必须**两门都是**纯注释（不能一边语句一边注释）、
 * 注释符要用对（Java `//`、Python `#`）、而且整体仍不许出现分号收尾。
 */
const commentOnly = (src, marker) =>
  String(src)
    .trim()
    .split('\n')
    .every((l) => l.trim().startsWith(marker));
check(
  '两门语言模板风格不同（Java 语句带分号或块尾 }，Python 不带分号）',
  UI_ACTIONS.every((a) => {
    const jc = commentOnly(a.java, '//');
    const pc = commentOnly(a.python, '#');
    if (jc || pc) return jc && pc && !a.python.trim().endsWith(';');
    return /[;}]\s*$/.test(a.java.trim()) && !a.python.trim().endsWith(';');
  }),
  UI_ACTIONS.filter((a) => {
    const jc = commentOnly(a.java, '//');
    const pc = commentOnly(a.python, '#');
    if (jc || pc) return !(jc && pc) || a.python.trim().endsWith(';');
    return !/[;}]\s*$/.test(a.java.trim()) || a.python.trim().endsWith(';');
  }).map((a) => a.id)
);

/** 逐条动作校验模板里的 %key% 都在 params 里定义过（拼写错误在这里现形） */
for (const a of UI_ACTIONS) {
  const defined = new Set((a.params || []).map((p) => p.key));
  const used = [];
  const src = String(a.java) + ' ' + String(a.python);
  const re = /%([A-Za-z0-9_]+)%/g;
  let m;
  while ((m = re.exec(src))) used.push(m[1]);
  const missing = used.filter((k) => !defined.has(k));
  check(`模板占位符都有参数定义：${a.name}`, missing.length === 0, missing);
}

check(
  '有参数的动作要真用上参数；无参数动作（刷新 / 暂停 / 清 cookie）不许留占位符',
  UI_ACTIONS.every((a) => {
    const hasParams = (a.params || []).length > 0;
    const hasPh = /%[A-Za-z0-9_]+%/.test(a.java) || /%[A-Za-z0-9_]+%/.test(a.python);
    return hasParams === hasPh;
  }),
  UI_ACTIONS.filter((a) => {
    const hasParams = (a.params || []).length > 0;
    const hasPh = /%[A-Za-z0-9_]+%/.test(a.java) || /%[A-Za-z0-9_]+%/.test(a.python);
    return hasParams !== hasPh;
  }).map((a) => a.id)
);

/**
 * v0.59：多行模板（循环 / 连续两句）必须逐行缩进 ——
 * 只缩第一行的话，后面的语句会掉到方法体外面，生成出来的代码根本跑不了。
 */
{
  const r = gen.generateSteps({
    steps: [
      { actionId: 'goto', params: { url: '/login' } },
      { actionId: 'refresh-interval', params: { count: 3, ms: 2000 } },
      { actionId: 'close-context', params: {} }
    ],
    lang: 'java',
    pomMode: 'none',
    pageName: '登录页'
  });
  const bodyLines = r.code.split('\n').filter((l) => l.trim());
  check(
    '多行积木在 Java 里逐行缩进（循环体 / 连续语句都在方法内）',
    bodyLines.some((l) => l === '    for (int i = 0; i < 3; i++) {') &&
      bodyLines.some((l) => l === '        page.reload();') &&
      bodyLines.some((l) => l === '    context.close();') &&
      bodyLines[bodyLines.length - 1] === '}',
    r.code
  );

  const p = gen.generateSteps({
    steps: [
      { actionId: 'goto', params: { url: '/login' } },
      { actionId: 'refresh-interval', params: { count: 2, ms: 500 } },
      { actionId: 'close-context', params: {} }
    ],
    lang: 'python',
    pomMode: 'none',
    pageName: '登录页'
  });
  const pyLines = p.code.split('\n');
  check(
    '多行积木在 Python 里逐行缩进（for 体内 8 空格，语句 4 空格）',
    pyLines.indexOf('    for _ in range(2):') >= 0 &&
      pyLines.indexOf('        self.page.reload()') >= 0 &&
      pyLines.indexOf('    self.context.close()') >= 0,
    p.code
  );
}

check(
  'v0.59 新增的分类都在（表单 / 工具）',
  UI_ACTION_CATEGORIES.some((c) => c.key === 'form') && UI_ACTION_CATEGORIES.some((c) => c.key === 'tool'),
  UI_ACTION_CATEGORIES.map((c) => c.key)
);
check(
  'v0.63：数量比较断言在（大于 / 小于 / 不等于，且 == 交给「断言数量」）',
  (() => {
    const a = actionById('assert-count-op');
    if (!a) return false;
    const op = (a.params || []).find((p) => p.key === 'op');
    const ops = (op && op.options ? op.options : []).map((o) => o.value);
    return ops.join(',') === '>,>=,<,<=,!=' && !ops.includes('==');
  })(),
  (actionById('assert-count-op') || {}).params
);
check(
  'v0.59 的工具类积木齐了（刷新 / 定时刷新 / 截图 / 调试暂停 / 滚动 / 清 cookie / 退出并清空）',
  ['reload', 'refresh-interval', 'screenshot', 'pause', 'scroll-to', 'clear-cookies', 'close-context'].every(
    (id) => actionById(id)
  ),
  ['reload', 'refresh-interval', 'screenshot', 'pause', 'scroll-to', 'clear-cookies', 'close-context'].filter(
    (id) => !actionById(id)
  )
);

/* ============================================================
 * 一之二、v0.61：代码注释（每步一行人话）+ 毫秒灰字换算
 * ============================================================ */
{
  const { summaryOf, UI_SUMMARY_TEMPLATES, msHint } = require('../shared/uiActions.js');

  check(
    '每个动作都能算出非空摘要（新加动作忘了配模板就退化成动作名）',
    UI_ACTIONS.every((a) => String(summaryOf(a, {})).trim().length > 0),
    UI_ACTIONS.filter((a) => !String(summaryOf(a, {})).trim()).map((a) => a.id)
  );
  check(
    '摘要模板里的占位符都在 params 里有定义',
    UI_ACTIONS.every((a) => {
      const defined = new Set((a.params || []).map((p) => p.key));
      const used = [];
      const re = /%([A-Za-z0-9_]+)%/g;
      const src = String(a.summary || '');
      let m;
      while ((m = re.exec(src))) used.push(m[1]);
      return used.every((k) => defined.has(k));
    }),
    UI_ACTIONS.filter((a) => {
      const defined = new Set((a.params || []).map((p) => p.key));
      return (String(a.summary || '').match(/%([A-Za-z0-9_]+)%/g) || []).some(
        (k) => !defined.has(k.slice(1, -1))
      );
    }).map((a) => a.id)
  );
  check('摘要用真实参数值替换（固定等待 → 3000 ms）', summaryOf(actionById('wait-timeout'), { ms: 3000 }) === '固定等待：3000 ms', summaryOf(actionById('wait-timeout'), { ms: 3000 }));
  check('摘要缺参数时不留 %占位符%', !/%[A-Za-z0-9_]+%/.test(summaryOf(actionById('fill'), {})), summaryOf(actionById('fill'), {}));

  // 生成的代码里每步前面都有一行注释，且序号连续
  const withComments = gen.generateSteps({
    steps: [
      { actionId: 'goto', params: { url: '/login' } },
      { actionId: 'wait-timeout', params: { ms: 3000 } }
    ],
    lang: 'java',
    pomMode: 'none',
    pageName: '登录页'
  });
  check(
    'Java 注释形如 `// 2. 固定等待：3000 ms` 且紧贴在语句上方',
    withComments.code.indexOf('    // 1. 打开地址 /login\n    page.navigate("/login");') >= 0 &&
      withComments.code.indexOf('    // 2. 固定等待：3000 ms\n    page.waitForTimeout(3000);') >= 0,
    withComments.code
  );

  const pyComments = gen.generateSteps({
    steps: [
      { actionId: 'goto', params: { url: '/login' } },
      { actionId: 'wait-timeout', params: { ms: 2500 } }
    ],
    lang: 'python',
    pomMode: 'none',
    pageName: '登录页'
  });
  check(
    'Python 注释用 `#`（同一份摘要）',
    pyComments.code.indexOf('    # 2. 固定等待：2500 ms\n    self.page.wait_for_timeout(2500)') >= 0,
    pyComments.code
  );

  // 毫秒 → 秒的灰字
  check('msHint：3000 → = 3 秒', msHint(3000) === '= 3 秒', msHint(3000));
  check('msHint：2500 → = 2.5 秒', msHint(2500) === '= 2.5 秒', msHint(2500));
  check('msHint：250 → = 0.25 秒', msHint(250) === '= 0.25 秒', msHint(250));
  check('msHint：空 / 0 / 负数 / 非数字 → 空串（不渲染）', ['', 0, -1, 'abc'].every((v) => msHint(v) === ''), ['', 0, -1, 'abc']);
}
check('actionById 能按 id 取到动作', actionById('click') && actionById('click').name === '点击', actionById('click'));
check('actionById 对未知 id 返回 null', actionById('not-exist') === null, actionById('not-exist'));
check(
  'actionsByCategory 覆盖全部动作且没有空分组',
  actionsByCategory().reduce((n, g) => n + g.actions.length, 0) === UI_ACTIONS.length &&
    actionsByCategory().every((g) => g.actions.length > 0),
  actionsByCategory().map((g) => g.key + ':' + g.actions.length)
);

/* ============================================================
 * 二、生成器：none 模式复用 locatorModes
 * ============================================================ */

const LOGIN_STEPS = [
  { actionId: 'goto', params: { url: '/login' } },
  { actionId: 'fill', params: { el: 'usernameInput', text: 'admin' }, elementMode: 'css', elementSelector: '#username' },
  { actionId: 'fill', params: { el: 'passwordInput', text: '123' }, elementMode: 'css', elementSelector: '#password' },
  {
    actionId: 'click',
    params: { el: 'submitBtn' },
    elementMode: 'css',
    elementSelector: 'button[type=submit]'
  },
  { actionId: 'assert-visible', params: { el: 'errorTip' }, elementMode: 'css', elementSelector: '.error-tip' }
];

const javaNone = gen.generateSteps({ steps: LOGIN_STEPS, lang: 'java', pomMode: 'none', pageName: 'login' });

const EXPECT_JAVA_NONE = [
  '@Test',
  'public void testLogin() {',
  '    // 1. 打开地址 /login',
  '    page.navigate("/login");',
  '    // 2. 在 usernameInput 输入「admin」',
  '    page.locator("#username").fill("admin");',
  '    // 3. 在 passwordInput 输入「123」',
  '    page.locator("#password").fill("123");',
  '    // 4. 点击 submitBtn',
  '    page.locator("button[type=submit]").click();',
  '    // 5. 断言可见：errorTip',
  '    assertThat(page.locator(".error-tip")).isVisible();',
  '}'
].join('\n');

check('pomMode=none + css 元素 → 完整 Java 方法体逐字正确', javaNone.code === EXPECT_JAVA_NONE, javaNone.code);
check(
  'none 模式的定位器来自 locatorModes（page.locator("#username")）',
  javaNone.code.includes('page.locator("#username").fill("admin");'),
  javaNone.code
);
check('none 模式没有凭空造出 POM 变量', !/loginPage\./.test(javaNone.code), javaNone.code);

const roleJava = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/login' } },
    { actionId: 'click', params: { el: 'loginBtn' }, elementMode: 'role', elementSelector: 'button:登录' }
  ]
});
check(
  'none + role 元素 → page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录"))',
  roleJava.code.includes(
    'page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录")).click();'
  ),
  roleJava.code
);
check('用了 role 定位就补 AriaRole import', roleJava.imports.includes('com.microsoft.playwright.options.AriaRole'), roleJava.imports);

const rolePython = gen.generateSteps({
  lang: 'python',
  pomMode: 'none',
  steps: [{ actionId: 'click', params: { el: 'loginBtn' }, elementMode: 'role', elementSelector: 'button:登录' }]
});
check(
  'Python 的 role 定位是 get_by_role（下划线风格）',
  rolePython.code.includes('self.page.get_by_role("button", name="登录").click()'),
  rolePython.code
);

/* ============================================================
 * 三、生成器：POM 模式
 * ============================================================ */

const javaGen = gen.generateSteps({
  steps: LOGIN_STEPS,
  lang: 'java',
  pomMode: 'generated',
  pageName: 'login'
});
check(
  'generated → LoginPage loginPage = new LoginPage(page);',
  javaGen.code.includes('LoginPage loginPage = new LoginPage(page);'),
  javaGen.code
);
check(
  'generated → 元素换成 loginPage.usernameInput()',
  javaGen.code.includes('loginPage.usernameInput().fill("admin");'),
  javaGen.code
);
check('generated → 不再出现 page.locator("#username")', !javaGen.code.includes('page.locator("#username")'), javaGen.code);

/* v0.48.0 回归：UI 顶部「类名」输入框在 generated 模式下必须生效。
   初版这里无条件从页面名推，导致用户改了类名不生效（被这组断言抓出来）。 */
{
  const explicit = gen.generateSteps({
    steps: [{ actionId: 'click', params: { el: 'submitBtn' }, elementName: 'submitBtn' }],
    lang: 'java',
    pomMode: 'generated',
    pomClass: 'CustomPage',
    pomVar: 'custom'
  });
  check(
    'generated + 显式类名 → 用用户填的类名（不能覆盖成 MyPage）',
    explicit.code.includes('CustomPage custom = new CustomPage(page);'),
    explicit.code
  );
  check(
    'generated + 显式类名 → 不再出现 MyPage 兜底',
    !explicit.code.includes('MyPage'),
    explicit.code
  );
  const derived = gen.generateSteps({
    steps: [{ actionId: 'click', params: { el: 'submitBtn' }, elementName: 'submitBtn' }],
    lang: 'java',
    pomMode: 'generated',
    pageName: '登录页',
    pageUrl: '/login'
  });
  check(
    'generated + 不传类名 → 仍能从页面推（LoginPage）',
    derived.code.includes('LoginPage loginPage = new LoginPage(page);'),
    derived.code
  );
}
check(
  'generated → 断言也走 POM 方法（loginPage.errorTip()）',
  javaGen.code.includes('assertThat(loginPage.errorTip()).isVisible();'),
  javaGen.code
);

const javaExisting = gen.generateSteps({
  steps: LOGIN_STEPS,
  lang: 'java',
  pomMode: 'existing',
  pomClass: 'MyLoginPage'
});
check(
  'existing + 自定义类名 → MyLoginPage myLoginPage = new MyLoginPage(page);',
  javaExisting.code.includes('MyLoginPage myLoginPage = new MyLoginPage(page);'),
  javaExisting.code
);
check(
  'existing → 元素方法用用户填的类实例',
  javaExisting.code.includes('myLoginPage.usernameInput().fill("admin");'),
  javaExisting.code
);

const javaExistingVar = gen.generateSteps({
  steps: [LOGIN_STEPS[0], { actionId: 'click', params: { el: 'submitBtn' } }],
  lang: 'java',
  pomMode: 'existing',
  pomClass: 'MyLoginPage',
  pomVar: 'page2'
});
check(
  'existing 支持显式指定变量名',
  javaExistingVar.code.includes('MyLoginPage page2 = new MyLoginPage(page);') &&
    javaExistingVar.code.includes('page2.submitBtn().click();'),
  javaExistingVar.code
);

const pyGen = gen.generateSteps({
  steps: LOGIN_STEPS,
  lang: 'python',
  pomMode: 'generated',
  pageName: 'login'
});
check(
  'Python POM → login_page = LoginPage(self.page)',
  pyGen.code.includes('login_page = LoginPage(self.page)'),
  pyGen.code
);
check(
  'Python POM 方法名用下划线（usernameInput → username_input）',
  pyGen.code.includes('login_page.username_input().fill("admin")'),
  pyGen.code
);
check(
  'Python POM 的 errorTip → error_tip',
  pyGen.code.includes('expect(login_page.error_tip()).to_be_visible()'),
  pyGen.code
);
check('Python 方法定义是 def test_login(self):', pyGen.code.startsWith('def test_login(self):'), pyGen.code);

check(
  'POM 类名从页面名推（login → LoginPage）',
  gen.pomClassNameFromPage('login', '/login') === 'LoginPage',
  gen.pomClassNameFromPage('login', '/login')
);
check(
  'POM 类名遇中文页面名顺延到 URL（登录页 + /login → LoginPage）',
  gen.pomClassNameFromPage('登录页', '/login') === 'LoginPage',
  gen.pomClassNameFromPage('登录页', '/login')
);
check(
  '方法名可由类名推（LoginFlowTest → testLoginFlow / test_login_flow）',
  gen.testMethodName({ className: 'LoginFlowTest' }, 'java') === 'testLoginFlow' &&
    gen.testMethodName({ className: 'LoginFlowTest' }, 'python') === 'test_login_flow',
  [gen.testMethodName({ className: 'LoginFlowTest' }, 'java'), gen.testMethodName({ className: 'LoginFlowTest' }, 'python')]
);
check(
  '类名输入框优先于页面名（和 POM 类文件取名一致：MyLogin → MyLoginPage）',
  gen.pomClassNameFromPage('login', '/login', 'MyLogin') === 'MyLoginPage',
  gen.pomClassNameFromPage('login', '/login', 'MyLogin')
);
const javaClassOverride = gen.generateSteps({
  steps: [LOGIN_STEPS[0], { actionId: 'click', params: { el: 'submitBtn' } }],
  lang: 'java',
  pomMode: 'generated',
  pageName: 'login',
  pageUrl: '/login',
  className: 'MyLogin'
});
check(
  'generated + 类名输入框 → 用同一个类名（不会文件叫 MyLoginPage、代码写 LoginPage）',
  javaClassOverride.code.includes('MyLoginPage myLoginPage = new MyLoginPage(page);') &&
    javaClassOverride.code.includes('myLoginPage.submitBtn().click();'),
  javaClassOverride.code
);

/* ============================================================
 * 四、生成器：import / 转义 / 边界
 * ============================================================ */

check(
  'imports 去重且排序',
  javaNone.imports.join('|') === javaNone.imports.slice().sort().join('|') &&
    new Set(javaNone.imports).size === javaNone.imports.length,
  javaNone.imports
);
check(
  '有 assert 才有 assertThat（按需）',
  javaNone.imports.includes('static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat'),
  javaNone.imports
);
const noAssert = gen.generateSteps({
  steps: [{ actionId: 'goto', params: { url: '/' } }],
  lang: 'java',
  pomMode: 'none'
});
check(
  '没有断言就不 import assertThat',
  !noAssert.imports.some((i) => i.indexOf('assertThat') >= 0),
  noAssert.imports
);
const pressSteps = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'press', params: { key: 'Enter' } }
  ]
});
check(
  'press 动作带 Keyboard import',
  pressSteps.imports.includes('com.microsoft.playwright.Keyboard'),
  pressSteps.imports
);
const waitSteps = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'wait-visible', params: { el: 'tip' }, elementMode: 'css', elementSelector: '.tip' }
  ]
});
check(
  'wait-visible 带 WaitForSelectorState / Locator import',
  waitSteps.imports.includes('com.microsoft.playwright.options.WaitForSelectorState') &&
    waitSteps.imports.includes('com.microsoft.playwright.Locator'),
  waitSteps.imports
);
check(
  'wait-visible 的 Java 代码真的用了 WaitForSelectorState',
  waitSteps.code.includes('new Locator.WaitForOptions().setState(WaitForSelectorState.VISIBLE)'),
  waitSteps.code
);
const pyAssert = gen.generateSteps({
  lang: 'python',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'assert-visible', params: { el: 'tip' }, elementMode: 'css', elementSelector: '.tip' }
  ]
});
check(
  'Python 断言 import expect',
  pyAssert.imports.includes('from playwright.sync_api import expect'),
  pyAssert.imports
);

/* ---- 转义 ---- */
const tricky = 'a"b\\c\nd';
const escaped = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/login' } },
    { actionId: 'fill', params: { el: 'q' }, elementMode: 'css', elementSelector: '#q' }
  ]
});
check('无特殊字符时生成正常（对照组）', escaped.code.includes('page.locator("#q")'), escaped.code);

const quoteSteps = [
  { actionId: 'goto', params: { url: '/login' } },
  {
    actionId: 'fill',
    params: { el: 'name', text: tricky },
    elementMode: 'css',
    elementSelector: '#name'
  }
];
const quoted = gen.generateSteps({ lang: 'java', pomMode: 'none', steps: quoteSteps });
check(
  'Java 引号 / 反斜杠 / 换行被正确转义',
  quoted.code.includes('page.locator("#name").fill("a\\"b\\\\c\\nd");'),
  quoted.code
);
const quotedPy = gen.generateSteps({ lang: 'python', pomMode: 'none', steps: quoteSteps });
check(
  'Python 同样转义（不能把字符串写断行）',
  quotedPy.code.includes('self.page.locator("#name").fill("a\\"b\\\\c\\nd")'),
  quotedPy.code
);

/* ---- 边界 ---- */
const empty = gen.generateSteps({ steps: [], lang: 'java', pomMode: 'none' });
check('空步骤 → 空代码', empty.code === '', empty.code);
check('空步骤 → 有提示', empty.warnings.some((w) => w.indexOf('还没有选任何步骤') >= 0), empty.warnings);

const noGoto = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [{ actionId: 'click', params: { el: 'btn' }, elementMode: 'css', elementSelector: '#b' }]
});
check(
  '没有 goto → 提示先导航',
  noGoto.warnings.some((w) => w.indexOf('打开地址') >= 0),
  noGoto.warnings
);
const gotoLate = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'click', params: { el: 'btn' }, elementMode: 'css', elementSelector: '#b' },
    { actionId: 'goto', params: { url: '/' } }
  ]
});
check(
  'goto 不在第一步 → 单独提示',
  gotoLate.warnings.some((w) => w.indexOf('不在第一步') >= 0),
  gotoLate.warnings
);
const unknownAction = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [{ actionId: 'goto', params: { url: '/' } }, { actionId: 'no-such', params: {} }]
});
check(
  '未知动作被跳过并提示',
  unknownAction.warnings.some((w) => w.indexOf('不认识的动作') >= 0) && unknownAction.code.indexOf('no-such') < 0,
  unknownAction.warnings
);
const missingParam = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [{ actionId: 'goto', params: {} }]
});
check(
  '必填参数缺失 → 提示（代码仍是合法语句）',
  missingParam.warnings.some((w) => w.indexOf('缺少') >= 0) && missingParam.code.includes('page.navigate("");'),
  [missingParam.warnings, missingParam.code]
);
const badPom = gen.generateSteps({
  lang: 'java',
  pomMode: 'whatever',
  steps: [{ actionId: 'goto', params: { url: '/' } }]
});
check(
  '非法 POM 模式 → 归一成 none 并提示',
  badPom.warnings.some((w) => w.indexOf('POM 模式') >= 0) && badPom.code.indexOf('= new') < 0,
  badPom.warnings
);
const badName = gen.generateSteps({
  lang: 'java',
  pomMode: 'generated',
  pageName: 'login',
  steps: [{ actionId: 'click', params: { el: '提交按钮' } }]
});
check(
  'POM 模式下元素名不是合法标识符 → 提示',
  badName.warnings.some((w) => w.indexOf('不是合法标识符') >= 0),
  badName.warnings
);
const noSelector = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'click', params: { el: 'btn' } }
  ]
});
check(
  'none 模式元素没有定位值 → 提示并兜底成合法表达式',
  noSelector.warnings.some((w) => w.indexOf('没有定位方式') >= 0) && noSelector.code.includes('page.locator("TODO").click();'),
  [noSelector.warnings, noSelector.code]
);
check(
  '生成器不会把未替换的 %key% 留在代码里',
  UI_ACTIONS.every((a) => {
    const r = gen.generateSteps({
      lang: 'java',
      pomMode: 'none',
      steps: [{ actionId: a.id, params: {} }]
    });
    return !/%[A-Za-z0-9_]+%/.test(r.code);
  }),
  'has leftover placeholder'
);

/* ---- 细节 ---- */
const countSteps = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'assert-count', params: { el: 'row' }, elementMode: 'css', elementSelector: '.row' }
  ]
});
check('number 参数默认值 1 生效（hasCount(1)）', countSteps.code.includes('assertThat(page.locator(".row")).hasCount(1);'), countSteps.code);
const countThree = gen.generateSteps({
  lang: 'java',
  pomMode: 'none',
  steps: [
    { actionId: 'goto', params: { url: '/' } },
    { actionId: 'assert-count', params: { el: 'row', count: 3 }, elementMode: 'css', elementSelector: '.row' }
  ]
});
check('number 参数按用户填的 3 生效', countThree.code.includes('hasCount(3);'), countThree.code);
check('Java 方法体行首缩进 4 空格', javaNone.code.split('\n').slice(2, -1).every((l) => l.indexOf('    ') === 0), javaNone.code);
check('Java 代码从 @Test 开始、以 } 收尾', javaNone.code.startsWith('@Test') && javaNone.code.endsWith('}'), javaNone.code);
check('Python 代码不以 } 收尾', !pyGen.code.trimEnd().endsWith('}'), pyGen.code.split('\n').slice(-1)[0]);
check(
  '同一动作重复出现会生成两行（不合并）',
  (javaNone.code.match(/page\.locator\("#username"\)/g) || []).length === 1 &&
    gen.generateSteps({ lang: 'java', pomMode: 'none', steps: [LOGIN_STEPS[1], LOGIN_STEPS[1]] }).code.split('\n')
      .filter((l) => l.indexOf('fill("admin")') >= 0).length === 2,
  'dedupe!'
);
const warnOnce = gen.generateSteps({
  lang: 'java',
  pomMode: 'generated',
  pageName: 'login',
  steps: [
    { actionId: 'click', params: { el: '提交' } },
    { actionId: 'click', params: { el: '提交' } }
  ]
});
check(
  '同一问题只警告一次（不刷屏）',
  warnOnce.warnings.filter((w) => w.indexOf('不是合法标识符') >= 0).length === 1,
  warnOnce.warnings
);

/* ============================================================
 * 五、前端：三栏积木区（真渲染）
 * ============================================================ */

const jsx = (type, props, key) => ({ type, props: props || {}, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' };

function makeComp(name) {
  const C = (props) => ({ __comp: name, props: props || {} });
  C.__name = name;
  return C;
}
function makeProxy() {
  const cache = new Map();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        if (!cache.has(prop)) cache.set(prop, makeComp(prop));
        return cache.get(prop);
      }
    }
  );
}

/** 迷你 hooks 运行时（和 scripts/test-elements.cjs 同一套路，不需要 React / DOM） */
function createRuntime() {
  const slots = [];
  let hookIndex = 0;
  let pendingEffects = [];
  let dirty = false;
  const toasts = [];

  function depsChanged(prev, deps) {
    if (!prev || !('deps' in prev)) return true;
    if (!deps || !prev.deps) return true;
    if (prev.deps.length !== deps.length) return true;
    for (let i = 0; i < deps.length; i++) {
      if (!Object.is(prev.deps[i], deps[i])) return true;
    }
    return false;
  }

  const hooks = {
    useState(init) {
      const i = hookIndex++;
      if (!(i in slots)) slots[i] = { value: typeof init === 'function' ? init() : init };
      const slot = slots[i];
      if (!slot.set) {
        slot.set = (next) => {
          const v = typeof next === 'function' ? next(slot.value) : next;
          if (Object.is(v, slot.value)) return;
          slot.value = v;
          dirty = true;
        };
      }
      return [slot.value, slot.set];
    },
    useRef(init) {
      const i = hookIndex++;
      if (!(i in slots)) slots[i] = { current: init };
      return slots[i];
    },
    useEffect(fn, deps) {
      const i = hookIndex++;
      pendingEffects.push({ i, fn, deps });
    },
    useMemo(fn, deps) {
      const i = hookIndex++;
      const prev = slots[i];
      if (prev && !depsChanged(prev, deps)) return prev.value;
      const value = fn();
      slots[i] = { deps, value };
      return value;
    }
  };
  hooks.default = hooks;
  hooks.__esModule = true;

  /** 渲染循环（含 setState 触发的重渲染），返回最终虚拟树 */
  function render(component, props) {
    let tree;
    let guard = 0;
    for (;;) {
      dirty = false;
      hookIndex = 0;
      pendingEffects = [];
      tree = component(props);
      for (const e of pendingEffects) {
        const prev = slots[e.i];
        if (!depsChanged(prev, e.deps)) continue;
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = e.fn();
        slots[e.i] = { deps: e.deps, cleanup };
      }
      guard += 1;
      if (!dirty || guard > 40) break;
    }
    return tree;
  }

  const antd = makeProxy();
  const icons = makeProxy();
  const moduleCache = new Map();

  /** 载入 TSX/TS 模块：本地相对模块递归加载，shared/*.js 直接用 Node require */
  function load(file, overrides) {
    const abs = path.resolve(file);
    if (moduleCache.has(abs)) return moduleCache.get(abs);
    const src = fs.readFileSync(abs, 'utf8');
    const { code } = esbuild.transformSync(src, {
      loader: /\.tsx$/.test(abs) ? 'tsx' : 'ts',
      format: 'cjs',
      jsx: 'automatic',
      target: 'node18',
      charset: 'utf8',
      sourcefile: abs
    });
    const mod = { exports: {} };
    moduleCache.set(abs, mod.exports);
    const requireStub = (id) => {
      if (overrides && overrides[id]) return overrides[id]();
      if (id === 'react') return hooks;
      if (id === 'react/jsx-runtime') return jsxRuntime;
      if (id === 'antd') return antd;
      if (id === '@ant-design/icons') return icons;
      if (id.startsWith('.')) {
        const base = path.resolve(path.dirname(abs), id);
        const hit =
          ['.tsx', '.ts', '.js', '.json']
            .map((ext) => base + ext)
            .filter((p) => fs.existsSync(p))[0] ||
          (fs.existsSync(base) ? base : null);
        if (!hit) throw new Error('测试找不到模块：' + id + '（来自 ' + abs + '）');
        const rel = path.relative(ROOT, hit).replace(/\\/g, '/');
        if (rel.indexOf('shared/') === 0) return require(hit);
        return load(hit);
      }
      /*
       * 裸包（dayjs 这类）：真 require。
       *
       * 这里以前一律抛错，是为了逼人给每个依赖写桩、别偷偷引入新依赖。但 src/utils.ts
       * 本身用了 dayjs，任何「格式化时间」的组件都会 import 它 —— 于是每加一个这样的组件
       * 就要在套件桩表里各补一行。相对路径（本地模块）仍走上面的严格分支，只有真 npm 包
       * 放行；找不到才报「没准备桩」。
       */
      try {
        return require(id);
      } catch (e) {
        throw new Error('测试没有为这个依赖准备桩：' + id);
      }
    };
    new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
    moduleCache.set(abs, mod.exports);
    return mod.exports;
  }

  return { render, load, antd, icons, toasts, hooks };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function collect(node, out) {
  const acc = out || [];
  if (node === null || node === undefined || typeof node === 'boolean') return acc;
  if (Array.isArray(node)) {
    for (const n of node) collect(n, acc);
    return acc;
  }
  if (typeof node !== 'object') return acc;
  acc.push(node);
  if (node.props) collect(node.props.children, acc);
  return acc;
}

/** v0.62：生成结果默认是 CodeBlock（高亮 + 行号），点「编辑」才是 textarea。
 *  两种都读得到，测试不用关心当前是哪种形态。 */
function codeAreaOf(tree) {
  const nodes = collect(tree);
  // CodeBlock 的入参是 { code, lang, copyable, maxHeight }——认 code + lang 就够（别认可选 prop）
  const cb = nodes.find((n) => n.props && typeof n.props.code === 'string' && 'lang' in n.props);
  if (cb) return { props: { value: String(cb.props.code) } };
  const ta = nodes.find((n) => n.type === 'textarea');
  if (ta) return ta;
  return { props: { value: '' } };
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props) return textOf(node.props.children);
  return '';
}

const hasText = (tree, s) => collect(tree).some((n) => textOf(n).indexOf(s) >= 0);
const nodesOf = (tree, type) => collect(tree).filter((n) => n.type === type);

/* ---------- 5.1 CodegenPage：积木区只在 Playwright POM 目标下出现 ---------- */
(async () => {
  const rt = createRuntime();
  const pageEditorStub = {
    parseElements: () => [],
    LOCATOR_MODE_OPTIONS: [],
    LOCATOR_MODE_PLACEHOLDER: {},
    // v0.67：CodegenPage 的元素表格把过滤后缀说明放进 hover 提示，会读这个表
    LOCATOR_MODE_HELP: {},
    normalizeMode: (m) => (m ? m : 'css'),
    looksLikeXPath: () => false
  };
  const apiStub = {
    codegenTargets: async () => ({ targets: require('../shared/codegen.js').listTargets() }),
    records: async () => [],
    copy: async () => true
  };

  const pageMod = rt.load(CODEGEN, {
    '../api': () => ({ __esModule: true, default: apiStub }),
    '../msg': () => ({ __esModule: true, toast: (m) => rt.toasts.push(m) }),
    '../components/PageElementsEditor': () => pageEditorStub,
    /*
     * v0.77.0：CodegenPage 多了「模板」按钮 → 静态 import 了脚本模板抽屉。
     * 空桩：抽屉真实载入会拉进 CodeBlock → dayjs，而本套件验的是积木面板，
     * 抽屉的过滤逻辑归 test-groovy-templates（那边按源码断言）。
     */
    '../components/ScriptTemplatesDrawer': () => ({ __esModule: true, default: () => null })
  });
  const bricksMod = rt.load(BRICKS);
  const BricksPanel = bricksMod.default;

  const srcOfPage = fs.readFileSync(CODEGEN, 'utf8');
  check('CodegenPage 里有积木区（引用 ui-bricks/BricksPanel）', /ui-bricks\/BricksPanel/.test(srcOfPage), 'no bricks import');
  check(
    'CodegenPage 用生成目标做闸门（只认 playwright- 开头的页面目标）',
    /kind === 'page' && String\(targetKey\)\.indexOf\('playwright-'\) === 0/.test(srcOfPage),
    'no gate'
  );

  // 初始状态：java-restassured（接口目标）→ 不该有积木区
  let tree = rt.render(pageMod.default, {});
  check('接口目标下不渲染积木区', collect(tree).every((n) => n.type !== BricksPanel), 'bricks leaked');

  // 等初始化 effect 把生成目标拉回来
  await tick();
  await tick();
  tree = rt.render(pageMod.default, {});

  const targetSelect = collect(tree).find(
    (n) => n.props && Array.isArray(n.props.options) && n.props.options.every((o) => o && Array.isArray(o.options))
  );
  check('生成目标下拉按语言分组（3 + 3）', targetSelect && targetSelect.props.options.length === 2, targetSelect && targetSelect.props.options && targetSelect.props.options.length);

  // 切到 Playwright Java
  targetSelect.props.onChange('playwright-java');
  tree = rt.render(pageMod.default, {});
  const bricksNode = collect(tree).find((n) => n.type === BricksPanel);
  check('Playwright POM 目标下渲染积木区', !!bricksNode, 'no bricks panel');
  check(
    '积木区拿到的是页面元素与语言（props 正确透传）',
    !!bricksNode && Array.isArray(bricksNode.props.pages) && bricksNode.props.lang === 'java',
    bricksNode && { lang: bricksNode.props.lang, pages: bricksNode.props.pages.length }
  );
  /**
   * M5 的最后一米：工具条上填的包名要**真的喂进积木面板**。
   *
   * 以前积木视图连这个框都不显示（面板自己另有一个），于是「整份骨架填 com.acme、
   * 积木再填一遍」两步走，漏一步就回到原始症状（积木 import 一个包、页面对象在另一个包）。
   * 这里不看源码字符串，直接读面板节点收到的 props。
   */
  {
    const pkgInputNode = collect(tree).find(
      (n) => n.type === rt.antd.Input && n.props && n.props.placeholder === 'com.test.pages'
    );
    check('积木视图下工具条里也有包名输入框（这一页唯一的包名来源）', !!pkgInputNode, 'no package input in bricks view');
    if (pkgInputNode) pkgInputNode.props.onChange({ target: { value: 'com.acme' } });
    tree = rt.render(pageMod.default, {});
    const nodeAfter = collect(tree).find((n) => n.type === BricksPanel);
    check(
      '页面填 com.acme → 积木面板收到的 packageName 就是 com.acme（同一份 state，不隔层）',
      !!nodeAfter && nodeAfter.props.packageName === 'com.acme',
      nodeAfter && nodeAfter.props.packageName
    );
  }
  check(
    'Playwright 目标下有「动作拼装 / 页面对象类」视图切换',
    collect(tree).some(
      (n) =>
        n.type === rt.antd.Segmented &&
        Array.isArray(n.props.options) &&
        n.props.options.some((o) => o.label === '动作拼装（积木）') &&
        n.props.options.some((o) => o.label === '页面对象类')
    ),
    'no view switch'
  );

  const viewSwitch = collect(tree).find((n) => n.type === rt.antd.Segmented && n.props.value === 'bricks');
  check('视图切换默认停在动作拼装', !!viewSwitch, 'no segmented');
  if (viewSwitch) viewSwitch.props.onChange('pom');
  tree = rt.render(pageMod.default, {});
  check(
    '切到「页面对象类」后积木区让位给原来的两栏',
    collect(tree).every((n) => n.type !== BricksPanel) &&
      collect(tree).some((n) => n.props && n.props.className === 'codegen-body'),
    'still bricks'
  );

  // 切回接口目标 → 积木区彻底隐藏
  collect(rt.render(pageMod.default, {})).find(
    (n) => n.props && Array.isArray(n.props.options) && n.props.options.every((o) => o && Array.isArray(o.options))
  );
  const targetSelect2 = collect(rt.render(pageMod.default, {})).find(
    (n) => n.props && Array.isArray(n.props.options) && n.props.options.every((o) => o && Array.isArray(o.options))
  );
  targetSelect2.props.onChange('java-restassured');
  tree = rt.render(pageMod.default, {});
  check('切回接口目标后积木区不再出现', collect(tree).every((n) => n.type !== BricksPanel), 'bricks leaked back');

  /* ---------- 5.2 BricksPanel：三栏 + 交互 ---------- */
  const rt2 = createRuntime();
  const bp = rt2.load(BRICKS).default;
  const PAGES = [
    { id: 'p1', data: { name: '登录页', url: '/login' } },
    { id: 'p2', data: { name: '首页', url: '/home' } }
  ];
  const ELEMENTS = [
    { name: 'usernameInput', mode: 'css', selector: '#username', desc: '用户名' },
    { name: 'submitBtn', mode: 'role', selector: 'button:登录', desc: '登录按钮' }
  ];
  const props = {
    pages: PAGES,
    pageId: 'p1',
    onSelectPage: () => {},
    pageName: '登录页',
    pageUrl: '/login',
    elements: ELEMENTS,
    lang: 'java',
    onCopy: (t) => (props.copied = t)
  };

  let panel = rt2.render(bp, props);
  check('三栏齐了（积木库 / 已选步骤 / 生成结果）', hasText(panel, '积木库') && hasText(panel, '已选步骤') && hasText(panel, '生成结果'), 'missing column');

  const pageSelect = collect(panel).find(
    (n) => n.type === rt2.antd.Select && n.props.options && n.props.options.some((o) => String(o.label).indexOf('登录页') >= 0)
  );
  check('页面下拉从 pages 集合读（2 个页面）', !!pageSelect && pageSelect.props.options.length === 2, pageSelect && pageSelect.props.options);
  check('页面下拉 placeholder 提示选页面', !!pageSelect && /选一个页面/.test(pageSelect.props.placeholder), pageSelect && pageSelect.props.placeholder);

  /**
   * v0.82.5：手动新建的空模板要在「载入流程」下拉里标出来。
   *
   * 流程模板页允许新建一条只有名字的记录（步骤/POM 是积木区写的快照），
   * 载入它什么也不会发生 —— 点进去才知道太费事，下拉里直接写「空（无步骤）」。
   */
  const flowRecords = [
    { id: 'f1', data: { name: '空流程' } },
    { id: 'f2', data: { name: '有步骤', pageName: '登录页', steps: '[]' } },
    { id: 'f3', data: { name: '真流程', pageName: '登录页', steps: JSON.stringify([{ actionId: 'goto', params: { url: 'https://a.com' } }]) } }
  ];
  const panelFlows = rt2.render(bp, Object.assign({}, props, { flows: flowRecords }));
  const flowSelect = collect(panelFlows).find(
    (n) => n.type === rt2.antd.Select && n.props.options && n.props.options.some((o) => String(o && o.label).indexOf('空流程') >= 0)
  );
  check(
    '空模板（无 steps）在下拉里标「空（无步骤）」',
    !!flowSelect && flowSelect.props.options.some((o) => String(o.label).indexOf('空（无步骤）') >= 0),
    flowSelect && flowSelect.props.options
  );
  check(
    '负向对照：有步骤的模板不标空，仍显示页面名',
    !!flowSelect &&
      flowSelect.props.options.some((o) => String(o.label).indexOf('真流程') >= 0 && String(o.label).indexOf('登录页') >= 0),
    flowSelect && flowSelect.props.options
  );

  /**
   * v0.62：生成结果默认是**高亮块**（和 POJO / 接口那些代码块一致），
   * 点「编辑」才切成 textarea 手改 —— 所以这里验的是「有代码区」，
   * 「有编辑入口」放到加完步骤之后再验（没代码时那个按钮本来就不出现）。
   */
  const resultArea = codeAreaOf(panel);
  check('生成结果有代码区（高亮块或 textarea）', !!resultArea, 'no code area');
  check('空步骤时结果区提示先加一步', hasText(panel, '还没有选任何步骤'), 'no empty hint');

  const pomRadio = collect(panel).find((n) => n.type === rt2.antd.Radio.Group);
  check(
    'POM 三种模式的选择控件（none / generated / existing）',
    !!pomRadio && pomRadio.props.options.map((o) => o.value).join(',') === 'none,generated,existing',
    pomRadio && pomRadio.props.options
  );

  const brickButtons = nodesOf(panel, rt2.antd.Button).filter(
    (n) => n.props.icon && n.props.icon.type === rt2.icons.PlusOutlined
  );
  check('积木库里每个动作一个按钮', brickButtons.length === UI_ACTIONS.length, [brickButtons.length, UI_ACTIONS.length]);
  check('积木库按分类分组显示', hasText(panel, '导航') && hasText(panel, '断言') && hasText(panel, '鼠标') && hasText(panel, '键盘') && hasText(panel, '等待'), 'no categories');

  /* ---- 点「打开地址」→ 填 URL → 加一步 ---- */
  const openBrick = nodesOf(panel, rt2.antd.Button).find((n) => textOf(n) === '打开地址');
  check('点得到「打开地址」积木', !!openBrick, 'no goto brick');
  openBrick.props.onClick();
  panel = rt2.render(bp, props);

  const modalNode = collect(panel).find((n) => n.props && n.props.action && n.props.action.id === 'goto');
  check('点积木弹出参数面板', !!modalNode, 'no modal');
  const modalTree = modalNode.type(modalNode.props);
  const modalComp = nodesOf(modalTree, rt2.antd.Modal)[0];
  check(
    '参数面板标题带动作名',
    !!modalComp && String(modalComp.props.title).indexOf('添加积木：打开地址') >= 0,
    modalComp && modalComp.props.title
  );
  const urlInput = collect(modalTree).find((n) => n.type === rt2.antd.Input && n.props.placeholder === '/login 或完整地址');
  check('参数面板按 params 生成输入框', !!urlInput, 'no url input');
  check('参数面板里的确定按钮文案是「加这一步」', nodesOf(modalTree, rt2.antd.Modal).some((n) => n.props.okText === '加这一步'), 'no okText');
  urlInput.props.onChange({ target: { value: '/login' } });
  panel = rt2.render(bp, props);
  const modalNode2 = collect(panel).find((n) => n.props && n.props.action && n.props.action.id === 'goto');
  check('填完参数后草稿保留', modalNode2.props.params.url === '/login', modalNode2.props.params);
  modalNode2.props.onOk();
  panel = rt2.render(bp, props);

  const codeArea = codeAreaOf(panel);
  check(
    '加完步骤后结果区实时出代码（含步骤注释）',
    codeArea.props.value ===
      ['@Test', 'public void testLogin() {', '    // 1. 打开地址 /login', '    page.navigate("/login");', '}'].join('\n'),
    codeArea.props.value
  );
  check('需要的 import 单独列出来（Page）', hasText(panel, 'com.microsoft.playwright.Page'), 'no imports block');
  check('步骤列表里出现这一步', hasText(panel, '打开地址 · URL=/login'), 'no step row');

  /* ---- 元素步骤 + POM 生成的联动 ---- */
  pomRadio.props.onChange({ target: { value: 'generated' } });
  panel = rt2.render(bp, props);
  const codeGenMode = codeAreaOf(panel);
  check(
    'generated 模式：POM 实例行出现在方法体里',
    codeGenMode.props.value.indexOf('LoginPage loginPage = new LoginPage(page);') >= 0,
    codeGenMode.props.value
  );
  check('generated 模式显示自动类名', hasText(panel, '自动类名：LoginPage'), 'no auto class tag');

  const clickBrick = nodesOf(panel, rt2.antd.Button).find((n) => textOf(n) === '点击');
  clickBrick.props.onClick();
  panel = rt2.render(bp, props);
  const clickModal = collect(panel).find((n) => n.props && n.props.action && n.props.action.id === 'click');
  const clickModalTree = clickModal.type(clickModal.props);
  const elSelect = collect(clickModalTree).find((n) => n.type === rt2.antd.Select);
  check(
    '元素下拉只列当前页面的元素（2 个，带 mode 标签）',
    !!elSelect && elSelect.props.options.length === 2 && /css/.test(elSelect.props.options[0].label),
    elSelect && elSelect.props.options
  );
  elSelect.props.onChange('usernameInput');
  panel = rt2.render(bp, props);
  const clickModal2 = collect(panel).find((n) => n.props && n.props.action && n.props.action.id === 'click');
  check('选元素后记下定位方式', clickModal2.props.params.el === 'usernameInput', clickModal2.props.params);
  clickModal2.props.onOk();
  panel = rt2.render(bp, props);
  const codeWithPom = codeAreaOf(panel);
  check(
    'POM 模式下元素步骤生成 loginPage.usernameInput()',
    codeWithPom.props.value.indexOf('loginPage.usernameInput().click();') >= 0,
    codeWithPom.props.value
  );

  /* ---- existing 模式：类名输入框联动 ---- */
  pomRadio.props.onChange({ target: { value: 'existing' } });
  panel = rt2.render(bp, props);
  const classInput = nodesOf(panel, rt2.antd.Input).find((n) => /已有页面对象类名/.test(n.props.placeholder || ''));
  check('existing 模式显示类名输入框', !!classInput, 'no class input');
  classInput.props.onChange({ target: { value: 'MyLoginPage' } });
  panel = rt2.render(bp, props);
  const codeExisting = codeAreaOf(panel);
  check(
    'existing 模式用用户填的类名',
    codeExisting.props.value.indexOf('MyLoginPage myLoginPage = new MyLoginPage(page);') >= 0,
    codeExisting.props.value
  );

  /* ---- none 模式：定位器内联 ---- */
  pomRadio.props.onChange({ target: { value: 'none' } });
  panel = rt2.render(bp, props);
  const codeNone = codeAreaOf(panel);
  check(
    '切回 none 模式后元素定位器内联（复用 locatorModes）',
    codeNone.props.value.indexOf('page.locator("#username").click();') >= 0,
    codeNone.props.value
  );

  /* ---- 上下移 / 删除 ---- */
  const upButtons = nodesOf(panel, rt2.antd.Button).filter(
    (n) => n.props.icon && n.props.icon.type === rt2.icons.ArrowUpOutlined && !n.props.disabled
  );
  check('第二步的「上移」按钮可用', upButtons.length === 1, upButtons.length);
  upButtons[0].props.onClick({ stopPropagation: () => {} });
  panel = rt2.render(bp, props);
  const moved = codeAreaOf(panel).props.value;
  check(
    '上移真的换了顺序（点击排到导航前面）',
    moved.indexOf('click();') < moved.indexOf('navigate('),
    moved
  );
  check('顺序变了会提示「打开地址」不在第一步', hasText(panel, '不在第一步'), 'no order warning');

  const delButtons = nodesOf(panel, rt2.antd.Button).filter((n) => n.props.icon && n.props.icon.type === rt2.icons.DeleteOutlined);
  check('每步都有删除按钮', delButtons.length === 2, delButtons.length);
  delButtons[0].props.onClick({ stopPropagation: () => {} });
  panel = rt2.render(bp, props);
  check(
    '删除后只剩一步',
    nodesOf(panel, rt2.antd.Button).filter((n) => n.props.icon && n.props.icon.type === rt2.icons.DeleteOutlined).length === 1,
    'delete failed'
  );

  /* ---- 复制 ---- */
  const copyBtn = nodesOf(panel, rt2.antd.Button).find((n) => n.props.icon && n.props.icon.type === rt2.icons.CopyOutlined);
  copyBtn.props.onClick();
  check(
    '复制把 import + 方法体一起给出去',
    typeof props.copied === 'string' && props.copied.indexOf('com.microsoft.playwright.Page') >= 0 && props.copied.indexOf('@Test') >= 0,
    props.copied
  );

  /* ---- v0.60：保存到文件（以前积木视图只有「复制」） ---- */
  {
    const propsSave = Object.assign({}, props, { onSave: (t) => (propsSave.saved = t) });
    let p2 = rt2.render(bp, propsSave);
    const saveBtn = nodesOf(p2, rt2.antd.Button).find(
      (n) => textOf(n) === '保存到文件'
    );
    check('生成结果底部有「保存到文件」按钮', !!saveBtn && textOf(saveBtn) === '保存到文件', saveBtn && textOf(saveBtn));
    check('有代码时保存按钮可点', !!saveBtn && saveBtn.props.disabled !== true, saveBtn && saveBtn.props.disabled);
    saveBtn.props.onClick();
    check(
      '保存交出去的是「import + 方法体」完整文本（落盘即可编译）',
      typeof propsSave.saved === 'string' &&
        propsSave.saved.indexOf('com.microsoft.playwright.Page') >= 0 &&
        propsSave.saved.indexOf('@Test') >= 0,
      propsSave.saved
    );

    // 没代码时按钮要禁用，别让人点了没反应
    const rtEmpty = createRuntime();
    const bpEmpty = rtEmpty.load(BRICKS).default;
    const emptyPanel = rtEmpty.render(bpEmpty, {
      pages: [],
      pageId: '',
      onSelectPage: () => {},
      pageName: '',
      pageUrl: '',
      elements: [],
      lang: 'java',
      onCopy: () => {},
      onSave: () => {}
    });
    const emptySave = nodesOf(emptyPanel, rtEmpty.antd.Button).find(
      (n) => textOf(n) === '保存到文件'
    );
    check('没有代码时「保存到文件」是禁用的', !!emptySave && emptySave.props.disabled === true, emptySave && emptySave.props.disabled);
  }

  /* ---- v0.62：生成结果走统一的高亮块（和 POJO / 接口一致），点「编辑」才切 textarea ---- */
  {
    const nodes = collect(panel);
    const cb = nodes.find((n) => n.props && typeof n.props.code === 'string' && 'lang' in n.props);
    check('生成结果用的是 CodeBlock（带 code / lang），不是裸 textarea', !!cb, nodes.map((n) => n.type).slice(0, 20));
    check('代码块语言跟着生成目标走（java）', !!cb && cb.props.lang === 'java', cb && cb.props.lang);

    const editBtn = nodesOf(panel, rt2.antd.Button).find((n) => textOf(n) === '编辑');
    check('有「编辑」入口（手改能力保留）', !!editBtn, nodesOf(panel, rt2.antd.Button).map(textOf));
    editBtn.props.onClick();
    panel = rt2.render(bp, props);
    const ta = collect(panel).find((n) => n.type === 'textarea');
    check('点「编辑」切成可写的 textarea', !!ta && typeof ta.props.onChange === 'function', ta && ta.type);
    check('切回按钮文案变成「看高亮」', nodesOf(panel, rt2.antd.Button).some((n) => textOf(n) === '看高亮'), 'no toggle back');

    const backBtn = nodesOf(panel, rt2.antd.Button).find((n) => textOf(n) === '看高亮');
    backBtn.props.onClick();
    panel = rt2.render(bp, props);
    check(
      '点「看高亮」回到 CodeBlock',
      !!collect(panel).find((n) => n.props && typeof n.props.code === 'string' && 'lang' in n.props),
      'not back to code block'
    );
  }

  /* ---- v0.61：参数面板里的毫秒灰字换算（真渲染一层，不是只验函数） ---- */
  {
    const { msHint } = require('../shared/uiActions.js');
    const ModalM = rt2.load(ACTION_MODAL).default;
    const renderModal = (params) =>
      ModalM({
        open: true,
        action: actionById('wait-timeout'),
        params,
        elements: [],
        pageId: 'p1',
        editing: false,
        error: '',
        onChange: () => {},
        onCancel: () => {},
        onOk: () => {}
      });
    check('参数面板：填 3000 时显示「= 3 秒」', hasText(renderModal({ ms: 3000 }), '= 3 秒'), 'no ms hint');
    check('参数面板：填 2500 时显示「= 2.5 秒」', hasText(renderModal({ ms: 2500 }), '= 2.5 秒'), 'no ms hint 2500');
    check('参数面板：没填时不显示任何换算', !hasText(renderModal({}), '= 0 秒') && msHint('') === '', 'hint on empty');
  }

  /* ---- 没选页面时元素下拉的提示 ---- */
  const rt3 = createRuntime();
  const bp3 = rt3.load(BRICKS).default;
  const props3 = { pages: [], pageId: '', onSelectPage: () => {}, pageName: '', pageUrl: '', elements: [], lang: 'python', onCopy: () => {} };
  let panel3 = rt3.render(bp3, props3);
  const clickBrick3 = nodesOf(panel3, rt3.antd.Button).find((n) => textOf(n) === '点击');
  clickBrick3.props.onClick();
  panel3 = rt3.render(bp3, props3);
  const modal3 = collect(panel3).find((n) => n.props && n.props.action && n.props.action.id === 'click');
  const modal3Tree = modal3.type(modal3.props);
  check('没选页面时参数面板提示「先在上面选页面」', hasText(modal3Tree, '先在上面选页面'), 'no hint');
  const elSelect3 = collect(modal3Tree).find((n) => n.type === rt3.antd.Select);
  check('没选页面时元素下拉被禁用', !!elSelect3 && elSelect3.props.disabled === true, elSelect3 && elSelect3.props.disabled);
  check('Python 目标下自动类名同理（空页面 → MyPage）', gen.pomClassNameFromPage('', '') === 'MyPage', gen.pomClassNameFromPage('', ''));

  /* ---- 类名输入框联动：自动类名跟着工具条上的类名走 ---- */
  const rt4 = createRuntime();
  const bp4 = rt4.load(BRICKS).default;
  const props4 = {
    pages: PAGES,
    pageId: 'p1',
    onSelectPage: () => {},
    pageName: 'login',
    pageUrl: '/login',
    className: 'MyLogin',
    elements: ELEMENTS,
    lang: 'java',
    onCopy: () => {}
  };
  let panel4 = rt4.render(bp4, props4);
  const radio4 = collect(panel4).find((n) => n.type === rt4.antd.Radio.Group);
  radio4.props.onChange({ target: { value: 'generated' } });
  panel4 = rt4.render(bp4, props4);
  check('积木区显示的自动类名跟工具条「类名」一致', hasText(panel4, '自动类名：MyLoginPage'), 'wrong auto class');

  /* ---------- 5.2.1 包名：受控 prop 与老行为（M5 的最后一米） ---------- */
  {
    /** 一步「点击元素」+ pomMode=generated → fileCode 里必然出现 LoginPage 的 import */
    const POM_STEPS = [
      {
        key: 'k1',
        actionId: 'click',
        params: { el: 'usernameInput' },
        elementMode: 'css',
        elementSelector: '#username'
      }
    ];
    const pkgProps = {
      pages: PAGES,
      pageId: 'p1',
      onSelectPage: () => {},
      pageName: '登录页',
      pageUrl: '/login',
      elements: ELEMENTS,
      lang: 'java',
      initialState: { steps: POM_STEPS, pomMode: 'generated', pomClass: '', pomVar: '' }
    };
    const markupOf = (p) => codeAreaOf(p).props.value || '';
    const ownPkgInput = (r, p) =>
      collect(p).some((n) => n.type === r.antd.Input && n.props.placeholder === '可选，如 com.test.test');
    /**
     * 渲染 + 点「复制」：拿到的就是 fileCode（带 package + import + class 的完整文件）。
     * 代码区里显示的是**方法体**，包名要看完整文件 —— 所以走复制这条真实路径。
     */
    const renderAndCopy = (r, props) => {
      let copied = '';
      const renderProps = Object.assign({}, props, { onCopy: (t) => (copied = t) });
      const panel = r.render(r.load(BRICKS).default, renderProps);
      const btn = nodesOf(panel, r.antd.Button).find(
        (n) => n.props.icon && n.props.icon.type === r.icons.CopyOutlined
      );
      if (btn) btn.props.onClick();
      return { panel, file: copied };
    };

    // (a) 不传 packageName：老行为不变 —— 自己的输入框还在，空包名 = 不写 package 行
    const rtKeep = createRuntime();
    const keep = renderAndCopy(rtKeep, pkgProps);
    check(
      '包名（不传 prop）：面板仍然渲染自己的输入框（向后兼容，别的调用方不受影响）',
      ownPkgInput(rtKeep, keep.panel),
      'own package input gone'
    );
    check(
      '包名（不传 prop）：POM import 仍是默认 com.test.pages，且不写 package 行（与改动前逐字一致）',
      keep.file.indexOf('import com.test.pages.LoginPage;') >= 0 && !/(?:^|\n)package\s/.test(keep.file),
      keep.file.split('\n').slice(0, 6).join(' | ')
    );

    // (b) 传 packageName='com.acme'：产物跟 prop 走，且不再出第二个输入框
    const rtCtl = createRuntime();
    const ctl = renderAndCopy(rtCtl, Object.assign({}, pkgProps, { packageName: 'com.acme' }));
    check(
      '包名（传 prop com.acme）：积木产物里是 import com.acme.pages.LoginPage;（与页面对象 package 同源）',
      ctl.file.indexOf('import com.acme.pages.LoginPage;') >= 0,
      ctl.file.split('\n').slice(0, 8).join(' | ')
    );
    check(
      '包名（传 prop com.acme）：完整文件的 package 行是 com.acme（测试类自己落在基包）',
      /(?:^|\n)package com\.acme;/.test(ctl.file),
      ctl.file.split('\n').slice(0, 3).join(' | ')
    );
    check(
      '包名（传 prop）：不再渲染自己的输入框，改成一行「包名在上方统一填」（同屏两个框会打架）',
      !ownPkgInput(rtCtl, ctl.panel) && hasText(ctl.panel, '包名在上方统一填'),
      'controlled mode still renders its own input'
    );

    // (c) 传已经带 .pages 的值：不叠第二层（和 javaPackageOf 同口径）
    const rtPages = createRuntime();
    const pagesFile = renderAndCopy(rtPages, Object.assign({}, pkgProps, { packageName: 'com.test.pages' })).file;
    check(
      '包名（传 prop com.test.pages）：import 是 com.test.pages.LoginPage；不会叠成 .pages.pages',
      pagesFile.indexOf('import com.test.pages.LoginPage;') >= 0 && pagesFile.indexOf('com.test.pages.pages') < 0,
      pagesFile.split('\n').slice(0, 8).join(' | ')
    );

    // (d) 传空串（CodegenPage 留空时就是这个）：等同「不传」，产物逐字一致
    const rtEmpty = createRuntime();
    const emptyFile = renderAndCopy(rtEmpty, Object.assign({}, pkgProps, { packageName: '' })).file;
    check(
      '包名（传空串）：走默认包且不写 package 行，产物与「不传」逐字相同',
      emptyFile === keep.file && emptyFile.indexOf('import com.test.pages.LoginPage;') >= 0,
      { empty: emptyFile.slice(0, 100), keep: keep.file.slice(0, 100) }
    );
  }

  /* ---------- 5.3 真实 React + antd 渲染（防 antd 用法写错） ---------- */
  function createRealLoader() {
    const cache = new Map();
    function load(file) {
      const abs = path.resolve(file);
      if (cache.has(abs)) return cache.get(abs);
      const src = fs.readFileSync(abs, 'utf8');
      const { code } = esbuild.transformSync(src, {
        loader: /\.tsx$/.test(abs) ? 'tsx' : 'ts',
        format: 'cjs',
        jsx: 'automatic',
        target: 'node18',
        charset: 'utf8',
        sourcefile: abs
      });
      const mod = { exports: {} };
      cache.set(abs, mod.exports);
      const req = (id) => {
        if (id === 'react') return require('react');
        if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
        if (id === 'antd') return require('antd');
        if (id === '@ant-design/icons') return require('@ant-design/icons');
        if (id.startsWith('.')) {
          const base = path.resolve(path.dirname(abs), id);
          const hit =
            ['.tsx', '.ts', '.js'].map((e) => base + e).filter((p) => fs.existsSync(p))[0] ||
            (fs.existsSync(base) ? base : null);
          if (!hit) throw new Error('测试找不到模块：' + id + '（来自 ' + abs + '）');
          const rel = path.relative(ROOT, hit).replace(/\\/g, '/');
          if (rel.indexOf('shared/') === 0) return require(hit);
          return load(hit);
        }
        /*
       * 裸包（dayjs 这类）：真 require。
       *
       * 这里以前一律抛错，是为了逼人给每个依赖写桩、别偷偷引入新依赖。但 src/utils.ts
       * 本身用了 dayjs，任何「格式化时间」的组件都会 import 它 —— 于是每加一个这样的组件
       * 就要在套件桩表里各补一行。相对路径（本地模块）仍走上面的严格分支，只有真 npm 包
       * 放行；找不到才报「没准备桩」。
       */
      try {
        return require(id);
      } catch (e) {
        throw new Error('测试没有为这个依赖准备桩：' + id);
      }
      };
      new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
      cache.set(abs, mod.exports);
      return mod.exports;
    }
    return load;
  }

  const RealBricks = createRealLoader()(BRICKS).default;
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  let realHtml = '';
  let realErr = '';
  try {
    realHtml = renderToStaticMarkup(
      React.createElement(RealBricks, {
        pages: PAGES,
        pageId: 'p1',
        onSelectPage: () => {},
        pageName: '登录页',
        pageUrl: '/login',
        elements: ELEMENTS,
        lang: 'java',
        onCopy: () => {}
      })
    );
  } catch (e) {
    realErr = e && e.message;
  }
  check('真实 React + antd 能把积木区渲染出来', !realErr && realHtml.length > 1000, realErr || String(realHtml.length));
  /**
   * v0.62：没代码时不再渲染 textarea（默认是高亮块，空状态给一句提示），
   * 所以这里验「代码区的容器渲染出来了」——有 textarea 或有 code-block 都算过。
   */
  check(
    '真实渲染结果里有代码区（textarea 或 code-block 容器）',
    /<textarea/.test(realHtml) || /code-block/.test(realHtml) || realHtml.indexOf('拼好步骤后，方法体会实时出现在这里') >= 0,
    realHtml.slice(0, 200)
  );
  check(
    '真实渲染结果里有积木库和 POM 三种模式',
    realHtml.indexOf('积木库') >= 0 && realHtml.indexOf('用本页生成的') >= 0 && realHtml.indexOf('选择已有类') >= 0,
    'missing text'
  );
  /**
   * v0.76.2：新开关和新动作必须在**渲染结果**里出现。
   * 光测生成器不够 —— 动作库加了但前端没接、开关加了但没渲染，生成器照样全绿，
   * 用户那边却是一个空档。这两条断言盯的就是「有没有真的接上」。
   */
  check(
    '真实渲染结果里有「失败截图」开关（生成器选项真的接到了 UI）',
    realHtml.indexOf('失败截图') >= 0,
    'missing 失败截图'
  );
  check(
    '真实渲染结果里积木库有新增的四个动作名',
    ['逐字输入', '点击并切到新标签页', '切进 iframe', '点击并处理弹窗'].every((n) => realHtml.indexOf(n) >= 0),
    ['逐字输入', '点击并切到新标签页', '切进 iframe', '点击并处理弹窗']
      .filter((n) => realHtml.indexOf(n) < 0)
      .join('、') || 'ok'
  );

  /* ============================================================
   * v0.76.2：P0 动作（逐字输入 / 切标签页 / iframe）+ P1（弹窗 / 失败截图）
   * ============================================================ */
  const mk = (lang, steps, extra) =>
    gen.generateSteps(
      Object.assign(
        {
          lang,
          className: 'DemoTest',
          packageName: 'com.demo',
          pomMode: 'none',
          elements: [
            { name: '按钮', mode: 'css', selector: '#btn' },
            { name: '支付按钮', mode: 'css', selector: '#payBtn' },
            { name: '外层按钮', mode: 'css', selector: '#outerBtn' }
          ],
          steps
        },
        extra || {}
      )
    );

  for (const id of ['type', 'open-tab', 'frame-enter', 'frame-exit', 'dialog']) {
    check('v0.76.2 动作库有「' + id + '」', !!actionById(id), id);
  }
  check('v0.76.2 动作库总数 39', UI_ACTIONS.length === 39, UI_ACTIONS.length);

  /* --- 逐字输入 --- */
  const typed = mk('java', [{ actionId: 'type', params: { el: '按钮', text: 'admin', delay: 120 } }]);
  check(
    '逐字输入（java）：pressSequentially + delay',
    typed.code.indexOf('pressSequentially("admin"') >= 0 && typed.code.indexOf('.setDelay(120)') >= 0,
    typed.code
  );
  const typedPy = mk('python', [{ actionId: 'type', params: { el: '按钮', text: 'admin', delay: 120 } }]);
  check(
    '逐字输入（python）：press_sequentially(delay=120)',
    typedPy.code.indexOf('press_sequentially("admin", delay=120)') >= 0,
    typedPy.code
  );

  /* --- 切新标签页 --- */
  const tab = mk('java', [
    { actionId: 'goto', params: { url: 'http://x' } },
    { actionId: 'open-tab', params: { el: '按钮' } }
  ]);
  check(
    '切新标签页（java）：waitForPage + page = newTab',
    tab.code.indexOf('context.waitForPage(() ->') >= 0 && tab.code.indexOf('page = newTab;') >= 0,
    tab.code
  );
  const tabPy = mk('python', [
    { actionId: 'goto', params: { url: 'http://x' } },
    { actionId: 'open-tab', params: { el: '按钮' } }
  ]);
  check(
    '切新标签页（python）：expect_page 上下文 + self.page = _tab.value',
    tabPy.code.indexOf('with self.context.expect_page() as _tab:') >= 0 &&
      tabPy.code.indexOf('self.page = _tab.value') >= 0,
    tabPy.code
  );

  /* --- iframe：进 / 出 --- */
  const frameSteps = [
    { actionId: 'click', params: { el: '外层按钮' } },
    { actionId: 'frame-enter', params: { selector: 'iframe#pay', name: 'payFrame' } },
    { actionId: 'click', params: { el: '支付按钮' } },
    { actionId: 'frame-exit', params: { name: 'payFrame' } },
    { actionId: 'click', params: { el: '外层按钮' } }
  ];
  const frameJava = mk('java', frameSteps);
  check(
    'iframe（java）：frameLocator 声明',
    frameJava.code.indexOf('FrameLocator payFrame = page.frameLocator("iframe#pay");') >= 0,
    frameJava.code
  );
  check(
    'iframe（java）：进 frame 后元素从 payFrame 找',
    frameJava.code.indexOf('payFrame.locator("#payBtn").click();') >= 0,
    frameJava.code
  );
  check(
    'iframe（java）：退出后回到 page',
    frameJava.code.lastIndexOf('page.locator("#outerBtn").click();') > frameJava.code.indexOf('frameLocator'),
    frameJava.code
  );
  check(
    'iframe（java）：进了 frame 就 import FrameLocator',
    (frameJava.imports || []).indexOf('com.microsoft.playwright.FrameLocator') >= 0,
    frameJava.imports
  );
  check(
    '没进 frame 时不 import FrameLocator',
    (mk('java', [{ actionId: 'click', params: { el: '按钮' } }]).imports || []).indexOf(
      'com.microsoft.playwright.FrameLocator'
    ) < 0
  );
  const framePy = mk('python', frameSteps);
  check(
    'iframe（python）：frame_locator + self.payFrame 定位',
    framePy.code.indexOf('self.payFrame = self.page.frame_locator("iframe#pay")') >= 0 &&
      framePy.code.indexOf('self.payFrame.locator("#payBtn").click()') >= 0,
    framePy.code
  );
  /**
   * 异常场景：变量名直接进 Java/Python 源码，`pay-frame` 会生成编译不过的
   * `FrameLocator pay-frame = ...`。必须换成安全名并说明，不能原样吐出去。
   */
  const badName = mk('java', [
    { actionId: 'frame-enter', params: { selector: 'iframe#pay', name: 'pay-frame' } },
    { actionId: 'click', params: { el: '支付按钮' } }
  ]);
  check(
    '异常：非法 iframe 变量名被换成 frame（不生成编译不过的代码）',
    badName.code.indexOf('FrameLocator frame = page.frameLocator("iframe#pay");') >= 0 &&
      badName.code.indexOf('frame.locator("#payBtn")') >= 0,
    badName.code
  );
  check(
    '异常：非法变量名必须给警告（不静默改写）',
    (badName.warnings || []).some((w) => w.indexOf('不是合法标识符') >= 0),
    badName.warnings
  );

  /**
   * 退出 iframe 不能生成赋值语句。
   *
   * 原来模板是 `%name% = null;`，两个坑都踩过：
   *   1. 变量名和「切进 iframe」不一致时（那边 payFrame、这边还用默认 frame）
   *      → Python 是动态属性还好，Java 得到 `frame = null;` 而 frame 从未声明 → 编译不过，
   *      而且**不报任何警告**；
   *   2. 名字对上也是死代码：给局部 FrameLocator 赋 null 什么也不改变。
   * 所以现在只生成一行注释，真正的作用是让后面的步回到 page 定位。
   */
  const frameExitJava = mk('java', frameSteps);
  check(
    'iframe（java）：退出不生成 `= null` 赋值',
    frameExitJava.code.indexOf('= null') < 0,
    frameExitJava.code
  );
  check(
    'iframe（java）：退出留一行注释说明定位回到 page',
    frameExitJava.code.indexOf('// 之后的定位回到 page') >= 0,
    frameExitJava.code
  );
  check(
    'iframe（python）：退出不生成 `= None` 赋值',
    framePy.code.indexOf('= None') < 0,
    framePy.code
  );
  /* 反向：名字不一致（最容易发生的手滑）也不能再吐出让 Java 编译不过的语句 */
  const exitMismatch = mk('java', [
    { actionId: 'frame-enter', params: { selector: 'iframe#pay', name: 'payFrame' } },
    { actionId: 'frame-exit', params: {} },
    { actionId: 'click', params: { el: '外层按钮' } }
  ]);
  check(
    '异常：退出 iframe 的变量名不一致，也不生成未声明变量',
    exitMismatch.code.indexOf('frame = null') < 0 &&
      exitMismatch.code.indexOf('FrameLocator frame') < 0 &&
      exitMismatch.code.lastIndexOf('page.locator("#outerBtn")') >= 0,
    exitMismatch.code
  );
  /* 反向：没切进去就退出 —— 流程错，要提示「可以直接删掉」，而不是静默无事发生 */
  const exitNoEnter = mk('java', [
    { actionId: 'frame-exit', params: {} },
    { actionId: 'click', params: { el: '按钮' } }
  ]);
  check(
    '异常：没切进 iframe 就退出 → 给警告',
    (exitNoEnter.warnings || []).some((w) => w.indexOf('没有「切进 iframe」') >= 0),
    exitNoEnter.warnings
  );

  /**
   * v0.82.5：两个「生成出来是废代码」的真实场景（用户拿积木拼出来过）。
   *
   *   1. 切进之后一步都没做就退出 —— `FrameLocator frame = ...` 声明出来从没被用过，
   *      Java 报「未使用的变量」，这两步对代码零作用；
   *   2. iframe 定位填成元素 id「2444」—— 生成 `page.frameLocator("2444")`，
   *      纯数字在 CSS 里不匹配任何元素，运行时一定失败。
   * 两条都不能静默放过（这正是「退出 iframe 代码好像有问题」的两种真因）。
   */
  const enterThenExit = mk('java', [
    { actionId: 'frame-enter', params: { selector: 'iframe#pay', name: 'payFrame' } },
    { actionId: 'frame-exit', params: { name: 'payFrame' } }
  ]);
  check(
    '异常：切进 iframe 后立刻退出 → 警告死代码',
    (enterThenExit.warnings || []).some((w) => w.indexOf('死代码') >= 0),
    enterThenExit.warnings
  );
  check(
    '负向对照：切进与退出之间有步骤 → 不报死代码',
    !(frameJava.warnings || []).some((w) => w.indexOf('死代码') >= 0),
    frameJava.warnings
  );
  const idSelector = mk('java', [
    { actionId: 'frame-enter', params: { selector: '2444', name: 'frame' } }
  ]);
  check(
    '异常：iframe 定位填纯数字 → 提示写成 #2444',
    (idSelector.warnings || []).some((w) => w.indexOf('#2444') >= 0),
    idSelector.warnings
  );
  check(
    '负向对照：正常 iframe 选择器不提示 id 写法',
    !(frameJava.warnings || []).some((w) => w.indexOf('#2444') >= 0),
    frameJava.warnings
  );

  /* --- 弹窗 --- */
  const dlgJava = mk('java', [{ actionId: 'dialog', params: { el: '按钮', how: 'accept' } }]);
  check(
    '弹窗（java）：onceDialog + d.accept()',
    dlgJava.code.indexOf('page.onceDialog(d -> {') >= 0 && dlgJava.code.indexOf('d.accept();') >= 0,
    dlgJava.code
  );
  const dlgDismiss = mk('python', [{ actionId: 'dialog', params: { el: '按钮', how: 'dismiss' } }]);
  check(
    '弹窗（python）：once("dialog") + d.dismiss()',
    dlgDismiss.code.indexOf('self.page.once("dialog", _on_dialog)') >= 0 &&
      dlgDismiss.code.indexOf('d.dismiss()') >= 0,
    dlgDismiss.code
  );
  check(
    '弹窗：how 缺省时默认 accept（不生成空调用）',
    mk('java', [{ actionId: 'dialog', params: { el: '按钮' } }]).code.indexOf('d.accept();') >= 0
  );

  /* --- 失败截图（默认关 / 打开后包 try） --- */
  const plain = mk('java', [{ actionId: 'click', params: { el: '按钮' } }]);
  check('失败截图默认关：产物里没有 try/catch', plain.code.indexOf('catch (Throwable t)') < 0, plain.code);

  const shotJava = mk('java', [{ actionId: 'click', params: { el: '按钮' } }], { shotOnFail: true });
  check(
    '失败截图（java）：try / catch Throwable / throw t',
    shotJava.code.indexOf('try {') >= 0 &&
      shotJava.code.indexOf('} catch (Throwable t) {') >= 0 &&
      shotJava.code.indexOf('throw t;') >= 0,
    shotJava.code
  );
  check(
    '失败截图（java）：截图路径带方法名',
    shotJava.code.indexOf('Paths.get("target/screenshots", "testDemo.png")') >= 0,
    shotJava.code
  );
  check(
    '失败截图（java）：截图自身失败被内层 catch 吞掉（不盖住原异常）',
    /catch \(Exception ignored\) \{[\s\S]*?\}/.test(shotJava.code) &&
      shotJava.code.indexOf('截图失败不能盖住用例本身的失败') >= 0,
    shotJava.code
  );

  const shotPy = mk('python', [{ actionId: 'click', params: { el: '按钮' } }], { shotOnFail: true });
  check(
    '失败截图（python）：try/except + 内层 try + raise',
    shotPy.code.indexOf('except Exception:') >= 0 &&
      shotPy.code.indexOf('self.page.screenshot(path="target/screenshots/test_demo.png")') >= 0 &&
      /\n\s+pass\n\s+raise/.test(shotPy.code),
    shotPy.code
  );
  check(
    '失败截图：步骤本身仍然逐条在 try 里（注释没丢）',
    shotPy.code.indexOf('# 1. 点击 按钮') >= 0,
    shotPy.code
  );

  /* --- 反向：POM + iframe 必须给警告而不是静默失效 --- */
  const pomFrame = gen.generateSteps({
    lang: 'java',
    className: 'DemoTest',
    packageName: 'com.demo',
    pomMode: 'existing',
    pomClass: 'PayPage',
    pomVar: 'payPage',
    elements: [{ name: '按钮', mode: 'css', selector: '#btn' }],
    steps: [
      { actionId: 'frame-enter', params: { selector: 'iframe#pay', name: 'payFrame' } },
      { actionId: 'click', params: { el: '按钮' } }
    ]
  });
  check(
    '反向：POM 模式下切 iframe 要警告（不静默失效）',
    (pomFrame.warnings || []).some((w) => w.indexOf('POM 模式下不生效') >= 0),
    pomFrame.warnings
  );


  /* ============================================================
   * 汇总
   * ============================================================ */
  const failed = results.filter((r) => !r.ok);
  console.log('===== 积木式动作拼装测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
})();