/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for persisted custom-layout preset sanitization and main/renderer
 * storage lockstep (`sanitizeCustomLayoutPresets`).
 *
 * Covers:
 *   - Legacy presets saved without `orientation` (default to landscape 4x2).
 *   - Explicit `'landscape'` (4x2) and `'portrait'` (2x4) round-trips.
 *   - Rejection of invalid `orientation` strings or non-string values.
 *   - Rejection of cross-orientation cell bounds, gaps, overlaps, malformed shapes.
 *   - Deduplication, cell field sanitization, and anti-drift check confirming
 *     both `electron/main/app-state-storage.ts` and `src/contexts/AppStateContext.tsx`
 *     delegate to `sanitizeCustomLayoutPresets`.
 *
 * Paired autotest: `run-task-layout-autotest.sh`.
 * Usage: node --experimental-strip-types --test test/unittest/custom-layout-storage.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sanitizeCustomLayoutPresets } from '../../src/utils/custom-layout-validator.ts'
import type { CustomLayoutCell } from '../../src/types/prompt.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const MAIN_STORAGE_FILE = resolve(REPO_ROOT, 'electron', 'main', 'app-state-storage.ts')
const APP_STATE_CONTEXT_FILE = resolve(REPO_ROOT, 'src', 'contexts', 'AppStateContext.tsx')

const VALID_LANDSCAPE_CELLS: CustomLayoutCell[] = [
  { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
  { rowStart: 1, rowSpan: 1, colStart: 3, colSpan: 2 },
  { rowStart: 2, rowSpan: 1, colStart: 3, colSpan: 2 }
]

const VALID_PORTRAIT_CELLS: CustomLayoutCell[] = [
  { rowStart: 1, rowSpan: 2, colStart: 1, colSpan: 2 },
  { rowStart: 3, rowSpan: 2, colStart: 1, colSpan: 1 },
  { rowStart: 3, rowSpan: 2, colStart: 2, colSpan: 1 }
]

test('CLS-U-01 legacy presets without orientation are accepted as landscape without mutating shape', () => {
  const sanitized = sanitizeCustomLayoutPresets([
    {
      id: 'legacy-1',
      name: 'Legacy Wide',
      cells: VALID_LANDSCAPE_CELLS,
      createdAt: 1700000000000
    }
  ])
  assert.equal(sanitized.length, 1)
  assert.equal(sanitized[0].id, 'legacy-1')
  assert.equal(sanitized[0].name, 'Legacy Wide')
  assert.equal('orientation' in sanitized[0], false)
  assert.deepEqual(sanitized[0].cells, VALID_LANDSCAPE_CELLS)
  assert.equal(sanitized[0].createdAt, 1700000000000)
})

test('CLS-U-02 explicit landscape and portrait presets round-trip with orientation preserved', () => {
  const sanitized = sanitizeCustomLayoutPresets([
    {
      id: 'land-1',
      name: 'Wide',
      orientation: 'landscape',
      cells: VALID_LANDSCAPE_CELLS,
      createdAt: 100
    },
    {
      id: 'port-1',
      name: 'Tall',
      orientation: 'portrait',
      cells: VALID_PORTRAIT_CELLS,
      createdAt: 200
    }
  ])
  assert.equal(sanitized.length, 2)
  assert.equal(sanitized[0].orientation, 'landscape')
  assert.deepEqual(sanitized[0].cells, VALID_LANDSCAPE_CELLS)
  assert.equal(sanitized[1].orientation, 'portrait')
  assert.deepEqual(sanitized[1].cells, VALID_PORTRAIT_CELLS)
})

test('CLS-U-03 invalid non-undefined orientation values are rejected', () => {
  const badOrientations: unknown[] = ['', 'vertical', 'horizontal', 'PORTRAIT', null, 1, true, {}]
  const input = badOrientations.map((orientation, idx) => ({
    id: `bad-${idx}`,
    name: `Bad ${idx}`,
    orientation,
    cells: VALID_LANDSCAPE_CELLS,
    createdAt: 10 + idx
  }))
  assert.deepEqual(sanitizeCustomLayoutPresets(input), [])
})

test('CLS-U-04 cross-orientation cell bounds mismatches are rejected', () => {
  const sanitized = sanitizeCustomLayoutPresets([
    // Portrait cells saved under omitted (legacy landscape) orientation -> out-of-bounds
    { id: 'port-as-legacy', name: 'Mismatch 1', cells: VALID_PORTRAIT_CELLS, createdAt: 1 },
    // Portrait cells explicitly labeled landscape -> out-of-bounds
    {
      id: 'port-as-land',
      name: 'Mismatch 2',
      orientation: 'landscape',
      cells: VALID_PORTRAIT_CELLS,
      createdAt: 2
    },
    // Landscape cells explicitly labeled portrait -> out-of-bounds
    {
      id: 'land-as-port',
      name: 'Mismatch 3',
      orientation: 'portrait',
      cells: VALID_LANDSCAPE_CELLS,
      createdAt: 3
    },
    // Valid portrait control stays accepted
    {
      id: 'valid-port',
      name: 'Valid Portrait',
      orientation: 'portrait',
      cells: VALID_PORTRAIT_CELLS,
      createdAt: 4
    }
  ])
  assert.deepEqual(sanitized.map(p => p.id), ['valid-port'])
})

test('CLS-U-05 portrait presets with gaps, overlaps, or malformed cells are rejected', () => {
  const sanitized = sanitizeCustomLayoutPresets([
    {
      id: 'gap',
      name: 'Portrait Gap',
      orientation: 'portrait',
      cells: [{ rowStart: 1, rowSpan: 3, colStart: 1, colSpan: 2 }],
      createdAt: 1
    },
    {
      id: 'overlap',
      name: 'Portrait Overlap',
      orientation: 'portrait',
      cells: [
        { rowStart: 1, rowSpan: 3, colStart: 1, colSpan: 2 },
        { rowStart: 3, rowSpan: 2, colStart: 1, colSpan: 2 }
      ],
      createdAt: 2
    },
    {
      id: 'malformed',
      name: 'Malformed',
      orientation: 'portrait',
      cells: [{ rowStart: 1, rowSpan: 4, colStart: 1 }],
      createdAt: 3
    },
    {
      id: 'too-many',
      name: 'Too Many',
      orientation: 'portrait',
      cells: Array.from({ length: 9 }, () => ({ rowStart: 1, rowSpan: 1, colStart: 1, colSpan: 1 })),
      createdAt: 4
    }
  ])
  assert.deepEqual(sanitized, [])
})

test('CLS-U-06 deduplicates ids, ignores non-arrays, strips stray cell props, and sanitizes createdAt', () => {
  assert.deepEqual(sanitizeCustomLayoutPresets(null), [])
  assert.deepEqual(sanitizeCustomLayoutPresets({}), [])

  const sanitized = sanitizeCustomLayoutPresets([
    null,
    { id: '', name: 'Empty id', cells: VALID_LANDSCAPE_CELLS },
    { id: 'non-string-name', name: 42, cells: VALID_LANDSCAPE_CELLS },
    // Invalid entry with id 'dup' does not block a subsequent valid entry with the same id
    { id: 'dup', name: 'Bad First', orientation: 'invalid', cells: VALID_PORTRAIT_CELLS },
    {
      id: 'dup',
      name: 'Good Portrait',
      orientation: 'portrait',
      cells: VALID_PORTRAIT_CELLS.map(c => ({ ...c, extraJunk: 'drop-me' })),
      createdAt: Number.NaN
    },
    // Second valid entry with same id is dropped
    {
      id: 'dup',
      name: 'Duplicate Dropped',
      orientation: 'landscape',
      cells: VALID_LANDSCAPE_CELLS,
      createdAt: 999
    }
  ])

  assert.equal(sanitized.length, 1)
  assert.equal(sanitized[0].id, 'dup')
  assert.equal(sanitized[0].name, 'Good Portrait')
  assert.equal(sanitized[0].orientation, 'portrait')
  assert.deepEqual(sanitized[0].cells, VALID_PORTRAIT_CELLS)
  assert.equal(Number.isFinite(sanitized[0].createdAt), true)
})

test('CLS-U-07 anti-drift: main storage and AppStateContext both delegate to sanitizeCustomLayoutPresets', () => {
  const mainSource = readFileSync(MAIN_STORAGE_FILE, 'utf8')
  const rendererSource = readFileSync(APP_STATE_CONTEXT_FILE, 'utf8')

  assert.match(
    mainSource,
    /import\s*\{[^}]*\bsanitizeCustomLayoutPresets\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/src\/utils\/custom-layout-validator['"]/,
    'electron/main/app-state-storage.ts must import sanitizeCustomLayoutPresets'
  )
  assert.match(
    mainSource,
    /function\s+validateCustomLayoutPresets\([^)]*\)[^{]*\{\s*return\s+sanitizeCustomLayoutPresets\(value\)\s*\}/,
    'validateCustomLayoutPresets in app-state-storage.ts must delegate to sanitizeCustomLayoutPresets'
  )
  assert.match(
    rendererSource,
    /import\s*\{[^}]*\bsanitizeCustomLayoutPresets\b[^}]*\}\s*from\s*['"]\.\.\/utils\/custom-layout-validator['"]/,
    'src/contexts/AppStateContext.tsx must import sanitizeCustomLayoutPresets'
  )
  assert.match(
    rendererSource,
    /function\s+normalizeCustomLayoutPresets\([^)]*\)[^{]*\{\s*return\s+sanitizeCustomLayoutPresets\(value\)\s*\}/,
    'normalizeCustomLayoutPresets in AppStateContext.tsx must delegate to sanitizeCustomLayoutPresets'
  )
})
