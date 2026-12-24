/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OutlineItem } from './types'

/**
 * Above this many VISIBLE rows the outline switches to variable-height
 * windowed rendering. Small outlines keep the fully-materialised DOM; large
 * outlines (JSON / HTML / big TS or Markdown) keep DOM node counts bounded
 * while still supporting wrapped multi-line rows via prefix-sum offsets.
 */
export const OUTLINE_VIRTUALIZE_THRESHOLD = 300

/** Baseline single-line row height estimate (px) at default 14px font size. */
export const OUTLINE_VIRTUAL_ROW_HEIGHT = 26

/** Rows rendered beyond each edge of the viewport to absorb scroll latency. */
export const OUTLINE_VIRTUAL_OVERSCAN = 10

/** Left base padding (px) on every `.outline-panel-item`. */
export const OUTLINE_BASE_PADDING_LEFT = 10

/** Indentation step (px) per tree depth level before clamping. */
export const OUTLINE_INDENT_STEP_PX = 16

/** Minimum readable width (px) preserved for symbol text under deep nesting. */
export const OUTLINE_MIN_CONTENT_WIDTH_PX = 100

/** Fallback indent cap (px) when container width has not been measured yet. */
export const OUTLINE_MAX_FALLBACK_INDENT_PX = 96

const OUTLINE_PADDING_RIGHT_PX = 10
const OUTLINE_FLEX_GAP_PX = 6
const DEFAULT_FONT_SIZE_PX = 14

export interface FlatOutlineEntry {
  item: OutlineItem
  key: string
  hasChildren: boolean
  isCollapsed: boolean
}

export interface OutlineRowLayout {
  /** Prefix sums of row heights, length = rowCount + 1; offsets[i] is top of row i. */
  offsets: number[]
  totalHeight: number
}

/** Stable per-item key; MUST stay in sync with the recursive renderItem path. */
export function outlineItemKey(item: OutlineItem, parentKey: string): string {
  const targetKey = item.target
    ? item.target.kind === 'pdf-page'
      ? `pdf:${item.target.page}`
      : `epub:${item.target.href}`
    : `ln:${item.startLine}:c${item.startColumn}:k${item.kind}`
  return `${parentKey}/${item.name}:${targetKey}`
}

/**
 * Compute clamped tree indentation (px) for a symbol at `depth`.
 *
 * Preserves at least `OUTLINE_MIN_CONTENT_WIDTH_PX` (~100px) for text content
 * (and caps indent at half the container width for wide panes) so deeply nested
 * JSON/HTML/code symbols never collapse into 1-character vertical strips.
 */
export function computeOutlineIndentPx(
  depth: number,
  containerWidth?: number,
  fontSize: number = DEFAULT_FONT_SIZE_PX
): number {
  const safeDepth = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0
  if (safeDepth === 0) return 0

  const rawIndent = safeDepth * OUTLINE_INDENT_STEP_PX
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return Math.min(rawIndent, OUTLINE_MAX_FALLBACK_INDENT_PX)
  }

  const safeFont = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_FONT_SIZE_PX
  const toggleWidth = safeFont
  const iconWidth = Math.max(14, safeFont * 1.15)
  const chromeWidth =
    OUTLINE_BASE_PADDING_LEFT +
    OUTLINE_PADDING_RIGHT_PX +
    toggleWidth +
    OUTLINE_FLEX_GAP_PX +
    iconWidth +
    OUTLINE_FLEX_GAP_PX

  const maxIndentForText = Math.max(0, Math.floor(containerWidth - chromeWidth - OUTLINE_MIN_CONTENT_WIDTH_PX))
  const maxIndentByRatio = Math.max(0, Math.floor(containerWidth * 0.5))
  const maxIndent = Math.min(maxIndentForText, maxIndentByRatio)
  return Math.min(rawIndent, maxIndent)
}

/**
 * Estimate single-line row height (px) for unmeasured rows at a given font size.
 * Mirrors `.outline-panel-item` padding (4px top/bottom), line-height (1.4),
 * and min-height (`max(24px, fontSize * 1.65)`).
 */
export function estimateOutlineRowHeight(fontSize: number = DEFAULT_FONT_SIZE_PX): number {
  const safeFont = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_FONT_SIZE_PX
  const singleLineHeight = Math.ceil(safeFont * 1.4) + 8
  const minHeight = Math.max(24, Math.ceil(safeFont * 1.65))
  return Math.max(singleLineHeight, minHeight)
}

/**
 * Flatten the outline tree into the list of rows a fully-expanded DOM walk
 * would paint: children of a collapsed node are skipped, document order is
 * preserved.
 */
export function flattenVisibleOutline(
  items: OutlineItem[],
  collapsed: ReadonlySet<string>
): FlatOutlineEntry[] {
  const rows: FlatOutlineEntry[] = []
  const walk = (list: OutlineItem[], parentKey: string) => {
    for (const item of list) {
      const key = outlineItemKey(item, parentKey)
      const hasChildren = item.children.length > 0
      const isCollapsed = collapsed.has(key)
      rows.push({ item, key, hasChildren, isCollapsed })
      if (hasChildren && !isCollapsed) {
        walk(item.children, key)
      }
    }
  }
  walk(items, '')
  return rows
}

/**
 * Build a prefix-sum offset table from measured row heights (falling back to
 * `estimatedRowHeight` for unmeasured rows). O(N) where N <= OUTLINE_SYMBOL_CAP.
 */
export function buildOutlineRowLayout(
  rows: ReadonlyArray<Pick<FlatOutlineEntry, 'key'>>,
  measuredHeights: ReadonlyMap<string, number>,
  estimatedRowHeight: number = OUTLINE_VIRTUAL_ROW_HEIGHT
): OutlineRowLayout {
  const fallbackHeight = Number.isFinite(estimatedRowHeight) && estimatedRowHeight > 0
    ? estimatedRowHeight
    : OUTLINE_VIRTUAL_ROW_HEIGHT
  const count = rows.length
  const offsets = new Array<number>(count + 1)
  offsets[0] = 0
  let cursor = 0
  for (let i = 0; i < count; i += 1) {
    const measured = measuredHeights.get(rows[i].key)
    const rowHeight = typeof measured === 'number' && Number.isFinite(measured) && measured >= 1
      ? measured
      : fallbackHeight
    cursor += rowHeight
    offsets[i + 1] = cursor
  }
  return { offsets, totalHeight: cursor }
}

export interface OutlineWindow {
  startIndex: number
  /** Exclusive end index. */
  endIndex: number
  totalHeight: number
}

/**
 * Binary-search the first row index whose bottom edge (`offsets[i + 1]`)
 * is strictly greater than `target` (or `>= target` when `inclusive`).
 */
function findFirstRowAtOffset(
  offsets: ReadonlyArray<number>,
  rowCount: number,
  target: number,
  inclusive: boolean
): number {
  let lo = 0
  let hi = rowCount - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const bottom = offsets[mid + 1]
    if (inclusive ? bottom >= target : bottom > target) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }
  return lo
}

/**
 * Compute the visible `[startIndex, endIndex)` row window using variable-height
 * prefix-sum offsets (`offsets.length === rowCount + 1`).
 */
export function computeVariableOutlineWindow(
  scrollTop: number,
  viewportHeight: number,
  offsets: ReadonlyArray<number>,
  overscan: number = OUTLINE_VIRTUAL_OVERSCAN
): OutlineWindow {
  const rowCount = Math.max(0, offsets.length - 1)
  if (rowCount === 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0 }
  }
  const totalHeight = offsets[rowCount]
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
  const safeViewportHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1)
  const safeOverscan = Math.max(0, Math.floor(overscan))

  const first = safeScrollTop >= totalHeight
    ? rowCount - 1
    : findFirstRowAtOffset(offsets, rowCount, safeScrollTop, false)
  const viewportBottom = safeScrollTop + safeViewportHeight
  const last = viewportBottom >= totalHeight
    ? rowCount - 1
    : Math.max(first, findFirstRowAtOffset(offsets, rowCount, viewportBottom, true))

  return {
    startIndex: Math.max(0, first - safeOverscan),
    endIndex: Math.min(rowCount, last + 1 + safeOverscan),
    totalHeight
  }
}

/**
 * scrollTop that vertically centers row `index` inside the viewport using
 * variable-height prefix-sum offsets.
 */
export function centerScrollTopForVariableIndex(
  index: number,
  viewportHeight: number,
  offsets: ReadonlyArray<number>
): number {
  const rowCount = Math.max(0, offsets.length - 1)
  if (rowCount === 0) return 0
  const safeIndex = Math.min(rowCount - 1, Math.max(0, Math.floor(index)))
  const safeViewport = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0)
  const totalHeight = offsets[rowCount]
  const maxScrollTop = Math.max(0, totalHeight - safeViewport)
  const rowTop = offsets[safeIndex]
  const rowHeight = Math.max(1, offsets[safeIndex + 1] - rowTop)
  const target = rowTop - (safeViewport - rowHeight) / 2
  return Math.min(maxScrollTop, Math.max(0, Math.round(target)))
}

/** Compute the [start, end) row window for a fixed-height scroll position + viewport. */
export function computeOutlineWindow(
  scrollTop: number,
  viewportHeight: number,
  rowCount: number,
  rowHeight: number = OUTLINE_VIRTUAL_ROW_HEIGHT,
  overscan: number = OUTLINE_VIRTUAL_OVERSCAN
): OutlineWindow {
  const safeScrollTop = Math.max(0, scrollTop)
  const first = Math.floor(safeScrollTop / rowHeight)
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight))
  return {
    startIndex: Math.max(0, first - overscan),
    endIndex: Math.min(rowCount, first + visibleCount + overscan),
    totalHeight: rowCount * rowHeight
  }
}

/** scrollTop that vertically centers the given row inside the viewport (fixed-height). */
export function centerScrollTopForIndex(
  index: number,
  viewportHeight: number,
  rowCount: number,
  rowHeight: number = OUTLINE_VIRTUAL_ROW_HEIGHT
): number {
  const maxScrollTop = Math.max(0, rowCount * rowHeight - viewportHeight)
  const target = index * rowHeight - (viewportHeight - rowHeight) / 2
  return Math.min(maxScrollTop, Math.max(0, Math.round(target)))
}
