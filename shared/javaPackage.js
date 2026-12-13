'use strict';
/**
 * Java 包名规则（**唯一实现**）。
 *
 * ============================================================
 * 为什么单独一个文件
 * ============================================================
 * 这套规则本来长在 shared/codegen.js 里。但 codegen.js 顶部 `require('ejs')`，
 * ejs 又 `require('fs')` / `require('path')` —— 渲染层（src/**）一 import，
 * esbuild 带 `--platform=browser` 打包时就 `Could not resolve "fs"`，整个渲染包打不出来。
 *
 * 于是渲染层只好抄一份「默认包 + Java 关键字 + 落点」的副本，靠断言交叉核对防漂移。
 * 副本的问题不是「这次没写对」，而是它**允许漂**：生成器改一个关键字，界面那份不会自动变，
 * 只有断言拦。M5（页面对象 `package com.test.pages` 对上积木 `import com.acme.pages.XxxPage`，
 * 同工程编译不过）就是这么来的 —— 一份规则、两处实现。
 *
 * 所以把规则搬到这里：**零依赖**（只用内置正则和 Set），主进程和渲染层 require 的是同一个
 * 模块对象，规则只有一份，谁改了所有调用方一起变，不存在「对齐」这件事。
 * codegen.js 仍然 re-export 原有名字（老调用方不用改）；uiStepGen.js 的 pomPackageOf
 * 也直接调 javaPackageOf，不再自己拼一遍子包。
 */

/* ============================================================
 * 四个 Java 目标的子包后缀 + 默认包
 * ============================================================ */

/**
 * 四个 Java 目标各自的**子包后缀**。
 *
 * 这四个后缀不是新定的：以前它们就写死在模板第一行里
 * （com.test.pages / com.test.api / com.test.model / com.test.base），
 * 这里只是把「写死的常量」提成「默认值 + 可覆盖」，后缀一个没改。
 *
 * 为什么要让包名可变：
 *   用户在 CodegenPage 里填了包名 com.acme 时，积木产物会写
 *   `import com.acme.pages.LoginPage;`（见 shared/uiStepGen.js 的 pomPackageOf），
 *   而页面对象文件里如果还写死 `package com.test.pages;`，
 *   同一个工程里这两份文件**必然编译不过**（cannot find symbol）。
 *   这类漂移 javac 拦不住 —— import 一个不存在的包会被当成「缺外部依赖」放过，
 *   所以 test-generated-syntax 那套也永远抓不到，只能靠断言钉住。
 */
const JAVA_PACKAGE_ROOT = 'com.test';
const JAVA_SUB_PACKAGE = { page: 'pages', api: 'api', model: 'model', base: 'base' };

/**
 * 四个 Java 目标的**默认包**（用户不填时落这里）。
 *
 * 由 root + 子包后缀算出来，不再手写第二份表 —— 渲染层原来那张
 * JAVA_PKG_DEFAULT_OF_KIND 就是手写的，多一张表就多一个漂移点。
 */
const JAVA_DEFAULT_PACKAGES = {};
for (const kind of Object.keys(JAVA_SUB_PACKAGE)) {
  JAVA_DEFAULT_PACKAGES[kind] = JAVA_PACKAGE_ROOT + '.' + JAVA_SUB_PACKAGE[kind];
}

/**
 * Java 关键字：包名每一段都是标识符，标识符不能是关键字。
 * 不拦的话 `com.new.test` 会生成一份 `package com.new.test;` —— 语法就错的文件。
 */
const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null'
]);

/* ============================================================
 * 校验 + 落点
 * ============================================================ */

/**
 * 包名能不能直接写进 `package X;` 里。
 *
 * 规则：点分标识符，每段非空、不许有 `..`、不许有空格和路径分隔符、不许是关键字。
 * 允许中文（Java 认 Unicode 标识符，和 codegen 的 isSafeIdent 同一取舍）。
 * 注意这里**不削末尾的点** —— 「末尾多一个点算合法」是 javaPackageOf 那一层的事。
 */
function isSafeJavaPackage(pkg) {
  const p = String(pkg === undefined || pkg === null ? '' : pkg).trim();
  if (!p) return false;
  if (p.indexOf('..') >= 0) return false;
  // 只允许「字母/数字/下划线/美元/点」这几类，别的符号一律当非法（含空格、斜杠、冒号）
  if (!/^[\p{L}\p{N}_$.]+$/u.test(p)) return false;
  const segs = p.split('.');
  if (segs.some((s) => !s)) return false; // com..test / .com.test / com.test.
  if (!segs.every((s) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(s))) return false;
  if (segs.some((s) => JAVA_KEYWORDS.has(s))) return false;
  return true;
}

/**
 * 「用户填的包名」→「这个目标文件里该写的 package」。
 *
 * 约定（三处调用方 —— codegen 的四个 Java 目标、uiStepGen 的 pomPackageOf、
 * CodegenPage 的输入框 —— 走的都是这一个函数）：
 *   · 没填 → com.test.<子包>（四个老默认值，逐字不变）
 *   · 填了 com.acme → 页面对象 com.acme.pages、接口类 .api、POJO .model、基类 .base
 *   · 已经以该子包结尾就不再叠一层（填 com.test.pages 不会变成 com.test.pages.pages）
 *
 * 返回的字段按 ok 分支可选：调用方要么 `if (!r.ok) 用 message`，要么 `r.pkg`。
 * 把两个分支的字段都写成可选，是为了让「先判 ok 再取字段」这种正常写法过类型检查
 * （原来写死成互斥联合，但调用方直接读 `.message` / `.pkg` 时 tsc 会抱怨字段不在另一个分支上）。
 *
 * @param {string} kind 生成目标的 kind（api / page / model / base …）
 * @param {string} [packageName] 用户填的基包名；空 = 走老默认
 * @returns {{ok:true, pkg:string, explicit:boolean, message?:string}|{ok:false, message:string, pkg?:string, explicit?:boolean}}
 */
function javaPackageOf(kind, packageName) {
  const sub = JAVA_SUB_PACKAGE[kind];
  if (!sub) return { ok: false, message: '这个生成目标没有 Java 包名概念：' + kind };

  const raw = String(packageName === undefined || packageName === null ? '' : packageName).trim();
  if (!raw) return { ok: true, pkg: JAVA_PACKAGE_ROOT + '.' + sub, explicit: false };

  // 末尾多写一个点（com.acme.）不算错：先削掉再判断。
  // 三处调用方对同一个输入必须给同一个答案，否则又是一种新的漂移。
  const p = raw.replace(/\.+$/, '');
  if (!isSafeJavaPackage(p)) {
    return {
      ok: false,
      message:
        '包名「' + raw + '」不合法：要用点分的 Java 标识符（例如 com.test.test），' +
        '每段不能为空、不能是关键字，不能有空格、斜杠或 ..'
    };
  }
  const pkg = new RegExp('\\.' + sub + '$').test(p) ? p : p + '.' + sub;
  return { ok: true, pkg, explicit: true };
}

module.exports = {
  JAVA_PACKAGE_ROOT,
  JAVA_SUB_PACKAGE,
  JAVA_DEFAULT_PACKAGES,
  JAVA_KEYWORDS,
  isSafeJavaPackage,
  javaPackageOf
};
