/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalMouseTrackingMode = 'none' | 'x10' | 'vt200' | 'drag' | 'any'

export interface UnfocusedMouseHoverGateInput {
  /** DOM event type (only `'mousemove'` is gated). */
  eventType: string
  /** `MouseEvent.buttons` bitmask (`0` indicates pure pointer hover with no buttons held). */
  buttons: number
  /** Current xterm.js `terminal.modes.mouseTrackingMode` (`'any'` corresponds to DECSET `?1003h`). */
  mouseTrackingMode: TerminalMouseTrackingMode | string | null | undefined
  /** Whether this terminal pane currently owns keyboard focus. */
  isFocused: boolean
}

/**
 * Decide whether to suppress a pure pointer hover (`mousemove` with `buttons === 0`)
 * on an unfocused terminal pane whose foreground client enabled any-event mouse
 * tracking (`DECSET ?1003h`, `mouseTrackingMode === 'any'`).
 *
 * Preserves clicks (`mousedown`/`mouseup`), drag motion (`buttons !== 0`),
 * scroll wheel (`wheel`), focused-pane hover tracking, and all other mouse modes.
 */
export function shouldSuppressUnfocusedAnyEventHover(
  input: UnfocusedMouseHoverGateInput
): boolean {
  if (input.isFocused) return false
  if (input.eventType !== 'mousemove') return false
  if (input.buttons !== 0) return false
  return input.mouseTrackingMode === 'any'
}
