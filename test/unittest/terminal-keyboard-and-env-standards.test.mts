/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Paired unit tests for terminal keyboard protocol, output scheduler
 * sync-boundary yield, prompt-input priority release, shared protocol-reply
 * classification, and PTY spawn environment standards.
 *
 * Usage: node --experimental-strip-types test/unittest/terminal-keyboard-and-env-standards.test.mts
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

import type { TerminalKey } from '../../src/terminal/terminal-keyboard-protocol.ts'
import {
  classifyAutomatedTerminalProtocolReply,
  isAutomatedTerminalProtocolReply
} from '../../electron/shared/terminal-protocol-reply.ts'
import { TerminalDataBuffer } from '../../electron/main/terminal-data-buffer.ts'
import { keyEvent, loadProductionModule, PLATFORMS } from '../autotest/cli-shortcut-compatibility-support.mjs'

const { encodeTerminalKey } = loadProductionModule('src/terminal/terminal-keyboard-protocol.ts') as {
  encodeTerminalKey: (
    event: TerminalKey,
    flags: number,
    platform: string,
    macOptionIsMeta?: boolean,
    wasEncoded?: boolean,
    applicationCursorKeys?: boolean
  ) => string | null
}
const { TerminalInputAdapter } = loadProductionModule('src/terminal/terminal-input-adapter.ts') as {
  TerminalInputAdapter: new (terminal: unknown, services: unknown) => {
    protocol: { flags: number; depth: number; buffer: 'normal' | 'alternate' }
    handleKey: (event: KeyboardEvent) => boolean
    paste: (entry: 'keyboard' | 'context' | 'native', supplied?: unknown) => Promise<void>
    reset: (reason?: string) => void
    dispose: () => void
  }
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const requireFromTest = createRequire(import.meta.url)

function createVirtualClock() {
  let now = 0
  let nextId = 1
  const callbacks = new Map<number, { id: number; dueAt: number; callback: () => void }>()
  const frameIntervalMs = 16

  function schedule(callback: () => void, delay: number): number {
    const id = nextId++
    callbacks.set(id, { id, dueAt: now + delay, callback })
    return id
  }

  return {
    now: () => now,
    setTimeout: (callback: () => void, delay = 0) => schedule(callback, Math.max(0, delay)),
    clearTimeout: (id: number) => { callbacks.delete(id) },
    requestAnimationFrame: (callback: (ts: number) => void) => {
      const nextFrame = (Math.floor(now / frameIntervalMs) + 1) * frameIntervalMs
      return schedule(() => callback(now), nextFrame - now)
    },
    cancelAnimationFrame: (id: number) => { callbacks.delete(id) },
    pendingCount: () => callbacks.size,
    advanceBy: (ms: number) => {
      const deadline = now + ms
      let dispatched = 0
      while (true) {
        const next = [...callbacks.values()]
          .filter(entry => entry.dueAt <= deadline)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0]
        if (!next) break
        assert.ok(dispatched++ < 10000, 'virtual callbacks must not reschedule indefinitely')
        callbacks.delete(next.id)
        now = Math.max(now, next.dueAt)
        next.callback()
      }
      now = deadline
    }
  }
}

function loadSchedulerWithRealLane(
  clock: ReturnType<typeof createVirtualClock>,
  options: {
    documentMock?: Record<string, unknown>
    navigatorMock?: Record<string, unknown>
    suppressConsoleError?: boolean
  } = {}
) {
  const lanePath = path.join(ROOT, 'src', 'terminal', 'input-priority-lane.ts')
  const schedulerPath = path.join(ROOT, 'src', 'terminal', 'terminal-output-scheduler.ts')
  const traces: Array<{ name: string; detail: Record<string, unknown>; termId?: string }> = []
  const transpile = (filePath: string) => ts.transpileModule(readFileSync(filePath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true
    },
    fileName: filePath
  }).outputText

  const perfTraceStub = {
    perfTrace: (name: string, detail: Record<string, unknown>) => { traces.push({ name, detail }) },
    perfTraceTask: (name: string, detail: Record<string, unknown>, termId?: string) => {
      traces.push({ name, detail, termId })
    }
  }
  const perfTraceNamesStub = {
    PERF_TRACE_EVENT: new Proxy({}, { get: (_t, prop) => String(prop) })
  }

  const laneModule = { exports: {} as Record<string, unknown> }
  vm.runInNewContext(transpile(lanePath), {
    module: laneModule,
    exports: laneModule.exports,
    require: (specifier: string) => {
      if (specifier === '../utils/perf-trace') return perfTraceStub
      if (specifier === '../utils/perf-trace-names') return perfTraceNamesStub
      return requireFromTest(specifier)
    },
    performance: { now: clock.now },
    ...(options.documentMock ? { document: options.documentMock } : {}),
    ...(options.navigatorMock ? { navigator: options.navigatorMock } : {}),
    Element: class MockElement {},
    window: {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }
  }, { filename: lanePath })

  const schedulerModule = { exports: {} as Record<string, unknown> }
  vm.runInNewContext(transpile(schedulerPath), {
    module: schedulerModule,
    exports: schedulerModule.exports,
    require: (specifier: string) => {
      if (specifier === './input-priority-lane') return laneModule.exports
      if (specifier === '../utils/perf-trace') return perfTraceStub
      if (specifier === '../utils/perf-trace-names') return perfTraceNamesStub
      return requireFromTest(specifier)
    },
    performance: { now: clock.now },
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    console: options.suppressConsoleError ? { ...console, error: () => {} } : console,
    window: {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }
  }, { filename: schedulerPath })

  return {
    traces,
    InputPriorityLane: laneModule.exports.InputPriorityLane as new () => {
      start: () => void
      stop: () => void
      notePromptInput: (windowMs?: number) => void
      releasePromptInput: (reason?: 'send' | 'blur') => void
      onPromptInputReleased: (cb: () => void) => () => void
      shouldYieldToPromptInput: () => boolean
      hasRecentPromptInput: () => boolean
    },
    inputPriorityLane: laneModule.exports.inputPriorityLane as {
      start: () => void
      stop: () => void
      notePromptInput: (windowMs?: number) => void
      releasePromptInput: (reason?: 'send' | 'blur') => void
      onPromptInputReleased: (cb: () => void) => () => void
      shouldYieldToPromptInput: () => boolean
      hasRecentPromptInput: () => boolean
    },
    TerminalOutputScheduler: schedulerModule.exports.TerminalOutputScheduler as new (opts?: Record<string, unknown>) => {
      registerTarget: (target: Record<string, unknown>) => void
      unregisterTarget: (id: string) => void
      removeDirty: (id: string) => void
      markDirty: (id: string, interactive?: boolean) => void
      holdYieldedTarget: (id: string, source?: 'flush' | 'visibility') => () => void
      getSyncBoundaryYieldCount: (id?: string) => number
      dispose: () => void
    }
  }
}

function loadMainModules(platform: NodeJS.Platform = 'darwin') {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const compiled = new Map<string, string>()
  const modules = new Map<string, { exports: Record<string, unknown> }>()
  const forbidden = () => { throw new Error('Unit test crossed a native or filesystem boundary') }
  const app = Object.assign(new EventEmitter(), { getPath: forbidden })
  const trace = {
    record: () => {},
    recordComplete: () => {},
    nowUs: () => 0,
    summarizeText: () => ({}),
    markTaskRunning: () => {},
    markTaskIdle: () => {}
  }
  const boundaries = new Map<string, unknown>([
    ['electron', {
      app,
      webContents: { getFocusedWebContents: () => null, fromId: () => null },
      ipcMain: {
        handle: (channel: string, cb: (...args: unknown[]) => unknown) => { handlers.set(channel, cb) },
        removeHandler: (channel: string) => { handlers.delete(channel) }
      }
    }],
    ['node-pty', { spawn: forbidden }],
    ['path', path],
    ['os', { platform: () => platform, homedir: forbidden, tmpdir: forbidden }],
    ['child_process', { execFileSync: forbidden }],
    ['fs', { existsSync: forbidden, mkdirSync: forbidden, writeFileSync: forbidden }],
    [path.join(ROOT, 'electron/main/performance-trace.ts'), { performanceTrace: trace }],
    [path.join(ROOT, 'electron/main/api-server.ts'), { getApiPort: forbidden }],
    [path.join(ROOT, 'electron/main/windows-conpty-runtime-info.ts'), { getActiveWindowsConptyRuntimeInfo: () => null }],
    ...['terminal-env', 'terminal-cwd-validation', 'powershell-inline-integration', 'process-table', 'quit-activity']
      .map(name => [path.join(ROOT, `electron/main/${name}.ts`), {}] as [string, unknown])
  ])

  function load(filename: string): Record<string, unknown> {
    if (boundaries.has(filename)) return boundaries.get(filename) as Record<string, unknown>
    if (modules.has(filename)) return modules.get(filename)!.exports
    if (!compiled.has(filename)) {
      compiled.set(filename, ts.transpileModule(readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
      }).outputText)
    }
    const mod = { exports: {} as Record<string, unknown> }
    modules.set(filename, mod)
    const localRequire = (specifier: string) => {
      if (boundaries.has(specifier)) return boundaries.get(specifier)
      assert(specifier.startsWith('.'), `Unexpected dependency: ${specifier}`)
      const resolved = path.resolve(path.dirname(filename), specifier)
      return load(existsSync(resolved) ? resolved : `${resolved}.ts`)
    }
    new Function('require', 'module', 'exports', 'process', 'console', compiled.get(filename)!)(
      localRequire, mod, mod.exports, { platform, env: {} }, { ...console, warn() {} }
    )
    return mod.exports
  }

  return {
    handlers,
    ptyManagerExports: load(path.join(ROOT, 'electron/main/pty-manager.ts')),
    promptInputHandlers: load(path.join(ROOT, 'electron/main/prompt-input-handlers.ts')),
    ipcChannels: (load(path.join(ROOT, 'electron/shared/ipc-channels.ts')).IPC) as Record<string, string>
  }
}

test('TKE-U01: DECCKM (?1h) switches unmodified arrows/Home/End to SS3 while modified and repeat/release keys stay CSI', () => {
  const cases: Array<[string, string]> = [
    ['Up', 'A'],
    ['Down', 'B'],
    ['Right', 'C'],
    ['Left', 'D'],
    ['Home', 'H'],
    ['End', 'F']
  ]

  for (const platform of PLATFORMS) {
    for (const flags of [1, 3, 5]) {
      for (const [stroke, suffix] of cases) {
        assert.equal(
          encodeTerminalKey(keyEvent(stroke) as TerminalKey, flags, platform, false, false, false),
          `\x1b[${suffix}`
        )
        assert.equal(
          encodeTerminalKey(keyEvent(stroke) as TerminalKey, flags, platform, false, false, true),
          `\x1bO${suffix}`
        )
      }

      assert.equal(encodeTerminalKey(keyEvent('Alt+Up') as TerminalKey, flags, platform, false, false, true), '\x1b[1;3A')
      assert.equal(encodeTerminalKey(keyEvent('Shift+Left') as TerminalKey, flags, platform, false, false, true), '\x1b[1;2D')
      assert.equal(encodeTerminalKey(keyEvent('Control+Home') as TerminalKey, flags, platform, false, false, true), '\x1b[1;5H')
      assert.equal(encodeTerminalKey(keyEvent('Shift+End') as TerminalKey, flags, platform, false, false, true), '\x1b[1;2F')
    }

    assert.equal(
      encodeTerminalKey({ ...(keyEvent('Up') as TerminalKey), repeat: true }, 3, platform, false, false, true),
      '\x1b[1;1:2A'
    )
    assert.equal(
      encodeTerminalKey(keyEvent('Up', 'keyup') as TerminalKey, 3, platform, false, true, true),
      '\x1b[1;1:3A'
    )
  }
})

test('TKE-U02: TerminalInputAdapter passes terminal.modes.applicationCursorKeysMode into Kitty key encoding', () => {
  const emitted: string[] = []
  const csiHandlers: Array<{ id: { prefix?: string; intermediates?: string; final: string }; cb: (params: number[]) => boolean }> = []
  const modes = { applicationCursorKeysMode: false }
  let customHandler: ((event: KeyboardEvent) => boolean) | null = null

  const mockTerminal = {
    options: { macOptionIsMeta: false },
    modes,
    element: null,
    parser: {
      registerCsiHandler: (id: { prefix?: string; intermediates?: string; final: string }, cb: (params: number[]) => boolean) => {
        const entry = { id, cb }
        csiHandlers.push(entry)
        return { dispose: () => { const i = csiHandlers.indexOf(entry); if (i >= 0) csiHandlers.splice(i, 1) } }
      },
      registerEscHandler: () => ({ dispose: () => {} })
    },
    buffer: {
      active: { type: 'normal' as const },
      onBufferChange: () => ({ dispose: () => {} })
    },
    input: (data: string) => { emitted.push(data) },
    attachCustomKeyEventHandler: (cb: (event: KeyboardEvent) => boolean) => { customHandler = cb },
    hasSelection: () => false,
    getSelection: () => '',
    clearSelection: () => {},
    paste: () => {}
  }

  const adapter = new TerminalInputAdapter(mockTerminal, {
    platform: 'darwin',
    readClipboard: async () => ({ kind: 'empty' }),
    copyText: async () => {},
    trace: () => {}
  })

  try {
    const pushHandler = csiHandlers.find(entry => entry.id.prefix === '>' && entry.id.final === 'u')
    assert.ok(pushHandler)
    pushHandler.cb([5])

    assert.equal(customHandler!(keyEvent('Up') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('Home') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('End') as unknown as KeyboardEvent), false)
    assert.deepEqual(emitted, ['\x1b[A', '\x1b[H', '\x1b[F'])

    emitted.length = 0
    modes.applicationCursorKeysMode = true
    assert.equal(customHandler!(keyEvent('Up') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('Left') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('Home') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('End') as unknown as KeyboardEvent), false)
    assert.equal(customHandler!(keyEvent('Alt+Up') as unknown as KeyboardEvent), false)
    assert.deepEqual(emitted, ['\x1bOA', '\x1bOD', '\x1bOH', '\x1bOF', '\x1b[1;3A'])
  } finally {
    adapter.dispose()
  }
})

test('TKE-U03: unmodified F1/F2/F4 emit SS3 while F3 keeps CSI 13~ and modified/release forms use CSI', () => {
  for (const platform of PLATFORMS) {
    for (const flags of [1, 5]) {
      assert.equal(encodeTerminalKey(keyEvent('F1') as TerminalKey, flags, platform), '\x1bOP')
      assert.equal(encodeTerminalKey(keyEvent('F2') as TerminalKey, flags, platform), '\x1bOQ')
      assert.equal(encodeTerminalKey(keyEvent('F3') as TerminalKey, flags, platform), '\x1b[13~')
      assert.equal(encodeTerminalKey(keyEvent('F4') as TerminalKey, flags, platform), '\x1bOS')
      assert.equal(encodeTerminalKey(keyEvent('F5') as TerminalKey, flags, platform), '\x1b[15~')
      assert.equal(encodeTerminalKey(keyEvent('F12') as TerminalKey, flags, platform), '\x1b[24~')

      assert.equal(encodeTerminalKey(keyEvent('Shift+F1') as TerminalKey, flags, platform), '\x1b[1;2P')
      assert.equal(encodeTerminalKey(keyEvent('Shift+F2') as TerminalKey, flags, platform), '\x1b[1;2Q')
      assert.equal(encodeTerminalKey(keyEvent('Shift+F3') as TerminalKey, flags, platform), '\x1b[13;2~')
      assert.equal(encodeTerminalKey(keyEvent('Control+F4') as TerminalKey, flags, platform), '\x1b[1;5S')
    }

    assert.equal(encodeTerminalKey(keyEvent('F1', 'keyup') as TerminalKey, 3, platform, false, true), '\x1b[1;1:3P')
    assert.equal(encodeTerminalKey(keyEvent('F2', 'keyup') as TerminalKey, 3, platform, false, true), '\x1b[1;1:3Q')
    assert.equal(encodeTerminalKey(keyEvent('F4', 'keyup') as TerminalKey, 3, platform, false, true), '\x1b[1;1:3S')
  }
})

test('TKE-U04: CapsLock and NumLock are omitted consistently across press, repeat, and release under flags 1..7', () => {
  const withLocks = (
    stroke: string,
    type: 'keydown' | 'keyup' = 'keydown',
    locks: { caps?: boolean; num?: boolean } = { caps: true, num: true }
  ): TerminalKey => ({
    ...(keyEvent(stroke, type) as TerminalKey),
    getModifierState: (name: string) =>
      (name === 'CapsLock' && Boolean(locks.caps)) || (name === 'NumLock' && Boolean(locks.num))
  })

  for (const platform of PLATFORMS) {
    for (const flags of [1, 3, 5]) {
      assert.equal(encodeTerminalKey(withLocks('Left'), flags, platform), '\x1b[D')
      assert.equal(encodeTerminalKey(withLocks('Left'), flags, platform, false, false, true), '\x1bOD')
      assert.equal(encodeTerminalKey(withLocks('Up'), flags, platform), '\x1b[A')
      assert.equal(encodeTerminalKey(withLocks('Home'), flags, platform), '\x1b[H')
      assert.equal(encodeTerminalKey(withLocks('End'), flags, platform), '\x1b[F')
      assert.equal(encodeTerminalKey(withLocks('Delete'), flags, platform), '\x1b[3~')
      assert.equal(encodeTerminalKey(withLocks('Escape'), flags, platform), '\x1b[27u')
      assert.equal(encodeTerminalKey(withLocks('F1'), flags, platform), '\x1bOP')
      assert.equal(encodeTerminalKey(withLocks('F2'), flags, platform), '\x1bOQ')
      assert.equal(encodeTerminalKey(withLocks('F3'), flags, platform), '\x1b[13~')
      assert.equal(encodeTerminalKey(withLocks('F4'), flags, platform), '\x1bOS')
      assert.equal(encodeTerminalKey(withLocks('Enter'), flags, platform), null)
      assert.equal(encodeTerminalKey(withLocks('Tab'), flags, platform), null)
      assert.equal(encodeTerminalKey(withLocks('Backspace'), flags, platform), null)

      // Unmodified and modified keypad keys stay clean with NumLock ON
      assert.equal(
        encodeTerminalKey({ ...withLocks('Enter'), code: 'NumpadEnter', location: 3 }, flags, platform),
        '\x1b[57414u'
      )
      assert.equal(
        encodeTerminalKey({ ...withLocks('Control+Enter'), code: 'NumpadEnter', location: 3 }, flags, platform),
        '\x1b[57414;5u'
      )

      // Shift+Enter and Ctrl+C keep exact modifier values even with CapsLock + NumLock ON
      assert.equal(encodeTerminalKey(withLocks('Shift+Enter'), flags, platform), '\x1b[13;2u')
      assert.equal(encodeTerminalKey(withLocks('Control+C'), flags, platform), '\x1b[99;5u')
    }

    // Symmetry check: CapsLock + Ctrl+C press and release share identical modifier 5
    assert.equal(encodeTerminalKey(withLocks('Control+C', 'keydown', { caps: true }), 3, platform), '\x1b[99;5u')
    assert.equal(encodeTerminalKey(withLocks('Control+C', 'keyup', { caps: true }), 3, platform, false, true), '\x1b[99;5:3u')
  }
})

test('TKE-U05: DECSTR (CSI ! p) resets Kitty stack without cancelling concurrent paste, while RIS/reset cancel stale paste', async () => {
  const csiHandlers: Array<{ id: { prefix?: string; intermediates?: string; final: string }; cb: (params: number[]) => boolean }> = []
  const escHandlers: Array<{ id: { final: string }; cb: () => boolean }> = []
  const traces: Array<{ kind: string; detail: Record<string, unknown> }> = []
  const pasted: string[] = []
  let bufferChange: ((buf: { type: 'normal' | 'alternate' }) => void) | undefined
  let resolveClipboard: ((payload: { kind: 'text'; text: string }) => void) | null = null

  const mockTerminal = {
    options: { macOptionIsMeta: false },
    modes: { applicationCursorKeysMode: false },
    element: null,
    parser: {
      registerCsiHandler: (id: { prefix?: string; intermediates?: string; final: string }, cb: (params: number[]) => boolean) => {
        const entry = { id, cb }
        csiHandlers.push(entry)
        return { dispose: () => { const i = csiHandlers.indexOf(entry); if (i >= 0) csiHandlers.splice(i, 1) } }
      },
      registerEscHandler: (id: { final: string }, cb: () => boolean) => {
        const entry = { id, cb }
        escHandlers.push(entry)
        return { dispose: () => { const i = escHandlers.indexOf(entry); if (i >= 0) escHandlers.splice(i, 1) } }
      }
    },
    buffer: {
      active: { type: 'normal' as 'normal' | 'alternate' },
      onBufferChange: (cb: (buf: { type: 'normal' | 'alternate' }) => void) => {
        bufferChange = cb
        return { dispose: () => { bufferChange = undefined } }
      }
    },
    input: () => {},
    attachCustomKeyEventHandler: () => {},
    hasSelection: () => false,
    getSelection: () => '',
    clearSelection: () => {},
    paste: (text: string) => { pasted.push(text) }
  }

  const adapter = new TerminalInputAdapter(mockTerminal, {
    platform: 'linux',
    readClipboard: () => new Promise(resolve => { resolveClipboard = resolve }),
    copyText: async () => {},
    trace: (kind, detail) => traces.push({ kind, detail })
  })

  const pushHandler = csiHandlers.find(entry => entry.id.prefix === '>' && entry.id.final === 'u')
  const decstrHandler = csiHandlers.find(entry => entry.id.intermediates === '!' && entry.id.final === 'p')
  const risHandler = escHandlers.find(entry => entry.id.final === 'c')
  assert.ok(pushHandler && decstrHandler && risHandler)

  // Start an async paste, then trigger DECSTR while Kitty stack is active
  pushHandler.cb([5])
  mockTerminal.buffer.active = { type: 'alternate' }
  bufferChange?.({ type: 'alternate' })
  pushHandler.cb([3])

  const inFlightPaste = adapter.paste('keyboard')
  assert.equal(decstrHandler.cb([]), false, 'DECSTR must pass through to xterm')
  assert.equal(adapter.protocol.flags, 0)
  assert.equal(adapter.protocol.depth, 1)
  mockTerminal.buffer.active = { type: 'normal' }
  bufferChange?.({ type: 'normal' })
  assert.equal(adapter.protocol.flags, 0)
  assert.ok(traces.some(entry => entry.kind === 'protocol' && entry.detail.reason === 'decstr'))

  // Concurrent paste MUST still deliver across soft reset (DECSTR)
  resolveClipboard!({ kind: 'text', text: 'survives-decstr' })
  await inFlightPaste
  assert.deepEqual(pasted, ['survives-decstr'])

  // Full reset (RIS) / explicit session-reuse reset DOES cancel stale in-flight paste
  const canceledPaste = adapter.paste('keyboard')
  assert.equal(risHandler.cb(), false, 'RIS must pass through to xterm')
  resolveClipboard!({ kind: 'text', text: 'must-cancel-on-ris' })
  await canceledPaste
  assert.deepEqual(pasted, ['survives-decstr'])

  // Repeated explicit reset() stays idempotent
  adapter.reset('session-reuse')
  adapter.reset('session-reuse')
  assert.equal(adapter.protocol.flags, 0)
  assert.equal(adapter.protocol.depth, 1)

  adapter.dispose()
  assert.equal(csiHandlers.length, 0)
})

test('TKE-U06: releasePromptInput preserves promptFocused, ignores expired windows, cleans up focus timer on stop, and preempts scheduler', () => {
  const clock = createVirtualClock()
  let browserInputPending = false
  const listeners = new Map<string, Set<(e: unknown) => void>>()
  let activeElement: unknown = null

  const documentMock = {
    get activeElement() { return activeElement },
    addEventListener(name: string, fn: (e: unknown) => void) {
      let set = listeners.get(name)
      if (!set) { set = new Set(); listeners.set(name, set) }
      set.add(fn)
    },
    removeEventListener(name: string, fn: (e: unknown) => void) {
      listeners.get(name)?.delete(fn)
    }
  }
  const navigatorMock = {
    scheduling: { isInputPending: () => browserInputPending }
  }

  const { traces, inputPriorityLane, TerminalOutputScheduler } = loadSchedulerWithRealLane(clock, {
    documentMock,
    navigatorMock
  })
  const scheduler = new TerminalOutputScheduler({
    batchIntervalMs: 20,
    promptInputMaxYieldMs: 220,
    focusedFrameBudgetMs: 100
  })

  const writes: string[] = []
  const pending: string[] = []
  scheduler.registerTarget({
    id: 'term-1',
    hasPendingData: () => pending.length > 0,
    isOutputActive: () => true,
    isInteractive: () => true,
    consumeChunk: () => pending.shift() ?? null,
    writeData: (data: string) => { writes.push(data) }
  })

  let releaseCallbacks = 0
  const unsub = inputPriorityLane.onPromptInputReleased(() => { releaseCallbacks++ })

  try {
    // Simulate prompt editor focus + typing (140 ms window)
    const promptEl = Object.assign(Object.create(Object.getPrototypeOf(Object.getPrototypeOf({}))), {
      closest: () => true
    })
    // Trigger notePromptInput directly and confirm focus retention behavior via start/focusin
    inputPriorityLane.start()
    activeElement = promptEl
    // Mark promptFocused via focusin + timer
    for (const fn of listeners.get('focusin') ?? []) fn({})
    clock.advanceBy(1)
    // Simulate prompt typing window
    inputPriorityLane.notePromptInput(140)
    assert.equal(inputPriorityLane.shouldYieldToPromptInput(), true)

    // Output defers while prompt typing window is active
    pending.push('prompt-echo')
    scheduler.markDirty('term-1', true)
    clock.advanceBy(16)
    assert.equal(writes.length, 0)

    // Validated send releases promptInputUntil immediately and preempts waiting delay timer
    clock.advanceBy(4)
    inputPriorityLane.releasePromptInput('send')
    assert.equal(inputPriorityLane.hasRecentPromptInput(), false)
    assert.equal(inputPriorityLane.shouldYieldToPromptInput(), false)
    assert.equal(releaseCallbacks, 1)
    assert.ok(traces.some(t => t.name === 'RENDERER_PROMPT_INPUT_RELEASED' && t.detail.reason === 'send'))

    clock.advanceBy(12)
    assert.deepEqual(writes, ['prompt-echo'])

    // Calling releasePromptInput after window already expired must NOT fire spurious callbacks
    inputPriorityLane.notePromptInput(50)
    clock.advanceBy(60)
    assert.equal(inputPriorityLane.hasRecentPromptInput(), false)
    const beforeCallbacks = releaseCallbacks
    inputPriorityLane.releasePromptInput('send')
    assert.equal(releaseCallbacks, beforeCallbacks, 'expired window must not fire release listeners')

    // stop() must cancel any pending focus-refresh setTimeout(..., 0)
    for (const fn of listeners.get('focusout') ?? []) fn({})
    assert.equal(clock.pendingCount(), 1)
    inputPriorityLane.stop()
    assert.equal(clock.pendingCount(), 0, 'stop() must clear pending focus-refresh timer')

    // Verify promptFocused is preserved on releasePromptInput('send') when editor keeps focus
    const { inputPriorityLane: lane2 } = loadSchedulerWithRealLane(clock, {
      navigatorMock
    })
    // Set promptFocused=true via private field check equivalent: test via browserInputPending
    ;(lane2 as unknown as { promptFocused: boolean }).promptFocused = true
    lane2.notePromptInput(140)
    lane2.releasePromptInput('send')
    assert.equal(lane2.hasRecentPromptInput(), false)
    browserInputPending = false
    assert.equal(lane2.shouldYieldToPromptInput(), false, 'idle after send yields false')
    browserInputPending = true
    assert.equal(
      lane2.shouldYieldToPromptInput(),
      true,
      'preserving promptFocused keeps isInputPending() protection for next keystroke while editor stays focused'
    )
  } finally {
    unsub()
    scheduler.dispose()
  }
})

test('TKE-U07: Option A onParsed + single rAF paints Frame 1 before Frame 2 at 60 fps (even across 12 ms WriteBuffer slices) and holdYieldedTarget guards visibility restore', () => {
  const clock = createVirtualClock()
  const { traces, TerminalOutputScheduler } = loadSchedulerWithRealLane(clock)
  const scheduler = new TerminalOutputScheduler({
    batchIntervalMs: 0,
    focusedFrameBudgetMs: 100
  })

  const timeline: string[] = []
  const pending = ['\x1b[?2026hFRAME1\x1b[?2026l', '\x1b[?2026hFRAME2\x1b[?2026l']
  let lastChunkYielded = false

  scheduler.registerTarget({
    id: 'sync-term',
    hasPendingData: () => pending.length > 0,
    isOutputActive: () => true,
    isInteractive: () => true,
    consumeChunk: () => {
      const chunk = pending.shift() ?? null
      lastChunkYielded = Boolean(chunk?.endsWith('\x1b[?2026l') && pending.length > 0)
      return chunk
    },
    shouldYieldAfterChunk: () => lastChunkYielded,
    writeData: (data: string, onParsed?: () => void) => {
      const label = data.includes('FRAME1') ? 'FRAME1' : 'FRAME2'
      timeline.push(`write:${label}`)
      // Model a 2-slice (14 ms) WriteBuffer delay before Frame 1 parses and calls onParsed
      const parseDelay = label === 'FRAME1' ? 14 : 0
      clock.setTimeout(() => {
        timeline.push(`parse:${label}`)
        clock.requestAnimationFrame(() => {
          timeline.push(`paint:${label}`)
        })
        onParsed?.()
      }, parseDelay)
    }
  })

  try {
    scheduler.markDirty('sync-term', true)

    // rAF #1 (t=16): writes ONLY FRAME1; does NOT drain FRAME2 in same rAF
    clock.advanceBy(16)
    assert.deepEqual(timeline, ['write:FRAME1'])
    assert.equal(scheduler.getSyncBoundaryYieldCount('sync-term'), 1)

    // Premature markDirty while yielded must be ignored
    scheduler.markDirty('sync-term', true)

    // At t=30 (14 ms slice finishes): FRAME1 parses, queues RenderDebouncer rAF and onParsed rAF for t=32
    clock.advanceBy(14)
    assert.deepEqual(timeline, ['write:FRAME1', 'parse:FRAME1'])

    // Vsync #2 (t=32): paint:FRAME1 runs strictly BEFORE write:FRAME2 (direct 60 fps flush!)
    clock.advanceBy(2)
    assert.equal(timeline.indexOf('paint:FRAME1') >= 0, true)
    assert.equal(timeline.indexOf('write:FRAME2') > timeline.indexOf('paint:FRAME1'), true)
    assert.ok(traces.some(t => t.name === 'RENDERER_TERMINAL_SYNC_BOUNDARY_YIELD' && t.detail.phase === 'released-raf'))

    // Vsync #3 (t=48): FRAME2 paints — full 60 fps cadence, zero leaked timers
    clock.advanceBy(16)
    assert.ok(timeline.includes('paint:FRAME2'))
    assert.equal(clock.pendingCount(), 0)

    // Visibility-restore holdYieldedTarget blocks premature markDirty until released
    pending.push('\x1b[?2026hFRAME3')
    const visOnParsed = scheduler.holdYieldedTarget('sync-term', 'visibility')
    assert.equal(scheduler.getSyncBoundaryYieldCount('sync-term'), 2)
    const writesBefore = timeline.length
    scheduler.markDirty('sync-term', true)
    clock.advanceBy(16)
    assert.equal(timeline.length, writesBefore, 'markDirty must not bypass visibility yield hold')
    visOnParsed()
    clock.advanceBy(16)
    assert.ok(timeline.length > writesBefore, 'visibility yield hold releases after onParsed + rAF')
    clock.advanceBy(16)
    assert.equal(clock.pendingCount(), 0)
  } finally {
    scheduler.dispose()
  }
})

test('TKE-U08: writeData throw never wedges yieldedTargets and generation tokens block stale release callbacks', () => {
  const clock = createVirtualClock()
  const { traces, TerminalOutputScheduler } = loadSchedulerWithRealLane(clock, { suppressConsoleError: true })
  const scheduler = new TerminalOutputScheduler({
    batchIntervalMs: 0,
    focusedFrameBudgetMs: 100
  })

  // Part 1: P0 #4 — throwing writeData cancels yield hold, services sibling target, and recovers cleanly
  const badPending = ['\x1b[?2026hF1\x1b[?2026l', '\x1b[?2026hF2']
  const goodPending = ['hello-sibling']
  const badWrites: string[] = []
  const goodWrites: string[] = []
  let shouldThrow = true

  scheduler.registerTarget({
    id: 'bad',
    hasPendingData: () => badPending.length > 0,
    isOutputActive: () => true,
    isInteractive: () => true,
    consumeChunk: () => badPending.shift() ?? null,
    writeData: (data: string) => {
      if (shouldThrow) {
        shouldThrow = false
        throw new Error('simulated xterm write failure')
      }
      badWrites.push(data)
    }
  })
  scheduler.registerTarget({
    id: 'good',
    hasPendingData: () => goodPending.length > 0,
    isOutputActive: () => true,
    isInteractive: () => true,
    consumeChunk: () => goodPending.shift() ?? null,
    writeData: (data: string) => { goodWrites.push(data) }
  })

  try {
    scheduler.markDirty('bad', true)
    scheduler.markDirty('good', true)
    clock.advanceBy(16)

    // Sibling target was still serviced and write-error trace emitted
    assert.deepEqual(goodWrites, ['hello-sibling'])
    assert.ok(traces.some(t => t.name === 'RENDERER_TERMINAL_SYNC_BOUNDARY_YIELD' && t.detail.phase === 'write-error'))

    // Target 'bad' is NOT wedged: markDirty flushes remaining chunk cleanly on next rAF
    scheduler.markDirty('bad', true)
    clock.advanceBy(16)
    assert.deepEqual(badWrites, ['\x1b[?2026hF2'])
    assert.equal(clock.pendingCount(), 0)

    // Part 2: Generation token prevents yield #1 stale callback from releasing yield #2 early
    const genWrites: string[] = []
    const genPending = ['\x1b[?2026hNEW_FRAME2']
    scheduler.registerTarget({
      id: 'gen-term',
      hasPendingData: () => genPending.length > 0,
      isOutputActive: () => true,
      isInteractive: () => true,
      consumeChunk: () => genPending.shift() ?? null,
      writeData: (data: string) => { genWrites.push(data) }
    })

    const staleOnParsed = scheduler.holdYieldedTarget('gen-term', 'flush')
    scheduler.removeDirty('gen-term')
    const freshOnParsed = scheduler.holdYieldedTarget('gen-term', 'flush')

    // Stale callback from generation #1 fires -> must NOT release generation #2!
    staleOnParsed()
    clock.advanceBy(16)
    assert.deepEqual(genWrites, [], 'stale generation #1 onParsed must not release generation #2')

    // Now fresh generation #2 callback fires -> releases cleanly on next rAF
    freshOnParsed()
    clock.advanceBy(16)
    assert.deepEqual(genWrites, ['\x1b[?2026hNEW_FRAME2'])
    assert.equal(clock.pendingCount(), 0)
  } finally {
    scheduler.dispose()
  }
})

test('TKE-U09: PROMPT_INPUT_SEND notifies interactive boost per write phase and TerminalDataBuffer.dispose({ discardPending }) suppresses stale flush', async () => {
  const { handlers, ptyManagerExports, promptInputHandlers, ipcChannels } = loadMainModules('win32')
  const manager = ptyManagerExports.ptyManager as {
    sendPromptInput: (
      id: string,
      payload: unknown,
      bp: () => boolean,
      onBeforeWritePhase?: (phase: 'content' | 'key') => void
    ) => Promise<{ ok: boolean; phase: string; contentDelivered: boolean }>
  }
  const registerPromptInputHandlers = promptInputHandlers.registerPromptInputHandlers as (
    win: unknown,
    owns: (id: string) => boolean,
    bp: (id: string) => boolean,
    notify?: (id: string) => void
  ) => void

  const mainFrame = {}
  const webContents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame,
    isDestroyed: () => false
  })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isFocused: () => true
  })

  const notified: string[] = []
  const origSend = manager.sendPromptInput
  manager.sendPromptInput = async (id, _payload, _bp, onBeforeWritePhase) => {
    assert.equal(notified.at(-1), id)
    onBeforeWritePhase?.('content')
    onBeforeWritePhase?.('key')
    return { ok: true, phase: 'complete', contentDelivered: true }
  }

  try {
    registerPromptInputHandlers(
      win,
      id => id === 'owned-1',
      () => true,
      id => notified.push(id)
    )
    const sendHandler = handlers.get(ipcChannels.PROMPT_INPUT_SEND)
    assert.ok(sendHandler)
    const trustedEvent = { sender: webContents, senderFrame: mainFrame }

    assert.equal(
      ((await sendHandler(trustedEvent, 'owned-1', { includePrompt: true, content: '   ', terminalKey: 'Enter' })) as { ok: boolean }).ok,
      false
    )
    assert.equal(
      ((await sendHandler(trustedEvent, 'foreign-1', { includePrompt: true, content: 'hi', terminalKey: 'Enter' })) as { ok: boolean }).ok,
      false
    )
    assert.deepEqual(notified, [])

    const okRes = await sendHandler(trustedEvent, 'owned-1', { includePrompt: true, content: 'hello', terminalKey: 'Enter' }) as { ok: boolean }
    assert.equal(okRes.ok, true)
    // Pre-send + content phase + key phase + post-delivery refresh
    assert.deepEqual(notified, ['owned-1', 'owned-1', 'owned-1', 'owned-1'])
  } finally {
    manager.sendPromptInput = origSend
    ;(promptInputHandlers.cleanupPromptInputHandlers as () => void)()
  }

  // TerminalDataBuffer.dispose({ discardPending: true }) suppresses dead-PTY flush
  const discardedSends: string[] = []
  const bufDiscard = new TerminalDataBuffer('term-a', (_id, data) => { discardedSends.push(data) })
  bufDiscard.push('\x1b[?2026hstale-old-pty-frame')
  bufDiscard.dispose({ discardPending: true })
  assert.deepEqual(discardedSends, [])

  // Default dispose() still flushes visible buffered bytes
  const flushedSends: string[] = []
  const bufFlush = new TerminalDataBuffer('term-b', (_id, data) => { flushedSends.push(data) })
  bufFlush.push('\x1b[?2026hnormal-exit-frame')
  bufFlush.dispose()
  assert.deepEqual(flushedSends, ['\x1b[?2026hnormal-exit-frame'])
})

test('TKE-U10: buildPtySpawnEnv enforces POSIX case sensitivity, strips empty LC_ALL, avoids duplicate/overridden core.quotepath, and bounds GIT_CONFIG_COUNT', () => {
  const { ptyManagerExports } = loadMainModules('darwin')
  const buildPtySpawnEnv = ptyManagerExports.buildPtySpawnEnv as (
    augmentedEnv: NodeJS.ProcessEnv,
    shellIntegrationEnv?: Record<string, string>,
    bridgeEnv?: Record<string, string>,
    targetPlatform?: NodeJS.Platform
  ) => Record<string, string>

  // 1. POSIX: user LANG=zh_CN.UTF-8 preserved, empty LC_ALL stripped, LC_CTYPE not injected
  const zhEnv = buildPtySpawnEnv({ PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', LC_ALL: '' }, {}, {}, 'darwin')
  assert.equal(zhEnv.LANG, 'zh_CN.UTF-8')
  assert.equal('LC_ALL' in zhEnv, false)
  assert.equal('LC_CTYPE' in zhEnv, false)
  assert.equal(zhEnv.GIT_CONFIG_COUNT, '1')
  assert.equal(zhEnv.GIT_CONFIG_KEY_0, 'core.quotepath')
  assert.equal(zhEnv.GIT_CONFIG_VALUE_0, 'false')

  // 2. POSIX case-sensitivity: lowercase git_config_count and lang are NEVER treated as uppercase vars
  const posixLowerGit = buildPtySpawnEnv({ git_config_count: '1', LANG: 'en_US.UTF-8' }, {}, {}, 'linux')
  assert.equal(posixLowerGit.git_config_count, '1')
  assert.equal(posixLowerGit.GIT_CONFIG_COUNT, '1')
  assert.equal(posixLowerGit.GIT_CONFIG_KEY_0, 'core.quotepath')
  assert.equal(posixLowerGit.GIT_CONFIG_VALUE_0, 'false')

  const posixEmptyLowerLang = buildPtySpawnEnv({ lang: '', LANG: 'zh_CN.UTF-8' }, {}, {}, 'darwin')
  assert.equal(posixEmptyLowerLang.lang, '')
  assert.equal(posixEmptyLowerLang.LANG, 'zh_CN.UTF-8')

  const posixOnlyLowerLang = buildPtySpawnEnv({ lang: 'en' }, {}, {}, 'linux')
  assert.equal(posixOnlyLowerLang.lang, 'en')
  assert.equal(posixOnlyLowerLang.LANG, 'en_US.UTF-8')

  // 3. User LC_ALL or LC_CTYPE alone satisfies locale without injecting LANG or empty LC_ALL
  const lcAllEnv = buildPtySpawnEnv({ LC_ALL: 'ja_JP.UTF-8' }, {}, {}, 'darwin')
  assert.equal(lcAllEnv.LC_ALL, 'ja_JP.UTF-8')
  assert.equal('LANG' in lcAllEnv, false)

  const lcCtypeEnv = buildPtySpawnEnv({ LC_CTYPE: 'UTF-8' }, {}, {}, 'darwin')
  assert.equal(lcCtypeEnv.LC_CTYPE, 'UTF-8')
  assert.equal('LANG' in lcCtypeEnv, false)

  // 4. Existing GIT_CONFIG_COUNT=2 preserved and appended at index 2
  const gitEnv = buildPtySpawnEnv({
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Alice',
    GIT_CONFIG_KEY_1: 'safe.directory',
    GIT_CONFIG_VALUE_1: '*'
  }, {}, {}, 'darwin')
  assert.equal(gitEnv.GIT_CONFIG_COUNT, '3')
  assert.equal(gitEnv.GIT_CONFIG_KEY_0, 'user.name')
  assert.equal(gitEnv.GIT_CONFIG_KEY_1, 'safe.directory')
  assert.equal(gitEnv.GIT_CONFIG_KEY_2, 'core.quotepath')
  assert.equal(gitEnv.GIT_CONFIG_VALUE_2, 'false')

  // 5. Nested launch does not duplicate core.quotepath; explicit user core.quotepath=true is respected
  const nested = buildPtySpawnEnv(gitEnv, {}, {}, 'darwin')
  assert.equal(nested.GIT_CONFIG_COUNT, '3')
  assert.equal('GIT_CONFIG_KEY_3' in nested, false)

  const explicitTrue = buildPtySpawnEnv({
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'Core.QuotePath',
    GIT_CONFIG_VALUE_0: 'true'
  }, {}, {}, 'darwin')
  assert.equal(explicitTrue.GIT_CONFIG_COUNT, '1')
  assert.equal(explicitTrue.GIT_CONFIG_VALUE_0, 'true')
  assert.equal('GIT_CONFIG_KEY_1' in explicitTrue, false)

  // 6. Invalid or overflowing GIT_CONFIG_COUNT safely resets to 1 at index 0
  for (const invalidCount of ['', 'not-a-number', '-3', '2147483647', '999999999999999']) {
    const recovered = buildPtySpawnEnv({ GIT_CONFIG_COUNT: invalidCount }, {}, {}, 'darwin')
    assert.equal(recovered.GIT_CONFIG_COUNT, '1')
    assert.equal(recovered.GIT_CONFIG_KEY_0, 'core.quotepath')
    assert.equal(recovered.GIT_CONFIG_VALUE_0, 'false')
  }

  // 7. Windows (win32) uses case-insensitive matching and strips duplicate/empty keys cleanly
  const winEnv = buildPtySpawnEnv(
    {
      lang: '',
      LANG: 'zh_CN.UTF-8',
      lc_all: '',
      git_config_count: '1',
      git_config_key_0: 'core.autocrlf',
      git_config_value_0: 'false'
    },
    { PROMPT: '$P$G' },
    { ONWARD_API_PORT: '4321' },
    'win32'
  )
  assert.equal(winEnv.LANG, 'zh_CN.UTF-8')
  assert.equal('lc_all' in winEnv, false)
  assert.equal('LC_ALL' in winEnv, false)
  assert.equal('git_config_count' in winEnv, false)
  assert.equal(winEnv.GIT_CONFIG_COUNT, '2')
  assert.equal(winEnv.GIT_CONFIG_KEY_1, 'core.quotepath')
  assert.equal(winEnv.GIT_CONFIG_VALUE_1, 'false')
  assert.equal(winEnv.PROMPT, '$P$G')
  assert.equal(winEnv.ONWARD_API_PORT, '4321')
})

test('TKE-U11: shared automated terminal protocol reply classifier bounds length and rejects multiline pastes', () => {
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?2026;2$y'), 'decrpm')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?62;22c'), 'da')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[24;80R'), 'cpr-dsr')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?1u'), 'kitty-kb')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[I'), 'focus')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[<64;20;10M'), 'mouse')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b]11;rgb:1e1e/1e1e/1e1e\x07'), 'dcs-osc')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1bP1+r544e=7874\x1b\\'), 'dcs-osc')

  // Interactive keys and ordinary input never match
  for (const input of ['', 'a', '\r', '\x1b', '\x1b[A', '\x1b[13;2u', '\x1bOP']) {
    assert.equal(isAutomatedTerminalProtocolReply(input), false)
  }

  // > 512 B payloads and multiline OSC/DCS strings must NOT match
  const oversizedOsc = `\x1b]0;${'x'.repeat(600)}\x07`
  const multilineOsc = '\x1b]0;line1\nline2\x07'
  const multilineDcs = '\x1bPline1\r\nline2\x1b\\'
  assert.equal(isAutomatedTerminalProtocolReply(oversizedOsc), false)
  assert.equal(isAutomatedTerminalProtocolReply(multilineOsc), false)
  assert.equal(isAutomatedTerminalProtocolReply(multilineDcs), false)
})
