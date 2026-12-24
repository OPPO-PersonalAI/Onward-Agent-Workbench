/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export type TerminalPtyBackend = 'conpty-dll' | 'conpty-inbox' | 'unix-pty'

export interface TerminalWindowsPtyConfig {
  backend: 'conpty'
  buildNumber?: number
}

export interface TerminalPlatformProfile {
  platform: string
  ptyBackend: TerminalPtyBackend
  windowsUseConptyDll: boolean
  conptyRuntimeVersion?: string
  windowsPty?: TerminalWindowsPtyConfig
  kittyKeyboardEnabled: boolean
}

export interface ResolveTerminalPlatformProfileInput {
  platform: string
  osRelease?: string | null
  env?: Record<string, string | undefined>
}

/**
 * Pinned version of Onward's independently hosted Windows ConPTY runtime
 * (`vendor/conpty/manifest.json` -> `conpty.dll` + `OpenConsole.exe`).
 * Verified for exact equality against `vendor/conpty/manifest.json` by
 * `test/unittest/windows-conpty-runtime-lock.test.mts`.
 */
export const BUNDLED_CONPTY_VERSION = '1.25.260303002'

/**
 * Minimum effective Windows build number exposed to xterm.js `windowsPty` when
 * running on the bundled `conpty.dll` + `OpenConsole.exe` (v1.25+, Windows 11
 * 24H2 passthrough baseline).
 *
 * Without this floor, Windows 10 hosts (e.g. build 19045 < 21376) would cause
 * xterm.js to disable line reflow (`_isReflowEnabled = false`) and enable legacy
 * inbox-conhost wrapping heuristics even though the PTY is modern OpenConsole.
 */
export const BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER = 26100

/**
 * Resolve whether Windows PTY spawns should use the bundled ConPTY runtime
 * (`conpty.dll` + `OpenConsole.exe`) instead of the inbox console host.
 *
 * Enabled by default on Windows (`win32`); set `ONWARD_WINDOWS_USE_CONPTY_DLL=0`
 * to opt out and fall back to inbox `conhost.exe`. Always false on macOS and Linux.
 */
export function shouldUseWindowsConptyDll(
  platform: string,
  env: Record<string, string | undefined>
): boolean {
  if (platform !== 'win32') return false
  return (env.ONWARD_WINDOWS_USE_CONPTY_DLL ?? '').trim() !== '0'
}

/**
 * Parse the Windows build number from `os.release()` (for example:
 * `"10.0.26100"` -> `26100`, `"10.0.19045.4529"` -> `19045`).
 * Returns `undefined` for missing, non-Windows, or malformed release strings.
 */
export function parseWindowsBuildNumber(osRelease: string | null | undefined): number | undefined {
  if (typeof osRelease !== 'string') return undefined
  const trimmed = osRelease.trim()
  if (!trimmed) return undefined
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[.\-\s+].*)?$/.exec(trimmed)
  if (!match) return undefined
  const major = Number.parseInt(match[1], 10)
  const build = Number.parseInt(match[3], 10)
  if (!Number.isSafeInteger(major) || major < 6) return undefined
  if (!Number.isSafeInteger(build) || build <= 0) return undefined
  return build
}

/**
 * Single source of truth for platform-specific terminal runtime capabilities
 * across main, preload, and renderer:
 *   - Non-`win32` (`darwin` / `linux` / POSIX): `unix-pty`, no `windowsPty`, Kitty ON.
 *   - `win32` + bundled `conpty.dll` (`OpenConsole.exe`, default): `conpty-dll`,
 *     xterm `windowsPty: { backend: 'conpty', buildNumber? }`, Kitty ON.
 *   - `win32` + `ONWARD_WINDOWS_USE_CONPTY_DLL=0` (inbox `conhost.exe`):
 *     `conpty-inbox`, xterm `windowsPty: { backend: 'conpty', buildNumber? }`,
 *     Kitty OFF so `Ctrl+C` stays on legacy `\x03`.
 */
export function resolveTerminalPlatformProfile(
  input: ResolveTerminalPlatformProfileInput
): TerminalPlatformProfile {
  if (input.platform !== 'win32') {
    return {
      platform: input.platform,
      ptyBackend: 'unix-pty',
      windowsUseConptyDll: false,
      windowsPty: undefined,
      kittyKeyboardEnabled: true
    }
  }

  const windowsUseConptyDll = shouldUseWindowsConptyDll(input.platform, input.env ?? {})
  const osBuildNumber = parseWindowsBuildNumber(input.osRelease)

  if (windowsUseConptyDll) {
    // Bundled `conpty.dll` + `OpenConsole.exe` (1.25+) provides modern
    // passthrough ConPTY even on older Windows 10 hosts (e.g. build 19045).
    // Floor the buildNumber reported to xterm.js so reflow stays enabled and
    // legacy pre-21376 inbox-conhost heuristics are never erroneously armed.
    const effectiveBuildNumber =
      osBuildNumber !== undefined
        ? Math.max(osBuildNumber, BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER)
        : BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER
    return {
      platform: 'win32',
      ptyBackend: 'conpty-dll',
      windowsUseConptyDll: true,
      conptyRuntimeVersion: BUNDLED_CONPTY_VERSION,
      windowsPty: { backend: 'conpty', buildNumber: effectiveBuildNumber },
      kittyKeyboardEnabled: true
    }
  }

  const inboxWindowsPty: TerminalWindowsPtyConfig =
    osBuildNumber !== undefined
      ? { backend: 'conpty', buildNumber: osBuildNumber }
      : { backend: 'conpty' }

  return {
    platform: 'win32',
    ptyBackend: 'conpty-inbox',
    windowsUseConptyDll: false,
    windowsPty: inboxWindowsPty,
    kittyKeyboardEnabled: false
  }
}
