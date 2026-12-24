/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

// Pure active-symbol lookup and cursor-vs-scroll arbitration helpers for
// `useOutlineSymbols`. Extracted without Monaco/DOM dependencies so the
// revealLineInCenter scroll-clobber guard is locked by plain-Node unit tests.

import type { OutlineItem } from './types'

/**
 * Duration after a cursor-position change during which viewport scroll events
 * (such as `editor.revealLineInCenter` fired right after `editor.setPosition`)
 * must not overwrite the cursor-driven active outline symbol.
 */
export const CURSOR_ACTIVE_SCROLL_SUPPRESS_MS = 250

export function findDeepestContainingOutlineItem(
  items: ReadonlyArray<OutlineItem>,
  line: number
): OutlineItem | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (line >= item.startLine && line <= item.endLine) {
      const childMatch = findDeepestContainingOutlineItem(item.children, line)
      return childMatch ?? item
    }
  }
  return null
}

export function findNearestOutlineItemForLine(
  items: ReadonlyArray<OutlineItem>,
  line: number
): OutlineItem | null {
  let best: OutlineItem | null = null
  for (const item of items) {
    if (item.startLine <= line) {
      best = item
    }
  }
  if (!best) return null
  if (best.children.length > 0) {
    const childMatch = findNearestOutlineItemForLine(best.children, line)
    if (childMatch) return childMatch
  }
  return best
}

export function shouldAcceptScrollOutlineSync(options: {
  nowMs: number
  lastCursorChangeAtMs: number
  suppressMs?: number
}): boolean {
  const { nowMs, lastCursorChangeAtMs, suppressMs = CURSOR_ACTIVE_SCROLL_SUPPRESS_MS } = options
  if (lastCursorChangeAtMs <= 0) return true
  const elapsed = nowMs - lastCursorChangeAtMs
  if (elapsed < 0) return true
  return elapsed >= suppressMs
}

export function resolveOutlineActiveItemAfterReparse(options: {
  items: ReadonlyArray<OutlineItem>
  cursorLine: number | null
  topVisibleLine: number | null
  nowMs: number
  lastCursorChangeAtMs: number
  suppressMs?: number
}): OutlineItem | null {
  const { items, cursorLine, topVisibleLine, nowMs, lastCursorChangeAtMs, suppressMs } = options
  if (items.length === 0) return null

  if (cursorLine !== null) {
    const cursorMatch = findDeepestContainingOutlineItem(items, cursorLine)
    if (cursorMatch) return cursorMatch
  }

  if (!shouldAcceptScrollOutlineSync({ nowMs, lastCursorChangeAtMs, suppressMs })) {
    return null
  }

  if (topVisibleLine !== null) {
    return findNearestOutlineItemForLine(items, topVisibleLine)
  }

  return null
}
