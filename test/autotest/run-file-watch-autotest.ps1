# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Project Editor active-file watch & Markdown preview live-sync regression gate
# (Windows counterpart of run-file-watch-autotest.sh).

param(
  [string]$AppBin = "",
  [string]$LogFile = ""
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$SuiteName = "file-watch"
$WatchdogSec = if ($env:FW_WATCHDOG_SEC) { [int]$env:FW_WATCHDOG_SEC } else { 240 }

if (-not $LogFile) {
  $LogFile = Join-Path $RootDir "traces\test-logs\file-watch-autotest.log"
}
New-Item -ItemType Directory -Path (Split-Path $LogFile -Parent) -Force | Out-Null

if (-not $AppBin) {
  . (Join-Path $RootDir "test\autotest\Resolve-DevAppBin.ps1")
  $AppBin = Resolve-DevAppBin -RootDir $RootDir
}

if (-not $AppBin -or -not (Test-Path $AppBin)) {
  throw "App binary not found or not executable: $AppBin"
}

$tempUserData = Join-Path $env:TEMP ("onward-fw-userdata-" + [guid]::NewGuid().ToString("N"))
$workDir = Join-Path $env:TEMP ("onward-fw-workspace-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempUserData -Force | Out-Null
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
  Set-Content -LiteralPath (Join-Path $workDir "README.md") -Value "# File Watch Workspace`n" -NoNewline -Encoding UTF8

  if (Test-Path $LogFile) {
    Remove-Item $LogFile -Force
  }

  Write-Host "=== File Watch Autotest ==="
  Write-Host "  Binary:        $AppBin"
  Write-Host "  Workspace:     $workDir"
  Write-Host "  User data dir: $tempUserData"
  Write-Host "  Watchdog:      ${WatchdogSec}s"
  Write-Host "  Log:           $LogFile"

  $env:ONWARD_DEBUG = "1"
  $env:ONWARD_REPO_ROOT = $RootDir
  $env:ONWARD_USER_DATA_DIR = $tempUserData
  $env:ONWARD_AUTOTEST = "1"
  $env:ONWARD_AUTOTEST_SUITE = $SuiteName
  $env:ONWARD_AUTOTEST_CWD = $workDir
  $env:ONWARD_AUTOTEST_EXIT = "1"

  node (Join-Path $RootDir "test\autotest\run-with-timeout.mjs") $WatchdogSec $AppBin *>> $LogFile
  $exitCode = $LASTEXITCODE

  if ($exitCode -eq 124) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch autotest exceeded ${WatchdogSec}s watchdog. Log: $LogFile"
  }

  if ($exitCode -ne 0) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch autotest exited with code $exitCode. Log: $LogFile"
  }

  if (-not (Select-String -Path $LogFile -Pattern "\[AutoTest\] === Autotest Completed ===" -Quiet)) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch autotest did not reach completion marker. Log: $LogFile"
  }

  if (-not (Select-String -Path $LogFile -Pattern "FW-05c-old-file-no-effect" -Quiet) -or
      -not (Select-String -Path $LogFile -Pattern "FW-12-external-conflict-banner-bilingual" -Quiet) -or
      -not (Select-String -Path $LogFile -Pattern "FW-13-refresh-preview-dirty-confirm" -Quiet)) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch autotest missing expected assertions (FW-01..FW-13). Log: $LogFile"
  }

  if ((Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" -Quiet) -or
      (Select-String -Path $LogFile -Pattern "totalFailed: [1-9][0-9]*" -Quiet) -or
      (Select-String -Path $LogFile -Pattern "FAIL AT-RT-no-runtime-errors" -Quiet)) {
    Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" -Context 0,30 | ForEach-Object { $_.ToString() } | Write-Host
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch autotest reported FAIL. Log: $LogFile"
  }

  Write-Host "File watch autotest PASS. Log: $LogFile"
} finally {
  Remove-Item Env:ONWARD_DEBUG -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_REPO_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_AUTOTEST -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_AUTOTEST_SUITE -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_AUTOTEST_CWD -ErrorAction SilentlyContinue
  Remove-Item Env:ONWARD_AUTOTEST_EXIT -ErrorAction SilentlyContinue

  Get-ChildItem -Path $RootDir -Filter "__autotest_*" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  if (Test-Path $tempUserData) {
    Remove-Item $tempUserData -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $workDir) {
    Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
