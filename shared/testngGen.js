'use strict';
/**
 * TestNG 套件文件（testng.xml）生成器（纯函数，零依赖）。
 *
 * ============================================================
 * 为什么需要它
 * ============================================================
 * 生成的 Java 测试类用 TestNG 注解（@BeforeClass / @Test），但**注解不等于可运行**：
 * 「跑哪几个类、并行几条线程、参数怎么传、Allure 监听器挂哪个」全都写在 testng.xml 里。
 * 手写这个文件最容易出的错是包名/类名打错一个字母 —— 跑起来报 ClassNotFound，
 * 而 IDE 里那个类明明好好的。
 *
 * 所以这里从「生成台账 + 目录扫描」拿到的类清单直接产出 XML，
 * 类名不靠人手输入。
 *
 * ============================================================
 * 安全：XML 转义必须自己处理
 * ============================================================
 * 类名、参数值都可能含 `&`（如 baseUrl 带 query）—— 不转义会产出非法 XML，
 * 而且不会在生成时报错，是在 TestNG 解析时才炸。集中转义在 xmlEscape 一处。
 */

/** 生成器版本（写进注释） */
const TESTNG_SCHEMA_VERSION = 1;

/** XML 文本转义（属性值和文本节点共用一套规则） */
function xmlEscape(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 校验一个 Java 全限定类名。
 * 允许 `com.foo.Bar`，也允许内部类 `com.foo.Bar$Inner`。
 * 不允许空段、不允许首字符是数字。
 */
function isValidClassName(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  const parts = s.split('.');
  return parts.every((p) => /^[A-Za-z_$][\w$]*$/.test(p));
}

/**
 * 生成 testng.xml。
 *
 * @param {object} [input]
 * @param {Array<{name:string, classes:string[], comment?:string}>} [input.tests]
 *        测试分组：一个 <test> 节点一组。classes 是**全限定类名**或**简单类名**。
 *        （写成可选：没传就按「没有分组」处理并给出告警，调用方不必先判空。）
 * @param {string} [input.suiteName]
 * @param {'none'|'methods'|'tests'|'classes'|'instances'} [input.parallel]
 * @param {number} [input.threadCount]
 * @param {Array<{name:string, value:string}>} [input.parameters]
 *        套件级参数，会被写进 <parameter>（如 env / configFile）
 * @param {boolean} [input.allureListener] 是否挂 Allure 监听器
 * @param {boolean} [input.verbose]
 * @param {string} [input.generatedAt]
 * @param {string} [input.toolVersion]
 * @returns {{ok:boolean, code:string, filename:string, warnings:string[], stats:{tests:number, classes:number}}}
 */
function generateTestNG(input = {}) {
  const warnings = [];
  const testsIn = Array.isArray(input.tests) ? input.tests : [];
  const parallel = ['none', 'methods', 'tests', 'classes', 'instances'].includes(input.parallel)
    ? input.parallel
    : 'none';
  const threadCount = (() => {
    const n = Number(input.threadCount);
    if (!Number.isFinite(n) || n < 1) return 0;
    return Math.min(Math.floor(n), 64); // 上限保护：线程数填错会拖死机器
  })();
  const suiteName = String(input.suiteName || '').trim() || 'test-tool-suite';
  const at = String(input.generatedAt || new Date().toISOString().slice(0, 19).replace('T', ' '));
  const ver = String(input.toolVersion || '').trim();

  /* ---------- 1. 整理测试分组，顺便校验类名 ---------- */
  const groups = [];
  let classCount = 0;
  for (const t of testsIn) {
    const name = String((t && t.name) || '').trim();
    const rawClasses = Array.isArray(t && t.classes) ? t.classes : [];
    const classes = [];
    for (const c of rawClasses) {
      const cn = String(c || '').trim();
      if (!cn) continue;
      if (!isValidClassName(cn)) {
        warnings.push('类名不合法，已跳过：' + cn + '（要形如 com.example.FooTest）');
        continue;
      }
      if (classes.indexOf(cn) < 0) classes.push(cn);
    }
    if (!classes.length) {
      // 空分组没有意义：TestNG 会因为 <test> 里没有 <classes> 直接报错
      warnings.push('分组「' + (name || '(未命名)') + '」里没有有效类名，已跳过');
      continue;
    }
    groups.push({ name: name || 'test-' + (groups.length + 1), classes });
    classCount += classes.length;
  }

  if (!groups.length) {
    return {
      ok: false,
      code: '',
      filename: 'testng.xml',
      warnings: warnings.concat(['没有任何可用的测试类：先从「生成台账」或扫描目录里选几个类']),
      stats: { tests: 0, classes: 0 }
    };
  }

  /* ---------- 2. 组装 XML ---------- */
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<!DOCTYPE suite SYSTEM "https://testng.org/testng-1.0.dtd">');
  out.push('<!--');
  out.push('  TestNG 套件 · 由「测试工作台」' + (ver ? ' v' + ver : '') + ' 生成于 ' + at);
  out.push('  跑它：mvn test -DsuiteXmlFile=testng.xml  或  IDE 里右键运行本文件');
  out.push('-->');

  const attrs = ['name="' + xmlEscape(suiteName) + '"'];
  // parallel="none" 是 TestNG 默认值，不写出来（少一个可能被误改的开关）
  if (parallel !== 'none') {
    attrs.push('parallel="' + parallel + '"');
    if (threadCount > 0) attrs.push('thread-count="' + threadCount + '"');
  }
  if (input.verbose) attrs.push('verbose="2"');
  out.push('<suite ' + attrs.join(' ') + '>');

  /* ---------- 3. 监听器 ---------- */
  if (input.allureListener !== false) {
    out.push('  <listeners>');
    out.push('    <listener class-name="io.qameta.allure.testng.AllureTestNg"/>');
    out.push('  </listeners>');
  }

  /* ---------- 4. 套件级参数 ---------- */
  const params = Array.isArray(input.parameters) ? input.parameters : [];
  const emitted = [];
  for (const p of params) {
    const name = String((p && p.name) || '').trim();
    const value = String((p && p.value) === undefined || (p && p.value) === null ? '' : p.value);
    if (!name) continue;
    if (emitted.indexOf(name) >= 0) {
      warnings.push('参数名重复，只保留第一个：' + name);
      continue;
    }
    emitted.push(name);
    out.push('  <parameter name="' + xmlEscape(name) + '" value="' + xmlEscape(value) + '"/>');
  }
  if (emitted.length) out.push('');

  /* ---------- 5. 测试分组 ---------- */
  for (const g of groups) {
    out.push('  <test name="' + xmlEscape(g.name) + '">');
    out.push('    <classes>');
    for (const c of g.classes) {
      out.push('      <class name="' + xmlEscape(c) + '"/>');
    }
    out.push('    </classes>');
    out.push('  </test>');
  }

  out.push('</suite>');

  return {
    ok: true,
    code: out.join('\n') + '\n',
    filename: 'testng.xml',
    warnings,
    stats: { tests: groups.length, classes: classCount }
  };
}

/**
 * 从 Java 源码文本里抽 package + class 名（目录扫描用）。
 *
 * 只做两件事：找 `package a.b.c;`、找第一个 `public class X` / `class X`。
 * **不解析语法**：目标文件是生成器自己产出的，格式可控；
 * 遇到不像 Java 的文件直接返回 null，不硬猜。
 *
 * @param {string} source
 * @returns {{className:string, packageName:string, fqn:string}|null}
 */
function parseJavaClass(source) {
  const text = String(source || '');
  const pkgM = /\bpackage\s+([\w.]+)\s*;/.exec(text);
  const pkg = pkgM ? pkgM[1] : '';
  // 类名：优先 public class / public final class，其次任意 class
  const clsM =
    /\bpublic\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text) ||
    /\b(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text);
  if (!clsM) return null;
  const cls = clsM[1];
  return {
    className: cls,
    packageName: pkg,
    fqn: pkg ? pkg + '.' + cls : cls
  };
}

module.exports = {
  TESTNG_SCHEMA_VERSION,
  xmlEscape,
  isValidClassName,
  generateTestNG,
  parseJavaClass
};
