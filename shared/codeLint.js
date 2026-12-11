'use strict';
/**
 * 生成代码体检（v0.85.0，规划见 docs/AI接入规划.md §4 阶段 1）。
 *
 * ============================================================
 * 它是干什么的
 * ============================================================
 * 「javac 全绿、运行时必废」那类问题，编译器一个字都不报：
 *   · `page.frameLocator("2444")`   —— 少个 `#`，永远找不到元素（编译通过）
 *   · `FrameLocator frame = ...` 之后没有任何帧内步骤 —— 死代码，空转（编译通过）
 *   · 界面勾了 5 步，生成出来只有 4 步 —— 有一被静默跳过（编译通过）
 * 这一层就是把这三类「结构上就不对」的问题在**生成那一刻**标出来，不联网、不花钱。
 *
 * ============================================================
 * 硬约束（破了任何一条都会让这个模块失去存在意义）
 * ============================================================
 * 1. **纯函数**：零 Node 依赖（不 require fs / path / electron），前端可直接 import；
 * 2. **不改入参**，同样输入永远同样输出（按 line 升序、同 line 按 ruleId 排序）；
 * 3. **永远返回数组**：不认识的语言、非字符串代码、ctx 缺字段，一律退化成 `[]` 或「这条规则不跑」，
 *    绝不抛异常 —— 体检是「顺手提醒」的功能，不能因为它自己炸掉整个生成页；
 * 4. **宁可少一条规则，也不许误报**。规划原文：「误报率超过 5% 的规则直接下线」。
 *
 * ============================================================
 * 交付 8 条，主动下线 2 条（这里写清理由，免得以后有人当遗漏补回来）
 * ============================================================
 * · `pom-frame-mix`（下线）：规划写的是「POM 模式下 page.locator 与帧内定位混用」，
 *   但「混用」本身判不准 —— `page.frameLocator(...)` 在 POM 模式下本来就是合法入口
 *   （切 iframe 必须从 page 进），真正要判的是「该用页面对象却直接操作 page」，
 *   那需要知道每个元素归属哪个页面类，纯文本做不到。做出来只会误伤正常产物。
 * · `undefined-var`（下线）：精确版要做符号表分析（收集声明 + 作用域 + 类型），
 *   那等于把 javac / NameError 重写一遍还更难对齐；廉价版（残留 `{{name}}` 占位符）
 *   会误伤两类**设计如此**的正常代码：① 密钥环境变量被生成器**故意**保留成
 *   `{{SECRET}}` 交给用户手填（见 shared/apiFlowGen.js:377 的注释）；
 *   ② 用户测的就是「模板里带 mustache」的接口。两头都不占理，所以不做。
 *
 * 另外规划里的第三条真实 bug `bool('false')` 恒真是 Groovy/JMeter 侧的，
 * 不属于本函数（只管 java/python）的管辖范围，故意没有塞进来。
 */

/* ============================================================
 * 0. 常量
 * ============================================================ */

/** 交付的规则清单（顺序仅用于文档；实际返回按 line / ruleId 排序） */
const RULE_IDS = [
  'selector-shape',
  'frame-unused',
  'assert-tautology',
  'empty-body',
  'sleep-abuse',
  'dup-var',
  'step-count-mismatch',
  'assert-before-request'
];

/** 中文（含扩展 A/B 与兼容区）：CSS 选择器里裸写中文一定匹配不到任何元素 */
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * 选择器里「一眼能看出它是选择器」的字符。
 * 出现任意一个就说明用户写的是 CSS / text= / xpath，不再按「界面上的字」处理。
 */
const SEL_PUNCT_RE = /[#.[\]:>*~+/=@$^|()"'\\]/;

/** 固定等待的几种写法；ms 是「一个数字代表多少毫秒」（Python 的 sleep 单位是秒） */
const SLEEP_CALLS = [
  { re: /\bThread\s*\.\s*sleep\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1 },
  { re: /\btime\s*\.\s*sleep\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1000 },
  { re: /\bwaitForTimeout\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1 },
  { re: /\bwait_for_timeout\s*\(\s*(\d+(?:\.\d+)?)/g, ms: 1 },
  { re: /\bThread\s*\.\s*sleep\s*\(\s*(\d+)\s*[lL]\s*\)/g, ms: 1 }
];

/** 步骤注释的写法：`// 3. 点击 登录`、`# 前置 1. 调用接口：...`（见 uiStepGen.js:638、apiFlowGen.js:727） */
const STEP_MARK_RE = /^\s*(?:\/\/|#)\s*(?:前置|后置)?\s*(\d+)\.\s/;

/** Java 里值得体检的方法（只认这几个注解，避免把 catch 块当方法体） */
const JAVA_METHOD_ANNO_RE = /^\s*@(?:Test|BeforeMethod|AfterMethod|BeforeClass|AfterClass)\b/;

/** Java 局部变量声明（`String x = ...` / `Response resp1 = ...` / `int[] xs = ...`） */
const JAVA_DECL_RE =
  /(?:^|[;{}()\s])((?:String|int|long|double|float|boolean|char|byte|short|var)|[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*(?:<[^;{}]*>)?)(?:\s*\[\s*\])?\s+([a-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;

/* ============================================================
 * 1. 词法预处理
 * ============================================================ */

/**
 * 把「字符串、注释」的内容替换成空格（保留换行与原长度）。
 *
 * 为什么要它：结构类规则（括号配对、空方法体、变量声明、是否被使用）
 * 全都怕两样东西 —— 括号出现在字符串里、注释里提到某个变量名。
 * maskCode 之后这些干扰源变成了空白，括号扫描和「用没用过」判断才可信。
 *
 * 需要看字符串**内容**的规则（选择器形状）走原文，不用这份。
 * @param {string} src
 * @returns {string} 与 src 等长的「只剩结构」的文本
 */
function maskCode(src) {
  const text = String(src === undefined || src === null ? '' : src);
  const out = text.split('');
  const n = text.length;
  const blank = (from, to) => {
    const end = Math.min(to, n);
    for (let k = from; k < end; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = text.charAt(i);
    const c2 = text.charAt(i + 1);
    const c3 = text.substring(i, i + 3);
    // 行注释（Java 与 Python 共用；Java 里 `#` 不会出现在字符串外，多判一次无害）
    if (c === '/' && c2 === '/') {
      let j = i;
      while (j < n && text.charAt(j) !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '#') {
      let j = i;
      while (j < n && text.charAt(j) !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    // 块注释
    if (c === '/' && c2 === '*') {
      let j = i + 2;
      while (j < n && !(text.charAt(j) === '*' && text.charAt(j + 1) === '/')) j++;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    // 三引号字符串（Java 文本块 / Python docstring）—— 必须先于单引号判断
    if (c3 === '"""' || c3 === "'''") {
      const q = c3;
      let j = i + 3;
      while (j < n && text.substring(j, j + 3) !== q) j++;
      j = Math.min(n, j + 3);
      blank(i, j);
      i = j;
      continue;
    }
    // 普通字符串 / 字符字面量
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        const ch = text.charAt(j);
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === c) {
          j++;
          break;
        }
        if (ch === '\n') break; // 未闭合：到行尾就收手，不让一行坏掉整份文件
        j++;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * 把代码切成一次体检共用的只读上下文（只读、不改入参）。
 * @param {string} lang
 * @param {string} code
 * @param {object} ctx
 */
function buildState(lang, code, ctx) {
  const text = String(code);
  const masked = maskCode(text);
  const lines = text.split('\n');
  const maskedLines = masked.split('\n');

  // 每行在 masked 里的起始下标（二分查行号用）
  const starts = [];
  let off = 0;
  for (let i = 0; i < maskedLines.length; i++) {
    starts.push(off);
    off += maskedLines[i].length + 1;
  }

  // 每行开头的花括号深度（判断「同一作用域」用）
  const depthAtLineStart = [];
  let d = 0;
  for (let i = 0; i < maskedLines.length; i++) {
    depthAtLineStart.push(d);
    const l = maskedLines[i];
    for (let k = 0; k < l.length; k++) {
      const ch = l.charAt(k);
      if (ch === '{') d++;
      else if (ch === '}') d--;
    }
  }

  return { lang, text, masked, lines, maskedLines, starts, depthAtLineStart, ctx: ctx || {} };
}

/** 字符下标 → 1 基行号 */
function lineOf(st, idx) {
  const starts = st.starts;
  let lo = 0;
  let hi = starts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= idx) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans + 1;
}

/** 从 fromIdx 起找方法体的 `{`；跳过注解参数里的括号，遇到 `;` / `}` 说明不是方法体 */
function findOpenBrace(masked, fromIdx) {
  let i = fromIdx;
  let paren = 0;
  while (i < masked.length) {
    const ch = masked.charAt(i);
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (paren <= 0 && ch === '{') return i;
    else if (paren <= 0 && (ch === ';' || ch === '}')) return -1;
    i++;
  }
  return -1;
}

/** 从 `{` 下标找配对的 `}`；找不到返回 -1 */
function matchBrace(masked, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const ch = masked.charAt(i);
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 按顶层逗号切函数实参（括号 / 中括号 / 花括号都算层级，字符串里的逗号不算）。
 * @returns {string[]} 已 trim 的实参文本
 */
function splitArgs(raw, openIdx) {
  const text = String(raw);
  const n = text.length;
  const args = [];
  let depth = 0;
  let cur = '';
  let quote = '';
  for (let i = openIdx; i < n; i++) {
    const ch = text.charAt(i);
    if (quote) {
      if (ch === '\\') {
        cur += ch + text.charAt(i + 1);
        i++;
        continue;
      }
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth === 1) continue;
      cur += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        args.push(cur);
        return args.map((s) => s.trim());
      }
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(cur);
      cur = '';
      continue;
    }
    if (depth >= 1) cur += ch;
  }
  if (cur.trim() !== '') args.push(cur);
  return args.map((s) => s.trim());
}

/* ============================================================
 * 2. 规则：selector-shape（high）
 *    真实 bug ①：`page.frameLocator("2444")` —— 少个 `#`，被当成名字而不是 id
 * ============================================================ */

/**
 * 判断一个定位参数「不像选择器」。
 * 只抓两种**有把握**的，英文空格那种不抓（`"div span"` 是合法 CSS 后代选择器，抓了必误报）。
 * @returns {'' | 'num' | 'cjk'}
 */
function selectorVerdict(sel) {
  const s = String(sel === undefined || sel === null ? '' : sel).trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return 'num';
  // 含中文、又没有任何选择器记号 → 用户把界面上的文字直接填进来了
  if (CJK_RE.test(s) && !SEL_PUNCT_RE.test(s)) return 'cjk';
  return '';
}

function ruleSelectorShape(st) {
  const out = [];
  const re = /\b(frameLocator|frame_locator|locator)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
  for (let i = 0; i < st.lines.length; i++) {
    const raw = st.lines[i];
    if (st.maskedLines[i].trim() === '') continue; // 纯注释行：注释里的示例不算
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const call = m[1];
      const quoted = m[2];
      const sel = quoted.slice(1, -1).replace(/\\(["'\\])/g, '$1');
      const verdict = selectorVerdict(sel);
      if (!verdict) continue;
      const line = i + 1;
      if (verdict === 'num') {
        out.push({
          ruleId: 'selector-shape',
          severity: 'high',
          line,
          message: call + '("' + sel + '") 里的「' + sel + '」是纯数字：它被当成元素名字，不会匹配任何元素',
          hint: '元素 id 要写成「#' + sel + '」（或「' + call + '("[id=\'' + sel + '\']")」），改完重新生成'
        });
      } else {
        out.push({
          ruleId: 'selector-shape',
          severity: 'high',
          line,
          message: call + '("' + sel + '") 里填的是中文名称，不是选择器：CSS 里裸写中文永远匹配不到元素',
          hint: '换成真实选择器（#id / .class / [name=xx]），要按文字找就写 text=' + sel
        });
      }
    }
  }
  return out;
}

/* ============================================================
 * 3. 规则：frame-unused（high）
 *    真实 bug ②：`FrameLocator frame = ...` 声明了但没有任何一步在帧内操作（空转）
 * ============================================================ */

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleFrameUnused(st) {
  const out = [];
  const javaDecl = /\bFrameLocator\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/;
  const pyDecl = /^\s*(?:self\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:self\.)?page\s*\.\s*frame_locator\s*\(/;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const line = st.maskedLines[i];
    let name = '';
    if (st.lang === 'java') {
      const m = javaDecl.exec(line);
      if (m) name = m[1];
    } else {
      const m = pyDecl.exec(line);
      if (m) name = m[1];
    }
    if (!name) continue;
    // 声明之后的每一行里有没有「name.」这种真正用到的写法（注释已被 mask 掉，不会误判）
    const useRe = new RegExp('\\b' + escapeRe(name) + '\\s*\\.');
    let used = false;
    for (let j = i + 1; j < st.maskedLines.length; j++) {
      if (useRe.test(st.maskedLines[j])) {
        used = true;
        break;
      }
    }
    if (used) continue;
    out.push({
      ruleId: 'frame-unused',
      severity: 'high',
      line: i + 1,
      message: 'iframe 变量「' + name + '」声明了，但后面没有任何一步在它里面操作 —— 这行是死代码，跑起来就是空转',
      hint:
        '要么把要做的操作放进这个 iframe 里（切进之后再加步骤），要么把「切进 iframe / 退出 iframe」这两步删掉'
    });
  }
  return out;
}

/* ============================================================
 * 4. 规则：assert-tautology（high）
 *    断言恒真 = 这条断言永远不会失败，等于没写
 * ============================================================ */

function ruleAssertTautology(st) {
  const out = [];
  for (let i = 0; i < st.lines.length; i++) {
    const raw = st.lines[i];
    if (st.maskedLines[i].trim() === '') continue; // 注释里提到的不算
    const line = i + 1;

    // ① assertEquals(x, x) / assertEqual(x, x)：两边一模一样 → 恒真
    const eqIdx = raw.search(/\b(?:assertEquals|assertEqual)\s*\(/);
    if (eqIdx >= 0) {
      const open = raw.indexOf('(', eqIdx);
      const args = splitArgs(raw, open);
      if (args.length >= 2 && args[0] !== '' && args[0] === args[1]) {
        out.push({
          ruleId: 'assert-tautology',
          severity: 'high',
          line,
          message: '断言的期望值和实际值是同一个东西（都是「' + args[0] + '」）：这条断言永远通过，测不出任何问题',
          hint: '把期望值写成一个固定的字面量或常量（如 "登录成功"），实际值写真正要验的那个变量'
        });
      }
    }

    // ② assertTrue(true) / assertFalse(false)：恒真
    const alwaysTrue =
      /\bassertTrue\s*\(\s*true\s*\)/.test(raw) || /\bassert_true\s*\(\s*True\s*\)/.test(raw);
    if (alwaysTrue) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertTrue(true)：这一条必然是绿的，把真正要验的条件漏掉了',
        hint: '把 true 换掉，写成真正要成立的条件（如 resp1.status_code == 200 / locator.isVisible()）'
      });
    }
    const alwaysFalse =
      /\bassertFalse\s*\(\s*false\s*\)/.test(raw) || /\bassert_false\s*\(\s*False\s*\)/.test(raw);
    if (alwaysFalse) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertFalse(false)：这一条必然是绿的，把真正要验的条件漏掉了',
        hint: '把 false 换掉，写成真正要成立的条件'
      });
    }

    // ③ assertNotNull(new X())：刚 new 出来的东西永远不为 null
    if (/\bassertNotNull\s*\(\s*new\s+[A-Za-z_][A-Za-z0-9_.]*\s*(?:<[^>]*>)?\s*\(/.test(raw)) {
      out.push({
        ruleId: 'assert-tautology',
        severity: 'high',
        line,
        message: '断言写成了 assertNotNull(new ...)：刚 new 出来的对象永远不为 null，这条断言恒真',
        hint: '改成断言真正可能为空的那个值（接口返回对象、查库结果、locator 匹配结果）'
      });
    }

    // ④ Python：assert x == x（同一个名字两边都出现）
    const maskedTrim = st.maskedLines[i].trim();
    if (st.lang === 'python' && /^assert\s/.test(maskedTrim)) {
      const m = /^assert\s+([A-Za-z_$][A-Za-z0-9_$.[\]]*)\s*==\s*([A-Za-z_$][A-Za-z0-9_$.[\]]*)\s*$/.exec(
        maskedTrim
      );
      if (m && m[1] === m[2]) {
        out.push({
          ruleId: 'assert-tautology',
          severity: 'high',
          line,
          message: '断言写成 assert ' + m[1] + ' == ' + m[2] + '：同一个值跟自己比，永远成立',
          hint: '另一边换成真正的期望值（写死的字面量，或来自另一处独立取到的数据）'
        });
      }
    }
  }
  return out;
}

/* ============================================================
 * 5. 规则：empty-body（mid）
 *    方法体为空或只剩注释 —— 跑起来什么也不做，却显示「通过」
 * ============================================================ */

/** Java：找出 @Test / @BeforeMethod / ... 标注的方法体区间 */
function javaMethodSpans(st) {
  const spans = [];
  for (let i = 0; i < st.lines.length; i++) {
    if (!JAVA_METHOD_ANNO_RE.test(st.maskedLines[i])) continue;
    const from = st.starts[i] + st.maskedLines[i].length;
    const open = findOpenBrace(st.masked, from);
    if (open < 0) continue;
    const close = matchBrace(st.masked, open);
    if (close < 0) continue;
    spans.push({ annoLine: i + 1, open, close, declLine: lineOf(st, open) });
  }
  return spans;
}

/** Python：`def test_x(self):` 之后缩进更深的那些行 */
function pyFunctionSpans(st) {
  const spans = [];
  for (let i = 0; i < st.lines.length; i++) {
    const m = /^([ \t]*)def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(st.maskedLines[i]);
    if (!m) continue;
    const name = m[2];
    if (!/^(?:test|_before|_after)/.test(name)) continue;
    const baseIndent = m[1].replace(/\t/g, '    ').length;
    const body = [];
    for (let j = i + 1; j < st.lines.length; j++) {
      const l = st.maskedLines[j];
      if (l.trim() === '') {
        body.push(j);
        continue;
      }
      const indent = (l.match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
      if (indent <= baseIndent) break;
      body.push(j);
    }
    spans.push({ defLine: i + 1, name, body });
  }
  return spans;
}

function ruleEmptyBody(st) {
  const out = [];
  if (st.lang === 'java') {
    for (const sp of javaMethodSpans(st)) {
      const inner = st.masked.slice(sp.open + 1, sp.close);
      if (inner.trim() !== '') continue; // 有代码（注释已被 mask 成空白）
      out.push({
        ruleId: 'empty-body',
        severity: 'mid',
        line: sp.declLine,
        message: '这个方法的方法体是空的（只有注释）：跑起来什么也不做，结果却是「通过」',
        hint: '要么把步骤补回来，要么删掉这个空方法 —— 空用例比没用例更误导人'
      });
    }
    return out;
  }

  for (const sp of pyFunctionSpans(st)) {
    const real = sp.body
      .map((j) => st.maskedLines[j].trim())
      .filter((l) => l !== '' && l !== 'pass' && l !== '...');
    if (real.length) continue;
    out.push({
      ruleId: 'empty-body',
      severity: 'mid',
      line: sp.defLine,
      message: '函数 ' + sp.name + ' 的函数体是空的（只有注释或 pass）：跑起来什么也不做，结果却是「通过」',
      hint: '要么把步骤补回来，要么删掉这个空用例 —— 空用例比没用例更误导人'
    });
  }
  return out;
}

/* ============================================================
 * 6. 规则：sleep-abuse（mid / low）
 *    `Thread.sleep` 超过 2 处，或单次固定等待 ≥ 3000ms
 * ============================================================ */

function ruleSleepAbuse(st) {
  const out = [];
  const hits = [];
  for (let i = 0; i < st.maskedLines.length; i++) {
    const line = st.maskedLines[i];
    for (const c of SLEEP_CALLS) {
      c.re.lastIndex = 0;
      let m;
      while ((m = c.re.exec(line)) !== null) {
        const n = Number(m[1]);
        if (!isFinite(n)) continue;
        hits.push({ line: i + 1, ms: n * c.ms });
      }
    }
  }
  if (!hits.length) return out;
  const tooMany = hits.length > 2;
  for (const h of hits) {
    const sec = Math.round((h.ms / 1000) * 100) / 100;
    if (h.ms >= 3000) {
      out.push({
        ruleId: 'sleep-abuse',
        severity: 'mid',
        line: h.line,
        message: '这里固定等了 ' + h.ms + ' 毫秒（' + sec + ' 秒）：页面快的时候白等，慢的时候还是不够',
        hint: '换成条件等待（等到元素可见 / 等到地址变化 / 等接口返回），别用固定时长顶'
      });
    } else if (tooMany) {
      out.push({
        ruleId: 'sleep-abuse',
        severity: 'low',
        line: h.line,
        message: '整个用例里有 ' + hits.length + ' 处固定等待：多半是元素定位不稳，靠 sleep 硬撑出来的绿',
        hint: '先修定位或换成条件等待（wait-visible / wait-url），把固定等待减到 2 处以内'
      });
    }
  }
  return out;
}

/* ============================================================
 * 7. 规则：step-count-mismatch（high）
 *    「结构不变量，价值最高」：界面勾了 N 步，代码里只剩 M 步
 * ============================================================ */

/** 代码里步骤注释的「方法锚点」：出了问题让人知道该看哪个方法 */
function methodAnchorLine(st) {
  for (let i = 0; i < st.lines.length; i++) {
    if (/^\s*@Test\b/.test(st.lines[i])) return i + 1;
  }
  for (let i = 0; i < st.lines.length; i++) {
    if (st.lang === 'python' ? /^\s*def\s+test/.test(st.lines[i]) : /\bvoid\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(/.test(st.lines[i])) {
      return i + 1;
    }
  }
  return 0;
}

function ruleStepCount(st) {
  const ctx = st.ctx;
  const rawSteps = Array.isArray(ctx.steps) ? ctx.steps : null;
  if (!rawSteps) return []; // 没有步骤列表 → 这条规则不跑（不猜）
  const steps = rawSteps.filter((s) => !!s);
  if (!steps.length) return [];
  if (String(st.text).trim() === '') return []; // 空产物：生成器自己会说「还没有选任何步骤」

  const seen = Object.create(null);
  for (let i = 0; i < st.lines.length; i++) {
    const m = STEP_MARK_RE.exec(st.lines[i]);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > 0) seen[n] = i + 1;
  }
  const marked = Object.keys(seen).length;
  // 一行步骤注释都没有 = 这不是这套生成器的产物（手写代码 / 别的模板），不猜，直接不跑
  if (!marked) return [];
  if (marked >= steps.length) return [];

  const missing = steps.length - marked;
  const pageName = String(ctx.pageName === undefined || ctx.pageName === null ? '' : ctx.pageName).trim();
  const where = pageName ? '页面「' + pageName + '」' : '界面';
  return [
    {
      ruleId: 'step-count-mismatch',
      severity: 'high',
      line: methodAnchorLine(st),
      message:
        where + '勾了 ' + steps.length + ' 步，生成的代码里只有 ' + marked + ' 步（少了 ' + missing + ' 步）',
      hint: '少掉的那几步多半是「动作 id 不认识」或「元素没配定位」被静默跳过：回积木里补齐再重新生成'
    }
  ];
}

/* ============================================================
 * 8. 规则：dup-var（mid）
 *    同一作用域里重复声明同一个变量
 *
 *    ⚠️ 只查 Java：Python 里重复赋值（resp = ... 两次）是完全合法的写法，
 *    查了必误报，所以 Python 侧这条规则不跑。
 * ============================================================ */

function ruleDupVar(st) {
  if (st.lang !== 'java') return [];
  const out = [];
  for (const sp of javaMethodSpans(st)) {
    const bodyStart = sp.open + 1;
    const bodyEnd = sp.close;
    const seen = Object.create(null);
    const body = st.masked.slice(bodyStart, bodyEnd);
    JAVA_DECL_RE.lastIndex = 0;
    let m;
    while ((m = JAVA_DECL_RE.exec(body)) !== null) {
      const name = m[2];
      const abs = bodyStart + m.index;
      const line = lineOf(st, abs);
      // 只看方法体顶层（同一作用域）；嵌套块里的同名变量是合法遮蔽，不报
      const depth = st.depthAtLineStart[line - 1] - st.depthAtLineStart[lineOf(st, sp.open) - 1];
      if (depth !== 1) continue;
      if (seen[name] === undefined) {
        seen[name] = line;
      } else if (seen[name] !== line) {
        out.push({
          ruleId: 'dup-var',
          severity: 'mid',
          line,
          message: '变量「' + name + '」在同一个方法里被声明了两次（第 ' + seen[name] + ' 行已经声明过）',
          hint: '第二次改成重新赋值（去掉前面的类型），或者换一个变量名 —— 重复声明编译就过不去'
        });
      }
    }
  }
  return out;
}

/* ============================================================
 * 9. 规则：assert-before-request（mid）
 *    断言排在「打开地址 / 调用接口」之前 —— 顺序不变量
 * ============================================================ */

const ACTION_RE = /\b(?:navigate|goto|given|requests\s*\.\s*(?:get|post|put|patch|delete|head|request|Session)|\.\s*when\s*\(\s*\))/;
const ASSERT_RE = /\b(?:assertThat|assertEquals|assertTrue|assertFalse|assertNull|assertNotNull|assertStatus|assert\s*[(\s]|expect\s*\()/;

function ruleAssertBeforeRequest(st) {
  let firstAssert = -1;
  let firstAction = -1;
  for (let i = 0; i < st.maskedLines.length; i++) {
    const line = st.maskedLines[i];
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // import / package 行里有 assertThat 之类，别当断言
    if (/^(?:import|package|from)\b/.test(trimmed)) continue;
    if (firstAction < 0 && ACTION_RE.test(line)) firstAction = i + 1;
    if (firstAssert < 0 && ASSERT_RE.test(line)) firstAssert = i + 1;
    if (firstAction > 0 && firstAssert > 0) break;
  }
  if (firstAssert <= 0 || firstAction <= 0) return [];
  if (firstAssert >= firstAction) return [];
  return [
    {
      ruleId: 'assert-before-request',
      severity: 'mid',
      line: firstAssert,
      message: '断言写在「打开地址 / 调用接口」之前（第 ' + firstAction + ' 行才真正发请求）：这时候页面上什么都没有，断言必然失败',
      hint: '把这一步断言挪到请求 / 导航之后 —— 顺序反了，不是元素或接口的问题'
    }
  ];
}

/* ============================================================
 * 10. 入口
 * ============================================================ */

const RULES = [
  ruleSelectorShape,
  ruleFrameUnused,
  ruleAssertTautology,
  ruleEmptyBody,
  ruleSleepAbuse,
  ruleStepCount,
  ruleDupVar,
  ruleAssertBeforeRequest
];

/**
 * 生成代码体检。
 *
 * @param {'java'|'python'} lang 语言；别的值直接返回 []
 * @param {string} code 生成出来的**完整文件**内容（package + import + class 包裹）
 * @param {{steps?: any[], pomMode?: string, frameCount?: number, pageName?: string}} [ctx]
 *        结构不变量需要的输入；字段可能缺，缺了对应规则不跑
 * @returns {Array<{ruleId: string, severity: 'high'|'mid'|'low', line: number, message: string, hint: string}>}
 *          永远返回数组；没问题返回 []。按 line 升序、同 line 按 ruleId 升序，稳定可复现。
 */
function lintCode(lang, code, ctx) {
  try {
    if (lang !== 'java' && lang !== 'python') return [];
    if (typeof code !== 'string' || code === '') return [];

    const st = buildState(lang, code, ctx);

    const raw = [];
    for (const rule of RULES) {
      let found;
      try {
        found = rule(st);
      } catch (e) {
        found = []; // 单条规则自己出问题，不许拖垮整次体检
      }
      if (!Array.isArray(found)) continue;
      for (const f of found) {
        if (!f || RULE_IDS.indexOf(f.ruleId) < 0) continue;
        const line = Number(f.line);
        raw.push({
          ruleId: f.ruleId,
          severity: f.severity === 'high' || f.severity === 'low' ? f.severity : 'mid',
          line: isFinite(line) && line >= 0 ? Math.floor(line) : 0,
          message: String(f.message === undefined || f.message === null ? '' : f.message),
          hint: String(f.hint === undefined || f.hint === null ? '' : f.hint)
        });
      }
    }

    // 同一位置（ruleId + line）只留一条
    const seen = Object.create(null);
    const out = [];
    for (const f of raw) {
      const key = f.ruleId + '|' + f.line;
      if (seen[key]) continue;
      seen[key] = true;
      out.push(f);
    }

    out.sort((a, b) => {
      if (a.line !== b.line) return a.line - b.line;
      return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
    });
    return out;
  } catch (e) {
    // 体检是「顺手提醒」，绝不能因为自己出错把生成页搞崩
    return [];
  }
}

module.exports = { lintCode, RULE_IDS };
