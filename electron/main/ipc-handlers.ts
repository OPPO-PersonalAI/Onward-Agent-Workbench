/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { app, ipcMain, BrowserWindow, Menu, dialog, shell, clipboard } from 'electron'
import { terminalClipboardPayload } from '../../src/terminal/terminal-clipboard'
import { tMain } from './localization'
import { windowShortcutKey } from '../../src/utils/shortcut-key'
import { buildWindowShortcutLookup, type WindowShortcutLookupAction } from '../../src/utils/tab-shortcuts'
import { normalizeAccelerator } from './reserved-shortcuts'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { existsSync, lstatSync, readFileSync, writeFileSync, statSync } from 'fs'
import { ptyManager, scanPromptBracketedPasteMode, PtyOptions } from './pty-manager'
import { collectQuitActivitySummary } from './quit-activity-scan'
import { TerminalGitInfoBridge } from './terminal-git-info-bridge'
import { getPromptStorage, Prompt } from './prompt-storage'
import { getTerminalConfigStorage, TerminalWindowConfig } from './terminal-config-storage'
import { getCommandPresetStorage, CommandPreset } from './command-preset-storage'
import { getCodingAgentConfigStorage, CodingAgentConfigInput } from './coding-agent-config-storage'
import { getCodingAgentRuntimeInfo } from './coding-agent-runtime'
import { getAppStateStorage, AppState } from './app-state-storage'
import { isThreadpoolStalled, simulateThreadpoolStallForAutotest, getThreadpoolHealthSnapshot } from './threadpool-watchdog'
import { getVisibilityHealthSnapshot } from './visibility-watchdog'
import { readCurrentChangelog, getChangelogStartupState, markChangelogShown } from './changelog'
import { getTelemetryService } from './telemetry/telemetry-service'
import { getTelemetryConsent, setTelemetryConsent } from './telemetry/telemetry-consent'
import { applyTerminalUserEnvVars, sanitizeTerminalEnvWithReport } from './terminal-env'
import { TerminalDataBuffer } from './terminal-data-buffer'
import { planGlobalHiddenBudgetTrims } from '../shared/terminal-hidden-trim.ts'
import { classifyAutomatedTerminalProtocolReply } from '../shared/terminal-protocol-reply'
import { createScreenModeState, scanScreenMode, shouldBlockChangeWorkdirForTui, TerminalScreenModeState } from './terminal-screen-mode'
import { rootCauseDiagRuntime } from './root-cause-diag-runtime'
import {
  canUseAutotestOnlyDebugIpc,
  canUseGeneralDebugIpc,
  canUseGitDiffDebugStatsIpc,
  canUsePerfTraceControlIpc
} from '../shared/release-debug-gates.ts'
import {
  clearGitMetaCache,
  getTerminalCwd,
  getTerminalGitInfo,
  setRepoProbeTimeoutOverrideForAutotest,
  setTerminalCwdAuthorityResolver,
  setTerminalCwdDetectedHandler
} from './git-utils'
import type {
  GitFileContentRequestOptions,
  GitFileStatus,
  GitHistoryDiffOptions,
  GitHistoryFileContentOptions
} from './git-utils'
import { gitIpcWorkerClient } from './git-ipc-worker-client'
import { RepoPrewarmCoordinator } from './git-repo-prewarm'
import {
  readProjectFile,
  readProjectFileChunk,
  resolveInRoot,
  saveProjectFile,
  createProjectFile,
  createProjectFolder,
  renameProjectPath,
  deleteProjectPath,
  projectFilesExist,
} from './project-editor-utils'
import { projectFsWorkerClient } from './project-fs-worker-client'
import { outlineWorkerClient } from './outline-worker-client'
import { sqliteWorkerClient } from './sqlite-worker-client'
import { getSettingsStorage, SettingsState, ShortcutConfig } from './settings-storage'
import { registerThemeImportHandlers, cleanupThemeImportHandlers } from './theme-import-handlers'
import { registerThemeExportHandlers, cleanupThemeExportHandlers } from './theme-export-handlers'
import { getShortcutManager } from './shortcut-manager'
import { isSettingsPageCommit, mergeSettingsPage, selectSettingsPage, type SettingsPageCommitResult } from '../../src/utils/settings-page'
import { installSettingsExitGuard } from './settings-exit-guard'
import { promptInputShortcuts } from './prompt-input-shortcuts'
import { registerPromptInputHandlers, cleanupPromptInputHandlers } from './prompt-input-handlers'
import {
  clonePromptImageBatchOnDisk,
  gcUnreferencedPromptImageBatches,
  pastePromptClipboard,
  readPromptAttachmentTextPreview,
  removePromptImageFromBatchOnDisk,
  type PastePromptClipboardOptions
} from './prompt-image-storage'
import type { PromptImageAttachment } from '../../src/utils/prompt-images'
import { normalizePromptShortcut, promptTargetSlot } from '../../src/utils/prompt-input'
import { getAppInfo } from './app-info'
import { createDiagnosticBundle } from './diagnostic-bundle'
import { isUsableTerminalCwd } from './terminal-cwd-validation'
import { getFeedbackStorage } from './feedback-storage'
import { gitRuntimeManager } from './git-runtime-manager'
import { mainWorkScheduler } from './main-work-scheduler'
import { openExternalUrlWithConfirm } from './external-link-guard'
import { RipgrepSearchManager } from './ripgrep-search'
import { browserViewManager } from './browser-view-manager'
import { htmlPreviewProtocolManager } from './html-preview-protocol'
import { FileWatchManager } from './file-watch-manager'
import { ImageWatchManager } from './image-watch-manager'
import { ProjectRootWatcherHub } from './project-root-watcher-hub'
import { ProjectTreeWatchManager } from './project-tree-watch-manager'
import { watcherService } from './watcher-service-client'
import { gitDiffCacheInvalidator, normaliseGitDiffInvalidationTargets } from './git-diff-cache-invalidator'
import { discoverGitRepoFs } from './git-repo-discover-fs'
import { toFileUrl } from './file-url-utils'
import {
  fetchFileContentWithCache,
  gitDiffPrecomputeScheduler,
  inspectContentCacheStats,
  invalidateContentCacheForProject,
  evictContentCacheEntriesForFiles,
  installContentCacheInvalidatorOnce
} from './git-diff-content-cache-wiring'
import { gitStateMirrorRouter } from './git-state-mirror-router'
import { resolveTerminalGitInfoFromMirrorSnapshot } from './git-bypass-fastpath'
import { shellIntegrationLiveness } from './shell-integration-liveness'
import { executeVerifiedChangeWorkDir } from './terminal-change-workdir'
import { gitAutofetchManager, resolveFetchFailureKind } from './git-autofetch-manager'
import type { FetchFailureReason } from './git-fetch-failure-classify'
import { getUpdateService } from './update-service'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'
import { IPC } from '../shared/ipc-channels'
import { broadcastGpuProcessGone } from './gpu-crash-recovery'
import { findGpuProcessMetric } from './gpu-process-metrics'
import { performanceTrace, TraceContext } from './performance-trace'
import { traceStore } from './trace-store'

let gitWatchManager: TerminalGitInfoBridge | null = null
let ripgrepSearchManager: RipgrepSearchManager | null = null
let projectRootWatcherHub: ProjectRootWatcherHub | null = null
let fileWatchManager: FileWatchManager | null = null
let imageWatchManager: ImageWatchManager | null = null
let projectTreeWatchManager: ProjectTreeWatchManager | null = null
let feedbackDebugLastOpenedUrl: string | null = null
// Autotest-only (ONWARD_AUTOTEST=1): last paths recorded by the shell
// open-path / show-item-in-folder stubs, read back via DEBUG_SHELL_* IPC.
let shellDebugLastOpenedPath: string | null = null
let shellDebugLastExternalUrl: string | null = null
let shellDebugLastRevealedPath: string | null = null
let terminalIpcDiagTimer: ReturnType<typeof setInterval> | null = null
let windowShortcutSnapshot: ShortcutConfig | null = null
let windowShortcutLookup: Map<string, WindowShortcutLookupAction> = new Map()
const terminalOwners = new Map<string, number>()

type TerminalInputSequencePayload = {
  kind: 'raw' | 'paste'
  content: string
  traceContext?: TraceContext
}

type DebugApiTerminalWriteResult = {
  ok: boolean
  status: number
  body?: string
  error?: string
}

/**
 * Invalidate after a mutation this process itself performed. When the caller
 * can enumerate the affected repo-relative paths (single-file stage / unstage /
 * discard / save), pass them via `files` — the content cache then evicts ONLY
 * those entries and the renderer keeps every other file warm, instead of the
 * historical whole-bucket wipe that made a one-file revert refresh the world
 * (2026-07-16 revert-scope fix). Callers that cannot enumerate the mutation's
 * scope omit `files` and keep the conservative whole-bucket semantics.
 */
function invalidateGitDiffAfterKnownMutation(project: string | undefined | null, files?: string[]): void {
  if (!project) return
  const scopedFiles = files?.filter((f) => typeof f === 'string' && f.length > 0)
  if (scopedFiles?.length) {
    gitDiffCacheInvalidator.invalidate(project, 'manual', { files: scopedFiles })
    evictContentCacheEntriesForFiles(project, scopedFiles, 'invalidated-mutation')
    return
  }
  gitDiffCacheInvalidator.invalidate(project, 'manual')
  invalidateContentCacheForProject(project, 'invalidated-mutation')
}

async function invalidateGitDiffAfterGitMutation(
  cwd: string,
  repoRoot?: string,
  files?: string[]
): Promise<void> {
  const primary = repoRoot || cwd
  const candidateTargets: Array<string | null | undefined> = [primary]
  try {
    const discovered = await discoverGitRepoFs(primary)
    if (discovered.ok && discovered.isRepo) {
      candidateTargets.push(discovered.repoRoot)
    }
  } catch {
    // Best-effort canonical repoRoot resolution; still invalidate `primary`.
  }
  for (const target of normaliseGitDiffInvalidationTargets(candidateTargets)) {
    invalidateGitDiffAfterKnownMutation(target, files)
  }
}

async function invalidateGitDiffAfterProjectFileSave(root: string, fullPath: string | null): Promise<void> {
  const projects = new Map<string, string | undefined>()
  const addProject = (projectRoot: string, fileAbsPath: string | null): void => {
    const normalizedProject = resolve(projectRoot)
    if (projects.has(normalizedProject)) return
    let relFile: string | undefined
    if (fileAbsPath) {
      const rel = relative(normalizedProject, fileAbsPath)
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        relFile = rel.split(sep).join('/')
      }
    }
    projects.set(normalizedProject, relFile)
  }

  addProject(root, fullPath)

  if (fullPath) {
    try {
      // Discover directly on `fullPath` (not `dirname(fullPath)`) so file-level
      // and directory `<linkfile>`s resolve to their owning `<project>` repo.
      const discovered = await discoverGitRepoFs(fullPath)
      if (discovered.ok && discovered.isRepo) {
        const targetFilePath = discovered.smbLinkfileRemap?.remappedPath ?? fullPath
        addProject(discovered.repoRoot, targetFilePath)
      } else if (!discovered.ok) {
        const repoRoot = await gitIpcWorkerClient.resolveRepoRoot(dirname(fullPath))
        if (repoRoot) addProject(repoRoot, fullPath)
      }
    } catch {
      // Non-git project saves still invalidate the editor root bucket.
    }
  }

  for (const [project, relFile] of projects) {
    // A single editor save touches exactly one file — scope the invalidation
    // to it when the path sits under this project bucket (repo-relative,
    // git-style forward slashes). Anything else keeps the whole-bucket wipe.
    invalidateGitDiffAfterKnownMutation(project, relFile ? [relFile] : undefined)
  }
}

const terminalBracketedPasteCarry = new Map<string, string>()
const BRACKETED_PASTE_START = '\x1b[200~'
const BRACKETED_PASTE_END = '\x1b[201~'

function prepareTextForPaste(text: string): string {
  return text.replace(/\r?\n/g, '\r')
}

function wrapBracketedPaste(text: string, enabled: boolean): string {
  return enabled ? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}` : text
}

function updateBracketedPasteMode(id: string, current: boolean, data: string): boolean {
  const next = scanPromptBracketedPasteMode(current, terminalBracketedPasteCarry.get(id) ?? '', data)
  terminalBracketedPasteCarry.set(id, next.carry)
  if (next.enabled !== current) performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'paste-capability-changed', enabled: next.enabled }, { terminalId: id })
  return next.enabled
}

// Active data buffers keyed by terminal ID
const terminalDataBuffers = new Map<string, TerminalDataBuffer>()
const terminalHiddenTrimLastTraceAt = new Map<string, number>()
const GLOBAL_HIDDEN_BUFFER_MAX_BYTES = 16 * 1024 * 1024
const HIDDEN_TRIM_TRACE_THROTTLE_MS = 500
let focusedTerminalDataBufferId: string | null = null

function enforceGlobalHiddenBufferBudget(): void {
  let totalHiddenBytes = 0
  let hiddenCount = 0
  for (const buf of terminalDataBuffers.values()) {
    if (!buf.isVisible()) {
      totalHiddenBytes += buf.getBufferedBytes()
      hiddenCount += 1
    }
  }
  if (totalHiddenBytes <= GLOBAL_HIDDEN_BUFFER_MAX_BYTES || hiddenCount === 0) {
    return
  }

  // Pass 1: attempt lossless full-clear compaction on hidden alt-screen buffers first.
  for (const buf of terminalDataBuffers.values()) {
    if (!buf.isVisible() && buf.isAltScreen() && buf.getBufferedBytes() > 0) {
      totalHiddenBytes -= buf.compactHiddenAltScreen()
      if (totalHiddenBytes <= GLOBAL_HIDDEN_BUFFER_MAX_BYTES) {
        return
      }
    }
  }

  // Pass 2: trim largest / oldest hidden buffers to enforce the aggregate 16 MB ceiling.
  const entries: Array<{ id: string; bytes: number; altScreen: boolean; lastActivityAt: number }> = []
  for (const [tid, buf] of terminalDataBuffers) {
    if (!buf.isVisible()) {
      const bytes = buf.getBufferedBytes()
      if (bytes > 0) {
        entries.push({
          id: tid,
          bytes,
          altScreen: buf.isAltScreen(),
          lastActivityAt: buf.getLastHiddenActivityAt()
        })
      }
    }
  }

  const trims = planGlobalHiddenBudgetTrims(
    entries,
    GLOBAL_HIDDEN_BUFFER_MAX_BYTES,
    TerminalDataBuffer.HIDDEN_MAX_BYTES
  )
  for (const plan of trims) {
    const buf = terminalDataBuffers.get(plan.id)
    if (buf && !buf.isVisible()) {
      buf.trimHiddenToBudget(plan.targetBytes, 'global-cap')
    }
  }
}

function notifyTerminalInteractiveInput(id: string): void {
  const buf = terminalDataBuffers.get(id)
  if (buf) buf.notifyInteractiveInput()
}

function maybeNotifyInteractiveInputForPayload(
  id: string,
  channel: 'terminal:write' | 'terminal:send-input-sequence',
  data: string
): void {
  if (!data) return
  const replyKind = classifyAutomatedTerminalProtocolReply(data)
  if (replyKind !== null) {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_PROTOCOL_REPLY_SKIPPED, {
      terminalId: id,
      channel,
      kind: replyKind
    })
    return
  }
  notifyTerminalInteractiveInput(id)
}

function setFocusedTerminalDataBuffer(nextTerminalId: string | null): void {
  if (focusedTerminalDataBufferId === nextTerminalId) return
  const previousTerminalId = focusedTerminalDataBufferId
  focusedTerminalDataBufferId = nextTerminalId
  if (previousTerminalId) {
    terminalDataBuffers.get(previousTerminalId)?.setFocused(false)
  }
  if (nextTerminalId) {
    terminalDataBuffers.get(nextTerminalId)?.setFocused(true)
  }
  performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_BUFFER_FOCUS_CHANGED, {
    terminalId: nextTerminalId,
    previousTerminalId,
    focusedCadenceMs: TerminalDataBuffer.FOCUSED_FLUSH_INTERVAL_MS,
    unfocusedCadenceMs: TerminalDataBuffer.UNFOCUSED_VISIBLE_FLUSH_INTERVAL_MS
  })
}

// Tracks the desired fast-path state per terminal so that a
// `terminal:set-buffer-fast-path` message arriving before the buffer is
// created (race between renderer setVisibility and terminal:create) is
// not lost.  When a new buffer is created it reads from this map.
const terminalFastPathState = new Map<string, boolean>()
const terminalOutputVisibilityState = new Map<string, boolean>()
const terminalBracketedPasteState = new Map<string, boolean>()
// Screen-buffer-mode tracker per terminal (alt-screen / ED3 / RIS) — the
// scrollback-visibility breadcrumb missing from BUG-0001's bundle. Scanned
// at the same per-chunk site as the bracketed-paste tracker above.
const terminalScreenModeStates = new Map<string, TerminalScreenModeState>()

// ONWARD_LIVENESS_WINDOW_MS: debug/test override for the shell-integration
// liveness window (default 15 s). Read once at startup, clamped to a sane
// range; primarily lets autotests exercise the silent → hint → recovered
// chain deterministically without a 15 s wall-clock wait. See
// docs/debug-env-variables.md.
const livenessWindowOverrideMs: number | null = (() => {
  const raw = Number(process.env.ONWARD_LIVENESS_WINDOW_MS || '')
  if (!Number.isFinite(raw) || raw < 250 || raw > 600_000) return null
  console.log(`[ShellIntegrationLiveness] window override active: ${raw}ms (ONWARD_LIVENESS_WINDOW_MS)`)
  return raw
})()

// Buffer request waiting queue
interface TerminalBufferResult {
  success: boolean
  terminalId: string
  content?: string
  totalLines?: number
  returnedLines?: number
  returnedChars?: number
  truncated?: boolean
  capturedAt?: number
  bufferType?: 'normal' | 'alternate'
  error?: string
}

const bufferRequestCallbacks = new Map<string, {
  resolve: (result: TerminalBufferResult) => void
  timer: ReturnType<typeof setTimeout>
}>()

let bufferRequestCounter = 0

// Prompt Bridge request waiting queue
const promptBridgeCallbacks = new Map<string, {
  resolve: (result: PromptBridgeSendResult) => void
  timer: ReturnType<typeof setTimeout>
  startUs: number
  flowId: string
  terminalId: string
  action: PromptBridgeAction
}>()

let promptBridgeCounter = 0

interface RegisterIpcHandlersOptions {
  isQuitting?: () => boolean
  onSettingsChanged?: (settings: SettingsState) => void
  onRestartToApplyUpdate?: () => Promise<{ success: boolean; error?: string }>
  onGracefulQuitForDebug?: () => Promise<{ success: boolean; error?: string }>
  onRelaunchForRecovery?: () => Promise<{ success: boolean; error?: string }>
  getPreviousSessionNotice?: () => {
    kind: 'abnormal' | 'corrupt' | 'terminated-jobs'
    terminatedActiveJobs: number
    lastSeenAt: string | null
  } | null
  getApiPort?: () => number
}

/**
 * Get terminal buffer contents from the renderer process.
 * Requests xterm.js buffer data through IPC.
 */
export function getTerminalBuffer(
  mainWindow: BrowserWindow,
  terminalId: string,
  options?: { mode?: string; lastLines?: number; lastChars?: number; trimTrailingEmpty?: boolean; buffer?: string }
): Promise<TerminalBufferResult> {
  return new Promise((resolve) => {
    if (mainWindow.isDestroyed()) {
      resolve({ success: false, terminalId, error: 'Window was destroyed' })
      return
    }

    const requestId = `buf-${++bufferRequestCounter}-${Date.now()}`

    const timer = setTimeout(() => {
      bufferRequestCallbacks.delete(requestId)
      resolve({ success: false, terminalId, error: 'Request timed out (5 seconds)' })
    }, 5000)

    bufferRequestCallbacks.set(requestId, { resolve, timer })

    mainWindow.webContents.send(IPC.TERMINAL_REQUEST_BUFFER, requestId, terminalId, options)
  })
}

export type PromptBridgeAction = 'send' | 'execute' | 'send-and-execute'

export interface PromptBridgeSendResult {
  success: boolean
  successIds: string[]
  sentOnlyIds: string[]
  failedIds: string[]
  issues?: Array<{
    terminalId: string
    status: 'sent-only' | 'failed'
    reason: 'unsafe-multiline-send' | 'unsafe-multiline-execute' | 'send-failed' | 'execute-failed'
    message: string
    error?: string
  }>
  error?: string
}

/**
 * Send commands to the rendering process via Prompt Bridge
 * The rendering process calls the existing Prompt sending logic (including split-write and history records)
 */
export function sendPromptViaBridge(
  mainWindow: BrowserWindow,
  terminalId: string,
  content: string,
  action: PromptBridgeAction,
  traceContext?: TraceContext
): Promise<PromptBridgeSendResult> {
  return new Promise((resolve) => {
    if (mainWindow.isDestroyed()) {
      resolve({ success: false, successIds: [], sentOnlyIds: [], failedIds: [terminalId], error: 'Window was destroyed' })
      return
    }

    const requestId = `prompt-bridge-${++promptBridgeCounter}-${Date.now()}`
    const flowId = traceContext?.traceFlowId || performanceTrace.createFlowId('prompt-bridge')
    const startUs = performanceTrace.nowUs()
    performanceTrace.recordFlowStep('prompt.bridge.send', flowId, {
      requestId,
      terminalId,
      action,
      ...performanceTrace.summarizeText('payload', content)
    }, 'prompt')

    // 10 second timeout to cover prompt delivery plus any renderer-side coordination.
    const timer = setTimeout(() => {
      promptBridgeCallbacks.delete(requestId)
      performanceTrace.recordComplete('prompt.bridge', startUs, {
        requestId,
        terminalId,
        action,
        result: 'timeout'
      }, 'prompt')
      performanceTrace.recordFlowEnd('prompt.bridge.timeout', flowId, { requestId, terminalId, action }, 'prompt')
      resolve({ success: false, successIds: [], sentOnlyIds: [], failedIds: [terminalId], error: 'Request timed out (10 seconds)' })
    }, 10000)

    promptBridgeCallbacks.set(requestId, { resolve, timer, startUs, flowId, terminalId, action })

    mainWindow.webContents.send(IPC.PROMPT_BRIDGE_SEND, {
      requestId,
      terminalId,
      content,
      action,
      traceFlowId: flowId
    })
  })
}

export function registerIpcHandlers(mainWindow: BrowserWindow, options: RegisterIpcHandlersOptions = {}): void {
  ipcHandlersCleanupPromise = null
  backgroundWorkAborted = false
  const isQuitting = options.isQuitting ?? (() => false)
  registerThemeImportHandlers()
  registerThemeExportHandlers()
  const shouldLog = process.env.ONWARD_DEBUG === '1' || process.env.ELECTRON_ENABLE_LOGGING === '1'
  const log = (...args: unknown[]) => {
    if (shouldLog) {
      console.log(...args)
    }
  }

  performanceTrace.startGitRuntimeMonitor(() => gitRuntimeManager.getMetrics())

  // --- Diagnostic counters (ONWARD_DEBUG=1 / ELECTRON_ENABLE_LOGGING=1) ---
  // `ipcDataCounters` is only populated when `shouldLog` is true; keep the 1 s
  // interval off in normal production runs so it never wakes up on an empty Map.
  const ipcDataCounters = new Map<string, { messages: number; bytes: number }>()
  if (shouldLog) {
    terminalIpcDiagTimer = setInterval(() => {
      for (const [tid, c] of ipcDataCounters) {
        if (c.messages > 0) {
          if (shouldLog) {
            console.log(`[PerfDiag] terminal:data tid=${tid} ipc/s=${c.messages} bytes/s=${c.bytes}`)
          }
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_IPC_SUMMARY, {
            terminalId: tid,
            messagesPerSecond: c.messages,
            bytesPerSecond: c.bytes
          })
          c.messages = 0
          c.bytes = 0
        }
      }
    }, 1000)
  }

  // GitStateMirror router — pub/sub bridge to the mirror Worker Thread.
  // Must initialise BEFORE TerminalGitInfoBridge because the bridge
  // registers main-process listeners on the router at construction time.
  gitStateMirrorRouter.init(mainWindow)
  setTerminalCwdAuthorityResolver((terminalId) => gitStateMirrorRouter.getTerminalCwd(terminalId))
  // 'main-probe' = attach-time / lsof-derived pushes — NOT shell-derived
  // proof; the liveness tracker must ignore these (2026-07 bundle fix).
  setTerminalCwdDetectedHandler((terminalId, cwd) => gitStateMirrorRouter.pushTerminalCwd(terminalId, cwd, 'main-probe'))
  // Main-side OSC parse hook (cmd PROMPT 9;9 + PS inline 633/7 seen on the
  // raw PTY stream): shell-derived proof for the liveness tracker, plus a
  // router push when the value actually moved (the renderer's own OSC parse
  // pushes the same value moments later — dedupe here keeps cwd-switched
  // noise at the pre-fix level).
  ptyManager.setOscCwdDetectedHandler((terminalId, cwd) => {
    shellIntegrationLiveness.markShellProof(terminalId)
    if (gitStateMirrorRouter.getTerminalCwd(terminalId) !== cwd) {
      gitStateMirrorRouter.pushTerminalCwd(terminalId, cwd, 'osc-main')
    }
  })
  // Renderer OSC pushes are equally valid liveness proof (xterm's stateful
  // parser also catches sequences the chunk-level main regex missed).
  gitStateMirrorRouter.onCwdChange((terminalId, _prev, _next, source) => {
    if (source === 'osc-renderer') shellIntegrationLiveness.markShellProof(terminalId)
  })
  // Liveness verdicts → trace breadcrumb + renderer hint (per-terminal).
  // The hint is the user's bridge to the verified manual switch when
  // integration is blocked. Trace emission lives HERE (not in the tracker)
  // so the tracker stays a pure leaf the unit test can load.
  shellIntegrationLiveness.setCallbacks({
    onSilent: (terminalId, shellKind, waitedMs) => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_SHELL_INTEGRATION_SILENT, {
        terminalId,
        shellKind,
        waitedMs
      })
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.TERMINAL_INTEGRATION_SILENT, terminalId, shellKind)
      }
    },
    onRecovered: (terminalId, sinceSpawnMs) => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_SHELL_INTEGRATION_RECOVERED, {
        terminalId,
        sinceSpawnMs
      })
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.TERMINAL_INTEGRATION_RECOVERED, terminalId)
      }
    }
  })

  // Bridge replaces the polling GitWatchManager. It subscribes each
  // terminal to the Authority Worker for its current cwd and emits
  // GIT_TERMINAL_INFO purely on event triggers (mirror-update / cwd-
  // change). No periodic polling anywhere.
  // Repo prewarm coordinator (prewarm-on-cwd-switch, decisions ⑥/⑦). Front-runs
  // the Git Diff list + per-file content (and, P4, the History caches) the
  // moment the bridge resolves a NEW cwd, so opening Diff / History only reads
  // warm caches. Injected into the bridge so the trigger fires on attach only;
  // dedup (lastPrewarmedCwds) + the low-priority lanes live in the coordinator.
  //
  // attachDelayMs: how long the prewarm waits after a cwd attach before warming,
  //   so a foreground open in that window wins the worker (yield-to-foreground).
  const REPO_PREWARM_ATTACH_DELAY_MS = 2500
  // Grace window after a cwd is abandoned (no live terminal) before its wasted
  // background precompute burst is cancelled. A quick A→B→A return within this
  // window aborts the cancel, so rapid switching does not discard half-warmed
  // work; past it, the abandoned burst stops competing for EDR git spawns.
  const REPO_PREWARM_DETACH_GRACE_MS = 2500
  // G1 re-warm cadence: after the LAST invalidation for a live cwd, wait for
  // this quiet window before re-warming (each new invalidation restarts it);
  // continuous agent churn is bounded by the max-wait ceiling so the warm
  // state cannot be starved indefinitely.
  const REPO_PREWARM_REWARM_QUIET_MS = 8000
  const REPO_PREWARM_REWARM_MAX_WAIT_MS = 30000
  const repoPrewarmCoordinator = new RepoPrewarmCoordinator({
    // Yield-to-foreground delay: the moment a terminal attaches, an imminent
    // foreground Diff/History open must win the (EDR-taxed) worker and populate
    // the request cache FIRST. Without this, the open coalesces onto the
    // low-priority background warm and inherits its slow timing. The prewarm
    // fires this long after attach, by which point the foreground open has
    // cached its result and the prewarm is a cheap cache-hit / no-op.
    attachDelayMs: REPO_PREWARM_ATTACH_DELAY_MS,
    detachGraceMs: REPO_PREWARM_DETACH_GRACE_MS,
    rewarmQuietWindowMs: REPO_PREWARM_REWARM_QUIET_MS,
    rewarmMaxWaitMs: REPO_PREWARM_REWARM_MAX_WAIT_MS,
    // Opaque pass-through of the mirror's fresh parent status (G2 C-i): the
    // warm skips its own `git status` spawn when this is young enough (the
    // worker age-gates at 15 s). Foreground opens never see this payload.
    warmDiffList: (cwd, statusPayload) => gitIpcWorkerClient.warmDiffCache(
      cwd,
      statusPayload as { files: GitFileStatus[]; capturedAt: number } | undefined
    ),
    getWarmStatusPayload: (cwd) => {
      const state = gitStateMirrorRouter.getLatest(cwd)
      if (
        !state ||
        !state.repoRoot ||
        state.statusLoading ||
        state.status === null ||
        !Array.isArray(state.files)
      ) {
        return null
      }
      return { files: state.files, capturedAt: state.capturedAt }
    },
    hasLiveSubscriber: (cwd) => gitWatchManager?.hasSubscribedCwd(cwd) ?? false,
    kickContentPrecompute: (project) => gitDiffPrecomputeScheduler.onProjectInvalidated(project),
    // Abandoned-cwd cancel (burst lane only): cancelProject bumps the burst
    // generation so any in-flight precompute for the left cwd aborts; the
    // diff-list warm is untouched. Frees the EDR git-spawn budget for the cwd
    // the user landed on (the "boost latest" lever on a spawn-bound host).
    cancelContentPrecompute: (project) => { gitDiffPrecomputeScheduler.cancelProject(project) },
    // History prewarm (decision ⑦ + git-op aggregation A2): warm the L8 list
    // first page (one `git log`), then the L9 commit-diff set for that whole
    // page in a SINGLE `git log --raw --numstat` spawn (replacing the old N×2
    // per-commit `git diff` spawns — the dominant History-prewarm EDR tax). Both
    // run in the low `::history-precompute` lane; the batch keys each commit
    // exactly as the renderer's single-commit click does, so a click is an L9 HIT.
    prewarmHistory: async (cwd, repoRoot, branchOid, refsDigest) => {
      const startedMs = Date.now()
      // MUST pass the SAME refsDigest the on-demand handler injects (both read the
      // same getLatest snapshot) or the prewarmed key (…::norefs) is one the
      // renderer never requests → every open misses. background=true → low lane.
      const list = await gitIpcWorkerClient.getHistory(cwd, 50, 0, branchOid, refsDigest, true)
      if (!list?.success) return
      const batch = await gitIpcWorkerClient.prewarmHistoryDiffs(cwd, branchOid, 50).catch(() => ({ warmed: 0 }))
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_PREWARM_HISTORY_DONE, {
        cwd, repoRoot, branchOid, commitsWarmed: batch.warmed, durationMs: Date.now() - startedMs
      })
    },
    trace: (event, payload) => performanceTrace.record(event, payload)
  })

  // ONWARD_DISABLE_REPO_PREWARM=1 turns off the prewarm-on-cwd-switch coordinator
  // entirely (the bridge gets no prewarm hooks), reverting to the pre-prewarm
  // behaviour (Diff/History warmed lazily on open + the renderer-fallback warm).
  // For A/B isolation when diagnosing whether the prewarm competes with a
  // foreground open on EDR-throttled hosts. Read once at handler setup.
  const repoPrewarmDisabled = process.env.ONWARD_DISABLE_REPO_PREWARM === '1'
  if (repoPrewarmDisabled) {
    console.log('[git-repo-prewarm] disabled (ONWARD_DISABLE_REPO_PREWARM=1)')
  }
  gitWatchManager = new TerminalGitInfoBridge((terminalId, info) => {
    if (mainWindow.isDestroyed()) return
    mainWindow.webContents.send(IPC.GIT_TERMINAL_INFO, terminalId, info)
  }, repoPrewarmDisabled ? undefined : {
    // Attach (new cwd) → warm Diff (once/cwd) + History (once/cwd::branchOid).
    onCwdAttached: (req) => { void repoPrewarmCoordinator.prewarm(req) },
    // Mirror update → History re-warm only when branchOid moved (dedup no-op otherwise).
    onMirrorUpdated: (req) => { void repoPrewarmCoordinator.prewarmHistory(req) },
    // cwd left (no other live terminal) → grace-windowed cancel of its abandoned
    // background precompute so rapid switching stops burning EDR git spawns.
    onCwdDetached: (cwd) => { repoPrewarmCoordinator.onCwdDetached(cwd) }
  })
  projectRootWatcherHub = new ProjectRootWatcherHub(watcherService)
  fileWatchManager = new FileWatchManager(mainWindow, {
    watcherHub: projectRootWatcherHub,
    trace: (payload) => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_FILE_WATCH_EVENT, { ...payload })
    }
  })
  imageWatchManager = new ImageWatchManager(mainWindow)
  projectTreeWatchManager = new ProjectTreeWatchManager(mainWindow, projectRootWatcherHub)

  // When the GitStateMirror authority reports a repo mutation we need to:
  //   (1) drop the cached diff inside the git-ipc-worker (where getGitDiff
  //       and gitDiffRequestCache actually live in the normal IPC path), and
  //   (2) tell the renderer so an open GitDiffViewer can re-fetch.
  // Order matters: invalidate the worker cache BEFORE the renderer learns
  // about the change, so any reactive refetch the renderer kicks off lands
  // on a worker whose cache is already empty.
  gitDiffCacheInvalidator.addListener((cwd, reason, detail) => {
    gitIpcWorkerClient.invalidateDiffCache(cwd, reason, { refsChanged: detail?.refsChanged })
    // G1 (Option A): a content-churn invalidation for a live-subscribed cwd
    // schedules a quiet-window re-warm so the next open reads warm caches
    // again. The coordinator ignores non-churn reasons and abandoned cwds.
    // `skipPrewarm` (e.g. remote SMB `.git/HEAD` split-brain quiet backoff)
    // wipes stale caches & recycles daemons without spawning new git probes
    // inside the 13 s SMB cache-expiry window.
    if (!repoPrewarmDisabled && !detail?.skipPrewarm) {
      repoPrewarmCoordinator.onCwdInvalidated(cwd, reason)
    }
    if (mainWindow.isDestroyed() || detail?.skipPrewarm) return
    // `detail.files` rides along so the renderer can keep every unaffected
    // file's warm state on a file-scoped known mutation (revert-scope fix).
    mainWindow.webContents.send(IPC.GIT_DIFF_CACHE_INVALIDATED, cwd, reason, detail)
  })

  // Q1: a git-ipc worker respawn starts with empty in-memory caches while
  // the prewarm dedup still says "warmed". Reset the dedup and re-warm every
  // cwd a live terminal subscribes so the session recovers instead of going
  // permanently cold (the 2026-07-04 bundle's suspected meta-cache miss).
  if (!repoPrewarmDisabled) {
    gitIpcWorkerClient.onWorkerRespawn(() => {
      repoPrewarmCoordinator.resetDiffDedup('worker-respawn')
      for (const cwd of gitWatchManager?.getSubscribedCwds() ?? []) {
        void repoPrewarmCoordinator.prewarm({ cwd, repoRoot: null, reason: 'worker-respawn' })
      }
    })
  }

  // Content cache + precompute scheduler. Subscribes to the same invalidator
  // signal above so per-project file-body cache stays in sync with the
  // GitStateMirror authority.
  installContentCacheInvalidatorOnce()

  ipcMain.on(IPC.DEBUG_LOG, (_event, payload: { message?: string; data?: unknown }) => {
    log('[RendererDebug]', payload?.message ?? '', payload?.data ?? '')
  })
  // Autotest-only: real renderer reload for lifecycle suites (the
  // subscription-leak suite proves pre-reload mirror subscriptions are
  // purged — Electron fires no 'destroyed' on reload). Gated inside the
  // handler so a production call gets a typed error, never a reload.
  ipcMain.handle(IPC.DEBUG_RELOAD_WINDOW, () => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:reload-window requires ONWARD_AUTOTEST=1' }
    }
    if (mainWindow.isDestroyed()) {
      return { success: false, error: 'main window destroyed' }
    }
    mainWindow.webContents.reload()
    return { success: true }
  })
  ipcMain.on(IPC.DEBUG_PERF_TRACE, (rawEvent, payload: { event?: string; data?: Record<string, unknown>; terminalId?: string }) => {
    if (!payload?.event) return
    // Tag the renderer's WebContents id so the logger can map it to a
    // stable `tid` on the Chrome-trace / Perfetto side. Renderers share
    // pid=2 with tid = wc.id, so individual windows / utilities land on
    // their own thread track in the UI.
    // If `terminalId` is present, the logger routes the event onto the
    // per-Task virtual tid (so every hop for that task lines up on one
    // Perfetto row under the renderer process).
    const wc = rawEvent.sender
    const tid = wc?.id ?? 0
    performanceTrace.record(payload.event, payload.data, {
      process: 'renderer',
      tid,
      terminalId: payload.terminalId
    })
  })

  // Autotest-only: synchronously emit the AUTOTEST_BUNDLE_MARKER event so
  // the V10 closed-loop check can find it after the bundle IPC runs
  // rotate + read + write. Production callers must never reach this —
  // we gate the side-effect on `ONWARD_AUTOTEST=1` and the rendered
  // payload's `feedback.diagnosticBundle.button` doesn't expose this
  // path. Returns once `traceStore.writeSync` has flushed the event
  // line into the kernel buffer of the active chunk fd, so the autotest
  // can immediately call the bundle IPC and trust that the marker is
  // already on disk.
  ipcMain.handle(
    IPC.DEBUG_EMIT_BUNDLE_MARKER,
    async (_, payload: { uuid: string; label?: string }) => {
      try {
        if (process.env.ONWARD_AUTOTEST !== '1') {
          return { success: false, error: 'debug:emit-bundle-marker requires ONWARD_AUTOTEST=1' }
        }
        if (!payload || typeof payload.uuid !== 'string' || payload.uuid.length === 0) {
          return { success: false, error: 'invalid payload: uuid required' }
        }
        performanceTrace.record(PERF_TRACE_EVENT.AUTOTEST_BUNDLE_MARKER, {
          uuid: payload.uuid,
          label: payload.label
        })
        return {
          success: true,
          chunkPath: traceStore.getCurrentChunkPath(),
          // Helpful for autotest debugging: the on-disk size right after
          // the writeSync. The marker line is the last bytes appended.
          chunkBytesAfterEmit: 0 // we don't expose internal counter; size is observable via fs.statSync if needed
        }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  // Listen to buffer responses returned by the renderer process
  ipcMain.on(IPC.TERMINAL_BUFFER_RESPONSE, (_event, requestId: string, result: TerminalBufferResult) => {
    const pending = bufferRequestCallbacks.get(requestId)
    if (pending) {
      clearTimeout(pending.timer)
      bufferRequestCallbacks.delete(requestId)
      pending.resolve(result)
    }
  })

  // Listen to Prompt Bridge responses returned by the renderer process
  ipcMain.on(IPC.PROMPT_BRIDGE_RESPONSE, (_event, requestId: string, result: PromptBridgeSendResult) => {
    const pending = promptBridgeCallbacks.get(requestId)
    if (pending) {
      clearTimeout(pending.timer)
      promptBridgeCallbacks.delete(requestId)
      performanceTrace.recordComplete('prompt.bridge', pending.startUs, {
        requestId,
        terminalId: pending.terminalId,
        action: pending.action,
        successCount: result.successIds.length,
        sentOnlyCount: result.sentOnlyIds.length,
        failedCount: result.failedIds.length,
        result: result.success ? 'success' : 'partial-or-failed'
      }, 'prompt')
      performanceTrace.recordFlowStep('prompt.bridge.response', pending.flowId, {
        requestId,
        terminalId: pending.terminalId,
        action: pending.action,
        successCount: result.successIds.length,
        sentOnlyCount: result.sentOnlyIds.length,
        failedCount: result.failedIds.length
      }, 'prompt')
      pending.resolve(result)
    }
  })
  // --- Telemetry ---
  ipcMain.handle(IPC.TELEMETRY_TRACK, (_, name: string, properties?: Record<string, string | number | boolean | null>) => {
    getTelemetryService().track(name, properties ?? undefined)
  })
  ipcMain.handle(IPC.TELEMETRY_GET_CONSENT, () => {
    return getTelemetryConsent()
  })
  ipcMain.handle(IPC.TELEMETRY_SET_CONSENT, (_, consent: boolean) => {
    const instanceId = setTelemetryConsent(consent)
    getTelemetryService().onConsentChanged(consent, instanceId)
    return { instanceId }
  })

  ipcMain.handle(IPC.DEBUG_GET_APP_METRICS, () => {
    if (!canUseGeneralDebugIpc(process.env)) return []
    return app.getAppMetrics()
  })
  // Autotest-only: drive the exact GPU-crash broadcast path the real
  // app.on('child-process-gone') listener uses, since a genuine GPU process
  // crash cannot be triggered deterministically from a test.
  ipcMain.handle(IPC.DEBUG_SIMULATE_GPU_PROCESS_GONE, () => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:simulate-gpu-process-gone requires ONWARD_AUTOTEST=1' }
    }
    const { notified } = broadcastGpuProcessGone({
      reason: 'crashed',
      exitCode: 5,
      simulated: true
    })
    return { success: true, notified }
  })
  // Autotest-only: REALLY kill the GPU process (SIGKILL by real pid from
  // app.getAppMetrics). Unlike the simulate hook above, this exercises
  // Chromium's genuine child-process-gone -> respawn -> recovery chain:
  // real context death, real texture loss, real respawn timing. reason will
  // be 'killed' (not 'crashed'); the recovery path treats any GPU gone the
  // same. Callers must stay under Chromium's ~3-crash software-raster
  // ladder per session — the GRK suite kills at most twice.
  ipcMain.handle(IPC.DEBUG_KILL_GPU_PROCESS, () => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:kill-gpu-process requires ONWARD_AUTOTEST=1' }
    }
    const target = findGpuProcessMetric(app.getAppMetrics())
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_DEBUG_GPU_PROCESS_KILL, {
      pid: target?.pid ?? null,
      found: target !== null,
      gpuEntryCount: target?.gpuEntryCount ?? 0
    })
    if (!target) {
      return { success: false, error: 'gpu-process-not-found' }
    }
    try {
      process.kill(target.pid, 'SIGKILL')
      return { success: true, pid: target.pid, killed: true }
    } catch (error) {
      return { success: false, pid: target.pid, error: String(error) }
    }
  })
  // Autotest-only: wake-park GPU-crash SOAK (BUG-0003, evidence-derived).
  // Replays the PROVEN 3/3 incident recipe the 90 ms flip stress is
  // structurally blind to: park the window HIDDEN for 15-45 s while live
  // PTY output keeps flowing (renderer suites start the emitters), then
  // wake with show+focus — all three real crashes landed 4-30 ms after
  // exactly this flip. Optional mid-park throttle toggle covers the
  // machine-1 antecedent. Stop-on-first-crash is the default: post-crash
  // cycles measure a crippled pipeline (session fuse + Chromium crash
  // ladder), so cycles-to-first-crash is the metric. Env-tunable:
  // ONWARD_GPU_SOAK_CYCLES / _PARK_MIN_SEC / _PARK_MAX_SEC /
  // _THROTTLE_FLIP / _STOP_ON_FIRST_CRASH.
  ipcMain.handle(IPC.DEBUG_RUN_GPU_WAKE_PARK_SOAK, async (event) => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:run-gpu-wake-park-soak requires ONWARD_AUTOTEST=1' }
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) {
      return { success: false, error: 'no live window for the soak loop' }
    }
    const cycles = Math.max(1, Math.min(200, Math.floor(Number(process.env.ONWARD_GPU_SOAK_CYCLES)) || 20))
    const parkMinSec = Math.max(1, Math.floor(Number(process.env.ONWARD_GPU_SOAK_PARK_MIN_SEC)) || 15)
    const parkMaxSec = Math.max(parkMinSec, Math.floor(Number(process.env.ONWARD_GPU_SOAK_PARK_MAX_SEC)) || 45)
    const throttleFlip = process.env.ONWARD_GPU_SOAK_THROTTLE_FLIP !== '0'
    const stopOnFirstCrash = process.env.ONWARD_GPU_SOAK_STOP_ON_FIRST_CRASH !== '0'
    let gpuCrashes = 0
    let firstCrashAtCycle: number | null = null
    let parkMsAtCrash: number | null = null
    let cyclesCompleted = 0
    const perCycle: Array<{ cycle: number; parkMs: number; crashed: boolean }> = []
    const onChildGone = (_e: unknown, details: { type?: string }) => {
      if (details?.type === 'GPU') gpuCrashes += 1
    }
    app.on('child-process-gone', onChildGone)
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    const startedAt = Date.now()
    try {
      for (let i = 0; i < cycles; i++) {
        if (win.isDestroyed()) break
        const crashesBefore = gpuCrashes
        // Deterministic per-cycle jitter (no Math.random needed): sweep the
        // park range across cycles so every duration tier gets coverage.
        const parkMs = (parkMinSec + ((i * 7) % (parkMaxSec - parkMinSec + 1))) * 1000
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_GPU_SOAK_CYCLE, {
          cycle: i + 1,
          parkMs,
          throttleFlip
        })
        win.hide()
        if (throttleFlip) {
          await wait(Math.floor(parkMs / 2))
          if (win.isDestroyed()) break
          if (!win.webContents.isDestroyed()) {
            performanceTrace.record(PERF_TRACE_EVENT.MAIN_GPU_SOAK_THROTTLE_FLIP, { cycle: i + 1 })
            win.webContents.setBackgroundThrottling(false)
            await wait(2_000)
            if (!win.webContents.isDestroyed()) win.webContents.setBackgroundThrottling(true)
          }
          await wait(Math.max(0, parkMs - Math.floor(parkMs / 2) - 2_000))
        } else {
          await wait(parkMs)
        }
        if (win.isDestroyed()) break
        // All three incident crashes had focus at wake — show + focus, not
        // showInactive.
        win.show()
        win.focus()
        await wait(3_000)
        cyclesCompleted = i + 1
        const crashed = gpuCrashes > crashesBefore
        perCycle.push({ cycle: cyclesCompleted, parkMs, crashed })
        if (crashed && firstCrashAtCycle === null) {
          firstCrashAtCycle = cyclesCompleted
          parkMsAtCrash = parkMs
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_GPU_SOAK_CRASH_OBSERVED, {
            cycle: cyclesCompleted,
            parkMs
          })
          if (stopOnFirstCrash) break
        }
      }
    } finally {
      app.removeListener('child-process-gone', onChildGone)
      try {
        if (!win.isDestroyed()) win.show()
      } catch { /* teardown */ }
    }
    return {
      success: true,
      cycles: cyclesCompleted,
      requestedCycles: cycles,
      gpuCrashes,
      firstCrashAtCycle,
      parkMsAtCrash,
      perCycle,
      params: { parkMinSec, parkMaxSec, throttleFlip, stopOnFirstCrash },
      durationMs: Date.now() - startedAt
    }
  })
  // Autotest-only: occlusion-boundary flip stress (BUG-0003 Electron-upgrade
  // baseline). Drives REAL window hide/showInactive cycles plus periodic
  // backgroundThrottling toggles — the two render-pipeline state flips that
  // preceded the observed ANGLE-Metal GPU crashes (wake +30 ms, throttle
  // toggle +14 ms) — and counts genuine GPU child-process-gone events during
  // the run. This is a MEASUREMENT harness: callers assert completion and
  // report the crash count; a non-zero count is data, not a failure.
  ipcMain.handle(IPC.DEBUG_RUN_OCCLUSION_FLIP_STRESS, async (event, rawCycles: number) => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:run-occlusion-flip-stress requires ONWARD_AUTOTEST=1' }
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) {
      return { success: false, error: 'no live window for the stress loop' }
    }
    const envCycles = Number(process.env.ONWARD_GPU_FLIP_STRESS_CYCLES)
    const cycles = Math.max(1, Math.min(1000, Math.floor(rawCycles) || Math.floor(envCycles) || 150))
    let gpuCrashes = 0
    let firstCrashAtCycle: number | null = null
    let cyclesCompleted = 0
    const onChildGone = (_event: unknown, details: { type?: string }) => {
      if (details?.type === 'GPU') gpuCrashes += 1
    }
    app.on('child-process-gone', onChildGone)
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    const startedAt = Date.now()
    try {
      for (let i = 0; i < cycles; i++) {
        if (win.isDestroyed()) break
        win.hide()
        await wait(90)
        if (win.isDestroyed()) break
        win.showInactive()
        await wait(90)
        if (i % 3 === 2 && !win.webContents.isDestroyed()) {
          win.webContents.setBackgroundThrottling(false)
          await wait(40)
          if (!win.webContents.isDestroyed()) win.webContents.setBackgroundThrottling(true)
          await wait(40)
        }
        cyclesCompleted = i + 1
        if (firstCrashAtCycle === null && gpuCrashes > 0) firstCrashAtCycle = cyclesCompleted
      }
    } finally {
      app.removeListener('child-process-gone', onChildGone)
      try {
        if (!win.isDestroyed()) win.show()
      } catch {
        // Window torn down mid-cleanup; the suite is ending anyway.
      }
    }
    return {
      success: true,
      cycles: cyclesCompleted,
      requestedCycles: cycles,
      gpuCrashes,
      firstCrashAtCycle,
      durationMs: Date.now() - startedAt
    }
  })
  // Autotest-only: force the threadpool-watchdog degraded state so the
  // downstream wiring (renderer toast, telemetry drop path, diagnostic
  // sync fallback, /api/health) can be exercised on every platform. The
  // genuine stall is only reproducible on POSIX (fifo-blocked worker with
  // UV_THREADPOOL_SIZE=1); Windows CI drives this hook instead.
  // User-initiated graceful relaunch from the threadpool-degradation banner.
  // Not autotest-gated: this is the production recovery path.
  ipcMain.handle(IPC.SYSTEM_RELAUNCH_APP, async () => {
    if (!options.onRelaunchForRecovery) {
      return { success: false, error: 'Relaunch is not available.' }
    }
    return options.onRelaunchForRecovery()
  })
  ipcMain.handle(IPC.SYSTEM_GET_PREVIOUS_SESSION_NOTICE, () => {
    return options.getPreviousSessionNotice ? options.getPreviousSessionNotice() : null
  })
  ipcMain.handle(IPC.DEBUG_SIMULATE_THREADPOOL_STALL, (_, stalled: boolean) => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:simulate-threadpool-stall requires ONWARD_AUTOTEST=1' }
    }
    simulateThreadpoolStallForAutotest(Boolean(stalled))
    return { success: true, stalled: Boolean(stalled) }
  })
  // Read-only infra-health snapshot — the same source /api/health
  // serializes. Exists because the renderer cannot fetch the local HTTP
  // endpoint (file:// origin, CORS deliberately NOT enabled on the api
  // server) and the autotest layer must assert these transitions.
  ipcMain.handle(IPC.DEBUG_GET_INFRA_HEALTH, () => {
    if (!canUseGeneralDebugIpc(process.env)) {
      throw new Error('debug:get-infra-health requires ONWARD_AUTOTEST=1 or ONWARD_DEBUG=1')
    }
    return {
      threadpool: getThreadpoolHealthSnapshot(),
      visibility: getVisibilityHealthSnapshot(),
      ptyWriteMode: process.platform === 'win32' ? 'conpty' : 'sync'
    }
  })
  // Autotest window into the activity-aware quit confirmation's scan — the
  // exact summary confirmQuit consults (fail-open null on scan error).
  ipcMain.handle(IPC.DEBUG_GET_QUIT_ACTIVITY, async () => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { success: false, error: 'debug:get-quit-activity requires ONWARD_AUTOTEST=1' }
    }
    const summary = await collectQuitActivitySummary(ptyManager)
    return { success: true, summary }
  })
  ipcMain.handle(IPC.DEBUG_FOCUS_WINDOW, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return false
    if (mainWindow.isDestroyed()) return false

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }

    mainWindow.show()
    mainWindow.focus()
    mainWindow.moveTop()

    if (process.platform === 'darwin') {
      app.dock?.show()
      app.focus({ steal: true })
    }

    return mainWindow.isFocused()
  })
  // Autotest-only: hide the main window to exercise hidden-window pause paths
  // (reconcile heartbeat pause, autofetch hidden-skip, file-watch stat pause).
  ipcMain.handle(IPC.DEBUG_HIDE_WINDOW, (event) => {
    if (
      process.env.ONWARD_AUTOTEST !== '1' ||
      mainWindow.isDestroyed() ||
      mainWindow.webContents.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame
    ) {
      return false
    }
    mainWindow.hide()
    return !mainWindow.isVisible()
  })
  // Autotest-only: trigger native blur on the focused main window that owns this IPC.
  ipcMain.handle(IPC.DEBUG_BLUR_WINDOW, (event) => {
    if (process.env.ONWARD_AUTOTEST !== '1' || mainWindow.isDestroyed() ||
      mainWindow.webContents.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame || !mainWindow.isFocused()) return false

    return new Promise<boolean>(resolve => {
      const blurred = () => !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() &&
        (process.platform === 'win32'
          ? mainWindow.isMinimized() && !mainWindow.webContents.isFocused()
          : !mainWindow.isFocused())
      const finish = (result: boolean) => {
        clearTimeout(timer)
        mainWindow.removeListener('blur', observe)
        mainWindow.removeListener('minimize', observe)
        mainWindow.webContents.removeListener('blur', observe)
        resolve(result)
      }
      const observe = () => { if (blurred()) finish(true) }
      const timer = setTimeout(() => finish(blurred()), 1500)
      mainWindow.on('blur', observe)
      mainWindow.on('minimize', observe)
      mainWindow.webContents.on('blur', observe)
      // Windows blur() can leave the foreground window active. Minimize only
      // this autotest-owned window; DEBUG_FOCUS_WINDOW restores it afterwards.
      // Windows may retain the window focus flag after its contents lose focus.
      if (process.platform === 'win32') mainWindow.minimize()
      else mainWindow.blur()
      observe()
    })
  })
  ipcMain.handle(IPC.DEBUG_GET_GIT_RUNTIME_METRICS, () => {
    if (!canUseGeneralDebugIpc(process.env)) {
      throw new Error('debug:get-git-runtime-metrics requires ONWARD_AUTOTEST=1 or ONWARD_DEBUG=1')
    }
    return gitRuntimeManager.getMetrics()
  })
  ipcMain.handle(IPC.DEBUG_GET_MAIN_WORK_METRICS, () => {
    if (!canUseGeneralDebugIpc(process.env)) {
      throw new Error('debug:get-main-work-metrics requires ONWARD_AUTOTEST=1 or ONWARD_DEBUG=1')
    }
    return mainWorkScheduler.getMetrics()
  })
  ipcMain.handle(IPC.DEBUG_GET_PERF_TRACE_INFO, () => {
    if (!canUsePerfTraceControlIpc(process.env)) {
      throw new Error('debug:get-perf-trace-info requires ONWARD_AUTOTEST=1, ONWARD_DEBUG=1, or ONWARD_PERF_TRACE=1')
    }
    return performanceTrace.getInfo()
  })
  ipcMain.handle(
    IPC.DEBUG_GET_ROOT_CAUSE_DIAG_SNAPSHOT,
    (_event, payload?: { resetTerminalId?: unknown }) => {
      if (process.env.ONWARD_AUTOTEST !== '1') return null
      const resetTerminalId = typeof payload?.resetTerminalId === 'string' && payload.resetTerminalId.length > 0
        ? payload.resetTerminalId
        : undefined
      return rootCauseDiagRuntime.getAutotestSnapshot(resetTerminalId ? { resetTerminalId } : undefined)
    }
  )
  ipcMain.handle(IPC.DEBUG_GIT_DIFF_GET_DEBUG_STATS, async () => {
    const perfDiagEnabled = getSettingsStorage().get().performanceDiagnosticsEnabled === true
    if (!canUseGitDiffDebugStatsIpc(process.env, perfDiagEnabled)) {
      throw new Error('debug:git-diff.get-debug-stats is disabled')
    }
    return await inspectContentCacheStats()
  })
  ipcMain.handle(IPC.DEBUG_RESET_PERF_TRACE_METRICS, () => {
    if (!canUseGeneralDebugIpc(process.env)) {
      throw new Error('debug:reset-perf-trace-metrics requires ONWARD_AUTOTEST=1 or ONWARD_DEBUG=1')
    }
    return performanceTrace.resetEventLoopMetrics()
  })
  ipcMain.handle('debug:get-api-server-port', () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return 0
    return options.getApiPort?.() ?? 0
  })
  ipcMain.handle('debug:post-api-terminal-write', async (
    _event,
    payload?: { terminalId?: unknown; text?: unknown; execute?: unknown }
  ): Promise<DebugApiTerminalWriteResult> => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) {
      return { ok: false, status: 0, error: 'debug:post-api-terminal-write requires ONWARD_AUTOTEST=1' }
    }
    const port = options.getApiPort?.() ?? 0
    const terminalId = typeof payload?.terminalId === 'string' ? payload.terminalId : ''
    const text = typeof payload?.text === 'string' ? payload.text : ''
    const execute = payload?.execute === true

    if (port <= 0) {
      return { ok: false, status: 0, error: 'API server is not available.' }
    }
    if (!terminalId) {
      return { ok: false, status: 0, error: 'Missing terminalId.' }
    }

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/terminal/${encodeURIComponent(terminalId)}/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ text, execute })
      })
      return {
        ok: response.ok,
        status: response.status,
        body: await response.text()
      }
    } catch (error) {
      return { ok: false, status: 0, error: String(error) }
    }
  })
  ipcMain.handle('debug:autotest-write-external-file', async (
    _event,
    payload?: { root?: unknown; relPath?: unknown; content?: unknown }
  ): Promise<{ ok: boolean; error?: string }> => {
    // Autotest-only: write a file directly via the main process so a test can
    // simulate an EXTERNAL edit (one the app's save path never initiates)
    // deterministically, WITHOUT depending on an interactive shell executing a
    // queued PTY command. The git-diff staleness suite (GDS-44/46) used a PTY
    // shell write that is EDR-fragile under full-suite load (the command can sit
    // unexecuted past even the adaptive observe budget -> fileObserved:false). A
    // direct fs write is instant and the watcher / GitStateMirror still has to
    // DISCOVER the untracked mutation, so the external-edit contract is preserved.
    // Gated strictly on ONWARD_AUTOTEST so it never exists in production builds.
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { ok: false, error: 'debug:autotest-write-external-file requires ONWARD_AUTOTEST=1' }
    }
    const root = typeof payload?.root === 'string' ? payload.root : ''
    const relPath = typeof payload?.relPath === 'string' ? payload.relPath : ''
    const content = typeof payload?.content === 'string' ? payload.content : ''
    if (!root || !relPath) {
      return { ok: false, error: 'Missing root or relPath.' }
    }
    try {
      writeFileSync(resolve(root, relPath), content, 'utf-8')
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
  // Autotest-only: `git init` (+ commit the current tree) in a directory, so a
  // test can faithfully reproduce "a plain folder BECOMES a git repo mid-session"
  // WITHOUT a PTY shell. The mirror still has to DISCOVER the transition on its
  // own via the revalidate/reconcile path — no watcher exists on a non-git cwd,
  // so a fresh detection is uniquely attributable to the fix. Gated strictly on
  // ONWARD_AUTOTEST.
  ipcMain.handle('debug:autotest-git-init', async (
    _event,
    payload?: { dir?: unknown }
  ): Promise<{ ok: boolean; error?: string }> => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { ok: false, error: 'debug:autotest-git-init requires ONWARD_AUTOTEST=1' }
    }
    const dir = typeof payload?.dir === 'string' ? payload.dir : ''
    if (!dir) return { ok: false, error: 'Missing dir.' }
    try {
      const { execFileSync } = await import('child_process')
      const opts = { cwd: dir, stdio: 'ignore' as const, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
      execFileSync('git', ['init', '-b', 'main'], opts)
      // Pin line endings so a Windows global core.autocrlf cannot dirty the tree.
      execFileSync('git', ['config', 'core.autocrlf', 'false'], opts)
      execFileSync('git', ['add', '-A'], opts)
      execFileSync('git', [
        '-c', 'user.name=Onward AutoTest',
        '-c', 'user.email=autotest@example.com',
        'commit', '--allow-empty', '-m', 'autotest git init'
      ], opts)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
  // Autotest-only (G5, 2026-07-24 review): seed a timeout-classified probe
  // entry for a cwd so the RC-2 "Git timed out" UI state + retry escape can
  // be driven without a real hanging volume. Gated on ONWARD_AUTOTEST=1.
  ipcMain.handle('debug:autotest-poison-repo-probe', async (
    _event,
    payload?: { cwd?: unknown; durationMs?: unknown }
  ): Promise<{ ok: boolean; error?: string; targets?: string[] }> => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { ok: false, error: 'debug:autotest-poison-repo-probe requires ONWARD_AUTOTEST=1' }
    }
    const cwd = typeof payload?.cwd === 'string' ? payload.cwd : ''
    if (!cwd) return { ok: false, error: 'Missing cwd.' }
    const durationMs = Number(payload?.durationMs)
    const untilMs = Number.isFinite(durationMs) && durationMs > 0 ? Date.now() + durationMs : 0
    try {
      // Install the interceptor in BOTH module instances (main + git IPC
      // worker — the diff path runs loadGitDiff inside the worker) and for
      // BOTH key shapes (raw and mirror-canonical — the viewer opens with
      // the canonicalised cwd).
      const targets = new Set<string>([cwd])
      const canonical = gitStateMirrorRouter.canonicaliseCwd(cwd)
      if (canonical) targets.add(canonical)
      for (const target of targets) {
        setRepoProbeTimeoutOverrideForAutotest(target, untilMs)
        await gitIpcWorkerClient.poisonRepoProbeForAutotest(target, untilMs)
      }
      return { ok: true, targets: Array.from(targets) }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
  /**
   * User-initiated fetch (BUG-0005 follow-up). The Task badge's click lands
   * here. Distinct from GIT_STATE_MIRROR_FORCE_REFRESH, which only re-runs the
   * LOCAL status recompute and therefore can never move the behind count.
   *
   * Returns `{ ok, joined, failure, fetchId }`. A click that lands while a
   * fetch for the repo is already running JOINS it and resolves with that run's
   * outcome (`joined: true`) — it used to return `{ busy: true }` immediately,
   * which the renderer ignored, so the click was dropped (2026-10-26 field
   * bundle: 5 clicks, 0 main-side requests). `failure` is the single class the
   * sync button shows after a failed MANUAL fetch (user decision 2026-10-26);
   * stderr and the rest of the evidence stay in the perf trace.
   */
  ipcMain.handle(IPC.GIT_FETCH_NOW, async (
    _event,
    payload?: { repoRoot?: unknown }
  ): Promise<{ ok: boolean; joined?: boolean; failure?: FetchFailureReason; fetchId?: number }> => {
    const repoRoot = typeof payload?.repoRoot === 'string' ? payload.repoRoot : ''
    if (!repoRoot) return { ok: false, failure: 'other' }
    try {
      const result = await gitAutofetchManager.fetchNow(repoRoot)
      if (result === null) return { ok: false, failure: 'other' }
      return {
        ok: result.ok,
        joined: result.joined,
        fetchId: result.fetchId,
        ...(result.ok ? {} : { failure: resolveFetchFailureKind(result) ?? 'other' })
      }
    } catch {
      return { ok: false, failure: 'other' }
    }
  })

  // Autotest-only: deterministically drive ONE background auto-fetch for a repo
  // (bypassing the due-timer) so the fetch→revalidate→behind path can be asserted
  // without racing the scheduler's interval. Gated on ONWARD_AUTOTEST=1.
  ipcMain.handle('debug:autotest-git-autofetch', async (
    _event,
    payload?: { repoRoot?: unknown }
  ): Promise<{
    ok: boolean
    reason?: string
    durationMs?: number
    error?: string
    /** Enriched failure evidence — see AutofetchResult in git-autofetch-manager. */
    classified?: string
    exitCode?: number | null
    killedByTimeout?: boolean
    stderrTail?: string
    /** Join evidence: equal ids across callers prove a single spawned process. */
    fetchId?: number
    joined?: boolean
  }> => {
    if (process.env.ONWARD_AUTOTEST !== '1') {
      return { ok: false, error: 'debug:autotest-git-autofetch requires ONWARD_AUTOTEST=1' }
    }
    const repoRoot = typeof payload?.repoRoot === 'string' ? payload.repoRoot : ''
    if (!repoRoot) return { ok: false, error: 'Missing repoRoot.' }
    try {
      const result = await gitAutofetchManager.forceFetchForAutotest(repoRoot)
      // BUG-0005 R4: surface the enriched failure evidence so the autotest can
      // assert the diagnostic payload actually reaches a consumer, not just that
      // the fetch failed. These are the fields whose absence made 6 of 9 field
      // failures undiagnosable.
      return {
        ok: result.ok,
        reason: result.reason,
        durationMs: result.durationMs,
        classified: result.classified,
        exitCode: result.exitCode ?? null,
        killedByTimeout: result.killedByTimeout,
        stderrTail: result.stderrTail,
        fetchId: result.fetchId,
        joined: result.joined
      }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
  ipcMain.handle('performance-trace:record', (_event, payload) => {
    if (!canUsePerfTraceControlIpc(process.env)) return
    performanceTrace.recordRendererEvent(payload)
  })
  ipcMain.handle('performance-trace:get-status', () => {
    if (!canUsePerfTraceControlIpc(process.env)) {
      throw new Error('performance-trace:get-status requires ONWARD_AUTOTEST=1, ONWARD_DEBUG=1, or ONWARD_PERF_TRACE=1')
    }
    return performanceTrace.getStatus()
  })
  ipcMain.handle('performance-trace:flush', () => {
    if (!canUsePerfTraceControlIpc(process.env)) {
      throw new Error('performance-trace:flush requires ONWARD_AUTOTEST=1, ONWARD_DEBUG=1, or ONWARD_PERF_TRACE=1')
    }
    return performanceTrace.flush('debug-ipc')
  })
  ipcMain.handle(IPC.DEBUG_FEEDBACK_RESET, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return
    feedbackDebugLastOpenedUrl = null
    getFeedbackStorage().debugReset()
  })
  ipcMain.handle(IPC.DEBUG_FEEDBACK_SET_MOCK_ISSUES, (_, issues) => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return
    getFeedbackStorage().debugSetMockIssues(Array.isArray(issues) ? issues : [])
  })
  ipcMain.handle(IPC.DEBUG_FEEDBACK_GET_LAST_OPENED_URL, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return null
    return feedbackDebugLastOpenedUrl
  })
  ipcMain.handle(IPC.DEBUG_SHELL_RESET, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return
    shellDebugLastOpenedPath = null
    shellDebugLastRevealedPath = null
    shellDebugLastExternalUrl = null
  })
  ipcMain.handle(IPC.DEBUG_SHELL_GET_LAST_OPENED_PATH, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return null
    return shellDebugLastOpenedPath
  })
  ipcMain.handle(IPC.DEBUG_SHELL_GET_LAST_EXTERNAL_URL, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return null
    return shellDebugLastExternalUrl
  })
  ipcMain.handle(IPC.DEBUG_SHELL_GET_LAST_REVEALED_PATH, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return null
    return shellDebugLastRevealedPath
  })
  ipcMain.handle(IPC.DEBUG_READ_TELEMETRY_LOG, () => {
    if (!canUseAutotestOnlyDebugIpc(process.env)) return ''
    try {
      const logPath = getTelemetryService().logFilePath
      if (!logPath) return ''
      const { readFileSync, existsSync } = require('fs')
      if (!existsSync(logPath)) return ''
      return readFileSync(logPath, 'utf-8')
    } catch {
      return ''
    }
  })
  ipcMain.handle(IPC.DEBUG_QUIT, async () => {
    if (!canUseGeneralDebugIpc(process.env)) return
    if (options.onGracefulQuitForDebug) {
      const result = await options.onGracefulQuitForDebug()
      if (!result.success) {
        throw new Error(result.error ?? 'Debug quit failed.')
      }
      return
    }

    // The application lifecycle hook owns the same coordinator for all callers.
    app.quit()
  })

  // Saved cwd for terminals running coding agents, so that
  // when the agent exits and the renderer calls terminal:create
  // to restart, we can restore the original working directory.
  const agentRestartCwdMap = new Map<string, string>()

  const createTerminalProcess = (id: string, options?: PtyOptions) => {
    if (isQuitting()) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_QUIT_COORDINATOR, { phase: 'terminal-create-refused' })
      return { success: false, error: tMain('common.appQuitting') }
    }
    try {
      let restoredPersistedCwd: string | null = null

      // If no cwd provided but we have a saved agent cwd, use it
      if (!options?.cwd) {
        const savedCwd = agentRestartCwdMap.get(id)
        if (savedCwd) {
          options = { ...options, cwd: savedCwd }
        }
      }
      if (!options?.cwd) {
        const persistedCwd = appStateStorage.getTerminalLastCwd(id)
        if (persistedCwd) {
          restoredPersistedCwd = persistedCwd
          options = { ...options, cwd: persistedCwd }
        }
      }
      // Clear the saved cwd after using it once
      agentRestartCwdMap.delete(id)

      if (options?.cwd && !isUsableTerminalCwd(options.cwd)) {
        console.warn('[PTY] Ignoring unusable terminal cwd:', { id, cwd: options.cwd })
        if (restoredPersistedCwd === options.cwd) {
          appStateStorage.setTerminalLastCwd(id, null)
        }
        options = { ...options }
        delete options.cwd
      }

      let ptyProcess
      try {
        ptyProcess = ptyManager.create(id, options)
      } catch (error) {
        if (!restoredPersistedCwd) {
          throw error
        }
        console.warn('[PTY] Falling back to default cwd after persisted cwd restore failed:', {
          id,
          cwd: restoredPersistedCwd,
          error: String(error)
        })
        appStateStorage.setTerminalLastCwd(id, null)
        const fallbackOptions = options ? { ...options } : {}
        delete fallbackOptions.cwd
        ptyProcess = ptyManager.create(id, fallbackOptions)
      }

      terminalOwners.set(id, mainWindow.webContents.id)
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'terminal-owned', terminalId: id.slice(0, 128) })

      // Dispose any prior dataBuffer for the same terminal ID (e.g. shell restart
      // without an intervening terminal:dispose) so no stale timer can leak.
      const existingDataBuffer = terminalDataBuffers.get(id)
      if (existingDataBuffer) {
        existingDataBuffer.dispose()
        terminalDataBuffers.delete(id)
      }

      // IPC data buffer: merge high-frequency PTY output into frame-aligned sends
      const dataBuffer = new TerminalDataBuffer(
        id,
        (tid, mergedData, meta) => {
          if (!mainWindow.isDestroyed()) {
            mainWindow.webContents.send(IPC.TERMINAL_DATA, tid, mergedData)
            performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_IPC_SEND, {
              path: meta.path,
              bytes: mergedData.length,
              bufferAgeMs: meta.bufferAgeMs,
              flushReason: meta.flushReason,
              syncOutput: meta.syncOutput,
              chunkCount: meta.chunkCount
            }, { terminalId: tid })
          }
          if (
            meta.flushReason === 'visibility' &&
            meta.trimmedWhileHidden &&
            terminalScreenModeStates.get(tid)?.altScreen
          ) {
            const repaint = ptyManager.requestAltScreenRepaint(tid)
            performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_ALT_RESYNC_TRIGGERED, {
              terminalId: tid,
              triggered: repaint.triggered,
              strategy: repaint.strategy,
              reason: repaint.reason ?? null,
              cols: repaint.cols ?? null,
              rows: repaint.rows ?? null,
              droppedBytesWhileHidden: meta.droppedBytesWhileHidden ?? 0
            }, { terminalId: tid })
          }
          performanceTrace.recordInstant('terminal.ipc.send', {
            terminalId: tid,
            bytes: mergedData.length,
            flowId: performanceTrace.getTaskFlowId(tid) ?? undefined
          }, 'terminal')
          // Diagnostic counter
          if (shouldLog) {
            let c = ipcDataCounters.get(tid)
            if (!c) { c = { messages: 0, bytes: 0 }; ipcDataCounters.set(tid, c) }
            c.messages += 1
            c.bytes += mergedData.length
          }
        },
        {
          nowUs: () => performanceTrace.nowUs(),
          onBatchFlush: (event) => {
            performanceTrace.recordComplete('terminal.buffer.flush', event.startUs, {
              terminalId: event.terminalId,
              chunkCount: event.chunkCount,
              bytes: event.bytes,
              flushReason: event.flushReason,
              syncOutput: event.syncOutput
            }, 'terminal')
          },
          onSyncTimeout: (event) => {
            performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_BUFFER_SYNC_TIMEOUT, {
              terminalId: event.terminalId,
              reason: event.reason,
              heldMs: event.heldMs,
              bufferedBytes: event.bufferedBytes
            }, { terminalId: event.terminalId })
          },
          onHiddenTrim: (event) => {
            const nowMs = Date.now()
            const lastAt = terminalHiddenTrimLastTraceAt.get(event.terminalId) ?? 0
            if (
              event.reason === 'cap' &&
              !event.compacted &&
              lastAt > 0 &&
              nowMs - lastAt < HIDDEN_TRIM_TRACE_THROTTLE_MS
            ) {
              return
            }
            terminalHiddenTrimLastTraceAt.set(event.terminalId, nowMs)
            performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_DATA_HIDDEN_TRIMMED, {
              terminalId: event.terminalId,
              droppedBytes: event.droppedBytes,
              compactedBytes: event.compactedBytes,
              retainedBytes: event.retainedBytes,
              capBytes: event.capBytes,
              altScreen: event.altScreen,
              compacted: event.compacted,
              lossyDropped: event.lossyDropped,
              cutKind: event.cutKind,
              reason: event.reason
            }, { terminalId: event.terminalId })
          }
        }
      )
      terminalDataBuffers.set(id, dataBuffer)
      if (focusedTerminalDataBufferId === null) {
        setFocusedTerminalDataBuffer(id)
      } else if (focusedTerminalDataBufferId === id) {
        dataBuffer.setFocused(true)
      }
      terminalBracketedPasteState.set(id, false)
      terminalBracketedPasteCarry.delete(id)
      terminalScreenModeStates.set(id, createScreenModeState())
      rootCauseDiagRuntime.onTerminalCreate(id)

      // Apply any fast-path state that arrived before the buffer was created
      // (e.g. setVisibility(id, false) sent before terminal:create completed).
      const pendingFastPath = terminalFastPathState.get(id)
      if (pendingFastPath !== undefined) {
        dataBuffer.setFastPathEnabled(pendingFastPath)
      }
      const pendingOutputVisibility = terminalOutputVisibilityState.get(id)
      if (pendingOutputVisibility !== undefined) {
        dataBuffer.setVisible(pendingOutputVisibility)
      }

      const dataDisposable = ptyProcess.onData((data) => {
        // Parse OSC 9;9 CWD reports from shell integration (Windows)
        ptyManager.detectCwd(id, data)
        const bracketedPasteMode = terminalBracketedPasteState.get(id) ?? false
        terminalBracketedPasteState.set(id, updateBracketedPasteMode(id, bracketedPasteMode, data))
        // Screen-buffer-mode transitions (alt-screen / ED3 / RIS): one scan
        // per chunk, trace events only on transitions — see BUG-0001.
        const screenModeState = terminalScreenModeStates.get(id) ?? createScreenModeState()
        const screenModeScan = scanScreenMode(screenModeState, data)
        terminalScreenModeStates.set(id, screenModeScan.state)
        dataBuffer.setAltScreen(screenModeScan.state.altScreen)
        for (const transition of screenModeScan.transitions) {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_SCREEN_MODE_CHANGED, {
            terminalId: id,
            mode: transition.kind,
            count: transition.count,
            altScreen: screenModeScan.state.altScreen,
            bracketedPaste: bracketedPasteMode
          }, { terminalId: id })
        }
        ptyManager.observeOutput(id, data, screenModeScan.state.altScreen)
        rootCauseDiagRuntime.onTerminalOutput(id, data, screenModeScan.state.altScreen)
        performanceTrace.markTaskOutput(id, data.length)
        performanceTrace.recordInstant('pty.output', {
          terminalId: id,
          bytes: data.length,
          bracketedPasteMode,
          flowId: performanceTrace.getTaskFlowId(id) ?? undefined
        }, 'pty')
        dataBuffer.push(data)
        if (!dataBuffer.isVisible()) {
          enforceGlobalHiddenBufferBudget()
        }

        // PTY-output → git-activity nudge is no longer needed: the
        // GitStateMirror Worker reacts to parcel-watcher events directly,
        // so any tracked-file change inside the cwd already triggers a
        // recompute. PTY output that isn't reflected in FS state (e.g.
        // `cd` only) lands via OSC PUSH_CWD instead.
      })

      const exitDisposable = ptyProcess.onExit(({ exitCode, signal }) => {
        // Flush any buffered final ANSI/sync output strictly before TERMINAL_EXIT
        // so child output never arrives after the exit banner in the renderer.
        dataBuffer.flush('exit')
        performanceTrace.markTaskExited(id, exitCode, signal)
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.TERMINAL_EXIT, id, exitCode, signal)
        }
      })

      ptyManager.registerListeners(id, [dataDisposable, exitDisposable])

      // Arm the shell-integration liveness window for default-shell spawns
      // only — a custom `command` (coding agent, etc.) has no prompt hook
      // and would always report a false "silent". The command branch must
      // also DISPOSE any prior entry: CODING_AGENT_LAUNCH re-creates the
      // same terminalId over a direct ptyManager.dispose (which bypasses
      // the TERMINAL_DISPOSE cleanup), and a stale waiting-timer from the
      // pre-takeover shell would otherwise fire a false hint mid-agent.
      if (!options?.command) {
        if (livenessWindowOverrideMs !== null) {
          shellIntegrationLiveness.start(id, ptyManager.getShellKind(id), livenessWindowOverrideMs)
        } else {
          shellIntegrationLiveness.start(id, ptyManager.getShellKind(id))
        }
      } else {
        shellIntegrationLiveness.dispose(id)
      }

      return { success: true, id }
    } catch (error) {
      console.error('Failed to create terminal:', error)
      return { success: false, error: String(error) }
    }
  }
  // App info
  ipcMain.handle(IPC.APP_GET_INFO, () => {
    return getAppInfo()
  })

  ipcMain.handle(IPC.FEEDBACK_LOAD, () => {
    return getFeedbackStorage().get()
  })

  ipcMain.handle(IPC.FEEDBACK_UPDATE_PREFERENCES, (_, payload) => {
    return getFeedbackStorage().updatePreferences(
      payload && typeof payload === 'object' ? payload : {}
    )
  })

  ipcMain.handle(IPC.FEEDBACK_CREATE_SUBMISSION, async (_, payload) => {
    const storage = getFeedbackStorage()
    const appInfo = getAppInfo()
    const result = storage.createSubmission(payload, {
      locale: payload?.locale === 'zh-CN' ? 'zh-CN' : 'en',
      platform: appInfo.platform,
      productName: appInfo.productName,
      version: appInfo.version,
      buildChannel: appInfo.buildChannel,
      releaseChannel: appInfo.releaseChannel,
      releaseOs: appInfo.releaseOs,
      createdAt: Date.now()
    })

    if (!result.success || !result.record) {
      return result
    }

    try {
      if (process.env.ONWARD_AUTOTEST === '1') {
        feedbackDebugLastOpenedUrl = result.record.prefilledUrl
        storage.markBrowserOpened(result.record.id)
        return {
          success: true,
          record: storage.getRecord(result.record.id) ?? result.record
        }
      }

      await shell.openExternal(result.record.prefilledUrl)
      storage.markBrowserOpened(result.record.id)
      return {
        success: true,
        record: storage.getRecord(result.record.id) ?? result.record
      }
    } catch (error) {
      storage.removeRecord(result.record.id)
      return {
        success: false,
        error: String(error)
      }
    }
  })

  ipcMain.handle(IPC.FEEDBACK_SYNC, async (_, recordId?: string, force?: boolean) => {
    return await getFeedbackStorage().sync(recordId, force === true)
  })

  ipcMain.handle(IPC.FEEDBACK_REOPEN_IN_BROWSER, async (_, recordId: string) => {
    const storage = getFeedbackStorage()
    const record = storage.getRecord(recordId)
    if (!record) {
      return { success: false, error: 'Feedback record not found.' }
    }

    try {
      if (process.env.ONWARD_AUTOTEST === '1') {
        feedbackDebugLastOpenedUrl = record.prefilledUrl
        storage.markBrowserOpened(recordId)
        return { success: true }
      }

      await shell.openExternal(record.prefilledUrl)
      storage.markBrowserOpened(recordId)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(IPC.FEEDBACK_REMOVE_RECORD, (_, recordId: string) => {
    const storage = getFeedbackStorage()
    storage.removeRecord(recordId)
    return storage.get()
  })

  // Read NOTICE / ThirdPartyNotices file for open-source license display
  ipcMain.handle(IPC.APP_READ_NOTICE, () => {
    const basePath = app.isPackaged ? process.resourcesPath : app.getAppPath()
    // Prefer auto-generated ThirdPartyNotices.txt, fall back to NOTICE.txt
    for (const filename of ['ThirdPartyNotices.txt', 'NOTICE.txt']) {
      try {
        return readFileSync(join(basePath, filename), 'utf-8')
      } catch {
        // Try next candidate
      }
    }
    return null
  })

  ipcMain.handle(IPC.CHANGELOG_GET_STARTUP_STATE, (_event, legacyTag?: string) => getChangelogStartupState(legacyTag))
  ipcMain.handle(IPC.CHANGELOG_MARK_SHOWN, (_event, tag: unknown) => markChangelogShown(tag))

  ipcMain.handle(IPC.CHANGELOG_GET_CURRENT, (_event, locale?: string) => {
    return readCurrentChangelog(locale)
  })

  // URL for the vendored PDF viewer (resources/pdfjs/app/viewer.html).
  // Returned as a properly-encoded file:// URL so the renderer can embed it
  // in an iframe without platform-specific path fiddling.
  ipcMain.handle(IPC.APP_GET_PDF_VIEWER_URL, () => {
    const basePath = app.isPackaged
      ? join(process.resourcesPath, 'resources')
      : join(app.getAppPath(), 'resources')
    const viewerPath = join(basePath, 'pdfjs', 'app', 'viewer.html')
    return toFileUrl(viewerPath)
  })

  ipcMain.handle(IPC.UPDATER_GET_STATUS, () => {
    return getUpdateService().getStatus()
  })

  ipcMain.handle(IPC.UPDATER_CHECK_NOW, async () => {
    return await getUpdateService().checkNow()
  })

  ipcMain.handle(IPC.UPDATER_DOWNLOAD_NOW, async () => {
    return await getUpdateService().downloadNow()
  })

  ipcMain.handle(IPC.UPDATER_RESTART_TO_UPDATE, async () => {
    if (!options.onRestartToApplyUpdate) {
      return { success: false, error: 'Restart action is unavailable.' }
    }
    return await options.onRestartToApplyUpdate()
  })

  ipcMain.handle(IPC.UPDATER_DISMISS_BANNER, () => {
    return getUpdateService().dismissBanner()
  })

  // Create a new terminal
  ipcMain.handle(IPC.TERMINAL_CREATE, (_, id: string, options?: PtyOptions) => {
    return performanceTrace.timeSync('ipc.invoke', {
      channel: 'terminal:create',
      terminalId: id,
      cols: options?.cols ?? null,
      rows: options?.rows ?? null,
      cwdProvided: Boolean(options?.cwd)
    }, () => createTerminalProcess(id, options), 'ipc')
  })

  // Write data to terminal
  ipcMain.handle(IPC.TERMINAL_WRITE, async (_, id: string, data: string, traceContext?: TraceContext) => {
    // Git activity notification moved to ptyProcess.onData with 500ms throttle
    // (user keystrokes don't change git state; PTY output means command execution)
    if (typeof data === 'string') {
      maybeNotifyInteractiveInputForPayload(id, 'terminal:write', data)
      rootCauseDiagRuntime.onTerminalWrite(id, data)
    }
    const flowId = traceContext?.traceFlowId
    const includesEnter = data.includes('\r') || data.includes('\n')
    performanceTrace.markTaskInput(id, flowId, {
      inputKind: includesEnter ? 'execute' : 'input',
      ...performanceTrace.summarizeText('payload', data)
    })
    if (includesEnter) {
      performanceTrace.markTaskRunning(id, flowId, { reason: 'terminal-write-enter' })
    }
    if (flowId) {
      performanceTrace.recordFlowStep('ipc.terminal.write', flowId, {
        terminalId: id,
        includesEnter,
        ...performanceTrace.summarizeText('payload', data)
      }, 'ipc')
    }
    return await performanceTrace.timeAsync('ipc.invoke', {
      channel: 'terminal:write',
      terminalId: id,
      includesEnter,
      flowId,
      ...performanceTrace.summarizeText('payload', data)
    }, async () => await ptyManager.write(id, data), 'ipc')
  })

  // Verified manual "change working directory" (RC-3 fix): validates the
  // target, writes the cd + proof-OSC command, and resolves only after the
  // shell's own cwd report confirms the switch. The renderer persists the
  // cwd ONLY from a success result — no optimistic state anywhere.
  ipcMain.handle(IPC.TERMINAL_CHANGE_WORKDIR_VERIFIED, async (_, id: string, targetPath: string) => {
    if (typeof id !== 'string' || !id || typeof targetPath !== 'string' || !targetPath) {
      return { success: false, reason: 'target-not-found' }
    }
    // G1 hardening gate: a TUI holding the alternate screen would receive
    // the cd command as typed input + Enter (real side effect on the inner
    // program). Block up front instead of relying on verify-timeout to
    // paper over the injection. Decision logic + rationale live in
    // terminal-screen-mode.ts::shouldBlockChangeWorkdirForTui.
    if (shouldBlockChangeWorkdirForTui(terminalScreenModeStates.get(id))) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_CHANGE_WORKDIR_FAILED, {
        terminalId: id,
        reason: 'tui-active'
      }, { terminalId: id })
      return { success: false, reason: 'tui-active' }
    }
    return executeVerifiedChangeWorkDir(id, targetPath)
  })

  ipcMain.handle(IPC.TERMINAL_SEND_INPUT_SEQUENCE, async (_, id: string, payload: TerminalInputSequencePayload) => {
    if (typeof payload?.content === 'string') {
      maybeNotifyInteractiveInputForPayload(id, 'terminal:send-input-sequence', payload.content)
    }
    const flowId = payload.traceContext?.traceFlowId
    performanceTrace.markTaskInput(id, flowId, {
      inputKind: payload.kind,
      ...performanceTrace.summarizeText('payload', payload.content)
    })
    if (flowId) {
      performanceTrace.recordFlowStep('ipc.terminal.send_input_sequence', flowId, {
        terminalId: id,
        kind: payload.kind,
        ...performanceTrace.summarizeText('payload', payload.content)
      }, 'ipc')
    }
    if (payload.kind === 'raw') {
      const ok = await performanceTrace.timeAsync('ipc.invoke', {
        channel: 'terminal:send-input-sequence',
        terminalId: id,
        kind: payload.kind,
        flowId,
        ...performanceTrace.summarizeText('payload', payload.content)
      }, async () => await ptyManager.write(id, payload.content), 'ipc')
      return ok ? { ok: true } : { ok: false, phase: 'content' as const, error: 'pty write failed' }
    }

    // 'paste' kind — send content without Enter
    const bracketedPasteEnabled = terminalBracketedPasteState.get(id) ?? false
    const prepared = wrapBracketedPaste(prepareTextForPaste(payload.content), bracketedPasteEnabled)
    return await performanceTrace.timeAsync('ipc.invoke', {
      channel: 'terminal:send-input-sequence',
      terminalId: id,
      kind: payload.kind,
      bracketedPasteEnabled,
      flowId,
      ...performanceTrace.summarizeText('payload', payload.content)
    }, async () => await ptyManager.sendInputSequence(id, prepared), 'ipc')
  })

  ipcMain.handle(IPC.TERMINAL_GET_INPUT_CAPABILITIES, (_, id: string) => {
    return {
      bracketedPasteEnabled: terminalBracketedPasteState.get(id) ?? false,
      shellKind: ptyManager.getShellKind(id)
    }
  })

  // Toggle fast-path on the IPC data buffer for a terminal.
  // Called by the renderer when terminal visibility changes so that hidden
  // terminals don't generate high-rate unbatched IPC traffic.
  // The state is also persisted in terminalFastPathState so that it survives
  // the race where setVisibility fires before the buffer is created.
  ipcMain.on(IPC.TERMINAL_SET_BUFFER_FAST_PATH, (_, id: string, enabled: boolean) => {
    terminalFastPathState.set(id, enabled)
    const buf = terminalDataBuffers.get(id)
    if (buf) buf.setFastPathEnabled(enabled)
  })

  ipcMain.on(IPC.TERMINAL_SET_OUTPUT_VISIBILITY, (_, id: string, visible: boolean) => {
    terminalOutputVisibilityState.set(id, visible)
    const buf = terminalDataBuffers.get(id)
    if (buf) {
      buf.setVisible(visible)
      if (!visible) {
        enforceGlobalHiddenBufferBudget()
      }
    }
  })

  ipcMain.on(IPC.TERMINAL_NOTIFY_INTERACTIVE_INPUT, (_, id: string) => {
    setFocusedTerminalDataBuffer(id)
    const buf = terminalDataBuffers.get(id)
    if (buf) buf.notifyInteractiveInput()
  })

  // Resize terminal
  ipcMain.handle(IPC.TERMINAL_RESIZE, (_, id: string, cols: number, rows: number) => {
    rootCauseDiagRuntime.onTerminalResize(id, cols, rows)
    terminalDataBuffers.get(id)?.flushBeforeResize()
    return performanceTrace.timeSync('ipc.invoke', {
      channel: 'terminal:resize',
      terminalId: id,
      cols,
      rows
    }, () => ptyManager.resize(id, cols, rows), 'ipc')
  })

  // Dispose terminal
  ipcMain.handle(IPC.TERMINAL_DISPOSE, (_, id: string) => {
    const startUs = performanceTrace.nowUs()
    // Flush and dispose the data buffer
    const buf = terminalDataBuffers.get(id)
    if (buf) {
      buf.dispose()
      terminalDataBuffers.delete(id)
    }
    if (focusedTerminalDataBufferId === id) {
      focusedTerminalDataBufferId = null
    }
    terminalFastPathState.delete(id)
    terminalOutputVisibilityState.delete(id)
    terminalHiddenTrimLastTraceAt.delete(id)
    terminalBracketedPasteState.delete(id)
    terminalBracketedPasteCarry.delete(id)
    terminalOwners.delete(id)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'terminal-released', terminalId: id.slice(0, 128) })
    terminalScreenModeStates.delete(id)
    rootCauseDiagRuntime.onTerminalDispose(id)
    ipcDataCounters.delete(id)
    shellIntegrationLiveness.dispose(id)
    gitWatchManager?.unsubscribe(id)
    const result = ptyManager.dispose(id)
    performanceTrace.recordComplete('ipc.invoke', startUs, {
      channel: 'terminal:dispose',
      terminalId: id,
      result: result ? 'success' : 'not-found'
    }, 'ipc')
    return result
  })

  // Prompt storage handlers
  const promptStorage = getPromptStorage()

  // Load all prompts
  ipcMain.handle(IPC.PROMPT_LOAD, () => {
    return promptStorage.getAll()
  })

  // Save a prompt
  ipcMain.handle(IPC.PROMPT_SAVE, (_, prompt: Prompt) => {
    return promptStorage.save(prompt)
  })

  // Delete a prompt
  ipcMain.handle(IPC.PROMPT_DELETE, (_, id: string) => {
    return promptStorage.delete(id)
  })

  // Terminal config storage handlers
  const terminalConfigStorage = getTerminalConfigStorage()

  // Load terminal config
  ipcMain.handle(IPC.TERMINAL_CONFIG_LOAD, () => {
    return terminalConfigStorage.get()
  })

  // Save terminal config
  ipcMain.handle(IPC.TERMINAL_CONFIG_SAVE, (_, config: TerminalWindowConfig) => {
    return terminalConfigStorage.save(config)
  })

  // Update terminal config (partial)
  ipcMain.handle(IPC.TERMINAL_CONFIG_UPDATE, (_, partial: Partial<TerminalWindowConfig>) => {
    return terminalConfigStorage.update(partial)
  })

  // Dialog handlers
  ipcMain.handle(IPC.DIALOG_OPEN_DIRECTORY, async () => {
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, canceled: true }
      }
      return { success: true, path: result.filePaths[0] }
    } catch (error) {
      console.error('Failed to open directory dialog:', error)
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(IPC.DIALOG_OPEN_TEXT_FILE, async (_, payload?: {
    title?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => {
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: payload?.title || 'Open file',
        properties: ['openFile'],
        filters: payload?.filters?.length
          ? payload.filters
          : [{ name: 'JSON', extensions: ['json'] }, { name: 'Text', extensions: ['txt', 'md'] }]
      })
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, canceled: true }
      }
      const path = result.filePaths[0]
      const content = readFileSync(path, 'utf-8')
      return { success: true, path, content }
    } catch (error) {
      console.error('Failed to open text file:', error)
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(IPC.DIALOG_SAVE_TEXT_FILE, async (_, payload: { title?: string; defaultFileName?: string; content: string }) => {
    try {
      if (!payload || typeof payload.content !== 'string') {
        return { success: false, error: 'Invalid export content' }
      }

      const result = await dialog.showSaveDialog(mainWindow, {
        title: payload.title || 'Export file',
        defaultPath: payload.defaultFileName || 'onward-export.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true }
      }

      writeFileSync(result.filePath, payload.content, 'utf-8')
      return { success: true, path: result.filePath }
    } catch (error) {
      console.error('Failed to save text file:', error)
      return { success: false, error: String(error) }
    }
  })

  // Diagnostic bundle export — packages userData state files + trace
  // chunks into a ZIP. Pops the native Save As dialog so the user picks
  // the destination. `forceOutputPath` lets the autotest harness drive
  // the path deterministically (only honored when ONWARD_AUTOTEST=1, so
  // production cannot accidentally bypass the dialog).
  ipcMain.handle(
    IPC.FEEDBACK_EXPORT_DIAGNOSTIC_BUNDLE,
    async (_, payload?: { forceOutputPath?: string; expectedMarker?: { uuid: string; label?: string } }) => {
      try {
        const appInfo = getAppInfo()
        const userDataDir = app.getPath('userData')
        const now = new Date()
        // Internal metadata (bundle manifest, AGENT-GUIDE) stays UTC ISO
        // so cross-machine analysis is unambiguous. The filename uses
        // LOCAL wall-clock time per user request — the user thinks in
        // local time when they look at "what bundle did I just save".
        const isoTs = now.toISOString()
        const pad = (n: number) => n.toString().padStart(2, '0')
        const localStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
        const defaultName = `onward-diagnostic-${localStamp}.zip`

        let outputPath: string
        if (payload?.forceOutputPath && process.env.ONWARD_AUTOTEST === '1') {
          outputPath = payload.forceOutputPath
        } else {
          const result = await dialog.showSaveDialog(mainWindow, {
            title: 'Save diagnostic bundle',
            defaultPath: defaultName,
            filters: [{ name: 'ZIP', extensions: ['zip'] }]
          })
          if (result.canceled || !result.filePath) {
            return { success: false, canceled: true }
          }
          outputPath = result.filePath
        }

        // Flush app-state so the bundled JSON reflects the latest debounced
        // state (prompt height, editor drafts, terminal cwds). Telemetry
        // is append-only NDJSON; tail-partial lines are safe in the bundle.
        try {
          await getAppStateStorage().flush()
        } catch (error) {
          console.warn('[DiagnosticBundle] app-state flush failed (continuing):', String(error))
        }

        // Seal the active trace chunk: closeSync the current fd so the
        // existing chunks become static (safe to ZIP without racing
        // writeSync), and open a fresh chunk for subsequent writes. The
        // user-asked semantic — "stop the current capture, bundle what's
        // there, do NOT delete chunks". `rotate()` fsync+closes, runs
        // enforceBudget (the only deletion path, unchanged), then opens
        // the next chunk. Repeated bundle clicks each cut a fresh chunk
        // boundary; chunks captured between two clicks are independent.
        try {
          traceStore.rotate()
        } catch (error) {
          console.warn('[DiagnosticBundle] traceStore.rotate failed (continuing):', String(error))
        }

        // expectedMarker is honoured only in autotest mode — it drives the
        // verifier's V10 closed-loop check (autotest emits a marker via
        // debug:emit-bundle-marker, then expects it to round-trip into the
        // ZIP). Production builds must never receive this field; the
        // gate keeps the autotest plumbing fully out of the prod path.
        const expectedMarker = process.env.ONWARD_AUTOTEST === '1'
          ? payload?.expectedMarker
          : undefined

        const bundle = await createDiagnosticBundle({
          userDataDir,
          // Scan the trace store's ACTUAL directory, not the userData/traces
          // default. In autotest (and any ONWARD_REPO_ROOT-redirected) run the
          // store writes chunks to <repoRoot>/traces/perf, so the default
          // <userData>/traces is empty and the V10 bundle-marker (FB-DB-03) is
          // never found. getDir() == <userData>/traces in prod, so this is a
          // no-op there and a correctness fix under autotest.
          traceDir: traceStore.getDir() ?? undefined,
          outputPath,
          appInfo: {
            version: appInfo.version,
            buildChannel: appInfo.buildChannel,
            branch: appInfo.branch,
            tag: appInfo.tag,
            productName: appInfo.productName,
            electronVersion: process.versions.electron
          },
          timestamp: isoTs,
          expectedMarker,
          // Volume class per terminal cwd (2026-07 RC-2: network drives
          // explain git probe timeouts) — collected from the mirror router.
          terminalCwds: gitStateMirrorRouter.getAllTerminalCwds(),
          // With a stalled libuv threadpool the yazl/zlib zip path deadlocks
          // forever (2026-07-20 incident: "generate log" hung during the
          // exact failure it should have captured) — go straight to the
          // synchronous directory delivery. In zip mode the bundle also
          // self-downgrades on archive timeout.
          archiveMode: isThreadpoolStalled() ? 'sync-directory' : 'zip'
        })

        if (bundle.archiveMode === 'sync-directory') {
          performanceTrace.record(PERF_TRACE_EVENT.MAIN_DIAGNOSTIC_BUNDLE_SYNC_FALLBACK, {
            requestedByStalledPool: isThreadpoolStalled(),
            success: bundle.success,
            bytes: bundle.bytes ?? 0
          })
        }

        return bundle
      } catch (error) {
        console.error('Failed to generate diagnostic bundle:', error)
        return { success: false, error: String(error) }
      }
    }
  )

  // Shell handlers
  ipcMain.handle(IPC.SHELL_OPEN_PATH, async (_, targetPath: string) => {
    const startedAt = Date.now()
    const trace = (result: 'success' | 'error' | 'stubbed', error?: string) => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_SHELL_OPEN_PATH, {
        targetPath: typeof targetPath === 'string' ? targetPath.slice(0, 256) : String(targetPath),
        result,
        ...(error ? { error: error.slice(0, 256) } : {}),
        durationMs: Date.now() - startedAt
      })
    }
    try {
      if (typeof targetPath !== 'string' || !isAbsolute(targetPath)) {
        trace('error', 'Path must be absolute')
        return { success: false, error: 'Path must be absolute' }
      }
      if (!existsSync(targetPath)) {
        trace('error', 'Path does not exist')
        return { success: false, error: 'Path does not exist' }
      }
      if (process.env.ONWARD_AUTOTEST === '1') {
        shellDebugLastOpenedPath = targetPath
        trace('stubbed')
        return { success: true }
      }
      const result = await shell.openPath(targetPath)
      if (result) {
        trace('error', result)
        return { success: false, error: result }
      }
      trace('success')
      return { success: true }
    } catch (error) {
      console.error('Failed to open path:', error)
      trace('error', String(error))
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(IPC.SHELL_SHOW_ITEM_IN_FOLDER, async (_, targetPath: string) => {
    const startedAt = Date.now()
    const trace = (result: 'success' | 'error' | 'stubbed', error?: string) => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_SHELL_SHOW_ITEM_IN_FOLDER, {
        targetPath: typeof targetPath === 'string' ? targetPath.slice(0, 256) : String(targetPath),
        result,
        ...(error ? { error: error.slice(0, 256) } : {}),
        durationMs: Date.now() - startedAt
      })
    }
    try {
      if (typeof targetPath !== 'string' || !isAbsolute(targetPath)) {
        trace('error', 'Path must be absolute')
        return { success: false, error: 'Path must be absolute' }
      }
      // showItemInFolder is void/fire-and-forget, so the existence check is
      // the only failure signal we can surface to the renderer. lstat (not
      // existsSync) so a dangling symlink — which the file manager CAN still
      // select — passes the gate; open-default keeps follow-symlink semantics.
      let revealTargetExists = false
      try {
        lstatSync(targetPath)
        revealTargetExists = true
      } catch {
        revealTargetExists = false
      }
      if (!revealTargetExists) {
        trace('error', 'Path does not exist')
        return { success: false, error: 'Path does not exist' }
      }
      if (process.env.ONWARD_AUTOTEST === '1') {
        shellDebugLastRevealedPath = targetPath
        trace('stubbed')
        return { success: true }
      }
      shell.showItemInFolder(targetPath)
      trace('success')
      return { success: true }
    } catch (error) {
      console.error('Failed to show item in folder:', error)
      trace('error', String(error))
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(IPC.SHELL_OPEN_EXTERNAL, async (_, url: string) => {
    if (process.env.ONWARD_AUTOTEST === '1') {
      // Autotest: never raise the confirm dialog or launch a real handler —
      // record the request so tests can assert the routing.
      shellDebugLastExternalUrl = typeof url === 'string' ? url : null
      return { success: true }
    }
    const result = await openExternalUrlWithConfirm(mainWindow, url)
    if (!result.success && result.error && !result.canceled && !result.blocked) {
      console.error('Failed to open external url:', result.error)
    }
    return result
  })

  ipcMain.handle(IPC.CLIPBOARD_WRITE_TEXT, async (_, text: string) => {
    clipboard.writeText(text)
    return true
  })

  ipcMain.handle(IPC.CLIPBOARD_READ_TEXT, async () => {
    return clipboard.readText()
  })
  ipcMain.handle(IPC.CLIPBOARD_READ_TERMINAL, () => {
    const started = performance.now()
    try {
      const payload = terminalClipboardPayload(clipboard.availableFormats(), () => clipboard.readText())
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_CLIPBOARD, { kind: payload.kind, durationMs: performance.now() - started })
      return payload
    } catch {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_CLIPBOARD, { kind: 'unavailable', durationMs: performance.now() - started })
      return { kind: 'unavailable' }
    }
  })

  ipcMain.handle(
    IPC.CLIPBOARD_PASTE_PROMPT,
    (_, batchId: string, nextIndex: number, options?: PastePromptClipboardOptions) => {
      return pastePromptClipboard(batchId, nextIndex, undefined, options)
    }
  )

  ipcMain.handle(
    IPC.PROMPT_IMAGE_REMOVE,
    (_, batchId: string, removedIndex: number, currentAttachments: PromptImageAttachment[]) => {
      return removePromptImageFromBatchOnDisk(batchId, removedIndex, currentAttachments)
    }
  )

  ipcMain.handle(
    IPC.PROMPT_IMAGE_CLONE_BATCH,
    (_, sourceBatchId: string, targetBatchId: string, sourceAttachments: PromptImageAttachment[]) => {
      return clonePromptImageBatchOnDisk(sourceBatchId, targetBatchId, sourceAttachments)
    }
  )

  ipcMain.handle(IPC.PROMPT_IMAGE_GC, (_, options?: { gracePeriodMs?: number }) => {
    const state = getAppStateStorage().get()
    return gcUnreferencedPromptImageBatches(state, {
      gracePeriodMs: typeof options?.gracePeriodMs === 'number' ? options.gracePeriodMs : undefined
    })
  })

  ipcMain.handle(IPC.PROMPT_IMAGE_READ_TEXT_PREVIEW, (_, filePath: string, maxBytes?: number) => {
    return readPromptAttachmentTextPreview(filePath, undefined, maxBytes)
  })

  browserViewManager.init(mainWindow)

  ipcMain.handle(IPC.HTML_PREVIEW_CREATE_SESSION, (_, rootPath: string, filePath: string, reloadKey: number) => {
    return htmlPreviewProtocolManager.createSession(rootPath, filePath, reloadKey)
  })

  ipcMain.handle(IPC.HTML_PREVIEW_RELEASE_SESSION, (_, sessionId: string) => {
    return htmlPreviewProtocolManager.releaseSession(sessionId)
  })

  ipcMain.handle(IPC.HTML_PREVIEW_VALIDATE_NAVIGATION, (_, sessionId: string, url: string) => {
    return htmlPreviewProtocolManager.validateNavigation(sessionId, url)
  })

  ipcMain.handle(IPC.HTML_PREVIEW_CLASSIFY_NAVIGATION, (_, sessionId: string, url: string) => {
    const classification = htmlPreviewProtocolManager.classifyNavigation(sessionId, url)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_HTML_PREVIEW_LINK_CLASSIFIED, {
      ph: 'i',
      kind: classification.kind,
      ext: classification.kind === 'project-file' || classification.kind === 'in-frame'
        ? (classification.filePath.split('.').pop() ?? '').slice(0, 16)
        : null
    })
    return classification
  })

  ipcMain.handle(IPC.BROWSER_CREATE, (_, id: string, url?: string, options?: Parameters<typeof browserViewManager.create>[2]) => {
    return browserViewManager.create(id, url, options)
  })

  ipcMain.handle(IPC.BROWSER_DESTROY, (_, id: string) => {
    return browserViewManager.destroy(id)
  })

  ipcMain.handle(IPC.BROWSER_NAVIGATE, (_, id: string, url: string) => {
    return browserViewManager.navigate(id, url)
  })

  ipcMain.handle(IPC.BROWSER_GO_BACK, (_, id: string) => {
    return browserViewManager.goBack(id)
  })

  ipcMain.handle(IPC.BROWSER_GO_FORWARD, (_, id: string) => {
    return browserViewManager.goForward(id)
  })

  ipcMain.handle(IPC.BROWSER_RELOAD, (_, id: string, options?: { ignoreCache?: boolean }) => {
    return browserViewManager.reload(id, options)
  })

  ipcMain.handle(IPC.BROWSER_STOP, (_, id: string) => {
    return browserViewManager.stop(id)
  })

  ipcMain.handle(IPC.BROWSER_EVALUATE_FOR_TEST, (_, id: string, script: string) => {
    return browserViewManager.evaluateForTest(id, script)
  })

  ipcMain.handle(IPC.BROWSER_GET_ZOOM_FACTOR, (_, id: string) => {
    return browserViewManager.getZoomFactor(id)
  })

  ipcMain.handle(IPC.BROWSER_SET_ZOOM_FACTOR, (_, id: string, zoomFactor: number) => {
    return browserViewManager.setZoomFactor(id, zoomFactor)
  })

  ipcMain.handle(IPC.BROWSER_GET_SCROLL_STATE, (_, id: string) => {
    return browserViewManager.getScrollState(id)
  })

  ipcMain.handle(IPC.BROWSER_RESTORE_SCROLL_STATE, (_, id: string, state: Parameters<typeof browserViewManager.restoreScrollState>[1]) => {
    return browserViewManager.restoreScrollState(id, state)
  })

  ipcMain.handle(IPC.BROWSER_FIND_IN_PAGE, (_, id: string, text: string, options?: Parameters<typeof browserViewManager.findInPage>[2]) => {
    return browserViewManager.findInPage(id, text, options)
  })

  ipcMain.handle(IPC.BROWSER_STOP_FIND_IN_PAGE, (_, id: string, action?: Parameters<typeof browserViewManager.stopFindInPage>[1]) => {
    return browserViewManager.stopFindInPage(id, action)
  })

  ipcMain.handle(IPC.BROWSER_SET_BOUNDS, (_, id: string, rect: { x: number; y: number; width: number; height: number }) => {
    return browserViewManager.setBounds(id, rect)
  })

  ipcMain.handle(IPC.BROWSER_SHOW, (_, id: string) => {
    return browserViewManager.show(id)
  })

  ipcMain.handle(IPC.BROWSER_HIDE, (_, id: string) => {
    return browserViewManager.hide(id)
  })

  ipcMain.handle(IPC.BROWSER_GET_NAV_STATE, (_, id: string) => {
    return browserViewManager.getNavState(id)
  })

  ipcMain.handle(IPC.BROWSER_CLEAR_COOKIES, (_, maxAge?: number) => {
    return browserViewManager.clearCookies(maxAge)
  })

  ipcMain.handle(IPC.BROWSER_SET_REMEMBER_COOKIES, (_, rememberCookies: boolean) => {
    return browserViewManager.setRememberCookies(rememberCookies)
  })

  ipcMain.handle(
    IPC.BROWSER_SHOW_AUTO_REFRESH_MENU,
    (
      _,
      options: { currentIntervalMs: number | null; labels: { off: string; items: Array<{ ms: number; label: string }> } }
    ) => {
      return new Promise<{ intervalMs: number | null } | null>((resolve) => {
        const { currentIntervalMs, labels } = options
        const items: Electron.MenuItemConstructorOptions[] = [
          {
            label: labels.off,
            type: 'radio',
            checked: currentIntervalMs == null,
            click: () => resolve({ intervalMs: null })
          },
          { type: 'separator' },
          ...labels.items.map((item) => ({
            label: item.label,
            type: 'radio' as const,
            checked: currentIntervalMs === item.ms,
            click: () => resolve({ intervalMs: item.ms })
          }))
        ]
        const menu = Menu.buildFromTemplate(items)
        menu.popup({
          window: mainWindow,
          callback: () => resolve(null)
        })
      })
    }
  )

  ipcMain.handle(
    IPC.BROWSER_SHOW_COOKIE_MENU,
    (_, options: { rememberCookies: boolean; labels: { remember: string; clearDay: string; clearWeek: string; clearAll: string } }) => {
      return new Promise<{ action: string; rememberCookies?: boolean } | null>((resolve) => {
        const { rememberCookies, labels } = options
        const items: Electron.MenuItemConstructorOptions[] = [
          {
            label: labels.remember,
            type: 'checkbox',
            checked: rememberCookies,
            click: () => resolve({ action: 'toggleRemember', rememberCookies: !rememberCookies })
          }
        ]

        if (rememberCookies) {
          items.push(
            { type: 'separator' },
            { label: labels.clearDay, click: () => resolve({ action: 'clear', rememberCookies: undefined }) },
            { label: labels.clearWeek, click: () => resolve({ action: 'clearWeek', rememberCookies: undefined }) },
            { type: 'separator' },
            { label: labels.clearAll, click: () => resolve({ action: 'clearAll', rememberCookies: undefined }) }
          )
        }

        const menu = Menu.buildFromTemplate(items)
        menu.popup({
          window: mainWindow,
          callback: () => resolve(null)
        })
      })
    }
  )

  // Command preset storage handlers
  const commandPresetStorage = getCommandPresetStorage()

  // Load all command presets
  ipcMain.handle(IPC.COMMAND_PRESET_LOAD, () => {
    return commandPresetStorage.getAll()
  })

  // Save a command preset
  ipcMain.handle(IPC.COMMAND_PRESET_SAVE, (_, preset: CommandPreset) => {
    return commandPresetStorage.save(preset)
  })

  // Delete a command preset
  ipcMain.handle(IPC.COMMAND_PRESET_DELETE, (_, id: string) => {
    return commandPresetStorage.delete(id)
  })

  // Coding Agent configuration storage
  const codingAgentConfigStorage = getCodingAgentConfigStorage()

  ipcMain.handle(IPC.CODING_AGENT_CONFIG_LOAD, (_, command?: string) => {
    return codingAgentConfigStorage.get(command)
  })

  ipcMain.handle(IPC.CODING_AGENT_CONFIG_SAVE, (_, config: CodingAgentConfigInput) => {
    return codingAgentConfigStorage.save(config)
  })

  ipcMain.handle(IPC.CODING_AGENT_CONFIG_UPDATE, (_, id: string, config: CodingAgentConfigInput) => {
    return codingAgentConfigStorage.update(id, config)
  })

  ipcMain.handle(IPC.CODING_AGENT_CONFIG_DELETE, (_, id: string) => {
    return codingAgentConfigStorage.delete(id)
  })

  ipcMain.handle(IPC.CODING_AGENT_PREPARE, async (_, command: string, executablePath?: string) => {
    const info = await performanceTrace.timeAsync('coding_agent.prepare', {
      commandKind: executablePath ? 'absolute-path' : 'path-lookup',
      executablePathProvided: Boolean(executablePath)
    }, async () => await getCodingAgentRuntimeInfo(command || '', executablePath || undefined), 'coding-agent')
    if (!info.success) {
      return { success: false, error: info.error }
    }
    return { success: true }
  })

  ipcMain.handle(IPC.CODING_AGENT_LAUNCH, async (_, payload: { terminalId: string; config: CodingAgentConfigInput; cols?: number; rows?: number }) => {
    const startUs = performanceTrace.nowUs()
    const terminalId = payload?.terminalId
    if (!terminalId) {
      performanceTrace.recordComplete('coding_agent.launch', startUs, { result: 'error', reason: 'missing-terminal-id' }, 'coding-agent')
      return { success: false, error: 'Terminal ID missing' }
    }

    const config = payload.config
    if (!config || !config.command) {
      performanceTrace.recordComplete('coding_agent.launch', startUs, { terminalId, result: 'error', reason: 'missing-config' }, 'coding-agent')
      return { success: false, error: 'Agent configuration missing' }
    }
    const flowId = performanceTrace.createFlowId('coding-agent')
    performanceTrace.recordFlowStart('coding_agent.launch', flowId, {
      terminalId,
      commandKind: config.executablePath ? 'absolute-path' : 'path-lookup'
    }, 'coding-agent')
    performanceTrace.markTaskRunning(terminalId, flowId, { reason: 'coding-agent-launch' })

    const runtimeInfo = await getCodingAgentRuntimeInfo(config.command, config.executablePath || undefined)
    if (!runtimeInfo.success || !runtimeInfo.executablePath) {
      performanceTrace.recordComplete('coding_agent.launch', startUs, {
        terminalId,
        commandKind: config.executablePath ? 'absolute-path' : 'path-lookup',
        result: 'error',
        reason: 'runtime-unavailable'
      }, 'coding-agent')
      performanceTrace.recordFlowEnd('coding_agent.launch.error', flowId, {
        terminalId,
        reason: 'runtime-unavailable'
      }, 'coding-agent')
      return { success: false, error: runtimeInfo.error || 'Agent not ready' }
    }

    const cwd = await getTerminalCwd(terminalId)
    const cols = payload.cols || 80
    const rows = payload.rows || 24
    const restartCwd = cwd || process.env.HOME || process.cwd()

    // Build environment: isolate inherited host terminal / IDE / agent flags, then
    // merge user-specified environment variables so explicit overrides still win.
    const userEnvVars = Array.isArray(config.envVars) ? config.envVars : []
    const envReport = sanitizeTerminalEnvWithReport(process.env, { termProgramVersion: app.getVersion() })
    const env = applyTerminalUserEnvVars(envReport.env, userEnvVars)
    const userOverrideCount = userEnvVars.filter((entry) => Boolean((entry?.key || '').trim().replace(/^['"]|['"]$/g, ''))).length
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_ENV_SANITIZED, {
      terminalId,
      source: 'coding-agent',
      strippedCount: envReport.strippedCount,
      termNormalized: envReport.termNormalized,
      termProgram: envReport.termProgram,
      userOverrideCount
    })

    // Parse user-provided extra arguments with shell-aware quoting
    const extraArgs: string[] = []
    const rawArgs = (config.extraArgs || '').trim()
    if (rawArgs) {
      // Match: "quoted string", 'quoted string', or unquoted-token
      const tokens = rawArgs.match(/(?:"[^"]*"|'[^']*'|\S+)/g) || []
      for (const token of tokens) {
        // Strip surrounding quotes
        if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
          extraArgs.push(token.slice(1, -1))
        } else {
          extraArgs.push(token)
        }
      }
    }

    // Save cwd so the renderer's restartShell can restore it after agent exit
    agentRestartCwdMap.set(terminalId, restartCwd)

    // Dispose the previous terminal buffer discarding any pending dead-PTY
    // bytes so stale output never flushes into the reused session after the
    // replacement agent PTY spawns.
    const buf = terminalDataBuffers.get(terminalId)
    if (buf) {
      buf.dispose({ discardPending: true })
      terminalDataBuffers.delete(terminalId)
    }
    ipcDataCounters.delete(terminalId)
    gitWatchManager?.unsubscribe(terminalId)
    ptyManager.dispose(terminalId)

    // Spawn the agent; on exit the renderer's global exit handler will prompt restart
    const result = createTerminalProcess(terminalId, {
      cols,
      rows,
      cwd: restartCwd,
      env,
      command: runtimeInfo.executablePath,
      args: extraArgs
    })
    performanceTrace.recordComplete('coding_agent.launch', startUs, {
      terminalId,
      commandKind: config.executablePath ? 'absolute-path' : 'path-lookup',
      argsCount: extraArgs.length,
      envVarCount: userEnvVars.length,
      result: result.success ? 'success' : 'error'
    }, 'coding-agent')
    if (result.success) {
      performanceTrace.recordFlowStep('coding_agent.pty.spawned', flowId, { terminalId }, 'coding-agent')
    } else {
      performanceTrace.recordFlowEnd('coding_agent.launch.error', flowId, { terminalId }, 'coding-agent')
    }
    return result
  })

  // App state storage handlers
  const appStateStorage = getAppStateStorage()

  // Load app state
  ipcMain.handle(IPC.APP_STATE_LOAD, () => {
    log('[IPC] app-state:load')
    return appStateStorage.get()
  })

  // Save app state
  ipcMain.handle(IPC.APP_STATE_SAVE, (_, state: AppState) => {
    return appStateStorage.save(state)
  })
  ipcMain.handle(IPC.APP_STATE_SAVE_PATCH, (_, patch: Partial<AppState>) => {
    return appStateStorage.savePatch(patch)
  })
  ipcMain.handle(IPC.APP_STATE_FLUSH, () => {
    return appStateStorage.flush()
  })

  // Git handlers
  // Check if Git is installed
  ipcMain.handle(IPC.GIT_CHECK_INSTALLED, async () => {
    return await gitIpcWorkerClient.checkInstalled()
  })

  // Resolve git repo root for a given path
  ipcMain.handle(IPC.GIT_RESOLVE_REPO_ROOT, async (_, cwd: string) => {
    return await gitIpcWorkerClient.resolveRepoRoot(cwd)
  })

  // Get Git diff for a directory
  ipcMain.handle(IPC.GIT_GET_DIFF, async (_, cwd: string, options?: { scope?: 'root-only' | 'full'; force?: boolean }) => {
    // G3 foreground yield: while this user-visible load runs, the mirror
    // worker defers the same repo's background status recomputes so their
    // git spawns stop competing for the EDR process-creation lane.
    gitStateMirrorRouter.setForegroundBusy(cwd, true)
    let result: Awaited<ReturnType<typeof gitIpcWorkerClient.getDiff>>
    try {
      result = await gitIpcWorkerClient.getDiff(cwd, options)
    } finally {
      gitStateMirrorRouter.setForegroundBusy(cwd, false)
    }
    // Register the resolved repo root with the invalidation bus for debug
    // health / LRU visibility. No watcher starts here; the GitStateMirror
    // Worker is the only FS-event authority. `result.cwd` falls back to the
    // input cwd when the path is not a git repo.
    if (result?.cwd) {
      gitDiffCacheInvalidator.registerWatch(result.cwd)
      if (options?.force) {
        invalidateContentCacheForProject(result.cwd, 'invalidated-refresh')
      }
      // Cold-start prefetch: the GitStateMirror's mirror-update is the
      // primary trigger, but the very first `getDiff` call after launch
      // happens before the mirror has emitted anything. Kick the scheduler
      // here so the user's first click on a file already finds a warm cache.
      // Idempotent: the scheduler debounces internally.
      gitDiffPrecomputeScheduler.onProjectInvalidated(result.cwd)
    } else {
      gitDiffCacheInvalidator.registerWatch(cwd)
      if (options?.force) {
        invalidateContentCacheForProject(cwd, 'invalidated-refresh')
      }
    }
    return result
  })

  // Get Git history list
  ipcMain.handle(IPC.GIT_GET_HISTORY, async (_, cwd: string, options?: { limit?: number; skip?: number }) => {
    // Inject branchOid + refsDigest from the GitStateMirror snapshot (no extra git
    // spawn) as the L8 list cache's two freshness keys: a new commit moves
    // branchOid; a ref-only move (push/fetch advancing origin/<branch> with HEAD
    // unchanged) moves refsDigest. Both structurally miss → fresh recompute, so a
    // prewarmed first page is a HIT and the `%D` decorations never go stale.
    // Resolve canonical `repoRoot` via pure-FS discovery so `<linkfile>` aliases
    // and subdirs look up the owning repository's mirror snapshot cleanly.
    let snapshot = gitStateMirrorRouter.getLatest(cwd)
    if (!snapshot || !snapshot.branchOid || !snapshot.refsDigest) {
      try {
        const discovered = await discoverGitRepoFs(cwd)
        if (discovered.ok && discovered.isRepo) {
          const canonicalSnap = gitStateMirrorRouter.getLatestForRepoRoot(discovered.repoRoot)
          if (canonicalSnap && (!snapshot || canonicalSnap.capturedAt >= snapshot.capturedAt)) {
            snapshot = canonicalSnap
          }
        }
      } catch {
        // Keep direct snapshot lookup on discovery failure.
      }
    }
    return await gitIpcWorkerClient.getHistory(cwd, options?.limit, options?.skip, snapshot?.branchOid, snapshot?.refsDigest)
  })

  // Get Git history diff (range + file)
  ipcMain.handle(IPC.GIT_GET_HISTORY_DIFF, async (_, cwd: string, options: GitHistoryDiffOptions) => {
    return await gitIpcWorkerClient.getHistoryDiff(cwd, options)
  })

  ipcMain.handle(IPC.GIT_GET_HISTORY_FILE_CONTENT, async (_, cwd: string, options: GitHistoryFileContentOptions) => {
    return await gitIpcWorkerClient.getHistoryFileContent(cwd, options)
  })

  // Get Git file content for diff view. Goes through the per-project content
  // cache so repeat clicks (and clicks on files the precompute scheduler has
  // already fetched) return in microseconds without touching the worker.
  ipcMain.handle(IPC.GIT_GET_FILE_CONTENT, async (
    _,
    cwd: string,
    file: Pick<GitFileStatus, 'filename' | 'status' | 'originalFilename' | 'changeType' | 'isSubmoduleEntry'>,
    repoRoot?: string,
    options?: GitFileContentRequestOptions
  ) => {
    const startedAt = Date.now()
    try {
      const result = await fetchFileContentWithCache({ cwd, file, repoRoot, options })
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_GIT_GET_FILE_CONTENT, {
        cwd,
        repoRoot,
        filename: file.filename,
        status: file.status,
        changeType: file.changeType,
        cacheState: result.cacheInfo?.state ?? 'unknown',
        cacheMissReason: result.cacheInfo?.missReason ?? null,
        cacheSource: result.cacheInfo?.source ?? null,
        result: result.success ? 'success' : 'error',
        durationMs: Date.now() - startedAt
      })
      return result
    } catch (error) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_GIT_GET_FILE_CONTENT, {
        cwd,
        repoRoot,
        filename: file.filename,
        status: file.status,
        changeType: file.changeType,
        cacheState: 'miss',
        cacheMissReason: 'worker-error',
        result: 'exception',
        error: String(error),
        durationMs: Date.now() - startedAt
      })
      throw error
    }
  })

  // Save file content to workspace
  // Mutating IPCs (stage / unstage / discard / save / index update) all
  // change the git working tree or index in ways that the renderer-facing
  // diff view depends on. The Mirror Worker observes both worktree and
  // selected .git paths, but mutation IPCs already know the affected project.
  // Wipe the project bucket explicitly after every successful mutation so the
  // next click refetches fresh without waiting for the async mirror delta.
  ipcMain.handle(IPC.GIT_SAVE_FILE_CONTENT, async (_, cwd: string, filename: string, content: string) => {
    const result = await gitIpcWorkerClient.saveFileContent(cwd, filename, content)
    if (result.success) await invalidateGitDiffAfterGitMutation(cwd, undefined, [filename])
    return result
  })

  ipcMain.handle(IPC.GIT_STAGE_FILE, async (_, cwd: string, filename: string, repoRoot?: string) => {
    const result = await gitIpcWorkerClient.stageFile(cwd, filename, repoRoot)
    if (result.success) await invalidateGitDiffAfterGitMutation(cwd, repoRoot, [filename])
    return result
  })

  ipcMain.handle(IPC.GIT_UNSTAGE_FILE, async (_, cwd: string, filename: string, repoRoot?: string) => {
    const result = await gitIpcWorkerClient.unstageFile(cwd, filename, repoRoot)
    if (result.success) await invalidateGitDiffAfterGitMutation(cwd, repoRoot, [filename])
    return result
  })

  ipcMain.handle(IPC.GIT_DISCARD_FILE, async (_, cwd: string, file: Pick<GitFileStatus, 'filename' | 'changeType' | 'status' | 'isSubmoduleEntry'>, repoRoot?: string) => {
    const result = await gitIpcWorkerClient.discardFile(cwd, file, repoRoot)
    // Submodule discards mutate a nested tree we cannot enumerate — keep the
    // conservative whole-bucket wipe for those.
    if (result.success) {
      await invalidateGitDiffAfterGitMutation(cwd, repoRoot, file.isSubmoduleEntry ? undefined : [file.filename])
    }
    return result
  })

  ipcMain.handle(IPC.GIT_GET_SUBMODULES, async (_, cwd: string) => {
    return await gitIpcWorkerClient.getSubmodules(cwd)
  })

  ipcMain.handle(IPC.GIT_UPDATE_INDEX_CONTENT, async (_, cwd: string, filename: string, content: string) => {
    const result = await gitIpcWorkerClient.updateIndexContent(cwd, filename, content)
    if (result.success) await invalidateGitDiffAfterGitMutation(cwd, undefined, [filename])
    return result
  })

  ipcMain.handle(IPC.GIT_TRUST_SAFE_DIRECTORY, async (_, target: string) => {
    const result = await gitIpcWorkerClient.trustSafeDirectory(typeof target === 'string' ? target : '')
    if (result.success && result.target) {
      clearGitMetaCache()
      gitStateMirrorRouter.revalidateTrustedTarget(result.target, 'safe-directory-trusted')
    }
    return result
  })

  // Get terminal's current working directory
  ipcMain.handle(IPC.GIT_GET_TERMINAL_CWD, async (_, terminalId: string) => {
    return await getTerminalCwd(terminalId)
  })

  // Get terminal's cwd + git branch. Prefer live GitStateMirror snapshot (0
  // spawns) when the terminal is already tracked, falling back to the legacy
  // `getTerminalGitInfo` CLI probe only on cold miss or inconclusive probe.
  ipcMain.handle(IPC.GIT_GET_TERMINAL_INFO, async (_, terminalId: string) => {
    const trackedCwd = gitStateMirrorRouter.getTerminalCwd(terminalId)
    if (trackedCwd) {
      const fromMirror = resolveTerminalGitInfoFromMirrorSnapshot(
        gitStateMirrorRouter.getLatest(trackedCwd),
        trackedCwd
      )
      if (fromMirror) return fromMirror
    }
    return await getTerminalGitInfo(terminalId)
  })
  ipcMain.handle(IPC.GIT_SUBSCRIBE_TERMINAL_INFO, async (_event, terminalId: string) => {
    await gitWatchManager?.subscribe(terminalId)
    return { success: true }
  })
  ipcMain.handle(IPC.GIT_UNSUBSCRIBE_TERMINAL_INFO, async (_event, terminalId: string) => {
    gitWatchManager?.unsubscribe(terminalId)
    return { success: true }
  })
  // NOTIFY_TERMINAL_ACTIVITY / NOTIFY_TERMINAL_FOCUS were polling-era
  // boost hints. The event-driven bridge no longer needs them — kept as
  // no-op IPC handlers so old renderer builds don't error on unhandled
  // invoke. They will be removed once renderer code stops calling them.
  ipcMain.handle(IPC.GIT_NOTIFY_TERMINAL_ACTIVITY, async (_event, _terminalId: string) => {
    return { success: true }
  })
  ipcMain.handle(IPC.GIT_NOTIFY_TERMINAL_FOCUS, async (_event, terminalId: string) => {
    setFocusedTerminalDataBuffer(typeof terminalId === 'string' && terminalId ? terminalId : null)
    // Drive the GitStateMirror reconcile heartbeat's focused repo (1 s cadence).
    gitWatchManager?.notifyFocus(terminalId)
    return { success: true }
  })
  ipcMain.handle(IPC.GIT_NOTIFY_TERMINAL_GIT_UPDATE, async (_event, terminalId: string) => {
    gitWatchManager?.notifyTerminalGitUpdate(terminalId)
    return { success: true }
  })
  // Watcher-independent freshness (2026-07-05): a completed terminal git command
  // that mutates state (commit/checkout/pull/init/…) reconciles the terminal's
  // cwd even when the FS watcher dropped the `.git` write.
  ipcMain.handle(IPC.GIT_NOTIFY_TERMINAL_GIT_COMMAND, async (
    _event,
    payload: { terminalId: string; subcommand: string; createsRepo: boolean }
  ) => {
    if (!payload || typeof payload.terminalId !== 'string') return { success: false }
    gitWatchManager?.notifyTerminalGitCommand(
      payload.terminalId,
      typeof payload.subcommand === 'string' ? payload.subcommand : '',
      Boolean(payload.createsRepo)
    )
    return { success: true }
  })
  // Git Diff revalidate-on-open: re-check the cwd's mirror state (no generation
  // bump) so a watcher-missed commit/edit self-heals when the panel opens.
  ipcMain.handle(IPC.GIT_STATE_MIRROR_REVALIDATE, async (_event, cwd: string) => {
    if (typeof cwd !== 'string' || !cwd) return { success: false }
    gitStateMirrorRouter.revalidateCwd(cwd, 'diff-open')
    return { success: true }
  })

  // Background diff cache warming — pre-compute diff so opening the panel is instant
  ipcMain.handle(IPC.GIT_WARM_DIFF_CACHE, async (_, cwd: string) => {
    // A cache WARM must never throw. It is fire-and-forget by construction —
    // the renderer schedules it on a 2 s debounce and nothing waits on the
    // answer — so the only thing a throw accomplishes is Electron logging
    // "Error occurred in handler for 'git:warm-diff-cache'", which the
    // autotest runtime-error guard (AT-RT-no-runtime-errors) counts as a
    // defect. A debounced warm can outlive the window it was scheduled in and
    // land after quit disposed the git IPC worker; losing it costs nothing but
    // one cold compute on the next open.
    let result: { success: boolean } | undefined
    try {
      result = await gitIpcWorkerClient.warmDiffCache(cwd)
    } catch (error) {
      console.log('[GitWarmDiffCache] skipped:', String(error))
      return { success: false }
    }
    // warmDiffCache only warms the LIST caches (request + single-repo) inside
    // the worker. Also kick the per-file content precompute so the user's FIRST
    // click lands on a warm body cache instead of a cold `git show`/`cat-file`
    // (multi-second on EDR-throttled Windows). The scheduler debounces and runs
    // in the low-priority lane, so this is safe to fire on every warm.
    if (result?.success && cwd) {
      gitDiffPrecomputeScheduler.onProjectInvalidated(cwd)
    }
    return result
  })

  ipcMain.handle(IPC.OUTLINE_PARSE_SYMBOLS, async (
    _,
    filePath: string,
    content: string,
    options?: { requestKey?: string | null; maxSymbols?: number }
  ) => {
    const startedAt = performance.now()
    const safePath = typeof filePath === 'string' ? filePath : ''
    const safeContent = typeof content === 'string' ? content : ''
    const result = await outlineWorkerClient.parseSymbols({
      filePath: safePath,
      content: safeContent,
      requestKey: options?.requestKey,
      maxSymbols: options?.maxSymbols
    })
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_OUTLINE_PARSE, {
      lang: result.language ?? 'unsupported',
      supported: result.supported,
      ok: !result.error,
      symbolCount: result.keptCount,
      truncated: result.truncated,
      ...(result.superseded ? { superseded: true } : {}),
      durationMs: +(performance.now() - startedAt).toFixed(1)
    })
    return result
  })

  // Project editor handlers
  ipcMain.handle(IPC.PROJECT_LIST_DIRECTORY, async (_, root: string, path: string) => {
    return await projectFsWorkerClient.listDirectory(root, path)
  })

  ipcMain.handle(IPC.PROJECT_BUILD_FILE_INDEX, async (_, root: string) => {
    const startMs = Date.now()
    const result = await projectFsWorkerClient.buildFileIndex(root)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_FILE_INDEX_BUILD, {
      fileCount: Array.isArray(result) ? result.length : 0,
      durationMs: Date.now() - startMs
    })
    return result
  })

  ipcMain.handle(IPC.PROJECT_INVALIDATE_FILE_INDEX, async (_, root: string) => {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_FILE_INDEX_UPDATE, { reason: 'invalidate' })
    return await projectFsWorkerClient.invalidateFileIndex(root)
  })

  ipcMain.handle(IPC.PROJECT_SEARCH_FILENAMES, async (_, root: string, query: string, limit?: number) => {
    return await projectFsWorkerClient.searchFilenames(root, query, limit ?? 80)
  })

  ipcMain.handle(IPC.PROJECT_READ_FILE, async (_, root: string, path: string, options: Parameters<typeof readProjectFile>[2]) => {
    const startedAt = performance.now()
    const result = await readProjectFile(root, path, options)
    if (
      result.success &&
      fileWatchManager &&
      !result.isBinary &&
      !result.isImage &&
      !result.isSqlite &&
      typeof result.content === 'string'
    ) {
      const fullPath = resolveInRoot(resolve(root), path)
      if (fullPath) {
        fileWatchManager.syncKnownContent(fullPath, result.content)
      }
    }
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_PROJECT_READ_FILE, {
      pathLen: path.length,
      ok: Boolean(result?.success),
      openMode: options?.openMode ?? result?.openMode ?? 'auto',
      sizeBytes: result?.sizeBytes ?? 0,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    })
    return result
  })

  // Batch existence check — see projectFilesExist for rationale. The
  // payload is a flat `boolean[]` aligned with the input `paths` array.
  ipcMain.handle(IPC.PROJECT_FILES_EXIST, async (_, root: string, paths: string[]) => {
    if (!Array.isArray(paths) || paths.length === 0) return []
    return projectFilesExist(root, paths)
  })

  ipcMain.handle(IPC.PROJECT_READ_FILE_CHUNK, async (_, root: string, path: string, offset: number, length: number, mode: Parameters<typeof readProjectFileChunk>[4]) => {
    const startedAt = performance.now()
    const result = await readProjectFileChunk(root, path, offset, length, mode)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_IPC_PROJECT_READ_FILE_CHUNK, {
      pathLen: path.length,
      ok: Boolean(result?.success),
      offset,
      length,
      mode,
      bytesRead: result?.bytesRead ?? 0,
      sizeBytes: result?.sizeBytes ?? 0,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    })
    return result
  })

  ipcMain.handle(IPC.PROJECT_SAVE_FILE, async (_, root: string, path: string, content: string) => {
    const result = await saveProjectFile(root, path, content)
    let fullPath: string | null = null
    if (result.success && fileWatchManager) {
      fullPath = resolveInRoot(resolve(root), path)
      if (fullPath) {
        fileWatchManager.recordSavedContent(fullPath, content)
      }
    }
    if (result.success) {
      if (!fullPath) fullPath = resolveInRoot(resolve(root), path)
      await invalidateGitDiffAfterProjectFileSave(root, fullPath)
    }
    return result
  })

  ipcMain.handle(
    IPC.PROJECT_WATCH_FILE,
    async (_, root: string, path: string, options?: { initialContent?: string }) => {
      const resolvedRoot = resolve(root)
      const fullPath = resolveInRoot(resolvedRoot, path)
      if (!fullPath) {
        return { success: false, error: 'Invalid path.' }
      }
      fileWatchManager?.watch(fullPath, {
        rootPath: resolvedRoot,
        initialContent: typeof options?.initialContent === 'string' ? options.initialContent : undefined
      })
      return { success: true }
    }
  )

  ipcMain.handle(IPC.PROJECT_UNWATCH_FILE, async (_, root: string, path: string) => {
    const fullPath = resolveInRoot(resolve(root), path)
    if (!fullPath) {
      return { success: false }
    }
    fileWatchManager?.unwatch(fullPath)
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_WATCH_IMAGE_FILES, async (_, root: string, relativePaths: string[]) => {
    if (!root || !Array.isArray(relativePaths)) return { success: false }
    imageWatchManager?.watchImages(root, relativePaths)
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_UNWATCH_IMAGE_FILES, async (_, root: string, relativePaths: string[]) => {
    if (!root || !Array.isArray(relativePaths)) return { success: false }
    imageWatchManager?.unwatchImages(root, relativePaths)
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_UNWATCH_ALL_IMAGE_FILES, async () => {
    imageWatchManager?.unwatchAll()
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_CREATE_FILE, async (_, root: string, path: string, content: string) => {
    const result = await createProjectFile(root, path, content)
    // Direct-notify the renderer file index of this in-app create so Cmd+P sees
    // it deterministically without waiting on the OS watcher (which delivers
    // zero events on FSEvents-restricted hosts). createFile always creates a file.
    if (result.success) projectTreeWatchManager?.notifyMutation(root, [path], [])
    return result
  })

  ipcMain.handle(IPC.PROJECT_CREATE_FOLDER, async (_, root: string, path: string) => {
    // A new folder adds no file to the index (folders are never Cmd+P hits;
    // FIC-22), so there is nothing to notify here — files created inside it
    // arrive via their own PROJECT_CREATE_FILE notifications.
    return await createProjectFolder(root, path)
  })

  ipcMain.handle(IPC.PROJECT_RENAME_PATH, async (_, root: string, oldPath: string, newPath: string) => {
    const result = await renameProjectPath(root, oldPath, newPath)
    if (result.success) {
      // Only surface the new path as an index addition when it is a FILE; a
      // folder rename just removes the old subtree (the renderer cascades prefix
      // removals) and its contents re-enter via the watcher / manual refresh.
      let newIsFile = false
      try {
        newIsFile = statSync(join(root, newPath)).isFile()
      } catch {
        newIsFile = false
      }
      projectTreeWatchManager?.notifyMutation(root, newIsFile ? [newPath] : [], [oldPath])
    }
    return result
  })

  ipcMain.handle(IPC.PROJECT_DELETE_PATH, async (_, root: string, path: string) => {
    const result = await deleteProjectPath(root, path)
    // Removal cascades prefix matches on the renderer, so deleting a folder also
    // drops its indexed children.
    if (result.success) projectTreeWatchManager?.notifyMutation(root, [], [path])
    return result
  })

  ipcMain.handle(IPC.PROJECT_SQLITE_GET_SCHEMA, async (_, root: string, path: string) => {
    return await sqliteWorkerClient.getSchema(root, path)
  })

  ipcMain.handle(
    IPC.PROJECT_SQLITE_READ_TABLE_ROWS,
    async (_, root: string, path: string, table: string, limit?: number, offset?: number) => {
      return await sqliteWorkerClient.readTableRows(root, path, table, limit, offset)
    }
  )

  ipcMain.handle(
    IPC.PROJECT_SQLITE_INSERT_ROW,
    async (_, root: string, path: string, table: string, values: Record<string, unknown>) => {
      return await sqliteWorkerClient.insertRow(root, path, table, values)
    }
  )

  ipcMain.handle(
    IPC.PROJECT_SQLITE_UPDATE_ROW,
    async (_, root: string, path: string, table: string, key: unknown, values: Record<string, unknown>) => {
      return await sqliteWorkerClient.updateRow(root, path, table, key, values)
    }
  )

  ipcMain.handle(IPC.PROJECT_SQLITE_DELETE_ROW, async (_, root: string, path: string, table: string, key: unknown) => {
    return await sqliteWorkerClient.deleteRow(root, path, table, key)
  })

  ipcMain.handle(IPC.PROJECT_SQLITE_EXECUTE, async (_, root: string, path: string, sql: string) => {
    return await sqliteWorkerClient.execute(root, path, sql)
  })

  ripgrepSearchManager = new RipgrepSearchManager()

  ipcMain.handle(IPC.PROJECT_SEARCH_START, async (_, options: {
    searchId?: string
    rootPath: string
    query: string
    isRegex: boolean
    isCaseSensitive: boolean
    isWholeWord: boolean
    includeGlob?: string
    excludeGlob?: string
    maxResults?: number
  }) => {
    const searchId = ripgrepSearchManager!.start(mainWindow, options)
    return { searchId }
  })

  ipcMain.handle(IPC.PROJECT_SEARCH_CANCEL, async () => {
    ripgrepSearchManager?.cancel()
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_TREE_WATCH_START, (_event, cwd: string) => {
    if (typeof cwd !== 'string' || cwd.length === 0) return { success: false }
    projectTreeWatchManager?.start(cwd)
    return { success: true }
  })

  ipcMain.handle(IPC.PROJECT_TREE_WATCH_STOP, (_event, cwd: string) => {
    if (typeof cwd !== 'string' || cwd.length === 0) return { success: false }
    projectTreeWatchManager?.stop(cwd)
    return { success: true }
  })

  // Settings storage handlers
  const settingsStorage = getSettingsStorage()
  const shortcutManager = getShortcutManager()
  const initialSettings = settingsStorage.get()
  windowShortcutSnapshot = initialSettings.shortcuts
  windowShortcutLookup = buildWindowShortcutLookup(windowShortcutSnapshot, normalizeAccelerator)
  const ownsTerminal = (id: string) => !mainWindow.isDestroyed() && terminalOwners.get(id) === mainWindow.webContents.id && ptyManager.hasLiveTerminal(id)
  promptInputShortcuts.init(mainWindow, initialSettings.promptInput, ownsTerminal)
  registerPromptInputHandlers(
    mainWindow,
    ownsTerminal,
    id => terminalBracketedPasteState.get(id) ?? false,
    notifyTerminalInteractiveInput
  )
  const settingsChanged = (registerShortcuts = true) => {
    const next = settingsStorage.get()
    windowShortcutSnapshot = next.shortcuts
    windowShortcutLookup = buildWindowShortcutLookup(windowShortcutSnapshot, normalizeAccelerator)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_SHORTCUT, { stage: 'shortcut-snapshot-refreshed' })
    promptInputShortcuts.updateSettings(next.promptInput)
    if (registerShortcuts) shortcutManager.registerFromSettings()
    options.onSettingsChanged?.(next)
  }

  // Set main window for shortcut manager
  shortcutManager.setMainWindow(mainWindow)
  installSettingsExitGuard(mainWindow)

  ipcMain.handle(IPC.SETTINGS_COMMIT_PAGE, (event, request: unknown): SettingsPageCommitResult => {
    const started = performance.now()
    const reject = (error: 'invalid' | 'conflict' | 'write-failed' | 'shortcut-unavailable'): SettingsPageCommitResult => {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_SETTINGS_COMMIT, { stage: 'rejected', error, durationMs: performance.now() - started })
      return { success: false, error }
    }
    if (event.sender !== mainWindow.webContents || !isSettingsPageCommit(request)) return reject('invalid')
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_SETTINGS_COMMIT, { stage: 'received', page: request.page })
    const current = settingsStorage.get()
    const merged = mergeSettingsPage(selectSettingsPage(current, request.page), request.baseline, request.draft)
    if (!merged.success) return reject('conflict')
    const next = { ...current, ...merged.values }
    const reservation = request.page === 'shortcuts' ? shortcutManager.reserveGlobalShortcut(next.shortcuts.activateAndFocusPrompt) : null
    if (request.page === 'shortcuts' && !reservation) return reject('shortcut-unavailable')
    const success = settingsStorage.save(next, request.page === 'general' ? next.telemetryConsent : undefined)
    if (!success) {
      reservation?.rollback()
      return reject('write-failed')
    }
    reservation?.commit()
    try { settingsChanged(false) }
    catch { performanceTrace.record(PERF_TRACE_EVENT.MAIN_SETTINGS_COMMIT, { stage: 'notification-failed', page: request.page }) }
    const acknowledged = settingsStorage.get()
    if (current.telemetryConsent !== acknowledged.telemetryConsent) {
      try { getTelemetryService().onConsentChanged(acknowledged.telemetryConsent === true, acknowledged.telemetryInstanceId) }
      catch { performanceTrace.record(PERF_TRACE_EVENT.MAIN_SETTINGS_COMMIT, { stage: 'telemetry-notification-failed' }) }
    }
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_SETTINGS_COMMIT, { stage: 'acknowledged', page: request.page, durationMs: performance.now() - started })
    return { success: true, settings: acknowledged }
  })

  // Load settings
  ipcMain.handle(IPC.SETTINGS_LOAD, () => {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_THEME_SETTINGS, { reason: 'load-received' })
    return settingsStorage.get()
  })

  // Save settings
  ipcMain.handle(IPC.SETTINGS_SAVE, (_, settings: SettingsState) => {
    const success = settingsStorage.save(settings)
    if (success) {
      // Re-register shortcuts when settings change
      settingsChanged()
    }
    return success
  })

  // Update settings (partial)
  ipcMain.handle(IPC.SETTINGS_UPDATE, (_, partial: Partial<SettingsState>) => {
    const success = settingsStorage.update(partial)
    if (success) {
      // Re-register shortcuts when settings change
      settingsChanged()
    }
    return success
  })

  // Register shortcuts from current settings
  ipcMain.handle(IPC.SETTINGS_REGISTER_SHORTCUTS, () => {
    return shortcutManager.registerFromSettings()
  })

  // Check if a shortcut is available
  ipcMain.handle(IPC.SETTINGS_CHECK_SHORTCUT_AVAILABLE, (_, accelerator: string) => {
    return shortcutManager.isShortcutAvailable(accelerator)
  })

  // Check if a shortcut conflicts with existing settings
  ipcMain.handle(IPC.SETTINGS_CHECK_SHORTCUT_CONFLICT, (_, accelerator: string, excludeKey?: string) => {
    const existing = shortcutManager.checkConflict(accelerator, excludeKey as keyof ShortcutConfig)
    const globalEdit = excludeKey === 'activateAndFocusPrompt'
    const key = globalEdit ? normalizePromptShortcut(accelerator, process.platform) : null
    const promptInput = key ? settingsStorage.get().promptInput : null
    const selectorConflict = Boolean(key && promptInput?.targetModifier && promptTargetSlot(key, promptInput.targetModifier) !== null)
    const actionConflict = Boolean(key && promptInput?.actions.some(action =>
      normalizePromptShortcut(action.shortcut, process.platform) === key))
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT_SETTINGS, {
      reason: 'shortcut-conflict-checked', globalEdit, actionConflict, selectorConflict, conflict: Boolean(existing) || actionConflict || selectorConflict
    })
    return existing ?? (actionConflict ? 'promptInputAction' : selectorConflict ? 'promptInputTarget' : null)
  })

  // Initialize shortcuts on app start
  shortcutManager.registerFromSettings()
}

/**
 * Set window-level shortcut handling
 * Use before-input-event to intercept keyboard events before Chromium handles them
 */
export function setupWindowShortcuts(mainWindow: BrowserWindow): void {
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (promptInputShortcuts.route(mainWindow.webContents, event, input)) return
    if (input.type !== 'keyDown') return

    const shortcuts = windowShortcutSnapshot
    if (!shortcuts) return

    // Build accelerator format
    const parts: string[] = []
    if (input.meta) parts.push('CommandOrControl')
    if (input.control && !input.meta) parts.push('Control')
    if (input.alt) parts.push('Alt')
    if (input.shift) parts.push('Shift')

    parts.push(windowShortcutKey(input))

    const accelerator = normalizeAccelerator(parts.join('+'))
    const matched = windowShortcutLookup.get(accelerator)
    if (!matched) return

    event.preventDefault()
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_WINDOW_SHORTCUT_DISPATCHED, {
      action: matched.type,
      index: 'index' in matched ? matched.index : undefined,
      physicalKey: Boolean(input.code)
    })
    mainWindow.webContents.send(IPC.SHORTCUT_WINDOW_TRIGGERED, matched)
  })
}

let ipcHandlersCleanupPromise: Promise<void> | null = null

let backgroundWorkAborted = false

export function floodBackgroundQueuesForQuitTest(
  schedulerCount: number = 150,
  gitCount: number = 50
): { schedulerQueued: number; gitScheduled: number } {
  const owners = ['project-fs', 'sqlite', 'ripgrep'] as const
  const sleep5s = () => new Promise<void>((resolve) => { setTimeout(resolve, 5000).unref?.() })
  for (let i = 0; i < schedulerCount; i++) {
    void mainWorkScheduler.enqueue({ lane: 'background-index', ownerId: owners[i % owners.length], label: `quit-flood-${i}` }, sleep5s).catch(() => {})
  }
  for (let i = 0; i < gitCount; i++) {
    void gitRuntimeManager.enqueueTask({ repoKey: `/quit-flood-repo-${i % 4}`, priority: 'low', kind: 'git', label: `quit-git-flood-${i}` }, sleep5s).catch(() => {})
  }
  return { schedulerQueued: mainWorkScheduler.getMetrics().scheduler.queueDepthCurrent, gitScheduled: gitCount }
}

function safeCleanupStep(step: string, run: () => void): void {
  try {
    run()
  } catch (error) {
    console.warn(`[Quit] cleanup step '${step}' failed:`, error)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_APP_QUIT_CLEANUP_STEP_FAILED, {
      step,
      error: String(error).slice(0, 256)
    })
  }
}

export function abortBackgroundWorkForQuit(): { schedulerCancelled: number; gitQueuedCancelled: number } {
  if (backgroundWorkAborted) return { schedulerCancelled: 0, gitQueuedCancelled: 0 }
  backgroundWorkAborted = true
  let schedulerCancelled = 0
  let gitQueuedCancelled = 0
  safeCleanupStep('terminal-data-buffers', () => {
    for (const [, buf] of terminalDataBuffers) {
      buf.dispose()
    }
    terminalDataBuffers.clear()
  })
  terminalFastPathState.clear()
  terminalOutputVisibilityState.clear()
  terminalHiddenTrimLastTraceAt.clear()
  if (terminalIpcDiagTimer) {
    clearInterval(terminalIpcDiagTimer)
    terminalIpcDiagTimer = null
  }
  safeCleanupStep('main-work-scheduler', () => {
    schedulerCancelled = mainWorkScheduler.cancelAllExcept(new Set(['app-state']), 'Application is shutting down')
  })
  safeCleanupStep('git-runtime-manager', () => {
    gitQueuedCancelled = gitRuntimeManager.beginShutdown('Application is shutting down')
  })
  safeCleanupStep('git-diff-precompute', () => {
    const stats = gitDiffPrecomputeScheduler.inspectStats()
    for (const project of [...stats.pendingProjects, ...stats.inFlightProjects]) {
      gitDiffPrecomputeScheduler.cancelProject(project)
    }
  })
  safeCleanupStep('git-watch-manager', () => gitWatchManager?.dispose())
  gitWatchManager = null
  safeCleanupStep('git-ipc-worker', () => gitIpcWorkerClient.dispose())
  safeCleanupStep('sqlite-worker', () => sqliteWorkerClient.dispose())
  safeCleanupStep('project-fs-worker', () => projectFsWorkerClient.dispose())
  safeCleanupStep('outline-worker', () => outlineWorkerClient.dispose())
  safeCleanupStep('ripgrep-search', () => ripgrepSearchManager?.dispose())
  ripgrepSearchManager = null
  safeCleanupStep('file-watch-manager', () => fileWatchManager?.dispose())
  fileWatchManager = null
  safeCleanupStep('image-watch-manager', () => imageWatchManager?.dispose())
  imageWatchManager = null
  safeCleanupStep('project-tree-watch-manager', () => projectTreeWatchManager?.dispose())
  projectTreeWatchManager = null
  safeCleanupStep('project-root-watcher-hub', () => projectRootWatcherHub?.dispose())
  projectRootWatcherHub = null
  safeCleanupStep('git-diff-cache-invalidator', () => gitDiffCacheInvalidator.dispose())
  return { schedulerCancelled, gitQueuedCancelled }
}

/**
 * Single-flight teardown. Every quit edge — the awaited before-quit→requestQuit
 * path (index.ts), window-all-closed, AND the unawaited will-quit floor — must
 * await the SAME cleanup. Without this, the unawaited will-quit call re-enters
 * dispose while the awaited path's GitStateMirror worker drain is still in
 * flight: the exact double-teardown that races the @parcel/watcher native
 * unsubscribe and frees the worker isolate mid-quiesce (the teardown SIGABRT).
 */
export function cleanupIpcHandlers(): Promise<void> {
  if (ipcHandlersCleanupPromise) return ipcHandlersCleanupPromise
  ipcHandlersCleanupPromise = runCleanupIpcHandlers()
  return ipcHandlersCleanupPromise
}

async function runCleanupIpcHandlers(): Promise<void> {
  abortBackgroundWorkForQuit()
  cleanupPromptInputHandlers()
  windowShortcutSnapshot = null
  windowShortcutLookup.clear()
  terminalOwners.clear()
  terminalBracketedPasteState.clear()
  terminalBracketedPasteCarry.clear()
  await cleanupThemeImportHandlers()
  await cleanupThemeExportHandlers()
  safeCleanupStep('app-state-storage', () => getAppStateStorage().dispose())
  // Drain the GitStateMirror worker thread (bounded to 200 ms; native
  // @parcel/watcher subscriptions live in the isolated watcher utility process
  // and are torn down in parallel by watcherService.shutdown()).
  setTerminalCwdAuthorityResolver(null)
  setTerminalCwdDetectedHandler(null)
  ptyManager.setOscCwdDetectedHandler(null)
  shellIntegrationLiveness.setCallbacks(null)
  shellIntegrationLiveness.disposeAll()
  try {
    await gitStateMirrorRouter.dispose()
  } catch (error) {
    console.warn("[Quit] cleanup step 'git-state-mirror-router' failed:", error)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_APP_QUIT_CLEANUP_STEP_FAILED, {
      step: 'git-state-mirror-router',
      error: String(error).slice(0, 256)
    })
  }
  // Breadcrumb: the GitStateMirror worker has fully drained + exited on the
  // cooperative path BEFORE the runtime frees worker isolates (the will-quit
  // fire-and-forget fix). Its absence in a teardown-crash trace points at an
  // unguarded quit edge that skipped the awaited dispose.
  performanceTrace.record(PERF_TRACE_EVENT.MAIN_APP_QUIT_GSM_DRAINED, {})
  ipcMain.removeHandler(IPC.GIT_STATE_MIRROR_SUBSCRIBE)
  ipcMain.removeAllListeners(IPC.GIT_STATE_MIRROR_UNSUBSCRIBE)
  ipcMain.removeHandler(IPC.GIT_STATE_MIRROR_GET)
  ipcMain.removeHandler(IPC.GIT_STATE_MIRROR_REQUEST_FILE_BODY)
  ipcMain.removeHandler(IPC.GIT_STATE_MIRROR_DEBUG_INSPECT)
  ipcMain.removeAllListeners(IPC.GIT_STATE_PUSH_CWD)
  ipcMain.removeHandler(IPC.APP_GET_INFO)
  ipcMain.removeHandler(IPC.FEEDBACK_LOAD)
  ipcMain.removeHandler(IPC.FEEDBACK_UPDATE_PREFERENCES)
  ipcMain.removeHandler(IPC.FEEDBACK_CREATE_SUBMISSION)
  ipcMain.removeHandler(IPC.FEEDBACK_SYNC)
  ipcMain.removeHandler(IPC.FEEDBACK_REOPEN_IN_BROWSER)
  ipcMain.removeHandler(IPC.FEEDBACK_REMOVE_RECORD)
  ipcMain.removeHandler(IPC.DEBUG_FEEDBACK_RESET)
  ipcMain.removeHandler(IPC.DEBUG_FEEDBACK_SET_MOCK_ISSUES)
  ipcMain.removeHandler(IPC.DEBUG_FEEDBACK_GET_LAST_OPENED_URL)
  ipcMain.removeHandler(IPC.DEBUG_SHELL_RESET)
  ipcMain.removeHandler(IPC.DEBUG_SHELL_GET_LAST_OPENED_PATH)
  ipcMain.removeHandler(IPC.DEBUG_SHELL_GET_LAST_REVEALED_PATH)
  ipcMain.removeHandler(IPC.DEBUG_SHELL_GET_LAST_EXTERNAL_URL)
  ipcMain.removeHandler(IPC.DEBUG_GIT_DIFF_GET_DEBUG_STATS)
  ipcMain.removeHandler(IPC.CHANGELOG_GET_CURRENT)
  ipcMain.removeHandler(IPC.CHANGELOG_GET_STARTUP_STATE)
  ipcMain.removeHandler(IPC.CHANGELOG_MARK_SHOWN)
  ipcMain.removeHandler(IPC.APP_GET_PDF_VIEWER_URL)
  ipcMain.removeHandler(IPC.BROWSER_GET_ZOOM_FACTOR)
  ipcMain.removeHandler(IPC.BROWSER_SET_ZOOM_FACTOR)
  ipcMain.removeHandler(IPC.APP_READ_NOTICE)
  ipcMain.removeHandler(IPC.UPDATER_GET_STATUS)
  ipcMain.removeHandler(IPC.UPDATER_CHECK_NOW)
  ipcMain.removeHandler(IPC.UPDATER_DOWNLOAD_NOW)
  ipcMain.removeHandler(IPC.UPDATER_RESTART_TO_UPDATE)
  ipcMain.removeHandler(IPC.UPDATER_DISMISS_BANNER)
  ipcMain.removeHandler(IPC.TERMINAL_CREATE)
  ipcMain.removeHandler(IPC.TERMINAL_WRITE)
  ipcMain.removeHandler(IPC.TERMINAL_CHANGE_WORKDIR_VERIFIED)
  ipcMain.removeHandler(IPC.TERMINAL_SEND_INPUT_SEQUENCE)
  ipcMain.removeHandler(IPC.TERMINAL_GET_INPUT_CAPABILITIES)
  ipcMain.removeAllListeners(IPC.TERMINAL_SET_BUFFER_FAST_PATH)
  ipcMain.removeAllListeners(IPC.TERMINAL_SET_OUTPUT_VISIBILITY)
  ipcMain.removeAllListeners(IPC.TERMINAL_NOTIFY_INTERACTIVE_INPUT)
  ipcMain.removeHandler(IPC.TERMINAL_RESIZE)
  ipcMain.removeHandler(IPC.TERMINAL_DISPOSE)
  ipcMain.removeHandler(IPC.PROMPT_LOAD)
  ipcMain.removeHandler(IPC.PROMPT_SAVE)
  ipcMain.removeHandler(IPC.PROMPT_DELETE)
  ipcMain.removeHandler(IPC.TERMINAL_CONFIG_LOAD)
  ipcMain.removeHandler(IPC.TERMINAL_CONFIG_SAVE)
  ipcMain.removeHandler(IPC.TERMINAL_CONFIG_UPDATE)
  ipcMain.removeHandler(IPC.DIALOG_OPEN_DIRECTORY)
  ipcMain.removeHandler(IPC.DIALOG_OPEN_TEXT_FILE)
  ipcMain.removeHandler(IPC.DIALOG_SAVE_TEXT_FILE)
  ipcMain.removeHandler(IPC.FEEDBACK_EXPORT_DIAGNOSTIC_BUNDLE)
  ipcMain.removeHandler(IPC.DEBUG_EMIT_BUNDLE_MARKER)
  ipcMain.removeHandler(IPC.SHELL_OPEN_PATH)
  ipcMain.removeHandler(IPC.SHELL_SHOW_ITEM_IN_FOLDER)
  ipcMain.removeHandler(IPC.SHELL_OPEN_EXTERNAL)
  ipcMain.removeHandler(IPC.CLIPBOARD_WRITE_TEXT)
  ipcMain.removeHandler(IPC.CLIPBOARD_READ_TEXT)
  ipcMain.removeHandler(IPC.CLIPBOARD_READ_TERMINAL)
  ipcMain.removeHandler(IPC.CLIPBOARD_PASTE_PROMPT)
  ipcMain.removeHandler(IPC.PROMPT_IMAGE_REMOVE)
  ipcMain.removeHandler(IPC.PROMPT_IMAGE_CLONE_BATCH)
  ipcMain.removeHandler(IPC.PROMPT_IMAGE_GC)
  ipcMain.removeHandler(IPC.PROMPT_IMAGE_READ_TEXT_PREVIEW)
  browserViewManager.destroyAll()
  htmlPreviewProtocolManager.destroyAll()
  ipcMain.removeHandler(IPC.HTML_PREVIEW_CREATE_SESSION)
  ipcMain.removeHandler(IPC.HTML_PREVIEW_RELEASE_SESSION)
  ipcMain.removeHandler(IPC.HTML_PREVIEW_VALIDATE_NAVIGATION)
  ipcMain.removeHandler(IPC.HTML_PREVIEW_CLASSIFY_NAVIGATION)
  ipcMain.removeHandler(IPC.BROWSER_CREATE)
  ipcMain.removeHandler(IPC.BROWSER_DESTROY)
  ipcMain.removeHandler(IPC.BROWSER_EVALUATE_FOR_TEST)
  ipcMain.removeHandler(IPC.BROWSER_GET_SCROLL_STATE)
  ipcMain.removeHandler(IPC.BROWSER_RESTORE_SCROLL_STATE)
  ipcMain.removeHandler(IPC.BROWSER_FIND_IN_PAGE)
  ipcMain.removeHandler(IPC.BROWSER_STOP_FIND_IN_PAGE)
  ipcMain.removeHandler(IPC.BROWSER_NAVIGATE)
  ipcMain.removeHandler(IPC.BROWSER_GO_BACK)
  ipcMain.removeHandler(IPC.BROWSER_GO_FORWARD)
  ipcMain.removeHandler(IPC.BROWSER_RELOAD)
  ipcMain.removeHandler(IPC.BROWSER_STOP)
  ipcMain.removeHandler(IPC.BROWSER_SET_BOUNDS)
  ipcMain.removeHandler(IPC.BROWSER_SHOW)
  ipcMain.removeHandler(IPC.BROWSER_HIDE)
  ipcMain.removeHandler(IPC.BROWSER_GET_NAV_STATE)
  ipcMain.removeHandler(IPC.BROWSER_CLEAR_COOKIES)
  ipcMain.removeHandler(IPC.BROWSER_SET_REMEMBER_COOKIES)
  ipcMain.removeHandler(IPC.BROWSER_SHOW_AUTO_REFRESH_MENU)
  ipcMain.removeHandler(IPC.BROWSER_SHOW_COOKIE_MENU)
  ipcMain.removeHandler(IPC.COMMAND_PRESET_LOAD)
  ipcMain.removeHandler(IPC.COMMAND_PRESET_SAVE)
  ipcMain.removeHandler(IPC.COMMAND_PRESET_DELETE)
  ipcMain.removeHandler(IPC.CODING_AGENT_CONFIG_LOAD)
  ipcMain.removeHandler(IPC.CODING_AGENT_CONFIG_SAVE)
  ipcMain.removeHandler(IPC.CODING_AGENT_CONFIG_UPDATE)
  ipcMain.removeHandler(IPC.CODING_AGENT_CONFIG_DELETE)
  ipcMain.removeHandler(IPC.CODING_AGENT_PREPARE)
  ipcMain.removeHandler(IPC.CODING_AGENT_LAUNCH)
  ipcMain.removeHandler(IPC.APP_STATE_LOAD)
  ipcMain.removeHandler(IPC.APP_STATE_SAVE)
  ipcMain.removeHandler(IPC.APP_STATE_SAVE_PATCH)
  ipcMain.removeHandler(IPC.APP_STATE_FLUSH)
  ipcMain.removeHandler(IPC.GIT_CHECK_INSTALLED)
  ipcMain.removeHandler(IPC.GIT_RESOLVE_REPO_ROOT)
  ipcMain.removeHandler(IPC.GIT_GET_DIFF)
  ipcMain.removeHandler(IPC.GIT_GET_HISTORY)
  ipcMain.removeHandler(IPC.GIT_GET_HISTORY_DIFF)
  ipcMain.removeHandler(IPC.GIT_GET_HISTORY_FILE_CONTENT)
  ipcMain.removeHandler(IPC.GIT_GET_FILE_CONTENT)
  ipcMain.removeHandler(IPC.GIT_SAVE_FILE_CONTENT)
  ipcMain.removeHandler(IPC.GIT_STAGE_FILE)
  ipcMain.removeHandler(IPC.GIT_UNSTAGE_FILE)
  ipcMain.removeHandler(IPC.GIT_DISCARD_FILE)
  ipcMain.removeHandler(IPC.GIT_UPDATE_INDEX_CONTENT)
  ipcMain.removeHandler(IPC.GIT_TRUST_SAFE_DIRECTORY)
  ipcMain.removeHandler(IPC.GIT_GET_TERMINAL_CWD)
  ipcMain.removeHandler(IPC.GIT_GET_TERMINAL_INFO)
  ipcMain.removeHandler(IPC.GIT_SUBSCRIBE_TERMINAL_INFO)
  ipcMain.removeHandler(IPC.GIT_UNSUBSCRIBE_TERMINAL_INFO)
  ipcMain.removeHandler(IPC.GIT_NOTIFY_TERMINAL_ACTIVITY)
  ipcMain.removeHandler(IPC.GIT_NOTIFY_TERMINAL_FOCUS)
  ipcMain.removeHandler(IPC.GIT_NOTIFY_TERMINAL_GIT_UPDATE)
  ipcMain.removeHandler(IPC.GIT_NOTIFY_TERMINAL_GIT_COMMAND)
  ipcMain.removeHandler(IPC.GIT_FETCH_NOW)
  ipcMain.removeHandler(IPC.GIT_STATE_MIRROR_REVALIDATE)
  ipcMain.removeHandler(IPC.GIT_GET_SUBMODULES)
  ipcMain.removeHandler(IPC.GIT_WARM_DIFF_CACHE)
  ipcMain.removeHandler(IPC.OUTLINE_PARSE_SYMBOLS)
  ipcMain.removeHandler(IPC.PROJECT_LIST_DIRECTORY)
  ipcMain.removeHandler(IPC.PROJECT_BUILD_FILE_INDEX)
  ipcMain.removeHandler(IPC.PROJECT_SEARCH_FILENAMES)
  ipcMain.removeHandler(IPC.PROJECT_INVALIDATE_FILE_INDEX)
  ipcMain.removeHandler(IPC.PROJECT_READ_FILE)
  ipcMain.removeHandler(IPC.PROJECT_READ_FILE_CHUNK)
  ipcMain.removeHandler(IPC.PROJECT_SAVE_FILE)
  ipcMain.removeHandler(IPC.PROJECT_CREATE_FILE)
  ipcMain.removeHandler(IPC.PROJECT_CREATE_FOLDER)
  ipcMain.removeHandler(IPC.PROJECT_RENAME_PATH)
  ipcMain.removeHandler(IPC.PROJECT_DELETE_PATH)
  ipcMain.removeHandler(IPC.PROJECT_SEARCH_START)
  ipcMain.removeHandler(IPC.PROJECT_SEARCH_CANCEL)
  ipcMain.removeHandler(IPC.PROJECT_TREE_WATCH_START)
  ipcMain.removeHandler(IPC.PROJECT_TREE_WATCH_STOP)
  ipcMain.removeHandler(IPC.PROJECT_WATCH_FILE)
  ipcMain.removeHandler(IPC.PROJECT_UNWATCH_FILE)
  ipcMain.removeHandler(IPC.PROJECT_WATCH_IMAGE_FILES)
  ipcMain.removeHandler(IPC.PROJECT_UNWATCH_IMAGE_FILES)
  ipcMain.removeHandler(IPC.PROJECT_UNWATCH_ALL_IMAGE_FILES)
  ipcMain.removeHandler(IPC.PROJECT_FILES_EXIST)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_GET_SCHEMA)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_READ_TABLE_ROWS)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_INSERT_ROW)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_UPDATE_ROW)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_DELETE_ROW)
  ipcMain.removeHandler(IPC.PROJECT_SQLITE_EXECUTE)
  ipcMain.removeHandler(IPC.SETTINGS_LOAD)
  ipcMain.removeHandler(IPC.SETTINGS_SAVE)
  ipcMain.removeHandler(IPC.SETTINGS_COMMIT_PAGE)
  ipcMain.removeHandler(IPC.SETTINGS_UPDATE)
  ipcMain.removeHandler(IPC.SETTINGS_REGISTER_SHORTCUTS)
  ipcMain.removeHandler(IPC.SETTINGS_CHECK_SHORTCUT_AVAILABLE)
  ipcMain.removeHandler(IPC.SETTINGS_CHECK_SHORTCUT_CONFLICT)
  ipcMain.removeHandler(IPC.TELEMETRY_TRACK)
  ipcMain.removeHandler(IPC.TELEMETRY_GET_CONSENT)
  ipcMain.removeHandler(IPC.TELEMETRY_SET_CONSENT)
  ipcMain.removeHandler(IPC.DEBUG_GET_APP_METRICS)
  ipcMain.removeHandler(IPC.DEBUG_SIMULATE_GPU_PROCESS_GONE)
  ipcMain.removeHandler(IPC.DEBUG_RUN_OCCLUSION_FLIP_STRESS)
  ipcMain.removeHandler(IPC.DEBUG_KILL_GPU_PROCESS)
  ipcMain.removeHandler(IPC.DEBUG_RUN_GPU_WAKE_PARK_SOAK)
  ipcMain.removeHandler(IPC.DEBUG_SIMULATE_THREADPOOL_STALL)
  ipcMain.removeHandler(IPC.SYSTEM_RELAUNCH_APP)
  ipcMain.removeHandler(IPC.SYSTEM_GET_PREVIOUS_SESSION_NOTICE)
  ipcMain.removeHandler(IPC.DEBUG_GET_INFRA_HEALTH)
  ipcMain.removeHandler(IPC.DEBUG_GET_QUIT_ACTIVITY)
  ipcMain.removeHandler(IPC.DEBUG_FOCUS_WINDOW)
  ipcMain.removeHandler(IPC.DEBUG_HIDE_WINDOW)
  ipcMain.removeHandler(IPC.DEBUG_BLUR_WINDOW)
  ipcMain.removeHandler(IPC.DEBUG_GET_GIT_RUNTIME_METRICS)
  ipcMain.removeHandler(IPC.DEBUG_GET_MAIN_WORK_METRICS)
  ipcMain.removeHandler(IPC.DEBUG_GET_PERF_TRACE_INFO)
  ipcMain.removeHandler(IPC.DEBUG_GET_ROOT_CAUSE_DIAG_SNAPSHOT)
  ipcMain.removeHandler(IPC.DEBUG_RESET_PERF_TRACE_METRICS)
  ipcMain.removeHandler('debug:get-api-server-port')
  ipcMain.removeHandler('debug:post-api-terminal-write')
  ipcMain.removeHandler('debug:autotest-write-external-file')
  ipcMain.removeHandler('debug:autotest-git-init')
  ipcMain.removeHandler('debug:autotest-poison-repo-probe')
  ipcMain.removeHandler('debug:autotest-git-autofetch')
  ipcMain.removeHandler('performance-trace:record')
  ipcMain.removeHandler('performance-trace:get-status')
  ipcMain.removeHandler('performance-trace:flush')
  ipcMain.removeHandler(IPC.DEBUG_READ_TELEMETRY_LOG)
  ipcMain.removeHandler(IPC.DEBUG_RELOAD_WINDOW)
  ipcMain.removeHandler(IPC.DEBUG_QUIT)
  ipcMain.removeAllListeners(IPC.DEBUG_LOG)
  ipcMain.removeAllListeners(IPC.DEBUG_PERF_TRACE)
  ipcMain.removeAllListeners(IPC.TERMINAL_BUFFER_RESPONSE)
  ipcMain.removeAllListeners(IPC.PROMPT_BRIDGE_RESPONSE)
  // Clear all pending buffer requests
  for (const [, pending] of bufferRequestCallbacks) {
    clearTimeout(pending.timer)
  }
  bufferRequestCallbacks.clear()
  // Clean up all pending Prompt Bridge requests
  for (const [, pending] of promptBridgeCallbacks) {
    clearTimeout(pending.timer)
  }
  promptBridgeCallbacks.clear()
  ptyManager.disposeAll()
  // Unregister all shortcuts
  getShortcutManager().unregisterAll()
}
