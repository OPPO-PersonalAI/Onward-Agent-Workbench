# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# GitStateMirror symlink suite (GSY-*) — Windows runner.
# Logical parity with run-git-state-mirror-symlink-autotest.sh: the fixture
# builder creates an NTFS JUNCTION (no admin required) instead of a POSIX
# symlink; realpathSync resolves junctions the same way, so the alias-gap class
# under test is identical.

param(
  [string]$AppBin,
  [string]$LogFile
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSCommandPath))
. (Join-Path $RepoRoot "test\autotest\Resolve-DevAppBin.ps1")

if (-not $AppBin) {
  $AppBin = Resolve-DevAppBin -RootDir $RepoRoot
}
if (-not $AppBin -or -not (Test-Path $AppBin)) {
  Write-Error "App binary not found: $AppBin`nRun a development build first: rm -rf out release && pnpm dist:dev"
  exit 1
}

$Suite = "git-state-mirror-symlink"
if (-not $LogFile) {
  $LogFile = Join-Path $RepoRoot "traces/test-logs/$Suite.log"
}
New-Item -ItemType Directory -Force (Split-Path -Parent $LogFile) | Out-Null
$ErrLogFile = "$LogFile.err"
if (Test-Path $LogFile) { Remove-Item $LogFile -Force }
if (Test-Path $ErrLogFile) { Remove-Item $ErrLogFile -Force }

$WatchdogSec = if ($env:WATCHDOG_SEC) { $env:WATCHDOG_SEC } else { "180" }
$RunTmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("onward-$Suite-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
$UserDataDir = Join-Path $RunTmpDir "user-data"
$FixtureDir = Join-Path $RunTmpDir "fixture"
New-Item -ItemType Directory -Force $UserDataDir | Out-Null
New-Item -ItemType Directory -Force $FixtureDir | Out-Null

$SubstDrive = $null
$SubstMounted = $false

try {
  # Pick an unused drive letter for the mapped-drive (subst) parity case (GSY-06).
  # Never touches any real user drive; always unmounted in `finally`.
  foreach ($letter in @("W","V","U","T","S","R","Q","P","O","N")) {
    if (-not (Test-Path "${letter}:\")) {
      $SubstDrive = "${letter}:"
      break
    }
  }

  $env:ONWARD_GSY_FIXTURE_DIR = $FixtureDir
  if ($SubstDrive) {
    $env:ONWARD_GSY_MAPPED_DRIVE = $SubstDrive
  }
  $FixtureJson = & node (Join-Path $RepoRoot "test\autotest\create-gsm-symlink-fixture.mjs")
  Remove-Item Env:\ONWARD_GSY_FIXTURE_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:\ONWARD_GSY_MAPPED_DRIVE -ErrorAction SilentlyContinue
  $Fixture = $FixtureJson | ConvertFrom-Json
  $NeutralCwd = $Fixture.neutralCwd
  $ManifestPath = $Fixture.manifestPath

  if ($SubstDrive -and $Fixture.tempRoot) {
    & subst $SubstDrive $Fixture.tempRoot
    if ($LASTEXITCODE -eq 0) {
      $SubstMounted = $true
    }
  }

  Write-Host "Starting GitStateMirror symlink autotest..."
  Write-Host "  Binary:        $AppBin"
  Write-Host "  Neutral cwd:   $NeutralCwd"
  Write-Host "  Manifest:      $ManifestPath"
  if ($SubstMounted) {
    Write-Host "  Subst drive:   $SubstDrive -> $($Fixture.tempRoot)"
  }
  Write-Host "  User data dir: $UserDataDir"
  Write-Host "  Watchdog:      ${WatchdogSec}s"
  Write-Host "  Log:           $LogFile"
  Write-Host ""

  $env:TMPDIR = $RunTmpDir
  $env:ONWARD_DEBUG = "1"
  $env:ONWARD_PERF_TRACE = "1"
  $env:ONWARD_REPO_ROOT = $RepoRoot
  $env:ONWARD_USER_DATA_DIR = $UserDataDir
  $env:ONWARD_AUTOTEST = "1"
  $env:ONWARD_AUTOTEST_SUITE = "git-state-mirror-symlink"
  $env:ONWARD_AUTOTEST_CWD = $NeutralCwd
  $env:ONWARD_AUTOTEST_FIXTURE_EXTRA = $ManifestPath
  $env:ONWARD_AUTOTEST_EXIT = "1"

  # Launch via Start-Process with separate stdout/stderr files so PowerShell 5.1
  # under $ErrorActionPreference="Stop" never turns Electron's stderr lines into
  # a terminating NativeCommandError. Quote paths explicitly for spaces in $AppBin.
  $TimeoutScript = Join-Path $RepoRoot "test\autotest\run-with-timeout.mjs"
  $NodeArgLine = '"{0}" {1} "{2}"' -f $TimeoutScript, $WatchdogSec, $AppBin
  $proc = Start-Process -FilePath "node" `
    -ArgumentList $NodeArgLine `
    -PassThru `
    -NoNewWindow `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $ErrLogFile `
    -Wait
  $AppExit = if ($null -ne $proc.ExitCode) { $proc.ExitCode } else { 0 }
  try { $proc.Dispose() } catch {}

  if (Test-Path $ErrLogFile) {
    $merged = $false
    for ($attempt = 0; $attempt -lt 25; $attempt++) {
      try {
        $errLines = Get-Content $ErrLogFile -ErrorAction Stop
        if ($errLines) {
          $errLines | Add-Content $LogFile -ErrorAction Stop
        }
        $merged = $true
        break
      } catch {
        Start-Sleep -Milliseconds 100
      }
    }
    if (-not $merged) {
      Write-Warning "Could not merge $ErrLogFile into $LogFile within 2.5s (file handle still releasing)."
    }
    Remove-Item $ErrLogFile -Force -ErrorAction SilentlyContinue
  }

  Write-Host ""
  Write-Host "=== Test log (last 60 lines) ==="
  if (Test-Path $LogFile) {
    Get-Content $LogFile -Tail 60
  }
  Write-Host ""

  $content = Get-Content $LogFile -Raw -ErrorAction SilentlyContinue
  if (-not $content) {
    Write-Host "GitStateMirror symlink autotest produced an empty log (0 bytes): $LogFile" -ForegroundColor Red
    exit 1
  }

  if ($content -match "\[AutoTest\] FAIL") {
    Write-Host "GitStateMirror symlink autotest FAILED" -ForegroundColor Red
    Select-String -Path $LogFile -Pattern "\[AutoTest\] FAIL" | ForEach-Object { Write-Host $_.Line -ForegroundColor Red }
    exit 1
  }
  if ($AppExit -ne 0) {
    Write-Host "GitStateMirror symlink autotest exited with code $AppExit" -ForegroundColor Red
    exit $AppExit
  }

  $markers = @(
    "GSY-00-fixture-loaded",
    "GSY-01-badge-renders-through-symlink-cwd",
    "GSY-02-dirty-flip-through-symlink-cwd",
    "GSY-03-badge-renders-through-real-cwd",
    "GSY-06-mapped-drive-or-alias-diff-and-root"
  )
  foreach ($m in $markers) {
    if ($content -notmatch [regex]::Escape($m)) {
      Write-Host "Missing $m marker; the suite may not have completed" -ForegroundColor Yellow
      Get-Content $LogFile -Tail 40
      exit 1
    }
  }

  Write-Host "GitStateMirror symlink autotest PASSED" -ForegroundColor Green
  Write-Host "  Log: $LogFile"
}
finally {
  Remove-Item $ErrLogFile -Force -ErrorAction SilentlyContinue
  foreach ($v in @("ONWARD_GSY_FIXTURE_DIR","ONWARD_GSY_MAPPED_DRIVE","TMPDIR","ONWARD_DEBUG","ONWARD_PERF_TRACE","ONWARD_REPO_ROOT","ONWARD_USER_DATA_DIR","ONWARD_AUTOTEST","ONWARD_AUTOTEST_SUITE","ONWARD_AUTOTEST_CWD","ONWARD_AUTOTEST_FIXTURE_EXTRA","ONWARD_AUTOTEST_EXIT")) {
    Remove-Item "Env:\$v" -ErrorAction SilentlyContinue
  }
  if ($SubstMounted -and $SubstDrive) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & subst $SubstDrive /D 2>$null } catch {}
    $ErrorActionPreference = $prevEap
  }
  Remove-Item -Recurse -Force $RunTmpDir -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath $RepoRoot -Force -Filter '__autotest_*' -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}
