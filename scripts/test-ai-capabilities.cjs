/**
 * test-ai-capabilities.cjs —— v1.5.0「AI 能力分级开关」
 *
 * 盯三件事：
 *   1. 7 条能力各关各的：关掉某一条，对应通道立刻回 capability-off 且**一个请求都不发**；
 *   2. 开关是「按 key 合并」的：改一条不会把别的能力冲掉，也不会把同一条的超时冲掉；
 *   3. 每条能力有自己的超时：不填就用全局，填了夹在 1~60 秒；
 *   4. 前端 6 个 AI 面板 + 元素定位入口，都按能力开关判断（不是只看总闸）。
 *
 * 跑法：node scripts/test-ai-capabilities.cjs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const failed = [];
function check(name, cond, extra) {
  const ok = !!cond;
  results.push({ name, ok });
  if (!ok) failed.push({ name, extra });
  console.log('  |   ' + (ok ? 'PASS' : 'FAIL') + '  ' + name + (ok ? '' : '  -> ' + JSON.stringify(extra)));
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/* ---------- 准备：假 security / 假 store / fetch 计数 ---------- */
const security = require(path.join(ROOT, 'electron', 'security.js'));
security.available = () => true;
security.encrypt = (p) => 'enc:' + Buffer.from(String(p), 'utf8').toString('base64');
security.decrypt = (enc) => (String(enc || '').indexOf('enc:') === 0 ? Buffer.from(String(enc).slice(4), 'base64').toString('utf8') : '');

const meta = new Map();
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v)
};
const handlers = {};
const ipcAi = require(path.join(ROOT, 'electron', 'ipc', 'ipc-ai.js'));
ipcAi.register({ handle: (c, f) => { handlers[c] = f; }, store: fakeStore, assertUnlocked: () => {} });

let fetchCount = 0;
global.fetch = async () => {
  fetchCount++;
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: '[]' } }] })
  };
};

const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));

async function main() {
  console.log('\n== 1. 各条能力（v1.6.0 共 9 条）各回 capability-off，一个请求都不发 ==');
  {
    // 先把总闸配齐、密钥填上，确保「不是没配好」而是「能力被关」
    await handlers['ai:save'](null, {
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-test-capabilities-123456',
      capabilities: {
        explain: { enabled: false },
        assertions: { enabled: false },
        locators: { enabled: false },
        clusterNotes: { enabled: false },
        intentReview: { enabled: false },
        outputExplain: { enabled: false },
        jmxReview: { enabled: false },
        configReview: { enabled: false },
        flowDraft: { enabled: false }
      }
    });
    const cfg0 = await handlers['ai:config']();
    check('总闸 canCall=true（不是没配好，是能力被关）', cfg0.canCall === true, cfg0.canCall);
    check('perCapability 9 条都在且全是关的',
      aiCfg.CAPABILITY_KEYS.every((k) => cfg0.perCapability[k] && cfg0.perCapability[k].enabled === false),
      cfg0.perCapability);
    check('perCapability 里每条都带 canCall=false',
      aiCfg.CAPABILITY_KEYS.every((k) => cfg0.perCapability[k].canCall === false));

    const before = fetchCount;
    const probes = [
      ['ai:explain', { collection: 'c1', id: 'r1' }],
      ['ai:suggestAssertions', { collection: 'c1', id: 'r1' }],
      ['ai:suggestLocators', { pageName: 'p', pageUrl: 'https://x', elementName: 'e', html: '<b id="a"></b>' }],
      ['ai:clusterNotes', { clusters: [{ key: 'k', title: 't', samples: ['s'] }] }],
      ['ai:reviewIntent', { code: 'const a = 1;', steps: [{ action: 'goto', description: '打开' }] }],
      ['ai:explainOutput', { output: 'Error: boom', runFile: 'x.js' }],
      ['ai:reviewJmx', { xml: '<jmeterTestPlan/>', fileName: 'a.jmx' }],
      ['ai:reviewConfig', { yaml: 'baseUrl: https://x' }],
      ['ai:draftFlow', { description: '打开登录页并点登录', kind: 'ui' }]
    ];
    for (const [channel, payload] of probes) {
      const r = await handlers[channel](null, payload);
      check(channel + ' 被关时 → capability-off', r && r.ok === false && r.code === 'capability-off', r && r.code);
      check(channel + ' 的文案说清「去哪打开」', /设置 → AI 接入/.test(r && r.message || ''), r && r.message);
    }
    check('这一整轮一个 fetch 都没发', fetchCount === before, fetchCount - before);
  }

  console.log('\n== 2. 总闸开着 + 某条能力关着：开的那条照常，关的那条不进 ==');
  {
    // 只留 explain 开，其余全关
    await handlers['ai:save'](null, {
      capabilities: {
        explain: { enabled: true },
        assertions: { enabled: false },
        locators: { enabled: false },
        clusterNotes: { enabled: false },
        intentReview: { enabled: false },
        outputExplain: { enabled: false },
        jmxReview: { enabled: false }
      }
    });
    const cfg1 = await handlers['ai:config']();
    check('explain 开着', cfg1.perCapability.explain.enabled === true);
    check('assertions 关着（没被合并冲掉）', cfg1.perCapability.assertions.enabled === false);
    check('jmxReview 关着', cfg1.perCapability.jmxReview.enabled === false);

    const before = fetchCount;
    const off = await handlers['ai:reviewIntent'](null, { code: 'const a = 1;', steps: [{ action: 'goto', description: '打开' }] });
    check('reviewIntent 关着 → 仍然 capability-off', off.code === 'capability-off', off.code);
    check('没发请求', fetchCount === before, fetchCount - before);

    // explain 开着：会走到「没有这条记录」（说明放行到了读库那一步），而不是 capability-off
    const on = await handlers['ai:explain'](null, { collection: 'c1', id: 'nope' });
    check('explain 开着 → 放行（走到读库，看到 no-record）', on.code !== 'capability-off', on.code);
    check('放行那一条也没有真发外网请求（记录不存在）', fetchCount === before, fetchCount - before);
  }

  console.log('\n== 3. 按 key 合并：只改一条不冲掉别的 ==');
  {
    await handlers['ai:save'](null, { capabilities: { explain: { enabled: false } } });
    const c = await handlers['ai:config']();
    check('只关 explain，assertions 还是关着（其它能力没被冲掉）', c.perCapability.assertions.enabled === false, c.capabilities);
    await handlers['ai:save'](null, { capabilities: { jmxReview: { enabled: true } } });
    const d = await handlers['ai:config']();
    check('再开 jmxReview：explain 仍关着', d.perCapability.explain.enabled === false);
    check('再开 jmxReview：jmxReview 开了', d.perCapability.jmxReview.enabled === true);

    // 同一条能力：只改 enabled，不丢它的 timeoutMs
    await handlers['ai:save'](null, { capabilities: { jmxReview: { enabled: true, timeoutMs: 45000 } } });
    await handlers['ai:save'](null, { capabilities: { jmxReview: { enabled: false } } });
    const e = await handlers['ai:config']();
    check('只改 enabled 不丢同一条能力的 timeoutMs', e.capabilities.jmxReview && e.capabilities.jmxReview.timeoutMs === 45000, e.capabilities.jmxReview);
  }

  console.log('\n== 4. 每条能力自己的超时（perCapability.timeoutMs 回算） ==');
  {
    await handlers['ai:save'](null, { capabilities: { intentReview: { enabled: true, timeoutMs: 30000 } } });
    const c = await handlers['ai:config']();
    check('intentReview 回算成 30000', c.perCapability.intentReview.timeoutMs === 30000, c.perCapability.intentReview);
    check('没单设的 explain 回落默认 8000', c.perCapability.explain.timeoutMs === 8000, c.perCapability.explain);
    check('总的 timeoutMs 仍是 8000（没被能力超时带偏）', c.timeoutMs === 8000, c.timeoutMs);
  }

  console.log('\n== 5. 前端：6 个 AI 面板 + 元素定位入口都按能力开关判断 ==');
  {
    const panels = [
      ['src/components/ai/AiExplainPanel.tsx', 'explain'],
      ['src/components/ai/AiAssertionPanel.tsx', 'assertions'],
      ['src/components/ai/AiClusterNotesPanel.tsx', 'clusterNotes'],
      ['src/components/ai/AiOutputExplainPanel.tsx', 'outputExplain'],
      ['src/components/ai/AiReviewPanel.tsx', 'intentReview'],
      ['src/components/ai/AiReviewPanel.tsx', 'jmxReview']
    ];
    for (const [rel, key] of panels) {
      const src = read(rel);
      check(path.basename(rel) + ' 传了能力 key ' + key,
        new RegExp("['\\\"]" + key + "['\\\"]").test(src) && /canCall\(cfg, /.test(src), key);
    }
    const reviewSrc = read('src/components/ai/AiReviewPanel.tsx');
    check('AiReviewPanel 按 variant 分 intentReview / jmxReview 两条开关', /variant === 'jmx' \? 'jmxReview' : 'intentReview'/.test(reviewSrc));

    const ped = read('src/components/PageElementsEditor.tsx');
    check('元素定位入口按 perCapability.locators 判断（关了就不出现入口）',
      /perCapability/.test(ped) && /locators/.test(ped) && /enabled !== false/.test(ped));

    const card = read('src/components/AiAccessCard.tsx');
  check('设置卡片渲染全部能力开关（CAPABILITIES.map）', /CAPABILITIES\.map/.test(card));
    check('设置卡片有每条能力的超时输入（1~60 秒）', /InputNumber/.test(card) && /min=\{1\}/.test(card) && /max=\{60\}/.test(card));
    check('设置卡片保存能力时发 capabilities patch', /capabilities/.test(card));
  }

  /* ---------- 汇总 ---------- */
  console.log('');
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((f) => console.log('  - ' + f.name + ' -> ' + JSON.stringify(f.extra)));
    console.log('');
  }
  console.log(results.length - failed.length + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
