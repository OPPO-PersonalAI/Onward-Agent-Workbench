/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure classification & bounded-queue helpers for `ProjectTreeWatchManager`.
 * Kept dependency-free so every policy can be unit-tested in plain Node
 * without Electron's main-process imports (mirrors `project-tree-watch-ignore.ts`).
 *
 *   - 'delete' → 'remove': the path is gone. We can drop it (and cascade prefix
 *     removals) WITHOUT a stat — more accurate than the old fs.watch
 *     stat→ENOENT inference, which raced a delete-then-recreate.
 *   - 'create' | 'update' → 'classify': the path exists; the caller stats it to
 *     decide file (add) vs directory (walk). 'update' is treated like 'create'
 *     on purpose: it is idempotent for the filename index (re-adding a known
 *     file is a no-op) and guards the case where a rapid create-then-update
 *     coalesced the 'create' away.
 */
export const PROJECT_TREE_WATCH_MAX_WALK_DEPTH = 16
export const PROJECT_TREE_WATCH_MAX_WALK_ENTRIES = 5000

const WIN_EXT_UNC_RE = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i
const WIN_EXT_DRIVE_RE = /^(?:\\\\|\/\/)\?[\\/]([A-Za-z]:(?:[\\/].*)?)$/i

function normalizeWatchSlashPath(rawPath: string): string {
  let value = rawPath.trim()
  const extUnc = WIN_EXT_UNC_RE.exec(value)
  if (extUnc) {
    value = `//${extUnc[1]}`
  } else {
    const extDrive = WIN_EXT_DRIVE_RE.exec(value)
    if (extDrive) {
      value = extDrive[1]
    }
  }
  value = value.replace(/\\/g, '/')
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
 * Compute the forward-slash project-relative path from an OS watcher event
 * path `abs` relative to the watched root `cwd`.
 *
 * Cross-platform guarantees (P1-2):
 * - Strips Win32 extended-length prefixes (`\\?\UNC\...`, `\\?\X:\...`) and
 *   normalizes UNC `\\server\share` / `//server/share` consistently.
 * - Matches case-insensitively on `win32` (and Windows drive/UNC paths) while
 *   preserving the original relative path casing.
 * - Enforces a strict `/` path-boundary check so `Z:\foo` NEVER matches
 *   sibling `Z:\foobar\a.ts`.
 */
export function toRelativeRendererPath(
  cwd: string,
  abs: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!cwd || !abs) return null
  const normCwd = normalizeWatchSlashPath(cwd)
  const normAbs = normalizeWatchSlashPath(abs)
  const isWindows =
    platform === 'win32' ||
    /^[A-Za-z]:\//.test(normCwd) ||
    /^\/\/[^/]+\/[^/]/.test(normCwd) ||
    /^[A-Za-z]:\//.test(normAbs) ||
    /^\/\/[^/]+\/[^/]/.test(normAbs)

  const cmpCwd = isWindows ? normCwd.toLowerCase() : normCwd
  const cmpAbs = isWindows ? normAbs.toLowerCase() : normAbs
  const prefix = cmpCwd.endsWith('/') ? cmpCwd : `${cmpCwd}/`
  if (!cmpAbs.startsWith(prefix)) return null

  const sliceStart = normCwd.endsWith('/') ? normCwd.length : normCwd.length + 1
  const rel = normAbs.slice(sliceStart).replace(/^\/+/, '')
  return rel || null
}

export type ParcelEventType = 'create' | 'update' | 'delete'
export type ParcelEventAction = 'remove' | 'classify'

export function parcelEventAction(type: ParcelEventType): ParcelEventAction {
  return type === 'delete' ? 'remove' : 'classify'
}

/**
 * Returns true when a pure content `update` event targets a file already known
 * to live in the index — allowing `ProjectTreeWatchManager` to skip `stat()`,
 * skip `IPC.PROJECT_TREE_WATCH_EVENT`, and avoid spurious file-index
 * invalidations during sustained Agent file writes.
 */
export function shouldSkipKnownFileUpdate(
  type: ParcelEventType,
  rel: string,
  knownFiles: ReadonlySet<string>
): boolean {
  return type === 'update' && knownFiles.has(rel)
}

/**
 * Deduplicating, concurrency-bounded async task queue used to cap parallel
 * `fs.promises.stat` calls in `ProjectTreeWatchManager` so massive build-dir
 * write bursts never saturate libuv's thread pool.
 */
export class BoundedKeyedTaskQueue<T> {
  private readonly maxConcurrency: number
  private readonly maxQueued: number
  private readonly worker: (item: T) => Promise<void>
  private readonly queue: Array<{ key: string; item: T }> = []
  private readonly queuedKeys = new Set<string>()
  private inFlight = 0
  private disposed = false

  constructor(options: {
    maxConcurrency: number
    maxQueued: number
    worker: (item: T) => Promise<void>
  }) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency)
    this.maxQueued = Math.max(1, options.maxQueued)
    this.worker = options.worker
  }

  enqueue(key: string, item: T): 'enqueued' | 'duplicate' | 'overflow' | 'disposed' {
    if (this.disposed) return 'disposed'
    if (this.queuedKeys.has(key)) return 'duplicate'
    if (this.queue.length >= this.maxQueued) return 'overflow'
    this.queuedKeys.add(key)
    this.queue.push({ key, item })
    this.drain()
    return 'enqueued'
  }

  clear(): void {
    this.queue.length = 0
    this.queuedKeys.clear()
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }

  inspect(): { inFlight: number; queued: number } {
    return { inFlight: this.inFlight, queued: this.queue.length }
  }

  private drain(): void {
    while (!this.disposed && this.inFlight < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!
      this.queuedKeys.delete(next.key)
      this.inFlight += 1
      void this.worker(next.item)
        .catch(() => {
          // Worker handles its own errors; never break the drain loop.
        })
        .finally(() => {
          this.inFlight -= 1
          if (!this.disposed) {
            this.drain()
          }
        })
    }
  }
}
