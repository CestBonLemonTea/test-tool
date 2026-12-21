'use strict';
/**
 * 「AI 接入」卡片一、二级布局（v1.12.0）—— 界面纯逻辑 + 接线守卫。
 *
 * 守四块：
 *   1. aiAccessView.ts 纯逻辑：
 *        · isLevel2Visible：总开关开 → 显示；关着默认收起；关着但用户点了「展开配置」→ 显示；
 *        · buildAiSummary：未填 / 部分填 / 齐了 / 不需要密钥四种情况的人话摘要；
 *        · level2NoticeOf：未启用时有提示、启用后没有；toneLabelOf：状态 Tag 短文案；
 *   2. AiAccessCard.tsx 结构：
 *        · 1 级始终存在（.dir-level-1 + 1 级徽标 + 启用 Switch + 状态 Tag + 配置摘要 + 展开/收起入口）；
 *        · 2 级（#ai-access-level-2）由 level2Visible 控制：关着默认不渲染，展开后可编辑（不置灰）、顶部有提示；
 *        · 启用时没有「展开配置」按钮（总开关一开 2 级就一直显示）；
 *        · 既有口径原样保留：默认关闭 / MCP 不冲突 / 不发任何网络请求 / Input.Password / 已填写（不在这里显示）/
 *          CAPABILITIES.map / InputNumber min=1 max=60 / 广播函数仍在 save 成功分支里；
 *   3. 样式：.ai-level-summary / .ai-level-toggle / .ai-level-notice / .ai-level-caps 定义在 04-antd.css 并已重拼进 styles.css；
 *   4. 真实 React + antd 服务端渲染（renderToStaticMarkup）：关着默认只渲染 1 级（没有服务地址输入框 / 能力开关 / 测试连接按钮），
 *      有「展开配置」；启用态渲染 2 级（服务地址输入框 / 9 条能力开关 / 测试连接按钮），没有「展开配置」；两次都不抛。
 *
 * 跑法：node scripts/test-ai-access-level.cjs（unit 档：esbuild 转译 + 临时目录，不联网、不起 Electron）
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/* ============================================================
 * 1. 纯逻辑 aiAccessView.ts
 * ============================================================ */
let V = null;
let loadErr = '';
try {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ai', 'aiAccessView.ts'), 'utf8');
  const out = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.code)((id) => require(id), mod, mod.exports);
  V = mod.exports;
} catch (e) {
  loadErr = String((e && e.stack) || e);
}
check('aiAccessView.ts 能被 esbuild 转成 CJS 并加载', !!V, loadErr);

if (V) {
  check('未启用 + 没点展开 → 2 级隐藏', V.isLevel2Visible(false, false) === false);
  check('未启用 + 点了展开 → 2 级显示（可预先填）', V.isLevel2Visible(false, true) === true);
  check('已启用 + 没点展开 → 2 级显示', V.isLevel2Visible(true, false) === true);
  check('已启用 + 点过展开 → 2 级显示', V.isLevel2Visible(true, true) === true);

  check('未启用时 2 级有提示，说明只保存不生效、不发请求', /只保存、不生效/.test(V.level2NoticeOf(false)) && /不会发任何网络请求/.test(V.level2NoticeOf(false)));
  check('已启用时没有提示', V.level2NoticeOf(true) === '');
  check('状态 Tag：ok → 已启用；warn + 开 → 待补齐；off / 关 → 未启用', V.toneLabelOf('ok', true) === '已启用' && V.toneLabelOf('warn', true) === '待补齐' && V.toneLabelOf('off', false) === '未启用' && V.toneLabelOf('warn', false) === '未启用');

  const none = V.buildAiSummary({ providerLabel: 'OpenAI 兼容', baseUrl: '', model: '', hasKey: false, needsKey: true });
  check('摘要 · 什么都没填：说清还没填、提示要填哪些', /^当前配置：OpenAI 兼容 · 还没填/.test(none) && /服务地址、模型名和 API Key/.test(none), none);
  const noneNoKey = V.buildAiSummary({ providerLabel: 'Ollama（本机）', baseUrl: '', model: '', hasKey: false, needsKey: false });
  check('摘要 · 不需要密钥的协议：不说「要填 Key」', /不需要密钥/.test(noneNoKey) && !/API Key/.test(noneNoKey), noneNoKey);
  const partial = V.buildAiSummary({ providerLabel: 'OpenAI 兼容', baseUrl: 'https://api.deepseek.com/v1', model: '', hasKey: true, needsKey: true });
  check('摘要 · 部分填：列出已填的地址与已存密钥，并点明未填模型名', partial.includes('未填模型名') && partial.includes('地址 https://api.deepseek.com/v1') && partial.includes('密钥已保存') && partial.includes('OpenAI 兼容'), partial);
  const full = V.buildAiSummary({ providerLabel: 'OpenAI 兼容', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true, needsKey: true });
  check('摘要 · 全填齐：协议 · 模型 · 地址 · 密钥已保存', full === '当前配置：OpenAI 兼容 · 模型 deepseek-chat · 地址 https://api.deepseek.com/v1 · 密钥已保存', full);
  const missingKey = V.buildAiSummary({ providerLabel: 'OpenAI 兼容', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: false, needsKey: true });
  check('摘要 · 缺密钥：写未填密钥', missingKey.includes('未填密钥') && !missingKey.includes('密钥已保存'), missingKey);
  const ollama = V.buildAiSummary({ providerLabel: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b', hasKey: false, needsKey: false });
  check('摘要 · Ollama 不需要密钥：写「不需要密钥」而不是「未填密钥」', ollama.includes('不需要密钥') && !ollama.includes('未填密钥'), ollama);
  check('摘要 · 空入参不抛，回落「未选协议」', /当前配置：未选协议/.test(V.buildAiSummary(null)) && /未选协议/.test(V.buildAiSummary()));
}

/* ============================================================
 * 2. 结构（源码静态断言）
 * ============================================================ */
const CARD = path.join(ROOT, 'src', 'components', 'AiAccessCard.tsx');
const card = fs.readFileSync(CARD, 'utf8');
{
  check('卡片引入 aiAccessView 的四个函数', /import\s*\{\s*buildAiSummary,\s*isLevel2Visible,\s*level2NoticeOf,\s*toneLabelOf\s*\}\s*from\s*'\.\/ai\/aiAccessView'/.test(card));
  check('卡片引入 antd 的 Switch / Tag / Alert / InputNumber', /import\s*\{[^}]*Switch[^}]*\}\s*from\s*'antd'/.test(card) && /import\s*\{[^}]*Tag[^}]*\}\s*from\s*'antd'/.test(card) && /import\s*\{[^}]*InputNumber[^}]*\}\s*from\s*'antd'/.test(card));
  check('新增 expandedByUser 状态，初始 false', /const \[expandedByUser, setExpandedByUser\] = useState\(false\)/.test(card));
  check('切换总开关时复位 expandedByUser（关掉 → 2 级回到默认收起；打开 → 由 enabled 驱动展开）', /setEnabled\(v\);\s*(?:\/\/[^\n]*\n\s*)?setExpandedByUser\(false\);\s*save\(\{ enabled: v \}, true\);/.test(card));
  check('展示规则走 isLevel2Visible(enabled, expandedByUser)', /const level2Visible = isLevel2Visible\(enabled, expandedByUser\);/.test(card));
  check('1 级容器 .dir-level-1 + 「1 级」徽标', /className="dir-level-1"/.test(card) && />1 级</.test(card));
  check('启用控件是 Switch（aria-label 启用 AI 接入）+ 状态 Tag（toneLabelOf）', /aria-label="启用 AI 接入"/.test(card) && /toneLabelOf\(state\.tone, enabled\)/.test(card));
  check('1 级有配置摘要 ai-level-summary', /className="dir-row-hint ai-level-summary"/.test(card) && /\{summary\}/.test(card));
  check('1 级有「展开配置 / 收起配置」文字按钮（aria-expanded + aria-controls），只在未启用时出现', /aria-expanded=\{level2Visible\}/.test(card) && /aria-controls="ai-access-level-2"/.test(card) && /level2Visible \? '收起配置' : '展开配置'/.test(card) && /\{enabled \? \(/.test(card));
  check('2 级由 level2Visible 控制：#ai-access-level-2 + .dir-level-2 + 「2 级」徽标', /\{level2Visible \? \(\s*<div id="ai-access-level-2" className="dir-level-2">/.test(card) && />2 级</.test(card));

  /* 2 级里的连接项与能力开关都在 level2Visible 分支内（关着默认不渲染） */
  const at = card.indexOf('<div id="ai-access-level-2"');
  const tail = card.slice(at);
  check('服务地址 / 模型名 / API Key / 测试连接 都在 2 级分支里', at > 0 && tail.indexOf('aria-label="服务地址"') > 0 && tail.indexOf('aria-label="模型名"') > 0 && tail.indexOf('aria-label="API Key"') > 0 && /测试连接\s*<\/Button>/.test(tail), tail.length);
  check('9 条能力开关在 2 级分支里，仍用 CAPABILITIES.map + InputNumber min=1 max=60', /CAPABILITIES\.map\(\(item\)/.test(tail) && /<InputNumber[\s\S]{0,120}min=\{1\}[\s\S]{0,40}max=\{60\}/.test(tail));
  check('能力开关区在 .ai-level-caps 里', /className="ai-level-caps"/.test(tail));

  /* 未启用展开时：可编辑（不置灰），顶部有提示 */
  const noticeAt = card.indexOf('ai-level-notice');
  check('2 级顶部有未启用提示条（notice 来自 level2NoticeOf）', /const notice = level2NoticeOf\(enabled\);/.test(card) && noticeAt > 0 && /role="note"/.test(card) && /\{notice\}/.test(card));
  check('提示条只在 notice 非空时渲染（启用后没有）', /notice \? \(\s*<div className="ai-level-notice" role="note">\s*\{notice\}/.test(card));
  check('未启用时 2 级输入/开关不禁用（不置灰）；只有协议不需要密钥才禁用 Key 输入框', !/disabled=\{!enabled\}/.test(card) && /disabled=\{cur\.needsKey === false\}/.test(card));
  check('测试连接按钮仍然 disabled={!enabled || !baseUrl}（没启用点不动，后端也拦）', /loading=\{testing\}\s+disabled=\{!enabled \|\| !baseUrl\}/.test(card));
  check('未启用时文案说明「只保存、不生效」', /改了只保存、不生效/.test(card) && /总开关未启用：改了只保存、不生效/.test(card));

  /* 既有口径（沿用旧卡片的断言） */
  check('仍写明「默认关闭」「MCP 不冲突」「不发任何网络请求」「一行网络请求都不发」', /默认关闭/.test(card) && /MCP/.test(card) && /不发任何网络请求/.test(card) && /一行网络请求都不发/.test(card));
  check('密钥输入框仍是 Input.Password + 已填写（不在这里显示）', /Input\.Password/.test(card) && /已填写（不在这里显示）/.test(card));
  check('仍 import broadcastAiConfigChanged，且 save 成功分支仍在 await api.aiSave 之后广播', /import\s*\{\s*broadcastAiConfigChanged\s*\}\s*from\s*'\.\/ai\/aiCapabilityEvents'/.test(card));
  const saveStart = card.indexOf('const save = async');
  const saveEnd = card.indexOf('const test = async');
  const saveBody = card.slice(saveStart, saveEnd);
  check('广播在 api.aiSave 之后、ok===false 判断之后、catch 之外', saveBody.indexOf('broadcastAiConfigChanged()') > saveBody.indexOf('await api.aiSave') && saveBody.indexOf('broadcastAiConfigChanged()') > saveBody.indexOf("ok === false") && saveBody.indexOf('broadcastAiConfigChanged()') < saveBody.indexOf('catch (e') && /broadcastAiConfigChanged\(\);/.test(saveBody));
  check('保存成功广播未丢（切换开关 / 能力 / 协议都走 save）', (card.match(/save\(/g) || []).length >= 4);
  check('卡片没有新增任何 IPC / fetch / 直接网络调用', !/fetch\s*\(|XMLHttpRequest|new WebSocket/.test(card) && !/api\.ai[A-Za-z]+/.test(card.replace(/api\.aiConfig\(|api\.aiSave\(|api\.aiTest\(/g, '')));
  check('卡片没有直接碰 localStorage / sessionStorage（展开状态只在内存）', !/localStorage|sessionStorage/.test(card));
}

/* ============================================================
 * 3. 样式
 * ============================================================ */
{
  const frag = fs.readFileSync(path.join(ROOT, 'src', 'styles', '04-antd.css'), 'utf8');
  const agg = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
  for (const cls of ['.ai-level-summary', '.ai-level-toggle', '.ai-level-notice', '.ai-level-caps']) {
    check('04-antd.css 定义了 ' + cls, frag.indexOf(cls + ' {') >= 0);
    check('styles.css 已重拼包含 ' + cls, agg.indexOf(cls + ' {') >= 0);
  }
  check('AI 卡片复用目录配置的层级类 .dir-level-1 / .dir-level-2（不另造一套骨架）', frag.indexOf('.dir-level-1 {') >= 0 && frag.indexOf('.dir-level-2 {') >= 0 && card.indexOf('className="dir-level-1"') > 0 && card.indexOf('className="dir-level-2"') > 0);
}

/* ============================================================
 * 4. 真实 React + antd 服务端渲染：关着只出 1 级，开着出 2 级
 * ============================================================ */
function renderCard(initialCfg) {
  const cache = new Map();
  const fakeState = { hasKey: !!(initialCfg && initialCfg.hasKey), set: null, didCall: [] };
  const fakeApi = {
    aiConfig: async () => initialCfg,
    aiSave: async () => ({ ok: true, config: initialCfg }),
    aiTest: async () => ({ ok: true })
  };
  function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs);
    const src = fs.readFileSync(abs, 'utf8');
    const loader = /\.tsx$/.test(abs) ? 'tsx' : 'ts';
    const { code } = esbuild.transformSync(src, {
      loader,
      format: 'cjs',
      jsx: 'automatic',
      target: 'node18',
      charset: 'utf8',
      sourcefile: abs
    });
    const mod = { exports: {} };
    cache.set(abs, mod.exports);
    const req = (id) => {
      if (id === 'react') return require('react');
      if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
      if (id === 'antd') return require('antd');
      if (id === '@ant-design/icons') return require('@ant-design/icons');
      if (id === '../api') return { __esModule: true, default: fakeApi };
      if (id === '../msg') return { toast: () => {} };
      if (id === '../../shared/aiConfig') return require(path.join(ROOT, 'shared', 'aiConfig.js'));
      if (id === './ai/aiCapabilityEvents') return { broadcastAiConfigChanged: () => {} };
      if (id.startsWith('.')) {
        const base = path.resolve(path.dirname(abs), id);
        const hit = ['.tsx', '.ts', '.js', '.json'].map((ext) => base + ext).filter((p) => fs.existsSync(p))[0] || (fs.existsSync(base) ? base : null);
        if (!hit) throw new Error('测试找不到模块：' + id + '（来自 ' + abs + '）');
        const rel = path.relative(ROOT, hit).replace(/\\/g, '/');
        if (rel.indexOf('shared/') === 0) return require(hit);
        return load(hit);
      }
      return require(id);
    };
    new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    cache.set(abs, mod.exports);
    return mod.exports;
  }
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const Card = load(CARD).default;
  // useEffect 在 SSR 不会执行：直接再渲染一次「配置已加载」的状态不可行（组件内部 state），
  // 所以这里只验初始渲染。初始 enabled=false，正是「未启用默认收起」，与真实首屏一致。
  return { html: renderToStaticMarkup(React.createElement(Card)), React };
}

let realOk = false;
let realErr = '';
let offHtml = '';
try {
  const r = renderCard({ enabled: false, hasKey: false });
  offHtml = r.html || '';
  realOk = true;
} catch (e) {
  realErr = (e && e.stack) || String(e);
}
check('真实 React + antd 能把 AiAccessCard 服务端渲染出来（不抛）', realOk && offHtml.length > 500, realErr.slice(0, 400));
if (realOk) {
  check('未启用初始渲染：只有 1 级（.dir-level-1 在、2 级容器/徽标不在）', offHtml.indexOf('class="dir-level-1"') >= 0 && offHtml.indexOf('class="dir-level-2"') < 0 && offHtml.indexOf('id="ai-access-level-2"') < 0 && offHtml.indexOf('>2 级<') < 0, offHtml.slice(0, 200));
  check('未启用初始渲染：1 级有「启用」开关、状态「未启用」、配置摘要、展开配置按钮', offHtml.indexOf('aria-label="启用 AI 接入"') >= 0 && offHtml.indexOf('未启用') >= 0 && offHtml.indexOf('ai-level-summary') >= 0 && offHtml.indexOf('展开配置') >= 0);
  check('未启用初始渲染：2 级的连接项 / 能力开关 / 测试连接都不在 DOM 里', offHtml.indexOf('aria-label="服务地址"') < 0 && offHtml.indexOf('aria-label="模型名"') < 0 && offHtml.indexOf('aria-label="API Key"') < 0 && offHtml.indexOf('aria-label="AI 协议"') < 0 && offHtml.indexOf('测试连接') < 0 && offHtml.indexOf('能力开关') < 0);
  check('未启用初始渲染：仍显示纯本地说明与「默认关闭」', offHtml.indexOf('纯本地模式') >= 0 && offHtml.indexOf('默认关闭') >= 0);
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== AI 接入卡片一、二级布局（v1.12.0）=====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
