/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { perfTrace } from '../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../utils/perf-trace-names'

type SchedulingNavigator = Navigator & {
  scheduling?: {
    isInputPending?: (options?: { includeContinuous?: boolean }) => boolean
  }
}

const PROMPT_INPUT_SELECTOR = [
  '.prompt-editor-content',
  '.prompt-editor-title',
  '.prompt-search-input'
].join(',')

const DEFAULT_INPUT_PROTECTION_MS = 140

function isPromptInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  if (typeof Element !== 'undefined') {
    if (!(target instanceof Element)) return false
    return Boolean(target.closest(PROMPT_INPUT_SELECTOR))
  }
  const maybeElement = target as { closest?: (selector: string) => unknown }
  return typeof maybeElement.closest === 'function' && Boolean(maybeElement.closest(PROMPT_INPUT_SELECTOR))
}

export class InputPriorityLane {
  private listening = false
  private promptInputUntil = 0
  private focusedTaskInputUntil = 0
  private promptFocused = false
  private focusRefreshTimerId: number | null = null
  private readonly promptReleaseListeners = new Set<() => void>()

  start(): void {
    if (this.listening || typeof document === 'undefined') return
    this.listening = true

    document.addEventListener('keydown', this.handleInputEvent, true)
    document.addEventListener('beforeinput', this.handleInputEvent, true)
    document.addEventListener('input', this.handleInputEvent, true)
    document.addEventListener('compositionstart', this.handleInputEvent, true)
    document.addEventListener('compositionupdate', this.handleInputEvent, true)
    document.addEventListener('compositionend', this.handleInputEvent, true)
    document.addEventListener('focusin', this.handleFocusEvent, true)
    document.addEventListener('focusout', this.handleFocusEvent, true)
    this.refreshPromptFocus()
  }

  stop(): void {
    if (!this.listening || typeof document === 'undefined') return
    this.listening = false

    document.removeEventListener('keydown', this.handleInputEvent, true)
    document.removeEventListener('beforeinput', this.handleInputEvent, true)
    document.removeEventListener('input', this.handleInputEvent, true)
    document.removeEventListener('compositionstart', this.handleInputEvent, true)
    document.removeEventListener('compositionupdate', this.handleInputEvent, true)
    document.removeEventListener('compositionend', this.handleInputEvent, true)
    document.removeEventListener('focusin', this.handleFocusEvent, true)
    document.removeEventListener('focusout', this.handleFocusEvent, true)
    if (this.focusRefreshTimerId !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.focusRefreshTimerId)
      this.focusRefreshTimerId = null
    }
  }

  noteHighPriorityInput(windowMs = DEFAULT_INPUT_PROTECTION_MS): void {
    this.notePromptInput(windowMs)
  }

  notePromptInput(windowMs = DEFAULT_INPUT_PROTECTION_MS): void {
    this.promptInputUntil = Math.max(this.promptInputUntil, performance.now() + windowMs)
  }

  /**
   * Immediately release an active prompt-typing deferral window (e.g. when a
   * validated prompt send dispatches or focus leaves the prompt editor) so
   * resulting TUI echoes flush immediately. Intentionally preserves
   * `promptFocused` so subsequent keystrokes while the editor remains focused
   * keep `isInputPending()` protection.
   */
  releasePromptInput(reason: 'send' | 'blur' = 'send'): void {
    const remainingMs = this.promptInputUntil - performance.now()
    const wasActive = remainingMs > 0
    this.promptInputUntil = 0
    if (!wasActive) return
    perfTrace(PERF_TRACE_EVENT.RENDERER_PROMPT_INPUT_RELEASED, {
      reason,
      remainingMs: +remainingMs.toFixed(2)
    })
    for (const listener of this.promptReleaseListeners) {
      listener()
    }
  }

  onPromptInputReleased(listener: () => void): () => void {
    this.promptReleaseListeners.add(listener)
    return () => {
      this.promptReleaseListeners.delete(listener)
    }
  }

  noteFocusedTaskInput(windowMs = DEFAULT_INPUT_PROTECTION_MS): void {
    this.focusedTaskInputUntil = Math.max(this.focusedTaskInputUntil, performance.now() + windowMs)
  }

  hasRecentHighPriorityInput(): boolean {
    return this.hasRecentPromptInput() || this.hasRecentFocusedTaskInput()
  }

  hasRecentPromptInput(): boolean {
    return performance.now() < this.promptInputUntil
  }

  hasRecentFocusedTaskInput(): boolean {
    return performance.now() < this.focusedTaskInputUntil
  }

  shouldYieldToPromptInput(): boolean {
    if (this.hasRecentPromptInput()) return true
    if (!this.promptFocused) return false
    return this.hasBrowserInputPending()
  }

  shouldYieldToInput(): boolean {
    if (this.shouldYieldToPromptInput()) return true
    if (this.hasRecentFocusedTaskInput()) return true
    return this.hasBrowserInputPending()
  }

  private hasBrowserInputPending(): boolean {
    if (typeof navigator === 'undefined') return false
    const scheduling = (navigator as SchedulingNavigator).scheduling
    try {
      return scheduling?.isInputPending?.({ includeContinuous: false }) === true
    } catch {
      return false
    }
  }

  private handleInputEvent = (event: Event): void => {
    if (!isPromptInputTarget(event.target)) return
    this.promptFocused = true
    this.notePromptInput()
  }

  private handleFocusEvent = (): void => {
    if (this.focusRefreshTimerId !== null) {
      window.clearTimeout(this.focusRefreshTimerId)
    }
    this.focusRefreshTimerId = window.setTimeout(() => {
      this.focusRefreshTimerId = null
      this.refreshPromptFocus()
    }, 0)
  }

  private refreshPromptFocus(): void {
    const wasFocused = this.promptFocused
    const nextFocused = isPromptInputTarget(document.activeElement)
    this.promptFocused = nextFocused
    if (wasFocused && !nextFocused) {
      this.releasePromptInput('blur')
    }
  }
}

export const inputPriorityLane = new InputPriorityLane()

if (typeof window !== 'undefined') {
  const debugAPI = (window as unknown as { electronAPI?: { debug?: { autotest?: boolean; enabled?: boolean } } }).electronAPI?.debug
  if (debugAPI?.autotest || debugAPI?.enabled) {
    ;(window as unknown as { __onwardInputPriorityLane?: InputPriorityLane }).__onwardInputPriorityLane = inputPriorityLane
  }
}
