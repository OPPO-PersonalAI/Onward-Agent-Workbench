/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath as fsRealpathCallback } from 'fs'
import { realpath } from 'fs/promises'
import { normalize, posix, resolve } from 'path'
import { promisify } from 'util'

const realpathCallbackAsync = promisify(fsRealpathCallback)
import type { WatchCallback, WatchEvent, WatchSubscription } from './watcher-rpc.ts'
import { isCurrentWatchSubscription, WatcherConnectionError } from './watcher-rpc.ts'
import { normalizeComparableFsPath } from '../../src/components/ProjectEditor/utils/markdownPreviewSync.ts'

export interface ProjectRootWatchBackend {
  subscribe(
    path: string,
    callback: WatchCallback,
    options?: { ignore?: string[] }
  ): Promise<WatchSubscription>
}

export interface ProjectRootWatchEventBatch {
  nativeRoot: string
  events: WatchEvent[]
}

export interface ProjectRootWatchSubscribeOutcome {
  outcome: 'ok' | 'failed' | 'disposed-before-subscribe' | 'disposed-race' | 'resubscribe'
  nativeRoot?: string
  canonicalized?: boolean
  durationMs?: number
  generation?: number
  error?: string
}

export interface ProjectRootWatchListener {
  onEvents: (batch: ProjectRootWatchEventBatch) => void
  onError?: (error: Error) => void
  onSubscribeOutcome?: (info: ProjectRootWatchSubscribeOutcome) => void
}

export interface ProjectRootWatchHandle {
  unsubscribe: () => void
}

interface RootEntry {
  key: string
  fullPath: string
  nativeRoot: string | null
  subscribeGeneration: number
  subscription: WatchSubscription | null
  status: 'idle' | 'subscribing' | 'active' | 'failed'
  lastError: string | null
  disposed: boolean
  listeners: Map<number, ProjectRootWatchListener>
}

export interface ProjectRootWatcherHubOptions {
  realpathFn?: (targetPath: string) => Promise<string>
  platform?: string
  now?: () => number
  /** Native `@parcel/watcher` ignore globs (defaults to `PROJECT_ROOT_WATCHER_IGNORE`). */
  ignore?: readonly string[]
}

/**
 * High-frequency noise directories dropped at the native `@parcel/watcher`
 * boundary so utility-process -> main IPC never serializes `.git`,
 * `node_modules`, or cache-dir churn storms. If a user explicitly opens a file
 * inside one of these directories, `FileWatchManager` detects the match via
 * `isRelativePathIgnoredByRootWatcher` and monitors it via Layer 2 `stat`.
 */
export const PROJECT_ROOT_WATCHER_IGNORE: readonly string[] = [
  '.git',
  '.git/**',
  '.repo',
  '.repo/**',
  '**/.repo/**',
  'node_modules',
  'node_modules/**',
  'tmp',
  'tmp/**',
  '**/tmp/**',
  'out',
  'out/**',
  '**/out/**',
  '.cache',
  '.cache/**',
  '.next',
  '.next/**',
  'dist/.cache',
  'dist/.cache/**',
  '.turbo',
  '.turbo/**',
  '.parcel-cache',
  '.parcel-cache/**',
  '**/.DS_Store'
]

const IGNORED_ROOT_PREFIXES = [
  '.git/',
  '.repo/',
  'node_modules/',
  'tmp/',
  'out/',
  '.cache/',
  '.next/',
  'dist/.cache/',
  '.turbo/',
  '.parcel-cache/'
] as const

const IGNORED_ROOT_EXACT = new Set([
  '.git',
  '.repo',
  'node_modules',
  'tmp',
  'out',
  '.cache',
  '.next',
  'dist/.cache',
  '.turbo',
  '.parcel-cache',
  '.DS_Store'
])

/**
 * Pure check for whether a project-relative path falls under
 * `PROJECT_ROOT_WATCHER_IGNORE` (used by `FileWatchManager` to route files
 * opened inside ignored dirs directly to Layer 2 `stat` fallback).
 */
export function isRelativePathIgnoredByRootWatcher(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized) return false
  if (IGNORED_ROOT_EXACT.has(normalized)) return true
  for (const prefix of IGNORED_ROOT_PREFIXES) {
    if (normalized.startsWith(prefix)) return true
  }
  const lastSlash = normalized.lastIndexOf('/')
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  return (
    base === '.DS_Store' ||
    base === '.repo' ||
    base === 'tmp' ||
    base === 'out' ||
    normalized.includes('/.git/') ||
    normalized.includes('/.repo/') ||
    normalized.includes('/node_modules/') ||
    normalized.includes('/tmp/') ||
    normalized.includes('/out/')
  )
}

/**
 * Ref-counted, process-shared hub over the isolated `watcherService`
 * (`@parcel/watcher`) that multiplexes a SINGLE native subscription per project
 * root across `ProjectTreeWatchManager` and `FileWatchManager`.
 *
 * Architectural rationale:
 * - Watching the project root once (rather than per-subdirectory) avoids the
 *   Windows `ReadDirectoryChangesW` subdirectory folder-lock trap and costs
 *   zero extra `inotify` descriptors when the file index already watches the
 *   workspace.
 * - Passes `PROJECT_ROOT_WATCHER_IGNORE` to `@parcel/watcher` so `.git` /
 *   `node_modules` / cache churn is filtered in the native utility process
 *   before crossing IPC into main.
 * - Resolves `realpath` once per root so macOS `/var` <-> `/private/var`
 *   aliases match native FSEvents paths consistently.
 * - Automatically resubscribes every active root on `WatcherConnectionError`
 *   (e.g., if the isolated watcher utility process crashes and respawns).
 */
export class ProjectRootWatcherHub {
  private entries = new Map<string, RootEntry>()
  private nextListenerId = 0
  private readonly backend: ProjectRootWatchBackend
  private readonly realpathFn: (targetPath: string) => Promise<string>
  private readonly platform: string
  private readonly now: () => number
  private readonly ignore: readonly string[]

  constructor(backend: ProjectRootWatchBackend, options: ProjectRootWatcherHubOptions = {}) {
    this.backend = backend
    this.platform = options.platform ?? process.platform
    this.realpathFn = options.realpathFn ?? ((targetPath) =>
      this.platform === 'win32' ? realpathCallbackAsync(targetPath) : realpath(targetPath)
    )
    this.now = options.now ?? (() => performance.now())
    this.ignore = options.ignore ?? PROJECT_ROOT_WATCHER_IGNORE
  }

  subscribe(rootPath: string, listener: ProjectRootWatchListener): ProjectRootWatchHandle {
    const fullPath =
      this.platform !== 'win32' && rootPath.startsWith('/')
        ? posix.normalize(rootPath)
        : normalize(resolve(rootPath))
    const key = normalizeComparableFsPath(fullPath, this.platform)
    const listenerId = ++this.nextListenerId

    let entry = this.entries.get(key)
    let isNewEntry = false
    if (!entry) {
      entry = {
        key,
        fullPath,
        nativeRoot: null,
        subscribeGeneration: 0,
        subscription: null,
        status: 'idle',
        lastError: null,
        disposed: false,
        listeners: new Map()
      }
      this.entries.set(key, entry)
      isNewEntry = true
    }

    entry.listeners.set(listenerId, listener)

    if (isNewEntry || entry.status === 'failed') {
      void this.subscribeNative(entry)
    } else if (entry.status === 'active' && entry.nativeRoot) {
      listener.onSubscribeOutcome?.({
        outcome: 'ok',
        nativeRoot: entry.nativeRoot,
        canonicalized: entry.nativeRoot !== entry.fullPath,
        durationMs: 0,
        generation: entry.subscribeGeneration
      })
    }

    let released = false
    return {
      unsubscribe: () => {
        if (released) return
        released = true
        this.releaseListener(key, listenerId)
      }
    }
  }

  dispose(): void {
    const allEntries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of allEntries) {
      entry.disposed = true
      entry.listeners.clear()
      const subscription = entry.subscription
      entry.subscription = null
      if (subscription) {
        void subscription.unsubscribe().catch(() => {
          // Best-effort teardown on shutdown.
        })
      }
    }
  }

  inspect(): {
    rootCount: number
    totalListeners: number
    roots: Array<{ key: string; nativeRoot: string | null; status: string; listeners: number }>
  } {
    let totalListeners = 0
    const roots: Array<{ key: string; nativeRoot: string | null; status: string; listeners: number }> = []
    for (const entry of this.entries.values()) {
      totalListeners += entry.listeners.size
      roots.push({
        key: entry.key,
        nativeRoot: entry.nativeRoot,
        status: entry.status,
        listeners: entry.listeners.size
      })
    }
    return { rootCount: this.entries.size, totalListeners, roots }
  }

  private releaseListener(key: string, listenerId: number): void {
    const entry = this.entries.get(key)
    if (!entry) return
    const removed = entry.listeners.get(listenerId)
    entry.listeners.delete(listenerId)
    if (entry.listeners.size > 0) return

    // Last listener left: tear down the shared native subscription.
    const wasSubscribing = entry.status === 'subscribing'
    entry.disposed = true
    this.entries.delete(key)
    if (wasSubscribing) {
      removed?.onSubscribeOutcome?.({
        outcome: 'disposed-before-subscribe',
        generation: entry.subscribeGeneration
      })
    }
    const subscription = entry.subscription
    entry.subscription = null
    if (subscription) {
      void subscription.unsubscribe().catch(() => {
        // Ignore teardown races.
      })
    }
  }

  private async subscribeNative(entry: RootEntry): Promise<void> {
    const generation = ++entry.subscribeGeneration
    const started = this.now()
    entry.status = 'subscribing'
    entry.lastError = null

    try {
      const nativeRoot = await this.realpathFn(entry.fullPath)
      if (!isCurrentWatchSubscription(entry.disposed, generation, entry.subscribeGeneration)) {
        for (const listener of entry.listeners.values()) {
          listener.onSubscribeOutcome?.({
            outcome: 'disposed-before-subscribe',
            generation
          })
        }
        return
      }

      const subscription = await this.backend.subscribe(nativeRoot, (err, events) => {
        if (!isCurrentWatchSubscription(entry.disposed, generation, entry.subscribeGeneration)) return
        if (err) {
          for (const listener of [...entry.listeners.values()]) {
            listener.onError?.(err)
          }
          if (err instanceof WatcherConnectionError && !entry.disposed && entry.listeners.size > 0) {
            for (const listener of [...entry.listeners.values()]) {
              listener.onSubscribeOutcome?.({
                outcome: 'resubscribe',
                generation
              })
            }
            const previous = entry.subscription
            entry.subscription = null
            void previous?.unsubscribe().catch(() => {})
            void this.subscribeNative(entry)
          }
          return
        }
        if (events.length === 0) return
        const batch: ProjectRootWatchEventBatch = { nativeRoot, events }
        for (const listener of [...entry.listeners.values()]) {
          listener.onEvents(batch)
        }
      }, { ignore: [...this.ignore] })

      if (!isCurrentWatchSubscription(entry.disposed, generation, entry.subscribeGeneration)) {
        try {
          await subscription.unsubscribe()
        } catch {
          // Ignore teardown error after race.
        }
        for (const listener of entry.listeners.values()) {
          listener.onSubscribeOutcome?.({
            outcome: 'disposed-race',
            nativeRoot,
            generation
          })
        }
        return
      }

      entry.nativeRoot = nativeRoot
      entry.subscription = subscription
      entry.status = 'active'
      const durationMs = this.now() - started
      const canonicalized = nativeRoot !== entry.fullPath
      for (const listener of [...entry.listeners.values()]) {
        listener.onSubscribeOutcome?.({
          outcome: 'ok',
          nativeRoot,
          canonicalized,
          durationMs,
          generation
        })
      }
    } catch (error) {
      if (!isCurrentWatchSubscription(entry.disposed, generation, entry.subscribeGeneration)) return
      entry.subscription = null
      entry.status = 'failed'
      const errorText = String((error as Error)?.message ?? error).slice(0, 256)
      entry.lastError = errorText
      for (const listener of [...entry.listeners.values()]) {
        listener.onSubscribeOutcome?.({
          outcome: 'failed',
          error: errorText,
          durationMs: this.now() - started,
          generation
        })
      }
    }
  }
}
