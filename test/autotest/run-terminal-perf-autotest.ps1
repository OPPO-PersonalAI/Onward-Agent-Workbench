# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0

# Terminal Performance autotest runner (Windows)
# For macOS/Linux, use run-terminal-perf-autotest.sh

param(
  [string]$AppBin,
  [string]$LogFile
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSCommandPath))
. (Join-Path $RootDir "test\autotest\Resolve-DevAppBin.ps1")

if (-not $AppBin) {
  $AppBin = Resolve-DevAppBin -RootDir $RootDir
}

if (-not $LogFile) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSCommandPath))
$LogFile = Join-Path $RepoRoot "traces/test-logs/onward-terminal-perf-autotest.log"
New-Item -ItemType Directory -Force (Split-Path -Parent $LogFile) | Out-Null
}

if (-not $AppBin -or -not (Test-Path $AppBin)) {
  Write-Error "App binary not found: $AppBin`nRun a development build first: rm -rf out release && pnpm dist:dev"
  exit 1
}

if (Test-Path $LogFile) {
  Remove-Item $LogFile -Force
}

$WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("onward-terminal-perf-work-" + [Guid]::NewGuid().ToString("N"))
$UserDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("onward-terminal-perf-user-data-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
New-Item -ItemType Directory -Force -Path $UserDataDir | Out-Null
Copy-Item -LiteralPath (Join-Path $RootDir "test\autotest\fixtures\terminal-perf\agy-sync-probe.mjs") -Destination (Join-Path $WorkDir "agy-sync-probe.mjs") -Force

Write-Host "Starting Terminal Performance autotest..."
Write-Host "  Binary:   $AppBin"
Write-Host "  CWD:      $WorkDir"
Write-Host "  Platform:  Windows"
Write-Host "  Log:      $LogFile"
Write-Host ""

$env:ONWARD_DEBUG = "1"
$env:ONWARD_AUTOTEST = "1"
$env:ONWARD_AUTOTEST_SUITE = "terminal-perf"
$env:ONWARD_AUTOTEST_CWD = $WorkDir
$env:ONWARD_AUTOTEST_EXIT = "1"
$env:ONWARD_USER_DATA_DIR = $UserDataDir

try {
  $proc = Start-Process -FilePath $AppBin -PassThru -RedirectStandardOutput $LogFile -RedirectStandardError "$LogFile.err" -NoNewWindow -Wait
  if (Test-Path "$LogFile.err") {
    Get-Content "$LogFile.err" | Add-Content $LogFile
    Remove-Item "$LogFile.err" -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item Env:\ONWARD_DEBUG -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_SUITE -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_CWD -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_EXIT -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_USER_DATA_DIR -ErrorAction SilentlyContinue
  if ($env:ONWARD_AUTOTEST_KEEP_TMP -ne "1") {
    if (Test-Path -LiteralPath $WorkDir) {
      Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $UserDataDir) {
      Remove-Item -LiteralPath $UserDataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Get-ChildItem -LiteralPath $RootDir -Force -Filter '__autotest_*' -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ""
Write-Host "=== Test log (last 120 lines) ==="
Get-Content $LogFile -Tail 120
Write-Host ""

$content = Get-Content $LogFile -Raw

if ($content -match "\[AutoTest\] FAIL") {
  Write-Host "Terminal Performance autotest FAILED" -ForegroundColor Red
  Write-Host ""
  Write-Host "=== Failure details ==="
  Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" | ForEach-Object { Write-Host $_.Line -ForegroundColor Red }
  exit 1
}

if ($content -notmatch "TP-14-prompt-send-button-releases-input-priority-keeping-focus" -or
    $content -notmatch "TP-15-hidden-alt-screen-1200kb-zero-drop-zero-garble" -or
    $content -notmatch "TP-16-hidden-alt-screen-overflow-safe-trim-and-repaint" -or
    $content -notmatch "TP-17-inline-rerender-ed3-no-scrollback-duplication" -or
    $content -notmatch "TP-18-visibility-restore-bounce-coalesces-pty-resize") {
  Write-Host "Missing TP-14..TP-18 result; the test may not have executed correctly" -ForegroundColor Yellow
  Get-Content $LogFile -Tail 40
  exit 1
}

Write-Host "Terminal Performance autotest PASSED" -ForegroundColor Green
Write-Host "  Log: $LogFile"
