/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-command-verified-cd.test.mts
 *
 * Locks the verified change-directory command builder (RC-3 fix). The
 * command must carry its own directory-proof emitter so the main-process
 * transaction can confirm the switch from the shell's OWN report — and the
 * proof must stay honest on failure (PowerShell emits the OLD cwd after a
 * failed Set-Location; POSIX `&&` emits nothing).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildChangeDirectoryCommand,
  buildVerifiedChangeDirectoryCommand,
  isWindowsUncPath,
  resolveWindowsCmdUncSpawn,
  toWindowsUncBackslashPath,
  WINDOWS_CMD_UNC_CWD_ENV
} from '../../src/utils/terminal-command.ts'

test('win32 powershell: Set-Location + inline OSC 633 proof emitter', () => {
  const cmd = buildVerifiedChangeDirectoryCommand('win32', 'D:\\work\\repo', 'powershell')
  assert.ok(cmd.startsWith("Set-Location -LiteralPath 'D:\\work\\repo'"), cmd)
  assert.ok(cmd.includes("']633;P;Cwd='"), 'proof emitter missing')
  assert.ok(cmd.includes('Convert-Path -LiteralPath .'), 'CLM-safe cwd read missing')
  assert.ok(cmd.endsWith('\r'))
  // Statement separator `;` (not &&): the emitter must run EVEN IF the cd
  // fails, so a failed switch reports the old cwd → an honest mismatch.
  assert.ok(cmd.includes('; Write-Host -NoNewline'))
})

test('win32 powershell: single quotes in the path are doubled', () => {
  const cmd = buildVerifiedChangeDirectoryCommand('win32', "D:\\it's here", 'powershell')
  assert.ok(cmd.includes("'D:\\it''s here'"), cmd)
})

test('win32 cmd: plain cd /d (proof rides the PROMPT OSC 9;9 env integration)', () => {
  const cmd = buildVerifiedChangeDirectoryCommand('win32', 'D:\\work\\repo', 'cmd')
  assert.equal(cmd, 'cd /d "D:\\work\\repo"\r')
})

test('posix: cd && printf OSC 633 proof — a failed cd emits nothing', () => {
  const cmd = buildVerifiedChangeDirectoryCommand('darwin', '/Users/dev/repo', 'posix')
  assert.ok(cmd.startsWith("cd '/Users/dev/repo' && printf"), cmd)
  assert.ok(cmd.includes('\\033]633;P;Cwd=%s\\007'), 'OSC 633 printf template missing')
  assert.ok(cmd.includes('"$PWD"'))
  assert.ok(cmd.endsWith('\r'))
})

test('posix: single quotes in the path use the standard close-escape-reopen form', () => {
  const cmd = buildVerifiedChangeDirectoryCommand('linux', "/tmp/it's", 'posix')
  assert.ok(cmd.includes("'/tmp/it'\\''s'"), cmd)
})

test('legacy builder is unchanged (other call sites keep their behaviour)', () => {
  assert.equal(buildChangeDirectoryCommand('win32', 'D:\\x', 'cmd'), 'cd /d "D:\\x"\r')
  assert.equal(buildChangeDirectoryCommand('win32', 'Z:\\code\\repo', 'cmd'), 'cd /d "Z:\\code\\repo"\r')
  assert.equal(buildChangeDirectoryCommand('win32', 'D:\\x', 'powershell'), "Set-Location -LiteralPath 'D:\\x'\r")
  assert.equal(buildChangeDirectoryCommand('linux', '/x', 'posix'), "cd '/x'\r")
})

test('win32 cmd uses pushd for UNC targets and keeps cd /d for drive letters', () => {
  assert.equal(isWindowsUncPath('\\\\fileserver\\share\\repo'), true)
  assert.equal(isWindowsUncPath('//fileserver/share/repo'), true)
  assert.equal(isWindowsUncPath('\\\\?\\UNC\\fileserver\\share\\repo'), true)
  assert.equal(isWindowsUncPath('//wsl.localhost/Ubuntu/home/dev'), true)
  assert.equal(isWindowsUncPath('Z:\\code\\repo'), false)
  assert.equal(isWindowsUncPath('C:\\work\\repo'), false)
  assert.equal(isWindowsUncPath('/Users/dev/repo'), false)

  assert.equal(
    toWindowsUncBackslashPath('//fileserver/share/my repo'),
    '\\\\fileserver\\share\\my repo'
  )
  assert.equal(
    toWindowsUncBackslashPath('\\\\?\\UNC\\fileserver\\share\\repo'),
    '\\\\fileserver\\share\\repo'
  )

  for (const fn of [buildChangeDirectoryCommand, buildVerifiedChangeDirectoryCommand]) {
    assert.equal(
      fn('win32', '\\\\fileserver\\share\\repo', 'cmd'),
      'pushd "\\\\fileserver\\share\\repo"\r'
    )
    assert.equal(
      fn('win32', '//fileserver/share/my repo', 'cmd'),
      'pushd "\\\\fileserver\\share\\my repo"\r'
    )
    assert.equal(
      fn('win32', '\\\\?\\UNC\\fileserver\\share\\repo', 'cmd'),
      'pushd "\\\\fileserver\\share\\repo"\r'
    )
    assert.equal(
      fn('win32', '//wsl.localhost/Ubuntu/home/dev', 'cmd'),
      'pushd "\\\\wsl.localhost\\Ubuntu\\home\\dev"\r'
    )
    // Mapped & local drive letters stay on `cd /d`.
    assert.equal(fn('win32', 'Z:\\code\\repo', 'cmd'), 'cd /d "Z:\\code\\repo"\r')
    assert.equal(fn('win32', 'C:\\work\\repo', 'cmd'), 'cd /d "C:\\work\\repo"\r')
  }
})

test('resolveWindowsCmdUncSpawn bootstraps interactive cmd.exe via /K pushd without touching other shells', () => {
  const interactive = resolveWindowsCmdUncSpawn({
    platform: 'win32',
    shellKind: 'cmd',
    execArgs: [],
    cwd: '//fileserver/share/my & repo',
    fallbackCandidates: ['C:\\Users\\dev', 'C:\\Windows']
  })
  assert.equal(interactive.applied, true)
  assert.equal(interactive.spawnCwd, 'C:\\Users\\dev')
  assert.equal(
    interactive.spawnArgs,
    `/K pushd "%${WINDOWS_CMD_UNC_CWD_ENV}%" & set "${WINDOWS_CMD_UNC_CWD_ENV}="`
  )
  assert.deepEqual(interactive.extraEnv, {
    [WINDOWS_CMD_UNC_CWD_ENV]: '\\\\fileserver\\share\\my & repo'
  })

  // Preserves leading flags such as `/D` (autotest clean shell).
  const withFlag = resolveWindowsCmdUncSpawn({
    platform: 'win32',
    shellKind: 'cmd',
    execArgs: ['/D'],
    cwd: '\\\\?\\UNC\\fileserver\\share\\repo',
    fallbackCandidates: ['\\\\redirected\\home', 'C:\\Windows']
  })
  assert.equal(withFlag.applied, true)
  assert.equal(withFlag.spawnCwd, 'C:\\Windows')
  assert.equal(
    withFlag.spawnArgs,
    `/D /K pushd "%${WINDOWS_CMD_UNC_CWD_ENV}%" & set "${WINDOWS_CMD_UNC_CWD_ENV}="`
  )
  assert.deepEqual(withFlag.extraEnv, {
    [WINDOWS_CMD_UNC_CWD_ENV]: '\\\\fileserver\\share\\repo'
  })

  // Explicit `/C` or `/K` keeps caller args intact while still switching spawnCwd off UNC.
  const withExplicitC = resolveWindowsCmdUncSpawn({
    platform: 'win32',
    shellKind: 'cmd',
    execArgs: ['/C', 'echo hi'],
    cwd: '\\\\fileserver\\share\\repo',
    fallbackCandidates: ['C:\\Users\\dev']
  })
  assert.equal(withExplicitC.applied, true)
  assert.equal(withExplicitC.spawnCwd, 'C:\\Users\\dev')
  assert.deepEqual(withExplicitC.spawnArgs, ['/C', 'echo hi'])
  assert.deepEqual(withExplicitC.extraEnv, {})

  // PowerShell, POSIX, and local/mapped drive cmd spawns are NEVER altered.
  for (const unchanged of [
    { platform: 'win32', shellKind: 'powershell' as const, execArgs: ['-NoLogo'], cwd: '\\\\fileserver\\share\\repo' },
    { platform: 'win32', shellKind: 'cmd' as const, execArgs: [], cwd: 'Z:\\code\\repo' },
    { platform: 'darwin', shellKind: 'posix' as const, execArgs: ['-l'], cwd: '//fileserver/share/repo' }
  ]) {
    const res = resolveWindowsCmdUncSpawn({ ...unchanged, fallbackCandidates: ['C:\\Users\\dev'] })
    assert.equal(res.applied, false)
    assert.equal(res.spawnCwd, unchanged.cwd)
    assert.deepEqual(res.spawnArgs, unchanged.execArgs)
    assert.deepEqual(res.extraEnv, {})
  }
})
