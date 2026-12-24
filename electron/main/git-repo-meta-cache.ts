/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Positive cache for `git rev-parse --is-inside-work-tree --show-toplevel --git-dir`
 * inside the GitStateMirror worker.
 *
 * Without positive caching, every reconcile heartbeat spawns TWO short-lived git
 * processes (`git rev-parse` followed by `git status`) even when the watched
 * working directory has not changed repositories for hours. Caching resolved
 * `(repoRoot, gitDir)` metadata and validating on-disk `.git` presence via a
 * single `fs.stat()` eliminates 50% of background git process spawns with zero
 * freshness regression.
 *
 * Pure decision helpers are exported so `test/unittest` verifies invalidation
 * semantics without spawning git.
 */

import { promises as fs } from 'fs'
import { join } from 'path'

export type DotGitKind = 'dir' | 'file'

export interface DotGitStatSnapshot {
  kind: DotGitKind
  mtimeNs: bigint
  size: bigint
}

export interface CachedRepoMetaEntry {
  cwd: string
  repoRoot: string
  gitDir: string
  dotGitPath: string
  dotGit: DotGitStatSnapshot
  /** True when cwd is strictly inside repoRoot (so a nested `git init` in cwd would change repoRoot). */
  isSubdir: boolean
  /** True when cwd differs from repoRoot (including external symlink / SMB linkfile aliases). */
  isExternalAlias?: boolean
  cachedAt: number
}

export type RepoMetaCacheValidation =
  | { valid: true }
  | { valid: false; reason: 'missing' | 'dotgit-gone' | 'dotgit-changed' | 'nested-repo-appeared' | 'cwd-gone' }

/** Normalize path separators and strip trailing slashes for safe equality checks across platforms. */
export function normalizeRepoMetaPath(rawPath: string, platform: string = process.platform): string {
  let normalized = rawPath.replace(/\\/g, '/')
  if (platform === 'win32') {
    const extUncMatch = /^\/\/\?\/UNC\/(.+)$/i.exec(normalized)
    if (extUncMatch) {
      normalized = `//${extUncMatch[1]}`
    } else {
      const extDriveMatch = /^\/\/\?\/([A-Za-z]:(?:\/.*)?)$/.exec(normalized)
      if (extDriveMatch) {
        normalized = extDriveMatch[1]
      }
    }
  }
  normalized = normalized.replace(/\/+$/, '')
  if (platform === 'win32') normalized = normalized.toLowerCase()
  return normalized
}

/** Pure validity check comparing cached `.git` stat against current filesystem observations. */
export function evaluateCachedRepoMeta(
  cached: CachedRepoMetaEntry | undefined,
  current: {
    dotGit: DotGitStatSnapshot | null
    cwdExists: boolean
    nestedDotGitExists: boolean
  }
): RepoMetaCacheValidation {
  if (!cached) return { valid: false, reason: 'missing' }
  if (!current.cwdExists) return { valid: false, reason: 'cwd-gone' }
  if (!current.dotGit) return { valid: false, reason: 'dotgit-gone' }
  if (current.dotGit.kind !== cached.dotGit.kind) {
    return { valid: false, reason: 'dotgit-changed' }
  }
  // A `.git` file (linked worktree / submodule gitfile) encodes `gitdir: ...`.
  // Any rewrite bumps mtimeNs or size; invalidate so `git rev-parse` re-resolves it.
  if (
    cached.dotGit.kind === 'file' &&
    (current.dotGit.mtimeNs !== cached.dotGit.mtimeNs || current.dotGit.size !== cached.dotGit.size)
  ) {
    return { valid: false, reason: 'dotgit-changed' }
  }
  if (cached.isSubdir && current.nestedDotGitExists) {
    return { valid: false, reason: 'nested-repo-appeared' }
  }
  return { valid: true }
}

async function statDotGit(targetPath: string): Promise<DotGitStatSnapshot | null> {
  try {
    const st = await fs.stat(targetPath, { bigint: true })
    if (st.isDirectory()) {
      return { kind: 'dir', mtimeNs: st.mtimeNs, size: st.size }
    }
    if (st.isFile()) {
      return { kind: 'file', mtimeNs: st.mtimeNs, size: st.size }
    }
    return null
  } catch {
    return null
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath)
    return true
  } catch {
    return false
  }
}

export interface RepoMetaCacheFsDeps {
  statDotGit?: (targetPath: string) => Promise<DotGitStatSnapshot | null>
  pathExists?: (targetPath: string) => Promise<boolean>
  now?: () => number
  platform?: string
}

export class GitRepoMetaCache {
  private readonly entries = new Map<string, CachedRepoMetaEntry>()
  private readonly statDotGitFn: (targetPath: string) => Promise<DotGitStatSnapshot | null>
  private readonly pathExistsFn: (targetPath: string) => Promise<boolean>
  private readonly nowFn: () => number
  private readonly platform: string

  constructor(deps: RepoMetaCacheFsDeps = {}) {
    this.statDotGitFn = deps.statDotGit ?? statDotGit
    this.pathExistsFn = deps.pathExists ?? pathExists
    this.nowFn = deps.now ?? (() => Date.now())
    this.platform = deps.platform ?? process.platform
  }

  async getValid(cwd: string): Promise<
    | { hit: true; entry: CachedRepoMetaEntry }
    | { hit: false; invalidatedReason: Exclude<RepoMetaCacheValidation, { valid: true }>['reason'] }
  > {
    const cached = this.entries.get(cwd)
    if (!cached) return { hit: false, invalidatedReason: 'missing' }

    const needsCwdCheck = cached.isSubdir || Boolean(cached.isExternalAlias)
    const [dotGit, cwdExists, nestedDotGitExists] = await Promise.all([
      this.statDotGitFn(cached.dotGitPath),
      needsCwdCheck ? this.pathExistsFn(cwd) : Promise.resolve(true),
      cached.isSubdir ? this.pathExistsFn(join(cwd, '.git')) : Promise.resolve(false)
    ])

    const check = evaluateCachedRepoMeta(cached, {
      dotGit,
      cwdExists,
      nestedDotGitExists
    })
    if (check.valid) {
      return { hit: true, entry: cached }
    }
    this.entries.delete(cwd)
    return { hit: false, invalidatedReason: check.reason }
  }

  async populate(cwd: string, repoRoot: string, gitDir: string): Promise<boolean> {
    const dotGitPath = join(repoRoot, '.git')
    const dotGit = await this.statDotGitFn(dotGitPath)
    if (!dotGit) {
      // Bare repo or custom GIT_DIR outside repoRoot: skip positive caching and
      // keep falling back to git rev-parse.
      this.entries.delete(cwd)
      return false
    }
    const normCwd = normalizeRepoMetaPath(cwd, this.platform)
    const normRoot = normalizeRepoMetaPath(repoRoot, this.platform)
    const isSameAsRoot = normCwd === normRoot
    const rootPrefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`
    const isSubdir = !isSameAsRoot && normCwd.startsWith(rootPrefix)
    const isExternalAlias = !isSameAsRoot && !isSubdir
    this.entries.set(cwd, {
      cwd,
      repoRoot,
      gitDir,
      dotGitPath,
      dotGit,
      isSubdir,
      ...(isExternalAlias ? { isExternalAlias: true } : {}),
      cachedAt: this.nowFn()
    })
    return true
  }

  delete(cwd: string): void {
    this.entries.delete(cwd)
  }

  clear(): void {
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }
}
