/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure streaming input-mode transition scanner for PTY output (Root-Cause
 * Diagnostic build).
 *
 * Tracks per-terminal state for input-relevant DECSET/DECRST private modes
 * (`1, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 2004, 9001` — Mode 2026
 * is intentionally excluded because synchronized-output frames toggle on every
 * repaint), plus `modifyOtherKeys` (`CSI > 4 ; n m`) and Kitty keyboard
 * protocol stack mutations (`CSI > flags u`, `CSI < count u`, `CSI = flags ; mode u`).
 *
 * Emits changes ONLY on actual state transitions: TUIs like `agy` that
 * re-assert their active modes every 2 seconds produce 0 changes in steady state.
 * Handles escape sequences split arbitrarily across PTY output chunks.
 */

export const TRACKED_INPUT_DEC_MODES: readonly number[] = [
  1,    // DECCKM (Application Cursor Keys)
  1000, // VT200 Mouse Tracking
  1002, // Button-Event (Drag) Mouse Tracking
  1003, // Any-Event Mouse Tracking
  1004, // FocusIn / FocusOut Events
  1005, // UTF-8 Mouse Mode
  1006, // SGR Extended Mouse Mode
  1015, // URXVT Mouse Mode
  1016, // SGR-Pixels Mouse Mode
  2004, // Bracketed Paste Mode
  9001  // Win32 Input Mode (ConPTY / Windows Terminal)
] as const

const TRACKED_INPUT_DEC_MODE_SET: ReadonlySet<number> = new Set(TRACKED_INPUT_DEC_MODES)
const MAX_CSI_PARAMS_CHARS = 128
const MAX_KITTY_STACK_DEPTH = 16

const VtState = {
  Ground: 0,
  Escape: 1,
  EscapeIntermediate: 2,
  CsiEntry: 3,
  CsiParam: 4,
  CsiIntermediate: 5,
  CsiIgnore: 6,
  OscString: 7,
  DcsOrOtherString: 8,
  StringEsc: 9
} as const

type VtStateValue = (typeof VtState)[keyof typeof VtState]

export interface InputModeChange {
  mode: number | 'modifyOtherKeys' | 'kittyKeyboard'
  on: boolean
  value?: number
}

export interface InputModeSnapshot {
  decModes: Record<string, boolean>
  activeDecModes: number[]
  modifyOtherKeys: number
  kittyFlags: number
  kittyDepth: number
}

export interface TerminalInputModeScannerState {
  vtState: VtStateValue
  stringAllowsBel: boolean
  csiPrivate: string
  csiParams: string
  csiIntermediate: string
  csiParamsOverflow: boolean
  decModes: Map<number, boolean>
  modifyOtherKeys: number
  kittyStack: number[]
}

export interface InputModeScanResult {
  changes: InputModeChange[]
  state: InputModeSnapshot
}

export function createInputModeScannerState(): TerminalInputModeScannerState {
  const decModes = new Map<number, boolean>()
  for (const mode of TRACKED_INPUT_DEC_MODES) {
    decModes.set(mode, false)
  }
  return {
    vtState: VtState.Ground,
    stringAllowsBel: false,
    csiPrivate: '',
    csiParams: '',
    csiIntermediate: '',
    csiParamsOverflow: false,
    decModes,
    modifyOtherKeys: 0,
    kittyStack: []
  }
}

export function snapshotInputModeState(scanner: TerminalInputModeScannerState): InputModeSnapshot {
  const decModes: Record<string, boolean> = {}
  const activeDecModes: number[] = []
  for (const mode of TRACKED_INPUT_DEC_MODES) {
    const enabled = scanner.decModes.get(mode) === true
    decModes[String(mode)] = enabled
    if (enabled) activeDecModes.push(mode)
  }
  const kittyDepth = scanner.kittyStack.length
  const kittyFlags = kittyDepth > 0 ? scanner.kittyStack[kittyDepth - 1] : 0
  return {
    decModes,
    activeDecModes,
    modifyOtherKeys: scanner.modifyOtherKeys,
    kittyFlags,
    kittyDepth
  }
}

function resetCsiFields(scanner: TerminalInputModeScannerState): void {
  scanner.csiPrivate = ''
  scanner.csiParams = ''
  scanner.csiIntermediate = ''
  scanner.csiParamsOverflow = false
}

function parseStrictNonNegativeInt(raw: string): number | null {
  if (raw.length === 0) return null
  let value = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    if (ch < 0x30 || ch > 0x39) return null
    value = value * 10 + (ch - 0x30)
  }
  return value
}

function applyTerminalReset(scanner: TerminalInputModeScannerState, changes: InputModeChange[]): void {
  for (const mode of TRACKED_INPUT_DEC_MODES) {
    if (scanner.decModes.get(mode) === true) {
      scanner.decModes.set(mode, false)
      changes.push({ mode, on: false })
    }
  }
  if (scanner.modifyOtherKeys !== 0) {
    scanner.modifyOtherKeys = 0
    changes.push({ mode: 'modifyOtherKeys', on: false, value: 0 })
  }
  if (scanner.kittyStack.length > 0) {
    scanner.kittyStack.length = 0
    changes.push({ mode: 'kittyKeyboard', on: false, value: 0 })
  }
}

function dispatchCsi(
  scanner: TerminalInputModeScannerState,
  finalCode: number,
  changes: InputModeChange[]
): void {
  if (scanner.csiParamsOverflow) return

  // DECSTR (\x1b[!p)
  if (
    finalCode === 0x70 &&
    scanner.csiPrivate === '' &&
    scanner.csiParams === '' &&
    scanner.csiIntermediate === '!'
  ) {
    applyTerminalReset(scanner, changes)
    return
  }

  // DECSET (\x1b[?...h) / DECRST (\x1b[?...l)
  if (
    (finalCode === 0x68 || finalCode === 0x6c) &&
    scanner.csiPrivate === '?' &&
    scanner.csiIntermediate === '' &&
    scanner.csiParams.length > 0
  ) {
    const nextOn = finalCode === 0x68
    const parts = scanner.csiParams.split(';')
    for (let i = 0; i < parts.length; i++) {
      const mode = parseStrictNonNegativeInt(parts[i])
      if (mode === null || !TRACKED_INPUT_DEC_MODE_SET.has(mode)) continue
      const prevOn = scanner.decModes.get(mode) === true
      if (prevOn !== nextOn) {
        scanner.decModes.set(mode, nextOn)
        changes.push({ mode, on: nextOn })
      }
    }
    return
  }

  // modifyOtherKeys: CSI > 4 ; n m  or  CSI > 4 m (reset to 0)
  if (finalCode === 0x6d && scanner.csiPrivate === '>' && scanner.csiIntermediate === '') {
    const parts = scanner.csiParams.split(';')
    if (parts[0] === '4' && parts.length <= 2) {
      const level = parts.length === 2 && parts[1].length > 0
        ? parseStrictNonNegativeInt(parts[1])
        : 0
      if (level !== null && level !== scanner.modifyOtherKeys) {
        scanner.modifyOtherKeys = level
        changes.push({ mode: 'modifyOtherKeys', on: level > 0, value: level })
      }
    }
    return
  }

  // Kitty keyboard protocol push/pop/set:
  //   CSI > flags u   (push)
  //   CSI < count u   (pop)
  //   CSI = flags ; mode u (set)
  if (finalCode === 0x75 && scanner.csiIntermediate === '') {
    const prevFlags = scanner.kittyStack.length > 0
      ? scanner.kittyStack[scanner.kittyStack.length - 1]
      : 0
    const prevDepth = scanner.kittyStack.length

    if (scanner.csiPrivate === '>') {
      const flags = scanner.csiParams.length === 0
        ? 0
        : parseStrictNonNegativeInt(scanner.csiParams)
      if (flags === null) return
      if (scanner.kittyStack.length >= MAX_KITTY_STACK_DEPTH) {
        scanner.kittyStack.shift()
      }
      scanner.kittyStack.push(flags)
    } else if (scanner.csiPrivate === '<') {
      const count = scanner.csiParams.length === 0
        ? 1
        : parseStrictNonNegativeInt(scanner.csiParams)
      if (count === null) return
      const popCount = Math.min(scanner.kittyStack.length, Math.max(1, count))
      scanner.kittyStack.splice(scanner.kittyStack.length - popCount, popCount)
    } else if (scanner.csiPrivate === '=') {
      const parts = scanner.csiParams.split(';')
      const flags = parts[0]?.length ? parseStrictNonNegativeInt(parts[0]) : 0
      const mode = parts[1]?.length ? parseStrictNonNegativeInt(parts[1]) : 1
      if (flags === null || mode === null) return
      const current = scanner.kittyStack.length > 0
        ? scanner.kittyStack[scanner.kittyStack.length - 1]
        : 0
      let next = flags
      if (mode === 2) next = current | flags
      else if (mode === 3) next = current & ~flags
      if (scanner.kittyStack.length === 0) scanner.kittyStack.push(next)
      else scanner.kittyStack[scanner.kittyStack.length - 1] = next
    } else {
      return
    }

    const nextDepth = scanner.kittyStack.length
    const nextFlags = nextDepth > 0 ? scanner.kittyStack[nextDepth - 1] : 0
    if (nextDepth !== prevDepth || nextFlags !== prevFlags) {
      changes.push({ mode: 'kittyKeyboard', on: nextFlags > 0, value: nextFlags })
    }
  }
}

function feedEscapeChar(
  scanner: TerminalInputModeScannerState,
  code: number,
  changes: InputModeChange[]
): void {
  if (code === 0x1b) {
    scanner.vtState = VtState.Escape
    return
  }
  if (code === 0x18 || code === 0x1a) {
    scanner.vtState = VtState.Ground
    return
  }
  if (code === 0x5b) {
    resetCsiFields(scanner)
    scanner.vtState = VtState.CsiEntry
    return
  }
  if (code === 0x5d) {
    scanner.stringAllowsBel = true
    scanner.vtState = VtState.OscString
    return
  }
  if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
    scanner.stringAllowsBel = false
    scanner.vtState = VtState.DcsOrOtherString
    return
  }
  if (code >= 0x20 && code <= 0x2f) {
    scanner.vtState = VtState.EscapeIntermediate
    return
  }
  if (code === 0x63) {
    // ESC c -> RIS
    applyTerminalReset(scanner, changes)
    scanner.vtState = VtState.Ground
    return
  }
  if (code >= 0x30 && code <= 0x7e) {
    scanner.vtState = VtState.Ground
    return
  }
  if (code >= 0x80) {
    scanner.vtState = VtState.Ground
  }
}

function feedChar(
  scanner: TerminalInputModeScannerState,
  code: number,
  changes: InputModeChange[]
): void {
  switch (scanner.vtState) {
    case VtState.Ground: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
      } else if (code === 0x9b) {
        resetCsiFields(scanner)
        scanner.vtState = VtState.CsiEntry
      }
      return
    }
    case VtState.Escape: {
      feedEscapeChar(scanner, code, changes)
      return
    }
    case VtState.EscapeIntermediate: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
      } else if (code === 0x18 || code === 0x1a || (code >= 0x30 && code <= 0x7e) || code >= 0x80) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.CsiEntry: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
        return
      }
      if (code === 0x18 || code === 0x1a) {
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x3c && code <= 0x3f) {
        scanner.csiPrivate = String.fromCharCode(code)
        scanner.vtState = VtState.CsiParam
        return
      }
      if (code >= 0x30 && code <= 0x3b) {
        scanner.csiParams = String.fromCharCode(code)
        scanner.vtState = VtState.CsiParam
        return
      }
      if (code >= 0x20 && code <= 0x2f) {
        scanner.csiIntermediate = String.fromCharCode(code)
        scanner.vtState = VtState.CsiIntermediate
        return
      }
      if (code >= 0x40 && code <= 0x7e) {
        dispatchCsi(scanner, code, changes)
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x80) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.CsiParam: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
        return
      }
      if (code === 0x18 || code === 0x1a) {
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x30 && code <= 0x3b) {
        if (scanner.csiParams.length < MAX_CSI_PARAMS_CHARS) {
          scanner.csiParams += String.fromCharCode(code)
        } else {
          scanner.csiParamsOverflow = true
        }
        return
      }
      if (code >= 0x3c && code <= 0x3f) {
        scanner.vtState = VtState.CsiIgnore
        return
      }
      if (code >= 0x20 && code <= 0x2f) {
        if (scanner.csiIntermediate.length < 4) {
          scanner.csiIntermediate += String.fromCharCode(code)
        }
        scanner.vtState = VtState.CsiIntermediate
        return
      }
      if (code >= 0x40 && code <= 0x7e) {
        dispatchCsi(scanner, code, changes)
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x80) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.CsiIntermediate: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
        return
      }
      if (code === 0x18 || code === 0x1a) {
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x20 && code <= 0x2f) {
        if (scanner.csiIntermediate.length < 4) {
          scanner.csiIntermediate += String.fromCharCode(code)
        }
        return
      }
      if (code >= 0x30 && code <= 0x3f) {
        scanner.vtState = VtState.CsiIgnore
        return
      }
      if (code >= 0x40 && code <= 0x7e) {
        dispatchCsi(scanner, code, changes)
        scanner.vtState = VtState.Ground
        return
      }
      if (code >= 0x80) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.CsiIgnore: {
      if (code === 0x1b) {
        scanner.vtState = VtState.Escape
      } else if (code === 0x18 || code === 0x1a || (code >= 0x40 && code <= 0x7e) || code >= 0x80) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.OscString:
    case VtState.DcsOrOtherString: {
      if (code === 0x1b) {
        scanner.vtState = VtState.StringEsc
      } else if (
        (code === 0x07 && scanner.stringAllowsBel) ||
        code === 0x9c ||
        code === 0x18 ||
        code === 0x1a
      ) {
        scanner.vtState = VtState.Ground
      }
      return
    }
    case VtState.StringEsc: {
      if (code === 0x5c) {
        scanner.vtState = VtState.Ground
        return
      }
      scanner.vtState = VtState.Escape
      feedEscapeChar(scanner, code, changes)
      return
    }
  }
}

/**
 * Scan one PTY output chunk against `scanner` in place and return any actual
 * input-mode state transitions observed in this chunk.
 */
export function scanTerminalInputModes(
  scanner: TerminalInputModeScannerState,
  data: string
): InputModeScanResult {
  const changes: InputModeChange[] = []
  const len = data.length
  let i = 0

  while (i < len) {
    if (scanner.vtState === VtState.Ground) {
      const nextEsc = data.indexOf('\x1b', i)
      const nextCsi = data.indexOf('\x9b', i)
      let next = -1
      if (nextEsc !== -1) next = nextEsc
      if (nextCsi !== -1 && (next === -1 || nextCsi < next)) next = nextCsi
      if (next === -1) break
      i = next
    }
    feedChar(scanner, data.charCodeAt(i), changes)
    i += 1
  }

  return {
    changes,
    state: snapshotInputModeState(scanner)
  }
}
