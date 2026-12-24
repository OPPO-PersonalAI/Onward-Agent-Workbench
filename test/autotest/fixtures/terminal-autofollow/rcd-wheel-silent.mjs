/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reusable on-disk fixture for TA-19 (Root-Cause Diagnostic wheel-unanswered
 * detector + Windows console-mode probe).
 *
 * Enters alternate screen (?1049h) and enables SGR mouse tracking (?1000h?1006h),
 * emits a single ready marker (`RCD_SILENT_READY`), and then swallows all stdin
 * silently (emitting zero output) until 'q' / 'Q' / Ctrl+C exits cleanly.
 */

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
}
process.stdin.resume()

function cleanupAndExit() {
  process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?1049lRCD_SILENT_EXIT\r\n')
  process.exit(0)
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.from(chunk)
  if (buf.length === 1 && (buf[0] === 0x03 || buf[0] === 0x71 || buf[0] === 0x51)) {
    cleanupAndExit()
  }
  // Intentionally emit zero stdout bytes for all other input (including SGR wheel).
})

setTimeout(() => cleanupAndExit(), 45_000).unref()
process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1006hRCD_SILENT_READY\r\n')
