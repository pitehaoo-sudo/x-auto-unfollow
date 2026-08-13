# 全项目验证 V2.1.7
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host "=== 1. Manifest ===" -ForegroundColor Cyan
$man = Get-Content ".\manifest.json" -Raw | ConvertFrom-Json
if ($man.version -ne "2.1.7") { throw "version want 2.1.7 got $($man.version)" }
Write-Host "[OK] version $($man.version)"

$required = @(
  "background.js",
  "lib/core-logic.js",
  "lib/job-races.js",
  "content/content.js",
  "content/network-hook.js",
  "popup/popup.js",
  "popup/popup.html",
  "manager/manager.js",
  "manager/manager.html",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-128.png",
  "verify-behavior.js",
  "verify-background-integration.js"
)
Write-Host "`n=== 2. Files ===" -ForegroundColor Cyan
foreach ($r in $required) {
  if (-not (Test-Path $r)) { throw "missing $r" }
  Write-Host "[OK] $r"
}

Write-Host "`n=== 3. Syntax (node --check) ===" -ForegroundColor Cyan
$js = @(
  "lib/core-logic.js",
  "lib/job-races.js",
  "content/content.js",
  "content/network-hook.js",
  "manager/manager.js",
  "popup/popup.js",
  "verify-behavior.js",
  "verify-background-integration.js"
)
# background.js uses importScripts — still parseable as JS statements
foreach ($j in $js) {
  node --check $j
  if ($LASTEXITCODE -ne 0) { throw "syntax fail $j" }
  Write-Host "[OK] syntax $j"
}
node --check background.js
if ($LASTEXITCODE -ne 0) { throw "syntax fail background.js" }
Write-Host "[OK] syntax background.js"

Write-Host "`n=== 4. Behavior tests ===" -ForegroundColor Cyan
node verify-behavior.js
if ($LASTEXITCODE -ne 0) { throw "behavior tests failed" }
node verify-background-integration.js
if ($LASTEXITCODE -ne 0) { throw "background integration tests failed" }

Write-Host "`n=== 5. Manifest content_scripts refs ===" -ForegroundColor Cyan
$cs = $man.content_scripts | ConvertTo-Json -Depth 5
if ($cs -notmatch "core-logic") { throw "manifest missing core-logic" }
if ($cs -notmatch "network-hook") { throw "manifest missing network-hook" }
Write-Host "[OK] content_scripts"

Write-Host "`n=== 6. Anti-regression greps ===" -ForegroundColor Cyan
$ct = Get-Content "content/content.js" -Raw
if ($ct -match "unfollow 按钮已不存在") { throw "ambiguous success back" }
if ($ct -match "\|\| STATE\.running\)") { throw "loose STOP still present" }
if ($ct -notmatch "waitForOwnFollowingAccount") { throw "missing resume wait" }
if ($ct -notmatch "savePendingAndNavigate") { throw "missing SAVE-before-nav" }
if ($ct -notmatch "res\?\.ok") { throw "SAVE ok check missing" }
$bg = Get-Content "background.js" -Raw
if ($bg -notmatch "ensureRestored") { throw "missing ensureRestored" }
if ($bg -notmatch "navigating") { throw "missing navigating" }
if ($bg -notmatch "purgeExpiredPendingJobs") { throw "missing purgeExpiredPendingJobs" }
if ($bg -notmatch "isPendingLive") { throw "missing isPendingLive" }
if ($bg -notmatch "ensureHeartbeat") { throw "missing ensureHeartbeat" }
if ($bg -notmatch "autoDiscardable") { throw "missing autoDiscardable protect" }
if ($bg -notmatch "JOB_TICK") { throw "missing JOB_TICK" }
if ($bg -notmatch "handleTabClosed") { throw "missing handleTabClosed" }
if ($bg -notmatch "onRemoved") { throw "missing tabs.onRemoved" }
if ($ct -notmatch "flushSleepWaiters") { throw "missing flushSleepWaiters" }
if ($ct -notmatch "shouldTreatAsListBottom") { throw "missing shouldTreatAsListBottom" }
$mgr = Get-Content "manager/manager.js" -Raw
if ($mgr -notmatch "i < 30") { throw "manager retry loop missing" }
if ($ct -notmatch "job-keepalive") { throw "missing job-keepalive port" }
if ($bg -match "state: job\.desiredState,\s*\n\s*running: res\.status\.running !== false,\s*\n\s*transitionUntil: 0") {
  throw "start ACK still clears transition protection"
}
$pop = Get-Content "popup/popup.js" -Raw
if ($pop -notmatch "getPreferredXTab") { throw "missing getPreferredXTab" }
if ($pop -notmatch "ensureOwnFollowing") { throw "missing ensureOwnFollowing" }
if ($pop -notmatch "waitTabComplete") { throw "missing waitTabComplete" }
Write-Host "[OK] greps"

Write-Host "`n==============================" -ForegroundColor Green
Write-Host "FULL PROJECT VERIFICATION PASSED" -ForegroundColor Green
Write-Host "==============================" -ForegroundColor Green
exit 0
