/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for the pure `shouldRecordWheelToArrows` predicate (D5).
 * Locks down that `wheel-to-arrows` diagnostics fire ONLY on `wheel` events
 * when `bufferType === 'alternate'` AND `mouseTrackingMode === 'none'` — never
 * when a mouse protocol (`x10` / `vt200` / `drag` / `any`) is active or on the
 * normal buffer.
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-wheel-diagnostic.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  shouldRecordWheelToArrows,
  type TerminalMouseTrackingMode,
  type TerminalWheelBufferType
} from '../../src/terminal/terminal-wheel-diagnostic.ts'

const ALL_MOUSE_MODES: readonly TerminalMouseTrackingMode[] = ['none', 'x10', 'vt200', 'drag', 'any']
const ALL_BUFFER_TYPES: readonly TerminalWheelBufferType[] = ['normal', 'alternate']

test('TWD-U-01 fires ONLY for wheel events on alternate buffer with mouseTrackingMode=none', () => {
  for (const bufferType of ALL_BUFFER_TYPES) {
    for (const mouseTrackingMode of ALL_MOUSE_MODES) {
      const expected = bufferType === 'alternate' && mouseTrackingMode === 'none'
      assert.equal(
        shouldRecordWheelToArrows({ eventType: 'wheel', bufferType, mouseTrackingMode }),
        expected,
        `bufferType=${bufferType}, mouseTrackingMode=${mouseTrackingMode}`
      )
    }
  }
})

test('TWD-U-02 non-wheel event types never fire even in alternate buffer with mouseTrackingMode=none', () => {
  for (const eventType of ['mousewheel', 'mousedown', 'mousemove', 'scroll', '']) {
    assert.equal(
      shouldRecordWheelToArrows({
        eventType,
        bufferType: 'alternate',
        mouseTrackingMode: 'none'
      }),
      false,
      `eventType=${eventType}`
    )
  }
})
