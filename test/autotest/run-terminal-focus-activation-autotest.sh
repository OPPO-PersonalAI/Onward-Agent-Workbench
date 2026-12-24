#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0

# Terminal focus activation autotest runner
# Works on macOS and Linux. For Windows, use run-terminal-focus-activation-autotest.ps1

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
REPO_ROOT="${REPO_ROOT:-$ROOT_DIR}"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"
APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/terminal-focus-activation-autotest-$(date +%Y%m%d-%H%M%S).log}"
mkdir -p "$(dirname "$LOG_FILE")"

if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: app binary not found or not executable: ${APP_BIN:-<empty>}" >&2
  echo "Run a development build first: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

rm -f "$LOG_FILE"
USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-terminal-focus-activation-user-data.XXXXXX")"
cleanup() {
  onward_robust_rm "$USER_DATA_DIR"
  find "$ROOT_DIR" -maxdepth 1 -name '__autotest_*' -exec rm -rf {} + 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "Starting Terminal focus activation autotest..."
echo "  Binary:   $APP_BIN"
echo "  CWD:      $ROOT_DIR"
echo "  Platform: $(uname -s)"
echo "  Log:      $LOG_FILE"
echo ""

ONWARD_DEBUG=1 \
ONWARD_AUTOTEST=1 \
ONWARD_AUTOTEST_SUITE=terminal-focus-activation \
ONWARD_AUTOTEST_CWD="$ROOT_DIR" \
ONWARD_AUTOTEST_EXIT=1 \
ONWARD_USER_DATA_DIR="$USER_DATA_DIR" \
"$APP_BIN" > "$LOG_FILE" 2>&1 || true

echo ""
echo "=== Test log (last 120 lines) ==="
tail -n 120 "$LOG_FILE"
echo ""

if grep -q "\[AutoTest\] FAIL" "$LOG_FILE"; then
  echo "Terminal focus activation autotest FAILED" >&2
  echo ""
  echo "=== Failure details ==="
  grep "\[AutoTest\] FAIL" "$LOG_FILE" >&2
  exit 1
fi

if ! grep -q "TFA-24-window-focus-preserves-scroll-and-skips-force-fit" "$LOG_FILE" || ! grep -q "TFA-23-third-crash-stays-dom" "$LOG_FILE" || ! grep -q "TFA-27-unfocused-any-event-hover-gating-and-win-conpty-wiring" "$LOG_FILE"; then
  echo "Missing TFA-23, TFA-24, or TFA-27 result; the test may not have executed to completion" >&2
  tail -n 40 "$LOG_FILE" >&2
  exit 1
fi

echo "Terminal focus activation autotest PASSED"
echo "  Log: $LOG_FILE"
