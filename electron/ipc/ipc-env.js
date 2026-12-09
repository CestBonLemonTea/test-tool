'use strict';
/**
 * ipc-env.js —— 本机环境 / 通用工具域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 只有跟「系统交互但不属于某个业务流程」的通道放这里：
 * 通用文件/目录选择器、哈希、打开外部链接。
 */
const crypto = require('crypto');
const openapi = require('../openapi');
const { ENV_OPTIONS } = require('../../shared/collections');

/**
 * 「从 OpenAPI servers 建环境」的上限。
 *
 * 为什么卡 20：一份文档的正常服务地址就是 1~5 个（test/staging/prod 各一个），
 * 20 已经是很宽松的余量；再往上多半是拿错文件（把一堆 ats 镜像地址当 servers 导），
 * 那种一次建几百条环境会把「网站管理」直接冲垮，而用户点错一次就够受的。
 */
const MAX_SERVER_ENTRIES = 20;

/** 环境名长度上限（sites.name 在列表里是标题，太长会撑破一行） */
const MAX_SITE_NAME_LEN = 80;

function register(deps) {
  const { handle, dialog, shell, getWindow, assertUnlocked, rememberPicked, store, getSettings, saveSettings } = deps;

  /**
   * 通用文件选择器（给「手动指定环境路径」用）。
   *
   * payload:
   *   title    对话框标题
   *   filters  文件类型过滤（[{name, extensions}]）
   *   defaultPath 默认路径
   */
  /**
   * 通用目录选择器（给「工作区目录」这种跨模块配置用）。
   *
   * payload: { title, defaultPath }
   */
  handle('util:pickDir', async (e, payload = {}) => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: String(payload.title || '选择目录'),
      defaultPath: String(payload.defaultPath || ''),
      properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    // 用户明确选过的目录 → 本会话可信根（后面可能有 openFile/parse 用它）
    rememberPicked(picked.filePaths[0]);
    return { ok: true, dir: picked.filePaths[0] };
  });

  handle('util:pickFile', async (e, payload = {}) => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: String(payload.title || '选择文件'),
      defaultPath: String(payload.defaultPath || ''),
      filters: Array.isArray(payload.filters) ? payload.filters : undefined,
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    // 例如「手动指定 jmeter.bat / Maven / python」—— 选完就在白名单里
    rememberPicked(picked.filePaths[0]);
    return { ok: true, path: picked.filePaths[0] };
  });

  handle('util:hash', async (e, { algo, text }) => {
    const allowed = ['md5', 'sha1', 'sha256', 'sha512'];
    const name = String(algo || 'sha256').toLowerCase();
    const use = allowed.includes(name) ? name : 'sha256';
    return crypto.createHash(use).update(String(text === undefined ? '' : text), 'utf8').digest('hex');
  });

  handle('shell:open', async (e, { url }) => {
    let u = String(url || '').trim();
    if (!u) return false;
    // 用户常填 www.xxx.com 或 xxx.com（没写协议），自动补 https://
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
      u = 'https://' + u.replace(/^\/+/, '');
    }
    // 只允许 http/https（防止 file:// / javascript: 等）
    if (!/^https?:\/\//i.test(u)) return false;
    await shell.openExternal(u);
    return true;
  });

  /* ================= sites:createFromServers（OpenAPI 导入 → 建环境） ================= */

  const ENV_VALUES = ENV_OPTIONS.map((o) => o.value);

  /** 名字压成一行（多行 description 直接当环境名会出现「换行 + 空行」的怪标题） */
  const cleanName = (v) =>
    String(v === undefined || v === null ? '' : v)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_SITE_NAME_LEN);

  const currentSiteId = () => {
    try {
      const s = typeof getSettings === 'function' ? getSettings() : null;
      return String((s && s.currentSiteId) || '').trim();
    } catch (e) {
      return '';
    }
  };

  /**
   * 读现有 sites。
   *
   * 用 listPage 优先（list 有 5000 条上限，虽然 sites 到不了，但口径统一省得以后踩），
   * 读失败当空：这时「同地址跳过」会失效、可能多建一条重复环境，
   * 但比整条通道报错、用户点一次什么都不发生要好 —— 重复了能删，报错没法办。
   */
  const readSites = () => {
    try {
      if (store && typeof store.listPage === 'function') {
        const page = store.listPage('sites', { limit: Infinity }) || {};
        if (Array.isArray(page.items)) return page.items;
      }
      if (store && typeof store.list === 'function') return store.list('sites') || [];
    } catch (e) {
      /* 库没起来/异常时退化成「没有任何现有环境」 */
    }
    return [];
  };

  /**
   * 把 OpenAPI 文档里声明的 servers 批量建成「环境」记录。
   *
   * 语义是**只增不改**，这是刻意的：
   *   · 同 baseUrl 已存在 → 跳过并回报（用户可能已经把账号、变量、备注填满了，
   *     重导一份文档就把他手填的东西覆盖掉，是数据事故不是便利）；
   *   · 同名不同地址 → 追加「 (2)」后缀，不合并（两套环境同名但地址不同是真实场景：
   *     两家客户的「测试环境」）；
   *   · 绝不写 variables/accounts —— 那些是用户资产，文档里根本没有。
   *
   * 渲染层传来的东西不可信（DevTools 能直接 invoke），所以这里再校验一遍：
   * http(s) only、长度上限、条数上限、env 值域。
   */
  handle('sites:createFromServers', async (e, payload = {}) => {
    assertUnlocked();
    const list = payload && payload.servers;
    if (!Array.isArray(list)) {
      return { ok: false, message: '入参不对：servers 必须是数组', created: [], skipped: [], currentSiteId: currentSiteId() };
    }
    if (!list.length) {
      // 空数组是正常情况（文档没写 servers），不是错误，也不许碰数据
      return { ok: true, created: [], skipped: [], currentSiteId: currentSiteId() };
    }
    if (list.length > MAX_SERVER_ENTRIES) {
      return {
        ok: false,
        message: `一次最多建 ${MAX_SERVER_ENTRIES} 个环境（这次传了 ${list.length} 条）`,
        created: [],
        skipped: [],
        currentSiteId: currentSiteId()
      };
    }

    const skipped = [];
    const wanted = [];
    const seenInBatch = new Set();
    for (const rawItem of list) {
      const it = rawItem && typeof rawItem === 'object' ? rawItem : {};
      const baseUrl = openapi.normalizeBaseUrl(it.baseUrl);
      if (!baseUrl) {
        skipped.push({
          baseUrl: String(it.baseUrl === undefined || it.baseUrl === null ? '' : it.baseUrl).slice(0, 200),
          reason: '不是合法的 http(s) 地址'
        });
        continue;
      }
      if (seenInBatch.has(baseUrl)) {
        skipped.push({ baseUrl, reason: '这次提交里重复出现，只建一条' });
        continue;
      }
      seenInBatch.add(baseUrl);
      wanted.push({
        baseUrl,
        env: ENV_VALUES.indexOf(String(it.env || '')) >= 0 ? String(it.env) : 'other',
        name: cleanName(it.name) || openapi.hostOf(baseUrl)
      });
    }

    const existing = readSites();
    const byBase = new Map();
    const usedNames = new Set();
    for (const rec of existing) {
      const d = (rec && rec.data) || {};
      const b = openapi.normalizeBaseUrl(d.baseUrl);
      if (b) byBase.set(b, rec);
      const n = cleanName(d.name);
      if (n) usedNames.add(n);
    }

    const created = [];
    const doCreate = () => {
      for (const it of wanted) {
        if (byBase.has(it.baseUrl)) {
          skipped.push({ baseUrl: it.baseUrl, reason: '已存在同地址的环境，没动它' });
          continue;
        }
        let name = it.name || openapi.hostOf(it.baseUrl);
        if (usedNames.has(name)) {
          let n = 2;
          while (usedNames.has(`${name} (${n})`)) n += 1;
          name = `${name} (${n})`;
        }
        usedNames.add(name);
        const rec = store.save({
          collection: 'sites',
          data: {
            name,
            // url（人点开的后台地址）默认跟 baseUrl 一样：项目里两者经常相同，
            // 不同的话用户自己改一下；留空会让列表的「打开」按钮点了没反应。
            url: it.baseUrl,
            baseUrl: it.baseUrl,
            // env 在 sites 里存的是数组（collections.js：type:'multiselect'）
            env: [it.env],
            // 变量一律空数组字符串：文档不声明环境变量，用户自己加
            variables: '[]'
          }
        });
        const id = String((rec && rec.id) || '');
        created.push({ id, name, baseUrl: it.baseUrl, env: it.env });
        byBase.set(it.baseUrl, rec);
      }
    };

    try {
      if (store && typeof store.withTransaction === 'function') store.withTransaction(doCreate);
      else doCreate();
    } catch (err) {
      // 事务已回滚：created 里刚才记的都不在库里了，必须清掉，不能谎报新建
      created.length = 0;
      return {
        ok: false,
        message: `建环境失败：${(err && err.message) || err}`,
        created: [],
        skipped,
        currentSiteId: currentSiteId()
      };
    }

    /**
     * 没有「当前环境」时，挑一条建好的设为当前（只在这一批成功之后做一次）。
     * 优先测试环境：拿生产当默认当前环境，代码生成会直接把请求打到线上。
     */
    let cur = currentSiteId();
    if (!cur && created.length) {
      const pick = created.find((c) => c.env === 'test') || created.find((c) => c.env === 'other');
      if (pick && pick.id && typeof saveSettings === 'function') {
        try {
          saveSettings({ currentSiteId: pick.id });
          cur = pick.id;
        } catch (err) {
          /* 设置没存下不影响已经建好的环境：回执里 currentSiteId 保持原样，让用户自己去切 */
        }
      }
    }

    if (store && typeof store.persist === 'function') {
      try {
        store.persist();
      } catch (err) {
        /* 落盘有防抖重试（store.schedulePersist），这里失败不算这条通道失败 */
      }
    }

    return {
      ok: true,
      created: created.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl })),
      skipped,
      currentSiteId: cur
    };
  });
}

module.exports = { register };