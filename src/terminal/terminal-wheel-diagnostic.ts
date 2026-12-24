/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalWheelBufferType = 'normal' | 'alternate'
export type TerminalMouseTrackingMode = 'none' | 'x10' | 'vt200' | 'drag' | 'any'

export interface WheelToArrowsDiagnosticState {
  eventType: string
  bufferType: TerminalWheelBufferType
  mouseTrackingMode: TerminalMouseTrackingMode
}

/**
 * Decide whether an `attachCustomWheelEventHandler` callback represents
 * xterm's alt-screen wheel-to-arrow-keys conversion path.
 *
 * xterm 6 invokes `attachCustomWheelEventHandler` on BOTH the active
 * mouse-protocol wheel path (`CoreBrowserTerminal.sendEvent`) AND the
 * alt-screen wheel-to-arrows fallback path. Only when the alternate buffer is
 * active AND `mouseTrackingMode === 'none'` does xterm actually translate a
 * wheel event into arrow-key PTY writes (`\x1b[A`/`\x1b[B` or `\x1bOA`/`\x1bOB`).
 */
export function shouldRecordWheelToArrows(state: WheelToArrowsDiagnosticState): boolean {
  return (
    state.eventType === 'wheel' &&
    state.bufferType === 'alternate' &&
    state.mouseTrackingMode === 'none'
  )
}
