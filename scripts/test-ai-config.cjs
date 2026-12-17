/**
 * test-ai-config.cjs —— v0.83「AI 接入」配置（默认关闭）
 *
 * 用户的原话：「默认关闭，不配置就等同于现在的纯本地程序」，
 * 而且「这个配置应该与 MCP 也不冲突」。所以这个套件盯四件事：
 *
 *   1. **默认必须是关的**，而且「关」= 一次 fetch 都不发（用 spy 数调用次数，不靠读代码）；
 *   2. **密钥只进不出**：读取接口只回 hasKey，落库的是加密串（断言库里查不到明文）；
 *      safeStorage 不可用时宁可存不进去，也不许退回明文；
 *   3. **发请求只有一条路**：用户点「测试连接」。没启用 / 没地址 / 缺密钥都就地拦下，
 *      不许「顺手探一下」；
 *   4. 与 MCP 无关：本套件的通道里没有任何一处去读写 MCP 的东西（反向对照）。
 *
 * 跑法：node scripts/test-ai-config.cjs
 * 不起 Electron：security 用桩替掉（require.cache 里塞假模块），store 用 Map 假装。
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

const aiCfg = require(path.join(ROOT, 'shared', 'aiConfig.js'));

/* ---------- 0. 桩：security（真机是 Electron safeStorage）+ 一个假 store ---------- */
/**
 * 直接把真模块的三个函数换掉 —— 不往 require.cache 里塞假模块。
 * 原因：Node 22 的 require.cache 只认 Module 实例，塞普通对象会被忽略或覆盖，
 * 之前踩过「明明替了却还在用真的」这种假绿。改成打补丁后，
 * ipc-ai 拿到的就是这同一个对象引用，一定生效。
 */
const security = require(path.join(ROOT, 'electron', 'security.js'));
let secureAvailable = true;
security.available = () => secureAvailable;
security.encrypt = (plain) => 'enc:' + Buffer.from(String(plain), 'utf8').toString('base64');
security.decrypt = (enc) => {
  if (!enc || String(enc).indexOf('enc:') !== 0) return '';
  return Buffer.from(String(enc).slice(4), 'base64').toString('utf8');
};

const meta = new Map();
const fakeStore = {
  getMeta: (k, dflt) => (meta.has(k) ? meta.get(k) : dflt),
  setMeta: (k, v) => meta.set(k, v)
};

const handlers = {};
const ipcAi = require(path.join(ROOT, 'electron', 'ipc', 'ipc-ai.js'));
ipcAi.register({
  handle: (channel, fn) => {
    handlers[channel] = fn;
  },
  store: fakeStore,
  assertUnlocked: () => {}
});

/* ---------- 1. 纯函数：默认值 / 归一化 / 地址校验 ---------- */
console.log('\n== 1. 默认值与归一化 ==');
{
  const d = aiCfg.DEFAULTS;
  check('默认 enabled=false（不配置就是纯本地）', d.enabled === false, d.enabled);
  check('默认 timeoutMs=8000', d.timeoutMs === 8000, d.timeoutMs);
  check('默认两个协议', aiCfg.PROVIDERS.length === 2, aiCfg.PROVIDERS.map((p) => p.value));
  check('openai 要密钥、ollama 不要', aiCfg.needsKey({ provider: 'openai' }) === true
    && aiCfg.needsKey({ provider: 'ollama' }) === false);

  const n = aiCfg.normalizeConfig({ enabled: 'true', provider: 'nope', baseUrl: ' https://x/v1/ ', model: ' m ', timeoutMs: 99999 });
  check('enabled 只认严格的 true（字符串 "true" 不算）', n.enabled === false, n.enabled);
  check('认不出的协议回落 openai', n.provider === 'openai', n.provider);
  check('地址去空白去末尾斜杠', n.baseUrl === 'https://x/v1', n.baseUrl);
  check('模型名去空白', n.model === 'm', n.model);
  check('超时夹到上限 60000', n.timeoutMs === 60000, n.timeoutMs);
  check('超时夹到下限 1000', aiCfg.normalizeConfig({ timeoutMs: 10 }).timeoutMs === 1000);
  check('非法超时回默认', aiCfg.normalizeConfig({ timeoutMs: 'abc' }).timeoutMs === 8000);
}

console.log('\n== 2. 地址校验与探测地址 ==');
{
  check('空地址 → 还没填', aiCfg.checkBaseUrl('').ok === false);
  check('不是 URL → 拒', aiCfg.checkBaseUrl('api.deepseek.com').ok === false);
  check('ftp → 拒', aiCfg.checkBaseUrl('ftp://x/y').ok === false);
  check('带查询串 → 拒（说明把路径和参数都粘进来了）', aiCfg.checkBaseUrl('https://x/v1?k=1').ok === false);
  check('https 正常地址 → 通过', aiCfg.checkBaseUrl('https://api.deepseek.com/v1').ok === true);
  check('http 本机地址 → 通过（ollama 场景）', aiCfg.checkBaseUrl('http://127.0.0.1:11434').ok === true);

  check('openai 探 /models', aiCfg.buildProbeUrl({ provider: 'openai', baseUrl: 'https://x/v1' }) === 'https://x/v1/models');
  check('ollama 探 /api/tags', aiCfg.buildProbeUrl({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' }) === 'http://127.0.0.1:11434/api/tags');
  check('没地址 → 空串（不拼出半截 URL）', aiCfg.buildProbeUrl({ provider: 'openai', baseUrl: '' }) === '');
}

console.log('\n== 3. 状态描述与「能不能发请求」 ==');
{
  const off = aiCfg.describeState({ enabled: false, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: true });
  check('关着时说「不发任何网络请求」', off.tone === 'off' && /不发任何网络请求/.test(off.text), off);

  const warn = aiCfg.describeState({ enabled: true, provider: 'openai', baseUrl: '', model: '', hasKey: false });
  check('开着但缺东西 → warn 且列出缺什么', warn.tone === 'warn' && /服务地址/.test(warn.text) && /模型名/.test(warn.text) && /API Key/.test(warn.text), warn);

  const ok = aiCfg.describeState({ enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b', hasKey: false });
  check('ollama 不需要密钥也算就绪', ok.tone === 'ok', ok);

  check('关着时 canCall=false（哪怕配置齐全）', aiCfg.canCall({ enabled: false, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: true }) === false);
  check('开着但缺密钥 → canCall=false', aiCfg.canCall({ enabled: true, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: false }) === false);
  check('齐了 → canCall=true', aiCfg.canCall({ enabled: true, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: true }) === true);
}

/* ---------- 3b. 分级开关（v1.5.0）：各条能力各管各的 ---------- */
console.log('\n== 3b. 分级开关契约 ==');
{
  check('CAPABILITIES 一共 9 条（v1.6.0 加 configReview/flowDraft）', aiCfg.CAPABILITIES.length === 9, aiCfg.CAPABILITIES.map((c) => c.key));
  check('9 个 key 与后端通道一一对应',
    aiCfg.CAPABILITY_KEYS.join(',') === 'explain,assertions,locators,clusterNotes,intentReview,outputExplain,jmxReview,configReview,flowDraft',
    aiCfg.CAPABILITY_KEYS);
  check('每条都带中文名与说明', aiCfg.CAPABILITIES.every((c) => c.label && c.hint));

  const base = { enabled: true, provider: 'openai', baseUrl: 'https://x/v1', model: 'm', hasKey: true, timeoutMs: 8000 };
  check('没写 capabilities = 全部开着（兼容老配置）',
    aiCfg.CAPABILITY_KEYS.every((k) => aiCfg.capabilityEnabled(aiCfg.normalizeConfig(base), k) === true));
  check('canCall 不传能力 → 只看总闸（老调用点不受影响）', aiCfg.canCall(base) === true);
  check('canCall 传能力 → 该能力关着就 false',
    aiCfg.canCall({ ...base, capabilities: { explain: { enabled: false } } }, 'explain') === false);
  check('capabilityEnabled：关掉 explain，别的照旧开',
    aiCfg.capabilityEnabled(aiCfg.normalizeConfig({ ...base, capabilities: { explain: { enabled: false } } }), 'assertions') === true);
  check('不认识的能力名一律按关处理（宁可关错不放开）',
    aiCfg.capabilityEnabled(aiCfg.normalizeConfig(base), 'nope') === false);
  check('enabled 只认严格 false（"false" 字符串不算关）→ 还是开',
    aiCfg.capabilityEnabled(aiCfg.normalizeConfig({ ...base, capabilities: { explain: { enabled: 'false' } } }), 'explain') === true);

  // timeoutMs：每条可单独设，全局仍是默认
  const t = aiCfg.normalizeConfig({ ...base, timeoutMs: 8000, capabilities: { intentReview: { enabled: true, timeoutMs: 30000 } } });
  check('capabilityTimeout：该能力有自己超时就用它', aiCfg.capabilityTimeout(t, 'intentReview') === 30000, aiCfg.capabilityTimeout(t, 'intentReview'));
  check('capabilityTimeout：没设就回落全局 timeoutMs', aiCfg.capabilityTimeout(t, 'explain') === 8000, aiCfg.capabilityTimeout(t, 'explain'));
  check('capabilityTimeout 夹到 1000~60000',
    aiCfg.capabilityTimeout(aiCfg.normalizeConfig({ ...base, capabilities: { explain: { enabled: true, timeoutMs: 999999 } } }), 'explain') === 60000
    && aiCfg.capabilityTimeout(aiCfg.normalizeConfig({ ...base, capabilities: { explain: { enabled: true, timeoutMs: 5 } } }), 'explain') === 1000);
  check('capabilityTimeout 不认识的能力名 → 回落全局', aiCfg.capabilityTimeout(t, 'nope') === 8000);

  // normalizeCapabilities 只留认识的 key，丢掉脏数据
  const dirty = aiCfg.normalizeCapabilities({ explain: { enabled: false }, bogus: { enabled: false }, assertions: 'yes' });
  check('normalizeCapabilities 丢掉不认识的能力名', !('bogus' in dirty), Object.keys(dirty));
  check('normalizeCapabilities 把脏值（非对象）整个丢掉，不炸', !('assertions' in dirty), Object.keys(dirty));
}

/* ---------- 4. IPC：默认态 ---------- */
async function main() {
console.log('\n== 4. ai:config 默认态 ==');
{
  check('注册了三个通道', ['ai:config', 'ai:save', 'ai:test'].every((c) => typeof handlers[c] === 'function'), Object.keys(handlers));
  const c = await handlers['ai:config']();
  check('默认 enabled=false', c.enabled === false, c.enabled);
  check('默认没有密钥', c.hasKey === false, c.hasKey);
  check('回执里带 providers 供界面渲染', Array.isArray(c.providers) && c.providers.length === 2);
  check('回执里带 state（界面直接显示，不另算一套）', c.state && c.state.tone === 'off', c.state);
  check('默认 canCall=false', c.canCall === false, c.canCall);
}

/* ---------- 5. 密钥：加密存、只回 hasKey ---------- */
console.log('\n== 5. 密钥只进不出 ==');
{
  const secret = 'sk-test-DO-NOT-LEAK-123456';
  const r = await handlers['ai:save'](null, { apiKey: secret, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  check('保存成功', r.ok === true, r);
  const stored = meta.get('aiKey');
  check('落库的是加密串（不是明文）', typeof stored === 'string' && stored.indexOf(secret) < 0 && stored.startsWith('enc:'), String(stored).slice(0, 12));
  check('库里的密文能解回原值（存法没坏）', security.decrypt(stored) === secret);

  const c = await handlers['ai:config']();
  check('读接口回 hasKey=true', c.hasKey === true);
  check('读接口里搜不到密钥明文', JSON.stringify(c).indexOf(secret) < 0);
  check('读接口里连密文都不回', JSON.stringify(c).indexOf('enc:') < 0);

  // 不清空：不给 apiKey / 不给 clearKey 时应保持
  await handlers['ai:save'](null, { model: 'deepseek-reasoner' });
  check('改别的字段不会把密钥弄丢', (await handlers['ai:config']()).hasKey === true);

  await handlers['ai:save'](null, { clearKey: true });
  check('clearKey 能清掉', (await handlers['ai:config']()).hasKey === false);
  check('清掉后库里没有密文', !meta.get('aiKey'));

  // safeStorage 不可用 → 不存明文
  secureAvailable = false;
  meta.set('aiKey', '');
  const bad = await handlers['ai:save'](null, { apiKey: 'another-secret' });
  check('系统加密不可用时保存失败并说明原因', bad.ok === false && /系统加密不可用/.test(bad.error), bad.error);
  check('且没有退回明文/明文标记', !meta.get('aiKey'), meta.get('aiKey'));
  secureAvailable = true;
}

/* ---------- 6. 地址校验在保存那层就拦 ---------- */
console.log('\n== 6. 保存时的地址校验 ==');
{
  await handlers['ai:save'](null, { enabled: true, baseUrl: 'ftp://x/y' });
  const c = await handlers['ai:config']();
  check('非法协议被拒（地址不会被写进去）', c.baseUrl !== 'ftp://x/y', c.baseUrl);

  const r = await handlers['ai:save'](null, { enabled: true, baseUrl: 'https://x/v1?k=1' });
  check('带查询串的地址被拒并给理由', r.ok === false && /查询串/.test(r.error), r.error);
}

/* ---------- 7. 测试连接：只有一条路，且关着不发 ---------- */
console.log('\n== 7. 测试连接（fetch spy） ==');
{
  let calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'qwen' }] })
    };
  };

  // 先关掉
  await handlers['ai:save'](null, { enabled: false, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  calls = [];
  const off = await handlers['ai:test']();
  check('关着 → not-configured', off.ok === false && off.code === 'not-configured', off);
  check('关着 → 一次 fetch 都没发', calls.length === 0, calls.length);

  // 开着但缺密钥
  await handlers['ai:save'](null, { enabled: true, clearKey: true, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  calls = [];
  const noKey = await handlers['ai:test']();
  check('缺密钥 → no-key 且不发请求', noKey.ok === false && noKey.code === 'no-key' && calls.length === 0, [noKey, calls.length]);

  // 齐了
  await handlers['ai:save'](null, { apiKey: 'sk-ok', enabled: true, provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
  calls = [];
  const good = await handlers['ai:test']();
  check('配齐 → 成功', good.ok === true, good);
  check('只发一次请求（不重试）', calls.length === 1, calls.length);
  check('探的是 /v1/models', calls[0] && calls[0].url === 'https://api.deepseek.com/v1/models', calls[0] && calls[0].url);
  check('带 Bearer 头', calls[0] && calls[0].opts.headers.authorization === 'Bearer sk-ok');
  check('解析出模型清单', Array.isArray(good.models) && good.models.indexOf('deepseek-chat') >= 0, good.models);
  check('回执里不含密钥', JSON.stringify(good).indexOf('sk-ok') < 0);

  // ollama：不要 Authorization
  await handlers['ai:save'](null, { enabled: true, clearKey: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' });
  calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, text: async () => JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }) };
  };
  const ol = await handlers['ai:test']();
  check('ollama 探 /api/tags', calls[0] && calls[0].url === 'http://127.0.0.1:11434/api/tags', calls[0] && calls[0].url);
  check('ollama 不带 Authorization', calls[0] && !calls[0].opts.headers.authorization);
  check('ollama 模型清单取 name', ol.ok === true && ol.models[0] === 'qwen2.5:7b', ol);

  // 401
  global.fetch = async () => ({ ok: false, status: 401, text: async () => 'unauthorized' });
  const denied = await handlers['ai:test']();
  check('HTTP 401 → http-401 且带状态码', denied.ok === false && denied.code === 'http-401', denied);

  // 超时
  global.fetch = async () => {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    throw err;
  };
  const to = await handlers['ai:test']();
  check('超时 → code=timeout 且说明是超时', to.ok === false && to.code === 'timeout' && /超时/.test(to.message), to);

  // 网络错误
  global.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND api.example.invalid');
  };
  const ne = await handlers['ai:test']();
  check('网络错误 → code=network', ne.ok === false && ne.code === 'network', ne);
  check('网络错误的文案不带密钥', JSON.stringify(ne).indexOf('sk-') < 0);

  global.fetch = realFetch;
}

/* ---------- 8. 与 MCP 不冲突（反向对照） ---------- */
console.log('\n== 8. 与 MCP 各管各的 ==');
{
  const src = read('electron/ipc/ipc-ai.js');
  check('AI 域不碰 MCP 的任何东西', !/mcp/i.test(src), 'mentions mcp');
  check('AI 域不读写 settings（配置走 meta，避免被导出/回显）', !/getMeta\(\s*'settings'/.test(src) && !/setMeta\(\s*'settings'/.test(src), 'touches settings meta');
  check('配置存在 meta 的独立键里', /CONFIG_KEY = 'aiConfig'/.test(src) && /SECRET_KEY = 'aiKey'/.test(src));
  check('密钥用 security.encrypt 落库', /security\.encrypt\(/.test(src));

  const preload = read('electron/preload.js');
  check('preload 暴露 aiConfig / aiSave / aiTest 三个', /aiConfig:\s*\(\)\s*=>\s*invoke\('ai:config'\)/.test(preload)
    && /aiSave:\s*\(payload\)\s*=>\s*invoke\('ai:save'/.test(preload)
    && /aiTest:\s*\(\)\s*=>\s*invoke\('ai:test'\)/.test(preload));

  const page = read('src/pages/SettingsPage.tsx');
  check('设置页挂上了 AiAccessCard', /<AiAccessCard\s*\/>/.test(page));
  check('设置页导航里有「AI 接入」', /label: 'AI 接入'/.test(page));

  const card = read('src/components/AiAccessCard.tsx');
  check('卡片写明「默认关闭」', /默认关闭/.test(card));
  check('卡片写明与 MCP 不冲突', /MCP/.test(card));
  check('密钥输入框是 Password（不明文回显）', /Input\.Password/.test(card));
  check('有密钥时 placeholder 写「已填写」', /已填写（不在这里显示）/.test(card));
  check('卡片在开关关着时也说明「不发任何网络请求」', /不发任何网络请求/.test(card));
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
