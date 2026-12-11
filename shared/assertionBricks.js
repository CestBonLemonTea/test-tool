'use strict';
/**
 * 断言种类 → 积木动作的映射（阶段 3 的**唯一事实源**，零依赖）。
 *
 * ============================================================
 * 为什么从 aiPrompts.js 里拆出来
 * ============================================================
 * 界面（`src/components/ai/assertionText.ts`）只需要 `assertionToBrick` 这一件事，
 * 但它原来跟三套提示词躺在同一个文件里。`shared/aiPrompts.js` 是 CJS，
 * esbuild 对 CJS 摇不了树 —— 实测：只 `import { assertionToBrick }` 就会把
 * **19,231 字节**的提示词全文拖进 `dist/app.js`（那个文件本身有体积预算）。
 *
 * 所以把「映射 + 归一」这些**界面要用的纯逻辑**搬到这里，「提示词文本」留在 aiPrompts。
 * aiPrompts 会 require 本文件并原样再导出，主进程与既有测试的 `require` 一行都不用改。
 *
 * 改这里的规矩：`ASSERTION_ACTION_BY_KIND` 的每个值都必须在 `shared/apiActions.js`
 * 里存在，且 `ASSERTION_REQUIRED_PARAMS` 的参数名要与那个动作的 `params[].key` 逐字一致
 * （`test-ai-assert.cjs` 第 13 节做双向对账；`test-ai-assert-ui.cjs` 另有一条守卫）。
 */

/**
 * 允许的断言种类（**只许减不许增**）。
 * 每加一个，必须在 shared/apiActions.js 里有对应的 assert-* 动作，
 * 并且把映射补进 ASSERTION_ACTION_BY_KIND —— 这条链断在哪一环，勾选都进不了积木。
 */
const ASSERTION_KINDS = ['status', 'json', 'body-contains', 'header', 'time'];

/** kind → 积木动作 id（与 shared/apiActions.js 一一对应，界面拿这张表把候选变成积木） */
const ASSERTION_ACTION_BY_KIND = {
  status: 'assert-status',
  json: 'assert-json',
  'body-contains': 'assert-body-contains',
  header: 'assert-header',
  time: 'assert-time'
};

/**
 * 每个 kind 对应积木动作的**必填参数名**（照抄 apiActions 里的 params[].key，一字不改）。
 * `from`（响应变量）不在表里：那是界面选的，不是候选断言能决定的。
 */
const ASSERTION_REQUIRED_PARAMS = {
  status: ['code'],
  json: ['path', 'value'],
  'body-contains': ['text'],
  header: ['name', 'value'],
  time: ['ms']
};

/** confidence 三档；缺省 / 认不出一律落 mid（不许冒充 high —— 那会让人高估机器的判断） */
const ASSERTION_CONFIDENCE = ['high', 'mid', 'low'];

/** 一次最多给几条：多了界面看不过来，也更容易混进凑数的 */
const ASSERTION_MAX_COUNT = 8;

/** kind 归一：去空白、小写、空格/下划线换连字符（`Body_Contains` → `body-contains`） */
function normKind(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/** confidence 归一：认不出的落 mid，绝不上抬成 high */
function normConfidence(value) {
  const s = String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase();
  if (s === 'high' || s === 'h' || s === '3' || s === '高') return 'high';
  if (s === 'low' || s === 'l' || s === '1' || s === '低') return 'low';
  if (s === 'mid' || s === 'm' || s === '2' || s === 'medium' || s === 'middle' || s === '中') return 'mid';
  return 'mid';
}

/**
 * 候选断言 → 积木动作参数（界面勾选后**只准走这一个入口**）。
 *
 * 期望值 → 参数值这一步**刻意不加引号**：`assert-json` 的 `value` 标了 `literal: true`，
 * 生成器（shared/apiFlowGen.js 的 javaLiteralFromText / pyLiteralFromText）已经处理
 * 「0 → 0、ok → "ok"」；这里再加一遍引号就成了两份互相打架的实现。
 *
 * @param {{kind:string, path?:string, expect?:any}} candidate
 * @returns {{actionId:string, params:object, error:string}} 认不出的 kind 回 actionId=''
 */
function assertionToBrick(candidate) {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const kind = normKind(c.kind);
  const actionId = ASSERTION_ACTION_BY_KIND[kind] || '';
  if (!actionId) {
    return {
      actionId: '',
      params: {},
      error: '这个 kind 没有对应的积木动作：' + String(c.kind === undefined ? '（空）' : c.kind)
    };
  }

  const expectRaw = c.expect === undefined || c.expect === null ? '' : c.expect;
  const params = { from: '' };

  if (kind === 'status') {
    params.code = Number(expectRaw);
  } else if (kind === 'time') {
    params.ms = Number(expectRaw);
  } else if (kind === 'body-contains') {
    params.text = String(expectRaw);
  } else if (kind === 'header') {
    params.name = String(c.path === undefined || c.path === null ? '' : c.path);
    params.value = String(expectRaw);
  } else {
    params.path = String(c.path === undefined || c.path === null ? '' : c.path);
    params.value = String(expectRaw);
  }

  return { actionId, params, error: '' };
}

module.exports = {
  ASSERTION_KINDS,
  ASSERTION_ACTION_BY_KIND,
  ASSERTION_REQUIRED_PARAMS,
  ASSERTION_CONFIDENCE,
  ASSERTION_MAX_COUNT,
  normKind,
  normConfidence,
  assertionToBrick
};
