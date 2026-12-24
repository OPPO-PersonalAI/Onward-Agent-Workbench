#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0

# Terminal Performance autotest runner
# Works on macOS and Linux. For Windows, use run-terminal-perf-autotest.ps1

set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"
APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/terminal-perf-autotest.log}"
mkdir -p "$(dirname "$LOG_FILE")"
if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: app binary not found or not executable: ${APP_BIN:-<empty>}" >&2
  echo "Run a development build first: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

rm -f "$LOG_FILE"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-terminal-perf-work.XXXXXX")"
USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-terminal-perf-user-data.XXXXXX")"
cleanup() {
  onward_robust_rm "$WORK_DIR" "$USER_DATA_DIR"
  find "$ROOT_DIR" -maxdepth 1 -name '__autotest_*' -exec rm -rf {} + 2>/dev/null || true
}
trap cleanup EXIT INT TERM

cp "$ROOT_DIR/test/autotest/fixtures/terminal-perf/agy-sync-probe.mjs" "$WORK_DIR/agy-sync-probe.mjs"

echo "Starting Terminal Performance autotest..."
echo "  Binary:   $APP_BIN"
echo "  CWD:      $WORK_DIR"
echo "  Platform:  $(uname -s)"
echo "  Log:      $LOG_FILE"
echo ""

ONWARD_DEBUG=1 \
ONWARD_AUTOTEST=1 \
ONWARD_AUTOTEST_SUITE=terminal-perf \
ONWARD_AUTOTEST_CWD="$WORK_DIR" \
ONWARD_AUTOTEST_EXIT=1 \
ONWARD_USER_DATA_DIR="$USER_DATA_DIR" \
"$APP_BIN" > "$LOG_FILE" 2>&1 || true

echo ""
echo "=== Test log (last 120 lines) ==="
tail -n 120 "$LOG_FILE"
echo ""

if grep -q "\[AutoTest\] FAIL" "$LOG_FILE"; then
  echo "Terminal Performance autotest FAILED" >&2
  echo ""
  echo "=== Failure details ==="
  grep "\[AutoTest\] FAIL" "$LOG_FILE" >&2
  exit 1
fi

if ! grep -q "TP-14-prompt-send-button-releases-input-priority-keeping-focus" "$LOG_FILE" ||
   ! grep -q "TP-15-hidden-alt-screen-1200kb-zero-drop-zero-garble" "$LOG_FILE" ||
   ! grep -q "TP-16-hidden-alt-screen-overflow-safe-trim-and-repaint" "$LOG_FILE" ||
   ! grep -q "TP-17-inline-rerender-ed3-no-scrollback-duplication" "$LOG_FILE" ||
   ! grep -q "TP-18-visibility-restore-bounce-coalesces-pty-resize" "$LOG_FILE"; then
  echo "Missing TP-14..TP-18 result; the test may not have executed correctly" >&2
  tail -n 40 "$LOG_FILE" >&2
  exit 1
fi

echo "Terminal Performance autotest PASSED"
echo "  Log: $LOG_FILE"
