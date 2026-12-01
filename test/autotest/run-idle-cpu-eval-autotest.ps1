# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Windows twin of run-idle-cpu-eval-autotest.sh (ICE-01..07):
# Cross-platform Idle CPU Eval Gate covering S1 (1,500-loose-ref repo, 0 CLI status spawns),
# S2 (cd leave + tab close leak check), S3 (Project Editor file watch idle),
# S4 (window blurred & hidden idle, 0 recomputes & 0 CLI status spawns), and
# S5 (N=5 consecutive tracked-file edits clean <-> modified at 0 CLI status spawns).

param(
  [string]$AppBin = "",
  [string]$LogFile = "",
  [string]$ResultFile = "",
  [string]$BaselineFile = ""
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$CdpPort = if ($env:ICE_CDP_PORT) { $env:ICE_CDP_PORT } else { "0" }
$WatchdogSec = if ($env:ICE_WATCHDOG_SEC) { [int]$env:ICE_WATCHDOG_SEC } else { 260 }
if (-not $BaselineFile -and $env:BASELINE_PATH) {
  $BaselineFile = $env:BASELINE_PATH
}

if (-not $LogFile) {
  $LogFile = Join-Path $RootDir "traces\test-logs\idle-cpu-eval-autotest.log"
}
if (-not $ResultFile) {
  $ResultFile = Join-Path $RootDir "traces\analysis\idle-cpu-eval-autotest.json"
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
$tempUserData = Join-Path $env:TEMP ("onward-ice-userdata-" + [guid]::NewGuid().ToString("N"))
$workDir = Join-Path $env:TEMP ("onward-ice-work-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempUserData -Force | Out-Null
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
  if (Test-Path $LogFile) { Remove-Item $LogFile -Force }
  if (Test-Path $ResultFile) { Remove-Item $ResultFile -Force }

  Write-Host "=== Idle CPU Eval Autotest ==="
  Write-Host "  Binary:        $AppBin"
  Write-Host "  App name:      $AppName"
  Write-Host "  CDP port:      $CdpPort"
  Write-Host "  Workspace:     $workDir"
  Write-Host "  User data dir: $tempUserData"
  Write-Host "  Watchdog:      ${WatchdogSec}s"
  Write-Host "  Log:           $LogFile"
  Write-Host "  Result:        $ResultFile"
  if ($BaselineFile) {
    Write-Host "  Baseline:      $BaselineFile"
  }

  $env:APP_BIN = $AppBin
  $env:APP_NAME = $AppName
  $env:CDP_PORT = $CdpPort
  $env:USER_DATA_DIR = $tempUserData
  $env:WORK_DIR = $workDir
  $env:RESULT_PATH = $ResultFile
  $env:BASELINE_PATH = $BaselineFile

  node (Join-Path $RootDir "test\autotest\run-with-timeout.mjs") $WatchdogSec node (Join-Path $RootDir "test\autotest\test-idle-cpu-eval-cdp.mjs") *>> $LogFile
  $exitCode = $LASTEXITCODE

  Write-Host "--- Results ---"
  Select-String -Path $LogFile -Pattern "\[AutoTest\] (PASS|FAIL)|\[ICE phase\]|\[IdleCpuEval:RESULT\]|=== Idle CPU Eval Baseline Diff ===|  s[1-5]" |
    ForEach-Object { Write-Host $_.Line }

  if ($exitCode -eq 124) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "Idle CPU eval autotest exceeded ${WatchdogSec}s watchdog. Log: $LogFile"
  }

  if ($exitCode -ne 0) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "Idle CPU eval autotest exited with code $exitCode. Log: $LogFile"
  }

  if (Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" -Quiet) {
    Get-Content $LogFile -Tail 60 | Write-Host
    throw "Idle CPU eval autotest reported FAIL. Log: $LogFile"
  }

  $expectedMarkers = @(
    "ICE-01-fixtures-and-topology-ready",
    "ICE-02-s1-large-refs-multi-tab-idle",
    "ICE-03-s2-leave-and-close-tab-zero-leak",
    "ICE-04-s3-project-editor-file-watch-idle",
    "ICE-05-s4-window-unfocused-and-hidden-idle",
    "ICE-06-eval-report-and-zero-runtime-errors",
    "ICE-07-s5-tracked-edit-zero-spawn"
  )
  foreach ($marker in $expectedMarkers) {
    if (-not (Select-String -Path $LogFile -Pattern $marker -Quiet)) {
      Get-Content $LogFile -Tail 60 | Write-Host
      throw "Idle CPU eval autotest missing expected assertion $marker. Log: $LogFile"
    }
  }

  Write-Host "Idle CPU eval autotest PASS. Log: $LogFile Result: $ResultFile"
} finally {
  Remove-Item Env:APP_BIN -ErrorAction SilentlyContinue
  Remove-Item Env:APP_NAME -ErrorAction SilentlyContinue
  Remove-Item Env:CDP_PORT -ErrorAction SilentlyContinue
  Remove-Item Env:USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:WORK_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:RESULT_PATH -ErrorAction SilentlyContinue
  Remove-Item Env:BASELINE_PATH -ErrorAction SilentlyContinue

  Get-ChildItem -Path $RootDir -Filter "__autotest_*" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  if (Test-Path $tempUserData) {
    Remove-Item $tempUserData -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $workDir) {
    Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
