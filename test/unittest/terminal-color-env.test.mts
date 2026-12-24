/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for the pure terminal environment sanitizer. Pair with
 * `run-terminal-autofollow` TA-14/TA-15, which proves the packaged Task PTY
 * receives the sanitized environment and still transports ANSI color output.
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-color-env.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  applyTerminalUserEnvVars,
  buildColorCapableTerminalEnv,
  readTerminalEnvValue,
  sanitizeTerminalEnvWithReport,
  shouldUseWindowsConptyDll
} from '../../electron/main/terminal-env.ts'

test('TCE-U-01 inherited no-color flags are removed and color capability is advertised', () => {
  const env = buildColorCapableTerminalEnv({
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CLICOLOR: '0',
    COLORTERM: ''
  })

  assert.equal(env.NO_COLOR, undefined)
  assert.equal(env.FORCE_COLOR, undefined)
  assert.equal(env.CLICOLOR, '1')
  assert.equal(env.COLORTERM, 'truecolor')
})

test('TCE-U-02 non-disabling color flags are preserved', () => {
  const env = buildColorCapableTerminalEnv({
    FORCE_COLOR: '1',
    CLICOLOR: '1',
    COLORTERM: '24bit'
  })

  assert.equal(env.FORCE_COLOR, '1')
  assert.equal(env.CLICOLOR, '1')
  assert.equal(env.COLORTERM, '24bit')
})

test('TCE-U-03 environment key matching is case-insensitive', () => {
  const env = buildColorCapableTerminalEnv({
    no_color: '1',
    clicolor: '0',
    colorterm: ''
  })

  assert.equal(env.no_color, undefined)
  assert.equal(env.clicolor, undefined)
  assert.equal(env.colorterm, undefined)
  assert.equal(env.CLICOLOR, '1')
  assert.equal(env.COLORTERM, 'truecolor')
})

test('TCE-U-04 user-specified environment variables are applied after sanitizing', () => {
  const sanitized = buildColorCapableTerminalEnv({
    NO_COLOR: '1',
    CLICOLOR: '0'
  })
  const env = applyTerminalUserEnvVars(sanitized, [
    { key: '"NO_COLOR"', value: '"1"' },
    { key: 'CLICOLOR', value: '0' }
  ])

  assert.equal(env.NO_COLOR, '1')
  assert.equal(env.CLICOLOR, '0')
})

test('TCE-U-05 host terminal, multiplexer, IDE, and CLI agent variables are stripped and TERM_PROGRAM=Onward is set', () => {
  const report = sanitizeTerminalEnvWithReport(
    {
      PATH: '/usr/bin:/bin',
      TERM_PROGRAM: 'Apple_Terminal',
      TERM_PROGRAM_VERSION: '453',
      TERMINAL_EMULATOR: 'JetBrains-JediTerm',
      LC_TERMINAL: 'iTerm2',
      LC_TERMINAL_VERSION: '3.5.0',
      ITERM_SESSION_ID: 'w0t0p0:123',
      KITTY_WINDOW_ID: '9',
      WEZTERM_PANE: '2',
      GHOSTTY_RESOURCES_DIR: '/Applications/Ghostty.app/Contents/Resources',
      ALACRITTY_WINDOW_ID: '42',
      WT_SESSION: 'guid-1',
      WT_PROFILE_ID: 'guid-2',
      TMUX: '/tmp/tmux-501/default,123,0',
      TMUX_PANE: '%1',
      STY: '1234.pts-0.host',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_NO_ATTACH_CONSOLE: '1',
      VSCODE_PID: '9999',
      VSCODE_IPC_HOOK: '/tmp/vscode.sock',
      CURSOR_TRACE_ID: 'trace-1',
      ANTIGRAVITY_CLI_ALIAS: 'agy',
      WINDSURF_IPC: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli'
    },
    { termProgramVersion: '2.0.1' }
  )

  const { env } = report
  assert.equal(env.PATH, '/usr/bin:/bin')
  assert.equal(env.TERM_PROGRAM, 'Onward')
  assert.equal(env.TERM_PROGRAM_VERSION, '2.0.1')
  assert.equal(report.termProgram, 'Onward')
  assert.equal(report.termProgramVersionSet, true)
  assert.ok(report.strippedCount >= 24)

  for (const polluted of [
    'TERMINAL_EMULATOR',
    'LC_TERMINAL',
    'LC_TERMINAL_VERSION',
    'ITERM_SESSION_ID',
    'KITTY_WINDOW_ID',
    'WEZTERM_PANE',
    'GHOSTTY_RESOURCES_DIR',
    'ALACRITTY_WINDOW_ID',
    'WT_SESSION',
    'WT_PROFILE_ID',
    'TMUX',
    'TMUX_PANE',
    'STY',
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_NO_ATTACH_CONSOLE',
    'VSCODE_PID',
    'VSCODE_IPC_HOOK',
    'CURSOR_TRACE_ID',
    'ANTIGRAVITY_CLI_ALIAS',
    'WINDSURF_IPC',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT'
  ]) {
    assert.equal(env[polluted], undefined, `${polluted} must be stripped`)
  }

  const withoutVersion = buildColorCapableTerminalEnv({
    TERM_PROGRAM: 'iTerm.app',
    TERM_PROGRAM_VERSION: '3.5'
  })
  assert.equal(withoutVersion.TERM_PROGRAM, 'Onward')
  assert.equal(withoutVersion.TERM_PROGRAM_VERSION, undefined)
})

test('TCE-U-06 abnormal inherited TERM values normalize to xterm-256color while missing TERM stays unset', () => {
  for (const abnormal of ['xterm-kitty', 'xterm-ghostty', 'tmux-256color', 'screen-256color', 'dumb', '', 'alacritty']) {
    const report = sanitizeTerminalEnvWithReport({ TERM: abnormal })
    assert.equal(report.env.TERM, 'xterm-256color', `TERM=${abnormal} must normalize to xterm-256color`)
    assert.equal(report.termNormalized, true)
  }

  const clean = sanitizeTerminalEnvWithReport({ term: 'xterm-256color' })
  assert.equal(clean.env.TERM, 'xterm-256color')
  assert.equal(clean.env.term, undefined)
  assert.equal(clean.termNormalized, false)

  const winUnset = sanitizeTerminalEnvWithReport({ USERPROFILE: 'C:\\Users\\dev' })
  assert.equal(winUnset.env.TERM, undefined)
  assert.equal(winUnset.termNormalized, false)
})

test('TCE-U-07 user overrides take precedence after sanitization and Windows ConPTY DLL gate is platform-scoped', () => {
  const base = buildColorCapableTerminalEnv(
    { TERM: 'xterm-kitty', TERM_PROGRAM: 'Apple_Terminal' },
    { termProgramVersion: '2.0.1' }
  )
  const overridden = applyTerminalUserEnvVars(base, [
    { key: 'TERM_PROGRAM', value: 'CustomAgentHost' },
    { key: 'TERM', value: 'xterm-direct' }
  ])
  assert.equal(overridden.TERM_PROGRAM, 'CustomAgentHost')
  assert.equal(overridden.TERM, 'xterm-direct')
  assert.equal(readTerminalEnvValue(overridden, 'TERM'), 'xterm-direct')
  assert.equal(readTerminalEnvValue({ term: 'xterm-ghostty' }, 'TERM'), 'xterm-ghostty')
  assert.equal(readTerminalEnvValue({}, 'TERM'), undefined)

  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), true)
  assert.equal(shouldUseWindowsConptyDll('win32', { ONWARD_WINDOWS_USE_CONPTY_DLL: '0' }), false)
  assert.equal(shouldUseWindowsConptyDll('win32', {}), true)
  assert.equal(shouldUseWindowsConptyDll('darwin', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), false)
  assert.equal(shouldUseWindowsConptyDll('darwin', {}), false)
  assert.equal(shouldUseWindowsConptyDll('linux', { ONWARD_WINDOWS_USE_CONPTY_DLL: '1' }), false)
  assert.equal(shouldUseWindowsConptyDll('linux', {}), false)
})
