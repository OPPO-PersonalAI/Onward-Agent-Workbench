/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Privacy-safe PTY write preview filter and wheel/focus classifiers for the
 * Root-Cause Diagnostic (RCD) build.
 *
 * Security / privacy invariant:
 * - Plain typed text, passwords, commands, Enter, and bracketed pastes
 *   (`\x1b[200~` / `\x1b[201~`) MUST NEVER pass `shouldCaptureDiagWritePreview`.
 * - ONLY short (`<= 64` byte) escape-sequence control reports pass:
 *   mouse reports (SGR `\x1b[<...M/m`, X10 `\x1b[M...`), focus reports
 *   (`\x1b[I`, `\x1b[O`), and standard CSI/SS3 cursor/navigation/function keys.
 */

export const DIAG_WRITE_PREVIEW_MAX_BYTES = 64

// Single allowed escape sequence tokens (anchored sequentially from 0..len).
// Intentionally excludes bracketed paste markers (200~/201~), modifyOtherKeys
// (CSI 27;mod;codepoint~), and CSI-u printable key reports so typed characters
// can never leak through. Tilde keys use an explicit VT nav/function-key
// whitelist (Home/Ins/Del/End/PgUp/PgDn/F1-F12, optional modifier param).
const ALLOWED_CONTROL_TOKEN_RE =
  /\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\x20-\xff]{3}|\x1b\[[IO]|\x1b\[(?:[0-9;]*[A-HP-SZ]|(?:1|2|3|4|5|6|7|8|11|12|13|14|15|17|18|19|20|21|23|24)(?:;[0-9]+)?~)|\x1bO[A-HP-SZ]/y

const SGR_MOUSE_RE = /\x1b\[<(\d+);\d+;\d+([Mm])/g
const X10_MOUSE_RE = /\x1b\[M([\x20-\xff])[\x20-\xff]{2}/g

export interface WheelWriteClassification {
  isWheel: boolean
  count: number
  upCount: number
  downCount: number
}

/**
 * Returns true ONLY when the entire `data` payload consists of one or more
 * privacy-safe terminal control sequences (mouse, focus, CSI/SS3 cursor or
 * function keys), starts with ESC (`\x1b`), is `<= 64` bytes, and contains no
 * bracketed paste framing.
 */
export function shouldCaptureDiagWritePreview(data: string): boolean {
  if (typeof data !== 'string' || data.length === 0 || data.length > DIAG_WRITE_PREVIEW_MAX_BYTES) {
    return false
  }
  if (data.charCodeAt(0) !== 0x1b) {
    return false
  }
  if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) {
    return false
  }

  let offset = 0
  while (offset < data.length) {
    ALLOWED_CONTROL_TOKEN_RE.lastIndex = offset
    const match = ALLOWED_CONTROL_TOKEN_RE.exec(data)
    if (!match || match[0].length === 0) {
      return false
    }
    offset = ALLOWED_CONTROL_TOKEN_RE.lastIndex
  }
  return true
}

/**
 * Format a pre-filtered control payload into a printable ASCII preview
 * (`<= 64` chars) with `ESC` for `\x1b` and `\xHH` hex escapes for control or
 * non-ASCII bytes (such as high X10 mouse coordinates `>= 0x80`).
 */
export function formatDiagWritePreview(data: string, maxLen = DIAG_WRITE_PREVIEW_MAX_BYTES): string {
  if (typeof data !== 'string' || data.length === 0) return ''
  let out = ''
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i)
    let token: string
    if (code === 0x1b) {
      token = 'ESC'
    } else if (code >= 0x20 && code <= 0x7e) {
      token = data[i]
    } else {
      token = `\\x${(code & 0xff).toString(16).padStart(2, '0')}`
    }
    if (out.length + token.length > maxLen) {
      return out.slice(0, maxLen)
    }
    out += token
  }
  return out
}

/**
 * Classify SGR (`\x1b[<64;...M`, `\x1b[<65;...M`, including modifier bits) and
 * X10/VT200 (`\x1b[M\x60..`, `\x1b[M\x61..`, including modifier bits) wheel
 * reports inside a PTY write payload.
 */
export function classifyWheelWrite(data: string): WheelWriteClassification {
  if (typeof data !== 'string' || data.length < 6 || !data.includes('\x1b[')) {
    return { isWheel: false, count: 0, upCount: 0, downCount: 0 }
  }

  let upCount = 0
  let downCount = 0

  SGR_MOUSE_RE.lastIndex = 0
  for (let m = SGR_MOUSE_RE.exec(data); m !== null; m = SGR_MOUSE_RE.exec(data)) {
    // Wheel events are press ('M') with bit 6 (0x40) set and low 2 bits 0 (up) or 1 (down).
    if (m[2] !== 'M') continue
    const btn = Number.parseInt(m[1], 10)
    if ((btn & 0x40) !== 0) {
      const sub = btn & 0x03
      if (sub === 0) upCount += 1
      else if (sub === 1) downCount += 1
    }
  }

  X10_MOUSE_RE.lastIndex = 0
  for (let m = X10_MOUSE_RE.exec(data); m !== null; m = X10_MOUSE_RE.exec(data)) {
    const rawCb = m[1].charCodeAt(0)
    const btn = rawCb - 32
    if (btn >= 0 && (btn & 0x40) !== 0) {
      const sub = btn & 0x03
      if (sub === 0) upCount += 1
      else if (sub === 1) downCount += 1
    }
  }

  const count = upCount + downCount
  return { isWheel: count > 0, count, upCount, downCount }
}

/**
 * Classify FocusIn (`\x1b[I`) or FocusOut (`\x1b[O`) reports in a PTY write.
 * Returns the latest focus report direction if present, else `null`.
 */
export function classifyFocusWrite(data: string): 'in' | 'out' | null {
  if (typeof data !== 'string' || data.length < 3 || !data.includes('\x1b[')) {
    return null
  }
  const lastIn = data.lastIndexOf('\x1b[I')
  const lastOut = data.lastIndexOf('\x1b[O')
  if (lastIn === -1 && lastOut === -1) return null
  return lastIn > lastOut ? 'in' : 'out'
}
