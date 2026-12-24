/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Canonical change-fingerprint builder for GitStateMirror snapshots.
 *
 * Unifies fingerprint generation across ALL status engines (`ts-fast`,
 * `cli-fallback`, and future `gix-sidecar`) by hashing a deterministic
 * canonical digest of `ParsedStatus` (branch, branchOid, ahead, behind,
 * status, deterministically sorted file tuples, and optional per-file staged
 * index blob OIDs) together with working-tree `mtimeNs:size:mode` stat tokens
 * (strictly excluding `ctime`).
 *
 * Why canonical `ParsedStatus` instead of raw CLI stdout:
 *   When `ts-fast` and `cli-fallback` alternate on the same repository (e.g.
 *   periodic fallback or capability switch), hashing raw `git status` bytes
 *   would produce different fingerprints for the exact same repo state,
 *   causing spurious `mirror-update` broadcasts and Diff cache invalidation
 *   storms. Hashing canonical `ParsedStatus` guarantees identical SHA-1
 *   fingerprints across engines while still detecting:
 *     - repeated unstaged/untracked/conflict edits (via working-tree stat)
 *     - repeated staged edits (`git add` / `git add -p`, via staged index OID)
 *     - branch / HEAD OID / ahead / behind / rename / submodule-flag shifts.
 *
 * Worker-thread safe: imports ONLY Node built-ins (`crypto`, `fs`, `path`)
 * and the pure `./git-porcelain-parse.ts` leaf parser — zero `electron` or
 * runtime `./git-utils` imports.
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { join } from 'path'

import { parseStatusPorcelainV2Z, type ParsedStatus } from './git-porcelain-parse.ts'
import { isRemoteNetworkPath } from './git-smb-compat.ts'
import { planWorktreeFingerprintStats } from '../shared/git-change-fingerprint-policy.ts'
import type { MirrorState } from './git-state-mirror-types'

const ZERO_OID_RE = /^0+$/
const HEX_OID_RE = /^[0-9a-f]{40,64}$/i
const PORCELAIN_V2_TYPE1_RE =
  /^1 [MTADRCU.]{2} [NS][.C][.M][.U] [0-7]{6} [0-7]{6} [0-7]{6} [0-9a-f]{40,64} [0-9a-f]{40,64} /
const PORCELAIN_V2_TYPE2_RE =
  /^2 [MTADRCU.]{2} [NS][.C][.M][.U] [0-7]{6} [0-7]{6} [0-7]{6} [0-9a-f]{40,64} [0-9a-f]{40,64} [RC]\d+ /
const PORCELAIN_V2_UNMERGED_RE =
  /^u [ADU]{2} [NS][.C][.M][.U] [0-7]{6} [0-7]{6} [0-7]{6} [0-7]{6} [0-9a-f]{40,64} [0-9a-f]{40,64} [0-9a-f]{40,64} /

export interface MirrorChangeFingerprintResult {
  fingerprint: string
  fileCount: number
  statCount: number
  missingCount: number
  durationMs: number
  /** True when Windows SMB untracked `lstat` calls were capped (all untracked names still hashed). */
  untrackedStatCapped?: boolean
  /** Number of untracked paths folded into the hash without per-file `lstat`. */
  skippedUntrackedStatCount?: number
}

export type StagedOidLookup = ReadonlyMap<string, string> | Readonly<Record<string, string>>

export interface CanonicalStatusFingerprintInput {
  branch: string | null
  branchOid?: string | null
  ahead?: number
  behind?: number
  status?: ParsedStatus['status'] | null
  files: ReadonlyArray<MirrorState['files'][number]>
  /**
   * Optional per-file staged index blob OIDs (`repo-relative POSIX path -> hex OID`).
   * Populated from `.git/index` entries by `ts-fast` and from porcelain v2 `<hI>`
   * by `cli-fallback` so repeated staged edits (`git add` twice / `git add -p`)
   * flip the fingerprint while both engines hash identically for the same state.
   */
  stagedOids?: StagedOidLookup
}

export interface MirrorChangeFingerprintStatSample {
  mtimeNs: bigint
  size: bigint
  mode: bigint
}

export interface MirrorChangeFingerprintOptions {
  /** Explicit canonical parsed status (takes precedence over parsing rawStatus). */
  parsedStatus?: CanonicalStatusFingerprintInput
  /** Optional staged index OID map merged when `parsedStatus.stagedOids` is absent. */
  stagedOids?: StagedOidLookup
  /** Injectable stat probe for deterministic unit tests (defaults to `fs.lstat`). */
  statPath?: (absPath: string) => Promise<MirrorChangeFingerprintStatSample | null>
  /** Injectable clock for deterministic `durationMs` in tests. */
  now?: () => number
  /** Override remote network drive detection (defaults to `isRemoteNetworkPath(repoRoot)`). */
  isWindowsSmb?: boolean
  /** Override Windows SMB untracked `lstat` cap (defaults to `SMB_FINGERPRINT_UNTRACKED_STAT_CAP`). */
  smbUntrackedStatCap?: number
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeRelativeFilePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/')
}

function normalizeRepoRootForFingerprint(repoRoot: string): string {
  let slash = repoRoot.replace(/\\/g, '/')
  if (slash.length > 1) {
    slash = slash.replace(/\/+$/, '')
    if (!slash) {
      slash = '/'
    } else if (/^[A-Za-z]:$/.test(slash)) {
      slash += '/'
    }
  }
  // Normalize Windows drive-letter casing so `C:\repo` (fs) and `c:/repo` (git)
  // hash identically without changing POSIX paths.
  if (/^[A-Za-z]:\//.test(slash)) {
    slash = `${slash.charAt(0).toLowerCase()}${slash.slice(1)}`
  }
  return slash
}

function normalizeStagedOid(rawOid: unknown): string {
  if (typeof rawOid !== 'string') return ''
  const trimmed = rawOid.trim().toLowerCase()
  if (!trimmed || ZERO_OID_RE.test(trimmed)) return ''
  return trimmed
}

function lookupStagedOid(stagedOids: StagedOidLookup | undefined, normFilename: string): string {
  if (!stagedOids) return ''
  if (stagedOids instanceof Map) {
    return normalizeStagedOid(stagedOids.get(normFilename))
  }
  if (!Object.prototype.hasOwnProperty.call(stagedOids, normFilename)) {
    return ''
  }
  return normalizeStagedOid((stagedOids as Readonly<Record<string, unknown>>)[normFilename])
}

/**
 * Format a working-tree stat into the change-fingerprint token. Pure (no I/O)
 * so the ctime-exclusion invariant is unit-testable.
 *
 * Deliberately EXCLUDES ctime. On Windows/NTFS the file change-time (ctime) is
 * bumped by metadata-only touches that never change content or mtime —
 * antivirus/EDR open-scan-close, Windows Search indexing, Explorer attribute
 * reads. Including ctimeNs turned that background churn into a constant
 * change-fingerprint flip -> spurious `mirror-update` -> diff-cache invalidation
 * storm (every list/content/renderer-memory cache layer wiped between clicks),
 * which is the root divergence from macOS (APFS moves ctime in lockstep with
 * mtime, so the same activity never flipped the token). A real edit always
 * bumps nanosecond mtime; size/mode + the hashed canonical status are the
 * backstops. git and VS Code key freshness on mtime+size, never ctime.
 */
export function formatStatTokenForFingerprint(st: MirrorChangeFingerprintStatSample): string {
  return `${st.mtimeNs}:${st.size}:${st.mode}`
}

async function defaultLstatSample(absPath: string): Promise<MirrorChangeFingerprintStatSample | null> {
  try {
    const st = await fs.lstat(absPath, { bigint: true })
    return { mtimeNs: st.mtimeNs, size: st.size, mode: st.mode }
  } catch {
    return null
  }
}

function getFieldAfterSpaceCount(record: string, spacesBeforeField: number): string | null {
  let spaces = 0
  for (let idx = 0; idx < record.length; idx += 1) {
    if (record[idx] === ' ') {
      spaces += 1
      if (spaces === spacesBeforeField) {
        return record.slice(idx + 1)
      }
    }
  }
  return null
}

/**
 * Pure heuristic: does `rawStatus` represent genuine `git status --porcelain=v2 -z`
 * output (as opposed to a synthetic legacy string such as `'M a.txt'`)?
 */
export function isPorcelainV2StatusOutput(rawStatus: string): boolean {
  if (!rawStatus) return false
  const tokens = rawStatus.split('\0')
  for (const token of tokens) {
    if (!token) continue
    const line = token.replace(/^\n+/, '')
    if (!line) continue
    if (line.startsWith('# branch.')) return true
    if (
      PORCELAIN_V2_TYPE1_RE.test(line) ||
      PORCELAIN_V2_TYPE2_RE.test(line) ||
      PORCELAIN_V2_UNMERGED_RE.test(line)
    ) {
      return true
    }
    if (rawStatus.includes('\0') && (line.startsWith('? ') || line.startsWith('! '))) {
      return true
    }
    return false
  }
  return false
}

/**
 * Extract per-file staged index blob OIDs (`<hI>`) from `git status --porcelain=v2 -z`
 * output for entries that carry an index change (`X !== '.'`). All-zero OIDs
 * (staged deletions) are omitted so they match `.git/index` absence in `ts-fast`.
 */
export function extractPorcelainV2StagedOids(rawStatus: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!rawStatus) return out

  const tokens = rawStatus.split('\0')
  let i = 0
  while (i < tokens.length) {
    const record = tokens[i]
    if (!record) {
      i += 1
      continue
    }
    if (record.startsWith('# ')) {
      i += 1
      continue
    }
    const line = record.replace(/^\n+/, '')
    if (!line) {
      i += 1
      continue
    }
    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const isRenameOrCopy = line.charAt(0) === '2'
      const xy = line.slice(2, 4)
      const indexStatus = xy.charAt(0)
      if (indexStatus && indexStatus !== '.') {
        const prefixParts = line.split(' ', 8)
        const indexOid = prefixParts[7]
        const filename = getFieldAfterSpaceCount(line, isRenameOrCopy ? 9 : 8)
        if (filename && indexOid && HEX_OID_RE.test(indexOid) && !ZERO_OID_RE.test(indexOid)) {
          out.set(normalizeRelativeFilePath(filename), indexOid.toLowerCase())
        }
      }
      i += isRenameOrCopy ? 2 : 1
      continue
    }
    i += 1
  }
  return out
}

function serializeCanonicalFileTuples(
  files: ReadonlyArray<MirrorState['files'][number]>,
  stagedOids?: StagedOidLookup
): string[] {
  const tuples = files.map((file) => {
    const normPath = normalizeRelativeFilePath(file.filename)
    const normOrig = file.originalFilename ? normalizeRelativeFilePath(file.originalFilename) : ''
    const isSubmodule = file.isSubmoduleEntry ? '1' : '0'
    const subFlags = file.submoduleFlags
      ? `${file.submoduleFlags.commitChanged ? '1' : '0'}${file.submoduleFlags.workTreeModified ? '1' : '0'}${file.submoduleFlags.untrackedContent ? '1' : '0'}`
      : ''
    const stagedOid = file.changeType === 'staged' ? lookupStagedOid(stagedOids, normPath) : ''
    return [
      normPath,
      file.changeType,
      file.status,
      normOrig,
      isSubmodule,
      subFlags,
      stagedOid
    ].join('\0')
  })
  tuples.sort(compareCodeUnit)
  return tuples
}

/**
 * Pure, engine-independent SHA-1 digest of a canonical `ParsedStatus` snapshot.
 *
 * Identical across `ts-fast`, `cli-fallback`, and `gix-sidecar` regardless of
 * raw stdout formatting or file emission order.
 */
export function buildCanonicalStatusDigest(parsed: CanonicalStatusFingerprintInput): string {
  const hash = createHash('sha1')
  const branchToken = parsed.branch === null ? '\x01null' : parsed.branch
  const oidToken =
    parsed.branchOid === null || parsed.branchOid === undefined
      ? '\x01null'
      : parsed.branchOid.trim().toLowerCase()
  const aheadToken = parsed.ahead === undefined ? '\x01none' : String(parsed.ahead)
  const behindToken = parsed.behind === undefined ? '\x01none' : String(parsed.behind)
  const statusToken = parsed.status === null || parsed.status === undefined ? '\x01none' : parsed.status

  hash.update('v1\0branch:')
  hash.update(branchToken)
  hash.update('\0oid:')
  hash.update(oidToken)
  hash.update('\0ahead:')
  hash.update(aheadToken)
  hash.update('\0behind:')
  hash.update(behindToken)
  hash.update('\0status:')
  hash.update(statusToken)

  const sortedTuples = serializeCanonicalFileTuples(parsed.files, parsed.stagedOids)
  for (const tuple of sortedTuples) {
    hash.update('\0file:')
    hash.update(tuple)
  }

  return hash.digest('hex')
}

async function appendWorktreeStatTokens(
  hash: ReturnType<typeof createHash>,
  repoRoot: string,
  files: ReadonlyArray<MirrorState['files'][number]>,
  statPathFn: (absPath: string) => Promise<MirrorChangeFingerprintStatSample | null>,
  options: { isWindowsSmb?: boolean; smbUntrackedStatCap?: number } = {}
): Promise<{
  statCount: number
  missingCount: number
  untrackedStatCapped: boolean
  skippedUntrackedStatCount: number
}> {
  const isWindowsSmb = options.isWindowsSmb ?? isRemoteNetworkPath(repoRoot)
  const plan = planWorktreeFingerprintStats(files, {
    isWindowsSmb,
    smbUntrackedStatCap: options.smbUntrackedStatCap
  })

  let missingCount = 0
  for (let i = 0; i < plan.pathsToStat.length; i += plan.batchSize) {
    const batch = plan.pathsToStat.slice(i, i + plan.batchSize)
    const samples = await Promise.all(batch.map((filePath) => statPathFn(join(repoRoot, filePath))))
    for (let j = 0; j < batch.length; j += 1) {
      const sample = samples[j]
      const token = sample ? formatStatTokenForFingerprint(sample) : 'missing'
      if (!sample) missingCount += 1
      hash.update('\0stat:')
      hash.update(batch[j])
      hash.update('\0')
      hash.update(token)
    }
  }

  if (plan.untrackedStatCapped) {
    hash.update(`\0untracked-capped:${plan.totalUntrackedCount}:${plan.untrackedStatCap ?? 0}`)
    for (const skippedPath of plan.skippedUntrackedPaths) {
      hash.update('\0untracked-path:')
      hash.update(skippedPath)
    }
  }

  return {
    statCount: plan.pathsToStat.length,
    missingCount,
    untrackedStatCapped: plan.untrackedStatCapped,
    skippedUntrackedStatCount: plan.skippedUntrackedPaths.length
  }
}

/**
 * Authoritative engine-independent mirror change fingerprint from canonical
 * `ParsedStatus` + working-tree `mtimeNs:size:mode` stats (excluding `ctime`).
 */
export async function buildMirrorChangeFingerprintFromParsed(
  repoRoot: string,
  parsed: CanonicalStatusFingerprintInput,
  options: Omit<MirrorChangeFingerprintOptions, 'parsedStatus'> = {}
): Promise<MirrorChangeFingerprintResult> {
  const nowFn = options.now ?? (() => Date.now())
  const startedAt = nowFn()
  const statPathFn = options.statPath ?? defaultLstatSample

  const effectiveParsed: CanonicalStatusFingerprintInput =
    parsed.stagedOids !== undefined || options.stagedOids === undefined
      ? parsed
      : { ...parsed, stagedOids: options.stagedOids }

  const statusDigest = buildCanonicalStatusDigest(effectiveParsed)
  const hash = createHash('sha1')
  hash.update(normalizeRepoRootForFingerprint(repoRoot))
  hash.update('\0canonical-status:')
  hash.update(statusDigest)

  const { statCount, missingCount, untrackedStatCapped, skippedUntrackedStatCount } =
    await appendWorktreeStatTokens(hash, repoRoot, effectiveParsed.files, statPathFn, {
      isWindowsSmb: options.isWindowsSmb,
      smbUntrackedStatCap: options.smbUntrackedStatCap
    })

  return {
    fingerprint: hash.digest('hex'),
    fileCount: effectiveParsed.files.length,
    statCount,
    missingCount,
    durationMs: Math.max(0, nowFn() - startedAt),
    ...(untrackedStatCapped
      ? { untrackedStatCapped: true, skippedUntrackedStatCount }
      : {})
  }
}

/**
 * Build a mirror change fingerprint.
 *
 * Supports both:
 *   1. Canonical 2-arg form (Phase 4A shared path for `ts-fast` & `cli-fallback`):
 *      `buildMirrorChangeFingerprint(repoRoot, parsedStatus, options?)`
 *   2. Legacy 3-arg form (backward-compatible):
 *      `buildMirrorChangeFingerprint(repoRoot, rawStatus, files, options?)`
 *      - When `options.parsedStatus` is provided, hashes the canonical parsed status
 *        (auto-extracting porcelain v2 staged OIDs from `rawStatus` if needed).
 *      - When `rawStatus` is real `git status --porcelain=v2 -z` output, parses and
 *        canonicalizes it automatically so legacy CLI callers produce the EXACT SAME
 *        SHA-1 fingerprint as `ts-fast`!
 *      - When `rawStatus` is a synthetic non-porcelain-v2 string, falls back cleanly
 *        to hashing `rawStatus` + canonical sorted files + working-tree stats.
 */
export async function buildMirrorChangeFingerprint(
  repoRoot: string,
  parsedStatus: CanonicalStatusFingerprintInput,
  options?: Omit<MirrorChangeFingerprintOptions, 'parsedStatus'>
): Promise<MirrorChangeFingerprintResult>
export async function buildMirrorChangeFingerprint(
  repoRoot: string,
  rawStatus: string,
  files: ReadonlyArray<MirrorState['files'][number]>,
  options?: MirrorChangeFingerprintOptions
): Promise<MirrorChangeFingerprintResult>
export async function buildMirrorChangeFingerprint(
  repoRoot: string,
  rawStatusOrParsed: string | CanonicalStatusFingerprintInput,
  filesOrOptions?: ReadonlyArray<MirrorState['files'][number]> | Omit<MirrorChangeFingerprintOptions, 'parsedStatus'>,
  maybeOptions?: MirrorChangeFingerprintOptions
): Promise<MirrorChangeFingerprintResult> {
  // 2-arg canonical form: `buildMirrorChangeFingerprint(repoRoot, parsedStatus, options?)`
  if (typeof rawStatusOrParsed !== 'string') {
    const opts = (filesOrOptions as Omit<MirrorChangeFingerprintOptions, 'parsedStatus'> | undefined) ?? {}
    return buildMirrorChangeFingerprintFromParsed(repoRoot, rawStatusOrParsed, opts)
  }

  const rawStatus = rawStatusOrParsed
  const files = (filesOrOptions as ReadonlyArray<MirrorState['files'][number]>) ?? []
  const options = maybeOptions ?? {}

  // 3-arg form with explicit `options.parsedStatus`
  if (options.parsedStatus) {
    const stagedOids =
      options.parsedStatus.stagedOids ??
      options.stagedOids ??
      (isPorcelainV2StatusOutput(rawStatus) ? extractPorcelainV2StagedOids(rawStatus) : undefined)
    return buildMirrorChangeFingerprintFromParsed(
      repoRoot,
      stagedOids !== undefined ? { ...options.parsedStatus, stagedOids } : options.parsedStatus,
      options
    )
  }

  // 3-arg form with genuine porcelain v2 CLI output: canonicalize automatically so
  // legacy CLI callers hash identically to `ts-fast` canonical `ParsedStatus` callers.
  if (isPorcelainV2StatusOutput(rawStatus)) {
    const parsed = parseStatusPorcelainV2Z(rawStatus, repoRoot)
    const stagedOids = options.stagedOids ?? extractPorcelainV2StagedOids(rawStatus)
    return buildMirrorChangeFingerprintFromParsed(
      repoRoot,
      {
        branch: parsed.branch,
        branchOid: parsed.branchOid,
        ahead: parsed.ahead,
        behind: parsed.behind,
        status: parsed.status,
        files,
        stagedOids
      },
      options
    )
  }

  // Graceful fallback for synthetic non-porcelain-v2 rawStatus strings (e.g. 'M a.txt').
  const nowFn = options.now ?? (() => Date.now())
  const startedAt = nowFn()
  const statPathFn = options.statPath ?? defaultLstatSample
  const hash = createHash('sha1')
  hash.update(normalizeRepoRootForFingerprint(repoRoot))
  hash.update('\0raw-status:')
  hash.update(rawStatus)
  for (const tuple of serializeCanonicalFileTuples(files, options.stagedOids)) {
    hash.update('\0file:')
    hash.update(tuple)
  }

  const { statCount, missingCount, untrackedStatCapped, skippedUntrackedStatCount } =
    await appendWorktreeStatTokens(hash, repoRoot, files, statPathFn, {
      isWindowsSmb: options.isWindowsSmb,
      smbUntrackedStatCap: options.smbUntrackedStatCap
    })

  return {
    fingerprint: hash.digest('hex'),
    fileCount: files.length,
    statCount,
    missingCount,
    durationMs: Math.max(0, nowFn() - startedAt),
    ...(untrackedStatCapped
      ? { untrackedStatCapped: true, skippedUntrackedStatCount }
      : {})
  }
}
