/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Root-Cause Diagnostic (RCD) build/runtime enable switch.
 *
 * Normal dev and production builds MUST behave identically to today when RCD is
 * off (`{ enabled: false, source: 'off' }`). RCD activates ONLY when:
 *   1. The bundle was compiled with `ONWARD_ROOT_CAUSE_DIAG_BUILD=1`
 *      (`__ONWARD_ROOT_CAUSE_DIAG__ === true`, `source: 'build'`), OR
 *   2. Runtime env `ONWARD_ROOT_CAUSE_DIAG=1` is set (`source: 'env'`, used by
 *      autotests and ad-hoc diagnostic launches).
 *
 * Guarded with `typeof __ONWARD_ROOT_CAUSE_DIAG__ !== 'undefined'` so plain
 * Node unit-test loaders and VM harnesses that execute TS directly without
 * Vite `define` replacement work cleanly without ReferenceError.
 */

export type RootCauseDiagSource = 'build' | 'env' | 'off'

export interface RootCauseDiagState {
  enabled: boolean
  source: RootCauseDiagSource
}

export interface ResolveRootCauseDiagOptions {
  /** Override build-time flag (primarily for unit tests). */
  buildFlag?: boolean
  /** Override environment map (primarily for unit tests). */
  env?: Record<string, string | undefined>
}

export interface RootCauseDiagConsoleProbeAttachedProcess {
  pid: number
  name: string
  /** Sanitized process command line (populated only when `vtInput0200 === false`). */
  cmd?: string
}

export interface RootCauseDiagConsoleProbeRecord {
  terminalId: string
  ptyPid: number
  conin: number | null
  conout: number | null
  vtInput0200: boolean | null
  mouseInput0010: boolean | null
  attached: RootCauseDiagConsoleProbeAttachedProcess[]
  trigger: string
  ts: number
  error?: string
}

export interface RootCauseDiagSnapshot {
  enabled: boolean
  source: RootCauseDiagSource
  platform: string
  wheelUnansweredCountByTerminal: Record<string, number>
  wheelAnsweredCountByTerminal: Record<string, number>
  lastProbeByTerminal: Record<string, RootCauseDiagConsoleProbeRecord>
}

function readBuildTimeFlag(): boolean {
  return typeof __ONWARD_ROOT_CAUSE_DIAG__ !== 'undefined' && __ONWARD_ROOT_CAUSE_DIAG__ === true
}

function readDefaultEnv(): Record<string, string | undefined> | undefined {
  return typeof process !== 'undefined' && process && typeof process.env === 'object'
    ? process.env
    : undefined
}

export function resolveRootCauseDiag(options?: ResolveRootCauseDiagOptions): RootCauseDiagState {
  const buildFlag = options?.buildFlag !== undefined
    ? options.buildFlag === true
    : readBuildTimeFlag()
  if (buildFlag) {
    return { enabled: true, source: 'build' }
  }

  const env = options?.env !== undefined ? options.env : readDefaultEnv()
  if (env?.ONWARD_ROOT_CAUSE_DIAG === '1') {
    return { enabled: true, source: 'env' }
  }

  return { enabled: false, source: 'off' }
}

export function isRootCauseDiagEnabled(options?: ResolveRootCauseDiagOptions): boolean {
  return resolveRootCauseDiag(options).enabled
}

export const ACTIVE_TUI_PROBE_INTERVAL_MS = 15_000
export const PERIODIC_PROBE_INTERVAL_MS = 5 * 60 * 1000
export const ACTIVE_TUI_DEC_MODES: readonly number[] = [1000, 1002, 1003, 1006] as const

export interface TerminalTuiProbeActivity {
  activeDecModes: readonly number[]
  kittyFlags: number
  altScreen: boolean
}

export interface PeriodicProbeScheduleDecision {
  intervalMs: number
  trigger: 'periodic-15s' | 'periodic-5m'
  activeTui: boolean
}

/**
 * Return true when a live terminal currently has an active VT-input TUI
 * (mouse tracking DECSET 1000/1002/1003/1006, Kitty keyboard protocol flags,
 * or alternate screen buffer).
 */
export function hasActiveVtInputTui(activity: TerminalTuiProbeActivity): boolean {
  if (activity.altScreen) return true
  if (activity.kittyFlags > 0) return true
  for (const mode of activity.activeDecModes) {
    if (mode === 1000 || mode === 1002 || mode === 1003 || mode === 1006) {
      return true
    }
  }
  return false
}

/**
 * Gate `main:terminal.console-mode-lost` on active TUI / input-mode state so
 * clean TUI exits (e.g. `0x0288 -> 0x01E4` with `altScreen: false`, empty
 * `activeDecModes`, and `kittyFlags === 0`) are not misreported as console
 * mode corruption.
 */
export function shouldEmitConsoleModeLost(
  vtInputLost: boolean,
  activity: TerminalTuiProbeActivity
): boolean {
  if (!vtInputLost) return false
  return activity.altScreen || activity.activeDecModes.length > 0 || activity.kittyFlags > 0
}

/**
 * Choose periodic Windows console-mode probe cadence:
 * - 15 s (`periodic-15s`) whenever ANY live terminal has an active VT-input TUI
 * - 5 min (`periodic-5m`) when only bare shells exist
 */
export function resolvePeriodicProbeSchedule(
  liveTerminalActivities: readonly TerminalTuiProbeActivity[]
): PeriodicProbeScheduleDecision {
  const activeTui = liveTerminalActivities.some(hasActiveVtInputTui)
  return activeTui
    ? { intervalMs: ACTIVE_TUI_PROBE_INTERVAL_MS, trigger: 'periodic-15s', activeTui: true }
    : { intervalMs: PERIODIC_PROBE_INTERVAL_MS, trigger: 'periodic-5m', activeTui: false }
}

export interface TerminalProbeTrackingState {
  conin: number | null
  conout: number | null
  vtInput0200: boolean | null
  mouseInput0010: boolean | null
  attachedProcessNamesKey: string
  lastEmittedAtMs: number | null
  lastKnownConin: number | null
  lastKnownVtInput0200: boolean | null
}

export type ConsoleProbeEmitReason =
  | 'explicit-trigger'
  | 'first-sample'
  | 'changed'
  | 'heartbeat-5m'
  | 'suppressed-unchanged'

export interface ConsoleProbeEvalDecision {
  shouldEmitConsoleMode: boolean
  emitReason: ConsoleProbeEmitReason
  vtInputLost: boolean
  prevConin: number | null
  nextState: TerminalProbeTrackingState
}

/**
 * Canonical order-independent key for the set of attached console process names
 * (lowercased, deduplicated, sorted) so benign `GetConsoleProcessList` order
 * jitter does not defeat 15 s periodic diff-suppression.
 */
export function buildAttachedProcessNamesKey(
  attached: readonly RootCauseDiagConsoleProbeAttachedProcess[]
): string {
  if (attached.length === 0) return ''
  const names = new Set<string>()
  for (const proc of attached) {
    names.add(proc.name.toLowerCase())
  }
  return Array.from(names).sort().join('|')
}

/**
 * Pure gating & transition evaluator for `main:terminal.console-mode` and
 * `main:terminal.console-mode-lost`:
 * - Explicit triggers (anything other than `periodic-15s`) always emit
 *   `main:terminal.console-mode`.
 * - `periodic-15s` emits ONLY when `conin`, `conout`, `vtInput0200`,
 *   `mouseInput0010`, or the attached process-name set changed vs the previous
 *   sample, OR at least `heartbeatIntervalMs` (default 5 min) elapsed since
 *   the last emitted `main:terminal.console-mode` for this terminal.
 * - `vtInputLost` is true on the exact transition from last-known
 *   `vtInput0200 === true` to `vtInput0200 === false` (surviving intermediate
 *   `null` timeout reads), with `prevConin` carrying the prior valid `conin`.
 */
export function evaluateConsoleProbeEmission(
  prev: TerminalProbeTrackingState | null,
  rec: Pick<
    RootCauseDiagConsoleProbeRecord,
    'conin' | 'conout' | 'vtInput0200' | 'mouseInput0010' | 'attached' | 'trigger' | 'ts'
  >,
  heartbeatIntervalMs: number = PERIODIC_PROBE_INTERVAL_MS
): ConsoleProbeEvalDecision {
  const attachedProcessNamesKey = buildAttachedProcessNamesKey(rec.attached)
  const vtInputLost = prev !== null && prev.lastKnownVtInput0200 === true && rec.vtInput0200 === false
  const prevConin = vtInputLost ? prev.lastKnownConin : null

  let shouldEmitConsoleMode: boolean
  let emitReason: ConsoleProbeEmitReason

  if (rec.trigger !== 'periodic-15s') {
    shouldEmitConsoleMode = true
    emitReason = 'explicit-trigger'
  } else if (prev === null) {
    shouldEmitConsoleMode = true
    emitReason = 'first-sample'
  } else {
    const changed =
      rec.conin !== prev.conin ||
      rec.conout !== prev.conout ||
      rec.vtInput0200 !== prev.vtInput0200 ||
      rec.mouseInput0010 !== prev.mouseInput0010 ||
      attachedProcessNamesKey !== prev.attachedProcessNamesKey
    if (changed) {
      shouldEmitConsoleMode = true
      emitReason = 'changed'
    } else if (
      prev.lastEmittedAtMs === null ||
      rec.ts - prev.lastEmittedAtMs >= heartbeatIntervalMs
    ) {
      shouldEmitConsoleMode = true
      emitReason = 'heartbeat-5m'
    } else {
      shouldEmitConsoleMode = false
      emitReason = 'suppressed-unchanged'
    }
  }

  const nextState: TerminalProbeTrackingState = {
    conin: rec.conin,
    conout: rec.conout,
    vtInput0200: rec.vtInput0200,
    mouseInput0010: rec.mouseInput0010,
    attachedProcessNamesKey,
    lastEmittedAtMs: shouldEmitConsoleMode ? rec.ts : (prev?.lastEmittedAtMs ?? null),
    lastKnownConin: rec.vtInput0200 !== null ? rec.conin : (prev?.lastKnownConin ?? null),
    lastKnownVtInput0200: rec.vtInput0200 !== null ? rec.vtInput0200 : (prev?.lastKnownVtInput0200 ?? null)
  }

  return {
    shouldEmitConsoleMode,
    emitReason,
    vtInputLost,
    prevConin,
    nextState
  }
}
