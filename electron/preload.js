'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * D9：把主进程抛过来的错误还原成「带 code 的 Error」。
 *
 * 为什么需要这一步：Electron 过 IPC 只序列化 Error.message，`err.code` 一定丢。
 * 主进程侧（electron/ipc/ipc-records.js 的 encodeIpcError）在 message 前面加了
 * `[CODE] ` 标记，这里把它剥掉、把 code 放回 Error 上 —— 渲染层于是能写
 *
 *     try { await api.saveRecord(x) } catch (e) { if (e.code === 'COLLECTION_MISMATCH') … }
 *
 * 而**不需要**去 match 中文文案。跨进程只有这一种传 code 的办法，别改回字符串判断。
 *
 * 注意：本文件在 sandbox:true 下运行，只能 require('electron')，
 * 所以这段解析必须自带（不能 require 主进程那边的 helper）。
 */
const IPC_ERR_RE = /^(?:Error invoking remote method '[^']*':\s*)?(?:Error:\s*)?\[([A-Z][A-Z0-9_]{2,})\]\s?([\s\S]*)$/;

function decodeIpcError(err) {
  const raw = String((err && err.message) || err || '');
  const m = IPC_ERR_RE.exec(raw);
  /**
   * 这个 Error 是要**跨越 IPC 边界回给渲染层**的统一形状：
   * 渲染层靠 `err.code` 判断是哪类失败（LOCKED / NO_SUCH_METHOD / …），
   * 而不是去 match 中文文案 —— 所以 code 必须挂上来。
   *
   * TS 的 Error 上没有 code，这里显式声明一次（不是靠 any 糊：
   * 仍然要求它是 Error，只是多一个可选的字符串字段）。
   *
   * @type {Error & {code?: string}}
   */
  const out = new Error(m ? m[2] || raw : raw);
  // 默认码：主进程没标记时也别让 code 是 undefined（界面好判断）
  out.code = m ? m[1] : (err && err.code) || 'IPC_FAILED';
  if (err && err.stack) out.stack = err.stack;
  return out;
}

/**
 * 统一的调用口。所有通道都走它，于是「失败一定 reject 一个带 code 的 Error」。
 * 预期的失败（比如路径越界）仍然走结果对象 `{ok:false,code,message}`，那是正常分支。
 */
/**
 * 统一的调用口 —— **全仓唯一的 IPC 通道就是 rpc:invoke**（v0.94.0 收敛）。
 *
 * 为什么这么改：原来每条能力一条通道（146 条），新增功能要同时改域模块、preload、
 * 渲染层三处。收成一条之后，`channel` 参数就是"方法名"，主进程按方法表分发，
 * 门禁/错误整形/计时都在路由器一处。下面那 146 个具名 API 一个都没动。
 *
 * 回滚：主进程带上 DSH_LEGACY_CHANNELS=1 时，老通道照样注册；
 * 但 preload 只走 rpc:invoke —— 这条路径永远可用，所以回滚只需要主进程那边。
 */
const invoke = (channel, payload) =>
  ipcRenderer.invoke('rpc:invoke', { method: channel, payload }).catch((err) => {
    throw decodeIpcError(err);
  });

contextBridge.exposeInMainWorld('api', {
  init: () => invoke('app:init'),
  lock: () => invoke('app:lock'),
  unlock: (pin) => invoke('app:unlock', { pin }),
  setPin: (oldPin, pin) => invoke('pin:set', { oldPin, pin }),
  clearPin: (pin) => invoke('pin:clear', { pin }),

  settings: () => invoke('settings:get'),
  saveSettings: (patch) => invoke('settings:set', patch),

  /**
   * D3 契约变更：records(...) 现在回 `{items, total, truncated}`，**不再是数组**。
   *   items      本次返回的记录（默认最多 5000 条）
   *   total      同过滤条件下的真实条数（不受 LIMIT 影响，页头要用它）
   *   truncated  items 是不是被截断了（true 时界面写「显示 5000 / 共 N 条」）
   * 为什么改：裸数组把「只给了 5000 条」和「一共 5000 条」说成同一件事，
   * 覆盖率分母、去重计数、页头条数全错。
   */
  records: (collection, opts) => invoke('records:list', Object.assign({ collection }, opts)),
  record: (id) => invoke('records:get', { id }),
  /**
   * D10：saveRecord 支持可选 baseUpdatedAt（乐观锁）。撞锁时**不抛错**，
   * 回 `{conflict:true, current}`（current = 库里当前那条），由界面决定覆盖还是放弃。
   * D2：正常回包里多了 persisted / persistState，语义见下面的 persistState()。
   */
  saveRecord: (record) => invoke('records:save', record),
  removeRecord: (id) => invoke('records:remove', { id }),
  /**
   * 批量软删除（语义同 removeRecord，只是批量）。
   * 直接传数组：通道那头要的就是 id 数组，包成 {ids} 只会多一处拆包写错的机会。
   * 返回 `{ok:true, removed}`，removed 是**真的移入回收站的条数**
   * （重复 id / 无效 id / 已经在回收站里的都不计），界面文案按它写。
   */
  removeRecords: (ids) => invoke('records:removeMany', ids),
  /**
   * 批量导入前的冲突预检（只读）。
   * payload: { collection, items:[{identity, title?}] }
   *   identity 由调用方用 shared/apiIdentity.js 的 apiIdentityOf 算好传进来。
   * 返回 { ok:true, conflicts:[{identity, existing:{id,title,data,updatedAt}, existingCount}] }，
   * 没冲突的 identity 不会出现在结果里（= 可以放心新建）。
   */
  findApiConflicts: (payload) => invoke('records:conflicts', payload),

  /**
   * D2：写盘状态（只读）。
   * 返回 { ok, lastOkAt, failedAt, attempts, failures, lastError, pending }：
   *   ok=false     上次写盘失败（界面红色横幅 + lastError）
   *   pending=true 有未落盘改动（400ms 防抖还没跑 / 正在重试）
   * 保存接口返回的 persisted=false 只是「还没落盘」，要判断真失败请看这里的 ok。
   */
  persistState: () => invoke('data:persistState'),

  // ---- 回收站（软删除，30 天自动清理）----
  trashList: () => invoke('records:trash-list'),
  trashCount: () => invoke('records:trash-count'),
  trashRestore: (id) => invoke('records:trash-restore', { id }),
  trashPurge: (id) => invoke('records:trash-purge', { id }),
  trashClear: () => invoke('records:trash-clear'),
  counts: () => invoke('records:counts'),

  copy: (text, secret) => invoke('clipboard:copy', { text, secret: !!secret }),
  hash: (algo, text) => invoke('util:hash', { algo, text }),
  openUrl: (url) => invoke('shell:open', { url }),

  backupNow: () => invoke('backup:now'),
  backups: () => invoke('backup:list'),
  openDataDir: () => invoke('data:openDir'),
  clearData: (target) => invoke('data:clear', { target }),
  getOptions: () => invoke('options:get'),
  saveOptions: (key, items) => invoke('options:save', { key, items }),
  /**
   * v1.15.4：删标签前的两件事。
   *   tagUsage(tag) → { tag, count }：多少条未删除的记录还带着它（只读）
   *   tagPurge(tag) → { ok, removed, backup, tags, code?, message? }：
   *     先备份整库（backups/data-before-tag-*.db）再从记录和候选里一起摘掉；备份失败一条都不改
   */
  tagUsage: (tag) => invoke('tags:usage', { tag }),
  tagPurge: (tag) => invoke('tags:purge', { tag }),
  // v0.100.2：第三个参数 ids 可选；不传 = 全量（设置页那种整库导出照旧）
  exportData: (includeSecrets, collection, ids) =>
    invoke('data:export', { includeSecrets: !!includeSecrets, collection, ids: Array.isArray(ids) ? ids : null }),
  importData: (collection) => invoke('data:import', { collection }),
  importTemplate: (collection) => invoke('data:importTemplate', { collection }),
  exportDb: () => invoke('data:exportDb'),
  /* v1.3.8：confirm 可选 —— 备份目录外的 .db 要带 true 才允许覆盖整库（P3-4 二次确认） */
  restoreBackup: (file, confirm) => invoke('backup:restore', { file, confirm: confirm === true }),

  // ---- 代码调试 ----
  runnerList: () => invoke('runner:list'),
  runnerRun: (payload) => invoke('runner:run', payload),
  runnerCancel: (runId) => invoke('runner:cancel', { runId }),
  runnerDetect: () => invoke('runner:detect'),
  projectsScan: (root) => invoke('projects:scan', { root }),
  projectsTestClasses: (dir) => invoke('projects:testClasses', { dir }),
  projectsPickDir: () => invoke('projects:pickDir'),
  runnerOpenBrowserDir: () => invoke('runner:openBrowserDir'),
  /**
   * 打开某次运行的完整输出日志（输出超限被截断后，界面提示条上的那个按钮）。
   * file 拿的是 runner:output 截断事件里带过来的 logPath，不是让界面自己拼路径；
   * 主进程那边只认 %TEMP%\test-tool-runner\output-*.log（白名单，见 ipc-runner.js）。
   */
  runnerOpenLog: (file) => invoke('runner:openLog', { file }),
  // ---- 报告分析 → 在项目中定位失败用例的源文件（只读扫描 + 文件管理器选中）----
  // 行号不在这里返回：它来自 Allure 的失败堆栈，由界面解析后复制成「文件:行」
  projectsLocateTest: (payload) => invoke('projects:locateTest', payload),
  projectsReveal: (file) => invoke('projects:reveal', { file }),
  pickFile: (payload) => invoke('util:pickFile', payload),
  pickDir: (payload) => invoke('util:pickDir', payload),

  // ---- OpenAPI 文件直接解析 ----
  openapiPickFile: () => invoke('openapi:pickFile'),
  openapiParseFile: (file) => invoke('openapi:parseFile', { file }),

  // ---- JMeter 脚本生成 ----
  jmxgenPreview: (payload) => invoke('jmxgen:preview', payload),
  jmxgenSave: (payload) => invoke('jmxgen:save', payload),

  // ---- MySQL SQL 生成 ----
  sqlgenSnapshot: (payload) => invoke('sqlgen:snapshot', payload),
  sqlgenCleanup: (payload) => invoke('sqlgen:cleanup', payload),
  sqlgenRestore: (payload) => invoke('sqlgen:restore', payload),
  sqlgenListBackups: (tables) => invoke('sqlgen:listBackups', { tables }),
  // ---- 代码骨架生成 ----
  codegenTargets: () => invoke('codegen:targets'),
  codegenPreview: (payload) => invoke('codegen:preview', payload),
  codegenSave: (payload) => invoke('codegen:save', payload),
  codegenPickClass: () => invoke('codegen:pickClass'),
  // v0.74.0：代码生成台账 + 扫目录 + 配置文件落盘（测试配置页用）
  codegenOutputs: (payload) => invoke('codegen:outputs', payload),
  codegenOutputRemove: (payload) => invoke('codegen:outputs:remove', payload),
  codegenScanJava: (payload) => invoke('codegen:scanJava', payload),
  configSave: (payload) => invoke('config:save', payload),
  // v10：配置台账（config:save 落盘后自动记，这里给「选择已有配置」读 + 删除一条）
  configOutputs: (payload) => invoke('config:outputs', payload),
  configOutputRemove: (payload) => invoke('config:outputs:remove', payload),

  // ---- 皮肤 ----
  skinPickImage: () => invoke('skin:pickImage'),
  skinClearImage: () => invoke('skin:clearImage'),
  skinGetImage: () => invoke('skin:getImage'),

  /**
   * ---- AI 接入（默认关闭）----
   * aiConfig()  读配置，**永远不含密钥本身**，只有 hasKey:true/false
   * aiSave(p)   写配置；p.apiKey 非空 = 换密钥、p.clearKey=true = 删密钥、都不给 = 不动
   * aiTest()    点「测试连接」才调，单次带超时不重试；没启用/没地址直接回 not-configured
   * aiExplain(p) 阶段 2「让模型解释一下」：入参只有 {collection, id}，**记录由主进程自己读**，
   *             界面不传内容；往外发的数据先过外发闸门与脱敏，never 的记录一个字都不出去。
   *             返回 { ok, code, message, sections:{causes,next,unsure}, meta:{model,ms,hits,warnings} }，
   *             ok=false 时 sections 恒为空数组，message 是给人看的一句中文。
   * aiSuggestAssertions(p) 阶段 3「断言建议」：入参同样只有 {collection, id}；**只读记录、只回候选**，
   *             绝不写库（不勾选时记录一个字节都不变）。返回
   *             { ok, code, message, candidates:[{kind,path,expect,reason,confidence}], meta:{…} }；
   *             记录里没有响应体/响应样例就直接回 no-response，一个请求都不发。
   * aiSuggestLocators(p) 阶段 4「元素定位建议」：入参是 `{ html, elementName?, pageName?, pageUrl? }`
   *             —— 界面只传**用户粘的一小段 HTML 片段**，不传整页 DOM；主进程侧这段片段
   *             先过 forPaste（强制脱敏、没有「可外发」档）再截到 8000 字符。
   *             返回 { ok, code, message, candidates:[{mode,selector,reason}], meta:{…} }；
   *             code 里 no-candidate（回了但一条都不靠谱）与 parse-failed（压根没按格式回）是**两回事**。
   *             **只回候选、绝不写库**：命中几个要界面拿 sniff:start / sniff:highlight 真跑一遍，
   *             落库是用户点「采纳」之后走编辑器原来的保存路径。
   * aiClusterNotes(p) 阶段 5「压测报告解读」：入参是**聚合摘要**
   *             { clusters:[{ key, count, errorRate, samples:[string] }], reportName? } ——
   *             界面只传每类的模式 / 命中数 / 几条样本，**不传整份报告**；主进程侧每类过
   *             forDigest 白名单（count / errorRate / samples）再脱敏，额外字段一个都出不去。
   *             返回 { ok, code, message, notes:[{key,note,where}], meta:{…} }；
   *             只回注脚、不写库、不改聚类结论（聚类是既有算法算的，注脚只是批注）。
   *             没有失败聚类就直接回 no-clusters，一个请求都不发。
   * 关闭状态下这七个里也只有 aiConfig 会被调用，不会发生任何网络请求。
   *
   * 第一批只读审查（v1.4.0，三个都只回结果、不写库）：
   * aiReviewIntent({ code, steps, lang?, pageName? })：入参是生成好的代码与意图步骤文本，主进程
   *             逐个字符串过 forPaste 再截断；返回 { ok, code, message, issues:[{line,problem,fix}], meta:{…} }。
   * aiExplainOutput({ output, runFile?, lang?, exitCode?, ms? })：返回
   *             { ok, code, message, sections:{causes,next,unsure}, meta:{…} }。
   * aiReviewJmx({ xml, fileName? })：返回 { ok, code, message, issues:[{line,problem,fix,edit?}], meta:{…} }。
   *             issues 为空时 ok 仍为 true（模型认为没缺陷）。
   *             edit 可选，只可能是 { kind:'thread'|'assertion', index, name, field, from, to }（白名单四字段）；
   *             通道本身只读——真正写回由界面在你勾选确认后调 jmxWriteback（带备份 + 乐观锁）。
   * aiReviewConfig({ yaml, testng?, fileName? })：返回 { ok, code, message, issues:[{part,line,problem,fix}], meta:{…} }。
   * aiDraftFlow({ description, kind?, pageName? })：返回 { ok, code, message, draft:{name,pageName,note,steps}, meta:{…} }；只是草稿，不落库。
   */
  aiConfig: () => invoke('ai:config'),
  aiSave: (payload) => invoke('ai:save', payload),
  aiTest: () => invoke('ai:test'),
  aiExplain: (payload) => invoke('ai:explain', payload),
  aiSuggestAssertions: (payload) => invoke('ai:suggestAssertions', payload),
  aiSuggestLocators: (payload) => invoke('ai:suggestLocators', payload),
  aiClusterNotes: (payload) => invoke('ai:clusterNotes', payload),
  aiReviewIntent: (payload) => invoke('ai:reviewIntent', payload),
  aiExplainOutput: (payload) => invoke('ai:explainOutput', payload),
  aiReviewJmx: (payload) => invoke('ai:reviewJmx', payload),
  aiReviewConfig: (payload) => invoke('ai:reviewConfig', payload),
  aiDraftFlow: (payload) => invoke('ai:draftFlow', payload),

  // ---- Allure 报告 ----
  allureScan: (root) => invoke('allure:scan', { root }),
  allurePickDir: () => invoke('allure:pickDir'),
  allureParse: (dir) => invoke('allure:parse', { dir }),
  allureFlaky: (dirs) => invoke('allure:flaky', { dirs }),
  // 归档到「测试执行」：写一条 runs 记录，reportDir 是「关联报告」的锚点
  allureArchive: (payload) => invoke('allure:archive', payload),
  /**
   * 一次执行里的用例明细（评审报告 §3.2，只读）。
   *
   * 返回**裸数组**（已冻结，见 src/platform/api.ts 的 RunCase）：
   *   [{ case_id, case_name, status, duration_ms, message, stack, source }]
   * 空 runId / 未知 runId 一律回 []，**不 reject** —— 详情页拿到空列表就是
   * 「这次执行没有明细」，这个状态不该变成一个报错弹窗。
   * 数据来自归档时写进 run_cases 表的用例明细（v8）。
   */
  runsCases: (runId) => invoke('runs:cases', { runId }),

  // ---- 代码扫描 ----
  codescanRules: () => invoke('codescan:rules'),
  // ids：按单条记录筛（v0.46.0 追加的**第 5 个**可选参数，前四个不动，老调用照旧）
  codescanCoverage: (root, kind, modules, ruleIds, ids) => invoke('codescan:coverage', { root, kind, modules, ruleIds, ids }),
  codescanModules: (kind) => invoke('codescan:modules', { kind }),
  codescanHardcoded: (root, ruleIds) => invoke('codescan:hardcoded', { root, ruleIds }),
  codescanPickDir: () => invoke('codescan:pickDir'),
  codescanDeps: (root) => invoke('codescan:deps', { root }),

  // ---- 示例数据 ----
  dataGenFile: (payload) => invoke('data:genFile', payload),
  dataOpenWorkspace: (dir) => invoke('data:openWorkspace', { dir }),
  demoCount: () => invoke('demo:count'),
  demoClear: () => invoke('demo:clear'),
  demoPaths: () => invoke('demo:paths'),

  /** 订阅代码运行输出（返回取消订阅函数） */
  onRunnerOutput: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('runner:output', handler);
    return () => ipcRenderer.removeListener('runner:output', handler);
  },
  onRunnerExit: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('runner:exit', handler);
    return () => ipcRenderer.removeListener('runner:exit', handler);
  },
  caseScan: (root) => invoke('cases:scan', { root }),
  caseOpen: (file) => invoke('cases:openFile', { file }),
  caseReveal: (file) => invoke('cases:reveal', { file }),
  casePickDir: () => invoke('cases:pickDir'),
  // 用例通过状态：只读写本地 meta，绝不改用例 md
  caseStatusAll: () => invoke('cases:statusAll'),
  caseStatusSet: (payload) => invoke('cases:statusSet', payload),

  jmxScan: (root) => invoke('jmx:scan', { root }),
  jmxDetail: (file) => invoke('jmx:detail', { file }),
  // L2 局部编辑写回：{ file, stamp, edits:[{kind,index,field,value}] }
  // 成功 { ok:true, file, backup, changes, editable }；失败 { ok:false, code, message }
  jmxWriteback: (payload) => invoke('jmx:writeback', payload),
  jmxOpenFile: (file) => invoke('jmx:openFile', { file }),
  jmxReveal: (file) => invoke('jmx:reveal', { file }),
  jmxOpenGui: (file) => invoke('jmx:openGui', { file }),
  jmxLaunch: () => invoke('jmx:launch'),
  jmxPickDir: () => invoke('jmx:pickDir'),
  jmxPickJmeter: () => invoke('jmx:pickJmeter'),
  // 命令行压测（-n）：{ ok:true, runId, dir, paths } 或 { ok:false, code, message }
  jmxRun: (file) => invoke('jmx:run', { file }),
  jmxRunCancel: (runId) => invoke('jmx:runCancel', { runId }),
  /** 订阅压测输出 / 阶段 / 退出（返回取消订阅函数，用法同 onRunnerOutput） */
  onJmxRunOutput: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('jmx:run-output', handler);
    return () => ipcRenderer.removeListener('jmx:run-output', handler);
  },
  onJmxRunPhase: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('jmx:run-phase', handler);
    return () => ipcRenderer.removeListener('jmx:run-phase', handler);
  },
  onJmxRunExit: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('jmx:run-exit', handler);
    return () => ipcRenderer.removeListener('jmx:run-exit', handler);
  },

  // ---- 页面元素实时校验（起 Edge/Chrome，用 CDP 高亮定位到的元素）----
  // 五个通道返回同一个形状，界面只按事实说话：
  //   { ok, running, browser:'edge'|'chrome', url, name, mode, selector,
  //     found, total, visible, inIframe, reason, message }
  // sniff:start / sniff:highlight 的入参是 { url, name, mode, selector } / { name, mode, selector }
  sniffStatus: () => invoke('sniff:status'),
  sniffStart: (payload) => invoke('sniff:start', payload),
  sniffHighlight: (payload) => invoke('sniff:highlight', payload),
  // 入参统一透传 { url, browser }（v0.56：以前这里把 url 再包一层，browser 传不进去）
  sniffReopen: (payload) => invoke('sniff:reopen', payload),
  sniffStop: () => invoke('sniff:stop'),
  // 拉起 Playwright codegen 录制器；入参 { url, lang }
  //   lang='python'|'pytest' → 本机 Python 录制器（只能出 Python）
  //   lang='java'            → Node 版 Playwright（npx playwright codegen --target java），
  //                            主进程先探测，没装就回 ok:false，不自动安装、不联网
  sniffCodegen: (payload) => invoke('sniff:codegen', payload),

  reportScan: (root) => invoke('report:scan', { root }),
  reportPick: () => invoke('report:pick'),
  reportParse: (dir) => invoke('report:parse', { dir }),
  reportPickDir: () => invoke('report:pickDir'),

  kbScan: (root) => invoke('kb:scan', { root }),
  kbOpenFile: (file) => invoke('kb:openFile', { file }),
  kbReveal: (file) => invoke('kb:reveal', { file }),
  kbPickDir: () => invoke('kb:pickDir'),

  notesScan: (root) => invoke('notes:scan', { root }),
  notesOpenFile: (file) => invoke('notes:openFile', { file }),
  notesReveal: (file) => invoke('notes:reveal', { file }),
  notesPickDir: () => invoke('notes:pickDir'),
  notesPickImport: () => invoke('notes:pickImport'),
  notesImport: (files, onConflict) => invoke('notes:import', { files, onConflict }),

  updateCheck: (force) => invoke('update:check', { force }),
  updateDownload: (asset) => invoke('update:download', { asset }),
  updateCancel: () => invoke('update:cancel'),
  updateCleanup: () => invoke('update:cleanup'),
  updateCacheInfo: () => invoke('update:cacheInfo'),
  updateOpenDir: () => invoke('update:openDir'),
  updateInstall: (file) => invoke('update:install', { file }),
  onUpdateProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('update:progress', handler);
    return () => ipcRenderer.removeListener('update:progress', handler);
  },

  syncOpenApi: (file) => invoke('apis:sync', { file }),
  lastSyncChanges: () => invoke('apis:lastSync'),
  /**
   * 把 OpenAPI 文档声明的服务地址批量建成「环境」（sites）。
   * 语义只增不改，入参/回执见 electron/ipc/ipc-env.js 的 sites:createFromServers。
   */
  sitesCreateFromServers: (servers) => invoke('sites:createFromServers', { servers }),

  linksForApi: (apiId) => invoke('links:forApi', { apiId }),
  linksForCase: (filePath, caseTitle) => invoke('links:forCase', { filePath, caseTitle }),
  linkCounts: () => invoke('links:counts'),
  linksAll: () => invoke('links:all'),
  linkSave: (apiId, targets) => invoke('links:save', { apiId, targets }),
  linkAdd: (payload) => invoke('links:add', payload),
  linkRemove: (id) => invoke('links:remove', { id }),
  linkPrune: () => invoke('links:prune'),

    /**
   * v1.16.0：接口记录「发一次」—— 主进程替渲染层发一次 HTTP 请求（10 秒超时 / 响应体上限都在主进程）。
   * 传的是已经解析好的请求参数：{ method, url, headers, body }
   */
  sendApi: (payload) => invoke('api:send', payload),
  /**
   * v1.16.0：全局快捷窗 —— 主进程收到 Ctrl+Alt+K 后给窗口发 palette:open；
   * 返回取消订阅函数（组件卸载时解绑）。
   */
  onQuickSearch: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('palette:open', handler);
    return () => ipcRenderer.removeListener('palette:open', handler);
  },
  /**
   * v1.23.0：待办到期提醒的系统通知被点击 —— 主进程发 todos:open，渲染层跳待办看板。
   * 返回取消订阅函数（App 卸载时解绑）。
   */
  onOpenTodos: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('todos:open', handler);
    return () => ipcRenderer.removeListener('todos:open', handler);
  },
  exportBugsFile: (payload) => invoke('bugs:exportFile', payload),
info: () => invoke('app:info')
});

/**
 * 只给测试用（沙箱里 module.exports 是本地对象，不会暴露到渲染进程的 window 上）：
 * scripts/test-security.cjs 用它验证「[CODE] 标记 → err.code」这条跨进程约定。
 */
module.exports = { decodeIpcError };
