/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Windows (`win32`) `PtyPlatformAdapter` implementation.
 *
 * Isolates all Windows-specific terminal plumbing away from `PtyManager`:
 *   - Default shell discovery (`pwsh.exe` -> `powershell.exe` -> `cmd.exe`)
 *   - `cmd.exe` PROMPT OSC 9;9 integration & UNC spawn workaround
 *   - ConPTY bundled DLL capability flag & runtime metadata reporting
 *   - Chunked large-write pacing for ConPTY pipe safety
 *   - `WindowsConinSelfHealController` + lazy `windows-console-mode-probe` loading
 *   - Fast teardown hooks (`node-pty` `_agent`) & descendant process-tree sweeping
 */

import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { win32 } from 'path'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names.ts'
import { resolveWindowsCmdUncSpawn } from '../../src/utils/terminal-command.ts'
import { resolveTerminalPlatformProfile } from '../shared/terminal-platform-profile.ts'
import { listProcessTable } from './process-table.ts'
import {
  selectWindowsDescendantRows,
  verifyWindowsDescendantTargets,
  type ProcessTableRow
} from './quit-activity.ts'
import { isolateWindowsShellArgsForAutotest } from './terminal-env.ts'
import { WindowsConinSelfHealController } from './windows-conin-self-heal.ts'
import { getActiveWindowsConptyRuntimeInfo } from './windows-conpty-runtime-info.ts'
import type {
  PtyPlatformAdapter,
  PtyPlatformAdapterDeps,
  PtyPreparedSpawnCommand,
  PtyShellKind,
  PtyShutdownContext,
  PtyShutdownEscalationResult,
  PtyTeardownRecord,
  ShellIntegrationMode
} from './pty-platform-adapter.ts'

const WINDOWS_CHUNK_SIZE = 8 * 1024
const WINDOWS_CHUNK_DELAY_MS = 1
const WINDOWS_PROMPT_INPUT_SETTLE_MS = 500
const PROCESS_TABLE_SNAPSHOT_BUDGET_MS = 250

type WindowsConsoleModeProbeModule = typeof import('./windows-console-mode-probe')
let windowsConsoleModeProbeModulePromise: Promise<WindowsConsoleModeProbeModule> | null = null

function loadWindowsConsoleModeProbeModule(): Promise<WindowsConsoleModeProbeModule> {
  if (!windowsConsoleModeProbeModulePromise) {
    windowsConsoleModeProbeModulePromise = import('./windows-console-mode-probe')
  }
  return windowsConsoleModeProbeModulePromise
}

async function snapshotProcessTable(budgetMs: number = PROCESS_TABLE_SNAPSHOT_BUDGET_MS): Promise<ProcessTableRow[] | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      listProcessTable(),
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

function isCmdShell(shell: string): boolean {
  const lower = shell.toLowerCase()
  return lower.includes('cmd') && !lower.includes('powershell') && !lower.includes('pwsh')
}

// Prefer PowerShell on Windows, fall back to cmd.exe.
export function resolveWindowsShell(env: NodeJS.ProcessEnv = process.env): string {
  // Try pwsh.exe (PowerShell 7+) first, then powershell.exe (Windows PowerShell 5.x).
  for (const candidate of ['pwsh.exe', 'powershell.exe']) {
    try {
      const resolved = execFileSync('where', [candidate], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000
      })
        .toString()
        .trim()
        .split(/\r?\n/)[0]
      if (resolved) return resolved
    } catch {
      continue
    }
  }
  return env.COMSPEC || 'cmd.exe'
}

export function applyWindowsFastTeardownHooks(record: PtyTeardownRecord): void {
  const agent = (record.pty as unknown as {
    _agent?: {
      _innerPid?: number
      _getConsoleProcessList?: () => Promise<number[]>
      _flushDataAndCleanUp?: () => void
      _cleanUpProcess?: () => void
      _conoutSocketWorker?: {
        _drainDataAndClose?: () => void
        _destroySocket?: () => Promise<void>
      }
    }
  })._agent
  if (!agent) return
  if (typeof agent._getConsoleProcessList === 'function') {
    const shellPid = typeof record.pty.pid === 'number' && record.pty.pid > 0
      ? record.pty.pid
      : (typeof agent._innerPid === 'number' && agent._innerPid > 0 ? agent._innerPid : 0)
    agent._getConsoleProcessList = () => Promise.resolve(shellPid > 0 ? [shellPid] : [])
  }
  if (typeof agent._cleanUpProcess === 'function') {
    agent._flushDataAndCleanUp = () => { agent._cleanUpProcess?.() }
  }
  if (agent._conoutSocketWorker && typeof agent._conoutSocketWorker._destroySocket === 'function') {
    agent._conoutSocketWorker._drainDataAndClose = () => {
      void agent._conoutSocketWorker?._destroySocket?.()
    }
  }
}

export function createWindowsPtyPlatformAdapter(deps: PtyPlatformAdapterDeps): PtyPlatformAdapter {
  const env = deps.env ?? process.env
  const profile = resolveTerminalPlatformProfile({ platform: 'win32', env })
  const useConptyDll = profile.windowsUseConptyDll
  const autotestWindowsCleanShell =
    env.ONWARD_AUTOTEST === '1' && env.ONWARD_AUTOTEST_WINDOWS_CLEAN_SHELL === '1'
  const pendingWindowsPaneCleanups = new Set<Promise<void>>()

  const coninSelfHealer = new WindowsConinSelfHealController({
    platform: 'win32',
    resolvePtyPid: deps.resolvePtyPid,
    probeTarget: async (target, trigger) => {
      const mod = await loadWindowsConsoleModeProbeModule()
      const records = await mod.probeWindowsConsoleModesBatch([target], trigger)
      return records[0] ?? null
    },
    restoreInputMode: async (pid, targetConin, options) => {
      const mod = await loadWindowsConsoleModeProbeModule()
      return mod.restoreWindowsConsoleInputMode(pid, targetConin, options)
    },
    onHealAttempt: (payload) => {
      deps.recordTrace(
        PERF_TRACE_EVENT.MAIN_TERMINAL_CONSOLE_MODE_HEALED,
        { ...payload },
        { terminalId: payload.terminalId }
      )
    }
  })

  /**
   * Under `useConptyDll: true`, `node-pty`'s native `PtyKill` closes the
   * pseudoconsole and terminates only the top-level shell handle. Snapshot the
   * Windows descendant tree first, close/kill the PTY, give console-attached
   * children a short grace window to exit on `CTRL_CLOSE_EVENT`, then
   * re-verify PID + executable name before force-terminating any survivors.
   */
  async function terminateWindowsPaneWithDescendants(
    terminalId: string,
    record: PtyTeardownRecord,
    shellPid: number,
    killRecord: (record: PtyTeardownRecord, escalate?: boolean, terminalIdOverride?: string) => void
  ): Promise<void> {
    const startedAt = Date.now()
    let descendantRows: ProcessTableRow[] = []
    const table = await snapshotProcessTable(PROCESS_TABLE_SNAPSHOT_BUDGET_MS)
    const snapshotOk = table !== null
    if (table) {
      descendantRows = selectWindowsDescendantRows(table, [shellPid], process.pid)
    }

    applyWindowsFastTeardownHooks(record)
    killRecord(record, false, terminalId)
    record.exitDisposable.dispose()

    if (descendantRows.length === 0) {
      if (!snapshotOk) {
        deps.recordTrace(PERF_TRACE_EVENT.MAIN_PTY_WINDOWS_TREE_CLEANUP, {
          terminalId,
          shellPid,
          snapshotOk: false,
          descendantCount: 0,
          survivingCount: 0,
          escalatedCount: 0,
          durationMs: Date.now() - startedAt
        })
      }
      return
    }

    const descendantPids = descendantRows.map((row) => row.pid)
    await deps.waitForPidsExit(descendantPids, 150)

    const surviving = descendantRows.filter((row) => deps.isPidAlive(row.pid))
    let escalatedPids: number[] = []
    let verifySnapshotOk = true
    if (surviving.length > 0) {
      const fresh = await snapshotProcessTable(PROCESS_TABLE_SNAPSHOT_BUDGET_MS)
      verifySnapshotOk = fresh !== null
      if (fresh) {
        escalatedPids = verifyWindowsDescendantTargets(surviving, fresh, process.pid)
      }
      for (const pid of escalatedPids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* exited after verification */ }
      }
      if (escalatedPids.length > 0) {
        await deps.waitForPidsExit(escalatedPids, 100)
      }
    }

    deps.recordTrace(PERF_TRACE_EVENT.MAIN_PTY_WINDOWS_TREE_CLEANUP, {
      terminalId,
      shellPid,
      snapshotOk,
      verifySnapshotOk,
      descendantCount: descendantRows.length,
      survivingCount: surviving.length,
      escalatedCount: escalatedPids.length,
      durationMs: Date.now() - startedAt
    })
  }

  return {
    platform: 'win32',
    promptInputSettleMs: WINDOWS_PROMPT_INPUT_SETTLE_MS,
    largeWriteChunkSize: WINDOWS_CHUNK_SIZE,
    largeWriteChunkDelayMs: WINDOWS_CHUNK_DELAY_MS,
    useConptyDll,

    resolveDefaultShell(): string {
      return resolveWindowsShell(env)
    },

    getDefaultShellArgs(): string[] {
      return []
    },

    detectShellKind(command: string): PtyShellKind {
      const name = win32.basename(command).toLowerCase()
      if (name === 'pwsh' || name === 'pwsh.exe' || name === 'powershell' || name === 'powershell.exe') {
        return 'powershell'
      }
      if (name === 'cmd' || name === 'cmd.exe') {
        return 'cmd'
      }
      return 'unknown'
    },

    getExtraPathDirs(): string[] {
      const extras: string[] = []
      const appData = env.APPDATA || ''
      if (appData) extras.push(win32.join(appData, 'npm'))
      extras.push('C:\\Program Files\\nodejs')
      return extras
    },

    getPlatformShellIntegration(
      shell: string,
      isCustomCommand: boolean
    ): { env: Record<string, string>; mode: ShellIntegrationMode } | null {
      if (!isCustomCommand && isCmdShell(shell)) {
        // $e = ESC, $P = current path, $e\ = ST (string terminator), $G = >
        return {
          env: { PROMPT: '$e]9;9;$P$e\\$P$G' },
          mode: 'cmd-prompt-env'
        }
      }
      return null
    },

    prepareSpawnCommand(params): PtyPreparedSpawnCommand {
      let execArgs = params.execArgs
      if (autotestWindowsCleanShell) {
        execArgs = isolateWindowsShellArgsForAutotest(params.shellKind, execArgs)
      }
      const cmdUncSpawn = resolveWindowsCmdUncSpawn({
        platform: 'win32',
        shellKind: params.shellKind,
        execArgs,
        cwd: params.cwd,
        fallbackCandidates: [
          homedir(),
          env.USERPROFILE,
          env.SystemRoot,
          env.WINDIR,
          'C:\\'
        ]
      })
      return {
        spawnArgs: cmdUncSpawn.spawnArgs,
        spawnCwd: cmdUncSpawn.spawnCwd,
        extraEnv: cmdUncSpawn.applied ? cmdUncSpawn.extraEnv : {}
      }
    },

    getSpawnOptionsExtra(): Record<string, unknown> {
      return useConptyDll ? { useConptyDll: true } : {}
    },

    getEnvSanitizedTraceExtra(): Record<string, unknown> {
      const conptyRuntime = useConptyDll ? getActiveWindowsConptyRuntimeInfo() : null
      return {
        useConptyDll,
        conptyRuntimeManagedBy: conptyRuntime?.managedBy ?? null,
        conptyRuntimeVersion: conptyRuntime?.version ?? null
      }
    },

    getSpawnTraceExtra(): Record<string, unknown> {
      return { useConptyDll }
    },

    onTerminalCreate(terminalId: string): void {
      coninSelfHealer.onTerminalCreate(terminalId)
    },

    onTerminalOutput(terminalId: string, data: string, altScreen?: boolean): void {
      coninSelfHealer.onTerminalOutput(terminalId, data, altScreen)
    },

    onTerminalWrite(terminalId: string, data: string): void {
      coninSelfHealer.onTerminalWrite(terminalId, data)
    },

    onTerminalResize(terminalId: string, cols: number, rows: number): void {
      coninSelfHealer.onTerminalResize(terminalId, cols, rows)
    },

    onTerminalDispose(terminalId: string): void {
      coninSelfHealer.onTerminalDispose(terminalId)
    },

    recordHealthyInputMode(terminalId: string, conin: number | null): void {
      coninSelfHealer.recordHealthyConin(terminalId, conin)
    },

    clearAllTerminals(): void {
      coninSelfHealer.clearAllTerminals()
    },

    disposeTerminal(terminalId, record, killRecord): void {
      const shellPid = typeof record.pty.pid === 'number' && record.pty.pid > 0 ? record.pty.pid : 0
      const shouldSweepWinTree = useConptyDll && !record.exited && shellPid > 0
      if (shouldSweepWinTree) {
        const cleanupTask = terminateWindowsPaneWithDescendants(terminalId, record, shellPid, killRecord)
          .catch(() => { /* best-effort teardown */ })
          .finally(() => { pendingWindowsPaneCleanups.delete(cleanupTask) })
        pendingWindowsPaneCleanups.add(cleanupTask)
      } else {
        applyWindowsFastTeardownHooks(record)
        killRecord(record, false, terminalId)
        record.exitDisposable.dispose()
      }
    },

    killRecord(record: PtyTeardownRecord, escalate: boolean): void {
      const pid = record.pty.pid
      if (escalate) {
        if (typeof pid === 'number' && pid > 0) {
          try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
        }
      } else {
        record.pty.kill()
      }
    },

    async prepareShutdown(records): Promise<PtyShutdownContext> {
      const shellPids = records
        .map(([, record]) => record.pty.pid)
        .filter((pid): pid is number => typeof pid === 'number' && pid > 0)
      for (const [, record] of records) {
        applyWindowsFastTeardownHooks(record)
      }
      let winDescendantTargets: ProcessTableRow[] = []
      if (shellPids.length > 0) {
        const table = await snapshotProcessTable()
        if (table) {
          winDescendantTargets = selectWindowsDescendantRows(table, shellPids, process.pid)
        }
      }
      return {
        targetPids: winDescendantTargets.map((target) => target.pid),
        descendantTargetCount: winDescendantTargets.length,
        state: winDescendantTargets
      }
    },

    signalShutdownDescendants(): void {
      // Windows ConPTY closes attached console handles on PtyKill; no POSIX SIGHUP.
    },

    getShutdownGraceTargetWaitBudgetMs(remainingGraceMs: number): number {
      return Math.min(50, Math.max(0, remainingGraceMs))
    },

    async escalateSurvivingDescendants(context: PtyShutdownContext): Promise<PtyShutdownEscalationResult> {
      const winDescendantTargets = (context.state as ProcessTableRow[]) ?? []
      const survivingTargets = winDescendantTargets.filter((target) => deps.isPidAlive(target.pid))
      if (survivingTargets.length === 0) {
        return { survivingCount: 0, escalatedPids: [] }
      }
      const fresh = await snapshotProcessTable()
      const escalatedPids = fresh ? verifyWindowsDescendantTargets(survivingTargets, fresh, process.pid) : []
      for (const pid of escalatedPids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* exited after verification */ }
      }
      return {
        survivingCount: survivingTargets.length,
        escalatedPids
      }
    },

    async drainPendingPaneCleanups(timeoutMs: number): Promise<void> {
      if (pendingWindowsPaneCleanups.size === 0) return
      await Promise.race([
        Promise.allSettled(Array.from(pendingWindowsPaneCleanups)),
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, timeoutMs)))
      ])
    },

    isRecordClosedAfterShutdown(record: PtyTeardownRecord): boolean {
      const shellDeadOnWin =
        typeof record.pty.pid === 'number' &&
        record.pty.pid > 0 &&
        !deps.isPidAlive(record.pty.pid)
      return record.exited || shellDeadOnWin
    }
  }
}
