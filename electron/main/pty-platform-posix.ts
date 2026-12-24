/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * POSIX (`darwin` / `linux`) `PtyPlatformAdapter` implementation.
 *
 * Intentionally imports zero Windows-specific modules (no ConPTY metadata,
 * no CONIN$ self-heal, no Windows console-mode probe, no cmd/PowerShell helpers).
 */

import { homedir } from 'os'
import { join } from 'path'
import { listProcessTableDetailed } from './process-table.ts'
import {
  selectHangupEscalationTargets,
  verifyEscalationTargets,
  type DetailedProcessRow,
  type HangupEscalationTarget
} from './quit-activity.ts'
import type {
  PtyPlatformAdapter,
  PtyPlatformAdapterDeps,
  PtyPreparedSpawnCommand,
  PtyShellKind,
  PtyShutdownContext,
  PtyShutdownEscalationResult,
  PtyTeardownRecord
} from './pty-platform-adapter.ts'

const POSIX_PROMPT_INPUT_SETTLE_MS = 150
const PROCESS_TABLE_SNAPSHOT_BUDGET_MS = 250

async function snapshotDetailedTable(budgetMs: number = PROCESS_TABLE_SNAPSHOT_BUDGET_MS): Promise<DetailedProcessRow[] | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      listProcessTableDetailed(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs)
        timer.unref?.()
      })
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createPosixPtyPlatformAdapter(deps: PtyPlatformAdapterDeps): PtyPlatformAdapter {
  const targetPlatform = deps.platform ?? process.platform
  const env = deps.env ?? process.env

  return {
    platform: targetPlatform,
    promptInputSettleMs: POSIX_PROMPT_INPUT_SETTLE_MS,
    largeWriteChunkSize: null,
    largeWriteChunkDelayMs: 0,
    useConptyDll: false,

    resolveDefaultShell(): string {
      return env.SHELL || '/bin/bash'
    },

    getDefaultShellArgs(isCustomCommand: boolean): string[] {
      // Launch the default shell as a login shell so profile files (.zprofile,
      // .bash_profile, .profile) are sourced when launched from Finder/Dock.
      return isCustomCommand ? [] : ['-l']
    },

    detectShellKind(): PtyShellKind {
      return 'posix'
    },

    getExtraPathDirs(): string[] {
      return [
        join(homedir(), '.local', 'bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/opt/local/bin',
        '/usr/local/sbin'
      ]
    },

    getPlatformShellIntegration(): null {
      return null
    },

    prepareSpawnCommand(params): PtyPreparedSpawnCommand {
      return {
        spawnArgs: params.execArgs,
        spawnCwd: params.cwd,
        extraEnv: {}
      }
    },

    getSpawnOptionsExtra(): Record<string, unknown> {
      return {}
    },

    getEnvSanitizedTraceExtra(): Record<string, unknown> {
      return {}
    },

    getSpawnTraceExtra(): Record<string, unknown> {
      return {}
    },

    onTerminalCreate(): void {},
    onTerminalOutput(): void {},
    onTerminalWrite(): void {},
    onTerminalResize(): void {},
    onTerminalDispose(): void {},
    recordHealthyInputMode(): void {},
    clearAllTerminals(): void {},

    disposeTerminal(terminalId, record, killRecord): void {
      killRecord(record, false, terminalId)
      record.exitDisposable.dispose()
    },

    killRecord(record: PtyTeardownRecord, escalate: boolean): void {
      const pid = record.pty.pid
      if (escalate) {
        if (typeof pid === 'number' && pid > 0) {
          try { process.kill(-pid, 'SIGKILL') } catch { /* process may not be group leader */ }
          try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
        }
        try { record.pty.kill('SIGKILL') } catch { /* ignore */ }
      } else {
        record.pty.kill()
      }
    },

    async prepareShutdown(records): Promise<PtyShutdownContext> {
      const shellPids = records
        .map(([, record]) => record.pty.pid)
        .filter((pid): pid is number => typeof pid === 'number' && pid > 0)
      let targets: HangupEscalationTarget[] = []
      if (shellPids.length > 0) {
        const table = await snapshotDetailedTable()
        if (table) targets = selectHangupEscalationTargets(table, shellPids)
      }
      return {
        targetPids: targets.map((target) => target.pid),
        descendantTargetCount: targets.length,
        state: targets
      }
    },

    signalShutdownDescendants(context: PtyShutdownContext): void {
      const targets = (context.state as HangupEscalationTarget[]) ?? []
      for (const pgid of new Set(targets.map((target) => target.pgid))) {
        try { process.kill(-pgid, 'SIGHUP') } catch { /* group already gone */ }
      }
    },

    getShutdownGraceTargetWaitBudgetMs(remainingGraceMs: number): number {
      return Math.max(0, remainingGraceMs)
    },

    async escalateSurvivingDescendants(context: PtyShutdownContext): Promise<PtyShutdownEscalationResult> {
      const targets = (context.state as HangupEscalationTarget[]) ?? []
      const survivingTargets = targets.filter((target) => deps.isPidAlive(target.pid))
      if (survivingTargets.length === 0) {
        return { survivingCount: 0, escalatedPids: [] }
      }
      const fresh = await snapshotDetailedTable()
      const escalatedPids = fresh ? verifyEscalationTargets(survivingTargets, fresh) : []
      for (const pid of escalatedPids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* exited after verification */ }
      }
      return {
        survivingCount: survivingTargets.length,
        escalatedPids
      }
    },

    async drainPendingPaneCleanups(): Promise<void> {
      // POSIX pane disposal is synchronous; nothing to drain.
    },

    isRecordClosedAfterShutdown(record: PtyTeardownRecord): boolean {
      return record.exited
    }
  }
}
