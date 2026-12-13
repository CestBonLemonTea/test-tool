# 已知的活坑（别踩）

> 从 `docs/接续指南.md` 的 §12 拆出来的（v0.92.2）。
> 每条都是**真踩过、已修好、且很容易再踩回去**的坑。
> 改代码前扫一眼这里的关键词（`IPC`、`sticky`、`migration`…）。


| 坑 | 现状 |
|---|---|
| `scripts/lib/suites.cjs` 没登记新测试 | `run-unit` 直接退出 1（不是用例红，是分档表自检） |
| 沙箱里 `npm run dist:installer` | 必失败（NSIS 内存不足），让用户本机跑 |
| PowerShell `node -e` 里的 `\` 和 `${}` | 会被吃掉，**写成 .cjs 文件**（自检能抓语法坏的，但抓不到「被 PowerShell 吃掉后仍然合法」的） |
| 模板字符串里放 markdown 反引号 | 会提前终止字符串。写 Release/文档脚本时用**数组 join** 而不是模板字符串 |
| 多个 agent 同时改 `suites.cjs` | 重复登记会触发自检失败 |
| `allure-results/` `allure-runs/` 在工作区根目录 | 用户指定 + 我生成的演示数据，**可以随时删** |
| `dist/preview` 打进了安装包 | v0.43 已修（`build.files` 有 `!dist/preview/**`），有测试守着 |
| **用 PowerShell 文本管道改中文文件** | v0.51 真报废过一个文件：`Get-Content` 按 GBK 读 UTF-8，**一个汉字连同后面的换行被一起吞掉**，`Set-Content` 再写回就是乱码 + 语法错。改文件只用 edit/write；验完用 `node -e "数 U+FFFD"` 确认，别看控制台 |
| **多 agent 并行时改同一个测试文件** | v0.51 有 3 个 agent 分别给 `test-main` / `test-report-archive` / `test-detail-placeholder` 打补丁，其中一条被改成 `>= 2` 把断言放松了。**改断言必须比原来更严**，合并时逐条 review |
| **`release\` 里没有 `win-unpacked` 时跑 asar 验证** | 退出码是 **2（无法验证）**，不是 0。别把它当通过 |
| **GUI 冒烟需要本机 chromium** | `test-gui-smoke.cjs` 找不到 chromium 会**红**（不 skip），提示里给了 `npx playwright install chromium` 和 `CHROME_PATH` |
| **给 jmx 写回加字段要想清楚三层** | 加白名单字段要同时改：`jmx-writeback.js` 的 `EDITABLE_FIELDS`、`scanDocument` 的切块定位、前端编辑区。**只改白名单不改定位 = 找错位置改错值** |
| **jmx 写回的索引是「三类线程组合起来」的序号** | ThreadGroup / SetupThreadGroup / PostThreadGroup 按全文顺序统一编号，与 `jmx.js` 的 `threadGroups` 对齐。edits 里**要带 `type`**（前端已带），后端会校验，不一致回 `NO_SUCH_TARGET` —— 这是防索引漂移的那道保险 |
| **备份保留份数就一个数** | 设置项 `backupKeep`（默认 10，1..100）同时管两处：`store.pruneBackups()` 的每日备份、`jmx-writeback` 的同目录 `.bak`。启动时 `loadSettings` 收一次、`settings:set` 再收一次（改完立刻生效，不用重启）。脏值回落 10，**绝不能变成 0 导致全删**。迁移前（`data-before-v*`）与恢复前（`data-before-restore-*`）的副本不参与轮转 |
| **实时校验只承诺三件事** | 浏览器开着、元素框在那儿、能重来。**不要给它加判分逻辑**（「这个定位器对不对」是用户自己看事件得出的结论）。面板文案只能是事实：找到 N 个 / 不可见 / 在 iframe 里 / 找不到 |
| **实时校验的进度不落库** | 顺序走查的进度只存组件内存，不调 `saveRecord`；`test-elements` 里靠「删除列必须是最后一格」取按钮，加列时注意别把这个位置挪了 |
| **真浏览器套件依赖本机浏览器** | `test-sniff-browser` 找不到 Edge/Chrome 会打印试过的路径并显式 SKIP；所以「项数」在不同机器上不一样（4492 vs 4476 这类差异要带前提说） |
| **只关标签页 ≠ 会话结束** | 用户只关掉我们那个 tab、浏览器进程还在时，`sniff:status` 回 `running:true` + 「页面标签已经关掉了」；`highlight` 会自己重新拉起，所以不会卡死 |
| **别再用「先 bind 一个空闲端口再交给浏览器」** | v0.54.1 真机 bug 就是这么来的：冷启动 10s+，撞 15s 超时被误杀，表现为「刚拉起来就退出 + about:blank」。现在传 `--remote-debugging-port=0`，读 profile 里的 `DevToolsActivePort`（浏览器自己挑端口），既快又没有竞态 |
| **浏览器 profile 可能被上次的进程占住** | 占住时新进程会把命令转发给旧实例然后自己退出（调试端口根本不开）。已做「换干净 profile 重试」并回传「需要重新登录」；`sniff-profile-clean` 是可以随时删的 |
| **codegen 录制依赖那个 Python 有 Playwright** | `python -m playwright codegen` 是 Playwright Python 自带的；没装时平台先探一次并直接给提示（不要静默拉一个黑窗口）。不走 `npx`——那可能要联网 |
| **Playwright 升级后要的 chromium 版本和盘上的对不上** | 这是「录制器黑窗口一闪」的**真因**（v0.59 查清）：`Executable doesn't exist at ...chromium-1255\chrome-win64\chrome.exe`。**不要去下载内核**——CLI 支持 `--channel=chrome|msedge`，直接用系统浏览器即可。平台现在默认加这个参数 |
| **拉起外部进程别"拉完就报成功"** | v0.57 真机 bug：`python -m playwright codegen` 秒退时我们回了「已启动」，用户只看到黑窗口一闪。现在给 3 秒宽限期 + 输出落 `codegen.log`，秒退带回退出码与日志尾部；`windowsHide` 也不再闪控制台 |
| **「装了 JDK/Maven」≠「能录 Java 代码」** | 这条 v0.57 写错过一次：Java 版 Playwright **自带 CLI**，用 `com.microsoft.playwright.CLI codegen` 就能录 Java。平台现在会**优先用用户自己项目**里的它（pom 有 exec-maven-plugin + playwright 依赖即可）。另外 Inspector 右上角 Target 也能切语言 |
| **exec-maven-plugin 的 `-Dexec.mainClass` 盖不住 pom 里的 `<mainClass>`** | 实测踩到：pom 写了 `<configuration><mainClass>XxxTask</mainClass>`，命令行 `-Dexec.mainClass=com.microsoft.playwright.CLI` 不生效，跑的是 XxxTask，只报一句 "An exception occurred while executing the Java class"。要跑外部进程得用 **`exec:exec`** + `-Dexec.executable` / `-Dexec.args` |
| **写回备份的清理有严格前提** | 只删「名字整名匹配 `<本文件>.bak-\d{8}-\d{6}(-\d+)?$`」的，别家 jmx 的备份、名字不像备份的、目录、本次刚生成的那份都**不删**；写盘失败或清理失败时一份不删，写回仍然算成功 |
| **flex 子项里的省略号不生效** | 只给 `text-overflow: ellipsis` 没用 —— flex 子项默认 `min-width: auto`，内容再长也不收缩。必须同时写 `min-width: 0`（配 `flex: 1 1 auto`）。v0.78.0 抽屉标题被按钮压扁就是这条，当时以为是「按钮太挤」 |
| **PowerShell 管道里 git/npm 的 stderr 会让退出码变 1** | `git push 2>&1 | Select-Object` 明明推送成功却回 exit 1（NativeCommandError 假失败）。**别当失败重试** —— 用 `git rev-parse HEAD` / `git rev-list --count origin/main..HEAD` 复核真实状态。同理：`node -e "..."` 里的反引号会被当命令替换吃掉（`text-overflow` → 制表符+`ext-overflow`），要写脚本就落成 `.cjs` 文件再跑 |
| **`unref()` 的定时器会让 `await` 它的脚本静默死掉** | 裸 Node 里没有别的活着的东西时，事件循环一空就退出（退出码 0、零输出）。v0.78.1 的 `waitJmeterLog` 一开始就踩了这条，`test-runner` 被 run-unit 判「零断言」。库函数里「要被 `await` 的等待」**不要 unref**，结算时 `clearTimeout` 即可 |
| **别用 `td` 的 innerText 判断「换页了」** | v0.74.9 给集合页加 `rowSelection` 后第一列变成勾选框，`tr.ant-table-row td` 的 `innerText` 恒为空串 —— GUI 冒烟里「点第 2 页首行不同」从此永远不成立（两页都取 `''`），因为 env 档不常跑而一直没人发现。要比较内容就取**整行** |
| **`npm run package:docs` 在 PowerShell 里报「禁止运行脚本」** | 是执行策略拦了 `npm.ps1`，跟项目无关。要么用 `npm.cmd run package:docs`，要么直接 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-docs.ps1` |
| **受限会话里 `pack.ps1` 打 NSIS 卡住（`process failed 2` / 退出码 null）** | 根因**不是提权**：NSIS 打安装包前会先编一个「只负责倒出卸载器」的 525 KB 临时包（申请的是 user 级，见 `templates\nsis\installer.nsi` 的 `BUILD_UNINSTALLER` 分支），受限会话（沙箱 / 无交互桌面）里它解不出临时文件，弹「Error writing temporary file」并以 2 退出。**错误文案只在 GUI 弹窗里，stdout/stderr 看不到**，日志里只有 `process failed 2`——这也是当初误判成 UAC 的原因。解法：把 TEMP 换到工作区，`pack.ps1 -TempDir release\.tmp-build`（v0.86.0 起失败后也会自动降级重试一次，只重跑 electron-builder + verify:asar）。**AI 宿主 / 无人值守调用建议默认带 `-TempDir`**，免得白等一轮还弹个框。 |
| **`npm run probe:update` 在 PowerShell 里报「禁止运行脚本」** | 是执行策略拦了 `npm.ps1`（`npm` 优先解析到 .ps1，不是 .cmd）。三条路：`npm.cmd run probe:update` / `node scripts/probe-update-chain.cjs` / 把 `CurrentUser` 策略改成 `RemoteSigned`（只需一次，动的是你自己的账户） |
| **`git push` 突然连不上 github.com:443** | 先看系统代理还活着没（`probe:update` 会打印它探到的代理，例如 `http://127.0.0.1:7897`）。临时用 `git -c http.proxy=http://127.0.0.1:7897 push` 走一次，**别改全局 git 配置**；`release.cjs` 走的是 node https，如果它也连不上，先修网络再发 |
| **`release.cjs --check` 不看工作区脏不脏** | 它只比「HEAD 与 origin 一致」，**改动没提交也会显示「都已推送，可以发」**（v0.85.0 真踩到：33 个文件全没提交，差点让 tag 指向旧代码）。发之前自己先 `git status --short` 看一眼；空输出才算干净 |
| **`npm test 2>&1 \| Select-Object -Last 5` 有时一行都不回** | 老 pwsh 这样。更常见的坑是反过来：`npm test > out.txt 2>&1` 再 `Get-Content out.txt -Tail` 才稳。判分只认日志里那行 `套件 N/M 通过` |

---

**这就是全部。** 有问题先看主文档对应章节，别通读。
