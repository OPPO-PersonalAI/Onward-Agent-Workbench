/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Main-process coordinator for the Root-Cause Diagnostic (RCD) build mode.
 *
 * Strict invariant: when `isRootCauseDiagEnabled()` is false (normal dev and
 * production builds), EVERY method on `rootCauseDiagRuntime` is an immediate
 * no-op — zero listeners, zero timers, zero subprocesses, zero trace events.
 */

import { BrowserWindow, powerMonitor, screen } from 'electron'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'
import {
  evaluateConsoleProbeEmission,
  resolvePeriodicProbeSchedule,
  resolveRootCauseDiag,
  shouldEmitConsoleModeLost,
  type RootCauseDiagSnapshot,
  type RootCauseDiagState,
  type TerminalProbeTrackingState,
  type TerminalTuiProbeActivity
} from '../shared/root-cause-diag'
import {
  classifyFocusWrite,
  classifyWheelWrite
} from '../shared/terminal-diag-write-preview'
import {
  createInputModeScannerState,
  scanTerminalInputModes,
  snapshotInputModeState,
  type TerminalInputModeScannerState
} from '../shared/terminal-input-mode-scanner'
import {
  TerminalWheelUnansweredDetector
} from '../shared/terminal-wheel-unanswered-detector'
import { performanceTrace } from './performance-trace'
import { ptyManager } from './pty-manager'
import type { WindowsConsoleModeProbeCoordinator } from './windows-console-mode-probe'

const INITIAL_SPAWN_PROBE_DELAY_MS = 10_000
const UNLOCK_PROBE_DELAYS_MS = [2_000, 10_000] as const

const POWER_EVENTS = ['lock-screen', 'unlock-screen', 'suspend', 'resume'] as const
const WINDOW_EVENTS = ['resize', 'move', 'focus', 'blur', 'show', 'hide', 'minimize', 'restore'] as const

class RootCauseDiagRuntime {
  private readonly state: RootCauseDiagState = resolveRootCauseDiag()
  private started = false
  private disposed = false

  private probeCoordinator: WindowsConsoleModeProbeCoordinator | null = null
  private wheelDetector: TerminalWheelUnansweredDetector | null = null
  private readonly inputModeScanners = new Map<string, TerminalInputModeScannerState>()
  private readonly altScreenByTerminal = new Map<string, boolean>()
  private readonly lastProbeSummaryByTerminal = new Map<string, TerminalProbeTrackingState>()
  private readonly spawnProbeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly delayedProbeTimers = new Set<ReturnType<typeof setTimeout>>()
  private periodicProbeTimer: ReturnType<typeof setInterval> | null = null
  private periodicProbeMode: 'periodic-15s' | 'periodic-5m' | null = null
  private readonly cleanupCallbacks: Array<() => void> = []

  isEnabled(): boolean {
    return this.state.enabled
  }

  getState(): RootCauseDiagState {
    return this.state
  }

  /**
   * Emit startup marker and attach process-wide `powerMonitor`, `screen`, and
   * periodic probe timers. Must be called after `app.whenReady()` and
   * `performanceTrace.initialize()`.
   */
  initStartup(appVersion: string): void {
    if (!this.state.enabled || this.started || this.disposed) return
    this.started = true

    console.log(`[RootCauseDiag] enabled source=${this.state.source}`)
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_DIAG_ROOT_CAUSE_BUILD, {
      enabled: true,
      source: this.state.source,
      appVersion,
      platform: process.platform
    })

    if (process.platform === 'win32') {
      void import('./windows-console-mode-probe')
        .then(({ WindowsConsoleModeProbeCoordinator }) => {
          if (this.disposed) return
          this.probeCoordinator = new WindowsConsoleModeProbeCoordinator({
            listTargets: () => ptyManager.listLiveTerminalPids(),
            onProbeResult: (rec) => {
              const prev = this.lastProbeSummaryByTerminal.get(rec.terminalId) ?? null
              const decision = evaluateConsoleProbeEmission(prev, rec)
              this.lastProbeSummaryByTerminal.set(rec.terminalId, decision.nextState)

              if (decision.shouldEmitConsoleMode) {
                performanceTrace.record(
                  PERF_TRACE_EVENT.MAIN_TERMINAL_CONSOLE_MODE,
                  {
                    terminalId: rec.terminalId,
                    ptyPid: rec.ptyPid,
                    conin: rec.conin,
                    conout: rec.conout,
                    vtInput0200: rec.vtInput0200,
                    mouseInput0010: rec.mouseInput0010,
                    attached: rec.attached,
                    trigger: rec.trigger,
                    ...(rec.error ? { error: rec.error } : {})
                  },
                  { terminalId: rec.terminalId }
                )
              }

              if (rec.vtInput0200 === true && rec.conin !== null) {
                ptyManager.recordHealthyWindowsConin(rec.terminalId, rec.conin)
              }

              if (decision.vtInputLost) {
                const scanner = this.inputModeScanners.get(rec.terminalId)
                const modeSnap = scanner ? snapshotInputModeState(scanner) : null
                const activeDecModes = modeSnap?.activeDecModes ?? []
                const altScreen = this.altScreenByTerminal.get(rec.terminalId) ?? false
                const kittyFlags = modeSnap?.kittyFlags ?? 0
                if (shouldEmitConsoleModeLost(true, { activeDecModes, altScreen, kittyFlags })) {
                  performanceTrace.record(
                    PERF_TRACE_EVENT.MAIN_TERMINAL_CONSOLE_MODE_LOST,
                    {
                      terminalId: rec.terminalId,
                      ptyPid: rec.ptyPid,
                      prevConin: decision.prevConin,
                      conin: rec.conin,
                      conout: rec.conout,
                      attached: rec.attached,
                      activeDecModes,
                      altScreen,
                      kittyFlags,
                      trigger: rec.trigger
                    },
                    { terminalId: rec.terminalId }
                  )
                }
              }
            }
          })
          this.reschedulePeriodicProbe()
        })
        .catch((error) => {
          console.warn('[RootCauseDiag] Failed to load Windows console-mode probe:', error)
        })
    } else {
      console.log('[RootCauseDiag] console-mode probe disabled', {
        supported: false,
        platform: process.platform
      })
    }

    this.wheelDetector = new TerminalWheelUnansweredDetector({
      onWheelUnanswered: (event) => {
        performanceTrace.record(
          PERF_TRACE_EVENT.MAIN_TERMINAL_WHEEL_UNANSWERED,
          {
            terminalId: event.terminalId,
            wheelCount: event.wheelCount,
            msSinceLastOutput: event.msSinceLastOutput,
            lastResizes: event.lastResizes,
            inputModeState: event.inputModeState,
            focusState: event.focusState
          },
          { terminalId: event.terminalId }
        )
        this.probeCoordinator?.triggerProbe('wheel-unanswered')
      },
      onWheelAnsweredSummary: (summary) => {
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_TERMINAL_WHEEL_ANSWERED_SUMMARY, {
          intervalMs: summary.intervalMs,
          totalAnswered: summary.totalAnswered,
          countsByTerminal: summary.countsByTerminal
        })
      }
    })

    this.attachPowerAndDisplayListeners()
    this.reschedulePeriodicProbe()
  }

  private getLiveTerminalActivities(): TerminalTuiProbeActivity[] {
    const live = ptyManager.listLiveTerminalPids()
    const activities: TerminalTuiProbeActivity[] = []
    for (const target of live) {
      const scanner = this.inputModeScanners.get(target.terminalId)
      const snap = scanner ? snapshotInputModeState(scanner) : null
      activities.push({
        activeDecModes: snap?.activeDecModes ?? [],
        kittyFlags: snap?.kittyFlags ?? 0,
        altScreen: this.altScreenByTerminal.get(target.terminalId) ?? false
      })
    }
    return activities
  }

  private reschedulePeriodicProbe(): void {
    if (this.disposed || !this.started || !this.probeCoordinator?.isSupported()) return
    const schedule = resolvePeriodicProbeSchedule(this.getLiveTerminalActivities())
    if (this.periodicProbeTimer !== null && this.periodicProbeMode === schedule.trigger) {
      return
    }
    if (this.periodicProbeTimer !== null) {
      clearInterval(this.periodicProbeTimer)
      this.periodicProbeTimer = null
    }
    this.periodicProbeMode = schedule.trigger
    this.periodicProbeTimer = setInterval(() => {
      if (this.disposed) return
      const live = ptyManager.listLiveTerminalPids()
      if (live.length === 0) {
        this.reschedulePeriodicProbe()
        return
      }
      const currentSchedule = resolvePeriodicProbeSchedule(this.getLiveTerminalActivities())
      if (currentSchedule.trigger !== this.periodicProbeMode) {
        this.reschedulePeriodicProbe()
      }
      this.probeCoordinator?.triggerProbe(currentSchedule.trigger)
    }, schedule.intervalMs)
    this.periodicProbeTimer.unref?.()
  }

  private scheduleDelayedProbe(delayMs: number, trigger: string): void {
    if (this.disposed || !this.probeCoordinator?.isSupported()) return
    const timer = setTimeout(() => {
      this.delayedProbeTimers.delete(timer)
      if (this.disposed) return
      this.probeCoordinator?.triggerProbe(trigger)
    }, delayMs)
    timer.unref?.()
    this.delayedProbeTimers.add(timer)
  }

  private attachPowerAndDisplayListeners(): void {
    for (const evName of POWER_EVENTS) {
      const handler = () => {
        if (this.disposed) return
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_POWER_EVENT, {
          event: evName,
          platform: process.platform
        })
        if (evName === 'lock-screen') {
          this.probeCoordinator?.triggerProbe('lock-screen')
        } else if (evName === 'unlock-screen' || evName === 'resume') {
          for (const delayMs of UNLOCK_PROBE_DELAYS_MS) {
            this.scheduleDelayedProbe(delayMs, `${evName}+${Math.round(delayMs / 1000)}s`)
          }
        }
      }
      const pm = powerMonitor as unknown as NodeJS.EventEmitter
      pm.on(evName, handler)
      this.cleanupCallbacks.push(() => pm.removeListener(evName, handler))
    }

    const onDisplayAdded = (_event: Electron.Event, display: Electron.Display) => {
      if (this.disposed) return
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_DISPLAY_EVENT, {
        event: 'display-added',
        displayId: display.id,
        changedMetrics: [],
        scaleFactor: display.scaleFactor,
        bounds: display.bounds,
        workArea: display.workArea
      })
    }
    const onDisplayRemoved = (_event: Electron.Event, display: Electron.Display) => {
      if (this.disposed) return
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_DISPLAY_EVENT, {
        event: 'display-removed',
        displayId: display.id,
        changedMetrics: [],
        scaleFactor: display.scaleFactor,
        bounds: display.bounds,
        workArea: display.workArea
      })
    }
    const onDisplayMetricsChanged = (
      _event: Electron.Event,
      display: Electron.Display,
      changedMetrics: string[]
    ) => {
      if (this.disposed) return
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_DISPLAY_EVENT, {
        event: 'display-metrics-changed',
        displayId: display.id,
        changedMetrics,
        scaleFactor: display.scaleFactor,
        bounds: display.bounds,
        workArea: display.workArea
      })
      this.probeCoordinator?.triggerProbe('display-metrics-changed')
    }

    screen.on('display-added', onDisplayAdded)
    screen.on('display-removed', onDisplayRemoved)
    screen.on('display-metrics-changed', onDisplayMetricsChanged)
    this.cleanupCallbacks.push(() => {
      screen.removeListener('display-added', onDisplayAdded)
      screen.removeListener('display-removed', onDisplayRemoved)
      screen.removeListener('display-metrics-changed', onDisplayMetricsChanged)
    })
  }

  attachWindow(win: BrowserWindow): void {
    if (!this.state.enabled || this.disposed || win.isDestroyed()) return

    const windowDisposers: Array<() => void> = []
    for (const evName of WINDOW_EVENTS) {
      const handler = () => {
        if (this.disposed || win.isDestroyed()) return
        let bounds: Electron.Rectangle | null = null
        let isFocused = false
        let isVisible = false
        try {
          bounds = win.getBounds()
          isFocused = win.isFocused()
          isVisible = win.isVisible()
        } catch {
          return
        }
        performanceTrace.record(PERF_TRACE_EVENT.MAIN_WINDOW_DIAG_EVENT, {
          event: evName,
          bounds,
          isFocused,
          isVisible
        })
        if (evName === 'focus') {
          this.wheelDetector?.setWindowFocusForAll(true)
        } else if (evName === 'blur') {
          this.wheelDetector?.setWindowFocusForAll(false)
        }
      }
      // BrowserWindow.on has distinct overloads per event name; cast once cleanly.
      ;(win as unknown as NodeJS.EventEmitter).on(evName, handler)
      windowDisposers.push(() => {
        if (!win.isDestroyed()) {
          ;(win as unknown as NodeJS.EventEmitter).removeListener(evName, handler)
        }
      })
    }

    const detachAll = () => {
      for (const fn of windowDisposers.splice(0)) {
        try { fn() } catch { /* ignore */ }
      }
    }
    win.once('closed', detachAll)
    this.cleanupCallbacks.push(detachAll)
  }

  onTerminalCreate(terminalId: string): void {
    if (!this.state.enabled || this.disposed) return
    this.inputModeScanners.set(terminalId, createInputModeScannerState())
    this.altScreenByTerminal.set(terminalId, false)
    this.lastProbeSummaryByTerminal.delete(terminalId)

    const existingTimer = this.spawnProbeTimers.get(terminalId)
    if (existingTimer) clearTimeout(existingTimer)

    if (process.platform === 'win32') {
      const timer = setTimeout(() => {
        this.spawnProbeTimers.delete(terminalId)
        if (this.disposed || !ptyManager.hasLiveTerminal(terminalId)) return
        this.probeCoordinator?.triggerProbe('terminal-spawn-10s')
      }, INITIAL_SPAWN_PROBE_DELAY_MS)
      timer.unref?.()
      this.spawnProbeTimers.set(terminalId, timer)
      this.reschedulePeriodicProbe()
    }
  }

  onTerminalOutput(terminalId: string, data: string, altScreen?: boolean): void {
    if (!this.state.enabled || this.disposed || data.length === 0) return

    let altScreenChanged = false
    if (typeof altScreen === 'boolean') {
      const prevAltScreen = this.altScreenByTerminal.get(terminalId) ?? false
      if (prevAltScreen !== altScreen) {
        this.altScreenByTerminal.set(terminalId, altScreen)
        altScreenChanged = true
      }
    }

    let scanner = this.inputModeScanners.get(terminalId)
    if (!scanner) {
      scanner = createInputModeScannerState()
      this.inputModeScanners.set(terminalId, scanner)
    }
    const scan = scanTerminalInputModes(scanner, data)
    if (scan.changes.length > 0) {
      this.wheelDetector?.setInputModeState(terminalId, scan.state as unknown as Record<string, unknown>)
      performanceTrace.record(
        PERF_TRACE_EVENT.MAIN_TERMINAL_INPUT_MODE_CHANGED,
        {
          terminalId,
          changes: scan.changes,
          state: scan.state
        },
        { terminalId }
      )
    }

    if (scan.changes.length > 0 || altScreenChanged) {
      this.reschedulePeriodicProbe()
    }

    this.wheelDetector?.recordOutput(terminalId, data.length)
  }

  onTerminalWrite(terminalId: string, data: string): void {
    if (!this.state.enabled || this.disposed || typeof data !== 'string' || data.length === 0) return

    const focusDir = classifyFocusWrite(data)
    if (focusDir !== null) {
      this.wheelDetector?.setFocusState(terminalId, focusDir === 'in', focusDir)
    }

    const wheel = classifyWheelWrite(data)
    if (wheel.isWheel) {
      this.wheelDetector?.recordWheelWrite(terminalId, wheel.count)
    }
  }

  onTerminalResize(terminalId: string, cols: number, rows: number): void {
    if (!this.state.enabled || this.disposed) return
    this.wheelDetector?.recordResize(terminalId, cols, rows)
  }

  onTerminalDispose(terminalId: string): void {
    if (!this.state.enabled) return
    const timer = this.spawnProbeTimers.get(terminalId)
    if (timer) {
      clearTimeout(timer)
      this.spawnProbeTimers.delete(terminalId)
    }
    this.inputModeScanners.delete(terminalId)
    this.altScreenByTerminal.delete(terminalId)
    this.lastProbeSummaryByTerminal.delete(terminalId)
    this.wheelDetector?.disposeTerminal(terminalId)
    this.probeCoordinator?.clearTerminal(terminalId)
    this.reschedulePeriodicProbe()
  }

  getAutotestSnapshot(options?: { resetTerminalId?: string }): RootCauseDiagSnapshot {
    if (options?.resetTerminalId && this.wheelDetector) {
      this.wheelDetector.resetTerminalBurstCooldown(options.resetTerminalId)
    }
    const counts = this.wheelDetector?.getCountsSnapshot() ?? {
      wheelUnansweredCountByTerminal: {},
      wheelAnsweredCountByTerminal: {}
    }
    return {
      enabled: this.state.enabled,
      source: this.state.source,
      platform: process.platform,
      wheelUnansweredCountByTerminal: counts.wheelUnansweredCountByTerminal,
      wheelAnsweredCountByTerminal: counts.wheelAnsweredCountByTerminal,
      lastProbeByTerminal: this.probeCoordinator?.getLastProbeSnapshot() ?? {}
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    if (this.periodicProbeTimer) {
      clearInterval(this.periodicProbeTimer)
      this.periodicProbeTimer = null
    }
    this.periodicProbeMode = null
    for (const timer of this.spawnProbeTimers.values()) {
      clearTimeout(timer)
    }
    this.spawnProbeTimers.clear()
    for (const timer of this.delayedProbeTimers) {
      clearTimeout(timer)
    }
    this.delayedProbeTimers.clear()

    for (const fn of this.cleanupCallbacks.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }

    this.wheelDetector?.flushAnsweredSummary()
    this.wheelDetector?.dispose()
    this.wheelDetector = null

    this.probeCoordinator?.dispose()
    this.probeCoordinator = null

    this.inputModeScanners.clear()
    this.altScreenByTerminal.clear()
    this.lastProbeSummaryByTerminal.clear()
  }
}

export const rootCauseDiagRuntime = new RootCauseDiagRuntime()
