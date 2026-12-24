/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * GitStateMirror Worker Thread entry.
 *
 * Owns:
 *   - parcel-watcher subscription per attached repo (one watcher covering
 *     both working tree and .git/**, filtered via `classifyEventPath`)
 *   - git command spawn (status / rev-parse / show)
 *   - MirrorState compute + delta short-circuit
 *   - per-file body cache keyed by stat token
 *
 * File watcher failures are supervised inside this Worker Thread: Parcel
 * stays the recursive fast path, while transient failures use restart
 * backoff and temporary low-frequency git-status polling.
 */

import { execFile } from 'child_process'
import { promises as fs, constants as fsConstants } from 'fs'
import { delimiter, isAbsolute, join, resolve as resolvePath } from 'path'
import { platform } from 'os'
import { parentPort } from 'worker_threads'
import { promisify } from 'util'
import * as parcelWatcher from './watcher-worker-proxy'
import { isWatchReply } from './watcher-rpc'

import {
  beginMirrorRecompute,
  buildCrossRepoWatcherIgnoreGlobs,
  classifyEventPath,
  completeMirrorAttach,
  computeMirrorDelta,
  computeMirrorWatcherBackoffMs,
  computeMirrorWatcherDegradedPollIntervalMs,
  computeRemoteHeadSplitBrainBackoffMs,
  computeRemoteStatusTimeoutBackoffMs,
  createMirrorWorkerEntry,
  finishMirrorRecomputeIfCurrent,
  getRemainingRemoteHeadQuietBackoffMs,
  getRemainingRemoteStatusTimeoutBackoffMs,
  hardenReadonlyGitEnv,
  isMirrorWatcherPathMissingError,
  isRemoteHeadSplitBrainSignal,
  MIRROR_WATCHER_IGNORE,
  MIRROR_WATCHER_POLLING_FAILURE_THRESHOLD,
  MIRROR_WATCHER_SUSPENDED_PROBE_INTERVAL_MS,
  normaliseMirrorRepoRootKey,
  requestMirrorAttach,
  requestMirrorDetach,
  resolveMirrorWatcherRoot,
  shouldReattachWatcherAfterRecompute,
  type MirrorWorkerEntryCore,
  type RemoteStatusTimeoutTier
} from './git-state-mirror-worker-core'
import { buildMirrorChangeFingerprintFromParsed } from './git-state-mirror-change-fingerprint'
import { GitStateMirrorFileBodyReader } from './git-state-mirror-file-body-reader'
import { MirrorRefsDigestCache, isRefsRelatedPath } from './git-state-mirror-refs-digest'
import {
  MirrorReconcileStatGate,
  toStatGateTriggerFromReconcileReason,
  type ReconcileStatGateTrigger,
  type StatGateBypassReason
} from './git-state-mirror-stat-gate'
import { GitRepoMetaCache } from './git-repo-meta-cache'
import { discoverGitRepoFs } from './git-repo-discover-fs'
import { readGitRefsFs } from './git-refs-reader-fs'
import { GitFastStatusEngine } from './git-fast-status-engine'
import { extractGitSubcommand } from './git-exec-subcommand'
import {
  buildHardenedReadOnlyGitArgs,
  buildPreappliedDubiousReadOnlyArgs,
  DubiousOwnershipFallbackTracker,
  extractDubiousOwnershipPath,
  extractLeadingGitCPath,
  formatGitExecError,
  isDubiousOwnershipError,
  isGitDiffNotARepoError,
  isReadOnlyDiffGitSubcommand,
  isReadOnlyGitSubcommand
} from '../shared/git-safe-directory'
import {
  applyWindowsSmbReadOnlyWorktreeArgs,
  GIT_STATUS_LARGE_REMOTE_TIMEOUT_MS,
  isRemoteNetworkPath,
  preserveWindowsMappedDrivePrefix,
  resolveGitStatusStrategyForRepo,
  resolveWindowsSmbUncPath,
  warmRemoteNetworkDriveCache
} from './git-smb-compat'
import {
  getWindowsSmbRepoCrossExcludeSpecs,
  getWindowsSmbRepoCrossLinkfileExcludes,
  resolveWindowsSmbRepoLinkfileTarget
} from './git-smb-repo-linkfile'
import { appendGitStatusExcludePathspecs } from '../shared/repo-manifest-linkfile'
import {
  buildFastMetaMirrorState,
  RepoRootStatusCoalescer,
  shouldEmitFastMetaPhase1,
  type MirrorRecomputeReason
} from './git-state-mirror-fast-meta'
import type { StatusComputeResult, StatusComputeTrigger } from './git-status-engine-types'
import type { MirrorChangeFingerprintResult } from './git-state-mirror-change-fingerprint'
import {
  GitReconcileScheduler,
  RECONCILE_FOCUSED_INTERVAL_MS,
  RECONCILE_VISIBLE_INTERVAL_MS,
  RECONCILE_BACKOFF_FACTOR,
  RECONCILE_MAX_BACKOFF_INTERVAL_MS,
  MIRROR_DURATION_SANITY_CEILING_MS,
  computeEffectiveIntervalMs,
  sanitizeMeasuredDurationMs,
  type ReconcileReason
} from './git-reconcile-scheduler'
import { buildGitStatusPorcelainArgs } from './git-status-args'
import { gitignoreToWatchIgnoreGlobs } from './git-gitignore-watch-globs'
import { performanceTrace } from './performance-trace'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'

void warmRemoteNetworkDriveCache()
import { MirrorRecomputeGovernor, type RecomputeAdmitKind } from './git-state-mirror-recompute-governor'
import { classifyRepoProbeError, repoProbeBackoffTtlMs, type RepoProbeState } from './git-meta-cache-policy'

import type {
  MainToMirrorMessage,
  MirrorFileBody,
  MirrorState,
  MirrorToMainMessage,
  MirrorWatcherFailureKind,
  MirrorWatcherHealth,
  MirrorWatcherStatus
} from './git-state-mirror-types'

const execFileAsync = promisify(execFile)

// Debounce window for parcel-watcher bursts (e.g. `git checkout` flipping
// many files at once). Coalesces inside this window — recompute happens
// once at the trailing edge, not per-event. This is debounce, not polling.
const DEBOUNCE_MS = 80

// G3 load governance: admission control over background recomputes —
// cross-repo concurrency budget (ONWARD_GSM_MAX_CONCURRENT_RECOMPUTES,
// default 2), foreground-yield while a user-visible getDiff runs, and the
// adaptive watcher duty-cycle floor (next watcher recompute no sooner than
// the previous one's duration after it ended; fast hosts unaffected).
const recomputeGovernor = new MirrorRecomputeGovernor({
  maxConcurrent: Math.max(1, Number(process.env.ONWARD_GSM_MAX_CONCURRENT_RECOMPUTES || '2') || 2)
})
// cwd → pending governor-retry timer. One retry chain per entry; the chain
// re-runs runRecompute which re-consults the governor.
const governorRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()

function admitKindForReason(
  reason: 'attach' | 'watcher' | 'polling' | 'focus-resync' | 'osc-switch' | 'reconcile'
): RecomputeAdmitKind {
  switch (reason) {
    case 'watcher':
    case 'polling':
      return 'watcher'
    case 'reconcile':
      return 'reconcile'
    default:
      // attach / focus-resync / osc-switch are user-driven — never governed.
      return 'user'
  }
}
// Native subscriptions live in WatcherServiceRegistry in the utility process.
// This worker owns only proxy requests; the application coordinator owns quit.

// Always-on reconcile heartbeat (parallel to the watcher; constraint H1 — runs
// in THIS worker thread, never main). The scheduler gates the real cadence
// (focused 1 s / visible 3 s); this timer just samples it every tick.
const RECONCILE_TICK_MS = 500
// A heartbeat reconcile that finds a change while the watcher has been silent
// longer than this is treated as a silently-missed watcher event (drift).
const RECONCILE_DRIFT_WINDOW_MS = 3000

// Git command timing budgets. Deadlines (kill after N ms), not intervals.
const EXEC_TIMEOUT_MS = 10_000
const MAX_STATUS_OUTPUT = 32 * 1024 * 1024
const MAX_FILE_BODY = 16 * 1024 * 1024

// Per-entry state, keyed by canonical cwd.
const entries = new Map<string, MirrorWorkerEntryCore>()
const inFlightOperations = new Set<Promise<void>>()
let shuttingDown = false

interface MirrorWatcherGroup {
  repoRoot: string
  repoRootKey: string
  entries: Set<string>
  dispose: (() => Promise<void>) | null
  health: MirrorWatcherHealth
  message: string | null
  failureKind: MirrorWatcherFailureKind | null
  failureCount: number
  consecutivePollingFailures: number
  restartTimer: NodeJS.Timeout | null
  pollTimer: NodeJS.Timeout | null
  suspendedProbeTimer: NodeJS.Timeout | null
  pollInFlight: boolean
  attachInFlight: boolean
  restartGeneration: number
  nextRetryAt: number | null
  callbackFailureInjected: boolean
}

const watcherGroups = new Map<string, MirrorWatcherGroup>()
const entryToGroupKey = new Map<string, string>()
// Per-repo remote SMB `.git/HEAD` split-brain quiet backoff deadlines (epoch ms).
// While `Date.now() < deadline`, periodic background reconcile/polling skips
// touching `.git/HEAD` so Windows SMB2's 10 s metadata cache expires cleanly.
const remoteHeadQuietUntilByRepo = new Map<string, number>()

interface RemoteStatusTimeoutBackoffState {
  consecutiveTimeouts: number
  untilMs: number
  tier: RemoteStatusTimeoutTier
}

// Per-repo remote status timeout backoff (60 s -> 180 s -> 300 s capped).
// Breaks timeout storms on mega-remote repos (e.g. 65 MiB index over SMB) for
// background reconcile/polling while keeping Fast-Meta (`repoName` + `branch`)
// intact. Explicit user refreshes (`focus-resync` / `revalidate`) clear it.
const remoteStatusTimeoutBackoffByRepo = new Map<string, RemoteStatusTimeoutBackoffState>()
const lastRemoteStatusTierByRepo = new Map<string, RemoteStatusTimeoutTier>()

function recordRemoteStatusTimeoutBackoff(
  repoRoot: string,
  nowMs: number
): { consecutiveTimeouts: number; backoffMs: number; tier: RemoteStatusTimeoutTier } | null {
  if (!isRemoteNetworkPath(repoRoot)) return null
  const repoRootKey = normaliseMirrorRepoRootKey(repoRoot)
  const prev = remoteStatusTimeoutBackoffByRepo.get(repoRootKey)
  const consecutiveTimeouts = (prev?.consecutiveTimeouts ?? 0) + 1
  const tier = lastRemoteStatusTierByRepo.get(repoRootKey) ?? prev?.tier ?? 'default'
  const backoffMs = computeRemoteStatusTimeoutBackoffMs(consecutiveTimeouts, tier, { isRemote: true })
  if (backoffMs <= 0) return null
  remoteStatusTimeoutBackoffByRepo.set(repoRootKey, {
    consecutiveTimeouts,
    untilMs: nowMs + backoffMs,
    tier
  })
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_BACKOFF, {
    repoRoot,
    reason: 'remote-status-timeout',
    tier,
    consecutiveTimeouts,
    backoffMs
  })
  return { consecutiveTimeouts, backoffMs, tier }
}

function enterRemoteHeadSplitBrainQuietBackoff(
  cwd: string,
  repoRoot: string,
  nowMs: number,
  source: 'stat-gate' | 'recompute',
  details: Record<string, unknown> = {}
): number {
  const isRemote = isRemoteNetworkPath(repoRoot)
  const quietBackoffMs = computeRemoteHeadSplitBrainBackoffMs({
    isRemote,
    splitBrainDetected: true
  })
  if (quietBackoffMs <= 0) return 0
  const repoRootKey = normaliseMirrorRepoRootKey(repoRoot)
  const quietUntilMs = nowMs + quietBackoffMs
  remoteHeadQuietUntilByRepo.set(repoRootKey, quietUntilMs)
  reconcileStatGate.clear(repoRoot)
  fastStatusEngine.clear(repoRoot)
  void headFileBodyReader.disposeRepo(repoRoot)
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_BACKOFF, {
    repoRoot,
    reason: 'remote-head-split-brain',
    source,
    quietBackoffMs,
    ...details
  })
  emit({ kind: 'remote-head-split-brain', cwd, repoRoot, quietBackoffMs })
  return quietBackoffMs
}

// Proxy ownership accounting. No watcher.node code runs in this environment.
let activeWatcherSubscriptions = 0
const pendingUnsubscribes = new Set<Promise<unknown>>()

// Track pending subscription RPCs so the cooperative computational shutdown
// still accounts for a subscribe completion arriving after its shutdown gate.
const pendingNativeWatcherOps = new Set<Promise<unknown>>()

/** Track a native watcher op from call time. NO shutdown gate — used for
 * unsubscribes, which must remain callable during teardown. */
function trackNativeWatcherOp<T>(start: () => Promise<T>): Promise<T> {
  const promise = start()
  // The tracked copy never rejects so Promise.allSettled/finally bookkeeping
  // can't produce unhandled rejections; callers keep the original promise.
  const tracked = promise.catch(() => undefined)
  pendingNativeWatcherOps.add(tracked)
  void tracked.finally(() => pendingNativeWatcherOps.delete(tracked))
  return promise
}

/** Track a native watcher op AND refuse it once shutdown has begun. The gate
 * and the binding call share one synchronous tick, closing the async-gap class
 * (e.g. the .gitignore read between the old shuttingDown check and the
 * subscribe call). Used for subscribes. */
function runGatedNativeWatcherOp<T>(label: string, start: () => Promise<T>): Promise<T> {
  if (shuttingDown) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_NATIVE_OP_REFUSED, {
      label
    })
    return Promise.reject(new Error('worker is shutting down'))
  }
  return trackNativeWatcherOp(start)
}

const autotestWatcherFailSubscribeOnce =
  process.env.ONWARD_AUTOTEST === '1' &&
  process.env.ONWARD_AUTOTEST_GSM_WATCHER_FAIL_SUBSCRIBE_ONCE === '1'
const autotestWatcherFailCallbackOnce =
  process.env.ONWARD_AUTOTEST === '1' &&
  process.env.ONWARD_AUTOTEST_GSM_WATCHER_FAIL_CALLBACK_ONCE === '1'
// Persistent SILENT failure: the watcher stays subscribed and reports no error,
// but every event it would deliver is dropped — the exact production failure
// mode (parcel-bundler/watcher#187). Exercises the always-on reconcile heartbeat
// as the only path that can still refresh the badge.
const autotestWatcherSilent =
  process.env.ONWARD_AUTOTEST === '1' &&
  process.env.ONWARD_AUTOTEST_GSM_WATCHER_SILENT === '1'
// Companion to WATCHER_SILENT: also silence the always-on reconcile heartbeat,
// leaving explicit `revalidate` / focus-resync / attach recomputes as the ONLY
// freshness sources. WATCHER_SILENT alone models "watcher dropped events, the
// heartbeat safety net still recovers"; the PAIR models "the mirror authority
// missed the change entirely" — the watcher-missed staleness class from the
// 2026-07-12 diagnostic bundle — deterministically, instead of a test racing
// the heartbeat's 1-3 s cadence. Used by the git-diff missed-watch repro group.
const autotestReconcileSilent =
  process.env.ONWARD_AUTOTEST === '1' &&
  process.env.ONWARD_AUTOTEST_GSM_RECONCILE_SILENT === '1'
let autotestSubscribeFailurePending = autotestWatcherFailSubscribeOnce

// Per-cwd MirrorState.generation counter. Bumped on every focus-resync
// (the "Refresh Changes" path) so the renderer's DiffEditor key changes
// and lifecycle resets even when underlying state is byte-identical.
// Regular FS-event-driven recomputes do NOT bump generation — they emit
// new content with the same generation, which is the correct invariant
// for "data changed but mount stays".
const mirrorGenerations = new Map<string, number>()

// Always-on reconcile state (all in this worker thread, constraint H1). The
// scheduler keys by repoRootKey so a repo runs at most one git status per cycle
// (min 1 s focused / max 3 s visible), never back-to-back.
const reconcileScheduler = new GitReconcileScheduler()
let focusedRepoRootKey: string | null = null
const lastWatcherFireAt = new Map<string, number>()
let reconcileTimer: NodeJS.Timeout | null = null

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function nextGeneration(cwd: string): number {
  const next = (mirrorGenerations.get(cwd) ?? 0) + 1
  mirrorGenerations.set(cwd, next)
  return next
}
function currentGeneration(cwd: string): number {
  // Initial state has generation = 1 (the first emit after attach).
  const value = mirrorGenerations.get(cwd)
  if (value === undefined) {
    mirrorGenerations.set(cwd, 1)
    return 1
  }
  return value
}

// File-body cache: key = `${cwd}\0${fileKey}`. Invalidated implicitly by
// statToken mismatch on next read.
const bodyCache = new Map<string, { body: MirrorFileBody; statToken: string }>()

let cachedGitExecutable: string | null | undefined

// ---------------------------------------------------------------------------
// Cross-thread messaging
// ---------------------------------------------------------------------------

function emit(message: MirrorToMainMessage): void {
  if (!parentPort) return
  try {
    parentPort.postMessage(message)
  } catch (error) {
    console.error('[git-state-mirror-worker] postMessage failed:', error)
  }
}

function log(
  level: 'info' | 'warn' | 'error',
  message: string,
  data?: Record<string, unknown>
): void {
  emit({ kind: 'log', level, message, data })
}

if (autotestWatcherFailSubscribeOnce || autotestWatcherFailCallbackOnce || autotestWatcherSilent || autotestReconcileSilent) {
  log('warn', 'autotest watcher failure injection active', {
    subscribeOnce: autotestWatcherFailSubscribeOnce,
    callbackOnce: autotestWatcherFailCallbackOnce,
    silent: autotestWatcherSilent,
    reconcileSilent: autotestReconcileSilent
  })
}

function trackOperation(label: string, promise: Promise<void>): void {
  inFlightOperations.add(promise)
  promise.catch((error) => {
    log('warn', `${label} failed`, {
      error: error instanceof Error ? error.message : String(error)
    })
  }).finally(() => {
    inFlightOperations.delete(promise)
  })
}

// ---------------------------------------------------------------------------
// Git command plumbing
// ---------------------------------------------------------------------------

function getExecEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const currentPath = env[pathKey] || ''
  const extraPaths: string[] = []

  if (platform() === 'win32') {
    extraPaths.push(
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Git\\bin',
      'C:\\Program Files (x86)\\Git\\cmd',
      'C:\\Program Files (x86)\\Git\\bin'
    )
  } else {
    extraPaths.push('/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin', '/usr/bin', '/bin')
  }

  env[pathKey] = Array.from(
    new Set([...currentPath.split(delimiter).filter(Boolean), ...extraPaths])
  ).join(delimiter)
  // Mirror git calls are read-only; disable git's opportunistic index-refresh
  // lock so `git status` never rewrites .git/index and re-triggers the watcher.
  return hardenReadonlyGitEnv(env)
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, platform() === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function resolveGitExecutable(): Promise<string | null> {
  if (cachedGitExecutable !== undefined) return cachedGitExecutable

  const candidates: string[] = []
  if (process.env.GIT_PATH) candidates.push(process.env.GIT_PATH)
  if (platform() === 'win32') {
    candidates.push(
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\bin\\git.exe'
    )
  } else {
    candidates.push('/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git', '/opt/local/bin/git', '/bin/git')
  }
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) {
      cachedGitExecutable = candidate
      return candidate
    }
  }
  try {
    await execFileAsync('git', ['--version'], { timeout: EXEC_TIMEOUT_MS, env: getExecEnv(), windowsHide: true })
    cachedGitExecutable = 'git'
    return cachedGitExecutable
  } catch {
    cachedGitExecutable = null
    return null
  }
}

const MAX_WORKER_DUBIOUS_ROOTS = 256
const workerDubiousOwnershipTracker = new DubiousOwnershipFallbackTracker({
  maxEntries: MAX_WORKER_DUBIOUS_ROOTS
})

function recordWorkerDubiousOwnership(
  rawRoot: string,
  aliases: readonly (string | null | undefined)[] = []
): void {
  workerDubiousOwnershipTracker.record(rawRoot, [
    ...aliases,
    resolveWindowsSmbUncPath(rawRoot)
  ])
}

function clearWorkerDubiousOwnership(rawRoot: string): void {
  workerDubiousOwnershipTracker.clearByTarget(rawRoot, [
    resolveWindowsSmbUncPath(rawRoot)
  ])
}

function isWorkerDubiousOwnershipRepo(repoRoot: string): boolean {
  return workerDubiousOwnershipTracker.has(repoRoot, [
    resolveWindowsSmbUncPath(repoRoot)
  ])
}

function isWorkerGitTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { killed?: boolean; signal?: string | null; code?: string | number | null }
  return classifyRepoProbeError(err) === 'timeout' || err.code === 'ETIMEDOUT'
}

async function spawnGit(
  args: string[],
  cwd: string,
  maxBuffer = MAX_STATUS_OUTPUT,
  timeoutMs = EXEC_TIMEOUT_MS
): Promise<string> {
  const exe = await resolveGitExecutable()
  if (!exe) throw new Error('git executable not found')
  const dashCPath = extractLeadingGitCPath(args)
  const targetPath = dashCPath || cwd
  const smbCompat = applyWindowsSmbReadOnlyWorktreeArgs(args, cwd)
  const execArgs = smbCompat.args
  const isReadOnlyGit = isReadOnlyGitSubcommand(execArgs)
  const isReadOnlyDiff = isReadOnlyDiffGitSubcommand(execArgs)
  const targetUnc = isReadOnlyGit
    ? (smbCompat.uncPath ?? resolveWindowsSmbUncPath(targetPath))
    : smbCompat.uncPath
  const preappliedReadOnly = isReadOnlyGit
    ? buildPreappliedDubiousReadOnlyArgs(
        workerDubiousOwnershipTracker,
        execArgs,
        [targetPath, cwd, targetUnc]
      )
    : { args: execArgs, preappliedRoot: null }
  const initialExecArgs = preappliedReadOnly.args
  try {
    const { stdout } = await execFileAsync(exe, initialExecArgs, {
      cwd,
      timeout: timeoutMs,
      env: getExecEnv(),
      maxBuffer,
      windowsHide: true
    })
    if (!preappliedReadOnly.preappliedRoot && isReadOnlyGit) {
      clearWorkerDubiousOwnership(targetPath)
    }
    return String(stdout)
  } catch (error) {
    let targetRoot: string | null = null
    let viaDiffProbe = false
    if (isDubiousOwnershipError(error) && isReadOnlyGit) {
      targetRoot = extractDubiousOwnershipPath(error) || targetUnc || targetPath
    } else if (isReadOnlyDiff && isGitDiffNotARepoError(error, execArgs)) {
      const probeArgs = dashCPath
        ? ['-C', dashCPath, 'rev-parse', '--show-toplevel']
        : ['rev-parse', '--show-toplevel']
      try {
        await execFileAsync(exe, probeArgs, {
          cwd,
          timeout: EXEC_TIMEOUT_MS,
          env: getExecEnv(),
          maxBuffer: 64 * 1024,
          windowsHide: true
        })
      } catch (probeError) {
        if (isDubiousOwnershipError(probeError)) {
          viaDiffProbe = true
          targetRoot = extractDubiousOwnershipPath(probeError) || targetUnc || targetPath
        }
      }
    }
    if (targetRoot) {
      let hardenedArgs: string[] | null = null
      try {
        hardenedArgs = buildHardenedReadOnlyGitArgs(targetRoot, execArgs)
      } catch {
        hardenedArgs = null
      }
      if (hardenedArgs) {
        const subcommand = extractGitSubcommand(execArgs)
        try {
          const { stdout } = await execFileAsync(exe, hardenedArgs, {
            cwd,
            timeout: timeoutMs,
            env: getExecEnv(),
            maxBuffer,
            windowsHide: true
          })
          recordWorkerDubiousOwnership(targetRoot, [targetPath, cwd, targetUnc])
          performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_DUBIOUS_OWNERSHIP_FALLBACK, {
            repoRoot: targetRoot.slice(0, 512),
            subcommand,
            source: 'worker-spawn',
            ok: true,
            ...(viaDiffProbe ? { viaDiffProbe: true } : {})
          })
          return String(stdout)
        } catch (retryError) {
          performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_DUBIOUS_OWNERSHIP_FALLBACK, {
            repoRoot: targetRoot.slice(0, 512),
            subcommand,
            source: 'worker-spawn',
            ok: false,
            ...(viaDiffProbe ? { viaDiffProbe: true } : {})
          })
          throw retryError
        }
      }
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// MirrorState compute
// ---------------------------------------------------------------------------

interface RepoMeta {
  isRepo: boolean
  repoRoot: string | null
  gitDir: string | null
  commonDir?: string | null
  probeState: RepoProbeState
}

// RC-2 backoff (2026-07 bundles): a cwd whose rev-parse was KILLED at the
// exec budget (hanging network volume) must not be re-probed on every
// focus/watcher/reconcile trigger — each re-probe stalls this worker for the
// full EXEC_TIMEOUT_MS. Consecutive timeouts climb the shared backoff ladder
// (30 s → 2 min → 5 min); any successful or clean-negative probe resets it.
const repoProbeTimeoutBackoff = new Map<string, { strikes: number; lastAt: number }>()
// Positive repo-meta cache: eliminates redundant per-heartbeat `git rev-parse`
// spawns by validating on-disk `.git` presence via a single `fs.stat()`.
const repoMetaCache = new GitRepoMetaCache()
// Large-ref digest cache: avoids serially opening thousands of loose ref files
// on every steady-state heartbeat while staying reactive to refs watcher events,
// branchOid moves, directory/packed-refs mtime shifts, and a 30 s fallback TTL.
const refsDigestCache = new MirrorRefsDigestCache()
// Layer 3A: persistent per-repo `git cat-file --batch` reader for `HEAD:<file>`
// reads inside `readFileBody`, eliminating short-lived `git show` child spawns.
const headFileBodyReader = new GitStateMirrorFileBodyReader({
  maxBytes: MAX_FILE_BODY,
  requestTimeoutMs: EXEC_TIMEOUT_MS,
  resolveGitExecutable,
  getEnv: getExecEnv,
  onEvent: (event) => {
    if (
      event.kind === 'batch-spawned' ||
      event.kind === 'cli-fallback' ||
      event.kind === 'oversize-aborted' ||
      (event.kind === 'batch-exited' && (event.reason === 'idle-ttl' || event.reason === 'head-missing-recycle'))
    ) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_FILE_BODY_BATCH, {
        ...event
      })
    }
  }
})
// Layer 3B: zero-spawn `fs.stat()` fast-path gate for background periodic
// `reconcile` ticks when a repo is idle and its watcher is healthy.
const reconcileStatGate = new MirrorReconcileStatGate()
// Layer 4A: in-process anchored fast-status engine (`ts-fast` + pluggable
// Phase 4B `gix-sidecar` slot + conservative CLI `git status` fallback).
const fastStatusEngine = new GitFastStatusEngine({
  runCliStatus: async (repoRoot, gitDir) => {
    const [crossRepoExcludes, strategy] = await Promise.all([
      getWindowsSmbRepoCrossLinkfileExcludes(repoRoot),
      resolveGitStatusStrategyForRepo({ repoRoot, gitDir })
    ])
    if (strategy.isRemote) {
      lastRemoteStatusTierByRepo.set(normaliseMirrorRepoRootKey(repoRoot), strategy.tier)
    }
    if (strategy.tier !== 'default') {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_REMOTE_STATUS_STRATEGY, {
        repoRoot: repoRoot.slice(0, 512),
        source: 'mirror-worker',
        tier: strategy.tier,
        untrackedMode: strategy.untrackedMode,
        timeoutMs: strategy.timeoutMs,
        indexSizeBytes: strategy.indexSizeBytes,
        retriedAfterTimeout: false
      })
    }
    const buildArgs = (untracked: 'all' | 'normal') =>
      appendGitStatusExcludePathspecs(
        buildGitStatusPorcelainArgs({
          branch: true,
          z: true,
          untracked,
          ignoreSubmodules: 'dirty'
        }),
        crossRepoExcludes
      )
    try {
      return await spawnGit(buildArgs(strategy.untrackedMode), repoRoot, MAX_STATUS_OUTPUT, strategy.timeoutMs)
    } catch (error) {
      if (isWorkerGitTimeoutError(error) && strategy.isRemote && strategy.untrackedMode === 'all') {
        const retryTimeoutMs = Math.max(strategy.timeoutMs, GIT_STATUS_LARGE_REMOTE_TIMEOUT_MS)
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_REMOTE_STATUS_STRATEGY, {
          repoRoot: repoRoot.slice(0, 512),
          source: 'mirror-worker',
          tier: strategy.tier,
          untrackedMode: 'normal',
          timeoutMs: retryTimeoutMs,
          indexSizeBytes: strategy.indexSizeBytes,
          retriedAfterTimeout: true
        })
        return await spawnGit(buildArgs('normal'), repoRoot, MAX_STATUS_OUTPUT, retryTimeoutMs)
      }
      throw error
    }
  }
})
// G2-A: single-flight status + fingerprint + refsDigest coalescer keyed by
// canonical `repoRoot` so concurrent attaches/reconciles for multiple cwds in
// the same repo execute ONE git status + fingerprint pass and fan out cleanly.
interface CoalescedRepoStatusOutcome {
  statusResult: StatusComputeResult
  changeFingerprint: MirrorChangeFingerprintResult
  refsDigest: string | undefined
  dubiousOwnershipReadOnly: boolean
}
const repoStatusCoalescer = new RepoRootStatusCoalescer<CoalescedRepoStatusOutcome>()

function resolveStatusEngineTrigger(
  reason: 'attach' | 'watcher' | 'polling' | 'focus-resync' | 'osc-switch' | 'reconcile',
  statGateTrigger: ReconcileStatGateTrigger
): { statusTrigger: StatusComputeTrigger; forceCliStatus: boolean } {
  if (statGateTrigger === 'revalidate') {
    return { statusTrigger: 'revalidate', forceCliStatus: false }
  }
  switch (reason) {
    case 'attach':
      return { statusTrigger: 'attach', forceCliStatus: false }
    case 'focus-resync':
      return { statusTrigger: 'focus-resync', forceCliStatus: true }
    case 'osc-switch':
      return { statusTrigger: 'osc-switch', forceCliStatus: false }
    case 'watcher':
      return { statusTrigger: 'watcher', forceCliStatus: false }
    case 'polling':
      return { statusTrigger: 'polling', forceCliStatus: false }
    case 'reconcile':
      return { statusTrigger: 'reconcile', forceCliStatus: false }
  }
}

const NOTABLE_STAT_GATE_BYPASS_REASONS = new Set<StatGateBypassReason>([
  'watcher-not-healthy',
  'submodules-present',
  'state-baseline-mismatch',
  'dirty-file-cap-exceeded',
  'dirty-dir-cap-exceeded',
  'ceiling-expired',
  'index-missing',
  'racy-git-index',
  'reftable-unsupported',
  'stat-probe-error'
])

function defaultStatGateTriggerForReason(
  reason: 'attach' | 'watcher' | 'polling' | 'focus-resync' | 'osc-switch' | 'reconcile'
): ReconcileStatGateTrigger {
  switch (reason) {
    case 'attach':
      return 'attach'
    case 'watcher':
      return 'watcher'
    case 'polling':
      return 'polling'
    case 'focus-resync':
      return 'focus-resync'
    case 'osc-switch':
      return 'osc-switch'
    case 'reconcile':
      return 'reconcile'
  }
}

function clearStatGateForEntry(entry: MirrorWorkerEntryCore): void {
  if (entry.state?.repoRoot) {
    reconcileStatGate.clear(entry.state.repoRoot)
  }
  if (entry.watcherGroupKey) {
    const group = watcherGroups.get(entry.watcherGroupKey)
    if (group) reconcileStatGate.clear(group.repoRoot)
  }
}

async function getRepoMeta(cwd: string, options: { force?: boolean } = {}): Promise<RepoMeta & { fromCache?: boolean }> {
  if (!options.force) {
    const cached = await repoMetaCache.getValid(cwd)
    if (cached.hit) {
      return {
        isRepo: true,
        repoRoot: cached.entry.repoRoot,
        gitDir: cached.entry.gitDir,
        probeState: 'ok',
        fromCache: true
      }
    }
    if (cached.invalidatedReason !== 'missing') {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REPO_META_CACHE, {
        cwd,
        action: 'invalidated-stat',
        reason: cached.invalidatedReason,
        isRepo: true
      })
    }
  }
  const backoff = repoProbeTimeoutBackoff.get(cwd)
  if (backoff) {
    const ttl = repoProbeBackoffTtlMs(backoff.strikes)
    const elapsed = Date.now() - backoff.lastAt
    if (elapsed < ttl) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECOMPUTE_DEFERRED, {
        cwd,
        reason: 'probe-backoff',
        retryInMs: ttl - elapsed,
        trigger: 'repo-meta'
      })
      return { isRepo: false, repoRoot: null, gitDir: null, probeState: 'timeout' }
    }
  }
  // Layer 4A zero-spawn repo discovery: resolve regular repos, subdirs, linked
  // worktrees, submodules, and non-repo cwds purely from disk before falling
  // back to CLI `git rev-parse` (for env overrides, bare/.git dirs, or FS errors).
  const discovered = await discoverGitRepoFs(cwd, { env: getExecEnv() })
  if (discovered.ok) {
    repoProbeTimeoutBackoff.delete(cwd)
    if (!discovered.isRepo) {
      repoMetaCache.delete(cwd)
      return { isRepo: false, repoRoot: null, gitDir: null, commonDir: null, probeState: 'not-repo', fromCache: false }
    }
    const populated = await repoMetaCache.populate(cwd, discovered.repoRoot, discovered.gitDir)
    if (populated) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REPO_META_CACHE, {
        cwd,
        action: options.force ? 'invalidated-forced' : 'populated',
        isRepo: true
      })
    }
    if (discovered.smbLinkfileRemap) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_SMB_LINKFILE_REMAPPED, {
        source: 'worker',
        repoRoot: discovered.repoRoot.slice(0, 512),
        projectPath: discovered.smbLinkfileRemap.projectPath,
        remainingSubpathLen: discovered.smbLinkfileRemap.remainingSubpath.length
      })
    }
    return {
      isRepo: true,
      repoRoot: discovered.repoRoot,
      gitDir: discovered.gitDir,
      commonDir: discovered.commonDir,
      probeState: 'ok',
      fromCache: false
    }
  }
  const remappedForCli = await resolveWindowsSmbRepoLinkfileTarget(cwd)
  const effectiveCliCwd = remappedForCli?.remappedPath ?? cwd
  const callerUnc = resolveWindowsSmbUncPath(effectiveCliCwd)
  try {
    const out = await spawnGit(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir'], effectiveCliCwd)
    const lines = out.trim().split(/\r?\n/)
    const isRepo = lines[0]?.trim() === 'true'
    repoProbeTimeoutBackoff.delete(cwd)
    if (!isRepo) {
      repoMetaCache.delete(cwd)
      return { isRepo: false, repoRoot: null, gitDir: null, probeState: 'not-repo' }
    }
    const repoRootRaw = lines[1]?.trim() || effectiveCliCwd
    const gitDirRaw = lines[2]?.trim() || null
    // P1-7 fix: preserve caller's mapped drive letter (`Z:/...`) when CLI
    // `rev-parse --show-toplevel` returns UNC (`//server/share/...`).
    const repoRoot = preserveWindowsMappedDrivePrefix(
      repoRootRaw.replace(/\\/g, '/'),
      effectiveCliCwd,
      callerUnc
    )
    const resolvedRawGitDir = gitDirRaw
      ? (isAbsolute(gitDirRaw) ? gitDirRaw : resolvePath(repoRootRaw, gitDirRaw)).replace(/\\/g, '/')
      : null
    const gitDir = resolvedRawGitDir
      ? preserveWindowsMappedDrivePrefix(resolvedRawGitDir, effectiveCliCwd, callerUnc)
      : null
    if (remappedForCli) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_SMB_LINKFILE_REMAPPED, {
        source: 'worker-cli',
        repoRoot: repoRoot.slice(0, 512),
        projectPath: remappedForCli.linkfile.projectPath,
        remainingSubpathLen: remappedForCli.remainingSubpath.length
      })
    }
    if (gitDir) {
      const populated = await repoMetaCache.populate(cwd, repoRoot, gitDir)
      if (populated) {
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REPO_META_CACHE, {
          cwd,
          action: options.force ? 'invalidated-forced' : 'populated',
          isRepo: true
        })
      }
    }
    return { isRepo: true, repoRoot, gitDir, probeState: 'ok', fromCache: false }
  } catch (error) {
    repoMetaCache.delete(cwd)
    const probeState = classifyRepoProbeError(error as { killed?: boolean; signal?: string | null; code?: string | number | null })
    if (probeState === 'timeout') {
      const prev = repoProbeTimeoutBackoff.get(cwd)
      repoProbeTimeoutBackoff.set(cwd, { strikes: (prev?.strikes ?? 0) + 1, lastAt: Date.now() })
    } else {
      repoProbeTimeoutBackoff.delete(cwd)
    }
    return { isRepo: false, repoRoot: null, gitDir: null, probeState }
  }
}

// Porcelain v2 parser + GitFileStatus builders live in a sibling module
// (`git-porcelain-parse.ts`) so unit tests can load them without bringing
// the worker's top-level side effects (parentPort listener + ready emit).
// Imports are kept tight to avoid pulling main-process / Electron deps
// into the worker bundle.

interface ComputeMirrorStateResult {
  skipped: boolean
  state: MirrorState
}

async function computeMirrorState(
  cwd: string,
  options: {
    reason?: MirrorRecomputeReason
    forceMetaProbe?: boolean
    forceRefsDigest?: boolean
    statGateTrigger?: ReconcileStatGateTrigger
    statusTrigger?: StatusComputeTrigger
    forceCliStatus?: boolean
    changedPathsHint?: ReadonlyArray<string>
    watcherHealth?: MirrorWatcherHealth
    priorState?: MirrorState | null
    onFastMeta?: (fastState: MirrorState, durationMs: number) => void
  } = {}
): Promise<ComputeMirrorStateResult> {
  const capturedAt = Date.now()
  const generation = currentGeneration(cwd)
  const meta = await getRepoMeta(cwd, { force: options.forceMetaProbe })

  if (!meta.isRepo || !meta.repoRoot) {
    return {
      skipped: false,
      state: {
        cwd,
        repoRoot: null,
        repoName: null,
        branch: null,
        status: null,
        files: [],
        capturedAt,
        changeFingerprint: '',
        generation,
        // RC-2: 'timeout' rides the snapshot to the renderer so Git surfaces
        // can render "probe timed out" instead of the misleading "not a repo".
        repoProbe: meta.probeState
      }
    }
  }

  const repoName = (() => {
    const parts = meta.repoRoot.replace(/[\\/]+$/, '').split(/[\\/]/)
    return parts[parts.length - 1] || null
  })()

  // G2-A Phase 1 (Fast-Meta First): on initial attach / repo switch when no
  // settled snapshot exists yet for this repoRoot, emit pure-FS identity
  // (`repoRoot`, `repoName`, `branch`, `status: null`, `statusLoading: true`)
  // immediately (< 150 ms) before slow `git status` + `change-fingerprint`
  // executes in Phase 2.
  if (
    options.onFastMeta &&
    options.reason &&
    shouldEmitFastMetaPhase1({
      priorState: options.priorState,
      nextRepoRoot: meta.repoRoot,
      reason: options.reason
    })
  ) {
    let fastBranch: string | null = null
    let fastIsDetached: boolean | undefined
    let fastBranchOid: string | null = null
    try {
      const effectiveGitDir = meta.gitDir ?? join(meta.repoRoot, '.git').replace(/\\/g, '/')
      const refs = await readGitRefsFs({
        repoRoot: meta.repoRoot,
        gitDir: effectiveGitDir,
        commonDir: meta.commonDir ?? undefined
      })
      fastBranch = refs.branch
      fastIsDetached = refs.isDetached
      fastBranchOid = refs.branchOid ?? null
    } catch {
      // Best-effort pure-FS refs read; repoRoot/repoName still emit immediately.
    }
    const fastMetaNow = Date.now()
    const fastState = buildFastMetaMirrorState({
      cwd,
      repoRoot: meta.repoRoot,
      repoName,
      branch: fastBranch,
      isDetached: fastIsDetached,
      branchOid: fastBranchOid,
      capturedAt: fastMetaNow,
      generation
    })
    options.onFastMeta(fastState, Math.max(0, fastMetaNow - capturedAt))
  }

  // Layer 3B: evaluate zero-spawn stat-gate BEFORE running status.
  // Only periodic background `reconcile` ticks on healthy idle repos may skip;
  // all other triggers / unhealthy watchers / forced refreshes short-circuit
  // pre-I/O and still capture `(statGateEpoch, preSnapshot)` so concurrent
  // mutations or mid-flight invalidations never poison the cached baseline.
  const statGateTrigger = options.statGateTrigger ?? 'manual'
  const statusTrigger = options.statusTrigger ?? 'reconcile'
  const watcherHealth = options.watcherHealth ?? 'idle'
  const isRemoteRepo = isRemoteNetworkPath(meta.repoRoot)
  const repoRootKey = normaliseMirrorRepoRootKey(meta.repoRoot)
  const remoteHeadQuietUntilMs = isRemoteRepo
    ? (remoteHeadQuietUntilByRepo.get(repoRootKey) ?? null)
    : null
  const allowDegradedRemotePolling =
    isRemoteRepo &&
    (watcherHealth === 'degraded-polling' || watcherHealth === 'recovering')
  let statGateEpoch: number | undefined
  let preSnapshot: Awaited<ReturnType<typeof reconcileStatGate.capturePreSnapshot>> = null
  if (meta.gitDir) {
    statGateEpoch = reconcileStatGate.captureEpoch(meta.repoRoot)
    const gateDecision = await reconcileStatGate.evaluate({
      repoRoot: meta.repoRoot,
      gitDir: meta.gitDir,
      trigger: statGateTrigger,
      watcherHealth,
      allowDegradedRemotePolling,
      remoteHeadSplitBrainQuietUntilMs: remoteHeadQuietUntilMs,
      priorState: options.priorState,
      force: Boolean(options.forceMetaProbe) || Boolean(options.forceRefsDigest) || !meta.fromCache
    })
    const shouldTraceGate =
      gateDecision.action === 'hit-skip' ||
      gateDecision.action === 'miss-stat-changed' ||
      (statGateTrigger === 'reconcile' &&
        gateDecision.bypassReason !== null &&
        NOTABLE_STAT_GATE_BYPASS_REASONS.has(gateDecision.bypassReason))
    if (shouldTraceGate) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_STAT_GATE, {
        repoRoot: meta.repoRoot,
        action: gateDecision.action,
        bypassReason: gateDecision.bypassReason,
        changedComponent: gateDecision.changedComponent,
        ageSinceFullStatusMs: gateDecision.ageSinceFullStatusMs,
        statCount: gateDecision.statCount,
        elapsedMs: gateDecision.elapsedMs
      })
    }
    if (gateDecision.skip && options.priorState) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_STATUS_ENGINE, {
        repoRoot: meta.repoRoot,
        engine: 'stat-gate',
        spawned: false,
        fallbackReason: null,
        reason: statusTrigger,
        durationMs: gateDecision.elapsedMs
      })
      return { skipped: true, state: options.priorState }
    }
    // Remote SMB `.git/HEAD` split-brain fast-break: if stat-gate observed an
    // unreadable/invalid `.git/HEAD` (`activeRefPath === null`) while a valid
    // branch already existed, immediately enter the 13 s quiet backoff window
    // instead of spawning CLI `git status` and re-pinning the 10 s SMB cache.
    if (
      isRemoteHeadSplitBrainSignal({
        isRemote: isRemoteRepo,
        statGateHeadInvalid: Boolean(gateDecision.snapshot?.headInvalid),
        hasKnownBranch: Boolean(options.priorState?.branch)
      }) &&
      (statGateTrigger === 'reconcile' || statGateTrigger === 'polling') &&
      !Boolean(options.forceMetaProbe || options.forceRefsDigest) &&
      options.priorState
    ) {
      enterRemoteHeadSplitBrainQuietBackoff(cwd, meta.repoRoot, Date.now(), 'stat-gate', {
        statGateHeadInvalid: true,
        trigger: statGateTrigger
      })
      return { skipped: true, state: options.priorState }
    }
    preSnapshot =
      gateDecision.snapshot ??
      (await reconcileStatGate.capturePreSnapshot({
        repoRoot: meta.repoRoot,
        gitDir: meta.gitDir
      }))
  }

  try {
    // Layer 4A + G2-A single-flight coalescing by canonical `repoRoot`:
    // evaluate status + change-fingerprint + refsDigest ONCE across concurrent
    // subscribed cwds resolving to the same repoRoot, fanning out cleanly.
    const repoRoot = meta.repoRoot
    const effectiveGitDir = meta.gitDir ?? join(repoRoot, '.git').replace(/\\/g, '/')
    const coalescedRun = await repoStatusCoalescer.run(
      {
        repoRoot,
        forceCliStatus: Boolean(options.forceCliStatus),
        forceRefsDigest: Boolean(options.forceRefsDigest),
        changedPathsHint: options.changedPathsHint
      },
      async () => {
        const statusResult = await fastStatusEngine.computeStatus({
          cwd,
          repoRoot,
          gitDir: effectiveGitDir,
          commonDir: meta.commonDir ?? undefined,
          trigger: statusTrigger,
          forceCli: Boolean(options.forceCliStatus),
          changedPathsHint: options.changedPathsHint
        })
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_STATUS_ENGINE, {
          repoRoot,
          engine: statusResult.engine,
          spawned: statusResult.spawned,
          fallbackReason: statusResult.fallbackReason ?? null,
          reason: statusTrigger,
          durationMs: statusResult.durationMs
        })
        const parsed = statusResult.parsed
        const changeFingerprint = await buildMirrorChangeFingerprintFromParsed(repoRoot, parsed, {
          stagedOids: statusResult.stagedOids
        })
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_CHANGE_FINGERPRINT, {
          repoRoot,
          fileCount: changeFingerprint.fileCount,
          statCount: changeFingerprint.statCount,
          missingCount: changeFingerprint.missingCount,
          durationMs: changeFingerprint.durationMs,
          ...(changeFingerprint.untrackedStatCapped
            ? {
                untrackedStatCapped: true,
                skippedUntrackedStatCount: changeFingerprint.skippedUntrackedStatCount ?? 0
              }
            : {})
        })
        // Spawn-free ref digest (sibling freshness signal to branchOid). Large-ref
        // repos (> 200 loose refs) reuse the cached digest on idle heartbeats after
        // cheap packed-refs + directory mtime checks and recompute immediately on
        // refs watcher events, branchOid moves, forced refreshes, or 30 s fallback.
        let refsDigest: string | undefined
        if (meta.gitDir) {
          const digestOutcome = await refsDigestCache.resolve({
            gitDir: meta.gitDir,
            branchOid: parsed.branchOid ?? null,
            force: Boolean(options.forceRefsDigest)
          })
          refsDigest = digestOutcome.digest
          if (
            digestOutcome.enteredLargeMode ||
            (!digestOutcome.cacheHit && digestOutcome.reason !== 'small-repo' && digestOutcome.reason !== 'cold')
          ) {
            performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REFS_DIGEST_CACHE, {
              repoRoot,
              action: digestOutcome.enteredLargeMode ? 'entered-large-mode' : 'recomputed',
              reason: digestOutcome.reason,
              refCount: digestOutcome.refCount,
              looseRefCount: digestOutcome.looseRefCount,
              durationMs: digestOutcome.durationMs
            })
          }
        }
        return {
          statusResult,
          changeFingerprint,
          refsDigest,
          dubiousOwnershipReadOnly: isWorkerDubiousOwnershipRepo(repoRoot)
        }
      }
    )

    if (coalescedRun.coalesced) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECOMPUTE_COALESCED, {
        cwd,
        repoRoot,
        reason: options.reason ?? statusTrigger,
        waitedMs: coalescedRun.waitedMs
      })
    }

    const { statusResult, changeFingerprint, refsDigest, dubiousOwnershipReadOnly } = coalescedRun.result
    const parsed = statusResult.parsed
    const nextState: MirrorState = {
      cwd,
      repoRoot,
      repoName,
      branch: parsed.branch,
      ...(parsed.isDetached !== undefined ? { isDetached: parsed.isDetached } : {}),
      branchOid: parsed.branchOid ?? undefined,
      refsDigest,
      ahead: parsed.ahead,
      behind: parsed.behind,
      dubiousOwnershipReadOnly: dubiousOwnershipReadOnly || undefined,
      status: parsed.status,
      statusLoading: false,
      files: coalescedRun.coalesced ? parsed.files.map((file) => ({ ...file })) : parsed.files,
      capturedAt: Date.now(),
      changeFingerprint: changeFingerprint.fingerprint,
      generation,
      repoProbe: 'ok'
    }
    const splitBrainDetected = isRemoteHeadSplitBrainSignal({
      isRemote: isRemoteRepo,
      refsReadError: Boolean(statusResult.invalidHeadDetected),
      statGateHeadInvalid: Boolean(preSnapshot?.headInvalid),
      hasKnownBranch: Boolean(options.priorState?.branch || parsed.branch)
    })
    if (isRemoteRepo) {
      remoteStatusTimeoutBackoffByRepo.delete(repoRootKey)
    }
    if (splitBrainDetected) {
      enterRemoteHeadSplitBrainQuietBackoff(cwd, repoRoot, Date.now(), 'recompute', {
        refsReadError: Boolean(statusResult.invalidHeadDetected),
        statGateHeadInvalid: Boolean(preSnapshot?.headInvalid),
        fallbackReason: statusResult.fallbackReason ?? null
      })
    } else if (isRemoteRepo && remoteHeadQuietUntilMs !== null && Date.now() >= remoteHeadQuietUntilMs) {
      remoteHeadQuietUntilByRepo.delete(repoRootKey)
    }
    if (meta.gitDir && !coalescedRun.coalesced && !splitBrainDetected) {
      const baselineResult = await reconcileStatGate.recordBaseline({
        repoRoot,
        gitDir: meta.gitDir,
        state: nextState,
        startedAt: capturedAt,
        expectedEpoch: statGateEpoch,
        preSnapshot
      })
      if (
        !baselineResult.recorded &&
        (baselineResult.reason === 'concurrent-mutation' || baselineResult.reason === 'invalidated-in-flight')
      ) {
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_STAT_GATE, {
          repoRoot,
          action: `baseline-${baselineResult.reason}`,
          bypassReason: baselineResult.reason,
          changedComponent: baselineResult.changedComponent,
          ageSinceFullStatusMs: null,
          statCount: baselineResult.statCount,
          elapsedMs: baselineResult.elapsedMs
        })
      }
    }
    return { skipped: false, state: nextState }
  } catch (error) {
    reconcileStatGate.clear(meta.repoRoot)
    fastStatusEngine.clear(meta.repoRoot)
    // Preserve pure-FS branch identity even when CLI status fails (e.g. slow
    // or restricted volume) so the terminal branch pill never blanks out.
    let fallbackBranch: string | null = null
    let fallbackIsDetached: boolean | undefined
    let fallbackBranchOid: string | undefined
    try {
      const effectiveGitDir = meta.gitDir ?? join(meta.repoRoot, '.git').replace(/\\/g, '/')
      const refs = await readGitRefsFs({
        repoRoot: meta.repoRoot,
        gitDir: effectiveGitDir,
        commonDir: meta.commonDir ?? undefined
      })
      fallbackBranch = refs.branch
      fallbackIsDetached = refs.isDetached
      fallbackBranchOid = refs.branchOid ?? undefined
    } catch {
      // Pure-FS refs read is best-effort on the error path.
    }
    const dubiousFallback = isDubiousOwnershipError(error) || isWorkerDubiousOwnershipRepo(meta.repoRoot)
    const timedOut = isWorkerGitTimeoutError(error)
    const timeoutBackoff = timedOut && isRemoteRepo
      ? recordRemoteStatusTimeoutBackoff(meta.repoRoot, Date.now())
      : null
    log('warn', 'git status failed; emitting unknown state', {
      cwd,
      ...(timedOut ? { timedOut: true } : {}),
      ...(timeoutBackoff ? { backoffMs: timeoutBackoff.backoffMs, consecutiveTimeouts: timeoutBackoff.consecutiveTimeouts } : {}),
      error: formatGitExecError(error, EXEC_TIMEOUT_MS) || String(error)
    })
    return {
      skipped: false,
      state: {
        cwd,
        repoRoot: meta.repoRoot,
        repoName,
        branch: fallbackBranch,
        ...(fallbackIsDetached !== undefined ? { isDetached: fallbackIsDetached } : {}),
        branchOid: fallbackBranchOid,
        dubiousOwnershipReadOnly: dubiousFallback || undefined,
        status: 'unknown',
        statusLoading: false,
        files: [],
        capturedAt,
        changeFingerprint: 'unknown',
        generation,
        // The repo probe itself succeeded (we have a repoRoot); only the
        // status call failed.
        repoProbe: 'ok'
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Event-driven recompute loop
// ---------------------------------------------------------------------------

function scheduleRecompute(entry: MirrorWorkerEntryCore): void {
  if (shuttingDown) return
  if (entry.debounceTimer) return
  if (entry.pendingSince === null) entry.pendingSince = Date.now()
  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = null
    entry.pendingSince = null
    const changedPathsHint = entry.pendingPaths.size > 0 ? Array.from(entry.pendingPaths) : undefined
    entry.pendingPaths.clear()
    void runRecompute(entry, 'watcher', { changedPathsHint })
  }, DEBOUNCE_MS)
}

async function runRecompute(
  entry: MirrorWorkerEntryCore,
  reason: 'attach' | 'watcher' | 'polling' | 'focus-resync' | 'osc-switch' | 'reconcile',
  options: {
    queueIfBusy?: boolean
    forceRefsDigest?: boolean
    statGateTrigger?: ReconcileStatGateTrigger
    watcherHealth?: MirrorWatcherHealth
    changedPathsHint?: string[]
  } = {}
): Promise<boolean> {
  if (shuttingDown) return false
  if (entry.detachRequested) return false
  if (entry.recomputeInFlight) {
    if (options.queueIfBusy !== false) {
      if (options.changedPathsHint) {
        for (const p of options.changedPathsHint) {
          entry.pendingPaths.add(p)
        }
      }
      entry.recomputeQueued = true
    }
    return false
  }

  // G3 admission control. A deferred recompute schedules ONE retry chain per
  // entry; the retry re-enters here and re-consults the governor (foreground
  // may still be busy, the budget may still be full, the duty-cycle floor
  // shrinks as time passes). User-driven reasons are never deferred.
  const decision = recomputeGovernor.admit(entry.cwd, admitKindForReason(reason), Date.now())
  if (!decision.admit) {
    if (options.changedPathsHint && options.changedPathsHint.length > 0) {
      for (const p of options.changedPathsHint) {
        entry.pendingPaths.add(p)
      }
    }
    if (!governorRetryTimers.has(entry.cwd)) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECOMPUTE_DEFERRED, {
        cwd: entry.cwd,
        reason: decision.reason,
        retryInMs: decision.retryInMs,
        trigger: reason
      })
      const timer = setTimeout(() => {
        governorRetryTimers.delete(entry.cwd)
        if (!shuttingDown && !entry.detachRequested) {
          let retryOptions = options
          if (reason === 'watcher' && entry.pendingPaths.size > 0) {
            const drained = Array.from(entry.pendingPaths)
            entry.pendingPaths.clear()
            retryOptions = { ...options, changedPathsHint: drained }
          } else if (entry.pendingPaths.size > 0) {
            entry.recomputeQueued = true
          }
          // Tracked: this chain can reach a watcher re-attach (focus-resync /
          // reconcile -> reattachWatcherIfBecameGit -> subscribe); shutdown
          // must be able to wait for its tail instead of racing it.
          trackOperation('governor-retry recompute', runRecompute(entry, reason, retryOptions).then(() => undefined))
        }
      }, decision.retryInMs ?? 250)
      timer.unref?.()
      governorRetryTimers.set(entry.cwd, timer)
    }
    return false
  }

  entry.recomputeInFlight = true
  const probe = startDurationProbe()
  recomputeGovernor.onStart(entry.cwd)
  const generation = beginMirrorRecompute(entry)
  let computeResult: ComputeMirrorStateResult
  const forceMetaProbe = reason === 'attach' || reason === 'focus-resync' || reason === 'osc-switch'
  const forceRefsDigest = Boolean(options.forceRefsDigest) || reason === 'attach' || reason === 'focus-resync'
  const statGateTrigger = options.statGateTrigger ?? defaultStatGateTriggerForReason(reason)
  const { statusTrigger, forceCliStatus } = resolveStatusEngineTrigger(reason, statGateTrigger)
  const watcherHealth = options.watcherHealth ?? entry.watcherHealth
  try {
    computeResult = await computeMirrorState(entry.cwd, {
      reason,
      forceMetaProbe,
      forceRefsDigest,
      statGateTrigger,
      statusTrigger,
      forceCliStatus,
      changedPathsHint: options.changedPathsHint,
      watcherHealth,
      priorState: entry.state,
      onFastMeta: (fastState, fastMetaDurationMs) => {
        if (shuttingDown || entry.detachRequested || generation !== entry.recomputeGeneration) {
          return
        }
        const fastDelta = computeMirrorDelta(entry.state, fastState)
        entry.state = fastState
        if (Object.keys(fastDelta).length <= 1) return
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_FAST_META_EMITTED, {
          cwd: entry.cwd,
          repoRoot: fastState.repoRoot,
          repoName: fastState.repoName,
          branch: fastState.branch,
          reason,
          durationMs: fastMetaDurationMs
        })
        emit({ kind: 'mirror-update', cwd: entry.cwd, state: fastState, delta: fastDelta })
      }
    })
  } catch (error) {
    log('error', 'computeMirrorState threw', {
      cwd: entry.cwd,
      error: error instanceof Error ? error.message : String(error)
    })
    recomputeGovernor.onEnd(entry.cwd, Date.now(), settleDurationProbe(probe, entry.cwd, 'recompute-failed'))
    entry.recomputeInFlight = false
    if (entry.recomputeQueued && !entry.detachRequested && !shuttingDown) {
      entry.recomputeQueued = false
      scheduleRecompute(entry)
    }
    return false
  }
  if (computeResult.skipped) {
    const durationMs = settleDurationProbe(probe, computeResult.state.repoRoot ?? entry.cwd, 'recompute-stat-gate-skip')
    recomputeGovernor.onEnd(entry.cwd, Date.now(), durationMs)
    entry.recomputeInFlight = false
    if (entry.recomputeQueued && !entry.detachRequested && !shuttingDown) {
      entry.recomputeQueued = false
      scheduleRecompute(entry)
    }
    return false
  }
  const next = computeResult.state
  const delta = finishMirrorRecomputeIfCurrent(entry, generation, next)
  const durationMs = settleDurationProbe(probe, next.repoRoot ?? entry.cwd, 'recompute')
  recomputeGovernor.onEnd(entry.cwd, Date.now(), durationMs)
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECOMPUTE_DONE, {
    cwd: entry.cwd,
    repoRoot: next.repoRoot,
    reason,
    fileCount: next.files.length,
    branch: next.branch,
    status: next.status,
    // BUG-0005 P0: the VALUES, not just the fact that they changed. The mirror
    // fanout records `deltaKeys`, so a stale-badge trace could previously prove
    // "behind changed" but never "behind changed from 3 to 0" — which is the
    // only form that settles a "the number is wrong" report. Three integers,
    // well inside the payload budget.
    ahead: next.ahead ?? null,
    behind: next.behind ?? null,
    hasUpstream: next.ahead !== undefined || next.behind !== undefined,
    durationMs,
    // RC-2 classification: distinguishes "probe answered not-a-repo" from
    // "probe was killed at the budget" in user-attached traces.
    repoProbe: next.repoProbe ?? null
  })
  entry.recomputeInFlight = false
  if (entry.recomputeQueued && !entry.detachRequested && !shuttingDown) {
    entry.recomputeQueued = false
    scheduleRecompute(entry)
  }
  // Non-git → git transition backstop (2026-07-05): a user-driven recompute
  // (focus-resync / revalidate 'reconcile') that just resolved a repoRoot for an
  // entry with no watcher attaches it. Placed HERE — not in the callers — so a
  // governor-DEFERRED reconcile still re-attaches when its retry finally re-runs
  // runRecompute with the same reason. Guarded no-op for already-watched repos.
  if (reason === 'focus-resync' || reason === 'reconcile') {
    await reattachWatcherIfBecameGit(entry)
  }
  if (!delta) return false // stale, detached, or no-op
  // Short-circuit: only emit when delta has actual fields beyond capturedAt.
  if (Object.keys(delta).length <= 1) return false
  // Diagnostic breadcrumb: a ref-only move (push/fetch) surfaced through the
  // delta. Emitted here (not in the pure computeMirrorDelta, which is unit-tested
  // without a tracer) right before the broadcast that re-keys the History cache.
  if (delta.refsDigest !== undefined) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REFS_DIGEST_CHANGED, {
      cwd: entry.cwd,
      repoRoot: next.repoRoot,
      branchOid: next.branchOid ?? null
    })
  }
  if (
    next.repoRoot &&
    (delta.branchOid !== undefined || delta.refsDigest !== undefined || delta.branch !== undefined) &&
    isRemoteNetworkPath(next.repoRoot)
  ) {
    void headFileBodyReader.disposeRepo(next.repoRoot)
  }
  emit({ kind: 'mirror-update', cwd: entry.cwd, state: next, delta })
  return true
}

function activeEntriesForGroup(group: MirrorWatcherGroup): MirrorWorkerEntryCore[] {
  const active: MirrorWorkerEntryCore[] = []
  for (const cwd of group.entries) {
    const entry = entries.get(cwd)
    if (entry && !entry.detachRequested) {
      active.push(entry)
    }
  }
  return active
}

function createWatcherGroup(repoRoot: string): MirrorWatcherGroup {
  const repoRootKey = normaliseMirrorRepoRootKey(repoRoot)
  return {
    repoRoot,
    repoRootKey,
    entries: new Set(),
    dispose: null,
    health: 'idle',
    message: null,
    failureKind: null,
    failureCount: 0,
    consecutivePollingFailures: 0,
    restartTimer: null,
    pollTimer: null,
    suspendedProbeTimer: null,
    pollInFlight: false,
    attachInFlight: false,
    restartGeneration: 0,
    nextRetryAt: null,
    callbackFailureInjected: false
  }
}

function isWatcherGroupCurrent(group: MirrorWatcherGroup): boolean {
  return !shuttingDown && group.entries.size > 0 && watcherGroups.get(group.repoRootKey) === group
}

function setTimerUnref(timer: NodeJS.Timeout): NodeJS.Timeout {
  timer.unref?.()
  return timer
}

function clearGroupRestartTimer(group: MirrorWatcherGroup): void {
  if (group.restartTimer) {
    clearTimeout(group.restartTimer)
    group.restartTimer = null
  }
  group.nextRetryAt = null
}

function clearGroupPollTimer(group: MirrorWatcherGroup): void {
  if (group.pollTimer) {
    clearInterval(group.pollTimer)
    group.pollTimer = null
  }
  group.pollInFlight = false
}

function clearGroupProbeTimer(group: MirrorWatcherGroup): void {
  if (group.suspendedProbeTimer) {
    clearInterval(group.suspendedProbeTimer)
    group.suspendedProbeTimer = null
  }
}

function buildWatcherStatus(group: MirrorWatcherGroup, cwd: string): MirrorWatcherStatus {
  const pollIntervalMs = group.pollTimer
    ? computeMirrorWatcherDegradedPollIntervalMs({ isRemote: isRemoteNetworkPath(group.repoRoot) })
    : null
  return {
    cwd,
    repoRoot: group.repoRoot,
    health: group.health,
    message: group.message,
    failureKind: group.failureKind,
    failureCount: group.failureCount,
    polling: Boolean(group.pollTimer),
    pollingIntervalMs: pollIntervalMs,
    nextRetryAt: group.nextRetryAt,
    updatedAt: Date.now()
  }
}

function emitWatcherStatus(group: MirrorWatcherGroup): void {
  for (const cwd of group.entries) {
    const status = buildWatcherStatus(group, cwd)
    const entry = entries.get(cwd)
    if (entry) {
      entry.watcherHealth = status.health
      entry.watcherFailureCount = status.failureCount
      entry.lastWatcherError = status.message
      entry.lastWatcherFailureKind = status.failureKind
      if (status.health === 'healthy') entry.lastWatcherHealthyAt = status.updatedAt
    }
    emit({ kind: 'watcher-status', status })
  }
}

function updateWatcherHealth(
  group: MirrorWatcherGroup,
  health: MirrorWatcherHealth,
  data: {
    message?: string | null
    failureKind?: MirrorWatcherFailureKind | null
  } = {}
): void {
  const prevHealth = group.health
  const prevMessage = group.message
  const prevKind = group.failureKind
  group.health = health
  if ('message' in data) group.message = data.message ?? null
  if ('failureKind' in data) group.failureKind = data.failureKind ?? null

  emitWatcherStatus(group)
  if (prevHealth !== group.health || prevMessage !== group.message || prevKind !== group.failureKind) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_STATUS_CHANGED, {
      repoRoot: group.repoRoot,
      health: group.health,
      failureKind: group.failureKind,
      failureCount: group.failureCount,
      polling: Boolean(group.pollTimer)
    })
  }
}

async function disposeGroupWatcher(group: MirrorWatcherGroup): Promise<void> {
  const dispose = group.dispose
  group.dispose = null
  if (!dispose) return
  try {
    await dispose()
  } catch (error) {
    log('warn', 'parcel-watcher unsubscribe failed', {
      repoRoot: group.repoRoot,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

function scheduleGroupRecompute(group: MirrorWatcherGroup, paths: string[]): void {
  const activeEntries = activeEntriesForGroup(group)
  for (const entry of activeEntries) {
    for (const eventPath of paths) {
      entry.pendingPaths.add(eventPath)
    }
    scheduleRecompute(entry)
  }
}

function scheduleWatcherRestart(group: MirrorWatcherGroup, failureKind: MirrorWatcherFailureKind): void {
  if (shuttingDown || group.entries.size === 0) return
  if (group.restartTimer) return
  const isRemote = isRemoteNetworkPath(group.repoRoot)
  const delayMs = computeMirrorWatcherBackoffMs(group.failureCount, { isRemote })
  const generation = group.restartGeneration + 1
  group.restartGeneration = generation
  group.nextRetryAt = Date.now() + delayMs
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_RESTART_SCHEDULED, {
    repoRoot: group.repoRoot,
    health: group.health,
    failureKind,
    failureCount: group.failureCount,
    delayMs,
    isRemote,
    polling: Boolean(group.pollTimer)
  })
  group.restartTimer = setTimerUnref(setTimeout(() => {
    group.restartTimer = null
    group.nextRetryAt = null
    if (shuttingDown || group.entries.size === 0 || group.restartGeneration !== generation) return
    // Tracked: the restart chain issues a fresh subscribe; shutdown waits for
    // its tail via inFlightOperations instead of relying on the barrier alone.
    trackOperation('watcher-restart attach', ensureWatcherForGroup(group, 'restart'))
  }, delayMs))
  emitWatcherStatus(group)
}

async function runDegradedPoll(group: MirrorWatcherGroup): Promise<void> {
  if (shuttingDown || group.entries.size === 0) return
  if (group.pollInFlight) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_POLL, {
      repoRoot: group.repoRoot,
      result: 'skip-in-flight',
      polling: true
    })
    return
  }
  group.pollInFlight = true
  const startedAt = Date.now()
  const isRemote = isRemoteNetworkPath(group.repoRoot)
  const remainingQuietMs = getRemainingRemoteHeadQuietBackoffMs(
    remoteHeadQuietUntilByRepo.get(group.repoRootKey),
    startedAt,
    isRemote
  )
  if (remainingQuietMs > 0) {
    group.pollInFlight = false
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_POLL, {
      repoRoot: group.repoRoot,
      result: 'skip-remote-head-quiet-backoff',
      remainingQuietMs,
      isRemote,
      polling: true
    })
    return
  }
  const remainingTimeoutBackoffMs = getRemainingRemoteStatusTimeoutBackoffMs(
    remoteStatusTimeoutBackoffByRepo.get(group.repoRootKey)?.untilMs,
    startedAt,
    isRemote
  )
  if (remainingTimeoutBackoffMs > 0) {
    group.pollInFlight = false
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_POLL, {
      repoRoot: group.repoRoot,
      result: 'skip-remote-status-timeout-backoff',
      remainingBackoffMs: remainingTimeoutBackoffMs,
      isRemote,
      polling: true
    })
    return
  }
  try {
    const activeEntries = activeEntriesForGroup(group)
    await Promise.all(
      activeEntries.map((entry) =>
        runRecompute(entry, 'polling', {
          queueIfBusy: false,
          watcherHealth: group.health
        })
      )
    )
    group.consecutivePollingFailures = 0
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_POLL, {
      repoRoot: group.repoRoot,
      result: 'success',
      entryCount: activeEntries.length,
      isRemote,
      durationMs: Date.now() - startedAt
    })
  } catch (error) {
    group.consecutivePollingFailures += 1
    const message = error instanceof Error ? error.message : String(error)
    log('warn', 'degraded watcher polling failed', {
      repoRoot: group.repoRoot,
      failureCount: group.consecutivePollingFailures,
      error: message
    })
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_POLL, {
      repoRoot: group.repoRoot,
      result: 'error',
      error: message,
      failureCount: group.consecutivePollingFailures,
      isRemote,
      durationMs: Date.now() - startedAt
    })
    if (group.consecutivePollingFailures >= MIRROR_WATCHER_POLLING_FAILURE_THRESHOLD) {
      updateWatcherHealth(group, 'failed', {
        message,
        failureKind: 'polling-error'
      })
      for (const cwd of group.entries) {
        emit({ kind: 'watcher-error', cwd, message })
      }
    }
  } finally {
    group.pollInFlight = false
  }
}

function startDegradedPolling(group: MirrorWatcherGroup, failureKind: MirrorWatcherFailureKind, message: string): void {
  const isRemote = isRemoteNetworkPath(group.repoRoot)
  const intervalMs = computeMirrorWatcherDegradedPollIntervalMs({ isRemote })
  const newlyStarted = !group.pollTimer
  if (!group.pollTimer) {
    group.pollTimer = setTimerUnref(setInterval(() => {
      void runDegradedPoll(group)
    }, intervalMs))
  }
  updateWatcherHealth(group, 'degraded-polling', {
    message,
    failureKind
  })
  // Only kick off an immediate degraded poll when transitioning INTO degraded
  // polling (or on local repos); repeated remote resubscribe faults must not
  // stack extra polls ahead of the 12 s remote polling interval.
  if ((newlyStarted || !isRemote) && !group.pollInFlight) {
    void runDegradedPoll(group)
  }
}

// ---------------------------------------------------------------------------
// Always-on reconcile heartbeat — parallel safety net for SILENT watcher
// failure (@parcel/watcher can stop delivering events with no error, leaving
// the badge stale). Runs in this worker thread (constraint H1); gated by
// GitReconcileScheduler so a repo polls at most once per cycle (focused 1 s /
// visible 3 s), never back-to-back.
// ---------------------------------------------------------------------------

function resolveFocusedRepoRootKey(cwd: string | null): string | null {
  if (!cwd) return null
  return entryToGroupKey.get(resolvePath(cwd)) ?? null
}

interface DurationProbe {
  wallStart: number
  monoStart: number
}

/**
 * Begin a duration measurement, sampling BOTH clocks.
 *
 * Neither clock alone is sufficient: `Date.now()` always includes suspend, and
 * whether `performance.now()` does is platform-dependent (macOS
 * `mach_absolute_time` stops across sleep, `mach_continuous_time` does not;
 * Linux `CLOCK_MONOTONIC` excludes suspend, `CLOCK_BOOTTIME` includes it). Taking
 * both and believing the smaller makes the measurement correct wherever the
 * monotonic clock does exclude suspend, and the ceiling below catches the rest.
 */
function startDurationProbe(): DurationProbe {
  return { wallStart: Date.now(), monoStart: performance.now() }
}

/**
 * Settle a probe into a duration safe to feed the adaptive schedulers, emitting
 * the diagnostic when the sample is rejected.
 *
 * The decision itself lives in the pure `sanitizeMeasuredDurationMs` so it is
 * locked by `test/unittest/git-reconcile-scheduler.test.mts`; this wrapper only
 * reads the clocks and traces the rejection.
 */
function settleDurationProbe(probe: DurationProbe, repoRoot: string, phase: string): number {
  const wallMs = Date.now() - probe.wallStart
  const monotonicMs = Math.round(performance.now() - probe.monoStart)
  const durationMs = sanitizeMeasuredDurationMs(wallMs, monotonicMs)
  // Only a REJECTION is newsworthy: durationMs === 0 while a clock claims real
  // elapsed time means the process was suspended mid-measurement.
  if (durationMs === 0 && Math.min(wallMs, monotonicMs) > MIRROR_DURATION_SANITY_CEILING_MS) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_DURATION_SUSPECT, {
      repoRoot,
      phase,
      wallMs,
      monotonicMs,
      ceilingMs: MIRROR_DURATION_SANITY_CEILING_MS
    })
  }
  return durationMs
}

async function runGroupReconcile(group: MirrorWatcherGroup, reason: ReconcileReason): Promise<void> {
  // Autotest: with the reconcile heartbeat silenced (paired with WATCHER_SILENT),
  // no AUTOMATIC path can refresh this repo — only explicit revalidate /
  // focus-resync / attach recomputes remain. Mark the scheduler cycle done so
  // the tick loop keeps its cadence bookkeeping instead of re-queueing forever.
  if (autotestReconcileSilent) {
    reconcileScheduler.onReconcileStart(group.repoRootKey)
    reconcileScheduler.onReconcileDone(group.repoRootKey, Date.now(), 0)
    return
  }
  reconcileScheduler.onReconcileStart(group.repoRootKey)
  const probe = startDurationProbe()
  let changed = false
  try {
    const statGateTrigger = toStatGateTriggerFromReconcileReason(reason)
    const results = await Promise.all(
      activeEntriesForGroup(group).map((entry) =>
        runRecompute(entry, 'reconcile', {
          queueIfBusy: false,
          statGateTrigger,
          watcherHealth: group.health
        })
      )
    )
    changed = results.some(Boolean)
  } catch (error) {
    log('warn', 'reconcile recompute failed', {
      repoRoot: group.repoRoot,
      error: error instanceof Error ? error.message : String(error)
    })
  } finally {
    // Feed the measured status duration back so the scheduler adapts the next
    // gap (Prometheus "interval > probe duration" principle). On an EDR host
    // where status takes seconds this stretches the heartbeat so it can't run
    // back-to-back; on a fast host duration×factor stays under the base, so the
    // cadence is unchanged.
    //
    // BUG-0005 R5: the sample is sanity-checked first. A measurement spanning a
    // system sleep used to be handed straight to the backoff, which read it as a
    // ~925 s status and pinned this repo's heartbeat at the 60 s ceiling right
    // after every wake. settleDurationProbe returns 0 for such a sample, and 0
    // means "no measurement" to computeEffectiveIntervalMs → base cadence.
    const durationMs = settleDurationProbe(probe, group.repoRoot, 'reconcile')
    const watcherHealthy = group.health === 'healthy'
    reconcileScheduler.onReconcileDone(group.repoRootKey, Date.now(), durationMs, {
      changed,
      watcherHealthy
    })
    // Diagnostic: surface WHEN/by-how-much the backoff engaged, so a future
    // "Diff still slow on EDR" trace shows whether the heartbeat stopped
    // saturating the spawn budget. Off the hot path (per reconcile completion,
    // only when the gap actually stretched). base picked by current focus/window state.
    const visibility = group.repoRootKey === focusedRepoRootKey ? 'focused' : 'visible'
    const baseIntervalMs =
      reconcileScheduler.computeBaseIntervalForRepo(group.repoRootKey, visibility) ??
      (group.repoRootKey === focusedRepoRootKey
        ? RECONCILE_FOCUSED_INTERVAL_MS
        : RECONCILE_VISIBLE_INTERVAL_MS)
    const nextIntervalMs = computeEffectiveIntervalMs(
      baseIntervalMs,
      durationMs,
      RECONCILE_BACKOFF_FACTOR,
      RECONCILE_MAX_BACKOFF_INTERVAL_MS
    )
    if (nextIntervalMs > baseIntervalMs) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_BACKOFF, {
        repoRoot: group.repoRoot,
        lastStatusMs: durationMs,
        baseIntervalMs,
        nextIntervalMs,
        factor: RECONCILE_BACKOFF_FACTOR
      })
    }
  }
  // Drift: a heartbeat reconcile produced a real change while the watcher had
  // been silent — the watcher silently missed the event. Make it observable so
  // a future "badge went stale" report shows the watcher, not the badge, broke.
  if (changed && (reason === 'heartbeat-focused' || reason === 'heartbeat-visible')) {
    const lastFire = lastWatcherFireAt.get(group.repoRootKey) ?? Number.NEGATIVE_INFINITY
    const sinceFire = Date.now() - lastFire
    if (sinceFire > RECONCILE_DRIFT_WINDOW_MS) {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_FOUND_DRIFT, {
        repoRoot: group.repoRoot,
        reason,
        sinceWatcherFireMs: Number.isFinite(lastFire) ? sinceFire : -1
      })
    }
  }
}

function reconcileTick(): void {
  if (shuttingDown) return
  const now = Date.now()
  // Visible repos = live watcher groups (one per repo). Feed each into the
  // scheduler with its cadence: the focused repo at 1 s, the rest at 3 s.
  const liveRepoKeys = new Set<string>()
  for (const [repoRootKey, group] of watcherGroups) {
    if (group.entries.size === 0) continue
    liveRepoKeys.add(repoRootKey)
    reconcileScheduler.setTaskState(
      repoRootKey,
      repoRootKey,
      repoRootKey === focusedRepoRootKey ? 'focused' : 'visible'
    )
  }
  // Drop scheduler entries for groups that detached (e.g. tab switched away).
  for (const repoKey of reconcileScheduler.inspect().repos) {
    if (!liveRepoKeys.has(repoKey)) reconcileScheduler.removeTask(repoKey)
  }
  const due = reconcileScheduler.tick(now)
  if (due.length === 0) return
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_RECONCILE_TICK, {
    dueCount: due.length,
    focused: focusedRepoRootKey ? 1 : 0,
    reasons: due.map((d) => d.reason)
  })
  for (const { repoKey, reason } of due) {
    const group = watcherGroups.get(repoKey)
    if (!group) {
      reconcileScheduler.removeTask(repoKey)
      continue
    }
    const isRemoteGroup = isRemoteNetworkPath(group.repoRoot)
    if (
      (reason === 'heartbeat-focused' || reason === 'heartbeat-visible') &&
      (getRemainingRemoteHeadQuietBackoffMs(
        remoteHeadQuietUntilByRepo.get(repoKey),
        now,
        isRemoteGroup
      ) > 0 ||
        getRemainingRemoteStatusTimeoutBackoffMs(
          remoteStatusTimeoutBackoffByRepo.get(repoKey)?.untilMs,
          now,
          isRemoteGroup
        ) > 0)
    ) {
      continue
    }
    trackOperation('reconcile', runGroupReconcile(group, reason))
  }
}

async function runSuspendedProbe(group: MirrorWatcherGroup): Promise<void> {
  if (shuttingDown || group.entries.size === 0) return
  const startedAt = Date.now()
  try {
    await fs.access(group.repoRoot, fsConstants.F_OK)
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_SUSPENDED_PROBE, {
      repoRoot: group.repoRoot,
      result: 'found',
      durationMs: Date.now() - startedAt
    })
    clearGroupProbeTimer(group)
    updateWatcherHealth(group, 'recovering', {
      message: null,
      failureKind: 'path-missing'
    })
    await ensureWatcherForGroup(group, 'suspended-probe')
  } catch (error) {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_SUSPENDED_PROBE, {
      repoRoot: group.repoRoot,
      result: 'missing',
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt
    })
  }
}

async function enterSuspended(group: MirrorWatcherGroup, message: string): Promise<void> {
  clearGroupRestartTimer(group)
  clearGroupPollTimer(group)
  await disposeGroupWatcher(group)
  updateWatcherHealth(group, 'suspended', {
    message,
    failureKind: 'path-missing'
  })
  if (!group.suspendedProbeTimer) {
    group.suspendedProbeTimer = setTimerUnref(setInterval(() => {
      if (shuttingDown) return
      // Tracked: a probe that finds the path back issues a fresh subscribe.
      trackOperation('suspended-probe attach', runSuspendedProbe(group))
    }, MIRROR_WATCHER_SUSPENDED_PROBE_INTERVAL_MS))
  }
}

async function handleWatcherFault(
  group: MirrorWatcherGroup,
  failureKind: MirrorWatcherFailureKind,
  error: unknown
): Promise<void> {
  if (shuttingDown || group.entries.size === 0) return
  const message = error instanceof Error ? error.message : String(error)
  group.failureCount += 1
  group.message = message
  group.failureKind = failureKind
  log('warn', 'parcel-watcher fault; starting recovery supervisor', {
    repoRoot: group.repoRoot,
    failureKind,
    failureCount: group.failureCount,
    error: message
  })
  await disposeGroupWatcher(group)

  if (failureKind === 'path-missing' || isMirrorWatcherPathMissingError(error)) {
    await enterSuspended(group, message)
    return
  }

  updateWatcherHealth(group, 'recovering', {
    message,
    failureKind
  })
  startDegradedPolling(group, failureKind, message)
  scheduleWatcherRestart(group, failureKind)
}

// Read the repo-root .gitignore and convert its directory patterns into
// parcel-watcher ignore globs. Error-safe: a missing/unreadable .gitignore
// yields no extra globs (watcher behaves exactly as before). Only the root
// .gitignore is consulted (the common case); nested .gitignores are not parsed
// in this pass — those paths still fire and recompute as before.
async function readGitignoreWatchGlobs(repoRoot: string): Promise<string[]> {
  try {
    const content = await fs.readFile(join(repoRoot, '.gitignore'), 'utf-8')
    return gitignoreToWatchIgnoreGlobs(content)
  } catch {
    return []
  }
}

async function startWatcherForGroup(group: MirrorWatcherGroup): Promise<() => Promise<void>> {
  if (shuttingDown) {
    throw new Error('worker is shutting down')
  }
  if (autotestSubscribeFailurePending) {
    autotestSubscribeFailurePending = false
    throw new Error('autotest subscribe failure')
  }
  // Suppress churning git-IGNORED directories at the watcher level. We convert
  // ONLY directory patterns (negation-immune) from the repo's .gitignore into
  // parcel ignore globs, so those paths never produce an event in the first
  // place.
  const gitignoreGlobs = await readGitignoreWatchGlobs(group.repoRoot)
  const crossExcludeSpecs = await getWindowsSmbRepoCrossExcludeSpecs(group.repoRoot)
  const linkfileIgnoreGlobs = buildCrossRepoWatcherIgnoreGlobs(crossExcludeSpecs)
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_GITIGNORE_GLOBS, {
    repoRoot: group.repoRoot,
    globCount: gitignoreGlobs.length + linkfileIgnoreGlobs.length
  })

  // Single parcel-watcher subscription covering both working tree and
  // .git/**. The callback uses classifyEventPath to drop noise (objects,
  // lockfiles, tmpfiles) and keep state-relevant paths. Routed through the
  // gated choke point: the shutdown gate and the binding call share one tick
  // (the .gitignore read above used to leave an unguarded async gap), and the
  // op is barrier-visible from call time.
  const subscription = await runGatedNativeWatcherOp('subscribe', () => parcelWatcher.subscribe(group.repoRoot, (err, events) => {
    if (shuttingDown) return
    if (err) {
      log('error', 'parcel-watcher error', {
        repoRoot: group.repoRoot,
        error: err.message
      })
      void handleWatcherFault(group, 'callback-error', err)
      return
    }
    // Autotest: simulate a SILENT watcher (subscribed, no error, but delivers
    // nothing) so the test proves the reconcile heartbeat still refreshes.
    if (autotestWatcherSilent) return
    if (group.entries.size === 0) return
    const keptPaths: string[] = []
    for (const event of events) {
      if (isRefsRelatedPath(event.path)) {
        refsDigestCache.markDirtyMatchingRepoRoot(group.repoRoot)
      }
      const classified = classifyEventPath(event.path, group.repoRoot)
      if (classified.drop) {
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_FILTERED, {
          repoRoot: group.repoRoot,
          path: event.path,
          kind: event.type,
          reason: classified.reason
        })
        continue
      }
      keptPaths.push(event.path)
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_FIRE, {
        repoRoot: group.repoRoot,
        path: event.path,
        kind: event.type
      })
    }
    if (keptPaths.length > 0) {
      // Record fast-path liveness so the reconcile heartbeat can tell a change
      // it caught from one the watcher silently missed (drift detection), and
      // reset idle decay back to active sensitivity on real filesystem activity.
      lastWatcherFireAt.set(group.repoRootKey, Date.now())
      reconcileScheduler.resetIdleDecay(group.repoRootKey)
      // Invalidate stat-gate immediately so a reconcile tick racing the 80 ms
      // debounce window cannot hit-skip and any in-flight baseline write aborts.
      reconcileStatGate.clear(group.repoRoot)
      scheduleGroupRecompute(group, keptPaths)
    }
  }, { ignore: [...MIRROR_WATCHER_IGNORE, ...gitignoreGlobs, ...linkfileIgnoreGlobs] }))

  // Subscription is live — count it for the shutdown quiesce barrier.
  activeWatcherSubscriptions += 1

  let disposed = false
  const dispose = async () => {
    // Idempotent: a group can be torn down via detach AND shutdown; only the
    // first call unsubscribes and adjusts the quiesce accounting so the counter
    // never double-decrements.
    if (disposed) return
    disposed = true
    const unsubscribePromise = trackNativeWatcherOp(() => subscription.unsubscribe())
    pendingUnsubscribes.add(unsubscribePromise)
    try {
      await unsubscribePromise
    } catch (error) {
      log('warn', 'parcel-watcher unsubscribe failed', {
        repoRoot: group.repoRoot,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      pendingUnsubscribes.delete(unsubscribePromise)
      activeWatcherSubscriptions -= 1
    }
  }

  // Shutdown may have begun while the subscribe was in flight (the gate can
  // only refuse ops that START after the flip). The compensating dispose runs
  // through the tracked-unsubscribe path so the barrier sees it too.
  if (shuttingDown) {
    await dispose()
    throw new Error('worker is shutting down')
  }
  return dispose
}

async function ensureWatcherForGroup(
  group: MirrorWatcherGroup,
  reason: 'initial' | 'restart' | 'suspended-probe' | 'reattach'
): Promise<void> {
  if (!isWatcherGroupCurrent(group) || group.attachInFlight) return
  group.attachInFlight = true
  clearGroupRestartTimer(group)
  updateWatcherHealth(group, reason === 'initial' || reason === 'reattach' ? 'attaching' : 'recovering', {
    message: group.message,
    failureKind: group.failureKind
  })
  const startedAt = Date.now()
  try {
    await fs.access(group.repoRoot, fsConstants.F_OK)
  } catch (error) {
    group.attachInFlight = false
    await handleWatcherFault(group, 'path-missing', error)
    return
  }
  if (!isWatcherGroupCurrent(group)) {
    group.attachInFlight = false
    return
  }

  try {
    const dispose = await startWatcherForGroup(group)
    if (!isWatcherGroupCurrent(group)) {
      group.attachInFlight = false
      await dispose()
      return
    }
    group.dispose = dispose
    group.attachInFlight = false
    group.failureCount = 0
    group.consecutivePollingFailures = 0
    group.message = null
    group.failureKind = null
    clearGroupPollTimer(group)
    clearGroupProbeTimer(group)
    updateWatcherHealth(group, 'healthy', {
      message: null,
      failureKind: null
    })
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_RESTART_RESULT, {
      repoRoot: group.repoRoot,
      reason,
      result: 'success',
      durationMs: Date.now() - startedAt
    })
    await Promise.all(activeEntriesForGroup(group).map((entry) => runRecompute(entry, reason === 'initial' ? 'attach' : 'watcher')))
    if (autotestWatcherFailCallbackOnce && !group.callbackFailureInjected) {
      group.callbackFailureInjected = true
      setTimerUnref(setTimeout(() => {
        if (shuttingDown || group.entries.size === 0) return
        void handleWatcherFault(group, 'callback-error', new Error('autotest callback failure'))
      }, 20))
    }
  } catch (error) {
    group.attachInFlight = false
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_RESTART_RESULT, {
      repoRoot: group.repoRoot,
      reason,
      result: 'error',
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt
    })
    await handleWatcherFault(group, 'subscribe-error', error)
  }
}

async function detachEntryFromWatcherGroup(cwd: string): Promise<void> {
  const groupKey = entryToGroupKey.get(cwd)
  if (!groupKey) return
  const group = watcherGroups.get(groupKey)
  entryToGroupKey.delete(cwd)
  if (!group) return
  group.entries.delete(cwd)
  const entry = entries.get(cwd)
  if (entry) {
    entry.watcherGroupKey = null
    entry.watcherHealth = 'detached'
  }
  if (group.entries.size > 0) {
    emitWatcherStatus(group)
    return
  }
  clearGroupRestartTimer(group)
  clearGroupPollTimer(group)
  clearGroupProbeTimer(group)
  await disposeGroupWatcher(group)
  refsDigestCache.deleteMatchingRepoRoot(group.repoRoot)
  reconcileStatGate.clear(group.repoRoot)
  fastStatusEngine.disposeRepo(group.repoRoot)
  remoteHeadQuietUntilByRepo.delete(groupKey)
  remoteStatusTimeoutBackoffByRepo.delete(groupKey)
  lastRemoteStatusTierByRepo.delete(groupKey)
  await headFileBodyReader.disposeRepo(group.repoRoot)
  watcherGroups.delete(groupKey)
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

async function handleAttachWatch(cwd: string): Promise<void> {
  if (shuttingDown) return
  let entry = entries.get(cwd)
  if (!entry) {
    entry = createMirrorWorkerEntry(cwd)
    entries.set(cwd, entry)
  }

  const transition = requestMirrorAttach(entry)
  if (transition !== 'start') {
    // Already attached or attach in flight; the original attach delivers
    // mirror-update naturally — nothing new to do here.
    return
  }

  // We own the attach. Compute initial state first so consumers receive
  // a snapshot immediately upon attach.
  try {
    await runRecompute(entry, 'attach')
  } catch (error) {
    log('warn', 'initial recompute failed during attach', {
      cwd,
      error: error instanceof Error ? error.message : String(error)
    })
  }
  if (entry.detachRequested) {
    const repoRoot = entry.state?.repoRoot ?? null
    entry.attachInFlight = false
    entries.delete(cwd)
    if (repoRoot && !watcherGroups.has(normaliseMirrorRepoRootKey(repoRoot))) {
      reconcileStatGate.clear(repoRoot)
      fastStatusEngine.disposeRepo(repoRoot)
      await headFileBodyReader.disposeRepo(repoRoot)
    }
    return
  }

  await attachWatcherForEntry(entry, 'attach')
}

/**
 * Attach the FS watcher for an entry whose current state resolves a repoRoot.
 * Extracted from `handleAttachWatch` so a non-git → git transition
 * (`git init`/`clone` inside an already-open dir) can (re)attach a watcher via
 * the same path without a full re-attach handshake. Idempotent: a no-op when
 * the entry already has a watcher group or is non-git. `origin` is diagnostic
 * ('attach' = initial attach, 'reattach' = post-recompute transition).
 */
async function attachWatcherForEntry(
  entry: MirrorWorkerEntryCore,
  origin: 'attach' | 'reattach'
): Promise<void> {
  if (entry.detachRequested || entry.watcherGroupKey) return

  const watcherRoot = resolveMirrorWatcherRoot(entry.state)
  if (!watcherRoot) {
    if (origin === 'attach') {
      log('info', 'skipping parcel-watcher for non-git cwd', { cwd: entry.cwd })
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_SKIPPED, {
        cwd: entry.cwd,
        reason: 'non-git-cwd'
      })
    }
    entry.attachInFlight = false
    if (entry.detachRequested) {
      entries.delete(entry.cwd)
    }
    return
  }
  entry.watchedRoot = watcherRoot

  const repoRootKey = normaliseMirrorRepoRootKey(watcherRoot)
  let group = watcherGroups.get(repoRootKey)
  const created = !group
  if (!group) {
    group = createWatcherGroup(watcherRoot)
    watcherGroups.set(repoRootKey, group)
  }
  group.entries.add(entry.cwd)
  entryToGroupKey.set(entry.cwd, repoRootKey)
  entry.watcherGroupKey = repoRootKey

  const result = await completeMirrorAttach(entry, async () => {
    await detachEntryFromWatcherGroup(entry.cwd)
  })
  if (result === 'detached') {
    entries.delete(entry.cwd)
    return
  }
  if (origin === 'reattach') {
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WATCHER_REATTACHED, {
      cwd: entry.cwd,
      repoRoot: watcherRoot
    })
  }
  if (created) {
    await ensureWatcherForGroup(group, origin === 'attach' ? 'initial' : 'reattach')
  } else {
    emitWatcherStatus(group)
  }
}

/**
 * After a user-driven recompute (focus-resync / revalidate), attach the watcher
 * if the cwd just transitioned non-git → git (see
 * {@link shouldReattachWatcherAfterRecompute}).
 */
async function reattachWatcherIfBecameGit(entry: MirrorWorkerEntryCore): Promise<void> {
  if (!shouldReattachWatcherAfterRecompute(entry, entry.state?.repoRoot ?? null)) return
  await attachWatcherForEntry(entry, 'reattach')
}

async function handleDetachWatch(cwd: string): Promise<void> {
  const entry = entries.get(cwd)
  if (!entry) return
  const repoRoot = entry.state?.repoRoot ?? null
  const result = await requestMirrorDetach(entry)
  if (result === 'detached' || result === 'idle') {
    entries.delete(cwd)
    repoMetaCache.delete(cwd)
    if (repoRoot && !watcherGroups.has(normaliseMirrorRepoRootKey(repoRoot))) {
      reconcileStatGate.clear(repoRoot)
      fastStatusEngine.disposeRepo(repoRoot)
      await headFileBodyReader.disposeRepo(repoRoot)
    }
    // Drop governor bookkeeping + any pending governed retry so a detached
    // repo cannot re-enter runRecompute from a stale timer.
    recomputeGovernor.removeRepo(cwd)
    const retry = governorRetryTimers.get(cwd)
    if (retry) {
      clearTimeout(retry)
      governorRetryTimers.delete(cwd)
    }
  }
}

async function handleFocusResync(cwd: string | null): Promise<void> {
  if (shuttingDown) return
  if (!cwd) return
  const entry = entries.get(cwd)
  if (!entry) return
  if (entry.watcherGroupKey) {
    reconcileScheduler.resetIdleDecay(entry.watcherGroupKey)
    remoteHeadQuietUntilByRepo.delete(entry.watcherGroupKey)
    remoteStatusTimeoutBackoffByRepo.delete(entry.watcherGroupKey)
  }
  if (entry.state?.repoRoot) {
    const repoKey = normaliseMirrorRepoRootKey(entry.state.repoRoot)
    remoteHeadQuietUntilByRepo.delete(repoKey)
    remoteStatusTimeoutBackoffByRepo.delete(repoKey)
  }
  clearStatGateForEntry(entry)
  // Event-driven nudge — user focused this terminal OR clicked Refresh
  // Changes. Force recompute immediately (skip debounce) since this is
  // a high-priority user signal. Phase 2: bump the per-cwd generation
  // counter so the renderer's DiffEditor key changes even when the
  // underlying state is byte-identical. This is the cascade that makes
  // Refresh Changes actually re-mount the full chain.
  nextGeneration(cwd)
  if (entry.debounceTimer) {
    clearTimeout(entry.debounceTimer)
    entry.debounceTimer = null
    entry.pendingSince = null
    entry.pendingPaths.clear()
  }
  // runRecompute handles the non-git → git watcher re-attach for user-driven
  // reasons (incl. a governor-deferred retry), so no explicit re-attach here.
  await runRecompute(entry, 'focus-resync', { forceRefsDigest: true })
}

/**
 * Watcher-independent revalidation (2026-07-05 spinner bundles): a Git Diff
 * open or a completed terminal git command re-checks the mirror WITHOUT the
 * focus-resync generation bump — recompute and emit only on a real delta, so an
 * unchanged repo does not force a DiffEditor re-mount on every open. Also
 * (re)attaches the watcher when the cwd became a git repo.
 */
async function handleRevalidate(cwd: string, source: string): Promise<void> {
  if (shuttingDown) return
  if (!cwd) return
  const entry = entries.get(cwd)
  if (!entry) return
  if (entry.watcherGroupKey) {
    reconcileScheduler.resetIdleDecay(entry.watcherGroupKey)
    remoteHeadQuietUntilByRepo.delete(entry.watcherGroupKey)
    remoteStatusTimeoutBackoffByRepo.delete(entry.watcherGroupKey)
  }
  if (entry.state?.repoRoot) {
    const repoKey = normaliseMirrorRepoRootKey(entry.state.repoRoot)
    remoteHeadQuietUntilByRepo.delete(repoKey)
    remoteStatusTimeoutBackoffByRepo.delete(repoKey)
  }
  clearStatGateForEntry(entry)
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_REVALIDATE, {
    cwd,
    source
  })
  // runRecompute performs the non-git → git watcher re-attach for the
  // 'reconcile' reason (incl. a governor-deferred retry) — see runRecompute.
  await runRecompute(entry, 'reconcile', { forceRefsDigest: true, statGateTrigger: 'revalidate' })
}

async function handleRequestFileBody(
  cwd: string,
  fileKey: string,
  force: boolean,
  replyId: number
): Promise<void> {
  if (shuttingDown) return
  try {
    const body = await readFileBody(cwd, fileKey, force)
    emit({ kind: 'file-body-update', replyId, body })
  } catch (error) {
    emit({
      kind: 'file-body-update',
      replyId,
      body: null,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

async function shutdownWorker(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  const startedAt = Date.now()

  if (reconcileTimer) {
    clearInterval(reconcileTimer)
    reconcileTimer = null
  }
  for (const timer of governorRetryTimers.values()) {
    clearTimeout(timer)
  }
  governorRetryTimers.clear()

  for (const entry of entries.values()) {
    try {
      await requestMirrorDetach(entry)
    } catch { /* shutdown must continue */ }
  }

  let deadlineHit = false
  const settleBounded = async (promises: Iterable<Promise<unknown>>, budgetMs: number): Promise<void> => {
    const list = Array.from(promises)
    if (list.length === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      Promise.allSettled(list),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          deadlineHit = true
          resolve()
        }, budgetMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  // Phase 1 teardown: synchronously initiate batch child disposal and clear
  // fast-status baselines before waiting on inFlightOperations so any active
  // `readFileBody` aborts immediately and in-flight status runs cannot
  // resurrect baselines or spawn late CLI fallbacks.
  fastStatusEngine.clearAll()
  void headFileBodyReader.disposeAll()

  if (inFlightOperations.size > 0) {
    await settleBounded(inFlightOperations, 100)
  }

  for (const entry of entries.values()) {
    try {
      await requestMirrorDetach(entry)
    } catch { /* shutdown must continue */ }
  }

  // Explicit group sweep: per-entry detach is the normal disposal route, but a
  // group whose entries were already removed (or that a supervisor timer was
  // about to resurrect) must not ride into teardown with a live subscription
  // or an armed timer. Clearing timers here also guarantees no supervisor
  // chain can fire between the barrier and parentPort.close().
  for (const group of watcherGroups.values()) {
    clearGroupRestartTimer(group)
    clearGroupPollTimer(group)
    clearGroupProbeTimer(group)
    try {
      await group.dispose?.()
    } catch { /* shutdown must continue */ }
    group.dispose = null
  }

  entries.clear()
  watcherGroups.clear()
  entryToGroupKey.clear()
  remoteHeadQuietUntilByRepo.clear()
  remoteStatusTimeoutBackoffByRepo.clear()
  lastRemoteStatusTierByRepo.clear()
  bodyCache.clear()
  mirrorGenerations.clear()
  repoMetaCache.clear()
  refsDigestCache.clear()
  reconcileStatGate.clearAll()
  repoStatusCoalescer.clear()
  // Phase 2 teardown: dispose Layer 4A fast-status state (and any optional
  // Phase 4B sidecar) and await bounded exit of all persistent `git cat-file
  // --batch` children so zero zombies survive exit.
  await fastStatusEngine.disposeAll()
  await headFileBodyReader.disposeAll()
  // Native teardown belongs exclusively to the utility process. Bound proxy
  // requests here so a hung utility process cannot block worker exit.
  await settleBounded([...pendingNativeWatcherOps, ...pendingUnsubscribes], 100)
  const quiesce = {
    activeSubscriptions: activeWatcherSubscriptions,
    pendingUnsubscribes: pendingUnsubscribes.size,
    pendingNativeOps: pendingNativeWatcherOps.size,
    settledMs: Date.now() - startedAt,
    deadlineHit
  }
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_SHUTDOWN_QUIESCED, quiesce)
  emit({ kind: 'shutdown-complete', quiesce })
  parentPort?.close()
}

async function readFileBody(cwd: string, fileKey: string, force: boolean): Promise<MirrorFileBody | null> {
  const entry = entries.get(cwd)
  const repoRoot = entry?.state?.repoRoot ?? cwd
  const filename = fileKey

  const absPath = isAbsolute(filename) ? filename : join(repoRoot, filename)
  let statToken = '-'
  try {
    const st = await fs.stat(absPath, { bigint: true })
    // Exclude ctime — see git-state-mirror-change-fingerprint.ts: on NTFS a
    // metadata-only touch bumps ctime without mtime, which would needlessly
    // invalidate a cached file body. mtimeNs + size + mode track real content.
    statToken = `${st.mtimeNs}:${st.size}:${st.mode}`
  } catch {
    statToken = 'missing'
  }

  const cacheKey = `${cwd}\0${fileKey}`
  if (!force) {
    const cached = bodyCache.get(cacheKey)
    if (cached && cached.statToken === statToken) {
      return cached.body
    }
  }

  let originalContent = ''
  try {
    const buf = await headFileBodyReader.readHeadFile(repoRoot, filename)
    originalContent = buf ? buf.toString('utf8') : ''
  } catch {
    originalContent = ''
  }

  let modifiedContent = ''
  let isBinary = false
  if (statToken === 'missing') {
    modifiedContent = ''
  } else {
    try {
      const buf = await fs.readFile(absPath)
      const probe = buf.subarray(0, Math.min(buf.length, 8192))
      isBinary = probe.includes(0)
      modifiedContent = isBinary ? '' : buf.toString('utf8')
    } catch {
      modifiedContent = ''
    }
  }

  const body: MirrorFileBody = {
    cwd,
    fileKey,
    filename,
    originalContent,
    modifiedContent,
    isBinary,
    statToken
  }
  bodyCache.set(cacheKey, { body, statToken })
  return body
}

// ---------------------------------------------------------------------------
// Wire-up
// ---------------------------------------------------------------------------

if (!parentPort) {
  console.error('[git-state-mirror-worker] no parentPort; refusing to start')
  process.exit(1)
}

parentPort.on('message', (msg: MainToMirrorMessage) => {
  if (isWatchReply(msg)) return
  switch (msg.kind) {
    case 'attach-watch':
      if (!shuttingDown) trackOperation('attach-watch', handleAttachWatch(msg.cwd))
      return
    case 'detach-watch':
      if (!shuttingDown) trackOperation('detach-watch', handleDetachWatch(msg.cwd))
      return
    case 'switch-cwd':
      // Terminal cwd hint; recompute belongs to the new cwd's entry if
      // anyone subscribed. attach/detach handle the subscription side —
      // here we just nudge a recompute for the new cwd's entry if it
      // exists. Still event-driven (this message IS the event).
      if (msg.newCwd) {
        const e = entries.get(msg.newCwd)
        if (e && !shuttingDown) trackOperation('switch-cwd', handleFocusResync(msg.newCwd))
      }
      return
    case 'request-file-body':
      if (!shuttingDown) trackOperation('request-file-body', handleRequestFileBody(msg.cwd, msg.fileKey, msg.force, msg.replyId))
      return
    case 'focus-resync':
      if (!shuttingDown) trackOperation('focus-resync', handleFocusResync(msg.cwd))
      return
    case 'revalidate':
      if (!shuttingDown) trackOperation('revalidate', handleRevalidate(msg.cwd, msg.source))
      return
    case 'reconcile-focus':
      // Which repo is focused (1 s cadence) vs the rest (3 s). Cheap — no git
      // work here; the heartbeat timer runs the reconcile. Mark the newly
      // focused repo dirty so a focus / activate gives an instant refresh.
      focusedRepoRootKey = resolveFocusedRepoRootKey(msg.cwd)
      if (focusedRepoRootKey) reconcileScheduler.markDirty(focusedRepoRootKey, 'activate')
      return
    case 'window-state': {
      // Main window visibility/focus transition: pause heartbeats when hidden,
      // throttle when unfocused, and immediately catch up on restore/focus.
      const transition = reconcileScheduler.setWindowState(msg.state)
      if (transition.changed) {
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_WINDOW_STATE_APPLIED, {
          prevState: transition.prevState,
          nextState: msg.state,
          markedDirtyCount: transition.markedDirtyCount
        })
        if (transition.markedDirtyCount > 0 && !shuttingDown) {
          reconcileTick()
        }
      }
      return
    }
    case 'foreground-yield': {
      // G3: mark every entry belonging to the foreground repo busy/free.
      // Matched by exact cwd AND by the entries' known repoRoot so a subdir
      // terminal / root open cover each other.
      const now = Date.now()
      let matched = 0
      for (const entry of entries.values()) {
        const entryRepoRoot = entry.state?.repoRoot ?? null
        if (entry.cwd === msg.cwd || (msg.repoRoot && entryRepoRoot === msg.repoRoot)) {
          recomputeGovernor.setForegroundBusy(entry.cwd, msg.busy, now)
          matched += 1
        }
      }
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_FOREGROUND_YIELD, {
        cwd: msg.cwd,
        repoRoot: msg.repoRoot,
        action: msg.busy ? 'start' : 'end',
        matchedEntries: matched
      })
      return
    }
    case 'shutdown':
      void shutdownWorker().catch((error) => {
        log('error', 'shutdown failed', {
          error: error instanceof Error ? error.message : String(error)
        })
        parentPort?.close()
      })
      return
    default: {
      const exhaustive: never = msg
      log('warn', 'unknown message kind', { kind: (exhaustive as { kind?: string })?.kind })
    }
  }
})

// Last-resort drain: an uncaught worker exception used to tear the env down
// with live @parcel/watcher ops in flight — the same napi_fatal_error ->
// whole-process SIGABRT as the quit-time race, but MID-SESSION and
// user-visible. Route through shutdownWorker's quiesce barrier first, capped
// so a broken barrier cannot hang a dying worker, then exit non-zero so the
// router's respawn logic sees a real failure.
let fatalDrainStarted = false
function drainThenExit(source: 'uncaughtException' | 'unhandledRejection', error: unknown): void {
  if (fatalDrainStarted) return
  fatalDrainStarted = true
  const message = error instanceof Error ? `${error.message}` : String(error)
  performanceTrace.record(PERF_TRACE_EVENT.WORKER_GIT_STATE_MIRROR_UNCAUGHT_EXCEPTION_DRAIN, {
    source,
    message: message.slice(0, 256)
  })
  log('error', `worker ${source} — draining native watcher ops before exit`, { error: message })
  const cap = delay(10_000).then(() => undefined)
  void Promise.race([shutdownWorker(), cap])
    .catch(() => undefined)
    .finally(() => process.exit(1))
}
process.on('uncaughtException', (error) => drainThenExit('uncaughtException', error))
process.on('unhandledRejection', (reason) => drainThenExit('unhandledRejection', reason))

// Announce readiness. From this point on the worker reacts to incoming
// messages and parcel-watcher events; supervisor timers are only armed
// while a watcher is recovering, polling, or suspended.
emit({ kind: 'ready' })

// Arm the always-on reconcile heartbeat (constraint H1: in this worker thread,
// never main). unref'd so it never keeps the process alive on its own; a tick
// with no visible repos returns immediately (cheap when idle).
// ONWARD_DISABLE_RECONCILE_HEARTBEAT=1 turns it off (debugging / A-B isolation).
if (process.env.ONWARD_DISABLE_RECONCILE_HEARTBEAT === '1') {
  log('warn', 'reconcile heartbeat disabled (ONWARD_DISABLE_RECONCILE_HEARTBEAT=1)')
} else {
  reconcileTimer = setInterval(reconcileTick, RECONCILE_TICK_MS)
  reconcileTimer.unref?.()
}
