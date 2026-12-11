'use strict';
/**
 * aiPrompts.js —— 「AI 建议」的提示词模板与回复解析（纯函数、零依赖、可单测）。
 *
 * 现在有两套，各管一个阶段（规划 §4）：
 *   · 阶段 2「失败原因解释」—— buildExplainMessages / parseExplainReply（三段文本）；
 *   · 阶段 3「断言建议」    —— buildAssertionMessages / parseAssertionReply（JSON 数组 → 候选断言）。
 * 两套共用同一套「不做脱敏」的前提与同一套截断工具（clip / textOf），别的互不干扰。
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
 * @param {object} input
 *   { collection, title, method, url, status, headers, responseBody, data, ms, source }
 *   **里面每个字段都必须是调用方已经脱敏过的**（本函数不做任何脱敏，理由同文件头）。
 *   `responseBody` 为空时才用 `data` 顶上（调用方一般两个都给：前者是提纯的响应，后者是整条记录）；
 *   `ms` 是这次响应的实测耗时，只当参考（让模型别把上限压到 200ms 这种必炸的值）；
 *   `source === 'schema'` 时说明「这条记录只有响应 Schema，没有真实样例」，让模型别把示例值当实测值。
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

  const arrStart = s.indexOf('[');
  const arrEnd = s.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) return s.slice(arrStart, arrEnd + 1);

  const objStart = s.indexOf('{');
  const objEnd = s.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) return s.slice(objStart, objEnd + 1);

  return '';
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
  assertionToBrick
};
