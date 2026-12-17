'use strict';
/**
 * 「断言建议」界面侧的守卫（v0.86.0，阶段 3）。
 *
 * ============================================================
 * 这个套件守的是什么
 * ============================================================
 * `src/components/ai/assertionText.ts` 是那一块唯一能脱离 DOM 单测的东西：
 * kind 的中文名、每条候选的「主体文字」、置信度分档、错误分层、候选 → 积木步骤、
 * 加入积木的回执文本、0 勾选时的拦截。
 *
 * 重点不是「好路径对不对」，而是这四条最容易悄悄坏掉的契约：
 *   1. **英文 kind 不许露给用户**：五个 kind 必须有中文名，认不出的也不能炸；
 *   2. **kind → 积木动作只有一份映射**（shared/assertionBricks.js 的 assertionToBrick）：
 *      界面这一侧不许再出现 `assert-status` 这种硬编码表；
 *   3. **不写库**：界面源码里不许出现 saveRecord / records:save；
 *   4. **一条不勾就什么都不发生**：`joinGuard(0)` 必须拦住，且组件里那次拦截
 *      出现在任何「造步骤 / 写交接」之前。
 *
 * **不守**：真实渲染与交互（抽屉 420px 里这行挤不挤、勾选框点起来的手感、
 * 「加入积木」之后积木面板到底有没有取用）。仓库没有 jsdom，那些只能开窗口看，
 * 别拿这个绿灯当渲染验证。
 *
 * 加载方式照 `test-ai-explain-ui.cjs`：esbuild.transformSync 把 .ts 转成 CJS 再塞桩 require。
 * 为了证明「错误文案是复用的不是抄的」，这里**同时加载真的 explainText**，
 * 并直接 require 真的 shared/assertionBricks.js（映射表的事实源；v0.86.0 从 aiPrompts
 * 拆了出来 —— 界面只 import 一个函数，不该把三套提示词全文拖进 app.js）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const ASSERT_SRC = path.join(ROOT, 'src', 'components', 'ai', 'assertionText.ts');
const PANEL_SRC = path.join(ROOT, 'src', 'components', 'ai', 'AiAssertionPanel.tsx');
const EXPLAIN_SRC = path.join(ROOT, 'src', 'components', 'ai', 'explainText.ts');
const DETAIL_SRC = path.join(ROOT, 'src', 'components', 'RecordDetail.tsx');
const CSS_SRC = path.join(ROOT, 'src', 'styles.css');
const SUITES_SRC = path.join(ROOT, 'scripts', 'lib', 'suites.cjs');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/** 把 .ts 转成 CJS 后用桩 require 执行 */
function loadTs(file, stubs) {
  const src = fs.readFileSync(file, 'utf8');
  const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  const requireStub = (id) => {
    if (stubs && Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return require(id);
  };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports;
}

/* 时间格式化走固定桩：断言不依赖本机时区（同 test-ai-explain-ui.cjs） */
const utilsStub = { fmtTime: () => '2026-12-12 02:30:15' };

const explain = loadTs(EXPLAIN_SRC, { '../../utils': utilsStub });
const prompts = require(path.join(ROOT, 'shared', 'aiPrompts.js'));
const bricks = require(path.join(ROOT, 'shared', 'assertionBricks.js'));
const M = loadTs(ASSERT_SRC, {
  '../../utils': utilsStub,
  './explainText': explain,
  '../../../shared/aiPrompts': prompts,
  '../../../shared/assertionBricks': bricks,
  '../api-bricks/apiBrickHelpers': {}
});

const {
  ASSERTION_KIND_LABELS,
  UNKNOWN_KIND_LABEL,
  kindLabelOf,
  subjectParts,
  subjectText,
  confidenceOf,
  normalizeAssertions,
  errorTextOfAssert,
  buildBrickSteps,
  canJoin,
  joinGuard,
  joinReceiptText,
  hitsOf,
  warningsOf,
  BRICK_PHASE_LABEL
} = M;

const panelSrc = fs.readFileSync(PANEL_SRC, 'utf8');
const assertSrc = fs.readFileSync(ASSERT_SRC, 'utf8');
const detailSrc = fs.readFileSync(DETAIL_SRC, 'utf8');
const cssSrc = fs.readFileSync(CSS_SRC, 'utf8');
const suitesSrc = fs.readFileSync(SUITES_SRC, 'utf8');

/**
 * 去掉注释再验「有没有写库 / 有没有第二份映射」。
 *
 * 为什么必须先去注释：这两个文件里恰好**用注释写着**「不许出现 saveRecord」
 * 「不许再写一张 status → assert-status」。不剥注释，守卫会被自己的说明误伤 ——
 * 反过来，绕着注释写检查（比如只搜某几行）就会漏掉真代码。剥注释最干净。
 * 字符串里的 // （http 地址）可能被误剥，这四条守卫不看字符串，无所谓。
 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}
const panelCode = stripComments(panelSrc);
const assertCode = stripComments(assertSrc);

/* ============================================================
 * 1. kind 的中文名：五个都要有，认不出的不炸
 * ============================================================ */
{
  const expect = { status: '状态码', json: '字段值', 'body-contains': '包含文本', header: '响应头', time: '响应耗时' };
  for (const k of prompts.ASSERTION_KINDS) {
    check('kind「' + k + '」有中文名：' + expect[k], kindLabelOf(k) === expect[k], kindLabelOf(k));
  }
  check('五个 kind 的中文名两两不同', new Set(Object.values(ASSERTION_KIND_LABELS)).size === 5, ASSERTION_KIND_LABELS);
  check('中文名里不出现英文 kind（body-contains 这类不许露给用户）', !Object.values(ASSERTION_KIND_LABELS).some((v) => /[a-z]/.test(v)), ASSERTION_KIND_LABELS);
  check('认不出的 kind 给「未知类别」而不是原样漏英文', kindLabelOf('cookie') === UNKNOWN_KIND_LABEL && UNKNOWN_KIND_LABEL === '未知类别', kindLabelOf('cookie'));
  check('kind 缺失 / 空串 / null / 非对象都不炸', (() => {
    try {
      return kindLabelOf('') === UNKNOWN_KIND_LABEL && kindLabelOf(null) === UNKNOWN_KIND_LABEL && kindLabelOf(undefined) === UNKNOWN_KIND_LABEL;
    } catch (e) {
      return false;
    }
  })());
  check('大小写不影响识别（HTTP 返回的 kind 大小写抖动不至于变未知）', kindLabelOf('  JSON ') === '字段值', kindLabelOf('  JSON '));
}

/* ============================================================
 * 2. 主体文字：按 kind 组装，mono 只标「要逐字核对」的部分
 * ============================================================ */
{
  const status = subjectParts({ kind: 'status', path: '', expect: '200' });
  check('status 的主体是「HTTP 200」且整段 mono', subjectText({ kind: 'status', expect: '200' }) === 'HTTP 200' && status.every((p) => p.mono), status);

  const json = subjectParts({ kind: 'json', path: '$.code', expect: '0' });
  check('json 的主体是「$.code 应等于 0」', subjectText({ kind: 'json', path: '$.code', expect: '0' }) === '$.code 应等于 0', json);
  check('json 的 path 与 expect 都是 mono，中间那句话不是', json[0].mono === true && json[2].mono === true && json[1].mono === false, json);

  check('body-contains 的主体带「响应体包含」且值加引号', subjectText({ kind: 'body-contains', expect: 'success' }) === '响应体包含 「success」', subjectText({ kind: 'body-contains', expect: 'success' }));
  check('header 的主体是「头名 应为 值」', subjectText({ kind: 'header', path: 'Content-Type', expect: 'application/json' }) === 'Content-Type 应为 application/json', subjectText({ kind: 'header', path: 'Content-Type', expect: 'application/json' }));
  check('time 的主体写单位 ms', subjectText({ kind: 'time', expect: '2000' }) === '响应耗时 ≤ 2000 ms', subjectText({ kind: 'time', expect: '2000' }));

  check('未知 kind 主体不丢信息（path 照原样摆出来）', subjectText({ kind: 'cookie', path: 'Set-Cookie', expect: 'x' }) === 'Set-Cookie', subjectText({ kind: 'cookie', path: 'Set-Cookie' }));
  check('缺字段时不炸，也不显示 undefined / null', (() => {
    const t = subjectText({ kind: 'json' });
    return t.indexOf('undefined') < 0 && t.indexOf('null') < 0 && t.length > 0;
  })(), subjectText({ kind: 'json' }));
  check('候选整个是 null 也不炸', (() => {
    try {
      return subjectText(null).length > 0;
    } catch (e) {
      return false;
    }
  })());
  check('前后空白会被去掉（模型爱在值两边加空格）', subjectText({ kind: 'status', expect: ' 201 ' }) === 'HTTP 201', subjectText({ kind: 'status', expect: ' 201 ' }));
}

/* ============================================================
 * 3. 置信度三档：颜色不许是唯一区别
 * ============================================================ */
{
  const high = confidenceOf({ confidence: 'high' });
  const mid = confidenceOf({ confidence: 'mid' });
  const low = confidenceOf({ confidence: 'low' });
  check('三档中文名是 高 / 中 / 低', high.label === '高' && mid.label === '中' && low.label === '低', [high.label, mid.label, low.label]);
  check('三档字形不同（实心点个数递减，不看颜色也能分）', high.mark !== mid.mark && mid.mark !== low.mark, [high.mark, mid.mark, low.mark]);
  check('三档各带一句解释（标题属性要有话可说）', [high, mid, low].every((c) => c.hint && c.hint.length >= 6), [high.hint, mid.hint, low.hint]);
  check('缺 confidence 时落「中」，不冒充「高」', confidenceOf({}).level === 'mid' && confidenceOf({}).label === '中', confidenceOf({}));
  check('乱写的 confidence 也落「中」', confidenceOf({ confidence: '很高' }).level === 'mid', confidenceOf({ confidence: '很高' }));
  check('level 只有 high / mid / low 三个值', ['high', 'mid', 'low'].every((l) => confidenceOf({ confidence: l }).level === l));
}

/* ============================================================
 * 4. normalizeAssertions：ok:false 时一条候选都不留
 * ============================================================ */
{
  const okRes = normalizeAssertions({
    ok: true,
    code: 'ok',
    message: 'm',
    candidates: [{ kind: 'json', path: '$.a', expect: '1', reason: 'r', confidence: 'high' }],
    meta: { model: 'm1', ms: 1200 }
  });
  check('ok:true 时候选与 meta 原样带出', okRes.ok && okRes.candidates.length === 1 && okRes.meta.model === 'm1', okRes);
  check('ok:true 时 dropped 为 0', okRes.dropped === 0, okRes.dropped);

  /* 这条是规划里最怕的误读：parse-failed 的半成品被当候选读 */
  const failed = normalizeAssertions({
    ok: false,
    code: 'parse-failed',
    message: '模型回了话但不是 JSON 数组',
    candidates: [{ kind: 'json', path: '$.a', expect: '1' }],
    meta: {}
  });
  check('ok:false 时 ok 仍是 false（不许装成成功）', failed.ok === false && failed.code === 'parse-failed', failed.code);
  check('ok:false 时候选被清空（半成品不当候选读）', failed.candidates.length === 0, failed.candidates);
  check('ok:false 但记下丢了几条（界面上要说清「它回了，但不算」）', failed.dropped === 1, failed.dropped);
  check('ok:false 时 message 原文保留', failed.message.indexOf('不是 JSON 数组') >= 0, failed.message);

  const junk = normalizeAssertions({
    ok: true,
    candidates: [null, '文本', { expect: '200' }, { kind: '  ' }, { kind: 'status', expect: 200, path: null, reason: undefined, confidence: undefined }]
  });
  check('脏候选：没 kind 的丢掉（连类别都说不出）', junk.candidates.length === 1, junk.candidates);
  check('脏候选：字段一律变成字符串', junk.candidates[0].expect === '200' && junk.candidates[0].path === '' && junk.candidates[0].reason === '', junk.candidates[0]);

  check('入参不是对象时给 bad-response', (() => {
    const a = normalizeAssertions(null);
    const b = normalizeAssertions(undefined);
    const c = normalizeAssertions('文本');
    return a.code === 'bad-response' && b.code === 'bad-response' && c.code === 'bad-response' && a.candidates.length === 0;
  })());
  check('candidates 不是数组时当没有（不炸）', normalizeAssertions({ ok: true, candidates: '一串字' }).candidates.length === 0);
  check('ok 缺省时不当作成功（只有 true 才算）', normalizeAssertions({ candidates: [] }).ok === false);
  check('meta 不是对象时给空对象', (() => {
    const r = normalizeAssertions({ ok: true, candidates: [], meta: 'x' });
    return r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta);
  })());
}

/* ============================================================
 * 5. 错误分层：通用的复用 explainText，断言特有的自己说
 * ============================================================ */
{
  const shared = ['not-configured', 'blocked', 'no-record', 'timeout', 'network', 'http-401', 'http-503'];
  check('通用的七个码直接复用 explainText 的文案（不是抄一份）', shared.every((c) => {
    const a = errorTextOfAssert(c);
    const b = explain.errorTextOf(c);
    return a.title === b.title && a.hint === b.hint;
  }), shared.map((c) => [c, errorTextOfAssert(c).title, explain.errorTextOf(c).title]));

  const noResp = errorTextOfAssert('no-response');
  check('no-response 有自己的标题（说清是「没有响应体」）', noResp.title.indexOf('响应体') > 0, noResp.title);
  check('no-response 的「先干嘛」指向补响应样例 / Schema', /响应示例|Schema/.test(noResp.hint), noResp.hint);

  const parseFailed = errorTextOfAssert('parse-failed');
  check('parse-failed 提到「不当候选读」', /不当候选/.test(parseFailed.hint), parseFailed.hint);
  check('parse-failed 不再说「三段」（照抄解释那套会说错话）', parseFailed.title.indexOf('三段') < 0 && parseFailed.hint.indexOf('三段') < 0, parseFailed);

  const badResp = errorTextOfAssert('bad-response');
  check(
    'bad-response 和 explainText 的通用说法一致（「不是 JSON / 空响应 / 服务端报错」，不再假定是候选结构不对）',
    badResp.title === explain.errorTextOf('bad-response').title && badResp.hint === explain.errorTextOf('bad-response').hint && !/候选断言/.test(badResp.title + badResp.hint),
    badResp
  );

  check('http-503 把状态码写进标题', errorTextOfAssert('http-503').title.indexOf('503') > 0, errorTextOfAssert('http-503').title);
  check('认不出的 code 也有一句能照做的话，不许只显示「出错了」', (() => {
    const t = errorTextOfAssert('我没见过这个码');
    return !/出错了|未知错误/.test(t.title) && t.hint.length >= 6;
  })());
  check('成功码不显示成错误', errorTextOfAssert('ok').title.indexOf('成功') >= 0, errorTextOfAssert('ok'));
}

/* ============================================================
 * 6. 候选 → 积木步骤：只认 assertionToBrick 这一份映射
 * ============================================================ */
{
  const samples = {
    status: { kind: 'status', path: '', expect: '200', reason: 'r', confidence: 'high' },
    json: { kind: 'json', path: '$.code', expect: '0', reason: 'r', confidence: 'high' },
    'body-contains': { kind: 'body-contains', path: '', expect: 'success', reason: 'r', confidence: 'mid' },
    header: { kind: 'header', path: 'Content-Type', expect: 'application/json', reason: 'r', confidence: 'low' },
    time: { kind: 'time', path: '', expect: '2000', reason: 'r', confidence: 'low' }
  };
  const table = prompts.ASSERTION_ACTION_BY_KIND;
  const built = buildBrickSteps([samples.status, samples.json, samples['body-contains'], samples.header, samples.time], { prefix: 'p' });
  check('五条候选都转成了积木步骤', built.steps.length === 5 && built.skipped.length === 0, built);
  check('每个 actionId 都等于 shared 那张表里的值（映射只有一份）', built.steps.every((s, i) => {
    const kind = prompts.ASSERTION_KINDS[i];
    return s.actionId === table[kind];
  }), built.steps.map((s) => s.actionId));

  const byKind = {};
  built.steps.forEach((s, i) => {
    byKind[prompts.ASSERTION_KINDS[i]] = s;
  });
  check('assertionToBrick 的 params 原样搬过来（界面不重拼参数名）', (() => {
    const direct = prompts.assertionToBrick(samples.json);
    return byKind.json.params.path === direct.params.path && byKind.json.params.value === direct.params.value;
  })(), byKind.json.params);
  check('status 的 code 是数字（模板里是 number 参数）', typeof byKind.status.params.code === 'number' && byKind.status.params.code === 200, byKind.status.params);
  check('time 的 ms 是数字', typeof byKind.time.params.ms === 'number' && byKind.time.params.ms === 2000, byKind.time.params);
  check('header 的头名进了 name、值进了 value', byKind.header.params.name === 'Content-Type' && byKind.header.params.value === 'application/json', byKind.header.params);
  check('每条都留了 from 空串（响应变量由用户在流程里选）', built.steps.every((s) => s.params.from === ''), built.steps.map((s) => s.params.from));
  check('步骤 key 唯一（同一批里不许撞）', new Set(built.steps.map((s) => s.key)).size === built.steps.length, built.steps.map((s) => s.key));

  const withBad = buildBrickSteps([samples.json, { kind: 'cookie', path: 'a', expect: 'b', reason: '', confidence: '' }], { prefix: 'q' });
  check('kind 对不上积木的进 skipped，不是悄悄少一条', withBad.steps.length === 1 && withBad.skipped.length === 1, withBad);
  check('skipped 里带下标和原因（界面能说清是哪条）', withBad.skipped[0].index === 1 && !!withBad.skipped[0].error, withBad.skipped);
  check('空输入给空结果，不炸', (() => {
    const r = buildBrickSteps([]);
    return r.steps.length === 0 && r.skipped.length === 0;
  })());
  check('canJoin 只认 assertionToBrick（乱 kind 判为不可勾）', canJoin(samples.json) === true && canJoin({ kind: 'cookie' }) === false);
  check('断言的落点是主体步骤段', BRICK_PHASE_LABEL === '主体步骤段', BRICK_PHASE_LABEL);
}

/* ============================================================
 * 7. 0 勾选拦截 + 回执文本
 * ============================================================ */
{
  check('joinGuard(0) 不许提交', joinGuard(0).proceed === false, joinGuard(0));
  check('0 勾选时的提示是「先勾选要加的断言」', joinGuard(0).hint === '先勾选要加的断言', joinGuard(0).hint);
  check('joinGuard 对垃圾入参也不放行', joinGuard(undefined).proceed === false && joinGuard(-1).proceed === false && joinGuard('x').proceed === false);
  check('joinGuard(2) 放行且不啰嗦', joinGuard(2).proceed === true && joinGuard(2).hint === '');

  const ok = joinReceiptText({ count: 3 });
  check('回执说清加了几条 + 加到哪一段', ok.indexOf('3 条') >= 0 && ok.indexOf('主体步骤段') >= 0, ok);
  check('有转不过去的条目时回执要说出来', joinReceiptText({ count: 3, skipped: 1 }).indexOf('1 条类别对不上积木') >= 0, joinReceiptText({ count: 3, skipped: 1 }));
  check('有被替换的旧交接时回执要说出来', joinReceiptText({ count: 2, replaced: 4 }).indexOf('原有 4 条') >= 0, joinReceiptText({ count: 2, replaced: 4 }));
  check('回执文案全中文、不带感叹号', !/[!！]/.test(joinReceiptText({ count: 1, skipped: 1, replaced: 1 })), joinReceiptText({ count: 1, skipped: 1, replaced: 1 }));
}

/* ============================================================
 * 8. 脱敏摘要 / 降级提示
 * ============================================================ */
{
  check('hits 原样取出（去空白）', hitsOf({ hits: ' 已脱敏 7 处 ' }) === '已脱敏 7 处', hitsOf({ hits: ' 已脱敏 7 处 ' }));
  check('hits 为空时返回空串（界面据此不画那一行）', hitsOf({}) === '' && hitsOf(undefined) === '');
  check('warnings 去掉空项', warningsOf({ warnings: ['甲', '', null, '乙'] }).join(',') === '甲,乙', warningsOf({ warnings: ['甲', '', null, '乙'] }));
  check('warnings 缺失时给空数组', Array.isArray(warningsOf(undefined)) && warningsOf(undefined).length === 0);
}

/* ============================================================
 * 9. 源码接线守卫：只有一份映射、不写库、0 勾选先拦
 * ============================================================ */
{
  check('assertionText 从 shared/assertionBricks 取 assertionToBrick（唯一映射入口）', /import\s*\{\s*assertionToBrick\s*\}\s*from\s*'\.\.\/\.\.\/\.\.\/shared\/assertionBricks'/.test(assertSrc), 'assertionText 没接 assertionToBrick');
  check('assertionText 里没有硬编码的积木动作表（assert-status 这些）', !/assert-status|assert-json|assert-header|assert-body-contains|assert-time/.test(assertCode), '界面侧又写了一份映射');
  check('assertionText 不自己拼积木参数名（name / code / ms 这些只在 shared 里定）', !/params\.(code|ms|name)\s*=/.test(assertCode), '参数名被界面重拼了');
  check('界面组件里也没有硬编码的积木动作表', !/assert-status|assert-json|assert-header|assert-body-contains|assert-time/.test(panelCode), '组件里出现了映射表');
  check('界面组件通过 assertionText 的 buildBrickSteps 进积木（不自己调 shared 里别的）', /buildBrickSteps\(/.test(panelCode) && /assertionText'/.test(panelCode), '缺少 buildBrickSteps 调用');

  check('整个功能不写库：组件里没有 saveRecord', !/saveRecord/.test(panelCode) && !/saveRecord/.test(assertCode), '出现了 saveRecord');
  check('整个功能不写库：组件里没有 records:save 通道', !/records:save/.test(panelCode) && !/records:save/.test(assertCode), '出现了写通道');
  check('assertionText 不发请求、不读 window.api（纯逻辑）', !/\bfetch\s*\(|window\.api|platform\/api/.test(assertCode), '纯逻辑里出现了 IO');

  check('组件先过 joinGuard 再动别的（0 勾选不会走到造步骤）', (() => {
    const joinAt = panelCode.indexOf('const join = ');
    const guardAt = panelCode.indexOf('joinGuard(sel.length)', joinAt);
    const buildAt = panelCode.indexOf('buildBrickSteps(', joinAt);
    const writeAt = panelCode.indexOf('setAssertionBricksHandoff(', joinAt);
    return joinAt > 0 && guardAt > joinAt && buildAt > guardAt && writeAt > buildAt;
  })(), 'join 里 guard / build / write 的顺序不对');
  check('0 勾选时只 toast、不调接口（guard 分支里没有 api. 调用）', (() => {
    const joinAt = panelCode.indexOf('const join = ');
    const guardAt = panelCode.indexOf('joinGuard(sel.length)', joinAt);
    const buildAt = panelCode.indexOf('buildBrickSteps(', joinAt);
    const between = panelCode.slice(guardAt, buildAt);
    return /toast\(/.test(between) && !/api\./.test(between);
  })(), 'guard 分支里出现了接口调用');

  /*
 * v1.0.0：语义升级 —— 从「没配就消失」改成「没配要说明原因」。
 *
 * 旧断言咬的是 `/if \(avail !== 'yes'\) return null;/` 这个字符串。
 * 用户实际体验证明那个设计有问题：配了却看不到时，
 * 「没配」和「没这功能」在界面上完全无法区分，只能反复找按钮。
 *
 * 新契约三条（比旧的更严）：
 *   ① 仍然只认 canCall 判可用（不许绕过）；
 *   ② 不可用时**不许**渲染可点按钮（保留"不给点了就报错的按钮"这个原意）；
 *   ③ 不可用时**必须**渲染 AiUnavailableHint 说清缺什么。
 */
{
  const noNullReturn = !/if \(avail !== 'yes'\) return null;/.test(panelSrc);
  const usesCanCall = /canCall\(/.test(panelSrc);
  const hasHint = /AiUnavailableHint/.test(panelSrc);
  check('配没配只认 canCall（不绕过可用性判定）', usesCanCall, 'canCall 门缺失');
  check('不可用时不返回 null，而是渲染原因提示（v1.0.0）', noNullReturn && hasHint, JSON.stringify({ noNullReturn, hasHint }));
  check('不可用时的分支里没有可点按钮（不给点了就报错的按钮）',
    (() => {
      const i = panelSrc.indexOf("if (avail !== 'yes')");
      if (i < 0) return false;
      const seg = panelSrc.slice(i, panelSrc.indexOf('\n  }', i) + 4);
      return !/<Button/.test(seg);
    })(),
    '不可用分支里出现了 Button');
}
  check('切记录重判可用性（依赖里有 recordId，不做全局缓存）', /\[collection, recordId\]/.test(panelSrc), '依赖数组没带记录');
  check('整块顶部用 AiSourceMark 而不是自己写一行灰字', /<AiSourceMark/.test(panelSrc) && /from '\.\/AiSourceMark'/.test(panelSrc), '没有复用来源标记');
  check('每条候选行首都有固定的来源标位（「模型」）', /ai-assert-origin/.test(panelSrc) && /模型/.test(panelSrc), '候选行缺来源标位');
  check('默认一条都不勾（初始选中是空数组）', /useState<number\[\]>\(\[\]\)/.test(panelSrc), '默认勾选了');
  check('加入积木走既有 handoff 原语（createSlot），不是自建全局变量', /createSlot/.test(panelSrc) && /features\/handoff\/createSlot/.test(panelSrc), '交接没走 createSlot');
  check('交接带 TTL（过期就当没发生过）', /ttlMs/.test(panelSrc), '缺少 TTL');
  check('回执留在原地说清条数与落点', /ai-assert-receipt/.test(panelSrc) && /BRICK_PHASE_LABEL/.test(panelSrc), '缺少回执');
  check('加入后不清空候选列表（只清最近一次结果的是重新生成时）', !/setResult\(null\)[\s\S]{0,80}setReceipt\(null\)[\s\S]{0,200}steps\.length/.test(panelSrc), '可疑的自动清空');
  check('逐条渲染：kind 中文名 / 主体 / 理由 / 置信度四样都在', ['ai-assert-kind', 'ai-assert-subject', 'ai-assert-reason', 'ai-assert-conf'].every((c) => panelSrc.indexOf(c) >= 0), '候选行缺字段');
  check('kind 一律经过 kindLabelOf（不直接画英文）', !/\{c\.kind\}/.test(panelSrc) && /kindLabelOf\(c\.kind\)/.test(panelSrc), '英文 kind 直接出现在界面上');
}

/* ============================================================
 * 10. 挂载位置 + 样式类名不漂移
 * ============================================================ */
{
  check('RecordDetail 引了 AiAssertionPanel', /import AiAssertionPanel from '\.\/ai\/AiAssertionPanel'/.test(detailSrc), '没挂载');
  check('挂在「响应示例」那一行正下面', /f\.key === 'respExample' && isApis/.test(detailSrc) && /<AiAssertionPanel collection="apis"/.test(detailSrc), '挂载位置不对');
  check('只在接口记录里挂（isApis 判过）', /if \(f\.key === 'respExample' && isApis\)/.test(detailSrc), '非接口记录也会挂');
  /*
 * v1.1.0：旧判据比的是源码里两个字的**文本位置**，那只说明「边界写在面板前面」，
 * 说明不了「面板在边界子树里」。详情改成窗口 + 分区渲染后文本顺序变了，出现假红 ——
 * 而实际结构是：ErrorBoundary 包住 {detailSections.map(renderSection)}，
 * 面板由 renderField 产出，正是分区的内容。
 *
 * 新判据用结构关系，不依赖文本顺序。
 */
check('面板落在 ErrorBoundary 内（炸了只降级这一块）', (() => {
  const hasBoundary = detailSrc.indexOf('<ErrorBoundary') >= 0;
  const hasFallback = /fallback=\{/.test(detailSrc);
  /* 字段区（分区渲染）必须在边界开标签之后 —— 这才是「被包住」 */
  const ebIdx = detailSrc.indexOf('<ErrorBoundary');
  const sectionIdx = detailSrc.indexOf('detailSections.map(renderSection)');
  const sectionsInside = ebIdx >= 0 && sectionIdx > ebIdx;
  /* 面板由 renderField 产出，而 renderField 的输出就是分区内容 */
  const panelInField = /if \(f\.key === 'respExample' && isApis\)/.test(detailSrc) && detailSrc.indexOf('<AiAssertionPanel') >= 0;
  return hasBoundary && hasFallback && sectionsInside && panelInField;
})(), '面板没有落在错误边界内');
  check('面板只传 {collection, id}（响应体由主进程自己读）', /<AiAssertionPanel collection="apis" recordId=\{recordId\}/.test(detailSrc) && !/responseBody|respExample=\{/.test((detailSrc.match(/<AiAssertionPanel[^>]*>/) || [''])[0]), '界面把响应内容传出去了');

  /* 类名写错 esbuild 不报错 —— 这里逐个对一遍 */
  const used = new Set();
  const skippedPrefixes = [];
  for (const m of panelSrc.matchAll(/ai-assert-[a-z0-9-]*[a-z0-9]?-?/g)) {
    const token = m[0];
    if (token.endsWith('-')) skippedPrefixes.push(token);
    else used.add(token);
  }
  const missing = [];
  for (const cls of used) {
    if (cssSrc.indexOf('.' + cls) < 0) missing.push(cls);
  }
  check('组件里用到的每个 ai-assert-* 类在 styles.css 里都有定义', missing.length === 0, missing);
  check('动态拼的三档置信度类也都在 CSS 里', ['high', 'mid', 'low'].every((l) => cssSrc.indexOf('.ai-assert-conf-' + l) >= 0), ['high', 'mid', 'low']);
  check('勾中 / 锁定两种行状态有样式', cssSrc.indexOf('.ai-assert-row.is-picked') >= 0 && cssSrc.indexOf('.ai-assert-row.is-locked') >= 0);
  check('flex 子项留了 min-width: 0（长记录编号 / 长值不会把行顶出去）', /\.ai-assert-receipt-meta\s*\{[^}]*min-width:\s*0/.test(cssSrc) && /\.ai-assert-subject\s*\{[^}]*min-width:\s*0/.test(cssSrc), '缺 min-width');
}

/* ============================================================
 * 11. 登记进套件表（不登记就永远跑不到）
 * ============================================================ */
{
  check("'test-ai-assert-ui.cjs' 已登记进 suites.cjs", /'test-ai-assert-ui\.cjs'/.test(suitesSrc), '没登记');
  check('登记在 unit 数组的末尾（紧跟 test-ai-assert.cjs 之后）', /'test-ai-assert\.cjs'[\s\S]{0,200}'test-ai-assert-ui\.cjs'/.test(suitesSrc), '位置不对');
}

/* ============================================================
 * 汇总
 * ============================================================ */

/* ============================================================
 * v1.3.11：断言建议的「传送门」（方案 4）
 *
 * 用户选定：放面板头部、和「加入积木」并排，且**计数器 > 0 才显示**。
 * 点击 → 跳到「代码生成 → 接口流程（积木）」。
 * ============================================================ */
{
  const panelSrc = fs.readFileSync(PANEL_SRC, 'utf8');
  const detailSrc = fs.readFileSync(DETAIL_SRC, 'utf8');

  check(
    '面板有传送门处理器 goBricks',
    /const goBricks = \(\) =>/.test(panelSrc),
    'no goBricks'
  );
  check(
    '传送门只在勾了候选时出现（sel.length > 0）',
    /\{sel\.length \? \(/.test(panelSrc),
    'no sel.length gate'
  );
  check(
    '传送门写 flowHandoff（kind: api）让代码生成页落到积木视图',
    /setFlowHandoff\(\{ id: recordId, kind: 'api'/.test(panelSrc),
    'no setFlowHandoff'
  );
  check(
    '传送门跳到代码生成页',
    /onNavigate\(\{ type: 'tool', key: 'codegen' \}\)/.test(panelSrc),
    'no onNavigate'
  );
  check(
    'RecordDetail 把 onNavigate 传给了断言面板',
    /<AiAssertionPanel[^>]*onNavigate=\{onNavigate\}/.test(detailSrc),
    'onNavigate not passed'
  );
  check(
    '没点过「加入积木」就点传送门时，先替用户 join 一次',
    /if \(!receipt\) join\(\);/.test(panelSrc),
    'no auto-join fallback'
  );
}

const failed = results.filter((r) => !r.ok);
console.log('===== 断言建议 · 界面纯逻辑 + 接线守卫 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
