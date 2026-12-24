/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeTerminalCwdCandidate,
  parseOsc1337Cwd,
  parseOsc633Cwd,
  parseOsc633Command,
  parseOsc7Cwd,
  parseOsc9Cwd,
  parseTerminalCwdOsc
} from '../../src/utils/terminal-cwd-osc.ts'

test('terminal cwd candidates accept absolute, home, and Windows roots only', () => {
  assert.equal(normalizeTerminalCwdCandidate('/Users/example/repo'), '/Users/example/repo')
  assert.equal(normalizeTerminalCwdCandidate('~/Projects/repo'), '~/Projects/repo')
  assert.equal(normalizeTerminalCwdCandidate('C:\\Users\\example\\repo'), 'C:\\Users\\example\\repo')
  assert.equal(normalizeTerminalCwdCandidate('C:/Users/example/repo'), 'C:/Users/example/repo')
  assert.equal(normalizeTerminalCwdCandidate('relative/repo'), null)
  assert.equal(normalizeTerminalCwdCandidate('Claude is waiting for your input'), null)
  assert.equal(normalizeTerminalCwdCandidate('/Users/example/repo\nbad'), null)
})

test('OSC 9 cwd parser rejects non-cwd terminal notifications', () => {
  assert.equal(parseOsc9Cwd('/Claude is waiting for your input'), null)
  assert.equal(parseOsc9Cwd('Claude is waiting for your input'), null)
  assert.equal(parseOsc9Cwd('9;/Users/example/repo'), '/Users/example/repo')
  assert.equal(parseOsc9Cwd('9;C:\\Users\\example\\repo'), 'C:\\Users\\example\\repo')
})

test('OSC 633;E command parser extracts the command line, preserving inner semicolons', () => {
  // The watcher-independent git-freshness path: shell integration re-emits the
  // last command via `E;<line>`. Everything after the first `E;` is the line,
  // verbatim — inner `;` (e.g. commit message) must survive.
  assert.equal(parseOsc633Command('E;git commit -m "a; b"'), 'git commit -m "a; b"')
  assert.equal(parseOsc633Command('E;git status'), 'git status')
  // A `P;Cwd=` payload (or any non-E payload) is not a command.
  assert.equal(parseOsc633Command('P;Cwd=/repo'), null)
  // Empty command → null (nothing to reconcile).
  assert.equal(parseOsc633Command('E;'), null)
  // Over-long payloads are rejected defensively.
  assert.equal(parseOsc633Command('E;' + 'x'.repeat(4000)), null)
})

test('terminal cwd OSC parsers keep supported cwd dialects intact', () => {
  assert.equal(parseOsc633Cwd('P;Cwd=~/Projects/repo'), '~/Projects/repo')
  assert.equal(parseOsc633Cwd('P;Prompt=ready'), null)
  // A command payload must NOT be mistaken for a cwd.
  assert.equal(parseOsc633Cwd('E;git commit'), null)
  assert.equal(parseOsc7Cwd('file://host/Users/example/My%20Project'), '/Users/example/My Project')
  assert.equal(parseOsc7Cwd('file://host/C:/Users/example/repo'), 'C:/Users/example/repo')
  assert.equal(parseOsc1337Cwd('CurrentDir=/Users/example/repo'), '/Users/example/repo')
  assert.equal(parseTerminalCwdOsc('osc9', '9;/Users/example/repo'), '/Users/example/repo')
})

test('terminal cwd candidates and OSC 7 parser preserve Windows UNC paths without breaking POSIX file URIs', () => {
  assert.equal(normalizeTerminalCwdCandidate('\\\\fileserver\\share\\repo'), '\\\\fileserver\\share\\repo')
  assert.equal(normalizeTerminalCwdCandidate('//fileserver/share/repo'), '//fileserver/share/repo')

  // RFC 8089 4-slash UNC form and escaped-backslash UNC form work on every platform.
  assert.equal(parseOsc7Cwd('file:////fileserver/share/my%20repo'), '//fileserver/share/my repo')
  assert.equal(parseOsc7Cwd('file:///\\\\fileserver\\share\\repo'), '\\\\fileserver\\share\\repo')

  // Windows PowerShell `[Uri]'\\fileserver\share\repo'` produces `file://fileserver/share/repo`.
  assert.equal(
    parseOsc7Cwd('file://fileserver/share/repo', { platform: 'win32' }),
    '//fileserver/share/repo'
  )
  // Local hostname / drive paths on win32 stay local.
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION/C:/Users/example/repo', { platform: 'win32', localHostname: 'WORKSTATION' }),
    'C:/Users/example/repo'
  )
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION/Users/example/repo', { platform: 'win32', localHostname: 'WORKSTATION' }),
    '/Users/example/repo'
  )
})

test('OSC 7 and PowerShell provider prefixes handle UNC, WSL, malformed 3-slash, and mapped drives', () => {
  // WSL UNC share on win32 preserves `//wsl.localhost/...`.
  assert.equal(
    parseOsc7Cwd('file://wsl.localhost/Ubuntu/home/dev', { platform: 'win32', localHostname: 'WORKSTATION' }),
    '//wsl.localhost/Ubuntu/home/dev'
  )
  assert.equal(
    parseTerminalCwdOsc('osc7', 'file://fileserver/share/my%20dir', { platform: 'win32' }),
    '//fileserver/share/my dir'
  )
  assert.equal(
    parseTerminalCwdOsc('osc7', 'file://wsl.localhost/Ubuntu/home/dev', { platform: 'win32' }),
    '//wsl.localhost/Ubuntu/home/dev'
  )

  // Mapped drive letters remain drive-rooted on win32 even without localHostname (renderer path).
  assert.equal(
    parseTerminalCwdOsc('osc7', 'file://WORKSTATION/Z:/code/my%20repo', { platform: 'win32' }),
    'Z:/code/my repo'
  )
  assert.equal(
    parseTerminalCwdOsc('osc7', 'file://WORKSTATION/Z%3A/code/repo', { platform: 'win32' }),
    'Z:/code/repo'
  )

  // PowerShell provider-qualified paths strip `Microsoft.PowerShell.Core\FileSystem::`.
  assert.equal(
    normalizeTerminalCwdCandidate('Microsoft.PowerShell.Core\\FileSystem::\\\\fileserver\\share\\dir'),
    '\\\\fileserver\\share\\dir'
  )
  assert.equal(
    normalizeTerminalCwdCandidate('Microsoft.PowerShell.Core/FileSystem:://fileserver/share/dir'),
    '//fileserver/share/dir'
  )
  assert.equal(
    parseOsc633Cwd('P;Cwd=Microsoft.PowerShell.Core\\FileSystem::\\\\fileserver\\share\\dir'),
    '\\\\fileserver\\share\\dir'
  )
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION/Microsoft.PowerShell.Core/FileSystem:://fileserver/share/my%20dir', { platform: 'win32' }),
    '//fileserver/share/my dir'
  )
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION/Microsoft.PowerShell.Core%5CFileSystem%3A%3A%5C%5Cfileserver%5Cshare%5Cdir', { platform: 'win32' }),
    '\\\\fileserver\\share\\dir'
  )
  // Non-filesystem PowerShell providers remain rejected.
  assert.equal(normalizeTerminalCwdCandidate('Registry::HKEY_LOCAL_MACHINE\\Software'), null)

  // Malformed 3-slash UNC URI from older shell scripts recovers cleanly to `//server/share/dir`.
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION///fileserver/share/my%20dir', { platform: 'win32', localHostname: 'WORKSTATION' }),
    '//fileserver/share/my dir'
  )
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION///fileserver/share/dir', { platform: 'win32' }),
    '//fileserver/share/dir'
  )
  // Literal percent-encoded `%` is decoded exactly once.
  assert.equal(
    parseOsc7Cwd('file://WORKSTATION///fileserver/share/100%25%20done', { platform: 'win32' }),
    '//fileserver/share/100% done'
  )
})
