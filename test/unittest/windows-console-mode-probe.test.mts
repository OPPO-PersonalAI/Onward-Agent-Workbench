/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/windows-console-mode-probe.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  CONSOLE_PROBE_ERROR_MAX_LEN,
  CONSOLE_PROCESS_CMD_MAX_LEN,
  DEFAULT_WINDOWS_TUI_CONIN_MODE,
  WindowsConsoleModeProbeCoordinator,
  buildConsoleInputRestoreScript,
  buildConsoleModeProbeScript,
  buildEncodedPowerShellCommand,
  decodeConsoleMode,
  parseConsoleInputRestoreOutput,
  parseConsoleProbeOutput,
  restoreWindowsConsoleInputMode,
  sanitizeConsoleProbeError,
  sanitizeConsoleProcessCommandLine
} from '../../electron/main/windows-console-mode-probe.ts'

test('WCMP-U-01: buildEncodedPowerShellCommand encodes UTF-16LE Base64 losslessly', () => {
  const script = `$x = 'hello'; Write-Output $x`
  const encoded = buildEncodedPowerShellCommand(script)
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.equal(decoded, script)
})

test('WCMP-U-02: decodeConsoleMode decodes healthy baseline, VT-cleared, mouse-set, and null modes', () => {
  const healthy = decodeConsoleMode(0x0288, 0x000f)
  assert.equal(healthy.coninHex, '0x0288')
  assert.equal(healthy.conoutHex, '0x000F')
  assert.equal(healthy.vtInput0200, true)
  assert.equal(healthy.mouseInput0010, false)
  assert.equal(healthy.verdict, 'ok')
  assert.ok(healthy.coninFlags.includes('ENABLE_VIRTUAL_TERMINAL_INPUT'))
  assert.ok(healthy.coninFlags.includes('ENABLE_WINDOW_INPUT'))
  assert.ok(healthy.coninFlags.includes('ENABLE_EXTENDED_FLAGS'))
  assert.ok(healthy.conoutFlags.includes('ENABLE_VIRTUAL_TERMINAL_PROCESSING'))

  const cleared = decodeConsoleMode(0x0098, 0x000f)
  assert.equal(cleared.coninHex, '0x0098')
  assert.equal(cleared.vtInput0200, false)
  assert.equal(cleared.mouseInput0010, true)
  assert.equal(cleared.verdict, 'vt-input-cleared')

  const mouseAlsoOn = decodeConsoleMode(0x0298, 0x000f)
  assert.equal(mouseAlsoOn.vtInput0200, true)
  assert.equal(mouseAlsoOn.mouseInput0010, true)
  assert.equal(mouseAlsoOn.verdict, 'mouse-input-set')

  const missing = decodeConsoleMode(null, null)
  assert.equal(missing.coninHex, null)
  assert.equal(missing.conoutHex, null)
  assert.equal(missing.vtInput0200, null)
  assert.equal(missing.mouseInput0010, null)
  assert.equal(missing.verdict, 'unavailable')
})

test('WCMP-U-03: parseConsoleProbeOutput parses batched JSON, single objects, BOM, and tolerates malformed input', () => {
  const raw = JSON.stringify([
    {
      pid: 1234,
      ok: true,
      attachError: 0,
      coninOk: true,
      coninMode: 0x0288,
      coninError: 0,
      conoutOk: true,
      conoutMode: 0x000f,
      conoutError: 0,
      attached: [{ pid: 1234, name: 'powershell' }, { pid: 5678, name: 'agy' }]
    },
    {
      pid: 9999,
      ok: false,
      attachError: 6,
      coninOk: false,
      coninMode: 0,
      coninError: 0,
      conoutOk: false,
      conoutMode: 0,
      conoutError: 0,
      attached: []
    }
  ])
  const parsed = parseConsoleProbeOutput('\uFEFF' + raw)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].pid, 1234)
  assert.equal(parsed[0].ok, true)
  assert.equal(parsed[0].conin, 0x0288)
  assert.equal(parsed[0].conout, 0x000f)
  assert.deepEqual(parsed[0].attached, [
    { pid: 1234, name: 'powershell' },
    { pid: 5678, name: 'agy' }
  ])
  assert.equal(parsed[1].pid, 9999)
  assert.equal(parsed[1].ok, false)
  assert.equal(parsed[1].conin, null)
  assert.equal(parsed[1].attachError, 6)

  // Single object (PowerShell ConvertTo-Json edge case)
  const single = parseConsoleProbeOutput(JSON.stringify({
    pid: 42,
    ok: true,
    coninOk: true,
    coninMode: 0x0208,
    conoutOk: true,
    conoutMode: 0x0007,
    attached: [{ pid: 42, name: 'node' }]
  }))
  assert.equal(single.length, 1)
  assert.equal(single[0].conin, 0x0208)

  // Malformed / empty inputs never throw
  assert.deepEqual(parseConsoleProbeOutput(''), [])
  assert.deepEqual(parseConsoleProbeOutput('   '), [])
  assert.deepEqual(parseConsoleProbeOutput('{not-json'), [])
  assert.deepEqual(parseConsoleProbeOutput(JSON.stringify([{ pid: -1 }])), [])
})

test('WCMP-U-04: buildConsoleModeProbeScript is strictly read-only and deduplicates PIDs', () => {
  const script = buildConsoleModeProbeScript([100, 200, 100, 0, -5], "C:\\Temp\\o'file.json")
  assert.ok(script.includes('$TargetPids = @(100,200)'))
  assert.ok(script.includes("$OutFile = 'C:\\Temp\\o''file.json'"))
  assert.equal(script.includes('SetConsoleMode'), false, 'probe worker must never reference SetConsoleMode')
  assert.ok(script.includes('GetConsoleMode'))
  assert.ok(script.includes('GetConsoleProcessList'))
})

test('WCMP-U-05: coordinator enforces single-flight coalescing on win32 and no-ops on non-win32', async () => {
  // Non-win32 no-op
  let posixCalls = 0
  const posixCoord = new WindowsConsoleModeProbeCoordinator({
    platform: 'darwin',
    listTargets: () => [{ terminalId: 't1', ptyPid: 100 }],
    onProbeResult: () => {},
    runBatch: async () => { posixCalls += 1; return [] }
  })
  assert.equal(posixCoord.isSupported(), false)
  posixCoord.triggerProbe('lock-screen')
  assert.equal(posixCalls, 0)

  // Win32 single-flight coalescing: 3 overlapping triggers -> 1 active + 1 coalesced follow-up
  const seenTriggers: string[] = []
  const resolvers: Array<() => void> = []
  const emitted: string[] = []
  const winCoord = new WindowsConsoleModeProbeCoordinator({
    platform: 'win32',
    listTargets: () => [{ terminalId: 't1', ptyPid: 100 }],
    onProbeResult: (rec) => emitted.push(`${rec.terminalId}:${rec.trigger}`),
    runBatch: (targets, trigger) => {
      seenTriggers.push(trigger)
      return new Promise((resolve) => {
        resolvers.push(() => {
          resolve(targets.map((t) => ({
            terminalId: t.terminalId,
            ptyPid: t.ptyPid,
            conin: 0x0288,
            conout: 0x000f,
            vtInput0200: true,
            mouseInput0010: false,
            attached: [{ pid: t.ptyPid, name: 'node' }],
            trigger,
            ts: 1000
          })))
        })
      })
    }
  })

  winCoord.triggerProbe('lock-screen')
  winCoord.triggerProbe('display-metrics-changed')
  winCoord.triggerProbe('wheel-unanswered')
  assert.deepEqual(seenTriggers, ['lock-screen'])

  // Resolve run 1 -> triggers ONE coalesced follow-up with the latest trigger ('wheel-unanswered')
  resolvers.shift()!()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(seenTriggers, ['lock-screen', 'wheel-unanswered'])

  resolvers.shift()!()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(emitted, ['t1:lock-screen', 't1:wheel-unanswered'])
  assert.equal(winCoord.getLastProbeSnapshot().t1.conin, 0x0288)
  winCoord.dispose()
})

test('WCMP-U-06: sanitizeConsoleProbeError strips -EncodedCommand base64 payloads and truncates to <= 240 chars', () => {
  assert.equal(CONSOLE_PROBE_ERROR_MAX_LEN, 240)

  const hugeBase64 = buildEncodedPowerShellCommand(
    buildConsoleModeProbeScript([72264, 73920, 65080], 'C:\\Temp\\probe.json')
  )
  assert.ok(hugeBase64.length > 4000, 'fixture must mirror real ~4 KB encoded probe script')

  const execTimeoutErr = new Error(
    `Command failed: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ` +
      `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${hugeBase64}\r\n`
  )
  const sanitized = sanitizeConsoleProbeError(execTimeoutErr)
  assert.ok(sanitized.length <= 240, `expected <= 240 chars, got ${sanitized.length}`)
  assert.ok(sanitized.includes('-EncodedCommand <omitted>'))
  assert.equal(sanitized.includes(hugeBase64.slice(0, 32)), false)
  assert.equal(/[\r\n]/.test(sanitized), false)

  // Quoted + lowercase flag with long trailing details still truncates cleanly to <= 240 chars
  const noisyErr = new Error(
    `Command failed: powershell.exe -encodedcommand "${hugeBase64}" ` +
      `stderr: ${'timeout-during-modern-standby-resume '.repeat(20)}`
  )
  const sanitizedNoisy = sanitizeConsoleProbeError(noisyErr)
  assert.equal(sanitizedNoisy.length, 240)
  assert.ok(sanitizedNoisy.includes('-EncodedCommand <omitted>'))
  assert.ok(sanitizedNoisy.endsWith('...'))
  assert.equal(sanitizedNoisy.includes(hugeBase64.slice(0, 24)), false)

  // Non-Error / empty / null inputs never throw
  assert.equal(sanitizeConsoleProbeError(null), 'probe-error')
  assert.equal(sanitizeConsoleProbeError('   \n  '), 'probe-error')
  assert.equal(sanitizeConsoleProbeError({ message: 'attach-failed' }), 'attach-failed')
})

test('WCMP-U-07: sanitizeConsoleProcessCommandLine redacts secrets and -EncodedCommand, preserves normal commands, and caps at <= 200 chars', () => {
  assert.equal(CONSOLE_PROCESS_CMD_MAX_LEN, 200)

  // Null / undefined / blank inputs return empty string
  assert.equal(sanitizeConsoleProcessCommandLine(null), '')
  assert.equal(sanitizeConsoleProcessCommandLine(undefined), '')
  assert.equal(sanitizeConsoleProcessCommandLine('   \r\n\t  '), '')

  // Normal commands are preserved cleanly with collapsed whitespace
  assert.equal(
    sanitizeConsoleProcessCommandLine('powershell.exe   -NoLogo\n  -Command "Get-Date"'),
    'powershell.exe -NoLogo -Command "Get-Date"'
  )
  assert.equal(
    sanitizeConsoleProcessCommandLine('python.exe script.py --mode interactive'),
    'python.exe script.py --mode interactive'
  )
  assert.equal(
    sanitizeConsoleProcessCommandLine('wsl.exe -- ls -la /tmp'),
    'wsl.exe -- ls -la /tmp'
  )

  // Redacts Authorization headers, Bearer tokens, key=value secrets, and flag secrets
  const withAuth = sanitizeConsoleProcessCommandLine(
    'curl.exe -H "Authorization: Bearer eyJsecretPayload123" https://example.com'
  )
  assert.equal(withAuth.includes('eyJsecretPayload123'), false)
  assert.ok(withAuth.includes('Authorization: <redacted>'))
  assert.ok(withAuth.includes('curl.exe'))

  const withKeyVals = sanitizeConsoleProcessCommandLine(
    'python.exe run.py --token=tok_demo_111 api_key=key_demo_222 password="my secret pass" secret=sec_demo_333 --verbose'
  )
  assert.equal(withKeyVals.includes('tok_demo_111'), false)
  assert.equal(withKeyVals.includes('key_demo_222'), false)
  assert.equal(withKeyVals.includes('my secret pass'), false)
  assert.equal(withKeyVals.includes('sec_demo_333'), false)
  assert.ok(withKeyVals.includes('--token=<redacted>'))
  assert.ok(withKeyVals.includes('api_key=<redacted>'))
  assert.ok(withKeyVals.includes('password=<redacted>'))
  assert.ok(withKeyVals.includes('secret=<redacted>'))
  assert.ok(withKeyVals.includes('--verbose'))

  const withSpaceFlags = sanitizeConsoleProcessCommandLine(
    'cli.exe --api-key key_demo_444 --token tok_demo_555 --password pw_demo_666 --secret sec_demo_777 run'
  )
  assert.equal(withSpaceFlags.includes('key_demo_444'), false)
  assert.equal(withSpaceFlags.includes('tok_demo_555'), false)
  assert.equal(withSpaceFlags.includes('pw_demo_666'), false)
  assert.equal(withSpaceFlags.includes('sec_demo_777'), false)
  assert.ok(withSpaceFlags.includes('--api-key <redacted>'))
  assert.ok(withSpaceFlags.includes('run'))

  const withBearerAndUrlAuth = sanitizeConsoleProcessCommandLine(
    'node.exe fetch.mjs Bearer my_standalone_jwt https://alice:hunter2pass@example.com/repo'
  )
  assert.equal(withBearerAndUrlAuth.includes('my_standalone_jwt'), false)
  assert.equal(withBearerAndUrlAuth.includes('hunter2pass'), false)
  assert.ok(withBearerAndUrlAuth.includes('Bearer <redacted>'))
  assert.ok(withBearerAndUrlAuth.includes('https://alice:<redacted>@example.com/repo'))

  // PowerShell -EncodedCommand base64 payload redacted
  const hugeB64 = buildEncodedPowerShellCommand('Write-Output "sensitive-payload"')
  const withEncoded = sanitizeConsoleProcessCommandLine(
    `powershell.exe -NoProfile -EncodedCommand ${hugeB64}`
  )
  assert.equal(withEncoded.includes(hugeB64.slice(0, 16)), false)
  assert.ok(withEncoded.includes('-EncodedCommand <omitted>'))

  // Defense-in-depth standalone provider token prefix redaction
  const syntheticPat = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0'
  const withPat = sanitizeConsoleProcessCommandLine(`tool.exe --arg ${syntheticPat}`)
  assert.equal(withPat.includes(syntheticPat), false)
  assert.ok(withPat.includes('<redacted>'))

  // Length capped at <= 200 chars
  const longCmd = `python.exe worker.py ${'--flag=value '.repeat(30)}`
  const capped = sanitizeConsoleProcessCommandLine(longCmd)
  assert.equal(capped.length, 200)
  assert.ok(capped.endsWith('...'))
})

test('WCMP-U-08: parseConsoleProbeOutput sanitizes attached cmd lines and omits empty cmd', () => {
  const raw = JSON.stringify([
    {
      pid: 2000,
      ok: true,
      attachError: 0,
      coninOk: true,
      coninMode: 0x0000,
      coninError: 0,
      conoutOk: true,
      conoutMode: 0x000f,
      conoutError: 0,
      attached: [
        { pid: 2000, name: 'powershell', cmd: 'powershell.exe -NoLogo -EncodedCommand QUFBQUFBQUFBQQ==' },
        { pid: 2001, name: 'python', cmd: 'python.exe helper.py --api_key=my_secret_999 --mode=tui' },
        { pid: 2002, name: 'idle', cmd: '   ' },
        { pid: 2003, name: 'conhost' }
      ]
    }
  ])
  const parsed = parseConsoleProbeOutput(raw)
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0].attached, [
    { pid: 2000, name: 'powershell', cmd: 'powershell.exe -NoLogo -EncodedCommand <omitted>' },
    { pid: 2001, name: 'python', cmd: 'python.exe helper.py --api_key=<redacted> --mode=tui' },
    { pid: 2002, name: 'idle' },
    { pid: 2003, name: 'conhost' }
  ])
})

test('WCMP-U-09: probe script runs conditional Win32_Process CIM query after FreeConsole and coordinator protects explicit triggers from periodic-15s', async () => {
  const script = buildConsoleModeProbeScript([1234], 'C:\\Temp\\probe.json')
  assert.equal(script.includes('SetConsoleMode'), false)
  const freeConsoleIdx = script.indexOf('FreeConsole();')
  const cimIdx = script.indexOf('Get-CimInstance -ClassName Win32_Process')
  assert.ok(freeConsoleIdx > 0 && cimIdx > freeConsoleIdx, 'CIM query must execute after FreeConsole()')
  assert.ok(script.includes('$vtInputCleared'), 'CIM query must be gated on vtInput0200 === false')

  // Coordinator: periodic-15s must not overwrite an already-queued explicit trigger
  const seenTriggers: string[] = []
  const resolvers: Array<() => void> = []
  const coord = new WindowsConsoleModeProbeCoordinator({
    platform: 'win32',
    listTargets: () => [{ terminalId: 't1', ptyPid: 100 }],
    onProbeResult: () => {},
    runBatch: (targets, trigger) => {
      seenTriggers.push(trigger)
      return new Promise((resolve) => {
        resolvers.push(() => resolve(targets.map((t) => ({
          terminalId: t.terminalId,
          ptyPid: t.ptyPid,
          conin: 0x0288,
          conout: 0x000f,
          vtInput0200: true,
          mouseInput0010: false,
          attached: [{ pid: t.ptyPid, name: 'powershell' }],
          trigger,
          ts: 1000
        }))))
      })
    }
  })

  coord.triggerProbe('periodic-15s')
  coord.triggerProbe('wheel-unanswered')
  coord.triggerProbe('periodic-15s')
  assert.deepEqual(seenTriggers, ['periodic-15s'])

  resolvers.shift()!()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(seenTriggers, ['periodic-15s', 'wheel-unanswered'])

  resolvers.shift()!()
  await new Promise((r) => setImmediate(r))
  coord.dispose()
})

test('WCMP-U-10: buildConsoleInputRestoreScript embeds atomic CAS & blocking-child guards and passes PowerShell AST parse', () => {
  assert.equal(DEFAULT_WINDOWS_TUI_CONIN_MODE, 0x0288)
  const script = buildConsoleInputRestoreScript(
    17276,
    0x0288,
    "C:\\Temp\\o'heal.json",
    ['ssh.exe', 'pinentry*.exe', 'git-credential-*.exe']
  )

  assert.ok(script.includes('$TargetPid = 17276'))
  assert.ok(script.includes('$TargetConin = 648'))
  assert.ok(script.includes("$OutFile = 'C:\\Temp\\o''heal.json'"))
  assert.ok(script.includes("'ssh'"))
  assert.ok(script.includes("'pinentry'"))
  assert.ok(script.includes("'git-credential-'"))
  assert.ok(script.includes('if (prevMode != 0)'), 'restore helper must atomically verify prevMode === 0 before SetConsoleMode')
  assert.ok(script.includes('if (hasBlockingChild)'), 'restore helper must atomically abort if a blocking child attached')
  assert.ok(script.includes('SetConsoleMode(hIn, targetMode)'))
  assert.ok(script.includes('if ((nextMode & ENABLE_VIRTUAL_TERMINAL_INPUT) == 0)'))

  // Probe script MUST remain strictly read-only even after adding the restore helper
  const probeScript = buildConsoleModeProbeScript([17276], 'C:\\Temp\\probe.json')
  assert.equal(probeScript.includes('SetConsoleMode'), false)

  // Single-encoded command must remain comfortably below Windows' 32767-char CreateProcess limit
  const encodedRestore = buildEncodedPowerShellCommand(script)
  assert.ok(
    encodedRestore.length < 28_000,
    `encoded restore script too long for Windows CreateProcess (${encodedRestore.length} chars)`
  )

  // On Windows, verify generated PowerShell script parses with 0 AST syntax errors
  if (process.platform === 'win32') {
    const checker = [
      '$ErrorActionPreference = "Stop"',
      '$src = [Console]::In.ReadToEnd()',
      '$tokens = $null; $errors = $null',
      '[void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errors)',
      'if ($errors.Count -gt 0) { Write-Error ($errors | Out-String); exit 1 }',
      'Write-Output "AST_OK"'
    ].join('\n')
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildEncodedPowerShellCommand(checker)],
      { encoding: 'utf8', input: script, windowsHide: true, timeout: 10_000 }
    )
    assert.ok(out.includes('AST_OK'), `unexpected AST check output: ${out}`)
  }
})

test('WCMP-U-11: parseConsoleInputRestoreOutput validates results, sanitizes errors, and restoreWindowsConsoleInputMode guards bad inputs', async () => {
  // Healed case
  const healed = parseConsoleInputRestoreOutput(
    '\uFEFF' + JSON.stringify({
      ok: true,
      healed: true,
      prevOk: true,
      prevConin: 0,
      nextOk: true,
      nextConin: 0x0288,
      targetConin: 0x0288,
      reason: 'healed',
      attached: [{ pid: 17276, name: 'powershell' }, { pid: 57332, name: 'agy' }]
    }),
    0x0288
  )
  assert.equal(healed.ok, true)
  assert.equal(healed.healed, true)
  assert.equal(healed.prevConin, 0)
  assert.equal(healed.nextConin, 0x0288)
  assert.equal(healed.targetConin, 0x0288)
  assert.equal(healed.reason, 'healed')
  assert.equal(healed.attached.length, 2)

  // CAS refusal when interactive ssh owns 0x03E8
  const refused = parseConsoleInputRestoreOutput(
    JSON.stringify({
      ok: true,
      healed: false,
      prevOk: true,
      prevConin: 0x03e8,
      nextOk: true,
      nextConin: 0x03e8,
      targetConin: 0x0288,
      reason: 'conin-not-zero',
      attached: [{ pid: 29516, name: 'ssh' }]
    }),
    0x0288
  )
  assert.equal(refused.ok, true)
  assert.equal(refused.healed, false)
  assert.equal(refused.prevConin, 0x03e8)
  assert.equal(refused.nextConin, 0x03e8)
  assert.equal(refused.reason, 'conin-not-zero')

  // Defense-in-depth: claimed healed=true without 0x0200 bit in nextConin must be downgraded
  const unverified = parseConsoleInputRestoreOutput(
    JSON.stringify({
      ok: true,
      healed: true,
      prevOk: true,
      prevConin: 0,
      nextOk: true,
      nextConin: 0x0088,
      targetConin: 0x0288,
      reason: 'healed',
      attached: []
    }),
    0x0288
  )
  assert.equal(unverified.healed, false)
  assert.equal(unverified.reason, 'verify-failed')

  // Error sanitization strips -EncodedCommand base64 payloads
  const withErr = parseConsoleInputRestoreOutput(
    JSON.stringify({
      ok: false,
      healed: false,
      prevOk: false,
      nextOk: false,
      targetConin: 0x0288,
      reason: 'exec-error',
      attached: [],
      error: 'Command failed: powershell.exe -EncodedCommand AAAAAAAAAAAAAAAAAAAAAAAA'
    }),
    0x0288
  )
  assert.equal(withErr.healed, false)
  assert.ok(withErr.error?.includes('-EncodedCommand <omitted>'))
  assert.equal(withErr.error?.includes('AAAAAAAAAAAAAAAAAAAAAAAA'), false)

  // Empty / malformed output never throws
  assert.equal(parseConsoleInputRestoreOutput('', 0x0288).reason, 'no-output')
  assert.equal(parseConsoleInputRestoreOutput('{bad-json', 0x0288).reason, 'no-output')

  // Input validation rejects invalid PIDs and targetConin without 0x0200 (never spawns PowerShell)
  if (process.platform === 'win32') {
    const badPid = await restoreWindowsConsoleInputMode(0, 0x0288)
    assert.equal(badPid.healed, false)
    assert.equal(badPid.reason, 'invalid-pid')

    const badTarget = await restoreWindowsConsoleInputMode(process.pid, 0x01e4)
    assert.equal(badTarget.healed, false)
    assert.equal(badTarget.reason, 'invalid-target-mode')
  }
})
