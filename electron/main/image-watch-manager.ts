/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { watch, stat } from 'fs'
import type { FSWatcher, Stats } from 'fs'
import { resolve, normalize } from 'path'
import type { BrowserWindow } from 'electron'
import { IPC } from '../shared/ipc-channels.ts'
import { decideImageWatchRebuild } from './image-watch-policy.ts'

interface ImageWatchEntry {
  watcher: FSWatcher | null
  debounceTimer: NodeJS.Timeout | null
  rebuildTimer: NodeJS.Timeout | null
  lastMtimeMs: number
  lastSize: number
  relativePath: string
  errorRetryCount: number
  disposed: boolean
}

export interface ImageWatchManagerDeps {
  watchFn?: typeof watch
  statFn?: typeof stat
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

const DEBOUNCE_MS = 400
const MAX_IMAGE_WATCHERS = 50

export class ImageWatchManager {
  private entries = new Map<string, ImageWatchEntry>()
  private root = ''
  private readonly mainWindow: Pick<BrowserWindow, 'isDestroyed' | 'webContents'>
  private readonly watchFn: typeof watch
  private readonly statFn: typeof stat
  private readonly setTimeoutFn: typeof setTimeout
  private readonly clearTimeoutFn: typeof clearTimeout

  constructor(
    mainWindow: Pick<BrowserWindow, 'isDestroyed' | 'webContents'>,
    deps: ImageWatchManagerDeps = {}
  ) {
    this.mainWindow = mainWindow
    this.watchFn = deps.watchFn ?? watch
    this.statFn = deps.statFn ?? stat
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout
  }

  watchImages(root: string, relativePaths: string[]): void {
    this.root = root
    for (const relPath of relativePaths) {
      if (this.entries.size >= MAX_IMAGE_WATCHERS) break
      const fullPath = normalize(resolve(root, relPath))
      if (this.entries.has(fullPath)) continue

      const entry: ImageWatchEntry = {
        watcher: null,
        debounceTimer: null,
        rebuildTimer: null,
        lastMtimeMs: 0,
        lastSize: -1,
        relativePath: relPath,
        errorRetryCount: 0,
        disposed: false
      }
      this.entries.set(fullPath, entry)

      this.statFn(fullPath, (error, stats) => {
        if (entry.disposed) return
        if (!error) {
          entry.lastMtimeMs = stats.mtimeMs
          entry.lastSize = stats.size
        }
        this.createWatcher(fullPath, entry, 0)
      })
    }
  }

  unwatchImages(root: string, relativePaths: string[]): void {
    for (const relPath of relativePaths) {
      const fullPath = normalize(resolve(root, relPath))
      const entry = this.entries.get(fullPath)
      if (!entry) continue
      entry.disposed = true
      this.cleanupEntry(entry)
      this.entries.delete(fullPath)
    }
  }

  unwatchAll(): void {
    for (const [key, entry] of this.entries) {
      entry.disposed = true
      this.cleanupEntry(entry)
      this.entries.delete(key)
    }
  }

  dispose(): void {
    this.unwatchAll()
  }

  private createWatcher(fullPath: string, entry: ImageWatchEntry, retryCount: number): void {
    if (entry.disposed) return

    entry.errorRetryCount = retryCount

    if (entry.watcher) {
      try { entry.watcher.close() } catch { /* ignore */ }
      entry.watcher = null
    }

    try {
      entry.watcher = this.watchFn(fullPath, { persistent: false }, (eventType) => {
        if (eventType === 'rename') {
          this.scheduleRebuild(fullPath, entry, 0)
          return
        }
        this.handleEvent(fullPath, entry)
      })

      entry.watcher.on('error', () => {
        this.scheduleRebuild(fullPath, entry, entry.errorRetryCount + 1)
      })
    } catch {
      this.scheduleRebuild(fullPath, entry, entry.errorRetryCount + 1)
    }
  }

  private scheduleRebuild(fullPath: string, entry: ImageWatchEntry, retryCount: number): void {
    if (entry.disposed) return

    if (entry.watcher) {
      try { entry.watcher.close() } catch { /* ignore */ }
      entry.watcher = null
    }

    if (entry.rebuildTimer) {
      this.clearTimeoutFn(entry.rebuildTimer)
      entry.rebuildTimer = null
    }

    const decision = decideImageWatchRebuild(retryCount)
    if (!decision.shouldRetry) {
      entry.errorRetryCount = retryCount
      return
    }

    entry.rebuildTimer = this.setTimeoutFn(() => {
      entry.rebuildTimer = null
      if (entry.disposed) return

      this.statFn(fullPath, (error, stats) => {
        if (entry.disposed) return

        if (error) {
          this.emitChange(entry.relativePath)
          this.scheduleRebuild(fullPath, entry, retryCount + 1)
          return
        }

        this.createWatcher(fullPath, entry, retryCount)
        this.checkAndEmit(entry, stats)
      })
    }, decision.delayMs)
  }

  private handleEvent(fullPath: string, entry: ImageWatchEntry): void {
    if (entry.disposed) return

    if (entry.debounceTimer) {
      this.clearTimeoutFn(entry.debounceTimer)
    }

    entry.debounceTimer = this.setTimeoutFn(() => {
      entry.debounceTimer = null
      if (entry.disposed) return

      this.statFn(fullPath, (error, stats) => {
        if (entry.disposed) return
        if (error) {
          this.emitChange(entry.relativePath)
          return
        }
        entry.errorRetryCount = 0
        this.checkAndEmit(entry, stats)
      })
    }, DEBOUNCE_MS)
  }

  private checkAndEmit(entry: ImageWatchEntry, stats: Stats): void {
    if (stats.mtimeMs === entry.lastMtimeMs && stats.size === entry.lastSize) return
    entry.lastMtimeMs = stats.mtimeMs
    entry.lastSize = stats.size
    this.emitChange(entry.relativePath)
  }

  private emitChange(relativePath: string): void {
    if (this.mainWindow.isDestroyed()) return
    this.mainWindow.webContents.send(IPC.PROJECT_IMAGE_FILE_CHANGED, relativePath)
  }

  private cleanupEntry(entry: ImageWatchEntry): void {
    if (entry.debounceTimer) {
      this.clearTimeoutFn(entry.debounceTimer)
      entry.debounceTimer = null
    }
    if (entry.rebuildTimer) {
      this.clearTimeoutFn(entry.rebuildTimer)
      entry.rebuildTimer = null
    }
    if (entry.watcher) {
      try { entry.watcher.close() } catch { /* ignore */ }
      entry.watcher = null
    }
  }
}
