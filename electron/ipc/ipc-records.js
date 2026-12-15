'use strict';
/**
 * ipc-records.js —— 记录 / 备份 / 数据导入导出 / 造数域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 注意 data:openDir 与 data:openWorkspace 是两个不同的通道：
 *   data:openDir       打开数据目录（%APPDATA%\测试工作台）
 *   data:openWorkspace 打开工作区目录（造数导出后的「去看看」）
 * 两个都用同一个名字会注册两次 → 启动直接崩（踩坑 #103）。
 */
const faker = require('../../shared/faker');
const { COLLECTION_MAP, EXPORT_MASK_FIELDS } = require('../../shared/collections');
const { buildTemplate, templateFileName } = require('../../shared/importTemplate');
/**
 * 服务端脱敏（P2-5）。只给「调用方明确要求遮罩」的那条路用（records:* 的 maskSecrets:true），
 * 默认路径**保持回完整数据**（界面要拿明文做「复制密码」「编辑账号」这些事，遮掉就废功能了）。
 */
const { maskEverything, maskByName, maskText } = require('../../shared/redact');

/* ------------------------------------------------------------------ *
 * P2-5：这条 IPC 边界的信任模型（写清楚，别让下一个人误以为有安全边界）
 *
 * 现状：`records:list` / `records:get` 回给渲染层的是**完整明文**（密码、密钥、
 * variables[].value 都在里面），展示层的遮罩（RecordDetail / AccountsEditor 的 *** 
 * 与「已填写（不在这里显示）」）**只是 UI 表现，不是安全边界**：
 *   · 打开 devtools 就能在 IPC 回包里看到原值；
 *   · 任何注入进渲染进程的脚本同样能拿到。
 *
 * 为什么不做成「默认脱敏 + 按需解密」：这个窗口的渲染层要干的事（复制密码、
 * 编辑账号、拼 cURL、导出含密钥）**全都需要原值**，默认遮掉等于每条路径都要
 * 再加一次「申请明文」的往返 —— 而这个应用是**本地单用户**、没有多租户/角色体系，
 * 加一层并不能拦住「能开 devtools 的人」，只能拦住自己。
 *
 * 所以口径是：**本地单用户可信域**。真正的防护在别处（PIN 锁屏门禁、DPAPI 加密、
 * 外发出口 redact/shareForModel、导出不含密钥）。
 * 在这个前提下，本文件提供 `maskSecrets:true` 这个**显式选项**：
 * 要在界面外展示一份「只有形状、没有值」的数据时（比如将来做只读分享/预览），
 * 由调用方自己声明「我不要明文」—— 遮罩在**主进程**做，回包就已经是 ***。
 * 默认仍回完整数据，行为不变（现有调用方零改动）。
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * D9：IPC 失败的**唯一约定**（这一批的边界改动，改之前先读这段）
 *
 * 以前同一个失败在界面上有三种形态：抛异常 / 返回 {ok:false} / 返回 {ok:false,code}，
 * 而真正的机器可读信号 `err.code` 在 IPC 边界上**必然丢失** ——
 * Electron 只把 Error.message 序列化过去（`Error invoking remote method 'x': Error: ...`），
 * 于是 ipc-records.js 里 catch 完再 `return {ok:false, message}` 的地方（原来 275 行附近）
 * 把 code 一起扔了，界面只能靠中文字符串猜是哪一类失败。
 *
 * 现在的约定（本批次起全 electron 侧一致）：
 *   1. **业务上的「预期拒绝」返回结果对象**：`{ ok:false, code, message }`
 *      （路径守卫越界、参数不合法、锁屏态……这些是正常分支，不该炸 Promise）；
 *   2. **意外失败一律 throw**，并且 Error 上带 `code`；
 *   3. 边界（本文件的 ipcWrap / ipc-app.js 的同名包装）把异常再包一层，
 *      在 message 前面加 `[CODE] ` 标记 —— 这是**唯一能跨 Electron IPC 传 code 的办法**；
 *   4. preload.js 的 decodeIpcError 把标记剥掉、把 code 还原到 Error 上，
 *      所以渲染层拿到的永远是「一句干净的话 + err.code」。
 *
 * 结论：无论走哪条通道，渲染层都能靠 `err.code` / `res.code` 判断类型，不用读中文文案。
 * ------------------------------------------------------------------ */

/** 标记格式：`[CODE] 人话`。preload.js 里 keep in sync（decodeIpcError） */
function encodeIpcError(code, message) {
  return '[' + code + '] ' + String(message === undefined || message === null ? '' : message);
}

/**
 * 把任意异常收成「带 code 的 Error」，message 里带可解析标记。
 * 已经是规范化过的（带标记）就不再叠一层。
 */
/*
 * v0.91.8：toIpcError / ipcWrap 已挪到 electron/ipc/ipc-errors.js ——
 * 它们是所有通道的公共内核，不该住在某个业务域里（main.js 按文件名顺序加载域）。
 * 这里 re-export 保持老调用方（ipc-app.js 等）不用改。
 */
const { toIpcError, ipcWrap } = require('./ipc-errors');

function fail(code, message, extra) {
  return Object.assign({ ok: false, code: String(code || 'IPC_FAILED'), message: String(message || '') }, extra || {});
}

/* ------------------------------------------------------------------ *
 * data:import 的护栏（评审报告 §3.3 P2：读文件无 try/catch、无大小上限）
 *
 * 64 MB 这个数的来由（不是随手拍的）：
 *   导入这条路径是「整份读进内存 → JSON.parse → 逐条写库」，三步全在内存里：
 *     ① fs.readFileSync 先把整份文本读成一个字符串（64 MB 文件 ≈ 64~128 MB 常驻）；
 *     ② JSON.parse 得到的对象图一般是文本体积的 1.5~3 倍；
 *     ③ store.importAll 还会对每行算内容哈希、建判重索引。
 *   64 MB 已经能装下「两万条接口记录」这种量级的 JSON 导出，正常备份远到不了；
 *   再大就不是这个程序该在内存里扛的了 —— 那种体量应该走 .db 整库备份那条路
 *   （那是流式读文件 + 校验，不经过这里）。
 * 超过上限**直接拒绝**，不去试「也许能读进来」：读进来也是卡死界面。
 * ------------------------------------------------------------------ */
const IMPORT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 把 JSON.parse 的报错翻译成「大概是哪一行哪一列」。
 *
 * 为什么要这个：原来的文案只有「不是合法的 JSON 文件」，用户拿着一个 3000 行的
 * 导出文件根本不知道从哪找起。Node 18+ 的报错里带 position（20+ 还带 line/column），
 * 这里把它们翻成人话，再截一段出错位置的原文 —— 比让人自己数行快得多。
 *
 * @param {Error} err JSON.parse 抛的错
 * @param {string} text 被解析的原文
 * @returns {string} 形如 `：第 3 行第 5 列附近（原文：…）`；定位不到时返回空串
 */
function jsonErrorPosition(err, text) {
  const msg = String((err && err.message) || '');
  const src = String(text || '');
  const lcMatch = /line (\d+) column (\d+)/i.exec(msg);
  const posMatch = /position (\d+)/i.exec(msg);
  let line = lcMatch ? Number(lcMatch[1]) : 0;
  let col = lcMatch ? Number(lcMatch[2]) : 0;
  const idx = posMatch ? Math.max(0, Math.min(Number(posMatch[1]) || 0, src.length)) : -1;

  let snippet = '';
  if (idx >= 0) {
    // 只在出错位置附近切一刀：split 整个文件在 64 MB 上会白白多吃一份内存
    const from = src.lastIndexOf('\n', Math.max(0, idx - 1)) + 1;
    const to = src.indexOf('\n', idx);
    snippet = src.slice(from, to < 0 ? src.length : to).trim();
    if (snippet.length > 60) snippet = snippet.slice(0, 60) + '…';
  }
  if (!line && idx >= 0) {
    // 老 Node 只给 position、没有 line/column：自己数到出错位置为止的换行
    const head = src.slice(0, idx);
    let breaks = 0;
    for (let i = 0; i < head.length; i++) {
      if (head.charCodeAt(i) === 10) breaks++;
    }
    line = breaks + 1;
    col = idx - head.lastIndexOf('\n');
  }
  if (!line) return ''; // 定位不到（例如 "Unexpected end of JSON input"），不编位置
  return '：第 ' + line + ' 行第 ' + col + ' 列附近' + (snippet ? '（原文：' + snippet + '）' : '');
}

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const {
    handle,
    dialog,
    shell,
    app,
    store,
    path,
    fs,
    getWindow,
    getSettings,
    loadSettings,
    publicSettings,
    assertUnlocked,
    assertPathIn,
    rememberPicked,
    lastClearedExecPaths,
    isLocked
  } = deps;

  /**
   * 「已经过一次确认」的外部 .db 路径（P3-4）。**定义放在最前面**：
   * data:import（在上）会往这里记一笔，backup:restore（在下）会来查 ——
   * 定义写在引用之后虽然运行时没事（handler 是稍后调用的），但读的人会以为漏了声明。
   *
   * 为什么要有它：界面有两条恢复路径，**两条都已经有过一次确认**：
   *   ① 备份列表的「恢复」按钮 → 先弹 Popconfirm「用这份备份恢复？」；
   *   ② 导入时选了 .db → data:import 回 NEED_CONFIRM、界面弹确认框，用户点确定
   *      之后才拿这个 file 去调 backup:restore。
   * 而 backup:restore 的入参只有一个 `file`，光看它分不清「用户刚点的确定」和
   * 「某个脚本直接调」——所以由 data:import 在这里记一笔：这条路径**已经问过人了**。
   * 集合是模块级的（一次进程一份），只存「刚被确认过的外部 .db」。
   */
  const pendingRestore = new Set();

  /** 路径比较键（Windows 不区分大小写；Linux 上保持原样） */
  const ciKey = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));

  /**
   * 这个 .db 是不是**应用自己的备份目录**里的文件。
   *
   * 是的话就当作「已经被问过」：界面那个「恢复」入口前面挂着 Popconfirm
   * （SettingsPage 的「用这份备份恢复？」），用户点过才走到这里；
   * 再问一次只是让人多点一下，而且会让现有 UI 那个按钮看起来没反应。
   *
   * 用 startsWith + 结尾分隔符比较（和 ipc-runner 的 openLog 同一个坑：
   * 不带分隔符 `backups-evil` 也会命中）。
   *
   * @param {string} target
   * @returns {boolean}
   */
  function isInAppBackupDir(target) {
    const dir = String(store.backupDir || '');
    if (!dir) return false;
    const a = ciKey(path.resolve(target));
    const b = ciKey(path.resolve(dir)).replace(/[\\/]+$/, '') + path.sep;
    return a.indexOf(b) === 0;
  }

  /**
   * 要不要把这批记录的密钥字段在主进程就打成 `***`（P2-5，默认 false）。
   *
   * 只有**调用方显式给 `maskSecrets:true`** 才遮 —— 现有 UI 全都要明文（复制密码 /
   * 编辑账号 / 拼 cURL / 导出含密钥），默认遮掉等于把功能废了。信任模型见文件头那段。
   *
   * @param {any} record 一条记录（get / listPage 的形状）
   * @returns {any} 打了码的**新对象**（入参不动）
   */
  function maskRecordSecrets(record) {
    if (!record || typeof record !== 'object') return record;
    const data = record.data;
    if (!data || typeof data !== 'object') return record;
    // 先按集合的 secretPaths 打码，再叠一层按名打码（字段名叫 token 的也盖住）
    const byPath = maskEverything(record.collection, data);
    let value = byPath && byPath.value !== undefined ? byPath.value : data;
    try {
      const byName = maskByName(value);
      if (byName && byName.value !== undefined) value = byName.value;
    } catch (e) {
      /* 按名打码失败就只留 secretPaths 那一层 —— 已经遮掉主路径，不回退成明文 */
    }
    return Object.assign({}, record, { data: value });
  }

  /**
   * 列表（D3：**返回形状变了，不再返回裸数组**）。
   *
   * 为什么不再返回裸数组：
   *   1. store 那边有 `LIMIT 5000`，裸数组只有「前 5000 条」，
   *      可下游（集合页页头、覆盖率、归档去重）一律把它当全集用，
   *      于是「显示 5000 条」变成了「一共就 5000 条」，覆盖率分母直接错；
   *   2. 「被截断」这件事在旧契约里**没有任何位置**能表达。
   *
   * 现在的契约（本批次对外契约变更，src 侧与 mock 同步改）：
   *   { items, total, truncated }
   *     items     这次返回的记录（默认最多 5000 条）
   *     total     同过滤条件下的真实条数（COUNT(*)，不受 LIMIT 影响）
   *     truncated items.length < total（false 才代表 items 就是全集）
   * 界面文案应该按 total 写，并且 truncated 时说明「显示 5000 / 共 N 条」。
   *
   * P2-5：`payload.maskSecrets === true` 时 items 里的密钥字段在主进程就打码（见 maskRecordSecrets）。
   * 默认不遮（现有 UI 全都要明文），这条是给「只读展示 / 外部消费」那种调用方准备的。
   */
  handle('records:list', ipcWrap(async (e, payload) => {
    assertUnlocked();
    const { collection, keyword, tag, favorite, maskSecrets } = payload || {};
    const page = store.listPage(collection, { keyword, tag, favorite });
    if (maskSecrets !== true) return page;
    return Object.assign({}, page, { items: (page.items || []).map(maskRecordSecrets) });
  }));

  /**
   * 单条记录。
   *
   * P2-5：`payload.maskSecrets === true` 时 data 里的密钥字段在主进程就打码
   * （回包里就已经是 `***`，渲染层拿不到原值）。默认不遮 —— 详情页要复制密码。
   */
  handle('records:get', ipcWrap(async (e, { id, maskSecrets } = {}) => {
    assertUnlocked();
    const rec = store.get(id);
    if (maskSecrets !== true) return rec;
    return maskRecordSecrets(rec);
  }));

  /**
   * 保存。
   *
   * D2：返回值多了 `persisted` / `persistState`。
   *   persisted = 「这次改动**已经**在磁盘上，且最近一次写盘没失败」
   *   —— 注意语义：save 走的是 400ms 防抖持久化，所以刚保存完这个值通常是 false
   *   （= 尚未落盘，不是出错）。界面要区分「还在等」和「真的失败」，请看 persistState：
   *     ok=true & pending=true  → 正在写（正常，别报警）
   *     ok=false                → 上次写盘失败（要报警 + 显示 lastError）
   * 这里绝不谎报：只要磁盘上不是这份数据，就不回 true。
   *
   * D10：可选 baseUpdatedAt（乐观锁）。撞了返回 {conflict:true, current}，
   * 不写库、不落盘，由界面决定覆盖还是放弃。不传则完全保持旧行为。
   */
  handle('records:save', ipcWrap(async (e, record) => {
    assertUnlocked();
    const saved = store.save(record);
    // 乐观锁冲突：直接把 current 给回去，别在它身上盖 persisted 之类的字段
    if (saved && saved.conflict) return saved;
    /**
     * 理论上 save() 一定回记录（写完立刻 get 回来）。真要是 null，
     * 就原样回 null —— 别把一个「看着像记录」的空对象交给界面，那比报错更难查。
     */
    if (!saved) return saved;
    const state = store.getPersistState();
    return Object.assign({}, saved, {
      persisted: state.ok === true && state.pending === false,
      persistState: state
    });
  }));

  /**
   * 写盘状态（D2，只读通道）。
   *
   * 为什么单独开一条：写盘失败时界面必须在**任意时刻**都能问到「现在到底落盘了没有」，
   * 不能只依赖保存动作的返回值（用户可能只是打开页面看看）。
   */
  handle('data:persistState', ipcWrap(async () => {
    return store.getPersistState();
  }));

  /**
   * 记录/回收站的增删改查一律走 ipcWrap（D9）：
   * 这几条直接吃 store 的异常（库坏了、字段炸了），失败时渲染层要能拿到 code，
   * 而不是一句「Error invoking remote method ...」。
   */
  handle('records:remove', ipcWrap(async (e, { id }) => {
    assertUnlocked();
    return store.remove(id);
  }));

  /**
   * 批量软删除。
   *
   * 参数形状：preload 那边 `removeRecords(ids)` **直接把数组当 payload 传**
   * （不是 {ids}），理由：这里要的就是一个 id 数组，再包一层对象就多一处
   * 「拆包写错」的机会；同时兼容 `{ids:[...]}` 的老式调用（以后哪个调用方
   * 顺手包了对象也不用回来改这一行）。
   *
   * 返回 `{ok:true, removed}`：
   *   removed 是**实际改动**的行数（进回收站的条数），不是入参长度 ——
   *   重复 id / 无效 id / 已进回收站的 id 都不计。界面上「已移入回收站 N 条」
   *   必须按这个数写，否则用户会发现回收站里没那么多。
   *
   * 这里不自己 try/catch：批量删除的可能性只有「SQL 执行失败」，
   * store.removeRecords 已经整体回滚，交给 ipcWrap 转成带 code 的异常。
   */
  handle('records:removeMany', ipcWrap(async (e, arg) => {
    assertUnlocked();
    const ids = Array.isArray(arg) ? arg : (arg && arg.ids);
    const res = store.removeRecords(ids);
    return { ok: true, removed: res.removed };
  }));

  /**
   * 批量导入前的冲突预检（只读）。
   *
   * payload: { collection, items:[{identity, title?}] }
   * 返回 { ok:true, conflicts:[{identity, existing:{id,title,data,updatedAt}, existingCount}] }
   *
   * 身份由调用方用 shared/apiIdentityOf 算好传进来（渲染层 import 的是同一份
   * shared 模块，零外部服务也能直接用）；库里那一侧由 store 用同一个函数算，
   * 两边规则不可能漂移。
   */
  handle('records:conflicts', ipcWrap(async (e, payload = {}) => {
    assertUnlocked();
    const { collection, items } = payload || {};
    const res = store.findApiConflicts(collection, items);
    return { ok: true, conflicts: res.conflicts };
  }));

  handle('records:counts', ipcWrap(async () => {
    assertUnlocked();
    return store.counts();
  }));

  /* ------------------------------------------------------------------ *
   * 回收站（软删除）
   *
   * records:remove 已经改成「写 deleted_at」而不是真删，
   * 所以删完还能在这里找回来。列表 / 统计 / 导出都默认不含回收站。
   * 保留天数是 store.TRASH_RETENTION_DAYS（30 天），界面文案也从那取。
   * ------------------------------------------------------------------ */

  handle('records:trash-list', ipcWrap(async () => {
    assertUnlocked();
    return store.listTrash();
  }));

  handle('records:trash-count', ipcWrap(async () => {
    assertUnlocked();
    return store.countTrash();
  }));

  handle('records:trash-restore', ipcWrap(async (e, { id } = {}) => {
    assertUnlocked();
    return store.restore(String(id || ''));
  }));

  handle('records:trash-purge', ipcWrap(async (e, { id } = {}) => {
    assertUnlocked();
    return store.purge(String(id || ''));
  }));

  handle('records:trash-clear', ipcWrap(async () => {
    assertUnlocked();
    return store.clearTrash();
  }));

  /**
   * 立刻备份一份（D5）。
   *
   * 必须先 flushPersist()：store 的写盘有 400ms 防抖，
   * 「保存 → 马上点备份」备份到的会是 400ms 前的快照 ——
   * 用户以为刚改的那条进备份了，其实没有。备份完再落盘一次拿回防抖。
   *
   * 返回：
   *   file      备份文件路径（'' = 备份失败）
   *   flushed   备份前有没有把未决写入落盘成功
   *   persistState 写盘状态快照（flushed=false 时界面可以说明原因）
   */
  handle('backup:now', ipcWrap(async () => {
    const flushed = store.flushPersist();
    const file = store.backup();
    return { file, flushed: !!flushed.ok, persistState: store.getPersistState() };
  }));

  handle('backup:list', async () => store.listBackups());

  // ---- 可配置选项（环境 / 角色·权限 / 标签）----
  handle('options:get', async () => {
    assertUnlocked();
    return store.getOptions();
  });

  handle('options:save', ipcWrap(async (e, { key, items } = {}) => {
    assertUnlocked();
    return store.saveOptions(String(key || ''), items);
  }));

  handle('data:openDir', async () => {
    const dir = path.dirname(store.dbPath);
    await shell.openPath(dir);
    return dir;
  });

  /**
   * 清除数据。target: 'backups' 只清备份文件；'local' 重置本地数据文件。
   * 破坏性操作，界面侧有 3 秒倒计时兜一层手滑。
   *
   * 语义（D6，说清楚免得两头理解不一致）：
   *   backups → 清空**整个备份目录**：每日备份 data-YYYY-*、迁移/恢复前安全副本
   *             data-before-*、隔离的坏库 data-corrupt-* 一起删。
   *             返回里 daily / safety 分开计数，界面能说清删了什么。
   *   local   → 删 data.db（含 .prev / .tmp）重建空库，备份目录不动。
   */
  handle('data:clear', ipcWrap(async (e, { target } = {}) => {
    assertUnlocked();
    const what = String(target || '');
    if (what === 'backups') {
      return Object.assign({ ok: true, target: what }, store.clearBackups());
    }
    if (what === 'local') {
      const res = store.clearLocalData();
      // 设置和锁屏密码都存在库里，库重置后就回到默认值（也就没有密码了）
      loadSettings();
      return Object.assign({ ok: true, target: what }, res, { settings: publicSettings() });
    }
    return fail('BAD_TARGET', '未知的清除目标：' + (what || '(空)'), { target: what });
  }));

  /**
   * 文本里的「名 = 值 / 名: 值」按名打码（P2-6 的第二层）。
   *
   * 为什么需要它：`maskText` 只认「值的形状」（11 位手机号 / eyJ / sk- …），
   * 认不出 `X-Api-Key: abc123` 和 `password='SqlSecret'` 这种「键名 + 短值」——
   * 而这两样恰是接口 Headers 和 SQL 里最常见的写法。
   *
   * **不新写一份词表**：把命中的名字塞进 `{name, value}` 形状交给 `maskByName`
   * （它认识这个形状，词表也在 redact.js 里那唯一一份），看它是否把 value 打成了 `***`。
   * 于是「哪些键名算密钥」这个口径始终只有 redact.js 一处 —— 它哪天扩词表，这里自动跟上。
   *
   * @param {string} text 自由文本（headers / sql / 变量说明…）
   * @returns {string} 打码后的文本（认不出键名的部分原样不动）
   */
  function maskTextByNamePairs(text) {
    if (typeof text !== 'string' || !text) return text;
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
        /*
         * 两种写法各一条：
         *   · 头写法   `X-Api-Key: abc123`（冒号，允许前后空格）
         *   · 赋值写法 `password='SqlSecret'` / `token=abc`（等号，值可能带引号）
         * 只替换「值」那一段，键名原样留着（它是选择器，不是秘密；而且留着才看得出
         * 「这里原来有个 X-Api-Key」）。
         */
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
   * 普通导出（!includeSecrets）的**内容脱敏**（P2-6）。
   *
   * 原来这条路只清 `SECRET_KEYS`（sites 的 accounts[].password / variables[].value），
   * 而 `apis.headers` / `apis.body` / `apis.params` / `apis.respExample` / `sqls.sql` 这些
   * 自由文本字段**始终明文** —— 它们恰恰是 `Authorization: Basic xxx`、`{"token":"abc"}`、
   * `password='TopSecret'` 最常出现的地方。
   *
   * 为什么要脱敏而不是整字段清空：
   *   清空等于把导出的可读性毁掉（接口的 Headers 全没了，导出去没法看）。
   *   这里要的是「密钥被替换成 ***，其余内容原样」—— 所以走 `maskByName`（按名打码：
   *   `{"token":"abc"}` → `{"token":"***"}`，headers 条目的 `{name,value}` 形状也认）
   *   + 这些字段本身是**文本**（不是结构化 JSON），再叠一层按名打码就够。
   *
   * ⚠️ 范围明确（P2-6 的两半）：
   *   · 本批次做的是**这里**（数据出口，写文件之前那一步）：按 `EXPORT_MASK_FIELDS`
   *     这些声明来脱敏；
   *   · `electron/store.js` 的 `exportAll` 同款改造**不在本批次范围**（那文件归
   *     另一个批次改 P0-1 + P2-7），所以走 store 内部的调用方（测试 / 别的域）拿到的
   *     payload 仍然是原样 —— 需要 lead 收口（见 docs/脱敏收敛建议.md 的「收口清单」）。
   *
   * @param {{records?: Array<{collection?: string, data?: {[k: string]: any}}>}} payload store.exportAll 的返回值
   * @returns {{payload:object, masked:number}} masked = 被脱敏的字段数
   */
  function maskExportPayload(payload) {
    let masked = 0;
    if (!payload || !Array.isArray(payload.records)) return { payload, masked };
    for (const rec of payload.records) {
      if (!rec || typeof rec !== 'object') continue;
      const fields = EXPORT_MASK_FIELDS[rec.collection] || [];
      if (!fields.length || !rec.data || typeof rec.data !== 'object') continue;
      for (const key of fields) {
        const v = rec.data[key];
        if (typeof v !== 'string' || !v) continue;
        /*
         * 三个入口各管一件事（口径和 shareForModel.forRecord 一致）：
         *   ① maskText —— 正文里的手机号 / 邮箱 / 身份证 / JWT / sk- / Bearer、URL 主机名；
         *   ② maskByName —— 结构化文本里的按名打码：`{"token":"abc"}` → `{"token":"***"}`。
         *      这层要先把文本 `JSON.parse` 成结构才认得出（文本解析不了就跳过）；
         *   ③ maskTextByNamePairs —— 非 JSON 的「键名 + 短值」：`X-Api-Key: abc123`、
         *      `password='xxx'`、`token=abc`（Headers 与 SQL 里最常见的那两种写法）。
         *      maskText 只认值形状、maskByName 只认 JSON 结构，这一类两边都漏。
         */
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

  handle('data:export', async (e, { includeSecrets, collection, ids } = {}) => {
    const stamp = new Date().toISOString().slice(0, 10);
    const conf = collection ? COLLECTION_MAP[collection] : null;
    const base = conf ? `测试工作台-${conf.name}-${stamp}.json` : `测试工作台-备份-${stamp}.json`;
    const result = await dialog.showSaveDialog(getWindow(), {
      title: collection ? `导出「${conf.name}」` : '导出数据',
      defaultPath: path.join(app.getPath('desktop'), base),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false };
    /* v0.100.2：ids 不传 = 全量（老调用方零改动） */
    const raw = store.exportAll(!!includeSecrets, collection || null, Array.isArray(ids) ? ids : null);
    /**
     * P2-6：普通导出（不含密钥）还要对自由文本字段按内容脱敏。
     * `includeSecrets=true` 是用户明确要的「整库含明文」备份，**不动**（那是备份语义，
     * 动了就等于备份恢复不回去）—— 但要在回执里如实带上它带着明文这件事。
     */
    const maskedCount = includeSecrets ? 0 : maskExportPayload(raw).masked;
    fs.writeFileSync(result.filePath, JSON.stringify(raw, null, 2), 'utf8');
    return {
      ok: true,
      file: result.filePath,
      count: raw.records.length,
      /** 这次有几个自由文本字段被按内容脱敏（0 = 没有命中 / 含密钥导出） */
      maskedFields: maskedCount,
      /** 含密钥导出带的是明文（界面要提醒，别当普通备份发出去） */
      containsSecrets: !!includeSecrets
    };
  });

  /**
   * 下载「导入模板」：该集合的一条字段齐全的示例记录。
   *
   * 为什么需要：用户手里没有样本时，不知道「导入备份」认什么结构、
   * 字段名叫什么、账号列表是数组还是 JSON 字符串。
   * 模板就是**能直接导入**的示例 —— 照着改值，再点「导入备份」即可。
   *
   * 模板由 shared/importTemplate.js 生成（纯函数，字段取自 shared/collections.js），
   * 所以集合加字段后模板自动跟着变，不用手工维护一份样例。
   */
  handle('data:importTemplate', async (e, { collection } = {}) => {
    assertUnlocked();
    const key = String(collection || '').trim();
    const conf = key ? COLLECTION_MAP[key] : null;
    if (!conf) return { ok: false, message: '不认识的集合：' + (key || '(空)') };

    let text = '';
    let name = '';
    try {
      text = buildTemplate(conf);
      name = templateFileName(conf);
    } catch (err) {
      return { ok: false, message: '生成模板失败：' + String((err && err.message) || err) };
    }

    const result = await dialog.showSaveDialog(getWindow(), {
      title: '下载「' + conf.name + '」导入模板',
      defaultPath: path.join(app.getPath('desktop'), name),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };

    try {
      fs.writeFileSync(result.filePath, text, 'utf8');
    } catch (err) {
      return { ok: false, message: '写文件失败：' + String((err && err.message) || err) };
    }

    return { ok: true, file: result.filePath, count: 1, bytes: Buffer.byteLength(text, 'utf8'), collection: conf.key };
  });

  /**
   * 导入：.json = 合并（留原 id，关联和选项一起带过来）
   *      .db   = 整库覆盖，破坏性操作，先回给界面确认，不在这里直接恢复
   *
   * D9：把这个 handler 包进 ipcWrap —— 读文件 / 解析 / importAll 都可能抛，
   * 现在抛出去的 Error 带 code（IMPORT_FAILED / IMPORT_BAD_PAYLOAD / EACCES …），
   * 渲染层不用再读中文文案猜。
   */
  handle('data:import', ipcWrap(async (e, { collection } = {}) => {
    const conf = collection ? COLLECTION_MAP[collection] : null;
    // 按集合导入只认 JSON：.db 是整库覆盖，不能只导一个集合，
    // 所以过滤器里也不该出现它（否则用户选了才被告知不行）
    const filters = conf
      ? [{ name: 'JSON', extensions: ['json'] }]
      : [
          { name: 'JSON 或数据库备份', extensions: ['json', 'db'] },
          { name: 'JSON', extensions: ['json'] },
          { name: '数据库备份', extensions: ['db'] }
        ];
    const result = await dialog.showOpenDialog(getWindow(), {
      title: conf ? `导入到「${conf.name}」` : '导入数据',
      properties: ['openFile'],
      filters
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    const file = result.filePaths[0];
    // 用户明确选过的文件 → 本会话可信根（后面 backup:restore 可能用它覆盖整库）
    rememberPicked(file);

    // 选了 .db：这是整库覆盖，不能悄悄执行，回给界面弹确认
    if (/\.db$/i.test(file)) {
      if (collection) {
        return fail('DB_IMPORT_NOT_SCOPED', '数据库备份是整库覆盖，不能只导入某个集合', { file });
      }
      try {
        const info = store.inspectDbFile(file);
        /**
         * P3-4：这里回的就是「要不要拿它覆盖整库」那个确认 —— 界面紧接着会用同一个 file
         * 调 backup:restore。记一笔「这条路径已经问过人了」，免得那边再问第二遍
         * （用户点了「确定」却又被问一次，或者干脆因为没人接 NEED_CONFIRM 而看起来没反应）。
         */
        pendingRestore.add(ciKey(file));
        return {
          ok: false,
          code: 'NEED_CONFIRM',
          needConfirm: true,
          mode: 'db',
          file,
          recordCount: info.recordCount,
          fromVersion: info.version
        };
      } catch (err) {
        // D9：code 不再丢（DB_NOT_FOUND / DB_NOT_WORKBENCH / DB_SCHEMA_INVALID / DB_UNREADABLE）
        return fail((err && err.code) || 'DB_UNREADABLE', (err && err.message) || '这个 .db 读不了', { file });
      }
    }

    /**
     * 读文件三步都要有护栏（§3.3 P2）：
     *   ① 拿不到文件（已被移动/删除/被占用）→ 带 code 的失败结果，不再让异常裸奔到 ipcWrap
     *      变成一句「Error invoking remote method ...」；
     *   ② 体积超上限 → 当场拒绝并说清怎么办（64 MB 的理由见 IMPORT_MAX_BYTES 注释）；
     *   ③ 坏 JSON → 指到「第几行第几列」并给出附近原文。
     * 三条都走结果对象（{ok:false,code,message}），这是本仓库对「预期拒绝」的约定（D9）。
     */
    let fileStat = null;
    try {
      fileStat = fs.statSync(file);
    } catch (err) {
      return fail('IMPORT_READ_FAILED', '读不到这个文件，可能已经被移动或删除：' + ((err && err.message) || err), { file });
    }
    if (!fileStat.isFile()) {
      return fail('IMPORT_NOT_A_FILE', '选中的不是文件：' + file, { file });
    }
    if (fileStat.size > IMPORT_MAX_BYTES) {
      const mb = (fileStat.size / (1024 * 1024)).toFixed(1);
      const limitMb = Math.round(IMPORT_MAX_BYTES / (1024 * 1024));
      return fail(
        'IMPORT_TOO_LARGE',
        '这个文件 ' + mb + ' MB，超过导入上限 ' + limitMb + ' MB（导入要把整份 JSON 读进内存再解析，' +
          '再大的文件会把界面卡死）。请拆成几个小文件分次导入；如果是整库备份，请用 .db 文件走「恢复备份」。',
        { file, bytes: fileStat.size, limitBytes: IMPORT_MAX_BYTES }
      );
    }

    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return fail('IMPORT_READ_FAILED', '读文件失败（被别的程序占用或没有读取权限）：' + ((err && err.message) || err), {
        file
      });
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      // 位置信息能帮用户自己找到坏字符（3000 行的导出文件里数行号会疯）
      return fail('IMPORT_BAD_JSON', '不是合法的 JSON 文件' + jsonErrorPosition(err, raw), { file });
    }
    /**
     * D12：整份导入现在是原子的（store.importAll 里 BEGIN/COMMIT），
     * 失败会抛带 code 的 IMPORT_FAILED（库里不会留半份数据），
     * 所以这里不再自己吞错 —— 由 ipcWrap 统一带上 code 抛给渲染层。
     */
    const stat = store.importAll(payload, collection || null);
    return {
      ok: true,
      file,
      imported: stat.imported,
      skipped: stat.skipped,
      keptIds: stat.keptIds,
      // 新增：本批次因「库里已有同集合同标题同内容」而没有新建的行数
      duplicated: stat.duplicated || 0,
      links: stat.links
    };
  }));

  /**
   * 用备份（或任意 .db）覆盖当前库；恢复前自动给当前库留安全备份。
   *
   * D7：失败语义是「要么全成功，要么什么都没动」。
   *   store.restoreFrom 现在先写盘再切内存库，所以内存与磁盘永远一致；
   *   失败时这里回 `{ok:false, code, message}`，code 直接来自 store
   *   （DB_VERSION_TOO_NEW / RESTORE_FAILED / RESTORE_PERSIST_FAILED / DB_CORRUPT …），
   *   界面能靠 code 判成失败并给出对应的下一步，不用读中文。
   *
   * ---- P3-4：外来 .db 覆盖整库，恢复前先验一遍、再问一句 ----
   * 原来这里直接 store.restoreFrom(target)：能打开就往里走。
   * store 侧**已经有一层结构校验**（inspectDbFile → validateDbHandle：必须有 records / meta 表、
   * 关键列齐、case_api_links 列齐；restoreFrom 还会跑 integrity_check + DB_VERSION_TOO_NEW）——
   * 那部分是 D7 做的，一直在。这一层补的是**边界上能看见、且覆盖前要问一句**：
   *   · 验不过 → 带 code 的拒绝（DB_NOT_FOUND / DB_UNREADABLE / DB_NOT_WORKBENCH /
   *     DB_SCHEMA_INVALID / DB_VERSION_TOO_NEW），一条数据都不动；
   *   · 验得过且这次没被问过 → 回 `NEED_CONFIRM` + 要覆盖多少条 / 结构版本，
   *     由调用方确认后带 `confirm:true` 再来（**不静默覆盖**）。
   *
   * 「这次算不算被问过」的判据（三条，都是**已经有确认动作**的路径）：
   *   ① 调用方显式 `confirm:true`；
   *   ② 文件在应用自己的备份目录里 —— 界面那个入口前面已经有 Popconfirm；
   *   ③ 文件刚被 data:import 的确认框确认过（见 pendingRestore）。
   * 其余（例如脚本拿一个白名单目录里的 .db 直接调）→ 先回 NEED_CONFIRM。
   */
  handle('backup:restore', ipcWrap(async (e, { file, confirm } = {}) => {
    assertUnlocked();
    const name = String(file || '').trim();
    if (!name) return fail('BAD_PARAM', '缺少备份文件');
    // 只给文件名时按备份目录解析；给绝对路径则原样用（从别处拷来的 .db）
    const target = path.isAbsolute(name) ? name : path.join(store.backupDir, name);
    /**
     * 入参守卫（v0.43.0）：
     * 恢复 = 用外来 .db 覆盖当前库，等于「把库内容交给这个文件」。
     * 只允许备份目录（+ 本会话选过的路径），不允许任意 .db。
     */
    const bad = assertPathIn(target);
    if (bad) return bad;

    /**
     * ① 先验文件（P3-4）。store.inspectDbFile 做的是「能打开 + 关键表/列齐 + 读出结构版本与条数」，
     *    验不过就不进入恢复 —— 错误码原样带回去（DB_NOT_FOUND / DB_UNREADABLE /
     *    DB_NOT_WORKBENCH / DB_SCHEMA_INVALID），和 data:import 那条路同一套口径。
     */
    let info = null;
    try {
      info = store.inspectDbFile(target);
    } catch (err) {
      const code = (err && err.code) || 'DB_UNREADABLE';
      const message = (err && err.message) || '这个 .db 读不了，已取消恢复（当前数据没有被改动）';
      return fail(code, message, { file: target });
    }
    /**
     * ② 版本上限预检：比程序新的库直接拒（store.restoreFrom 里会再判一次，这里先说清楚，
     *    免得用户以为「点了恢复但没反应」）。
     */
    const currentVersion = typeof store.schemaVersion === 'function' ? store.schemaVersion() : 0;
    if (info && Number(info.version) > Number(currentVersion)) {
      return fail(
        'DB_VERSION_TOO_NEW',
        '这个备份的结构是 v' + info.version + '，当前程序只支持到 v' + currentVersion + '，请先升级程序再恢复',
        { file: target, fromVersion: info.version, currentVersion }
      );
    }
    /**
     * ③ 二次确认（P3-4 新增契约）：这次「有没有被问过」见上面三条判据。
     *    没被问过就只回一份「要覆盖什么」的回执，**不动库**。
     */
    const askedAlready = confirm === true || isInAppBackupDir(target) || pendingRestore.has(ciKey(target));
    if (!askedAlready) {
      return {
        ok: false,
        code: 'NEED_CONFIRM',
        needConfirm: true,
        mode: 'db',
        file: target,
        recordCount: info ? info.recordCount : 0,
        fromVersion: info ? info.version : 0,
        currentVersion,
        message:
          '恢复会用这个 .db 覆盖当前整库（' +
          (info ? info.recordCount : 0) +
          ' 条记录，结构 v' +
          (info ? info.version : 0) +
          '），恢复前会自动给当前库留一份安全备份。确认要覆盖吗？'
      };
    }
    // 用过即销：同一条「已确认」不能反复放行（下次还要再问）
    pendingRestore.delete(ciKey(target));

    try {
      const res = store.restoreFrom(target);
      loadSettings();
      /**
       * 备份里可能带着锁屏密码：恢复后按备份里的设置走（有密码就重新上锁）。
       *
       * v0.74.7：这四个「会被真的执行」的路径也得复核 ——
       *   备份是可以从别处拷来的 .db，里面的 jmeterPath / pythonPath / mvnPath / javaHome
       *   会被直接拿去 spawn。复核发生在 loadSettings()（它一定会重读备份里的设置），
       *   不合规的清空 + 写日志（见 shared-helpers.recheckExecSettings），
       *   这里把清了哪几个带回给界面，别让用户以为「恢复完 JMeter 配置还在」。
       */
      // typeof 兜底：测试桩里的 deps 只实现了最小接口（同 main.js 里那几处写法）
      const execPathsCleared = typeof lastClearedExecPaths === 'function' ? lastClearedExecPaths() : [];
      return Object.assign(
        { ok: true, file: target, locked: isLocked(), settings: publicSettings(), execPathsCleared },
        res
      );
    } catch (err) {
      /**
       * 这里是 D9 点名的那处：原来只回 message，code 被扔掉，
       * 界面分不清「版本太新」「文件坏了」「写盘失败」。
       */
      const code = (err && err.code) || 'RESTORE_FAILED';
      const message = (err && err.message) || '恢复失败';
      return fail(code, message, { file: target, error: message });
    }
  }));

  /** 导出整库 .db（备份到指定位置，可拿去别的机器覆盖用） */
  handle('data:exportDb', async () => {
    assertUnlocked();
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '');
    const result = await dialog.showSaveDialog(getWindow(), {
      title: '导出整库备份',
      defaultPath: path.join(app.getPath('desktop'), `测试工作台-整库-${stamp}.db`),
      filters: [{ name: '数据库备份', extensions: ['db'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false };
    const res = store.exportDbTo(result.filePath);
    return { ok: true, file: res.file, bytes: res.bytes };
  });

  /**
   * 生成测试数据文件。
   *
   * payload:
   *   mode    'single'（单类型）| 'multi'（多字段组合）
   *   type    单类型时的类型 key
   *   fields  多字段时的字段定义 [{name, type, fixed}]
   *   count   行数
   *   format  'csv' | 'json'
   *   from/to 日期范围（date 类型用）
   *   dir     输出目录（空 = 工作区根目录）
   */
  handle('data:genFile', async (e, payload = {}) => {
    assertUnlocked();
    const settings = getSettings();

    const count = Math.max(1, Math.min(1000000, Number(payload.count) || 1));
    const format = payload.format === 'json' ? 'json' : 'csv';
    const mode = payload.mode === 'multi' ? 'multi' : 'single';

    /**
     * 输出目录：显式传的 > 工作区根目录。
     * 都没有就回一个标记，让前端弹「去设置配工作区」。
     */
    const dir = String(payload.dir || '').trim() || String(settings.workspaceDir || '').trim();
    if (!dir) {
      return { ok: false, needWorkspace: true, message: '没有工作区目录，请先去设置里配' };
    }
    /**
     * 入参守卫（v0.43.0）：
     * 这条通道是**写文件**（在 dir 下生成 csv/json），
     * 不校验的话渲染进程可以往任意目录写以指定名字结尾的文件。
     */
    const bad = assertPathIn(dir);
    if (bad) return bad;

    // 生成数据
    let headers = [];
    let rows = [];
    try {
      if (mode === 'multi') {
        const fields = Array.isArray(payload.fields) ? payload.fields : [];
        const valid = fields.filter((f) => f && String(f.name || '').trim());
        if (!valid.length) return { ok: false, message: '至少填一个字段名' };
        headers = valid.map((f) => String(f.name).trim());
        rows = faker.genRows(valid, count, { from: payload.from, to: payload.to });
      } else {
        const t = faker.TYPE_MAP[String(payload.type || '')] || faker.TYPES[0];
        headers = [t.label];
        rows = faker.genColumn(t.value, count, { from: payload.from, to: payload.to });
      }
    } catch (err) {
      return { ok: false, message: '生成失败：' + (err && err.message) };
    }

    // 序列化
    const content = format === 'csv' ? faker.toCsv(headers, rows) : faker.toJson(headers, rows);

    // 文件名
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '');
    const baseName = mode === 'multi' ? 'multi-data' : String((faker.TYPE_MAP[payload.type] || faker.TYPES[0]).value);
    const fileName = `${baseName}-${count}-${stamp}.${format}`;

    try {
      fs.mkdirSync(dir, { recursive: true });
      const full = path.join(dir, fileName);
      fs.writeFileSync(full, content, 'utf8');
      return {
        ok: true,
        file: full,
        count,
        bytes: Buffer.byteLength(content, 'utf8'),
        format,
        mode,
        /**
         * 表头回给渲染层（v0.76.3）：压测要用它当 JMeter 变量名。
         * 「测试数据」这边本来就知道表头，前端不用再读一遍文件。
         * 单类型模式的表头是中文标签（如「手机号」），变量名会变成 ${手机号}
         * ——这个坑交给界面提示，不在这里偷偷改名。
         */
        headers
      };
    } catch (err) {
      return { ok: false, message: '写文件失败：' + (err && err.message) };
    }
  });

  /**
   * 打开工作区目录（造数导出后给个「去看看」的入口）。
   *
   * 注意通道名是 data:openWorkspace 而不是 data:openDir ——
   * data:openDir 已经被「打开数据目录」占了，
   * 两个都用同一个名字会注册两次 → 启动直接崩（踩坑 #103）。
   *
   * v0.74.7 补的两道校验（这条通道原来只有 assertUnlocked，是全仓唯一的例外，
   * 同族的 jmx:openFile / jmx:reveal 早就有）：
   *   1. 路径白名单 —— 渲染进程能直接给 dir，不拦就能让它打开任意位置；
   *   2. 必须是目录 —— shell.openPath 对 .exe/.bat/.lnk 是**执行**而不是「打开」，
   *      传一个 exe 进来等于让用户在「去看看」上点了个任意程序。
   */
  handle('data:openWorkspace', async (e, { dir } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const target = String(dir || '').trim() || String(settings.workspaceDir || '').trim();
    if (!target) return { ok: false, message: '没有工作区目录' };
    const bad = assertPathIn(target);
    if (bad) return bad;
    let stat = null;
    try {
      stat = fs.statSync(target);
    } catch (err) {
      stat = null;
    }
    if (!stat) return { ok: false, code: 'NOT_A_DIR', message: '目录不存在：' + target };
    if (!stat.isDirectory()) {
      return { ok: false, code: 'NOT_A_DIR', message: '不是目录（文件不会被「打开」，只会被执行），已拒绝：' + target };
    }
    try {
      await shell.openPath(target);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: String(err && err.message) };
    }
  });

  /**
   * 启动时清一次回收站里的过期记录（超过 30 天）。
   *
   * 为什么放这里而不是 main.js：
   *   main.js 是装配层，业务逻辑一律留在域模块里。
   *   registerIpc() 在 store.init() 之后调用，这时库一定已经打开。
   * 清理失败不影响启动，只打日志。
   */
  try {
    const swept = store.purgeExpired(store.TRASH_RETENTION_DAYS);
    if (swept && swept.removed) {
      console.log(`[trash] 启动清理：${swept.removed} 条超过 ${swept.days} 天的记录已彻底删除`);
    }
  } catch (err) {
    console.error('[trash] 启动清理失败', err);
  }
}

/**
 * 导出 register 之外，还把 D9 的三个小工具导出（唯一事实源在这里）：
 *   encodeIpcError / toIpcError / ipcWrap / fail
 * 为什么放这里：本文件是数据域的 IPC 边界，也是 D9 点名要修的那一处；
 * 其它域（ipc-app.js）直接 require 这三样，避免「一份约定两个副本」
 * ——那正是评审报告 C 类问题（同一件事两处实现）的再来一次。
 */
module.exports = { register, ipcWrap, fail, toIpcError, encodeIpcError, IMPORT_MAX_BYTES, jsonErrorPosition };