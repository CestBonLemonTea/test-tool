'use strict';
/**
 * 「流程模板草稿（只读 AI）」界面侧的纯逻辑 + 接线守卫。
 *
 * 守四块：
 *   1. flowDraftText.ts 的纯逻辑 —— 错误码分层文案、草稿整形不吃 meta、
 *      复制文本第一行写明「模型生成，以人判断为准」、actionId 与 params 都是 JSON 字符串；
 *   2. AiFlowDraftPanel.tsx 的边界 —— 只读（无写库接口 / 无 fetch / 不 import shared/aiPrompts）、
 *      不弹 Modal、只用 useState/useRef/useEffect、复制按钮纯文字、调 aiDraftFlow 且 capKey=flowDraft；
 *   3. 能力开关 shared/aiConfig 里 flowDraft 真的登记了，关掉时 canCall 为假；
 *   4. CollectionPage（实际列表页在 src/components，不在 src/pages）真的 import 并渲染了面板，
 *      有「AI 草拟流程」入口，且原有「新增」→「更多」按钮顺序没被动过。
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
    return require(id);
  };
  new Function('require', 'module', 'exports', out.code)(req, mod, mod.exports);
  return mod.exports;
}

const M = loadFlowDraftText();
const { errorTextOf, normalizeDraft, normalizeFlowDraft, formatParamValue, buildFlowDraftText } = M;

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
 * 4. 组件源码边界：只读、不走裸网、不弹窗、只用三个基础钩子
 * ============================================================ */
{
  const panel = fs.readFileSync(PANEL_SRC, 'utf8');
  const textMod = fs.readFileSync(TEXT_SRC, 'utf8');
  const both = [['AiFlowDraftPanel', panel], ['flowDraftText', textMod]];

  for (const [name, src] of both) {
    check(name + ' 不写库（无 saveRecord / records:）', !/saveRecord|\brecords:/.test(src));
    check(name + ' 不出现 fetch', !/\bfetch\b/.test(src));
    check(name + ' 不 import shared/aiPrompts', !/shared\/aiPrompts|aiPrompts\.js/.test(src));
    check(name + ' 不弹 Modal', !/\bModal\b/.test(src));
  }
  check('AiFlowDraftPanel 不直接调任何写库 API（save/create/update/delete/persist）', !/\bapi\.(save|create|update|delete|persist|import|sync)/i.test(panel));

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
  check('界面明确写出「只是草稿，不会自动保存」', panel.includes('只是草稿，不会自动保存'));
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
  check('页内 inline 渲染 AiFlowDraftPanel（kind="ui" pageName=""），受 flowDraftOpen 控制', /conf\.key === 'flows' && flowDraftOpen \? \(\s*<AiFlowDraftPanel kind="ui" pageName="" \/>\s*\) : null/.test(page), (page.match(/conf\.key === 'flows' && flowDraftOpen[\s\S]{0,120}/) || [''])[0]);
  check('AiFlowDraftPanel 没有放进弹窗/抽屉里（就是页内直接渲染）', !new RegExp('<Modal[^>]*>[\\s\\S]{0,400}<AiFlowDraftPanel').test(page));

  // 只看 PageShell 的 actions 区块，别被注释 / 其它位置出现的同名文字带偏
  const actionsAt = page.indexOf('actions={');
  const statusAt = page.indexOf('status={', actionsAt);
  const actionsBlock = actionsAt >= 0 && statusAt > actionsAt ? page.slice(actionsAt, statusAt) : '';
  const plusAt = actionsBlock.search(/type="primary" icon=\{<PlusOutlined \/>\} onClick=\{openCreate\}>\s*新增\s*<\/Button>/);
  const moreAt = actionsBlock.indexOf('icon={<MoreOutlined />} aria-label="更多操作" title="更多操作"');
  const entryAt = actionsBlock.indexOf('AI 草拟流程', moreAt >= 0 ? moreAt : 0);
  check('原有「新增」按钮文案与绑定原样还在', plusAt >= 0);
  check('原有「更多」按钮（Dropdown 里的 MoreOutlined）原样还在', moreAt >= 0 && /<Dropdown[\s\S]{0,250}menu=\{\{ items: headerMenuItems, onClick: runHeaderMenuClick \}\}/.test(actionsBlock));
  check('按钮顺序保持：新增 → 更多 → AI 草拟流程（只加不改）', plusAt >= 0 && moreAt > plusAt && entryAt > moreAt, { plusAt, moreAt, entryAt });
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
