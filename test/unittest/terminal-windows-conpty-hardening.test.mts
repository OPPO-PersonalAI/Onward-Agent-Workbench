/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Paired unit tests for the unified TerminalPlatformProfile layer and Windows ConPTY hardening:
 *   - Default-on Windows bundled ConPTY DLL policy with =0 opt-out
 *   - Unified `resolveTerminalPlatformProfile` across win32 (conpty-dll / conpty-inbox), darwin, and linux
 *   - Windows OS build-number parsing & xterm.js `windowsPty` resolution
 *   - `TerminalInputAdapter` `kittyEnabled` gating (explicit true/false + default true)
 *   - Unfocused DECSET ?1003h pure hover (`mousemove` with `buttons === 0`) gating
 *   - Windows descendant process-tree selection & PID-reuse-safe case-insensitive verification
 *   - Preload / renderer / main wiring invariants (single source of truth, no scattered win32 checks)
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-windows-conpty-hardening.test.mts
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER,
  BUNDLED_CONPTY_VERSION,
  parseWindowsBuildNumber,
  resolveTerminalPlatformProfile,
  shouldUseWindowsConptyDll
} from '../../electron/shared/terminal-platform-profile.ts'
import {
  selectWindowsDescendantRows,
  verifyWindowsDescendantTargets
} from '../../electron/main/quit-activity.ts'
import {
  shouldSuppressUnfocusedAnyEventHover
} from '../../src/terminal/terminal-mouse-hover-gate.ts'
import { keyEvent, loadProductionModule } from '../autotest/cli-shortcut-compatibility-support.mjs'

const { TerminalInputAdapter } = loadProductionModule('src/terminal/terminal-input-adapter.ts') as {
  TerminalInputAdapter: new (terminal: unknown, services: unknown) => {
    kittyEnabled: boolean
    protocol: { flags: number; depth: number; buffer: 'normal' | 'alternate' }
    handleKey: (event: KeyboardEvent) => boolean
    paste: (entry: 'keyboard' | 'context' | 'native', supplied?: unknown) => Promise<void>
    dispose: () => void
  }
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('WCH-U01: shouldUseWindowsConptyDll defaults to true on win32, supports =0 opt-out, and is false on macOS/Linux', () => {
  assert.equal(shouldUseWindowsConptyDll('win32', {}), true)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), true)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '' }), true)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: 'true' }), true)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }), false)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: ' 0 ' }), false)

  assert.equal(shouldUseWindowsConptyDll('darwin', {}), false)
  assert.equal(shouldUseWindowsConptyDll('darwin', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), false)
  assert.equal(shouldUseWindowsConptyDll('linux', {}), false)
  assert.equal(shouldUseWindowsConptyDll('linux', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), false)
})

test('WCH-U02: resolveTerminalPlatformProfile unifies ptyBackend, windowsPty, and kittyKeyboardEnabled across all platforms', () => {
  // Windows default: bundled conpty.dll (OpenConsole.exe) + Kitty ON
  assert.deepEqual(
    resolveTerminalPlatformProfile({ platform: 'win32', osRelease: '10.0.26100', env: {} }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-dll',
      windowsUseConptyDll: true,
      conptyRuntimeVersion: BUNDLED_CONPTY_VERSION,
      windowsPty: { backend: 'conpty', buildNumber: 26100 },
      kittyKeyboardEnabled: true
    }
  )
  // Windows explicit =1 on Win10 (19045 < 21376): bundled conpty.dll (OpenConsole 1.25+)
  // floors windowsPty.buildNumber to BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER (>= 26100) so
  // xterm.js keeps line reflow enabled instead of arming legacy pre-21376 conhost hacks.
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'win32',
      osRelease: '10.0.19045.4529',
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }
    }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-dll',
      windowsUseConptyDll: true,
      conptyRuntimeVersion: BUNDLED_CONPTY_VERSION,
      windowsPty: { backend: 'conpty', buildNumber: BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER },
      kittyKeyboardEnabled: true
    }
  )
  // Windows newer OS build (> 26100) is preserved under conpty-dll
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'win32',
      osRelease: '10.0.26200',
      env: {}
    }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-dll',
      windowsUseConptyDll: true,
      conptyRuntimeVersion: BUNDLED_CONPTY_VERSION,
      windowsPty: { backend: 'conpty', buildNumber: 26200 },
      kittyKeyboardEnabled: true
    }
  )
  // Windows missing/unparseable osRelease under conpty-dll still reports the bundled OpenConsole floor
  assert.deepEqual(
    resolveTerminalPlatformProfile({ platform: 'win32', osRelease: '', env: {} }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-dll',
      windowsUseConptyDll: true,
      conptyRuntimeVersion: BUNDLED_CONPTY_VERSION,
      windowsPty: { backend: 'conpty', buildNumber: BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER },
      kittyKeyboardEnabled: true
    }
  )
  // Windows opt-out =0 on Win10 keeps the actual inbox conhost OS buildNumber (19045)
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'win32',
      osRelease: '10.0.19045.4529',
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }
    }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-inbox',
      windowsUseConptyDll: false,
      windowsPty: { backend: 'conpty', buildNumber: 19045 },
      kittyKeyboardEnabled: false
    }
  )
  // Windows opt-out =0: inbox conhost.exe + Kitty OFF
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'win32',
      osRelease: '10.0.26100',
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }
    }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-inbox',
      windowsUseConptyDll: false,
      windowsPty: { backend: 'conpty', buildNumber: 26100 },
      kittyKeyboardEnabled: false
    }
  )
  // Windows opt-out =0 without buildNumber
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'win32',
      osRelease: undefined,
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: ' 0 ' }
    }),
    {
      platform: 'win32',
      ptyBackend: 'conpty-inbox',
      windowsUseConptyDll: false,
      windowsPty: { backend: 'conpty' },
      kittyKeyboardEnabled: false
    }
  )
  // macOS: unix-pty, no windowsPty, Kitty ON even if ONWARD_WINDOWS_USE_CONPTY_DLL=0/1
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'darwin',
      osRelease: '24.5.0',
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }
    }),
    {
      platform: 'darwin',
      ptyBackend: 'unix-pty',
      windowsUseConptyDll: false,
      windowsPty: undefined,
      kittyKeyboardEnabled: true
    }
  )
  // Linux: unix-pty, no windowsPty, Kitty ON
  assert.deepEqual(
    resolveTerminalPlatformProfile({
      platform: 'linux',
      osRelease: '6.8.0-45-generic',
      env: { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }
    }),
    {
      platform: 'linux',
      ptyBackend: 'unix-pty',
      windowsUseConptyDll: false,
      windowsPty: undefined,
      kittyKeyboardEnabled: true
    }
  )
})

test('WCH-U03: parseWindowsBuildNumber parses Windows releases and rejects non-Windows or malformed strings', () => {
  assert.equal(parseWindowsBuildNumber('10.0.26100'), 26100)
  assert.equal(parseWindowsBuildNumber('10.0.22631.4317'), 22631)
  assert.equal(parseWindowsBuildNumber('10.0.19045'), 19045)
  assert.equal(parseWindowsBuildNumber('10.0.21376-SP0'), 21376)
  assert.equal(parseWindowsBuildNumber(' 6.3.9600 '), 9600)

  assert.equal(parseWindowsBuildNumber(''), undefined)
  assert.equal(parseWindowsBuildNumber(null), undefined)
  assert.equal(parseWindowsBuildNumber(undefined), undefined)
  assert.equal(parseWindowsBuildNumber('not-a-version'), undefined)
  assert.equal(parseWindowsBuildNumber('24.5.0'), undefined) // macOS Darwin build=0
  assert.equal(parseWindowsBuildNumber('6.8.0-45-generic'), undefined) // Linux build=0
  assert.equal(parseWindowsBuildNumber('5.1.2600'), undefined) // pre-Vista
})

test('WCH-U04: TerminalInputAdapter honors kittyEnabled=false/true/default without platform branching', async () => {
  const makeMockTerminal = () => {
    const emitted: string[] = []
    const pasted: string[] = []
    const csiHandlers: Array<{ id: { prefix?: string; intermediates?: string; final: string }; cb: (params: number[]) => boolean }> = []
    const escHandlers: Array<{ id: { final: string }; cb: () => boolean }> = []
    let selection = ''
    let customHandler: ((event: KeyboardEvent) => boolean) | null = null
    const terminal = {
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
        active: { type: 'normal' as const },
        onBufferChange: () => ({ dispose: () => {} })
      },
      input: (data: string) => { emitted.push(data) },
      attachCustomKeyEventHandler: (cb: (event: KeyboardEvent) => boolean) => { customHandler = cb },
      hasSelection: () => selection.length > 0,
      getSelection: () => selection,
      clearSelection: () => { selection = '' },
      paste: (text: string) => { pasted.push(text) }
    }
    return {
      terminal,
      emitted,
      pasted,
      csiHandlers,
      escHandlers,
      setSelection: (s: string) => { selection = s },
      getCustomHandler: () => customHandler
    }
  }

  // kittyEnabled: false (e.g., conpty-inbox profile): Kitty CSI u handlers are NOT registered,
  // Ctrl+C falls through to legacy xterm handling (\x03), while copy-with-selection & Ctrl+V paste still work.
  const disabledMock = makeMockTerminal()
  const disabledTraces: Array<{ kind: string; detail: Record<string, unknown> }> = []
  const copied: string[] = []
  const disabledAdapter = new TerminalInputAdapter(disabledMock.terminal, {
    platform: 'win32',
    kittyEnabled: false,
    readClipboard: async () => ({ kind: 'text', text: 'hello-paste' }),
    copyText: async (text: string) => { copied.push(text) },
    trace: (kind: string, detail: Record<string, unknown>) => disabledTraces.push({ kind, detail })
  })
  try {
    assert.equal(disabledAdapter.kittyEnabled, false)
    assert.equal(disabledMock.csiHandlers.length, 0, 'kittyEnabled=false must not register any Kitty CSI u handlers')
    assert.equal(disabledMock.escHandlers.length, 1, 'RIS handler stays installed to cancel stale pastes')
    assert.ok(
      disabledTraces.some(t => t.kind === 'protocol' && t.detail.reason === 'disabled-by-platform-profile' && t.detail.kittyEnabled === false)
    )
    // Ctrl+C without selection returns true so xterm emits legacy \x03
    assert.equal(disabledMock.getCustomHandler()!(keyEvent('Control+C') as unknown as KeyboardEvent), true)
    assert.deepEqual(disabledMock.emitted, [])

    // Ctrl+C with selection still copies and suppresses SIGINT
    disabledMock.setSelection('selected-text')
    assert.equal(disabledMock.getCustomHandler()!(keyEvent('Control+C') as unknown as KeyboardEvent), false)
    await Promise.resolve()
    assert.deepEqual(copied, ['selected-text'])

    // Ctrl+V paste still works
    await disabledAdapter.paste('keyboard')
    assert.deepEqual(disabledMock.pasted, ['hello-paste'])
  } finally {
    disabledAdapter.dispose()
  }

  // kittyEnabled: true (conpty-dll / darwin / linux): Kitty stays fully active
  const enabledMock = makeMockTerminal()
  const enabledAdapter = new TerminalInputAdapter(enabledMock.terminal, {
    platform: 'win32',
    kittyEnabled: true,
    readClipboard: async () => ({ kind: 'empty' }),
    copyText: async () => {},
    trace: () => {}
  })
  try {
    assert.equal(enabledAdapter.kittyEnabled, true)
    const queryHandler = enabledMock.csiHandlers.find(h => h.id.prefix === '?' && h.id.final === 'u')
    const pushHandler = enabledMock.csiHandlers.find(h => h.id.prefix === '>' && h.id.final === 'u')
    assert.ok(queryHandler && pushHandler, 'kittyEnabled=true must register Kitty CSI ?/> u handlers')
    queryHandler.cb([])
    assert.deepEqual(enabledMock.emitted, ['\x1b[?0u'])

    enabledMock.emitted.length = 0
    pushHandler.cb([5])
    assert.equal(enabledMock.getCustomHandler()!(keyEvent('Control+C') as unknown as KeyboardEvent), false)
    assert.equal(enabledMock.getCustomHandler()!(keyEvent('Shift+Enter') as unknown as KeyboardEvent), false)
    assert.deepEqual(enabledMock.emitted, ['\x1b[99;5u', '\x1b[13;2u'])
  } finally {
    enabledAdapter.dispose()
  }

  // kittyEnabled omitted defaults to true
  const defaultMock = makeMockTerminal()
  const defaultAdapter = new TerminalInputAdapter(defaultMock.terminal, {
    platform: 'win32',
    readClipboard: async () => ({ kind: 'empty' }),
    copyText: async () => {},
    trace: () => {}
  })
  try {
    assert.equal(defaultAdapter.kittyEnabled, true)
    assert.ok(defaultMock.csiHandlers.some(h => h.id.prefix === '?' && h.id.final === 'u'))
  } finally {
    defaultAdapter.dispose()
  }
})

test('WCH-U05: shouldSuppressUnfocusedAnyEventHover gates ONLY unfocused pure-hover mousemove under ?1003h (any)', () => {
  const modes = ['none', 'x10', 'vt200', 'drag', 'any'] as const
  const events = ['mousemove', 'mousedown', 'mouseup', 'wheel'] as const
  const buttonMasks = [0, 1, 2, 4] as const

  for (const mode of modes) {
    for (const eventType of events) {
      for (const buttons of buttonMasks) {
        for (const isFocused of [false, true]) {
          const expected = !isFocused && eventType === 'mousemove' && buttons === 0 && mode === 'any'
          assert.equal(
            shouldSuppressUnfocusedAnyEventHover({ eventType, buttons, mouseTrackingMode: mode, isFocused }),
            expected,
            `mismatch for mode=${mode} event=${eventType} buttons=${buttons} isFocused=${isFocused}`
          )
        }
      }
    }
  }

  assert.equal(
    shouldSuppressUnfocusedAnyEventHover({
      eventType: 'mousemove',
      buttons: 0,
      mouseTrackingMode: undefined,
      isFocused: false
    }),
    false
  )
})

test('WCH-U06: Windows descendant process-tree selection and case-insensitive PID-reuse-safe verification', () => {
  const table = [
    { pid: 100, ppid: 1, name: 'electron.exe' },
    { pid: 1000, ppid: 100, name: 'powershell.exe' },
    { pid: 2000, ppid: 1000, name: 'cli-agent.exe' },
    { pid: 3000, ppid: 2000, name: 'node.exe' },
    { pid: 3001, ppid: 2000, name: 'wsl.exe' },
    { pid: 9999, ppid: 1, name: 'unrelated.exe' }
  ]

  const descendants = selectWindowsDescendantRows(table, [1000], 100)
  assert.deepEqual(
    descendants.map(r => r.pid).sort((a, b) => a - b),
    [2000, 3000, 3001]
  )

  // Self PID is excluded even if malformed table links it under the shell
  const malformed = [...table, { pid: 100, ppid: 2000, name: 'electron.exe' }]
  assert.ok(!selectWindowsDescendantRows(malformed, [1000], 100).some(r => r.pid === 100))

  // Fresh table: 2000 exited, 3000 recycled by unrelated process, 3001 still alive with different filename case
  const freshTable = [
    { pid: 100, ppid: 1, name: 'electron.exe' },
    { pid: 3000, ppid: 1, name: 'notepad.exe' },
    { pid: 3001, ppid: 2000, name: 'WSL.EXE' }
  ]
  assert.deepEqual(verifyWindowsDescendantTargets(descendants, freshTable, 100), [3001])
})

test('WCH-U07: TerminalPlatformProfile single-source wiring and PtyManager Windows fast-teardown invariants', () => {
  const sessionMgrSrc = readFileSync(join(REPO_ROOT, 'src/terminal/terminal-session-manager.ts'), 'utf8')
  const terminalTsxSrc = readFileSync(join(REPO_ROOT, 'src/components/Terminal/Terminal.tsx'), 'utf8')
  const inputAdapterSrc = readFileSync(join(REPO_ROOT, 'src/terminal/terminal-input-adapter.ts'), 'utf8')
  const preloadSrc = readFileSync(join(REPO_ROOT, 'electron/preload/index.ts'), 'utf8')
  const ptyMgrSrc = readFileSync(join(REPO_ROOT, 'electron/main/pty-manager.ts'), 'utf8')
  const ptyWin32Src = readFileSync(join(REPO_ROOT, 'electron/main/pty-platform-win32.ts'), 'utf8')
  const ptyPosixSrc = readFileSync(join(REPO_ROOT, 'electron/main/pty-platform-posix.ts'), 'utf8')
  const rcdRuntimeSrc = readFileSync(join(REPO_ROOT, 'electron/main/root-cause-diag-runtime.ts'), 'utf8')

  // Preload resolves once via shared TerminalPlatformProfile and exposes terminalPlatformProfile
  assert.match(preloadSrc, /resolveTerminalPlatformProfile\(/)
  assert.match(preloadSrc, /terminalPlatformProfile/)
  assert.doesNotMatch(preloadSrc, /windowsUseConptyDll/)

  // Both XTerm creation sites consume window.electronAPI?.terminalPlatformProfile?.windowsPty
  assert.match(sessionMgrSrc, /const platformProfile = window\.electronAPI\?\.terminalPlatformProfile/)
  assert.match(sessionMgrSrc, /platformProfile\?\.windowsPty/)
  assert.match(sessionMgrSrc, /kittyEnabled:\s*platformProfile\?\.kittyKeyboardEnabled \?\? true/)
  assert.match(sessionMgrSrc, /shouldSuppressUnfocusedAnyEventHover\(/)
  assert.match(terminalTsxSrc, /window\.electronAPI\?\.terminalPlatformProfile\?\.windowsPty/)

  // No scattered win32 checks in Terminal.tsx or TerminalInputAdapter
  assert.doesNotMatch(terminalTsxSrc, /platform\s*===\s*['"]win32['"]/)
  assert.doesNotMatch(inputAdapterSrc, /platform\s*===\s*['"]win32['"]/)
  assert.doesNotMatch(inputAdapterSrc, /windowsUseConptyDll/)

  // PtyManager delegates platform-specific behavior through PtyPlatformAdapter
  assert.match(ptyMgrSrc, /from '\.\.\/shared\/terminal-platform-profile\.ts'/)
  assert.match(ptyMgrSrc, /from '\.\/pty-platform-adapter\.ts'/)
  assert.doesNotMatch(ptyMgrSrc, /WindowsConinSelfHealController/)
  assert.doesNotMatch(ptyMgrSrc, /applyWindowsFastTeardownHooks/)

  // POSIX adapter must stay completely free of Windows module imports
  assert.doesNotMatch(ptyPosixSrc, /windows-conin-self-heal|windows-conpty-runtime-info|windows-console-mode-probe/)

  // Windows adapter preserves fast-teardown hooks and terminalId-bearing killRecord
  assert.match(
    ptyWin32Src,
    /applyWindowsFastTeardownHooks\(record\)\s*killRecord\(record, false, terminalId\)/,
    'Windows adapter dispose fallback and descendant teardown must apply fast-teardown hooks and pass terminalId into killRecord'
  )

  // RCD runtime must lazy-import windows-console-mode-probe so macOS/Linux bundles exclude Win32 probe code
  assert.doesNotMatch(
    rcdRuntimeSrc,
    /^import\s+\{[^}]*WindowsConsoleModeProbeCoordinator/m,
    'root-cause-diag-runtime.ts must not statically import WindowsConsoleModeProbeCoordinator'
  )
  assert.match(rcdRuntimeSrc, /import\('\.\/windows-console-mode-probe'\)/)
})
