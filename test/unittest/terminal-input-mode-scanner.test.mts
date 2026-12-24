/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-input-mode-scanner.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TRACKED_INPUT_DEC_MODES,
  createInputModeScannerState,
  scanTerminalInputModes
} from '../../electron/shared/terminal-input-mode-scanner.ts'

test('TIMS-U-01: tracks multi-param DECSET/DECRST and emits 0 changes on steady re-assertion', () => {
  const scanner = createInputModeScannerState()

  // Initial enable (multi-param + separate sequences)
  const first = scanTerminalInputModes(scanner, '\x1b[?1002;1006h\x1b[?1004h\x1b[?2004h\x1b[?1h')
  assert.deepEqual(first.changes, [
    { mode: 1002, on: true },
    { mode: 1006, on: true },
    { mode: 1004, on: true },
    { mode: 2004, on: true },
    { mode: 1, on: true }
  ])
  assert.deepEqual(first.state.activeDecModes, [1, 1002, 1004, 1006, 2004])

  // Steady-state re-assertion (like agy's 2 s timer) MUST emit 0 changes
  const steady1 = scanTerminalInputModes(scanner, '\x1b[?1002h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?1h')
  assert.deepEqual(steady1.changes, [])
  const steady2 = scanTerminalInputModes(scanner, '\x1b[?1002;1006h')
  assert.deepEqual(steady2.changes, [])

  // Disable one mode
  const off = scanTerminalInputModes(scanner, '\x1b[?1002l')
  assert.deepEqual(off.changes, [{ mode: 1002, on: false }])
  assert.equal(off.state.decModes['1002'], false)
  assert.equal(off.state.decModes['1006'], true)
})

test('TIMS-U-02: handles sequences split arbitrarily across PTY chunks', () => {
  const scanner = createInputModeScannerState()
  const payload = 'prefix\x1b[?1000;1006;9001hbody\x1b[?1000l'
  const allChanges = []
  for (let i = 0; i < payload.length; i++) {
    const res = scanTerminalInputModes(scanner, payload[i])
    allChanges.push(...res.changes)
  }
  assert.deepEqual(allChanges, [
    { mode: 1000, on: true },
    { mode: 1006, on: true },
    { mode: 9001, on: true },
    { mode: 1000, on: false }
  ])
})

test('TIMS-U-03: ignores Mode 2026 (synchronized output) and non-whitelisted private modes', () => {
  assert.equal(TRACKED_INPUT_DEC_MODES.includes(2026), false)
  const scanner = createInputModeScannerState()
  const res = scanTerminalInputModes(
    scanner,
    '\x1b[?2026h\x1b[?25l\x1b[?1049hredraw\x1b[?2026l\x1b[?25h\x1b[?1049l'
  )
  assert.deepEqual(res.changes, [])
  assert.equal('2026' in res.state.decModes, false)
})

test('TIMS-U-04: ignores fake CSI text inside OSC title strings', () => {
  const scanner = createInputModeScannerState()
  const res = scanTerminalInputModes(scanner, '\x1b]0;title [?1002h [?1006h\x07plain')
  assert.deepEqual(res.changes, [])
  assert.deepEqual(res.state.activeDecModes, [])
})

test('TIMS-U-05: tracks modifyOtherKeys (CSI > 4 ; n m) and Kitty keyboard push/pop/set', () => {
  const scanner = createInputModeScannerState()

  const mokOn = scanTerminalInputModes(scanner, '\x1b[>4;2m')
  assert.deepEqual(mokOn.changes, [{ mode: 'modifyOtherKeys', on: true, value: 2 }])
  assert.equal(mokOn.state.modifyOtherKeys, 2)

  // Steady re-assert emits 0 changes
  assert.deepEqual(scanTerminalInputModes(scanner, '\x1b[>4;2m').changes, [])

  // Reset via CSI > 4 m
  const mokOff = scanTerminalInputModes(scanner, '\x1b[>4m')
  assert.deepEqual(mokOff.changes, [{ mode: 'modifyOtherKeys', on: false, value: 0 }])
  assert.equal(mokOff.state.modifyOtherKeys, 0)

  // Kitty push 1, push 5, pop 1, pop 1
  const kPush1 = scanTerminalInputModes(scanner, '\x1b[>1u')
  assert.deepEqual(kPush1.changes, [{ mode: 'kittyKeyboard', on: true, value: 1 }])
  assert.equal(kPush1.state.kittyDepth, 1)
  assert.equal(kPush1.state.kittyFlags, 1)

  const kPush5 = scanTerminalInputModes(scanner, '\x1b[>5u')
  assert.deepEqual(kPush5.changes, [{ mode: 'kittyKeyboard', on: true, value: 5 }])
  assert.equal(kPush5.state.kittyDepth, 2)

  const kPop1 = scanTerminalInputModes(scanner, '\x1b[<1u')
  assert.deepEqual(kPop1.changes, [{ mode: 'kittyKeyboard', on: true, value: 1 }])
  assert.equal(kPop1.state.kittyDepth, 1)

  const kPop2 = scanTerminalInputModes(scanner, '\x1b[<u')
  assert.deepEqual(kPop2.changes, [{ mode: 'kittyKeyboard', on: false, value: 0 }])
  assert.equal(kPop2.state.kittyDepth, 0)
})

test('TIMS-U-06: RIS and DECSTR reset active input modes and report changes', () => {
  const scanner = createInputModeScannerState()
  scanTerminalInputModes(scanner, '\x1b[?1002h\x1b[?1006h\x1b[>4;1m\x1b[>3u')

  const afterRis = scanTerminalInputModes(scanner, '\x1bc')
  assert.deepEqual(afterRis.changes, [
    { mode: 1002, on: false },
    { mode: 1006, on: false },
    { mode: 'modifyOtherKeys', on: false, value: 0 },
    { mode: 'kittyKeyboard', on: false, value: 0 }
  ])
  assert.deepEqual(afterRis.state.activeDecModes, [])

  // DECSTR also resets
  scanTerminalInputModes(scanner, '\x1b[?1004h')
  const afterDecstr = scanTerminalInputModes(scanner, '\x1b[!p')
  assert.deepEqual(afterDecstr.changes, [{ mode: 1004, on: false }])
})
