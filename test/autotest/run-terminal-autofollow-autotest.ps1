# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0

param(
  [string]$AppBin = "",
  [string]$LogFile = ""
)

$RootDir = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
$AppDir = Join-Path $RootDir "release\win-unpacked"

if (-not $AppBin) {
  $Candidates = Get-ChildItem -Path $AppDir -Filter "*.exe" -ErrorAction SilentlyContinue | Sort-Object Name
  if (-not $Candidates -or $Candidates.Count -eq 0) {
    Write-Error "No packaged .exe was found. Run: rm -rf out release && pnpm dist:dev"
    exit 1
  }
  $AppBin = $Candidates[0].FullName
}

if (-not $LogFile) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSCommandPath))
$LogFile = Join-Path $RepoRoot "traces/test-logs/onward-terminal-autofollow-autotest.log"
New-Item -ItemType Directory -Force (Split-Path -Parent $LogFile) | Out-Null
}

if (-not (Test-Path $AppBin)) {
  Write-Error "App binary not found: $AppBin"
  exit 1
}

if (Test-Path $LogFile) {
  Remove-Item $LogFile -Force
}

Write-Host "Starting terminal autofollow autotest..."

$UserDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("onward-terminal-autofollow-user-data-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $UserDataDir | Out-Null

$env:ONWARD_DEBUG = "1"
$env:ONWARD_AUTOTEST = "1"
$env:ONWARD_AUTOTEST_SUITE = "terminal-autofollow"
$env:ONWARD_AUTOTEST_CWD = $RootDir
$env:ONWARD_AUTOTEST_EXIT = "1"
$env:ONWARD_ROOT_CAUSE_DIAG = "1"
$env:ONWARD_USER_DATA_DIR = $UserDataDir
$env:NO_COLOR = "1"
$env:FORCE_COLOR = "0"
$env:CLICOLOR = "0"
$env:COLORTERM = ""
$env:TERM = "xterm-kitty"
$env:TERM_PROGRAM = "Apple_Terminal"
$env:TERM_PROGRAM_VERSION = "453"
$env:ITERM_SESSION_ID = "w0t0p0:autotest"
$env:VSCODE_PID = "99999"
$env:ANTIGRAVITY_CLI_ALIAS = "agy"
$env:CLAUDECODE = "1"
$env:CLAUDE_CODE_ENTRYPOINT = "cli"

try {
  $proc = Start-Process -FilePath $AppBin -PassThru -RedirectStandardOutput $LogFile -RedirectStandardError "$LogFile.err" -NoNewWindow -Wait
  if (Test-Path "$LogFile.err") {
    Get-Content "$LogFile.err" | Add-Content $LogFile
    Remove-Item "$LogFile.err" -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item "$LogFile.err" -Force -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_DEBUG -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_SUITE -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_CWD -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_AUTOTEST_EXIT -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_ROOT_CAUSE_DIAG -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_USER_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:\NO_COLOR -ErrorAction SilentlyContinue
  Remove-Item Env:\FORCE_COLOR -ErrorAction SilentlyContinue
  Remove-Item Env:\CLICOLOR -ErrorAction SilentlyContinue
  Remove-Item Env:\COLORTERM -ErrorAction SilentlyContinue
  Remove-Item Env:\TERM -ErrorAction SilentlyContinue
  Remove-Item Env:\TERM_PROGRAM -ErrorAction SilentlyContinue
  Remove-Item Env:\TERM_PROGRAM_VERSION -ErrorAction SilentlyContinue
  Remove-Item Env:\ITERM_SESSION_ID -ErrorAction SilentlyContinue
  Remove-Item Env:\VSCODE_PID -ErrorAction SilentlyContinue
  Remove-Item Env:\ANTIGRAVITY_CLI_ALIAS -ErrorAction SilentlyContinue
  Remove-Item Env:\CLAUDECODE -ErrorAction SilentlyContinue
  Remove-Item Env:\CLAUDE_CODE_ENTRYPOINT -ErrorAction SilentlyContinue
  if ($env:ONWARD_AUTOTEST_KEEP_TMP -ne "1" -and (Test-Path $UserDataDir)) {
    Remove-Item $UserDataDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Get-ChildItem -Path $RootDir -Filter "__autotest_*" -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "=== Test log (last 120 lines) ==="
if (Test-Path $LogFile) {
  Get-Content $LogFile -Tail 120
}
Write-Host ""

$logContent = Get-Content $LogFile -Raw -ErrorAction SilentlyContinue

if (-not $logContent) {
  Write-Error "Terminal autofollow autotest produced an empty log (0 bytes). Log: $LogFile"
  exit 1
}

if ($logContent -match "\[AutoTest\] FAIL") {
  Write-Error "Terminal autofollow autotest failed. Log: $LogFile"
  Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" | ForEach-Object { Write-Host $_.Line -ForegroundColor Red }
  exit 1
}

if ($logContent -notmatch "TA-15-ansi-color-output-preserved" -or $logContent -notmatch "TA-19-root-cause-diag-wheel-and-console-probe") {
  Write-Error "Terminal autofollow autotest did not complete (missing TA-15 or TA-19). Log: $LogFile"
  Get-Content $LogFile -Tail 120
  exit 1
}

Write-Host "Terminal autofollow autotest passed. Log: $LogFile"
