/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { isAbsolute, join, resolve } from 'path'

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
 * Pure predicate: does an FS watcher event path point to a git ref store file
 * (`.git/refs/**`, `.git/packed-refs`, `.git/HEAD`, or linked worktree refs/HEAD)?
 */
export function isRefsRelatedPath(eventPath: string): boolean {
  const norm = eventPath.replace(/\\/g, '/')
  if (norm.includes('/.git/refs/') || norm.endsWith('/.git/refs')) return true
  if (norm.endsWith('/.git/packed-refs')) return true
  if (norm.endsWith('/.git/HEAD')) return true
  // Linked worktree gitdir: `.../.git/worktrees/<name>/HEAD`
  if (/\/\.git\/worktrees\/[^/]+\/HEAD$/.test(norm)) return true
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
  const normGitDir = gitDir.replace(/\\/g, '/')
  try {
    const raw = (await fs.readFile(join(normGitDir, 'commondir'), 'utf8')).trim()
    if (!raw) return normGitDir
    const resolved = isAbsolute(raw) ? raw : resolve(normGitDir, raw)
    return resolved.replace(/\\/g, '/')
  } catch {
    return normGitDir
  }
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

// Walk loose ref files under `<commonDir>/<sub>`; value = trimmed file content
// (an oid, or the raw `ref: <target>` for a symref like refs/remotes/origin/HEAD).
// A loose ref OVERRIDES any same-named packed entry (git resolution semantics).
async function walkLooseRefs(
  commonDir: string,
  sub: string,
  into: Map<string, string>,
  trackedDirs: string[]
): Promise<number> {
  const prefixLen = commonDir.length + 1 // strip "<commonDir>/" → refname
  const stack: string[] = [join(commonDir, sub)]
  const filePaths: string[] = []

  while (stack.length > 0) {
    const dir = stack.pop() as string
    if (trackedDirs.length < REFS_DIGEST_MAX_TRACKED_DIRS) {
      trackedDirs.push(dir)
    }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue // sub-tree absent (e.g. no refs/remotes yet) — normal
    }
    for (const ent of entries) {
      const full = join(dir, ent.name).replace(/\\/g, '/')
      if (ent.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!ent.isFile()) continue
      filePaths.push(full)
    }
  }

  for (let i = 0; i < filePaths.length; i += LOOSE_REF_READ_BATCH_SIZE) {
    const batch = filePaths.slice(i, i + LOOSE_REF_READ_BATCH_SIZE)
    const values = await Promise.all(
      batch.map(async (full) => {
        try {
          return (await fs.readFile(full, 'utf8')).trim()
        } catch {
          return null
        }
      })
    )
    for (let j = 0; j < batch.length; j += 1) {
      const value = values[j]
      if (value !== null) {
        into.set(batch[j].slice(prefixLen), value)
      }
    }
  }

  return filePaths.length
}

/**
 * Spawn-free, order-independent SHA-1 of EVERY decoration-bearing ref: local
 * branches (refs/heads) + remote-tracking refs (refs/remotes) + tags
 * (refs/tags).
 */
export async function buildMirrorRefsDigest(gitDir: string): Promise<MirrorRefsDigestResult> {
  const startedAt = Date.now()
  const commonDir = await resolveCommonDir(gitDir)
  const refs = new Map<string, string>()
  const trackedDirs: string[] = []
  const packedRefsToken = await readPackedRefs(commonDir, refs)
  // loose AFTER packed so a loose ref overrides its packed counterpart.
  const headsLoose = await walkLooseRefs(commonDir, 'refs/heads', refs, trackedDirs)
  const remotesLoose = await walkLooseRefs(commonDir, 'refs/remotes', refs, trackedDirs)
  const tagsLoose = await walkLooseRefs(commonDir, 'refs/tags', refs, trackedDirs)
  const looseRefCount = headsLoose + remotesLoose + tagsLoose

  trackedDirs.sort()
  const dirMtimeSignature = looseRefCount > REFS_DIGEST_LARGE_LOOSE_THRESHOLD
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
