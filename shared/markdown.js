'use strict';

/**
 * 最小 markdown 解析器 —— 纯函数、零依赖、前端可 import、node 可直接单测。
 *
 * ============================================================
 * 为什么要自己写这一版（别急着换回 marked）
 * ============================================================
 * 原来三个页面（知识库 / 测试笔记 / 记录详情）的链路是：
 *   marked 生成 HTML 字符串 → DOMPurify 消毒 → dangerouslySetInnerHTML。
 * 这两个包压进 dist/app.js 一共 80,179 字节（marked 48,129 + DOMPurify 32,050），
 * 而它们只服务「把一段 markdown 画出来」这一件事。
 *
 * 换成「先解析成树 → 直接渲染成 React 元素」之后：
 *   · 两个依赖可以从包里彻底消失（体积预算见 scripts/test-bundle.cjs）；
 *   · **全程不产出 HTML 字符串**，React 只把字符串当文本节点插入，
 *     `<script>alert(1)</script>` 会原样显示成字符、`javascript:` 链接不会变成 `<a>` ——
 *     「谁忘了消毒」这个漏口从链路里消失了，DOMPurify 也就不再需要；
 *   · 结果是一棵能断言的树，node 里就能测，不用起浏览器对 innerHTML。
 *
 * ============================================================
 * 三条口径（改之前先看这三条）
 * ============================================================
 * 1. **只支持三个页面真在用的语法**（清单见 SUPPORTED），
 *    其余（脚注、任务列表复选框、数学公式、内嵌 HTML）一律**当普通文本原样保留**。
 *    降级成文字看得见，静默吞掉看不见 ——「看着渲染成功了其实丢了一段」是最坏的。
 * 2. **链接协议白名单**：只有 http / https / mailto 会变成链接，
 *    javascript: / data: / vbscript: / 相对路径一律原样渲染成纯文字（不生成 <a>）。
 *    这是 DOMPurify 走掉之后唯一还在管 href 的地方，别削弱它。
 * 3. **纯函数**：不 require 任何东西、不改入参、同输入同输出；
 *    空串 / null / 数字 / 未闭合的 `**` / 未闭合的代码围栏都不许抛、不许吞内容。
 *
 * ============================================================
 * 返回结构（src/components/Markdown.tsx 按这个渲染）
 * ============================================================
 *   parseMarkdown(text) → { blocks: Block[] }
 *
 *   Block:
 *     { type:'heading', level:1..6, children:Inline[] }
 *     { type:'paragraph', children:Inline[] }
 *     { type:'list', ordered, start, items:[{ inlines:Inline[], children:Block[] }] }
 *     { type:'table', align:(null|'left'|'center'|'right')[], header:Inline[][], rows:Inline[][] }
 *     { type:'code', lang:string, code:string }
 *     { type:'blockquote', children:Block[] }
 *     { type:'hr' }
 *   Inline:
 *     { type:'text', value:string } / { type:'br' } / { type:'code', value:string }
 *     { type:'strong'|'em'|'del', children:Inline[] }
 *     { type:'link', href:string, children:Inline[] }
 *
 * 注：breaks 口径沿用原来的 `marked.setOptions({ breaks: true })` ——
 *     段落里的单个换行渲染成 <br>（Typora 里写笔记的习惯是一行一句，不换就要粘成一片）。
 */

/** 支持的语法（渲染器与测试都对着这份清单走） */
const SUPPORTED = [
  'atx-heading',
  'paragraph',
  'list',
  'table',
  'fenced-code',
  'inline-code',
  'strong',
  'em',
  'del',
  'link',
  'blockquote',
  'hr',
  'soft-break'
];

/**
 * 认得但**故意不支持**的语法：一律当普通文本原样保留。
 * 写在这里是为了让测试能逐条断言「它真的原样出现了」，而不是靠人记。
 */
const UNSUPPORTED = ['footnote', 'task-list', 'math', 'inline-html', 'image'];

/** 链接协议白名单：只有这三个会生成 <a> */
const SAFE_PROTOCOLS = ['http', 'https', 'mailto'];

/* ============================================================
 * 块级语法正则
 * ============================================================ */

/** 围栏代码块：``` 或 ~~~，信息串只取第一个词当语言 */
const RE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*$/;
/** ATX 标题：# ~ ######，必须带空格（`#tag` 不是标题） */
const RE_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
/** 分隔线：--- / *** / ___，允许中间夹空格 */
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** 引用：> 开头 */
const RE_QUOTE = /^ {0,3}>[ \t]?(.*)$/;
/** 列表项：- * + 或 1. 1) */
const RE_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
/** 表格分隔行：|---|:---:|---:| */
const RE_DELIM_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/** 行内链接：[文字](url)，url 不含空白和圆括号（够用，也不给解析器留坑） */
const RE_LINK = /^\[([^\]\n]*)\]\(([^()\s]*)(?:[ \t]+"[^"\n]*")?\)/;

/** 行首缩进（只认半角空格；Tab 缩进按 0 处理 —— 三个页面里没有 Tab 缩进的内容） */
function indentOf(line) {
  let n = 0;
  while (n < line.length && line.charAt(n) === ' ') n += 1;
  return n;
}

/** 这一行是不是「块级起点」—— 段落遇到它就得断 */
function startsBlock(lines, i) {
  const line = lines[i];
  if (line === undefined) return false;
  return (
    RE_FENCE.test(line) ||
    RE_HEADING.test(line) ||
    RE_HR.test(line) ||
    RE_QUOTE.test(line) ||
    RE_ITEM.test(line) ||
    isTableStart(lines, i)
  );
}

/** 表格的分隔行必须和表头列数一致，否则 `a | b` 后面跟一行 `---` 只是普通段落 */
function isTableStart(lines, i) {
  const line = lines[i];
  if (!line || line.indexOf('|') < 0) return false;
  const next = lines[i + 1];
  if (!next || next.indexOf('-') < 0) return false;
  if (!RE_DELIM_ROW.test(next)) return false;
  return splitRow(next).length === splitRow(line).length;
}

/** 表格行切格：认 `\|` 转义，首尾的外框竖线不算一格 */
function splitRow(line) {
  let s = String(line).trim();
  if (s.charAt(0) === '|') s = s.slice(1);
  if (s.length > 0 && s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
  const cells = [];
  let buf = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charAt(i);
    if (c === '\\' && s.charAt(i + 1) === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (c === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += c;
  }
  cells.push(buf.trim());
  return cells;
}

/** 分隔行的一格 → 对齐方式 */
function alignOf(cell) {
  const c = String(cell).trim();
  const left = c.charAt(0) === ':';
  const right = c.charAt(c.length - 1) === ':';
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

/** 去掉每行公共缩进（列表项续行 / 引用内部递归解析前用） */
function dedent(lines) {
  let min = Infinity;
  for (const line of lines) {
    if (line.trim()) min = Math.min(min, indentOf(line));
  }
  if (!isFinite(min) || min <= 0) return lines.slice();
  return lines.map((line) => (line.trim() ? line.slice(min) : ''));
}

/* ============================================================
 * 行内语法
 * ============================================================ */

/**
 * 链接协议的放行判断。
 *
 * 严格到「只有匹配到这三个 scheme 才放行」，不做「排除了黑名单就放行」：
 * 黑名单永远漏（javascript / JAVASCRIPT / javascript&#58; / java\tscript: / data:image/svg+xml …），
 * 白名单只漏「用户真想要的怪链接」，那是可见的功能缺失；黑名单漏一个就是 XSS。
 */
function isSafeUrl(url) {
  const raw = url === null || url === undefined ? '' : String(url);
  const trimmed = raw.replace(/^[\s\u0000-\u001f]+/, '').replace(/[\s\u0000-\u001f]+$/, '');
  if (!trimmed) return false;
  // 中间夹着控制字符 / 换行的（`java\nscript:`）连 scheme 都不成立，直接拒
  if (/[\u0000-\u001f]/.test(trimmed)) return false;
  const m = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(trimmed);
  if (!m) return false;
  return SAFE_PROTOCOLS.indexOf(m[1].toLowerCase()) >= 0;
}

/** 行内代码的定界空格：`` ` x ` `` 的内容是 x（GFM 口径） */
function trimSpan(raw) {
  const s = String(raw);
  if (s.length > 1 && s.charAt(0) === ' ' && s.charAt(s.length - 1) === ' ' && s.trim()) {
    return s.slice(1, -1);
  }
  return s;
}

function isWordChar(ch) {
  return !!ch && /[0-9A-Za-z\u4e00-\u9fa5]/.test(ch);
}

/**
 * 行内解析：text / code / strong / em / del / link / br。
 *
 * 参数 depth 是递归深度的闸门：`**` 套 `**` 这种畸形输入（比如几百个星号）不拦就会把栈打穿。
 * 超过 6 层之后一律降级成纯文本 —— 丢的是「更粗的强调」，没丢内容。
 */
function parseInline(src, depth) {
  const out = [];
  if (typeof src !== 'string' || !src) return out;
  const level = typeof depth === 'number' ? depth : 0;
  let text = '';
  let i = 0;

  const flush = () => {
    if (text) {
      out.push({ type: 'text', value: text });
      text = '';
    }
  };
  const recurse = (inner) =>
    level < 6 ? parseInline(inner, level + 1) : [{ type: 'text', value: inner }];

  while (i < src.length) {
    const c = src.charAt(i);

    // 反斜杠转义：\* 之类按字面字符走，别再被当成强调标记
    if (c === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src.charAt(i + 1))) {
      text += src.charAt(i + 1);
      i += 2;
      continue;
    }

    // 软换行：breaks=true 口径，段落内单换行就是 <br>
    if (c === '\n') {
      flush();
      out.push({ type: 'br' });
      i += 1;
      continue;
    }

    // 行内代码：找等长反引号串。超过 8 个反引号不认（避免畸形输入把扫描变成 O(n²)）
    if (c === '`') {
      let n = 1;
      while (n <= 8 && src.charAt(i + n) === '`') n += 1;
      if (n <= 8) {
        const fence = new Array(n + 1).join('`');
        const close = src.indexOf(fence, i + n);
        if (close > 0) {
          flush();
          out.push({ type: 'code', value: trimSpan(src.slice(i + n, close)) });
          i = close + n;
          continue;
        }
      }
      text += c;
      i += 1;
      continue;
    }

    // 图片：故意不支持 —— 整段（含 `![`）原样当文字，绝不半渲染成链接
    if (c === '!' && src.charAt(i + 1) === '[') {
      const img = RE_LINK.exec(src.slice(i + 1));
      if (img) {
        text += '!' + img[0];
        i += 1 + img[0].length;
        continue;
      }
    }

    // 链接
    if (c === '[') {
      const m = RE_LINK.exec(src.slice(i));
      if (m) {
        if (isSafeUrl(m[2])) {
          flush();
          out.push({ type: 'link', href: m[2].trim(), children: recurse(m[1]) });
        } else {
          // 不安全协议 / 相对路径：原样文字，绝不生成 <a>
          text += m[0];
        }
        i += m[0].length;
        continue;
      }
      text += c;
      i += 1;
      continue;
    }

    // 粗体
    const two = src.slice(i, i + 2);
    if (two === '**' || two === '__') {
      const end = src.indexOf(two, i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: 'strong', children: recurse(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    // 删除线
    if (two === '~~') {
      const end = src.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: 'del', children: recurse(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    // 斜体：`_` 只在词首才当标记，否则 snake_case 会被吃成斜体
    if (c === '*' || (c === '_' && !isWordChar(src.charAt(i - 1)))) {
      const end = src.indexOf(c, i + 1);
      if (end > i + 1 && src.charAt(end - 1) !== ' ') {
        flush();
        out.push({ type: 'em', children: recurse(src.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }

    text += c;
    i += 1;
  }

  flush();
  // 段首 / 段尾的软换行没有意义（最后一个 \n 会多画一个空行）
  while (out.length && out[0].type === 'br') out.shift();
  while (out.length && out[out.length - 1].type === 'br') out.pop();
  return out;
}

/* ============================================================
 * 块级解析
 * ============================================================ */

/** 围栏的收尾：同一字符、长度不短于开头，且整行没有别的内容 */
function isFenceClose(line, ch, len) {
  const t = String(line).trim();
  if (t.length < len) return false;
  for (let i = 0; i < t.length; i += 1) {
    if (t.charAt(i) !== ch) return false;
  }
  return true;
}

/** 读一个围栏代码块；未闭合时把剩下的行全收下（marked 也这样，不许丢内容） */
function readFence(lines, i, m) {
  const fence = m[1];
  const ch = fence.charAt(0);
  const lang = m[2] || '';
  const body = [];
  let j = i + 1;
  while (j < lines.length) {
    if (isFenceClose(lines[j], ch, fence.length)) {
      j += 1;
      break;
    }
    body.push(lines[j]);
    j += 1;
  }
  return { block: { type: 'code', lang, code: body.join('\n') }, next: j };
}

/** 读引用块：连续的 > 行，内部再当块级语法解析（引用里能有列表 / 代码） */
function readQuote(lines, i, depth) {
  const inner = [];
  let j = i;
  while (j < lines.length) {
    const m = RE_QUOTE.exec(lines[j]);
    if (m) {
      inner.push(m[1]);
      j += 1;
      continue;
    }
    // 引用中间的空行（后面还接着 > 的）算引用内部空行
    if (!lines[j].trim() && j + 1 < lines.length && RE_QUOTE.test(lines[j + 1])) {
      inner.push('');
      j += 1;
      continue;
    }
    break;
  }
  return { block: { type: 'blockquote', children: parseBlocks(inner, depth + 1) }, next: j };
}

/** 读表格：表头一行 + 分隔行 + 若干数据行 */
function readTable(lines, i) {
  const head = splitRow(lines[i]);
  const align = splitRow(lines[i + 1]).map(alignOf);
  const rows = [];
  let j = i + 2;
  while (j < lines.length && lines[j].trim() && lines[j].indexOf('|') >= 0) {
    const cells = splitRow(lines[j]);
    const row = [];
    // 列数一律按表头对齐：少的补空、多的截掉，别让 td 数量飘
    for (let k = 0; k < head.length; k += 1) row.push(parseInline(cells[k] || '', 0));
    rows.push(row);
    j += 1;
  }
  return {
    block: { type: 'table', align, header: head.map((c) => parseInline(c, 0)), rows },
    next: j
  };
}

/**
 * 读列表（含一层嵌套；递归实现，深层也照样能解）。
 *
 * 一个列表项拆成两块：
 *   inlines  —— 首行（以及嵌套列表之前的续行），按行内语法解析；
 *   children —— 缩进更深的那些行，递归当成块级内容（就是「嵌套列表」的落点）。
 */
function readList(lines, i, depth) {
  const first = RE_ITEM.exec(lines[i]);
  const ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) || 1 : 1;
  const indent = first[1].length;
  const items = [];
  let j = i;

  while (j < lines.length) {
    const m = RE_ITEM.exec(lines[j]);
    if (!m) break;
    if (m[1].length !== indent) break;
    if (/\d/.test(m[2]) !== ordered) break; // 有序/无序混排：换一种列表就另起一个块

    const body = [m[4]];
    j += 1;
    while (j < lines.length) {
      const line = lines[j];
      if (!line.trim()) {
        const next = lines[j + 1];
        if (next === undefined) {
          j += 1;
          break;
        }
        const nextItem = RE_ITEM.exec(next);
        if ((nextItem && nextItem[1].length === indent) || indentOf(next) <= indent) break;
        body.push('');
        j += 1;
        continue;
      }
      const nextItem = RE_ITEM.exec(line);
      if (nextItem && nextItem[1].length === indent) break;
      if (indentOf(line) <= indent) break;
      body.push(line);
      j += 1;
    }

    const head = [];
    const rest = [];
    for (const line of body) {
      if (!rest.length && !(RE_ITEM.test(line) && indentOf(line) > indent)) head.push(line);
      else rest.push(line);
    }

    items.push({
      // 续行自带缩进，逐行 trim 才不会在 li 里凭空多出一截空格
      inlines: parseInline(head.map((l) => l.trim()).join('\n').trim(), 0),
      children: rest.length && depth < 8 ? parseBlocks(dedent(rest), depth + 1) : []
    });
  }

  return { block: { type: 'list', ordered, start, items }, next: j };
}

/** 块级主循环。depth 是递归闸门：引用套引用套列表……到第 8 层就一律当段落，不许把栈打穿 */
function parseBlocks(lines, depth) {
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (depth < 8) {
      const fence = RE_FENCE.exec(line);
      if (fence) {
        const r = readFence(lines, i, fence);
        blocks.push(r.block);
        i = r.next;
        continue;
      }

      const heading = RE_HEADING.exec(line);
      if (heading) {
        const level = heading[1].length;
        const raw = (heading[2] || '')
          .replace(/[ \t]+#+[ \t]*$/, '')
          .trim();
        blocks.push({ type: 'heading', level, children: parseInline(raw, 0) });
        i += 1;
        continue;
      }

      if (RE_HR.test(line)) {
        blocks.push({ type: 'hr' });
        i += 1;
        continue;
      }

      if (RE_QUOTE.test(line)) {
        const r = readQuote(lines, i, depth);
        blocks.push(r.block);
        i = r.next;
        continue;
      }

      if (isTableStart(lines, i)) {
        const r = readTable(lines, i);
        blocks.push(r.block);
        i = r.next;
        continue;
      }

      if (RE_ITEM.test(line)) {
        const r = readList(lines, i, depth);
        blocks.push(r.block);
        i = r.next;
        continue;
      }
    }

    // 段落：一直到空行或下一个块级起点
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !(depth < 8 && startsBlock(lines, i))) {
      buf.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', children: parseInline(buf.join('\n').trim(), 0) });
  }

  return blocks;
}

/**
 * 主入口。空串 / null / 数字 / 畸形标记都不抛：
 * 唯一可能抛的是解析器自己的 bug，那时退回「整段当一段文字」——
 * 顶多难看，但一个字都不丢。
 */
function parseMarkdown(text) {
  const src = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  const normalized = src.replace(/\r\n?/g, '\n');
  try {
    return { blocks: parseBlocks(normalized.split('\n'), 0) };
  } catch (e) {
    return { blocks: [{ type: 'paragraph', children: [{ type: 'text', value: src }] }] };
  }
}

module.exports = { parseMarkdown, parseInline, isSafeUrl, SUPPORTED, UNSUPPORTED, SAFE_PROTOCOLS };
