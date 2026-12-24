/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { isAbsolute, join, resolve } from 'path'

import { isRemoteNetworkPath } from './git-smb-compat.ts'

export interface MirrorRefsDigestResult {
  digest: string
  refCount: number
  looseRefCount: number
  durationMs: number
  /** Resolved common git dir (equals gitDir for normal repos, shared .git for linked worktrees). */
  commonDir?: string
  /** Internal directory list scanned (up to REFS_DIGEST_MAX_TRACKED_DIRS) for cheap mtime validation. */
  trackedDirs?: string[]
  /** `packed-refs` stat token at compute time, or 'missing'. */
  packedRefsToken?: string
  /** Combined directory mtime signature for `trackedDirs`. */
  dirMtimeSignature?: string
}

/**
 * Repositories with more than this many loose ref files switch to cached
 * event/mtime-driven recomputation with a bounded fallback TTL instead of
 * serially opening and reading thousands of loose ref files on every heartbeat.
 */
export const REFS_DIGEST_LARGE_LOOSE_THRESHOLD = 200

/**
 * Fallback recompute ceiling (ms) for large-ref repositories when no watcher
 * event, branchOid move, or directory/packed-refs mtime shift was observed.
 */
export const REFS_DIGEST_FALLBACK_TTL_MS = 30_000

/** Cap on tracked subdirectories stat'd per cheap cache validation check. */
export const REFS_DIGEST_MAX_TRACKED_DIRS = 64

/** Bounded parallel read batch size so large-ref walks stay fast without starving libuv's 4-thread pool. */
const LOOSE_REF_READ_BATCH_SIZE = 4

/** Maximum directory recursion depth when walking loose refs (guards symlink/deep trees). */
export const REFS_DIGEST_MAX_WALK_DEPTH = 16

const MAX_REPO_WORKSPACE_UPWARD_DEPTH = 16

export type RefsDigestRecomputeReason =
  | 'cold'
  | 'small-repo'
  | 'force'
  | 'refs-watcher'
  | 'branch-oid'
  | 'fallback-ttl'
  | 'dir-mtime'
  | 'cached'

export interface RefsDigestCacheRecord {
  digest: string
  refCount: number
  looseRefCount: number
  computedAt: number
  lastBranchOid: string | null
  commonDir: string
  trackedDirs: string[]
  packedRefsToken: string
  dirMtimeSignature: string
  refsWatcherDirty: boolean
}

/**
 * Canonicalize a git/common directory path for refs-digest walks:
 * - Strips Win32 extended-length prefixes (`\\?\UNC\...` / `//?/UNC/...`, `\\?\X:\...`).
 * - Normalizes backslashes to forward slashes and collapses repeated internal
 *   slashes while preserving leading `//` for UNC paths.
 * - Strips trailing slashes (keeping POSIX `/` and Windows drive roots `X:/`).
 */
export function normalizeRefsDigestDir(rawPath: string): string {
  let value = rawPath.trim().replace(/\\/g, '/')
  const extUnc = /^\/\/\?\/UNC\/(.+)$/i.exec(value)
  if (extUnc) {
    value = `//${extUnc[1]}`
  } else {
    const extDrive = /^\/\/\?\/([A-Za-z]:(?:\/.*)?)$/i.exec(value)
    if (extDrive) {
      value = extDrive[1]
    }
  }
  if (value.startsWith('//')) {
    value = `//${value.slice(2).replace(/\/{2,}/g, '/')}`
  } else {
    value = value.replace(/\/{2,}/g, '/')
  }
  if (value === '/' || /^[A-Za-z]:\/$/.test(value)) {
    return value
  }
  if (/^[A-Za-z]:$/.test(value)) {
    return `${value}/`
  }
  return value.replace(/\/+$/, '') || '/'
}

/**
 * Pure predicate: does an FS watcher event path point to a git ref store file
 * (`.git/refs/**`, `.git/packed-refs`, `.git/HEAD`, linked worktree HEAD, or
 * `.repo/projects/<rel>.git/{HEAD,packed-refs,refs/**}`)?
 */
export function isRefsRelatedPath(eventPath: string): boolean {
  const norm = normalizeRefsDigestDir(eventPath)
  const isWinShaped = /^[A-Za-z]:\//.test(norm) || norm.startsWith('//')
  const cmp = isWinShaped ? norm.toLowerCase() : norm
  if (cmp.includes('/.git/refs/') || cmp.endsWith('/.git/refs')) return true
  if (cmp.endsWith('/.git/packed-refs')) return true
  if (norm.endsWith('/.git/HEAD') || (isWinShaped && cmp.endsWith('/.git/head'))) return true
  // Linked worktree gitdir: `.../.git/worktrees/<name>/HEAD`
  if (/\/\.git\/worktrees\/[^/]+\/HEAD$/.test(norm)) return true
  if (isWinShaped && /\/\.git\/worktrees\/[^/]+\/head$/.test(cmp)) return true
  // `.repo/projects/<relPath>.git/{HEAD,packed-refs,refs/**}`
  if (/\/\.repo\/projects\/.+\.git\/(?:HEAD|packed-refs|refs(?:\/.*)?)$/i.test(norm)) return true
  return false
}

/**
 * Pure decision table for whether a cached `refsDigest` can skip full loose-ref
 * enumeration BEFORE doing any directory mtime stat check.
 */
export function decideRefsDigestFastPath(input: {
  cached: RefsDigestCacheRecord | undefined
  branchOid: string | null
  force: boolean
  now: number
  largeLooseThreshold?: number
  fallbackTtlMs?: number
}): { needRecompute: true; reason: Exclude<RefsDigestRecomputeReason, 'dir-mtime' | 'cached'> } | { needRecompute: false } {
  const {
    cached,
    branchOid,
    force,
    now,
    largeLooseThreshold = REFS_DIGEST_LARGE_LOOSE_THRESHOLD,
    fallbackTtlMs = REFS_DIGEST_FALLBACK_TTL_MS
  } = input

  if (!cached) return { needRecompute: true, reason: 'cold' }
  if (cached.looseRefCount <= largeLooseThreshold) return { needRecompute: true, reason: 'small-repo' }
  if (force) return { needRecompute: true, reason: 'force' }
  if (cached.refsWatcherDirty) return { needRecompute: true, reason: 'refs-watcher' }
  if (branchOid !== cached.lastBranchOid) return { needRecompute: true, reason: 'branch-oid' }
  if (now - cached.computedAt >= fallbackTtlMs) return { needRecompute: true, reason: 'fallback-ttl' }
  return { needRecompute: false }
}

/**
 * Resolve the git common directory for a (possibly linked-worktree) gitDir.
 *
 * A linked worktree's gitDir is `<main>/.git/worktrees/<name>` and contains a
 * `commondir` file pointing at the shared `.git`; `refs/heads`, `refs/remotes`
 * and `packed-refs` all live in that common dir, NOT in the per-worktree gitDir.
 * Returns `gitDir` unchanged when there is no `commondir` (the normal case).
 * Result is forward-slash normalised so refname derivation is platform-stable.
 */
async function resolveCommonDir(gitDir: string): Promise<string> {
  const normGitDir = normalizeRefsDigestDir(gitDir)
  try {
    const raw = (await fs.readFile(join(normGitDir, 'commondir'), 'utf8')).trim()
    if (!raw) return normGitDir
    const resolved = isAbsolute(raw) ? raw : resolve(normGitDir, raw)
    return normalizeRefsDigestDir(resolved)
  } catch {
    return normGitDir
  }
}

function getParentDirForRefs(normDir: string): string | null {
  if (!normDir || normDir === '/') return null
  if (/^[A-Za-z]:\/$/.test(normDir)) return null
  if (normDir.startsWith('//')) {
    const parts = normDir.slice(2).split('/').filter(Boolean)
    if (parts.length <= 2) return null
    return `//${parts.slice(0, -1).join('/')}`
  }
  const idx = normDir.lastIndexOf('/')
  if (idx < 0) return null
  if (idx === 0) return '/'
  const parent = normDir.slice(0, idx)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent
}

export interface ResolveRepoProjectGitDirOptions {
  platform?: NodeJS.Platform
  /** Override remote network check (useful in deterministic unit tests). */
  forceCheck?: boolean
}

/**
 * On remote `.repo`-managed workspaces (Windows SMB/UNC, macOS `smbfs`, Linux
 * `cifs`/`smb3`) where `<project>/.git/{refs,packed-refs}` are Samba-followed
 * symlinks into `<workspaceRoot>/.repo/projects/<relPath>.git/`, locate the
 * canonical `.repo/projects/<relPath>.git` directory when present.
 * Returns `null` immediately on local paths unless `forceCheck` is set.
 */
export async function resolveRepoProjectGitDir(
  commonDir: string,
  options: ResolveRepoProjectGitDirOptions = {}
): Promise<string | null> {
  const normCommon = normalizeRefsDigestDir(commonDir)
  const platform = options.platform ?? process.platform
  if (!options.forceCheck) {
    if (!isRemoteNetworkPath(normCommon, { platform })) return null
  }
  const lower = normCommon.toLowerCase()
  if (lower.includes('/.repo/projects/')) return null
  if (!lower.endsWith('/.git')) return null

  const repoRoot = normCommon.slice(0, -'/.git'.length)
  if (!repoRoot) return null

  let ancestor = getParentDirForRefs(repoRoot)
  for (let depth = 0; depth < MAX_REPO_WORKSPACE_UPWARD_DEPTH && ancestor; depth += 1) {
    const prefix = ancestor.endsWith('/') ? ancestor : `${ancestor}/`
    if (repoRoot.length > prefix.length && repoRoot.toLowerCase().startsWith(prefix.toLowerCase())) {
      const relPath = repoRoot.slice(prefix.length)
      if (relPath && !relPath.startsWith('.repo')) {
        const candidate = normalizeRefsDigestDir(join(ancestor, '.repo', 'projects', `${relPath}.git`))
        try {
          const st = await fs.stat(candidate)
          if (st.isDirectory()) return candidate
        } catch {
          // Not a `.repo` workspace at this ancestor level; keep walking upward.
        }
      }
    }
    const nextParent = getParentDirForRefs(ancestor)
    if (!nextParent || nextParent === ancestor) break
    ancestor = nextParent
  }
  return null
}

// Every ref that can appear as a DECORATION in the History graph: local
// branches (refs/heads) + remote-tracking refs (refs/remotes) + tags
// (refs/tags). All three render as `%D` labels, so all three must feed the
// freshness digest — otherwise that ref class's label goes stale.
function isTrackedRefName(refName: string): boolean {
  return refName.startsWith('refs/heads/')
    || refName.startsWith('refs/remotes/')
    || refName.startsWith('refs/tags/')
}

async function statTokenForPath(targetPath: string): Promise<string> {
  try {
    const st = await fs.stat(targetPath, { bigint: true })
    return `${st.mtimeNs}:${st.size}`
  } catch {
    return 'missing'
  }
}

async function computeDirMtimeSignature(dirs: ReadonlyArray<string>): Promise<string> {
  if (dirs.length === 0) return ''
  const tokens = await Promise.all(dirs.map((d) => statTokenForPath(d)))
  return tokens.join('|')
}

// Parse `.git/packed-refs`: skip `#` comment lines and `^<oid>` peeled-tag
// lines; keep `<oid> <refname>` for tracked refs into the map.
async function readPackedRefs(commonDir: string, into: Map<string, string>): Promise<string> {
  const packedPath = join(commonDir, 'packed-refs')
  const packedToken = await statTokenForPath(packedPath)
  if (packedToken === 'missing') return packedToken
  let content: string
  try {
    content = await fs.readFile(packedPath, 'utf8')
  } catch {
    return 'missing'
  }
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue
    const sp = trimmed.indexOf(' ')
    if (sp <= 0) continue
    const oid = trimmed.slice(0, sp)
    const refName = trimmed.slice(sp + 1).trim()
    if (isTrackedRefName(refName)) into.set(refName, oid)
  }
  return packedToken
}

function toVisitedRealDirKey(dirPath: string): string {
  const norm = normalizeRefsDigestDir(dirPath)
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(norm) || norm.startsWith('//')
    ? norm.toLowerCase()
    : norm
}

function appendTrackedDirUnique(trackedDirs: string[], seenTracked: Set<string>, dirPath: string): void {
  if (trackedDirs.length >= REFS_DIGEST_MAX_TRACKED_DIRS) return
  const norm = normalizeRefsDigestDir(dirPath)
  const key = toVisitedRealDirKey(norm)
  if (seenTracked.has(key)) return
  seenTracked.add(key)
  trackedDirs.push(norm)
}

// Walk loose ref files under `<commonDir>/<sub>`; value = trimmed file content
// (an oid, or the raw `ref: <target>` for a symref like refs/remotes/origin/HEAD).
// A loose ref OVERRIDES any same-named packed entry (git resolution semantics).
// Tracks `relPrefix` explicitly on the stack (immune to trailing slashes /
// `//?/UNC/` prefix length drift) and follows symlinked ref directories/files
// with a depth cap and realpath cycle guard.
async function walkLooseRefs(
  commonDir: string,
  sub: string,
  into: Map<string, string>,
  trackedDirs: string[],
  seenTracked: Set<string>
): Promise<number> {
  const startDir = normalizeRefsDigestDir(join(commonDir, sub))
  const stack: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: startDir, relPrefix: sub, depth: 0 }
  ]
  const visitedRealDirs = new Set<string>()
  try {
    visitedRealDirs.add(toVisitedRealDirKey(await fs.realpath(startDir)))
  } catch {
    // Directory may not exist yet (e.g. no refs/remotes); readdir below handles it cleanly.
  }

  const fileEntries: Array<{ full: string; refName: string }> = []

  while (stack.length > 0) {
    const current = stack.pop() as { dir: string; relPrefix: string; depth: number }
    appendTrackedDirUnique(trackedDirs, seenTracked, current.dir)

    let entries
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue // sub-tree absent (e.g. no refs/remotes yet) — normal
    }
    for (const ent of entries) {
      const full = normalizeRefsDigestDir(join(current.dir, ent.name))
      const childRel = `${current.relPrefix}/${ent.name}`
      if (ent.isDirectory()) {
        if (current.depth < REFS_DIGEST_MAX_WALK_DEPTH) {
          stack.push({ dir: full, relPrefix: childRel, depth: current.depth + 1 })
        }
        continue
      }
      if (ent.isFile()) {
        fileEntries.push({ full, refName: childRel })
        continue
      }
      if (ent.isSymbolicLink()) {
        try {
          const st = await fs.stat(full)
          if (st.isDirectory()) {
            if (current.depth < REFS_DIGEST_MAX_WALK_DEPTH) {
              const realTarget = toVisitedRealDirKey(await fs.realpath(full))
              if (!visitedRealDirs.has(realTarget)) {
                visitedRealDirs.add(realTarget)
                stack.push({ dir: full, relPrefix: childRel, depth: current.depth + 1 })
              }
            }
          } else if (st.isFile()) {
            fileEntries.push({ full, refName: childRel })
          }
        } catch {
          // Broken or unreadable symlink — skip without throwing.
        }
      }
    }
  }

  for (let i = 0; i < fileEntries.length; i += LOOSE_REF_READ_BATCH_SIZE) {
    const batch = fileEntries.slice(i, i + LOOSE_REF_READ_BATCH_SIZE)
    const values = await Promise.all(
      batch.map(async (item) => {
        try {
          return (await fs.readFile(item.full, 'utf8')).trim()
        } catch {
          return null
        }
      })
    )
    for (let j = 0; j < batch.length; j += 1) {
      const value = values[j]
      if (value !== null) {
        into.set(batch[j].refName, value)
      }
    }
  }

  return fileEntries.length
}

export interface BuildMirrorRefsDigestOptions {
  /** Override platform for deterministic cross-platform tests. */
  platform?: NodeJS.Platform
  /** Force checking sibling `.repo/projects/<relPath>.git` in unit tests. */
  checkRepoProjectGitDir?: boolean
}

/**
 * Spawn-free, order-independent SHA-1 of EVERY decoration-bearing ref: local
 * branches (refs/heads) + remote-tracking refs (refs/remotes) + tags
 * (refs/tags).
 */
export async function buildMirrorRefsDigest(
  gitDir: string,
  options: BuildMirrorRefsDigestOptions = {}
): Promise<MirrorRefsDigestResult> {
  const startedAt = Date.now()
  const commonDir = await resolveCommonDir(gitDir)
  const refs = new Map<string, string>()
  const trackedDirs: string[] = []
  const seenTracked = new Set<string>()

  // On win32 remote `.repo` workspaces, include `.repo/projects/<relPath>.git`
  // so Linux-side commits / `repo sync` changes to backing HEAD, packed-refs,
  // and refs are tracked and reflected cleanly even if Samba symlink caching lags.
  const repoProjectGitDir = await resolveRepoProjectGitDir(commonDir, {
    platform: options.platform,
    forceCheck: options.checkRepoProjectGitDir
  })

  let repoProjectHeadContent: string | null = null
  if (repoProjectGitDir) {
    await readPackedRefs(repoProjectGitDir, refs)
    await walkLooseRefs(repoProjectGitDir, 'refs/heads', refs, trackedDirs, seenTracked)
    await walkLooseRefs(repoProjectGitDir, 'refs/remotes', refs, trackedDirs, seenTracked)
    await walkLooseRefs(repoProjectGitDir, 'refs/tags', refs, trackedDirs, seenTracked)
    for (const extra of ['HEAD', 'packed-refs', 'refs']) {
      appendTrackedDirUnique(trackedDirs, seenTracked, join(repoProjectGitDir, extra))
    }
    try {
      const rawHead = (await fs.readFile(join(repoProjectGitDir, 'HEAD'), 'utf8')).trim()
      if (rawHead) repoProjectHeadContent = rawHead
    } catch {
      repoProjectHeadContent = null
    }
  }

  const packedRefsToken = await readPackedRefs(commonDir, refs)
  // loose AFTER packed so a loose ref overrides its packed counterpart.
  const headsLoose = await walkLooseRefs(commonDir, 'refs/heads', refs, trackedDirs, seenTracked)
  const remotesLoose = await walkLooseRefs(commonDir, 'refs/remotes', refs, trackedDirs, seenTracked)
  const tagsLoose = await walkLooseRefs(commonDir, 'refs/tags', refs, trackedDirs, seenTracked)
  const looseRefCount = headsLoose + remotesLoose + tagsLoose

  trackedDirs.sort()
  const dirMtimeSignature =
    looseRefCount > REFS_DIGEST_LARGE_LOOSE_THRESHOLD || repoProjectGitDir !== null
      ? await computeDirMtimeSignature(trackedDirs)
      : ''

  const hash = createHash('sha1')
  const sortedNames = Array.from(refs.keys()).sort()
  for (const refName of sortedNames) {
    hash.update(refName)
    hash.update('\0')
    hash.update(refs.get(refName) as string)
    hash.update('\n')
  }
  if (repoProjectHeadContent !== null) {
    hash.update('\x01repo-project-head\0')
    hash.update(repoProjectHeadContent)
    hash.update('\n')
  }
  return {
    digest: hash.digest('hex'),
    refCount: sortedNames.length,
    looseRefCount,
    durationMs: Date.now() - startedAt,
    commonDir,
    trackedDirs,
    packedRefsToken,
    dirMtimeSignature
  }
}

export interface MirrorRefsDigestCacheOptions {
  largeLooseThreshold?: number
  fallbackTtlMs?: number
  now?: () => number
  computeFn?: (gitDir: string) => Promise<MirrorRefsDigestResult>
  statPathFn?: (targetPath: string) => Promise<string>
}

export interface CachedRefsDigestOutcome {
  digest: string
  refCount: number
  looseRefCount: number
  durationMs: number
  cacheHit: boolean
  reason: RefsDigestRecomputeReason
  enteredLargeMode: boolean
}

/**
 * Per-gitDir refs-digest cache used by the GitStateMirror worker.
 *
 * - Small repos (`looseRefCount <= threshold`) compute directly every call.
 * - Large repos (`looseRefCount > threshold`) reuse the cached digest on idle
 *   heartbeats after checking `packed-refs` + tracked directory mtimes, and
 *   recompute immediately on refs watcher events, `branchOid` moves, forced
 *   triggers (attach/focus-resync/revalidate), or the 30 s fallback TTL.
 */
export class MirrorRefsDigestCache {
  private readonly records = new Map<string, RefsDigestCacheRecord>()
  private readonly largeLooseThreshold: number
  private readonly fallbackTtlMs: number
  private readonly nowFn: () => number
  private readonly computeFn: (gitDir: string) => Promise<MirrorRefsDigestResult>
  private readonly statPathFn: (targetPath: string) => Promise<string>

  constructor(options: MirrorRefsDigestCacheOptions = {}) {
    this.largeLooseThreshold = options.largeLooseThreshold ?? REFS_DIGEST_LARGE_LOOSE_THRESHOLD
    this.fallbackTtlMs = options.fallbackTtlMs ?? REFS_DIGEST_FALLBACK_TTL_MS
    this.nowFn = options.now ?? (() => Date.now())
    this.computeFn = options.computeFn ?? buildMirrorRefsDigest
    this.statPathFn = options.statPathFn ?? statTokenForPath
  }

  /** Mark a cached gitDir (or all cached records under a repoRoot) dirty when `.git/refs` / `packed-refs` / `HEAD` changed. */
  markDirtyForGitDir(gitDir: string): void {
    const key = gitDir.replace(/\\/g, '/')
    const rec = this.records.get(key)
    if (rec) rec.refsWatcherDirty = true
  }

  markDirtyMatchingRepoRoot(repoRoot: string): void {
    const normRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    for (const [key, rec] of this.records) {
      if (key.toLowerCase().startsWith(normRoot + '/') || key.toLowerCase() === normRoot) {
        rec.refsWatcherDirty = true
      }
    }
  }

  delete(gitDir: string): void {
    this.records.delete(gitDir.replace(/\\/g, '/'))
  }

  deleteMatchingRepoRoot(repoRoot: string): void {
    const normRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    for (const key of Array.from(this.records.keys())) {
      if (key.toLowerCase().startsWith(normRoot + '/') || key.toLowerCase() === normRoot) {
        this.records.delete(key)
      }
    }
  }

  clear(): void {
    this.records.clear()
  }

  async resolve(input: {
    gitDir: string
    branchOid: string | null
    force: boolean
  }): Promise<CachedRefsDigestOutcome> {
    const startedAt = this.nowFn()
    const key = input.gitDir.replace(/\\/g, '/')
    const prev = this.records.get(key)
    const wasLarge = Boolean(prev && prev.looseRefCount > this.largeLooseThreshold)

    const fastDecision = decideRefsDigestFastPath({
      cached: prev,
      branchOid: input.branchOid,
      force: input.force,
      now: startedAt,
      largeLooseThreshold: this.largeLooseThreshold,
      fallbackTtlMs: this.fallbackTtlMs
    })

    let reason: RefsDigestRecomputeReason | null = fastDecision.needRecompute ? fastDecision.reason : null

    if (!reason && prev) {
      // Cheap O(#dirs) metadata check before reusing the cached digest.
      const commonDir = prev.commonDir
      const [packedToken, dirSig] = await Promise.all([
        this.statPathFn(join(commonDir, 'packed-refs')),
        Promise.all(prev.trackedDirs.map((d) => this.statPathFn(d))).then((tokens) => tokens.join('|'))
      ])
      if (packedToken !== prev.packedRefsToken || dirSig !== prev.dirMtimeSignature) {
        reason = 'dir-mtime'
      } else {
        return {
          digest: prev.digest,
          refCount: prev.refCount,
          looseRefCount: prev.looseRefCount,
          durationMs: Math.max(0, this.nowFn() - startedAt),
          cacheHit: true,
          reason: 'cached',
          enteredLargeMode: false
        }
      }
    }

    const fresh = await this.computeFn(input.gitDir)
    const now = this.nowFn()
    const commonDir = fresh.commonDir ?? key
    const trackedDirs = fresh.trackedDirs ?? []
    const packedRefsToken = fresh.packedRefsToken ?? 'missing'
    let dirMtimeSignature = fresh.dirMtimeSignature ?? ''
    if (!dirMtimeSignature && fresh.looseRefCount > this.largeLooseThreshold && trackedDirs.length > 0) {
      dirMtimeSignature = (await Promise.all(trackedDirs.map((d) => this.statPathFn(d)))).join('|')
    }

    this.records.set(key, {
      digest: fresh.digest,
      refCount: fresh.refCount,
      looseRefCount: fresh.looseRefCount,
      computedAt: now,
      lastBranchOid: input.branchOid,
      commonDir,
      trackedDirs,
      packedRefsToken,
      dirMtimeSignature,
      refsWatcherDirty: false
    })

    const isNowLarge = fresh.looseRefCount > this.largeLooseThreshold
    return {
      digest: fresh.digest,
      refCount: fresh.refCount,
      looseRefCount: fresh.looseRefCount,
      durationMs: fresh.durationMs,
      cacheHit: false,
      reason: reason ?? 'cold',
      enteredLargeMode: !wasLarge && isNowLarge
    }
  }
}
