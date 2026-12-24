/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalShellKind = 'posix' | 'powershell' | 'cmd' | 'unknown'

const WINDOWS_UNC_PATH_RE =
  /^(?:\\\\[^\\]+\\[^\\]+|\/\/[^/]+\/[^/]+|(?:\\\\\?\\|\/\/\?\/)UNC[\\/][^\\/]+[\\/][^\\/]+)/i

export const WINDOWS_CMD_UNC_CWD_ENV = 'ONWARD_CMD_UNC_CWD'

export function isWindowsUncPath(directory: string): boolean {
  return WINDOWS_UNC_PATH_RE.test(directory)
}

export function toWindowsUncBackslashPath(directory: string): string {
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i.test(directory)) {
    const rest = directory.replace(/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i, '')
    return `\\\\${rest.replace(/\//g, '\\')}`
  }
  return directory.replace(/\//g, '\\')
}

export interface WindowsCmdUncSpawnInput {
  platform: string
  shellKind: TerminalShellKind
  execArgs: string[]
  cwd: string
  fallbackCandidates: Array<string | null | undefined>
}

export interface WindowsCmdUncSpawnResult {
  spawnArgs: string[] | string
  spawnCwd: string
  extraEnv: Record<string, string>
  applied: boolean
}

/**
 * Windows `cmd.exe` rejects UNC paths as its initial working directory and
 * silently falls back to `C:\Windows`. When spawning interactive `cmd.exe` on
 * a UNC `cwd`, start in a non-UNC local fallback directory and bootstrap via
 * `/K pushd "%ONWARD_CMD_UNC_CWD%" & set "ONWARD_CMD_UNC_CWD="`, passing the
 * path via an env var and a pre-escaped Windows command-line string so
 * `node-pty`'s argv quoter does not mangle quotes and special cmd characters
 * (`&`, `%`, spaces, parens) cannot execute or expand.
 *
 * Non-`cmd` shells (`powershell.exe`, `pwsh.exe`, Git Bash, macOS/Linux) and
 * local/mapped drives (`C:\...`, `Z:\...`) are returned completely unchanged.
 */
export function resolveWindowsCmdUncSpawn(input: WindowsCmdUncSpawnInput): WindowsCmdUncSpawnResult {
  if (input.platform !== 'win32' || input.shellKind !== 'cmd' || !isWindowsUncPath(input.cwd)) {
    return {
      spawnArgs: input.execArgs,
      spawnCwd: input.cwd,
      extraEnv: {},
      applied: false
    }
  }

  let spawnCwd = 'C:\\'
  for (const candidate of input.fallbackCandidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
    if (trimmed && !isWindowsUncPath(trimmed)) {
      spawnCwd = trimmed
      break
    }
  }

  // Respect explicit `/C` or `/K` invocations: still switch spawnCwd off UNC
  // so cmd.exe does not emit the UNC warning banner, without appending a
  // second `/K` that would collide with the caller's command.
  const hasCommandSwitch = input.execArgs.some((arg) => /^\/[ck]$/i.test(arg.trim()))
  if (hasCommandSwitch) {
    return {
      spawnArgs: input.execArgs,
      spawnCwd,
      extraEnv: {},
      applied: true
    }
  }

  const uncBackslashPath = toWindowsUncBackslashPath(input.cwd)
  const prefixArgs = input.execArgs
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg))
    .filter(Boolean)
  const pushdCommand = `/K pushd "%${WINDOWS_CMD_UNC_CWD_ENV}%" & set "${WINDOWS_CMD_UNC_CWD_ENV}="`
  const commandLine = prefixArgs.length > 0 ? `${prefixArgs.join(' ')} ${pushdCommand}` : pushdCommand

  return {
    spawnArgs: commandLine,
    spawnCwd,
    extraEnv: { [WINDOWS_CMD_UNC_CWD_ENV]: uncBackslashPath },
    applied: true
  }
}

function quotePosixPath(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function quotePowerShellLiteral(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'"
}

function quoteCmdPath(value: string): string {
  return '"' + value.replace(/([%^&|<>!])/g, '^$1').replace(/"/g, '""') + '"'
}

export function buildChangeDirectoryCommand(
  platform: string,
  directory: string,
  shellKind?: TerminalShellKind
): string {
  if (platform === 'win32') {
    if (shellKind === 'cmd') {
      if (isWindowsUncPath(directory)) {
        return `pushd ${quoteCmdPath(toWindowsUncBackslashPath(directory))}\r`
      }
      return `cd /d ${quoteCmdPath(directory)}\r`
    }
    return `Set-Location -LiteralPath ${quotePowerShellLiteral(directory)}\r`
  }
  return `cd ${quotePosixPath(directory)}\r`
}

/**
 * Verified variant (RC-3 fix, 2026-07 bundles): the cd command carries its
 * own proof emitter — after the directory change the SHELL itself reports
 * the resulting cwd via an OSC 633;P;Cwd= sequence, which the existing OSC
 * parse → pushCwd → GitStateMirror chain turns into the confirmation signal
 * the main-process transaction awaits. Design properties:
 *
 *   - Works with shell integration BLOCKED: the emitter is part of the typed
 *     command (command mode), not a script file, so ExecutionPolicy /
 *     AppLocker cannot stop it — same exemption the inline -Command
 *     integration relies on.
 *   - Honest on failure: PowerShell's `Set-Location` error is
 *     non-terminating, so the emitter still runs and reports the OLD cwd —
 *     a mismatch, which the transaction correctly treats as failure. The
 *     POSIX form chains with `&&`, so a failed cd emits nothing and the
 *     transaction times out — also failure.
 *   - cmd.exe emits no inline proof (no way to print ESC from a one-liner);
 *     its PROMPT env integration (OSC 9;9, unblockable) reports the cwd on
 *     the next prompt, which serves as the proof.
 *   - The POSIX form works unchanged in bash / zsh / dash / fish (all
 *     support `&&`, single-quote literals, `"$PWD"`, and printf `\033`).
 */
export function buildVerifiedChangeDirectoryCommand(
  platform: string,
  directory: string,
  shellKind?: TerminalShellKind
): string {
  if (platform === 'win32') {
    if (shellKind === 'cmd') {
      if (isWindowsUncPath(directory)) {
        return `pushd ${quoteCmdPath(toWindowsUncBackslashPath(directory))}\r`
      }
      return `cd /d ${quoteCmdPath(directory)}\r`
    }
    // Convert-Path (cmdlet) over $PWD.Path (property read): cmdlets stay
    // usable under Constrained Language Mode, matching the inline
    // integration's CLM posture.
    return `Set-Location -LiteralPath ${quotePowerShellLiteral(directory)}; ` +
      `Write-Host -NoNewline ([char]27 + ']633;P;Cwd=' + (Convert-Path -LiteralPath .) + [char]7)\r`
  }
  return `cd ${quotePosixPath(directory)} && printf '\\033]633;P;Cwd=%s\\007' "$PWD"\r`
}
