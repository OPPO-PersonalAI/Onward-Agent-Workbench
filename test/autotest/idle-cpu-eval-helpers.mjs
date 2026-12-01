/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure helpers for the cross-platform Idle CPU Eval suite (ICE-*):
 *   - User-approved 5A idle CPU budgets (visible & hidden)
 *   - NDJSON perf-trace per-window aggregation (recompute, git.exec, refsDigest,
 *     repoMeta, file-watch, window-state, Layer 3 stat-gate & file-body-batch,
 *     and Layer 4 status-engine zero-spawn telemetry)
 *   - Zero-spawn idle and S5 tracked-edit (ICE-07) pure evaluators
 *   - Baseline diffing (`--baseline <prev.json>`) for before/after refactor audits
 */

// User-approved product/engineering budgets (Q5 = 5A strict tier, 2026-11-30).
export const IDLE_CPU_BUDGETS = Object.freeze({
  visible: Object.freeze({
    totalAvgPct: 3.0,
    mainAvgPct: 2.0,
    rendererAvgPct: 1.5,
    utilityAvgPct: 1.0
  }),
  hidden: Object.freeze({
    totalAvgPct: 1.0,
    maxRecomputes: 0
  })
})

const KNOWN_STATUS_ENGINES = Object.freeze([
  'stat-gate',
  'ts-fast',
  'gix-sidecar',
  'cli-fallback'
])

function incrementOwnCounter(map, key) {
  const safeKey = String(key)
  const prev = Object.prototype.hasOwnProperty.call(map, safeKey) ? map[safeKey] : 0
  if (safeKey === '__proto__') {
    Object.defineProperty(map, safeKey, {
      value: prev + 1,
      enumerable: true,
      writable: true,
      configurable: true
    })
  } else {
    map[safeKey] = prev + 1
  }
}

function isFiniteNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function round1(value) {
  return Number((Number(value) || 0).toFixed(1))
}

export function statsOf(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { count: 0, avg: 0, p50: 0, p95: 0, peak: 0 }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const avg = sorted.reduce((sum, v) => sum + v, 0) / sorted.length
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
  return {
    count: sorted.length,
    avg: round1(avg),
    p50: round1(at(0.5)),
    p95: round1(at(0.95)),
    peak: round1(sorted[sorted.length - 1])
  }
}

export function evaluateVisibleIdleTrial(cpu, budgets = IDLE_CPU_BUDGETS.visible) {
  const checks = {
    totalOk: (cpu?.total?.avg ?? Infinity) <= budgets.totalAvgPct,
    mainOk: (cpu?.main?.avg ?? Infinity) <= budgets.mainAvgPct,
    rendererOk: (cpu?.renderer?.avg ?? Infinity) <= budgets.rendererAvgPct,
    utilityOk: (cpu?.utility?.avg ?? Infinity) <= budgets.utilityAvgPct
  }
  return {
    ok: checks.totalOk && checks.mainOk && checks.rendererOk && checks.utilityOk,
    checks
  }
}

export function evaluateHiddenIdleTrial(cpu, traceStats, budgets = IDLE_CPU_BUDGETS.hidden) {
  const checks = {
    totalOk: (cpu?.total?.avg ?? Infinity) <= budgets.totalAvgPct,
    recomputesOk: (traceStats?.recomputeCount ?? Infinity) <= budgets.maxRecomputes
  }
  return {
    ok: checks.totalOk && checks.recomputesOk,
    checks
  }
}

/**
 * Evaluate Layer 3/4 zero-spawn idle gate on top of the existing 5A CPU budgets:
 *   - `mode === 'visible'`: 5A visible CPU budgets AND `cliStatusSpawnCount === 0`
 *   - `mode === 'hidden'`:  5A hidden CPU budget (`<= 1.0%`), `recomputeCount === 0`,
 *                           AND `cliStatusSpawnCount === 0`
 *
 * Fail-closed when `trace.cliStatusSpawnCount` is absent/non-finite or `mode`
 * is unrecognized.
 */
export function evaluateZeroSpawnIdleGate(cpu, trace, mode = 'visible', budgets = IDLE_CPU_BUDGETS) {
  const cliSpawnRaw = trace?.cliStatusSpawnCount
  const cliStatusSpawns = isFiniteNonNegativeNumber(cliSpawnRaw) ? cliSpawnRaw : Infinity
  const cliStatusSpawnsOk = cliStatusSpawns === 0
  const reportedCliSpawns = Number.isFinite(cliStatusSpawns) ? cliStatusSpawns : null

  if (mode === 'visible') {
    const visibleBudget = budgets?.visible ?? budgets ?? IDLE_CPU_BUDGETS.visible
    const base = evaluateVisibleIdleTrial(cpu, visibleBudget)
    const checks = {
      ...base.checks,
      cliStatusSpawnsOk
    }
    return {
      ok: base.ok && cliStatusSpawnsOk,
      mode: 'visible',
      cliStatusSpawnCount: reportedCliSpawns,
      checks
    }
  }

  if (mode === 'hidden') {
    const hiddenBudget = budgets?.hidden ?? budgets ?? IDLE_CPU_BUDGETS.hidden
    const base = evaluateHiddenIdleTrial(cpu, trace, hiddenBudget)
    const checks = {
      ...base.checks,
      cliStatusSpawnsOk
    }
    return {
      ok: base.ok && cliStatusSpawnsOk,
      mode: 'hidden',
      cliStatusSpawnCount: reportedCliSpawns,
      checks
    }
  }

  return {
    ok: false,
    mode,
    cliStatusSpawnCount: reportedCliSpawns,
    checks: {
      validModeOk: false,
      cliStatusSpawnsOk
    }
  }
}

function isTrackedEditTrialConverged(trial) {
  if (!trial || typeof trial !== 'object') return false
  const hasExplicitConverged = typeof trial.converged === 'boolean'
  const hasModifiedFlag = typeof trial.modifiedOk === 'boolean' || typeof trial.dirtyOk === 'boolean'
  const hasCleanFlag = typeof trial.cleanOk === 'boolean'

  if (hasExplicitConverged) {
    if (!trial.converged) return false
    if (hasModifiedFlag && (trial.modifiedOk ?? trial.dirtyOk) !== true) return false
    if (hasCleanFlag && trial.cleanOk !== true) return false
    return true
  }

  if (hasModifiedFlag && hasCleanFlag) {
    return (trial.modifiedOk ?? trial.dirtyOk) === true && trial.cleanOk === true
  }

  return false
}

/**
 * Evaluate S5 (`ICE-07`) N-consecutive tracked-file edits (`clean <-> modified`):
 * requires at least `minTrials` trials (default 1), EVERY trial converged cleanly,
 * `totalCliStatusSpawns === 0` (fail-closed if any trial lacks spawn telemetry),
 * and `tsFastCount >= N` (proving `ts-fast` actually handled the transitions).
 */
export function evaluateTrackedEditZeroSpawnGate(trials, options = {}) {
  const minTrials = isFiniteNonNegativeNumber(options?.minTrials) && options.minTrials > 0
    ? Math.floor(options.minTrials)
    : 1
  const list = Array.isArray(trials) ? trials : []
  const trialCount = list.length
  const hasTrialsOk = trialCount >= minTrials

  let convergedCount = 0
  let totalCliStatusSpawns = 0
  let tsFastCount = 0
  let hasInvalidSpawnSample = false

  for (const trial of list) {
    if (isTrackedEditTrialConverged(trial)) {
      convergedCount += 1
    }

    const spawnCandidate = trial?.cliStatusSpawnCount ?? trial?.trace?.cliStatusSpawnCount
    if (isFiniteNonNegativeNumber(spawnCandidate)) {
      totalCliStatusSpawns += spawnCandidate
    } else {
      hasInvalidSpawnSample = true
    }

    const tsFastCandidate =
      trial?.tsFastStatusCount ??
      trial?.tsFastCount ??
      trial?.trace?.tsFastStatusCount ??
      trial?.trace?.statusEngineCounts?.['ts-fast']
    if (isFiniteNonNegativeNumber(tsFastCandidate)) {
      tsFastCount += tsFastCandidate
    }
  }

  const requiredTsFast = isFiniteNonNegativeNumber(options?.minTsFastCount)
    ? options.minTsFastCount
    : Math.max(trialCount, minTrials)
  const allConvergedOk = hasTrialsOk && convergedCount === trialCount
  const zeroCliSpawnsOk = hasTrialsOk && !hasInvalidSpawnSample && totalCliStatusSpawns === 0
  const tsFastCountOk = hasTrialsOk && tsFastCount >= requiredTsFast

  return {
    ok: hasTrialsOk && allConvergedOk && zeroCliSpawnsOk && tsFastCountOk,
    trialCount,
    convergedCount,
    totalCliStatusSpawns: hasInvalidSpawnSample ? null : totalCliStatusSpawns,
    tsFastCount,
    checks: {
      hasTrialsOk,
      allConvergedOk,
      zeroCliSpawnsOk,
      tsFastCountOk
    }
  }
}

export function normalizeComparePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function summarizeTraceWindow(events, startUs, endUs) {
  const recomputeByRepo = {}
  const statusEngineCounts = {}
  for (const eng of KNOWN_STATUS_ENGINES) {
    statusEngineCounts[eng] = 0
  }
  const fallbackReasons = {}

  let recomputeCount = 0
  let recomputeTotalMs = 0
  let reconcileTickCount = 0
  let refsDigestRecomputeCount = 0
  let refsDigestEnteredLargeCount = 0
  let repoMetaPopulatedCount = 0
  let repoMetaInvalidatedCount = 0
  let gitExecCount = 0
  let fileWatchReadCount = 0
  let fileWatchEventCount = 0
  let windowStateAppliedCount = 0

  // Layer 3 & Layer 4 telemetry counters
  let cliStatusSpawnCount = 0
  let tsFastStatusCount = 0
  let statGateSkipCount = 0
  let statusEngineTotalMs = 0
  let reconcileStatGateHitCount = 0
  let reconcileStatGateMissCount = 0
  let reconcileStatGateBypassCount = 0
  let fileBodyBatchSpawnCount = 0
  let fileBodyBatchFallbackCount = 0
  let fileBodyBatchOversizeAbortCount = 0

  for (const ev of events) {
    if (!ev || typeof ev.ts !== 'number') continue
    if (ev.ts < startUs || ev.ts > endUs) continue
    const name = ev.name || ''
    const args = ev.args || {}

    if (name === 'worker:git-state-mirror.recompute-status-done') {
      recomputeCount += 1
      const durMs = typeof args.durationMs === 'number' ? args.durationMs : (typeof ev.dur === 'number' ? ev.dur / 1000 : 0)
      recomputeTotalMs += durMs
      const key = normalizeComparePath(args.repoRoot || args.cwd || 'unknown')
      incrementOwnCounter(recomputeByRepo, key)
    } else if (name === 'worker:git-state-mirror.reconcile-tick') {
      reconcileTickCount += 1
    } else if (name === 'worker:git-state-mirror.refs-digest-cache') {
      if (args.action === 'entered-large-mode') refsDigestEnteredLargeCount += 1
      else refsDigestRecomputeCount += 1
    } else if (name === 'worker:git-state-mirror.repo-meta-cache') {
      if (args.action === 'populated') repoMetaPopulatedCount += 1
      else repoMetaInvalidatedCount += 1
    } else if (name === 'main:git.exec') {
      gitExecCount += 1
    } else if (name === 'main:file-watch.event') {
      fileWatchEventCount += 1
      const outcome = String(args.outcome || '')
      if (outcome.includes('read') && !outcome.includes('skip') && !outcome.includes('stat-unchanged')) {
        fileWatchReadCount += 1
      }
    } else if (name === 'worker:git-state-mirror.window-state-applied') {
      windowStateAppliedCount += 1
    } else if (name === 'worker:git-state-mirror.status-engine') {
      const engine = typeof args.engine === 'string' && args.engine.length > 0 ? args.engine : 'unknown'
      incrementOwnCounter(statusEngineCounts, engine)
      if (args.spawned === true || engine === 'cli-fallback') {
        cliStatusSpawnCount += 1
      }
      if (engine === 'ts-fast') {
        tsFastStatusCount += 1
      } else if (engine === 'stat-gate') {
        statGateSkipCount += 1
      }
      if (typeof args.fallbackReason === 'string' && args.fallbackReason.length > 0) {
        incrementOwnCounter(fallbackReasons, args.fallbackReason)
      }
      const durMs = typeof args.durationMs === 'number' ? args.durationMs : (typeof ev.dur === 'number' ? ev.dur / 1000 : 0)
      statusEngineTotalMs += durMs
    } else if (name === 'worker:git-state-mirror.reconcile-stat-gate') {
      const action = String(args.action || '')
      if (action === 'hit-skip') {
        reconcileStatGateHitCount += 1
      } else if (action === 'miss-stat-changed') {
        reconcileStatGateMissCount += 1
      } else if (action.length > 0) {
        reconcileStatGateBypassCount += 1
      }
    } else if (name === 'worker:git-state-mirror.file-body-batch') {
      const kind = String(args.kind || '')
      if (kind === 'batch-spawned') {
        fileBodyBatchSpawnCount += 1
      } else if (kind === 'cli-fallback') {
        fileBodyBatchFallbackCount += 1
      } else if (kind === 'oversize-aborted') {
        fileBodyBatchOversizeAbortCount += 1
      }
    }
  }

  return {
    recomputeCount,
    recomputeTotalMs: round1(recomputeTotalMs),
    recomputeByRepo,
    reconcileTickCount,
    refsDigestRecomputeCount,
    refsDigestEnteredLargeCount,
    repoMetaPopulatedCount,
    repoMetaInvalidatedCount,
    gitExecCount,
    fileWatchReadCount,
    fileWatchEventCount,
    windowStateAppliedCount,
    statusEngineCounts,
    statusEngineTotalMs: round1(statusEngineTotalMs),
    cliStatusSpawnCount,
    tsFastStatusCount,
    statGateSkipCount,
    fallbackReasons,
    reconcileStatGateHitCount,
    reconcileStatGateMissCount,
    reconcileStatGateBypassCount,
    fileBodyBatchSpawnCount,
    fileBodyBatchFallbackCount,
    fileBodyBatchOversizeAbortCount
  }
}

export function computeBaselineDiff(currentReport, baselineReport) {
  const scenarios = {}
  const currentScenarios = currentReport?.scenarios || {}
  const baselineScenarios = baselineReport?.scenarios || {}
  const keys = Array.from(new Set([...Object.keys(baselineScenarios), ...Object.keys(currentScenarios)]))

  for (const key of keys) {
    const cur = currentScenarios[key]
    const base = baselineScenarios[key]
    if (!cur || !base) {
      scenarios[key] = { status: !base ? 'added' : 'removed' }
      continue
    }
    const curTotal = cur.cpu?.total?.avg ?? 0
    const baseTotal = base.cpu?.total?.avg ?? 0
    const curMain = cur.cpu?.main?.avg ?? 0
    const baseMain = base.cpu?.main?.avg ?? 0
    const curRenderer = cur.cpu?.renderer?.avg ?? 0
    const baseRenderer = base.cpu?.renderer?.avg ?? 0
    const curUtility = cur.cpu?.utility?.avg ?? 0
    const baseUtility = base.cpu?.utility?.avg ?? 0
    const curRecomp = cur.trace?.recomputeCount ?? 0
    const baseRecomp = base.trace?.recomputeCount ?? 0
    const curCliSpawns = cur.trace?.cliStatusSpawnCount ?? 0
    const baseCliSpawns = base.trace?.cliStatusSpawnCount ?? 0

    scenarios[key] = {
      status: 'compared',
      totalCpuDeltaPct: round1(curTotal - baseTotal),
      mainCpuDeltaPct: round1(curMain - baseMain),
      rendererCpuDeltaPct: round1(curRenderer - baseRenderer),
      utilityCpuDeltaPct: round1(curUtility - baseUtility),
      recomputeDelta: curRecomp - baseRecomp,
      cliStatusSpawnDelta: curCliSpawns - baseCliSpawns,
      baseline: {
        totalAvgPct: baseTotal,
        mainAvgPct: baseMain,
        rendererAvgPct: baseRenderer,
        utilityAvgPct: baseUtility,
        recomputeCount: baseRecomp,
        cliStatusSpawnCount: baseCliSpawns
      },
      current: {
        totalAvgPct: curTotal,
        mainAvgPct: curMain,
        rendererAvgPct: curRenderer,
        utilityAvgPct: curUtility,
        recomputeCount: curRecomp,
        cliStatusSpawnCount: curCliSpawns
      }
    }
  }

  return {
    baselineTimestamp: baselineReport?.finishedAt || baselineReport?.startedAt || null,
    currentTimestamp: currentReport?.finishedAt || currentReport?.startedAt || null,
    scenarios
  }
}

export function formatBaselineDiffTable(diff) {
  const lines = ['=== Idle CPU Eval Baseline Diff ===']
  const fmtDelta = (val, suffix = '') => `${val > 0 ? '+' : ''}${val}${suffix}`
  for (const [key, entry] of Object.entries(diff.scenarios || {})) {
    if (entry.status !== 'compared') {
      lines.push(`  ${key}: [${entry.status}]`)
      continue
    }
    const baseCliSpawns = entry.baseline?.cliStatusSpawnCount ?? 0
    const curCliSpawns = entry.current?.cliStatusSpawnCount ?? 0
    const cliSpawnDelta = entry.cliStatusSpawnDelta ?? (curCliSpawns - baseCliSpawns)
    lines.push(
      `  ${key}: total ${entry.baseline.totalAvgPct}% -> ${entry.current.totalAvgPct}% (${fmtDelta(entry.totalCpuDeltaPct, '%')})` +
      ` | main ${entry.baseline.mainAvgPct}% -> ${entry.current.mainAvgPct}% (${fmtDelta(entry.mainCpuDeltaPct, '%')})` +
      ` | recomputes ${entry.baseline.recomputeCount} -> ${entry.current.recomputeCount} (${fmtDelta(entry.recomputeDelta)})` +
      ` | cliStatusSpawns ${baseCliSpawns} -> ${curCliSpawns} (${fmtDelta(cliSpawnDelta)})`
    )
  }
  return lines.join('\n')
}
