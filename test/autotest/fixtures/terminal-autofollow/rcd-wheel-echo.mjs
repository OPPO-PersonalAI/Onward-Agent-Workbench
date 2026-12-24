/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reusable on-disk fixture for TA-19 (Root-Cause Diagnostic wheel-answered
 * baseline verification).
 *
 * Enters alternate screen (?1049h) and enables SGR mouse tracking (?1000h?1006h),
 * emits a ready marker (`RCD_ECHO_READY`), and writes a visible repaint line on
 * every stdin chunk until 'q' / 'Q' / Ctrl+C exits cleanly.
 */

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
}
process.stdin.resume()

let rxCount = 0

const REPAINT_ROWS = 6
const REPAINT_COLS = 56

function cleanupAndExit() {
  process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?1049lRCD_ECHO_EXIT\r\n')
  process.exit(0)
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.from(chunk)
  if (buf.length === 1 && (buf[0] === 0x03 || buf[0] === 0x71 || buf[0] === 0x51)) {
    cleanupAndExit()
    return
  }
  rxCount += 1
  // Emit a realistic multi-row alternating repaint (>= 350 B) so ConPTY's
  // differential renderer cannot elide it below WHEEL_ANSWER_MIN_OUTPUT_BYTES (256 B).
  const fill = rxCount % 2 === 0 ? '=' : '-'
  let frame = `\x1b[HRCD_ECHO_RX:${rxCount}\r\n`
  for (let row = 0; row < REPAINT_ROWS; row += 1) {
    frame += `row-${row}:${fill.repeat(REPAINT_COLS)}\r\n`
  }
  process.stdout.write(frame)
})

setTimeout(() => cleanupAndExit(), 45_000).unref()
process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1006hRCD_ECHO_READY\r\n')
