'use strict';
/**
 * test-ai-capability-live.cjs —— v1.5.1「关掉能力时，前端已打开的面板立刻收起」
 *
 * 盯四件事：
 *   1. 事件通道真的能用：订阅 → 广播 → 回调触发 / 解绑后不再触发 / 版本号递增；
 *   2. 设置卡片保存成功后广播、保存失败不广播；
 *   3. 5 个 AI 面板 + 元素定位入口都订阅了广播，并把 cfgVer 放进重查开关的依赖里；
 *   4. 重查走的是 `canCall(cfg, 能力key)` —— 关了 → 变 no（面板收起 / 显示原因），不是留着旧结果。
 *
 * 加载方式同 test-ai-capabilities.cjs：esbuild 转 TS 成 CJS，不真实渲染（仓库没有 jsdom）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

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

/** 假 window：只实现 add/removeEventListener + dispatchEvent，模拟浏览器的最小事件模型 */
function makeFakeWindow() {
  const listeners = new Map();
  const win = {
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(cb);
    },
    removeEventListener(type, cb) {
      const list = listeners.get(type) || [];
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev.type) || [];
      list.slice().forEach((cb) => cb(ev));
      return true;
    }
  };
  return win;
}

/** 加载 aiCapabilityEvents.ts（浏览器环境用假 window；不传则模拟无 window 的 Node 环境） */
function loadEvents(win) {
  const src = read('src/components/ai/aiCapabilityEvents.ts');
  const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18', charset: 'utf8' });
  const mod = { exports: {} };
  if (win) global.window = win;
  else delete global.window;
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
  return mod.exports;
}

async function main() {
  console.log('\n== 1. 事件通道：订阅 -> 广播 -> 回调；解绑后不再收 ==');
  {
    const win = makeFakeWindow();
    const ev = loadEvents(win);
    check('事件名是 ai-config:changed', ev.AI_CONFIG_CHANGED_EVENT === 'ai-config:changed', ev.AI_CONFIG_CHANGED_EVENT);

    let hits = 0;
    const off = ev.subscribeAiConfigChanged(() => {
      hits++;
    });
    ev.broadcastAiConfigChanged();
    ev.broadcastAiConfigChanged();
    check('广播两次，订阅者收到两次', hits === 2, hits);
    check('版本号跟着广播递增（>=2）', ev.aiConfigVersion() >= 2, ev.aiConfigVersion());

    off();
    const before = ev.aiConfigVersion();
    ev.broadcastAiConfigChanged();
    check('解绑后再广播，订阅者不再收到', hits === 2, hits);
    check('版本号仍在递增（解绑只摘回调，不动版本）', ev.aiConfigVersion() > before, [before, ev.aiConfigVersion()]);

    // 没 window 的环境不能抛
    let blew = false;
    try {
      const ev2 = loadEvents(null);
      const off2 = ev2.subscribeAiConfigChanged(() => {});
      ev2.broadcastAiConfigChanged();
      off2();
    } catch (e) {
      blew = true;
    }
    check('没有 window 时订阅 / 广播 / 解绑都不抛', !blew);
  }

  console.log('\n== 2. 设置卡片：保存成功后广播，保存失败 / 抛错不广播 ==');
  {
    const win = makeFakeWindow();
    loadEvents(win);
    const card = read('src/components/AiAccessCard.tsx');
    check('AiAccessCard 引了广播函数', /import\s*\{\s*broadcastAiConfigChanged\s*\}\s*from\s*'\.\/ai\/aiCapabilityEvents'/.test(card));
    const saveStart = card.indexOf('const save = async');
    const saveEnd = card.indexOf('const test = async');
    const saveBody = card.slice(saveStart, saveEnd);
    check('保存成功分支里有 broadcastAiConfigChanged()', /broadcastAiConfigChanged\(\)/.test(saveBody));
    check('广播在 ok===false 判断之后（失败不广播）', saveBody.indexOf('broadcastAiConfigChanged()') > saveBody.indexOf("ok === false"));
    check('广播在 catch 之外（抛错走 catch 不广播）', saveBody.indexOf('broadcastAiConfigChanged()') < saveBody.indexOf('catch (e'));
    // 只能在 api.aiSave 拿到回执之后再广播，不能先广播后请求
    check('广播发生在 api.aiSave 调用之后', saveBody.indexOf('broadcastAiConfigChanged()') > saveBody.indexOf('await api.aiSave'));
  }

  console.log('\n== 3. 5 个面板 + 元素定位入口：都订阅广播，并把 cfgVer 放进重查开关的依赖 ==');
  {
    const panels = [
      ['src/components/ai/AiExplainPanel.tsx', "canCall(cfg, 'explain')"],
      ['src/components/ai/AiAssertionPanel.tsx', "canCall(cfg, 'assertions')"],
      ['src/components/ai/AiClusterNotesPanel.tsx', "canCall(cfg, 'clusterNotes')"],
      ['src/components/ai/AiOutputExplainPanel.tsx', "canCall(cfg, 'outputExplain')"],
      ['src/components/ai/AiReviewPanel.tsx', 'canCall(cfg, capKey)']
    ];
    for (const [rel, call] of panels) {
      const name = path.basename(rel);
      const src = read(rel);
      check(name + ' 引了 aiConfigVersion / subscribeAiConfigChanged',
        /aiConfigVersion/.test(src) && /subscribeAiConfigChanged/.test(src));
      check(name + ' 订阅回调里递增自己的 cfgVer', /subscribeAiConfigChanged\(\(\) => setCfgVer\(aiConfigVersion\(\)\)\)/.test(src));
      check(name + ' 订阅的 effect 有清理（return off）', /return off;/.test(src));
      check(name + ' 重查 effect 依赖里带 cfgVer', /\}, \[[^\]]*cfgVer\]\)/.test(src));
      check(name + ' 重查走 ' + call, src.indexOf(call) >= 0);
      const i = src.indexOf('}, [' + (src.match(/\}, \[([^\]]*cfgVer[^\]]*)\]\)/) || [,''])[1] + '])');
      check(name + ' cfgVer effect 在重查 effect 之前（先订阅再依赖）',
        src.indexOf('subscribeAiConfigChanged') < src.lastIndexOf('api.aiConfig()'));
    }

    const ped = read('src/components/PageElementsEditor.tsx');
    check('PageElementsEditor 引了 aiConfigVersion / subscribeAiConfigChanged',
      /aiConfigVersion/.test(ped) && /subscribeAiConfigChanged/.test(ped));
    check('PageElementsEditor 订阅回调递增 aiCfgVer',
      /subscribeAiConfigChanged\(\(\) => setAiCfgVer\(aiConfigVersion\(\)\)\)/.test(ped));
    check('PageElementsEditor 的 ai:config 重查依赖带 aiCfgVer', /\}, \[aiCfgVer\]\);/.test(ped));
    check('PageElementsEditor 能力被关时把入口和已开面板一起关掉',
      /setAiLocatorReady\(false\)/.test(ped) && /setAiLocatorOpen\(false\)/.test(ped));
    check('PageElementsEditor 关了之后仍按 perCapability.locators 判（不只看总闸）',
      /perCapability/.test(ped) && /locators/.test(ped) && /enabled !== false/.test(ped));
  }

  console.log('\n== 4. 重查后的真实判定：canCall(cfg, key) 一关就回 false ==');
  {
    const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));
    const base = {
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      hasKey: true
    };
    check('总闸配齐 + 7 条全开：每条 canCall 都是 true',
      aiCfg.CAPABILITY_KEYS.every((k) => aiCfg.canCall({ ...base, capabilities: { [k]: { enabled: true } } }, k) === true));
    for (const k of aiCfg.CAPABILITY_KEYS) {
      const cfg = { ...base, capabilities: { [k]: { enabled: false } } };
      check('关掉 ' + k + ' → canCall 立刻 false（面板据此收起）', aiCfg.canCall(cfg, k) === false, k);
      // 关掉这一条不影响别的能力
      const other = aiCfg.CAPABILITY_KEYS.find((x) => x !== k);
      check('关掉 ' + k + ' 不影响 ' + other, aiCfg.canCall(cfg, other) === true);
    }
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
