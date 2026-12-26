/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for main-process TerminalDataBuffer micro-batching, DEC Mode 2026
 * synchronized-output framing, and pure-echo fast-path gating. Pairs with
 * `run-terminal-perf` (TP-06..TP-09) and `run-terminal-architecture-baseline`
 * (TAB-02).
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-data-buffer.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  TerminalDataBuffer,
  scanSynchronizedOutputMode,
  isPureEchoFastPathCandidate,
  type TerminalDataBatchFlushEvent,
  type TerminalDataHiddenTrimEvent,
  type TerminalDataSendMeta,
  type TerminalDataSyncTimeoutEvent
} from '../../electron/main/terminal-data-buffer.ts'
import { HIDDEN_TRIM_SAFE_RESET_PREFIX } from '../../electron/shared/terminal-hidden-trim.ts'

function createVirtualClock() {
  let now = 1000
  let nextId = 1
  const timers = new Map<number, { id: number; dueAt: number; callback: () => void }>()

  return {
    now: () => now,
    setTimeout: (callback: () => void, delayMs: number) => {
      const id = nextId++
      timers.set(id, { id, dueAt: now + Math.max(0, delayMs), callback })
      return id as unknown as ReturnType<typeof globalThis.setTimeout>
    },
    clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => {
      timers.delete(handle as unknown as number)
    },
    pendingCount: () => timers.size,
    advanceBy: (ms: number) => {
      assert.ok(ms >= 0, 'clock delta must be non-negative')
      const target = now + ms
      let guard = 0
      while (true) {
        const due = [...timers.values()]
          .filter(entry => entry.dueAt <= target)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0]
        if (!due) break
        assert.ok(++guard < 5000, 'virtual timer loop exceeded safety ceiling')
        timers.delete(due.id)
        now = Math.max(now, due.dueAt)
        due.callback()
      }
      now = target
    }
  }
}

test('TDB-U-01 pure short echoes without ESC pass through at 0 ms while empty input is ignored', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta; at: number }> = []
  const buf = new TerminalDataBuffer(
    'term-1',
    (_id, data, meta) => deliveries.push({ data, meta, at: clock.now() }),
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }
  )

  buf.push('')
  assert.equal(deliveries.length, 0)

  buf.push('a')
  buf.push('\r\n')
  buf.push('\x08 \x08')
  assert.equal(deliveries.length, 3)
  assert.deepEqual(deliveries.map(d => d.data), ['a', '\r\n', '\x08 \x08'])
  assert.ok(deliveries.every(d => d.meta.path === 'fast' && d.meta.flushReason === 'fast' && d.meta.bufferAgeMs === 0))

  buf.notifyInteractiveInput()
  buf.push('z')
  assert.equal(deliveries.length, 4)
  assert.equal(deliveries[3].meta.path, 'boost')
  assert.equal(deliveries[3].meta.flushReason, 'boost')
  assert.equal(clock.pendingCount(), 0)

  assert.equal(isPureEchoFastPathCandidate('x'.repeat(64), 64), true)
  assert.equal(isPureEchoFastPathCandidate('x'.repeat(65), 64), false)
  assert.equal(isPureEchoFastPathCandidate('\x1b[J', 64), false)
  assert.equal(isPureEchoFastPathCandidate('\x9b2J', 64), false)
})

test('TDB-U-02 short ANSI erase headers never take 0 ms fast path and coalesce at 8 ms focused vs 16 ms unfocused', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ id: string; data: string; meta: TerminalDataSendMeta; at: number }> = []

  const focused = new TerminalDataBuffer(
    'focused',
    (id, data, meta) => deliveries.push({ id, data, meta, at: clock.now() }),
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }
  )
  focused.setFocused(true)
  focused.notifyInteractiveInput()

  const unfocused = new TerminalDataBuffer(
    'unfocused',
    (id, data, meta) => deliveries.push({ id, data, meta, at: clock.now() }),
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }
  )
  unfocused.setFocused(false)

  // Even with interactiveBoost active, an 11-byte erase header with ESC must wait and coalesce!
  focused.push('\x1b[2J\x1b[3J\x1b[H')
  unfocused.push('\x1b[J')
  assert.equal(deliveries.length, 0, 'ESC erase sequence must never flush ahead of body at 0 ms')

  clock.advanceBy(1)
  focused.push('BODY-CHUNK-1-')
  focused.push('BODY-CHUNK-2')
  unfocused.push('BG-BODY')

  clock.advanceBy(6) // total 7 ms < 8 ms
  assert.equal(deliveries.length, 0)

  clock.advanceBy(1) // total 8 ms -> focused flushes, unfocused still waiting for 16 ms
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].id, 'focused')
  assert.equal(deliveries[0].data, '\x1b[2J\x1b[3J\x1b[HBODY-CHUNK-1-BODY-CHUNK-2')
  assert.equal(deliveries[0].meta.flushReason, 'cadence')
  assert.equal(deliveries[0].meta.chunkCount, 3)

  clock.advanceBy(7) // total 15 ms < 16 ms
  assert.equal(deliveries.length, 1)

  clock.advanceBy(1) // total 16 ms -> unfocused flushes
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].id, 'unfocused')
  assert.equal(deliveries[1].data, '\x1b[JBG-BODY')
  assert.equal(deliveries[1].meta.flushReason, 'cadence')
  assert.equal(clock.pendingCount(), 0)
})

test('TDB-U-03 DEC Mode 2026 holds across 1024 B chunks past 8 ms and early-flushes immediately on ?2026l', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta; at: number }> = []
  const buf = new TerminalDataBuffer(
    'agy-sync',
    (_id, data, meta) => deliveries.push({ data, meta, at: clock.now() }),
    { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }
  )
  buf.setFocused(true)

  const c1 = '\x1b[?2026h\x1b[J' + 'A'.repeat(1013)
  const c2 = 'B'.repeat(1024)
  const c3 = 'C'.repeat(1024)
  const c4 = 'D'.repeat(500) + '\x1b[?2026l'

  buf.push(c1)
  clock.advanceBy(4)
  buf.push(c2)
  clock.advanceBy(6) // 10 ms elapsed (> 8 ms focused cadence), still inside ?2026h!
  assert.equal(deliveries.length, 0, 'open ?2026h block must hold past 8 ms up to 24 ms ceiling')

  buf.push(c3)
  clock.advanceBy(3) // 13 ms elapsed
  assert.equal(deliveries.length, 0)

  buf.push(c4) // closes ?2026l at 13 ms -> must flush synchronously without waiting for 24 ms!
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].at, 1013)
  assert.equal(deliveries[0].data, c1 + c2 + c3 + c4)
  assert.equal(deliveries[0].meta.flushReason, 'sync-end')
  assert.equal(deliveries[0].meta.syncOutput, true)
  assert.equal(deliveries[0].meta.chunkCount, 4)
  assert.equal(clock.pendingCount(), 0)
})

test('TDB-U-04 split escape sequences across chunks, combined DEC params, DECRQM query, and RIS/DECSTR resets', () => {
  // 1. Split `\x1b[?20` + `26h` and `\x1b[?2026` + `l`
  let s = scanSynchronizedOutputMode(false, '', 'prefix\x1b[?20')
  assert.equal(s.inSync, false)
  assert.equal(s.carry, '\x1b[?20')

  s = scanSynchronizedOutputMode(s.inSync, s.carry, '26hframe-body\x1b[?2026')
  assert.equal(s.inSync, true)
  assert.equal(s.sawSyncStart, true)
  assert.equal(s.carry, '\x1b[?2026')

  s = scanSynchronizedOutputMode(s.inSync, s.carry, 'l')
  assert.equal(s.inSync, false)
  assert.equal(s.sawSyncEnd, true)
  assert.equal(s.carry, '')

  // 2. Combined DEC private modes (?25;2026h and ?2026;25l)
  const combinedOpen = scanSynchronizedOutputMode(false, '', '\x1b[?25;2026h')
  assert.equal(combinedOpen.inSync, true)
  const combinedClose = scanSynchronizedOutputMode(combinedOpen.inSync, combinedOpen.carry, '\x1b[?2026;25l')
  assert.equal(combinedClose.inSync, false)
  assert.equal(combinedClose.sawSyncEnd, true)

  // 3. DECRQM query (\x1b[?2026$p) must NOT enter synchronized mode or leak carry
  const query = scanSynchronizedOutputMode(false, '', '\x1b[?2026$p')
  assert.equal(query.inSync, false)
  assert.equal(query.sawSyncStart, false)
  assert.equal(query.carry, '')

  // 4. RIS (\x1bc) and DECSTR (\x1b[!p) clear an open sync block
  const ris = scanSynchronizedOutputMode(true, '\x1b', 'c')
  assert.equal(ris.inSync, false)
  const decstr = scanSynchronizedOutputMode(true, '\x1b[', '!p')
  assert.equal(decstr.inSync, false)
})

test('TDB-U-05 unclosed ?2026h flushes at 24 ms hold ceiling and self-heals fast path after 1000 ms stale reset', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta; at: number }> = []
  const timeouts: TerminalDataSyncTimeoutEvent[] = []
  const buf = new TerminalDataBuffer(
    'hung-cli',
    (_id, data, meta) => deliveries.push({ data, meta, at: clock.now() }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onSyncTimeout: (ev) => timeouts.push(ev)
    }
  )
  buf.setFocused(true)

  buf.push('\x1b[?2026hPARTIAL')
  clock.advanceBy(23)
  assert.equal(deliveries.length, 0)

  clock.advanceBy(1) // 24 ms hold ceiling reached
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].meta.flushReason, 'sync-timeout')
  assert.equal(timeouts.length, 1)
  assert.equal(timeouts[0].reason, 'hold-ceiling')

  // Subsequent trickled output before ?2026l uses normal 8 ms cadence instead of stalling 24 ms again
  buf.push('\x1b[32mMORE')
  clock.advanceBy(8)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].meta.flushReason, 'cadence')

  // After 1000 ms without ?2026l, stale sync resets and 0 ms pure-echo fast path works again
  clock.advanceBy(1000)
  buf.push('k')
  assert.equal(deliveries.length, 3)
  assert.equal(deliveries[2].meta.path, 'fast')
  assert.equal(timeouts.length, 2)
  assert.equal(timeouts[1].reason, 'stale-reset')
})

test('TDB-U-06 64 KB force flush, focus tightening without tearing, surrogate-safe hidden trim, and dispose', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta; at: number }> = []
  const buf = new TerminalDataBuffer(
    'term-ops',
    (_id, data, meta) => deliveries.push({ data, meta, at: clock.now() }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      hiddenMaxBytes: 10
    }
  )

  // Unfocused buffer receives erase at t=1000 (scheduled for 1016), then focuses at t=1003 -> tightens to 1008, NOT 1003!
  buf.push('\x1b[J')
  clock.advanceBy(3)
  buf.setFocused(true)
  assert.equal(deliveries.length, 0, 'focusing at 3 ms must tighten to 8 ms deadline, not tear an in-flight frame')
  buf.push('FRAME')
  clock.advanceBy(5) // t=1008
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].data, '\x1b[JFRAME')

  // 64 KB force flush
  const big = '\x1b[0m' + 'X'.repeat(64 * 1024)
  buf.push(big)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].meta.flushReason, 'force-bytes')

  // Hidden terminal surrogate-safe tail trim:
  // (a) '12345' (5) + '😀' (2) + '67890123' (8) = 15 code units -> -10 lands on index 5 (high surrogate) and preserves '😀'
  buf.setVisible(false)
  buf.push('12345\uD83D\uDE0067890123')
  buf.setVisible(true)
  assert.equal(deliveries.length, 3)
  assert.equal(deliveries[2].data, '\uD83D\uDE0067890123')
  assert.equal(deliveries[2].meta.flushReason, 'visibility')

  // (b) '12345' (5) + '😀' (2) + '678901234' (9) = 16 code units -> -10 lands on index 6 (low surrogate) and drops it
  buf.setVisible(false)
  buf.push('12345\uD83D\uDE00678901234')
  buf.setVisible(true)
  assert.equal(deliveries.length, 4)
  assert.equal(deliveries[3].data, '678901234')
  assert.equal(deliveries[3].meta.flushReason, 'visibility')

  // Dispose flushes remaining visible data and ignores later pushes
  buf.push('\x1b[31mLAST')
  buf.dispose()
  assert.equal(deliveries.length, 5)
  assert.equal(deliveries[4].meta.flushReason, 'dispose')
  buf.push('ignored')
  assert.equal(deliveries.length, 5)
  assert.equal(clock.pendingCount(), 0)
})

test('TDB-U-07 back-to-back ?2026l+?2026h chunks flush completed frame immediately without starvation, >80 KB sync frame spans force-bytes+sync-end, and flush startUs precedes send', () => {
  const clock = createVirtualClock()
  let us = 500_000
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta; at: number; sendUs: number }> = []
  const batchEvents: TerminalDataBatchFlushEvent[] = []

  const buf = new TerminalDataBuffer(
    'agy-stream',
    (_id, data, meta) => {
      us += 42 // simulate IPC serialization work inside send()
      deliveries.push({ data, meta, at: clock.now(), sendUs: us })
    },
    {
      now: clock.now,
      nowUs: () => {
        us += 5
        return us
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onBatchFlush: (ev) => batchEvents.push(ev)
    }
  )
  buf.setFocused(true)

  // 1. Back-to-back frames where `?2026l` and the next `?2026h` share a PTY read:
  // Completed Frame 1 must flush immediately on `sync-end`, and 20 consecutive
  // 800 B frames at 10 ms intervals must deliver all 20 frames immediately with
  // zero starvation (never waiting for 64 KB).
  buf.push('\x1b[?2026hFRAME_0_START_')
  assert.equal(deliveries.length, 0)

  for (let i = 0; i < 20; i++) {
    clock.advanceBy(10)
    const tail = `FRAME_${i}_END_${'x'.repeat(700)}\x1b[?2026l`
    const nextHead = `\x1b[?2026hFRAME_${i + 1}_START_`
    buf.push(tail + nextHead)
    assert.equal(deliveries.length, i + 1, `frame ${i} must flush immediately on ?2026l even when ?2026h follows in the same chunk`)
    assert.equal(deliveries[i].meta.flushReason, 'sync-end')
    assert.equal(deliveries[i].meta.syncOutput, true)
    assert.ok(deliveries[i].data.startsWith(`\x1b[?2026hFRAME_${i}_START_`))
    assert.ok(deliveries[i].data.endsWith('\x1b[?2026l'))
    // startUs must be recorded BEFORE send() executes so recordComplete captures non-zero duration
    assert.ok(batchEvents[i].startUs < deliveries[i].sendUs, 'batch flush startUs must precede send() completion')
  }

  // Close the trailing Frame 20 cleanly (also test split `?2026` + `l\x1b[?2026h` boundary)
  buf.push('FRAME_20_MID\x1b[?2026')
  assert.equal(deliveries.length, 20)
  buf.push('l\x1b[?2026hFRAME_21_OPEN')
  assert.equal(deliveries.length, 21)
  assert.ok(deliveries[20].data.endsWith('\x1b[?2026l'))
  buf.push('FRAME_21_CLOSE\x1b[?2026l')
  assert.equal(deliveries.length, 22)
  assert.equal(deliveries[21].data, '\x1b[?2026hFRAME_21_OPENFRAME_21_CLOSE\x1b[?2026l')
  assert.equal(clock.pendingCount(), 0)

  // 2. Oversized > 80 KB single Mode 2026 frame spans `force-bytes` + `sync-end` without losing sync state
  const beforeLargeCount = deliveries.length
  buf.push('\x1b[?2026h')
  for (let c = 0; c < 84; c++) {
    buf.push('L'.repeat(1024))
  }
  const afterForceCount = deliveries.length
  assert.equal(afterForceCount - beforeLargeCount, 1, '> 80 KB sync block should force-flush once at 64 KB')
  assert.equal(deliveries[beforeLargeCount].meta.flushReason, 'force-bytes')
  assert.equal(deliveries[beforeLargeCount].meta.syncOutput, true)

  buf.push('TAIL\x1b[?2026l')
  assert.equal(deliveries.length, afterForceCount + 1, 'closing ?2026l after force-bytes must still early-flush immediately')
  assert.equal(deliveries[afterForceCount].meta.flushReason, 'sync-end')
  assert.equal(deliveries[afterForceCount].meta.syncOutput, true)

  // 3. Explicit `exit` flush drains buffered ANSI output before TERMINAL_EXIT
  buf.push('\x1b[31mFatal: child exited\x1b[0m\r\n')
  assert.equal(deliveries.length, afterForceCount + 1)
  buf.flush('exit')
  assert.equal(deliveries.length, afterForceCount + 2)
  assert.equal(deliveries[afterForceCount + 1].meta.flushReason, 'exit')
  assert.equal(clock.pendingCount(), 0)
})

test('TDB-U-08 mode-aware hidden cap keeps normal screen at 512 KB while alt-screen retains 1.5 MB lossless', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta }> = []
  const trims: TerminalDataHiddenTrimEvent[] = []

  const buf = new TerminalDataBuffer(
    'alt-lossless',
    (_id, data, meta) => deliveries.push({ data, meta }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onHiddenTrim: (ev) => trims.push(ev)
    }
  )

  buf.setAltScreen(true)
  buf.setVisible(false)

  const frame1 = '\x1b[?2026h\x1b[1;1HHEADER_FRAME_1\x1b[?2026l'
  const diffFrame = '\x1b[?2026h\x1b[5;1H\x1b[38;2;255;128;64m' + 'D'.repeat(2000) + '\x1b[?2026l'
  buf.push(frame1)
  let totalPushed = frame1.length
  while (totalPushed < 1536 * 1024) {
    buf.push(diffFrame)
    totalPushed += diffFrame.length
  }

  assert.equal(trims.length, 0, '1.5 MB alt-screen differential stream must not trim under 4 MB cap')
  assert.equal(buf.getBufferedBytes(), totalPushed)

  buf.setVisible(true)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].meta.flushReason, 'visibility')
  assert.equal(deliveries[0].meta.trimmedWhileHidden, undefined)
  assert.equal(deliveries[0].data.length, totalPushed)
  assert.ok(deliveries[0].data.startsWith(frame1))
})

test('TDB-U-09 alt-screen output exceeding 4 MB trims safely at Mode 2026 boundary and flags visibility repaint', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta }> = []
  const trims: TerminalDataHiddenTrimEvent[] = []

  const buf = new TerminalDataBuffer(
    'alt-overflow',
    (_id, data, meta) => deliveries.push({ data, meta }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      altScreenHiddenMaxBytes: 64 * 1024,
      altScreenCompactThresholdBytes: 32 * 1024,
      onHiddenTrim: (ev) => trims.push(ev)
    }
  )

  buf.setAltScreen(true)
  buf.setVisible(false)

  // Push > 100 KB of Mode 2026 differential frames (no full clear) with 24-bit SGR.
  for (let i = 0; i < 60; i++) {
    buf.push(`\x1b[?2026h\x1b[4;1H\x1b[38;2;255;128;64mFRAME_${i}_${'X'.repeat(1800)}\x1b[?2026l`)
  }

  assert.ok(trims.length > 0)
  assert.ok(trims.every((ev) => ev.altScreen === true && ev.lossyDropped === true))
  assert.ok(buf.getBufferedBytes() <= 64 * 1024)

  buf.setVisible(true)
  assert.equal(deliveries.length, 1)
  const flushed = deliveries[0]
  assert.equal(flushed.meta.flushReason, 'visibility')
  assert.equal(flushed.meta.trimmedWhileHidden, true)
  assert.ok((flushed.meta.droppedBytesWhileHidden ?? 0) > 0)
  assert.ok(flushed.data.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX + '\x1b[?2026h'))
  assert.ok(!flushed.data.slice(HIDDEN_TRIM_SAFE_RESET_PREFIX.length).startsWith('2;255;128;64m'))

  // A subsequent hide/show without trimming must NOT carry stale trimmedWhileHidden flags.
  buf.setVisible(false)
  buf.push('\x1b[?2026hSMALL\x1b[?2026l')
  buf.setVisible(true)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].meta.trimmedWhileHidden, undefined)
})

test('TDB-U-10 proactive full-clear compaction in alt-screen stays lossless without flagging repaint', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta }> = []
  const trims: TerminalDataHiddenTrimEvent[] = []

  const buf = new TerminalDataBuffer(
    'alt-compact',
    (_id, data, meta) => deliveries.push({ data, meta }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      altScreenHiddenMaxBytes: 128 * 1024,
      altScreenCompactThresholdBytes: 16 * 1024,
      onHiddenTrim: (ev) => trims.push(ev)
    }
  )

  buf.setAltScreen(true)
  buf.setVisible(false)

  for (let i = 0; i < 12; i++) {
    buf.push(`\x1b[?2026h\x1b[4;1HOLD_${i}_${'A'.repeat(1800)}\x1b[?2026l`)
  }
  const beforeClearBytes = buf.getBufferedBytes()
  assert.ok(beforeClearBytes > 16 * 1024)

  buf.push('\x1b[?2026h\x1b[2J\x1b[HFRESH_FULL_SCREEN_FRAME\x1b[?2026l')
  assert.ok(buf.getBufferedBytes() < 256, 'full clear should proactively compact stale frames')
  assert.equal(trims.length, 1)
  assert.equal(trims[0].compacted, true)
  assert.equal(trims[0].lossyDropped, false)
  assert.equal(trims[0].cutKind, 'full-clear-compaction')

  buf.setVisible(true)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].meta.trimmedWhileHidden, undefined)
  assert.ok(deliveries[0].data.includes('FRESH_FULL_SCREEN_FRAME'))
  assert.ok(!deliveries[0].data.includes('OLD_0_'))
})

test('TDB-U-11 external global-cap budget trimming and mode-change cap tightening work safely', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta }> = []
  const trims: TerminalDataHiddenTrimEvent[] = []

  const buf = new TerminalDataBuffer(
    'global-cap-term',
    (_id, data, meta) => deliveries.push({ data, meta }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      hiddenMaxBytes: 1024,
      altScreenHiddenMaxBytes: 8192,
      altScreenCompactThresholdBytes: 4096,
      onHiddenTrim: (ev) => trims.push(ev)
    }
  )

  buf.setAltScreen(true)
  buf.setVisible(false)
  for (let i = 0; i < 6; i++) {
    buf.push(`\x1b[?2026h\x1b[38;2;10;20;30mROW_${i}_${'Z'.repeat(800)}\x1b[?2026l`)
  }
  assert.ok(buf.getBufferedBytes() > 4000)

  // Global cap pushes budget down to 2048 B.
  const removed = buf.trimHiddenToBudget(2048, 'global-cap')
  assert.ok(removed > 0)
  assert.ok(buf.getBufferedBytes() <= 2048)
  assert.equal(trims[trims.length - 1].reason, 'global-cap')

  // Leaving alt-screen while hidden immediately tightens to normal 1024 B cap.
  buf.setAltScreen(false)
  assert.ok(buf.getBufferedBytes() <= 1024)
  assert.equal(trims[trims.length - 1].reason, 'mode-change')

  buf.setVisible(true)
  assert.equal(deliveries.length, 1)
  assert.ok(deliveries[0].data.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX))
})

test('TDB-U-12 flushBeforeResize drains visible buffered output with reason resize and keeps hidden output gated', () => {
  const clock = createVirtualClock()
  const deliveries: Array<{ data: string; meta: TerminalDataSendMeta }> = []

  const buf = new TerminalDataBuffer(
    'resize-drain-term',
    (_id, data, meta) => deliveries.push({ data, meta }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      focusedFlushIntervalMs: 8,
      unfocusedVisibleFlushIntervalMs: 16
    }
  )

  // Unfocused visible terminal buffers small chunks for 16ms instead of fast-pathing.
  buf.setFocused(false)
  buf.push('\r\r\x1b[A\x1b[Jprompt % ')
  assert.equal(deliveries.length, 0)
  assert.ok(buf.getBufferedBytes() > 0)

  // Resizing drains prior-width buffered output immediately before SIGWINCH.
  buf.flushBeforeResize()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].meta.flushReason, 'resize')
  assert.equal(deliveries[0].data, '\r\r\x1b[A\x1b[Jprompt % ')
  assert.equal(buf.getBufferedBytes(), 0)

  // No-op when empty.
  buf.flushBeforeResize()
  assert.equal(deliveries.length, 1)

  // Hidden terminal must NOT flush on resize.
  buf.setVisible(false)
  buf.push('HIDDEN_OUTPUT')
  buf.flushBeforeResize()
  assert.equal(deliveries.length, 1)
  assert.ok(buf.getBufferedBytes() > 0)

  // Restoring visibility still delivers the retained hidden output.
  buf.setVisible(true)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].meta.flushReason, 'visibility')
  assert.equal(deliveries[1].data, 'HIDDEN_OUTPUT')
})
