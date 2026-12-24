/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/pty-platform-adapter.test.mts
 *
 * Locks the platform-isolation boundary between Windows (`win32`) and POSIX
 * (`darwin` / `linux`) PTY adapters and verifies that `requestAltScreenRepaint`
 * uses the unified guarded `rows - 1 -> 16 ms -> rows` resize nudge across all
 * three platforms (fixing POSIX foreground-group `SIGWINCH` delivery and Node
 * `tty.WriteStream` same-dimension resize suppression).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'

import {
  createPtyPlatformAdapter,
  type PtyPlatformAdapterDeps,
  type PtyTeardownRecord
} from '../../electron/main/pty-platform-adapter.ts'
import { applyWindowsFastTeardownHooks } from '../../electron/main/pty-platform-win32.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function makeDeps(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = {}
): PtyPlatformAdapterDeps {
  return {
    platform,
    env,
    resolvePtyPid: () => null,
    recordTrace: () => {},
    isPidAlive: () => false,
    waitForPidsExit: async () => {}
  }
}

test('PPA-U01: createPtyPlatformAdapter isolates Windows vs macOS/Linux capabilities and shell defaults', () => {
  const winDefault = createPtyPlatformAdapter(makeDeps('win32', {}))
  assert.equal(winDefault.platform, 'win32')
  assert.equal(winDefault.promptInputSettleMs, 500)
  assert.equal(winDefault.largeWriteChunkSize, 8192)
  assert.equal(winDefault.largeWriteChunkDelayMs, 1)
  assert.equal(winDefault.useConptyDll, true)
  assert.deepEqual(winDefault.getDefaultShellArgs(false), [])
  assert.equal(winDefault.detectShellKind('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), 'powershell')
  assert.equal(winDefault.detectShellKind('C:\\Windows\\System32\\cmd.exe'), 'cmd')
  assert.deepEqual(winDefault.getSpawnOptionsExtra(), { useConptyDll: true })
  assert.deepEqual(winDefault.getSpawnTraceExtra(), { useConptyDll: true })
  assert.deepEqual(winDefault.getPlatformShellIntegration('C:\\Windows\\System32\\cmd.exe', false), {
    env: { PROMPT: '$e]9;9;$P$e\\$P$G' },
    mode: 'cmd-prompt-env'
  })
  assert.equal(winDefault.getPlatformShellIntegration('C:\\Windows\\System32\\cmd.exe', true), null)
  assert.equal(winDefault.getPlatformShellIntegration('pwsh.exe', false), null)

  const winInbox = createPtyPlatformAdapter(makeDeps('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }))
  assert.equal(winInbox.useConptyDll, false)
  assert.deepEqual(winInbox.getSpawnOptionsExtra(), {})
  assert.deepEqual(winInbox.getSpawnTraceExtra(), { useConptyDll: false })

  for (const posixPlatform of ['darwin', 'linux'] as const) {
    const posix = createPtyPlatformAdapter(makeDeps(posixPlatform, { SHELL: '/bin/zsh', ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }))
    assert.equal(posix.platform, posixPlatform)
    assert.equal(posix.promptInputSettleMs, 150)
    assert.equal(posix.largeWriteChunkSize, null)
    assert.equal(posix.largeWriteChunkDelayMs, 0)
    assert.equal(posix.useConptyDll, false)
    assert.equal(posix.resolveDefaultShell(), '/bin/zsh')
    assert.deepEqual(posix.getDefaultShellArgs(false), ['-l'])
    assert.deepEqual(posix.getDefaultShellArgs(true), [])
    assert.equal(posix.detectShellKind('/bin/zsh'), 'posix')
    assert.equal(posix.getPlatformShellIntegration('/bin/zsh', false), null)
    assert.deepEqual(posix.getSpawnOptionsExtra(), {})
    assert.deepEqual(posix.getEnvSanitizedTraceExtra(), {})
    assert.deepEqual(posix.getSpawnTraceExtra(), {})
    assert.deepEqual(
      posix.prepareSpawnCommand({ shellKind: 'posix', execArgs: ['-l'], cwd: '/Users/dev' }),
      { spawnArgs: ['-l'], spawnCwd: '/Users/dev', extraEnv: {} }
    )
    // Lifecycle hooks are strict no-ops on POSIX
    posix.onTerminalCreate('t1')
    posix.onTerminalOutput('t1', '\x1b[?1049h', true)
    posix.onTerminalWrite('t1', '\x1b[A')
    posix.onTerminalResize('t1', 80, 24)
    posix.recordHealthyInputMode('t1', 0x0217)
    posix.onTerminalDispose('t1')
    posix.clearAllTerminals()
  }
})

test('PPA-U02: applyWindowsFastTeardownHooks neutralizes slow node-pty agent drains cleanly', async () => {
  let cleanUpCalls = 0
  let destroyCalls = 0
  const agent = {
    _innerPid: 4321,
    _getConsoleProcessList: async () => [4321, 9999],
    _flushDataAndCleanUp: () => { throw new Error('slow flush should be bypassed') },
    _cleanUpProcess: () => { cleanUpCalls += 1 },
    _conoutSocketWorker: {
      _drainDataAndClose: () => { throw new Error('slow drain should be bypassed') },
      _destroySocket: async () => { destroyCalls += 1 }
    }
  }
  const record = {
    pty: { pid: 4321, _agent: agent } as unknown as PtyTeardownRecord['pty'],
    shellKind: 'powershell',
    exited: false,
    disposed: true,
    exitDisposable: { dispose: () => {} }
  } as PtyTeardownRecord

  applyWindowsFastTeardownHooks(record)
  assert.deepEqual(await agent._getConsoleProcessList(), [4321])
  agent._flushDataAndCleanUp()
  agent._conoutSocketWorker._drainDataAndClose()
  assert.equal(cleanUpCalls, 1)
  assert.equal(destroyCalls, 1)
})

test('PPA-U03: PtyManager.requestAltScreenRepaint uses unified resize-nudge across win32, darwin, and linux', () => {
  for (const targetPlatform of ['win32', 'darwin', 'linux'] as const) {
    let now = 10_000
    let nextTimer = 0
    const timers = new Map<number, () => void>()
    const resizes: Array<{ cols: number; rows: number }> = []

    const compiled = new Map<string, string>()
    const modules = new Map<string, { exports: Record<string, unknown> }>()
    const forbidden = () => { throw new Error('Unexpected native boundary call') }
    const trace = {
      record: () => {},
      recordComplete: () => {},
      nowUs: () => 0,
      summarizeText: () => ({}),
      markTaskRunning: () => {},
      markTaskIdle: () => {},
      markTaskExited: () => {}
    }
    const boundaries = new Map<string, unknown>([
      ['electron', { app: { getPath: forbidden, getVersion: () => '2.0.1' } }],
      ['node-pty', { spawn: forbidden }],
      ['path', path],
      ['os', { platform: () => targetPlatform, homedir: forbidden, tmpdir: forbidden, hostname: () => 'host' }],
      ['child_process', { execFileSync: forbidden }],
      ['fs', { existsSync: forbidden, mkdirSync: forbidden, writeFileSync: forbidden }],
      [path.join(ROOT, 'electron/main/performance-trace.ts'), { performanceTrace: trace }],
      [path.join(ROOT, 'electron/main/api-server.ts'), { getApiPort: () => 0 }],
      [path.join(ROOT, 'electron/main/windows-conpty-runtime-info.ts'), { getActiveWindowsConptyRuntimeInfo: () => null }],
      ...[
        'terminal-env',
        'terminal-cwd-validation',
        'powershell-inline-integration',
        'process-table',
        'quit-activity'
      ].map((name) => [path.join(ROOT, `electron/main/${name}.ts`), {}] as [string, unknown])
    ])

    const FakeDate = class extends Date {
      static override now(): number { return now }
    }

    const load = (filename: string): Record<string, unknown> => {
      if (boundaries.has(filename)) return boundaries.get(filename) as Record<string, unknown>
      if (modules.has(filename)) return modules.get(filename)!.exports
      if (!compiled.has(filename)) {
        compiled.set(
          filename,
          ts.transpileModule(readFileSync(filename, 'utf8'), {
            fileName: filename,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
          }).outputText
        )
      }
      const mod = { exports: {} as Record<string, unknown> }
      modules.set(filename, mod)
      const localRequire = (specifier: string) => {
        if (boundaries.has(specifier)) return boundaries.get(specifier)
        const resolved = path.resolve(path.dirname(filename), specifier)
        return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
      }
      new Function('require', 'module', 'exports', 'process', 'Date', 'setTimeout', 'clearTimeout', 'console', compiled.get(filename)!)(
        localRequire,
        mod,
        mod.exports,
        { platform: targetPlatform, env: {}, pid: 999 },
        FakeDate,
        (cb: () => void) => {
          const id = ++nextTimer
          timers.set(id, cb)
          return id
        },
        (id: number) => { timers.delete(id) },
        { ...console, log() {}, warn() {} }
      )
      return mod.exports
    }

    const { ptyManager } = load(path.join(ROOT, 'electron/main/pty-manager.ts')) as {
      ptyManager: {
        instances: Map<string, Record<string, unknown>>
        requestAltScreenRepaint: (id: string) => { triggered: boolean; strategy: string; reason?: string; cols?: number; rows?: number }
        resize: (id: string, cols: number, rows: number) => boolean
      }
    }

    ptyManager.instances.set('t1', {
      pty: {
        pid: 12345,
        resize: (cols: number, rows: number) => resizes.push({ cols, rows }),
        kill: () => {}
      },
      shellKind: targetPlatform === 'win32' ? 'powershell' : 'posix',
      integrationMode: 'none',
      externalDisposables: [],
      exitDisposable: { dispose: () => {} },
      exitPromise: new Promise(() => {}),
      exited: false,
      writeQueue: Promise.resolve(),
      queuedWrites: 0,
      inputWaits: new Set(),
      disposed: false,
      cols: 120,
      rows: 40,
      resizeGeneration: 0,
      altRepaintTimer: null,
      lastAltRepaintAt: 0
    })

    // 1. Trigger repaint -> immediate rows - 1 nudge, followed by restore on timer
    const first = ptyManager.requestAltScreenRepaint('t1')
    assert.deepEqual(first, { triggered: true, strategy: 'resize-nudge', cols: 120, rows: 40 })
    assert.deepEqual(resizes, [{ cols: 120, rows: 39 }])
    assert.equal(timers.size, 1)

    // 2. Cooldown blocks immediate second trigger
    const cooled = ptyManager.requestAltScreenRepaint('t1')
    assert.equal(cooled.triggered, false)
    assert.equal(cooled.strategy, 'skipped')
    assert.equal(cooled.reason, 'cooldown')

    // 3. Firing the restore timer restores original dimensions
    for (const [id, cb] of Array.from(timers.entries())) {
      timers.delete(id)
      cb()
    }
    assert.deepEqual(resizes, [
      { cols: 120, rows: 39 },
      { cols: 120, rows: 40 }
    ])

    // 4. After cooldown, a real user resize cancels the pending restore nudge cleanly
    now += 1500
    const second = ptyManager.requestAltScreenRepaint('t1')
    assert.equal(second.triggered, true)
    assert.equal(timers.size, 1)
    assert.equal(ptyManager.resize('t1', 100, 30), true)
    assert.equal(timers.size, 0, 'real resize must cancel pending alt-repaint restore timer')
  }
})
