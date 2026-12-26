/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ALT_SCREEN_COMPACT_THRESHOLD_BYTES,
  compactAltScreenChunksAtFullClear,
  containsFullClearCandidate,
  trimHiddenChunksSafely,
  type HiddenTrimCutKind
} from '../shared/terminal-hidden-trim.ts'

export type TerminalDataSendPath = 'fast' | 'boost' | 'batched'

export type TerminalDataFlushReason =
  | 'fast'
  | 'boost'
  | 'cadence'
  | 'sync-end'
  | 'force-bytes'
  | 'sync-timeout'
  | 'visibility'
  | 'resize'
  | 'exit'
  | 'dispose'

export interface TerminalDataSendMeta {
  path: TerminalDataSendPath
  bufferAgeMs: number
  flushReason: TerminalDataFlushReason
  syncOutput: boolean
  chunkCount: number
  trimmedWhileHidden?: boolean
  droppedBytesWhileHidden?: number
}

export type TerminalDataSend = (id: string, data: string, meta: TerminalDataSendMeta) => void

export interface TerminalDataSyncTimeoutEvent {
  terminalId: string
  reason: 'hold-ceiling' | 'stale-reset'
  heldMs: number
  bufferedBytes: number
}

export interface TerminalDataHiddenTrimEvent {
  terminalId: string
  droppedBytes: number
  compactedBytes: number
  retainedBytes: number
  capBytes: number
  altScreen: boolean
  compacted: boolean
  lossyDropped: boolean
  cutKind: HiddenTrimCutKind
  reason: 'cap' | 'global-cap' | 'mode-change' | 'hide'
}

export interface TerminalDataBatchFlushEvent {
  terminalId: string
  chunkCount: number
  bytes: number
  bufferAgeMs: number
  startUs: number
  flushReason: TerminalDataFlushReason
  syncOutput: boolean
}

export interface TerminalDataBufferOptions {
  now?: () => number
  nowUs?: () => number
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setTimeout>
  clearTimeout?: (handle: ReturnType<typeof globalThis.setTimeout>) => void
  focusedFlushIntervalMs?: number
  unfocusedVisibleFlushIntervalMs?: number
  syncMaxHoldMs?: number
  syncStaleResetMs?: number
  fastPathMaxBytes?: number
  forceFlushBytes?: number
  hiddenMaxBytes?: number
  altScreenHiddenMaxBytes?: number
  altScreenCompactThresholdBytes?: number
  interactiveBoostWindowMs?: number
  onBatchFlush?: (event: TerminalDataBatchFlushEvent) => void
  onSyncTimeout?: (event: TerminalDataSyncTimeoutEvent) => void
  onHiddenTrim?: (event: TerminalDataHiddenTrimEvent) => void
}

const SYNC_OUTPUT_DEC_RE = /\x1b\[\?([0-9;]+)([hl])|\x1bc|\x1b\[!p/g
const INCOMPLETE_SYNC_TAIL_RE = /\x1b(?:\[(?:\?[0-9;]*|!)?|!)?$/
const MAX_SYNC_CARRY_CHARS = 64

export interface SynchronizedOutputScanResult {
  inSync: boolean
  carry: string
  sawSyncStart: boolean
  sawSyncEnd: boolean
  /**
   * Offset in `data` immediately after the last sequence that closed an active
   * synchronized block (`?2026l`, `ESC c`, or `CSI ! p`). When `> 0` and
   * `inSync === true`, `data.slice(0, lastSyncCloseEndInData)` ends on a
   * complete synchronized frame boundary while `data.slice(lastSyncCloseEndInData)`
   * contains a newly opened, still-unclosed `?2026h` frame.
   */
  lastSyncCloseEndInData: number
}

/**
 * Scan a PTY output chunk for DEC Private Mode 2026 (`CSI ? 2026 h` / `l`)
 * transitions plus terminal resets (`ESC c` RIS and `CSI ! p` DECSTR), while
 * preserving a bounded carry suffix when an escape sequence splits across
 * kernel PTY read boundaries (e.g. macOS 1024-byte TTYHOG chunks).
 */
export function scanSynchronizedOutputMode(
  inSync: boolean,
  carry: string,
  data: string
): SynchronizedOutputScanResult {
  if (!carry && !data.includes('\x1b')) {
    return {
      inSync,
      carry: '',
      sawSyncStart: false,
      sawSyncEnd: false,
      lastSyncCloseEndInData: 0
    }
  }

  const carryLen = carry.length
  const text = carryLen > 0 ? carry + data : data
  let currentInSync = inSync
  let sawSyncStart = false
  let sawSyncEnd = false
  let lastMatchEnd = 0
  let lastSyncCloseEndInData = 0

  SYNC_OUTPUT_DEC_RE.lastIndex = 0
  for (const match of text.matchAll(SYNC_OUTPUT_DEC_RE)) {
    lastMatchEnd = match.index! + match[0].length
    const params = match[1]
    const finalByte = match[2]
    if (params === undefined) {
      // RIS (\x1bc) or DECSTR (\x1b[!p) resets DEC private modes.
      if (currentInSync) {
        currentInSync = false
        sawSyncEnd = true
        const endInData = Math.max(0, lastMatchEnd - carryLen)
        if (endInData > 0) {
          lastSyncCloseEndInData = endInData
        }
      }
      continue
    }
    if (/(?:^|;)2026(?:;|$)/.test(params)) {
      if (finalByte === 'h') {
        currentInSync = true
        sawSyncStart = true
      } else {
        currentInSync = false
        sawSyncEnd = true
        const endInData = Math.max(0, lastMatchEnd - carryLen)
        if (endInData > 0) {
          lastSyncCloseEndInData = endInData
        }
      }
    }
  }

  const tailWindowStart = Math.max(lastMatchEnd, text.length - MAX_SYNC_CARRY_CHARS)
  const tailCandidate = text.slice(tailWindowStart)
  const incompleteMatch = INCOMPLETE_SYNC_TAIL_RE.exec(tailCandidate)
  const nextCarry = incompleteMatch ? incompleteMatch[0] : ''

  return {
    inSync: currentInSync,
    carry: nextCarry,
    sawSyncStart,
    sawSyncEnd,
    lastSyncCloseEndInData
  }
}

export function isPureEchoFastPathCandidate(data: string, maxBytes: number): boolean {
  return (
    data.length > 0 &&
    data.length <= maxBytes &&
    !data.includes('\x1b') &&
    !data.includes('\x9b')
  )
}

/**
 * Coalesces PTY output chunks per terminal before crossing IPC:
 * - Focused / interactive visible terminals micro-batch at 8 ms.
 * - Unfocused visible terminals micro-batch at 16 ms (~60 fps) to preserve
 *   multi-pane frame budget (TAB-02 minAvgFps >= 28).
 * - DEC Mode 2026 (`\x1b[?2026h` ... `\x1b[?2026l`) frames hold across chunks
 *   up to 24 ms (or 64 KB) and flush immediately as soon as `?2026l` closes.
 * - Pure short echoes (`<= 64 B`, no `\x1b`/`\x9b`, empty buffer, outside a
 *   sync block) bypass batching at 0 ms so interactive typing stays instant,
 *   while short erase/control headers (`\x1b[J`, `\x1b[2J\x1b[H`) never race
 *   ahead of their body frame.
 */
export class TerminalDataBuffer {
  public static readonly FOCUSED_FLUSH_INTERVAL_MS = 8
  public static readonly UNFOCUSED_VISIBLE_FLUSH_INTERVAL_MS = 16
  public static readonly SYNC_MAX_HOLD_MS = 24
  public static readonly SYNC_STALE_RESET_MS = 1000
  public static readonly FAST_PATH_THRESHOLD = 64
  public static readonly FORCE_FLUSH_BYTES = 64 * 1024
  public static readonly HIDDEN_MAX_BYTES = 512 * 1024
  public static readonly ALT_SCREEN_HIDDEN_MAX_BYTES = 4 * 1024 * 1024
  public static readonly INTERACTIVE_BOOST_WINDOW_MS = 250

  private chunks: string[] = []
  private totalBytes = 0
  private timer: ReturnType<typeof globalThis.setTimeout> | null = null
  private timerDeadline = 0
  private timerForSyncHold = false
  private disposed = false
  private interactiveBoostUntil = 0
  private visible = true
  private focused = false
  private altScreen = false
  private _fastPathEnabled = true
  private firstPushAt = 0
  private lastHiddenActivityAt = 0
  private trimmedWhileHidden = false
  private droppedBytesWhileHidden = 0
  private nextProactiveCompactAtBytes: number

  private inSyncOutput = false
  private syncCarry = ''
  private syncStartedAt = 0
  private syncHoldTimedOut = false

  private readonly terminalId: string
  private readonly send: TerminalDataSend
  private readonly now: () => number
  private readonly nowUs: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setTimeout>
  private readonly clearTimer: (handle: ReturnType<typeof globalThis.setTimeout>) => void
  private readonly focusedFlushIntervalMs: number
  private readonly unfocusedVisibleFlushIntervalMs: number
  private readonly syncMaxHoldMs: number
  private readonly syncStaleResetMs: number
  private readonly fastPathMaxBytes: number
  private readonly forceFlushBytes: number
  private readonly hiddenMaxBytes: number
  private readonly altScreenHiddenMaxBytes: number
  private readonly altScreenCompactThresholdBytes: number
  private readonly interactiveBoostWindowMs: number
  private readonly onBatchFlush?: (event: TerminalDataBatchFlushEvent) => void
  private readonly onSyncTimeout?: (event: TerminalDataSyncTimeoutEvent) => void
  private readonly onHiddenTrim?: (event: TerminalDataHiddenTrimEvent) => void

  constructor(
    terminalId: string,
    send: TerminalDataSend,
    options: TerminalDataBufferOptions = {}
  ) {
    this.terminalId = terminalId
    this.send = send
    this.now = options.now ?? Date.now
    this.nowUs =
      options.nowUs ??
      (() => (typeof performance !== 'undefined' ? performance.now() : this.now()) * 1000)
    this.setTimer = options.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms))
    this.clearTimer = options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle))
    this.focusedFlushIntervalMs = options.focusedFlushIntervalMs ?? TerminalDataBuffer.FOCUSED_FLUSH_INTERVAL_MS
    this.unfocusedVisibleFlushIntervalMs =
      options.unfocusedVisibleFlushIntervalMs ?? TerminalDataBuffer.UNFOCUSED_VISIBLE_FLUSH_INTERVAL_MS
    this.syncMaxHoldMs = options.syncMaxHoldMs ?? TerminalDataBuffer.SYNC_MAX_HOLD_MS
    this.syncStaleResetMs = options.syncStaleResetMs ?? TerminalDataBuffer.SYNC_STALE_RESET_MS
    this.fastPathMaxBytes = options.fastPathMaxBytes ?? TerminalDataBuffer.FAST_PATH_THRESHOLD
    this.forceFlushBytes = options.forceFlushBytes ?? TerminalDataBuffer.FORCE_FLUSH_BYTES
    this.hiddenMaxBytes = options.hiddenMaxBytes ?? TerminalDataBuffer.HIDDEN_MAX_BYTES
    this.altScreenHiddenMaxBytes =
      options.altScreenHiddenMaxBytes ??
      Math.max(this.hiddenMaxBytes, TerminalDataBuffer.ALT_SCREEN_HIDDEN_MAX_BYTES)
    this.altScreenCompactThresholdBytes =
      options.altScreenCompactThresholdBytes ?? ALT_SCREEN_COMPACT_THRESHOLD_BYTES
    this.nextProactiveCompactAtBytes = this.altScreenCompactThresholdBytes
    this.interactiveBoostWindowMs =
      options.interactiveBoostWindowMs ?? TerminalDataBuffer.INTERACTIVE_BOOST_WINDOW_MS
    this.onBatchFlush = options.onBatchFlush
    this.onSyncTimeout = options.onSyncTimeout
    this.onHiddenTrim = options.onHiddenTrim
  }

  setFastPathEnabled(enabled: boolean): void {
    this._fastPathEnabled = enabled
  }

  setFocused(focused: boolean): void {
    if (this.disposed || this.focused === focused) return
    this.focused = focused
    if (focused && this.visible && this.chunks.length > 0) {
      this.tightenOrScheduleTimer(this.now())
    }
  }

  isFocused(): boolean {
    return this.focused
  }

  isVisible(): boolean {
    return this.visible
  }

  isAltScreen(): boolean {
    return this.altScreen
  }

  getBufferedBytes(): number {
    return this.totalBytes
  }

  getLastHiddenActivityAt(): number {
    return this.lastHiddenActivityAt
  }

  setAltScreen(altScreen: boolean): void {
    if (this.disposed || this.altScreen === altScreen) return
    this.altScreen = altScreen
    this.nextProactiveCompactAtBytes = this.altScreenCompactThresholdBytes
    if (!this.visible) {
      const effectiveCap = this.getEffectiveHiddenMaxBytes()
      if (this.totalBytes > effectiveCap) {
        this.trimToMaxBytes(effectiveCap, 'mode-change')
      }
    }
  }

  compactHiddenAltScreen(): number {
    if (this.disposed || this.visible || !this.altScreen || this.chunks.length === 0) return 0
    const compacted = compactAltScreenChunksAtFullClear(this.chunks, this.totalBytes)
    if (compacted.compactedBytes <= 0) return 0
    this.chunks = compacted.chunks
    this.totalBytes = compacted.totalBytes
    this.nextProactiveCompactAtBytes = Math.max(
      this.altScreenCompactThresholdBytes,
      this.totalBytes + this.altScreenCompactThresholdBytes
    )
    this.reconcileTailSyncState()
    this.onHiddenTrim?.({
      terminalId: this.terminalId,
      droppedBytes: 0,
      compactedBytes: compacted.compactedBytes,
      retainedBytes: this.totalBytes,
      capBytes: this.getEffectiveHiddenMaxBytes(),
      altScreen: true,
      compacted: true,
      lossyDropped: false,
      cutKind: 'full-clear-compaction',
      reason: 'global-cap'
    })
    return compacted.compactedBytes
  }

  trimHiddenToBudget(
    maxBytes: number,
    reason: 'cap' | 'global-cap' | 'mode-change' | 'hide' = 'global-cap'
  ): number {
    if (this.disposed || this.visible || this.totalBytes <= maxBytes) return 0
    const before = this.totalBytes
    this.trimToMaxBytes(maxBytes, reason)
    return Math.max(0, before - this.totalBytes)
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return
    this.visible = visible
    if (visible) {
      const trimmedWhileHidden = this.trimmedWhileHidden
      const droppedBytesWhileHidden = this.droppedBytesWhileHidden
      this.trimmedWhileHidden = false
      this.droppedBytesWhileHidden = 0
      this.nextProactiveCompactAtBytes = this.altScreenCompactThresholdBytes
      this.flush('visibility', this.inSyncOutput, trimmedWhileHidden, droppedBytesWhileHidden)
      return
    }
    this.cancelTimer()
    this.lastHiddenActivityAt = this.now()
    this.trimToMaxBytes(this.getEffectiveHiddenMaxBytes(), 'hide')
  }

  notifyInteractiveInput(): void {
    if (this.disposed) return
    const now = this.now()
    this.interactiveBoostUntil = now + this.interactiveBoostWindowMs
    if (this.visible && this.chunks.length > 0) {
      this.tightenOrScheduleTimer(now)
    }
  }

  push(data: string): void {
    if (this.disposed || data.length === 0) return

    const now = this.now()
    if (this.inSyncOutput && now - this.syncStartedAt >= this.syncStaleResetMs) {
      const heldMs = now - this.syncStartedAt
      this.inSyncOutput = false
      this.syncHoldTimedOut = false
      this.syncCarry = ''
      this.onSyncTimeout?.({
        terminalId: this.terminalId,
        reason: 'stale-reset',
        heldMs,
        bufferedBytes: this.totalBytes
      })
    }

    const wasInSync = this.inSyncOutput
    const scan = scanSynchronizedOutputMode(this.inSyncOutput, this.syncCarry, data)
    this.syncCarry = scan.carry
    this.inSyncOutput = scan.inSync
    if (this.inSyncOutput && (!wasInSync || scan.sawSyncEnd)) {
      this.syncStartedAt = now
      this.syncHoldTimedOut = false
    } else if (!this.inSyncOutput) {
      this.syncHoldTimedOut = false
    }

    if (!this.visible) {
      const prevChunk = this.chunks.length > 0 ? this.chunks[this.chunks.length - 1] : ''
      this.chunks.push(data)
      this.totalBytes += data.length
      this.lastHiddenActivityAt = now

      const effectiveMaxBytes = this.getEffectiveHiddenMaxBytes()
      if (
        this.altScreen &&
        this.totalBytes >= this.altScreenCompactThresholdBytes &&
        this.totalBytes <= effectiveMaxBytes &&
        (this.totalBytes >= this.nextProactiveCompactAtBytes || containsFullClearCandidate(prevChunk, data))
      ) {
        const compacted = compactAltScreenChunksAtFullClear(this.chunks, this.totalBytes)
        if (compacted.compactedBytes > 0) {
          this.chunks = compacted.chunks
          this.totalBytes = compacted.totalBytes
          this.nextProactiveCompactAtBytes = Math.max(
            this.altScreenCompactThresholdBytes,
            this.totalBytes + this.altScreenCompactThresholdBytes
          )
          this.reconcileTailSyncState()
          this.onHiddenTrim?.({
            terminalId: this.terminalId,
            droppedBytes: 0,
            compactedBytes: compacted.compactedBytes,
            retainedBytes: this.totalBytes,
            capBytes: effectiveMaxBytes,
            altScreen: true,
            compacted: true,
            lossyDropped: false,
            cutKind: 'full-clear-compaction',
            reason: 'cap'
          })
        } else {
          this.nextProactiveCompactAtBytes = this.totalBytes + this.altScreenCompactThresholdBytes
        }
      }

      if (this.totalBytes > effectiveMaxBytes) {
        this.trimToMaxBytes(effectiveMaxBytes, 'cap')
      }
      return
    }

    if (
      this._fastPathEnabled &&
      this.chunks.length === 0 &&
      !this.inSyncOutput &&
      !scan.sawSyncStart &&
      !scan.sawSyncEnd &&
      isPureEchoFastPathCandidate(data, this.fastPathMaxBytes)
    ) {
      const interactive = now < this.interactiveBoostUntil
      const path: TerminalDataSendPath = interactive ? 'boost' : 'fast'
      this.send(this.terminalId, data, {
        path,
        bufferAgeMs: 0,
        flushReason: path,
        syncOutput: false,
        chunkCount: 1
      })
      return
    }

    if (this.chunks.length === 0) {
      this.firstPushAt = now
    }

    // Back-to-back synchronized frames in a single PTY read (e.g. Frame N closes
    // with `?2026l` and Frame N+1 opens with `?2026h` before closing): flush the
    // completed prefix immediately on `sync-end` so Frame N is never held behind
    // Frame N+1 or starved by repeated `syncStartedAt` resets, while keeping the
    // trailing unclosed `?2026h` suffix buffered for its matching `?2026l`.
    if (scan.lastSyncCloseEndInData > 0 && this.inSyncOutput) {
      const completedPrefix = data.slice(0, scan.lastSyncCloseEndInData)
      const openSuffix = data.slice(scan.lastSyncCloseEndInData)
      this.chunks.push(completedPrefix)
      this.totalBytes += completedPrefix.length
      this.flush('sync-end', true)

      if (openSuffix.length === 0) {
        return
      }
      this.firstPushAt = now
      this.syncStartedAt = now
      this.syncHoldTimedOut = false
      this.chunks.push(openSuffix)
      this.totalBytes += openSuffix.length
      if (this.totalBytes >= this.forceFlushBytes) {
        this.flush('force-bytes', true)
        return
      }
      this.tightenOrScheduleTimer(now)
      return
    }

    this.chunks.push(data)
    this.totalBytes += data.length

    if (scan.sawSyncEnd && !this.inSyncOutput) {
      this.flush('sync-end', true)
      return
    }

    if (this.totalBytes >= this.forceFlushBytes) {
      this.flush('force-bytes', this.inSyncOutput || scan.sawSyncStart)
      return
    }

    this.tightenOrScheduleTimer(now)
  }

  flush(
    reason: TerminalDataFlushReason = 'cadence',
    syncOutput = this.inSyncOutput,
    trimmedWhileHidden = false,
    droppedBytesWhileHidden = 0
  ): void {
    this.cancelTimer()
    if (this.chunks.length === 0) return

    const startUs = this.nowUs()
    const now = this.now()
    const chunkCount = this.chunks.length
    const byteCount = this.totalBytes
    const merged = chunkCount === 1 ? this.chunks[0] : this.chunks.join('')
    const bufferAgeMs = this.firstPushAt > 0 ? Math.max(0, now - this.firstPushAt) : 0

    this.chunks = []
    this.totalBytes = 0
    this.firstPushAt = 0

    const meta: TerminalDataSendMeta = {
      path: 'batched',
      bufferAgeMs,
      flushReason: reason,
      syncOutput,
      chunkCount
    }
    if (trimmedWhileHidden) {
      meta.trimmedWhileHidden = true
      meta.droppedBytesWhileHidden = droppedBytesWhileHidden
    }

    this.send(this.terminalId, merged, meta)
    this.onBatchFlush?.({
      terminalId: this.terminalId,
      chunkCount,
      bytes: byteCount,
      bufferAgeMs,
      startUs,
      flushReason: reason,
      syncOutput
    })
  }

  /**
   * Drain buffered output produced at the previous terminal geometry right
   * before forwarding `pty.resize` so stale-width redraws cannot merge into
   * the same IPC batch as post-resize redraws. Hidden terminals keep their
   * buffered output gated until visibility returns.
   */
  flushBeforeResize(): void {
    if (this.disposed || !this.visible || this.chunks.length === 0) return
    this.flush('resize', this.inSyncOutput)
  }

  dispose(options?: { discardPending?: boolean }): void {
    this.disposed = true
    this.cancelTimer()
    if (this.visible && !options?.discardPending) {
      this.flush('dispose', this.inSyncOutput)
    } else {
      this.chunks = []
      this.totalBytes = 0
    }
    this.syncCarry = ''
    this.inSyncOutput = false
  }

  private isLowLatencyCadence(now: number): boolean {
    return this._fastPathEnabled && (this.focused || now < this.interactiveBoostUntil)
  }

  private computeTargetDeadline(now: number): { deadline: number; forSyncHold: boolean } {
    if (this.inSyncOutput && !this.syncHoldTimedOut) {
      return {
        deadline: this.syncStartedAt + this.syncMaxHoldMs,
        forSyncHold: true
      }
    }
    const cadenceMs = this.isLowLatencyCadence(now)
      ? this.focusedFlushIntervalMs
      : this.unfocusedVisibleFlushIntervalMs
    return {
      deadline: this.firstPushAt + cadenceMs,
      forSyncHold: false
    }
  }

  private tightenOrScheduleTimer(now: number): void {
    if (this.chunks.length === 0 || !this.visible || this.disposed) return

    const { deadline, forSyncHold } = this.computeTargetDeadline(now)
    if (now >= deadline) {
      if (forSyncHold) {
        this.handleSyncHoldExpired(now)
      } else {
        this.flush('cadence', this.inSyncOutput)
      }
      return
    }

    if (this.timer !== null) {
      // Keep an existing timer when it already matches or precedes the target,
      // EXCEPT when an ordinary cadence timer must be extended to hold a newly
      // opened DEC Mode 2026 synchronized block.
      const needsSyncExtension = forSyncHold && !this.timerForSyncHold && deadline > this.timerDeadline
      const needsTightening = deadline < this.timerDeadline && !(this.timerForSyncHold && forSyncHold)
      if (!needsSyncExtension && !needsTightening) {
        return
      }
      this.cancelTimer()
    }

    const delayMs = Math.max(0, deadline - now)
    this.timerDeadline = deadline
    this.timerForSyncHold = forSyncHold
    this.timer = this.setTimer(() => {
      this.timer = null
      this.timerDeadline = 0
      const firedForSyncHold = this.timerForSyncHold
      this.timerForSyncHold = false
      const currentNow = this.now()
      if (firedForSyncHold && this.inSyncOutput && !this.syncHoldTimedOut) {
        if (currentNow < this.syncStartedAt + this.syncMaxHoldMs) {
          this.tightenOrScheduleTimer(currentNow)
          return
        }
        this.handleSyncHoldExpired(currentNow)
        return
      }
      this.flush('cadence', this.inSyncOutput)
    }, delayMs)
  }

  private handleSyncHoldExpired(now: number): void {
    const heldMs = Math.max(0, now - this.syncStartedAt)
    const bufferedBytes = this.totalBytes
    this.syncHoldTimedOut = true
    this.onSyncTimeout?.({
      terminalId: this.terminalId,
      reason: 'hold-ceiling',
      heldMs,
      bufferedBytes
    })
    this.flush('sync-timeout', true)
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
    this.timerDeadline = 0
    this.timerForSyncHold = false
  }

  private getEffectiveHiddenMaxBytes(): number {
    return this.altScreen ? this.altScreenHiddenMaxBytes : this.hiddenMaxBytes
  }

  private reconcileTailSyncState(): void {
    if (this.chunks.length === 0) {
      this.inSyncOutput = false
      this.syncCarry = ''
      this.syncHoldTimedOut = false
      return
    }

    if (this.chunks.length === 1) {
      const scan = scanSynchronizedOutputMode(false, '', this.chunks[0])
      this.inSyncOutput = scan.inSync
      this.syncCarry = scan.carry
      if (!this.inSyncOutput) this.syncHoldTimedOut = false
      return
    }

    // Multiple chunks: the tail chunk itself was untouched by head trimming, so
    // `syncCarry` remains accurate. Walk backwards to locate the most recent
    // DEC Mode 2026 / RIS / DECSTR sequence to ensure `inSyncOutput` is not stale.
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const current = this.chunks[i]
      const prev = i > 0 ? this.chunks[i - 1] : ''
      const overlap = prev.length > 0 ? prev.slice(-MAX_SYNC_CARRY_CHARS) : ''
      const sample = overlap.length > 0 ? overlap + current : current
      if (!sample.includes('\x1b')) continue
      const scan = scanSynchronizedOutputMode(false, '', sample)
      if (scan.sawSyncStart || scan.sawSyncEnd) {
        this.inSyncOutput = scan.inSync
        if (!this.inSyncOutput) this.syncHoldTimedOut = false
        return
      }
      // Also check for RIS / DECSTR when `inSync` started false in `scan`:
      if (sample.includes('\x1bc') || sample.includes('\x1b[!p')) {
        this.inSyncOutput = false
        this.syncHoldTimedOut = false
        return
      }
    }

    this.inSyncOutput = false
    this.syncHoldTimedOut = false
  }

  private trimToMaxBytes(
    maxBytes: number,
    reason: 'cap' | 'global-cap' | 'mode-change' | 'hide' = 'cap'
  ): void {
    if (this.totalBytes <= maxBytes || this.chunks.length === 0) return

    const result = trimHiddenChunksSafely(this.chunks, this.totalBytes, maxBytes, {
      altScreen: this.altScreen,
      compactThresholdBytes: this.altScreenCompactThresholdBytes
    })

    if (result.cutKind === 'none') return

    this.chunks = result.chunks
    this.totalBytes = result.totalBytes

    if (result.lossyDropped) {
      this.trimmedWhileHidden = true
      this.droppedBytesWhileHidden += result.droppedBytes
    }

    if (this.altScreen) {
      this.nextProactiveCompactAtBytes = Math.max(
        this.altScreenCompactThresholdBytes,
        this.totalBytes + this.altScreenCompactThresholdBytes
      )
    }

    this.reconcileTailSyncState()

    this.onHiddenTrim?.({
      terminalId: this.terminalId,
      droppedBytes: result.droppedBytes,
      compactedBytes: result.compactedBytes,
      retainedBytes: this.totalBytes,
      capBytes: maxBytes,
      altScreen: this.altScreen,
      compacted: result.compactedBytes > 0,
      lossyDropped: result.lossyDropped,
      cutKind: result.cutKind,
      reason
    })
  }
}
