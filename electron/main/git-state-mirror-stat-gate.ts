/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-spawn `fs.stat()` fast-path gate (`stat-gate`) for GitStateMirror
 * background `reconcile` heartbeats.
 *
 * Background reconcile ticks act as the always-on safety net for silent native
 * file-watcher failures (e.g. `@parcel/watcher` stopping event delivery with
 * no error). When a repo is idle and its watcher is healthy, spawning
 * `git status --porcelain=v2 -z` on every heartbeat dominates idle CPU and
 * Windows EDR process-creation overhead.
 *
 * This module gates ONLY background periodic `reconcile` ticks behind a cheap
 * zero-spawn `fs.stat()` token covering:
 *   1. `.git/index` (per-worktree `gitDir/index`)
 *   2. `.git/HEAD` (stat + content) + resolved active branch ref file +
 *      `packed-refs` (resolved through `commondir` for linked worktrees)
 *   3. Git operation sentinels (`FETCH_HEAD`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
 *      `REBASE_HEAD`), ref directories (`refs/heads`, `refs/remotes`,
 *      `refs/tags`), and config/ignore rules (`config`, `.gitignore`,
 *      `info/exclude`)
 *   4. Repo root directory + unique parent directories of previously dirty
 *      files (catches new untracked files created in root or active dirs
 *      without spawning git)
 *   5. Previously known dirty/changed working-tree files (`mtimeNs`, `size`,
 *      `mode`, existence; bounded by `maxTrackedFiles`, default 128)
 *
 * Freshness & safety invariants:
 *   - Deliberately EXCLUDES `ctime` (see `git-state-mirror-change-fingerprint.ts`)
 *     so Windows/NTFS metadata-only touches (AV/EDR scans, Search indexing) do
 *     not trigger false invalidation storms.
 *   - NEVER skips non-reconcile triggers (`attach`, `watcher`, `watcher-fire`,
 *     `polling`, `revalidate`, `focus-resync`, `osc-switch`, `window-restore`,
 *     `activate`, `tab-visible`, `manual`) or forced recomputes.
 *   - NEVER skips when watcher health is anything other than `healthy`.
 *   - Conservatively bypasses when submodules are present (via caller signal,
 *     `MirrorState.repos`, `submodulesLoading`, `isSubmoduleEntry`, or on-disk
 *     `.gitmodules`), when dirty files exceed the bounded cap, or when a
 *     reftable backend is detected.
 *   - Enforces the racy-git second-granularity guard (`now - indexMtimeMs >=
 *     racyGitGuardMs`, default 2 000 ms) so edits racing a recent `.git/index`
 *     write always fall through to real `git status`.
 *   - Enforces a hard `fullReconcileCeilingMs` (default 25 000 ms) so even a
 *     silently dead watcher mutating an unvisited deep subdirectory always
 *     converges well inside GSM-19's 40 000 ms silent-reconcile budget:
 *       * Root-level mutations (including GSM-19) invalidate immediately via
 *         `repoRoot` directory mtime on the very next reconcile tick.
 *       * Deep-subdir mutations under 15 s focused idle decay hit tick 2 at
 *         30 s with a 5 s anti-slip margin (avoiding a boundary slip to 45 s),
 *         and on active 1 s / 3 s cadence leave >= 13-15 s headroom for peak
 *         Windows/EDR `git status` spawns (~12.9 s) inside 40 s.
 *
 * Pure decision helpers are exported so `test/unittest` verifies every branch
 * deterministically without Electron or spawning git.
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { isAbsolute, join, resolve } from 'path'

import type { ReconcileReason } from './git-reconcile-scheduler'
import type { MirrorState, MirrorWatcherHealth } from './git-state-mirror-types'

/**
 * Default maximum age (ms) since the last real `git status` before the gate
 * forces a full reconcile regardless of stat-token equality.
 *
 * Chosen at 25 000 ms (rather than 30 000 ms) to preserve a 5 s anti-slip
 * margin against `RECONCILE_IDLE_DECAY_MAX_INTERVAL_MS` (15 000 ms): tick 1
 * at 15 s skips, and tick 2 around 30 s is guaranteed to fire full status
 * instead of slipping past 30 s to tick 3 at 45 s (> GSM-19's 40 000 ms
 * budget). On active 1 s / 3 s cadence it also leaves 13-15 s of headroom for
 * worst-case Windows/EDR spawns (~12.9 s).
 */
export const STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS = 25_000

/**
 * Racy-git guard window (ms). Require `now - indexMtimeMs >= 2000` so an edit
 * landing in the same timestamp quantum as a recent `.git/index` write (or a
 * future-skewed mtime) always runs real `git status`.
 */
export const STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS = 2_000

/** Bounded cap on unique dirty working-tree files covered by the stat gate. */
export const STAT_GATE_DEFAULT_MAX_TRACKED_FILES = 128

/** Bounded cap on unique dirty parent subdirectories (in addition to repoRoot). */
export const STAT_GATE_DEFAULT_MAX_TRACKED_DIRS = 128

/** Max loose active-ref file size (bytes) read inline to catch same-tick OID updates. */
const MAX_ACTIVE_REF_INLINE_BYTES = 256n

/** Cap on per-repo invalidation epoch entries before promoting to globalEpoch. */
const MAX_REPO_EPOCH_ENTRIES = 512

export type ReconcileStatGateTrigger =
  | 'reconcile'
  | 'attach'
  | 'watcher'
  | 'watcher-fire'
  | 'polling'
  | 'revalidate'
  | 'focus-resync'
  | 'osc-switch'
  | 'window-restore'
  | 'activate'
  | 'tab-visible'
  | 'manual'

export type StatGateBypassReason =
  | 'forced'
  | 'trigger-not-reconcile'
  | 'watcher-not-healthy'
  | 'no-prior-state'
  | 'invalid-prior-state'
  | 'submodules-present'
  | 'no-baseline'
  | 'state-baseline-mismatch'
  | 'dirty-file-cap-exceeded'
  | 'dirty-dir-cap-exceeded'
  | 'ceiling-expired'
  | 'index-missing'
  | 'racy-git-index'
  | 'reftable-unsupported'
  | 'stat-probe-error'

export type StatGateAction =
  | 'hit-skip'
  | 'miss-stat-changed'
  | `bypass-${StatGateBypassReason}`

export type StatGateChangedComponent =
  | 'git-dir'
  | 'index'
  | 'head'
  | 'active-ref'
  | 'packed-refs'
  | 'git-ops'
  | 'refs-dirs'
  | 'config-and-ignore'
  | 'repo-root-dir'
  | 'dirty-parent-dirs'
  | 'dirty-files'
  | 'token'

export type StatGateEntryKind = 'file' | 'dir' | 'symlink' | 'other'

export interface StatGateStatSample {
  mtimeNs: bigint
  size: bigint
  mode: bigint
  kind?: StatGateEntryKind
}

export interface RepoStatComponents {
  index: string
  head: string
  activeRef: string
  packedRefs: string
  gitOps: string
  refsDirs: string
  configAndIgnore: string
  repoRootDir: string
  dirtyParentDirs: string
  dirtyFiles: string
}

export interface RepoStatSnapshot {
  token: string
  gitDirKey: string
  commonDirKey: string
  indexMtimeMs: number | null
  hasSubmodulesOnDisk: boolean
  reftableDetected: boolean
  /** True when `.git/HEAD` was unreadable, empty, or neither a valid symref nor a 40/64-hex detached OID. */
  headInvalid?: boolean
  statCount: number
  components: RepoStatComponents
}

export interface RepoStatBaseline {
  repoRoot: string
  repoRootKey: string
  gitDir: string
  gitDirKey: string
  lastFullStatusAt: number
  changeFingerprint: string
  branchOid: string | null
  refsDigest: string | null
  trackedFiles: string[]
  trackedParentDirs: string[]
  snapshot: RepoStatSnapshot
}

export interface ReconcileStatGateDecision {
  skip: boolean
  action: StatGateAction
  bypassReason: StatGateBypassReason | null
  changedComponent: StatGateChangedComponent | null
  elapsedMs: number
  ageSinceFullStatusMs: number | null
  statCount: number
  /**
   * Stat snapshot probed during `evaluate()`, or `null` when bypassed before
   * filesystem I/O (or on probe error). Callers can pass this back into
   * `recordBaseline({ preSnapshot })` with zero extra syscalls to detect
   * concurrent mutations that land while `git status` is in flight.
   */
  snapshot: RepoStatSnapshot | null
}

export interface DecideReconcileStatGateInput {
  trigger: ReconcileStatGateTrigger
  force?: boolean
  watcherHealth: MirrorWatcherHealth
  /**
   * Opt-in for remote network drives (SMB/NFS/etc.) whose native watcher has
   * faulted into `degraded-polling` / `recovering`: permits stat-gate to protect
   * periodic `polling` and `reconcile` ticks against spawning CLI `git status`
   * when `.git/index`, `HEAD`, active ref, `packed-refs`, and tracked files are
   * unchanged (still bounded by `fullReconcileCeilingMs` and racy-git guard).
   */
  allowDegradedRemotePolling?: boolean
  /**
   * Epoch ms deadline for an active remote SMB `.git/HEAD` split-brain quiet
   * backoff window. While `now < remoteHeadSplitBrainQuietUntilMs`, periodic
   * background `reconcile`/`polling` ticks skip with zero filesystem I/O so
   * Windows SMB2's 10 s metadata cache expires cleanly.
   */
  remoteHeadSplitBrainQuietUntilMs?: number | null
  priorState: MirrorState | null | undefined
  repoRoot: string
  submoduleCount?: number
  hasSubmodulesOnDisk?: boolean
  baseline: RepoStatBaseline | null | undefined
  currentSnapshot: RepoStatSnapshot | null
  now: number
  fullReconcileCeilingMs?: number
  racyGitGuardMs?: number
  maxTrackedFiles?: number
  maxTrackedDirs?: number
  platform?: string
}

export type PreconditionCheckInput = Omit<DecideReconcileStatGateInput, 'currentSnapshot'>

export interface StatGateFsDeps {
  statPath?: (targetPath: string) => Promise<StatGateStatSample | null>
  lstatPath?: (targetPath: string) => Promise<StatGateStatSample | null>
  readTextFile?: (targetPath: string) => Promise<string | null>
}

export interface MirrorReconcileStatGateOptions {
  fullReconcileCeilingMs?: number
  racyGitGuardMs?: number
  maxTrackedFiles?: number
  maxTrackedDirs?: number
  now?: () => number
  platform?: string
  fsDeps?: StatGateFsDeps
}

export interface EvaluateReconcileStatGateInput {
  repoRoot: string
  gitDir: string
  trigger: ReconcileStatGateTrigger
  watcherHealth: MirrorWatcherHealth
  allowDegradedRemotePolling?: boolean
  remoteHeadSplitBrainQuietUntilMs?: number | null
  priorState: MirrorState | null | undefined
  force?: boolean
  submodules?: ReadonlyArray<unknown>
  submoduleCount?: number
  now?: number
}

export type RecordStatGateRejectReason =
  | StatGateBypassReason
  | 'invalidated-in-flight'
  | 'concurrent-mutation'

export interface RecordStatGateBaselineInput {
  repoRoot: string
  gitDir: string
  state: MirrorState | null | undefined
  /** Timestamp (ms) when the real `git status` started (preferred over completion time for conservative ceiling accounting). */
  startedAt?: number
  now?: number
  submodules?: ReadonlyArray<unknown>
  submoduleCount?: number
  /**
   * Optional invalidation epoch captured via `captureEpoch(repoRoot)` before
   * spawning `git status`. If `clear(repoRoot)` or `clearAll()` ran before or
   * during `recordBaseline`, storage is refused with `'invalidated-in-flight'`.
   */
  expectedEpoch?: number
  /**
   * Optional stat snapshot captured before spawning `git status` (e.g.
   * `decision.snapshot` from `evaluate()`, or `capturePreSnapshot(...)`). If
   * any repo-level stat component changed while `git status` was in flight,
   * the baseline is evicted and `'concurrent-mutation'` is returned.
   */
  preSnapshot?: RepoStatSnapshot | null
}

export interface RecordStatGateBaselineResult {
  recorded: boolean
  reason: RecordStatGateRejectReason | 'recorded'
  changedComponent: StatGateChangedComponent | null
  statCount: number
  elapsedMs: number
}

// ---------------------------------------------------------------------------
// Pure helpers & decision table
// ---------------------------------------------------------------------------

/** Normalize path separators, trailing slashes, and Windows drive/path case. */
export function normalizeStatGateRepoKey(rawPath: string, platform: string = process.platform): string {
  let normalized = rawPath.replace(/\\/g, '/')
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
    if (!normalized) {
      normalized = '/'
    } else if (/^[A-Za-z]:$/.test(normalized)) {
      normalized += '/'
    }
  }
  if (platform === 'win32') {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/**
 * Format a single filesystem stat observation into a deterministic token.
 *
 * Deliberately EXCLUDES `ctime` (`ctimeNs`/`ctimeMs`) and `atime`. On Windows
 * NTFS, background antivirus/EDR scans and Windows Search indexing bump `ctime`
 * without changing file content or `mtime`. Including `ctime` causes spurious
 * cache invalidation storms on idle repositories.
 */
export function formatStatGateEntryToken(st: StatGateStatSample | null): string {
  if (!st) return 'missing'
  return `${st.kind ?? 'entry'}:${st.mtimeNs}:${st.size}:${st.mode}`
}

/**
 * Parse `.git/HEAD` content into a normalized string and optional loose ref
 * target (`refs/...`). Rejects traversal segments and flags Git's experimental
 * reftable sentinel (`refs/heads/.invalid`).
 */
export function parseHeadRefTarget(headContent: string | null): {
  normalizedHead: string
  refTarget: string | null
  reftableDetected: boolean
} {
  if (headContent === null) {
    return { normalizedHead: 'missing', refTarget: null, reftableDetected: false }
  }
  const trimmed = headContent.trim()
  if (!trimmed) {
    return { normalizedHead: '', refTarget: null, reftableDetected: false }
  }
  if (!trimmed.startsWith('ref:')) {
    return { normalizedHead: trimmed, refTarget: null, reftableDetected: false }
  }
  const target = trimmed.slice('ref:'.length).trim()
  if (target === 'refs/heads/.invalid') {
    return { normalizedHead: `ref: ${target}`, refTarget: null, reftableDetected: true }
  }
  if (
    !target.startsWith('refs/') ||
    target.includes('\0') ||
    target.includes('\\')
  ) {
    return { normalizedHead: `ref: ${target}`, refTarget: null, reftableDetected: false }
  }
  const segments = target.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return { normalizedHead: `ref: ${target}`, refTarget: null, reftableDetected: false }
  }
  return { normalizedHead: `ref: ${target}`, refTarget: target, reftableDetected: false }
}

const DETACHED_HEAD_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/**
 * Returns true when `parseHeadRefTarget` saw an unreadable, empty, or corrupt
 * `.git/HEAD` (neither a valid `refs/...` symref, nor a valid 40/64-hex
 * detached commit OID, nor a reftable sentinel).
 */
export function isParsedHeadInvalid(parsed: ReturnType<typeof parseHeadRefTarget>): boolean {
  if (parsed.reftableDetected) return false
  if (parsed.refTarget !== null) return false
  if (!parsed.normalizedHead || parsed.normalizedHead === 'missing') return true
  return !DETACHED_HEAD_OID_RE.test(parsed.normalizedHead)
}

/** Per-worktree refs live under `gitDir`, whereas shared refs live under `commonDir`. */
export function isPerWorktreeGitRef(refTarget: string): boolean {
  return (
    refTarget.startsWith('refs/bisect/') ||
    refTarget.startsWith('refs/worktree/') ||
    refTarget.startsWith('refs/rewritten/')
  )
}

function normalizeSafeRepoRelativePath(rawPath: string | undefined): string | null {
  if (!rawPath) return null
  let norm = rawPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  if (!norm || norm.includes('\0') || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    return null
  }
  const segments = norm.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null
  }
  norm = segments.join('/')
  return norm
}

/**
 * Extract sorted unique dirty file paths and their unique non-root parent
 * directories from `MirrorState.files`.
 */
export function extractTrackedDirtyPaths(
  files: ReadonlyArray<Pick<MirrorState['files'][number], 'filename' | 'originalFilename'>>
): { files: string[]; parentDirs: string[] } {
  const fileSet = new Set<string>()
  const dirSet = new Set<string>()

  const addRelPath = (raw: string | undefined): void => {
    const safe = normalizeSafeRepoRelativePath(raw)
    if (!safe) return
    fileSet.add(safe)
    const lastSlash = safe.lastIndexOf('/')
    if (lastSlash > 0) {
      dirSet.add(safe.slice(0, lastSlash))
    }
  }

  for (const entry of files) {
    addRelPath(entry.filename)
    if (entry.originalFilename) {
      addRelPath(entry.originalFilename)
    }
  }

  return {
    files: Array.from(fileSet).sort(),
    parentDirs: Array.from(dirSet).sort()
  }
}

/** Pure check: does the repo carry any submodule signal requiring conservative bypass? */
export function hasSubmoduleSignals(input: {
  priorState?: MirrorState | null
  submoduleCount?: number
  hasSubmodulesOnDisk?: boolean
}): boolean {
  if ((input.submoduleCount ?? 0) > 0) return true
  if (input.hasSubmodulesOnDisk) return true
  const state = input.priorState
  if (!state) return false
  if (state.submodulesLoading) return true
  if (Array.isArray(state.repos) && state.repos.length > 1) return true
  if (Array.isArray(state.files) && state.files.some((f) => Boolean(f.isSubmoduleEntry))) {
    return true
  }
  return false
}

/** Pure check: is `state` a valid, non-error `MirrorState` for `repoRoot`? */
export function isValidPriorMirrorState(
  state: MirrorState | null | undefined,
  repoRoot: string,
  platform: string = process.platform
): state is MirrorState {
  if (!state) return false
  if (!state.repoRoot) return false
  if (normalizeStatGateRepoKey(state.repoRoot, platform) !== normalizeStatGateRepoKey(repoRoot, platform)) {
    return false
  }
  if (state.status === null || state.status === 'unknown') return false
  if (state.repoProbe !== undefined && state.repoProbe !== 'ok') return false
  if (typeof state.changeFingerprint !== 'string' || state.changeFingerprint.length === 0 || state.changeFingerprint === 'unknown') {
    return false
  }
  if (!Array.isArray(state.files)) return false
  return true
}

/**
 * True ONLY for periodic background heartbeat reasons from `GitReconcileScheduler`.
 * Explicit transitions (`activate` / window-restore, `tab-visible`, `watcher`, `manual`)
 * must bypass the stat-gate and run a real `git status`.
 */
export function isBackgroundHeartbeatReconcileReason(reason: ReconcileReason): boolean {
  return reason === 'heartbeat-focused' || reason === 'heartbeat-visible'
}

/** Map a `GitReconcileScheduler` reason onto the stat-gate trigger vocabulary. */
export function toStatGateTriggerFromReconcileReason(reason: ReconcileReason): ReconcileStatGateTrigger {
  switch (reason) {
    case 'heartbeat-focused':
    case 'heartbeat-visible':
      return 'reconcile'
    case 'activate':
      return 'window-restore'
    case 'tab-visible':
      return 'tab-visible'
    case 'watcher':
      return 'watcher-fire'
    case 'manual':
      return 'manual'
  }
}

/** Identify the first component that diverged between a baseline and current stat snapshot. */
export function diffStatSnapshots(
  baseline: RepoStatSnapshot,
  current: RepoStatSnapshot
): StatGateChangedComponent {
  if (baseline.gitDirKey !== current.gitDirKey || baseline.commonDirKey !== current.commonDirKey) {
    return 'git-dir'
  }
  if (baseline.components.index !== current.components.index) return 'index'
  if (baseline.components.head !== current.components.head) return 'head'
  if (baseline.components.activeRef !== current.components.activeRef) return 'active-ref'
  if (baseline.components.packedRefs !== current.components.packedRefs) return 'packed-refs'
  if (baseline.components.gitOps !== current.components.gitOps) return 'git-ops'
  if (baseline.components.refsDirs !== current.components.refsDirs) return 'refs-dirs'
  if (baseline.components.configAndIgnore !== current.components.configAndIgnore) return 'config-and-ignore'
  if (baseline.components.repoRootDir !== current.components.repoRootDir) return 'repo-root-dir'
  if (baseline.components.dirtyParentDirs !== current.components.dirtyParentDirs) return 'dirty-parent-dirs'
  if (baseline.components.dirtyFiles !== current.components.dirtyFiles) return 'dirty-files'
  return 'token'
}

/**
 * Detect whether any repo-level stat component mutated between a pre-status
 * snapshot and a post-status snapshot (TOCTOU guard for concurrent edits
 * landing while `git status` was in flight). Deliberately excludes
 * `dirtyFiles` / `dirtyParentDirs` because the tracked dirty set legitimately
 * changes when `git status` discovers newly dirty or cleaned files.
 */
export function hasConcurrentRepoMutation(
  preSnapshot: RepoStatSnapshot,
  postSnapshot: RepoStatSnapshot
): StatGateChangedComponent | null {
  if (preSnapshot.gitDirKey !== postSnapshot.gitDirKey || preSnapshot.commonDirKey !== postSnapshot.commonDirKey) {
    return 'git-dir'
  }
  if (preSnapshot.components.index !== postSnapshot.components.index) return 'index'
  if (preSnapshot.components.head !== postSnapshot.components.head) return 'head'
  if (preSnapshot.components.activeRef !== postSnapshot.components.activeRef) return 'active-ref'
  if (preSnapshot.components.packedRefs !== postSnapshot.components.packedRefs) return 'packed-refs'
  if (preSnapshot.components.gitOps !== postSnapshot.components.gitOps) return 'git-ops'
  if (preSnapshot.components.refsDirs !== postSnapshot.components.refsDirs) return 'refs-dirs'
  if (preSnapshot.components.configAndIgnore !== postSnapshot.components.configAndIgnore) return 'config-and-ignore'
  if (preSnapshot.components.repoRootDir !== postSnapshot.components.repoRootDir) return 'repo-root-dir'
  return null
}

function makeBypassDecision(
  reason: StatGateBypassReason,
  ageSinceFullStatusMs: number | null,
  statCount: number,
  snapshot: RepoStatSnapshot | null = null
): ReconcileStatGateDecision {
  return {
    skip: false,
    action: `bypass-${reason}`,
    bypassReason: reason,
    changedComponent: null,
    elapsedMs: 0,
    ageSinceFullStatusMs,
    statCount,
    snapshot
  }
}

/**
 * Pure pre-I/O check evaluating every condition that does not require probing
 * the filesystem. Returns a bypass decision if any gate fails, or `null` when
 * the caller may proceed to the zero-spawn `fs.stat()` probe.
 */
export function checkReconcileStatGatePreconditions(
  input: PreconditionCheckInput
): ReconcileStatGateDecision | null {
  const {
    trigger,
    force = false,
    watcherHealth,
    allowDegradedRemotePolling = false,
    remoteHeadSplitBrainQuietUntilMs = null,
    priorState,
    repoRoot,
    submoduleCount = 0,
    hasSubmodulesOnDisk = false,
    baseline,
    now,
    fullReconcileCeilingMs = STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS,
    maxTrackedFiles = STAT_GATE_DEFAULT_MAX_TRACKED_FILES,
    maxTrackedDirs = STAT_GATE_DEFAULT_MAX_TRACKED_DIRS,
    platform = process.platform
  } = input

  const age = baseline ? now - baseline.lastFullStatusAt : null

  if (force) return makeBypassDecision('forced', age, 0)
  // Remote SMB `.git/HEAD` split-brain quiet backoff: while inside the quiet
  // window (> 10 s SMB cache TTL), skip periodic background `reconcile` and
  // `polling` ticks BEFORE any filesystem I/O so `.git/HEAD` stays untouched
  // until Windows SMB expires its stale metadata entry.
  if (
    typeof remoteHeadSplitBrainQuietUntilMs === 'number' &&
    Number.isFinite(remoteHeadSplitBrainQuietUntilMs) &&
    now < remoteHeadSplitBrainQuietUntilMs &&
    (trigger === 'reconcile' || trigger === 'polling') &&
    priorState &&
    isValidPriorMirrorState(priorState, repoRoot, platform)
  ) {
    return {
      skip: true,
      action: 'hit-skip',
      bypassReason: null,
      changedComponent: null,
      elapsedMs: 0,
      ageSinceFullStatusMs: age,
      statCount: 0,
      snapshot: null
    }
  }
  const triggerAllowed =
    trigger === 'reconcile' ||
    (allowDegradedRemotePolling && trigger === 'polling')
  if (!triggerAllowed) return makeBypassDecision('trigger-not-reconcile', age, 0)
  const watcherHealthAllowed =
    watcherHealth === 'healthy' ||
    (allowDegradedRemotePolling &&
      (watcherHealth === 'degraded-polling' || watcherHealth === 'recovering'))
  if (!watcherHealthAllowed) return makeBypassDecision('watcher-not-healthy', age, 0)
  if (!priorState) return makeBypassDecision('no-prior-state', age, 0)
  if (!isValidPriorMirrorState(priorState, repoRoot, platform)) {
    return makeBypassDecision('invalid-prior-state', age, 0)
  }
  if (hasSubmoduleSignals({ priorState, submoduleCount, hasSubmodulesOnDisk })) {
    return makeBypassDecision('submodules-present', age, 0)
  }

  const repoRootKey = normalizeStatGateRepoKey(repoRoot, platform)
  if (!baseline || baseline.repoRootKey !== repoRootKey) {
    return makeBypassDecision('no-baseline', null, 0)
  }
  if (baseline.snapshot.hasSubmodulesOnDisk) {
    return makeBypassDecision('submodules-present', age, 0)
  }
  if (baseline.snapshot.reftableDetected) {
    return makeBypassDecision('reftable-unsupported', age, 0)
  }

  // Ensure the evaluated entry's MirrorState matches the repo baseline. When
  // multiple terminal tabs share one repoRoot, a sibling tab holding an older
  // MirrorState must not skip and remain stuck behind the repo baseline.
  const priorBranchOid = priorState.branchOid ?? null
  const priorRefsDigest = priorState.refsDigest ?? null
  if (
    baseline.changeFingerprint !== priorState.changeFingerprint ||
    baseline.branchOid !== priorBranchOid ||
    baseline.refsDigest !== priorRefsDigest
  ) {
    return makeBypassDecision('state-baseline-mismatch', age, 0)
  }

  if (baseline.trackedFiles.length > maxTrackedFiles) {
    return makeBypassDecision('dirty-file-cap-exceeded', age, 0)
  }
  if (baseline.trackedParentDirs.length > maxTrackedDirs) {
    return makeBypassDecision('dirty-dir-cap-exceeded', age, 0)
  }
  // Defense-in-depth cap check on priorState.files directly in case caller built a custom baseline.
  const extracted = extractTrackedDirtyPaths(priorState.files)
  if (extracted.files.length > maxTrackedFiles) {
    return makeBypassDecision('dirty-file-cap-exceeded', age, 0)
  }
  if (extracted.parentDirs.length > maxTrackedDirs) {
    return makeBypassDecision('dirty-dir-cap-exceeded', age, 0)
  }

  const elapsedSinceFull = now - baseline.lastFullStatusAt
  if (!(fullReconcileCeilingMs > 0) || elapsedSinceFull < 0 || elapsedSinceFull >= fullReconcileCeilingMs) {
    return makeBypassDecision('ceiling-expired', elapsedSinceFull, 0)
  }

  return null
}

/**
 * Pure decision function for the GitStateMirror background reconcile stat-gate.
 *
 * Returns `{ skip: true, action: 'hit-skip' }` ONLY when every safety,
 * freshness, submodule, racy-git, ceiling, and strict stat-token equality
 * invariant holds simultaneously.
 */
export function decideReconcileStatGate(
  input: DecideReconcileStatGateInput
): ReconcileStatGateDecision {
  const preBypass = checkReconcileStatGatePreconditions(input)
  if (preBypass) return preBypass

  // Guaranteed non-null by checkReconcileStatGatePreconditions above.
  const baseline = input.baseline as RepoStatBaseline
  const ageSinceFullStatusMs = input.now - baseline.lastFullStatusAt
  const racyGitGuardMs = input.racyGitGuardMs ?? STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS
  const current = input.currentSnapshot

  if (!current) {
    return makeBypassDecision('stat-probe-error', ageSinceFullStatusMs, 0, null)
  }

  if (current.hasSubmodulesOnDisk) {
    return makeBypassDecision('submodules-present', ageSinceFullStatusMs, current.statCount, current)
  }
  if (current.reftableDetected) {
    return makeBypassDecision('reftable-unsupported', ageSinceFullStatusMs, current.statCount, current)
  }
  if (current.indexMtimeMs === null || baseline.snapshot.indexMtimeMs === null) {
    return makeBypassDecision('index-missing', ageSinceFullStatusMs, current.statCount, current)
  }

  if (current.token !== baseline.snapshot.token) {
    return {
      skip: false,
      action: 'miss-stat-changed',
      bypassReason: null,
      changedComponent: diffStatSnapshots(baseline.snapshot, current),
      elapsedMs: 0,
      ageSinceFullStatusMs,
      statCount: current.statCount,
      snapshot: current
    }
  }

  // Racy-git guard: require `now - indexMtimeMs >= racyGitGuardMs` (default 2000 ms).
  // Under remote FS (e.g. SMB/NFS) clock skew where the server clock is ahead of
  // local wall time (`indexAgeMs < 0`), still guard near-zero skew (`|delta| <
  // racyGitGuardMs`) and the initial `racyGitGuardMs` window after the baseline
  // full status (`ageSinceFullStatusMs < racyGitGuardMs`), without permanently
  // defeating stat-gate when the server clock stays several seconds ahead.
  const indexAgeMs = input.now - current.indexMtimeMs
  const isRacyIndex =
    indexAgeMs < 0
      ? Math.abs(indexAgeMs) < racyGitGuardMs || ageSinceFullStatusMs < racyGitGuardMs
      : indexAgeMs < racyGitGuardMs
  if (isRacyIndex) {
    return makeBypassDecision('racy-git-index', ageSinceFullStatusMs, current.statCount, current)
  }

  return {
    skip: true,
    action: 'hit-skip',
    bypassReason: null,
    changedComponent: null,
    elapsedMs: 0,
    ageSinceFullStatusMs,
    statCount: current.statCount,
    snapshot: current
  }
}

// ---------------------------------------------------------------------------
// Zero-spawn filesystem stat probe
// ---------------------------------------------------------------------------

function classifyBigIntStats(st: {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  mtimeNs: bigint
  size: bigint
  mode: bigint
}): StatGateStatSample {
  const kind: StatGateEntryKind = st.isSymbolicLink()
    ? 'symlink'
    : st.isDirectory()
      ? 'dir'
      : st.isFile()
        ? 'file'
        : 'other'
  return {
    mtimeNs: st.mtimeNs,
    size: st.size,
    mode: st.mode,
    kind
  }
}

async function defaultStatPath(targetPath: string): Promise<StatGateStatSample | null> {
  try {
    const st = await fs.stat(targetPath, { bigint: true })
    return classifyBigIntStats(st)
  } catch {
    return null
  }
}

async function defaultLstatPath(targetPath: string): Promise<StatGateStatSample | null> {
  try {
    const st = await fs.lstat(targetPath, { bigint: true })
    return classifyBigIntStats(st)
  } catch {
    return null
  }
}

async function defaultReadTextFile(targetPath: string): Promise<string | null> {
  try {
    return await fs.readFile(targetPath, 'utf8')
  } catch {
    return null
  }
}

async function resolveCommonGitDir(
  gitDir: string,
  readTextFile: (targetPath: string) => Promise<string | null>
): Promise<string> {
  const raw = await readTextFile(join(gitDir, 'commondir'))
  const trimmed = raw?.trim()
  if (!trimmed) return gitDir
  return isAbsolute(trimmed) ? trimmed : resolve(gitDir, trimmed)
}

function hashTaggedPairs(pairs: ReadonlyArray<readonly [string, string]>): string {
  const hash = createHash('sha1')
  for (const [label, value] of pairs) {
    hash.update(label)
    hash.update('\0')
    hash.update(value)
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Compute a zero-spawn `fs.stat()` snapshot for a repository given its
 * `repoRoot`, resolved `gitDir`, and previously tracked dirty files / parent
 * directories.
 */
export async function probeRepoStatSnapshot(input: {
  repoRoot: string
  gitDir: string
  trackedFiles: ReadonlyArray<string>
  trackedParentDirs: ReadonlyArray<string>
  platform?: string
  fsDeps?: StatGateFsDeps
}): Promise<RepoStatSnapshot> {
  const statPath = input.fsDeps?.statPath ?? defaultStatPath
  const lstatPath = input.fsDeps?.lstatPath ?? defaultLstatPath
  const readTextFile = input.fsDeps?.readTextFile ?? defaultReadTextFile
  const platform = input.platform ?? process.platform

  const [commonDir, headContent] = await Promise.all([
    resolveCommonGitDir(input.gitDir, readTextFile),
    readTextFile(join(input.gitDir, 'HEAD'))
  ])

  const parsedHead = parseHeadRefTarget(headContent)
  const activeRefPath = parsedHead.refTarget
    ? join(isPerWorktreeGitRef(parsedHead.refTarget) ? input.gitDir : commonDir, parsedHead.refTarget)
    : null

  const [
    indexStat,
    headStat,
    activeRefStat,
    packedRefsStat,
    fetchHeadStat,
    mergeHeadStat,
    cherryPickHeadStat,
    rebaseHeadStat,
    refsHeadsDirStat,
    refsRemotesDirStat,
    refsTagsDirStat,
    gitConfigStat,
    rootGitignoreStat,
    infoExcludeStat,
    gitmodulesStat,
    repoRootStat,
    parentDirStats,
    dirtyFileStats
  ] = await Promise.all([
    statPath(join(input.gitDir, 'index')),
    statPath(join(input.gitDir, 'HEAD')),
    activeRefPath ? statPath(activeRefPath) : Promise.resolve(null),
    statPath(join(commonDir, 'packed-refs')),
    statPath(join(input.gitDir, 'FETCH_HEAD')),
    statPath(join(input.gitDir, 'MERGE_HEAD')),
    statPath(join(input.gitDir, 'CHERRY_PICK_HEAD')),
    statPath(join(input.gitDir, 'REBASE_HEAD')),
    statPath(join(commonDir, 'refs', 'heads')),
    statPath(join(commonDir, 'refs', 'remotes')),
    statPath(join(commonDir, 'refs', 'tags')),
    statPath(join(commonDir, 'config')),
    statPath(join(input.repoRoot, '.gitignore')),
    statPath(join(commonDir, 'info', 'exclude')),
    statPath(join(input.repoRoot, '.gitmodules')),
    statPath(input.repoRoot),
    Promise.all(input.trackedParentDirs.map((dir) => statPath(join(input.repoRoot, dir)))),
    Promise.all(input.trackedFiles.map((file) => lstatPath(join(input.repoRoot, file))))
  ])

  // Inline read of a small loose active-branch ref file catches same-tick
  // branch pointer updates (e.g. `git reset --soft` on coarse-mtime volumes).
  let activeRefContent = ''
  if (
    activeRefPath &&
    activeRefStat &&
    activeRefStat.kind === 'file' &&
    activeRefStat.size <= MAX_ACTIVE_REF_INLINE_BYTES
  ) {
    activeRefContent = (await readTextFile(activeRefPath))?.trim() ?? ''
  }

  const statCount =
    15 +
    (activeRefPath ? 1 : 0) +
    input.trackedParentDirs.length +
    input.trackedFiles.length

  const indexMtimeMs = indexStat ? Number(indexStat.mtimeNs / 1_000_000n) : null
  const gitDirKey = normalizeStatGateRepoKey(input.gitDir, platform)
  const commonDirKey = normalizeStatGateRepoKey(commonDir, platform)

  const components: RepoStatComponents = {
    index: formatStatGateEntryToken(indexStat),
    head: `${formatStatGateEntryToken(headStat)}|${parsedHead.normalizedHead}`,
    activeRef: `${parsedHead.refTarget ?? 'detached'}|${formatStatGateEntryToken(activeRefStat)}|${activeRefContent}`,
    packedRefs: formatStatGateEntryToken(packedRefsStat),
    gitOps: [
      formatStatGateEntryToken(fetchHeadStat),
      formatStatGateEntryToken(mergeHeadStat),
      formatStatGateEntryToken(cherryPickHeadStat),
      formatStatGateEntryToken(rebaseHeadStat)
    ].join('|'),
    refsDirs: [
      formatStatGateEntryToken(refsHeadsDirStat),
      formatStatGateEntryToken(refsRemotesDirStat),
      formatStatGateEntryToken(refsTagsDirStat)
    ].join('|'),
    configAndIgnore: [
      formatStatGateEntryToken(gitConfigStat),
      formatStatGateEntryToken(rootGitignoreStat),
      formatStatGateEntryToken(infoExcludeStat)
    ].join('|'),
    repoRootDir: formatStatGateEntryToken(repoRootStat),
    dirtyParentDirs: hashTaggedPairs(
      input.trackedParentDirs.map((dir, i) => [dir, formatStatGateEntryToken(parentDirStats[i])] as const)
    ),
    dirtyFiles: hashTaggedPairs(
      input.trackedFiles.map((file, i) => [file, formatStatGateEntryToken(dirtyFileStats[i])] as const)
    )
  }

  const token = hashTaggedPairs([
    ['gitDir', gitDirKey],
    ['commonDir', commonDirKey],
    ['index', components.index],
    ['head', components.head],
    ['activeRef', components.activeRef],
    ['packedRefs', components.packedRefs],
    ['gitOps', components.gitOps],
    ['refsDirs', components.refsDirs],
    ['configAndIgnore', components.configAndIgnore],
    ['repoRootDir', components.repoRootDir],
    ['dirtyParentDirs', components.dirtyParentDirs],
    ['dirtyFiles', components.dirtyFiles]
  ])

  return {
    token,
    gitDirKey,
    commonDirKey,
    indexMtimeMs,
    hasSubmodulesOnDisk: gitmodulesStat !== null,
    reftableDetected: parsedHead.reftableDetected,
    headInvalid: isParsedHeadInvalid(parsedHead),
    statCount,
    components
  }
}

// ---------------------------------------------------------------------------
// Stateful per-repoRoot stat-gate cache
// ---------------------------------------------------------------------------

/**
 * Stateful per-`repoRoot` zero-spawn stat-gate cache for GitStateMirror
 * background `reconcile` ticks.
 *
 * Typical worker lifecycle:
 *   1. Before spawning `git status` on a reconcile tick, call `evaluate(...)`.
 *      If `decision.skip === true`, skip the spawn and keep `entry.state`.
 *   2. Whenever a real `git status` finishes and produces a valid `MirrorState`,
 *      call `recordBaseline({ repoRoot, gitDir, state, startedAt: capturedAt })`.
 *   3. On watcher fire (optional immediate invalidation), repo detach, or
 *      worker shutdown, call `clear(repoRoot)` / `clearAll()`.
 */
export class MirrorReconcileStatGate {
  private readonly baselines = new Map<string, RepoStatBaseline>()
  // Strictly monotonic invalidation epochs so an in-flight `recordBaseline()`
  // (or `evaluate()`) can never resurrect or hit a baseline invalidated by a
  // concurrent `clear(repoRoot)` or `clearAll()`.
  private epochSeq = 0
  private globalEpoch = 0
  private readonly repoEpochs = new Map<string, number>()
  private readonly fullReconcileCeilingMs: number
  private readonly racyGitGuardMs: number
  private readonly maxTrackedFiles: number
  private readonly maxTrackedDirs: number
  private readonly nowFn: () => number
  private readonly platform: string
  private readonly fsDeps?: StatGateFsDeps

  constructor(options: MirrorReconcileStatGateOptions = {}) {
    this.fullReconcileCeilingMs = options.fullReconcileCeilingMs ?? STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS
    this.racyGitGuardMs = options.racyGitGuardMs ?? STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS
    this.maxTrackedFiles = options.maxTrackedFiles ?? STAT_GATE_DEFAULT_MAX_TRACKED_FILES
    this.maxTrackedDirs = options.maxTrackedDirs ?? STAT_GATE_DEFAULT_MAX_TRACKED_DIRS
    this.nowFn = options.now ?? (() => Date.now())
    this.platform = options.platform ?? process.platform
    this.fsDeps = options.fsDeps
  }

  private currentEpochForKey(repoRootKey: string): number {
    return Math.max(this.globalEpoch, this.repoEpochs.get(repoRootKey) ?? 0)
  }

  /**
   * Capture the current invalidation epoch for `repoRoot` before spawning a
   * real `git status`. Pass the returned number as `expectedEpoch` to
   * `recordBaseline()` so any `clear(repoRoot)` or `clearAll()` during the
   * in-flight status prevents storing a stale baseline.
   */
  captureEpoch(repoRoot: string): number {
    return this.currentEpochForKey(normalizeStatGateRepoKey(repoRoot, this.platform))
  }

  /**
   * Capture a lightweight repo-level pre-status snapshot (no dirty-file list)
   * when `evaluate()` was bypassed before I/O (e.g. cold attach or ceiling
   * expiry) and the caller wants TOCTOU concurrent-mutation protection in
   * `recordBaseline({ preSnapshot })`.
   */
  async capturePreSnapshot(input: { repoRoot: string; gitDir: string }): Promise<RepoStatSnapshot | null> {
    try {
      return await probeRepoStatSnapshot({
        repoRoot: input.repoRoot,
        gitDir: input.gitDir,
        trackedFiles: [],
        trackedParentDirs: [],
        platform: this.platform,
        fsDeps: this.fsDeps
      })
    } catch {
      return null
    }
  }

  /**
   * Evaluate whether a reconcile tick may safely skip spawning `git status`.
   * Pre-I/O bypass conditions short-circuit with zero filesystem calls.
   */
  async evaluate(input: EvaluateReconcileStatGateInput): Promise<ReconcileStatGateDecision> {
    const perfStart = performance.now()
    const now = input.now ?? this.nowFn()
    const repoRootKey = normalizeStatGateRepoKey(input.repoRoot, this.platform)
    const evalEpoch = this.currentEpochForKey(repoRootKey)
    const baseline = this.baselines.get(repoRootKey)
    const submoduleCount = Math.max(input.submoduleCount ?? 0, input.submodules?.length ?? 0)

    const preBypass = checkReconcileStatGatePreconditions({
      trigger: input.trigger,
      force: input.force,
      watcherHealth: input.watcherHealth,
      allowDegradedRemotePolling: input.allowDegradedRemotePolling,
      remoteHeadSplitBrainQuietUntilMs: input.remoteHeadSplitBrainQuietUntilMs,
      priorState: input.priorState,
      repoRoot: input.repoRoot,
      submoduleCount,
      baseline,
      now,
      fullReconcileCeilingMs: this.fullReconcileCeilingMs,
      maxTrackedFiles: this.maxTrackedFiles,
      maxTrackedDirs: this.maxTrackedDirs,
      platform: this.platform
    })
    if (preBypass) {
      return {
        ...preBypass,
        elapsedMs: Math.max(0, Math.round(performance.now() - perfStart))
      }
    }

    // Guaranteed present after checkReconcileStatGatePreconditions passes.
    const activeBaseline = baseline as RepoStatBaseline
    let currentSnapshot: RepoStatSnapshot | null = null
    try {
      currentSnapshot = await probeRepoStatSnapshot({
        repoRoot: input.repoRoot,
        gitDir: input.gitDir,
        trackedFiles: activeBaseline.trackedFiles,
        trackedParentDirs: activeBaseline.trackedParentDirs,
        platform: this.platform,
        fsDeps: this.fsDeps
      })
    } catch {
      currentSnapshot = null
    }

    // If `clear(repoRoot)` or `clearAll()` fired while the stat probe was in
    // flight, never return `hit-skip` against the invalidated baseline.
    if (this.currentEpochForKey(repoRootKey) !== evalEpoch) {
      return {
        ...makeBypassDecision('no-baseline', null, currentSnapshot?.statCount ?? 0, currentSnapshot),
        elapsedMs: Math.max(0, Math.round(performance.now() - perfStart))
      }
    }

    const decision = decideReconcileStatGate({
      trigger: input.trigger,
      force: input.force,
      watcherHealth: input.watcherHealth,
      allowDegradedRemotePolling: input.allowDegradedRemotePolling,
      remoteHeadSplitBrainQuietUntilMs: input.remoteHeadSplitBrainQuietUntilMs,
      priorState: input.priorState,
      repoRoot: input.repoRoot,
      submoduleCount,
      baseline: activeBaseline,
      currentSnapshot,
      now,
      fullReconcileCeilingMs: this.fullReconcileCeilingMs,
      racyGitGuardMs: this.racyGitGuardMs,
      maxTrackedFiles: this.maxTrackedFiles,
      maxTrackedDirs: this.maxTrackedDirs,
      platform: this.platform
    })

    return {
      ...decision,
      elapsedMs: Math.max(0, Math.round(performance.now() - perfStart))
    }
  }

  /**
   * Record (or replace) the baseline stat token for `repoRoot` immediately
   * after a real `git status` completes. Clears any stale baseline when the
   * new state is invalid, has submodules, exceeds the dirty-file cap, lacks
   * `.git/index`, uses an unsupported ref backend, was invalidated in flight
   * via `clear()`/`clearAll()`, or observed a concurrent repo mutation between
   * `preSnapshot` and post-status probe.
   */
  async recordBaseline(input: RecordStatGateBaselineInput): Promise<RecordStatGateBaselineResult> {
    const perfStart = performance.now()
    const elapsed = () => Math.max(0, Math.round(performance.now() - perfStart))
    const repoRootKey = normalizeStatGateRepoKey(input.repoRoot, this.platform)
    const startEpoch = this.currentEpochForKey(repoRootKey)
    const expectedEpoch = input.expectedEpoch ?? startEpoch
    const submoduleCount = Math.max(input.submoduleCount ?? 0, input.submodules?.length ?? 0)

    if (input.expectedEpoch !== undefined && input.expectedEpoch !== startEpoch) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'invalidated-in-flight', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }

    if (!input.state) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'no-prior-state', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }
    if (!isValidPriorMirrorState(input.state, input.repoRoot, this.platform)) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'invalid-prior-state', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }
    if (hasSubmoduleSignals({ priorState: input.state, submoduleCount })) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'submodules-present', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }

    const extracted = extractTrackedDirtyPaths(input.state.files)
    if (extracted.files.length > this.maxTrackedFiles) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'dirty-file-cap-exceeded', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }
    if (extracted.parentDirs.length > this.maxTrackedDirs) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'dirty-dir-cap-exceeded', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }

    let snapshot: RepoStatSnapshot
    try {
      snapshot = await probeRepoStatSnapshot({
        repoRoot: input.repoRoot,
        gitDir: input.gitDir,
        trackedFiles: extracted.files,
        trackedParentDirs: extracted.parentDirs,
        platform: this.platform,
        fsDeps: this.fsDeps
      })
    } catch {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'stat-probe-error', changedComponent: null, statCount: 0, elapsedMs: elapsed() }
    }

    // Re-check epoch after async stat probe so a `clear(repoRoot)` or `clearAll()`
    // arriving mid-probe cannot be overwritten by this stale baseline.
    if (this.currentEpochForKey(repoRootKey) !== expectedEpoch) {
      this.baselines.delete(repoRootKey)
      return {
        recorded: false,
        reason: 'invalidated-in-flight',
        changedComponent: null,
        statCount: snapshot.statCount,
        elapsedMs: elapsed()
      }
    }

    if (snapshot.hasSubmodulesOnDisk) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'submodules-present', changedComponent: null, statCount: snapshot.statCount, elapsedMs: elapsed() }
    }
    if (snapshot.reftableDetected) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'reftable-unsupported', changedComponent: null, statCount: snapshot.statCount, elapsedMs: elapsed() }
    }
    if (snapshot.indexMtimeMs === null) {
      this.baselines.delete(repoRootKey)
      return { recorded: false, reason: 'index-missing', changedComponent: null, statCount: snapshot.statCount, elapsedMs: elapsed() }
    }

    // TOCTOU freshness guard: if a repo-level component changed while the real
    // `git status` was running (e.g. silent-watcher root file creation), refuse
    // to cache the post-edit stat token alongside the potentially pre-edit state.
    if (input.preSnapshot) {
      const concurrentChange = hasConcurrentRepoMutation(input.preSnapshot, snapshot)
      if (concurrentChange !== null) {
        this.baselines.delete(repoRootKey)
        return {
          recorded: false,
          reason: 'concurrent-mutation',
          changedComponent: concurrentChange,
          statCount: snapshot.statCount,
          elapsedMs: elapsed()
        }
      }
    }

    const lastFullStatusAt = input.startedAt ?? input.now ?? this.nowFn()
    this.baselines.set(repoRootKey, {
      repoRoot: input.repoRoot,
      repoRootKey,
      gitDir: input.gitDir,
      gitDirKey: snapshot.gitDirKey,
      lastFullStatusAt,
      changeFingerprint: input.state.changeFingerprint,
      branchOid: input.state.branchOid ?? null,
      refsDigest: input.state.refsDigest ?? null,
      trackedFiles: extracted.files,
      trackedParentDirs: extracted.parentDirs,
      snapshot
    })

    return {
      recorded: true,
      reason: 'recorded',
      changedComponent: null,
      statCount: snapshot.statCount,
      elapsedMs: elapsed()
    }
  }

  getBaseline(repoRoot: string): RepoStatBaseline | undefined {
    return this.baselines.get(normalizeStatGateRepoKey(repoRoot, this.platform))
  }

  clear(repoRoot: string): boolean {
    const repoRootKey = normalizeStatGateRepoKey(repoRoot, this.platform)
    this.epochSeq += 1
    if (this.repoEpochs.size >= MAX_REPO_EPOCH_ENTRIES && !this.repoEpochs.has(repoRootKey)) {
      this.globalEpoch = this.epochSeq
      this.repoEpochs.clear()
    } else {
      this.repoEpochs.set(repoRootKey, this.epochSeq)
    }
    return this.baselines.delete(repoRootKey)
  }

  clearAll(): void {
    this.epochSeq += 1
    this.globalEpoch = this.epochSeq
    this.repoEpochs.clear()
    this.baselines.clear()
  }

  size(): number {
    return this.baselines.size
  }
}
