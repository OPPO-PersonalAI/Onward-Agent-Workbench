/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure resize-scheduling policy for TerminalGrid + TerminalSessionManager.
 *
 * Separates three distinct resize regimes:
 *   1. Discrete layout transitions (Prompt panel open/collapse, Settings toggle,
 *      dock change, Task layout switch, drag end): run visual xterm fit AND
 *      PTY `SIGWINCH` sync immediately on the next frame.
 *   2. Continuous pointer drags (outer Prompt or Settings resizer): keep
 *      visual xterm fit live per-frame (skipping sub-cell pixel deltas that do
 *      not change `(cols, rows)`), while throttling PTY `SIGWINCH` IPC to avoid
 *      flooding interactive TUIs (Claude Code / vim / zsh) with dozens of
 *      back-to-back redraws, then flushing immediately on drag end.
 *   3. Post-visibility-restore settle window (right after `document` becomes
 *      visible from hidden/minimized): keep visual xterm fit live immediately,
 *      while deferring PTY `SIGWINCH` sync across the short OS work-area settle
 *      window so transient 1–2 frame geometry bounces (e.g. Windows taskbar
 *      restore `49 -> 51 -> 49` within ~30 ms) coalesce into zero spurious
 *      `pty.resize` calls.
 */

export const DRAG_PTY_SYNC_INTERVAL_MS = 80
export const VISIBILITY_RESTORE_PTY_SETTLE_MS = 120

export const ACTIVE_PANEL_RESIZE_BODY_CLASSES = [
  'resizing-prompt-panel',
  'resizing-prompt-panel-vertical',
  'resizing-settings-panel'
] as const

export const PANEL_RESIZE_END_EVENT = 'onward:panel-resize-end'

export interface ResizeFitDecision {
  deferPtySync: boolean
  scheduleTrailingPtyFlushMs: number | null
}

export interface SubCellFitCheckInput {
  force: boolean
  currentCols: number
  currentRows: number
  proposedCols: number | null | undefined
  proposedRows: number | null | undefined
}

export interface OuterDragPreviewInput<P extends string> {
  dragPreview: { position: P; size: number } | null
  position: P
  storedSize: number
}

/**
 * Check whether any active panel-resize body class is currently set.
 */
export function isActivePanelDragFromClasses(
  classList: { contains: (cls: string) => boolean } | ReadonlyArray<string> | null | undefined
): boolean {
  if (!classList) return false
  if (Array.isArray(classList)) {
    return ACTIVE_PANEL_RESIZE_BODY_CLASSES.some((cls) => classList.includes(cls))
  }
  return ACTIVE_PANEL_RESIZE_BODY_CLASSES.some((cls) => (classList as { contains: (c: string) => boolean }).contains(cls))
}

/**
 * Return the remaining milliseconds inside the post-visibility-restore PTY
 * settle window, or `null` when the window is inactive or already elapsed.
 * Shared by `TerminalGrid` resize scheduling and `TerminalSessionManager`
 * surface restoration so platform-specific resume debounce timers (e.g. 80 ms
 * on macOS) never flush transient dimensions to the PTY before the 120 ms
 * settle window closes.
 */
export function getRemainingVisibilityRestoreSettleMs(
  nowMs: number,
  visibilityRestoredAtMs: number,
  visibilitySettleMs: number = VISIBILITY_RESTORE_PTY_SETTLE_MS
): number | null {
  if (visibilityRestoredAtMs <= 0 || visibilitySettleMs <= 0) return null
  const sinceRestore = nowMs - visibilityRestoredAtMs
  if (sinceRestore >= 0 && sinceRestore < visibilitySettleMs) {
    return Math.max(1, Math.ceil(visibilitySettleMs - sinceRestore))
  }
  return null
}

/**
 * Decide whether a container resize pass should sync PTY size immediately or
 * defer it behind the post-visibility-restore settle window or drag throttle.
 */
export function decideResizePtySync(params: {
  isPanelDrag: boolean
  nowMs: number
  lastPtySyncAtMs: number
  throttleMs?: number
  visibilityRestoredAtMs?: number
  visibilitySettleMs?: number
}): ResizeFitDecision {
  const remainingSettleMs = getRemainingVisibilityRestoreSettleMs(
    params.nowMs,
    params.visibilityRestoredAtMs ?? 0,
    params.visibilitySettleMs ?? VISIBILITY_RESTORE_PTY_SETTLE_MS
  )
  if (remainingSettleMs !== null) {
    return {
      deferPtySync: true,
      scheduleTrailingPtyFlushMs: remainingSettleMs
    }
  }

  const throttleMs = params.throttleMs ?? DRAG_PTY_SYNC_INTERVAL_MS
  if (!params.isPanelDrag) {
    return { deferPtySync: false, scheduleTrailingPtyFlushMs: null }
  }
  const elapsed = params.nowMs - params.lastPtySyncAtMs
  if (params.lastPtySyncAtMs <= 0 || elapsed >= throttleMs) {
    return { deferPtySync: false, scheduleTrailingPtyFlushMs: null }
  }
  return {
    deferPtySync: true,
    scheduleTrailingPtyFlushMs: Math.max(1, Math.ceil(throttleMs - elapsed))
  }
}

/**
 * Skip `fitAddon.fit()` on sub-cell pixel changes that do not alter the
 * terminal's `(cols, rows)` grid. Forced fits (font/theme/recovery) never skip.
 */
export function shouldSkipSubCellFit(input: SubCellFitCheckInput): boolean {
  if (input.force) return false
  if (
    typeof input.proposedCols !== 'number' ||
    typeof input.proposedRows !== 'number' ||
    input.proposedCols <= 0 ||
    input.proposedRows <= 0
  ) {
    return false
  }
  return (
    input.proposedCols === input.currentCols &&
    input.proposedRows === input.currentRows
  )
}

/**
 * Track element horizontal widths so vertical-only resizes (e.g. bottom Prompt
 * panel open/collapse/drag) never trigger synchronous header overflow reflows.
 */
export function didAnyObservedWidthChange(
  previousWidths: Map<unknown, number>,
  observations: ReadonlyArray<{ target: unknown; width: number }>
): boolean {
  let changed = false
  for (const obs of observations) {
    const rounded = Math.round(obs.width)
    if (rounded <= 0) continue
    const prev = previousWidths.get(obs.target)
    if (prev !== rounded) {
      previousWidths.set(obs.target, rounded)
      changed = true
    }
  }
  return changed
}

/**
 * Resolve the effective outer panel size for PromptNotebook while isolating
 * high-frequency mousemove previews from AppState persistence.
 */
export function resolveEffectiveOuterPanelSize<P extends string>(
  input: OuterDragPreviewInput<P>
): number {
  if (input.dragPreview && input.dragPreview.position === input.position) {
    return input.dragPreview.size
  }
  return input.storedSize
}
