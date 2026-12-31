# 变更与功能地图（历史条目）

> 从 `docs/接续指南.md` 的 §8「已完成的功能地图」拆出来的（v0.92.2），标题改叫「变更与功能地图」。
> 按版本倒序记录「每个版本加了什么、改了什么、为什么」。
> **接手时不必通读**：先看 `docs/接续指南.md` 的 §2 状态表，遇到具体模块再回来查。

**v1.25.0（待办「到点提醒」：填了具体时刻的待办到点单独弹系统通知）**：

- 到点提醒（`electron/todo-reminder.js`、`scripts/test-todo-reminder.cjs`、`src/pages/SettingsPage.tsx` 文案）：填了具体时刻（`YYYY-MM-DD HH:mm`）且未完成的待办，到了那一刻（定时器 30 秒一跳，最多晚 30 秒）单独弹一条系统通知，标题「待办到点提醒」、正文带待办标题（例：「交周报」已到截止时间 11:24，点一下去处理；同一轮多条合并为「A」「B」等 N 条待办已到截止时间，点一下去处理；单标题超 20 字截断）。到点时程序没开 → 启动后补当天已经到点的；只看今天到点的（昨天及更早的逾期仍归每日汇总）；只填日期没填时刻的老数据不触发。同一条待办的同一个 `dueAt` 只提醒一次：状态文件 `todo-reminder.json` 由 `{lastNotifiedDate}` 扩为 `{lastNotifiedDate, dueAlerted: {id: dueAt}}`（老文件兼容）；改了截止时刻按新时刻重新算；删除 / 回收站 / 已完成不提醒并清掉旧账；同一次 tick 里每日汇总与到点提醒都要弹时合并成一条（把汇总的「，点一下去处理」换成「；到点提醒正文」）。每日汇总逻辑不变（每天设定时刻一条只写条数、同日防重、没开补发）；两段提醒共用设置开关 `todoNotify`，关了都不弹、不查库。锁屏隐私不做（用户确认）：到点提醒正文带标题。主进程 `main.js` / `preload.js` 接线不变（`showTodoReminderNotice` 通用）。不改数据库结构（仍 13），不新增依赖 / 网络请求。
- 设置页「待办到期提醒」说明文案同步：补充到点提醒的规则（带标题、最多晚半分钟、没开补当天已到点的、同一条只提醒一次）。
- 测试：`scripts/test-todo-reminder.cjs` 59 → 71 项（新增到点提醒 12 项：`pickDueAlerts` 筛选 / 到点边界 / 已记过不再算 / 改期重算、`buildDueBody` 单条 / 多条 / 截断、09:30 汇总后 11:24 到点单独弹且同分钟不重弹、11:25 启动汇总 + 到点合并一条且重启不重弹 / 11:30 下一条照常弹、汇总早已发过时启动补发到点提醒只补一次、改期再提醒、到点前已完成 / 删除不弹 + 弹过之后完成或删除清账 + 多条合并、通知失败不记账重试、开关控制；真 SQLite 临时库 2 项到点提醒）；旧断言两处随行为更新（每 tick 都查库看有没有到点提醒；禁用时不查库）。浏览器 E2E 本轮不涉及（系统通知属主进程 / Windows 通知层，由内核单测 + 真 store 临时库覆盖）。
- 文档与版本：新增 `scripts/release-notes/v1.25.0.md`；`package.json` / `package-lock.json` 升到 `1.25.0`；README / 本文件 / `docs/接续指南.md` 同步。

**v1.24.0（截止时间精确到时分 + 已完成列折叠 + 识别标题切词修复）**：

- 截止时间精确到时分（`electron/todo-reminder.js`、`shared/settings-schema.js`、`shared/collections.js`、`src/utils/todoIntake.ts`、`src/components/TodoIntakeDrawer.tsx`、`src/pages/TodoBoardPage.tsx`、`src/pages/SettingsPage.tsx`、`src/App.tsx`、`src/mockApi.ts`、`src/styles.css`、`src/styles/14-todos.css`）：`dueAt` 支持 `YYYY-MM-DD HH:mm`（本地时间，不存时区），老数据只有日期按当天 23:59 截止、当天不算逾期；新增设置 `todoDayEnd`（下班时间，默认 `18:00`，追加在公开键末尾），编辑只选日期不碰时刻 / 识别只有日期没时刻时按它补；看板卡片、查看 / 编辑表单字段名改「截止时间」（`DateTimePicker` 形态，`YYYY-MM-DD HH:mm`），带时刻的数据原样回填；逾期按具体时刻判断（过了今天 09:00 标红「今天 09:00 已超时」并计入逾期数与「只看逾期」筛选；今天 23:59 未到显示「今天 23:59 到期」不算逾期）；提醒内核 `dueKind` 按带时刻口径判断今天到期 / 逾期。
- 识别建待办支持带时刻的话（`src/utils/todoIntake.ts`、`TodoIntakeDrawer.tsx`）：「明天下午3点半」「27年1月10日前」等识别出时刻写进 `dueAt`；「下班前 / 下班之前」按 `todoDayEnd`；识别草稿截止输入框升级为 `datetime-local`（精确到分钟），识别依据写明时刻来源。
- 修复识别建待办标题切词（`src/utils/todoIntake.ts`、`scripts/test-todo-intake.cjs`）：裸动词正则里「测试 / 验证」等长词排在单字「测 / 验」前面，「测试boss」不再被切成「测 + 试boss」出「验证试boss」；动词单独成句（「再验证下，…」）时对象取紧跟的下一分句（字段行 / 链接 / 状态通知 / 另一句派活 / 客套 / 时间句不取），「再验证下，测试boss，禁用和删除用户，不能登录」→ 标题「验证测试boss」、说明保留原话；「测一下，退款流程是否正常」「测一下吧，购物车下单流程」也能取到后句对象；状态通知句「测试服已更新」不再被裸动词当「测试 + 对象」切开。
- 已完成列默认折叠（`src/pages/TodoBoardPage.tsx`、`src/styles.css`、`src/styles/14-todos.css`）：已完成列只显示最近 8 条（按完成时间倒序），列头写「共 N 条 · 只看最近 8 条」；列底「展开其余 N 条」/「收起，只看最近 8 条」；搜索 / 筛选时自动全展开；待办 / 进行中 / 等待中三列不折叠。不改数据库结构（仍 13），不新增依赖 / 网络请求。
- 测试与发版：`scripts/test-todo-board.cjs` 70 → 92 项、`scripts/test-todo-reminder.cjs` 53 → 59 项、`scripts/test-todo-intake.cjs` 101 → 132 项、`scripts/test-todo-intake-ui.cjs` 50 项；浏览器 E2E（`dist/preview`）截止时刻 24/24、已完成折叠 24/24；新增 `scripts/release-notes/v1.24.0.md`，`package.json` / `package-lock.json` 升到 `1.24.0`；README / 本文件 / `docs/接续指南.md` 同步。

**v1.23.0（待办到期系统通知 + 查看态胶囊快捷改 + 识别多条链接 + 关闭新建窗口清空输入）**：

- 待办到期提醒（`electron/todo-reminder.js` 新增，零 Electron 依赖内核；`electron/main.js`、`electron/preload.js`、`shared/settings-schema.js`、`src/App.tsx`、`src/platform/api.ts`、`src/pages/SettingsPage.tsx`、`src/mockApi.ts` 接线）：设置新增 `todoNotify`（默认开）与 `todoNotifyTime`（默认 `09:30`，归一 `HH:mm`）；只汇总「今天到期 + 已逾期且未完成」的条数，明天到期不提前提醒，已完成 / 无日期 / 非法日期 / 回收站不计；每天设定时刻发一条 Windows 系统通知，正文只写条数不列标题；到点程序没开则之后启动补发当天一条，同日防重（数据目录 `todo-reminder.json` 记 `lastNotifiedDate`，内核每 30 秒对表）；关开关或无待办不弹不记日期；点通知唤起主窗口发 `todos:open`，渲染层跳到「需求待办」。不改数据库结构（仍 13），不新增依赖 / 网络请求。
- 查看态三个胶囊可点即改（`src/pages/TodoBoardPage.tsx`、`src/styles/14-todos.css`、`src/styles.css`）：点卡片只读面板里的状态 / 优先级 / 类型标签改为可点胶囊按钮（Dropdown 菜单），选中即 `patchView` + `api.saveRecord` 落库，菜单收回、胶囊变色、看板列同步、右下角提示；每个取值一种颜色（状态 待办 / 进行中 / 等待中 / 已完成 四色，优先级 高 / 中 / 低 三色，类型 需求 / 测试任务 / 其他工作 三色），下拉选项前带同色色点、当前值高亮；保存中禁用防连点；点当前值不发请求；其余字段仍只在「编辑」中可改，`STALE` / `CONFLICT` 仍重读最新记录。
- 识别建待办支持多条链接（`src/utils/todoIntake.ts`、`src/components/TodoIntakeDrawer.tsx`、`src/pages/TodoBoardPage.tsx`、`shared/collections.js`）：正文中所有 `http(s)` 链接按出现顺序去重后全部进「参考链接」（一条一行，去掉句末标点，保留查询参数）；「短标签 + 链接」的补充行并入上一条正文不单独成条，但本身是派活句（带测 / 验 / 看 / 请 / 链接等）时仍独立成条；纯链接行不单独出草稿（挂到上一条或首条）；`link` 字段由单行 input 改多行 textarea，查看态逐行渲染、每条 `http(s)` 可单独点开；说明仍保留整段原话。
- 关闭「新建待办」清掉上一轮粘贴（`src/components/TodoIntakeDrawer.tsx`、`src/pages/TodoBoardPage.tsx`）：关闭识别抽屉时清空粘贴文本、草稿、已存 id 与错误提示；同一轮里点「手动创建」再「返回识别」仍保留文本。识别抽屉的多条链接改动与重置逻辑。
- 测试：新增 `scripts/test-todo-reminder.cjs` 53 项并登记 `scripts/lib/suites.cjs`；`scripts/test-todo-intake.cjs` 91 → 101 项、`scripts/test-todo-intake-ui.cjs` 39 → 50 项、`scripts/test-todo-board.cjs` 67 → 70 项；全量 `npm test` **155 套件 / 13479 项**（13473 通过 + 6 项显式跳过，2026-12-30 实测 140.9s）。浏览器 E2E（`dist/preview`）需求待办 52/52 通过（含胶囊点选改值、下拉收回、配色区分、看板列联动、编辑态仍只读其余字段）；识别建待办 E2E 本轮未重跑。
- 文档与发版：新增 `scripts/release-notes/v1.23.0.md`；README 当前版本 / 测试基线 / 需求待办功能地图、本文件、`docs/接续指南.md` 状态表与 §9 同步；`package.json` / `package-lock.json` 升到 `1.23.0`。打包与发布实测见 `docs/接续指南.md` 的 Release 行。

**v1.22.1（修复：v1.22.0 识别建待办保存时误报「保存没有落库」）**：

- 现象（用户真机截图）：识别抽屉点「保存勾选的」，红字提示「保存成功 0 条，1 条没存上：保存没有落库」，草稿还留在窗口里。实际记录已经写进 todos 集合，是误报；若用户再点一次保存，会建出重复的待办。
- 根因：`electron/ipc/ipc-records.js` 的 `records:save` 回 `persisted = persistState.ok && !pending`；而 `store.save()` 之后走 400ms 防抖（`schedulePersist` 立刻把 `pending` 置 true），所以**真机刚保存完的每条记录都带 `persisted:false`**——含义是「还在等写盘」，不是失败；并且真机上乐观锁之外一定会带 `persistState` 快照。v1.22.0 的 `TodoIntakeDrawer.saveChecked` 与 `TodoBoardPage.persist` 都把 `persisted === false` 当成了写盘失败（前者更把它算成「没存上」，不把草稿移出 savedIds）。预览 mock 恒回 `persisted:true`，所以 E2E 没暴露。
- 修复（新增 `src/utils/saveOutcome.ts`）：`classifySaveResult(res)` 统一翻译回包——`saved` 看是否返回记录本体（null 为没入库）；`conflict` 看 `res.conflict`；真实写盘失败只看 `persistState.ok === false`（带 `lastError` 作原因，主进程会自动重试）。`TodoIntakeDrawer` 用它判定成败：记录已入库就计入 `savedIds` 并移出草稿，仅在 `diskFailed` 时弹 warning「已保存 N 条待办，但写盘失败：…（程序会自动重试，先别关软件）」；`TodoBoardPage.persist` 改为返回 `{ rec, diskFailed, message }`，编辑保存 / 快速记一条 / 改状态统一用 `savedToast()`：正常走 success，`diskFailed` 走 warning 并带原因（不再被后面的 success toast 覆盖）。未改主进程 IPC / store 契约，未改数据库结构（仍 13），未新增依赖 / 网络请求。
- 测试：`scripts/test-todo-intake-ui.cjs` 27 → 39 项（新增 `classifySaveResult` 口径：刚保存完 persisted=false+pending=true 算成功、真失败 ok=false 带原因、冲突、null、mock 回包；并真起临时 SQLite 库验证 `store.save()` 即时回包为 `persisted=false / pending=true`、记录已在库、约 650ms 后 pending=false）；`scripts/test-todo-board.cjs` 66 → 67 项（看板改用同一判定、写盘失败提示文案受测）；同步去掉两处源码断言对旧口径的依赖。全量 `npm test` 见 README 测试基线。
- 文档与发版：新增 `scripts/release-notes/v1.22.1.md`；README 当前版本与测试基线、本文件顶部与 §2 状态表、§9.2 同步；`package.json` / `package-lock.json` 升到 `1.22.1`。打包与发布实测见 §2 的 Release 行。
- 已知边界：同一种误读还存在于 v1.22.1 之前就有的 `ReportPage.tsx`（回归对比建缺陷的软提示）与 `DataPoolCard.tsx`（存入数据池的 warning），本轮按最小改动未动它们，留待单独确认；drag 等其余未重测项沿用 v1.22.0 结论。

**v1.22.0（新增「识别建待办」：粘贴群聊 → 本地规则拆草稿 → 核对后保存；待办类型扩三档）**：

- 背景：v1.21.0 验收后用户提了两个设想：兼容接入 TAPD / JIRA、粘贴一句话识别建待办。本版只做后者；用真实群聊里 6 条提测通知校对后确认口径：不做「是不是待办」过滤，粘进来的默认都建、默认全勾，字段可改可删；类型扩成 需求 / 测试任务 / 其他工作；相对日期以识别当天为基准；手动创建收进窗口左下角，返回识别保留粘贴文本。TAPD / JIRA 仍留在 §9.1 待办。
- 识别内核（新增 `src/utils/todoIntake.ts`，670 行，纯本地规则、零网络、零依赖、零副作用）：拆消息按行、去 `@` 前缀、丢时间戳行（必须带时分，避免误杀「2026-12-30 前要测完」）、丢纯客套（好的收到 / 谢谢 / 👍 等）；类型：原话含「需求」（不含「需求方」）→ 需求，其余默认测试任务，「其他工作」不自动判；优先级：急话或线上 → 高，「有空 / 抽空 / 不急 / 方便的时候」→ 低，其余中（高 > 线上 > 低 依次判定）；截止日期：显式年月日 / 月日（今年已过取明年）/ N 号、本周 / 下周 / 周末（取周日）、N 月底 / 这个月 / 下个月（取月末）、今天 / 明天 / 后天 / 周几；「有空 / 尽快 / 不急」不设日期，紧跟「发版了 / 上线了」的过去事件不算截止；同句多个时间取带截止语义的优先、其次更早；基准日 = 识别当天本地日期，周一为一周开始；标题按提测句式提炼、环境进括注、认不出取原话第一句（≤40 字）；项目 / 对接人只认显式标签（`【…】` 开头前缀、`项目：`、`对接人：`），参考链接取第一个 http(s)；说明保留原话。每个字段带 `basis` 依据文案。
- 抽屉（新增 `src/components/TodoIntakeDrawer.tsx`）：看板「新建待办」打开识别抽屉；粘贴 → 识别 → 草稿卡默认全勾；每卡九字段可改，可取消勾选 / 不要了 / 再拆一条（按标点拆，拆不出就复制一条待填）；`<details>` 展开「识别依据」；底部「保存勾选的（N）」只保存勾选项、状态归「待办」，`saveRecord` 成功 toast「已保存 N 条待办」；未保存不落库（草稿只在组件内存，离开看板页面即丢）；左下角「手动创建」切空白表单，「返回识别」保留粘贴文本与草稿。
- 数据与页面：`shared/collections.js` 的 `kind` options 加「测试任务」（默认仍「需求」）、desc 更新；`src/pages/TodoBoardPage.tsx` 「新建待办」改开识别抽屉，副标题、`KINDS`、类型筛选同步三档；`src/styles/14-todos.css` +170 行（识别抽屉 / 草稿卡 / 类型标签色等），重拼 `src/styles.css`；`src/mockApi.ts` 预览种子 8 → 9（加一条「测试任务」示例，正式包不写）。未改数据库结构（仍 13）、未新增 IPC / 依赖 / 网络请求。
- 测试：新增 `scripts/test-todo-intake.cjs` 91 项、`scripts/test-todo-intake-ui.cjs` 27 项并登记进 `scripts/lib/suites.cjs`；`scripts/test-todo-board.cjs` 同步三档与种子。全量 `npm test` **154 套件 / 13389 项**（13383 通过 + 6 项显式跳过，2026-12-30 实测 136.4s）；`npm run check` 0 错 0 警；`dist/preview` 真实浏览器 E2E 47/47（空粘贴提醒、6 条提测通知 + 1 条需求识别出 7 张草稿、相对日期换算到 2027-01-10 并带出项目 / 对接人 / 链接、取消与重新勾选、再拆一条 7 → 8、删两张回到 6、改标题与优先级、保存 6 条后待办列 4 → 10、新卡片仍只读查看、手动创建与返回识别保留文本，全程无 console 报错）；`tsc --noEmit -p tsconfig.preflight.json` 全库仍有 24 条历史报错（Markdown / VarsEditor / AI 面板 / mockApi 等），待办相关文件 0 条。
- 文档与发版：新增 `scripts/release-notes/v1.22.0.md`；`README.md` 当前版本、测试基线、需求待办功能地图更新；`docs/接续指南.md` 状态表与 §9 同步（识别建待办移入已修，TAPD / JIRA 保留待办）；`package.json` / `package-lock.json` 升到 `1.22.0`。打包与发布实测见 `docs/接续指南.md` 的 Release 行。
- 未验证 / 已知边界：浏览器 E2E 跑在预览数据上（mockApi 内存），真实 Electron 窗口的磁盘落盘本轮未重测；真实鼠标拖拽沿用 v1.21.0 结论未重测；识别是规则版，口语绕弯会认不出或只认出部分字段；TAPD / JIRA 未接入。

**v1.21.0（新增「需求待办」看板：四列 + 九字段 + 点卡只读、编辑才可改）**：

- 背景：用户 2026-12-30 提出“想增加一个需求待办看板，用来归纳待办的需求和其他测试以外的工作业务”，先出规划方案与原型确认，再落地；明确「点卡片默认查看、各字段只读不可编辑，点编辑按钮后才能改」。
- 数据层（`shared/collections.js`）：新增第九个集合 `todos`（`group: '资产'`、`noFavorite`、标题字段 `title`、`headerActions`），九个字段按顺序：`title` 标题（必填）、`kind` 类型（需求 / 其他工作）、`status` 状态（待办 / 进行中 / 等待中 / 已完成）、`priority` 优先级（高 / 中 / 低）、`dueAt` 截止日期（`date`）、`project` 所属项目 / 业务线、`requester` 需求方 / 对接人、`link` 参考链接（仅 http/https 可点）、`note` 说明 / 备注。列就是四列，不加「已取消 / 阻塞」，阻塞信息写「等待中」+ 备注。
- 页面（新增 `src/pages/TodoBoardPage.tsx`，918 行）：四列看板，列头有圆点、数量、说明；页头统计「共 N 项 · 未完成 N 项 · 逾期 N 项」随筛选更新。截止口径 `dueInfo`：已完成不标；到期日在今天之后显示「还有 N 天」；今天显示「今天到期」；昨天及更早显示「已逾期 N 天」并给卡片红色左边；截止空显示「未设截止」。筛选：关键字（标题 / 项目 / 对接人 / 说明）+ 类型 + 优先级 + 项目 + 只看逾期；空结果给空态与「清空筛选」。快速记一条：待办列顶部输入回车或点加号，生成 `服务端默认`（待办 / 需求 / 中优先级）卡片。卡片操作：「完成」按钮、`移到 ▾` 菜单（到各列，可键盘）、HTML5 拖拽换列（合成 DragEvent 已测，真实指针未测）。抽屉：点卡片打开只读面板，标题下为状态 / 优先级 / 类型标签，字段逐项只读列出，底部「删除 / 关闭 / 编辑」；点「编辑」才渲染 `Form`（九字段，标题必填，日期 `DatePicker` → `YYYY-MM-DD`），「保存」走 `api.saveRecord` 并带 `tags` / `favorite` / `baseUpdatedAt` 乐观锁，失败 `CONFLICT` / `STALE` 时关抽屉让用户重看，不能拿旧值覆盖；「取消」回只读并重置表单；`Form.useWatch` / `useEffect` 同步避免残留上次输入。只读抽屉里没有任何输入控件。
- 样式（新增 `src/styles/14-todos.css` 533 行，重拼 `src/styles.css` 14 片段 / 11862 行）：看板四列 `grid` 等高、窄屏（<892px）横向滚动；逾期红、今天到期金、「只读」pill、拖拽高亮 `.todo-col--over`、已完成列 `.todo-col--done`、`.todo-col--dragging` 等，全部用现有主题令牌。
- 接线：`src/App.tsx` 两处（`route.type === 'collection' && route.key === 'todos'` 与 `case 'todos'` 都落到 `TodoBoardPage`，旧跳转/快捷窗不漏）；`src/route.ts` 加 `{ type: 'todos' }`；`src/components/Sidebar.tsx` 把「需求待办」排到资产组第一位（不改 `COLLECTIONS` 顺序、不改 `HOME_KEY`），按 `todos` 路由或集合 key 都高亮；`src/icons.tsx` 注册 `CheckSquareOutlined`。未新增 IPC / 依赖 / 迁移。
- 测试：新增 `scripts/test-todo-board.cjs` 66 项（todos 契约、`toData` / `dueInfo` / `isOverdue` / `isWebLink` / `isValidYmd` 纯逻辑真跑、只读/编辑源码契约、乐观锁保存、接线与样式聚合）并登记进 `scripts/lib/suites.cjs`；`scripts/verify-asar.cjs` 集合数 8 → 9 且必须含 `todos`；`scripts/test-gui-smoke.cjs` 的 `expectedRoutes()` 镜像资产组首位 `需求待办`；`scripts/test-quick-palette.cjs` 的 `ORDER` 收尾断言改为 `14-todos.css`；`src/styles/14-todos.css` 在 `scripts/build-styles.cjs` 的 `ORDER` 末尾登记。`test-gui-smoke` / `verify-asar` / 预览 E2E 仅在本轮手工跑，未走 env 档重跑。
- 验证：全量 `npm test` 152 套件 / 13271 项（13265 通过 + 6 项显式跳过，2026-12-30 实测 135.3s）；`npm run check` 0 错 0 警（脚本 180 个，含当日临时脚本）；`build:renderer` / `build:preview` 退出码 0；`dist/preview` 真实浏览器 E2E 41/41（只读查看、编辑保存、取消不落库、空标题拦截、删除进回收站、快速添加、完成 / 移到 / 合成拖拽、搜索 / 类型 / 优先级 / 项目 / 只看逾期 / 空态清空，全程无 console 报错）；`tsc --noEmit -p tsconfig.preflight.json` 相关文件零报错（唯一一条是既有的 `src/mockApi.ts(1325,33)` `require` 报错）。
- 文档与发版：`scripts/release-notes/v1.21.0.md`、`README.md`（当前版本、测试基线、入口数 22 → 23、功能地图加需求待办）、`docs/接续指南.md` 状态表与 §9 同步；`package.json` / `package-lock.json` 升到 `1.21.0`。打包与发布实测见 `docs/接续指南.md` 的 Release 行。
- 未验证 / 已知边界：真实鼠标指针拖拽（无头 Chromium 模拟鼠标未触发原生 `dragstart`，只验了合成 `DragEvent` 的处理器与写库）；真实 Electron 窗口的磁盘持久化（预览走 mockApi 内存）；窄屏仅 CSS 契约断言。正式安装包首次打开为空看板（8 条示例数据只在 mockApi / 预览里）。

**v1.20.0（账号备注/标签不再二选一 + 用途重名软提醒）**：

- 背景：用户问「账号的用途和标签是不是定位重复」。评审结论：用途是生成配置与登录时用的键名（`accounts.<用途>`），标签只是可复用的分类展示，两者不合并、不删；但编辑态里备注与标签互相禁用的老限制没必要，且用途重名一直没人提醒。用户 2026-12-28 确认按这个方向做，随后要求发版。
- 编辑表单（`src/components/AccountsEditor.tsx`）：备注输入框不再因「已选标签」禁用，标签下拉不再因「已写备注」禁用，两样可同时填；标签 placeholder 改为「选或新建标签（可多个）」；原「二选一」注释改写为说明两者可并存。只读视图与数据层原本就支持并存，未改。
- 重名口径唯一事实源（新增 `shared/accountLabels.js`）：`accountUsageOf` 取用途去首尾空格；`accountKeyOf` 有用填写用途、没填退回账号名（与生成时 `accounts.<键>` 一致）、都空返回空串不参与查重；`duplicateAccountKeys` 按首次出现顺序返回 `[{key,count}]`，全是空白的刚添加行不误报；`duplicateAccountKeysHint` 无重名返回空串，有则点名哪个用途重了几次、说明 `accounts` 段会出现同名键、登录按用途名只命中一个、建议改不同的用途名（措辞是提醒不是禁止）。
- 编辑时（`AccountsEditor`）：有重名才在账号卡片下方渲染 `.account-dup-hint`（`role="status"`、警告图标 + 文案 + 「（不拦你保存）」），没重名 / 空行不出现；样式加在 `src/styles/03-pages.css` 并重拼 `src/styles.css`。
- 保存后（`src/components/RecordForm.tsx`）：每个 accounts 字段在 `dropEmptyAccounts` 之后用 `parseAccounts` + `duplicateAccountKeysHint` 查重，命中则收集；`api.saveRecord` 成功后先 toast「已保存」/「已新增」，再逐条 `toast(h, 'warning')` 追加黄色提醒，不提前 return、不拦保存。
- 生成时（`shared/configGen.js`）：账号段改用 `accountKeyOf(it) || 'account'` 作为键（原来手写 `label || account`，行为不变）；`duplicateAccountKeysHint(accItems)` 有提示则 push 进 `warnings`，照常 `ok: true`、两份账号照常写出；`ConfigPage` 原本就展示 `yamlResult.warnings`，未改。
- 测试：新增 `scripts/test-account-labels.cjs` 63 项（纯函数正反例、真实 `generateConfig` 重名/不重名/无用途/单条、编辑表单源码断言、真实 React + antd 服务端渲染 AccountsEditor 核对提示与禁用状态、序列化/解析保留两样）；`scripts/test-accounts.cjs` 原断言「备注填了则标签禁用 / 标签选了则备注禁用」改为断言「不再禁用」；`scripts/test-dialog-width.cjs` 白名单行号 `RecordForm.tsx:883 → 889`（表单增行导致漂移）。
- 文档与发版：`scripts/release-notes/v1.20.0.md`、README 当前版本与测试基线、`docs/接续指南.md` 状态表同步。全量 `npm test` 151 套件 / 13197 项（13191 通过 + 6 项显式跳过，本机实测 148.7s）；`npm run check` 0 错 0 警；`build:renderer` / `build:preview` 退出码 0；打包与发布实测见 `docs/接续指南.md` 的 Release 行。

**v1.19.3（AI 定位建议提示词升级：角色 → 锚定名称 → 范围，别带测试数据）**：

- 背景：借鉴「意图定位」里 role + 可访问名 + 范围的思路，做一次只改提示词的小步改进；不新增能力、不改界面和校验。用户 2026-12-28 验收后要求先发一版，故单独发 v1.19.3。
- 系统提示词（`shared/aiPrompts.js` 的 `LOCATOR_SYSTEM_PROMPT`）：新增「怎么挑定位特征（按这个顺序想；只写 css 或 xpath 两种）」6 条——①先认角色（原生标签或显式 `role` 属性）；②再认名字（可见文字 / `aria-label` / `<label for>` / `title` / `alt` / `name`，整段锚定，例 `button:text-is("立即登录")`、`//button[normalize-space(.)="立即登录"]`）；③名字太通用就用最近的稳定祖先容器收范围（如 `form#login …`、`//div[@role="dialog"]//…`）；④别带测试数据（手机号、姓名、身份证号、订单号、金额、日期、随机串不能当定位特征；除数据外没有稳定特征就不给这条）；⑤位置序号不当主定位（`(//button)[2]`、`:nth-child(3)`）；⑥每条候选在片段内唯一命中，不唯一别给。`reason` 要求点明角色、名字、范围；结尾语气改为「语言：中文。语气：同事之间说话，短句。」硬性禁令 5 条不变（仍只收 css / xpath，不许 getBy、链式、`>>`；`:text-is()` / `:has-text()` 是平台原本就认的 CSS 扩展）。
- 没有改的：输出 JSON 结构与解析器、候选数量、`AiLocatorPanel` 的三道采纳校验（`found === 1 && visible === true && !inIframe`）、脱敏、IPC（仍 158）、数据库结构（仍 13）；其余 8 条 AI 能力提示词未动。
- 测试：`scripts/test-ai-locator.cjs` 238→254 项（新增 16 条：13 条提示词正则断言 + 3 条用真实 `parsePwSelector` 对账 `:text-is` / `:has-text` 写法可解析）。
- 文档：`docs/AI功能说明.md` §3 的 SYSTEM 摘要改成真实 prompt 口径、加「2026-12-28 提示词更新」说明并更新采纳示例；README 当前版本 v1.19.3 与本机实测基线；`docs/接续指南.md` 状态表同步；新增 `scripts/release-notes/v1.19.3.md`。
- 验证：全量 `npm test` 150 套件 / 13134 项（13128 通过 + 6 项显式跳过，本机实测 136.5s）；`npm run check` 0 错 0 警（177 脚本）；`build:renderer` / `build:preview` 退出码 0；打包与发布实测见 `docs/接续指南.md` 的 Release 行。

**v1.19.2（文案与安全收尾：说明对齐界面 + 导出边界说清 + "发一次"原因常显 + 目录设置校验）**：

- 背景：2026-12-28 从「小团队唯一测试人员、轻量维护」视角做完整体评审后，先落地风险最小的一组收尾：不新增入口 / AI 能力 / 集成，只修说明、补可见反馈、收掉最后一个安全待办。
- 文档对齐：`README.md` 修正「不装任何数据库驱动」的误导（改为不连接公司业务数据库，平台本地数据用 SQLite）；许可证从 package.json 的 MIT 改为 UNLICENSED，与 README「未声明开源许可」统一；README 文档索引补 `脱敏收敛建议.md`；`docs/接续指南.md` 修正版本 / 测试数 / SCHEMA_VERSION / IPC 方法数 / IPC 域数量 / 集合数量 / 文档清单，命令区不再写死过期测试数，§9 改成「待办 / 已修 / 不做」三态并移出已修项，补本版修复的目录校验。
- 应用内设置指引：用例 / 知识库 / 测试笔记 / 压测脚本 / JMeter / 项目代码的报错或空态提示改为真实分区名（目录配置 → 测试用例 / 知识库 / 测试笔记 / 压测脚本 / 项目代码；开发环境 → JMeter），覆盖 `CasePage`、`JmxPage`、`NotesPage`、`KnowledgePage`、`CodeScanPage`、`CodeRunnerPage`、`ScriptTemplatesDrawer`、`ScriptGenPage` 注释、`shared/runners.js`、`electron/jmeter-run.js`、`electron/shared-helpers.js`、`ipc-jmx` 注释。
- 导出说明与回执：设置页不再说「JSON 用来搬家」，明确 JSON 只导集合记录 + 关联 + 选项，不含用例通过状态、执行明细、AI 配置和 PIN；完整回滚 / 换机用 `.db`（本机密码需重录）；各按钮 Tooltip 同步；README 补「导出怎么选」；集合页 / 设置页普通导出回执显示命中脱敏字段数，含明文密码导出单独警告且不冒充已脱敏。
- 「发一次」原因常显：`RecordDetail` 在按钮置灰时把 `sendTarget.reason` 常显在按钮旁（可聚焦、`role="status"`、`aria-describedby` 关联），Tooltip 保留；**只认绑定站点、不跟随当前环境**的安全规则未改。`06-api-send.css` 加 `.api-send-action` / `.api-send-reason` 并重拼 `src/styles.css`。
- 目录设置校验：`settings:set` 对 `DIR_SETTING_KEYS`（workspaceDir / casesDir / jmxDir / reportDir / allureDir / kbDir / notesDir / projectDir）复用 `isForbiddenScanRoot`，盘符根 / Windows 等系统目录 / 指向它们的目录联接整键拒绝（`FORBIDDEN_DIR`），不写库、不触发工作区派生与建目录；空串仍放行；普通目录与同一 patch 里的其它键照常保存。
- 测试：`test-security.cjs` 226→235（新增 8.3 目录键拒绝 / 不落库 / 不派生 / 正例 / 混合 patch），`test-api-send.cjs` 241→245（常显原因 / 可聚焦 / aria-describedby / 样式聚合），`test-io-tooltip.cjs` 22→27（导出边界文案与脱敏回执），新增 `test-doc-alignment.cjs` 26 项（版本 / 许可 / 文档 / §9 三态 / 旧设置路径清零 / 目录校验接线）。
- 验证：unit **150 套件 / 13088 项**（13076 通过 + 12 项显式跳过，113.0s）；`npm run check` 0 错 0 警（176 脚本）；不改数据库结构（仍 13）、不改 IPC 方法数（158）、不改脱敏引擎与 AI / MCP 行为。

**v1.19.1（修复文本框里连续三个星号 `***` 的「中间凸起来」：Cascadia Code 的 `***` 连字，给文本框关掉连字）**：

- 反馈：在数据脱敏输入框里输入正好 3 个 `*`（如 `loginName:12***3456@qq.c***`）时中间那颗星看着抬高/凸起，4 个以上正常。
- 根因：`textarea.code-area` 字体栈首位 Cascadia Code 带编程连字（OpenType `calt`），**正好三个连续星号 `***`** 会被替换成一个连字字形（中间一颗抬高）；4 个及以上不触发。这是字体已知行为（microsoft/cascadia-code#211 官方答复 It's a ligature, a feature of this font；microsoft/terminal#9522；JetBrains Mono 同类 #2061），不是输入内容或布局 bug；本机（构建环境）只装了 Consolas，没有 Cascadia Code，所以本地肉眼复现不出。
- `src/styles/03-pages.css` 的 `.code-area, .code-area textarea` 规则新增 `font-variant-ligatures: none !important;` 与 `font-feature-settings: 'liga' 0, 'calt' 0 !important;`（关闭标准连字 + 上下文替代，`***` 连字走 `calt`）；字体栈不动。作用范围是全部 `.code-area` 文本框（脱敏输入/输出、Base64、URL 编码、时间戳、哈希、正则测试区等），代码块未动。`src/styles.css` 重拼（13 片段 / 11996 行 / 317.0 KB）。
- 测试：`scripts/test-redact-tool.cjs` 50 → 51 项（新增回归锁：`.code-area, .code-area textarea` 必须含两条禁用连字声明且聚合 `styles.css` 同步；脱敏两个框都带 `code-area` 类）。
- 验证：预览 `getComputedStyle` 实测——脱敏「原文」「脱敏结果」与其它 `.code-area` 文本框均为 `font-variant-ligatures: none`、`font-feature-settings: "calt" 0, "liga" 0`、`font-family: "Cascadia Code", Consolas, monospace`；unit **149 套件 / 13044 项**（13032 通过 + 12 显式跳过，116.2s）；`npm run check` 0 错 0 警（175 脚本）；`test-gui-smoke.cjs` 50/50、0 console/page error。无脱敏逻辑/文案/版式改动。
**v1.19.0（数据脱敏改为分层脱敏：标识保留头尾/域名，凭证仍整段 ***）**：

- 反馈：全打 `***` 太简单粗暴，希望「保留头尾去掉中间」保留一点辨识度（例：手机号 13800138000→138****8000、邮箱 asd@fgh.com→***@fgh.com）。
- 分层口径（只作用于工具箱 `shared/redactTool.js`；**共享引擎 `shared/redact.js` 一字未改**，AI 外发 / 记录导出 / 运行输出 / MCP 仍是整段 `***`）：
  - 标识类部分打码：手机号 11 位保留前 3 后 4（`138****8000`）；邮箱本地部分整体 `***`、保留 `@域名`（`***@fgh.com`）；身份证 18 位保留前 6 后 4（`110101********1234`，末位 X 保留）；账号原始值 len≥6 头 2 尾 2（`zhangsan`→`zh***an`）、len 3–5 头 1 尾 1（`qa_li`→`q***i`、`admin`→`a***n`）、len≤2 整体 `***`。
  - 凭证类仍整段 `***`、不保留任何头尾：按字段名打掉的 password/token/Cookie/Authorization/sessionId/apiKey/…、文本 name=value 凭证、Bearer/JWT、AWS/GitHub/Slack/sk- 令牌、PEM 私钥、带前缀 hex、URL 的 userinfo 与敏感 query 值；URL 主机仍 host-N。
  - 账号位置的值如果是邮箱/手机号/身份证形状 → 交给内容规则按标识形状打（`username: "asd@fgh.com"`→`***@fgh.com`），不再按账号形状二次打码，也不再记 account 命中。
- `shared/redactTool.js`：新增 `IDCARD_RE / PHONE_RE / EMAIL_RE`（与共享引擎同口径）、`partialPhone / partialEmail / partialIdCard / partialAccount / looksLikeIdentifier / maskTextPartial`；`maskTextPartial` 先做三类标识部分打码，再把其余交给 `redact.maskText`（凭证整段 ***、URL 主机 host-N、敏感 query、PEM…）；`maskStringLeaves` / `redactPlainText` 改走它；`maskAccountsInTree` 改为写入部分形状并跳过标识型账号；幂等判定从「纯星号」改成「含 * 即视为已打码」；`ACCOUNT_TEXT_RE` 裸值终止符补上中文标点（`，；。、！？）】」』`），`账号：admin，密码已重置` 现在输出 `账号：a***n，密码已重置`（不再吞后文）；`maskAccountPairsInText` 值与账号形状都走 `partialAccount`，值里含 `*` 跳过（避免把 `***@fgh.com` / `138****8000` 二次打码。导出新增 `partialAccount`、`maskTextPartial`。
- `src/pages/Toolbox.tsx`：数据脱敏卡片底部说明改为「手机号 / 邮箱 / 身份证 / 账号保留一点头尾或域名，方便辨认；密码、令牌、Cookie 这类凭证仍然整段抹成 ***。按规则自动打码，不是万能的…」；工具箱「说明」卡片补一条脱敏形状示例。逻辑/版式未动。
- 测试：`scripts/test-redact-tool.cjs` 38 → **50 项**（+12：标识形状逐项、自由文本里的标识、账号位置是标识不二次打、凭证整段 *** 且不残留头尾、共享引擎 `maskText/maskByName` 仍整段 *** 的回归锁、数字 uid / 中文 / 各长度账号、`partialAccount` / `maskTextPartial` 直接测、文本中文标点与逗号参数、幂等含关账号稿、界面文案）。
- 验证：unit **149 套件 / 13043 项**（13031 通过 + 12 显式跳过，114.8s）；`npm run check` 0 错 0 警（175 脚本）；`test-gui-smoke.cjs` 50/50、0 console/page error。浏览器预览实点（1280 宽）：样例 JSON → `username: "q***i"`、`account: "a***n"`、`password/token/Authorization/Cookie: "***"`、`phone: "138****8000"`、`email: "***@fgh.com"`、`idCard: "110101********1234"`、`callback: "https://host-1:8443/v2/pay?token=***&page=2"`、`note` 订单号/姓名原样；状态「已脱敏 11 处（密钥 5、身份证 1、手机号 1、邮箱 1、主机名 1、账号 2）」+ JSON 徽标；左右文本框仍对齐（x=263/761、y=229、w=482、h=196；操作条 y=435 h=24）。
**v1.18.1（只改外观：工具箱「数据脱敏」卡片版式返工）**：

- 反馈：v1.17.0 的数据脱敏卡片左右不对称、七歪八扭。根因：右列顶上有一行摘要（min-height 24 + margin-bottom 6）把右列文本框和按钮整体顶低约 30px；两个 textarea 都用 autoSize，内容一长一短时高度不一致；底部左列三个控件、右列一个按钮，视觉重心歪。
- `src/pages/Toolbox.tsx` 脱敏卡片重排（不动任何脱敏逻辑/开关行为/文案口径）：外加深色类钩子 `redact-card`；两列各一个 `.redact-pane`，内部统一为「`.redact-pane-head` 标签行（左列：原文 + 只在本机处理；右列：脱敏结果 + 闲置时「结果会显示在这里」/ 出结果后「JSON · 2 空格缩进」或「按文本规则替换命中片段」）→ `.redact-area` 固定 `rows={9}` 的文本框（去掉 autoSize）→ `.redact-bar` 操作条（左：一键脱敏 / 清空靠左、账号类也打码靠右；右：复制结果靠左、「确认无误再贴出去」靠右）」。摘要 / 「已识别为 JSON · 输出仍是合法 JSON」徽标 / 闲置提示 / 未命中提示挪到两栏下面的 `.redact-status`（`aria-live="polite"`）独立一行，不再顶偏右列。
- `src/styles/03-pages.css` 重写 `.redact-*` 块：`.redact-grid` 两栏 `align-items: stretch`（≤1180 单栏）；`.redact-pane` flex 列；`.redact-pane-head` 固定 `height: 22px; margin-bottom: 6px; line-height: 22px`；`.redact-area` 固定 `height: 196px !important; min-height: 196px !important; resize: none !important;`（≤720 同步缩到 168px）；`.redact-bar` `min-height: 24px; margin-top: 10px`；`.redact-bar-hint` / `.redact-toggle` 靠右（`margin-left: auto`）；`.redact-status` 独立一行带 `border-top: 1px dashed var(--line-card)`；字号统一用 `var(--fs-sm)`（12px）替代 11px 的 `--fs-xs`；颜色全部走 tokens（`--success-text` / `--primary-soft` / `--primary-text` / `--text-body` / `--muted` / `--line-card`）。`src/styles.css` 重拼（13 片段 / 11987 行 / 316.4 KB）。
- 测试：`scripts/test-redact-tool.cjs` 33 → 38 项（+5 条版式护栏：两列部件各 2 个、两个 textarea 都不用 autoSize 且固定 rows=9、摘要/徽标/闲置提示不在 `.redact-grid` 内、CSS 固定几何（head 22 / area 196 不可拖拽 / bar 24 / grid stretch）、toggle 与 bar-hint 靠右 + status 虚线 + 720 窄屏 168px）；卡片标题断言放宽到允许 `redact-card` 钩子类。
- 预览实测几何（1280 宽）：空态 / JSON 结果 / 长 JSON（输入 scrollHeight 278 > clientHeight 194，框内滚动）三种状态，左/右文本框均为 x=263/761, y=240, w=482, h=196；两条操作条 y=446 h=24；两条标签行 y=212 h=22；1120 宽两栏退单栏，两块文本框同宽 846、高 196，无横向溢出。输入改动清旧结果、无命中 `.redact-summary.no-hit`、JSON 命中摘要与徽标均验过。
- 验证：unit **149 套件 / 13031 项**（13019 通过 + 12 显式跳过，115.6s）；`npm run check` 0 错 0 警（175 脚本）；`test-gui-smoke.cjs` 50/50、0 console/page error。无脱敏逻辑/其它卡片改动。
**v1.18.0（第三梯队四个小工具：被谁引用 · 环境对比与体检 · 测试数据池 · 数据体检）**：

- **被谁引用**：新增 `shared/backRefs.js`（`supportsRefs / collectRefs`，纯函数；关系：apis→关联用例/流程模板/执行记录/缺陷记录、pages→流程模板、sites→接口记录/缺陷记录、runs→缺陷记录；id 全等、坏 JSON 不抛）+ `src/components/BackRefsPanel.tsx`（按需取数、各自容错、过期保护、ErrorBoundary；点击用例走 `onOpenCase`，其它记录 `onNavigate({type:'collection',key,focus:{kind:'record',collection,id}})`；无引用/部分来源失败都有诚实文案）；`CollectionPage` 的 `detailProps.extraBody` 保留 RunReportSummary 条件并追加 `<BackRefsPanel record={detail} onNavigate={onNavigate} onOpenCase={onOpenCase} />`；`src/styles/10-backrefs.css`。
- **环境对比 / 体检**：`shared/envCheck.js`（`diffSites` 7 行字段对比，账号只显示「密码已设置/未设置」、变量 secret 恒 `***`、顺序无关、密码明文不进输出；`envHealth` 9 条静态规则 missing-url/missing-base/bad-url/host-mismatch/no-accounts/no-default/empty-password/empty-secret-var/dup-base；`connectTargetOf` 等）+ `src/components/EnvCompareButton.tsx`（自包含 Button「环境对比 / 体检」+ Modal，Segmented 两页签：对比表（只看差异 Switch、相同行降权/不同行高亮、N 个字段不同）、体检（逐站问题 + 「检测连通」按钮只在手点时 `api.sendApi({method:'GET',url})`，结果只留 state，不写库））；`CollectionPage` 页头 actions 仅 `conf.key === 'sites'` 时渲染 `<EnvCompareButton />`；`src/styles/11-envcheck.css`。未编造「最近改密时间 / 上次验证结果」两项无数据来源的检查。
- **测试数据池**：`shared/collections.js` 新增 `datasets` 集合（name「数据池」，资产组，icon LayoutOutlined，desc 19 字，noFavorite；字段 name/columns/rows/caseRef/runRef(link→runs)/note，columns/rows 为 textarea 且 hideInForm+formHidden+hideInDetail 并受主进程 256KB/字段、1MB/条字节闸约束）；`shared/dataPool.js`（`LIMITS / utf8Bytes / encodeDataset / decodeDataset / toCsvText / summaryOf`，上限名称 80、列名 64、列数 100、行数 5000）；`src/components/DataPoolCard.tsx`（列表卡片 + `DataPoolSaveModal`）；`src/pages/DataTool.tsx`（多字段模式「保存为数据池」按钮与 `multiPartial` 完整性判定；`putMultiRows` 支持 `opts.sig`；载入用列名重建字段 + 占位类型提示；复制 CSV → `api.copy` → toast；删除 Popconfirm → `api.removeRecord` 移回收站并可恢复）；`src/styles/12-datapool.css`。
- **数据体检**：`shared/dataHealth.js`（`auditData({records,links,now})` → `{total,counts,groups}`；五组 dupApis / orphanLinks / orphanRefs / emptyFields / staleRuns；每条带 `collection/recordId/nav`；坏输入不抛、不改入参）；`src/components/DataHealthCard.tsx`（点击才扫：`api.records` 8 个集合 + `api.linksAll()`，`Promise.allSettled` 容错；truncated 顶部提醒；概览 + 分组 + 「去看看 →」`onNavigate` 跳转；0 命中绿色「数据很干净」；只读不写库）；`src/pages/Toolbox.tsx` 加「数据体检」整行宽卡片并接 `onNavigate`；`src/App.tsx` `toolbox: () => <Toolbox onNavigate={setRoute} />`；`src/styles/13-datahealth.css`。
- **基础设施**：新增只读 IPC `links:all`（`store.js` `links.all()` + `ipc-links.js` handler + `preload.js` + `mockApi.ts`；业务方法 157→158，含 rpc:invoke 159；test-ipc-unique / test-security / test-ai-v2 计数断言同步）；`scripts/build-styles.cjs` ORDER 扩为 13 片段（新增 10-backrefs / 11-envcheck / 12-datapool / 13-datahealth），`src/styles.css` 重拼（13 片段 / 11912 行 / 314.0 KB）；`scripts/test-bundle.cjs` `APP_BUDGET_BYTES` 2.25→2.45 MB（实测入口+全部 chunk 2.27 MB，超 2.25 约 1.1%，属四功能组件正常增长）；`scripts/verify-asar.cjs` 集合数 7→8；`test-quick-palette` 的 ORDER 断言改为新四片段都在且 13-datahealth 收尾；`BackRefsPanel` 的 onNavigate 统一用 `OnNavigate` 类型；`EnvCompareButton` 的对比表加 `jmx-table` 类（满足 test-table-hover 全站 `<table>` 口径）。
- 测试：新增 `scripts/test-backrefs.cjs` 58 项、`scripts/test-env-check.cjs` 63 项、`scripts/test-data-pool.cjs` 143 项、`scripts/test-data-health.cjs` 59 项，并登记 `scripts/lib/suites.cjs`（unit 145→149 套件）。
- 验证：unit **149 套件 / 13026 项**（13014 通过 + 12 显式跳过，112.7s），selfcheck 0 错 0 警（175 脚本）；`test-gui-smoke.cjs` 50/50、0 console/page error。浏览器预览实点：工具箱数据体检 → 1 处（优惠券服务-待配置 缺 url/baseUrl）→「去看看」跳网站管理并开详情（底部「被谁引用 1 处 · 接口记录 1 · 查询订单详情」）；打开「查询订单详情」→「被谁引用 1 处 · 流程模板 1 · 接口流程-1125」→ 点它跳流程模板并开详情；网站管理「环境对比 / 体检」对比 7 个字段不同（账号只显示密码已设置、token=***）、体检显示主机不一致与缺地址/无账号、「检测连通」mock 返回 `HTTP 200 · 128 ms`；测试数据多字段生成 4 列×5 行 → 保存为数据池（名称/关联用例/备注）→ 卡片出现 → 载入恢复 5 行 → 复制 CSV toast 正确 → 删除 Popconfirm 后回空态、侧栏资产组出现「数据池」；预览全程 console error 0。
**v1.17.0（工具箱「数据脱敏」：粘贴 JSON / 日志 / cURL 一键打码 · JSON-aware · 账号类默认打码可关）**：

- 背景：用户提出在工具箱加数据脱敏（粘贴带账密 + token 的 JSON 一键脱敏）。盘点发现 `shared/redact.js` 已有成熟引擎（AI 外发 / 导出 / 运行输出在用），但没有手动粘贴入口；实测直接对 JSON 文本跑 `maskText` 会因 `Authorization: "Bearer xxx"` 正则吞掉结尾引号/括号导致输出不是合法 JSON，且 `username/account` 不算密钥默认不打码——三点决定了这一版的结构。
- 新增 `shared/redactTool.js`（纯函数，只 require `./redact.js`）：`redactPasted(input,{maskAccounts})` → `{ok,kind:'json'|'text'|'empty',value,hits,count,summary}`。JSON（parse 成对象/数组，去 BOM）走结构分支：`maskAccountsInTree`（账号类键名且原始值为字符串/数字 → `***`，不抹对象型 user）→ `redact.maskByName`（password/token/accessToken/refresh_token/Cookie/Authorization/sessionId/apiKey/…）→ `maskStringLeaves`（每个字符串叶子跑 `maskText`：手机号/邮箱/身份证/JWT/URL 密钥参数等）→ `JSON.stringify(…,null,2)`，输出保证是合法 JSON；纯文本分支 `maskText` + `maskAccountPairsInText`（`username=…` / `"username":"…"` / `账号：…`，名字边界不误伤 myusername / loginUrl；值已 *** 不再命中）。幂等；空入参 kind=empty；原始入参不动。
- 账号类清单只在工具内：username / userName / user_name / loginName / login_name / login / account / accountName / account_name / user / uid / 账号 / 帐号 / 用户名 / 登录名 / 登录账号（归一后比较）；**不改全站 secretWords 口径**。
- `shared/redact.js`：`KIND_LABEL` 追加 `account: '账号'`、`KIND_ORDER` 末尾追加 `'account'`（既有规则与顺序不动）→ summarizeHits 输出如 `已脱敏 7 处（密钥 4、手机号 1、邮箱 1、账号 1）`。
- `src/pages/Toolbox.tsx`：新增「数据脱敏」整行宽卡片（`.tool-card.wide`）—— 左 textarea（aria-label 要脱敏的原文）→「一键脱敏」/「清空」/「账号类也打码」Switch（`redactAccounts` 默认 true，切换即按新开关重算）；右结果区（`.redact-summary` 命中摘要 + `已识别为 JSON · 输出仍是合法 JSON` 徽标 + 只读 textarea + 复制结果）。输入一改清旧结果；空输入 toast；无命中 summary 显示「未发现需要脱敏的内容」且不弹绿色成功 toast；底注「按规则自动打码，不是万能的…只在本页内存里」。说明卡片补一条纯本机。
- `src/styles/03-pages.css`：追加 `.redact-grid`（两栏，≤1180 退单栏）、`.redact-toggle`、`.redact-summary(.has-hit)`、`.redact-badge`、`.redact-meta`、`.redact-note`；颜色走 tokens；`src/styles.css` 已重拼。
- 测试：新增 `scripts/test-redact-tool.cjs` 33 项并登记 `scripts/lib/suites.cjs`；`test-redact.cjs` 149/149、`test-share-for-model.cjs` 155/155、`test-skin.cjs` 184/184、`test-theme.cjs` 76/76 全过。
- 验证：unit **145 套件 / 12695 项**（12683 通过 + 12 显式跳过，111.3s），selfcheck 0 错 0 警；`test-gui-smoke.cjs` 49/49、0 console/page error。浏览器预览实际点过：样例 JSON 一键脱敏 → 合法 JSON、7 处命中（含账号 1）；关开关 → 账号保留、6 处；再开 → 7 处；文本日志脱敏、清空、改输入清结果、空输入 toast、无命中文案均验。
**v1.16.1（缺陷详情/编辑按原型返工 + 快捷窗跳转后侧边栏分组同步）**：

- 用户实测反馈：① 缺陷详情 / 编辑与原型差太多（直接套了通用 RecordDetail / RecordForm，成了 label 一行值的流水账，还出现「跟随当前环境」「从「接口记录」里选」等不属于缺陷的占位文案）；② 用快捷窗跳到指定模块后，主窗口到了、侧边栏分组却停在旧组（手点过分组标签后尤其容易复现）。
- 新增 `src/components/BugLedger.tsx`（`BugFormModal` + `BugDetailModal`，只给 bugs 用）：编辑 / 新增 860 宽 —— 标题独占一行；严重级 / 状态各一排 `.bug-pill` 胶囊（致命/严重/一般/轻微/建议；待处理/处理中/已修待验/已关闭/不修，默认值从 fields 的 default 读）；三栏下拉 siteId/apiRef/runRef（labels 站点带环境段、allowClear/showSearch、被删记录给占位）；三栏文本 关联用例 / 发现日期 DatePicker(YYYY-MM-DD) / 修复版本；复现步骤与预期继续用 `StepsTableEditor`（规则不变：默认 2 空行、非末行回车下移、末行回车加行并跳、60/40、表下无说明文案）；备注、mode=tags 标签、☆收藏；底栏左删除（Popconfirm）右取消/保存。保存前 `normalizeSteps`，以原 data 打底再覆盖（不丢未知键），走 `api.saveRecord({collection:'bugs', id, data, tags, favorite})`。
- 详情 860 宽：头部标题 + 严重级/状态胶囊（tone 映射 红/橙/紫/灰/蓝/绿）；`.bugdetail-meta` 四栏栅格（发现环境/关联接口/关联执行/发现日期/关联用例/修复版本），空值 `bugShow` → 「—」，关联名用 linkMap；「复现步骤与预期」只读表（`.bugdetail-steps` + `.jmx-table`，table-layout fixed，第二列 60%，空行过滤，无步骤给「还没有写复现步骤」）；备注/标签有才显示；底栏 删除 | 编辑 |「标记为「下一状态」」主按钮（NEXT_STATUS：待处理→处理中→已修待验→已关闭；快进只改 status、以当前 data 打底、tags/favorite 原样、成功 toast + onRecordUpdated）。
- `CollectionPage.tsx`：conf.key === 'bugs' 时详情 / 表单走专属弹窗，其它集合仍走 `<RecordDetail {...detailProps} window />` / `<RecordForm>`；onEdit/onDeleted/onRecordUpdated 复用 detailProps，BugForm 的 tagOptions 取 opts.tags。
- `Sidebar.tsx`：新增 `useEffect(() => { for (const g of groups) if (g.items.some(isActive)) { setPicked(g.label); return; } }, [route])` —— 按 route **对象身份**当依赖（不是 type/key 字符串）：快捷窗跳到同一路由时 setRoute 也传新对象，同样触发；手点分组标签不碰 route，不被拉回。修正了 v1.16.0 只靠 `picked || groupOfRoute` 在 picked 非空后不再跟随路由的问题。
- `src/styles/08-bugs.css`：追加 `.bugmodal`（外壳 padding 清零；覆盖全局 `.ant-modal-body` 的 max-height/overflow，让中段 `.bugform-body` / `.bugdetail-body` 自己滚、头尾常驻）、`.bugform-*`、`.bug-pill`、`.bug-chip-*`、`.bugdetail-*`；颜色走 tokens、不用 rgba/hex 硬编码（蓝色用 color-mix(in srgb, var(--info) 12%, var(--surface))）。聚合 `src/styles.css` 已重拼。
- 预览桩：`mockApi.onQuickSearch` 改为把回调挂到 `globalThis.__ttQuickSearch`（仍返回取消订阅函数），方便浏览器预览手动触发快捷窗走查；`test-quick-palette.cjs` 对应断言更新。
- 集成：`test-dialog-width`（Modal 宽只能四档 → 两个弹窗都用 `DIALOG_W.xl` 860，去掉自造的 880）、`test-table-hover`（只读步骤表挂 `.jmx-table`）适配；新增 `scripts/test-v1161-fixes.cjs` 55 项并登记 `scripts/lib/suites.cjs`。
- 验证：unit **144 套件 / 12662 项**（12650 通过 + 12 显式跳过，113.0s），selfcheck 0 错 0 警；`test-gui-smoke.cjs` 49/49、0 console/page error。浏览器预览实际走查：快速新建 → 编辑（胶囊/三栏/步骤表 3 步）→ 保存 → 详情 → 编辑回写 → 标记为处理中；手点「自动化 / 索引」后快捷窗跳 网站管理 / 报告分析（同路由与跨组），侧栏分组与选中项都正确切换。
**v1.16.0（窄门「发一次」+ 契约结构 diff + 回归对比 + 缺陷台账 + 全局快捷窗）**：

- 需求来源：与用户多轮原型讨论后拍板，四项一起做（"bug 台账以外的其他方案都同意"）；导出方案去掉禅道（专业版 Excel 导入需 xlsx，后续有需求再补），保留 Markdown 清单 / 通用 CSV / Jira CSV。原型图在 `_scratch/prototype-*.html` / `proto-*.png`。
- 批 A 窄门（`electron/api-send.js` + `electron/ipc/ipc-api-send.js` + `shared/schemaDiff.js` + `src/components/ApiSendPanel.tsx` + `RecordDetail.tsx`）：接口记录详情头部加「发一次」（仅 apis、置灰给原因）；渲染层用 `siteId → api.record` 拿站点 `baseUrl || url` 拼相对路径（http(s) 直接用；没绑环境不偷顶），headers 逐行解析（跳 Host / Content-Length、最多 50）、非 GET/HEAD 才带 body；主进程用 http/https 真发，10 秒默认超时（上限 30s）、响应文本上限 1MB 截断、二进制只给提示、不跟随重定向、不写日志；`api:send` 经 router 注册。结果面板在详情正文最上方：状态行 → 本次响应（CodeBlock 带行号，pretty 用 `JSON.stringify(v,null,2)`）→ 结构对比（`# / 行 / 字段路径 / 变化 / 判定`，破坏性 = 删除 / 类型变化；新增字段非破坏；数组 `items[].skuId`；行号来自 `buildLineIndex` 与新响应同一份 pretty 文本）→ 回填（Popconfirm 确认后 `saveRecord({collection:'apis', id, data:{...当前 data, respExample: pretty, respExamplePrev: 旧原文}})`，成功调 `onRecordUpdated` 刷新详情与列表；截断 / 二进制 / 已相同禁用）→ 复制对比结果 → 记入执行账本（手动 Modal：名称 `接口手动验证-<标题>-MM-DD`、kind api、apiRef、result 2xx→ok 否则 bad、scene；确认后 `saveRecord runs`，绝不自动记）。另在 RecordDetail 加 `steps` 只读表（# | 步骤 | 预期结果，空行过滤）。
- 批 B 回归对比（`shared/reportDiff.js` + `electron/ipc/ipc-allure.js` + `ReportPage.tsx`）：`allure:flaky` 返回新增 `diff`（原 `flaky` 算法与结构不动）：至少 2 份解析成功才有；按每份 `tests[].stop` 最大值升序取最早=基准、最新=本次（时间缺/打平退化为传入顺序），带 oldDir/newDir/oldAt/newAt。`diffReports(old,new)` 用 `fullName||name` 配对，failed/broken 算失败、passed 通过、skipped/unknown 其他；同 key 重试取最严（失败>通过>其他）；桶 newFail / fixed / stillFail / newPass / disappeared，桶内 key 码点升序。ReportPage 的 Flaky 视图顶部加两张报告卡、四个数、四组可折叠列表（空组也有一行小字），新增失败行有「建缺陷」（`saveRecord({collection:'bugs', data:{name, severity:'一般', status:'待处理', caseRef:key, note}})`，失败 catch toast 不崩），原 flaky 圆点列表保留。
- 批 C 缺陷台账（`shared/collections.js` 追加 `bugs` + `shared/bugExport.js` + `StepsTableEditor.tsx` + `RecordForm.tsx` + `CollectionPage.tsx` + `BugExportModal.tsx` + `electron/ipc/ipc-bug-export.js` + preload/mockApi 的 `exportBugsFile`）：字段 name/severity（致命·严重·一般·轻微·建议，默认一般）/status（待处理·处理中·已修待验·已关闭·不修，默认待处理）/siteId(link sites)/apiRef(link apis)/runRef(link runs)/caseRef/foundAt(date 默认今天)/fixedIn/steps/note；listFields 5 列，filterField status。`steps` 新字段类型：默认 2 行空行、行号自动、非末行 Enter 只下移、末行 Enter 加行并跳过去、预期格 Enter 也跳下一行、× 删行、＋加一步、粘贴多行拆步；列宽 60/40；保存时 trim 并丢空行；表格下方无说明文案。bugs 的「新增」走**快速新建**（标题 + 严重级，回车即存，另有「保存并继续补充」）。导出清单（仅 bugs 头部按钮）：未关闭（默认，不是已关闭/不修）/ 全部 × Markdown 清单（可附详情附录）/ 通用 CSV（11 个中文列）/ Jira CSV（`Summary,Issue Type,Priority,Description,Labels,Created`，Priority 映射 Highest/High/Medium/Low/Lowest）；CSV 转义 + 保存带 UTF-8 BOM（预览/复制不带）。**未做禅道**。
- 批 D 全局快捷窗（`electron/main.js` + `shared/quickPalette.js` + `QuickPalette.tsx` + `App.tsx`）：托盘「快速搜索  Ctrl+Alt+K」+ `globalShortcut.register('Control+Alt+K')` → `openQuickPalette()`（窗口不存在先 create、最小化先 restore、show+focus、等 `data-tt-palette="ready"` 标记最多 8 秒，再 `webContents.send('palette:open')`；**locked 时只显示窗口不发事件**）；`QuickPalette` 只在解锁后的 AppBody 挂载，订阅 `api.onQuickSearch`，空查询只出模块，多词 AND、不分大小写，记录限 8 条 + more 提示，↑↓/Enter/Esc/点击/IME 组词保护；动作只有「立即锁定」（走 App 的 doLock）。记录跳转带 `focus:{kind:'record',collection,id}`；模块/固定页/工具跳各自路由。
- 集成：preload 新增 `sendApi` / `onQuickSearch` / `exportBugsFile` 与 mock 同步（mock 覆盖 4/4）；`platform/api.ts` 补 `sendApi` / `onQuickSearch` 类型；`detailProps` 加 `onRecordUpdated`；styles 拆出 `06-api-send.css` / `07-report-diff.css` / `08-bugs.css` / `09-palette.css` 并登记 build-styles ORDER；`scripts/lib/suites.cjs` 登记 4 个新套件；IPC 方法 155→157（+ api:send、bugs:exportFile，含 rpc:invoke 为 158），`test-ipc-unique.cjs` / `test-security.cjs` / `test-ai-v2.cjs` 同步数字；`test-detail-placeholder.cjs` 桩表补 `./ApiSendPanel`；`test-skin.cjs`：去掉 palette 的 `backdrop-filter`；`test-theme.cjs`：去掉 06 CSS 的主色回退硬编码；`test-ai-flow-draft-ui.cjs`：新增按钮文案对 bugs 为「新建缺陷」的断言改写；`test-bundle.cjs` 预算 2.15→2.25 MB（四个功能切片，2.19MB 实测，含 metafile 核对记录）。
- 验证：unit **143 套件 / 12607 项**（12595 通过 + 12 显式跳过，112.8s），新增 `test-api-send.cjs` 241、`test-report-diff.cjs` 65、`test-bugs-ledger.cjs` 136、`test-quick-palette.cjs` 119；selfcheck 0 错 0 警（169 脚本）；`test-gui-smoke.cjs` 49/49、0 console/page error。
**v1.15.4（标签删除语义：先查用量再选只移候选或连记录一起清 + 保存只并入本次新加的标签）**：

- 背景：v1.15.3 及以前，设置里删标签只是从候选列表移除，存量记录上的标签原样保留；编辑这些记录保存后旧标签又会被回填进候选。用户拍板改为两段式：删之前先告诉还有多少条在用，由用户选动作。方案见 `_scratch/2026-12-25/` 走查脚本 `walk-tag-remove.cjs`。
- 主进程 `electron/store.js`：新增 `tagUsage(tag)`（返回 `{ tag, count }`，只数 `deleted_at IS NULL` 的记录，trim 后空串返回 0）与 `purgeTag(tag)`（返回 `{ ok:true, tag, removed, records:[ids], backup, candidateRemoved, noop }`）。`purgeTag` 流程：trim 为空或非字符串 → `{ ok:false, code:'BAD_TAG', message }`；`hits` = 未删除且 tags 含该标签的记录；`candidateChanged` = 候选列表含该标签；都没有 → 直接 `{ ok:true, removed:0, noop:true, backup:'' }` 不写盘；否则先 `backupWithName('data-before-tag')`（整库备份，文件名 `data-before-tag-<时间>.db`，与每日备份同目录、走同一个 `backupWithName` 落盘助手；备份失败返回 `{ ok:false, code:'BACKUP_FAILED', message, errors }` 且不写任何记录/候选）；备份成功后逐条 `UPDATE records SET tags = ? WHERE id = ?` 只改 tags 列（不动 `updated_at` / `favorite` / `data`），日志 `[store] 清理标签「X」：从 N 条记录移除（备份 …）`；再 `existing.tags = existing.tags.filter(...)` 写回候选并 `flushPersist('options')`；任何一步抛错走 `{ ok:false, code:'PURGE_FAILED' }`。幂等：重复清同一标签第二次 `noop:true`、不再产生备份；只存在于候选、没有任何记录使用时 `removed:0`，但候选被移除、`backup` 仍生成（候选也是数据）；回收站里的记录不在 `deleted_at IS NULL` 范围内，不动。`save()` 的标签合并逻辑改为**只并入本次新加的标签**：算出 `addedTags` = 本次保存的 tags 里、原记录（prev.tags）没有的标签（新建记录则全部视为新加），仅当 `addedTags.length` 才 `mergeTags`；原先无条件把记录上的所有标签并回候选的逻辑删除。这样「仅从候选移除」的旧标签在编辑保存后不会复活；用户给记录主动新加该标签（原本记录上没有）时仍会回到候选；回收站恢复回来的记录也不会把旧标签带回候选。新增 `module.exports` 两项 `tagUsage` / `purgeTag`。
- IPC：`electron/ipc/ipc-records.js` 新增 `handle('tags:usage', ...)`（`assertUnlocked()` 后调 `store.tagUsage(tag)`）与 `handle('tags:purge', ...)`（`assertUnlocked()` 后调 `store.purgeTag(tag)`）；`electron/preload.js` 暴露 `tagUsage: (tag) => invoke('tags:usage', { tag })`、`tagPurge: (tag) => invoke('tags:purge', { tag })`；`src/mockApi.ts` 同步实现（内存 SEED 上统计 `deletedAt` 为空且 tags 含该标签的记录数；purge 摘除 tags、移出 `options.tags`、返回 `{ ok:true, tag, removed, records, backup:'（预览模式）模拟的清理前备份', candidateRemoved, noop }`；`saveRecord` 同样只把本次新加的标签并入候选）。IPC 方法 153 → 155。
- 渲染层 `src/components/OptionEditor.tsx`（设置 → 外观 → 标签）：标签的 × 从「直接 persist 移出候选」改为 `askRemoveTag(tag)`：先 `api.tagUsage(tag)` 查用量；`count === 0` → 直接 `persist('tags', next, '标签', '已从候选列表移除「X」')`，不弹窗；`count > 0` → `setTagPending({ tag, count })` 弹确认框。弹窗（antd `Modal`，`className="tag-remove-modal"`，`width={480}`，`title={'删除标签「' + tagPending.tag + '」？'}`，`closable={!purgingTag}`、`maskClosable={!purgingTag}`，右上角 × 与「取消」都走 `askRemoveTag(tagPending.tag)` 关闭即仅移候选、不直接清记录）：正文 `.tag-remove-lead` 写「还有 N 条记录带着这个标签。」；下面两个圆点条目说明两种动作：仅从候选列表移除 = 记录上的标签原样保留，只是标签下拉和筛选项里不再出现它，以后编辑记录也不会把旧标签放回候选；同时从 N 条记录里移除 = 把这些记录上的这个标签一起摘掉，执行前会自动备份整库，回收站里的记录不动。底部 `.tag-remove-actions` 三个按钮，顺序：取消（`type="text"`）→ 同时从 N 条记录里移除（`danger`，`onClick` 调 `api.tagPurge(tag)`，`loading={purgingTag}`）→ 仅从候选列表移除（`type="primary"` 默认主按钮，`onClick` 调 `persist('tags', next, '标签', '已从候选列表移除「X」，记录上的标签保留')`）。`persist` 签名加可选 `okText`，成功后 `toast(okText || label + '已保存')`。purge 成功 → toast `已从 N 条记录和候选列表里移除「X」，清理前已自动备份`，并重新 `loadOptions` 刷新候选；失败 → 保持弹窗、toast 报 `code: message`；finally 清 `purgingTag`。候选提示长句同步改为「删标签时若还有记录在用，会让你选：只移出候选，或连记录一起清（清理前自动备份）。新增/编辑记录时手输的新标签会自动加到这里，下次直接选；记录上原有的旧标签保存时不会回填。」「环境」「结果」等其它组的删除按钮仍是原 `removeStringOption` 直接移出候选，不受影响。`src/styles/03-pages.css` 新增 `.tag-remove-actions`（右对齐、gap）、`.tag-remove-lead`、`.tag-remove-options` / `.tag-remove-dot` 样式并 `node scripts/build-styles.cjs` 重拼 `src/styles.css`。
- 测试：新增 `scripts/test-tag-remove.cjs` 89 项（已登记 `scripts/lib/suites.cjs`）。四段：①真实 store（better-sqlite3 临时库，stub electron 的 safeStorage）：新建/编辑并入规则、`tagUsage` 只数未删除/空串/不存在、只移候选后旧标签仍可统计且编辑不回填、新增并回、给原本没该标签的记录主动加会并回、`purgeTag` 备份与 `removed`/`records`、`updated_at`/`favorite`/`data` 不变、回收站不动、重复清理 `noop` 不产生备份、只在候选的标签清理、隐形的只存在于记录的标签可清、`BAD_TAG`、备份失败（stub `fs.copyFileSync` 抛错）→ `BACKUP_FAILED` 且零改动、关库重开后持久化、恢复回收站记录不回填候选、用 better-sqlite3 只读打开备份库核对清理仍保留还原数据；②IPC/preload/mock/Store 源码接线；③`OptionEditor.tsx` 静态断言与样式聚合；④mock 行为（esbuild 内存打包执行）。同步更新：`scripts/test-accounts.cjs`（persist 签名与 askRemoveTag 断言）、`scripts/test-ipc-unique.cjs`（通道 155）、`scripts/test-security.cjs`（156 方法）、`scripts/test-ai-v2.cjs`（通道数门槛 155）。定向回归：test-accounts 166/166、test-mock-coverage 4/4、test-dialog-width 9/9、test-recycle 125/125、test-config-ledger 72/72、test-data-safety 275/275。
- 预览 e2e `_scratch/2026-12-25/walk-tag-remove.cjs` 25/25：弹窗标题/正文/三按钮文案与 `ant-btn-primary`（默认仅移候选）/`ant-btn-dangerous`（连记录清）/`ant-btn-text`（取消）；取消无副作用；仅移候选后候选里没有「核心」、网站列表该行仍带「核心」、详情与编辑表单仍显示「核心」、保存后记录仍带「核心」而候选仍不回填；连记录清「退款」（3 条在用的危险按钮文案）后候选只剩「支付」、网站列表所有行都不再出现「退款」且「支付」「核心」未误伤、测试站点的「核心」未被碰掉；新增无人用的「临时没人在用」再点 × 不弹窗直接移出候选并提示；全程无页面运行时错误。截图 `_scratch/2026-12-25/tag-remove-dialog.png` 等。
- 验证与基线：unit **139 套件 / 12066 项**（12060 通过 + 6 显式跳过，128.2s），selfcheck 0 错 0 警（195 脚本）；`dist/app.js` 与 `dist/preview` 已重建。不改数据库结构版本（仍 13，无新迁移）、不改环境/配置等其它选项删除语义、不动自动备份/更新包清理/剪贴板/用例通过状态/AI/JMX/公开接口与包名。
**v1.15.3（剪贴板到期真正清空 + 设置-关于去冗）**：

- 剪贴板根因：Electron 45 起 `clipboard.readText()` / `writeText()` 返回 Promise。`electron/clipboard-secret.js` 旧实现同步调用 `writeText`，到期时拿 `readText()` 返回的 Promise 与密码字符串做 `normalizeClipboardText` 比对，永不相等 → `stillOurs=false` → 永远不清。v1.15.2 只把提示秒数改成按实际回执显示，没有发现这层异步差异。修复：`copy()` / `expire()` / `wipe()` 全部改 async 并 await 读写；`copy()` 先记 `mine=++generation`，等待写入完成后仅当 `mine===generation` 才 `setTimer(() => expire(mine,value), delayMs)`；`expire()` await `readText()` 后再查一次 generation，内容仍是本次写入的（CRLF/LF 归一）或读回抛错才 `wipe()`（先 await `writeText('')`，再 await `clear()`）；注入的同步假剪贴板也兼容。IPC `clipboard:copy` 本就 async，返回回执结构不变。`scripts/test-clipboard-secret.cjs` 改为 await 异步调用并新增假异步剪贴板 4 条（到期清空、内容被换不误清、旧期限被新复制作废、写/清失败不外抛），23 项全过；`scripts/test-clipboard-update-backup.cjs` 的 15 秒链路改 await。真实 Electron 45.7.0 隔离数据目录探针：settings 设 15 → `api.copy(pwd,true)` 回执 `{ok:true,clearAfterSeconds:15}`；列表快捷复制后 15.6s 剪贴板为空；详情页复制密码 T+14.0s 仍在、T+15.2s 起为空；用户原剪贴板已恢复，探针实例已关闭。
- 设置 → 关于去冗（`src/pages/SettingsPage.tsx`）：信息行「密码字段」不可用时只显示「不可用」（去掉「DPAPI 异常，无法保存敏感字段」），「热键 Ctrl+Alt+T」去掉「唤起窗口」；「打开下载目录」「清理更新缓存」从原 `.update-cache` 卡片搬进检查更新按钮所在的操作行，按钮顺序固定为 检查更新 → 重新检查更新（忽略缓存）→ 打开下载目录 → 清理更新缓存，状态文字排在按钮之后；删除「更新包缓存」标题及括号说明、底部「下次启动会自动清掉…」整段、失败态「重试会从头下载；下载完成后会校验文件完整性」说明、缓存概况里的「待安装的包会保留」解释；发现新版本不再附「（当前 vX）」；校验失败警告压缩为一行「取不到官方校验文件，无法校验安装包完整性，不能自动下载：{原因}」+ Releases 地址。保留下载目录、缓存文件数/占用、下载进度/取消、立即安装并重启、检查更新与缓存按钮的全部动作和禁用条件。`scripts/test-clipboard-update-backup.cjs` 更新为 64 项：新增按钮同行动作区顺序、解释性文案已移除、下载目录与缓存概况保留三条静态断言。预览 e2e `_scratch/2026-12-25/walk-about-compact.cjs` 9/9 全过，截图 `_scratch/2026-12-25/about-compact.png`。
- 边界：删除标签的语义本版未改（仍只从候选列表移除，存量记录上的标签保留）；同步清理或删除前提示待用户拍板。v1.15.2 的每日自动备份开关、后台下载续跑、缓存清理策略不动。验证与基线：unit **138 套件 / 11977 项**（11971 通过 + 6 显式跳过，145.9s），selfcheck 0 错 0 警（188 脚本）；真实 Electron 桌面端复验了列表快捷复制与详情复制密码两条路径，其余复制入口共用同一通道未逐个真机手点。

**v1.15.2（三处体验修复 + 更新包缓存方案 A：提示按实际秒数、下载切页不断、自动备份可关、缓存可见可清）**：

- 剪贴板：`electron/clipboard-secret.js` 的 `copy()` 回执由布尔值改为 `{ ok:true, clearAfterSeconds }`（普通内容或关闭自动清空时为 0），到期定时仍按主进程实时设置并只清自己写入的那份；新增 `src/utils/clipboardHint.ts`，设置页、`RecordDetail.tsx`、`AccountsEditor.tsx`、`CollectionPage.tsx` 等复制入口统一按回执生成提示（15 秒就写 15 秒，关闭就明说不自动清），复制失败报错不报成功。真实 Electron 剪贴板探针 15 秒设置下 15.5 秒读回为空；安装包各入口待实机手感复验。
- 下载后台续跑：新增 `src/features/update/updateStore.ts` 模块级单例，保存下载轮次 `seq`、快照 `UpdateSnapshot`（state/info/pct/speed/eta/conns/received/total/error/file）、进度订阅与轮次守卫；`SettingsPage.tsx` 卸载不再丢状态或取消下载，切回设置页从 store 读真实进度；失败/取消兜底与旧轮次不覆盖新下载保留，mock 对齐。
- 每日自动备份开关：`shared/settings-schema.js` 新增 `autoBackup`（boolean 默认 true，仅明确 false / 'false' 为关）；`electron/store.js` 新增模块级 `autoBackup`、`setAutoBackup/getAutoBackup`，`init()` 在第一次 `dailyBackupTick()` 前从 meta.settings 恢复，`dailyBackupTick()` 关着返回 `skipped:'disabled'` 不读不写 lastBackup；`electron/main.js` 启动生效，`ipc-settings.js` 保存时立即生效、开回马上补当天一份；只关每日自动，手动备份、JMX 写回备份与迁移/恢复安全副本不受影响。`SettingsPage.tsx` 备份区新增开关（默认开），关闭后说明「只停掉每日自动备份；手动『立即备份』和 JMX 写回前的备份照留」。
- 更新包缓存（用户拍板方案 A：固定目录 + 自动清旧包/残包 + 设置页展示与清理）：目录仍为 `%TEMP%\test-tool-update`，不新增自定义路径。`electron/updater.js`：`downloadInFlight` 标记进行中；`removeCacheFile`/`pruneOldInstallers(keepName)` 只删匹配的旧版本安装包、保留待安装包；`probe()` 取消可立即结算；`download()` 创建文件前先清旧包、`discardPartial` 重试等待写流释放后删残包（失败/取消/校验不过都删）、`settle` 先复位标记；`cleanup()` 重写为跳过待安装包并回报 removed/skipped/kept/freedBytes，下载中返回 busy；新增 `cacheInfo()` 概况。`ipc-misc.js` 新增 `update:cacheInfo`、`update:openDir`（`shell.openPath`），preload 暴露 `updateCacheInfo` / `updateOpenDir`，mock 同步；主进程 whenReady 在 `loadSettings()` 后 try/catch 调 `updater.cleanup()` 清上次遗留、占用跳过不影响启动。`SettingsPage.tsx` 关于卡片新增「更新包缓存」区：显示下载目录、文件数/占用/安装包数/待安装包，按钮「打开下载目录」「清理更新缓存」（下载中禁用），空缓存点清理有明确回执。
- 验证与基线：unit **138 套件 / 11971 项**（11965 通过 + 6 显式跳过，131.0s），selfcheck 0 错 0 警（180 脚本）；新增 `scripts/test-clipboard-update-backup.cjs` 58 项、`scripts/test-update-cache.cjs` 30 项（真实临时目录 + 假网络流），`test-updater.cjs` 93 项全过；IPC 方法同步到 153 个（`test-ipc-unique.cjs` 14 项、`test-security.cjs` 226 项、`test-ai-v2.cjs` 67 项）；预览 e2e `_scratch/2026-12-25/walk-ex-fixes.cjs` 13/13 全过（备份开关持久化、缓存区显示/按钮/空清理提示），截图 `_scratch/2026-12-25/ex-fixes-update-cache.png`。未改用例解析/通过状态、AI、JMX 写回等其它功能与包名。

**v1.15.1（五项体验修复：剪贴板到期清空、更新小窗右下角、用例列表更清爽、计数随范围走）**：

- 剪贴板：新增 `electron/clipboard-secret.js`（由 `ipc-misc.js` 接线）统一管理敏感内容的定时清空。到期先 `writeText('')` 再 `clear()`，补上原先只调 `clear()` 在部分 Windows 环境不生效的问题；读回文本先做 CRLF→LF 归一再比对，只清自己写入的内容；连续复制按最近一次重新计时，复制了别的内容后旧任务自动作废。默认 30 秒，设置缺省 / 读取失败时仍保护，0 或负数表示不清空。边界：本机当前会话起 Electron 探针崩溃，只验证了纯逻辑（23 项）与接线，尚未做真实桌面端到端复验，原问题根因未 100% 锁定。
- 更新小窗：`electron/update-progress.ps1` 的窗体改为 `StartPosition=Manual`，按 `Screen.PrimaryScreen.WorkingArea` 和 DPI 缩放的 12px 间距固定到主屏工作区右下角（不压任务栏、不溢出）；`test-update-progress.cjs` 11 项全过，真实 WinForms 演示日志验证了尺寸与 bounds。脚本必须保留 UTF-8 BOM，否则 Windows PowerShell 5.1 解析中文报错且无日志。
- 用例列表：`src/pages/CasePage.tsx` 的列定义只留「用例」72% 与「模块 / 分支」28%，去掉「断言迹」「文件」列；详情抽屉里的「三维断言迹」、修改时间、打开源文件，以及「复制本用例」里的断言迹和来源文件都保留。`shared/caseTree.js` 新增 `countCasesInScope(files, dirFilter, fileFilter)`，工具条分母改用当前目录/文件范围的条数，关键词、风险、结果等筛选只缩分子；整库截断的安全提示仍如实说整库数字。新增 `scripts/test-case-list-cleanup.cjs` 17 项，预览实测目录 `7 / 7`、单文件 `3 / 3`、关键词无命中 `0 / 3`、全部 `9 / 9`；原通过状态预览回归 38 项全过。
- 验证与基线：unit **136 套件 / 11882 项**（11876 通过 + 6 项显式跳过，157.5s）；新增 `scripts/test-clipboard-secret.cjs` 23 项、`scripts/test-case-list-cleanup.cjs` 17 项，`test-update-progress.cjs` 扩到 11 项；selfcheck 0 错 0 警（174 脚本）；正式与预览产物均已重建。适用范围只涉及这三处，其它功能、公开接口、数据格式未改。

**v1.15.0（测试用例：新模板可读 + 预期勾选 / 整条通过只存本地）**：

- 为什么：现场用例开始用「标题独占一行、下面零缩进续行」的新写法（`-基础前置：…` / `1.动作` / `-结果N：…`），旧解析器把整段塞进一条步骤，预期结果数不出来；而上线/回归时「这条用例到底验过没有」也只能靠脑子记。
- 解析（`electron/cases.js`）：新增新模板分支，前置保留 `-基础前置` 等标签，操作保留 `1.` 编号，`-结果1：…` 进入预期结果并带 `resultNo`；缩进的 `-⬜ …` 进备注、绝不算成预期，`-三维断言迹` 仍走断言迹字段。旧模板继续走原分支兼容。`[TP-xx]` 从普通标签里剥出单列为 `tpIds`，不再进标题/类型；`[高级]` 也不会再被误认成高风险。前置/操作/预期/断言迹/覆盖规则/注意点等实质字段变化才改指纹，空白与单个行尾分号不算。
- 状态唯一来源（`shared/caseStatus.js`，主进程、渲染层、预览、测试共用）：每条本地记录 `{ fingerprint, passed, manual, checked }`。`manual=true` 表示人点过整条「通过」——可独立于底下勾选数保持绿色；`manual=false` 的自动通过只在全部预期勾满时成立，取消任意一条立即回灰。点灰色整条标签 = 手动通过并把全部预期一次全勾；点绿色 = 全部清空回灰；没解析出预期结果的空壳用例永远拒绝、也不显示标签。主进程读取时同样校验：指纹不符或自动通过却没全勾的脏记录一律当未标记/回灰。
- 界面（`src/pages/CasePage.tsx` + 新组件 `CasePassTag.tsx` + `src/styles/03-pages.css`）：列表用例名称前与详情抽屉标题共用同一个灰/绿「通过」标签，悬停说明会标通过还是撤销，支持 Enter / Space；抽屉每条预期是可点的勾选框，☐ 未确认 / ☑ 已确认，文字不划掉不改色，小节显示「已确认 N / M」。列表与抽屉读同一份状态；筛选浮层新增「结果」维度，只有「通过 / 未标记」，同维多选取或、与其它维度取交集。
- 存哪：只在平台本地 meta 的 `caseResults.v1`，通过 `cases:statusAll` / `cases:statusSet`（preload 暴露 `caseStatusAll` / `caseStatusSet`，mock 同步）读写；**一个字节都不写回用例 md**。用例身份优先 TP 编号（重复编号按出现次序区分），没有 TP 就用标题；同一文件里重复身份不会互抢。写完返回失败时界面回滚并提示，不假装已保存。
- 验证：新增 `scripts/test-case-pass.cjs` **62 项**（新旧模板、TP/标签/风险、稳定身份、手动/自动/全清联动、脏记录清洗、主进程只写 meta 与渲染层接线）；`test-ipc-unique` 151、`test-security` 152 个方法、`test-ai-v2` 通道数同步。全量 unit **134 套件 / 11841 项**（11835 通过 + 6 项显式跳过，131.7s），`selfcheck` 0 错 0 警（172 脚本）。预览模式用真浏览器实走 **38 项**全过：列表灰→绿、悬停文案、Enter/Space、手动通过后取消个别仍绿、逐条勾满自动变绿、取消任一条回灰、同维筛选或语义与关键词交集、重新扫描读回状态、无预期用例不给标签；截图见 `_scratch/2026-12-25/case-pass-*.png`。
- 边界：只做「通过 / 未标记」两态，不做「不通过」、备注或截图；状态是本地数据，不写 md、不跟着仓库/备份走，也不跨人共享；用例实质内容改了旧状态自动失效（旧记录不主动删，只是不再显示/生效）；自动只认全勾，手动通过可以独立于勾选数。

**v1.14.0（自动更新安装阶段改为小窗半静默体验）**：

- 流程不变：检查更新 → 下载（主窗口显示进度、可取消）→ 点安装并确认 → 主程序退出 → 更新小窗出现 → 静默安装 → 自动打开新版本。改变的是「退出之后」：不再交给带向导页的安装器窗口，而是由小窗提示当前阶段，后台用 `/S` 静默安装。
- 新增 `electron/update-progress.ps1`（系统自带 Windows PowerShell + WinForms/Drawing，无新依赖）：380×148 逻辑像素的圆角白底小窗，按 DPI 缩放、居中、置顶、不进任务栏；标题「正在更新 测试工作台」，右上角 × 可退出（日志会写明安装可能仍在后台继续，不会谎称已取消）。阶段文案：正在准备更新 → 正在安装更新 → 正在启动新版本；安装结果不确定，安装阶段用循环动画条并显示「请稍候」，不伪造百分比或文件数；只有收到安装器退出码 0 才显示「更新完成，正在启动 / 100%」，随即自动拉起新版本。
- 小窗动画防频闪（首次打包演示时用户实机反馈后修正）：WinForms 默认不双缓冲，30fps 整窗 `Invalidate` 会先擦白再画，看起来高频闪烁。`update-progress.ps1` 改为通过反射调用 `Control.DoubleBuffered` 的 protected setter 开启双缓冲（`UpdateStyles` 同为 protected，句柄创建前不需要），动画帧只对 336×12 的进度条区域 `Invalidate($script:barInvalidRect)`，状态切换才整窗重绘；编辑时注意脚本必须保持 UTF-8 带 BOM（apply_patch 会去掉 BOM，需补回）。
- 需要管理员权限时仍然弹一次 Windows UAC，点「是」即可；取消或拒绝会回到小窗报「更新没有完成 / 未安装」，可点「重试」重新提权安装，或点右上角 × / 按 Esc 关闭小窗并自动重新打开旧版本（不会谎称已更新）。安装进行中 × 不响应，避免误以为取消了后台安装。失败详情写同目录 `progress-*.log`（不记录敏感信息）。
- `electron/updater.js` 的等待器改为过窗脚本 `update-progress.ps1`（仍由 `wscript.exe` 隐藏启动，`launchWhenExited` 把脚本复制到下载目录并在主程序退出后运行，透传 `TT_WAIT_RELAUNCH` 为当前 exe 路径）。设置页安装确认文案同步说明小窗与 UAC。未改下载、校验、版本检查与静默安装参数逻辑。
- 验证：新增 `scripts/test-update-progress.cjs` 10 项（用系统 PowerShell 真跑脚本的演示模式，核对 380×148 截图、安装中与完成态不同、失败态停留且可关、实跑日志 `doubleBuffered=True`、脚本含真实静默安装/重试/UAC 分支），已登记 unit 档；`scripts/test-updater.cjs` 80→92 项；全量 **133 套件 / 11779 项**（11773 通过 + 6 显式跳过，178.8s），`selfcheck` 0 错 0 警。演示截图见发布说明。
- 边界：安装器静默时本身不吐百分比，所以中途是动画条不是 97% 这种精确数；旧版本第一次升 v1.14.0 仍走它自带的旧等待流程，这套小窗从已装 v1.14.0 之后的升级才生效；本轮没有真实覆盖安装一次已运行的新版本（提权安装需人工过 UAC），真机升级体验请以首次实际更新为准。

**v1.13.2 的行为变化（打包不再闪黑框 + 未设置环境改灰色「环境」标签）**：

- 黑框根因：不是外层窗口没藏好，而是测试 `test-updater` 的真跑段调用了应用里同一套「退出后安装」等待器；旧写法 `spawn(cmd, { detached: true, windowsHide: true })` 在本机 Node 22 + Win11 默认 Windows Terminal 下仍会弹出可见终端（去掉 `detached` 又会被父进程退出时带走，装不上更新）
- 修复：`electron/updater.js` 新增 `buildWaiterLauncher()`（纯 ASCII VBScript，`WScript.Shell.Run(cmd, 0, False)`，0 = SW_HIDE）与 `spawnWaiter()`（写下载目录的 `launch-waiter-hidden.vbs`，再用系统自带 GUI 程序 `wscript.exe //B //NoLogo <vbs> <batch>` 启动，保留 `detached: true`）；`launchWhenExited` 改调 `spawnWaiter`，批处理、环境变量透传、第一行日志握手与失败兜底都未改；自动更新点「退出并安装」共用此函数，一并受益
- 界面：`src/features/env/listColumns.tsx` 的 `SiteEnvToggle` 未设置态从 `Button type="link"「设为环境」` 改为灰色「环境」`Tag`（`color="default"` + `site-env-tag-off`），已设置的绿色「环境」标签不动；两态同一形状同一文案，均可鼠标点击 / Enter / Space 切换；保存中加 `site-env-tag-busy` 降低透明度并忽略重复点击（`aria-busy`）；Tooltip 仍说明点一下会加入/取消。`src/styles/05-features.css` 删除 `.site-env-btn` 规则并新增 `.site-env-tag-off` / `:hover` / `.site-env-tag-busy`
- 测试：`scripts/test-updater.cjs` 75 → **80 项**（启动器纯 ASCII、wscript 外壳、`sh.Run cmd, 0, False`、不再用 detached+windowsHide 旧组合；真跑段走新路径）；`scripts/test-site-env-ui.cjs` 仍 **143 项**，断言改为两态都是「环境」Tag（绿/灰、aria-pressed/aria-busy、可点可键盘、无 Button）；全量 unit **132 套件 / 11756 项**（11750 通过 + 6 项显式跳过，131.1s），`selfcheck` 0 错 0 警；全量测试期间窗口监控无任何控制台/终端类窗口（只有微信/Edge/知犀等无关应用的非控制台窗口）；预览版真实鼠标/键盘实走 **22 项**全过
- 文档：`README.md` 版本与测试基线；`docs/接续指南.md` 状态表；`scripts/release-notes/v1.13.2.md`
- 未改：环境数据模型/迁移 v13/落盘/排序/「可切换」列位置/首列小标签/更新下载校验链路；预览 mock 初始全绿的既有现象仍在

**v1.13.1 的行为变化（修 v1.13.0 的「环境开关」气泡残留）**：

- 现象：网站管理「可切换」列点「设为环境」或点绿色「环境」标签取消后，记录按「最近修改」置顶重排；鼠标不动时，提示气泡仍挂在屏幕上（旧节点被替换没收到 mouseleave；Chrome 在布局变化后给鼠标底下的新节点补发 mouseenter，邻居行的工具提示也会被顺手打开）
- 修复：`src/features/env/listColumns.tsx` 的 `SiteEnvToggle` 两处 `Tooltip` 改为受控 `open`/`onOpenChange`，点击先 `setTipOpen(false)` 再切换；新增模块级 `muteSiteEnvTipUntilPointerMoves()` 落闸，文档级捕获 `pointermove` + `mousemove` 才放行；键盘路径（`onKey`）只收起不挂闸；不改排序、不改编排/落盘逻辑
- 测试：`scripts/test-site-env-ui.cjs` 138 → **143 项**（受控 open、点击顺序、落闸监听与生效、键盘不挂闸）；全量 unit **132 套件 / 11751 项**（11745 通过 + 6 项显式跳过，129.4s）；预览版真实鼠标/键盘实走 **22 项**（修复前旧产物同脚本 9/16）；`selfcheck` 0 错 0 警
- 文档：`README.md` 版本与测试基线；`docs/接续指南.md` 状态表；`scripts/release-notes/v1.13.1.md`
- 顺带看到未改：预览 mock 的站点没给 `asEnv`，「可切换」列初始全部点亮；真实安装包不受影响

**v1.13.0 的行为变化（网站管理环境标签改为「标签 + 名称」同行，环境字段改单选）**：

- 列表：`shared/collections.js` 的 `sites.listFields` 移除 `env`（不再单独成列），首列在名称前渲染环境 Tag（复用 `api-method-tag` 样式，类名 `site-env-badge`，避免与「可切换」列原有的 `site-env-tag` 冲突）；颜色 / 文案取 `ENV_OPTIONS`（测试绿 / 预发金 / 生产红 / 其他灰）。`filterField` 仍为 `env`，右栏「环境」筛选保留
- 数据：`sites.env` 从 `multiselect` 改为 `select`，默认 `test`；`electron/migrations.js` 新增 v13，把旧数组取第一个非空值收敛为字符串，空数组归一为空字符串，已是字符串的不动且可重复执行；OpenAPI 导入、演示数据、mock、导入模板、表单 / 详情同步改为字符串并兼容旧数组
- 测试：新增 `scripts/test-site-env-single.cjs` **50 项**并登记 `scripts/lib/suites.cjs`；全量 unit **132 套件 / 11746 项**（11740 通过 + 6 项显式跳过，134.3s）；预览版无头浏览器实走 **23 项**（首列标签、颜色、筛选、新增弹窗单选、保存后列表）；`selfcheck` 0 错 0 警
- 文档：`README.md` 版本与测试基线；`docs/接续指南.md` 状态表；`scripts/release-notes/v1.13.0.md`
- 未做：旧的多环境站点只保留第一个环境值，其余值不再显示在站点上；`docs/AI功能说明.md` 本轮不涉及

**工具链变更（2026-12-21，不改应用版本）：发版成功后自动清理 `release/` 旧产物，只保留最新一版**

- 背景：`clean-release.cjs` 与「发版后清理旧产物」的规矩 2026-11-26 就有了，但一直靠人记、写在接续指南里；换对话就忘，`release/` 又积到 **1,846.4 MB / 133 个文件**（v1.3.4–v1.12.0 共 10 个版本的安装包、文档包、13 份日志、`win-unpacked/`）
- `scripts/release.cjs`：真发且 3 个附件全部上传 OK 后，自动调用 `cleanRelease({ root: ROOT, keep: VERSION })`；`--check` / `--verify` / `--note` 与上传失败路径不清理（保留现场）。清理失败返回非 0 并提示手动重跑；`win-unpacked/` 被占用删不掉的文件只警告、不判发版失败
- `scripts/clean-release.cjs`：重构为可编程调用（`module.exports = { cleanRelease, keepVersion, versionOf, ... }`，`require.main === module` 守卫，直接 `node scripts/clean-release.cjs` 行为不变）；`win-unpacked/` 改为逐个文件删、被占的记进 `leftovers` / `warnings`，不再 `rmSync` 一抛就停（实测 DSH 宿主拿着 `resources/app.asar` / `default_app.asar`，直接 rmSync 会留下 297 MB 其余文件）
- `package.json`：新增手动入口 `npm run clean:release` / `npm run clean:release:dry`（后者即 `--dry-run`）
- 测试：新增 `scripts/test-release-cleanup.cjs` **40 项**并登记 `scripts/lib/suites.cjs`（`versionOf` / `keepVersion` 优先级、临时目录真实清理、dry-run 不删、`--keep-unpacked`、`--keep` 显式优先、认不出版本拒绝清理、幂等、不认识的文件与 `release/` 之外不动、`release.cjs` 接线与失败路径静态断言）
- 文档：`docs/接续指南.md` 顶部提示 + §7 第 11 条改为「已自动化」；工作区 `AGENTS.md` §7 打包新增同一条硬规矩（每次新对话自动读到）；`README.md` 测试基线更新
- 实测：先 `--dry-run` 列出 44 项旧产物（将释放 1,722.5 MB），真删后 `release/` 只剩 v1.12.0 的 `test-tool-Setup-1.12.0-x64.exe` / `.blockmap` / `test-tool-docs-1.12.0.zip` / `latest.yml` / `builder-debug.yml` / `pack-20261221-192009.log`，外加被 DSH 宿主占用的 `win-unpacked/resources/app.asar` + `default_app.asar`（37.8 MB，删不掉；宿主退出后重跑 `npm run clean:release` 即可清干净）
- 未做：不改应用版本、不重新发版（纯工具链与文档改动，`scripts/` 不进安装包）

**v1.12.0 的行为变化（设置页「AI 接入」卡片改一、二级目录样式）**：

- 纯前端设置页改版：`src/components/AiAccessCard.tsx` 参照同页「目录配置」的 1 级 / 2 级竖线缩进重排，**不改 IPC、`shared/aiConfig.js`、配置结构、默认值，也不改「关着时零请求」**；`src/mockApi.ts` 未动
- 1 级（始终可见）：标题「AI 接入（可选，默认关闭）」+ 纯本地说明 Alert；浅底圆角块里放蓝色「1 级」徽标、**启用 Switch + 状态 Tag**（`未启用` / `待补齐` / `已启用`）、后端 `state.text` 一句话状态、**当前配置摘要**（协议 · 模型 · 地址 · 密钥是否已保存 / 还没填）、未启用时的「展开配置 / 收起配置」文字按钮（`aria-expanded` + `aria-controls`）
- 2 级（连接配置 + 能力开关）：灰色「2 级」徽标 + 竖线缩进，含协议、服务地址、模型名、API Key（+ 清除密钥）、测试连接、9 条能力开关与各自超时。**总开关开着时始终展示；关着时默认收起（不渲染，不是置灰）**
- 未启用时点「展开配置」：2 级展开且**输入框 / 能力开关照常可编辑、不置灰**；顶部黄色提示「总开关还没打开：这里改了只保存、不生效，也不会发任何网络请求；要用请先打开上面的『启用』开关」；「测试连接」仍禁用（后端 `ai:test` 未启用也拒）。失焦静默保存仍走 `ai:save`，只存不生效
- 切换总开关：打开「启用」→ 2 级自动展开、提示消失、1 级不再显示展开按钮；关掉「启用」→ 2 级回到默认收起（手动展开状态复位，预览版 e2e 实测抓出并修掉「先手动展开过、再开关一次后关掉仍展开」的边角）；**已保存的值不丢**（含加密密钥，只有「清除密钥」才删），重新展开或再打开开关即可看到
- 新增纯逻辑 `src/components/ai/aiAccessView.ts`：`isLevel2Visible(enabled, expandedByUser)`、`buildAiSummary`（未填 / 部分填 / 齐了 / 不需要密钥）、`level2NoticeOf`、`toneLabelOf`；卡片只做接线
- 样式：`src/styles/04-antd.css` 新增 `.ai-level-summary` / `.ai-level-toggle` / `.ai-level-notice` / `.ai-level-caps`（骨架复用 `.dir-level-1` / `.dir-level-2` / `.dir-row` 等目录配置层级类），`node scripts/build-styles.cjs` 重拼 `src/styles.css`（5 片段 / 8913 行 / 251.6 KB）
- 测试：新增 `scripts/test-ai-access-level.cjs` **54 项**并登记 `scripts/lib/suites.cjs`（纯逻辑、卡片结构静态断言、样式聚合、真实 React + antd 服务端渲染：未启用初始只出 1 级、2 级连接项不在 DOM）；既有 `test-ai-config` 88、`test-ai-capabilities` 47、`test-ai-capability-live` 65 全绿（旧口径「默认关闭 / MCP 不冲突 / 不发任何网络请求 / Input.Password / 已填写（不在这里显示）/ CAPABILITIES.map / InputNumber 1~60 / 保存成功广播」全部保留）；另用预览版无头浏览器实走 **22 项**交互（默认收起 → 展开可编辑 → 未启用改模型名只存不生效 → 启用展开 → 测试连接 → 关掉自动收起且值保留，控制台 0 错误）
- 文档：`docs/AI功能说明.md` 标题 / §0.2 / §5.6 口径 + 新增 §5.14；`README.md` 版本与测试基线；`docs/接续指南.md` 状态表；`scripts/release-notes/v1.12.0.md`
- 未做：不改后端 / 不改能力开关语义 / 不新增「先测后开」；「测试连接」在未启用时仍禁用（要测先打开总开关，打开本身不发请求）

**v1.11.0 的行为变化（AI 建议应用首批：JMX 审查结构化 `edit` + 「应用所选」）**：

- 新增 `shared/jmxEditRules.js`（唯一事实源）：`EDITABLE_FIELDS`（thread: `numThreads` / `rampUp` / `loops`；assertion: `value`）、`THREAD_VALUE_RULE`、长度 / 条数 / 文件大小 / 备份保留常量、`isEditableField`、`containsMaskPlaceholder`。`electron/jmx-writeback.js` 改为 require 这一份（对外导出不变）；`shared/aiPrompts.js` 的 JMX 解析器也读同一份，不再各写一套
- `electron/jmx-writeback.js` 断言值校验补一道闸：值里含 `***` / `host-N` 之类脱敏占位符 → `BAD_VALUE`（不写盘；AI 建议与手动编辑共用同一写入口都拦）
- `shared/aiPrompts.js`：`JMX_SYSTEM_PROMPT` 增可选 `edit` 字段的格式、4 个字段、范围、`from` / `name` 必须是 XML 里看到的原文、`to` 不许含占位符、拿不准 / 改结构只给只读建议；新增 `parseJmxReviewReply`（`parseReviewIssuesReply` 加 `opts.jmxEdit`）：非法 / 越界 / `from === to` / 同目标同字段重复 / 占位符 → 丢 `edit` 并写 warning，问题仍保留为只读；`parseReviewIssuesReply`（意图）与 `parseConfigReviewReply`（配置）永远不产 `edit`
- `electron/ipc/ipc-ai.js`：`ai:reviewJmx` 改用 `parseJmxReviewReply`；通道仍只读（不写盘、不写库、不调 `jmxWriteback`，仍是 149 个 IPC 能力，没加通道）。`electron/preload.js` 仅注释说明 `issues[].edit?` 与写回走既有 `jmxWriteback`
- 渲染层纯逻辑 `src/components/ai/jmxApply.ts`：`checkJmxEdit` 对着当前 `editable` 复核（index / name / 可选 type / 字段存在 / `from` 等于当前值 / `to` 范围与占位符 / 新值不等于现值），给 before→after 文案；`buildApplyRows` 只让合法且不重复的条目可应用；`reviewText.ts` 的 `ReviewIssue` 保留可选 `edit`
- `src/components/ai/AiReviewPanel.tsx`：新增可选 props `editable` / `onApplyEdits`（仅 JMX 且两者都有时出现应用区）。可应用条目行首 Checkbox（默认全不勾，只对 usable 显示）、行内 `应用后：…`、不可应用显示原因；底部「应用所选（N 项）」（0 勾选禁用）→ 页内确认条（文件名、逐项 before→after、只改列出字段 + `.bak` 说明、确认写回 / 取消）；写回中防连点；成功清空审查/勾选等页面重载详情；失败内嵌原始 code/message（STALE 提示重新加载）。不直接调 `jmxWriteback`、不弹 Modal、不写库。意图审查与脚本生成页（没传 props）仍只读
- `src/pages/JmxPage.tsx`：给抽屉里的 `AiReviewPanel` 传 `editable={info.editable}` 与 `onApplyEdits={applyAiEdits}`；`applyAiEdits` 复用既有 `doWriteback` → `api.jmxWriteback({file, stamp, edits})`（沿用备份 / 原子写 / 乐观锁 / 列表刷新 / 成功后 `loadInfo`）；`doWriteback` 改为返回 `{ok, code?, message?}`，手动「保存并写回」弹窗行为不变
- `src/styles/05-features.css` + 重拼 `src/styles.css`：`.ai-review-apply-*` 应用区样式（勾选框、before→after、确认条）
- `src/mockApi.ts`：预览里的 `aiReviewJmx` 第一条例题按当前内存 editable 现算一个可应用的线程数 `edit`、第二条保持只读示例；`jmxDetail` 补只读 `xml` 原文，使预览里也能走「勾选 → 应用所选 → 确认写回 → 内存 jmxWriteback」；没有新通道
- 测试：新增 `scripts/test-ai-jmx-apply.cjs` 95 项（规则同源、提示词、解析正反例、editable 复核、真实 `jmx-writeback` 写回 / 备份 / STALE / 占位符拒收、接线、mock），已登记 `scripts/lib/suites.cjs`；`test-ai-jmx-advice-ui.cjs` 适配多行 props；`test-ai-assert.cjs` 把其 mock 片段截取范围收到 `aiSuggestAssertions` 自己（不再被后面新增的 mock `kind:` 计数误伤）。全量 unit **129 套件 / 11602 项**（11596 通过 + 6 项显式跳过，128.9s），重建 `dist` 后全绿
- 文档：`README.md` 版本 / 测试基线 / AI 不自动改文件说明；`docs/AI功能说明.md` 标题 / §0.2 / §5.7 口径 + 新增 §5.13（含接口 / 复核 / 交互 / 已知边界）；`docs/接续指南.md` 状态表；`scripts/release-notes/v1.11.0.md`
- 仍未做：配置检查的结构化改表单（第二批不动）；真实模型「给了 edit 的条目中多少条该采纳」无确定性验收，需人工抽检；被打码的字段 / 名字不能应用，只能手动改

**v1.10.0 的行为变化（脱敏收敛：词表只剩 `shared/secretWords.js` 一份）**：

- 新增 `shared/secretWords.js`（零依赖纯数据 + 纯函数）：精确词表 `SECRET_KEY_WORDS`、子串标记 `SECRET_NAME_MARKERS`、元信息后缀 `SECRET_NAME_META_SUFFIX`、`normalizeName` / `isSecretName`；「什么名字算密钥」只在这里定义
- `shared/redact.js` 删掉内联的上述词表与 `normalizeName` / `isSecretName`，改为 `require('./secretWords.js')`（导出不全直接抛，`shareForModel` 的 `loadRedact` 把它当「脱敏模块不可用」降级）；对外导出不变
- `shared/shareForModel.js` 删掉 `FB_SECRET_RE`：兜底路径（`fbMaskText` / `fallbackMask`）惰性 `require('./secretWords.js')`，用与主路径同一个 `isSecretName`；词表本身缺失 / 导出被改坏时 fail-closed —— 按名判定一律视为命中（键值打成 `***`），`warnings` 写「脱敏词表异常（…），按名判定已收紧为『键名一律打码』」；`never` 仍拦
- 口径变化：原先只有兜底认的 `mySecret` / `oldPwd` / `csrfToken` / `apiKeyHeader` / `cookieName` 等，现在主路径 `maskByName` / `maskText` 也按名打码；原先只有主路径认的 `passphrase`，兜底也认了；元信息后缀（`passwordHint` / `tokenLabel` / `passwordMinLength`）与布尔标志位两边都不打（P3-1 收窄保留）
- 仍未做（见 `docs/脱敏收敛建议.md`）：新增 `forLog` / `forExport` 出口、让直接调 L2 的日志 / 导出 / MCP 调用方改走 L3、前端展示遮罩合并
- 测试：`scripts/test-redact.cjs` 136 → 149 项（新增 §13 唯一事实源 + 宽口径 + 负向对照）；`scripts/test-share-for-model.cjs` 133 → 155 项（新增 §12 两侧一致 + 词表缺失 fail-closed；沙箱补拷 `secretWords.js`）；全量 unit 128 套件 / 11507 项（11501 通过 + 6 项显式跳过，130.8s，重建 dist 后全绿；6 项跳过 = `test-main` 真实资产目录 5 项 + `test-allure-steps` 演示数据归档后 1 项）
- 同版文档：README 与 `docs/AI功能说明.md` 更到当前实际（9 条 AI 能力与入口对照表、联网口径、技术栈）；根目录 `allure-results` / `allure-runs` 演示数据归档到 `_scratch/keep/2026-11-25-allure-mock/`，仓库只改 `test-allure-steps.cjs` 注释

**v1.9.0 的行为变化（接口流程草稿补快照并接上新建；流程模板页按钮换位）**：

- 流程模板列表页页头按钮换位：`新增 → AI 草拟流程 → 更多`（草拟按钮与更多互换），其它集合页不变
- 「AI 草拟流程」面板顶部加 `Segmented` 可切 `UI 流程 / 接口流程`，切换清掉旧草稿；描述框 placeholder 按类型换
- 接口流程（`kind:'api'`）提示词追加额外规则：`call` 的 `params` 除 `apiId / as` 外带接口快照 `apiName / method / path / headers / body`（不另起嵌套）；`ui` 提示词一字未动
- `shared/apiActions.js` 的 `call` 增加 `snapshot: ['apiName','method','path','headers','body']`（不是表单参数，不登记进 `params`）；`shared/aiPrompts.js` 的 `parseFlowDraftReply()` 按这份清单白名单取快照：`headers / body` 保留多行（上限 4000 字），`method` 转大写，清单外与对象值丢掉
- `flowDraftText.ts` 的 `buildFlowRecordFromDraft()` 支持接口草稿：产出 `{name, kind:'api', baseUrl:'', testName:'', steps, note}`（与 `apiBrickHelpers.apiFlowRecordData()` 同形）；`method` 认不出回落 `GET`、`headers` 数组也能拼回多行；没带 `path` 的 `call` 不写进记录，一条带地址的 `call` 都没有 → `no-api-snapshot`（不再有 `not-ui`）
- 接口草稿走同一条「按草稿新建流程… → 页内确认条 → 确认新建 → api.saveRecord flows」；后端零改动 `ai:draftFlow` 仍只读；草拟完成提示补「或用下方按钮按草稿新建流程」
- 测试：`scripts/test-ai-flow-draft-ui.cjs` 110 → 127 项；`scripts/test-ai-v2.cjs` 60 → 67 项；全量 unit 128 套件 / 11479 项（11474 通过 + 5 跳过）

**v1.8.0 的行为变化（流程模板原地更新：改一步保存不再多出一条）**：

- 代码生成页（积木视图 & 接口视图）：通过「载入流程」打开过的流程，点「保存为流程」时弹窗进入「更新保存」模式——预填原流程名 / 备注，写明「会覆盖已有流程「X」」，保存后更新原记录（保留原标签、收藏），提示「已更新流程「X」」；弹窗左下角「另存为新流程」才切回新建
- 未载入过流程、或原流程已不在列表里 → 仍是新建，行为同旧版
- `CodegenPage.doSaveFlow(data, id?)` 带 id 时走 `api.saveRecord({ id, ... })`（UPDATE），并沿用原记录的 tags / favorite；`BricksPanel` / `ApiBricksPanel` 记住 `loadedFlowId`，`SaveFlowModal` / `SaveApiFlowModal` 增加 `mode / targetName / onSaveAsNew`
- 测试：`scripts/test-bricks-save.cjs` 123 项、`scripts/test-api-bricks.cjs` 201 项；测试数见 release-notes v1.8.0

**v1.7.1 的行为变化（AI 报错提示各归各位：读体错误分类 + 文案按能力区分）**：

- 主进程 `electron/ipc/ipc-ai.js` 新增 `readReplyBody` / `readFailReply` / `badBodyMessage`：读响应体超时归 `timeout`、半路断线归 `network`、HTTP 200 空响应单列提示；不再用 `.catch(() => '')` 把异常吞成空串；probe、公共 `postChat` 与 4 个独立 fetch 通道全部接入
- 前端 `explainText.ts` / `assertionText.ts` / `flowDraftText.ts` / `AiClusterNotesPanel.tsx` / `AiConfigCheckPanel.tsx`：`bad-response` 统一为「模型这次没给出能用的回复」，不再借用别的能力的结构提示（如识别意图弹「三段缺了」）；`parse-failed` / 超时文案同步
- 只读边界不变；`scripts/test-ai-review.cjs`、`test-ai-explain.cjs` 补三类读体错误断言，三个 UI 测试同步新文案

**v1.7.0 的行为变化（按草稿新建流程：首个写入口，先确认后写入）**：

- 流程模板列表页「AI 草拟流程」面板：UI 草稿下方新增「按草稿新建流程…」→ 页内确认条（写明流程名 / 步数 / 写入后的可见性）→ 点「确认新建」才写一条 `flows` 记录；成功 toast + 列表刷新，同一条草稿不可重复建
- `flowDraftText.ts` 新增 `buildFlowRecordFromDraft()`：只认 UI 草稿（接口流程草稿返回 `not-ui` 明确拒绝）；动作 ID 必须在 `shared/uiActions` 里还在；参数只留动作定义里的 key、空值 / 对象脏值丢；最多 30 步；一步不剩返回 `no-known-steps`
- 备注：后端零改动（`ai:draftFlow` 仍只读）；写库只有渲染进程一处 `api.saveRecord({ collection: 'flows', ... })`，且只在确认后
- 测试：`scripts/test-ai-flow-draft-ui.cjs` 89 → 114 项；测试数见 release-notes v1.7.0

**v1.6.0 的行为变化（第二批只读 AI：配置检查 / 流程草稿 / 压测脚本页建议）**：

- 新增 `ai:reviewConfig`（配置页「AI 检查配置」面板）：config.yaml + 可选 testng.xml → 按 yaml / testng 分段的问题清单（段名 + 行号 + 问题 + 怎么改，最多 5 条）；错误码含 `no-config`
- 新增 `ai:draftFlow`（流程模板列表页「AI 草拟流程」）：一句描述 → 草稿 `{name, pageName, note, steps:[{actionId, action, params}]}`；只读不保存，动作 ID 白名单过滤、参数按动作定义过滤；错误码含 `no-description`
- 压测脚本页（JmxPage）详情抽屉挂上只读「AI 审查 JMX」面板；`electron/jmx.js readDetail()` 多回一份 `xml` 原文（5MB 上限）
- 能力开关新增 `configReview` / `flowDraft` 两条（7 → 9 条）
- 修：`shared/aiPrompts.js` 的 JSON 提取改为对象 / 数组各取一份按出现顺序试（旧写法先切 `[` 会把 `{"yaml":[...]}` 截碎）；脱敏裸域名结尾判断收紧，`host.com-config.yaml` 不再漏
- 测试数见 release-notes v1.6.0

**v1.5.1 的行为变化（关掉能力，已打开面板立刻收起）**：

- 设置页保存 AI 接入成功后广播 `ai-config:changed`（`src/components/ai/aiCapabilityEvents.ts`，保存失败 / 抛错不广播）
- 5 个 AI 面板 + 页面元素编辑器定位入口订阅广播，配置一变重拉 `ai:config` 并重判自己那条能力；被关掉 → 面板收成提示条 / 入口消失，不留旧结果
- 新增 `scripts/test-ai-capability-live.cjs`（61 项）；三个套件桩表补 `./ai/aiCapabilityEvents`

**v1.5.0 的行为变化（AI 能力分级开关）**：

**一、设置页多了一块「能力开关」**

- 「设置 → AI 接入」下 7 条能力各一个开关 + 一个超时输入：失败原因解释 / 断言建议 / 元素定位建议 / 压测报告解读 / 代码意图审查 / 调试输出解释 / JMX 脚本审查
- 默认全开（老配置不用重配）；关掉某条，它对应的按钮和面板不渲染，后端通道回 `capability-off` 且不发任何请求
- 每条能力可单独设超时（1~60 秒，留空跟随全局 8 秒）

**二、按能力 key 合并保存**

- 只改某一条的开关，不会冲掉别的能力，也不会把同一条的超时弄丢

**三、契约**

- `shared/aiConfig.js`：`CAPABILITIES` / `CAPABILITY_KEYS` / `capabilityEnabled` / `capabilityTimeout` / `normalizeCapabilities`；`canCall(input, capability?)` 第二个参数可选，老调用点不受影响
- `ai:config` 回执多一份 `perCapability: { key: { enabled, timeoutMs, canCall } }`

**测试**：unit 123 套件 / 11,037 项（5 项显式跳过，共 11,042 项）；`npm run check` 10 类 0 错 0 警

---

**v1.4.0 的行为变化（第一批只读 AI 辅助能力：意图审查 / 输出解释 / JMX 审查）**：

**一、代码生成页 · 意图审查（`ai:reviewIntent`）**

- 积木视图（接口积木 / UI 积木）预览底栏新增「AI 审查意图」按钮；步骤 + 生成代码一起发给模型，回「行号 + 问题 + 建议」清单（最多 5 条）
- 只读，不改代码、不写记录；未配置 AI 时给提示条，不静默消失

**二、代码调试页 · 输出解释（`ai:explainOutput`）**

- 输出区新增「AI 解释输出」按钮；输出 + 文件名 + 语言 + 退出码 + 耗时脱敏后发送，回三段：可能原因 / 下一步查什么 / 我不确定的地方

**三、脚本生成页 · JMX 审查（`ai:reviewJmx`）**

- JMX 预览区新增「AI 审查 JMX」按钮；XML + 文件名脱敏后发送，回「行号 + 问题 + 建议」清单，行号越界丢弃并提示

**四、外发前脱敏**

- 三条通道统一先过 `shared/shareForModel.js`，再补本地兜底：XML 敏感标签按属性名打码、无协议头裸域名打码、带 `@` 的短凭证串打码
- 审计只记元信息（模型 / 耗时 / 命中数 / 条数），不落 prompt 与回复正文

**测试**：unit 122 套件 / 10,969 项（5 项显式跳过，共 10,974 项）；`npm run check` 10 类 0 错 0 警

---

**v1.3.11 的行为变化（断言建议加「传送门」+ 测试配置 / JSON 工具代码块加高亮行号）**：

**一、断言建议的「传送门」（方案 4：面板头部 + 计数器 > 0 才显示）**

在「接口记录 → 响应示例」下面的断言建议面板里，头部新增一个「去积木页 →」按钮：

- **只在勾了候选（`sel.length > 0`）时出现** —— 没勾东西跳过去，积木页是空的
- 点击 → 跳到「代码生成」页并**自动切到「接口流程（积木）」视图**
- 跳转前写 `setFlowHandoff({ kind: 'api' })`（不写的话代码生成页默认停在「接口测试类骨架」）
- 如果还没点过「加入积木」就直接点传送门 → **先替用户 join 一次**，否则跳过去积木是空的

位置是 4 个原型里用户挑的：和「加入积木」并排（同一件事的两个动作：加完 → 去看）。

**二、测试配置页的代码块加高亮 + 行号**

`ConfigPage` 的 `config.yaml` / `testng.xml` 预览原来是**裸 `<pre className="config-code mono">`** ——
没高亮也没行号（全站唯一还在用裸 pre 的页面）。换成全站统一的 `CodeBlock`：

- `lang="yaml"` / `lang="xml"`
- `copyable={false}`（页头已经有复制按钮，不叠两个）

**三、JSON 工具加高亮 + 行号**

`JsonTool` 的输入 / 输出原来是 `Input.TextArea`（没高亮、没行号）。换成 `CodeEditor`：

- 可编辑 + 语法高亮 + 行号（全站「代码调试」页用的就是它）
- `lang="json"`
- 为什么不用只读的 CodeBlock：这个页面本质是**边改边看**，输入必须可编辑

**四、真机渲染验证**

| 检查 | 结果 |
|---|---|
| CodeBlock yaml | 行号槽 1,2,3,4 + `is-hl` 高亮类 |
| CodeBlock xml | 行号槽 + 高亮 |
| CodeEditor json | textarea + 行号槽 |

**五、测试**：unit **120 套件 / 10,786 项**（+14）；`check` 10 类 0 错 0 警。


**v1.3.10 的行为变化（资产页页头改成两行，和其他 tab 一致）**：

**一、症状与根因**

用户反馈：资产组（网站管理 / SQL 片段 / 测试执行 / 接口记录 / 页面元素 / 流程模板）
的页头和其他 tab 长得不一样 —— 标题和描述**挤在同一行**，而其他 tab 是**上下两行**。

根因纯 CSS：

```css
.pg-head-main { flex-direction: row; align-items: baseline; }   /* 横排 */
```

而其他 tab 的 `.page-head` 用的是块级堆叠（`div > h1` 然后 `div.page-desc` 在下面）。

**二、改法**

```css
.pg-head-main { flex-direction: column; align-items: flex-start; gap: 1px; }
```

**`gap` 从 8px 收到 1px** 是关键一步：`.page-desc` 的 `margin-top` 就是 1px，
这样两套页头「标题→描述」的垂直距离才**逐像素一致**（CSS 里本来就写着这个要求）。

**三、真机验证（量几何坐标，不是看 CSS 文本）**

| 页头 | 标题 | 描述 | 间距 |
|---|---|---|---|
| PageShell（资产页） | 818 → 842 | 843 → 859 | **1px** |
| PageHeader（其他 tab） | 909 → 931 | 932 → 948 | **1px** |

改之前资产页的标题和描述 y 坐标重叠（`sameRow: true`，gap 8px 却仍在同一行）——
现在描述确实落在标题下方（843 > 842）。

**四、补了 2 条断言**

`test-skin` 原本只钉住两套页头的「高度 / 渐变 / 下边线」三件事一致，补上第四件：

- `.pg-head-main` 是 `flex-direction: column`（不是横排）
- 两套页头「标题→描述」间距一致（`gap: 1px` = `.page-desc` 的 `margin-top: 1px`）

**五、测试**：unit **120 套件 / 10,772 项**（+2）；`check` 10 类 0 错 0 警。


**v1.3.9 的行为变化（15 个模块的页头描述 + README 模块表统一成「一句简短的功能简介」）**：

**一、改了什么**

用户反馈页头描述太长、像在列清单（「手机号 / 身份证 / 银行卡 / 地址…」）。
**15 个模块的 desc 全部重写 + README 的「一句话」表同步**。

改写口径（三条）：

- **一句**：不拆成两三个短句、不用分号串
- **说清做什么**：保留动作 + 对象，**去掉举例式罗列**（那种永远列不完）
- **不超过 20 字**（页头是一行，长了就折行、挤掉标题的视觉重量）

| 模块 | 改前 | 改后 |
|---|---|---|
| 网站管理 | 测试环境地址与登录信息，点开即用 | 站点地址与账号，点开就能用 |
| 测试执行 | 接口测试 / 压测跑一次记一笔：结果、指标、结论，报告留在 Apifox | 测试 / 压测跑一次，记一笔结果 |
| 接口记录 | 常用接口，一键复制成 cURL；可从 Apifox 导出文件同步 | 接口清单，一键复制成 cURL |
| 页面元素 | Playwright 页面元素定位器，一键生成 Page Object | 页面元素定位器，一键生成脚本 |
| 流程模板 | 把积木拼好的步骤存下来，下次直接载入 | 把常用步骤存成模板，下次载入 |
| SQL 片段 | 常用查询与变更语句，变量替换后复制 | 常用 SQL 模板，填变量后复制 |
| 代码生成 | 接口 / JSON / 页面元素 → Java/Python 骨架 | 接口与页面元素，一键生成代码 |
| 代码调试 | Groovy / Python / pytest / Maven 跑代码看输出 | 在线跑代码，直接看输出 |
| 代码体检 | 接口覆盖矩阵 + 硬编码 / 脆弱定位扫描 | 扫接口覆盖与风险，只提示不改 |
| 脚本生成 | JMeter .jmx + MySQL/SQLite 快照清理 SQL | 生成压测脚本与清理 SQL 快照 |
| 报告分析 | Allure / JMeter 报告：失败聚类、压测指标、Flaky 追踪 | 看报告：失败聚类、压测指标 |
| 测试配置 | 按积木拼出 config.yaml 与 testng.xml，选目录直接落盘 | 拼出配置文件，选目录直接保存 |
| 测试数据 | 手机号 / 身份证 / 银行卡 / 地址… | 批量造测试数据：手机号、证件等 |
| JSON 工具 | 格式化 / 压缩 / 转义 / 校验 | 格式化、压缩、校验 JSON |
| 工具箱 | Base64 / 时间戳 / 哈希 / UUID | Base64、时间戳、哈希、UUID |

**二、另有一处不在 COLLECTIONS/TOOLS 里**

`CasePage.tsx` 的页头描述写死在 JSX 里，也改短了：
「只读索引：直接读你的 markdown（…），不写回任何文件」→「只读索引 markdown 用例（…），不写回文件」。
（**目录路径保留** —— 那是有用信息，不是文案）

**三、改了两处文案源**

- `shared/collections.js`：COLLECTIONS[].desc / TOOLS[].desc（前端页头读的就是它）
- `README.md` 的「入口 / 一句话」那张表（**同一套描述**，两处不该两种口径）

**四、改写了一条失效的旧断言**

`test-gaps` 原来断言「侧栏描述含 SQLite」——它盯的是 desc 里写着「MySQL/SQLite 快照清理」。
简短化后那句话变成「生成压测脚本与清理 SQL 快照」，不再点名具体数据库。
按规矩**改写不删**：改成验「desc 仍要说清它管两件事」（压测脚本 + 快照清理），
具体点名哪两个数据库留给脚本生成页自己说（那儿的文案更细）。

**五、新增 `test-desc-brief` 套件（5 项）**

钉住三条口径：每条 desc 非空、**不超过 20 字**、不再是「A / B / C…」式罗列。
另加两条：scriptgen 的关键语义没丢、README 表与页头用同一套描述。

**六、测试**：unit **120 套件 / 10,770 项**（+5）；`check` 10 类 0 错 0 警。


**v1.3.8 的行为变化（收尾 v1.3.7 的三处遗留）**：

**一、老 `raw:` 记录自动重新加密（v12 迁移）**

P3-3 修复前，DPAPI 不可用时 `encrypt()` 会退化成 `raw:` + base64 —— 读一下就能解回明文。
v1.3.7 把行为改成「不可用就抛错」，但**历史数据仍在库里**（`decryptResult` 照旧能解 `raw:`）。

这次加 **v12 迁移**，把它们转成真正的 `enc:`：

- `SCHEMA_VERSION` 11 → **12**
- 新增 `rawSecretPaths(raw, secretPaths)` —— 和 `plainSecretPaths` 同一套遍历，判据反过来找 `raw:` 前缀
- 迁移里**逐条 try/catch**：DPAPI 不可用时抛 `ENCRYPT_UNAVAILABLE` 就跳过那一条，
  不让整个迁移链断掉（否则后面的迁移全跑不了）

**实测**（真 sqlite + stub safeStorage）：

| 检查 | 结果 |
|---|---|
| 迁移前 | 落盘含 `raw:`，无 `enc:` |
| 迁移后 | `raw:` 已清、`enc:` 已生成，日志「重新加密了 1 条」 |
| 值是否正确 | `raw:V0xEUElO` → base64 解出 `WLDPIN` → 加密 → 解回 **`WLDPIN`** |
| 幂等 | 再跑一次 `raw:` 仍是 0 条 |

**二、`store.exportAll` 补上 P2-6 的另一半**

v1.3.7 只做了 `data:export` 那条出口的脱敏；走 `store.exportAll` 的内部调用方（测试 / 别的域）
拿到的仍是原样。这次补上：

- 新建 `shared/exportMask.js`（`maskExportPayload` / `maskTextByNamePairs` 下沉到 shared）
- `ipc-records.js` 删掉两个私有实现，改为 `require` 共享模块
- `store.exportAll` 在 `!includeSecrets` 时调 `maskExportPayload`，回执里加 `maskedFields`
- **去掉 `data:export` 里的重复脱敏**：store 已经脱过了，再调一次 `masked` 会是 0（幂等），
  直接读 `raw.maskedFields` 才是真实计数

**三、`SettingsPage` 接住 `NEED_CONFIRM`**

P3-4 给 `backup:restore` 加了二次确认：**备份目录之外**的 `.db` 没带 `confirm:true` 就回 `NEED_CONFIRM`
且不动库。但界面原来只 toast「恢复失败」，用户以为坏了。

现在 `doRestore` 接住它：弹确认框说清「这份备份不在你的备份目录里 / 会覆盖当前整个数据库 / 恢复后是 N 条记录 / 结构 vN」，
用户点了确定再带 `confirm:true` 重调。同时给 `preload.restoreBackup` 加了 `confirm` 参数。

**备份目录内的正常路径不会触发**（后端 `isInAppBackupDir` 直接放行），所以用户体验不变。

**四、测试**：unit **119 套件 / 10,765 项**（+9）；`check` 10 类 0 错 0 警。


**v1.3.7 的行为变化（数据脱敏审查 P0–P3 共 22 条全部修复）**：

按《测试工作台 · 数据脱敏审查报告 2026-12-15》修完 **P0 2 条 / P1 6 条 / P2 8 条 / P3 6 条**。

**一、P0 两条（同源：只认数组、不认 JSON 字符串）**

| # | 问题 | 修复 |
|---|---|---|
| **P0-1** | 字符串形态的 `sites.accounts/variables` **不加密、导出不清空、迁移扫不到** | store 侧做形状归一化（`readSecretArray/writeSecretArray`），`applySecretPath` / `eachSecretLeaf` / `mergeSecretPath` / `exportAll` 四个入口全接；**按写入时的形态写回**，前端不用改 |
| **P0-2** | 外发脱敏不解析 JSON 字符串 → 整段明文发给模型/MCP | `walkMask` / `walkByName` / `fallbackMask` 遇到「像 JSON 的字符串」先解析、递归打码、再序列化回去；**没命中时原样不动**（幂等） |

P0-1 实测（真实 sqlite / WAL）：

- 落盘明文 `PLAINTEXT_PW` / `PLAINTEXT_TOK` → **not found**（data.db / -wal / -prev 都搜过）
- `exportAll(false,"sites")` → 密码清成 `""`，账号名/变量名保留
- v7 迁移：`plainSecretPaths` 从 `[]` 变成能扫到 `accounts[].password#0` / `variables[].value#0`，**重新加密了 1 条**
- 形态仍是字符串 → 前端零改动

P0-2 实测：`forRecord("sites", 字符串形态)` → `hits` 非空、密钥值变 `***`、写回仍是 JSON 字符串、第二次运行 `hits: []`。

**二、P1 六条**

- **P1-1**：鉴权头按行打码（`Authorization: Basic` / `X-Api-Key` / `Cookie`），`Content-Type` 不误伤
- **P1-2**：词表补 `accessKey/privateKey/clientSecret/credential/secretKey`
- **P1-3**：策略模块不可用时 **fail-closed**（原来是 fail-open 放行）
- **P1-4**：AI 的标题 / 报告名过 `safeTitle`（`forPaste` + `maskPath`）
- **P1-5**：`ai:test` 两处回显补 scrub
- **P1-6**：`maskUrl` 打码 query（`?token=abc123` → `?token=***`，`page=2` 不误伤）；补 `jdbc:` 等 scheme；RULES 加 AKIA / ghp_ / xoxb / PEM；Bearer 大小写不敏感 + 支持 Basic

**三、P2 / P3 摘要**

- **P2-1** 前端搜索从 `SECRET_KEYS` 派生（与后端同源），5 种存储形状全覆盖
- **P2-2** 复制统一走脱敏 + 30 秒清空提示；`recordToText` 默认脱敏
- **P2-3** runner / JMeter 日志落盘前过 `maskText`；新增 `persistOutput` 开关；保留期 3 天 → **1 天**
- **P2-4** MCP 改 `readFileSync` 进内存（**不再复制整库到 %TEMP%**）；加 `openDbGated`（设了 PIN 就不服务，6 个入口全走）；10 处 title 脱敏
- **P2-5** 写清信任模型 + 新增 `maskSecrets:true` 显式开关
- **P2-6** 新增 `EXPORT_MASK_FIELDS` + `data:export` 三层脱敏
- **P2-7** 日志脱敏 + 256KB 轮转
- **P3-3** DPAPI 不可用时**抛 `ENCRYPT_UNAVAILABLE`**，不再退化成 base64
- **P3-4** `backup:restore` 预校验 + `NEED_CONFIRM` 二次确认
- **P3-6** 打包环境下禁用 `TT_SELFCHECK`

**四、连带改的文案**

`SettingsPage` 三处「弱编码（DPAPI 不可用）」已过时（现在不会弱编码了），改成「不可用（DPAPI 异常，无法保存敏感字段）」。

**五、测试**：unit **119 套件 / 10,756 项**（+207）；`check` 10 类 0 错 0 警。

6 条被删断言全部核对过 —— 都是**改写为新契约**（方向比原来更严），没有一条是放宽。


**v1.3.6 的行为变化（详情里的 JSON 一概没格式化 + AI 来源行右侧仍有矛盾提示）**：

**一、响应示例的 JSON 从来没格式化过（真 bug，每条接口记录都是）**

用户报：「为什么我响应示例的 JSON 没有格式化？每条接口记录都是」。核实：

```js
// src/components/JsonTableToggle.tsx —— 默认导出的 JsonTableToggle
<CodeBlock code={String(raw)} maxHeight={maxHeight} collapseAt={collapseAt} />
```

`CodeBlock` **只做染色，不做排版**。而「响应示例」存的是**一行 JSON**，
所以 JSON 视图里就是一整行挤到底 —— 看着像没格式化，实际是压根没做这一步。

修法：新增 `prettyRaw` —— 能 `JSON.parse` 出来就按 2 空格美化；
parse 不了（纯文本 / 半截 JSON）保持原样，不硬改；标量（数字/字符串/null）也不动。

**二、AI 来源行右侧那句提示仍然矛盾**

v1.3.5 改了头部 hint，但 `AiSourceMark` 的 `note` 还是写死的「勾了才进积木：以人判断为准」——
失败态（没有候选、没有勾选框）时它还在说勾选。

改成按状态：有候选 →「勾了才进积木：以人判断为准」；无候选 →「只做参考：以人判断为准」。

**三、真机验证**

| 检查 | 结果 |
|---|---|
| JSON 视图 | 16 行、有缩进（`{\n  "code": 0,\n  "message": "ok",…}`） |
| 纯文本不硬格式化 | `not a json at all` 原样 |
| AI 无候选 | note =「只做参考」，勾选框 0 个 |
| AI 有候选 | note =「勾了才进积木」，勾选框 1 个 |

**四、一处需要说明的返工**

上一版（v1.3.5）我把格式化加在了 `JsonTableToggle.tsx` 里的 **`ParamTable`** 组件上，
但用户看到的 JSON 视图属于**同文件另一个组件**（默认导出的 `JsonTableToggle`）——改错了地方。
这次定位到 `view === 'json'` 分支才改对。

**五、测试**：unit **119 套件 / 10,549 项**；`check` 10 类 0 错 0 警。


**v1.3.5 的行为变化（AI 面板排版统一：来源行两行、提示按状态变、定位面板去行内样式）**：

**一、AI 来源行太长导致排版挤爆**

用户报：「`断言建议·deepseek 4.1…` 太长」「排版太丑」。

原实现把 5 段文本塞进一行：`来源 · 模型 · 时间 · 耗时 · 记录 id`。侧栏宽度下必然折行，
而且 `flex-wrap` 会把「模型生成」标签挤成竖排（"模/型/生/成" 四行）。

改成**两行**：

| 行 | 内容 | 语义 |
|---|---|---|
| 第一行 | `断言建议 · DeepSeek V4.1 Flash` | 谁说的（主信息，颜色深、允许省略） |
| 第二行 | `2026-12-14 20:16:55 · 耗时 0.2 秒 · 接口记录 template-example-0002` | 什么时候对谁说的（次要、小一号） |

标签加 `white-space: nowrap` + `align-self: flex-start`，**不许再被压成竖排**。

**二、提示说「勾了才进积木」，但没有勾选框**

用户报：「提示需要勾选，但是没位置勾」。核实：失败态下 `candidates` 为空，
候选列表整块不渲染（所以确实没有勾选框），但头部提示**无条件**写着「勾了才进积木」——
提示在说一件当前做不到的事。

改成按状态变：

- 有候选 → 「看这条记录的响应体给候选断言 · 勾了才进积木 · 只读，不改记录」
- 无候选 → 「看这条记录的响应体给候选断言 · 只读，不改记录」

真机验证：失败态 `checkboxCount: 0` 且提示不含「勾了才进积木」；
成功态 `checkboxCount: 2` 且提示含该句。

**三、定位面板是唯一用行内样式堆间距的（其余三个面板 0 处）**

按「检查其他 AI 页面有没有同样问题」逐个核对四个面板的行内边距用量：

| 面板 | 行内 margin |
|---|---|
| 解释 / 断言建议 / 报告解读 | **0 处** |
| 定位建议 | **13 处** |

只有定位面板把间距写成 `marginTop: 10` 这种硬编码 —— 间距节奏和别处对不上，想调整要改十几处，
其中还有写死的 `#fffbe6` 不跟暗色主题令牌走。

改成 CSS 类 + `--sp-*` 令牌（`ai-locator-intro / -input / -actions / -alert / -notice / -block / -source / -foot / -row / -warn`），
与另外三个面板同一节奏。

保留 3 处行内样式（合理）：`CARD` 常量定义、卡片内理由行、判定行按 `verdict.tone` 动态配色。

**四、测试**：unit **119 套件 / 10,549 项**；`check` 10 类 0 错 0 警。


**v1.3.4 的行为变化（详情里关掉限高之后，折叠改成「按行折」）**：

病（v1.3.3 自己带的回归）：为了「详情只留一条滚动条」，把详情里代码块的 `maxHeight`
关成了 `none`。高度一放开，折叠就只剩 CodeBlock 的 400 行门槛 —— 95 行的 JSON 直接整段铺开，
用户反馈「以前会折叠，现在没了」。（表格视图的 5 行折叠一直没动，所以只有 JSON 视图和
Schema 这类代码块受影响。）

做法：把折叠从「按高度截」换成「按行折」，两个旋钮各管一件事 ——
`maxHeight` 管滚动容器多高，`collapseAt` 管先渲染多少行。
- `src/components/CodeBlock.tsx`：新增 `collapseAt`（默认仍 400，其余页面行为逐字节不变）；
  折叠判据从写死的 `COLLAPSE_AT` 改成算出来的 `limit`；传 0 / 负数 / 非数字回落到 400，
  并且有 4 行下限（折成两行没有意义，只是让人多点一次）。
- `src/components/JsonTableToggle.tsx`：收 `collapseAt` 并透传给三处 CodeBlock
  （JSON 视图、paramTable 兜底、表化失败兜底）。
- `src/components/RecordDetail.tsx`：新增 `DETAIL_COLLAPSE_AT = 20`，JSON 视图与
  Schema 代码块都按它折 —— 20 行约一屏三分之一，够看清是什么内容，又不会把页面撑长。
底部提示从「只渲染了前 N 行」改成「只显示前 N 行（复制仍是完整代码）」：
折叠变浅之后「渲染」这个词有点误导，实际是「先显示」。

验收（预览实测，往一条接口记录的 Body 里塞 97 行 JSON）：默认只渲染 20 行 + 「展开全部（共 97 行）」；
点开后 97 行；代码块 `scrollHeight === clientHeight`、`scrollWidth === clientWidth`；
全页仍只有详情正文一条滚动条。`test-scroll-snap.cjs` 加 7 条契约（属性存在 / 判据用 limit /
坏值回落 / 阈值落在 8–40 / 详情两处都传 / 三处透传 / 反向「不许把固定高度写回来」）。

**v1.3.3 的行为变化（详情里只留一条滚动条 · 安装器两个弹窗压成一句）**：

**一、详情正文只保留一条滚动条**
病：三层嵌套滚动 —— ① `.ant-modal-body`（v0.82.1 给所有弹窗加的
`max-height: calc(100vh - 220px); overflow-y: auto`）抖 20px；② `.record-detail-window-body`
滚 2000px；③ 里面的代码块（请求 Schema、参数 JSON）各带 `max-height: 260px; overflow: auto`
又各滚各的。窗口窄的时候右侧同时站着两三条滚动条，还分不清滚的是哪一层。
做法：
- `JsonTableToggle` 收一个 `maxHeight` 属性（默认仍 260，表单里行为一点没变），详情页传 `'none'`；
- 详情里请求 / 响应 Schema 这类纯代码字段从裸 `<div className="code-block"><pre>` 改成
  `CodeBlock` + `maxHeight="none"`，顺带白拿复制按钮、语言徽标和 400 行折叠
  （超长 schema 由它自己折，不会把详情页拉成几万像素）；
- `03-pages.css` 加一段「详情三种外壳（弹窗 / 分栏 / 抽屉）里代码块不限高、不内滚」，
  并把 `.record-detail-modal .ant-modal-body` 的限高关掉；抽屉包层加 `record-detail-drawer`
  类当作用域（否则那条规则没有对象）。
横轴同理：代码块默认 `white-space: pre` 不折行，靠横向滚动看长行 —— 长 JSON 一多，
每个块底下又多一条横向条。详情页不是编辑器，改行看更顺手，所以一起改成折行。
踩的坑（改了三轮才对）：光写 `white-space: pre-wrap` 没用 ——
`.code-block-inner` 是 `min-width: max-content`（为横向滚动而生）、
`.code-block-code` 是 `flex: 0 0 auto`，三处一起改才真收住；
只改前两处的那一轮，配合 `overflow-x: hidden` 会变成「右边被切掉」。
验收：1920×889 下全页只剩 1 条垂直滚动条，三个代码块 `scrollWidth === clientWidth`、
`scrollHeight === clientHeight`。

**二、安装器两个弹窗各压成一句**
病：运行中提示四段、已安装提示三段，用户反馈「字太多太冗余」。
做法：`build/installer.nsh` 压成各一句，信息一条不少 ——
「正在运行（关窗口后它可能缩在托盘里）。点「确定」我关掉它并继续安装，点「取消」中止。」
「已安装在 <路径>，继续会覆盖旧版（你的数据保留）。」
`/SD` 默认值（静默安装不弹窗）原样保留。
连带把钉旧句式的断言改成认语义：`test-installer.cjs`（覆盖提示 + 新增运行中提示一条）、
`test-fixes-361.cjs`（自动关 / 缩托盘 / 取消出口三条）。

**三、测试**
`test-scroll-snap.cjs` 加 6 条契约：`maxHeight` 属性存在、组件内不许再写死 `260`、详情传 `none`、
CSS 三段作用域齐全、抽屉类名在，另留反向断言「谁写回固定高度就红」。
`test-detail-placeholder.cjs` 补 `./CodeBlock` 桩（详情新增依赖，漏登记会让整套 SKIP）。

**v1.3.2 的行为变化（筛选浮层收口 · 48px 契约钉死 · 计数口径改「其它维+关键词」· 详情滚动对齐整像素 · 文档纠偏）**：

**一、筛选浮层：换掉 antd 已废弃的 `overlayClassName`**
病：`FilterPopover` 还在用 `overlayClassName`（antd 5.25+ 标废弃，控制台会警告），且 `filter-pop` 这个类
要靠「祖先里有 .ant-popover」才生效。
做法：改 `classNames={{ root: 'filter-pop' }}`，选择器从 `.ant-popover.filter-pop` 收紧到 `.filter-pop`；
`aria-haspopup="dialog"` 常驻（关着也不撤），`aria-controls` 只在展开时挂 —— 关着时浮层内容
不在 DOM 里，指向空 id 比不给更糟。列表侧删掉已无对象的 `bar` 让位 CSS 两条（`.pg-head:has(.pg-head-side) .pg-bar`
系列，全仓 `bar={` 命中 0 次），留痕注释写在原处。

**二、48px 工具行高度：三处同源，用测试钉死**
`.collection-tools` 的高度同时出现在三个地方：TS 常量 `COLLECTION_TOOLS_H`、`02-shell.css` 的 `height`、
表头让位用的 `offsetHeader`（见 v1.3.1）。改一处不改另两处 = 表头钻到工具行底下。
新增 `scripts/test-collection-tools-offset.cjs`（12 条）：三处取整数并断言相等；反向断言
「规则体内不许出现 min-height/max-height」「其余片段不许有第二份高度声明」；
还守了 `* { box-sizing: border-box }`（否则 1px 下边框会让实际高度变 49）。
踩的坑：`CollectionPage.tsx:117` 的**注释**里就原样写着 `sticky={{ offsetHeader: COLLECTION_TOOLS_H }}`，
只取第一个匹配会把注释当接线、测试永远绿 → 改成遍历所有匹配、只认落在 `<Table … </Table>` 之间的那处。

**三、筛选计数口径：从「关键词之后」改成「其它维 + 关键词」**
病：原来是先按关键词 + 所有已选维度过滤，再统计每维 —— 于是「搜了退款」时，每个维度的计数都变成
「同时满足所有维度的记录数」，用户看到一排 0，以为筛不出东西。
做法：每一维的分母 = 关键词 + **除本维以外**的已选维度；这样「点一项之后还剩多少」才是真的。
预览实测：搜「退款」→ 环境 全部 1 / 测试 0 / 预发 1 / 生产 0 / 其他 0；标签 全部 1 / 退款 1 / 支付 0。
同维多选仍是「或」、跨维仍是「且」，不变。

**四、详情内容区滚动对齐整像素**
病：行高来自「字号 × 倍数」（13px × 1.6 = 20.8），内容总高天生带小数；滚轮一格一格滚时
`scrollTop` 长期停在 .8 / .4 上，重绘被四舍五入 —— 肉眼看到「偶尔蹦一下」，逐格滚最明显。
做法：新建 `src/scrollSnap.ts`（`attachPixelScroll` / `usePixelScroll` / `attachNearestScroller`）：
滚动后把 `scrollTop` 复位到最近整数，差值 < 0.05px 不写（不跟惯性滚动打架、也不会自己触发自己），
一次滚动只排一个 rAF，监听 passive。三个容器都挂：弹窗正文、分栏内嵌正文、以及抽屉分支
（抽屉的滚动容器是 antd 自己的 body，拿不到 ref → 用包层往上找最近的滚动祖先）。
**明确没用** `scroll-behavior` / `scroll-snap` —— 那两个管「滚到哪」，改不了「停在 .8 上」，
snap 还会把用户手动滚的位置吸到某些点。`scripts/test-scroll-snap.cjs`（21 条）用假元素 + 假 rAF 真跑，
并有「不许拿 scroll-snap 冒充」的反向断言。

**五、文档纠偏（这次不是加功能，是清账）**
- `docs/接续指南.md` 状态表/命令块里 6 处数字过期：unit 116→119 套件、10517→10577 项、
  `test:all` 113→124 套件、`test:env` 236→239 项、「两套口径」那段还停在 5253/5269/5396（v0.6x 的数量级）。
- 结构与事实两手都错：`SCHEMA_VERSION` 一处写 7 一处写 10（实际 **11**）、`main.js` 655→**982** 行、
  IPC 17→**23** 个域、preload 145→**149** 个方法、守卫「133 通道 / 40 个路径通道」→「白名单 6 + 前缀 1 / **41** 个」。
- 防线表里的项数全部刷新：`test-sniff-highlight` 151→252、`test-sniff-browser` 85→107、
  `test-guard-paths` 104→117、`test-data-safety` 74→234、`gui-smoke` 45→48、`jmeter-launcher` 52→53。
- env 档的 `REPORT_ROOT` 原来写 `D:\AI_Workspace\jmx\压测结果`，照抄会直接报「缺少 1 个目录」→ 改 `jmx\TestResult`。
- 基线命令那句「应该 64 套件 / 5490 项」→ 119 套件 / 10582 项。
- **防复发**：状态表里加一句「具体数以日志 `套件 N/M 通过` 为准，别抄本文 —— 抄一次就旧一次」。

**v1.3.1 的行为变化（工具行从页头搬回列表上方）**：

**起因**：v1.3.0 把「搜索 + 排序 + 筛选」塞进了页头的 `bar` 槽，页头变两层、矮屏上很挤。

**做法**：
- `CollectionPage.tsx` 不再给 `PageShell` 传 `bar`，改用新的 `.collection-tools` 行（sticky 在 `.pg-body` 顶部，
  `height: 48px` 对应常量 `COLLECTION_TOOLS_H`）；批量操作条搬成独立的 `.collection-bulk`。
- 表头让位靠 `<Table sticky={{ offsetHeader: COLLECTION_TOOLS_H }}>`，**不是 CSS**：antd 会把表头抽进
  `.ant-table-sticky-holder` 并用内联 `top` 定位，传 0 时滚到 48px 表头整条盖住工具行（实测踩过）。
  CSS 里 `.pg-body:has(.collection-tools) .ant-table-thead > tr > th { top: 48px }` 只做兜底。
- 两处 48 必须一致，TSX 与 CSS 的注释里互相点名——改一处就会出现「表头钻到工具行底下」。

**v1.3.0 的行为变化（筛选改浮层 + 同维多选）**：

详细说明见 GitHub Release `v1.3.0`。要点：

- 筛选从「通栏折叠卡」换成绝对定位浮层：展开不推走列表，点空白处收起。
- 同维度可多选（维度内是「或」、维度间是「且」），触发器上挂「几维在筛」的小数字。
- 顺带修掉页头右侧按钮组 `position: absolute` 压住工具行最右端控件的真 bug（点不着）。
- 清掉右栏常驻详情留下的一整层死 CSS（`.collection-rail` / `.collection-body--split` 等）与 14 条钉在上面的断言。

**v1.2.0 的行为变化（筛选条统一到表格上方 · 编辑与详情同宽 · 编辑器行号 · 名称格标签整格居中 · 修一个数据安全的错误码丢失）**：

**一、筛选从右栏搬到表格上方（四类索引页共用一个组件）**

**起因**：v1.1.0 把「查看详情」改成居中窗口之后，`runs`（测试执行）那套
`layout: 'split'` 的右栏里只剩一张筛选卡，列表被挤成整宽的三分之二 ——
筛选跑到侧边、表格变窄，跟其它资产页完全两种长相。

**做法**：
- 新建 `src/components/FilterCard.tsx`（纯展示：标题「筛选」+「N 项生效」+ 展开/收起 +
  口径提示 + 每维「全部」行 + 计数胶囊 + 清空按钮）。
- `CollectionPage.tsx` 里原来内联的那套筛选用 JSX 换成它；`CasePage.tsx`（案例分析）、
  `JmxPage.tsx`（压测脚本）把工具条上的 `Segmented` 也换成它 —— 三页筛选长得一模一样。
- `shared/collections.js` 删掉 `runs` 的 `layout: 'split'`。框架里那条 split 分支暂时留作
  死代码（下一轮清理时一起删）。
- 默认折叠，展开状态只存组件内存、不写设置库。

**一个必须守住的细节**：计数胶囊上的数字和「点下去能筛出几条」必须用**同一个谓词函数**
（三页都抽了一个 `passes()`）。否则迟早出现「点进去 3 条、胶囊上写 4 条」这种最难的 bug。
另外计数是在「除本维之外其它维都生效」的交叉条件下算的，不是拿全量 `count` 直接显示。

**二、编辑窗与详情窗同宽**

**症状**：编辑窗 640、详情窗写死 840，用户截图批注「一大一小很难看」。
更麻烦的是这俩是两个独立组件，宽度各写各的，改一边另一边不知道。

**修法**：`src/dialogWidth.ts` 新增 `dialogWidthOf(conf, fallback = 'xl')`，
`RecordForm.tsx` 和 `RecordDetail.tsx` 都调它（缺省 `xl` = 860）。
某个集合要窄，在 `shared/collections.js` 里写一句 `dialogWidth: 'md'`，两边一起变。
顺手把两处裸数字收进四档：`PageElementsEditor.tsx` 的 720 → `DIALOG_W.lg`、
`AiLocatorPanel.tsx` 的 780 → `DIALOG_W.lg`（780 离 720 更近）。

**三、代码编辑器加行号**

行号不是装饰，是定位工具 —— 报错说「第 48 行」，用户得能在编辑器里数得到。
三条硬约束（踩了就是「号和人错位」）：

1. 行号的字号 / 行高必须和文字层同一组值（`FOX`），否则滚到第 200 行就差出半行；
2. 行号栏自己是一个 `overflow: hidden` 的容器，**内容是一整块带 `\n` 的文本**，
   不是一堆 `<div>` —— 一整块才能保证每行高度和文字层逐行重合；
3. `scrollTop` 由 textarea 单向灌进来（textarea 是唯一的滚动权威）。

宽度按最大行号位数算（`Math.min(4, 位数) * 9 + 18`，最多 4 位），
文字层的左内边距让开它；**横向滚动时行号钉在原地不动**（只跟纵向）。

**四、名称格两列网格（标签整格居中）**

**症状**：接口列表的名称格是「徽标 + 名称 + 标签 + 第二行灰字」，
原来用 `flex-wrap` + `align-items: center`，名称一折行，标签被排进**第一行**，
于是它跟名称持平、对整格不居中 —— 用户截图批注「[123] 没保持整行居中」。

**修法**：`.title-cell-block` 改两列网格。
左列 `.title-stack`（纵向：徽标+名称 / meta 灰字），右列 `.title-tags`
用 `grid-row: 1 / span 2` 跨两行 + `align-self: center` —— 整格垂直居中，
这是 flex 的「行内居中」跨不了行、只有网格能做到。

**五、真 bug：sql.js 的 `SQLITE_*` 错误码把「不是数据库」的错吞了**

单元测试 `test-data-safety.cjs` 抓到一条红：

```
FAIL  inspect：不是数据库 → DB_UNREADABLE  -> "file is not a database"
```

**根因**：`electron/store.js` 的上层一直用「**有没有 `code`**」判断「这是不是我们自己造的错」，
有就原样 re-throw。但 sql.js 新版本给 SQLite 原生错误也挂上了 `code`
（`SQLITE_NOTADB` / `SQLITE_CORRUPT` …），于是「不是数据库」这种错被当成自家错误抛出去，
**丢掉了 `DB_UNREADABLE`** —— 界面只剩一句英文 `file is not a database`，
认不出该走哪条提示。

**修法**：`errWithCode()` 造的错误加 `appError: true` 标记，
三处 re-throw 的判据从 `e.code` 改成 `e.appError`（`store.js` 的 inspect / restore / import 三条路径）。
改完 `test-data-safety.cjs` **234/234**。

> 附带说一句环境事故：本轮 `npm test` 一度卡死 20 分钟，不是脚本慢 ——
> `npm install` 只装了 `node_modules\electron` 的包目录、没装二进制，
> `require('electron')` 于是去 GitHub 下载 100MB，本机网络不通就一直挂着。
> 手动放一份 `electron-v45.7.0-win32-x64.zip` 进去就正常了。**这是环境问题，与仓库代码无关。**

**六、测试**

- unit 档：**116 套件 / 10534 项**（10529 通过 + 5 项显式跳过），138.5s
- env 档：**5 套件 / 239 项**（238 通过 + 1 项显式跳过），38.9s（含真机 GUI 冒烟 48/48）
- 新增套件：`scripts/test-dialog-width.cjs`（编辑/详情同宽的契约：两边都走 `dialogWidthOf`、
  四档取值、没有裸数字回潮）

**v1.1.1 的行为变化（修复 v1.1.0 引入的重伤：所有资产「查看详情」全炸 · React #310）**：

**一、症状**

用户报：「所有资产的查看详情有问题」，报错 `Minified React error #310`，
出错区域覆盖 `collection:sites` / `collection:sqls` 等**全部集合**。

**二、根因：hooks 写在了提前 return 之后**

```js
if (!record) return null;                        // 提前 return（第 667 行）
…
const visibleDetailFields = useMemo(…);          // hook 在它后面（第 1303 行）
const detailSections = useMemo(…);               // 第 1324 行
```

`record` 为空时只执行 **27 个 hook**，有值时执行 **29 个** ——
React 检测到两次渲染的 hooks 数量不一致，直接抛 #310。

这两个 `useMemo` 是 v1.1.0「详情改居中窗口」时新加的，位置放在了提前 return 之后。
**React 的硬规则：任何 hook 都不能出现在条件分支或提前 return 之后。**

**三、修法**

把两个 `useMemo` 连同它们依赖的 `data` 一起挪到 `if (!record) return null;` **之前**：

```js
const data = (record && record.data) || {};   // 空记录用 {}，安全
const visibleDetailFields = useMemo(…);       // 过滤结果为空数组，不影响渲染
const detailSections = useMemo(…);
if (!record) return null;
```

**四、真机验证（不是看代码推断）**

用真 React + 真浏览器渲染，四种情况全过、零错误：

| 场景 | 结果 |
|---|---|
| `record = null`（走提前 return 分支） | ✅ |
| `record` 有值（完整渲染） | ✅ |
| 再切回 `null` | ✅ |
| **同一实例内 null → 有值 → null**（#310 最典型触发场景） | ✅ |

**五、新增断言防回潮**

`test-detail-placeholder` 复用现成的迷你 hooks 运行时，分别按 null / 有值走一遍，
断言 `hookIndex` 终值相等；再加一条「至少 10 个 hook」防止两边都是 0 时假绿。

反证过：把两个 useMemo 挪回提前 return 之后 → 套件立刻变红（退出码 1）；还原 → 131/131 通过。

**六、测试**：unit **115 套件 / 10,472 项**；`check` 10 类 0 错 0 警。


**v1.1.0 的行为变化（资产详情改居中窗口 + 修 Java 单文件编译必失败）**：

**一、资产详情：侧边栏 → 居中窗口**

「查看详情」从右侧常驻侧栏换成居中 Modal（`window` 模式）。字段不再平铺，按语义分区：

| 分区 | 字段 |
|---|---|
| 基本信息 | 标题 / 类型 / 结果 / 执行时间 / 关联接口 / 环境 / 场景 / 报告 |
| 执行指标 | 压测指标 |
| 结论 | 报告目录 / 上线条件 / 结论 / 外发策略 |

分区定义读 `conf.detailSections`，**没被点名又确实要显示的字段会归进末尾「其它」分区兜底**，不丢字段。
右栏因此只剩筛选卡，报告摘要（`extraBody`）跟着窗口走。

**二、Java 单文件调试：中文代码必编译失败（真 bug）**

用户报「运行直接报错，编译器设置有问题」。核实：

```
Main.java:5: 错误: 编码GBK的不可映射字符
```

调用 javac 时**没指定 `-encoding`** —— 中文 Windows 上它默认按平台编码（GBK）解码源文件，
而编辑器写出去的是 UTF-8，于是任何中文字符串都「不可映射」。

**实测对照**（本机 JDK）：

| 命令 | 结果 |
|---|---|
| `javac Main.java` | 报错，13 个「不可映射字符」 |
| `javac -encoding UTF-8 Main.java` | **退出码 0** |

修法两处：

- `javac` 加 `-encoding UTF-8`
- `java` 加 `-Dfile.encoding=UTF-8`（否则控制台打印中文乱码，实测加了才正常）

`test-codelab` 补 3 条断言：javac 必须带 `-encoding UTF-8`、文件名没被挤掉、java 带 `-Dfile.encoding`。

**三、测试断言改写（因窗口重构失效的 8 条，全部改写不删除）**

| 套件 | 旧断言 | 改写为 |
|---|---|---|
| `test-skin` ×2 | `key={detail.id}` 强制重挂载 | Modal 的 `destroyOnClose` |
| `test-exec-panel` ×5 | 常驻右栏 / 不挂抽屉 / 右栏空态 / Esc 两套文案 / 右栏顺序 | 窗口模式 / 只挂一处 / open 守卫 / onCancel→onClose / 窗口宽度 |
| `test-ai-assert-ui` ×1 | 面板在 ErrorBoundary 内 | 结构判据（旧判据比源码文本位置，重构后假红） |

**四、测试**：unit **115 套件 / 10,470 项**；`check` 10 类 0 错 0 警。


**v1.0.4 的行为变化（压测报告接上 AI 解读 + 文档终于把两种报告分清）**：

**一、根因：文档把两种报告混成一句**

用户 mock 了一份**带失败**的压测报告，仍然找不到按钮。核查后：

「报告分析」页按报告类型切成**两套视图**：

| 模式 | 触发条件 | 有 AI 入口吗 |
|---|---|---|
| `mode === 'allure'` | 目录里有 `allure-results` | 有（失败聚类卡下面） |
| `mode === 'jmeter'` | 目录里有 `result.jtl` / `statistics.json` | **从来没有** |

而 `clusterFailures` 只存在于 `electron/allure.js` —— 压测报告**根本不产生"聚类"**。

我的文档却写成「打开一份 JMeter 报告 → 滚到最后一张聚类卡下面」，
**JMeter 报告没有聚类卡**，照着这句永远找不到。这是本轮最该检讨的一处：
读者按文档操作失败时，不该先怀疑自己。

**二、文档：把两种报告分开写**

第四节改成「分两种报告，位置不同」：先教用户看目录内容认报告类型，再给 A（Allure）/ B（JMeter）
两条独立路径，各自写清按钮在页面哪个位置。总表和提示段也同步区分。

**三、功能：压测报告补上 AI 解读**

光改文档等于承认"压测报告没有这功能"。既然 `ai:clusterNotes` 的语义本来就是
「给若干分组补解读」，压测里「一个采样器」就是一个分组，复用即可，不新开通道。

新增 `jmxClusterInputs(labels)`：把**错误率 > 0 的采样器**映射成 clusters 结构 ——

- `key` = 采样器名（如 `POST /api/seckill/submit`）
- `count` = 失败数（缺失时用 `samples × errRate` 估算）
- `samples` = 一句带指标的话：「采样器 X：14400 个样本，失败 8400 个，错误率 58.33%，P95 3433ms」

全通过的采样器被过滤掉（不发给模型凑数）。面板挂在**采样器统计表下面**，
注脚按采样器名列出 —— 不改 `JmxReportSummary`（那个组件也被「导入压测报告」弹窗复用）。

没有失败采样器时显示中性说明，不静默消失。

**四、新增 `test-jmx-ai-notes` 套件（12 项）**

从 `ReportPage.tsx` 里把 `jmxClusterInputs` 函数体切出来跑（不是这儿抄一遍——抄一遍就失去意义）：
映射正确性 5 条、过滤规则 1 条、边界 4 条、批量数据 2 条。

**五、测试**：unit **115 套件 / 10,466 项**（新增 12 项）；`check` 10 类 0 错 0 警。


**v1.0.3 的行为变化（报告页空聚类提示放错了分支，这次真正修对）**：

**一、上一版改错了地方**

用户报「这份没失败的报告，没看见那行灰字」。核实后是我 v1.0.2 的问题：

```jsx
{!clusters.length ? (
  <Alert type="success" message="没有失败用例" />   // ← 空聚类走的是这条
) : (
  clusters.map(…)                                    // ← 我把提示加在了 else 里
)}
…
{noteInputs.length ? <面板/> : <div className="ai-cluster-empty-hint">…</div>}   // ← 永远走不到
```

`clusters` 为空时，页面走的是**已有的 success Alert 分支**，我加在 `else` 里的提示是死代码 ——
这也是为什么你「没看见」。

**二、这次放对位置，并且分两句说**

修的过程中意识到一个语义问题：原来我把「所以没有可加注脚的地方」塞进 success Alert 的 `description`，
等于**一个绿框既报好消息（没有失败）又讲某功能用不了**。

参照 `AllureArchive` 的既有做法 —— 它不能归档时是**单独 toast 说清原因**，注释原话是
「只给一个灰按钮，用户会以为是软件坏了」—— 不可用说明应当独立成句。

现在拆成两个并列元素：

- **绿框** `<Alert type="success">没有失败用例</Alert>`（保持不变，这是好消息）
- **中性说明** `AI 加注脚 · 没有失败聚类，所以这里没有「让模型加注脚」。跑出失败用例后重新导入报告即可。`

样式对齐 `.ai-unavail`（虚线 + 极浅底），一眼看出是「说明」而不是「警告」。

**三、清理**

删掉那段永远走不到的 `ai-cluster-empty-hint` 分支及其 CSS —— 留着会误导后来人以为它在生效。

**四、测试**：unit **114 套件 / 10,454 项**；`check` 10 类 0 错 0 警。


**v1.0.2 的行为变化（报告页「没有失败聚类」时不再静默消失 + AI 文档路径写死）**：

**一、报告分析页：没有失败聚类时给一句说明**

用户报「压测报告的解读按钮未找到」。核实：

```js
{noteInputs.length ? <AiClusterNotesPanel … /> : null}   // ← 没有聚类就整块消失
```

而 `noteInputs` 来自 `data.clusters` —— 报告里**没有失败用例**（或还没解析出聚类）时它是空数组，
AI 面板连同按钮一起不见，连句"为什么没有"都不说。这与 v1.0.0 修的 AI 面板是同一类问题。

现在：没有聚类时留一行灰字「这份报告没有失败聚类，所以没有可加注脚的地方。拿到失败用例的报告后，
这里会出现「让模型加注脚」」。

**二、「测试执行-压测记录」里没有加注脚（事实澄清，不是 bug）**

核查确认：`AiClusterNotesPanel` **只挂在 `ReportPage`**，记录详情里从来没有它。
记录详情里只有 `AiExplainPanel`（「让模型解释一下」）。

→ 这是**文档表述问题**（上一版把两处混在一起说），不是缺功能。

**三、AI 文档：路径写死、边界说清**

原「④ 让模型加注脚」一节写的是「左侧导航 → 测试执行 → 打开一份 JMeter 报告」，
但"报告分析页"到底怎么进、按钮在页面哪个位置，都没写清 —— 前后读起来自相矛盾。

现在改成 5 步可照做：导航「测试执行」→ 点「去报告分析」→ 左上角选/导入报告 →
默认停在「聚类」视图 → 滚到最后一张聚类卡下面。

并补了三条明确边界：

- ⚠️ 这个按钮**只存在于报告分析页**，测试执行的记录详情里没有
- 三种看不到的情况（无失败聚类 / 还没解析 / AI 没配）分别会看到什么
- 「它不会出现在：记录详情、接口详情、代码生成页」

**四、一条测试断言从「位置近似」改成「结构判据」**

`test-ai-report-notes` 里原本用「面板到容器结束 < 200 字符」判断"在同一个滚动列里"。
v1.0.2 给空聚类加了提示后距离变成 293，出现**假红**。

改成判结构：面板必须在 `.report-clusters` 开标签之后，且二者之间不出现 `report-tests` / `report-header`
这类兄弟区块。语义更准（这才是"同一个滚动列"的意思），也不会因为多几行文案就误报。

**五、测试**：unit **114 套件 / 10,454 项**；`check` 10 类 0 错 0 警。


**v1.0.1 的行为变化（找到 AI 按钮不出现的真正根因：capabilitiesOf 漏返回 8 个字段）**：

**一、根因：capabilitiesOf 少返回了一半字段**

用户在接口详情里始终看不到「生成断言建议」。查下来不是 AI 的问题，是**集合能力表出了问题**：

`CollectionCapabilities` 接口声明了 **15** 个字段，而 `capabilitiesOf()` 的 return 只给了 **7** 个 ——
另外 8 个**永远是 `undefined`**：

```
formPrefillAsEnv / envUrlHint / envRefreshOnSave / flowDetail /
respExamplePreview / sqlEditorField / runSummary / linkedReport
```

而 `RecordDetail` 里写着 `const isApis = caps.respExamplePreview` ——
`respExamplePreview` 恒为 `undefined`，于是 `isApis` 恒为 false，
挂在「响应示例」下面的 AI 断言面板**永远不会渲染**。

**为什么类型系统没拦住**：返回对象少给字段、消费方读 undefined，在 JS + JSDoc 下都不报错
（类型上那个字段"有值"）。所以这是典型的**静默失效**。

**连带受影响的功能**（同样一直没生效，只是还没被撞上）：

| 字段 | 影响 |
|---|---|
| `runSummary` | 执行摘要不显示（runs 集合声明了） |
| `flowDetail` | 流程步骤视图不显示（flows） |
| `sqlEditorField` | SQL 编辑器不启用（sqls） |
| `envUrlHint` / `envRefreshOnSave` | 站点地址提示与保存后刷新环境条（sites） |
| `formPrefillAsEnv` | 新建表单的「作为环境」预填 |
| `linkedReport` | 关联报告锚点 |

修法：按「raw 给了就用 raw，没给就用该集合的合理默认」补齐 8 个字段；
`respExamplePreview` 的默认值不硬编码集合 key，而是按「该集合是否声明了 respExample 字段」推断。

**二、新增 `test-capabilities` 套件（13 项）防回潮**

把「声明了就必须给」变成可执行断言：每个集合的 15 个字段都不许是 undefined。
另外单独钉住 `apis.respExamplePreview === true`，以及 5 条「集合显式声明了必须落到结果上」。

反证过：把 `respExamplePreview` 那行删掉，立刻 7 条变红；恢复就绿。

**三、页面元素三个按钮边框统一**

用户反馈只有「快速识别」看得出边框。根因是三个 `border-color` 深浅差太多：
`#c7d2fe` 和 `#ddd6fe` 都是极浅色，在浅底上几乎不可见；只有 `#fcd34d` 是饱和色。

现在统一：边框都取各自色系的**中间调**，底色都用各自的极浅底，三个按钮看起来是一组。

**四、测试**：unit **114 套件 / 10,454 项**（新增 test-capabilities 13 项）；`check` 10 类 0 错 0 警。


**v1.0.0 的行为变化（修「AI 按钮到处找不到」的真正原因 + 构建产物不再堆积僵尸 chunk）**：

**一、AI 按钮找不到：不是文档问题，是设计缺陷**

用户在设置里配好了 AI（截图显示「已启用：OpenAI 兼容 · deepseek-flash，连接正常 133ms」），
但在接口详情、测试执行、代码生成页全找不到按钮。

**根因**：四个 AI 面板的渲染门都是同一句 ——

```js
if (avail !== 'yes') return null;   // ← 配置不全就整块消失，一个字都不说
```

而 `describeState()` **明明已经能给出精确原因**（未启用 / 缺服务地址 / 缺模型名 / 缺 API Key），
这个信息被直接扔掉了。后果是「没配」和「没这功能」在界面上完全无法区分 ——
用户只能反复找按钮，永远不知道自己差哪一步。

**改法**：新增 `AiUnavailableHint` 组件，不可用时留一行说明：

| 状态 | 现在显示 |
|---|---|
| 未启用 | `AI 未启用` 「让模型解释一下」需要先在 **设置 → AI 接入** 打开开关并填好服务地址和模型名 |
| 缺项 | `AI 差一步` 已开启，但还缺：API Key（填好后这里会出现「生成断言建议」） |
| 读配置失败 | 明确说读不到配置，并点明「这通常是主进程故障，不是你没配」 |
| 配齐 | 正常按钮 |

**真机渲染验证**（真 React + 真浏览器，不靠推断）：三种状态各渲染两个面板共 6 组，全部符合预期。

两条旧断言（原本钉着 `return null`）**改写成新契约**而不是删除 —— 保留了"不给点了就报错的按钮"这个原意，
并新增一条：「不可用分支里不许出现 Button」。

**二、页面元素工具条：三个按钮视觉区分**

用户反馈三个按钮长一样、下面的说明文字没有重点。现在：

- 「按顺序校验」蓝色 / 「快速识别」橙色 / 「AI 定位建议」紫色（走 AI 来源标记同色系）
- 说明文字里的 `校验` / `识别` / `AI 定位建议` **各用按钮同色加粗**，扫一眼能对上

**三、构建产物不再堆积僵尸 chunk（新发现）**

本次跑体积预算时意外发现：`dist/chunks/` 里同时躺着 `CodegenPage-3GNAY7KZ.js` 和 `CodegenPage-PQNFNVC5.js` ——
chunk 文件名带内容 hash，而 **esbuild 只写新文件、不删旧文件**，每改一次代码就多一份永远加载不到的旧代码。

后果两个：① 体积统计虚高（实测虚报 108KB，把预算顶红）；② 安装包里塞着历史版本代码。

修法：构建前清空 `chunks/`（只清这一层，dist 根下的固定文件名不动）。修完 chunk 从 18 个降到 16 个，
总量 2,161,126 字节，回到预算内。

**四、测试**：unit 113 套件 / **10,441 项**；`check` 10 类 0 错 0 警。


**v0.100.2 的行为变化（修用户报的 4 个问题：导出认选中、按钮正名、标签居中、AI 文档手把手）**：

**一、接口记录导出：多选后仍全量（真 bug）**

用户反馈「有多选功能，但无法导出指定接口，而是全量导出」。核实后：**整条链路都不接收 ids** ——
`data:export` 只认 `collection`，`store.exportAll` 也只认 `collection`；批量条里只有「移入回收站」，没有导出。

打通四处：

1. `store.exportAll(includeSecrets, collection, ids)` —— 加可选 `ids`，用 `IN (?,?,…)` 在 SQL 层筛（不是先全查再过滤）
2. `data:export` 通道接收并透传 `ids`
3. `preload` 的 `exportData` 加第三个参数
4. 前端：批量条新增 **「导出选中」** 按钮；页头「导出」在选中时也只导选中

**向后兼容**：不传 / 传 `null` / 传空数组 = 全量。设置页那种整库导出一行都没改。
6 条新断言钉住这四种情形 + 「ids 与 collection 同时给不能越过集合边界」。

**二、按钮正名：「导入备份」→「导入 JSON」**

用户反馈「实际实现的是 JSON 导入，不局限于备份文件」。核实：解析走的就是通用 JSON（version 1/2 都收），
叫「导入备份」确实误导 —— 会让人以为只能导回自己导出的东西。改成 **「导入 JSON」**。

**三、列表：标签与接口名没有垂直居中（真 bug）**

`CollectionPage` 里给名称格挂了 `title-cell-block` 这个类，但 **CSS 里根本没定义它** ——
于是退回 flex 默认的 `align-items: stretch`，方法徽标被拉到和名称同高，视觉上不居中。补上定义：

```css
.title-cell-block { align-items: center; flex-wrap: wrap; row-gap: 2px; }
```

**四、AI 文档：按钮名全写错了**

用户「接入 API 之后没找到文档里提到的 AI 按钮」。核实后是**文档的错**，界面文案和文档对不上：

| 能力 | 文档里写的（错） | 界面上真实的字 |
|---|---|---|
| 失败原因解释 | 「AI 解释」 | **让模型解释一下** |
| 断言建议 | 「建议断言」 | **生成断言建议** |
| 元素定位建议 | 「建议定位」 | **生成候选** |
| 压测报告解读 | 「AI 补注脚」 | **让模型加注脚** |

文档新增 **「0. 手把手：从零到看见第一个 AI 按钮」** 一节：

- 设置页左栏第 3 项是「AI 接入」，四个字段各填什么（含 DeepSeek 的真实示例）
- 「测试连接」在哪、绿了红了分别意味着什么
- **四个按钮各自在哪个页面的哪个位置**（含「测试执行记在报告摘要下面」「接口记录在最近执行下面」这种具体坐标）
- 看不到时的 5 种排查路径 —— 尤其点明「开关关着时整块不渲染，不是灰按钮」

**五、测试**：unit 113 套件 / **10,439 项**（+6）；`check` 10 类 0 错 0 警。


**docs: AI 功能说明重写（v0.100.1）—— 每个能力都给出「点下去到底发了什么字、回来什么」**：

用户反馈原文档「不够直白，想看到点击 AI 键之后输入了什么、输出了什么」。重写后 254 → **510 行**，
所有报文**从真实代码路径跑出来**（`buildXxxMessages` / `shareForModel.forRecord` / `parseXxxReply`），不是手写示例。

**每个能力现在都有四步可见**：

1. **点之前记录长什么样**（带真实域名、真实密码的原始 JSON）
2. **脱敏后变成什么**（`test.example.com` → `host-1`、密码 → `***`、`hits` 列出 4 处命中）
3. **真正发出去的 SYSTEM + USER 全文**（一字不改贴出来）
4. **模型回来后解析成什么结构**（含 `warnings`）

**三个比「成功案例」更有信息量的补充**：

- **断言建议的失败路径**：故意用错字段名（`jsonPath` / `expected` / `why`），演示 4 条候选**全部被丢掉**并逐条说明原因；
  并解释了为什么不宽容收下 —— 猜错字段的后果是生成假断言，跑起来永远绿，比空手更糟。
- **定位建议的四条校验结果**：`found=8`（不唯一）/ `found=1 visible=false`（不可见）/ 只有一条通过，
  直观展示 `found===1 && visible && !inIframe` 这个门槛在拦什么。
- **段标题不听话也不炸**：模型把「我不确定的地方」写成「拿不准的」，解析器靠同义词表仍正确归类。

另：每个能力仍保留「完整预演」的路径流程图（4 个），错误码给出按能力的对照表。


**v0.100.0 的行为变化（checkJs 从「只查 2 个文件」到「全量 0 错」，并抓出 3 个真 bug）**：

**一、先修门禁，再补标注（顺序很重要）**

摸底时发现一件比"有多少错"更要紧的事：**全仓没有任何 tsconfig 包含 `electron/` 的绝大部分文件**。

| 项 | 之前 | 现在 |
|---|---|---|
| `tsconfig.preflight-main.json` 的 include | **只有 2 个文件**（ipc-errors / ipc-guard） | `electron/**/*.js` + `shared/**/*.js` |
| `types` | `["react","react-dom"]` | 加了 `node`（否则 fs/process 全报 Cannot find name） |

也就是说：`electron/` 下 40+ 个文件（含整个 sniffer、压测链路、数据库层）**从来没过过类型检查**。
补标注之前先把范围接上，否则补完的东西没人拦、迟早漂回去。

**二、基线机制（为什么不是"必须 0 错"）**

159 个错要分几批清。如果要求"必须 0 错才开门禁"，那这几轮里新加的错误**没人看得见**；
直接全开又会让 `check` 一直红、人开始无视它（评审 §1.5 说的那类假红）。

所以引入 `CHECKJS_BASELINE`：超过基线 → 红（有人加了新的）；低于基线 → 绿 + 提示调低；**只许降不许升**。
本轮内从 159 清到 0，基线随之归零 —— 现在就是「必须 0 错」，机制保留着以备将来。

**三、抓出 3 个真 bug（全是类型检查才有、正则断言抓不到的）**

| # | 位置 | 问题 | 后果 |
|---|---|---|---|
| 1 | `updater.js` `downloadSegment` | 调 `resetIdle()`，但定义在**另一个函数 `probe` 的作用域里** | 分段下载超时触发即 `ReferenceError` |
| 2 | `updater.js` `probe` | idle 回调里写 `received`，但 `probe` 里**没这个变量**（它只探大小不下载） | 同样超时即崩 |
| 3 | `jmeter-run.js` | `state.paths.stdoutPath` —— 定义的字段叫 `stdout` | `stdoutLog` 永远是空 |

前两个是我 v0.92.0 加下载超时时引入的。**为什么当时的 4 条断言没抓住**：它们是跨全文正则
（`/res\.on('data')…resetIdle\(\)/`），只能证明"文件里有这两样"，证明不了"调用点在定义点的作用域内"。

**四、补了作用域断言防回潮**

`test-updater` 新增 3 条：按**函数体切片**判，`downloadSegment` 必须自己定义 `resetIdle`、
`probe` 不许引用不存在的 `received`。反证过：把定义改名 → 立刻红；恢复 → 绿。

**五、标注纪律（可核查）**

| 项 | 数量 |
|---|---|
| `@ts-nocheck` | **0** |
| `@ts-ignore` | **0** |
| `@ts-expect-error` | **1**（`main.js` 顶层 `return`，CommonJS 合法但 tsc 按 ESM 判属误报；Node 实测确认过） |
| `@param any` | 27 处，都有理由（任意 JSON 形状的记录正文 / 响应体 / 测试替身） |

另：`rpc.js` 的 `route()` 原来漏了 `@param {{ ipc?: boolean }} [opts]`，导致调用点被误报「少传参数」。
补上标注后，`main.js` 那处 `@ts-expect-error` 自动失效并撤掉 —— 这正是"能真修就别豁免"。

**六、结果**

- `electron/**` + `shared/**` 的 checkJs 错误：**552 → 0**
- unit 113 套件 / **10,433 项**；`check` 10 类 **0 错 0 警**
- 56 个文件、+1695/−293 行，其中**非注释改动约 20 行**（三处等价改写 + 两个真 bug 修复）


**docs: 新增 `docs/AI功能说明.md`（AI 四个能力：用在哪、怎么用、每次调用会发生什么）**：

按用户要求，给四个 AI 能力各写了一段「一次完整调用会经历什么」的预演，按真实代码路径走：

- **失败原因解释** `ai:explain`：三道闸门 → 脱敏 → 三段输出（原因/下一步/拿不准）
- **断言建议** `ai:suggestAssertions`：多一道「有没有响应体」检查，候选勾了才进流程
- **元素定位建议** `ai:suggestLocators`：候选出来后**逐个跑真实页面校验**，`found===1 && visible && !inIframe` 才能采纳
- **压测报告解读** `ai:clusterNotes`：聚类是本地算的，模型只补注脚，不动结论

顺带核实并写清了两件容易记错的事：

1. **错误码不是四个通用**：`no-record`/`blocked` 只在部分能力里，定位建议有 `no-html`、报告解读有 `no-clusters`。文档里给了按能力的对照表。
2. **脱敏函数不是单一 `forDigest`**：聚类通道同时用 `forDigest`（白名单）+ `forPaste`（错误样本），失败解释/断言建议用 `forRecord`（整段脱敏）。

写文档时发现自己记错了这两处，已按代码改正（不是照记忆写）。


**v0.99.1 的行为变化（.prev 快照真成「上一代」+ 设置写入即归一 + mockApi 从 schema 派生）**：

**一、`.prev` 快照：修掉两个会让回滚失效的 bug**

`.prev` 是「上一代完整库」，用户误删数据后靠它回滚。原来有两处让它**回滚到错误的时间点**：

1. **60 秒时间节流**：60 秒内连续保存多次，`.prev` 停在较旧那份 —— 回滚回到 2 分钟前而不是上一次保存。
2. **先 checkpoint 再拷**：checkpoint 会把 `-wal` 并进主库，并完再拷，拷到的和主库一模一样 —— **回滚价值为零**。

第 2 条是实测发现的（连续保存 3 次后 `close()`，`.prev` 与主库内容完全相同），不在原计划里。

**改法**：先留上一代 → 再 checkpoint；拷不拷**不看时间、看成本**。

用实测数据拟合拷贝成本模型（固定开销约 0.9ms，速度约 3.5 MB/ms）。单次快照耗时实测：

- 76 KB → 0.94 ms（约占 save+persist 基线 13%）
- 484 KB → 0.99 ms（约 14%）
- 2.05 MB → 2.04 ms（约 29%）
- 11.96 MB → 4.55 ms
- 59.52 MB → 18.29 ms

判据：单次快照成本超过基线 35% 才开始隔次摊销，且**最多连续跳过 20 次**（再大的库也不让 `.prev` 无限期停在很久以前）。
真实用户库（76~484 KB）算出 skip=0 —— **每次都拷，`.prev` 严格是上一代**，正是要的语义。

**二、设置写入即归一**

原来「写库存原值、读出来再归一」：界面看到的是干净的，但库里的脏值会一直躺着。手改过 `data.db`、
或导入别人备份之后，脏值就是永久的，而且**排查时从库里看到的值和实际生效的值对不上**（最费时间的那种不一致）。

现在落库的值本身就是规范值，「库里的」「生效的」「界面显示的」三份终于是一份。值被改动时 `console.warn` 留一行痕。

**顺序是安全性的一部分**：4 个「会被真的执行」的路径键（`jmeterPath` / `pythonPath` / `mvnPath` / `javaHome`）
在归一里**整键跳过**，`checkExecSetting` 那段一行未动。

> 反直觉的一点值得记：归一**排在 exec 校验前面**时，真正会被绕过的是 `false` / `0` 这类 falsy 输入 ——
> 它们被洗成空串（等于「不指定，走自动探测」），于是「你填的东西不对」被悄悄改写成「你没填」。
> 第一版断言拿 cmd.exe 当探针（非法路径是真值，洗不掉）测不出顺序问题，属于**假绿**；
> 改用 `false` / `0` 后把归一挪到校验前面，那两条立刻变红。

**三、mockApi 从 schema 派生**

`src/mockApi.ts` 原来有一份手写默认值，当前值恰好与 schema 一致但**没有机制保证跟得上**。
现在 = schema 的 DEFAULTS + 预览专用覆盖（15 个键），其余跟着 schema 走。

顺带把 3 个套件里「grep 源码字面量」的 mock 断言改成**真跑 esbuild 加载 mockApi 再读值**，
同一个契约、验证方式从读文本变成读行为。

**四、连带修的两处**

- `artifacts.cjs` 的后端专用清单里删掉 `settings-schema.js`：它零 node 内建（只 require 纯算术的 weatherFx），现在真的被 `src/` 引用了；
- 9 个「stub 掉 electron 再加载 main.js」的套件补 `protocol` 桩：v0.97.0 起 main.js 在模块加载时就会调 `protocol.registerSchemesAsPrivileged`，桩里没有它就会加载抛错、被判「零断言」。

**五、测试**：unit 113 套件 / **10,430 项**（+27）；`check` 10 类 0 错 0 警。


**v0.99.0 的行为变化（补齐评审第 14 条：共享层边界断言 + 结项报告）**：

**一、共享层边界（评审 P2 第 14 条，之前确实漏了）**

`shared/` 里混着两类模块：前后端共用的纯函数，和**只有主进程能用**的（`codegen.js` 顶部 `require('ejs')` → `fs`；
`runners.js` → `path`）。渲染层误引后者的后果：模板引擎和 fs 被打进浏览器包，**构建不报错**，运行到那行才炸。

这条规矩以前靠 5 个文件各写一遍注释维持 —— 说明已经被撞过 5 次。现在变成 `check` 第 10 类断言：

- `src/` 里出现对后端专用模块的 import → 红；
- **反向自证**：清单里的模块必须真的 require 了 node 内建，否则说明清单过期，该删掉。

反证过：在 `src/` 里加一行 `import ... from '../shared/codegen'`，`check` 立刻报「渲染层 import 了后端专用模块」；删掉后回绿。

**二、结项报告**

`docs/结项报告-2026-12-13-评审改造.md`：评审 20 条逐条对账、6 个过程中发现的新问题、关键数字对比、
以及 5 条值得记住的经验（假绿、断言钉住错误行为、真机验证不可替代、口径错了护栏会自欺、报错点离原因很远）。

**三、测试**：unit 113 套件 / 10,403 项；`check` **10 类** 0 错 0 警。


**v0.98.0 的行为变化（ESM 拆包 + 5 个重页面按需加载：首屏 js 从 2.06MB 降到 1.81MB）**：

**一、构建从 IIFE 单文件改成 ESM + 代码分割**

`--format=iife` + `--outfile` → `--format=esm` + `--outdir` + `--splitting`。
产物从「一个 app.js」变成「app.js 入口 + chunks/*.js」，`index.html` 的 script 加 `type="module"`。

能这么做的前提是 v0.97.0 把页面从 `file://` 换到了 `app://` —— `file://` 下 `import()` 会被 CORS 挡死。

**二、5 个重页面改成 React.lazy**

依据是构建产物的真实体积挑的：JmxPage 45KB / SettingsPage 38 / ScriptGenPage 34 / CodegenPage 26 / CodeScanPage 24。
**不拆 CollectionPage**（38KB）—— 它是首屏默认落点，拆了只是多一次往返。

配套三件事：

- `Suspense` 包裹，fallback 用**静态骨架块**（不用 spinner：chunk 几十毫秒就到位，转圈反而像卡住）；
- `Suspense` 在 `ErrorBoundary` **里面** —— chunk 加载失败要能被错误边界接住，而不是静默白屏；
- 骨架样式进 `03-pages.css`，颜色走令牌，暗色主题自动跟着变。

**三、体积数字（真实测量）**

| 指标 | 拆包前 | 拆包后 |
|---|---|---|
| 首屏 js（入口 + 静态 chunk） | 2,161,053 | **1,850,600**（-310KB / -15%） |
| 入口 app.js | 2,161,053 | **434,074** |
| 懒加载 chunk | 0 | **259KB**（5 个页面） |
| 全量 js（含懒加载） | 2,161,053 | 2,158,858（基本持平，拆包不改变交付体积） |

**四、体积预算口径修正（这条很重要）**

原来 `test-bundle` 只量 `dist/app.js`。拆包后入口只有 424KB，只量它会让预算显示「还剩 1.8MB」——
**越拆越宽松，那是自欺**。现在判据是「入口 + 全部 chunk 的总和」，并额外断言首屏与懒加载的拆分关系：

- 有代码分割（chunks/ 至少 1 个文件）
- 首屏 = 入口 + 静态 chunk（不是只算入口）
- 懒加载 chunk 存在且体积占比 5%~60%（太小说明没拆到，太大说明首屏被抽空）
- 首屏必须比总量小（拆包真的减轻了首屏）

顺带修了 meta.json 的一致性断言：原来比「meta 输出字节 = app.js 字节」，拆包后 app.js 只是入口，
改成比「meta 入口字节 = 磁盘入口字节」—— 语义没变，只是比较对象从总和改回入口。

**五、真机验证（不是单测）**

跑真 Electron（装协议 + 18 个 IPC 域 + preload + 真产物），点了一遍：

| 验证点 | 结果 |
|---|---|
| 首屏 | 侧栏 + 7 个导航项 + 设置按钮 |
| 切到设置页 | ✅ **`SettingsPage-*.js` 按需加载，200** |
| 切到代码调试 | ✅ |
| chunk 请求 | 11 个全部 **200**，`badStatus: []` |
| 控制台错误 | **0 条** |

**六、测试**：unit 113 套件 / **10,403 项**；`check` 9 类 0 错 0 警。


**v0.97.0 的行为变化（页面加载从 file:// 换成 app://，为将来的 ESM 拆包铺路）**：

**一、为什么换**

`file://` 有两个硬限制：① `import()` / `<script type="module">` 会被 CORS 挡；
② origin 是 opaque，CSP 的 `'self'` 语义很别扭。`app://` 是标准协议（standard + secure + corsEnabled），
页面有正常 origin（`app://bundle`）。

**这一版只换加载方式，产物仍是单个 IIFE `app.js`，功能零变化。**
风险隔离在"加载链路"这一层，将来拆包才有地基。

**二、踩到并修掉的三个坑（都是真机验证才暴露的）**

1. **`app.registerSchemesAsPrivileged` 在 Electron 45 已不存在** —— 实际是 `protocol.registerSchemesAsPrivileged`。
   传错对象的后果：协议没注册成标准协议 → `app://` 变未知协议 → **白屏**，而控制台只说 "Failed to load"。
   现在有回归断言钉住这条（传 app 会抛错并提示去 protocol）。
2. **CSP 的 `'self'` 不覆盖 `app:`** —— 必须显式加 `app:`，否则第一个脚本就挂。
   同时保留 `'self'` 是为了让回退开关（`TT_LEGACY_FILE_PROTOCOL=1` 走 file://）共用同一份 CSP。
3. **`app://bundle/../../etc/passwd` 不是穿越** —— WHATWG 的 URL 解析器会**先归一化 `..` 段**，
   到处理器这层已经是 `/etc/passwd`（落在 dist 内、文件不存在 → 404）。
   真正要挡的是**编码变体**（`%2e%2e%2f`、`..%5c`），那些解码后才出现 `..`，必须 403。
   守卫的判据也改成「解析后的绝对路径必须落在 dist 内」，而不是"字符串里有没有 .."。

**三、回退开关**

`TT_LEGACY_FILE_PROTOCOL=1` 时仍用 `win.loadFile()`（file://）。白屏时用户能立刻自救，不用等我发版。
另外 `loadURL` 失败会自动 `loadFile` 兜底一次。

**四、顺带加了启动自检（`TT_SELFCHECK=1`）**

换协议之后最坏的表现是白屏，而日志里只有一句 `did-fail-load`。这个钩子把页面真实状态写进 json：
`location` / `origin` / 有没有 `window.api` / `#root` 子节点数 / 有没有侧栏 / 导航项数。
以后遇到"用户说打开是白屏"，让他带这个开关跑一次，就能区分是协议没加载、IPC 没起来、还是 React 挂了。
正常启动零开销、不写文件。

**五、真机验证（不是单测）**

用与真实启动等价的路径（装协议 + 装 18 个 IPC 域 + preload + 真产物）跑 Electron：

| 检查 | 结果 |
|---|---|
| URL | `app://bundle/index.html` |
| origin | `app://bundle`（正常 origin） |
| `window.api` | 存在 |
| React 挂载 | `#root` 有子节点、骨架屏已隐藏 |
| 侧栏 | 渲染出 **7 个导航项** + 设置按钮 |
| IPC | 18 个域 / 145 个方法全注册 |

页面正文是真实的「工作台 / 本地存储 / 资产 / 网站管理 0 条」。

**六、测试**：unit 113 套件 / **10,398 项**（新增 `test-app-protocol` 45 项）；`check` 9 类 0 错 0 警。

> 顺手修了一处扫描误报：`test-ipc-unique` 的通道正则会把 `protoApi.handle('app', …)` 也当成 IPC 通道
> （app:// 上线后立刻 +1）。现在收紧到「裸 handle( 或 ipcMain.handle(」，用负向后瞻排除别的对象的成员调用。


**v0.96.0 的行为变化（设置项收成一张表 + 修掉进程退出的 libuv 断言）**：

**一、设置项单表化：新增设置从改 4~5 处降到 1 处**

原来一个设置要同时改：`ipc-settings.js` 的 `allowed` 白名单（29 键手写）、`main.js` 的 `DEFAULT_SETTINGS`（31 键手写）、
`shared-helpers.publicSettings()` 的归一表达式、渲染层消费者。漏一处的表现是「设置页拖了没反应」，且不报错。

现在唯一事实源是 `shared/settings-schema.js` 的 `SETTINGS` 表（键 → 类型 / 默认值 / 归一 / 是否下发 / 是否可写 / 是否可执行），
`DEFAULTS` / `ALLOWED_KEYS` / `PUBLIC_KEYS` / `EXEC_KEYS` / `INTERNAL_KEYS` 全部派生，三处改为引用。

**刻意没进 schema 的三样**（都有理由，不是漏了）：

- `hasPin`：业务派生（渲染层要的是「有没有设过 PIN」，不是一个存储键）；
- 7 个子目录的推导：要读盘建目录，在 `workspace-derive.js`；
- 四个「会被真的执行」的路径校验：要 `fs.statSync` + 错误码，仍在 `shared-helpers` 的 `EXEC_SETTING_RULES`（一行未改）。

`pin` / `trayHintShown` 仍不在白名单：前者只能走 `pin:set`（旧 PIN 校验 + 试错节流），后者是内部标记。
现在豁免跟着键走（`writable:false` + 必填的 `why`），不再是脚本里硬编码一个集合。

**防回潮**：`checkSettingsWiring()` 从 3 条扩到 6 条，新增的正向禁令是——
谁在 `ipc-settings.js` 里再写 `const allowed = [...]`、或在 `main.js` 里再写 `const DEFAULT_SETTINGS = {...}`，`check` 直接红。
另外 `schema 标 exec 的键集` 与 `EXEC_SETTING_RULES 的真键集` 双向对账。

**行为一致是证出来的**：一次性对比脚本喂 34 组脏输入（null / 空串 / 0 / 越界 / 字符串数字 / NaN / `__proto__` / `constructor` …）
× 31 键，共 **1474 次逐键比对全部相等**（含键顺序与整包 JSON）。

**二、修掉进程退出的 libuv 断言（v0.95.0 那条豁免已删）**

现象：`test-startup` 打印 12/12 全过，退出瞬间崩 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`。

**根因不是数据库句柄**（我先怀疑错方向了）：是 **sql.js（WASM）的惰性编译** —— V8 把大量函数的首次编译任务派给后台线程，
结果靠 `uv_async` 回投主线程；同一 tick 里 `process.exit()` 已让 async 句柄进 CLOSING，后台线程再回投就命中断言。

四组对照复现（外部独立复核过）：

| 条件 | 结果 |
|---|---|
| sql.js + 真跑 wasm + 同 tick `exit()` | **崩**（0xC0000409） |
| 同上但延后一个 tick | 不崩 |
| 不加载 sql.js | 不崩 |
| 加载但没跑 wasm | 不崩 |

修法：`test-startup` 结尾不再同 tick `exit()`，改成先 `store.close()` 再删临时目录，用 `process.exitCode` + 一个 unref 兜底定时器。
`scripts/lib/runner.cjs` 里那条 `UV_HANDLE_CLOSING` 豁免**已删除**，判定回到「0 失败 + 退出码 0」。

**三、顺手修掉一处假红（评审 §1.5 同族）**：

`shared/settings-schema.js` 只有主进程 require，`src/` 完全不引用，但「产物新鲜度」检查仍要求重建渲染包。
现在 `artifacts.cjs` 有一份**自证**的后端专用清单：清单里的文件必须真的不被 `src/` 引用（现场扫，引用了就报错）。
检查项顺手从 8 类加到 **9 类**（新「构建输入」这条就是用来盯这份清单的）。

**四、测试**：unit 112 套件 / **10,353 项**（断言改写时净增 3 条，没有删）；`check` 8 类 0 错 0 警。


**v0.95.0 的行为变化（数据库驱动换成 better-sqlite3 + WAL，sql.js 降为可选降级）**：

**一、默认驱动切过去了**

- `pickDriverName()` 默认返回 `better`；`DSH_DB_DRIVER=sqljs` 可退回纯内存驱动（排障/降级用）；
- `openBetter()` 打开时真的开 WAL（`journal_mode = WAL` + `synchronous = NORMAL`）—— 这是换型的主要收益；
- 文件型驱动下 `persist()` = **checkpoint**（把 `-wal` 合并进主库）+ 低频 `.prev` 快照。
  为什么每次 persist 都要 checkpoint：备份、导出、以及所有直接读 `data.db` 的路径默认只看主库文件，
  不 checkpoint 它们就看不到最新数据。checkpoint 是增量的，不是整库重写。

**二、这一轮的四个真缺陷（都是切默认才暴露的）**

1. `init()` 重复调用时旧句柄没关 → 泄漏一个打开的文件，之后 rename/unlink 全 EBUSY，
   而报错点离原因十万八千里。现在 `init()` 开头先关旧句柄。
2. `close()` 不是幂等的 → 重复调用触发 libuv 断言。现在有 `closed` 标记，`init()` 复位。
3. 回落路径「先打开再拷文件」顺序错 → 文件型驱动去校验的还是那个坏文件。改成先拷到位再打开。
4. `clearLocalData` 删文件时句柄还开着 → EBUSY，清了等于没清。改成先关再删。

**三、旧的「整库写盘」断言：换成 WAL 语义，不是删掉**

`test-data-safety` 里有 13 条只对旧模型成立的断言（`PERSIST_SHORT_WRITE`、半截 writeSync、
`.prev` 一定是上一代、400ms 防抖窗口、字节闸…），在文件型驱动下标成**显式 SKIP**并写明原因；
同时**新增 5 条 WAL 语义断言**：

- save 之后另一个句柄**立刻**读得到（没有防抖窗口）；
- 运行期确实存在 `data.db-wal`（真的在用 WAL，不是退化回 rollback journal）；
- `close()` 之后 `-wal` 被合并（大小归零）；
- `close()` 之后主库自洽（关掉时不依赖 `-wal`）；
- `.prev` 是「最近一次快照」且能打开、结构完整。

**四、打包三件事（ADR 里列过，这次真做了）**

1. `better-sqlite3` 移回 `dependencies`；
2. `build.asarUnpack` 覆盖原生模块（`.node` 不能留在 asar 里）；
3. `files` 里只留 `win32-x64` 的 prebuilds —— 实测 8 个平台 26.5MB → 一个平台 1.9MB。
   安装包从 120.2MB 变成 **123MB**（+2.8MB），这是换掉 WASM 的代价。

**五、测试**：unit 112 套件 / **10,350 项**（+ 13 条显式 SKIP）；`check` 8 类 0 错 0 警。

> 一个已知的收尾噪音：`test-startup` 在 Windows 上退出瞬间会触发 better 的 libuv 断言
> （`UV_HANDLE_CLOSING`），断言本身 12/12 全过。判分器给了**极窄**豁免：必须 0 条断言失败 +
> stderr 正好是这个断言 + 有正常统计输出，三条同时满足才放行。


**v0.94.0 的行为变化（通道收敛完成：全仓只剩 1 条 IPC 通道；数据层换型仍差最后一里）**：

**一、144 条通道 → 1 条（`rpc:invoke`）**

上一版只是加了路由器却仍为每个方法注册通道。这一版真正收口：

- `preload.js` 的唯一收口 `invoke(channel, payload)` 改成 `ipcRenderer.invoke('rpc:invoke', { method, payload })`
  —— **下面 146 个具名 API 一行没改**，渲染层零改动；
- `router.route()` 默认只登记方法、**不注册 IPC 通道**；只有 `{ ipc: true }` 的（`rpc:invoke`）才注册；
- 回滚开关 `DSH_LEGACY_CHANNELS=1` 恢复"每条通道都注册"的老行为。

结果：IPC 表面 146 → **1 条**，方法表 **145 个**（144 个能力 + `rpc:invoke` 自己）。
锁定门禁、错误整形、耗时观测全在路由器一处；新增能力只加方法。

**配套改动**：路由器新增 `getRegisteredMethods()` / `__routerOf()` 两个诊断口（测试要问"某能力注册没注册"，
不能再数通道）；10 个"直接加载 main.js 数通道"的套件改成走方法表或 rpc 兜底调用 —— **断言本身一条没删**。

**二、数据层换型：又推进一段，默认仍未切**

这一轮补完：`restoreFrom` 候选文件路径、换库前关句柄 + 清 `-wal`/`-shm`、`close()` 真关句柄、
`.prev` 低频快照、回落路径顺序、`clearLocalData` 先关再删、驱动门面补 `getRowsModified`。

better 模式下 data-safety 从"EBUSY 崩溃"推进到 **220/227**（7 条显式 SKIP，原因见下）。
剩下 7 条红全是**旧写盘模型专属**的断言（整库导出失败 → 退避重试 → `RESTORE_PERSIST_FAILED`、
`.prev` 一定是"上一代"、防抖窗口里磁盘还没写）。WAL 下这些路径不存在，需要逐条重写成新模型的口径 ——
多行 `check(` 结构，逐条改比想象中费；**下一轮专门做这件事**。

**三、测试**：unit 112 套件 / **10,359 项**；`check` 8 类 0 错 0 警。


**v0.93.1 的行为变化（恢复路径按文件型驱动改造；默认驱动仍是 sql.js，原因见下）**：

上一轮 promised「恢复路径改造 + 切默认」，**改造做完了，默认没切**。如实交代：

**改了什么（都对 sql.js 默认路径无行为变化）**：

- `restoreFrom` 在文件型驱动下走「候选临时文件 → 验完 → rename 换上」，不再 `EBUSY`；
- 换库前先 `prevDb.close()`，并删掉旧库的 `-wal`/`-shm`（不清会把旧事务重放到新库上，最坏的一种数据串味）；
- `close()` 对文件型驱动真关句柄（sql.js 保持不关 —— 它不占文件，而调用方习惯 close 后继续读）；
- 文件型驱动补 `.prev` 低频快照（60 秒一次）：旧模型的「上一代完整库」保障不能丢；
- 回落路径改成「先拷到位再打开」（顺序反了会去校验那个坏文件）；
- `clearLocalData` 先关句柄再删文件。

**为什么默认还是 sql.js**：换默认不是打一个补丁，而是「把所有直接动库文件的地方都改成先关句柄」。
实测一路踩到四个不同错误，每修一个露出下一个：`EBUSY rename`（恢复）→ `EPERM rename`（close 没真关）→
`ENOENT .prev`（没有整库重写就没有代际）→ `EBUSY unlink / EPERM rm`（清库与测试收尾）。
剩余审计清单（init 各回落分支、quarantine、备份轮换、锁释放、测试收尾）写进了 ADR-001。

**测试**：新加 6 条接线断言（候选文件、侧车清理、关旧句柄、close 释放、`.prev` 快照、回落顺序）；
unit 112 套件 / **10,355 项**；better 模式仍由 `DSH_DB_DRIVER=better` 实验开关控制。


**v0.93.0 的行为变化（评审 P2 两件大事：143 通道收敛第一层落地 + sql.js 换型做了驱动层）**：

**一、通道收敛：把「注册入口」收成一个领域路由**

原来 144 个通道平铺在 19 个域文件里，preload 里也是 144 个函数；每加一个能力要改三处（域模块 + preload + 渲染层），而其中大量是同构动作。

这一版加的 `electron/ipc/rpc.js` 做三件事，**19 个域文件一行没改**：

1. `deps.handle` 从 `ipcGuard.createHandle` 换成 `router.route` —— 它做同样的事（注册同名老通道 + 锁定门禁 + 错误整形），额外把每个 handler 登记进一张 methods 表。**preload 完全不用改**。
2. 新通道 **`rpc:invoke`**：`{ method, payload }` → 走 methods 表分发，统一门禁 + 错误整形 + 计时。新功能走它，preload 不再跟着长。
3. 新通道 **`debug:ipcStats`**：环形缓冲（2000 条）记录每次调用 `{ channel, ms, ok, code }`，快照里有「最慢的 10 次」和「按通道聚合的 avg/max/失败数」。以后查「哪个通道慢」不用再加日志。

**安全边界没松**：`rpc:invoke` 进了解锁白名单（否则锁定态连 `app:init` 都调不到），但门禁改由路由器**按目标方法**判定 —— 锁定态调普通方法返回 `LOCKED`、调 `app:init` 放行，这两种情况都有行为断言。

> 通道数 144 → **146**（+`rpc:invoke`、+`debug:ipcStats`）。
> 新套件 `test-rpc-router`（14 项）真跑一遍：正常返回原样、抛错带 `[CODE]`、未知方法 `NO_SUCH_METHOD`、锁定门禁按方法判、观测记到数、重复登记直接抛。

**二、sql.js → better-sqlite3：驱动层做完，默认没切（有硬原因）**

按 ADR-001 的第 1~3 步：

| 步骤 | 结果 |
|---|---|
| `electron/db-driver.js` 薄抽象 | ✅ 门面故意长得像 sql.js（`run/prepare/export/exec/close`），store 里 28 处调用几乎不用改 |
| better-sqlite3 实现 | ✅ `fileBacked=true`，`export()` 用 `serialize()` 供备份 |
| 双驱动跑同一套测试 | ✅ `test-db-driver` 17 项全绿；`test-migrate` 在 better 下 **59/59** |

**但默认仍然是 sqljs**，因为踩到一个结构性的钉子：

`store.restoreFrom()` 的模型是「把字节换进内存 + 整库写盘」。文件型驱动下库文件正被 better 打开，而 Windows 不允许 rename 一个打开中的文件 —— 实测直接 `EBUSY`：

```
EBUSY: resource busy or locked, rename '…\data.db' -> '…\data.db.prev'
  at rotateAndRename (electron/store.js:414) ← writeDbAtomically ← restoreFrom
```

要切默认，恢复路径必须先改成「关句柄（含 WAL checkpoint）→ 换文件 → 删掉旧的 `-wal`/`-shm` → 重开 → 失败时同样先 close 再换回备份」，五步都要有测试。这些写进了 ADR 的「实施进展」一节。

**护栏**：`test-db-driver` 新增三条断言 —— 默认驱动必须是 `'sqljs'`（恢复路径未改造前不许切）、驱动选择必须走 `pickDriverName`（不许各写一套）、`persist` 必须对文件型驱动跳过整库写盘。

**三、顺手修掉 env 档的两条旧账（GUI 冒烟 48/48）**

`test-gui-smoke` 之前是红的，而且**不是本次改动导致**（预览构建与 HEAD 一致）：它按「20 项平铺导航」数 DOM，可侧栅早就改成「一次显示一组」；它还在等 `.ant-message-notice`，可 v0.90.0 起提示全搬到了右下角 TipBar。

现在改成：逐个点分组按钮收集每组的项（总数 + 顺序 + 归属都验）、点导航前先切分组（`代码调试` 在「自动化」组）、提示同时收 `.tip-card`。结果 **48/48**。

**四、检查项与测试**：`check` 8 类 0 错 0 警；unit 111 → **112 套件**、10,332 → **10,349 项**。

**v0.92.3 的行为变化（P2 四条：色值收令牌、capabilities 化、IPC 对话框收敛第一阶段、sql.js 换型评估）**：


**v0.92.3 的行为变化（P2 四条：色值收令牌、capabilities 化、IPC 对话框收敛第一阶段、sql.js 换型评估）**：

**一、硬编码色值 → 令牌**

- 第一轮只做**等价替换**：写死的 hex 与某个已定义令牌的值完全相同时才换成 `var(--token)`，输出颜色一个字节都没变；
- 第二轮把「重复出现但还没有令牌」的色值补了 **9 个语义令牌**（`--ant-primary` / `--env-test-bg` / `--env-test-fg` / `--env-test-card` / `--env-prod-card` / `--brand-violet` 等），值原样不动；
- 一共替换 **14 处**，非令牌文件里还剩 **14 处**一次性状态色，**故意保留写死**（给一次性颜色硬起名字反而更难读）。

> 零行为变化是证出来的：把重拼版的 `var()` 全部展开成实际值后，与 git HEAD 原版比骨架 —— **107,731 字符完全一致**，规则块 1200/1200。

顺带修了 4 条「从 CSS 里抠 hex 算对比度」的断言：它们现在会**解析令牌**（`resolveColorValue`），所以以后颜色再搬进令牌也不会假红。测试标签对比度实测 **5.46:1**（AA 要求 4.5）。

**二、集合页 capabilities 化（去掉 9 处认集合 key）**

`collections.js` 承诺「加第 6 个集合只改本文件」，但框架里还有 9 处 `conf.key === 'sites'` 这类分支。现在新增 7 个能力开关：

| 能力 | 归属 | 取代的判定 |
|---|---|---|
| `formPrefillAsEnv: false` | sites | `conf.key === 'sites' ? { asEnv: false }` |
| `envRefreshOnSave` | sites | 保存后 `if (conf.key === 'sites') refreshEnv()` |
| `envUrlHint` | sites | 详情/表单里的 baseUrl 派生行 |
| `flowDetail` | flows | `conf.key === 'flows' && detail` |
| `respExamplePreview` | apis | `const isApis = conf.key === 'apis'` |
| `sqlEditorField: 'sql'` | sqls | `conf.key === 'sqls' && f.key === 'sql'` |
| `runSummary` | runs | `conf.key === 'runs' ?` |

`RecordDetail` / `RecordForm` / `CollectionPage` 三个文件里已经**没有任何 `conf.key === 'xxx'` 判定**（只剩注释里说明约定）。

> 有 5 条旧断言钉住了 `conf.key === 'sites'` 这种写法，改完自然失效。**不是删掉**，而是升级成「配置声明 + 代码读能力」两边都验：配置漏了 → 行为消失；代码没读配置 → 能力形同虚设。

**三、IPC 收敛第一阶段：对话框**

14 个 `*:pickDir / pickFile / pickImage` 通道各自抄了一遍 `showOpenDialog` 的 title/properties/filters。现在：

- `electron/ipc/dialog-pick.js`：唯一的对话框入口，含 `sanitizeFilters`（扩展名小写化、去点、**拒绝 `*` 通配**、上限保护）；
- 新通道 **`dialog:pick`**（`{ title, kind, filters }` → `{ ok, canceled, paths }`，**无副作用**，新功能走它）；
- 老通道保留兼容，先迁 2 个示范（`cases:pickDir`、`jmx:pickJmeter`）—— 它们的副作用（存设置、记白名单）留在原通道里。

通道总数 143 → **144**，`test-ipc-unique` 的基数同步更新，并给 `dialog:pick` 加了 5 条行为断言（选到 / 取消 / 过滤规范化 / 拒绝通配 / 脏输入不炸）。

> 为什么不一次改 14 个：老通道的副作用各不相同，一次性改风险高收益低。先把最重复的「对话框配置」收掉，新代码只走新通道。

**四、sql.js → better-sqlite3：评估做完，换型按 ADR 走（这次不实施）**

评审把这条列为「长期演进」。这次先回答**能不能换**，结论跟原来的假设相反：

| 检查 | 结果 |
|---|---|
| 本机 VS 工具链 | 没有 |
| `npm install better-sqlite3` | **42 秒装完**（用预编译二进制） |
| 纯 Node（ABI 137）开库读写 | ✓ |
| **Electron 45（ABI 150）真开库** | ✓ **通过** |

原因是 better-sqlite3 **v13 起改用 N-API**，ABI 跨 Node/Electron 稳定 —— 「要 node-gyp 重编译」这个前提不成立了。

**但这次没换**，理由写在 `docs/decisions/ADR-001-sqljs-vs-better-sqlite3.md`：`store.js` 是 1500 行数据层，备份/恢复/11 个迁移/断电恢复全建立在「内存库 + 全量导出」模型上；换 API 要动打包（原生 `.node` 必须 `asarUnpack`，而 `npmRebuild` 现在是 false）；现有 233 项 data-safety 测试直接依赖 sql.js。**收益还没到（库远没到 50MB、列表慢的主因是缺索引且已修），成本马上到。**

ADR 里给了 6 步迁移路径（先加 `db-driver.js` 薄抽象 → 第二实现 → 两驱动跑同一套测试 → 切默认 → 改打包 → 删依赖）和**触发条件**（单集合 >2 万条 / 首屏 >300ms / 库 >50MB / 用户反馈保存卡顿），并留下可复跑的 `scripts/probe-better-sqlite3.cjs`。

**五、检查项与测试**：`check` 8 类 0 错 0 警；unit 110 套件 / **10316 项**（+5）。

**v0.92.2 的行为变化（P2 两条零风险项：styles.css 拆成 5 个片段 + 文档拆出 changelog/pitfalls）**：


**v0.92.2 的行为变化（P2 两条零风险项：styles.css 拆成 5 个片段 + 文档拆出 changelog/pitfalls）**：

**一、`styles.css` 从 8252 行单文件拆成 5 个片段**

拆分方案的关键取舍：**29 个测试套件都直接读 `src/styles.css`**（它们要的是"完整样式表"这件事本身）。让它们改读片段没有收益、只有改动面，所以：

- 片段是真源：`src/styles/01-tokens.css` / `02-shell.css` / `03-pages.css` / `04-antd.css` / `05-features.css`；
- `src/styles.css` 变成**生成物**，由 `scripts/build-styles.cjs` 按序拼接（`npm run build:styles`，`build:renderer` / `build:preview` 会先跑它）；
- `selfcheck` 新增第 7 类「样式聚合」：聚合文件 ≠ 片段拼接结果就红 —— 防"改了片段忘了重拼"，也防"手改了聚合文件"。

**零行为变化是证出来的，不是声称的**：把 git HEAD 的原版与重拼版都剥掉注释和空白后逐字符比对，骨架 **114,915 字符完全一致**（114,915 = 114,915）。顺带说明：文件里多了每段的头注释，所以字节数变了，但 CSS 语义没变。

**顺手修掉一个误报**：`build-styles` 原来无条件写盘，而 `build:preview` 每次都会跑它 —— 于是 `src/styles.css` 的 mtime 总比 `dist/app.js` 新，`test-bundle` 的"产物不旧于源码"护栏立刻变红（实测踩到）。现在**内容没变就不碰文件**，mtime 保持原样。

**二、文档拆分：336KB 的单文件变成「28KB 指南 + 299KB changelog + 10KB 坑位」**

`docs/接续指南.md` 原来 3680 行，其中 §8「已完成的功能地图」独占 3188 行（87%）—— 接手第一天要读的东西被三千行历史条目埋掉。

现在：
- `docs/接续指南.md`（469 行 / 28KB）：只留 §1-7 规矩与结构 + §9-11 下一步/偏好 + 冒头一张**文档地图**（想知道什么去哪看）；
- `docs/changelog.md`（3189 行 / 299KB）：§8 全部历史条目，按版本倒序；
- `docs/pitfalls/README.md`（45 行 / 10KB）：§12 活坑清单，接续指南里留指针不悬空。

**内容完整性也是证出来的**：用脚本把原版 14 个章节逐个点名核对（§8 落在 changelog、§12 在 pitfalls），再抽查 6 段正文关键词，全部命中。

> 拆的过程里我自己犯过两次错，都写在这里免得重犯：
> ① 第一版脚本只把 §1-7 写回指南，**§9-11 取出来了却没落盘**（72 行悄悄没了），而我当时的"体量校验 ≥95%"太松（0.988 就放行）——现在改成**逐章节点名**核对；
> ② 为了撤掉一次测试注入，我用了 `git checkout -- docs/接续指南.md`，**直接把拆分回滚了**。正确做法是从内存备份恢复，已经改掉。

**三、新增第 8 类检查：文档链接可达性**

拆分之后真正的长期风险不是"这次丢没丢"，而是以后谁再挪文件、链接还指着老路径。`selfcheck` 现在会扫所有 md 的相对链接，指向不存在的文件就红。

> 这条也验过：故意注入一个指向 `__probe_missing__.md` 的相对链接，`check` 立刻报 `✗ [文档链接] docs\接续指南.md`，撤掉后恢复绿。

**四、检查项与测试**：`npm run check` 从 6 类变 **8 类**（+样式聚合、+文档链接）；unit 110 套件 / **10311 项**不变（CSS 语义未变，断言照旧成立）。

**v0.92.1 的行为变化（评审 P1 七条：六条落地，一条只做了前置并说明原因）**：



| 分组 | 功能 |
|---|---|
| **资产** | 本地密码库、测试账号、SQL 片段、接口记录、测试笔记、页面元素（**含实时校验**）、流程模板、测试数据（批量造数，可导出 CSV / JSON） |
| **索引** | 用例只读索引、接口只读镜像（Apifox 导出文件导入）、jmx 只读索引、知识库只读索引、压测报告导入 |
| **关联** | 用例 ↔ 接口关联（带灰字候选）、接口变更 diff + 影响面提醒 |
| **生成** | 代码生成（REST Assured / pytest / Playwright POM / POJO / Pydantic）、**UI 积木（39 动作 / 7 分类）**、**接口积木（10 动作）**、测试配置（`config.yaml` + `testng.xml` 一次生成）、JMeter 脚本生成（线程组 / 场景预设 / 集合点 / CSV 参数化 / JMeter 原生附件元件 / JSR223 附加）、**代码片段（12 条，只剩积木覆盖不到的 Schema 校验等）** |
| **体检** | 代码体检（17 条规则）+ 接口覆盖 + 页面覆盖（范围前置、双粒度） |
| **执行** | 测试执行账本（**v0.51 加「UI 测试」档**）、代码调试（**4 种运行器**：Groovy / Python / pytest / Maven —— 白名单在 `shared/runners.js`，2026-11-29 核对；文档此前写「6 种」是漂移，+ Groovy 模板导入）、**调试跑完可一键记入账本** |
| **报告** | 压测报告分析、Allure 报告分析（含嵌套步骤）、失败聚类、Flaky 追踪、报告归档到执行记录、**失败用例一键定位源文件**（行号从堆栈取，只到文件不跳行） |
| **写回（L2）** | **jmx 局部编辑**：线程数 / 爬坡 / 循环次数 / 断言期望值，默认折叠、确认后写回；写前同目录 `.bak-<时间戳>` 备份（保留份数与每日备份共用设置项 `backupKeep`，默认 10），其余字节一个不动；支持线程组 / 前置 / 后置三类；写回后列表就地同步 |
| **其他** | 5 套主题、锁屏 PIN、托盘、全局快捷键、数据导入导出、回收站、**工具箱（JSON / 时间计算 / 正则表达式解释器，全部离线）** |
| **界面底座（v0.55 / v0.81.3）** | **统一 CodeBlock**：行号 + 7 种语言语法高亮 + 复制（行号不参与复制）+ 长内容折叠，主题跟随；`shared/codeHighlight.js` 是纯函数、零依赖、5 万字实测 7ms。**可编辑版**是 `src/components/CodeEditor.tsx`（透明 textarea 叠高亮层，共用同一套 token CSS，滚动/尺寸同步），代码调试页用它 |
| **词表位置（v0.55）** | 接口模块 / 页面项目 从设置页搬到各自页面的 `⋯` 菜单（弹出小窗只改那一套）；设置页只留 环境 / 角色 / 标签 |
| **工程** | 测试分 unit/env 两档、提交前自检 selfcheck、asar 真实加载 + **安装包=源码一致性比对**、**GUI 冒烟（19 路由/5 类交互）**、**路径守卫总表**、**数据安全套件**、**写回四道闸（313 项）**、**实时校验纯函数 + 真浏览器链路（151 + 85 项）** |

**v0.76.0 的行为变化（接口流程积木加「前置 / 后置」三段 + release.cjs 拦未推送提交）**：

用户提的：「提取/断言等动作一般都是包括在前置/后置里面的对吧」。
**对，而且这是个真缺口** —— 以前所有步骤平铺，没有地方表达「这一步失败要不要中断」。

**一、三段的分工**
- **前置**（before）：登录 / 取 token / 造数据 → Java `@BeforeMethod`
- **主体**（steps）：调用接口 / 提取 / 断言 → Java `@Test`
- **后置**（after）：清理 / 登出 → Java `@AfterMethod`

**二、为什么用 @BeforeMethod 而不是 @BeforeClass**
- 每个用例都要一份干净的登录态（token 会过期、数据会互相污染）。
- @BeforeClass 只跑一次，第二个用例就拿到过期 token —— 那种失败最难查。

**三、🔴 两个必须解决的作用域问题（这是本版最花时间的部分）**
- **Java**：@BeforeMethod 和 @Test 是**两个方法**，前置里 `String token = ...` 声明的
  局部变量在主体里根本看不见 → 编译不过（cannot find symbol）。
  修法：前置定义的变量**提升成类字段**（`private Response loginResp;`），
  前置里的声明去掉类型（`loginResp = given()...`）。
  ⚠️ 字段类型要按变量来源推断：`response` → `Response`，`value` → `String`。
  写死 String 会让 `loginResp.jsonPath()` 编译不过。
- **Python**：同样有作用域问题，但没有「字段」概念 → 用**模块级全局变量**
  （`loginResp = None` + 前置里 `global loginResp`）。
  为什么不用返回值：前置可能有多个变量，返回元组再解包会让用户加一个变量就要改解包，
  而他是点积木拼流程，不该被迫改代码。

**四、Python 的后置用 try/finally**
- 主体抛异常时清理仍要跑，否则「断言失败 → 数据没清 → 下次跑更乱」。
- Java 不需要：TestNG 的 @AfterMethod 本来就会在 @Test 失败后执行。

**五、界面：一个列表变三段，但共用一套渲染**
- 抽了 `renderStepList(list, setter, label, hint, phaseOf)` —— 复制三遍的话，
  以后改一个按钮就要改三处，迟早漏一处。
- 每段标题旁有「+ 往这里加」按钮：点它把 `addPhase` 切到本段，之后点的积木加到这一段。
  为什么不做成「点积木时弹窗问加到哪」：每次加步骤多一次点击，而绝大多数步骤是加到主体的。
- Draft 加 `phase` 字段；编辑时跟着原步骤走（不能靠 addPhase，否则点前置里的步骤会改到主体去）。

**六、🔴 布局踩的坑**
- 三段直接平铺在 grid 容器里 → 它们变成 grid 的**三个格子**，后置跑到第三栏、
  和积木库重叠（截图里一眼能看到）。
- 修法：外面包一层 `display:flex; flexDirection:column`，让三段在第二栏内部纵向排列。

**七、release.cjs 加「未推送提交」拦截**
- 起因：v0.75.0 发版时 `git status` 显示 ahead 2，是我自己多看了一眼才发现的。
  如果没看，tag 会指向旧代码 —— 线上源码包和安装包不是同一份，而这件事从 Release 页面看不出来。
- 实现：`git rev-list --count @{u}..HEAD`，> 0 就拒绝发版并列出具体是哪些提交。
  没有上游分支（新分支没 push 过）同样拦。
- **反向验证过**：造一个空提交 → `--check` 退出码非 0 且提示里有「没推送」和「git push」→ 撤销。

**八、测试**：unit 71 套件不变，6310 → **6333 项**。
`test-api-bricks.cjs` 156 → 176 项：三段方法名、变量提升成字段、字段类型推断、
Python 的 global + try/finally、没有前置/后置时产物与以前一致。

**v0.76.1 的行为变化（工具箱新增「正则表达式」离线工具，Java 方言）**：

用户提的：「工具箱加一个正则表达式离线工具是否可行？主要实现：解释输入的正则表达式、检查表达式语法错误」。
**可行，但有三处必须先定清楚**，否则做出来就是个「看起来能用」的东西。

**一、为什么只做 Java 方言（这是本版最重要的决定）**
- 拿 JS 引擎校验 Java 正则会**假报错**：`a++`（占有量词）、`\p{InGreek}`、`(?>(...))` 在 Java 合法、在 JS 语法错；
  `\Q…\E`、`\a`、`\e` 在 JS 里会被当成普通字母**安静放行**，然后跑出错误结果。
- 假报错比不检查更糟 —— 用户会去改一条本来没错的正则。所以解析器**自己按 `java.util.regex` 写**，
  不借 `js-yaml` 那类现成库（现成的都是 JS 方言）。
- 支持集合与拒绝集合写在 `shared/regexExplain.js` 的 `FLAG_TABLE` / `ESCAPE_INSIDE` / `checkSyntax`，
  Java 独有写法统一走 `markJavaOnly()` 打标 → 界面提示「N 处是 Java 独有写法」→ 测试区拒绝执行。

**二、模块与界面**
- `shared/regexExplain.js`（纯函数零依赖）：`checkSyntax / explain / toJsRun / runOnText / captureSnippets / flagList / locate`。
  返回结构见文件头注释；`captures` **按 Java 编号排序**（解析时是闭合顺序，嵌套会倒序，但用户复制走的必须是对的编号）。
- `src/pages/RegexTool.tsx`：左栏输入 + 标志 + 语法结果 + 测试区；右栏解释树 + 捕获组取值代码。
  测试区用 `toJsRun()` 的产物在 `<mark class="reg-hit">` 上高亮；`toJsRun` 拒绝时显示原因且不跑。
- 复制走 `api.copy()`（IPC），和工具箱其他卡片一致 —— 不要用 `navigator.clipboard`，
  Electron 里 `file://` 不是安全上下文，会静默失败。

**三、🔴 五个真缺陷（第一版代码全中，靠探针+套件才抓出来）**
1. **ReDoS 警告永不触发**：嵌套判断写在 `if (top)` 里，而 `(a+)+$` 的外层量词落在顶层、`st.stack` 为空 → 整块被跳过。
2. **量词取错原子**：`st.items[st.items.length - 1]` 在分组里拿到的是**最后一个子项**而不是组本身（分组先压自己再压子项），
   导致 `atom.kind === 'group'` 永不成立、描述错成「前面的「+」」。改用开解析时就记下的 `atomStart`。
3. **嵌套捕获组编号全撞号**：`index: st.count` 取的是**闭合时**的 count，嵌套组闭合前已被加过。
   改用开括号那刻记下的 `openItem.groupMeta.index`。
4. `DIALECTS.java` 原本写成字符串（没有 label），界面拿不到方言名。
5. `ESCAPE_INSIDE` 原本是字符串映射，消费点按对象取 `desc` → 拿到 undefined。改成 `{ desc, kind, javaOnly? }`。

**四、布局：不要为了填空洞去填**
- 用户截图框了「右侧说明卡」和「时间计算那张宽卡右半边的空白」，问是不是把说明挪过去 / 把正则塞进去。
- 空白的原因不是网格糊了，是「时间计算」被设成 `wide`（`grid-column: 1 / -1`）但内容只占左半边。
- 正确做法是**让那张卡回到单列**（Base64 自动流进右上格），正则整行宽放倒数第二，说明做页脚 →
  6 张单列卡正好 3 行 + 2 张整行卡，一个 grid 规则都不用改。

**五、测试**：unit 71 → **72 个套件**，6333 → **6630 项**（`test-regex-explain.cjs` 297 项，11 组）。
真跑预览验过：点示例出 12 节点 / 1 捕获组，换文本命中 2 处，写坏 `(abc` 出定位框，`a++` 被拒绝执行，0 条 console error。

**六、踩坑：GUI 冒烟套装在本机会偶发 1 项红**
- 这轮「点第 2 页真的换了一页」和「点导航项」各红过一次，**不是新代码引起的**：
  `git stash` 回 HEAD 基线重跑，同一条照样红。判 flake 要拿基线对照，不能只看自己分支红不红。
- 另一次虚惊：探针点不动「邮箱」示例按钮，以为是布局把按钮盖住了。
  真相是 **antd 给两字中文按钮的 `innerText` 插了空格**（「邮 箱」），`:has-text("邮箱")` 匹配不到。按位置取按钮即可。

**v0.76.2 的行为变化（积木补 5 个动作 + 失败截图开关）**：

用户从「鸿蒙自动化落地困难」的分析里挑了 P0+P1 一起做。五个动作都符合一个特征：
**想写自动化就绕不过去，但套模板一定要现场查 API**。

**一、iframe 只换定位根对象，不重写整条链**
- `frame-enter` 之后，后面每一步的元素定位从 `page.xxx` 换成 `payFrame.xxx`。
- 为什么不是「把链重写一遍」：`locatorModes.js` 已经是「一条链怎么写」的**唯一事实源**，
  重写等于养第二份；而 Playwright 的 `FrameLocator` 和 `Page` 提供**同一批定位方法**，
  换前缀就是全部改动 → `intoFrame(code, frameVar)` 只做前缀替换，认不出的写法（POM 方法调用、raw 整段）原样返回。
- 🔴 **POM 模式和 iframe 天生打架**：页面对象自己攥着 `self.page`，它生成的方法套不进 `FrameLocator`。
  处理方式是**明确警告**（「这一层不生效，请改用不使用 POM 或手写」），不是假装成功 ——
  静默失效在这里代价最大：用户以为切了 frame，实际还在主文档里找元素。

**二、弹窗不挂 handler 会被静默 dismiss**
- `confirm` / `alert` 弹出来时 Playwright 默认**自动 dismiss**，用例会在下一行莫名其妙失败。
- 所以「点击并处理弹窗」是**一个动作**（`onceDialog` + click 一起出），不拆成「注册处理器」和「点击」两块：
  拆开的话用户很容易只加后一半，而失败现场离原因隔了一整步。

**三、失败截图默认关，且内层再包一层 try**
- 打开后方法体整段进 `try/catch`，失败时截图到 `target/screenshots/<用例名>.png` 再 `throw`。
- 默认关：它是**产物形态**开关（平铺 ↔ 包一层），老流程的 diff 会全线重排，不该被迫跟着变。
- 截图那几行**自己再包一层 try**：截图本身也会失败（页面已关 / 目录不可写），
  那时代码抛的新异常会把真正的失败信息盖掉 —— 排查线索换成一条无关报错，比不截图更糟。

**四、变量名会进源码，必须校验**
- iframe 的「变量名」直接变成 `FrameLocator payFrame` / `self.payFrame`。
  用户填 `pay-frame` 会生成编译不过的代码 → 用 `isIdentifier` 判定，非法就换成 `frame` 并**警告**（不静默改写）。
- 参数替换前先 `Object.assign({}, step.params)` 拷一份：规范化不能改到调用方的步骤数据。

**五、数量与验证**
- 动作库 **34 → 39**（`type` / `open-tab` / `frame-enter` / `frame-exit` / `dialog`），分类数不变（7）；
  同步改了 `scripts/verify-asar.cjs` 的装配断言（它写死 `length !== 34`，不改就是打包后必红）。
- `test-ui-bricks.cjs` 188 → **223 项**：5 个动作的 Java/Python 产物、iframe 前缀替换与退出回退、
  `FrameLocator` import 的该有/不该有、`shotOnFail` 的包裹形状与内层 catch、POM+frame 的警告、
  非法变量名回退，外加两条**渲染断言**（「失败截图」开关和四个新动作名必须出现在真实 React 渲染结果里）——
  只测生成器不测渲染，动作库加了前端没接照样全绿。
- **真编译验过**：用 JDK 17 + playwright 1.62.0 + testng 7.10.2 `javac` 编通过（exit 0），
  Python 产物 `py_compile` 通过（exit 0）。
- ⚠️ 没做到的：**没做真实窗口截图**。本机已有实例占着单实例锁（10:12 起），
  再拉一个会直接退出，而 `ELECTRON_RUN_AS_NODE=1` 又让 `electron.exe` 按 node 解析 main.js 报错。
  所以这一版的 UI 结论以「真实 React+antd 渲染断言」+「编译通过」为准，**不是**看过窗口得出的。

**六、打包前自查抓到的真 bug：「退出 iframe」原来生成 `%name% = null;`**
- 病根两条：① 变量名和「切进 iframe」不一致时（那边 `payFrame`、这边还用默认 `frame`）Java 得到
  `frame = null;`，`frame` 从未声明 → **`cannot find symbol: variable frame`，编译不过且零警告**；
  ② 名字对上也是死代码 —— 局部 `FrameLocator` 赋 `null` 不改变任何行为，真正起作用的是
  「后面那些步的定位根对象换回 `page`」，那是**生成器的状态**，不是运行代码。
- 修法：模板改成纯注释 `// 之后的定位回到 page（不再用 %name%）` / `# … self.page …`；
  `uiStepGen.js` 的 `frame-exit` 分支只清 `ctx.frameVar`，并对「没切进去就退出」补一条
  「不影响生成结果，可以直接删掉」的警告。
- 证据（`javac` 带 playwright 1.58.0 + testng 7.10.2 classpath）：名字一致 / 名字不一致 / 没切进去
  三个用例 **exit 0**；手写的旧模板产物红在 `DemoTest.java:13: error: cannot find symbol`。
- 🔴 这个坑**编译门禁抓不到**：`test-generated-syntax.cjs` 的 javac **不带 classpath**，playwright 缺包
  走 `dep` 白名单，产物里的「未声明变量」会被上游 import 报错盖住。所以真正的守卫是
  `test-ui-bricks.cjs` 里那几条「产物不许出现 `= null` / `= None`」的**产物级断言**。
- 顺带修了一条测试自身的不变量：「Java 模板必须以 `;` 或 `}` 收尾」对**纯注释模板**没有意义 ——
  放行但加约束：必须两门都是纯注释、注释符用对（`//` / `#`），不能一边语句一边注释糊过去。

**v0.76.3 的行为变化（正则工具：一句话概述 + 位数自校验 + 三个解析 bug）**：

用户发截图问「逐段解释之后能不能拼成一句话」，顺带「捉虫」说手机号示例变成 12 位了。

**一、那条「虫」：示例是 11 位，数错了**
- `^1[3-9]\d{9}$` = 1 + 1 + 9 = **11 位**，示例没写错。用工具自己的引擎验过：`13812345678` 命中长度 11，
  多一位 / 少一位 / 首位不是 3~9 都不命中。
- 但由此暴露出真短板：**工具根本不算长度**，只能人肉加 —— 才会数错。所以先补长度，再做句子。
- 现在示例按钮上直接标「手机号 11 位」，这个数字是 `explain()` 算出来的，不是手写常量。

**二、一句话概述：从解析结果拼，不是套模板**
- 真正的难点：`explain()` 给的是**带 depth 的扁平列**，量词是兄弟节点（`{9}` 的 desc 写着「前面的「\d」」），
  直接 join 会得到「\d，{9}」这种半句话。所以先 `foldTerms` 折叠成 term（原子 + 可选量词），再逐 term 出短语。
- 连接词不能一路「接着是」（三段以上就成流水账）：三段以内各用不同词（接着是 / 再是 / 然后是），
  最后一段固定「最后是」；`$` 收尾单独接「，到结尾为止」，不再叠一个连接词。
- 长度**算得出来才报数字**：`+`/`*` → 「至少 N 位」；`(?:qq|163)` 两支不等长 → 「M 到 N 位」；
  `\1` 反向引用算不出 → 只保证下界，不编上界。

**三、顺手修掉三个「解释错了会误导人」的旧 bug**
1. 字面量段合并后量词挂到了整段：`ab*` 被念成「字面量「ab」重复 0+ 次」，真实语义是「a」+「b 重复」。
   修法：量词紧跟字面量时，把最后一个字符拆成独立节点再挂量词（`https?` → 「http」+「s?」；不带量词的 `com` 仍是一段）。
2. 合并循环的字符集漏了 `.`：`a.c` 被念成字面量「a.c」，等于告诉用户点号不用转义。
3. `[\u4e00-\u9fa5]` 里的 `\u` 没解码，被念成「字面量 u、4、e、0、0…」。现在先还原 `\uXXXX` / `\xHH` 再解析，
   并且认得这个常用范围就叫「汉字」（说范围也算业务猜测，说「汉字」是字符集事实）。

**四、测试**：`test-regex-explain.cjs` 325 → **403 项**。
- 句子用**逐字相等**锁住（手机号那句、21 位时间那句）——**顺口的错误句子比没有更糟**，措辞一改测试就红。
- 另外锁：不许重复「接着是」、句子不许以「，」打头、`{9}→{10}` 长度必须变 12、转义点号不算两个字符、
  片段拼起来必须等于整句（否则点到的位置和读到的字对不上）。

**五、口语档：整串定长才按位置说话（v0.76.3 追加）**
- 用户试完句子问「能不能再口语一点」，于是有了 `casualSentence()`；`explain()` 多返回 `sentenceCasual`，
  说不准就是 `null`，界面用 `sentence` 兜底。
- 两种说法的分工：**口语**按位置讲（`第 2 位是 3~9 之一`、`最后 9 位是数字`）；**逐段**按出现顺序讲（`接着是…再是…`）。
- 启用条件四条同时满足，否则返回 `null`：单支、整串定长、每段都是「字面量 / 字符类 / 点号 + 精确量词」、段数 ≤ 6 且总长 ≤ 20。
  分组、反向引用、中间夹锚点一律退回 —— 位置说不准就不能硬说。
- 段数上限是实测出来的：放宽到 14 段时，19 位的日期时间变成 11 个分句
  （`第 9 到 10 位是数字，第 11 位是空格，第 12 到 13 位是数字…`），比逐段版还碎，所以卡在 6 段。
- 界面：两版都给得出时，标题旁出现「口语 / 逐段」小开关（`.reg-mode`）；给不出就只剩逐段那版。
- 两个踩过的坑：`segments` 必须含句首「整串 N 位：」和收尾「。」，否则界面上的句子少头少尾；
  逗号要算进前一段的 `text`，否则「片段拼起来 = 整句」那条断言会红。
- 新增断言：五条口语句子逐字锁死、六种「必须退回 null」的边界、两版说的长度必须一致、
  片段能定位回正则、界面开关存在、口语拿不到时自动落回逐段版。

**六、代码生成页：收起设置（v0.76.3 追加）**

用户发截图：「框选部分想做个折叠/展开按钮，现在它已经占了全页的 1/3」。随后补一句
「按钮默认展开状态，可手动折叠」——默认值是用户定的，别自作聪明改成默认收起。

- **最大的坑不是折叠本身，是按钮位置。** `生成预览 / 保存到文件 / 复制` 原本长在
  `.codegen-bar`（就是被折叠的那一行）里。照直折叠 = 收起后「页面对象类」「接口测试类骨架」
  两个视图**没有生成入口**，用户只能猜着去点「展开」。所以先把三个按钮抽成 `actionButtons`，
  挪到顶部条 `.codegen-cfg-head` 右侧，再折叠下面那四行。
- 顶部条上永远保留三样：折叠开关、折叠时的**摘要**、动作按钮。摘要是
  「生成 Java · Playwright POM · 类名 自动推断 · 包名 com.test.pages · 页面 login」，全取自已有的
  state（`current` / `className` / `pkgEffective` / `pageName`），不新增一份「当前配置」的镜像。
- 折叠区包住四行：生成目标 + 类名 + 包名、`读取 config.yaml` 开关那一行、包名说明、目标说明。
  视图切换（Segmented）**不进折叠区** —— 它是在切视图，不是配置。
- 积木面板新增 `hideSettings?: boolean`：只在渲染层 `{hideSettings ? null : (…设置条…)}`，
  `pomMode` / `pomClass` / 失败截图这些 state 全在组件内部，重新展开原样还在 ——
  **折叠不是重置**。两个面板实例（动作拼装 / 接口流程）都传 `hideSettings={cfgCollapsed}`。
- 记忆：v0.76.3/0.76.4 用 `localStorage` 键 `testtool.codegen.cfgCollapsed` 记住折叠状态。
  **v0.76.5 按用户要求整段删掉**（他原话：「程序重启后仍是保存上一次的点击状态，但我的需求是
  每次重启或从其他tab切到代码生成，都默认打开」）。删掉持久化之后不需要额外监听路由：
  `src/App.tsx` 里 `renderPage()` 一次只渲染一个页面（`<ErrorBoundary key={routeKey}>`），
  切 tab = 卸载旧页面，回来就是 `useState(false)` 重新初始化。断言改成「页面里不许出现
  `localStorage.` 调用」+「`{renderPage()}` 全页只出现 1 次」——后者是前者的前提，一起锁住。
- 已知代价，明说：收起时「保存为流程 / 载入流程 / 失败截图」跟着一起藏。要存流程先展开。
  实测折叠后积木区上移约 200px。
- 测试：`test-codegen.cjs` 138 → **150 项**（默认展开、持久化、按钮在折叠区外、
  `doPreview` 按钮全页只有一处、两个面板都传 `hideSettings`、摘要三要素、CSS 类存在）；
  `test-bricks-save.cjs` 104 → **107 项**（用真实 React + antd 静态渲染，验证 `hideSettings`
  确实把整条设置条藏了，且「用本页生成的」提示不受影响）。

**七、压测三件套：集合点 / 场景预设 / 「测试数据 → 脚本」一趟交完（v0.76.3 追加）**

起因是一篇公众号文章（《被逼搞压测？AI + JMeter 十分钟写脚本》）。**没抄它的 AI 玩法**（底线是零
LLM 依赖），只抄了三个工程点，其中两个是我们自己的漏。

**一、集合点：能读，但不能生成（而且读也是坏的）**
- 原来的状态：`shared/jmxgen.js` 完全没有 `SynchronizingTimer`；`electron/jmx.js` 的
  `case 'SyncTimer'` 也永远匹配不上，因为真实 jmx 里 `testclass` 是 **`SynchronizingTimer`**
  （`testclass` 才是 `tc` 的来源）。两边一起错，谁都没发现 —— 这就是「看起来支持、实际一次都没生效」
  的典型。现在两个名字都认，`parseSyncTimer` 也改成读 **`timeoutInMs`**（以前读 `timeout`，
  别人的脚本导进来超时永远显示空）。
- 生成器新增 `opts.syncTimer = { groupSize, timeout }`，写
  `<SynchronizingTimer guiclass="TestBeanGUI" testclass="SynchronizingTimer">` + `groupSize` +
  `timeoutInMs`，紧跟 `<hashTree/>`（和别的元件同构）。
- **为什么必须先校验再生成**：`groupSize > 线程数` 时线程永远凑不满，`timeoutInMs = 0` 又是无限等
  —— 压测会**卡住不结束、一个请求都不发出去**，而界面上看起来在跑。所以校验放进
  `shared/jmxPresets.js` 的 `checkSync()`，**界面和生成器调同一个函数**，生成器还把它写进
  `warnings`（渲染层照原样展示），不会出现「界面说没事、跑起来卡死」。

**二、场景预设：不是快慢之分，是两种业务**
- `steady` 常规加压：线程在 Ramp-Up 内均匀启动（约每秒 50，500 线程 → 10 秒）；
  `flash` 秒杀冲击：`rampUp = 0` + 开集合点 + 只跑 1 圈；`soak` 稳定性：固定并发跑 300 秒。
- `apply(s)` 返回**完整**的一组表单值而不是 patch —— 只回 patch 的话，切场景时上一个场景的字段
  会残留，用户以为是「预设没生效」，其实是没被覆盖。

**三、「测试数据 → 脚本」一趟交完（原方案是错的）**
- 我最初设计成「从站点账号导 CSV」，还认真讨论了一堆凭据红线。用户直接纠正：他要的是
  **「测试数据」生成器造的那些账号**（能造 10 万条）—— 凭据问题原地消失（全是合成数据）。
  **教训：先问清数据从哪来，再设计。**
- 交接三样（`src/features/jmx/csvHandoff.ts`）：文件路径、变量名（表头）、跳过首行。
  表头由 `data:genFile` 在回包里带回（`headers`），前端不用再读一遍文件。
- 交接后**必须自动勾上「忽略首行」**：我们生成的 CSV 第一行就是表头，而变量名已经通过
  `variableNames` 显式给了 —— 首行不跳过会被当第一条数据压出去，而且顺带跳掉
  `faker.toCsv` 为 Excel 加的那个 `\uFEFF`。

**四、CSV 路径：这是最容易「脚本看着正常、一跑就报错」的坑**
- JMeter 的 `<filename>` 按**`.jmx` 所在目录**解析。CSV 在 `workspaceDir` 根、脚本存到项目目录，
  写裸文件名 → `FileNotFoundException`，而 GUI 里一切正常。
- 所以 `ipc-jmx.js` 的 `jmxgen:save` **改成先定目录、再生成**（原来先生成后选目录，只好把绝对路径
  原样写进 jmx，换台机器就废），并把绝对路径改写成文件名（`shared/jmxCsv.js` 的 `planCsvPath`）。
- 不在同目录时**复制，不移动**：CSV 是用户资产，「只读优先」不能因为生成脚本就把它搬走。
  复制失败就**不写 jmx**（写一份找不到 CSV 的脚本比直接失败更坑）。
- 单类型生成的表头是**中文**（「手机号」），变量名就是 `${手机号}`；想用英文名得用「多字段组合」
  并给字段起英文名。这个不偷偷改名（CSV 里已经写死了，改名才对不上），只在界面上说清楚。

**五、验证时抓到的三个真问题（都不是「设计漏了」，是「写完了但没跑」）**

1. **路由写成裸字符串 → 运行期落到 PageMissing。** 最初写 `onNavigate('scriptgen')`，而
   `Route` 是判别联合（`{ type: 'tool', key }`），`route.type` 在运行期是 `undefined`。
   类型检查当时放过了，因为 `DataTool` 的 props 自己声明成 `(route: string) => void` ——
   **自造的签名把真签名挡住了**。改成 `OnNavigate`（`src/route.ts`）之后 tsc 立刻报错，
   这才是「类型护栏有用」的样子。教训：跨页跳转只用 `OnNavigate`，别在页面里重写签名。
2. **mock 里「有没有开」判断错了字段。** 生成器口径的 `syncTimer` 是 `{ groupSize, timeout }`，
   **有对象就代表启用**（没有 `enabled`）；mock 却按 `syncTimer.enabled` 判断，于是预览模式下
   warnings 永远是空的 —— 界面在预览里「一切正常」，真机才红。mock 必须按真口径判。
3. **同一条警告并排出现两次。** 集合点凑不满在字段旁已有红字，生成器又把同一句写进 warnings。
   现在渲染前按文本去重（`shownWarnings`），就近那条留着，warnings 只补它说不出来的
   （CSV 会被复制过去之类）。

- 测试：`test-scriptgen.cjs` 74 → **128 项**（集合点三种校验、三个场景的完整字段、生成器输出 /
  自己的解析器读回、CSV 五种路径、表头剥 BOM、warnings 去重、保存顺序「先定目录→再生成→再复制」、
  以及 17 条接线源码契约）。
  全量 72 套件 **6872 项通过**（另 5 项显式跳过，共 6877 项）。

### 八、测试数据多字段：切类型跟着改名（v0.76.3 追加）

用户报的两个 bug，根子是同一个：**「这个名字是自动取的，还是人写下来的」没被区分**。

1. **点同一个类型不出名字。** 新加的行是空白待填（v0.46.0 的刻意设计，避免新行看着像已填好），
   默认类型是「中文姓名」；用户再点「中文姓名」想让它自动命名，但 antd Select **选同一个值不触发
   `onChange`** —— 什么都不发生。修法：给字段行的 Select 补 `onSelect`，只在
   「同值且名字为空」时补名（不同值时 `onChange` 会走，`onSelect` 也同时触发，所以必须只兜这一种，
   否则一次操作占两个号）。
2. **电话改成邮箱，名字还叫 `mobile`。** 老逻辑是「名字有内容就不动」，本意是怕覆盖用户手改的名字，
   结果把自动名也一起保护了。修法：`Field` 加 `nameAuto` 标记（手改名字时置 `false`），
   切类型走 `shared/faker.js` 的新纯函数 `renameOnTypeChange(field, newType, namer, takenNames)`：
   - 自动名 → 跟着类型改；**优先用该类型的默认名**（`mobile`），默认名被别的行占了才退到 `mobile_2`
     —— 所以「电话 → 邮箱 → 电话」能回到 `mobile`，不会一路 `mobile_2`、`mobile_3` 往上飘
   - 手写名 → 原样不动
   - 名字空着 → 不管标记如何都补一个
3. **配套的 `namer.claim(type, name)`。** 改名拿到的是**基础名**（`mobile`），如果只写回列表不碰计数器，
   下一次 `next('phone')` 还会返回 `mobile`（撞名）。`claim` 按名字把序号往前推（基础名算 1、
   `mobile_3` 算 3），且**只增不减**（和「删除不重置」同一个口径）。

- 测试：`test-fields-templates.cjs` 65 → **83 项**（改名策略六种输入、来回切类型、`claim` 四种形态、
  以及 5 条接线源码契约）。顺手把两条守着**旧行为**的断言改掉了——它们是 v0.46.0 的口径，
  这次是有意推翻，注释里写了原因（不然下一个人会以为测试在挡新功能）。
- 真机验证（preview + ego 浏览器实操）：空白行点同类型 → `userName_2`；改邮箱 → `email_2`；
  手改成 `myMobile` 再改邮箱 → 仍是 `myMobile`；清空名字再点类型 → `email_3`（不撞名）。

**v0.76.4 的行为变化（列表悬停提示：账号表补整格提示 + 三个列表加标题摘要）**：

用户提的：「所有的网页管理-账号列表中，可以加上 网站列表同款的hover阴影提示吗？」，
做完又说「如果可以实现，其他类似的列表都加上吧，比如页面元素、SQL片段」。

**一、先分清「两种需求」，不然做错方向**
- **账号表**要的是「信息全」：一格塞不下用途 / 账号 / 角色 / 备注 / 标签。
- **其他列表**要的是「在列表页就知道这条是什么」。
- 关键发现：集合的 `listFields` 只放 `url` / `db` 这类短字段，**SQL 正文和元素定位器在列表页根本不显示**，
  只有标题格。所以「只有截断才提示」这套对 `sqls` / `pages` 等于没效果 ——
  必须给标题格补摘要。这是这次真正的设计约束，不是顺手多写点东西。

**二、两个部件**
- `src/components/OverflowTip.tsx`：受控 `open`，`onMouseEnter` 量
  `scrollWidth > clientWidth + 1` 才弹，离开自己关。
  为什么必须受控：非受控 Tooltip 会「先弹出来再收回去」闪一下，量完再决定才不会。
- `src/components/rowTips.ts`：纯 TS、无 JSX，导出 `rowTipOf(key, data)` / `actionLabel(id)` / `ROW_TIPS`；
  阈值集中在 `SQL_TIP_LINES = 12` / `ELEM_TIP_ITEMS = 6` / `STEP_TIP_ITEMS = 8` / `ELEM_SELECTOR_MAX = 70`。
- 动作名要翻**两套注册表**：UI 动作（`goto` / `click` …）在 `shared/uiActions.js`，
  接口动作（`call` / `extract-json` / `assert-status`）在 `shared/apiActions.js`。
  只查前者，接口流程的步骤会整列显示成原始 id —— 第一次实测就是这么穿的，截图里能看到。

**三、刻意不做的事（这些是反例，别「补全」）**
- `sites` / `apis` **不做**摘要：它们的小格已有专属提示，再叠一层等于同一格两个气泡。
- 账号表删掉账号自己那层 `<Tooltip title="点一下复制账号">`（嵌套气泡，内层会盖住外层），改成整行一个提示。
- 密码只写「已填写（不在这里显示）」，**不拼明文** —— 截图、录屏会带出去。

**四、边界**
恰好 12 行 / 6 条 / 8 步时**不报**「还有 0 条」。差一错误在测试里逐条锁死。

**五、测试**
- 新套件 `scripts/test-list-tooltip.cjs` **56 项**，已注册进 `scripts/lib/suites.cjs`
  （放在 `test-links.cjs` 与 `test-locator-mode.cjs` 之间，那个列表大致按字母序）。
- 它用 `esbuild.transformSync` 把 `rowTips.ts` 和 `features/elements/logic.ts` 转成 CJS **跑真代码**，
  不是对源码做正则检查 ——「前 12 行」「还有 N 条」这种边界，grep 源码等于没测。
- 全量：**73 套件 / 6928 项**全过（5 项显式跳过），111.0s。

**六、我自己踩的坑（值得记）**
给 `logic.ts` 做注入时，我把它的 `import { LOCATOR_MODES } from '../../../shared/locatorModes'` 删了，
以为是「只剩类型依赖」。实际 `normalizeMode` 靠 `LOCATOR_MODES` 判合法值 → 抛错，
而 `parseElements` 里那个 `try/catch`（本意是兜 JSON 解析失败）把它**静默吞掉**，
元素被解析成空数组。现象是 4 条 `pages` 断言红、报「元素定位器：（没填）」，可测试里明明传了 8 条。
教训：给纯函数做 require 注入时**别删它的值依赖**；正确做法是注入一个只认该模块的假 `require`。

**七、表格行悬停（同一天补的，用户真正要的是这个）**
先说清楚一次误判：用户原话是「账号列表加上网站列表同款的 **hover 阴影定位效果**」，
我理解成了 Tooltip（上面的五、六），做完用户纠正「我是想给图 2 账号列表加上图 1 红框圈中的**阴影**」。
图 1 是「接口记录」列表（antd `<Table>`）的**整行悬停提亮**，图 2 是详情抽屉里的账号表。

- 根因：`src/styles.css` 里 `.jmx-table`（12 处自绘表格的公共类）**从来没有 `tbody tr:hover`**，
  而 antd `<Table>` 自带 —— 同一个应用两种观感。
- 修法：一条规则管全部，`--fill` 取色（不写死色值，5 套主题各自生效）：
  ```css
  .jmx-table tbody tr:hover,
  .tpl-table tbody tr:hover { background: var(--fill); }
  ```
  只打在 `tbody` 上（表头不该跟着亮）。`.tpl-table` 是模板库抽屉自己那套类，不是 `.jmx-table`，两条都得写。
- 顺手合并了一处分裂：`.data-multi-table` 原本单独用 `--bg-subtle` 做行悬停，两张表两种底色，已删掉并入上面这条。
- 新套件 `scripts/test-table-hover.cjs`（12 项）：既盯 CSS 规则本身（有用变量/只打 tbody/只有一处），
  也**扫遍所有 `.tsx` 的 `<table>`**，凡是没挂 `.jmx-table` / `.tpl-table` 的裸表格直接判红 ——
  这是「以后新增表格不会再漏」的唯一硬保证，比记住这句话可靠。
- 实测（preview + ego 浏览器真悬停，读 `getComputedStyle`）：
  账号表第 2 行 `rgb(241, 242, 249)`、其余透明；页面元素表同样。截图 `_scratch/2026-12-07/acct-row-hover.png`。
- 全量：**74 套件 / 6940 项**通过（5 项显式跳过）。

**v0.76.2 的行为变化（正则工具：0 命中要说清原因 + 示例可撤销）**：

用户发了两张截图提两个问题。第二个是纯 bug，第一个**不是 bug，但界面确实该挨骂**。

**一、「多条数据命中 0 处」（截图 2）——先弄清是谁的错**
- 拿 JDK 17 实测（`^…$` 那条邮箱正则，三行文本）：

  | 条件 | Java | JS（测试区） |
  |---|---|---|
  | 三行，不开 m | **0** | 0 |
  | 三行，开 m | **2** | 2 |
  | `^abc$` 对 `"abc\n"` | **1** | **0** |

- 结论：三行 0 命中**Java 自己也是 0**，不是工具算错；用户期望的 2 只有开了 m 才有。
  而最后一行才是真差异 —— Java 的 `$` 允许在末尾换行之前收尾，JS 不允许。
- 所以**不自动替用户开 m**：那等于偷偷改语义，用户拿着结果去写 Java 会对不上。
  改成 `explainNoMatch()` 出说明 + 一个「勾上 m 再试」的按钮（点一下真能出 2 处，测试里验了）。
- 只报两类（多行无 m、末尾换行 + `$`），其余返回 `null`。**噪音比沉默更烦** ——
  单行没命中、多行没锚点、`\$` 转义、`[^a]` 取反里的 `^`、`[$]` 里的 `$`，一律闭嘴。
- 🔴 扫「顶层锚点」不能只做 `indexOf('^')`：`[^a]` 的 `^` 是取反、`[$]` 的 `$` 是字面量，
  都得跳过字符类和转义，否则满屏误报。

**二、「点了示例回不去」（截图 3）——真 bug，病根在 JSX 分支**
- 示例按钮原本写在 `{!src ? 空状态 : 语法卡}` 的**空状态分支里**。
  点一下 → `src` 非空 → 整个分支消失 → 示例和空状态一起没了，**没有任何入口回到空**。
- 修法：示例区移出分支、常驻在输入框下面；再加「清空」和「撤销」。
  撤销只记**第一次**套用前的基线，连点几个示例也能回到用户自己写的那条。

**三、「语法没问题」为什么一直不变**
- 它本来就只看正则本身（段数、捕获组数），跟测试文本无关 —— 这点没错。
  但用户盯着它以为「没更新 = 卡住了」，所以补一行灰色附注：这两项只跟正则本身有关。

**四、测试**：`test-regex-explain.cjs` 297 → **325 项**（+18 逻辑 +10 界面接线）。
- 界面层分两档，标签写清楚别混：**「界面：…」是真挂载**（esbuild 转 TSX + react-dom/server 渲染一次，
  缺 import / hook 写坏会在这里炸）；**「接线：…」只是源码文本级断言**（防止改了逻辑忘改 JSX），
  **不能**当运行时渲染证书用。
- 两个坑：antd 给正好两汉字的按钮中间插空格（「邮 箱」），断言得按字匹配；
  空输入时语法卡压根不渲染，那条附注只能做文本级断言。

**v0.76.5 的行为变化（收起设置不再记忆 + `pack.ps1` 自己处理「文件被占用」）**：

用户三句话一起来的：「DSH已重启，加上吧，并且删掉为了发版而创建的多余的文件和文件夹；
发现一个问题：代码生成-展开设置：程序重启后仍是保存上一次的点击状态，但我的需求是
**每次重启或从其他tab切到代码生成，都默认打开**」。

**一、收起设置：删掉持久化就够，别去监听路由**
- v0.76.3 我按「记住用户选择」的常规思路做了 `localStorage` 记忆，**这是我自作主张**——
  用户的模型是「这是一层临时折叠，每次进来都该看见配置」。改回 `useState(false)`。
- 关键事实（别去加路由监听）：`src/App.tsx` 的 `renderPage()` **一次只渲染一个页面**
  （`<ErrorBoundary key={routeKey} scope={routeKey}>{renderPage()}</ErrorBoundary>`），
  切 tab = 卸载旧页面、回来重新初始化，所以「不记忆」天然等于「切回来就是展开」。
- 断言改法：`!/localStorage\s*\./.test(pageSrc)`（**只认真的读写**——注释里提到这个词是说明性的，
  一刀切 `!/localStorage/` 会被自己写的说明文字绊倒，实测红了一次）+「`{renderPage()}` 全页出现 1 次
  且存在 `toolPages[route.key as ToolKey]`」。后者是前者的前提，一起锁住才不会被「缓存页面」破坏。

**二、`pack.ps1` 自动降级：只在 EBUSY 时换法子，别的失败一律照红**
- 病：`electron-builder` 清 `release\win-unpacked` 时删不掉 `resources\app.asar`，
  日志 `⨯ EBUSY: resource busy or locked, unlink '...\app.asar'`。持有者是 **DeepSeek Harness 自己**
  （会话进程加载过打包产物；实测用 Restart Manager `RmGetList` 才定位得到，`PID 11376`）。
- 手法（`scripts/lib/pack-fallback.cjs`）：① `os.tmpdir()` 里重建（**必须在工作区外**，
  否则新 asar 一样被咬）② 用「改名再改回来」探针判断锁定（Node/libuv 默认带 `FILE_SHARE_DELETE`，
  用「独占打不开」是测不出来的）③ `copyTree` 跳过被占文件（否则拷贝本身就会失败）④ 被占文件用
  `openSync(dest,'r+')` + `ftruncateSync` **就地覆盖**（删不掉但能写），写完整 sha256 比对
  ⑤ 只搬 `*.exe|*.blockmap|*.yml` 回 `release\` ⑥ **再跑一次 `verify:asar`**，不过就判死。
- 🔴 **绝不能「失败就重试」**：测试红、类型错、缺依赖、`verify:asar` 报「包内 X 与本地不一致」
  都是**真问题**，换个法子重跑只会把红字变绿字。所以触发条件是硬判据：
  `Select-String -Path $log -Pattern 'EBUSY' -Quiet`。给了 `-SkipFallback` 开关做逃生门。
- 这一版我第一次操作还留了个尾巴：临时脚本第 4 步把 `win-unpacked` 里 17 个解包产物搬到了
  `release\` 根，靠白名单搬回去了。**降级脚本只许搬三个产物文件**，这条已写成断言。
- 🔴 **实测推翻了我自己的一个假设**：我原以为「被占文件总能就地写」。真跑一遍才发现
  **能不能写取决于占用方给的共享权限** —— 如果它以 `share=Read` 打开，连 `open(..., 'r+')`
  都会被拒（`EBUSY`），于是整条降级崩在中间（临时目录白建、安装包搬了一半）。
  改法：`overwriteInPlace()` 认 `EBUSY|EPERM|EACCES` 后 **返回 false 而不是抛栈**，
  记进 `stale`；此时**不能**拿 `release\` 里那份旧 asar 去验收（那验的是旧货），
  而是给 `verify-asar.cjs` 传 `TT_ASAR_PATH` 指向**真正打进安装包的那一份**（临时目录里那份）。
  这不是放宽标准，是把验收对象换成实际产物。最后必须明说哪几个文件没刷新，
  并提醒「在那之前别单独跑 `npm run verify:asar`，它读的是 `release\` 里那份旧的，会红」。
- 🔴 **假证据教训（差点当成验证通过）**：`[System.IO.File]` 解析相对路径用的是**进程**工作目录，
  不是 PowerShell 的当前路径。我 `cd` 进项目再传相对路径，探针实际去找 `D:\AI_Workspace\release\...`，
  报「文件不存在」—— 而我把这条报错当成了「改名被拒 = 已锁住」。真锁住要用绝对路径 +
  三条正向探针同时成立才算证明：**改名被拒 / 删除被拒 / 就地可写**。
- 端到端两次实测（都是 `pack.ps1` 真跑出来的，不是模拟日志）：
  | 占用方权限 | 结果 |
  |---|---|
  | 只许读（share=Read，人工造的锁） | `app.asar` 走 `TT_ASAR_PATH` 分支，27/27 PASS |
  | 可写不可删（真实占用，DSH 持有） | 两个 asar 都就地覆盖成功（sha256 一致），27/27 PASS |

**三、🔴 改 `.ps1` 必须确认 BOM 还在（这次是我自己把 `pack.ps1` 改坏的）**
- Windows PowerShell 5.1 读**无 BOM 的 UTF-8 `.ps1`** 会按 GBK 解码，中文标点被吞 →
  `[Parser]::ParseFile` 报一堆「意外的标记 `}`」「字符串缺少终止符」，脚本整份语法错。
- 我用编辑器改完后 BOM 就没了（前 3 字节从 `239,187,191` 变成 `#re`），当时没发现。
  修复：`[System.IO.File]::WriteAllBytes` 把 `EF BB BF` 补回，复检「语法 OK」，8836 字节。
- 所以新增 `scripts/test-pack-script.cjs`（**29 项**，已进 `scripts/lib/suites.cjs`）：
  扫全仓 `*.ps1` 断言 UTF-8 BOM（实测连 `package-docs.ps1` / `package-zip.ps1` 一起守），
  再钉住降级的全部边界（只在 EBUSY 触发、再验证、清理临时目录、只搬三类产物、
  写不进去时不许拿旧 asar 冒充验收、`TT_ASAR_PATH` 只接受 `.asar`）。

**四、顺手清理**：删掉发版绕法留下的 `release2/`、`release3/` 与 `release\win-unpacked\`，
**释放 416.9 MB**；`release\` 现在只有当前版本的安装包 / blockmap / `latest.yml` / 文档包 + 最新一份日志。

**五、测试**：unit 74 → **75 套件**，6940 → **6970 项**（`test-codegen` 150 → 151、
新增 `test-pack-script` 29 项，5 项显式跳过不变）。

**v0.92.1 的行为变化（评审 P1 七条：六条落地，一条只做了前置并说明原因）**：

**一、矮屏两套页头统一到 56px**（`styles.css` 的 `@media (max-height:800px)`）

原来只把 `.page-head` 压到 40px、`.pg-head` 保持 72px —— 1366×768 上从集合页切到设置页，页头 72↔40 横跳，正是 v0.91.1 想消灭的「像换了个软件」。

现在两套都压到 **56px**（新增 token `--pg-strip-h-compact`）。取 56 不是 40：`.pg-head` 里住两行（标题 22 + 工具行 24 + 4 间距），40 会把工具行挤没。

**二、分栏加窗口宽度断点**（`CollectionPage.tsx`，`SPLIT_MIN_W = 1240`）

`split` 原来只看集合配置。1080（应用最小宽度）下正文只剩 ~448px，而 `.collection-table` 的 `min-width` 是 760 —— 必然横向滚 300+px，右边几列根本看不见。现在低于 1240 就退回抽屉模式（老路径一行没改）。

**三、拖窗口不再每帧重排**（`CollectionPage.tsx`、`WeatherLayer.tsx`）

三处裸 setState/重建都加了去抖：
- `winW`（直接决定砍哪几列）：rAF 合帧 + **80ms 去抖**，松手一定落一次准确值（最后一次不能省，否则拖完列不跟着变）；
- 表格宽度：ResizeObserver 回调合并成 **60ms**；
- 背景特效：原来每个 resize 事件都 `stop → resize → start`（`resize()` 里 createField 重建整场粒子），现在 **150ms 去抖**。

> 说明一处缩水：原计划「尺寸变化 <5% 只重设画布、不重建粒子」，实现时发现 `resize()` 本身就是重建，做轻路径要另写一条；而且那版引用了未定义变量（tsc 报 4 个错）。**这一版只做了去抖**，文档里也按实际写的，没吹。

**四、判分器自测（新套件 `test-runner-verdict.cjs`，11 条）**

`scripts/lib/runner.cjs` 决定 110 个套件是绿是红，之前**零覆盖**。现在喂真实输出串验六种情况：老格式 `10/12`、带「其中 N 项跳过」尾缀（历史假绿现场：`60/60 passed（其中 30 项跳过）` 其实是 30 通过 30 跳过）、新格式三项、空输出返回 `null`、崩溃输出、多次统计取最后一条；外加 `extractSkips` 与 `validateSuites`。

**五、体检工具加「断言质量」两列**（`npm run audit:suites`）

原来只数标题数量，数不出「有多少条真在验行为」。现在多两列：**源码正则占比**（判定式里出现 `/…/.test(` 的比例）、**是否有反向验证**。当前实测：115 个套件里 **17 个**源码正则占比 ≥60%、**15 个**有反向验证痕迹。

**六、主进程内核纳入类型检查（渐进）**（`tsconfig.preflight-main.json` + selfcheck 第 5 类）

实测把整个 `electron/ipc` 打开是 **540 个错**（模块依赖都没标类型），一天修不完，硬上只会被关掉。所以先钉住「所有通道都会经过」的两个文件：`ipc-errors.js`（错误整形）与 `ipc-guard.js`（唯一注册入口），补了 JSDoc 后 **0 错**，接进 `npm run check`。

**七、设置项：只做了前置（交叉校验），单表化留到下版**

评审建议把 `allowed` / 默认值 / 校验 / `publicSettings` 收成一张 `SETTINGS_SCHEMA`。那是跨 4~5 处的重构，**中途状态比现状更危险**（最容易出现的正是「设置了不生效」），所以这一版先做它的前置：

`selfcheck` 新增第 6 类检查「设置接线」，三条：
1. `allowed` 里的键必须在 `DEFAULT_SETTINGS` 有默认值；
2. `DEFAULT_SETTINGS` 里的键必须在 `allowed` 里（否则界面改了存不进去）；
3. 每个 `allowed` 键至少被 `src/` 引用一次（否则存进去了没人读）。

`pin` / `trayHintShown` 走显式豁免清单并写明原因：PIN 只能走 `pin:set`（带旧 PIN 校验 + 试错节流），**能从 `settings:set` 直接写就等于绕过整套保护**。

> 用探针注入验证过它真的会红：临时往 `DEFAULT_SETTINGS` 塞一个假键，`check` 立刻报「白名单没有 → 界面改了存不进去」，撤掉后恢复绿。

**八、测试**：unit 109 → **110 套件**、10,300 → **10,311 项**；`check` 从 4 类检查变 **6 类**。

**v0.92.0 的行为变化（评审 P0 六条全做完）**：

**v0.92.0 的行为变化（评审 P0 六条全做完：两条测试缺陷 + 一条索引迁移 + 三条主进程健壮性）**：

按 `docs/评审-2026-12-13-四角色联合评审.md` 的 P0 清单逐条落地。**每条都补了断言**，没有一条是"改完就算"。

**一、恒真断言变真校验（`test-bundle.cjs:376`）**

原来是 `APP_BUDGET_BYTES <= APP_BUDGET_BYTES && APP_BUDGET_BYTES + 1 > APP_BUDGET_BYTES` —— 常量自己和自己比，恒真，等于把体积护栏的"方向自检"删了。

现在抽出 `withinBudget(bytes, budget)`，**体积断言和方向自检共用这一个函数**，并双向验（等于预算通过 / 多 1 字节判红 / 少 1 字节通过）。判据写反了会红。

**二、否定断言先判"规则存在"（`test-skin.cjs:403/441`）**

`folded === '' || !/font-size/`：选择器被改名后 `ruleBody()` 返回 `''`，断言**直接通过** —— 恰恰是"东西搬家了"最该红的时候它绿了。

现在先把「折叠机制本身存在」当前置条件（`.pg--folded .pg-head` 必须能取到、且里面是 36px 变量），再判"没有 font-size"。`:441` 那条从"文件里任意一个 `'empty'`"改绑完整表达式 `key={detail ? detail.id : 'empty'}`。

**三、`records` 复合索引（迁移 v11，schema 10 → 11）**

现象：只有单列索引 `idx_records_collection(collection)`，而列表查询是
`WHERE collection=? AND deleted_at=0 ORDER BY favorite DESC, updated_at DESC` —— SQLite 只能取出整集合再建临时 B 树排序，单集合上万条时主进程被阻塞几百毫秒。

改法：迁移 v11 建 `idx_records_list(collection, deleted_at, favorite DESC, updated_at DESC)`。**列序和 DESC 方向必须与 ORDER BY 完全一致**，否则 SQLite 用不上。

> 踩了一次：一开始把索引写进 `store.js` 的基础 SCHEMA，结果老库/外来库在 `deleted_at` 还没补上时就执行 DDL，`test-data-safety` 直接炸（no such column）。现在只留在迁移里，并且 v11 **先 `PRAGMA table_info` 探测列**，缺列就跳过 —— 索引缺失只是慢，不该让恢复流程失败。

测试不只是"索引存在"，还查了 **`EXPLAIN QUERY PLAN`**：计划里出现 `idx_records_list` 且**没有 TEMP B-TREE**。只建不用等于没建。

**四、IPC 错误整形收口到唯一入口**

实测数据（不是猜）：143 个通道里只有 **21 个包了 `ipcWrap`、23 个自己写了 try/catch，剩下 99 个一旦抛错，渲染层拿到的是 Electron 原生字符串**（没有 `[CODE]`、没有 `err.code`），前端只能靠中文字符串猜错误类型。

逐个补 99 处既费事又会漏，所以收在 `ipc-guard.createHandle`（唯一注册入口）：`await fn(...)` 外面包 try/catch，`LOCKED` 原样抛出（解锁守卫靠它识别），其余统一 `toIpcError(err,'IPC_FAILED')`。

同时把 `toIpcError` / `ipcWrap` 从业务域 `ipc-records.js` 挪到 `electron/ipc/ipc-errors.js`（`main.js` 按文件名顺序加载域，内核不该住在某个域里），`ipc-records` 保留 re-export。

新增套件 `test-ipc-errors.cjs`（11 条，**纯行为**）：造一个假 `ipcMain`，注册正常 / 带 code / 裸错 / LOCKED / 同步抛错五个 handler，逐个调用验返回与抛错形状。
> 顺带修掉一个我自己制造的假测试：这段断言一开始塞进 `test-ipc-unique.cjs` 的异步 IIFE 里，而那个文件末尾直接 `process.exit` —— 断言永远跑不到。改成独立套件才是真跑。

**五、下载分段 idle 超时 + 重试（`updater.js`）**

- **idle 超时 30 秒**：代理抖动 / 连接半开时 `net.request` 既不发 data 也不发 error，`Promise.all` 永远不结算，进度条停在 0%、按钮全无响应。现在超过 30 秒没数据就 `abort` 并回 `SEGMENT_TIMEOUT`。
- **单段最多试 3 次**（退避 300/600ms）：以前一段失败整包重来（代理抖一下白下 120MB）。
- **进度回滚**：失败那一轮已加进 `received` 的字节必须减回去，否则重试会把进度顶过 100%；`pct` 同时夹了下限 0。

**六、`launchWhenExited` 忙等 → await**

原来 `while` + 40ms 自旋忙等最多把主线程堵 1.2 秒 —— 点「退出并安装」那一刻窗口直接卡住。`install()` 本来就是 async，改成 `await new Promise(r => setTimeout(r, 40))`，语义不变。

**七、测试**：unit 108 → **109 套件**、10,274 → **10,298 项**。新增断言里，索引那条查执行计划、IPC 那条真跑 handler、下载那两条钉不变量（idle 超时 / 重试 / 回滚 / 不再忙等）。

**v0.91.7 的行为变化（「提示停留时长」改成权威值：滑杆拉多少就停多久）**：

**v0.91.7 的行为变化（「提示停留时长」改成权威值：滑杆拉多少就停多久）**：

用户实测：「拉动倒计时绿条的时长并没有生效」。**这是个真 bug，但根因是设计取舍错了**，不是接线断了。

**一、为什么没生效**

v0.90.0 把提示统一到 TipBar 时，我定的规则是：toast 仍按字数算 1.8~6 秒，设置里的「停留时长」只当**上限**夹一下。于是——

- 往上拉滑杆：`min(1.8s, 15s) = 1.8s`，**一点变化都没有**（这正是用户看到的）；
- 往下拉到 1 秒以下：才会变短。

滑杆叫「停留时长」，用户当然认为拉了就该变。**上限语义和界面文案是矛盾的**，这比接线错更难查。

**二、现在**

`msg.ts` 直接吃 `getTipPrefs().durationMs`：轻提示与常驻提示一视同仁，**设置说 5 秒就停 5 秒**。顺手删掉 `toastDuration()` / `toastDurationMs()` / `TOAST_MIN_MS` 三个死代码（按字数伸缩那套不再有任何调用方）。

默认值同时从 **8 秒下调到 5 秒**（四处：`DEFAULT_SETTINGS` / `shared-helpers` 的 `TIP_SECONDS_DEFAULT` / `mockApi` / `tip.ts` 的 `DEFAULT_DURATION_MS`）—— 393 处「已保存 / 已复制」如果默认一挂 8 秒，会比原来的 1.8 秒难受得多。5 秒是「读得完、不赖着」的折中，用户随时可拉到 3 秒。

`durationMs = 0` 仍然表示「不自动消失」（老契约没动）。

**三、实测（预览构建，真跑）**

| 设置 | 结果 |
|---|---|
| 3 秒 | 卡片存活 **3.19 秒** |
| 15 秒 | **5 秒后仍然挂着**（随后手动关闭） |

**四、测试**：`test-tip-bar` 128 项、`test-skin` 184 项、`test-jmx-handoff` 88 项全部更新到新语义。**这些旧断言原来把错的行为钉成了契约**，逐条改掉而不是删掉：

- 「默认时长 8000」→ 5000
- 「停留时长 = max(1200, min(按字数算的毫秒, 设置上限))」→ 「msg.ts 直接吃偏好时长（不再自己算字数）」
- 「「已保存」这种短提示按字数只停 1.8 秒」→ 「也按设置停留（不再是固定 1.8 秒）」
- 「按字数伸缩那一套已删除（**注释之外**不许再出现）」—— 新加，防止有人把死代码搬回来
- 三处默认值（main / shared-helpers / mockApi）继续钉在一起，改一处漏两处会红

unit 108 套件 / **10274 项**。

**v0.91.6 的行为变化（落叶改成「借 🍁 字形」：形状一模一样，颜色仍是主题琥珀）**：

**v0.91.6 的行为变化（落叶改成「借 🍁 字形」：形状一模一样，颜色仍是主题琥珀）**：

用户对上一版矢量枫叶不满意：「没有像 🍁 这个 emoji 一样的吗」。答案是不描了 —— **直接借字形**。

**一、为什么不继续调贝塞尔**

前两版都是手描轮廓：第一版折线（用户：像榴莲）、第二版二次贝塞尔（能看了，但和 emoji 始终差一口气）。描点复刻 emoji 是徒劳：emoji 的字形是字体厂商反复调过的曲线，手工拟合只会无限接近。

**二、现在怎么画**

`WeatherLayer.tsx` 的 `getLeafSprite()`：
1. 建一张 128px 离屏 canvas，`fillText('🍁', …)`，字体族 `"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`（Windows 10+ 自带第一项）；
2. **只借形状、颜色自己上**：`globalCompositeOperation = 'source-in'` 把字形当遮罩，再用 `leafColor(primary)` 重填一遍。
   > 必须重填：emoji 的配色由系统字体决定，实测这台机器上 Chrome 把 🍁 渲染成**粉色**。形状对、颜色不对，所以只取 alpha。
3. 拿 `getImageData` 检查真的画出了像素（`alpha > 8`），否则把精灵图置 null —— **靠真检测，不靠猜字体名**；
4. 每帧只 `drawImage`（一次栅格化，比每帧跑十几段贝塞尔还快）；精灵图整页只做一次，缓存在闭包里；
5. 没画出来时退回 `drawMapleLeaf` 矢量版（不会变成一片空白）。

**三、顺带的尺寸调整**：`minR 10 / maxR 18`（emoji 叶子本体约占字形的 86%，太小认不出形状）。

**四、测试**：`test-weather-fx` 136 → **141 项**。原来「落叶颜色走 leafColor」那条拆成六条更具体的：用 `fillText('🍁')` 而不是逐帧手描、精灵图有缓存、`source-in` + `leafColor(primary)` 重填、每帧走 `drawImage`、无字形时退回矢量、字形探针按像素判断。unit 108 套件 / **10277 项**。

**v0.91.5 的行为变化（筛选支持「点空白收起」+ 新增「落叶（枫叶）」特效）**：

**v0.91.5 的行为变化（筛选支持「点空白收起」+ 新增「落叶（枫叶）」特效）**：

**一、点空白处收起筛选**

用户批注：「展开筛选 → 点击空白处，需要收起筛选」。以前只能再点一次「收起」，或者切页面。

实现（`CollectionPage.tsx`）三个细节，少一个就会「关不掉」或「一开就关」：
1. 监听 **mousedown** 而不是 click —— click 在拖拽选完文字后也会触发，容易误收；
2. 判定用 `contains(target)` —— 点卡片内部（挑筛选项、滚动、点箭头）都不算外面；
3. 只在 `filterOpen` 为真时挂监听、收起立刻拆，不留常驻监听。

没用 antd 的 Popover/Dropdown 那套：筛选卡不是浮层，它是右栏里的一列内容（分栏时还在详情下面），套浮层会多出定位与 z-index 两套麻烦。

**二、落叶（枫叶）特效**

`shared/weatherFx.js` 新增第 5 档 `leaf`：`KINDS` / `PRESETS` / `KIND_OPTIONS` 三处都按契约同步（KIND_OPTIONS 与 KINDS 一一对应那条断言会盯住）。预设：`count 16 / minR 9 / maxR 16 / vy 22~46 / wind 30 / swayPx 34 / spin 0.5~1.7` —— 比樱花更少、更大、更快，横着飘得更远。

运动学直接复用花瓣那条分支（下落 + 摆动 + 自转），只换画法与配色：
- **颜色**：`leafColor()` = 琥珀 `#d98324` 掺 12% 主题色（和 `petalColor` 同一套思路 —— 绿主题下开绿花只是怪，**长绿叶子是错**）；
- **形状**：`shared/weatherShapes.js` 的 `drawMapleLeaf()`。

**关于形状，踩了一版**：第一版用折线画五个尖角，五个角等距排布 —— 用户看了一眼说「像榴莲」。问题在于折线画出来是均匀的星星，而枫叶的关键恰恰是**不**均匀：中间一瓣最长、两侧横着张开、下面两小瓣贴着叶柄，瓣与瓣之间是窄深的 V。

第二版改成「**半侧点表 + 镜像**」：只写右半边（`MAPLE_HALF`，10 段：M/Q/L 混合），左半边由它镜像生成 —— 写两遍容易两侧不对称。瓣边用二次贝塞尔带弧度（尖角来自「瓣窄、缺口深」，不是靠折角硬拗），并补了主脉 + 两条斜脉。

`drawMapleLeaf` 返回 `{ lobes: 5, segments, points, width, height }`，测试用真实包围盒算长宽比（0.85~1.25），**不许兜底 true**。

> 迭代方法记一下：形状这种东西别看代码拍脑袋 —— 拿 `MAPLE_HALF` 的同一套坐标展平成多边形，在终端做点在多边形内栅格化成字符画（`_scratch/maple-ascii.cjs` 那一路），改一版看一眼，比在真界面里截图快得多。

**三、测试**：`test-weather-fx` 120 → **136 项**。原有「KINDS 四档」改成结构校验（首档 none + 非 none 档必有预设 + 预设表无多余项 + 五档齐全）；新增枫叶形状断言（五瓣、二次贝塞尔 ≥4、直线段收尖、长宽比、闭合填充一次、主脉 stroke 一次、半径 0 不抛）与渲染接线断言（`drawLeaf` 两处分发、`leafColor(primary)`）。unit 108 套件 / **10272 项**。

**v0.91.4 的变化（测试套件瘦身 + 新增体检工具，功能零改动）**：

**v0.91.4 的变化（测试套件瘦身 + 新增体检工具，功能零改动）**：

用户：「整理一下 check，越堆越多了」。`check` 本身只有 275 行 / 4 类检查、输出一行，不像堆的地方；真正在膨胀的是**测试断言**（这轮之前 10,284 项）。做了一次体检 + 针对性瘦身：**10,284 → 10,256（-28）**，覆盖不降。

**一、新增体检工具 `npm run audit:suites`**

`scripts/audit-suites.cjs`（只读）报三样：
1. 规模：套件数 / 具名断言数 / 最大的 10 个套件；
2. **跨套件重复**：同一句断言标题出现在 2+ 个套件（强重复信号，全局有 164 组）；
3. **套件内近重复**：标题归一化后撞车 —— **有误报**（`HTTP 500` / `HTTP 502` 把数字抹平就撞），必须看原文，不许照名单乱删。

**二、这轮删了什么（都保留了等价或更强的覆盖）**

| 位置 | 原来 | 现在 |
|---|---|---|
| `test-ai-explain/assert/locator/report-notes` | 每个套件 4~6 条 `prompt.indexOf(SECRET_X) < 0` 各写一遍 | **合并成 1 条全量扫描**：`[[密钥名, 值], …].filter(泄漏)`，失败时把漏掉的键名一起报出来 |
| 同上（返回体/审计） | 又一个 4 条各写一遍 | 同样合并成 1 条 |
| 消息形状「返回恰好两条消息」 | 4 个套件各 1 条 | 只留 `test-share-for-model.cjs`（那份契约的家） |
| mock 服务端自检「先用 canCall 判」 | 4 份一模一样 | 留 `test-ai-locator.cjs` 那份（断言最完整） |

**三、一条踩出来的规矩（重要，写进 §8 免得下次再犯）**

第一轮我还顺手删了 3 个套件里的「关着 → not-configured」「网络错误 → code=network」，跑完全绿 —— 但那是**真丢覆盖**：这 6 条守的是**每个 IPC handler 自己的接线**（AI 关闭 ⇒ 这条路径不许发请求、网络错误 ⇒ 这条路径要把 code 透出来）。共享层（`aiConfig` / 传输层）测不到「某个 handler 忘了判」，删了就再也没人看这处。**已全部撤回。**

> 判据：**同一契约 × 不同代码路径 = 不是重复**；同一契约 × 同一条路径重写多遍 = 才是重复。

**四、数字**：unit 108 套件 / **10,256 项**（-28）；`check` 仍 0 错 0 警；`app.js` 未变（纯测试与工具改动）。

**v0.91.3 的行为变化（页头按钮居中 + 归档按钮挪位与门禁 + 两处小修）**：

**一、页头右侧按钮在整条 72px 里居中**

用户批注：「【新增】这一行按钮应该在页头右侧居中」。原来 actions 和折叠钮跟标题同处 `.pg-head-row`，而标题行只占上半条 —— 视觉上偏上。

改法：把它们包进 `.pg-head-side`，`position: absolute; top: 0; bottom: 0; right: 12px; align-items: center` —— 上下撑满后，`center` 就是**整条的中线**（实测两侧中心都落在 53px）。右侧半条本来只放工具行的一部分，悬空区域够用。

标题不再被挤：`.pg-head:has(.pg-head-side) .pg-head-row { padding-right: 44px }`，有动作组时 230px。用 `:has()` 而不是全局加内边距 —— 没有按钮的页（设置等）不该平白少 230px 标题宽度。

**二、报告分析的「归档到执行记录」**

- **移出页头**：它是对「已经解析出来的报告」做的事，和页头那排「选目录 / 扫描 / 解析」（找报告、读报告）不是一类。现在放在内容区右上角（`.report-archive-row`，右对齐）。
- **没有解析结果时整个不渲染**（`{mode === 'allure' && summary ? … : null}`）。原来是一颗永远灰着的按钮，用户说「没内容就别展示」。
- `ready=false`（解析过但当前目录换了）**仍然显示**（灰掉）—— 那提示的是「先点解析」，不是「没内容」，两件事不能混。

报告目录下拉同时从 420 收到 **240**：420 加四个按钮在 1264 窗口里一行放不下，`归档` 会被 antd 的 `Space wrap` 甩到第二行**最左边**（`Space` 折行后是左对齐的）。顺手给 `Space` 补了 `justifyContent: flex-end`，以后真折行也贴右。

**三、压测脚本页**：去掉「；默认只读，局部编辑要显式展开 + 确认才写回」那句尾注（用户要求），4 颗按钮现在一行放得下（实测同一 top）。

**三·补、代码调试的运行环境改成 2 行 3 列网格**

用户批注：「2 行 3 列对齐，位置在页头右侧居中」（顺序不限）。当前排法：

```
运行环境    Node.js     java
重新检测    Python      javac
```

`display: grid` + `grid-template-columns: auto auto auto`，`column-gap: 10px / row-gap: 4px`。

**关键前提：java 与 javac 必须拆成两个独立格子。** 以前它们是同一个多行胶囊（`.env-chip-col` 里塞两行 `.env-io`），一颗胶囊跨两行，网格天然对不齐。拆开之后四颗胶囊各占一格，同列等宽（实测列宽 82 / 177 / 143），「只装 JRE」时 java 绿、javac 灰的关系仍然一眼可辨。

**四、筛选折叠箭头换成 antd 图标**：`⌄ / ⌃`（U+2304 / U+2303）在部分字体里缺字，渲染成方块/怪符号。现在用 `<DownOutlined /> / <UpOutlined />`。

**五、测试**：`test-skin` 179 → **184 项**（新增：页头竖列存在且绝对定位、页头有定位上下文、`:has` 才加右侧内边距、折叠箭头必须是图标不许用字形）。`test-report-jmx` 那条「压测模式不渲染归档」**改严**成「mode + 必须有 summary 才渲染」，不再容忍旧写法。

unit 108 套件 / **10276 项**。

**v0.91.2 的行为变化（页头动作搬家 + 设置页吸顶导航 + 环境配色分层 + 几处小收拾）**：

一轮「用户看着不顺眼」的集中收拾，六件事：

**一、四个页的主操作挪进页头右侧**

用户批注：「把红框里的按钮放到蓝框（页头右侧空白）」。原来这些控制行各自压在页头下面，白占一整行高度。

| 页 | 搬过去的东西 |
|---|---|
| 代码生成 | 生成预览 / 保存到文件 / 复制 / 代码片段（`actions={actionButtons}`） |
| 代码调试 | 「运行环境」那条 chips + 重新检测 |
| 代码体检 | 代码目录输入框 + 选目录 |
| 报告分析 | 报告目录下拉 + 扫描 / 选目录 / 解析 / **归档到执行记录（排最后 = 该行最右）** |

`.page-head-right` 因此扩容：`flex-wrap: wrap` + `justify-content: flex-end` + `max-width: 70%`。窄窗口宁可折成两行，也不许把标题挤没；62% 时「代码调试」那串 chips 会折行把页头撑到 93px，70% 才一行放得下。

**二、设置页导航真吸顶 + 当前分区点亮**

以前两个毛病：

1. **滚一屏就粘不住** —— 根因不是 `position: sticky` 写错，而是 `.main > div:not(.env-bar)` 把设置页根节点压成了 `flex: 1 1 0%`（= 视口高）。**sticky 只能在包含块范围内粘**，包含块只有 777px，滚过一屏自然跟着走。修法：给根节点加 `.settings-page` 并按内容高（`flex: 0 0 auto`）。
   > 特异性坑：`.main > .settings-page` 是 (0,2,0)，压不过 `.main > div:not(.env-bar)` 的 (0,2,1)，必须写 `.main > div.settings-page`。
2. **没有任何「我在哪一节」的指示** —— 现在有 scroll spy：以「导航下沿 + 24px」为判定线，取最后一个顶到线以上的小节；滚到底强制亮最后一项（「关于」那节太短顶不到线）。点击时**先点亮再滚**，不然有一瞬间「点了没反应」。分区清单抽成 `SETTINGS_SECTIONS` 一份，导航和高亮共用，避免「点得到但不高亮」。带 `aria-current`。

导航上方那条 16px 的缝用 `box-shadow: 0 -16px 0 0 var(--bg)` 盖掉（`.main` 有上内边距，不盖就能看见正文在缝里滚，看着像没冻住）。

**三、环境块配色分层**

- **测试**：标签胶囊改成浅蓝（`#e8f1fe` 底 / `#1c5fb8` 字，对比度 **5.46:1**），整块卡片底**再浅一度**（`#f4f8fe`）——用户明确要求「卡片底色比胶囊更浅」。
- **生产**：标签**保持原色**（`--warning-soft` 黄），只把卡片底退到 `#fffdf5`（比胶囊更浅一档）。

**四、删掉「角色 / 权限」设置块**

用户批注：「角色设置与标签设置定位重合」。v0.81.x 起角色已经并入标签，这块是遗留的第二套入口——连同 `role / newRole` 状态、设置页那句提到角色的说明一起删了。

**五、环境变量两个动作并排**

「+ 添加变量 / 粘贴导入」原来是两个 `type="link"` 按钮各占一行（看着像两条链接），现在是一行两个普通按钮、等分宽度（`.env-vars-actions`）。

**六、筛选卡「展开」做成看得见的药丸**

原来折叠时只有一个 12px 的 `⌄`，用户说「太小太不起眼」。现在右边是一颗 24px 高的药丸：`展开 ⌄ / 收起 ⌃`，有边框有底色，悬停整行时它跟着变主色。

**七、测试**：`test-skin` 165 → **179 项**（新增 14 条：环境配色的对比度与亮度层级真算、设置页根节点按内容高、导航 sticky 与 active 样式、scroll spy 存在、分区清单单一来源、`aria-current`）。两条被改动撞到的旧断言**改严**而非放宽：

- `test-codegen`「动作按钮提到折叠区之外」：原来只要求类名 `codegen-cfg-actions` 存在（放回标题下面也能过），现在要求**真的挂在页头 `actions` 上且旧类名不许回来**。
- `test-runner`「导航算 sticky 高度偏移」：原来盯死 `navH = 56`，现在要求**实测导航高度**（`getBoundingClientRect().height`）且不许写死。

unit 108 套件 / **10276 项**。

**v0.91.1 的行为变化（索引 / 自动化 / 辅助 三组补上顶部渐变窄条）**：

用户实测：「索引 + 自动化 + 辅助 里面的内容，缺失了顶部渐变窄条」。点过去确实少一条带子，像换了个软件。

**根因**：v0.89.0 观感复兴只升级了**一套**页头。集合页（`CollectionPage`）走 `PageShell` 的 `.pg-head`（72px 渐变带），而另外 15 个页走 `.page-head`（44px、无底色、无下边线），两套从此不共用规则。资产组全是集合页所以有，另外三组全没有。

**改法**：`.page-head` 补齐同一组视觉数值 —— `min-height: var(--pg-strip-h)`(72px)、同一条 `linear-gradient(90deg, var(--primary-soft) 0%, transparent 62%)`、同一条 `border-bottom: 1px solid var(--primary-line-soft)`、同样 12px 横向内边距、上两角圆角。**只改 CSS 一处，15 个页全生效**（它们本来就都挂着 `.page-head`，连手写的那些也是）。

`align-items` 从 `flex-start` 改成 `center`：老注释担心「描述折行把标题往下推」，那是 44px 时代的病；现在是固定 72px 的带子，标题+描述作为一整块居中，折行时位移最多 8px，不会再顶破页头。

**测试**：`test-skin` 161 → **165 项**，新增四条把两套页头钉在同一个口径上：普通页也按 `--pg-strip-h` 定高、同一条渐变、同一条下边线、**不许再写回 `--pg-head-h`**（写回去就是又差 28px）。unit 108 套件 / **10262 项**。

**v0.91.0 的行为变化（左侧导航改版 + 集合页筛选收进右栏）**：

一次界面改版，两个地方动结构。**视觉参照是 B 站增强扩展 BewlyCat 的「dock + 收藏夹面板」（MIT）**，但只借布局思路与数值，代码一行没抄（人家是 Vue，我们是 React）。

**一、左侧导航改版**

| 位置 | 以前 | 现在 |
|---|---|---|
| 顶部 | `.brand`：LOGO + 测试工作台 + 「本地 · 加密存储」 | **品牌块**：LOGO（高 56px，与三行文字等高）+ **工作台 / 本地存储 / v版本号** |
| 分组 | 4 个分组标题竖排，15 个入口要滚 | **一排分段标签**（资产/索引/自动化/辅助），点一下换一组，只显示当前组 |
| 底部 | 只有 设置 / 锁定 | 多一块**当前环境**：标题行（含环境标签）+ 环境下拉 + 根地址（点文字即复制） |

- 分组标签**只存组件内存**，不落设置库（和顶部条的折叠状态同一口径）。
- **页头那组环境控件整组删除**（`App.tsx` 里 `<EnvSwitcher />` 下线），只留侧栏这一处 —— 两处真源必然打架。切换环境仍走 `settings.currentSiteId`，持久化行为没变。
- 环境块的三条用户批注（都改了）：① 连通性测试与复制按钮**全部去掉**，复制靠点地址文字（这能力本来就有）；② **环境标签挪到标题行右端**（原来跟在地址后面，地址一长折行，标签被挤到第二行最右，孤零零一颗）；③ **地址显示去掉 `https://`**（侧栏只有 200 上下，这 8 个字符没信息量），复制出去的仍是完整地址。

**二、集合页：筛选收进右栏**

- 右栏一列：**详情在上（flex:1）→ 筛选在下（默认折叠）**。折叠时只有一行「筛选 · N 项生效 · 按当前 N 条统计（列表有载入上限，不是全库）」。
- 筛选维度：集合自己的筛选字段（站点/接口=环境，测试执行=类型）+ 结果 + 环境 + 收藏 + 标签；**计数为 0 也渲染**（「异常 0」本身是信息），只是压淡。
- 顶部那一排 chip（全部/全部环境/接口测试/UI 测试/压测/标签）**删除**，工具行只剩搜索 + 排序；左侧 176px 的标签小卡**删除**，能力并入右栏筛选卡。
- 右栏 340px（原详情 420）。砍列阈值重算为 `NARROW_SPLIT_W = 1360`（砍更新时间）、`WIDE_SPLIT_W = 1640`（砍关联接口 + 执行时间），两个数是按实测列宽反推的，断言要求「340 ↔ 1360/1640」三者联动，不许各写一个魔数。

**三、踩到的坑（值得记）**

非分栏集合（网站管理、接口记录这些，详情还在抽屉里）一开始也给了右栏，结果**右栏只有筛选卡一张，白占 340px**：实测 1264 窗口下左列只剩 611px，而表格按 760px 排 —— **表格从筛选卡底下穿过去**，被盖住的那几列既看不见也点不到（截图可见）。

现在非分栏页改成「表格上方一条通栏折叠条」，折叠时只占一行高，展开才往下长。**别把这条改回去**：右栏的前提是「那里本来就有常驻详情」，没有详情就别开一列。

**四、测试**：`test-exec-panel` 110 → **127 项**。三条旧断言按新结构**改写得更严**（不是放宽）：

- 当前行高亮：从「前缀匹配」升级成「完整三元表达式 + 类名与 CSS 两头对得上」
- 时间列：保留 `cell-time + nowrap + ranAt:152`，并新增「右栏 340 ↔ 阈值 1360/1640 成对」
- 布局契约：高度契约从详情卡挪到整根右栏（`.collection-rail` sticky + max-height），**并新增内层 `flex:1 1 auto`**（少了它详情正文的 `overflow:auto` 拿不到确定高度、滚的是整页）

`test-brand` 那条「尺寸放大到 36px」按新规格改严：**宽 56px + `align-self: stretch` 等高 + 不许写死 height**（写死就回到「图标与文字块不等高」）。新增 16 条覆盖右栏顺序、筛选默认折叠、0 计数渲染、口径文案、chip 与左栅卡已删、环境块结构、页头环境组已删、分组标签只渲染当前组、`detail-in` 动画仍在、连通性/复制按钮不许回来。

unit 108 套件 / **10258 项**。`app.js` **2,158,936**（预算余 95,502）。

**v0.90.0 的行为变化（提示统一到右下角 TipBar；停留时长 / 倒计时条做成设置；全站只剩一个提示出口）**：

用户的原话：「我记得这个绿条倒计时，之前几版已经把它单独抽离成一个组件并可让全局 toast 都调用……把全局的 toast 都做到右下角，并且把绿条倒计时做成一个设置项」。两个选择题里他拍板：**全量统一到 TipBar**、**设置拆成两项**。

**一、`toast()` 全部走 TipBar**

`src/msg.ts` 不再碰 antd `message`（顶部居中），改成 `showTip()` 的薄壳。**393 处调用（30 个文件）一行没改** —— 因为 `toast()` 是全站唯一出口。顺手删掉了 `bindMessage` / `holder` 死代码，`App` 里那个 `<AntApp message={{top:56}}>` 也一起去掉。

**关键取舍：用户设置是「上限」而不是固定值**。`toastDuration()` 按字数算 1.8~6 秒（`已保存` 这种 ≤14 字仍是 1.8 秒），设置里把时长调到 8 秒也**不拖长它们**；反过来长提示本来要 6 秒、用户设了 4 秒就按 4 秒收。理由：393 处多是「已保存 / 已复制」，统一成 8 秒会赖着不走，而 TipBar 只留 3 条，后来的会把前面的挤掉。

**二、两个设置项（`tipDurationSeconds` / `tipShowBar`）**

- 停留时长 3~20 秒、默认 8；显示倒计时条开关、默认开。
- 界面在「设置 → 外观 → 提示」；滑杆用**原生 range**（antd Slider 会 +30.7 KB）、400ms 防抖静默保存；顺手把「草稿 + 防抖 + flush」抽成 `useRangeDraft`，和「特效密度」共用一套。
- 四个地方都接上了才是真的：设置白名单 / 默认值 / `publicSettings` 归一 / mockApi（那边是手抄白名单，漏键 = 「预览里改了没反应」，踩坑 #100）。

**三、`showBar` 关掉 ≠ 自动消失关掉**

这条最容易踩：`durationMs = 0` 的老契约就是「不自动消失」。所以倒计时条只是**渲染层**的事 —— `TipBar` 决定画不画 `.tip-bar`，`tip.ts` 的 `schedule()` 照旧按 `durationMs` 定时。实测：开关关掉后 `.tip-bar` 节点 0 个、卡片带 `tip-card--nobar`、**2.4 秒后照样自己消失**。

**四、让开底部状态栏**

`.tip-stack` 原来 `bottom: 16px`，正好压在 26px 的 `.pg-status`（「本周新增 / 上次同步」）上。现在 `bottom: calc(26px + var(--sp-3) + var(--sp-2))` = **46px** —— 不是想当然的 26+8：`.pg-status` 并没贴着窗口底边，`.main` 还有 12px padding-bottom。实测卡片底边 759 / 状态栏顶边 766，间距 7px。

**五、堵掉最后一个第二出口**

专家交付时如实报了：`src/features/env/siteFields.tsx` 还有 2 处 antd **静态** `message.error/success`，仍会顶部居中。已改成 `toast()`，并加了一条守卫：**`src/` 里再出现 `message.xxx(` 或 `useMessage(` 就红**（只查静态 API，`message` 作 prop / 数据字段是合法的，不误伤）。

顺手补了 `test-detail-placeholder.cjs` 的桩表：`siteFields` 现在 import `src/msg.ts`，不登记的话那个套件会**静默 SKIP 掉 129 项**（它「缺桩就跳过」的护栏正是防这个的，但跳过本身不会报红）。

**六、测试**：`test-tip-bar` 105 → **131**、`test-skin` 149 → **161**。新增断言覆盖：`toast()` 必须走 `showTip`、`msg.ts` 不许 import antd、未指定时长时用偏好、`durationMs: 0` 仍不自动消失、`showBar: false` 时不渲染 `.tip-bar`、tip 栈底部 ≥34px、两个设置键四处接线齐全、**src 里只有一个提示出口**。unit 108 套件 / **10241 项**。

**七、体积**：`app.js` 2,158,933 —— 比改动前**少 3 KB**（去掉 antd 静态 message 的引用后，esbuild 摇掉了一块）。余 95,505。

**v0.89.4 的行为变化（「退出并安装」第三修：这次是等待器自己被安装包认成了「平台还在运行」）**：

用户第三次反馈：点「退出并安装」依旧弹「平台还在运行」。前两次修的是顺序（先退再装）与存活（等待器熬过父进程退出），这次是**身份**问题。

**根因（读 NSIS 模板才看清）**

安装包的判断**不是按进程名，是按路径**：

```nsis
nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase')}).Count -gt 0) { exit 0 } else { exit 1 }"`
```

见 `node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh` 的 `FIND_PROCESS`。

而 v0.89.1 的等待器是 `spawn(process.execPath, [waiterScript])` —— 打包后 `process.execPath` 就是 **`$INSTDIR\test-tool.exe`**。于是：主程序退了，等待器还在，**它自己的路径就命中那条件** → 安装包认为「程序还在运行」→ 弹框。

**四轮演进（都记下来，别再走回头路）**

| 方案 | 结果 |
|---|---|
| `shell.openPath` + 延时退出 | 安装器先起、进程还在 → 弹「平台还在运行」 |
| `powershell -Command Wait-Process` | spawn 失败只发 error，没监听 = 静默成功 → 「只退不装」 |
| 批处理 + `tasklist \| find` | tasklist 在 detached 隐藏控制台里卡死 → helper 活着但一步不走 |
| 自己的 Node（`execPath` + `ELECTRON_RUN_AS_NODE`） | 等到了、也拉起了，但**等待器自己就是 `$INSTDIR\test-tool.exe`** → 安装包仍判「在运行」 |
| **cmd 当载体 + 循环里用 PowerShell 查存活**（本版） | 真跑通过：父进程退出后活着、目标一死就拉起、且 **cmd/powershell 都在 System32，路径不命中** |

**顺带的实测结论**（同一个实验里量出来的）：直接 `spawn(cmd /c 批处理)` **活得过**父进程退出；直接 `spawn(powershell.exe)` 和 `start` / `Start-Process` 中转 **都会跟着父进程一起死**。所以载体只能是 cmd。

**实现**：`buildWaiterBatch()` 生成一份**纯 ASCII** 批处理（中文路径全部走环境变量，不落进文件）：

```
:wait
powershell -NoProfile -NonInteractive -Command "if (Get-Process -Id %TT_WAIT_PID% -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"
if errorlevel 1 ( ping -n 2 127.0.0.1 >nul & goto wait )
start "" "%TT_WAIT_TARGET%"
```

加了三道保险：轮询上限 240 次（约 5 分钟，超了写日志退出，不留僵尸）、启动握手（等待器先写一行日志，主进程等到它出现才退出，起不来就退回直接拉起安装包并带回原因）、`TT_WAIT_NOOP` **只给自动化测试用**（测试里真 `start` 一个假安装包会弹窗）。

**测试**：`test-updater` 60 项。新增/改写的守卫钉住这次的根因：**等待器不许用 `process.execPath`**（必须是 ComSpec/cmd）、不许出现 `tasklist`、批处理必须纯 ASCII、必须有轮询上限、`install()` 必须走等待器且四道安全闸一个不少。两段真跑仍在：机制本身、以及「父进程退出后等待器依然活着」。unit 108 套件 / **10179 项**。

> **注意**：这个修复只在**装好 0.89.4 之后**的下一次更新才生效 —— 你手上那版跑的还是旧代码。

**v0.89.3 的行为变化（详情切换动效调慢：0.18s → 0.45s，并修「减少动态效果」下等于没动效）**：

v0.89.2 上的动效用户反馈两轮「太快」——先是「肉眼没感觉到」，调到 0.32s 之后还是「再慢一点」。最终定在 **0.45s / 上移 10px**，曲线保持缓出（`cubic-bezier(.22,.61,.36,1)`）。

**为什么 0.18s 等于没有**：60Hz 上约 11 帧，再叠 4px 的位移，观感就是瞬间替换。0.45s 有近 27 帧，配合缓出曲线才是「被推上来」。位移同步放大到 10px —— 时间拉长而距离不变，会读成「淡入」而不是「推上来」。

**顺手修了一个隐藏问题**：原来 `prefers-reduced-motion: reduce` 下是 `animation: none`，也就是**这类用户无论调多慢都看不到任何动效**，和「没做」完全一样。现在改成挂 `detail-fade`（0.24s，只动透明度、不位移）——淡入不会引起前庭不适，但足够让人感觉到内容换了。

> 如果你在真机上仍然觉得「没有动效」，先看 Windows 设置 → 辅助功能 → 视觉效果 → **动画效果** 是不是关着的；关着时你看到的是那 0.24s 的纯淡入。

**测试**：`test-skin` 153 → **156 项**。新增的守卫把这次的结论钉死：入场时长**≥0.4s**、位移**≥8px**（谁调回「看不见」的速度就红）、减少动态效果时必须**保留淡入**而不是 `animation: none`。unit 108 套件 / **10179 项**。

**v0.89.2 的行为变化（三处观感收尾：分栏不再割裂、详情切换有过渡、折叠后字号统一）**：

用户实拍发现的三处，都在 v0.89.0 那轮改造的尾巴上。纯 CSS + 一个包裹 div，不碰逻辑。

**一、小屏分栏的「割裂感」**

根因是**两侧材料不一样**：左边列表在 `.pg-surface` 里（v0.89.0 起是圆角 12 + 淡边），右边 `.collection-detail` 还是老的「贴边 + 一条 `border-left` + 直角」。全屏时两边都宽看不出来，小屏分栏一眼就露。

改法：右栏补上 `border-radius: var(--radius-card)` + 整圈 `1px solid var(--line-card)`，并用 **`align-self: stretch` 跟左边等高**（外层 `.collection-body` 是 `align-items: flex-start`，不拉伸的话右栏只有内容那么高，上齐下悬空，还是两张不一样的卡）。

> 第一版我顺手加了 `margin-left` 想拉开距离，截图发现是**双倍留白**——`.collection-body` 本来就有 `gap: 12px`，撤掉了。这条也写成了断言。

**二、详情切换没有过渡**

React 复用同一棵子树，换记录时内容「啪」地整块换掉。现在详情外面包一层 `.collection-detail-body`，**`key={detail.id}`**（换记录才重挂载；同一条记录重渲染不重放动画），配 `detail-in` 关键帧：0.18s 淡入 + 上移 4px；`prefers-reduced-motion` 时取消。

实测（预览构建里读计算样式）：`animationName: detail-in`、`0.18s`、`getAnimations().length === 1`。

**三、折叠后字号不一致**

折叠态原来把标题缩到 `--fs-md`(15px)，而右边的「N 条」和描述还是 `--fs-sm`(12.5px)——两个字号挤一行，看起来像「标题样式没生效」。

改法：**折叠态不再单独缩小标题**，改为把**计数与描述一起收掉**（`.pg--folded .pg-count` / `.pg-desc { display: none }`）。折叠本来就是要让路，只剩一行标题反而干净。

**四、测试**：`test-skin` 142 → **153 项**（新增 11 条：折叠态不许缩字号且必须收起计数/描述、右栏必须圆角 + 整圈边 + 等高 + 不许双倍边距、`detail-in` 关键帧与 reduced-motion、详情必须按 id 作 key）。unit 108 套件 / **10176 项**。

**v0.89.1 的行为变化（再修「退出并安装」：这次是安装器压根没被拉起来）**：

用户实测：点「退出并安装」之后，**程序退了，但安装器没起来**。v0.88.1 修的是「安装器先到、进程还在」，这一版修的是反过来的那一头。

**一、两轮实测换出来的方案（这条最有价值，别删）**

| 方案 | 结果 |
|---|---|
| `shell.openPath` + 延时退出（v0.87.x） | 安装器先起、进程还在 → 安装包弹「平台还在运行」 |
| `spawn('powershell.exe', ['-Command','Wait-Process …'])`（v0.88.1） | **退出了但没装**：spawn 失败只发 `error` 事件，没监听就是「静默成功」 |
| 批处理 + `tasklist \| find` 轮询（本版中间态） | **helper 活着但卡死**：`tasklist` 在 detached 隐藏控制台里不返回，日志停在第一行 |
| **自己的 Node 进程当等待器 + 启动握手**（最终） | 真跑通过：父进程退出后仍活着，目标一死立刻拉起安装包 |

**实测结论（三种启动方式，看父进程退出后谁还活着）**：直接 `spawn(cmd /c …)` **活着**；`cmd /c start …` 和 `powershell Start-Process` **都死**。所以别绕外面的壳，直接 spawn 自己的可执行文件。

**二、最终实现**

- 等待器是一段写进下载目录的 JS（`wait-and-install.js`），用 **`process.execPath` + `ELECTRON_RUN_AS_NODE=1`** 跑——Electron 主进程里 `execPath` 就是 `test-tool.exe`，带上这个变量它就按 Node 跑脚本；
- 存活判断用 **`process.kill(pid, 0)`**（在 → 成功或 EPERM；不在 → ESRCH），**不用 `tasklist`**（就是它卡住的）；
- **启动握手**：等待器跑起来先写一行日志，主进程等这行日志出现（上限 1.2s）才认为成功——把「静默失败」变成可验证；
- **兜底**：握手失败就退回 `shell.openPath`（安装器自己会弹「程序还在运行」，点一下也能装），并把原因写进返回值，不再静默；
- 拉安装包时**清掉 `ELECTRON_RUN_AS_NODE`**，否则 exe 会被当成 node 跑；参数全走环境变量（路径可能有中文和空格）；
- 等待器最长等 120 秒，超时自己退出（不留僵尸）。

四道安全闸（下载目录内 / 文件名白名单 / 必须本次校验通过 / 装前重算 sha512）一个没动。

**三、测试：`test-updater` 47 → 60 项，其中 7 条是「真跑」**

不只是读源码：
1. 起一个睡着的 node 进程假装「我们自己」，让等待器等它 → **目标活着时不许启动安装器**、**目标一死立刻走到启动那一步**、**安装包不存在时留下明确日志**（不是静默）；
2. 让「替身父进程」起完等待器就立刻退出 → **父进程退出后等待器依然活着**（这条就是用户遇到的那个现象，之前那条断言是真的会红）。
3. 源码侧钉住：`process.kill`、`EPERM` 也算活着、没有 `tasklist`、清 `ELECTRON_RUN_AS_NODE`、握手与超时都在。

unit 108 套件 / **10164 项**。

**v0.89.0 的行为变化（界面观感改造：顶部窄条 / 侧栏选中态 / 卡片化，外加灰主题 soft 加深）**：

纯视觉，**不碰任何业务逻辑、不动表格密度、不动主题模型**。用户看完一份 HTML 原型后拍板，三处按原型的数值落地。

**一、顶部窄条（替代原来的「页头 44px 无底色 + 工具条 40px 白底」两层）**

- `.pg-head` 从「44px 无底色」变成 **72px 渐变条**：`linear-gradient(90deg, var(--primary-soft) 0%, transparent 62%)` + 浅主色下边线；标题 18px。
- **可折叠到 36px**：`.pg--folded` 下标题回落到字号令牌 `--fs-md`(15px)、工具行 `display:none`。折叠按钮 `.pg-fold` 在条右端，带 `aria-expanded` / `aria-controls`。
- **折叠状态只在组件内存**（`PageShell` 里一个 `useState(false)`，默认展开），不读 localStorage、不调 `window.api`。这是 v0.76.5 的教训：记住了反而让人找不到设置。
- `bar` 移进 `<header>`（这样渐变的圆角能裁住它），`.pg-bar` 变成条内 36px 工具行（透明底、无下边线）。**props 契约与页面数据流没动**，`.pg-body` 仍是唯一滚动区。
- `--pg-chrome-h` 207 → **191**（新条比旧两层净省 16px）。矮屏 `@media(max-height:800px)` 里删掉了对页头/工具行的压缩（新条本身已经更矮）。

**二、侧栏选中态**

`.nav-item.active` 原来只有「浅主色底 + 主色字 + 加粗」，现在多一条 **3px 主色竖条**贴在选中项**左边缘**：`::before` 绝对定位 `left: calc(-1 * var(--sp-2))`（侧栏内边距是 8px，负出去正好贴到边缘）、上下各内缩 6px、`border-radius: 0 3px 3px 0`。行高统一 **34 → 32px**（原来选中/未选中差 2px，切页会跳）。

**三、卡片化**

新增令牌 `--radius-card: 12px` / `--line-card: #eceef6` / `--shadow-card: 0 1px 3px rgba(24,28,40,.06)` / `--shadow-card-hover: 0 4px 14px rgba(24,28,40,.1)`。`.tool-card` 圆角 4→12、极淡边、轻阴影、悬停 `translateY(-1px)`（`prefers-reduced-motion` 时取消位移）。`.panel` / `.pg-surface` 同样拿到 12px 圆角与淡边，**但明确不加投影**——里面是 sticky 表头的表格，加阴影会晃眼。

> 内外边距、行高、字号**一格没动**。表格密度是这个工具的工作区，不拿空间换好看。

**四、灰主题的 soft 加深（用户要求，也是这次唯一改到主题模型的一处）**

顶部条是「`--primary-soft` 渐变到透明」，其它四套的 soft 都带色相，铺上去像一层淡色光；灰主题的 soft 是纯中性浅灰，和白底只差 1.14:1、又没有色相，于是渐变**看上去像没生效**（截图确认，不是错觉）。

`#eef0f4` → **`#e0e4ec`**：对白底 1.14 → **1.27**，渐变能看出来了，仍是中性灰不掺蓝。影响面是「浅一层」那几处用途（选中项底色、标签底色、顶部条），选中项文字对比度 8.51 → **7.62**，仍远超 4.5。

顺手钉了一条断言：**灰主题 soft 对白底必须 ≥1.25**，谁调回原值都会红，不用等用户再发现一次。

**五、测试**：`test-skin` 91 → **130 项**（新增 3px 竖条全要素、卡片三件套、表格容器禁止投影、72/36 两档、渐变与下边线写法、PageShell 只用内存态、灰主题 soft 下限）。`test-exec-panel` 那条只钉 `207px` 的断言**改严**成「`--pg-chrome-h` 必须等于 `207 - 88 + --pg-strip-h`」——页头再改就红，不是放宽。unit 108 套件 / **10151 项**。

**六、两处偏离原型，得知道**

1. **折叠后的标题是 15px 不是 14px**：全站字号令牌已把 14~16 合并成 `--fs-md: 15px`，为一个数值破这条规矩不划算。
2. **`desc` 从「标题下方第二行」改成与标题同一行**：72px 里塞两行文字会被裁。原型没给这段详图，这是为装下真实工具条做的取舍。

**v0.88.1 的行为变化（两处：安装顺序反了、滑杆拖一格存一次）**：

两个都是用户实测发现的，都是「顺序/节奏」类问题，不是功能缺失。

**一、「退出并安装」被自己弹的「平台还在运行」拦下**

现象：检查更新 → 下载 → 立即安装 → 点「退出并安装」→ 安装包自己弹「平台还在运行，请先退出」。而手动双击安装包时那条提示是正常的、点一下就结束进程继续装。

根因是**顺序反了**：`install()` 原来是 `shell.openPath(安装包)` → 立刻拉起安装器 → 隔 600ms 才 `app.quit()`。NSIS 一启动就找同名进程，找到就拦。

改法：**我们先死透，安装器再起**。这件事没法在本进程里做（我们要退出），所以交给一个脱离的等待进程：

- 新增 `buildWaitAndLaunchCommand(pid, target)`（**纯函数，可单测**）：生成一条 PowerShell 内联命令 `Wait-Process -Id <pid> -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 600; Start-Process -FilePath '<安装包>'`；
- 用 `detached + windowsHide + stdio:ignore` 拉起它再 `unref()`，随后 IPC 层置 `app.isQuitting = true` 并 `app.quit()`（延时从 600ms 缩到 150ms，只为了先把回执送回渲染进程）；
- 路径按 PowerShell 单引号规矩转义（`'` → `''`）。**不用 .ps1 文件**：那会撞执行策略（Restricted 下 .ps1 一律不许跑），`-Command` 内联不受脚本策略管；
- 兜底：等待进程起不来（极少见，比如安全软件摘了 PowerShell）就退回原来的 `shell.openPath`——安装器会自己弹提示，用户点一下也能装，总比「点了没反应」强。返回值带 `deferred` 标记，日志能区分两条路径。

四道安全闸（路径在下载目录内 / 文件名白名单 / 必须本次校验通过的那个文件 / 装前重新算 sha512）一个没动。

**二、密度滑杆：拖一下弹十几个「已保存」**

原来 `onChange` 直接接 `saveSettings`：拖动时每格都落库、每格都弹一条「已保存」，用户截图里那一列四个 toast 就是这么来的。

改成「草稿 + 防抖 + 静默」：拖动只改本地草稿（界面立刻跟手），**停手 400ms 才落库**，并且第二个参数 `silent=true`（不弹 toast——滑杆这种连续输入没有「保存成功」需要确认）；**松手 / 失焦立即 flush**，最后那个值不会丢。

踩到一个 React 细节值得记：`saveSettings` 是父组件每次渲染新建的函数，直接挂进 `useEffect` 依赖的话，父组件一重渲染就把防抖定时器重置一次，拖起来永远存不下去。所以用 ref 接住它，副作用只依赖草稿值。

**三、顺手删掉两句说明**

用户要求「文案只保留特效阈值」。删了「主题色只改主色（按钮、选中态、链接）…」，连同后面那句「背景特效默认关闭，三种都是半透明粒子，不挡点击；系统开了减少动态效果时只显示静态一帧」一起删——后者的信息（`prefers-reduced-motion` 只画静态一帧）代码没动，只是界面上不再说明。

**四、测试**：`test-updater` 34 → **47 项**（新增 13 条钉「先退出再装」：命令里必须有 `Wait-Process` 且盯的是我们的 pid、顺序不能反、路径单引号转义、脏 pid 不产出 NaN、`install()` 必须走 `launchWhenExited` 且兜底仍在、四道闸一个没少、IPC 退出延时 150ms）；`test-weather-fx` 115 → **120 项**（钉「滑杆那段的 onChange 里不许出现 `saveSettings`」「必须有 400ms 防抖」「必须静默」「必须有 flush」「主题色那句不许回来」）。unit 108 套件 / **10111 项**。

**v0.88.0 的行为变化（背景特效换了形状 + 密度可调；顺手躲开一个 30 KB 的依赖）**：

用户的原话是「雪花我想要飘这种形状的浅白色的雪、樱花花瓣如图」，随后又加了「密度滑杆 + 过阈值红字警告」。三件都在 `WeatherLayer` / `SkinCard` 这两处，**下雨一行没动**。

**一、雪花：从白圆点变成六角带分叉**

以前是 `ctx.arc()` 画的一个白圆 + 灰蓝描边。现在形状抽到 **`shared/weatherShapes.js`**（纯函数，只调 ctx 的同名方法）：

- 六条臂 + 每臂两级分叉（`SNOW_FORK_LEVELS = [0.55, 0.82]`，外圈分叉更短），一条路径画完；
- 画两遍：先宽而淡的冷蓝「晕」，再压细的主描边 —— 浅底上轮廓清楚，深色底上不发脏；
- **颜色改成浅蓝白 `#d6e8fa`**（用户定的口径：放弃纯白，深色主题也能用）。纯白压在 `--bg #f4f5fa` 上几乎看不见，之前全靠描边撑着；
- 颜色走 CSS 变量 `--wx-flake` / `--wx-flake-edge`：**将来出深色主题只覆盖这两个值**，组件一行不用改。

**顺手改了一个尺寸问题**：雪粒子原来半径只有 1.1~3.0px，这个尺寸**画不出分叉**（画了也是一团糊）。现在 1.8~6.0，并且按半径分档：小于 `SNOW_DETAIL_MIN_R (3.2)` 画简笔六角、大的才画分叉。近处有形状、远处还是细密小点 —— 这本来就是真雪的层次。

**二、樱花：从「两个椭圆拼的叶片」变成单瓣曲线**

椭圆的毛病是对称、圆头、没缺口，像叶子不像花。现在是三段贝塞尔：一头尖、根部一个缺口、中间一条浅色脉。颜色仍然由主题主色派生（五套主题各自出不同粉/紫，这点不变）。

**三、密度滑杆（30%~200%，默认 100%）**

- 默认 100 = **与之前完全一致**，不动设置的人观感一字节不变；
- ≥150% 时文案变红字：「当前 165%（约 165 个粒子/帧）：偏高，低配机器或 4K 屏可能掉帧」——**只提醒、不禁用**。别人的机器比你快，没资格替人决定；
- 特效关着时滑杆整行压淡并禁用；
- 不做「记住这台机器卡过」：那会让同一份配置在换机后行为不一致，而且一次卡顿未必是特效的锅。

落地时补了三处「不做就拖了没反应」的地方：`ipc-settings.js` 的**设置白名单**加 `weatherFxDensity`、`main.js` 的默认值 100、`shared-helpers.js` 的归一化（脏值回落 100）。preview 的 `mockApi` 也加了 —— 那边是手抄白名单，漏一个键的表现是「拖了滑杆粒子数一点没变」（踩坑 #100 的老坑口）。

**四、躲开一个 30 KB 的依赖**

滑杆一开始用的是 antd `Slider`。实测它把 **rc-slider 整套**拖进主包：`app.js` 2156 KB → 2187 KB（**+30.7 KB**，体积占用从 95.6% 跳到 97.0%），而全项目只有这一个滑杆。换成原生 `<input type="range">` + `accent-color: var(--primary)`（照样跟主题色走），**体积回到 2158 KB / 95.7%**。

> 这条值得记住：这个项目的体积预算只剩几万字节，**每引入一个 antd 组件都要先量一下**。探针就是 `npm run build:renderer` 那行输出的字节数。

**五、测试**：`test-weather-fx.cjs` 76 → **115 项**。新增的都是能真跑的断言 —— 用「假 canvas 上下文」数调用次数：雪花必须是 30 条线段（6×(1+2×2)）、花瓣必须是 3 段贝塞尔且**不再出现 ellipse**、小粒子只有 6 条臂；密度则钉住夹取（30/200）、取整、脏值回落 100、阈值 149/150/200 的分界、以及滑杆/落库/传递三处接线。unit 108 套件 / **10093 项**。

**v0.87.1 的行为变化（修一个卡死：取消下载之后按钮全部没反应）**：

用户实测（v0.86.0 里更新到 0.87.0 时踩到）：点「下载 v0.87.0」→ 取消下载 → 界面停在「下载中」，进度条不动，下载和「检查更新」都点不动；切到别的页再回来（组件重建、本地状态回到初始值）才恢复成「发现新版本」。

**根因（不在界面，在主进程）**：`cancel()` 走的是 `req.abort()`，而 **abort 不保证触发 `'error'`**。`downloadSegment` 只挂了 `res.on('end')` 和 `req.on('error')`，中断之后 `done()` 永远不被调用 → 那个 Promise 一直 pending → `Promise.all` 永不结算 → 主进程 `download()` 永不 resolve → 渲染进程的 `await` 一直挂着。界面不是「卡在某个 loading」，是**那一轮下载从来没有结束**。

**修了两层**：

1. **主进程（根因）**：抽 `wireAbortSettle(target, isCancelled, onAbort)` —— `req` 与 `res` 都接 `abort` / `aborted` / `close`；`close` 只在**确实取消过**时才算中断（正常下载完成也会触发 close）。顺带：取消/出错时 `destroy()` 写流，不然文件句柄留到进程退出才释放。
2. **界面（兜底）**：加轮次号 `downloadSeq`。进度回调、结果处理都先对号，晚到的进度和结果一律不认（否则「已取消」会被上一轮的 promise 改回「下载中/已完成」）；取消后再挂一个 **2.5 秒兜底复位**，到点还没结算就自己切回「发现新版本」并说明「可以直接重试，已下载部分会续传」。宁可让用户重试一次，也不让他对着点不动的按钮发呆。

**测试**：`test-updater.cjs` 22 → **34 项**，新增 12 条钉住这件事——`abort`/`aborted` 必须回调、未取消时 `close` 不算中断、helper 每次事件都回调（幂等交给调用方的 `settled`）、`downloadSegment` 里 req 与 res 两处都接线、以及取消路径必须带兜底复位与轮次号守卫。unit 108 套件 / **10054 项**。

**v0.87.0 的行为变化（阶段 4 元素定位建议 + 阶段 5 压测报告解读：两个都是「只加注脚、不改判定」）**：

`docs/AI接入规划.md` 的 4 和 5 一起发。两个功能共同的克制：**AI 只在旁边写字，不改任何既有结论**——定位建议要过实时校验才允许采纳，报告解读只往聚类卡里加注脚。

**一、阶段 4：元素定位建议（`ai:suggestLocators`）**

入口在**页面元素编辑器**工具栏（跟「按顺序校验 / 快速识别」同一排），`canCall` 为假时整块不渲染。用户粘一段从 DevTools 抠下来的 HTML → 主进程走 **`forPaste`**（这个出口强制脱敏、没有「可外发」档，正合适：一段从页面上抠下来的 HTML 不知道属于哪条记录）→ 回 2~3 个 `{mode:'css'|'xpath', selector, reason}`。

**校验是这阶段的重点，而且没给平台新增任何能力**：候选拿现有 `sniff:start` / `sniff:highlight` 真跑一遍，读它本来就在回的 `{found, total, visible, inIframe, reason}`。会话复用（第一个候选起浏览器，其余只重框），第一个起不来就不再硬试，剩下的一次浏览器都不起、直接逐个标红。

**唯一允许采纳的口径**写在 `verdictOf` 里，只有一个出口：`found === 1 && visible && !inIframe && 不是 shadow-dom`。其余全部显式写「不能用 + 为什么」（命中 3 个会说明点下去会落到第一个上），**不是灰掉不解释**——规划原话就是「校验失败的候选必须在视觉上明确『不能用』」。没有页面地址时不编一个，直接全标不可用。

提示词里写死：不许编造片段里没出现的属性；动态 class（`.css-1x2y3z` / `.item-20241120` / `.btn--a8f3c`）与自动生成 id（`el-id-1234` / `react-select-3-input` / `:r1:`）不许当主定位；不许给 getBy 语法（平台存不下）；**确实给不出就回空数组并说明原因**——凑出来的定位值在界面上和真的一样，用户采纳后要排查半天，比空数组危险得多。

脱敏顺序有个细节：**先 `forPaste` 再截断**（截断在前会把一段密钥切一半，剩下半截不再匹配任何规则）。`pageUrl` 也一起过 `forPaste`——地址里天然带主机名。

**二、阶段 5：压测报告解读（`ai:clusterNotes`）**

报告分析页的失败聚类卡里，每类下面多一行注脚：`大概率：…` + `先看：…`，带来源标记。**只加不改**：聚类算法、命中数、错误模式、样本一个字节都不动。

- **只发样本不发整份报告**：入参先过 `forDigest`，每类只挑 `['count','errorRate','samples']`，样本最多 5 条、每条截 300 字。测试是拿真实 fetch 的 `body` 断言的：塞了 `fullReport` / `jtl.xml` / `tests` / `attachments` 这些大字段，断言**连字段名都没出现在请求体里**；同时反向断言样本确实发出去了（否则「没出现」可能只是压根没发，那是假绿）。
- 提示词明令**不许合并、不许重新归类**（「这几类其实是一回事」这类话禁止），不许改聚类结论，不许编造报告里没有的指标。
- 一次请求覆盖最多 8 类（超了取前 8 并给 warning，剩下那几类这一趟就是没注脚，界面上说明）。
- **关掉开关后报告页与现在一致**：这条做了结构性证据——真 Chromium 跑预览，对比「现在这版（AI 关）」与「把注脚 JSX 抠掉重建的基线」，节点数 271/271、innerHTML 逐字相同、全部元素几何盒相同。比的是 DOM 与几何，不是逐像素位图（页面里有实时时钟和天气动效，截图天然不可复现）。

**三、测试**：新增 2 个套件 —— `test-ai-locator`（240）、`test-ai-report-notes`（202）。unit 106 → **108 套件 / 10042 项**（12 项显式跳过）。IPC 通道 141 → **143**（`ai:clusterNotes` + `ai:suggestLocators`）。

**四、没做到 / 已知缺口（别当成已完成）**

1. **没跑真模型**：两个功能的所有回复都是桩。工具链能证明「管线、白名单、清洗、错误分层、只读、审计」对，**证明不了某个真模型不会把「连接超时」和「断言失败」混成一条**。规划里那两条人工验收（10 个真实页面元素记采纳率 / 一份真报告看注脚有没有串类）还没做。
2. **`sniff` 没真跑**：`found` / `total` 是照抄现有回包字段（那几个通道一个字节没改），但「浏览器真起得来」「命中数真是页面上的数」需要开安装版点一次。
3. **`redact.js` 对带连字符的短令牌认不出**：`sk-[A-Za-z0-9]{16,}` 会被 `sk-test-xxx-yyy` 这种连字符打断。这是既有模块的缺口，不是这两个功能引入的，但要单独修（阶段 4 的测试用了 JWT 形状的令牌，所以没暴露）。
4. 8 类上限：超过 8 类只发前 8，其余这一趟没有注脚（不是漏了）。

**v0.86.0 的行为变化（先把体积腾出来，再做阶段 3：断言建议）**：

v0.85.0 发完时 `dist/app.js` 已经顶到预算的 99.2%（只剩 18,761 字节），下一个功能一加就撞墙。所以这一版**先做体积，再做功能**：把明显不该待在主包里的 113 KB 搬出去，余量翻到 5.3%，然后才上「断言建议」。

**一、体积：搬走 113 KB，再顺手收回来 11.7 KB**

| 搬走了什么 | 省了多少 | 怎么搬的 |
|---|---|---|
| 品牌图标 | **−39,823** | `src/assets/brand.ts` 不再内联 base64，只导出 `'./brand.png'`；`build/brand.png` 成为唯一事实源，构建时拷进 `dist/` 与 `dist/preview/`。「换图要同时改两个文件」那个坑没了 |
| `marked` + `DOMPurify` | **−73,112** | 换成自研 `shared/markdown.js`（解析成树）+ `src/components/Markdown.tsx`（渲染成 React 元素）。**不再产生 HTML 字符串**，所以 DOMPurify 这一层整个消失，XSS 面跟着没了 |

自研解析器只做这三个页面真在用的语法（标题 / 列表含嵌套 / GFM 表格 / 围栏代码 / 行内代码 / 粗斜体 / 删除线 / 链接 / 引用 / 分隔线）；**故意不支持的（脚注、任务列表、数学、内嵌 HTML、图片）一律原样当文字**——「看着像渲染成功其实丢了一段」比不支持更糟。链接只放行 `http/https/mailto`，`javascript:` 那类降级成纯文字。

**踩到并记住的一条**：data URI 内联在 JS 里，是要陪着每次解析的；图片就该是文件。

**二、阶段 3：断言建议**

入口在「接口记录详情 → 响应示例」下面（用户点完要**看着响应**核对候选，不是在页头）。`ai:suggestAssertions` 只收 `{collection, id}`，主进程自己读库 → 走 `forRecord` → 问模型 → 回候选。

- 候选五字段 `{kind, path, expect, reason, confidence}`，`kind` 只有五个（状态码 / 字段值 / 包含文本 / 响应头 / 响应耗时），**每一个都对应一个积木动作**；模型给不出、或给了不在白名单的，直接在清洗层丢掉并记账。
- **勾了才进积木**：默认一条都不勾；0 勾选时按钮就拦下，**不调任何接口、不写库**。
- 进积木**只走一个入口**：`assertionToBrick(candidate) → {actionId, params}`，界面不判 kind、不拼参数名（有两道对账：参数名与 `apiActions` 双向比对 + 「候选→积木→真生成器→Java/Python 代码」往返）。
- 视觉上必须分得清「这条是模型提的」：整块有来源标记（模型 / 时间 / 记录编号 / 「勾了才进积木」），每条候选行首还有一块虚线边的「模型」标位；置信度三档用图标 + 文字 + 圆点，不只调颜色。
- 取用端在积木面板：交接槽取走后**并到主体段最前面**（用户刚挑完，心里想的是「这些先测住」）。

**又一条体积教训（这版第二个）**：界面本来只 `import { assertionToBrick }`，但 `shared/aiPrompts.js` 是 CJS，**esbuild 摇不了树**——实测光这一条 import 就把三套提示词全文 19,231 字节拖进 `app.js`。所以把映射与归一拆到 `shared/assertionBricks.js`（零依赖），提示词留在 `aiPrompts`，主进程照旧 require 后者。同一个界面从 +23.4 KB 降到 **+11.7 KB**。

**三、顺手修的三处（都是「护栏不该为了变绿而被放宽」）**

1. `md-table` 一度被加进 `test-table-hover` 的白名单，但 `styles.css` 里那个类**一条规则都没有**——行悬停是真丢了。没顺着放宽，而是补了 `.md-table tbody tr:hover`，并加一条断言「进了白名单就得真有规则」。
2. `test-api-bricks` / `test-ui-bricks` 的加载器原来对任何未登记的裸包一律抛错，而 `src/utils.ts` 用了 `dayjs`——于是每个用了时间格式化的组件都要在桩表里各补一行。改成「裸包真 require，本地模块仍严格」，找不到才报。
3. `test-ai-explain.cjs` 里那条「通道总数必须 = 140」改成「至少 140」：通道数是 `test-ipc-unique` 的事实源，不该每加一条通道就去改另一个套件。

**四、测试**：新增 3 个套件 —— `test-md-render`（147）、`test-ai-assert`（239）、`test-ai-assert-ui`（104）。unit 103 → **106 套件 / 9600 项**（12 项显式跳过）。IPC 通道 140 → **141**（`+ai:suggestAssertions`）。

**五、没做的**：`marked` / `dompurify` 的依赖还在 `package.json` 里（跑稳一版再 `npm uninstall`）；相对路径链接（`./doc.md`）现在渲染成纯文字；阶段 4（元素定位建议）与阶段 5（压测报告解读）未开始。

**v0.85.0 的行为变化（外发统一出口 + 生成代码体检 + 失败原因解释：第一次真的往外发东西，但只发脱敏后的）**：

这一版做的是 `docs/AI接入规划.md` 的**阶段 0 / 1 / 2**。用户定的是「先安全底座，再体检，再第一个真功能」，并且「这版做完没问题就发版」。三条贯穿全版的原则：**能少发就少发**、**只提示不改**、**失败了也要让人看到东西**。

**一、外发统一出口（阶段 0，纯重构 + 堵两个真洞）**

`shared/shareForModel.js` 三个出口，语义不同不许混用：`forRecord(collection, data)`（一条记录，先判策略再脱敏）、`forPaste(text)`（手动粘贴，**强制脱敏、没有「可外发」档**）、`forDigest(payload, fields)`（聚合摘要，**按字段白名单只挑该发的**，被拦时 `blocked:true` 且 `data:{}`）。

补的两个洞：

- **按名打码**（`redact.maskByName`）：16 个词，覆盖 `headers: [{name, value}]` 与普通对象键名两种形状。以前只认值的形状，字段名叫 `token`、值是 `abc123` 的直接漏出去；`isSecretName` 是**整词精确匹配**（`tokenCount` 不会被误打）。
- **路径脱敏**（`redact.maskPath`）：保留盘符（或 UNC 的 `\\server\share`）与最后两段，中间每段换 `…`；段数 ≤2 原样返回。
- `maskEverything` 一个字没动，所以现有 96 项脱敏断言照旧全绿——新能力是叠加的，不是替换。

`scripts/mcp-test-tool.cjs` 的 `prepareRecord` 改成适配层：正常路走 `forRecord`，`TT_MCP_FORCE_DEGRADE` 那条降级路**原样留着**（它就是用来模拟「模块真缺失」的，被新模块代劳就测不到了）。

**和规划的一处偏离，摆明说**：规划要求 MCP 输出「逐字节不变」，但按名打码一上，`Authorization` 就从 `Bearer ***` 变成 `***` —— 19 个快照用例比出 6 处差异，**全部集中在这一个字段，没有一处变宽松**。用户拍板保持现在的做法（洞必须堵），不为逐字节一致退回去。

证据：新增 `scripts/mcp-snapshot.cjs`（19 个用例、每个 case 独立子进程避免 host-N 编号串号、自己跟自己比 0 差异、还拿改坏的基线验过它不是假绿），改前 / 改后两份基线和差异清单都留在 `_scratch\`。

**二、生成代码体检（阶段 1，这阶段的重头其实不联网、不花钱）**

`shared/codeLint.js`：`lintCode(lang, code, ctx) → [{ruleId, severity, line, message, hint}]`。零 require、永远返回数组、单条规则自己炸了不拖垮整次体检、结果按 line 升序去重、同样输入同样输出。

**交付 8 条，主动下线 2 条**（规划写的是 10 条）。下线理由不是做不出来，是**做出来会误伤**：

| 下线 | 为什么 |
|---|---|
| `pom-frame-mix` | 「POM 模式下 page.locator 与帧内定位混用」纯文本判不准：切 iframe 本来就该从 `page.frameLocator` 进；真要判「该用页面对象却直接操作 page」得知道每个元素归哪个页面类 |
| `undefined-var` | 精确版等于重写 javac；廉价版（查残留占位符）会误伤两类**故意这么写**的产物——密钥占位符、用户本来就在测模板 |

规划原文写着「误报率超过 5% 的规则直接下线」，所以按规矩下线并记账，不是漏做。

接入点：`CodeBlock` 加两个可选 prop（`lint` / `lintCtx`），三档用**图标 + 文字 + 颜色 + 线型**四个维度区分；**标记画在不进选区的一列里，代码列一个字符都没加**（复制出去仍是原文）；底部一条常驻汇总（不是 toast），点「第 N 行」滚过去闪一下；`[]` 时整块不渲染。落了三个页面：**积木面板**（真正有 `steps` 的那条路，`step-count-mismatch` 靠它）、代码生成页、脚本生成页（体检对象是嵌进 jmx 的 JSR223 附加代码，行号映射回预览，找不到片段就跳过不乱标）。

顺手修的两个坑：`lintCtx` 传字面量对象会让 `useMemo` 每帧重算（改成按字段取依赖）；`test-detail-placeholder` 的桩表必须跟着新增依赖登记，否则整套 SKIP——那种「测试没了却没人发现」是最坏的一种。

证据：`test-code-lint.cjs` **154 项**（含**真实产物零误报**：调 `uiStepGen` 真生成 java / python / POM 两档再体检；两条真 bug 端到端 —— 少写 `#` 的 `frameLocator("2444")`、切进 iframe 后没有帧内操作）+ `test-code-lint-ui.cjs` **38 项**接线守卫。另外把 **39 个 UI 动作逐个生成再体检**：`step-count-mismatch` 0 误报，所以敢把 `ctx` 接到积木面板上。

**三、失败原因解释（阶段 2，第一个用户真会点的按钮）**

`ai:explain`（`electron/ipc/ipc-ai.js`）：入参只有 `{collection, id}`，**界面不传内容**，主进程自己读库 → 走 `forRecord` → 组装提示词 → 单次请求、带超时、不重试。密钥只在这一刻解出来用一次，不出现在任何返回结构里。

提示词单独放 `shared/aiPrompts.js`（纯模板、可单测、**自己一行脱敏都不做**——正因为这样，「prompt 原文里搜不到原值」才是一条打得住的断言）。写死三条禁令：不许结论式判定、不许复述代码、不许编造记录里没有的信息。

- **没配就整块消失**（不是灰按钮、不是 disabled）：`canCall(cfg)` 为假直接 `return null`，切记录重判一次，不做全局缓存。
- 输出三段（可能原因 / 下一步查什么 / 我不确定的地方）+ **来源标记**（模型名 · 时间 · 记录编号 · 「以人判断为准」），只读 + 复制，**不写库**。
- 错误分层，界面按 code 分「这是哪一类 + 先干嘛」：`not-configured` / `blocked` / `no-record` / `timeout` / `network` / `http-NNN` / `bad-response` / `parse-failed`，**不许都退化成「出错了」**。
- 审计只落「真发过请求」的那些（`{at, collection, id, model, ms, hits, ok, code}`，最多 20 条），**不落 prompt 正文、不落回复正文**。

`parse-failed` 改了两次才对，值得记一笔：解析器本来设计了「认不出三段就把原文兜进 unsure」，但 handler 一开始把 `sections` 清空、界面那条整形逻辑又把失败分支的 `sections` 丢了——两头一叠，用户白等一次请求什么也看不到。现在原文照显，并带一条黄底提示「这是原文，别当结论读」。

**一个现状要提前知道**：`expected` / `actual` 在现有集合里没有对应字段。`pickAssertion` 兼容三种写法，但大多数记录会显示「记录里没有写预期值」——模型只能靠正文猜。要让解释更准，得先让记录里存下这两个值，那是下一轮的事。

**四、测试**：新增 5 个套件 —— `test-share-for-model`（116）、`test-code-lint`（154）、`test-code-lint-ui`（38）、`test-ai-explain`（153）、`test-ai-explain-ui`（35）。unit 98 → **103 套件 / 9104 项**（9104 通过 + 12 项显式跳过，2026-12-12 本机实测 89.7s）。`test-ipc-unique` 的通道总数 139 → **140**（`+ai:explain`，有回执证明这个数是这条通道抬上去的，不是把断言放宽了）。

**五、没做的（别以为是漏了）**：阶段 1b（AI 意图审查 —— 规划里写着「Lint 稳了再做」）、阶段 3~6（断言建议 / 定位建议 / 压测解读 / curl 填表）、以及规划 §5 第 2 条的「同一输入不重复问」缓存。

**六、下版开头就得定的一件事**：`dist/app.js` 已经 **2,235,677 字节，占预算 2,254,438 的 99.2%**，只剩 18 KB。下一个功能要么先拆包、要么抬预算——`test-bundle` 的护栏会直接把它变成红灯，别等它炸。

**v0.84.0 的行为变化（「AI 接入」配置：默认关，不配就是纯本地，与 MCP 各管各的）**：

用户的约束是原话：「默认关闭，不配置就等同于现在的纯本地程序」，而且「这个配置应该与 MCP 也不冲突」。所以这一版只做「能填、能测通」，**一个 AI 功能都没接**——没有配置的时候，平台连一行网络请求都不发。

**一、长什么样**（设置页新增一节 `AI 接入（可选，默认关闭）`，在「开发环境」和「外观」之间）

启用开关 / 协议（OpenAI 兼容、Ollama 本机）/ 服务地址 / 模型名 / API Key / 测试连接。开关关着时顶部是一条绿色的「当前是纯本地模式：平台不发任何网络请求」，开着就变黄条。

`shared/aiConfig.js` 是唯一的取值与判断来源（零 require，前端直接打包）：`normalizeConfig`（认不出的协议回落 openai、地址去末尾斜杠、超时夹在 1–60 秒）、`checkBaseUrl`（只放行 http/https，带 `?` 查询串直接拒——那说明把路径和参数一起粘进来了）、`buildProbeUrl`（openai 探 `/models`、ollama 探 `/api/tags`，都是列清单的轻请求，**不用 chat 探活**：那要真花一次推理）、`describeState`（界面直接显示这句话，不另写一套判断）、`canCall`。

**二、密钥只进不出**

- 明文只在 `ai:save` 那一次进内存，落库的是 `electron/security.js` 的 `encrypt()`（safeStorage，绑当前 Windows 账户，和密码库同一套）；
- 读接口只回 `hasKey: true/false`，**连密文都不回**；测试统一断言 `JSON.stringify(config)` 里搜不到明文、也搜不到密文；
- 不进 settings（那份会被界面回显、会被导出），放 meta 的独立键 `aiConfig` / `aiKey`；`data:export` 只导出集合记录，不碰 meta；
- safeStorage 不可用时**宁可存不进去**并明说原因，不退回 base64 明文存储。

**三、联网只有一条路：用户点「测试连接」**

`ai:test` 单次、8 秒超时、不重试。关着 / 没地址 / 缺密钥时**就地拦下并回 `not-configured` / `no-key`，不发请求**——套件里是拿 `global.fetch` 的 spy 数调用次数断言的（关着时 0 次、齐全时正好 1 次），不是靠读代码。

**四、与 MCP 不冲突**

两条路并存：平台自己调模型走这里；Claude Code / DSH 这类客户端自带模型走 MCP，平台不持有它们的密钥。套件里有一条反向对照——`ipc-ai.js` 里不许出现任何 MCP 相关字样，也不许读写 settings。

**五、测试**：新增 `test-ai-config.cjs`（**73 项**：默认值/归一化/地址校验/探测地址/状态文案/密钥加密与只回 hasKey/safeStorage 不可用/地址校验在保存层拦截/fetch spy 的六种结果/与 MCP 的解耦断言）。unit 97 → **98 套件 / 8655 项**（8650 通过 + 5 显式跳过）。

**六、没做的**：真正的 AI 动作（分析结果、改代码、写用例）一个都没接——现在这块只是「接口和钥匙配好了，还没有人用它们」。要不要接、接哪几件，等用户定。


**v0.83.0 的行为变化（让 AI 接进来之前先把「能不能给、给多少」定下来：上线结论三态、外发策略、脱敏、只读 MCP）**：

用户问「怎么把 AI 接进来」，聊完定了分工：**AI 做四件事**（查数据 / 分析结果、定位并修代码 / 写新代码 / 补测试），**平台做底座**（把脏测试资产整理成干净事实、把证据固定下来），底线「不让 AI 碰生产、不把数据发出去」改成更准的一句：**能出这个网络，但只出脱敏后的东西**。这一版先把不依赖模型、能立刻落地的三块做了。

**一、上线结论三态：`result` 说「跑得怎么样」，`verdict` 说「所以能不能发」**

`shared/verdict.js`（零 require，前端直接打包）：`VERDICTS` = 可上线（绿）/ 有条件上线（橙）/ 不能上线（红），`verdictOf`（没写 / 写了不认的值都返回 `null`，不静默降级）、`validateVerdict`（选了后两种但「上线条件」是空的 → 拒）。

- `shared/collections.js` 的 `runs` 在 `result` 后面加 `verdict`（**不设 default**：没写就是「未判定」，不是「可上线」），在 `conclusion` 前面加 `conditions`；
- `src/components/RecordForm.tsx` 在保存那一层拦（照抄 `siteFormBlockers` 的形状），**不是写在说明里**：选「不能上线」不填遗留问题，点保存只弹一句「结论是『不能上线』，必须把遗留问题写进『上线条件』」，弹窗不关、记录不落库；
- `src/components/RecordDetail.tsx` 在「结论」那行上面插一颗带色 Tag（`hideInDetail`，不交给通用 select 渲染成灰 Tag）。

**二、外发策略 + 脱敏：默认打码，只打值不打结构**

`shared/sharePolicy.js`：`open`（可直接外发）/ `masked`（**默认**，脱敏后可外发）/ `never`（禁止外发）；认不出的值**一律回落 masked**，绝不因为写错一个字符串把记录变成可外发。四个敏感集合（站点 / SQL / 接口 / 执行记录）各加一个 `sharePolicy` 字段。

`shared/redact.js`：`maskEverything(collection, data)` 是主入口 —— 按 `collections.js` 里已有的 `secretPaths` 打码（复用那份声明，不另抄一份），再把 URL 的主机换成 `host-1`（协议/端口/路径/查询串保留，模型仍看得懂「查的是哪个接口」），最后过一遍手机号 / 邮箱 / 身份证 / Bearer·JWT / `sk-` / 长十六进制。**原对象不改**（深拷贝），打码幂等，`summarizeHits` 折成「已脱敏 7 处（密钥 3、令牌 1、手机号 1、邮箱 1、主机名 1）」。

**三、只读 MCP 服务：`scripts/mcp-test-tool.cjs`（手写 stdio JSON-RPC，零依赖）**

6 个工具：`search_records` / `get_record` / `list_records` / `get_element` / `get_jmx_detail` / `search_cases`。只读是靠**物理**保证的：每次调用把 `data.db` 拷到 `%TEMP%` 的临时文件、`finally` 里删掉，从不打开原库写；返回前强制过 `sharePolicy`（`never` 直接拒，其余走 `maskEverything` 并把命中折成 warning）。`shared/` 那两个模块缺失时降级成最保守的本地规则（key 名含 password/token/secret → `***`）+ 明确 warning，不会因为「脱敏模块没加载」把明文发出去。

用法与两份客户端配置写在 `docs/mcp-test-tool.md`。

**四、测试**：新增 4 个套件 —— `test-run-verdict`（53）、`test-share-policy`（56）、`test-redact`（96）、`test-mcp-server`（45，自带 spawn 客户端 + 沙箱库，含 `TT_MCP_FORCE_DEGRADE=1` 降级路径与「跑完 data.db 大小/mtime 不变」的只读断言）。unit 93 → **97 套件 / 8582 项**（8577 通过 + 5 显式跳过，110.2s）。

**五、没做的**（用户还没点头，别自作主张）：云端模型 API 接入、MCP 写工具、把 jmx 解析结果与用例索引落库（`get_jmx_detail` / `search_cases` 因此只有「查不到」这条成功路径）。


**v0.82.5 的行为变化（「退出 iframe 生成的代码看着不对」其实是流程错，两条警告补上；流程模板为什么手动新建字段少）**：

用户拿两条截图来问：①生成的代码里「退出 iframe」那两行只有注释，看着像坏了；②流程模板手动新建只能填名字/备注/标签，而从积木保存的那条字段一大串。

> 这一版跟 v0.82.4（每页底部缺 40px）**同一批发**：那次只改了代码没发版，两条一起进 v0.82.5。

**一、iframe：生成器是对的，错在流程里没人说**

拿用户保存的那 9 步原样喂 `shared/uiStepGen.js` 的 `generateSteps`：帧内步骤生成 `frame.locator(...)`、退出后回到 `page.locator(...)`、`import FrameLocator` 只在用过时加 —— **定位链是对的**。真因两条：

- **「切进」和「退出」之间一步都没有**：`FrameLocator frame = page.frameLocator("...")` 声明完立刻退出，`frame` 从头到尾没人用（Java 报「未使用的变量」），两步对生成结果零影响；
- **iframe 定位填的是元素 id「2444」**：生成 `page.frameLocator("2444")`，纯数字在 CSS 里不匹配任何元素，跑起来必然找不到 → 要写 `#2444`。

改法（`shared/uiStepGen.js` 帧那段）：`ctx.frameEnterStep` 记住「切进」是第几步，退帧时若 `frameEnterStep === ctx.stepNo`（中间没有步骤）就警告「生成的 FrameLocator 是死代码，这两步可以直接删掉」；进帧时若定位匹配 `^\d+$` 就警告「像是元素 id，CSS 选择器要写成 #xxx」。两条都过 `ctx.warned` 去重，**只警告不改生成结果**（用户可能就是要拼这几步）。

**二、流程模板手动新建字段少：是设计，但空壳得讲清楚**

`shared/collections.js` 的 `flows` 里 `kind / baseUrl / testName / pageId / pageName / steps / pomMode / pomClass / pomVar` 九个字段全是 `formHidden`，每个都写了 `formHiddenReason`（「由积木区自动写入，手改会把步骤和 POM 配置写乱」），所以新建弹窗只有名字/备注/标签 —— 这是刻意的，**不是字段漏了**。但手动建出来的记录没有 steps，载入时只会得到「这条流程里没有能用的步骤」，属于「能建出空壳还不明说」：

- `flows` 的「流程名」字段加 `hint`（走 RecordForm 既有的 `f.hint` 渲染）：「这里建的只是空壳：步骤、页面、POM 配置要回『代码生成 → 积木』拼好步骤再点『保存为流程模板』」；
- 积木区「载入流程」下拉（`src/components/ui-bricks/BricksPanel.tsx` 的 `flowOptions`）对 `parseFlowSteps(d.steps).length === 0` 的记录标「· 空（无步骤）」，有步骤的仍显示页面名。

**三、测试**：`test-ui-bricks` **223 → 229 项**（+4 条 iframe 警告断言含两条负向对照、+2 条下拉标签断言含一条负向对照）；unit 93 套件 / **8327 项**（8322 通过 + 5 显式跳过，103.4s）。


**v0.82.4 的行为变化（每页底部缺了 40px：脚本生成的「生成预览」被切一半，全平台 17 个页面同病）**：

用户截图指出脚本生成页的「生成预览」按钮被切掉半个。查下去发现不是那一个页面的问题：**17 个页面的底边都比可视区低 40px**，只是有的页面底部正好是空白所以没人发现。列表页的状态栏、代码生成的动作栏、弹窗 footer 都躺在那 40px 里。

**一、病根：`height: 100%` 不知道「环境条」也占地方（`src/styles.css` 的 `.main`）**

`.main` 是滚动容器（`overflow-y: auto`），里面有两个子元素：`.env-bar`（当前环境胶囊，34px 高）和页面本体。页面本体 17 个页面统一写 `height: 100%`，而**百分比是相对 `.main` 的内容盒**算的 —— 它不知道环境条已经吃掉了 34px + 上下间距，于是页面底边比可视区低 40px，`.main` 自己被撑出 40px 滚动。实测：`main.scrollHeight - clientHeight === 40`，且 17 个页面**全中**（1280×800）。

**二、改法：`main` 竖向 flex，页面本体吃剩余高度（一条规则覆盖 17 页）**

- `.main { display: flex; flex-direction: column }`；
- `.main > .env-bar { flex: 0 0 auto }` —— 环境条按自身高度，窗口再矮也不压扁（它是「地址打到哪台机器」的那条信息，宁可页面矮也不能变形）；
- `.main > div:not(.env-bar) { flex: 1 1 0%; min-height: 0 }` —— **basis 必须是 0**：写 `auto` 就是「按内容高」，40px 的缺口立刻回来；**min-height 必须是 0**：设置页 / 工具箱这种长内容页要靠 `.main` 自己滚，不能撑破容器（实测设置页仍 `scrollHeight - clientHeight = 2121`，可滚到底）。
- 为什么不一页一页改 `height`：17 个页面各写一遍等于把「要减去环境条」这条约定抄 17 份，以后新加页面漏抄一个，症状就回来一半。
- 实测（1280×800 / 1024×600 / 1440×720 / 640×900 四档）：17 页 `overflow === 0`，页面底边 = 视口高 − 12px 内边距。

**三、两条「滚动区提示」形态（用户要的同款配置）**

- **脚本生成动作栏 `.scriptgen-actions::before`**：上沿 14px 渐隐（透明 → `--bg-subtle`），提示「被这栏压住的还有内容」。纯装饰：`pointer-events: none`、不改任何尺寸。
- **弹窗正文 `.ant-modal-body`**：上下各一道滚动阴影 —— 两层与弹窗底色同色的渐变（`background-attachment: local`，盖住边缘）+ 两层 8px 淡径向阴影（`scroll`，钉在视口）。滚到顶时顶部阴影自动消失、滚到底时底部阴影自动消失，**不需要 JS**。颜色用 `var(--ant-color-bg-elevated, #fff)`，写死 `#fff` 会在自定义底色弹窗上露白边。
- 边界：弹窗 footer 本来就被 v0.82.1 的 `max-height: calc(100vh - 220px)` 保住了，这次只是加提示；别把那段限高撤了（`test-column-widths.cjs` 钉着）。

**四、回归防线（`scripts/test-column-widths.cjs` 第 10 节，10 项）**

按契约断言而不是按像素：main 是竖向 flex、内边距令牌没丢、环境条 `flex: 0 0 auto`、页面本体 `flex: 1 1 0%` + `min-height: 0`、动作栏渐隐存在且不挡点击、弹窗阴影四层 + `local,local,scroll,scroll` + 限高仍在。四类场景：冒烟（17 页可打开、0 console error）/ 正向（动作栏、分页器、状态栏全在视口内）/ 反向（长页面不能被压成裁切）/ 异常（640×900 与 1024×600 小窗口下按钮不越界）。


**v0.82.3 的行为变化（长文本不再把表格列挤歪：账号列表的备注、参数表格的说明列；顺带扫了全平台 17 个页面）**：

用户的原话是「备注这类长文本把后面的字段挤压到角落了」——两处病根完全不同，一类是**布局算法**问题，不是文案问题。

**一、账号表格：`table-layout: fixed` 之前，`overflow: hidden` 是白写的（`src/components/AccountsEditor.tsx`）**

`<table className="jmx-table accounts-table">` 是自动布局：单元格宽度由内容决定，`.ellipsis` 上那句 `overflow:hidden; text-overflow:ellipsis` 只负责**画**省略号，挡不住浏览器把列撑宽。备注一长，四列总宽 617px 直接超出 434px 的抽屉内容区，右边两列（备注 / 默认）被挤到看不见。
- 改：`.accounts-table { table-layout: fixed }` + `<colgroup>` 四列**固定像素**（174 / 44 / 168 / 48 = 434）。
- **不要用百分比**：fixed 布局下百分比按内容盒算，而单元格还有 `padding: var(--sp-2)`，各列百分比之和 100% 必然溢出 —— 第一版就是这么写的，实测表头「备注 / 标签」压到了「默认」上。
- 预览实测：表 434 = 容器 434，表头 `scrollWidth === clientWidth`。

**二、参数表格：grid 的 `max-content` 轨道不会收缩（`src/styles.css` 的 `.param-grid`）**

列模板原来是 `minmax(120px, 30%) max-content max-content minmax(0, 1fr)`。位置/类型的 `max-content` 在空间不够时**仍按内容要宽度**，而说明列是 `minmax(0, 1fr)`，fr 轨道会被先压到 0 —— 实测面板 280px 时四列 96/56/126/**17**，说明只剩 17px。
- 改：`minmax(64px, 1.2fr) minmax(44px, 80px) minmax(44px, 120px) minmax(110px, 2.4fr)`。原则一句话：**该能读的列给硬下限（说明 110px），吃内容的列给硬上限（位置 80 / 类型 120），其余按 fr 分**。四个下限合计 262px，面板再窄也压不死说明列。
- 位置/类型格改用 `nth-child(2)/(3)` 单独 nowrap + ellipsis（两处和说明列共用 `.json-table-value` 类，靠类名区分不开）；同时补 `title`，省略了也能悬停看全。
- 实测 280/320/360/500 四个宽度：说明列恒 ≥110px，行宽 === 容器宽（0 溢出）。

**三、长英文串会顶破表格（`.jmx-table td` / `.tpl-table td` 加 `overflow-wrap: anywhere`）**

扫全平台时发现的第二类：中文有字间断行点，所以中文长文本一直正常；**URL / 选择器 / 文件路径这种长英文串默认不断行**，一条就能把表撑宽 —— 脚本生成页的模板抽屉（`.tpl-table`）实测 705px 被撑到 1195px。
`overflow-wrap: anywhere` 只在「这格真放不下」时才断，正常内容一个像素都不动。

**四、扫描方法（可复用）**

预览里逐页把每个 `<td>` 的纯文本（跳过 input/select 所在格，那些会自己缩）替换成一条长 URL，量「表宽 vs 父容器宽」，超出即命中；覆盖 17 个页面 + 各页编辑弹窗 + 脚本生成模板抽屉。修完全部 0 命中。
两个坑：①`document.querySelectorAll('table')` 在切页后拿到的是**新页面的表**，脚本里必须每次重新取；②antd 的 `<Table>` 也渲染成真 `<table>`，所以同一套探针能覆盖。

**测试**：unit 93 套件 / 8311 项全绿（`test-account-tags` 59→63、`test-metrics` 39→39 换成新列模板断言 + 新增 `overflow-wrap` 断言，`test-accounts` 同步）。



这版没有新页面。修的是一个 v0.81.0 就躺在那里的**死分支**，外加给它补了一个入口 —— 因为光修解析等于「能读但没法用」。

**一、`parseEnvVars` 的 KEY=VALUE 文本分支从来走不到（`src/features/env/siteFields.tsx`）**

病：`let list = raw` 直接等于原始字符串，后面只处理了「以 `[` / `{` 开头 → `JSON.parse`」，
`if (list == null)` 想兜「不是 JSON 的老格式」—— 但 `list` 永远不会变成 `null`，
于是**纯文本记录在界面上显示成 0 行**：详情页「—」、列表变量数 0、编辑器空白。
文件头注释一直写着「存储形状兼容三种（含 `KEY=VALUE` 文本）」，实现和注释两个事实。

改：`list` 明确置 `undefined` 才落文本分支。界面上「读得出来」之后别名数据也跟着对上了。

**二、解析只留一份：`shared/envResolve.js` 的 `parseKeyValueText`**

生成器那边原本是 `JSON.parse` 失败就 `return []`，连文本分支都没有 ——
如果只修界面，会出现「界面显示 4 个变量、生成代码时替换成 0 个」这种更迷惑的状态。
所以规则抽成 `parseKeyValueText(text)` 放 shared，两边都调：界面 `parseEnvVars`、生成器 `parseEnvVariables`。
- 规则：一行一条，**第一个 `=`** 之前是名字、之后整段是值（值里再有 `=` 保留）；空行与 `#` 开头跳过；名字两端空白去掉。
- **不校验变量名合法性** —— 那是调用方的策略：界面允许任意名字（可以先写中文备注），生成器另有 `VAR_KEY_RE` 收口。
  放解析器里会把「界面能填、生成时消失」的不一致藏起来。测在两边各自钉死。

🔴 副作用（已写进测试）：纯文本记录**下一次保存会归一成 JSON**（形状统一），不再是原样回写文本。

**三、编辑器加「粘贴导入」（`EnvVarsEditor`）**

「添加变量」旁边加一个按钮，弹一个 textarea：贴 `token=abc` 这种一段进来，解析后**追加**到现有行。
- **重名跳过、不覆盖**：覆盖是静默改值，用户看不出哪条被动了；跳过至少有回执（「导入 2 个变量，跳过 1 个重名」）。
- 一段里一条都认不出来 → 红字提示，弹窗不关（让用户改，不是默默什么都不做）。
- **密钥标记带不进来**：文本形状没有这一位，导入后一律非密钥，界面上明说「密码类变量导入后自己勾」。

**四、测试**：unit 93 套件 / 8293 → **8313 项**（`test-env-resolve` 155 → 162、`test-detail-placeholder` 121 → 129），
5 项显式跳过不变。新增断言覆盖：`#` 注释 / 值里带 `=` / `=` 在行首 / `asString` 形状 / JSON 优先进结构化分支 /
生成器侧仍按 `VAR_KEY_RE` 过滤 / 坏 JSON 不炸 / 粘贴入口确实用 shared 那份解析器 / 重名跳过。

**五、实测（预览页真点）**：贴 `# 注释 / new_key=hello / new_key2=a=b` → 追加 3 行、`new_key2` 的值是 `a=b`、
导入的行密钥均未勾；再贴 `appKey=overwritten / brand_new=1` → 提示「导入 1 个变量，跳过 1 个重名」，
`appKey` 的旧值 `k_live_8823` 未被覆盖；贴一段没有等号的文字 → 红字提示且弹窗不关。0 console error。



六条都是用户报的「看着别扭、点着费劲」，没有一条会报错。四件事的共同点是**布局与留空语义**，
所以这版的重点不是功能，是把「一处约定管全局」这件事做对。

**一、弹窗正文限高，footer 常驻（`src/styles.css`）**

病：所有「新增 / 编辑」都走 antd Modal 默认布局，正文没有高度上限。站点编辑里账号、变量一多，
弹窗就跟着长高，长到超过窗口后**整页**开始滚，`取消 / 保存` 被推到内容最下面 —— 用户得先翻到底才点得到。

选的是方案 A：**一条全局规则** `.ant-modal-body { max-height: calc(100vh - 220px); overflow-y: auto; overscroll-behavior: contain }`。
- 为什么不逐个弹窗配 `styles.body`：全项目 20 多个弹窗同一套默认布局，逐个配等于把约定抄 20 份，漏抄一个症状就回来一半。
- 220 = 表头（含关闭按钮）+ footer + 弹窗上下边距，实测 200 出头，留余量。
- `overscroll-behavior: contain`：正文滚到尽头时别把滚动传给页面，否则手感像「弹窗在漂」。
- 边界：`footer={null}` 的弹窗只限高不影响；自带内层滚动的（代码块、IoIntroModal）外层兜底、不动内层。
- 实测（889 视口）：body `clientH 669 / scrollH 878`、`overflow auto`，footer 底 863 < 889 —— 按钮常驻可见。

**二、「可切换」列后移到「更新时间」之后、「操作」之前**

原来它夹在两个字段列（引用 / 更新时间）中间，读起来断句。做法是**让列自己声明**：
`EnvCol` 加 `tail?: boolean`，`envAsEnv` 标 `tail: true`，由 `CollectionPage` 插到 `showUpdatedCol` 之后、`key: 'op'` 之前 ——
不按 key 特判，下一个要后移的列顺手标一下就行。

🔴 宽度计算**必须继续用完整 `envCols`**：v0.81.3 才修过「只算一部分导致百分比总和 < 100%」，
这次拆出 `envColsMid / envColsTail` 时特意让 `totalWeight` / `allocateWidths` 仍吃 `envCols`。

**三、页头环境条的地址：点一下就复制**

用户的原话是「只复制环境，方便新增 / 编辑」—— 新增接口要拿根地址去拼，手动在 168px 的小胶囊里拖选很别扭。
- `api.copy(baseUrl, false)`，**不用 `navigator.clipboard`**：应用跑在 `file://` 下不是安全上下文，v0.76.1 静默失败过一次。
- 可点的那段加 `role="button"` + `tabIndex` + `aria-label="复制当前环境根地址 …"`，Enter / Space 也能触发。
- 交互反馈全交给 CSS（`.env-bar-base--copy`）：悬停淡底 + 下划线、`:focus-visible` 焦点环、生产黄底单独深一档。
  **别给它加 padding** —— 胶囊宽度按这段字本身排，加了点下去整条会跳。
- 不做进「网站管理」列表：列表里点行是**打开详情**，再挂一个「复制地址」就是两个点击意图抢同一块区域
  （想开详情却复制了地址，或者反过来）。页头胶囊本来就只有一个用途，把点击给它不会歧义。

**四、变量表保存时清掉没填名字的空行（`siteFields.tsx` + `RecordForm.tsx`）**

病：账号列表早有 `dropEmptyAccounts`，变量表一直没有 —— 点「添加变量」不填就保存，空行原样落库，
列表「变量」计数虚高、详情多一行空表格。

`dropEmptyEnvVars(raw)`：丢「变量名空」的行（只有空白也算空），**名字有值、值空的行保留**（那是先占位后填值），
全空返回 `''` 不落 `[]`，标了 secret 却没名字的也丢。挂在 `save()` 组装 payload 处，带 `!isSecretUnreadable` 守卫。
- 为什么在保存时清、不在输入时清：输入时清会把用户正在敲的那一行删掉。
- 兜底：解析不出行的老格式（纯文本 `a=1`）**原样返回**，不许顺手清空人家的变量表。

**五、接口「环境」格的提示不再盖表头（`listColumns.tsx`）**

原来 Tooltip 的锚点是 `<span>`（行内），只有文字那一小段能悬停，提示还朝上弹、贴着表头。
改：`CELL_ANCHOR_STYLE = { display: 'block', minWidth: 0 }`，四个分支的锚点统一成满宽块级，四个 Tooltip 加 `placement="bottomLeft"`。
实测：格宽 153 时锚点 125，横向扫整行都能出提示，提示 top 248 > 表头下沿 197。

**六、绑定环境下拉标出「非环境」**

取消站点环境后，接口表单的「绑定环境」下拉原来没有任何标记。现在 `buildLinkOptions` 用 shared 的 `siteIsEnv`
（**不自己写 `asEnv !== false`**）给非环境站点打 `nonEnv`，label 变 `非环境 · 名字 · 环境`，不拼空段、不过滤仍可选。
实测：把「支付网关-沙箱」取消环境后立刻重开接口表单，选项里就是 `非环境 · 支付网关-沙箱 · 其他`。

**七、测试**：unit 93 套件不变，8266 → **8293 项**。
`test-site-env-ui` 123 → **138**（弹窗限高 / 复制外观与可达性 / 可切换列 tail / 锚点与提示方向 / 宽度计算没被改成子集），
`test-detail-placeholder` 109 → **121**（`dropEmptyEnvVars` 行为 9 条 + 保存路径接线 3 条）。
**这些断言刻意都有反向对照**：比如注释里出现 `navigator.clipboard` 不算违规（用 `code()` 去注释再判），
但真的调用它就会红 —— 这类「文案里提反例」的假红 v0.82.0 已经踩过一次。

**v0.82.0 的行为变化（六页前端评审整改：标签被压成「支…」、三行灰字说同一件事、详情里「留空」不知道跟谁、输入法打不出字）**：

这一版没加功能，全是「看着别扭 / 读不出信息」的账。评审按六页（网站管理、接口记录、测试执行、代码生成、代码调试、设置）走了一遍，改的都是同类毛病：**同一句话说了两遍、信息被挤掉、留空的含义没讲清**。

**一、名称格里的标签不许再被压成「支…」（`src/components/CollectionPage.tsx` + `src/styles.css`）**

病：窄列里名称和标签抢宽度，标签被 flex 收缩成只剩一个字加省略号——一个「支…」标签既读不出内容，也不比直接省略强。

- 标签行内样式 `flex: 0 1 auto` → `0 0 auto`：标签保住完整宽度（各自最长 120px，超了自己省略），让名称去让位。
- 名称那一格（`.title-cell .t`）保留 `flex: 0 1 auto + min-width:0`，只有**两行名称格**（`.title-cell-block .t`）才 `flex: 1 1 0`：单行格子加 grow 会把标签一路推到右边缘，名称和标签之间拉出一道空档。
- 实测 1200px 宽下网站管理列表：名称 79px 省略，三个标签 38/36/38 全部完整。

**二、站点表单的根地址说明从三行灰字收成一行（`src/components/SiteBaseUrlField.tsx` + `src/features/env/siteBaseUrl.ts`）**

病：派生说明 + 常驻说明 + 警告各占一行，其中两行说的是同一件事。

- 拆出 `BASE_URL_EXCEPTION_HINT = '接口不在同一域名下才需手填。'`，`BASE_URL_HINT = '留空自动补域名；' + 例外`。
- 三态各说各的：地址还空着（`source === 'none'`）**不渲染说明行**（派生说明已经写着「填了地址，这里留空会自动补」）；自动推导时只留那条例外（上面那行已经写着「自动：https://…」）；手填时说明里带上回自动的路径。
- 警告与说明并成一行，分隔用空格不用「；」——`warn` 自己以「。」结尾，补分号会拼出「。；」。
- 派生说明瘦身：「自动：https://x.com」（把「留空就用它、改了会跟着变」交给常驻说明），「以你填的为准；清空回到自动（…）」。

**三、站点列表的两列表头挂上说明，根地址看得出「自动 vs 手填」（`src/features/env/listColumns.tsx`）**

- 「环境开关」改名「**可切换**」：原名里带「环境」两个字，紧挨着站点自己的「环境」列（测试/预发/生产），靠 tooltip 救不回扫表头那一秒的误读。
- 「可切换」「根地址」表头都挂 Tooltip（列 `title` 现在是 `React.ReactNode`）。
- 自动派生的根地址显示 `https://x.com 自动`（`.site-baseurl-auto`），悬停说清「留空 = 按地址域名自动补；填了就以手填为准」；`未填` 也带 tooltip 说为什么会没有。判定走 `siteBaseUrlSourceOf`，前端不自己拼 origin。

**四、接口记录详情：「绑定环境」留空时说出跟随谁（`src/components/RecordDetail.tsx`）**

- 原来只写「留空 = 跟随当前环境」，用户还得抬头看右上角切到哪套。现在走环境 store（`useEnv` / `currentSiteOf` / `toSiteEnv`）解析出名字：`跟随当前环境（资产管理系统-管理后台）`，没选环境时是「还没选环境」。
- 只对 `siteId` 这个字段生效：别的关联字段留空就是真没填，照旧用各自的 placeholder。空白串（只剩空格）也按「没填」处理，两条分支说同一句话。
- 单行省略 + `title` 看全文，长站点名不把整行撑开。

**五、账号详情：备注和标签并列显示（`src/components/AccountsEditor.tsx`）**

- 原来是 `note ? note : tags` 的三元——**两个都填时标签被整列吞掉**，用户以为没存上。现在同一行里备注占剩余宽度（单行省略、`title` 给全文），后面跟最多 2 个标签，多的折成「+N」。
- 「复制密码」按钮的 `aria-label` 读的是 `r.username / r.name`——`AccountRow` 根本没这两个字段，读屏永远念「复制「这个账号」的密码」。改成 `r.label || r.account`。

**六、代码调试编辑器：中文输入法能看见自己在打什么（`src/components/CodeEditor.tsx`）**

病：textarea 文字是 `color: transparent`，原生 IME 的组字串（拼音 + 下划线）跟着一起透明——敲拼音时屏幕上什么都不显示，只剩候选框在飘。

- 组字期间（`compositionstart` → `compositionend`）textarea 文字临时改实色、底色不透明，高亮层 `visibility: hidden`（不隐藏会和实色组字串重影），占位文案也不渲染；组字结束立刻还原。`caret-color` 全程不变。
- 已知边界仍写在文件头：没有深色主题可测；组字期间高亮层不在，敲完才看到彩色。

**七、「⋯」菜单文案再收一轮（`src/components/headerActionText.ts`）**

- 统一到 `MENU_DESC_MAX = 12` 字，并补了一条判断标准：**唯一必须留在菜单里的是「会不会动数据」**（导入 = 同 id 合并、导出 = 只读不改记录）；「不影响其它页面」这种从行为能推出来的话不写。

**八、测试**：unit 93 套件 / **8266 项**（8261 通过 + 5 项显式跳过，本机 145.2s）；`test-site-env-ui` 103 → 123、`test-detail-placeholder` 71 → 89、`test-column-widths` 28 → 36、`test-runner-editor` 48 → 57、`test-account-tags` 49 → 56。`npm run check` 0 错误 0 警告。`dist/app.js` 2.09 MB。

**九、踩的坑**

- **标签被压成「支…」这件事，只有把窗口缩到 1200px 才看得见**：1440px 下标签宽度富余，DOM 里量到的都是「正常」。窄屏量一次 DOM（`getBoundingClientRect` + 右边界是否超出 td）比截图肉眼判断可靠。
- **「留空 = 跟随」这类语义，光写「跟随当前环境」等于把查询工作甩给用户**：能解析出具体对象就解析出来，一个字都不多写，但把答案直接给到眼前。

**v0.81.3 的行为变化（站点自己声明「我是环境」；根地址从地址里派生；接口列表一眼看完；账号的「角色」并进标签；代码调试有语法色了；「⋯」菜单一句话）**：

这一版把三件事一起收了：站点「是不是环境」和「根地址要不要填两遍」、接口列表看不看得出重点、以及调试页没有语法色。**共同点：把「要用户记住的规矩」变成「界面自己说清楚」**——所以到处在做减法（减列、减字、减需要手填的框），只有代码调试是在加。

**一、站点「设为环境」开关（`src/components/CollectionPage.tsx` + `shared/envResolve.js`）**

病：以前「是不是环境」的判断散在右上角下拉里，用户在网站管理里看不出哪些站点真的进了那个下拉。

- 列表多一列「环境开关」，绿 Tag「环境」/ 灰链「设为环境」，点一下就切（`aria-pressed` 跟着变）。
- 判定只有一份：`siteIsEnv(site)`（`shared/envResolve.js`），`EnvSwitcher` 的候选就是 `sites.filter(siteIsEnv)`。
- **存量数据默认是环境**（`!== false`），否则升级后下拉会空掉；**新建的站点默认不是**（`asEnv: false` 显式写入），免得建个站点就污染下拉。
- 实测：5 个站点 → 点掉一个 → 下拉从 5 项变 4 项。

**二、根地址从「地址」派生（`shared/envResolve.js` 的 `siteBaseUrlOf` / `siteBaseUrlSourceOf` + `src/features/env/SiteBaseUrlField.tsx`）**

病：同一个域名要填两遍（地址 `https://x.com/admin`、根地址 `https://x.com`），填一半就生成出半截地址。

- 读取侧派生：`data.baseUrl` 为空 → 取 `originOf(data.url)`；手填了才用手填的。`siteBaseUrlSourceOf` 返回 `'manual' | 'auto' | 'none'`，详情里 `auto` 会挂一个灰 Tag「自动」。
- 表单里根地址框的 placeholder 就是派生的结果（「自动：https://demo.v0813.local（留空就用它，改了地址这里会跟着变）」），不填=跟随。
- 三条边界：①**只在读取侧派生，绝不写回 `data.baseUrl`**（写回就等于把「改了地址跟着变」改成一次性快照）；②地址是纯路径（`/admin`）没域名可派生 → 根地址转必填并拦保存；③**地址还空着不算填错**，不拦（`urlEmpty` 中间态）——这是「先建站点、地址稍后补」那条路，原来会把它堵死。
- 实测：新建站点只填名称 + `https://demo.v0813.local/app`，根地址留空 → 列表显示 `https://demo.v0813.local`，详情显示同值 + 「自动」。

**三、接口记录列表「一眼看完」（`src/components/CollectionPage.tsx` 的 `apiCellMeta`）**

病：接口列表只有「方法」和一段被打断的地址，看不出这条记录带几个参数、什么 body。

- 名称格改成两行：第一行 方法徽标（配色复用 `METHOD_OPTIONS`，跟详情/表单一致）+ 名称 + 标签；第二行灰字 `路径 · N 参数 · N 头 · body 类型`（`apiCellMeta` **现算**，不落冗余字段）。
- 列序：名称 / 环境 / 完整地址 / 用例 / 更新时间。**「方法」列删掉了**（徽标已经在名称格里），`shared/collections.js` 里 apis 的 `listFields` 现在是 `[]`。
- 列的 `ellipsis` 改成「只对没有第二行的集合开」：antd 的列级 ellipsis 会给 td 加 `white-space:nowrap`，两行格子会被压扁再切掉。
- 「是不是接口记录」按**字段声明**判断（`hasApiMethod = fields.some(f => f.key === 'method')`），不写死 `conf.key === 'apis'` —— v0.76 之后这个文件的规矩就是按能力判断。

**四、账号的「角色」并进「标签」（`src/components/AccountsEditor.tsx`）**

- 表头 5 列 → 4 列（用途/账号、密码、备注/标签、默认）；`accountTagsOf(row)` 把 `tags` 与老字段 `role` 合并去重（幂等，非数组当空），灰字摘要改成「标签：只读、管理员」。
- 老数据**你不点保存它就不动**，点保存时按合并结果落新字段（`SiteAccount.role` 已从类型里删掉）。
- 站点详情里的「角色：…」那行也去掉了。

**五、代码调试有语法色了（`src/components/CodeEditor.tsx`，新文件）**

病：调试页的编辑区是纯 textarea，跑 Groovy 的时候一片黑字，跟「代码体检」的代码块完全不像是同一个软件。

- 做法：透明 textarea 叠在高亮层上（`.ced-wrap` > `pre[aria-hidden]` + `textarea`），两边共用同一套 token CSS（复用 `code-block-code` 的配色），所以缩进、换行、滚动天然对齐。
- 细节：`wrap="off"` + `textbox` 横向滚动同步（实测 scrollTop 200/477/954 三层全等）；`padding-bottom: 1.7em` 让末尾空行也能点到；`::selection` 用半透明色（不透明会把透明字盖成色块）；`ResizeObserver` 跟尺寸；语言由 `editorLangFor(runnerKey, runnerLang)` 纯函数决定（Groovy/pytest+Python/Java，未知走内容识别）。
- 已知边界：中文 IME 组字过程看不见拼音（透明 textarea 通病）；没有深色主题可测。

**六、「⋯」菜单一句话（`src/components/headerActionText.ts` + `src/components/IoIntroModal.tsx`）**

- 菜单项说明只讲「做什么」，**一句话、最多 12 个字**（`MENU_DESC_MAX`，由测试直接断言，不靠人眼）。原来把「别名怎么跨环境复用」「档名带集合名和日期」「只认 json」全塞在下拉里，一个菜单宽到能当侧边栏。
- 那些细节搬到**点击之后**：导入 / 下载模板 / 导出现在先弹一屏「这次会发生什么」（`IoIntroModal`），确认才动作 —— 用户已经在动手了，这时候讲才用得上。
- 实测：网站管理的「⋯」四项就是「导入备份 / 下载模板 / 导出 / 刷新」各带一句短说明。

**七、测试**：unit 89 → **93 套件**，7962 → **8224 项**（8219 通过 + 5 项显式跳过，本机 163.5s）；新增 `test-site-env-flag.cjs` 37 项、`test-runner-editor.cjs` 48 项、`test-account-tags.cjs` 49 项、`test-site-env-ui.cjs` 103 项；`test-env-resolve.cjs` 137 → 155。env 档 5 套件 235/236（1 项跳过，34.4s），GUI 冒烟 45/45。`dist/app.js` 2.09 MB。

**八、踩的坑（都值得记）**

- **重构编辑区会顺手打掉别人的断言**：`test-groovy-templates` 原来守 `ref={textareaRef}`，换成 `<CodeEditor textareaRef={...}>` 后就红了。正确的修法不是改断言放行，而是**守整条链**：页面 `useRef` → 传给组件 → 组件里 `textareaRef.current = el`。三条都要有，少一条「插入模板能拿到光标」就不成立。
- **「不写死集合 key」这条守卫会被新功能撞到**：`test-module-field` 只认 `conf.key === 'apis'` 这个字面量，我加接口单元格时正好踩上。修完顺手把这条规矩加进 `test-site-env-ui`：方法列不许回来、集合 key 不许写死，判定前先剥注释（注释里常把反例原样写出来）。
- **派生值只能活在读取侧**：根地址一旦在保存时补进 `data.baseUrl`，「改了地址这里会跟着变」立刻变成谎话。
- **空值是中间态，不是错误**：表单校验前先问「这是还没填，还是填错了」，否则「先建后补」的路径会被拦死。



**v0.81.2 的行为变化（生产不再喊话、灰胶囊也包住整句、代码生成的 baseUrl 跟着切环境、空着的「绑定环境」写清含义）**：

四条都是用户看完 v0.81.1 的截图提的，一起改完。

**一、生产环境不喊话了（`src/features/env/EnvSwitcher.tsx`）**

v0.81.1 的黄胶囊里还跟着一句「生产环境 · 接口地址是真的，别乱复制」。用户的原话是「图1后面的警告文字去掉吧」——黄底加「生产」标签已经说完了，再挂一句等于每屏都在提醒。

- 删掉 `.env-bar-warn` 那个 `<span>` 和它的 CSS 规则；`styles.css` 里 `.env-bar--prod` 现在只剩三件事：胶囊垫色、标签文案变黄、下拉框边框变黄。
- 想留的提醒没丢：切到生产时仍会弹一次 toast「当前环境：xxx（生产，请求打真数据）」，删除、写回这类危险动作也各有自己的确认。

**二、灰胶囊也包住整句（`styles.css`）**

以前只有生产态是胶囊（黄底黄框），测试/无环境就是裸的一行字，两个状态长得不像一套东西。现在底色、边框、内边距、圆角都落在 `.env-bar-inner`（`padding: 2px 10px`、`border: 1px solid var(--line-soft)`、`background: var(--bg-subtle)`、`border-radius: var(--radius-lg)`），生产态只**换色**不改尺寸 —— 实测灰态 `rgb(247,248,252)`、黄态 `rgb(255,251,230)`，两边的外框宽高一致，切环境时不会跳一下。

**三、BaseUrl 跟着「当前环境」走（`src/components/api-bricks/ApiBricksPanel.tsx`）**

病：设置条上的 BaseUrl 只在页面打开时自动填一次，之后在右上角切环境它纹丝不动。

难处在 BaseUrl 是**用户可编辑**的框：直接加「环境变了就重填」会把用户手打的地址冲掉。所以用两个 ref 记状态：

- `autoBaseRef` = 上次自动填进去的值（空串 = 用户手打过）；`prevEnvRef` = 上次看到的当前环境地址。
- 环境地址变了 → 只有「当前 BaseUrl 仍等于上次自动填的值」才跟着换成新地址；手打过的一律不动；用户把框清空（出现「用当前环境 · https://…」按钮）时把两个 ref 归零，下一次切环境才允许再自动填。
- 用户点「用当前环境」= 明确选择跟随，把 `autoBaseRef` 设成当前地址；载入流程时恢复的 BaseUrl 也登记进 `autoBaseRef`，免得把流程里的自定义地址当成自动填的。

实测：`https://pay.example.com` → 切测试环境变 `https://test.asset.local`；手打 `http://my-custom:9999` 再切生产仍是 `http://my-custom:9999`。

**四、空着的「绑定环境」写清楚留空的含义（`src/components/RecordDetail.tsx`）**

接口记录的「绑定环境」没填时，详情里只有一个破折号，而那个空位其实有含义（跟随当前环境）。

- 病根不在 `case 'link'` 里：`renderValue` 开头就有一段「空值统一给 `—`」的早返回，所有分支都到不了。所以提示要加在那段早返回里 —— **`link` 字段有 placeholder 就显示 placeholder，没有仍是破折号**。
- 分支不能混：留空 → 「留空 = 跟随当前环境」；绑了存在的环境 → 环境名；绑的 id 找不到 → 仍是「（关联记录已删除）」。三种状态各自有断言钉着。

**五、测试**：unit 89 套件不变，7952 → **7957 项**（`test-detail-placeholder.cjs` 101 → 106，新增 5 条：留空显示 placeholder、留空不许出现「已删除」、绑了显示环境名、绑了不存在的仍显示已删除、没有 placeholder 的关联字段仍是破折号）。直接拿 v0.81.1 的实机行为当负向对照：改之前那格确实是「—」。

**v0.81.1 的行为变化（环境条吸顶 + 生产只染内容 + 下拉分得清同名；列表列宽改成「定额列 + 下限 + 亏空再分配」；OpenAPI servers 一键建环境；环境变量接进代码生成）**：

起点是用户一张截图三件事：环境条一滚就没、生产黄框占满整条通栏、下拉里两个同名环境分不清；同屏还指出「变量 / 引用 / 方法」被截成「变…」「引用…」、操作列四个图标挤成一团。

**一、环境条（`src/features/env/EnvSwitcher.tsx` + `src/App.tsx` + `styles.css`）**

- **吸顶**：`.env-bar` 改 `position: sticky; top: 0`，滚动容器是 `.main`。列表页的滚动发生在 `.pg-body` 里、环境条在它外面，本来就跟着不动；吸顶修的是「整页滚」那些页。
- **生产态只染内容**：黄底 + 黄框从通栏条挪到里面的 `.env-bar-inner`（圆角胶囊）。实测（预览 1200×750，切「支付网关-生产」）：`barBg = rgb(244,245,250)`（页面底色）、`innerBg = rgb(255,251,230)`、`barW 934 / innerW 652` —— 通栏不再变黄。
- **下拉分得清同名**：选项文案改成「名字 · 环境」（`资产管理-管理后台 · 测试`），触发器上也带。弹层行高压到 26px / 12px（`env-bar-popup`），跟 24px 的 small 触发器对齐；`popupMatchSelectWidth={false}` 让弹层按内容撑开（实测 207px，与触发器同宽）。
- **toast 不再压环境条**：`<AntApp message={{ top: 56 }}>`。默认贴顶居中，切环境弹的那句「当前环境：xxx」正好盖住刚点的开关，纯属自己遮自己。

**二、列宽：新增 `shared/columnWidths.js`（纯函数，零依赖）**

老算法是按权重切百分比，两个毛病叠加：①**没有下限** —— 「变量 / 引用 / 所属项目」权重只有 0.7~1.0，首屏 33px，「变量」被截成「变…」；②**百分比不能用于 antd 表** —— 表头和表体是两张 `<table>`，表头那张的 `colgroup` 是 antd 自己量完写回的（实测 127.25px × 4，四列全被摊成等宽），表体才是我们的值，两张表永远对不齐，`ellipsis` 也一起失效。

现在的分配是三步（`allocateWidths(availPx, [{key, weight, min}])`）：

1. **定额列先扣**：更新时间 104 / 执行时间 152 / 操作 112 / 勾选 40（`FIXED_*_W`），两种布局都扣 —— 只扣分栏那种，非分栏窄窗口就会把「时间 + 4 个图标」压成「引入…」「引用…」；
2. **标题按比例但有下限**（`FIELD_MIN_PX.title`，站点 180 / 接口名 160），标题列不参与剩余分配；
3. **其余列按权重分，低于下限的抬到下限、亏空从有余量的列让**（迭代到收敛），算出来是**整数像素**；量不到表格宽度（首帧）才退回百分比。

配套：集合级默认下限（`apiName 180 / title 160 / url 120 / baseUrl 120 …`）+ 每列 `min` 覆盖；计数类列窄表整列退场（`minTableW: 980`）；测试笔记页的操作列 `4%` → `72px`（4% 在默认窗口只有 30px，两个图标按钮点不准）。

实测（1200 窗口，表格 760）：网站管理 `名称 180 / 环境 64 / 账号列表 140 / 根地址 120 / 更新 104 / 操作 112`，接口记录 `名称 196 / 方法 88 / 完整地址 220 / 更新 104 / 操作 112`。**表头零截断、操作图标零重叠**；剩下被截的是名称和长 URL（都有悬停提示）。

**三、OpenAPI 的 `servers` 一键建环境（`electron/openapi.js` + `electron/ipc/ipc-env.js` + `src/features/env/ServerImport.tsx`）**

- 解析：3.x 读 `servers[].url`（`description` 当名字，`{var}` 用 `variables[].default` 补，补不出就跳过并记 `stats.unresolved`）；2.0 用 `schemes(默认 https) + host + basePath`。归一化只留 http/https、丢 query/hash、去尾斜杠，归一化后相同算一条。
- 环境推断按关键词（`prod|production|生产|正式|release|live` → prod，`pre|uat|sit|staging|预发|灰度` → staging，`test|dev|qa|sandbox|测试|开发|联调` → test），英文按词边界匹配（`latest` 里的 test 不误判）。
- 写库 `sites:createFromServers`：一批最多 20 条，逐条校验 http(s) 且长度 ≤500、`env` 值域，**批内去重**，**只增不改**（同 baseUrl 或同名已存在就跳过并回报 `skipped`），全批一个事务；`currentSiteId` 一次批量只设一次（优先 test，其次 other）。
- 入口：接口记录导入回执下面挂 `<ServerImportButton>`，组件自己判断有没有 `servers`（空则 `return null`），不往父级提 state。

**四、环境变量接进代码生成（`shared/envResolve.js` + `shared/codegen.js` + `shared/apiFlowGen.js` + `electron/ipc/ipc-codegen.js`）**

- 语法 `{{变量名}}`，可用在**地址 / 请求头 / 查询参数 / JSON 请求体**里；**取值顺序是「接口绑定的环境 → 当前环境 → 没有」**，取不到就**原样保留 + 记一条警告**（不猜、不留空）；变量值标了密钥的**换成目标语言的读配置表达式**（Java `System.getProperty("name","")`、Python `os.environ.get("NAME","")` 并按需补 `import os`），换不了的目标宁可保留占位也不写明文。
- 顺序：**先替换变量、再拼环境根地址**（不然 `{{host}}` 拼出来的地址会被当成相对路径再拼一次）。
- 回执走新字段 `envVarsReceipt: {used, secrets, missing}`；不影响既有 `code/file/filename/warnings`，缺变量的警告走 `warnings`，生成页本来就会显示。
- 流程积木那边走**注入**：`shared/apiFlowGen.js` 不许 `require envResolve`（有结构测试盯着「生成器零依赖」），替换函数由调用方传 `envSub`；`ApiBricksPanel` 注入当前环境的变量表 + `substituteEnvVars`。流程里 `{{name}}` 还有「流程变量」的老含义（`normalizeRefs` 翻成 `${name}`），所以流程侧只替换「变量表里确实有的名字」，其余不动也不告警。
- **Playwright 目标没有接口生成链**（`codegenTargetMeta.js` 里它们的 kind 是 `page`，只生成页面对象），JS 的读配置表达式（`process.env.NAME`）暂时没有调用者。

**五、测试**

- 新增 `scripts/test-column-widths.cjs`（28 项：比例、下限兜底、连环跌破下限、权重 0/负数、退化输入、整数输出，加 8 条源码接线断言）与 `scripts/test-openapi-servers.cjs`（44 项，**真把 IPC handler 注册起来跑**）。
- unit **87 → 89 套件**，7783 → **7947 项**通过（5 项显式跳过）；env 档 235/236。`test-ipc-unique.cjs` 的 `EXPECTED_CHANNELS` 135 → **136**（新增 `sites:createFromServers`）。
- 教训：探针量出来的「表头宽度」和「单元格宽度」是两份数（表头是 antd 自己量完写回的），所以任何按 `calc(%)` 分的方案都只能修一半；要一致只能自己给像素。



起点是用户发现「接口记录里存的是整条地址，可测试环境地址有两三个，换环境就得一条条改」。方案讨论后拍板：**环境实体就地升级网站管理**（不新开一个「环境」页面，sites 本来就是各环境的站）、`apis.url` 允许相对路径、当前环境**全局一个**、本版只做「存 + 显示 + 复制与生成时拼地址」、**旧数据不迁移**（用户原话：「当前数据量很小，我可以重新录入」）。

**一、`shared/envResolve.js`（新文件，279 行，CJS 零依赖）**

地址拼装是纯函数，导出 `joinUrl` / `splitUrl` / `isAbsoluteUrl` / `apiPathOf` / `resolveApiUrl` / `matchSiteByHost` / `siteBaseUrlOf`。

- `resolveApiUrl(api, currentSite)` 返回 `{url, reason}`，`reason` 只有五种：`ok` / `absolute`（接口自己就是完整地址）/ `no-site` / `no-base` / `no-path`。**全程零 fallback** —— 拿不到地址就返回空串，绝不拿别的环境的地址顶上去。静默用了错环境，测出来的结论是假的。
- `splitUrl` 的 base 只把「像版本前缀的第一段」（`v1`/`v2.1`）归进去，其余情况 base 只到主机。这条是测试逼出来的：第一版写成「第一段一律归 base」，`/api/refund` 就被拆成 `https://a.com/api` + `/refund`，71/72 当场红。
- `apiPathOf` **故意不走 `splitUrl`**：绝对地址直接用 URL 取完整 `pathname+search+hash`，否则 `/v1/api/x` 会被截成 `/api/x`，接口身份和拼出来的地址一起错位。
- `matchSiteByHost` 端口精确相等优先、不一致才退回 host 命中；协议不参与比较；未命中返回 `null` 且**绝不自动建站点**（自动建 = 悄悄多出一堆空环境）。

**二、数据结构只加字段，不动迁移**

`shared/collections.js`：sites 加 `baseUrl`（「根地址」，type `url`）与 `variables`（「环境变量」，type `envvars`，`secretPaths: ['variables[].value']` —— 变量值默认当密码遮起来）；apis 的 `url` 改叫「路径或完整地址」、新增 `siteId`（type `link`, `linkTo: 'sites'`，留空=跟随当前环境）。

`electron/main.js` `DEFAULT_SETTINGS` 加 `currentSiteId: ''`，`electron/ipc/ipc-settings.js` allowed 名单加键，`electron/shared-helpers.js` 的 `publicSettings` 透出。**`electron/migrations.js` 一行没改，`SCHEMA_VERSION` 还是 10** —— 老记录读出来 `baseUrl/variables/siteId` 是 `undefined`，前端容错成空数组/空串，照样能跑（这就是「不迁移」的代价，用户认了）。

**三、渲染层是薄壳，不许再写第二份**

`src/features/env/` 十一个文件：`resolve.ts`（只 import shared，不自己实现拼地址；`no-base` 的含义是「地址里连域名都没有」，因为根地址留空会自动派生）、`store.ts`（模块级单例 + 订阅，提供 `useEnv` / `envUrlOf` / `currentSiteOf` / `isProdSite`）、`siteFields.tsx`（字段定义与解析）、`EnvVarsEditor.tsx`、`EnvSwitcher.tsx`（页头那条：灰胶囊覆盖整句，生产态只换色不改尺寸；下拉里**只列 `siteIsEnv` 为真的站点**）、`listColumns.tsx`（sites：根地址 / 变量数 / 引用接口数；apis：环境 / 完整地址（当前环境）/ 用例数）、`ServerImport.tsx`（OpenAPI servers 一键建环境）、`siteBaseUrl.ts`（根地址该不该必填、该不该拦保存 —— 纯判定，不重算域名）、`siteEnvToggle.ts`（「设为环境 / 取消环境」的落盘计划，只调 `api.saveRecord`）、`apiCell.ts`（接口格第二行 `路径 · N 参数 · N 头 · body`，现算不落字段）。

四个接线点：列表复制 `buildCurl(r, envUrlOf(r))`、详情复制同款、`utils.ts` 的 `buildCurl(rec, urlOverride?)`、接口积木的 BaseUrl 输入框（跟随当前环境：`autoBaseRef` 记上次自动填的值，等于它才允许覆盖，手打过的不动）。

**三之二、生成代码也要拼（`electron/ipc/ipc-codegen.js`，容易漏的一层）**

接口记录里存的是相对路径，生成器只会原样写进代码 —— 不报错、不提示，跑起来才 404。所以查库取记录之后、交给生成器之前，在 IPC 层过一遍 `withEnvUrl(data, ctx)`：**接口绑了环境就用绑定的那条，否则用当前环境**（必须和列表「完整地址」列同一套判定，界面上显示 prod、代码里打 test 是最难查的错）；拼不出来（没选环境 / 环境没填根地址 / 绑定的站点被删了）**原样透传**，不在这里编一个默认 host。OpenAPI 文件来源的 `apiData` 本来就是完整地址，不参与。

这段必须在主进程做：勾多条接口时数据是主进程从库里查的，渲染层根本没见过那些记录。

**四、测试**

新增 `scripts/test-env-resolve.cjs`（83 项：拼地址边界 + 五种 reason + host 匹配 + 与 `apiIdentityOf` 对齐 + **8 条源码接线断言**）。最后一组是这次特意加的：纯函数写对了但没人调用，界面还是老地址，谁也发现不了，所以对四处调用点直接下断言。

还新增 `scripts/test-codegen-env.cjs`（14 项，**真把 IPC handler 注册起来跑**）：相对路径拼完整地址、绑定环境优先于当前环境、没选环境/没填根地址/站点被删时原样透传、老记录绝对地址不被改写、OpenAPI 来源不参与、多接口各拼各的。这套是防「`envResolve` 单测全绿但生成链路没接上」—— 单测绕过 IPC，正好漏这一层。

unit 86 → **87 套件**，7764 → **7783 项**通过（+83 +14，5 项显式跳过不变）。

**五、界面实测（预览 + Playwright）**

接口记录表出现「完整地址（当前环境）」列：绑了环境的显示绑定环境地址、跟随当前环境的跟着切换器变、绑到「未填根地址」的环境显示「该环境暂无地址」（明说，不是空白也不猜）。复制 cURL 实测拿到 `curl -X GET 'https://test.asset.local/api/v1/stock'`。切「支付网关-生产」后整条变黄、地址当场换成 `https://pay.example.com`。

**v0.80.1 的行为变化（接口积木三段能拖动排序了；顺手清掉两个死函数；记录的是一次判断失误）**：

起点是用户问「已选积木块顺序可以拖动，能不能也做拖动放入」。核实后：UI 积木早就能拖（`BricksPanel.tsx:840` 原生 HTML5），**接口积木三段全程只有 ↑↓**。范围拍板：这一版**只做接口三段**（「从库拖进列表」下一版再做）。

**一、三段拖动（`ApiBricksPanel.tsx`）**

- 三段共用同一个 `renderStepList`，所以拖动逻辑只写一份：`dragFrom{phase,index,key}` + `dropTarget{phase,index}`，`listOf/setterOf` 按 phase 取数组。
- **落点按上下半**：`clientY - rect.top > rect.height/2` → 插到该行后面，否则前面。行高只有 24px，所以插入位置必须有**指示线**（`.brick-drop-line`，2px 主题色）—— 没有线等于盲丢。
- **跨段**靠 `dragFrom.key` 认人（`key` 在三段里唯一），一次算出两份新数组分别写回，`key` 不重建。
- **空段也是投放区**：空态 `Empty` 外面套了一层带 `dragover` 的 div，落点算 0。新用户第一次拖多半拖进一个空段。
- 状态机两条纪律：①`dragover` 每秒几十次，**同值不 setState**，否则重渲染拖住拖动本身；②清状态只挂 `dragend` / `drop`，**绝不用 `dragleave`**（子元素会反复触发，高亮抽风）。
- 段容器只接 `drop` 不接 `dragover`：`dragover` 挂在「列表区 / 空态区」上。原因 —— 段标题那一行也在容器里，光标从行上飘到标题（拖到一半手抖）会把落点算成段尾，指示线跳到最下面。

**二、`src/features/api-bricks/moveStep.ts`（新文件，纯函数）**

拖动语义单独抽出来，原因很实际：「往下拖差一位」在界面上要试很多次才看得出来，抽成函数就能用真数据钉住。核心是**同段移动时插入下标要减 1**（`insertIndex` 是删除前的下标，先删自己会让后面整体前移）：

`[a,b,c]` 把 `a` 拖到 `b` 下方 `insertIndex=2` → 不减 1 得 `[b,c,a]`，实际期望 `[b,a,c]`。

`insertAt` 把越界下标夹到 `0..length`（拖到列表外面落在头/尾，不丢弃这次移动）。

**三、按钮改「入口即段位」**

原来段标题右侧是全局开关（`+ 往这里加 / ✓ 往这里加`），拖动一步就同时表达了「哪段 + 第几位」，全局开关成了纯点击路径的事。改成每段自己的「+ 添加到此段」，`addPhase` 状态继续存在（点击添加仍需要它定段），但**拖动不读写它** —— 从根上消灭「状态和实际落点不一致」。

**四、清掉两个死函数**

接口面板里的 `dropAt`（只动 `steps`）和 `moveStep` 从来没接到任何 `onDrag*` 上，是早期留下又没用上的。这次一并删。

**五、一次判断失误（值得记）**

我先断言「全仓没有拖动」，被用户截图打脸。真因：我用 `Select-String -Path src\**\*.tsx` —— **PowerShell 的 `**` 不是递归通配，等价于 `*`（只匹配两层）**，`src\components\ui-bricks\BricksPanel.tsx` 整个漏掉。判定「有没有某功能」一律用 `Get-ChildItem -Recurse | Select-String`，别用 `-Path` 通配。

**六、测试**：`test-api-bricks` 191 → **191 项里新增 10 组**（源码断言 + `moveStep.ts` 用 esbuild 载入后跑 9 条真数据用例），unit 85 套件 / 7686 项。预览页真拖验证 6 组（同段上下、跨段进出空段、拖到段标题不再抢落点、↑↓ 仍可用、生成代码顺序跟着走）。

**v0.80.0 的行为变化（测试执行改左账本 + 右常驻详情；报告分析能直接跑 jmx；提示条收成一套通用件；列宽这次是真修了）**：

起点是用户拿「测试执行」页做了一次实际评审：点一条开抽屉、抽屉盖住列表、关掉再点下一条，来回切太累；同时「报告分析」要能对着一份 jmx 直接跑一把看结果。

**一、分栏账本 —— 右栏钉住，正文自己滚**

- `≥1440` 分栏（左列表 + 右常驻详情）；`<1440` 窄分栏额外隐掉「更新 / 执行时间 / 关联接口」三列（右边详情第一屏就有），把宽度让给「结果」。
- 高亮「正开着的那一条」：`rowClassName` 认 `detail.id` → `.ant-table-row-active`，用 `!important` 压过 antd 的 hover 底色（不加 `!important` 会被 `:hover` 覆盖，看起来像高亮失效）。
- 旧实现 `.detail-inline{flex:1}` 拿不到确定高度（`.collection-body` 是 `align-items:flex-start`），正文的 `overflow:auto` 永远不触发 —— 真正滚的是整页，点头部跟着滚出视口。现在 `position:sticky` + `max-height:calc(100vh - var(--pg-chrome-h))`。
- Esc 清空右栏（抽屉模式仍是关详情）→ 状态栏文案按布局分两套，别只写一套。
- 聚合条改两组口径（功能 / 压测），数字带悬浮说明给分子分母，并明说「统计基于最近 N 条」。

**二、列宽：修了三次才对（本版最该记的一条）**

1. 最初：权重算百分比，但分栏时固定列**既占权重又拿固定像素** → 百分比之和 < 100% → 浏览器把空隙摊回各列，「96/84 不随容器缩」的意图完全没生效。
2. 第二次：把固定列像素按比例从每列扣回来，写 `calc(P% - (P/100)*fixedPx)`，Σ=100%。**算法没错，但不算完**——
3. 第三次（真因）：antd 表头、表体是**两张 table**。表头那张的 `colgroup` 是它自己量完写回的**数字**（实测 `127.25px ×4`，四列全被摊成等宽），表体才是我们的 `calc()`。两张表宽度对不上 → 表头表体错位，`ellipsis` 也不生效。改成：`Table` 的 ref + `ResizeObserver` 量出表格真实像素宽，分栏时列宽**直接给 px**（下限 56），两张表拿到同一组数字。

🔴 踩坑：antd v5 的 `Table` ref **不是 DOM 节点**，是 `{ nativeElement, scrollTo }` 这种对象 —— 直接 `observe(ref.current)` 抛 `parameter 1 is not of type 'Element'`，整页白掉。要 `holder.nativeElement || holder` 再判 `instanceof Element`。

另两处顺带修掉：执行时间列在分栏里权重是 0 → 换算 0px → 落到 56px 下限，显示成「2026-12-…」（年份留着、时分没了，比不显示更糟）→ 固定 `FIXED_TIME_W = 152`；类型列的 Tag「接口测试」被切边 → 权重 1.2（92px）。

验收是**量 DOM 量的，不是看截图猜的**：1366 列宽合计 634 / 表格 633、1920 合计 1187 = 1187，两张表 `colgroup` 数字逐个一致，`scrollWidth > clientWidth` 的单元格 **0 个**。

**三、报告分析接 JMeter 跑批**

- 新增 `electron/jmeter-run.js`：`jmeter -n -t <jmx>` 跑一次，进度/结束走 IPC；`runSession` 用 `{ id: '' }` 这种**可清空的对象**而不是对象引用（引用清不掉，重挂载后会拿到上一次的会话）。
- jmx 详情页加「运行」+ 结果表（按采样器 label 统计，默认脚本顺序，错误率放列头 `sorter`，「重点」Tag 改成「错误率过半」这种不用猜的说法）。
- `shared/runSummary.js`：失败归因**少于 5 条直接列清单**（样本太少时硬套归因就是编），阈值改「≥2 且过半」；功能 / 压测 / 其他三档分开统计，顶层不再有一个混算的 passRate。

**四、提示条收成一套通用件**

代码调试页那条「环境没配好」的绿条（`.env-tip`）原来只服务一个页面。抽成 `src/components/TipBar.tsx` + `src/tip.ts` 的 `getTips()`（全局注册点），`App.tsx` 顶部挂一个 host —— 以后任何页面要「常驻提醒 + 可关闭」都走它，不要各写一条。

**五、两个小尾巴**

- 时间列折行：「12-09 12:48」里那个空格是天然断行点，列宽差几像素就折成两行（实测 94px 时就这么折）。`.cell-time{white-space:nowrap}` + 非分栏「更新时间」权重 `1.1 → 1.35`（约 106px）。行高一翻倍，整张表看着像错位。
- `207px` 魔数收进 `--pg-chrome-h`（`:root` 的 H 尺寸段），改页头高度只改一个变量；`test-exec-panel.cjs` 钉住「calc 里不许再出现 207px」。

**六、测试**：unit 79 → **85 套件**，7232 → **7672 项**（新增 `test-exec-panel` 105、`test-jmeter-run` 117、`test-tip-bar` 85、`test-report-path-trust` 50、`test-report-jmx` 42、`test-report-page` 38）。

**v0.79.0 的行为变化（主窗口加背景特效：雪 / 雨 / 樱花，默认关）**：

起点是用户给了一个第三方插件仓库：「我想抄一下它的天气特效背景」—— 抄的是效果，不是实现（那是浏览器扩展的 content script，我们是 Electron 主窗口 + React）。

**一、为什么能放进来，也不该挡住任何一次点击**

- 画布是 `.app` 的**首个子节点**、`position: fixed; z-index: 1`，所以**盖在白底面板之上**（面板 `--bg` / `--bg-subtle` 都是不透明色，放它下面等于没画），但仍然在弹窗/抽屉（`z-index ≥ 1000`）之下。
- `.main` 本身透明（只有 `.sidebar` 是不透明的 `--bg-subtle`），所以雪片落在侧栏上会被那一层挡住 —— 这是对的，不需要给侧栏加 `z-index` 去抢。
- `pointer-events: none`：实测特效开着点侧栏导航（网站管理、接口记录）一切正常，不吃鼠标事件。
- **默认 `none`（关）**，用户自己开：这是本版唯一新增的设置项，位置在 **设置 → 外观主题 → 背景特效**。

**二、三种特效的实现要点**

- 粒子逻辑全在 `shared/weatherFx.js`（零依赖、可注入 `rand`，所以测试是确定性的）：`KINDS` / `KIND_OPTIONS` / `resolveKind`（脏值一律 `none`）/ `countFor`（基准 1600×900，按 √面积 缩放，夹在 0.6–1.8）/ `createField` / `stepField`（原地改，水花用 `null` 占位后统一 `splice`）。
- 数量：雪 80 片、雨 110 滴（三层，权重 `.5/.32/.18`，越前越快越长越不透明）、樱花 22 瓣。
- 颜色：雪片**不能纯白**（浅底上根本看不见）——`rgba(255,255,255,.92)` 填充 + `rgba(148,157,180,.55)` 描边；雨用 `110,126,158`；樱花取主题色混 `#f4a8bd`（`mixHex` 14%），跟着换主题变。
- 雨落地有上半个圆的水花（寿命 `.32s`）；樱花用两个椭圆叠出内翻。
- 重生判据按**最上/最下像素**算：雪是 `p.y - p.r > h`，雨滴是 `p.y - p.len > h` —— 写 `p.y > h` 会让雨滴飘一半就跳回去。

**三、性能纪律（四条都进测试了）**

`prefers-reduced-motion: reduce` 只画一帧（实测 1.2 秒内像素数一个不差）；`document.hidden` 时停 `requestAnimationFrame`；`dpr` 上限 2（4K+缩放屏不按 3 倍铺像素）；`clampDt` 夹住 `dt ≤ 0.05`（切回窗口时不会一次算一秒的量）。

**四、三个真问题（都不是「写错一个字段」那么简单）**

1. **`selfcheck` 抓到我 JSDoc 的必填标记**：`createField` / `stepField` 的 `rand` 运行时可选，注释写成 `@param {function} rand` → tsc 报 `Expected 4 arguments, but got 3`（两处）。改 `[rand]`。
2. **撞上体积预算**：打包 `2,098,908` 字节，超 `2 MB` 限制 0.1%（1,756 字节）。metafile 实测本次增量 **6,835 字节**（`shared/weatherFx.js` 4,264 + `WeatherLayer.tsx` 2,571），而 v0.78.1 只剩 5,079 字节余量 —— 差了 1,756。按项目规矩**抬预算不删功能**：`APP_BUDGET_BYTES` 从 `2 * MB` 抬到 `2.1 * MB`（2,202,010），注释里记账。
3. **抬预算把预算套件自己弄红了**：`test-bundle.cjs` 里有一条 `samplePct === '5.0'`，把「超 5%」的示例写死了常量。改成验「有限、> 0、< 20」的量级 —— 测试该守的是「能不能算出超了多少」，不是「示例恰好是 5.0%」。

我自己第一版测试还有两处**前提写错**（雪的重生起点要 `> h + r` 而不是 `> h`；水花寿命那条忘了雨滴还在不停落地、数组长度含水花），改的是测试不是实现 —— 但记一笔：这类「测试先红」要先确认是实现错还是前提错。

**五、实测（预览 + 真机，不是只看单测绿）**

- 三档都真的画出东西（canvas 非透明像素：雪 1519、雨 1378、樱花 1185），三张截图在 `_scratch/2026-12-08/`（`weather-snow.png` / `weather-rain.png` / `weather-sakura.png`）。
- 切「关闭」→ canvas **直接卸载**（不是画成全透明）；`reducedMotion` 静止；console 0 error。
- 真实交互走的是 Playwright 驱动真 antd 下拉，不是改内存里的值。

**v0.78.1 的行为变化（启动 JMeter 不再弹黑框 + 「启动成功」要真的起来了）**：

起点是用户拿一篇公众号文章来问：「平台联动 JMeter 适不适合做 CMD 黑框隐身？」——**能，但路子要选对。**

**一、不弹黑框：不是「隐藏窗口」，是换一个启动器**

Windows 下 `spawn` 一个 `.bat` **必然**带控制台（子进程继承/新建控制台，`CONIN$`/`CONOUT$` 只对「有控制台」的进程有效）。看着最像解法的 `windowsHide: true` 在 **detached** 形态下不可靠 —— 实测 3 轮只起来 1 轮（另两轮 java 进程根本没出现、`jmeter.log` 都没重写）。

真正稳的是 JMeter 自带的 **`jmeterw.cmd`**：`set JM_START=start "Apache_JMeter"` + `JM_LAUNCH=javaw.exe`。`start` 自己开窗口、`javaw` 是 GUI 子系统，所以既不会有黑框，也不会卡住调用方（cmd 立刻退出）。3/3 起来，且不留可见控制台。

所以平台**不做**「隐藏窗口」这种手艺活，只做一件朴素的事：把启动器换掉，选择权给用户。

**二、设置项在哪、默认什么、老配置怎么办**

- 位置按用户要求跟在「设置 → 开发环境 → JMeter」**同一行**（右侧，「选择…」旁边），名字「不弹控制台」。
- **默认开**；老配置里没有这个键也按开算（`!== false`）。
- 没有 `jmeterw.cmd` 的老版本 JMeter **自动回退** `jmeter.bat`，不报错、不提示。
- 换了脚本也要重新过注入防线：`jmeterw.cmd` 的路径是 `path.join` 出来的，而 Windows 文件名允许 `&` —— 「设置里那个 bat 过了校验」不代表衍生的那个也能。

**三、判活：`spawn` 事件不再等于「启动成功」**

老口径只认 Node 的 `'spawn'` 事件 —— 那只证明 `cmd.exe` 被拉起来了。`jmeter.bat` 崩在 java 那一行（JDK 版本不符 / `ApacheJMeter.jar` 缺失 / 被杀软拦），cmd 照样正常退出；换成 `jmeterw` 之后更隐蔽：`start` 把 javaw 甩出去、cmd 立刻退，而 javaw 报错**连个窗口都不给看**。

现在加第二道：`bin\jmeter.log` 的 mtime 变了才算起来（轮询 250ms，上限 8 秒；基线在 `spawn` **之前**取）。

- 真机实测 **1.6 秒**判通过（jmeterw 也照写 `bin\jmeter.log`，这条必须实测 —— 不写的话判活会在**默认路径**上误报）；
- 假 bin（启动脚本不写日志）**8.07 秒**判 `JMETER_NOT_READY`，文案带日志路径 + 「把『不弹控制台』关掉再试一次，黑框里会直接印出 java 的报错」。

**坑**：轮询定时器一开始 `unref` 了。在 Electron 主进程里没问题，但在裸 Node 里 `await` 它会**事件循环空掉 → 静默退出、退出码 0、一行输出都没有**。`test-runner` 就是这么红的（run-unit 判「零断言」，还差点被当成偶发）。现在不 unref，结算时 `clearTimeout`。

**四、顺手修了一条从 v0.74.9 起就没绿过的断言**

GUI 冒烟里的「点第 2 页真的换了一页」：v0.74.9 给集合页加了 `rowSelection`（批量删除），第一列变成勾选框，于是 `tr.ant-table-row td` 的 `innerText` **恒为空串** —— 两页都取到 `''`，「首行与第 1 页不同」永远不成立。改成取**整行**文本。env 档这几年一直是 4/5 还是 5/5，没人核过 —— 这次发版前跑 `npm run test:env` 才暴露。

**五、这一版的测试**

- **78 套件 / 7156 项**（7151 通过 + 5 项显式跳过，138.0s）；env **5 套件 209/209**（1 跳过）
- 新增 `test-jmeter-launcher.cjs` **52 项**：默认开 / 老配置 / 明确关 / 无 jmeterw 回退 / 不二次拼接 / 带 `&` 目录被拒 / `windowsHide` 必须仍是 `false` / 判活三种情形（不更新、被重写、从不存到出现）/ 失败回执文案 / 前端认得失败码
- `test-runner` 的假 `jmeter.bat` 改成会写 `jmeter.log` —— 不写的话它的「正常启动」用例会被**正当地**判成没起来

**六、这一版没做的**

- 判活只管 GUI 启动；**CLI 压测（`-n -t`）一个字没动**，也绝不能走 `jmeterw`（`start` 会把输出全甩掉），源码注释里留了提醒
- 6.x 的 `jmeterw.cmd` 没实测（本机是 5.4.3）

**v0.78.0 的行为变化（代码片段 8→2 + 交接条压一行 + 抽屉工具条下移）**：

起点是用户盯着模板抽屉的统计行问：「既然代码生成是用积木库，而积木库里可添加常见的断言、提取等模板，
那这个模板功能是否可以去掉？」——**问得对，但答案不能一刀切。**

**一、先逐条核对「积木到底盖没盖住」，别拿「应该能」当结论**：
- 8 条代码片段里，6 条有对应积木：接口侧 `api-assert-status` / `api-assert-json-field` /
  `api-assert-pytest-json` 落在 `shared/apiActions.js` 的 5 条断言（`assert` 分类）上；
  `ui-assert-visible` / `ui-assert-text` / `ui-assert-attr` 落在 `shared/uiActions.js` 的 12 条断言上。
- **剩下 2 条盖不住**：`api-assert-json-schema` / `api-assert-pytest-schema`。Schema 校验是
  `matchesJsonSchema(schema)` / `jsonschema.validate(data, schema)` 一整个对象字面量，
  积木的参数表单塞不下（要塞就得先做一个 schema 编辑器，那是另一个功能）。
- 所以走**方案 A：删 6 条、留 2 条、改名「代码片段」**，而不是整块删掉。
  这个核对过程本身要留痕——`test-gaps2.cjs` 里把 6 个已删 id **逐个钉死不许回归**，
  比断言「现在是 12 条」更能防止有人以后又加回来。

**二、改法（三处，都是「少一个事实源」，不是「多一个开关」）**：
- `shared/scriptTemplates.js`：`TEMPLATES` 18 → **12**；`CODE_CATEGORIES` 从
  `['api-assert','ui-assert']` 收紧成 `['api-assert']`；`TEMPLATE_CATEGORIES` 删掉 `ui-assert` 一行
  （`grouped` 用 `TEMPLATE_CATEGORIES.filter(c => byCat.has(c.key))`，空分类本就不渲染）。
- `src/components/ScriptTemplatesDrawer.tsx`：同一个组件里按 `scope` 分文案 —— 标题
  `代码片段` / `脚本模板`、搜索框 `搜片段` / `搜模板`、空态两句分开；
  `CODE_FOOTER_HINT` 直接写明「只留积木覆盖不到的 Schema 校验，其余去左边「动作拼装」加积木」。
- `src/pages/CodegenPage.tsx:1072`：入口按钮「模板」→「**代码片段**」，套 `Tooltip` 说明为什么只剩 2 条。
  **名字比注释重要**——用户不会读注释，但会读按钮。

**三、同版还顺手做了两件体验事（用户在同一条消息里报的）**：
- **交接条压成一行**（`ScriptGenPage.tsx`）：原来是三行 `<Alert>`（标题 + `<ul>`），在左列吃掉 1/4 屏，
  信息量只有「还差选接口」+ 一两条差异。改成一行摘要（`text-overflow: ellipsis`）+「N 条提醒」`Popover` + 关闭按钮。
  同时删掉重复 toast —— **回执归 toast（JmxPage 跳转前发）、待办归页面（常驻条）**，
  原来两边各发一条一字不差的「已带入 …」。这条分工要写进注释，否则下一个人又会「顺手补一条 toast」。
- **抽屉工具条从标题栏挪到正文顶部**（`JmxPage.tsx`）：标题栏只留「用 JMeter 编辑」，
  「改参数 / 基于这个重新生成 / 复制摘要 / 打开文件」进 `.jmx-actions`（正文第一块，带 `border-bottom` 分隔线）。
  真因不是「按钮太挤」，是 `.jmx-drawer-title h2` 缺 `min-width: 0` —— flex 子项默认 `min-width: auto`，
  省略号**永远不触发**，文件名一长就被压到按钮底下。修的时候两条一起改（`min-width:0` + `flex:1 1 auto`），
  只改 `text-overflow` 是无效的。

**四、测试**：unit **77 套件 / 7104 项**（7099 通过 + 5 项显式跳过，105.3s）。
`test-jmx-handoff` 81 → **88**（新增一行摘要 / 弹层条数一致 / 提示只出现一次）；`test-groovy-templates`
75 → **79**（12 条 6 分类 + 抽屉文案按 scope 分流）；`test-gaps2` 保持 77 但第 2 节整体重写；
`test-fields-templates` 88（18 个 → 12 个）。

**五、这一版特意没做的**：toast 前端的全量「进度线」改造。用户原话是「先不动，看看做完的效果再考虑是否全量」——
只有交接/保存这类超过 1.8s 的提示才走 `toastDuration(content)` 自适应，其余保持 1.8s。

**v0.77.1 的行为变化（模板抽屉按来源分红 + 重新生成的参数带全 + 长提示改常驻 + 局部编辑入口）**：

起点是用户在「脚本生成」页打开模板库，截图问「这接口测试和 UI 测试代码放在 Jmeter 脚本模板里不合适吧」。

**一、根因不是「放错位置」，是「接线只接了一半」**（这条比 bug 本身值钱）：

- `shared/scriptTemplates.js` 里 **早就有** `GROOVY_CATEGORIES = ['assert','extract','generate','crypto','flow']`，
  `test-groovy-templates.cjs` 甚至从 v0.7x 起就断言它「不含 api-assert / ui-assert」——**断言是绿的**。
- 但全仓只有 `src/pages/CodeRunnerPage.tsx` 的「导入模板」下拉真的用了这个常量；
  `src/components/ScriptTemplatesDrawer.tsx` 的 `filtered` 直接读 `TEMPLATES`，18 条全列。
- 于是出现最典型的一种假绿：**常量测了，界面是另一个事实源，没人测。**
  修的时候必须补「界面真的按它过滤」的断言，而不是再断言一遍常量。

**二、改法（用户选的是「按来源切开 + 搬到代码生成页」，不是简单删）**

- `shared/scriptTemplates.js` 新增 `CODE_CATEGORIES = ['api-assert','ui-assert']`，
  与 `GROOVY_CATEGORIES` 并集正好是 7 个分类、18 条模板，**互不重叠**（已加断言钉住）。
- `ScriptTemplatesDrawer` 新增 `scope?: 'groovy' | 'code'`（默认 `groovy`）：
  按 scope 选允许的分类 → `scoped` 才是列表与搜索的取数源（搜索在 scoped 之上，不会漏回全库）；
  `active` 兜底也不许退回 `TEMPLATES[0]`（否则「切 scope 后右侧还挂着上一条」）。
- 代码场景额外做的三件事：隐藏「先看：这些不用写代码」整块（那是 JMeter 内置元件）、
  隐藏「打开 jmx 目录 / 启动 JMeter」、按模板判语言（pytest → `python`，Playwright → `auto`，
  其余 → `java`；**`auto` 不是偷懒**——`codeHighlight` 的 CFG 里没有 JS，钉成 `js` 只会显示一片没高亮的原文）。
- `CodegenPage` 顶栏加「模板」按钮（`ImportOutlined`）+ `<ScriptTemplatesDrawer scope="code" />`，
  **不给 `onPick` / `onPickTemplate`**：那是生成器，没有光标可插。
- 三个测试桩表（`test-elements` / `test-api-bricks` / `test-ui-bricks`）都要登记新 import，
  否则 `loadTsxModule` 抛缺桩；注意 `test-ui-bricks` 报的是「没有为这个依赖准备桩：dayjs」——
  **真因是抽屉被真加载 → CodeBlock → dayjs**，不是缺 dayjs 桩。

**三、测试**：unit 76 套件不变，7055 → **7070 项**（`test-groovy-templates` 60 → 75，
新增「六、模板抽屉按来源分红」整节 15 条 + 改写 2 条旧断言；5 项显式跳过不变）。

**四、同一版里还修了「基于这个重新生成」丢参数（用户报的三个问题 + 一个体验问题）**：

用户原话：「持续时长参数没有完全带过去」「toast 提示较长，但持续时间短」「jmx 中带有的原件也没有导过去」
「局部编辑这个功能不太显眼，我差点没找到」。四个问题的根因分三类：

- **取错了数据源**（问题 1 主因 + 问题 3）：`regenerateFrom` 原来写
  `const src = (info && info.threadGroups) ? info : f` —— `jmx:detail` 返回的是 `buildDetail()`
  归一化后的结构，**没有** `responseAssertions` / `csvs` / `headers` / `testPlanName` / `onSampleError`。
  于是断言、CSV、HTTP 头、出错策略、计划名全部静默丢掉（不是「带不过去」，是压根没读到）。
  改成 **行数据优先**：`const src = (f && f.threadGroups) ? f : (info && info.threadGroups ? info : f || {})`。
  行数据是 `parseJmx` 的完整产物，且局部编辑保存后 `setDetail` 会合并 threadGroups，所以它同时是新鲜的。
- **取错了线程组**（问题 1 的次要因，浏览器端到端才发现）：`buildHandoff` 原来是
  `groups.find(g => g.enabled)`。有 setUp 的脚本 setUp 组排第一、线程数 1、Ramp-Up 0 ——
  于是表单显示「1 线程」、循环/时长全丢。改成三级：**先只在 `type === 'thread'`（或 type 缺失）的启用组里挑**，
  再退到任意启用组，最后才 `groups[0]`。这条不是猜的：mock 的「测试计划.jmx」就是 setUp 在前，
  预览里端到端跑出的就是「1 线程 / 循环 5 次（默认值）」。
- **提示不够久**（问题 2）：`src/msg.ts` 重写成导出 `toastDuration(content)` ——
  `len <= 14` 仍返回 1.8（短提示不该被拖慢），否则 `Math.min(6, 1.8 + (len - 14) / 26)`。
  但**只靠 toast 解决不了**：要用户「看完并照着做」的信息不能放在会自己消失的容器里。所以交接后
  左列多了一条**常驻 Alert**（`.scriptgen-handoff-alert`，可关），列「还差一步：选好接口再点生成预览」
  + CSV 只带了一条 + HTTP 头的差异；toast 退化成成功回执，只报「带到了什么」。
  带过来的 CSV / 元件会**自动展开**对应分组（`setOpenSec(s => ({...s, csv: true}))` / `native: true`）——
  参数被改过却折着不让人看见，等于没带。
- **入口太深**（问题 4）：「局部编辑」原来只是抽屉中间一节里一个折叠按钮。现在抽屉标题栏第一位加
  **「改参数」**（`EditOutlined` + `focusEdit`：展开后 `scrollIntoView` 滚到那一节），折叠时标题上
  用 `Tag` 标「可改 N 组线程参数 / M 条断言」，说明文字直接列出能改哪些项。顺手修了标题被按钮挤成
  两行的问题（`.jmx-drawer-title h2` 加 `overflow:hidden; text-overflow:ellipsis; white-space:nowrap`
  + `.drawer-extra { flex: none }`）。

配套：`electron/jmx.js` 的 `parseCsv` 补 `ignoreFirstLine` 解析（原来漏了，CSV 带过去也会把表头
当第一条数据）；`shared` 侧新增的映射函数全在 `src/features/jmx/handoff.ts`（`splitAssertRule` /
`assertionsToElements` / `rtLimitOf` / `csvOf` / `headerNoteOf`），**纯函数、无 IO**，方便单测。
新增 `scripts/test-jmx-handoff.cjs`（**81 项**，已登记在 `test-jmx-detail.cjs` 之后）：自带极简 TS 载入器
（esbuild `transformSync` + `new Function`，只覆盖 handoff.ts → createSlot.ts 两跳，未登记依赖**直接抛错**
而不是返回 `{}` —— 否则桩一漏，测的还是假的）。它走的是「真生成 → 真解析 → 真交接」全程。

**五、测试（v0.77.1 合并后）**：unit **77 套件 / 7146 项**（5 项显式跳过，97.6s）。
其中 `test-jmx-handoff` 81 项是新增；`test-groovy-templates` 60 → 75；`test-pack-script` 29 项（v0.76.5 已加）。

**v0.77.0 的行为变化（脚本生成页：附加元件改用 JMeter 原生元件 + 整页布局重排）**：

起点是用户问「附加代码那套 Groovy 能不能不用脚本」。**能，而且本来就该用原生元件。**

**一、为什么原生元件比 Groovy 脚本强（不是风格偏好，是有真差别）**
- **JSON 提取被覆盖。** 脚本方案里提取逻辑挂在每个采样器上，第二个接口响应里没有
  `data.token` 就写默认值 → 把登录拿到的好 token 覆盖成空字符串。
  JMeter 的 `JSONPostProcessor` 取不到时**不写**，这是元件本身的语义。
- **脚本拖慢压测机。** JSR223 每请求都要起 Groovy 引擎，压测机自己先成瓶颈。
- **报告里分不清。** 脚本在聚合报告里只是一个采样器附属物，看不出是「断言」还是「提取」。
- 新增 `shared/jmxElements.js`：5 个元件（`jsonExtractor` / `jsonAssert` / `statusAssert` /
  `bodyAssert` / `rtAssert`），每个自带 `fields[]`（界面按它渲染表单，不在 JSX 里重抄一遍）、
  `xml(v, depth)`、`summary(v)`、`position`（`assertion` / `post` / `pre`）。
- `jmxgen` 新增 `opts.nativeElements`，按 `positionOf` 分流插进采样器的 `<hashTree>`；
  `appliesTo` 越界时**降级成「每个接口都挂」并记警告**，不静默丢提取器。

**二、🔴 两个只有真跑才看得见的 bug（都是我自己写的代码）**
1. **`bool()` 返回字符串。** 我写了个 `bool(v, dflt)` 返回 `'true'`/`'false'` 字符串（为了拼 XML 字面量），
   然后在判断里用 `!!bool(...)` —— `!!'false'` 是 `true`，于是**布尔参数永远被当成勾上**。
   修法：拆成两个函数，`toBool()` 返回真布尔给逻辑用，`bool()` 只负责渲染。
2. **属性值没单独转义。** `testname="${xmlEscape(v)}"` 遇到用户填的引号会把属性截断。
   修法：加 `xmlAttr()`（再把 `"` 转 `&quot;`），文本节点继续用 `xmlEscape` 保持 Groovy 可读。

**三、摘要只能有一份（这是这次布局重排里最值得记住的一条）**
- 界面第一版自己拼了「变量名=token · JSON 路径=$.data.token · 取第几个匹配=1」，
  而元件里已经有 `summary()` 输出「从响应里取 $.data.token 存到 ${token}」。
- **同一信息两个事实源**：元件改了措辞界面不跟着变，而且后者明显好读。
  改成优先用 `def.summary(values)`，只有元件没声明 summary 时才退回键值对。

**四、整页布局（用户：「优化一下布局和交互体验」）**
- 左列十五个字段平铺 → **6 个可折叠分组**（接口 / 并发 / 集合点 / CSV / 元件 / 代码），
  前两组默认展开；收起时标题右边显示**该组当前值摘要**，所以「收起 ≠ 看不见自己在配什么」。
- 附加元件从「一叠卡片」→ **一行一个，点开才出参数**；新加的自动展开自己那行。
- 主按钮收进 `.scriptgen-actions` 钉在左列底部（`position: sticky`）。
- 顶部加「一眼状态条」：`未生成 / 已生成 / 已保存` + 文件名 + 行数 + 各参数 chips，
  不用滚到底才知道成没成。
- 🔴 **sticky 动作栏踩了两个坑**：① 没写 `z-index` 时，下面滚过去的分组标题
  （`role="button"` 带 `position:relative`）会画在动作栏**上面**，看着像文字穿过按钮 → `z-index: 2`；
  ② `bottom: 0` 是对滚动容器 **padding box** 定位的，容器有 8px 下内边距时动作栏会高 8px，
  那 8px 里正好露出下一行 → 改成 `bottom: calc(-1 * var(--sp-2))`。
- 接口多选框：左列只有 ~380px，`POST https://... · 创建退款单` 会被截成「创…」。
  下拉改 `popupMatchSelectWidth={false}` 按内容撑开（实测 441px）；
  选中标签改成「**序号 · 方法 · 接口名**」——这个选择是「按选择顺序执行」的，
  序号比 URL 更有用，完整 URL 放 `title` 悬停。
- 顺手修了两处文案/换行：「RT 上限（毫秒，0=不生成断言）」在 170px 里会在「断/言」中间断行，
  把后半句挪成输入框下的小字；「点右下『生成预览』」改「点左下」（按钮已移到左列底部）。

**五、测试**：新增 `scripts/test-native-elements.cjs` **78 项**（元件注册表、参数校验、
XML 属性名与 `test_type` 数值、属性/文本两种转义、`appliesTo` 作用范围与越界警告、
模板→元件映射、IPC/mock/页面/抽屉四处接线）。`test-scriptgen.cjs` 仍 128 项。
全量 **76 套件 / 7048 项**通过（5 项显式跳过），109.4s。

> **坑：套件汇总行必须是 `X/Y passed`。** 我第一次写的是「78/78 通过」，
> 单独跑绿的，进 `npm test` 却被判「零断言 FAIL」——`run-unit.cjs` 靠这个正则统计。

**v0.75.0 的行为变化（链式定位不再静默导入 + 给 CSS 改写建议）**：

🔴 **用户实测**：在「页面元素 → 快速识别」粘
`page.locator('.user-row').filter({ hasText: '张三' }).getByRole('button', { name: '编辑' })`，
提示「识别成功并导入」，但入库的定位是 `button:编辑|has-text=张三` ——
**父级 `.user-row` 整个丢了**，语义从「张三那一行的编辑按钮」变成「页面上所有含张三的编辑按钮」。

**一、根因：解析器只取第一个定位器**
- `parsePlaywrightSnippet` 里 `line.search(/\bget_?[bB]y_?[A-Za-z_]+\s*\(/)` 只找 getByXxx，
  父级 `page.locator(...)` 从来没被读过；而 `.filter({hasText})` 被当成「后缀」拼上去，
  于是「限定在 .user-row 里」变成了「在整页筛」。
- **静默导入一条错的，比不识别更危险** —— 用户以为成功了。

**二、为什么不能直接支持链式（这是原理限制，不是没做）**
- 实时校验的机制是「把定位翻译成浏览器里能跑的 DOM 查询」
  （`electron/sniffer/highlight.js` 的 `locatorExpr` → `__ttFind.css/role/...`）。
- 而 `.filter()` / `.getByRole()` 是 **Playwright 库的 API**，不在浏览器里；
  校验进程用的是裸 CDP，没有 Playwright 实例。
- 所以链式**能生成代码但不能校验**。用户明确表示「只校验末端也没意义」，
  所以不做降级校验，改成诚实拒绝 + 给替代方案。

**三、方案 E：挑出来 + 三个选择**
- 识别到链式 → **不导入**，单独列一块（不塞进「没认出来」列表，那些是认不出，这些是认出了不能这么导）。
- 给 CSS 改写建议（能生成 + 能校验）、raw 兜底（能生成不能校验）、取消。
- 批量粘贴**不中断**：单段照常导入，链式单独列出，最后说「另有 N 条链式待处理」。

**四、CSS 改写建议的边界（这条最容易做过头）**
- 只认这一种形状：`.locator(父级) [.filter({hasText})] .getByRole(角色,{name})`
  → `父级:has-text("x") 角色:名称`。
- `:has-text()` 平台**真的支持**（`shared/locatorModes.js` 的 `PW_PSEUDO_KINDS` 里有，
  会拆成「基础查询 + JS 过滤」），所以改写后能校验。
- **六种情况一律不给建议**（给错建议比不给更糟）：中间有 nth/first/last、多段 filter、
  filter 用 has、父级是 xpath、父级已是链式、末端不是 getByRole。
- 改写结果带语义提示：CSS 后代选择器是「内部」，Playwright 的 filter 是「自身或后代」，
  嵌套同名容器时可能多匹配。

**五、🔴 我自己踩的两个坑**
1. **判据写错**：第一版按「调用次数 ≥ 2」判链式，把 `getByRole(...).nth(1)`、
   `locator(...).filter(...)` 这些「单段 + 后缀」也挑走了 —— 5 条老断言全红。
   正确判据是「**定位器** ≥ 2」：filter/nth/first/last 只是给同一个定位器加条件，
   平台的后缀机制（`|nth=1` / `|has-text=x`）本来就能表达。
2. **白屏**：`openCodegen` 里 `setCodegen({...})` 是**整体替换**，加 `chains` 字段时漏了那一处，
   导致 `codegen.chains` 是 undefined，渲染 `codegen.chains.length` 直接抛 TypeError，
   整个编辑器白屏。已在渲染处加 `(codegen.chains || [])` 兜底，并加断言守「整体替换里必须带 chains」。

**六、连带修的三个测试套件**
- `test-elements`：桩表没登记 `./chainLocator` → 主动 SKIP 并说明补法（这个设计很好，不是静默假绿）。
  已用 `realModule()` 登记真实现（纯函数模块不能给空壳）。
- `test-locator-refine` / `test-snippet-multiline`：用 `transformSync` + `new Function` 手动注入 require，
  单文件转换解析不了相对依赖 → 改成 `buildSync` bundle。
- `test-locator-refine` 里有一条样例本身是链式（`.locator().filter().nth()`），现在被正确挑出，
  换成「单段 + 后缀」的样例，往返测试目的不变。

**七、测试**：unit 70 → **71 套件**，6274 → **6310 项**。
新增 `test-chain-locator.cjs`（38 项）：链式检测、三种语言、六种拒绝改写、界面接线、白屏回归。

**v0.74.9 的行为变化（curl 批量导入 + 接口记录多选删除 + 重复接口冲突处理）**：

用户提的三个优化，第 3 点讨论后定为「识别但不自动覆盖」。

> **📌 留白：OpenAPI schema 存了但没被代码生成消费（2026-12-01 查出，用户决定暂不做）**
>
> 起因：用户问 `OpenAPITools/openapi-generator` 对代码生成有没有帮助。查证后**不集成**
> （它是 Java 工具需 JDK，且生成的是客户端 SDK 不是测试代码，两条都撞项目底线），
> 但顺带发现一个真缺口：
>
> ```
> OpenAPI 文件 ──解析──→ reqSchema / respSchema（存进记录的文本字段）
>                               ↓
>                         代码生成只读「JSON 样例」（payload.json）
>                               ↓
>                     类型信息（nullable / format / 嵌套结构）全丢
> ```
>
> 实测后果（一份典型 schema 转成 JSON 样例后生成的 Java）：
> ```java
> private String createdAt;              // 应该 LocalDateTime（format: date-time 丢了）
> private Object remark;                 // 应该 String（nullable 丢了）
> private java.util.List<Object> tags;   // 应该 List<String>（★ 数组元素类型完全丢失）
> private java.util.List<Object> items;  // 应该 List<OrderItem>
> ```
>
> **关键事实**：`electron/openapi.js`（639 行）**已经**支持 `$ref` / `allOf` / `oneOf` /
> `anyOf` / `enum` / `items` / `servers` / `requestBody` / `responses` / Swagger 2.0；
> 缺的是 `discriminator` / `nullable` / `format` / `securitySchemes` / 跨文件 `$ref`。
> 也就是说**信息在库里，只是没流到代码生成**。
>
> 如果以后要做，按这个顺序（用户已表示暂不做）：
> 1. 让 POJO / Pydantic 生成器**直接吃 `reqSchema` / `respSchema`**，跳过 JSON 样例 ——
>    这一步同时消灭「OpenAPI 导入完还得手粘一份 JSON 样例」这个重复劳动；
> 2. 补 `nullable` / `format` → 各语言类型的映射表（openapi-generator 的映射表可以照抄）；
> 3. `discriminator` 先不做（测试工具里多态很少见）。
>
> 另一个更便宜的用法：拿 openapi-generator **当对照物** —— 同一份 OpenAPI，
> 它生成一份模型、我们生成一份，逐字段比对类型；差在哪就是短板。这种对照可以写进
> `scripts/test-*.cjs` 当回归，不需要联网、不需要它的运行时。

**一、接口身份判据（新文件 `shared/apiIdentity.js`）**
- 身份 = `METHOD + pathname`，**丢掉 host、query、hash**。
- 为什么丢掉 host：测试工具的核心场景是「同一接口多环境」，
  `test./staging.` 的 `/api/order` 是同一个人；算进 host 就得换环境重录一遍。
  代价是两个不同服务但路径相同会被判成同一个 —— 冲突提示里显示完整 URL 让用户判断。
- 为什么丢掉 query：`?page=1/2` 是参数不是身份，否则分页接口会导出一堆重复。
- **不做路径参数归一**（`/order/123` ≠ `/order/456`）：把 `/v1/2024/report` 里的 2024
  猜成 id 会误判，而误判的后果是**覆盖用户数据**。宁可多一条。
- pathname 做 `decodeURIComponent`：`/订单/列表` 和 `/%E8%AE%A2%E5%8D%95` 要归一，
  否则同一个接口判成两个。解码失败静默保持原样（路径里可能有孤立 `%`）。

**二、curl 批量切分（`shared/curl.js` 加 `splitCurlCommands` / `parseCurlBatch`）**
- 字符级扫描而不是正则 split：`curl` 会出现在 URL 参数（`?q=curl`）、body、header 里。
- 切分点只在**引号外**：行首 `curl` / `;` / `&&` / `||`。
  一行以 `\` 或 `^` 结尾算续行，不切。
- 杂行（非 curl 的零散行）会被并进**上一条**命令 —— 有意的宽容，
  DevTools 复制时常带注释或折行残留，严格切会把它们也当错误报出来，反而吵。

**三、🔴 顺手修了一个真 bug：parseCurl 对「没有 URL」返回 ok:true**
- 以前 `curl -X POST` / `curl -H 'x: 1'` 都算解析成功，`url` 是空串。
- 单条导入会生成一条**没有地址的记录**；批量导入更糟，一次塞进好几条空记录。
- 现在明确判 `ok:false` 并说明「没解析出接口地址」。
- 📌 这个 bug 批量导入之前就存在，只是单条时用户看得见空地址会自己改；批量时看不见。

**四、多选删除（`CollectionPage` + `records:removeMany`）**
- 表格加 `rowSelection`（只在有数据时给，空列表摆复选框像「有东西没显示出来」）。
- 选中后工具条出现批量操作条；按钮**只在选中时出现**（删是不可逆操作，藏起来比摆着更容易看清在删什么）。
- 走**批量通道**而不是循环调单条：选 100 条 = 100 次 IPC 往返 + 100 次写盘，界面会卡。
  主进程一个事务，中途失败整体回滚。
- `removed` 计的是**真实改动行数**：选的里面有的已经被删过了，会如实说「N 条之前就删过了」。
- `loadAll` 之后按当前列表过滤 `picked`：数据换了一批，选中但已不存在的 id 要清掉，
  否则「已选 3 条」是谎话。

**五、冲突处理（不自动覆盖）**
- 每条冲突单独给三个选项：跳过（默认）/ 覆盖 / 都留（名称加 `-2`）。
- 默认「跳过」是因为覆盖**不可逆**（冲掉手改的备注/模块，没有撤销）。
- 冲突查询失败**不拦导入**：退化成「全当新接口」，用户顶多多一条，
  比「因为查不了冲突就整批不许导」合理。

**六、测试**：unit 69 → **70 套件**，6210 → **6274 项**。
- 新增 `test-api-identity.cjs`（34 项）：归一化边界逐条钉住，包括「不同 host 判同一个」是有意设计。
- `test-curl.cjs` 47 → 77 项：切分正例/反例、缺 URL 判失败、parseCurlBatch 的部分失败。
- 子代理新增 `test-record-batch.cjs`（51 项）：批量删除的事务性与计数、冲突查询的索引与边界。

**七、验证时我自己踩的三个坑（都是「验证方法错」而不是代码错）**
1. 想按列表**位置**取 id 去删，默认了「返回顺序 = 创建顺序」，实际按 updated_at 倒序 ——
   后面「冲突该命中/不该命中」全部反了。改成按 title 找 id。
2. 用 `.ant-checkbox-input` 定位行勾选框，先匹配到表头的「全选」。改用 aria-label。
3. 在同一个弹窗里连续 `fill` 让 antd TextArea 因 rows 变化重渲染，节点被换掉后定位悬空。
   改成「每条场景独立打开一次」。

**v0.74.6 的行为变化（用户问「基类和配置读取器是否重复」引出的三处修正）**：

用户的疑问：playwright 测试基类和配置读取器功能上是否重复？
**结论是不重复** —— 基类管对象生命周期（playwright/browser/context/page 的创建与释放），
Config 管数据访问（读 YAML、按点号取值），基类**依赖** Config 是正当依赖。
但顺着这个疑问挖到三个真问题，都修了。

**一、`Config.load()` 会静默覆盖用户显式指定的配置（真 bug，v0.74.4 引入）**
- 原实现每次都重新读文件。于是：
  `Config.load("config-staging.yaml")` → 之后 `new DbHelper()`
  → DbHelper 构造函数里调无参 `Config.load()` → 走 `-DconfigFile`/`config.yaml`
  → **把 staging 覆盖掉**，而且没有任何提示。
- 修法：无参调用**幂等**（已加载过直接返回）；**显式传名字时仍强制重读**
  （那是调用方的明确意图，不能替它忽略）。
- 这条也是「幂等 ≠ 只读一次」的边界：只在无参分支短路。

**二、登录辅助自己不 load（隐患）**
- 它假设调用方已经 load 过。但 `LoginHelper.login(page)` 完全可能被单独调用，
  那时配置是空的 → 所有 get() 走默认值 → 选择器变成猜的值 → 跑到一半才失败。
- 修法：Java / Python 两边都补一次（幂等后无害）。

**三、slowMo 走命令行，headless/timeoutMs 走配置（不一致）**
- 同一个类的三个启动参数分居两处：想调慢一点，用户不知道该改配置文件还是命令行。
- 修法：给 configBlocks 的 browser 段**补上 `browser.slowMo`**（默认 0，CI 不拖慢），
  基类改成 `Config.getInt("browser.slowMo", 0)`。三个参数口径统一。
- ⚠️ 这推翻了 gen 子代理当初的一条断言（「不许发明配置里没有的 browser.slowMo」）。
  那条断言当时是对的 —— 现在键补上了，语义从「不许读」变成「读之前必须先有键」，
  断言跟着翻转并在注释里写清了为什么改。
- 关闭开关那一支**保持 `System.getProperty("slowMo","500")` 不变** —— 那一支本来就不读配置。

**四、测试**：`test-config-gen.cjs` 131 → 143 项。新增 12 条守这三处：
幂等的两个分支（无参短路 / 有参强制重读）、登录辅助两边都 load、
slowMo 读配置且三个参数齐、配置块真的有 slowMo 字段且默认 0、slowMo 会写进 YAML。

**五、留白**
- 基类里 `Config.load()` 仍在 `@BeforeClass`，没有做成「第一次 get 时自动 load」的 lazy 模式。
  现在靠幂等 + 各处显式调一次来保证，够用但不够优雅；改成 lazy 要动 Config 的每个取值方法，
  收益是「调用方彻底不用关心时机」，适合以后单独一版做。

**v0.74.5 的行为变化（修「代码生成 → 新建配置」跳转报未知页面 + Route 类型收口）**：

🔴 **用户实测**：在「代码生成」页打开「读取 config.yaml」开关后，点「＋新建配置」或「去生成」，
页面变成「未知页面：undefined」。

**一、根因：我把跳转字段写错了，而类型是 any 所以没人拦**
- 我写的是 `onNavigate({ kind: 'tool', tool: 'config' })` —— **两个字段都错**；
  正确的是 `{ type: 'tool', key: 'config' }`。
- 为什么编译器没报：`CodegenPageProps` 里写的是 `onNavigate?: (route: any) => void`。
  `any` 让类型检查形同虚设。
- 为什么我没发现：v0.74.3 验证这个开关时**只点了开关、没点跳转**。
  这是很典型的「验证了显示、没验证交互」——记在这里。

**二、修法：不只修那两行，把 Route 类型收口**
- 新建 `src/route.ts`：`Route` / `Focus` / `OnNavigate` 的**唯一事实源**。
  为什么从 App.tsx 搬出来：页面 import App.tsx 会形成 `App → 页面 → App` 循环依赖，
  类型放独立文件谁都能 import 且无副作用。
- App.tsx 改成从 `./route` import 并 re-export（老引用不用改）。
- **全项目 8 个页面/组件**的 `onNavigate?: (route: any)` 全部收紧成 `OnNavigate`：
  AllureArchive / CollectionPage / RecordDetail / Sidebar / CodeScanPage / JmxPage /
  ReportPage / ScriptGenPage。只改 CodegenPage 等于留 7 个同样的口子。
- 反向验证：把 `{ kind: 'tool', tool: 'config' }` 放回去，tsc 立刻报
  `TS2353: Object literal may only specify known properties, and 'kind' does not exist in type 'Route'`。
  **类型真的生效了**，不是又一个摆设。

**三、连带修的**
- `test-recycle.cjs` 有一条断言在 App.tsx 里找 `export type Route`，搬家后找不到 → 判红。
  改成「联合在 route.ts、switch 在 App.tsx」两边都看，并注明「只查一处会让断言在搬家那天静默失去意义」。

**四、测试**：`test-codegen-switch.cjs` 61 → 69 项。新增 8 条守这条链路：
- `src/route.ts` 导出 Route / OnNavigate、Route 用 `type` 判别字段；
- App.tsx 从 ./route 引入、不再本地定义；
- CodegenPage 的 onNavigate 是 OnNavigate 而不是 any；
- **跳转写的是 `{ type: 'tool', key: 'config' }` 且不含 `kind: 'tool'`**；
- 全项目扫一遍不许再有 `onNavigate?: (route: any)`（**先剥注释** —— 说明文字里举了这个错误写法当例子，
  不剥会把文档当违规，这个教训 test-detail-placeholder 里已经吃过一次）。

**五、教训（写给以后的自己）**
- 新增一个交互入口时，**验证必须包含「点它」这一步**。这次我只截了开关打开的样子就说「验证通过」，
  漏掉的正好是唯一会出错的那一步。
- 页面跳转的参数类型不该是 `any`。写 `any` 的那一刻就等于放弃了这类检查 ——
  而它的代价是用户点一下才发现。

**v0.74.4 的行为变化（P3 登录辅助 + P4 DB 工具 + 生成目标元数据收口）**：

第二批。用户确认「工程里没有现成的登录/查库封装」，所以生成的是**能直接跑的完整实现**，不是骨架。

**一、P3 登录辅助（`java-login-helper` / `python-login-helper`）**
- 新增配置块 `login`：loginPath / userSelector / passwordSelector / submitSelector /
  defaultAccount / successCheck。
- **为什么必须有这块**：登录辅助要有选择器才能真跑。没有就退化空壳 ——
  与其猜一个选择器让用户跑到一半失败，不如明确要求填。
- 产物提供两个入口：`login(page)`（用 config 里的默认账号）和 `login(page, "云服务器")`（显式指定用途名）。
- 找不到账号时**抛明确异常**（说明缺哪个 key），不是静默用空字符串继续跑。
- 只对「用途名」做 YAML 键，不做大小写/空格归一 —— 因为 configGen 生成的就是原样用途名，
  两边用同一套口径（归一一次就够，多归一反而对不上）。

**二、P4 DB 工具（`java-db-helper` / `python-db-helper`）**
- 配置块 `db` 新增 `driver`（mysql / sqlite，默认 mysql）。
- Java：`query` / `queryOne` / `update`，`PreparedStatement` 参数化（防注入），
  `implements AutoCloseable`（try-with-resources 不泄漏连接）。
  注释里给了 mysql-connector-j 与 sqlite-jdbc 的 Maven 坐标。
- Python：`query` / `query_one` / `execute`；MySQL 走 pymysql（缺依赖时给 pip 指引），
  SQLite 用内置 sqlite3（零依赖）。`execute` 有 commit/rollback。
- **不硬塞别的数据库**：只支持 mysql/sqlite，别的要在生成的类里改一行连接串 —— 注释写明了。
  做「万能驱动表」是养不完的。

**三、生成目标从 9 涨到 13**
- Java：api / model / page / base×4（基类 / 配置 / 登录 / DB）
- Python：api / model / page / base×3（配置 / 登录 / DB）
- 四个新目标都是 `kind: base` —— 不需要任何数据源，新建项目时先放这些。

**四、两个「顺手发现」的问题（都不在新功能里，是收口时撞出来的）**
- 🔴 **mockApi 的目标列表又漏了**：这是第二次（v0.74.1 漏过一次）。
  根因不是「忘了改」，而是**同一份事实存在两处**：`codegen.js` 的 TARGETS 和 `mockApi` 手写一份。
  现在抽成 `shared/codegenTargetMeta.js`（零依赖纯数据）：生成器从它填元数据，
  mockApi 直接返回它，测试断言「两边逐项一致」。**物理上不可能再漂。**
- 🔴 **目标下拉只显示 8 项**：antd Select 默认 `listHeight=256`，13 项装不下会虚拟滚动，
  分组标题被截在可视区外，用户以为新目标没生成。已调 `listHeight={480}`。

**五、javac 门禁又抓到一次（这次是门禁自己的盲区）**
- `java-login-helper` / `java-db-helper` 引用了 `Config`，但它们和 Config **同包**
  （都在 `com.test.base`），所以不需要 import —— 而门禁是**单文件编译**，
  javac 看不到同包的另一个文件，于是报 `cannot find symbol: Config` 判 product 错误。
- 修法：给门禁加一条**有边界**的同包兄弟类豁免 —— 白名单只有
  `Config / BaseTest / LoginHelper / DbHelper`（全部由本项目生成），
  且要求源码里**确实没有** import 它（同包才不需要 import；真写了 import 说明包名算错，仍判红）。

**六、测试**：unit 仍 68 套件，项数 5879 → 5927。
- `test-codegen-switch.cjs` 31 → 61 项：新增元数据一致性（key 集合 + 逐项 label/lang/kind/desc）、
  mockApi 引用检查、四个新目标的产物特征、开关关闭时的「依赖配置」警告。

**七、留白**
- P3/P4 只做了「能跑的最小实现」：没有失败重试、没有截图、没有多账号轮换。
  这些属于用例编排层，不适合塞进辅助类。
- 账号自动带入「登录页元素」的选择器来源（现在要手填）—— 可以从「页面元素」集合按名称猜，
  但猜错比不猜更糟，暂不做。

**v0.74.3 的行为变化（代码生成添加「是否读配置」开关 + 配置台账 + 一套代码切环境）**：

起因：v0.74.1 把 java-restassured / python-pytest 改成**强制**读配置，等于给所有人生成的代码
都塞了一个外部依赖（Config / config_loader）。但很多人只想先拿到能跑的骨架，配置那套还没建。
用户拍板做成开关。**本批为「第一批」的前四项（P0/P1 + 开关 + 台账），P3/P4（登录辅助 / DB 工具）未做。**

**一、开关（CodegenPage 顶部工具条下方单独一行）**
- 默认**关闭**：生成的代码与 v0.74.0 逐字一致，不出现 Config / config_loader，地址走
  `System.getProperty("baseUrl", "http://localhost:8080")` / `BASE_URL = "..."`。
- 打开：代码读配置，可选「用哪一份」（下拉来自配置台账）+「＋新建配置」跳转。
- 开关文案两态说清后果，避免用户不知道为什么代码里突然多了个类。

**二、配置台账（v10 迁移，数据层由 ledger 子代理完成）**
- 新表 `config_outputs`（filename 唯一 / env_name / language / block_keys / saved_path）。
- 为什么要它：代码生成页的「选择已有配置」必须有数据源，而 `config:save` 原来只写文件不记账。
- 三处建表兜底（init / clearLocalData / restoreFrom）都补了，和 run_cases、codegen_outputs 同位置。
- 通道 128 → 130（`config:outputs` / `config:outputs:remove`）。
- ⚠️ **同名 upsert 采用「空值不覆盖已有值」**而不是整行覆盖：`config:save` 允许不带元数据，
  整行覆盖会把上次记的环境名抹成空。

**三、P0：一套代码切环境（configFile 真的被消费）**
- `Config.java` 无参 `load()` 的查找顺序：`-DconfigFile` → classpath:config.yaml → 工作目录。
  指定的文件读不到会**回落 config.yaml**（避免文件名手滑 → 全走默认值的沉默失败）。
- `config_loader.py` 同理：`CONFIG_FILE` 环境变量 → config.yaml → 任意 config-*.yaml。
- 生成时选了具体配置文件名，会以**默认值**形态写进产物：
  `Config.load(System.getProperty("configFile", "config-test.yaml"))` —— 运行期仍可覆盖。
- 未选时产物与之前一字不差（还是 `Config.load()`），不额外加 `import os`。
- 文件名过白名单（单段 .yaml/.yml、禁 `..` 和分隔符），非法整份生成失败而不是写进字符串字面量。

**四、P1：playwright 基类读配置**
- 打开开关：`Config.load()` → `setHeadless(Config.getBool("browser.headless", false))`，
  `context.setDefaultTimeout(Config.getInt("browser.timeoutMs", 30000))`。
- ⚠️ `LaunchOptions` 上没有 `setDefaultTimeout`（硬塞会编译不过），所以落在 context 上。
- ⚠️ **没有发明 `browser.slowMo` 这个配置键** —— configBlocks 的 browser 段只有
  name/headless/timeoutMs/viewport/retry。true 分支里 slowMo 默认 0（CI 友好）+ 保留
  `-DslowMo=500` 调试覆盖，注释写清了为什么它不是配置项。
- 关闭开关：`System.getProperty("headless", "false")` 原样，与旧行为逐字一致。

**五、这一版修的两个真问题（都是子代理报上来的，不是我自己看出来的）**
- 🔴 **IPC 没转发新字段**（gen 报）：`codegen:preview` / `codegen:save` 构造 `input` 时漏了
  `useConfig` / `configFile`。后果是「界面显示开、生成器按关出代码」，而直接调 `generate()`
  的单元测试全绿 —— 因为它们绕过 IPC。已在两处都补上，并加了端到端断言守着。
- 🔴 **生成类缺 Config 的 import**（gen 报）：`javaPackageOf` 让接口测试类落 `com.test.api`、
  配置读取器落 `com.test.base` —— **不同包**，模板里只写 `Config.get()` 不 import →
  javac 报 `cannot find symbol`。现在按用户填的基包算出 `configPkg`，模板里
  `if (useConfig && configPkg !== pkg) import <configPkg>.Config;`（基类同包不 import）。
  📌 **为什么门禁一直抓不到**：`test-generated-syntax` 判断「缺 import」靠 `importCorroborates`，
  而接口模板有 `import static org.testng.Assert.*;` —— 通配 import 让「缺外部依赖」与
  「缺 import」的判定一律放过。这是门禁的已知盲区，记在这里。

**六、测试**：unit 67 → **68 套件**。
- 数据层新增 `test-config-ledger.cjs`（72 项，ledger 做）。
- 链路新增 `test-codegen-switch.cjs`（31 项）：**把 IPC handler 真的注册起来跑一遍**，
  覆盖双分支 / Config import / 包名联动 / configFile 默认值形态 / 非法文件名 / 严格布尔。
  这一条最重要：只测 `generate()` 发现不了 IPC 漏字段。

**七、留白（下一批）**
- P3 账号 → 生成登录辅助；P4 DB → 生成查库工具。
- gen 建议的「Config 放哪个包」策略需要单独定（固定包 vs 按基包算，现在按基包算）。

**v0.74.2 的行为变化（测试配置页两个布局坑：开关被拉伸、URL 输入框太窄）**：

用户反馈：「这个监听器开关好大一串，好像所有开关类按钮都是这样」。

**一、开关被拉成一根横条**
- 实测：`.config-field` 是 `flex-direction: column`，默认 `align-items: stretch`，
  于是 antd 的 Switch（本该 **28×16**）被横向拉到和字段一样宽（**190×16**），
  看起来是一根红色/紫色横条，完全不像开关。
- 修法：`.config-field > .ant-switch { align-self: flex-start; flex: none; }`
- ⚠️ **只加在 .config-field 作用域内**：全项目逐个量过 ——
  设置页 42×21、工具箱 28×16、记录表单在行内 span 里，都正常，
  全局改 `.ant-switch` 反而可能影响别处的对齐。
- 📌 开关颜色跟随主题（`--primary`）：用户截图是红的，因为他把主题切成了红色，不是 bug。

**二、顺手修掉的：URL 输入框太窄**
- 左栏 420px 分两列后每列只剩 ~190px，`https://test.asset.local/admin` 连 placeholder 都显示不全，
  填的时候基本看不见自己在输什么。
- 修法：字段定义加 `wide: true`（根地址 / 接口前缀），配置页按 `wide || list || accountRefs` 决定占整行。

**三、测试**：`test-config-gen` 扩到 101 项。
新增 4 条守着这两处：Switch 的 `align-self/flex` 不被删、根地址字段有 `wide`、配置页按 wide 算类名。

**v0.74.1 的行为变化（第二阶段：账号自动带入 + 生成的代码改成读配置）**：

v0.74.0 只做了「产出 config.yaml」，测试类里的地址仍是硬编码。这一版把它接通。

**一、账号从「网站管理」自动带入**
- 配置页「测试账号」块现在真读 sites 集合：站点名 / 用途 / 账号 / 角色 / 是否默认，可勾选、有全选清空。
- ⚠️ **不读密码**：配置里密码永远是 `${ACCOUNT_xxx}` 占位符。读明文既没必要也不安全。
- ⚠️ `data.accounts` 有**两种形态**（数组 / JSON 字符串），`readSiteAccounts` 两种都吃 ——
  v0.73.4 就在这上面栽过一次（`String(raw)` 把数组变成 `"[object Object],..."`）。

**二、新增两个生成目标（kind=base，不需要数据源）**
- `java-config` → `Config.java`：SnakeYAML 读 YAML，`get / getInt / getBool` 三个取值口，
  读不到配置文件时回落默认值（单跑一个用例也能跑起来）。
- `python-config` → `config_loader.py`：`load / get / get_int / get_bool`，缺 pyyaml 时给 pip 指引。
- 两个都写在注释里说明了「依赖要自己加」（Maven/Gradle 片段直接可抄）。

**三、现有模板改成读配置**
- Java REST Assured：`System.getProperty("baseUrl", "http://localhost:8080")` →
  `Config.load(); RestAssured.baseURI = Config.get("env.baseUrl", "http://localhost:8080");`
- Python pytest：`BASE_URL = "http://localhost:8080"` → `load_config(); BASE_URL = cfg_get("env.baseUrl", ...)`
- **保留了默认值兜底**：读不到配置文件不会崩，行为对「只想跑单个方法」的场景仍然友好。

**四、这一版暴露出的两个真问题（都是测试抓到的）**
- 🔴 **`Config.java` 编译不过**：`path.split("\\.")` 的转义层级差一层，
  生成出来是 `"\."`，javac 报 `illegal escape character`。**是 test-generated-syntax 抓到的**，
  不是我自己看出来的 —— 这条门禁的价值就在这儿。
  （模板字符串里要写 4 个反斜杠才能让 Java 拿到 2 个。）
- 🔴 **javac 门禁误判**：`org.yaml.snakeyaml` 不在 `EXTERNAL_PACKAGES` 白名单里，
  于是「缺 jar」被判成「产物缺 import」的 product 错误。已补进白名单。

**五、连带更新的断言（新增目标必然波及）**
- `test-codegen`：目标 7 → 9，排序断言变成 Java 5 个 / Python 4 个（base 在各自组末尾）。
- `test-elements`：Java 组 4 → 5、Python 组 3 → 4、分组总数 7 → 9。
- 这类「硬编码数量」的断言每次加功能都要跟着改，是已知噪音；但改成「>= N」会失去守护意义，所以保持精确。

**六、注意（给以后的人）**
- 生成的测试类现在**依赖** `Config` / `config_loader`。用户如果只生成了测试类、没生成读取器，会编译失败。
  注释里已经写明；UI 上还没有强制提示（可以考虑在代码生成页加一条提醒）。
- 「先用哪个」有顺序：**先读配置器，再测试类**。这点和多接口场景无关，但新人容易搞反。

**v0.74.0 的行为变化（新增「测试配置」页：按积木拼出 config.yaml 与 testng.xml）**：

用户需求：生成 UI/接口自动化需要的 yaml 配置与 testNG 配置，能按积木块（数据库连接、配置 URL 等）添加所需。
**第一阶段只做生成，不改现有代码模板**（第二阶段的「让生成的代码读配置」另开一版）。

**一、调研结论：这不是「导出已有数据」，而是「新建配置数据」**
- 环境 URL ✅ 已有（网站管理的 url/env）；账号 ✅ 已有（accounts，密码 DPAPI 加密）；
- **数据库连接 ❌ 完全没有**（SQL 片段只存了个库名 `test_order`，没有 host/port/user/password）；
- **「生成过哪些测试类」❌ 没有台账** —— 所以 testng.xml 的 `<class>` 此前无数据来源。

**二、密码策略：只出环境变量占位符（用户选定方案 B）**
- `secret` 类字段**永远不输出真实值**，只出 `${ENV_NAME}`；调用方就算把明文传进来也会被忽略
  （configGen 里这一层是兜底，不依赖 UI 正确性）。
- 中文用途名转不出 ASCII 时用账号名兜底：`管理员` → `ACCOUNT_ADMIN`、`云服务器` → `ACCOUNT_13456686126`
  （不兜底会生成 `${ACCOUNT_}` 这种看不出是谁、还会互相撞车的名字）。
- 占位符**不加引号**：`password: ${DB_PASSWORD}` 本身就是合法 YAML plain scalar，
  Spring 占位符替换也认裸值。

**三、YAML 结构：一份文件 = 一个环境（meta / env / db / accounts / browser / report / variables）**
- 为什么不分「按语言」：一份配置被 Java 和 Python 同时读，改语言不用重填；
  语言差异只体现在读取入口（`Config.get("env.baseUrl")` / `config["env"]["baseUrl"]`）。
- 手写 YAML 而不是用 js-yaml 序列化，三个理由：**要加注释**（密码占位符提示最关键）、
  **键顺序跟着积木走**、**占位符不能被引号包起来**。
- 标量转义集中在 `yamlScalar`：`0001` 保持字符串、`yes/no` 加引号、数字/布尔不退化。

**四、testng.xml：从台账 + 扫目录拿类名，不靠手输**
- 用户选 B+C 一起做：生成时自动记台账，另加「扫描 Java 目录」把用户自己写的 `*Test.java` 收进来。
- 一条类名打错就是 ClassNotFound，而这个错**要到运行时才出现**，IDE 里那个类看着好好的 ——
  所以类名一律来自台账/扫描，且有 `isValidClassName` 守卫。
- 常用配置都配上：suite 名、`parallel` + `thread-count`（上限 64，防填 9999 拖死机器）、
  `<parameter>`（env / configFile）、Allure 监听器、`verbose`。
- XML 转义自己处理（`xmlEscape`）：参数值里的 `&` 不转义会产出非法 XML，而且**生成时不报错**，
  是 TestNG 解析时才炸。

**五、数据层：新增 v9 迁移**
- 新表 `codegen_outputs`（fqn 唯一 / class_name / package_name / language / target / source / source_name）。
- `package_name NOT NULL DEFAULT 空串`：SQLite 里 NULL 互不相等，允许 NULL 会让唯一索引形同虚设。
- 和 `run_cases` 一样在**三处**都要建表（init / clearLocalData / restoreFrom）——
  那两条路径不走 migrate()，少了就「写着写着表没了」。

**六、新增 IPC（127 → 128 通道）**
- `codegen:outputs` / `codegen:outputs:remove` / `codegen:scanJava` / `config:save`。
- 为什么另开 `config:save` 而不复用 `codegen:save`：后者按 targetKey 校验扩展名（只收 .java/.py），
  放宽它等于让「代码生成」也能写出任意后缀。新通道只允许 .yaml/.yml/.xml。
- `codegen:scanJava` 有深度 8 / 文件 2000 / 单文件 512KB 上限，且只收 `*Test.java`，选到 C:\ 也不会全盘递归。

**七、踩到的坑（我自己犯的，记下来）**
- 往 `migrations.js` 插入 DDL 时把 `/**` 吃掉了，导致后面的注释块变成裸代码 →
  `SyntaxError: Unexpected token "*"`。教训：**用注释块当 edit 锚点时要保留完整结构**。
- 测试断言 `TOOLS 自动化组有 5 个` / `SCHEMA_VERSION === 8` 这类硬编码数量，加功能就要跟着改。
  前者的改成 6 是对的；后者改成 `>= 8`（精确版本归 test-migrate 守），避免以后每加一张表都要动它。

**八、UI**
- 新工具页「测试配置」（自动化组第 6 个），左边勾积木 + 填值，右边同屏预览 config.yaml 与 testng.xml ——
  「改一个值立刻能看到」才是这个页面的价值，所以不做「填完再点预览」的两步。
- 勾了某块但必填没填时会明确提示「YAML 里不会出现 db 段」，否则用户以为功能坏了。
- 时间戳用**本地时间**（原来用 toISOString 会写早 8 小时的值，用户以为文件是旧的）。

**九、测试**：新增 `scripts/test-config-gen.cjs`（73 项），unit 档 65 → 66 套件。
重点断言：**明文密码绝不出现在产物里**、产物能被 js-yaml 读回且类型不退化、
XML 标签成对、类名校验、台账唯一索引、preload/mockApi 四处契约对齐。

**v0.73.6 的行为变化（安装器：编译期契约断言 + 守卫测试 + 静默安装前提）**：

起因：用户让我读 GitHub 上的 snow-shot（Rust + Qt 原生应用）看安装器逻辑。
结论是**它大部分东西我们早就做了**（进程检测、覆盖提示、卸载选删数据、图标缓存），
真正值得抄的是三条，都落在这一版。

**一、编译期契约断言（借鉴 SnowShotInstaller.cmake）**
- snow-shot 每替换一处 CPack 模板前都检查原文片段在不在，不在就 `FATAL_ERROR` ——
  **宁可打包失败，也不产出「看起来能装但关键钩子没生效」的安装包**。
- 我们是反过来的：`build/installer.nsh` 380 行依赖 electron-builder 至少 5 处内部细节
  （模板行号、宏插入位置、installSection 的 SetDetailsPrint），**全是编译期零检查的口头约定**。
- 现在加了 `SnowAssertRequiredDefines` / `SnowAssertUpstreamMacros`：
  缺 `APP_EXECUTABLE_FILENAME` / `PRODUCT_FILENAME` / `INSTALL_REGISTRY_KEY` /
  `BUILD_RESOURCES_DIR` 等任何一个 → `!error` 直接编译失败，消息指明哪条契约破了。
- ⚠️ 断言写在**宏内部**而不是文件顶部：本文件被 include 在模板之前，那时部分 define 还没落地；
  宏是 `!insertmacro` 展开的，那时一切就绪。

**二、安装器守卫测试（借鉴它的 installer_*_tests.nsi）**
- 新增 `scripts/test-installer-nsh.cjs`（28 项，已登记进 suites.cjs，unit 档 64 → 65 套件）。
- 它守的是「一旦静默失效就会造成真实后果」的几条：
  · 五个 electron-builder 钩子宏都在；
  · 编译期断言没被删；
  · **安装路径里每个 MessageBox 都有 IfSilent 分支**（静默安装被弹窗卡死 = 用户看到「点了没反应」）；
  · MessageBox 都带 `/SD` 默认值；
  · 进程检测用 `find` 退出码而不是本地化文案（硬编码中文/英文会在另一种语言系统上 100% 误判）；
  · 杀进程后有循环确认（Electron 多个子进程）；
  · `$DeleteUserData` 初始为 0、只有 == "1" 才删、删的是数据目录不是 `$INSTDIR`。

**三、静默安装的前提（为后续「无缝升级」铺路）**
- 给安装路径的两个 MessageBox 都加了 `IfSilent` + `/SD`：
  · 进程检测：静默 → 直接 `taskkill` 并循环确认（`doKillApp`）；
  · 覆盖提示：静默 → 跳过（更新本来就是覆盖安装，没人可问）。
- **没有这一步，应用内更新调 `/S` 会卡在弹窗上永远装不完。**

**四、卸载边界（第③条，做了务实版）**
- 卸载器最后一步是 electron-builder 的 `RMDir /r $INSTDIR`（整目录递归删）。
- **没有实现 snow-shot 那套完整 OwnedCleanup**（记录文件清单只删清单内的），原因写在代码里：
  perMachine 装到 Program Files，普通用户写不进去，目录里基本只有我们自己的文件，
  做半套假实现不如把边界说清楚。
- 现在：卸载页明确写「安装目录会被整个删除，请不要在里面存放自己的文件」，
  并在 `customUnInstall` 里先清掉自己创建的 `app-*.ico`。
- 📌 等真的改成 perUser（`%LOCALAPPDATA%\Programs`，用户可写），「只删自己的」才成为真需求。

**顺带澄清一个查证结果**：snow-shot 的 `SetCompressorDictSize 32` **解决不了**我们这边
`makensis: error creating mmap` 的失败。electron-builder 用的是 `SetCompressor zlib` 且明确不用 solid；
我们的失败根因是「118 MB 的 .nsis.7z 要嵌进 exe，makensis 需映射 135 MB 连续内存」，
改压缩参数无效，那是内存/环境问题（用户侧能打包成功即为证）。

**v0.73.5 的行为变化（去掉选项保存按钮 + 点账号即复制）**：
- 🔴 **去掉选项配置里的「保存」按钮**（用户要求）。v0.73.4 已经把添加/删除做成即时落盘，
  再留个按钮反而让人以为「不点就不生效」。但去掉之前必须先补齐两条**只改本地 state** 的路径，
  否则会静默丢改动：
  · 环境改名 → `onBlur` 落盘（敲每个字都写会产出一串碎词）；
  · 环境改颜色 → `onChange` 立即落盘（选颜色是一次性动作）；
  · 接口模块 / 页面项目的改名 → 同样 `onBlur` 落盘。
- 顺带删掉已经没人调用的 `save()`（它唯一的独特行为是 `applyAll()`，而那个现在是有害的 ——
  会覆盖用户正在编辑的其它选项组）。留着会让维护者以为还有「手动保存」这条路。
- 🔴 **点账号文字即复制**（用户要求：点 admin 就复制，配合复制密码更顺手）：
  只读列表里账号文字变成可点元素，`role="button"` + `tabIndex=0` + Enter/Space 可触发（键盘可达）。
- ⚠️ **复制账号与复制密码共用同一套定时清空机制**（用户指出）：
  两者都传 `secret=true` → 主进程 30 秒后清空剪贴板。
  主进程的实现有个好细节：**只有剪贴板内容仍等于当初复制的值时才清**，
  所以不会误清你后来复制的别的东西。清空时长在「设置 → 行为与安全 → 剪贴板」可调，一处生效两处。
- 📌 **账号顺序有实际语义**（供后续排序讨论）：
  详情页「打开地址」选账号的逻辑是 `find(默认账号) || list[0]` ——
  没设默认时，**第一个账号就是被用的那个**。所以排序若要支持，应该改**数据顺序**而不是只改渲染顺序，
  否则「看到的第一条」和「实际会用的那条」会不一致。

**v0.73.4 的行为变化（账号列表列宽 + 自定义标签/角色不进选项表 + 设置里添加不保存）**：

用户一次报了三个问题，排查后发现是**四个**独立根因 —— 其中两个是「同一类问题只修一处」的重犯。

**一、账号列表列宽（用户报）**
- 现象：`云服务 / 器`、`13456686 / 126` 都被挤断行。
- 修法：「用途」和「账号」**合并成一列**（40%），密码 5% / 角色 16% / 默认 7%，
  `th` 加 `nowrap`（「默认」不再竖排）。11 位手机号 + 四字用途在同一行显示完整。
- 顺手发现并修掉一个**真 bug**：`data.accounts` 在库里是**数组**，
  而 `AccountsEditor` 只认 JSON 字符串，详情页却写 `String(raw)` →
  变成 `"[object Object],[object Object]"` → 解析失败 → **账号列表永远显示「—」**。
  编辑页（RecordForm）早就做了这层转换，详情页漏了。

**二、自定义标签不进选项表（用户报）**
- 现象：账号 A 加自定义标签并保存，账号 B 的标签候选里没有，刷新重进也没有。
- 根因：`Select mode="tags"` 只把新值存进**当前账号那一行**的 tags 字段，
  从来没进过「设置 → 选项配置 → 标签」那张表。
- 修法：`rememberOption(key, values)`（**参数化**，标签和角色共用一套）：
  新值 → `appendOptionValue` 追加进选项集 → `api.saveOptions` 落盘 →
  `mergeOptionCache` 同步进程内缓存。

**三、角色字段也有同一问题（用户第二轮补充）**
- 角色原来是 `mode="multiple"` —— **只能从现有选项里勾，根本没法输入新角色**。
- 改成 `mode="tags"` + 同一条 `rememberOption('role', ...)` 通道。
- ⚠️ 这里没有给角色另写一份逻辑：两个字段本来用法一样，区别对待只会让下次再漏一个。

**四、设置里「添加」不保存（用户复现路径：「设置添加角色 → 回去编辑 → 复现问题」）**
- 根因：`OptionEditor` 的 `添加` 只 `setList`（本地 state），`保存` 才 `api.saveOptions`。
  而保存按钮在每组右上角、离输入框很远 —— 列表里已经出现新角色了，
  用户当然以为已生效，结果回编辑页看不到。
- 修法：新增 `persist(key, items, label)`，**添加和删除都立即落盘** + `invalidateOptions()`；
  保存按钮保留（幂等）。
- ⚠️ `persist` **故意不调 `applyAll()`**：那会重新读全部选项，把用户正在编辑、
  还没保存的其它选项组（比如刚调了一半的环境颜色）一起覆盖掉。

**五、骨架屏「拖影」的真正原因（用户指出上一版判断不完整）**
- v0.73.3 的判断（「加载太快所以闪」）只对了一半 —— 用户说首次安装/首次使用仍会闪。
- 真正原因有两个，第二个才是「拖影」这个词的来源：
  1. 首次确实慢（建库 / 迁移检查 / 首次 IPC），180ms 阈值挡不住 → **提到 400ms**，
     并收成常量 `SKELETON_DELAY_MS`（三页面共用，不再各写死数字）。
  2. `.loading-bar` 有 `skeleton-breathe` **无限呼吸动画**，且 `is-alt` 错开 `0.2s`，
     同一行几个 bar 的透明度不同步 → 视觉上就是横向残影。**动画已删除**，
     保留深浅两档静态占位。

**测试**：unit 5594 判定 / 5599 项全绿。新增断言覆盖：
详情页数组转换（并做反向验证：改回 `String(raw)` 必须变红）、
骨架无动画 + 常量存在、标签/角色共用 `rememberOption`、
`persist` 落盘且**不调 applyAll**、添加/删除/加环境都立即保存。

**v0.73.3 的行为变化（切侧栏骨架屏一闪而过 + test-data-safety 的 flaky）**：
- **用户反馈**：切换侧栏各目录时有「一闪而过的拖影」（截图是 5 行骨架条）。
- **根因不是渲染错了，是加载太快**：数据在本地 sql.js，一次 `records` 查询常 10ms 内返回，
  于是「骨架出现 → 立刻被数据/空态顶掉」。对毫秒级加载，显示加载态反而是负收益。
- 修法：`loading` 照常置 true（拦并发 / 置灰按钮都用它），
  但**只有它持续超过 180ms 才允许骨架出现**。快加载什么都不显示，慢加载仍有骨架。
- ⚠️ **不只修了报的那一处**：「有骨架但没延迟保护」的还有两个页面 ——
  这正是评审报告批评的「同一类问题只修一处」。三处统一：
  `CollectionPage`（集合）/ `CasePage`（用例）/ `JmxPage`（压测）。
- 🔴 **顺带修掉 `test-data-safety` 的 flaky（更重要）**：它在全量跑里约一半概率失败，
  而 `dist:installer` 会跑 `npm test` —— 等于用户的**打包会随机失败**。
  根因是乐观锁测试的写法：`get()` 读到 T0 后立刻 `save()`（写入 T1），
  再拿 T0 当基线期望冲突；而 `updated_at` 是 `Date.now()` **毫秒精度**，
  T1 === T0 时判不出冲突 → 后 3 条断言连锁失败（其中一条读 `conflict.current.data` 直接崩套件）。
  修法：在 `get()` 之后、第一次 `save()` **之前**等 3ms，保证 T1 > T0。
  ⚠️ **位置很关键**：等在 save 之后没用 —— 第一次 save 可能已经和 get 同毫秒，基线根本没推进。
  修完连跑 6 次测试 + 2 次全量，全部稳定通过。
- 📌 **同时记录的局限（不在本次范围）**：乐观锁基于毫秒时间戳，
  **同一毫秒内的两次写入检测不到冲突**。手动操作碰不到，程序化连写才会；
  要彻底解决得换自增版本号（改 schema + 迁移）。

**v0.73.2 的行为变化（修「平台内更新不走系统代理」——这才是 v0.73.1 报错的真根因）**：
- 🔴 **实测定位到根因**（v0.73.1 只修了「怎么报错」，这版修「为什么失败」）：
  · 直连 `latest.yml` → **ETIMEDOUT**；
  · 走系统代理 `127.0.0.1:7897`（HKCU Internet Settings 里 `ProxyEnable=1`）→ **HTTP 302 ✓**。
  也就是说：**系统有代理、浏览器走代理能通、Electron 的 `net` 没走**。
  而 `latest.yml` 的地址会 302 到 `release-assets.githubusercontent.com`，
  那个域名直连基本不可达 —— 于是「能检查到新版本（github.com 部分可达），但取不到校验文件」。
- 修法：新增 `ensureProxy()`（幂等）+ `readWindowsProxy()`（只读注册表）：
  先问 Electron 的 `resolveProxy`，它说 DIRECT 但注册表里配了代理时，
  显式 `session.setProxy({proxyRules})` 补上。
  ⚠️ 挂在 **`netGet` 内部**而不是各个调用点：那里有三个调用方
  （取 latest.yml / 解析 Release 页面 / GitHub API），分散加容易漏一个，
  而漏掉任何一个都会表现成「更新失败」。
- `fetchLatestManifest` 丢网络类错误时，把**代理状态**一并说出来：
  没检测到代理 → 提示「需要代理就先开代理，或去 Releases 手动下」；
  已用代理仍失败 → 提示「检查代理是否放行 release-assets.githubusercontent.com」。
- ⚠️ 过程中我一度把旧 `netGet` 保留成 `__netGetLegacyRemoved` —— 那正是本文件反复批评的
  「同一逻辑两份实现」，已删掉，只留一份。
- `scripts/_stub-electron.cjs` 补了可观测的 `session` 桩（记录 setProxy 调用），
  `test-updater.cjs` 16 → 22 项：能读注册表 / Electron 说 DIRECT 会补设 / 规则一致 / 幂等。

**v0.73.1 的行为变化（修「在线更新报没有 sha512」的错误归因）**：
- 🔴 **用户实测报错**：「下载失败：没有拿到官方 latest.yml 的 sha512，无法校验安装包完整性，已拒绝下载」。
- **根因不在 sha512，也不在 latest.yml 的内容**（那个文件里有 sha512，实测 3 个附件 digest 全对）。
  真正失败的是**更早一步：取 latest.yml 本身**。它的下载地址会 302 到
  `release-assets.githubusercontent.com`，那个域名在部分网络下不可达，而 `github.com` 可达 ——
  所以现象是「能检查到新版本，但下载校验文件失败」。
  实测跳转链：`github.com`(302) → `release-assets.githubusercontent.com`(200)。
- 🔴 **代码层面的问题是错误归因**：`updater.checkUpdate()` 早就返回了
  `integrity: {ok, message}`，但前端**从来没读它** —— 用户只看到下载阶段的二手原因
  「没有 sha512」，看着像平台坏了。这和 v0.70.2 修的「:visible 报 not a valid selector」
  是同一类病：**把上游失败说成下游症状**。
- 修法（三处，都在 `src/pages/SettingsPage.tsx`）：
  1. 检查更新后，`integrity.ok=false` 时 toast 直接说「更新校验文件取不到：<原因>」；
  2. **点下载前先拦**：拿不到校验文件就停，并把真正原因 + 手动下载入口一起说清
     （不再让用户点下去、等一会儿、再收到一句看不懂的 sha512 报错）；
  3. 「发现新版本」区域在校验失败时显示黄框：原因 + 「可能是访问不了 GitHub 资源域名」
     + Releases 页面地址。
- ⚠️ `updater.js` 自 v0.43.0 起**没改过**，所以 0.72/0.73 的 update 逻辑是一样的；
  这版改的是「怎么说」，不是「怎么下」。真正的网络不可达平台修不了，但必须说清楚。
- `src/mockApi.ts` 的 `updateCheck` 补了 `integrity: {ok:true}`（预览模拟正常网络，
  否则一进设置页就挂一条警告；想看警告长什么样把 ok 改成 false）。

**v0.73.0 的行为变化（按 2026-11-29 代码评审报告修完 P0）**：

> 这一版的主线是「让测量工具和界面都说真话」。评审报告 21 项 P0 全部落地，
> unit 档从 5253 项涨到 5574 项 —— 多出来的主要是**负样本**（故意写错必须被抓）。

**一、测试与门禁（T1-T7, T11）**
- `test-generated-syntax.cjs` 加负样本：漏分号 / 裸全限定名 / 删 import / 少引号，每条必须 FAIL。
  以前它把**所有语义错误**都判成「缺依赖，属正常」，实测把 `given()` 改成不存在的标识符仍 PASS。
- `runner.cjs` 加了「零断言判红」：`!summary || summary.total === 0` → FAIL。
  以前 `0/0 passed` 和 `summary===null` 都算通过。
- `parseSummary` 能识别「（其中 N 项跳过）」，不再把跳过数吞成 0 谎报满分。
- `spawnSync` 后先判 `r.error`，归为 `infra` 失败单独计数（以前失败信息是空串）。
- ⚠️ **`test-gui-smoke` 从 unit 档挪到 env 档**：它要起 HTTP 服务 + 无头 chromium，
  而 unit 档的契约是「不设环境变量、干净机器也必须全绿」。两者矛盾时错的是分档不是套件。
  所以口径变成 **unit 64 / env 5 / 合计 69**。
- **出厂路径终于有门禁（T3）**：`dist` 和 `dist:installer` 现在串了
  `build:preview && npm test && electron-builder && npm run verify:asar` ——
  以前发给用户的包可以零测试出厂。
- `package.json` 里 30+ 个 `test:xxx` 逐套件脚本删掉，改成 `npm run test:one <套件>`（第二套注册表是漂移源）。

**二、数据层（D1-D6）**
- `persist()` 循环写满（`while(off < n)`），不再丢 `writeSync` 返回值；
  `rename` 前校验落盘大小 —— 磁盘满/杀软截断时不会把**语法合法但内容截断**的库换上去。
- 写盘前把旧库挪成 `data.db.prev`（不删除），启动 `integrity_check` 失败先试 `.prev`。
- 写盘失败不再是「只进 debug.log、界面说已保存」：有 `persistState` + 只读通道 + 界面红条。
- `list()` 返回 `truncated`，覆盖率不再拿 `LIMIT 5000` 当全集（以前会给出自信的错误百分比）。

**三、主进程与前端（M1 M2 F1 F2 A1 A3）**
- `jmx:save` 复用 codegen 那套「覆盖 / 另存 / 取消」三选，不再无声覆盖用户手改的 .jmx。
- `before-quit` 调 `runner.cancelAll()`（这个方法写了很久但**全仓零调用点**）。
- **集合页有错误态了（C1，唯一会诱发数据事故的一条）**：读库失败不再渲染成
  「还没有记录」+ 新增按钮 —— 那会让人以为数据没了、开始重复录入。
- JmxPage 详情加请求序号，修「抽屉标题是 B、内容是 A」的竞态。
- 接口详情「关联用例」可点击（数据层/IPC/消费端早就齐了，只差一次点击）。
- 接口记录 → 代码生成有入口（CodegenPage 接 `onNavigate`，不再是有进无出的单向汇）。

**四、显示与结构（U1 U2 A2 A4）**
- 抽 `src/components/PageHeader.tsx`，「自动化」5 页补上页标题（以前 20 个顶层页面 3 套页头骨架）。
- 9 处可点击 `div` 改成 `button` + 全局 `:focus-visible`（纯键盘用户以前无法筛选）。
- **一次性交接收敛成 `src/features/handoff/createSlot.ts`**（以前 2 套机制 × 4 份实现，
  现在三个 handoff 文件都只剩「钩子怎么写」这层业务，TTL 由 primitive 统一管）。
- **生产构建加 minify**：`dist/app.js` 4,619,169 → 1,944,127 字节（−58%）。
  同时产 `dist/meta.json`（每模块体积明细），体积预算超限时能直接打出「是谁变大的」。
  ⚠️ `dist/meta.json` 约 1.6MB，**不该进安装包** —— `package.json` 的 `build.files` 里有 `!dist/meta.json` 挡着。

**五、版本号为什么是 0.73 而不是 0.72.1**：
  这轮改动 86 个文件 +12142 行，且 0.72.0 已经发过 Release。
  应用内更新按版本号比较，同号不会提示更新 —— 必须新号。

**v0.72.0 的行为变化（OpenAPI 同步明细 + 页面元素与代码生成联动对齐）**：
- **OpenAPI 同步从「只报数」到「带原因」**：结果卡片多一个可展开区
  「没写进库的 N 条 · 点开看是哪几条、为什么」。四类都能说清：
  `dup`（文件里重复定义）/ `dupInBatch`（这一批里又出现）/ `invalid`（缺 method 或 url）/
  `unchanged`（内容没变）。新增 `stats.skippedList`（≤8 条）+ `skippedListTotal`（截断前总数）。
  ⚠️ `skippedListTotal` 是四类的**并集**，会大于页面上「跳过」格子的数字 ——
  所以 UI 文案写「没写进库的 N 条」而不是「跳过的 N 条」，别改成后者。
  ⚠️ `electron/ipc/ipc-misc.js` 必须把解析层的 `dupList` 传进 `syncApis`，
  否则 dup 类明细永远是空的（这 3 行容易在重构时被漏掉）。
- 🔴 **联动检查挖出两个真问题，都是 v0.66 的 raw（原生表达式）引入的**：
  1. **漏 import → 编译不过**：`hasRole` 只按 `mode === 'role'` 判断，
     但 raw 的代码里也可能写 `AriaRole.BUTTON` / `PlaywrightAssertions.assertThat(...)`。
     修法：改成扫**实际生成的代码**里出现哪些 Playwright 类（带 `\b` 词边界，
     `BrowserContext` 不会顺带 import `Browser`）。
     ⚠️ 同一处 bug 在 `shared/codegen.js`（POM）和 `shared/uiStepGen.js`（积木）**各有一份**，
     改一处等于没改 —— 这是本文件反复出现的模式（同一逻辑多份实现）。
  2. **raw 静默跨语言 → 语法错的代码**：raw 存的是整段代码（通常从 codegen 抄的 Java 写法），
     切 Python 时被原样输出，`.py` 里赫然是 `page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions()...)`。
     **语法错的代码比报错更糟**（报错至少让人停下来看）。
     不自动翻译（raw 就是整段直出，没有可靠翻译手段），改做：`generate()` 返回 `warnings`，
     CodegenPage 显示在**代码上方**（代码几百行，放下面等于没提示），Python 产物文件头也留一行注释。
- 定位代码本身**是对齐的**：生成器 / 编辑页预览 / POM 都走 `previewLocatorCode` 同一个函数。
  新增 `test-codegen-alignment.cjs`（17 项）用「逐字比对 POM 里的定位语句与 previewLocatorCode」守这条。
- 踩到一次 `run-unit` 的分档表自检：新套件没登记进 `scripts/lib/suites.cjs` 时**永远跑不到**，
  它会直接拒绝跑并告诉你哪个没登记 —— 这个自检很有用，别绕过。

**v0.71.0 的行为变化（详情页可一键复制单元素定位语句 + 语言切换）**：
- **用户痛点**：要复制单个元素的定位语句，以前得先进编辑页 → hover 定位值 → 在 tooltip 里划选文字。
  多一步不说，**tooltip 一移开就消失**，复制经常失手。
- 方案（用户拍板「看和复制合成一个控件」）：详情页元素表格的**定位值列末尾加一个复制图标**，
  图标 hover 时 tooltip 显示「将复制这一段：`page.locator("#username")`」，点一下即复制。
  一个控件同时解决「复制前确认」和「一键复制」，不用额外的 hover 预览区。
- **表级 Java / Python 切换**（用户要求）：详情页没有「当前生成目标」的上下文，
  但用户可能在维护 Python 项目，固定出 Java 语句没用。
  切换放在表头（一次切换影响整张表），不是每行一个 —— 520px 的表格塞不下每行下拉。
- **只出定位器，不带变量名**（用户明确要求）：
  `usernameInput = page.locator("#username")` 这种带了容易和代码里已有的冲突，贴过去还得手改。
- 实现复用 `shared/locatorModes` 的 `previewLocatorCode` —— 和编辑页悬停预览、代码生成器
  **同一个函数**，三处不会漂移。
- ⚠️ 改 `test-detail-placeholder.cjs` 时踩到一个坑：加新节时把「4. 源码守卫」那段的注释块开头
  复制成了半截，结果**整节 11 条断言被吃进注释里**，测试仍然是绿的（92 条变 82 条）。
  教训：**改测试文件后要核对 check() 数量对不对**，光看「全绿」看不出断言被吞了。
- 测试：`test-detail-placeholder.cjs` 85 → 92 项（+7），真实渲染断言（不是正则）：
  每行一个复制按钮 / 图标按钮 / tooltip 预览 / 默认 Java 语句 / 不含变量名 / 表级切换 / 空行不给按钮。

**v0.70.2 的行为变化（实时校验支持 Playwright 扩展伪类 + 修错误归因）**：
- 🔴 **用户实测报错**（与 v0.70.1 是**同一类问题的第二种表现**）：
  `label.backwordButton.btn.btn-default.active:visible` → `':visible' is not a valid selector`。
  v0.70.1 修的是平台自己的 `|` 后缀，这次是 **Playwright 自己的扩展语法** ——
  在 Playwright 里合法（生成的代码没问题），但浏览器 `querySelectorAll` 不认识。
  **两者都撞在同一道墙上：浏览器只认标准 CSS。**
- 🔴 **更严重的是错误归因**：平台原来一律说「定位值写错了」，
  但这条定位值在 Playwright 里**完全正确**，是平台不支持。
  把平台限制说成用户的错，会让人反复检查一条其实没问题的定位器。
- 新增 `shared/locatorModes.js` 的 `parsePwSelector()`，把扩展语法拆成「基础查询 + JS 过滤」：
  `:visible`（Playwright 的定义：非空 bounding box 且 visibility≠hidden，**不看 opacity**）、
  `:has-text()` / `:text()`（包含）、`:text-is()`（相等）、`:text-matches()`（正则）、
  `:nth-match(n, sel)`（1 基）、`>> nth=N`（0 基、支持负数）、
  `>> .b` 多段 → 拼成后代选择器（近似但语义一致）。
- `factsMessage(facts, selector)` 现在区分两类 invalid：真写错 → 「定位值写错了」；
  浏览器不认 → 「这个定位值里有浏览器不认的语法…`|` 后缀和 `:visible` / `:has-text()` /
  `>> nth=` 平台已支持，但 `>> text=xxx` 这类引擎还不支持」。
- ⚠️ **这类问题已经出现两次，根子是同一个**：平台的「生成器」面向 Playwright，
  「高亮器」面向浏览器，两边的语法支持面天然不同。**以后加任何新语法，
  必须同时想清楚「生成的代码怎么写」和「浏览器里怎么查」两件事。**
- `test-sniff-refine.cjs` 扩到 67 项（+21）：扩展伪类 10 项 + parsePwSelector 4 项 + 错误归因 3 项 + 原有。
  **验证过测试真能抓回归**：临时去掉翻译，10 项立刻变红。

**v0.70.1 的行为变化（修实时校验把 | 后缀当 CSS 送进浏览器）**：
- 🔴 **用户实测报错**：定位值 `.studyList a|has-text=面向对象` 点实时校验，浏览器报
  `is not a valid selector`。
- **根因是 v0.66 只改了生成器、漏了高亮器**：v0.66 加 `|` 过滤后缀时改的是
  `shared/locatorModes.js` 的 `previewLocatorCode`，没改 `electron/sniffer/highlight.js` 的
  `locatorExpr` —— 后缀被原样塞进 `querySelectorAll`。
- **最要命的是两边单元测试当时都是绿的**：`test-locator-refine` 验「生成对不对」、
  `test-sniff-highlight` 验「9 种模式各自拼得对不对」，没人验「同一个定位值两边理解一致吗」。
  这是**跨模块契约**的洞，不是任何一个模块的 bug。
- 修法两层（缺一不可）：
  1. 查询前剥掉后缀（否则浏览器直接报错）；
  2. **后缀要真的参与过滤** —— 只剥不滤的话 `.studyList a` 会命中 28 个、框住第一个，
     而代码定位的是「面向对象」那个。**框错元素比报错更误导人。**
- 页面内新增过滤函数（RUNTIME 里，语义对齐 Playwright）：`keepNth`（支持负数）/
  `keepFirst` / `keepLast` / `keepHasText` / `keepHasNotText` / `keepExactName`
  （byRole 默认是包含，exact 要收成精确）/ `keepDescription` / `keepFlag`。
  过滤顺序与生成器 `appendChain` 一致：hasText → first/last → nth。
- ⚠️ RUNTIME 是 `String.raw`，**注释里不能用反引号**（会提前收尾模板）。第一次就踩了。
- 新增套件 `test-sniff-refine.cjs`（46 项），核心是**用 `REFINE_KEYS` 遍历**：
  以后新增过滤后缀时这里自动变红，强制生成器和高亮器两边一起改。
  **验证过这套测试真能抓回归**：临时把 `s = base` 改回 `s = raw`，12 项立刻变红。

**v0.70.0 的行为变化（侧栏顺序 + 修 GUI 冒烟测旧产物）**：
- **侧栏「资产」组：测试执行 与 接口记录 互换**（用户要求）。
  新顺序：网站管理 / SQL 片段 / 测试执行 / 接口记录 / 页面元素 / 流程模板 / 回收站。
  顺序的唯一定义处是 `shared/collections.js` 的 COLLECTIONS 数组位置，改那里就够。
  ⚠ 该文件里对象**结尾逗号不统一**（最后一块没逗号、逗号还可能被注释隔开），
  直接挪文本会切坏；正确做法是切块 + 显式处理逗号。改完要逐字段比对（这次比对过：只换了顺序）。
- 🔴 **修一个「验证工具本身不可靠」的缺陷**：`test-gui-smoke.cjs` 的 `ensurePreviewBuild()`
  原来只判断产物**存不存在**，不看新旧。于是改了 `src/` 或 `shared/` 却没重建 `dist/preview` 时，
  冒烟会拿**旧产物**去跑 —— 轻则假红（这次就是），重则**假绿**（新代码有 bug，旧产物能过）。
  现在加了 `newestMtime()`：产物时间 vs `src/` + `shared/` 最新源码时间，源码更新就自动重建。
  这是第二次踩到「验证工具自己出错」（第一次是手写 zip 解析器被中文文件名编码搞挂），
  共同教训：**验证失败时先确认验证工具本身是对的，再下结论说被测对象坏了**。

**v0.69.0 的行为变化（快速识别：跨行解析 + 忽略明细 + 下拉分组）**：
- **跨行链式调用现在能正确拼接**（这是本次最重要的修复）。实测发现：
  `Locator loc2 = page.locator(".studyList a")` + 换行 + `.filter(new Locator.FilterOptions().setHasText("a"))`
  以前按**物理行**解析，`.filter(...)` 被当作动作丢掉 —— 入库的是 `.studyList a`（命中 3 个），
  而不是带过滤条件的那一个。**一个缺条件的元素比一个认不出的元素更危险，因为它看着是好的。**
  拼接规则两条（任一成立就吃下一行）：① 当前累积的括号没闭合；② 下一行以 `.` 开头。
  ⚠️ 统计括号必须跳过字符串里的括号，否则选择器本身带括号（如 data-x="(1)"）会被误判成没闭合。
- **被忽略的行现在带原文 + 原因回传**（`ParseResult.ignored`，最多 8 条防刷屏）。
  以前只说「忽略动作 N 行」，用户不知道丢了什么。原因分三种：变量当值 / 认得出方式但取不到值 / 没找到定位器。
- **弹窗里加了 ? 帮助**（用户提的点子：放在撞坑的地方，比只写 README 好）：
  标题旁悬停显示「能认什么 / 不能认什么」共 10 条，README 里另有一份同内容（给不开界面的人查），两处要一起更新。
- **定位方式下拉改二级分组**（用户反馈 10 项平铺太长）：
  CSS / XPath（写选择器）→ getBy 语法（按语义定位，7 项）→ 其他（原生表达式）。
  `LOCATOR_MODE_OPTIONS`（扁平）保留给测试和兜底，界面用 `LOCATOR_MODE_GROUPS`。
  ⚠️ 必须配 `popupMatchSelectWidth={false}` + `dropdownStyle={{minWidth:230}}` ——
  否则下拉跟随表格列宽（100px 出头），分组标题和「Placeholder（占位文字）」会被截成「Placeho...」。
- **按钮改名「⚡ 快速识别」**（原「用 codegen 录制」）：实际用法绝大多数是粘贴识别，
  启动录制器是少数。名字跟着主要用途走，否则用户以为必须先拉起录制器才能用。弹窗标题同步改「快速识别元素」。
- 新增套件 `test-snippet-multiline.cjs`（26 项）：跨行拼接 / 忽略明细 / 既有行为不回退。

**v0.68.1 的行为变化（清理 + 文档）**：
- 删掉废弃的 `build/splash.bmp`（450 KB）+ 从 `package.json` 的 files 移除：
  启动画面早在 v0.22 就换成 `src/index.html` 内联 SVG 骨架屏，这个位图早就不用了。
  **历史文档里关于 splash 的事故记录要保留**（`平台规划 §32`：
  portable 的 splash 图在双显示器 + 高 DPI 下会让 NSIS 在解压阶段就崩）—— 那是教训，不是垃圾。
- 接续指南的版本条目重排成严格递减（原来尾部 `0.55 → 0.51 → 0.53 → 0.54.1 → 0.54` 是乱的），
  顺带修 v0.51 / v0.54.1 标题和第一条挤在同一行的格式问题。
- 补齐文档覆盖：**「原生表达式」不能实时校验**补进 README（否则用户点 raw 的 ▶ 会困惑）；
  **实时校验「只报事实」的产品口径**补上来由说明 —— 免得后来人觉得文案「不够热情」想去改，
  那是 2026-11-25 定死的：不对/错、成功/失败，只描述页面上发生了什么。

**v0.68.0 的行为变化（定位值预览改成 hover 提示）**：
- 「页面元素」编辑器与「代码生成」页的元素表格里，原来每行的定位值下面常驻一句
  `→ page.getByRole(...)` 灰字，**4 个元素就能把表格撑高一倍**，很不规整。
  现在收进**悬停提示**：悬停定位值输入框 → 上面是生成的代码、下面（虚线隔开）是该定位方式可用的过滤后缀。
- v0.66 加的「过滤后缀说明」也一起收进提示（它原来只在聚焦那一行出现，同样撑高行）。
- 输入框下方**只保留 XPath 误判警告**（橙色）—— 那是真写错了定位方式，必须一眼看见，不能藏。
- 删掉了 `PREVIEW_STYLE` / `REFINE_HINT_STYLE` / `showPreview`（都不再需要）。
- 两处表格（PageElementsEditor + CodegenPage）**必须同时改**，否则两边行为不一致；
  `test-locator-mode.cjs` 里已加守卫：`pe-el-preview` 类名不许再出现、定位值输入框必须在 `<Tooltip>` 内。
  ⚠️ 该守卫用「位置顺序」判断（`indexOf` 比较），**不要用 `[\s\S]{0,N}` 卡距离** ——
  Tooltip 的 title 块很长，N 写小了就误报（第一次写 900 踩到了）。

**v0.67.0 的行为变化（换应用图标 + 应用内品牌图标）**：
- **应用图标**换成用户给的 Deepseek 女仆图（`_scratch/keep/1790141447296_53.png`，480×480）：
  `build/icon.ico`（窗口 / 任务栏 / 开始菜单 / 安装包）+ `build/icon.png`（512）。
- ⚠️ **ICO 必须做「混合尺寸」**：源图底部有「Deepseek」文字条，
  在 16/24/32px 下会被压成一条**黑块**（任务栏上很难看）。
  Windows 的 ICO 允许每个尺寸存不同图，所以：**小尺寸放「去文字条」版，48+ 放完整设计**。
  Pillow 的 `save(format='ICO', sizes=…)` 只会把同一张图缩成多档，做不到这个 ——
  手写了 ICO 容器（Vista+ 支持条目用 PNG 压缩），见 `_scratch/2026-11-27/icon-ico-mixed.py`。
- **托盘图标** `build/tray.png` 同样用「去文字条」版（32px 太小）。
- **应用内品牌图标**换成哭脸图（`_scratch/keep/IMG_20261119_154550.png`）：
  - 那张扩展名是 `.png` 但**实际是 WebP**、2560×2144，Pillow 能直接读；
  - 裁切取 1800 边长、`(380,180)` 起（完整包住帽子 / 双手 / 毛衣领口，且不带进顶部水印和背景边缘）；
  - **v0.85.0 起只需更新 `build/brand.png`**：`src/assets/brand.ts` 现在只导出
    `'./brand.png'` 这一行路径（以前是 40 KB 内联 base64，搬出主包换体积余量），
    构建时由 `scripts/build.mjs` 把它拷到 `dist/` 与 `dist/preview/`。
    「只改前者等于没改」那个坑已经不存在了；`test-brand.cjs` 现在盯着
    「brand.ts 里不许再出现 data URI」「app.js 里搜不到内联 base64」这两条。
- `build/splash.bmp` 是废弃遗留：启动骨架屏（`src/index.html` 的 `#boot`）用的是内联 SVG，
  代码里已经不用 splash.bmp 了（但它还在 package.json 的 files 里被打进包，无害）。
- 换图流程与产物对照表见 README「换应用图标」小节。

**v0.66.0 的行为变化（定位器保真 + 过滤后缀 + 原生表达式）**：
- **核心修复：codegen 粘进来不再丢过滤条件**。实测原来的解析器把
  `setExact(true)` / `setDisabled(true)` / `setChecked(true)` / `setDescription(...)` /
  `filter(has_text=...)` / `.nth(1)` / `.first` **全部丢弃**，只剩 role + name。
  后果：「页面上的那一个」入库后变成「这一类」，生成出来定位不唯一。
  现在三种语言写法（Python 关键字 / Node 对象 / Java setter 链）都还原成 `|` 后缀。
- **过滤后缀**（`selector` 字符串内编码，不改数据结构、老数据行为不变）：
  `|exact` `|disabled[=false]` `|checked[=false]` `|description=文本`
  `|has-text=文本` `|has-not-text=文本` `|nth=N` `|first` `|last`，可串联。
  生成时：options 类 → `new Page.GetByRoleOptions().setXxx()`；链式类 → `.filter()/.nth()/.first()`。
  **顺序固定为 filter → first/last → nth**（`.filter(x).nth(1)` 与 `.nth(1).filter(x)` 语义不同）。
- ⚠️ **解析后缀必须「从右往左 + 白名单」**：`|` 在 CSS 里合法
  （`div[class|="col"]`、命名空间 `svg|rect`），简单 split 会把它们拆坏。
- **新增第 10 种定位方式 `raw`（原生表达式）**：整段代码原样送出，
  只做两处容错（已带 `page.` 不加前缀；`xxx(...)` 补 `page.`）。
  **不跨语言** —— Java 的 `AriaRole.BUTTON` 与 Python 的 `"button"` 不能互转，切语言要自己改。
- **两处实测结论**（免得后人重复试）：
  1. `role=` 选择器语法（`page.locator("role=button[name=\"登录\"]")`）**引号形式就是精确匹配**，
     但它**表达不了包含匹配**（getByRole 的默认行为），且 `[exact]` / `[placeholder]` 属性不支持
     —— 所以它不能替代 `getByRole`，只是互补；
  2. getByRole 的状态类 options（disabled / checked / expanded / pressed / selected）
     **用标准 CSS 完全等效**（`button[disabled]` / `:checked` / `[aria-checked="true"]`，逐个比对命中数 5/5 一致）
     —— 所以不需要给这些各加一个开关，那是重复建设。
- 实时校验命中多个（`found > 1`）时追加一句「怎么缩小到唯一」（`|nth=0` / `|has-text=`），
  落在 `SniffPanel.tsx` 的 `describeResult`（**不是** BricksPanel —— 那里没有 sniff 逻辑）。
- 新增套件 `test-locator-refine.cjs`（61 项）：后缀解析/生成/解析器保真/往返一致性。

**v0.65.0 的行为变化（生成产物全部可编译化 + 基类按评审重写 + 目标排序）**：
- **修掉一个「谎」**：积木的「复制 / 保存到文件」以前交出去的是
  `imports.join('\n') + '\n\n' + code` —— imports 是**裸全限定名**（没有 `import` 关键字）、
  code 是**孤立方法**（没有 class 包裹）。用户粘进 IDEA 直接编译不过。
  v0.60 起 README 写的「落盘即可编译」是错的，v0.65 补正。
- 两个生成器各加一个 `wrapAsFile` / `wrapAsFlowFile`，产出 `fileCode`（完整文件）：
  `generateSteps` / `generateApiFlow` 返回 `{ code, fileCode, testClassName, imports, ... }`；
  `code` 保持原样（很多测试逐字比对），**复制 / 保存用 fileCode**；
  面板手改过（`manual !== null`）时用 `wrapAsFile` 把改后内容重新包一次。
- ⚠️ **两门语言的包装规则不同，不要统一**：
  - Java：补 package（可选）+ `import ` 关键字 + `public class Xxx` 包裹，方法体缩进 4；
  - Python（UI 积木）：包 `class TestXxx:`，因为产物带 `self`；
  - Python（接口积木）：**不包 class** —— 那边产物是模块级函数（无 self，用 requests），
    包进去会变成「缺 self 参数」的错方法。
- ⚠️ **类名后缀/前缀按语言相反**：Java `How2jTest`，Python `TestHow2j`。
  pytest 默认只收集 `Test*` 开头的类，叫 `How2jTest` 的话一个用例都不会被执行。
- 工具条新增可选「包名」（Java 才显示），空着就不写 package 行。
- 基类按架构评审重写：`abstract`、字段去 `static`（static 在基类上 JVM 级共享，
  `parallel="classes"` 会互相关浏览器）、`context/page` 搬进 `@BeforeMethod`（用例间隔离）、
  `headless/slowMo` 支持 `-D` 覆盖（CI 上 `-Dheadless=true`，否则无显示环境启动即失败）、
  收尾打日志而不是静默吞、示例改绝对地址。
- 生成目标排序改为**显式**（`listTargets` 里按 语言 → kind 排）：
  Java/Python 分组，组内 接口(api) → POJO(model) → UI(page) → 基类(base)。
  以后新增目标只要 `kind` 填对就自动归位，不用再手工挪数组。
- **新增套件 `test-generated-syntax.cjs`**：不比对文本，直接调真实编译器
  （javac / py_compile）验 7 个目标 + 两种积木的产物。
  Java 只把「语法类」错误算失败，缺 playwright/restassured/lombok 这类用户依赖不算。
  这一套就是防「声称能编译但根本不能」再发生的。

**v0.64.0 的行为变化（新增「Java · Playwright 测试基类」生成目标）**：
- 第 7 个生成目标 `java-playwright-base`（kind **`base`**）：**不需要任何数据源**，
  产出一个完整可编译的基础类文件（package + import + 静态字段 + `@BeforeClass` + `@AfterClass`）；
- 为什么不放积木：积木产物是**一个方法体**，而这段是**类级别**的东西（静态字段 + 生命周期方法），
  塞进方法体会编译不过。所以走「生成目标」这条路，能用「保存到文件」直接落盘；
- 内容按用户要求**简化**：`chromium` + `setHeadless(false)` + `setSlowMo(500)` 四行搞定，
  **没有** Properties / loadConfig / firefox-webkit 分支（用户明确要去掉）；
- 比用户原稿多的只有 `@AfterClass`（+ 建 `context` / `page`）：
  原稿只起 browser、不建 page 就是 NPE；不给收尾则每跑一次留一个浏览器进程；
- CodegenPage 新增 `isBaseTarget` 分支：这类目标不显示数据源选择框，只给一句说明。
  ⚠️ 该常量**必须定义在 `kind` 之后**（`kind` 来自 `current.kind`，放前面是 TDZ 报错，
  实测过一次 `Cannot access 'kind' before initialization`）。

**v0.63.0 的行为变化（5 条优化：多接口 / 选类文件 / POM 文案 / 流程跳转 / 数量比较）**：
- **接口记录多选**：勾 ≥2 条 → 一个测试类 + 每接口一个 `@Test`（共用 setUp）。
  实现上把「类头 / 单个方法」拆成 `TPL_*_API_HEAD` + `PART_*_API_METHOD`，
  多接口模板 = 类头 + 循环渲染方法；**单接口仍走原来那份整份模板**，产物字节不变；
  类名用模块名，但中文模块 pascal 后是空串 → 回退到第一个接口名（否则生成 `public class 户ApiTest`）；
- **「选择已有类」改成选文件**：新增 `codegen:pickClass`（读文件 200KB 内，正则找 `class X`，
  找不到退回文件名并标记 `source:'filename'`）。通道数 121 → **122**；
- **POM 三档文案**：`不使用` / `用本页生成的` / **`选择已有类`**（原「用已有类」），
  三档都加了 tooltip 说明「这档到底生成什么」；
- **流程模板加「去生成代码」**：`features/flows/handoff.ts` 一次性交接槽 +
  `RecordDetail` 新增 `extraActions` 槽位 + 两个积木面板新增 `openFlowId`（挂载即载入，只生效一次）；
- **数量比较断言**：新增 `assert-count-op`（> / >= / < / <= / !=），生成
  「取 count() → 比较 → 抛带实际值的断言错误」，不引第三方断言库（`to_have_count` 只能表达等于）；
- **顺手修了一个旧 bug**：Java 模板里 JSON body 的逗号三元表达式写在 EJS 标签**外面**，
  会原样漏进代码（`+ (i < bodyParams.length - 1 ? "," : "") +`），带 JSON body 的接口
  生成的 Java 根本编译不过。已修 + 加了守卫。

**v0.62.0 的行为变化（积木代码块统一成高亮 + 行号）**：
- 两块积木面板的「生成结果」以前是裸 `textarea`（白底黑字、无行号），
  而 POJO / 接口那些视图走的是统一组件 `CodeBlock`（高亮 + 行号 + 折叠）——
  同一个「生成出来的代码」在两处长得不一样，用户一眼就看出来；
- 现在默认渲染 `CodeBlock`，**手改能力保留**：底部加「编辑」切 textarea，改完「看高亮」切回去；
- 组件用**受保护的 require**（`try { require('../CodeBlock') } catch {}`）而不是静态 import：
  test-ui-bricks / test-bricks-save 的白名单 require 桩里没有它，静态 import 会让套件在载入阶段崩；
  桩环境拿不到就退回裸 `<pre>`（只影响测试）；
- ⚠️ 踩到的坑：新加的 `useState` **必须和其他 state 放一起**（不能插在 `useMemo` / `useEffect` 之后）——
  两个套件里的迷你 hooks 运行时按调用顺序存槽位，插在中间会让后面的 effect 槽位错位，
  表现为「载入流程后步骤没了、代码区空着」，非常难查；
- 测试侧加了 `codeAreaOf(tree)`：CodeBlock（认 `props.code` + `props.lang`）和 textarea 都能读。

**v0.61.0 的行为变化（积木代码带注释 + 毫秒换算）**：
- UI 积木生成的代码**每一步前面加一行注释**：`// 3. 固定等待：3000 ms`（Python 用 `#`），
  序号与「已选步骤」列表一致 —— 积木拼出来的方法体隔几天自己都看不懂，注释是唯一能对回去的东西；
- 摘要文案集中在 `shared/uiActions.js` 的 `UI_SUMMARY_TEMPLATES`（`%key%` 占位），
  由 `summaryOf(action, params)` 填值；**没配模板的动作退回动作名**，不会出现空注释；
- 毫秒类参数（key 含 `ms` 或 label 含「毫秒」）在输入框右边显示灰字换算：
  `3000` → `= 3 秒`、`2500` → `= 2.5 秒`（`msHint()`，两位小数、去掉末尾 0，空/0/负数不渲染）；
- 两个参数面板（UI 积木 / 接口积木）共用同一个 `msHint`，别各写一份。

**v0.60.0 的行为变化（积木视图能直接存文件）**：
- 以前积木视图的顶部工具条**故意不渲染**「生成预览 / 保存到文件 / 复制」（那是骨架视图的操作），
  而面板底部只有「复制 / 清空」—— 拼完的代码**没有落盘入口**，只能复制再自己建文件。
- 现在两块积木面板底部都加了「保存到文件」，交给 `codegen:save` 的 **inline code** 分支：
  - 传 `{ targetKey, code, filename }`，有 `code` 就直接写它（不重新生成，手改过也按改的存）；
  - 文件名守卫 `checkInlineFilename`：只收单段文件名（拦 `../`、拦 `a/b`、拦 Windows 非法字符、
    拦扩展名与目标不匹配），落盘前还有 `assertPathIn` 的目录守卫；
  - 文件名规则：Java `<页面名>Test.java`、Python `test_<页面名>.py`（去空白/非法字符）。
- 传出去的是**带 import 的完整文本**，落盘即可编译。

**v0.59.0 的行为变化（录制器不再让用户选语言 + 积木扩容 + 面板文案）**：
- **删掉「录制 / 解析语言」整组选项**（模态框里的下拉 + `⋯` 菜单里的三项）：
  Inspector 右上角 Target 本来就能切输出语言，粘贴解析又是三种语法都认，
  「语言」既不该由用户先选，也不是启动器的属性；
- 主进程改成**自适应**：Python 录制器 → 本机 Maven 缓存 jar → 你的项目 → Node 版，谁先能用用谁，
  回包里用 `via` 说明走了哪条；界面在成功消息前显示「本机 jar / 你的项目 / Node 版 / Python」标签；
- **Python 录制器改用 `--channel=chrome|msedge`**：直接拿系统里装好的浏览器，
  不再依赖「Playwright 包里那版 chromium」。这正是用户报的「黑窗口一闪」的真因——
  他装的 Playwright 1.65.2 要 chromium-1255，而盘上只有 1234，于是报 `Executable doesn't exist`；
- channel 顺序跟「实时校验」共用同一个浏览器偏好（`localStorage['test-tool.sniff.browser']`），
  显式选了 chrome/edge 就优先用它，auto 时按注册表默认再试另一个；两个都不行才退回不带 channel 的调用。
- **积木扩容**：UI 动作 17 → **33**（新增「表单」4 个 + 断言补 4 个 + 等待补 1 个 +
  **「工具」7 个**：刷新 / 定时刷新 / 截图 / 调试暂停 / 滚动到元素 / 清 Cookie / 退出并清空浏览器）；
  接口动作 7 → **10**（提取响应头 / 断言响应头 / 断言响应体包含）。分类顺序：导航打头、工具垫尾。
- **`uiStepGen` 支持多行模板**：以前 `body.push(INDENT + line)` 只缩第一行，
  多语句积木后面几行会掉到方法体外；现在逐行缩进（`for` 循环 / 连续两句都能生成）。
- **两个生成器的引号策略不同**（写积木时最容易踩）：
  UI 侧模板**自己带引号**（`page.navigate("%url%")`）；接口侧模板**不带引号**，
  由生成器按参数类型补（`header(%name%)` → `header("X-Total-Count")`）。
  接口模板再自己写引号就会生成 `""x""` —— 已在 test-api-bricks 里加了反向守卫。
- 校验面板「结束校验」旁的提示压到 13 个字并强制单行（`nowrap` + 省略号，
  完整说法放在 `title` 里），不再因换行把按钮顶歪；`test-elements` 三条断言锁住。

**v0.58.0 的行为变化（Java 录制不再依赖项目）**：
- Java 录制改三级，**第一级完全不碰用户项目**：
  1. **直跑本机 Maven 缓存里的 jar**：`java -cp "playwright.jar;driver.jar;driver-bundle.jar" com.microsoft.playwright.CLI codegen <url>`
     —— 只要这台机器用 Maven 装过一次 playwright（用户项目就是这么装的），jar 就在盘上。
     实测拉起 Inspector 成功（`Playwright Inspector - <url>`），**不需要 pom、不需要 exec 插件、不联网**；
  2. 退而用**用户自己的 Maven 项目**（`exec:exec`，见下条坑）；
  3. 再退 Node 版 `npx playwright codegen --target java`；
  4. 都不通回 `NO_JAVA_RECORDER`，逐条说清「差什么」+ 给可复制命令
     （包括 `mvn dependency:get -Dartifact=com.microsoft.playwright:playwright:<ver>:jar:with-dependencies`）。
- 为什么不「把 playwright-core 打进平台」：实测 **Electron 当 Node 跑 playwright-core 会 EPERM**
  （`mkdtemp '...\playwright-artifacts-XXXXXX'`，Electron 的 fs 补丁导致），普通 Node 22 就正常。
  要做成完全自包含，得再塞一个独立 node.exe（+~50MB），暂时不值。
- Java 路径宽限期：直跑 jar 12 秒、Maven 20 秒。
- Inspector 右上角 **Target 下拉可以切输出语言**（Node/Python/Java…）——所以「Python 录制器只能出 Python」
  这句话只在**命令行参数**层面成立，界面上可以切。
- **必须用 `exec:exec` 而不是 `exec:java`**（第二级那条路）：exec-maven-plugin 的显式
  `<configuration><mainClass>` **优先于** `-Dexec.mainClass`，实测会把用户项目默认主类跑起来、
  只报一句看不懂的错误；`exec:exec` 的 executable/args 走 `exec.executable` / `exec.args`，
  pom 里一般没配，能被命令行盖住，再用 `%classpath` 拿到项目依赖。

**v0.57.0 的行为变化（录制器 + 布局 + 字段文案）**：
- 录制器**不再"拉起来就报成功"**：给它 3 秒宽限期，秒退就把退出码 + 日志尾部（`<dataDir>/codegen.log`）
  贴回界面——「黑窗口一闪」这种失败终于有原因可看；执行时 `windowsHide` 也不再闪控制台；
- Java 录制的说明重写：明确「JDK/Maven/JMeter 装好 ≠ 能录 Java」，录制器只在 Playwright 命令行工具里；
  给出三条可走的路，并回传一条 `command` 供界面「复制命令」；
- 校验面板的「结束校验」钉在**右下角**（左侧说明文字 flex:1 + minWidth:0，不会被长文案挤走）；
- 页面元素字段：`页面路径` → **`页面地址`**，placeholder 改成完整 URL 示范
  （`https://www.example.com/login`），并注明相对路径不行——实时校验要拿它当起始地址。

**v0.56.0 的行为变化（真机 bug 修复）**：
- **不再用「子进程是否退出」判断浏览器就绪**：Windows 上 Edge/Chrome 启动时 spawn 出来的可能只是
  转发进程，转发完就退、浏览器其实好好的。现在只认 `<profile>/DevToolsActivePort` + `/json/version`；
- 启动前**先清残留**：本平台拉起的浏览器 pid 记在 `<profile>/tt-pids.json`，下次启动前逐个用
  「进程名 + 命令行含本 profile」双重校验后才 kill，不认识的 pid 一律不碰；
- 失败**不再无条件换 clean profile 重试**（那会开出两个窗口）——先找有没有可用实例可认领，
  真没有再「杀干净 → 重试一次」；
- 关闭改三级：CDP `Browser.close` → `taskkill` 已知 pid 树 → 如实报错；
- 面板新增**浏览器下拉**（跟随系统 / Edge / Chrome）；「跟随系统」读注册表 UserChoice，
  读出来是 Edge 就说明这台机器的 URL 关联确实是 Edge（Chrome 没写进去），显式选 Chrome 即可；
- **结束校验按钮在任何状态下都在**（以前只在就绪时出现，出错时没法收场）；
- **详情页不会自动跑校验**：只有点了 ▶ 才启动，抽屉关闭/切记录会顺手 stop。

**v0.55.0 的行为变化**：
- 所有代码块统一成 `CodeBlock`：**行号 + 语法高亮 + 复制**，行号 `user-select:none`（复制出去是纯代码）；
  语言自动识别（java / python / json / xml / sql / bash / groovy），识别不出就按纯文本显示行号；
- 关键词色吃 `--primary-text`，换主题跟着变；**不再是写死深色底**（旧的 `.tpl-code` / `.scriptgen-code` 已删）；
- 接口记录 / 页面元素 的 `⋯` 菜单里多了「管理模块… / 管理项目…」（小窗只改那一套），设置页只剩环境/角色/标签；
- 详情页的元素行末尾也加了 `▶`（只读，不用进编辑），和编辑器里那个是同一个面板；
- `⋯ → 录制 / 解析语言`：**v0.59 已整组删掉**。理由见下面的 v0.59 那条：语言不是启动器的属性，
  粘贴解析也是三种语法都认，让用户先选一遍纯属多一步。

**v0.54.1 的行为变化（真机 bug + 录制入口）**
- 修了「拉起浏览器后停在 about:blank、报浏览器刚拉起来就退出」：端口改成
  `--remote-debugging-port=0` + 读 profile 里的 `DevToolsActivePort`（实测就绪 0.4s，
  原来猜端口冷启动要 10s+，容易撞超时）；启动时**直接带目标 url**（不再先 about:blank）；
  超时 15s → 45s；
- profile 被上次残留进程占住时，**自动换干净 profile 重试**，并把「这次要重新登录」回传给界面
  （以前只写日志，用户看不到）；
- 连上后核对 `location.href`，不在目标页就补一次导航（干净 profile 首次启动可能落在新标签页）；
- 面板新增「结束校验」按钮（关浏览器进程 + 收面板）；原来那个 X 太小、找不到；
- 新增 **Playwright codegen 录制入口**：`python -m playwright codegen <url>` 拉起录制器，
  录完把代码贴回来自动解析成台账行（只认定位器，动作忽略，按 mode+selector 去重）。

**v0.54.0 的行为变化（页面元素实时校验）**
- 页面元素编辑器每行多一个 `▶ 校验`，顶栏多一个 `▶ 按顺序校验`；
- 点下去用**你本机的 Edge（找不到再用 Chrome）**打开这条记录的 url，把目标元素框出来；
- 平台**不判对错**，只报事实：找到 1 个 / 匹配 N 个（框的是第 1 个）/ 当前不可见（虚线红框）/ 在 iframe 里（不高亮）/ 在 shadow DOM 里（不高亮）/ 找不到；
- 三个按钮：重新高亮、重新打开页面、关闭浏览器；顺序模式下是 下一个 / 重复当前 / 跳过 / 停止；
- **进度只在界面内存里**，不写台账、不调保存；关掉面板即结束；
- 浏览器用独立 profile（`%APPDATA%\测试工作台\sniff-profile`），第一次要登一次，之后 cookie 留着；
- 调试端口随机且只绑 127.0.0.1，只连自己起的那个 target，**不读 cookie / storage / 页面内容**。

**v0.53.0 的行为变化**
- 压测脚本详情页多了一块「局部编辑（会写回文件）」——**默认折叠**，展开 + 确认才会动文件；
- 只能改四类东西：线程组的线程数 / 爬坡秒 / 循环次数、响应断言的期望值。**白名单外一律拒绝**（`NOT_EDITABLE`）；
- 支持**线程组 / 前置（setUp）/ 后置（tearDown）**三类，行前有类型徽标；
- 区间：线程数 1..1000000、爬坡秒 **0**..1000000、循环次数 **-1（永久循环）** 或 1..1000000；
- 写回前在**同一目录**生成 `xxx.jmx.bak-20261125-165114` 这样的备份，内容与原始字节完全一致；
- 备份保留份数**在设置页「数据与备份」里改一个数，两处同时生效**：`backups/` 下的每日备份 + jmx 写回的同目录 `.bak`（默认 10，范围 1..100，填 0/乱填会回落成 10）；只删本文件自己的备份，别家文件一份不碰；迁移前/恢复前的安全副本不参与轮转；
- 详情打开后文件被别人改了 → 回 `STALE`，本次不写盘，提示重新加载；
- 写回后**左侧列表就地同步**（不重扫、不丢筛选和页码），映射不上才静默重扫；
- 改完只替换值的那几个字节：实测 47 KB 的计划改一个线程数，只有 `10`→`77` 两个字符变化。

**v0.51.0 的行为变化（用户可感知）**
- 本机解不开的密码**不再显示成空**，而是标红提示「本机无法解密，留空保持不变」，保存不再覆盖密文；
- 库损坏时启动会**自动回落到最近的可用备份**并弹窗告知（以前是直接起不来）；
- 恢复备份失败时**原库不动**（以前可能被半迁移的外来库覆盖）；
- 扫描目录不再接受盘符根/系统目录（配了也会被拒，回 `OUTSIDE_ROOT`）；
- 用例页一屏行数 9 → 17；编辑/删除后不再被踢回第 1 页；失败/空状态保留上下文。

---
