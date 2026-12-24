/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure, DOM-agnostic overflow priority controller for a Task terminal header
 * bar (`.terminal-grid-header-left`).
 *
 * Option 2B survival order (highest-value repo identity survives longest):
 *   0. `expanded` — all items at full natural width.
 *   1. `cwd-collapsed` — collapse `.terminal-grid-adaptive-cwd` into its 14px
 *      folder icon (full path remains on hover).
 *   2. `title-and-branch-shrunk` — allow `.terminal-grid-title` and
 *      `.terminal-grid-branch` to shrink and truncate with `text-overflow:
 *      ellipsis` while keeping `.terminal-grid-adaptive-repo` (Git repo name)
 *      100% expanded and unclipped.
 *   3. `repo-shrunk` — when even shrunk title + branch still overflow (e.g. a
 *      very long repository name or tighter pane), allow
 *      `.terminal-grid-adaptive-repo` to truncate with ellipsis down to its
 *      legible floor before falling back to an icon.
 *   4. `repo-collapsed` (last resort, ultra-narrow panes) — collapse
 *      `.terminal-grid-adaptive-repo` into its 14px box icon (hover-reveal).
 */

export const TERMINAL_HEADER_OVERFLOW_CLASSES = {
  collapseAdaptive: 'adaptive-force-collapsed',
  shrinkTitle: 'title-allow-shrink',
  shrinkBranch: 'branch-allow-shrink',
  shrinkRepo: 'repo-allow-shrink'
} as const

/**
 * Minimum legible pixel floors matching `TerminalGrid.css`. Elements whose
 * natural width is already at or below their floor skip `*-allow-shrink` so
 * CSS `min-width` never artificially stretches a short title/branch/repo chip
 * (e.g. `"apps"` at ~38px or `"Task 1"` at ~44px).
 */
export const TERMINAL_HEADER_SHRINK_FLOORS = {
  titlePx: 48,
  branchPx: 60,
  repoPx: 64
} as const

export type TerminalHeaderOverflowStage =
  | 'expanded'
  | 'cwd-collapsed'
  | 'title-and-branch-shrunk'
  | 'repo-shrunk'
  | 'repo-collapsed'

export interface TerminalHeaderClassListLike {
  add: (className: string) => void
  remove: (className: string) => void
}

export interface TerminalHeaderElementLike {
  classList: TerminalHeaderClassListLike
  /**
   * Optional measured natural width (in px) after Stage 0 reset. When provided
   * and positive, `*-allow-shrink` is only applied if `offsetWidth` exceeds the
   * element's CSS `min-width` floor.
   */
  offsetWidth?: number
}

export interface TerminalHeaderOverflowTargets {
  titleEl: TerminalHeaderElementLike | null
  branchEl: TerminalHeaderElementLike | null
  repoEl: TerminalHeaderElementLike | null
  cwdEl: TerminalHeaderElementLike | null
  /** Reflow + return true if `.terminal-grid-header-left` still overflows. */
  isOverflowing: () => boolean
}

function canShrinkElement(el: TerminalHeaderElementLike | null, floorPx: number): boolean {
  if (!el) return false
  if (typeof el.offsetWidth === 'number' && el.offsetWidth > 0) {
    return el.offsetWidth > floorPx
  }
  return true
}

export function applyTerminalHeaderOverflow(
  targets: TerminalHeaderOverflowTargets
): TerminalHeaderOverflowStage {
  const { titleEl, branchEl, repoEl, cwdEl, isOverflowing } = targets

  cwdEl?.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)
  titleEl?.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle)
  branchEl?.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch)
  repoEl?.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo)
  repoEl?.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)

  if (!isOverflowing()) {
    return 'expanded'
  }

  // Snapshot natural widths once right after Stage 0 reset (already laid out
  // by `isOverflowing()` above) so short chips are never stretched by min-width.
  const titleShrinkable = canShrinkElement(titleEl, TERMINAL_HEADER_SHRINK_FLOORS.titlePx)
  const branchShrinkable = canShrinkElement(branchEl, TERMINAL_HEADER_SHRINK_FLOORS.branchPx)
  const repoShrinkable = canShrinkElement(repoEl, TERMINAL_HEADER_SHRINK_FLOORS.repoPx)

  // Stage 1: collapse CWD chip first.
  if (cwdEl) {
    cwdEl.classList.add(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)
    if (!isOverflowing()) {
      return 'cwd-collapsed'
    }
  }

  // Stage 2: shrink/truncate title + branch while preserving full repo name text.
  if (titleShrinkable || branchShrinkable) {
    if (titleShrinkable) {
      titleEl?.classList.add(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle)
    }
    if (branchShrinkable) {
      branchEl?.classList.add(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch)
    }
    if (!isOverflowing()) {
      return 'title-and-branch-shrunk'
    }
  }

  // Stage 3: allow unusually long repo names to truncate with ellipsis before
  // resorting to a 14px icon.
  if (repoEl && repoShrinkable) {
    repoEl.classList.add(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo)
    if (!isOverflowing()) {
      return 'repo-shrunk'
    }
    repoEl.classList.remove(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo)
  }

  // Stage 4 (last resort, ultra-narrow panes): collapse repo chip to 14px icon.
  if (repoEl) {
    repoEl.classList.add(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)
    return 'repo-collapsed'
  }

  if (titleShrinkable || branchShrinkable) {
    return 'title-and-branch-shrunk'
  }
  return cwdEl ? 'cwd-collapsed' : 'expanded'
}
