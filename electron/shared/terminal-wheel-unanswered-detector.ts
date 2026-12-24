/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure wheel-unanswered detector (Root-Cause Diagnostic build).
 *
 * Detects the exact user-observable symptom of the Windows lock/unlock `agy`
 * scroll-loss incident:
 *   When a burst of >= 3 mouse wheel reports arrives within 1 s and gets NO
 *   PTY output within 1500 ms of the last report in the burst, emit
 *   `main:terminal.wheel-unanswered` with rich context (`wheelCount`,
 *   `msSinceLastOutput`, last 8 resizes, latest inputModeState, latest
 *   focusState) and trigger a Windows `CONIN$` console-mode probe.
 *
 * Rate-limited to at most once per 30 s per terminal. Also tracks answered
 * wheel bursts and flushes an aggregated 60 s summary (`wheel-answered-summary`)
 * for baseline comparison.
 */

export const WHEEL_BURST_MIN_COUNT = 3
export const WHEEL_BURST_WINDOW_MS = 1000
export const WHEEL_RESPONSE_TIMEOUT_MS = 1500
export const WHEEL_UNANSWERED_COOLDOWN_MS = 30_000
export const WHEEL_ANSWERED_SUMMARY_INTERVAL_MS = 60_000
export const WHEEL_RECENT_RESIZES_MAX = 8
/**
 * Minimum single-chunk PTY output size (bytes) considered a genuine TUI scroll
 * response. Small background status ticks (e.g. 83–84 B 1 Hz spinner/clock
 * repaints) fall below this floor and must not mask an unanswered wheel burst.
 */
export const WHEEL_ANSWER_MIN_OUTPUT_BYTES = 256

export interface RecentResizeRecord {
  cols: number
  rows: number
  t: number
}

export interface TerminalFocusDiagState {
  focused: boolean | null
  lastEvent: 'in' | 'out' | 'window-focus' | 'window-blur' | null
  t: number | null
}

export interface WheelUnansweredEvent {
  terminalId: string
  wheelCount: number
  msSinceLastOutput: number | null
  lastResizes: RecentResizeRecord[]
  inputModeState: Record<string, unknown> | null
  focusState: TerminalFocusDiagState
}

export interface WheelAnsweredSummaryEvent {
  intervalMs: number
  totalAnswered: number
  countsByTerminal: Record<string, number>
}

export interface WheelUnansweredDetectorOptions {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  burstMinCount?: number
  burstWindowMs?: number
  responseTimeoutMs?: number
  unansweredCooldownMs?: number
  answeredSummaryIntervalMs?: number
  maxRecentResizes?: number
  answerMinOutputBytes?: number
  onWheelUnanswered?: (event: WheelUnansweredEvent) => void
  onWheelAnsweredSummary?: (event: WheelAnsweredSummaryEvent) => void
}

interface PendingUnansweredBurst {
  wheelCount: number
  firstWheelAt: number
  lastWheelAt: number
  timer: unknown
}

interface TerminalWheelState {
  /** Timestamps of wheel writes that have NOT yet been followed by PTY output. */
  unansweredWheelTimes: number[]
  /** Timestamps of all wheel writes in the active gesture window (for answered bursts). */
  gestureWheelTimes: number[]
  /** True if PTY output arrived after `gestureWheelTimes[0]` (proves fast-echo response). */
  gestureSawOutput: boolean
  pendingBurst: PendingUnansweredBurst | null
  lastOutputAt: number | null
  lastUnansweredAt: number | null
  totalUnanswered: number
  totalAnswered: number
  pendingSummaryAnswered: number
  lastResizes: RecentResizeRecord[]
  inputModeState: Record<string, unknown> | null
  focusState: TerminalFocusDiagState
}

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms)
  if (handle && typeof (handle as { unref?: () => void }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
  return handle
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export class TerminalWheelUnansweredDetector {
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly burstMinCount: number
  private readonly burstWindowMs: number
  private readonly responseTimeoutMs: number
  private readonly unansweredCooldownMs: number
  private readonly answeredSummaryIntervalMs: number
  private readonly maxRecentResizes: number
  private readonly answerMinOutputBytes: number
  private readonly onWheelUnanswered?: (event: WheelUnansweredEvent) => void
  private readonly onWheelAnsweredSummary?: (event: WheelAnsweredSummaryEvent) => void

  private readonly terminals = new Map<string, TerminalWheelState>()
  private summaryTimer: unknown = null
  private disposed = false

  constructor(options: WheelUnansweredDetectorOptions = {}) {
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? defaultSetTimer
    this.clearTimer = options.clearTimer ?? defaultClearTimer
    this.burstMinCount = options.burstMinCount ?? WHEEL_BURST_MIN_COUNT
    this.burstWindowMs = options.burstWindowMs ?? WHEEL_BURST_WINDOW_MS
    this.responseTimeoutMs = options.responseTimeoutMs ?? WHEEL_RESPONSE_TIMEOUT_MS
    this.unansweredCooldownMs = options.unansweredCooldownMs ?? WHEEL_UNANSWERED_COOLDOWN_MS
    this.answeredSummaryIntervalMs = options.answeredSummaryIntervalMs ?? WHEEL_ANSWERED_SUMMARY_INTERVAL_MS
    this.maxRecentResizes = options.maxRecentResizes ?? WHEEL_RECENT_RESIZES_MAX
    const minBytes = options.answerMinOutputBytes ?? WHEEL_ANSWER_MIN_OUTPUT_BYTES
    this.answerMinOutputBytes = Number.isFinite(minBytes) && minBytes > 0 ? Math.floor(minBytes) : 1
    this.onWheelUnanswered = options.onWheelUnanswered
    this.onWheelAnsweredSummary = options.onWheelAnsweredSummary
  }

  private getOrCreate(terminalId: string): TerminalWheelState {
    let state = this.terminals.get(terminalId)
    if (!state) {
      state = {
        unansweredWheelTimes: [],
        gestureWheelTimes: [],
        gestureSawOutput: false,
        pendingBurst: null,
        lastOutputAt: null,
        lastUnansweredAt: null,
        totalUnanswered: 0,
        totalAnswered: 0,
        pendingSummaryAnswered: 0,
        lastResizes: [],
        inputModeState: null,
        focusState: { focused: null, lastEvent: null, t: null }
      }
      this.terminals.set(terminalId, state)
    }
    return state
  }

  private pruneWindow(timestamps: number[], cutoff: number): void {
    let keepFrom = 0
    while (keepFrom < timestamps.length && timestamps[keepFrom] < cutoff) {
      keepFrom += 1
    }
    if (keepFrom > 0) {
      timestamps.splice(0, keepFrom)
    }
  }

  private ensureSummaryTimer(): void {
    if (this.disposed || this.summaryTimer !== null || this.answeredSummaryIntervalMs <= 0) return
    this.summaryTimer = this.setTimer(() => {
      this.summaryTimer = null
      this.flushAnsweredSummary()
    }, this.answeredSummaryIntervalMs)
  }

  private recordAnsweredBurst(state: TerminalWheelState): void {
    state.totalAnswered += 1
    state.pendingSummaryAnswered += 1
    state.gestureWheelTimes.length = 0
    state.gestureSawOutput = false
    this.ensureSummaryTimer()
  }

  recordWheelWrite(terminalId: string, count = 1, now = this.now()): void {
    if (this.disposed || count <= 0) return
    const state = this.getOrCreate(terminalId)
    const cutoff = now - this.burstWindowMs

    this.pruneWindow(state.gestureWheelTimes, cutoff)
    if (state.gestureWheelTimes.length === 0) {
      state.gestureSawOutput = false
    }
    for (let i = 0; i < count; i++) {
      state.gestureWheelTimes.push(now)
    }

    // If earlier wheel ticks in this <=1s gesture already produced PTY output,
    // reaching >= burstMinCount immediately confirms an answered burst without
    // arming a false unanswered timeout.
    if (state.gestureSawOutput && state.gestureWheelTimes.length >= this.burstMinCount) {
      this.cancelPendingBurst(state)
      state.unansweredWheelTimes.length = 0
      this.recordAnsweredBurst(state)
      return
    }

    this.pruneWindow(state.unansweredWheelTimes, cutoff)
    for (let i = 0; i < count; i++) {
      state.unansweredWheelTimes.push(now)
    }

    if (state.pendingBurst) {
      this.clearTimer(state.pendingBurst.timer)
      state.pendingBurst.wheelCount += count
      state.pendingBurst.lastWheelAt = now
      state.pendingBurst.timer = this.setTimer(() => {
        this.handleBurstTimeout(terminalId)
      }, this.responseTimeoutMs)
      return
    }

    if (state.unansweredWheelTimes.length >= this.burstMinCount) {
      const wheelCount = state.unansweredWheelTimes.length
      const firstWheelAt = state.unansweredWheelTimes[0]
      state.pendingBurst = {
        wheelCount,
        firstWheelAt,
        lastWheelAt: now,
        timer: this.setTimer(() => {
          this.handleBurstTimeout(terminalId)
        }, this.responseTimeoutMs)
      }
    }
  }

  recordOutput(terminalId: string, bytes: number, now = this.now()): void {
    if (this.disposed || bytes <= 0 || bytes < this.answerMinOutputBytes) return
    const state = this.getOrCreate(terminalId)
    state.lastOutputAt = now

    if (state.pendingBurst) {
      this.cancelPendingBurst(state)
      state.unansweredWheelTimes.length = 0
      this.recordAnsweredBurst(state)
      return
    }

    // Any PTY output arriving after 1..2 unanswered wheel ticks answers them so
    // an isolated later clamp tick cannot pair with them into a false burst.
    if (state.unansweredWheelTimes.length > 0) {
      state.unansweredWheelTimes.length = 0
    }
    if (state.gestureWheelTimes.length > 0) {
      this.pruneWindow(state.gestureWheelTimes, now - this.burstWindowMs)
      if (state.gestureWheelTimes.length > 0) {
        state.gestureSawOutput = true
        if (state.gestureWheelTimes.length >= this.burstMinCount) {
          this.recordAnsweredBurst(state)
        }
      }
    }
  }

  recordResize(terminalId: string, cols: number, rows: number, now = this.now()): void {
    if (this.disposed) return
    const state = this.getOrCreate(terminalId)
    state.lastResizes.push({ cols, rows, t: now })
    if (state.lastResizes.length > this.maxRecentResizes) {
      state.lastResizes.splice(0, state.lastResizes.length - this.maxRecentResizes)
    }
  }

  setInputModeState(terminalId: string, inputModeState: Record<string, unknown> | null): void {
    if (this.disposed) return
    const state = this.getOrCreate(terminalId)
    state.inputModeState = inputModeState
  }

  setFocusState(
    terminalId: string,
    focused: boolean,
    lastEvent: TerminalFocusDiagState['lastEvent'],
    now = this.now()
  ): void {
    if (this.disposed) return
    const state = this.getOrCreate(terminalId)
    state.focusState = { focused, lastEvent, t: now }
  }

  setWindowFocusForAll(focused: boolean, now = this.now()): void {
    if (this.disposed) return
    const lastEvent = focused ? 'window-focus' : 'window-blur'
    for (const state of this.terminals.values()) {
      state.focusState = { focused, lastEvent, t: now }
    }
  }

  private cancelPendingBurst(state: TerminalWheelState): void {
    if (!state.pendingBurst) return
    this.clearTimer(state.pendingBurst.timer)
    state.pendingBurst = null
  }

  private handleBurstTimeout(terminalId: string): void {
    if (this.disposed) return
    const state = this.terminals.get(terminalId)
    if (!state || !state.pendingBurst) return

    const burst = state.pendingBurst
    state.pendingBurst = null
    state.unansweredWheelTimes.length = 0
    state.gestureWheelTimes.length = 0
    state.gestureSawOutput = false

    const now = this.now()
    // Defensive check in case output arrived right before timer fired.
    if (state.lastOutputAt !== null && state.lastOutputAt >= burst.firstWheelAt) {
      this.recordAnsweredBurst(state)
      return
    }

    // Per-terminal 30 s rate limit.
    if (
      state.lastUnansweredAt !== null &&
      now - state.lastUnansweredAt < this.unansweredCooldownMs
    ) {
      return
    }

    state.lastUnansweredAt = now
    state.totalUnanswered += 1

    const msSinceLastOutput = state.lastOutputAt === null
      ? null
      : Math.max(0, now - state.lastOutputAt)

    this.onWheelUnanswered?.({
      terminalId,
      wheelCount: burst.wheelCount,
      msSinceLastOutput,
      lastResizes: state.lastResizes.map((r) => ({ ...r })),
      inputModeState: state.inputModeState ? { ...state.inputModeState } : null,
      focusState: { ...state.focusState }
    })
  }

  flushAnsweredSummary(): void {
    if (this.disposed) return
    const countsByTerminal: Record<string, number> = {}
    let totalAnswered = 0
    for (const [terminalId, state] of this.terminals) {
      if (state.pendingSummaryAnswered > 0) {
        countsByTerminal[terminalId] = state.pendingSummaryAnswered
        totalAnswered += state.pendingSummaryAnswered
        state.pendingSummaryAnswered = 0
      }
    }
    if (totalAnswered > 0) {
      this.onWheelAnsweredSummary?.({
        intervalMs: this.answeredSummaryIntervalMs,
        totalAnswered,
        countsByTerminal
      })
    }
  }

  /**
   * Reset transient burst/cooldown state for one terminal (used by autotest
   * multi-trial verification without weakening production's 30 s rate limit).
   * Preserves cumulative totals so monotonic increments stay observable.
   */
  resetTerminalBurstCooldown(terminalId: string): void {
    const state = this.terminals.get(terminalId)
    if (!state) return
    this.cancelPendingBurst(state)
    state.unansweredWheelTimes.length = 0
    state.gestureWheelTimes.length = 0
    state.gestureSawOutput = false
    state.lastUnansweredAt = null
  }

  getCountsSnapshot(): {
    wheelUnansweredCountByTerminal: Record<string, number>
    wheelAnsweredCountByTerminal: Record<string, number>
  } {
    const wheelUnansweredCountByTerminal: Record<string, number> = {}
    const wheelAnsweredCountByTerminal: Record<string, number> = {}
    for (const [terminalId, state] of this.terminals) {
      wheelUnansweredCountByTerminal[terminalId] = state.totalUnanswered
      wheelAnsweredCountByTerminal[terminalId] = state.totalAnswered
    }
    return { wheelUnansweredCountByTerminal, wheelAnsweredCountByTerminal }
  }

  disposeTerminal(terminalId: string): void {
    const state = this.terminals.get(terminalId)
    if (!state) return
    this.cancelPendingBurst(state)
    this.terminals.delete(terminalId)
  }

  dispose(): void {
    this.disposed = true
    if (this.summaryTimer !== null) {
      this.clearTimer(this.summaryTimer)
      this.summaryTimer = null
    }
    for (const state of this.terminals.values()) {
      this.cancelPendingBurst(state)
    }
    this.terminals.clear()
  }
}
