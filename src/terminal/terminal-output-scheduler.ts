/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { inputPriorityLane } from './input-priority-lane'
import { perfTrace, perfTraceTask } from '../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../utils/perf-trace-names'

export type TerminalProtocolReplyKind =
  | 'decrpm'
  | 'da'
  | 'cpr-dsr'
  | 'xtwinops'
  | 'kitty-kb'
  | 'focus'
  | 'mouse'
  | 'dcs-osc'

const DECRPM_REPLY_RE = /^\x1b\[\??[0-9;]+\$y$/
const DA_REPLY_RE = /^\x1b\[[?>=][0-9;]*c$/
const DSR_REPLY_RE = /^\x1b\[\??[0-9;]+n$/
const CPR_REPLY_RE = /^\x1b\[\??[0-9]+;[0-9]+R$/
const XTWINOPS_REPLY_RE = /^\x1b\[[468];[0-9]+;[0-9]+t$/
const KITTY_KB_QUERY_REPLY_RE = /^\x1b\[\?[0-9;]*u$/
const SGR_MOUSE_REPORT_RE = /^\x1b\[<[0-9;]+[Mm]$/
const DCS_REPLY_RE = /^\x1bP[\s\S]*(?:\x07|\x1b\\)$/
const OSC_QUERY_REPLY_RE = /^\x1b\][0-9]+;[\s\S]*(?:\x07|\x1b\\)$/

/**
 * Classify automatic terminal protocol responses and non-keyboard event reports
 * emitted by xterm.js through `terminal.onData(...)` so they are forwarded to
 * the child PTY without falsely activating `interactiveBoost` or polluting
 * keystroke-to-echo latency measurements.
 */
export function classifyAutomatedTerminalProtocolReply(data: string): TerminalProtocolReplyKind | null {
  if (!data || data.charCodeAt(0) !== 0x1b) return null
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

export function containsTerminalEscapeSequence(data: string): boolean {
  return data.includes('\x1b') || data.includes('\x9b')
}

export interface SafeTerminalChunkSplit {
  index: number
  backoffBytes: number
  reason: 'none' | 'surrogate' | 'escape'
}

const MAX_ESCAPE_SEQUENCE_LOOKBACK = 64
const INCOMPLETE_CSI_RE = /^\x1b\[[\x20-\x3f]*$/
const INCOMPLETE_ESC_INTERMEDIATE_RE = /^\x1b[\x20-\x2f]+$/

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isIncompleteEscapeTail(tail: string): boolean {
  if (tail.length === 1) return true
  const second = tail.charAt(1)
  if (second === '[') {
    return INCOMPLETE_CSI_RE.test(tail)
  }
  if (second === 'O' || second === 'N') {
    return tail.length === 2
  }
  if (second === ']' || second === 'P' || second === '_' || second === '^') {
    return !tail.includes('\x07')
  }
  return INCOMPLETE_ESC_INTERMEDIATE_RE.test(tail)
}

/**
 * Find a safe cut index `<= maxLen` when slicing a large pending terminal chunk
 * so renderer-side frame chunking never splits a UTF-16 surrogate pair or a
 * short trailing `ESC` / `CSI` / `OSC` sequence across `terminal.write` calls.
 */
export function findSafeTerminalChunkSplitIndex(
  text: string,
  maxLen: number,
  allowZero = false
): SafeTerminalChunkSplit {
  if (maxLen <= 0) {
    return { index: 0, backoffBytes: 0, reason: 'none' }
  }
  if (text.length <= maxLen) {
    return { index: text.length, backoffBytes: 0, reason: 'none' }
  }

  let cut = maxLen
  let reason: SafeTerminalChunkSplit['reason'] = 'none'

  if (cut < text.length && isHighSurrogate(text.charCodeAt(cut - 1))) {
    if (cut > 1 || allowZero) {
      cut -= 1
      reason = 'surrogate'
    }
  }

  if (cut > 0) {
    const searchStart = Math.max(0, cut - MAX_ESCAPE_SEQUENCE_LOOKBACK)
    const escIdx = text.lastIndexOf('\x1b', cut - 1)
    if (escIdx >= searchStart) {
      const tail = text.slice(escIdx, cut)
      if (isIncompleteEscapeTail(tail) && (escIdx > 0 || allowZero)) {
        cut = escIdx
        reason = 'escape'
      }
    }
  }

  if (cut === 0 && !allowZero) {
    const fallback = maxLen >= 2 && isHighSurrogate(text.charCodeAt(maxLen - 1)) ? maxLen - 1 : maxLen
    return {
      index: fallback,
      backoffBytes: maxLen - fallback,
      reason: fallback < maxLen ? 'surrogate' : 'none'
    }
  }

  return {
    index: cut,
    backoffBytes: maxLen - cut,
    reason: cut < maxLen ? reason : 'none'
  }
}

export interface TerminalOutputTarget {
  id: string
  hasPendingData: () => boolean
  isOutputActive: () => boolean
  isInteractive: () => boolean
  consumeChunk: (maxBytes: number) => string | null
  writeData: (data: string) => void
}

type TerminalOutputQueueName = 'focused-task' | 'visible-task' | 'background'

interface TerminalOutputSchedulerOptions {
  batchIntervalMs?: number
  minFlushIntervalMs?: number
  visibleFrameBudgetMs?: number
  inputPressureFrameBudgetMs?: number
  focusedFrameBudgetMs?: number
  normalFrameBudgetMs?: number
  interactiveFrameBudgetMs?: number
  visibleChunkBytes?: number
  focusedChunkBytes?: number
  normalChunkBytes?: number
  interactiveChunkBytes?: number
  backgroundChunkBytes?: number
  promptInputMaxYieldMs?: number
  inputPressureMaxYieldMs?: number
}

const DEFAULT_OPTIONS: Required<TerminalOutputSchedulerOptions> = {
  batchIntervalMs: 0,
  minFlushIntervalMs: 0,
  visibleFrameBudgetMs: 5,
  inputPressureFrameBudgetMs: 1.5,
  focusedFrameBudgetMs: 8,
  normalFrameBudgetMs: 5,
  interactiveFrameBudgetMs: 8,
  visibleChunkBytes: 64 * 1024,
  focusedChunkBytes: 128 * 1024,
  normalChunkBytes: 64 * 1024,
  interactiveChunkBytes: 128 * 1024,
  backgroundChunkBytes: 16 * 1024,
  promptInputMaxYieldMs: 220,
  inputPressureMaxYieldMs: 220
}

const QUEUE_ORDER: TerminalOutputQueueName[] = ['focused-task', 'visible-task', 'background']

export class TerminalOutputScheduler {
  private readonly options: Required<TerminalOutputSchedulerOptions>
  private readonly targets = new Map<string, TerminalOutputTarget>()
  private readonly queues: Record<TerminalOutputQueueName, string[]> = {
    'focused-task': [],
    'visible-task': [],
    background: []
  }
  private readonly queuedLaneById = new Map<string, TerminalOutputQueueName>()
  private scheduled = false
  private waitingOnDelayTimer = false
  private timeoutId: number | null = null
  private animationFrameId: number | null = null
  private promptInputPressureStartedAt: number | null = null

  constructor(options: TerminalOutputSchedulerOptions = {}) {
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
      batchIntervalMs: options.batchIntervalMs ?? options.minFlushIntervalMs ?? DEFAULT_OPTIONS.batchIntervalMs,
      visibleFrameBudgetMs: options.visibleFrameBudgetMs ?? options.normalFrameBudgetMs ?? DEFAULT_OPTIONS.visibleFrameBudgetMs,
      focusedFrameBudgetMs: options.focusedFrameBudgetMs ?? options.interactiveFrameBudgetMs ?? DEFAULT_OPTIONS.focusedFrameBudgetMs,
      visibleChunkBytes: options.visibleChunkBytes ?? options.normalChunkBytes ?? DEFAULT_OPTIONS.visibleChunkBytes,
      focusedChunkBytes: options.focusedChunkBytes ?? options.interactiveChunkBytes ?? DEFAULT_OPTIONS.focusedChunkBytes,
      promptInputMaxYieldMs: options.promptInputMaxYieldMs ?? options.inputPressureMaxYieldMs ?? DEFAULT_OPTIONS.promptInputMaxYieldMs
    }
  }

  registerTarget(target: TerminalOutputTarget): void {
    this.targets.set(target.id, target)
  }

  unregisterTarget(id: string): void {
    this.targets.delete(id)
    this.removeDirty(id)
  }

  removeDirty(id: string): void {
    const lane = this.queuedLaneById.get(id)
    if (!lane) return
    this.queuedLaneById.delete(id)
    this.removeFromQueue(lane, id)
  }

  markDirty(id: string, interactive = false): void {
    const target = this.targets.get(id)
    if (!target || !target.hasPendingData()) {
      this.removeDirty(id)
      return
    }

    if (!target.isOutputActive()) {
      this.removeDirty(id)
      return
    }

    const lane = this.classifyTarget(target, interactive)
    this.enqueue(id, lane, lane === 'focused-task')
    this.schedule(lane === 'focused-task')
  }

  flushSoon(): void {
    this.schedule(true)
  }

  private classifyTarget(target: TerminalOutputTarget, interactive: boolean): TerminalOutputQueueName {
    if (interactive || target.isInteractive()) return 'focused-task'
    if (target.isOutputActive()) return 'visible-task'
    return 'background'
  }

  private enqueue(id: string, lane: TerminalOutputQueueName, front: boolean): void {
    const existingLane = this.queuedLaneById.get(id)
    if (existingLane === lane) return
    if (existingLane) {
      this.removeFromQueue(existingLane, id)
    }

    this.queuedLaneById.set(id, lane)
    if (front) {
      this.queues[lane].unshift(id)
    } else {
      this.queues[lane].push(id)
    }
  }

  private removeFromQueue(lane: TerminalOutputQueueName, id: string): void {
    const queue = this.queues[lane]
    const index = queue.indexOf(id)
    if (index >= 0) {
      queue.splice(index, 1)
    }
  }

  private schedule(immediate: boolean, minDelayMs = 0): void {
    const scheduleFrame = () => {
      this.waitingOnDelayTimer = false
      this.animationFrameId = requestAnimationFrame(() => {
        this.animationFrameId = null
        this.flush()
      })

      this.timeoutId = window.setTimeout(() => {
        this.timeoutId = null
        this.flush()
      }, Math.max(32, this.options.batchIntervalMs * 2))
    }

    if (this.scheduled) {
      // Fix priority inversion: when focused/interactive work arrives while a
      // slower batch delay timer is still pending, cancel the delay timer and
      // align immediately with the next animation frame.
      if (immediate && this.waitingOnDelayTimer) {
        this.clearScheduledHandles()
        perfTrace(PERF_TRACE_EVENT.RENDERER_TERMINAL_SCHEDULER_PREEMPTED, {
          batchIntervalMs: this.options.batchIntervalMs,
          focusedQueueDepth: this.queues['focused-task'].length
        })
        scheduleFrame()
      }
      return
    }

    this.scheduled = true

    const delay = immediate ? 0 : Math.max(minDelayMs, this.options.batchIntervalMs)
    if (delay <= 0) {
      scheduleFrame()
      return
    }

    this.waitingOnDelayTimer = true
    this.timeoutId = window.setTimeout(() => {
      this.timeoutId = null
      this.waitingOnDelayTimer = false
      scheduleFrame()
    }, delay)
  }

  private clearScheduledHandles(): void {
    this.waitingOnDelayTimer = false
    if (this.timeoutId !== null) {
      window.clearTimeout(this.timeoutId)
      this.timeoutId = null
    }
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId)
      this.animationFrameId = null
    }
  }

  private hasQueuedWork(): boolean {
    return QUEUE_ORDER.some((lane) => this.queues[lane].length > 0)
  }

  private shouldDeferForPromptInput(): boolean {
    if (!inputPriorityLane.shouldYieldToPromptInput()) {
      this.promptInputPressureStartedAt = null
      return false
    }

    const now = performance.now()
    if (this.promptInputPressureStartedAt === null) {
      this.promptInputPressureStartedAt = now
    }

    return now - this.promptInputPressureStartedAt < this.options.promptInputMaxYieldMs
  }

  private getFrameBudgetMs(): number {
    if (inputPriorityLane.shouldYieldToPromptInput()) {
      return this.options.inputPressureFrameBudgetMs
    }
    if (this.queues['focused-task'].length > 0) {
      return this.options.focusedFrameBudgetMs
    }
    if (inputPriorityLane.hasRecentFocusedTaskInput()) {
      return this.options.inputPressureFrameBudgetMs
    }
    return this.options.visibleFrameBudgetMs
  }

  private getChunkBytes(lane: TerminalOutputQueueName): number {
    if (lane === 'focused-task') return this.options.focusedChunkBytes
    if (lane === 'background') return this.options.backgroundChunkBytes
    return this.options.visibleChunkBytes
  }

  private nextTarget(lane: TerminalOutputQueueName): TerminalOutputTarget | null {
    const queue = this.queues[lane]
    const checked = queue.length

    for (let index = 0; index < checked; index++) {
      const id = queue.shift()
      if (!id) return null

      const target = this.targets.get(id)
      if (!target || !target.hasPendingData() || !target.isOutputActive()) {
        this.queuedLaneById.delete(id)
        continue
      }

      this.queuedLaneById.delete(id)
      return target
    }

    return null
  }

  private requeueIfNeeded(target: TerminalOutputTarget, lane: TerminalOutputQueueName): void {
    if (!target.hasPendingData() || !target.isOutputActive()) return
    const nextLane = this.classifyTarget(target, target.isInteractive())
    this.enqueue(target.id, nextLane, false)
  }

  private flush(): void {
    if (!this.scheduled) return
    this.scheduled = false
    this.clearScheduledHandles()

    if (!this.hasQueuedWork()) return

    if (this.shouldDeferForPromptInput()) {
      this.schedule(false, Math.max(16, this.options.batchIntervalMs))
      return
    }

    const startedAt = performance.now()
    const frameBudgetMs = this.getFrameBudgetMs()
    let processed = 0
    const processedByTarget = new Map<string, number>()

    for (const lane of QUEUE_ORDER) {
      while (performance.now() - startedAt < frameBudgetMs) {
        const target = this.nextTarget(lane)
        if (!target) break

        const chunk = target.consumeChunk(this.getChunkBytes(lane))
        if (chunk) {
          target.writeData(chunk)
          processed++
          processedByTarget.set(target.id, (processedByTarget.get(target.id) ?? 0) + chunk.length)
        }

        this.requeueIfNeeded(target, lane)
      }

      if (performance.now() - startedAt >= frameBudgetMs) {
        break
      }
    }

    const elapsedMs = performance.now() - startedAt
    // Global scheduler heartbeat — aggregate across tasks, lands on the
    // renderer's main WebContents track so the scheduler's own cost is
    // visible independent of any one Task's lane.
    perfTrace(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_SCHEDULER_FLUSH, {
      processed,
      durationMs: +elapsedMs.toFixed(2),
      frameBudgetMs: +frameBudgetMs.toFixed(2),
      targets: processedByTarget.size,
      budgetHit: elapsedMs >= frameBudgetMs
    })
    // Per-Task slice so each Task's row also shows when the scheduler
    // serviced it — makes end-to-end latency readable without a JOIN.
    for (const [termId, bytes] of processedByTarget) {
      perfTraceTask(PERF_TRACE_EVENT.RENDERER_TERMINAL_DATA_SCHEDULER_FLUSH, {
        bytes,
        durationMs: +elapsedMs.toFixed(2)
      }, termId)
    }

    if (this.hasQueuedWork()) {
      this.schedule(processed > 0 && this.queues['focused-task'].length > 0)
    }
  }
}
