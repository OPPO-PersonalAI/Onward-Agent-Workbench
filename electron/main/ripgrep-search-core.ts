/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure & worker-thread-safe helpers for ripgrep global search:
 *   - Default execution timeout (`30_000 ms`) & stderr buffer cap (`4096 B`)
 *   - Argument builder always excluding `**\/.repo\/**` plus optional root-anchored
 *     cross-repo `<linkfile>` / nested `<project>` exclude globs on Windows SMB
 *     `.repo` workspaces (P1-5)
 *   - Exit / timeout / stderr error classification so inaccessible shares or
 *     invalid regexes surface actionable errors instead of silently returning
 *     0 matches
 *
 * Design invariant: zero Electron imports so this runs cleanly inside
 * `ripgrep-search-worker-entry.ts` and plain Node unit tests.
 */

import { promises as fs } from 'fs'
import {
  getCrossRepoExcludeSpecs,
  joinManifestBasePath,
  normalizeManifestFsPath,
  normalizeRelativeManifestSubpath,
  type RepoCrossExcludeSpec,
  type RepoManifestLinkfile,
  type RepoManifestProject
} from '../shared/repo-manifest-linkfile.ts'
import { isRemoteNetworkPath } from './git-smb-compat.ts'
import {
  getWindowsSmbRepoCrossExcludeSpecs,
  getWindowsSmbRepoManifestData,
  type WindowsSmbRepoLinkfileOptions
} from './git-smb-repo-linkfile.ts'

export const RIPGREP_DEFAULT_EXEC_TIMEOUT_MS = 30_000
export const RIPGREP_STDERR_MAX_BYTES = 4096
export const RIPGREP_DEFAULT_IGNORE_GLOBS = ['**/.repo/**'] as const
export const RIPGREP_MAX_AUTO_EXCLUDE_GLOBS = 256
export const RIPGREP_MAX_CHILD_REPO_SCAN_DIRS = 32
const RIPGREP_CHILD_SCAN_BATCH_SIZE = 8
const RIPGREP_CHILD_SCAN_SKIP_DIRS = new Set([
  '.git',
  '.repo',
  'node_modules',
  'out',
  'release',
  'build',
  'tmp',
  '.cache',
  '$recycle.bin',
  'system volume information'
])

export interface RipgrepBuildArgsOptions {
  query: string
  isRegex: boolean
  isCaseSensitive: boolean
  isWholeWord: boolean
  includeGlob?: string
  excludeGlob?: string
}

export interface RipgrepRepoManifestInput {
  workspaceRoot: string
  linkfiles: ReadonlyArray<RepoManifestLinkfile>
  projects: ReadonlyArray<RepoManifestProject>
}

export interface RipgrepExitErrorInput {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
  matchCount: number
  limitReached: boolean
  userCancelled: boolean
  timedOut: boolean
  timeoutMs: number
  spawnError?: string | null
}

function toCompareKey(normalizedPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
}

function relativeIfAtOrInside(
  parentPath: string,
  candidatePath: string,
  platform: NodeJS.Platform
): string | null {
  const normParent = normalizeManifestFsPath(parentPath, platform)
  const normCandidate = normalizeManifestFsPath(candidatePath, platform)
  if (!normParent || !normCandidate) return null

  const cmpParent = toCompareKey(normParent, platform)
  const cmpCandidate = toCompareKey(normCandidate, platform)
  if (cmpCandidate === cmpParent) return ''

  const prefix = cmpParent.endsWith('/') ? cmpParent : `${cmpParent}/`
  if (!cmpCandidate.startsWith(prefix)) return null
  return normCandidate.slice(prefix.length)
}

function appendAnchoredSpecGlobs(
  spec: Pick<RepoCrossExcludeSpec, 'relPath' | 'kind'>,
  out: string[],
  seen: Set<string>,
  platform: NodeJS.Platform
): void {
  const rel = normalizeRelativeManifestSubpath(spec.relPath)
  if (!rel) return
  const anchoredFile = `/${rel}`
  const fileKey = toCompareKey(anchoredFile, platform)
  if (!seen.has(fileKey)) {
    seen.add(fileKey)
    out.push(anchoredFile)
  }
  if (spec.kind !== 'file') {
    const anchoredDir = `/${rel}/**`
    const dirKey = toCompareKey(anchoredDir, platform)
    if (!seen.has(dirKey)) {
      seen.add(dirKey)
      out.push(anchoredDir)
    }
  }
}

/**
 * Compute root-anchored ripgrep exclude globs (without leading `!`) for a
 * `.repo` workspace search root:
 *
 * - When `rootPath` is at or inside a manifest `<project>` (excluding a root
 *   `.` project), returns globs for all cross-repo `<linkfile>` destinations
 *   AND nested child `<project>` repos strictly inside `rootPath`.
 * - When `rootPath` is the `.repo` workspace root (or an intermediate folder
 *   containing multiple `<project>`s), excludes ONLY duplicate `<linkfile>`
 *   destinations strictly inside `rootPath` whose canonical `src` target is
 *   also inside `rootPath` — avoiding duplicate Samba-dereferenced tree crawls
 *   without hiding any canonical project files.
 */
export function computeRipgrepRepoExcludeGlobs(
  rootPath: string,
  manifest: RipgrepRepoManifestInput,
  platform: NodeJS.Platform = process.platform,
  kindByRelPath?: ReadonlyMap<string, 'dir' | 'file'>
): string[] {
  const normRoot = normalizeManifestFsPath(rootPath, platform)
  const normWorkspace = normalizeManifestFsPath(manifest.workspaceRoot, platform)
  if (!normRoot || !normWorkspace) return []
  if (relativeIfAtOrInside(normWorkspace, normRoot, platform) === null) return []

  // Determine whether `rootPath` is inside a concrete `<project>` repo.
  let insideConcreteProject = false
  for (const project of manifest.projects) {
    const normProjRel = normalizeRelativeManifestSubpath(project.path, { allowDot: true })
    if (!normProjRel) continue
    const projectAbs = joinManifestBasePath(normWorkspace, normProjRel, platform)
    if (relativeIfAtOrInside(projectAbs, normRoot, platform) !== null) {
      insideConcreteProject = true
      break
    }
  }

  const globs: string[] = []
  const seen = new Set<string>()

  if (insideConcreteProject) {
    const specs = getCrossRepoExcludeSpecs(
      normRoot,
      normWorkspace,
      { linkfiles: manifest.linkfiles, projects: manifest.projects },
      platform,
      kindByRelPath
    )
    for (const spec of specs) {
      appendAnchoredSpecGlobs(spec, globs, seen, platform)
      if (globs.length >= RIPGREP_MAX_AUTO_EXCLUDE_GLOBS) break
    }
    return globs.slice(0, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)
  }

  // Workspace root or multi-project container directory: exclude duplicate
  // `<linkfile>` destinations whose canonical `src` target is also inside `rootPath`.
  const rawDests: string[] = []
  for (const lf of manifest.linkfiles) {
    const normDest = normalizeRelativeManifestSubpath(lf.dest)
    if (!normDest) continue
    const destAbs = joinManifestBasePath(normWorkspace, normDest, platform)
    const relDest = relativeIfAtOrInside(normRoot, destAbs, platform)
    if (!relDest) continue

    const normProj = normalizeRelativeManifestSubpath(lf.projectPath, { allowDot: true })
    if (normProj === null) continue
    const combinedTarget = normProj ? `${normProj}/${lf.src}` : lf.src
    const normTarget = normalizeRelativeManifestSubpath(combinedTarget, { allowDot: true })
    if (normTarget === null) continue
    const targetAbs = joinManifestBasePath(normWorkspace, normTarget, platform)
    if (relativeIfAtOrInside(normRoot, targetAbs, platform) === null) {
      continue
    }
    rawDests.push(relDest)
  }

  rawDests.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const minimalParents: string[] = []
  for (const rel of rawDests) {
    const cmp = toCompareKey(rel, platform)
    const covered = minimalParents.some((p) => cmp === p || cmp.startsWith(`${p}/`))
    if (covered) continue
    const kind = kindByRelPath?.get(rel) ?? kindByRelPath?.get(cmp) ?? 'unknown'
    appendAnchoredSpecGlobs({ relPath: rel, kind }, globs, seen, platform)
    if (kind !== 'file') {
      minimalParents.push(cmp)
    }
    if (globs.length >= RIPGREP_MAX_AUTO_EXCLUDE_GLOBS) break
  }

  return globs.slice(0, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)
}

function isEligibleWindowsSmbRoot(
  rootPath: string,
  options: WindowsSmbRepoLinkfileOptions
): boolean {
  const platform = options.platform ?? process.platform
  return options.isSmbPath
    ? options.isSmbPath(rootPath)
    : isRemoteNetworkPath(rootPath, { platform })
}

async function resolveChildRepoWorkspaceAutoExcludeGlobs(
  rootPath: string,
  options: WindowsSmbRepoLinkfileOptions,
  platform: NodeJS.Platform
): Promise<string[]> {
  const normRoot = normalizeManifestFsPath(rootPath, platform)
  if (!normRoot) return []

  let dirEntries
  try {
    dirEntries = await fs.readdir(rootPath, { withFileTypes: true })
  } catch {
    return []
  }

  const candidateNames = dirEntries
    .filter((entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) return false
      if (!entry.name || entry.name.includes('/') || entry.name.includes('\\')) return false
      return !RIPGREP_CHILD_SCAN_SKIP_DIRS.has(entry.name.toLowerCase())
    })
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, RIPGREP_MAX_CHILD_REPO_SCAN_DIRS)

  if (candidateNames.length === 0) return []

  const globs: string[] = []
  const seen = new Set<string>()

  for (let i = 0; i < candidateNames.length; i += RIPGREP_CHILD_SCAN_BATCH_SIZE) {
    const batch = candidateNames.slice(i, i + RIPGREP_CHILD_SCAN_BATCH_SIZE)
    const batchResults = await Promise.all(
      batch.map(async (childName) => {
        const childPath = joinManifestBasePath(normRoot, childName, platform)
        const manifestFile = joinManifestBasePath(childPath, '.repo/manifest.xml', platform)
        try {
          const st = await fs.stat(manifestFile)
          if (!st.isFile()) return null
        } catch {
          return null
        }
        const childManifest = await getWindowsSmbRepoManifestData(childPath, options)
        if (!childManifest) return null
        const childGlobs = computeRipgrepRepoExcludeGlobs(childPath, childManifest, platform)
        return { childName, childGlobs }
      })
    )

    for (const item of batchResults) {
      if (!item) continue
      for (const glob of item.childGlobs) {
        const prefixed = `/${item.childName}${glob.startsWith('/') ? glob : `/${glob}`}`
        const key = toCompareKey(prefixed, platform)
        if (!seen.has(key)) {
          seen.add(key)
          globs.push(prefixed)
          if (globs.length >= RIPGREP_MAX_AUTO_EXCLUDE_GLOBS) {
            return globs.slice(0, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)
          }
        }
      }
    }
  }

  return globs.slice(0, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)
}

/**
 * Async helper for `ripgrep-search-worker-entry.ts`: on Windows remote/SMB
 * `.repo` workspaces ONLY, resolves root-anchored exclude globs for duplicate
 * `<linkfile>` / nested `<project>` trees. When `rootPath` is a container
 * folder immediately above one or more `.repo` workspaces (no `.repo` at or
 * above `rootPath`), also inspects immediate child directories (depth 1, max
 * 32) and prefixes their excludes with `/<child>/`. Returns `[]` immediately
 * on local drives, macOS, Linux, and non-`.repo` workspaces. Never throws.
 */
export async function resolveRipgrepAutoExcludeGlobs(
  rootPath: string,
  options: WindowsSmbRepoLinkfileOptions = {}
): Promise<string[]> {
  try {
    const platform = options.platform ?? process.platform
    const manifest = await getWindowsSmbRepoManifestData(rootPath, options)
    if (!manifest) {
      if (!isEligibleWindowsSmbRoot(rootPath, options)) return []
      return await resolveChildRepoWorkspaceAutoExcludeGlobs(rootPath, options, platform)
    }

    const normRoot = normalizeManifestFsPath(rootPath, platform)
    const normWorkspace = normalizeManifestFsPath(manifest.workspaceRoot, platform)
    let insideConcreteProject = false
    for (const project of manifest.projects) {
      const normProjRel = normalizeRelativeManifestSubpath(project.path, { allowDot: true })
      if (!normProjRel) continue
      const projectAbs = joinManifestBasePath(normWorkspace, normProjRel, platform)
      if (relativeIfAtOrInside(projectAbs, normRoot, platform) !== null) {
        insideConcreteProject = true
        break
      }
    }

    if (insideConcreteProject) {
      const specs = await getWindowsSmbRepoCrossExcludeSpecs(rootPath, options)
      const globs: string[] = []
      const seen = new Set<string>()
      for (const spec of specs) {
        appendAnchoredSpecGlobs(spec, globs, seen, platform)
        if (globs.length >= RIPGREP_MAX_AUTO_EXCLUDE_GLOBS) break
      }
      return globs.slice(0, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)
    }

    return computeRipgrepRepoExcludeGlobs(rootPath, manifest, platform)
  } catch {
    return []
  }
}

/**
 * Build the `rg` argument vector with mandatory `.repo` exclusion and optional
 * extra auto-exclude globs (without leading `!`).
 */
export function buildRipgrepArgs(
  options: RipgrepBuildArgsOptions,
  extraExcludeGlobs: readonly string[] = []
): string[] {
  const args = [
    '--json',
    '--no-heading',
    '--color', 'never',
    '--max-columns', '500',
    '--max-columns-preview'
  ]

  if (!options.isCaseSensitive) args.push('-i')
  if (options.isWholeWord) args.push('-w')

  if (options.isRegex) {
    args.push('-e', options.query)
  } else {
    args.push('-F', '-e', options.query)
  }

  for (const defaultIgnore of RIPGREP_DEFAULT_IGNORE_GLOBS) {
    args.push('--glob', `!${defaultIgnore}`)
  }

  if (extraExcludeGlobs.length > 0) {
    const seen = new Set<string>(RIPGREP_DEFAULT_IGNORE_GLOBS)
    let added = 0
    for (const raw of extraExcludeGlobs) {
      if (added >= RIPGREP_MAX_AUTO_EXCLUDE_GLOBS) break
      const trimmed = raw.trim().replace(/^!+/, '')
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      args.push('--glob', `!${trimmed}`)
      added += 1
    }
  }

  if (options.includeGlob) {
    for (const glob of options.includeGlob.split(',')) {
      const trimmed = glob.trim()
      if (trimmed) args.push('--glob', trimmed)
    }
  }

  if (options.excludeGlob) {
    for (const glob of options.excludeGlob.split(',')) {
      const trimmed = glob.trim()
      if (trimmed) args.push('--glob', `!${trimmed}`)
    }
  }

  args.push('--max-count', '200')
  args.push('.')
  return args
}

/**
 * Trim and collapse multi-line ripgrep stderr into a concise single-line user
 * error message.
 */
export function formatRipgrepStderr(stderr: string, maxLen = 300): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const joined = lines.slice(0, 3).join(' | ')
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 3)}...` : joined
}

/**
 * Classify whether a finished ripgrep run should report an error instead of
 * silently showing "No matches found".
 *
 * - Normal user cancellation or max-results truncation: `undefined` (no error).
 * - Execution timeout: concise timeout message.
 * - Spawn error (e.g. `ENOENT` on missing binary or inaccessible share cwd):
 *   spawn error message.
 * - Ripgrep exit code >= 2 (e.g. invalid regex, inaccessible directory): stderr
 *   message or exit-code fallback.
 * - Ripgrep exit code 1 (no matches) WITH non-empty stderr (e.g. permission
 *   denied / SMB I/O errors across the search root): stderr message.
 * - Ripgrep exit code 0 or exit code 1 with empty stderr: `undefined`.
 */
export function classifyRipgrepExitError(input: RipgrepExitErrorInput): string | undefined {
  if (input.userCancelled || input.limitReached) return undefined

  if (input.timedOut) {
    const seconds = Math.max(1, Math.round(input.timeoutMs / 1000))
    return `Search timed out after ${seconds}s`
  }

  if (input.spawnError && input.spawnError.trim()) {
    return input.spawnError.trim()
  }

  const formattedStderr = formatRipgrepStderr(input.stderr)

  if (typeof input.code === 'number' && input.code >= 2) {
    return formattedStderr || `Search failed (exit code ${input.code})`
  }

  if (input.matchCount === 0 && formattedStderr) {
    return formattedStderr
  }

  return undefined
}
