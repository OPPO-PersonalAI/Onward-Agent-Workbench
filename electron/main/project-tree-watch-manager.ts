/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { access, readdir, stat } from 'fs/promises'
import { watcherService } from './watcher-service-client'
import type { WatchEvent } from './watcher-rpc'
import { ProjectRootWatcherHub, type ProjectRootWatchHandle } from './project-root-watcher-hub'
import type { BrowserWindow } from 'electron'
import { join, normalize } from 'path'
import { IPC } from '../shared/ipc-channels'
import { performanceTrace } from './performance-trace'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'
import { getIgnoredRelReason, isIgnoredRel } from './project-tree-watch-ignore'
import type { ProjectTreeWatchIgnoreReason } from './project-tree-watch-ignore'
import {
  BoundedKeyedTaskQueue,
  parcelEventAction,
  PROJECT_TREE_WATCH_MAX_WALK_DEPTH,
  PROJECT_TREE_WATCH_MAX_WALK_ENTRIES,
  shouldSkipKnownFileUpdate,
  toRelativeRendererPath
} from './project-tree-watch-classify'

interface PendingStatTask {
  fullPath: string
  abs: string
  rel: string
}

interface TreeEntry {
  hubHandle: ProjectRootWatchHandle | null
  pendingAdded: Set<string>
  pendingRemoved: Set<string>
  pendingResync: boolean
  flushTimer: NodeJS.Timeout | null
  ignoredFlushTimer: NodeJS.Timeout | null
  ignoredEventCounts: Map<ProjectTreeWatchIgnoreReason, number>
  inflightWalks: number
  // Bounded stat() queue so a large build-dir churn burst cannot flood libuv's
  // 4-thread pool with thousands of simultaneous fs.promises.stat calls.
  statTaskQueue: BoundedKeyedTaskQueue<PendingStatTask>
  // Files already classified and reported to the renderer file index. Subsequent
  // content-only `update` events on these paths are O(1) no-ops (no stat(), no
  // IPC batch, no file-index invalidation). Cleared on removal or resync.
  knownFiles: Set<string>
  // Directory paths whose contents we have already enumerated at least once.
  // macOS FSEvents delivers a parent-directory "changed" event for nearly
  // every child-file mutation; we must not re-walk the subtree each time,
  // otherwise each create/rename/delete triggers an O(N) scan that pushes the
  // real file event behind a long chain of flushes.
  walkedDirs: Set<string>
  disposed: boolean
  cwdForRenderer: string
}

const FLUSH_DEBOUNCE_MS = 180
const IGNORED_SUMMARY_MS = 1000
// Upper cap so a runaway rename loop cannot unbounded-queue events.
const MAX_PENDING = 5000
export const PROJECT_TREE_WATCH_MAX_STAT_CONCURRENCY = 8
const MAX_STAT_QUEUE = 4000
const MAX_KNOWN_FILES = 50_000

// Ignore filter lives in `project-tree-watch-ignore.ts` so it can be
// unit-tested without Electron's main-process imports.

function toRendererCwd(fullPath: string): string {
  return fullPath.replace(/\\/g, '/')
}

// Normalise a relative path supplied by an in-app mutation (project.createFile
// etc.) into the renderer's canonical form, dropping ignored paths so that, e.g.,
// `.git/index.lock` or `node_modules/.cache/**` writes never reach the file
// index (FIC-24/25). Returns null for empty / ignored paths.
function normalizeMutationRel(rel: string): string | null {
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized) return null
  if (isIgnoredRel(normalized)) return null
  return normalized
}

export class ProjectTreeWatchManager {
  private entries = new Map<string, TreeEntry>()
  private readonly mainWindow: BrowserWindow
  private readonly watcherHub: ProjectRootWatcherHub
  private readonly ownsWatcherHub: boolean

  constructor(mainWindow: BrowserWindow, watcherHub?: ProjectRootWatcherHub) {
    this.mainWindow = mainWindow
    this.ownsWatcherHub = !watcherHub
    this.watcherHub = watcherHub ?? new ProjectRootWatcherHub(watcherService)
  }

  start(cwd: string): void {
    const fullPath = normalize(cwd)
    if (this.entries.has(fullPath)) return

    const entry: TreeEntry = {
      hubHandle: null,
      pendingAdded: new Set(),
      pendingRemoved: new Set(),
      pendingResync: false,
      flushTimer: null,
      ignoredFlushTimer: null,
      ignoredEventCounts: new Map(),
      inflightWalks: 0,
      statTaskQueue: new BoundedKeyedTaskQueue<PendingStatTask>({
        maxConcurrency: PROJECT_TREE_WATCH_MAX_STAT_CONCURRENCY,
        maxQueued: MAX_STAT_QUEUE,
        worker: (task) => this.classifyAndQueuePath(task.fullPath, entry, task.abs, task.rel)
      }),
      knownFiles: new Set(),
      walkedDirs: new Set(),
      disposed: false,
      cwdForRenderer: toRendererCwd(cwd)
    }
    this.entries.set(fullPath, entry)
    void this.verifyAndSubscribe(fullPath, entry)
  }

  private async verifyAndSubscribe(fullPath: string, entry: TreeEntry): Promise<void> {
    // Async existence check avoids blocking Electron's main thread when
    // `fullPath` sits on a slow or transiently disconnected network share.
    try {
      await access(fullPath)
    } catch {
      if (!entry.disposed && this.entries.get(fullPath) === entry) {
        entry.disposed = true
        entry.statTaskQueue.dispose()
        this.entries.delete(fullPath)
      }
      return
    }
    if (entry.disposed || this.entries.get(fullPath) !== entry) return

    // Route the root @parcel/watcher subscription through the shared
    // ProjectRootWatcherHub so ProjectTreeWatchManager and FileWatchManager
    // share ONE native watch per project root (zero extra OS handles and zero
    // Windows subdirectory folder locks).
    entry.hubHandle = this.watcherHub.subscribe(fullPath, {
      onEvents: ({ nativeRoot, events }) => {
        if (entry.disposed) return
        for (const event of events) {
          this.handleEvent(nativeRoot, entry, event)
        }
      },
      onError: () => {
        if (entry.disposed) return
        // The watcher faulted (overflow / backend error). Ask the renderer to
        // discard its file-index snapshot and rebuild on next use.
        entry.knownFiles.clear()
        entry.pendingResync = true
        this.scheduleFlush(entry)
      },
      onSubscribeOutcome: (info) => {
        if (info.outcome === 'resubscribe') {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_WATCHER_SERVICE_LIFECYCLE, {
            phase: 'tree-resubscribe',
            generation: info.generation ?? 0
          })
          return
        }
        if (info.outcome === 'disposed-before-subscribe') {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_SUBSCRIBE, {
            outcome: 'disposed-before-subscribe'
          })
          return
        }
        if (info.outcome === 'disposed-race') {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_SUBSCRIBE, {
            cwd: entry.cwdForRenderer,
            outcome: 'disposed-race'
          })
          return
        }
        if (info.outcome === 'ok') {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_SUBSCRIBE, {
            cwd: entry.cwdForRenderer,
            outcome: 'ok',
            canonicalized: Boolean(info.canonicalized),
            durationMs: info.durationMs ?? 0
          })
          return
        }
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_SUBSCRIBE, {
          cwd: entry.cwdForRenderer,
          outcome: 'failed',
          error: info.error ?? 'unknown'
        })
      }
    })
  }

  stop(cwd: string): void {
    const fullPath = normalize(cwd)
    const entry = this.entries.get(fullPath)
    if (!entry) return
    entry.disposed = true
    entry.statTaskQueue.dispose()
    entry.knownFiles.clear()
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    if (entry.ignoredFlushTimer) {
      clearTimeout(entry.ignoredFlushTimer)
      entry.ignoredFlushTimer = null
    }
    if (entry.hubHandle) {
      entry.hubHandle.unsubscribe()
      entry.hubHandle = null
    }
    this.entries.delete(fullPath)
  }

  dispose(): void {
    for (const cwd of [...this.entries.keys()]) {
      this.stop(cwd)
    }
    if (this.ownsWatcherHub) {
      this.watcherHub.dispose()
    }
  }

  private handleEvent(fullPath: string, entry: TreeEntry, event: WatchEvent): void {
    if (entry.disposed) return
    const rel = toRelativeRendererPath(fullPath, event.path)
    if (!rel) return
    // Drop high-frequency uninteresting paths (e.g. `.git/index.lock`,
    // `node_modules/.cache/**`) at the source. Without this, the app's own
    // git-status polling flickers `.git/objects/**` continuously and pegs
    // the renderer chasing FS events for paths Cmd+P / File Browser never
    // surfaces anyway.
    const ignoredReason = getIgnoredRelReason(rel)
    if (ignoredReason) {
      this.recordIgnoredEvent(entry, ignoredReason)
      return
    }
    if (parcelEventAction(event.type) === 'remove') {
      // @parcel/watcher tells us the path is gone — no stat needed. This is more
      // accurate than the old fs.watch stat→ENOENT inference, which raced a
      // delete-then-recreate and could misclassify a live path as removed.
      this.queueRemoval(entry, rel)
      return
    }
    // Pure content update on a file already classified into the index: skip
    // stat(), skip IPC batch, and avoid invalidating the cached file index.
    if (shouldSkipKnownFileUpdate(event.type, rel, entry.knownFiles)) {
      return
    }
    // create | update: the path exists; classify file vs directory via bounded stat queue.
    const status = entry.statTaskQueue.enqueue(rel, { fullPath, abs: event.path, rel })
    if (status === 'overflow') {
      entry.knownFiles.clear()
      entry.pendingResync = true
      this.scheduleFlush(entry)
    }
  }

  private recordKnownFile(entry: TreeEntry, rel: string): void {
    if (entry.knownFiles.size < MAX_KNOWN_FILES) {
      entry.knownFiles.add(rel)
    }
  }

  private queueRemoval(entry: TreeEntry, rel: string): void {
    // The rel path may name either a file or a directory that just went away.
    // We send it as a "removed" entry; the renderer's cache cascades prefix
    // matches so removing `src/util` also drops `src/util/*` paths that were
    // previously indexed. Also forget that we've walked this subtree so a later
    // recreation re-enumerates its contents.
    if (entry.pendingRemoved.size < MAX_PENDING) entry.pendingRemoved.add(rel)
    entry.pendingAdded.delete(rel)
    entry.knownFiles.delete(rel)
    const prefix = `${rel}/`
    for (const file of entry.knownFiles) {
      if (file.startsWith(prefix)) entry.knownFiles.delete(file)
    }
    entry.walkedDirs.delete(rel)
    for (const dir of entry.walkedDirs) {
      if (dir.startsWith(prefix)) entry.walkedDirs.delete(dir)
    }
    this.scheduleFlush(entry)
  }

  private recordIgnoredEvent(entry: TreeEntry, reason: ProjectTreeWatchIgnoreReason): void {
    if (!performanceTrace.isEnabled()) return
    entry.ignoredEventCounts.set(reason, (entry.ignoredEventCounts.get(reason) ?? 0) + 1)
    if (entry.ignoredFlushTimer) return
    entry.ignoredFlushTimer = setTimeout(() => {
      entry.ignoredFlushTimer = null
      this.flushIgnoredEvents(entry)
    }, IGNORED_SUMMARY_MS)
    entry.ignoredFlushTimer.unref?.()
  }

  private flushIgnoredEvents(entry: TreeEntry): void {
    if (entry.disposed || entry.ignoredEventCounts.size === 0) return
    const git = entry.ignoredEventCounts.get('git') ?? 0
    const nodeModules = entry.ignoredEventCounts.get('nodeModules') ?? 0
    const cache = entry.ignoredEventCounts.get('cache') ?? 0
    const dsStore = entry.ignoredEventCounts.get('dsStore') ?? 0
    entry.ignoredEventCounts.clear()
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_IGNORED_SUMMARY, {
      cwd: entry.cwdForRenderer,
      total: git + nodeModules + cache + dsStore,
      git,
      nodeModules,
      cache,
      dsStore
    })
  }

  private async classifyAndQueuePath(fullPath: string, entry: TreeEntry, abs: string, rel: string): Promise<void> {
    if (entry.disposed) return
    // Classify the path via stat. We deliberately do NOT trust the watcher to
    // distinguish files from directories — queuing a directory path as a file
    // addition would pollute Cmd+P with folder names.
    let kind: 'file' | 'dir' | 'missing' | 'unknown'
    try {
      const st = await stat(abs)
      kind = st.isDirectory() ? 'dir' : 'file'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      kind = code === 'ENOENT' ? 'missing' : 'unknown'
    }

    if (entry.disposed) return

    if (kind === 'missing') {
      // A create/update event whose path already vanished — treat as a removal.
      this.queueRemoval(entry, rel)
      return
    }

    if (kind === 'file') {
      this.recordKnownFile(entry, rel)
      if (entry.pendingAdded.size < MAX_PENDING) entry.pendingAdded.add(rel)
      entry.pendingRemoved.delete(rel)
      this.scheduleFlush(entry)
      return
    }

    if (kind === 'dir') {
      // A directory was added, renamed into place, or simply had its mtime
      // bumped because a child file was written. Only the FIRST occurrence is
      // worth enumerating — on macOS FSEvents delivers a parent-dir event
      // alongside nearly every file-level event, and re-walking the subtree
      // each time would drown out the real file event behind a burst of
      // redundant scans.
      if (entry.walkedDirs.has(rel)) return
      entry.walkedDirs.add(rel)
      void this.enqueueDirectoryContents(fullPath, entry, rel)
      return
    }
    // kind === 'unknown' (e.g. EACCES): skip; a later event or manual refresh
    // will reconcile state.
  }

  private async enqueueDirectoryContents(
    fullPath: string,
    entry: TreeEntry,
    relDir: string
  ): Promise<void> {
    entry.inflightWalks += 1
    try {
      const stack: Array<{ rel: string; depth: number }> = [{ rel: relDir, depth: 0 }]
      const visitedInodes = new Set<string>()
      let visitedEntries = 0
      let dirsWalked = 0

      while (stack.length > 0) {
        if (entry.disposed) return
        if (visitedEntries >= PROJECT_TREE_WATCH_MAX_WALK_ENTRIES) {
          entry.pendingResync = true
          return
        }
        const current = stack.pop() as { rel: string; depth: number }
        const currentAbs = join(fullPath, current.rel)
        try {
          const dirStat = await stat(currentAbs, { bigint: true })
          if (!dirStat.isDirectory()) continue
          if (dirStat.ino !== 0n) {
            const inoKey = `${dirStat.dev}:${dirStat.ino}`
            if (visitedInodes.has(inoKey)) continue
            visitedInodes.add(inoKey)
          }
        } catch {
          continue
        }

        let children
        try {
          children = await readdir(currentAbs, { withFileTypes: true })
        } catch {
          // Directory vanished mid-walk or is unreadable; move on.
          continue
        }
        for (const child of children) {
          if (entry.disposed) return
          visitedEntries += 1
          if (visitedEntries > PROJECT_TREE_WATCH_MAX_WALK_ENTRIES) {
            entry.pendingResync = true
            return
          }
          const childRel = `${current.rel}/${child.name}`.replace(/\\/g, '/')
          if (isIgnoredRel(childRel)) continue
          if (child.isDirectory()) {
            if (current.depth < PROJECT_TREE_WATCH_MAX_WALK_DEPTH) {
              stack.push({ rel: childRel, depth: current.depth + 1 })
            }
          } else if (child.isFile() || child.isSymbolicLink()) {
            this.recordKnownFile(entry, childRel)
            if (entry.pendingAdded.size < MAX_PENDING) entry.pendingAdded.add(childRel)
          }
        }

        dirsWalked += 1
        if (dirsWalked % 16 === 0 && stack.length > 0) {
          await new Promise<void>((resolveYield) => setImmediate(resolveYield))
        }
      }
    } finally {
      entry.inflightWalks -= 1
      if (!entry.disposed) this.scheduleFlush(entry)
    }
  }

  private scheduleFlush(entry: TreeEntry): void {
    if (entry.flushTimer) return
    // Burst-start marker: one event per debounce window, not per raw
    // FSEvent. Raw events are often 10-100x noisier than the debounced
    // batch; this sampling keeps the trace readable while still letting
    // SQL bucket by time.
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_EVENT, {
      cwd: entry.cwdForRenderer,
      pendingAdded: entry.pendingAdded.size,
      pendingRemoved: entry.pendingRemoved.size,
      pendingResync: entry.pendingResync
    })
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = null
      this.flush(entry)
    }, FLUSH_DEBOUNCE_MS)
  }

  private flush(entry: TreeEntry): void {
    if (entry.disposed) return
    if (this.mainWindow.isDestroyed()) return
    if (
      entry.pendingAdded.size === 0 &&
      entry.pendingRemoved.size === 0 &&
      !entry.pendingResync
    ) return

    // Flush whatever we have right now. An in-flight directory walk may still
    // discover more files — those will land in the NEXT flush via scheduleFlush
    // in enqueueDirectoryContents' finally block. Blocking on walker completion
    // here would artificially delay the file-level events that FSEvents already
    // delivered and break fast incremental-search round-trips.

    const added = [...entry.pendingAdded]
    const removed = [...entry.pendingRemoved]
    const resync = entry.pendingResync
    entry.pendingAdded.clear()
    entry.pendingRemoved.clear()
    entry.pendingResync = false

    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_BATCH, {
      cwd: entry.cwdForRenderer,
      added: added.length,
      removed: removed.length,
      resync
    })
    this.mainWindow.webContents.send(IPC.PROJECT_TREE_WATCH_EVENT, {
      cwd: entry.cwdForRenderer,
      added,
      removed,
      resync
    })
  }

  /**
   * Direct in-app mutation notification. The project.createFile / renamePath /
   * deletePath IPC handlers call this AFTER a successful fs op so the renderer
   * file index updates DETERMINISTICALLY, without depending on the OS watcher.
   *
   * The @parcel/watcher subscription above covers EXTERNAL changes (other
   * editors, `git checkout`) when the platform delivers native FS events. This
   * path covers the app's OWN edits — which must propagate even when no native
   * FS events arrive at all (unsigned dev builds / restricted hosts can deliver
   * zero FSEvents to fs.watch AND @parcel/watcher alike). It mirrors what the
   * renderer ProjectEditor UI already does via fileIndexAddFile, extended to the
   * IPC mutation surface, and runs the same ignore filter so `.git` /
   * `node_modules` noise never enters the index.
   */
  notifyMutation(cwd: string, added: string[], removed: string[]): void {
    if (this.mainWindow.isDestroyed()) return
    const cleanAdded = added.map(normalizeMutationRel).filter((p): p is string => p !== null)
    const cleanRemoved = removed.map(normalizeMutationRel).filter((p): p is string => p !== null)
    if (cleanAdded.length === 0 && cleanRemoved.length === 0) return
    const normalizedCwd = normalize(cwd)
    const entry = this.entries.get(normalizedCwd)
    if (entry && !entry.disposed) {
      for (const rel of cleanRemoved) {
        entry.knownFiles.delete(rel)
        const prefix = `${rel}/`
        for (const known of entry.knownFiles) {
          if (known.startsWith(prefix)) entry.knownFiles.delete(known)
        }
      }
      for (const rel of cleanAdded) {
        this.recordKnownFile(entry, rel)
      }
    }
    const cwdForRenderer = toRendererCwd(normalizedCwd)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROJECT_TREE_WATCH_INAPP_MUTATION, {
      cwd: cwdForRenderer,
      added: cleanAdded.length,
      removed: cleanRemoved.length
    })
    this.mainWindow.webContents.send(IPC.PROJECT_TREE_WATCH_EVENT, {
      cwd: cwdForRenderer,
      added: cleanAdded,
      removed: cleanRemoved,
      resync: false
    })
  }
}
