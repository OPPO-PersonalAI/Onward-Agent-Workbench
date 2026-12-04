/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for the LayoutMode pipeline:
 *   - resolveLayout / getEffectiveCount: preset count and custom cells.
 *   - migrateLayoutMode: legacy bare-number persistence shape.
 *   - validateCustomLayout: rectangle + non-overlap + full-coverage rules.
 *
 * These pure functions are the foundation that the renderer (TerminalGrid,
 * Sidebar, downsize logic) and the main-process AppState validator both rely
 * on, so a unit-level regression catches drift cheaply without booting
 * Electron. Pair with the Electron-side runner `run-task-layout-autotest.sh`
 * which covers the DOM and PTY behaviour.
 *
 * Usage: node --experimental-strip-types --test test/unittest/task-layout-utils.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_LAYOUT_MODE,
  DEFAULT_CUSTOM_LAYOUT_ORIENTATION,
  PRESET_COUNTS,
  CUSTOM_GRID_TOTAL_CELLS,
  getCustomLayoutGridDimensions,
  getDefaultCustomLayoutOrientation,
  getEffectiveCount,
  isCustomLayoutOrientation,
  isPresetCount,
  isSameLayoutMode,
  layoutDataAttr,
  layoutModeKey,
  migrateLayoutMode,
  normalizeCustomLayoutOrientation,
  resolveLayout,
  transposeCustomLayoutCell,
  transposeCustomLayoutCells
} from '../../src/utils/layout-mode.ts'
import { validateCustomLayout, isValidCustomLayoutCells } from '../../src/utils/custom-layout-validator.ts'
import type {
  CustomLayoutCell,
  CustomLayoutOrientation,
  CustomLayoutPreset,
  LayoutMode
} from '../../src/types/prompt.ts'

const noPresets: readonly CustomLayoutPreset[] = []

function preset(
  id: string,
  cells: CustomLayoutCell[],
  orientation?: CustomLayoutOrientation
): CustomLayoutPreset {
  return {
    id,
    name: id,
    cells,
    ...(orientation !== undefined ? { orientation } : {}),
    createdAt: 1
  }
}

// ─────────────── PRESET_COUNTS / DEFAULT_LAYOUT_MODE ───────────────

test('TLM-U-01 PRESET_COUNTS matches the documented set 1/2/4/6/8', () => {
  assert.deepEqual([...PRESET_COUNTS], [1, 2, 4, 6, 8])
})

test('TLM-U-02 DEFAULT_LAYOUT_MODE is preset 1', () => {
  assert.deepEqual(DEFAULT_LAYOUT_MODE, { kind: 'preset', count: 1 })
})

test('TLM-U-03 isPresetCount accepts 1/2/4/6/8 only', () => {
  for (const ok of [1, 2, 4, 6, 8]) assert.equal(isPresetCount(ok), true, `accept ${ok}`)
  for (const bad of [0, 3, 5, 7, 9, -1, 1.5, '1', null, undefined]) {
    assert.equal(isPresetCount(bad), false, `reject ${String(bad)}`)
  }
})

// ─────────────── migrateLayoutMode ───────────────

test('TLM-U-10 migrateLayoutMode promotes legacy number → preset', () => {
  for (const n of [1, 2, 4, 6, 8] as const) {
    assert.deepEqual(migrateLayoutMode(n), { kind: 'preset', count: n })
  }
})

test('TLM-U-11 migrateLayoutMode round-trips a valid preset object', () => {
  assert.deepEqual(migrateLayoutMode({ kind: 'preset', count: 4 }), { kind: 'preset', count: 4 })
})

test('TLM-U-12 migrateLayoutMode round-trips a valid custom reference', () => {
  assert.deepEqual(
    migrateLayoutMode({ kind: 'custom', presetId: 'abc' }),
    { kind: 'custom', presetId: 'abc' }
  )
})

test('TLM-U-13 migrateLayoutMode falls back to preset 1 for garbage input', () => {
  for (const bad of [null, undefined, 0, 3, 5, 7, 'preset', { kind: 'custom' }, { kind: 'preset' }, { kind: 'preset', count: 7 }]) {
    assert.deepEqual(migrateLayoutMode(bad), DEFAULT_LAYOUT_MODE, `garbage ${JSON.stringify(bad)}`)
  }
})

// ─────────────── resolveLayout / getEffectiveCount ───────────────

test('TLM-U-20 resolveLayout(preset N) → kind=preset, effectiveCount=N', () => {
  for (const n of [1, 2, 4, 6, 8] as const) {
    const r = resolveLayout({ kind: 'preset', count: n }, noPresets)
    assert.equal(r.kind, 'preset')
    assert.equal(r.effectiveCount, n)
  }
})

test('TLM-U-21 resolveLayout(custom hit) → kind=custom, effectiveCount=cells.length', () => {
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
    { rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 2 }
  ]
  const r = resolveLayout({ kind: 'custom', presetId: 'p1' }, [preset('p1', cells)])
  assert.equal(r.kind, 'custom')
  assert.equal(r.effectiveCount, 2)
  if (r.kind === 'custom') {
    assert.equal(r.presetId, 'p1')
    assert.equal(r.presetName, 'p1')
    assert.deepEqual(r.cells, cells)
  }
})

test('TLM-U-22 resolveLayout(custom miss) degrades to preset 1', () => {
  const r = resolveLayout({ kind: 'custom', presetId: 'missing' }, noPresets)
  assert.equal(r.kind, 'preset')
  assert.equal(r.effectiveCount, 1)
})

test('TLM-U-23 getEffectiveCount returns the right N for every shape', () => {
  assert.equal(getEffectiveCount({ kind: 'preset', count: 8 }, noPresets), 8)
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 4 },
    { rowStart: 2, rowSpan: 1, colStart: 1, colSpan: 4 }
  ]
  const presets = [preset('p1', cells)]
  assert.equal(getEffectiveCount({ kind: 'custom', presetId: 'p1' }, presets), 2)
  assert.equal(getEffectiveCount({ kind: 'custom', presetId: 'gone' }, presets), 1)
})

test('TLM-U-24 layoutDataAttr maps preset→count, custom→"custom"', () => {
  assert.equal(layoutDataAttr({ kind: 'preset', count: 8 }), '8')
  assert.equal(layoutDataAttr({ kind: 'custom', presetId: 'x' }), 'custom')
})

test('TLM-U-25 layoutModeKey is stable per identity', () => {
  const a: LayoutMode = { kind: 'preset', count: 8 }
  const b: LayoutMode = { kind: 'preset', count: 8 }
  const c: LayoutMode = { kind: 'preset', count: 4 }
  assert.equal(layoutModeKey(a), layoutModeKey(b))
  assert.notEqual(layoutModeKey(a), layoutModeKey(c))
  assert.equal(isSameLayoutMode(a, b), true)
  assert.equal(isSameLayoutMode(a, c), false)
})

// ─────────────── validateCustomLayout ───────────────

test('TLM-U-30 validateCustomLayout: empty list is empty error', () => {
  const r = validateCustomLayout([])
  assert.equal(r.valid, false)
  assert.equal(r.error, 'empty')
})

test('TLM-U-31 validateCustomLayout: full single 2x4 covers everything', () => {
  const r = validateCustomLayout([{ rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 4 }])
  assert.equal(r.valid, true)
})

test('TLM-U-32 validateCustomLayout: 8 atomic cells cover everything', () => {
  const cells: CustomLayoutCell[] = []
  for (let r = 1; r <= 2; r++) {
    for (let c = 1; c <= 4; c++) {
      cells.push({ rowStart: r as 1 | 2, rowSpan: 1, colStart: c as 1 | 2 | 3 | 4, colSpan: 1 })
    }
  }
  const result = validateCustomLayout(cells)
  assert.equal(result.valid, true)
  assert.equal(cells.length, CUSTOM_GRID_TOTAL_CELLS)
})

test('TLM-U-33 validateCustomLayout: gap → incomplete-coverage', () => {
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 2 },
    // (1, 3-4) missing
    { rowStart: 2, rowSpan: 1, colStart: 1, colSpan: 4 }
  ]
  const r = validateCustomLayout(cells)
  assert.equal(r.valid, false)
  assert.equal(r.error, 'incomplete-coverage')
})

test('TLM-U-34 validateCustomLayout: overlap → overlap', () => {
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
    // overlaps the (2,2) cell of the first rect
    { rowStart: 2, rowSpan: 1, colStart: 2, colSpan: 2 }
  ]
  const r = validateCustomLayout(cells)
  assert.equal(r.valid, false)
  assert.equal(r.error, 'overlap')
  assert.equal(r.failingCellIndex, 1)
})

test('TLM-U-35 validateCustomLayout: out-of-bounds → out-of-bounds', () => {
  // colStart 3 + colSpan 4 would cover cols 3..6 — beyond the 4-col mesh.
  const cells = [{ rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 4 }] as CustomLayoutCell[]
  const r = validateCustomLayout(cells)
  assert.equal(r.valid, false)
  assert.equal(r.error, 'out-of-bounds')
})

test('TLM-U-36 validateCustomLayout: more than 8 cells → too-many-cells', () => {
  const cells: CustomLayoutCell[] = []
  for (let i = 0; i < 9; i++) cells.push({ rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 1 })
  const r = validateCustomLayout(cells)
  assert.equal(r.valid, false)
  assert.equal(r.error, 'too-many-cells')
})

test('TLM-U-37 isValidCustomLayoutCells rejects malformed shapes and bad coverage', () => {
  // Malformed shape — rowStart missing.
  assert.equal(isValidCustomLayoutCells([{ rowSpan: 1, colStart: 1, colSpan: 1 }]), false)
  // Right shape, full coverage — accepted.
  assert.equal(
    isValidCustomLayoutCells([{ rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 4 }]),
    true
  )
  // Right shape, incomplete coverage — rejected.
  assert.equal(
    isValidCustomLayoutCells([{ rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 2 }]),
    false
  )
})

// ─────────────── User example from the spec ───────────────

test('TLM-U-40 spec example: col1 vertical bar + col2 split + col3 vertical bar + col4 split is valid', () => {
  // First column joined top+bottom, second column split, third column
  // joined, fourth column split. This is the canonical flexibility example
  // from the design discussion.
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 1 },   // tall col 1
    { rowStart: 1, rowSpan: 1, colStart: 2, colSpan: 1 },   // top col 2
    { rowStart: 2, rowSpan: 1, colStart: 2, colSpan: 1 },   // bot col 2
    { rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 1 },   // tall col 3
    { rowStart: 1, rowSpan: 1, colStart: 4, colSpan: 1 },   // top col 4
    { rowStart: 2, rowSpan: 1, colStart: 4, colSpan: 1 }    // bot col 4
  ]
  const r = validateCustomLayout(cells)
  assert.equal(r.valid, true)
  assert.equal(cells.length, 6)
})

test('TLM-U-41 spec example: equivalent "1 row x 4 cols" via four 1x2 columns', () => {
  const cells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 1 },
    { rowStart: 1, rowSpan: 2, colStart: 2, colSpan: 1 },
    { rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 1 },
    { rowStart: 1, rowSpan: 2, colStart: 4, colSpan: 1 }
  ]
  assert.equal(validateCustomLayout(cells).valid, true)
})

// ─────────────── Orientation helpers & Portrait (2x4) ───────────────

test('TLM-U-42 orientation guards, normalization, and grid dimensions', () => {
  assert.equal(DEFAULT_CUSTOM_LAYOUT_ORIENTATION, 'landscape')
  assert.equal(isCustomLayoutOrientation('landscape'), true)
  assert.equal(isCustomLayoutOrientation('portrait'), true)
  for (const bad of [undefined, null, '', 'vertical', 'PORTRAIT', 0, {}]) {
    assert.equal(isCustomLayoutOrientation(bad), false, `reject ${String(bad)}`)
    assert.equal(normalizeCustomLayoutOrientation(bad), 'landscape', `default ${String(bad)}`)
  }
  assert.equal(normalizeCustomLayoutOrientation('portrait'), 'portrait')
  assert.deepEqual(getCustomLayoutGridDimensions(undefined), { rows: 2, cols: 4 })
  assert.deepEqual(getCustomLayoutGridDimensions('landscape'), { rows: 2, cols: 4 })
  assert.deepEqual(getCustomLayoutGridDimensions('portrait'), { rows: 4, cols: 2 })
})

test('TLM-U-43 getDefaultCustomLayoutOrientation chooses portrait only for tall valid viewports', () => {
  assert.equal(getDefaultCustomLayoutOrientation(900, 1440), 'portrait')
  assert.equal(getDefaultCustomLayoutOrientation(1440, 900), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(1000, 1000), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(0, 1000), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(1000, 0), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(-500, 1000), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(Number.NaN, 1000), 'landscape')
  assert.equal(getDefaultCustomLayoutOrientation(900, Number.POSITIVE_INFINITY), 'landscape')
})

test('TLM-U-44 transposeCustomLayoutCells is lossless, involutionary, and preserves Task order', () => {
  const landscape: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 1 },
    { rowStart: 1, rowSpan: 1, colStart: 2, colSpan: 2 },
    { rowStart: 2, rowSpan: 1, colStart: 2, colSpan: 2 },
    { rowStart: 1, rowSpan: 2, colStart: 4, colSpan: 1 }
  ]
  const portrait = transposeCustomLayoutCells(landscape)
  assert.deepEqual(portrait, [
    { rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 2 },
    { rowStart: 2, rowSpan: 2, colStart: 1, colSpan: 1 },
    { rowStart: 2, rowSpan: 2, colStart: 2, colSpan: 1 },
    { rowStart: 4, rowSpan: 1, colStart: 1, colSpan: 2 }
  ])
  assert.equal(validateCustomLayout(landscape, 'landscape').valid, true)
  assert.equal(validateCustomLayout(portrait, 'portrait').valid, true)
  assert.deepEqual(transposeCustomLayoutCells(portrait), landscape)
  assert.deepEqual(
    transposeCustomLayoutCell({ rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 1 }),
    { rowStart: 3, rowSpan: 1, colStart: 1, colSpan: 2 }
  )
  assert.deepEqual(transposeCustomLayoutCells([]), [])
})

test('TLM-U-45 resolveLayout populates orientation, rows, and columns for legacy and portrait presets', () => {
  const landscapeCells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
    { rowStart: 1, rowSpan: 2, colStart: 3, colSpan: 2 }
  ]
  const portraitCells = transposeCustomLayoutCells(landscapeCells)

  const legacyResolved = resolveLayout(
    { kind: 'custom', presetId: 'legacy' },
    [preset('legacy', landscapeCells)]
  )
  assert.equal(legacyResolved.kind, 'custom')
  if (legacyResolved.kind === 'custom') {
    assert.equal(legacyResolved.orientation, 'landscape')
    assert.equal(legacyResolved.rows, 2)
    assert.equal(legacyResolved.columns, 4)
  }

  const portraitResolved = resolveLayout(
    { kind: 'custom', presetId: 'tall' },
    [preset('tall', portraitCells, 'portrait')]
  )
  assert.equal(portraitResolved.kind, 'custom')
  if (portraitResolved.kind === 'custom') {
    assert.equal(portraitResolved.orientation, 'portrait')
    assert.equal(portraitResolved.rows, 4)
    assert.equal(portraitResolved.columns, 2)
    assert.deepEqual(portraitResolved.cells, portraitCells)
  }
})

test('TLM-U-46 validateCustomLayout accepts valid portrait 2x4 layouts (single, 8-atom, composite)', () => {
  assert.equal(
    validateCustomLayout([{ rowStart: 1, rowSpan: 4, colStart: 1, colSpan: 2 }], 'portrait').valid,
    true
  )

  const eightAtoms: CustomLayoutCell[] = []
  for (let r = 1; r <= 4; r++) {
    for (let c = 1; c <= 2; c++) {
      eightAtoms.push({
        rowStart: r as 1 | 2 | 3 | 4,
        rowSpan: 1,
        colStart: c as 1 | 2,
        colSpan: 1
      })
    }
  }
  assert.equal(validateCustomLayout(eightAtoms, 'portrait').valid, true)
  assert.equal(eightAtoms.length, CUSTOM_GRID_TOTAL_CELLS)

  const portraitComposite: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 2 },
    { rowStart: 2, rowSpan: 2, colStart: 1, colSpan: 1 },
    { rowStart: 2, rowSpan: 2, colStart: 2, colSpan: 1 },
    { rowStart: 4, rowSpan: 1, colStart: 1, colSpan: 2 }
  ]
  assert.equal(validateCustomLayout(portraitComposite, 'portrait').valid, true)
})

test('TLM-U-47 validateCustomLayout rejects cross-orientation out-of-bounds cells', () => {
  const landscapeOnly: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 4 }
  ]
  const portraitOnly: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 4, colStart: 1, colSpan: 2 }
  ]

  const landscapeAsPortrait = validateCustomLayout(landscapeOnly, 'portrait')
  assert.equal(landscapeAsPortrait.valid, false)
  assert.equal(landscapeAsPortrait.error, 'out-of-bounds')
  assert.equal(landscapeAsPortrait.failingCellIndex, 0)

  const portraitAsLandscape = validateCustomLayout(portraitOnly, 'landscape')
  assert.equal(portraitAsLandscape.valid, false)
  assert.equal(portraitAsLandscape.error, 'out-of-bounds')
  assert.equal(portraitAsLandscape.failingCellIndex, 0)

  const portraitAsDefault = validateCustomLayout(portraitOnly)
  assert.equal(portraitAsDefault.valid, false)
  assert.equal(portraitAsDefault.error, 'out-of-bounds')
})

test('TLM-U-48 validateCustomLayout detects overlap and incomplete coverage in portrait 2x4', () => {
  const overlapping: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 3, colStart: 1, colSpan: 1 },
    { rowStart: 3, rowSpan: 2, colStart: 1, colSpan: 2 }
  ]
  const overlapRes = validateCustomLayout(overlapping, 'portrait')
  assert.equal(overlapRes.valid, false)
  assert.equal(overlapRes.error, 'overlap')
  assert.equal(overlapRes.failingCellIndex, 1)

  const missingCorner: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 3, colStart: 1, colSpan: 2 },
    { rowStart: 4, rowSpan: 1, colStart: 1, colSpan: 1 }
  ]
  const gapRes = validateCustomLayout(missingCorner, 'portrait')
  assert.equal(gapRes.valid, false)
  assert.equal(gapRes.error, 'incomplete-coverage')
})

test('TLM-U-49 isValidCustomLayoutCells respects orientation argument', () => {
  const portraitCells: CustomLayoutCell[] = [
    { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
    { rowStart: 3, rowSpan: 2, colStart: 1, colSpan: 2 }
  ]
  assert.equal(isValidCustomLayoutCells(portraitCells, 'portrait'), true)
  assert.equal(isValidCustomLayoutCells(portraitCells, 'landscape'), false)
  assert.equal(isValidCustomLayoutCells(portraitCells), false)
  assert.equal(
    isValidCustomLayoutCells([{ rowStart: 1, rowSpan: 4, colStart: 1 }], 'portrait'),
    false
  )
})
