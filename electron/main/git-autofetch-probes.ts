/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hardened read-only diagnostic probes for `git-autofetch-manager.ts` (P1-1).
 *
 * Background:
 *   `git-autofetch-manager.ts` intentionally keeps `git fetch --quiet` free of
 *   auto-bypassing `safe.directory` (network/mutating safety invariant).
 *   However, its two strictly READ-ONLY failure-enrichment probes
 *   (`config --get remote.origin.url` and `rev-parse --git-path objects/pack`)
 *   used to call raw `execFile` without hardened read-only `safe.directory`
 *   retry, causing untrusted SMB repos to fail exit 128 and permanently cache
 *   `'none'` in `remoteSchemeCache`.
 *
 * Kept free of `electron` / `git-utils` / mirror-router imports so
 * `test/unittest` can lock dubious-ownership retry and non-poisoning cache
 * policy directly in plain Node.
 */

import { execFile } from 'child_process'
import { resolve as resolvePath } from 'path'

import {
  buildHardenedReadOnlyGitArgs,
  extractDubiousOwnershipPath,
  isDubiousOwnershipError,
  isGitExecTimeoutError,
  isReadOnlyGitSubcommand
} from '../shared/git-safe-directory.ts'
import {
  classifyRemoteScheme,
  type RemoteScheme
} from './git-fetch-failure-classify.ts'
import { resolveWindowsSmbUncPath } from './git-smb-compat.ts'

export interface ReadOnlyProbeExecResult {
  error: (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string | null }) | null
  stdout: string
  stderr: string
}

export type ReadOnlyProbeExecFn = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    timeout: number
    windowsHide: boolean
    maxBuffer: number
  }
) => Promise<ReadOnlyProbeExecResult>

export interface ReadOnlyGitProbeResult {
  ok: boolean
  stdout: string
  retriedWithSafeDirectory: boolean
  dubiousOwnership: boolean
  timedOut: boolean
  exitCode: number | null
}

function defaultExecProbe(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    timeout: number
    windowsHide: boolean
    maxBuffer: number
  }
): Promise<ReadOnlyProbeExecResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], options, (error, stdout, stderr) => {
      resolve({
        error: error as ReadOnlyProbeExecResult['error'],
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? '')
      })
    })
  })
}

/**
 * Execute a strictly read-only Git probe (`config --get`, `rev-parse`, etc.)
 * with ONE hardened read-only `safe.directory` retry when `detected dubious
 * ownership` is reported. Fails closed on non-read-only commands (NEVER
 * applies to `fetch` or any mutating/network command).
 */
export async function runReadOnlyGitProbeWithHardenedRetry(params: {
  gitPath: string
  repoRoot: string
  args: readonly string[]
  timeoutMs: number
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execFn?: ReadOnlyProbeExecFn
  resolveUncPath?: (repoRoot: string) => string | null
}): Promise<ReadOnlyGitProbeResult> {
  if (!isReadOnlyGitSubcommand(params.args)) {
    throw new Error(`Refusing to run hardened read-only probe for non-read-only git command: ${params.args.join(' ')}`)
  }
  const platform = params.platform ?? process.platform
  const execFn = params.execFn ?? defaultExecProbe
  const execOpts = {
    env: params.env,
    timeout: params.timeoutMs,
    windowsHide: true,
    maxBuffer: 64 * 1024
  }

  const first = await execFn(params.gitPath, params.args, execOpts)
  if (!first.error) {
    return {
      ok: true,
      stdout: first.stdout,
      retriedWithSafeDirectory: false,
      dubiousOwnership: false,
      timedOut: false,
      exitCode: 0
    }
  }

  const firstEvidence = {
    stderr: first.stderr,
    message: first.error.message,
    code: first.error.code,
    killed: first.error.killed,
    signal: first.error.signal
  }

  if (isDubiousOwnershipError(firstEvidence)) {
    const resolveUnc =
      params.resolveUncPath ??
      ((p: string) => resolveWindowsSmbUncPath(p, { platform }))
    const targetRoot =
      extractDubiousOwnershipPath(firstEvidence) ||
      resolveUnc(params.repoRoot) ||
      params.repoRoot

    let hardenedArgs: string[] | null = null
    try {
      hardenedArgs = buildHardenedReadOnlyGitArgs(targetRoot, params.args, platform)
    } catch {
      hardenedArgs = null
    }

    if (hardenedArgs) {
      const retry = await execFn(params.gitPath, hardenedArgs, execOpts)
      if (!retry.error) {
        return {
          ok: true,
          stdout: retry.stdout,
          retriedWithSafeDirectory: true,
          dubiousOwnership: false,
          timedOut: false,
          exitCode: 0
        }
      }
      const retryEvidence = {
        stderr: retry.stderr,
        message: retry.error.message,
        code: retry.error.code,
        killed: retry.error.killed,
        signal: retry.error.signal
      }
      return {
        ok: false,
        stdout: '',
        retriedWithSafeDirectory: true,
        dubiousOwnership: isDubiousOwnershipError(retryEvidence),
        timedOut: isGitExecTimeoutError(retryEvidence),
        exitCode: typeof retry.error.code === 'number' ? retry.error.code : null
      }
    }

    return {
      ok: false,
      stdout: '',
      retriedWithSafeDirectory: false,
      dubiousOwnership: true,
      timedOut: false,
      exitCode: typeof first.error.code === 'number' ? first.error.code : null
    }
  }

  return {
    ok: false,
    stdout: '',
    retriedWithSafeDirectory: false,
    dubiousOwnership: false,
    timedOut: isGitExecTimeoutError(firstEvidence),
    exitCode: typeof first.error.code === 'number' ? first.error.code : null
  }
}

export interface RemoteOriginSchemeProbeOutcome {
  scheme: RemoteScheme
  /**
   * True ONLY when the result is authoritative (`ok: true`, or clean exit-1
   * missing config key in a readable repo). False on dubious-ownership,
   * timeout, or I/O errors so `remoteSchemeCache` is NEVER poisoned with `'none'`.
   */
  cacheable: boolean
  retriedWithSafeDirectory: boolean
}

export async function probeRemoteOriginScheme(params: {
  gitPath: string
  repoRoot: string
  timeoutMs: number
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execFn?: ReadOnlyProbeExecFn
  resolveUncPath?: (repoRoot: string) => string | null
}): Promise<RemoteOriginSchemeProbeOutcome> {
  const probe = await runReadOnlyGitProbeWithHardenedRetry({
    gitPath: params.gitPath,
    repoRoot: params.repoRoot,
    args: ['-C', params.repoRoot, 'config', '--get', 'remote.origin.url'],
    timeoutMs: params.timeoutMs,
    env: params.env,
    platform: params.platform,
    execFn: params.execFn,
    resolveUncPath: params.resolveUncPath
  })

  if (probe.ok) {
    return {
      scheme: classifyRemoteScheme(probe.stdout),
      cacheable: true,
      retriedWithSafeDirectory: probe.retriedWithSafeDirectory
    }
  }

  // `git config --get` exits 1 strictly when the key is unset in a readable repo.
  // Any dubious-ownership, timeout, or exit-128 / spawn error must NOT be cached.
  const missingConfigKey =
    probe.exitCode === 1 && !probe.dubiousOwnership && !probe.timedOut
  return {
    scheme: 'none',
    cacheable: missingConfigKey,
    retriedWithSafeDirectory: probe.retriedWithSafeDirectory
  }
}

export async function probeRepoPackDir(params: {
  gitPath: string
  repoRoot: string
  timeoutMs: number
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execFn?: ReadOnlyProbeExecFn
  resolveUncPath?: (repoRoot: string) => string | null
}): Promise<string | null> {
  const probe = await runReadOnlyGitProbeWithHardenedRetry({
    gitPath: params.gitPath,
    repoRoot: params.repoRoot,
    args: ['-C', params.repoRoot, 'rev-parse', '--git-path', 'objects/pack'],
    timeoutMs: params.timeoutMs,
    env: params.env,
    platform: params.platform,
    execFn: params.execFn,
    resolveUncPath: params.resolveUncPath
  })
  if (!probe.ok) return null
  const out = probe.stdout.trim()
  return out ? resolvePath(params.repoRoot, out) : null
}
