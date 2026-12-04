/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IDisposable, Terminal as XTerm } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import type { SafeTerminalChunkSplit } from './terminal-output-scheduler'

/**
 * Standard VT100/xterm/terminfo (`xterm-256color` `it#8`) hardware tab stop
 * width. Modern TUI diff engines (e.g. Bubble Tea v2 / Ultraviolet / AGY CLI)
 * rely on 8-column tab stops for `HT` (`\t`) and `CBT` (`CSI n Z`) cursor
 * positioning optimizations.
 */
export const DEFAULT_TERMINAL_TAB_STOP_WIDTH = 8

export interface SessionReuseModeResetOptions {
  /**
   * Set to `true` only when the terminal is actively displaying the alternate
   * screen buffer. Emits `CSI ? 1049 l` to return to the normal buffer and
   * restore the saved normal-buffer cursor; on the normal buffer, emits
   * `CSI ? 1047 l` instead so xterm's unconditional `restoreCursor()` on
   * `1049` cannot jump the cursor to `(0, 0)`.
   */
  isAlternateBuffer?: boolean
  /**
   * Set to `true` when origin mode (`DECOM`) or custom scroll margins
   * (`DECSTBM`) are non-default. Wraps `CSI ? 6 l` + `CSI r` inside
   * `DECSC`/`DECRC` (`ESC 7` / `ESC 8`) before SGR reset so margins and origin
   * mode reset cleanly while preserving the current normal-buffer cursor.
   */
  resetScrollMargins?: boolean
}

/**
 * Baseline cursor-safe mode-reset sequence emitted when reusing an existing
 * terminal session for a newly launched coding agent. Clears lingering private
 * modes from a crashed or killed TUI (Mode 2026, bracketed paste, alternate
 * screen via `?1047l` without moving the normal-buffer cursor, mouse tracking
 * and encodings, focus reporting, DECCKM/DECNKM, hidden cursor, disabled
 * auto-wrap, SGR attributes) and restores 8-column hardware tab stops in-band
 * via `CSI ? 5 W` (`DECST8C`). Deliberately avoids wiping scrollback history.
 */
export const SESSION_REUSE_MODE_RESET_SEQUENCE =
  '\x1b[?2026l\x1b[?2004l\x1b[?1047l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?1016l\x1b[?1l\x1b[?66l\x1b[?25h\x1b[?7h\x1b[0m\x1b[?5W'

/**
 * Build a cursor-safe session-reuse reset sequence tailored to the terminal's
 * current buffer and scroll-region state.
 */
export function buildSessionReuseModeResetSequence(
  options: SessionReuseModeResetOptions = {}
): string {
  const isAlternate = options.isAlternateBuffer === true
  const resetMargins = options.resetScrollMargins === true || isAlternate
  const altScreenReset = isAlternate ? '\x1b[?1049l' : '\x1b[?1047l'
  const marginReset = resetMargins ? '\x1b7\x1b[?6l\x1b[r\x1b8' : ''

  return (
    '\x1b[?2026l\x1b[?2004l' +
    altScreenReset +
    '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?1016l\x1b[?1l\x1b[?66l\x1b[?25h\x1b[?7h' +
    marginReset +
    '\x1b[0m\x1b[?5W'
  )
}

// Mirrors electron/main/terminal-data-buffer.ts DEC Mode 2026 grammar:
// matches CSI ? ... 2026 ... h/l plus full/soft terminal resets (RIS / DECSTR).
const SYNC_OUTPUT_DEC_RE = /\x1b\[\?([0-9;]+)([hl])|\x1bc|\x1b\[!p/g
const SYNC_OPEN_DEC_RE = /\x1b\[\?(?:[0-9;]*;)?2026(?:;[0-9;]*)?h/
const INCOMPLETE_SYNC_TAIL_RE = /\x1b(?:\[(?:\?[0-9;]*|!)?|!)?$/
const MAX_SYNC_CARRY_CHARS = 64
const NEXT_QUEUE_SYNC_LOOKAHEAD_CHARS = 512

interface InternalBufferState {
  scrollTop?: number
  scrollBottom?: number
}

interface InternalBufferSet {
  setupTabStops?: () => void
  normal?: InternalBufferState
}

interface InternalBufferService {
  isUserScrolling?: boolean
  buffer?: InternalBufferState
  buffers?: InternalBufferSet
}

interface InternalViewport {
  _latestYDisp?: number | undefined
  queueSync?: (y?: number) => void
}

interface InternalXTermCore {
  _bufferService?: InternalBufferService
  _viewport?: InternalViewport
}

function getInternalCore(terminal: XTerm): InternalXTermCore | undefined {
  return (terminal as unknown as { _core?: InternalXTermCore })._core
}

/**
 * Inspect whether the terminal's normal buffer currently has non-default
 * scroll margins (`DECSTBM`) or origin mode (`DECOM`) enabled.
 */
export function hasNonDefaultScrollRegionOrOriginMode(terminal: XTerm): boolean {
  if (terminal.modes?.originMode === true) {
    return true
  }
  const core = getInternalCore(terminal)
  const normalBuf = core?._bufferService?.buffers?.normal ?? core?._bufferService?.buffer
  if (!normalBuf) {
    return false
  }
  const expectedBottom = Math.max(0, (terminal.rows || 0) - 1)
  if (typeof normalBuf.scrollTop === 'number' && normalBuf.scrollTop !== 0) {
    return true
  }
  if (
    typeof normalBuf.scrollBottom === 'number' &&
    expectedBottom > 0 &&
    normalBuf.scrollBottom !== expectedBottom
  ) {
    return true
  }
  return false
}

/**
 * Reset hardware tab stops to every `DEFAULT_TERMINAL_TAB_STOP_WIDTH` (8)
 * columns on both normal and alternate buffers, even when `tabStopWidth` is
 * already `8` (for instance after `CSI 3 g` TBC cleared all tab stops, where a
 * plain `terminal.options.tabStopWidth = 8` assignment is ignored as a no-op by
 * xterm's `OptionsService`).
 */
export function resetTerminalTabStops(terminal: XTerm): void {
  const core = getInternalCore(terminal)
  const buffers = core?._bufferService?.buffers

  if (terminal.options.tabStopWidth !== DEFAULT_TERMINAL_TAB_STOP_WIDTH) {
    terminal.options.tabStopWidth = DEFAULT_TERMINAL_TAB_STOP_WIDTH
    if (buffers?.setupTabStops) {
      return
    }
  }

  if (typeof buffers?.setupTabStops === 'function') {
    buffers.setupTabStops()
    return
  }

  // Public-API fallback when internal BufferSet is unavailable: force
  // OptionsService to observe a real value transition so xterm rebuilds stops.
  const tempWidth = DEFAULT_TERMINAL_TAB_STOP_WIDTH === 8 ? 4 : 8
  terminal.options.tabStopWidth = tempWidth
  terminal.options.tabStopWidth = DEFAULT_TERMINAL_TAB_STOP_WIDTH
}

/**
 * Register a VT510 `DECST8C` (`CSI ? 5 W`) handler to restore 8-column tab
 * stops on both buffers. xterm.js 6.0 does not implement `CSI ? 5 W` natively.
 */
export function registerDecst8cHandler(terminal: XTerm): IDisposable {
  return terminal.parser.registerCsiHandler({ prefix: '?', final: 'W' }, (params) => {
    if (params.length === 1 && params[0] === 5) {
      resetTerminalTabStops(terminal)
      return true
    }
    return false
  })
}

export interface ActivateUnicode11Options {
  onFallback?: (error: unknown) => void
}

/**
 * Load `@xterm/addon-unicode11` and switch the terminal to Unicode 11 width
 * tables so modern emojis use width 2, matching Apple Terminal, iTerm2,
 * VS Code, and modern CLI TUIs.
 */
export function activateUnicode11(
  terminal: XTerm,
  options?: ActivateUnicode11Options
): Unicode11Addon | null {
  try {
    const addon = new Unicode11Addon()
    terminal.loadAddon(addon)
    terminal.unicode.activeVersion = '11'
    return addon
  } catch (error) {
    console.warn('[TerminalStandards] Failed to activate Unicode11Addon:', error)
    options?.onFallback?.(error)
    return null
  }
}

/**
 * Defensively unlock xterm 6.0 scroll-sticking on `CSI 3 J` (`ED 3`, erase
 * scrollback): xterm's built-in `eraseInDisplay(3)` trims scrollback to
 * `ybase = 0, ydisp = 0` without clearing `BufferService.isUserScrolling` or
 * stale `Viewport._latestYDisp`, leaving subsequent output stuck at line 0 if
 * the user had scrolled up before the clear.
 *
 * Clearing `_latestYDisp` to `undefined` (and keeping it `undefined` until
 * xterm's queued rAF `Viewport._sync(this._latestYDisp)` executes) ensures
 * `_sync(undefined)` defaults `e = ydisp (0)`, evaluates `0 !== undefined`
 * as `true`, and calls `setScrollPosition({ scrollTop: 0 })`.
 *
 * Returns `false` so xterm's native `ED 3` erase logic always executes.
 */
export function registerEd3ScrollUnlockHandler(terminal: XTerm): IDisposable {
  return terminal.parser.registerCsiHandler({ final: 'J' }, (params) => {
    if (params.length === 1 && params[0] === 3 && terminal.buffer.active.type === 'normal') {
      const core = getInternalCore(terminal)
      if (core?._bufferService) {
        core._bufferService.isUserScrolling = false
      }
      if (core?._viewport) {
        core._viewport._latestYDisp = undefined
      }
    }
    return false
  })
}

export interface TerminalStandardsOptions {
  onUnicode11Fallback?: (error: unknown) => void
}

export interface TerminalStandardsRegistration {
  unicode11Addon: Unicode11Addon | null
  disposables: IDisposable[]
}

/**
 * Apply the full renderer-side terminal standards baseline (Unicode 11 widths,
 * VT510 `CSI ? 5 W` DECST8C tab-stop reset, and `CSI 3 J` scroll-unlock guard)
 * to a newly created xterm instance.
 */
export function applyTerminalStandards(
  terminal: XTerm,
  options?: TerminalStandardsOptions
): TerminalStandardsRegistration {
  const unicode11Addon = activateUnicode11(terminal, {
    onFallback: options?.onUnicode11Fallback
  })
  const disposables: IDisposable[] = [
    registerDecst8cHandler(terminal),
    registerEd3ScrollUnlockHandler(terminal)
  ]
  return { unicode11Addon, disposables }
}

/**
 * Persistent per-session parser state for `takePendingDataChunkPreservingSyncBoundary`
 * so DEC Mode 2026 transitions (`?2026h` / `?2026l` / `RIS` / `DECSTR`) that
 * split across separate IPC deliveries remain tracked accurately across calls.
 */
export interface SyncBoundaryState {
  inSync: boolean
  carry: string
}

export function createSyncBoundaryState(): SyncBoundaryState {
  return { inSync: false, carry: '' }
}

export interface PendingDataChunkResult {
  chunk: string | null
  consumedBytes: number
  hitSyncFrameBoundary: boolean
  boundaryGuard: {
    backoffBytes: number
    reason: Exclude<SafeTerminalChunkSplit['reason'], 'none'>
  } | null
}

const defaultChunkSplitResolver = (
  data: string,
  limit: number
): SafeTerminalChunkSplit => ({
  index: Math.max(0, Math.min(data.length, limit)),
  backoffBytes: 0,
  reason: 'none'
})

function queueStartsWithSyncOpen(queue: string[]): boolean {
  if (queue.length === 0) return false
  let preview = ''
  for (let i = 0; i < queue.length && preview.length < NEXT_QUEUE_SYNC_LOOKAHEAD_CHARS; i++) {
    const remaining = NEXT_QUEUE_SYNC_LOOKAHEAD_CHARS - preview.length
    const item = queue[i]
    preview += item.length <= remaining ? item : item.slice(0, remaining)
  }
  return preview.includes('\x1b') && SYNC_OPEN_DEC_RE.test(preview)
}

export function takePendingDataChunkPreservingSyncBoundary(
  queue: string[],
  maxBytes: number,
  splitIndexResolver: (
    data: string,
    limit: number,
    allowZeroIndex?: boolean
  ) => SafeTerminalChunkSplit = defaultChunkSplitResolver,
  syncState?: SyncBoundaryState
): PendingDataChunkResult {
  if (queue.length === 0 || maxBytes <= 0) {
    return { chunk: null, consumedBytes: 0, hitSyncFrameBoundary: false, boundaryGuard: null }
  }

  const chunks: string[] = []
  let chunkBytes = 0
  let boundaryGuard: PendingDataChunkResult['boundaryGuard'] = null

  while (queue.length > 0 && chunkBytes < maxBytes) {
    const next = queue[0]
    const remaining = maxBytes - chunkBytes

    if (next.length <= remaining) {
      chunks.push(next)
      chunkBytes += next.length
      queue.shift()
      continue
    }

    if (remaining <= 0) break

    const split = splitIndexResolver(next, remaining, chunkBytes > 0)
    if (split.index <= 0) break

    if (split.reason !== 'none') {
      boundaryGuard = {
        backoffBytes: split.backoffBytes,
        reason: split.reason
      }
    }

    chunks.push(next.slice(0, split.index))
    queue[0] = next.slice(split.index)
    chunkBytes += split.index
    break
  }

  if (chunkBytes === 0) {
    return { chunk: null, consumedBytes: 0, hitSyncFrameBoundary: false, boundaryGuard }
  }

  const candidate = chunks.length === 1 ? chunks[0] : chunks.join('')
  const initialInSync = syncState?.inSync ?? false
  const initialCarry = syncState?.carry ?? ''

  // Fast path: non-escape output with no prior incomplete escape carry cannot
  // contain DEC Mode 2026 transitions.
  if (!initialCarry && !candidate.includes('\x1b')) {
    return {
      chunk: candidate,
      consumedBytes: candidate.length,
      hitSyncFrameBoundary: false,
      boundaryGuard
    }
  }

  const carryLen = initialCarry.length
  const text = carryLen > 0 ? initialCarry + candidate : candidate
  let syncOpen = initialInSync
  let lastMatchEndInText = 0
  let lastSyncCloseEnd = 0

  SYNC_OUTPUT_DEC_RE.lastIndex = 0
  for (const match of text.matchAll(SYNC_OUTPUT_DEC_RE)) {
    const matchEndInText = match.index! + match[0].length
    lastMatchEndInText = matchEndInText
    const endInCandidate = Math.max(0, matchEndInText - carryLen)
    const params = match[1]
    const finalByte = match[2]
    if (params === undefined) {
      // RIS (\x1bc) or DECSTR (\x1b[!p) clears DEC private modes including 2026.
      if (syncOpen) {
        syncOpen = false
        if (endInCandidate > 0) {
          lastSyncCloseEnd = endInCandidate
        }
      }
      continue
    }
    if (/(?:^|;)2026(?:;|$)/.test(params)) {
      if (finalByte === 'h') {
        syncOpen = true
      } else {
        syncOpen = false
        if (endInCandidate > 0) {
          lastSyncCloseEnd = endInCandidate
        }
      }
    }
  }

  // Case 1: candidate contains at least one completed `?2026l` frame followed
  // by an unclosed `?2026h` frame. Split right after the last `?2026l` so
  // completed Frame 1 paints cleanly while pre-frame sequences and open
  // `?2026h` for Frame 2 remain queued for the next frame.
  if (syncOpen && lastSyncCloseEnd > 0 && lastSyncCloseEnd < candidate.length) {
    const head = candidate.slice(0, lastSyncCloseEnd)
    const tail = candidate.slice(lastSyncCloseEnd)
    queue.unshift(tail)
    if (syncState) {
      syncState.inSync = false
      syncState.carry = ''
    }
    return {
      chunk: head,
      consumedBytes: head.length,
      hitSyncFrameBoundary: true,
      boundaryGuard
    }
  }

  if (syncState) {
    const tailWindowStart = Math.max(lastMatchEndInText, text.length - MAX_SYNC_CARRY_CHARS)
    const tailCandidate = text.slice(tailWindowStart)
    const incompleteMatch = INCOMPLETE_SYNC_TAIL_RE.exec(tailCandidate)
    syncState.inSync = syncOpen
    syncState.carry = incompleteMatch ? incompleteMatch[0] : ''
  }

  // Case 2: candidate ended exactly at a completed `?2026l` frame boundary
  // while hitting the maxBytes budget, AND the remaining queued output opens
  // a new `?2026h` synchronized frame — yield one paint frame so Frame 1
  // renders before Frame 2 begins. Do not yield when a large chunk merely had
  // an earlier `?2026l` followed by ordinary non-sync output.
  const hitSyncFrameBoundary =
    !syncOpen &&
    lastSyncCloseEnd > 0 &&
    lastSyncCloseEnd === candidate.length &&
    queueStartsWithSyncOpen(queue)

  return {
    chunk: candidate,
    consumedBytes: candidate.length,
    hitSyncFrameBoundary,
    boundaryGuard
  }
}
