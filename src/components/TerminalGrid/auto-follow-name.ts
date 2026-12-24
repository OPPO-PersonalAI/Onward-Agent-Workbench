/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure decision table for "auto-follow Git branch name" — extracted from
 * TerminalGrid so the rename / keep / clobber rules are unit-testable without
 * an Electron build (see auto-follow-name-decision.test.mts).
 *
 * Background: each Task can carry a `manualNameRepoRoot` marker recording the
 * repo root in scope when the user manually renamed it. While that marker is in
 * scope, auto-follow must NOT overwrite the user's customName. The marker is
 * persisted (see persisted-terminal.ts); if it is ever lost the user's rename
 * silently reverts to the live branch name on the next git-info sync.
 *
 * The HYDRATION BARRIER below is belt-and-suspenders for the boot window: the
 * FIRST git-info sync after a terminal mounts must not overwrite a customName
 * that was just loaded from disk, even if that terminal's marker is transiently
 * null (legacy data, or a name stamped before its repoRoot had resolved).
 */

export type TaskNameAutoFollowSource =
  | 'skipped-disabled'
  | 'not-visible'
  | 'manual'
  | 'cleared-by-repo-switch'
  | 'skipped-initial-hydration'
  | 'auto-branch'
  | 'no-change'

export interface TaskNameAutoFollowInput {
  /** The `autoFollowGitBranchForTaskName` preference. */
  autoFollowEnabled: boolean
  /** Whether the Task is currently in the visible terminal set. */
  terminalVisible: boolean
  /** Task's current customName (null when unnamed). */
  currentCustomName: string | null
  /** Repo root recorded at the user's last manual rename (null = no override). */
  currentManualRepoRoot: string | null
  /** Repo root resolved from the latest git-info sync. */
  newRepoRoot: string | null
  /** Branch resolved from the latest git-info sync. */
  newBranch: string | null
  /** Optional detached-HEAD indicator from GitStateMirror. */
  isDetached?: boolean
  /** True if this is the first git-info evaluation since the Task mounted. */
  isInitialPass: boolean
}

export interface TaskNameAutoFollowDecision {
  /** When true, replace the customName with `branch`. */
  rename: boolean
  /** When true, the manual override expired (emit the MANUAL_CLEAR breadcrumb). */
  clearedManualOverride: boolean
  /** Diagnostic source — 1:1 with the RENDERER_TASK_NAME_RESOLVE `source`. */
  source: TaskNameAutoFollowSource
  /** Branch to adopt when `rename` is true. */
  branch: string | null
}

const GIT_UNC_SAFE_PREFIX = '%(prefix)/'
const WIN_EXT_UNC_RE = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i
const WIN_EXT_DRIVE_RE = /^(?:\\\\|\/\/)\?[\\/]([A-Za-z]:(?:[\\/].*)?)$/i
const WIN_DRIVE_PATH_RE = /^([a-z]):\/(.*)$/
const WIN_UNC_PATH_RE = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/

/**
 * Normalizes a repository root path for `manualNameRepoRoot` identity
 * comparisons across Windows, macOS, and Linux:
 * - Strips Git's `%(prefix)/` and Win32 extended-length `\\?\` / `\\?\UNC\` prefixes.
 * - Converts backslashes to forward slashes and collapses repeated slashes
 *   (preserving leading `//` for UNC paths).
 * - Trims trailing slashes (except POSIX `/`, Windows `x:/`, and UNC `//host/share`).
 * - Lowercases Windows-shaped paths (`X:/...` and `//host/share/...`), while
 *   preserving case on POSIX paths.
 */
export function normalizeAutoFollowRepoRoot(
  rawPath: string | null | undefined,
  platform?: string
): string | null {
  if (typeof rawPath !== 'string') return null
  let value = rawPath.trim()
  if (!value) return null

  const allowWindowsForms = platform === undefined || platform === 'win32'
  if (allowWindowsForms) {
    if (value.startsWith(`${GIT_UNC_SAFE_PREFIX}//`) || value.startsWith(`${GIT_UNC_SAFE_PREFIX}\\\\`)) {
      value = value.slice(GIT_UNC_SAFE_PREFIX.length)
    }

    const extUnc = WIN_EXT_UNC_RE.exec(value)
    if (extUnc) {
      value = `//${extUnc[1]}`
    } else {
      const extDrive = WIN_EXT_DRIVE_RE.exec(value)
      if (extDrive) {
        value = extDrive[1]
      }
    }
  }

  value = value.replace(/\\/g, '/')
  const isUnc = allowWindowsForms && /^\/\/[^/]+\/[^/]/.test(value)
  if (isUnc) {
    value = `//${value.slice(2).replace(/\/{2,}/g, '/')}`
  } else {
    value = value.replace(/\/{2,}/g, '/')
  }

  const isDrive = allowWindowsForms && /^[A-Za-z]:(?:\/|$)/.test(value)
  if (isDrive && /^[A-Za-z]:$/.test(value)) {
    value = `${value}/`
  }

  const isPosixRoot = value === '/'
  const isWindowsDriveRoot = isDrive && /^[A-Za-z]:\/$/.test(value)
  const isUncShareRoot = isUnc && /^\/\/[^/]+\/[^/]+$/.test(value)
  if (!isPosixRoot && !isWindowsDriveRoot && !isUncShareRoot && value.length > 1) {
    value = value.replace(/\/+$/, '')
  }

  if (isDrive || isUnc) {
    return value.toLowerCase()
  }
  return value
}

/**
 * Returns true when two `repoRoot` strings identify the same Git repository.
 *
 * Handles:
 * - Separator (`\` vs `/`), trailing-slash, extended-length, and Windows case
 *   differences.
 * - Windows SMB mapped-drive (`Z:/code/repo`) vs UNC (`//host/share/code/repo`)
 *   identity drift (e.g. persisted UNC `manualNameRepoRoot` from `git rev-parse`
 *   compared against a mapped-drive `repoRoot` from `discoverGitRepoFs`).
 *
 * To avoid over-matching unrelated local repositories against UNC shares:
 * - Two drive-letter paths on different drives (`C:/repo` vs `D:/repo`) NEVER match.
 * - Two UNC paths on different hosts/shares NEVER match.
 * - A drive-letter path and a UNC path match ONLY when their share-relative
 *   subpath is identical (`Z:/a/b` === `//host/share/a/b`) OR when a
 *   multi-segment (`>= 2`) drive subpath is an exact path-boundary suffix of
 *   the UNC subpath (`Z:/vendor/apps` matching `//host/share/mount/vendor/apps`).
 */
export function areAutoFollowRepoRootsEquivalent(
  left: string | null | undefined,
  right: string | null | undefined
): boolean {
  const normLeft = normalizeAutoFollowRepoRoot(left)
  const normRight = normalizeAutoFollowRepoRoot(right)
  if (!normLeft || !normRight) return false
  if (normLeft === normRight) return true

  const leftDrive = WIN_DRIVE_PATH_RE.exec(normLeft)
  const rightDrive = WIN_DRIVE_PATH_RE.exec(normRight)
  const leftUnc = WIN_UNC_PATH_RE.exec(normLeft)
  const rightUnc = WIN_UNC_PATH_RE.exec(normRight)

  let driveRest: string | null = null
  let uncRest: string | null = null
  if (leftDrive && rightUnc) {
    driveRest = leftDrive[2]
    uncRest = rightUnc[3] ?? ''
  } else if (rightDrive && leftUnc) {
    driveRest = rightDrive[2]
    uncRest = leftUnc[3] ?? ''
  } else {
    return false
  }

  if (!driveRest || !uncRest) return false
  if (driveRest === uncRest) return true

  // Subfolder-mounted share (`Z:` -> `\\host\share\workspace`): only allow
  // suffix matching when the drive-relative path has at least two segments so
  // a shallow local path like `C:/apps` cannot falsely match `//host/share/team/apps`.
  if (driveRest.includes('/') && uncRest.endsWith(`/${driveRest}`)) {
    return true
  }

  return false
}

const DETACHED_PREFIX_RE = /^detached@([0-9a-f]{4,64})$/i

/**
 * Canonicalizes detached-HEAD display labels so legacy `detached@<shortSha>`
 * (from CLI fallback) and bare `<shortSha>` (from GitStateMirror / pure-FS refs)
 * resolve to the exact same string without oscillating task names.
 */
export function normalizeAutoFollowBranchLabel(branch: string | null | undefined): string | null {
  if (typeof branch !== 'string') return null
  const trimmed = branch.trim()
  if (!trimmed) return null
  const detachedMatch = DETACHED_PREFIX_RE.exec(trimmed)
  if (detachedMatch) {
    return detachedMatch[1]
  }
  return trimmed
}

/**
 * Decide what auto-follow should do for one Task given the latest git info.
 * Pure — no side effects; the caller maps the result onto trace events and the
 * actual rename call.
 */
export function decideTaskNameAutoFollow(input: TaskNameAutoFollowInput): TaskNameAutoFollowDecision {
  const {
    autoFollowEnabled,
    terminalVisible,
    currentCustomName,
    currentManualRepoRoot,
    newRepoRoot,
    newBranch,
    isInitialPass
  } = input

  const normalizedNewBranch = normalizeAutoFollowBranchLabel(newBranch)
  const normalizedCurrentName = normalizeAutoFollowBranchLabel(currentCustomName)
  const base = { rename: false, clearedManualOverride: false, branch: normalizedNewBranch }

  if (!autoFollowEnabled) {
    return { ...base, source: 'skipped-disabled' }
  }
  if (!terminalVisible) {
    return { ...base, source: 'not-visible' }
  }

  const sameRepo =
    currentManualRepoRoot != null &&
    newRepoRoot != null &&
    areAutoFollowRepoRootsEquivalent(currentManualRepoRoot, newRepoRoot)

  // (a) Manual override still in scope — leave the user's name alone.
  if (sameRepo) {
    return { ...base, source: 'manual' }
  }

  // (b) Manual override expired — the cwd moved to a different repo. Adopt the
  //     new branch (or null) and signal that the override was cleared.
  if (currentManualRepoRoot != null && newRepoRoot != null && !sameRepo) {
    return { rename: true, clearedManualOverride: true, source: 'cleared-by-repo-switch', branch: normalizedNewBranch }
  }

  // (b2) HYDRATION BARRIER — protect a just-loaded customName on the first sync
  //      after mount. Only applies when a clobber would actually occur (there is
  //      an existing name and a different branch). Fresh, unnamed Tasks fall
  //      through so auto-follow can still name them on first sync.
  if (
    isInitialPass &&
    currentCustomName != null &&
    normalizedNewBranch != null &&
    normalizedNewBranch !== normalizedCurrentName
  ) {
    return { ...base, source: 'skipped-initial-hydration' }
  }

  // (c) No active override — track the branch (suppressing detached@ vs bare-SHA drift).
  if (normalizedNewBranch != null && normalizedNewBranch !== normalizedCurrentName) {
    return { rename: true, clearedManualOverride: false, source: 'auto-branch', branch: normalizedNewBranch }
  }

  return { ...base, source: 'no-change' }
}
