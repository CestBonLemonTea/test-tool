'use strict';
/**
 * ipc-jmx.js —— JMeter 脚本（jmx）生成 / 索引 / 启动域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * JMeter 探测与启动逻辑在 shared-helpers.js（app / jtl 域也要用）。
 */
const jmxIndex = require('../jmx');
const { pickPaths } = require('./dialog-pick');
const jmxgen = require('../../shared/jmxgen');
// CSV 路径规划（纯字符串，和渲染进程共用同一份判断）
const jmxCsv = require('../../shared/jmxCsv');
const jmxWriteback = require('../jmx-writeback');
const { createRunner } = require('../jmeter-run');
const { acceptScanRoot } = require('../shared-helpers');

/**
 * CSV 落盘计划（shared/jmxCsv.js 的 planCsvPath 返回形状）。
 *
 * 在这里复述一遍而不是 import：planCsvPath 的 `@returns` 是**单一对象类型 + kind 四值联合**，
 * 没有写成判别联合，所以 `kind === 'copy'` 收窄不出 copyFrom / copyTo；
 * 加上本文件的兜底分支 `{kind:'none'}` 还会并进另一个类型。
 * 用这个 typedef 在本地收口，字段全是可选的 —— 与上游 JSDoc 完全一致。
 *
 * @typedef {object} CsvPlan
 * @property {'none'|'relative'|'same-dir'|'copy'} kind 怎么把 CSV 交给 jmx
 * @property {string} [fileName] 写进 jmx 的文件名
 * @property {string} [copyFrom] kind=copy 时的源绝对路径
 * @property {string} [copyTo] kind=copy 时的目标绝对路径
 * @property {string} [warning] 非致命提示
 */

/**
 * jmx 扫描结果。
 *
 * 字段与 electron/jmx.js 的 scanJmxAsync `@returns` 逐个对齐，
 * **只多一个 `jmeter`** —— 那是本域扫完立刻挂上去的（检测到的 jmeter.bat 路径 / 版本），
 * 上游 JSDoc 没写它，但渲染层一直在读，所以这里补上。
 *
 * @typedef {object} JmxScanResult
 * @property {string} root
 * @property {object[]} files
 * @property {number} totalFiles
 * @property {object[]} errors
 * @property {string} jmeterVersion
 * @property {string} [error]
 * @property {{path: string, version: string, found: boolean}} [jmeter]
 */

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
    store,
    fs,
    path,
    getWindow,
    getSettings,
    saveSettings,
    assertUnlocked,
    assertPathIn,
    rememberPicked,
    detectJmeter,
    jmeterVersionOf,
    launchJmeter
  } = deps;

  /* ==================== JMeter 脚本生成 ==================== *
   * 从接口记录生成标准 .jmx，JMeter GUI 能直接打开。
   * ------------------------------------------------------ */

  /**
   * 写一个 jmx 文件（同名覆盖前先留 .bak）。
   *
   * M1（2026-11-29 评审）：**覆盖前必须先问**，而且覆盖时先写
   * `xxx.jmx.bak`（同目录、覆盖上一份 bak）。
   * 为什么这么严：这个文件用户会用 JMeter GUI 手改（改线程数、加断言），
   * 而「保存到文件」很可能被再点一次 —— 以前 writeFileSync 会无声地把他改的抹掉。
   *
   * @returns {{ok:true,file:string,filename:string,backup:string}|{ok:false,code:string,message:string}}
   */
  function writeJmxFile(dir, filename, xml) {
    const targetFile = path.join(dir, filename);
    try {
      fs.mkdirSync(dir, { recursive: true });
      let backup = '';
      if (fs.existsSync(targetFile)) {
        // copyFileSync 保留原始字节（比 readFile+writeFile 更不容易出错），
        // 目标已存在时默认覆盖 —— 「只留上一份 bak」正是要求的行为
        backup = targetFile + '.bak';
        fs.copyFileSync(targetFile, backup);
      }
      fs.writeFileSync(targetFile, xml, 'utf8');
      return { ok: true, file: targetFile, filename, backup };
    } catch (err) {
      return { ok: false, code: 'WRITE_FAILED', message: '写文件失败：' + (err && err.message) };
    }
  }

  /**
   * 同名文件的「覆盖 / 另存为 / 取消」确认。
   *
   * 语义和 ipc-codegen.js 的 codegen:save 完全一致（按钮顺序、默认项、取消项都相同），
   * 只是**主进程不一定要弹框**：渲染层能自己弹对话框，所以默认行为是
   * 「回一个需要确认的结果」，由渲染层决定怎么问用户。
   *
   * 渲染层接线契约（另一个子代理负责界面）：
   *   1. 调 jmxgen:save（不带 confirmOverwrite）→ 若同名文件已存在，返回
   *      { ok:false, code:'EXISTS', needConfirm:true, file, filename, message }
   *   2. 用户选「覆盖」   → 带上 confirmOverwrite:true 再调一次（主进程写 .bak 后覆盖）
   *      用户选「另存为」 → 带上新的 dir 再调一次（等同新建）
   *      用户选「取消」   → 什么都不做（原文件字节不变，不需要再调）
   *   3. 老渲染层 / 自动化（不会弹框的）可以传 askOverwriteDialog:true，
   *      主进程用原生三选弹框代问，行为与 codegen:save 一致。
   *
   * @returns {Promise<{action:'write',dir:string}|{action:'stop',result:object}>}
   */
  async function resolveOverwrite(payload, dir, filename) {
    const full = path.join(dir, filename);

    // 渲染层已确认「覆盖」
    if (payload.confirmOverwrite === true) return { action: 'write', dir };

    // 主进程代问（老渲染层 / 自动化）
    if (payload.askOverwriteDialog === true && dialog && typeof dialog.showMessageBox === 'function') {
      const answer = await dialog.showMessageBox(getWindow(), {
        type: 'warning',
        title: '文件已存在',
        message: '这个目录里已经有 ' + filename + ' 了',
        detail: full + '\n\n覆盖会丢掉你对这个文件做过的修改（比如用 JMeter GUI 改过线程数、加过断言）。\n会先把它备份成 ' + filename + '.bak。',
        buttons: ['覆盖', '另存到别的目录', '取消'],
        defaultId: 1,
        cancelId: 2,
        noLink: true
      });
      if (answer.response === 2) return { action: 'stop', result: { ok: false, canceled: true } };
      if (answer.response === 1) {
        const picked = await dialog.showOpenDialog(getWindow(), {
          title: '另存为：选择目录',
          properties: ['openDirectory']
        });
        if (picked.canceled || !picked.filePaths.length) return { action: 'stop', result: { ok: false, canceled: true } };
        const otherDir = picked.filePaths[0];
        // 用户明确选过的目录 → 本会话可信根
        rememberPicked(otherDir);
        return { action: 'write', dir: otherDir };
      }
      return { action: 'write', dir }; // response === 0：覆盖
    }

    // 默认：把「要不要覆盖」交回渲染层，主进程不替用户做决定
    return {
      action: 'stop',
      result: {
        ok: false,
        code: 'EXISTS',
        needConfirm: true,
        file: full,
        filename,
        message:
          '目录里已经有 ' + filename + ' 了，需要你确认：覆盖（会先备份成 ' + filename + '.bak）／另存到别的目录／取消'
      }
    };
  }

  /**
   * 生成 jmx（预览，不写文件）。
   *
   * payload:
   *   apiIds   接口记录 id 数组
   *   name     测试计划名
   *   threads  线程数 / rampUp / loops / duration / rtLimit
   *   domain / port  默认域名端口（空 = 从第一个接口取）
   *   onError  出错策略
   */
  handle('jmxgen:preview', async (e, payload = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const ids = Array.isArray(payload.apiIds) ? payload.apiIds : [];
    if (!ids.length) return { ok: false, message: '至少选一个接口' };

    const apis = [];
    for (const id of ids) {
      const rec = store.get(String(id));
      if (rec) apis.push({ id: rec.id, data: rec.data });
    }
    if (!apis.length) return { ok: false, message: '选中的接口都不存在' };

    // JMeter 版本从设置里的 jmeterPath 读（避免打开时弹「版本不一致」）
    const jmeterVersion = settings.jmeterPath ? jmeterVersionOf(settings.jmeterPath) : '';

    const gen = jmxgen.generateJmx({
      apis,
      name: payload.name,
      threads: payload.threads,
      rampUp: payload.rampUp,
      loops: payload.loops,
      duration: payload.duration,
      rtLimit: payload.rtLimit,
      domain: payload.domain,
      port: payload.port,
      onError: payload.onError,
      csv: payload.csv,
      // 集合点（同步定时器）：凑满多少人一起放行
      syncTimer: payload.syncTimer,
      /**
       * 预览也要传 csvDir：否则预览里 CSV 显示绝对路径、保存后变成文件名，
       * 「预览和保存不一致」正是这类工具最容易骗人的地方。
       * 优先用调用方指定的目录，其次用上次保存过的目录（就是保存时 dialog 的默认值）。
       */
      csvDir: String(payload.dir || '').trim() || settings.jmxDir || '',
      // 附加 JSR223 代码（脚本生成页的「附加代码」/ 脚本模板带过来的断言、前置、后置）
      extraElements: payload.extraElements,
      // 附加原生元件（JSON 提取器 / JSON 断言 / 状态码断言 / 响应体断言 / RT 断言）
      nativeElements: payload.nativeElements,
      jmeterVersion
    });
    return Object.assign({}, gen, { jmeterVersion: jmeterVersion || '5.6.3' });
  });

  /** 生成 jmx 并保存 */
  handle('jmxgen:save', async (e, payload = {}) => {
    assertUnlocked();
    const settings = getSettings();
    /**
     * 入参守卫（v0.50.0）：dir 是「往哪写」的入参，不校验就等于
     * 「渲染进程指定目录 → 主进程写文件」。
     * 放在生成之前：越界入参不该先跑一遍生成逻辑。
     * 不传 dir 时走 dialog（用户明确选的目录，记进会话白名单）。
     */
    const wantDir = String(payload.dir || '').trim();
    if (wantDir) {
      const bad = assertPathIn(wantDir);
      if (bad) return bad;
    }
    const ids = Array.isArray(payload.apiIds) ? payload.apiIds : [];
    if (!ids.length) return { ok: false, message: '至少选一个接口' };

    const apis = [];
    for (const id of ids) {
      const rec = store.get(String(id));
      if (rec) apis.push({ id: rec.id, data: rec.data });
    }
    if (!apis.length) return { ok: false, message: '选中的接口都不存在' };

    const jmeterVersion = settings.jmeterPath ? jmeterVersionOf(settings.jmeterPath) : '';

    /**
     * 先定目录、再生成（v0.76.3）。
     *
     * 以前是「先生成、后选目录」，结果 CSV 的绝对路径被原样写进 jmx ——
     * JMeter 的 <filename> 是按 .jmx 所在目录解析的，换台机器立刻
     * FileNotFoundException，而 GUI 里脚本看着完全正常。
     * 要让 CSV 写成相对文件名，生成时就必须知道 jmx 落到哪个目录。
     */
    let dir = wantDir;
    if (!dir) {
      const picked = await dialog.showOpenDialog(getWindow(), {
        title: '选择保存目录',
        defaultPath: settings.jmxDir || '',
        properties: ['openDirectory']
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
      dir = picked.filePaths[0];
      // 用户明确选过的目录 → 本会话可信根（下次保存会自动落在这里）
      rememberPicked(dir);
    }

    const gen = jmxgen.generateJmx({
      apis,
      name: payload.name,
      threads: payload.threads,
      rampUp: payload.rampUp,
      loops: payload.loops,
      duration: payload.duration,
      rtLimit: payload.rtLimit,
      domain: payload.domain,
      port: payload.port,
      onError: payload.onError,
      csv: payload.csv,
      syncTimer: payload.syncTimer,
      csvDir: dir,
      // 保存走的是同一套生成逻辑，附加代码必须一起带上，否则「预览有、保存丢」
      extraElements: payload.extraElements,
      // 原生元件同理：预览里看到 JSON 提取器，保存后 jmx 里也必须有
      nativeElements: payload.nativeElements,
      jmeterVersion
    });
    if (!gen.ok) return gen;

    /**
     * M1：同名文件已存在 → 先问（覆盖 / 另存为 / 取消），**绝不静默覆盖**。
     * 契约见 resolveOverwrite 的注释（渲染层怎么接线写在那儿）。
     */
    let targetDir = dir;
    const full = path.join(dir, gen.filename);
    if (fs.existsSync(full)) {
      const decided = await resolveOverwrite(payload, dir, gen.filename);
      if (decided.action === 'stop') return decided.result;
      targetDir = decided.dir;
    }

    /**
     * CSV 必须和脚本待在同一目录（JMeter 按 .jmx 所在目录找它）。
     * 用 copy 不用 move：CSV 是用户的资产，「只读优先」不能因为我们生成脚本
     * 就把它从原处搬走。复制失败就不写 jmx —— 写一份找不到 CSV 的脚本
     * 比直接失败更坑（跑起来才报错，还得回头查）。
     */
    const csvName = payload.csv && String(payload.csv.fileName || '').trim();
    /*
     * 这里的类型要单独说一句：planCsvPath 返回的是**一个**对象类型，
     * `kind` 是四值联合，而不是判别联合（没有「kind:'copy' 才带 copyFrom」这层）。
     * 于是 `csvPlan.kind === 'copy'` 收窄不到 copyFrom / copyTo。
     * 兜底分支 `{ kind: 'none' }` 又会被并成另一个类型。
     * 用 CsvPlan 在本地把两边的并集收口，语义不变（下面照样按 kind 判）。
     */
    /** @type {CsvPlan} */
    const csvPlan = csvName ? jmxCsv.planCsvPath(csvName, targetDir) : { kind: 'none' };
    if (csvPlan.kind === 'copy') {
      if (!fs.existsSync(csvPlan.copyFrom)) {
        return { ok: false, code: 'CSV_MISSING', message: 'CSV 找不到：' + csvPlan.copyFrom };
      }
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(csvPlan.copyFrom, csvPlan.copyTo);
      } catch (err) {
        return { ok: false, code: 'CSV_COPY_FAILED', message: 'CSV 复制到脚本目录失败：' + (err && err.message) };
      }
    }

    const written = writeJmxFile(targetDir, gen.filename, gen.xml);
    if (!written.ok) return written;
    return Object.assign(written, {
      warnings: gen.warnings || [],
      csvCopiedTo: csvPlan.kind === 'copy' ? csvPlan.copyTo : ''
    });
  });

  // ---- JMeter jmx 索引（只读，文件为准） ----
  handle('jmx:scan', async (e, { root } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const dir = (root && String(root).trim()) || settings.jmxDir;
    // 扫描根守卫 + 记进会话白名单（v0.50.0 的 P0 修复，见 ipc-knowledge.js kb:scan）
    const badSeed = acceptScanRoot(dir);
    if (badSeed) return badSeed;
    const bat = detectJmeter();
    const version = bat ? jmeterVersionOf(bat) : '';
    /**
     * F10：走异步扫描（fs.promises + 解析缓存）。
     * 以前这里是 scanJmx 全同步跑（readdirSync + statSync + readFileSync 每个文件），
     * 目录大一点就把主进程钉住几百毫秒 —— 主进程一停，所有 IPC 和窗口一起停。
     * 返回结构和同步版逐字段一致，渲染层不用改。
     */
    /*
     * scanJmxAsync 的 @returns 里没有 `jmeter` 字段，但本域紧接着就要把它挂上去
     * （渲染层靠它显示「检测到的 JMeter 路径/版本」）。上游 electron/jmx.js 不归本批次改，
     * 所以在这里把返回值标成 JmxScanResult —— 与上游字段逐个对齐，只多一个可选 jmeter。
     */
    /** @type {JmxScanResult} */
    const res = await jmxIndex.scanJmxAsync(dir, { jmeterVersion: version });
    res.jmeter = { path: bat, version, found: !!bat };
    return res;
  });

  /**
   * jmx 只读详情（L1）。
   *
   * 入参：{ file } —— 绝对路径，或相对「设置 → 目录配置 → 压测脚本」jmxDir 的路径。
   * 出参：{ ok:true, file, size, modifiedAt, testPlan, threadGroups, samplers,
   *         configs, variables, assertionCount, summary,
   *         editable: { stamp, groups:[{index,name,numThreads,rampUp,loops}],
   *                     assertions:[{index,name,testField,value}] } }
   *
   * 为什么单独开通道而不是复用 jmx:scan：
   *   scan 是整个目录的索引（健康检查、列表），detail 是单文件深读，
   *   打开一行才解析一次，几千个 jmx 的目录也不会因为点详情变慢。
   * 只读：readDetail 全程不写盘（有测试守着 mtime / 内容不变）。
   * `editable` 只是「哪些字段可以改 + 乐观锁 stamp」，不含字节位置，也不写盘。
   */
  handle('jmx:detail', async (e, { file } = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const input = String(file == null ? '' : file).trim();
    if (!input) return { ok: false, code: 'BAD_PATH', message: '缺少文件路径' };

    // 相对路径按 jmxDir 拼（详情页传的是 scan 出来的 fullPath，一般是绝对路径）
    const jmxDir = String(settings.jmxDir || '').trim();
    const target = path.isAbsolute(input) ? input : jmxDir ? path.join(jmxDir, input) : '';
    if (!target) {
      return { ok: false, code: 'NO_JMX_DIR', message: '还没配置 jmx 目录，没法解析相对路径' };
    }
    // 路径白名单：和 jmx:openFile / jmx:openGui 同一套守卫，越界直接拒绝
    const bad = assertPathIn(target);
    if (bad) return bad;

    return jmxIndex.readDetail(target);
  });

  /**
   * jmx 局部编辑写回（L2）—— 本平台第一个往用户资产里写的通道。
   *
   * 入参：{ file, stamp, edits:[{ kind:'thread'|'assertion', index, field, value, name? }] }
   * 出参成功：{ ok:true, file, backup, changes:[{kind,index,field,from,to}], editable }
   * 出参失败：{ ok:false, code, message }
   *
   * 四道闸都在 electron/jmx-writeback.js 里：
   *   闸1 只有那个模块写盘；闸2 显式字段白名单；闸3 sidecar 备份 + tmp/fsync/rename；
   *   闸4 scripts/test-jmx-writeback.cjs。本 handler 只做三件事：
   *   解锁校验、路径白名单、把参数转交给 writeback —— **这里不碰 fs**。
   *
   * 为什么错误用返回值而不是抛异常：
   *   Electron 的 handler 抛错会被包成 "Error invoking remote method"，
   *   界面拿不到 code，也就没法区分「越界 / 过期 / 不可编辑 / 值不合法」。
   */
  handle('jmx:writeback', async (e, payload = {}) => {
    assertUnlocked();
    const settings = getSettings();
    const input = String((payload && payload.file) || '').trim();
    if (!input) return { ok: false, code: 'BAD_PATH', message: '缺少文件路径' };

    const jmxDir = String(settings.jmxDir || '').trim();
    const target = path.isAbsolute(input) ? input : jmxDir ? path.join(jmxDir, input) : '';
    if (!target) {
      return { ok: false, code: 'BAD_PATH', message: '还没配置 jmx 目录，没法定位相对路径' };
    }
    // 和 jmx:detail / jmx:openFile 同一套路径白名单：越界直接拒绝
    const bad = assertPathIn(target);
    if (bad) return bad;

    /**
     * 备份保留份数跟着设置项走（backupKeep，默认 10）：
     * 和 backups/ 下的每日备份共用同一个数，改一处全局生效。
     */
    return jmxWriteback.writeback(target, payload && payload.stamp, payload && payload.edits, {
      keepBackups: settings.backupKeep
    });
  });

  handle('jmx:openFile', async (e, { file }) => {
    assertUnlocked();
    if (!file) return { ok: false, message: '缺少文件路径' };
    const bad = assertPathIn(String(file));
    if (bad) return bad;
    const err = await shell.openPath(String(file));
    return { ok: !err, message: err || '' };
  });

  handle('jmx:reveal', async (e, { file }) => {
    assertUnlocked();
    if (!file) return { ok: false };
    // showItemInFolder 要的是「文件」，传目录会打开它的父目录。
    // 这里传进来的可能是目录（打开目录按钮）也可能是文件（定位脚本），分开处理。
    const target = String(file);
    const bad = assertPathIn(target);
    if (bad) return bad;
    if (!fs.existsSync(target)) return { ok: false, message: '路径不存在：' + target };
    const isDir = fs.statSync(target).isDirectory();
    if (isDir) {
      const err = await shell.openPath(target);
      return { ok: !err, message: err || '', dir: target };
    }
    shell.showItemInFolder(target);
    return { ok: true, dir: path.dirname(target) };
  });

  /** 不带 jmx 直接启动 JMeter GUI（空工作台，用户自己 Open） */
  handle('jmx:launch', async () => {
    assertUnlocked();
    // M6：deps.launchJmeter 是**异步版**（main.js 注入 shared-helpers.launchJmeterAsync）——
    // 它等到子进程真的建起来才回 ok，spawn 的 ENOENT/EACCES 会被判成失败而不是成功。
    return await launchJmeter('');
  });

  /** 用 JMeter GUI 打开某个 jmx（想法 1：一键启动并加载） */
  handle('jmx:openGui', async (e, { file }) => {
    assertUnlocked();
    if (!file) return { ok: false, code: 'NO_FILE', message: '缺少脚本路径' };
    // 入参守卫：脚本必须在白名单目录内（launchJmeter 内部还会再校验一次路径字符）
    const bad = assertPathIn(String(file));
    if (bad) return bad;
    return await launchJmeter(String(file));
  });

  handle('jmx:pickDir', async () => {
    assertUnlocked();
    const settings = getSettings();
    const result = await dialog.showOpenDialog(getWindow(), {
      title: '选择 jmx 目录',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    settings.jmxDir = result.filePaths[0];
    saveSettings();
    rememberPicked(settings.jmxDir);
    return { ok: true, dir: settings.jmxDir };
  });

  handle('jmx:pickJmeter', async () => {
    assertUnlocked();
    const settings = getSettings();
    // v0.92.3：对话框调用收口到 dialog-pick（副作用仍在本通道）
    const picked = await pickPaths(deps, {
      title: '选择 jmeter.bat',
      kind: 'file',
      filters: [{ name: 'JMeter 启动脚本', extensions: ['bat', 'cmd', 'sh'] }]
    });
    if (!picked.ok) return { ok: false };
    settings.jmeterPath = picked.paths[0];
    saveSettings();
    // jmeter.bat 可能在任意安装目录（不在白名单里），记一下会话根备查
    rememberPicked(settings.jmeterPath);
    return { ok: true, path: settings.jmeterPath, version: jmeterVersionOf(settings.jmeterPath) };
  });

  /* ============================================================
   * 命令行压测（`-n` 非 GUI）：在平台里点一下就把这份 jmx 跑起来
   *
   * 和上面那些「用 JMeter 界面打开脚本」的通道**不是一回事**：
   *   - 那些起 GUI，人手动点开始；
   *   - 这两个起 `jmeter.bat -n -t ...`，跑完自动解析报告。
   * 进程、输出、取消的实现在 electron/jmeter-run.js（形状对齐 runner:run）。
   *
   * 事件（主进程 → 渲染进程，都是 webContents.send）：
   *   jmx:run-output  { runId, stream:'stdout'|'stderr', text }
   *   jmx:run-phase   { runId, phase, message, progress?, samples?, bytes?, elapsedMs }
   *   jmx:run-exit    { runId, ok, code, canceled, timedOut, dir, report, samples, stderrTail, message, … }
   * ============================================================ */
  const jmxRun = createRunner({
    send: (channel, payload) => {
      // 渲染进程可能已经关窗/刷新：发不出去就当没发生，不能把主进程带崩
      const w = getWindow();
      if (!w) return;
      if (typeof w.isDestroyed === 'function' && w.isDestroyed()) return;
      if (w.webContents && typeof w.webContents.send === 'function') w.webContents.send(channel, payload);
    }
  });

  /**
   * 开始一次压测。
   * @param {{file?:string}} payload jmx 路径（必须在白名单目录里）
   * @returns {{ok:true, runId, dir, paths}|{ok:false, code, message}}
   */
  handle('jmx:run', async (e, { file } = {}) => {
    assertUnlocked();
    if (!file) return { ok: false, code: 'NO_FILE', message: '缺少脚本路径' };
    const bad = assertPathIn(String(file));
    if (bad) return bad;
    // 设置实时取：用户可能刚在设置页改了 jmeterPath/报告目录
    return jmxRun.start({ jmxFile: String(file), settings: getSettings() });
  });

  /**
   * 取消当前这次压测（杀进程树，连带 java）。
   * @param {{runId?:string}} payload 不传 = 取消当前正在跑的那次
   */
  handle('jmx:runCancel', async (e, { runId } = {}) => {
    assertUnlocked();
    return jmxRun.cancel(runId ? String(runId) : '');
  });
}

module.exports = { register };
