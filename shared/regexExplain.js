'use strict';
/**
 * 正则表达式解释器 —— **Java 方言**（`java.util.regex.Pattern`）。
 *
 * ============================================================
 * 为什么要有这个文件
 * ============================================================
 *
 * 测试代码里到处是正则：REST Assured 的 body 断言、JMeter 的后置提取、
 * 日志过滤。但正则不是一种语言 —— 同一串字符在不同引擎里合法与否完全不同：
 *
 *     a++          Java 合法（占有量词）     JS 直接语法错误
 *     (?<n>x)      Java 7+ 命名组           Python 要写 (?P<n>x)
 *     \p{InGreek}  Java 合法                JS 不认识
 *
 * 所以「检查语法错误」这件事，**必须先确定方言**。用 JS 的 `new RegExp()`
 * 去校验一条 Java 正则，会把合法的 `a++` 报成错误 —— 用户会真的去改那条
 * 本来正确的表达式。**假报错比不检查更糟。**
 *
 * 本文件因此只做 Java 方言，规则表按 Java 文档写，不借用 JS 引擎判断对错。
 *
 * ============================================================
 * 只说知道的，不知道就说不知道
 * ============================================================
 *
 * Java 正则语法族很杂（`\p{...}` 的十几种子形式、内联标志、原子组…）。
 * 解析器碰到**没见过**的构造时会记进 `unknown`，并把整体判定降级成
 * `confidence: 'partial'` —— 界面上必须显示「有 N 处我没看懂，别把它们
 * 当成已检查」。绝不静默跳过让用户以为全懂了。
 *
 * 三个状态：
 *   ok=true  + confidence='full'     全部看懂，语法正确
 *   ok=true  + confidence='partial'  没发现错误，但有看不懂的构造
 *   ok=false                         有语法错误（带字符位置）
 *
 * ============================================================
 * 边界（写清楚免得误会）
 * ============================================================
 *
 * - 只判**语法**，不判**语义**。`(?<name>…)` 后面写了 `\k<nam>`（少个 e）
 *   能查出来；但「这条正则能不能匹配到你要的日志」查不出来。
 * - 解释是**规则化**的（零 LLM）。它能说「这段是什么语法」，说不了
 *   「这条正则想干什么业务」。
 * - 测试区用本机 JS 引擎跑，遇到 Java 独有构造会**拒绝跑并说明原因**，
 *   不会假装结果一样。
 */

/* ============================================================
 * 一、方言与标志
 * ============================================================ */

const DIALECTS = Object.freeze({
  java: { key: 'java', label: 'Java（java.util.regex）', engine: 'java.util.regex.Pattern' }
});

const DEFAULT_DIALECT = 'java';

/**
 * Java 的编译标志（`Pattern.CASE_INSENSITIVE` 那一套）。
 * key 是单字母简写，也是内联写法 `(?i)` 里能用的字母。
 */
const FLAG_TABLE = Object.freeze({
  i: { name: 'CASE_INSENSITIVE', desc: '忽略大小写' },
  m: { name: 'MULTILINE', desc: '^ 和 $ 匹配每行的开头/结尾，而不只是整段文本的首尾' },
  s: { name: 'DOTALL', desc: '让 . 也能匹配换行符' },
  u: { name: 'UNICODE_CASE', desc: '忽略大小写时按 Unicode 规则折叠（要配合 i 用）' },
  d: { name: 'UNIX_LINES', desc: '只有 \\n 才算行尾（. ^ $ 的换行判断）' },
  c: { name: 'CANON_EQ', desc: '按 Unicode 规范等价比较（é 与 e+́ 视为相同）' },
  x: { name: 'COMMENTS', desc: '忽略空白和 # 到行尾的注释，方便写长正则' },
  U: { name: 'UNICODE_CHARACTER_CLASS', desc: '让 \\w \\d \\s 按 Unicode 定义（默认只认 ASCII）' },
  l: { name: 'LITERAL', desc: '整条当普通字符串，不当正则（元字符全部失效）' }
});

/**
 * JS 引擎能接受的标志。测试区只能跑这些。
 * Java 的 x（COMMENTS）/ U / d / c / l 在 JS 里没有对应物。
 */
const JS_SUPPORTED_FLAGS = 'imsgu';

/* ============================================================
 * 二、转义字符表
 *
 * 分两张表：字符类外（`\b` = 单词边界）与字符类内（`\b` = 退格）。
 * 这是最容易搞错的一处差异，所以显式分开。
 * ============================================================ */

/** 字符类**外**的转义 */
const ESCAPE_OUTSIDE = Object.freeze({
  d: { desc: '一个数字 0-9', kind: 'class' },
  D: { desc: '一个非数字字符', kind: 'class' },
  w: { desc: '一个单词字符（字母 / 数字 / 下划线）', kind: 'class' },
  W: { desc: '一个非单词字符', kind: 'class' },
  s: { desc: '一个空白字符（空格 / Tab / 换行等）', kind: 'class' },
  S: { desc: '一个非空白字符', kind: 'class' },
  h: { desc: '一个水平空白（空格 / Tab）', kind: 'class', javaOnly: true },
  H: { desc: '一个非水平空白', kind: 'class', javaOnly: true },
  v: { desc: '一个垂直空白（换行 / 回车等）', kind: 'class', javaOnly: true },
  V: { desc: '一个非垂直空白', kind: 'class', javaOnly: true },
  R: { desc: '任意一种换行（\\r\\n 或 \\n 或 \\r 等）', kind: 'anchor', javaOnly: true },
  b: { desc: '单词边界（位置，不占字符）', kind: 'anchor' },
  B: { desc: '非单词边界（位置，不占字符）', kind: 'anchor' },
  A: { desc: '整个输入的开头（位置）', kind: 'anchor', javaOnly: true },
  z: { desc: '整个输入的结尾（位置）', kind: 'anchor', javaOnly: true },
  Z: { desc: '输入结尾，允许末尾有一个换行（位置）', kind: 'anchor', javaOnly: true },
  G: { desc: '上一次匹配结束的位置（位置）', kind: 'anchor', javaOnly: true },
  t: { desc: '制表符 Tab', kind: 'char' },
  n: { desc: '换行符 \\n', kind: 'char' },
  r: { desc: '回车符 \\r', kind: 'char' },
  f: { desc: '换页符 \\f', kind: 'char' },
  /*
   * \e 和 \a 是 Java 专有的：JS 会把 `\e` 当成普通字母 e、`\a` 当成字母 a。
   * 不标 javaOnly 的话，测试区会稳稳地跑出一个错的结果，比报错更糟。
   */
  e: { desc: '转义符（0x1B）', kind: 'char', javaOnly: true },
  a: { desc: '响铃符（0x07）', kind: 'char', javaOnly: true }
});

/** 字符类**内**的转义（`\b` 在这里是退格，不是边界） */
const ESCAPE_INSIDE = Object.freeze({
  d: { desc: '数字 0-9', kind: 'class' },
  D: { desc: '非数字', kind: 'class' },
  w: { desc: '单词字符（字母 / 数字 / 下划线）', kind: 'class' },
  W: { desc: '非单词字符', kind: 'class' },
  s: { desc: '空白字符', kind: 'class' },
  S: { desc: '非空白字符', kind: 'class' },
  h: { desc: '水平空白', kind: 'class', javaOnly: true },
  H: { desc: '非水平空白', kind: 'class', javaOnly: true },
  v: { desc: '垂直空白', kind: 'class', javaOnly: true },
  V: { desc: '非垂直空白', kind: 'class', javaOnly: true },
  b: { desc: '退格符（0x08）', kind: 'char' },
  t: { desc: '制表符 Tab', kind: 'char' },
  n: { desc: '换行符', kind: 'char' },
  r: { desc: '回车符', kind: 'char' },
  f: { desc: '换页符', kind: 'char' },
  e: { desc: '转义符（0x1B）', kind: 'char', javaOnly: true },
  a: { desc: '响铃符（0x07）', kind: 'char', javaOnly: true }
});

/** `\p{...}` 里的名字 —— Java 支持、JS 不支持的几类 */
const JAVA_PROP_PREFIXES = ['Is', 'In', 'java'];

/** POSIX 风格的名字，Java 认，JS 不认 */
const JAVA_POSIX_NAMES = new Set([
  'Alpha', 'Digit', 'Alnum', 'Space', 'Upper', 'Lower',
  'Punct', 'Graph', 'Print', 'Blank', 'Cntrl', 'XDigit', 'ASCII'
]);

/* ============================================================
 * 三、解析器
 *
 * 递归下降，产出扁平的 items 列表（带 depth，界面直接缩进渲染），
 * 外加 groups / errors / unknown / flags。
 * ============================================================ */

function newState(src) {
  return {
    src,
    i: 0,
    items: [],
    groups: [],
    errors: [],
    unknown: [],
    flags: new Set(),
    /** 已经用掉的捕获组编号 */
    count: 0,
    /** 已定义的命名组名 */
    names: new Set(),
    /** 分组栈：用于 ReDoS 检测与「这一组包含什么」 */
    stack: [],
    /** 是否用了 JS 没有的构造 */
    javaOnly: [],
    /** 是否需要 u 标志才能被 JS 跑 */
    needUnicode: false,
    stop: false
  };
}

/** 取 src 里 [a,b) 的原文，超长截断（界面用） */
function rawOf(src, a, b) {
  const s = src.slice(a, b);
  return s.length > 40 ? s.slice(0, 37) + '…' : s;
}

function push(st, depth, start, end, desc, kind, extra) {
  const item = { depth, start, end, raw: rawOf(st.src, start, end), desc, kind };
  if (extra) Object.assign(item, extra);
  st.items.push(item);
  return item;
}

function fail(st, index, message, hint) {
  if (st.errors.length === 0) st.errors.push({ index, message, hint: hint || '' });
  st.stop = true;
}

function markJavaOnly(st, index, raw, why) {
  st.javaOnly.push({ index, raw, why });
}

function parse(src) {
  const st = newState(src);

  /* 空正则：Java 允许，匹配任意位置的空串 */
  if (src.length === 0) {
    push(st, 0, 0, 0, '空表达式 —— 能匹配任意位置的空串', 'empty');
    return st;
  }

  /* LITERAL 标志（l）：整条当普通字符串，不做正则解析 */
  if (hasFlag(st, src, 'l')) {
    return st;
  }

  parseAlternation(st, 0);

  if (!st.stop && st.i < src.length) {
    /* 能走到这里只可能是多出来的 ')' */
    fail(
      st,
      st.i,
      '多余的右括号「)」，左边没有与之配对的「(」',
      '数一下左右括号是否成对；只想匹配字面括号就写 \\)'
    );
  }

  return st;
}

/** 有没有在开头用 `(?flags)` 声明某个标志（只做粗判，给 LITERAL 用） */
function hasFlag(st, src, flag) {
  const m = /^\(\?([a-zA-Z]+)\)/.exec(src) || /^\(\?([a-zA-Z]+):/.exec(src);
  return !!m && m[1].indexOf(flag) >= 0;
}

/** 交替：A|B
 * @returns {string[]} 每一支的首字符（用于「分支前缀重叠」这种 ReDoS 启发式判断）
 */
function parseAlternation(st, depth) {
  const branches = [];
  let branchStart = st.items.length;

  parseSequence(st, depth);
  branches.push(firstCharAt(st, branchStart, depth));

  while (!st.stop && st.i < st.src.length && st.src[st.i] === '|') {
    const at = st.i;
    st.i++;
    push(st, depth, at, st.i, '或者 —— 左边不成立时再试右边', 'alt');
    branchStart = st.items.length;
    parseSequence(st, depth);
    branches.push(firstCharAt(st, branchStart, depth));
  }

  return branches;
}

/** 从 items[from..] 里找 depth 层第一个非 | 的项，取首字符 */
function firstCharAt(st, from, depth) {
  for (let k = from; k < st.items.length; k++) {
    const it = st.items[k];
    if (it.depth !== depth) continue;
    if (it.kind === 'alt') continue;
    return firstCharOf(it.raw);
  }
  return '';
}

function firstCharOf(raw) {
  if (!raw) return '';
  /* 去掉分组前缀，取真正要匹配的第一个字符 */
  const s = raw.replace(/^\((?:\?:|<[A-Za-z_]\w*>|>|=|!|<=|<!)?/, '');
  return s.length ? s[0] : '';
}

/** 顺序连接：一个个 term */
function parseSequence(st, depth) {
  while (!st.stop && st.i < st.src.length) {
    const c = st.src[st.i];
    if (c === '|' || c === ')') return;
    parseTerm(st, depth);
  }
}

/**
 * 一个 term = 原子 + 可选量词。
 *
 * 量词必须紧跟在可重复的原子后面，否则是语法错误
 * （`*abc` / `^*` / `(?=a)*` 在 Java 里都会抛 PatternSyntaxException）。
 */
function parseTerm(st, depth) {
  const atomStart = st.items.length;
  const ok = parseAtom(st, depth);
  if (st.stop || !ok) return;

  /*
   * 取 atomStart 而不是「最后一个」：分组会先把自己压栈、再把里面的项一个个压进来，
   * 所以 items 的最后一个通常是组里最末的子项，不是组本身。
   * 取错的话，`(a+)+` 外层那个 `+` 就认不出「前面是分组」，ReDoS 提示永远不触发。
   */
  const atom = st.items[atomStart] || st.items[st.items.length - 1];
  if (!atom) return;

  /* 锚点后面不能跟量词 */
  if (atom.kind === 'anchor' && st.i < st.src.length && isQuantifierStart(st.src, st.i)) {
    fail(
      st,
      st.i,
      '「' + atom.raw + '」是位置断言，不占字符，后面不能加量词',
      '量词只能跟在能占用字符的东西后面；去掉这个量词，或者把量词移到真正的字符后面'
    );
    return;
  }

  /*
   * 字面量是「连续的普通字符合并成一段」的（界面更好读），但量词只作用于
   * **紧挨着它的那一个字符**：`ab*` 是「a」然后「b 重复」，不是「ab 重复」。
   *
   * 合并段直接挂量词会把语义解释错 —— 这是比「不解释」严重得多的错，
   * 所以这里把最后一个字符拆出来当原子，剩下的留在原节点里。
   * 只在真的跟着量词时才拆，不加量词的 `com` 仍然是一段。
   */
  if (atom.kind === 'literal' && st.i < st.src.length && isQuantifierStart(st.src, st.i)) {
    const tail = splitLastUnit(st, atom);
    if (tail) return parseQuantifier(st, depth, tail);
  }

  parseQuantifier(st, depth, atom);
}

/**
 * 把合并的字面量段最后一个字符拆成独立节点，返回新节点（拆不了返回 null）。
 * 普通字面量段里只会出现普通字符（`\` 会终止合并），所以按字符切就够。
 */
function splitLastUnit(st, atom) {
  const tailEnd = atom.end;
  if (tailEnd - atom.start <= 1) return null;
  const cut = tailEnd - 1;
  const src = st.src;

  atom.end = cut;
  atom.raw = rawOf(src, atom.start, cut);
  atom.desc = '字面量「' + src.slice(atom.start, cut) + '」';

  const item = {
    depth: atom.depth,
    start: cut,
    end: tailEnd,
    raw: rawOf(src, cut, tailEnd),
    desc: '字面量「' + src.slice(cut, tailEnd) + '」',
    kind: 'literal'
  };
  st.items.push(item);
  return item;
}

/** 当前位置是不是量词开头（`{` 要额外确认像 `{2}` 而不是字面花括号） */
function isQuantifierStart(src, i) {
  const c = src[i];
  if (c === '*' || c === '+' || c === '?') return true;
  if (c !== '{') return false;
  return /^\{\d+(,\d*)?\}/.test(src.slice(i));
}

/**
 * 量词。三种模式：
 *   贪婪  `*`        尽量多
 *   懒惰  `*?`       尽量少
 *   占有  `*+`       尽量多且不回溯（Java 独有，JS 没有）
 */
function parseQuantifier(st, depth, atom) {
  const src = st.src;
  const at = st.i;
  if (!isQuantifierStart(src, at)) return;

  let raw;
  let baseDesc;
  let unbounded = false;

  const c = src[at];
  if (c === '*') {
    raw = '*';
    baseDesc = '重复 0 次或多次';
    unbounded = true;
    st.i++;
  } else if (c === '+') {
    raw = '+';
    baseDesc = '重复 1 次或多次';
    unbounded = true;
    st.i++;
  } else if (c === '?') {
    raw = '?';
    baseDesc = '出现 0 次或 1 次（可有可无）';
    st.i++;
  } else {
    /* {n} / {n,} / {n,m} */
    const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(at));
    if (!m) {
      fail(
        st,
        at,
        '「{」不是合法的量词写法',
        '量词要写成 {2} / {2,} / {2,5}；只想匹配字面花括号就写 \\{'
      );
      return;
    }
    raw = m[0];
    st.i += raw.length;
    const min = Number(m[1]);
    const hasComma = !!m[2];
    const maxStr = m[3];
    if (!hasComma) {
      baseDesc = '正好重复 ' + min + ' 次';
    } else if (maxStr === '') {
      baseDesc = '至少重复 ' + min + ' 次';
      unbounded = true;
    } else {
      baseDesc = '重复 ' + min + ' 到 ' + Number(maxStr) + ' 次';
      if (Number(maxStr) === 0 && min === 0) {
        /* {0,0} 合法但没意义 */
      }
    }
  }

  /* 后缀：懒惰 / 占有 */
  let mode = 'greedy';
  let modeRaw = '';
  if (st.i < src.length && (src[st.i] === '?' || src[st.i] === '+')) {
    const suffix = src[st.i];
    modeRaw = suffix;
    st.i++;
    if (suffix === '?') {
      mode = 'lazy';
    } else {
      mode = 'possessive';
      markJavaOnly(st, at, raw + '+', '占有量词只属于 Java（JS / Python 3.10 及以下都不支持）');
    }
  }

  const modeNote =
    mode === 'lazy'
      ? '，而且尽量少匹配（懒惰）'
      : mode === 'possessive'
        ? '，匹配后不回溯（占有，Java 独有）'
        : '';

  push(
    st,
    depth,
    at,
    st.i,
    '前面的「' + atom.raw + '」' + baseDesc + modeNote,
    'quantifier',
    { unbounded, mode }
  );

  /* ---- ReDoS：嵌套无界量词 ----
   * 注意：分组相关的判断必须在 `if (top)` 之外。
   * `(a+)+` 这种最典型的危险写法，外层量词就落在顶层，此时 st.stack 是空的 ——
   * 一旦把判断塞进 `if (top)`，它就永远不会触发（这个坑踩过一次）。
   */
  const top = st.stack[st.stack.length - 1];
  if (top && unbounded) top.hasUnbounded = true;
  if (atom.kind === 'group' && atom.groupMeta) {
      const gm = atom.groupMeta;
      if (gm.hasUnbounded && unbounded) {
        addWarning(
          st,
          at,
          '嵌套的无界量词：外层的「' + raw + '」里又套了「*」或「+」。' +
            '这种写法在匹配失败时可能指数级回溯，长文本上会卡死（ReDoS）'
        );
      }
      if (gm.branches && gm.branches.length >= 2 && unbounded) {
        const dup = findOverlappingPrefix(gm.branches);
        if (dup) {
          addWarning(
            st,
            at,
            '分支前缀重叠：「' + dup + '」开头的两支在同一个量词下，可能指数级回溯'
          );
        }
      }
    }
}

function findOverlappingPrefix(branches) {
  const seen = new Set();
  for (const b of branches) {
    if (!b) continue;
    if (seen.has(b)) return b;
    seen.add(b);
  }
  return '';
}

function addWarning(st, index, message) {
  st.warnings = st.warnings || [];
  if (!st.warnings.some((w) => w.message === message)) {
    st.warnings.push({ index, message });
  }
}

/**
 * 原子：分组 / 字符类 / 转义 / 锚点 / 字面量。
 * @returns {boolean} 是否成功吃掉一个原子（失败时已记错误并 stop）
 */
function parseAtom(st, depth) {
  const src = st.src;
  const at = st.i;
  const c = src[at];

  if (c === '(') return parseGroup(st, depth);
  if (c === '[') return parseCharClass(st, depth);
  if (c === '\\') return parseEscape(st, depth);
  if (c === ')') {
    fail(st, at, '多余的右括号「)」', '检查是否多写了右括号，或想匹配字面括号要写 \\)');
    return false;
  }

  /* 裸的 `*` `+` `?`：前面没有可重复的东西 */
  if (c === '*' || c === '+' || c === '?') {
    fail(
      st,
      at,
      '「' + c + '」前面没有可重复的内容',
      '量词必须跟在字符、字符类或分组后面；想匹配字面量就写 \\' + c
    );
    return false;
  }

  /* 裸的 `{`：Java 里只有合法量词才允许 */
  if (c === '{') {
    fail(
      st,
      at,
      '「{」前面没有可重复的内容，或写法不完整',
      '写成 {2} / {2,} / {2,5}；想匹配字面花括号就写 \\{'
    );
    return false;
  }

  if (c === '^') {
    st.i++;
    const multiline = st.flags.has('m');
    push(
      st,
      depth,
      at,
      st.i,
      multiline ? '行首（因为开了 m 标志，每一行都算）' : '输入的开头',
      'anchor'
    );
    return true;
  }

  if (c === '$') {
    st.i++;
    const multiline = st.flags.has('m');
    push(
      st,
      depth,
      at,
      st.i,
      multiline ? '行尾（因为开了 m 标志，每一行都算）' : '输入的结尾',
      'anchor'
    );
    return true;
  }

  if (c === '.') {
    st.i++;
    push(
      st,
      depth,
      at,
      st.i,
      st.flags.has('s') ? '任意一个字符（含换行，因为开了 s 标志）' : '任意一个字符（换行除外）',
      'any'
    );
    return true;
  }

  if (c === ']') {
    /* Java：字符类外的 ] 是字面量，不报错 */
    st.i++;
    push(st, depth, at, st.i, '字面量「]」（字符类外不需要转义）', 'literal');
    return true;
  }

  if (c === '}') {
    st.i++;
    push(st, depth, at, st.i, '字面量「}」', 'literal');
    return true;
  }

  if (c === '|') {
    /* 由 parseAlternation 处理，这里不该进来 */
    return false;
  }

  /* 字面量（连续的普通字符合并成一段，界面更好读）
     `.` 必须排除：它匹配任意字符，不属于「普通字符」。
     漏掉的话 `a.c` 会被解释成字面量「a.c」，等于告诉用户点号不用转义。 */
  let end = at;
  while (end < src.length && !/[.(\\[*+?{^$|)\]}]/.test(src[end])) end++;
  if (end === at) end = at + 1;
  st.i = end;

  /* `\Q...\E` 之外的 `#` 在非 x 模式下就是字面量 */
  const lit = src.slice(at, end);
  const isCommentMode = st.flags.has('x');
  if (isCommentMode && /[\s#]/.test(lit)) {
    push(st, depth, at, end, '被忽略的空白 / 注释（因为开了 x 标志）', 'ignored');
    return true;
  }
  push(st, depth, at, end, '字面量「' + lit + '」', 'literal');
  return true;
}

/**
 * 分组。Java 的六种括号：
 *   ( )          捕获组，编号从 1 开始
 *   (?: )        非捕获组，只分组不占号
 *   (?<name> )   命名捕获组（Java 7+）
 *   (?> )        原子组，匹配后不回溯（Java 独有）
 *   (?= ) (?! )  先行断言
 *   (?<= ) (?<! ) 后行断言
 *   (?i) (?i: ) (?i-m: ) 内联标志
 */
function parseGroup(st, depth) {
  const src = st.src;
  const at = st.i;
  st.i++; /* 吃掉 '(' */

  let kind = 'capture';
  let name = '';
  let flagsOn = '';
  let flagsOff = '';
  let openDesc = '';
  let groupStartForItems = st.i;

  const peek = src.slice(st.i, st.i + 3);

  if (peek.startsWith('?:')) {
    kind = 'noncapture';
    st.i += 2;
    openDesc = '非捕获组 —— 只用来分组 / 加量词，不产生 group 编号';
  } else if (peek.startsWith('?>')) {
    kind = 'atomic';
    st.i += 2;
    openDesc = '原子组 —— 一旦匹配成功就整组锁定，不再回溯（Java 独有）';
    markJavaOnly(st, at, '(?>', '原子组只属于 Java（Python 3.11+ 才有，JS 没有）');
  } else if (peek.startsWith('?=')) {
    kind = 'lookahead';
    st.i += 2;
    openDesc = '正向先行断言 —— 要求后面**即将出现**匹配的内容，但不消耗字符';
  } else if (peek.startsWith('?!')) {
    kind = 'neg-lookahead';
    st.i += 2;
    openDesc = '负向先行断言 —— 要求后面**不能**出现匹配的内容';
  } else if (peek.startsWith('?<=')) {
    kind = 'lookbehind';
    st.i += 3;
    openDesc = '正向后行断言 —— 要求前面**刚刚是**匹配的内容';
  } else if (peek.startsWith('?<!')) {
    kind = 'neg-lookbehind';
    st.i += 3;
    openDesc = '负向后行断言 —— 要求前面**不能是**匹配的内容';
  } else if (peek.startsWith('?<')) {
    /* 命名捕获组 (?<name>...) */
    const m = /^\?<([A-Za-z][A-Za-z0-9]*)>/.exec(src.slice(st.i));
    if (!m) {
      fail(
        st,
        at,
        '命名分组的写法不完整',
        'Java 的命名组要写成 (?<名字>…)，名字必须以字母开头、只含字母和数字'
      );
      return false;
    }
    kind = 'named';
    name = m[1];
    st.i += m[0].length;
    if (st.names.has(name)) {
      fail(st, at, '命名组「' + name + '」重复定义了', '同一个正则里命名组的名字不能重名');
      return false;
    }
    st.names.add(name);
    st.count++;
    openDesc = '命名捕获组「' + name + '」—— 编号 #' + st.count + '，也可以用名字取';
  } else if (peek.startsWith('?')) {
    /* 内联标志： (?i) (?i:…) (?i-m:…) */
    const m = /^\?([a-zA-Z]*)(?:-([a-zA-Z]*))?([:)])/.exec(src.slice(st.i));
    if (!m) {
      fail(
        st,
        at,
        '「(?」后面的写法不认识',
        'Java 的分组只有这几种：( ) (?: ) (?<名> ) (?> ) (?= ) (?! ) (?<= ) (?<! ) (?标志) (?标志: )'
      );
      return false;
    }
    flagsOn = m[1] || '';
    flagsOff = m[2] || '';
    const close = m[3];

    /* 校验标志字母 */
    const allFlags = flagsOn + flagsOff;
    for (const f of allFlags) {
      if (!FLAG_TABLE[f]) {
        fail(
          st,
          at + 1,
          '不认识的标志「' + f + '」',
          'Java 可用的标志只有 i m s u d c x U l 这 9 个'
        );
        return false;
      }
    }

    for (const f of flagsOn) st.flags.add(f);
    for (const f of flagsOff) st.flags.delete(f);

    for (const f of allFlags) {
      if (f === 'x' || f === 'U' || f === 'd' || f === 'c' || f === 'l') {
        markJavaOnly(st, at, '(?' + f, '内联标志 (?…: ) 只有 Java 支持，JS 完全不认');
      }
    }

    st.i += m[0].length;

    const flagText = describeFlags(flagsOn, flagsOff);
    if (close === ')') {
      /* 只改标志，不分组 */
      push(st, depth, at, st.i, '从这里开始' + flagText + '（不产生分组）', 'flags');
      return true;
    }
    kind = 'flags-group';
    openDesc = '分组，并在这组内' + flagText;
  } else {
    /* 普通捕获组 */
    st.count++;
    openDesc = '捕获组 #' + st.count + ' —— 匹配到的内容可以单独取出来';
  }

  push(st, depth, at, groupStartForItems, openDesc, 'group', {
    groupMeta: { kind, name, index: kind === 'capture' || kind === 'named' ? st.count : 0, at }
  });
  const openItem = st.items[st.items.length - 1];

  /* 进入分组上下文 */
  const frame = { at, hasUnbounded: false, branches: [] };
  st.stack.push(frame);

  frame.branches = parseAlternation(st, depth + 1) || [];

  st.stack.pop();

  if (st.stop) return false;

  if (st.i >= src.length) {
    fail(
      st,
      at,
      '这个左括号「(」没有闭合',
      '从头数一遍括号；如果这段正则是从别处粘来的，可能少粘了结尾'
    );
    return false;
  }

  if (src[st.i] !== ')') {
    fail(st, st.i, '这里期望「)」来闭合分组，却遇到了「' + src[st.i] + '」', '');
    return false;
  }

  st.i++; /* 吃掉 ')' */

  /* 回填：这一组里有没有无界量词（供外层做 ReDoS 判断） */
  openItem.groupMeta.hasUnbounded = frame.hasUnbounded;
  openItem.groupMeta.branches = frame.branches;
  openItem.end = st.i;
  openItem.raw = rawOf(src, at, st.i);

  /* 记进分组清单（捕获组才有编号） */
  if (kind === 'capture' || kind === 'named') {
    const innerRaw = src.slice(groupStartForItems, st.i - 1);
    st.groups.push({
      /*
       * 用「开括号那一刻」记下的编号，不能用 st.count：
       * 嵌套组在闭合之前早就把 st.count 加过了，用当前值会让外层组和内层组撞号，
       * 而用户是照着这个编号去写 group(n) 的。
       */
      index: openItem.groupMeta.index,
      name,
      kind,
      raw: innerRaw.length > 60 ? innerRaw.slice(0, 57) + '…' : innerRaw,
      brief: briefOfGroup(st, openItem, depth)
    });
  } else {
    st.groups.push({
      index: 0,
      name: '',
      kind,
      raw: src.slice(groupStartForItems, st.i - 1),
      brief: briefOfGroup(st, openItem, depth)
    });
  }

  /* 分组后面紧跟量词时，把原子的 kind 标成 group 让 parseTerm 正确判断 */
  return true;
}

/** 取这一组直接子项的说明，拼成一句短话 */
function briefOfGroup(st, openItem, depth) {
  const kids = st.items.filter(
    (it) => it.depth === depth + 1 && it.start >= openItem.start && it.start < openItem.end && it.kind !== 'group'
  );
  if (!kids.length) return '空 —— 匹配零个字符';
  const parts = kids.slice(0, 5).map((k) => k.desc.replace(/^字面量/, ''));
  let s = parts.join('，');
  if (kids.length > 5) s += ' 等 ' + kids.length + ' 项';
  return s;
}

function describeFlags(on, off) {
  const parts = [];
  for (const f of on) parts.push('开启「' + FLAG_TABLE[f].desc + '」');
  for (const f of off) parts.push('关闭「' + FLAG_TABLE[f].desc + '」');
  return parts.length ? parts.join('、') : '（没有标志变化）';
}

/**
 * 字符类 `[...]`。
 *
 * Java 支持：范围 a-z、否定 [^…]、交集 [a-z&&[^aeiou]]、嵌套 [a-z[A-Z]]、
 * `\p{...}` 属性、POSIX 名。
 */
function parseCharClass(st, depth) {
  const src = st.src;
  const at = st.i;
  st.i++; /* 吃掉 '[' */

  let negated = false;
  if (src[st.i] === '^') {
    negated = true;
    st.i++;
  }

  const members = [];
  let hasIntersection = false;

  while (true) {
    if (st.i >= src.length) {
      fail(
        st,
        at,
        '这个方括号「[」没有闭合',
        '想匹配字面方括号要写 \\[ 或 \\]'
      );
      return false;
    }

    const c = src[st.i];
    if (c === ']') {
      /* `[]` 或 `[]a]` 里紧跟的 ] 是字面量（Java 允许 []a] 这种写法吗？
         Java 要求 ] 转义或放在开头，保险起见把紧跟的 ] 当字面量处理） */
      if (members.length === 0) {
        members.push('字面量 ]');
        st.i++;
        continue;
      }
      st.i++;
      break;
    }

    if (c === '&' && src[st.i + 1] === '&') {
      hasIntersection = true;
      st.i += 2;
      members.push('&&（交集）');
      continue;
    }

    if (c === '[') {
      /* 嵌套字符类：[a-z[A-Z]] */
      const start = st.i;
      const sub = parseCharClass(st, depth + 1);
      if (st.stop) return false;
      members.push('嵌套类 ' + rawOf(src, start, st.i));
      continue;
    }

    if (c === '\\') {
      st.i++;
      if (st.i >= src.length) {
        fail(st, at, '字符类里以单个反斜杠结尾', '反斜杠后面要跟一个字符');
        return false;
      }
      const e = src[st.i];
      st.i++;

      if (e === 'p' || e === 'P') {
        const prop = parseProperty(st, at, e === 'P');
        if (st.stop) return false;
        members.push(prop);
        continue;
      }

      const known = ESCAPE_INSIDE[e];
      if (known) {
        members.push(known.desc);
        if (e === 'h' || e === 'H' || e === 'v' || e === 'V') {
          markJavaOnly(st, st.i - 2, '\\' + e, '这个转义只有 Java 支持');
        }
        continue;
      }

      if (/[0-7]/.test(e)) {
        members.push('八进制转义');
        continue;
      }

      members.push('字面量 ' + e);
      continue;
    }

    /* 范围 a-z？先看下一个是不是 '-' 且不是结尾的 ] */
    const next = src[st.i + 1];
    if (next === '-' && src[st.i + 2] !== ']' && src[st.i + 2] !== undefined) {
      const hi = src[st.i + 2];
      members.push('「' + c + '」到「' + hi + '」');
      st.i += 3;
      continue;
    }

    members.push('「' + c + '」');
    st.i++;
  }

  const desc =
    (negated ? '不能是这些：' : '其中之一：') +
    members.join(' ') +
    (hasIntersection ? '（&& 表示同时满足两边）' : '');

  push(st, depth, at, st.i, '字符集合 —— ' + desc, 'charclass');
  return true;
}

/** `\p{...}` / `\P{...}` */
function parseProperty(st, at, negated) {
  const src = st.src;
  if (src[st.i] !== '{') {
    fail(st, st.i, '「\\p」后面必须跟一个花括号属性名', '例如 \\p{L} 表示任意字母');
    return '';
  }
  const close = src.indexOf('}', st.i);
  if (close < 0) {
    fail(st, at, '「\\p{」没有闭合', '属性名要写在花括号里，例如 \\p{L}');
    return '';
  }
  const body = src.slice(st.i + 1, close);
  st.i = close + 1;

  if (!body) {
    fail(st, close, '「\\p{}」里是空的', '要写属性名，例如 \\p{L}（字母）');
    return '';
  }

  /* 哪些形式 JS 不认 */
  const isJavaForm = JAVA_PROP_PREFIXES.some((pref) => body.startsWith(pref));
  const isPosix = JAVA_POSIX_NAMES.has(body.split('=').pop());
  if (isJavaForm || isPosix) {
    markJavaOnly(
      st,
      at,
      '\\p{' + body + '}',
      isJavaForm
        ? 'Is/In/java 前缀的属性只有 Java 认'
        : 'POSIX 名字（Alpha / Digit 等）只有 Java 认'
    );
  } else {
    st.needUnicode = true;
  }

  return (negated ? '不是 ' : '') + 'Unicode 属性「' + body + '」';
}

/**
 * 反斜杠转义（字符类外）。
 */
function parseEscape(st, depth) {
  const src = st.src;
  const at = st.i;
  st.i++; /* 吃掉 '\\' */

  if (st.i >= src.length) {
    fail(
      st,
      at,
      '表达式以单个反斜杠结尾',
      '反斜杠后面必须跟一个字符；想匹配字面反斜杠要写 \\\\'
    );
    return false;
  }

  const c = src[st.i];
  st.i++;

  /* \Q...\E 引号区：里面的元字符全部失效 */
  if (c === 'Q') {
    const end = src.indexOf('\\E', st.i);
    if (end < 0) {
      fail(st, st.i, '「\\Q」开了引号区却没有「\\E」收尾', '要么补上 \\E，要么去掉 \\Q');
      return false;
    }
    const inner = src.slice(st.i, end);
    st.i = end + 2;
    markJavaOnly(st, at, '\\Q…\\E', '引号区只有 Java 支持；JS 会把 \\Q 当成字母 Q');
    push(st, depth, at, st.i, '原样匹配这一整段「' + inner + '」（\\Q…\\E 里的元字符全部失效）', 'quoted');
    return true;
  }

  if (c === 'E') {
    /* 孤立的 \E 在 Java 里是合法的空操作 */
    push(st, depth, at, st.i, '孤立的「\\E」（没有配套的 \\Q，无实际作用）', 'noop');
    return true;
  }

  /* \p{...} / \P{...} */
  if (c === 'p' || c === 'P') {
    const prop = parseProperty(st, at, c === 'P');
    if (st.stop) return false;
    push(st, depth, at, st.i, prop, 'class');
    return true;
  }

  /* \k<name> 命名反向引用 */
  if (c === 'k') {
    const m = /^<([A-Za-z][A-Za-z0-9]*)>/.exec(src.slice(st.i));
    if (!m) {
      fail(st, at, '命名反向引用的写法不完整', '要写成 \\k<名字>，名字要和 (?<名字>…) 里的一致');
      return false;
    }
    st.i += m[0].length;
    const nm = m[1];
    if (!st.names.has(nm)) {
      fail(
        st,
        at,
        '引用了不存在的命名组「' + nm + '」',
        '命名反向引用必须指向前面已经定义过的 (?<名字>…)，名字拼写要一致'
      );
      return false;
    }
    push(st, depth, at, st.i, '反向引用 —— 这里要重复出现「' + nm + '」之前匹配到的同样内容', 'backref');
    return true;
  }

  /* \1 … \9 数字反向引用 */
  if (/[1-9]/.test(c)) {
    let num = c;
    /* 尽量吃多位，但只认已有编号 */
    while (/[0-9]/.test(src[st.i] || '') && st.count >= Number(num + src[st.i])) {
      num += src[st.i];
      st.i++;
    }
    const n = Number(num);
    if (n > st.count) {
      fail(
        st,
        at,
        '引用了不存在的第 ' + n + ' 组',
        '反向引用只能指向前面已经出现过的捕获组；目前只定义了 ' + st.count + ' 个捕获组'
      );
      return false;
    }
    push(st, depth, at, st.i, '反向引用 —— 这里要重复出现第 ' + n + ' 组之前匹配到的同样内容', 'backref');
    return true;
  }

  /* \xhh / \x{h…} / \uhhhh / \0ooo / \cX */
  if (c === 'x') {
    if (src[st.i] === '{') {
      const close = src.indexOf('}', st.i);
      if (close < 0) {
        fail(st, at, '「\\x{」没有闭合', '写成 \\x{4E2D} 这种形式');
        return false;
      }
      const hex = src.slice(st.i + 1, close);
      if (!/^[0-9A-Fa-f]+$/.test(hex)) {
        fail(st, st.i, '「\\x{…}」里不是十六进制数字', '例如 \\x{4E2D} 表示「中」');
        return false;
      }
      st.i = close + 1;
      push(st, depth, at, st.i, '码位 U+' + hex.toUpperCase() + ' 对应的那一个字符', 'char');
      return true;
    }
    const hex = src.slice(st.i, st.i + 2);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
      fail(st, at, '「\\x」后面要跟两位十六进制', '例如 \\x41 表示字母 A');
      return false;
    }
    st.i += 2;
    push(st, depth, at, st.i, '十六进制 0x' + hex + ' 对应的那一个字符', 'char');
    return true;
  }

  if (c === 'u') {
    const hex = src.slice(st.i, st.i + 4);
    if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
      fail(st, at, '「\\u」后面要跟四位十六进制', '例如 \\u4E2D 表示「中」');
      return false;
    }
    st.i += 4;
    push(st, depth, at, st.i, 'Unicode 码位 U+' + hex.toUpperCase() + ' 对应的那一个字符', 'char');
    return true;
  }

  if (c === '0') {
    const oct = /^[0-7]{1,3}/.exec(src.slice(st.i));
    const digits = oct ? oct[0] : '';
    st.i += digits.length;
    push(st, depth, at, st.i, '八进制 ' + (digits || '0') + ' 对应的字符', 'char');
    return true;
  }

  if (c === 'c') {
    const ctrl = src[st.i];
    if (!ctrl) {
      fail(st, at, '「\\c」后面缺少控制字符', '例如 \\cA 表示 Ctrl-A');
      return false;
    }
    st.i++;
    push(st, depth, at, st.i, '控制字符 Ctrl-' + ctrl.toUpperCase(), 'char');
    return true;
  }

  /* 预定义字符类与锚点 */
  const known = ESCAPE_OUTSIDE[c];
  if (known) {
    if (known.javaOnly) {
      markJavaOnly(st, at, '\\' + c, '「\\' + c + '」只有 Java 支持，JS 不支持');
    }
    push(st, depth, at, st.i, known.desc, known.kind);
    if (known.kind === 'anchor') {
      /* 让 parseTerm 知道后面不能加量词 */
      st.items[st.items.length - 1].kind = 'anchor';
    }
    return true;
  }

  /* 其余：`\.` `\*` `\\` 等，都是「字面量」 */
  if (/[A-Za-z]/.test(c)) {
    /*
     * 字母但不在表里 —— Java 里这些是「Illegal/unsupported escape sequence」。
     * 这是真错误，不能当字面量放过。
     */
    fail(
      st,
      at,
      '不支持的转义「\\' + c + '」',
      /[A-Z]/.test(c)
        ? 'Java 里没有这个转义；如果是笔误，请对照 \\d \\D \\w \\W \\s \\S \\b \\B \\A \\z \\Z \\G \\p{…}'
        : '小写字母只有在预定义字符类里才有意义（\\d \\w \\s \\b \\t \\n \\r \\f \\e \\a \\h \\v \\R）；' +
          '想匹配字面量直接写 ' + c + ' 就行，不用转义'
    );
    return false;
  }

  push(st, depth, at, st.i, '字面量「' + c + '」（转义后不再有特殊含义）', 'literal');
  return true;
}

/* ============================================================
 * 四、对外接口
 * ============================================================ */

/**
 * 把字符位置翻译成人能读的定位：第几个字符 + 附近原文。
 */
function locate(src, index) {
  const clamped = Math.max(0, Math.min(index, src.length));
  const from = Math.max(0, clamped - 18);
  const to = Math.min(src.length, clamped + 18);
  const before = src.slice(from, clamped);
  const after = src.slice(clamped, to);
  return {
    index: clamped,
    /** 从 1 开始，跟人说话用 */
    charNo: clamped + 1,
    context: (from > 0 ? '…' : '') + before + '⟦这里⟧' + after + (to < src.length ? '…' : ''),
    /** 等宽字体下用空格对齐的插入符号行 */
    caret: (from > 0 ? '…' : '') + ' '.repeat(before.length) + '^'
  };
}

/**
 * 只做语法检查。
 *
 * @param {string} src 正则源文本（不含两侧斜杠）
 * @param {string} [dialect] 目前只支持 'java'
 * @returns {{ok:boolean, dialect:string, confidence:'full'|'partial',
 *            error:null|{index:number,charNo:number,message:string,hint:string,context:string,caret:string},
 *            unknown:Array<{index:number,raw:string}>}}
 */
function checkSyntax(src, dialect) {
  const dia = dialect || DEFAULT_DIALECT;
  if (!DIALECTS[dia]) {
    return {
      ok: false,
      dialect: dia,
      confidence: 'partial',
      error: {
        index: 0,
        charNo: 1,
        message: '不支持的方言「' + dia + '」',
        hint: '目前只支持：' + Object.keys(DIALECTS).join(' / '),
        context: '',
        caret: ''
      },
      unknown: []
    };
  }

  const st = parse(String(src == null ? '' : src));

  if (st.errors.length) {
    const e = st.errors[0];
    const loc = locate(st.src, e.index);
    return {
      ok: false,
      dialect: dia,
      confidence: st.unknown.length ? 'partial' : 'full',
      error: {
        index: loc.index,
        charNo: loc.charNo,
        message: e.message,
        hint: e.hint,
        context: loc.context,
        caret: loc.caret
      },
      unknown: st.unknown
    };
  }

  return {
    ok: true,
    dialect: dia,
    confidence: st.unknown.length ? 'partial' : 'full',
    error: null,
    unknown: st.unknown
  };
}

/**
 * 完整解释：结构树 + 分组清单 + 危险写法 + 方言提示。
 */
/* ============================================================
 * 一句话概述：把逐段解释折成「一句人话」，并算出能确定的长度
 *
 * 两条铁律（违反任何一条就宁可不给句子）：
 *   1. **只折叠，不另解析**。句子完全从 explain 已经产出的节点上长出来，
 *      不重写一个解析器 —— 两份解析器迟早会不一致，而「句子说错了」
 *      比「没有句子」更坑人，因为用户会照着句子去相信它。
 *   2. **长度只有定长才报具体数字**。`\d{9}` 定长、`[3-9]` 定长、
 *      `a+` 不定长、`(qq|163)` 两支等长才算定长。不确定就写「至少 N 位」，
 *      绝不为了句子好看而编一个数字出来 —— 长度正是这类手误的照妖镜。
 * ============================================================ */

/** 字符类简写的「量词单位」 */
const CLASS_UNIT = Object.freeze({
  '\\d': '数字',
  '\\D': '非数字字符',
  '\\w': '单词字符',
  '\\W': '非单词字符',
  '\\s': '空白字符',
  '\\S': '非空白字符',
  '.': '任意字符'
});

/**
 * 解析器产出的平铺节点（`{kind, raw, desc, start, end, depth, …}`）。
 *
 * 只声明下面几处真正读到的字段；其余字段（各种 kind 专有的）按需自己带，
 * 所以留了索引签名 —— 否则每加一种节点都要回来改这个 typedef。
 *
 * @typedef {object} RegexItem
 * @property {string} kind   节点类型：literal / char / charclass / class / any / anchor / group / alt / quantifier / noop / flags / ignored …
 * @property {string} [raw]  源码原文
 * @property {string} [desc] 解析器给的说明文字
 * @property {number} start  在正则里的起点
 * @property {number} end    在正则里的终点
 * @property {number} depth  嵌套层数
 */

/**
 * foldTerms 折出来的 term：一个原子 + 可能挂在它后面的量词 + （分组才有）子分支。
 *
 * @typedef {object} RegexTerm
 * @property {RegexItem} item
 * @property {RegexItem|null} quant
 * @property {Array<RegexTerm[]>|null} branches
 */

/**
 * 把平铺节点折成 term 树。
 *
 * 解析器把量词当成**兄弟节点**压栈（`{9}` 的 desc 自己写着「前面的「\d」」），
 * 所以拼句子必须先折叠：`原子 + 紧随其后的量词` = 一个短语。
 * 分组是特例：组本身在 depth d，组内子项在 d+1，组后面跟的量词又回到 d。
 *
 * @param {RegexItem[]} items
 * @returns {RegexTerm[][]} 分支数组（顶层有 `a|b` 时长度 > 1）
 */
function foldTerms(items) {
  let i = 0;
  function level(depth) {
    const branches = [[]];
    while (i < items.length) {
      const it = items[i];
      if (it.depth < depth) break;
      if (it.depth > depth) {
        /* 防呆：结构异常时跳过，别让整个解释崩掉 */
        i++;
        continue;
      }
      if (it.kind === 'alt') {
        i++;
        branches.push([]);
        continue;
      }
      if (it.kind === 'quantifier') {
        /* 没有原子可挂（语法错时会出现），直接丢掉 */
        i++;
        continue;
      }
      const node = { item: it, quant: null, branches: null };
      i++;
      if (it.kind === 'group') node.branches = level(depth + 1).branches;
      while (i < items.length && items[i].depth === depth && items[i].kind === 'quantifier') {
        node.quant = items[i];
        i++;
      }
      branches[branches.length - 1].push(node);
    }
    return { branches };
  }
  return level(0).branches;
}

/** 量词的下界/上界；上界 Infinity 表示不限 */
function quantBounds(raw) {
  let s = String(raw || '');
  if (s.length > 1 && (s[0] === '*' || s[0] === '+' || s[0] === '?')) s = s[0];
  if (s === '*') return { min: 0, max: Infinity };
  if (s === '+') return { min: 1, max: Infinity };
  if (s === '?') return { min: 0, max: 1 };
  const m = /^\{(\d+)(?:,(\d*))?\}/.exec(s);
  if (m) {
    const a = parseInt(m[1], 10);
    if (m[2] === undefined) return { min: a, max: a };
    return { min: a, max: m[2] === '' ? Infinity : parseInt(m[2], 10) };
  }
  return { min: 0, max: Infinity };
}

/**
 * 字面量真正占几个字符（`\.` 占 1 个，不是 2 个）。
 * 返回 -1 表示「不知道」—— 节点 raw 超过 40 字符会被截断成 `…`，
 * 这时候宁可报不知道，也不能按源码长度瞎算。
 */
function literalLength(raw) {
  if (!raw) return 0;
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '…') return -1;
    if (c === '\\') {
      const rest = raw.slice(i + 1);
      if (/^u[0-9a-fA-F]{4}/.test(rest)) {
        i += 5;
        n++;
        continue;
      }
      if (/^x[0-9a-fA-F]{2}/.test(rest)) {
        i += 3;
        n++;
        continue;
      }
      i += 1;
      n++;
      continue;
    }
    n++;
  }
  return n;
}

function addLen(a, b) {
  return {
    min: a.min + b.min,
    max: a.max === Infinity || b.max === Infinity ? Infinity : a.max + b.max
  };
}

function sequenceLength(nodes) {
  let len = { min: 0, max: 0 };
  for (const n of nodes) len = addLen(len, termLength(n));
  return len;
}

function branchesLength(branches) {
  if (!branches || !branches.length) return { min: 0, max: 0 };
  let min = Infinity;
  let max = 0;
  for (const br of branches) {
    const l = sequenceLength(br);
    if (l.min < min) min = l.min;
    if (l.max > max) max = l.max;
  }
  return { min: min === Infinity ? 0 : min, max };
}

function termLength(node) {
  const it = node.item;
  let base;
  if (it.kind === 'anchor' || it.kind === 'noop' || it.kind === 'flags' || it.kind === 'ignored') {
    base = { min: 0, max: 0 };
  } else if (it.kind === 'literal') {
    const n = literalLength(it.raw);
    base = n < 0 ? { min: 0, max: Infinity } : { min: n, max: n };
  } else if (it.kind === 'char' || it.kind === 'charclass' || it.kind === 'class' || it.kind === 'any') {
    base = { min: 1, max: 1 };
  } else if (it.kind === 'group') {
    base = branchesLength(node.branches);
  } else {
    /* quoted（\Q…\E）/ backref（\1）/ 其它未知构造：长度真的算不出来 */
    base = { min: 0, max: Infinity };
  }

  if (!node.quant) return base;
  const q = quantBounds(node.quant.raw);
  if (q.max === 0) return { min: 0, max: 0 };
  const max = base.max === Infinity || q.max === Infinity ? Infinity : base.max * q.max;
  return { min: base.min * q.min, max };
}

/** 句子开头的长度交代 */
function lenTextOf(len) {
  if (!len) return '长度不定';
  if (len.min === len.max) return '整串 ' + len.min + ' 位';
  if (len.max === Infinity) return len.min > 0 ? '整串至少 ' + len.min + ' 位' : '整串长度不定';
  return '整串 ' + len.min + ' 到 ' + len.max + ' 位';
}

/** 字面量在句子里怎么念：`\.` 读作 `.`，其余原样 */
function litOf(raw) {
  return String(raw || '').replace(/\\([^a-zA-Z0-9])/g, '$1');
}

/** 看不见的字符说名字，否则句子里会出现一个莫名其妙的空格 */
const LIT_NAMES = { ' ': '空格', '\t': '制表符', '\n': '换行', '\r': '回车' };

/** 相邻的单字面量合成一个词：`\.com` → 「.com」 */
function mergeLiterals(terms) {
  const out = [];
  for (const t of terms) {
    const prev = out[out.length - 1];
    if (prev && prev.lit && t.lit && !LIT_NAMES[prev.lit] && !LIT_NAMES[t.lit]) {
      prev.lit += t.lit;
      prev.text = '「' + prev.lit + '」';
      prev.end = t.end;
      continue;
    }
    out.push(t);
  }
  return out;
}

/** 字符集合 `[3-9]` → `3~9`；`[a-z0-9_]` → `a-z、0-9、_`。认不出来就返回空串，交回 desc，不猜 */
function charClassCore(raw) {
  const s = String(raw || '');
  if (s.length < 3 || s[0] !== '[' || s[s.length - 1] !== ']') return '';
  let body = s.slice(1, -1);
  let neg = false;
  if (body[0] === '^') {
    neg = true;
    body = body.slice(1);
  }
  /* 先把 \uXXXX / \xHH 还原成真实字符：`[\u4e00-\u9fa5]` 这种中文范围很常见，
     不还原就会被当成「字面量 u、4、e、0、0」念出来 —— 那是纯误导 */
  body = body
    .replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  const out = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '\\') {
      const n = body[i + 1];
      if (n === undefined) return '';
      if (CLASS_UNIT['\\' + n]) {
        out.push(CLASS_UNIT['\\' + n]);
        i += 2;
        continue;
      }
      if (/[a-zA-Z0-9]/.test(n)) return ''; /* \p{…} / \xHH 之类，不猜 */
      out.push(n);
      i += 2;
      continue;
    }
    if (body[i + 1] === '-' && body[i + 2] !== undefined) {
      out.push(body[i] + '~' + body[i + 2]);
      i += 3;
      continue;
    }
    out.push(body[i]);
    i++;
  }
  /* 认得出来的常用范围就说名字：`[\u4e00-\u9fa5]` 说「汉字」比说「一~龥」像人话 */
  if (out.length === 1 && (out[0] === '\u4e00~\u9fa5' || out[0] === '\u4e00~\u9fff')) {
    return (neg ? '不是 ' : '') + '汉字';
  }
  return (neg ? '不是 ' : '') + out.join('、');
}

/** 汉字后面紧跟数字/字母时补一个空格，否则「接着是3 个数字」会黏在一起 */
function sp(text) {
  return /^[0-9A-Za-z]/.test(String(text || '')) ? ' ' : '';
}

/** 量词 → 数量说法 */
function countOf(q) {
  if (!q) return null;
  const b = quantBounds(q.raw);
  if (b.min === b.max && b.max !== Infinity) return { kind: 'exact', n: b.min };
  if (b.max === Infinity && b.min === 0) return { kind: 'star' };
  if (b.max === Infinity && b.min === 1) return { kind: 'plus' };
  if (b.max === Infinity) return { kind: 'atleast', n: b.min };
  if (b.min === 0 && b.max === 1) return { kind: 'maybe' };
  return { kind: 'range', a: b.min, b: b.max };
}

/** 数量 + 单位 → 短语，例如 (exact 9, '数字') → '9 个数字' */
function measured(count, unit) {
  if (!count) return unit;
  const g = sp(unit);
  switch (count.kind) {
    case 'exact':
      return count.n + ' 个' + g + unit;
    case 'plus':
      return '一个或多个' + g + unit;
    case 'star':
      return '任意个' + g + unit;
    case 'atleast':
      return '至少 ' + count.n + ' 个' + g + unit;
    case 'maybe':
      return '可有可无的' + g + unit;
    case 'range':
      return count.a + ' 到 ' + count.b + ' 个' + g + unit;
    default:
      return unit;
  }
}

/** 分组的数量说法（「组」不是普通量词单位，单独处理） */
function measuredGroups(count, inner) {
  if (!count) return inner ? '（' + inner + '）' : '（空组）';
  const body = inner ? '（' + inner + '）' : '（空组）';
  switch (count.kind) {
    case 'exact':
      return count.n + ' 组' + body;
    case 'plus':
      return '一组或多组' + body;
    case 'star':
      return '任意组' + body;
    case 'atleast':
      return '至少 ' + count.n + ' 组' + body;
    case 'maybe':
      return '可有可无的一组' + body;
    case 'range':
      return count.a + ' 到 ' + count.b + ' 组' + body;
    default:
      return body;
  }
}

/* 一句话里的连接词。句子读起来像「A，接着是 B，接着是 C」 */
const JOIN = '，接着是';

/**
 * 生成一个 term 的短语片段。
 *
 * `lit` 只在「单个字面量」那支出现（留给 mergeLiterals 合并 `\.com`），所以是可选的。
 *
 * @param {RegexTerm} node
 * @returns {{text:string, at:number|null, end:number|null, lit?:string}}
 */
function termPhrase(node) {
  const it = node.item;
  const at = it.start;
  /* 点击短语要高亮的范围：有量词就带上量词（`\d{9}` 一起亮） */
  const end = node.quant ? node.quant.end : it.end;
  const count = countOf(node.quant);

  if (it.kind === 'anchor') {
    if (it.raw === '^') return { text: '从头开始', at, end };
    if (it.raw === '$') return { text: '到结尾为止', at, end };
    return { text: it.desc, at, end };
  }
  if (it.kind === 'noop' || it.kind === 'flags' || it.kind === 'ignored') {
    return { text: '', at: null, end: null };
  }
  if (it.kind === 'literal' || it.kind === 'char') {
    const lit = litOf(it.raw);
    /* 空格/换行这类看不见的字符直接说名字，比「「 」」好读 */
    const shown = LIT_NAMES[lit] || '「' + lit + '」';
    if (count) return { text: measured(count, shown), at, end };
    /* lit 留给 mergeLiterals：`\.com` 要合成一个「.com」，不是「.」「com」两截 */
    return { text: shown, at, end, lit };
  }
  if (it.kind === 'charclass') {
    const core = charClassCore(it.raw);
    if (!core) {
      /* 认不出来就老实按 desc 念，不硬翻 */
      return { text: it.desc, at, end };
    }
    /* 「汉字」这种已经是一个完整单位的，直接当单位用，别再说「汉字 中的字符」 */
    if (core === '汉字') {
      return { text: count ? measured(count, '汉字') : '一个汉字', at, end };
    }
    const one = core.indexOf('不是 ') === 0 ? core + ' 的任意一个字符' : core + ' 中的一个字符';
    const unit = core.indexOf('不是 ') === 0 ? core + ' 的字符' : core + ' 中的字符';
    return { text: count ? measured(count, unit) : one, at, end };
  }
  if (it.kind === 'class') {
    const unit = CLASS_UNIT[it.raw] || '字符';
    return { text: count ? measured(count, unit) : '一个' + unit, at, end };
  }
  if (it.kind === 'any') {
    return { text: count ? measured(count, '任意字符') : it.desc, at, end };
  }
  if (it.kind === 'group') {
    const inner = groupInner(node);
    return { text: measuredGroups(count, inner), at, end };
  }
  /* quoted / backref / 其它：用已经写好的 desc，不自己编 */
  return { text: it.desc, at, end };
}

/** 组内多支用「或者」连；单支用顿号把片段串起来（组内不用「接着是」，太啰嗦） */
function groupInner(node) {
  const branches = node.branches || [];
  const texts = branches
    .map((br) =>
      sequenceParts(br)
        .map((p) => p.text)
        /* 括号里不要「，接着是」——用顿号串，读起来才像一句话里的一个成分 */
        .filter((t) => !/^，(接着是|再是|然后是|最后是)/.test(t))
        .map((t) => t.replace(/^，/, ''))
        .join('、')
    )
    .filter((t) => t !== '');
  if (!texts.length) return '';
  if (texts.length === 1) return texts[0];
  /* 两侧都是英文数字才加空格：「cat 或者 dog」要空格，「「qq」或者「163」」不要 */
  let out = texts[0];
  for (let i = 1; i < texts.length; i++) {
    const a = out[out.length - 1];
    const b = texts[i][0];
    out += (/[A-Za-z0-9]/.test(a) && /[A-Za-z0-9]/.test(b) ? ' 或者 ' : '或者') + texts[i];
  }
  return out;
}

/**
 * 句子里的连接词。**不能一路「接着是」**，那样读起来像逐段翻译。
 * 三段以内各用不同词，再长就循环，最后一段固定用「最后是」。
 */
const CONNECTORS = ['，接着是', '，再是', '，然后是'];

/**
 * 一个序列（可能有多个 term）→ 片段数组。
 * `^` / `$` 单独抽出来，让句子能以「以 X 开头」「到结尾为止」收尾，
 * 而不是干巴巴念「从头开始，接着是…」。
 */
function sequenceParts(nodes) {
  const segs = [];
  let startAnchored = false;
  let endAnchored = false;
  const terms = [];

  for (const node of nodes) {
    if (node.item.kind === 'anchor' && node.item.raw === '^' && !terms.length) {
      startAnchored = true;
      continue;
    }
    if (node.item.kind === 'anchor' && node.item.raw === '$' && !node.quant) {
      endAnchored = true;
      continue;
    }
    const p = termPhrase(node);
    if (p.text) terms.push(p);
  }

  const merged = mergeLiterals(terms);

  merged.forEach((t, i) => {
    const first = i === 0;
    if (first) {
      /* 第一段不带连接词；有 `^` 就说清「以它开头」 */
      segs.push({
        text: startAnchored ? '以' + sp(t.text) + t.text + '开头' : t.text,
        at: t.at,
        end: t.end
      });
      return;
    }
    const last = i === merged.length - 1;
    const conn = last ? '，最后是' : CONNECTORS[(i - 1) % CONNECTORS.length];
    segs.push({ text: conn + sp(t.text), at: null, end: null });
    segs.push({ text: t.text, at: t.at, end: t.end });
  });

  if (endAnchored) segs.push({ text: '，到结尾为止', at: null, end: null });
  return segs;
}

/**
 * 把整条正则概述成一句人话。
 *
 * @returns {{text:string, segments:Array<{text:string,at:number|null,end:number|null}>,
 *            length:{min:number,max:number}, lengthText:string}|null}
 */
function buildSentence(st) {
  if (!st || st.stop || !st.items.length) return null;
  const branches = foldTerms(st.items);
  /* 顶层有分支（`a|b`）：句子得说「要么…要么…」，不能糊成一句 */
  let segs = [];
  if (branches.length === 1) {
    segs = sequenceParts(branches[0]);
  } else {
    const alts = branches.map((br) => sequenceParts(br).map((p) => p.text).join(''));
    const text = '以下之一：' + alts.join('；或者：');
    segs = [{ text, at: st.items.length ? st.items[0].start : null, end: null }];
  }
  if (!segs.length) return null;

  const length = branchesLength(branches);
  const head = { text: lenTextOf(length) + '：', at: null, end: null };
  segs = [head].concat(segs);
  segs.push({ text: '。', at: null, end: null });

  return {
    text: segs.map((s) => s.text).join(''),
    segments: segs.filter((s) => s.text !== ''),
    length,
    lengthText: lenTextOf(length)
  };
}

/* ------------------------------------------------------------------ *
 * 口语档（实验）：整串定长、且每一段都能说准位置时，改用「第几位」说话。
 * 只要有一处说不准（变长、分组、反向引用、中间夹锚点）就返回 null，
 * 由调用方退回逐段版 —— 退化的判断集中写在这里，不散到 UI 里。
 * 段数/长度也设上限：日志时间那种 21 位 12 段的，逐段版反而更好读。
 * ------------------------------------------------------------------ */
const CASUAL_MAX_TERMS = 6;
const CASUAL_MAX_LEN = 20;

/** 一个片段怎么念。数量不念：位置短语里已经带了「前 4 位」「最后 9 位」 */
function casualUnitText(u, n) {
  if (u.kind === 'lit') {
    const shown = u.name ? u.name : '「' + u.lit + '」';
    return n > 1 ? n + ' 个' + shown : shown;
  }
  if (u.kind === 'set') return n > 1 ? u.core + ' 中的字符' : u.core + ' 之一';
  return u.name;
}

/**
 * 口语档句子。返回 null 表示「这一段说不准」，调用方用 buildSentence 兜底。
 * @param {RegexTerm[][]} branches foldTerms() 的结果
 */
function casualSentence(branches) {
  if (!branches || branches.length !== 1) return null;
  const terms = branches[0];
  if (!terms || !terms.length) return null;

  /* 首尾锚点不影响位置；中间的锚点会让后面所有位置算不准，直接退回 */
  let from = 0;
  let to = terms.length;
  if (terms[0] && terms[0].item.kind === 'anchor' && terms[0].item.raw === '^') from = 1;
  if (to - 1 >= from && terms[to - 1].item.kind === 'anchor' && terms[to - 1].item.raw === '$') to -= 1;

  const body = terms.slice(from, to);
  if (!body.length || body.length > CASUAL_MAX_TERMS) return null;

  const units = [];
  for (const t of body) {
    const kind = t.item.kind;
    if (kind === 'anchor' || kind === 'noop' || kind === 'flags' || kind === 'ignored') return null;

    let n = 1;
    if (t.quant) {
      const q = quantBounds(t.quant.raw);
      if (q.max === Infinity || q.min !== q.max) return null;
      n = q.min;
    }
    if (n === 0) continue;

    const at = t.item.start;
    const end = t.quant ? t.quant.end : t.item.end;

    if (kind === 'literal' || kind === 'char') {
      const lit = litOf(t.item.raw);
      const name = LIT_NAMES[lit] || null;
      units.push({ kind: 'lit', lit: name ? null : lit, name, len: n, at, end });
      continue;
    }
    if (kind === 'charclass') {
      const core = charClassCore(t.item.raw);
      if (!core) return null;
      if (core === '汉字') units.push({ kind: 'unit', name: '汉字', len: n, at, end });
      else units.push({ kind: 'set', core, len: n, at, end });
      continue;
    }
    if (kind === 'class' || kind === 'any') {
      const key = kind === 'any' ? '.' : t.item.raw;
      units.push({ kind: 'unit', name: CLASS_UNIT[key] || '字符', len: n, at, end });
      continue;
    }
    /* 分组 / 反向引用 / \Q…\E / 其它：位置说不准，交给逐段版 */
    return null;
  }
  if (!units.length) return null;

  /* 相邻的字面量合成一个词（`\.` `c` `o` `m` → 「.com」），否则会念成一堆单字 */
  const merged = [];
  for (const u of units) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === 'lit' && u.kind === 'lit' && !prev.name && !u.name && prev.len === 1 && u.len === 1) {
      prev.lit += u.lit;
      prev.sp = '';
      prev.len = 1;
      prev.end = u.end;
      continue;
    }
    merged.push(u);
  }

  const total = merged.reduce((sum, u) => sum + u.len, 0);
  if (total <= 0 || total > CASUAL_MAX_LEN) return null;

  const parts = [];
  let pos = 1;
  for (const u of merged) {
    const n = u.len;
    const at = pos;
    const stop = pos + n - 1;
    const text = casualUnitText(u, n);
    const isFirst = at === 1;
    const isLast = stop === total;
    let seg;
    if (isFirst && isLast) {
      /* 整串就这一段：句首已经说了「整串 N 位」，这里别再重复一遍 */
      seg = n === 1 ? '就是' + text : '全是' + text;
    } else if (isFirst) {
      seg = n === 1 ? '以' + text + '开头' : '前 ' + n + ' 位是' + sp(text) + text;
    } else if (isLast) {
      seg = n === 1 ? '最后一位是' + sp(text) + text : '最后 ' + n + ' 位是' + sp(text) + text;
    } else if (n === 1) {
      seg = '第 ' + at + ' 位是' + sp(text) + text;
    } else {
      seg = '第 ' + at + ' 到 ' + stop + ' 位是' + sp(text) + text;
    }
    /* 逗号算进这一段自己的文字里，界面才能「片段的拼起来 = 整句」 */
    parts.push({ text: (parts.length === 0 ? '' : '，') + seg, at: u.at, end: u.end });
    pos = stop + 1;
  }
  if (pos - 1 !== total) return null;

  const bodyText = parts.map((p) => p.text).join('');
  const head = { text: '整串 ' + total + ' 位：', at: null, end: null };
  return {
    text: head.text + bodyText + '。',
    /* 句首的「整串 N 位：」和收尾的「。」也放进 segments，跟 buildSentence 保持一致 */
    segments: [head].concat(parts, [{ text: '。', at: null, end: null }]),
    length: { min: total, max: total },
    lengthText: '整串 ' + total + ' 位'
  };
}

function explain(src, dialect) {
  const dia = dialect || DEFAULT_DIALECT;
  const text = String(src == null ? '' : src);
  const st = parse(text);
  const check = checkSyntax(text, dia);

  return {
    ok: check.ok,
    dialect: dia,
    confidence: check.confidence,
    error: check.error,
    unknown: st.unknown,
    /** 结构树：按顺序平铺，depth 决定缩进 */
    nodes: st.items.map((it) => ({
      depth: it.depth,
      raw: it.raw,
      desc: it.desc,
      kind: it.kind,
      at: it.start,
      charNo: it.start + 1
    })),
    /** 分组清单（含非捕获组，index=0 表示没有编号） */
    groups: st.groups.slice(),
    /* 捕获组按编号排序 —— 解析时是按「闭合先后」记的，嵌套组会倒序，
       但用户看到的、复制走的必须是 Java 那套编号顺序 */
    captures: st.groups.filter((g) => g.index > 0).sort((a, b) => a.index - b.index),
    /** 危险写法 */
    warnings: st.warnings || [],
    /** 这条正则用的标志 */
    flags: Array.from(st.flags).sort(),
    /** JS 没有的构造 */
    javaOnly: st.javaOnly,
    /** 需要 u 标志才能被 JS 跑 */
    needUnicode: st.needUnicode,
    /**
     * 一句话概述 + 能确定的长度。
     * `segments` 给界面点选用：点哪一段就高亮正则里对应的那几个字符。
     * 语法错（ok=false）时是 null —— 错的式子不配有一句读起来很顺的话。
     */
    sentence: st.stop ? null : buildSentence(st),
    /**
     * 口语档（实验）：整串定长时用「第几位」说话，读起来更像人话。
     * 说不准就是 null —— 界面必须用 `sentence` 兜底，不许空着。
     */
    sentenceCasual: st.stop ? null : casualSentence(foldTerms(st.items))
  };
}

/**
 * 把 Java 正则翻译成 JS 能跑的形态，供「测试区」执行。
 *
 * **能翻才翻，翻不了就说清楚**，不硬跑出一个可能错的结果。
 *
 * @returns {{ok:true, source:string, jsFlags:string, notes:string[]}
 *          |{ok:false, reason:string, details:string[]}}
 */
function toJsRun(src, javaFlags) {
  const ex = explain(src);
  if (!ex.ok) {
    return { ok: false, reason: '这条正则本身有语法错误，先修好再测', details: [ex.error.message] };
  }

  const flags = String(javaFlags || '');
  const bad = [];
  for (const f of flags) {
    if (FLAG_TABLE[f] && JS_SUPPORTED_FLAGS.indexOf(f) < 0) bad.push(f);
  }
  if (bad.length) {
    return {
      ok: false,
      reason: '这个标志 JS 引擎没有对应物，跑出来的结果不能代表 Java',
      details: bad.map((f) => f + ' = ' + FLAG_TABLE[f].name + '（' + FLAG_TABLE[f].desc + '）')
    };
  }

  if (ex.javaOnly.length) {
    return {
      ok: false,
      reason: '这条正则用了 Java 独有的写法，JS 引擎跑不了（硬跑会得到错的结果）',
      details: ex.javaOnly.map((j) => '第 ' + (j.index + 1) + ' 个字符：' + j.raw + ' —— ' + j.why)
    };
  }

  /* Java 允许的 `(?i)` 这类内联标志，JS 不支持 —— 上面的 javaOnly 已经拦住了 */

  let jsFlags = '';
  for (const f of flags) if (JS_SUPPORTED_FLAGS.indexOf(f) >= 0) jsFlags += f;
  if (ex.needUnicode && jsFlags.indexOf('u') < 0) jsFlags += 'u';

  /* 真正编译一次，把 JS 也认不出的边界情况暴露出来 */
  try {
    new RegExp(src, jsFlags);
  } catch (e) {
    return {
      ok: false,
      reason: 'JS 引擎编译失败（Java 和 JS 在边界写法上有差异）',
      details: [String((e && e.message) || e)]
    };
  }

  const notes = [];
  if (ex.needUnicode) notes.push('自动加了 u 标志，因为用了 \\p{…} 属性');
  notes.push('测试区跑的是本机 JS 引擎，绝大多数情况下与 Java 一致，少数边界（如 \\b 的 Unicode 行为）可能不同');

  return { ok: true, source: src, jsFlags, notes };
}

/**
 * 生成「取这一组的值」的代码片段（Java）。
 */
function captureSnippets(captures, varName) {
  const varOf = varName || 'matcher';
  return (captures || [])
    .filter((g) => g.index > 0)
    .map((g) => {
      const label = g.name ? '第 ' + g.index + ' 组 <' + g.name + '>' : '第 ' + g.index + ' 组';
      const code = g.name
        ? 'String v' + g.index + ' = ' + varOf + '.group("' + g.name + '");'
        : 'String v' + g.index + ' = ' + varOf + '.group(' + g.index + ');';
      return { index: g.index, name: g.name || '', label, code, raw: g.raw };
    });
}

/**
 * 标志的说明（界面上的勾选项用）。
 */
function flagList() {
  return Object.keys(FLAG_TABLE).map((k) => ({
    key: k,
    name: FLAG_TABLE[k].name,
    desc: FLAG_TABLE[k].desc,
    js: JS_SUPPORTED_FLAGS.indexOf(k) >= 0
  }));
}

/**
 * 用 JS 引擎在给定文本上跑一遍，返回所有匹配（供测试区高亮）。
 * 调用前应先过 toJsRun。
 */
function runOnText(source, jsFlags, text) {
  const out = [];
  let re;
  try {
    re = new RegExp(source, jsFlags + 'g');
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), matches: [] };
  }

  const limit = 500;
  let m;
  let guard = 0;
  while ((m = re.exec(text)) !== null && out.length < limit) {
    out.push({ index: m.index, text: m[0], groups: Array.from(m) });
    /* 零宽匹配防死循环 */
    if (m[0] === '') re.lastIndex++;
    if (++guard > limit * 4) break;
  }
  return { ok: true, matches: out, truncated: out.length >= limit };
}

/**
 * 扫出「真正起锚点作用的」^ 和 $。
 * 跳过转义（\$ 是字面美元）和字符类内部（[^a] 的 ^ 是取反、[$] 的 $ 是字面量），
 * 只留顶层的 ^ / $ —— 只有它们会被 m 标志改变含义。
 */
function outsideAnchors(source) {
  let caret = false;
  let dollar = false;
  let cls = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (cls > 0) {
      if (ch === ']') cls -= 1;
      continue;
    }
    if (ch === '[') {
      cls += 1;
      /* 紧跟在 [ 后面的 ^ 是取反；紧跟的 ] 是字面量 */
      if (source[i + 1] === '^') i++;
      if (source[i + 1] === ']') i++;
      continue;
    }
    if (ch === '^') caret = true;
    else if (ch === '$') dollar = true;
  }
  return { caret, dollar };
}

/**
 * 「一处都没命中」时给出**能解释原因**的提示，而不是只丢一句「没有匹配」。
 *
 * 只处理两类真实存在、且用户一定会撞上的情况：
 *
 * 1. 文本有多行 + 正则用了 ^ / $ + 没开 m
 *    —— 不开 m 时 ^ 只匹配整段开头、$ 只匹配整段结尾，N 行最多命中 1 处。
 *    这不是缺陷：Java 在同一条件下同样是 0（用 JDK 17 实测：三行邮箱 无 M -> 0，+M -> 2）。
 *    工具该做的是说清原因并给一键开 m，而不是擅自替用户改语义。
 *
 * 2. 文本只有一行、但**末尾带了换行**，正则用了 $
 *    —— 这里 Java 和 JS **真的不一样**：Java 的 $ 允许在末尾那个换行之前收尾，
 *    JS 不允许。实测 `^abc$` 对 "abc\n"：Java 命中 1 处，JS 0 处。
 *    测试区跑的是 JS，所以必须明说「这条在你的 Java 代码里能命中」，
 *    否则用户会以为正则写错了。
 *
 * 其余情况返回 null（不加噪音）。
 * @returns {null|{kind:string, title:string, detail:string, suggestFlag?:string, suggestLabel?:string}}
 */
function explainNoMatch(source, javaFlags, text, matchCount) {
  if (!source || !text) return null;
  if (matchCount > 0) return null;
  const flags = String(javaFlags || '');
  if (flags.indexOf('m') >= 0) return null; /* 开了 m，锚点已逐行，没命中就是真没命中 */
  if (flags.indexOf('x') >= 0) return null; /* 自由模式里空格/换行不算数，不猜 */

  const anchors = outsideAnchors(source);
  if (!anchors.caret && !anchors.dollar) return null;

  const hasFinalNewline = /\r?\n$/.test(text);
  const body = hasFinalNewline ? text.replace(/\r?\n$/, '') : text;
  const bodyLines = body.split(/\r?\n/).length;

  if (bodyLines > 1) {
    return {
      kind: 'multiline-no-m',
      title: `这段文本有 ${bodyLines} 行，但没勾 m`,
      detail:
        '不开 m 时，^ 只匹配整段文本的开头、$ 只匹配整段结尾 —— ' +
        `${bodyLines} 行里最多只能命中 1 处（这也是 Java 的行为，不是工具算错）。` +
        '勾上 m（多行模式）就是逐行匹配。',
      suggestFlag: 'm',
      suggestLabel: '勾上 m 再试'
    };
  }

  if (hasFinalNewline && anchors.dollar) {
    return {
      kind: 'trailing-newline',
      title: '文本末尾多了个换行，而正则用了 $',
      detail:
        '这里 Java 和 JS 不一样：Java 的 $ 允许在末尾那个换行之前收尾（实测能命中），' +
        'JS 的 $ 必须贴在最后一个字符之后。测试区跑的是 JS 引擎，所以显示 0 处，' +
        '但这条正则在你的 Java 代码里是能匹配的。想让两边都一致，就勾上 m。',
      suggestFlag: 'm',
      suggestLabel: '勾上 m 再试'
    };
  }

  return null;
}

module.exports = {
  DIALECTS,
  DEFAULT_DIALECT,
  FLAG_TABLE,
  ESCAPE_OUTSIDE,
  ESCAPE_INSIDE,
  checkSyntax,
  explain,
  toJsRun,
  runOnText,
  explainNoMatch,
  captureSnippets,
  flagList,
  locate,
  casualSentence
};
