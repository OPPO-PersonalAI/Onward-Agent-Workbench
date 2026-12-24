# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Windows PowerShell 5.1 counterpart of run-smb-netdrive-chaos-autotest.sh.
# Runs `test/autotest/bench-smb-netdrive-chaos.mjs` Mode A (`--mode simulated`)
# and enforces `fail === 0 && warn === 0 && leakedProcs === 0`.
# When `-LiveRoot` or `$env:ONWARD_SMB_CHAOS_LIVE_ROOT` is set, also runs
# Mode B (`--mode live --iterations 3`) with SHA-256 read-only integrity verification.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File test/autotest/run-smb-netdrive-chaos-autotest.ps1 [-AppBin <path>] [-LogFile <path>] [-LiveRoot <path>]

param(
  [string]$AppBin = "",
  [string]$LogFile = "",
  [string]$LiveRoot = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = if ($env:REPO_ROOT) { $env:REPO_ROOT } else { (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path }
if (-not $LogFile) {
  $LogFile = Join-Path $RepoRoot "traces\test-logs\smb-netdrive-chaos.log"
}
if (-not $LiveRoot -and $env:ONWARD_SMB_CHAOS_LIVE_ROOT) {
  $LiveRoot = $env:ONWARD_SMB_CHAOS_LIVE_ROOT
}

$LogDir = Split-Path -Parent $LogFile
if (-not (Test-Path -LiteralPath $LogDir)) {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
}

$ResultsDir = Join-Path $RepoRoot "test\autotest\results\smb-netdrive-chaos"
if (-not (Test-Path -LiteralPath $ResultsDir)) {
  New-Item -ItemType Directory -Force -Path $ResultsDir | Out-Null
}
$ScorecardPath = Join-Path $ResultsDir "scorecard.json"
$LiveScorecardPath = Join-Path $ResultsDir "scorecard-live.json"

# Defence-in-depth: sweep __autotest_* leftovers in the repo root on exit.
$cleanup = {
  Get-ChildItem -LiteralPath $RepoRoot -Filter "__autotest_*" -Force -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}
Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action $cleanup | Out-Null

function Invoke-LoggedCommand {
  param(
    [string]$FilePath,
    [string[]]$Arguments,
    [string]$OutLog,
    [switch]$Append
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    if ($Append) {
      & $FilePath @Arguments 2>&1 | Tee-Object -FilePath $OutLog -Append | Out-Host
    } else {
      & $FilePath @Arguments 2>&1 | Tee-Object -FilePath $OutLog | Out-Host
    }
    return [int]$LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

Push-Location $RepoRoot
try {
  Remove-Item -LiteralPath $ScorecardPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $LiveScorecardPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $LogFile -Force -ErrorAction SilentlyContinue

  # Prerequisite check: ensure compiled out/main chunks exist.
  $gitUtilsChunk = Get-ChildItem -Path (Join-Path $RepoRoot "out\main") -Filter "git-utils-*.js" -ErrorAction SilentlyContinue | Select-Object -First 1
  $workerEntry = Join-Path $RepoRoot "out\main\git-state-mirror-worker-entry.js"
  if (-not $gitUtilsChunk -or -not (Test-Path -LiteralPath $workerEntry)) {
    "[smb-netdrive-chaos] out/main chunks missing - running pnpm build..." | Tee-Object -FilePath $LogFile
    $buildRc = Invoke-LoggedCommand -FilePath "pnpm" -Arguments @("build") -OutLog $LogFile -Append
    if ($buildRc -ne 0) {
      "[smb-netdrive-chaos] Prerequisite pnpm build failed (exit=$buildRc)" | Tee-Object -FilePath $LogFile -Append
      exit $buildRc
    }
  }

  # Ensure tree-sitter WASMs exist for B4-4 outline-worker stress check.
  $tsWasm = Join-Path $RepoRoot "out\tree-sitter\tree-sitter.wasm"
  $tsScript = Join-Path $RepoRoot "scripts\ensure-tree-sitter-wasms.js"
  if (-not (Test-Path -LiteralPath $tsWasm) -and (Test-Path -LiteralPath $tsScript)) {
    "[smb-netdrive-chaos] out/tree-sitter missing - staging WASMs..." | Tee-Object -FilePath $LogFile -Append
    $wasmRc = Invoke-LoggedCommand -FilePath "node" -Arguments @("scripts/ensure-tree-sitter-wasms.js") -OutLog $LogFile -Append
    if ($wasmRc -ne 0) {
      "[smb-netdrive-chaos] Prerequisite tree-sitter WASM staging failed (exit=$wasmRc)" | Tee-Object -FilePath $LogFile -Append
      exit $wasmRc
    }
  }

  # Mode A: deterministic isolated Chaos Lab.
  $modeARc = Invoke-LoggedCommand `
    -FilePath "node" `
    -Arguments @("--no-warnings", "--experimental-strip-types", "test/autotest/bench-smb-netdrive-chaos.mjs", "--mode", "simulated", "--strict", "--json", $ScorecardPath) `
    -OutLog $LogFile `
    -Append

  if (-not (Test-Path -LiteralPath $ScorecardPath)) {
    "[smb-netdrive-chaos] FAIL: Mode A scorecard missing at $ScorecardPath" | Tee-Object -FilePath $LogFile -Append
    exit 1
  }
  $scA = Get-Content -LiteralPath $ScorecardPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $sA = $scA.summary
  if (-not $sA -or $sA.total -lt 39 -or $sA.fail -ne 0 -or $sA.warn -ne 0 -or $sA.leakedProcs -ne 0) {
    ("[smb-netdrive-chaos] FAIL: Mode A gate violated (total={0}, pass={1}, fail={2}, warn={3}, leakedProcs={4})" -f $sA.total, $sA.pass, $sA.fail, $sA.warn, $sA.leakedProcs) | Tee-Object -FilePath $LogFile -Append
    exit 1
  }
  ("[smb-netdrive-chaos] Mode A verified: {0}/{1} PASS, fail={2}, warn={3}, leakedProcs={4}, wallMs={5}" -f $sA.pass, $sA.total, $sA.fail, $sA.warn, $sA.leakedProcs, $sA.totalElapsedMs) | Tee-Object -FilePath $LogFile -Append
  if ($modeARc -ne 0) {
    exit $modeARc
  }

  # Optional Mode B: 100% read-only live mount probe.
  if ($LiveRoot) {
    "" | Tee-Object -FilePath $LogFile -Append
    "[smb-netdrive-chaos] Running optional Mode B read-only live probe..." | Tee-Object -FilePath $LogFile -Append
    $modeBRc = Invoke-LoggedCommand `
      -FilePath "node" `
      -Arguments @("--no-warnings", "--experimental-strip-types", "test/autotest/bench-smb-netdrive-chaos.mjs", "--mode", "live", "--live-root", $LiveRoot, "--iterations", "3", "--strict", "--json", $LiveScorecardPath) `
      -OutLog $LogFile `
      -Append

    if (-not (Test-Path -LiteralPath $LiveScorecardPath)) {
      "[smb-netdrive-chaos] FAIL: Mode B scorecard missing at $LiveScorecardPath" | Tee-Object -FilePath $LogFile -Append
      exit 1
    }
    $scB = Get-Content -LiteralPath $LiveScorecardPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $sB = $scB.summary
    $ro = $scB.scenarios | Where-Object { $_.id -eq "L0-RO" } | Select-Object -First 1
    if (-not $sB -or $sB.fail -ne 0 -or $sB.warn -ne 0 -or $sB.leakedProcs -ne 0) {
      ("[smb-netdrive-chaos] FAIL: Mode B gate violated (total={0}, pass={1}, fail={2}, warn={3}, leakedProcs={4})" -f $sB.total, $sB.pass, $sB.fail, $sB.warn, $sB.leakedProcs) | Tee-Object -FilePath $LogFile -Append
      exit 1
    }
    if (-not $ro -or $ro.status -ne "PASS" -or $ro.metrics.changedCount -ne 0) {
      "[smb-netdrive-chaos] FAIL: Mode B read-only integrity check failed." | Tee-Object -FilePath $LogFile -Append
      exit 1
    }
    ("[smb-netdrive-chaos] Mode B verified: {0}/{1} PASS, readOnlyChanged={2}, wallMs={3}" -f $sB.pass, $sB.total, $ro.metrics.changedCount, $sB.totalElapsedMs) | Tee-Object -FilePath $LogFile -Append
    if ($modeBRc -ne 0) {
      exit $modeBRc
    }
  }

  exit 0
} finally {
  Pop-Location
  & $cleanup
}
