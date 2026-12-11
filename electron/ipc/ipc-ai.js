'use strict';
/**
 * ipc-ai.js —— 「AI 接入」配置域（默认关闭，配了才联网）。
 *
 * 这一块的存在只是为了「以后平台自己调模型」时有地方填地址和密钥。
 * 它不改变任何现有行为：enabled 不是 true 时，平台仍然一行网络请求都不发。
 *
 * 密钥怎么存（别改成明文）：
 *   · 明文只在 ai:save 那一次传入，进程内用完就丢；
 *   · 落库的是 electron/security.js 的 encrypt() 结果（safeStorage，绑当前 Windows 账户），
 *     和密码库里的密码同一套机制；
 *   · 任何读接口只回 `hasKey: true/false`，从不回值；
 *   · 不进 settings（那份会被导出/被界面回显），放 meta 的独立键里；
 *   · data:export 只导出集合记录，不碰 meta，所以导出的 JSON 里没有它。
 */

const security = require('../security');
const {
  PROVIDERS,
  normalizeConfig,
  providerInfo,
  needsKey,
  buildProbeUrl,
  checkBaseUrl,
  describeState,
  canCall
} = require('../../shared/aiConfig');

const CONFIG_KEY = 'aiConfig';
const SECRET_KEY = 'aiKey';

function register(deps) {
  const { handle, store, assertUnlocked } = deps;

  /** 读密钥（只在「要发请求」的那一刻调；返回值绝不外传）。 */
  function readKey() {
    const enc = store.getMeta(SECRET_KEY, '');
    if (!enc || typeof enc !== 'string') return '';
    try {
      return security.decrypt(enc) || '';
    } catch (e) {
      return '';
    }
  }

  function storeKey(plain) {
    const text = String(plain || '').trim();
    if (!text) return { ok: false, error: '密钥是空的' };
    if (!security.available()) {
      // 不往明文降级：宁可让用户知道系统加密不可用，也不把密钥写进库里
      return { ok: false, error: '这台机器的系统加密不可用（safeStorage），为了不存明文，密钥没有保存' };
    }
    store.setMeta(SECRET_KEY, security.encrypt(text));
    return { ok: true, error: '' };
  }

  function snapshot() {
    const cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    return {
      ...cfg,
      hasKey,
      secureAvailable: security.available(),
      providers: PROVIDERS,
      state: describeState({ ...cfg, hasKey }),
      canCall: canCall({ ...cfg, hasKey })
    };
  }

  handle('ai:config', async () => {
    assertUnlocked();
    return snapshot();
  });

  /**
   * 保存配置。密钥三条路（别偷懒把空串当「清空」）：
   *   · apiKey 是非空字符串 → 重新加密写入；
   *   · clearKey === true      → 删掉；
   *   · 都不给（字段没动）     → 保持原样。
   */
  handle('ai:save', async (e, payload = {}) => {
    assertUnlocked();
    const prev = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const next = normalizeConfig({
      enabled: payload.enabled === undefined ? prev.enabled : payload.enabled === true,
      provider: payload.provider === undefined ? prev.provider : payload.provider,
      baseUrl: payload.baseUrl === undefined ? prev.baseUrl : payload.baseUrl,
      model: payload.model === undefined ? prev.model : payload.model,
      timeoutMs: payload.timeoutMs === undefined ? prev.timeoutMs : payload.timeoutMs
    });
    if (next.enabled && next.baseUrl) {
      const urlCheck = checkBaseUrl(next.baseUrl);
      if (!urlCheck.ok) return { ok: false, error: urlCheck.error, config: snapshot() };
    }
    let keyError = '';
    if (payload.clearKey === true) {
      store.setMeta(SECRET_KEY, '');
    } else if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) {
      const r = storeKey(payload.apiKey);
      if (!r.ok) keyError = r.error;
    }
    store.setMeta(CONFIG_KEY, next);
    return { ok: !keyError, error: keyError, config: snapshot() };
  });

  /**
   * 测试连接：只在用户点按钮时发一次，单次、带超时、不重试。
   * 没启用或没填地址 → 直接回 not-configured（不偷偷发出去探活）。
   */
  handle('ai:test', async () => {
    assertUnlocked();
    const cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    if (!cfg.enabled) return { ok: false, code: 'not-configured', message: '还没开启 AI 接入，先打开上面的开关' };
    if (!cfg.baseUrl) return { ok: false, code: 'not-configured', message: '还没填服务地址' };
    const urlCheck = checkBaseUrl(cfg.baseUrl);
    if (!urlCheck.ok) return { ok: false, code: 'bad-url', message: urlCheck.error };

    const url = buildProbeUrl(cfg);
    const headers = { accept: 'application/json' };
    if (needsKey(cfg)) {
      const key = readKey();
      if (!key) return { ok: false, code: 'no-key', message: '这个协议要 API Key，先填一个' };
      headers.authorization = 'Bearer ' + key;
    }
    const started = Date.now();
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(cfg.timeoutMs) });
      const ms = Date.now() - started;
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        return {
          ok: false,
          code: 'http-' + res.status,
          message: '服务回了 HTTP ' + res.status + '（' + ms + 'ms）：' + clip(text, 160),
          ms
        };
      }
      const models = parseModels(cfg.provider, text);
      return {
        ok: true,
        code: 'ok',
        message: '连上了（' + ms + 'ms）' + (models.length ? '，可用模型 ' + models.length + ' 个' : ''),
        models: models.slice(0, 50),
        ms
      };
    } catch (e) {
      const ms = Date.now() - started;
      const name = e && e.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return { ok: false, code: 'timeout', message: '超时（' + cfg.timeoutMs + 'ms 没回应）：地址可能不对，或者这台机器出不去', ms };
      }
      return { ok: false, code: 'network', message: '连不上（' + ms + 'ms）：' + clip(e && e.message, 160), ms };
    }
  });
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 从两种响应里挑出模型名清单；格式不认就返回空数组（不因此判失败）。 */
function parseModels(provider, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return [];
  }
  let list = [];
  if (providerInfo(provider).value === 'ollama') {
    list = Array.isArray(data && data.models) ? data.models : [];
    return list.map((m) => String((m && (m.name || m.model)) || '')).filter(Boolean);
  }
  list = Array.isArray(data && data.data) ? data.data : [];
  return list.map((m) => String((m && m.id) || '')).filter(Boolean);
}

module.exports = { register, parseModels };
