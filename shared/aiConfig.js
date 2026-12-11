'use strict';
/**
 * aiConfig.js —— 「AI 接入」配置的取值、校验、探测地址（纯函数，零依赖）。
 *
 * 三条设计约束（改之前先读）：
 *   1. **默认关闭**：`enabled` 不是 `true` 就一律视为关，配置项留着也不发请求。
 *      这样「没配过」和「配过又关了」对平台来说是同一件事：纯本地，不出网。
 *   2. **密钥不出这个模块**：这里只有「要不要密钥」「有没有密钥」的判断，
 *      从来不含密钥值；密钥在 electron/ipc/ipc-ai.js 里加密存、只回 hasKey。
 *   3. **与 MCP 无关**：MCP 客户端（Claude Code / DSH）自带的模型不走这里，
 *      这里配的是「平台自己调模型」时用的地址；两边可以同时开、也可以都不开。
 */

/** 支持的协议。加一种 = 这里加一条 + buildProbeUrl 加一个分支 + 一个测试。 */
const PROVIDERS = [
  {
    value: 'openai',
    label: 'OpenAI 兼容',
    hint: '任何兼容 /v1/chat/completions 的服务：DeepSeek、通义、本地 vLLM / LM Studio…',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    probe: '/models'
  },
  {
    value: 'ollama',
    label: 'Ollama（本机）',
    hint: '跑在你自己机器上的模型，默认地址 http://127.0.0.1:11434',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    needsKey: false,
    probe: '/api/tags'
  }
];

const DEFAULTS = {
  enabled: false,
  provider: 'openai',
  baseUrl: '',
  model: '',
  timeoutMs: 8000
};

const TIMEOUT_MIN = 1000;
const TIMEOUT_MAX = 60000;

function providerInfo(value) {
  const hit = PROVIDERS.find((p) => p.value === value);
  return hit || PROVIDERS[0];
}

/**
 * 把「库里存的 / 界面上填的」收拾成一份能用的配置。
 * 认不出的协议回落 openai，超时越界夹到区间内，地址去掉末尾斜杠 ——
 * 所有地方都走这一个函数，界面和后端才不会各算一套。
 */
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const provider = providerInfo(src.provider).value;
  const baseUrl = String(src.baseUrl || '').trim().replace(/\/+$/, '');
  const model = String(src.model || '').trim();
  const n = Number(src.timeoutMs);
  const timeoutMs = Number.isFinite(n) && n > 0
    ? Math.min(TIMEOUT_MAX, Math.max(TIMEOUT_MIN, Math.round(n)))
    : DEFAULTS.timeoutMs;
  return { enabled: src.enabled === true, provider, baseUrl, model, timeoutMs };
}

/** 这个协议要不要密钥（Ollama 本机不需要）。 */
function needsKey(cfg) {
  return providerInfo((cfg || {}).provider).needsKey === true;
}

/**
 * 探测地址：用来判「地址填对了没」。
 * 不用 chat/completions 探活：那要真花一次推理（花钱、还慢），
 * 而 /models（OpenAI 兼容）和 /api/tags（Ollama）都是列清单的轻请求。
 */
function buildProbeUrl(cfg) {
  const c = normalizeConfig(cfg);
  if (!c.baseUrl) return '';
  const p = providerInfo(c.provider);
  return c.baseUrl + p.probe;
}

/** 地址合不合法：只允许 http/https，且不许带查询串（带了说明填错了，把路径也粘进来了）。 */
function checkBaseUrl(baseUrl) {
  const v = String(baseUrl || '').trim();
  if (!v) return { ok: false, error: '还没填地址' };
  let u;
  try {
    u = new URL(v);
  } catch (e) {
    return { ok: false, error: '地址不是合法的 URL，要带 http:// 或 https://' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '只支持 http:// 或 https://' };
  }
  if (u.search) return { ok: false, error: '地址里不要带 ? 查询串，只填到 /v1 这一层' };
  return { ok: true, error: '' };
}

/**
 * 一句话说清当前状态 —— 界面直接显示这句话，不在界面里另写一套判断。
 * 返回 { tone: 'off'|'warn'|'ok', text }
 */
function describeState(input) {
  const c = normalizeConfig(input);
  const hasKey = !!(input && input.hasKey);
  if (!c.enabled) {
    return { tone: 'off', text: '未启用：平台不发任何网络请求，行为和纯本地版一模一样' };
  }
  const miss = [];
  if (!c.baseUrl) miss.push('服务地址');
  if (!c.model) miss.push('模型名');
  if (needsKey(c) && !hasKey) miss.push('API Key');
  if (miss.length) return { tone: 'warn', text: '已开启，但还缺：' + miss.join('、') + '（缺着也不会发请求）' };
  return { tone: 'ok', text: '已启用：' + providerInfo(c.provider).label + ' · ' + c.model };
}

/** 能不能真的发请求：三个条件同时满足才算。 */
function canCall(input) {
  const c = normalizeConfig(input);
  const hasKey = !!(input && input.hasKey);
  return !!(c.enabled && c.baseUrl && c.model && (!needsKey(c) || hasKey));
}

module.exports = {
  PROVIDERS,
  DEFAULTS,
  TIMEOUT_MIN,
  TIMEOUT_MAX,
  providerInfo,
  normalizeConfig,
  needsKey,
  buildProbeUrl,
  checkBaseUrl,
  describeState,
  canCall
};
