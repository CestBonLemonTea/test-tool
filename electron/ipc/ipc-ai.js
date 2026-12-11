'use strict';
/**
 * ipc-ai.js —— 「AI 接入」配置域（默认关闭，配了才联网）。
 *
 * 这一块的存在只是为了「以后平台自己调模型」时有地方填地址和密钥。
 * 它不改变任何现有行为：enabled 不是 true 时，平台仍然一行网络请求都不发。
 *
 * 通道：ai:config / ai:save / ai:test（配置）+ ai:explain（阶段 2 失败原因解释）
 *      + ai:suggestAssertions（阶段 3 断言建议）。
 * ai:explain / ai:suggestAssertions 的三条硬约束（改之前先读）：
 *   ① 界面只传 `{collection, id}`，**记录由主进程自己读**，不接受界面塞内容；
 *   ② 往外发的每一字节都过 shared/shareForModel.js 的 forRecord（never 直拦、先脱敏）；
 *   ③ 落审计只落「问过谁、发了多少、命中几处脱敏」，**不落 prompt 正文与模型回复**。
 *
 * 断言建议还多一条：**这个通道绝不写库**。它只读记录、只回候选，
 * 勾选与不勾选是界面的事；不勾选时记录必须一个字节都不变（规划 §4 阶段 3 验收）。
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

const { forRecord, forPaste } = require('../../shared/shareForModel');
const {
  buildExplainMessages,
  parseExplainReply,
  RAW_FALLBACK_MARK,
  buildAssertionMessages,
  parseAssertionReply
} = require('../../shared/aiPrompts');

/**
 * summarizeHits 来自 shared/redact.js，但**包一层 try/catch**：
 * 那个模块要是哪天缺件/导出变了，这里不能连带把整个主进程带崩
 * （shareForModel 对它的依赖也是这么处理的）。降级只影响摘要措辞，不影响脱敏本身。
 */
let summarizeHits = null;
try {
  const redact = require('../../shared/redact.js');
  if (redact && typeof redact.summarizeHits === 'function') summarizeHits = redact.summarizeHits;
} catch (e) {
  summarizeHits = null;
}

/** hits → 一行中文摘要；脱敏库不可用时退回「只报处数」的短句 */
function hitsLine(hits) {
  const list = Array.isArray(hits) ? hits.filter(Boolean) : [];
  if (typeof summarizeHits === 'function') {
    try {
      return summarizeHits(list);
    } catch (e) {
      /* 落到下面 */
    }
  }
  return list.length ? '已脱敏 ' + list.length + ' 处' : '未发现需要脱敏的内容';
}

const CONFIG_KEY = 'aiConfig';
const SECRET_KEY = 'aiKey';

/** 审计键：只记「问过谁 / 发了多少 / 命中几处」，不记 prompt 与回复正文（规划 §8 第 1 条） */
const LOG_KEY = 'aiExplainLog';
const LOG_MAX = 20;

/** 断言建议单独一份审计（和解释失败分开：两种功能的成本/结论不该混在一张表里） */
const LOG_KEY_ASSERT = 'aiAssertLog';
const LOG_MAX_ASSERT = 20;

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

  /**
   * ============================================================
   * ai:explain —— 阶段 2「失败原因解释」（第一个真功能）
   * ============================================================
   * 入参只有 `{collection, id}`：界面**不传记录内容**，主进程自己读库。
   * 这不只是为了省事 —— 界面传内容就等于「界面能决定发出去什么」，
   * 而外发闸门（forRecord）在主进程这一侧，口径只有一个。
   *
   * 返回形状见 docs/AI接入规划.md §4 阶段 2 与本仓 scripts/test-ai-explain.cjs：
   *   { ok, code, message, sections:{causes,next,unsure}, meta:{model,ms,hits,warnings} }
   * `sections` 的填法（**唯一两处非空**）：
   *   · `code:'ok'` —— 解析出的三段；
   *   · `code:'parse-failed'` —— 模型确实回了内容但不是三段，这里放 `aiPrompts` 的原文兜底
   *     （causes / next 为空，unsure 首行是 `（没能解析成三段，下面是原文）`，后面是原文行），
   *     `ok` 仍是 false，界面按 ok 判断「这不是结构化结论」。
   * 其余所有 code（not-configured / blocked / no-record / timeout / network / http-NNN /
   * bad-response）**三段必须是空数组**：那些情况压根没有内容可显示。
   * 错误分层（规划 §5 第 3 条）：not-configured / blocked / no-record 是「没问到」，
   * timeout / network / http-NNN 是「没连上」，bad-response / parse-failed 是「答得不认识」。
   * 三种文案必须能分清，不许都退化成一句「出错了」。
   */
  handle('ai:explain', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    const emptySections = () => ({ causes: [], next: [], unsure: [] });
    const collection = String((payload && payload.collection) || '').trim();
    const id = String((payload && payload.id) || '').trim();

    const cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');

    /** 没发请求就结束的路径（不落审计：一个字都没出去，没什么可记的） */
    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, sections: emptySections() },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine([]), warnings: [] }, meta || {})
        }
      );

    /* ---- ① 没配好就不许发（文案照抄 describeState，不另写一套） ---- */
    if (!canCall({ ...cfg, hasKey })) {
      return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    }

    /* ---- ② 主进程自己读库 ---- */
    if (!id) return stop('no-record', '这条记录已经不在了（没带 id），刷新一下列表再试');
    let rec = null;
    try {
      rec = store.get(id, {});
    } catch (err) {
      rec = null;
    }
    if (!rec) return stop('no-record', '这条记录已经不在了，刷新一下列表');
    if (collection && rec.collection && rec.collection !== collection) {
      return stop('no-record', '这条记录已经不在了（集合对不上，期望 ' + collection + ' 实际 ' + rec.collection + '），刷新一下列表');
    }

    /* ---- ③ 外发闸门：never 直接拦，其余先脱敏 ---- */
    const realCollection = rec.collection || collection;
    const share = forRecord(realCollection, rec.data && typeof rec.data === 'object' ? rec.data : {});
    const warnings = Array.isArray(share.warnings) ? share.warnings.slice() : [];
    if (!share.allowed || share.blocked) {
      // 被拦下的内容一个字都不回显：sections 空、message 里也不带原值
      return stop('blocked', '这条记录标记为「禁止外发」，一个字都没发出去（要解释就在记录里把外发策略改成「脱敏后可外发」）', {
        warnings,
        hits: hitsLine([])
      });
    }

    /**
     * ④ 补一道路径折叠。
     * forRecord 只做「结构字段 + 正文正则」，**不折 Windows 绝对路径**
     * （规划 §4 阶段 0 把折叠只给了 paste / digest 两个出口）。
     * 失败记录里偏偏最常见 D:\…\客户A项目\… 这种路径，所以这里把每个字符串叶子
     * 再过一遍 forPaste（那个出口是「强制脱敏 + 含 maskPath」），不自己写一份打码。
     */
    const extraHits = [];
    const outgoing = throughTextOutlet(share.data, extraHits);
    const hits = (share.hits || []).concat(extraHits);

    /* ---- ⑤ 密钥只在这一刻解出来，只进请求头 ---- */
    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) {
        return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
      }
    }

    /* ---- ⑥ 组装请求：单次、带超时、不重试 ---- */
    const messages = buildExplainMessages({
      collection: realCollection,
      title: rec.title || (outgoing && outgoing.name) || '',
      kind: outgoing && outgoing.kind,
      result: outgoing && outgoing.result,
      assertion: pickAssertion(outgoing),
      data: outgoing
    });

    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (needsKey(cfg)) headers.authorization = 'Bearer ' + apiKey;

    const body = JSON.stringify({ model: cfg.model, messages, temperature: 0.2, stream: false });
    const url = buildChatUrl(cfg);

    /** 发出去之后的所有出口都走这里：顺手落一条审计（不含正文）再返回 */
    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          collection: realCollection,
          id: rec.id,
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX) list.shift();
        store.setMeta(LOG_KEY, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

/**
     * 发出去之后的失败出口。
     *
     * `sections` 默认给空数组 —— 没连上 / 被拦 / 没记录这些情况压根没有内容可显示，
     * 别为了「形状统一」塞点东西进去（那会被界面当成模型说的话读）。
     * 唯一的例外是 parse-failed：模型**确实回了内容**，只是不是三段格式，
     * 那种情况把 aiPrompts 的原文兜底原样透出来（见下面 ⑧），让人至少能读到它说了什么。
     */
    const afterRequest = (code, message, meta, sections) =>
      finish(
        Object.assign(
          { ok: false, code, message, sections: sections || emptySections() },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(cfg.timeoutMs) : undefined
      });
      const ms = Date.now() - started;
      const text = await res.text().catch(() => '');

      if (!res.ok) {
        return afterRequest('http-' + res.status, httpMessage(res.status, ms, text, apiKey), { ms });
      }

      /* ---- ⑦ 响应体：不是 JSON / 没有 content，都要说清是哪一种 ---- */
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return afterRequest(
          'bad-response',
          '模型回的不是 JSON（' + ms + 'ms）：地址可能填到了网页或代理页上，接口应该是 …/chat/completions。原文开头：' + clip(scrub(text, apiKey), 160),
          { ms }
        );
      }
      if (parsed && parsed.error) {
        return afterRequest('bad-response', '模型服务报错（' + ms + 'ms）：' + clip(scrub(errorTextOf(parsed), apiKey), 200), { ms });
      }
      const content = contentOfReply(parsed);
      if (!content) {
        return afterRequest(
          'bad-response',
          '模型的回复里没有 content 字段（' + ms + 'ms）：多半是模型名不认或这个接口不兼容，检查一下模型名',
          { ms }
        );
      }

      /**
       * ---- ⑧ 解析：认不出三段就叫 parse-failed ----
       * 但仍然把 parseExplainReply 自己产出的**原文兜底**塞回 sections（unsure 首行是指定的标记，
       * 后面是原文行），并保持 ok:false —— 界面看 ok 就知道「这不是结构化结论」，
       * 同时用户还能读到模型到底说了什么。白等一次请求不给东西是最糟的结果。
       */
      const sections = parseExplainReply(content);
      if (sections.unsure.length && sections.unsure[0] === RAW_FALLBACK_MARK) {
        return afterRequest(
          'parse-failed',
          '模型回了话，但不是三段格式（' + ms + 'ms）：下面显示的是原文，别当结论读。可以再点一次，或者换个模型',
          { ms },
          sections
        );
      }

      return finish({
        ok: true,
        code: 'ok',
        message: '模型解释完了（' + ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）',
        sections,
        meta: { model: cfg.model || '', ms, hits: hitsLine(hits), warnings }
      });
    } catch (err) {
      const ms = Date.now() - started;
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return afterRequest(
          'timeout',
          '等了 ' + cfg.timeoutMs + 'ms 模型没回应（超时）：这不是「模型说不知道」，是压根没问到。地址对不对、模型是不是在忙、这台机器出不出得去，三选一',
          { ms }
        );
      }
      return afterRequest('network', '连不上模型服务（' + ms + 'ms）：' + clip(scrub(err && err.message, apiKey), 160), { ms });
    }
  });

  /**
   * ============================================================
   * ai:suggestAssertions —— 阶段 3「断言建议」
   * ============================================================
   * 入参同样只有 `{collection, id}`（界面不传内容，理由同 ai:explain）。
   *
   * 和 ai:explain 的四处不同，都是有意的：
   *   ① **先看有没有响应**：记录里没有响应体 / 响应样例就直接回 `no-response`，
   *      一个请求都不发 —— 没有响应就没法挑「值得断言的字段」，问了也是让模型编；
   *   ② **不写库**：这个通道只读记录、只回候选。勾了才由界面把候选做成积木，
   *      不勾时记录（含 data）一个字节都不变（规划 §4 阶段 3 的验收条件）；
   *   ③ 审计落在**单独的键** `aiAssertLog`（上限同样 20），只有元信息，没有 prompt 与回复正文；
   *   ④ `parse-failed` 时 `candidates` 是空数组 —— 解释失败能显示原文，这里原文没用：
   *      散文凑不成断言，硬塞进去等于把散文当断言读。
   *
   * 返回形状（字段名界面已按这个在写，别改名）：
   *   { ok, code, message, candidates:[{kind,path,expect,reason,confidence}], meta:{model,ms,hits,warnings} }
   * code 的六类语义：
   *   not-configured / blocked / no-record / no-response —— 没问到（一个字都没出去）；
   *   timeout / network / http-NNN                        —— 没连上；
   *   bad-response / parse-failed                         —— 答得不认识（连上了，但给的东西用不了）。
   */
  handle('ai:suggestAssertions', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    const collection = String((payload && payload.collection) || '').trim();
    const id = String((payload && payload.id) || '').trim();

    const cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');

    /** 没发请求就结束的路径（不落审计：一个字都没出去，没什么可记的） */
    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, candidates: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine([]), warnings: [] }, meta || {})
        }
      );

    /* ---- ① 没配好就不许发（文案照抄 describeState，不另写一套） ---- */
    if (!canCall({ ...cfg, hasKey })) {
      return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    }

    /* ---- ② 主进程自己读库 ---- */
    if (!id) return stop('no-record', '这条记录已经不在了（没带 id），刷新一下列表再试');
    let rec = null;
    try {
      rec = store.get(id, {});
    } catch (err) {
      rec = null;
    }
    if (!rec) return stop('no-record', '这条记录已经不在了，刷新一下列表');
    if (collection && rec.collection && rec.collection !== collection) {
      return stop('no-record', '这条记录已经不在了（集合对不上，期望 ' + collection + ' 实际 ' + rec.collection + '），刷新一下列表');
    }

    /* ---- ③ 外发闸门：never 直接拦，其余先脱敏 ---- */
    const realCollection = rec.collection || collection;
    const share = forRecord(realCollection, rec.data && typeof rec.data === 'object' ? rec.data : {});
    const warnings = Array.isArray(share.warnings) ? share.warnings.slice() : [];
    if (!share.allowed || share.blocked) {
      // 被拦下的内容一个字都不回显：candidates 空、message 里也不带原值
      return stop('blocked', '这条记录标记为「禁止外发」，一个字都没发出去（要建议断言就在记录里把外发策略改成「脱敏后可外发」）', {
        warnings,
        hits: hitsLine([])
      });
    }

    /* ---- ④ 补一道路径折叠（forRecord 不折 Windows 绝对路径，理由同 ai:explain） ---- */
    const extraHits = [];
    const outgoing = throughTextOutlet(share.data, extraHits);
    const hits = (share.hits || []).concat(extraHits);

    /* ---- ⑤ 没有响应就别问（这条是最省的，也是最不容易被编的） ---- */
    const resp = pickResponse(outgoing);
    if (!resp.body) {
      return stop('no-response', '这条记录里没有响应体 / 响应样例，没有响应就没法建议断言：先去把接口跑一次，或者把响应示例补上再点', {
        warnings,
        hits: hitsLine(hits)
      });
    }

    /* ---- ⑥ 密钥只在这一刻解出来，只进请求头 ---- */
    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) {
        return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
      }
    }

    /* ---- ⑦ 组装请求：单次、带超时、不重试 ---- */
    const messages = buildAssertionMessages({
      collection: realCollection,
      title: rec.title || (outgoing && outgoing.name) || '',
      method: outgoing && outgoing.method,
      url: outgoing && outgoing.url,
      status: resp.status,
      headers: resp.headers,
      responseBody: resp.body,
      ms: resp.ms,
      source: resp.source
    });

    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (needsKey(cfg)) headers.authorization = 'Bearer ' + apiKey;

    const body = JSON.stringify({ model: cfg.model, messages, temperature: 0.2, stream: false });
    const url = buildChatUrl(cfg);

    /** 发出去之后的所有出口都走这里：顺手落一条审计（不含正文）再返回 */
    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_ASSERT, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          collection: realCollection,
          id: rec.id,
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          count: Array.isArray(result.candidates) ? result.candidates.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_ASSERT) list.shift();
        store.setMeta(LOG_KEY_ASSERT, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    /** 发出去之后的失败出口：candidates 一律空数组（没内容就别填，别让人把占位当断言） */
    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, candidates: [] },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(cfg.timeoutMs) : undefined
      });
      const ms = Date.now() - started;
      const text = await res.text().catch(() => '');

      if (!res.ok) {
        return afterRequest('http-' + res.status, httpMessage(res.status, ms, text, apiKey), { ms });
      }

      /* ---- ⑧ 响应体：不是 JSON / 没有 content，都要说清是哪一种 ---- */
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return afterRequest(
          'bad-response',
          '模型回的不是 JSON（' + ms + 'ms）：地址可能填到了网页或代理页上，接口应该是 …/chat/completions。原文开头：' + clip(scrub(text, apiKey), 160),
          { ms }
        );
      }
      if (parsed && parsed.error) {
        return afterRequest('bad-response', '模型服务报错（' + ms + 'ms）：' + clip(scrub(errorTextOf(parsed), apiKey), 200), { ms });
      }
      const content = contentOfReply(parsed);
      if (!content) {
        return afterRequest(
          'bad-response',
          '模型的回复里没有 content 字段（' + ms + 'ms）：多半是模型名不认或这个接口不兼容，检查一下模型名',
          { ms }
        );
      }

      /**
       * ---- ⑨ 解析 + 清洗 ----
       * 一条都没通过就直接 parse-failed，并把**每条被丢掉的原因**拼进 message：
       * 用户能看出是「模型乱写」还是「模型给了但格式不符」，而不是只收到一句「解析失败」。
       */
      const reply = parseAssertionReply(content);
      for (const w of reply.warnings) warnings.push(w);

      if (!reply.candidates.length) {
        return afterRequest(
          'parse-failed',
          '模型回了话，但一条能用的断言都没有（' + ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里没有可用的断言', 200) + '。可以再点一次，或者换个模型',
          { ms }
        );
      }

      return finish({
        ok: true,
        code: 'ok',
        message:
          '模型给了 ' + reply.candidates.length + ' 条候选断言（' + ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：勾了才进流程，不勾不影响这条记录',
        candidates: reply.candidates,
        meta: { model: cfg.model || '', ms, hits: hitsLine(hits), warnings }
      });
    } catch (err) {
      const ms = Date.now() - started;
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return afterRequest(
          'timeout',
          '等了 ' + cfg.timeoutMs + 'ms 模型没回应（超时）：这不是「模型说没建议」，是压根没问到。地址对不对、模型是不是在忙、这台机器出不出得去，三选一',
          { ms }
        );
      }
      return afterRequest('network', '连不上模型服务（' + ms + 'ms）：' + clip(scrub(err && err.message, apiKey), 160), { ms });
    }
  });
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 把可能出现密钥的文本再抹一层。
 * 密钥**只在请求头里出现一次**，但服务器回执 / 代理页里可能回显 Authorization，
 * 而这条文本会进 message 直接显示在界面上 —— 就地吃掉，别赌它不会出现。
 */
function scrub(text, apiKey) {
  let t = String(text === undefined || text === null ? '' : text);
  t = t.replace(/(Bearer\s+)\S+/gi, '$1***');
  if (apiKey) t = t.split(String(apiKey)).join('***');
  return t;
}

/**
 * 聊天补全的地址。
 *
 * 拼法和 shared/aiConfig.js 的 buildProbeUrl **同一套规则**：
 * baseUrl（已在 normalizeConfig 里去空白去末尾斜杠）+ 协议自己的路径，不带查询串。
 * 差别只在路径本身：探活用 /models、/api/tags（便宜），真解释用 chat/completions。
 *
 * ollama 走 `/v1/chat/completions` 而不是原生的 `/api/chat`：
 * 平台只写一套请求体和一套响应解析（`choices[0].message.content`），
 * ollama 自带这个 OpenAI 兼容端点，混用两种响应形状等于多一份解析要维护。
 */
function buildChatUrl(cfg) {
  const c = normalizeConfig(cfg);
  if (!c.baseUrl) return '';
  const path = providerInfo(c.provider).value === 'ollama' ? '/v1/chat/completions' : '/chat/completions';
  return c.baseUrl + path;
}

/**
 * 把结构里每个字符串叶子再过一遍 forPaste（强制脱敏出口，含 Windows 路径折叠）。
 * 只用它补 forRecord 不做的「路径折叠」，不替代 forRecord。
 */
function throughTextOutlet(node, hits) {
  if (typeof node === 'string') {
    const r = forPaste(node);
    for (const h of (r && r.hits) || []) hits.push({ path: '', kind: h.kind });
    return r ? r.data : node;
  }
  if (Array.isArray(node)) return node.map((v) => throughTextOutlet(v, hits));
  if (node && typeof node === 'object') {
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) return node;
    const out = {};
    for (const k of Object.keys(node)) out[k] = throughTextOutlet(node[k], hits);
    return out;
  }
  return node;
}

/**
 * 从一条记录里把「响应」抠出来（断言建议要的就是这一段）。
 *
 * 记录形状不统一，所以按字段名挨个试，**不猜结构**：
 *   响应体：respExample（接口记录的「响应示例」，Apifox 同步过来的）> responseBody > respBody
 *          > responseSample > respSample > response；`response` 是个对象时再从它的 body/data/text 里取；
 *   只有 Schema 时（respSchema）也用 —— 规划 §4 阶段 3 的验收里就有「一条返回 Schema」，
 *   字段路径照 Schema 走，但提示词里会写明「示例值不能当实测值」；
 *   状态码：respStatus > statusCode > status；
 *   响应头：respHeaders > responseHeaders（数组 [{name,value}] / 对象 / 原始文本都收）；
 *   耗时：respMs > elapsedMs > responseTimeMs（只用于告诉模型「这条大概多快」）。
 *
 * @returns {{body:string, status:string, headers:string, ms:string, source:'example'|'schema'|''}}
 *   `body` 是**已经排成文本**的响应体；空串表示这条记录压根没有响应（调用方据此回 no-response）。
 */
function pickResponse(data) {
  const d = data && typeof data === 'object' ? data : {};
  const box = d.response && typeof d.response === 'object' && !Array.isArray(d.response) ? d.response : null;

  const EXAMPLE_KEYS = ['respExample', 'responseBody', 'respBody', 'responseSample', 'respSample', 'response'];
  let body = '';
  let source = '';
  for (const key of EXAMPLE_KEYS) {
    // `response` 是个对象时不当正文（里面还混着 status / headers），交给下面的 box 分支拆开取
    if (key === 'response' && d.response && typeof d.response === 'object' && !Array.isArray(d.response)) continue;
    const t = asText(d[key]);
    if (t) {
      body = t;
      source = 'example';
      break;
    }
  }
  if (!body && box) {
    for (const key of ['body', 'data', 'text', 'content']) {
      const t = asText(box[key]);
      if (t) {
        body = t;
        source = 'example';
        break;
      }
    }
  }
  if (!body) {
    const schema = asText(d.respSchema);
    if (schema) {
      body = schema;
      source = 'schema';
    }
  }

  let status = '';
  for (const key of ['respStatus', 'statusCode', 'status']) {
    if (d[key] !== undefined && d[key] !== null && String(d[key]).trim()) {
      status = String(d[key]).trim();
      break;
    }
  }
  if (!status && box) {
    for (const key of ['status', 'statusCode']) {
      if (box[key] !== undefined && box[key] !== null && String(box[key]).trim()) {
        status = String(box[key]).trim();
        break;
      }
    }
  }

  let headers = '';
  for (const key of ['respHeaders', 'responseHeaders']) {
    const t = headersText(d[key]);
    if (t) {
      headers = t;
      break;
    }
  }
  if (!headers && box) headers = headersText(box.headers);

  let ms = '';
  for (const key of ['respMs', 'elapsedMs', 'responseTimeMs']) {
    const n = Number(d[key]);
    if (isFinite(n) && n > 0) {
      ms = String(Math.round(n));
      break;
    }
  }

  return { body, status, headers, ms, source };
}

/** 任意值 → 可读文本（对象/数组走 JSON，空值走空串） */
function asText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2).trim();
    } catch (e) {
      return '';
    }
  }
  return '';
}

/** 响应头 → 一行一个「名字: 值」（数组 [{name,value}] / 对象 / 原始文本三种都收） */
function headersText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  const lines = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name === undefined ? '' : item.name).trim();
      if (!name) continue;
      lines.push(name + ': ' + String(item.value === undefined ? '' : item.value).trim());
    }
    return lines.join('\n');
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) lines.push(key + ': ' + String(value[key]));
    return lines.join('\n');
  }
  return '';
}

/** 断言的预期与实际：记录里可能写成 assertion/assert 对象，也可能就散在 expected/actual */
function pickAssertion(data) {
  const d = data && typeof data === 'object' ? data : {};
  const inner =
    (d.assertion && typeof d.assertion === 'object' && d.assertion) ||
    (d.assert && typeof d.assert === 'object' && d.assert) ||
    {};
  const expected = inner.expected !== undefined ? inner.expected : d.expected;
  const actual = inner.actual !== undefined ? inner.actual : d.actual;
  return {
    expected: expected === undefined ? '' : expected,
    actual: actual === undefined ? '' : actual
  };
}

/** HTTP 非 2xx 的一句话：要能看出「是我配错了」还是「对面服务坏了」 */
function httpMessage(status, ms, text, apiKey) {
  const tail = clip(scrub(text, apiKey), 160);
  const suffix = tail ? '：' + tail : '';
  if (status === 401 || status === 403) return '这个 Key 被拒了（HTTP ' + status + '，' + ms + 'ms）：去设置里核对密钥和权限' + suffix;
  if (status === 404) return '这个地址上没有接口（HTTP 404，' + ms + 'ms）：服务地址要多填一层 /v1 这类前缀，或者模型名不对' + suffix;
  if (status === 429) return '被限流了（HTTP 429，' + ms + 'ms）：等一会儿再点，别连击' + suffix;
  if (status >= 500) return '模型服务自己出错了（HTTP ' + status + '，' + ms + 'ms）：这是对面服务端的问题，不是你的配置' + suffix;
  return '模型服务回了 HTTP ' + status + '（' + ms + 'ms）' + suffix;
}

/** 错误响应里的那句话（各家形状不一，能拿到就带上） */
function errorTextOf(parsed) {
  const e = parsed && parsed.error;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return e.message || e.msg || JSON.stringify(e);
}

/**
 * 从响应体里取回复正文。两种形状都认：
 *   OpenAI 兼容：{choices:[{message:{content}}]} / {choices:[{text}]}
 *   ollama 原生：{message:{content}}
 * 拿不到就返回空串（调用方据此判 bad-response，而不是当成空白回复）。
 */
function contentOfReply(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const pick = (v) => {
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) {
      return v
        .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    }
    return '';
  };
  const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  const fromChoice = choice ? pick(choice.message && choice.message.content) || pick(choice.text) : '';
  if (fromChoice) return fromChoice;
  const fromNative = parsed.message ? pick(parsed.message.content) : '';
  if (fromNative) return fromNative;
  return pick(parsed.content);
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

module.exports = { register, parseModels, buildChatUrl, contentOfReply, pickResponse };
