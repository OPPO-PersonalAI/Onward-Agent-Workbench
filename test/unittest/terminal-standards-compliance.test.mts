/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Paired unit tests for renderer-side terminal standards compliance:
 *   - Hardware 8-column tab stops (`tabStopWidth: 8`, terminfo `xterm-256color` `it#8`)
 *   - VT510 `DECST8C` (`CSI ? 5 W`) tab-stop restoration after `TBC` (`CSI 3 g`)
 *   - Unicode 11 emoji & CJK width tables via `@xterm/addon-unicode11`
 *   - `ED 3` (`CSI 3 J`) scroll-sticking unlock preserving `Viewport._sync` `setScrollPosition`
 *   - DEC Mode 2026 (`?2026h` / `?2026l`) cross-call sync-boundary preservation & visibility yield
 *   - Cursor-safe coding-agent session-reuse mode reset sequence & manager wiring
 *   - Shared WebGL atlas patch monotonic version bump parity (`.js` / `.mjs`)
 *
 * Usage: node --experimental-strip-types test/unittest/terminal-standards-compliance.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import xterm from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import type { IUnicodeVersionProvider, Terminal as XTerm } from '@xterm/xterm'

import {
  DEFAULT_TERMINAL_TAB_STOP_WIDTH,
  SESSION_REUSE_MODE_RESET_SEQUENCE,
  activateUnicode11,
  applyTerminalStandards,
  buildSessionReuseModeResetSequence,
  createSyncBoundaryState,
  hasNonDefaultScrollRegionOrOriginMode,
  registerDecst8cHandler,
  registerEd3ScrollUnlockHandler,
  resetTerminalTabStops,
  takePendingDataChunkPreservingSyncBoundary
} from '../../src/terminal/terminal-standards.ts'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const require = createRequire(import.meta.url)

function writeAsync(terminal: XTerm, data: string): Promise<void> {
  return new Promise((resolveWrite) => {
    terminal.write(data, () => resolveWrite())
  })
}

function createMockTerminal(options?: {
  cols?: number
  rows?: number
  initialTabStopWidth?: number
  exposeInternalCore?: boolean
  bufferType?: 'normal' | 'alternate'
  baseY?: number
  viewportY?: number
  isUserScrolling?: boolean
  latestYDisp?: number | undefined
}) {
  const cols = options?.cols ?? 80
  const rows = options?.rows ?? 24
  const exposeCore = options?.exposeInternalCore ?? true

  let tabStopWidth = options?.initialTabStopWidth ?? DEFAULT_TERMINAL_TAB_STOP_WIDTH
  let optionChangeCallbacks = 0

  const normalTabs: Record<number, boolean> = {}
  const altTabs: Record<number, boolean> = {}
  const rebuildTabs = () => {
    for (const k of Object.keys(normalTabs)) delete normalTabs[Number(k)]
    for (const k of Object.keys(altTabs)) delete altTabs[Number(k)]
    for (let col = 0; col < cols; col += tabStopWidth) {
      normalTabs[col] = true
      altTabs[col] = true
    }
  }
  rebuildTabs()

  const csiHandlers: Array<{
    ident: { prefix?: string; final: string }
    cb: (params: Array<number | number[]>) => boolean
  }> = []

  const registeredUnicodeProviders = new Map<string, IUnicodeVersionProvider>()
  let activeUnicodeVersion = '6'

  const activeBuffer = {
    type: options?.bufferType ?? 'normal',
    baseY: options?.baseY ?? 0,
    viewportY: options?.viewportY ?? 0
  }

  // Models real xterm 6.0 Viewport.queueSync() -> rAF _sync(this._latestYDisp)
  // (`if (e !== this._latestYDisp) setScrollPosition({ scrollTop: e * cellHeight })`).
  const setScrollPositionCalls: Array<{ scrollTop: number }> = []
  let queuedRafCallback: (() => void) | null = null
  const cellHeight = 18

  const viewport = {
    _latestYDisp: options?.latestYDisp as number | undefined,
    queueSync(y?: number) {
      if (y !== undefined) {
        viewport._latestYDisp = y
      }
      if (queuedRafCallback === null) {
        queuedRafCallback = () => {
          queuedRafCallback = null
          viewport._sync(viewport._latestYDisp)
        }
      }
    },
    _sync(e: number = activeBuffer.viewportY) {
      if (e !== viewport._latestYDisp) {
        setScrollPositionCalls.push({ scrollTop: e * cellHeight })
      }
    }
  }

  const core = {
    _bufferService: {
      isUserScrolling: options?.isUserScrolling ?? false,
      buffers: {
        setupTabStops: () => {
          rebuildTabs()
        }
      }
    },
    _viewport: viewport
  }

  const terminalObj = {
    cols,
    rows,
    options: {
      get tabStopWidth() {
        return tabStopWidth
      },
      set tabStopWidth(next: number) {
        // Mirror xterm OptionsService: identical assignment is a no-op!
        if (next === tabStopWidth) return
        tabStopWidth = next
        optionChangeCallbacks += 1
        rebuildTabs()
      }
    },
    buffer: {
      active: activeBuffer
    },
    parser: {
      registerCsiHandler(
        ident: { prefix?: string; final: string },
        cb: (params: Array<number | number[]>) => boolean
      ) {
        const entry = { ident, cb }
        csiHandlers.push(entry)
        return {
          dispose: () => {
            const idx = csiHandlers.indexOf(entry)
            if (idx >= 0) csiHandlers.splice(idx, 1)
          }
        }
      }
    },
    unicode: {
      register(provider: IUnicodeVersionProvider) {
        registeredUnicodeProviders.set(provider.version, provider)
      },
      get activeVersion() {
        return activeUnicodeVersion
      },
      set activeVersion(version: string) {
        assert.ok(registeredUnicodeProviders.has(version), `Unicode provider ${version} not registered`)
        activeUnicodeVersion = version
      }
    },
    loadAddon(addon: { activate: (term: unknown) => void }) {
      addon.activate(terminalObj)
    },
    ...(exposeCore ? { _core: core } : {})
  }

  return {
    terminal: terminalObj as unknown as XTerm,
    normalTabs,
    altTabs,
    activeBuffer,
    core,
    viewport,
    setScrollPositionCalls,
    registeredUnicodeProviders,
    runQueuedRaf: () => {
      if (queuedRafCallback) {
        const cb = queuedRafCallback
        queuedRafCallback = null
        cb()
      }
    },
    getOptionChangeCount: () => optionChangeCallbacks,
    clearAllTabsLikeTbc: () => {
      for (const k of Object.keys(normalTabs)) delete normalTabs[Number(k)]
      for (const k of Object.keys(altTabs)) delete altTabs[Number(k)]
    },
    dispatchCsi(prefix: string | undefined, final: string, params: number[]): boolean {
      for (let i = csiHandlers.length - 1; i >= 0; i--) {
        const h = csiHandlers[i]
        if (h.ident.prefix === prefix && h.ident.final === final) {
          if (h.cb(params)) return true
        }
      }
      return false
    }
  }
}

function loadSessionManagerForTest() {
  const perfTraceTaskCalls: Array<{ event: string; data: unknown; terminalId: string }> = []
  const perfTraceDiagnosticCalls: Array<{ event: string; data: unknown }> = []
  const schedulerEvents: Array<{ op: string; id: string; source?: string }> = []
  const heldTargets = new Set<string>()
  const onParsedCallbacks: Array<{ id: string; cb: () => void }> = []

  class StubOutputScheduler {
    registerTarget() {}
    unregisterTarget(id: string) {
      heldTargets.delete(id)
      schedulerEvents.push({ op: 'unregisterTarget', id })
    }
    removeDirty(id: string) {
      heldTargets.delete(id)
      schedulerEvents.push({ op: 'removeDirty', id })
    }
    markDirty(id: string) {
      if (heldTargets.has(id)) {
        schedulerEvents.push({ op: 'markDirty-held', id })
        return
      }
      schedulerEvents.push({ op: 'markDirty-enqueued', id })
    }
    holdYieldedTarget(id: string, source = 'flush') {
      heldTargets.add(id)
      schedulerEvents.push({ op: 'holdYieldedTarget', id, source })
      const cb = () => {
        heldTargets.delete(id)
        schedulerEvents.push({ op: 'onParsed-fired', id, source })
      }
      onParsedCallbacks.push({ id, cb })
      return cb
    }
  }

  const inputAdapterResets: string[] = []
  class StubInputAdapter {
    reset(reason = 'reset') {
      inputAdapterResets.push(reason)
    }
  }

  function loadTsModule(relPath: string, deps: Record<string, unknown>, globals: Record<string, unknown> = {}) {
    const absPath = resolve(REPO_ROOT, relPath)
    const compiled = ts.transpileModule(readFileSync(absPath, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: absPath
    }).outputText
    const mod: { exports: Record<string, unknown> } = { exports: {} }
    vm.runInNewContext(
      compiled,
      {
        module: mod,
        exports: mod.exports,
        performance,
        console,
        require: (name: string) => {
          assert.ok(Object.hasOwn(deps, name), `Unexpected dependency in ${relPath}: ${name}`)
          return deps[name]
        },
        ...globals
      },
      { filename: absPath }
    )
    return mod.exports
  }

  const perfTraceNames = { PERF_TRACE_EVENT }
  const terminalThemes = loadTsModule('src/themes/terminal-themes.ts', {})
  const resizeScheduler = loadTsModule('src/terminal/terminal-resize-scheduler.ts', {})
  const wheelDiagnostic = loadTsModule('src/terminal/terminal-wheel-diagnostic.ts', {})
  const mouseHoverGate = loadTsModule('src/terminal/terminal-mouse-hover-gate.ts', {})
  const terminalHiddenTrim = loadTsModule('electron/shared/terminal-hidden-trim.ts', {})
  const releaseDebugGates = loadTsModule('electron/shared/release-debug-gates.ts', {})
  const terminalStandardsMod = loadTsModule('src/terminal/terminal-standards.ts', {
    '@xterm/addon-unicode11': { Unicode11Addon }
  })

  const windowStub = {
    setInterval: () => 0,
    clearTimeout: () => {},
    setTimeout: () => 0,
    electronAPI: {
      platform: 'linux',
      debug: { autotest: false },
      terminal: {
        onData() {},
        onExit() {},
        onGetBufferRequest() {},
        setBufferFastPath() {},
        setOutputVisibility() {},
        write() {},
        notifyInteractiveInput() {}
      }
    }
  }

  class NoopAddon {
    activate() {}
    dispose() {}
  }

  const sessionMgrMod = loadTsModule(
    'src/terminal/terminal-session-manager.ts',
    {
      '@xterm/xterm': xterm,
      '@xterm/addon-fit': { FitAddon: NoopAddon },
      '@xterm/addon-web-links': { WebLinksAddon: NoopAddon },
      '@xterm/addon-search': { SearchAddon: NoopAddon },
      '../components/Terminal/oscCwdAddon': { installOscCwdAddon() {} },
      '../themes/terminal-themes': terminalThemes,
      '../utils/externalLink': {},
      '../utils/perf-monitor': { perfMonitor: { recordXtermWrite() {} } },
      '../utils/perf-trace': {
        perfTraceTask: (event: string, data: unknown, terminalId: string) => {
          perfTraceTaskCalls.push({ event, data, terminalId })
        },
        perfTraceDiagnostic: (event: string, data: unknown) => {
          perfTraceDiagnosticCalls.push({ event, data })
        }
      },
      '../utils/perf-trace-names': perfTraceNames,
      '../utils/performance-trace': {
        performanceTrace: {
          nowUs: () => 0,
          getActiveTerminalFlow: () => null,
          recordInstant() {},
          recordComplete() {},
          recordFlowEnd() {},
          summarizeText: () => ({ themeHash: 'redacted' })
        }
      },
      './input-priority-lane': { inputPriorityLane: { noteFocusedTaskInput() {} } },
      './terminal-output-scheduler': {
        TerminalOutputScheduler: StubOutputScheduler,
        classifyAutomatedTerminalProtocolReply: () => null,
        containsTerminalEscapeSequence: (s: string) => s.includes('\x1b') || s.includes('\x9b'),
        findSafeTerminalChunkSplitIndex: (data: string, limit: number) => ({
          index: Math.min(data.length, limit),
          backoffBytes: 0,
          reason: 'none'
        })
      },
      './terminal-renderer-lifecycle': {
        createTerminalRendererPolicy: () => ({}),
        TerminalRendererLifecycle: class {
          activate() {}
          deactivate() {}
        }
      },
      './terminal-input-adapter': { TerminalInputAdapter: StubInputAdapter },
      './terminal-renderer-surface-policy': {},
      './terminal-resize-scheduler': resizeScheduler,
      './terminal-wheel-diagnostic': wheelDiagnostic,
      './terminal-mouse-hover-gate': mouseHoverGate,
      './terminal-standards': terminalStandardsMod,
      '../../electron/shared/terminal-hidden-trim.ts': terminalHiddenTrim,
      '../../electron/shared/release-debug-gates': releaseDebugGates
    },
    { window: windowStub, navigator: { userAgent: 'Node unit test' } }
  )

  return {
    TerminalSessionManager: sessionMgrMod.TerminalSessionManager as new () => Record<string, any>,
    PERF_TRACE_EVENT: perfTraceNames.PERF_TRACE_EVENT as Record<string, string>,
    perfTraceTaskCalls,
    perfTraceDiagnosticCalls,
    schedulerEvents,
    heldTargets,
    onParsedCallbacks,
    inputAdapterResets
  }
}

test('TST-U01: DEFAULT_TERMINAL_TAB_STOP_WIDTH is 8, wired into both sites, and resetSessionModes runs only after launch succeeds', () => {
  assert.equal(DEFAULT_TERMINAL_TAB_STOP_WIDTH, 8)

  const sessionMgrSrc = readFileSync(
    resolve(REPO_ROOT, 'src/terminal/terminal-session-manager.ts'),
    'utf8'
  )
  const terminalTsxSrc = readFileSync(
    resolve(REPO_ROOT, 'src/components/Terminal/Terminal.tsx'),
    'utf8'
  )
  const gridTsxSrc = readFileSync(
    resolve(REPO_ROOT, 'src/components/TerminalGrid/TerminalGrid.tsx'),
    'utf8'
  )

  const expectedTabStopRe = new RegExp(`tabStopWidth:\\s*${DEFAULT_TERMINAL_TAB_STOP_WIDTH}\\b`)
  assert.match(sessionMgrSrc, expectedTabStopRe)
  assert.doesNotMatch(sessionMgrSrc, /tabStopWidth:\s*4\b/)
  assert.match(sessionMgrSrc, /applyTerminalStandards\(terminal/)
  assert.match(sessionMgrSrc, /resetSessionModes\(id:\s*string\)/)

  assert.match(terminalTsxSrc, expectedTabStopRe)
  assert.doesNotMatch(terminalTsxSrc, /tabStopWidth:\s*4\b/)
  assert.match(terminalTsxSrc, /allowProposedApi:\s*true/)
  assert.match(terminalTsxSrc, /applyTerminalStandards\(terminal/)

  // handleLaunchCodingAgent must only reset modes AFTER codingAgent.launch succeeds
  const launchIdx = gridTsxSrc.indexOf('window.electronAPI.codingAgent.launch(')
  const failureGuardIdx = gridTsxSrc.indexOf('if (!result.success)', launchIdx)
  const resetIdx = gridTsxSrc.indexOf('terminalSessionManager.resetSessionModes(codingAgentTerminalId)')
  assert.ok(launchIdx > 0 && failureGuardIdx > launchIdx && resetIdx > failureGuardIdx,
    'resetSessionModes must run strictly after codingAgent.launch succeeds')

  // Baseline reset sequence clears private modes + SGR + in-band DECST8C without moving cursor or wiping scrollback
  for (const seq of [
    '\x1b[?2026l', '\x1b[?2004l', '\x1b[?1047l',
    '\x1b[?1000l', '\x1b[?1002l', '\x1b[?1003l', '\x1b[?1004l', '\x1b[?1006l', '\x1b[?1016l',
    '\x1b[?1l', '\x1b[?66l', '\x1b[?25h', '\x1b[?7h', '\x1b[0m', '\x1b[?5W'
  ]) {
    assert.ok(SESSION_REUSE_MODE_RESET_SEQUENCE.includes(seq), `missing reset sequence ${JSON.stringify(seq)}`)
  }
  assert.ok(!SESSION_REUSE_MODE_RESET_SEQUENCE.includes('\x1b[?1049l'), 'normal baseline must not emit ?1049l (jumps cursor)')
  assert.ok(!SESSION_REUSE_MODE_RESET_SEQUENCE.includes('\x1b[?6l'), 'normal baseline must not emit ?6l unconditionally')
  assert.ok(!SESSION_REUSE_MODE_RESET_SEQUENCE.includes('\x1b[r'), 'normal baseline must not emit CSI r unconditionally')
  assert.ok(!SESSION_REUSE_MODE_RESET_SEQUENCE.includes('\x1b[3J'), 'must not wipe user scrollback')
})

test('TST-U02: DECST8C (CSI ? 5 W) restores 8-column tab stops on both buffers even after CSI 3 g (TBC)', () => {
  const mock = createMockTerminal({ cols: 32, initialTabStopWidth: 8, exposeInternalCore: true })
  const disposable = registerDecst8cHandler(mock.terminal)

  mock.clearAllTabsLikeTbc()
  assert.deepEqual(Object.keys(mock.normalTabs), [])
  assert.deepEqual(Object.keys(mock.altTabs), [])

  assert.equal(mock.dispatchCsi('?', 'W', [3]), false)
  assert.equal(mock.dispatchCsi('?', 'W', [5, 1]), false)
  assert.deepEqual(Object.keys(mock.normalTabs), [])

  assert.equal(mock.dispatchCsi('?', 'W', [5]), true)
  const expectedStops = { 0: true, 8: true, 16: true, 24: true }
  assert.deepEqual(mock.normalTabs, expectedStops)
  assert.deepEqual(mock.altTabs, expectedStops)

  disposable.dispose()
  assert.equal(mock.dispatchCsi('?', 'W', [5]), false)
})

test('TST-U03: resetTerminalTabStops forces OptionsService rebuild when _core is absent', () => {
  const mock = createMockTerminal({ cols: 24, initialTabStopWidth: 8, exposeInternalCore: false })
  mock.clearAllTabsLikeTbc()
  assert.deepEqual(Object.keys(mock.normalTabs), [])

  resetTerminalTabStops(mock.terminal)
  assert.equal(mock.terminal.options.tabStopWidth, 8)
  assert.ok(mock.getOptionChangeCount() >= 2, 'must toggle option value to bypass OptionsService no-op')
  assert.deepEqual(mock.normalTabs, { 0: true, 8: true, 16: true })
  assert.deepEqual(mock.altTabs, { 0: true, 8: true, 16: true })
})

test('TST-U04: Unicode 11 addon assigns width 2 to modern emojis & CJK, width 1 to ASCII, width 0 to combining marks, and reports fallback', () => {
  const mock = createMockTerminal()
  const addon = activateUnicode11(mock.terminal)
  assert.ok(addon, 'Unicode11Addon must activate')
  assert.equal(mock.terminal.unicode.activeVersion, '11')

  const provider = mock.registeredUnicodeProviders.get('11')
  assert.ok(provider, 'Unicode 11 provider must be registered')

  for (const ch of ['🚀', '✅', '⚡', '🔥', '🧪', '📋', '🔍', '✨']) {
    const cp = ch.codePointAt(0)!
    assert.equal(provider.wcwidth(cp), 2, `expected width 2 for ${ch} (U+${cp.toString(16).toUpperCase()})`)
  }
  // Construct CJK sample dynamically via code points (keeps test source free of literal Han characters).
  for (const ch of Array.from(String.fromCodePoint(0x4e2d, 0x6587, 0x6d4b, 0x8bd5))) {
    assert.equal(provider.wcwidth(ch.codePointAt(0)!), 2, `expected width 2 for CJK U+${ch.codePointAt(0)!.toString(16)}`)
  }
  for (const ch of ['A', 'z', '0', ' ', '|']) {
    assert.equal(provider.wcwidth(ch.codePointAt(0)!), 1, `expected width 1 for ASCII ${ch}`)
  }
  assert.equal(provider.wcwidth(0x0301), 0)
  assert.equal(provider.wcwidth(0x00), 0)
  assert.equal(provider.wcwidth(0x1b), 0)

  // Verify onFallback callback fires when loadAddon throws
  const brokenTerminal = {
    loadAddon() {
      throw new Error('unicode11 load failed')
    }
  } as unknown as XTerm
  let fallbackError: unknown = null
  const failedAddon = activateUnicode11(brokenTerminal, {
    onFallback: (err) => {
      fallbackError = err
    }
  })
  assert.equal(failedAddon, null)
  assert.ok(fallbackError instanceof Error && fallbackError.message.includes('unicode11 load failed'))
})

test('TST-U05: CSI 3 J (ED 3) keeps _latestYDisp undefined into rAF Viewport._sync so setScrollPosition({ scrollTop: 0 }) actually runs', async () => {
  const mock = createMockTerminal({
    bufferType: 'normal',
    baseY: 60,
    viewportY: 20,
    isUserScrolling: true,
    latestYDisp: 20
  })
  const disposable = registerEd3ScrollUnlockHandler(mock.terminal)

  // CSI 2 J must NOT unlock user scrolling or clear _latestYDisp
  assert.equal(mock.dispatchCsi(undefined, 'J', [2]), false)
  assert.equal(mock.core._bufferService.isUserScrolling, true)
  assert.equal(mock.viewport._latestYDisp, 20)

  // CSI 3 J returns false (native xterm ED 3 runs), unlocks isUserScrolling, and clears _latestYDisp
  assert.equal(mock.dispatchCsi(undefined, 'J', [3]), false)
  assert.equal(mock.core._bufferService.isUserScrolling, false)
  assert.equal(mock.viewport._latestYDisp, undefined)

  // Simulate xterm 6.0 native eraseInDisplay(3): trim lines to baseY=0, viewportY=0,
  // fire _onScroll.fire(0) -> Viewport.queueSync() (no arg -> schedules rAF _sync(this._latestYDisp)).
  mock.activeBuffer.baseY = 0
  mock.activeBuffer.viewportY = 0
  mock.viewport.queueSync()

  // Drain microtasks BEFORE rAF: _latestYDisp MUST remain undefined (setting it to 0
  // in a microtask would cause rAF _sync(0) to see `0 !== 0 === false` and skip setScrollPosition!).
  await new Promise((resolveMicrotask) => queueMicrotask(() => resolveMicrotask(undefined)))
  assert.equal(mock.viewport._latestYDisp, undefined, '_latestYDisp must not be overwritten to 0 before rAF _sync')

  // Execute queued rAF: Viewport._sync(undefined) defaults e=0, sees `0 !== undefined`, calls setScrollPosition(0)
  mock.runQueuedRaf()
  assert.equal(mock.setScrollPositionCalls.length, 1, 'rAF Viewport._sync must invoke setScrollPosition')
  assert.deepEqual(mock.setScrollPositionCalls[0], { scrollTop: 0 })

  // Alternate buffer CSI 3 J must not touch isUserScrolling
  mock.activeBuffer.type = 'alternate'
  mock.core._bufferService.isUserScrolling = true
  assert.equal(mock.dispatchCsi(undefined, 'J', [3]), false)
  assert.equal(mock.core._bufferService.isUserScrolling, true)

  disposable.dispose()
})

test('TST-U06: applyTerminalStandards installs Unicode 11, DECST8C, and ED 3 unlock together', () => {
  const mock = createMockTerminal({ cols: 24, initialTabStopWidth: 8, isUserScrolling: true })
  const reg = applyTerminalStandards(mock.terminal)
  assert.ok(reg.unicode11Addon)
  assert.equal(mock.terminal.unicode.activeVersion, '11')

  mock.clearAllTabsLikeTbc()
  assert.equal(mock.dispatchCsi('?', 'W', [5]), true)
  assert.deepEqual(mock.normalTabs, { 0: true, 8: true, 16: true })

  assert.equal(mock.dispatchCsi(undefined, 'J', [3]), false)
  assert.equal(mock.core._bufferService.isUserScrolling, false)

  for (const d of reg.disposables) d.dispose()
})

test('TST-U07: buildSessionReuseModeResetSequence preserves normal-buffer cursor, resets DECOM/DECSTBM safely, exits alt screen, and restores 8-col tabs in-band', async () => {
  const terminal = new xterm.Terminal({
    cols: 40,
    rows: 10,
    tabStopWidth: 8,
    allowProposedApi: true
  })
  const reg = applyTerminalStandards(terminal)
  try {
    // 1. Normal buffer with cursor at (11, 2) and dirty private modes + cleared tab stops (CSI 3 g)
    await writeAsync(terminal, 'line1\r\nline2\r\nhello world')
    await writeAsync(terminal, '\x1b[?2026h\x1b[?2004h\x1b[?1000h\x1b[?1004h\x1b[?1h\x1b[?25l\x1b[?7l\x1b[3g')
    assert.equal(terminal.buffer.active.type, 'normal')
    assert.equal(terminal.buffer.active.cursorX, 11)
    assert.equal(terminal.buffer.active.cursorY, 2)
    assert.equal(hasNonDefaultScrollRegionOrOriginMode(terminal), false)

    await writeAsync(
      terminal,
      buildSessionReuseModeResetSequence({ isAlternateBuffer: false, resetScrollMargins: false })
    )
    assert.equal(terminal.buffer.active.type, 'normal')
    assert.equal(terminal.buffer.active.cursorX, 11, 'normal-buffer cursorX must not jump to 0')
    assert.equal(terminal.buffer.active.cursorY, 2, 'normal-buffer cursorY must not jump to 0')
    assert.equal(terminal.modes.bracketedPasteMode, false)
    assert.equal(terminal.modes.applicationCursorKeysMode, false)
    assert.equal(terminal.modes.sendFocusMode, false)
    assert.equal(terminal.modes.mouseTrackingMode, 'none')
    assert.equal(terminal.modes.wraparoundMode, true)

    // Verify in-band DECST8C restored 8-column tab stops: tab from col 11 advances to col 16
    await writeAsync(terminal, '\t')
    assert.equal(terminal.buffer.active.cursorX, 16, 'in-band CSI ? 5 W must restore 8-column tab stops')

    // 2. Normal buffer with custom scroll region (3..8) + origin mode (?6h)
    await writeAsync(terminal, '\x1b[3;8r\x1b[?6h\x1b[2;6H')
    assert.equal(terminal.buffer.active.cursorX, 5)
    assert.equal(terminal.buffer.active.cursorY, 3)
    assert.equal(hasNonDefaultScrollRegionOrOriginMode(terminal), true)

    await writeAsync(
      terminal,
      buildSessionReuseModeResetSequence({ isAlternateBuffer: false, resetScrollMargins: true })
    )
    assert.equal(terminal.modes.originMode, false)
    assert.equal(hasNonDefaultScrollRegionOrOriginMode(terminal), false)
    assert.equal(terminal.buffer.active.cursorX, 5, 'DECSC/DECRC margin reset must preserve cursorX')
    assert.equal(terminal.buffer.active.cursorY, 3, 'DECSC/DECRC margin reset must preserve cursorY')

    // 3. Alternate buffer (?1049h) exits cleanly back to normal buffer and restores pre-alt cursor (5, 3)
    await writeAsync(terminal, '\x1b[?1049hALT_SCREEN_BODY')
    assert.equal(terminal.buffer.active.type, 'alternate')
    await writeAsync(terminal, buildSessionReuseModeResetSequence({ isAlternateBuffer: true }))
    assert.equal(terminal.buffer.active.type, 'normal')
    assert.equal(terminal.buffer.active.cursorX, 5)
    assert.equal(terminal.buffer.active.cursorY, 3)
  } finally {
    for (const d of reg.disposables) d.dispose()
    terminal.dispose()
  }
})

test('TST-U08: TerminalSessionManager.resetSessionModes clears pendingData, removeDirty, syncBoundaryState, resets inputAdapter, preserves normal cursor, and traces', async () => {
  const env = loadSessionManagerForTest()
  const manager = new env.TerminalSessionManager()
  const session = manager.createSession('task-reset', {
    theme: 'vscode-dark',
    fontSize: 14,
    fontFamily: 'monospace'
  })

  try {
    assert.equal(session.terminal.unicode.activeVersion, '11')
    await writeAsync(session.terminal, 'prompt> \x1b[?2004h\x1b[?1004h\x1b[3g')
    const beforeX = session.terminal.buffer.active.cursorX
    const beforeY = session.terminal.buffer.active.cursorY
    assert.equal(beforeX, 8)
    assert.equal(beforeY, 0)

    // Populate stale pendingData + open sync state to verify reset clears them cleanly
    session.pendingData.push('stale-chunk-1', 'stale-chunk-2')
    session.pendingDataBytes = 26
    session.yieldAfterChunk = true
    session.syncBoundaryState.inSync = true
    session.syncBoundaryState.carry = '\x1b[?20'

    const ok = manager.resetSessionModes('task-reset')
    assert.equal(ok, true)
    assert.deepEqual(Array.from(session.pendingData), [])
    assert.equal(session.pendingDataBytes, 0)
    assert.equal(session.yieldAfterChunk, false)
    assert.deepEqual({ ...session.syncBoundaryState }, { inSync: false, carry: '' })
    assert.ok(env.schedulerEvents.some((e) => e.op === 'removeDirty' && e.id === 'task-reset'))
    assert.ok(env.inputAdapterResets.includes('session-reuse'))

    // Flush xterm's queued write so the in-band reset sequence finishes parsing
    await writeAsync(session.terminal, '')
    assert.equal(session.terminal.buffer.active.cursorX, beforeX)
    assert.equal(session.terminal.buffer.active.cursorY, beforeY)
    assert.equal(session.terminal.modes.bracketedPasteMode, false)
    assert.equal(session.terminal.modes.sendFocusMode, false)

    const traceHit = env.perfTraceTaskCalls.find(
      (c) => c.event === env.PERF_TRACE_EVENT.RENDERER_TERMINAL_SESSION_MODES_RESET
    )
    assert.ok(traceHit, 'resetSessionModes must emit RENDERER_TERMINAL_SESSION_MODES_RESET trace')
    assert.deepEqual({ ...(traceHit.data as Record<string, unknown>) }, {
      reason: 'session-reuse',
      isAlternateBuffer: false,
      clearedPendingBytes: 26
    })
  } finally {
    session.terminal.dispose()
  }
})

test('TST-U09: takePendingDataChunkPreservingSyncBoundary splits completed ?2026l from following unclosed ?2026h', () => {
  const q1 = ['\x1b[?2026hFRAME_ONE\x1b[?2026l', '\x1b[?2026hFRAME_TWO_OPEN']
  const r1 = takePendingDataChunkPreservingSyncBoundary(q1, 128 * 1024)
  assert.equal(r1.chunk, '\x1b[?2026hFRAME_ONE\x1b[?2026l')
  assert.equal(r1.consumedBytes, r1.chunk!.length)
  assert.equal(r1.hitSyncFrameBoundary, true)
  assert.deepEqual(q1, ['\x1b[?2026hFRAME_TWO_OPEN'])

  const q2 = ['\x1b[?2026hFRAME_ONE\x1b[?2026l', '\x1b[2J\x1b[H\x1b[?2026hFRAME_TWO_OPEN']
  const r2 = takePendingDataChunkPreservingSyncBoundary(q2, 128 * 1024)
  assert.equal(r2.chunk, '\x1b[?2026hFRAME_ONE\x1b[?2026l')
  assert.equal(r2.hitSyncFrameBoundary, true)
  assert.deepEqual(q2, ['\x1b[2J\x1b[H\x1b[?2026hFRAME_TWO_OPEN'])

  const q3 = ['\x1b[?2026hF1\x1b[?2026l\x1b[?2026hF2_OPEN']
  const r3 = takePendingDataChunkPreservingSyncBoundary(q3, 128 * 1024)
  assert.equal(r3.chunk, '\x1b[?2026hF1\x1b[?2026l')
  assert.equal(r3.hitSyncFrameBoundary, true)
  assert.deepEqual(q3, ['\x1b[?2026hF2_OPEN'])
})

test('TST-U10: completed+completed merges cleanly, open-only stays intact, and in-queue split ?2026l is detected', () => {
  const qClosed = ['\x1b[?2026hF1\x1b[?2026l', '\x1b[?2026hF2\x1b[?2026l']
  const rClosed = takePendingDataChunkPreservingSyncBoundary(qClosed, 128 * 1024)
  assert.equal(rClosed.chunk, '\x1b[?2026hF1\x1b[?2026l\x1b[?2026hF2\x1b[?2026l')
  assert.equal(rClosed.hitSyncFrameBoundary, false)
  assert.deepEqual(qClosed, [])

  const qPlain = ['\x1b[?2026hF1\x1b[?2026l', 'prompt> ']
  const rPlain = takePendingDataChunkPreservingSyncBoundary(qPlain, 128 * 1024)
  assert.equal(rPlain.chunk, '\x1b[?2026hF1\x1b[?2026lprompt> ')
  assert.equal(rPlain.hitSyncFrameBoundary, false)
  assert.deepEqual(qPlain, [])

  const qOpen = ['\x1b[2J\x1b[3J\x1b[H\x1b[?2026hSTILL_STREAMING']
  const rOpen = takePendingDataChunkPreservingSyncBoundary(qOpen, 128 * 1024)
  assert.equal(rOpen.chunk, '\x1b[2J\x1b[3J\x1b[H\x1b[?2026hSTILL_STREAMING')
  assert.equal(rOpen.hitSyncFrameBoundary, false)
  assert.deepEqual(qOpen, [])

  const qSplit = ['\x1b[?2026hF1\x1b[?20', '26l\x1b[?2026hPARTIAL_F2']
  const rSplit = takePendingDataChunkPreservingSyncBoundary(qSplit, 128 * 1024)
  assert.equal(rSplit.chunk, '\x1b[?2026hF1\x1b[?2026l')
  assert.equal(rSplit.hitSyncFrameBoundary, true)
  assert.deepEqual(qSplit, ['\x1b[?2026hPARTIAL_F2'])

  const qMultiParam = ['\x1b[?25;2026hF1\x1b[?2026;25l\x1b[?25;2026hF2_OPEN']
  const rMultiParam = takePendingDataChunkPreservingSyncBoundary(qMultiParam, 128 * 1024)
  assert.equal(rMultiParam.chunk, '\x1b[?25;2026hF1\x1b[?2026;25l')
  assert.equal(rMultiParam.hitSyncFrameBoundary, true)
  assert.deepEqual(qMultiParam, ['\x1b[?25;2026hF2_OPEN'])
})

test('TST-U11: persistent SyncBoundaryState tracks ?2026l and DECSTR/RIS split across separate IPC calls', () => {
  // Separate IPC deliveries: Call 1 ends mid-sequence `\x1b[?20`, Call 2 begins with `26l\x1b[?2026h...`
  const syncState = createSyncBoundaryState()
  const call1Queue = ['\x1b[?2026hFRAME_ONE_BODY\x1b[?20']
  const r1 = takePendingDataChunkPreservingSyncBoundary(call1Queue, 128 * 1024, undefined, syncState)
  assert.equal(r1.chunk, '\x1b[?2026hFRAME_ONE_BODY\x1b[?20')
  assert.equal(r1.hitSyncFrameBoundary, false)
  assert.deepEqual(syncState, { inSync: true, carry: '\x1b[?20' })

  const call2Queue = ['26l\x1b[?2026hFRAME_TWO_OPEN']
  const r2 = takePendingDataChunkPreservingSyncBoundary(call2Queue, 128 * 1024, undefined, syncState)
  assert.equal(r2.chunk, '26l')
  assert.equal(r2.hitSyncFrameBoundary, true)
  assert.deepEqual(call2Queue, ['\x1b[?2026hFRAME_TWO_OPEN'])
  assert.deepEqual(syncState, { inSync: false, carry: '' })

  // Cross-call DECSTR (\x1b[!p) closing an earlier open sync block right before a new ?2026h
  const decstrState = createSyncBoundaryState()
  const d1 = ['\x1b[?2026hFIRST_PART']
  const dr1 = takePendingDataChunkPreservingSyncBoundary(d1, 128 * 1024, undefined, decstrState)
  assert.equal(dr1.hitSyncFrameBoundary, false)
  assert.equal(decstrState.inSync, true)

  const d2 = ['SECOND_PART\x1b[!p\x1b[?2026hNEXT_OPEN']
  const dr2 = takePendingDataChunkPreservingSyncBoundary(d2, 128 * 1024, undefined, decstrState)
  assert.equal(dr2.chunk, 'SECOND_PART\x1b[!p')
  assert.equal(dr2.hitSyncFrameBoundary, true)
  assert.deepEqual(d2, ['\x1b[?2026hNEXT_OPEN'])
  assert.deepEqual(decstrState, { inSync: false, carry: '' })
})

test('TST-U12: Case 2 avoids false yields on 128 KB non-sync logs after an early ?2026l, while preserving real frame boundaries', () => {
  const maxBytes = 128 * 1024

  // Regression: early `?2026l` followed by ~128 KB of plain logs + more plain logs queued must NOT yield
  const earlySyncThenLogs =
    '\x1b[?2026hSPIN\x1b[?2026l' + 'L'.repeat(maxBytes)
  const qLogs = [earlySyncThenLogs, 'more plain logs\r\n']
  const rLogs = takePendingDataChunkPreservingSyncBoundary(qLogs, maxBytes, undefined, createSyncBoundaryState())
  assert.equal(rLogs.consumedBytes, maxBytes)
  assert.equal(rLogs.hitSyncFrameBoundary, false, 'must not false-yield when chunk ends in non-sync output')
  assert.ok(qLogs.length > 0)

  // Chunk ending right at ?2026l followed only by plain non-sync logs must NOT yield
  const exactSync = '\x1b[?2026h' + 'X'.repeat(maxBytes - 16) + '\x1b[?2026l'
  assert.equal(exactSync.length, maxBytes)
  const qExactPlain = [exactSync, 'plain output after sync']
  const rExactPlain = takePendingDataChunkPreservingSyncBoundary(qExactPlain, maxBytes, undefined, createSyncBoundaryState())
  assert.equal(rExactPlain.chunk, exactSync)
  assert.equal(rExactPlain.hitSyncFrameBoundary, false, 'plain trailing logs do not require a sync yield')

  // Chunk ending right at ?2026l followed by queued `?2026h` frame MUST yield
  const qExactSync = [exactSync, '\x1b[2J\x1b[H\x1b[?2026hFRAME_TWO']
  const rExactSync = takePendingDataChunkPreservingSyncBoundary(qExactSync, maxBytes, undefined, createSyncBoundaryState())
  assert.equal(rExactSync.chunk, exactSync)
  assert.equal(rExactSync.hitSyncFrameBoundary, true)

  // Back-to-back 85 KB sync frames under 128 KB budget preserve exact byte accounting
  const frame1 = '\x1b[?2026h' + 'A'.repeat(85 * 1024) + '\x1b[?2026l'
  const frame2 = '\x1b[?2026h' + 'B'.repeat(85 * 1024) + '\x1b[?2026l'
  const queue = [frame1, frame2]
  let pendingBytes = frame1.length + frame2.length
  const syncState = createSyncBoundaryState()

  const first = takePendingDataChunkPreservingSyncBoundary(queue, maxBytes, undefined, syncState)
  assert.equal(first.chunk, frame1)
  assert.equal(first.hitSyncFrameBoundary, true)
  pendingBytes -= first.consumedBytes

  const second = takePendingDataChunkPreservingSyncBoundary(queue, maxBytes, undefined, syncState)
  assert.equal(second.chunk, frame2)
  assert.equal(second.hitSyncFrameBoundary, false)
  pendingBytes -= second.consumedBytes

  assert.equal(queue.length, 0)
  assert.equal(pendingBytes, 0)
})

test('TST-U13: setVisibility(id, true) holds yielded target before markDirty so Frame 2 cannot bypass sync-boundary yield', async () => {
  const env = loadSessionManagerForTest()
  const manager = new env.TerminalSessionManager()
  const session = manager.createSession('task-vis', {
    theme: 'vscode-dark',
    fontSize: 14,
    fontFamily: 'monospace'
  })

  try {
    // Transition hidden -> queue Frame 1 (?2026l) + open Frame 2 (?2026h)
    session.visible = false
    const frame1 = '\x1b[?2026hFRAME_ONE\x1b[?2026l'
    const frame2 = '\x1b[?2026hFRAME_TWO_OPEN'
    session.pendingData.push(frame1, frame2)
    session.pendingDataBytes = frame1.length + frame2.length

    manager.setVisibility('task-vis', true)

    // flushPendingData must have armed holdYieldedTarget BEFORE setVisibility's markDirty ran,
    // causing markDirty to observe the active hold instead of enqueuing Frame 2 immediately.
    const holdIdx = env.schedulerEvents.findIndex(
      (e) => e.op === 'holdYieldedTarget' && e.id === 'task-vis' && e.source === 'visibility'
    )
    const markHeldIdx = env.schedulerEvents.findIndex(
      (e) => e.op === 'markDirty-held' && e.id === 'task-vis'
    )
    assert.ok(holdIdx >= 0, 'visibility flush must arm holdYieldedTarget on sync boundary')
    assert.ok(markHeldIdx > holdIdx, 'immediate markDirty after flushPendingData must respect the yield hold')
    assert.equal(
      env.schedulerEvents.some((e) => e.op === 'markDirty-enqueued' && e.id === 'task-vis'),
      false,
      'markDirty must not bypass the visibility yield hold'
    )
    assert.deepEqual(Array.from(session.pendingData), [frame2], 'Frame 2 must remain queued until release')

    // Wait for xterm WriteBuffer to parse Frame 1 and invoke the wired onParsed callback
    await writeAsync(session.terminal, '')
    assert.ok(
      env.schedulerEvents.some((e) => e.op === 'onParsed-fired' && e.id === 'task-vis'),
      'terminal.write must invoke the scheduler onParsed callback after parsing Frame 1'
    )
  } finally {
    session.terminal.dispose()
  }
})

test('TST-U14: WebGL shared-atlas patch uses monotonic _nv in both bundles and Slice A files pass check-chinese-comments scanText()', () => {
  const jsBundle = readFileSync(
    resolve(REPO_ROOT, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js'),
    'utf8'
  )
  const mjsBundle = readFileSync(
    resolve(REPO_ROOT, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs'),
    'utf8'
  )
  for (const [label, src] of [['addon-webgl.js', jsBundle], ['addon-webgl.mjs', mjsBundle]] as const) {
    const idx = src.indexOf('_deletePage(e){')
    assert.ok(idx >= 0, `_deletePage missing in ${label}`)
    const body = src.slice(idx, idx + 220)
    assert.match(body, /\.constructor\._nv=\(.*\.constructor\._nv\|\|0\)\+1/, `${label} _deletePage must use monotonic _nv`)
  }

  const { scanText } = require(resolve(REPO_ROOT, 'scripts/check-chinese-comments.js')) as {
    scanText: (relPath: string) => Array<{ file: string; line: number; snippet: string }>
  }
  const sliceAFiles = [
    'src/terminal/terminal-standards.ts',
    'src/terminal/terminal-session-manager.ts',
    'src/components/Terminal/Terminal.tsx',
    'src/components/TerminalGrid/TerminalGrid.tsx',
    'test/unittest/terminal-standards-compliance.test.mts',
    'test/unittest/theme-runtime-adapters.test.mjs'
  ]
  for (const relPath of sliceAFiles) {
    assert.deepEqual(scanText(relPath), [], `check-chinese-comments scanText() must return 0 hits for ${relPath}`)
  }
})
