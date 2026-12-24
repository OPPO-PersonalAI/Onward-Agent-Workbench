/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure error-propagation helpers shared by `git-utils.ts` (`getSingleRepoDiff`
 * and `loadGitDiff`) so single-repo failures are never silently dropped or
 * masked as an empty clean diff (`{ success: true, files: [] }`).
 */

export interface SingleRepoDiffOutcome<TFile> {
  files: TFile[]
  error?: string
  /** True when the underlying `git status` timed out (P1-3 fix). */
  timedOut?: boolean
  /** Set when a Linux-host `.git/objects/info/alternates` path is unreachable on Windows. */
  unreachableAlternatesPath?: string
}

export interface RepoDiffSettledInput<TFile> {
  root: string
  label: string
  isSubmodule: boolean
  settled:
    | { status: 'fulfilled'; value: SingleRepoDiffOutcome<TFile> }
    | { status: 'rejected'; reason: unknown }
}

/**
 * Clones a `getSingleRepoDiff` result while preserving any `error` string.
 * Dropping `error` here caused `loadGitDiff` to treat a failed root-repo
 * `git status` as an empty clean diff.
 */
export function cloneSingleRepoDiffOutcome<TFile>(
  outcome: SingleRepoDiffOutcome<TFile>,
  cloneFiles: (files: TFile[]) => TFile[]
): SingleRepoDiffOutcome<TFile> {
  return {
    files: cloneFiles(outcome.files),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.timedOut ? { timedOut: true } : {}),
    ...(outcome.unreachableAlternatesPath ? { unreachableAlternatesPath: outcome.unreachableAlternatesPath } : {})
  }
}

/**
 * Separates a root-repository diff failure (fatal to `loadGitDiff`) from
 * submodule diff failures (logged as warnings so the parent diff still loads).
 */
export function classifyRepoDiffFailures<TFile>(
  entries: readonly RepoDiffSettledInput<TFile>[]
): {
  rootError: string | null
  rootRepoRoot: string | null
  rootTimedOut: boolean
  rootUnreachableAlternatesPath: string | null
  submoduleErrors: Array<{ root: string; label: string; error: string }>
} {
  let rootError: string | null = null
  let rootRepoRoot: string | null = null
  let rootTimedOut = false
  let rootUnreachableAlternatesPath: string | null = null
  const submoduleErrors: Array<{ root: string; label: string; error: string }> = []

  for (const entry of entries) {
    const failed =
      entry.settled.status === 'rejected' ||
      Boolean(entry.settled.value.error)
    if (!failed) continue

    const errorMessage =
      entry.settled.status === 'rejected'
        ? (entry.settled.reason instanceof Error ? entry.settled.reason.message : String(entry.settled.reason))
        : (entry.settled.value.error || 'Unknown Git diff error')

    if (!entry.isSubmodule) {
      rootError = errorMessage
      rootRepoRoot = entry.root
      if (entry.settled.status === 'fulfilled' && entry.settled.value.timedOut === true) {
        rootTimedOut = true
      }
      if (entry.settled.status === 'fulfilled' && entry.settled.value.unreachableAlternatesPath) {
        rootUnreachableAlternatesPath = entry.settled.value.unreachableAlternatesPath
      }
    } else {
      submoduleErrors.push({
        root: entry.root,
        label: entry.label,
        error: errorMessage
      })
    }
  }

  return { rootError, rootRepoRoot, rootTimedOut, rootUnreachableAlternatesPath, submoduleErrors }
}

export interface StagedDiffHeadRefsInput {
  ok: boolean
  isUnborn: boolean
  branchOid: string | null
  refStorage?: 'files' | 'reftable' | 'unknown'
  objectFormat?: 'sha1' | 'sha256' | 'unknown'
  fallbackReason?: string | null
}

/**
 * Pure guard against Git's silent empty-tree fallback in
 * `git diff --numstat -z --cached` (~8.4 s full-repo scan over SMB when
 * `.git/HEAD` is momentarily invalid or the repository is unborn).
 *
 * Returns `{ skip: true, reason }` when `HEAD` is invalid/unreadable or
 * unborn; returns `{ skip: false, reason: null }` for normal repos with a valid
 * `HEAD` OID or unsupported pure-FS backends (`reftable`, `sha256`, oversized
 * `packed-refs`) where Git CLI remains authoritative.
 */
export function shouldSkipStagedDiffNumstat(
  refs: StagedDiffHeadRefsInput | null | undefined
): { skip: boolean; reason: 'invalid-head' | 'unborn-head' | null } {
  if (!refs) return { skip: false, reason: null }
  if (
    refs.refStorage === 'reftable' ||
    refs.objectFormat === 'sha256' ||
    refs.fallbackReason === 'reftable-ref-storage' ||
    refs.fallbackReason === 'sha256-object-format' ||
    refs.fallbackReason === 'packed-refs-too-large'
  ) {
    return { skip: false, reason: null }
  }
  if (!refs.ok) {
    return { skip: true, reason: 'invalid-head' }
  }
  if (refs.isUnborn || !refs.branchOid) {
    return { skip: true, reason: 'unborn-head' }
  }
  return { skip: false, reason: null }
}

export interface StagedHeadInvalidClassificationInput {
  isRemote: boolean
  fileStatus: string
  refs: StagedDiffHeadRefsInput | null | undefined
}

/**
 * Distinguish a genuinely unborn repository (zero commits -> treat `HEAD:`
 * original content as empty string `''`) from a transient remote SMB
 * stale-`HEAD` split-brain (e.g. staged `status === 'M'` yet `HEAD`
 * momentarily invalid).
 */
export function classifyStagedHeadInvalidError(
  input: StagedHeadInvalidClassificationInput
): 'unborn-empty-original' | 'stale-head-split-brain' {
  const refs = input.refs
  const statusImpliesExistingHead =
    input.fileStatus === 'M' || input.fileStatus === 'D' || input.fileStatus === 'R'
  if (refs?.ok && refs.isUnborn) {
    if (input.isRemote && statusImpliesExistingHead) {
      return 'stale-head-split-brain'
    }
    return 'unborn-empty-original'
  }
  return 'stale-head-split-brain'
}

export interface AssembleSingleRepoDiffFilesInput<TFile extends { changeType: string }> {
  parsedFiles: readonly TFile[]
  repoRoot: string
  repoLabel: string
  attachUnstagedStats?: (files: TFile[]) => TFile[]
  attachStagedStats?: (files: TFile[]) => TFile[]
}

/**
 * Group and order single-repository diff entries in canonical UI priority:
 *   1. `conflict` (unmerged `UU` / `AA` / `DD` / `DU` / `UD` / `AU` / `UA`)
 *   2. `unstaged` (with unstaged `--numstat` attached)
 *   3. `staged` (with staged `--numstat` attached)
 *   4. `untracked`
 *
 * Preserves relative order within each group and stamps `repoRoot` and
 * `repoLabel` onto every returned entry.
 */
export function assembleSingleRepoDiffFiles<TFile extends { changeType: string }>(
  input: AssembleSingleRepoDiffFilesInput<TFile>
): Array<TFile & { repoRoot: string; repoLabel: string }> {
  const conflictFiles = input.parsedFiles.filter((file) => file.changeType === 'conflict')
  const rawUnstaged = input.parsedFiles.filter((file) => file.changeType === 'unstaged')
  const rawStaged = input.parsedFiles.filter((file) => file.changeType === 'staged')
  const untrackedFiles = input.parsedFiles.filter((file) => file.changeType === 'untracked')

  const unstagedFiles = input.attachUnstagedStats ? input.attachUnstagedStats(rawUnstaged) : rawUnstaged
  const stagedFiles = input.attachStagedStats ? input.attachStagedStats(rawStaged) : rawStaged

  return [...conflictFiles, ...unstagedFiles, ...stagedFiles, ...untrackedFiles].map((file) => ({
    ...file,
    repoRoot: input.repoRoot,
    repoLabel: input.repoLabel
  }))
}

export interface SubmoduleFilterFileLike {
  isSubmoduleEntry?: boolean
  changeType: string
  submoduleFlags?: {
    commitChanged?: boolean
    workTreeModified?: boolean
    untrackedContent?: boolean
  }
}

/**
 * Decide whether an entry should survive the parent-repo submodule noise filter.
 *
 * Non-submodule entries are always kept. Submodule entries are kept when:
 *   - `commitChanged` (`c=C`, gitlink pointer diverged from HEAD), OR
 *   - `changeType === 'staged'` (staged parent gitlink change), OR
 *   - `changeType === 'conflict'` (unmerged parent gitlink conflict).
 *
 * Internal-only submodule dirtiness (`m=M` / `u=U` with `c=.` on unstaged
 * rows) is dropped because the submodule gets its own diff section.
 */
export function shouldKeepSubmoduleEntry(file: SubmoduleFilterFileLike): boolean {
  if (!file.isSubmoduleEntry) return true
  return (
    Boolean(file.submoduleFlags?.commitChanged) ||
    file.changeType === 'staged' ||
    file.changeType === 'conflict'
  )
}
