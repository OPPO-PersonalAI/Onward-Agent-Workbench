# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Project Editor JSON formatting regression gate — Windows counterpart of
# run-project-editor-json-format-autotest.sh. Keep both runners in logical
# parity (fixtures, isolated userData, suite name, completion/failure checks).

param(
  [string]$AppBin = "",
  [string]$LogFile = ""
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$SuiteName = "project-editor-json-format"

if (-not $LogFile) {
  $LogFile = Join-Path $RootDir "traces\test-logs\project-editor-json-format-autotest.log"
}
New-Item -ItemType Directory -Path (Split-Path $LogFile -Parent) -Force | Out-Null

if (-not $AppBin) {
  . (Join-Path $RootDir "test\autotest\Resolve-DevAppBin.ps1")
  $AppBin = Resolve-DevAppBin -RootDir $RootDir
}

if (-not $AppBin -or -not (Test-Path $AppBin)) {
  throw "App binary not found or not executable: $AppBin"
}

$FixtureSrc = Join-Path $RootDir "test\autotest\fixtures\project-editor-json-format"
if (-not (Test-Path $FixtureSrc)) {
  throw "Committed JSON format fixtures directory missing: $FixtureSrc"
}

$tempUserData = Join-Path $env:TEMP ("onward-pjf-userdata-" + [guid]::NewGuid().ToString("N"))
$fixtureWorkDir = Join-Path $env:TEMP ("onward-pjf-workspace-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempUserData -Force | Out-Null
New-Item -ItemType Directory -Path $fixtureWorkDir -Force | Out-Null

try {
  Copy-Item -Path (Join-Path $FixtureSrc "*") -Destination $fixtureWorkDir -Force

  if (Test-Path $LogFile) {
    Remove-Item $LogFile -Force
  }

  Write-Host "Starting Project Editor JSON format autotest..."
  Write-Host "  Binary:        $AppBin"
  Write-Host "  Workspace:     $fixtureWorkDir"
  Write-Host "  User data dir: $tempUserData"
  Write-Host "  Suite:         $SuiteName"
  Write-Host "  Log:           $LogFile"

  $env:ONWARD_DEBUG = "1"
  $env:ONWARD_REPO_ROOT = $RootDir
  $env:ONWARD_USER_DATA_DIR = $tempUserData
  $env:ONWARD_AUTOTEST = "1"
  $env:ONWARD_AUTOTEST_SUITE = $SuiteName
  $env:ONWARD_AUTOTEST_CWD = $fixtureWorkDir
  $env:ONWARD_AUTOTEST_EXIT = "1"

  node (Join-Path $RootDir "test\autotest\run-with-timeout.mjs") 240 $AppBin *>> $LogFile
  $exitCode = $LASTEXITCODE

  if ($exitCode -eq 124) {
    Get-Content $LogFile -Tail 120 | Write-Host
    throw "Project Editor JSON format autotest exceeded 240s watchdog. Log: $LogFile"
  }

  if ($exitCode -ne 0) {
    Get-Content $LogFile -Tail 120 | Write-Host
    throw "Project Editor JSON format autotest exited with code $exitCode. Log: $LogFile"
  }

  if (-not (Select-String -Path $LogFile -Pattern "\[AutoTest\] === Autotest Completed ===" -Quiet)) {
    Get-Content $LogFile -Tail 120 | Write-Host
    throw "Project Editor JSON format autotest did not reach completion marker. Log: $LogFile"
  }

  if (-not (Select-String -Path $LogFile -Pattern "PJF-14-trace-events-recorded" -Quiet)) {
    Get-Content $LogFile -Tail 120 | Write-Host
    throw "Project Editor JSON format autotest missing final PJF-14 assertion. Log: $LogFile"
  }

  if ((Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" -Quiet) -or
      (Select-String -Path $LogFile -Pattern "totalFailed: [1-9][0-9]*" -Quiet) -or
      (Select-String -Path $LogFile -Pattern "FAIL AT-RT-no-runtime-errors" -Quiet)) {
    Get-Content $LogFile -Tail 120 | Write-Host
    throw "Project Editor JSON format autotest reported FAIL. Log: $LogFile"
  }

  Write-Host "Project Editor JSON format autotest PASS. Log: $LogFile"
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
  if (Test-Path $fixtureWorkDir) {
    Remove-Item $fixtureWorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
