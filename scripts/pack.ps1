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

.PARAMETER NoPause
  跑完直接退出，不等人按回车（AI / CI 用）。

.PARAMETER SkipTests
  跳过 npm test，只打包。**调试用**：正常发版绝不能跳过，
  测试里包含「提交前自检」和 6032 条判定。

.PARAMETER SkipFallback
  关掉「输出目录被占用」的自动降级（默认开）。只在排查降级本身时用。

.NOTES
  关于自动降级（v0.76.5 起）：electron-builder 打 nsis 前会清空 release\win-unpacked，
  如果里面的 resources\*.asar 正被别的进程拿着（实测是本会话的宿主进程），
  它会死在 EBUSY/unlink。这不代表代码有问题，但脚本不能就此「红了等人手工绕」。
  所以日志里一旦出现 EBUSY，就转去 scripts\lib\pack-fallback.cjs：
  换到工作区外重新构建 → 搬回来（被占的文件按字节就地覆盖）→ 再跑一次 verify:asar。
  降级只吞「被占用」，不吞测试失败或一致性失败 —— 那些照样非 0 退出。

.EXAMPLE
  # 人：双击或直接运行
  .\scripts\pack.ps1

.EXAMPLE
  # AI / CI：不暂停，靠退出码判断成败
  powershell -NoProfile -File .\scripts\pack.ps1 -NoPause
#>
[CmdletBinding()]
param(
  [switch]$NoPause,
  [switch]$SkipTests,
  [switch]$SkipFallback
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

Write-Host ''
Write-Host "==== 打包 测试工作台 v$version ====" -ForegroundColor Cyan
Write-Host "  项目  : $root"
Write-Host "  日志  : $log"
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

<#
  自动降级：只在日志里确实出现 EBUSY/unlink 时才走。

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
