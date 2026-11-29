#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# File-watch & Markdown preview multi-Tab/multi-Task storm stress gate (FWS-01..10).
# Spawns an isolated packaged dev app on a dedicated CDP port (never kills
# unrelated app instances), runs 3 Tabs x 4 Tasks x 4 temp git repos stress
# tiers, verifies Balanced CPU/IPC/convergence budgets, and cleans up all temp
# directories in an EXIT trap.

set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
ROOT_DIR="$REPO_ROOT"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"

APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/file-watch-stress-autotest.log}"
RESULT_FILE="${3:-$REPO_ROOT/traces/analysis/file-watch-stress-autotest.json}"
APP_NAME="$(detect_dev_product_name "$ROOT_DIR")"
CDP_PORT="${FWS_CDP_PORT:-9348}"
WATCHDOG_SEC="${FWS_WATCHDOG_SEC:-240}"

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$RESULT_FILE")"

if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: App binary does not exist or is not executable: ${APP_BIN:-<empty>}" >&2
  echo "Build the development package first with: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-fws-userdata.XXXXXX")"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-fws-work.XXXXXX")"

cleanup() {
  find "$REPO_ROOT" -maxdepth 1 -name "__autotest_*" -exec rm -rf {} + 2>/dev/null || true
  onward_robust_rm "$USER_DATA_DIR" "$WORK_DIR"
}
trap cleanup EXIT INT TERM

rm -f "$LOG_FILE" "$RESULT_FILE"

echo "=== File Watch Storm Stress Autotest ==="
echo "  Binary:        $APP_BIN"
echo "  App name:      $APP_NAME"
echo "  CDP port:      $CDP_PORT"
echo "  Workspace:     $WORK_DIR"
echo "  User data dir: $USER_DATA_DIR"
echo "  Watchdog:      ${WATCHDOG_SEC}s"
echo "  Log:           $LOG_FILE"
echo "  Result:        $RESULT_FILE"
echo ""

TEST_EXIT=0
APP_BIN="$APP_BIN" \
APP_NAME="$APP_NAME" \
CDP_PORT="$CDP_PORT" \
USER_DATA_DIR="$USER_DATA_DIR" \
WORK_DIR="$WORK_DIR" \
RESULT_PATH="$RESULT_FILE" \
SAVE_TRACE_PATH="${SAVE_TRACE_PATH:-}" \
node "$REPO_ROOT/test/autotest/run-with-timeout.mjs" "$WATCHDOG_SEC" \
  node "$REPO_ROOT/test/autotest/test-file-watch-stress-cdp.mjs" > "$LOG_FILE" 2>&1 || TEST_EXIT=$?

echo "--- Results ---"
grep -E "\[AutoTest\] (PASS|FAIL)|\[FWS phase\]|\[FileWatchStress:RESULT\]" "$LOG_FILE" || true

if [[ "$TEST_EXIT" -eq 124 ]]; then
  echo "FAILED: file watch stress autotest exceeded ${WATCHDOG_SEC}s watchdog" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit 124
fi

if [[ "$TEST_EXIT" -ne 0 ]]; then
  echo "FAILED: file watch stress autotest exited with code $TEST_EXIT" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit "$TEST_EXIT"
fi

if grep -q "\[AutoTest\] FAIL" "$LOG_FILE"; then
  echo "FAILED: at least one FWS assertion failed" >&2
  exit 1
fi

for expected in \
  "FWS-01-multi-tab-task-topology-ready" \
  "FWS-02-tier1-idle-cpu-and-zero-reads" \
  "FWS-03-tier1-focus-flap-zero-unnecessary-reads" \
  "FWS-04-tier2a-sustained-streaming-cpu-and-index" \
  "FWS-05-tier2b-fast-60ms-anti-starvation" \
  "FWS-06-tier2c-tab-task-hopping-zero-watch-leaks" \
  "FWS-07-tier3-extreme-storm-native-ignores" \
  "FWS-08-post-storm-convergence-active-and-secondary" \
  "FWS-09-post-storm-quiescence-cpu-decay" \
  "FWS-10-trace-integrity-and-zero-runtime-errors"
do
  if ! grep -q "$expected" "$LOG_FILE"; then
    echo "INCOMPLETE: missing expected assertion $expected" >&2
    exit 1
  fi
done

PASS_COUNT=$(grep -c "\[AutoTest\] PASS" "$LOG_FILE" || echo "0")
echo "Passed ($PASS_COUNT assertions)"
echo "Log: $LOG_FILE"
