/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath as fsRealpathCallback } from 'fs'
import { readFile, realpath, stat } from 'fs/promises'
import { dirname, extname, join, normalize, relative, resolve } from 'path'
import { promisify } from 'util'

const realpathCallbackAsync = promisify(fsRealpathCallback)
import { IPC } from '../shared/ipc-channels.ts'
import {
  isRelativePathIgnoredByRootWatcher,
  type ProjectRootWatchHandle,
  type ProjectRootWatcherHub
} from './project-root-watcher-hub.ts'
import {
  computeWatchReadScheduleDelay,
  evaluateFileStatProbe,
  FILE_WATCH_BURST_DEBOUNCE_MS,
  FILE_WATCH_BURST_THRESHOLD,
  FILE_WATCH_BURST_WINDOW_MS,
  FILE_WATCH_EVENT_DEBOUNCE_MS,
  FILE_WATCH_EVENT_MAX_WAIT_MS,
  FILE_WATCH_MAX_READ_BYTES,
  isPathWithinRoot,
  normalizeComparableFsPath,
  RACY_MTIME_WINDOW_MS,
  type FileStatFingerprint
} from '../../src/components/ProjectEditor/utils/markdownPreviewSync.ts'

export {
  FILE_WATCH_BURST_DEBOUNCE_MS,
  FILE_WATCH_BURST_THRESHOLD,
  FILE_WATCH_BURST_WINDOW_MS,
  FILE_WATCH_EVENT_DEBOUNCE_MS,
  FILE_WATCH_EVENT_MAX_WAIT_MS,
  FILE_WATCH_MAX_READ_BYTES
}

export interface FileWatchTargetWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  webContents: {
    send(channel: string, ...args: unknown[]): void
  }
  on?(event: string, listener: () => void): unknown
  removeListener?(event: string, listener: () => void): unknown
}

export interface FileWatchTracePayload {
  outcome:
    | 'watch-started'
    | 'watch-stopped'
    | 'emitted-changed'
    | 'emitted-deleted'
    | 'skipped-unchanged'
    | 'skipped-stale-seq'
    | 'skipped-size-cap'
    | 'stat-probe-triggered'
    | 'save-recorded'
    | 'reconcile-window-focus'
    | 'reconcile-watcher-error'
    | 'watcher-attached'
    | 'watcher-fallback-stat-only'
    | 'visibility-paused'
    | 'visibility-resumed'
  trigger?: string
  ext?: string
  contentLen?: number
  reason?: string
}

export interface FileWatchOptions {
  /** Workspace root enclosing this file (enables shared root @parcel/watcher). */
  rootPath?: string
  /** Content already held by the renderer when watch() starts (closes open->watch race). */
  initialContent?: string
}

export interface FileWatchManagerOptions {
  watcherHub?: ProjectRootWatcherHub | null
  statProbeIntervalMs?: number
  eventDebounceMs?: number
  burstDebounceMs?: number
  eventMaxWaitMs?: number
  burstWindowMs?: number
  burstThreshold?: number
  maxReadBytes?: number
  racyWindowMs?: number
  platform?: string
  now?: () => number
  trace?: (payload: FileWatchTracePayload) => void
  readFileFn?: (targetPath: string) => Promise<string>
  statFn?: (targetPath: string) => Promise<FileStatFingerprint>
  realpathFn?: (targetPath: string) => Promise<string>
}

interface WatchEntry {
  key: string
  /** Logical normalized path emitted over IPC (matches renderer expectation). */
  logicalPath: string
  /** Lowercased basename for O(1) root-bucket event pre-filtering. */
  basenameLower: string
  /** Comparable normalized logical path (case-folded on win32). */
  comparableLogicalPath: string
  /** Physical canonical path (resolves macOS /var -> /private/var aliases). */
  comparablePhysicalPath: string | null
  rootPath: string | null
  rootBucketKey: string | null
  relFromRoot: string | null
  layer1Active: boolean
  lastLayer1EventAt: number
  debounceTimer: NodeJS.Timeout | null
  pendingSinceMs: number | null
  recentEventTimestamps: number[]
  lastContent: string | null
  lastStat: FileStatFingerprint | null
  lastDeleted: boolean
  readSeq: number
  activeReadCount: number
  probeInFlight: boolean
  refCount: number
  disposed: boolean
}

interface RootWatcherBucket {
  rootKey: string
  rootPath: string
  nativeRoot: string | null
  status: 'subscribing' | 'active' | 'failed'
  handle: ProjectRootWatchHandle
  entries: Set<WatchEntry>
  /** Comparable logical/physical path -> WatchEntry for O(1) dispatch. */
  byComparablePath: Map<string, WatchEntry>
  /** Lowercased basenames currently watched under this root (fast reject). */
  basenames: Set<string>
}

export const FILE_WATCH_STAT_PROBE_INTERVAL_MS = 1500

async function defaultStatFingerprint(targetPath: string): Promise<FileStatFingerprint> {
  const st = await stat(targetPath, { bigint: true })
  return {
    mtimeNs: st.mtimeNs,
    size: st.size,
    ino: st.ino
  }
}

function getFileExt(filePath: string): string {
  return extname(filePath).toLowerCase().slice(0, 16)
}

function extractLowerBasename(rawPath: string): string {
  const sepIdx = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'))
  return (sepIdx >= 0 ? rawPath.slice(sepIdx + 1) : rawPath).toLowerCase()
}

/**
 * Four-layer cross-platform active-file change monitor:
 *
 * - **Layer 1 (Fast Event Push, coalesced 150–450ms):** Multiplexes a SINGLE
 *   per-root `ProjectRootWatcherHub` subscription across all watched files in
 *   the same workspace with an O(1) basename pre-filter + comparable-path Map
 *   lookup (zero Windows subdirectory locks, zero O(W*E) regex fan-out). Files
 *   outside the project root or inside natively ignored directories (`.git`,
 *   `node_modules`, cache dirs) cleanly fall back to Layer 2.
 * - **Layer 2 (Layer-1-Aware Lightweight `stat` Safety Net, 1.5s):** Runs a
 *   visibility-gated `stat({ bigint: true })` probe ONLY for actively watched
 *   files while the window is visible (paused when hidden/minimized or
 *   unwatched), skipping entries with pending/in-flight reads and suppressing
 *   redundant Racy-Git double reads while Layer 1 is actively delivering
 *   events, while still catching silent OS watcher drops within 1.5s.
 * - **Layer 3 (Deterministic Lifecycle Reconciliation):** Reconciles all
 *   watched files via cheap `stat()`-first probing on window `focus` / `show` /
 *   `restore` and on watcher connection errors.
 * - **Layer 4 (Freshness, Ordering & Safety Protocol):** Content-aware
 *   self-save dedup (`recordSavedContent`), stat-preserving `syncKnownContent`,
 *   monotonic `readSeq`, pre-read `stat` TOCTOU guard, `maxReadBytes` cap, and
 *   `initialContent` open->watch handshake.
 */
export class FileWatchManager {
  private entries = new Map<string, WatchEntry>()
  private rootBuckets = new Map<string, RootWatcherBucket>()
  private statProbeTimer: NodeJS.Timeout | null = null
  private windowVisible = true
  private disposed = false

  private readonly mainWindow: FileWatchTargetWindow
  private readonly watcherHub: ProjectRootWatcherHub | null
  private readonly statProbeIntervalMs: number
  private readonly eventDebounceMs: number
  private readonly burstDebounceMs: number
  private readonly eventMaxWaitMs: number
  private readonly burstWindowMs: number
  private readonly burstThreshold: number
  private readonly maxReadBytes: number
  private readonly racyWindowMs: number
  private readonly platform: string
  private readonly now: () => number
  private readonly trace: (payload: FileWatchTracePayload) => void
  private readonly readFileFn: (targetPath: string) => Promise<string>
  private readonly statFn: (targetPath: string) => Promise<FileStatFingerprint>
  private readonly realpathFn: (targetPath: string) => Promise<string>

  private readonly onWindowShow = () => {
    this.handleWindowVisibilityChange(true, 'show')
  }
  private readonly onWindowRestore = () => {
    this.handleWindowVisibilityChange(true, 'restore')
  }
  private readonly onWindowFocus = () => {
    this.handleWindowVisibilityChange(true, 'focus')
  }
  private readonly onWindowHide = () => {
    this.handleWindowVisibilityChange(false, 'hide')
  }
  private readonly onWindowMinimize = () => {
    this.handleWindowVisibilityChange(false, 'minimize')
  }

  constructor(
    mainWindow: FileWatchTargetWindow,
    options: FileWatchManagerOptions = {}
  ) {
    this.mainWindow = mainWindow
    this.watcherHub = options.watcherHub ?? null
    this.statProbeIntervalMs = options.statProbeIntervalMs ?? FILE_WATCH_STAT_PROBE_INTERVAL_MS
    this.eventDebounceMs = options.eventDebounceMs ?? FILE_WATCH_EVENT_DEBOUNCE_MS
    this.burstDebounceMs =
      options.burstDebounceMs ??
      Math.max(this.eventDebounceMs, Math.min(FILE_WATCH_BURST_DEBOUNCE_MS, this.eventDebounceMs * 2))
    this.eventMaxWaitMs =
      options.eventMaxWaitMs ??
      Math.max(this.burstDebounceMs, Math.min(FILE_WATCH_EVENT_MAX_WAIT_MS, this.eventDebounceMs * 3))
    this.burstWindowMs = options.burstWindowMs ?? FILE_WATCH_BURST_WINDOW_MS
    this.burstThreshold = options.burstThreshold ?? FILE_WATCH_BURST_THRESHOLD
    this.maxReadBytes = options.maxReadBytes ?? FILE_WATCH_MAX_READ_BYTES
    this.racyWindowMs = options.racyWindowMs ?? RACY_MTIME_WINDOW_MS
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? (() => Date.now())
    this.trace = options.trace ?? (() => {})
    this.readFileFn = options.readFileFn ?? ((targetPath) => readFile(targetPath, 'utf-8'))
    this.statFn = options.statFn ?? defaultStatFingerprint
    this.realpathFn = options.realpathFn ?? ((targetPath) =>
      this.platform === 'win32' ? realpathCallbackAsync(targetPath) : realpath(targetPath)
    )

    this.windowVisible = this.computeWindowVisible()
    this.mainWindow.on?.('show', this.onWindowShow)
    this.mainWindow.on?.('restore', this.onWindowRestore)
    this.mainWindow.on?.('focus', this.onWindowFocus)
    this.mainWindow.on?.('hide', this.onWindowHide)
    this.mainWindow.on?.('minimize', this.onWindowMinimize)
  }

  watch(fullPath: string, options: FileWatchOptions = {}): void {
    if (this.disposed) return
    const logicalPath = normalize(fullPath)
    const key = normalizeComparableFsPath(logicalPath, this.platform)
    const existing = this.entries.get(key)
    if (existing) {
      existing.refCount += 1
      if (options.initialContent !== undefined && existing.lastContent !== options.initialContent) {
        existing.lastContent = options.initialContent
        existing.lastStat = null
        void this.readAndEmit(existing, 'watch-reattach-handshake')
      }
      this.syncStatProbeTimer()
      return
    }

    const normalizedRoot = options.rootPath ? normalize(resolve(options.rootPath)) : null
    const entry: WatchEntry = {
      key,
      logicalPath,
      basenameLower: extractLowerBasename(logicalPath),
      comparableLogicalPath: key,
      comparablePhysicalPath: null,
      rootPath: normalizedRoot,
      rootBucketKey: null,
      relFromRoot: null,
      layer1Active: false,
      lastLayer1EventAt: 0,
      debounceTimer: null,
      pendingSinceMs: null,
      recentEventTimestamps: [],
      lastContent: options.initialContent !== undefined ? options.initialContent : null,
      lastStat: null,
      lastDeleted: false,
      readSeq: 0,
      activeReadCount: 0,
      probeInFlight: false,
      refCount: 1,
      disposed: false
    }
    this.entries.set(key, entry)
    this.trace({ outcome: 'watch-started', ext: getFileExt(logicalPath) })

    // Resolve physical path asynchronously (handles macOS /var -> /private/var
    // and symlinked files) and establish initial baseline / handshake check.
    void this.resolvePhysicalPath(entry)

    if (options.initialContent !== undefined) {
      // Renderer told us the exact content it opened; verify disk right now so
      // any write that landed between openFile() and watch() is surfaced.
      void this.readAndEmit(entry, 'watch-init-handshake')
    } else {
      // Legacy caller (e.g. Git Diff file watch): capture disk baseline silently.
      void this.seedBaseline(entry)
    }

    this.attachRootWatcher(entry)
    this.syncStatProbeTimer()
  }

  unwatch(fullPath: string): void {
    const key = normalizeComparableFsPath(normalize(fullPath), this.platform)
    const entry = this.entries.get(key)
    if (!entry) return
    entry.refCount -= 1
    if (entry.refCount > 0) return

    entry.disposed = true
    this.cleanupEntry(entry)
    this.entries.delete(key)
    this.trace({ outcome: 'watch-stopped', ext: getFileExt(entry.logicalPath) })
    this.syncStatProbeTimer()
  }

  /**
   * Content-aware self-save recording (Layer 4).
   *
   * Replaces the old 1000ms wall-clock `suppressNext` blind window:
   * - Updates `lastContent` immediately so our own save's OS event dedups as
   *   unchanged (zero self-echo).
   * - Preserves `lastStat` when `knownStat` is supplied or content is already
   *   identical (prevents spurious `no-baseline` Layer 2 reads); clears
   *   `lastStat` only when content changed without a known post-save stat so
   *   Layer 1's self-save event or Layer 2 re-establishes the baseline cleanly.
   */
  recordSavedContent(fullPath: string, content: string, knownStat?: FileStatFingerprint): void {
    const key = normalizeComparableFsPath(normalize(fullPath), this.platform)
    const entry = this.entries.get(key)
    if (!entry || entry.disposed) return
    const unchanged = entry.lastContent === content && entry.lastStat !== null
    entry.readSeq += 1
    entry.lastContent = content
    if (knownStat) {
      entry.lastStat = knownStat
    } else if (!unchanged) {
      entry.lastStat = null
    }
    entry.lastDeleted = false
    this.clearPendingSchedule(entry)
    this.trace({
      outcome: 'save-recorded',
      ext: getFileExt(entry.logicalPath),
      contentLen: content.length
    })
  }

  /**
   * Sync the watcher's known baseline after a renderer-driven disk read
   * (e.g. manual Refresh Preview or retained-view reload).
   *
   * Preserves `lastStat` whenever `content` matches `entry.lastContent` and a
   * baseline already exists — eliminating the focus/refresh -> `lastStat=null`
   * -> Layer-2 `no-baseline` double-read loop.
   */
  syncKnownContent(fullPath: string, content: string, knownStat?: FileStatFingerprint): void {
    const key = normalizeComparableFsPath(normalize(fullPath), this.platform)
    const entry = this.entries.get(key)
    if (!entry || entry.disposed) return
    const unchanged = entry.lastContent === content && entry.lastStat !== null
    if (unchanged && !knownStat) {
      return
    }
    entry.readSeq += 1
    entry.lastContent = content
    if (knownStat) {
      entry.lastStat = knownStat
    } else if (!unchanged) {
      entry.lastStat = null
    }
    entry.lastDeleted = false
  }

  /**
   * Backward-compatible shim: if a caller has no saved content to supply,
   * force-reconcile rather than opening a blind suppression window.
   */
  suppressNext(fullPath: string, savedContent?: string): void {
    if (savedContent !== undefined) {
      this.recordSavedContent(fullPath, savedContent)
      return
    }
    const key = normalizeComparableFsPath(normalize(fullPath), this.platform)
    const entry = this.entries.get(key)
    if (!entry || entry.disposed) return
    this.clearPendingSchedule(entry)
    void this.seedBaseline(entry)
  }

  /** Layer 3: immediately reconcile one watched file against disk. */
  async reconcileFile(fullPath: string, trigger = 'manual-reconcile'): Promise<void> {
    const key = normalizeComparableFsPath(normalize(fullPath), this.platform)
    const entry = this.entries.get(key)
    if (!entry || entry.disposed) return
    await this.probeEntry(entry, trigger, true)
  }

  /** Layer 3: immediately reconcile all actively watched files against disk. */
  async reconcileAll(trigger = 'reconcile-all'): Promise<void> {
    const snapshot = [...this.entries.values()]
    await Promise.all(snapshot.map((entry) => this.probeEntry(entry, trigger, false)))
  }

  /** Test & diagnostic inspection helper. */
  inspect(): {
    watchedCount: number
    rootBucketCount: number
    windowVisible: boolean
    statProbeActive: boolean
  } {
    return {
      watchedCount: this.entries.size,
      rootBucketCount: this.rootBuckets.size,
      windowVisible: this.windowVisible,
      statProbeActive: this.statProbeTimer !== null
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopStatProbeTimer()
    this.mainWindow.removeListener?.('show', this.onWindowShow)
    this.mainWindow.removeListener?.('restore', this.onWindowRestore)
    this.mainWindow.removeListener?.('focus', this.onWindowFocus)
    this.mainWindow.removeListener?.('hide', this.onWindowHide)
    this.mainWindow.removeListener?.('minimize', this.onWindowMinimize)
    for (const [key, entry] of this.entries) {
      entry.disposed = true
      this.cleanupEntry(entry)
      this.entries.delete(key)
    }
    for (const bucket of [...this.rootBuckets.values()]) {
      bucket.handle.unsubscribe()
    }
    this.rootBuckets.clear()
  }

  private computeWindowVisible(): boolean {
    if (this.mainWindow.isDestroyed()) return false
    return this.mainWindow.isVisible() && !this.mainWindow.isMinimized()
  }

  private handleWindowVisibilityChange(visible: boolean, trigger: string): void {
    if (this.disposed) return
    const nextVisible = visible && this.computeWindowVisible()
    const changed = nextVisible !== this.windowVisible
    this.windowVisible = nextVisible
    this.syncStatProbeTimer()
    if (changed) {
      this.trace({
        outcome: nextVisible ? 'visibility-resumed' : 'visibility-paused',
        trigger
      })
    }
    if (nextVisible && this.entries.size > 0) {
      this.trace({ outcome: 'reconcile-window-focus', trigger })
      void this.reconcileAll(`window-${trigger}`)
    }
  }

  private syncStatProbeTimer(): void {
    if (this.disposed || this.entries.size === 0 || !this.windowVisible || this.statProbeIntervalMs <= 0) {
      this.stopStatProbeTimer()
      return
    }
    if (this.statProbeTimer) return
    this.statProbeTimer = setInterval(() => {
      if (this.disposed || !this.windowVisible) {
        this.stopStatProbeTimer()
        return
      }
      for (const entry of [...this.entries.values()]) {
        void this.probeEntry(entry, 'stat-probe', false)
      }
    }, this.statProbeIntervalMs)
    this.statProbeTimer.unref?.()
  }

  private stopStatProbeTimer(): void {
    if (this.statProbeTimer) {
      clearInterval(this.statProbeTimer)
      this.statProbeTimer = null
    }
  }

  private attachRootWatcher(entry: WatchEntry): void {
    if (
      !this.watcherHub ||
      !entry.rootPath ||
      !isPathWithinRoot({
        candidatePath: entry.logicalPath,
        rootPath: entry.rootPath,
        platform: this.platform
      })
    ) {
      this.trace({
        outcome: 'watcher-fallback-stat-only',
        ext: getFileExt(entry.logicalPath),
        reason: !this.watcherHub ? 'no-hub' : !entry.rootPath ? 'no-root' : 'outside-root'
      })
      return
    }

    const rootPath = entry.rootPath
    const relFromRoot = relative(rootPath, entry.logicalPath)
    if (isRelativePathIgnoredByRootWatcher(relFromRoot)) {
      this.trace({
        outcome: 'watcher-fallback-stat-only',
        ext: getFileExt(entry.logicalPath),
        reason: 'ignored-by-root-watcher'
      })
      return
    }

    entry.relFromRoot = relFromRoot
    const rootKey = normalizeComparableFsPath(rootPath, this.platform)
    entry.rootBucketKey = rootKey

    let bucket = this.rootBuckets.get(rootKey)
    if (!bucket) {
      const createdBucket: RootWatcherBucket = {
        rootKey,
        rootPath,
        nativeRoot: null,
        status: 'subscribing',
        handle: { unsubscribe: () => {} },
        entries: new Set(),
        byComparablePath: new Map(),
        basenames: new Set()
      }
      this.rootBuckets.set(rootKey, createdBucket)
      createdBucket.handle = this.watcherHub.subscribe(rootPath, {
        onSubscribeOutcome: (info) => {
          if (this.rootBuckets.get(rootKey) !== createdBucket) return
          if (info.outcome === 'ok' && info.nativeRoot) {
            createdBucket.status = 'active'
            createdBucket.nativeRoot = info.nativeRoot
            for (const item of createdBucket.entries) {
              if (item.disposed) continue
              item.layer1Active = true
              this.indexDerivedPhysicalPath(createdBucket, item, info.nativeRoot)
              this.trace({
                outcome: 'watcher-attached',
                ext: getFileExt(item.logicalPath)
              })
            }
          } else if (info.outcome === 'failed') {
            createdBucket.status = 'failed'
            for (const item of createdBucket.entries) {
              if (item.disposed) continue
              item.layer1Active = false
              this.trace({
                outcome: 'watcher-fallback-stat-only',
                ext: getFileExt(item.logicalPath),
                reason: info.error ?? 'subscribe-failed'
              })
            }
          }
        },
        onEvents: ({ events }) => {
          if (this.rootBuckets.get(rootKey) !== createdBucket || createdBucket.entries.size === 0) return
          const matched = new Set<WatchEntry>()
          for (const event of events) {
            const base = extractLowerBasename(event.path)
            if (!createdBucket.basenames.has(base)) continue
            const normalizedEvent = normalizeComparableFsPath(event.path, this.platform)
            const hit = createdBucket.byComparablePath.get(normalizedEvent)
            if (hit && !hit.disposed) {
              matched.add(hit)
            }
          }
          if (matched.size === 0) return
          const nowMs = this.now()
          for (const item of matched) {
            item.lastLayer1EventAt = nowMs
            this.scheduleCoalescedRead(item, 'watcher', nowMs)
          }
        },
        onError: () => {
          if (this.rootBuckets.get(rootKey) !== createdBucket) return
          for (const item of [...createdBucket.entries]) {
            if (item.disposed) continue
            item.layer1Active = false
            this.trace({
              outcome: 'reconcile-watcher-error',
              ext: getFileExt(item.logicalPath)
            })
            void this.probeEntry(item, 'watcher-error', true)
          }
        }
      })
      bucket = createdBucket
    }

    this.registerEntryInBucket(bucket, entry)
    if (bucket.status === 'active' && bucket.nativeRoot) {
      entry.layer1Active = true
      this.indexDerivedPhysicalPath(bucket, entry, bucket.nativeRoot)
      this.trace({
        outcome: 'watcher-attached',
        ext: getFileExt(entry.logicalPath)
      })
    } else if (bucket.status === 'failed') {
      this.trace({
        outcome: 'watcher-fallback-stat-only',
        ext: getFileExt(entry.logicalPath),
        reason: 'subscribe-failed'
      })
    }
  }

  private registerEntryInBucket(bucket: RootWatcherBucket, entry: WatchEntry): void {
    bucket.entries.add(entry)
    bucket.byComparablePath.set(entry.comparableLogicalPath, entry)
    if (entry.comparablePhysicalPath) {
      bucket.byComparablePath.set(entry.comparablePhysicalPath, entry)
    }
    bucket.basenames.add(entry.basenameLower)
  }

  private indexDerivedPhysicalPath(
    bucket: RootWatcherBucket,
    entry: WatchEntry,
    nativeRoot: string
  ): void {
    if (!entry.relFromRoot) return
    if (!entry.comparablePhysicalPath) {
      const derivedPhysical = normalize(join(nativeRoot, entry.relFromRoot))
      entry.comparablePhysicalPath = normalizeComparableFsPath(derivedPhysical, this.platform)
    }
    bucket.byComparablePath.set(entry.comparablePhysicalPath, entry)
  }

  private detachEntryFromBucket(entry: WatchEntry): void {
    const rootKey = entry.rootBucketKey
    entry.rootBucketKey = null
    entry.layer1Active = false
    if (!rootKey) return
    const bucket = this.rootBuckets.get(rootKey)
    if (!bucket) return
    bucket.entries.delete(entry)
    if (bucket.entries.size === 0) {
      this.rootBuckets.delete(rootKey)
      bucket.handle.unsubscribe()
      return
    }
    // Rebuild lookup indices for remaining entries in this root bucket.
    bucket.byComparablePath.clear()
    bucket.basenames.clear()
    for (const remaining of bucket.entries) {
      if (remaining.disposed) continue
      this.registerEntryInBucket(bucket, remaining)
    }
  }

  private async resolvePhysicalPath(entry: WatchEntry): Promise<void> {
    let resolvedComparable: string | null = null
    try {
      const physical = await this.realpathFn(entry.logicalPath)
      resolvedComparable = normalizeComparableFsPath(physical, this.platform)
    } catch {
      // File may not exist yet or be mid-rename; fall back to parent realpath.
      try {
        const parentPhysical = await this.realpathFn(dirname(entry.logicalPath))
        const base = entry.logicalPath.slice(dirname(entry.logicalPath).length).replace(/^[\\/]+/, '')
        if (base) {
          resolvedComparable = normalizeComparableFsPath(join(parentPhysical, base), this.platform)
        }
      } catch {
        // Parent unavailable; logical path comparison + Layer 2 stat still cover it.
      }
    }
    if (entry.disposed || !resolvedComparable) return
    entry.comparablePhysicalPath = resolvedComparable
    if (entry.rootBucketKey) {
      const bucket = this.rootBuckets.get(entry.rootBucketKey)
      if (bucket && bucket.entries.has(entry)) {
        bucket.byComparablePath.set(resolvedComparable, entry)
      }
    }
  }

  private scheduleCoalescedRead(entry: WatchEntry, trigger: string, nowMs: number): void {
    if (entry.disposed) return
    const cutoff = nowMs - this.burstWindowMs
    while (entry.recentEventTimestamps.length > 0 && entry.recentEventTimestamps[0] < cutoff) {
      entry.recentEventTimestamps.shift()
    }
    entry.recentEventTimestamps.push(nowMs)

    if (entry.pendingSinceMs === null) {
      entry.pendingSinceMs = nowMs
    }

    const delayMs = computeWatchReadScheduleDelay({
      nowMs,
      pendingSinceMs: entry.pendingSinceMs,
      recentEventCountInWindow: entry.recentEventTimestamps.length,
      baseDebounceMs: this.eventDebounceMs,
      burstDebounceMs: this.burstDebounceMs,
      maxWaitMs: this.eventMaxWaitMs,
      burstThreshold: this.burstThreshold
    })

    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = null
    }

    if (delayMs <= 0) {
      entry.pendingSinceMs = null
      void this.readAndEmit(entry, trigger)
      return
    }

    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null
      entry.pendingSinceMs = null
      if (!entry.disposed) {
        void this.readAndEmit(entry, trigger)
      }
    }, delayMs)
  }

  private clearPendingSchedule(entry: WatchEntry): void {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = null
    }
    entry.pendingSinceMs = null
  }

  private async seedBaseline(entry: WatchEntry): Promise<void> {
    const seq = ++entry.readSeq
    try {
      // Capture stat BEFORE readFile so a concurrent write during readFile
      // cannot pair a newer stat with older content (pre-read TOCTOU invariant).
      const preStat = await this.statFn(entry.logicalPath)
      if (preStat.size > BigInt(this.maxReadBytes)) {
        if (!entry.disposed && seq === entry.readSeq) {
          entry.lastStat = preStat
          entry.lastDeleted = false
        }
        return
      }
      const content = await this.readFileFn(entry.logicalPath)
      if (entry.disposed || seq !== entry.readSeq) {
        this.trace({ outcome: 'skipped-stale-seq', trigger: 'seed-baseline', ext: getFileExt(entry.logicalPath) })
        return
      }
      entry.lastStat = preStat
      entry.lastContent = content
      entry.lastDeleted = false
    } catch {
      // Initial baseline unavailable (file missing/unreadable); Layer 1/2 will retry.
    }
  }

  private async probeEntry(entry: WatchEntry, trigger: string, forceRead: boolean): Promise<void> {
    if (entry.disposed || entry.probeInFlight) return
    // Layer-1-aware guard: never collide with a pending debounced or in-flight
    // Layer 1 read during periodic stat probing (prevents wasted reads and
    // skipped-stale-seq collisions).
    if (!forceRead && trigger === 'stat-probe' && (entry.debounceTimer !== null || entry.activeReadCount > 0)) {
      return
    }
    entry.probeInFlight = true
    try {
      if (forceRead) {
        await this.readAndEmit(entry, trigger)
        return
      }
      let currentStat: FileStatFingerprint
      try {
        currentStat = await this.statFn(entry.logicalPath)
      } catch (error) {
        if (entry.disposed) return
        if (isEnoentError(error)) {
          if (!entry.lastDeleted) {
            entry.lastDeleted = true
            entry.lastStat = null
            this.trace({ outcome: 'emitted-deleted', trigger, ext: getFileExt(entry.logicalPath) })
            this.emitChange(entry.logicalPath, 'deleted')
          }
        }
        return
      }

      if (entry.disposed) return

      const nowMs = this.now()
      const layer1ActiveWindowMs = Math.max(this.racyWindowMs * 2, this.statProbeIntervalMs * 2)
      const layer1RecentlyActive =
        entry.layer1Active &&
        entry.lastLayer1EventAt > 0 &&
        nowMs - entry.lastLayer1EventAt <= layer1ActiveWindowMs

      const decision = evaluateFileStatProbe({
        previous: entry.lastStat,
        current: currentStat,
        nowMs,
        racyWindowMs: this.racyWindowMs,
        layer1Active: layer1RecentlyActive
      })
      if (!decision.shouldRead && !entry.lastDeleted) {
        return
      }

      this.trace({
        outcome: 'stat-probe-triggered',
        trigger,
        reason: entry.lastDeleted ? 'recreated' : decision.shouldRead ? decision.reason : 'recreated',
        ext: getFileExt(entry.logicalPath)
      })
      await this.readAndEmit(entry, trigger, currentStat)
    } finally {
      entry.probeInFlight = false
    }
  }

  private async readAndEmit(
    entry: WatchEntry,
    trigger: string,
    knownPreStat?: FileStatFingerprint
  ): Promise<void> {
    if (entry.disposed) return
    const seq = ++entry.readSeq
    entry.activeReadCount += 1
    try {
      // Pre-read stat invariant: stat BEFORE readFile so a mid-read mutation
      // leaves entry.lastStat older than disk and guarantees the next probe catches it.
      const preStat = knownPreStat ?? (await this.statFn(entry.logicalPath))
      if (entry.disposed || seq !== entry.readSeq) {
        this.trace({
          outcome: 'skipped-stale-seq',
          trigger,
          ext: getFileExt(entry.logicalPath)
        })
        return
      }
      if (preStat.size > BigInt(this.maxReadBytes)) {
        entry.lastStat = preStat
        entry.lastDeleted = false
        this.trace({
          outcome: 'skipped-size-cap',
          trigger,
          ext: getFileExt(entry.logicalPath),
          contentLen: Number(
            preStat.size > BigInt(Number.MAX_SAFE_INTEGER)
              ? Number.MAX_SAFE_INTEGER
              : preStat.size
          )
        })
        return
      }

      const content = await this.readFileFn(entry.logicalPath)
      if (entry.disposed || seq !== entry.readSeq) {
        this.trace({
          outcome: 'skipped-stale-seq',
          trigger,
          ext: getFileExt(entry.logicalPath)
        })
        return
      }

      const prevIno = entry.lastStat?.ino
      const wasDeleted = entry.lastDeleted
      entry.lastStat = preStat
      entry.lastDeleted = false

      if (prevIno !== undefined && prevIno !== preStat.ino) {
        void this.resolvePhysicalPath(entry)
      }

      if (!wasDeleted && entry.lastContent !== null && content === entry.lastContent) {
        this.trace({
          outcome: 'skipped-unchanged',
          trigger,
          ext: getFileExt(entry.logicalPath),
          contentLen: content.length
        })
        return
      }

      const isFirstBaselineWithoutInitialContent = entry.lastContent === null && !wasDeleted && trigger === 'seed-baseline'
      entry.lastContent = content
      if (isFirstBaselineWithoutInitialContent) return

      this.trace({
        outcome: 'emitted-changed',
        trigger,
        ext: getFileExt(entry.logicalPath),
        contentLen: content.length
      })
      this.emitChange(entry.logicalPath, 'changed', content)
    } catch (error) {
      if (entry.disposed || seq !== entry.readSeq) return
      if (isEnoentError(error)) {
        if (!entry.lastDeleted) {
          entry.lastDeleted = true
          entry.lastStat = null
          this.trace({
            outcome: 'emitted-deleted',
            trigger,
            ext: getFileExt(entry.logicalPath)
          })
          this.emitChange(entry.logicalPath, 'deleted')
        }
      }
    } finally {
      entry.activeReadCount = Math.max(0, entry.activeReadCount - 1)
    }
  }

  private emitChange(fullPath: string, changeType: 'changed' | 'deleted', content?: string): void {
    if (this.mainWindow.isDestroyed()) return
    this.mainWindow.webContents.send(IPC.PROJECT_FILE_CHANGED, fullPath, changeType, content)
  }

  private cleanupEntry(entry: WatchEntry): void {
    this.clearPendingSchedule(entry)
    this.detachEntryFromBucket(entry)
  }
}

function isEnoentError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === 'ENOENT'
  )
}
