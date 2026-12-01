#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Cross-platform Idle CPU Eval Gate (ICE-01..07).
# Spawns an isolated packaged dev app on a dynamic CDP port, exercises:
#   - S1: Multi-tab idle baseline with a 1,500-loose-ref temp git repo (0 CLI status spawns)
#   - S2: Leave large repo (`cd`) + close tab -> zero leaked refCounts & zero residual recomputes
#   - S3: Project Editor open (Markdown preview + JSON + FileWatch) idle
#   - S4: Window blurred & hidden -> 0 background recomputes, 0 CLI status spawns & <= 1% total CPU
#   - S5: N=5 consecutive tracked-file edits (clean <-> modified) -> 5/5 converged, 0 CLI status spawns, ts-fast >= 5
# Writes structured JSON to traces/analysis/idle-cpu-eval-autotest.json and
# optionally diffs against a prior baseline JSON (arg 4 or BASELINE_PATH).

set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
ROOT_DIR="$REPO_ROOT"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"

APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/idle-cpu-eval-autotest.log}"
RESULT_FILE="${3:-$REPO_ROOT/traces/analysis/idle-cpu-eval-autotest.json}"
BASELINE_FILE="${4:-${BASELINE_PATH:-}}"
APP_NAME="$(detect_dev_product_name "$ROOT_DIR")"
CDP_PORT="${ICE_CDP_PORT:-0}"
WATCHDOG_SEC="${ICE_WATCHDOG_SEC:-260}"

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$RESULT_FILE")"

if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: App binary does not exist or is not executable: ${APP_BIN:-<empty>}" >&2
  echo "Build the development package first with: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-ice-userdata.XXXXXX")"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-ice-work.XXXXXX")"

cleanup() {
  find "$REPO_ROOT" -maxdepth 1 -name "__autotest_*" -exec rm -rf {} + 2>/dev/null || true
  onward_robust_rm "$USER_DATA_DIR" "$WORK_DIR"
}
trap cleanup EXIT INT TERM

rm -f "$LOG_FILE" "$RESULT_FILE"

echo "=== Idle CPU Eval Autotest ==="
echo "  Binary:        $APP_BIN"
echo "  App name:      $APP_NAME"
echo "  CDP port:      $CDP_PORT (0=auto)"
echo "  Workspace:     $WORK_DIR"
echo "  User data dir: $USER_DATA_DIR"
echo "  Watchdog:      ${WATCHDOG_SEC}s"
echo "  Log:           $LOG_FILE"
echo "  Result:        $RESULT_FILE"
if [[ -n "$BASELINE_FILE" ]]; then
  echo "  Baseline:      $BASELINE_FILE"
fi
echo ""

TEST_EXIT=0
APP_BIN="$APP_BIN" \
APP_NAME="$APP_NAME" \
CDP_PORT="$CDP_PORT" \
USER_DATA_DIR="$USER_DATA_DIR" \
WORK_DIR="$WORK_DIR" \
RESULT_PATH="$RESULT_FILE" \
BASELINE_PATH="$BASELINE_FILE" \
node "$REPO_ROOT/test/autotest/run-with-timeout.mjs" "$WATCHDOG_SEC" \
  node "$REPO_ROOT/test/autotest/test-idle-cpu-eval-cdp.mjs" > "$LOG_FILE" 2>&1 || TEST_EXIT=$?

echo "--- Results ---"
grep -E "\[AutoTest\] (PASS|FAIL)|\[ICE phase\]|\[IdleCpuEval:RESULT\]|=== Idle CPU Eval Baseline Diff ===|  s[1-5]" "$LOG_FILE" || true

if [[ "$TEST_EXIT" -eq 124 ]]; then
  echo "FAILED: idle cpu eval autotest exceeded ${WATCHDOG_SEC}s watchdog" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit 124
fi

if [[ "$TEST_EXIT" -ne 0 ]]; then
  echo "FAILED: idle cpu eval autotest exited with code $TEST_EXIT" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit "$TEST_EXIT"
fi

if grep -q "\[AutoTest\] FAIL" "$LOG_FILE"; then
  echo "FAILED: at least one ICE assertion failed" >&2
  exit 1
fi

for expected in \
  "ICE-01-fixtures-and-topology-ready" \
  "ICE-02-s1-large-refs-multi-tab-idle" \
  "ICE-03-s2-leave-and-close-tab-zero-leak" \
  "ICE-04-s3-project-editor-file-watch-idle" \
  "ICE-05-s4-window-unfocused-and-hidden-idle" \
  "ICE-06-eval-report-and-zero-runtime-errors" \
  "ICE-07-s5-tracked-edit-zero-spawn"
do
  if ! grep -q "$expected" "$LOG_FILE"; then
    echo "INCOMPLETE: missing expected assertion $expected" >&2
    exit 1
  fi
done

PASS_COUNT=$(grep -c "\[AutoTest\] PASS" "$LOG_FILE" || echo "0")
echo "Passed ($PASS_COUNT assertions)"
echo "Log:    $LOG_FILE"
echo "Result: $RESULT_FILE"
