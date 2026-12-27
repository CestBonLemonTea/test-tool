'use strict';
/**
 * ipc-settings.js —— 设置 / 皮肤（背景图）域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * 皮肤的图片文件存在 {数据目录}/skin/ 下，设置里只存文件名。
 */
const sharedHelpers = require('../shared-helpers');
const workspaceDerive = require('../workspace-derive');
const settingsSchema = require('../../shared/settings-schema');

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const {
    handle,
    dialog,
    fs,
    path,
    store,
    app,
    getWindow,
    getSettings,
    saveSettings,
    publicSettings,
    assertUnlocked,
    resolveDataDir
  } = deps;

  /** 皮肤目录 */
  const skinDir = () => path.join(resolveDataDir(), 'skin');

  handle('settings:get', async () => publicSettings());

  handle('settings:set', async (e, patch) => {
    const settings = getSettings();
    /**
     * 白名单：**从 shared/settings-schema.js 派生**（v0.95.0 收口）。
     *
     * 原来这里是一个 29 个键的手写数组（currentSiteId / tipDurationSeconds /
     * tipShowBar / weatherFxDensity … 每加一个设置就得来补一行，漏了 = 设置页
     * 拖了没反应，而且不报错）。现在「能通过 settings:set 写库的键」只在
     * schema 的 SETTINGS 表里标一次（writable !== false）。
     *
     * pin 和 trayHintShown 故意**不在**这个清单里：
     *   · pin          —— 只能走 pin:set 通道（旧 PIN 校验 + 试错节流），
     *                     从 settings:set 直接写等于绕过整套 PIN 保护；
     *   · trayHintShown —— 「提示过一次」的纯内部标记，界面不该改。
     * 两者的键集由 scripts/selfcheck.cjs 的 checkSettingsWiring() 交叉校验。
     */
    const allowed = settingsSchema.ALLOWED_KEYS;

    /**
     * 四个「会被真的执行」的路径单独过一遍（v0.74.7 的 High）。
     *
     * 原来这一组和白名单里其它键一样，传什么就写什么 ——
     * 渲染进程（或一份被改过的备份）写个 cmd.exe 进去，下次「启动 JMeter / 跑 Maven」
     * 就是我们在替它执行。现在不合规的**整键拒绝、不写入**，
     * 并把原因放进回执的 rejected 里（界面能照着提示「哪一项、为什么」）。
     *
     * 注意这里不是「必须来自 pickFile」：EnvCard 的 mvn 那个框是手输的，
     * 用户填的合法路径照样要能存。判的是「存在 + 名字像它该有的样子」。
     */
    const execKeys = Object.keys(sharedHelpers.EXEC_SETTING_RULES);
    const rejected = [];
    for (const key of execKeys) {
      if (!patch || patch[key] === undefined) continue;
      /*
       * checkExecSetting 的 @returns 本身是写对的判别联合
       * （`{ok:true,value} | {ok:false,code,message}`），但 shared-helpers.js 自身
       * 还有一批 checkJs 错误没清（不归本批次），导出类型在消费端被拓宽成两边都带 ok 的联合，
       * 于是 `if (!res.ok)` 收窄不出 code / message（布尔字面量判别在这种 strict:false 配置下失效）。
       * 下面按「成功带 value、失败带 code+message」的单一形状收口，
       * 与上游 JSDoc 语义一致；上游修好后可以撤掉。
       */
      /** @type {{ok: boolean, value?: string, code?: string, message?: string}} */
      const res = sharedHelpers.checkExecSetting(key, patch[key]);
      if (!res.ok) {
        rejected.push({ key, code: res.code, message: res.message });
        continue;
      }
      // 存校验通过（trim 过）的值；空串 = 回自动探测，也是合法值
      settings[key] = res.value;
    }

    /**
     * v1.19.2：目录类设置也过一道「可信根」校验。
     *
     * 原来只校验上面 4 个会被执行的路径；workspaceDir / casesDir 等 8 个目录键
     * 传什么写什么，写进去就会被当成平台信任的读写根，工作区变化时还会立刻
     * 派生并建子目录（settings:set 的 patch 不是 file/dir 形参，ipc-guard 总表
     * 管不到）。这里复用扫描根同一套口径：盘符根、Windows/Program Files/
     * ProgramData 及指向它们的目录联接一律整键拒绝，不进 settings、也不触发
     * 工作区派生。空串仍然放行（= 清空，走自动推导 / 回到未配置）。
     */
    const rejectedDirKeys = new Set();
    for (const key of sharedHelpers.DIR_SETTING_KEYS) {
      if (!patch || patch[key] === undefined) continue;
      const raw = patch[key];
      const text = raw === null ? '' : String(raw).trim();
      if (!text) continue;
      if (sharedHelpers.isForbiddenScanRoot(text)) {
        rejected.push({
          key,
          code: 'FORBIDDEN_DIR',
          message: '这个目录不能作为工作区或数据目录：' + text + '（盘符根、Windows、Program Files 等系统目录不行）'
        });
        rejectedDirKeys.add(key);
      }
    }

    /**
     * 其余白名单键：**写入前**过一遍 schema 的归一（v0.99.0）。
     *
     * 为什么改到这里（改造前是「写库存原值、读出来再归一」）：
     *   读取侧归一只保证「界面看到的是干净的」，库里的脏值会一直躺着 ——
     *   手改过 data.db、或导入别人的备份之后，脏值就是永久的，
     *   而且排查时从库里看到的值和实际生效的值对不上（最费时间的那种不一致）。
     *   现在落库的值本身就是规范值，「库里的」「生效的」「界面显示的」三份终于是一份。
     *
     * **为什么不绕过 exec 校验（顺序是安全性的一部分）**：
     *   上面那 4 个「会被真的执行」的路径键（jmeterPath / pythonPath / mvnPath / javaHome）
     *   已经在 checkExecSetting 里验过存在性 / 是不是文件 / 文件名对不对，这里**整键跳过**，
     *   一个字节都不再碰。归一绝不能排在它前面 —— schema 对这四个键的归一就是 orStr('')，
     *   传个非法路径进来会被洗成空串（=「不指定，走自动探测」），
     *   等于把「你填的路径不对」悄悄变成「你没填」，校验形同虚设。
     *   也绝不能排在它后面：校验通过的值已经被 trim 过，再归一没有收益，只有风险。
     *
     * **只归一白名单里的键**：normalizeAll 只认 SETTINGS 里登记过的键，而且这里的入参
     *   只从 ALLOWED_KEYS 里挑，所以 patch 里塞 pin / trayHintShown 也进不来
     *   （这两个键分别走 pin:set 通道和纯内部标记，见 schema 里的 writable:false）。
     *
     * **jmeterHideConsole 刻意不走通用归一**：通用归一 notFalse 会把字符串 'false' 判成「开」，
     * 而这里要的是「明确的 false（含 'false'）才算关」（见下面的专门一段）。
     * backupKeep 走通用归一没问题（schema 只补 undefined、不夹数），真正的 1..100 收口
     * 仍然只在下一条的 store.setBackupKeep() 里 —— 收口点只有一处。
     */
    const plain = {};
    for (const key of allowed) {
      if (execKeys.indexOf(key) >= 0) continue;
      if (rejectedDirKeys.has(key)) continue;
      if (key === 'jmeterHideConsole') continue;
      if (!patch || patch[key] === undefined) continue;
      plain[key] = patch[key];
    }
    const normalized = settingsSchema.normalizeAll(plain);
    for (const key of Object.keys(normalized)) {
      const next = normalized[key];
      /**
       * 值真的被改了才记一行。
       *
       * 为什么留痕而不是静默：归一里有一类是「明显非法值 → 默认值」
       * （closeAction: 'nonsense' → 'tray'、weatherFx: 'tornado' → 'none'）。
       * 这些键都不参与执行、默认值也都落在安全侧，洗掉不会掩盖操作错误
       * （界面上本来就是控件选出来的，非法值只可能来自被改过的库或坏备份）；
       * 但事后要能回答「我库里明明写的是 X，怎么变成 Y 了」—— 就靠这一行。
       */
      if (next !== plain[key]) {
        console.warn(
          '[settings] ' + key + ' 的写入值 ' + JSON.stringify(String(plain[key]).slice(0, 80)) +
            ' 不合规，已按 schema 归一为 ' + JSON.stringify(String(next).slice(0, 80))
        );
      }
      settings[key] = next;
    }

    /**
     * 「启动 JMeter 不弹控制台」收成真布尔。
     *
     * 为什么单独收：这个键决定的是一条要执行的命令行（用 jmeterw.cmd 还是 jmeter.bat），
     * 而 settings 会从备份/导入的 .db 里重读 —— 那里存的可能是 "false" 这种字符串，
     * 字符串恒真，等于「用户明确关了却还在用 jmeterw」。
     */
    if (patch && patch.jmeterHideConsole !== undefined) {
      settings.jmeterHideConsole = patch.jmeterHideConsole !== false && patch.jmeterHideConsole !== 'false';
    }

    /**
     * 备份保留份数：收成 1..100 的整数并**立刻生效**。
     *
     * 为什么要在这里落一次，而不是只在启动时读：
     *   数据层的 pruneBackups() 读的是 store 里的模块级变量，jmx 写回读的是
     *   getSettings().backupKeep —— 用户刚改完就点「立即备份」或写回 jmx，
     *   必须用新值，不能等下一次启动。
     * 顺便把规范化后的值写回 settings，界面上显示的就是真正生效的数。
     */
    if (patch && patch.backupKeep !== undefined) {
      settings.backupKeep = store.setBackupKeep(settings.backupKeep);
    }

    /**
     * 每日自动备份开关：立刻作用到数据层。重新打开时马上补当天这一份，
     * 不用等下一个小时巡检；关着时手动「立即备份」与 jmx 写回前的备份仍照常。
     */
    if (patch && patch.autoBackup !== undefined) {
      settings.autoBackup = store.setAutoBackup(settings.autoBackup);
      if (settings.autoBackup) store.dailyBackupTick();
    }

    /**
     * 工作区变了 → 立刻重新推导 7 个子目录，并把缺的目录建出来。
     *
     * 为什么必须在这里做：
     *   老实现的推导只在 main.js 的 loadSettings() 里，也就是**启动时跑一次**。
     *   用户在设置页改了工作区，settings:set 存完就返回了，子目录一个都没重算，
     *   界面上还是旧值 —— 用户看到的就是「设置了工作区，子目录纹丝不动」。
     *
     * 推导结果会写回 settings 并 saveSettings()：
     *   publicSettings() 要给前端显示 casesDir / notesDir ……，不写回 UI 就是空的。
     * 但「写回」和「用户配置」是两回事，靠 settings.derivedDirs 这本账区分：
     *   账上的值可以随工作区重算，用户显式填的路径一个字都不动（详见 workspace-derive.js）。
     *
     * 建目录失败（比如把工作区挂在只读盘）只记录在 dirSync.failed 里，不阻塞保存。
     */
    let dirSync = null;
    let dirPatch = patch;
    if (rejectedDirKeys.size) {
      dirPatch = { ...(patch || {}) };
      for (const key of rejectedDirKeys) delete dirPatch[key];
    }
    if (workspaceDerive.needsWorkspaceSync(dirPatch)) {
      dirSync = workspaceDerive.applyWorkspaceChange(settings, dirPatch, {
        defaultBase: workspaceDerive.defaultWorkspaceDir(app)
      });
    }

    saveSettings();
    const out = publicSettings();
    // 只有这次真的动了工作区才带 dirSync，前端据此决定 toast 文案
    if (dirSync) out.dirSync = dirSync;
    /**
     * 有键被拒时带回 [{key, code, message}]：
     * 连 message 一起回，界面不用自己拼「哪一项为什么没存上」。
     */
    if (rejected.length) out.rejected = rejected;
    return out;
  });

  /** 选背景图（复制到皮肤目录） */
  handle('skin:pickImage', async () => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: '选择背景图',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };

    const src = picked.filePaths[0];
    try {
      const st = fs.statSync(src);
      if (st.size > 20 * 1024 * 1024) {
        return { ok: false, message: '图片超过 20MB，请压缩后再选' };
      }
      const dir = skinDir();
      fs.mkdirSync(dir, { recursive: true });
      // 用固定文件名（覆盖旧的），保留扩展名
      const ext = path.extname(src).toLowerCase() || '.png';
      const name = 'bg' + ext;
      const dest = path.join(dir, name);
      // 删掉旧的（可能是别的扩展名）
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith('bg.')) fs.rmSync(path.join(dir, f), { force: true });
      }
      fs.copyFileSync(src, dest);
      const settings = getSettings();
      settings.bgImage = name;
      store.setMeta('settings', settings);
      store.persist();
      return { ok: true, name, url: 'tt-skin://' + name };
    } catch (err) {
      return { ok: false, message: '复制图片失败：' + (err && err.message) };
    }
  });

  /** 清除背景图 */
  handle('skin:clearImage', async () => {
    assertUnlocked();
    try {
      const dir = skinDir();
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (f.startsWith('bg.')) fs.rmSync(path.join(dir, f), { force: true });
        }
      }
      const settings = getSettings();
      settings.bgImage = '';
      store.setMeta('settings', settings);
      store.persist();
      return { ok: true };
    } catch (err) {
      return { ok: false, message: String(err && err.message) };
    }
  });

  /** 读背景图（返回 data URL，给前端用） */
  handle('skin:getImage', async () => {
    assertUnlocked();
    const settings = getSettings();
    if (!settings.bgImage) return { ok: true, url: '' };
    /**
     * **路径穿越点**（v0.43.0 修补，High）：
     * 老实现直接把 bgImage 拼到皮肤目录后面（path.join(skinDir(), bgImage)）—— bgImage 来自渲染进程
     * （settings:set 的 allowed 白名单里就有它），传
     * `..\..\..\Users\x\.ssh\id_rsa` 就能把私钥读成 base64 回给前端。
     * 现在只接受 `bg.<图片扩展名>`：basename + 扩展名白名单，其余当没有背景图。
     */
    const safeName = sharedHelpers.safeSkinFileName(settings.bgImage);
    if (!safeName) return { ok: true, url: '', rejected: true };
    try {
      const full = path.join(skinDir(), safeName);
      if (!fs.existsSync(full)) return { ok: true, url: '' };
      const buf = fs.readFileSync(full);
      const ext = path.extname(full).toLowerCase().replace('.', '');
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ext === 'bmp' ? 'image/bmp' : 'image/png';
      return { ok: true, url: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (err) {
      return { ok: false, url: '', message: String(err && err.message) };
    }
  });
}

module.exports = { register };
