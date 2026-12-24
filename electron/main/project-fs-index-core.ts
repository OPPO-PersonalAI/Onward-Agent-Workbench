/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hardened, bounded Quick-Open file-index walker (`buildFileIndexDetailed`) for
 * `project-fs-worker-entry.ts`.
 *
 * Prevents Quick Open from hanging the single-threaded `project-fs-worker` on
 * huge SMB / `.repo` workspaces by enforcing:
 *   1. Directory ignore list (`.git`, `.repo`, `node_modules`, `build`, `tmp`,
 *      `out`, `dist`, `__pycache__`).
 *   2. Maximum directory depth (`FILE_INDEX_MAX_DEPTH = 16`).
 *   3. Maximum indexed file count (`FILE_INDEX_MAX_ENTRIES = 50_000`), setting
 *      `truncated: true` once reached.
 *   4. Realpath + `(dev, ino)` cycle guard (stops BOTH POSIX symlink loops AND
 *      Samba-dereferenced cyclic/duplicate symlinks where `isSymbolicLink()`
 *      returns `false` on Windows SMB).
 *   5. Bounded concurrency (`8` dirs per wave), cooperative `setImmediate`
 *      yields so `listDirectory` / `invalidateFileIndex` never starve, and
 *      cooperative cancellation (`isCancelled`).
 *
 * Pure worker-thread-safe module (zero Electron imports).
 */

import { readdir, realpath, stat } from 'fs/promises'
import { join, resolve } from 'path'

export const FILE_INDEX_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.repo',
  'node_modules',
  'build',
  'tmp',
  'out',
  'dist',
  '__pycache__'
])

export const FILE_INDEX_MAX_DEPTH = 16
export const FILE_INDEX_MAX_ENTRIES = 50_000
export const FILE_INDEX_YIELD_INTERVAL_DIRS = 16
const DIR_SCAN_BATCH_SIZE = 8

export interface FileIndexStatLike {
  dev: bigint
  ino: bigint
  isDirectory(): boolean
  isFile(): boolean
}

export interface BuildFileIndexOptions {
  ignoreDirs?: ReadonlySet<string>
  maxDepth?: number
  maxEntries?: number
  yieldIntervalDirs?: number
  platform?: NodeJS.Platform
  isCancelled?: () => boolean
  yieldFn?: () => Promise<void>
  statFn?: (targetPath: string) => Promise<FileIndexStatLike>
  realpathFn?: (targetPath: string) => Promise<string>
}

export interface BuildFileIndexResult {
  files: string[]
  truncated: boolean
  cancelled: boolean
  visitedDirs: number
  skippedIgnoredDirs: number
  skippedCycleDirs: number
}

function defaultYield(): Promise<void> {
  return new Promise((resolveYield) => setImmediate(resolveYield))
}

function defaultStatBigInt(targetPath: string): Promise<FileIndexStatLike> {
  return stat(targetPath, { bigint: true })
}

function normalizeRealDirKey(targetPath: string, platform: NodeJS.Platform): string {
  const slash = targetPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return platform === 'win32' || /^[A-Za-z]:\//.test(slash) || slash.startsWith('//')
    ? slash.toLowerCase()
    : slash
}

function toInodeKey(st: Pick<FileIndexStatLike, 'dev' | 'ino'>): string | null {
  if (typeof st.ino !== 'bigint' || st.ino === 0n) return null
  return `${st.dev}:${st.ino}`
}

/**
 * Pure check for whether a directory basename should be skipped by Quick Open
 * file indexing. Matches case-insensitively on Windows-style names.
 */
export function shouldIgnoreFileIndexDir(
  dirName: string,
  ignoreDirs: ReadonlySet<string> = FILE_INDEX_IGNORED_DIRS
): boolean {
  if (!dirName) return false
  return ignoreDirs.has(dirName) || ignoreDirs.has(dirName.toLowerCase())
}

interface DirQueueItem {
  relDir: string
  absDir: string
  depth: number
}

interface ScannedDirOutcome {
  ok: boolean
  cycleSkipped: boolean
  ignoredDirs: number
  cycleDirs: number
  files: string[]
  childDirs: DirQueueItem[]
}

export async function buildFileIndexDetailed(
  root: string,
  options: BuildFileIndexOptions = {}
): Promise<BuildFileIndexResult> {
  const rootPath = resolve(root)
  const ignoreDirs = options.ignoreDirs ?? FILE_INDEX_IGNORED_DIRS
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? FILE_INDEX_MAX_DEPTH))
  const maxEntries = Math.max(0, Math.floor(options.maxEntries ?? FILE_INDEX_MAX_ENTRIES))
  const yieldIntervalDirs = Math.max(1, Math.floor(options.yieldIntervalDirs ?? FILE_INDEX_YIELD_INTERVAL_DIRS))
  const platform = options.platform ?? process.platform
  const isCancelled = options.isCancelled
  const yieldFn = options.yieldFn ?? defaultYield
  const statFn = options.statFn ?? defaultStatBigInt
  const realpathFn = options.realpathFn ?? realpath

  const files: string[] = []
  let truncated = false
  let cancelled = false
  let visitedDirs = 0
  let skippedIgnoredDirs = 0
  let skippedCycleDirs = 0

  if (isCancelled?.()) {
    return { files, truncated, cancelled: true, visitedDirs, skippedIgnoredDirs, skippedCycleDirs }
  }

  const visitedInodes = new Set<string>()
  const visitedRealDirs = new Set<string>()

  // Seed cycle-guard sets with the root directory itself so any symlink or
  // Samba-dereferenced ancestor loop back to root is caught immediately.
  try {
    const rootStat = await statFn(rootPath)
    if (!rootStat.isDirectory()) {
      return { files, truncated, cancelled, visitedDirs, skippedIgnoredDirs, skippedCycleDirs }
    }
    const rootIno = toInodeKey(rootStat)
    if (rootIno) visitedInodes.add(rootIno)
  } catch {
    return { files, truncated, cancelled, visitedDirs, skippedIgnoredDirs, skippedCycleDirs }
  }
  try {
    visitedRealDirs.add(normalizeRealDirKey(await realpathFn(rootPath), platform))
  } catch {
    visitedRealDirs.add(normalizeRealDirKey(rootPath, platform))
  }

  const queue: DirQueueItem[] = [{ relDir: '', absDir: rootPath, depth: 0 }]
  let queueHead = 0
  let dirsSinceYield = 0

  const scanOneDirectory = async (item: DirQueueItem): Promise<ScannedDirOutcome> => {
    const localFiles: string[] = []
    const childDirs: DirQueueItem[] = []
    let localIgnored = 0
    let localCycles = 0

    // Root (depth 0) was already seeded above; for subdirectories, verify inode
    // before reading so Samba-dereferenced cyclic/duplicate symlinks never loop.
    if (item.depth > 0) {
      try {
        const dirStat = await statFn(item.absDir)
        if (!dirStat.isDirectory()) {
          return { ok: false, cycleSkipped: false, ignoredDirs: 0, cycleDirs: 0, files: localFiles, childDirs }
        }
        const inoKey = toInodeKey(dirStat)
        if (inoKey) {
          if (visitedInodes.has(inoKey)) {
            return { ok: false, cycleSkipped: true, ignoredDirs: 0, cycleDirs: 1, files: localFiles, childDirs }
          }
          visitedInodes.add(inoKey)
        }
      } catch {
        return { ok: false, cycleSkipped: false, ignoredDirs: 0, cycleDirs: 0, files: localFiles, childDirs }
      }
    }

    let dirents
    try {
      dirents = await readdir(item.absDir, { withFileTypes: true })
    } catch {
      return { ok: false, cycleSkipped: false, ignoredDirs: 0, cycleDirs: 0, files: localFiles, childDirs }
    }

    for (const dirent of dirents) {
      const name = dirent.name
      const childRel = item.relDir ? `${item.relDir}/${name}` : name
      const childAbs = join(item.absDir, name)

      if (dirent.isDirectory()) {
        if (shouldIgnoreFileIndexDir(name, ignoreDirs)) {
          localIgnored += 1
          continue
        }
        if (item.depth < maxDepth) {
          childDirs.push({ relDir: childRel, absDir: childAbs, depth: item.depth + 1 })
        }
        continue
      }

      if (dirent.isFile()) {
        localFiles.push(childRel)
        continue
      }

      if (dirent.isSymbolicLink()) {
        try {
          const targetStat = await statFn(childAbs)
          if (targetStat.isDirectory()) {
            if (shouldIgnoreFileIndexDir(name, ignoreDirs)) {
              localIgnored += 1
              continue
            }
            if (item.depth >= maxDepth) continue
            const inoKey = toInodeKey(targetStat)
            if (inoKey && visitedInodes.has(inoKey)) {
              localCycles += 1
              continue
            }
            let realKey: string | null = null
            try {
              realKey = normalizeRealDirKey(await realpathFn(childAbs), platform)
            } catch {
              realKey = null
            }
            if (realKey && visitedRealDirs.has(realKey)) {
              localCycles += 1
              continue
            }
            if (realKey) visitedRealDirs.add(realKey)
            childDirs.push({ relDir: childRel, absDir: childAbs, depth: item.depth + 1 })
          } else if (targetStat.isFile()) {
            localFiles.push(childRel)
          }
        } catch {
          // Broken or unreadable symlink — ignore cleanly.
        }
      }
    }

    return {
      ok: true,
      cycleSkipped: false,
      ignoredDirs: localIgnored,
      cycleDirs: localCycles,
      files: localFiles,
      childDirs
    }
  }

  while (queueHead < queue.length) {
    if (isCancelled?.()) {
      cancelled = true
      break
    }
    if (files.length >= maxEntries) {
      truncated = true
      break
    }

    const batch: DirQueueItem[] = []
    while (batch.length < DIR_SCAN_BATCH_SIZE && queueHead < queue.length) {
      batch.push(queue[queueHead])
      queueHead += 1
    }

    const outcomes = await Promise.all(batch.map((item) => scanOneDirectory(item)))

    if (isCancelled?.()) {
      cancelled = true
      break
    }

    for (const outcome of outcomes) {
      skippedIgnoredDirs += outcome.ignoredDirs
      skippedCycleDirs += outcome.cycleDirs
      if (!outcome.ok) continue
      visitedDirs += 1

      for (const relFile of outcome.files) {
        if (files.length >= maxEntries) {
          truncated = true
          break
        }
        files.push(relFile)
      }
      if (truncated) break

      for (const childDir of outcome.childDirs) {
        queue.push(childDir)
      }
    }

    if (truncated) break

    dirsSinceYield += batch.length
    if (dirsSinceYield >= yieldIntervalDirs && queueHead < queue.length) {
      dirsSinceYield = 0
      await yieldFn()
    }
  }

  return {
    files,
    truncated,
    cancelled,
    visitedDirs,
    skippedIgnoredDirs,
    skippedCycleDirs
  }
}
