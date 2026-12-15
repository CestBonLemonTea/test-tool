'use strict';

/**
 * 普通导出（`!includeSecrets`）的**内容脱敏**（P2-6 的两半共用一份实现）。
 *
 * 为什么要单独一个模块：
 *   · 原来这两个函数长在 `electron/ipc/ipc-records.js` 里（`data:export` 那条出口用），
 *     而 `electron/store.js` 的 `exportAll` 也需要同一套脱敏 —— 不想让 store 反向 require
 *     ipc 域（依赖方向是反的，还会绕出循环）。所以下沉到 shared，两边共用一份。
 *
 * 口径（和 `shareForModel.forRecord` 一致，三级各管一件事）：
 *   ① `maskText`     —— 正文里的手机号 / 邮箱 / 身份证 / JWT / sk- / Bearer、URL 主机名；
 *   ② `maskByName`   —— 结构化文本里的按名打码：`{"token":"abc"}` → `{"token":"***"}`；
 *   ③ `maskTextByNamePairs` —— 非 JSON 的「键名 + 短值」：`X-Api-Key: abc123`、`password='xxx'`。
 *      这类 `maskText` 只认值形状、`maskByName` 只认 JSON 结构，两边都漏，所以要单独一层。
 *
 * ⚠️ 范围：只打码 `EXPORT_MASK_FIELDS` 声明的自由文本字段（`apis.headers/body/...`、`sqls.sql`…）。
 * 结构化密钥字段（`sites.accounts[].password` 这些）仍由 `SECRET_KEYS` + `applySecretPath` 清空，
 * 两条路各管各的，不重叠。
 *
 * 为什么只认 `exportMask:true` 的字段而不是整条记录所有文本：
 *   脱敏是有代价的（把用户内容改掉）。只在「这类字段里经常出现密钥」的字段上做，
 *   避免把 `name` / `memo` 里的正常内容误打成 `***`。
 */

const { EXPORT_MASK_FIELDS } = require('./collections');

/**
 * 「键名 + 短值」的按名打码（③）。
 *
 * 认两种写法：
 *   · 头写法   `X-Api-Key: abc123`（冒号，允许前后空格）
 *   · 赋值写法 `password='SqlSecret'` / `token=abc`（等号，值可能带引号）
 *
 * **词表只有 redact.js 一处**：这里不维护自己的词表，而是拿「键名 + 探针值」去问
 * `maskByName`（它认 `{ name, value }` 这个形状），看它是否把 value 打成 `***`。
 * 它哪天扩词表，这里自动跟上。
 *
 * @param {string} text
 * @returns {string}
 */
function maskTextByNamePairs(text) {
  if (typeof text !== 'string' || !text) return text;

  /* 延迟 require：让本模块能被 store 加载而不引入启动期循环依赖 */
  const { maskByName } = require('./redact');

  const MASK = '***';
  /** 试一次「这个名字算不算密钥」：走 maskByName 的 header 形状，不自己维护词表 */
  const isSecretKey = (name) => {
    try {
      const probe = maskByName({ name: String(name), value: 'x' });
      return !!(probe && probe.value && probe.value.value === MASK);
    } catch (e) {
      return false;
    }
  };

  return text
    .split('\n')
    .map((line) => {
      const head = /^(\s*)([A-Za-z][\w-]*)(\s*:\s*)(\S.*)$/.exec(line);
      if (head && isSecretKey(head[2])) return head[1] + head[2] + head[3] + MASK;
      const eq = /^([\s\S]*?)([A-Za-z][\w-]*)(\s*=\s*)(['"]?)([^\s'"]*)(['"]?)([\s\S]*)$/.exec(line);
      if (eq && isSecretKey(eq[2]) && eq[5]) {
        return eq[1] + eq[2] + eq[3] + eq[4] + MASK + eq[6] + eq[7];
      }
      return line;
    })
    .join('\n');
}

/**
 * 普通导出（`!includeSecrets`）的内容脱敏。
 *
 * 原地改 `payload.records[i].data[key]`，返回被改动的**字段数**。
 *
 * @param {{records?: Array<{collection?: string, data?: {[k: string]: any}}>}} payload
 * @returns {{payload: object, masked: number}}
 */
function maskExportPayload(payload) {
  let masked = 0;
  if (!payload || !Array.isArray(payload.records)) return { payload, masked };

  const { maskText, maskByName } = require('./redact');

  for (const rec of payload.records) {
    if (!rec || typeof rec !== 'object') continue;
    const fields = EXPORT_MASK_FIELDS[rec.collection] || [];
    if (!fields.length || !rec.data || typeof rec.data !== 'object') continue;

    for (const key of fields) {
      const v = rec.data[key];
      if (typeof v !== 'string' || !v) continue;

      let out = v;
      try {
        const t = maskText(out);
        if (t && typeof t.value === 'string') out = t.value;
      } catch (e) {
        /* 脱敏器不可用：保持原文（下面按名那一层也已经尽力） */
      }
      try {
        const parsed = JSON.parse(out);
        const byName = maskByName(parsed);
        if (byName && byName.value !== undefined) out = JSON.stringify(byName.value);
      } catch (e) {
        /* 不是 JSON 文本（headers / body 大多数不是）→ 走下面那层键名对 */
      }
      out = maskTextByNamePairs(out);

      if (out !== v) {
        rec.data[key] = out;
        masked += 1;
      }
    }
  }
  return { payload, masked };
}

module.exports = { maskExportPayload, maskTextByNamePairs };
