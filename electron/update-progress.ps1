param()
# 测试工作台 · 半静默更新小窗（v1.14.0）
#
# 谁在跑：updater.js 把本文件复制到下载目录，由隐藏的等待器在旧进程退出后拉起。
# 做什么：显示自绘进度窗 → 以 /S 静默启动 NSIS 安装包（会弹 UAC，需要用户点是）
#          → 等安装器退出 → 成功就重新打开应用；失败留在窗口里给「重试」。
# 进度的口径：只有「安装器已退出且代码为 0」才显示 100%。NSIS 静默安装不报
#         解包/复制进度，所以安装阶段用不确定动画条，不编造百分比或文件数。
# 输入全部走环境变量（中文/空格路径不拼进命令行）：
#   TT_WAIT_TARGET 安装包绝对路径；TT_WAIT_LOG 等待器日志；
#   TT_WAIT_RELAUNCH 装完要打开的 exe。TT_PROGRESS_DEMO_MS 只给自动化走查用。
$ErrorActionPreference = 'Stop'
$script:target = [string]$env:TT_WAIT_TARGET
$script:logPath = [string]$env:TT_WAIT_LOG
$script:relaunch = [string]$env:TT_WAIT_RELAUNCH
$script:demoMs = 0
[void][int]::TryParse([string]$env:TT_PROGRESS_DEMO_MS, [ref]$script:demoMs)
$script:shotBase = [string]$env:TT_PROGRESS_SHOT
$script:shotBusy = $false
$script:shotDone = $false
$script:shotFailed = $false

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:state = 'launching'
$script:proc = $null
$script:errText = ''
$script:anim = 0.0
$script:watch = [System.Diagnostics.Stopwatch]::StartNew()
$script:doneAt = -1
$script:demoUntil = -1
$script:hoverClose = $false
$script:relaunched = $false
$script:fixture = '正在更新 测试工作台'
$script:dotNet = 0L

# 逻辑尺寸按 96dpi 设计，实际按显示器 DPI 等比放大；圆角、文字、进度条都跟着走。
$script:s = 1.0
try {
  $scr = [System.Windows.Forms.Screen]::PrimaryScreen
  if ($scr) {
    $g0 = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
    $script:s = [Math]::Max(1.0, [Math]::Round($g0.DpiX / 96.0, 2))
    $g0.Dispose()
  }
} catch { $script:s = 1.0 }
if ($env:TT_PROGRESS_SCALE) {
  $tryS = 1.0
  if ([double]::TryParse([string]$env:TT_PROGRESS_SCALE, [ref]$tryS)) { $script:s = [Math]::Max(1.0, [Math]::Min(3.0, $tryS)) }
}
$sc = $script:s
$W = [int](380 * $sc)
$H = [int](148 * $sc)

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  if ($r -le 0.01) { $p.AddRectangle((New-Object System.Drawing.RectangleF($x, $y, $w, $h))); return $p }
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$script:fontTitle = New-Object System.Drawing.Font('Microsoft YaHei UI', [single](16.5 * $sc), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$script:fontStatus = New-Object System.Drawing.Font('Microsoft YaHei UI', [single](13.5 * $sc), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$script:fontSmall = New-Object System.Drawing.Font('Microsoft YaHei UI', [single](11.5 * $sc), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$script:fontLink = New-Object System.Drawing.Font('Microsoft YaHei UI', [single](12.5 * $sc), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)

$script:form = New-Object System.Windows.Forms.Form
$form = $script:form
$form.Text = '正在更新 测试工作台'
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
# 半静默更新的进度窗固定在主屏工作区右下角（不居中、不挡正在操作的窗口，也不压任务栏）
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.ShowInTaskbar = $false
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::White
$form.ClientSize = New-Object System.Drawing.Size($W, $H)
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None

function Set-UBottomRight {
  $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $gap = [int](12 * $sc)
  $x = [Math]::Max($wa.Left, $wa.Right - $form.Width - $gap)
  $y = [Math]::Max($wa.Top, $wa.Bottom - $form.Height - $gap)
  $form.Location = New-Object System.Drawing.Point([int]$x, [int]$y)
  return $wa
}
$script:wa = Set-UBottomRight
# v1.14.0 实机反馈修复：动画每 33ms 重绘一次。WinForms 默认不双缓冲，整窗 Invalidate 会先擦白再画，
# 肉眼就是整扇窗频闪。打开双缓冲（全部在后台位图里画完再一次性上屏），并且动画时只让进度条那一小块失效。
# WinForms 把 DoubleBuffered 设成 protected，PowerShell 直接点不到；用反射调它自己的 setter。
# setter 内部就是 SetStyle(OptimizedDoubleBuffer | AllPaintingInWmPaint)，句柄创建前设置已够生效；
# UpdateStyles 同样是 protected，这里不需要也不会去点。
$script:nonPublic = [System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic
$script:dbProp = [System.Windows.Forms.Control].GetProperty('DoubleBuffered', $script:nonPublic)
$script:dbProp.SetValue($form, $true, $null)
$regionPath = New-RoundedPath ([single]0) ([single]0) ([single]$W) ([single]$H) ([single](12 * $sc))
$form.Region = New-Object System.Drawing.Region($regionPath)
$regionPath.Dispose()
$form.BackColor = [System.Drawing.Color]::White
$script:barInvalidRect = New-Object System.Drawing.Rectangle([int](22 * $sc), [int](80 * $sc), [int](336 * $sc), [int](12 * $sc))

$script:fmtLeft = New-Object System.Drawing.StringFormat
$script:fmtLeft.Alignment = [System.Drawing.StringAlignment]::Near
$script:fmtLeft.LineAlignment = [System.Drawing.StringAlignment]::Near
$script:fmtLeft.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter
$script:fmtLeft.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
$script:fmtRight = New-Object System.Drawing.StringFormat
$script:fmtRight.Alignment = [System.Drawing.StringAlignment]::Far
$script:fmtRight.LineAlignment = [System.Drawing.StringAlignment]::Near
$script:fmtRight.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter
$script:fmtRight.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap

function Test-Hit($x, $y, $l, $t, $w, $h) {
  return (($x -ge $l * $sc) -and ($x -le ($l + $w) * $sc) -and ($y -ge $t * $sc) -and ($y -le ($t + $h) * $sc))
}

function Write-Ulog([string]$message) {
  try {
    if ($script:logPath) {
      $line = '[{0:HH:mm:ss}] {1}' -f (Get-Date), $message
      [System.IO.File]::AppendAllText($script:logPath, $line + "`r`n", [System.Text.Encoding]::UTF8)
    }
  } catch { }
}

function Save-Ushot([string]$suffix) {
  if (-not $script:shotBase) { return }
  try {
    $bmp = New-Object System.Drawing.Bitmap($W, $H)
    $form.DrawToBitmap($bmp, (New-Object System.Drawing.Rectangle(0, 0, $W, $H)))
    $bmp.Save(($script:shotBase + $suffix), [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Ulog ('screenshot saved: ' + $suffix)
  } catch { Write-Ulog ('screenshot failed: ' + $_.Exception.Message) }
}

$form.Add_Paint({
  param($sender, $e)
  try {
    $g = $e.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $g.Clear([System.Drawing.Color]::White)
    $s = $sc
    $ink = [System.Drawing.Color]::FromArgb(31, 31, 31)
    $muted = [System.Drawing.Color]::FromArgb(102, 102, 102)
    $soft = [System.Drawing.Color]::FromArgb(80, 110, 160)
    $blue = [System.Drawing.Color]::FromArgb(22, 119, 255)
    $red = [System.Drawing.Color]::FromArgb(207, 19, 34)

    # 1px 外框和标题
    $bp = New-RoundedPath ([single](0.5 * $s)) ([single](0.5 * $s)) ([single]($W - 1.0)) ([single]($H - 1.0)) ([single](11.5 * $s))
    $penBorder = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(222, 226, 230), [single](1.0))
    $g.DrawPath($penBorder, $bp)
    $penBorder.Dispose(); $bp.Dispose()
    $bTitle = New-Object System.Drawing.SolidBrush($ink)
    $g.DrawString($script:fixture, $script:fontTitle, $bTitle, ([System.Drawing.RectangleF]::new([single](24 * $s), [single](17 * $s), [single](300 * $s), [single](26 * $s))), $script:fmtLeft)
    $bTitle.Dispose()

    # 关闭 X：安装中不响应也不显眼；失败后可点
    $xColor = [System.Drawing.Color]::FromArgb(170, 170, 170)
    if ($script:state -eq 'error') { $xColor = [System.Drawing.Color]::FromArgb(110, 110, 110) }
    if ($script:hoverClose -and $script:state -eq 'error' -and $sender) {
      $hb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(242, 243, 245))
      $g.FillEllipse($hb, [single](338 * $s), [single](14 * $s), [single](28 * $s), [single](28 * $s))
      $hb.Dispose()
      $xColor = [System.Drawing.Color]::FromArgb(31, 31, 31)
    }
    $xpen = New-Object System.Drawing.Pen($xColor, [single]([Math]::Max(1.0, 1.3 * $s)))
    $xpen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $xpen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $cx = [single](352 * $s); $cy = [single](28 * $s); $r = [single](4.8 * $s)
    $g.DrawLine($xpen, ($cx - $r), ($cy - $r), ($cx + $r), ($cy + $r))
    $g.DrawLine($xpen, ($cx + $r), ($cy - $r), ($cx - $r), ($cy + $r))
    $xpen.Dispose()

    # 状态文案（左）与可信的进度口径（右）
    $status = '正在启动安装程序'
    $right = ''
    $detail = '如弹出「用户账户控制」，请点「是」'
    $rightColor = $muted
    if ($script:state -eq 'waiting') { $status = '正在准备更新'; $detail = '请稍候' }
    if ($script:state -eq 'installing') { $status = '正在安装更新'; $right = '请稍候'; $detail = '安装器正在静默处理，请勿关闭本窗口' }
    if ($script:state -eq 'done') { $status = '更新完成，正在启动'; $right = '100%'; $rightColor = $ink; $detail = $script:doneMessage }
    if ($script:state -eq 'error') { $status = '更新没有完成'; $right = '未安装'; $rightColor = $red; $detail = $script:errText }
    $bText = New-Object System.Drawing.SolidBrush($ink)
    $g.DrawString($status, $script:fontStatus, $bText, ([System.Drawing.RectangleF]::new([single](24 * $s), [single](53 * $s), [single](250 * $s), [single](22 * $s))), $script:fmtLeft)
    $bText.Dispose()
    if ($right) {
      $bRight = New-Object System.Drawing.SolidBrush($rightColor)
      $g.DrawString($right, $script:fontStatus, $bRight, ([System.Drawing.RectangleF]::new([single](244 * $s), [single](53 * $s), [single](112 * $s), [single](22 * $s))), $script:fmtRight)
      $bRight.Dispose()
    }

    # 进度条：安装阶段只有不确定动画；安装器返回 0 才整条填满
    $barX = [single](24 * $s); $barY = [single](82 * $s); $barW = [single](332 * $s); $barH = [single](6 * $s)
    $track = New-RoundedPath $barX $barY $barW $barH ([single](3 * $s))
    $bTrack = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(237, 240, 244))
    $g.FillPath($bTrack, $track); $bTrack.Dispose()
    $bBlue = New-Object System.Drawing.SolidBrush($blue)
    if ($script:state -eq 'done') {
      $g.FillPath($bBlue, $track)
    } elseif ($script:state -eq 'installing' -or $script:state -eq 'launching') {
      $g.SetClip($track)
      $segW = [single]($barW * 0.32)
      $travel = [double](($barW + $segW) * (($script:anim % 1000) / 1000.0))
      $segX = [single]($barX - $segW + $travel)
      $seg = New-RoundedPath $segX $barY $segW $barH ([single](3 * $s))
      $g.FillPath($bBlue, $seg); $seg.Dispose()
      $g.ResetClip()
    }
    $bBlue.Dispose(); $track.Dispose()

    # 底部说明；失败时把重试放右边
    $detailW = 332
    if ($script:state -eq 'error') { $detailW = 260 }
    $bMuted = New-Object System.Drawing.SolidBrush($muted)
    $g.DrawString([string]$detail, $script:fontSmall, $bMuted, ([System.Drawing.RectangleF]::new([single](24 * $s), [single](103 * $s), [single]($detailW * $s), [single](22 * $s))), $script:fmtLeft)
    $bMuted.Dispose()
    if ($script:state -eq 'error') {
      $bLink = New-Object System.Drawing.SolidBrush($blue)
      $g.DrawString('重试', $script:fontLink, $bLink, ([System.Drawing.RectangleF]::new([single](294 * $s), [single](101 * $s), [single](62 * $s), [single](22 * $s))), $script:fmtRight)
      $bLink.Dispose()
    }
  } catch {
    Write-Ulog ('paint error: ' + $_.Exception.Message)
  }
})

$script:doneMessage = '马上为你打开新版本…'

function Set-Ufail([string]$message) {
  $script:state = 'error'
  $script:errText = [string]$message
  Write-Ulog ('ERROR ' + $script:errText)
  try { $form.Invalidate() } catch { }
}

function Complete-Uinstall([string]$how) {
  $script:doneAt = $script:watch.ElapsedMilliseconds
  $script:state = 'done'
  $script:doneMessage = '马上为你打开新版本…'
  Write-Ulog ('update ' + $how + ' succeeded at ' + [Math]::Round($script:watch.Elapsed.TotalSeconds, 1) + 's')
  if ($script:demoMs -le 0) {
    if ($script:relaunch -and (Test-Path -LiteralPath $script:relaunch)) {
      try {
        $wd = Split-Path -Parent $script:relaunch
        $np = Start-Process -FilePath $script:relaunch -WorkingDirectory $wd -PassThru
        $script:relaunched = $true
        Write-Ulog ('relaunch issued pid=' + $np.Id + ' exe=' + $script:relaunch)
      } catch {
        $script:doneMessage = '更新已完成，请手动打开测试工作台'
        Write-Ulog ('relaunch failed: ' + $_.Exception.Message)
      }
    } else {
      $script:doneMessage = '更新已完成，请手动打开测试工作台'
      Write-Ulog ('relaunch skipped: exe not found: ' + $script:relaunch)
    }
  } else {
    $script:doneMessage = '演示完成（没有真的安装）'
  }
  try { $form.Invalidate() } catch { }
}

function Start-Uinstaller {
  $script:proc = $null
  $script:doneAt = -1
  $script:errText = ''
  $script:state = 'launching'
  Write-Ulog ('requesting elevation and launching silent setup: ' + $script:target)
  try { $form.Refresh(); [System.Windows.Forms.Application]::DoEvents() } catch { }
  try {
    if (-not $script:target -or -not (Test-Path -LiteralPath $script:target)) { throw '安装包不见了，可能被清理软件删掉了' }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $script:target
    $psi.Arguments = '/S'
    $psi.UseShellExecute = $true
    $psi.Verb = 'runas'
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.WorkingDirectory = Split-Path -Parent $script:target
    $p = [System.Diagnostics.Process]::Start($psi)
    if ($null -eq $p) { throw '安装程序没有启动起来' }
    $script:proc = $p
    $script:state = 'installing'
    Write-Ulog ('silent installer running pid=' + $p.Id)
    try { $form.Invalidate() } catch { }
  } catch {
    $msg = [string]$_.Exception.Message
    if ($msg -match '取消|cancel') { $msg = '管理员确认被取消了，可以点「重试」再装一次' }
    else { $msg = '安装程序没能启动：' + $msg }
    Set-Ufail $msg
  }
}

$form.Add_Shown({
  # 显示前再按真实窗体尺寸和当前工作区定位一次，并把实测位置写进日志供自动核对
  $script:wa = Set-UBottomRight
  $b = $form.Bounds
  Write-Ulog ('progress window shown doubleBuffered=' + $script:dbProp.GetValue($form, $null) + ' bounds=' + $b.X + ',' + $b.Y + ',' + $b.Width + ',' + $b.Height + ' workingArea=' + $script:wa.Left + ',' + $script:wa.Top + ',' + $script:wa.Right + ',' + $script:wa.Bottom + ' gap=' + [int](12 * $sc))
  $script:anim = 0.0
  if ($script:demoMs -gt 0) {
    $script:state = 'installing'
    $script:demoUntil = $script:watch.ElapsedMilliseconds + $script:demoMs
    Write-Ulog ('demo mode: pretend install for ' + $script:demoMs + 'ms, no elevation')
    try { $form.Invalidate() } catch { }
    return
  }
  Start-Uinstaller
})

$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 33
$script:timer.Add_Tick({
  try {
    $script:anim = $script:anim + 12.0
    if ($script:anim -ge 1000.0) { $script:anim = $script:anim - 1000.0 }
    $now = $script:watch.ElapsedMilliseconds
    if ($script:state -eq 'installing') {
      if ($script:demoMs -gt 0) {
        if (-not $script:shotBusy -and $script:shotBase -and ($now -gt ($script:demoUntil - $script:demoMs + 450))) {
          $script:shotBusy = $true
          Save-Ushot '-installing.png'
        }
        if ($now -ge $script:demoUntil) {
          if ($env:TT_PROGRESS_DEMO_FAIL) { Set-Ufail '演示失败：管理员确认被取消了，可以点「重试」再装一次' }
          else { Complete-Uinstall 'demo' }
        }
      } elseif ($script:proc) {
        $exited = $false
        try { $exited = $script:proc.HasExited } catch { $exited = $true }
        if ($exited) {
          $code = -999
          try { $code = [int]$script:proc.ExitCode } catch { $code = -999 }
          Write-Ulog ('silent installer exited code=' + $code + ' at ' + [Math]::Round($script:watch.Elapsed.TotalSeconds, 1) + 's')
          if ($code -eq 0) { Complete-Uinstall 'installer' }
          else { Set-Ufail ('安装器返回错误（代码 ' + $code + '）。点「重试」再试一次，或点右上角 × 回到旧版本') }
        }
      }
    }
    if ($script:state -eq 'done' -and $script:shotBase -and -not $script:shotDone) {
      $script:shotDone = $true
      Save-Ushot '-done.png'
    }
    if ($script:state -eq 'error' -and $script:shotBase -and -not $script:shotFailed) {
      $script:shotFailed = $true
      Save-Ushot '-error.png'
    }
    if ($script:state -eq 'done' -and $script:doneAt -ge 0 -and ($now - $script:doneAt) -ge 1100) {
      $script:timer.Stop()
      Write-Ulog 'progress window closing after success'
      $form.Close()
      return
    }
    if ($script:state -eq 'installing' -or $script:state -eq 'launching') {
      $form.Invalidate($script:barInvalidRect)
    } else {
      $form.Invalidate()
    }
  } catch {
    Write-Ulog ('timer error: ' + $_.Exception.Message)
  }
})

$form.Add_MouseMove({
  param($sender, $e)
  $over = ($script:state -eq 'error') -and (Test-Hit $e.X $e.Y 334 10 38 34)
  if ($over -ne $script:hoverClose) {
    $script:hoverClose = $over
    try { if ($over) { $form.Cursor = [System.Windows.Forms.Cursors]::Hand } else { $form.Cursor = [System.Windows.Forms.Cursors]::Default } } catch { }
    try { $form.Invalidate() } catch { }
  }
})
$form.Add_MouseLeave({ $script:hoverClose = $false; try { $form.Cursor = [System.Windows.Forms.Cursors]::Default } catch { } })
$form.Add_MouseClick({
  param($sender, $e)
  if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
  if ($script:state -ne 'error') { return } # 安装中不提供关闭，避免用户误以为取消了安装
  if (Test-Hit $e.X $e.Y 294 98 62 28) {
    Write-Ulog 'user clicked retry'
    Start-Uinstaller
    return
  }
  if (Test-Hit $e.X $e.Y 334 10 38 34) {
    Write-Ulog 'user closed error window'
    $form.Close()
  }
})
$form.Add_KeyDown({
  param($sender, $e)
  if ($script:state -ne 'error') { return }
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Enter) { Start-Uinstaller }
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) { $form.Close() }
})
$form.KeyPreview = $true

$form.Add_FormClosing({
  param($sender, $e)
  try { $script:timer.Stop() } catch { }
  Write-Ulog ('progress form closing state=' + $script:state)
  if ($script:state -eq 'error' -and -not $script:relaunched -and $script:demoMs -le 0) {
    # 安装失败/取消了：把旧版本重新打开，别让用户对着空桌面发呆
    if ($script:relaunch -and (Test-Path -LiteralPath $script:relaunch)) {
      try {
        Start-Process -FilePath $script:relaunch -WorkingDirectory (Split-Path -Parent $script:relaunch) | Out-Null
        $script:relaunched = $true
        Write-Ulog 'old app reopened after failure/cancel'
      } catch { Write-Ulog ('reopen after failure failed: ' + $_.Exception.Message) }
    }
  }
})
$form.Add_FormClosed({
  try { $script:fontTitle.Dispose(); $script:fontStatus.Dispose(); $script:fontSmall.Dispose(); $script:fontLink.Dispose() } catch { }
  try { $script:fmtLeft.Dispose(); $script:fmtRight.Dispose() } catch { }
})

Write-Ulog ('progress helper start demoMs=' + $script:demoMs + ' scale=' + $sc)
try {
  $script:timer.Start()
  [void]$form.ShowDialog()
} catch {
  Write-Ulog ('fatal: ' + $_.Exception.Message)
  exit 1
}
Write-Ulog 'progress helper exit'
exit 0
