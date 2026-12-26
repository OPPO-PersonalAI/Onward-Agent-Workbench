/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalFocusRestoreReason =
  | 'window-focus'
  | 'shortcut-activated'
  | 'shortcut-terminal'

export type TerminalFocusRequestReason =
  | TerminalFocusRestoreReason
  | 'layout-sync'
  | 'attach'
  | 'pointer-select'

type PointerTargetKind = 'terminal' | 'input' | 'other'

const POINTER_SUPPRESS_MS = 450

const EDITABLE_OR_PROMPT_FOCUS_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '.prompt-notebook',
  '.monaco-editor',
  '.project-editor'
].join(', ')

export interface OverlayCloseFocusRestoreInput {
  overlayStillOpen: boolean
  switchedToPromptPanel: boolean
  activeElementIsEditableOrPrompt: boolean
}

/**
 * Decide whether closing an overlay (Settings, ChangeLog, FeedbackModal)
 * should restore focus to the active terminal on the next animation frame.
 *
 * Returning false prevents a delayed rAF from stealing focus after the overlay
 * reopened, after closing Settings directly into the Prompt panel, or after
 * focus has already moved into an editable control or the Prompt notebook.
 */
export function shouldRestoreTerminalFocusOnOverlayClose(
  input: OverlayCloseFocusRestoreInput
): boolean {
  if (input.overlayStillOpen) return false
  if (input.switchedToPromptPanel) return false
  if (input.activeElementIsEditableOrPrompt) return false
  return true
}

export function isEditableOrPromptFocusElement(element: Element | null): boolean {
  if (!element) return false
  if ((element as HTMLElement).isContentEditable === true) return true
  if (typeof element.closest === 'function') {
    return Boolean(element.closest(EDITABLE_OR_PROMPT_FOCUS_SELECTOR))
  }
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function classifyPointerTarget(target: EventTarget | null): PointerTargetKind {
  if (!(target instanceof Element)) return 'other'

  if (target.closest('.xterm, .terminal-grid-cell, [data-terminal-id]')) {
    return 'terminal'
  }

  if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor, .project-editor')) {
    return 'input'
  }

  return 'other'
}

class FocusCoordinator {
  private lastPointerAt = 0
  private lastPointerTarget: PointerTargetKind = 'other'

  notePointerDown(target: EventTarget | null): void {
    this.lastPointerAt = performance.now()
    this.lastPointerTarget = classifyPointerTarget(target)
  }

  shouldRestoreTerminal(reason: TerminalFocusRestoreReason): boolean {
    if (reason === 'shortcut-activated' || reason === 'shortcut-terminal') {
      return true
    }
    return !this.isRecentPointer()
  }

  shouldRestoreInput(reason: TerminalFocusRestoreReason): boolean {
    if (reason === 'shortcut-activated') {
      return true
    }
    return !this.isRecentPointer()
  }

  shouldApplyFocusRequest(reason: TerminalFocusRequestReason): boolean {
    if (reason === 'shortcut-activated' || reason === 'shortcut-terminal') {
      return true
    }

    if (!this.isRecentPointer()) {
      return true
    }

    return false
  }

  getDebugState(): { recentPointer: boolean; pointerTarget: PointerTargetKind } {
    return {
      recentPointer: this.isRecentPointer(),
      pointerTarget: this.lastPointerTarget
    }
  }

  private isRecentPointer(): boolean {
    return performance.now() - this.lastPointerAt <= POINTER_SUPPRESS_MS
  }
}

export const focusCoordinator = new FocusCoordinator()
