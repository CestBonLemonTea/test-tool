'use strict';
/**
 * 积木步骤 → 测试方法体（Java / Python）。
 *
 * ============================================================
 * 为什么和 shared/codegen.js 分开
 * ============================================================
 * codegen.js 顶部 require('ejs')，渲染进程（src/**）一 import 就把 ejs / fs 打进浏览器包。
 * 这个生成器只做字符串拼装，依赖只有零依赖的 locatorModes.js / javaPackage.js + 纯数据的 uiActions.js，
 * 所以 CodegenPage 能直接调用 —— 预览、测试、真实生成用的是同一份逻辑，不会各写一遍。
 *
 * 元素定位复用 v0.45 的 previewLocatorCode：
 *   pomMode = none               → page.locator("#username") / page.getByRole(AriaRole.BUTTON, ...)
 *   pomMode = generated/existing → loginPage.usernameInput() / login_page.username_input()
 *
 * @returns {{ code: string, imports: string[], warnings: string[] }}
 */

const {
  previewLocatorCode,
  normalizeLocatorMode,
  escapeDoubleQuoted
} = require('./locatorModes.js');
const { actionById, summaryOf } = require('./uiActions.js');
/**
 * Java 包名规则：和 shared/codegen.js、渲染层用的是**同一个**零依赖模块。
 *
 * 这个 require 不会把 fs / ejs 拖进浏览器包（javaPackage.js 只用内置正则和 Set），
 * 所以本文件仍然可以直接被渲染层 import —— 见文件头「为什么和 codegen.js 分开」。
 */
const { javaPackageOf, JAVA_DEFAULT_PACKAGES } = require('./javaPackage.js');

/** POM 三种模式（顺序即前端单选项顺序） */
const POM_MODES = ['none', 'generated', 'existing'];

/** 方法体缩进：4 个空格，和生成的 Java 类 / Python 模块保持一致 */
const INDENT = '    ';

/* ============================================================
 * 命名工具（自带一份，不依赖 shared/codegen.js —— 那份带 ejs）
 * ============================================================ */

/** 只保留 ASCII 字母数字（中文页面名 / 元素名会让标识符变成空串） */
function asciiWords(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

/** 转驼峰：user_name → userName；首字母小写 */
function camel(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => (c ? c.toUpperCase() : ''))
    .replace(/^[A-Z]/, (c) => c.toLowerCase());
}

/** 转帕斯卡：login-page → LoginPage */
function pascal(s) {
  const c = camel(s);
  return c.charAt(0).toUpperCase() + c.slice(1);
}

/** 转下划线小写：usernameInput → username_input（Python 方法名用） */
function snake(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** Java 标识符：缺省兜底成 element，绝不生成空的 .() */
function javaMember(name) {
  return camel(name) || 'element';
}

/** Python 标识符：同上下划线 */
function pyMember(name) {
  return snake(name) || 'element';
}

/** 元素名是否是合法标识符（POM 模式下会直接当方法名用） */
function isIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(name === undefined || name === null ? '' : name).trim());
}

/**
 * 「用本页生成的」POM 类名。
 *
 * 取值顺序和 shared/codegen.js 的 pageBaseName 完全一致：
 *   类名输入框 > 页面名 > 页面路径 > MyPage
 * （中文名字 asciiWords 之后为空，会顺延到下一个来源。）
 *
 * 必须共用同一套顺序：POM 类文件按 pageBaseName 命名，积木如果只看页面名，
 * 用户填了类名就会出现「文件叫 MyLoginPage.java、代码里 new LoginPage(page)」。
 *
 * 前端展示的自动类名也走这个函数，保证「显示什么类名」和「生成什么类名」一致。
 */
function pomClassNameFromPage(pageName, pageUrl, className) {
  const candidates = [className, pageName, pageUrl];
  for (const c of candidates) {
    const words = asciiWords(c);
    if (!words) continue;
    const base = pascal(words).replace(/Page$/, '');
    if (base) return base + 'Page';
  }
  return 'MyPage';
}

/**
 * POM 页面对象类**所在的包**（M5）。
 *
 * 为什么必须有：`fileCode` 是「完整文件」，会写盘、会被 IDEA 直接编译。
 * 方法体里有 `LoginPage loginPage = new LoginPage(page);`，
 * 但以前 imports 里只有 Playwright 自己的类 —— 保存出来的文件必然
 * `cannot find symbol: class LoginPage`，等于交出去一个编译不过的文件。
 *
 * 包名怎么定：**不自己拼了**，直接问 shared/javaPackage.js 的 javaPackageOf('page', …) ——
 * 和 codegen 生成页面对象文件时走的是同一个函数，所以「积木 import 的包」与
 * 「页面对象 package 行」不可能对不上（以前两边各拼一遍，就是要漂的那一处）：
 *   · 传了 packageName = com.acme → com.acme.pages
 *   · 没传 → codegen 的页面对象默认包 com.test.pages
 *   · 已经以 .pages 结尾的不再叠一层，避免 com.test.pages.pages
 *
 * 非法包名（界面那侧本来就会拦）退到默认包，而不是拼出 `.LoginPage` 这种半截 import：
 * 交一个包名不对但能编译的文件，比交一个语法就错的文件好。
 */
function pomPackageOf(packageName) {
  const res = javaPackageOf('page', packageName);
  return res.ok ? res.pkg : JAVA_DEFAULT_PACKAGES.page;
}

/**
 * 测试方法名：类名（去 Test 后缀）> 页面名 > 页面路径 > Flow。
 *   LoginFlowTest → testLoginFlow / test_login_flow
 *   login         → testLogin     / test_login
 */
function testMethodName(o, lang) {
  const explicit = String((o && o.methodName) || '').trim();
  const classBase = String((o && o.className) || '')
    .trim()
    .replace(/Test$/i, '');
  const candidates = [explicit, classBase, o && o.pageName, o && o.pageUrl];
  let base = 'Flow';
  for (const c of candidates) {
    const words = asciiWords(c);
    if (words) {
      base = pascal(words);
      break;
    }
  }
  const name = base || 'Flow';
  return lang === 'python' ? 'test_' + (snake(name) || 'flow') : 'test' + name;
}

/**
 * 测试**类名**（v0.65）。
 *
 * 和 testMethodName 分开：方法名是 testHow2j，类名是 How2jTest。
 * 注意别和 POM 的页面对象类名（pomClass，如 LoginPage）混了 ——
 * 那个是**被调用**的类，这个是**装着测试方法的**类，两者不同。
 *
 * ⚠️ 两门语言的命名习惯正好相反：
 *   · Java/TestNG：`How2jTest`（后缀）
 *   · Python/pytest：`TestHow2j`（**前缀**）—— pytest 默认只收集 `Test*` 开头的类，
 *     叫 `How2jTest` 的话类里的用例一个都不会被执行。这是实测踩到的坑。
 */
function testClassName(o, lang) {
  const py = lang === 'python';
  const explicit = String((o && o.className) || '').trim();
  let base = '';
  if (explicit) {
    base = pascal(explicit.replace(/^Test/i, '').replace(/Test$/i, ''));
  } else {
    for (const c of [o && o.pageName, o && o.pageUrl]) {
      const words = asciiWords(c);
      if (words) {
        base = pascal(words);
        break;
      }
    }
  }
  base = base || 'Flow';
  return py ? 'Test' + base : base + 'Test';
}

/**
 * Java fileCode 的类体成员（v0.74）：把方法体里用到的**自由变量**补成字段声明。
 *
 * 为什么得在这里推、而不是只让 generateSteps 传进来：
 *   积木面板的「复制 / 保存完整文件」是**自己**调 `wrapAsFile({code, imports, className, packageName, lang})`，
 *   并不经过 generateSteps。字段只写在 generateSteps 里的话，面板那条路仍然交出一个
 *   `page` 没声明的文件 —— 用户点「复制」拿到的还是编不过的东西。所以判定必须落在
 *   `wrapAsFile` 这个两条路都必经的地方。
 *
 * 为什么**只声明、不 new**：
 *   「谁来管浏览器生命周期」是产品决策，不该由代码生成偷偷决定。用户项目多半已有基类
 *   （BaseTest）或 TestNG `@BeforeClass` 在 create/launch；这里再生成一套
 *   `Playwright.create()` 只会两处打架：两个浏览器实例、两次登录，而且关不掉。
 *   所以只声明字段，运行期由用户注入（继承 / @BeforeClass / 手工赋值都行），
 *   编译期先把「名字和类型是对的」这一条守住。
 *
 * 另一个约束：**类型没 import 就不声明**。声明一个 `Page` 字段却没 import `Page`，
 * 只是把一个错误换成另一个错误，还把 javac 的报错位置挪到了字段上。
 */
function inferJavaFields(code, imports) {
  const text = String(code || '');
  const hasType = (name) => (imports || []).some((i) => new RegExp('\\.' + name + '$').test(String(i)));
  const fields = [];
  if (/\bpage\b/.test(text) && hasType('Page')) {
    fields.push({
      comment: '由你的基类 / 测试初始化负责创建；本文件只演示步骤，不负责启动浏览器。',
      code: 'protected Page page;'
    });
  }
  // 只有「清 Cookie / 关上下文」这两个动作会用到 context
  if (/\bcontext\b/.test(text) && hasType('BrowserContext')) {
    fields.push({ comment: '同上：context 也由你的基类 / 测试初始化负责创建。', code: 'protected BrowserContext context;' });
  }
  return fields;
}

/**
 * 把「方法 + import 清单」包成一个**真正能编译的文件**（v0.65）。
 *
 * 为什么必须这么做：
 *   以前积木面板的「复制 / 保存到文件」交出去的是
 *   `imports.join('\n') + '\n\n' + code` ——
 *   而 imports 是**裸全限定名**（`com.microsoft.playwright.Page`，没有 import 关键字），
 *   code 只是**一个孤立方法**（`@Test public void testX() {...}`，没有 class 包裹）。
 *   粘进 IDE 的结果就是用户实际遇到的那个文件：前几行是裸名字、然后直接 @Test，
 *   整个文件编译不过。v0.60 起说的「落盘即可编译」是错的，这里补正。
 *
 * @param {{code:string, imports:string[], className:string, packageName?:string, lang:string,
 *          fields?: Array<{comment?: string, code: string}>}} o
 *   fields 是**类体成员声明**（v0.74）：是为 `fileCode` 补的，`code`（纯方法体）里不出现。
 *   不传时按 `inferJavaFields` 从方法体里自己推（见下面的注释：面板会绕过 generateSteps 直接调这里）。
 * @returns {string} 完整文件内容
 */
function wrapAsFile(o) {
  const lang = (o && o.lang) === 'python' ? 'python' : 'java';
  const code = String((o && o.code) || '');
  if (!code.trim()) return '';
  const imports = Array.isArray(o.imports) ? o.imports.filter(Boolean) : [];
  const className = String((o && o.className) || (lang === 'python' ? 'TestFlow' : 'FlowTest'));
  const pkg = String((o && o.packageName) || '').trim();
  const fields = Array.isArray(o && o.fields)
    ? o.fields.filter((f) => f && String(f.code || '').trim())
    : lang === 'java'
      ? inferJavaFields(code, imports)
      : [];

  if (lang === 'java') {
    const importLines = imports.map((i) => 'import ' + i + ';');
    const head = [];
    if (pkg) head.push('package ' + pkg + ';', '');
    if (importLines.length) head.push.apply(head, importLines.concat(['']));
    const body = code
      .split('\n')
      .map((l) => (l.trim() === '' ? '' : INDENT + l))
      .join('\n');
    // 成员声明块：字段 + 一个空行，接在 class 左括号后面（class 体里先有字段、后有方法，符合 Java 阅读习惯）
    const fieldLines = [];
    for (const f of fields) {
      if (f.comment) fieldLines.push(INDENT + '// ' + f.comment);
      fieldLines.push(INDENT + String(f.code));
    }
    const fieldBlock = fieldLines.length ? fieldLines.join('\n') + '\n\n' : '';
    // head 已经以空串结尾（join 后是 "\n"），再补一个换行才是「import 块 + 空行 + class」
    return head.join('\n') + '\npublic class ' + className + ' {\n\n' + fieldBlock + body + '\n}\n';
  }

  // Python：imports 本身就是完整语句（from ... import ...），不用加关键字
  const head = imports.length ? imports.join('\n') + '\n\n' : '';
  const body = code
    .split('\n')
    .map((l) => (l.trim() === '' ? '' : INDENT + l))
    .join('\n');
  return head + 'class ' + className + ':\n' + body + '\n';
}

/* ============================================================
 * 参数替换
 * ============================================================ */

/** 字符串类参数的转义（引号由模板负责，这里只管内容） */
function escapeText(value) {
  return escapeDoubleQuoted(value === undefined || value === null ? '' : value);
}

/** 数字参数：不是数字就退回默认值 / 0，并给出提示（不抛异常） */
function numberValue(raw, fallback, warnings, label) {
  const n = Number(raw);
  if (String(raw === undefined || raw === null ? '' : raw).trim() !== '' && !Number.isFinite(n)) {
    warnings.push('「' + (label || '数字参数') + '」不是有效数字，已用 ' + fallback);
    return String(fallback);
  }
  return String(Number.isFinite(n) ? n : fallback);
}

/** 非 element 参数 → 填进模板的字面量 */
function formatParam(param, raw, warnings) {
  if (param.type === 'number') {
    const fallback = param.default === undefined ? 0 : param.default;
    return numberValue(raw, fallback, warnings, param.label || param.key);
  }
  if (param.type === 'boolean') {
    return raw === false || raw === 'false' || raw === 0 ? 'false' : 'true';
  }
  if (param.type === 'select') {
    // select 的取值一般是枚举常量名，模板自己决定要不要加引号，这里原样透传
    return String(raw === undefined || raw === null ? '' : raw);
  }
  return escapeText(raw);
}

/**
 * %el% 的替换规则。
 *
 * none 模式必须复用 locatorModes 的 previewLocatorCode（不要另写一套定位器生成）：
 * 定位方式/定位值可以是步骤自带的（选元素时快照），也可以按名字去 o.elements 里查。
 */
/**
 * 把一段定位器表达式挪进 iframe（v0.76.2）。
 *
 * 只改**前缀**：`page.getByRole(...)` → `frame.getByRole(...)`。
 * 为什么不重写整条链：Playwright 的 FrameLocator 和 Page 提供同一批定位方法，
 * 换掉前缀就是全部改动；重写链等于再实现一遍 locatorModes，那是第二份事实源。
 *
 * 认不出的写法（raw 里的整段表达式、POM 方法调用）原样返回，不猜。
 */
function intoFrame(code, frameVar) {
  if (!code || !frameVar) return code;
  if (code.indexOf(frameVar + '.') === 0) return code;
  if (code.indexOf('self.page.') === 0) return frameVar + '.' + code.slice('self.page.'.length);
  if (code.indexOf('page.') === 0) return frameVar + '.' + code.slice('page.'.length);
  return code;
}

function elementRef(step, o, ctx, elName) {
  const name = String(elName === undefined || elName === null ? '' : elName).trim();
  const lang = ctx.lang;

  if (ctx.pomMode !== 'none') {
    if (name && !isIdentifier(name)) {
      const msg =
        '元素名「' + name + '」不是合法标识符，POM 方法名（' + (lang === 'python' ? pyMember(name) : javaMember(name)) + '）可能编译不过';
      if (!ctx.warned.has(msg)) {
        ctx.warned.add(msg);
        ctx.warnings.push(msg);
      }
    }
    const member = lang === 'python' ? pyMember(name) : javaMember(name);
    /**
     * v0.76.2：POM 模式和 iframe 打架 —— 页面对象自己攥着 `self.page`，
     * 它生成的方法都从 page 开始找元素，套不进 FrameLocator。
     * 不静默吞掉：明确告诉用户这一层不生效，别让他以为切了 iframe。
     */
    if (ctx.frameVar) {
      const msg =
        '「切进 iframe」在 POM 模式下不生效：页面对象有自己的 page，生成的方法不会走 frame。' +
        '要操作 iframe 内元素，请把这步改用「不使用 POM」或手写';
      if (!ctx.warned.has(msg)) {
        ctx.warned.add(msg);
        ctx.warnings.push(msg);
      }
    }
    return ctx.pomVar + '.' + member + '()';
  }

  let mode = step.elementMode;
  let selector = step.elementSelector;
  const empty = selector === undefined || selector === null || String(selector).trim() === '';
  if (empty && Array.isArray(o.elements)) {
    const hit = o.elements.find((e) => e && String(e.name || '').trim() === name);
    if (hit) {
      mode = hit.mode;
      selector = hit.selector;
    }
  }

  const code = previewLocatorCode(normalizeLocatorMode(mode), selector, lang);
  if (code) {
    /**
     * v0.72：不只按 mode 判断要不要 import AriaRole。
     *
     * 以前是 `mode === 'role'` 才算，但 **raw（原生表达式）**模式的代码里
     * 也可能出现 `AriaRole.BUTTON` —— 那种情况下不 import 就编译不过。
     * 改成看**实际生成的代码**：里面有 AriaRole 就 import，比猜 mode 可靠。
     */
    if (/\bAriaRole\b/.test(code)) ctx.usesRole = true;
    /**
     * raw 不跨语言：java 写的表达式放进 python 文件里是语法错误。
     * 不自动翻译（raw 就是整段直出，没有可靠翻译手段），但要**明确警告**。
     */
    if (normalizeLocatorMode(mode) === 'raw' && lang !== 'java') {
      ctx.rawCrossLang = true;
    }
    // v0.76.2：当前在 iframe 里 → 把负责定位的根对象从 page 换成 frame
    return intoFrame(code, ctx.frameVar);
  }

  ctx.warnings.push('元素「' + (name || '未命名') + '」没有定位方式 / 定位值，先补一个再生成');
  // 兜底成合法表达式（能编译），不留 `.fill(...)` 这种语法错误
  return intoFrame(
    lang === 'python' ? 'self.page.locator("TODO")' : 'page.locator("TODO")',
    ctx.frameVar
  );
}

/* ============================================================
 * 生成入口
 * ============================================================ */

/**
 * 一条 UI 步骤。
 *
 * params 里有哪些键由积木自己决定（el / text / url / name / selector / ms …），
 * 所以这里只写常见的几个 + 索引签名 —— 写死成三五个键的话，每种积木都要回来补一次。
 *
 * @typedef {object} UiStep
 * @property {string} [actionId]        积木 id（goto / click / fill / assert-… 等）
 * @property {{el?: string, text?: string, url?: string, name?: string, selector?: string, [k: string]: any}} [params]
 *           这个积木的参数（任意表单值，所以是 any —— 各积木参数集不同，统一在 formatParam 里转字符串）
 * @property {string} [elementMode]     这一步自带的定位方式（css / xpath / role / raw …）
 * @property {string} [elementSelector] 这一步自带的定位值
 */

/**
 * @typedef {object} UiStepInput
 * @property {UiStep[]} [steps]        [{ actionId, params: {el: '页面元素name', text: '...'}, elementMode, elementSelector }]
 * @property {string} [lang]           'java' | 'python'
 * @property {string} [pomMode]        'none' | 'generated' | 'existing'
 * @property {string} [pomClass]       类名（generated 时从页面名推，existing 时用户填）
 * @property {string} [pomVar]         变量名（默认按类名推：LoginPage → loginPage / login_page）
 * @property {string} [pageName]       推类名用
 * @property {string} [pageUrl]        推类名用
 * @property {Array<object>} [elements] 可选：页面元素集合，步骤里没带定位值时按名字兜底查
 * @property {string} [methodName]     可选：显式指定测试方法名
 * @property {string} [className]      可选：类名输入框的值（POM 自动取名时优先级最高）
 * @property {string} [packageName]    Java 基包名（fileCode 的 package 行 / POM 的 import 用）
 * @property {boolean} [shotOnFail]    失败自动截图（默认关）
 */

/**
 * 生成结果。
 *
 * fileCode / testClassName 是 v0.65 / v0.72 加的「完整可编译文件」与推导出的类名，
 * 原来的返回类型标注里漏了它们，tsc 就按「返回了多余字段」报错。
 *
 * @param {UiStepInput} [o]
 * @returns {{ code: string, fileCode?: string, testClassName?: string, imports: string[], warnings: string[] }}
 */
function generateSteps(o) {
  const input = o || {};
  const warnings = [];
  const lang = input.lang === 'python' ? 'python' : 'java';
  const rawSteps = Array.isArray(input.steps) ? input.steps.filter(Boolean) : [];

  let pomMode = String(input.pomMode || 'none');
  if (POM_MODES.indexOf(pomMode) < 0) {
    warnings.push('不认识的 POM 模式「' + pomMode + '」，已按「不使用」处理');
    pomMode = 'none';
  }

  if (!rawSteps.length) {
    return {
      code: '',
      imports: [],
      warnings: warnings.concat(['还没有选任何步骤：先点左边的积木加一步']),
    };
  }

  /* ---------- 导航提示 ---------- */
  const gotoIndex = rawSteps.findIndex((s) => s && s.actionId === 'goto');
  if (gotoIndex < 0) {
    warnings.push('流程没有「打开地址」，可能需要先导航');
  } else if (gotoIndex > 0) {
    warnings.push('「打开地址」不在第一步，回放时可能先操作了还没打开的页面');
  }

  /* ---------- POM 类名 / 变量名 ---------- */
  let pomClass = String(input.pomClass || '').trim();
  if (pomMode === 'generated') {
    // 自动模式：取名规则和 POM 类生成共用一套（类名输入框 > 页面名 > 路径）。
    //
    // ⚠️ 这里**必须尊重已传进来的 pomClass**：
    //   UI 顶部的「类名」输入框在积木视图下仍然有效，用户改了类名就得用改后的。
    //   （v0.48.0 初版这里无条件覆盖，导致用户改类名不生效 —— 被单测抓出来。）
    pomClass =
      pomClass || pomClassNameFromPage(input.pageName, input.pageUrl, input.className);
  } else if (pomMode === 'existing' && !pomClass) {
    warnings.push('选了「用已有类」但类名是空的，先填页面对象类名');
    pomClass = 'MyPage';
  }

  let pomVar = String(input.pomVar || '').trim();
  if (pomMode !== 'none') {
    if (!pomVar) pomVar = lang === 'python' ? snake(pomClass) || 'pageObject' : camel(pomClass) || 'pageObject';
    else if (lang === 'python') pomVar = snake(pomVar) || 'page_object';
  }

  const ctx = {
    lang,
    pomMode,
    pomClass,
    pomVar,
    warnings,
    usesRole: false,
    /**
     * v0.74：方法体里直接用了 `context`（清 Cookie / 关上下文两个动作）时，类里也得有这个字段。
     * 置位在拼 import 之前（看实际生成的代码，而不是猜动作 id）。
     */
    usesContext: false,
    /** v0.72：出现过「原生表达式 + 非 Java」→ 产物里那段代码是原样直出的，要警告 */
    rawCrossLang: false,
    /** v0.76.2：当前正在 iframe 里时，负责定位的根对象（null = 在主文档） */
    frameVar: null,
    /** v0.76.2：出现过 frameLocator → Java 要 import FrameLocator */
    usesFrame: false,
    /** v0.82.5：「切进 iframe」是第几步 —— 用来发现「进了就出、中间没步骤」的死代码 */
    frameEnterStep: 0,
    /** 当前第几步（1 开始）：注释前缀用得到 */
    stepNo: 0,
    /** 同一句话只提示一次（同一个元素重复 3 次不必刷 3 遍） */
    warned: new Set(),
  };

  /* ---------- 逐条渲染 ---------- */
  const body = [];
  const usedIds = [];

  for (const step of rawSteps) {
    const action = actionById(step && step.actionId);
    if (!action) {
      warnings.push('不认识的动作「' + String((step && step.actionId) || '') + '」，已跳过');
      continue;
    }
    usedIds.push(action.id);

    let line = String(action[lang] || '');
    // 拷一份再改：下面可能规范化 iframe 变量名，不能改到调用方的步骤数据
    const params = Object.assign({}, (step && step.params) || {});

    /**
     * v0.76.2：iframe 的变量名会直接变成 Java/Python 的变量名，
     * 用户填「pay-frame」这种，生成出来的 `FrameLocator pay-frame = ...` 编译不过。
     * 不静默丢掉，换成安全的 `frame` 并说明。
     */
    if (action.id === 'frame-enter' || action.id === 'frame-exit') {
      const rawName = params.name === undefined || params.name === null ? '' : String(params.name).trim();
      if (rawName && !isIdentifier(rawName)) {
        const msg = '「' + action.name + '」的变量名「' + rawName + '」不是合法标识符，已改用 frame';
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
        params.name = 'frame';
      }
    }

    for (const p of action.params || []) {
      const raw = params[p.key];
      const missing = raw === undefined || raw === null || String(raw).trim() === '';
      if (missing && p.required) {
        const msg = '动作「' + action.name + '」缺少「' + (p.label || p.key) + '」';
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
      }

      let repl;
      if (p.type === 'element') {
        repl = elementRef(step, input, ctx, raw);
      } else {
        const value = missing ? (p.default === undefined ? '' : p.default) : raw;
        repl = formatParam(p, value, warnings);
      }
      // 用 split/join 而不是正则替换：替换内容里的 $ 不会被当成捕获组
      line = line.split('%' + p.key + '%').join(repl);
    }

    // v0.76.2：切进 / 退出 iframe 影响的是**后面**那些步的定位根对象，
    // 所以必须在参数替换之后、拼这一行之前把状态改好。
    if (action.id === 'frame-enter') {
      const nm = String(params.name === undefined || params.name === null ? '' : params.name).trim() || 'frame';
      const varName = lang === 'python' ? 'self.' + nm : nm;
      /*
       * v0.82.5：iframe 定位填成纯数字（用户抄了元素 id「2444」）时生成的
       * `page.frameLocator("2444")` 在浏览器里永远找不到 —— CSS 选择器里
       * 光秃秃的数字不匹配任何元素，id 必须写 `#2444`。不静默放过。
       */
      const sel = String(params.selector === undefined || params.selector === null ? '' : params.selector).trim();
      if (/^\d+$/.test(sel)) {
        const msg =
          '「切进 iframe」的定位「' + sel + '」是纯数字，像是元素 id：iframe 的 CSS 选择器要写成 #' + sel;
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
      }
      if (ctx.frameVar) {
        const msg = '又在 iframe 里切了一层 iframe：套娃只记最后一层，前面那层要自己补 frameLocator';
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
      }
      ctx.frameVar = varName;
      ctx.usesFrame = true;
      ctx.frameEnterStep = ctx.stepNo + 1;
    } else if (action.id === 'frame-exit') {
      /*
       * 退出本身不再生成运行代码（见 uiActions.js 里 frame-exit 的注释），
       * 真正的作用是把 ctx.frameVar 清掉，让**后面**那些步回到 page 定位。
       * 这里只提醒一种真实的流程错误：根本没切进去就退出。
       */
      if (!ctx.frameVar) {
        const msg = '没有「切进 iframe」就调了「退出 iframe」：这一步不影响生成结果，可以直接删掉';
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
      } else if (ctx.frameEnterStep === ctx.stepNo) {
        /*
         * v0.82.5：进了就出、中间一步都没有 ——
         *   FrameLocator frame = page.frameLocator("...");
         *   // 退出 iframe
         * 声明出来的 frame 从头到尾没被用过（Java 报「未使用的变量」），
         * 这两步对生成的代码没有任何作用。这就是用户看到「退出 iframe 的代码有问题」
         * 时最常见的那种流程：他本想在里面操作，忘了加步骤。
         */
        const msg =
          '「切进 iframe」之后没有任何步骤就「退出 iframe」：生成的 FrameLocator 是死代码（Java 会报未使用变量），这两步可以直接删掉，或者把要做的操作放进中间';
        if (!ctx.warned.has(msg)) {
          ctx.warned.add(msg);
          warnings.push(msg);
        }
      }
      ctx.frameVar = null;
      ctx.frameEnterStep = 0;
    }

    // 模板里还有没被 params 覆盖的 %key%（拼写错误在这里现形）
    const left = line.match(/%[A-Za-z0-9_]+%/g);
    if (left) {
      const msg = '动作「' + action.name + '」的模板里有未定义的占位符：' + left.join('、');
      if (!ctx.warned.has(msg)) {
        ctx.warned.add(msg);
        warnings.push(msg);
      }
    }

    // 多行模板（循环 / 连续两句，如「定时刷新」「退出并清空浏览器」）要逐行缩进，
    // 否则只有第一行在方法体里、后面的语句会掉到顶格
    //
    // v0.61：每步前面插一行注释，写清「这一步是在干什么」——
    //   // 3. 固定等待：3000 ms
    //   page.waitForTimeout(3000);
    // 积木拼出来的方法体隔几天自己都看不懂，注释是唯一能对回积木的东西。
    ctx.stepNo += 1;
    const summary = summaryOf(action, params);
    if (summary) {
      body.push(INDENT + (lang === 'python' ? '# ' : '// ') + ctx.stepNo + '. ' + summary);
    }
    for (const ln of line.split('\n')) body.push(INDENT + ln);
  }

  /* ---------- 拼方法 ---------- */
  const lines = [];
  const method = testMethodName(input, lang);
  if (lang === 'python') {
    lines.push('def ' + method + '(self):');
  } else {
    lines.push('@Test');
    lines.push('public void ' + method + '() {');
  }

  if (pomMode !== 'none') {
    lines.push(
      INDENT +
        (lang === 'python'
          ? pomVar + ' = ' + pomClass + '(self.page)'
          : pomClass + ' ' + pomVar + ' = new ' + pomClass + '(page);')
    );
  }
  /**
   * v0.76.2：失败自动截图（默认关）。
   *
   * 为什么要整段包一层 try：截图必须在**用例失败那一刻**拍，
   * 失败后 TestNG/pytest 直接抛出去，没有机会再补。
   *
   * 内层再包一次 try 是必须的 —— 截图本身也会失败（页面已关 / 目录不可写），
   * 那时代码会抛新异常把真正的失败信息盖掉，等于把排查线索换成一条无关报错。
   */
  if (input.shotOnFail && body.length) {
    const shotPath = 'target/screenshots/' + method + '.png';
    if (lang === 'python') {
      lines.push(INDENT + 'try:');
      for (const ln of body) lines.push(INDENT + ln);
      lines.push(INDENT + 'except Exception:');
      lines.push(INDENT + INDENT + 'try:');
      lines.push(INDENT + INDENT + INDENT + 'import os as _os');
      lines.push(INDENT + INDENT + INDENT + '_os.makedirs("target/screenshots", exist_ok=True)');
      lines.push(INDENT + INDENT + INDENT + 'self.page.screenshot(path="' + shotPath + '")');
      lines.push(INDENT + INDENT + 'except Exception:');
      lines.push(INDENT + INDENT + INDENT + 'pass');
      lines.push(INDENT + INDENT + 'raise');
    } else {
      lines.push(INDENT + 'try {');
      for (const ln of body) lines.push(INDENT + ln);
      lines.push(INDENT + '} catch (Throwable t) {');
      lines.push(INDENT + INDENT + 'try {');
      lines.push(
        INDENT +
          INDENT +
          INDENT +
          'java.nio.file.Path shot = java.nio.file.Paths.get("target/screenshots", "' +
          method +
          '.png");'
      );
      lines.push(INDENT + INDENT + INDENT + 'java.nio.file.Files.createDirectories(shot.getParent());');
      lines.push(INDENT + INDENT + INDENT + 'page.screenshot(new Page.ScreenshotOptions().setPath(shot));');
      lines.push(INDENT + INDENT + INDENT + 'System.out.println("[失败截图] " + shot.toAbsolutePath());');
      lines.push(INDENT + INDENT + '} catch (Exception ignored) {');
      lines.push(INDENT + INDENT + INDENT + '// 截图失败不能盖住用例本身的失败');
      lines.push(INDENT + INDENT + '}');
      lines.push(INDENT + INDENT + 'throw t;');
      lines.push(INDENT + '}');
    }
  } else {
    lines.push.apply(lines, body);
  }
  if (lang === 'java') lines.push('}');

  /**
   * v0.74：先看「实际生成的代码用了哪些自由变量」，再决定 import 和字段。
   * 猜动作 id 迟早会漏（「退出并清空浏览器」就是后来加的动作），看代码不会漏。
   */
  const methodText = lines.join('\n');
  ctx.usesContext = /\bcontext\b/.test(methodText);

  /* ---------- import ---------- */
  const imports = [];
  const has = (prefix) => usedIds.some((id) => id.indexOf(prefix) === 0);

  if (lang === 'java') {
    /**
     * `@Test` 的类型必须自己 import（v0.74）。
     *
     * 以前 import 清单里只有 Playwright 的类，方法体里的 `@Test` 却照发不误。
     * 门禁那侧用 CONTEXT_ANNOTATIONS（「注解归属由用户工程决定」）把它放过去了 ——
     * 结果是门禁不撒谎了，交出去的文件依然编不过：`cannot find symbol: class Test`。
     * 积木产物是一个**独立类**、不继承任何基类，注解类型只能自己带。
     */
    imports.push('org.testng.annotations.Test');
    // 只要方法体里出现 page（导航 / 按键 / 等 URL / 断言标题 / POM 注入），就要 Page
    imports.push('com.microsoft.playwright.Page');
    if (has('assert-')) {
      imports.push('static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat');
    }
    if (has('press')) imports.push('com.microsoft.playwright.Keyboard');
    if (has('wait-visible')) {
      imports.push('com.microsoft.playwright.Locator');
      imports.push('com.microsoft.playwright.options.WaitForSelectorState');
    }
    if (ctx.usesRole) imports.push('com.microsoft.playwright.options.AriaRole');
    // 「清 Cookie / 关上下文」两个动作用的是 context 字段（字段本身在下面 fields 里声明）
    if (ctx.usesContext) imports.push('com.microsoft.playwright.BrowserContext');
    if (ctx.usesFrame) imports.push('com.microsoft.playwright.FrameLocator');

    /**
     * M5：POM 模式必须把**被调用的页面对象类**一起 import。
     *
     * 只有 generated 能推：那类是按 `pomClassNameFromPage` 命名的、由本平台生成，
     * 包名 = `<用户填的包名>.pages`（没填就退到 codegen 模板里的 com.test.pages）。
     * existing 是「用户自己项目里已有的类」，包名无从得知 —— 猜一个只会让
     * 编译器报「程序包不存在」，比不 import 更难排查，所以只提示不猜。
     */
    if (pomMode === 'generated' && pomClass) {
      imports.push(pomPackageOf(input.packageName) + '.' + pomClass);
    } else if (pomMode === 'existing' && pomClass) {
      warnings.push(
        '选了「用已有页面类」，fileCode 里没法替你猜 ' + pomClass + ' 的包名 —— 请自己补 import，' +
          '或改用「用本页生成的」让平台连包名一起写对'
      );
    }
  } else if (has('assert-')) {
    imports.push('from playwright.sync_api import expect');
  }

  /**
   * M5（Python 侧）：生成的页面对象模块名和文件名同源（codegen 的 Python 页面对象是
   * `login_page.py` / `class LoginPage`），所以 import 能精确推出来：
   *   LoginPage → from login_page import LoginPage
   * 不 import 的话 fileCode 一运行就是 NameError（语法能过、跑起来必炸）。
   */
  if (lang === 'python' && pomMode === 'generated' && pomClass) {
    imports.push('from ' + (snake(pomClass.replace(/Page$/, '')) || 'my') + '_page import ' + pomClass);
  }

  const finalImports = Array.from(new Set(imports)).sort();

  /**
   * v0.72：raw 用在非 Java 目标下要警告。
   *
   * raw 存的是整段代码（通常从 codegen 抄的 Java 写法），切到 Python 时**原样输出** ——
   * 生成的 .py 里会赫然出现 `page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions()...)`。
   * 这是语法就错的代码，比报错更糟（报错至少让人停下来看）。
   * 不自动翻译（raw 本来就是整段直出，没有可靠翻译手段），只警告。
   */
  if (ctx.rawCrossLang) {
    warnings.push(
      '有步骤用了「原生表达式」定位，内容是原样输出的 —— Java 写法放进 ' +
        lang +
        ' 文件里语法会错。请改用具体定位方式，或在 ' +
        lang +
        ' 下手写一遍。'
    );
  }

  /**
   * v0.65：同时给出 `fileCode` —— 一个**真正能编译的完整文件**。
   *
   * code 保持原样（一个方法体），因为：
   *   · 很多测试逐字比对了 code（改了会大面积红）；
   *   · 有些场景用户就是想拿一段方法体贴进自己已有类里。
   * 而「复制 / 保存到文件」用的是 fileCode —— 那是要交给 IDE 的东西。
   *
   * v0.74：类体成员（`protected Page page;` 之类）不由这里传，交给 wrapAsFile 的
   * `inferJavaFields` 自己推 —— 面板的「复制 / 保存完整文件」是直接调 wrapAsFile 的，
   * 字段判定必须落在两条路都必经的位置，否则面板那条路漏字段（见 inferJavaFields 注释）。
   */
  const clsName = testClassName(input, lang);
  const fileCode = wrapAsFile({
    code: lines.join('\n'),
    imports: finalImports,
    className: clsName,
    packageName: input.packageName,
    lang
  });

  return {
    code: lines.join('\n'),
    /** 完整文件（package + import 语句 + class 包裹）；空步骤时为 '' */
    fileCode,
    /** 推导出来的测试类名（fileCode 里用的就是它） */
    testClassName: clsName,
    imports: finalImports,
    warnings,
  };
}

module.exports = {
  POM_MODES,
  generateSteps,
  pomClassNameFromPage,
  pomPackageOf,
  testMethodName,
  testClassName,
  wrapAsFile,
  camel,
  pascal,
  snake,
  asciiWords,
  isIdentifier,
};