# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Windows twin of run-file-watch-stress-autotest.sh (FWS-01..10):
# File-watch & Markdown preview multi-Tab/multi-Task storm stress gate.

param(
  [string]$AppBin = "",
  [string]$LogFile = "",
  [string]$ResultFile = ""
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$CdpPort = if ($env:FWS_CDP_PORT) { $env:FWS_CDP_PORT } else { "9348" }
$WatchdogSec = if ($env:FWS_WATCHDOG_SEC) { [int]$env:FWS_WATCHDOG_SEC } else { 240 }

if (-not $LogFile) {
  $LogFile = Join-Path $RootDir "traces\test-logs\file-watch-stress-autotest.log"
}
if (-not $ResultFile) {
  $ResultFile = Join-Path $RootDir "traces\analysis\file-watch-stress-autotest.json"
}
New-Item -ItemType Directory -Path (Split-Path $LogFile -Parent) -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path $ResultFile -Parent) -Force | Out-Null

if (-not $AppBin) {
  . (Join-Path $RootDir "test\autotest\Resolve-DevAppBin.ps1")
  $AppBin = Resolve-DevAppBin -RootDir $RootDir
}

if (-not $AppBin -or -not (Test-Path $AppBin)) {
  throw "App binary not found or not executable: $AppBin"
}

$AppName = [IO.Path]::GetFileNameWithoutExtension($AppBin)
$tempUserData = Join-Path $env:TEMP ("onward-fws-userdata-" + [guid]::NewGuid().ToString("N"))
$workDir = Join-Path $env:TEMP ("onward-fws-work-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempUserData -Force | Out-Null
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
  if (Test-Path $LogFile) { Remove-Item $LogFile -Force }
  if (Test-Path $ResultFile) { Remove-Item $ResultFile -Force }

  Write-Host "=== File Watch Storm Stress Autotest ==="
  Write-Host "  Binary:        $AppBin"
  Write-Host "  App name:      $AppName"
  Write-Host "  CDP port:      $CdpPort"
  Write-Host "  Workspace:     $workDir"
  Write-Host "  User data dir: $tempUserData"
  Write-Host "  Watchdog:      ${WatchdogSec}s"
  Write-Host "  Log:           $LogFile"
  Write-Host "  Result:        $ResultFile"

  $env:APP_BIN = $AppBin
  $env:APP_NAME = $AppName
  $env:CDP_PORT = $CdpPort
  $env:USER_DATA_DIR = $tempUserData
  $env:WORK_DIR = $workDir
  $env:RESULT_PATH = $ResultFile

  node (Join-Path $RootDir "test\autotest\run-with-timeout.mjs") $WatchdogSec node (Join-Path $RootDir "test\autotest\test-file-watch-stress-cdp.mjs") *>> $LogFile
  $exitCode = $LASTEXITCODE

  if ($exitCode -eq 124) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch stress autotest exceeded ${WatchdogSec}s watchdog. Log: $LogFile"
  }

  if ($exitCode -ne 0) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch stress autotest exited with code $exitCode. Log: $LogFile"
  }

  if (Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" -Quiet) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "File watch stress autotest reported FAIL. Log: $LogFile"
  }

  $expectedMarkers = @(
    "FWS-01-multi-tab-task-topology-ready",
    "FWS-02-tier1-idle-cpu-and-zero-reads",
    "FWS-03-tier1-focus-flap-zero-unnecessary-reads",
    "FWS-04-tier2a-sustained-streaming-cpu-and-index",
    "FWS-05-tier2b-fast-60ms-anti-starvation",
    "FWS-06-tier2c-tab-task-hopping-zero-watch-leaks",
    "FWS-07-tier3-extreme-storm-native-ignores",
    "FWS-08-post-storm-convergence-active-and-secondary",
    "FWS-09-post-storm-quiescence-cpu-decay",
    "FWS-10-trace-integrity-and-zero-runtime-errors"
  )
  foreach ($marker in $expectedMarkers) {
    if (-not (Select-String -Path $LogFile -Pattern $marker -Quiet)) {
      Get-Content $LogFile -Tail 60 | Write-Host
      throw "File watch stress autotest missing expected assertion $marker. Log: $LogFile"
    }
  }

  Write-Host "File watch stress autotest PASS. Log: $LogFile"
} finally {
  Remove-Item Env:APP_BIN -ErrorAction SilentlyContinue
  Remove-Item Env:APP_NAME -ErrorAction SilentlyContinue
  Remove-Item Env:CDP_PORT -ErrorAction SilentlyContinue
  Remove-Item Env:USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:WORK_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:RESULT_PATH -ErrorAction SilentlyContinue

  Get-ChildItem -Path $RootDir -Filter "__autotest_*" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  if (Test-Path $tempUserData) {
    Remove-Item $tempUserData -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $workDir) {
    Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
