'use strict';
/**
 * 「流程模板草稿（AI）」界面侧的纯逻辑 + 接线守卫。
 *
 * 守四块：
 *   1. flowDraftText.ts 的纯逻辑 —— 错误码分层文案、草稿整形不吃 meta、
 *      复制文本第一行写明「模型生成，以人判断为准」、actionId 与 params 都是 JSON 字符串；
 *      v1.7.0 起还有 buildFlowRecordFromDraft：草稿 → flows 记录数据（只认清单里的动作、参数白名单）；
 *      v1.9.0 起接口流程（api）也走它：call 的接口快照（apiName/method/path/headers/body）按白名单保留，
 *      方法大写、headers/body 保留多行文本，至少一条带 path 的 call 才建；
 *   2. AiFlowDraftPanel.tsx 的边界 —— 不 fetch、不 import shared/aiPrompts、不弹 Modal、
 *      只用 useState/useRef/useEffect、复制按钮纯文字、调 aiDraftFlow 且 capKey=flowDraft；
 *      v1.7.0 起唯一写库点是一条 flows 记录，且必须先过页内确认条（不自动保存）；
 *   3. 能力开关 shared/aiConfig 里 flowDraft 真的登记了，关掉时 canCall 为假；
 *   4. CollectionPage（实际列表页在 src/components，不在 src/pages）真的 import 并渲染了面板，
 *      有「AI 草拟流程」入口，按钮顺序是「新增」→「AI 草拟流程」→「更多」（v1.9.0 换位）。
 *
 * 风格同 test-ai-review-ui.cjs：纯静态源码断言 + esbuild 转换后的纯逻辑测试；不依赖 jsdom。
 *
 * **不守**：真实渲染、点击后的 loading 视觉、剪贴板实际内容、面板放进列表页后的布局挤压。
 */

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const AI_DIR = path.join(ROOT, 'src', 'components', 'ai');
const PANEL_SRC = path.join(AI_DIR, 'AiFlowDraftPanel.tsx');
const TEXT_SRC = path.join(AI_DIR, 'flowDraftText.ts');
const EXPLAIN_SRC = path.join(AI_DIR, 'explainText.ts');
const PAGE_SRC = path.join(ROOT, 'src', 'components', 'CollectionPage.tsx');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/** 加载 flowDraftText.ts：依赖的 ./explainText 现场转一份，它只依赖 ../../utils（桩掉 fmtTime） */
function loadFlowDraftText() {
  const explainTs = fs.readFileSync(EXPLAIN_SRC, 'utf8');
  const explainOut = esbuild.transformSync(explainTs, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const explainMod = { exports: {} };
  const explainReq = (id) => {
    if (id === '../../utils') return { fmtTime: () => '2026-12-17 12:00:00' };
    return require(id);
  };
  new Function('require', 'module', 'exports', explainOut.code)(explainReq, explainMod, explainMod.exports);

  const src = fs.readFileSync(TEXT_SRC, 'utf8');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  const req = (id) => {
    if (id === './explainText') return explainMod.exports;
    if (id === '../../../shared/uiActions') return require(path.join(ROOT, 'shared', 'uiActions.js'));
    if (id === '../../../shared/apiActions') return require(path.join(ROOT, 'shared', 'apiActions.js'));
    return require(id);
  };
  new Function('require', 'module', 'exports', out.code)(req, mod, mod.exports);
  return mod.exports;
}

const M = loadFlowDraftText();
const { errorTextOf, normalizeDraft, normalizeFlowDraft, formatParamValue, buildFlowDraftText, buildFlowRecordFromDraft } = M;

/* ============================================================
 * 1. errorTextOf：每个错误码都说清是哪一类、下一步干嘛
 * ============================================================ */
{
  const codes = ['no-description', 'not-configured', 'capability-off', 'parse-failed', 'exception', 'timeout', 'network', 'http-401', 'bad-response'];
  const texts = codes.map((c) => errorTextOf(c));
  check('9 个错误码都有非空 title 与 hint', texts.every((t) => typeof t.title === 'string' && t.title.length > 0 && typeof t.hint === 'string' && t.hint.length > 0), texts);
  const titles = texts.map((t) => t.title);
  check('9 个错误码的 title 各不相同（分层，不都是「出错了」）', new Set(titles).size === titles.length, titles);

  const own = ['no-description', 'capability-off', 'parse-failed', 'exception'];
  const ownTitles = own.map((c) => errorTextOf(c).title);
  check('四个本通道特有的码各有专属标题', new Set(ownTitles).size === 4, ownTitles);
  check('no-description 提示先写一句话描述', /描述|一句话/.test(errorTextOf('no-description').hint), errorTextOf('no-description').hint);
  check('not-configured 指向设置页的 AI 接入', /AI 接入|设置/.test(errorTextOf('not-configured').hint), errorTextOf('not-configured').hint);
  check('capability-off 明确说是「流程模板草稿」这条能力关着', /流程模板草稿/.test(errorTextOf('capability-off').title) && /设置/.test(errorTextOf('capability-off').hint), errorTextOf('capability-off'));
  check('parse-failed 提示再试一次或换模型', /再点一次|再试/.test(errorTextOf('parse-failed').hint) && /模型/.test(errorTextOf('parse-failed').hint), errorTextOf('parse-failed').hint);
  check('exception 提示记下原文并指向主进程', /原文/.test(errorTextOf('exception').hint) && /主进程/.test(errorTextOf('exception').hint), errorTextOf('exception').hint);
  check('未知 code 落到兜底文案，不空不抛', (() => { const t = errorTextOf('weird-zzz'); return typeof t.title === 'string' && t.title.length > 0; })());
}

/* ============================================================
 * 2. normalizeDraft / normalizeFlowDraft：脏数据不炸、失败不吃 meta
 * ============================================================ */
{
  const okRaw = {
    ok: true,
    code: 'ok',
    message: '草拟完了：2 步，只是草稿，不会自动保存',
    draft: {
      name: ' 登录流程 ',
      kind: 'ui',
      pageName: '登录页',
      note: ' 先打开再输入 ',
      steps: [
        { actionId: 'goto', action: '打开地址', params: { url: 'https://example.com' } },
        null,
        'garbage',
        { actionId: 12, action: { x: 1 }, params: ['not', 'object'] },
        { actionId: 'click', action: '点击', params: null }
      ]
    },
    meta: {
      model: 'deepseek-chat',
      ms: 1200,
      hits: '已脱敏 1 处',
      warnings: [' 描述太长，只发了前 2000 个字符 ', '', null]
    }
  };
  const ok = normalizeFlowDraft(okRaw);
  check('成功分支 ok:true 且草稿字段齐全', ok.ok === true && ok.draft && ok.draft.name === '登录流程' && ok.draft.kind === 'ui' && ok.draft.pageName === '登录页' && ok.draft.note === '先打开再输入', ok);
  check('步骤只留对象形状（null / 字符串脏条目被丢掉）', ok.draft.steps.length === 3, ok.draft.steps);
  check('合法步骤的 actionId / action / params 原样带出', ok.draft.steps[0].actionId === 'goto' && ok.draft.steps[0].action === '打开地址' && ok.draft.steps[0].params.url === 'https://example.com', ok.draft.steps[0]);
  check('数字 actionId 转字符串、非对象 params 归空对象', ok.draft.steps[1].actionId === '12' && ok.draft.steps[1].params && Object.keys(ok.draft.steps[1].params).length === 0, ok.draft.steps[1]);
  check('meta 的 model / ms / hits / warnings 都保留且清洗', ok.meta.model === 'deepseek-chat' && ok.meta.ms === 1200 && ok.meta.hits === '已脱敏 1 处' && ok.meta.warnings.length === 1 && ok.meta.warnings[0] === '描述太长，只发了前 2000 个字符', ok.meta);

  const fail = normalizeFlowDraft(
    { ok: false, code: 'parse-failed', message: '没按 JSON 回', draft: null, meta: { hits: '已脱敏 2 处', warnings: ['降级了'] } },
    'ui'
  );
  check('失败分支 code / message / meta 全部保留（hits 与 warnings 不被吞）', fail.ok === false && fail.code === 'parse-failed' && fail.message === '没按 JSON 回' && fail.draft === null && fail.meta.hits === '已脱敏 2 处' && fail.meta.warnings[0] === '降级了', fail);

  const nullish = normalizeFlowDraft(null);
  check('null 输入归 bad-response 且不抛', nullish.ok === false && nullish.code === 'bad-response' && nullish.draft === null, nullish);
  const weird = normalizeFlowDraft('garbage');
  check('非对象输入同样不炸', weird.ok === false && weird.code === 'bad-response', weird);
  const noDraft = normalizeFlowDraft({ ok: true, code: 'ok', message: '成了', draft: null, meta: { model: 'm' } }, 'api');
  check('ok:true 但没带草稿 → bad-response，不编假草稿', noDraft.ok === false && noDraft.code === 'bad-response' && noDraft.draft === null && noDraft.meta.model === 'm', noDraft);
  const apiDraft = normalizeDraft({ name: '调登录', kind: 'api', steps: [] }, 'ui');
  check('normalizeDraft 尊重草稿自己的 kind=api', apiDraft && apiDraft.kind === 'api', apiDraft);
  const fallback = normalizeDraft({ name: '没写 kind', kind: 'weird' }, 'api');
  check('草稿 kind 不认识时回落 fallbackKind', fallback && fallback.kind === 'api', fallback);
  check('normalizeDraft 非对象返回 null', normalizeDraft(null) === null && normalizeDraft([]) === null && normalizeDraft('x') === null);
}

/* ============================================================
 * 3. formatParamValue / buildFlowDraftText：复制出去的纯文本
 * ============================================================ */
{
  check('formatParamValue 字符串原样、对象转 JSON', formatParamValue('abc') === 'abc' && formatParamValue({ a: 1 }) === '{"a":1}' && formatParamValue([1, 2]) === '[1,2]', [formatParamValue('abc'), formatParamValue({ a: 1 })]);
  check('formatParamValue(undefined) 给空串', formatParamValue(undefined) === '');
  check('formatParamValue 循环引用对象不炸', (() => { const x = {}; x.self = x; try { return typeof formatParamValue(x) === 'string'; } catch { return false; } })());

  const text = buildFlowDraftText({
    draft: {
      name: '登录流程',
      kind: 'ui',
      pageName: '登录页',
      note: '先打开再输入',
      steps: [
        { actionId: 'goto', action: '打开地址', params: { url: 'https://example.com/a?x=1', timeout: 3000 } },
        { actionId: 'click', action: '点击元素', params: {} }
      ]
    },
    meta: { model: 'deepseek-chat', ms: 1500, hits: '已脱敏 1 处', warnings: ['只发了前 2000 个字符'] }
  });
  const lines = text.split('\n');
  check('复制文本第一行含「模型生成，以人判断为准」', /^模型生成，以人判断为准/.test(lines[0]), lines[0]);
  check('复制文本第一行同时写明只是草稿、不会自动保存', /只是草稿/.test(lines[0]) && /不会自动保存/.test(lines[0]), lines[0]);
  check('复制文本写清流程名 / 类型 / 页面 / 备注', /流程名：登录流程/.test(text) && /类型：UI 流程（ui）/.test(text) && /页面：登录页/.test(text) && /备注：先打开再输入/.test(text), text);
  check('复制文本带模型 / 耗时 / 脱敏摘要 / 提醒', /模型：deepseek-chat/.test(text) && /耗时：1500ms/.test(text) && /外发前已脱敏：已脱敏 1 处/.test(text) && /提醒：只发了前 2000 个字符/.test(text), text);
  check('actionId 用 JSON.stringify 写进复制文本', text.includes('actionId=' + JSON.stringify('goto')) && text.includes('actionId=' + JSON.stringify('click')), text);
  check('params 用 JSON.stringify 写进复制文本（含嵌套值也要完整）', text.includes('参数：' + JSON.stringify({ url: 'https://example.com/a?x=1', timeout: 3000 })), text);
  check('空参数步骤写成 {} 而不是省略', text.includes('2. actionId=' + JSON.stringify('click')) && text.includes('参数：{}'), text);

  const apiText = buildFlowDraftText({ draft: { name: '', kind: 'api', pageName: '', note: '', steps: [] }, meta: {} });
  check('api 类型文案写「接口流程（api）」', /类型：接口流程（api）/.test(apiText), apiText);
  check('空名称 / 页面 / 备注都有占位，不留空荡荡的冒号', /流程名：\(未命名\)/.test(apiText) && /页面：\(未指定\)/.test(apiText) && /备注：\(无\)/.test(apiText), apiText);
  check('没有步骤时写「模型没拆出可用的步骤」而不是空白', /步骤（0 步）/.test(apiText) && /模型没拆出可用的步骤/.test(apiText), apiText);
  check('没有 meta 时也不写「模型：」空行、不抛', !/模型：/.test(apiText) && !/耗时：/.test(apiText), apiText);

  const specialText = buildFlowDraftText({ draft: { name: 'x', kind: 'ui', pageName: '', note: '', steps: [{ actionId: 'cl"ick\\x', action: '点"击', params: { q: 'a"b' } }] }, meta: {} });
  check('actionId 含引号 / 反斜杠时仍按 JSON 规则转义', specialText.includes('actionId=' + JSON.stringify('cl"ick\\x')), specialText);
  check('params 里的引号也按 JSON 转义', specialText.includes('参数：' + JSON.stringify({ q: 'a"b' })), specialText);

  check('buildFlowDraftText(null) 不炸，仍以免责声明打头', (() => { const t = buildFlowDraftText(null); return /^模型生成，以人判断为准/.test(t) && /没有可复制的草稿/.test(t); })());
}

/* ============================================================
 * 1b. buildFlowRecordFromDraft：草稿 → flows 记录数据（v1.7.0）
 * ============================================================ */
{
  const uiDraft = {
    name: ' 登录流程 ',
    kind: 'ui',
    pageName: ' 登录页 ',
    note: ' 先打开再输入 ',
    steps: [
      { actionId: 'goto', action: '打开地址', params: { url: ' https://example.com ', unknownKey: 'x' } },
      { actionId: 'made-up-action', action: '模型编的', params: {} },
      { actionId: 'click', action: '点击元素', params: { el: ' 登录按钮 ' } }
    ]
  };
  const ok = buildFlowRecordFromDraft(uiDraft);
  check('ui 草稿能产出 ok:true 且 stepCount=2（未知动作丢掉）', ok.ok === true && ok.stepCount === 2, ok);
  check('流程名去空白，空名回落「AI 草稿流程」', ok.ok === true && ok.name === '登录流程', ok.ok && ok.name);
  const emptyName = buildFlowRecordFromDraft({ name: '  ', kind: 'ui', pageName: '', note: '', steps: [{ actionId: 'goto', params: { url: '/x' } }] });
  check('name 为空时回落「AI 草稿流程」', emptyName.ok === true && emptyName.name === 'AI 草稿流程' && emptyName.data.name === 'AI 草稿流程', emptyName);
  check('data 是 flows 记录应有的形状（kind:ui / pageId 空 / pomMode:none / 其余空串）',
    ok.ok === true && ok.data.kind === 'ui' && ok.data.pageId === '' && ok.data.pomMode === 'none' && ok.data.pomClass === '' && ok.data.pomVar === '' && ok.data.pageName === '登录页' && ok.data.note === '先打开再输入', ok.ok && ok.data);
  check('data.steps 是 JSON 字符串，只含 actionId 与 params',
    ok.ok === true && typeof ok.data.steps === 'string' && (() => {
      const arr = JSON.parse(ok.data.steps);
      return Array.isArray(arr) && arr.length === 2 && arr[0].actionId === 'goto' && arr[1].actionId === 'click'
        && arr[0].params.url === 'https://example.com' && arr[0].params.unknownKey === undefined && arr[1].params.el === '登录按钮'
        && Object.keys(arr[0]).join(',') === 'actionId,params';
    })(), ok.ok && ok.data.steps);

  /* ---- v1.9.0：接口流程（api）也能按草稿新建 ---- */
  const apiDraft = buildFlowRecordFromDraft({
    name: ' 调登录接口 ',
    kind: 'api',
    pageName: '',
    note: ' 先登录 ',
    steps: [
      { actionId: 'goto', params: { url: '/a' } },
      {
        actionId: 'call',
        params: {
          apiId: '（示例接口）', as: ' resp ', apiName: ' 登录接口 ', method: 'post',
          path: ' /api/login ', headers: 'Content-Type: application/json\r\n\r\nX-Trace:   abc ', body: '{\r\n  "username": "demo"\r\n}',
          apiRecord: { method: 'DELETE' }, snapshot: { path: '/evil' }, unknownKey: 'x', extra: 'y'
        }
      },
      { actionId: 'made-up-action', params: {} }
    ]
  });
  check('api 草稿产出 ok:true（ui 的 goto 丢掉，只留 apiActions 里的 call）', apiDraft.ok === true && apiDraft.stepCount === 1 && apiDraft.name === '调登录接口', apiDraft);
  check('api 记录形状：kind:api / baseUrl 空 / testName 空 / note 去空白', apiDraft.ok === true && apiDraft.data.kind === 'api' && apiDraft.data.baseUrl === '' && apiDraft.data.testName === '' && apiDraft.data.note === '先登录' && apiDraft.data.name === '调登录接口'
    && Object.keys(apiDraft.data).sort().join(',') === 'baseUrl,kind,name,note,steps,testName', apiDraft.ok && apiDraft.data);
  check('api 记录 steps 是 JSON 字符串，只含 actionId 与 params', apiDraft.ok === true && typeof apiDraft.data.steps === 'string' && (() => {
    const arr = JSON.parse(apiDraft.data.steps);
    return Array.isArray(arr) && arr.length === 1 && Object.keys(arr[0]).join(',') === 'actionId,params' && arr[0].actionId === 'call';
  })(), apiDraft.ok && apiDraft.data.steps);
  check('call 快照字段保留：apiName 去空白 / as 去空白 / method 转大写 / path 去空白', apiDraft.ok === true && (() => {
    const p = JSON.parse(apiDraft.data.steps)[0].params;
    return p.apiId === '（示例接口）' && p.as === 'resp' && p.apiName === '登录接口' && p.method === 'POST' && p.path === '/api/login';
  })(), apiDraft.ok && JSON.parse(apiDraft.data.steps)[0].params);
  check('headers 规整成多行文本（去空行、逐行去空白、CRLF 统一成 LF）', apiDraft.ok === true && JSON.parse(apiDraft.data.steps)[0].params.headers === 'Content-Type: application/json\nX-Trace:   abc', apiDraft.ok && JSON.stringify(JSON.parse(apiDraft.data.steps)[0].params.headers));
  check('body 保留多行原文（不压空格，只统一换行符、去首尾空白）', apiDraft.ok === true && JSON.parse(apiDraft.data.steps)[0].params.body === '{\n  "username": "demo"\n}', apiDraft.ok && JSON.stringify(JSON.parse(apiDraft.data.steps)[0].params.body));
  check('快照白名单外 / 嵌套对象（apiRecord / snapshot / unknownKey / extra）一律丢掉', apiDraft.ok === true && (() => {
    const p = JSON.parse(apiDraft.data.steps)[0].params;
    return !('apiRecord' in p) && !('snapshot' in p) && !('unknownKey' in p) && !('extra' in p);
  })(), apiDraft.ok && Object.keys(JSON.parse(apiDraft.data.steps)[0].params));

  const apiDraftBadMethod = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '/a', method: 'FETCH' } }] });
  check('认不出的 method 回落 GET；没给 method 也补 GET', buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '/a', method: 'FETCH' } }] }).ok === true
    && JSON.parse(apiDraftBadMethod.data.steps)[0].params.method === 'GET', apiDraftBadMethod.ok && apiDraftBadMethod.data.steps);
  const apiNoMethod = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '/a' } }] });
  check('call 只给了 path 时 method 补 GET', apiNoMethod.ok === true && JSON.parse(apiNoMethod.data.steps)[0].params.method === 'GET', apiNoMethod.ok && apiNoMethod.data.steps);

  const apiArrayHeaders = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '/a', headers: [{ k: 'Accept', v: 'application/json' }, { name: 'X-A', value: '1' }, { k: '' }] } }] });
  check('快照里 headers 给数组（[{k,v}]）时拼回多行文本', apiArrayHeaders.ok === true && JSON.parse(apiArrayHeaders.data.steps)[0].params.headers === 'Accept: application/json\nX-A: 1', apiArrayHeaders.ok && JSON.parse(apiArrayHeaders.data.steps)[0].params.headers);
  const apiEmptySnap = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '/a', headers: '   ', body: '  ', apiName: { bad: 1 }, apiId: { bad: 1 } } }] });
  check('空 / 对象快照值丢掉，不写进记录', apiEmptySnap.ok === true && (() => { const p = JSON.parse(apiEmptySnap.data.steps)[0].params; return !('headers' in p) && !('body' in p) && !('apiName' in p) && !('apiId' in p) && p.path === '/a' && p.method === 'GET'; })(), apiEmptySnap.ok && JSON.parse(apiEmptySnap.data.steps)[0].params);

  const apiNoPath = buildFlowRecordFromDraft({
    name: 'x', kind: 'api', pageName: '', note: '',
    steps: [{ actionId: 'call', params: { apiId: 'p1', as: 'resp', method: 'POST', apiId2: 'x' } }, { actionId: 'assert-status', params: { from: 'resp', code: '200' } }]
  });
  check('没带 path 的 call 不写进记录；剩下 assert-status 但没接口调用 → 拒绝（no-api-snapshot）并说清缺请求地址',
    apiNoPath.ok === false && apiNoPath.code === 'no-api-snapshot' && /path|请求地址/.test(apiNoPath.message), apiNoPath);
  const apiOnlyAssert = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'assert-status', params: { from: 'resp', code: '200' } }] });
  check('只有断言、没有 call 的 api 草稿也拒绝（no-api-snapshot）', apiOnlyAssert.ok === false && apiOnlyAssert.code === 'no-api-snapshot', apiOnlyAssert);
  const apiBlankPath = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'call', params: { path: '   ', method: 'GET' } }] });
  check('path 只有空白当没给 → 拒绝（no-known-steps：call 被剔掉后一步不剩）', apiBlankPath.ok === false && apiBlankPath.code === 'no-known-steps', apiBlankPath);
  const apiUnknownOnly = buildFlowRecordFromDraft({ name: 'x', kind: 'api', pageName: '', note: '', steps: [{ actionId: 'goto', params: { url: '/a' } }, { actionId: 'click', params: {} }] });
  check('api 草稿里只有 ui 动作 → 全丢，拒绝（no-known-steps）', apiUnknownOnly.ok === false && apiUnknownOnly.code === 'no-known-steps', apiUnknownOnly);
  const apiMulti = buildFlowRecordFromDraft({
    name: '两步接口', kind: 'api', pageName: '', note: '',
    steps: [
      { actionId: 'call', params: { as: 'loginResp', method: 'post', path: '/api/login', body: '{"u":"a"}' } },
      { actionId: 'extract-json', params: { from: 'loginResp', path: '$.data.token', as: 'token' } },
      { actionId: 'assert-status', params: { from: 'loginResp', code: '200' } }
    ]
  });
  check('api 多步：call + extract-json + assert-status 都能过（extract-json 的 path 照收）', apiMulti.ok === true && apiMulti.stepCount === 3 && (() => {
    const arr = JSON.parse(apiMulti.data.steps);
    return arr[1].actionId === 'extract-json' && arr[1].params.path === '$.data.token' && arr[2].params.code === '200';
  })(), apiMulti.ok && apiMulti.data.steps);
  const noSteps = buildFlowRecordFromDraft({ name: 'x', kind: 'ui', pageName: '', note: '', steps: [] });
  check('空步骤草稿拒绝（no-known-steps），不建空壳流程', noSteps.ok === false && noSteps.code === 'no-known-steps', noSteps);
  const unknownOnly = buildFlowRecordFromDraft({ name: 'x', kind: 'ui', pageName: '', note: '', steps: [{ actionId: 'nope', params: {} }, { actionId: '', params: {} }] });
  check('全是未知动作时拒绝（no-known-steps）', unknownOnly.ok === false && unknownOnly.code === 'no-known-steps', unknownOnly);
  check('null / 非对象草稿拒绝（no-steps）且不抛', (() => { const a = buildFlowRecordFromDraft(null); const b = buildFlowRecordFromDraft('x'); return a.ok === false && a.code === 'no-steps' && b.ok === false && b.code === 'no-steps'; })());
  const dirty = buildFlowRecordFromDraft({
    name: '脏参数', kind: 'ui', pageName: '', note: '',
    steps: [{ actionId: 'goto', params: { url: { nested: 1 }, extra: 1 } }, { actionId: 'click', params: { el: '' } }]
  });
  check('对象值 / 空白字符串参数丢掉，不写进记录', dirty.ok === true && (() => {
    const arr = JSON.parse(dirty.data.steps);
    return arr.length === 2 && Object.keys(arr[0].params).length === 0 && Object.keys(arr[1].params).length === 0;
  })(), dirty.ok && dirty.data.steps);

  const many = [];
  for (let i = 0; i < 40; i += 1) many.push({ actionId: 'goto', params: { url: '/p' + i } });
  const capped = buildFlowRecordFromDraft({ name: '长流程', kind: 'ui', pageName: '', note: '', steps: many });
  check('超过 30 步的截到 30 步（FLOW_RECORD_MAX_STEPS）', capped.ok === true && capped.stepCount === 30 && JSON.parse(capped.data.steps).length === 30, capped.ok && capped.stepCount);

  const fromNormalized = normalizeFlowDraft({ ok: true, code: 'ok', message: '', draft: uiDraft, meta: {} });
  const viaNormalized = buildFlowRecordFromDraft(fromNormalized.draft);
  check('normalizeFlowDraft 产出的草稿可直接喂给 buildFlowRecordFromDraft', viaNormalized.ok === true && viaNormalized.stepCount === 2, viaNormalized.ok && viaNormalized.stepCount);
}

/* ============================================================
 * 4. 组件源码边界：不走裸网、不弹窗、只用三个基础钩子、唯一写库点要确认
 * ============================================================ */
{
  const panel = fs.readFileSync(PANEL_SRC, 'utf8');
  const textMod = fs.readFileSync(TEXT_SRC, 'utf8');

  for (const [name, src] of [['AiFlowDraftPanel', panel], ['flowDraftText', textMod]]) {
    check(name + ' 不出现 fetch', !/\bfetch\b/.test(src));
    check(name + ' 不 import shared/aiPrompts', !/shared\/aiPrompts|aiPrompts\.js/.test(src));
    check(name + ' 不弹 Modal', !/\bModal\b/.test(src));
  }
  check('flowDraftText 纯逻辑模块不含任何写库调用', !/saveRecord|\brecords:|\bapi\.(save|create|update|delete|persist)/.test(textMod));
  check('AiFlowDraftPanel 唯一的写库调用是 api.saveRecord（且只写 flows）', (() => {
    const saves = panel.match(/\bapi\.(saveRecord|createRecord|updateRecord|deleteRecord|save|create|update|delete|persist)\b/g) || [];
    return saves.length === 1 && saves[0] === 'api.saveRecord'
      && /await api\.saveRecord\(\{\s*collection:\s*'flows',\s*data:\s*build\.data,\s*tags:\s*\[\]\s*\}\)/.test(panel);
  })(), panel.match(/\bapi\.\w*[Ss]ave\w*\([^)]*\)/g));
  check('写库发生在「确认新建」处理函数 confirmCreate 里，而不是 run() 草拟后自动写', (() => {
    const fnAt = panel.indexOf('async function confirmCreate()');
    const saveAt = panel.indexOf("api.saveRecord({ collection: 'flows'");
    const runAt = panel.indexOf('async function run()');
    const confirmAt = panel.indexOf('async function run()') >= 0 ? panel.indexOf('async function confirmCreate()') : -1;
    return fnAt > 0 && saveAt > fnAt && runAt > 0 && saveAt > runAt && confirmAt > runAt
      && panel.slice(runAt, confirmAt).indexOf('saveRecord') < 0;
  })());
  check('新建前必须经过页内确认条：三态 confirming / creating / created', /const \[confirming, setConfirming\] = useState\(false\);/.test(panel) && /const \[creating, setCreating\] = useState\(false\);/.test(panel) && /const \[created, setCreated\] = useState\(false\);/.test(panel));
  check('「按草稿新建流程…」按钮只切到确认态，不直接写库', /<Button size="small" onClick=\{\(\) => setConfirming\(true\)\}>\s*按草稿新建流程…\s*<\/Button>/.test(panel));
  check('确认条文案写清将新建的流程名、步数、写入后的可见性', /将新建流程模板「\{draftBuild\.name\}」（\{draftBuild\.stepCount\} 步）。写入后可在列表里查看、编辑或删除。/.test(panel));
  check('确认条有「确认新建」（loading=creating）与「取消」两个按钮',
    /<Button size="small" type="primary" loading=\{creating\} onClick=\{confirmCreate\}>\s*确认新建\s*<\/Button>/.test(panel)
    && /onClick=\{\(\) => setConfirming\(false\)\}[\s\S]{0,120}取消/.test(panel));
  check('confirmCreate 用 createBusy 防连点（进入先判、finally 复位）', /const createBusy = useRef\(false\);/.test(panel) && /if \(createBusy\.current\) return;/.test(panel) && /createBusy\.current = true;/.test(panel) && /createBusy\.current = false;/.test(panel));
  check('写库前用 buildFlowRecordFromDraft 再算一遍，不 ok 就 toast 警告并收起确认条', /const build = buildFlowRecordFromDraft\(cur\);/.test(panel) && /if \(!build\.ok\)\s*\{[\s\S]{0,120}toast\(build\.message, 'warning'\);[\s\S]{0,60}setConfirming\(false\);[\s\S]{0,20}return;/.test(panel));
  check('新建成功：setCreated(true) + toast 带流程名', /setCreated\(true\);/.test(panel) && /toast\('已新建流程模板「' \+ build\.name \+ '」'\);/.test(panel));
  check('新建失败：toast 报错并保留确认条（不 setCreated）', /catch \(e: any\) \{\s*toast\('新建流程失败：' \+ \(e && e\.message \? e\.message : String\(e\)\), 'error'\);/.test(panel));
  check('created 之后不再给「按草稿新建流程…」按钮，改为提示已新建', /created \? \(\s*<span style=\{\{ fontWeight: 600 \}\}>\s*已新建流程模板「\{draftBuild\.name\}」/.test(panel));
  check('build 不 ok（例如接口草稿缺 path）时不给新建按钮，改为展示 build 的 message', /draftBuild && draftBuild\.ok \? \(/.test(panel) && /draftBuild \? draftBuild\.message : ''/.test(panel));
  check('v1.9.0：面板里能切草拟类型（Segmented：UI 流程 / 接口流程），kind 是 state 不是只读 props', /const \[kind, setKind\] = useState<FlowDraftKind>\(props\.kind === 'api' \? 'api' : 'ui'\);/.test(panel)
    && /<Segmented\b/.test(panel) && /onChange=\{\(v\) => setKind\(v === 'api' \? 'api' : 'ui'\)\}/.test(panel)
    && /label: 'UI 流程', value: 'ui'/.test(panel) && /label: '接口流程', value: 'api'/.test(panel), (panel.match(/<Segmented[\s\S]{0,220}/) || [''])[0]);
  check('接口草稿的确认新建文案不再写「接口流程只能复制」之类拒绝字眼', !/暂不支持|只能复制|手动新建/.test(panel) && !/接口流程草稿暂时不支持/.test(textMod));
  check('新草稿 / 换流程类型时重置 confirming 与 created', (panel.match(/setConfirming\(false\);\s*setCreated\(false\);/g) || []).length >= 2);
  check('props 有 onCreated 回调，成功后调用且刷新失败不影响结果', /onCreated\?: \(\) => void \| Promise<void>;/.test(panel) && /if \(props\.onCreated\) await props\.onCreated\(\);/.test(panel) && /\/\* 刷新失败不影响已写入的结果/.test(panel));
  check('没有用 Modal.confirm 之类的弹窗兜底', !/confirm\(/.test(panel.replace(/confirming|confirmCreate|confirming/g, '')) && !/Modal\./.test(panel));

  check('AiFlowDraftPanel 调 api.aiDraftFlow', /api\.aiDraftFlow\(/.test(panel));
  check('aiDraftFlow 入参含 description / kind / pageName', /api\.aiDraftFlow\(\{\s*description:\s*desc,\s*kind,\s*pageName\s*\}\)/.test(panel), (panel.match(/api\.aiDraftFlow\([^)]*\)/) || [''])[0]);
  check('capKey 是 flowDraft（常量 + canCall / capabilityInfo 都用它）', /const CAP_KEY = 'flowDraft';/.test(panel) && /canCall\(cfg, CAP_KEY\)/.test(panel) && /capabilityInfo\(CAP_KEY\)/.test(panel));
  check('从 shared/aiConfig 引入 canCall / capabilityInfo / describeState', /import\s*\{[^}]*canCall[^}]*capabilityInfo[^}]*describeState[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/shared\/aiConfig'/.test(panel), (panel.match(/import[\s\S]{0,160}shared\/aiConfig[^;]*;/) || [''])[0]);
  check('canCall 为假时渲染 AiUnavailableHint', /<AiUnavailableHint/.test(panel) && /describeState\(cfg/.test(panel) && /if \(avail !== 'yes'\)/.test(panel));
  check('未知状态返回 null（没配不画灰按钮）', /if \(avail === 'unknown'\) return null;/.test(panel));
  check('挂了配置变化订阅：subscribeAiConfigChanged + aiConfigVersion', /subscribeAiConfigChanged\(/.test(panel) && /aiConfigVersion\(\)/.test(panel));
  check('effect 依赖里含 cfgVer（配置版本变化时重查）', /\}, \[cfgVer\]\);/.test(panel));
  check('点按钮前先 await api.aiConfig() 再判 canCall', (() => { const runAt = panel.indexOf('async function run()'); if (runAt < 0) return false; const body = panel.slice(runAt); const cfgAt = body.indexOf('await api.aiConfig()'); const draftAt = body.indexOf('api.aiDraftFlow('); return cfgAt > 0 && draftAt > cfgAt && /canCall\(cfg, CAP_KEY\)/.test(body.slice(cfgAt, draftAt)); })());
  check('busy 用 useRef 防连点', /const busy = useRef\(false\);/.test(panel) && /if \(busy\.current\) return;/.test(panel) && /busy\.current = true;/.test(panel) && /busy\.current = false;/.test(panel));
  check('空描述不发请求：按钮禁用 + run 内再拦一道', /disabled=\{!hasDesc\}/.test(panel) && /const desc = description\.trim\(\);/.test(panel) && /if \(!desc\)\s*\{[\s\S]{0,160}return;/.test(panel));
  check('只用 useState / useRef / useEffect 三个钩子', /import React, \{ useEffect, useRef, useState \} from 'react';/.test(panel) && !/\b(useMemo|useCallback|useReducer|useLayoutEffect|useDeferredValue|useContext)\b/.test(panel));
  check('输入框用 antd 的 Input.TextArea（一句描述）', /<Input\.TextArea/.test(panel) && /aria-label="流程描述"/.test(panel));
  check('按钮文案「让模型草拟」', />\s*让模型草拟\s*<\/Button>/.test(panel));
  check('界面明确写出「草稿不会自动保存，确认后才写入流程模板」', panel.includes('草稿不会自动保存；逐条核对无误后，点下方按钮并在确认条里确认才会写入流程模板。'));
  check('展示 draft 的名称 / 类型 / 页面 / 备注', /draft\.name/.test(panel) && /draft\.kind/.test(panel) && /draft\.pageName/.test(panel) && /draft\.note/.test(panel));
  check('逐步展示 actionId + action + params 键值对', /s\.actionId/.test(panel) && /s\.action\b/.test(panel) && /Object\.keys\(s\.params\)/.test(panel) && /formatParamValue\(s\.params\[k\]\)/.test(panel));
  check('展示 meta.hits（外发前已脱敏）与 meta.warnings', /meta\.hits/.test(panel) && /meta\.warnings/.test(panel) && /外发前已脱敏/.test(panel) && /warnings\.map/.test(panel));
  check('失败分层的 title / message 原文 / hint 都渲染', /errText\.title/.test(panel) && /result\.message/.test(panel) && /errText\.hint/.test(panel));
  check('有「复制草稿」纯文字按钮（无图标）', (() => { const m = /<Button\b[^>]*onClick=\{copyDraft\}[^>]*>\s*复制草稿\s*<\/Button>/.exec(panel); return !!m && !/\bicon=/.test(m[0]); })(), (panel.match(/<Button[^>]*copyDraft[^>]*>[\s\S]{0,30}?<\/Button>/) || [''])[0]);
  check('复制走 api.copy(text, false) 且带 toast 成功/失败提示', /await api\.copy\(text, false\)/.test(panel) && /toast\('草稿文本已复制'\)/.test(panel) && /toast\('复制失败：'/.test(panel));
  check('复制文本由 buildFlowDraftText 生成（带 meta）', /buildFlowDraftText\(\{\s*draft,\s*meta\s*\}\)/.test(panel));
  check('没有 CopyOutlined 图标混进复制按钮', !/CopyOutlined/.test(panel));
}

/* ============================================================
 * 5. 能力开关：shared/aiConfig 里 flowDraft 登记了，关掉时 canCall 为假
 * ============================================================ */
{
  const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));
  check('shared/aiConfig 的能力清单里有 flowDraft', aiCfg.CAPABILITY_KEYS.includes('flowDraft'));
  check('capabilityInfo(flowDraft) 给出中文名与位置说明', (() => { const info = aiCfg.capabilityInfo('flowDraft'); return !!info && info.label === '流程模板草稿' && /AI 草拟流程/.test(info.hint); })());
  const base = { enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen', hasKey: false };
  check('总开关开着 / 没单独关时 canCall(cfg, flowDraft) 为真', aiCfg.canCall(base, 'flowDraft') === true);
  check('flowDraft 显式关掉时 canCall 为假（但总配置 canCall 仍为真）', aiCfg.canCall(Object.assign({}, base, { capabilities: { flowDraft: { enabled: false } } }), 'flowDraft') === false && aiCfg.canCall(Object.assign({}, base, { capabilities: { flowDraft: { enabled: false } } })) === true);
  check('总开关关掉时 canCall 为假', aiCfg.canCall(Object.assign({}, base, { enabled: false }), 'flowDraft') === false);
  check('mockApi 有 aiDraftFlow 通道桩（契约对齐，不改后端）', /aiDraftFlow:\s*async/.test(fs.readFileSync(path.join(ROOT, 'src', 'mockApi.ts'), 'utf8')));
  check('preload 暴露 aiDraftFlow（后端通道已就绪，前端才敢调）', /aiDraftFlow:\s*\(payload\)\s*=>\s*invoke\('ai:draftFlow', payload\)/.test(fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8')));
}

/* ============================================================
 * 6. CollectionPage 接线：import、渲染、入口按钮、原有按钮顺序未动
 * ============================================================ */
{
  check('实际列表页在 src/components/CollectionPage.tsx（不是 src/pages）', fs.existsSync(PAGE_SRC) && !fs.existsSync(path.join(ROOT, 'src', 'pages', 'CollectionPage.tsx')));
  const page = fs.readFileSync(PAGE_SRC, 'utf8');
  check('CollectionPage 静态 import AiFlowDraftPanel', /import AiFlowDraftPanel from '\.\/ai\/AiFlowDraftPanel';/.test(page));
  check('新增一个布尔 state flowDraftOpen 控制显隐', /const \[flowDraftOpen, setFlowDraftOpen\] = useState\(false\);/.test(page));
  check('只在流程模板集合（conf.key === flows）显示入口', /conf\.key === 'flows' \? \([\s\S]{0,320}AI 草拟流程[\s\S]{0,80}\) : null/.test(page), 'entry not gated by flows');
  check('入口按钮文案是「AI 草拟流程」，点击切换 state（可展开可收起）', /<Button\b[^>]*onClick=\{\(\) => setFlowDraftOpen\(\(v\) => !v\)\}[^>]*>[\s\S]{0,40}?AI 草拟流程[\s\S]{0,20}?<\/Button>/.test(page), (page.match(/<Button[\s\S]{0,240}AI 草拟流程[\s\S]{0,20}?<\/Button>/) || [''])[0]);
  check('页内 inline 渲染 AiFlowDraftPanel（kind="ui" pageName="" + onCreated 刷新），受 flowDraftOpen 控制', /conf\.key === 'flows' && flowDraftOpen \? \(\s*<AiFlowDraftPanel\s+kind="ui"\s+pageName=""\s+onCreated=\{async \(\) => \{\s*await loadAll\(\);\s*onCounts\(\);\s*\}\}\s*\/>\s*\) : null/.test(page), (page.match(/conf\.key === 'flows' && flowDraftOpen[\s\S]{0,220}/) || [''])[0]);
  check('AiFlowDraftPanel 没有放进弹窗/抽屉里（就是页内直接渲染）', !new RegExp('<Modal[^>]*>[\\s\\S]{0,400}<AiFlowDraftPanel').test(page));

  // 只看 PageShell 的 actions 区块，别被注释 / 其它位置出现的同名文字带偏
  const actionsAt = page.indexOf('actions={');
  const statusAt = page.indexOf('status={', actionsAt);
  const actionsBlock = actionsAt >= 0 && statusAt > actionsAt ? page.slice(actionsAt, statusAt) : '';
  /*
   * v1.16.0：缺陷台账走「快速新建」，按钮文案对 bugs 是「新建缺陷」，其它集合仍是「新增」；
   * 绑定（onClick={openCreate} / PlusOutlined）没动，原本的「新增」形状继续认。
   */
  const plusAt = actionsBlock.search(/type="primary" icon=\{<PlusOutlined \/>\} onClick=\{openCreate\}>\s*(?:\{conf\.key === 'bugs' \? '新建缺陷' : '新增'\}|新增)\s*<\/Button>/);
  const moreAt = actionsBlock.indexOf('icon={<MoreOutlined />} aria-label="更多操作" title="更多操作"');
  const entryAt = actionsBlock.indexOf('AI 草拟流程', plusAt >= 0 ? plusAt : 0);
  check('原有「新增」按钮文案与绑定原样还在', plusAt >= 0);
  check('原有「更多」按钮（Dropdown 里的 MoreOutlined）原样还在', moreAt >= 0 && /<Dropdown[\s\S]{0,250}menu=\{\{ items: headerMenuItems, onClick: runHeaderMenuClick \}\}/.test(actionsBlock));
  check('v1.9.0 按钮换位：新增 → AI 草拟流程 → 更多（草拟按钮与更多互换）', plusAt >= 0 && entryAt > plusAt && moreAt > entryAt, { plusAt, entryAt, moreAt });
  check('工具行 / 原布局锚点未动（collection-tools 与 COLLECTION_TOOLS_H 还在且传给 Table）', /<div className="collection-tools">/.test(page) && /const COLLECTION_TOOLS_H = \d+;/.test(page) && /offsetHeader: COLLECTION_TOOLS_H/.test(page));
  check('CollectionPage 没有 import shared/aiPrompts，也没新直接调 aiDraftFlow（都收在面板里）', !/aiPrompts/.test(page) && !/aiDraftFlow/.test(page));
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 第二批只读 AI · 流程模板草稿界面 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
