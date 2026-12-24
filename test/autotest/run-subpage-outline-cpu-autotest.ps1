# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Windows twin of run-subpage-outline-cpu-autotest.sh (SOC-*): huge-HTML
# outline cap + windowed outline DOM + renderer CPU decay within 5s of
# exiting editor / git diff subpages. Any behavioural fix here MUST be
# mirrored in the .sh runner and vice versa.

param(
  [string]$AppBin = "",
  [string]$LogFile = "",
  [string]$ResultFile = ""
)

$RootDir = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
. (Join-Path $RootDir "test\autotest\Resolve-DevAppBin.ps1")

if (-not $AppBin) {
  $AppBin = Resolve-DevAppBin -RootDir $RootDir
}
if (-not $AppBin -or -not (Test-Path $AppBin)) {
  Write-Error "App binary not found. Run: rm -rf out release && pnpm dist:dev"
  exit 1
}

$AppName = [IO.Path]::GetFileNameWithoutExtension($AppBin)
if (-not $LogFile) {
  $LogFile = Join-Path $RootDir "traces/test-logs/subpage-outline-cpu-autotest.log"
}
if (-not $ResultFile) {
  $ResultFile = Join-Path $RootDir "traces/analysis/subpage-outline-cpu-autotest.json"
}
New-Item -ItemType Directory -Force (Split-Path -Parent $LogFile) | Out-Null
New-Item -ItemType Directory -Force (Split-Path -Parent $ResultFile) | Out-Null
$AppLogFile = "$LogFile.app"
$AppErrFile = "$LogFile.err"
foreach ($pathToClean in @($LogFile, $AppLogFile, $AppErrFile, $ResultFile)) {
  if (Test-Path $pathToClean) { Remove-Item $pathToClean -Force -ErrorAction SilentlyContinue }
}

$CdpPort = if ($env:CDP_PORT) { $env:CDP_PORT } else { "9343" }
$FixtureRoot = Join-Path $env:TEMP ("onward-subpage-outline-cpu-" + [guid]::NewGuid().ToString())
$UserDataDir = Join-Path $env:TEMP ("onward-subpage-outline-cpu-userdata-" + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Force -Path $FixtureRoot, $UserDataDir | Out-Null

$AppProcess = $null
$TestExit = 1
try {
  node (Join-Path $RootDir "test/autotest/create-subpage-outline-cpu-fixture.mjs") (Join-Path $FixtureRoot "repo")
  if ($LASTEXITCODE -ne 0) { throw "fixture builder failed (exit=$LASTEXITCODE)" }

  Write-Host "Starting subpage outline CPU autotest..."
  Write-Host "  Binary:   $AppBin"
  Write-Host "  Fixture:  $FixtureRoot\repo"
  Write-Host "  CDP port: $CdpPort"
  Write-Host "  Log:      $LogFile"

  # Exact-name kill only; never wildcard (process-management safety rule).
  taskkill /IM "$AppName.exe" /F 2>$null | Out-Null
  Start-Sleep -Milliseconds 500

  $env:ONWARD_REPO_ROOT = $RootDir
  $env:ONWARD_USER_DATA_DIR = $UserDataDir
  $env:ONWARD_AUTOTEST = "1"
  $env:ONWARD_AUTOTEST_SUITE = "subpage-outline-cpu-cdp"
  $env:ONWARD_AUTOTEST_CWD = (Join-Path $FixtureRoot "repo")
  $env:ONWARD_AUTOTEST_SKIP_CONSENT = "1"

  # Redirect app stdout/stderr to separate files so the CDP test driver can
  # write directly to $LogFile without hitting a Windows exclusive file lock.
  $AppProcess = Start-Process -FilePath $AppBin -ArgumentList "--remote-debugging-port=$CdpPort" `
    -RedirectStandardOutput $AppLogFile -RedirectStandardError $AppErrFile -PassThru -NoNewWindow

  $env:APP_NAME = $AppName
  $env:APP_MAIN_PID = "$($AppProcess.Id)"
  $env:CDP_PORT = $CdpPort
  $env:RESULT_PATH = $ResultFile
  node (Join-Path $RootDir "test/autotest/test-subpage-outline-cpu-cdp.mjs") 2>&1 | Tee-Object -FilePath $LogFile
  $TestExit = $LASTEXITCODE

  if (Test-Path $ResultFile) {
    Write-Host "=== Result JSON ==="
    Get-Content $ResultFile
  }
} finally {
  if ($AppProcess -and -not $AppProcess.HasExited) {
    Stop-Process -Id $AppProcess.Id -Force -ErrorAction SilentlyContinue
  }
  if ($AppProcess) {
    try { $AppProcess.WaitForExit(5000) | Out-Null } catch {}
    try { $AppProcess.Dispose() } catch {}
  }

  # Merge app stdout/stderr into $LogFile once the child process releases handles.
  foreach ($extraLog in @($AppLogFile, $AppErrFile)) {
    if (Test-Path $extraLog) {
      for ($attempt = 0; $attempt -lt 25; $attempt++) {
        try {
          $lines = Get-Content $extraLog -ErrorAction Stop
          if ($lines) {
            Add-Content -Path $LogFile -Value "`n=== $(Split-Path -Leaf $extraLog) ===" -ErrorAction Stop
            $lines | Add-Content -Path $LogFile -ErrorAction Stop
          }
          break
        } catch {
          Start-Sleep -Milliseconds 100
        }
      }
      Remove-Item $extraLog -Force -ErrorAction SilentlyContinue
    }
  }

  Remove-Item Env:\ONWARD_REPO_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_SUITE -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_CWD -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_SKIP_CONSENT -ErrorAction SilentlyContinue
  Remove-Item Env:\APP_NAME -ErrorAction SilentlyContinue
  Remove-Item Env:\APP_MAIN_PID -ErrorAction SilentlyContinue
  Remove-Item Env:\CDP_PORT -ErrorAction SilentlyContinue
  Remove-Item Env:\RESULT_PATH -ErrorAction SilentlyContinue

  Remove-Item -Recurse -Force $FixtureRoot, $UserDataDir -ErrorAction SilentlyContinue
  Get-ChildItem -Path $RootDir -Filter "__autotest_*" -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path $ResultFile)) {
  Write-Host "Subpage outline CPU autotest FAILED: missing result JSON ($ResultFile). Log: $LogFile" -ForegroundColor Red
  exit 1
}

if ($TestExit -ne 0) {
  Write-Host "Subpage outline CPU autotest FAILED (exit=$TestExit). Log: $LogFile" -ForegroundColor Red
  exit $TestExit
}

Write-Host "Subpage outline CPU autotest passed" -ForegroundColor Green
