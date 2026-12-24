/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure worker-thread-safe helpers for G2-A GitStateMirror responsiveness:
 *   1. Two-phase progressive attach (`Fast-Meta First`): emit pure-FS
 *      `repoRoot` / `repoName` / `branch` metadata immediately (`status: null`,
 *      `statusLoading: true`) before slow `git status` + `change-fingerprint`
 *      finishes, so terminal headers never sit blank on SMB or EDR hosts.
 *   2. Canonical `repoRoot` single-flight coalescer: deduplicate concurrent
 *      status/fingerprint computations across distinct subscribed `cwd`s that
 *      resolve to the same Git repository root, fanning out one computed result
 *      to every caller.
 *
 * Worker-thread safe: imports ONLY `./git-state-mirror-worker-core.ts` and
 * type declarations. Zero Electron, FS, or `child_process` imports.
 */

import { normaliseMirrorRepoRootKey } from './git-state-mirror-worker-core.ts'
import type { MirrorState } from './git-state-mirror-types'

export type MirrorRecomputeReason =
  | 'attach'
  | 'watcher'
  | 'polling'
  | 'focus-resync'
  | 'osc-switch'
  | 'reconcile'

export interface FastMetaPhase1DecisionInput {
  priorState: Pick<MirrorState, 'repoRoot' | 'status' | 'statusLoading'> | null | undefined
  nextRepoRoot: string | null | undefined
  reason: MirrorRecomputeReason
}

/**
 * Decide whether to emit a Phase-1 fast-meta snapshot (`repoRoot` + `repoName`
 * + `branch`, `statusLoading: true`) ahead of full status computation.
 *
 * Emits ONLY on initial attach or repo-switch (`attach` / `osc-switch`) when
 * no settled snapshot exists for `nextRepoRoot` yet. Reconcile / watcher /
 * polling / focus-resync keep the prior settled snapshot visible until the
 * new full status lands.
 */
export function shouldEmitFastMetaPhase1(input: FastMetaPhase1DecisionInput): boolean {
  if (!input.nextRepoRoot) return false
  if (input.reason !== 'attach' && input.reason !== 'osc-switch') return false
  if (!input.priorState || !input.priorState.repoRoot) return true
  return (
    normaliseMirrorRepoRootKey(input.priorState.repoRoot) !==
    normaliseMirrorRepoRootKey(input.nextRepoRoot)
  )
}

export interface BuildFastMetaMirrorStateInput {
  cwd: string
  repoRoot: string
  repoName: string | null
  branch: string | null
  isDetached?: boolean
  branchOid?: string | null
  capturedAt: number
  generation: number
}

/**
 * Build a Phase-1 progressive `MirrorState` snapshot carrying pure-FS
 * identity (`repoRoot`, `repoName`, `branch`, `isDetached`, `branchOid`) while
 * signaling `status: null` + `statusLoading: true` so downstream consumers
 * (`GitDiffViewer` open skeleton, warm-status reuse, `GIT_GET_TERMINAL_INFO`)
 * never misread the placeholder empty `files` array as a settled clean working tree.
 */
export function buildFastMetaMirrorState(input: BuildFastMetaMirrorStateInput): MirrorState {
  return {
    cwd: input.cwd,
    repoRoot: input.repoRoot,
    repoName: input.repoName,
    branch: input.branch,
    ...(input.isDetached !== undefined ? { isDetached: input.isDetached } : {}),
    ...(input.branchOid ? { branchOid: input.branchOid } : {}),
    status: null,
    statusLoading: true,
    files: [],
    capturedAt: input.capturedAt,
    changeFingerprint: '',
    generation: input.generation,
    repoProbe: 'ok'
  }
}

export interface RepoStatusCoalesceRequest {
  repoRoot: string
  forceCliStatus?: boolean
  forceRefsDigest?: boolean
  changedPathsHint?: ReadonlyArray<string>
}

interface ActiveCoalesceSlot<T> {
  promise: Promise<T>
  forceCliStatus: boolean
  forceRefsDigest: boolean
  /** `null` means the leader is performing a full (untargeted) scan. */
  changedPathsHintSet: Set<string> | null
  startedAt: number
  joiners: number
}

export interface RepoStatusCoalesceOutcome<T> {
  result: T
  /** True when this caller joined an existing in-flight leader for the same `repoRoot`. */
  coalesced: boolean
  /** Milliseconds spent waiting on the leader (`0` for the leader itself). */
  waitedMs: number
}

function canJoinActiveSlot<T>(
  active: ActiveCoalesceSlot<T>,
  req: RepoStatusCoalesceRequest
): boolean {
  if (req.forceCliStatus && !active.forceCliStatus) return false
  if (req.forceRefsDigest && !active.forceRefsDigest) return false
  // A full/untargeted leader covers every possible path change.
  if (active.changedPathsHintSet === null) return true
  // A targeted leader only covers callers whose hints are a non-empty subset.
  if (!req.changedPathsHint || req.changedPathsHint.length === 0) return false
  for (const hint of req.changedPathsHint) {
    if (!active.changedPathsHintSet.has(hint)) return false
  }
  return true
}

/**
 * Single-flight coalescer keyed by canonical `repoRoot`.
 *
 * When multiple subscribed `cwd`s (e.g. `apps/sub1` and `apps/sub2`) resolve
 * to the same Git repository root and recompute concurrently, only ONE status
 * + fingerprint + refs-digest pass executes; every compatible concurrent caller
 * awaits that same promise and receives the computed result.
 */
export class RepoRootStatusCoalescer<T> {
  private readonly inFlight = new Map<string, ActiveCoalesceSlot<T>>()
  private readonly nowFn: () => number

  constructor(options: { now?: () => number } = {}) {
    this.nowFn = options.now ?? (() => Date.now())
  }

  async run(
    req: RepoStatusCoalesceRequest,
    execute: () => Promise<T>
  ): Promise<RepoStatusCoalesceOutcome<T>> {
    const repoRootKey = normaliseMirrorRepoRootKey(req.repoRoot)
    const active = this.inFlight.get(repoRootKey)
    if (active && canJoinActiveSlot(active, req)) {
      active.joiners += 1
      const joinStartedAt = this.nowFn()
      const result = await active.promise
      return {
        result,
        coalesced: true,
        waitedMs: Math.max(0, this.nowFn() - joinStartedAt)
      }
    }

    const hints =
      req.changedPathsHint && req.changedPathsHint.length > 0
        ? new Set(req.changedPathsHint)
        : null

    const promise = execute()
    const slot: ActiveCoalesceSlot<T> = {
      promise,
      forceCliStatus: Boolean(req.forceCliStatus),
      forceRefsDigest: Boolean(req.forceRefsDigest),
      changedPathsHintSet: hints,
      startedAt: this.nowFn(),
      joiners: 0
    }

    // Only register in the shared slot if none is currently active (e.g. a
    // forced focus-resync bypassing a non-forced leader runs independently
    // without clobbering the active slot).
    const registered = !active
    if (registered) {
      this.inFlight.set(repoRootKey, slot)
    }

    try {
      const result = await promise
      return {
        result,
        coalesced: false,
        waitedMs: 0
      }
    } finally {
      if (registered && this.inFlight.get(repoRootKey) === slot) {
        this.inFlight.delete(repoRootKey)
      }
    }
  }

  inFlightCount(): number {
    return this.inFlight.size
  }

  clear(): void {
    this.inFlight.clear()
  }
}
