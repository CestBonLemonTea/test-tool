'use strict';
/**
 * ipc-misc.js —— 零散但各自独立的小通道。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 包含：剪贴板、应用内更新、接口只读镜像（Apifox 同步）。
 * 这几个功能都不够大，单独开域反而更碎，先放这里。
 */
const updater = require('../updater');
const openapi = require('../openapi');

/**
 * 敏感内容复制后的清空定时器。
 *
 * 原来挂在 main.js 顶层，只有 clipboard:copy 用；
 * 现在它跟着通道一起搬过来，模块级单例，语义不变
 * （连续复制时取消上一个定时器，只保留最后一次）。
 */
let clipboardTimer = null;

/**
 * openapi.parseOpenApi() 的返回（stats 那层上游只标了 `{stats: object}`）。
 *
 * 为什么在本地复述：electron/openapi.js 的 `@returns {{items: object[], stats: object, doc: object}}`
 * 把 stats 写成了裸 object，于是本文件读 `parsed.stats.dupList` / `parsed.stats.dup` 全报
 * 「属性不存在 on type 'object'」。上游不归本批次改，所以在调用方补上真实字段
 * （对应 openapi.js 里 `stats: { total, dup, dupList }` 那个字面量）。
 *
 * @typedef {object} OpenApiParseResult
 * @property {object[]} items
 * @property {OpenApiStats} stats total / dup / dupList
 * @property {object} doc
 */

/**
 * parseOpenApi 的 stats 实际字段（从 openapi.js 的 `stats: { total, dup, dupList }` 字面量来）。
 *
 * @typedef {object} OpenApiStats
 * @property {number} total
 * @property {number} dup
 * @property {object[]} dupList
 */

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const {
    handle,
    app,
    dialog,
    store,
    fs,
    path,
    clipboard,
    getWindow,
    getSettings,
    assertUnlocked,
    assertPathIn,
    rememberPicked,
    logStartup
  } = deps;

  handle('clipboard:copy', async (e, { text, secret }) => {
    const value = String(text === undefined || text === null ? '' : text);
    clipboard.writeText(value);
    if (secret) {
      const settings = getSettings();
      const secs = Number(settings.clipboardClearSeconds || 0);
      if (clipboardTimer) clearTimeout(clipboardTimer);
      if (secs > 0) {
        clipboardTimer = setTimeout(() => {
          try {
            if (clipboard.readText() === value) clipboard.clear();
          } catch (err) {
            /* ignore */
          }
        }, secs * 1000);
      }
    }
    return true;
  });

  // ---- 应用内更新（检查 / 下载 / 安装）----
  handle('update:check', async (e, { force } = {}) => updater.checkUpdate(!!force));

  handle('update:download', async (e, { asset } = {}) => {
    const res = await updater.download(asset, (info) => {
      try {
        const win = getWindow();
        if (win && !win.isDestroyed()) win.webContents.send('update:progress', info);
      } catch (err) {
        /* ignore */
      }
    });
    return res;
  });

  handle('update:cancel', async () => updater.cancel());

  handle('update:cleanup', async () => updater.cleanup());

  handle('update:install', async (e, { file } = {}) => {
    const res = await updater.install(file);
    if (res.ok) {
      /*
       * 安装器由 updater 里的**等待进程**在咱们退出后才拉起（v0.88.1），
       * 所以这里只需要干净地退出：先让 IPC 回执回到渲染进程（它要弹提示），
       * 再置 isQuitting（绕过「点 X 缩到托盘」那条分支）并 quit。
       *
       * 为什么从 600ms 缩到 150ms：以前那个 600ms 是在等安装器先起来，
       * 现在不需要了 —— 等待进程盯着我们的 pid，我们死得越快它开工越早。
       */
      logStartup('update install scheduled (launcher waits for exit), quitting');
      setTimeout(() => {
        app.isQuitting = true;
        app.quit();
      }, 150);
    }
    return res;
  });

  // ---- 接口只读镜像：Apifox 导出的 openapi.json → 幂等 upsert ----
  handle('apis:sync', async (e, payload = {}) => {
    assertUnlocked();
    let file = payload && payload.file ? String(payload.file) : '';
    /**
     * 入参守卫（v0.50.0）：file 是渲染进程直接给的路径，
     * 不校验就能让主进程读任意文件（还能把里面解析出来的内容写进库）。
     * 只认白名单目录内的文件 —— 走 dialog 选的文件会被记进白名单，正常流程不受影响。
     */
    if (file) {
      const bad = assertPathIn(file);
      if (bad) return bad;
    } else {
      const picked = await dialog.showOpenDialog(getWindow(), {
        title: '选择 Apifox 导出的 openapi.json',
        filters: [{ name: 'OpenAPI JSON', extensions: ['json'] }],
        properties: ['openFile']
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
      file = picked.filePaths[0];
      // 用户明确选过的文件 → 本会话可信根（同一次会话里再同步不用重选）
      rememberPicked(file);
    }
    try {
      const st = fs.statSync(file);
      if (st.size > 40 * 1024 * 1024) {
        return { ok: false, message: '文件超过 40MB，先在 Apifox 里只导出要测的目录再同步' };
      }
      const raw = fs.readFileSync(file, 'utf8');
      let doc;
      try {
        doc = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      } catch (err) {
        return { ok: false, message: 'JSON 解析失败：' + ((err && err.message) || err) };
      }
      /** @type {OpenApiParseResult} */
      const parsed = /** @type {OpenApiParseResult} */ (/** @type {unknown} */ (openapi.parseOpenApi(doc)));
      /**
       * 文档里声明的服务地址（servers）。
       *
       * 为什么在这里解析而不是渲染层自己读 JSON：渲染层拿不到原始文件内容
       * （只有解析后的 doc 摘要），而且「哪些地址算同一个」这套归一化规则
       * 必须只有一份 —— 放主进程里，导入和以后「单独建环境」用的是同一套。
       */
      const declared = openapi.serversFromDoc(doc);
      const stats = store.syncApis({
        items: parsed.items,
        dupList: parsed.stats.dupList,
        dupCount: parsed.stats.dup
      });
      store.persist(); // 同步是个"大事"，立刻落盘，不等 400ms 防抖
      return {
        ok: true,
        file,
        doc: parsed.doc,
        stats,
        dup: parsed.stats.dup,
        servers: declared.servers,
        serverStats: declared.stats
      };
    } catch (err) {
      /**
       * code 也要透传（v0.74.7）：解析层现在会抛 DOC_TOO_COMPLEX（文档过于复杂/超预算），
       * 只回 message 的话，同一个错误在这里和前端的 `openapi:parseFile` 是两种形状 ——
       * 界面没法按类型给「让开发拆小 schema」这种下一步，只能又去读中文字符串。
       */
      return { ok: false, message: String((err && err.message) || err), code: (err && err.code) || 'SYNC_FAILED' };
    }
  });

  // ---- 上次同步的变更（关掉卡片后还能从列表页重新打开影响面清单） ----
  handle('apis:lastSync', async () => {
    assertUnlocked();
    return store.lastSyncChanges();
  });
}

module.exports = { register };