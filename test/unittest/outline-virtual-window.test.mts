/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * OVW-U-*: decision table for the outline virtualization and layout math —
 * flatten (collapse-aware), fixed + variable-height prefix-sum window
 * computation, active-row centering, estimated row height, and depth-indent
 * clamping used by OutlinePanel.
 *
 * Usage: node --experimental-strip-types test/unittest/outline-virtual-window.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  flattenVisibleOutline,
  computeOutlineWindow,
  centerScrollTopForIndex,
  buildOutlineRowLayout,
  computeVariableOutlineWindow,
  centerScrollTopForVariableIndex,
  computeOutlineIndentPx,
  estimateOutlineRowHeight,
  outlineItemKey,
  OUTLINE_VIRTUAL_ROW_HEIGHT,
  OUTLINE_VIRTUAL_OVERSCAN,
  OUTLINE_INDENT_STEP_PX,
  OUTLINE_MIN_CONTENT_WIDTH_PX,
  OUTLINE_MAX_FALLBACK_INDENT_PX
} from '../../src/components/ProjectEditor/Outline/outlineVirtualization.ts'
import type { OutlineItem } from '../../src/components/ProjectEditor/Outline/types.ts'

let nextLine = 1
function item(depth: number, children: OutlineItem[] = [], name?: string): OutlineItem {
  const line = nextLine++
  return {
    name: name ?? `sym-${line}`,
    kind: 0,
    startLine: line,
    startColumn: 1,
    endLine: line,
    endColumn: 10,
    children,
    depth
  }
}

test('OVW-U-01: flatten preserves document order and depth-first expansion', () => {
  const childA = item(1, [], 'a1')
  const childB = item(1, [], 'b1')
  const tree = [item(0, [childA], 'a'), item(0, [childB], 'b')]
  const rows = flattenVisibleOutline(tree, new Set())
  assert.deepEqual(rows.map((row) => row.item.name), ['a', 'a1', 'b', 'b1'])
  assert.deepEqual(rows.map((row) => row.hasChildren), [true, false, true, false])
})

test('OVW-U-02: children of a collapsed node are skipped, siblings are not', () => {
  const tree = [
    item(0, [item(1, [], 'hidden')], 'collapsed-root'),
    item(0, [item(1, [], 'visible')], 'open-root')
  ]
  const collapsedKey = outlineItemKey(tree[0], '')
  const rows = flattenVisibleOutline(tree, new Set([collapsedKey]))
  assert.deepEqual(rows.map((row) => row.item.name), ['collapsed-root', 'open-root', 'visible'])
  assert.equal(rows[0].isCollapsed, true)
})

test('OVW-U-03: flat keys match the recursive renderItem key format', () => {
  const child = item(1, [], 'child')
  const root = item(0, [child], 'root')
  const rows = flattenVisibleOutline([root], new Set())
  const rootKey = outlineItemKey(root, '')
  assert.equal(rows[0].key, rootKey)
  assert.equal(rows[1].key, outlineItemKey(child, rootKey))
  assert.equal(rootKey, `/root:ln:${root.startLine}:c${root.startColumn}:k${root.kind}`)
})

test('OVW-U-04: window covers the viewport plus overscan on both edges', () => {
  const rowH = OUTLINE_VIRTUAL_ROW_HEIGHT
  const rowWindow = computeOutlineWindow(100 * rowH, 10 * rowH, 1000)
  assert.equal(rowWindow.startIndex, 100 - OUTLINE_VIRTUAL_OVERSCAN)
  assert.equal(rowWindow.endIndex, 100 + 10 + OUTLINE_VIRTUAL_OVERSCAN)
  assert.equal(rowWindow.totalHeight, 1000 * rowH)
})

test('OVW-U-05: window clamps at the list edges', () => {
  const rowH = OUTLINE_VIRTUAL_ROW_HEIGHT
  const top = computeOutlineWindow(0, 5 * rowH, 100)
  assert.equal(top.startIndex, 0)
  const bottom = computeOutlineWindow(98 * rowH, 5 * rowH, 100)
  assert.equal(bottom.endIndex, 100)
  const negative = computeOutlineWindow(-50, 5 * rowH, 100)
  assert.equal(negative.startIndex, 0)
})

test('OVW-U-06: tiny viewport still renders at least one row plus overscan', () => {
  const rowWindow = computeOutlineWindow(0, 0, 100)
  assert.ok(rowWindow.endIndex >= 1)
})

test('OVW-U-07: centering puts the row mid-viewport and clamps to scroll range', () => {
  const rowH = OUTLINE_VIRTUAL_ROW_HEIGHT
  const viewport = 11 * rowH
  const centered = centerScrollTopForIndex(50, viewport, 1000)
  assert.equal(centered, 50 * rowH - (viewport - rowH) / 2)
  assert.equal(centerScrollTopForIndex(0, viewport, 1000), 0)
  const maxScrollTop = 1000 * rowH - viewport
  assert.equal(centerScrollTopForIndex(999, viewport, 1000), maxScrollTop)
})

test('OVW-U-08: flatten of a 40k-node collapsed forest only walks visible rows', () => {
  const roots = Array.from({ length: 200 }, (_v, index) =>
    item(0, Array.from({ length: 200 }, () => item(1)), `root-${index}`)
  )
  const collapsedKeys = new Set(roots.map((root) => outlineItemKey(root, '')))
  const rows = flattenVisibleOutline(roots, collapsedKeys)
  assert.equal(rows.length, 200)
})

test('OVW-U-09: variable-height prefix-sum layout merges measured heights with fallback estimate', () => {
  const rows = [{ key: 'k0' }, { key: 'k1' }, { key: 'k2' }, { key: 'k3' }]
  const measured = new Map<string, number>([
    ['k0', 64],
    ['k2', 92],
    ['k3', 0] // invalid <= 0 measurement falls back to estimate
  ])
  const layout = buildOutlineRowLayout(rows, measured, 28)
  assert.deepEqual(layout.offsets, [0, 64, 92, 184, 212])
  assert.equal(layout.totalHeight, 212)
})

test('OVW-U-10: variable-height window agrees with fixed-height math when heights are uniform', () => {
  const rowH = 28
  const rows = Array.from({ length: 1000 }, (_v, i) => ({ key: `row-${i}` }))
  const layout = buildOutlineRowLayout(rows, new Map(), rowH)
  const fixedWin = computeOutlineWindow(100 * rowH, 10 * rowH, 1000, rowH)
  const varWin = computeVariableOutlineWindow(100 * rowH, 10 * rowH, layout.offsets)
  assert.deepEqual(varWin, fixedWin)
})

test('OVW-U-11: variable-height window covers partially visible wrapped rows across heterogeneous heights', () => {
  const rows = [
    { key: 'r0' }, // [0, 100)
    { key: 'r1' }, // [100, 128)
    { key: 'r2' }, // [128, 212)
    { key: 'r3' }, // [212, 240)
    { key: 'r4' }  // [240, 320)
  ]
  const measured = new Map<string, number>([
    ['r0', 100],
    ['r1', 28],
    ['r2', 84],
    ['r3', 28],
    ['r4', 80]
  ])
  const layout = buildOutlineRowLayout(rows, measured, 28)
  // Visible viewport [90, 140] intersects r0 (bottom 10px), r1 (all), r2 (top 12px).
  const noOverscan = computeVariableOutlineWindow(90, 50, layout.offsets, 0)
  assert.equal(noOverscan.startIndex, 0)
  assert.equal(noOverscan.endIndex, 3)
  assert.equal(noOverscan.totalHeight, 320)

  // Viewport strictly inside r2 ([140, 190]) renders just r2 when overscan=0.
  const insideTall = computeVariableOutlineWindow(140, 50, layout.offsets, 0)
  assert.equal(insideTall.startIndex, 2)
  assert.equal(insideTall.endIndex, 3)

  // Overscrolled / negative scrollTop clamps cleanly at edges.
  const negative = computeVariableOutlineWindow(-200, 50, layout.offsets, 2)
  assert.equal(negative.startIndex, 0)
  const pastBottom = computeVariableOutlineWindow(9999, 50, layout.offsets, 1)
  assert.equal(pastBottom.startIndex, 3)
  assert.equal(pastBottom.endIndex, 5)
})

test('OVW-U-12: variable-height window handles empty offset table gracefully', () => {
  const emptyLayout = buildOutlineRowLayout([], new Map(), 28)
  assert.deepEqual(emptyLayout, { offsets: [0], totalHeight: 0 })
  assert.deepEqual(computeVariableOutlineWindow(0, 400, emptyLayout.offsets), {
    startIndex: 0,
    endIndex: 0,
    totalHeight: 0
  })
  assert.equal(centerScrollTopForVariableIndex(0, 400, emptyLayout.offsets), 0)
})

test('OVW-U-13: variable-height active-row centering uses measured row top and height', () => {
  const rows = Array.from({ length: 10 }, (_v, i) => ({ key: `c-${i}` }))
  const measured = new Map<string, number>([
    ['c-0', 80],
    ['c-1', 80],
    ['c-2', 80],
    ['c-3', 80],
    ['c-4', 60] // row 4 spans [320, 380)
  ])
  const layout = buildOutlineRowLayout(rows, measured, 30)
  // offsets: [0, 80, 160, 240, 320, 380, 410, 440, 470, 500, 530]
  // viewport 200 -> center row 4 (top=320, h=60): 320 - (200 - 60)/2 = 250
  assert.equal(centerScrollTopForVariableIndex(4, 200, layout.offsets), 250)
  // First row clamps to 0, last row clamps to totalHeight - viewport (530 - 200 = 330)
  assert.equal(centerScrollTopForVariableIndex(0, 200, layout.offsets), 0)
  assert.equal(centerScrollTopForVariableIndex(9, 200, layout.offsets), 330)
})

test('OVW-U-14: computeOutlineIndentPx scales linearly when space permits and clamps to preserve readable text width', () => {
  // Depth 0 always has 0 indent.
  assert.equal(computeOutlineIndentPx(0, 220, 14), 0)
  assert.equal(computeOutlineIndentPx(-3, 220, 14), 0)

  // Unmeasured container falls back to bounded cap.
  assert.equal(computeOutlineIndentPx(2), 2 * OUTLINE_INDENT_STEP_PX)
  assert.equal(computeOutlineIndentPx(12), OUTLINE_MAX_FALLBACK_INDENT_PX)

  // At default 220px width and 14px font, shallow depths stay linear and deep
  // depths clamp so remaining text width stays >= OUTLINE_MIN_CONTENT_WIDTH_PX.
  assert.equal(computeOutlineIndentPx(1, 220, 14), 16)
  assert.equal(computeOutlineIndentPx(3, 220, 14), 48)
  const deepAt220 = computeOutlineIndentPx(12, 220, 14)
  const chromeAt14 = 10 + 10 + 14 + 6 + 14 * 1.15 + 6
  assert.ok(
    220 - chromeAt14 - deepAt220 >= OUTLINE_MIN_CONTENT_WIDTH_PX,
    `expected >= ${OUTLINE_MIN_CONTENT_WIDTH_PX}px text width at 220px pane, got ${220 - chromeAt14 - deepAt220}`
  )

  // Wider pane (400px) still caps indent at <= 50% of container width.
  const deepAt400 = computeOutlineIndentPx(20, 400, 14)
  assert.ok(deepAt400 <= 200, `indent ${deepAt400} exceeded 50% of 400px pane`)
  assert.ok(deepAt400 > deepAt220, 'wider pane allows more indentation depth')

  // Narrow minimum pane (160px) never produces negative indent or overflows.
  assert.equal(computeOutlineIndentPx(10, 160, 14), 0)
})

test('OVW-U-15: estimateOutlineRowHeight tracks font size monotonically', () => {
  const h12 = estimateOutlineRowHeight(12)
  const h14 = estimateOutlineRowHeight(14)
  const h18 = estimateOutlineRowHeight(18)
  const h24 = estimateOutlineRowHeight(24)
  assert.ok(h12 >= 24)
  assert.ok(h14 >= h12)
  assert.ok(h18 > h14)
  assert.ok(h24 > h18)
})
