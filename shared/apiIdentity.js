'use strict';
/**
 * 接口记录的「天然身份」（**唯一实现**）。
 *
 * ============================================================
 * 为什么需要它
 * ============================================================
 * 导入去重原来按 (集合, 标题, 内容指纹) 判重 —— 那套的问题是：
 *   **同一个接口改了 body 再导入，标题没变、内容变了 → 被判成「新接口」→ 库里两条**。
 * 用户迭代接口时，每次重新导入都多一条，越积越乱。
 *
 * 接口真正的身份不是标题、也不是内容，而是「**哪个方法请求哪个地址**」：
 *   POST /api/order    和   POST /api/order（body 改过）  是同一个人。
 *
 * ============================================================
 * 归一化到什么程度（这条最容易做过头）
 * ============================================================
 * 收：method 大写；URL 只取 pathname（**丢掉 host、query 和 hash**）；
 *     去掉末尾斜杠；连续斜杠压成一个；百分号编码解码回原文。
 * 放：**不做路径参数归一**。`/order/123` 和 `/order/456` 判成两个接口。
 *
 * 为什么丢掉 host（这个取舍要想清楚）：
 *   测试工具的核心场景是「**同一个接口，多个环境**」——
 *   `test.example.com/api/order` 和 `staging.example.com/api/order` 是同一个接口，
 *   只是跑在不同环境。把 host 算进身份，换环境就要重录一遍，正好是用户最烦的事。
 *
 *   代价：如果你同时维护两个**不同服务**但路径相同的接口（内部 API 和第三方 API
 *   都有 `/v1/order`），它们会被判成同一个。这是可以接受的 —— 因为冲突提示里
 *   会显示两边**完整 URL**，用户一眼能看出「这俩不是一回事」，选择「两条都留」即可。
 *   反之（把 host 算进去）的代价是日常换环境时天天误判成新接口，那才是真麻烦。
 *
 * 为什么不做路径归一：
 *   把 `/order/123` 猜成 `/order/{id}` 看起来很聪明，但 `/v1/2024/report` 里的 2024
 *   是版本号不是 id —— 猜错就会把两个不同接口判成同一个，然后**覆盖掉用户的数据**。
 *   宁可多一条让用户自己删，不可认错人。冲突提示里会显示完整 URL，用户一眼能看出来。
 *
 * 为什么丢掉 query：
 *   `?page=1` / `?page=2` 是同一次请求的不同参数，不是两个接口。
 *   把它们当成不同接口，分页接口会导入出一堆重复记录。
 *
 * ============================================================
 * 「非接口集合」怎么办
 * ============================================================
 * 只有 `apis` 集合有 method/url 的概念。其他集合（页面、用例、笔记…）
 * 调用方应退回原来的 (标题 + 内容指纹) 判重 —— 本模块对它们返回空串，
 * 由调用方决定「空串 = 没有天然身份」。
 */

/** 哪些集合有「方法 + 地址」这种天然身份 */
const IDENTITY_COLLECTIONS = new Set(['apis']);

/** 允许的方法（和数据里的 select 选项一致，大写比较） */
const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE']);

/**
 * 取 URL 的 pathname 部分（用于判身份）。
 *
 * 不用 `new URL()` 兜底一切：用户可能填的是相对地址（`/api/order`）或不完整的
 * (`api/order`)，`new URL` 会抛。所以先试标准解析，失败就手动剥。
 */
function pathnameOf(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';

  let path = '';
  try {
    // 有协议头时优先用标准解析（能正确处理 //host/path、端口、编码）
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      path = new URL(s).pathname;
    }
  } catch (e) {
    // 解析失败就落到下面的手动处理
    path = '';
  }

  if (!path) {
    // 手动剥：去掉协议+主机、query、hash
    let rest = s;
    const schemeAt = rest.indexOf('://');
    if (schemeAt >= 0) {
      const afterScheme = rest.slice(schemeAt + 3);
      const slash = afterScheme.indexOf('/');
      rest = slash >= 0 ? afterScheme.slice(slash) : '/';
    }
    path = rest.split('#')[0].split('?')[0];
  }

  // 连续斜杠压成一个（`//api//order` 和 `/api/order` 是同一个地址）
  path = path.replace(/\/{2,}/g, '/');
  // 去掉末尾斜杠（`/api/order/` 和 `/api/order` 是同一个）
  if (path.length > 1) path = path.replace(/\/+$/, '');
  /*
   * 解码：`new URL().pathname` 会把中文/空格编码成 %XX。
   * 用户在表单里可能直接填 `/订单/列表`，也可能从 DevTools 复制到编码后的形式 ——
   * 不解码的话同一个接口会判成两个。解码失败就保持原样（不抛）。
   */
  try {
    path = decodeURIComponent(path);
  } catch (e) {
    // 非法转义序列（比如路径里本来就有孤立的 %）—— 原样用，总比抛异常强
  }
  if (!path.startsWith('/')) path = '/' + path;

  return path;
}

/** 方法归一：大写 + 去空白；认不出的原样返回（不丢信息，方便用户判断） */
function methodOf(raw) {
  const m = String(raw == null ? '' : raw).trim().toUpperCase();
  if (!m) return '';
  return KNOWN_METHODS.has(m) ? m : m;
}

/**
 * 取一条记录的「天然身份」。
 *
 * @param {string} collection 集合 key（'apis' / 'pages' / ...）
 * @param {{method?: string, url?: string}} [data] 记录的字段对象（只看方法和地址）
 * @returns {string} 形如 `POST /api/order`；该集合/该记录没有身份时返回空串
 */
function apiIdentityOf(collection, data) {
  if (!IDENTITY_COLLECTIONS.has(String(collection || ''))) return '';
  const d = data || {};
  const method = methodOf(d.method);
  const path = pathnameOf(d.url);
  // 方法或地址缺一个都判不出身份（只有地址没有方法时，GET/POST 无法区分）
  if (!method || !path || path === '/') return '';
  return method + ' ' + path;
}

module.exports = { apiIdentityOf, pathnameOf, methodOf, IDENTITY_COLLECTIONS, KNOWN_METHODS };
