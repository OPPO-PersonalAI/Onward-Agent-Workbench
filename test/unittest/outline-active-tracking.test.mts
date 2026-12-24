/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * OAT-U-*: Pure decision tests locking Outline active-symbol cursor-vs-scroll
 * arbitration so `editor.setPosition` + `editor.revealLineInCenter` never lets
 * the resulting viewport-top scroll event clobber the cursor's active symbol.
 *
 * Usage: node --experimental-strip-types test/unittest/outline-active-tracking.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CURSOR_ACTIVE_SCROLL_SUPPRESS_MS,
  findDeepestContainingOutlineItem,
  findNearestOutlineItemForLine,
  resolveOutlineActiveItemAfterReparse,
  shouldAcceptScrollOutlineSync
} from '../../src/components/ProjectEditor/Outline/outlineActiveTracking.ts'
import type { OutlineItem } from '../../src/components/ProjectEditor/Outline/types.ts'

function sym(
  name: string,
  startLine: number,
  endLine: number,
  children: OutlineItem[] = [],
  depth = 0
): OutlineItem {
  return {
    name,
    kind: 11,
    startLine,
    startColumn: 1,
    endLine,
    endColumn: 20,
    children,
    depth
  }
}

const CPP_SAMPLE: OutlineItem[] = [
  sym('audio::dsp', 22, 47, [
    sym('AudioPipeline', 31, 45, [
      sym('operator==', 41, 41, [], 2)
    ], 1)
  ], 0),
  sym('freeSignalScore', 49, 58)
]

test('OAT-U-01: scroll sync is suppressed right after cursor move (revealLineInCenter clobber guard)', () => {
  assert.equal(
    shouldAcceptScrollOutlineSync({ nowMs: 1000, lastCursorChangeAtMs: 1000 }),
    false
  )
  assert.equal(
    shouldAcceptScrollOutlineSync({
      nowMs: 1000 + CURSOR_ACTIVE_SCROLL_SUPPRESS_MS - 1,
      lastCursorChangeAtMs: 1000
    }),
    false
  )
})

test('OAT-U-02: scroll sync resumes once suppress window elapses or when no cursor move occurred', () => {
  assert.equal(
    shouldAcceptScrollOutlineSync({ nowMs: 500, lastCursorChangeAtMs: 0 }),
    true
  )
  assert.equal(
    shouldAcceptScrollOutlineSync({
      nowMs: 1000 + CURSOR_ACTIVE_SCROLL_SUPPRESS_MS,
      lastCursorChangeAtMs: 1000
    }),
    true
  )
  assert.equal(
    shouldAcceptScrollOutlineSync({ nowMs: 2500, lastCursorChangeAtMs: 1000 }),
    true
  )
})

test('OAT-U-03: findDeepestContainingOutlineItem resolves nested and body lines accurately', () => {
  assert.equal(findDeepestContainingOutlineItem(CPP_SAMPLE, 52)?.name, 'freeSignalScore')
  assert.equal(findDeepestContainingOutlineItem(CPP_SAMPLE, 41)?.name, 'operator==')
  assert.equal(findDeepestContainingOutlineItem(CPP_SAMPLE, 35)?.name, 'AudioPipeline')
  assert.equal(findDeepestContainingOutlineItem(CPP_SAMPLE, 20), null)
})

test('OAT-U-04: post-reparse active resolution keeps cursor-inside-body symbol over top visible line', () => {
  // Simulates PMN-51: cursor is at line 52 inside freeSignalScore, while
  // revealLineInCenter scrolled topVisibleLine to 41 (operator==).
  const active = resolveOutlineActiveItemAfterReparse({
    items: CPP_SAMPLE,
    cursorLine: 52,
    topVisibleLine: 41,
    nowMs: 1020,
    lastCursorChangeAtMs: 1000
  })
  assert.equal(active?.name, 'freeSignalScore')

  // When cursor is outside any symbol (line 1) and no recent cursor move is
  // active, falls back to the nearest symbol at topVisibleLine.
  const scrollFallback = resolveOutlineActiveItemAfterReparse({
    items: CPP_SAMPLE,
    cursorLine: 1,
    topVisibleLine: 41,
    nowMs: 5000,
    lastCursorChangeAtMs: 0
  })
  assert.equal(scrollFallback?.name, findNearestOutlineItemForLine(CPP_SAMPLE, 41)?.name)
  assert.equal(scrollFallback?.name, 'operator==')
})
