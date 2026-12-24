/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for escape-safe, Mode-2026-aware, and full-clear-compacting hidden
 * terminal buffer trimming (`electron/shared/terminal-hidden-trim.ts`).
 * Pairs with `run-terminal-perf` (TP-15, TP-16).
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-hidden-trim.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  HIDDEN_TRIM_SAFE_RESET_PREFIX,
  compactAltScreenChunksAtFullClear,
  containsFullClearCandidate,
  findSafeHeadTrimCutIndex,
  planGlobalHiddenBudgetTrims,
  trimHiddenChunksSafely
} from '../../electron/shared/terminal-hidden-trim.ts'

test('THT-U-01 exhaustive byte-offset cuts across CSI, OSC, DCS, charset ESC, 2-byte ESC, and C1 CSI leak zero escape tails', () => {
  const samples: Array<{ name: string; seq: string; prefix: string; suffix: string }> = [
    { name: '24-bit SGR CSI', seq: '\x1b[38;2;255;128;64m', prefix: 'PRE_', suffix: 'HELLO_TEXT' },
    { name: 'DEC private CSI', seq: '\x1b[?2026h', prefix: 'PRE_', suffix: 'SYNC_BODY' },
    { name: 'OSC BEL title', seq: '\x1b]0;Window Title\x07', prefix: 'PRE_', suffix: 'AFTER_OSC' },
    { name: 'OSC ST hyperlink', seq: '\x1b]8;;https://example.com\x1b\\', prefix: 'PRE_', suffix: 'LINK_TEXT' },
    { name: 'DCS ST payload', seq: '\x1bP+q544e\x1b\\', prefix: 'PRE_', suffix: 'AFTER_DCS' },
    { name: 'G0 DEC Special Graphics', seq: '\x1b(0', prefix: 'PRE_', suffix: 'qqqq' },
    { name: 'G0 US-ASCII reset', seq: '\x1b(B', prefix: 'PRE_', suffix: 'normal' },
    { name: '2-byte ESC RIS', seq: '\x1bc', prefix: 'PRE_', suffix: 'RESET_BODY' },
    { name: '8-bit C1 CSI', seq: '\x9b31;1m', prefix: 'PRE_', suffix: 'RED_TEXT' }
  ]

  for (const sample of samples) {
    const full = sample.prefix + sample.seq + sample.suffix
    const seqStart = sample.prefix.length
    const seqEnd = seqStart + sample.seq.length

    // Cutting strictly inside the sequence (seqStart + 1 .. seqEnd - 1) must
    // advance cleanly to seqEnd so no partial parameter/introducer leaks.
    for (let rawCut = seqStart + 1; rawCut < seqEnd; rawCut++) {
      for (const altScreen of [false, true]) {
        const res = findSafeHeadTrimCutIndex(full, rawCut, { altScreen })
        assert.equal(
          res.index,
          seqEnd,
          `${sample.name} (altScreen=${altScreen}) rawCut=${rawCut} must advance to ${seqEnd}, got ${res.index} ("${full.slice(res.index)}")`
        )
        assert.equal(res.cutKind, 'escape-boundary')
      }
    }

    // Cutting right at seqStart preserves the complete escape sequence intact.
    const exactStart = findSafeHeadTrimCutIndex(full, seqStart, { altScreen: false })
    assert.equal(exactStart.index, seqStart, `${sample.name} exact start should not skip a valid sequence`)
  }
})

test('THT-U-02 UTF-16 surrogate pair safety at high and low surrogate boundaries', () => {
  const text = '12345\uD83D\uDE0067890123'
  // Index 5 is high surrogate -> kept intact.
  const atHigh = findSafeHeadTrimCutIndex(text, 5, { altScreen: false })
  assert.equal(text.slice(atHigh.index), '\uD83D\uDE0067890123')

  // Index 6 is low surrogate -> stepped over to index 7.
  const atLow = findSafeHeadTrimCutIndex(text, 6, { altScreen: false })
  assert.equal(atLow.cutKind, 'surrogate-only')
  assert.equal(text.slice(atLow.index), '67890123')
})

test('THT-U-03 DEC Mode 2026 frame alignment skips orphan body and dangling ?2026l in both alt-screen and inline modes', () => {
  const frame1 = '\x1b[?2026h\x1b[1;1HFRAME_1_BODY_' + 'A'.repeat(120) + '\x1b[?2026l'
  const frame2 = '\x1b[?2026h\x1b[2;1HFRAME_2_BODY_' + 'B'.repeat(120) + '\x1b[?2026l'
  const text = frame1 + frame2
  const midFrame1 = 35

  for (const altScreen of [true, false]) {
    const cut = findSafeHeadTrimCutIndex(text, midFrame1, { altScreen })
    assert.equal(cut.cutKind, 'sync-frame')
    assert.equal(cut.index, frame1.length)
    assert.ok(text.slice(cut.index).startsWith('\x1b[?2026h\x1b[2;1HFRAME_2_BODY_'))
  }
})

test('THT-U-04 trimHiddenChunksSafely catches CSI split across chunk seam and injects non-duplicating reset prefix', () => {
  const chunks = [
    'AAAA'.repeat(20) + '\x1b[38;',
    '2;255;128;64mHELLO_AFTER_SPLIT_CSI' + 'X'.repeat(40)
  ]
  const totalBytes = chunks[0].length + chunks[1].length
  // Force raw cut to land right at the seam (`chunk[1]` offset 0: `2;255;128;64m...`).
  const maxBytes = chunks[1].length + HIDDEN_TRIM_SAFE_RESET_PREFIX.length

  const res = trimHiddenChunksSafely(chunks, totalBytes, maxBytes, { altScreen: false })
  const merged = res.chunks.join('')
  assert.equal(res.lossyDropped, true)
  assert.ok(res.totalBytes <= maxBytes, `retained ${res.totalBytes} must be <= ${maxBytes}`)
  assert.ok(merged.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX))
  assert.ok(!merged.includes('2;255;128;64m'), `split CSI tail leaked into output: ${merged}`)
  assert.ok(merged.includes('HELLO_AFTER_SPLIT_CSI'))

  // A second trim over an already-prefixed buffer must never stack duplicate prefixes.
  const res2 = trimHiddenChunksSafely(
    [...res.chunks, '\x1b[32mSECOND_TAIL_DATA'],
    res.totalBytes + 21,
    maxBytes,
    { altScreen: false }
  )
  const merged2 = res2.chunks.join('')
  assert.ok(merged2.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX))
  assert.equal(
    merged2.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX + HIDDEN_TRIM_SAFE_RESET_PREFIX),
    false,
    'reset prefix must never duplicate'
  )
})

test('THT-U-05 dropped ESC(B recovery restores G0 US-ASCII before retained body', () => {
  const chunks = [
    '\x1b(0qqqq\x1b(B',
    'Normal output '.repeat(12)
  ]
  const total = chunks[0].length + chunks[1].length
  const res = trimHiddenChunksSafely(chunks, total, 90, { altScreen: false })
  const merged = res.chunks.join('')
  assert.equal(res.lossyDropped, true)
  assert.ok(merged.includes('\x1b(B'), 'reset prefix must restore G0 charset to US-ASCII')
  assert.ok(merged.endsWith('Normal output '))
})

test('THT-U-06 compactAltScreenChunksAtFullClear compacts losslessly across chunk seams and preserves ?2026h wrapper', () => {
  const oldFrames = ['\x1b[?2026h\x1b[1;1HOLD_1\x1b[?2026l', '\x1b[?2026h\x1b[2;1HOLD_2\x1b[?2026l']
  // Split `\x1b[?2026h\x1b[2J\x1b[H` right across chunk boundary (`\x1b[2J` | `\x1b[H`).
  const splitA = 'STALE_PAD\x1b[?2026h\x1b[2J'
  const splitB = '\x1b[HFULL_REDRAW_BODY\x1b[?2026l'
  assert.equal(containsFullClearCandidate(splitA, splitB), true)

  const chunks = [...oldFrames, splitA, splitB]
  const totalBytes = chunks.reduce((sum, c) => sum + c.length, 0)
  const compacted = compactAltScreenChunksAtFullClear(chunks, totalBytes)

  assert.ok(compacted.compactedBytes > 0)
  const merged = compacted.chunks.join('')
  assert.equal(merged, `${HIDDEN_TRIM_SAFE_RESET_PREFIX}\x1b[?2026h\x1b[2J\x1b[HFULL_REDRAW_BODY\x1b[?2026l`)
  assert.ok(!merged.includes('OLD_1'))
  assert.ok(!merged.includes('OLD_2'))

  // Idempotent on second pass.
  const secondPass = compactAltScreenChunksAtFullClear(compacted.chunks, compacted.totalBytes)
  assert.equal(secondPass.compactedBytes, 0)

  // RIS (\x1bc) does not prepend extra reset prefix.
  const risChunks = ['STALE_DATA_BEFORE_RIS', '\x1bcFRESH_SCREEN']
  const risCompacted = compactAltScreenChunksAtFullClear(
    risChunks,
    risChunks[0].length + risChunks[1].length
  )
  assert.equal(risCompacted.chunks.join(''), '\x1bcFRESH_SCREEN')
})

test('THT-U-07 planGlobalHiddenBudgetTrims shrinks largest/oldest runaway buffers above 512 KB before touching quiet buffers', () => {
  const MB = 1024 * 1024
  const KB = 1024
  const entries = [
    { id: 'quiet-small', bytes: 300 * KB, altScreen: true, lastActivityAt: 100 },
    { id: 'runaway-old', bytes: 4 * MB, altScreen: true, lastActivityAt: 200 },
    { id: 'runaway-new', bytes: 4 * MB, altScreen: true, lastActivityAt: 500 },
    { id: 'mid-1', bytes: 4 * MB, altScreen: true, lastActivityAt: 300 },
    { id: 'mid-2', bytes: 4 * MB, altScreen: true, lastActivityAt: 400 },
    { id: 'mid-3', bytes: 4 * MB, altScreen: true, lastActivityAt: 600 }
  ]
  const plans = planGlobalHiddenBudgetTrims(entries, 16 * MB, 512 * KB)
  const planMap = new Map(plans.map((p) => [p.id, p.targetBytes]))

  assert.equal(planMap.has('quiet-small'), false, 'quiet 300 KB buffer must not be evicted first')
  assert.ok(planMap.has('runaway-old'), 'oldest 4 MB runaway buffer should be trimmed first')

  const remainingTotal = entries.reduce((sum, e) => sum + (planMap.get(e.id) ?? e.bytes), 0)
  assert.ok(remainingTotal <= 16 * MB, `aggregate ${remainingTotal} must be <= 16 MB`)

  // Many small terminals (> 32 x 512 KB) still strictly respect global ceiling.
  const manyEntries = Array.from({ length: 40 }, (_, i) => ({
    id: `t-${i}`,
    bytes: 512 * KB,
    altScreen: false,
    lastActivityAt: 1000 + i
  }))
  const manyPlans = planGlobalHiddenBudgetTrims(manyEntries, 16 * MB, 512 * KB)
  const manyMap = new Map(manyPlans.map((p) => [p.id, p.targetBytes]))
  const manyTotal = manyEntries.reduce((sum, e) => sum + (manyMap.get(e.id) ?? e.bytes), 0)
  assert.ok(manyTotal <= 16 * MB)
})

test('THT-U-08 plain non-escape normal-screen buffers keep exact tail without injecting escape prefixes', () => {
  const res = trimHiddenChunksSafely(['12345\uD83D\uDE0067890123'], 15, 10, { altScreen: false })
  assert.equal(res.chunks.join(''), '\uD83D\uDE0067890123')
  assert.equal(res.totalBytes, 10)
  assert.equal(res.lossyDropped, true)
})
