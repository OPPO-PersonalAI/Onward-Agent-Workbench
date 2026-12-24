/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure release-hardening gate predicates shared across main, preload, and
 * renderer processes. Kept strictly free of Electron/DOM imports so every
 * policy rule can be locked down in plain Node unit tests.
 */

export type ReleaseDebugEnv = Record<string, string | undefined>

export interface RendererDebugFlagsLike {
  autotest?: boolean
  enabled?: boolean
  perfTraceEnabled?: boolean
}

/**
 * Only load `ELECTRON_RENDERER_URL` in unpackaged dev launches so a packaged
 * production binary can never be redirected to an arbitrary URL with full
 * preload (`window.electronAPI`) access.
 */
export function canLoadRendererUrlFromEnv(
  isPackaged: boolean,
  envUrl: string | undefined
): boolean {
  return !isPackaged && typeof envUrl === 'string' && envUrl.trim().length > 0
}

/**
 * Resolve BrowserWindow `webPreferences.devTools`: enabled in unpackaged dev
 * launches or when `ONWARD_DEBUG=1` is explicitly set; disabled in packaged
 * production runs by default.
 */
export function shouldEnableBrowserWindowDevTools(
  isPackaged: boolean,
  env: ReleaseDebugEnv
): boolean {
  return !isPackaged || env.ONWARD_DEBUG === '1'
}

/**
 * Gate `/api/debug/*` HTTP bridge routes: requires `ONWARD_DEBUG=1` AND must
 * never be active on the `prod` build channel.
 */
export function canServeHttpDebugRoutes(
  buildChannel: string,
  env: ReleaseDebugEnv
): boolean {
  return buildChannel !== 'prod' && env.ONWARD_DEBUG === '1'
}

/**
 * Gate `ONWARD_UPDATE_BASE_URL` override: allowed in dev/autotest builds,
 * ignored on the `prod` build channel so packaged releases cannot have their
 * update manifest source redirected via environment variable.
 */
export function canOverrideUpdateBaseUrl(
  buildChannel: string,
  envBaseUrl: string | undefined
): boolean {
  return buildChannel !== 'prod' && typeof envBaseUrl === 'string' && envBaseUrl.trim().length > 0
}

/**
 * Gate `ONWARD_PROFILE=1` automated open/edit stress loops: never allowed in
 * release builds (`includeAutotest === false` or `buildChannel === 'prod'`).
 */
export function canEnableProfileAutomation(
  isReleaseBuild: boolean,
  env: ReleaseDebugEnv
): boolean {
  return !isReleaseBuild && env.ONWARD_PROFILE === '1'
}

/**
 * Gate `ONWARD_TRACE_ROTATION_STRESS_MB` startup stress hook: must ALSO have
 * `ONWARD_AUTOTEST=1` set so a stray env var never writes synthetic MB and
 * exits a user's app on launch.
 */
export function resolveTraceRotationStressMb(env: ReleaseDebugEnv): number | null {
  if (env.ONWARD_AUTOTEST !== '1') return null
  const stressMb = Number.parseInt(env.ONWARD_TRACE_ROTATION_STRESS_MB || '', 10)
  return Number.isFinite(stressMb) && stressMb > 0 ? stressMb : null
}

/**
 * Gate pure autotest-only debug IPC channels (`debug:feedback-*`,
 * `debug:shell-*`, `debug:read-telemetry-log`, `debug:focus-window`,
 * `debug:get-api-server-port`, `debug:post-api-terminal-write`).
 */
export function canUseAutotestOnlyDebugIpc(env: ReleaseDebugEnv): boolean {
  return env.ONWARD_AUTOTEST === '1'
}

/**
 * Gate general debug/metrics IPC channels (`debug:quit`,
 * `debug:get-app-metrics`, `debug:get-git-runtime-metrics`,
 * `debug:get-main-work-metrics`, `debug:get-infra-health`,
 * `debug:reset-perf-trace-metrics`).
 */
export function canUseGeneralDebugIpc(env: ReleaseDebugEnv): boolean {
  return (
    env.ONWARD_AUTOTEST === '1' ||
    env.ONWARD_DEBUG === '1' ||
    env.ELECTRON_ENABLE_LOGGING === '1'
  )
}

/**
 * Gate performance-trace status/flush/info IPC channels (`debug:get-perf-trace-info`,
 * `performance-trace:record`, `performance-trace:get-status`,
 * `performance-trace:flush`).
 */
export function canUsePerfTraceControlIpc(env: ReleaseDebugEnv): boolean {
  return canUseGeneralDebugIpc(env) || env.ONWARD_PERF_TRACE === '1'
}

/**
 * Gate `debug:git-diff.get-debug-stats` behind the feature flag AND either the
 * user's Settings → Diagnostics toggle or explicit autotest/debug mode.
 */
export function canUseGitDiffDebugStatsIpc(
  env: ReleaseDebugEnv,
  performanceDiagnosticsSettingEnabled: boolean
): boolean {
  if (env.ONWARD_FEATURE_GIT_DIFF_PERFORMANCE_DIAGNOSTICS === '0') return false
  return performanceDiagnosticsSettingEnabled || canUseGeneralDebugIpc(env)
}

/**
 * Gate renderer `window.__*` debug/test globals so normal production sessions
 * never attach live managers or per-event diagnostic objects onto `window`.
 */
export function shouldExposeRendererDebugGlobal(
  debug: RendererDebugFlagsLike | null | undefined,
  options?: { allowDebug?: boolean; allowPerfTrace?: boolean }
): boolean {
  if (!debug) return false
  if (debug.autotest === true) return true
  if (options?.allowDebug === true && debug.enabled === true) return true
  if (options?.allowPerfTrace === true && debug.perfTraceEnabled === true) return true
  return false
}

/**
 * Only inject HTML Preview `inspect` and `evaluate` bridge commands when the
 * session was created in autotest mode.
 */
export function shouldInjectHtmlPreviewAutotestCommands(autotest: boolean): boolean {
  return autotest === true
}
