/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/powershell-inline-integration.test.mts
 *
 * Locks the structural invariants of the inline PowerShell integration
 * payload (RC-1 fix). The dot-sourced pwsh.ps1 was blocked by script
 * execution policy on locked-down machines (2026-07-17 bundles); the fix
 * passes the whole prompt wrapper as a `-Command` string, which no
 * file-execution gate applies to. These tests pin the payload properties
 * that make the CreateProcess → powershell.exe CLI round-trip unambiguous
 * and keep parity with resources/shell-integration/pwsh.ps1.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  buildPowerShellInlineIntegrationCommand,
  PS_INLINE_OSC_633_CWD_PREFIX,
  PS_INLINE_OSC_7_PREFIX,
  PS_INLINE_OSC_633_COMMAND_PREFIX
} from '../../electron/main/powershell-inline-integration.ts'

const payload = buildPowerShellInlineIntegrationCommand()

test('payload contains NO double quotes (argv quoting invariant)', () => {
  assert.equal(payload.includes('"'), false)
})

test('payload is a single line (no embedded newlines)', () => {
  assert.equal(/\r|\n/.test(payload), false)
})

test('payload emits all three OSC dialect prefixes (parity with pwsh.ps1)', () => {
  assert.ok(payload.includes(PS_INLINE_OSC_633_CWD_PREFIX), 'OSC 633;P;Cwd= missing')
  assert.ok(payload.includes(PS_INLINE_OSC_7_PREFIX), 'OSC 7 file:// missing')
  assert.ok(payload.includes(PS_INLINE_OSC_633_COMMAND_PREFIX), 'OSC 633;E; (git command re-emit) missing')
})

test('payload captures and chains the user original prompt', () => {
  assert.ok(payload.includes('$Global:__OnwardOriginalPrompt = $function:Prompt'))
  assert.ok(payload.includes('& $Global:__OnwardOriginalPrompt'))
})

test('payload defines a global Prompt function exactly once', () => {
  const occurrences = payload.split('function global:Prompt').length - 1
  assert.equal(occurrences, 1)
})

test('cwd resolution prefers the CLM-safe Convert-Path cmdlet', () => {
  assert.ok(payload.includes('Convert-Path -LiteralPath .'))
  // The $PWD.Path property fallback must be inside its own try/catch —
  // property reads can be denied under Constrained Language Mode.
  assert.ok(payload.includes('catch { try { $p = $PWD.Path } catch { $p = $null } }'))
})

test('git-command re-emit branch is fully try/catch-wrapped (CLM degradation)', () => {
  // Get-History property reads may be CLM-denied; a throw there must never
  // break the user prompt.
  assert.ok(/try \{ \$hi = Get-History[\s\S]*\} catch \{ \}/.test(payload))
})

test('payload keeps the 2048-char command-line cap (privacy budget parity)', () => {
  assert.ok(payload.includes('$s.Length -gt 2048'))
})

test('payload stays comfortably under the Windows command-line limit', () => {
  // CreateProcess caps the full command line at 32767 chars; leave a wide
  // margin for the shell path + fixed flags the caller prepends.
  assert.ok(payload.length < 4000, `payload unexpectedly long: ${payload.length}`)
})

test('payload strips PowerShell FileSystem provider prefix and emits RFC 8089 UNC + POSIX OSC 7', () => {
  assert.ok(payload.includes('$PWD.ProviderPath'), 'must prefer $PWD.ProviderPath before $PWD.Path')
  assert.ok(payload.includes('FileSystem::'), 'must strip FileSystem:: provider prefix')
  assert.ok(payload.includes("^//[^/]+/[^/]+"), 'must detect UNC paths before prepending hostname')
  assert.ok(payload.includes("$u.StartsWith('/')"), 'must avoid double slash for POSIX paths starting with /')
  assert.equal(
    payload.includes("']7;file://' + $h + '/' + $u"),
    false,
    'must not unconditionally prepend $h/ to UNC or POSIX paths'
  )

  // Verify resources/shell-integration/pwsh.ps1 preserves matching POSIX single-slash logic.
  const pwshScript = readFileSync(join(process.cwd(), 'resources', 'shell-integration', 'pwsh.ps1'), 'utf8')
  assert.ok(pwshScript.includes("$cwdForUri.StartsWith('/')"), 'pwsh.ps1 must guard POSIX leading slash')
})

test('payload passes Windows PowerShell AST parser and emits RFC 8089 UNC + POSIX OSC 7 at runtime (win32)', { skip: process.platform !== 'win32' }, () => {
  const b64 = Buffer.from(payload, 'utf8').toString('base64')
  const check = [
    `$code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`,
    '$tokens = $null; $errors = $null',
    '$null = [System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)',
    'if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 2 }',
    '$script:Captured = @()',
    'function global:Convert-Path { param([string]$LiteralPath, [string]$ErrorAction) return $script:MockCwd }',
    'function global:Write-Host { param([switch]$NoNewline, $Object) $script:Captured += [string]$Object }',
    'function global:Prompt { return "PS> " }',
    'Invoke-Expression $code',
    '$env:COMPUTERNAME = "WORKPC"',
    'foreach ($tc in @(',
    '  "Microsoft.PowerShell.Core\\FileSystem::\\\\fileserver\\share\\my repo",',
    '  "\\\\wsl.localhost\\Ubuntu\\home\\dev",',
    '  "\\\\?\\UNC\\fileserver\\share\\proj",',
    '  "Z:\\code\\my repo",',
    '  "/Users/alice/my repo"',
    ')) {',
    '  $script:Captured = @()',
    '  $script:MockCwd = $tc',
    '  $null = Prompt',
    '  Write-Output ("OUT|" + ($script:Captured -join "||"))',
    '}'
  ].join('\n')
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
    encoding: 'utf8'
  })
  const lines = out.trim().split(/\r?\n/)
  assert.equal(lines.length, 5, `unexpected output:\n${out}`)
  assert.equal(
    lines[0],
    'OUT|\x1b]633;P;Cwd=\\\\fileserver\\share\\my repo\x07||\x1b]7;file://fileserver/share/my%20repo\x1b\\'
  )
  assert.equal(
    lines[1],
    'OUT|\x1b]633;P;Cwd=\\\\wsl.localhost\\Ubuntu\\home\\dev\x07||\x1b]7;file://wsl.localhost/Ubuntu/home/dev\x1b\\'
  )
  assert.equal(
    lines[2],
    'OUT|\x1b]633;P;Cwd=\\\\fileserver\\share\\proj\x07||\x1b]7;file://fileserver/share/proj\x1b\\'
  )
  assert.equal(
    lines[3],
    'OUT|\x1b]633;P;Cwd=Z:\\code\\my repo\x07||\x1b]7;file://WORKPC/Z:/code/my%20repo\x1b\\'
  )
  assert.equal(
    lines[4],
    'OUT|\x1b]633;P;Cwd=/Users/alice/my repo\x07||\x1b]7;file://WORKPC/Users/alice/my%20repo\x1b\\'
  )
})
