/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { Terminal as XTerm, type IDisposable, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import { installOscCwdAddon } from '../components/Terminal/oscCwdAddon'
import { getTheme, ThemeName } from '../themes/terminal-themes'
import type { TerminalStyleConfig } from '../types/settings.d.ts'
import type { ResolvedTheme } from '../types/theme'
import type { TerminalBufferOptions, TerminalBufferResult } from '../types/electron.d.ts'
import { requestOpenExternalHttpLink } from '../utils/externalLink'
import { perfMonitor } from '../utils/perf-monitor'
import { perfTraceTask, perfTraceDiagnostic } from '../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../utils/perf-trace-names'
import { inputPriorityLane } from './input-priority-lane'
import {
  TerminalOutputScheduler,
  classifyAutomatedTerminalProtocolReply,
  containsTerminalEscapeSequence,
  findSafeTerminalChunkSplitIndex,
  type TerminalProtocolReplyKind
} from './terminal-output-scheduler'
import {
  TerminalRendererLifecycle,
  createTerminalRendererPolicy,
  setGlobalWebglSuppression,
  type TerminalRendererLifecycleReason,
  type TerminalRendererLifecycleResult,
  type TerminalRendererMode,
  type TerminalRendererPolicy,
  type TerminalRendererSurfaceEvent
} from './terminal-renderer-lifecycle'
import {
  coalesceSurfaceRestoreReason,
  shouldForceGeometryOnSurfaceRestore,
  shouldSchedulePostFrameSurfaceRestore,
  shouldStickToDomAfterGpuCrash
} from './terminal-renderer-surface-policy'
import { performanceTrace } from '../utils/performance-trace'
import { TerminalInputAdapter } from './terminal-input-adapter'
import { getRemainingVisibilityRestoreSettleMs, shouldSkipSubCellFit } from './terminal-resize-scheduler'
import { shouldRecordWheelToArrows } from './terminal-wheel-diagnostic'
import { shouldSuppressUnfocusedAnyEventHover } from './terminal-mouse-hover-gate'
import { shouldExposeRendererDebugGlobal } from '../../electron/shared/release-debug-gates'
import {
  applyTerminalStandards,
  buildSessionReuseModeResetSequence,
  createSyncBoundaryState,
  hasNonDefaultScrollRegionOrOriginMode,
  takePendingDataChunkPreservingSyncBoundary,
  type SyncBoundaryState
} from './terminal-standards'
import { trimHiddenChunksSafely } from '../../electron/shared/terminal-hidden-trim.ts'

export type { TerminalRendererSurfaceEvent } from './terminal-renderer-lifecycle'

export type TerminalSessionStatus = 'idle' | 'initializing' | 'ready' | 'error' | 'disposed'

export interface TerminalSessionOptions {
  theme: ThemeName | ITheme
  themeId?: string
  minimumContrastRatio?: 1 | 4.5
  fontSize: number
  fontFamily: string
  terminalStyle?: TerminalStyleConfig | null
  macOptionIsMeta?: boolean
}

export interface TerminalFocusSessionDebugSnapshot {
  exists: boolean
  open: boolean | null
  status: TerminalSessionStatus | null
  visible: boolean | null
  hasContainer: boolean
  containerConnected: boolean
  containerWidth: number | null
  containerHeight: number | null
  containerDisplay: string | null
  hasTextarea: boolean
  textareaConnected: boolean
  textareaDisabled: boolean | null
  textareaTabIndex: number | null
  textareaDisplay: string | null
  terminalElementConnected: boolean
  activeElementMatchesTextarea: boolean
}

type TerminalBufferType = 'normal' | 'alternate'
// Viewport restore is only needed when the terminal's geometry/mount changes.
// Output is handled by xterm's native isUserScrolling — we don't intercept it.
type TerminalViewportRestoreReason = 'fit' | 'attach'

interface TerminalViewportRestoreState {
  followBottom: boolean
  viewportY: number
  bufferType: TerminalBufferType
  reason: TerminalViewportRestoreReason
  capturedAt: number
}

export interface TerminalViewportDebugState {
  terminalId: string
  bufferType: TerminalBufferType
  baseY: number
  viewportY: number
  rows: number
  cols: number
  isNearBottom: boolean
  userWantsBottom: boolean
  pendingRestore: TerminalViewportRestoreState | null
}

export interface TerminalSessionDebugState {
  terminalId: string
  status: TerminalSessionStatus
  open: boolean
  visible: boolean
  outputVisible: boolean
  webglActive: boolean
  rendererMode: TerminalRendererMode
  rendererWebglAvailable: boolean
  rendererWebglFailureCount: number
  rendererWebglDisabledUntil: number | null
  rendererContextLost: boolean
  rendererHasContextListeners: boolean
  rendererLastLifecycleReason: TerminalRendererLifecycleReason | null
  rendererLastSurfaceEvent: TerminalRendererSurfaceEvent | null
  pendingDataChunks: number
  pendingDataBytes: number
  wheelToArrowsCount: number
  unfocusedHoverSuppressedCount: number
}

interface TerminalSession {
  id: string
  terminal: XTerm
  inputAdapter: TerminalInputAdapter
  fitAddon: FitAddon
  searchAddon: SearchAddon
  status: TerminalSessionStatus
  readyPromise: Promise<void> | null
  open: boolean
  container: HTMLDivElement | null
  lastCols: number
  lastRows: number
  lastFitWidth: number
  lastFitHeight: number
  renderer: TerminalRendererLifecycle
  lastOptions: TerminalSessionOptions | null
  pendingViewportRestore: TerminalViewportRestoreState | null
  pendingRestoreAnimationFrame: number | null
  pendingGeometryRefreshAnimationFrame: number | null
  // Visibility-based rendering optimization
  visible: boolean
  outputVisible: boolean
  pendingData: string[]
  pendingDataBytes: number
  yieldAfterChunk: boolean
  syncBoundaryState: SyncBoundaryState
  standardsDisposables: IDisposable[]
  interactiveBoostUntil: number
  wheelToArrowsCount: number
  unfocusedHoverSuppressedCount: number
  unfocusedHoverGateCleanup: (() => void) | null
}

// Maximum bytes to buffer per hidden terminal before discarding old data.
// 512 KB is enough to hold several screens of normal-buffer output while
// preventing unbounded memory growth; alternate-screen TUIs align with main's
// 4 MB cap so in-flight bursts during tab hide/show are not clipped at 512 KB.
const PENDING_DATA_MAX_BYTES = 512 * 1024
const ALT_SCREEN_PENDING_DATA_MAX_BYTES = 4 * 1024 * 1024
const VISIBLE_PENDING_DATA_MAX_BYTES = 8 * 1024 * 1024

// Single-stage rAF coalescing (0 ms extra timer): main-process TerminalDataBuffer
// already micro-batches focused (8 ms) and unfocused visible (16 ms) output plus
// DEC Mode 2026 frames, so the renderer coalesces any IPC bursts within the
// current animation frame without adding a second 20 ms timer stage.
const VISIBLE_WRITE_THROTTLE_MS = 0
// Spacing between hidden-tab WebGL disposals (see queueStaggeredDeactivation).
// Back-to-back context destruction is the ANGLE-Metal GPU-crash trigger
// window; ~2 frames of separation breaks the burst without keeping hidden
// tabs on the GPU for a perceptible time.
const STAGGERED_DEACTIVATE_INTERVAL_MS = 32
const INTERACTIVE_BOOST_WINDOW_MS = 250

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const AUTOFOLLOW_THRESHOLD_LINES = 2

function resolveTerminalFontFamily(options: TerminalSessionOptions): string {
  const styleFontFamily = options.terminalStyle?.fontFamily
  return styleFontFamily && styleFontFamily.trim() ? styleFontFamily : options.fontFamily
}

function resolveTerminalFontSize(options: TerminalSessionOptions): number {
  const styleFontSize = options.terminalStyle?.fontSize
  return typeof styleFontSize === 'number' && Number.isFinite(styleFontSize) && styleFontSize > 0
    ? styleFontSize
    : options.fontSize
}

function handleTerminalLinkClick(_event: MouseEvent, uri: string) {
  void requestOpenExternalHttpLink(uri).then((result) => {
    if (!result.success && result.error && !result.canceled && !result.blocked) {
      console.warn('[TerminalSessionManager] Failed to open external link:', result.error)
    }
  })
}

export function resolveTerminalMinimumContrastRatio(theme: Pick<ResolvedTheme, 'kind' | 'isClassic'>): 1 | 4.5 {
  return theme.kind === 'light' && !theme.isClassic ? 4.5 : 1
}

export function buildTheme(options: TerminalSessionOptions): ITheme {
  const baseTheme = typeof options.theme === 'string' ? getTheme(options.theme) : options.theme
  return { ...baseTheme }
}

export function terminalThemesEqual(left: ITheme | undefined, right: ITheme): boolean {
  if (left === right) return true
  if (!left) return false
  const keys = Object.keys(right) as Array<keyof ITheme>
  if (Object.keys(left).length !== keys.length) return false
  return keys.every(key => {
    const a = left[key]
    const b = right[key]
    return Array.isArray(a) && Array.isArray(b)
      ? a.length === b.length && a.every((color, index) => color === b[index])
      : a === b
  })
}

export class TerminalSessionManager {
  private sessions: Map<string, TerminalSession> = new Map()
  private readonly rendererPolicy: TerminalRendererPolicy = createTerminalRendererPolicy(window.electronAPI.platform)
  private outputVisibilityState: Map<string, boolean> = new Map()
  private bufferRequestUnsubscribe: (() => void) | null = null
  // Centralized IPC listeners: single global listener dispatches by terminal ID via Map lookup
  private globalDataUnsubscribe: (() => void) | null = null
  private globalExitUnsubscribe: (() => void) | null = null
  private readonly outputScheduler = new TerminalOutputScheduler({
    batchIntervalMs: VISIBLE_WRITE_THROTTLE_MS
  })
  private activeInteractiveTerminalId: string | null = null
  private surfaceRestoreTimeoutId: number | null = null
  private pendingSurfaceRestoreReason: TerminalRendererSurfaceEvent | null = null
  private pendingSurfaceRestoreCoalescedWindowFocus = false
  private surfaceRestoreAnimationFrameId: number | null = null
  private visibilityRestoredAtMs = 0
  private visibilitySettleFlushTimerId: number | null = null
  // Hidden-tab WebGL disposals pending the staggered pump (see
  // queueStaggeredDeactivation). Set preserves insertion order and gives
  // O(1) cancellation when a terminal turns visible again while queued.
  private staggeredDeactivateQueue = new Set<string>()
  private staggeredDeactivateTimerId: number | null = null
  private rendererRecoveryCount = 0
  // Autotest-only: cache the WEBGL_lose_context extension for each terminal
  // so the repro can call `restoreContext()` on the same instance that was
  // used to call `loseContext()`. Re-calling `gl.getExtension()` after the
  // context is lost can return null in Chromium, which would otherwise
  // strand the test in the lost state forever.
  private reproLoseContextExts: Map<string, { restoreContext?: () => void }> = new Map()
  // Per-terminal aggregation state for the
  // wheel-to-arrows and pending-data-trimmed diagnostic events. Both emit at
  // most ~1-2 events/s per terminal; the hot paths only touch integer fields.
  private wheelToArrowsAgg: Map<string, { up: number; down: number; timerId: number | null }> = new Map()
  private trimAgg: Map<string, { pendingDroppedBytes: number; lastEmitMs: number }> = new Map()
  private protocolReplyAgg: Map<string, { count: number; lastKind: TerminalProtocolReplyKind; lastEmitMs: number }> = new Map()
  private chunkBoundaryAgg: Map<string, { adjustedCount: number; backoffBytes: number; lastReason: 'surrogate' | 'escape'; lastEmitMs: number }> = new Map()
  private unfocusedHoverAgg: Map<string, { count: number; lastEmitMs: number }> = new Map()
  private rcdResizeRafId: number | null = null

  constructor() {
    this.registerBufferRequestListener()
    this.registerGlobalDataListener()
    this.registerGlobalExitListener()
    // BUG-0001: 60 s heartbeat of the focused terminal's buffer extent so a
    // production bundle can answer "how many scrollback lines existed, and
    // which buffer was active" without a repro. Background-throttled timers
    // only make this less frequent, never hot.
    window.setInterval(() => {
      const focusedId = this.getFocusedTerminalId()
      if (!focusedId) return
      const session = this.sessions.get(focusedId)
      if (session) this.emitScrollbackExtent(session, 'focused-heartbeat')
    }, 60_000)

    // Root-cause diagnostic (RCD) build only: rAF-coalesced window resize
    // metrics breadcrumb so display/DPI transitions correlate directly with
    // terminal refits and Windows lock/unlock cycles. Strictly no-op on normal
    // builds.
    if (window.electronAPI?.debug?.rootCauseDiag?.enabled && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        if (this.rcdResizeRafId !== null) return
        const emitMetrics = () => {
          this.rcdResizeRafId = null
          perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_WINDOW_RESIZE_METRICS, {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio
          })
        }
        if (typeof window.requestAnimationFrame === 'function') {
          this.rcdResizeRafId = window.requestAnimationFrame(emitMetrics)
        } else {
          emitMetrics()
        }
      })
    }
  }

  /**
   * Diagnostic snapshot of the xterm buffer extent (BUG-0001). `baseY` IS
   * the scrollback line count; `bufferType === 'alternate'` means nothing
   * the running TUI prints can ever reach the scrollback.
   */
  private emitScrollbackExtent(session: TerminalSession, reason: string): void {
    if (!session.open || session.status === 'disposed') return
    try {
      const buffer = session.terminal.buffer.active
      const payload: Record<string, unknown> = {
        terminalId: session.id,
        reason,
        bufferType: buffer.type,
        baseY: buffer.baseY,
        viewportY: buffer.viewportY,
        rows: session.terminal.rows,
        cols: session.terminal.cols
      }
      if (window.electronAPI?.debug?.rootCauseDiag?.enabled) {
        const rawModes = session.terminal.modes as (typeof session.terminal.modes & { sendFocusMode?: boolean }) | undefined
        payload.modes = {
          mouseTrackingMode: rawModes?.mouseTrackingMode ?? null,
          applicationCursorKeysMode: rawModes?.applicationCursorKeysMode ?? null,
          bracketedPasteMode: rawModes?.bracketedPasteMode ?? null,
          sendFocusMode: typeof rawModes?.sendFocusMode === 'boolean' ? rawModes.sendFocusMode : null
        }
        payload.visibilityState = typeof document !== 'undefined' ? document.visibilityState : null
        payload.documentHasFocus = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
          ? document.hasFocus()
          : null
        payload.devicePixelRatio = typeof window.devicePixelRatio === 'number' ? window.devicePixelRatio : null
        payload.textareaFocused = this.isFocused(session.id)
      }
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_SCROLLBACK_EXTENT, payload)
    } catch {
      // xterm mid-teardown; a missing snapshot is not worth a crash.
    }
  }

  private noteWheelToArrows(id: string, isUp: boolean): void {
    const session = this.sessions.get(id)
    if (session) session.wheelToArrowsCount += 1
    let agg = this.wheelToArrowsAgg.get(id)
    if (!agg) {
      agg = { up: 0, down: 0, timerId: null }
      this.wheelToArrowsAgg.set(id, agg)
    }
    if (isUp) agg.up += 1
    else agg.down += 1
    if (agg.timerId !== null) return
    agg.timerId = window.setTimeout(() => {
      agg.timerId = null
      const { up, down } = agg
      agg.up = 0
      agg.down = 0
      if (up === 0 && down === 0) return
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_WHEEL_TO_ARROWS, {
        terminalId: id,
        up,
        down
      })
    }, 500)
  }

  /**
   * Aggregated "the renderer really discarded buffered PTY bytes" breadcrumb
   * (BUG-0001). Emits immediately on the first drop, then at most once per
   * second while the pressure continues; a sub-second trailing remainder is
   * deliberately left unsent to keep the path allocation-free.
   */
  private noteTrimmedPendingData(session: TerminalSession, droppedBytes: number, capBytes: number): void {
    let agg = this.trimAgg.get(session.id)
    if (!agg) {
      agg = { pendingDroppedBytes: 0, lastEmitMs: 0 }
      this.trimAgg.set(session.id, agg)
    }
    agg.pendingDroppedBytes += droppedBytes
    const now = performance.now()
    if (now - agg.lastEmitMs < 1000) return
    const emitted = agg.pendingDroppedBytes
    agg.pendingDroppedBytes = 0
    agg.lastEmitMs = now
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_PENDING_DATA_TRIMMED, {
      terminalId: session.id,
      droppedBytes: emitted,
      capBytes,
      outputActive: this.isOutputActive(session)
    })
  }

  private noteFilteredProtocolReply(terminalId: string, kind: TerminalProtocolReplyKind): void {
    let agg = this.protocolReplyAgg.get(terminalId)
    if (!agg) {
      agg = { count: 0, lastKind: kind, lastEmitMs: -1000 }
      this.protocolReplyAgg.set(terminalId, agg)
    }
    agg.count += 1
    agg.lastKind = kind
    const now = performance.now()
    if (now - agg.lastEmitMs < 1000) return
    const emittedCount = agg.count
    agg.count = 0
    agg.lastEmitMs = now
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_PROTOCOL_REPLY_FILTERED, {
      terminalId,
      count: emittedCount,
      lastKind: kind
    })
  }

  private noteChunkBoundaryGuarded(
    terminalId: string,
    backoffBytes: number,
    reason: 'surrogate' | 'escape'
  ): void {
    let agg = this.chunkBoundaryAgg.get(terminalId)
    if (!agg) {
      agg = { adjustedCount: 0, backoffBytes: 0, lastReason: reason, lastEmitMs: -1000 }
      this.chunkBoundaryAgg.set(terminalId, agg)
    }
    agg.adjustedCount += 1
    agg.backoffBytes += backoffBytes
    agg.lastReason = reason
    const now = performance.now()
    if (now - agg.lastEmitMs < 1000) return
    const adjustedCount = agg.adjustedCount
    const totalBackoff = agg.backoffBytes
    agg.adjustedCount = 0
    agg.backoffBytes = 0
    agg.lastEmitMs = now
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_CHUNK_BOUNDARY_GUARDED, {
      terminalId,
      adjustedCount,
      backoffBytes: totalBackoff,
      lastReason: reason
    })
  }

  private noteUnfocusedHoverSuppressed(terminalId: string): void {
    const session = this.sessions.get(terminalId)
    if (session) session.unfocusedHoverSuppressedCount += 1
    let agg = this.unfocusedHoverAgg.get(terminalId)
    if (!agg) {
      agg = { count: 0, lastEmitMs: -1000 }
      this.unfocusedHoverAgg.set(terminalId, agg)
    }
    agg.count += 1
    const now = performance.now()
    if (now - agg.lastEmitMs < 1000) return
    const suppressedCount = agg.count
    agg.count = 0
    agg.lastEmitMs = now
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_UNFOCUSED_HOVER_SUPPRESSED, {
      terminalId,
      suppressedCount
    })
  }

  private installUnfocusedHoverGate(session: TerminalSession): void {
    const element = session.terminal.element
    if (!element || session.unfocusedHoverGateCleanup) return
    const onMouseMoveCapture = (event: MouseEvent) => {
      if (
        shouldSuppressUnfocusedAnyEventHover({
          eventType: event.type,
          buttons: event.buttons,
          mouseTrackingMode: session.terminal.modes?.mouseTrackingMode,
          isFocused: this.isFocused(session.id)
        })
      ) {
        event.stopPropagation()
        this.noteUnfocusedHoverSuppressed(session.id)
      }
    }
    element.addEventListener('mousemove', onMouseMoveCapture, true)
    session.unfocusedHoverGateCleanup = () => {
      element.removeEventListener('mousemove', onMouseMoveCapture, true)
    }
  }

  private syncTerminalSurfaceBackground(session: TerminalSession, background: string | undefined): void {
    const element = session.terminal.element as HTMLElement | undefined
    if (!element) return
    const resolvedBg = background || ''
    element.style.backgroundColor = resolvedBg
    const viewport = element.querySelector?.('.xterm-viewport') as HTMLElement | null
    if (viewport) {
      viewport.style.backgroundColor = resolvedBg
    }
  }

  /**
   * Single global listener for terminal:data IPC.
   * Dispatches to the correct session via Map.get() — O(1) per message
   * instead of O(N) when each session had its own listener filtering by ID.
   */
  // Pure echo threshold for the fast path — matches main-process
  // TerminalDataBuffer.FAST_PATH_THRESHOLD (64 B, no escape sequence).
  private static readonly INTERACTIVE_FAST_PATH_BYTES = 64

  private registerGlobalDataListener(): void {
    this.globalDataUnsubscribe = window.electronAPI.terminal.onData((termId, data) => {
      const session = this.sessions.get(termId)
      if (!session) return

      perfMonitor.recordIpcData(data.length)
      perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_IPC_RECV, {
        bytes: data.length
      }, termId)
      const flowId = performanceTrace.getActiveTerminalFlow(termId)
      if (flowId) {
        performanceTrace.refreshTerminalFlow(termId)
        performanceTrace.recordFlowStep('terminal.render.receive', flowId, {
          terminalId: termId,
          visible: session.visible,
          bytes: data.length,
          pendingBytes: session.pendingDataBytes
        }, 'terminal')
      }
      performanceTrace.recordInstant('terminal.render.receive', {
        terminalId: termId,
        visible: session.visible,
        bytes: data.length,
        pendingBytes: session.pendingDataBytes,
        flowId: flowId ?? undefined
      }, 'terminal')

      const interactiveBoostActive = this.shouldUseInteractiveBoost(session)
      const outputActive = this.isOutputActive(session)

      // Fast path: only pure short character echoes (no ESC/CSI control
      // sequences, <= 64 B, empty pending queue, outside an open/partial
      // synchronized output block) write synchronously so typing stays
      // immediate while ANSI erase/redraw frames always coalesce cleanly.
      if (
        outputActive &&
        session.terminal &&
        session.pendingDataBytes === 0 &&
        !session.syncBoundaryState.inSync &&
        session.syncBoundaryState.carry.length === 0 &&
        data.length > 0 &&
        data.length <= TerminalSessionManager.INTERACTIVE_FAST_PATH_BYTES &&
        !containsTerminalEscapeSequence(data)
      ) {
        perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_FAST_PATH, {
          bytes: data.length,
          interactiveBoost: interactiveBoostActive
        }, termId)
        this.writeTerminalData(session, data)

        // Still record input latency for the perf monitor
        const ksTs = (session as any)._lastKeystrokeTs as number | undefined
        if (ksTs && data.length <= 16) {
          perfMonitor.recordInputLatency(performance.now() - ksTs)
          ;(session as any)._lastKeystrokeTs = undefined
        }
        return
      }

      // Slow path: buffer data for throttled flush.
      // Visible terminals are flushed on a throttled schedule (every 50ms);
      // hidden terminals keep buffering until they become visible.
      session.pendingData.push(data)
      session.pendingDataBytes += data.length

      if (!outputActive) {
        const hiddenCap = session.terminal.buffer?.active?.type === 'alternate'
          ? ALT_SCREEN_PENDING_DATA_MAX_BYTES
          : PENDING_DATA_MAX_BYTES
        this.trimPendingData(session, hiddenCap)
        perfMonitor.recordHiddenTermWrite(data.length)
        performanceTrace.recordCounter('terminal.render.hidden_buffer', {
          terminalId: termId,
          pendingBytes: session.pendingDataBytes,
          pendingChunks: session.pendingData.length
        }, 'terminal')
        return
      }

      this.trimPendingData(session, VISIBLE_PENDING_DATA_MAX_BYTES)

      this.outputScheduler.markDirty(termId, interactiveBoostActive)
      perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_SCHEDULER_ENQUEUE, {
        bytes: data.length,
        pendingBytes: session.pendingDataBytes,
        interactiveBoost: interactiveBoostActive
      }, termId)

      // Input latency: time from keystroke to echo arrival
      const ksTs = (session as any)._lastKeystrokeTs as number | undefined
      if (ksTs && data.length <= 16) {
        perfMonitor.recordInputLatency(performance.now() - ksTs)
        ;(session as any)._lastKeystrokeTs = undefined
      }
    })
  }

  /**
   * Single global listener for terminal:exit IPC.
   */
  private registerGlobalExitListener(): void {
    this.globalExitUnsubscribe = window.electronAPI.terminal.onExit((termId, exitCode) => {
      const session = this.sessions.get(termId)
      if (!session) return

      // Drain any rAF-queued terminal output synchronously so the child's final
      // lines always appear above the exit banner, then clear DEC Mode 2026 in
      // case the child exited/crashed mid-synchronized-frame.
      if (session.pendingData.length > 0) {
        const remaining = session.pendingData.length === 1
          ? session.pendingData[0]
          : session.pendingData.join('')
        session.pendingData = []
        session.pendingDataBytes = 0
        session.yieldAfterChunk = false
        this.outputScheduler.removeDirty(termId)
        this.writeTerminalData(session, remaining)
      }

      session.syncBoundaryState = createSyncBoundaryState()
      session.inputAdapter.reset('pty-exited')
      session.terminal.writeln(`\x1b[?2026l\r\n[Process exited with code ${exitCode}]`)
      session.terminal.writeln('\r\n[Press any key to restart...]')

      // Clean up dead PTY in main process
      window.electronAPI.terminal.dispose(termId)

      // Reset session state so ensureReady can re-create
      session.status = 'idle'
      session.readyPromise = null

      // Wait for any key press to restart
      const disposable = session.terminal.onData(() => {
        disposable.dispose()
        this.restartShell(termId)
      })
    })
  }

  private registerBufferRequestListener(): void {
    this.bufferRequestUnsubscribe = window.electronAPI.terminal.onGetBufferRequest(
      (requestId: string, terminalId: string, options?: TerminalBufferOptions) => {
        const result = this.getBufferContent(terminalId, options)
        window.electronAPI.terminal.sendBufferResponse(requestId, result)
      }
    )
  }

  private isNearBottom(baseY: number, viewportY: number): boolean {
    return baseY - viewportY <= AUTOFOLLOW_THRESHOLD_LINES
  }

  private getActiveViewportState(session: TerminalSession) {
    const buffer = session.terminal.buffer.active
    return {
      bufferType: buffer.type as TerminalBufferType,
      baseY: buffer.baseY,
      viewportY: buffer.viewportY
    }
  }

  private captureViewportIntent(
    session: TerminalSession,
    reason: TerminalViewportRestoreReason
  ): TerminalViewportRestoreState | null {
    if (!session.open) return null
    if (session.pendingViewportRestore) return session.pendingViewportRestore

    const viewport = this.getActiveViewportState(session)
    // "At bottom" before fit/attach means the user expects auto-follow; preserve
    // that intent across the geometry change. Otherwise preserve the exact line.
    const followBottom = this.isNearBottom(viewport.baseY, viewport.viewportY)
    const pending: TerminalViewportRestoreState = {
      followBottom,
      viewportY: viewport.viewportY,
      bufferType: viewport.bufferType,
      reason,
      capturedAt: Date.now()
    }

    session.pendingViewportRestore = pending
    return pending
  }

  private clearPendingRestoreAnimationFrame(session: TerminalSession): void {
    if (session.pendingRestoreAnimationFrame !== null) {
      cancelAnimationFrame(session.pendingRestoreAnimationFrame)
      session.pendingRestoreAnimationFrame = null
    }
  }

  private clearPendingGeometryRefreshAnimationFrame(session: TerminalSession): void {
    if (session.pendingGeometryRefreshAnimationFrame !== null) {
      cancelAnimationFrame(session.pendingGeometryRefreshAnimationFrame)
      session.pendingGeometryRefreshAnimationFrame = null
    }
  }

  private scheduleGeometryRefresh(session: TerminalSession): void {
    if (!session.open || !session.container || session.status === 'disposed') return

    this.clearPendingGeometryRefreshAnimationFrame(session)
    const sessionId = session.id

    session.pendingGeometryRefreshAnimationFrame = requestAnimationFrame(() => {
      const currentSession = this.sessions.get(sessionId)
      if (!currentSession || currentSession.status === 'disposed') return

      currentSession.pendingGeometryRefreshAnimationFrame = null
      this.forceFit(sessionId)
    })
  }

  private applyPendingViewportRestore(
    session: TerminalSession,
    _reason: TerminalViewportRestoreReason
  ): void {
    const pending = session.pendingViewportRestore
    if (!pending || session.status === 'disposed') return

    const before = this.getActiveViewportState(session)
    // Don't try to restore across an alternate-buffer boundary: the target
    // viewportY doesn't map to the other buffer's coordinate space.
    if (before.bufferType !== pending.bufferType) {
      session.pendingViewportRestore = null
      return
    }

    if (pending.followBottom) {
      session.terminal.scrollToBottom()
    } else {
      const targetLine = Math.max(0, Math.min(pending.viewportY, before.baseY))
      session.terminal.scrollToLine(targetLine)
    }

    session.pendingViewportRestore = null
  }

  private schedulePendingViewportRestore(
    session: TerminalSession,
    reason: TerminalViewportRestoreReason
  ): void {
    if (!session.pendingViewportRestore || !session.open) return
    this.clearPendingRestoreAnimationFrame(session)
    session.pendingRestoreAnimationFrame = requestAnimationFrame(() => {
      session.pendingRestoreAnimationFrame = null
      this.applyPendingViewportRestore(session, reason)
    })
  }

  getBufferContent(id: string, options?: TerminalBufferOptions): TerminalBufferResult {
    const session = this.sessions.get(id)
    if (!session) {
      return { success: false, terminalId: id, error: `Terminal ${id} does not exist` }
    }

    const mode = options?.mode ?? 'tail-lines'
    const trimTrailingEmpty = options?.trimTrailingEmpty !== false
    const bufferTarget = options?.buffer ?? 'active'

    try {
      // Detect the currently activated buffer type
      const activeBufferType = session.terminal.buffer.active.type as 'normal' | 'alternate'

      // Select the buffer to read based on bufferTarget
      let buffer
      if (bufferTarget === 'normal') {
        buffer = session.terminal.buffer.normal
      } else if (bufferTarget === 'alternate') {
        buffer = session.terminal.buffer.alternate
      } else {
        buffer = session.terminal.buffer.active
      }

      const totalLines = buffer.length

      // Read buffer contents line by line
      const lines: string[] = []
      for (let i = 0; i < totalLines; i++) {
        const line = buffer.getLine(i)
        if (line) {
          lines.push(line.translateToString(true))
        }
      }

      // Remove trailing blank lines
      if (trimTrailingEmpty) {
        while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
          lines.pop()
        }
      }

      let content: string
      let returnedLines: number
      let returnedChars: number
      let truncated = false

      if (mode === 'tail-chars') {
        const lastChars = options?.lastChars ?? 500
        const fullContent = lines.join('\n')
        if (fullContent.length > lastChars) {
          content = fullContent.slice(-lastChars)
          truncated = true
        } else {
          content = fullContent
        }
        returnedChars = content.length
        returnedLines = content.split('\n').length
      } else {
        // tail-lines (default)
        const lastLines = options?.lastLines ?? 100
        const offset = options?.offset ?? 0

        // offset represents the number of lines skipped from the end, used to incrementally read earlier content
        // For example offset=0, lines=100 → last 100 lines
        //      offset=100, lines=100 → lines 101-200 from the last
        const endIndex = offset > 0 ? lines.length - offset : lines.length
        const startIndex = Math.max(0, endIndex - lastLines)

        if (endIndex <= 0) {
          // offset is out of range, no more content
          content = ''
          returnedLines = 0
        } else {
          const sliced = lines.slice(startIndex, endIndex)
          content = sliced.join('\n')
          returnedLines = sliced.length
          truncated = startIndex > 0
        }
        returnedChars = content.length
      }

      return {
        success: true,
        terminalId: id,
        content,
        totalLines: lines.length,
        returnedLines,
        returnedChars,
        truncated,
        capturedAt: Date.now(),
        bufferType: activeBufferType
      }
    } catch (error) {
      return { success: false, terminalId: id, error: String(error) }
    }
  }

  private applyOptions(session: TerminalSession, options: TerminalSessionOptions) {
    const macOptionIsMeta = options.macOptionIsMeta === true
    if (session.terminal.options.macOptionIsMeta !== macOptionIsMeta) {
      session.terminal.options.macOptionIsMeta = macOptionIsMeta
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_KEYBOARD_SETTINGS, { terminalId: session.id, reason: 'applied', macOptionIsMeta })
    }
    const previousOptions = session.lastOptions
    const previousFontFamily = previousOptions
      ? resolveTerminalFontFamily(previousOptions)
      : String(session.terminal.options.fontFamily ?? '')
    const previousFontSize = previousOptions
      ? resolveTerminalFontSize(previousOptions)
      : Number(session.terminal.options.fontSize ?? options.fontSize)
    const nextFontFamily = resolveTerminalFontFamily(options)
    const nextFontSize = resolveTerminalFontSize(options)
    const fontMetricsChanged = previousFontFamily !== nextFontFamily || previousFontSize !== nextFontSize

    const nextTheme = buildTheme(options)
    const paletteChanged = !terminalThemesEqual(session.terminal.options.theme, nextTheme)
    const minimumContrastRatio = options.minimumContrastRatio ?? 1
    const contrastChanged = session.terminal.options.minimumContrastRatio !== minimumContrastRatio
    if (paletteChanged || contrastChanged) {
      const startedAt = performance.now()
      if (paletteChanged) {
        session.terminal.options.theme = nextTheme
        this.syncTerminalSurfaceBackground(session, nextTheme.background)
      }
      if (contrastChanged) session.terminal.options.minimumContrastRatio = minimumContrastRatio
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_THEME_TERMINAL_APPLY, {
        terminalId: session.id,
        themeIdHash: options.themeId ? performanceTrace.summarizeText('theme', options.themeId).themeHash : undefined,
        phase: 'update',
        visible: session.visible,
        minimumContrastRatio,
        paletteChanged,
        contrastChanged,
        durationMs: performance.now() - startedAt
      })
    }
    if (previousFontFamily !== nextFontFamily) session.terminal.options.fontFamily = nextFontFamily
    if (previousFontSize !== nextFontSize) session.terminal.options.fontSize = nextFontSize
    session.lastOptions = options

    if (fontMetricsChanged) {
      this.scheduleGeometryRefresh(session)
    }
  }

  getViewportDebugState(id: string): TerminalViewportDebugState | null {
    const session = this.sessions.get(id)
    if (!session) return null

    const viewport = this.getActiveViewportState(session)
    const nearBottom = this.isNearBottom(viewport.baseY, viewport.viewportY)
    return {
      terminalId: id,
      bufferType: viewport.bufferType,
      baseY: viewport.baseY,
      viewportY: viewport.viewportY,
      rows: session.terminal.rows,
      cols: session.terminal.cols,
      isNearBottom: nearBottom,
      // In the simplified model there is no separate "user wants bottom" flag:
      // auto-follow intent is synonymous with currently being near the bottom,
      // which is exactly what xterm's isUserScrolling toggles on.
      userWantsBottom: nearBottom,
      pendingRestore: session.pendingViewportRestore
    }
  }

  private isOutputActive(session: TerminalSession): boolean {
    return session.visible && session.outputVisible
  }

  private syncMainOutputVisibility(session: TerminalSession): void {
    const outputActive = this.isOutputActive(session)
    window.electronAPI.terminal.setBufferFastPath(session.id, outputActive)
    window.electronAPI.terminal.setOutputVisibility(session.id, outputActive)
  }

  getSessionDebugState(id: string): TerminalSessionDebugState | null {
    const session = this.sessions.get(id)
    if (!session) return null
    const renderer = session.renderer.getSnapshot()
    return {
      terminalId: id,
      status: session.status,
      open: session.open,
      visible: session.visible,
      outputVisible: session.outputVisible,
      webglActive: renderer.webglActive,
      rendererMode: renderer.mode,
      rendererWebglAvailable: renderer.webglAvailable,
      rendererWebglFailureCount: renderer.webglFailureCount,
      rendererWebglDisabledUntil: renderer.webglDisabledUntil,
      rendererContextLost: renderer.contextLost,
      rendererHasContextListeners: renderer.hasContextListeners,
      rendererLastLifecycleReason: renderer.lastLifecycleReason,
      rendererLastSurfaceEvent: renderer.lastSurfaceEvent,
      pendingDataChunks: session.pendingData.length,
      pendingDataBytes: session.pendingDataBytes,
      wheelToArrowsCount: session.wheelToArrowsCount,
      unfocusedHoverSuppressedCount: session.unfocusedHoverSuppressedCount
    }
  }

  getRendererRecoveryCount(): number {
    return this.rendererRecoveryCount
  }

  getThemeSnapshotsForAutotest(): Array<{ terminalId: string; visible: boolean; theme: ITheme; minimumContrastRatio: number | undefined; fontSize: number | undefined; fontFamily: string | undefined }> {
    if (!window.electronAPI?.debug?.autotest) return []
    return Array.from(this.sessions.values(), session => {
      const theme = session.terminal.options.theme ?? {}
      return {
        terminalId: session.id,
        visible: session.visible,
        minimumContrastRatio: session.terminal.options.minimumContrastRatio,
        fontSize: session.terminal.options.fontSize,
        fontFamily: session.terminal.options.fontFamily,
        theme: { ...theme, ...(theme.extendedAnsi && { extendedAnsi: [...theme.extendedAnsi] }) }
      }
    })
  }

  simulateRendererSurfaceLossForAutotest(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open || session.status !== 'ready') return false

    session.renderer.deactivate('manual-debug')
    return true
  }

  triggerRealWebglContextLossForRepro(id?: string): {
    triggered: boolean
    reason: string
    terminalId: string | null
  } {
    const terminalId = id ?? this.getFocusedTerminalId() ?? this.sessions.keys().next().value ?? null
    if (!terminalId) {
      return { triggered: false, reason: 'no-terminal-id', terminalId: null }
    }
    const session = this.sessions.get(terminalId)
    if (!session?.open || session.status !== 'ready') {
      return { triggered: false, reason: 'session-not-ready', terminalId }
    }
    if (!session.renderer.isWebglActive()) {
      return { triggered: false, reason: 'webgl-not-active', terminalId }
    }
    const canvas = session.renderer.getObservedCanvas()
    if (!canvas) {
      return { triggered: false, reason: 'no-webgl-canvas', terminalId }
    }
    const gl =
      (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ??
      (canvas.getContext('webgl') as WebGLRenderingContext | null)
    if (!gl) {
      return { triggered: false, reason: 'no-gl-context', terminalId }
    }
    const ext = gl.getExtension('WEBGL_lose_context') as {
      loseContext?: () => void
      restoreContext?: () => void
    } | null
    if (!ext?.loseContext) {
      return { triggered: false, reason: 'no-lose-context-extension', terminalId }
    }
    // Cache the extension before triggering loss — Chromium may return null
    // from `getExtension` after the context is lost, so we'd otherwise be
    // unable to call `restoreContext` to drive the round-trip in autotest.
    this.reproLoseContextExts.set(terminalId, ext)
    ext.loseContext()
    return { triggered: true, reason: 'lose-context-called', terminalId }
  }

  forceWebglContextRestoreForRepro(id?: string): {
    triggered: boolean
    reason: string
    terminalId: string | null
  } {
    const terminalId = id ?? this.getFocusedTerminalId() ?? this.sessions.keys().next().value ?? null
    if (!terminalId) {
      return { triggered: false, reason: 'no-terminal-id', terminalId: null }
    }
    const cached = this.reproLoseContextExts.get(terminalId)
    if (cached?.restoreContext) {
      cached.restoreContext()
      this.reproLoseContextExts.delete(terminalId)
      return { triggered: true, reason: 'restore-context-called', terminalId }
    }
    return { triggered: false, reason: 'no-cached-extension', terminalId }
  }

  simulatePhantomBlankForRepro(id?: string): {
    triggered: boolean
    reason: string
    terminalId: string | null
  } {
    const terminalId = id ?? this.getFocusedTerminalId() ?? this.sessions.keys().next().value ?? null
    if (!terminalId) {
      return { triggered: false, reason: 'no-terminal-id', terminalId: null }
    }
    const session = this.sessions.get(terminalId)
    if (!session?.open || session.status !== 'ready') {
      return { triggered: false, reason: 'session-not-ready', terminalId }
    }
    const element = session.terminal.element
    if (!element) {
      return { triggered: false, reason: 'no-element', terminalId }
    }
    const canvases = element.querySelectorAll('canvas')
    let cleared = 0
    for (const canvas of Array.from(canvases)) {
      const gl =
        (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ??
        (canvas.getContext('webgl') as WebGLRenderingContext | null)
      if (!gl) continue
      gl.clearColor(1, 1, 1, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      cleared += 1
    }
    if (cleared === 0) {
      return { triggered: false, reason: 'no-webgl-canvas', terminalId }
    }
    return { triggered: true, reason: 'phantom-blank-applied', terminalId }
  }

  scrollToTop(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open) return false
    this.clearPendingRestoreAnimationFrame(session)
    session.pendingViewportRestore = null
    session.terminal.scrollToTop()
    return true
  }

  /**
   * Autotest-only: synthesize PTY output as if the underlying process had
   * written `data` to its stdout. Used to reproduce OSC injection scenarios
   * (TTM-29..31 / OSC 0/1/2 title sequences from Claude CLI and similar
   * inner programs) without spawning a real shell that echoes the bytes.
   */
  injectPtyDataForAutotest(id: string, data: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open || typeof data !== 'string' || data.length === 0) return false
    this.writeTerminalData(session, data)
    return true
  }

  scrollToBottom(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open) return false
    this.clearPendingRestoreAnimationFrame(session)
    this.clearPendingGeometryRefreshAnimationFrame(session)
    session.pendingViewportRestore = null
    session.terminal.scrollToBottom()
    return true
  }

  /**
   * Scroll the terminal by a relative number of lines as if the user did it.
   * `lines < 0` scrolls up (xterm sets isUserScrolling=true), `lines > 0`
   * scrolls down (xterm clears the flag when it reaches the bottom).
   * This is the correct way for tests to simulate a real wheel / PageUp.
   */
  scrollLinesAsUser(id: string, lines: number): boolean {
    const session = this.sessions.get(id)
    if (!session?.open || !Number.isFinite(lines) || lines === 0) return false
    session.terminal.scrollLines(lines)
    return true
  }

  private createSession(id: string, options: TerminalSessionOptions): TerminalSession {
    const themeStartedAt = performance.now()
    const platformProfile = window.electronAPI?.terminalPlatformProfile
    const terminal = new XTerm({
      theme: buildTheme(options),
      minimumContrastRatio: options.minimumContrastRatio ?? 1,
      fontSize: resolveTerminalFontSize(options),
      fontFamily: resolveTerminalFontFamily(options),
      cursorBlink: true,
      cursorStyle: 'block',
      allowProposedApi: true,
      macOptionIsMeta: options.macOptionIsMeta === true,
      scrollback: 10000,
      // Standard VT100/xterm-256color `it#8` (keep literal for cli-shortcut-compatibility-support eval)
      tabStopWidth: 8,
      rightClickSelectsWord: true,
      // Auto-follow semantics live entirely in xterm: when the user hasn't
      // scrolled away, output stays pinned to the bottom; when they have,
      // their position is preserved. Typing snaps back to the bottom.
      scrollOnUserInput: true,
      ...(platformProfile?.windowsPty ? { windowsPty: platformProfile.windowsPty } : {})
    })
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_THEME_TERMINAL_APPLY, {
      terminalId: id,
      themeIdHash: options.themeId ? performanceTrace.summarizeText('theme', options.themeId).themeHash : undefined,
      phase: 'create',
      minimumContrastRatio: terminal.options.minimumContrastRatio,
      durationMs: performance.now() - themeStartedAt
    })

    const fitAddon = new FitAddon()
    const webLinksAddon = new WebLinksAddon(handleTerminalLinkClick)
    const searchAddon = new SearchAddon()

    terminal.loadAddon(fitAddon)
    terminal.loadAddon(webLinksAddon)
    terminal.loadAddon(searchAddon)
    const standards = applyTerminalStandards(terminal, {
      onUnicode11Fallback: (error) => {
        perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_UNICODE11_FALLBACK, {
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    })

    // GitStateMirror cwd push: parse OSC 7 / 633 / 1337 / 9 from PTY data
    // and notify both the worker (so it can switch its watcher root) AND
    // the renderer-side TerminalGrid (so the chip immediately reflects the
    // new cwd without waiting for a fanout round-trip). The IDisposable
    // returned by `installOscCwdAddon` is tied to the parser; xterm.js
    // tears down all parser handlers in `terminal.dispose()` so explicit
    // cleanup here would only matter if we wanted to swap the addon mid-
    // session, which we don't.
    installOscCwdAddon(terminal, {
      terminalId: id,
      // Watcher-independent freshness (2026-07-05): a completed state-mutating
      // git command in this terminal reconciles its cwd's mirror even when the
      // FS watcher dropped the `.git` write. Only the classified subcommand
      // crosses IPC — never the raw command line.
      notifyGitCommand: (terminalId, subcommand, createsRepo) => {
        try {
          (window as unknown as { electronAPI?: { git?: { notifyTerminalGitCommand?: (p: { terminalId: string; subcommand: string; createsRepo: boolean }) => void } } })
            .electronAPI?.git?.notifyTerminalGitCommand?.({ terminalId, subcommand, createsRepo })
        } catch { /* ignore */ }
      },
      pushCwd: (terminalId, cwd) => {
        try {
          (window as unknown as { electronAPI?: { git?: { pushCwd?: (id: string, cwd: string | null) => void } } })
            .electronAPI?.git?.pushCwd?.(terminalId, cwd)
        } catch { /* ignore */ }
        // Local synchronous notification — TerminalGrid listens on
        // 'onward:terminal-cwd-detected' so the chip's branch + colour can
        // clear-then-fill in the gap before the mirror fanout lands. This
        // is the renderer-side analogue of `pushCwd` but stays in the
        // single renderer process via a CustomEvent rather than IPC.
        try {
          window.dispatchEvent(new CustomEvent('onward:terminal-cwd-detected', {
            detail: { terminalId, cwd }
          }))
        } catch { /* ignore */ }
      }
    })

    const inputAdapter = new TerminalInputAdapter(terminal, {
      platform: window.electronAPI.platform,
      kittyEnabled: platformProfile?.kittyKeyboardEnabled ?? true,
      readClipboard: () => window.electronAPI.clipboard.readTerminal(),
      copyText: text => navigator.clipboard.writeText(text),
      trace: (kind, detail) => perfTraceDiagnostic(kind === 'protocol' ? PERF_TRACE_EVENT.RENDERER_TERMINAL_KEYBOARD_PROTOCOL
        : kind === 'keys' ? PERF_TRACE_EVENT.RENDERER_TERMINAL_KEYBOARD_BATCH : PERF_TRACE_EVENT.RENDERER_TERMINAL_CLIPBOARD,
      { terminalId: id, ...detail })
    })

    // BUG-0001 breadcrumb: xterm 6 invokes custom wheel handlers on BOTH the
    // active mouse-protocol wheel path (CoreBrowserTerminal.sendEvent) and the
    // alt-screen wheel-to-arrows fallback path. Only record wheel-to-arrows
    // when the ALTERNATE buffer is active AND mouseTrackingMode === 'none',
    // which is the sole path where xterm converts wheel events into arrow-key
    // PTY writes. Aggregated per 500 ms in noteWheelToArrows; always returns
    // true so xterm's own handling is untouched.
    terminal.attachCustomWheelEventHandler((event) => {
      if (
        shouldRecordWheelToArrows({
          eventType: event.type,
          bufferType: terminal.buffer.active.type,
          mouseTrackingMode: terminal.modes.mouseTrackingMode
        })
      ) {
        this.noteWheelToArrows(id, (event as WheelEvent).deltaY < 0)
      }
      return true
    })

    terminal.onData((data) => {
      const replyKind = classifyAutomatedTerminalProtocolReply(data)
      if (replyKind !== null) {
        this.noteFilteredProtocolReply(id, replyKind)
        window.electronAPI.terminal.write(id, data)
        return
      }
      // Record keystroke timestamp for input latency measurement.
      // The matching echo arrives in registerGlobalDataListener.
      if (data.length <= 4) {
        // Only track short inputs (keystrokes) — not pasted blocks
        ;(session as any)._lastKeystrokeTs = performance.now()
      }
      performanceTrace.recordInstant('terminal.input', {
        terminalId: id,
        includesEnter: data.includes('\r') || data.includes('\n'),
        ...performanceTrace.summarizeText('payload', data)
      }, 'terminal')
      this.activateInteractiveBoost(id)
      window.electronAPI.terminal.write(id, data)
    })

    // Note: onData and onExit IPC listeners are handled by a single global
    // listener in the manager (registerGlobalDataListener / registerGlobalExitListener)
    // to avoid O(N) per-message overhead.

    const session: TerminalSession = {
      id,
      terminal,
      inputAdapter,
      fitAddon,
      searchAddon,
      status: 'idle',
      readyPromise: null,
      open: false,
      container: null,
      lastCols: DEFAULT_COLS,
      lastRows: DEFAULT_ROWS,
      lastFitWidth: 0,
      lastFitHeight: 0,
      renderer: new TerminalRendererLifecycle({
        terminalId: id,
        terminal,
        platform: window.electronAPI.platform
      }),
      lastOptions: options,
      pendingViewportRestore: null,
      pendingRestoreAnimationFrame: null,
      pendingGeometryRefreshAnimationFrame: null,
      visible: true,
      outputVisible: this.outputVisibilityState.get(id) ?? true,
      pendingData: [],
      pendingDataBytes: 0,
      yieldAfterChunk: false,
      syncBoundaryState: createSyncBoundaryState(),
      standardsDisposables: standards.disposables,
      interactiveBoostUntil: 0,
      wheelToArrowsCount: 0,
      unfocusedHoverSuppressedCount: 0,
      unfocusedHoverGateCleanup: null
    }

    this.sessions.set(id, session)
    this.outputScheduler.registerTarget({
      id,
      hasPendingData: () => session.pendingData.length > 0,
      isOutputActive: () => this.isOutputActive(session),
      isInteractive: () => this.shouldUseInteractiveBoost(session),
      consumeChunk: (maxBytes) => this.consumePendingDataChunk(session, maxBytes),
      shouldYieldAfterChunk: () => session.yieldAfterChunk,
      writeData: (data, onParsed) => this.writeTerminalData(session, data, onParsed)
    })
    this.syncMainOutputVisibility(session)
    return session
  }

  private getCreateSize(session: TerminalSession) {
    if (session.open) {
      try {
        session.fitAddon.fit()
        const { cols, rows } = session.terminal
        if (cols > 0 && rows > 0) {
          session.lastCols = cols
          session.lastRows = rows
        }
      } catch (e) {
        // Ignore fit errors during transitions
      }
    }

    return { cols: session.lastCols || DEFAULT_COLS, rows: session.lastRows || DEFAULT_ROWS }
  }

  getSession(id: string): TerminalSession | undefined {
    return this.sessions.get(id)
  }

  /**
   * Paste text into a terminal through xterm.js's paste() mechanism.
   *
   * This is the correct way to send multi-line content because xterm.js
   * applies bracketed paste mode when the child program has enabled it
   * (e.g. Claude Code sends \x1b[?2004h). Within bracketed paste markers,
   * \r\n is safe — the child treats the block as pasted text rather than
   * interpreting each \r as Enter.
   */
  paste(id: string, data: string): boolean {
    const session = this.sessions.get(id)
    if (!session) return false
    session.terminal.paste(data)
    return true
  }

  pasteClipboard(id: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_CLIPBOARD, { terminalId: id, reason: 'missing-session', entry: 'context' })
      return Promise.resolve()
    }
    return session.inputAdapter.paste('context')
  }

  isBracketedPasteEnabled(id: string): boolean | null {
    const session = this.sessions.get(id)
    if (!session) return null
    return session.terminal.modes.bracketedPasteMode
  }

  ensureSession(id: string, options: TerminalSessionOptions): TerminalSession {
    const existing = this.sessions.get(id)
    if (existing) {
      this.applyOptions(existing, options)
      return existing
    }

    return this.createSession(id, options)
  }

  updateOptions(id: string, options: TerminalSessionOptions): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.applyOptions(session, options)
  }

  /**
   * Toggle visibility for a terminal session.
   *
   * When a terminal becomes hidden (e.g., user switches to another tab),
   * incoming PTY data is buffered instead of written to xterm.js, and GPU
   * renderer ownership is released through the renderer lifecycle.
   *
   * When it becomes visible again, buffered data is flushed to xterm.js
   * and renderer ownership is restored according to the platform policy.
   */
  setVisibility(id: string, visible: boolean): void {
    const session = this.sessions.get(id)
    if (!session || session.visible === visible) return

    session.visible = visible
    this.syncMainOutputVisibility(session)

    if (visible) {
      // A pending staggered disposal is obsolete the moment the terminal is
      // visible again — the addon was never torn down, so just drop the entry.
      this.staggeredDeactivateQueue.delete(id)
      // Flush buffered data that accumulated while hidden
      this.flushPendingData(session)
      this.outputScheduler.markDirty(id, this.shouldUseInteractiveBoost(session))
      if (session.open) {
        this.applyRendererLifecycle(session, 'visible')
        this.fit(id)
      }
    } else {
      if (session.open) {
        // Hidden-tab WebGL teardown is deferred to a one-per-frame pump:
        // back-to-back dispose of N contexts is the trigger window for the
        // Electron 39 ANGLE-Metal GPU-process crash (IOSurface release path)
        // observed on every tab switch with 6 panes. The terminal is hidden,
        // so nobody can see the one-frame-per-pane delay.
        this.queueStaggeredDeactivation(id)
      }
      this.outputScheduler.removeDirty(id)
    }
  }

  private queueStaggeredDeactivation(id: string): void {
    this.staggeredDeactivateQueue.add(id)
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_DEACTIVATE_STAGGERED, {
      queuedCount: this.staggeredDeactivateQueue.size
    })
    if (this.staggeredDeactivateTimerId !== null) return
    // setTimeout, NOT requestAnimationFrame: the pump must keep draining
    // when the window is occluded (rAF is fully paused there, which would
    // freeze the queue and leave hidden tabs holding WebGL indefinitely).
    // The interval only needs to break up back-to-back destruction — the
    // ANGLE-Metal crash trigger — not align with paint.
    const pump = () => {
      this.staggeredDeactivateTimerId = null
      const next = this.staggeredDeactivateQueue.values().next()
      if (next.done) return
      const nextId = next.value
      this.staggeredDeactivateQueue.delete(nextId)
      const session = this.sessions.get(nextId)
      // Re-validate at execution time: the session may have become visible
      // again, been disposed, or closed while queued.
      if (session && !session.visible && session.open && session.status !== 'disposed') {
        this.applyRendererLifecycle(session, 'hidden')
      }
      if (this.staggeredDeactivateQueue.size > 0) {
        this.staggeredDeactivateTimerId = window.setTimeout(pump, STAGGERED_DEACTIVATE_INTERVAL_MS)
      }
    }
    this.staggeredDeactivateTimerId = window.setTimeout(pump, STAGGERED_DEACTIVATE_INTERVAL_MS)
  }

  setOutputVisibility(id: string, visible: boolean): void {
    this.outputVisibilityState.set(id, visible)
    const session = this.sessions.get(id)
    if (!session) {
      window.electronAPI.terminal.setOutputVisibility(id, visible)
      if (!visible) {
        window.electronAPI.terminal.setBufferFastPath(id, false)
      }
      return
    }

    if (session.outputVisible === visible) {
      this.syncMainOutputVisibility(session)
      return
    }

    session.outputVisible = visible
    this.syncMainOutputVisibility(session)

    if (this.isOutputActive(session)) {
      this.outputScheduler.markDirty(id, this.shouldUseInteractiveBoost(session))
    } else {
      this.outputScheduler.removeDirty(id)
    }
  }

  private flushPendingData(session: TerminalSession): void {
    if (session.pendingData.length === 0) return

    const merged = this.consumePendingDataChunk(session, PENDING_DATA_MAX_BYTES)
    if (!merged) return

    // If the chunk stopped at a completed DEC Mode 2026 frame boundary with
    // another synchronized frame queued, hold the target in the output
    // scheduler before writing so the immediate `markDirty` call on
    // visibility restore cannot bypass the paint yield.
    if (session.yieldAfterChunk) {
      const onParsed = this.outputScheduler.holdYieldedTarget(session.id, 'visibility')
      try {
        this.writeTerminalData(session, merged, onParsed)
      } catch (error) {
        this.outputScheduler.removeDirty(session.id)
        throw error
      }
      return
    }

    this.writeTerminalData(session, merged)

    if (session.pendingData.length > 0) {
      this.flushPendingData(session)
    }
  }

  private trimPendingData(session: TerminalSession, maxBytes: number): void {
    const bytesBefore = session.pendingDataBytes
    const isAltScreen = session.terminal.buffer?.active?.type === 'alternate'
    const result = trimHiddenChunksSafely(
      session.pendingData,
      session.pendingDataBytes,
      maxBytes,
      { altScreen: isAltScreen }
    )
    session.pendingData = result.chunks
    session.pendingDataBytes = result.totalBytes
    if (result.lossyDropped) {
      session.syncBoundaryState = createSyncBoundaryState()
    }

    const droppedBytes = bytesBefore - session.pendingDataBytes
    if (droppedBytes > 0) {
      this.noteTrimmedPendingData(session, droppedBytes, maxBytes)
    }
  }

  private consumePendingDataChunk(session: TerminalSession, maxBytes: number): string | null {
    session.yieldAfterChunk = false
    if (session.pendingData.length === 0) return null

    const result = takePendingDataChunkPreservingSyncBoundary(
      session.pendingData,
      maxBytes,
      findSafeTerminalChunkSplitIndex,
      session.syncBoundaryState
    )
    if (result.boundaryGuard) {
      this.noteChunkBoundaryGuarded(
        session.id,
        result.boundaryGuard.backoffBytes,
        result.boundaryGuard.reason
      )
    }

    if (result.consumedBytes === 0 || !result.chunk) return null

    session.pendingDataBytes = Math.max(0, session.pendingDataBytes - result.consumedBytes)
    session.yieldAfterChunk = result.hitSyncFrameBoundary && session.pendingData.length > 0
    return result.chunk
  }

  private applyRendererLifecycle(
    session: TerminalSession,
    reason: TerminalRendererLifecycleReason
  ): void {
    if (!session.open || session.status === 'disposed') return

    if (session.visible) {
      session.renderer.activate(reason)
      return
    }

    session.renderer.deactivate(reason)
  }

  attach(id: string, container: HTMLDivElement, options: TerminalSessionOptions): void {
    const session = this.ensureSession(id, options)
    session.container = container

    if (!session.open) {
      session.terminal.open(container)
      this.syncTerminalSurfaceBackground(session, buildTheme(options).background)
      session.inputAdapter.bindElement()
      this.installUnfocusedHoverGate(session)
      session.open = true
      this.applyRendererLifecycle(session, 'attach')
    } else if (session.terminal.element && session.terminal.element.parentElement !== container) {
      this.captureViewportIntent(session, 'attach')
      while (container.firstChild) {
        container.removeChild(container.firstChild)
      }
      container.appendChild(session.terminal.element)
      this.syncTerminalSurfaceBackground(session, buildTheme(options).background)
      this.applyRendererLifecycle(session, 'attach')
    }

    this.fit(id)
    this.schedulePendingViewportRestore(session, 'attach')
  }

  detach(id: string): void {
    const session = this.sessions.get(id)
    if (!session?.container || !session.terminal.element) return

    if (session.terminal.element.parentElement === session.container) {
      session.container.removeChild(session.terminal.element)
    }
    session.container = null
  }

  private syncPtySize(session: TerminalSession, force = false): boolean {
    const { cols, rows } = session.terminal
    if (cols <= 0 || rows <= 0) return false

    const prevCols = session.lastCols
    const prevRows = session.lastRows
    const changed = cols !== prevCols || rows !== prevRows
    if (!force && !changed) return false

    session.lastCols = cols
    session.lastRows = rows

    if (session.status === 'ready') {
      void window.electronAPI.terminal.resize(session.id, cols, rows).catch((error) => {
        console.warn('[TerminalSession] resize failed:', { id: session.id, error: String(error) })
      })
      return true
    }
    return false
  }

  flushPtySize(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session || !session.open) return false
    return this.syncPtySize(session, false)
  }

  fit(id: string, options?: { deferPtySync?: boolean; force?: boolean }): boolean {
    const session = this.sessions.get(id)
    if (!session || !session.open) return false
    const container = session.container
    if (!container) return false

    const deferPtySync = options?.deferPtySync === true
    const force = options?.force === true

    const width = container.clientWidth
    const height = container.clientHeight
    if (width <= 0 || height <= 0) return false

    if (!force && width === session.lastFitWidth && height === session.lastFitHeight) {
      const flushed = !deferPtySync && this.syncPtySize(session, false)
      this.schedulePendingViewportRestore(session, 'fit')
      return flushed
    }

    session.lastFitWidth = width
    session.lastFitHeight = height

    if (!force) {
      try {
        const proposed = session.fitAddon.proposeDimensions()
        if (
          shouldSkipSubCellFit({
            force: false,
            currentCols: session.terminal.cols,
            currentRows: session.terminal.rows,
            proposedCols: proposed?.cols,
            proposedRows: proposed?.rows
          })
        ) {
          return !deferPtySync && this.syncPtySize(session, false)
        }
      } catch {
        // Fall through to fitAddon.fit() when dimensions cannot be proposed yet.
      }
    }

    this.captureViewportIntent(session, 'fit')

    let resized = false
    const prevCols = session.terminal.cols
    const prevRows = session.terminal.rows
    try {
      session.fitAddon.fit()
      resized = force || session.terminal.cols !== prevCols || session.terminal.rows !== prevRows
      if (!deferPtySync) {
        if (this.syncPtySize(session, false)) {
          resized = true
        }
      }
    } catch (e) {
      // Ignore fit errors during transitions
    }

    this.schedulePendingViewportRestore(session, 'fit')
    return resized
  }

  forceFit(id: string, options?: { deferPtySync?: boolean }): boolean {
    const session = this.sessions.get(id)
    if (!session?.open) return false
    session.lastFitWidth = 0
    session.lastFitHeight = 0
    this.fit(id, { force: true, deferPtySync: options?.deferPtySync === true })
    return true
  }

  private clearVisibilitySettleFlushTimer(): void {
    if (this.visibilitySettleFlushTimerId !== null) {
      window.clearTimeout(this.visibilitySettleFlushTimerId)
      this.visibilitySettleFlushTimerId = null
    }
  }

  private scheduleVisibilitySettlePtyFlush(delayMs: number): void {
    this.clearVisibilitySettleFlushTimer()
    this.visibilitySettleFlushTimerId = window.setTimeout(() => {
      this.visibilitySettleFlushTimerId = null
      for (const session of this.sessions.values()) {
        if (!session.visible || !session.open || session.status === 'disposed') continue
        this.syncPtySize(session, false)
      }
    }, delayMs)
  }

  remount(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open || !session.container || !session.lastOptions) return false

    const container = session.container
    const options = session.lastOptions
    this.detach(id)
    this.attach(id, container, options)
    return true
  }

  notifyHostSurfaceEvent(reason: TerminalRendererSurfaceEvent): void {
    if (reason === 'document-visible') {
      this.visibilityRestoredAtMs = performance.now()
    }
    // A GPU crash that arrived while the document was hidden deferred its
    // rebuild (BUG-0003): run it now, before the ordinary refresh-only
    // restore batch touches addons that no longer have a live GPU behind
    // them. Guard on actual visibility — window-focus events can arrive
    // while the document is still hidden (the 2026-07-23 stuck episodes).
    if (this.pendingGpuCrashRecovery && document.visibilityState !== 'hidden') {
      const pending = this.pendingGpuCrashRecovery
      this.pendingGpuCrashRecovery = null
      this.executeGpuCrashRecovery(pending, true)
    }
    this.scheduleVisibleRendererSurfaceRestore(reason)
  }

  /**
   * Document went hidden (window occluded / Space switched away). Peer-aligned
   * contract (VS Code, native GPU terminals): KEEP every visible pane's WebGL
   * context alive — rendering pauses via Chromium's background rAF throttling,
   * and genuine GPU reclamation surfaces as webglcontextlost, handled by the
   * context-loss fallback. Tearing contexts down here was the root of the
   * "all terminals white for 1-3s after Space switch-back" regression: the
   * switch-back had to recreate N contexts and re-rasterize the shared glyph
   * atlas before the compositor had any frame to show.
   */
  /**
   * GPU-process crash recovery. Chromium does not deliver webglcontextlost
   * on the Electron 39 ANGLE-Metal crash path, so the per-terminal loss
   * fallback never fires — force-recreate every visible pane's WebGL
   * against the respawned GPU process instead of recovering by luck.
   */
  recoverRendererSurfacesAfterGpuCrash(info: { reason: string; simulated?: boolean }): number {
    this.gpuCrashCount += 1

    // Fuse (batch 2, N=2 product decision): a second GPU crash in one
    // session means this GPU session is hostile — stop recreating WebGL,
    // stick every terminal to the DOM renderer until app restart. No
    // visibility gating here: the DOM path needs no live GPU surface.
    if (shouldStickToDomAfterGpuCrash(this.gpuCrashCount)) {
      return this.engageGpuCrashStickyFallback(info)
    }

    // Rebuilding on a hidden document cannot be paint-verified (rAF frozen,
    // no BeginFrames — the 2026-07-23 compound episode ran its whole
    // recovery invisibly). Defer to the next document-visible restore; the
    // pending flag is consumed by notifyHostSurfaceEvent('document-visible').
    if (document.visibilityState === 'hidden') {
      this.pendingGpuCrashRecovery = { reason: info.reason, simulated: Boolean(info.simulated) }
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_GPU_CRASH_RECOVERY_DEFERRED, {
        reason: info.reason,
        simulated: Boolean(info.simulated)
      })
      if (!info.simulated) {
        window.electronAPI?.telemetry?.track('error/gpuCrashRecovery', {
          outcome: 'deferred',
          crashCount: String(this.gpuCrashCount)
        })
      }
      return 0
    }
    return this.executeGpuCrashRecovery(info, false)
  }

  private pendingGpuCrashRecovery: { reason: string; simulated: boolean } | null = null
  private gpuCrashCount = 0
  private gpuStickyFallbackEngaged = false

  /**
   * Dispose every live WebGL addon (evicting the shared atlas on the way,
   * same as phase 1 of the two-phase recovery), suppress WebGL for the
   * rest of the session, and surface the TabBar banner. Idempotent: later
   * crashes only bump the counter.
   */
  private engageGpuCrashStickyFallback(info: { reason: string; simulated?: boolean }): number {
    this.pendingGpuCrashRecovery = null
    if (!this.gpuStickyFallbackEngaged) {
      this.gpuStickyFallbackEngaged = true
      setGlobalWebglSuppression('gpu-crash-sticky')
      let disposedCount = 0
      for (const session of this.sessions.values()) {
        if (!session.open || session.status === 'disposed') continue
        try {
          session.renderer.prepareGpuCrashRecovery('gpu-process-gone')
          disposedCount += 1
          this.forceFit(session.id)
        } catch (error) {
          console.warn('[GpuCrashRecovery] sticky-fallback dispose threw', session.id, error)
        }
      }
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_GPU_CRASH_STICKY_FALLBACK, {
        crashCount: this.gpuCrashCount,
        disposedCount,
        reason: info.reason,
        simulated: Boolean(info.simulated)
      })
      window.dispatchEvent(
        new CustomEvent('onward:gpu-renderer-fallback', {
          detail: { active: true, crashCount: this.gpuCrashCount }
        })
      )
      if (!info.simulated) {
        window.electronAPI?.telemetry?.track('error/gpuCrashRecovery', {
          outcome: 'sticky-fallback',
          crashCount: String(this.gpuCrashCount),
          disposedCount: String(disposedCount)
        })
      }
    }
    return 0
  }

  /**
   * Two-phase rebuild (BUG-0003): dispose EVERY affected addon first so the
   * shared glyph-atlas owner count reaches zero and the poisoned cache
   * entry is evicted, THEN recreate all — the first ensure allocates a
   * brand-new atlas and the rest attach to it. The old per-session
   * dispose+ensure interleave kept >=1 owner alive, so the corrupted atlas
   * survived every rebuild and tab switching could never self-heal.
   */
  private executeGpuCrashRecovery(
    info: { reason: string; simulated?: boolean },
    wasDeferred: boolean
  ): number {
    const recoveryStartedAt = performance.now()
    const targets: TerminalSession[] = []
    for (const session of this.sessions.values()) {
      if (!session.visible || !session.open || session.status === 'disposed') continue
      targets.push(session)
    }

    let disposedCount = 0
    for (const session of targets) {
      try {
        session.renderer.prepareGpuCrashRecovery('gpu-process-gone')
        disposedCount += 1
      } catch (error) {
        console.warn('[GpuCrashRecovery] dispose phase threw', session.id, error)
      }
    }
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_ATLAS_RECOVERY_RENEWAL, {
      disposedCount
    })

    let recreatedCount = 0
    let failedCount = 0
    for (const session of targets) {
      try {
        const result = session.renderer.completeGpuCrashRecovery('gpu-process-gone')
        if (result.webglActive) recreatedCount += 1
        else failedCount += 1
        this.forceFit(session.id)
      } catch (error) {
        failedCount += 1
        console.warn('[GpuCrashRecovery] recreate threw', session.id, error)
      }
    }
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_GPU_CRASH_RECOVERY, {
      sessionCount: targets.length,
      recreatedCount,
      failedCount,
      reason: info.reason,
      simulated: Boolean(info.simulated),
      twoPhase: true,
      wasDeferred
    })
    // Fleet observability (never for simulated autotest crashes): outcome of
    // this recovery pass, so PostHog can prove per-version recovery health.
    if (!info.simulated) {
      const outcome = failedCount === 0 ? 'recreated' : recreatedCount > 0 ? 'partial' : 'failed'
      window.electronAPI?.telemetry?.track('error/gpuCrashRecovery', {
        outcome,
        crashCount: String(this.gpuCrashCount),
        sessionCount: String(targets.length),
        failedCount: String(failedCount),
        durationMs: String(Math.round(performance.now() - recoveryStartedAt))
      })
    }
    return recreatedCount
  }

  noteDocumentHiddenKeepAlive(): { webglSessions: number; visibleSessions: number } {
    this.visibilityRestoredAtMs = 0
    this.clearVisibilitySettleFlushTimer()
    let webglSessions = 0
    let visibleSessions = 0
    for (const session of this.sessions.values()) {
      if (!session.visible || !session.open || session.status === 'disposed') continue
      visibleSessions += 1
      if (session.renderer.isWebglActive()) webglSessions += 1
    }
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_DOCUMENT_HIDDEN_KEEPALIVE, {
      webglSessions,
      visibleSessions
    })
    return { webglSessions, visibleSessions }
  }

  scheduleVisibleRendererSurfaceRestore(reason: TerminalRendererSurfaceEvent): void {
    const coalescedReason = coalesceSurfaceRestoreReason(
      this.pendingSurfaceRestoreReason,
      reason,
      this.rendererPolicy.postResumeFrameCount
    )
    if (reason === 'window-focus' && coalescedReason !== 'window-focus') {
      this.pendingSurfaceRestoreCoalescedWindowFocus = true
    }
    this.pendingSurfaceRestoreReason = coalescedReason

    if (this.surfaceRestoreTimeoutId !== null) {
      window.clearTimeout(this.surfaceRestoreTimeoutId)
    }
    this.surfaceRestoreTimeoutId = window.setTimeout(() => {
      this.surfaceRestoreTimeoutId = null
      const effectiveReason = this.pendingSurfaceRestoreReason ?? coalescedReason
      this.pendingSurfaceRestoreReason = null
      this.restoreVisibleRendererSurfaces(effectiveReason)
    }, this.rendererPolicy.surfaceResumeDebounceMs)
  }

  restoreVisibleRendererSurfaces(reason: TerminalRendererSurfaceEvent): number {
    const startedAt = performance.now()
    const coalescedWindowFocus = this.pendingSurfaceRestoreCoalescedWindowFocus
    this.pendingSurfaceRestoreCoalescedWindowFocus = false
    this.pendingSurfaceRestoreReason = null
    const restoredSessionIds: string[] = []
    let refreshedCount = 0
    let recreatedCount = 0
    let deferredCount = 0
    let forceFitCount = 0

    for (const session of this.sessions.values()) {
      if (!this.canRestoreRendererSurface(session)) continue
      const { result, forcedGeometry } = this.restoreRendererSurface(session, reason, true)
      if (forcedGeometry) forceFitCount += 1
      if (result.action === 'refresh-only') refreshedCount += 1
      else if (result.action === 'recreate-webgl') recreatedCount += 1
      else deferredCount += 1
      restoredSessionIds.push(session.id)
    }

    const postFrameScheduled =
      restoredSessionIds.length > 0 &&
      shouldSchedulePostFrameSurfaceRestore(reason, this.rendererPolicy.postResumeFrameCount)
    if (postFrameScheduled) {
      this.schedulePostFrameSurfaceRestore(restoredSessionIds, reason)
    }
    // Note: when `postFrameScheduled` is false (e.g. standalone `window-focus`),
    // intentionally keep any in-flight `surfaceRestoreAnimationFrameId` from an
    // earlier `document-visible` / `page-show` wakeup pass alive until it finishes.

    this.rendererRecoveryCount += restoredSessionIds.length
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_XTERM_RENDERER_SURFACE_RESTORE_BATCH, {
      reason,
      sessionCount: restoredSessionIds.length,
      refreshedCount,
      recreatedCount,
      deferredCount,
      forceFitCount,
      postFrameScheduled,
      ...(coalescedWindowFocus ? { coalescedWindowFocus: true } : {}),
      durationMs: +(performance.now() - startedAt).toFixed(1)
    })
    // BUG-0001: piggyback a buffer-extent snapshot on every restore batch —
    // restores fire at user-action frequency (visibility / focus flips), so
    // this adds ≤ sessionCount instant events per user action.
    for (const sessionId of restoredSessionIds) {
      const restoredSession = this.sessions.get(sessionId)
      if (restoredSession) this.emitScrollbackExtent(restoredSession, `restore-${reason}`)
    }
    return restoredSessionIds.length
  }

  private canRestoreRendererSurface(session: TerminalSession): boolean {
    if (!session.visible || !session.open || session.status === 'disposed') return false
    const container = session.container
    if (!container || !container.isConnected) return false
    const style = window.getComputedStyle(container)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    return container.clientWidth > 0 && container.clientHeight > 0
  }

  private schedulePostFrameSurfaceRestore(
    sessionIds: string[],
    reason: TerminalRendererSurfaceEvent
  ): void {
    if (sessionIds.length === 0 || this.rendererPolicy.postResumeFrameCount <= 0) return

    if (this.surfaceRestoreAnimationFrameId !== null) {
      cancelAnimationFrame(this.surfaceRestoreAnimationFrameId)
    }

    let remainingFrames = this.rendererPolicy.postResumeFrameCount
    const run = () => {
      this.surfaceRestoreAnimationFrameId = null
      for (const sessionId of sessionIds) {
        const session = this.sessions.get(sessionId)
        if (!session || !this.canRestoreRendererSurface(session)) continue
        this.restoreRendererSurface(session, reason, false)
      }

      remainingFrames -= 1
      if (remainingFrames > 0) {
        this.surfaceRestoreAnimationFrameId = requestAnimationFrame(run)
      }
    }

    this.surfaceRestoreAnimationFrameId = requestAnimationFrame(run)
  }

  private restoreRendererSurface(
    session: TerminalSession,
    reason: TerminalRendererSurfaceEvent,
    isPrimaryPass: boolean
  ): { result: TerminalRendererLifecycleResult; forcedGeometry: boolean } {
    const result = session.renderer.restoreSurface(reason)
    const forcedGeometry = shouldForceGeometryOnSurfaceRestore(result.action, isPrimaryPass)
    const remainingSettleMs = getRemainingVisibilityRestoreSettleMs(
      performance.now(),
      this.visibilityRestoredAtMs
    )
    const deferPtySync = remainingSettleMs !== null
    if (deferPtySync) {
      this.scheduleVisibilitySettlePtyFlush(remainingSettleMs)
    }
    if (forcedGeometry) {
      this.forceFit(session.id, { deferPtySync })
      return { result, forcedGeometry }
    }
    this.fit(session.id, { deferPtySync })
    return { result, forcedGeometry }
  }

  private getTextareaElementForSession(session: TerminalSession): HTMLTextAreaElement | null {
    if (!session.container) return null
    return session.container.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null
  }

  getTextareaElement(id: string): HTMLTextAreaElement | null {
    const session = this.sessions.get(id)
    if (!session) return null
    return this.getTextareaElementForSession(session)
  }

  isFocused(id: string): boolean {
    const textarea = this.getTextareaElement(id)
    return textarea !== null && document.activeElement === textarea
  }

  getFocusedTerminalId(): string | null {
    for (const [id] of this.sessions) {
      if (this.isFocused(id)) {
        return id
      }
    }
    return null
  }

  getFocusDebugSnapshot(id: string): TerminalFocusSessionDebugSnapshot {
    const session = this.sessions.get(id)
    if (!session) {
      return {
        exists: false,
        open: null,
        status: null,
        visible: null,
        hasContainer: false,
        containerConnected: false,
        containerWidth: null,
        containerHeight: null,
        containerDisplay: null,
        hasTextarea: false,
        textareaConnected: false,
        textareaDisabled: null,
        textareaTabIndex: null,
        textareaDisplay: null,
        terminalElementConnected: false,
        activeElementMatchesTextarea: false
      }
    }

    const container = session.container
    const textarea = this.getTextareaElementForSession(session)
    const terminalElement = session.terminal.element

    return {
      exists: true,
      open: session.open,
      status: session.status,
      visible: session.visible,
      hasContainer: container !== null,
      containerConnected: container?.isConnected ?? false,
      containerWidth: container?.clientWidth ?? null,
      containerHeight: container?.clientHeight ?? null,
      containerDisplay: container ? window.getComputedStyle(container).display : null,
      hasTextarea: textarea !== null,
      textareaConnected: textarea?.isConnected ?? false,
      textareaDisabled: textarea?.disabled ?? null,
      textareaTabIndex: textarea?.tabIndex ?? null,
      textareaDisplay: textarea ? window.getComputedStyle(textarea).display : null,
      terminalElementConnected: terminalElement?.isConnected ?? false,
      activeElementMatchesTextarea: textarea !== null && document.activeElement === textarea
    }
  }

  focus(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session?.open) return false
    this.activeInteractiveTerminalId = id

    const textarea = this.getTextareaElementForSession(session)
    if (textarea) {
      // preventScroll is critical: the xterm helper-textarea lives at
      // `left:-9999em; top:0`, so a plain focus() triggers the browser's
      // automatic scrollIntoView, which walks up through every
      // overflow:auto|scroll ancestor (.xterm-viewport is one of them) and
      // snaps its scrollTop to 0 — causing the terminal to "jump to the top
      // of where this Task started". See xterm.js issue #1981.
      textarea.focus({ preventScroll: true })
      if (document.activeElement === textarea) {
        return true
      }
    }

    // xterm's own Terminal.focus() already uses { preventScroll: true }
    // internally (CoreBrowserTerminal.ts), so this fallback is safe.
    session.terminal.focus()

    const focusedTextarea = this.getTextareaElementForSession(session)
    return focusedTextarea !== null && document.activeElement === focusedTextarea
  }

  focusIfNeeded(id: string): boolean {
    if (this.isFocused(id)) {
      return true
    }
    return this.focus(id)
  }

  async ensureReady(id: string, options: TerminalSessionOptions): Promise<void> {
    const session = this.ensureSession(id, options)

    if (session.status === 'ready') return
    if (session.status === 'disposed') return
    if (session.readyPromise) return session.readyPromise

    session.status = 'initializing'

    session.readyPromise = (async () => {
      const { cols, rows } = this.getCreateSize(session)
      const createOptions: { cols: number; rows: number; cwd?: string } = { cols, rows }
      const autotestCwd = window.electronAPI.debug?.autotest
        ? window.electronAPI.debug.autotestCwd?.trim()
        : null
      if (autotestCwd) createOptions.cwd = autotestCwd
      const result = await window.electronAPI.terminal.create(id, createOptions)

      if (session.status === 'disposed') {
        window.electronAPI.terminal.dispose(id)
        return
      }

      if (!result?.success) {
        session.status = 'error'
        throw new Error(result?.error || 'Failed to create terminal')
      }

      session.status = 'ready'
      this.syncPtySize(session, true)
    })()

    session.readyPromise.catch(() => {
      if (session.status !== 'disposed') {
        session.readyPromise = null
      }
    })

    return session.readyPromise
  }

  /**
   * Reset lingering terminal private modes, pending stale output, Kitty
   * keyboard protocol stack, and 8-column hardware tab stops when reusing an
   * existing terminal session for a newly launched coding agent. Preserves
   * user scrollback history and avoids moving the normal-buffer cursor.
   */
  resetSessionModes(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session || session.status === 'disposed') return false

    const clearedPendingBytes = session.pendingDataBytes
    session.pendingData = []
    session.pendingDataBytes = 0
    session.yieldAfterChunk = false
    session.syncBoundaryState = createSyncBoundaryState()
    this.outputScheduler.removeDirty(id)
    session.inputAdapter.reset('session-reuse')

    const isAlternateBuffer = session.terminal.buffer.active.type === 'alternate'
    const resetScrollMargins = hasNonDefaultScrollRegionOrOriginMode(session.terminal)
    const resetSequence = buildSessionReuseModeResetSequence({
      isAlternateBuffer,
      resetScrollMargins
    })
    session.terminal.write(resetSequence)

    perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_SESSION_MODES_RESET, {
      reason: 'session-reuse',
      isAlternateBuffer,
      clearedPendingBytes
    }, id)
    return true
  }

  private restartShell(id: string): void {
    const session = this.sessions.get(id)
    if (!session || !session.lastOptions) return

    this.clearPendingRestoreAnimationFrame(session)
    session.pendingViewportRestore = null
    session.pendingData = []
    session.pendingDataBytes = 0
    session.yieldAfterChunk = false
    session.syncBoundaryState = createSyncBoundaryState()
    this.outputScheduler.removeDirty(id)
    session.terminal.clear()
    session.terminal.reset()
    session.inputAdapter.reset('shell-restarted')

    void this.ensureReady(id, session.lastOptions)
  }

  dispose(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return

    session.status = 'disposed'
    session.readyPromise = null
    session.pendingData = []
    session.pendingDataBytes = 0
    session.yieldAfterChunk = false
    session.syncBoundaryState = createSyncBoundaryState()
    this.outputScheduler.unregisterTarget(id)
    this.outputVisibilityState.delete(id)
    this.staggeredDeactivateQueue.delete(id)
    const wheelAgg = this.wheelToArrowsAgg.get(id)
    if (wheelAgg?.timerId !== null && wheelAgg?.timerId !== undefined) {
      window.clearTimeout(wheelAgg.timerId)
    }
    this.wheelToArrowsAgg.delete(id)
    this.trimAgg.delete(id)
    this.protocolReplyAgg.delete(id)
    this.chunkBoundaryAgg.delete(id)
    this.unfocusedHoverAgg.delete(id)
    session.unfocusedHoverGateCleanup?.()
    session.unfocusedHoverGateCleanup = null
    this.clearPendingRestoreAnimationFrame(session)
    this.clearPendingGeometryRefreshAnimationFrame(session)
    if (this.sessions.size === 1) {
      if (this.surfaceRestoreTimeoutId !== null) {
        window.clearTimeout(this.surfaceRestoreTimeoutId)
        this.surfaceRestoreTimeoutId = null
      }
      this.clearVisibilitySettleFlushTimer()
      this.visibilityRestoredAtMs = 0
      this.pendingSurfaceRestoreReason = null
      this.pendingSurfaceRestoreCoalescedWindowFocus = false
      if (this.surfaceRestoreAnimationFrameId !== null) {
        cancelAnimationFrame(this.surfaceRestoreAnimationFrameId)
        this.surfaceRestoreAnimationFrameId = null
      }
    }

    // Data/exit IPC listeners are global; no per-session cleanup needed
    window.electronAPI.terminal.dispose(id)
    session.renderer.dispose()
    session.inputAdapter.dispose()
    for (const disposable of session.standardsDisposables) {
      try {
        disposable.dispose()
      } catch {
        // Ignore parser disposable cleanup errors during teardown
      }
    }
    session.standardsDisposables = []
    session.terminal.dispose()

    if (this.activeInteractiveTerminalId === id) {
      this.activeInteractiveTerminalId = null
    }
    this.sessions.delete(id)
  }

  private writeTerminalData(session: TerminalSession, data: string, onParsed?: () => void): void {
    // Just hand the bytes to xterm. xterm's native isUserScrolling handles
    // auto-follow: if the user is at the bottom we stay at the bottom; if they
    // scrolled up we keep their position. No programmatic scroll on output.
    const t0 = performance.now()
    const traceStartUs = performanceTrace.nowUs()
    const flowId = performanceTrace.getActiveTerminalFlow(session.id)
    session.terminal.write(data, onParsed)
    const durationMs = performance.now() - t0
    perfMonitor.recordXtermWrite(durationMs)
    perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_XTERM_WRITE, {
      bytes: data.length,
      durationMs: +durationMs.toFixed(2)
    }, session.id)
    performanceTrace.recordComplete('terminal.render.flush', traceStartUs, {
      terminalId: session.id,
      visible: session.visible,
      bytes: data.length,
      pendingBytes: session.pendingDataBytes,
      xtermDurationMs: +durationMs.toFixed(3),
      flowId: flowId ?? undefined
    }, 'terminal')
    if (flowId) {
      performanceTrace.recordFlowEnd('terminal.render.flush', flowId, {
        terminalId: session.id,
        bytes: data.length,
        xtermDurationMs: +durationMs.toFixed(3)
      }, 'terminal')
    }
  }

  private activateInteractiveBoost(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    session.interactiveBoostUntil = performance.now() + INTERACTIVE_BOOST_WINDOW_MS
    this.activeInteractiveTerminalId = id
    inputPriorityLane.noteFocusedTaskInput(80)
    this.outputScheduler.markDirty(id, true)
    window.electronAPI.terminal.notifyInteractiveInput(id)
  }

  private shouldUseInteractiveBoost(session: TerminalSession): boolean {
    return (
      this.isOutputActive(session) &&
      this.activeInteractiveTerminalId === session.id &&
      performance.now() < session.interactiveBoostUntil
    )
  }
}

export const terminalSessionManager = new TerminalSessionManager()

// GPU-process crash recovery subscription. Deliberately NOT a module-scope
// side effect (a top-level electronAPI access here changed bundle
// initialization order and destabilized the whole TFA suite) — the first
// mounted TerminalGrid calls this from an effect; the guard makes it
// idempotent across tabs and remounts. Chromium never delivers
// webglcontextlost on the Electron 39 ANGLE-Metal Space-switch crash, so
// the main process watches child-process-gone and this listener
// force-recreates every visible pane's WebGL against the respawned GPU
// process.
let gpuCrashRecoverySubscribed = false
export function ensureGpuCrashRecoverySubscription(): void {
  if (gpuCrashRecoverySubscribed) return
  gpuCrashRecoverySubscribed = true
  window.electronAPI?.system?.onGpuProcessGone?.((info) => {
    terminalSessionManager.recoverRendererSurfacesAfterGpuCrash(info)
  })
}

// Visibility-watchdog recovery subscription (same idempotent pattern as the
// GPU one above). The main process pushes this after detecting "window
// visible but renderer stuck hidden" and applying an occlusion nudge —
// Chromium's own visibilitychange never fired on that path (2026-07-20
// incident: visibilityState stayed 'hidden' for 10 h with the window
// frontmost), so surfaces are resumed as if `visibilitychange -> visible`
// had been delivered.
let visibilityRecoverySubscribed = false
export function ensureVisibilityRecoverySubscription(): void {
  if (visibilityRecoverySubscribed) return
  visibilityRecoverySubscribed = true
  window.electronAPI?.system?.onVisibilityRecoveryPush?.((info) => {
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_VISIBILITY_RECOVERY_PUSH_RECEIVED, {
      nudge: info?.nudge ?? 'unknown',
      visibilityState: document.visibilityState
    })
    terminalSessionManager.notifyHostSurfaceEvent('document-visible')
  })
}

// Expose for E2E testing / explicit debug sessions only.
if (shouldExposeRendererDebugGlobal(window.electronAPI?.debug, { allowDebug: true })) {
  ;(window as any).__terminalSessionManager = terminalSessionManager
}

// Repro hooks for the "blank Task after desktop swipe" autotest. These mutate
// live terminal state (clear the WebGL canvas, force GPU context loss /
// restore), so they're gated behind autotest mode — exposing them in normal
// app runs would let any renderer script blank a user's terminal.
if (window.electronAPI?.debug?.autotest) {
  ;(window as any).__blankTaskRepro = {
    triggerWebglLoss: (id?: string) => terminalSessionManager.triggerRealWebglContextLossForRepro(id),
    forceWebglRestore: (id?: string) => terminalSessionManager.forceWebglContextRestoreForRepro(id),
    phantomBlank: (id?: string) => terminalSessionManager.simulatePhantomBlankForRepro(id),
    runVisibilityRoundtrip: async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('blur'))
      await new Promise((resolve) => setTimeout(resolve, 200))
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      return { dispatched: true }
    },
    getFocusedTerminalId: () => terminalSessionManager.getFocusedTerminalId(),
    getSessionDebugState: (id?: string) => {
      const tid = id ?? terminalSessionManager.getFocusedTerminalId()
      return tid ? terminalSessionManager.getSessionDebugState(tid) : null
    }
  }
}
