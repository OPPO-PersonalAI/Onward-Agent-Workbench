/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/windows-conin-self-heal.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WINDOWS_CONIN_BLOCKING_CHILD_PATTERNS,
  WINDOWS_CONIN_DEFAULT_TARGET_MODE,
  WINDOWS_CONIN_HEAL_COOLDOWN_MS,
  WINDOWS_CONIN_HEAL_DEC_MOUSE_MODES,
  WINDOWS_CONIN_HEAL_MIN_WHEEL_COUNT,
  WindowsConinSelfHealController,
  canAttemptWindowsConinPreProbe,
  decideWindowsConinSelfHeal,
  findBlockingInteractiveChildren,
  hasActiveDecMouseTracking,
  isBlockingInteractiveChildProcess,
  normalizeConsoleProcessBaseName,
  resolveWindowsConinHealTarget,
  type WindowsConinSelfHealDecisionInput,
  type WindowsConinSelfHealTracePayload
} from '../../electron/main/windows-conin-self-heal.ts'
import type { RootCauseDiagConsoleProbeRecord } from '../../electron/shared/root-cause-diag.ts'
import type { WindowsConsoleInputRestoreResult } from '../../electron/main/windows-console-mode-probe.ts'

function createFakeClock(initialMs = 100_000) {
  let nowMs = initialMs
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()

  return {
    now: () => nowMs,
    activeTimerCount: () => timers.size,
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

function makeHealthyHealInput(
  overrides: Partial<WindowsConinSelfHealDecisionInput> = {}
): WindowsConinSelfHealDecisionInput {
  return {
    platform: 'win32',
    altScreen: true,
    activeDecModes: [1002, 1003, 1004, 1006, 2004, 9001],
    wheelCount: 3,
    inFlight: false,
    nowMs: 200_000,
    lastHealAttemptAtMs: null,
    conin: 0x0000,
    vtInput0200: false,
    mouseInput0010: false,
    attached: [
      { name: 'python' },
      { name: 'powershell' },
      { name: 'agy' },
      { name: 'powershell' }
    ],
    lastHealthyTuiConin: null,
    ...overrides
  }
}

test('WCSH-U-01: Guard 1 enforces win32 + altScreen + DEC mouse tracking (1000|1002|1003|1006)', () => {
  assert.deepEqual(WINDOWS_CONIN_HEAL_DEC_MOUSE_MODES, [1000, 1002, 1003, 1006])
  assert.equal(hasActiveDecMouseTracking([]), false)
  assert.equal(hasActiveDecMouseTracking([1, 1004, 2004, 9001]), false)

  // Non-win32 platforms always skipped
  for (const platform of ['darwin', 'linux'] as const) {
    const d = decideWindowsConinSelfHeal(makeHealthyHealInput({ platform }))
    assert.equal(d.shouldHeal, false)
    assert.equal(d.reason, 'non-win32')
    assert.equal(d.targetConin, null)
  }

  // Non-altScreen skipped even with mouse tracking active
  const notAlt = decideWindowsConinSelfHeal(makeHealthyHealInput({ altScreen: false }))
  assert.equal(notAlt.shouldHeal, false)
  assert.equal(notAlt.reason, 'not-alt-screen')

  // AltScreen without any DEC mouse tracking mode skipped
  const noMouse = decideWindowsConinSelfHeal(makeHealthyHealInput({ activeDecModes: [1, 1004, 2004, 9001] }))
  assert.equal(noMouse.shouldHeal, false)
  assert.equal(noMouse.reason, 'no-mouse-tracking')

  // Each DEC mouse tracking mode (1000, 1002, 1003, 1006) satisfies Guard 1
  for (const mode of [1000, 1002, 1003, 1006]) {
    assert.equal(hasActiveDecMouseTracking([mode]), true)
    const d = decideWindowsConinSelfHeal(makeHealthyHealInput({ activeDecModes: [mode] }))
    assert.equal(d.shouldHeal, true, `expected mode ${mode} to allow heal`)
    assert.equal(d.reason, 'heal')
    assert.equal(d.targetConin, 0x0288)
  }
})

test('WCSH-U-02: Guard 2 enforces wheelCount >= 3, single-flight, and 15 s cooldown', () => {
  assert.equal(WINDOWS_CONIN_HEAL_MIN_WHEEL_COUNT, 3)
  assert.equal(WINDOWS_CONIN_HEAL_COOLDOWN_MS, 15_000)

  // Insufficient wheel count
  for (const wheelCount of [0, 1, 2, -1, Number.NaN]) {
    const d = decideWindowsConinSelfHeal(makeHealthyHealInput({ wheelCount }))
    assert.equal(d.shouldHeal, false)
    assert.equal(d.reason, 'insufficient-wheel-burst')
  }

  // Single-flight guard
  const inFlight = decideWindowsConinSelfHeal(makeHealthyHealInput({ inFlight: true }))
  assert.equal(inFlight.shouldHeal, false)
  assert.equal(inFlight.reason, 'in-flight')

  // Cooldown guard (< 15 s blocked, >= 15 s allowed)
  const inCooldown = decideWindowsConinSelfHeal(
    makeHealthyHealInput({ nowMs: 214_999, lastHealAttemptAtMs: 200_000 })
  )
  assert.equal(inCooldown.shouldHeal, false)
  assert.equal(inCooldown.reason, 'cooldown')

  const pastCooldown = decideWindowsConinSelfHeal(
    makeHealthyHealInput({ nowMs: 215_000, lastHealAttemptAtMs: 200_000 })
  )
  assert.equal(pastCooldown.shouldHeal, true)
  assert.equal(pastCooldown.reason, 'heal')

  // Pre-probe gate matches Guard 1 + Guard 2 before spawning any probe
  assert.deepEqual(
    canAttemptWindowsConinPreProbe({
      platform: 'win32',
      altScreen: true,
      activeDecModes: [1006],
      wheelCount: 3,
      inFlight: false,
      nowMs: 215_000,
      lastHealAttemptAtMs: 200_000
    }),
    { allow: true, reason: 'heal' }
  )
})

test('WCSH-U-03: Guard 3 NEVER touches non-zero CONIN$ (interactive ssh 0x03E8, healthy 0x0288, shell 0x01E4, null)', () => {
  const unavail = decideWindowsConinSelfHeal(
    makeHealthyHealInput({ conin: null, vtInput0200: null, mouseInput0010: null })
  )
  assert.equal(unavail.shouldHeal, false)
  assert.equal(unavail.reason, 'probe-unavailable')

  // Interactive ssh (0x03E8), healthy agy (0x0288), bare PS (0x01E4), mouse-set (0x0018)
  for (const sample of [
    { conin: 0x03e8, vtInput0200: true, mouseInput0010: false },
    { conin: 0x0288, vtInput0200: true, mouseInput0010: false },
    { conin: 0x01e4, vtInput0200: false, mouseInput0010: false },
    { conin: 0x0018, vtInput0200: false, mouseInput0010: true }
  ]) {
    const d = decideWindowsConinSelfHeal(makeHealthyHealInput(sample))
    assert.equal(d.shouldHeal, false, `conin 0x${sample.conin.toString(16)} must never be healed`)
    assert.equal(d.reason, 'conin-not-zero')
    assert.equal(d.targetConin, null)
  }

  // Defense-in-depth against inconsistent flag inputs when conin === 0
  const inconsistentVt = decideWindowsConinSelfHeal(
    makeHealthyHealInput({ conin: 0, vtInput0200: true, mouseInput0010: false })
  )
  assert.equal(inconsistentVt.shouldHeal, false)
  assert.equal(inconsistentVt.reason, 'vt-input-active')

  const inconsistentMouse = decideWindowsConinSelfHeal(
    makeHealthyHealInput({ conin: 0, vtInput0200: false, mouseInput0010: true })
  )
  assert.equal(inconsistentMouse.shouldHeal, false)
  assert.equal(inconsistentMouse.reason, 'mouse-input-active')
})

test('WCSH-U-04: Guard 3 blocks active interactive auth/prompt tools and allows benign background children (python/powershell/agy)', () => {
  assert.equal(normalizeConsoleProcessBaseName('C:\\Windows\\System32\\OpenSSH\\SSH.EXE'), 'ssh')
  assert.equal(normalizeConsoleProcessBaseName('  pinentry-win.exe '), 'pinentry-win')
  assert.equal(normalizeConsoleProcessBaseName(null), '')

  const blockingSamples = [
    'ssh',
    'ssh.exe',
    'SSH.EXE',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    'sftp.exe',
    'scp.exe',
    'plink.exe',
    'gpg.exe',
    'gpg2.exe',
    'pinentry.exe',
    'pinentry-win.exe',
    'pinentry-qt',
    'openssl.exe',
    'sudo.exe',
    'runas.exe',
    'net.exe',
    'net1.exe',
    'git-credential-manager.exe',
    'git-credential-wincred'
  ]
  for (const procName of blockingSamples) {
    assert.equal(
      isBlockingInteractiveChildProcess(procName),
      true,
      `expected ${procName} to block CONIN$ heal`
    )
    const d = decideWindowsConinSelfHeal(
      makeHealthyHealInput({
        attached: [{ name: 'powershell' }, { name: 'agy' }, { name: procName }]
      })
    )
    assert.equal(d.shouldHeal, false, `expected heal to defer while ${procName} is attached`)
    assert.equal(d.reason, 'blocking-child-attached')
    assert.ok(d.blockingChildren.length === 1)
  }

  // Benign long-running background children (exact live scenario: python daemons + powershell + agy)
  const benignSamples = [
    'python',
    'python.exe',
    'powershell',
    'powershell.exe',
    'pwsh',
    'pwsh.exe',
    'agy',
    'agy.exe',
    'node',
    'node.exe',
    'cmd',
    'cmd.exe',
    'dotnet',
    'dotnet.exe',
    'OpenConsole'
  ]
  for (const procName of benignSamples) {
    assert.equal(
      isBlockingInteractiveChildProcess(procName),
      false,
      `benign child ${procName} must not block CONIN$ heal`
    )
  }

  assert.deepEqual(
    findBlockingInteractiveChildren([
      { name: 'python' },
      { name: 'python' },
      { name: 'powershell' },
      { name: 'agy' },
      { name: 'powershell' }
    ]),
    []
  )

  const healed = decideWindowsConinSelfHeal(
    makeHealthyHealInput({
      attached: [
        { name: 'python' },
        { name: 'python' },
        { name: 'powershell' },
        { name: 'agy' },
        { name: 'powershell' }
      ],
      lastHealthyTuiConin: null
    })
  )
  assert.equal(healed.shouldHeal, true)
  assert.equal(healed.reason, 'heal')
  assert.equal(healed.targetConin, 0x0288)
  assert.deepEqual(healed.blockingChildren, [])
})

test('WCSH-U-05: resolveWindowsConinHealTarget prefers valid lastHealthyTuiConin (with 0x0200) and falls back to 0x0288', () => {
  assert.equal(WINDOWS_CONIN_DEFAULT_TARGET_MODE, 0x0288)
  assert.equal(resolveWindowsConinHealTarget(0x0288), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(0x0208), 0x0208)
  assert.equal(resolveWindowsConinHealTarget(0x0298), 0x0298)

  // Missing or lacking 0x0200 bit -> falls back to 0x0288
  assert.equal(resolveWindowsConinHealTarget(null), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(undefined), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(0x0000), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(0x01e4), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(-1), 0x0288)
  assert.equal(resolveWindowsConinHealTarget(0x10000), 0x0288)
})

test('WCSH-U-06: WindowsConinSelfHealController is event-driven (zero polling), no-op on non-win32, enforces single-flight and cooldown, and heals 0x0000 -> 0x0288', async () => {
  // Non-win32: complete no-op with zero timers
  const macClock = createFakeClock()
  let macProbeCalls = 0
  let macRestoreCalls = 0
  const macController = new WindowsConinSelfHealController({
    platform: 'darwin',
    now: macClock.now,
    setTimer: macClock.setTimer,
    clearTimer: macClock.clearTimer,
    resolvePtyPid: () => 1234,
    probeTarget: async () => { macProbeCalls += 1; return null },
    restoreInputMode: async (_pid, targetConin) => {
      macRestoreCalls += 1
      return { ok: true, healed: true, prevConin: 0, nextConin: targetConin, targetConin, reason: 'healed', attached: [] }
    }
  })
  assert.equal(macController.isEnabled(), false)
  macController.onTerminalCreate('t1')
  macController.onTerminalOutput('t1', '\x1b[?1002h\x1b[?1006h', true)
  macController.onTerminalWrite('t1', '\x1b[<64;50;20M\x1b[<64;50;20M\x1b[<64;50;20M')
  assert.equal(macClock.activeTimerCount(), 0)
  macClock.advance(5000)
  assert.equal(macProbeCalls, 0)
  assert.equal(macRestoreCalls, 0)
  macController.dispose()

  // Win32: event-driven full lifecycle
  const clock = createFakeClock(100_000)
  let nextProbe: RootCauseDiagConsoleProbeRecord | null = null
  const probeCalls: Array<{ terminalId: string; ptyPid: number; trigger: string }> = []
  const restoreCalls: Array<{ pid: number; targetConin: number; blockingCount: number }> = []
  const traces: WindowsConinSelfHealTracePayload[] = []
  let resolveSlowProbe: ((rec: RootCauseDiagConsoleProbeRecord | null) => void) | null = null

  const controller = new WindowsConinSelfHealController({
    platform: 'win32',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    resolvePtyPid: (tid) => (tid === 't1' ? 17276 : tid === 't2' ? 28888 : null),
    probeTarget: async (target, trigger) => {
      probeCalls.push({ ...target, trigger })
      if (resolveSlowProbe) {
        return new Promise((resolve) => {
          const prev = resolveSlowProbe
          resolveSlowProbe = (rec) => {
            prev?.(rec)
            resolve(rec)
          }
        })
      }
      return nextProbe
    },
    restoreInputMode: async (pid, targetConin, options): Promise<WindowsConsoleInputRestoreResult> => {
      restoreCalls.push({
        pid,
        targetConin,
        blockingCount: options?.blockingProcessNames?.length ?? 0
      })
      return {
        ok: true,
        healed: true,
        prevConin: 0,
        nextConin: targetConin,
        targetConin,
        reason: 'healed',
        attached: [{ pid, name: 'powershell' }, { pid: 57332, name: 'agy' }]
      }
    },
    onHealAttempt: (payload) => traces.push(payload)
  })

  assert.equal(controller.isEnabled(), true)
  // Zero periodic polling timers at startup
  assert.equal(clock.activeTimerCount(), 0)

  controller.onTerminalCreate('t1')
  controller.onTerminalOutput('t1', '\x1b[?1002h\x1b[?1003h\x1b[?1006h', true)
  assert.equal(clock.activeTimerCount(), 0)

  // Step A: Benign bottom-of-viewport clamp while healthy (0x0208) -> probes once, caches 0x0208, NO restore, NO trace
  nextProbe = {
    terminalId: 't1',
    ptyPid: 17276,
    conin: 0x0208,
    conout: 0x000f,
    vtInput0200: true,
    mouseInput0010: false,
    attached: [{ pid: 17276, name: 'powershell' }, { pid: 57332, name: 'agy' }],
    trigger: 'conin-self-heal-check',
    ts: clock.now()
  }
  controller.onTerminalWrite('t1', '\x1b[<65;50;20M')
  clock.advance(50)
  controller.onTerminalWrite('t1', '\x1b[<65;50;20M')
  clock.advance(50)
  controller.onTerminalWrite('t1', '\x1b[<65;50;20M')
  // 83 B 1 Hz status tick must NOT mask the unanswered wheel burst!
  clock.advance(500)
  controller.onTerminalOutput('t1', 'x'.repeat(83), true)
  clock.advance(1000)
  await new Promise((r) => setImmediate(r))

  assert.equal(probeCalls.length, 1)
  assert.equal(restoreCalls.length, 0)
  assert.equal(traces.length, 0)
  assert.equal(clock.activeTimerCount(), 0)

  // Step B: Past 15 s cooldown, ssh.exe attached with conin === 0 -> deferred, NO restore, emits deferred trace
  clock.advance(WINDOWS_CONIN_HEAL_COOLDOWN_MS)
  nextProbe = {
    terminalId: 't1',
    ptyPid: 17276,
    conin: 0,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: false,
    attached: [
      { pid: 20640, name: 'ssh' },
      { pid: 17276, name: 'powershell' },
      { pid: 57332, name: 'agy' }
    ],
    trigger: 'conin-self-heal-check',
    ts: clock.now()
  }
  controller.onTerminalWrite('t1', '\x1b[<64;50;20M\x1b[<64;50;20M\x1b[<64;50;20M')
  clock.advance(1500)
  await new Promise((r) => setImmediate(r))

  assert.equal(probeCalls.length, 2)
  assert.equal(restoreCalls.length, 0)
  assert.equal(traces.length, 1)
  assert.equal(traces[0].healed, false)
  assert.equal(traces[0].reason, 'blocking-child-attached')
  assert.equal(traces[0].prevConin, 0)

  // Step C: Within 15 s cooldown -> suppressed completely (zero probe)
  clock.advance(5_000)
  controller.onTerminalWrite('t1', '\x1b[<64;50;20M\x1b[<64;50;20M\x1b[<64;50;20M')
  clock.advance(1500)
  await new Promise((r) => setImmediate(r))
  assert.equal(probeCalls.length, 2)
  assert.equal(restoreCalls.length, 0)

  // Step D: Past 15 s cooldown, ssh.exe exited, python daemons still attached, conin === 0 -> HEALS to cached 0x0208!
  clock.advance(10_000)
  nextProbe = {
    terminalId: 't1',
    ptyPid: 17276,
    conin: 0,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: false,
    attached: [
      { pid: 17136, name: 'python' },
      { pid: 45336, name: 'python' },
      { pid: 17276, name: 'powershell' },
      { pid: 57332, name: 'agy' }
    ],
    trigger: 'conin-self-heal-check',
    ts: clock.now()
  }
  controller.onTerminalWrite('t1', '\x1b[<64;50;20M\x1b[<64;50;20M\x1b[<64;50;20M')
  clock.advance(1500)
  await new Promise((r) => setImmediate(r))

  assert.equal(probeCalls.length, 3)
  assert.equal(restoreCalls.length, 1)
  assert.equal(restoreCalls[0].pid, 17276)
  assert.equal(restoreCalls[0].targetConin, 0x0208)
  assert.equal(restoreCalls[0].blockingCount, WINDOWS_CONIN_BLOCKING_CHILD_PATTERNS.length)
  assert.equal(traces.length, 2)
  assert.equal(traces[1].healed, true)
  assert.equal(traces[1].prevConin, 0)
  assert.equal(traces[1].nextConin, 0x0208)
  assert.equal(traces[1].targetConin, 0x0208)
  assert.equal(traces[1].reason, 'healed')

  // Step E: Second terminal t2 with NO prior healthy sample falls back to 0x0288 AND respects single-flight
  controller.onTerminalCreate('t2')
  controller.onTerminalOutput('t2', '\x1b[?1000h\x1b[?1006h', true)
  let releaseT2Probe: ((rec: RootCauseDiagConsoleProbeRecord | null) => void) | null = null
  resolveSlowProbe = (rec) => { void rec }
  // Capture custom promise resolver by setting up a deferred probe
  const slowController = new WindowsConinSelfHealController({
    platform: 'win32',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    resolvePtyPid: () => 28888,
    probeTarget: () => new Promise((resolve) => { releaseT2Probe = resolve }),
    restoreInputMode: async (pid, targetConin) => {
      restoreCalls.push({ pid, targetConin, blockingCount: 0 })
      return { ok: true, healed: true, prevConin: 0, nextConin: targetConin, targetConin, reason: 'healed', attached: [] }
    },
    onHealAttempt: (payload) => traces.push(payload)
  })
  slowController.onTerminalCreate('t2')
  slowController.onTerminalOutput('t2', '\x1b[?1000h\x1b[?1006h', true)

  const syntheticEvent = {
    terminalId: 't2',
    wheelCount: 4,
    msSinceLastOutput: 5000,
    lastResizes: [],
    inputModeState: null,
    focusState: { focused: true, lastEvent: 'in' as const, t: clock.now() }
  }
  const p1 = slowController.handleWheelUnanswered(syntheticEvent)
  // Concurrent second call while p1 is in-flight must immediately bail out
  const p2 = await slowController.handleWheelUnanswered(syntheticEvent)
  assert.equal(p2, null)

  releaseT2Probe!({
    terminalId: 't2',
    ptyPid: 28888,
    conin: 0,
    conout: 0x000f,
    vtInput0200: false,
    mouseInput0010: false,
    attached: [{ pid: 28888, name: 'powershell' }, { pid: 99999, name: 'agy' }],
    trigger: 'conin-self-heal-check',
    ts: clock.now()
  })
  const r1 = await p1
  assert.ok(r1)
  assert.equal(r1.healed, true)
  assert.equal(r1.targetConin, 0x0288, 'must fall back to 0x0288 when no prior healthy conin was recorded')
  assert.equal(restoreCalls[restoreCalls.length - 1].targetConin, 0x0288)
  assert.equal(clock.activeTimerCount(), 0)

  slowController.dispose()
  controller.dispose()
})
