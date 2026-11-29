/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure decision tables and cross-platform path/freshness helpers for Markdown
 * preview synchronization and active-file external change detection.
 *
 * Kept strictly free of Electron/React/DOM imports so every predicate can be
 * loaded directly in plain Node unit tests (`test/unittest/markdown-preview-sync-state.test.mts`)
 * and shared between main (`electron/main/file-watch-manager.ts`) and renderer
 * (`src/components/ProjectEditor/ProjectEditor.tsx`).
 */

export type PreviewRestorePhaseLike = 'idle' | 'waiting-html' | 'restoring-layout' | 'revealing'

/**
 * Window around a file's mtime during which coarse filesystem timestamp
 * granularity or same-tick rapid writes ("racy git" class) may leave
 * `(mtimeNs, size, ino)` unchanged despite new bytes on disk.
 */
export const RACY_MTIME_WINDOW_MS = 2000

/**
 * Coalescing & safety-cap constants for active-file watch delivery.
 * - Single writes settle in `FILE_WATCH_EVENT_DEBOUNCE_MS` (150ms).
 * - Under sustained bursts (> `FILE_WATCH_BURST_THRESHOLD` events/sec), the
 *   trailing window widens to `FILE_WATCH_BURST_DEBOUNCE_MS` (300ms) while
 *   `FILE_WATCH_EVENT_MAX_WAIT_MS` (450ms) prevents trailing-debounce
 *   starvation under sub-150ms streaming writes.
 * - Files exceeding `FILE_WATCH_MAX_READ_BYTES` (5 MiB) are skipped before
 *   UTF-8 IPC read to prevent main/renderer memory and event-loop stalls.
 */
export const FILE_WATCH_EVENT_DEBOUNCE_MS = 150
export const FILE_WATCH_BURST_DEBOUNCE_MS = 300
export const FILE_WATCH_EVENT_MAX_WAIT_MS = 450
export const FILE_WATCH_BURST_WINDOW_MS = 1000
export const FILE_WATCH_BURST_THRESHOLD = 3
export const FILE_WATCH_MAX_READ_BYTES = 5 * 1024 * 1024

export interface FileStatFingerprint {
  mtimeNs: bigint
  size: bigint
  ino: bigint
}

export type FileStatProbeDecision =
  | { shouldRead: false; reason: 'fingerprint-unchanged' }
  | { shouldRead: true; reason: 'no-baseline' | 'fingerprint-changed' | 'racy-window' }

/**
 * Decide whether an active-file `stat({ bigint: true })` safety-net probe
 * should follow up with a `readFile` + exact content comparison.
 *
 * - Always reads when there is no baseline fingerprint yet.
 * - Always reads when `(mtimeNs, size, ino)` differs from baseline (`ino`
 *   catches POSIX atomic temp+rename even when mtime and size collide).
 * - Applies the Racy-Git rule when Layer 1 is NOT actively delivering events
 *   (`layer1Active !== true`): if `nowMs` is within `racyWindowMs` of the
 *   file's mtime, confirms via `readFile` so rapid back-to-back writes on
 *   coarse filesystems or silent OS watchers can never be missed. When Layer 1
 *   is actively delivering events (`layer1Active === true`), skips redundant
 *   same-fingerprint re-reads to prevent double-read storms during streaming.
 */
export function evaluateFileStatProbe(args: {
  previous: FileStatFingerprint | null
  current: FileStatFingerprint
  nowMs: number
  racyWindowMs?: number
  layer1Active?: boolean
}): FileStatProbeDecision {
  const { previous, current, nowMs } = args
  if (!previous) {
    return { shouldRead: true, reason: 'no-baseline' }
  }
  if (
    previous.mtimeNs !== current.mtimeNs ||
    previous.size !== current.size ||
    previous.ino !== current.ino
  ) {
    return { shouldRead: true, reason: 'fingerprint-changed' }
  }
  if (args.layer1Active === true) {
    return { shouldRead: false, reason: 'fingerprint-unchanged' }
  }
  const racyWindowMs = args.racyWindowMs ?? RACY_MTIME_WINDOW_MS
  const mtimeMs = Number(current.mtimeNs / 1_000_000n)
  if (racyWindowMs > 0 && Math.abs(nowMs - mtimeMs) <= racyWindowMs) {
    return { shouldRead: true, reason: 'racy-window' }
  }
  return { shouldRead: false, reason: 'fingerprint-unchanged' }
}

/**
 * Compute the next timer delay for a coalesced throttle+debounce watch read:
 * - Uses `baseDebounceMs` for isolated writes.
 * - Widens to `burstDebounceMs` once `recentEventCountInWindow > burstThreshold`
 *   so 150ms sustained Agent streaming coalesces instead of driving 6-7 full
 *   Monaco updates/sec.
 * - Caps the total wait since `pendingSinceMs` at `maxWaitMs` so fast <150ms
 *   streaming writes never starve Layer 1.
 */
export function computeWatchReadScheduleDelay(args: {
  nowMs: number
  pendingSinceMs: number
  recentEventCountInWindow: number
  baseDebounceMs: number
  burstDebounceMs: number
  maxWaitMs: number
  burstThreshold?: number
}): number {
  const threshold = args.burstThreshold ?? FILE_WATCH_BURST_THRESHOLD
  const targetDebounce =
    args.recentEventCountInWindow > threshold
      ? Math.max(args.baseDebounceMs, args.burstDebounceMs)
      : args.baseDebounceMs
  const elapsed = Math.max(0, args.nowMs - args.pendingSinceMs)
  const remainingMaxWait = Math.max(0, args.maxWaitMs - elapsed)
  return Math.min(targetDebounce, remainingMaxWait)
}

/**
 * Canonicalize a filesystem path for cross-platform equality comparison.
 *
 * - Converts backslashes to forward slashes.
 * - Resolves `.` and `..` segments cleanly while preserving POSIX root `/`,
 *   Windows drive prefixes (`C:/`), and Windows UNC prefixes (`//server/share`).
 * - Folds case on `win32` so drive letters (`c:\` vs `C:\`) and mixed-case
 *   segments never cause false mismatches between main and renderer.
 */
export function normalizeComparableFsPath(value: string, platform: string): string {
  const raw = value.replace(/\\/g, '/')
  if (!raw) return ''

  const isUnc = platform === 'win32' && raw.startsWith('//')
  const driveMatch = !isUnc ? raw.match(/^([A-Za-z]:)(?:\/(.*))?$/) : null
  const isPosixAbs = !isUnc && !driveMatch && raw.startsWith('/')

  let prefix = ''
  let body = raw
  if (isUnc) {
    prefix = '//'
    body = raw.slice(2)
  } else if (driveMatch) {
    prefix = `${driveMatch[1]}/`
    body = driveMatch[2] ?? ''
  } else if (isPosixAbs) {
    prefix = '/'
    body = raw.slice(1)
  }

  const stack: string[] = []
  for (const segment of body.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else if (!prefix) {
        stack.push('..')
      }
      continue
    }
    stack.push(segment)
  }

  let collapsed = `${prefix}${stack.join('/')}`
  if (collapsed.length > 1 && collapsed.endsWith('/') && !/^[A-Za-z]:\/$/.test(collapsed)) {
    collapsed = collapsed.replace(/\/+$/, '')
  }

  return platform === 'win32' ? collapsed.toLowerCase() : collapsed
}

/**
 * Join a workspace root and a project-relative path, then check whether a
 * `PROJECT_FILE_CHANGED` event's `fullPath` refers to that exact file across
 * macOS, Linux, and Windows.
 */
export function matchesWatchedProjectFile(args: {
  eventPath: string
  rootPath: string
  relativePath: string
  platform: string
}): boolean {
  const { eventPath, rootPath, relativePath, platform } = args
  if (!eventPath || !rootPath || !relativePath) return false
  const cleanRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const expected = cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel
  return (
    normalizeComparableFsPath(eventPath, platform) ===
    normalizeComparableFsPath(expected, platform)
  )
}

/**
 * Pure check for whether `candidatePath` is inside `rootPath` (strict descendant
 * or equal) using canonical cross-platform path normalization.
 */
export function isPathWithinRoot(args: {
  candidatePath: string
  rootPath: string
  platform: string
}): boolean {
  const rootNorm = normalizeComparableFsPath(args.rootPath, args.platform)
  const candNorm = normalizeComparableFsPath(args.candidatePath, args.platform)
  if (!rootNorm || !candNorm) return false
  if (candNorm === rootNorm) return true
  const prefix = rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`
  return candNorm.startsWith(prefix)
}

export interface MarkdownCacheCaptureCheckInput {
  fileContent: string
  renderedContent: string | null
  renderedHtmlLength: number
  renderPending: boolean
  workerInFlight: boolean
  workerQueued: boolean
  hasPendingRenderTimer: boolean
  hasPendingIdleApply: boolean
  previewRestorePhase: PreviewRestorePhaseLike
}

export type MarkdownCacheCaptureDecision =
  | { allow: true }
  | {
      allow: false
      reason: 'phase-not-idle' | 'empty-html' | 'render-in-flight' | 'content-mismatch'
    }

/**
 * Provenance guard for `captureMarkdownSessionCache`.
 *
 * Prevents poisoning `markdownSessionCacheStore` / `markdownSessionCacheRenderRef`
 * with mismatched `{ content: V2, renderedHtml: html(V1) }` entries when a
 * prior render settles or `scheduleProjectStateSave()` fires while a newer
 * external/editor write is still debouncing or rendering.
 */
export function canCaptureMarkdownSessionCache(
  input: MarkdownCacheCaptureCheckInput
): MarkdownCacheCaptureDecision {
  if (input.previewRestorePhase !== 'idle') {
    return { allow: false, reason: 'phase-not-idle' }
  }
  if (input.renderedHtmlLength <= 0) {
    return { allow: false, reason: 'empty-html' }
  }
  if (
    input.renderPending ||
    input.workerInFlight ||
    input.workerQueued ||
    input.hasPendingRenderTimer ||
    input.hasPendingIdleApply
  ) {
    return { allow: false, reason: 'render-in-flight' }
  }
  if (input.renderedContent === null || input.renderedContent !== input.fileContent) {
    return { allow: false, reason: 'content-mismatch' }
  }
  return { allow: true }
}

export interface MarkdownRenderScheduleCheckInput {
  force?: boolean
  fileContent: string
  renderSource: string
  renderedContent: string | null
  hasRenderedHtml: boolean
  workerInFlight: boolean
  workerQueued: boolean
  hasPendingIdleApply: boolean
}

/**
 * Decide whether `scheduleMarkdownRender` may safely short-circuit as a no-op.
 *
 * Never skips when:
 * - `force` is true (manual Refresh Preview button),
 * - worker/idle-apply work is still in flight, or
 * - the currently rendered preview provenance (`renderedContent`) does not
 *   match `fileContent`, or non-empty content has no rendered HTML.
 */
export function shouldSkipMarkdownRenderSchedule(
  input: MarkdownRenderScheduleCheckInput
): boolean {
  if (input.force) return false
  if (input.workerInFlight || input.workerQueued || input.hasPendingIdleApply) {
    return false
  }
  if (input.fileContent !== input.renderSource) return false
  if (input.renderedContent !== input.fileContent) return false
  if (input.fileContent.length > 0 && !input.hasRenderedHtml) return false
  return true
}

export interface MarkdownStaleReconcileInput {
  isRenderAllowed: boolean
  isPreviewOpen: boolean
  isMarkdownFile: boolean
  fileContent: string
  renderedContent: string | null
  renderedHtmlLength: number
  workerInFlight: boolean
  workerQueued: boolean
  hasPendingRenderTimer: boolean
  hasPendingIdleApply: boolean
}

export type MarkdownStaleReconcileDecision =
  | { shouldReconcile: false }
  | { shouldReconcile: true; reason: 'blank-html' | 'stale-content' }

/**
 * Generalizes the blank-preview watchdog so it also reconciles a non-empty
 * preview whose provenance (`renderedContent`) drifted behind `fileContent`
 * after all debounce/worker/apply work has gone quiet.
 */
export function evaluateStaleMarkdownPreviewReconcile(
  input: MarkdownStaleReconcileInput
): MarkdownStaleReconcileDecision {
  if (!input.isRenderAllowed || !input.isPreviewOpen || !input.isMarkdownFile) {
    return { shouldReconcile: false }
  }
  if (
    input.workerInFlight ||
    input.workerQueued ||
    input.hasPendingRenderTimer ||
    input.hasPendingIdleApply
  ) {
    return { shouldReconcile: false }
  }
  if (input.fileContent.length > 0 && input.renderedHtmlLength === 0) {
    return { shouldReconcile: true, reason: 'blank-html' }
  }
  if (input.renderedContent !== input.fileContent) {
    return { shouldReconcile: true, reason: 'stale-content' }
  }
  return { shouldReconcile: false }
}

export interface ExternalContentSyncDecisionInput {
  source: 'watcher' | 'manual-refresh'
  isDirty: boolean
  originalContent: string
  currentContent: string
  diskContent: string
}

export interface ExternalContentSyncDecision {
  shouldReplaceEditorContent: boolean
  shouldPromptDirtyRefresh: boolean
  shouldShowExternalConflictBanner: boolean
  diskDivergedFromBaseline: boolean
  shouldForcePreviewRender: boolean
}

export interface ExternalFileConflictBannerState {
  filePath: string
  diskContent: string
  dismissed: boolean
}

/**
 * Scheme W-A + Scheme R-C decision table for reconciling disk content into
 * the active editor buffer and preview:
 * - Clean buffer (`!isDirty`): auto-replace Editor + Preview + Outline when
 *   disk differs from in-memory content.
 * - Dirty buffer (`isDirty`): NEVER auto-overwrite unsaved user edits.
 *   - Background watcher (`source === 'watcher'`): if disk diverged from
 *     `originalContent` and differs from `currentContent`, defer overwrite and
 *     surface the persistent external-conflict banner (Scheme W-A).
 *   - Manual Refresh button (`source === 'manual-refresh'`): ALWAYS prompt the
 *     user via confirmation modal before touching the editor buffer, whether or
 *     not disk changed externally, and still force a fresh preview render
 *     (Scheme R-C).
 */
export function decideExternalContentSync(
  input: ExternalContentSyncDecisionInput
): ExternalContentSyncDecision {
  const contentChanged = input.diskContent !== input.currentContent
  const diskDivergedFromBaseline = input.diskContent !== input.originalContent

  if (!input.isDirty) {
    return {
      shouldReplaceEditorContent: contentChanged,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline,
      shouldForcePreviewRender: input.source === 'manual-refresh' || contentChanged
    }
  }

  const hasExternalConflict = diskDivergedFromBaseline && contentChanged
  if (input.source === 'manual-refresh') {
    return {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: true,
      shouldShowExternalConflictBanner: hasExternalConflict,
      diskDivergedFromBaseline,
      shouldForcePreviewRender: true
    }
  }

  return {
    shouldReplaceEditorContent: false,
    shouldPromptDirtyRefresh: false,
    shouldShowExternalConflictBanner: hasExternalConflict,
    diskDivergedFromBaseline,
    shouldForcePreviewRender: false
  }
}

/**
 * Pure state transition for the persistent Scheme W-A external-conflict banner:
 * - Clears the banner if disk no longer diverges from baseline (`!hasConflict`).
 * - Preserves user dismissal ("Keep local edits") for the same `(filePath, diskContent)`.
 * - Re-shows the banner whenever disk advances to a different diverging revision.
 */
export function reconcileExternalConflictBannerState(args: {
  previous: ExternalFileConflictBannerState | null
  filePath: string
  diskContent: string
  hasConflict: boolean
}): ExternalFileConflictBannerState | null {
  if (!args.hasConflict) {
    return null
  }
  if (
    args.previous &&
    args.previous.filePath === args.filePath &&
    args.previous.diskContent === args.diskContent &&
    args.previous.dismissed
  ) {
    return args.previous
  }
  return {
    filePath: args.filePath,
    diskContent: args.diskContent,
    dismissed: false
  }
}

/**
 * Guard for `syncPreviewScroll`: only mirror Monaco editor scroll into the
 * Markdown preview when the editor pane is actually visible. In Preview-only
 * mode (`isEditorVisible === false`) the editor container is `display: none`,
 * so syncing from it yanks the preview scroll position back to top on every
 * external content update.
 */
export function shouldSyncPreviewScrollFromEditor(args: {
  isPreviewVisible: boolean
  isEditorVisible: boolean
  isProgrammaticSyncSuppressed: boolean
  isRestoreSyncSuppressed: boolean
  previewRestorePhase: PreviewRestorePhaseLike
}): boolean {
  return (
    args.isPreviewVisible &&
    args.isEditorVisible &&
    !args.isProgrammaticSyncSuppressed &&
    !args.isRestoreSyncSuppressed &&
    args.previewRestorePhase === 'idle'
  )
}
