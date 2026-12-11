'use strict';
/**
 * aiPrompts.js —— 「让模型解释一下这次失败」的提示词模板（纯函数、零依赖、可单测）。
 *
 * ============================================================
 * 这个文件为什么单独存在
 * ============================================================
 * 提示词和「往外发什么」必须解耦（规划 §4 阶段 2）：
 *   · 这里**只负责把传进来的 content 排成 messages**，一个字节的脱敏都不做；
 *   · 脱敏是调用方的事（electron/ipc/ipc-ai.js → shared/shareForModel.js 的 forRecord）。
 *
 * 这么分是为了能被单测钉死一件事：**提示词原文里搜不到任何原始主机名 / 密码**。
 * 如果这里自己也做点「顺手抹一下」，那条断言就变成了「两个模块都正常才绿」，
 * 一旦谁改了打码规则，红的是这个文件，排查方向全错。
 *
 * 另一个约束：本文件不许 require 任何东西（前端也可能直接 import），
 * 也不许有 io / 网络 / electron —— 提示词是纯字符串拼接。
 *
 * ============================================================
 * 三段结构为什么写死在代码里
 * ============================================================
 * 规划要求输出「可能原因 / 下一步查什么 / 我不确定的地方」，并在提示词里
 * **明令禁止结论式判定**（「就是后端没返回」这种它没资格说）。
 * 三段的段名同时是解析锚点（parseExplainReply），改段名 = 改解析，两边必须一起改，
 * 所以段名只在这里写一次，模板和解析器都从 SECTION_TITLES 取。
 */

/** 三段的段名（模板与解析器共用的唯一事实源） */
const SECTION_TITLES = {
  causes: '可能原因',
  next: '下一步查什么',
  unsure: '我不确定的地方'
};

/** 解析失败时的标记（界面看到这行就知道「模型说了，但不是三段」，别把它当结论读） */
const RAW_FALLBACK_MARK = '（没能解析成三段，下面是原文）';

/** 单条要点 / 单个字段的长度上限：防止一次回复把界面撑爆，也防止有人把整份日志抄回来 */
const ITEM_MAX_CHARS = 500;
const ITEM_MAX_COUNT = 20;

/** 记录正文（JSON）的长度上限：能少发就少发，超出部分截断并写明 */
const DATA_MAX_CHARS = 8000;

/* ============================================================
 * 1. 提示词
 * ============================================================ */

/**
 * 关键词匹配表：段名之外再认几种常见说法（模型不一定用一模一样的词）。
 * 顺序敏感 —— 先认「不确定」，再认「下一步」，最后才认「原因」，
 * 否则「不确定原因」这种句子会被判成「可能原因」段。
 */
const HEADING_MATCHERS = [
  { key: 'unsure', re: /不确定|拿不准|存疑|没把握/ },
  { key: 'next', re: /下一步|查什么|怎么查|排查|验证/ },
  { key: 'causes', re: /可能原因|原因|可能的问题|失败原因|猜测/ }
];

const SYSTEM_PROMPT = [
  '你是一名测试工程师的助手，只看得到下面这一条「已经脱敏」的测试记录。',
  '你的任务是帮人判断「这次为什么失败」，而不是替人下结论。',
  '',
  '输出格式（必须严格照做，不要任何开场白、寒暄、总结、结尾祝福）：',
  '正好三段，段的顺序和标题一字不差：',
  '## ' + SECTION_TITLES.causes,
  '## ' + SECTION_TITLES.next,
  '## ' + SECTION_TITLES.unsure,
  '每一段的内容都必须是一行一条的列表，每行以 "- " 开头（短横线 + 一个半角空格）。',
  '每段 1~5 条；某一段确实没有内容时，写一行 "- 没有"（不许整段省略，三段的标题都必须出现）。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许下结论式判定。不许写「就是后端没返回」「肯定是环境问题」「一定是网络抖动」这类断言。',
  '   只许写「可能是……」并紧跟一句「怎么验证它」。把判定权留给看这段话的人。',
  '2. 不许复述代码、不许抄袭记录原文。引用只到字段名和取值级别，不要贴整段 JSON、堆栈、日志。',
  '3. 不许编造记录里没有的信息。没给你的字段、没出现的报文、你猜的时间线，都不许当事实写出来。',
  '   涉及「记录里没写」的内容，放进第三段并明说「记录里没有」。',
  '4. 拿不准、缺信息、有多个互斥解释的，一律写进第三段（' + SECTION_TITLES.unsure + '），不要塞进第一段充数。',
  '5. 记录里的值都经过脱敏，`***` 是「原来有个值但被抹掉了」，`host-1` 这类是化名后的主机。',
  '   不要猜 `***` 原文是什么，也不要因为看到 `***` 就说「数据缺失、无法分析」——照常分析结构。',
  '',
  '语言：中文。语气：同事之间说话，短句，别写论文。'
].join('\n');

/** 用这个把任意值排成一段可读文本（对象/数组走 JSON，其余走 String） */
function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2);
    } catch (e) {
      return '';
    }
  }
  return String(value);
}

/** 截断 + 标一句「被截断了」，别让模型以为记录本来就这么短 */
function clip(text, max) {
  const s = String(text === undefined || text === null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + '\n…（后面还有 ' + (s.length - max) + ' 个字符，已截断）';
}

/**
 * 组装 messages。
 *
 * @param {object} input
 *   { collection, title, kind, result, assertion:{ expected, actual }, data }
 *   **data 必须是调用方已经脱敏过的**（本函数不做任何脱敏，也不检查）。
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildExplainMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const assertion = src.assertion && typeof src.assertion === 'object' ? src.assertion : {};

  const lines = [];
  lines.push('下面是一条失败的测试记录（已脱敏），请按系统消息里的三段格式解释。');
  lines.push('');
  lines.push('所属集合：' + (textOf(src.collection) || '（未提供）'));
  lines.push('记录标题：' + (textOf(src.title) || '（未提供）'));
  lines.push('记录类型：' + (textOf(src.kind) || '（未提供）'));
  lines.push('执行结果：' + (textOf(src.result) || '（未提供）'));
  lines.push('');
  lines.push('断言（预期 vs 实际）：');
  lines.push('- 预期：' + (textOf(assertion.expected) || '（记录里没有写预期值）'));
  lines.push('- 实际：' + (textOf(assertion.actual) || '（记录里没有写实际值）'));
  lines.push('');
  lines.push('记录正文（已脱敏的 JSON）：');
  lines.push(clip(textOf(src.data) || '{}', DATA_MAX_CHARS));

  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/* ============================================================
 * 2. 回复解析
 * ============================================================
 * 模型不一定听话：可能带 markdown 标题、可能用 1. 2. 3. 编号、
 * 可能漏掉第三段、可能整段都是废话。**任何一种都不许抛**，
 * 实在认不出来就把原文塞进 unsure 并给标记 —— 界面宁可显示原文，
 * 也不能因为解析失败把用户辛苦等到的那次请求结果丢掉。
 */

/** 行首的列表标记：`- ` / `* ` / `• ` / `1. ` / `1、` / `1)` */
const BULLET_RE = /^\s*(?:[-*•·+]|\d{1,2}\s*[.)、）])\s+/;
/** 明确是 markdown 列表符号（这类行一定当内容，不当段标题） */
const DASH_BULLET_RE = /^\s*[-*•·+]\s+/;

/** 去掉 markdown 痕迹，拿来做段标题判断 */
function cleanHeading(line) {
  return String(line || '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/^\s*\d{1,2}\s*[.)、）]\s*/, '')
    .replace(/^[「【\[]\s*/, '')
    .replace(/\s*[」】\]]\s*$/, '')
    .replace(/[:：]\s*$/, '')
    .trim();
}

/** 这一行是不是某个段的标题；是就返回段 key，否则返回 '' */
function headingKeyOf(line) {
  if (DASH_BULLET_RE.test(line)) return ''; // `- 不确定是不是超时` 是内容，不是标题
  const text = cleanHeading(line);
  if (!text || text.length > 24) return ''; // 长句一律当内容
  for (const m of HEADING_MATCHERS) {
    if (m.re.test(text)) return m.key;
  }
  return '';
}

/** 一行内容 → 去掉列表标记 / 编号后的纯文本 */
function contentOf(line) {
  return String(line || '')
    .replace(BULLET_RE, '')
    .replace(/^\s*[-–—]\s*/, '')
    .trim();
}

/** 收进某个段（顺手做长度与条数上限，超了不再收） */
function pushItem(bucket, key, text) {
  const t = String(text || '').trim();
  if (!t) return;
  if (bucket[key].length >= ITEM_MAX_COUNT) return;
  bucket[key].push(t.length > ITEM_MAX_CHARS ? t.slice(0, ITEM_MAX_CHARS) + '…' : t);
}

/** 兜底：把原文按行塞进 unsure，前面加一行标记 */
function rawFallback(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  const lines = raw
    .split(/\r?\n/)
    .map((l) => cleanHeading(l) || l.trim())
    .filter(Boolean);
  return {
    causes: [],
    next: [],
    unsure: [RAW_FALLBACK_MARK].concat(lines)
  };
}

/**
 * 解析模型回复。
 *
 * @param {string} text 模型回的正文（可能带不带段标题、带 markdown、带编号）
 * @returns {{causes:string[], next:string[], unsure:string[]}}
 *   解析不到三段时：`unsure = ['（没能解析成三段，下面是原文）', ...原文行]`，causes / next 为空数组。
 *   **永不抛异常**（含非字符串入参）。
 */
function parseExplainReply(text) {
  try {
    if (typeof text !== 'string' || !text.trim()) return rawFallback(text);

    const bucket = { causes: [], next: [], unsure: [] };
    let current = '';
    let sawHeading = false;

    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line || !line.trim()) continue;

      const key = headingKeyOf(line);
      if (key) {
        current = key;
        sawHeading = true;
        continue;
      }

      const body = contentOf(line);
      if (!body) continue;

      // 标题之前的零散文字：多半是模型的开场白，直接丢掉（不进任何一段）
      if (!current) continue;
      pushItem(bucket, current, body);
    }

    const total = bucket.causes.length + bucket.next.length + bucket.unsure.length;
    if (!sawHeading || total === 0) return rawFallback(text);
    return bucket;
  } catch (e) {
    return rawFallback(text);
  }
}

module.exports = {
  SECTION_TITLES,
  SECTION_KEYS: ['causes', 'next', 'unsure'],
  RAW_FALLBACK_MARK,
  SYSTEM_PROMPT,
  buildExplainMessages,
  parseExplainReply
};
