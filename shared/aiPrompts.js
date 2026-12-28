'use strict';
/**
 * aiPrompts.js —— 「AI 建议」的提示词模板与回复解析（纯函数、零依赖、可单测）。
 *
 * 现在有四套，各管一个阶段（规划 §4）：
 *   · 阶段 2「失败原因解释」—— buildExplainMessages / parseExplainReply（三段文本）；
 *   · 阶段 3「断言建议」    —— buildAssertionMessages / parseAssertionReply（JSON 数组 → 候选断言）；
 *   · 阶段 5「压测报告解读」—— buildClusterNoteMessages / parseClusterNotes（每类一条注脚）；
 *   · 阶段 4「元素定位建议」—— buildLocatorMessages / parseLocatorReply（HTML 片段 → css / xpath 候选）。
 * 四套共用同一套「不做脱敏」的前提与同一套截断工具（clip / textOf），别的互不干扰。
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
 * 形状：{ collection, title, kind, result, assertion:{ expected, actual }, data }
 * **data 必须是调用方已经脱敏过的**（本函数不做任何脱敏，也不检查）。
 *
 * 为什么字段全标成可选：这些是「从记录里挑出来的几段文本」，缺哪个都得照常拼
 * （缺了就走「（未提供）」那支），调用方不该为了凑齐字段造空串。
 *
 * @param {{collection?: string, title?: string, kind?: string, result?: string,
 *          assertion?: {expected?: string, actual?: string}, data?: any}} [input]
 *        data 是「任意形状的记录正文 JSON」，这里只用 textOf 当文本截断，不读它的字段，所以是 any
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

/* ============================================================
 * 3. 阶段 3：断言建议（候选断言 → 积木）
 * ============================================================
 * 目标不是「让模型说点什么」，而是**给出来的每一条都能直接变成积木参数**。
 * 所以这一套的所有约束都指向同一件事：宁可少给，不许给一条落不了地的。
 *
 * 落不了地的定义（逐条对应下面的清洗规则）：
 *   · kind 不在这五个里 —— 界面没有对应的积木动作，勾了也没处放；
 *   · expect 空 —— 断言没有期望值，那就是一句废话；
 *   · json 的 path 不是 $ 开头 —— JSONPath 认不出来，生成出来就是编译不过的代码；
 *   · header 的 path（响应头名字）空 —— 不知道断言哪个头；
 *   · status / time 的 expect 不是数字 —— 模板里是 number 参数，塞字符串生成的就废了。
 *
 * 「能落地」这件事还多守一道：下面那张 ASSERTION_ACTION_BY_KIND 表把 kind
 * 钉在 shared/apiActions.js 的动作 id 上，assertionToBrick 只认这张表。
 * 模型再活泼也变不出第六种 kind，界面也不用自己再猜一遍映射。
 */

/**
 * 允许的断言种类 / 映射表 / 归一函数都住在 `shared/assertionBricks.js`。
 *
 * **为什么搬走**：界面只需要 `assertionToBrick` 这一件事，但这个文件是 CJS，
 * esbuild 摇不了树 —— 实测只 import 一个函数，就会把三套提示词全文（19,231 字节）
 * 拖进 `dist/app.js`。所以「界面要用的纯逻辑」单独住一个文件，本文件照样 re-export
 * 同一批名字，主进程和既有测试的 require 一行都不用改。
 */
const {
  ASSERTION_KINDS,
  ASSERTION_ACTION_BY_KIND,
  ASSERTION_REQUIRED_PARAMS,
  ASSERTION_CONFIDENCE,
  ASSERTION_MAX_COUNT,
  normKind,
  normConfidence,
  assertionToBrick
} = require('./assertionBricks.js');

/**
 * 「AI 建议应用所选」用的白名单 / 范围 —— 与 electron/jmx-writeback.js（写盘闸 2）共用同一份
 * shared/jmxEditRules.js。这里只用来清洗 JMX 审查回复里模型给的可选 edit；
 * 模型能改的字段必须恰好等于手动可改的字段。
 */
const {
  THREAD_VALUE_RULE,
  MAX_ASSERTION_LEN,
  isEditableField,
  containsMaskPlaceholder
} = require('./jmxEditRules.js');

/** reason 的长度上限：一句中文就够，别写小作文 */
const REASON_MAX_CHARS = 200;

/** 短文本截断：只加一个省略号（不写「后面还有 N 字符」，reason 是要直接显示给人看的） */
function shortText(value, max) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** 响应头的长度上限（错误页的响应头能有一屏） */
const HEADERS_MAX_CHARS = 2000;

const ASSERTION_SYSTEM_PROMPT = [
  '你是一名接口测试工程师的助手，只看得到下面这一条「已经脱敏」的真实响应。',
  '你的任务是：从这条响应里挑出几处值得被测住的点，给出能直接变成断言的候选项。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语、不要注释）：',
  '只输出一个 JSON 数组，数组每一项是一个对象，字段就是这五个：',
  '{"kind": "…", "path": "…", "expect": "…", "reason": "…", "confidence": "…"}',
  '',
  'kind 的允许值只有这五个，写别的这次回答就作废：',
  '- status          断言 HTTP 状态码。path 留空；expect 是三位状态码数字，如 200。',
  '- json            断言响应体里的某个字段。path 必须是 $ 开头的 JSONPath，如 $.data.orderNo；expect 是该字段应有的值。',
  '- body-contains   断言响应体原文里包含某段文本。path 留空；expect 是要包含的那段文本，如 success。',
  '- header          断言某个响应头。path 填响应头名字，如 Content-Type；expect 是它的值。',
  '- time            断言响应耗时上限。path 留空；expect 是毫秒上限数字（不是实际耗时），如 2000。',
  'path 只对 json 和 header 有意义，其余三种一律留空字符串。',
  '',
  'confidence 只能是 high / mid / low 三个词之一：',
  '- high  这条值在响应里出现过，而且看起来是接口契约的一部分（业务码、主键、状态枚举）',
  '- mid   大概率该固定，但值可能随环境或时间变（条数、分页大小、少量时间字段）',
  '- low   只值得「看一眼」的（长文本、随机 id、IP、游标）',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 最多 8 条，宁少不滥。落不了地的一条都不要给。',
  '2. 不许编字段。path 只能指向响应里真实出现过的字段，没出现的不要给。',
  '3. 不许给「每次都变」的值提断言（随机 id、uuid、时间戳、traceId、实际耗时），time 这一种除外。',
  '4. reason 用一句中文说清「为什么值得断言」，不许复述 path 和 expect 的值。',
  '5. 响应里的值都经过脱敏：`***` 是「原来有值但被抹掉了」，`host-1` 这类是化名后的主机。',
  '   不要对 `***` 提断言（那个值本来就不该被固定），也不要猜它的原文。',
  '6. 确实没什么值得断言的就给空数组 []，不许凑数。',
  '',
  '语言：中文。'
].join('\n');

/**
 * 组装断言建议的 messages。
 *
 * 形状：{ collection, title, method, url, status, headers, responseBody, data, ms, source }
 * **里面每个字段都必须是调用方已经脱敏过的**（本函数不做任何脱敏，理由同文件头）。
 * `responseBody` 为空时才用 `data` 顶上（调用方一般两个都给：前者是提纯的响应，后者是整条记录）；
 * `ms` 是这次响应的实测耗时，只当参考（让模型别把上限压到 200ms 这种必炸的值）；
 * `source === 'schema'` 时说明「这条记录只有响应 Schema，没有真实样例」，让模型别把示例值当实测值。
 *
 * @param {{collection?: string, title?: string, method?: string, url?: string,
 *          status?: string|number, headers?: any, responseBody?: any, data?: any,
 *          ms?: string|number, source?: string}} [input]
 *        headers / responseBody / data 是「响应头 / 响应体 / 整条记录」的任意 JSON，
 *        这里只当文本截断，不读内部字段，所以是 any
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildAssertionMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const fromSchema = textOf(src.source) === 'schema';

  const bodyText = textOf(src.responseBody) || textOf(src.data) || '{}';

  const lines = [];
  lines.push('下面是一条真实接口响应（已脱敏）。请按系统消息里的格式，给出值得断言的候选项 JSON 数组。');
  lines.push('');
  lines.push('所属集合：' + (textOf(src.collection) || '（未提供）'));
  lines.push('记录标题：' + (textOf(src.title) || '（未提供）'));
  lines.push('请求方法：' + (textOf(src.method) || '（未提供）'));
  lines.push('请求地址：' + (textOf(src.url) || '（未提供）'));
  lines.push('HTTP 状态码：' + (textOf(src.status) || '（记录里没有写状态码）'));
  lines.push('响应耗时：' + (textOf(src.ms) ? textOf(src.ms) + 'ms（上一次的实测值，只作参考，不是断言值）' : '（记录里没有写）'));
  lines.push('');
  lines.push('响应头（已脱敏）：');
  lines.push(clip(textOf(src.headers) || '（记录里没有响应头）', HEADERS_MAX_CHARS));
  lines.push('');
  lines.push(
    fromSchema
      ? '响应 Schema（这条记录只有响应结构，没有真实响应样例：字段路径以它为准，示例值不能当实测值）'
      : '响应体（已脱敏）：'
  );
  lines.push(clip(bodyText, DATA_MAX_CHARS));

  return [
    { role: 'system', content: ASSERTION_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/* ============================================================
 * 4. 断言建议的回复解析与清洗
 * ============================================================
 * 模型在这里比「解释失败」更容易乱来：它会加解释文字、会用代码围栏、
 * 会自己发明 kind、会给一个没有期望值的断言。所以这一层的分工是：
 *   解析器只管「把 JSON 抠出来」；
 *   清洗只管「把抠出来的每一条判一遍能不能落地」；
 *   两件事失败都**不抛**，一律回 `candidates: []` + 一条说得清原因的 warning。
 */

/** kind 归一：大小写、空格、下划线都容忍（`Body_Contains` → `body-contains`） */
/* normKind / normConfidence 现在由 shared/assertionBricks.js 提供（见文件上方 require）。 */

/**
 * 期望值 → 积木里的参数值。
 *
 * **这里刻意什么都不做**：`assert-json` 的 `value` 是 `literal: true`，
 * 生成器（shared/apiFlowGen.js 的 javaLiteralFromText / pyLiteralFromText）已经把
 * 「0 → 0、ok → "ok"」这件事做对了；这一层再提前加一遍引号，就变成两份互相打架的实现。
 * 所以候选的 `expect` 保持「表单里手填的那个原文」，加引号交给生成器。
 * （单测里有一步「候选 → 积木 → 真生成器 → 代码」的往返，专门钉这件事。）
 */

/**
 * 把回复里的 JSON 抠出来。三种常见形状都认：
 *   ① markdown 代码围栏（```json … ``` / ``` … ```）；
 *   ② 前后有解释文字的裸 JSON（取第一个 [ 到最后一个 ]）；
 *   ③ 裸数组 / 裸对象（同上，没有围栏也走这条路）。
 * 抠不出来返回空串（调用方据此判「不是 JSON」）。
 */
function extractJsonText(text) {
  const s = String(text === undefined || text === null ? '' : text);
  const fence = /```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/.exec(s);
  if (fence && fence[1] && fence[1].trim()) return fence[1].trim();

  /*
   * v1.6.0：对象里带数组（{"yaml":[…],"testng":[…]}）时不能再一律先找 '[' 再找 '{' ——
   * 那样会把内层数组从中间切出来，外层对象丢了、JSON.parse 直接报错。
   * 现在两个候选都取出来，按出现顺序先试能 parse 的那个；都 parse 不了就回先出现的那个（让报错信息照旧）。
   */
  const arrStart = s.indexOf('[');
  const arrEnd = s.lastIndexOf(']');
  const arrCand = arrStart >= 0 && arrEnd > arrStart ? s.slice(arrStart, arrEnd + 1) : '';
  const objStart = s.indexOf('{');
  const objEnd = s.lastIndexOf('}');
  const objCand = objStart >= 0 && objEnd > objStart ? s.slice(objStart, objEnd + 1) : '';
  const cands = [];
  if (arrCand && objCand) {
    if (objStart < arrStart) cands.push(objCand, arrCand);
    else cands.push(arrCand, objCand);
  } else {
    if (arrCand) cands.push(arrCand);
    if (objCand) cands.push(objCand);
  }
  for (const cand of cands) {
    try {
      JSON.parse(cand);
      return cand;
    } catch (e) {
      /* 试下一个候选 */
    }
  }
  return cands.length ? cands[0] : '';
}

/** 从解析结果里挑出候选数组（裸数组 / {candidates|assertions|items:[…]} 都认） */
function pickCandidateList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['candidates', 'assertions', 'suggestions', 'items']) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
  }
  return null;
}

/**
 * 单条清洗。能落地就返回规整后的候选对象，落不了地返回 null 并往 warnings 里记一条原因。
 * 返回对象的字段顺序就是约定顺序：kind / path / expect / reason / confidence。
 */
function cleanCandidate(raw, index, warnings) {
  const tag = '第 ' + index + ' 条';

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(tag + '不是一个对象（期望 {"kind","path","expect","reason","confidence"}），已丢掉');
    return null;
  }

  const kind = normKind(raw.kind);
  if (ASSERTION_KINDS.indexOf(kind) < 0) {
    const shown = clip(String(raw.kind === undefined || raw.kind === null ? '（空）' : raw.kind).trim(), 20);
    warnings.push(tag + '的 kind「' + shown + '」不在允许的五个里（status / json / body-contains / header / time），已丢掉');
    return null;
  }

  const rawExpect = raw.expect === undefined || raw.expect === null ? '' : raw.expect;
  const expect = typeof rawExpect === 'string' ? rawExpect.trim() : rawExpect;
  if (expect === '' || (typeof expect === 'object' && !Array.isArray(expect))) {
    warnings.push(tag + '（' + kind + '）没有给 expect（期望值），已丢掉');
    return null;
  }

  const reason = shortText(raw.reason, REASON_MAX_CHARS);
  const confidence = normConfidence(raw.confidence === undefined ? raw.conf : raw.confidence);

  if (kind === 'json') {
    const path = String(raw.path === undefined || raw.path === null ? '' : raw.path).trim();
    if (!path) {
      warnings.push(tag + '（json）没给字段路径 path，已丢掉');
      return null;
    }
    if (path.charAt(0) !== '$') {
      warnings.push(tag + '（json）的 path「' + clip(path, 40) + '」没以 $ 开头（JSONPath 不认），已丢掉');
      return null;
    }
    return { kind, path, expect: String(expect), reason, confidence };
  }

  if (kind === 'header') {
    const name = String(raw.path === undefined || raw.path === null ? '' : raw.path).trim();
    if (!name) {
      warnings.push(tag + '（header）没给响应头名字（约定放在 path 里），已丢掉');
      return null;
    }
    return { kind, path: name, expect: String(expect), reason, confidence };
  }

  if (kind === 'status') {
    const text = String(expect).trim();
    if (!/^\d{3}$/.test(text)) {
      warnings.push(tag + '（status）的 expect「' + clip(text, 20) + '」不是三位状态码数字，已丢掉');
      return null;
    }
    return { kind, path: '', expect: text, reason, confidence };
  }

  if (kind === 'time') {
    const num = Number(expect);
    if (!isFinite(num) || num <= 0) {
      warnings.push(tag + '（time）的 expect「' + clip(String(expect), 20) + '」不是正的毫秒数，已丢掉');
      return null;
    }
    return { kind, path: '', expect: String(Math.round(num)), reason, confidence };
  }

  /* body-contains：path 没有意义，一律清空 */
  return { kind, path: '', expect: String(expect), reason, confidence };
}

/**
 * 解析模型回复 → 候选断言。
 *
 * @param {string} text 模型回的正文（可能带围栏、带解释文字、可能是空的）
 * @returns {{candidates:Array<{kind:string,path:string,expect:string,reason:string,confidence:string}>, warnings:string[]}}
 *   解析不出来 / 一条都没通过清洗时 `candidates` 是空数组，`warnings` 里写明原因。
 *   **永不抛异常**（含非字符串入参）。
 */
function parseAssertionReply(text) {
  const candidates = [];
  const warnings = [];

  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有候选断言');
      return { candidates, warnings };
    }

    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON 数组（模型写的是散文或列表，不是约定的格式），这次没有候选断言');
      return { candidates, warnings };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有候选断言');
      return { candidates, warnings };
    }

    const list = pickCandidateList(parsed);
    if (!list) {
      warnings.push('回复是 JSON，但里面没有数组（期望一个数组，每项是一条断言候选）');
      return { candidates, warnings };
    }
    if (!list.length) {
      warnings.push('模型给的是空数组：这条响应它没有想断言的点');
      return { candidates, warnings };
    }

    for (let i = 0; i < list.length; i += 1) {
      if (candidates.length >= ASSERTION_MAX_COUNT) {
        warnings.push('超过 ' + ASSERTION_MAX_COUNT + ' 条的部分全丢掉（模型一次给了 ' + list.length + ' 条）');
        break;
      }
      const one = cleanCandidate(list[i], i + 1, warnings);
      if (one) candidates.push(one);
    }

    if (!candidates.length) {
      warnings.push('模型回了 ' + list.length + ' 条，但一条都没通过检查（上面逐条写了原因），所以一条都没给');
    }
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有候选断言');
  }

  return { candidates, warnings };
}

/* ============================================================
 * 5. 阶段 5：压测报告解读（给「失败聚类」加注脚）
 * ============================================================
 * 这一套和前两套的输入完全不同：**不拿记录、不拿响应体**，只拿本地算好的聚合摘要
 * （每类一行错误模式 + 几条样本）。理由是规划 §4 阶段 5 的原话：
 *   「已有失败聚类结果 + 每类 3~5 条错误样本（forDigest，只发样本不发整份报告）」。
 * 所以这里**没有**「拼一整份报告进 prompt」的口子，调用方也只有 ipc-ai 的
 * ai:clusterNotes 一个（主进程侧先过 forDigest 白名单）。
 *
 * 和其他两套一样：本文件一个字节都不脱敏，调用方给什么就排什么。
 *
 * 最重要的一条禁令是「不许合并类」：聚类是平台算出来的既有结论，
 * 模型一旦说「这几类其实是一回事」，用户就会以为报告里的计数错了。
 * 所以提示词里明写「几类就几条」，解析器也只接受给定 key 的注脚。
 */

/** 一次最多送几类：再多就该先收窄报告范围，而不是让模型一口气读二十类 */
const CLUSTER_MAX = 8;

/** note（大概率是什么）的长度上限：一句话，屏幕上一行放得下 */
const CLUSTER_NOTE_MAX_CHARS = 60;

/** where（先看哪里）的长度上限：一句话，要能指出具体指标 / 日志 / 配置项 */
const CLUSTER_WHERE_MAX_CHARS = 100;

const CLUSTER_SYSTEM_PROMPT = [
  '你是一名性能测试 / 自动化测试工程师的助手。',
  '下面给你的是「一份已经跑完的报告里、由平台自己算好的失败聚类」：每一类有编号、错误模式、命中用例数，以及几条脱敏后的错误样本。',
  '你的任务是给每一类补一条注脚：这类错误大概率是什么，以及先去看哪里。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语、不要注释）：',
  '只输出一个 JSON 数组，数组每一项就是一条注脚，字段固定这三个：',
  '{"key": "…", "note": "…", "where": "…"}',
  '- key：原样抄下面给出的那一类的 key，一个字都不许改，也不许自己造一类；同一个 key 只能出现一次。',
  '- note：大概率是什么，一句话，不超过 60 字。用「大概率是……」这种留余地的说法，不写「肯定」「就是」这种定论口气。',
  '  直接写判断内容，**不要**以「大概率」「大概率是」开头 —— 界面上那一行本来就有「大概率：」这个前缀。',
  '- where：先看哪里，一句话，要指出具体的指标 / 日志 / 配置项。',
  '  同样不要以「先看」开头（界面已经有「先看：」前缀）。',
  '  例如：`聚合报告里 Average 和 P90 的差值`、`线程组的 Ramp-Up 与线程数`、`响应体里的 code 字段`、`网关日志里该时间段的 502`。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许合并、不许重新归类、不许说「这几类其实是一回事」「可以归成一类」「同一类错误」。',
  '   平台已经分好类了，你的活是给每一类各写一条：**给了几类就写几条，一条不少**。',
  '2. 不许改动聚类结论：命中用例数、错误模式一个字都不许改，也不许说「这一类分错了」「应该拆成两类」。',
  '3. 不许下结论式判定。只许写「大概率是……」，把判定权留给看这段话的人。',
  '4. 不许编造报告里没有的指标。没给你 RT / TPS / 线程数 / JVM / 网络数据，就不许提这些数字，也不许编时间线。',
  '5. 样本里的值都经过脱敏：`***` 是「原来有值但被抹掉了」，`host-1` 这类是化名后的主机，',
  '   `<STR>` / `<N>` / `<PATH>` / `<TS>` / `<UUID>` 是聚类归一化时替换掉的原始取值。',
  '   不要猜它们的原文，也不要因为这些占位符就说「数据缺失、无法判断」——照常看结构和关键字。',
  '6. 样本不足以判断时，note 就照实写「样本不足以判断……」，再把先查哪里写清楚；不许硬编一个原因。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 组装「聚类注脚」的 messages。
 *
 * 形状：{ lang, reportName, clusters:[{ key, count, errorRate, samples:[string] }] }
 * **clusters 必须是调用方已经过 forDigest 挑字段 + 脱敏的**（本函数不脱敏，理由同文件头）。
 * `errorRate` 是「这个类占全部失败用例的百分比」，没有就整行不出现（不写 0%，那会被读成真值）。
 *
 * @param {{lang?: string, reportName?: string,
 *          clusters?: Array<{key?: string, count?: string|number, errorRate?: string|number, samples?: string[]}>}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildClusterNoteMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const rawList = Array.isArray(src.clusters) ? src.clusters : [];
  const clusters = rawList.filter((c) => c && typeof c === 'object' && !Array.isArray(c));

  const lines = [];
  lines.push('下面这份报告已经跑完了。失败用例由平台聚成了 ' + clusters.length + ' 类（内容已脱敏），请按系统消息的 JSON 格式逐类加注脚。');
  lines.push('');
  lines.push('报告：' + (textOf(src.reportName) || '（未提供）'));
  lines.push(
    '技术栈：' +
      (textOf(src.lang) === 'java' ? 'Java（多半是 JMeter / JUnit / TestNG 这一套：看异常类型和栈顶）' : '（未提供：按样本里的关键字判断）')
  );
  lines.push('');
  lines.push('要求：给每一类各写一条，' + clusters.length + ' 类就是 ' + clusters.length + ' 条，不许合并、不许漏。');

  clusters.forEach((c, i) => {
    lines.push('');
    lines.push('【第 ' + (i + 1) + ' 类】');
    lines.push('key：' + (textOf(c.key) || '（这一类没给 key，跳过它）'));
    const count = c.count === undefined || c.count === null || c.count === '' ? '' : textOf(c.count);
    lines.push('命中用例：' + (count ? count + ' 个' : '（报告里没给用例数）'));
    if (c.errorRate !== undefined && c.errorRate !== null && c.errorRate !== '') {
      lines.push('占全部失败用例：' + textOf(c.errorRate) + '%');
    }
    const samples = (Array.isArray(c.samples) ? c.samples : [])
      .map((s) => textOf(s))
      .filter((s) => String(s).trim())
      .slice(0, 5);
    if (!samples.length) {
      lines.push('错误样本：（这一类没有给样本）');
      return;
    }
    lines.push('错误样本（' + samples.length + ' 条）：');
    samples.forEach((s, k) => {
      // 堆栈是多行的：续行缩进进去，否则第 2 行开始会被读成「另一样本」
      lines.push('  ' + (k + 1) + '. ' + String(s).replace(/\r?\n/g, '\n     '));
    });
  });

  return [
    { role: 'system', content: CLUSTER_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/** key 比对用的归一：大小写 + 空白都不算差别（模型抄长 pattern 时容易多打一个空格） */
function normKey(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 从解析结果里挑出注脚数组（裸数组 / {notes|items|clusters:[…]} / 单个注脚对象都认） */
function pickNoteList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['notes', 'items', 'clusters', 'suggestions', 'result']) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
    // 只写了一类的时候模型常常不套数组，直接给一个对象
    if (typeof parsed.key === 'string' || typeof parsed.note === 'string' || typeof parsed.where === 'string') return [parsed];
  }
  return null;
}

/**
 * 单条注脚清洗。能挂到某一类就返回 {key,note,where}，否则 null + 一条 warning。
 * `canon` 是「归一后的 key → 给定 key」的 Map；`seen` 防重复，同一个 key 只留第一条。
 */
function cleanNote(raw, index, warnings, canon, seen) {
  const tag = '第 ' + index + ' 条';

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(tag + '不是一个对象（期望 {"key","note","where"}），已丢掉');
    return null;
  }

  const rawKey = String(raw.key === undefined || raw.key === null ? '' : raw.key).trim();
  if (!rawKey) {
    warnings.push(tag + '没给 key（不知道该挂到哪一类），已丢掉');
    return null;
  }
  const key = canon.get(normKey(rawKey));
  if (!key) {
    warnings.push(tag + '的 key「' + clip(rawKey, 40) + '」不在给定的 ' + canon.size + ' 类里（不许自己造类），已丢掉');
    return null;
  }
  if (seen.has(key)) {
    warnings.push(tag + '和前面某条是同一类（' + clip(key, 40) + '），只留第一条');
    return null;
  }

  const note = shortText(raw.note, CLUSTER_NOTE_MAX_CHARS);
  if (!note) {
    warnings.push(tag + '（' + clip(key, 40) + '）的 note 是空的，已丢掉');
    return null;
  }
  const where = shortText(raw.where, CLUSTER_WHERE_MAX_CHARS);
  if (!where) {
    warnings.push(tag + '（' + clip(key, 40) + '）的 where 是空的，已丢掉');
    return null;
  }

  seen.add(key);
  return { key, note, where };
}

/**
 * 解析模型回复 → 聚类注脚。
 *
 * @param {string} text 模型回的正文（可能带 ```json 围栏、前后有解释、单对象、裸数组、空串）
 * @param {string[]} clusterKeys 这次发出去的那几类的 key（**允许的清单**，不在里面的一律丢）
 * @returns {{notes:Array<{key:string,note:string,where:string}>, warnings:string[]}}
 *   解析不出来 / 一条都没通过清洗时 `notes` 是空数组，`warnings` 里写明原因。
 *   **永不抛异常**（含非字符串入参、clusterKeys 非数组）。
 */
function parseClusterNotes(text, clusterKeys) {
  const notes = [];
  const warnings = [];

  try {
    if (!Array.isArray(clusterKeys) || !clusterKeys.length) {
      warnings.push('没给出这一趟的聚类 key，无从对号，这次不收注脚');
      return { notes, warnings };
    }
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有注脚');
      return { notes, warnings };
    }

    /** 允许的 key：归一后的比对表（给出去的那几类，一个都不多） */
    const canon = new Map();
    clusterKeys.forEach((k) => {
      const raw = String(k === undefined || k === null ? '' : k).trim();
      if (raw) canon.set(normKey(raw), raw);
    });
    if (!canon.size) {
      warnings.push('这一趟的聚类 key 全是空的，无从对号，这次不收注脚');
      return { notes, warnings };
    }

    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON 数组（模型写的是散文或列表，不是约定的格式），这次没有注脚');
      return { notes, warnings };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有注脚');
      return { notes, warnings };
    }

    const list = pickNoteList(parsed);
    if (!list) {
      warnings.push('回复是 JSON，但里面没有数组（期望一个数组，每项是一条注脚）');
      return { notes, warnings };
    }
    if (!list.length) {
      warnings.push('模型给的是空数组：这几类它没想补注脚');
      return { notes, warnings };
    }

    const seen = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const one = cleanNote(list[i], i + 1, warnings, canon, seen);
      if (one) notes.push(one);
    }

    if (!notes.length) {
      warnings.push('模型回了 ' + list.length + ' 条，但一条都没通过检查（上面逐条写了原因），所以一条注脚都没有');
    }
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有注脚');
  }

  return { notes, warnings };
}

/* ============================================================
 * 6. 阶段 4：元素定位建议（HTML 片段 → css / xpath 候选）
 * ============================================================
 * 这一套和前三套最大的不同：**输入是一段用户粘的 HTML 片段**，不是库里的记录。
 * 所以它的出口只有一个（forPaste，强制脱敏、没有「可外发」档），
 * 本文件照例一个字节都不脱敏，调用方给什么就排什么。
 *
 * 为什么这套特别强调「不许硬凑」：模型在定位这件事上编得最自然 ——
 * 它会给你一个 `#submit-btn`，而片段里压根没有这个 id。
 * 好在平台有实时校验（sniff:start / sniff:highlight），编的当场会被标出来。
 * 但**空数组仍然比瞎猜好**：一条编出来的定位值在界面上长得和真的一样，
 * 用户点了采纳就要到代码里排查半天。
 *
 * 两条禁令是这一套的核心（单测里直接盯着 system 原文，删了会红）：
 *   · 不许编造页面上没有的属性 / class / 文字；
 *   · 动态 class（hash / 数字串 / 随机后缀）和自动生成的 id 不许当主定位。
 */

/** 允许的定位方式：平台能**实时校验**的只有这两档（shared/locatorModes.js 里其余八种不行） */
const LOCATOR_CANDIDATE_MODES = ['css', 'xpath'];

/** 一次最多给几条候选（规划 §4 阶段 4：2~3 个） */
const LOCATOR_MAX_COUNT = 3;

/** 单条 selector 的长度上限：超过这个长度基本是把整段 DOM 抄回来了 */
const LOCATOR_SELECTOR_MAX_CHARS = 500;

/** HTML 片段的长度上限：超过只发前面这一段（界面上会写明） */
const LOCATOR_HTML_MAX_CHARS = 8000;

const LOCATOR_SYSTEM_PROMPT = [
  '你是一名前端自动化测试工程师的助手，只看得到下面这一小段「已经脱敏」的 HTML 片段。',
  '你的任务是：给这段片段里的目标元素，写几条能直接填进「页面元素」表格的定位值（只收 CSS 与 XPath）。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语、不要注释）：',
  '只输出一个 JSON 数组，数组每一项是一个对象，字段固定这三个：',
  '{"mode": "css|xpath", "selector": "…", "reason": "为什么这么定位（一句中文）"}',
  '- mode 只能是 css 或 xpath 两个词之一，别的写法这次回答就作废。',
  '- selector 是能直接粘进定位值输入框的那一段：CSS 写 #login .btn 这种；XPath 写 //div[@id="login"] 这种（不要写 xpath= 前缀）。',
  '- reason 用一句中文说清「凭什么这么定位」：点明用的是什么角色、什么名字、限定在哪个范围，',
  '  例如「表单 form#login 里文字正好是『立即登录』的 button 只有这一个」。',
  '',
  '条数：给 2~3 条，最多 3 条。宁少不滥，宁可 2 条能用的，也别凑第 3 条。',
  '',
  '怎么挑定位特征（按这个顺序想；只写 css 或 xpath 两种）：',
  '1. 先认角色：用语义角色来认元素，而不是靠一长串 class 或 div 套 div。角色就写在选择器里 ——',
  '   原生标签（button、a[href]、input、select、textarea、nav、main、table、tr、td、li、h1~h6）',
  '   或显式 role 属性（[role="button"]、[role="dialog"]、[role="row"]、[role="tab"]）。',
  '2. 再认名字：用用户看得到或读屏能读到的稳定名字 —— 按钮/链接的可见文字、aria-label、',
  '   <label for> 或 aria-labelledby 绑定的标签文字、title/alt/name。名字要整段锚定（精确等于整个名字），',
  '   不要只截一小段做包含匹配：只拿「登录」去包含匹配，会把「立即登录」「退出登录」一起命中。',
  '   CSS 写 button:text-is("立即登录")、[aria-label="立即登录"]、a[href="/orders"]、input[name="username"]；',
  '   XPath 写 //button[normalize-space(.)="立即登录"]、//*[@aria-label="立即登录"]。',
  '   :text-is() 与 :has-text() 是平台认的 CSS 扩展写法，可以写在 css 候选里；仍然不许写 getBy 系列和 >> 链式。',
  '3. 再收范围：名字太通用时（「提交」「删除」「编辑」每行都有一个），用离它最近的稳定祖先容器限定范围，',
  '   例如 form#login button:text-is("登录")、//div[@role="dialog"]//button[normalize-space(.)="确定"]。',
  '   容器本身也要靠稳定特征来认（语义角色、name、稳定的 id、稳定的业务属性），别拿动态 class 或会变的文字当容器。',
  '4. 别带测试数据：片段里的可见文字如果是测试数据 —— 手机号、姓名、身份证号、订单号、金额、日期、随机串 ——',
  '   不能拿来当定位特征。比如 getByText("13800138000") 认的是数据不是元素，换一条数据就失效。',
  '   改用它所在的行/单元格的稳定角色、属性或列语义来定位；如果这个元素除了测试数据之外没有稳定特征，就别给这一条。',
  '5. 位置序号不当主定位：(//button)[2]、:nth-child(3) 这种「第几个」的写法，页面多一行就错位，不要当主定位。',
  '6. 每条候选都要在你拿到的片段范围里唯一命中：角色 + 名字会命中多个时，先加范围限定或换更精确的名字；',
  '   仍然不唯一就别给这条，宁可不给也不凑。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许编造页面上没有的属性、class、文字。selector 里出现的每个 id / name / class / 文本，',
  '   都必须在给你的片段里真实出现过；片段里没出现的，一个都不许写进去。',
  '2. 动态 class 不许当主定位：带哈希的（.css-1x2y3z、.sc-bdVaJa）、带数字串的（.item-20241120）、',
  '   带随机后缀的（.btn--a8f3c）都不行。自动生成的 id 同样不许当主定位：',
  '   el-id-1234、react-select-3-input、mui-42、:r1: 这类是「这次渲染才有」的，下次打开就变了。',
  '   这类片段可以作为「附加条件」，但主定位必须落在稳定的属性上（name / type / role / data-* / 稳定的业务 class / 可见文字）。',
  '3. 只给 css 或 xpath。不许给 Playwright 的 getBy 语法（getByRole / getByText / locator(...) / >> 链式），',
  '   平台上这些存不进定位值，给了也用不了。',
  '4. 确实给不出就返回空数组 []，并在回复里说清为什么 —— 比如「片段里只有动态 class，没有稳定特征」',
  '   「目标元素明显在 iframe 或 shadow DOM 里，这样的片段写不出可用定位」。不许硬凑：',
  '   凑出来的一条定位值在界面上和真的一样，用户采纳后要排查半天，比空数组危险得多。',
  '5. 片段里的值经过脱敏：*** 是「原来有值但被抹掉了」，host-1 这类是化名。',
  '   不要拿 *** 当选择器的一部分，也不要猜它的原文。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 组装「元素定位建议」的 messages。
 *
 * 形状：{ pageName, pageUrl, elementName, html }
 * **html 必须是调用方已经脱敏过的**（forPaste 的出口；本函数不脱敏，理由同文件头）。
 *
 * @param {{pageName?: string, pageUrl?: string, elementName?: string, html?: string}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildLocatorMessages(input) {
  const src = input && typeof input === 'object' ? input : {};

  const lines = [];
  lines.push('下面是从页面上抠下来的一小段 HTML（已脱敏），请按系统消息里的格式给出定位候选。');
  lines.push('它可能只有目标元素本身，也可能连着周围一小块结构 —— 以片段里真实出现的东西为准。');
  lines.push('');
  lines.push('页面名称：' + (textOf(src.pageName) || '（未提供）'));
  lines.push('页面地址：' + (textOf(src.pageUrl) || '（未提供）'));
  lines.push('目标元素（用户自己的叫法）：' + (textOf(src.elementName) || '（未提供，按片段里最像可交互元素的那个来）'));
  lines.push('');
  lines.push('HTML 片段（已脱敏）：');
  lines.push(clip(textOf(src.html), LOCATOR_HTML_MAX_CHARS));

  return [
    { role: 'system', content: LOCATOR_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/** 中文标点：出现在 selector 里几乎一定是「把说明文字当选择器抄回来了」 */
const CN_PUNCT_RE = /[，。；：！？、（）【】「」『』《》“”‘’…—～]/;

/** mode 归一：容忍大小写与空格（`CSS` → css），其余原样返回给调用方判 */
function normLocatorMode(value) {
  const v = String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase();
  if (v === 'css' || v === 'css3' || v === 'selector') return 'css';
  if (v === 'xpath' || v === 'x-path' || v === 'xp') return 'xpath';
  return v;
}

/** 从解析结果里挑出候选数组（裸数组 / {candidates|locators|items|suggestions:[…]} / 单对象都认） */
function pickLocatorList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    for (const key of ['candidates', 'locators', 'suggestions', 'items', 'result']) {
      if (Array.isArray(parsed[key])) return parsed[key];
    }
    // 只给了一条时候模型常常不套数组，直接给一个对象
    if (typeof parsed.mode === 'string' || typeof parsed.selector === 'string') return [parsed];
  }
  return null;
}

/**
 * 单条候选清洗。能用就返回 {mode, selector, reason}，不能用返回 null 并记一条 warning。
 * 顺序固定 mode / selector / reason（界面按这个顺序显示）。
 */
function cleanLocatorCandidate(raw, index, warnings) {
  const tag = '第 ' + index + ' 条';

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(tag + '不是一个对象（期望 {"mode","selector","reason"}），已丢掉');
    return null;
  }

  const mode = normLocatorMode(raw.mode);
  if (LOCATOR_CANDIDATE_MODES.indexOf(mode) < 0) {
    const shown = clip(String(raw.mode === undefined || raw.mode === null ? '（空）' : raw.mode).trim(), 20);
    warnings.push(tag + '的 mode「' + shown + '」不是 css / xpath（平台上只有这两种能实时校验），已丢掉');
    return null;
  }

  /* selector 可能是数字（模型回了 0 之类），统一转文本再判 */
  const rawSel = raw.selector === undefined || raw.selector === null ? '' : raw.selector;
  const selector = typeof rawSel === 'string' ? rawSel.trim() : String(rawSel).trim();
  if (!selector) {
    warnings.push(tag + '（' + mode + '）没给 selector（定位值是空的），已丢掉');
    return null;
  }
  if (selector.length > LOCATOR_SELECTOR_MAX_CHARS) {
    warnings.push(
      tag + '（' + mode + '）的 selector 有 ' + selector.length + ' 个字符，超过 ' + LOCATOR_SELECTOR_MAX_CHARS + ' 的上限（基本是把整段 DOM 抄回来了），已丢掉'
    );
    return null;
  }
  if (/[\r\n]/.test(selector)) {
    warnings.push(tag + '（' + mode + '）的 selector 里有换行（定位值不能跨行），已丢掉');
    return null;
  }
  if (CN_PUNCT_RE.test(selector)) {
    warnings.push(tag + '（' + mode + '）的 selector 里有中文标点（多半是把说明文字当选择器抄回来了），已丢掉');
    return null;
  }

  return { mode, selector, reason: shortText(raw.reason, REASON_MAX_CHARS) };
}

/**
 * 解析模型回复 → 定位候选。
 *
 * @param {string} text 模型回的正文（可能带 ```json 围栏、前后带解释、单对象、裸数组、空串）
 * @returns {{candidates:Array<{mode:string,selector:string,reason:string}>, warnings:string[], jsonOk:boolean}}
 *   `jsonOk` 只区分一件事：**回复里到底有没有抠出 JSON**。
 *   调用方（ipc-ai 的 ai:suggestLocators）靠它把两种失败分开：
 *     jsonOk=false → parse-failed（压根没按格式回）
 *     jsonOk=true 且 candidates 空 → no-candidate（回了，但一条能用的都没有）
 *   **永不抛异常**（含非字符串入参）。
 */
function parseLocatorReply(text) {
  const candidates = [];
  const warnings = [];

  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有定位候选');
      return { candidates, warnings, jsonOk: false };
    }

    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON 数组（模型写的是散文或列表，不是约定的格式），这次没有定位候选');
      return { candidates, warnings, jsonOk: false };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有定位候选');
      return { candidates, warnings, jsonOk: false };
    }

    const list = pickLocatorList(parsed);
    if (!list) {
      warnings.push('回复是 JSON，但里面没有数组（期望一个数组，每项是一条定位候选）');
      return { candidates, warnings, jsonOk: false };
    }
    if (!list.length) {
      warnings.push('模型给的是空数组：它认为这段片段里没有能稳定定位的特征（规划允许它这么说，别硬凑）');
      return { candidates, warnings, jsonOk: true };
    }

    const seen = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const one = cleanLocatorCandidate(list[i], i + 1, warnings);
      if (!one) continue;
      const key = one.mode + '\u0000' + one.selector;
      if (seen.has(key)) {
        warnings.push('第 ' + (i + 1) + ' 条和前面某条重复（同一个 mode + selector），只留第一条');
        continue;
      }
      if (candidates.length >= LOCATOR_MAX_COUNT) {
        warnings.push('超过 ' + LOCATOR_MAX_COUNT + ' 条的部分全丢掉（模型一次给了 ' + list.length + ' 条）');
        break;
      }
      seen.add(key);
      candidates.push(one);
    }

    if (!candidates.length) {
      warnings.push('模型回了 ' + list.length + ' 条，但一条都没通过检查（上面逐条写了原因），所以一条都没给');
    }
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有定位候选');
    return { candidates, warnings, jsonOk: false };
  }

  return { candidates, warnings, jsonOk: true };
}

/* ============================================================
 * 6. 第一批只读 AI 审查（块生成意图审查 / 代码调试输出解释 / JMX 审查）
 * ============================================================
 * 三套都只读：输出来源都是前端传进来的文本（调用方已脱敏），本文件不接触任何磁盘。
 * 解析器一律「永不抛」，给不出就返回空数组 + warnings。
 */

/** 意图审查 / JMX 审查的条数上限（规划 1b：最多 5 条可判定缺陷） */
const REVIEW_MAX_COUNT = 5;
const REVIEW_ITEM_MAX_CHARS = 400;
const INTENT_CODE_MAX_CHARS = 12000;
const INTENT_STEPS_MAX_COUNT = 30;
const INTENT_STEP_MAX_CHARS = 300;
const JMX_XML_MAX_CHARS = 12000;
const OUTPUT_TEXT_MAX_CHARS = 8000;

const INTENT_SYSTEM_PROMPT = [
  '你是一名自动化测试工程师的助手，只看得到「用户想要的步骤列表（意图）」和「生成的 Playwright 代码」。',
  '你的任务：找出代码没有忠实实现意图的**可判定缺陷**，不是给风格建议。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语）：',
  '只输出一个 JSON 数组，每一项是一个对象，字段就是这三个：',
  '{"line":"代码行号（从 1 开始的整数）","problem":"这一步哪里不符合意图","fix":"怎么改（一句可执行的话）"}',
  '最多 5 条。只保留你能从「意图 + 代码」直接证明的问题，宁少不滥。',
  '完全没有问题时只输出空数组 []。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许挑风格 / 命名 / 注释 / 格式的毛病（缩进、好名字、补注释都不算缺陷）。',
  '2. 不许复述整段代码，也不许凭空编造代码里没出现的函数或行号。',
  '3. 不许编造意图里没有的信息；缺步骤就看不出对错，放进「无问题」而不是瞎猜。',
  '4. 代码里的 `***` / `host-1` 是脱敏后的值，不要猜原文，也不要因此说代码不能用。',
  '5. 行号必须落在给出的代码范围内；说不清行号就不要提这一条。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 组装「意图审查」messages。
 * @param {{lang?: string, steps?: any[], code?: string, pageName?: string}} [input]
 *        steps 是意图列表（字符串或对象，调用方应已转成可读文本），code 已脱敏
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildIntentReviewMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const rawSteps = Array.isArray(src.steps) ? src.steps : [];
  const steps = rawSteps.slice(0, INTENT_STEPS_MAX_COUNT).map((s, i) => {
    const text = typeof s === 'string' ? s.trim() : textOf(s);
    return (i + 1) + '. ' + clip(text || '（空步骤）', INTENT_STEP_MAX_CHARS);
  });
  const code = clip(String(src.code === undefined || src.code === null ? '' : src.code), INTENT_CODE_MAX_CHARS);

  const lines = [];
  lines.push('下面是一次「代码生成」的意图审查请求（已脱敏）。请按系统消息的 JSON 数组格式列出缺陷。');
  lines.push('');
  lines.push('语言：' + (textOf(src.lang) || '（未提供）'));
  lines.push('页面名称：' + (textOf(src.pageName) || '（未提供）'));
  lines.push('');
  lines.push('用户想要的步骤（共 ' + rawSteps.length + ' 步，最多列出前 ' + INTENT_STEPS_MAX_COUNT + ' 步）：');
  if (steps.length) for (const s of steps) lines.push(s);
  else lines.push('（没有步骤列表：无法判断意图是否被实现，这时只输出 []）');
  lines.push('');
  lines.push('生成的代码（已脱敏）：');
  lines.push(code || '（代码为空）');

  return [
    { role: 'system', content: INTENT_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

const OUTPUT_EXPLAIN_SYSTEM_PROMPT = [
  '你是一名测试工程师的助手，只看得到一段「代码调试」的运行输出（已脱敏），包含退出码、耗时和输出文本。',
  '你的任务是帮人判断「这次运行为什么输出成这样 / 为什么失败」，而不是替人下结论。',
  '',
  '输出格式（必须严格照做，不要开场白、寒暄、总结、结尾祝福）：',
  '正好三段，段的顺序和标题一字不差：',
  '## ' + SECTION_TITLES.causes,
  '## ' + SECTION_TITLES.next,
  '## ' + SECTION_TITLES.unsure,
  '每一段的内容都是一行一条的列表，每行以 "- " 开头。每段 1~5 条；确实没有内容写 "- 没有"。',
  '',
  '硬性禁令（违反任何一条，这次回答就作废）：',
  '1. 不许下结论式判定（「就是环境问题」「一定是网络抖动」）。只许写「可能是……」并紧跟一句怎么验证。',
  '2. 不许复述整段输出原文；引用只到关键行 / 关键词级别。引用行时说明是第几行。',
  '3. 不许编造输出里没出现的信息；输出里没写的放进第三段并说明「输出里没有」。',
  '4. 退出码为 0 且输出看起来正常时，照实说「没有明显错误」，不要硬找原因凑数。',
  '5. 输出里的 `***` / `host-1` 是脱敏后的值，不要猜原文。',
  '',
  '语言：中文。语气：同事之间说话，短句，别写论文。'
].join('\n');

/**
 * 组装「代码调试输出解释」messages。
 * @param {{lang?: string, runFile?: string, exitCode?: number|string, ms?: number|string,
 *          output?: string}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildOutputExplainMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const lines = [];
  lines.push('下面是一次代码调试的运行结果（已脱敏），请按系统消息里的三段格式解释。');
  lines.push('');
  lines.push('语言：' + (textOf(src.lang) || '（未提供）'));
  lines.push('运行文件：' + (textOf(src.runFile) || '（未提供）'));
  const hasExit = src.exitCode !== undefined && src.exitCode !== null && String(src.exitCode).trim() !== '';
  lines.push('退出码：' + (hasExit ? textOf(src.exitCode) : '（没有退出码：可能被取消、超时或还没跑完）'));
  lines.push('耗时：' + (textOf(src.ms) ? textOf(src.ms) + 'ms' : '（未提供）'));
  lines.push('');
  lines.push('运行输出（已脱敏，可能已截断）：');
  lines.push(clip(textOf(src.output) || '（输出为空）', OUTPUT_TEXT_MAX_CHARS));

  return [
    { role: 'system', content: OUTPUT_EXPLAIN_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

const JMX_SYSTEM_PROMPT = [
  '你是一名性能测试工程师的助手，只看得到一份已经脱敏的 JMeter 脚本（.jmx，XML 文本）。',
  '你的任务：审查这份脚本里**可判定的问题**，不是重写脚本、不是点评风格。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语）：',
  '只输出一个 JSON 数组，每一项是一个对象。前三个字段必填：',
  '{"line":"问题所在行号（XML 里的行号，从 1 开始的整数，不知道就给 0）","problem":"问题是什么、为什么可能导致结果不对","fix":"怎么改（一句可执行的话）","edit":（可选，见下）}',
  '最多 5 条。只保留能从给出的 XML 直接证明的问题，宁少不滥。完全没有问题只输出 []。',
  '',
  '可选字段 edit —— 只有当「怎么改」能落到下面四个可编辑字段之一、且你能确定旧值时，才带上它：',
  '{"kind":"thread","index":0,"name":"线程组的 testname 原文","field":"numThreads|rampUp|loops","from":旧值,"to":新值}',
  '{"kind":"assertion","index":0,"name":"响应断言的 testname 原文","field":"value","from":"旧值","to":"新值"}',
  '- index 从 0 开始：线程组按 XML 里出现的顺序（ThreadGroup / SetupThreadGroup / PostThreadGroup 一起数），响应断言按 XML 里出现的顺序数；',
  '- numThreads、rampUp、loops 必须是整数；numThreads 1..1000000，rampUp 0..1000000，loops 是 -1（永久循环）或 1..1000000；',
  '- value 是响应断言的字符串期望值：非空、不超过 500 个字符、不能含 < 或 >，也不能是脱敏占位符；',
  '- from 必须是你在这份 XML 里亲眼看到的当前值；name 也必须是 XML 里那个 testname 的原文；',
  '- to 不能和 from 相同；`to` 里不许出现 `***` / `host-1` 这类脱敏占位符 —— 原值被打码了就说明你看不到真实值，这时不要给 edit；',
  '- 凡是需要改结构、加/删元件、换插件、改其它字段，或者你拿不准旧值 —— 不要给 edit，只写 problem / fix（这条就只是只读建议）。',
  '- 没有 edit 的问题照样有效、照样会被展示；不许为了凑 edit 而编造旧值。',
  '',
  '重点看这几类（能判定才写）：',
  "- 恒真/恒假的判断（如 Groovy 里 bool('false') 当字符串用总是真）；",
  '- 空转的线程组 / 采样器（没有请求、或循环次数为 0 却不自知）；',
  '- 线程数 / 循环次数 / 响应断言期望值写错、明显不合理；',
  '- 断言与请求顺序错位、或断言引用不存在的变量；',
  '- 定时器 / 等待时长明显异常（如固定等 3000ms 以上）；',
  '- 明文写死的敏感值（密码、token）。',
  '',
  '硬性禁令：',
  '1. 不许挑 XML 缩进、命名、注释等风格问题。',
  '2. 不许编造 XML 里没出现的元素或属性。',
  '3. `***` / `host-1` 是脱敏后的值，不要猜原文。',
  '4. 说不清位置就不要写行号；拿不准就不要提这一条。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 组装「JMX 只读审查」messages。
 * @param {{fileName?: string, xml?: string}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildJmxReviewMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const lines = [];
  lines.push('下面是一份 JMeter 脚本（已脱敏，可能已截断），请按系统消息的 JSON 数组格式列出问题。');
  lines.push('');
  lines.push('文件名：' + (textOf(src.fileName) || '（未提供）'));
  lines.push('');
  lines.push('脚本 XML（已脱敏）：');
  lines.push(clip(textOf(src.xml) || '（XML 为空）', JMX_XML_MAX_CHARS));

  return [
    { role: 'system', content: JMX_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/**
 * 解析「问题清单」类回复（意图审查 / JMX 审查共用；JMX 审查另走 parseJmxReviewReply 保留 edit）。
 * 认：裸数组 / {issues|findings|items:[…]}；每条 {line, problem|why, fix}。
 * 行号：非负整数（0 表示未知 / 不适用）；超过 maxLine 的（maxLine>0 时）判无效丢弃。
 * 永不抛异常。
 *
 * @param {string} text
 * @param {number} [maxLine] 给出的代码 / XML 最大行数；<=0 表示不校验上界
 * @param {{jmxEdit?: boolean}} [opts] jmxEdit=true 时才会看每条的可选 edit（意图审查 / 配置检查不传，永远只读）
 * @returns {{issues:Array<{line:number,problem:string,fix:string,edit?:object}>, warnings:string[], jsonOk:boolean}}
 */
function parseReviewIssuesReply(text, maxLine, opts) {
  const issues = [];
  const warnings = [];
  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON 数组（模型写的是散文或列表，不是约定的格式），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    let list = null;
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed && typeof parsed === 'object') {
      for (const key of ['issues', 'findings', 'problems', 'items']) {
        if (Array.isArray(parsed[key])) {
          list = parsed[key];
          break;
        }
      }
    }
    if (!list) {
      warnings.push('回复是 JSON，但里面没有数组（期望一个数组，每项是一条问题）');
      return { issues, warnings, jsonOk: false };
    }
    if (!list.length) {
      warnings.push('模型给的是空数组：它认为没有可判定的缺陷');
      return { issues, warnings, jsonOk: true };
    }
    const bound = typeof maxLine === 'number' && isFinite(maxLine) && maxLine > 0 ? Math.floor(maxLine) : 0;
    const withJmxEdit = !!(opts && opts.jmxEdit === true);
    const seenEdits = new Set();
    for (let i = 0; i < list.length; i += 1) {
      if (issues.length >= REVIEW_MAX_COUNT) {
        warnings.push('超过 ' + REVIEW_MAX_COUNT + ' 条的部分丢掉（模型一次给了 ' + list.length + ' 条）');
        break;
      }
      const raw = list[i];
      const tag = '第 ' + (i + 1) + ' 条';
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push(tag + '不是一个对象（期望 {"line","problem","fix"}），已丢掉');
        continue;
      }
      const lineRaw = raw.line !== undefined ? raw.line : raw.lineNo;
      const lineNum = Number(lineRaw);
      if (!isFinite(lineNum) || lineNum < 0 || Math.floor(lineNum) !== lineNum) {
        warnings.push(tag + '的 line「' + clip(String(lineRaw === undefined ? '（空）' : lineRaw), 20) + '」不是非负整数行号，已丢掉');
        continue;
      }
      if (bound && lineNum > bound) {
        warnings.push(tag + '的行号 ' + lineNum + ' 超出给出的范围（1~' + bound + '），已丢掉');
        continue;
      }
      const problem = shortText(raw.problem !== undefined ? raw.problem : raw.why, REVIEW_ITEM_MAX_CHARS);
      const fix = shortText(raw.fix !== undefined ? raw.fix : raw.suggestion, REVIEW_ITEM_MAX_CHARS);
      if (!problem) {
        warnings.push(tag + '没有写 problem（问题是什么），已丢掉');
        continue;
      }
      if (!fix) {
        warnings.push(tag + '没有写 fix（怎么改），已丢掉');
        continue;
      }
      /** @type {{line:number, problem:string, fix:string, edit?:object}} */
      const issue = { line: lineNum, problem, fix };
      if (withJmxEdit && raw.edit !== undefined && raw.edit !== null) {
        const cleaned = /** @type {any} */ (cleanJmxEdit(raw.edit));
        if (!cleaned.ok) {
          warnings.push(tag + ' 附带的 edit 不能用（' + cleaned.reason + '），这条只能当只读建议');
        } else {
          const targetKey = cleaned.edit.kind + ':' + cleaned.edit.index + ':' + cleaned.edit.field;
          if (seenEdits.has(targetKey)) {
            warnings.push(tag + ' 的 edit 与前面某条改的是同一目标同一字段（' + targetKey + '），只保留第一条，这条只能当只读建议');
          } else {
            seenEdits.add(targetKey);
            issue.edit = cleaned.edit;
          }
        }
      }
      issues.push(issue);
    }
    if (!issues.length) {
      warnings.push('模型回了 ' + list.length + ' 条，但一条都没通过检查（上面逐条写了原因）');
    }
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有审查结论');
    return { issues, warnings, jsonOk: false };
  }
  return { issues, warnings, jsonOk: true };
}

/* ============================================================
 * 第二批只读 AI（v1.6.0）：测试配置检查 / 流程模板草稿
 * ============================================================ */

const CONFIG_YAML_MAX_CHARS = 12000;
const CONFIG_TESTNG_MAX_CHARS = 6000;

const CONFIG_SYSTEM_PROMPT = [
  '你是一名自动化测试工程师的助手，只看得到两份由工具生成、已经脱敏的测试配置：config.yaml（必给）与 testng.xml（可选）。',
  '你的任务：只读审查这两份配置里**可判定的问题**，不是改写整份文件、不是点评风格。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语）：',
  '只输出一个 JSON 对象，两个数组字段：{"yaml":[{"line":1,"problem":"问题是什么、为什么可能导致结果不对","fix":"怎么改（一句可执行的话）"}],"testng":[]}',
  '- line 是该文件里的行号（从 1 开始的整数；用不上或不知道就给 0）；',
  '- 没有给 testng.xml 时，testng 给 []；',
  '- 两份加起来最多 5 条。只保留能从给出的文本直接证明的问题，宁少不滥。完全没有问题就两个数组都给 []。',
  '',
  '重点看这几类（能判定才写）：',
  '- 变量 / 占位符写错或引用了没定义的名字（如 ${XXX} 与变量表对不上）；',
  '- 明显的配置矛盾：并发数与线程设置冲突、超时 / 等待时长异常、路径拼错等；',
  '- 明文写死的敏感值（密码、token）；',
  '- testng.xml 里明显不对的结构（空 suite、重复类名、parallel 与 thread-count 不匹配等）。',
  '',
  '硬性禁令：',
  '1. 不许挑缩进、注释、命名等风格问题。',
  '2. 不许编造文件里没出现的配置项、变量或测试类。',
  '3. `***` / `host-1` 这类是脱敏后的值，不要猜原文；`${ACCOUNT_xxx}` 之类的占位符是系统约定，不算问题。',
  '4. 拿不准就不要提这一条。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 组装「测试配置检查」messages。
 * @param {{yaml?: string, testng?: string, fileName?: string}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildConfigReviewMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const lines = [];
  lines.push('下面是测试配置（已脱敏，可能已截断）。请按系统消息约定的 JSON 对象格式列出可判定的问题。');
  lines.push('');
  lines.push('文件名：' + (textOf(src.fileName) || '（未提供）'));
  lines.push('');
  lines.push('--- config.yaml（已脱敏）---');
  lines.push(clip(textOf(src.yaml) || '（未提供）', CONFIG_YAML_MAX_CHARS));
  lines.push('');
  lines.push('--- testng.xml（已脱敏）---');
  lines.push(clip(textOf(src.testng) || '（未提供）', CONFIG_TESTNG_MAX_CHARS));

  return [
    { role: 'system', content: CONFIG_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ];
}

/**
 * 解析「测试配置检查」回复：{"yaml":[…],"testng":[…]}（也认裸数组，当 yaml）。
 * 每条借 parseReviewIssuesReply 清洗后打上 part（'yaml' | 'testng'），总数仍受 REVIEW_MAX_COUNT 约束。
 * 永不抛异常。
 *
 * @param {string} text
 * @param {{yaml?: number, testng?: number}} [limits] 两份文本各自的最大行号（<=0 = 不校验上界）
 * @returns {{issues:Array<{part:string,line:number,problem:string,fix:string}>, warnings:string[], jsonOk:boolean}}
 */
function parseConfigReviewReply(text, limits) {
  const issues = [];
  const warnings = [];
  const lim = limits && typeof limits === 'object' ? limits : {};
  const labels = { yaml: 'YAML', testng: 'XML' };
  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON（模型写的是散文或列表，不是约定的格式），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有审查结论');
      return { issues, warnings, jsonOk: false };
    }
    let obj = parsed;
    if (Array.isArray(parsed)) obj = { yaml: parsed };
    if (!obj || typeof obj !== 'object') {
      warnings.push('回复不是约定的 JSON 对象（期望 {"yaml":[…],"testng":[…]}）');
      return { issues, warnings, jsonOk: false };
    }
    const parts = ['yaml', 'testng'].filter((p) => Array.isArray(obj[p]));
    if (!parts.length) {
      warnings.push('回复是 JSON，但里面没有 yaml / testng 数组');
      return { issues, warnings, jsonOk: false };
    }
    let truncated = false;
    for (const part of parts) {
      const one = parseReviewIssuesReply(JSON.stringify(obj[part]), Number(lim[part]) > 0 ? Number(lim[part]) : 0);
      for (const w of one.warnings) warnings.push('[' + labels[part] + '] ' + w);
      for (const it of one.issues) {
        if (issues.length >= REVIEW_MAX_COUNT) {
          if (!truncated) {
            truncated = true;
            warnings.push('超过 ' + REVIEW_MAX_COUNT + ' 条的部分丢掉（两份文件合计上限）');
          }
          break;
        }
        issues.push({ part, line: it.line, problem: it.problem, fix: it.fix });
      }
    }
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有审查结论');
    return { issues, warnings, jsonOk: false };
  }
  return { issues, warnings, jsonOk: true };
}

/**
 * 把模型给的一个数字/数字字符串收成安全整数；无效返回 null。
 * @param {any} v
 * @returns {number|null}
 */
function editIntOf(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^-?\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * 清洗模型给的一个 edit（只认 JMX 的四个可编辑字段；纯静态检查，不碰文件）。
 *
 * 这里做的是「只看字符串/数字形状」的那一层：白名单、整数范围、值合法性、脱敏占位符拒收。
 * 「index 指向的对象还在不在、name 对不对得上、from 是否等于当前文件值」是文件级校验，
 * 由渲染进程拿着 jmx:detail 的 editable 再做（见 src/components/ai/jmxApply.ts）。
 *
 * @param {any} raw
 * @returns {{ok:true, edit:{kind:string,index:number,field:string,name:string,from:(number|string),to:(number|string)}}|{ok:false, reason:string}}
 */
function cleanJmxEdit(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'edit 不是对象' };
  const kind = String(raw.kind == null ? '' : raw.kind).trim();
  const field = String(raw.field == null ? '' : raw.field).trim();
  if (!isEditableField(kind, field)) {
    return { ok: false, reason: '想改 ' + (kind || '(空)') + '.' + (field || '(空)') + ' 不在可编辑白名单内（只支持：线程组 numThreads/rampUp/loops、响应断言 value）' };
  }
  const index = editIntOf(raw.index);
  if (index === null || index < 0) return { ok: false, reason: 'index 必须是非负整数' };
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return { ok: false, reason: '缺少目标名字 name（用来核对 index 没指错对象）' };
  if (name.length > 500) return { ok: false, reason: 'name 超过 500 字上限' };
  if (containsMaskPlaceholder(name)) return { ok: false, reason: 'name 里有脱敏占位符，没法核对是哪一项' };

  if (kind === 'thread') {
    const from = editIntOf(raw.from);
    const to = editIntOf(raw.to);
    if (from === null) return { ok: false, reason: 'from 必须是整数（文件里看到的旧值）' };
    if (to === null) return { ok: false, reason: 'to 必须是整数' };
    const rule = THREAD_VALUE_RULE[field];
    if (!rule) return { ok: false, reason: '字段没有取值规则' };
    if (!rule.test(to)) return { ok: false, reason: 'to 超出允许范围 ' + rule.desc + '：' + String(to) };
    if (!rule.test(from)) return { ok: false, reason: 'from 不在合法范围 ' + rule.desc + '：' + String(from) };
    if (from === to) return { ok: false, reason: 'from 和 to 相同，不需要改' };
    return { ok: true, edit: { kind, index, field, name, from, to } };
  }

  const stringOf = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
  const from = stringOf(raw.from);
  const to = stringOf(raw.to);
  if (from === null || from === '') return { ok: false, reason: 'from 必须是非空字符串（旧值）' };
  if (to === null || to === '') return { ok: false, reason: 'to 必须是非空字符串' };
  if (to.length > MAX_ASSERTION_LEN) return { ok: false, reason: 'to 超过 ' + MAX_ASSERTION_LEN + ' 字上限' };
  if (to.indexOf('<') >= 0 || to.indexOf('>') >= 0) return { ok: false, reason: 'to 不能包含 < 或 >' };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(to)) return { ok: false, reason: 'to 含控制字符' };
  if (containsMaskPlaceholder(to)) return { ok: false, reason: 'to 里有脱敏占位符（*** / host-N 之类），不能写回文件' };
  if (containsMaskPlaceholder(from)) return { ok: false, reason: 'from 是脱敏后的值，核对不了原文件里的旧值' };
  if (from === to) return { ok: false, reason: 'from 和 to 相同，不需要改' };
  return { ok: true, edit: { kind, index, field, name, from, to } };
}

/**
 * 解析「JMX 审查」回复：与 parseReviewIssuesReply 完全一样，只是额外保留并清洗每条的可选 edit。
 * 意图审查 / 测试配置检查仍调 parseReviewIssuesReply（不带 opts）—— 它们的输出永远只有只读建议。
 *
 * @param {string} text
 * @param {number} [maxLine]
 * @returns {{issues:Array<{line:number,problem:string,fix:string,edit?:object}>, warnings:string[], jsonOk:boolean}}
 */
function parseJmxReviewReply(text, maxLine) {
  return parseReviewIssuesReply(text, maxLine, { jmxEdit: true });
}

const FLOW_DRAFT_DESC_MAX_CHARS = 2000;
const FLOW_DRAFT_MAX_STEPS = 30;
const FLOW_DRAFT_NAME_MAX_CHARS = 60;
const FLOW_DRAFT_PAGE_MAX_CHARS = 100;
const FLOW_DRAFT_NOTE_MAX_CHARS = 500;
const FLOW_DRAFT_PARAM_MAX_CHARS = 300;
const FLOW_DRAFT_PARAM_MAX_COUNT = 20;
/** 接口快照里的 headers / body 是整段文本（多行请求头、JSON 请求体），比普通参数放宽 */
const FLOW_DRAFT_SNAPSHOT_TEXT_MAX_CHARS = 4000;

const FLOW_DRAFT_SYSTEM_PROMPT = [
  '你是一名自动化测试工程师的助手。用户会用自然语言描述一条想做成的测试流程，你要把它草拟成「流程模板」草稿。',
  '草稿只给人看和复制：**不会自动保存、不会自动执行**，所以拿不准的地方宁可标出来，也不要编。',
  '',
  '硬性规则：',
  '1. 每一步的 actionId 必须从用户消息里的「可用动作清单」中选，不许编造；params 只许用该动作列出的参数 key。',
  '2. 页面元素类参数（类型 element）写成你对元素的自然语言描述，如「登录按钮」「用户名输入框」——草稿不给真实定位器，由人后续在积木区选定。',
  '3. 不知道的取值（真实地址、账号、密码）留空串或写占位描述，绝不许编造真实凭据。',
  '4. 步骤不超过 30 步；每一步对应清单里的一个动作，别把多件事并进一个动作里。',
  '5. 用户描述里没说的事不要写成确定结论；不确定的地方写在 note 里。',
  '',
  '输出格式（必须严格照做，不要开场白、不要解释、不要结语）：',
  '只输出一个 JSON 对象：',
  '{"name":"流程草稿名（不超过 60 字）","pageName":"建议关联的页面名（没有就空串）","note":"备注：测什么、哪些地方要人确认（不超过 500 字）","steps":[{"actionId":"清单里的 id","params":{"参数名":"参数值"}}]}',
  '完全没有可成步骤的需求，就 steps 给 []。',
  '',
  '语言：中文。语气：同事之间说话，短句。'
].join('\n');

/**
 * 接口流程（kind=api）在系统提示词后面追加的一段（v1.9.0）。
 *
 * 为什么单独一段而不是改写上面的通用规则：UI 流程草稿的提示词一个字都不该动
 * （老模型对那份提示词已经调顺了）；只有接口流程的 call 一步需要模型多给接口快照。
 */
const FLOW_DRAFT_API_SNAPSHOT_PROMPT = [
  '',
  '接口流程（api）额外规则 —— 只对 call（调用接口）这一步生效：',
  '1. call 的 params 除 apiId、as 之外，还要带接口快照，字段固定这几个：apiName、method、path、headers、body。',
  '2. method 写大写 HTTP 方法（GET / POST / PUT / DELETE / PATCH / HEAD / OPTIONS）；path 写请求路径，以 / 开头，或完整地址 https://…。',
  '3. headers 写成多行文本，每行一条 "Key: Value"；没有就空串。body 写请求体原文（JSON 直接写 JSON 文本），没有就空串。',
  '4. apiName 写接口的中文名；apiId 不知道真实 id 就写空串或占位描述，不要编造。',
  '5. 不知道的真实地址 / 账号写占位路径（如 /api/login）或空串，绝不许编造真实凭据。',
  '6. 快照字段直接写在 call 的 params 里，不要另起 snapshot 之类的嵌套对象。'
].join('\n');

/** 把动作库排成清单行：`- id | 名称 | key(类型,必填/可选,说明)` */
function formatActionCatalog(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const lines = [];
  for (const a of list) {
    if (!a || typeof a !== 'object' || !a.id) continue;
    const ps = (Array.isArray(a.params) ? a.params : [])
      .filter((p) => p && p.key)
      .map((p) => {
        const bits = [p.type || 'text', p.required ? '必填' : '可选'];
        if (p.label) bits.push(String(p.label));
        return p.key + '(' + bits.join('，') + ')';
      })
      .join('、');
    lines.push('- ' + String(a.id) + ' | ' + String(a.name || '') + ' | ' + (ps || '无参数'));
  }
  return lines.join('\n');
}

/**
 * 组装「流程模板草稿」messages。actions 由调用方从动作库（shared/uiActions 或 shared/apiActions）传入，
 * 本文件不 require 任何东西（见文件头约束）。
 * @param {{description?: string, kind?: string, pageName?: string, actions?: any[]}} [input]
 * @returns {Array<{role:string, content:string}>} 恰好两条：system + user
 */
function buildFlowDraftMessages(input) {
  const src = input && typeof input === 'object' ? input : {};
  const kind = src.kind === 'api' ? 'api' : 'ui';
  const lines = [];
  lines.push('下面是一段流程描述（已脱敏），请按系统消息的 JSON 对象格式草拟一份流程模板草稿。');
  lines.push('');
  lines.push('流程类型：' + (kind === 'api' ? '接口流程（api）' : 'UI 页面流程（ui）'));
  lines.push('关联页面：' + (textOf(src.pageName) || '（未提供）'));
  lines.push('');
  lines.push('可用动作清单（actionId | 名称 | 参数：[参数名(类型，必填/可选，说明)]）：');
  lines.push(formatActionCatalog(src.actions) || '（没有可用动作：请直接给 steps 为 []）');
  lines.push('');
  lines.push('--- 用户描述（已脱敏）---');
  lines.push(clip(textOf(src.description) || '（空）', FLOW_DRAFT_DESC_MAX_CHARS));

  return [
    { role: 'system', content: FLOW_DRAFT_SYSTEM_PROMPT + (kind === 'api' ? '\n' + FLOW_DRAFT_API_SNAPSHOT_PROMPT : '') },
    { role: 'user', content: lines.join('\n') }
  ];
}

/**
 * 解析「流程模板草稿」回复：{name, pageName, note, steps:[{actionId, params}]}。
 * 只留动作库里认识的 actionId 和该动作声明的参数；其余丢弃并记 warnings（宁少不编）。
 * 永不抛异常。
 *
 * @param {string} text
 * @param {{kind?: string, actions?: any[]}} [opts]
 * @returns {{draft:{name:string,kind:string,pageName:string,note:string,steps:Array<{actionId:string,action:string,params:Record<string,string>}>}|null, warnings:string[], jsonOk:boolean}}
 */
function parseFlowDraftReply(text, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const kind = o.kind === 'api' ? 'api' : 'ui';
  const warnings = [];
  const byId = new Map();
  for (const a of Array.isArray(o.actions) ? o.actions : []) {
    if (a && typeof a === 'object' && a.id) byId.set(String(a.id), a);
  }
  const fail = () => ({ draft: null, warnings, jsonOk: false });
  const clean = (v, max) => {
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return '';
    return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
  };
  /** 多行文本（接口快照的 headers / body）：保留换行，只统一换行符、去首尾空白、截断 */
  const cleanMultiline = (v, max) => {
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return '';
    return String(v).replace(/\r\n?/g, '\n').trim().slice(0, max);
  };
  try {
    if (typeof text !== 'string' || !text.trim()) {
      warnings.push('模型没有返回任何内容（回复是空的），这次没有草稿');
      return fail();
    }
    const jsonText = extractJsonText(text);
    if (!jsonText) {
      warnings.push('回复里找不到 JSON（模型写的是散文或列表，不是约定的格式），这次没有草稿');
      return fail();
    }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (e) {
      warnings.push('回复里的 JSON 解析不出来（' + clip(String((e && e.message) || e), 80) + '），这次没有草稿');
      return fail();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push('回复不是约定的 JSON 对象（期望 {"name","pageName","note","steps":[…]}）');
      return fail();
    }
    if (!Array.isArray(parsed.steps)) {
      warnings.push('回复的 JSON 里没有 steps 数组');
      return fail();
    }
    const out = { name: '', kind, pageName: '', note: '', steps: [] };
    out.name = clean(parsed.name, FLOW_DRAFT_NAME_MAX_CHARS);
    out.pageName = clean(parsed.pageName, FLOW_DRAFT_PAGE_MAX_CHARS);
    out.note = clean(parsed.note, FLOW_DRAFT_NOTE_MAX_CHARS);
    const list = parsed.steps;
    if (list.length > FLOW_DRAFT_MAX_STEPS) {
      warnings.push('超过 ' + FLOW_DRAFT_MAX_STEPS + ' 步的部分丢掉（模型一次给了 ' + list.length + ' 步）');
    }
    for (let i = 0; i < list.length && out.steps.length < FLOW_DRAFT_MAX_STEPS; i += 1) {
      const raw = list[i];
      const tag = '第 ' + (i + 1) + ' 步';
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push(tag + '不是一个对象（期望 {"actionId","params"}），已丢掉');
        continue;
      }
      const actionId = clean(raw.actionId, 80);
      const def = actionId ? byId.get(actionId) : null;
      if (!def) {
        warnings.push(tag + '的 actionId「' + clip(actionId || '（空）', 40) + '」不在动作清单里，已丢掉');
        continue;
      }
      const params = {};
      const rawParams = raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params) ? raw.params : {};
      const defs = Array.isArray(def.params) ? def.params : [];
      let count = 0;
      for (const p of defs) {
        if (!p || !p.key || count >= FLOW_DRAFT_PARAM_MAX_COUNT) continue;
        if (!Object.prototype.hasOwnProperty.call(rawParams, p.key)) continue;
        const v = clean(rawParams[p.key], FLOW_DRAFT_PARAM_MAX_CHARS);
        if (!v) continue;
        params[String(p.key)] = v;
        count += 1;
      }
      /*
       * v1.9.0：接口快照字段（call 的 apiName / method / path / headers / body）。
       * 它们和表单参数一样直接挂在 params 里，但不在 def.params 的定义中，
       * 所以按 def.snapshot 这份清单再白名单取一遍 —— 不在清单里的仍一律丢。
       *
       * headers / body 不能走上面的 clean：clean 会把换行压成空格，
       * 多行请求头 `A: 1\nB: 2` 就并成了一条；JSON 请求体里字符串值的多个空格也会被改掉。
       * 这两项只规整换行符、去首尾空白、按放宽的上限截断。
       */
      const snapKeys = Array.isArray(def.snapshot) ? def.snapshot : [];
      for (const key of snapKeys) {
        if (!key || count >= FLOW_DRAFT_PARAM_MAX_COUNT) continue;
        if (!Object.prototype.hasOwnProperty.call(rawParams, key)) continue;
        const wide = key === 'headers' || key === 'body';
        let v = wide
          ? cleanMultiline(rawParams[key], FLOW_DRAFT_SNAPSHOT_TEXT_MAX_CHARS)
          : clean(rawParams[key], FLOW_DRAFT_PARAM_MAX_CHARS);
        if (!v) continue;
        if (key === 'method') v = v.toUpperCase();
        params[String(key)] = v;
        count += 1;
      }
      out.steps.push({ actionId: String(def.id), action: String(def.name || def.id), params });
    }
    if (!out.steps.length) warnings.push('模型给了 ' + list.length + ' 步，但一步都没通过动作清单的检查');
    return { draft: out, warnings, jsonOk: true };
  } catch (e) {
    warnings.push('解析回复时出了意外（' + clip(String((e && e.message) || e), 80) + '），这次没有草稿');
    return fail();
  }
}

/*
 * assertionToBrick 也已搬到 shared/assertionBricks.js（界面只用它，不该被提示词拖累体积），
 * 这里从上面那个 require 里再导出一次，保持 require 方一行都不用改。
 */

module.exports = {
  SECTION_TITLES,
  SECTION_KEYS: ['causes', 'next', 'unsure'],
  RAW_FALLBACK_MARK,
  SYSTEM_PROMPT,
  buildExplainMessages,
  parseExplainReply,
  /* ---- 阶段 3：断言建议 ---- */
  ASSERTION_KINDS,
  ASSERTION_ACTION_BY_KIND,
  ASSERTION_REQUIRED_PARAMS,
  ASSERTION_CONFIDENCE,
  ASSERTION_MAX_COUNT,
  ASSERTION_SYSTEM_PROMPT,
  buildAssertionMessages,
  parseAssertionReply,
  assertionToBrick,
  /* ---- 阶段 5：压测报告解读（失败聚类注脚） ---- */
  CLUSTER_MAX,
  CLUSTER_NOTE_MAX_CHARS,
  CLUSTER_WHERE_MAX_CHARS,
  CLUSTER_SYSTEM_PROMPT,
  buildClusterNoteMessages,
  parseClusterNotes,
  /* ---- 阶段 4：元素定位建议（HTML 片段 → css / xpath 候选） ---- */
  LOCATOR_CANDIDATE_MODES,
  LOCATOR_MAX_COUNT,
  LOCATOR_SELECTOR_MAX_CHARS,
  LOCATOR_HTML_MAX_CHARS,
  LOCATOR_SYSTEM_PROMPT,
  buildLocatorMessages,
  parseLocatorReply,
  /* ---- 第一批只读审查（意图审查 / 代码调试输出解释 / JMX 审查） ---- */
  REVIEW_MAX_COUNT,
  INTENT_CODE_MAX_CHARS,
  INTENT_STEPS_MAX_COUNT,
  INTENT_STEP_MAX_CHARS,
  JMX_XML_MAX_CHARS,
  OUTPUT_TEXT_MAX_CHARS,
  INTENT_SYSTEM_PROMPT,
  OUTPUT_EXPLAIN_SYSTEM_PROMPT,
  JMX_SYSTEM_PROMPT,
  buildIntentReviewMessages,
  buildOutputExplainMessages,
  buildJmxReviewMessages,
  parseReviewIssuesReply,
  parseJmxReviewReply,
  /* ---- 第二批只读 AI（v1.6.0）：测试配置检查 / 流程模板草稿 ---- */
  CONFIG_YAML_MAX_CHARS,
  CONFIG_TESTNG_MAX_CHARS,
  CONFIG_SYSTEM_PROMPT,
  buildConfigReviewMessages,
  parseConfigReviewReply,
  FLOW_DRAFT_DESC_MAX_CHARS,
  FLOW_DRAFT_MAX_STEPS,
  FLOW_DRAFT_NAME_MAX_CHARS,
  FLOW_DRAFT_PAGE_MAX_CHARS,
  FLOW_DRAFT_NOTE_MAX_CHARS,
  FLOW_DRAFT_PARAM_MAX_CHARS,
  FLOW_DRAFT_PARAM_MAX_COUNT,
  FLOW_DRAFT_SYSTEM_PROMPT,
  formatActionCatalog,
  buildFlowDraftMessages,
  parseFlowDraftReply
};
