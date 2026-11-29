/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

export interface TerminalEnvVarEntry {
  key?: string
  value?: string
}

export interface BuildTerminalEnvOptions {
  termProgram?: string
  termProgramVersion?: string
}

export interface SanitizedTerminalEnvReport {
  env: NodeJS.ProcessEnv
  strippedCount: number
  termNormalized: boolean
  termProgram: string
  termProgramVersionSet: boolean
}

const POLLUTED_EXACT_ENV_KEYS = new Set([
  'no_color',
  'term_program',
  'term_program_version',
  'terminal_emulator',
  'wt_session',
  'wt_profile_id',
  'sty',
  'electron_run_as_node',
  'electron_no_attach_console',
  'claudecode'
])

const POLLUTED_ENV_KEY_PREFIXES = [
  'lc_terminal',
  'iterm_',
  'kitty_',
  'wezterm_',
  'ghostty_',
  'alacritty_',
  'tmux',
  'vscode_',
  'cursor_',
  'antigravity_',
  'windsurf_',
  'claude_code_'
]

/** Autotest-only Windows startup: flags must precede PowerShell's -Command. */
export function isolateWindowsShellArgsForAutotest(kind: string, args: string[]): string[] {
  if (kind === 'powershell') return ['-NoProfile', '-NonInteractive', ...args]
  if (kind === 'cmd') return ['/d', ...args]
  return args.slice()
}

/** Windows ConPTY bundled DLL opt-in gate (ONWARD_WINDOWS_USE_CONPTY_DLL=1). */
export function shouldUseWindowsConptyDll(runtimePlatform: string, env: NodeJS.ProcessEnv): boolean {
  return runtimePlatform === 'win32' && env.ONWARD_WINDOWS_USE_CONPTY_DLL === '1'
}

function findEnvKey(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const normalizedTarget = targetKey.toLowerCase()
  return Object.keys(env).find(key => key.toLowerCase() === normalizedTarget)
}

function deleteEnvKey(env: NodeJS.ProcessEnv, targetKey: string): boolean {
  const key = findEnvKey(env, targetKey)
  if (!key) return false
  delete env[key]
  return true
}

function readEnvValue(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const key = findEnvKey(env, targetKey)
  return key ? env[key] : undefined
}

export function readTerminalEnvValue(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  return readEnvValue(env, targetKey)
}

function setEnvValue(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const existingKey = findEnvKey(env, key)
  if (existingKey && existingKey !== key) delete env[existingKey]
  env[key] = value
}

function isZeroValue(value: string | undefined): boolean {
  return (value ?? '').trim() === '0'
}

function stripSurroundingQuotes(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

function isPollutedParentEnvKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (POLLUTED_EXACT_ENV_KEYS.has(lower)) return true
  return POLLUTED_ENV_KEY_PREFIXES.some(prefix => lower.startsWith(prefix))
}

function shouldNormalizeInheritedTerm(rawTerm: string): boolean {
  const normalized = rawTerm.trim().toLowerCase()
  return normalized !== 'xterm-256color'
}

export function sanitizeTerminalEnvWithReport(
  baseEnv: NodeJS.ProcessEnv,
  options: BuildTerminalEnvOptions = {}
): SanitizedTerminalEnvReport {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  let strippedCount = 0

  for (const key of Object.keys(env)) {
    if (isPollutedParentEnvKey(key)) {
      delete env[key]
      strippedCount += 1
    }
  }

  if (isZeroValue(readEnvValue(env, 'FORCE_COLOR'))) {
    if (deleteEnvKey(env, 'FORCE_COLOR')) strippedCount += 1
  }
  if (isZeroValue(readEnvValue(env, 'CLICOLOR'))) {
    if (deleteEnvKey(env, 'CLICOLOR')) strippedCount += 1
  }

  let termNormalized = false
  const inheritedTerm = readEnvValue(env, 'TERM')
  if (inheritedTerm !== undefined) {
    if (shouldNormalizeInheritedTerm(inheritedTerm)) {
      termNormalized = true
    }
    setEnvValue(env, 'TERM', 'xterm-256color')
  }

  if (!readEnvValue(env, 'COLORTERM')) {
    setEnvValue(env, 'COLORTERM', 'truecolor')
  }
  if (!readEnvValue(env, 'CLICOLOR')) {
    setEnvValue(env, 'CLICOLOR', '1')
  }

  const termProgram = (options.termProgram ?? 'Onward').trim() || 'Onward'
  setEnvValue(env, 'TERM_PROGRAM', termProgram)

  const termProgramVersion = options.termProgramVersion?.trim() ?? ''
  const termProgramVersionSet = termProgramVersion.length > 0
  if (termProgramVersionSet) {
    setEnvValue(env, 'TERM_PROGRAM_VERSION', termProgramVersion)
  }

  return {
    env,
    strippedCount,
    termNormalized,
    termProgram,
    termProgramVersionSet
  }
}

export function buildColorCapableTerminalEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: BuildTerminalEnvOptions = {}
): NodeJS.ProcessEnv {
  return sanitizeTerminalEnvWithReport(baseEnv, options).env
}

function normalizePathForEnvComparison(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return null
  return trimmed.replace(/[\\/]+$/g, '').replace(/\\/g, '/')
}

export function isOnwardZshIntegrationZdotdir(value: string | undefined, currentIntegrationZdotdir?: string): boolean {
  const normalized = normalizePathForEnvComparison(value)
  if (!normalized) return false

  const current = normalizePathForEnvComparison(currentIntegrationZdotdir)
  if (current && normalized === current) return true

  const parts = normalized.split('/').filter(Boolean)
  const last = parts[parts.length - 1]
  const parent = parts[parts.length - 2]
  if (last !== 'zsh-zdotdir' || parent !== 'shell-integration') return false

  return parts.includes('resources') || parts.includes('Resources')
}

export function resolveUserZdotdirForShellIntegration(
  baseEnv: NodeJS.ProcessEnv,
  fallbackHome: string | undefined,
  currentIntegrationZdotdir?: string
): string | null {
  const candidates = [
    baseEnv.USER_ZDOTDIR,
    baseEnv.ZDOTDIR,
    fallbackHome
  ]

  for (const candidate of candidates) {
    const normalized = normalizePathForEnvComparison(candidate)
    if (!normalized) continue
    if (isOnwardZshIntegrationZdotdir(normalized, currentIntegrationZdotdir)) continue
    return candidate!.trim()
  }

  return null
}

export function applyTerminalUserEnvVars(
  baseEnv: NodeJS.ProcessEnv,
  userEnvVars: ReadonlyArray<TerminalEnvVarEntry>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }

  for (const entry of userEnvVars) {
    const key = stripSurroundingQuotes((entry.key || '').trim())
    const value = stripSurroundingQuotes(entry.value ?? '')
    if (key) setEnvValue(env, key, value)
  }

  return env
}
