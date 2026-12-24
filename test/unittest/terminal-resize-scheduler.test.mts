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
  VISIBILITY_RESTORE_PTY_SETTLE_MS,
  decideResizePtySync,
  didAnyObservedWidthChange,
  getRemainingVisibilityRestoreSettleMs,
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

test('TRS-U07: visibility-restore settle window defers PTY sync without delaying discrete post-settle resizes', () => {
  const restoredAt = 5000

  // Inside the post-restore settle window: defer PTY sync and schedule trailing flush at window boundary
  const at9ms = decideResizePtySync({
    isPanelDrag: false,
    nowMs: restoredAt + 9,
    lastPtySyncAtMs: 0,
    visibilityRestoredAtMs: restoredAt
  })
  assert.deepEqual(at9ms, {
    deferPtySync: true,
    scheduleTrailingPtyFlushMs: VISIBILITY_RESTORE_PTY_SETTLE_MS - 9
  })

  const at29ms = decideResizePtySync({
    isPanelDrag: false,
    nowMs: restoredAt + 29,
    lastPtySyncAtMs: 0,
    visibilityRestoredAtMs: restoredAt
  })
  assert.deepEqual(at29ms, {
    deferPtySync: true,
    scheduleTrailingPtyFlushMs: VISIBILITY_RESTORE_PTY_SETTLE_MS - 29
  })

  // At and after the settle boundary: flush immediately
  const atBoundary = decideResizePtySync({
    isPanelDrag: false,
    nowMs: restoredAt + VISIBILITY_RESTORE_PTY_SETTLE_MS,
    lastPtySyncAtMs: 0,
    visibilityRestoredAtMs: restoredAt
  })
  assert.deepEqual(atBoundary, { deferPtySync: false, scheduleTrailingPtyFlushMs: null })

  // Clock-skew / pre-restore timestamps or unset restore timestamp never defer
  assert.deepEqual(
    decideResizePtySync({
      isPanelDrag: false,
      nowMs: restoredAt - 5,
      lastPtySyncAtMs: 0,
      visibilityRestoredAtMs: restoredAt
    }),
    { deferPtySync: false, scheduleTrailingPtyFlushMs: null }
  )
  assert.deepEqual(
    decideResizePtySync({
      isPanelDrag: false,
      nowMs: restoredAt + 10,
      lastPtySyncAtMs: 0,
      visibilityRestoredAtMs: 0
    }),
    { deferPtySync: false, scheduleTrailingPtyFlushMs: null }
  )
})

test('TRS-U08: transient visibility-restore bounce (49 -> 51 -> 49) emits zero PTY resizes while real change emits one', () => {
  // Simulate the exact Windows taskbar-restore bounce captured in diagnostic traces:
  //   t=0ms: visibility restored (document hidden -> visible)
  //   t=9ms: ResizeObserver observes 184x51
  //   t=29ms: ResizeObserver reverts to 184x49 (original size)
  //   t=80ms: trailing visibility-settle flush executes
  function simulateVisibilitySequence(
    initial: { cols: number; rows: number },
    frames: Array<{ t: number; cols: number; rows: number }>
  ): Array<{ t: number; cols: number; rows: number }> {
    let synced = { ...initial }
    let visual = { ...initial }
    const sent: Array<{ t: number; cols: number; rows: number }> = []
    let flushAt: number | null = null
    const restoredAt = 1000

    for (const f of frames) {
      const nowMs = restoredAt + f.t
      if (flushAt !== null && nowMs >= flushAt) {
        if (visual.cols !== synced.cols || visual.rows !== synced.rows) {
          synced = { ...visual }
          sent.push({ t: flushAt - restoredAt, ...synced })
        }
        flushAt = null
      }
      visual = { cols: f.cols, rows: f.rows }
      const d = decideResizePtySync({
        isPanelDrag: false,
        nowMs,
        lastPtySyncAtMs: 0,
        visibilityRestoredAtMs: restoredAt
      })
      if (!d.deferPtySync) {
        if (visual.cols !== synced.cols || visual.rows !== synced.rows) {
          synced = { ...visual }
          sent.push({ t: f.t, ...synced })
        }
        flushAt = null
      } else if (d.scheduleTrailingPtyFlushMs !== null && flushAt === null) {
        flushAt = nowMs + d.scheduleTrailingPtyFlushMs
      }
    }

    if (flushAt !== null) {
      const d = decideResizePtySync({
        isPanelDrag: false,
        nowMs: flushAt,
        lastPtySyncAtMs: 0,
        visibilityRestoredAtMs: restoredAt
      })
      assert.equal(d.deferPtySync, false)
      if (visual.cols !== synced.cols || visual.rows !== synced.rows) {
        synced = { ...visual }
        sent.push({ t: flushAt - restoredAt, ...synced })
      }
    }
    return sent
  }

  // Case 1: round-trip 2-row bounce (184x49 -> 184x51 -> 184x49) -> ZERO PTY resize IPC calls
  const bounceSent = simulateVisibilitySequence({ cols: 184, rows: 49 }, [
    { t: 9, cols: 184, rows: 51 },
    { t: 29, cols: 184, rows: 49 }
  ])
  assert.deepEqual(bounceSent, [])

  // Case 2: genuine post-restore size change with intermediate step -> EXACTLY ONE coalesced PTY resize
  const genuineSent = simulateVisibilitySequence({ cols: 248, rows: 49 }, [
    { t: 4, cols: 184, rows: 49 },
    { t: 37, cols: 184, rows: 51 }
  ])
  assert.deepEqual(genuineSent, [{ t: VISIBILITY_RESTORE_PTY_SETTLE_MS, cols: 184, rows: 51 }])
})

test('TRS-U09: getRemainingVisibilityRestoreSettleMs prevents macOS 80 ms surface resume from bypassing 120 ms PTY settle', () => {
  const restoredAt = 2000
  // At t = 80 ms (macOS surfaceResumeDebounceMs), 40 ms remain in the 120 ms settle window.
  assert.equal(
    getRemainingVisibilityRestoreSettleMs(restoredAt + 80, restoredAt),
    VISIBILITY_RESTORE_PTY_SETTLE_MS - 80
  )
  // At t = 120 ms and beyond, the settle window has elapsed -> immediate PTY sync allowed.
  assert.equal(getRemainingVisibilityRestoreSettleMs(restoredAt + VISIBILITY_RESTORE_PTY_SETTLE_MS, restoredAt), null)
  assert.equal(getRemainingVisibilityRestoreSettleMs(restoredAt + 150, restoredAt), null)
  // Unset or clock-skewed timestamps never defer.
  assert.equal(getRemainingVisibilityRestoreSettleMs(restoredAt + 10, 0), null)
  assert.equal(getRemainingVisibilityRestoreSettleMs(restoredAt - 1, restoredAt), null)
})
