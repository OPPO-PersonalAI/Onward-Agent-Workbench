/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure retry/backoff policy for `ImageWatchManager` watcher rebuilds.
 *
 * Kept separate from Node `fs` / Electron types so unit tests can lock the
 * exact retry ceiling and exponential backoff schedule without timers.
 */

export const IMAGE_WATCH_REBUILD_BASE_DELAY_MS = 500
export const IMAGE_WATCH_REBUILD_MAX_DELAY_MS = 8_000
export const IMAGE_WATCH_REBUILD_MAX_RETRIES = 5

export interface ImageWatchRebuildDecision {
  shouldRetry: boolean
  delayMs: number
}

/**
 * Compute whether an image file watcher rebuild should be scheduled for
 * `retryCount` and after what delay.
 *
 * - `retryCount <= 0` represents a healthy rename-triggered rebuild (atomic
 *   save) and runs after the base delay (`500 ms`).
 * - `1 <= retryCount <= IMAGE_WATCH_REBUILD_MAX_RETRIES` represents a recovery
 *   attempt after a watcher error / failed `stat` / failed `watch()`, using
 *   capped exponential backoff (`500, 1000, 2000, 4000, 8000 ms`).
 * - `retryCount > IMAGE_WATCH_REBUILD_MAX_RETRIES` stops retrying so SMB or
 *   inaccessible share watch errors never spin indefinitely.
 */
export function decideImageWatchRebuild(retryCount: number): ImageWatchRebuildDecision {
  const normalized = Number.isFinite(retryCount) ? Math.floor(retryCount) : 0
  if (normalized <= 0) {
    return {
      shouldRetry: true,
      delayMs: IMAGE_WATCH_REBUILD_BASE_DELAY_MS
    }
  }
  if (normalized > IMAGE_WATCH_REBUILD_MAX_RETRIES) {
    return {
      shouldRetry: false,
      delayMs: 0
    }
  }
  const exponent = Math.min(normalized - 1, 10)
  const delayMs = Math.min(
    IMAGE_WATCH_REBUILD_MAX_DELAY_MS,
    IMAGE_WATCH_REBUILD_BASE_DELAY_MS * (2 ** exponent)
  )
  return {
    shouldRetry: true,
    delayMs
  }
}
