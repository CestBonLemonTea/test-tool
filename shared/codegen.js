'use strict';
/**
 * 代码骨架生成器。
 *
 * 输入：接口记录（apis 集合的 data）
 * 输出：Java / Python 的测试代码骨架
 *
 * ============================================================
 * 设计要点
 * ============================================================
 * 1. **纯模板替换，不做 AST**
 *    读 OpenAPI 拿到的 path/method/参数，直接替换到模板字符串里。
 *    不做语法树逆向生成（成本高、易出错）。
 *
 * 2. **生成的是「骨架」不是「完整代码」**
 *    方法签名、请求路径、参数占位符、基础断言。
 *    业务逻辑和数据要用户自己填。
 *
 * 3. **用 EJS 模板**
 *    Node 生态最简单，语法接近 HTML。
 */

const ejs = require('ejs');
const { parseCreateTable } = require('./sqlschema');
const {
  LOCATOR_MODES,
  normalizeLocatorMode,
  splitRoleSelector,
  previewLocatorCode
} = require('./locatorModes');
/**
 * Java 包名规则：唯一实现在 shared/javaPackage.js。
 *
 * 为什么从这里搬走：本文件顶部 `require('ejs')` → ejs 又 require('fs')，
 * 渲染层（src/**）import 不了，只好抄副本 —— 三份实现（生成器 / uiStepGen / 界面）
 * 各自漂，M5 就是这么来的。搬到一个零依赖模块里，三处 require 的是同一个函数对象。
 * 下面 module.exports 仍然原样导出这几个名字，别的调用方一个字都不用改。
 */
const { isSafeJavaPackage, javaPackageOf, JAVA_SUB_PACKAGE } = require('./javaPackage');
const { TARGET_META } = require('./codegenTargetMeta');
/**
 * v0.82.0：环境变量（`{{name}}` 占位）。
 *
 * 为什么放在 shared/envResolve.js 而不是这里：那段逻辑渲染层也要用得上
 * （积木面板会 import shared/apiFlowGen.js），而本文件 require 了 ejs，渲染层进不来。
 * envResolve 是零依赖纯函数模块，两边共用同一份实现。
 */
const { substituteEnvVars, makeEnvLedger } = require('./envResolve');

/* ============================================================
 * 工具函数
 * ============================================================ */

/** 首字母大写 */
const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);

/** 转驼峰：pet-detail → petDetail */
function camel(s) {
  return String(s || '')
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => (c ? c.toUpperCase() : ''))
    .replace(/^[A-Z]/, (c) => c.toLowerCase());
}

/** 转帕斯卡：pet-detail → PetDetail */
function pascal(s) {
  const c = camel(s);
  return c.charAt(0).toUpperCase() + c.slice(1);
}

/** 从 URL 猜类名：/pet/{petId} → Pet */
function classNameFromUrl(url) {
  const parts = String(url || '')
    .split('?')[0]
    .split('/')
    .filter((p) => p && !p.startsWith('{'));
  const last = parts[parts.length - 1] || 'Api';
  return pascal(last);
}

/**
 * 只保留 ASCII 字母数字（其余按分隔符处理）。
 *
 * 为什么要这一步：类名 / 文件名必须是合法标识符。
 * 中文页面名（如「登录页」）直接丢给 camel/pascal 会被吃成「页」，
 * 生成的文件名就成了 `页Page.java` —— 这就是「预览文件名不完整」的根因。
 */
function asciiWords(s) {
  return String(s || '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

/** 转下划线小写：LoginPage → login_page（Python 文件名用） */
function snake(s) {
  return String(s || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/**
 * 页面对象的基名（不含 Page 后缀，模板和文件名会自己补）。
 *
 * 取值优先级：类名输入框 > 页面名 > URL 路径 > 'My'
 * 中文/特殊字符会被丢弃，丢干净了就顺延到下一个来源，
 * 避免出现 `页Page.java` 这种只剩一个字的文件名。
 */
function pageBaseName(page, override) {
  const urlBase = classNameFromUrl(page && page.url);
  const candidates = [override, page && page.name, urlBase === 'Api' ? '' : urlBase];
  for (const c of candidates) {
    const raw = asciiWords(c);
    if (!raw) continue;
    // 模板里写死了 `<%= className %>Page`，这里先去掉结尾的 Page，避免 LoginPagePage
    const base = pascal(raw).replace(/Page$/, '');
    if (base) return base;
  }
  return 'My';
}

/**
 * 「写进代码里的配置文件名」白名单（v0.74.3）。
 *
 * 为什么必须校验：这个名字会被原样拼进 Java / Python 的字符串字面量
 * （`Config.load("...")`）。放行引号、反斜杠、换行就等于在产物里留了个注入点 ——
 * 交出去的是一份要交给 javac / python 的源文件，不能因为它叫「只是文件名」就免检。
 *
 * 只收「单段 yaml 文件名」：路径由运行目录决定（config.yaml 就在 classpath / 工作目录里），
 * 这也和界面上那个下拉一致（台账里记的只有文件名，没有路径）。
 *
 * @returns {string} 合法文件名；空串 = 没指定；null = 非法
 */
function safeConfigFileName(raw) {
  const name = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!name) return '';
  // 单段文件名：不许带路径分隔符、不许有 ..，扩展名限定 .yaml/.yml
  if (name.indexOf('..') >= 0 || /[\\/:]/.test(name)) return null;
  if (!/^[\p{L}\p{N}_.-]+\.ya?ml$/iu.test(name)) return null;
  return name;
}

/* ============================================================
 * Java 包名（评审 §3.3 M5 / §3.6 A9 的遗留真 bug）
 * ============================================================
 * 规则本体已搬到 shared/javaPackage.js（零依赖，渲染层能直接 require），
 * 见文件顶部那段说明。这里不保留任何副本 —— 留一份就等于留一个漂移点。
 */

/** 从 URL 猜方法名：POST /pet → createPet */
function methodNameFromApi(method, url) {
  const m = String(method || 'GET').toUpperCase();
  const prefix = { GET: 'get', POST: 'create', PUT: 'update', DELETE: 'delete', PATCH: 'patch' }[m] || 'call';
  const parts = String(url || '')
    .split('?')[0]
    .split('/')
    .filter((p) => p && !p.startsWith('{'));
  const last = parts[parts.length - 1] || 'api';
  return prefix + pascal(last);
}

/** 解析 paramTable（JSON 字符串） */
function parseParams(raw) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

/** 解析 body（form-urlencoded → 键值对） */
function parseFormBody(body) {
  const out = [];
  for (const seg of String(body || '').split('&')) {
    const s = seg.trim();
    if (!s) continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    const k = decodeURIComponent(s.slice(0, i));
    const v = decodeURIComponent(s.slice(i + 1));
    out.push({ key: k, value: v });
  }
  return out;
}

/** 解析 body（JSON → 顶层键） */
function parseJsonBody(body) {
  try {
    const obj = JSON.parse(String(body || '{}'));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return Object.keys(obj).map((k) => ({ key: k, value: obj[k] }));
    }
  } catch (e) {
    /* ignore */
  }
  return [];
}

/**
 * 把接口记录转成模板上下文。
 *
 * v0.82.0：接环境变量。`api.envVars`（`[{key,value,secret}]`）是 IPC 层按
 * 「接口绑定环境 → 当前环境 → 没有」选好的一张变量表，这里只负责替换，不查库、不带站点逻辑。
 *
 * 形状见文件里 ApiRecord 的 typedef：api 是接口记录的 data（不是外层包装）。
 *
 * @param {ApiRecord} api apis 记录的 data
 * @param {{kind?: string, ledger?: import('./envResolve').EnvLedger}} [env] 目标语言 + 回执台账
 */
function buildContext(api, env) {
  const kind = env && env.kind === 'python' ? 'python' : 'java';
  const ledger = (env && env.ledger) || null;
  const vars = Array.isArray(api.envVars) ? api.envVars : [];
  /**
   * 为什么 vars 为空也照样调 substituteEnvVars：它开头有 `indexOf('{{') < 0` 的快路径，
   * 没有占位时原样返回。多写一个分支反而多一处「有的记录替换、有的不替换」的可能。
   */
  const subOpt = { vars, kind, ledger };

  const method = String(api.method || 'GET').toUpperCase();
  const urlRaw = String(api.url || '/');
  const url = substituteEnvVars(urlRaw, subOpt);
  /**
   * 注释/docstring 里用「看得见的形状」：密钥变量保持 `{{token}}` 原样。
   *
   * 不这么做会有两处硬伤：
   *   · Python 的 `"""GET /api/{{token}}"""` 一旦被塞进 `" + os.environ.get(...) + "`，
   *     三个引号会提前闭合，生成的文件直接语法错误；
   *   · 注释里出现 `System.getProperty("token", "")` 也没意义，还会让人以为是明文。
   * 类名/方法名/path 参数也按这个形状算 —— 否则 `{{token}}` 里的花括号会被
   * `pathParams` 当成路径参数 `{token}`。
   */
  const urlDisplay = substituteEnvVars(urlRaw, { vars, kind, displayMode: true });

  const params = parseParams(api.paramTable);
  const bodyType = String(api.bodyType || 'none');

  /**
   * IPC 层已经替换过一遍地址（必须先替换变量、再拼环境的根地址，见 ipc-codegen.js），
   * 那些被替换掉的名字在这里已经看不见了 —— 由它把名字带过来，回执才不漏。
   */
  if (ledger && Array.isArray(api.envVarsUsed)) {
    api.envVarsUsed.forEach((n) => {
      if (ledger.used.indexOf(n) < 0) ledger.used.push(n);
    });
  }

  // body 参数
  let bodyParams = [];
  if (bodyType === 'x-www-form-urlencoded' || bodyType === 'form-data') {
    bodyParams = parseFormBody(api.body);
  } else if (bodyType === 'json') {
    bodyParams = parseJsonBody(api.body);
  }

  return {
    name: String(api.name || ''),
    method,
    /**
     * url 是「落进请求那一行」的地址（密钥在这里已经是读配置的表达式片段）；
     * urlDisplay 是「落进注释/docstring」的地址。两个都用 URL 的原文算出来的，
     * 谁也不该拿 url 去拼类名。
     */
    url,
    urlDisplay,
    module: String(api.module || ''),
    className: classNameFromUrl(urlDisplay),
    methodName: methodNameFromApi(method, urlDisplay),
    // query/path/header 参数（示例值可能是 {{tenantId}} 这种占位）
    params: params.map((p) => ({
      name: p.name,
      in: p.in,
      type: p.type || 'string',
      required: !!p.required,
      example: substituteEnvVars(p.example || '', subOpt),
      desc: p.desc || ''
    })),
    // body 参数（请求体里的 {{token}} 也在这里替换；JSON 是先解析再替换值，
    // 所以值里带引号也不会把 JSON 解析搞坏）
    bodyParams: bodyParams.map((p) => {
      const raw = typeof p.value === 'string' ? p.value : JSON.stringify(p.value);
      return { key: p.key, value: substituteEnvVars(raw === undefined ? '' : raw, subOpt) };
    }),
    bodyType,
    hasBody: bodyParams.length > 0,
    // path 参数（URL 里的 {xxx}）—— 按 urlDisplay 算，占位里的花括号才不会混进来
    pathParams: (String(urlDisplay).match(/\{([^}]+)\}/g) || []).map((m) => m.slice(1, -1))
  };
}

/**
 * 变量替换回执（v0.82.0）—— 名字本身自解释，界面/测试直接读：
 *   used    这次真正替换进代码的变量名（含密钥变量）
 *   secrets 其中哪些是密钥（值没写进代码，写的是读配置的表达式）
 *   missing 最后仍然留在代码里的占位名（原样保留，同时进 warnings）
 *
 * 为什么单独给一份而不塞进 warnings：界面要「一眼看到有几个没填」，
 * 从一堆文案里数不支持。
 *
 * 为什么字段叫 `envVarsReceipt` 而不是 `envVars`：`envVars` 这个输入字段装的是
 * **变量表**（`[{key,value,secret}]`，含密钥明文），回执里装的是**名字清单**。
 * 两者同名会让人以为回执里能拿到值 —— 那就等于在返回值里给密钥开了后门。
 *
 * 注意回执里**故意没有** warnings：给界面的那份只报「哪个名字没填」，
 * 文案统一走生成结果的 warnings 数组，免得同一条告警两处都出现。
 *
 * @param {import('./envResolve').EnvLedger|null} ledger
 * @returns {{used: string[], secrets: string[], missing: string[]}}
 */
function envReceipt(ledger) {
  return {
    used: (ledger && ledger.used ? ledger.used : []).slice(),
    secrets: (ledger && ledger.secrets ? ledger.secrets : []).slice(),
    missing: (ledger && ledger.missing ? ledger.missing : []).slice()
  };
}

/* ============================================================
 * 模板
 * ============================================================ */

/** Java + REST Assured */
const TPL_JAVA_RESTASSURED = `package <%= pkg %>;

import io.restassured.RestAssured;
import io.restassured.response.Response;
import org.testng.annotations.BeforeClass;
import org.testng.annotations.Test;
<% if (useConfig && configPkg && configPkg !== pkg) { -%>
import <%= configPkg %>.Config;
<% } -%>

import static io.restassured.RestAssured.given;
import static org.testng.Assert.*;

/**
 * <%= name %>
 * <%= method %> <%= urlDisplay %>
 * 模块：<%= module %>
 *
 * 由「测试工作台」生成骨架，业务逻辑和数据请自行补充。
 */
public class <%= className %>ApiTest {

<% if (useConfig) { -%>
    /**
     * 地址从 config.yaml 读，换环境不用改代码。
     *
     * ⚠️ 依赖同工程里的 Config 类（「代码生成 → Java · 配置读取器」生成）。
     * 读不到配置文件时回落到下面的默认值，不会直接崩。
     */
    @BeforeClass
    public void setUp() {
<% if (configFile) { -%>
        // 界面选中的那份配置；临时切环境仍可 -DconfigFile=... 覆盖（系统属性优先）
        Config.load(System.getProperty("configFile", "<%= configFile %>"));
<% } else { -%>
        Config.load();
<% } -%>
        RestAssured.baseURI = Config.get("env.baseUrl", "http://localhost:8080");
    }
<% } else { -%>
    /**
     * 地址用硬编码默认值 + -D 覆盖（这套产物不读 config.yaml）。
     *
     * 为什么留这条老路子：有人只想要一个**能单独拷走就跑**的测试类，
     * 不想为了跑一条用例先备好配置读取器和 config.yaml。
     * 要换环境就 -DbaseUrl=https://test.example.com。
     */
    @BeforeClass
    public void setUp() {
        RestAssured.baseURI = System.getProperty("baseUrl", "http://localhost:8080");
    }
<% } -%>

    @Test
    public void test<%= methodName.charAt(0).toUpperCase() + methodName.slice(1) %>() {
        Response response = given()
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
            .contentType("application/x-www-form-urlencoded")
<% } else if (hasBody && bodyType === 'json') { -%>
            .contentType("application/json")
<% } else { -%>
            .contentType("application/json")
<% } -%>
<% if (params.length) { -%>
<% params.forEach(function (p) { -%>
<% if (p.in === 'query') { -%>
            .queryParam("<%= p.name %>", "<%= p.example || 'TODO' %>")
<% } else if (p.in === 'header') { -%>
            .header("<%= p.name %>", "<%= p.example || 'TODO' %>")
<% } -%>
<% }); -%>
<% } -%>
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
<% bodyParams.forEach(function (p) { -%>
            .formParam("<%= p.key %>", "<%= p.value %>")
<% }); -%>
<% } else if (hasBody && bodyType === 'json') { -%>
            .body("{\\n" +
<% bodyParams.forEach(function (p, i) { -%>
                  "  \\"<%= p.key %>\\": \\"<%= p.value %>\\"<%= i < bodyParams.length - 1 ? ',' : '' %>" + "\\n" +
<% }); -%>
                  "}")
<% } -%>
        .when()
            .<%= method.toLowerCase() %>("<%= url %>")
        .then()
            .statusCode(200)
            .extract().response();

        // TODO: 补充业务断言
        // assertEquals(response.jsonPath().getString("code"), "0");
    }
}
`;

/** Python + pytest + requests */
const TPL_PYTHON_PYTEST = `# -*- coding: utf-8 -*-
"""
<%= name %>
<%= method %> <%= urlDisplay %>
模块：<%= module %>

由「测试工作台」生成骨架，业务逻辑和数据请自行补充。
"""
import pytest
import requests
<% if (configFile || needOs) { -%>
import os
<% } -%>

<% if (useConfig) { -%>
# 地址从 config.yaml 读，换环境不用改代码。
# ⚠️ 依赖同工程里的 config_loader.py（「代码生成 → Python · 配置读取器」生成）。
# 读不到配置文件时回落到默认值，不会直接崩。
from config_loader import load as load_config, get as cfg_get

<% if (configFile) { -%>
# 界面选中的那份配置；临时切环境仍可 CONFIG_FILE=... 覆盖（环境变量优先）
load_config(os.environ.get("CONFIG_FILE", "<%= configFile %>"))
<% } else { -%>
load_config()
<% } -%>
BASE_URL = cfg_get("env.baseUrl", "http://localhost:8080")
<% } else { -%>
# 地址用硬编码默认值（这套产物不读 config.yaml）。
# 为什么留这条老路子：有人只想要一个能单独拷走就跑的测试文件，
# 不想为了跑一条用例先备好 config_loader.py 和 config.yaml。
# 换环境就改下面这一行。
BASE_URL = "http://localhost:8080"
<% } -%>


class Test<%= className %>:
    """<%= name %>"""

    def test_<%= methodName.replace(/[A-Z]/g, function (c) { return '_' + c.toLowerCase(); }) %>(self):
        """<%= method %> <%= urlDisplay %>"""
        url = BASE_URL + "<%= url %>"
<% if (params.length) { -%>
        params = {
<% params.forEach(function (p) { -%>
<% if (p.in === 'query') { -%>
            "<%= p.name %>": "<%= p.example || 'TODO' %>",
<% } -%>
<% }); -%>
        }
<% } else { -%>
        params = {}
<% } -%>
<% if (params.some(function (p) { return p.in === 'header'; })) { -%>
        headers = {
<% params.forEach(function (p) { -%>
<% if (p.in === 'header') { -%>
            "<%= p.name %>": "<%= p.example || 'TODO' %>",
<% } -%>
<% }); -%>
        }
<% } else { -%>
        headers = {}
<% } -%>
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
        data = {
<% bodyParams.forEach(function (p) { -%>
            "<%= p.key %>": "<%= p.value %>",
<% }); -%>
        }
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers, data=data)
<% } else if (hasBody && bodyType === 'json') { -%>
        json_body = {
<% bodyParams.forEach(function (p) { -%>
            "<%= p.key %>": "<%= p.value %>",
<% }); -%>
        }
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers, json=json_body)
<% } else { -%>
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers)
<% } -%>

        assert resp.status_code == 200, f"期望 200，实际 {resp.status_code}：{resp.text[:200]}"

        # TODO: 补充业务断言
        # body = resp.json()
        # assert body["code"] == 0
`;

/**
 * Playwright Java 里可能用到的类 → import 路径（v0.72）。
 *
 * 为什么需要这张表：以前只有「有 role 定位就 import AriaRole」一条规则，
 * 但 v0.66 加的**原生表达式（raw）**模式可以写任意代码 ——
 * 实测：
 *   raw 写 `page.getByRole(AriaRole.BUTTON, ...)` → 没 import AriaRole → 编译不过
 *   raw 写 `PlaywrightAssertions.assertThat(...)`  → 没 import → 编译不过
 *
 * 做法：扫所有元素的定位代码，出现哪个类就 import 哪个。
 * 不用「全套 import」是因为那会生成一堆没用的 import（IDE 一片黄线）。
 */
const PLAYWRIGHT_IMPORTABLE = [
  ['AriaRole', 'com.microsoft.playwright.options.AriaRole'],
  ['PlaywrightAssertions', 'com.microsoft.playwright.assertions.PlaywrightAssertions'],
  ['Playwright', 'com.microsoft.playwright.Playwright'],
  ['BrowserType', 'com.microsoft.playwright.BrowserType'],
  ['BrowserContext', 'com.microsoft.playwright.BrowserContext'],
  ['Browser', 'com.microsoft.playwright.Browser'],
  ['APIRequestContext', 'com.microsoft.playwright.APIRequestContext'],
  ['APIResponse', 'com.microsoft.playwright.APIResponse'],
  ['FrameLocator', 'com.microsoft.playwright.FrameLocator'],
  ['Frame', 'com.microsoft.playwright.Frame'],
  ['Selectors', 'com.microsoft.playwright.Selectors'],
  ['ConsoleMessage', 'com.microsoft.playwright.ConsoleMessage'],
  ['Dialog', 'com.microsoft.playwright.Dialog'],
  ['Download', 'com.microsoft.playwright.Download'],
  ['FileChooser', 'com.microsoft.playwright.FileChooser'],
  ['Request', 'com.microsoft.playwright.Request'],
  ['Response', 'com.microsoft.playwright.Response'],
  ['Route', 'com.microsoft.playwright.Route'],
  ['JSHandle', 'com.microsoft.playwright.JSHandle'],
  ['ElementHandle', 'com.microsoft.playwright.ElementHandle'],
  ['TimeoutError', 'com.microsoft.playwright.TimeoutError']
];

/**
 * 扫一段/多段代码，算出额外需要 import 的 Playwright 类。
 *
 * Locator / Page 是模板固定 import 的，不在这里重复。
 * `\b` 词边界是必须的：`BrowserContext` 里含 `Browser`，不加边界会多 import 一个。
 */
function collectPlaywrightImports(codes) {
  const text = (Array.isArray(codes) ? codes : [codes]).map((c) => String(c || '')).join('\n');
  const out = [];
  for (const [cls, path] of PLAYWRIGHT_IMPORTABLE) {
    if (new RegExp('\\b' + cls + '\\b').test(text)) out.push(path);
  }
  return out;
}

/** Playwright Page Object（Java） */
const TPL_PLAYWRIGHT_JAVA = `package <%= pkg %>;

import com.microsoft.playwright.Locator;
import com.microsoft.playwright.Page;
<% extraImports.forEach(function (p) { -%>
import <%= p %>;
<% }) -%>

/**
 * <%= className %> 页面对象
 *
 * 由「测试工作台」生成骨架。
 * 元素定位器请在平台里维护后重新生成，或手动补充。
 */
public class <%= className %>Page {

    private final Page page;

    public <%= className %>Page(Page page) {
        this.page = page;
    }

    // ===== 元素定位器 =====
<% elements.forEach(function (el) { -%>
    /** <%= el.desc || el.name %><% if (el.origName) { %>（原元素名：<%= el.origName %>）<% } %>（定位方式：<%= el.mode %>） */
    public Locator <%= el.name %>() {
        return <%= el.locator %>;
    }

<% }); -%>
    // ===== 常用操作 =====
    public void open(String baseUrl) {
        page.navigate(baseUrl + "<%= url %>");
    }
}
`;

/** Playwright Page Object（Python） */
const TPL_PLAYWRIGHT_PYTHON = `# -*- coding: utf-8 -*-
"""
<%= className %> 页面对象

由「测试工作台」生成骨架。
元素定位器请在平台里维护后重新生成，或手动补充。
<% if (rawCrossLang) { -%>

⚠️ 注意：下面有 <%= rawCount %> 个元素用的是「原生表达式」，内容是**原样输出**的。
   如果它们原本是 Java 写法，这里的语法就是错的 —— 请改写成 Python 或换成具体定位方式。
<% } -%>
"""
from playwright.sync_api import Page, Locator


class <%= className %>Page:
    """<%= className %> 页面"""

    def __init__(self, page: Page):
        self.page = page

    # ===== 元素定位器 =====
<% elements.forEach(function (el) { -%>
    @property
    def <%= el.name %>(self) -> Locator:
        """<%= el.desc || el.name %><% if (el.origName) { %>（原元素名：<%= el.origName %>）<% } %>（定位方式：<%= el.mode %>）"""
        return <%= el.locator %>

<% }); -%>
    # ===== 常用操作 =====
    def open(self, base_url: str):
        self.page.goto(base_url + "<%= url %>")
`;

/** Java POJO（带 Lombok） */
const TPL_POJO_JAVA = `package <%= pkg %>;

import lombok.Data;

/**
 * <%= className %>
 *
 * 由「测试工作台」生成（数据来源：JSON 或建表语句）。
 */
@Data
public class <%= className %> {
<% fields.forEach(function (f) { -%>

    /** <%- f.comment || f.key %> */
    private <%- f.javaType %> <%= f.name %>;
<% }); -%>
}
`;

/** Python Pydantic 模型 */
const TPL_DATACLASS_PYTHON = `# -*- coding: utf-8 -*-
"""
<%= className %>

由「测试工作台」生成（数据来源：JSON 或建表语句）。
"""
from typing import Any, List, Optional
from pydantic import BaseModel, Field


class <%= className %>(BaseModel):
<% fields.forEach(function (f) { -%>
    <%= f.name %>: <%- f.pyType %> = Field(default=None, description="<%- f.comment || f.key %>")
<% }); -%>
`;

/* ============================================================
 * 生成入口
 * ============================================================ */

/**
 * v0.65：自动化测试基类（Java + Playwright）—— 按架构评审重写过。
 *
 * 相对 v0.64 的四点改动（都是评审指出的硬伤）：
 *   1. 类改 abstract：TestNG 扫包时不会把它当「空测试类」跑一遍（以前会白起一次浏览器）；
 *   2. 字段去 static：static 在基类上是 JVM 级共享，parallel="classes" 时
 *      B 类的 @BeforeClass 会覆盖 A 的 browser，A 的 @AfterClass 又会去关 B 的浏览器。
 *      改成实例字段后，每个测试类各有一份；
 *   3. context/page 搬进 @BeforeMethod：以前建在 @BeforeClass 里，
 *      整个类的用例共用一个 context —— 上一个用例留下的 cookie / 弹窗会污染下一个。
 *      现在每个方法一个新 context（newContext 不启浏览器，很轻）；
 *   4. headless / slowMo 支持 -D 覆盖：默认仍是「边调边看」，但 CI 上能
 *      -Dheadless=true -DslowMo=0，否则无显示环境会启动即失败。
 *
 * 为什么不放积木：积木产物是一个方法体，而这是类级别的东西（字段 + 生命周期方法）。
 */
const TPL_JAVA_PLAYWRIGHT_BASE = `package <%= pkg %>;

import com.microsoft.playwright.Browser;
import com.microsoft.playwright.BrowserContext;
import com.microsoft.playwright.BrowserType;
import com.microsoft.playwright.Page;
import com.microsoft.playwright.Playwright;

import org.testng.annotations.AfterClass;
import org.testng.annotations.AfterMethod;
import org.testng.annotations.BeforeClass;
import org.testng.annotations.BeforeMethod;

/**
 * 自动化测试基类：浏览器生命周期 + 每个用例独立上下文。
 *
 * 用法：测试类继承它，方法体里直接用 page：
 *   public class LoginTest extends <%= className %> {
 *       @Test
 *       public void testLogin() {
 *           page.navigate("https://example.com/login");
 *       }
 *   }
 *
 * 可选启动参数（不传就用默认值）：
<% if (useConfig) { -%>
 *   运行参数从 config.yaml 的 browser 段读：
 *     browser.headless    无头模式（本地/CI 同一份代码，不靠 -D 传参）
 *     browser.timeoutMs   每个用例的默认超时（毫秒）
 *   ⚠️ 依赖同工程里的 Config 类（「代码生成 → Java · 配置读取器」生成）。
<% } else { -%>
 *   -Dheadless=true    无头模式（CI 必传，默认 false = 看得见窗口）
 *   -DslowMo=0         每步延迟毫秒（默认 500，方便看；正式跑建议 0）
<% } -%>
 *
 * 也可以在自己的 @BeforeMethod 里覆盖 setUpMethod，改成带 baseURL 的 context：
 *   context = browser.newContext(new Browser.NewContextOptions()
 *           .setBaseURL("https://example.com"));
 * 设了 baseURL 之后，方法体里就能写 page.navigate("/login")。
 */
public abstract class <%= className %> {

    /**
     * 每个测试类一份（故意不用 static：static 在基类上是 JVM 级共享，
     * 开 TestNG parallel="classes" 时会互相关掉对方的浏览器）。
     */
    protected Playwright playwright;
    protected Browser browser;

    /** 每个测试方法一份：新 context 自带干净的 cookie / localStorage */
    protected BrowserContext context;
    protected Page page;

    @BeforeClass(alwaysRun = true)
    public void setUpClass() {
<% if (useConfig) { -%>
        // 先把配置读进来：浏览器参数都从 config.yaml 的 browser 段取
        //（Config 与基类同工程、同包时无需 import；不在同包就自己补一行 import）
<% if (configFile) { -%>
        Config.load(System.getProperty("configFile", "<%= configFile %>"));
<% } else { -%>
        Config.load();
<% } -%>
<% } -%>
        playwright = Playwright.create();
        browser = playwright.chromium().launch(
                new BrowserType.LaunchOptions()
<% if (useConfig) { -%>
                        // 无头/窗口由配置决定（browser.headless），CI 上不用再记一个 -D 参数
                        .setHeadless(Config.getBool("browser.headless", false))
                        /*
                         * v0.74.6：slowMo 也走配置（browser.slowMo）。
                         *
                         * 以前它单独用 -DslowMo=500，理由是「configBlocks 里没有这个键，不发明」。
                         * 但结果是同一个类的三个启动参数分居两处：headless / timeoutMs 在
                         * 配置文件里，slowMo 在命令行 —— 用户想调慢一点，不知道该改哪边。
                         * 现在 configBlocks 的 browser 段补上了 slowMo（默认 0，CI 不拖慢），
                         * 三个参数口径统一。
                         */
                        .setSlowMo(Config.getInt("browser.slowMo", 0)));
<% } else { -%>
                        // 想后台跑：-Dheadless=true（CI 上必须，否则启动即失败）
                        .setHeadless(Boolean.parseBoolean(System.getProperty("headless", "false")))
                        // 每步慢 N 毫秒，方便看；正式跑：-DslowMo=0
                        .setSlowMo(Double.parseDouble(System.getProperty("slowMo", "500"))));
<% } -%>
    }

    /** 每个用例开始前：新上下文 + 新页面（用例之间互不污染） */
    @BeforeMethod(alwaysRun = true)
    public void setUpMethod() {
        context = browser.newContext();
<% if (useConfig) { -%>
        // 默认超时统一走配置（browser.timeoutMs），别在每个用例里各写一份
        context.setDefaultTimeout(Config.getInt("browser.timeoutMs", 30000));
<% } -%>
        page = context.newPage();
    }

    /** 每个用例结束后：关上下文（连带页面），浏览器留着给下一个用例 */
    @AfterMethod(alwaysRun = true)
    public void tearDownMethod() {
        if (context == null) return;
        try {
            context.close();
        } catch (Exception e) {
            // 不往上抛（别让收尾异常盖住用例本身的失败），但要留痕
            System.err.println("关闭 context 失败：" + e.getMessage());
        } finally {
            context = null;
            page = null;
        }
    }

    /** 整个测试类结束后：关浏览器和 Playwright */
    @AfterClass(alwaysRun = true)
    public void tearDownClass() {
        if (browser != null) {
            try {
                browser.close();
            } catch (Exception e) {
                System.err.println("关闭 browser 失败：" + e.getMessage());
            } finally {
                browser = null;
            }
        }
        if (playwright != null) {
            try {
                playwright.close();
            } catch (Exception e) {
                System.err.println("关闭 playwright 失败：" + e.getMessage());
            } finally {
                playwright = null;
            }
        }
    }
}
`;

/**
 * 配置读取器（v0.74.1，Java）。
 *
 * 为什么需要：v0.74.0 产出了 config.yaml，但生成的测试类还在读
 * `System.getProperty("baseUrl", "http://localhost:8080")` —— 换个环境要改代码。
 * 这个类把 YAML 读成一个静态入口，测试类只需要 `Config.get("env.baseUrl")`。
 *
 * 为什么用 SnakeYAML 而不是自己解析：
 *   YAML 的缩进/锚点/多行字符串手写解析必然出错，而 SnakeYAML 是事实标准。
 *   代价是用户要在 pom.xml 里加一行依赖 —— 注释里已经写好了，复制即可。
 *
 * 为什么所有取值都有默认值兜底：
 *   读不到配置文件时不应该让整个测试类崩掉（比如有人只想跑单个方法），
 *   拿到默认值至少能跑起来，报错信息也留在 `loadedFrom` 里可查。
 */
const TPL_JAVA_CONFIG = `package <%= pkg %>;

import org.yaml.snakeyaml.Yaml;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Collections;
import java.util.Map;

/**
 * 读取 config.yaml（由「测试工作台 → 测试配置」生成）。
 *
 * ============================================================
 * 依赖：需要 SnakeYAML（二选一）
 * ============================================================
 *   Maven:
 *     <dependency>
 *       <groupId>org.yaml</groupId>
 *       <artifactId>snakeyaml</artifactId>
 *       <version>2.2</version>
 *     </dependency>
 *   Gradle:
 *     implementation 'org.yaml:snakeyaml:2.2'
 *
 * ============================================================
 * 用法
 * ============================================================
 *   Config.load();                            // 先看 -DconfigFile，再找 classpath / 工作目录的 config.yaml
 *   Config.load("config-test.yaml");          // 或者显式指定文件名（只认它，不回落）
 *   String baseUrl = Config.get("env.baseUrl");
 *   int port = Config.getInt("db.port", 3306);
 *   boolean headless = Config.getBool("browser.headless", true);
 *
 * ============================================================
 * 一套代码切环境
 * ============================================================
 * 同一份构建产物跑不同环境，靠启动参数换配置文件，代码不用改：
 *   mvn test -DconfigFile=config-test.yaml        // 测试
 *   mvn test -DconfigFile=config-staging.yaml     // 预发
 * 也可以在 pom 的 surefire 配置里把 configFile 钉成系统属性。
 *
 * 密码字段在 YAML 里是 \${ENV_VAR} 占位符，这里**不做替换** ——
 * 由你的运行环境（或 CI secrets）把真实值注入进来。
 */
public final class Config {

    private static Map<String, Object> root = Collections.emptyMap();
    private static String loadedFrom = "";

    private Config() {
    }

    /**
     * 加载配置。不给参数时按优先级找：
     *   1. 系统属性 configFile（-DconfigFile=config-staging.yaml）
     *   2. classpath:/config.yaml
     *   3. 工作目录下的 config.yaml
     *
     * 第 1 条就是「一套代码切环境」的开关。指定了却读不到时**回落到 config.yaml**：
     * 文件名手滑写错还硬报「没配置」的话，人会先去怀疑环境变量没生效，
     * 比直接回落到默认配置更难查。
     *
     * 显式传文件名（load("x.yaml")）只认这些名字、不回落 —— 老行为不变，
     * 老调用方不会因为这次改动换到别的配置文件。
     *
     * 找不到不抛异常：留空 map，后续 get 全部走默认值。
     * 这样单跑一个用例（没带配置文件）也能跑起来。
     */
    public static synchronized void load(String... candidates) {
        /*
         * v0.74.6：无参调用**幂等** —— 已经加载过就直接返回。
         *
         * 为什么必须这样：load() 原来每次都重新读文件。
         * 于是「Config.load("config-staging.yaml") 之后又 new DbHelper()」会把
         * 预发配置**静默覆盖**成 config.yaml（DbHelper 构造函数里调的是无参 load），
         * 用户显式指定的东西就这么没了 —— 而且没有任何提示。
         *
         * 边界：**显式传名字时仍然强制重读**（那是调用方的明确意图，不是碰巧）。
         */
        if ((candidates == null || candidates.length == 0) && !loadedFrom.isEmpty()) {
            return;
        }
        String[] tries;
        if (candidates != null && candidates.length > 0) {
            tries = candidates;
        } else {
            String fromProp = System.getProperty("configFile", "").trim();
            tries = fromProp.isEmpty()
                    ? new String[] { "config.yaml" }
                    : new String[] { fromProp, "config.yaml" };
        }
        for (String name : tries) {
            Map<String, Object> got = tryLoad(name);
            if (got != null) {
                root = got;
                loadedFrom = name;
                return;
            }
        }
        root = Collections.emptyMap();
        loadedFrom = "";
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> tryLoad(String name) {
        try (InputStream in = Config.class.getClassLoader().getResourceAsStream(name)) {
            if (in != null) {
                Object doc = new Yaml().load(in);
                if (doc instanceof Map) {
                    return (Map<String, Object>) doc;
                }
            }
        } catch (Exception ignored) {
            // classpath 读不到就继续试文件系统
        }
        try {
            Path p = Paths.get(name);
            if (Files.exists(p)) {
                Object doc = new Yaml().load(Files.newInputStream(p));
                if (doc instanceof Map) {
                    return (Map<String, Object>) doc;
                }
            }
        } catch (Exception ignored) {
            // 文件系统也读不到，交给调用方的默认值
        }
        return null;
    }

    /** 实际读到的配置文件（空串 = 没读到，全走默认值） */
    public static String loadedFrom() {
        return loadedFrom;
    }

    /**
     * 按点号路径取值：env.baseUrl、db.port。
     * 只支持「对象套对象」，数组按下标取（items.0.name）。
     */
    public static Object raw(String dotted) {
        String path = String.valueOf(dotted == null ? "" : dotted).trim();
        if (path.isEmpty()) {
            return null;
        }
        Object cur = root;
        for (String seg : path.split("\\\\.")) {
            if (cur instanceof Map) {
                cur = ((Map<?, ?>) cur).get(seg);
            } else if (cur instanceof java.util.List) {
                try {
                    cur = ((java.util.List<?>) cur).get(Integer.parseInt(seg));
                } catch (Exception e) {
                    return null;
                }
            } else {
                return null;
            }
            if (cur == null) {
                return null;
            }
        }
        return cur;
    }

    /** 取字符串；读不到就用默认值 */
    public static String get(String dotted, String def) {
        Object v = raw(dotted);
        return v == null ? def : String.valueOf(v);
    }

    public static String get(String dotted) {
        return get(dotted, "");
    }

    /** 取整数；读不到或不是数字就用默认值 */
    public static int getInt(String dotted, int def) {
        Object v = raw(dotted);
        if (v instanceof Number) {
            return ((Number) v).intValue();
        }
        try {
            return Integer.parseInt(String.valueOf(v).trim());
        } catch (Exception e) {
            return def;
        }
    }

    /** 取布尔；接受 true/false 以及 yaml 的 yes/no */
    public static boolean getBool(String dotted, boolean def) {
        Object v = raw(dotted);
        if (v instanceof Boolean) {
            return (Boolean) v;
        }
        String s = String.valueOf(v == null ? "" : v).trim().toLowerCase();
        if ("true".equals(s) || "yes".equals(s) || "on".equals(s) || "1".equals(s)) {
            return true;
        }
        if ("false".equals(s) || "no".equals(s) || "off".equals(s) || "0".equals(s)) {
            return false;
        }
        return def;
    }
}
`;

const TPL_PYTHON_CONFIG = `# -*- coding: utf-8 -*-
"""config.yaml 读取器（由「测试工作台 → 测试配置」生成）。

依赖：pip install pyyaml

用法：
    from config_loader import load, get, get_int, get_bool

    load()                                  # 先看环境变量 CONFIG_FILE，再找 config.yaml
    load("config-test.yaml")                # 或显式指定（只认它，不回落）
    base_url = get("env.baseUrl", "http://localhost:8080")
    port = get_int("db.port", 3306)
    headless = get_bool("browser.headless", True)

一套代码切环境（同一次安装，换环境只换环境变量）：
    CONFIG_FILE=config-staging.yaml pytest       # Linux / macOS
    set CONFIG_FILE=config-staging.yaml && pytest # Windows cmd
    $env:CONFIG_FILE="config-staging.yaml"; pytest # PowerShell

密码字段在 YAML 里是 \${ENV_VAR} 占位符，本模块**不做替换** ——
由你的运行环境（或 CI secrets）把真实值注入进来。
"""

from __future__ import annotations

import os
from typing import Any, Dict, List

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

_ROOT: Dict[str, Any] = {}
_LOADED_FROM = ""


def load(*candidates: str) -> str:
    """加载配置，返回实际读到的文件名（空串 = 没读到，全走默认值）。

    不给参数时的查找顺序：
      1. 环境变量 CONFIG_FILE（一套代码切环境的开关）
      2. config.yaml
      3. 任意 config-*.yaml（取文件名排序第一个）

    第 1 条是本模块「一套代码切环境」的入口：同一次安装，staging 跑
    CONFIG_FILE=config-staging.yaml pytest，生产跑 CONFIG_FILE=config-prod.yaml。
    指定了却读不到时会回落到 config.yaml —— 手滑写错文件名时硬报「没配置」
    比回落到默认配置更难查。

    显式传文件名（load("x.yaml")）只认这些名字、不回落，老行为不变。
    找不到不抛异常：单跑一个用例（没带配置文件）也能跑起来。
    """
    global _ROOT, _LOADED_FROM

    if yaml is None:
        raise RuntimeError("缺少依赖 pyyaml，请先 pip install pyyaml")

    names: List[str] = list(candidates) if candidates else []
    if not candidates:
        env_file = (os.environ.get("CONFIG_FILE") or "").strip()
        if env_file:
            names.append(env_file)
        names.append("config.yaml")
        try:
            extra = sorted(
                f for f in os.listdir(".") if f.startswith("config-") and f.endswith((".yaml", ".yml"))
            )
        except OSError:
            extra = []
        names += extra

    for name in names:
        if not name or not os.path.isfile(name):
            continue
        try:
            with open(name, "r", encoding="utf-8") as fh:
                doc = yaml.safe_load(fh)
        except Exception:
            continue
        if isinstance(doc, dict):
            _ROOT = doc
            _LOADED_FROM = name
            return name

    _ROOT = {}
    _LOADED_FROM = ""
    return ""


def loaded_from() -> str:
    """实际读到的配置文件（空串 = 没读到）"""
    return _LOADED_FROM


def raw(dotted: str) -> Any:
    """按点号路径取值：env.baseUrl / db.port / items.0.name"""
    path = str(dotted or "").strip()
    if not path:
        return None
    cur: Any = _ROOT
    for seg in path.split("."):
        if isinstance(cur, dict):
            cur = cur.get(seg)
        elif isinstance(cur, list):
            try:
                cur = cur[int(seg)]
            except (ValueError, IndexError):
                return None
        else:
            return None
        if cur is None:
            return None
    return cur


def get(dotted: str, default: Any = None) -> Any:
    """取字符串；读不到就用默认值"""
    v = raw(dotted)
    return default if v is None else str(v)


def get_int(dotted: str, default: int = 0) -> int:
    """取整数；读不到或不是数字就用默认值"""
    v = raw(dotted)
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, (int, float)):
        return int(v)
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return default


def get_bool(dotted: str, default: bool = False) -> bool:
    """取布尔；接受 true/false 以及 yaml 的 yes/no"""
    v = raw(dotted)
    if isinstance(v, bool):
        return v
    s = str(v if v is not None else "").strip().lower()
    if s in ("true", "yes", "on", "1"):
        return True
    if s in ("false", "no", "off", "0"):
        return False
    return default
`;

/**
 * 登录辅助（v0.74.4，Java + Playwright）。
 *
 * 为什么单独生成一个类：登录几乎每个 UI 用例都要做，而「用哪个账号、
 * 三个选择器是什么」全在 config.yaml 里 —— 每个测试类各抄一遍必然漂。
 *
 * 依赖（都在同工程里）：
 *   · Config（「Java · 配置读取器」生成，同包 com.test.base）
 *   · com.microsoft.playwright（Playwright Java）
 */
const TPL_JAVA_LOGIN_HELPER = `package <%= pkg %>;

import com.microsoft.playwright.Page;

/**
 * 登录辅助：按 config.yaml 里的 login.* 选择器 + accounts.* 账号登录。
 *
 * 用法：
 *   LoginHelper.login(page);                  // 用 config 里 login.defaultAccount 那个账号
 *   LoginHelper.login(page, "云服务器");       // 或者显式指定「测试账号」里的用途名
 *
 * 配置依赖（config.yaml）：
 *   env.baseUrl            根地址
 *   login.loginPath        登录页路径（默认 /login）
 *   login.userSelector     用户名输入框
 *   login.passwordSelector 密码输入框
 *   login.submitSelector   提交按钮
 *   login.defaultAccount   默认用哪个账号（用途名）
 *   login.successCheck     可选，登录成功的标志（URL 片段或选择器）
 *   accounts.<用途>.username / .password
 */
public final class LoginHelper {

    private LoginHelper() {
    }

    /** 用 login.defaultAccount 指定的账号登录 */
    public static void login(Page page) {
        login(page, "");
    }

    /**
     * 用指定用途名的账号登录。
     *
     * @param page         已打开的页面
     * @param accountLabel 「测试账号」里的用途名（如「管理员」）；空 = 用配置里的默认账号
     */
    public static void login(Page page, String accountLabel) {
        if (page == null) {
            throw new IllegalArgumentException("登录：page 不能为空（先 BaseTest 里 createPage）");
        }

        // v0.74.6：自己也 load 一次 —— 幂等，所以不会覆盖调用方的显式指定；
        // 但能让「单独调用 login()」的场景有配置可读（以前它假设别人已经 load 过，
        // 单独用时选择器全走默认值，跑到一半才失败）。
        Config.load();

        String label = (accountLabel == null || accountLabel.trim().isEmpty())
                ? Config.get("login.defaultAccount", "")
                : accountLabel.trim();
        if (label.isEmpty()) {
            throw new IllegalStateException(
                    "登录：没有指定账号。请在 config.yaml 的 login.defaultAccount 填一个用途名，"
                            + " 或调用 login(page, \\"管理员\\")");
        }

        String user = Config.get("accounts." + label + ".username", "");
        String pwd = Config.get("accounts." + label + ".password", "");
        if (user.isEmpty()) {
            throw new IllegalStateException(
                    "登录：config.yaml 里找不到账号「" + label + "」的 username。"
                            + " 检查 accounts." + label + " 这一段是否存在（注意 YAML 里中文用途名要原样写）");
        }

        String baseUrl = Config.get("env.baseUrl", "");
        String loginPath = Config.get("login.loginPath", "/login");
        page.navigate(baseUrl + loginPath);

        page.fill(Config.get("login.userSelector", "#username"), user);
        page.fill(Config.get("login.passwordSelector", "#password"), pwd);
        page.click(Config.get("login.submitSelector", "button[type=submit]"));

        // 登录成功的判定：配了就等它，没配就只等页面稳定（不能默认等太久，会拖慢每个用例）
        String check = Config.get("login.successCheck", "");
        if (!check.isEmpty()) {
            if (check.startsWith("/") || check.startsWith("http")) {
                page.waitForURL("**" + check + "**");
            } else {
                page.waitForSelector(check);
            }
        } else {
            page.waitForLoadState();
        }
    }
}
`;

/**
 * 登录辅助（v0.74.4，Python + Playwright）。
 *
 * 依赖：config_loader（同目录）+ playwright。
 */
const TPL_PYTHON_LOGIN_HELPER = `# -*- coding: utf-8 -*-
"""登录辅助：按 config.yaml 里的 login.* 选择器 + accounts.* 账号登录。

用法：
    from login_helper import login

    login(page)                 # 用 config 里 login.defaultAccount 那个账号
    login(page, "云服务器")      # 或显式指定「测试账号」里的用途名

配置依赖（config.yaml）：
    env.baseUrl            根地址
    login.loginPath        登录页路径（默认 /login）
    login.userSelector     用户名输入框
    login.passwordSelector 密码输入框
    login.submitSelector   提交按钮
    login.defaultAccount   默认用哪个账号（用途名）
    login.successCheck     可选，登录成功的标志（URL 片段或选择器）
    accounts.<用途>.username / .password
"""

from config_loader import load as _load_config, get as _get


def login(page, account_label: str = "") -> None:
    """用指定用途名的账号登录；account_label 为空则用 login.defaultAccount。"""
    if page is None:
        raise ValueError("登录：page 不能为空（先在 fixture 里创建 page）")

    _load_config()

    # v0.74.6：自己也 load 一次（load 是幂等的，不会覆盖调用方的显式指定），
    # 让「单独调用 login()」也有配置可读
    _load_config()

    label = (account_label or "").strip() or _get("login.defaultAccount", "")
    if not label:
        raise RuntimeError(
            "登录：没有指定账号。请在 config.yaml 的 login.defaultAccount 填一个用途名，"
            "或调用 login(page, '管理员')"
        )

    user = _get("accounts." + label + ".username", "")
    pwd = _get("accounts." + label + ".password", "")
    if not user:
        raise RuntimeError(
            "登录：config.yaml 里找不到账号「" + label + "」的 username。"
            " 检查 accounts." + label + " 这一段是否存在"
        )

    base_url = _get("env.baseUrl", "")
    login_path = _get("login.loginPath", "/login")
    page.goto(base_url + login_path)

    page.fill(_get("login.userSelector", "#username"), user)
    page.fill(_get("login.passwordSelector", "#password"), pwd)
    page.click(_get("login.submitSelector", 'button[type="submit"]'))

    check = _get("login.successCheck", "")
    if check:
        if check.startswith("/") or check.startswith("http"):
            page.wait_for_url("**" + check + "**")
        else:
            page.wait_for_selector(check)
    else:
        page.wait_for_load_state()
`;

/**
 * DB 工具（v0.74.4，Java）。
 *
 * 为什么生成一个类而不是让用例各写各的 JDBC：
 *   连接串拼法、参数绑定、ResultSet → Map 的搬运在三处以上重复就会漂；
 *   而「连哪个库」全在 config.yaml 里，用例只需要 query/update。
 *
 * 依赖：
 *   · Config（「Java · 配置读取器」生成，同包）
 *   · MySQL 时：mysql-connector-java（com.mysql.cj.jdbc.Driver）
 *   · SQLite 时：sqlite-jdbc（org.sqlite.JDBC）
 *   两个都只在用得到时才需要，注释里给了 Maven 坐标。
 */
const TPL_JAVA_DB_HELPER = `package <%= pkg %>;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 数据库访问工具：连接参数全部来自 config.yaml 的 db.* 段。
 *
 * 用法（记得 try-with-resources，否则连接不释放）：
 *   try (DbHelper db = new DbHelper()) {
 *       List&lt;Map&lt;String, Object&gt;&gt; rows = db.query("select * from orders where id = ?", 42);
 *       Map&lt;String, Object&gt; one = db.queryOne("select count(*) c from orders");
 *       int n = db.update("update orders set status = ? where id = ?", "PAID", 42);
 *   }
 *
 * 依赖坐标（只加你实际用的那个）：
 *   MySQL：
 *     &lt;dependency&gt;&lt;groupId&gt;com.mysql&lt;/groupId&gt;&lt;artifactId&gt;mysql-connector-j&lt;/artifactId&gt;
 *     &lt;version&gt;8.4.0&lt;/version&gt;&lt;/dependency&gt;
 *   SQLite：
 *     &lt;dependency&gt;&lt;groupId&gt;org.xerial&lt;/groupId&gt;&lt;artifactId&gt;sqlite-jdbc&lt;/artifactId&gt;
 *     &lt;version&gt;3.45.3.0&lt;/version&gt;&lt;/dependency&gt;
 */
public final class DbHelper implements AutoCloseable {

    private final Connection conn;

    public DbHelper() throws SQLException {
        Config.load();
        String driver = Config.get("db.driver", "mysql").trim().toLowerCase();
        if ("sqlite".equals(driver)) {
            // SQLite：文件路径就是 database，没有 host/port/user
            String file = Config.get("db.database", "");
            if (file.isEmpty()) {
                throw new IllegalStateException("DB：db.database 为空（SQLite 时它应该是 .db 文件路径）");
            }
            conn = DriverManager.getConnection("jdbc:sqlite:" + file);
        } else {
            String host = Config.get("db.host", "127.0.0.1");
            int port = Config.getInt("db.port", 3306);
            String database = Config.get("db.database", "");
            String charset = Config.get("db.charset", "utf8mb4");
            String url = "jdbc:mysql://" + host + ":" + port + "/" + database
                    + "?useUnicode=true&characterEncoding=" + charset
                    + "&serverTimezone=Asia/Shanghai&useSSL=false";
            conn = DriverManager.getConnection(url, Config.get("db.user", ""), Config.get("db.password", ""));
        }
    }

    /** 查询多行，每行一个 列名 → 值 的 Map（保持列顺序） */
    public List<Map<String, Object>> query(String sql, Object... params) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            bind(ps, params);
            try (ResultSet rs = ps.executeQuery()) {
                List<Map<String, Object>> rows = new ArrayList<>();
                ResultSetMetaData meta = rs.getMetaData();
                int cols = meta.getColumnCount();
                while (rs.next()) {
                    Map<String, Object> row = new LinkedHashMap<>();
                    for (int i = 1; i <= cols; i++) {
                        row.put(meta.getColumnLabel(i), rs.getObject(i));
                    }
                    rows.add(row);
                }
                return rows;
            }
        }
    }

    /** 查询一行；没有结果返回 null（不抛异常，调用方自己判） */
    public Map<String, Object> queryOne(String sql, Object... params) throws SQLException {
        List<Map<String, Object>> rows = query(sql, params);
        return rows.isEmpty() ? null : rows.get(0);
    }

    /** 执行 insert/update/delete，返回影响行数 */
    public int update(String sql, Object... params) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            bind(ps, params);
            return ps.executeUpdate();
        }
    }

    /** 真正执行 SQL 的那个连接（需要事务 / 批量时自己拿） */
    public Connection connection() {
        return conn;
    }

    private static void bind(PreparedStatement ps, Object... params) throws SQLException {
        if (params == null) {
            return;
        }
        for (int i = 0; i < params.length; i++) {
            ps.setObject(i + 1, params[i]);
        }
    }

    @Override
    public void close() {
        try {
            if (conn != null) {
                conn.close();
            }
        } catch (SQLException ignored) {
            // 关闭失败不掩盖用例本身的错误
        }
    }
}
`;

/**
 * DB 工具（v0.74.4，Python）。
 *
 * MySQL 用 pymysql（pip install pymysql）；SQLite 用内置 sqlite3，零依赖。
 */
const TPL_PYTHON_DB_HELPER = `# -*- coding: utf-8 -*-
"""数据库访问工具：连接参数全部来自 config.yaml 的 db.* 段。

用法：
    from db_helper import query, query_one, execute

    rows = query("select * from orders where id = %s", (42,))
    one = query_one("select count(*) as c from orders")
    n = execute("update orders set status = %s where id = %s", ("PAID", 42))

依赖：
    MySQL  -> pip install pymysql
    SQLite -> 内置 sqlite3，无需安装
"""

from typing import Any, Dict, List, Optional, Sequence

from config_loader import load as _load_config, get as _get, get_int as _get_int


def _connect():
    """按 db.driver 建连接。每次调用新连接（用例之间不共享状态，避免脏事务串味）。"""
    _load_config()
    driver = (_get("db.driver", "mysql") or "mysql").strip().lower()

    if driver == "sqlite":
        import sqlite3  # 内置

        file = _get("db.database", "")
        if not file:
            raise RuntimeError("DB：db.database 为空（SQLite 时它应该是 .db 文件路径）")
        conn = sqlite3.connect(file)
        conn.row_factory = sqlite3.Row
        return conn

    # 默认 MySQL
    try:
        import pymysql
    except ImportError as e:  # pragma: no cover
        raise RuntimeError("DB：缺少依赖 pymysql，请先 pip install pymysql") from e

    return pymysql.connect(
        host=_get("db.host", "127.0.0.1"),
        port=_get_int("db.port", 3306),
        user=_get("db.user", ""),
        password=_get("db.password", ""),
        database=_get("db.database", ""),
        charset=_get("db.charset", "utf8mb4"),
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=False,
    )


def query(sql: str, params: Sequence[Any] = ()) -> List[Dict[str, Any]]:
    """查询多行，返回 [ {列名: 值}, ... ]"""
    conn = _connect()
    try:
        cur = conn.cursor()
        cur.execute(sql, tuple(params))
        rows = cur.fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def query_one(sql: str, params: Sequence[Any] = ()) -> Optional[Dict[str, Any]]:
    """查询一行；没有结果返回 None（不抛异常）"""
    rows = query(sql, params)
    return rows[0] if rows else None


def execute(sql: str, params: Sequence[Any] = ()) -> int:
    """执行 insert/update/delete，返回影响行数（自动提交）"""
    conn = _connect()
    try:
        cur = conn.cursor()
        affected = cur.execute(sql, tuple(params))
        conn.commit()
        return int(affected)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
`;

/** 可用的生成目标 */
/**
 * 生成目标：**元数据来自 codegenTargetMeta.js，本文件只提供模板**。
 *
 * 为什么拆开：同一个「有哪些目标」以前在两处（这里 + src/mockApi.ts 手写一份），
 * 每次加目标都要记得改两处。v0.74.1 和 v0.74.4 各漏过一次，漏了不报错、
 * 只是预览里看不到新目标。现在元数据只有一份，模板留在生成器内部。
 */
const TPL_BY_KEY = {
  'java-restassured': TPL_JAVA_RESTASSURED,
  'pojo-java': TPL_POJO_JAVA,
  'playwright-java': TPL_PLAYWRIGHT_JAVA,
  'java-playwright-base': TPL_JAVA_PLAYWRIGHT_BASE,
  'python-pytest': TPL_PYTHON_PYTEST,
  'dataclass-python': TPL_DATACLASS_PYTHON,
  'playwright-python': TPL_PLAYWRIGHT_PYTHON,
  'java-config': TPL_JAVA_CONFIG,
  'python-config': TPL_PYTHON_CONFIG,
  'java-login-helper': TPL_JAVA_LOGIN_HELPER,
  'python-login-helper': TPL_PYTHON_LOGIN_HELPER,
  'java-db-helper': TPL_JAVA_DB_HELPER,
  'python-db-helper': TPL_PYTHON_DB_HELPER,
};

const TARGETS = TARGET_META.map((meta) => {
  const tpl = TPL_BY_KEY[meta.key];
  if (!tpl) {
    // 元数据里有、模板里没有 = 有人只加了一半，直接抛而不是生成空文件
    throw new Error('生成器缺模板：' + meta.key + '（codegenTargetMeta.js 里声明了它，但 TPL_BY_KEY 没有对应模板）');
  }
  return Object.assign({}, meta, { tpl });
});

/**
 * v0.63：一个测试类里放多个接口。
 *
 * 做法：把「类头」和「单个方法」拆开，多接口时循环渲染方法。
 * **单接口路径一行没动**（仍然用下面那个整份模板），所以老产物的字节完全不变；
 * 这里是额外的一条模板 + 一个「方法片」，两者共用同一份 EJS 变量，
 * 不会出现「单接口改了一处、多接口没跟上」。
 */
const TPL_JAVA_API_HEAD = `package <%= pkg %>;

import io.restassured.RestAssured;
import io.restassured.response.Response;
import org.testng.annotations.BeforeClass;
import org.testng.annotations.Test;
<% if (useConfig && configPkg && configPkg !== pkg) { -%>
import <%= configPkg %>.Config;
<% } -%>

import static io.restassured.RestAssured.given;
import static org.testng.Assert.*;

/**
 * <%= name %>
 * <%= method %> <%= urlDisplay %>
 * 模块：<%= module %>
 *
 * 由「测试工作台」生成骨架，业务逻辑和数据请自行补充。
 */
public class <%= className %>ApiTest {

<% if (useConfig) { -%>
    /**
     * 地址从 config.yaml 读，换环境不用改代码。
     *
     * ⚠️ 依赖同工程里的 Config 类（「代码生成 → Java · 配置读取器」生成）。
     * 读不到配置文件时回落到下面的默认值，不会直接崩。
     */
    @BeforeClass
    public void setUp() {
<% if (configFile) { -%>
        // 界面选中的那份配置；临时切环境仍可 -DconfigFile=... 覆盖（系统属性优先）
        Config.load(System.getProperty("configFile", "<%= configFile %>"));
<% } else { -%>
        Config.load();
<% } -%>
        RestAssured.baseURI = Config.get("env.baseUrl", "http://localhost:8080");
    }
<% } else { -%>
    /**
     * 地址用硬编码默认值 + -D 覆盖（这套产物不读 config.yaml）。
     *
     * 为什么留这条老路子：有人只想要一个**能单独拷走就跑**的测试类，
     * 不想为了跑一条用例先备好配置读取器和 config.yaml。
     * 要换环境就 -DbaseUrl=https://test.example.com。
     */
    @BeforeClass
    public void setUp() {
        RestAssured.baseURI = System.getProperty("baseUrl", "http://localhost:8080");
    }
<% } -%>

`;

const PART_JAVA_API_METHOD = `    @Test
    public void test<%= methodName.charAt(0).toUpperCase() + methodName.slice(1) %>() {
        Response response = given()
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
            .contentType("application/x-www-form-urlencoded")
<% } else if (hasBody && bodyType === 'json') { -%>
            .contentType("application/json")
<% } else { -%>
            .contentType("application/json")
<% } -%>
<% if (params.length) { -%>
<% params.forEach(function (p) { -%>
<% if (p.in === 'query') { -%>
            .queryParam("<%= p.name %>", "<%= p.example || 'TODO' %>")
<% } else if (p.in === 'header') { -%>
            .header("<%= p.name %>", "<%= p.example || 'TODO' %>")
<% } -%>
<% }); -%>
<% } -%>
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
<% bodyParams.forEach(function (p) { -%>
            .formParam("<%= p.key %>", "<%= p.value %>")
<% }); -%>
<% } else if (hasBody && bodyType === 'json') { -%>
            .body("{\\n" +
<% bodyParams.forEach(function (p, i) { -%>
                  "  \\"<%= p.key %>\\": \\"<%= p.value %>\\"<%= i < bodyParams.length - 1 ? ',' : '' %>" + "\\n" +
<% }); -%>
                  "}")
<% } -%>
        .when()
            .<%= method.toLowerCase() %>("<%= url %>")
        .then()
            .statusCode(200)
            .extract().response();

        // TODO: 补充业务断言
        // assertEquals(response.jsonPath().getString("code"), "0");
    }

`;

const TPL_JAVA_RESTASSURED_MULTI = TPL_JAVA_API_HEAD + `<%- methods %>}
`;

const TPL_PYTHON_PYTEST_HEAD = `# -*- coding: utf-8 -*-
"""
<%= name %>
<%= method %> <%= urlDisplay %>
模块：<%= module %>

由「测试工作台」生成骨架，业务逻辑和数据请自行补充。
"""
import pytest
import requests
<% if (configFile || needOs) { -%>
import os
<% } -%>

<% if (useConfig) { -%>
# 地址从 config.yaml 读，换环境不用改代码。
# ⚠️ 依赖同工程里的 config_loader.py（「代码生成 → Python · 配置读取器」生成）。
# 读不到配置文件时回落到默认值，不会直接崩。
from config_loader import load as load_config, get as cfg_get

<% if (configFile) { -%>
# 界面选中的那份配置；临时切环境仍可 CONFIG_FILE=... 覆盖（环境变量优先）
load_config(os.environ.get("CONFIG_FILE", "<%= configFile %>"))
<% } else { -%>
load_config()
<% } -%>
BASE_URL = cfg_get("env.baseUrl", "http://localhost:8080")
<% } else { -%>
# 地址用硬编码默认值（这套产物不读 config.yaml）。
# 为什么留这条老路子：有人只想要一个能单独拷走就跑的测试文件，
# 不想为了跑一条用例先备好 config_loader.py 和 config.yaml。
# 换环境就改下面这一行。
BASE_URL = "http://localhost:8080"
<% } -%>


class Test<%= className %>:
    """<%= name %>"""

`;

const PART_PYTHON_PYTEST_METHOD = `    def test_<%= methodName.replace(/[A-Z]/g, function (c) { return '_' + c.toLowerCase(); }) %>(self):
        """<%= method %> <%= urlDisplay %>"""
        url = BASE_URL + "<%= url %>"
<% if (params.length) { -%>
        params = {
<% params.forEach(function (p) { -%>
<% if (p.in === 'query') { -%>
            "<%= p.name %>": "<%= p.example || 'TODO' %>",
<% } -%>
<% }); -%>
        }
<% } else { -%>
        params = {}
<% } -%>
<% if (params.some(function (p) { return p.in === 'header'; })) { -%>
        headers = {
<% params.forEach(function (p) { -%>
<% if (p.in === 'header') { -%>
            "<%= p.name %>": "<%= p.example || 'TODO' %>",
<% } -%>
<% }); -%>
        }
<% } else { -%>
        headers = {}
<% } -%>
<% if (hasBody && bodyType === 'x-www-form-urlencoded') { -%>
        data = {
<% bodyParams.forEach(function (p) { -%>
            "<%= p.key %>": "<%= p.value %>",
<% }); -%>
        }
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers, data=data)
<% } else if (hasBody && bodyType === 'json') { -%>
        json_body = {
<% bodyParams.forEach(function (p) { -%>
            "<%= p.key %>": "<%= p.value %>",
<% }); -%>
        }
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers, json=json_body)
<% } else { -%>
        resp = requests.<%= method.toLowerCase() %>(url, params=params, headers=headers)
<% } -%>

        assert resp.status_code == 200, f"期望 200，实际 {resp.status_code}：{resp.text[:200]}"

        # TODO: 补充业务断言
        # body = resp.json()
        # assert body["code"] == 0

`;

const TPL_PYTHON_PYTEST_MULTI = TPL_PYTHON_PYTEST_HEAD + `<%- methods %>`;

/** JSON 值 → Java 类型 */
function javaTypeOf(v) {
  if (v === null || v === undefined) return 'Object';
  if (typeof v === 'boolean') return 'Boolean';
  if (typeof v === 'number') return Number.isInteger(v) ? 'Integer' : 'Double';
  if (Array.isArray(v)) return 'java.util.List<Object>';
  if (typeof v === 'object') return 'Object';
  return 'String';
}

/** JSON 值 → Python 类型 */
function pyTypeOf(v) {
  if (v === null || v === undefined) return 'Optional[Any]';
  if (typeof v === 'boolean') return 'Optional[bool]';
  if (typeof v === 'number') return Number.isInteger(v) ? 'Optional[int]' : 'Optional[float]';
  if (Array.isArray(v)) return 'Optional[List[Any]]';
  if (typeof v === 'object') return 'Optional[dict]';
  return 'Optional[str]';
}

/**
 * 从 JSON 生成模型字段。
 * @param {string} jsonText
 */
function fieldsFromJson(jsonText) {
  let obj;
  try {
    obj = JSON.parse(String(jsonText || '{}'));
  } catch (e) {
    return [];
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.keys(obj).map((k) => ({
    key: k,
    name: camel(k),
    javaType: javaTypeOf(obj[k]),
    pyType: pyTypeOf(obj[k]),
    comment: k
  }));
}

/* ============================================================
 * 元素名 → 合法标识符 + 去重（P1 修复）
 * ============================================================
 * 以前 POM 里的元素名只走 camel()，两种输入都会产出**坏代码**，而且一句提示都没有：
 *   · 「用户名输入框」→ camel 把中文当分隔符吃掉，只剩最后一个字「框」；
 *   · 两个元素都叫 login（或 camel 之后撞上）→ Java 两个 `public Locator login()`
 *     （方法重复定义，编译不过），Python 两个 `def login`（后者覆盖前者，
 *     **第一个元素静默消失**）。
 * 更要命的是 warnings 是空的：前端 doSave 会把这堆代码原样写进磁盘，同名覆盖还不弹确认。
 *
 * 现在的规则（**必须和 src/utils/playwrightSnippet.ts 的 elementIdentifier 逐字一致**：
 * 那份是「快速识别」入库和输入框预览用的，这边是真产物。两边一漂，用户就会看到
 * 「预览说 login、生成却是 框」或者「预览说要加后缀、生成里没有」）：
 *   1. 非 ascii 一律当分隔符 → 驼峰；纯中文没有 ascii 可拼，按行号兜底 elN；
 *   2. Java / Python 关键字补下划线（`class` → `class_`），否则 `def class(self)` 语法错；
 *   3. 重名加后缀 login / login2 / login3…，**不覆盖**（覆盖就是静默丢元素）；
 *   4. 每次改名都回报一条中文说明（warnings），原名留在方法注释里（el.origName）。
 */
const CODE_KEYWORDS = [
  // Java
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while',
  // Python
  'and', 'as', 'def', 'del', 'elif', 'except', 'from', 'global', 'in', 'is', 'lambda',
  'nonlocal', 'not', 'or', 'pass', 'raise', 'self', 'with', 'yield'
];

/**
 * 一个元素名 → 基础标识符（还没去重）。
 *
 * @param {string} raw   台账里用户填的名字（可能是中文 / 空 / 带空格）
 * @param {number} index 1 起的行号：纯中文拼不出 ascii 时用它兜底 elN
 */
function elementIdentBase(raw, index) {
  const parts = String(raw === undefined || raw === null ? '' : raw)
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const ascii = parts
    .map((p, i) => (i === 0 ? p[0].toLowerCase() + p.slice(1) : p[0].toUpperCase() + p.slice(1)))
    .join('');
  // 数字开头 / 纯符号 → 同样兜底 elN（`public Locator 2fa()` 编译不过）
  if (!ascii || !/^[A-Za-z_]/.test(ascii)) return 'el' + index;
  return CODE_KEYWORDS.indexOf(ascii) >= 0 ? ascii + '_' : ascii;
}

/**
 * 一条改名说明：第几个 / 原名 / 为什么 / 改成什么，一句话说全。
 *
 * 为什么不合并成「有 N 个元素被改名」：用户要知道**是哪几个**。
 * 生成的 el1/el2 到底对应页面上哪个框，合成一句之后就再也猜不出来了。
 */
function renameNote(rawName, rowNo, name, hit) {
  // 名字本身是合法标识符时，唯一还要动它的理由就是「首字母大写 / 不是小驼峰」
  const legal = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawName);
  let why;
  if (!rawName) why = '第 ' + rowNo + ' 个元素没填名字';
  else if (hit.count > 1) why = '第 ' + rowNo + ' 个元素「' + rawName + '」和第 ' + hit.first + ' 个元素重名';
  else if (CODE_KEYWORDS.indexOf(name.replace(/_$/, '')) >= 0) why = '第 ' + rowNo + ' 个元素「' + rawName + '」是 Java/Python 关键字';
  else if (!legal) why = '第 ' + rowNo + ' 个元素「' + rawName + '」不能当标识符（中文/空格/符号/数字开头）';
  else why = '第 ' + rowNo + ' 个元素「' + rawName + '」按小驼峰改写成 ' + name;
  return (
    why +
    '：生成代码里的方法名用 ' +
    name +
    // 空名字没有「原名」可留，别的都要在注释里留一份，否则对不上台账
    (rawName ? '，原名字留在方法注释里' : '') +
    (hit.count > 1 ? '（不加后缀的话 Java 会「方法已定义」编译不过，Python 后一个会覆盖前一个）' : '')
  );
}

/**
 * 生成代码。
 *
 * @typedef {object} ApiRecord
 * @property {string} [method]        HTTP 方法（缺省 GET）
 * @property {string} [url]           接口地址（可能是 `{{var}}` 占位）
 * @property {string} [path]          只存路径时的路径字段
 * @property {string} [name]          接口名
 * @property {string} [module]        所属模块（类名从它推）
 * @property {string} [paramTable]    query/path/header 参数的 JSON 文本
 * @property {string} [bodyType]      none / json / x-www-form-urlencoded / form-data
 * @property {string} [body]          请求体原文
 * @property {import('./envResolve').EnvVar[]} [envVars] 已按当前环境选好的变量表
 * @property {string[]} [envVarsUsed] IPC 层已经替换过的变量名（回执补全用）
 */

/**
 * @typedef {object} GenerateInput
 * @property {ApiRecord} [api]       接口记录（kind=api 用）
 * @property {ApiRecord[]} [apis]    多接口（kind=api 用，长度 > 1 时走「一个类 N 个方法」）
 * @property {{name?: string, url?: string, elements?: Array<{name?: string, mode?: string, selector?: string, desc?: string}>}} [page]
 *           页面信息（kind=page 用）：mode 缺省 = css；语义化定位由 shared/locatorModes.js 生成 getByXXX 调用
 * @property {string} [json]         JSON 文本（kind=model 用）
 * @property {string} [sql]          CREATE TABLE 文本（kind=model 用，优先于 json）
 * @property {string} [className]    类名（可选，覆盖自动推断）
 * @property {boolean} [useConfig]   生成的代码是否读 config.yaml（可选，默认 false = 硬编码默认值）。
 *           true 时接口类依赖 Config / config_loader，Playwright 基类从 config.yaml 的 browser 段读 headless / timeoutMs。
 *           老默认值改不得：v0.74.1 之前的所有产物都是硬编码那套。
 * @property {string} [configFile]   选中的配置文件名（可选，如 config-staging.yaml；只在 useConfig=true 时生效）。
 *           会写进产物的默认值里，运行期的 -DconfigFile / CONFIG_FILE 仍可覆盖它。
 *           非法（带路径、引号、..）时整份生成失败 —— 它要进字符串字面量。
 * @property {string} [packageName]  Java 基包名（可选）：留空 = 老默认 com.test.<子包>，填了就落它下面的子包。
 *           非法时整个生成失败（宁可报错，也不要交一份编译不过的文件）。
 *           理由和落点见上面 javaPackageOf（M5：包名漂移）。
 */

/**
 * 生成结果。成功时带 code/filename/target，失败时只带 message ——
 * 所以可选字段一律标成可选，别逼调用方先判 ok 再取一个不存在的字段。
 *
 * @typedef {object} GenerateResult
 * @property {boolean} ok
 * @property {string} [code]
 * @property {string} [filename]
 * @property {object} [target]           命中的生成目标（TARGETS 里那一条）
 * @property {number} [count]            多接口时生成的接口数
 * @property {string[]} [warnings]       代码能出、但用户该知道的事
 * @property {{used: string[], secrets: string[], missing: string[]}} [envVarsReceipt] 环境变量回执
 * @property {string} [message]          失败原因（ok=false 时）
 */

/**
 * @param {string} targetKey 生成目标
 * @param {GenerateInput} [input]
 * @returns {GenerateResult}
 */
function generate(targetKey, input = {}) {
  const target = TARGETS.find((t) => t.key === targetKey);
  if (!target) return { ok: false, message: '不认识的生成目标：' + targetKey };

  /**
   * v0.74.3：全局开关「生成的代码读配置」。
   *
   * 默认 false —— 这是有意的取舍：
   *   · v0.74.1 把接口类改成了**强制**读 config.yaml，于是「只想要一个能单独拷走
   *     就跑的测试类」的人被挡在门外（得先备好 Config.java / config_loader.py 和
   *     config.yaml 才能跑第一条用例）；
   *   · 默认值必须保住老产物：v0.74.1 之前的所有断言都期望「硬编码 + -D 覆盖」，
   *     默认 true 等于一次性推翻它们，而且默认走配置会让没配环境的人第一次生成
   *     就拿到跑不起来的代码 —— 默认值应该选「不会给人惊喜」的那一个。
   * 只有显式传 true 才生成配置依赖。
   */
  const useConfig = input.useConfig === true;

  /**
   * 界面上选中的那份配置（v0.74.3，可选）。
   *
   * 为什么要在生成器这层消费它：界面「配置」下拉选的是这份工程里的某份配置，
   * 选完却不写进代码的话，那个下拉就是个不生效的摆设。
   *
   * 只在读配置模式下有意义 —— 关掉开关时它必须彻底不参与生成，
   * 否则「关掉读配置」的产物里还残留一个 yaml 文件名，用户会以为它还在读。
   * 校验见 safeConfigFileName（这个名字最终要进字符串字面量）。
   */
  let configFile = '';
  if (useConfig) {
    const picked = safeConfigFileName(input.configFile);
    if (picked === null) {
      return {
        ok: false,
        message:
          '配置文件名「' +
          String(input.configFile) +
          '」不合法：只收单段 yaml 文件名（如 config-staging.yaml），不能带路径、引号或 ..'
      };
    }
    configFile = picked;
  }

  /**
   * 包名先算：它和「数据够不够生成」无关，越早报错越好 ——
   * 用户填错包名时不该先看到一堆别的提示。Python 目标没有包的概念，跳过。
   */
  let javaPkg = '';
  if (target.lang === 'java') {
    const pkgRes = javaPackageOf(target.kind, input.packageName);
    if (!pkgRes.ok) return { ok: false, message: pkgRes.message };
    javaPkg = pkgRes.pkg;
  }

  /**
   * v0.74.3：Config 类的包名（`java-config` 落 base 子包）。
   *
   * 为什么必须显式算出来并 import：
   *   javaPackageOf 让接口测试类落 `com.test.api`、配置读取器落 `com.test.base` ——
   *   **两个不同的包**。模板里直接写 `Config.get(...)` 而不 import，javac 会报
   *   `cannot find symbol: class Config`，用户看到的是「生成的代码一编译就红」。
   *
   * 为什么门禁一直没抓到（这次是 gen 子代理报出来的）：
   *   `test-generated-syntax` 判断「缺 import」靠 `importCorroborates`，
   *   而接口模板里有 `import static org.testng.Assert.*;` ——
   *   通配 import 让「缺外部依赖」与「缺 import」的判定一律放过。属门禁已知盲区。
   *
   * 位置必须在 headCtx / ctx 之前：多接口的类头在下面会用到它。
   * base 目标不需要（它自己和 Config 同包），模板里会再判一次 `configPkg !== pkg`。
   */
  const configPkg =
    target.lang === 'java' ? (javaPackageOf('base', input.packageName) || {}).pkg || '' : '';

  let ctx;

  /**
   * v0.82.0：环境变量替换的回执台账（`{used, secrets, missing, warnings}`）。
   *
   * 为什么收在这里而不是各分支自己攒：单接口、多接口、以及「一条都没替换」三种情况
   * 最后都要回给界面同一份东西，分支各攒一份就会漂。
   * 非 api 目标（页面对象 / POJO / 配置读取器）不接环境变量，回执恒为空数组。
   */
  const envLedger = makeEnvLedger();
  /** 密钥变量读配置的写法按目标语言分（java → System.getProperty，python → os.environ） */
  const envKind = target.lang === 'python' ? 'python' : 'java';
  const envInput = { kind: envKind, ledger: envLedger };

  if (target.kind === 'api') {
    /**
     * v0.63：一次勾多个接口 → 一个测试类里放 N 个 @Test 方法。
     *
     * 为什么这么做：真实接口测试很少「一个接口一个类」——登录、下单、查订单
     * 往往写在同一个业务类里共用 setUp。以前只能一次生成一个，用户还得自己
     * 手工把方法挪到一起。
     *
     * 单接口**不走这里**（仍然用原来那份整份模板），所以老产物的字节一字不变。
     */
    const apiList = Array.isArray(input.apis)
      ? input.apis.filter((a) => a && typeof a === 'object')
      : null;
    if (apiList && apiList.length > 1) {
      const spec =
        target.key === 'java-restassured'
          ? { tpl: TPL_JAVA_RESTASSURED_MULTI, part: PART_JAVA_API_METHOD }
          : target.key === 'python-pytest'
            ? { tpl: TPL_PYTHON_PYTEST_MULTI, part: PART_PYTHON_PYTEST_METHOD }
            : null;
      if (!spec) return { ok: false, message: '这个生成目标不支持一次生成多个接口' };

      const ctxs = apiList.map((a) => buildContext(a, envInput));
      // 方法名去重：同一路径不同 method 语种不同时也得是两个方法
      const seen = new Map();
      const methods = ctxs
        .map((c) => {
          const base = c.methodName || 'api';
          const n = (seen.get(base) || 0) + 1;
          seen.set(base, n);
          const ctx = n > 1 ? Object.assign({}, c, { methodName: base + n }) : c;
          return ejs.render(spec.part, ctx, { escape: (v) => v });
        })
        .join('\n');

      // 类名优先用户填的；否则用模块名（多个接口通常属于同一个模块），再退回第一个接口。
      // 模块名可能是中文（「用户」），pascal 之后只剩空串 —— 那种情况必须退回接口名，
      // 否则会生成 `public class 户ApiTest`（非法标识符）。
      const moduleClass = ctxs[0].module ? pascal(ctxs[0].module) : '';
      const headCtx = Object.assign({}, ctxs[0], {
        className:
          input.className || (/^[A-Za-z][\w$]*$/.test(moduleClass) ? moduleClass : ctxs[0].className),
        methods,
        // 多接口走另一份「类头」模板，包名同样要传进去（否则只有多接口这条链会漂）
        pkg: javaPkg,
        // v0.74.3：Config 在 base 子包，和测试类不同包 —— 类头模板也要能 import 它
        configPkg,
        // 开关同理：类头模板和单接口模板各有一份 setUp，漏传就会出现
        // 「单接口读配置、多接口不读」这种最难查的不一致
        useConfig,
        configFile,
        /**
         * v0.82.0：类头模板里也有那段 `configFile || needOs` 的 import。
         *
         * 单接口那条链是在主 ctx 上赋 needOs（见下面 ctx.needOs），多接口走的是另建的 headCtx，
         * 漏传就是 ejs 直接抛 `needOs is not defined` —— 生成整个挂掉，不是样式问题。
         * 所以这里显式算一遍：多接口时 secrets 是所有接口共用一个 ledger，任一命中就要 import os。
         */
        needOs: envKind === 'python' && envLedger.secrets.length > 0
      });

      let code;
      try {
        code = ejs.render(spec.tpl, headCtx, { rmWhitespace: false, escape: (v) => v });
      } catch (e) {
        return { ok: false, message: '模板渲染失败：' + (e && e.message) };
      }
      return {
        ok: true,
        code,
        filename: `${headCtx.className || 'Api'}ApiTest${target.ext}`,
        target,
        count: apiList.length,
        envVarsReceipt: envReceipt(envLedger)
      };
    }

    if (!input.api) return { ok: false, message: '缺少接口数据' };
    ctx = buildContext(input.api, envInput);
    if (input.className) ctx.className = input.className;
  } else if (target.kind === 'page') {
    const page = input.page || {};
    /**
     * 元素的定位代码在这里就生成好（模板只贴 <%= el.locator %>）。
     *
     * 好处：Java / Python 两套模板共用 shared/locatorModes.js 的同一份逻辑，
     * 前端表格里的实时预览也是这个函数 —— 预览和真生成不会说谎。
     */
    /**
     * 元素名治理：先转成合法标识符，再按出现顺序去重（规则见 elementIdentBase）。
     *
     * 这里多做两件事：
     *   · 记住「第几个元素先占了这个名字」—— 重名提示得说清和谁撞了，否则用户没法定位；
     *   · 每次改名收进 elementNotes，最后并进 warnings。**不做静默改名**：
     *     悄悄换掉方法名、代码里只剩 el1/el2，事后谁也对不上台账里的哪一行。
     */
    const owner = new Map(); // 最终方法名 → 是第几个元素占住的（重名提示要说清和谁撞了）
    const elementNotes = [];
    const elements = (page.elements || []).map((el, i) => {
      const mode = normalizeLocatorMode(el && el.mode);
      const selector = String((el && el.selector) || '');
      const rawName = String((el && el.name) || '').trim();
      const base = elementIdentBase(rawName, i + 1);
      /**
       * 重名不覆盖：login → login2 → login3。覆盖就等于静默丢元素。
       *
       * 为什么是 while 而不是「撞了就加个 2」：后缀本身也会撞上**后面元素自己起的名字**。
       * 例如 [login, login, login2]：第二行被改成 login2，第三行本来就叫 login2 ——
       * 一步到位的后缀会再造一对重名。循环挪到没人用过为止才是真的唯一。
       */
      let name = base;
      let n = 1;
      let withRow = 0;
      while (owner.has(name)) {
        withRow = withRow || owner.get(name);
        n += 1;
        name = base + n;
      }
      owner.set(name, i + 1);
      const hit = { count: n, first: withRow || i + 1 };
      if (name !== rawName) elementNotes.push(renameNote(rawName, i + 1, name, hit));
      return {
        name,
        mode,
        selector,
        desc: String((el && el.desc) || ''),
        // 改名后把原名带进方法注释，否则代码里只剩 el1/el2，用户认不出对应关系
        origName: rawName && name !== rawName ? rawName : '',
        locator: previewLocatorCode(mode, selector, target.lang)
      };
    });

    /**
     * v0.72：原生表达式（raw）不跨语言，要**明确警告**而不是静默产出坏代码。
     *
     * 实测踩到的：raw 里存的是 Java 表达式，切到 Python 目标时被原样输出 ——
     * 生成的 .py 文件里赫然是 `page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions()...)`。
     * 这是**语法就错的代码**，比报错更糟（报错至少会让人停下来看）。
     *
     * 不自动翻译的理由：raw 本来就是「整段代码直出」，没有可靠的翻译手段。
     * 能做的只有两件事：告诉用户 + 在产物里留一行显眼注释。
     */
    const rawEls = elements.filter((el) => el.mode === 'raw');
    const rawCrossLang = rawEls.length > 0 && target.lang !== 'java';

    ctx = {
      className: pageBaseName(page, input.className),
      url: String(page.url || '/'),
      elements,
      // v0.72：按实际用到的类补 import（raw 可能用 AriaRole / PlaywrightAssertions 等）
      extraImports: collectPlaywrightImports(elements.map((el) => el.locator + ' ' + el.selector)),
      rawCrossLang,
      rawCount: rawEls.length,
      // 元素改名说明：在下面统一并进 warnings（模板不用它）
      elementNotes
    };
  } else if (target.kind === 'model') {
    /**
     * 两种输入：
     *   input.json  → 从 JSON 响应体推断
     *   input.sql   → 从 CREATE TABLE 建表语句解析（规划要求「DB → POJO」，
     *                 这里不直连数据库，改成粘贴建表语句）
     */
    let fields;

    if (input.sql && String(input.sql).trim()) {
      const parsed = parseCreateTable(input.sql);
      if (!parsed.ok) return { ok: false, message: parsed.message };
      fields = parsed.columns.map((c) => ({
        key: c.name,
        name: c.camel,
        javaType: c.javaType,
        pyType: c.pyType,
        // 字段注释写进 @Schema / comment
        comment: c.comment || c.name
      }));
      // 表名推断类名：t_order → Order，user_info → UserInfo
      if (!input.className) {
        const t = parsed.table || '';
        const stripped = t.replace(/^t_/i, '');
        if (stripped) input.className = pascal(stripped);
      }
    } else {
      fields = fieldsFromJson(input.json);
      if (!fields.length) return { ok: false, message: 'JSON 里没有可生成的字段（或粘贴建表语句）' };
    }

    ctx = {
      className: input.className || 'DataModel',
      fields
    };
  } else if (target.kind === 'base') {
    // v0.64：测试基类不需要数据源，只有类名（默认 BaseTest）
    ctx = { className: input.className || 'BaseTest' };
  } else {
    return { ok: false, message: '未知的生成类型' };
  }

  /**
   * 开关统一在这里落到模板变量上（而不是每个分支各传一遍）：
   * 少一处赋值就是一条「悄悄走了另一支」的路径，而这种不一致最难发现。
   * 模板里没用到的目标（POJO / POM）多一个变量不会有任何输出变化。
   */
  if (ctx) {
    ctx.useConfig = useConfig;
    ctx.configFile = configFile;
    /**
     * v0.82.0：Python 产物里只要出现过密钥变量，就必须有 `import os`
     * （`os.environ.get(...)` 是密钥唯一的读法）。
     *
     * 为什么用这个标记而不是让模板自己猜：替换发生在 buildContext，
     * 模板里只剩 `os.environ.get("TOKEN", "")` 这段文本，判断不出来它是原生的还是被塞进来的。
     * 模板里的 import 段写的是 `configFile || needOs` —— 两条来路共用一个 import，不重复。
     */
    ctx.needOs = envKind === 'python' && envLedger.secrets.length > 0;
  }

  /**
   * 包名塞进模板变量：模板第一行是 `package <%= pkg %>;`。
   *
   * 为什么不留在模板里写死：写死就是 M5 那个 bug 的根源 ——
   * 模板认 com.test.pages，积木那边认 <用户填的包名>.pages，两边各说各话。
   * Python 目标没有包的概念，pkg 留空不参与渲染。
   */
  if (ctx && target.lang === 'java') {
    ctx.pkg = javaPkg;
    ctx.configPkg = configPkg;
  }

  /**
   * v0.65：类名必须能当 Java/Python 标识符，也必须能当**文件名**。
   *
   * 以前这里什么都不校验，两个后果都实测过：
   *   · className = '../evil' → filename 变成 '../evil.java'，
   *     path.join(dir, ...) 直接把文件写到用户所选目录之外（路径穿越）；
   *   · className = 'Base Test' → 生成 `public class Base Test`，编译不过而且没有提示。
   *
   * 注意 Java 允许 Unicode 标识符，所以「我的基类」这种中文名是**合法**的，
   * 这里不拦中文，只拦空格、数字开头、连字符、路径分隔符这些真不合法的。
   */
  if (ctx && typeof ctx.className === 'string') {
    if (!isSafeIdent(ctx.className)) {
      return {
        ok: false,
        message:
          '类名「' + ctx.className + '」不能当标识符/文件名：' +
          '要用字母或下划线开头，只能包含字母、数字、下划线（中文也可以），不能有空格或 / \\ .. 等符号'
      };
    }
  }

  let code;
  try {
    // 代码生成不需要 HTML 转义（否则 List<Object> 会变成 List&lt;Object&gt;）
    code = ejs.render(target.tpl, ctx, { rmWhitespace: false, escape: (v) => v });
  } catch (e) {
    return { ok: false, message: '模板渲染失败：' + (e && e.message) };
  }

  // 文件名
  //
  // 页面对象必须带上页面名，否则每个页面都叫 `Page.java`；
  // Java 用 PascalCase（LoginPage.java），Python 用 snake_case（login_page.py），
  // 这样文件名和类名/模块名都对得上，一眼能看出是哪个页面。
  let filename;
  if (target.kind === 'api') {
    filename = `${ctx.className || 'Api'}ApiTest${target.ext}`;
  } else if (target.kind === 'page') {
    const base = String(ctx.className || 'My').replace(/Page$/, '') || 'My';
    filename = target.lang === 'python' ? `${snake(base)}_page${target.ext}` : `${base}Page${target.ext}`;
  } else {
    filename = `${ctx.className || 'DataModel'}${target.ext}`;
  }

  /**
   * v0.72：生成结果的「警告」（不是错误，代码能出来，但有你该知道的事）。
   *
   * 目前只有一条：raw（原生表达式）用在非 Java 目标下 —— 那段代码是原样直出的，
   * 而 raw 天生不跨语言（Java 的 AriaRole.BUTTON 和 Python 的 "button" 写法不同）。
   * 不自动翻译：raw 就是「整段代码直出」，没有可靠的翻译手段。
   * 所以只做两件事：告诉用户 + 在产物里留一行显眼注释（见模板里 rawCrossLang）。
   */
  const warnings = [];
  /**
   * 元素改名说明先摆出来：它是「代码能出，但方法名不是你想要的那个」，
   * 比下面 raw 那条更常见（中文元素名一抓一把），放前面用户先看到。
   */
  if (ctx && Array.isArray(ctx.elementNotes)) {
    ctx.elementNotes.forEach((w) => warnings.push(w));
  }
  /**
   * v0.82.0：环境变量没换上的（没有这个变量 / 值太大 / 语言读不了配置），
   * 一定要进 warnings —— 代码能出，但里面留着 `{{token}}`，不说用户就当它是写好了。
   */
  envLedger.warnings.forEach((w) => warnings.push(w));
  if (ctx && ctx.rawCrossLang) {
    warnings.push(
      '这条页面里有 ' +
        ctx.rawCount +
        ' 个元素用了「原生表达式」，它会**原样输出**——' +
        (target.lang === 'python' ? 'Java' : 'Java') +
        ' 写法放进 ' +
        target.lang +
        ' 文件里语法是错的。请把这几个元素改成具体定位方式，或在 ' +
        target.lang +
        ' 下手写一遍。'
    );
  }

  /**
   * v0.74.4：配置驱动的辅助类在「开关关闭」时生成，会引用一个不存在的 Config。
   *
   * 这四类（配置读取器本身除外）的存在意义就是读配置：
   *   java-login-helper / python-login-helper / java-db-helper / python-db-helper
   * 它们的源码里写着 Config.get(...)。如果用户关掉了开关、也没生成 Config 类，
   * 这份产物是**编译不过**的。
   *
   * 为什么不直接禁止生成：用户可能自己的工程里已经有同名工具类，
   * 只想要一份「和平台口径一致」的实现去对照/替换。
   * 所以放行，但明确告诉他缺什么 —— 沉默地产出编译不过的代码才是真的坑。
   */
  const CONFIG_DRIVEN = ['java-login-helper', 'python-login-helper', 'java-db-helper', 'python-db-helper'];
  if (!useConfig && CONFIG_DRIVEN.indexOf(target.key) >= 0) {
    warnings.push(
      '这个类**依赖配置**（源码里读 config.yaml），但「读取 config.yaml」开关是关的。' +
        '直接把它放进工程会编译失败/报错：请先打开开关并生成「' +
        (target.lang === 'python' ? 'Python' : 'Java') +
        ' · 配置读取器」，或者自己提供一份等价的配置读取模块。'
    );
  }

  return { ok: true, code, filename, target, warnings, envVarsReceipt: envReceipt(envLedger) };
}

/**
 * 能不能当标识符 + 文件名（v0.65）。
 *
 * 允许：字母 / 下划线 / $ 开头，后面字母数字下划线 $，**含中文等 Unicode 字母**
 * 不允许：空格、连字符、点、斜杠、反斜杠、冒号、星号、问号、引号、尖括号、竖线、
 *         路径穿越片段（..）、以数字开头、空串
 *
 * 这套规则同时满足：Java 标识符、Python 标识符（放宽后）、单段文件名。
 * 实测过的两个事故：className='../evil' 会把文件写到所选目录之外；
 * className='Base Test' 会生成 `public class Base Test`，编译不过且没有提示。
 */
function isSafeIdent(name) {
  const n = String(name === undefined || name === null ? '' : name).trim();
  if (!n) return false;
  if (n.indexOf('..') >= 0) return false;
  if (/[\s/\\:*?"<>|]/.test(n)) return false;
  // 首字符：Unicode 字母 / _ / $；其余：Unicode 字母 / 数字 / _ / $
  return /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(n);
}

/**
 * 生成目标列表（给前端下拉）。
 *
 * v0.65 起**显式排序**，不依赖 TARGETS 数组的书写顺序：
 *   先按语言（Java 在前，Python 在后），同语言内按类别
 *   接口类(api) → POJO(model) → UI类(page) → UI基类(base)。
 *
 * 这样以后新增目标只要 `kind` 填对，就自动落到该去的位置，
 * 不用再手工挪数组（v0.64 就是随手 append 到末尾，UI 类的基类排在了 POJO 后面）。
 */
const TARGET_LANG_ORDER = { java: 0, python: 1 };
const TARGET_KIND_ORDER = { api: 0, model: 1, page: 2, base: 3 };

function targetSortKey(t) {
  const l = TARGET_LANG_ORDER[t.lang];
  const k = TARGET_KIND_ORDER[t.kind];
  return [l === undefined ? 99 : l, k === undefined ? 99 : k];
}

function listTargets() {
  return TARGETS.slice()
    .sort((a, b) => {
      const [la, ka] = targetSortKey(a);
      const [lb, kb] = targetSortKey(b);
      if (la !== lb) return la - lb;
      if (ka !== kb) return ka - kb;
      return 0;
    })
    .map((t) => ({
      key: t.key,
      label: t.label,
      desc: t.desc,
      lang: t.lang,
      ext: t.ext,
      kind: t.kind
    }));
}

module.exports = {
  generate,
  isSafeIdent,
  // Java 包名（M5）：真实现在 shared/javaPackage.js，这里原样 re-export，老调用方不用改
  isSafeJavaPackage,
  javaPackageOf,
  JAVA_SUB_PACKAGE,
  listTargets,
  buildContext,
  fieldsFromJson,
  classNameFromUrl,
  methodNameFromApi,
  pageBaseName,
  snake,
  camel,
  pascal,
  // 定位方式相关（统一从 shared/locatorModes.js 来，前端预览用的也是同一份）
  LOCATOR_MODES,
  normalizeLocatorMode,
  splitRoleSelector,
  previewLocatorCode
};
