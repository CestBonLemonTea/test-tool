'use strict';
/**
 * ipc-ai.js —— 「AI 接入」配置域（默认关闭，配了才联网）。
 *
 * 这一块的存在只是为了「以后平台自己调模型」时有地方填地址和密钥。
 * 它不改变任何现有行为：enabled 不是 true 时，平台仍然一行网络请求都不发。
 *
 * 通道：ai:config / ai:save / ai:test（配置）+ ai:explain（阶段 2 失败原因解释）
 *      + ai:suggestAssertions（阶段 3 断言建议）+ ai:suggestLocators（阶段 4 元素定位建议）
 *      + ai:clusterNotes（阶段 5 压测报告解读）
 *      + 第一批只读审查：ai:reviewIntent（代码生成意图审查）/ ai:explainOutput（代码调试输出解释）
 *        / ai:reviewJmx（脚本生成 JMX 只读审查）。这三个的入参是用户手上那段文本，主进程侧
 *        每一个字符串叶子都先过 forPaste（强制脱敏）再截断，绝不写库、只回结果。
 * ai:explain / ai:suggestAssertions 的三条硬约束（改之前先读）：
 *   ① 界面只传 `{collection, id}`，**记录由主进程自己读**，不接受界面塞内容；
 *   ② 往外发的每一字节都过 shared/shareForModel.js 的 forRecord（never 直拦、先脱敏）；
 *   ③ 落审计只落「问过谁、发了多少、命中几处脱敏」，**不落 prompt 正文与模型回复**。
 * ai:clusterNotes 的第 ① 条反过来：它的入参**就是**聚合摘要（界面算不出整份报告），
 * 但同样不许自带脱敏 —— 每类都过 forDigest 的字段白名单，见下面那个通道的注释。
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
  CAPABILITIES,
  CAPABILITY_KEYS,
  capabilityInfo,
  capabilityEnabled,
  capabilityTimeout,
  normalizeConfig,
  providerInfo,
  needsKey,
  buildProbeUrl,
  checkBaseUrl,
  describeState,
  canCall
} = require('../../shared/aiConfig');

const { forRecord, forPaste, forDigest } = require('../../shared/shareForModel');
const {
  buildExplainMessages,
  parseExplainReply,
  RAW_FALLBACK_MARK,
  buildAssertionMessages,
  parseAssertionReply,
  buildClusterNoteMessages,
  parseClusterNotes,
  CLUSTER_MAX,
  buildLocatorMessages,
  parseLocatorReply,
  LOCATOR_HTML_MAX_CHARS,
  buildIntentReviewMessages,
  buildOutputExplainMessages,
  buildJmxReviewMessages,
  parseReviewIssuesReply,
  parseJmxReviewReply,
  INTENT_CODE_MAX_CHARS,
  INTENT_STEPS_MAX_COUNT,
  INTENT_STEP_MAX_CHARS,
  JMX_XML_MAX_CHARS,
  OUTPUT_TEXT_MAX_CHARS,
  buildConfigReviewMessages,
  parseConfigReviewReply,
  CONFIG_YAML_MAX_CHARS,
  CONFIG_TESTNG_MAX_CHARS,
  buildFlowDraftMessages,
  parseFlowDraftReply,
  FLOW_DRAFT_DESC_MAX_CHARS
} = require('../../shared/aiPrompts');

/** 流程草稿的「可用动作清单」来源：草稿里的 actionId 只能从这份清单里选 */
const UI_ACTIONS = require('../../shared/uiActions').UI_ACTIONS || [];
const API_ACTIONS = require('../../shared/apiActions').API_ACTIONS || [];

/**
 * summarizeHits 来自 shared/redact.js，但**包一层 try/catch**：
 * 那个模块要是哪天缺件/导出变了，这里不能连带把整个主进程带崩
 * （shareForModel 对它的依赖也是这么处理的）。降级只影响摘要措辞，不影响脱敏本身。
 */
let summarizeHits = null;
let redactLib = null;
try {
  const redact = require('../../shared/redact.js');
  redactLib = redact;
  if (redact && typeof redact.summarizeHits === 'function') summarizeHits = redact.summarizeHits;
} catch (e) {
  summarizeHits = null;
}

/** 字段名是不是敏感名（借 redact 的同一套口径试一次，不另起一份词表） */
function isReviewSecretName(name) {
  if (!redactLib || typeof redactLib.maskByName !== 'function') return false;
  try {
    const probe = redactLib.maskByName({ [name]: 'x' });
    return !!(probe && probe.value && probe.value[name] === redactLib.MASK);
  } catch (e) {
    return false;
  }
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

/**
 * forDigest 的返回值，`data` 收窄成「任意字段」。
 *
 * 为什么在本地再声明一次：shared/shareForModel.js 的 @returns 写的是 `{data:object}`，
 * 于是 `share.data.samples` / `keyShare.data.key` 一律报「属性不存在」。
 * 那个文件不归本批次改，所以在调用方把 data 放宽成索引访问 —— 语义上也确实如此：
 * data 的内容完全由传进去的 `fields` 白名单决定，调用点才知道有什么字段。
 *
 * @typedef {object} DigestShare
 * @property {{[k: string]: any}} data 只含白名单里挑出来的字段，再脱敏
 * @property {Array<{path: string, kind: string}>} hits
 * @property {boolean} blocked
 * @property {string[]} warnings
 */

/**
 * 把 forDigest 的 `{data:object}` 返回值窄化成 {@link DigestShare}。
 *
 * @param {{data: object, hits: Array<{path: string, kind: string}>, blocked: boolean, warnings: string[]}} share
 * @returns {DigestShare}
 */
function asDigestShare(share) {
  return /** @type {DigestShare} */ (/** @type {unknown} */ (share));
}

const CONFIG_KEY = 'aiConfig';
const SECRET_KEY = 'aiKey';

/** 审计键：只记「问过谁 / 发了多少 / 命中几处」，不记 prompt 与回复正文（规划 §8 第 1 条） */
const LOG_KEY = 'aiExplainLog';
const LOG_MAX = 20;

/** 断言建议单独一份审计（和解释失败分开：两种功能的成本/结论不该混在一张表里） */
const LOG_KEY_ASSERT = 'aiAssertLog';
const LOG_MAX_ASSERT = 20;

/** 报告解读单独一份审计：只记「几类 / 哪个模型 / 耗时 / 命中几处」，不记 prompt 与回复正文 */
const LOG_KEY_CLUSTER = 'aiClusterLog';
const LOG_MAX_CLUSTER = 20;

/** 定位建议单独一份审计：只记「哪个模型 / 耗时 / 命中几处脱敏 / 几条候选」，不记 prompt 与回复正文 */
const LOG_KEY_LOCATOR = 'aiLocatorLog';
const LOG_MAX_LOCATOR = 20;

/** 第一批只读审查各自一份审计：只记元信息（模型 / 耗时 / 命中几处 / 几条），不记 prompt 与回复正文 */
const LOG_KEY_INTENT = 'aiIntentLog';
const LOG_MAX_INTENT = 20;
const LOG_KEY_OUTPUT = 'aiOutputLog';
const LOG_MAX_OUTPUT = 20;
const LOG_KEY_JMX = 'aiJmxLog';
const LOG_MAX_JMX = 20;
/** 第二批只读 AI（v1.6.0）各自的审计：同样只记元信息（模型 / 耗时 / 命中几处 / 几条），不记正文 */
const LOG_KEY_CONFIG = 'aiConfigLog';
const LOG_MAX_CONFIG = 20;
const LOG_KEY_FLOW = 'aiFlowLog';
const LOG_MAX_FLOW = 20;

/** 每类最多发几条样本（规划 §4 阶段 5：每类 3~5 条），每条最多多少字 */
const CLUSTER_SAMPLE_KEEP = 5;
const CLUSTER_SAMPLE_MAX_CHARS = 300;

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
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
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    /* 每条能力单独一条回执：界面拿它决定「这按钮渲不渲染」「超时显示多少」 */
    const perCapability = {};
    for (const c of CAPABILITIES) {
      perCapability[c.key] = {
        enabled: capabilityEnabled(cfg, c.key),
        timeoutMs: capabilityTimeout(cfg, c.key),
        canCall: canCall({ ...cfg, hasKey }, c.key)
      };
    }
    return {
      ...cfg,
      hasKey,
      secureAvailable: security.available(),
      providers: PROVIDERS,
      capabilities: cfg.capabilities,
      state: describeState({ ...cfg, hasKey }),
      canCall: canCall({ ...cfg, hasKey }),
      perCapability
    };
  }

  /**
   * 某条能力被关掉时的统一文案。走的是**配置里的开关**（不是报错）：
   * 用户自己关的，说清楚「去哪打开」，别让他以为是坏了。
   */
  function capabilityOffText(key) {
    const info = capabilityInfo(key);
    return (info ? '「' + info.label + '」' : '这条 AI 能力') + '已在「设置 → AI 接入」里关掉了：想用就回去把对应开关打开（不用别的 AI 能力时，关掉它也能少一份外发）';
  }

  /**
   * 给「这条能力」套上它自己的超时：超出 global 的由各通道自己传下去。
   * 浅拷贝一份 cfg —— 不改调用方的 cfg，几张面板各用各的超时互不影响。
   */
  function forCapability(cfg, key) {
    return Object.assign({}, cfg, { timeoutMs: capabilityTimeout(cfg, key) });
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
    /**
     * 能力表按 key 合并：老配置里已经关掉的能力，不能因为这次只改了一条而丢；
     * 同一条能力里只改 enabled 时，它自己的 timeoutMs 也要留着。
     */
    const mergedCaps = Object.assign({}, prev.capabilities || {});
    if (payload.capabilities && typeof payload.capabilities === 'object') {
      for (const k of Object.keys(payload.capabilities)) {
        mergedCaps[k] = Object.assign({}, mergedCaps[k] || {}, payload.capabilities[k] || {});
      }
    }
    const next = normalizeConfig({
      enabled: payload.enabled === undefined ? prev.enabled : payload.enabled === true,
      provider: payload.provider === undefined ? prev.provider : payload.provider,
      baseUrl: payload.baseUrl === undefined ? prev.baseUrl : payload.baseUrl,
      model: payload.model === undefined ? prev.model : payload.model,
      timeoutMs: payload.timeoutMs === undefined ? prev.timeoutMs : payload.timeoutMs,
      capabilities: mergedCaps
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
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    if (!cfg.enabled) return { ok: false, code: 'not-configured', message: '还没开启 AI 接入，先打开上面的开关' };
    if (!cfg.baseUrl) return { ok: false, code: 'not-configured', message: '还没填服务地址' };
    const urlCheck = checkBaseUrl(cfg.baseUrl);
    if (!urlCheck.ok) return { ok: false, code: 'bad-url', message: urlCheck.error };

    const url = buildProbeUrl(cfg);
    const headers = { accept: 'application/json' };
    /**
     * 解出来的密钥既进请求头、也进 scrub 的白名单（P1-5）。
     * 服务端回显 / 代理页可能把 Authorization 原样吐回来，这条 message 会直接显示在界面上，
     * 所以和 explain / assertion / locator / cluster 那四处一样，先 scrub 再 clip。
     */
    let apiKey = '';
    if (needsKey(cfg)) {
      const key = readKey();
      if (!key) return { ok: false, code: 'no-key', message: '这个协议要 API Key，先填一个' };
      apiKey = key;
      headers.authorization = 'Bearer ' + key;
    }
    const started = Date.now();
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(cfg.timeoutMs) });
      const read = await readReplyBody(res);
      if (!read.ok) {
        const f = readFailReply(read, cfg, started, apiKey);
        return { ok: false, code: f.code, message: f.message, ms: f.ms };
      }
      const text = read.text;
      const ms = Date.now() - started;
      if (!res.ok) {
        return {
          ok: false,
          code: 'http-' + res.status,
          message: '服务回了 HTTP ' + res.status + '（' + ms + 'ms）：' + clip(scrub(text, apiKey), 160),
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
      return { ok: false, code: 'network', message: '连不上（' + ms + 'ms）：' + clip(scrub(e && e.message, apiKey), 160), ms };
    }
  });

  /**
   * 把响应体整段读完：超时被掐断 / 读到一半断线要分得出来，不许再 `.catch(() => '')` 吞成空串。
   * 空串会让上层判成「不是 JSON」，把超时或断线误报成「地址填错了」。
   */
  async function readReplyBody(res) {
    try {
      return { ok: true, text: await res.text() };
    } catch (err) {
      const name = err && err.name;
      return {
        ok: false,
        timeout: name === 'TimeoutError' || name === 'AbortError',
        errMsg: String((err && err.message) || err || '')
      };
    }
  }

  /** 响应体读失败时的统一回执：读超时归 timeout，半路断线归 network，文案写明卡在哪一段 */
  function readFailReply(read, cfg, started, apiKey) {
    const ms = Date.now() - started;
    if (read.timeout) {
      return {
        ok: false,
        code: 'timeout',
        message:
          '等了 ' + cfg.timeoutMs + 'ms 模型还没把话说完（超时）：请求已经发出去了，是回话太慢或太长。' +
          '到设置里把这条能力的超时时间调大（比如 30 秒），或者过一会儿再点一次',
        ms
      };
    }
    return {
      ok: false,
      code: 'network',
      message:
        '模型开始回了，但响应读到一半断了（' + ms + 'ms）：' + clip(scrub(read.errMsg, apiKey), 160) +
        '。再点一次；每次都断就查网络或代理',
      ms
    };
  }

  /** 响应体是空的 / 不是 JSON 时的人话：两种情况分开说，别都怪「地址填错了」 */
  function badBodyMessage(text, ms, apiKey) {
    if (!String(text || '').trim()) {
      return (
        '模型服务这次回了空响应（HTTP 200，' + ms + 'ms 没有任何内容）：不是地址或密钥的问题，' +
        '多半是模型服务抖了一下。再点一次；连着几次都空就换个模型或稍后再试'
      );
    }
    return (
      '模型回的不是 JSON（' + ms + 'ms）：地址可能填到了网页或代理页上，接口应该是 …/chat/completions。原文开头：' +
      clip(scrub(text, apiKey), 160)
    );
  }

  /**
   * 发一次聊天补全请求（第一批只读通道共用）：单次、带超时、不重试。
   * 只管「拿到 content」这一段；入参筛洗、解析与审计由各通道自己负责。
   * 放在 clusterNotes 之前：那条静态断言把 clusterNotes 之后到文件尾算作「通道体」，
   * 助手函数放后面会被误当成通道内部的额外 fetch。
   *
   * @returns {Promise<{ok:boolean,content?:string,code?:string,message?:string,ms:number}>}
   */
  async function postChat(cfg, apiKey, messages, started) {
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (needsKey(cfg)) headers.authorization = 'Bearer ' + apiKey;
    const body = JSON.stringify({ model: cfg.model, messages, temperature: 0.2, stream: false });
    try {
      const res = await fetch(buildChatUrl(cfg), {
        method: 'POST',
        headers,
        body,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(cfg.timeoutMs) : undefined
      });
      const read = await readReplyBody(res);
      if (!read.ok) return readFailReply(read, cfg, started, apiKey);
      const text = read.text;
      const ms = Date.now() - started;
      if (!res.ok) return { ok: false, code: 'http-' + res.status, message: httpMessage(res.status, ms, text, apiKey), ms };
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return {
          ok: false,
          code: 'bad-response',
          message: badBodyMessage(text, ms, apiKey),
          ms
        };
      }
      if (parsed && parsed.error) {
        return { ok: false, code: 'bad-response', message: '模型服务报错（' + ms + 'ms）：' + clip(scrub(errorTextOf(parsed), apiKey), 200), ms };
      }
      const content = contentOfReply(parsed);
      if (!content) {
        return {
          ok: false,
          code: 'bad-response',
          message: '模型的回复里没有 content 字段（' + ms + 'ms）：多半是模型名不认或这个接口不兼容，检查一下模型名',
          ms
        };
      }
      return { ok: true, content, ms };
    } catch (err) {
      const ms = Date.now() - started;
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return {
          ok: false,
          code: 'timeout',
          message: '等了 ' + cfg.timeoutMs + 'ms 模型没回应（超时）：这不是「模型看不懂」，是压根没问到。地址对不对、模型是不是在忙、这台机器出不出得去，三选一',
          ms
        };
      }
      return { ok: false, code: 'network', message: '连不上模型服务（' + ms + 'ms）：' + clip(scrub(err && err.message, apiKey), 160), ms };
    }
  }

  /**
   * ============================================================
   * ai:explain —— 阶段 2「失败原因解释」（第一个真功能）
   * ============================================================
   * 入参只有 `{collection, id}`：界面**不传记录内容**，主进程自己读库。
   * 这不只是为了省事 —— 界面传内容就等于「界面能决定发出去什么」，
   * 而外发闸门（forRecord）在主进程这一侧，口径只有一个。
   *
   * 返回形状见 docs/AI功能说明.md 与本仓 scripts/test-ai-explain.cjs：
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

    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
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
    if (!capabilityEnabled(cfg, 'explain')) return stop('capability-off', capabilityOffText('explain'));

    /* 这条能力自己可能有更大的超时（慢模型 / 长响应），之后发请求都用它 */
    cfg = forCapability(cfg, 'explain');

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
      // P1-4：标题也是自由文本（客户名 / 内网地址 / 路径），过同一条强制脱敏出口
      title: safeTitle(rec.title || (outgoing && outgoing.name) || ''),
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
      const read = await readReplyBody(res);
      if (!read.ok) {
        const f = readFailReply(read, cfg, started, apiKey);
        return afterRequest(f.code, f.message, { ms: f.ms });
      }
      const text = read.text;
      const ms = Date.now() - started;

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
          badBodyMessage(text, ms, apiKey),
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

    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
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
    if (!capabilityEnabled(cfg, 'assertions')) return stop('capability-off', capabilityOffText('assertions'));

    cfg = forCapability(cfg, 'assertions');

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
      // P1-4：标题过强制脱敏出口（理由同 ai:explain）
      title: safeTitle(rec.title || (outgoing && outgoing.name) || ''),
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
      const read = await readReplyBody(res);
      if (!read.ok) {
        const f = readFailReply(read, cfg, started, apiKey);
        return afterRequest(f.code, f.message, { ms: f.ms });
      }
      const text = read.text;
      const ms = Date.now() - started;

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
          badBodyMessage(text, ms, apiKey),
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

  /**
   * ============================================================
   * ai:suggestLocators —— 阶段 4「元素定位建议」
   * ============================================================
   * 规划 §4 阶段 4 的原话：
   *   「输入：一段 HTML 片段（forPaste）或圈选区域；输出：2~3 个候选（css / xpath），
   *     每个都跑一次现有校验并显示命中元素个数；只有校验通过的才给「采纳」」。
   * 所以这条通道**只到「候选」为止**：校验是界面拿 sniff:start / sniff:highlight 真跑的，
   * 落库是用户点「采纳」之后走编辑器原来的保存路径。
   *
   * 和另外三条的三个不同（都是有意的）：
   *   ① **入参就是一段 HTML 片段**，没有记录、没有集合 —— 所以脱贫路口只有 forPaste
   *      （强制脱敏、没有「可外发」档：一段从页面上抠下来的 HTML 不知道属于哪条记录）；
   *   ② 先脱敏再截断（不是先截断再脱敏）：截断可能把一段密钥正好切在 8000 上，
   *      剩下的半截就不再匹配任何规则了。宁可多发几个字，也不能留这个口子；
   *   ③ `no-candidate` 与 `parse-failed` 是两种 code：
   *      「回了，但清洗后一条都不剩」和「压根没抠出 JSON」混在一起，
   *      用户会以为模型坏了，其实前一种说明它老老实实说了「这段没稳定特征」。
   *
   * 返回形状（字段名界面已按这个在写，别改名）：
   *   { ok, code, message, candidates:[{mode,selector,reason}], meta:{model,ms,hits,warnings} }
   * code 的语义：
   *   not-configured / no-html                        —— 没问到（一个字都没出去）；
   *   timeout / network / http-NNN                    —— 没连上；
   *   bad-response / parse-failed / no-candidate      —— 答得不认识（连上了，但给的东西用不了）。
   *
   * **绝不写库**：只回候选，审计只落 aiLocatorLog（上限 20、无正文）。
   */
  handle('ai:suggestLocators', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const pageName = String((payload && payload.pageName) || '').trim();
    const pageUrl = String((payload && payload.pageUrl) || '').trim();
    const elementName = String((payload && payload.elementName) || '').trim();

    /** 没发请求就结束的路径（不落审计：一个字都没出去，没什么可记的） */
    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, candidates: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    /* ---- ① 没配好就不许发（文案照抄 describeState，不另写一套） ---- */
    if (!canCall({ ...cfg, hasKey })) {
      return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    }
    if (!capabilityEnabled(cfg, 'locators')) return stop('capability-off', capabilityOffText('locators'));

    cfg = forCapability(cfg, 'locators');

    /* ---- ② 没有 HTML 片段就别问：没有片段，模型只能凭空编一个选择器 ---- */
    const rawHtml = payload && payload.html;
    if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
      return stop(
        'no-html',
        '还没有粘 HTML 片段：在 DevTools 里把目标元素那一块右键 → Copy → Copy element，粘到上面的框里再来一次'
      );
    }

    /* ---- ③ 外发闸门：forPaste（强制脱敏、没有可外发档），然后才截断 ----
     * 片段之外，页面名 / 页面地址 / 元素名也一起过同一道闸门：
     * 地址里天然带着主机名，只洗片段不洗地址，等于洗了个寂寞。 */
    const maskText = (text) => {
      const r = forPaste(String(text === undefined || text === null ? '' : text));
      for (const h of (r && r.hits) || []) hits.push({ path: '', kind: h.kind });
      return String((r && r.data) || '');
    };

    const maskedText = maskText(rawHtml);
    const safePageName = maskText(pageName);
    const safePageUrl = maskText(pageUrl);
    const safeElementName = maskText(elementName);

    let html = maskedText;
    if (html.length > LOCATOR_HTML_MAX_CHARS) {
      html = html.slice(0, LOCATOR_HTML_MAX_CHARS);
      /* 报**用户粘的那段原文**的长度（脱敏会把某些片段缩短，报脱敏后的长度对不上账） */
      warnings.push(
        '这段 HTML 有 ' +
          rawHtml.length +
          ' 个字符，只发了前 ' +
          LOCATOR_HTML_MAX_CHARS +
          ' 个字符（后面的没发：粘少一点、只粘目标元素那一块，候选会更准）'
      );
    }
    if (!html.trim()) {
      return stop('no-html', '这段 HTML 脱敏之后什么都不剩了，没法拿它定位：换一段带结构的片段试试');
    }

    /* ---- ④ 密钥只在这一刻解出来，只进请求头 ---- */
    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) {
        return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
      }
    }

    /* ---- ⑤ 组装请求：单次、带超时、不重试 ---- */
    const messages = buildLocatorMessages({ pageName: safePageName, pageUrl: safePageUrl, elementName: safeElementName, html });

    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (needsKey(cfg)) headers.authorization = 'Bearer ' + apiKey;

    const body = JSON.stringify({ model: cfg.model, messages, temperature: 0.2, stream: false });
    const url = buildChatUrl(cfg);

    /** 发出去之后的所有出口都走这里：顺手落一条审计（只有元信息，没有 prompt 与回复正文） */
    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_LOCATOR, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          count: Array.isArray(result.candidates) ? result.candidates.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_LOCATOR) list.shift();
        store.setMeta(LOG_KEY_LOCATOR, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    /** 发出去之后的失败出口：candidates 一律空数组（没内容就别填，别让人把占位当定位值） */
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
      const read = await readReplyBody(res);
      if (!read.ok) {
        const f = readFailReply(read, cfg, started, apiKey);
        return afterRequest(f.code, f.message, { ms: f.ms });
      }
      const text = read.text;
      const ms = Date.now() - started;

      if (!res.ok) {
        return afterRequest('http-' + res.status, httpMessage(res.status, ms, text, apiKey), { ms });
      }

      /* ---- ⑥ 响应体：不是 JSON / 没有 content，都要说清是哪一种 ---- */
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return afterRequest(
          'bad-response',
          badBodyMessage(text, ms, apiKey),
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

      /* ---- ⑦ 解析 + 清洗：两种失败分开关 ---- */
      const reply = parseLocatorReply(content);
      for (const w of reply.warnings) warnings.push(w);

      if (!reply.jsonOk) {
        return afterRequest(
          'parse-failed',
          '模型回了话，但没按 JSON 数组的格式回（' + ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里找不到 JSON 数组', 200) + '。可以再点一次，或者换个模型',
          { ms }
        );
      }

      if (!reply.candidates.length) {
        return afterRequest(
          'no-candidate',
          '模型回了，但一条能用的定位候选都没有（' +
            ms +
            'ms）：' +
            clip(reply.warnings.join('；') || '这段片段里没有稳定特征', 200) +
            '。换个更完整的片段（把目标元素的父级一起复制）再试，别指望它硬凑',
          { ms }
        );
      }

      return finish({
        ok: true,
        code: 'ok',
        message:
          '模型给了 ' +
          reply.candidates.length +
          ' 条定位候选（' +
          ms +
          'ms' +
          (cfg.model ? '，' + cfg.model : '') +
          '）：下面逐个跑实时校验，命中唯一一个的才能采纳',
        candidates: reply.candidates,
        meta: { model: cfg.model || '', ms, hits: hitsLine(hits), warnings }
      });
    } catch (err) {
      const ms = Date.now() - started;
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return afterRequest(
          'timeout',
          '等了 ' + cfg.timeoutMs + 'ms 模型没回应（超时）：这不是「模型说定位不出来」，是压根没问到。地址对不对、模型是不是在忙、这台机器出不出得去，三选一',
          { ms }
        );
      }
      return afterRequest('network', '连不上模型服务（' + ms + 'ms）：' + clip(scrub(err && err.message, apiKey), 160), { ms });
    }
  });

  /**
   * ============================================================
   * ai:clusterNotes —— 阶段 5「压测报告解读」（给失败聚类加注脚）
   * ============================================================
   * 规划 §4 阶段 5 的原话：输入是「已有失败聚类结果 + 每类 3~5 条错误样本（forDigest，
   * 只发样本不发整份报告）」，输出是「每类一句大概率是什么 + 建议看哪里」，
   * 而且**不动现有聚类算法与结论，只加注脚**。
   *
   * 和前两个通道的三处不同（都是有意的）：
   *   ① **入参就是聚合摘要**：聚类是报告页面的后端（electron/allure.js 的 clusterFailures）
   *      算好的，界面手上只有「每类的 pattern / 命中数 / 几条 message」。整份报告
   *      （tests 全量、jtl、attachments）**根本不在入参里** —— 这里也绝不从库里另读一份，
   *      所以「只发样本」不是靠自觉，是没有第二个数据源；
   *   ② 每一类都过 forDigest 的**字段白名单**（count / errorRate / samples），
   *      额外字段（有人在 payload 里塞 fullReport、jtl.xml 之类）**一个都出不去**，
   *      samples 先截到 5 条、每条 300 字，再交给 forDigest 脱敏；
   *   ③ 一次请求覆盖全部类（最多 8 类），**不做「每类一个请求」** —— 8 次请求既贵又慢，
   *      而且模型看不到彼此，反而更容易把两类写成同一件事。
   *
   * 返回形状（字段名界面已按这个在写，别改名）：
   *   { ok, code, message, notes:[{key,note,where}], meta:{model,ms,hits,warnings} }
   * code 的语义：
   *   not-configured / blocked / no-clusters —— 没问到（一个字都没出去，notes 恒为空）；
   *   timeout / network / http-NNN          —— 没连上；
   *   bad-response / parse-failed           —— 答得不认识（连上了，但给的东西用不了）。
   *
   * **这个通道绝不写库**：只回注脚，审计只落 aiClusterLog（上限 20、无正文）。
   */
  handle('ai:clusterNotes', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    /** 没发请求就结束的路径（不落审计：一个字都没出去，没什么可记的） */
    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, notes: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    /* ---- ① 没配好就不许发（文案照抄 describeState，不另写一套） ---- */
    if (!canCall({ ...cfg, hasKey })) {
      return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    }
    if (!capabilityEnabled(cfg, 'clusterNotes')) return stop('capability-off', capabilityOffText('clusterNotes'));

    cfg = forCapability(cfg, 'clusterNotes');

    /* ---- ② 入参：只有聚合摘要。空 / 非法就直说，一个请求都不发 ---- */
    const rawClusters = payload && Array.isArray(payload.clusters) ? payload.clusters : [];
    if (!rawClusters.length) {
      return stop('no-clusters', '没有失败聚类可解读（报告里没有失败用例，或者还没解析出聚类结果）：先在报告页把报告解析出来');
    }

    /** 每一类过一遍：挑字段 → 截样本 → forDigest 脱敏。任何一类不合格就整类跳过（不猜） */
    const clean = [];
    /** 「发出去的 key」→「界面认得的原 key」：key 脱敏后可能变样，回来的注脚要能贴回原卡片 */
    const sentToOriginal = new Map();
    for (let i = 0; i < rawClusters.length; i += 1) {
      const c = rawClusters[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) continue;

      const keyRaw = String(c.key === undefined || c.key === null ? '' : c.key).trim();
      if (!keyRaw) continue;

      /**
       * key 也是聚类模式，里面可能带着主机名 / 本地路径（真实报告的 pattern 常常是
       * 「connect to host-1:443 timed out」这种），所以它单独过一次 forDigest ——
       * 白名单字段是 count / errorRate / samples，key 不该被白名单顺带跳过。
       */
      const keyShare = asDigestShare(forDigest({ key: keyRaw }, ['key']));
      warnings.push(...(Array.isArray(keyShare.warnings) ? keyShare.warnings : []));
      if (keyShare.blocked) {
        return stop('blocked', '这批失败样本被外发策略拦住了，一个字都没发出去：报告内容里出现了标为「不外发」的记录');
      }
      const key = String((keyShare.data && keyShare.data.key) || '').trim();
      if (!key) continue;
      for (const h of keyShare.hits || []) hits.push({ path: 'clusters[' + i + '].key', kind: h.kind });

      /* count / errorRate 只是数字，照原样带走（非有限数就当没给） */
      const count = Number(c.count);
      const errorRateRaw = Number(c.errorRate);
      const hasRate = isFinite(errorRateRaw) && errorRateRaw >= 0 && errorRateRaw <= 100;

      /* 样本：先截数量再截长度，两件事各自记一条 warning（别让用户以为模型只看到 2 条） */
      const rawSamples = Array.isArray(c.samples) ? c.samples : [];
      const usable = rawSamples.filter((s) => s !== undefined && s !== null && String(s).trim());
      if (usable.length > CLUSTER_SAMPLE_KEEP) {
        warnings.push('第 ' + (i + 1) + ' 类给了 ' + usable.length + ' 条样本，只发前 ' + CLUSTER_SAMPLE_KEEP + ' 条');
      }
      let clippedChars = 0;
      const samples = usable.slice(0, CLUSTER_SAMPLE_KEEP).map((s) => {
        const text = String(s);
        if (text.length > CLUSTER_SAMPLE_MAX_CHARS) {
          clippedChars += 1;
          return text.slice(0, CLUSTER_SAMPLE_MAX_CHARS);
        }
        return text;
      });
      if (clippedChars) {
        warnings.push('第 ' + (i + 1) + ' 类有 ' + clippedChars + ' 条样本超过 ' + CLUSTER_SAMPLE_MAX_CHARS + ' 字，已截断');
      }

      /* 白名单：只有这三个字段有资格出去（key 已在上面单独脱敏） */
      const share = asDigestShare(
        forDigest({ count: isFinite(count) ? count : undefined, errorRate: hasRate ? errorRateRaw : undefined, samples }, [
          'count',
          'errorRate',
          'samples'
        ])
      );
      warnings.push(...(Array.isArray(share.warnings) ? share.warnings : []));
      if (share.blocked) {
        return stop('blocked', '这批失败样本被外发策略拦住了，一个字都没发出去：报告内容里出现了标为「不外发」的记录');
      }
      for (const h of share.hits || []) hits.push({ path: 'clusters[' + i + '].' + h.path, kind: h.kind });

      const sentSamples = Array.isArray(share.data && share.data.samples)
        ? share.data.samples.map((s) => String(s === undefined || s === null ? '' : s))
        : [];
      const one = { key, originalKey: keyRaw, samples: sentSamples };
      if (share.data && share.data.count !== undefined) one.count = share.data.count;
      if (share.data && share.data.errorRate !== undefined) one.errorRate = share.data.errorRate;
      if (sentToOriginal.has(key)) {
        // 脱敏后撞名（两类的 pattern 只在被打掉的那一段不同）：只留先到的那一类，另一类说清楚
        warnings.push('第 ' + (i + 1) + ' 类脱敏后和前一类撞成了同一个 key，已跳过（这一类这次没有注脚）');
        continue;
      }
      sentToOriginal.set(key, keyRaw);
      clean.push(one);
    }

    if (!clean.length) {
      return stop('no-clusters', '这批聚类一条能用的都没有（每类都没有 key）：报告页上的聚类结果可能是空的，重新解析一次看看');
    }

    /* ---- ③ 一次请求覆盖全部类，最多 8 类（多了就取前 8，并说明） ---- */
    let clusterList = clean;
    if (clusterList.length > CLUSTER_MAX) {
      warnings.push('这次有 ' + clusterList.length + ' 个失败聚类，只发前 ' + CLUSTER_MAX + ' 类（要全覆盖就先按模块拆报告再跑）');
      clusterList = clusterList.slice(0, CLUSTER_MAX);
    }

    /* ---- ④ 密钥只在这一刻解出来，只进请求头 ---- */
    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) {
        return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
      }
    }

    /* ---- ⑤ 组装请求：单次、带超时、不重试 ---- */
    const messages = buildClusterNoteMessages({
      lang: payload && payload.lang === 'java' ? 'java' : 'other',
      // P1-4：报告名常是 `客户A-生产-172.16.3.4-压测` 这种，过同一条强制脱敏出口
      reportName: safeTitle(String((payload && payload.reportName) || '').trim()),
      clusters: clusterList
    });

    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (needsKey(cfg)) headers.authorization = 'Bearer ' + apiKey;

    const body = JSON.stringify({ model: cfg.model, messages, temperature: 0.2, stream: false });
    const url = buildChatUrl(cfg);

    /** 发出去之后的所有出口都走这里：顺手落一条审计（只有元信息，没有 prompt 与回复正文） */
    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_CLUSTER, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          clusters: clusterList.length,
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_CLUSTER) list.shift();
        store.setMeta(LOG_KEY_CLUSTER, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    /** 发出去之后的失败出口：notes 一律空数组（没内容就别填，别让人把占位当注脚） */
    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, notes: [] },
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
      const read = await readReplyBody(res);
      if (!read.ok) {
        const f = readFailReply(read, cfg, started, apiKey);
        return afterRequest(f.code, f.message, { ms: f.ms });
      }
      const text = read.text;
      const ms = Date.now() - started;

      if (!res.ok) {
        return afterRequest('http-' + res.status, httpMessage(res.status, ms, text, apiKey), { ms });
      }

      /* ---- ⑥ 响应体：不是 JSON / 没有 content，都要说清是哪一种 ---- */
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return afterRequest(
          'bad-response',
          badBodyMessage(text, ms, apiKey),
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
       * ---- ⑦ 解析 + 清洗 ----
       * 一条都没通过就 parse-failed，并把**每条被丢掉的原因**拼进 message：
       * 用户能看出是「模型乱写（造了不存在的类）」还是「格式不符」，而不是只收到一句「解析失败」。
       */
      const reply = parseClusterNotes(
        content,
        clusterList.map((c) => c.key)
      );
      for (const w of reply.warnings) warnings.push(w);

      /**
       * key 回填：模型看到/抄回来的是**脱敏后**的 key，界面卡片挂的是原 key。
       * 这里翻译回来，界面就能按 key 直接贴到对应卡片 —— 不翻译的话，
       * 只要 pattern 里有主机名这类被打码的片段，注脚就会静默地贴不上（最难查的那种）。
       */
      const back = (key) => (sentToOriginal.has(key) ? sentToOriginal.get(key) : key);
      const notes = reply.notes.map((n) => ({ key: back(n.key), note: n.note, where: n.where }));

      if (!notes.length) {
        return afterRequest(
          'parse-failed',
          '模型回了话，但一条能用的注脚都没有（' + ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里没有可用的注脚', 200) + '。可以再点一次，或者换个模型',
          { ms }
        );
      }

      return finish({
        ok: true,
        code: 'ok',
        message:
          '模型给 ' + notes.length + ' 类补了注脚（共 ' + clusterList.length + ' 类，' + ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：只是批注，聚类结论没动',
        notes,
        meta: { model: cfg.model || '', ms, hits: hitsLine(hits), warnings }
      });
    } catch (err) {
      const ms = Date.now() - started;
      const name = err && err.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        return afterRequest(
          'timeout',
          '等了 ' + cfg.timeoutMs + 'ms 模型没回应（超时）：这不是「模型说看不懂」，是压根没问到。地址对不对、模型是不是在忙、这台机器出不出得去，三选一',
          { ms }
        );
      }
      return afterRequest('network', '连不上模型服务（' + ms + 'ms）：' + clip(scrub(err && err.message, apiKey), 160), { ms });
    }
  });

  /* ============================================================
   * 第一批只读审查（v1.4.0）：意图审查 / 调试输出解释 / JMX 审查
   * 三条通道一个模子：
   *   ① 没配好 → not-configured（一个字都不发）
   *   ② 入参为空 → 专属 code（no-code / no-steps / no-output / no-xml）
   *   ③ 每个字符串叶子先过 forPaste（强制脱敏，没有「可外发」档），再按上限截断并记 warning
   *   ④ postChat 单次发出、带超时、不重试；解析器永不抛
   *   ⑤ 只读：不写库；审计只记元信息（模型 / 耗时 / 脱敏命中 / 条数），不记 prompt 与回复正文
   * ============================================================ */

  /** 把单个字符串过 forPaste 并收集脱敏命中（三条通道共用；单独的 maskText 各自实现会漏记 hits） */
  const maskForPaste = (text, hits) => {
    const r = forPaste(String(text === undefined || text === null ? '' : text));
    for (const h of (r && r.hits) || []) hits.push({ path: '', kind: h.kind });
    let out = String((r && r.data) || '');
    if (!out) return out;

    /* 补丁 1：XML 里「标签 + 敏感 name 属性」的值（<stringProp name="password">p@ss1234</stringProp>）。
     * forPaste 的按名打码只认 `name=value` / `name: value` / JSON，不认 XML 元素内容。 */
    out = out.replace(
      /(<[A-Za-z][^<>]*\bname\s*=\s*["']([^"']+)["'][^<>]*>)([^<]*)(<\/[A-Za-z][^<>]*>)/g,
      (m, open, name, value, close) => {
        if (!value || value === '***' || !isReviewSecretName(name)) return m;
        hits.push({ path: '', kind: 'secret' });
        return open + '***' + close;
      }
    );

    /* 补丁 2：不带协议头的裸域名（步骤描述、文件名里最常见）。只认常见顶级域，免得把
     * `System.out` / `Order.java` 这类代码点号结构当成主机。 */
    out = out.replace(
      /* v1.6.0：结尾的 (?![A-Za-z0-9-]) 改成 (?![A-Za-z0-9]) —— 文件名形如「host.com-config.yaml」时
       * 主机名后面紧跟 '-'，旧写法整段匹配不上，主机名会原样外发。 */
      /(?<![A-Za-z0-9._-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:com|cn|net|org|io|dev|app|edu|gov|co|top|xyz|info|me|ai|tech|site|online|shop|vip|cc|local|internal|test)(?![A-Za-z0-9])/gi,
      () => {
        hits.push({ path: '', kind: 'host' });
        return '***';
      }
    );

    /* 补丁 3：带 @ 的短凭证串（p@ss1234 这种，不符合邮箱的「@ 后有域名」形状所以原规则不认）。 */
    out = out.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-]+@[A-Za-z0-9_-]{3,}(?![A-Za-z0-9._%+-])/g, () => {
      hits.push({ path: '', kind: 'secret' });
      return '***';
    });

    return out;
  };

  /** 语言标记：只认我们自己的几个值，其余一律「（未提供）」 */
  const langLabel = (v) => (v === 'python' ? 'Python' : v === 'java' ? 'Java' : v === 'other' ? '其他' : '（未提供）');

  handle('ai:reviewIntent', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, issues: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    if (!canCall({ ...cfg, hasKey })) return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    if (!capabilityEnabled(cfg, 'intentReview')) return stop('capability-off', capabilityOffText('intentReview'));
    cfg = forCapability(cfg, 'intentReview');

    const rawCode = payload && payload.code;
    if (typeof rawCode !== 'string' || !rawCode.trim()) {
      return stop('no-code', '还没有生成代码可审查：先在代码生成页把积木拼出来、生成预览，再来让模型对照意图看一遍');
    }
    if (rawCode.length > INTENT_CODE_MAX_CHARS) {
      warnings.push('代码有 ' + rawCode.length + ' 个字符，只发了前 ' + INTENT_CODE_MAX_CHARS + ' 个字符（后面的没发：太长就先拆步骤再生成）');
    }

    const rawSteps = payload && Array.isArray(payload.steps) ? payload.steps : [];
    const stepTexts = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i];
      const text = typeof s === 'string' ? s : asText(s);
      if (text && text.trim()) stepTexts.push(text.trim());
    }
    if (!stepTexts.length) {
      return stop('no-steps', '还没有步骤列表：没有「想做什么」就没法判断「代码做对了没有」。回到积木区把步骤拼好再来');
    }
    if (stepTexts.length > INTENT_STEPS_MAX_COUNT) {
      warnings.push('一共有 ' + stepTexts.length + ' 步，只发了前 ' + INTENT_STEPS_MAX_COUNT + ' 步');
    }
    if (stepTexts.some((t) => t.length > INTENT_STEP_MAX_CHARS)) {
      warnings.push('有步骤超过 ' + INTENT_STEP_MAX_CHARS + ' 字，已截断（超长的步骤描述模型只能看到开头）');
    }

    const code = maskForPaste(rawCode, hits);
    const pageName = maskForPaste(String((payload && payload.pageName) || '').trim(), hits);
    const steps = stepTexts.map((t) => maskForPaste(t, hits));

    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
    }

    const messages = buildIntentReviewMessages({ lang: langLabel(payload && payload.lang), steps, code, pageName });
    const maxLine = code.split(/\r?\n/).length;

    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_INTENT, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          steps: stepTexts.length,
          count: Array.isArray(result.issues) ? result.issues.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_INTENT) list.shift();
        store.setMeta(LOG_KEY_INTENT, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, issues: [] },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    const res = await postChat(cfg, apiKey, messages, started);
    if (!res.ok) return afterRequest(res.code, res.message, { ms: res.ms });

    const reply = parseReviewIssuesReply(res.content, maxLine);
    for (const w of reply.warnings) warnings.push(w);

    if (!reply.jsonOk) {
      return afterRequest(
        'parse-failed',
        '模型回了话，但没按 JSON 数组的格式回（' + res.ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里找不到 JSON 数组', 200) + '。可以再点一次，或者换个模型',
        { ms: res.ms }
      );
    }

    const issues = reply.issues;
    return finish({
      ok: true,
      code: 'ok',
      message:
        '模型审查完了（' + res.ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：' +
        (issues.length ? '发现 ' + issues.length + ' 处对不上意图的地方，逐条对照着看' : '没有发现能直接证明的缺陷'),
      issues,
      meta: { model: cfg.model || '', ms: res.ms, hits: hitsLine(hits), warnings }
    });
  });

  handle('ai:explainOutput', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    const emptySections = () => ({ causes: [], next: [], unsure: [] });
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, sections: emptySections() },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    if (!canCall({ ...cfg, hasKey })) return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    if (!capabilityEnabled(cfg, 'outputExplain')) return stop('capability-off', capabilityOffText('outputExplain'));
    cfg = forCapability(cfg, 'outputExplain');

    const rawOutput = payload && payload.output;
    if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
      return stop('no-output', '还没有运行输出可解释：先在代码调试页跑一次，拿到输出再来让模型看一遍');
    }
    if (rawOutput.length > OUTPUT_TEXT_MAX_CHARS) {
      warnings.push('输出有 ' + rawOutput.length + ' 个字符，只发了前 ' + OUTPUT_TEXT_MAX_CHARS + ' 个字符（后面的没发：先翻到最后看关键报错，或清掉旧输出再跑）');
    }

    const output = maskForPaste(rawOutput, hits);
    const runFile = maskForPaste(String((payload && payload.runFile) || '').trim(), hits);

    if (!output.trim()) {
      return stop('no-output', '这段输出脱敏之后什么都不剩了，没法给模型看：换一段带实际内容的输出试试');
    }

    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
    }

    const messages = buildOutputExplainMessages({
      lang: langLabel(payload && payload.lang),
      runFile,
      exitCode: payload && payload.exitCode !== undefined && payload.exitCode !== null ? payload.exitCode : '',
      ms: payload && payload.ms !== undefined && payload.ms !== null ? payload.ms : '',
      output
    });

    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_OUTPUT, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        const s = result.sections || {};
        const items = (Array.isArray(s.causes) ? s.causes.length : 0) + (Array.isArray(s.next) ? s.next.length : 0);
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          items,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_OUTPUT) list.shift();
        store.setMeta(LOG_KEY_OUTPUT, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    const afterRequest = (code, message, meta, sections) =>
      finish(
        Object.assign(
          { ok: false, code, message, sections: sections || emptySections() },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    const res = await postChat(cfg, apiKey, messages, started);
    if (!res.ok) return afterRequest(res.code, res.message, { ms: res.ms });

    const sections = parseExplainReply(res.content);
    if (sections.unsure.length && sections.unsure[0] === RAW_FALLBACK_MARK) {
      return afterRequest(
        'parse-failed',
        '模型回了话，但不是三段格式（' + res.ms + 'ms）：下面显示的是原文，别当结论读。可以再点一次，或者换个模型',
        { ms: res.ms },
        sections
      );
    }

    return finish({
      ok: true,
      code: 'ok',
      message: '模型解释完了（' + res.ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：只是可能的原因，不是结论，逐条验证',
      sections,
      meta: { model: cfg.model || '', ms: res.ms, hits: hitsLine(hits), warnings }
    });
  });

  handle('ai:reviewJmx', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, issues: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    if (!canCall({ ...cfg, hasKey })) return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    if (!capabilityEnabled(cfg, 'jmxReview')) return stop('capability-off', capabilityOffText('jmxReview'));
    cfg = forCapability(cfg, 'jmxReview');

    const rawXml = payload && payload.xml;
    if (typeof rawXml !== 'string' || !rawXml.trim()) {
      return stop('no-xml', '还没有 JMX 脚本可审查：先在脚本生成页生成一份 .jmx，再来让模型只读看一遍');
    }
    if (rawXml.length > JMX_XML_MAX_CHARS) {
      warnings.push('脚本有 ' + rawXml.length + ' 个字符，只发了前 ' + JMX_XML_MAX_CHARS + ' 个字符（后面的没发：太长就先拆线程组再生成）');
    }

    const xml = maskForPaste(rawXml, hits);
    const fileName = maskForPaste(String((payload && payload.fileName) || '').trim(), hits);

    if (!xml.trim()) {
      return stop('no-xml', '这份脚本脱敏之后什么都不剩了，没法给模型看：检查一下脚本内容');
    }

    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
    }

    const messages = buildJmxReviewMessages({ fileName, xml });
    const maxLine = xml.split(/\r?\n/).length;

    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_JMX, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          count: Array.isArray(result.issues) ? result.issues.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_JMX) list.shift();
        store.setMeta(LOG_KEY_JMX, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, issues: [] },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    const res = await postChat(cfg, apiKey, messages, started);
    if (!res.ok) return afterRequest(res.code, res.message, { ms: res.ms });

    const reply = parseJmxReviewReply(res.content, maxLine);
    for (const w of reply.warnings) warnings.push(w);

    if (!reply.jsonOk) {
      return afterRequest(
        'parse-failed',
        '模型回了话，但没按 JSON 数组的格式回（' + res.ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里找不到 JSON 数组', 200) + '。可以再点一次，或者换个模型',
        { ms: res.ms }
      );
    }

    const issues = reply.issues;
    return finish({
      ok: true,
      code: 'ok',
      message:
        '模型审查完了（' + res.ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：' +
        (issues.length ? '发现 ' + issues.length + ' 处可判定的问题，逐条核对行号后改' : '没有发现能直接证明的问题'),
      issues,
      meta: { model: cfg.model || '', ms: res.ms, hits: hitsLine(hits), warnings }
    });
  });

  /* ============================================================
   * 第二批只读 AI（v1.6.0）
   * ============================================================ */

  handle('ai:reviewConfig', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, issues: [] },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    if (!canCall({ ...cfg, hasKey })) return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    if (!capabilityEnabled(cfg, 'configReview')) return stop('capability-off', capabilityOffText('configReview'));
    cfg = forCapability(cfg, 'configReview');

    const rawYaml = payload && payload.yaml;
    const rawTestng = payload && payload.testng;
    if (typeof rawYaml !== 'string' || !rawYaml.trim()) {
      return stop('no-config', '还没有 config.yaml 原文可检查：先在测试配置页生成一次配置，再来让模型只读看一遍');
    }
    if (rawYaml.length > CONFIG_YAML_MAX_CHARS) {
      warnings.push('config.yaml 有 ' + rawYaml.length + ' 个字符，只发了前 ' + CONFIG_YAML_MAX_CHARS + ' 个字符（后面的没发）');
    }
    if (typeof rawTestng === 'string' && rawTestng.length > CONFIG_TESTNG_MAX_CHARS) {
      warnings.push('testng.xml 有 ' + rawTestng.length + ' 个字符，只发了前 ' + CONFIG_TESTNG_MAX_CHARS + ' 个字符（后面的没发）');
    }

    const yaml = maskForPaste(rawYaml, hits);
    const testng = typeof rawTestng === 'string' ? maskForPaste(rawTestng, hits) : '';
    const fileName = maskForPaste(String((payload && payload.fileName) || '').trim(), hits);

    if (!yaml.trim()) {
      return stop('no-config', '这份 config.yaml 脱敏之后什么都不剩了，没法给模型看：检查一下配置内容');
    }

    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
    }

    const messages = buildConfigReviewMessages({ fileName, yaml, testng });
    const yamlLines = yaml.split(/\r?\n/).length;
    const testngLines = testng ? testng.split(/\r?\n/).length : 0;

    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_CONFIG, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          count: Array.isArray(result.issues) ? result.issues.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_CONFIG) list.shift();
        store.setMeta(LOG_KEY_CONFIG, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, issues: [] },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    const res = await postChat(cfg, apiKey, messages, started);
    if (!res.ok) return afterRequest(res.code, res.message, { ms: res.ms });

    const reply = parseConfigReviewReply(res.content, { yaml: yamlLines, testng: testngLines });
    for (const w of reply.warnings) warnings.push(w);

    if (!reply.jsonOk) {
      return afterRequest(
        'parse-failed',
        '模型回了话，但没按约定的 JSON 对象格式回（' + res.ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里找不到约定的 JSON', 200) + '。可以再点一次，或者换个模型',
        { ms: res.ms }
      );
    }

    const issues = reply.issues;
    return finish({
      ok: true,
      code: 'ok',
      message:
        '模型检查完了（' + res.ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：' +
        (issues.length ? '发现 ' + issues.length + ' 处可判定的问题，逐条核对后再改' : '没有发现能直接证明的问题'),
      issues,
      meta: { model: cfg.model || '', ms: res.ms, hits: hitsLine(hits), warnings }
    });
  });

  handle('ai:draftFlow', async (e, payload = {}) => {
    assertUnlocked();

    const started = Date.now();
    let cfg = normalizeConfig(store.getMeta(CONFIG_KEY, {}));
    const hasKey = !!store.getMeta(SECRET_KEY, '');
    const warnings = [];
    const hits = [];

    const stop = (code, message, meta) =>
      Object.assign(
        { ok: false, code, message, draft: null },
        {
          meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings: warnings.slice() }, meta || {})
        }
      );

    if (!canCall({ ...cfg, hasKey })) return stop('not-configured', describeState({ ...cfg, hasKey }).text);
    if (!capabilityEnabled(cfg, 'flowDraft')) return stop('capability-off', capabilityOffText('flowDraft'));
    cfg = forCapability(cfg, 'flowDraft');

    const rawDesc = payload && payload.description;
    if (typeof rawDesc !== 'string' || !rawDesc.trim()) {
      return stop('no-description', '先用一句话描述你想做的流程，再来让模型草拟');
    }
    if (rawDesc.length > FLOW_DRAFT_DESC_MAX_CHARS) {
      warnings.push('描述有 ' + rawDesc.length + ' 个字符，只发了前 ' + FLOW_DRAFT_DESC_MAX_CHARS + ' 个字符（后面的没发）');
    }

    const description = maskForPaste(rawDesc, hits);
    const pageName = maskForPaste(String((payload && payload.pageName) || '').trim(), hits);
    const kind = payload && payload.kind === 'api' ? 'api' : 'ui';

    if (!description.trim()) {
      return stop('no-description', '这段描述脱敏之后什么都不剩了，没法给模型看：换个说法再试');
    }

    let apiKey = '';
    if (needsKey(cfg)) {
      apiKey = readKey();
      if (!apiKey) return stop('not-configured', '这个协议要 API Key，但本机解不出保存的那一份（可能换了 Windows 账户），去设置里重新填一次');
    }

    const actions = kind === 'api' ? API_ACTIONS : UI_ACTIONS;
    const messages = buildFlowDraftMessages({ description, kind, pageName, actions });

    const finish = (result) => {
      try {
        const prev = store.getMeta(LOG_KEY_FLOW, []);
        const list = Array.isArray(prev) ? prev.slice() : [];
        list.push({
          at: new Date().toISOString(),
          model: cfg.model || '',
          ms: Number(result.meta && result.meta.ms) || 0,
          hits: String((result.meta && result.meta.hits) || ''),
          kind,
          count: result.draft && Array.isArray(result.draft.steps) ? result.draft.steps.length : 0,
          ok: result.ok === true,
          code: result.code
        });
        while (list.length > LOG_MAX_FLOW) list.shift();
        store.setMeta(LOG_KEY_FLOW, list);
      } catch (err) {
        warnings.push('审计没写进去：' + clip(err && err.message, 120));
      }
      result.meta.warnings = warnings;
      return result;
    };

    const afterRequest = (code, message, meta) =>
      finish(
        Object.assign(
          { ok: false, code, message, draft: null },
          {
            meta: Object.assign({ model: cfg.model || '', ms: Date.now() - started, hits: hitsLine(hits), warnings }, meta || {})
          }
        )
      );

    const res = await postChat(cfg, apiKey, messages, started);
    if (!res.ok) return afterRequest(res.code, res.message, { ms: res.ms });

    const reply = parseFlowDraftReply(res.content, { kind, actions });
    for (const w of reply.warnings) warnings.push(w);

    if (!reply.jsonOk || !reply.draft) {
      return afterRequest(
        'parse-failed',
        '模型回了话，但没按约定的 JSON 对象格式回（' + res.ms + 'ms）：' + clip(reply.warnings.join('；') || '回复里找不到约定的 JSON', 200) + '。可以再点一次，或者换个模型',
        { ms: res.ms }
      );
    }

    const draft = reply.draft;
    return finish({
      ok: true,
      code: 'ok',
      message:
        '草拟完了（' + res.ms + 'ms' + (cfg.model ? '，' + cfg.model : '') + '）：' +
        (draft.steps.length ? draft.steps.length + ' 步，只是草稿，不会自动保存，逐条核对后再复制，或用下方按钮按草稿新建流程' : '没拆出可用的步骤（模型可能没看懂描述，换个说法再试）'),
      draft,
      meta: { model: cfg.model || '', ms: res.ms, hits: hitsLine(hits), warnings }
    });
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
 * 单个文本字段走一遍「强制脱敏」出口（forPaste：maskText + maskPath）。
 *
 * P1-4 用它处理**记录标题 / 报告名**：`forRecord` 只处理 `rec.data`，
 * 而标题是记录外层字段（`records.title`），压根不在 data 里 —— 于是
 * 「客户A-生产-172.16.3.4-登录」这种标题原样进了 prompt。
 *
 * 不带 hits 计数：标题的脱敏不进审计（审计只记「这次发了多少处」，标题算进去会让
 * meta.hits 和老口径对不上；用户看到的「已脱敏 N 处」说的是记录正文）。
 * 传进来的字符串已经是脱敏后的再跑一次，结果不变且 hits 为空（幂等）。
 *
 * @param {any} title
 * @returns {string} 永远返回字符串（非字符串入参 → 空串）
 */
function safeTitle(title) {
  const s = String(title === undefined || title === null ? '' : title);
  if (!s) return '';
  const r = forPaste(s);
  return String((r && r.data) || '');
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
  // source 的取值只有这三种，和下面 @returns 里的声明一致。
  // 用注解固定住：初始值 '' 会被推成字面量类型，再赋 'example' 就报 TS2322
  // （checkJs 下 let 初始化收窄的常见坑，运行期无差别）。
  /** @type {'example'|'schema'|''} */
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
