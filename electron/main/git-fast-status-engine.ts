/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Layer 4A in-process Git fast-status engine (`GitFastStatusEngine`).
 *
 * Implements {@link GitStatusEngine} inside the GitStateMirror Worker Thread
 * by combining an authoritative `AnchoredBaseline` with zero-spawn pure-FS
 * reads (`.git/HEAD`, refs, config, capabilities, binary `.git/index` v2/v3/v4,
 * targeted `fs.lstat`, and in-process OpenSSL SHA-1 blob hashing).
 *
 * # Core correctness invariant ("Anchor + Delta + Conservative Fallback")
 *
 *   1. While `(branch, porcelainBranchOid, indexStatToken)` remain unchanged,
 *      `stagedFiles`, `stagedOids`, and `conflictFiles` are mathematically
 *      invariant (they depend strictly on the HEAD tree and `.git/index`).
 *   2. While `(branchOid, upstreamOid)` remain unchanged — or when
 *      `branchOid === upstreamOid` (0/0), no upstream exists, or the immutable
 *      `(H, U)` commit pair hits {@link AheadBehindPairCache} — `(ahead, behind)`
 *      requires zero graph walks and zero git spawns.
 *   3. Working-tree edits to known tracked files are verified in-process via
 *      O(k) `fs.lstat` against the parsed `.git/index` entry, falling back to
 *      in-process `sha1("blob " + len + "\0" + bytes)` (or `readlink` bytes for
 *      symlinks) whenever stat differs or racy-git applies — EXCEPT when
 *      CRLF/filter transforms could diverge from raw bytes (`core.autocrlf`,
 *      `core.eol`, `.gitattributes` transform rules, or unset local
 *      `core.autocrlf` on `win32`), which conservatively delegate to CLI `git`.
 *   4. Any structural, index, capability, untracked, `.gitignore`, active-op,
 *      submodule gitlink, or unhinted racy-git condition delegates to the
 *      optional Phase 4B {@link NativeGitSidecarAdapter} (when available) or
 *      authoritative CLI `git status --porcelain=2 --branch -z`, re-anchoring
 *      the baseline for subsequent zero-spawn ticks.
 *
 * Worker-thread safety invariant: imports ONLY Node built-ins (`crypto`, `fs`,
 * `path`) and pure leaf modules — zero `electron`, `child_process`, or runtime
 * `./git-utils` imports.
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { join } from 'path'

import {
  collectUniqueTrackedDirs,
  GIT_INDEX_DEFAULT_MAX_ENTRIES,
  GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS,
  GIT_MODE_EXECUTABLE,
  GIT_MODE_REGULAR,
  GIT_MODE_SYMLINK,
  readGitIndexFile,
  type GitIndexCapabilities,
  type GitIndexEntry,
  type GitIndexFallbackReason
} from './git-index-parser.ts'
import {
  makeGitFileStatus,
  parseStatusPorcelainV2Z,
  type ParsedStatus
} from './git-porcelain-parse.ts'
import {
  AheadBehindPairCache,
  detectTransformGitAttributes,
  MAX_GIT_ATTRIBUTES_BYTES,
  readGitRefsFs,
  type GitActiveOperation,
  type GitRefsFallbackReason,
  type GitRefsFsResult,
  type GitRepoCapabilities
} from './git-refs-reader-fs.ts'
import { normalizeGitFsPath } from './git-repo-discover-fs.ts'
import {
  isRemoteNetworkPath,
  shouldDisableCoreFileModeForRemotePath
} from './git-smb-compat.ts'
import { getWindowsSmbRepoCrossLinkfileExcludes } from './git-smb-repo-linkfile.ts'
import { isPathCoveredByRepoExcludes } from '../shared/repo-manifest-linkfile.ts'
import { extractPorcelainV2StagedOids } from './git-state-mirror-change-fingerprint.ts'
import {
  collectXyCategories,
  deriveTerminalGitStatus,
  type GitChangeCategory
} from './git-status-classify.ts'
import type {
  ActiveGitOperation,
  AnchoredBaseline,
  AnchoredIndexEntry,
  GitStatusEngine,
  GitStatusEngineKind,
  NativeGitSidecarAdapter,
  RepoCapabilities,
  StatusComputeContext,
  StatusComputeResult,
  StatusFallbackReason
} from './git-status-engine-types'

export const FAST_STATUS_DEFAULT_RACY_GIT_GUARD_MS = 2_000
export const FAST_STATUS_DEFAULT_MAX_HASH_FILE_BYTES = 16 * 1024 * 1024
export const FAST_STATUS_DEFAULT_MAX_INDEX_ENTRIES = GIT_INDEX_DEFAULT_MAX_ENTRIES
export const FAST_STATUS_DEFAULT_MAX_TRACKED_DIRS = GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS
export const FAST_STATUS_DEFAULT_MAX_UNTARGETED_TRACKED_FILES = 4_096

const DIR_STAT_BATCH_SIZE = 16
const FILE_EVAL_BATCH_SIZE = 16
const MAX_NESTED_RULE_FILES = 64
const MAX_REPO_EPOCH_ENTRIES = 512

/**
 * Authoritative CLI status runner injected by the host (worker or test).
 * Must return raw stdout of:
 *   `git -c core.quotepath=false status --porcelain=2 --branch -z --untracked-files=all --ignore-submodules=dirty`
 */
export type RunCliStatusFn = (repoRoot: string, gitDir: string) => Promise<string>

export interface GitFastStatusEngineOptions {
  runCliStatus: RunCliStatusFn
  /** Optional Phase 4B resident native sidecar adapter (e.g. Rust `gix`). */
  nativeSidecar?: NativeGitSidecarAdapter | null
  /** Optional shared `(headOid, upstreamOid)` LRU cache. */
  aheadBehindCache?: AheadBehindPairCache
  /** Racy-git guard window in ms (default: 2000). */
  racyGitGuardMs?: number
  /** Max regular-file size (bytes) hashed in-process (default: 16 MiB). */
  maxHashFileBytes?: number
  /** Max `.git/index` entries eligible for fast-status (default: 50,000). */
  maxIndexEntries?: number
  /** Max unique tracked directories stat'd for dir-mtime validation (default: 512). */
  maxTrackedDirs?: number
  /** Max tracked files lstat'd on an untargeted reconcile before falling back to CLI (default: 4,096). */
  maxUntargetedTrackedFiles?: number
  /** Optional ceiling (ms) since last CLI anchor before untargeted reconcile re-anchors. */
  fullCliCeilingMs?: number | null
  /** Platform override for deterministic cross-platform unit tests. */
  platform?: NodeJS.Platform
  /** Override remote network mount detection for deterministic unit tests. */
  isSmbRepo?: (repoRoot: string) => boolean
  /** Override synthesized-filemode remote mount detection (SMB/CIFS/WebDAV/AFP) for unit tests. */
  shouldDisableFileMode?: (repoRoot: string) => boolean
  /** Override remote SMB cross-repo `<linkfile>` exclude lookup (for unit tests). */
  getCrossRepoExcludes?: (repoRoot: string) => Promise<string[]>
  /** Clock override for deterministic unit tests. */
  now?: () => number
}

export interface GitFastStatusEngineStats {
  totalCalls: number
  tsFastHits: number
  sidecarHits: number
  cliFallbacks: number
  cliSpawns: number
  baselineCount: number
  aheadBehindCacheSize: number
  fallbackReasons: Record<string, number>
}

interface InternalBaseline extends AnchoredBaseline {
  /** Porcelain v2 `# branch.oid` (`<40-hex>` or `'(initial)'` or `null`). */
  porcelainBranchOid: string | null
  /** Mutable working map of current unstaged tracked files (`path -> 'M' | 'D'`). */
  unstagedMap: Map<string, 'M' | 'D'>
  /** Stat token covering root + nested `.gitignore`, `info/exclude`, `.gitmodules`. */
  ignoreRulesToken: string
  /** Stat token covering root + nested `.gitattributes` files. */
  attributesRulesToken: string
  /** Tracked/untracked nested `.gitignore` and `.gitmodules` relative paths monitored for changes. */
  nestedIgnorePaths: string[]
  /** Tracked/untracked nested `.gitattributes` relative paths monitored for changes. */
  nestedAttributePaths: string[]
  /** True when ANY nested `.gitattributes` file contains transform/filter rules (or was unreadable). */
  hasNestedTransformAttributes: boolean
  /** Last observed capability flags from `readGitRefsFs` (preserves `coreAutocrlfExplicit`). */
  refsCapabilities: GitRepoCapabilities
  /** True when `.git/index` contained `0o160000` gitlinks or `.gitmodules` existed. */
  hasGitlinks: boolean
  /** True when `<gitDir>/index` did not exist yet (unborn repo). */
  missingIndex: boolean
  /**
   * Non-null when this repo cannot use `ts-fast` until its index/capabilities
   * change (e.g. submodules, split-index, conflicts, oversized index). Retained
   * so telemetry reports the exact reason instead of generic `'no-baseline'`.
   */
  unsupportedReason: StatusFallbackReason | null
}

type TrackedFileEvalOutcome =
  | { kind: 'clean' }
  | { kind: 'modified' }
  | { kind: 'deleted' }
  | { kind: 'fallback'; reason: StatusFallbackReason }

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Canonical map key for per-repo baselines across macOS/Linux/Windows. */
export function normalizeEngineRepoKey(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const norm = normalizeGitFsPath(repoRoot, platform)
  return platform === 'win32' ? norm.toLowerCase() : norm
}

/**
 * Evaluates whether `.git/index` is inside the racy-git guard window.
 *
 * For normal clocks (`nowMs >= indexMtimeMs`), guards the standard
 * `[0, racyGitGuardMs)` window. For remote filesystems (e.g. SMB/Samba) whose
 * server clock is ahead of the local clock (`nowMs < indexMtimeMs`), continues
 * guarding near-zero skew (`|delta| < racyGitGuardMs`) and the first
 * `racyGitGuardMs` after the last CLI anchor (`lastFullCliAt`) so genuine
 * same-quantum edits still verify without permanently disabling `ts-fast`.
 */
export function isIndexMtimeRacy(
  indexMtimeMs: number,
  nowMs: number,
  racyGitGuardMs: number,
  lastFullCliAt?: number
): boolean {
  const indexAgeMs = nowMs - indexMtimeMs
  if (indexAgeMs >= 0) {
    return indexAgeMs < racyGitGuardMs
  }
  if (Math.abs(indexAgeMs) < racyGitGuardMs) {
    return true
  }
  if (lastFullCliAt === undefined) {
    return true
  }
  return nowMs - lastFullCliAt < racyGitGuardMs
}

/**
 * Convert a watcher-supplied path (absolute or repo-relative) into a
 * repo-relative POSIX forward-slash path, or `null` if outside `repoRoot` or
 * pointing to `repoRoot` itself.
 */
export function toRepoRelativeHintPath(
  rawHint: string,
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!rawHint || typeof rawHint !== 'string') return null
  let normRoot = normalizeGitFsPath(repoRoot, platform)
  let normHint = normalizeGitFsPath(rawHint, platform)
  if (!normRoot || !normHint) return null

  const isAbsHint =
    platform === 'win32'
      ? /^[a-z]:\//i.test(normHint) || normHint.startsWith('//')
      : normHint.startsWith('/')

  if (!isAbsHint) {
    const cleaned = normHint.replace(/^\.\//, '').replace(/^\/+/, '')
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('../')) {
      return null
    }
    return cleaned
  }

  // On macOS, `/var/...` and `/private/var/...` (or `/tmp` and `/private/tmp`)
  // frequently alias the same repo root across watcher vs realpath callers.
  if (platform === 'darwin') {
    if (normRoot.startsWith('/private/') && !normHint.startsWith('/private/')) {
      normRoot = normRoot.slice('/private'.length)
    } else if (normHint.startsWith('/private/') && !normRoot.startsWith('/private/')) {
      normHint = normHint.slice('/private'.length)
    }
  }

  const cmpRoot = platform === 'win32' ? normRoot.toLowerCase() : normRoot
  const cmpHint = platform === 'win32' ? normHint.toLowerCase() : normHint
  if (cmpHint === cmpRoot) return ''

  const prefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`
  if (!cmpHint.startsWith(prefix)) return null
  return normHint.slice(prefix.length)
}

/** True when a repo-relative POSIX path points inside `.git` metadata. */
export function isDotGitRelativePath(relPath: string): boolean {
  return relPath === '.git' || relPath.startsWith('.git/')
}

/** True when a repo-relative path could alter ignore or attribute rules. */
export function isIgnoreOrAttributesHint(relPath: string): 'gitignore' | 'gitattributes' | null {
  const lower = relPath.toLowerCase()
  if (lower === '.gitignore' || lower.endsWith('/.gitignore')) return 'gitignore'
  if (lower === '.gitattributes' || lower.endsWith('/.gitattributes')) return 'gitattributes'
  if (lower === '.gitmodules' || lower.endsWith('/.gitmodules')) return 'gitattributes'
  return null
}

/** Compute Git's exact loose-object blob SHA-1: `sha1("blob " + len + "\0" + bytes)`. */
export function computeGitBlobSha1(content: Buffer): string {
  const header = Buffer.from(`blob ${content.length}\0`, 'utf8')
  return createHash('sha1').update(header).update(content).digest('hex')
}

/**
 * Determine whether raw-bytes in-process SHA-1 hashing is unsafe because CRLF
 * normalization or `.gitattributes` clean/smudge filters may transform content.
 */
export function classifyContentHashHazard(
  caps: Pick<
    GitRepoCapabilities,
    'hasTransformAttributes' | 'coreAutocrlf' | 'coreAutocrlfExplicit' | 'coreEol'
  >,
  platform: NodeJS.Platform = process.platform
): StatusFallbackReason | null {
  if (caps.hasTransformAttributes) return 'gitattributes-filter'
  if (caps.coreAutocrlf === 'true' || caps.coreAutocrlf === 'input') return 'autocrlf-enabled'
  if (caps.coreEol !== null) return 'autocrlf-enabled'
  // On Windows, an unset local `core.autocrlf` commonly inherits `true` from
  // global/system Git for Windows config; conservatively fall back to CLI.
  if (platform === 'win32' && !caps.coreAutocrlfExplicit) return 'autocrlf-enabled'
  return null
}

function mapActiveOperation(op: GitActiveOperation | undefined): ActiveGitOperation | null {
  if (!op) return null
  if (op === 'rebase-head' || op === 'rebase-merge' || op === 'rebase-apply') return 'rebase'
  return op
}

function mapRefsFallbackReason(reason: GitRefsFallbackReason | null): StatusFallbackReason {
  switch (reason) {
    case 'sha256-object-format':
      return 'sha256-object-format'
    case 'reftable-ref-storage':
      return 'reftable-ref-storage'
    case 'worktree-config-unreadable':
      return 'worktree-config'
    case 'active-git-operation':
      return 'active-git-operation'
    case 'sparse-checkout':
      return 'sparse-checkout'
    case 'core-autocrlf':
    case 'core-eol':
      return 'autocrlf-enabled'
    case 'gitattributes-transform':
      return 'gitattributes-filter'
    case 'core-excludes-file':
      return 'gitignore-changed'
    case 'config-unreadable':
    case 'config-includes':
    case 'invalid-head':
    case 'packed-refs-too-large':
      return 'refs-read-error'
    default:
      return 'refs-read-error'
  }
}

function mapIndexFallbackReason(reason: GitIndexFallbackReason): StatusFallbackReason {
  switch (reason) {
    case 'missing-index':
      return 'missing-index'
    case 'index-too-large':
    case 'too-many-entries':
      return 'index-too-large'
    case 'unsupported-hash-sha256':
      return 'sha256-object-format'
    default:
      return 'index-parse-error'
  }
}

function checkIndexCapabilitiesForFastStatus(
  indexCaps: GitIndexCapabilities
): StatusFallbackReason | null {
  if (indexCaps.hasSplitIndex) return 'split-index'
  if (indexCaps.hasSparseDir) return 'sparse-checkout'
  if (indexCaps.hasConflicts) return 'unmerged-conflict'
  if (indexCaps.hasSkipWorktree) return 'skip-worktree'
  if (indexCaps.hasIntentToAdd) return 'intent-to-add'
  if (indexCaps.hasUnknownMandatoryExtension) return 'index-parse-error'
  if (indexCaps.hasGitlinks) return 'submodule-changed'
  return null
}

function checkRefsHardCapabilitiesForFastStatus(
  caps: GitRepoCapabilities
): StatusFallbackReason | null {
  if (caps.objectFormat === 'sha256') return 'sha256-object-format'
  if (caps.refStorage === 'reftable') return 'reftable-ref-storage'
  if (caps.hasActiveOperation) return 'active-git-operation'
  if (caps.coreSparseCheckout) return 'sparse-checkout'
  if (caps.worktreeConfigError) return 'worktree-config'
  if (caps.configUnreadable || caps.hasConfigIncludes) return 'refs-read-error'
  if (caps.coreExcludesFile !== null) return 'gitignore-changed'
  return null
}

function buildCombinedRepoCapabilities(
  refsCaps: GitRepoCapabilities,
  indexCaps: GitIndexCapabilities | null,
  indexEntryCount: number,
  indexVersion: number | null,
  hasSubmodules: boolean
): RepoCapabilities {
  return {
    objectFormat: refsCaps.objectFormat,
    refStorage: refsCaps.refStorage,
    hasWorktreeConfig: refsCaps.worktreeConfig,
    autocrlf: refsCaps.coreAutocrlf,
    coreEol: refsCaps.coreEol,
    coreFileMode: refsCaps.coreFileMode,
    coreExcludesFile: refsCaps.coreExcludesFile,
    hasFsmonitor: refsCaps.coreFsmonitor,
    hasSparseCheckout: refsCaps.coreSparseCheckout,
    activeOperation: mapActiveOperation(refsCaps.activeOperations[0]),
    hasGitattributesFilter: refsCaps.hasTransformAttributes,
    hasSplitIndex: indexCaps?.hasSplitIndex ?? false,
    hasSparseDir: indexCaps?.hasSparseDir ?? false,
    hasUnmergedEntries: indexCaps?.hasConflicts ?? false,
    hasSkipWorktree: indexCaps?.hasSkipWorktree ?? false,
    hasIntentToAdd: indexCaps?.hasIntentToAdd ?? false,
    hasSubmodules,
    indexEntryCount,
    indexVersion
  }
}

function toAnchoredIndexEntry(entry: GitIndexEntry): AnchoredIndexEntry {
  return {
    path: entry.path,
    mode: entry.mode,
    oid: entry.oid,
    mtimeSec: entry.mtimeSec,
    mtimeNsec: entry.mtimeNsec,
    size: entry.size,
    stage: entry.stage,
    assumeValid: entry.assumeValid,
    skipWorktree: entry.skipWorktree,
    intentToAdd: entry.intentToAdd
  }
}

/**
 * Rebuild a complete {@link ParsedStatus} from immutable staged/conflict/untracked
 * slices plus freshly evaluated unstaged changes, preserving exact
 * `parseStatusPorcelainV2Z` dual-entry emission and `collectXyCategories`
 * two-sided (`MM`/`MD`/`AM`/`AD`) status classification parity.
 */
export function assembleParsedStatus(params: {
  repoRoot: string
  branch: string | null
  isDetached?: boolean
  porcelainBranchOid: string | null
  ahead: number | undefined
  behind: number | undefined
  stagedFiles: ReadonlyArray<ParsedStatus['files'][number]>
  conflictFiles: ReadonlyArray<ParsedStatus['files'][number]>
  unstagedMap: ReadonlyMap<string, 'M' | 'D'>
  untrackedFiles: ReadonlyArray<ParsedStatus['files'][number]>
}): ParsedStatus {
  const {
    repoRoot,
    branch,
    isDetached,
    porcelainBranchOid,
    ahead,
    behind,
    stagedFiles,
    conflictFiles,
    unstagedMap,
    untrackedFiles
  } = params

  const stagedByPath = new Map<string, ParsedStatus['files'][number]>()
  for (const file of stagedFiles) {
    stagedByPath.set(file.filename, file)
  }

  const conflictByPath = new Map<string, ParsedStatus['files'][number]>()
  for (const file of conflictFiles) {
    conflictByPath.set(file.filename, file)
  }

  const trackedPaths = Array.from(
    new Set<string>([
      ...stagedByPath.keys(),
      ...conflictByPath.keys(),
      ...unstagedMap.keys()
    ])
  ).sort(compareCodeUnit)

  const files: ParsedStatus['files'] = []
  const categories = new Set<GitChangeCategory>()

  for (const filename of trackedPaths) {
    const conflict = conflictByPath.get(filename)
    if (conflict) {
      categories.add('mod')
      files.push({ ...conflict })
      continue
    }

    const staged = stagedByPath.get(filename)
    const unstagedCode = unstagedMap.get(filename)
    const x = staged ? staged.status : '.'
    const y = unstagedCode ?? '.'

    // Classify combined XY per path so e.g. `AM` stays `added` and `MD` becomes `mixed`.
    collectXyCategories(`${x}${y}`, categories)

    if (staged) {
      files.push({ ...staged })
    }
    if (unstagedCode) {
      files.push(
        makeGitFileStatus({
          filename,
          status: unstagedCode,
          changeType: 'unstaged',
          repoRoot
        })
      )
    }
  }

  const sortedUntracked = [...untrackedFiles].sort((a, b) =>
    compareCodeUnit(a.filename, b.filename)
  )
  for (const file of sortedUntracked) {
    categories.add('add')
    files.push({ ...file })
  }

  return {
    branch,
    ...(isDetached !== undefined ? { isDetached } : {}),
    branchOid: porcelainBranchOid,
    ahead,
    behind,
    status: deriveTerminalGitStatus(categories),
    files
  }
}

// ---------------------------------------------------------------------------
// Async FS helpers
// ---------------------------------------------------------------------------

async function statTokenForFile(
  absPath: string
): Promise<{ exists: true; token: string; mtimeMs: number } | { exists: false; token: 'missing'; mtimeMs: 0 }> {
  try {
    const st = await fs.stat(absPath, { bigint: true })
    return {
      exists: true,
      token: `${st.mtimeNs}:${st.size}`,
      mtimeMs: Number(st.mtimeNs / 1_000_000n)
    }
  } catch {
    return { exists: false, token: 'missing', mtimeMs: 0 }
  }
}

async function statDirToken(absDir: string): Promise<string> {
  try {
    const st = await fs.stat(absDir, { bigint: true })
    if (!st.isDirectory()) return 'not-dir'
    return `${st.mtimeNs}:${st.size}`
  } catch {
    return 'missing'
  }
}

async function readIgnoreRulesToken(
  repoRoot: string,
  commonDir: string,
  nestedIgnorePaths: ReadonlyArray<string> = []
): Promise<string> {
  const targets = [
    join(repoRoot, '.gitignore'),
    join(commonDir, 'info', 'exclude'),
    join(repoRoot, '.gitmodules'),
    ...nestedIgnorePaths.map((rel) => join(repoRoot, rel))
  ]
  const tokens: string[] = []
  for (let i = 0; i < targets.length; i += DIR_STAT_BATCH_SIZE) {
    const batch = targets.slice(i, i + DIR_STAT_BATCH_SIZE)
    const results = await Promise.all(batch.map((abs) => statTokenForFile(abs)))
    for (const res of results) tokens.push(res.token)
  }
  return tokens.join('|')
}

async function readAttributesRulesToken(
  repoRoot: string,
  commonDir: string,
  nestedAttributePaths: ReadonlyArray<string> = []
): Promise<string> {
  const targets = [
    join(repoRoot, '.gitattributes'),
    join(commonDir, 'info', 'attributes'),
    ...nestedAttributePaths.map((rel) => join(repoRoot, rel))
  ]
  const tokens: string[] = []
  for (let i = 0; i < targets.length; i += DIR_STAT_BATCH_SIZE) {
    const batch = targets.slice(i, i + DIR_STAT_BATCH_SIZE)
    const results = await Promise.all(batch.map((abs) => statTokenForFile(abs)))
    for (const res of results) tokens.push(res.token)
  }
  return tokens.join('|')
}

interface NestedRuleFilesDiscovery {
  nestedIgnorePaths: string[]
  nestedAttributePaths: string[]
  hasNestedGitmodules: boolean
  capped: boolean
}

function collectNestedRuleFilePaths(
  indexEntries: ReadonlyArray<Pick<GitIndexEntry, 'path'>>,
  untrackedFiles: ReadonlyArray<Pick<ParsedStatus['files'][number], 'filename'>>
): NestedRuleFilesDiscovery {
  const ignoreSet = new Set<string>()
  const attrSet = new Set<string>()
  let hasNestedGitmodules = false
  let capped = false

  const visit = (relPath: string): void => {
    if (!relPath || !relPath.includes('/')) return
    const lower = relPath.toLowerCase()
    if (lower.endsWith('/.gitignore')) {
      if (ignoreSet.size >= MAX_NESTED_RULE_FILES) {
        capped = true
        return
      }
      ignoreSet.add(relPath)
    } else if (lower.endsWith('/.gitattributes')) {
      if (attrSet.size >= MAX_NESTED_RULE_FILES) {
        capped = true
        return
      }
      attrSet.add(relPath)
    } else if (lower.endsWith('/.gitmodules')) {
      hasNestedGitmodules = true
      if (ignoreSet.size < MAX_NESTED_RULE_FILES) {
        ignoreSet.add(relPath)
      }
    }
  }

  for (let i = 0; i < indexEntries.length; i += 1) {
    visit(indexEntries[i].path)
  }
  for (let i = 0; i < untrackedFiles.length; i += 1) {
    visit(untrackedFiles[i].filename)
  }

  return {
    nestedIgnorePaths: Array.from(ignoreSet).sort(compareCodeUnit),
    nestedAttributePaths: Array.from(attrSet).sort(compareCodeUnit),
    hasNestedGitmodules,
    capped
  }
}

/**
 * Inspect nested `.gitattributes` files for transform/filter directives.
 * Returns `true` conservatively if any file contains transform attributes,
 * exceeds `MAX_GIT_ATTRIBUTES_BYTES`, or cannot be read (other than ENOENT).
 */
async function inspectNestedGitattributesTransform(
  repoRoot: string,
  nestedAttributePaths: ReadonlyArray<string>
): Promise<boolean> {
  if (nestedAttributePaths.length === 0) return false
  for (const relPath of nestedAttributePaths) {
    const absPath = join(repoRoot, relPath)
    try {
      const st = await fs.stat(absPath)
      if (!st.isFile()) continue
      if (st.size > MAX_GIT_ATTRIBUTES_BYTES) return true
      const content = await fs.readFile(absPath, 'utf8')
      if (detectTransformGitAttributes(content).length > 0) {
        return true
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      return true
    }
  }
  return false
}

async function snapshotDirMtimes(
  repoRoot: string,
  relDirs: ReadonlyArray<string>
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (let i = 0; i < relDirs.length; i += DIR_STAT_BATCH_SIZE) {
    const batch = relDirs.slice(i, i + DIR_STAT_BATCH_SIZE)
    const tokens = await Promise.all(
      batch.map((relDir) => statDirToken(relDir ? join(repoRoot, relDir) : repoRoot))
    )
    for (let j = 0; j < batch.length; j += 1) {
      out.set(batch[j], tokens[j])
    }
  }
  return out
}

async function haveTrackedDirsChanged(
  repoRoot: string,
  expected: ReadonlyMap<string, string>
): Promise<boolean> {
  const entries = Array.from(expected.entries())
  for (let i = 0; i < entries.length; i += DIR_STAT_BATCH_SIZE) {
    const batch = entries.slice(i, i + DIR_STAT_BATCH_SIZE)
    const current = await Promise.all(
      batch.map(([relDir]) => statDirToken(relDir ? join(repoRoot, relDir) : repoRoot))
    )
    for (let j = 0; j < batch.length; j += 1) {
      if (current[j] !== batch[j][1]) {
        return true
      }
    }
  }
  return false
}

async function hasGitmodulesFile(repoRoot: string): Promise<boolean> {
  try {
    const st = await fs.stat(join(repoRoot, '.gitmodules'))
    return st.isFile()
  } catch {
    return false
  }
}

function buildStagedOidsFromIndex(
  stagedFiles: ReadonlyArray<ParsedStatus['files'][number]>,
  trackedEntries: ReadonlyMap<string, AnchoredIndexEntry>
): Map<string, string> {
  const out = new Map<string, string>()
  for (const file of stagedFiles) {
    if (file.status === 'D') continue
    const entry = trackedEntries.get(file.filename)
    if (entry?.oid) {
      out.set(file.filename, entry.oid)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// GitFastStatusEngine
// ---------------------------------------------------------------------------

export class GitFastStatusEngine implements GitStatusEngine {
  readonly kind: GitStatusEngineKind = 'ts-fast'

  private readonly runCliStatusFn: RunCliStatusFn
  private readonly nativeSidecar: NativeGitSidecarAdapter | null
  private readonly aheadBehindCache: AheadBehindPairCache
  private readonly racyGitGuardMs: number
  private readonly maxHashFileBytes: number
  private readonly maxIndexEntries: number
  private readonly maxTrackedDirs: number
  private readonly maxUntargetedTrackedFiles: number
  private readonly fullCliCeilingMs: number | null
  private readonly platform: NodeJS.Platform
  private readonly isSmbRepoFn: (repoRoot: string) => boolean
  private readonly shouldDisableFileModeFn: (repoRoot: string) => boolean
  private readonly getCrossRepoExcludesFn: (repoRoot: string) => Promise<string[]>
  private readonly nowFn: () => number

  private readonly baselines = new Map<string, InternalBaseline>()
  private globalEpoch = 0
  private readonly repoEpochs = new Map<string, number>()
  private totalCalls = 0
  private tsFastHits = 0
  private sidecarHits = 0
  private cliFallbacks = 0
  private cliSpawns = 0
  private readonly fallbackReasons = new Map<string, number>()

  constructor(options: GitFastStatusEngineOptions) {
    this.runCliStatusFn = options.runCliStatus
    this.nativeSidecar = options.nativeSidecar ?? null
    this.aheadBehindCache = options.aheadBehindCache ?? new AheadBehindPairCache()
    this.racyGitGuardMs = options.racyGitGuardMs ?? FAST_STATUS_DEFAULT_RACY_GIT_GUARD_MS
    this.maxHashFileBytes = options.maxHashFileBytes ?? FAST_STATUS_DEFAULT_MAX_HASH_FILE_BYTES
    this.maxIndexEntries = options.maxIndexEntries ?? FAST_STATUS_DEFAULT_MAX_INDEX_ENTRIES
    this.maxTrackedDirs = options.maxTrackedDirs ?? FAST_STATUS_DEFAULT_MAX_TRACKED_DIRS
    this.maxUntargetedTrackedFiles =
      options.maxUntargetedTrackedFiles ?? FAST_STATUS_DEFAULT_MAX_UNTARGETED_TRACKED_FILES
    this.fullCliCeilingMs = options.fullCliCeilingMs ?? null
    this.platform = options.platform ?? process.platform
    this.isSmbRepoFn =
      options.isSmbRepo ?? ((root: string) => isRemoteNetworkPath(root, { platform: this.platform }))
    this.shouldDisableFileModeFn =
      options.shouldDisableFileMode ??
      ((root: string) => shouldDisableCoreFileModeForRemotePath(root, { platform: this.platform }))
    this.getCrossRepoExcludesFn =
      options.getCrossRepoExcludes ??
      ((root: string) => getWindowsSmbRepoCrossLinkfileExcludes(root, { platform: this.platform }))
    this.nowFn = options.now ?? (() => Date.now())
  }

  private captureEpoch(repoKey: string): { global: number; repo: number } {
    return {
      global: this.globalEpoch,
      repo: this.repoEpochs.get(repoKey) ?? 0
    }
  }

  private isEpochCurrent(repoKey: string, captured: { global: number; repo: number }): boolean {
    return (
      this.globalEpoch === captured.global &&
      (this.repoEpochs.get(repoKey) ?? 0) === captured.repo
    )
  }

  private bumpRepoEpoch(repoKey: string): void {
    const next = (this.repoEpochs.get(repoKey) ?? 0) + 1
    this.repoEpochs.set(repoKey, next)
    if (this.repoEpochs.size > MAX_REPO_EPOCH_ENTRIES) {
      this.globalEpoch += 1
      this.repoEpochs.clear()
    }
  }

  async computeStatus(ctx: StatusComputeContext): Promise<StatusComputeResult> {
    const startedAt = ctx.now ?? this.nowFn()
    this.totalCalls += 1

    const repoRoot = normalizeGitFsPath(ctx.repoRoot, this.platform)
    const gitDir = normalizeGitFsPath(ctx.gitDir, this.platform)
    const repoKey = normalizeEngineRepoKey(repoRoot, this.platform)
    const startEpoch = this.captureEpoch(repoKey)

    // 1. Read HEAD / refs / upstream / capabilities purely from disk (0 spawns).
    const refs = await readGitRefsFs({
      gitDir,
      commonDir: ctx.commonDir ? normalizeGitFsPath(ctx.commonDir, this.platform) : undefined,
      repoRoot,
      aheadBehindCache: this.aheadBehindCache
    })
    const commonDir = refs.commonDir

    const fallbackToAuthoritative = async (
      reason: StatusFallbackReason,
      allowSidecar: boolean
    ): Promise<StatusComputeResult> => {
      return await this.runAuthoritativeAndAnchor({
        repoKey,
        repoRoot,
        gitDir,
        commonDir,
        refs,
        reason,
        allowSidecar,
        changedPathsHint: ctx.changedPathsHint,
        startedAt,
        startEpoch
      })
    }

    // 2. Explicit force or attach/revalidate always establishes an authoritative anchor.
    if (ctx.forceCli) {
      return await fallbackToAuthoritative('forced', false)
    }
    if (ctx.trigger === 'attach' || ctx.trigger === 'revalidate') {
      return await fallbackToAuthoritative('forced', true)
    }

    // 3. Validate zero-spawn refs + hard capability gates before consulting baseline
    //    so active ops / sha256 / reftable report their exact fallback reason.
    if (!refs.ok) {
      return await fallbackToAuthoritative(mapRefsFallbackReason(refs.fallbackReason), true)
    }
    const hardRefsReason = checkRefsHardCapabilitiesForFastStatus(refs.capabilities)
    if (hardRefsReason) {
      return await fallbackToAuthoritative(hardRefsReason, true)
    }

    const baseline = this.baselines.get(repoKey)
    if (!baseline) {
      return await fallbackToAuthoritative('no-baseline', true)
    }

    // 4. Verify baseline structural invariants: capabilities / branch / HEAD OID / index stat / ignore rules.
    if (baseline.unsupportedReason !== null) {
      return await fallbackToAuthoritative(baseline.unsupportedReason, true)
    }
    if (baseline.hasGitlinks) {
      return await fallbackToAuthoritative('submodule-changed', true)
    }
    if (
      refs.branch !== baseline.branch ||
      refs.porcelainBranchOid !== baseline.porcelainBranchOid
    ) {
      return await fallbackToAuthoritative('head-changed', true)
    }

    const indexStat = await statTokenForFile(join(gitDir, 'index'))
    if (!indexStat.exists) {
      if (!baseline.missingIndex) {
        return await fallbackToAuthoritative('index-changed', true)
      }
      // Unborn repo with no index yet: fall back to CLI to track untracked files accurately.
      return await fallbackToAuthoritative('missing-index', true)
    }
    if (indexStat.token !== baseline.indexStatToken) {
      return await fallbackToAuthoritative('index-changed', true)
    }

    // Check upstream ahead/behind resolution.
    if (refs.aheadBehind.needsCliAnchor) {
      return await fallbackToAuthoritative('upstream-uncached', true)
    }
    const resolvedAhead =
      refs.aheadBehind.status === 'no-upstream' ? undefined : refs.aheadBehind.ahead
    const resolvedBehind =
      refs.aheadBehind.status === 'no-upstream' ? undefined : refs.aheadBehind.behind

    // Check root + nested `.gitignore`, `info/exclude`, `.gitmodules`, and `.gitattributes` changes.
    const [currentIgnoreToken, currentAttributesToken] = await Promise.all([
      readIgnoreRulesToken(repoRoot, commonDir, baseline.nestedIgnorePaths),
      readAttributesRulesToken(repoRoot, commonDir, baseline.nestedAttributePaths)
    ])
    if (currentIgnoreToken !== baseline.ignoreRulesToken) {
      return await fallbackToAuthoritative('gitignore-changed', true)
    }
    if (currentAttributesToken !== baseline.attributesRulesToken) {
      return await fallbackToAuthoritative('gitattributes-filter', true)
    }

    // Optional periodic ceiling on untargeted reconciles.
    const nowMs = ctx.now ?? this.nowFn()
    const hasHints = Boolean(ctx.changedPathsHint && ctx.changedPathsHint.length > 0)
    if (
      !hasHints &&
      this.fullCliCeilingMs !== null &&
      nowMs - baseline.lastFullCliAt >= this.fullCliCeilingMs
    ) {
      return await fallbackToAuthoritative('ceiling-expired', true)
    }

    // 5. Decide targeted watcher fast-path vs untargeted reconcile path.
    const minimalCheckstat = this.isSmbRepoFn(repoRoot)
    const disableRemoteFileMode = this.shouldDisableFileModeFn(repoRoot)
    const pathsToEvaluate = new Set<string>()

    if (hasHints && ctx.changedPathsHint) {
      let sawNonGitHint = false
      let crossRepoExcludes: string[] | null = null
      for (const rawHint of ctx.changedPathsHint) {
        const rel = toRepoRelativeHintPath(rawHint, repoRoot, this.platform)
        if (rel === null || rel === '') {
          // Repo root or unresolvable external hint -> conservative CLI fallback.
          return await fallbackToAuthoritative('dir-mtime-changed', true)
        }
        if (isDotGitRelativePath(rel)) {
          // `.git/HEAD`, `.git/index`, `.git/config`, `.git/info/exclude`, and
          // active-op sentinels were already checked above.
          continue
        }
        if (!baseline.trackedEntries.has(rel)) {
          // On remote SMB/network repos (Windows, macOS, Linux), ignore watcher
          // hints inside foreign cross-repo `.repo/manifest.xml` `<linkfile>`
          // destinations (dereferenced by Samba, not part of this repository's
          // working tree).
          if (minimalCheckstat) {
            if (crossRepoExcludes === null) {
              crossRepoExcludes = await this.getCrossRepoExcludesFn(repoRoot)
            }
            if (isPathCoveredByRepoExcludes(rel, crossRepoExcludes, this.platform)) {
              continue
            }
          }
          const ruleKind = isIgnoreOrAttributesHint(rel)
          if (ruleKind === 'gitignore') {
            return await fallbackToAuthoritative('gitignore-changed', true)
          }
          if (ruleKind === 'gitattributes') {
            return await fallbackToAuthoritative('gitattributes-filter', true)
          }
          // Untracked file created/edited/deleted or directory event -> let CLI
          // evaluate `.gitignore` / nested ignore rules with 100% fidelity.
          return await fallbackToAuthoritative('untracked-changed', true)
        }
        sawNonGitHint = true
        const ruleKind = isIgnoreOrAttributesHint(rel)
        if (ruleKind === 'gitignore') {
          return await fallbackToAuthoritative('gitignore-changed', true)
        }
        if (ruleKind === 'gitattributes') {
          return await fallbackToAuthoritative('gitattributes-filter', true)
        }
        pathsToEvaluate.add(rel)
      }

      // If every hinted path was inside `.git/` (e.g. a non-active tag/ref update),
      // verify tracked dirs + untracked + all tracked files below before reusing baseline.
      if (!sawNonGitHint) {
        const untargetedFallback = await this.prepareUntargetedReconcile(
          baseline,
          repoRoot,
          nowMs,
          pathsToEvaluate
        )
        if (untargetedFallback) {
          return await fallbackToAuthoritative(untargetedFallback, true)
        }
      }
    } else {
      const untargetedFallback = await this.prepareUntargetedReconcile(
        baseline,
        repoRoot,
        nowMs,
        pathsToEvaluate
      )
      if (untargetedFallback) {
        return await fallbackToAuthoritative(untargetedFallback, true)
      }
    }

    // 6. Evaluate candidate tracked files in bounded parallel batches via `lstat` + SHA-1.
    // On remote network mounts (Windows SMB/UNC, non-UNC DRIVE_REMOTE, or POSIX
    // SMB/NFS/SSHFS) of Linux-cloned repos, timestamp quantization differs from
    // Linux ext4 1ns `.git/index` mtimeNsec; match `core.checkstat=minimal`
    // (whole-second mtime + size, keeping the racy-git guard).
    const effectiveCaps: GitRepoCapabilities = baseline.hasNestedTransformAttributes
      ? { ...refs.capabilities, hasTransformAttributes: true }
      : refs.capabilities

    const nextUnstagedMap = new Map(baseline.unstagedMap)
    const evalList = Array.from(pathsToEvaluate)
    for (let i = 0; i < evalList.length; i += FILE_EVAL_BATCH_SIZE) {
      const batch = evalList.slice(i, i + FILE_EVAL_BATCH_SIZE)
      const entriesBatch: AnchoredIndexEntry[] = []
      for (const relPath of batch) {
        const entry = baseline.trackedEntries.get(relPath)
        if (!entry) {
          return await fallbackToAuthoritative('untracked-changed', true)
        }
        entriesBatch.push(entry)
      }
      const outcomes = await Promise.all(
        entriesBatch.map((entry) =>
          this.evaluateTrackedFile(
            repoRoot,
            entry,
            baseline.indexMtimeMs,
            baseline.lastFullCliAt,
            effectiveCaps,
            nowMs,
            minimalCheckstat,
            disableRemoteFileMode
          )
        )
      )
      for (let j = 0; j < batch.length; j += 1) {
        const relPath = batch[j]
        const outcome = outcomes[j]
        if (outcome.kind === 'fallback') {
          return await fallbackToAuthoritative(outcome.reason, true)
        }
        if (outcome.kind === 'clean') {
          nextUnstagedMap.delete(relPath)
        } else if (outcome.kind === 'modified') {
          nextUnstagedMap.set(relPath, 'M')
        } else {
          nextUnstagedMap.set(relPath, 'D')
        }
      }
    }

    // 7. Assemble exact `ParsedStatus` and commit delta ONLY if epoch is still current
    //    (prevents an in-flight call from resurrecting a cleared/disposed baseline).
    const parsed = assembleParsedStatus({
      repoRoot,
      branch: refs.branch,
      isDetached: refs.isDetached,
      porcelainBranchOid: refs.porcelainBranchOid,
      ahead: resolvedAhead,
      behind: resolvedBehind,
      stagedFiles: baseline.stagedFiles,
      conflictFiles: baseline.conflictFiles,
      unstagedMap: nextUnstagedMap,
      untrackedFiles: baseline.untrackedFiles
    })

    if (this.isEpochCurrent(repoKey, startEpoch) && this.baselines.get(repoKey) === baseline) {
      baseline.unstagedMap = nextUnstagedMap
      baseline.upstreamRef = refs.upstreamRef
      baseline.upstreamOid = refs.upstreamOid
      baseline.ahead = resolvedAhead
      baseline.behind = resolvedBehind
      baseline.refsCapabilities = effectiveCaps
      baseline.anchoredAt = nowMs
      baseline.unstagedFiles = parsed.files.filter((f) => f.changeType === 'unstaged')
    }

    this.tsFastHits += 1
    const durationMs = Math.max(0, (ctx.now ?? this.nowFn()) - startedAt)
    return {
      parsed,
      engine: 'ts-fast',
      fallbackReason: null,
      spawned: false,
      durationMs,
      stagedOids: baseline.stagedOids ? new Map(baseline.stagedOids) : new Map(),
      capabilities: baseline.capabilities
    }
  }

  /** Clear cached baseline for a single repository and invalidate in-flight writes. */
  clear(repoRoot: string): void {
    const repoKey = normalizeEngineRepoKey(repoRoot, this.platform)
    this.baselines.delete(repoKey)
    this.bumpRepoEpoch(repoKey)
  }

  invalidateRepo(repoRoot: string): void {
    this.clear(repoRoot)
  }

  disposeRepo(repoRoot: string): void {
    this.clear(repoRoot)
  }

  /** Clear all baselines and cached `(headOid, upstreamOid)` pairs, invalidating in-flight writes. */
  clearAll(): void {
    this.globalEpoch += 1
    this.repoEpochs.clear()
    this.baselines.clear()
    this.aheadBehindCache.clear()
  }

  async disposeAll(): Promise<void> {
    this.clearAll()
    if (this.nativeSidecar) {
      await this.nativeSidecar.dispose()
    }
  }

  getBaseline(repoRoot: string): AnchoredBaseline | undefined {
    return this.baselines.get(normalizeEngineRepoKey(repoRoot, this.platform))
  }

  getStats(): GitFastStatusEngineStats {
    const reasons: Record<string, number> = {}
    for (const [k, v] of this.fallbackReasons) {
      reasons[k] = v
    }
    return {
      totalCalls: this.totalCalls,
      tsFastHits: this.tsFastHits,
      sidecarHits: this.sidecarHits,
      cliFallbacks: this.cliFallbacks,
      cliSpawns: this.cliSpawns,
      baselineCount: this.baselines.size,
      aheadBehindCacheSize: this.aheadBehindCache.size(),
      fallbackReasons: reasons
    }
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private recordFallbackReason(reason: StatusFallbackReason): void {
    this.fallbackReasons.set(reason, (this.fallbackReasons.get(reason) ?? 0) + 1)
  }

  /**
   * Untargeted reconcile validation (no watcher file hints).
   * Checks racy-git window, tracked directory mtimes, known untracked file
   * existence, and queues ALL tracked entries (up to `maxUntargetedTrackedFiles`)
   * so in-place edits to previously clean tracked files are always detected
   * without spawning CLI `git` (e.g. silent-watcher `GSM-19` & `focus-resync`).
   */
  private async prepareUntargetedReconcile(
    baseline: InternalBaseline,
    repoRoot: string,
    nowMs: number,
    pathsToEvaluate: Set<string>
  ): Promise<StatusFallbackReason | null> {
    // Untargeted racy-git guard: if `.git/index` was written within the guard
    // window (or within the SMB future-skew guard window), an unhinted tracked
    // file could have been edited in the same timestamp quantum -> verify via CLI.
    if (isIndexMtimeRacy(baseline.indexMtimeMs, nowMs, this.racyGitGuardMs, baseline.lastFullCliAt)) {
      return 'racy-git'
    }

    if (baseline.trackedDirsCapped) {
      return 'dir-mtime-changed'
    }

    const dirsChanged = await haveTrackedDirsChanged(repoRoot, baseline.trackedDirMtimes)
    if (dirsChanged) {
      return 'dir-mtime-changed'
    }

    // Verify previously known untracked files still exist (if deleted or replaced,
    // delegate to CLI so untracked list stays exact).
    for (const untracked of baseline.untrackedFiles) {
      const absPath = join(repoRoot, untracked.filename)
      try {
        await fs.lstat(absPath)
      } catch {
        return 'untracked-changed'
      }
    }

    // Bounded full tracked-entry lstat scan: clean entries match index stat in
    // O(1) without reading file bytes; edited clean files are hashed in-process.
    if (baseline.trackedEntries.size > this.maxUntargetedTrackedFiles) {
      return 'index-too-large'
    }

    for (const relPath of baseline.trackedEntries.keys()) {
      pathsToEvaluate.add(relPath)
    }
    for (const relPath of baseline.unstagedMap.keys()) {
      pathsToEvaluate.add(relPath)
    }
    return null
  }

  /**
   * Evaluate one tracked file against its `.git/index` entry via `fs.lstat`
   * and (only when stat differs or racy-git) in-process SHA-1 blob hashing.
   */
  private async evaluateTrackedFile(
    repoRoot: string,
    entry: AnchoredIndexEntry,
    indexMtimeMs: number,
    lastFullCliAt: number,
    refsCaps: GitRepoCapabilities,
    nowMs: number,
    minimalCheckstat: boolean,
    disableRemoteFileMode: boolean
  ): Promise<TrackedFileEvalOutcome> {
    if (entry.assumeValid) {
      return { kind: 'clean' }
    }

    const absPath = join(repoRoot, entry.path)
    let st: Awaited<ReturnType<typeof fs.lstat>>
    try {
      st = await fs.lstat(absPath, { bigint: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'deleted' }
      }
      return { kind: 'fallback', reason: 'other' }
    }

    // Symlink index entry (`0o120000`)
    if (entry.mode === GIT_MODE_SYMLINK) {
      if (this.platform === 'win32') {
        // Windows `core.symlinks` may check out symlinks as plain text files.
        return { kind: 'fallback', reason: 'other' }
      }
      if (st.isDirectory()) {
        return { kind: 'fallback', reason: 'dir-mtime-changed' }
      }
      if (!st.isSymbolicLink()) {
        // Typechange (`.T`, e.g. symlink replaced by regular file): delegate to
        // CLI so exact `parseStatusPorcelainV2Z` semantics are preserved.
        return { kind: 'fallback', reason: 'other' }
      }
      const statClean = this.isStatCleanNonRacy(
        st,
        entry,
        indexMtimeMs,
        lastFullCliAt,
        nowMs,
        minimalCheckstat
      )
      if (statClean) {
        return { kind: 'clean' }
      }
      try {
        const targetBuf = await fs.readlink(absPath, { encoding: 'buffer' })
        const actualOid = computeGitBlobSha1(targetBuf)
        return actualOid === entry.oid ? { kind: 'clean' } : { kind: 'modified' }
      } catch {
        return { kind: 'fallback', reason: 'other' }
      }
    }

    // Regular or executable file (`0o100644` / `0o100755`)
    if (entry.mode !== GIT_MODE_REGULAR && entry.mode !== GIT_MODE_EXECUTABLE) {
      return { kind: 'fallback', reason: 'other' }
    }

    if (st.isDirectory()) {
      // Tracked file replaced by a directory (may contain untracked files).
      return { kind: 'fallback', reason: 'dir-mtime-changed' }
    }
    if (!st.isFile()) {
      // Typechange (`.T`, e.g. regular file replaced by symlink): delegate to
      // CLI so exact `parseStatusPorcelainV2Z` semantics are preserved.
      return { kind: 'fallback', reason: 'other' }
    }

    // Executable bit check (honors `core.fileMode`; disabled on Windows and on
    // remote SMB/CIFS/WebDAV/AFP mounts whose permission bits are synthesized).
    const trustFileMode =
      this.platform === 'win32' || disableRemoteFileMode ? false : (refsCaps.coreFileMode ?? true)
    if (trustFileMode) {
      const worktreeExec = (Number(st.mode) & 0o100) !== 0
      const indexExec = entry.mode === GIT_MODE_EXECUTABLE
      if (worktreeExec !== indexExec) {
        return { kind: 'modified' }
      }
    }

    // Fast stat-match shortcut (valid only when NOT racy-git).
    if (this.isStatCleanNonRacy(st, entry, indexMtimeMs, lastFullCliAt, nowMs, minimalCheckstat)) {
      return { kind: 'clean' }
    }

    // Stat differs or entry is racy-git -> verify content SHA-1 ONLY when no
    // CRLF/EOL/filter transform can disagree with raw disk bytes.
    const hazard = classifyContentHashHazard(refsCaps, this.platform)
    if (hazard) {
      return { kind: 'fallback', reason: hazard }
    }

    if (st.size > BigInt(this.maxHashFileBytes)) {
      return { kind: 'fallback', reason: 'other' }
    }

    try {
      const content = await fs.readFile(absPath)
      const actualOid = computeGitBlobSha1(content)
      return actualOid === entry.oid ? { kind: 'clean' } : { kind: 'modified' }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { kind: 'deleted' }
      }
      return { kind: 'fallback', reason: 'other' }
    }
  }

  private isStatCleanNonRacy(
    st: { mtimeNs: bigint; size: bigint },
    entry: AnchoredIndexEntry,
    indexMtimeMs: number,
    lastFullCliAt: number,
    nowMs: number,
    minimalCheckstat = false
  ): boolean {
    // Racy-git guard: do not trust stat cache if index was just written or the
    // entry's mtime is at or after the index's mtime (same-second race).
    const entryMtimeMs = entry.mtimeSec * 1000 + Math.floor(entry.mtimeNsec / 1_000_000)
    const indexMtimeSec = Math.floor(indexMtimeMs / 1000)
    if (
      isIndexMtimeRacy(indexMtimeMs, nowMs, this.racyGitGuardMs, lastFullCliAt) ||
      entryMtimeMs >= indexMtimeMs ||
      entry.mtimeSec >= indexMtimeSec
    ) {
      return false
    }

    if (st.size !== BigInt(entry.size)) {
      return false
    }
    if (st.mtimeNs < 0n) {
      // Pre-1970 negative timestamps cannot safely compare via uint32 `>>> 0`.
      return false
    }

    const stMtimeSec = Number(st.mtimeNs / 1_000_000_000n) >>> 0
    const stMtimeNsec = Number(st.mtimeNs % 1_000_000_000n) >>> 0
    if (stMtimeSec !== entry.mtimeSec) {
      return false
    }
    if (!minimalCheckstat && entry.mtimeNsec !== 0 && stMtimeNsec !== entry.mtimeNsec) {
      return false
    }
    return true
  }

  private async runAuthoritativeAndAnchor(params: {
    repoKey: string
    repoRoot: string
    gitDir: string
    commonDir: string
    refs: GitRefsFsResult
    reason: StatusFallbackReason
    allowSidecar: boolean
    changedPathsHint?: ReadonlyArray<string>
    startedAt: number
    startEpoch: { global: number; repo: number }
  }): Promise<StatusComputeResult> {
    const {
      repoKey,
      repoRoot,
      gitDir,
      commonDir,
      refs,
      reason,
      allowSidecar,
      changedPathsHint,
      startedAt,
      startEpoch
    } = params

    // Optional Phase 4B pluggable native sidecar slot (tried before CLI spawn).
    if (allowSidecar && this.nativeSidecar && this.nativeSidecar.isAvailable()) {
      try {
        const sidecarRes = await this.nativeSidecar.computeStatus({
          repoRoot,
          gitDir,
          commonDir,
          changedPathsHint,
          ignoreSubmodules: 'dirty',
          untracked: 'all'
        })
        if (sidecarRes && sidecarRes.ok) {
          this.sidecarHits += 1
          const anchor = await this.tryStoreBaseline({
            repoKey,
            repoRoot,
            gitDir,
            commonDir,
            refs,
            parsed: sidecarRes.parsed,
            rawPorcelainV2Z: undefined,
            sourceEngine: 'gix-sidecar',
            startEpoch
          })
          return {
            parsed: sidecarRes.parsed,
            engine: 'gix-sidecar',
            fallbackReason: null,
            spawned: false,
            durationMs: Math.max(0, this.nowFn() - startedAt),
            stagedOids: anchor.stagedOids,
            capabilities: anchor.capabilities
          }
        }
      } catch {
        // Sidecar fault must never break status; degrade transparently to CLI git.
      }
    }

    // Authoritative CLI `git status --porcelain=2 --branch -z`.
    this.cliFallbacks += 1
    this.cliSpawns += 1
    this.recordFallbackReason(reason)

    const rawStdout = await this.runCliStatusFn(repoRoot, gitDir)
    const parsed = parseStatusPorcelainV2Z(rawStdout, repoRoot)

    const anchor = await this.tryStoreBaseline({
      repoKey,
      repoRoot,
      gitDir,
      commonDir,
      refs,
      parsed,
      rawPorcelainV2Z: rawStdout,
      sourceEngine: 'cli-fallback',
      startEpoch
    })

    const invalidHeadDetected =
      !refs.ok &&
      refs.capabilities.refStorage !== 'reftable' &&
      refs.capabilities.objectFormat !== 'sha256' &&
      refs.fallbackReason !== 'packed-refs-too-large'

    return {
      parsed,
      engine: 'cli-fallback',
      fallbackReason: reason,
      spawned: true,
      durationMs: Math.max(0, this.nowFn() - startedAt),
      rawPorcelainV2Z: rawStdout,
      stagedOids: anchor.stagedOids,
      capabilities: anchor.capabilities,
      ...(invalidHeadDetected ? { invalidHeadDetected: true } : {})
    }
  }

  private async tryStoreBaseline(params: {
    repoKey: string
    repoRoot: string
    gitDir: string
    commonDir: string
    refs: GitRefsFsResult
    parsed: ParsedStatus
    rawPorcelainV2Z: string | undefined
    sourceEngine: 'cli-fallback' | 'gix-sidecar'
    startEpoch: { global: number; repo: number }
  }): Promise<{
    stagedOids: Map<string, string>
    capabilities: RepoCapabilities | undefined
  }> {
    const {
      repoKey,
      repoRoot,
      gitDir,
      commonDir,
      refs,
      parsed,
      rawPorcelainV2Z,
      sourceEngine,
      startEpoch
    } = params

    const cliStagedOids =
      rawPorcelainV2Z !== undefined ? extractPorcelainV2StagedOids(rawPorcelainV2Z) : null

    // If clear/clearAll/disposeAll ran while we were awaiting CLI/sidecar, do
    // NOT resurrect baselines or ahead/behind cache entries.
    if (!this.isEpochCurrent(repoKey, startEpoch)) {
      return { stagedOids: cliStagedOids ?? new Map(), capabilities: undefined }
    }

    // Populate immutable `(headOid, upstreamOid) -> (ahead, behind)` cache only
    // when CLI observed the same HEAD OID as our pre-CLI refs snapshot AND
    // globalEpoch did not advance.
    if (
      this.globalEpoch === startEpoch.global &&
      refs.ok &&
      refs.branchOid &&
      refs.upstreamOid &&
      parsed.branchOid === refs.branchOid &&
      parsed.ahead !== undefined &&
      parsed.behind !== undefined
    ) {
      this.aheadBehindCache.set(refs.branchOid, refs.upstreamOid, {
        ahead: parsed.ahead,
        behind: parsed.behind
      })
    }

    // Read `.git/index` + stat token to anchor baseline for subsequent zero-spawn calls.
    const [indexStat, indexParsed, gitmodulesPresent] = await Promise.all([
      statTokenForFile(join(gitDir, 'index')),
      readGitIndexFile(gitDir, {
        maxEntries: this.maxIndexEntries,
        allowMissingIndex: true
      }),
      hasGitmodulesFile(repoRoot)
    ])

    const stagedFiles = parsed.files.filter((f) => f.changeType === 'staged')
    const conflictFiles = parsed.files.filter((f) => f.changeType === 'conflict')
    const unstagedFiles = parsed.files.filter((f) => f.changeType === 'unstaged')
    const untrackedFiles = parsed.files.filter((f) => f.changeType === 'untracked')

    if (!indexParsed.ok) {
      const indexErrReason = mapIndexFallbackReason(indexParsed.fallbackReason)
      const fallbackCaps = buildCombinedRepoCapabilities(
        refs.capabilities,
        null,
        indexParsed.entryCount ?? 0,
        indexParsed.version ?? null,
        gitmodulesPresent
      )
      if (!this.isEpochCurrent(repoKey, startEpoch)) {
        return { stagedOids: cliStagedOids ?? new Map(), capabilities: fallbackCaps }
      }
      const [ignoreRulesToken, attributesRulesToken] = await Promise.all([
        readIgnoreRulesToken(repoRoot, commonDir),
        readAttributesRulesToken(repoRoot, commonDir)
      ])
      if (!this.isEpochCurrent(repoKey, startEpoch)) {
        return { stagedOids: cliStagedOids ?? new Map(), capabilities: fallbackCaps }
      }
      const nowMs = this.nowFn()
      this.baselines.set(repoKey, {
        repoRoot,
        gitDir,
        commonDir,
        branch: parsed.branch,
        branchOid: refs.branchOid,
        porcelainBranchOid: parsed.branchOid,
        upstreamRef: refs.upstreamRef,
        upstreamOid: refs.upstreamOid,
        ahead: parsed.ahead,
        behind: parsed.behind,
        indexStatToken: indexStat.token,
        indexMtimeMs: indexStat.mtimeMs,
        stagedFiles,
        conflictFiles,
        unstagedFiles,
        untrackedFiles,
        stagedOids: cliStagedOids ?? new Map(),
        trackedEntries: new Map(),
        trackedDirMtimes: new Map(),
        trackedDirsCapped: true,
        capabilities: fallbackCaps,
        anchoredAt: nowMs,
        lastFullCliAt: nowMs,
        sourceEngine,
        unstagedMap: new Map(),
        ignoreRulesToken,
        attributesRulesToken,
        nestedIgnorePaths: [],
        nestedAttributePaths: [],
        hasNestedTransformAttributes: false,
        refsCapabilities: refs.capabilities,
        hasGitlinks: gitmodulesPresent,
        missingIndex: indexParsed.fallbackReason === 'missing-index',
        unsupportedReason: indexErrReason
      })
      return {
        stagedOids: cliStagedOids ?? new Map(),
        capabilities: fallbackCaps
      }
    }

    // Discover nested tracked/untracked `.gitignore`, `.gitattributes`, and `.gitmodules`.
    const nestedRules = collectNestedRuleFilePaths(indexParsed.entries, untrackedFiles)
    const [ignoreRulesToken, attributesRulesToken, hasNestedTransformAttributes] =
      await Promise.all([
        readIgnoreRulesToken(repoRoot, commonDir, nestedRules.nestedIgnorePaths),
        readAttributesRulesToken(repoRoot, commonDir, nestedRules.nestedAttributePaths),
        nestedRules.capped
          ? Promise.resolve(true)
          : inspectNestedGitattributesTransform(repoRoot, nestedRules.nestedAttributePaths)
      ])

    const indexCapReason = checkIndexCapabilitiesForFastStatus(indexParsed.capabilities)
    const hasSubmodules =
      indexParsed.capabilities.hasGitlinks ||
      gitmodulesPresent ||
      nestedRules.hasNestedGitmodules ||
      parsed.files.some((f) => Boolean(f.isSubmoduleEntry))

    const effectiveRefsCaps: GitRepoCapabilities = hasNestedTransformAttributes
      ? { ...refs.capabilities, hasTransformAttributes: true }
      : refs.capabilities

    const capabilities = buildCombinedRepoCapabilities(
      effectiveRefsCaps,
      indexParsed.capabilities,
      indexParsed.entryCount,
      indexParsed.version,
      hasSubmodules
    )

    // Re-check index stat after reading to reject torn concurrent writes, and
    // verify refs did not race with the CLI status run.
    const indexStatAfter = await statTokenForFile(join(gitDir, 'index'))
    const indexStable = indexStat.token === indexStatAfter.token
    const refsConsistent =
      refs.ok &&
      refs.branch === parsed.branch &&
      refs.porcelainBranchOid === parsed.branchOid

    const trackedEntries = new Map<string, AnchoredIndexEntry>()
    for (let i = 0; i < indexParsed.entries.length; i += 1) {
      const e = indexParsed.entries[i]
      if (e.stage === 0) {
        trackedEntries.set(e.path, toAnchoredIndexEntry(e))
      }
    }

    const stagedOids = cliStagedOids ?? buildStagedOidsFromIndex(stagedFiles, trackedEntries)

    if (!this.isEpochCurrent(repoKey, startEpoch)) {
      return { stagedOids, capabilities }
    }

    if (!indexStable || !refsConsistent) {
      this.baselines.delete(repoKey)
      return { stagedOids, capabilities }
    }

    const hardRefsReason = checkRefsHardCapabilitiesForFastStatus(refs.capabilities)
    const unsupportedReason: StatusFallbackReason | null =
      hardRefsReason ??
      indexCapReason ??
      (hasSubmodules ? 'submodule-changed' : null) ??
      (nestedRules.capped ? 'gitignore-changed' : null)

    const unstagedMap = new Map<string, 'M' | 'D'>()
    for (const file of unstagedFiles) {
      if (file.status === 'D') {
        unstagedMap.set(file.filename, 'D')
      } else {
        unstagedMap.set(file.filename, 'M')
      }
    }

    const collectedDirs =
      unsupportedReason === null
        ? collectUniqueTrackedDirs(indexParsed.entries, this.maxTrackedDirs)
        : { dirs: [], capped: true }
    const trackedDirMtimes =
      unsupportedReason === null && !collectedDirs.capped
        ? await snapshotDirMtimes(repoRoot, collectedDirs.dirs)
        : new Map<string, string>()

    if (!this.isEpochCurrent(repoKey, startEpoch)) {
      return { stagedOids, capabilities }
    }

    const nowMs = this.nowFn()
    const baseline: InternalBaseline = {
      repoRoot,
      gitDir,
      commonDir,
      branch: parsed.branch,
      branchOid: refs.branchOid,
      porcelainBranchOid: parsed.branchOid,
      upstreamRef: refs.upstreamRef,
      upstreamOid: refs.upstreamOid,
      ahead: parsed.ahead,
      behind: parsed.behind,
      indexStatToken: indexStat.token,
      indexMtimeMs: indexStat.mtimeMs,
      stagedFiles,
      conflictFiles,
      unstagedFiles,
      untrackedFiles,
      stagedOids,
      trackedEntries,
      trackedDirMtimes,
      trackedDirsCapped: collectedDirs.capped,
      capabilities,
      anchoredAt: nowMs,
      lastFullCliAt: nowMs,
      sourceEngine,
      unstagedMap,
      ignoreRulesToken,
      attributesRulesToken,
      nestedIgnorePaths: nestedRules.nestedIgnorePaths,
      nestedAttributePaths: nestedRules.nestedAttributePaths,
      hasNestedTransformAttributes,
      refsCapabilities: effectiveRefsCaps,
      hasGitlinks: hasSubmodules,
      missingIndex: indexParsed.missingIndex,
      unsupportedReason
    }

    this.baselines.set(repoKey, baseline)
    return { stagedOids, capabilities }
  }
}
