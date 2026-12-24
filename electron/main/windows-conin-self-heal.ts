/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Surgical event-driven Windows ConPTY `CONIN$` self-heal policy & controller.
 *
 * Root cause addressed:
 * When a Windows TUI (such as `agy` on Bubble Tea v2 / Ultraviolet) runs on
 * ConPTY (`OpenConsole.exe` or inbox `conhost.exe`) and spawns an un-isolated
 * child process that calls UCRT `_getwch_nolock` (e.g. OpenSSH `ssh.exe`
 * `readpassphrase`), the child directly opens `CONIN$` and executes
 * `SetConsoleMode(CONIN$, 0x0000)`. If the child is then hard-killed before
 * restoring `CONIN$`, `ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200)` stays stranded
 * at `0x0000` forever — breaking mouse-wheel scrolling and arrow/PageUp keys
 * while plain text + Enter continue working.
 *
 * Design invariants:
 * - Active in BOTH normal builds and Root-Cause Diagnostic (RCD) builds on
 *   `win32` (complete no-op on macOS and Linux — zero allocations, zero timers,
 *   zero Windows module imports).
 * - ZERO periodic polling timers: strictly event-driven when an unanswered SGR
 *   wheel burst (`>= 3` wheel ticks with no `>= 256 B` PTY output within
 *   1500 ms) occurs on an active alt-screen + DEC mouse-tracking TUI.
 * - ALL 4 strict guards in `decideWindowsConinSelfHeal(...)` MUST pass before
 *   invoking the atomic CAS-guarded `SetConsoleMode` restore helper.
 */

import type {
  RootCauseDiagConsoleProbeAttachedProcess,
  RootCauseDiagConsoleProbeRecord
} from '../shared/root-cause-diag.ts'
import { classifyWheelWrite } from '../shared/terminal-diag-write-preview.ts'
import {
  createInputModeScannerState,
  scanTerminalInputModes,
  snapshotInputModeState,
  type TerminalInputModeScannerState
} from '../shared/terminal-input-mode-scanner.ts'
import {
  TerminalWheelUnansweredDetector,
  WHEEL_ANSWER_MIN_OUTPUT_BYTES,
  WHEEL_BURST_MIN_COUNT,
  type WheelUnansweredEvent
} from '../shared/terminal-wheel-unanswered-detector.ts'
import type {
  ConsoleProbeTarget,
  WindowsConsoleInputRestoreOptions,
  WindowsConsoleInputRestoreResult
} from './windows-console-mode-probe.ts'

export const WINDOWS_CONIN_HEAL_COOLDOWN_MS = 15_000
export const WINDOWS_CONIN_HEAL_MIN_WHEEL_COUNT = WHEEL_BURST_MIN_COUNT
export const WINDOWS_CONIN_HEAL_DEC_MOUSE_MODES: readonly number[] = [1000, 1002, 1003, 1006] as const
export const WINDOWS_CONIN_VT_INPUT_BIT = 0x0200
export const WINDOWS_CONIN_DEFAULT_TARGET_MODE = 0x0288 // ENABLE_VIRTUAL_TERMINAL_INPUT | ENABLE_EXTENDED_FLAGS | ENABLE_WINDOW_INPUT

/**
 * Interactive authentication / passphrase / privilege-elevation tools that
 * legitimately manipulate `CONIN$` while waiting for user input. While any of
 * these processes remain attached to the target console, self-heal MUST defer.
 *
 * Background/host processes (`python`, `powershell`, `pwsh`, `agy`, `node`,
 * `cmd`, `conhost`, `openconsole`) are deliberately NOT in this list because
 * long-running background daemons commonly stay attached after an interactive
 * prompt child (e.g. `ssh.exe`) has been terminated.
 */
export const WINDOWS_CONIN_BLOCKING_EXACT_NAMES: readonly string[] = [
  'ssh',
  'sftp',
  'scp',
  'plink',
  'pscp',
  'psftp',
  'gpg',
  'gpg2',
  'openssl',
  'sudo',
  'runas',
  'net',
  'net1',
  'kinit',
  'passwd',
  'ssh-add',
  'ssh-keygen'
] as const

export const WINDOWS_CONIN_BLOCKING_PREFIXES: readonly string[] = [
  'pinentry',
  'git-credential-'
] as const

const BLOCKING_EXACT_SET: ReadonlySet<string> = new Set(WINDOWS_CONIN_BLOCKING_EXACT_NAMES)

/** Pattern list passed down to the atomic Win32 restore helper for TOCTOU defense. */
export const WINDOWS_CONIN_BLOCKING_CHILD_PATTERNS: readonly string[] = [
  ...WINDOWS_CONIN_BLOCKING_EXACT_NAMES,
  ...WINDOWS_CONIN_BLOCKING_PREFIXES.map((prefix) => `${prefix}*`)
]

export interface WindowsConinPreProbeContext {
  platform: NodeJS.Platform
  altScreen: boolean
  activeDecModes: readonly number[]
  wheelCount: number
  inFlight: boolean
  nowMs: number
  lastHealAttemptAtMs: number | null
  cooldownMs?: number
}

export interface WindowsConinSelfHealDecisionInput extends WindowsConinPreProbeContext {
  conin: number | null
  vtInput0200: boolean | null
  mouseInput0010: boolean | null
  attached: readonly Pick<RootCauseDiagConsoleProbeAttachedProcess, 'name'>[]
  lastHealthyTuiConin?: number | null
}

export type WindowsConinSelfHealDecisionReason =
  | 'heal'
  | 'non-win32'
  | 'not-alt-screen'
  | 'no-mouse-tracking'
  | 'insufficient-wheel-burst'
  | 'in-flight'
  | 'cooldown'
  | 'probe-unavailable'
  | 'conin-not-zero'
  | 'vt-input-active'
  | 'mouse-input-active'
  | 'blocking-child-attached'

export interface WindowsConinSelfHealDecision {
  shouldHeal: boolean
  reason: WindowsConinSelfHealDecisionReason
  targetConin: number | null
  blockingChildren: string[]
}

export interface WindowsConinSelfHealTracePayload {
  terminalId: string
  healed: boolean
  prevConin: number | null
  nextConin: number | null
  targetConin: number | null
  reason: string
  durationMs: number
}

/**
 * Normalize an attached Windows process name (stripping directory prefixes,
 * whitespace, case, and trailing `.exe`).
 */
export function normalizeConsoleProcessBaseName(name: string | null | undefined): string {
  if (typeof name !== 'string') return ''
  const base = name.replace(/^.*[/\\]/, '').trim().toLowerCase()
  if (!base) return ''
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

/**
 * Return true iff `name` matches an interactive auth/prompt child that should
 * temporarily block `CONIN$` self-heal while attached.
 */
export function isBlockingInteractiveChildProcess(name: string | null | undefined): boolean {
  const norm = normalizeConsoleProcessBaseName(name)
  if (!norm) return false
  if (BLOCKING_EXACT_SET.has(norm)) return true
  for (const prefix of WINDOWS_CONIN_BLOCKING_PREFIXES) {
    if (norm.startsWith(prefix)) return true
  }
  return false
}

/**
 * Return deduplicated, sorted normalized names of any attached blocking
 * interactive child processes.
 */
export function findBlockingInteractiveChildren(
  attached: readonly Pick<RootCauseDiagConsoleProbeAttachedProcess, 'name'>[]
): string[] {
  if (!Array.isArray(attached) || attached.length === 0) return []
  const matches = new Set<string>()
  for (const proc of attached) {
    if (!proc) continue
    if (isBlockingInteractiveChildProcess(proc.name)) {
      matches.add(normalizeConsoleProcessBaseName(proc.name))
    }
  }
  return Array.from(matches).sort()
}

/**
 * Return true iff at least one DEC mouse-tracking private mode
 * (`1000 | 1002 | 1003 | 1006`) is currently enabled.
 */
export function hasActiveDecMouseTracking(activeDecModes: readonly number[]): boolean {
  for (const mode of activeDecModes) {
    if (mode === 1000 || mode === 1002 || mode === 1003 || mode === 1006) {
      return true
    }
  }
  return false
}

/**
 * Choose the target `CONIN$` bitmask to write when healing:
 * preserves `lastHealthyTuiConin` whenever it was recorded with
 * `ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200)` set; otherwise falls back to
 * `0x0288` (`ENABLE_VIRTUAL_TERMINAL_INPUT | ENABLE_EXTENDED_FLAGS | ENABLE_WINDOW_INPUT`).
 */
export function resolveWindowsConinHealTarget(
  lastHealthyTuiConin: number | null | undefined
): number {
  if (
    typeof lastHealthyTuiConin === 'number' &&
    Number.isInteger(lastHealthyTuiConin) &&
    lastHealthyTuiConin > 0 &&
    lastHealthyTuiConin <= 0xffff &&
    (lastHealthyTuiConin & WINDOWS_CONIN_VT_INPUT_BIT) !== 0
  ) {
    return lastHealthyTuiConin
  }
  return WINDOWS_CONIN_DEFAULT_TARGET_MODE
}

/**
 * Guards 1 + 2 evaluated BEFORE spawning an on-demand read-only probe so
 * non-Windows hosts, non-TUI terminals, insufficient bursts, in-flight heals,
 * and cooled-down terminals pay zero subprocess overhead.
 */
export function canAttemptWindowsConinPreProbe(
  ctx: WindowsConinPreProbeContext
): { allow: boolean; reason: WindowsConinSelfHealDecisionReason } {
  if (ctx.platform !== 'win32') {
    return { allow: false, reason: 'non-win32' }
  }
  if (!ctx.altScreen) {
    return { allow: false, reason: 'not-alt-screen' }
  }
  if (!hasActiveDecMouseTracking(ctx.activeDecModes)) {
    return { allow: false, reason: 'no-mouse-tracking' }
  }
  if (!Number.isFinite(ctx.wheelCount) || ctx.wheelCount < WINDOWS_CONIN_HEAL_MIN_WHEEL_COUNT) {
    return { allow: false, reason: 'insufficient-wheel-burst' }
  }
  if (ctx.inFlight) {
    return { allow: false, reason: 'in-flight' }
  }
  const cooldownMs = ctx.cooldownMs ?? WINDOWS_CONIN_HEAL_COOLDOWN_MS
  if (
    ctx.lastHealAttemptAtMs !== null &&
    ctx.nowMs - ctx.lastHealAttemptAtMs < cooldownMs
  ) {
    return { allow: false, reason: 'cooldown' }
  }
  return { allow: true, reason: 'heal' }
}

/**
 * Pure 4-guard decision table governing whether `SetConsoleMode(CONIN$, ...)`
 * is allowed to execute for a Windows terminal after an on-demand probe.
 *
 * ALL 4 guards must pass:
 * 1. `platform === 'win32'`, `altScreen === true`, DEC mouse tracking (`1000|1002|1003|1006`) active.
 * 2. Unanswered SGR wheel burst (`wheelCount >= 3`), not in-flight, outside 15 s cooldown.
 * 3. Probe confirms `conin === 0` (`vtInput0200 === false` and `mouseInput0010 === false`)
 *    and ZERO transient blocking interactive auth/prompt children attached.
 * 4. Resolves validated target `CONIN$` mode (`lastHealthyTuiConin` with `0x0200`, else `0x0288`).
 */
export function decideWindowsConinSelfHeal(
  input: WindowsConinSelfHealDecisionInput
): WindowsConinSelfHealDecision {
  const pre = canAttemptWindowsConinPreProbe(input)
  if (!pre.allow) {
    return {
      shouldHeal: false,
      reason: pre.reason,
      targetConin: null,
      blockingChildren: []
    }
  }

  if (input.conin === null || !Number.isFinite(input.conin)) {
    return {
      shouldHeal: false,
      reason: 'probe-unavailable',
      targetConin: null,
      blockingChildren: []
    }
  }
  if (input.conin !== 0) {
    return {
      shouldHeal: false,
      reason: 'conin-not-zero',
      targetConin: null,
      blockingChildren: []
    }
  }
  if (input.vtInput0200 !== false) {
    return {
      shouldHeal: false,
      reason: 'vt-input-active',
      targetConin: null,
      blockingChildren: []
    }
  }
  if (input.mouseInput0010 !== false) {
    return {
      shouldHeal: false,
      reason: 'mouse-input-active',
      targetConin: null,
      blockingChildren: []
    }
  }

  const blockingChildren = findBlockingInteractiveChildren(input.attached)
  if (blockingChildren.length > 0) {
    return {
      shouldHeal: false,
      reason: 'blocking-child-attached',
      targetConin: null,
      blockingChildren
    }
  }

  return {
    shouldHeal: true,
    reason: 'heal',
    targetConin: resolveWindowsConinHealTarget(input.lastHealthyTuiConin),
    blockingChildren: []
  }
}

interface TerminalConinTrackState {
  altScreen: boolean
  scanner: TerminalInputModeScannerState
  lastHealthyTuiConin: number | null
  lastHealAttemptAtMs: number | null
}

export interface WindowsConinSelfHealControllerOptions {
  platform?: NodeJS.Platform
  resolvePtyPid: (terminalId: string) => number | null
  probeTarget: (
    target: ConsoleProbeTarget,
    trigger: string
  ) => Promise<RootCauseDiagConsoleProbeRecord | null>
  restoreInputMode: (
    pid: number,
    targetConin: number,
    options?: WindowsConsoleInputRestoreOptions
  ) => Promise<WindowsConsoleInputRestoreResult>
  onHealAttempt?: (payload: WindowsConinSelfHealTracePayload) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  cooldownMs?: number
  responseTimeoutMs?: number
}

/**
 * Strictly event-driven Windows `CONIN$` self-heal coordinator.
 *
 * - Complete no-op on non-`win32` platforms (allocates zero trackers/timers).
 * - Zero background polling intervals (`answeredSummaryIntervalMs: 0`).
 * - Maintains lightweight per-terminal `altScreen` + DEC mouse-tracking state
 *   and unanswered-wheel detection in BOTH normal builds and RCD builds.
 */
export class WindowsConinSelfHealController {
  private readonly platform: NodeJS.Platform
  private readonly enabled: boolean
  private readonly resolvePtyPid: (terminalId: string) => number | null
  private readonly probeTarget: (
    target: ConsoleProbeTarget,
    trigger: string
  ) => Promise<RootCauseDiagConsoleProbeRecord | null>
  private readonly restoreInputMode: (
    pid: number,
    targetConin: number,
    options?: WindowsConsoleInputRestoreOptions
  ) => Promise<WindowsConsoleInputRestoreResult>
  private readonly onHealAttempt?: (payload: WindowsConinSelfHealTracePayload) => void
  private readonly now: () => number
  private readonly cooldownMs: number

  private readonly terminals = new Map<string, TerminalConinTrackState>()
  private readonly inFlightTerminals = new Set<string>()
  private readonly wheelDetector: TerminalWheelUnansweredDetector | null
  private disposed = false

  constructor(options: WindowsConinSelfHealControllerOptions) {
    this.platform = options.platform ?? process.platform
    this.enabled = this.platform === 'win32'
    this.resolvePtyPid = options.resolvePtyPid
    this.probeTarget = options.probeTarget
    this.restoreInputMode = options.restoreInputMode
    this.onHealAttempt = options.onHealAttempt
    this.now = options.now ?? Date.now
    this.cooldownMs = options.cooldownMs ?? WINDOWS_CONIN_HEAL_COOLDOWN_MS

    if (this.enabled) {
      this.wheelDetector = new TerminalWheelUnansweredDetector({
        now: this.now,
        setTimer: options.setTimer,
        clearTimer: options.clearTimer,
        responseTimeoutMs: options.responseTimeoutMs,
        unansweredCooldownMs: this.cooldownMs,
        answeredSummaryIntervalMs: 0,
        answerMinOutputBytes: WHEEL_ANSWER_MIN_OUTPUT_BYTES,
        onWheelUnanswered: (event) => {
          void this.handleWheelUnanswered(event)
        }
      })
    } else {
      this.wheelDetector = null
    }
  }

  isEnabled(): boolean {
    return this.enabled && !this.disposed
  }

  private getOrCreate(terminalId: string): TerminalConinTrackState {
    let state = this.terminals.get(terminalId)
    if (!state) {
      state = {
        altScreen: false,
        scanner: createInputModeScannerState(),
        lastHealthyTuiConin: null,
        lastHealAttemptAtMs: null
      }
      this.terminals.set(terminalId, state)
    }
    return state
  }

  onTerminalCreate(terminalId: string): void {
    if (!this.enabled || this.disposed) return
    this.terminals.set(terminalId, {
      altScreen: false,
      scanner: createInputModeScannerState(),
      lastHealthyTuiConin: null,
      lastHealAttemptAtMs: null
    })
  }

  onTerminalOutput(terminalId: string, data: string, altScreen?: boolean): void {
    if (!this.enabled || this.disposed || data.length === 0) return
    const state = this.getOrCreate(terminalId)
    if (typeof altScreen === 'boolean') {
      state.altScreen = altScreen
    }
    scanTerminalInputModes(state.scanner, data)
    this.wheelDetector?.recordOutput(terminalId, data.length, this.now())
  }

  onTerminalWrite(terminalId: string, data: string): void {
    if (!this.enabled || this.disposed || typeof data !== 'string' || data.length < 6) return
    const state = this.terminals.get(terminalId)
    if (!state || !state.altScreen) return
    const wheel = classifyWheelWrite(data)
    if (!wheel.isWheel) return
    const activeDecModes = snapshotInputModeState(state.scanner).activeDecModes
    if (!hasActiveDecMouseTracking(activeDecModes)) return
    this.wheelDetector?.recordWheelWrite(terminalId, wheel.count, this.now())
  }

  onTerminalResize(terminalId: string, cols: number, rows: number): void {
    if (!this.enabled || this.disposed) return
    if (!this.terminals.has(terminalId)) return
    this.wheelDetector?.recordResize(terminalId, cols, rows, this.now())
  }

  /**
   * Record a healthy TUI `CONIN$` mode observed externally (e.g. by RCD probes)
   * so self-heal can restore the exact previously active VT-input mode.
   */
  recordHealthyConin(terminalId: string, conin: number | null): void {
    if (!this.enabled || this.disposed) return
    if (
      typeof conin !== 'number' ||
      !Number.isInteger(conin) ||
      conin <= 0 ||
      conin > 0xffff ||
      (conin & WINDOWS_CONIN_VT_INPUT_BIT) === 0
    ) {
      return
    }
    const state = this.terminals.get(terminalId)
    if (!state || !state.altScreen) return
    const activeDecModes = snapshotInputModeState(state.scanner).activeDecModes
    if (!hasActiveDecMouseTracking(activeDecModes)) return
    state.lastHealthyTuiConin = conin
  }

  onTerminalDispose(terminalId: string): void {
    if (!this.enabled) return
    this.terminals.delete(terminalId)
    this.inFlightTerminals.delete(terminalId)
    this.wheelDetector?.disposeTerminal(terminalId)
  }

  clearAllTerminals(): void {
    if (!this.enabled) return
    for (const terminalId of Array.from(this.terminals.keys())) {
      this.onTerminalDispose(terminalId)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.terminals.clear()
    this.inFlightTerminals.clear()
    this.wheelDetector?.dispose()
  }

  /**
   * Execute the event-driven 4-guard self-heal flow for an unanswered wheel
   * burst. Publicly awaitable for deterministic unit testing.
   */
  async handleWheelUnanswered(event: WheelUnansweredEvent): Promise<WindowsConinSelfHealTracePayload | null> {
    if (!this.enabled || this.disposed) return null
    const { terminalId, wheelCount } = event
    const state = this.terminals.get(terminalId)
    if (!state) return null

    const activeDecModes = snapshotInputModeState(state.scanner).activeDecModes
    const triggerAt = this.now()
    const prevHealAttemptAtMs = state.lastHealAttemptAtMs

    const pre = canAttemptWindowsConinPreProbe({
      platform: this.platform,
      altScreen: state.altScreen,
      activeDecModes,
      wheelCount,
      inFlight: this.inFlightTerminals.has(terminalId),
      nowMs: triggerAt,
      lastHealAttemptAtMs: prevHealAttemptAtMs,
      cooldownMs: this.cooldownMs
    })
    if (!pre.allow) return null

    const ptyPid = this.resolvePtyPid(terminalId)
    if (ptyPid === null || !Number.isInteger(ptyPid) || ptyPid <= 0) return null

    this.inFlightTerminals.add(terminalId)
    state.lastHealAttemptAtMs = triggerAt
    const startedAt = this.now()

    try {
      const probe = await this.probeTarget({ terminalId, ptyPid }, 'conin-self-heal-check')
      if (this.disposed) return null
      const liveState = this.terminals.get(terminalId)
      if (!liveState || this.resolvePtyPid(terminalId) !== ptyPid) return null

      const liveActiveDecModes = snapshotInputModeState(liveState.scanner).activeDecModes
      if (
        probe &&
        probe.conin !== null &&
        probe.vtInput0200 === true &&
        liveState.altScreen &&
        hasActiveDecMouseTracking(liveActiveDecModes)
      ) {
        liveState.lastHealthyTuiConin = probe.conin
      }

      const decision = decideWindowsConinSelfHeal({
        platform: this.platform,
        altScreen: liveState.altScreen,
        activeDecModes: liveActiveDecModes,
        wheelCount,
        inFlight: false,
        nowMs: triggerAt,
        lastHealAttemptAtMs: prevHealAttemptAtMs,
        cooldownMs: this.cooldownMs,
        conin: probe?.conin ?? null,
        vtInput0200: probe?.vtInput0200 ?? null,
        mouseInput0010: probe?.mouseInput0010 ?? null,
        attached: probe?.attached ?? [],
        lastHealthyTuiConin: liveState.lastHealthyTuiConin
      })

      if (!decision.shouldHeal || decision.targetConin === null) {
        if (decision.reason === 'blocking-child-attached') {
          const deferredPayload: WindowsConinSelfHealTracePayload = {
            terminalId,
            healed: false,
            prevConin: probe?.conin ?? null,
            nextConin: probe?.conin ?? null,
            targetConin: null,
            reason: decision.reason,
            durationMs: Math.max(0, this.now() - startedAt)
          }
          this.onHealAttempt?.(deferredPayload)
          return deferredPayload
        }
        return null
      }

      const restore = await this.restoreInputMode(ptyPid, decision.targetConin, {
        blockingProcessNames: WINDOWS_CONIN_BLOCKING_CHILD_PATTERNS
      })
      if (
        restore.healed &&
        restore.nextConin !== null &&
        (restore.nextConin & WINDOWS_CONIN_VT_INPUT_BIT) !== 0
      ) {
        liveState.lastHealthyTuiConin = restore.nextConin
      }

      const tracePayload: WindowsConinSelfHealTracePayload = {
        terminalId,
        healed: restore.healed,
        prevConin: restore.prevConin,
        nextConin: restore.nextConin,
        targetConin: restore.targetConin,
        reason: restore.reason,
        durationMs: Math.max(0, this.now() - startedAt)
      }
      this.onHealAttempt?.(tracePayload)
      return tracePayload
    } catch {
      const errorPayload: WindowsConinSelfHealTracePayload = {
        terminalId,
        healed: false,
        prevConin: null,
        nextConin: null,
        targetConin: null,
        reason: 'heal-exception',
        durationMs: Math.max(0, this.now() - startedAt)
      }
      this.onHealAttempt?.(errorPayload)
      return errorPayload
    } finally {
      this.inFlightTerminals.delete(terminalId)
    }
  }
}
