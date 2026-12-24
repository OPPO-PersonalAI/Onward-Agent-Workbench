/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/root-cause-diag.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTIVE_TUI_PROBE_INTERVAL_MS,
  PERIODIC_PROBE_INTERVAL_MS,
  evaluateConsoleProbeEmission,
  hasActiveVtInputTui,
  isRootCauseDiagEnabled,
  resolvePeriodicProbeSchedule,
  resolveRootCauseDiag,
  shouldEmitConsoleModeLost
} from '../../electron/shared/root-cause-diag.ts'
import {
  RCD_TOTAL_BYTE_LIMIT,
  TOTAL_BYTE_LIMIT,
  resolveTraceTotalByteLimit
} from '../../electron/main/trace-store.ts'
import {
  DIAG_WRITE_PREVIEW_MAX_BYTES,
  classifyFocusWrite,
  classifyWheelWrite,
  formatDiagWritePreview,
  shouldCaptureDiagWritePreview
} from '../../electron/shared/terminal-diag-write-preview.ts'

test('RCD-U-01: resolver tolerates undefined build-time global and defaults to off', () => {
  assert.deepEqual(resolveRootCauseDiag({ env: {} }), { enabled: false, source: 'off' })
  assert.equal(isRootCauseDiagEnabled({ env: {} }), false)
})

test('RCD-U-02: resolver distinguishes build, env, and off sources with build precedence', () => {
  assert.deepEqual(
    resolveRootCauseDiag({ buildFlag: true, env: {} }),
    { enabled: true, source: 'build' }
  )
  assert.deepEqual(
    resolveRootCauseDiag({ buildFlag: true, env: { ONWARD_ROOT_CAUSE_DIAG: '1' } }),
    { enabled: true, source: 'build' }
  )
  assert.deepEqual(
    resolveRootCauseDiag({ buildFlag: false, env: { ONWARD_ROOT_CAUSE_DIAG: '1' } }),
    { enabled: true, source: 'env' }
  )
  assert.deepEqual(
    resolveRootCauseDiag({ buildFlag: false, env: { ONWARD_ROOT_CAUSE_DIAG: '0' } }),
    { enabled: false, source: 'off' }
  )
  assert.deepEqual(
    resolveRootCauseDiag({ buildFlag: false, env: { ONWARD_ROOT_CAUSE_DIAG: 'true' } }),
    { enabled: false, source: 'off' }
  )
})

test('RCD-U-03: trace total byte limit is 64 MB on normal builds and 512 MB on RCD builds', () => {
  assert.equal(TOTAL_BYTE_LIMIT, 64 * 1024 * 1024)
  assert.equal(RCD_TOTAL_BYTE_LIMIT, 512 * 1024 * 1024)
  assert.equal(resolveTraceTotalByteLimit(false), 64 * 1024 * 1024)
  assert.equal(resolveTraceTotalByteLimit(true), 512 * 1024 * 1024)
})

test('RCD-U-04: write preview filter allows SGR/X10 mouse, focus, and CSI/SS3 cursor/function keys', () => {
  const allowed = [
    '\x1b[<64;50;20M',
    '\x1b[<65;102;15M',
    '\x1b[<35;10;10M',
    '\x1b[<0;1;1m',
    '\x1b[M\x60\x21\x21',
    '\x1b[M\x61\x80\x80',
    '\x1b[I',
    '\x1b[O',
    '\x1b[A',
    '\x1b[B',
    '\x1b[1;5A',
    '\x1bOA',
    '\x1b[H',
    '\x1b[F',
    '\x1b[Z',
    '\x1b[5~',
    '\x1b[6~',
    '\x1b[5;5~',
    '\x1bOP',
    '\x1b[15~',
    '\x1b[15;2~',
    '\x1b[<64;50;20M\x1b[<64;50;20M'
  ]
  for (const sample of allowed) {
    assert.equal(
      shouldCaptureDiagWritePreview(sample),
      true,
      `expected preview filter to allow ${JSON.stringify(sample)}`
    )
  }
})

test('RCD-U-05: write preview filter NEVER captures plain text, Enter, pastes, or >64 B payloads', () => {
  const rejected = [
    '',
    'a',
    'hello world',
    'ls -la\r',
    '\r',
    '\n',
    'my secret password',
    '\x1b',
    '\x1bhello',
    '\x1b[Ahello',
    '\x1b[200~',
    '\x1b[201~',
    '\x1b[200;1~',
    '\x1b[201;1~',
    '\x1b[200~secret paste\x1b[201~',
    '\x1b[27;2;65~', // modifyOtherKeys Shift+A must not leak character codepoints
    '\x1b[27;5;97~', // modifyOtherKeys Ctrl+a
    '\x1b[27;2;13~', // modifyOtherKeys Shift+Enter
    '\x1b[97u', // Kitty CSI u printable key must not leak typed text
    '\x1b[<64;50;20M'.repeat(6) // 78 bytes > 64 B cap
  ]
  for (const sample of rejected) {
    assert.equal(
      shouldCaptureDiagWritePreview(sample),
      false,
      `expected preview filter to reject ${JSON.stringify(sample)}`
    )
  }
})

test('RCD-U-06: formatDiagWritePreview produces printable ASCII <= 64 chars with ESC and hex escapes', () => {
  assert.equal(formatDiagWritePreview('\x1b[<64;50;20M'), 'ESC[<64;50;20M')
  assert.equal(formatDiagWritePreview('\x1b[M\x60\x80\xff'), 'ESC[M`\\x80\\xff')
  const longEsc = '\x1b[<64;100;200M'.repeat(6)
  const formatted = formatDiagWritePreview(longEsc)
  assert.ok(formatted.length <= DIAG_WRITE_PREVIEW_MAX_BYTES)
  assert.ok(/^[\x20-\x7e]*$/.test(formatted))
})

test('RCD-U-07: classifyWheelWrite and classifyFocusWrite detect SGR/X10 wheels and focus reports', () => {
  assert.deepEqual(classifyWheelWrite('\x1b[<64;50;20M'), { isWheel: true, count: 1, upCount: 1, downCount: 0 })
  assert.deepEqual(classifyWheelWrite('\x1b[<65;50;20M'), { isWheel: true, count: 1, upCount: 0, downCount: 1 })
  // Shift+Ctrl modified wheel up (64 + 4 + 16 = 84)
  assert.deepEqual(classifyWheelWrite('\x1b[<84;50;20M'), { isWheel: true, count: 1, upCount: 1, downCount: 0 })
  // SGR release 'm' and regular click/motion are not wheel
  assert.equal(classifyWheelWrite('\x1b[<64;50;20m').isWheel, false)
  assert.equal(classifyWheelWrite('\x1b[<0;50;20M').isWheel, false)
  assert.equal(classifyWheelWrite('\x1b[<35;50;20M').isWheel, false)
  // X10 wheel up (0x60) & down (0x61), vs regular click (0x20)
  assert.deepEqual(classifyWheelWrite('\x1b[M\x60\x25\x25'), { isWheel: true, count: 1, upCount: 1, downCount: 0 })
  assert.deepEqual(classifyWheelWrite('\x1b[M\x61\x25\x25'), { isWheel: true, count: 1, upCount: 0, downCount: 1 })
  assert.equal(classifyWheelWrite('\x1b[M\x20\x25\x25').isWheel, false)

  assert.equal(classifyFocusWrite('\x1b[I'), 'in')
  assert.equal(classifyFocusWrite('\x1b[O'), 'out')
  assert.equal(classifyFocusWrite('\x1b[O\x1b[I'), 'in')
  assert.equal(classifyFocusWrite('plain'), null)
})

test('RCD-U-08: active-TUI probe scheduler selects 15 s when any live terminal has mouse/Kitty/altScreen and 5 min for bare shells', () => {
  assert.equal(ACTIVE_TUI_PROBE_INTERVAL_MS, 15_000)
  assert.equal(PERIODIC_PROBE_INTERVAL_MS, 300_000)

  // Bare shell / non-TUI modes (DECCKM 1, Focus 1004, Bracketed paste 2004) -> 5 min
  const bareShell = { activeDecModes: [1, 1004, 2004], kittyFlags: 0, altScreen: false }
  assert.equal(hasActiveVtInputTui(bareShell), false)
  assert.deepEqual(resolvePeriodicProbeSchedule([]), {
    intervalMs: 300_000,
    trigger: 'periodic-5m',
    activeTui: false
  })
  assert.deepEqual(resolvePeriodicProbeSchedule([bareShell]), {
    intervalMs: 300_000,
    trigger: 'periodic-5m',
    activeTui: false
  })

  // Mouse DECSET modes 1000 / 1002 / 1003 / 1006 -> 15 s
  for (const mode of [1000, 1002, 1003, 1006]) {
    const activity = { activeDecModes: [mode], kittyFlags: 0, altScreen: false }
    assert.equal(hasActiveVtInputTui(activity), true, `DECSET ?${mode}h must count as active TUI`)
    assert.deepEqual(resolvePeriodicProbeSchedule([bareShell, activity]), {
      intervalMs: 15_000,
      trigger: 'periodic-15s',
      activeTui: true
    })
  }

  // Kitty keyboard flags > 0 -> 15 s
  assert.deepEqual(
    resolvePeriodicProbeSchedule([{ activeDecModes: [], kittyFlags: 1, altScreen: false }]),
    { intervalMs: 15_000, trigger: 'periodic-15s', activeTui: true }
  )

  // Alt-screen active -> 15 s
  assert.deepEqual(
    resolvePeriodicProbeSchedule([{ activeDecModes: [], kittyFlags: 0, altScreen: true }]),
    { intervalMs: 15_000, trigger: 'periodic-15s', activeTui: true }
  )
})

test('RCD-U-09: periodic-15s diff-suppression suppresses unchanged samples, emits on change or >= 5 min heartbeat, and never suppresses explicit triggers', () => {
  const baseSample = {
    conin: 0x0288,
    conout: 0x000f,
    vtInput0200: true,
    mouseInput0010: false,
    attached: [
      { pid: 100, name: 'powershell' },
      { pid: 200, name: 'agy' }
    ]
  }

  // First periodic-15s sample always emits
  const d1 = evaluateConsoleProbeEmission(null, { ...baseSample, trigger: 'periodic-15s', ts: 10_000 })
  assert.equal(d1.shouldEmitConsoleMode, true)
  assert.equal(d1.emitReason, 'first-sample')
  assert.equal(d1.vtInputLost, false)

  // Unchanged 15 s later (even with reordered / different-cased attached list) -> suppressed
  const d2 = evaluateConsoleProbeEmission(d1.nextState, {
    ...baseSample,
    attached: [
      { pid: 200, name: 'AGY' },
      { pid: 100, name: 'PowerShell' }
    ],
    trigger: 'periodic-15s',
    ts: 25_000
  })
  assert.equal(d2.shouldEmitConsoleMode, false)
  assert.equal(d2.emitReason, 'suppressed-unchanged')
  assert.equal(d2.nextState.lastEmittedAtMs, 10_000)

  // Unchanged at 4m 59s -> still suppressed
  const d3 = evaluateConsoleProbeEmission(d2.nextState, {
    ...baseSample,
    trigger: 'periodic-15s',
    ts: 10_000 + 299_000
  })
  assert.equal(d3.shouldEmitConsoleMode, false)

  // Unchanged at >= 5m since last emit -> heartbeat emits and resets timer
  const d4 = evaluateConsoleProbeEmission(d3.nextState, {
    ...baseSample,
    trigger: 'periodic-15s',
    ts: 10_000 + 300_000
  })
  assert.equal(d4.shouldEmitConsoleMode, true)
  assert.equal(d4.emitReason, 'heartbeat-5m')
  assert.equal(d4.nextState.lastEmittedAtMs, 310_000)

  // Attached process-name set changes (child spawned) -> emits immediately
  const d5 = evaluateConsoleProbeEmission(d4.nextState, {
    ...baseSample,
    attached: [...baseSample.attached, { pid: 300, name: 'python' }],
    trigger: 'periodic-15s',
    ts: 325_000
  })
  assert.equal(d5.shouldEmitConsoleMode, true)
  assert.equal(d5.emitReason, 'changed')

  // conout change -> emits immediately
  const d6 = evaluateConsoleProbeEmission(d5.nextState, {
    ...baseSample,
    attached: [...baseSample.attached, { pid: 300, name: 'python' }],
    conout: 0x0007,
    trigger: 'periodic-15s',
    ts: 340_000
  })
  assert.equal(d6.shouldEmitConsoleMode, true)
  assert.equal(d6.emitReason, 'changed')

  // Explicit triggers ALWAYS emit even when completely unchanged within 15 s
  for (const trigger of [
    'terminal-spawn-10s',
    'lock-screen',
    'unlock-screen+2s',
    'unlock-screen+10s',
    'resume+2s',
    'display-metrics-changed',
    'wheel-unanswered',
    'periodic-5m'
  ]) {
    const exp = evaluateConsoleProbeEmission(d6.nextState, {
      ...baseSample,
      attached: [...baseSample.attached, { pid: 300, name: 'python' }],
      conout: 0x0007,
      trigger,
      ts: 341_000
    })
    assert.equal(exp.shouldEmitConsoleMode, true, `explicit trigger ${trigger} must emit`)
    assert.equal(exp.emitReason, 'explicit-trigger')
  }
})

test('RCD-U-10: vtInput0200 true -> false transition emits console-mode-lost with prevConin and survives intermediate timeout nulls', () => {
  const attachedHealthy = [{ pid: 100, name: 'powershell' }, { pid: 200, name: 'agy' }]
  const attachedOffender = [
    { pid: 100, name: 'powershell', cmd: 'powershell.exe -NoLogo' },
    { pid: 200, name: 'agy', cmd: 'agy.exe' },
    { pid: 300, name: 'python', cmd: 'python.exe reset_console.py' }
  ]

  // Healthy baseline
  const s1 = evaluateConsoleProbeEmission(null, {
    conin: 0x0288,
    conout: 0x000f,
    vtInput0200: true,
    mouseInput0010: false,
    attached: attachedHealthy,
    trigger: 'terminal-spawn-10s',
    ts: 10_000
  })
  assert.equal(s1.vtInputLost, false)

  // Intermediate probe timeout (nulls) must NOT erase lastKnownVtInput0200 / lastKnownConin
  const s2 = evaluateConsoleProbeEmission(s1.nextState, {
    conin: null,
    conout: null,
    vtInput0200: null,
    mouseInput0010: null,
    attached: [],
    trigger: 'periodic-15s',
    ts: 25_000
  })
  assert.equal(s2.vtInputLost, false)
  assert.equal(s2.nextState.lastKnownVtInput0200, true)
  assert.equal(s2.nextState.lastKnownConin, 0x0288)

  // Next poll catches CONIN$ = 0x0000 (vtInput0200: false) -> triggers console-mode-lost!
  const s3 = evaluateConsoleProbeEmission(s2.nextState, {
    conin: 0x0000,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: false,
    attached: attachedOffender,
    trigger: 'periodic-15s',
    ts: 40_000
  })
  assert.equal(s3.shouldEmitConsoleMode, true)
  assert.equal(s3.vtInputLost, true)
  assert.equal(s3.prevConin, 0x0288)

  // Subsequent steady 0x0000 polls do NOT re-fire console-mode-lost
  const s4 = evaluateConsoleProbeEmission(s3.nextState, {
    conin: 0x0000,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: false,
    attached: attachedOffender,
    trigger: 'periodic-15s',
    ts: 55_000
  })
  assert.equal(s4.vtInputLost, false)
  assert.equal(s4.shouldEmitConsoleMode, false)

  // Recovery to true then a second drop -> re-fires console-mode-lost with new prevConin
  const s5 = evaluateConsoleProbeEmission(s4.nextState, {
    conin: 0x0208,
    conout: 0x000f,
    vtInput0200: true,
    mouseInput0010: false,
    attached: attachedHealthy,
    trigger: 'periodic-15s',
    ts: 70_000
  })
  assert.equal(s5.vtInputLost, false)
  assert.equal(s5.shouldEmitConsoleMode, true)

  const s6 = evaluateConsoleProbeEmission(s5.nextState, {
    conin: 0x0018,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: true,
    attached: attachedOffender,
    trigger: 'periodic-15s',
    ts: 85_000
  })
  assert.equal(s6.vtInputLost, true)
  assert.equal(s6.prevConin, 0x0208)
  assert.equal(s6.shouldEmitConsoleMode, true)
})

test('RCD-U-11: shouldEmitConsoleModeLost suppresses clean TUI exits (648 -> 484 with altScreen=false and empty modes) while emitting real active-TUI drops', () => {
  // Clean agy exit: 648 (0x0288) -> 484 (0x01E4), altScreen=false, activeDecModes=[], kittyFlags=0
  const cleanExitEval = evaluateConsoleProbeEmission(
    {
      conin: 0x0288,
      conout: 0x000f,
      vtInput0200: true,
      mouseInput0010: false,
      attachedProcessNamesKey: 'agy|powershell',
      lastEmittedAtMs: 10_000,
      lastKnownConin: 0x0288,
      lastKnownVtInput0200: true
    },
    {
      conin: 0x01e4,
      conout: 0x0007,
      vtInput0200: false,
      mouseInput0010: false,
      attached: [{ pid: 100, name: 'powershell' }],
      trigger: 'periodic-15s',
      ts: 25_000
    }
  )
  assert.equal(cleanExitEval.vtInputLost, true)
  assert.equal(cleanExitEval.shouldEmitConsoleMode, true, 'console-mode sample still emits on mode change')
  assert.equal(
    shouldEmitConsoleModeLost(cleanExitEval.vtInputLost, {
      altScreen: false,
      activeDecModes: [],
      kittyFlags: 0
    }),
    false,
    'clean TUI exit with altScreen=false and empty modes must NOT emit console-mode-lost'
  )

  // Real loss during active TUI (altScreen=true OR activeDecModes non-empty OR kittyFlags > 0) -> MUST emit
  assert.equal(
    shouldEmitConsoleModeLost(true, { altScreen: true, activeDecModes: [], kittyFlags: 0 }),
    true
  )
  assert.equal(
    shouldEmitConsoleModeLost(true, { altScreen: false, activeDecModes: [1002, 1006], kittyFlags: 0 }),
    true
  )
  assert.equal(
    shouldEmitConsoleModeLost(true, { altScreen: false, activeDecModes: [], kittyFlags: 5 }),
    true
  )
  assert.equal(
    shouldEmitConsoleModeLost(true, {
      altScreen: true,
      activeDecModes: [1002, 1003, 1004, 1006, 2004, 9001],
      kittyFlags: 5
    }),
    true
  )

  // No vtInput transition -> never emits even when TUI is active
  assert.equal(
    shouldEmitConsoleModeLost(false, { altScreen: true, activeDecModes: [1002, 1006], kittyFlags: 5 }),
    false
  )
})
