#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 OPPO
# SPDX-License-Identifier: Apache-2.0
#
# Project Editor JSON formatting regression gate.
# Verifies non-destructive Formatted View toggle, minified-JSON detection banner,
# explicit undoable Apply-to-file, JSONC comment preservation, JSONL multi-record
# formatted display, invalid-JSON syntax error reporting, large minified JSON
# off-thread worker formatting + stale-reply cancellation, external file-watch
# refresh, Outline line navigation, bilingual UI labels, and trace events.
#
# Output: <repoRoot>/traces/test-logs/project-editor-json-format-autotest.log

set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
ROOT_DIR="$REPO_ROOT"
source "$ROOT_DIR/test/autotest/resolve-dev-app-bin.sh"
APP_BIN="${1:-$(resolve_dev_app_bin "$ROOT_DIR" || true)}"
LOG_FILE="${2:-$REPO_ROOT/traces/test-logs/project-editor-json-format-autotest.log}"
mkdir -p "$(dirname "$LOG_FILE")"
SUITE_NAME="project-editor-json-format"
WATCHDOG_SEC="${PJF_WATCHDOG_SEC:-240}"

if [[ -z "$APP_BIN" || ! -x "$APP_BIN" ]]; then
  echo "ERROR: app binary not found or not executable: ${APP_BIN:-<empty>}" >&2
  echo "Run a development build first: rm -rf out release && pnpm dist:dev" >&2
  exit 1
fi

FIXTURE_SRC="$REPO_ROOT/test/autotest/fixtures/project-editor-json-format"
if [[ ! -d "$FIXTURE_SRC" ]]; then
  echo "ERROR: committed JSON format fixtures directory missing: $FIXTURE_SRC" >&2
  exit 1
fi

USER_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-pjf-userdata.XXXXXX")"
FIXTURE_WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/onward-pjf-workspace.XXXXXX")"

cleanup() {
  find "$REPO_ROOT" -maxdepth 1 -name "__autotest_*" -exec rm -rf {} + 2>/dev/null || true
  onward_robust_rm "$USER_DATA_DIR" "$FIXTURE_WORK_DIR"
}
trap cleanup EXIT INT TERM

cp "$FIXTURE_SRC"/* "$FIXTURE_WORK_DIR/"
rm -f "$LOG_FILE"

echo "Starting Project Editor JSON format autotest..."
echo "  Binary:        $APP_BIN"
echo "  Repo:          $REPO_ROOT"
echo "  Workspace:     $FIXTURE_WORK_DIR"
echo "  User data dir: $USER_DATA_DIR"
echo "  Suite:         $SUITE_NAME"
echo "  Watchdog:      ${WATCHDOG_SEC}s"
echo "  Log:           $LOG_FILE"
echo ""

APP_EXIT=0
ONWARD_DEBUG=1 \
ONWARD_REPO_ROOT="$REPO_ROOT" \
ONWARD_USER_DATA_DIR="$USER_DATA_DIR" \
ONWARD_AUTOTEST=1 \
ONWARD_AUTOTEST_SUITE="$SUITE_NAME" \
ONWARD_AUTOTEST_CWD="$FIXTURE_WORK_DIR" \
ONWARD_AUTOTEST_EXIT=1 \
node "$REPO_ROOT/test/autotest/run-with-timeout.mjs" "$WATCHDOG_SEC" "$APP_BIN" > "$LOG_FILE" 2>&1 || APP_EXIT=$?

echo ""
echo "=== Test log (last 120 lines) ==="
tail -n 120 "$LOG_FILE"
echo ""

if [[ "$APP_EXIT" -eq 124 ]]; then
  echo "Project Editor JSON format autotest exceeded ${WATCHDOG_SEC}s watchdog" >&2
  exit 124
fi

if [[ "$APP_EXIT" -ne 0 ]]; then
  echo "Project Editor JSON format autotest exited with code $APP_EXIT" >&2
  exit "$APP_EXIT"
fi

if ! grep -q "\[AutoTest\] === Autotest Completed ===" "$LOG_FILE"; then
  echo "Project Editor JSON format autotest did not reach completion marker" >&2
  exit 1
fi

if ! grep -q "PJF-14-trace-events-recorded" "$LOG_FILE"; then
  echo "Project Editor JSON format autotest missing final PJF-14 assertion" >&2
  exit 1
fi

if grep -Eq "\[AutoTest\] FAIL|totalFailed: [1-9][0-9]*|FAIL AT-RT-no-runtime-errors" "$LOG_FILE"; then
  echo "Project Editor JSON format autotest reported FAIL. Log: $LOG_FILE" >&2
  grep -E "\[AutoTest\] FAIL|totalFailed: [1-9][0-9]*|FAIL AT-RT-no-runtime-errors" "$LOG_FILE" >&2 || true
  exit 1
fi

echo "Project Editor JSON format autotest PASS. Log: $LOG_FILE"
