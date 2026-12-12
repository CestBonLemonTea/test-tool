#requires -Version 5.1
<#
.SYNOPSIS
  打包「测试工作台」安装包（含全量测试 + 安装包一致性校验）。

.DESCRIPTION
  这是打包的唯一入口。人和 AI 都用这一条，不要各写一份。

  它做的事就是把项目自己的这条链跑完：
      build:renderer → build:preview → npm test → electron-builder → verify:asar

  和旧版 D:\打包.ps1 的区别（旧版有三个坑，都是真踩过的）：

  1. 旧版最后无条件 Read-Host，**AI 跑它会被卡死在等回车**，看起来像「不能运行」。
     现在自动判断：stdin 被重定向（AI 调用就是这种）就不暂停；
     人双击运行才暂停，窗口不会一闪而过。

  2. 旧版**不看退出码**，npm 失败照样打印 Done。
     于是 v0.74.0~v0.74.6 期间 verify:asar 一直是红的（TOOLS 从 8 变 9 的断言没跟上），
     每次都是「最后一屏红字 + Done」，没人发现。
     现在失败就 exit 非 0，并把日志尾巴打出来。

  3. 旧版把项目路径写死成 D:\AI_Workspace\...。
     现在按脚本自身位置推算，仓库搬到哪都能用。

  4. 受限会话里 NSIS 解不出临时文件（v0.86.0 实测，见 .NOTES 的「降级二」）。
     这个失败**只弹 GUI 对话框，日志里只有 `process failed 2`**，
     没法提前预判，所以失败后自动换 TEMP 重试一次。

.PARAMETER NoPause
  跑完直接退出，不等人按回车（AI / CI 用）。

.PARAMETER SkipTests
  跳过 npm test，只打包。**调试用**：正常发版绝不能跳过，
  测试里包含「提交前自检」和 6032 条判定。

.PARAMETER SkipFallback
  关掉**所有**自动降级（输出目录被占用 / TEMP 解不出临时文件），默认开。
  只在排查降级本身时用。

.PARAMETER TempDir
  指定本次构建用的临时目录（TEMP/TMP），默认用系统的。
  只在「降级一」不生效、想一上来就换个目录时用；正常发版不需要传。

.NOTES
  关于降级二（v0.76.5 起）：electron-builder 打 nsis 前会清空 release\win-unpacked，
  如果里面的 resources\*.asar 正被别的进程拿着（实测是本会话的宿主进程），
  它会死在 EBUSY/unlink。这不代表代码有问题，但脚本不能就此「红了等人手工绕」。
  所以日志里一旦出现 EBUSY，就转去 scripts\lib\pack-fallback.cjs：
  换到工作区外重新构建 → 搬回来（被占的文件按字节就地覆盖）→ 再跑一次 verify:asar。
  降级只吞「被占用」，不吞测试失败或一致性失败 —— 那些照样非 0 退出。

  关于降级一（v0.86.0 起）：NSIS 在打安装包前会先编一个「只负责倒出卸载器」的临时包
  （就是那个 525 KB 的 exe，不是成品），然后把它跑起来。受限会话（沙箱、无交互桌面）
  里这个临时包解不出临时文件，弹「Error writing temporary file. Make sure your temp
  folder is valid.」并退出 2。**和提权无关** —— 该临时包申请的是 user 级别
  （见 templates\nsis\installer.nsi 的 BUILD_UNINSTALLER 分支，RequestExecutionLevel user）。
  实测把 TEMP 从 C:\Users\<你>\AppData\Local\Temp 换到工作区内目录，
  同一份包从 5350ms 失败变成 69ms 成功。
  因为错误文案只在 GUI 弹窗里、日志中只有 `process failed 2`，
  所以只能失败后按特征串（ERR_ELECTRON_BUILDER_CANNOT_EXECUTE / process failed 2
  且日志里已经出现 target=nsis）判断，换 TEMP 只重跑 electron-builder + verify:asar。
  测试和 build:renderer 不重跑 —— 它们已经过了，重跑只是浪费时间。

  为什么不做「记住上次失败」：
    那个失败是**会话级**的（沙箱 / 无交互桌面），不是机器级事实。落一个标记文件
    把结论记下来，同一个仓库里人在终端正常打包也会被带着改用工作区 TEMP ——
    等于把自己的环境问题留给别人。所以只提供显式开关。
    想跳过那次注定失败的尝试（也就不会弹 NSIS 错误框），加参数：
      -TempDir release\.tmp-build
    AI 宿主 / 无人值守调用建议默认带上它。

.EXAMPLE
  # 人：双击或直接运行
  .\scripts\pack.ps1

.EXAMPLE
  # AI / CI：不暂停，靠退出码判断成败
  powershell -NoProfile -File .\scripts\pack.ps1 -NoPause

.EXAMPLE
  # 受限会话（沙箱 / 无交互桌面）：一上来就用工作区 TEMP，不弹 NSIS 错误框
  powershell -NoProfile -File .\scripts\pack.ps1 -NoPause -TempDir .\release\.tmp-build
#>
[CmdletBinding()]
param(
  [switch]$NoPause,
  [switch]$SkipTests,
  [switch]$SkipFallback,
  [string]$TempDir = ''
)

$ErrorActionPreference = 'Continue'

# 脚本可能在任意目录被调用（双击、相对路径、绝对路径），一律以脚本位置为准
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root 'package.json'))) {
  Write-Host "找不到 package.json，脚本位置不对：$root" -ForegroundColor Red
  exit 1
}
Set-Location $root

<#
  读 package.json 必须显式指定 UTF-8。

  为什么不能直接 Get-Content -Raw：
    package.json 是 UTF-8 **无 BOM**，而 Windows PowerShell 5.1 的 Get-Content
    默认按 ANSI(GBK) 解码 —— "productName": "测试工作台" 会被读成
    "娴嬭瘯宸ヤ綔鍙? ，那个 ? 吞掉了收尾引号，ConvertFrom-Json 直接报
    「传入的对象无效，应为 : 或 }」，$version 拿到空值，
    最后拼出 test-tool-Setup--x64.exe 这种鬼路径。
  同一个坑在 .ps1 自身也存在（无 BOM 的中文脚本会被 5.1 读坏），
  所以本文件保存时必须带 BOM —— 改完记得确认前 3 字节是 239,187,191。
#>
$pkg = [IO.File]::ReadAllText((Join-Path $root 'package.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$version = $pkg.version
$installer = "test-tool-Setup-$version-x64.exe"

$releaseDir = Join-Path $root 'release'
if (-not (Test-Path $releaseDir)) { New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null }
$log = Join-Path $releaseDir ("pack-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))

<#
  只跑 electron-builder（不重跑测试、不重打 renderer），可指定 TEMP。返回退出码。

  为什么直接调 cli.js 而不是 npx：
    1. Windows PowerShell 5.1 里 `npx` 解析到 npx.ps1，执行策略为 Restricted 时直接报
       「在此系统上禁止运行脚本」—— 而这条降级恰恰要用在受限环境里，不能用会被策略拦的东西；
    2. cli.js 路径确定，不吃 PATH 解析顺序的亏。
  为什么 try/finally 还原 TEMP：
    用户是 `.\scripts\pack.ps1` 直接跑的，改 $env: 会留在他当前这个会话里，
    之后他自己敲 npm 就可能莫名走进这个临时目录。
#>
function Invoke-ElectronBuilderOnly {
  param([string]$LogPath, [string]$TempPath)

  $cli = Join-Path $root 'node_modules\electron-builder\out\cli\cli.js'
  if (-not (Test-Path $cli)) {
    Write-Host "  找不到 electron-builder 入口：$cli" -ForegroundColor Red
    return 1
  }

  New-Item -ItemType Directory -Path $TempPath -Force | Out-Null
  $savedTemp = $env:TEMP
  $savedTmp = $env:TMP
  $env:TEMP = $TempPath
  $env:TMP = $TempPath
  try {
    & node $cli --win nsis --x64 2>&1 | Tee-Object -FilePath $LogPath -Append
  } finally {
    $env:TEMP = $savedTemp
    $env:TMP = $savedTmp
  }
  return $LASTEXITCODE
}

# -TempDir 显式指定时，从第一步就用它（npm / node / electron-builder 都会继承环境变量）。
#
# 为什么做成「显式参数」而不是自动记住上次的失败：
#   那个失败是**会话级**的（沙箱 / 无交互桌面），不是机器级事实。
#   如果落一个标记文件记下来，同一个仓库里人在终端正常打包也会被带着改用工作区 TEMP ——
#   把自己的环境问题留给了别人。所以这里只认显式指定 + 失败后的一次性降级。
$buildTemp = $TempDir

$origTemp = $env:TEMP
$origTmp = $env:TMP
if ($buildTemp) {
  # TEMP 必须是绝对路径：子进程各按自己的 cwd 解析相对路径，会散到不同地方去
  if (-not [IO.Path]::IsPathRooted($buildTemp)) { $buildTemp = Join-Path $root $buildTemp }
  $buildTemp = [IO.Path]::GetFullPath($buildTemp)
  New-Item -ItemType Directory -Path $buildTemp -Force | Out-Null
  $env:TEMP = $buildTemp
  $env:TMP = $buildTemp
}

Write-Host ''
Write-Host "==== 打包 测试工作台 v$version ====" -ForegroundColor Cyan
Write-Host "  项目  : $root"
Write-Host "  日志  : $log"
if ($buildTemp) { Write-Host "  临时目录: $buildTemp（-TempDir 指定，只影响本次构建）" -ForegroundColor DarkGray }
if ($SkipTests) {
  Write-Host '  步骤  : build → preview → electron-builder → verify:asar（跳过测试）' -ForegroundColor Yellow
} else {
  Write-Host '  步骤  : build → preview → 测试 → electron-builder → verify:asar'
}
Write-Host ''

$started = Get-Date
if ($SkipTests) {
  # 手工拼同一条链，顺序与 dist:installer 完全一致
  & npm run build:renderer 2>&1 | Tee-Object -FilePath $log
  if ($LASTEXITCODE -eq 0) { & npm run build:preview 2>&1 | Tee-Object -FilePath $log -Append }
  if ($LASTEXITCODE -eq 0) { & npx electron-builder --win nsis --x64 2>&1 | Tee-Object -FilePath $log -Append }
  if ($LASTEXITCODE -eq 0) { & npm run verify:asar 2>&1 | Tee-Object -FilePath $log -Append }
} else {
  & npm run dist:installer 2>&1 | Tee-Object -FilePath $log
}
$code = $LASTEXITCODE

# 构建跑完立刻还原 TEMP，别把调用者当前会话改掉（他是 `.\scripts\pack.ps1` 直接跑的）
if ($buildTemp) {
  $env:TEMP = $origTemp
  $env:TMP = $origTmp
}

<#
  降级一：NSIS 解不出临时文件（v0.86.0 实测）。

  两个条件同时成立才走：
    1. 日志里出现过 `target=nsis` —— 说明已经走到打安装包这步，前面的 build 和测试都是过的，
       重跑 electron-builder 才有意义；
    2. 日志里有 ERR_ELECTRON_BUILDER_CANNOT_EXECUTE 或 `process failed 2`。
  为什么不能直接判「Error writing temporary file」这句：
    那句话只出现在 NSIS 的 GUI 弹窗里，stdout/stderr 里根本没有，Tee 出来的日志看不到它。
    v0.86.0 排查时就是卡在这一点上，一开始还误判成了 UAC 提权。

  换 TEMP 后只重跑 electron-builder + verify:asar：
    测试和 build:renderer 已经过了，再跑一遍白花一分半。
#>
if ($code -ne 0 -and -not $SkipFallback -and (Test-Path $log)) {
  $reachedNsis = Select-String -Path $log -Pattern 'target=nsis' -Quiet
  $tempStuck = (Select-String -Path $log -Pattern 'ERR_ELECTRON_BUILDER_CANNOT_EXECUTE' -Quiet) -or
               (Select-String -Path $log -Pattern 'process failed 2' -Quiet)
  if ($reachedNsis -and $tempStuck) {
    $fallbackTemp = Join-Path $releaseDir '.tmp-build'
    Write-Host ''
    Write-Host '==== NSIS 解不出临时文件，换到工作区内 TEMP 重试一次 ====' -ForegroundColor Yellow
    Write-Host "  原 TEMP : $origTemp" -ForegroundColor DarkGray
    Write-Host "  改用    : $fallbackTemp" -ForegroundColor DarkGray
    Write-Host '  这是受限会话（沙箱 / 无交互桌面）的限制，不是代码问题；正常桌面环境走不到这里。' -ForegroundColor DarkGray
    Write-Host '  下次想直接跳过这次注定失败的尝试（也就不会再弹那个错误框），加参数：' -ForegroundColor DarkGray
    Write-Host "    -TempDir $fallbackTemp" -ForegroundColor DarkGray
    Write-Host ''
    $code = Invoke-ElectronBuilderOnly -LogPath $log -TempPath $fallbackTemp
    if ($code -eq 0) {
      & npm run verify:asar 2>&1 | Tee-Object -FilePath $log -Append
      $code = $LASTEXITCODE
      if ($code -eq 0) {
        Write-Host '  重试成功。' -ForegroundColor Green
        Remove-Item $fallbackTemp -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

<#
  降级二：只在日志里确实出现 EBUSY/unlink 时才走。

  为什么要判日志、而不是「失败就重试」：
    测试失败、类型错误、缺依赖、verify:asar 报「包内 X 与本地不一致」这些
    都是**真问题**，换个法子重跑只会把红字变成绿字，那是最坏的失败方式。
    所以这里只认一个特征串 —— electron-builder 清不掉被占的文件。
#>
if ($code -ne 0 -and -not $SkipFallback -and (Test-Path $log)) {
  $busy = Select-String -Path $log -Pattern 'EBUSY' -Quiet
  if ($busy) {
    Write-Host ''
    Write-Host '==== 输出目录里有文件被别的进程占着（EBUSY），走自动降级 ====' -ForegroundColor Yellow
    Write-Host '  release\win-unpacked\resources\*.asar 被占用时 electron-builder 删不掉它。' -ForegroundColor DarkGray
    Write-Host '  换到工作区外重新构建，再搬回来（被占的文件就地覆盖）。' -ForegroundColor DarkGray
    Write-Host ''
    & node (Join-Path $PSScriptRoot 'lib\pack-fallback.cjs') 2>&1 | Tee-Object -FilePath $log -Append
    $code = $LASTEXITCODE
  }
}
$cost = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)

Write-Host ''
if ($code -ne 0) {
  Write-Host "==== 打包失败（退出码 $code，耗时 ${cost}s）====" -ForegroundColor Red
  Write-Host '最后 40 行日志：' -ForegroundColor DarkGray
  if (Test-Path $log) {
    Get-Content $log -Tail 40 -Encoding UTF8 | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkGray }
  }
  Write-Host ''
  Write-Host '常见原因：' -ForegroundColor Yellow
  Write-Host '  · verify:asar 报「包内 X 与本地不一致」→ 有源码改动没重打，重跑一次本脚本即可'
  Write-Host '  · verify:asar 报「工具 N 个」→ 加减了工具栏却没同步 scripts\verify-asar.cjs 的断言'
  Write-Host '    （改断言，别改数字凑绿；v0.74.0 起就是这么红了好几个版本没人发现）'
  Write-Host '  · spawn / EPERM → 当前会话的沙箱不允许起子进程，需要放宽文件策略'
  Write-Host '  · process failed 2 / ERR_ELECTRON_BUILDER_CANNOT_EXECUTE，且桌面弹过'
  Write-Host '    「Error writing temporary file」→ NSIS 写不进 TEMP。降级一应该已经处理过；'
  Write-Host '    如果还是红，用 -TempDir 指一个确定可写的目录再跑一次'
  Write-Host ''
  if (-not $NoPause -and -not [Console]::IsInputRedirected) { Read-Host '按回车退出' | Out-Null }
  exit $code
}

$exePath = Join-Path $releaseDir $installer
if (-not (Test-Path $exePath)) {
  Write-Host '==== 命令成功，但没找到安装包 ====' -ForegroundColor Yellow
  Write-Host "  期望路径: $exePath"
  Write-Host '  检查 package.json 的 build.win 配置，或翻上面的日志。'
  if (-not $NoPause -and -not [Console]::IsInputRedirected) { Read-Host '按回车退出' | Out-Null }
  exit 1
}

$mb = [math]::Round((Get-Item $exePath).Length / 1MB, 1)
$latestYml = Join-Path $releaseDir 'latest.yml'
$ymlVersion = ''
if (Test-Path $latestYml) {
  $m = Select-String -Path $latestYml -Pattern 'version:\s*(\S+)' | Select-Object -First 1
  if ($m) { $ymlVersion = $m.Matches[0].Groups[1].Value }
}

Write-Host "==== 打包成功 v$version（耗时 ${cost}s）====" -ForegroundColor Green
Write-Host "  安装包  : release\$installer  ($mb MB)"
Write-Host "  更新清单: release\latest.yml  版本=$ymlVersion"

# latest.yml 的版本和 package.json 不一致，自动更新会推错包，必须当场喊出来
if ($ymlVersion -and $ymlVersion -ne $version) {
  Write-Host "  ⚠ 版本不一致：package.json=$version / latest.yml=$ymlVersion" -ForegroundColor Red
  Write-Host '    说明产物不是这一版打的，别发版。' -ForegroundColor Red
  if (-not $NoPause -and -not [Console]::IsInputRedirected) { Read-Host '按回车退出' | Out-Null }
  exit 2
}

Write-Host ''
Write-Host '  发版还有两步（本脚本不做，避免误发）：'
Write-Host '    npm run package:docs'
Write-Host '    node scripts/release.cjs --note   →  --check  →  真发  →  --verify'
Write-Host '    （说明正文在 scripts/release-notes/v<版本>.md）'

if (-not $NoPause -and -not [Console]::IsInputRedirected) { Read-Host '按回车退出' | Out-Null }
exit 0
