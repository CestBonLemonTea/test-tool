'use strict';
/**
 * 「测试配置检查」界面侧的纯逻辑 + 源码守卫（第二批只读 AI · v1.6.0）。
 *
 * 守四块：
 *   1. AiConfigCheckPanel.tsx 里的纯逻辑（esbuild 转 CJS 现场加载，不跑 hooks）：
 *      - 脏数据不炸、失败分支不吃掉 issues / meta；
 *      - part 翻成 config.yaml / testng.xml，line 为 0 说「位置未知」；
 *      - 错误码分层：本通道自己的码 + explainText 的既有码都有话说；
 *      - 复制文本第一行写明「模型生成，以人判断为准」，hits / warnings / 建议都在；
 *      - 不可用原因：总开关关、缺项、单条能力关，各说各的（用真的 shared/aiConfig 判）。
 *   2. 组件源码不越界：只读（无 saveRecord / records: / configSave）、不 fetch、不直接摸
 *      window.api、不 import shared/aiPrompts、不弹 Modal、不挂图标（复制按钮是纯文字）、
 *      只用 useState / useRef / useEffect。
 *   3. 交互契约：点按钮先 api.aiConfig() 再判一次 canCall、busy 用 useRef 防连点、
 *      能力开关 key 是 configReview、挂载 + 配置版本变化重查、unknown 不渲染。
 *   4. ConfigPage 真的 import 并渲染了它，yaml 来自现成的 generateConfig 结果；
 *      原有复制 / 保存按钮、CodeBlock 预览都还在且顺序没变。
 *
 * **不守**：真实渲染与交互（按钮 loading、剪贴板、样式好不好看）。仓库没有 jsdom。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const PANEL_SRC = path.join(ROOT, 'src', 'components', 'ai', 'AiConfigCheckPanel.tsx');
const PAGE_SRC = path.join(ROOT, 'src', 'pages', 'ConfigPage.tsx');
const EXPLAIN_SRC = path.join(ROOT, 'src', 'components', 'ai', 'explainText.ts');
const REVIEW_TEXT_SRC = path.join(ROOT, 'src', 'components', 'ai', 'reviewText.ts');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/* ============================================================
 * 加载：把 .tsx / .ts 转成 CJS，相对依赖塞桩或现场再转一份
 * ============================================================ */
function compileTs(file) {
  const src = fs.readFileSync(file, 'utf8');
 const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  return { code: out.code, mod };
}

function loadPanel() {
  // explainText 只依赖 ../../utils 的 fmtTime
  const explain = compileTs(EXPLAIN_SRC);
  const explainReq = (id) => {
    if (id === '../../utils') return { fmtTime: () => '2026-12-17 12:00:00' };
    return require(id);
  };
  new Function('require', 'module', 'exports', explain.code)(explainReq, explain.mod, explain.mod.exports);

  // reviewText 只依赖 ./explainText
  const reviewText = compileTs(REVIEW_TEXT_SRC);
  const reviewTextReq = (id) => {
    if (id === './explainText') return explain.mod.exports;
    return require(id);
  };
  new Function('require', 'module', 'exports', reviewText.code)(reviewTextReq, reviewText.mod, reviewText.mod.exports);

  const src = fs.readFileSync(PANEL_SRC, 'utf8');
  const out = esbuild.transformSync(src, { loader: 'tsx', format: 'cjs', target: 'node18', charset: 'utf8', jsx: 'transform' });
  const mod = { exports: {} };
  const req = (id) => {
    if (id === 'react') {
      return {
        __esModule: true,
        default: { createElement: () => null },
        useState: (v) => [v, () => {}],
        useRef: (v) => ({ current: v }),
        useEffect: () => {}
      };
    }
    if (id === 'antd') return { Button: () => null };
    if (id === '../../api') return { __esModule: true, default: {} };
    if (id === '../../msg') return { toast: () => {} };
    if (id === '../../../shared/aiConfig') return require(path.join(ROOT, 'shared', 'aiConfig.js'));
    if (id === './aiCapabilityEvents') return { aiConfigVersion: () => 0, subscribeAiConfigChanged: () => () => {} };
    if (id === './AiSourceMark') return { __esModule: true, default: () => null };
    if (id === './AiUnavailableHint') return { __esModule: true, default: () => null };
    if (id === './reviewText') return reviewText.mod.exports;
    if (id === './explainText') return explain.mod.exports;
    throw new Error('AiConfigCheckPanel 有意外的依赖：' + id);
  };
  new Function('require', 'module', 'exports', out.code)(req, mod, mod.exports);
  return mod.exports;
}

let M = null;
let loadErr = '';
try {
  M = loadPanel();
} catch (e) {
  loadErr = String((e && e.stack) || e);
}
check('AiConfigCheckPanel.tsx 能经 esbuild 转成 CJS 并加载（依赖都在预期内）', !!M, loadErr);

const aiConfig = require(path.join(ROOT, 'shared', 'aiConfig.js'));
const panelSrc = fs.readFileSync(PANEL_SRC, 'utf8');
const pageSrc = fs.readFileSync(PAGE_SRC, 'utf8');

if (M) {
  const {
    partLabelOf,
    configErrorTextOf,
    cleanConfigIssues,
    normalizeConfigCheck,
    unavailableReasonOf,
    buildConfigCheckText
  } = M;

  /* ============================================================
   * 1. 导出的东西齐不齐
   * ============================================================ */
  check('默认导出是组件函数 AiConfigCheckPanel', typeof M.default === 'function' && M.default.name === 'AiConfigCheckPanel', typeof M.default);
  check(
    '纯逻辑辅助函数都导出了（partLabelOf / configErrorTextOf / cleanConfigIssues / normalizeConfigCheck / unavailableReasonOf / buildConfigCheckText）',
    [partLabelOf, configErrorTextOf, cleanConfigIssues, normalizeConfigCheck, unavailableReasonOf, buildConfigCheckText].every((f) => typeof f === 'function')
  );

  /* ============================================================
   * 2. partLabelOf：part 翻成人话
   * ============================================================ */
  check("part 'yaml' → config.yaml", partLabelOf('yaml') === 'config.yaml');
  check("part 'testng' → testng.xml", partLabelOf('testng') === 'testng.xml');
  check('不认识的 part 回落 config.yaml（不显示成 undefined）', partLabelOf('jmx') === 'config.yaml' && partLabelOf(undefined) === 'config.yaml');

  /* ============================================================
   * 3. configErrorTextOf：新码各有说法，旧码回落 explainText，不许只显示「出错了」
   * ============================================================ */
  const ownCodes = ['no-config', 'capability-off', 'parse-failed', 'exception'];
  const titles = ownCodes.map((c) => configErrorTextOf(c).title);
  check('四个本通道错误码各有各的标题', new Set(titles).size === 4, titles);
  check('每个错误码都有非空 title 与 hint', ownCodes.every((c) => configErrorTextOf(c).title.length > 0 && configErrorTextOf(c).hint.length > 0));
  check('no-config 的标题说的是没 config.yaml 原文', /config\.yaml/.test(configErrorTextOf('no-config').title) && /根地址/.test(configErrorTextOf('no-config').hint));
  check('capability-off 指向设置里的「测试配置检查」开关', /关着/.test(configErrorTextOf('capability-off').title) && /设置/.test(configErrorTextOf('capability-off').hint) && /测试配置检查/.test(configErrorTextOf('capability-off').hint));
  check('parse-failed 说的是格式没按约定来，不是「还没有原文」', /格式/.test(configErrorTextOf('parse-failed').title) && !/原文/.test(configErrorTextOf('parse-failed').title));
  check('exception 说的是通道意外', /意外/.test(configErrorTextOf('exception').title));
  check('既有码 not-configured 走 explainText 的分层（不是兜底）', configErrorTextOf('not-configured').title !== configErrorTextOf('weird-zzz').title && configErrorTextOf('not-configured').title.length > 0, configErrorTextOf('not-configured'));
  check('http-503 走 explainText 的分层，带状态码', /503/.test(configErrorTextOf('http-503').title + configErrorTextOf('http-503').hint));
  check('未知 code 有兜底文案（不空、不抛）', configErrorTextOf('weird-zzz').title.length > 0 && configErrorTextOf('').title.length > 0 && configErrorTextOf(undefined).title.length > 0);
  check(
    'bad-response 走 explainText 的通用说法（不再假定是结构不对）',
    /回复/.test(configErrorTextOf('bad-response').title) && !/结构/.test(configErrorTextOf('bad-response').title) && /空响应/.test(configErrorTextOf('bad-response').hint)
  );

  /* ============================================================
   * 4. cleanConfigIssues：脏数据当没有，不炸不编
   * ============================================================ */
  {
    const clean = cleanConfigIssues([
      { part: 'yaml', line: 6, problem: '  地址是空的  ', fix: ' 把 baseUrl 补上 ' },
      { part: 'testng', line: 'x', problem: '并行数没写', fix: null },
      { part: 'yaml', line: -3, problem: '负数行号当未知', fix: '' },
      { part: 'yaml', line: 2.5, problem: '小数行号当未知', fix: 'f' },
      { part: 'yaml', problem: '没带行号当未知', fix: 'f' },
      { part: 'jmx', line: 9, problem: '不认识的 part 丢掉', fix: 'f' },
      { part: 'yaml', line: 3, problem: '   ', fix: '没写问题就丢掉' },
      { part: 'yaml', line: 4, problem: null, fix: 'f' },
      null,
      'garbage',
      [1, 2, 3]
    ]);
    check('脏 issues 过滤后只留 part 认得且 problem 非空的 5 条（jmx / 空问题 / null / 杂项都丢掉）', clean.length === 5 && clean.every((c) => c.part === 'yaml' || c.part === 'testng'), clean);
    check('文本字段首尾空白被修掉', clean[0].problem === '地址是空的' && clean[0].fix === '把 baseUrl 补上');
    check('fix 为 null → 空串', clean[1].fix === '');
    check('line 非数字 / 负数 / 小数 / 缺失 → 0（界面显示「位置未知」）', clean[1].line === 0 && clean[2].line === 0 && clean[3].line === 0 && clean[4].line === 0, clean.map((c) => c.line));
    check('合法正行号原样保留', clean[0].line === 6);
    check('不认识的 part（jmx）被丢掉', clean.every((c) => c.part === 'yaml' || c.part === 'testng'));
    check('非数组输入 → 空数组', cleanConfigIssues(null).length === 0 && cleanConfigIssues('x').length === 0 && cleanConfigIssues(undefined).length === 0);
  }

  /* ============================================================
   * 5. normalizeConfigCheck：失败分支不吃信息、缺字段不炸
   * ============================================================ */
  {
    const ok = normalizeConfigCheck({
      ok: true,
      code: 'ok',
      message: 'ok',
      issues: [{ part: 'yaml', line: 6, problem: 'p', fix: 'f' }],
      meta: { model: 'm1', ms: 2300, hits: 'baseUrl×1、password×1', warnings: ['降级 A'] }
    });
    check('ok:true → ok:true，issues / meta 原样带出来', ok.ok === true && ok.issues.length === 1 && ok.meta.model === 'm1' && ok.meta.ms === 2300);
    check('meta.hits / meta.warnings 保留', ok.meta.hits === 'baseUrl×1、password×1' && ok.meta.warnings[0] === '降级 A');

    const fail = normalizeConfigCheck({
      ok: false,
      code: 'parse-failed',
      message: '模型回的不是 JSON',
      issues: [{ part: 'testng', line: 0, problem: '顺带看出来的', fix: 'f' }],
      meta: { model: 'm2', ms: 1200, hits: 'password×2' }
    });
    check('失败分支保留 code / message', fail.ok === false && fail.code === 'parse-failed' && fail.message === '模型回的不是 JSON');
    check('失败分支不吃掉已经给出的 issues / meta（partial）', fail.issues.length === 1 && fail.meta.model === 'm2' && fail.meta.hits === 'password×2');

    const noCode = normalizeConfigCheck({ ok: false });
    check('失败但没 code → 归到 bad-response；没 message → 空串不显示 undefined', noCode.code === 'bad-response' && noCode.message === '' && noCode.ok === false);
    check('失败但没带 issues / meta → 空数组 / 空对象', noCode.issues.length === 0 && typeof noCode.meta === 'object' && Object.keys(noCode.meta).length === 0);

    const garbage = [null, undefined, 0, 'x', [], true].map((v) => normalizeConfigCheck(v));
    check('通道回 null / 字符串 / 数组 → 一律 bad-response，不抛', garbage.every((g) => g.ok === false && g.code === 'bad-response' && g.issues.length === 0 && g.meta));
    check('ok:true 但 issues 不是数组 → 当空，不炸', (() => { const r = normalizeConfigCheck({ ok: true, issues: 'oops', meta: 'bad' }); return r.ok === true && r.issues.length === 0 && typeof r.meta === 'object'; })());
    check('ok 不是布尔 true 的（比如 "true"）不算成功', normalizeConfigCheck({ ok: 'true', issues: [] }).ok === false);
  }

  /* ============================================================
   * 6. unavailableReasonOf：用真的 shared/aiConfig 判「为什么现在不能点」
   * ============================================================ */
  {
    const label = aiConfig.capabilityInfo('configReview').label;
    check('capabilityInfo(configReview) 存在且 label 是「测试配置检查」', label === '测试配置检查', label);
    check('canCall 真把 configReview 关着当回事（全配齐但能力关 → false）', aiConfig.canCall({ enabled: true, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', hasKey: true, capabilities: { configReview: { enabled: false } } }, 'configReview') === false);

    const fullOn = { enabled: true, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', hasKey: true, capabilities: { configReview: { enabled: true } } };
    check('全配齐且能力开着 → canCall 为 true', aiConfig.canCall(fullOn, 'configReview') === true);

    const off = unavailableReasonOf({ enabled: false, provider: 'openai', baseUrl: 'x', model: 'm', hasKey: true }, label);
    check('总开关关着 → kind off（交给 AiUnavailableHint 说未启用）', off.kind === 'off', off);

    const capOff = unavailableReasonOf({ ...fullOn, capabilities: { configReview: { enabled: false } } }, label);
    check('三项齐全但单条能力关 → kind missing，点名「测试配置检查」这条能力关着', capOff.kind === 'missing' && /测试配置检查/.test(capOff.text) && /关着/.test(capOff.text), capOff);

    const missModel = unavailableReasonOf({ ...fullOn, model: '' }, label);
    check('缺模型名 → kind missing，直接用 describeState 的话说缺什么', missModel.kind === 'missing' && /缺/.test(missModel.text) && /模型名/.test(missModel.text), missModel);

    const missKey = unavailableReasonOf({ ...fullOn, hasKey: false }, label);
    check('缺密钥 → kind missing，说缺 API Key', missKey.kind === 'missing' && /API Key/.test(missKey.text), missKey);

    const empty = unavailableReasonOf(null, label);
    check('传 null 也不炸 → kind off', empty && empty.kind === 'off');
  }

  /* ============================================================
   * 7. buildConfigCheckText：复制出去的纯文本
   * ============================================================ */
  {
    const at = Date.now();
    const text = buildConfigCheckText({
      fileName: 'config-test.yaml',
      at,
      meta: { model: 'deepseek-chat', ms: 2300, hits: 'baseUrl×1、password×1', warnings: ['超时回落到 10 秒'] },
      issues: [
        { part: 'yaml', line: 6, problem: 'baseUrl 是空的', fix: '填成 http://127.0.0.1:8080' },
        { part: 'testng', line: 0, problem: '并行数没写，默认串行', fix: '' },
        { part: 'yaml', line: 12, problem: '账号写死了一个人', fix: '挪到变量里' }
      ]
    });
    const lines = text.split('\n');
    check('复制文本第一行写明「模型生成，仅供参考，以人判断为准」', lines[0] === '测试配置检查（模型生成，仅供参考，以人判断为准）', lines[0]);
    check('第一行含「模型生成，以人判断为准」的免责口径', /模型生成/.test(lines[0]) && /以人判断为准/.test(lines[0]));
    check('带上配置名', lines[1] === '配置：config-test.yaml', lines[1]);
    check('带上模型名与发起时间', /模型：deepseek-chat/.test(text) && /发起于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text));
    check('带耗时（秒）', /耗时 2\.3 秒/.test(text));
    check('带脱敏摘要，写明「外发前已脱敏」', /外发前已脱敏：baseUrl×1、password×1/.test(text));
    check('带降级提示（warnings）', /降级提示：超时回落到 10 秒/.test(text));
    check('第 1 条：part=yaml → config.yaml，line=6 → 第 6 行', /1\. \[config\.yaml\] 第 6 行/.test(text));
    check('第 2 条：part=testng → testng.xml，line=0 → 位置未知', /2\. \[testng\.xml\] 位置未知/.test(text));
    check('问题与建议都在，建议带「建议：」前缀', /问题：baseUrl 是空的/.test(text) && /建议：填成 http:\/\/127\.0\.0\.1:8080/.test(text));
    check('fix 为空的那条不输出空的「建议：」行', (() => {
      const block = text.split('\n\n').find((b) => b.indexOf('testng.xml') >= 0) || '';
      return /问题：并行数没写/.test(block) && !/建议：/.test(block);
    })());
    check('三条按顺序编号', text.indexOf('1. [config.yaml]') < text.indexOf('2. [testng.xml]') && text.indexOf('2. [testng.xml]') < text.indexOf('3. [config.yaml] 第 12 行'));
    check('纯文本没有 HTML 标签', !/<\/?(div|span|li|ul|br)\b/i.test(text));

    const emptyText = buildConfigCheckText({ fileName: '', at, meta: {}, issues: [] });
    check('fileName 为空 → 落成 config.yaml；model 为空 → 「没回」', /配置：config\.yaml/.test(emptyText) && /模型：没回/.test(emptyText), emptyText);
    check('没有 issues → 明确写「模型没有指出问题」而不是空白', /（模型没有指出问题）/.test(emptyText));
    check('没有 hits / warnings 时不出现空的「外发前已脱敏：」「降级提示：」行', !/外发前已脱敏：/.test(emptyText) && !/降级提示：/.test(emptyText));

    const dirtyMeta = buildConfigCheckText({ fileName: 'config.yaml', at, meta: { warnings: 'not-array', hits: null }, issues: [], extraNote: ' （这次没完全成功） ' });
    check('meta 脏数据（warnings 非数组、hits 为 null）不炸', typeof dirtyMeta === 'string' && dirtyMeta.length > 0);
    check('extraNote 单独占一行', /（这次没完全成功）/.test(dirtyMeta));
  }
}

/* ============================================================
 * 8. 组件源码：只读硬约束
 * ============================================================ */
check('源码里没有 saveRecord', !/saveRecord/i.test(panelSrc));
check('源码里没有 records: / records 写接口', !/\brecords\s*:/.test(panelSrc));
check('源码里没有 configSave 之类的保存调用', !/configSave/i.test(panelSrc));
check('源码里只调了 api.aiConfig / api.aiReviewConfig / api.copy 三个接口', (() => {
  const calls = Array.from(new Set((panelSrc.match(/\bapi\.(\w+)/g) || []).map((s) => s.slice(4)))).sort();
  return calls.length === 3 && calls[0] === 'aiConfig' && calls[1] === 'aiReviewConfig' && calls[2] === 'copy';
})(), Array.from(new Set((panelSrc.match(/\bapi\.(\w+)/g) || []))));
check('源码不 fetch', !/\bfetch\s*\(/.test(panelSrc) && !/XMLHttpRequest|sendBeacon|createElement\('script'\)/.test(panelSrc));
check('源码不绕过 api 直接摸 window.api / platform/api', !/window\.api|\bapiFetch\b|platform\/api/.test(panelSrc));
check('源码不 import shared/aiPrompts', !/shared\/aiPrompts/.test(panelSrc));
check('源码不弹 Modal（也没有任何 Modal 字样）', !/\bModal\b/.test(panelSrc));
check('源码不碰浏览器存储', !/localStorage|sessionStorage|indexedDB/.test(panelSrc));
check('源码不用 dangerouslySetInnerHTML / innerHTML（模型输出只当纯文本渲染）', !/dangerouslySetInnerHTML|innerHTML/.test(panelSrc));
check('源码只用 useState / useRef / useEffect：react 导入就这三个 + React', /import React, \{ useEffect, useRef, useState \} from 'react';/.test(panelSrc));
check('源码没有 useMemo / useCallback / useReducer 等其它钩子', !/\buse(Memo|Callback|Reducer|Context|LayoutEffect|ImperativeHandle|Id|SyncExternalStore|Transition|DeferredValue)\b/.test(panelSrc));
check('源码不 import @ant-design/icons（复制按钮纯文字）', !/@ant-design\/icons/.test(panelSrc));
check('源码不 import react-dom / 其它第三方库', !/from 'react-dom|from 'antd\/|require\(/.test(panelSrc));
check(
  '源码注释/文案说清是只读、不会改配置',
  /只读/.test(panelSrc) && /不会改你的配置/.test(panelSrc) && /不写库/.test(panelSrc)
);

/* ============================================================
 * 9. 组件源码：交互契约
 * ============================================================ */
check('调 api.aiReviewConfig({ yaml, testng, fileName })（三个入参都来自 props 的派生）', /api\.aiReviewConfig\(\{\s*yaml,\s*testng,\s*fileName\s*\}\)/.test(panelSrc));
check('入参从 props 拿：yaml / testng / fileName 都来自 props', /const yaml = String\(props\.yaml/.test(panelSrc) && /const testng = String\(props\.testng/.test(panelSrc) && /const fileName = String\(props\.fileName/.test(panelSrc));
check("能力开关 capKey 是 'configReview'", /const capKey = 'configReview';/.test(panelSrc));
check('用真的 canCall(cfg, capKey) 判可用', /if \(canCall\(cfg, capKey\)\)/.test(panelSrc) && !/canCall\([^)]*'config'[^)]*\)/.test(panelSrc));
check('用了 capabilityInfo / describeState', /capabilityInfo\(capKey\)/.test(panelSrc) && /describeState\(cfg \|\| \{\}\)/.test(panelSrc));
check('canCall 为假时渲染 AiUnavailableHint 并带 reason / what', /<AiUnavailableHint reason=\{why \|\| \{ kind: 'off' \}\} what=\{what\} \/>/.test(panelSrc));
check('avail 为 unknown 时不渲染（return null）', /if \(avail === 'unknown'\) return null;/.test(panelSrc));
check('挂载时重查：useEffect 里调 api.aiConfig()', /useEffect\(\(\) => \{[\s\S]{0,400}await api\.aiConfig\(\)/.test(panelSrc));
check('订阅配置版本变化 subscribeAiConfigChanged + aiConfigVersion', /const off = subscribeAiConfigChanged\(\(\) => setCfgVer\(aiConfigVersion\(\)\)\);\s*return off;/.test(panelSrc));
check('重查 effect 的依赖包含配置版本 cfgVer 与输入指纹 inputKey / ready', /\}, \[inputKey, cfgVer, ready\]\);/.test(panelSrc));
check('yaml 为空时 ready 为假，整个面板 return null（不渲染）', /const ready = !!yaml\.trim\(\);/.test(panelSrc) && /if \(!ready\) return null;/.test(panelSrc));
check('testng 不单独构成渲染条件（没有 yaml 就不渲染）', /const ready = !!yaml\.trim\(\);/.test(panelSrc));
check('输入变化会清掉旧结果（setResult(null)）', /setResult\(null\);/.test(panelSrc));
check('点按钮时先 await api.aiConfig()，再判一次 canCall，才调 aiReviewConfig', /await api\.aiConfig\(\)[\s\S]{0,900}if \(!cfg \|\| !canCall\(cfg, capKey\)\)[\s\S]{0,900}await api\.aiReviewConfig\(/.test(panelSrc));
check('busy 用 useRef(false) 防连点', /const busy = useRef\(false\);/.test(panelSrc) && /if \(busy\.current\) return;/.test(panelSrc));
check('busy 只在一处上锁、在 finally 里解锁', (panelSrc.match(/busy\.current = true/g) || []).length === 1 && /finally \{\s*busy\.current = false;/.test(panelSrc));
check('按钮 loading 绑定 loading 状态', /<Button size="small" loading=\{loading\} onClick=\{run\}>/.test(panelSrc));
check('请求抛异常也落成 exception 结果（不吞、不卡 loading）', /code: 'exception'/.test(panelSrc) && /finally \{[\s\S]{0,80}setLoading\(false\)/.test(panelSrc));

/* 展示：issues / hits / warnings / 错误分层 */
check('issues 的 part 经 partLabelOf 显示（config.yaml / testng.xml）', /partLabelOf\(it\.part\)/.test(panelSrc));
check('line>0 显示「第 N 行」，否则「位置未知」', /it\.line > 0 \? '第 ' \+ it\.line \+ ' 行' : '位置未知'/.test(panelSrc));
check('每条 issue 显示 problem 与「建议：」', /\{it\.problem\}/.test(panelSrc) && /建议：\{it\.fix\}/.test(panelSrc));
check('meta.hits 取字符串并展示，文案「外发前已脱敏：」', /const hits = String\(meta\.hits \|\| ''\)\.trim\(\);/.test(panelSrc) && /外发前已脱敏：\{hits\}/.test(panelSrc));
check('meta.warnings 逐条展示（非数组当空），带 .ai-review-warn 结构', /Array\.isArray\(meta\.warnings\) \? meta\.warnings : \[\]/.test(panelSrc) && /ai-review-warn-item/.test(panelSrc));
check('错误文案按 code 分层（configErrorTextOf）并显示主进程 message 原文', /const errText = configErrorTextOf\(String\(\(result && result\.code\) \|\| ''\)\);/.test(panelSrc) && /ai-review-error-title/.test(panelSrc) && /\{result\.message\}/.test(panelSrc));
check('ok 但没有 issue 时有「没发现问题」的说明（并提醒这只说明它没看出来）', /ai-review-empty/.test(panelSrc) && /不代表配置一定没问题/.test(panelSrc));
check('结果带来源标注 AiSourceMark（模型 / 时间 / 配置名）', /<AiSourceMark[\s\S]{0,240}refId=\{fileName\}/.test(panelSrc));

/* 复制 */
check('复制调用 api.copy(text, false)', /await api\.copy\(text, false\);/.test(panelSrc));
check('复制成功用 toast 告知（已复制），失败也说一声', /toast\('已复制'\)/.test(panelSrc) && /toast\('复制失败：/.test(panelSrc));
check('复制按钮是纯文字「复制」：type="text"、不带 icon', (() => {
  const i = panelSrc.indexOf('ai-review-copy');
  if (i < 0) return false;
  const snippet = panelSrc.slice(i - 60, i + 140);
  return /type="text"/.test(snippet) && !/icon=/.test(snippet) && /复制/.test(snippet);
})());
check('整个组件没用任何 icon={...}（纯文字按钮）', !/icon=\{/.test(panelSrc));
check('复制文本的生成调 buildConfigCheckText，第一行写明免责', /const text = buildConfigCheckText\(\{/.test(panelSrc) && /lines\.push\('测试配置检查（模型生成，仅供参考，以人判断为准）'\);/.test(panelSrc));
check('复制时把 hits / warnings 也带进文本（meta 整包传）', /buildConfigCheckText\(\{[\s\S]{0,220}meta,/.test(panelSrc));
check('结果只有 ok 或带 issue 时才给复制按钮（空手不复制）', /const hasContent = !!result && \(result\.ok === true \|\| issues\.length > 0\);/.test(panelSrc));
check('面板只复用 .ai-review* 类名（不发明新 class）', (() => {
  const cls = Array.from(new Set(panelSrc.match(/className="([^"]+)"/g) || [])).join(' ');
  return /ai-review/.test(cls) && !/className="(?!ai-review)/.test(cls);
})(), Array.from(new Set(panelSrc.match(/className="([^"]+)"/g) || [])));

/* ============================================================
 * 10. ConfigPage：真的 import + 渲染，yaml 来自现成生成结果，原有东西没动
 * ============================================================ */
check("ConfigPage import 了 AiConfigCheckPanel（'../components/ai/AiConfigCheckPanel'）", /import AiConfigCheckPanel from '\.\.\/components\/ai\/AiConfigCheckPanel';/.test(pageSrc));
check('ConfigPage 只渲染了一处 AiConfigCheckPanel', (pageSrc.match(/<AiConfigCheckPanel\b/g) || []).length === 1);
check('ConfigPage 给面板传 yaml={yamlResult.code}', /<AiConfigCheckPanel\s+yaml=\{yamlResult\.code\}\s+testng=\{testngResult\.code\}\s+fileName=\{yamlResult\.filename \|\| 'config\.yaml'\}\s*\/>/.test(pageSrc));
check('yaml 来自现成的 generateConfig useMemo（没另写生成逻辑）', /const yamlResult = useMemo\(\s*\(\) => generateConfig\(\{ blocks: pickedBlocks, toolVersion: String\(version \|\| ''\) \}\),\s*\[pickedBlocks, version\]\s*\)/.test(pageSrc));
check('testng 来自现成的 generateTestNG useMemo', /const testngResult = useMemo\([\s\S]{0,60}generateTestNG\(/.test(pageSrc));
check('面板放在 .config-right 里、两个预览块之前', (() => {
  const right = pageSrc.indexOf('<div className="config-right">');
  const panel = pageSrc.indexOf('<AiConfigCheckPanel');
  const yamlBlock = pageSrc.indexOf('<CodeBlock code={yamlResult.code');
  return right > 0 && panel > right && yamlBlock > panel;
})());
check('ConfigPage 仍然 import { generateConfig } / { generateTestNG }', /import \{ generateConfig \} from '\.\.\/\.\.\/shared\/configGen'/.test(pageSrc) && /import \{ generateTestNG \} from '\.\.\/\.\.\/shared\/testngGen'/.test(pageSrc));
check('原有 config.yaml 预览 CodeBlock 没动', /<CodeBlock code=\{yamlResult\.code \|\| '（先填「根地址」）'\} lang="yaml" copyable=\{false\} \/>/.test(pageSrc));
check('原有 testng.xml 预览 CodeBlock 没动', /<CodeBlock code=\{testngResult\.code \|\| '（先选几个测试类）'\} lang="xml" copyable=\{false\} \/>/.test(pageSrc));
check('原有四个复制 / 保存按钮的文案与顺序没变（配置复制 → 配置保存 → 套件复制 → 套件保存）', (() => {
  const a = pageSrc.indexOf("copy(yamlResult.code, '配置')");
  const b = pageSrc.indexOf('save(yamlResult.filename, yamlResult.code)');
  const c = pageSrc.indexOf("copy(testngResult.code, '套件文件')");
  const d = pageSrc.indexOf('save(testngResult.filename, testngResult.code)');
  return a > 0 && b > a && c > b && d > c;
})());
check('原有「复制」「保存」按钮文案各自还在两处', (pageSrc.match(/>\s*复制\s*<\/Button>/g) || []).length === 2 && (pageSrc.match(/>\s*保存\s*<\/Button>/g) || []).length === 2);
check('页面自己原有的 CopyOutlined / SaveOutlined 图标没被波及', /icon=\{<CopyOutlined \/>\}/.test(pageSrc) && /icon=\{<SaveOutlined \/>\}/.test(pageSrc));

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 只读 AI · 测试配置检查界面 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
