/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalProtocolReplyKind =
  | 'decrpm'
  | 'da'
  | 'cpr-dsr'
  | 'xtwinops'
  | 'kitty-kb'
  | 'focus'
  | 'mouse'
  | 'dcs-osc'

// Real terminal protocol query replies (DECRPM, DA, CPR/DSR, XTWINOPS, Kitty
// keyboard query, focus/SGR mouse, and OSC/DCS color/title replies) are short
// single-line sequences. Bounding the length avoids running regexes over large
// pastes or writes.
const MAX_AUTOMATED_PROTOCOL_REPLY_LENGTH = 512

const DECRPM_REPLY_RE = /^\x1b\[\??[0-9;]+\$y$/
const DA_REPLY_RE = /^\x1b\[[?>=][0-9;]*c$/
const DSR_REPLY_RE = /^\x1b\[\??[0-9;]+n$/
const CPR_REPLY_RE = /^\x1b\[\??[0-9]+;[0-9]+R$/
const XTWINOPS_REPLY_RE = /^\x1b\[[468];[0-9]+;[0-9]+t$/
const KITTY_KB_QUERY_REPLY_RE = /^\x1b\[\?[0-9;]*u$/
const SGR_MOUSE_REPORT_RE = /^\x1b\[<[0-9;]+[Mm]$/
const DCS_REPLY_RE = /^\x1bP[^\x07\x1b\r\n]*(?:\x07|\x1b\\)$/
const OSC_QUERY_REPLY_RE = /^\x1b\][0-9]+;[^\x07\x1b\r\n]*(?:\x07|\x1b\\)$/

/**
 * Classify automatic terminal protocol responses and non-keyboard event reports
 * emitted by xterm.js through `terminal.onData(...)` so they are forwarded to
 * the child PTY without falsely activating `interactiveBoost` or polluting
 * keystroke-to-echo latency measurements.
 */
export function classifyAutomatedTerminalProtocolReply(data: string): TerminalProtocolReplyKind | null {
  if (!data || data.length > MAX_AUTOMATED_PROTOCOL_REPLY_LENGTH || data.charCodeAt(0) !== 0x1b) {
    return null
  }
  if (data === '\x1b[I' || data === '\x1b[O') return 'focus'
  if (DECRPM_REPLY_RE.test(data)) return 'decrpm'
  if (DA_REPLY_RE.test(data)) return 'da'
  if (DSR_REPLY_RE.test(data)) return 'cpr-dsr'
  if (CPR_REPLY_RE.test(data)) return 'cpr-dsr'
  if (XTWINOPS_REPLY_RE.test(data)) return 'xtwinops'
  if (KITTY_KB_QUERY_REPLY_RE.test(data)) return 'kitty-kb'
  if (SGR_MOUSE_REPORT_RE.test(data)) return 'mouse'
  if (DCS_REPLY_RE.test(data) || OSC_QUERY_REPLY_RE.test(data)) return 'dcs-osc'
  return null
}

export function isAutomatedTerminalProtocolReply(data: string): boolean {
  return classifyAutomatedTerminalProtocolReply(data) !== null
}
