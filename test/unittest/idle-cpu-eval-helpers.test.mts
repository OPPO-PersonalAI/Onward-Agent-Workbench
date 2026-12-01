/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/idle-cpu-eval-helpers.test.mts
 *
 * Locks pure budget-gating, Layer 3 & Layer 4 zero-spawn trace-window
 * aggregation, S5 (ICE-07) tracked-edit zero-spawn evaluation, and `--baseline`
 * diff math for the cross-platform Idle CPU Eval suite (ICE-*).
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  IDLE_CPU_BUDGETS,
  computeBaselineDiff,
  evaluateHiddenIdleTrial,
  evaluateTrackedEditZeroSpawnGate,
  evaluateVisibleIdleTrial,
  evaluateZeroSpawnIdleGate,
  formatBaselineDiffTable,
  statsOf,
  summarizeTraceWindow
} from '../autotest/idle-cpu-eval-helpers.mjs'

test('ICE-U01: 5A strict idle budgets match user-approved thresholds', () => {
  assert.equal(IDLE_CPU_BUDGETS.visible.totalAvgPct, 3.0)
  assert.equal(IDLE_CPU_BUDGETS.visible.mainAvgPct, 2.0)
  assert.equal(IDLE_CPU_BUDGETS.visible.rendererAvgPct, 1.5)
  assert.equal(IDLE_CPU_BUDGETS.visible.utilityAvgPct, 1.0)
  assert.equal(IDLE_CPU_BUDGETS.hidden.totalAvgPct, 1.0)
  assert.equal(IDLE_CPU_BUDGETS.hidden.maxRecomputes, 0)
})

test('ICE-U02: evaluateVisibleIdleTrial enforces every role ceiling independently', () => {
  const pass = evaluateVisibleIdleTrial({
    total: { avg: 2.8 },
    main: { avg: 1.9 },
    renderer: { avg: 0.7 },
    utility: { avg: 0.2 }
  })
  assert.equal(pass.ok, true)

  const failMain = evaluateVisibleIdleTrial({
    total: { avg: 2.5 },
    main: { avg: 2.1 },
    renderer: { avg: 0.3 },
    utility: { avg: 0.1 }
  })
  assert.equal(failMain.ok, false)
  assert.equal(failMain.checks.mainOk, false)
  assert.equal(failMain.checks.totalOk, true)
})

test('ICE-U03: evaluateHiddenIdleTrial requires BOTH <= 1% CPU and 0 recomputes', () => {
  assert.equal(
    evaluateHiddenIdleTrial({ total: { avg: 0.4 } }, { recomputeCount: 0 }).ok,
    true
  )
  assert.equal(
    evaluateHiddenIdleTrial({ total: { avg: 0.4 } }, { recomputeCount: 1 }).ok,
    false
  )
  assert.equal(
    evaluateHiddenIdleTrial({ total: { avg: 1.2 } }, { recomputeCount: 0 }).ok,
    false
  )
})

test('ICE-U04: summarizeTraceWindow filters by [startUs, endUs] and aggregates all idle counters', () => {
  const events = [
    { name: 'worker:git-state-mirror.recompute-status-done', ts: 500, args: { repoRoot: '/a', durationMs: 40 } }, // before window
    { name: 'worker:git-state-mirror.recompute-status-done', ts: 1500, args: { repoRoot: '/Repo/A', durationMs: 55 } },
    { name: 'worker:git-state-mirror.recompute-status-done', ts: 2000, args: { repoRoot: '/Repo/A', durationMs: 45 } },
    { name: 'worker:git-state-mirror.reconcile-tick', ts: 1600, args: { dueCount: 1 } },
    { name: 'worker:git-state-mirror.refs-digest-cache', ts: 1700, args: { action: 'entered-large-mode' } },
    { name: 'worker:git-state-mirror.refs-digest-cache', ts: 1800, args: { action: 'recomputed' } },
    { name: 'worker:git-state-mirror.repo-meta-cache', ts: 1850, args: { action: 'populated' } },
    { name: 'main:git.exec', ts: 1900, args: { subcommand: 'status' } },
    { name: 'main:file-watch.event', ts: 1920, args: { outcome: 'stat-unchanged' } },
    { name: 'main:file-watch.event', ts: 1950, args: { outcome: 'read-completed' } },
    { name: 'worker:git-state-mirror.window-state-applied', ts: 1990, args: { nextState: 'hidden' } },
    { name: 'worker:git-state-mirror.recompute-status-done', ts: 3500, args: { repoRoot: '/a', durationMs: 40 } } // after window
  ]
  const summary = summarizeTraceWindow(events, 1000, 3000)
  assert.equal(summary.recomputeCount, 2)
  assert.equal(summary.recomputeTotalMs, 100)
  assert.equal(summary.recomputeByRepo['/repo/a'], 2)
  assert.equal(summary.reconcileTickCount, 1)
  assert.equal(summary.refsDigestEnteredLargeCount, 1)
  assert.equal(summary.refsDigestRecomputeCount, 1)
  assert.equal(summary.repoMetaPopulatedCount, 1)
  assert.equal(summary.gitExecCount, 1)
  assert.equal(summary.fileWatchEventCount, 2)
  assert.equal(summary.fileWatchReadCount, 1)
  assert.equal(summary.windowStateAppliedCount, 1)
  // Layer 3 & Layer 4 defaults stay zero when absent.
  assert.deepEqual(summary.statusEngineCounts, {
    'stat-gate': 0,
    'ts-fast': 0,
    'gix-sidecar': 0,
    'cli-fallback': 0
  })
  assert.equal(summary.cliStatusSpawnCount, 0)
  assert.equal(summary.tsFastStatusCount, 0)
  assert.equal(summary.statGateSkipCount, 0)
  assert.deepEqual(summary.fallbackReasons, {})
  assert.equal(summary.reconcileStatGateHitCount, 0)
  assert.equal(summary.reconcileStatGateMissCount, 0)
  assert.equal(summary.fileBodyBatchSpawnCount, 0)
  assert.equal(summary.fileBodyBatchFallbackCount, 0)
})

test('ICE-U05: computeBaselineDiff and formatBaselineDiffTable produce accurate before/after deltas', () => {
  const baseline = {
    startedAt: '2026-11-29T00:00:00Z',
    scenarios: {
      s1LargeRefsIdle: {
        cpu: { total: { avg: 14.5 }, main: { avg: 12.0 }, renderer: { avg: 2.0 }, utility: { avg: 0.5 } },
        trace: { recomputeCount: 18 } // older baseline JSON omitting cliStatusSpawnCount
      }
    }
  }
  const current = {
    startedAt: '2026-11-30T00:00:00Z',
    scenarios: {
      s1LargeRefsIdle: {
        cpu: { total: { avg: 1.1 }, main: { avg: 0.8 }, renderer: { avg: 0.2 }, utility: { avg: 0.1 } },
        trace: { recomputeCount: 1, cliStatusSpawnCount: 0 }
      }
    }
  }
  const diff = computeBaselineDiff(current, baseline)
  assert.equal(diff.scenarios.s1LargeRefsIdle.totalCpuDeltaPct, -13.4)
  assert.equal(diff.scenarios.s1LargeRefsIdle.mainCpuDeltaPct, -11.2)
  assert.equal(diff.scenarios.s1LargeRefsIdle.recomputeDelta, -17)
  assert.equal(diff.scenarios.s1LargeRefsIdle.cliStatusSpawnDelta, 0)
  assert.equal(diff.scenarios.s1LargeRefsIdle.baseline.cliStatusSpawnCount, 0)
  assert.equal(diff.scenarios.s1LargeRefsIdle.current.cliStatusSpawnCount, 0)
  const text = formatBaselineDiffTable(diff)
  assert.match(text, /14\.5% -> 1\.1% \(-13\.4%\)/)
  assert.match(text, /18 -> 1 \(-17\)/)
  assert.match(text, /cliStatusSpawns 0 -> 0 \(0\)/)
  assert.deepEqual(statsOf([1, 2, 3]), { count: 3, avg: 2, p50: 2, p95: 2, peak: 3 })
})

test('ICE-U06: summarizeTraceWindow aggregates Layer 3 (stat-gate, file-body-batch) and Layer 4 (status-engine) telemetry safely', () => {
  const events = [
    // Out of window — ignored
    { name: 'worker:git-state-mirror.status-engine', ts: 999, args: { engine: 'cli-fallback', spawned: true, fallbackReason: 'cold-attach' } },
    // In window: Layer 4 status-engine
    { name: 'worker:git-state-mirror.status-engine', ts: 1100, args: { engine: 'stat-gate', spawned: false, durationMs: 0.5 } },
    { name: 'worker:git-state-mirror.status-engine', ts: 1200, args: { engine: 'stat-gate', spawned: false, durationMs: 0.4 } },
    { name: 'worker:git-state-mirror.status-engine', ts: 1300, args: { engine: 'ts-fast', spawned: false, durationMs: 2.1 } },
    { name: 'worker:git-state-mirror.status-engine', ts: 1400, args: { engine: 'ts-fast', spawned: false, durationMs: 1.9 } },
    { name: 'worker:git-state-mirror.status-engine', ts: 1500, args: { engine: 'gix-sidecar', spawned: false, durationMs: 1.1 } },
    // cli-fallback with spawned:true must increment cliStatusSpawnCount by 1 (not 2)
    { name: 'worker:git-state-mirror.status-engine', ts: 1600, args: { engine: 'cli-fallback', spawned: true, fallbackReason: 'autocrlf-enabled', durationMs: 42 } },
    // cli-fallback with spawned omitted still counts as a CLI status spawn
    { name: 'worker:git-state-mirror.status-engine', ts: 1650, args: { engine: 'cli-fallback', fallbackReason: 'autocrlf-enabled', durationMs: 38 } },
    // spawned:true on a non-cli engine (e.g. cold anchor spawn) also increments cliStatusSpawnCount
    { name: 'worker:git-state-mirror.status-engine', ts: 1700, args: { engine: 'ts-fast', spawned: true, fallbackReason: 'ahead-behind-anchor', durationMs: 14 } },
    // Prototype-key safety check (`constructor`, `toString`, `__proto__`)
    { name: 'worker:git-state-mirror.status-engine', ts: 1750, args: { engine: 'ts-fast', spawned: false, fallbackReason: 'constructor', durationMs: 1 } },
    // Layer 3B reconcile-stat-gate
    { name: 'worker:git-state-mirror.reconcile-stat-gate', ts: 1800, args: { action: 'hit-skip' } },
    { name: 'worker:git-state-mirror.reconcile-stat-gate', ts: 1810, args: { action: 'hit-skip' } },
    { name: 'worker:git-state-mirror.reconcile-stat-gate', ts: 1820, args: { action: 'miss-stat-changed' } },
    { name: 'worker:git-state-mirror.reconcile-stat-gate', ts: 1830, args: { action: 'bypass-ceiling-expired' } },
    // Layer 3A file-body-batch
    { name: 'worker:git-state-mirror.file-body-batch', ts: 1900, args: { kind: 'batch-spawned', repoRoot: '/repo', pid: 4242 } },
    { name: 'worker:git-state-mirror.file-body-batch', ts: 1910, args: { kind: 'cli-fallback', repoRoot: '/repo', reason: 'timeout' } },
    { name: 'worker:git-state-mirror.file-body-batch', ts: 1920, args: { kind: 'oversize-aborted', repoRoot: '/repo', sizeBytes: 20_000_000 } },
    // Out of window — ignored
    { name: 'worker:git-state-mirror.file-body-batch', ts: 3001, args: { kind: 'batch-spawned' } }
  ]

  const summary = summarizeTraceWindow(events, 1000, 3000)
  assert.deepEqual(summary.statusEngineCounts, {
    'stat-gate': 2,
    'ts-fast': 4,
    'gix-sidecar': 1,
    'cli-fallback': 2
  })
  assert.equal(summary.statGateSkipCount, 2)
  assert.equal(summary.tsFastStatusCount, 4)
  assert.equal(summary.cliStatusSpawnCount, 3)
  assert.equal(summary.statusEngineTotalMs, 101)
  assert.deepEqual(summary.fallbackReasons, {
    'autocrlf-enabled': 2,
    'ahead-behind-anchor': 1,
    constructor: 1
  })
  assert.equal(summary.reconcileStatGateHitCount, 2)
  assert.equal(summary.reconcileStatGateMissCount, 1)
  assert.equal(summary.reconcileStatGateBypassCount, 1)
  assert.equal(summary.fileBodyBatchSpawnCount, 1)
  assert.equal(summary.fileBodyBatchFallbackCount, 1)
  assert.equal(summary.fileBodyBatchOversizeAbortCount, 1)
})

test('ICE-U07: evaluateZeroSpawnIdleGate enforces 5A CPU budgets + 0 CLI status spawns for visible & hidden modes', () => {
  const goodVisibleCpu = {
    total: { avg: 1.8 },
    main: { avg: 1.1 },
    renderer: { avg: 0.5 },
    utility: { avg: 0.2 }
  }
  const visiblePass = evaluateZeroSpawnIdleGate(goodVisibleCpu, { cliStatusSpawnCount: 0 }, 'visible')
  assert.equal(visiblePass.ok, true)
  assert.equal(visiblePass.mode, 'visible')
  assert.equal(visiblePass.cliStatusSpawnCount, 0)
  assert.equal(visiblePass.checks.cliStatusSpawnsOk, true)

  // Visible CPU passes, but 1 CLI status spawn fails zero-spawn gate.
  const visibleSpawnFail = evaluateZeroSpawnIdleGate(goodVisibleCpu, { cliStatusSpawnCount: 1 }, 'visible')
  assert.equal(visibleSpawnFail.ok, false)
  assert.equal(visibleSpawnFail.checks.totalOk, true)
  assert.equal(visibleSpawnFail.checks.cliStatusSpawnsOk, false)

  // Visible 0 CLI spawns, but renderer CPU over 1.5% fails.
  const visibleCpuFail = evaluateZeroSpawnIdleGate(
    { ...goodVisibleCpu, renderer: { avg: 1.7 } },
    { cliStatusSpawnCount: 0 },
    'visible'
  )
  assert.equal(visibleCpuFail.ok, false)
  assert.equal(visibleCpuFail.checks.rendererOk, false)
  assert.equal(visibleCpuFail.checks.cliStatusSpawnsOk, true)

  // Missing trace telemetry fails closed.
  const visibleMissingTrace = evaluateZeroSpawnIdleGate(goodVisibleCpu, {}, 'visible')
  assert.equal(visibleMissingTrace.ok, false)
  assert.equal(visibleMissingTrace.cliStatusSpawnCount, null)
  assert.equal(visibleMissingTrace.checks.cliStatusSpawnsOk, false)

  // Hidden mode requires total <= 1.0%, recomputeCount === 0, AND cliStatusSpawnCount === 0.
  const hiddenPass = evaluateZeroSpawnIdleGate(
    { total: { avg: 0.5 } },
    { recomputeCount: 0, cliStatusSpawnCount: 0 },
    'hidden'
  )
  assert.equal(hiddenPass.ok, true)
  assert.equal(hiddenPass.checks.recomputesOk, true)
  assert.equal(hiddenPass.checks.cliStatusSpawnsOk, true)

  const hiddenRecomputeFail = evaluateZeroSpawnIdleGate(
    { total: { avg: 0.5 } },
    { recomputeCount: 1, cliStatusSpawnCount: 0 },
    'hidden'
  )
  assert.equal(hiddenRecomputeFail.ok, false)
  assert.equal(hiddenRecomputeFail.checks.recomputesOk, false)

  const hiddenSpawnFail = evaluateZeroSpawnIdleGate(
    { total: { avg: 0.5 } },
    { recomputeCount: 0, cliStatusSpawnCount: 1 },
    'hidden'
  )
  assert.equal(hiddenSpawnFail.ok, false)
  assert.equal(hiddenSpawnFail.checks.cliStatusSpawnsOk, false)

  // Unrecognized mode fails closed.
  const badMode = evaluateZeroSpawnIdleGate(goodVisibleCpu, { cliStatusSpawnCount: 0 }, 'bogus')
  assert.equal(badMode.ok, false)
  assert.equal(badMode.checks.validModeOk, false)
})

test('ICE-U08: evaluateTrackedEditZeroSpawnGate validates S5 (ICE-07) N=5 consecutive tracked edits', () => {
  // 5 consecutive `clean <-> modified` trials, all converged, 0 CLI spawns, 10 ts-fast runs (>= 5).
  const passingTrials = Array.from({ length: 5 }, (_, i) => ({
    trial: i + 1,
    modifiedOk: true,
    cleanOk: true,
    trace: { cliStatusSpawnCount: 0, tsFastStatusCount: 2 }
  }))
  const pass = evaluateTrackedEditZeroSpawnGate(passingTrials)
  assert.equal(pass.ok, true)
  assert.equal(pass.trialCount, 5)
  assert.equal(pass.convergedCount, 5)
  assert.equal(pass.totalCliStatusSpawns, 0)
  assert.equal(pass.tsFastCount, 10)
  assert.deepEqual(pass.checks, {
    hasTrialsOk: true,
    allConvergedOk: true,
    zeroCliSpawnsOk: true,
    tsFastCountOk: true
  })

  // Explicit `converged: true` + flat count fields also supported.
  const flatPass = evaluateTrackedEditZeroSpawnGate(
    Array.from({ length: 5 }, () => ({ converged: true, cliStatusSpawnCount: 0, tsFastCount: 1 }))
  )
  assert.equal(flatPass.ok, true)
  assert.equal(flatPass.tsFastCount, 5)

  // Empty trials never pass vacuously.
  const emptyFail = evaluateTrackedEditZeroSpawnGate([])
  assert.equal(emptyFail.ok, false)
  assert.equal(emptyFail.checks.hasTrialsOk, false)

  // Missing 1 of 5 transitions fails convergence.
  const missedOne = passingTrials.map((t, idx) => (idx === 3 ? { ...t, cleanOk: false } : t))
  const failConverge = evaluateTrackedEditZeroSpawnGate(missedOne)
  assert.equal(failConverge.ok, false)
  assert.equal(failConverge.convergedCount, 4)
  assert.equal(failConverge.checks.allConvergedOk, false)

  // Even a single CLI fallback spawn fails the zero-spawn gate.
  const oneSpawn = passingTrials.map((t, idx) =>
    idx === 2 ? { ...t, trace: { cliStatusSpawnCount: 1, tsFastStatusCount: 1 } } : t
  )
  const failSpawn = evaluateTrackedEditZeroSpawnGate(oneSpawn)
  assert.equal(failSpawn.ok, false)
  assert.equal(failSpawn.totalCliStatusSpawns, 1)
  assert.equal(failSpawn.checks.zeroCliSpawnsOk, false)

  // Insufficient ts-fast count (< N) fails even with 0 CLI spawns.
  const lowTsFast = Array.from({ length: 5 }, (_, idx) => ({
    converged: true,
    cliStatusSpawnCount: 0,
    tsFastStatusCount: idx < 4 ? 1 : 0
  }))
  const failTsFast = evaluateTrackedEditZeroSpawnGate(lowTsFast)
  assert.equal(failTsFast.ok, false)
  assert.equal(failTsFast.tsFastCount, 4)
  assert.equal(failTsFast.checks.tsFastCountOk, false)

  // Missing spawn count telemetry fails closed.
  const missingSpawnField = passingTrials.map((t, idx) => (idx === 0 ? { modifiedOk: true, cleanOk: true, tsFastCount: 2 } : t))
  const failMissingTelemetry = evaluateTrackedEditZeroSpawnGate(missingSpawnField)
  assert.equal(failMissingTelemetry.ok, false)
  assert.equal(failMissingTelemetry.totalCliStatusSpawns, null)
  assert.equal(failMissingTelemetry.checks.zeroCliSpawnsOk, false)

  // `minTrials` option enforces N=5 minimum even if caller supplies fewer entries.
  const tooFew = evaluateTrackedEditZeroSpawnGate(passingTrials.slice(0, 3), { minTrials: 5 })
  assert.equal(tooFew.ok, false)
  assert.equal(tooFew.checks.hasTrialsOk, false)
})

test('ICE-U09: computeBaselineDiff and formatBaselineDiffTable track cliStatusSpawns deltas and handle legacy/added/removed scenarios', () => {
  const baseline = {
    startedAt: '2026-11-29T00:00:00Z',
    scenarios: {
      s1Visible: {
        cpu: { total: { avg: 5.0 }, main: { avg: 3.5 }, renderer: { avg: 1.0 }, utility: { avg: 0.5 } },
        trace: { recomputeCount: 12, cliStatusSpawnCount: 12 }
      },
      sLegacyNoSpawnField: {
        cpu: { total: { avg: 2.0 }, main: { avg: 1.0 }, renderer: { avg: 0.7 }, utility: { avg: 0.3 } },
        trace: { recomputeCount: 6 }
      },
      sRemoved: {
        cpu: { total: { avg: 1.0 } },
        trace: { recomputeCount: 1 }
      }
    }
  }
  const current = {
    startedAt: '2026-11-30T00:00:00Z',
    scenarios: {
      s1Visible: {
        cpu: { total: { avg: 1.2 }, main: { avg: 0.7 }, renderer: { avg: 0.4 }, utility: { avg: 0.1 } },
        trace: { recomputeCount: 1, cliStatusSpawnCount: 0 }
      },
      sLegacyNoSpawnField: {
        cpu: { total: { avg: 1.5 }, main: { avg: 0.8 }, renderer: { avg: 0.5 }, utility: { avg: 0.2 } },
        trace: { recomputeCount: 2, cliStatusSpawnCount: 3 }
      },
      s5TrackedEdit: {
        cpu: { total: { avg: 0.9 } },
        trace: { recomputeCount: 0, cliStatusSpawnCount: 0 }
      }
    }
  }

  const diff = computeBaselineDiff(current, baseline)
  assert.equal(diff.scenarios.s1Visible.cliStatusSpawnDelta, -12)
  assert.equal(diff.scenarios.s1Visible.baseline.cliStatusSpawnCount, 12)
  assert.equal(diff.scenarios.s1Visible.current.cliStatusSpawnCount, 0)
  assert.equal(diff.scenarios.sLegacyNoSpawnField.cliStatusSpawnDelta, 3)
  assert.equal(diff.scenarios.sLegacyNoSpawnField.baseline.cliStatusSpawnCount, 0)
  assert.equal(diff.scenarios.s5TrackedEdit.status, 'added')
  assert.equal(diff.scenarios.sRemoved.status, 'removed')

  const table = formatBaselineDiffTable(diff)
  assert.match(table, /s1Visible:.*cliStatusSpawns 12 -> 0 \(-12\)/)
  assert.match(table, /sLegacyNoSpawnField:.*cliStatusSpawns 0 -> 3 \(\+3\)/)
  assert.match(table, /s5TrackedEdit: \[added\]/)
  assert.match(table, /sRemoved: \[removed\]/)
})
