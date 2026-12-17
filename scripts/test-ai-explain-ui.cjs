'use strict';
/**
 * 「失败原因解释」界面侧的纯逻辑守卫（v0.85.0，阶段 2）。
 *
 * ============================================================
 * 这个套件守的是什么
 * ============================================================
 * `src/components/ai/explainText.ts` 是那一块里唯一能脱离 DOM 单测的东西：
 * 三段怎么整形、错误码各自说什么、复制出去的文本长什么样。
 * 它踩过一次真坑：`normalizeExplain` 在失败分支里把 `sections` 丢了，
 * 于是 `parse-failed` 带回来的原文在界面上完全看不见 —— 用户白等一次请求。
 * 所以这里的重点不是「好路径对不对」，而是**失败路径不许把已有信息吃掉**。
 *
 * **不守**：真实渲染与交互（按钮 loading 手感、复制真的进不进剪贴板、
 * 420px 右栏里挤不挤）。仓库没有 jsdom，那些只能开窗口看，别拿这个绿灯当渲染验证。
 *
 * 加载方式：`esbuild.transformSync` 把 .ts 转成 CJS 再塞桩 require ——
 * 和 `test-detail-placeholder.cjs` 同一套做法；`../../utils` 用固定时间的桩，
 * 免得断言依赖本机时区。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'components', 'ai', 'explainText.ts');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/** 把 .ts 当模块加载；`../../utils` 换成固定时间的桩 */
function loadExplainText() {
  const src = fs.readFileSync(SRC, 'utf8');
  const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  const requireStub = (id) => {
    if (id === '../../utils') return { fmtTime: () => '2026-12-12 02:30:15' };
    return require(id);
  };
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports;
}

const M = loadExplainText();
const { SECTION_DEFS, errorTextOf, readSections, filledSections, buildExplainText, normalizeExplain } = M;

/* ============================================================
 * 1. 三段定义：顺序与文案固定（用户按位置找东西）
 * ============================================================ */
{
  check('三段 key 是 causes / next / unsure', SECTION_DEFS.map((d) => d.key).join(',') === 'causes,next,unsure', SECTION_DEFS);
  check(
    '三段标题是「可能原因 / 下一步查什么 / 我不确定的地方」',
    SECTION_DEFS.map((d) => d.label).join('|') === '可能原因|下一步查什么|我不确定的地方',
    SECTION_DEFS.map((d) => d.label)
  );
}

/* ============================================================
 * 2. normalizeExplain：失败分支不许把 sections / meta 吃掉
 * ============================================================ */
{
  const okRes = normalizeExplain({ ok: true, sections: { causes: ['a'] }, meta: { model: 'm1', ms: 1200 } });
  check('ok:true 时三段与 meta 原样带出', okRes.ok === true && okRes.sections.causes[0] === 'a' && okRes.meta.model === 'm1', okRes);

  /* 这条就是真踩过的坑：parse-failed 带回来原文，界面却看不见 */
  const raw = {
    ok: false,
    code: 'parse-failed',
    message: '模型回了话，但不是三段格式',
    sections: { causes: [], next: [], unsure: ['（没能解析成三段，下面是原文）', '它说了点别的'] },
    meta: { model: 'm2', ms: 900 }
  };
  const failed = normalizeExplain(raw);
  check('parse-failed：ok 仍是 false（不许装成成功）', failed.ok === false && failed.code === 'parse-failed', failed);
  check('parse-failed：sections 必须带出来（否则原文就丢了）', Array.isArray(failed.sections && failed.sections.unsure) && failed.sections.unsure.length === 2, failed.sections);
  check('parse-failed：原文那一行真的还在', failed.sections.unsure.indexOf('它说了点别的') >= 0, failed.sections.unsure);
  check('parse-failed：meta 也带出来（来源标记要用）', failed.meta && failed.meta.model === 'm2', failed.meta);

  check('入参不是对象时不炸，给 bad-response', (() => {
    const a = normalizeExplain(null);
    const b = normalizeExplain(undefined);
    const c = normalizeExplain('文本');
    return a.ok === false && a.code === 'bad-response' && b.code === 'bad-response' && c.code === 'bad-response';
  })());

  const noCode = normalizeExplain({ ok: false });
  check('ok:false 但没给 code → 回落 bad-response', noCode.code === 'bad-response', noCode);
  check('ok:false 但没给 sections → 空对象而不是 undefined', noCode.sections && typeof noCode.sections === 'object', noCode.sections);
}

/* ============================================================
 * 3. readSections / filledSections：脏数据当没有，空段不渲染
 * ============================================================ */
{
  const r = readSections({ causes: [' 甲 ', '', null, 12], next: '不是数组', unsure: undefined });
  check('readSections 永远返回三条（空也要有位置）', r.length === 3, r.length);
  check('readSections 去空白、丢空值、非字符串转成字符串', r[0].items.join(',') === '甲,12', r[0].items);
  check('readSections 非数组当没有', r[1].items.length === 0, r[1].items);

  const f = filledSections({ causes: ['甲'], next: [], unsure: ['丙'] });
  check('filledSections 只留真有的那两段', f.length === 2, f.map((s) => s.label));
  check('filledSections 保持原顺序（causes 在 unsure 前）', f[0].label === '可能原因' && f[1].label === '我不确定的地方', f.map((s) => s.label));
  check('readSections(null) 不炸', readSections(null).length === 3);
}

/* ============================================================
 * 4. errorTextOf：每个 code 说自己的话，不许退化成「出错了」
 * ============================================================ */
{
  const codes = ['not-configured', 'blocked', 'no-record', 'timeout', 'network', 'bad-response', 'parse-failed', 'http-401', 'http-404', 'http-429', 'http-503', 'http-418'];
  const titles = [];
  let degenerate = [];
  let emptyHint = [];
  for (const c of codes) {
    const t = errorTextOf(c);
    titles.push(t.title);
    if (/出错了|未知错误|失败$/.test(t.title)) degenerate.push(c);
    if (!t.hint || t.hint.length < 6) emptyHint.push(c);
  }
  check('12 个 code 的标题两两不同', new Set(titles).size === titles.length, titles);
  check('没有哪个退化成「出错了 / 未知错误」', degenerate.length === 0, degenerate);
  check('每个 code 都给了「先干嘛」', emptyHint.length === 0, emptyHint);
  check('http 系列把状态码写进标题', errorTextOf('http-503').title.indexOf('503') > 0, errorTextOf('http-503').title);
  check('bad-response 的提示不再提三段（不是 JSON / 空响应 / 服务端报错都在这个码上）', errorTextOf('bad-response').title.indexOf('三段') < 0 && errorTextOf('bad-response').hint.indexOf('三段') < 0 && /原文/.test(errorTextOf('bad-response').hint), errorTextOf('bad-response'));
  check('parse-failed 的提示不再提三段（三条通道共用同一句）', errorTextOf('parse-failed').title.indexOf('三段') < 0 && errorTextOf('parse-failed').hint.indexOf('三段') < 0, errorTextOf('parse-failed'));

  const unknown = errorTextOf('这个码我没见过');
  check('认不出的 code 也不给「出错了」，而是给一句能照做的话', !/出错了/.test(unknown.title) && unknown.hint.length > 6, unknown);
}

/* ============================================================
 * 5. buildExplainText：复制出去的文本要能自证来源
 * ============================================================ */
{
  const text = buildExplainText({
    recordTitle: '退款接口·改动后回归',
    recordId: 'r_ab12cd34',
    at: 1797033600000,
    meta: { model: 'deepseek-chat', ms: 1800, hits: '已脱敏 7 处（密钥 3、主机名 1）', warnings: [] },
    sections: filledSections({ causes: ['断言在 401 响应体上取 token', '前置重新登录被跳过'], next: ['看报告里 401 那条的完整响应体'], unsure: [] })
  });
  check('复制文本第一行写明「模型生成、以人判断为准」', /模型生成.*以人判断为准/.test(text.split('\n')[0]), text.split('\n')[0]);
  check('复制文本带记录标题与编号', text.indexOf('退款接口·改动后回归（r_ab12cd34）') >= 0, text);
  check('复制文本带模型名与发起时间', text.indexOf('deepseek-chat') >= 0 && text.indexOf('2026-12-12 02:30:15') >= 0, text);
  check('复制文本带耗时', text.indexOf('1.8 秒') >= 0, text);
  check('复制文本带脱敏摘要', text.indexOf('外发前已脱敏：已脱敏 7 处') >= 0, text);
  check('空段整节不出现（没有【我不确定的地方】）', text.indexOf('我不确定的地方') < 0, text);
  check('三段内容带序号', text.indexOf('1. 断言在 401 响应体上取 token') >= 0 && text.indexOf('2. 前置重新登录被跳过') >= 0, text);

  const degraded = buildExplainText({
    recordTitle: 'x', recordId: 'r_1', at: 0,
    meta: { model: '', ms: 0, hits: '', warnings: ['脱敏模块缺失，已按最保守方式处理'] },
    sections: filledSections({ causes: ['a'] })
  });
  check('没有 hits 时不出现脱敏那行', degraded.indexOf('外发前已脱敏') < 0, degraded);
  check('有 warnings 时带降级提示', degraded.indexOf('降级提示：脱敏模块缺失') >= 0, degraded);
  check('模型名缺失时写「没回」而不是留空', degraded.indexOf('模型：没回') >= 0, degraded);

  const rawNote = buildExplainText({
    recordTitle: 'x', recordId: 'r_1', at: 0, meta: {},
    sections: filledSections({ unsure: ['它说了点别的'] }),
    extraNote: '（模型没按三段格式回，下面是不带整理的原文，别当结论读）'
  });
  check('parse-failed 的兜底说明独占一行且出现在正文之前', (() => {
    const i = rawNote.indexOf('别当结论读');
    const j = rawNote.indexOf('【我不确定的地方】');
    return i >= 0 && j > i;
  })(), rawNote);
}

/* ============================================================
 * 6. 不写库、不碰网络（纯逻辑模块的边界）
 * ============================================================ */
{
  const src = fs.readFileSync(SRC, 'utf8');
  check('explainText 不发请求（没有 fetch / api 调用）', !/\bfetch\s*\(|window\.api|platform\/api/.test(src));
  check('explainText 不写库（没有 saveRecord / records:', !/saveRecord|\brecords:/.test(src));
  check('explainText 只用了一个 import（utils 的时间格式化）', (src.match(/^import /gm) || []).length === 1, (src.match(/^import .*/gm) || []));
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 失败原因解释 · 界面纯逻辑 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
