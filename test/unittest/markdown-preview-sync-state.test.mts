/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/markdown-preview-sync-state.test.mts
 *
 * Pure-logic unit tests for Markdown preview synchronization, provenance-guarded
 * session cache capture, forced refresh scheduling, stale preview reconciliation,
 * cross-platform watched-path matching, Racy-Git stat probing, and Strategy-B
 * external-write conflict semantics.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canCaptureMarkdownSessionCache,
  computeWatchReadScheduleDelay,
  decideExternalContentSync,
  evaluateFileStatProbe,
  evaluateStaleMarkdownPreviewReconcile,
  FILE_WATCH_BURST_DEBOUNCE_MS,
  FILE_WATCH_EVENT_DEBOUNCE_MS,
  FILE_WATCH_EVENT_MAX_WAIT_MS,
  isPathWithinRoot,
  matchesWatchedProjectFile,
  normalizeComparableFsPath,
  RACY_MTIME_WINDOW_MS,
  reconcileExternalConflictBannerState,
  shouldSkipMarkdownRenderSchedule,
  shouldSyncPreviewScrollFromEditor
} from '../../src/components/ProjectEditor/utils/markdownPreviewSync.ts'

test('MPS-U01: canCaptureMarkdownSessionCache blocks V2-content + V1-HTML poisoning', () => {
  // Exact Bug A1 repro: V1 finished rendering while fileContentRef already moved to V2.
  const poisoned = canCaptureMarkdownSessionCache({
    fileContent: '# Version 2\n',
    renderedContent: '# Version 1\n',
    renderedHtmlLength: 24,
    renderPending: false,
    workerInFlight: false,
    workerQueued: false,
    hasPendingRenderTimer: false,
    hasPendingIdleApply: false,
    previewRestorePhase: 'idle'
  })
  assert.deepEqual(poisoned, { allow: false, reason: 'content-mismatch' })

  // Unprovenanced render (null) must never be captured.
  assert.deepEqual(
    canCaptureMarkdownSessionCache({
      fileContent: '# Version 2\n',
      renderedContent: null,
      renderedHtmlLength: 24,
      renderPending: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false,
      previewRestorePhase: 'idle'
    }),
    { allow: false, reason: 'content-mismatch' }
  )

  // State-save firing during render debounce timer or worker/idle apply is rejected.
  for (const field of [
    'renderPending',
    'workerInFlight',
    'workerQueued',
    'hasPendingRenderTimer',
    'hasPendingIdleApply'
  ] as const) {
    const res = canCaptureMarkdownSessionCache({
      fileContent: '# Same\n',
      renderedContent: '# Same\n',
      renderedHtmlLength: 20,
      renderPending: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false,
      previewRestorePhase: 'idle',
      [field]: true
    })
    assert.deepEqual(res, { allow: false, reason: 'render-in-flight' }, `expected block when ${field}=true`)
  }

  // Non-idle restore phase and empty HTML are rejected.
  assert.deepEqual(
    canCaptureMarkdownSessionCache({
      fileContent: '# Same\n',
      renderedContent: '# Same\n',
      renderedHtmlLength: 20,
      renderPending: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false,
      previewRestorePhase: 'waiting-html'
    }),
    { allow: false, reason: 'phase-not-idle' }
  )
  assert.deepEqual(
    canCaptureMarkdownSessionCache({
      fileContent: '# Same\n',
      renderedContent: '# Same\n',
      renderedHtmlLength: 0,
      renderPending: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false,
      previewRestorePhase: 'idle'
    }),
    { allow: false, reason: 'empty-html' }
  )

  // Clean settled provenance match is allowed.
  assert.deepEqual(
    canCaptureMarkdownSessionCache({
      fileContent: '# Same\n',
      renderedContent: '# Same\n',
      renderedHtmlLength: 20,
      renderPending: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false,
      previewRestorePhase: 'idle'
    }),
    { allow: true }
  )
})

test('MPS-U02: shouldSkipMarkdownRenderSchedule never skips forced refresh or stale provenance', () => {
  // Bug B1 repro: manual Refresh with identical in-memory content MUST NOT skip.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: true,
      fileContent: '# Hello\n',
      renderSource: '# Hello\n',
      renderedContent: '# Hello\n',
      hasRenderedHtml: true,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    false
  )

  // Stale provenance: fileContent === renderSource (V2) but preview still shows V1.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '# V2\n',
      renderSource: '# V2\n',
      renderedContent: '# V1\n',
      hasRenderedHtml: true,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    false
  )

  // Blank HTML for non-empty content must not skip.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '# V2\n',
      renderSource: '# V2\n',
      renderedContent: '# V2\n',
      hasRenderedHtml: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    false
  )

  // Work in flight / queued / idle-apply pending must not skip.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '# V2\n',
      renderSource: '# V2\n',
      renderedContent: '# V2\n',
      hasRenderedHtml: true,
      workerInFlight: true,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    false
  )
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '# V2\n',
      renderSource: '# V2\n',
      renderedContent: '# V2\n',
      hasRenderedHtml: true,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: true
    }),
    false
  )

  // Truly up-to-date non-forced schedule safely skips.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '# V2\n',
      renderSource: '# V2\n',
      renderedContent: '# V2\n',
      hasRenderedHtml: true,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    true
  )

  // Empty file with empty rendered HTML and matching provenance skips cleanly.
  assert.equal(
    shouldSkipMarkdownRenderSchedule({
      force: false,
      fileContent: '',
      renderSource: '',
      renderedContent: '',
      hasRenderedHtml: false,
      workerInFlight: false,
      workerQueued: false,
      hasPendingIdleApply: false
    }),
    true
  )
})

test('MPS-U03: evaluateStaleMarkdownPreviewReconcile detects both blank and non-empty stale previews', () => {
  // Non-empty stale preview (the case the old blank-only watchdog missed).
  assert.deepEqual(
    evaluateStaleMarkdownPreviewReconcile({
      isRenderAllowed: true,
      isPreviewOpen: true,
      isMarkdownFile: true,
      fileContent: '# V2\n',
      renderedContent: '# V1\n',
      renderedHtmlLength: 24,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false
    }),
    { shouldReconcile: true, reason: 'stale-content' }
  )

  // Blank HTML for non-empty content.
  assert.deepEqual(
    evaluateStaleMarkdownPreviewReconcile({
      isRenderAllowed: true,
      isPreviewOpen: true,
      isMarkdownFile: true,
      fileContent: '# V2\n',
      renderedContent: '# V2\n',
      renderedHtmlLength: 0,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false
    }),
    { shouldReconcile: true, reason: 'blank-html' }
  )

  // Never duplicates work when a render timer or worker is already running.
  assert.deepEqual(
    evaluateStaleMarkdownPreviewReconcile({
      isRenderAllowed: true,
      isPreviewOpen: true,
      isMarkdownFile: true,
      fileContent: '# V2\n',
      renderedContent: '# V1\n',
      renderedHtmlLength: 24,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: true,
      hasPendingIdleApply: false
    }),
    { shouldReconcile: false }
  )

  // Settled and matching requires no reconciliation.
  assert.deepEqual(
    evaluateStaleMarkdownPreviewReconcile({
      isRenderAllowed: true,
      isPreviewOpen: true,
      isMarkdownFile: true,
      fileContent: '# V2\n',
      renderedContent: '# V2\n',
      renderedHtmlLength: 24,
      workerInFlight: false,
      workerQueued: false,
      hasPendingRenderTimer: false,
      hasPendingIdleApply: false
    }),
    { shouldReconcile: false }
  )
})

test('MPS-U04: cross-platform path normalization and watched-file matching (macOS/Linux/Win32)', () => {
  // Windows drive-letter casing + mixed separators + trailing slash.
  assert.equal(
    matchesWatchedProjectFile({
      eventPath: 'C:\\Users\\Dev\\Repo\\docs\\Guide.md',
      rootPath: 'c:/Users/Dev/Repo/',
      relativePath: 'docs/guide.md',
      platform: 'win32'
    }),
    true
  )

  // Windows UNC path preservation.
  assert.equal(
    normalizeComparableFsPath('\\\\Server\\Share\\proj\\docs\\a.md', 'win32'),
    '//server/share/proj/docs/a.md'
  )

  // POSIX case sensitivity preserved (different case must NOT match).
  assert.equal(
    matchesWatchedProjectFile({
      eventPath: '/Users/dev/repo/docs/Guide.md',
      rootPath: '/Users/dev/repo',
      relativePath: 'docs/guide.md',
      platform: 'darwin'
    }),
    false
  )
  assert.equal(
    matchesWatchedProjectFile({
      eventPath: '/Users/dev/repo/docs/guide.md',
      rootPath: '/Users/dev/repo/',
      relativePath: './docs/guide.md',
      platform: 'linux'
    }),
    true
  )

  // Root-containment check avoids sibling prefix false positives (/repo vs /repo-2).
  assert.equal(
    isPathWithinRoot({
      candidatePath: '/Users/dev/repo-2/README.md',
      rootPath: '/Users/dev/repo',
      platform: 'darwin'
    }),
    false
  )
  assert.equal(
    isPathWithinRoot({
      candidatePath: 'C:\\Work\\Repo\\sub\\doc.md',
      rootPath: 'c:/work/repo',
      platform: 'win32'
    }),
    true
  )
})

test('MPS-U05: evaluateFileStatProbe implements (mtimeNs, size, ino) + 2000ms Racy-Git window', () => {
  const baseMs = 1_700_000_000_000
  const baseStat = {
    mtimeNs: BigInt(baseMs) * 1_000_000n,
    size: 120n,
    ino: 42n
  }

  // No baseline -> read.
  assert.deepEqual(
    evaluateFileStatProbe({ previous: null, current: baseStat, nowMs: baseMs + 10_000 }),
    { shouldRead: true, reason: 'no-baseline' }
  )

  // Idle (> 2000ms after mtime) with identical tuple -> skip read.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat },
      nowMs: baseMs + RACY_MTIME_WINDOW_MS + 1
    }),
    { shouldRead: false, reason: 'fingerprint-unchanged' }
  )

  // Within 2000ms Racy-Git window even with identical tuple -> read to verify bytes.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat },
      nowMs: baseMs + 500
    }),
    { shouldRead: true, reason: 'racy-window' }
  )

  // Atomic temp+rename changes inode even when mtimeNs & size match -> read.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat, ino: 43n },
      nowMs: baseMs + 60_000
    }),
    { shouldRead: true, reason: 'fingerprint-changed' }
  )

  // Size or sub-ms mtimeNs change -> read.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat, size: 121n },
      nowMs: baseMs + 60_000
    }),
    { shouldRead: true, reason: 'fingerprint-changed' }
  )
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat, mtimeNs: baseStat.mtimeNs + 1n },
      nowMs: baseMs + 60_000
    }),
    { shouldRead: true, reason: 'fingerprint-changed' }
  )
})

test('MPS-U06: Scheme W-A & Scheme R-C external sync and manual refresh decision matrix', () => {
  // 1. Clean + unchanged (watcher) -> complete no-op.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'watcher',
      isDirty: false,
      originalContent: 'v1',
      currentContent: 'v1',
      diskContent: 'v1'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: false,
      shouldForcePreviewRender: false
    }
  )

  // 2. Clean + changed (watcher) -> auto-replace cleanly, no dialog, no banner.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'watcher',
      isDirty: false,
      originalContent: 'v1',
      currentContent: 'v1',
      diskContent: 'v2'
    }),
    {
      shouldReplaceEditorContent: true,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: true,
      shouldForcePreviewRender: true
    }
  )

  // 3. Dirty + disk unchanged (watcher) -> never overwrite, no conflict banner.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'watcher',
      isDirty: true,
      originalContent: 'v1',
      currentContent: 'local-edit',
      diskContent: 'v1'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: false,
      shouldForcePreviewRender: false
    }
  )

  // 4. Dirty + disk changed (watcher, Scheme W-A) -> NEVER overwrite; defer to persistent conflict banner.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'watcher',
      isDirty: true,
      originalContent: 'v1',
      currentContent: 'local-edit',
      diskContent: 'agent-write'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: true,
      diskDivergedFromBaseline: true,
      shouldForcePreviewRender: false
    }
  )

  // 4b. Dirty + disk independently matches current local edits (watcher) -> no conflict banner needed.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'watcher',
      isDirty: true,
      originalContent: 'v1',
      currentContent: 'same-text',
      diskContent: 'same-text'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: true,
      shouldForcePreviewRender: false
    }
  )

  // 5. Clean + unchanged (manual-refresh) -> no dialog, still forces preview render.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'manual-refresh',
      isDirty: false,
      originalContent: 'same',
      currentContent: 'same',
      diskContent: 'same'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: false,
      shouldForcePreviewRender: true
    }
  )

  // 6. Clean + changed (manual-refresh) -> no dialog, replaces cleanly + forces preview render.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'manual-refresh',
      isDirty: false,
      originalContent: 'v1',
      currentContent: 'v1',
      diskContent: 'v2'
    }),
    {
      shouldReplaceEditorContent: true,
      shouldPromptDirtyRefresh: false,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: true,
      shouldForcePreviewRender: true
    }
  )

  // 7. Dirty + disk unchanged (manual-refresh, Scheme R-C exact user bug repro) ->
  // NEVER auto-overwrite; ALWAYS prompt confirmation; no external conflict banner.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'manual-refresh',
      isDirty: true,
      originalContent: 'v1',
      currentContent: 'local-unsaved',
      diskContent: 'v1'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: true,
      shouldShowExternalConflictBanner: false,
      diskDivergedFromBaseline: false,
      shouldForcePreviewRender: true
    }
  )

  // 8. Dirty + disk changed (manual-refresh, Scheme R-C + W-A) ->
  // NEVER auto-overwrite; ALWAYS prompt confirmation; flag conflict banner if user keeps local.
  assert.deepEqual(
    decideExternalContentSync({
      source: 'manual-refresh',
      isDirty: true,
      originalContent: 'v1',
      currentContent: 'local-unsaved',
      diskContent: 'disk-latest'
    }),
    {
      shouldReplaceEditorContent: false,
      shouldPromptDirtyRefresh: true,
      shouldShowExternalConflictBanner: true,
      diskDivergedFromBaseline: true,
      shouldForcePreviewRender: true
    }
  )
})

test('MPS-U07: shouldSyncPreviewScrollFromEditor blocks Preview-only mode scroll jumps', () => {
  assert.equal(
    shouldSyncPreviewScrollFromEditor({
      isPreviewVisible: true,
      isEditorVisible: false,
      isProgrammaticSyncSuppressed: false,
      isRestoreSyncSuppressed: false,
      previewRestorePhase: 'idle'
    }),
    false
  )

  assert.equal(
    shouldSyncPreviewScrollFromEditor({
      isPreviewVisible: true,
      isEditorVisible: true,
      isProgrammaticSyncSuppressed: false,
      isRestoreSyncSuppressed: false,
      previewRestorePhase: 'idle'
    }),
    true
  )

  assert.equal(
    shouldSyncPreviewScrollFromEditor({
      isPreviewVisible: true,
      isEditorVisible: true,
      isProgrammaticSyncSuppressed: false,
      isRestoreSyncSuppressed: false,
      previewRestorePhase: 'waiting-html'
    }),
    false
  )
})

test('MPS-U08: evaluateFileStatProbe suppresses racy double-reads when Layer 1 is actively delivering events', () => {
  const baseMs = 1_700_000_000_000
  const baseStat = {
    mtimeNs: BigInt(baseMs) * 1_000_000n,
    size: 1024n,
    ino: 99n
  }

  // Layer 1 active + unchanged stat inside 2000ms window -> skip redundant read.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat },
      nowMs: baseMs + 500,
      layer1Active: true
    }),
    { shouldRead: false, reason: 'fingerprint-unchanged' }
  )

  // Layer 1 active + actual stat change -> STILL reads immediately.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat, size: 1025n },
      nowMs: baseMs + 500,
      layer1Active: true
    }),
    { shouldRead: true, reason: 'fingerprint-changed' }
  )

  // Layer 1 inactive (stat-only fallback or silent watcher) -> preserves Racy-Git read.
  assert.deepEqual(
    evaluateFileStatProbe({
      previous: baseStat,
      current: { ...baseStat },
      nowMs: baseMs + 500,
      layer1Active: false
    }),
    { shouldRead: true, reason: 'racy-window' }
  )
})

test('MPS-U09: computeWatchReadScheduleDelay widens under sustained bursts and enforces maxWait anti-starvation', () => {
  // Isolated single write uses base debounce (150ms).
  assert.equal(
    computeWatchReadScheduleDelay({
      nowMs: 1000,
      pendingSinceMs: 1000,
      recentEventCountInWindow: 1,
      baseDebounceMs: FILE_WATCH_EVENT_DEBOUNCE_MS,
      burstDebounceMs: FILE_WATCH_BURST_DEBOUNCE_MS,
      maxWaitMs: FILE_WATCH_EVENT_MAX_WAIT_MS
    }),
    150
  )

  // Sustained burst (> 3 events/sec) widens debounce to 300ms while remainingMaxWait allows it.
  assert.equal(
    computeWatchReadScheduleDelay({
      nowMs: 1100,
      pendingSinceMs: 1000,
      recentEventCountInWindow: 5,
      baseDebounceMs: FILE_WATCH_EVENT_DEBOUNCE_MS,
      burstDebounceMs: FILE_WATCH_BURST_DEBOUNCE_MS,
      maxWaitMs: FILE_WATCH_EVENT_MAX_WAIT_MS
    }),
    300
  )

  // Fast 60ms streaming approaches maxWait (450ms) -> capped to remaining 30ms (no starvation).
  assert.equal(
    computeWatchReadScheduleDelay({
      nowMs: 1420,
      pendingSinceMs: 1000,
      recentEventCountInWindow: 8,
      baseDebounceMs: FILE_WATCH_EVENT_DEBOUNCE_MS,
      burstDebounceMs: FILE_WATCH_BURST_DEBOUNCE_MS,
      maxWaitMs: FILE_WATCH_EVENT_MAX_WAIT_MS
    }),
    30
  )

  // Once elapsed >= maxWait -> 0ms (flush immediately).
  assert.equal(
    computeWatchReadScheduleDelay({
      nowMs: 1500,
      pendingSinceMs: 1000,
      recentEventCountInWindow: 10,
      baseDebounceMs: FILE_WATCH_EVENT_DEBOUNCE_MS,
      burstDebounceMs: FILE_WATCH_BURST_DEBOUNCE_MS,
      maxWaitMs: FILE_WATCH_EVENT_MAX_WAIT_MS
    }),
    0
  )
})

test('MPS-U10: reconcileExternalConflictBannerState tracks per-revision dismissal and re-shows on newer writes', () => {
  // Initial external conflict shows the banner.
  const shownV1 = reconcileExternalConflictBannerState({
    previous: null,
    filePath: 'docs/guide.md',
    diskContent: '# Disk V1\n',
    hasConflict: true
  })
  assert.deepEqual(shownV1, {
    filePath: 'docs/guide.md',
    diskContent: '# Disk V1\n',
    dismissed: false
  })

  // User clicks "Keep local edits" -> dismissed for V1; repeated V1 delivery stays dismissed.
  const dismissedV1 = { ...shownV1!, dismissed: true }
  const repeatedV1 = reconcileExternalConflictBannerState({
    previous: dismissedV1,
    filePath: 'docs/guide.md',
    diskContent: '# Disk V1\n',
    hasConflict: true
  })
  assert.deepEqual(repeatedV1, dismissedV1)

  // Newer external write V2 arrives -> banner reappears.
  const shownV2 = reconcileExternalConflictBannerState({
    previous: dismissedV1,
    filePath: 'docs/guide.md',
    diskContent: '# Disk V2\n',
    hasConflict: true
  })
  assert.deepEqual(shownV2, {
    filePath: 'docs/guide.md',
    diskContent: '# Disk V2\n',
    dismissed: false
  })

  // Disk reverts to baseline (no conflict) -> banner clears cleanly.
  assert.equal(
    reconcileExternalConflictBannerState({
      previous: shownV2,
      filePath: 'docs/guide.md',
      diskContent: '# Original\n',
      hasConflict: false
    }),
    null
  )

  // Different file path never inherits prior file's dismissal.
  assert.deepEqual(
    reconcileExternalConflictBannerState({
      previous: dismissedV1,
      filePath: 'docs/other.md',
      diskContent: '# Disk V1\n',
      hasConflict: true
    }),
    {
      filePath: 'docs/other.md',
      diskContent: '# Disk V1\n',
      dismissed: false
    }
  )
})
