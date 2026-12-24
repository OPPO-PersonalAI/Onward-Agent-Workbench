/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-spawn fast-path adapters eliminating repo-wide bypass CLI git spawns:
 *   1. `resolveGitlinkRelPathsFastPath`: reads mode `160000` gitlink paths
 *      directly from `<gitDir>/index` via `extractGitlinkRelPathsFromIndex`
 *      before falling back to `git ls-files -s -z` (`git-repository-snapshot-service.ts`).
 *   2. `resolveGitRepoMetaFastPath`: resolves `(isRepo, repoRoot, gitDir)` via
 *      pure-FS `discoverGitRepoFs` before falling back to `git rev-parse`
 *      (`git-utils.ts:getGitRepoMeta`).
 *   3. `resolveTerminalGitInfoFromMirrorSnapshot`: maps a live GitStateMirror
 *      snapshot into `TerminalGitInfo` so `IPC.GIT_GET_TERMINAL_INFO` serves
 *      already-tracked terminals in 0 spawns (`ipc-handlers.ts`).
 *
 * Worker-thread safe: imports ONLY Node built-ins (`path`), leaf pure-FS
 * parsers (`./git-index-parser.ts`, `./git-repo-discover-fs.ts`), and type-only
 * declarations. Zero `electron`, `child_process`, or runtime `./git-utils` imports.
 */

import { basename } from 'path'

import { extractGitlinkRelPathsFromIndex } from './git-index-parser.ts'
import { discoverGitRepoFs } from './git-repo-discover-fs.ts'

import type { MirrorState } from './git-state-mirror-types'
import type { RepoProbeState } from './git-meta-cache-policy'
import type { TerminalGitInfo } from './git-utils'

export interface GitlinkRelPathsFastPathResult {
  paths: string[]
  source: 'index-fastpath' | 'cli-fallback'
  fallbackReason: string | null
}

export interface ResolveGitlinkRelPathsFastPathParams {
  repoRoot: string
  gitDir?: string | null
  gitExecutable: string
  discoverRepo?: typeof discoverGitRepoFs
  extractFromIndex?: typeof extractGitlinkRelPathsFromIndex
  cliFallback: (repoRoot: string, gitExecutable: string) => Promise<string[]>
}

/**
 * Discover `160000` gitlink relative paths directly from `<gitDir>/index` with
 * zero child-process spawns, delegating to `cliFallback` (`git ls-files -s -z`)
 * only when `gitDir` cannot be resolved or the index parser reports an
 * unsupported/corrupt layout (split-index, sparse-index, SHA-256, corrupt).
 */
export async function resolveGitlinkRelPathsFastPath(
  params: ResolveGitlinkRelPathsFastPathParams
): Promise<GitlinkRelPathsFastPathResult> {
  const discoverRepo = params.discoverRepo ?? discoverGitRepoFs
  const extractFromIndex = params.extractFromIndex ?? extractGitlinkRelPathsFromIndex

  let effectiveGitDir = params.gitDir ?? null
  let fallbackReason: string | null = null

  if (!effectiveGitDir) {
    const discovered = await discoverRepo(params.repoRoot)
    if (discovered.ok && discovered.isRepo) {
      effectiveGitDir = discovered.gitDir
    } else {
      fallbackReason = discovered.ok ? 'not-a-repo' : `discover-${discovered.fallback}`
    }
  }

  if (effectiveGitDir) {
    const extracted = await extractFromIndex(effectiveGitDir)
    if (extracted.ok) {
      return {
        paths: extracted.paths,
        source: 'index-fastpath',
        fallbackReason: null
      }
    }
    fallbackReason = extracted.reason
  }

  const paths = await params.cliFallback(params.repoRoot, params.gitExecutable)
  return {
    paths,
    source: 'cli-fallback',
    fallbackReason: fallbackReason ?? 'unknown'
  }
}

export interface GitRepoMetaFastPathShape {
  gitExecutable: string | null
  repoRoot: string | null
  gitDir: string | null
  isRepo: boolean
  probeState: RepoProbeState
}

export interface GitRepoMetaFastPathResult {
  meta: GitRepoMetaFastPathShape
  source: 'fs-fastpath' | 'cli-fallback'
  fallbackReason: string | null
  smbLinkfileRemap?: {
    remappedPath: string
    projectPath: string
    remainingSubpath: string
  }
}

export interface ResolveGitRepoMetaFastPathParams {
  cwd: string
  gitExecutable: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  discoverRepo?: typeof discoverGitRepoFs
  cliFallback: () => Promise<GitRepoMetaFastPathShape>
}

/**
 * Resolve repository metadata (`isRepo`, `repoRoot`, `gitDir`) via pure-FS
 * upward discovery with zero spawns, falling back to CLI `git rev-parse` only
 * when `discoverGitRepoFs` requests an explicit fallback (`env-override`,
 * `bare`, or `error`).
 */
export async function resolveGitRepoMetaFastPath(
  params: ResolveGitRepoMetaFastPathParams
): Promise<GitRepoMetaFastPathResult> {
  const discoverRepo = params.discoverRepo ?? discoverGitRepoFs
  const discovered = await discoverRepo(params.cwd, {
    env: params.env,
    platform: params.platform
  })

  if (discovered.ok) {
    if (discovered.isRepo) {
      return {
        meta: {
          gitExecutable: params.gitExecutable,
          repoRoot: discovered.repoRoot,
          gitDir: discovered.gitDir,
          isRepo: true,
          probeState: 'ok'
        },
        source: 'fs-fastpath',
        fallbackReason: null,
        ...(discovered.smbLinkfileRemap ? { smbLinkfileRemap: discovered.smbLinkfileRemap } : {})
      }
    }
    return {
      meta: {
        gitExecutable: params.gitExecutable,
        repoRoot: null,
        gitDir: null,
        isRepo: false,
        probeState: 'not-repo'
      },
      source: 'fs-fastpath',
      fallbackReason: null
    }
  }

  const meta = await params.cliFallback()
  return {
    meta,
    source: 'cli-fallback',
    fallbackReason: discovered.fallback
  }
}

function deriveRepoNameFromRoot(repoRoot: string): string | null {
  const trimmed = repoRoot.replace(/[\\/]+$/, '')
  if (!trimmed) return null
  // Handle both POSIX `/` and Windows `\` separators consistently on all hosts.
  const segments = trimmed.split(/[\\/]/).filter(Boolean)
  const last = segments[segments.length - 1]
  return last || basename(trimmed) || null
}

/**
 * Convert a live GitStateMirror snapshot into the `TerminalGitInfo` shape
 * returned by `IPC.GIT_GET_TERMINAL_INFO` (`getTerminalGitInfo`).
 *
 * Returns `null` when the snapshot is absent or inconclusive (`repoProbe`
 * timed out/errored, or a repo snapshot lacks a resolved status), signaling
 * the IPC handler to fall back to `getTerminalGitInfo`.
 */
export function resolveTerminalGitInfoFromMirrorSnapshot(
  snapshot: MirrorState | null | undefined,
  cwd: string | null | undefined
): TerminalGitInfo | null {
  if (!cwd || !snapshot) return null
  if (snapshot.repoProbe === 'timeout' || snapshot.repoProbe === 'error') {
    return null
  }
  if (!snapshot.repoRoot) {
    return {
      cwd,
      repoRoot: null,
      branch: null,
      repoName: null,
      status: null
    }
  }
  if (snapshot.statusLoading === true || snapshot.status === null || snapshot.status === 'unknown') {
    return null
  }
  return {
    cwd,
    repoRoot: snapshot.repoRoot,
    branch: snapshot.branch,
    repoName: snapshot.repoName || deriveRepoNameFromRoot(snapshot.repoRoot),
    status: snapshot.status
  }
}
