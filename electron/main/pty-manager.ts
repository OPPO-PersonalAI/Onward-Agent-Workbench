/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import * as pty from 'node-pty'
import { homedir, tmpdir, hostname } from 'os'
import { join, delimiter, basename, resolve as pathResolve } from 'path'
import { mkdirSync, writeFileSync, existsSync } from 'fs'
import { app } from 'electron'
import { getApiPort } from './api-server'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'
import { performanceTrace } from './performance-trace'
import {
  readTerminalEnvValue,
  sanitizeTerminalEnvWithReport,
  resolveUserZdotdirForShellIntegration
} from './terminal-env'
import { resolveTerminalPlatformProfile } from '../shared/terminal-platform-profile.ts'
import { resolveExistingTerminalCwd } from './terminal-cwd-validation'
import { buildPowerShellInlineIntegrationCommand } from './powershell-inline-integration'
import { parseOsc633Cwd, parseOsc7Cwd, parseOsc9Cwd } from '../../src/utils/terminal-cwd-osc'
import { terminalKeyToSequence, type PromptInputPayload, type PromptInputResult } from '../../src/utils/prompt-input'
import { isRootCauseDiagEnabled } from '../shared/root-cause-diag.ts'
import { formatDiagWritePreview, shouldCaptureDiagWritePreview } from '../shared/terminal-diag-write-preview.ts'
import {
  createPtyPlatformAdapter,
  type PtyPlatformAdapter,
  type PtyShellKind,
  type ShellIntegrationMode
} from './pty-platform-adapter.ts'

export type { PtyShellKind, ShellIntegrationMode } from './pty-platform-adapter.ts'

export interface PtyOptions {
  cols?: number
  rows?: number
  cwd?: string
  env?: NodeJS.ProcessEnv
  command?: string
  args?: string[]
}

const initialPlatformProfile = resolveTerminalPlatformProfile({
  platform: process.platform,
  env: process.env
})
export const WINDOWS_USE_CONPTY_DLL = initialPlatformProfile.windowsUseConptyDll
if (process.platform === 'win32' && !WINDOWS_USE_CONPTY_DLL) {
  console.log('[PTY] Windows ConPTY bundled DLL disabled (ONWARD_WINDOWS_USE_CONPTY_DLL=0); using inbox conhost.exe')
} else if (process.platform === 'win32' && process.env.ONWARD_WINDOWS_USE_CONPTY_DLL === '1') {
  console.log('[PTY] Windows ConPTY bundled DLL mode active (ONWARD_WINDOWS_USE_CONPTY_DLL=1)')
}
if (
  process.platform === 'win32' &&
  process.env.ONWARD_AUTOTEST === '1' &&
  process.env.ONWARD_AUTOTEST_WINDOWS_CLEAN_SHELL === '1'
) {
  console.log('[Autotest] Isolated Windows shell startup enabled')
}

type PtyExitEvent = { exitCode: number; signal?: number }
type PtySequencePhase = 'content' | 'enter'

export interface AltScreenRepaintResult {
  triggered: boolean
  strategy: 'resize-nudge' | 'skipped'
  reason?: string
  cols?: number
  rows?: number
}

interface PtyRecord {
  pty: pty.IPty
  shellKind: PtyShellKind
  integrationMode: ShellIntegrationMode
  externalDisposables: pty.IDisposable[]
  exitDisposable: pty.IDisposable
  exitPromise: Promise<PtyExitEvent>
  exited: boolean
  writeQueue: Promise<void>
  queuedWrites: number
  inputWaits: Set<() => void>
  disposed: boolean
  cols: number
  rows: number
  resizeGeneration: number
  altRepaintTimer: ReturnType<typeof setTimeout> | null
  lastAltRepaintAt: number
}

const ALT_SCREEN_REPAINT_COOLDOWN_MS = 1000
const ALT_SCREEN_REPAINT_NUDGE_DELAY_MS = 16
const SMALL_WRITE_THRESHOLD = 1024

/** Prompt text cannot impersonate terminal keys or break out of a paste frame. */
export function isValidPromptInputContent(content: string): boolean {
  // TAB, LF and CR are text separators; all other C0, DEL and C1 controls
  // must come from the explicit terminal-key allowlist instead of the draft.
  return /\S/u.test(content) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(content)
}

const MAX_INHERITED_GIT_CONFIG_COUNT = 10_000

function readNonEmptyEnvValue(
  env: NodeJS.ProcessEnv,
  targetKey: string,
  caseInsensitive: boolean
): string | undefined {
  if (!caseInsensitive) {
    if (!Object.prototype.hasOwnProperty.call(env, targetKey)) return undefined
    const value = env[targetKey]
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined
  }
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      const value = env[key]
      if (typeof value === 'string' && value.trim().length > 0) return value
    }
  }
  return undefined
}

function setEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  caseInsensitive: boolean
): void {
  if (caseInsensitive) {
    const lower = key.toLowerCase()
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toLowerCase() === lower && existingKey !== key) {
        delete env[existingKey]
      }
    }
  }
  env[key] = value
}

function deleteEmptyEnvKey(
  env: NodeJS.ProcessEnv,
  targetKey: string,
  caseInsensitive: boolean
): void {
  if (!caseInsensitive) {
    if (Object.prototype.hasOwnProperty.call(env, targetKey) && (env[targetKey] ?? '').trim().length === 0) {
      delete env[targetKey]
    }
    return
  }
  const lower = targetKey.toLowerCase()
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === lower && (env[existingKey] ?? '').trim().length === 0) {
      delete env[existingKey]
    }
  }
}

/**
 * Build the final PTY spawn environment without clobbering user locale or
 * inherited `GIT_CONFIG_*` entries:
 * - Uses case-sensitive env matching on POSIX and case-insensitive matching on
 *   Windows (`win32`).
 * - Strips empty `LC_ALL=''` and only sets `LANG=en_US.UTF-8` when none of
 *   `LANG`, `LC_ALL`, or `LC_CTYPE` has a non-empty value.
 * - Validates inherited `GIT_CONFIG_COUNT` against a safe bound, scans
 *   `GIT_CONFIG_KEY_0..N-1` for an existing `core.quotepath` entry (avoiding
 *   duplicate entries on nested launches and preserving explicit user config),
 *   and appends `core.quotepath=false` at index `existingCount` only when absent.
 */
export function buildPtySpawnEnv(
  augmentedEnv: NodeJS.ProcessEnv,
  shellIntegrationEnv: Record<string, string> = {},
  bridgeEnv: Record<string, string> = {},
  targetPlatform: NodeJS.Platform = process.platform
): { [key: string]: string } {
  const isWindows = targetPlatform === 'win32'
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(augmentedEnv)) {
    if (value !== undefined) {
      env[key] = value
    }
  }

  deleteEmptyEnvKey(env, 'LC_ALL', isWindows)

  const hasLocale =
    readNonEmptyEnvValue(env, 'LANG', isWindows) !== undefined ||
    readNonEmptyEnvValue(env, 'LC_ALL', isWindows) !== undefined ||
    readNonEmptyEnvValue(env, 'LC_CTYPE', isWindows) !== undefined
  if (!hasLocale) {
    setEnvValue(env, 'LANG', 'en_US.UTF-8', isWindows)
  }

  const rawCount = readNonEmptyEnvValue(env, 'GIT_CONFIG_COUNT', isWindows)
  const parsedCount = rawCount !== undefined && /^\d+$/.test(rawCount.trim())
    ? Number.parseInt(rawCount.trim(), 10)
    : 0
  const existingCount =
    Number.isSafeInteger(parsedCount) &&
    parsedCount >= 0 &&
    parsedCount < MAX_INHERITED_GIT_CONFIG_COUNT
      ? parsedCount
      : 0

  let hasQuotepathConfig = false
  for (let i = 0; i < existingCount; i++) {
    const existingConfigKey = readNonEmptyEnvValue(env, `GIT_CONFIG_KEY_${i}`, isWindows)
    if (existingConfigKey && existingConfigKey.trim().toLowerCase() === 'core.quotepath') {
      hasQuotepathConfig = true
      break
    }
  }

  if (!hasQuotepathConfig) {
    setEnvValue(env, 'GIT_CONFIG_COUNT', String(existingCount + 1), isWindows)
    setEnvValue(env, `GIT_CONFIG_KEY_${existingCount}`, 'core.quotepath', isWindows)
    setEnvValue(env, `GIT_CONFIG_VALUE_${existingCount}`, 'false', isWindows)
  }

  for (const [key, value] of Object.entries(shellIntegrationEnv)) {
    setEnvValue(env, key, value, isWindows)
  }
  for (const [key, value] of Object.entries(bridgeEnv)) {
    setEnvValue(env, key, value, isWindows)
  }

  return env as { [key: string]: string }
}

const BRACKETED_PASTE_MODE_RE = /\x1b\[\?([0-9;]+)([hl])|\x1bc|\x1b\[!p/g

/** Preserve stream order and a bounded incomplete tail across PTY output chunks. */
export function scanPromptBracketedPasteMode(enabled: boolean, carry: string, data: string): { enabled: boolean; carry: string } {
  const text = carry + data
  let lastMatchEnd = 0
  BRACKETED_PASTE_MODE_RE.lastIndex = 0
  for (const match of text.matchAll(BRACKETED_PASTE_MODE_RE)) {
    lastMatchEnd = match.index! + match[0].length
    if (match[1] === undefined) enabled = false
    else if (/(?:^|;)2004(?:;|$)/.test(match[1])) enabled = match[2] === 'h'
  }
  return { enabled, carry: text.slice(Math.max(lastMatchEnd, text.length - 64)) }
}

export class PtyManager {
  private instances: Map<string, PtyRecord> = new Map()
  private cachedShell: string | null = null
  private cwdMap: Map<string, string> = new Map()
  private readonly platformAdapter: PtyPlatformAdapter

  // OSC 9;9 (ConEmu-style CWD report): \x1b]9;9;PATH\x07 or \x1b]9;9;PATH\x1b\\
  private static readonly OSC_CWD_RE = /\x1b\]9;9;(.+?)(?:\x07|\x1b\\)/
  // OSC 633;P;Cwd= (VS Code dialect, emitted by the Onward PS inline prompt)
  private static readonly OSC_633_CWD_RE = /\x1b\]633;P;Cwd=(.+?)(?:\x07|\x1b\\)/
  // OSC 7 (file:// URI dialect) — capture the full URI for parseOsc7Cwd
  private static readonly OSC_7_RE = /\x1b\]7;(file:\/\/[^\x07\x1b]*)(?:\x07|\x1b\\)/
  private oscCwdDetectedHandler: ((id: string, cwd: string) => void) | null = null

  constructor(adapter?: PtyPlatformAdapter) {
    this.platformAdapter = adapter ?? createPtyPlatformAdapter({
      platform: process.platform,
      env: process.env,
      resolvePtyPid: (terminalId) => {
        const record = this.instances.get(terminalId)
        if (!record || record.disposed || record.exited) return null
        const pid = record.pty.pid
        return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null
      },
      recordTrace: (eventName, payload, context) => {
        performanceTrace.record(eventName, payload, context)
      },
      isPidAlive: (pid) => this.isPidAlive(pid),
      waitForPidsExit: (pids, timeoutMs) => this.waitForPidsExit(pids, timeoutMs)
    })
  }

  private getDefaultShell(): string {
    if (this.cachedShell) return this.cachedShell
    this.cachedShell = this.platformAdapter.resolveDefaultShell()
    return this.cachedShell
  }

  create(id: string, options: PtyOptions = {}): pty.IPty {
    const shell = this.getDefaultShell()
    const { cols = 80, rows = 24, cwd, env, command, args } = options
    const execCommand = command || shell
    let execArgs = command ? (args || []) : this.platformAdapter.getDefaultShellArgs(false)
    const shellKind = this.platformAdapter.detectShellKind(execCommand)
    let inheritedEnv: NodeJS.ProcessEnv
    if (env) {
      inheritedEnv = { ...env }
    } else {
      let appVersion: string | undefined
      try {
        appVersion = app.getVersion()
      } catch {
        appVersion = undefined
      }
      const envReport = sanitizeTerminalEnvWithReport(process.env, { termProgramVersion: appVersion })
      inheritedEnv = envReport.env
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_ENV_SANITIZED, {
        terminalId: id,
        source: 'pty-default',
        strippedCount: envReport.strippedCount,
        termNormalized: envReport.termNormalized,
        termProgram: envReport.termProgram,
        userOverrideCount: 0,
        ...this.platformAdapter.getEnvSanitizedTraceExtra()
      })
    }

    // Inject Onward Bridge API environment variables
    const apiPort = getApiPort()
    const bridgeEnv: Record<string, string> = {}
    if (apiPort > 0) {
      bridgeEnv.ONWARD_API_PORT = String(apiPort)
    }
    try {
      bridgeEnv.ONWARD_USER_DATA = app.getPath('userData')
    } catch {
      // app may not be ready yet, ignore
    }

    // Platform-specific default shell integration (e.g. cmd.exe OSC 9;9 PROMPT on Windows)
    const shellIntegrationEnv: Record<string, string> = {}
    let integrationMode: ShellIntegrationMode = 'none'
    const platformIntegration = this.platformAdapter.getPlatformShellIntegration(shell, Boolean(command))
    if (platformIntegration) {
      Object.assign(shellIntegrationEnv, platformIntegration.env)
      integrationMode = platformIntegration.mode
    }

    // Onward shell integration: emit OSC 633 + OSC 7 on every prompt so the
    // xterm.js OSC parser (commit 9) can push cwd to the GitStateMirror with
    // sub-50ms latency. Falls back to the legacy lsof / cmd-PROMPT path when
    // the user opts out via ONWARD_SHELL_INTEGRATION=0.
    if (!command && process.env.ONWARD_SHELL_INTEGRATION !== '0') {
      const injection = this.prepareShellIntegrationInjection(shell, inheritedEnv)
      if (injection) {
        // argsReplace wins over the caller's defaults: bash specifically
        // needs to drop the `-l` login flag so `--rcfile` is honoured.
        // Without this branch, bash silently skips the wrapper because
        // login mode takes precedence over --rcfile.
        if (injection.argsReplace) {
          execArgs = injection.argsReplace.slice()
        }
        if (injection.argsPrepend) execArgs = [...injection.argsPrepend, ...execArgs]
        if (injection.argsAppend) execArgs = [...execArgs, ...injection.argsAppend]
        Object.assign(shellIntegrationEnv, injection.env)
        integrationMode = injection.mode
        // injection.cleanupPath is the temp wrapper dir for bash / fish; it
        // lives under tmpdir() and is cleaned up by the OS on reboot. We
        // don't tear it down on PTY exit because re-spawn after a crash
        // would need to recreate it anyway, and the leak is bounded (one
        // dir per spawn, each <1 KB).
        void injection.cleanupPath
      }
    }

    const initialCwd = cwd || process.env.HOME || process.env.USERPROFILE || process.cwd()
    const preparedSpawn = this.platformAdapter.prepareSpawnCommand({
      shellKind,
      execArgs,
      cwd: initialCwd
    })
    const spawnArgs = preparedSpawn.spawnArgs
    const spawnCwd = preparedSpawn.spawnCwd
    if (Object.keys(preparedSpawn.extraEnv).length > 0) {
      Object.assign(shellIntegrationEnv, preparedSpawn.extraEnv)
    }
    const spawnArgsCount = Array.isArray(spawnArgs) ? spawnArgs.length : execArgs.length + 2

    const spawnStartMs = Date.now()
    const spawnStartUs = performanceTrace.nowUs()
    const ptyTermName = readTerminalEnvValue(inheritedEnv, 'TERM')?.trim() || 'xterm-256color'
    let ptyProcess: pty.IPty
    try {
      ptyProcess = pty.spawn(execCommand, spawnArgs, {
        name: ptyTermName,
        cols,
        rows,
        cwd: spawnCwd,
        ...this.platformAdapter.getSpawnOptionsExtra(),
        env: buildPtySpawnEnv(
          this.getAugmentedEnv(inheritedEnv),
          shellIntegrationEnv,
          bridgeEnv,
          this.platformAdapter.platform
        )
      })
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_SPAWN, {
        terminalId: id,
        shellKind,
        shellBasename: basename(execCommand),
        argsLen: spawnArgsCount,
        cols,
        rows,
        platform: this.platformAdapter.platform,
        durationMs: Date.now() - spawnStartMs,
        // Field-semantics fix (2026-07 bundles): the old flag counted env
        // KEYS only, so args-based injection (PowerShell) always reported
        // false. `hasShellIntegration` now means "any injection happened";
        // `integrationMode` names the mechanism.
        hasShellIntegration: integrationMode !== 'none',
        integrationMode,
        ...this.platformAdapter.getSpawnTraceExtra()
      })
      performanceTrace.recordComplete('pty.spawn', spawnStartUs, {
        terminalId: id,
        cols,
        rows,
        commandKind: command ? 'custom' : 'default-shell',
        shellKind,
        argsCount: spawnArgsCount,
        cwdProvided: Boolean(cwd),
        result: 'success'
      }, 'pty')
    } catch (error) {
      performanceTrace.recordComplete('pty.spawn', spawnStartUs, {
        terminalId: id,
        cols,
        rows,
        commandKind: command ? 'custom' : 'default-shell',
        shellKind,
        argsCount: spawnArgsCount,
        cwdProvided: Boolean(cwd),
        result: 'error',
        errorType: error instanceof Error ? error.name : typeof error
      }, 'pty')
      throw error
    }

    // Store initial CWD for Windows shell-integration tracking
    this.cwdMap.set(id, initialCwd)

    let resolveExit: (event: PtyExitEvent) => void
    const exitPromise = new Promise<PtyExitEvent>((resolve) => {
      resolveExit = resolve
    })

    const record: PtyRecord = {
      pty: ptyProcess,
      shellKind,
      integrationMode,
      externalDisposables: [],
      exitDisposable: { dispose: () => {} },
      exitPromise,
      exited: false,
      writeQueue: Promise.resolve(),
      queuedWrites: 0,
      inputWaits: new Set(),
      disposed: false,
      cols,
      rows,
      resizeGeneration: 0,
      altRepaintTimer: null,
      lastAltRepaintAt: 0
    }

    record.exitDisposable = ptyProcess.onExit((event) => {
      record.exited = true
      if (record.altRepaintTimer !== null) {
        clearTimeout(record.altRepaintTimer)
        record.altRepaintTimer = null
      }
      this.platformAdapter.onTerminalDispose(id)
      this.cancelInputWaits(record)
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_EXIT, {
        terminalId: id,
        shellKind,
        exitCode: event.exitCode,
        signal: event.signal ?? null
      })
      performanceTrace.markTaskExited(id, event.exitCode, event.signal)
      resolveExit(event)
    })

    this.instances.set(id, record)
    this.platformAdapter.onTerminalCreate(id)
    return ptyProcess
  }

  write(id: string, data: string): boolean | Promise<boolean> {
    const record = this.instances.get(id)
    if (!record || record.disposed || record.exited) return false
    const rcdPreview = isRootCauseDiagEnabled() && shouldCaptureDiagWritePreview(data)
      ? formatDiagWritePreview(data)
      : undefined
    const recordCompleteOpts = rcdPreview ? { allowPreFilteredPreview: true } : undefined
    const traceArgs = {
      terminalId: id,
      writeMode: data.length <= SMALL_WRITE_THRESHOLD && record.queuedWrites === 0 ? 'direct' : 'queued',
      includesEnter: data.includes('\r') || data.includes('\n'),
      ...(rcdPreview ? { preview: rcdPreview } : {}),
      ...performanceTrace.summarizeText('payload', data)
    }

    if (data.length <= SMALL_WRITE_THRESHOLD && record.queuedWrites === 0) {
      const startMs = Date.now()
      const startUs = performanceTrace.nowUs()
      try {
        // Short input (keystrokes, short commands): pass through directly
        record.pty.write(data)
        this.platformAdapter.onTerminalWrite(id, data)
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_WRITE, {
          path: 'small',
          bytes: data.length,
          ...(rcdPreview ? { preview: rcdPreview } : {}),
          durationMs: Date.now() - startMs,
          ok: true
        }, { terminalId: id })
        performanceTrace.recordComplete('pty.write', startUs, { ...traceArgs, result: 'success' }, 'pty', recordCompleteOpts)
        return true
      } catch (error) {
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_WRITE, {
          path: 'small',
          bytes: data.length,
          ...(rcdPreview ? { preview: rcdPreview } : {}),
          durationMs: Date.now() - startMs,
          ok: false,
          error: String(error)
        }, { terminalId: id })
        performanceTrace.recordComplete('pty.write', startUs, {
          ...traceArgs,
          result: 'error',
          errorType: error instanceof Error ? error.name : typeof error
        }, 'pty', recordCompleteOpts)
        console.warn('[PTY] write failed:', { id, error: String(error) })
        return false
      }
    }

    // Large data: enqueue chunked write and return Promise.
    // ipcMain.handle() awaits the Promise, so the renderer's
    // `await terminal.write()` won't resolve until all chunks are written.
    // This prevents the follow-up '\r' from arriving mid-content.
    const largeStartMs = Date.now()
    const startUs = performanceTrace.nowUs()
    const task = this.enqueueWrite(record, async () => {
      await this.writeLargeData(record, data)
      this.platformAdapter.onTerminalWrite(id, data)
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_WRITE, {
        path: data.length <= SMALL_WRITE_THRESHOLD ? 'transaction-buffered' : 'large',
        bytes: data.length,
        ...(rcdPreview ? { preview: rcdPreview } : {}),
        durationMs: Date.now() - largeStartMs,
        ok: true
      }, { terminalId: id })
    })
    return task.then(() => {
      performanceTrace.recordComplete('pty.write', startUs, { ...traceArgs, result: 'success' }, 'pty', recordCompleteOpts)
      return true
    }).catch((error) => {
      performanceTrace.recordComplete('pty.write', startUs, {
        ...traceArgs,
        result: 'error',
        errorType: error instanceof Error ? error.name : typeof error
      }, 'pty', recordCompleteOpts)
      throw error
    })
  }

  async sendInputSequence(
    id: string,
    content: string,
    enterDelayMs?: number
  ): Promise<{ ok: boolean; phase?: PtySequencePhase; error?: string }> {
    const record = this.instances.get(id)
    if (!record || record.disposed || record.exited) {
      return { ok: false, phase: 'content', error: record?.exited ? 'pty exited' : 'pty not found' }
    }

    let failedPhase: PtySequencePhase = 'content'
    let failedError: unknown = null

    const startUs = performanceTrace.nowUs()
    const task = this.enqueueWrite(record, async () => {
      if (record.disposed || record.exited) {
        failedPhase = 'content'
        throw new Error(record.exited ? 'pty exited' : 'pty disposed')
      }

      try {
        await this.writeLargeData(record, content)
      } catch (error) {
        failedPhase = 'content'
        failedError = error
        throw error
      }

      if (enterDelayMs === undefined) {
        return
      }

      failedPhase = 'enter'
      await this.waitForInput(record, enterDelayMs)

      if (record.disposed || record.exited) {
        failedPhase = 'enter'
        throw new Error(record.exited ? 'pty exited during enter delay' : 'pty disposed during enter delay')
      }

      try {
        record.pty.write('\r')
      } catch (error) {
        failedPhase = 'enter'
        failedError = error
        throw error
      }
    })

    try {
      await task
      performanceTrace.recordComplete('pty.send_input_sequence', startUs, {
        terminalId: id,
        phase: 'complete',
        enterDelayMs: enterDelayMs ?? null,
        ...performanceTrace.summarizeText('payload', content),
        result: 'success'
      }, 'pty')
      return { ok: true }
    } catch (error) {
      const message = String(failedError ?? error)
      performanceTrace.recordComplete('pty.send_input_sequence', startUs, {
        terminalId: id,
        phase: failedPhase,
        enterDelayMs: enterDelayMs ?? null,
        ...performanceTrace.summarizeText('payload', content),
        result: 'error',
        errorType: failedError instanceof Error ? failedError.name : error instanceof Error ? error.name : typeof error
      }, 'pty')
      console.warn('[PTY] sendInputSequence failed:', { id, phase: failedPhase, error: message })
      return { ok: false, phase: failedPhase, error: message }
    }
  }

  /** Content and suffix own one queue slot, including ConPTY chunks and settling. */
  async sendPromptInput(
    id: string,
    payload: PromptInputPayload,
    bracketedPasteEnabled: () => boolean,
    onBeforeWritePhase?: (phase: 'content' | 'key') => void
  ): Promise<PromptInputResult> {
    const startUs = performanceTrace.nowUs()
    const record = this.instances.get(id)
    const suffix = terminalKeyToSequence(payload.terminalKey)
    let phase: PromptInputResult['phase'] = payload.includePrompt ? 'content' : 'key'
    let contentDelivered = false
    const finish = (result: PromptInputResult): PromptInputResult => {
      performanceTrace.recordComplete(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, startUs, {
        stage: 'transaction-complete', terminalId: id.slice(0, 128),
        includePrompt: payload.includePrompt, contentLength: payload.includePrompt ? payload.content.length : 0,
        terminalKey: suffix === null ? 'invalid' : payload.terminalKey.slice(0, 32),
        durationMs: Math.max(0, (performanceTrace.nowUs() - startUs) / 1000), ...result
      }, 'pty')
      return result
    }
    if (suffix === null) return finish({ ok: false, phase, contentDelivered, reason: 'invalid-input' })
    if (payload.includePrompt && !isValidPromptInputContent(payload.content)) {
      return finish({ ok: false, phase: 'content', contentDelivered, reason: 'invalid-input' })
    }
    if (!record || record.disposed || record.exited) return finish({ ok: false, phase, contentDelivered, reason: 'unavailable' })
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'transaction-enqueued', pendingWrites: record.queuedWrites }, { terminalId: id })
    try {
      const result = await this.enqueueWrite(record, async (): Promise<PromptInputResult> => {
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'transaction-started' }, { terminalId: id })
        this.assertWritable(record)
        if (payload.includePrompt && payload.content.length > 0) {
          const multiline = /[\r\n]/.test(payload.content)
          // Read the main-owned capability INSIDE the queue slot: a previous
          // transaction may have changed the foreground program while we waited.
          const bracketed = bracketedPasteEnabled()
          if (multiline && !bracketed) {
            return { ok: false, phase: 'content', contentDelivered: false, reason: 'unsafe-multiline-send' }
          }
          const content = multiline
            ? `\x1b[200~${payload.content.replace(/\r\n|\n/g, '\r')}\x1b[201~`
            : payload.content
          onBeforeWritePhase?.('content')
          await this.writeLargeData(record, content)
          contentDelivered = true
        }
        phase = 'key'
        if (suffix) {
          if (contentDelivered) await this.waitForInput(record, this.platformAdapter.promptInputSettleMs)
          this.assertWritable(record)
          onBeforeWritePhase?.('key')
          record.pty.write(suffix)
        }
        return { ok: true, phase: 'complete', contentDelivered }
      })
      return finish(result)
    } catch {
      return finish({ ok: false, phase, contentDelivered, reason: record.disposed || record.exited ? 'unavailable' : 'write-failed' })
    }
  }

  private enqueueWrite<T>(record: PtyRecord, write: () => Promise<T>): Promise<T> {
    // Idle keystrokes still take the synchronous path. Once a transaction or
    // chunked write is pending, ALL producers share its FIFO until it drains.
    record.queuedWrites += 1
    const task = record.writeQueue.then(write).finally(() => { record.queuedWrites -= 1 })
    // One failed write must not poison later input forever.
    record.writeQueue = task.then(() => {}, () => {})
    return task
  }

  private assertWritable(record: PtyRecord): void {
    if (record.disposed || record.exited) throw new Error('PTY is unavailable')
  }

  private waitForInput(record: PtyRecord, delayMs: number): Promise<void> {
    this.assertWritable(record)
    if (delayMs <= 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer)
        record.inputWaits.delete(cancel)
        reject(new Error('PTY closed during input transaction'))
      }
      const timer = setTimeout(() => {
        record.inputWaits.delete(cancel)
        resolve()
      }, delayMs)
      record.inputWaits.add(cancel)
    })
  }

  private cancelInputWaits(record: PtyRecord): void {
    if (record.inputWaits.size > 0) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PROMPT_INPUT, { stage: 'transaction-waits-canceled', count: record.inputWaits.size })
    }
    for (const cancel of record.inputWaits) cancel()
  }

  private async writeLargeData(record: PtyRecord, data: string): Promise<void> {
    this.assertWritable(record)
    if (data.length === 0) return
    const chunkSize = this.platformAdapter.largeWriteChunkSize
    if (data.length <= SMALL_WRITE_THRESHOLD || chunkSize === null) {
      record.pty.write(data)
      return
    }
    await this.writeChunked(record, data, chunkSize, this.platformAdapter.largeWriteChunkDelayMs)
  }

  private async writeChunked(record: PtyRecord, data: string, chunkSize: number, delayMs: number): Promise<void> {
    for (let offset = 0; offset < data.length;) {
      this.assertWritable(record)
      let end = Math.min(offset + chunkSize, data.length)
      // Never split a UTF-16 surrogate pair across separate writes.
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end -= 1
      const chunk = data.slice(offset, end)
      record.pty.write(chunk)
      offset = end
      if (offset < data.length && delayMs > 0) {
        await this.waitForInput(record, delayMs)
      }
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const record = this.instances.get(id)
    if (record && !record.disposed && !record.exited) {
      const startUs = performanceTrace.nowUs()
      record.resizeGeneration += 1
      if (record.altRepaintTimer !== null) {
        clearTimeout(record.altRepaintTimer)
        record.altRepaintTimer = null
      }
      try {
        record.pty.resize(cols, rows)
        record.cols = cols
        record.rows = rows
        this.platformAdapter.onTerminalResize(id, cols, rows)
        performanceTrace.recordComplete('pty.resize', startUs, { terminalId: id, cols, rows, result: 'success' }, 'pty')
        return true
      } catch (error) {
        performanceTrace.recordComplete('pty.resize', startUs, {
          terminalId: id,
          cols,
          rows,
          result: 'error',
          errorType: error instanceof Error ? error.name : typeof error
        }, 'pty')
        console.warn('[PTY] resize failed:', { id, cols, rows, error: String(error) })
        return false
      }
    }
    return false
  }

  /**
   * Request a full-screen repaint from an alternate-screen TUI whose hidden
   * output buffer experienced a lossy head trim. Uses a unified, guarded
   * `rows - 1 -> 16 ms -> rows` PTY resize nudge across Windows, macOS, and
   * Linux:
   *   - On POSIX, `ioctl(TIOCSWINSZ)` delivers kernel `SIGWINCH` directly to
   *     the controlling TTY's real foreground process group (`tpgid`) WITH an
   *     observable dimension transition (whereas `process.kill(-shellPid,
   *     'SIGWINCH')` misses foreground job groups and same-size `SIGWINCH` is
   *     ignored by Node's `tty.WriteStream._refreshSize()`).
   *   - On Windows, ConPTY forwards the window-size event to the foreground
   *     console TUI.
   * Guarded by per-terminal cooldown and `resizeGeneration` race protection so
   * real user resizes always win and normal tab switches never nudge geometry.
   */
  requestAltScreenRepaint(id: string): AltScreenRepaintResult {
    const record = this.instances.get(id)
    if (!record || record.disposed || record.exited) {
      return { triggered: false, strategy: 'skipped', reason: 'unavailable' }
    }

    const now = Date.now()
    if (record.lastAltRepaintAt > 0 && now - record.lastAltRepaintAt < ALT_SCREEN_REPAINT_COOLDOWN_MS) {
      return {
        triggered: false,
        strategy: 'skipped',
        reason: 'cooldown',
        cols: record.cols,
        rows: record.rows
      }
    }

    const cols = record.cols
    const rows = record.rows
    if (cols < 2 || rows < 3) {
      return {
        triggered: false,
        strategy: 'skipped',
        reason: 'rows-too-small',
        cols,
        rows
      }
    }

    if (record.altRepaintTimer !== null) {
      clearTimeout(record.altRepaintTimer)
      record.altRepaintTimer = null
    }

    const expectedGeneration = record.resizeGeneration
    try {
      record.pty.resize(cols, rows - 1)
    } catch {
      return {
        triggered: false,
        strategy: 'skipped',
        reason: 'nudge-resize-failed',
        cols,
        rows
      }
    }

    record.lastAltRepaintAt = now
    record.altRepaintTimer = setTimeout(() => {
      record.altRepaintTimer = null
      if (record.disposed || record.exited || record.resizeGeneration !== expectedGeneration) {
        return
      }
      try {
        record.pty.resize(cols, rows)
      } catch (error) {
        console.warn('[PTY] alt-screen repaint restore resize failed:', {
          id,
          cols,
          rows,
          error: String(error)
        })
      }
    }, ALT_SCREEN_REPAINT_NUDGE_DELAY_MS)

    return {
      triggered: true,
      strategy: 'resize-nudge',
      cols,
      rows
    }
  }
  // Parse cwd-bearing OSC reports from the PTY data stream (main-side).
  //
  // Historically this only understood OSC 9;9 (cmd.exe PROMPT), which left
  // `cwdMap` permanently stale for PowerShell — the inline integration emits
  // OSC 633;P;Cwd= and OSC 7, both of which were parsed only in the renderer.
  // Parsing all three dialects here keeps the main-side fallback cache honest
  // across renderer reloads. Best-effort by design: a sequence split across
  // PTY chunks is missed here but still caught by xterm.js's stateful parser
  // in the renderer, whose pushCwd IPC remains the authoritative path.
  //
  // Cost note: three regex execs per PTY chunk, all anchored on rare escape
  // introducers — no allocation on the (dominant) no-match path.
  detectCwd(id: string, data: string): void {
    if (!data.includes('\x1b]')) return
    let rawCwd: string | null = null
    let dialect: string | null = null
    const m9 = PtyManager.OSC_CWD_RE.exec(data)
    if (m9) {
      rawCwd = parseOsc9Cwd(`9;${m9[1]}`)
      dialect = 'osc9'
    }
    const m633 = PtyManager.OSC_633_CWD_RE.exec(data)
    if (m633) {
      rawCwd = parseOsc633Cwd(`P;Cwd=${m633[1]}`)
      dialect = 'osc633'
    }
    const m7 = PtyManager.OSC_7_RE.exec(data)
    if (!m633 && m7) {
      let localHostname: string | undefined
      try {
        localHostname = hostname()
      } catch {
        localHostname = undefined
      }
      rawCwd = parseOsc7Cwd(m7[1], {
        platform: process.platform,
        localHostname
      })
      dialect = 'osc7'
    }
    if (!dialect) return
    const cwd = rawCwd ? resolveExistingTerminalCwd(rawCwd) : null
    if (cwd) {
      this.cwdMap.set(id, cwd)
      try {
        this.oscCwdDetectedHandler?.(id, cwd)
      } catch {
        // The hook is observability plumbing — never let it break PTY data flow.
      }
    } else {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_STATE_MIRROR_CWD_IGNORED, {
        terminalId: id,
        reason: `invalid-pty-${dialect}-cwd`,
        rawCwd: (rawCwd ?? '').slice(0, 512)
      })
    }
  }

  /**
   * Feed PTY output chunk and current alternate-screen state into the active
   * platform lifecycle adapter (Windows CONIN$ self-heal; no-op on macOS/Linux).
   */
  observeOutput(id: string, data: string, altScreen?: boolean): void {
    this.platformAdapter.onTerminalOutput(id, data, altScreen)
  }

  /**
   * Cache a known-healthy Windows TUI `CONIN$` mode (with `0x0200` set) so
   * surgical self-heal restores the exact prior mode instead of falling back.
   */
  recordHealthyWindowsConin(id: string, conin: number | null): void {
    this.platformAdapter.recordHealthyInputMode(id, conin)
  }

  /**
   * Register the main-side OSC cwd hook (shell-derived proof). Wired by
   * ipc-handlers to push into the GitStateMirror router and to feed the
   * shell-integration liveness tracker.
   */
  setOscCwdDetectedHandler(handler: ((id: string, cwd: string) => void) | null): void {
    this.oscCwdDetectedHandler = handler
  }

  // Get tracked CWD for a terminal (set by shell integration or initial spawn)
  getCwd(id: string): string | null {
    return this.cwdMap.get(id) ?? null
  }

  /** Injection mechanism recorded at spawn (for liveness gating / traces). */
  getIntegrationMode(id: string): ShellIntegrationMode {
    return this.instances.get(id)?.integrationMode ?? 'none'
  }

  getShellKind(id: string): PtyShellKind {
    const record = this.instances.get(id)
    if (record) return record.shellKind
    return this.platformAdapter.detectShellKind('')
  }

  dispose(id: string): boolean {
    const record = this.instances.get(id)
    if (record) {
      const startUs = performanceTrace.nowUs()
      record.disposed = true
      if (record.altRepaintTimer !== null) {
        clearTimeout(record.altRepaintTimer)
        record.altRepaintTimer = null
      }
      this.platformAdapter.onTerminalDispose(id)
      this.cancelInputWaits(record)
      this.disposeExternalListeners(record)
      this.instances.delete(id)
      this.cwdMap.delete(id)
      this.platformAdapter.disposeTerminal(id, record, (target, escalate, terminalIdOverride) => {
        this.killRecord(target as PtyRecord, escalate, terminalIdOverride)
      })
      performanceTrace.markTaskIdle(id, 'dispose')
      performanceTrace.recordComplete('pty.dispose', startUs, { terminalId: id, result: 'success' }, 'pty')
      return true
    }
    return false
  }

  get(id: string): pty.IPty | undefined {
    return this.instances.get(id)?.pty
  }

  hasLiveTerminal(id: string): boolean {
    const record = this.instances.get(id)
    return Boolean(record && !record.disposed && !record.exited)
  }

  listLiveTerminalPids(): Array<{ terminalId: string; ptyPid: number }> {
    const result: Array<{ terminalId: string; ptyPid: number }> = []
    for (const [terminalId, record] of this.instances) {
      if (record.disposed || record.exited) continue
      const ptyPid = record.pty.pid
      if (typeof ptyPid === 'number' && Number.isInteger(ptyPid) && ptyPid > 0) {
        result.push({ terminalId, ptyPid })
      }
    }
    return result
  }

  registerListeners(id: string, disposables: pty.IDisposable[]): boolean {
    const record = this.instances.get(id)
    if (!record) {
      return false
    }
    record.externalDisposables.push(...disposables)
    return true
  }

  // Augment PATH with common tool directories that may be missing when
  // Electron is launched from Finder/Dock on macOS (where process.env.PATH
  // typically only contains /usr/bin:/bin). Deduplicates via Set.
  private getAugmentedEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = { ...baseEnv }
    const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH'
    const current = env[pathKey] || ''
    const extras = this.platformAdapter.getExtraPathDirs()

    const merged = [...current.split(delimiter).filter(Boolean), ...extras]
    env[pathKey] = Array.from(new Set(merged)).join(delimiter)
    return env
  }

  /**
   * Resolve the Onward shell-integration resource directory. Works in dev
   * (sources live under `<repoRoot>/resources/shell-integration/`) and in
   * the packaged app (electron-builder copies them to `process.resourcesPath`
   * which lives at `<app>.app/Contents/Resources/` on macOS).
   */
  private resolveShellIntegrationDir(): string | null {
    const candidates = [
      // Packaged app — electron-builder's `extraResources.from: resources, to: resources`
      // puts our scripts at `<app>/Contents/Resources/resources/shell-integration/`.
      process.resourcesPath ? join(process.resourcesPath, 'resources', 'shell-integration') : null,
      // Defensive fallback if a future config drops the inner `resources/` segment.
      process.resourcesPath ? join(process.resourcesPath, 'shell-integration') : null,
      // Dev: walk up from __dirname until we find `resources/shell-integration`.
      pathResolve(__dirname, '..', '..', 'resources', 'shell-integration'),
      pathResolve(__dirname, '..', '..', '..', 'resources', 'shell-integration')
    ].filter((p): p is string => Boolean(p))
    for (const dir of candidates) {
      if (existsSync(join(dir, 'bash.sh'))) return dir
    }
    return null
  }

  /**
   * Compose the args / env mutations needed to inject the Onward
   * shell-integration script into the spawned shell. Returns null when
   * the shell is unsupported (cmd.exe still uses the legacy PROMPT
   * approach above; non-pwsh on Windows is unsupported per the platform
   * hard requirement).
   *
   * `cleanupPath` is the temp directory the caller should `rm -rf` when
   * the PTY exits — currently only zsh's ZDOTDIR injection produces one.
   */
  private prepareShellIntegrationInjection(shellPath: string, baseEnv: NodeJS.ProcessEnv): {
    argsPrepend?: string[]
    argsAppend?: string[]
    /**
     * When set, REPLACES the caller's existing execArgs entirely instead
     * of being prepended/appended. Necessary for bash, where the caller's
     * default `['-l']` (login flag) takes precedence over `--rcfile` and
     * causes bash to silently skip the wrapper. The bash branch returns
     * `['--rcfile', <wrapper>]` here and has its wrapper source the login
     * file chain manually so PATH/toolchain init still happens.
     */
    argsReplace?: string[]
    env: Record<string, string>
    /**
     * Injection mechanism label for the `main:pty.spawn` trace. The old
     * `hasShellIntegration` flag counted env KEYS only, so args-based
     * injection (PowerShell) always reported `false` — a misleading field
     * that cost real diagnosis time on the 2026-07 bundles.
     */
    mode: ShellIntegrationMode
    cleanupPath: string | null
  } | null {
    const integrationDir = this.resolveShellIntegrationDir()
    if (!integrationDir) return null

    const baseName = basename(shellPath).toLowerCase().replace(/\.exe$/, '')

    if (baseName === 'bash') {
      // bash doesn't read `--rcfile` when invoked as a login shell (`-l`):
      // login mode dominates and bash sources `~/.bash_profile` →
      // `~/.bash_login` → `~/.profile` instead, completely skipping any
      // file pointed to by `--rcfile`. macOS Terminal.app, iTerm2, and
      // most Linux desktops launch bash as a login shell by default, so
      // simply prepending `--rcfile` (which the previous version did) had
      // ZERO effect for the vast majority of users — the wrapper, our
      // OSC-emitting `bash.sh`, and the entire shell-integration chain
      // were silently ignored.
      //
      // Fix: drop the login flag for bash and have the wrapper source the
      // login startup files manually, in the same precedence order bash
      // itself would use, then chain to our `bash.sh`. This preserves
      // PATH / toolchain initialisation (Homebrew, nvm, pyenv, asdf — all
      // typically installed into `~/.bash_profile` on macOS, `~/.bashrc`
      // on Linux) while guaranteeing our integration script actually runs.
      const wrapperDir = this.makeTempIntegrationDir('bash')
      const wrapperPath = join(wrapperDir, 'rcfile.sh')
      writeFileSync(
        wrapperPath,
        [
          '# Onward bash integration wrapper.',
          '#',
          '# Manually drives bash\'s login startup chain because we launch',
          '# bash without `-l` (so `--rcfile` is honoured). Order matches',
          '# bash\'s documented login behaviour: only the FIRST existing',
          '# file in the .bash_profile / .bash_login / .profile sequence',
          '# is sourced. We fall through to .bashrc as a final fallback so',
          '# Linux distros that put everything in .bashrc still get their',
          '# config loaded.',
          'if [ -f "$HOME/.bash_profile" ]; then',
          '  . "$HOME/.bash_profile"',
          'elif [ -f "$HOME/.bash_login" ]; then',
          '  . "$HOME/.bash_login"',
          'elif [ -f "$HOME/.profile" ]; then',
          '  . "$HOME/.profile"',
          'elif [ -f "$HOME/.bashrc" ]; then',
          '  . "$HOME/.bashrc"',
          'fi',
          '# Onward integration last so its precmd hook wraps cleanly over',
          '# anything the user set up above.',
          `if [ -f "${integrationDir}/bash.sh" ]; then`,
          `  . "${integrationDir}/bash.sh"`,
          'fi',
          ''
        ].join('\n'),
        'utf8'
      )
      return {
        argsReplace: ['--rcfile', wrapperPath],
        env: {},
        mode: 'bash-rcfile',
        cleanupPath: wrapperDir
      }
    }

    if (baseName === 'zsh') {
      // ZDOTDIR injection: zsh sources <ZDOTDIR>/.zshrc which chains to user's.
      // The committed .zshrc preserves USER_ZDOTDIR so it can chain back to
      // the user's real config.
      const zdotdir = join(integrationDir, 'zsh-zdotdir')
      const env: Record<string, string> = { ZDOTDIR: zdotdir }
      const userZdot = resolveUserZdotdirForShellIntegration(baseEnv, homedir(), zdotdir)
      if (userZdot) env.USER_ZDOTDIR = userZdot
      return { env, mode: 'zsh-zdotdir', cleanupPath: null }
    }

    if (baseName === 'fish') {
      // Prepend a generated dir to XDG_DATA_DIRS so fish auto-loads our
      // vendor_conf.d entry. The committed `fish.fish` lives in
      // `integrationDir`, but we MUST NOT write next to it: in packaged
      // builds `integrationDir` resolves under `process.resourcesPath`
      // which is read-only on Linux AppImage and conventionally read-only
      // on macOS / Program Files installs — `mkdirSync` would throw
      // EROFS / EACCES and crash terminal creation outright. Materialise
      // the vendor tree in OS temp instead, mirroring the bash wrapper
      // strategy. Wrap every fs op in try/catch so a failure degrades to
      // "no fish integration" rather than aborting PTY spawn.
      let fishVendorRoot: string
      let vendorTarget: string
      try {
        fishVendorRoot = this.makeTempIntegrationDir('fish')
        const vendorDir = join(fishVendorRoot, 'fish', 'vendor_conf.d')
        mkdirSync(vendorDir, { recursive: true })
        vendorTarget = join(vendorDir, 'onward.fish')
        const src = require('fs').readFileSync(join(integrationDir, 'fish.fish'), 'utf8')
        writeFileSync(vendorTarget, src, 'utf8')
      } catch {
        return null
      }
      const xdg = process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share'
      return {
        env: { XDG_DATA_DIRS: `${fishVendorRoot}:${xdg}` },
        mode: 'fish-vendor-conf',
        cleanupPath: fishVendorRoot
      }
    }

    if (baseName === 'pwsh' || baseName === 'powershell') {
      // -NoLogo suppresses the startup banner. The prompt wrapper is passed
      // INLINE as the -Command string instead of dot-sourcing pwsh.ps1:
      // ExecutionPolicy (Restricted / AllSigned via GPO), AppLocker script
      // rules, and Mark-of-the-Web all gate SCRIPT FILES, and the 2026-07
      // diagnostic bundles proved locked-down machines block the dot-source
      // with PSSecurityException — killing cwd tracking for the whole
      // session with no fallback. A -Command string is exempt from every
      // file-execution gate (verified against powershell.exe with
      // PSExecutionPolicyPreference=Restricted). pwsh.ps1 stays on disk for
      // manual installation parity.
      return {
        argsPrepend: ['-NoLogo', '-NoExit', '-Command', buildPowerShellInlineIntegrationCommand()],
        env: {},
        mode: 'ps-inline-command',
        cleanupPath: null
      }
    }

    return null
  }

  private makeTempIntegrationDir(label: string): string {
    const dir = join(tmpdir(), `onward-shell-${label}-${process.pid}-${Date.now().toString(36)}`)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  disposeAll(): void {
    for (const id of Array.from(this.instances.keys())) {
      this.dispose(id)
    }
    this.platformAdapter.clearAllTerminals()
    this.cwdMap.clear()
  }

  /**
   * Live shell pids for the activity-aware quit confirmation. Exited or
   * disposed records are skipped — they cannot own running jobs.
   */
  listShellRefs(): Array<{ terminalId: string; shellPid: number }> {
    const refs: Array<{ terminalId: string; shellPid: number }> = []
    for (const [terminalId, record] of this.instances) {
      if (record.disposed || record.exited) continue
      const shellPid = record.pty.pid
      if (typeof shellPid === 'number' && shellPid > 0) refs.push({ terminalId, shellPid })
    }
    return refs
  }

  /**
   * Hang up every terminal, then force-kill only what refused the hangup.
   * Platform-specific snapshot / hangup / descendant-escalation logic lives in
   * `PtyPlatformAdapter` (`pty-platform-posix.ts` / `pty-platform-win32.ts`).
   */
  async shutdownAll(graceMs: number = 300, escalateMs: number = 200): Promise<{
    total: number
    closed: number
    timedOut: number
    descendantTargets: number
    descendantEscalated: number
    descendantUnverified: number
  }> {
    const startUs = performanceTrace.nowUs()
    const records = Array.from(this.instances.entries())
    if (records.length === 0) {
      await this.platformAdapter.drainPendingPaneCleanups(Math.max(0, graceMs))
      const empty = { total: 0, closed: 0, timedOut: 0, descendantTargets: 0, descendantEscalated: 0, descendantUnverified: 0 }
      performanceTrace.recordComplete('pty.shutdown_all', startUs, empty, 'pty')
      return empty
    }

    for (const [, record] of records) {
      record.disposed = true
      if (record.altRepaintTimer !== null) {
        clearTimeout(record.altRepaintTimer)
        record.altRepaintTimer = null
      }
      this.cancelInputWaits(record)
      this.disposeExternalListeners(record)
    }
    this.platformAdapter.clearAllTerminals()

    const shutdownCtx = await this.platformAdapter.prepareShutdown(records)

    for (const [, record] of records) {
      this.killRecord(record)
    }
    this.platformAdapter.signalShutdownDescendants(shutdownCtx)

    const graceDeadline = Date.now() + Math.max(0, graceMs)
    const firstPass = await Promise.all(
      records.map(([, record]) => this.waitForExit(record, Math.max(0, graceDeadline - Date.now())))
    )
    const targetWaitBudgetMs = this.platformAdapter.getShutdownGraceTargetWaitBudgetMs(
      Math.max(0, graceDeadline - Date.now())
    )
    await this.waitForPidsExit(shutdownCtx.targetPids, targetWaitBudgetMs)

    const survivors = records.filter((_, idx) => !firstPass[idx] && !records[idx][1].exited)
    const hasSurvivingTargets = shutdownCtx.targetPids.some((pid) => this.isPidAlive(pid))
    let totalSurvivingTargets = 0
    let escalatedPids: number[] = []
    if (survivors.length > 0 || hasSurvivingTargets) {
      for (const [, record] of survivors) {
        this.killRecord(record, true)
      }
      if (hasSurvivingTargets) {
        const escalated = await this.platformAdapter.escalateSurvivingDescendants(shutdownCtx)
        totalSurvivingTargets = escalated.survivingCount
        escalatedPids = escalated.escalatedPids
      }
      const escalateDeadline = Date.now() + Math.max(0, escalateMs)
      await Promise.all(
        survivors.map(([, record]) => this.waitForExit(record, Math.max(0, escalateDeadline - Date.now())))
      )
      await this.waitForPidsExit(escalatedPids, Math.max(0, escalateDeadline - Date.now()))
    }

    await this.platformAdapter.drainPendingPaneCleanups(Math.max(0, escalateMs))

    let closed = 0
    for (const [id, record] of records) {
      if (this.platformAdapter.isRecordClosedAfterShutdown(record)) {
        record.exited = true
        closed += 1
      }
      record.disposed = true
      record.exitDisposable.dispose()
      this.instances.delete(id)
    }
    this.cwdMap.clear()

    const summary = {
      total: records.length,
      closed,
      timedOut: records.length - closed,
      descendantTargets: shutdownCtx.descendantTargetCount,
      descendantEscalated: escalatedPids.length,
      descendantUnverified: Math.max(0, totalSurvivingTargets - escalatedPids.length)
    }
    performanceTrace.recordComplete('pty.shutdown_all', startUs, summary, 'pty')
    return summary
  }

  private isPidAlive(pid: number): boolean {
    if (typeof pid !== 'number' || pid <= 1) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      // EPERM: the process exists but we may not signal it.
      return (error as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  private async waitForPidsExit(pids: number[], timeoutMs: number): Promise<void> {
    if (pids.length === 0 || timeoutMs <= 0) return
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (pids.every((pid) => !this.isPidAlive(pid))) return
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }

  private disposeExternalListeners(record: PtyRecord): void {
    for (const disposable of record.externalDisposables) {
      disposable.dispose()
    }
    record.externalDisposables = []
  }

  private killRecord(record: PtyRecord, escalate = false, terminalIdOverride?: string): void {
    const terminalId = terminalIdOverride ?? this.findIdForRecord(record)
    try {
      this.platformAdapter.killRecord(record, escalate)
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_KILL, {
        terminalId,
        shellKind: record.shellKind,
        alreadyExited: record.exited,
        ...(escalate ? { escalated: true } : {})
      })
    } catch (error) {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_PTY_KILL, {
        terminalId,
        shellKind: record.shellKind,
        alreadyExited: record.exited,
        ...(escalate ? { escalated: true } : {}),
        error: String(error)
      })
      if (!escalate) console.warn('[PTY] kill failed:', error)
    }
  }

  private findIdForRecord(record: PtyRecord): string | null {
    for (const [id, candidate] of this.instances) {
      if (candidate === record) return id
    }
    return null
  }

  private async waitForExit(record: PtyRecord, timeoutMs: number): Promise<boolean> {
    if (record.exited) {
      return true
    }
    if (timeoutMs <= 0) {
      return false
    }
    const result = await Promise.race([
      record.exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))
    ])
    return result
  }
}

export const ptyManager = new PtyManager()
