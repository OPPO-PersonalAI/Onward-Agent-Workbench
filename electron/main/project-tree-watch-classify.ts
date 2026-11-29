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
