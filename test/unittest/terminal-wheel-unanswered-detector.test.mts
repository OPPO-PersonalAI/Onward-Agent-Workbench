/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-wheel-unanswered-detector.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TerminalWheelUnansweredDetector,
  WHEEL_ANSWER_MIN_OUTPUT_BYTES,
  type WheelAnsweredSummaryEvent,
  type WheelUnansweredEvent
} from '../../electron/shared/terminal-wheel-unanswered-detector.ts'

function createFakeClock() {
  let nowMs = 10_000
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()

  return {
    now: () => nowMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { at: nowMs + ms, fn })
      return id
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number)
    },
    advance(ms: number) {
      const target = nowMs + ms
      while (true) {
        let soonestId: number | null = null
        let soonestAt = Infinity
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < soonestAt) {
            soonestAt = entry.at
            soonestId = id
          }
        }
        if (soonestId === null) break
        const entry = timers.get(soonestId)!
        timers.delete(soonestId)
        nowMs = entry.at
        entry.fn()
      }
      nowMs = target
    }
  }
}

test('TWUD-U-01: <3 wheel events do not fire; >=3 within 1 s with no output for 1500 ms fires unanswered', () => {
  const clock = createFakeClock()
  const unanswered: WheelUnansweredEvent[] = []
  const detector = new TerminalWheelUnansweredDetector({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onWheelUnanswered: (ev) => unanswered.push(ev)
  })

  detector.recordOutput('t1', 512)
  detector.recordResize('t1', 100, 40)
  detector.setInputModeState('t1', { activeDecModes: [1002, 1006] })
  detector.setFocusState('t1', true, 'in')

  // Only 2 wheel events -> must NOT fire
  detector.recordWheelWrite('t1', 1)
  clock.advance(100)
  detector.recordWheelWrite('t1', 1)
  clock.advance(2000)
  assert.equal(unanswered.length, 0)

  // 3 wheel events within 1 s, then silence for 1500 ms -> fires once
  detector.recordWheelWrite('t1', 1)
  clock.advance(200)
  detector.recordWheelWrite('t1', 1)
  clock.advance(200)
  detector.recordWheelWrite('t1', 1)

  clock.advance(1499)
  assert.equal(unanswered.length, 0)

  clock.advance(1)
  assert.equal(unanswered.length, 1)
  assert.equal(unanswered[0].terminalId, 't1')
  assert.equal(unanswered[0].wheelCount, 3)
  assert.equal(unanswered[0].msSinceLastOutput, 4000)
  assert.equal(unanswered[0].lastResizes.length, 1)
  assert.deepEqual(unanswered[0].inputModeState, { activeDecModes: [1002, 1006] })
  assert.equal(unanswered[0].focusState.focused, true)
  assert.equal(unanswered[0].focusState.lastEvent, 'in')
  assert.equal(detector.getCountsSnapshot().wheelUnansweredCountByTerminal.t1, 1)
  detector.dispose()
})

test('TWUD-U-02: output within 1500 ms cancels unanswered and increments answered count', () => {
  const clock = createFakeClock()
  const unanswered: WheelUnansweredEvent[] = []
  const summaries: WheelAnsweredSummaryEvent[] = []
  const detector = new TerminalWheelUnansweredDetector({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onWheelUnanswered: (ev) => unanswered.push(ev),
    onWheelAnsweredSummary: (s) => summaries.push(s)
  })

  // Delayed-echo burst: 3 wheel writes then output at +1400 ms
  detector.recordWheelWrite('t1', 1)
  clock.advance(50)
  detector.recordWheelWrite('t1', 1)
  clock.advance(50)
  detector.recordWheelWrite('t1', 1)
  clock.advance(1400)
  detector.recordOutput('t1', 512)

  // Advance well past 1500 ms -> unanswered must stay 0
  clock.advance(5000)
  assert.equal(unanswered.length, 0)
  assert.equal(detector.getCountsSnapshot().wheelAnsweredCountByTerminal.t1, 1)

  // Fast per-wheel echo burst: wheel -> echo -> wheel -> echo -> wheel -> echo
  detector.recordWheelWrite('t1', 1)
  clock.advance(20)
  detector.recordOutput('t1', 256)
  clock.advance(20)
  detector.recordWheelWrite('t1', 1)
  clock.advance(20)
  detector.recordOutput('t1', 256)
  clock.advance(20)
  detector.recordWheelWrite('t1', 1)
  clock.advance(20)
  detector.recordOutput('t1', 256)
  clock.advance(2000)

  assert.equal(unanswered.length, 0)
  assert.equal(detector.getCountsSnapshot().wheelAnsweredCountByTerminal.t1, 2)

  // 60 s summary aggregates both answered bursts
  clock.advance(60_000)
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].totalAnswered, 2)
  assert.deepEqual(summaries[0].countsByTerminal, { t1: 2 })
  detector.dispose()
})

test('TWUD-U-03: enforces 30 s per-terminal rate limit independently per terminal', () => {
  const clock = createFakeClock()
  const unanswered: WheelUnansweredEvent[] = []
  const detector = new TerminalWheelUnansweredDetector({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onWheelUnanswered: (ev) => unanswered.push(ev)
  })

  const fireBurst = (tid: string) => {
    detector.recordWheelWrite(tid, 3)
    clock.advance(1500)
  }

  fireBurst('t1')
  assert.equal(unanswered.length, 1)

  // Within 30 s on t1 -> suppressed
  clock.advance(10_000)
  fireBurst('t1')
  assert.equal(unanswered.length, 1)

  // Different terminal t2 fires immediately regardless of t1 cooldown
  fireBurst('t2')
  assert.equal(unanswered.length, 2)
  assert.equal(unanswered[1].terminalId, 't2')

  // Past 30 s on t1 -> fires again
  clock.advance(25_000)
  fireBurst('t1')
  assert.equal(unanswered.length, 3)
  assert.equal(unanswered[2].terminalId, 't1')
  detector.dispose()
})

test('TWUD-U-04: burst window prunes wheel writes older than 1 s and ring buffer caps resizes at 8', () => {
  const clock = createFakeClock()
  const unanswered: WheelUnansweredEvent[] = []
  const detector = new TerminalWheelUnansweredDetector({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onWheelUnanswered: (ev) => unanswered.push(ev)
  })

  // Record 12 resizes -> ring buffer retains only last 8
  for (let i = 1; i <= 12; i++) {
    detector.recordResize('t1', 80 + i, 24 + i)
    clock.advance(10)
  }

  // Spread 3 wheel writes >1 s apart -> must NOT trigger
  detector.recordWheelWrite('t1', 1)
  clock.advance(600)
  detector.recordWheelWrite('t1', 1)
  clock.advance(600)
  detector.recordWheelWrite('t1', 1)
  clock.advance(2000)
  assert.equal(unanswered.length, 0)

  // Now send 3 within 1 s -> triggers with exactly last 8 resizes (5..12)
  detector.recordWheelWrite('t1', 3)
  clock.advance(1500)
  assert.equal(unanswered.length, 1)
  assert.equal(unanswered[0].lastResizes.length, 8)
  assert.equal(unanswered[0].lastResizes[0].cols, 85)
  assert.equal(unanswered[0].lastResizes[7].cols, 92)
  detector.dispose()
})

test('TWUD-U-05: tiny <256 B background status ticks (e.g. 83-84 B 1 Hz) do NOT mask unanswered wheel bursts, while >=256 B redraws answer them', () => {
  assert.equal(WHEEL_ANSWER_MIN_OUTPUT_BYTES, 256)

  const clock = createFakeClock()
  const unanswered: WheelUnansweredEvent[] = []
  const detector = new TerminalWheelUnansweredDetector({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onWheelUnanswered: (ev) => unanswered.push(ev)
  })

  // Record a meaningful baseline redraw first
  detector.recordOutput('t1', 1024)
  clock.advance(2000)

  // User wheels 3 times while 83 B / 84 B / 255 B background ticks arrive inside the 1500 ms window
  detector.recordWheelWrite('t1', 1)
  clock.advance(100)
  detector.recordOutput('t1', 83)
  detector.recordWheelWrite('t1', 1)
  clock.advance(100)
  detector.recordOutput('t1', 84)
  detector.recordWheelWrite('t1', 1)
  clock.advance(700)
  detector.recordOutput('t1', 83)
  clock.advance(500)
  detector.recordOutput('t1', 255)
  clock.advance(300)

  // Must STILL fire unanswered (tiny status ticks ignored!) and answered count remains 0
  assert.equal(unanswered.length, 1)
  assert.equal(unanswered[0].wheelCount, 3)
  assert.equal(detector.getCountsSnapshot().wheelUnansweredCountByTerminal.t1, 1)
  assert.equal(detector.getCountsSnapshot().wheelAnsweredCountByTerminal.t1, 0)

  // Now advance past cooldown and verify a >= 256 B scroll redraw DOES cancel & mark answered
  clock.advance(31_000)
  detector.recordWheelWrite('t1', 3)
  clock.advance(200)
  detector.recordOutput('t1', 256)
  clock.advance(2000)
  assert.equal(unanswered.length, 1)
  assert.equal(detector.getCountsSnapshot().wheelAnsweredCountByTerminal.t1, 1)
  detector.dispose()
})
