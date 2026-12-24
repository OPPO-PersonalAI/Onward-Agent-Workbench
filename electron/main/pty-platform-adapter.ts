/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Platform-isolation contract for `PtyManager`.
 *
 * Keeps `electron/main/pty-manager.ts` focused on platform-agnostic terminal
 * lifecycle, FIFO write ordering, OSC CWD detection, and alternate-screen
 * repaint scheduling while isolating Windows (`win32` ConPTY / PowerShell /
 * cmd.exe / CONIN$ self-heal / descendant sweeping) and POSIX (`darwin` /
 * `linux` login shells / SIGHUP foreground-group escalation) behind separate
 * adapter modules.
 */

import type * as pty from 'node-pty'
import { createPosixPtyPlatformAdapter } from './pty-platform-posix.ts'
import { createWindowsPtyPlatformAdapter } from './pty-platform-win32.ts'

export type PtyShellKind = 'posix' | 'powershell' | 'cmd' | 'unknown'

/** How shell integration was injected into a spawned shell (trace field). */
export type ShellIntegrationMode =
  | 'ps-inline-command'
  | 'bash-rcfile'
  | 'zsh-zdotdir'
  | 'fish-vendor-conf'
  | 'cmd-prompt-env'
  | 'none'

/** Minimal structural view of a `PtyManager` record needed by teardown paths. */
export interface PtyTeardownRecord {
  pty: pty.IPty
  shellKind: PtyShellKind
  exited: boolean
  disposed: boolean
  exitDisposable: pty.IDisposable
}

export interface PtyPreparedSpawnCommand {
  spawnArgs: string[] | string
  spawnCwd: string
  extraEnv: Record<string, string>
}

export interface PtyShutdownContext {
  targetPids: number[]
  descendantTargetCount: number
  /** Opaque platform-specific payload carried between shutdown phases. */
  state: unknown
}

export interface PtyShutdownEscalationResult {
  survivingCount: number
  escalatedPids: number[]
}

export interface PtyPlatformAdapterDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  resolvePtyPid: (terminalId: string) => number | null
  recordTrace: (eventName: string, payload: Record<string, unknown>, context?: { terminalId?: string }) => void
  isPidAlive: (pid: number) => boolean
  waitForPidsExit: (pids: number[], timeoutMs: number) => Promise<void>
}

export interface PtyPlatformAdapter {
  readonly platform: NodeJS.Platform
  /** Match the Prompt send-and-execute settle contract on this platform. */
  readonly promptInputSettleMs: number
  /** Chunk size for large writes (Windows ConPTY pipe safety); `null` means write directly. */
  readonly largeWriteChunkSize: number | null
  readonly largeWriteChunkDelayMs: number
  /** Whether Windows bundled `conpty.dll` is active (`false` on POSIX). */
  readonly useConptyDll: boolean

  resolveDefaultShell(): string
  getDefaultShellArgs(isCustomCommand: boolean): string[]
  detectShellKind(command: string): PtyShellKind
  getExtraPathDirs(): string[]
  getPlatformShellIntegration(
    shell: string,
    isCustomCommand: boolean
  ): { env: Record<string, string>; mode: ShellIntegrationMode } | null
  prepareSpawnCommand(params: {
    shellKind: PtyShellKind
    execArgs: string[]
    cwd: string
  }): PtyPreparedSpawnCommand
  getSpawnOptionsExtra(): Record<string, unknown>
  getEnvSanitizedTraceExtra(): Record<string, unknown>
  getSpawnTraceExtra(): Record<string, unknown>

  // Optional platform lifecycle hooks (Windows CONIN$ self-heal; POSIX no-ops).
  onTerminalCreate(terminalId: string): void
  onTerminalOutput(terminalId: string, data: string, altScreen?: boolean): void
  onTerminalWrite(terminalId: string, data: string): void
  onTerminalResize(terminalId: string, cols: number, rows: number): void
  onTerminalDispose(terminalId: string): void
  recordHealthyInputMode(terminalId: string, conin: number | null): void
  clearAllTerminals(): void

  // Pane dispose & app-shutdown teardown isolation.
  disposeTerminal(
    terminalId: string,
    record: PtyTeardownRecord,
    killRecord: (record: PtyTeardownRecord, escalate?: boolean, terminalIdOverride?: string) => void
  ): void
  killRecord(record: PtyTeardownRecord, escalate: boolean): void
  prepareShutdown(records: Array<[string, PtyTeardownRecord]>): Promise<PtyShutdownContext>
  signalShutdownDescendants(context: PtyShutdownContext): void
  getShutdownGraceTargetWaitBudgetMs(remainingGraceMs: number): number
  escalateSurvivingDescendants(context: PtyShutdownContext): Promise<PtyShutdownEscalationResult>
  drainPendingPaneCleanups(timeoutMs: number): Promise<void>
  isRecordClosedAfterShutdown(record: PtyTeardownRecord): boolean
}

export function createPtyPlatformAdapter(deps: PtyPlatformAdapterDeps): PtyPlatformAdapter {
  const targetPlatform = deps.platform ?? process.platform
  if (targetPlatform === 'win32') {
    return createWindowsPtyPlatformAdapter({ ...deps, platform: targetPlatform })
  }
  return createPosixPtyPlatformAdapter({ ...deps, platform: targetPlatform })
}
