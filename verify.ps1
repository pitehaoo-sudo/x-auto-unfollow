# 轻量检查 — 详细行为测试请用: node verify-behavior.js
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$man = Get-Content "$root\manifest.json" -Raw | ConvertFrom-Json
if ($man.version -notmatch '^2\.') { throw "unexpected version $($man.version)" }
Write-Host "[OK] manifest $($man.version)"
if (-not (Test-Path "$root\verify-behavior.js")) { throw "missing verify-behavior.js" }
Write-Host "[OK] verify-behavior.js present"
Write-Host "Run: node verify-behavior.js"
exit 0
