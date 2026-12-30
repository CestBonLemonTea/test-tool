'use strict';
/**
 * 测试套件分档表（唯一事实源）
 *
 * 分档依据：
 *   unit —— 只读仓库内的源码 / shared 模块，或者在 os.tmpdir() 里造临时目录；
 *           不碰任何「本机真实资产」，换一台干净机器也能直接跑。
 *   env  —— 会 readFileSync / scan 真实路径：
 *           %USERPROFILE%\Documents\测试工作台\{test_cases,jmx,知识库}
 *           或 D:\AI_Workspace\{test_cases,jmx,知识库} 这类只有作者机器才有的目录。
 *           必须先过 test-preflight.cjs（4 个环境变量），否则一上来就崩。
 *
 * 新增 / 改名 scripts/test-*.cjs 时**必须**登记进这里：
 * runner 会校验「磁盘上有、表里没有」并直接报错，
 * 避免再出现「新写的套件根本没被 npm test 跑到，却以为全绿」。
 *
 * 数字口径（v0.73）：unit 64 套件 / env 5 套件 / 合计 69 套件。
 * v0.73 把 test-gui-smoke.cjs 从 unit 挪到了 env（T11）：
 *   它会起 HTTP 服务 + 无头 chromium，还要本机 ms-playwright 缓存，
 *   而 unit 档的契约是「不设任何环境变量、换台干净机器也必须全绿」——
 *   两者矛盾时，错的是分档不是套件。套件总数不变，只是换了个格子。
 */
const fs = require('fs');
const path = require('path');

const SCRIPTS_DIR = path.resolve(__dirname, '..');

/**
 * 不是「业务测试套件」的脚本，不参与登记与校验：
 *   test-preflight.cjs      —— 环境变量前置检查（跑 env 档前用）
 *   test-selfcheck.cjs      —— 自检工具本身的自测（跑 npm run check:selftest）
 *
 * 为什么自测不放 unit 档：它每次 spawn 70+ 次 node --check + 1 次 tsc，
 * 单跑要 70 秒。工具不常改，没必要每次 npm test 都跑。
 */
const NOT_A_SUITE = ['test-preflight.cjs', 'test-selfcheck.cjs'];

/** unit 档：纯函数 + 临时目录，任何机器都能跑（npm test 只跑这一档，64 个套件） */
const unit = [
  'test-accounts.cjs',
  'test-api-identity.cjs',
  'test-api-bricks.cjs',
  'test-allure-steps.cjs',
  'test-allure.cjs',
  'test-brand.cjs',
  'test-bricks-save.cjs',
  'test-bundle.cjs',
  'test-code-highlight.cjs',
  'test-chain-locator.cjs',
  'test-codegen-switch.cjs',
  'test-codegen.cjs',
  'test-codelab.cjs',
  'test-codescan.cjs',
  'test-config-gen.cjs',
  'test-config-ledger.cjs',
  'test-curl.cjs',
  'test-data-safety.cjs',
  'test-debounce.cjs',
  'test-demo.cjs',

  'test-desc-brief.cjs',
  'test-detail-placeholder.cjs',
  'test-dialog-width.cjs',
  'test-elements.cjs',
  'test-faker.cjs',
  'test-fields-templates.cjs',
  'test-fixes-361.cjs',
  'test-gaps.cjs',
  'test-gaps2.cjs',
  'test-generated-syntax.cjs',
  'test-groovy-templates.cjs',
  'test-guard-paths.cjs',
  'test-installer-nsh.cjs',
  'test-installer.cjs',
  'test-io-tooltip.cjs',
  'test-runner-verdict.cjs',
  'test-ipc-errors.cjs',
  'test-rpc-router.cjs',
  'test-db-driver.cjs',
  'test-app-protocol.cjs',
  'test-ipc-unique.cjs',
  'test-json-table.cjs',
  'test-jsx-text.cjs',
  'test-jmx-detail.cjs',
  // v0.77.1：压力脚本 → 脚本生成的参数交接（持续时长/断言元件/CSV）
  'test-jmx-handoff.cjs',
  'test-jmx-writeback.cjs',
  // v0.78.1：启动 JMeter 界面时改用 jmeterw.cmd（不弹控制台黑框）
  'test-jmeter-launcher.cjs',
  // v0.80.0：命令行压测（目录规划 / 命令拼装 / 阶段事件 / 跑完解析）
  'test-jmeter-run.cjs',
  'test-linebuffer.cjs',
  'test-links.cjs',
  'test-list-tooltip.cjs',
  'test-locator-mode.cjs',
  'test-locator-refine.cjs',
  'test-snippet-multiline.cjs',
  'test-sniff-refine.cjs',
  'test-codegen-alignment.cjs',
  'test-main.cjs',
  'test-metrics.cjs',
  'test-migrate.cjs',
  'test-mock-coverage.cjs',
  'test-module-field.cjs',
  'test-native-elements.cjs',
  'test-notes.cjs',
  'test-openapi.cjs',
  'test-pack-script.cjs',
  'test-pin-workspace.cjs',
  'test-record-batch.cjs',
  'test-recycle.cjs',
  'test-regex-explain.cjs',
  // v1.12.0 工具链：发版成功后自动清理 release/ 旧产物（只保留最新一版；cleanRelease 临时目录实测 + release.cjs 接线）
  'test-release-cleanup.cjs',
  'test-report-archive.cjs',
  'test-rules.cjs',
  'test-runner.cjs',
  'test-scan-scope.cjs',
  'test-scriptgen.cjs',
  // 网站管理环境标签改版：env 收敛为单选、首列「环境标签 + 名称」、筛选保留、旧数组迁移 v13 与表单/详情兜底
  'test-site-env-single.cjs',
  'test-security.cjs',
  'test-skin.cjs',
  'test-sniff-browser.cjs',
  'test-sniff-highlight.cjs',
  'test-startup.cjs',
  'test-table-hover.cjs',
  'test-templates.cjs',
  'test-theme.cjs',
  // v0.80.0：全局提示条（模块级 store + 绿条倒计时）
  'test-tip-bar.cjs',
  'test-ui-bricks.cjs',
  'test-updater.cjs',
  'test-update-cache.cjs',
  'test-v41.cjs',
  'test-vars.cjs',
  // v0.79.0：背景天气特效（雪 / 雨 / 樱花）的粒子纯逻辑 + 四处接线
  'test-weather-fx.cjs',
  // v0.80.1：报告分析页的压测模式 + 「查看测试报告」交接（含摘要组件只留一份）
  'test-report-jmx.cjs',
  // v0.81.0：测试执行页改分栏（左账本 + 右常驻详情）+ 详情内嵌报告摘要 + 行内指标 + 聚合条
  'test-exec-panel.cjs',
  // v0.81.0：历史报告目录重开软件还能解析（可信根放行，写通道不放宽）
  'test-report-path-trust.cjs',
  // v0.81.0：报告分析页（归档只准用当前目录的解析结果 + 下拉占位 + Flaky 取最近两次）
  'test-report-page.cjs',
  // v0.81.x：接口环境管理 —— 地址拼装纯函数（双斜杠 / 子路径 / query / host 匹配 / 五种 reason）
  'test-env-resolve.cjs',
  // v0.81.x：生成代码时按当前环境拼地址（真跑 IPC handler，验「记录 → 完整地址 → 代码」）
  'test-codegen-env.cjs',
  // v0.81.1：OpenAPI servers → 环境（解析/推断/只增不改/批内去重）
  'test-openapi-servers.cjs',
  // v0.81.1：列宽分配（下限抬升 + 亏空再分配），shared/columnWidths.js 的纯函数
  'test-column-widths.cjs',
  // v0.81.3：站点「是不是环境」口径（asEnv===false 才算非环境，缺字段继续算环境）
  'test-site-env-flag.cjs',
  // v0.81.3：代码调试编辑器（高亮层与输入层叠放、语言映射、Ctrl+Enter 不丢）
  'test-runner-editor.cjs',
  // v0.81.3：账号「角色」并入「标签」（老 role 值渐进迁移、去重、幂等；角色列已删）
  'test-account-tags.cjs',
  // v1.20.0：账号备注/标签不再二选一（两样可同时填）+ 用途重名软提醒（编辑/保存/生成三处同一口径，不拦保存）
  'test-account-labels.cjs',
  // v0.81.3：站点「设为环境」开关 + 根地址留空派生 + 接口列表一眼看完 + 「⋯」菜单一句话
  'test-site-env-ui.cjs',
  // v0.83.0：上线结论三态（非 pass 必须写遗留问题）+ 敏感集合的外发策略字段
  'test-run-verdict.cjs',
  // v0.83.0：外发策略纯函数（默认脱敏、非法值回落、哪些集合带这个字段）
  'test-share-policy.cjs',
  // v0.83.0：外发前脱敏（secretPaths 打码 / URL 主机化名 / 手机号邮箱身份证 JWT 命中 / 幂等）
  'test-redact.cjs',
  // v0.83.0：只读 MCP 服务（stdio 握手 / 6 个工具 / 禁止外发被拦 / 密码打码 / 不加锁不改库）
  'test-mcp-server.cjs',
  // v0.83.0：「AI 接入」配置（默认关=不发请求 / 密钥加密存只回 hasKey / 只有测试连接一条路联网）
  'test-ai-config.cjs',
  // v0.85.0：外发统一出口（forRecord/forPaste/forDigest 三个语义 + 按名打码 + 路径脱敏）
  'test-share-for-model.cjs',
  // v0.85.0：生成代码体检（十条规则 + 三条真实 bug 回归；误报率高的规则不下线不交付）
  'test-code-lint.cjs',
  // v0.85.0：体连接线的守卫（CodeBlock 两个 prop / 三个页面传参 / CSS 类名不漂移；不验真实 DOM）
  'test-code-lint-ui.cjs',
  // v0.85.0：阶段 2 失败原因解释（ai:explain 外发闸门 / prompt 里搜不到原值 / 错误分层 / 审计不落正文）
  'test-ai-explain.cjs',
  // v0.85.0：失败原因解释的界面纯逻辑（三段整形 / 错误码文案 / 复制文本；失败分支不许吃掉 sections）
  'test-ai-explain-ui.cjs',
  // v0.85.0：markdown 渲染换成自研解析器 + 纯 React 渲染（语法正例 / XSS 反例 / 降级不丢内容 / 源码契约）
  'test-md-render.cjs',
  // v0.86.0：阶段 3 断言建议（ai:suggestAssertions 外发闸门 / prompt 搜不到原值 / 候选清洗 / 只读不写库 / 审计不落正文）
  'test-ai-assert.cjs',
  // v0.86.0：断言建议的界面侧（kind 中文名 / 主体文字 / 三档置信度 / 错误分层 / 只有一份映射 / 0 勾选不提交 / 类名不漂移）
  'test-ai-assert-ui.cjs',

  'test-capabilities.cjs',
  // v0.87.0：阶段 5 压测报告解读（ai:clusterNotes 只发样本不发整份报告 / 不许合并类 / 样本截断 / 只读不写库 / 审计不落正文）
  'test-ai-report-notes.cjs',

  'test-jmx-ai-notes.cjs',
  // v0.87.0：阶段 4 元素定位建议（ai:suggestLocators 片段走 forPaste / no-candidate 与 parse-failed 分开 / 候选清洗 / 只读 / 审计不落正文 / 界面「命中唯一一个才可采纳」）
  'test-ai-locator.cjs',
  // 第一批只读 AI：意图审查 / 输出解释 / JMX 审查（三条新通道 + 只读断言）
  'test-ai-review.cjs',
  'test-ai-review-ui.cjs',
  // v1.5.0：AI 能力分级开关（7 条各关各的 / 按 key 合并 / 每条自己的超时 / 面板按能力判断）
  'test-ai-capabilities.cjs',
  // v1.5.1：关掉能力时前端已打开面板立刻收起（事件通道 / 卡片广播时机 / 5 面板订阅 / canCall 真实判定）
  'test-ai-capability-live.cjs',
  // v1.12.0：设置页「AI 接入」卡片改一、二级目录样式（1 级总开关 + 摘要 + 展开入口；2 级未启用默认收起、可展开编辑；纯逻辑 + 真实 React SSR）
  'test-ai-access-level.cjs',
  // v1.6.0：第二批只读 AI（配置检查 / 流程草稿两条通道 + 提示词与解析器 + 压测脚本页只读建议）
  'test-ai-v2.cjs',
  'test-ai-jmx-advice-ui.cjs',
  // v1.11.0：AI 建议应用首批（JMX 审查结构化 edit：白名单/范围单一事实源、解析清洗、editable 复核、真实写回联调、界面勾选与页内确认）
  'test-ai-jmx-apply.cjs',
  'test-ai-config-review-ui.cjs',
  'test-ai-flow-draft-ui.cjs',
  // v1.3.2：筛选浮层的 antd 废弃属性收口 + 可达性（aria-haspopup 常驻 / aria-controls 只展开时挂）
  'test-filter-popover.cjs',
  // v1.3.2：工具行 48px 契约（TS 常量 / CSS height / 表头让位三处同源，反向也有断言）
  'test-collection-tools-offset.cjs',
  // v1.3.2：详情滚动位置对齐整像素（假 rAF 真跑 + 三个容器接线 + 反「拿 scroll-snap 冒充」）
  'test-scroll-snap.cjs',
  // v1.14.0：半静默更新小窗（真 Windows PowerShell + WinForms 演示跑：安装中动画/完成 100%/失败不谎报）
  'test-update-progress.cjs',
  // v1.15.0：用例通过状态（新模板解析、两套勾选逻辑、指纹失效、只写本地、界面接线）
  'test-case-pass.cjs',
  // 体验修复：敏感剪贴板到期清空（假定时器/假剪贴板纯逻辑）+ 用例列表精简与计数范围
  'test-clipboard-secret.cjs',
  'test-clipboard-update-backup.cjs',
  'test-case-list-cleanup.cjs',
  // v1.15.4：标签删除语义（先查用量再确认、写前备份）+ 保存记录只并入本次新加标签（不回填旧标签）
  'test-tag-remove.cjs',
// v1.16.0：窄门（发一次 + 契约结构 diff + 记入执行账本）、回归对比、缺陷台账、全局快捷窗
'test-api-send.cjs',
'test-report-diff.cjs',
'test-bugs-ledger.cjs',
'test-quick-palette.cjs',
// v1.16.1：缺陷详情/编辑专属弹窗对齐原型 + 侧边栏分组跟随路由（快捷窗跳转同步高亮）
'test-v1161-fixes.cjs',
// v1.17.0：工具箱「数据脱敏」卡片（JSON-aware 脱敏 · 账号类默认打码可关 · 纯本地）
'test-redact-tool.cjs',
// v1.18.0：第三梯队小工具（反向引用 / 环境对比体检 / 数据池 / 数据体检）
'test-backrefs.cjs',
'test-env-check.cjs',
'test-data-pool.cjs',
'test-data-health.cjs',
// v1.19.2：说明与界面口径对齐（文档真相 / 旧设置指引清零 / 导出与脱敏回执 / 发一次原因 / 目录校验接线）
'test-doc-alignment.cjs',
// v1.21.0：需求待办看板（todos 契约 / 截止口径纯逻辑 / 看板只读查看与编辑保存契约 / 接线与样式）
'test-todo-board.cjs',
// v1.22.0：待办识别提炼器（拆消息 / 六条真实样例 / 日期换算表 / 需求句与显式字段 / 不编造）

  // 识别建待办：抽屉接线与保存契约（静态）
  'test-todo-intake-ui.cjs',
  'test-todo-intake.cjs',
  // v1.23.0：待办到期提醒（只算今天到期 + 已逾期未完成 / 每天设定时刻一条只写条数 / 启动补发 / 同日防重 / 真 store 临时库）
  'test-todo-reminder.cjs'
];

/**
 * env 档：依赖本机真实资产，必须先过前置检查（npm run test:env），5 个套件。
 * test-gui-smoke.cjs 也在这里：它要本机 chromium（ms-playwright 缓存）与构建产物，
 * 干净机器上必然红 —— 那是环境缺件，不是产品坏，所以归 env。
 */
const env = ['test-jmx.cjs', 'test-jtl.cjs', 'test-knowledge.cjs', 'test-cases.cjs', 'test-gui-smoke.cjs'];

/** 全量清单（先 unit 再 env） */
const all = unit.concat(env);

/**
 * 表与磁盘对账。
 * @returns {{missingOnDisk: string[], unclassified: string[], duplicated: string[]}}
 *   missingOnDisk —— 表里登记了但磁盘上没有（改名/删文件后忘了改表）
 *   unclassified  —— 磁盘上有 test-*.cjs 但表里没有登记（永远跑不到）
 *   duplicated    —— 同一个文件被登记了多次（会被跑两遍）
 */
function validate(dir) {
  const scriptsDir = dir || SCRIPTS_DIR;
  const onDisk = fs
    .readdirSync(scriptsDir)
    .filter((f) => /^test-.*\.cjs$/.test(f) && NOT_A_SUITE.indexOf(f) < 0)
    .sort();

  const seen = Object.create(null);
  const duplicated = [];
  for (const f of all) {
    seen[f] = (seen[f] || 0) + 1;
  }
  for (const f of Object.keys(seen)) {
    if (seen[f] > 1) duplicated.push(f);
  }

  const onDiskSet = new Set(onDisk);
  const listedSet = new Set(all);
  return {
    missingOnDisk: all.filter((f) => !onDiskSet.has(f)),
    unclassified: onDisk.filter((f) => !listedSet.has(f)),
    duplicated
  };
}

module.exports = { unit, env, all, validate, SCRIPTS_DIR, NOT_A_SUITE };
