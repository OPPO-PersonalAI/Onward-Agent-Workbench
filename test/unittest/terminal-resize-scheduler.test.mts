/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-resize-scheduler.test.mts
 *
 * Locks the pure resize-scheduling policy shared by TerminalGrid,
 * TerminalSessionManager, and PromptNotebook outer drag preview.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DRAG_PTY_SYNC_INTERVAL_MS,
  decideResizePtySync,
  didAnyObservedWidthChange,
  isActivePanelDragFromClasses,
  resolveEffectiveOuterPanelSize,
  shouldSkipSubCellFit
} from '../../src/terminal/terminal-resize-scheduler.ts'

test('TRS-U01: discrete layout change syncs PTY immediately without deferral', () => {
  const decision = decideResizePtySync({
    isPanelDrag: false,
    nowMs: 1010,
    lastPtySyncAtMs: 1000
  })
  assert.deepEqual(decision, { deferPtySync: false, scheduleTrailingPtyFlushMs: null })
})

test('TRS-U02: active panel drag sends leading PTY sync then throttles within window', () => {
  const leading = decideResizePtySync({
    isPanelDrag: true,
    nowMs: 1000,
    lastPtySyncAtMs: 0
  })
  assert.deepEqual(leading, { deferPtySync: false, scheduleTrailingPtyFlushMs: null })

  const insideWindow = decideResizePtySync({
    isPanelDrag: true,
    nowMs: 1025,
    lastPtySyncAtMs: 1000
  })
  assert.equal(insideWindow.deferPtySync, true)
  assert.equal(insideWindow.scheduleTrailingPtyFlushMs, DRAG_PTY_SYNC_INTERVAL_MS - 25)

  const afterWindow = decideResizePtySync({
    isPanelDrag: true,
    nowMs: 1000 + DRAG_PTY_SYNC_INTERVAL_MS,
    lastPtySyncAtMs: 1000
  })
  assert.deepEqual(afterWindow, { deferPtySync: false, scheduleTrailingPtyFlushMs: null })
})

test('TRS-U03: shouldSkipSubCellFit skips only non-forced identical cols/rows', () => {
  assert.equal(
    shouldSkipSubCellFit({
      force: false,
      currentCols: 80,
      currentRows: 24,
      proposedCols: 80,
      proposedRows: 24
    }),
    true
  )
  assert.equal(
    shouldSkipSubCellFit({
      force: false,
      currentCols: 80,
      currentRows: 24,
      proposedCols: 80,
      proposedRows: 23
    }),
    false
  )
  assert.equal(
    shouldSkipSubCellFit({
      force: true,
      currentCols: 80,
      currentRows: 24,
      proposedCols: 80,
      proposedRows: 24
    }),
    false
  )
  assert.equal(
    shouldSkipSubCellFit({
      force: false,
      currentCols: 80,
      currentRows: 24,
      proposedCols: undefined,
      proposedRows: undefined
    }),
    false
  )
})

test('TRS-U04: didAnyObservedWidthChange ignores vertical-only resizes and detects horizontal changes', () => {
  const widths = new Map<unknown, number>()
  const cellA = { id: 'a' }
  const cellB = { id: 'b' }

  // First observation seeds widths -> true
  assert.equal(
    didAnyObservedWidthChange(widths, [
      { target: cellA, width: 576.2 },
      { target: cellB, width: 576.4 }
    ]),
    true
  )

  // Vertical bottom-panel drag keeps widths identical -> false (zero reflows)
  assert.equal(
    didAnyObservedWidthChange(widths, [
      { target: cellA, width: 576.1 },
      { target: cellB, width: 576.0 }
    ]),
    false
  )

  // Horizontal resize alters cell width -> true
  assert.equal(
    didAnyObservedWidthChange(widths, [
      { target: cellA, width: 520 },
      { target: cellB, width: 520 }
    ]),
    true
  )

  // Zero-width hidden/collapsed measurements are ignored
  assert.equal(
    didAnyObservedWidthChange(widths, [{ target: cellA, width: 0 }]),
    false
  )
})

test('TRS-U05: isActivePanelDragFromClasses recognizes all outer panel resize classes', () => {
  assert.equal(isActivePanelDragFromClasses(['resizing-prompt-panel-vertical']), true)
  assert.equal(isActivePanelDragFromClasses(['resizing-prompt-panel']), true)
  assert.equal(isActivePanelDragFromClasses(['resizing-settings-panel']), true)
  assert.equal(isActivePanelDragFromClasses(['other-class']), false)
  assert.equal(isActivePanelDragFromClasses(null), false)
})

test('TRS-U06: resolveEffectiveOuterPanelSize isolates live drag preview by dock position', () => {
  assert.equal(
    resolveEffectiveOuterPanelSize({
      dragPreview: { position: 'bottom', size: 420 },
      position: 'bottom',
      storedSize: 240
    }),
    420
  )
  assert.equal(
    resolveEffectiveOuterPanelSize({
      dragPreview: { position: 'bottom', size: 420 },
      position: 'left',
      storedSize: 360
    }),
    360
  )
  assert.equal(
    resolveEffectiveOuterPanelSize({
      dragPreview: null,
      position: 'bottom',
      storedSize: 240
    }),
    240
  )
})
