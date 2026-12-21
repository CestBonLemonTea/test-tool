'use strict';
/**
 * 压测脚本页（JmxPage）AI 建议 —— v1.6.0（v1.11.0 起多传 editable / onApplyEdits，可勾选应用）
 *
 * 守三件事：
 *   1. electron/jmx.js 的 readDetail 把原文 xml 一起回给渲染进程（AI 通道自己截断 / 脱敏）；
 *   2. JmxPage 抽屉里挂了 AiReviewPanel variant="jmx"，传的是 info.xml、detail.file，以及可编辑快照与写回回调；
 *   3. 面板只在详情拿到原文后才出现（info && info.xml），不会拿空原文白点一次。
 *
 * 不守：真实渲染与点击（仓库没有 jsdom）。
 * 跑法：node scripts/test-ai-jmx-advice-ui.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

/* ---- 1. 后端：readDetail 回 xml 原文 ---- */
const jmx = require(path.join(ROOT, 'electron', 'jmx.js'));
const { generateJmx } = require(path.join(ROOT, 'shared', 'jmxgen.js'));
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-ai-jmx-advice-'));
  const gen = generateJmx({
    apis: [
      {
        data: {
          name: '登录',
          method: 'POST',
          url: 'https://test.example.com/api/login',
          headers: 'Content-Type: application/json',
          body: '{}',
          bodyType: 'json'
        }
      }
    ],
    name: '建议用的计划',
    threads: 5,
    rampUp: 1,
    loops: 1,
    rtLimit: 500
  });
  const file = path.join(dir, '建议用的计划.jmx');
  fs.writeFileSync(file, gen.xml, 'utf8');
  const d = jmx.readDetail(file);
  check('readDetail 仍然成功', d && d.ok === true, d && d.code);
  check('readDetail 带回 xml 原文', typeof d.xml === 'string' && d.xml === gen.xml, typeof d.xml);
  check('xml 原文里是这份脚本（线程组名 / 采样器都在）', /建议用的计划/.test(d.xml) && /登录/.test(d.xml));
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    /* 临时目录清不掉不影响结论 */
  }
}

/* ---- 2. 前端：JmxPage 挂载 ---- */
const page = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'JmxPage.tsx'), 'utf8');
const panelIdx = page.indexOf('<AiReviewPanel');
const drawerIdx = page.indexOf('<Drawer');
const detailIdx = page.indexOf('className="jmx-detail"');
const actionsIdx = page.indexOf('className="jmx-actions"');
{
  check('JmxPage 引入 AiReviewPanel', /import AiReviewPanel from '\.\.\/components\/ai\/AiReviewPanel';/.test(page));
  check('抽屉里渲染 AiReviewPanel variant="jmx"', panelIdx > 0);
  check('面板在 Drawer 内、在 .jmx-detail 与工具条之后', drawerIdx > 0 && drawerIdx < detailIdx && detailIdx < actionsIdx && actionsIdx < panelIdx, { drawerIdx, detailIdx, actionsIdx, panelIdx });
  check('传的是详情里的 xml 原文、文件名、可编辑快照与写回回调', /<AiReviewPanel\s+variant="jmx"\s+xml=\{String\(info\.xml\)\}\s+fileName=\{detail\.file\}\s+editable=\{info\.editable\}\s+onApplyEdits=\{applyAiEdits\}/.test(page));
  check('拿到了 xml 才挂（没拿到不白展示空输入）', /info && info\.xml \?/.test(page));
  check('面板挂了 .jmx-ai-review 容器', /className="jmx-ai-review"/.test(page));
  check('渲染处附近没有写库调用', !/AiReviewPanel[\s\S]{0,200}saveRecord/.test(page));
}

/* ---- 3. 能力说明同步提到压测脚本页 ---- */
const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));
{
  const info = aiCfg.capabilityInfo('jmxReview');
  check('jmxReview 的 hint 提到压测脚本页', /压测脚本页/.test(String(info.hint || '')), info.hint);
  check('jmxReview 仍然存在且开着时等于没关', aiCfg.capabilityEnabled(aiCfg.normalizeConfig({ enabled: true, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: true }), 'jmxReview') === true);
}

/* ---- 4. 面板本身沿用既有只读审查组件（不另起一套） ---- */
const panelSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ai', 'AiReviewPanel.tsx'), 'utf8');
{
  check('AiReviewPanel 的 jmx 分支调 api.aiReviewJmx', /api\.aiReviewJmx\(\{\s*xml,\s*fileName\s*\}\)/.test(panelSrc));
  check('AiReviewPanel 不写库（无 saveRecord / records:）', !/saveRecord|\brecords:/.test(panelSrc));
  check('AiReviewPanel 不弹 Modal', !/Modal/.test(panelSrc));
}

/* ---- 汇总 ---- */
const failed = results.filter((r) => !r.ok);
console.log('===== 压测脚本页只读 AI 建议（v1.6.0）=====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
