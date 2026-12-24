/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared types for the Layer 4 in-process Git status engine (`ts-fast` in
 * Phase 4A, pluggable `gix-sidecar` in Phase 4B, and authoritative CLI `git`
 * fallback).
 *
 * Worker-thread safe by construction: type-only import from
 * `./git-porcelain-parse`, zero runtime imports, zero Electron or `git-utils`
 * dependencies.
 */

import type { ParsedStatus } from './git-porcelain-parse'

/** Which status backend produced a given snapshot. */
export type GitStatusEngineKind =
  | 'stat-gate'
  | 'ts-fast'
  | 'gix-sidecar'
  | 'cli-fallback'

/** Trigger that initiated a status computation. */
export type StatusComputeTrigger =
  | 'attach'
  | 'watcher'
  | 'polling'
  | 'focus-resync'
  | 'osc-switch'
  | 'reconcile'
  | 'revalidate'
  | 'manual'

/**
 * Structured reason explaining why a fast-path engine delegated to CLI `git
 * status`. Recorded in perf traces so telemetry can quantify exact fallback
 * rates across platforms and repos.
 */
export type StatusFallbackReason =
  | 'no-baseline'
  | 'forced'
  | 'head-changed'
  | 'index-changed'
  | 'upstream-uncached'
  | 'split-index'
  | 'sparse-checkout'
  | 'skip-worktree'
  | 'intent-to-add'
  | 'unmerged-conflict'
  | 'active-git-operation'
  | 'sha256-object-format'
  | 'reftable-ref-storage'
  | 'worktree-config'
  | 'autocrlf-enabled'
  | 'gitattributes-filter'
  | 'racy-git'
  | 'untracked-changed'
  | 'gitignore-changed'
  | 'dir-mtime-changed'
  | 'submodule-changed'
  | 'index-parse-error'
  | 'index-too-large'
  | 'missing-index'
  | 'refs-read-error'
  | 'sidecar-unavailable'
  | 'sidecar-error'
  | 'ceiling-expired'
  | 'other'

/** Active multi-step Git repository state detected from sentinel files under `<gitDir>`. */
export type ActiveGitOperation =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect'

/**
 * Zero-spawn capability & safety snapshot for a repository, gathered from
 * `<commonDir>/config`, `<gitDir>` operation sentinels, `.gitattributes`, and
 * `.git/index` header/extension flags.
 */
export interface RepoCapabilities {
  objectFormat: 'sha1' | 'sha256' | 'unknown'
  refStorage: 'files' | 'reftable' | 'unknown'
  hasWorktreeConfig: boolean
  autocrlf: 'false' | 'true' | 'input' | 'unknown'
  coreEol: string | null
  coreFileMode: boolean | null
  coreExcludesFile: string | null
  hasFsmonitor: boolean
  hasSparseCheckout: boolean
  activeOperation: ActiveGitOperation | null
  hasGitattributesFilter: boolean
  hasSplitIndex: boolean
  hasSparseDir: boolean
  hasUnmergedEntries: boolean
  hasSkipWorktree: boolean
  hasIntentToAdd: boolean
  hasSubmodules: boolean
  indexEntryCount: number
  indexVersion: number | null
}

/**
 * Minimal tracked-file metadata extracted from `.git/index` (v2/v3/v4) and
 * retained in an {@link AnchoredBaseline} for O(k) worktree `lstat` + SHA-1
 * comparison.
 */
export interface AnchoredIndexEntry {
  /** Repo-relative POSIX forward-slash path. */
  path: string
  /** Git index mode (e.g. `0o100644`, `0o100755`, `0o120000`, `0o160000`). */
  mode: number
  /** 40-character lowercase hex SHA-1 object id. */
  oid: string
  mtimeSec: number
  mtimeNsec: number
  size: number
  stage: number
  assumeValid: boolean
  skipWorktree: boolean
  intentToAdd: boolean
}

/**
 * Authoritative status anchor for a single repository.
 *
 * While `(branchOid, indexStatToken)` remain unchanged, `stagedFiles` and
 * `conflictFiles` are mathematically invariant (they depend solely on the HEAD
 * tree and `.git/index`), and `(ahead, behind)` is invariant while
 * `(branchOid, upstreamOid)` remain unchanged. Working-tree edits can
 * therefore be evaluated purely in-process against `trackedEntries`.
 */
export interface AnchoredBaseline {
  repoRoot: string
  gitDir: string
  commonDir: string
  branch: string | null
  branchOid: string | null
  upstreamRef: string | null
  upstreamOid: string | null
  ahead: number | undefined
  behind: number | undefined
  /** `<mtimeNs>:<size>` token of `<gitDir>/index` when anchored. */
  indexStatToken: string
  /** Epoch milliseconds mtime of `<gitDir>/index` for racy-git checks. */
  indexMtimeMs: number
  stagedFiles: ParsedStatus['files']
  conflictFiles: ParsedStatus['files']
  unstagedFiles: ParsedStatus['files']
  untrackedFiles: ParsedStatus['files']
  /** Optional per-file staged index blob OIDs (`repo-relative POSIX path -> hex OID`). */
  stagedOids?: ReadonlyMap<string, string>
  trackedEntries: ReadonlyMap<string, AnchoredIndexEntry>
  /** Repo-relative dir (`''` for root) -> `<mtimeNs>:<size>` stat token. */
  trackedDirMtimes: ReadonlyMap<string, string>
  /** True when the repo exceeded the tracked-directory cap for dir-mtime tracking. */
  trackedDirsCapped: boolean
  capabilities: RepoCapabilities
  /** `Date.now()` when this baseline was created or refreshed. */
  anchoredAt: number
  /** `Date.now()` of the most recent authoritative CLI `git status` run. */
  lastFullCliAt: number
  sourceEngine: Exclude<GitStatusEngineKind, 'stat-gate'>
}

/** Input context passed to a {@link GitStatusEngine.computeStatus} call. */
export interface StatusComputeContext {
  cwd: string
  repoRoot: string
  gitDir: string
  commonDir?: string
  trigger: StatusComputeTrigger
  /** When true, bypass fast-paths and run an authoritative status recompute. */
  forceCli?: boolean
  /**
   * Optional absolute or repo-relative paths reported by the file watcher for
   * the triggering batch, enabling O(k) targeted tracked-file validation.
   */
  changedPathsHint?: ReadonlyArray<string>
  /** Optional injected clock (ms) for deterministic unit testing. */
  now?: number
}

/** Result returned by {@link GitStatusEngine.computeStatus}. */
export interface StatusComputeResult {
  parsed: ParsedStatus
  engine: GitStatusEngineKind
  fallbackReason: StatusFallbackReason | null
  /** True iff this call spawned an external CLI `git` child process. */
  spawned: boolean
  durationMs: number
  /** Raw porcelain-v2 `-z` stdout when produced by CLI fallback (diagnostic/compat). */
  rawPorcelainV2Z?: string
  /** Optional per-file staged index blob OIDs matching `CanonicalStatusFingerprintInput.stagedOids`. */
  stagedOids?: ReadonlyMap<string, string>
  capabilities?: RepoCapabilities
  /** True when pure-FS refs inspection failed specifically because `.git/HEAD` was unreadable or invalid. */
  invalidHeadDetected?: boolean
}

/** Pluggable status engine contract implemented by Phase 4A and future Phase 4B. */
export interface GitStatusEngine {
  readonly kind: GitStatusEngineKind
  computeStatus(ctx: StatusComputeContext): Promise<StatusComputeResult>
  invalidateRepo?(repoRoot: string): void
  disposeRepo?(repoRoot: string): Promise<void> | void
  disposeAll?(): Promise<void> | void
}

/** Request payload for a future Phase 4B resident native sidecar (e.g. Rust `gix`). */
export interface NativeSidecarStatusRequest {
  repoRoot: string
  gitDir: string
  commonDir: string
  changedPathsHint?: ReadonlyArray<string>
  ignoreSubmodules: 'dirty' | 'none'
  untracked: 'all' | 'normal' | 'no'
  timeoutMs?: number
}

/** Response payload returned by a future Phase 4B resident native sidecar. */
export type NativeSidecarStatusResponse =
  | {
      ok: true
      parsed: ParsedStatus
      durationMs: number
    }
  | {
      ok: false
      fallbackReason: StatusFallbackReason
      error?: string
    }

/**
 * Optional pluggable adapter for a Phase 4B resident native Git engine
 * (e.g. a single app-wide Rust `gix` stdio sidecar modeled on `@vscode/ripgrep`).
 *
 * Keeping this interface explicit in Phase 4A ensures a future native backend
 * slots behind the exact same router, fallback accounting, and test gates
 * without modifying worker orchestration.
 */
export interface NativeGitSidecarAdapter {
  readonly name: string
  isAvailable(): boolean
  computeStatus(req: NativeSidecarStatusRequest): Promise<NativeSidecarStatusResponse | null>
  listGitlinks?(repoRoot: string, gitDir: string): Promise<string[] | null>
  healthCheck?(): Promise<{ ok: boolean; pid: number | null; protocolVersion?: string }>
  dispose(): Promise<void>
}
