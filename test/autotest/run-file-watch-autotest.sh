#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Project Editor active-file watch & Markdown preview live-sync regression gate.
# Runs in an isolated temp workspace + isolated ONWARD_USER_DATA_DIR with a
# bounded watchdog and EXIT cleanup trap (full parity with .ps1 counterpart).
#
# Output: <repoRoot>/traces/test-logs/file-watch-autotest.log

set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
ROOT_DIR="$REPO_ROOT"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"

APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/file-watch-autotest.log}"
mkdir -p "$(dirname "$LOG_FILE")"
SUITE_NAME="file-watch"
WATCHDOG_SEC="${FW_WATCHDOG_SEC:-240}"

if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: App binary does not exist or is not executable: ${APP_BIN:-<empty>}" >&2
  echo "Build the development package first with: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-fw-userdata.XXXXXX")"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-fw-workspace.XXXXXX")"

cleanup() {
  find "$REPO_ROOT" -maxdepth 1 -name "__autotest_*" -exec rm -rf {} + 2>/dev/null || true
  onward_robust_rm "$USER_DATA_DIR" "$WORK_DIR"
}
trap cleanup EXIT INT TERM

# Seed a tiny starter file so the Project Editor tree loads immediately.
printf '# File Watch Workspace\n' > "$WORK_DIR/README.md"
rm -f "$LOG_FILE"

echo "=== File Watch Autotest ==="
echo "  Binary:        $APP_BIN"
echo "  Repo:          $REPO_ROOT"
echo "  Workspace:     $WORK_DIR"
echo "  User data dir: $USER_DATA_DIR"
echo "  Watchdog:      ${WATCHDOG_SEC}s"
echo "  Log:           $LOG_FILE"
echo ""

APP_EXIT=0
ONWARD_DEBUG=1 \
ONWARD_REPO_ROOT="$REPO_ROOT" \
ONWARD_USER_DATA_DIR="$USER_DATA_DIR" \
ONWARD_AUTOTEST=1 \
ONWARD_AUTOTEST_SUITE="$SUITE_NAME" \
ONWARD_AUTOTEST_CWD="$WORK_DIR" \
ONWARD_AUTOTEST_EXIT=1 \
node "$REPO_ROOT/test/autotest/run-with-timeout.mjs" "$WATCHDOG_SEC" "$APP_BIN" > "$LOG_FILE" 2>&1 || APP_EXIT=$?

echo ""
echo "--- Results ---"

if [[ "$APP_EXIT" -eq 124 ]]; then
  echo "FAILED: file watch autotest exceeded ${WATCHDOG_SEC}s watchdog" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit 124
fi

if [[ "$APP_EXIT" -ne 0 ]]; then
  echo "FAILED: file watch autotest exited with code $APP_EXIT" >&2
  tail -n 60 "$LOG_FILE" >&2 || true
  exit "$APP_EXIT"
fi

if grep -Eq "\[AutoTest\] FAIL|totalFailed: [1-9][0-9]*|FAIL AT-RT-no-runtime-errors" "$LOG_FILE"; then
  echo "FAILED: at least one assertion failed" >&2
  grep -E "\[AutoTest\] PASS|totalFailed:|FAIL AT-RT-no-runtime-errors" "$LOG_FILE" >&2 || true
  grep -E -A 30 "\[AutoTest\] FAIL" "$LOG_FILE" >&2 || true
  echo "" >&2
  echo "Full log: $LOG_FILE" >&2
  exit 1
fi

if ! grep -q "\[AutoTest\] === Autotest Completed ===" "$LOG_FILE"; then
  echo "INCOMPLETE: autotest did not reach completion marker" >&2
  grep "\[AutoTest\]" "$LOG_FILE" | tail -20 >&2 || true
  echo "" >&2
  echo "Full log: $LOG_FILE" >&2
  exit 1
fi

if ! grep -q "FW-05c-old-file-no-effect" "$LOG_FILE" \
  || ! grep -q "FW-12-external-conflict-banner-bilingual" "$LOG_FILE" \
  || ! grep -q "FW-13-refresh-preview-dirty-confirm" "$LOG_FILE"; then
  echo "INCOMPLETE: expected file watch assertions (FW-01..FW-13) were not found" >&2
  grep "\[AutoTest\]" "$LOG_FILE" | tail -20 >&2 || true
  echo "" >&2
  echo "Full log: $LOG_FILE" >&2
  exit 1
fi

PASS_COUNT=$(grep -c "\[AutoTest\] PASS" "$LOG_FILE" || echo "0")
echo "Passed ($PASS_COUNT assertions)"
echo "Log: $LOG_FILE"
