#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# SMB / Network-Mapped-Drive Adversarial Chaos & Stress Regression Gate (v4).
#
# Runs `test/autotest/bench-smb-netdrive-chaos.mjs` in Mode A (`--mode simulated`,
# 39 deterministic isolated Chaos Lab checks in OS temp dirs, zero writes to user
# config or workspaces) and enforces:
#   fail === 0 && warn === 0 && leakedProcs === 0
#
# When `ONWARD_SMB_CHAOS_LIVE_ROOT` is set, also runs Mode B (`--mode live`,
# 100% read-only probe + SHA-256/mtime integrity audit against the target mount).
#
# The first positional argument (`APP_BIN`) is intentionally ignored — this gate
# exercises real compiled `out/main/` modules directly in Node without launching
# Electron UI.
#
# Usage:
#   bash test/autotest/run-smb-netdrive-chaos-autotest.sh [APP_BIN] [LOG_FILE]

set -uo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/smb-netdrive-chaos.log}"
RESULTS_DIR_REL="test/autotest/results/smb-netdrive-chaos"
SCORECARD_REL="$RESULTS_DIR_REL/scorecard.json"
LIVE_SCORECARD_REL="$RESULTS_DIR_REL/scorecard-live.json"

mkdir -p "$(dirname "$LOG_FILE")"

# Defence-in-depth cleanup: sweep any __autotest_* leftovers in the repo root on exit.
cleanup() {
  find "$REPO_ROOT" -maxdepth 1 -name '__autotest_*' -prune -exec rm -rf {} + 2>/dev/null || true
}
trap cleanup EXIT

cd "$REPO_ROOT"
mkdir -p "$RESULTS_DIR_REL"
rm -f "$SCORECARD_REL" "$LIVE_SCORECARD_REL"

# Prerequisite check: build `out/main/` if missing (pure Node gate requires compiled chunks).
if ! compgen -G "out/main/git-utils-*.js" >/dev/null || [ ! -f "out/main/git-state-mirror-worker-entry.js" ]; then
  echo "[smb-netdrive-chaos] out/main chunks missing — running pnpm build..." | tee "$LOG_FILE"
  pnpm build 2>&1 | tee -a "$LOG_FILE"
  build_rc="${PIPESTATUS[0]}"
  if [ "$build_rc" -ne 0 ]; then
    echo "[smb-netdrive-chaos] Prerequisite pnpm build failed (exit=$build_rc)" | tee -a "$LOG_FILE"
    exit "$build_rc"
  fi
fi

# Ensure tree-sitter WASMs exist for B4-4 outline-worker stress check.
if [ ! -f "out/tree-sitter/tree-sitter.wasm" ] && [ -f "scripts/ensure-tree-sitter-wasms.js" ]; then
  echo "[smb-netdrive-chaos] out/tree-sitter missing — staging WASMs..." | tee -a "$LOG_FILE"
  node scripts/ensure-tree-sitter-wasms.js 2>&1 | tee -a "$LOG_FILE"
  wasm_rc="${PIPESTATUS[0]}"
  if [ "$wasm_rc" -ne 0 ]; then
    echo "[smb-netdrive-chaos] Prerequisite tree-sitter WASM staging failed (exit=$wasm_rc)" | tee -a "$LOG_FILE"
    exit "$wasm_rc"
  fi
fi

# Mode A: deterministic isolated Chaos Lab (default regression gate).
node --no-warnings --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs \
  --mode simulated \
  --strict \
  --json "$SCORECARD_REL" 2>&1 | tee "$LOG_FILE"
mode_a_rc="${PIPESTATUS[0]}"

# Independently verify Mode A JSON scorecard invariants.
node -e '
  const fs = require("node:fs");
  const p = process.argv[1];
  if (!fs.existsSync(p)) {
    console.error("[smb-netdrive-chaos] FAIL: scorecard missing at " + p);
    process.exit(1);
  }
  const sc = JSON.parse(fs.readFileSync(p, "utf8"));
  const s = sc && sc.summary ? sc.summary : null;
  if (!s || typeof s.total !== "number" || s.total < 39) {
    console.error("[smb-netdrive-chaos] FAIL: unexpected Mode A scenario count: " + JSON.stringify(s));
    process.exit(1);
  }
  if (s.fail !== 0 || s.warn !== 0 || s.leakedProcs !== 0) {
    console.error("[smb-netdrive-chaos] FAIL: Mode A gate violated: " + JSON.stringify(s));
    process.exit(1);
  }
  console.log("[smb-netdrive-chaos] Mode A verified: " + s.pass + "/" + s.total + " PASS, fail=" + s.fail + ", warn=" + s.warn + ", leakedProcs=" + s.leakedProcs + ", wallMs=" + s.totalElapsedMs);
' "$SCORECARD_REL" 2>&1 | tee -a "$LOG_FILE"
verify_a_rc="${PIPESTATUS[0]}"

if [ "$mode_a_rc" -ne 0 ] || [ "$verify_a_rc" -ne 0 ]; then
  exit 1
fi

# Optional Mode B: 100% read-only live mount verification when ONWARD_SMB_CHAOS_LIVE_ROOT is set.
if [ -n "${ONWARD_SMB_CHAOS_LIVE_ROOT:-}" ]; then
  echo "" | tee -a "$LOG_FILE"
  echo "[smb-netdrive-chaos] Running optional Mode B read-only live probe..." | tee -a "$LOG_FILE"
  node --no-warnings --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs \
    --mode live \
    --live-root "$ONWARD_SMB_CHAOS_LIVE_ROOT" \
    --iterations 3 \
    --strict \
    --json "$LIVE_SCORECARD_REL" 2>&1 | tee -a "$LOG_FILE"
  mode_b_rc="${PIPESTATUS[0]}"

  node -e '
    const fs = require("node:fs");
    const p = process.argv[1];
    if (!fs.existsSync(p)) {
      console.error("[smb-netdrive-chaos] FAIL: live scorecard missing at " + p);
      process.exit(1);
    }
    const sc = JSON.parse(fs.readFileSync(p, "utf8"));
    const s = sc && sc.summary ? sc.summary : null;
    const ro = Array.isArray(sc.scenarios) ? sc.scenarios.find((x) => x.id === "L0-RO") : null;
    if (!s || s.fail !== 0 || s.warn !== 0 || s.leakedProcs !== 0) {
      console.error("[smb-netdrive-chaos] FAIL: Mode B gate violated: " + JSON.stringify(s));
      process.exit(1);
    }
    if (!ro || ro.status !== "PASS" || (ro.metrics && ro.metrics.changedCount !== 0)) {
      console.error("[smb-netdrive-chaos] FAIL: Mode B read-only integrity check failed: " + JSON.stringify(ro));
      process.exit(1);
    }
    console.log("[smb-netdrive-chaos] Mode B verified: " + s.pass + "/" + s.total + " PASS, readOnlyChanged=" + ro.metrics.changedCount + ", wallMs=" + s.totalElapsedMs);
  ' "$LIVE_SCORECARD_REL" 2>&1 | tee -a "$LOG_FILE"
  verify_b_rc="${PIPESTATUS[0]}"

  if [ "$mode_b_rc" -ne 0 ] || [ "$verify_b_rc" -ne 0 ]; then
    exit 1
  fi
fi

exit 0
