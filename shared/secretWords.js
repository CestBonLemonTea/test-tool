'use strict';
/**
 * 脱敏词表 —— 「什么名字算密钥」的唯一事实源（脱敏收敛，P3-5）。
 *
 * ============================================================
 * 为什么单独拆这一个文件
 * ============================================================
 * 以前这件事有两份实现，各自维护一套「哪些名字算密钥」：
 *   · shared/redact.js 的 SECRET_KEY_WORDS + SECRET_NAME_MARKERS（主路径：精确词 + 标记子串）；
 *   · shared/shareForModel.js 的 FB_SECRET_RE（redact.js 挂了时用的本地兜底，一条宽正则）。
 * 两边口径漂移：兜底认 `mySecret` / `oldPwd` / `csrfToken` / `apiKeyHeader`，主路径不认；
 * 而主路径认 `passphrase`，兜底的正则又不认 —— 「真模块」和「降级兜底」谁更严全看运气
 * （审查报告 P1-2：词表过窄 + 兜底反而比主路径宽）。
 *
 * 现在只有这一份：
 *   · shared/redact.js 直接 require 本文件，用 isSecretName 做按名打码；
 *   · shared/shareForModel.js 的兜底**惰性** require 本文件，用同一个 isSecretName。
 * 要加词 / 删词 / 改归一规则，只改这里。
 *
 * ============================================================
 * 边界
 * ============================================================
 *   · 零依赖纯数据 + 纯函数：不 require 任何东西（连 redact.js 都不认），前端也能直接 import；
 *   · 这里只回答「这个名字算不算密钥」，不管出口策略、不管怎么打码、不管 hit 怎么记；
 *   · 只能表达「按名字」的判定。URL 查询参数那份短词表（key / code / sig …）留在 redact.js，
 *     它只在 `?a=b` 这个位置生效，不能拿来判字段名（否则 zipcode / design 全中）。
 */

/**
 * 精确命中表：字段名 / 头名**归一后整词相等**就算密钥。
 * 归一规则见 normalizeName：小写 + 去掉 `-` 和 `_` ——
 * 于是 `X-API-Key`、`x_api_key`、`xApiKey` 都归到同一个词。
 */
const SECRET_KEY_WORDS = [
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'secret_key',
  'secretkey',
  'client_secret',
  'clientsecret',
  'password',
  'passwd',
  'pwd',
  'api-key',
  'apikey',
  'api_key',
  'access_key',
  'accesskey',
  'private_key',
  'privatekey',
  'credential',
  'credentials',
  'session',
  'sessionid',
  'session_key',
  'csrf',
  'x-api-key',
  'x-auth-token',
  'auth-token',
  'passphrase'
];

/**
 * 子串标记：归一后的名字**包含**其中之一就算密钥。
 *
 * 来历（两份并成一份）：
 *   · 主路径原来只有「够长、不误伤」的标记：password / passwd / passphrase / secretkey /
 *     clientsecret / accesskey / privatekey / credential / authorization / accesstoken /
 *     refreshtoken / sessionid / sessionkey；
 *   · 兜底的 FB_SECRET_RE 认得更宽：只要有 password / passwd / pwd / secret / token /
 *     credential / cookie / authorization / api[-_]?key / access[-_]?key / private[-_]?key /
 *     session / csrf 这段子串就打。
 * 合并后取并集并按归一后的形态书写（`access-token` → `accesstoken` 已由 `token` 覆盖）：
 * 主路径补上了原来的缺口（mySecret / oldPwd / csrfToken / apiKeyHeader…），
 * 兜底也就不再比主路径「更凶」——两边是同一个函数。
 *
 * 误伤方向由 SECRET_NAME_META_SUFFIX 与「布尔值不打」两条收着（见 isSecretName）。
 */
const SECRET_NAME_MARKERS = [
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'token',
  'credential',
  'apikey',
  'accesskey',
  'privatekey',
  'authorization',
  'cookie',
  'session',
  'csrf'
];

/**
 * 「密钥词 + 这些后缀」是**元信息**不是密钥本身：`passwordHint`（密码提示）、
 * `passwordMinLength`（长度规则）、`tokenLabel`（展示用名）打掉只会让界面读不懂。
 * 子串匹配前先看结尾是不是这些词（P3-1 的同类误伤）。
 */
const SECRET_NAME_META_SUFFIX = ['hint', 'label', 'placeholder', 'length', 'minlength', 'maxlength', 'policy', 'rule', 'tip', 'example', 'sample'];

/** 归一后的精确词表（api-key/apikey、set-cookie 重复归一，Set 自动去重） */
const SECRET_NAME_SET = new Set(SECRET_KEY_WORDS.map(normalizeName));

/** 字段名归一：小写 + 去掉 `-` / `_`（`X-API-Key` → `xapikey`） */
function normalizeName(name) {
  return String(name === undefined || name === null ? '' : name)
    .toLowerCase()
    .replace(/[-_]/g, '');
}

/**
 * 这个名字算不算密钥类（字段名 / 头名 / 文本里的 `name:` 键名共用这一个判定）。
 *
 * 顺序：先精确命中 → 再看是不是元信息后缀（是就不算）→ 最后按子串标记判。
 * @param {string} name
 * @returns {boolean}
 */
function isSecretName(name) {
  const n = normalizeName(name);
  if (!n) return false;
  if (SECRET_NAME_SET.has(n)) return true;
  for (const sfx of SECRET_NAME_META_SUFFIX) {
    if (n.length > sfx.length && n.slice(-sfx.length) === sfx) return false;
  }
  for (const m of SECRET_NAME_MARKERS) if (n.indexOf(m) >= 0) return true;
  return false;
}

module.exports = {
  SECRET_KEY_WORDS,
  SECRET_NAME_MARKERS,
  SECRET_NAME_META_SUFFIX,
  normalizeName,
  isSecretName
};
