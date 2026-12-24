/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure policy for working-tree `lstat` selection inside change-fingerprint
 * builders (mirror worker `git-state-mirror-change-fingerprint.ts` and Git
 * Diff `git-utils.ts`).
 *
 * Background:
 *   On local NTFS, macOS, and Linux, `lstat()` costs microseconds, so stat'ing
 *   every dirty and untracked file is negligible. On Windows SMB/UNC shares,
 *   a repository with thousands of untracked build/foreign files turns serial
 *   8-wide `lstat()` batches into a 15-20 s network storm on every status
 *   refresh.
 *
 * Policy invariant:
 *   - Local NTFS, local `subst`, macOS, and Linux: 100% UNCHANGED (every
 *     unstaged, conflict, and untracked path is stat'd with batch size 8).
 *   - Windows SMB/UNC (`isWindowsSmb === true`):
 *       1. ALWAYS stat ALL tracked working-tree entries (`unstaged` and
 *          `conflict`) — never capped.
 *       2. Cap per-file `lstat()` calls on `untracked`-only entries at
 *          `SMB_FINGERPRINT_UNTRACKED_STAT_CAP` (default 128) with higher
 *          bounded concurrency (`SMB_WORKTREE_STAT_BATCH_SIZE = 32`).
 *       3. Return the full sorted list of skipped untracked paths + total
 *          untracked count so the caller still folds EVERY untracked filename
 *          and total count into the SHA-1 digest (adding, removing, or
 *          renaming ANY untracked file always invalidates the fingerprint).
 *
 * Pure & dependency-free: zero Electron or Node imports.
 */

export const DEFAULT_WORKTREE_STAT_BATCH_SIZE = 8
export const SMB_WORKTREE_STAT_BATCH_SIZE = 32
export const SMB_FINGERPRINT_UNTRACKED_STAT_CAP = 128

export interface FingerprintFileLike {
  filename: string
  changeType: 'unstaged' | 'staged' | 'untracked' | 'conflict' | string
}

export interface WorktreeFingerprintStatPlanOptions {
  /** True ONLY on `win32` for SMB/UNC-backed repositories. */
  isWindowsSmb: boolean
  /** Override untracked stat cap for deterministic tests (default: 128). */
  smbUntrackedStatCap?: number
}

export interface WorktreeFingerprintStatPlan {
  /** Sorted unique repo-relative POSIX paths to `lstat()`. */
  pathsToStat: string[]
  /** Sorted unique untracked paths excluded from `lstat()` due to SMB cap. */
  skippedUntrackedPaths: string[]
  /** Total unique untracked-only paths present in `files`. */
  totalUntrackedCount: number
  /** True when the Windows SMB untracked stat cap engaged. */
  untrackedStatCapped: boolean
  /** Effective untracked cap applied when `untrackedStatCapped` is true. */
  untrackedStatCap: number | null
  /** Bounded parallel `lstat()` batch size. */
  batchSize: number
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/')
}

export function planWorktreeFingerprintStats(
  files: ReadonlyArray<FingerprintFileLike>,
  options: WorktreeFingerprintStatPlanOptions
): WorktreeFingerprintStatPlan {
  const trackedSet = new Set<string>()
  const untrackedCandidateSet = new Set<string>()

  for (const file of files) {
    if (!file || typeof file.filename !== 'string' || !file.filename) continue
    const norm = normalizeRelPath(file.filename)
    if (file.changeType === 'unstaged' || file.changeType === 'conflict') {
      trackedSet.add(norm)
    } else if (file.changeType === 'untracked') {
      untrackedCandidateSet.add(norm)
    }
  }

  const untrackedOnly: string[] = []
  for (const path of untrackedCandidateSet) {
    if (!trackedSet.has(path)) {
      untrackedOnly.push(path)
    }
  }
  untrackedOnly.sort(compareCodeUnit)

  if (!options.isWindowsSmb) {
    const allPaths = Array.from(new Set([...trackedSet, ...untrackedOnly])).sort(compareCodeUnit)
    return {
      pathsToStat: allPaths,
      skippedUntrackedPaths: [],
      totalUntrackedCount: untrackedOnly.length,
      untrackedStatCapped: false,
      untrackedStatCap: null,
      batchSize: DEFAULT_WORKTREE_STAT_BATCH_SIZE
    }
  }

  const cap = Math.max(0, Math.floor(options.smbUntrackedStatCap ?? SMB_FINGERPRINT_UNTRACKED_STAT_CAP))
  if (untrackedOnly.length <= cap) {
    const allPaths = Array.from(new Set([...trackedSet, ...untrackedOnly])).sort(compareCodeUnit)
    return {
      pathsToStat: allPaths,
      skippedUntrackedPaths: [],
      totalUntrackedCount: untrackedOnly.length,
      untrackedStatCapped: false,
      untrackedStatCap: null,
      batchSize: SMB_WORKTREE_STAT_BATCH_SIZE
    }
  }

  const keptUntracked = untrackedOnly.slice(0, cap)
  const skippedUntrackedPaths = untrackedOnly.slice(cap)
  const pathsToStat = Array.from(new Set([...trackedSet, ...keptUntracked])).sort(compareCodeUnit)

  return {
    pathsToStat,
    skippedUntrackedPaths,
    totalUntrackedCount: untrackedOnly.length,
    untrackedStatCapped: true,
    untrackedStatCap: cap,
    batchSize: SMB_WORKTREE_STAT_BATCH_SIZE
  }
}
