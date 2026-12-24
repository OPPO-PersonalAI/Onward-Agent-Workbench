/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worker-thread-safe Windows remote-drive `.repo/manifest.xml` `<linkfile>`
 * resolver and cross-repo exclude lookup (Option 1A + nested `<project>` and
 * cross-repo `<linkfile>` status/watcher exclusion).
 *
 * Design invariants:
 *   - Strictly gated to `process.platform === 'win32'` AND
 *     `isRemoteNetworkPath(targetPath)` (unless explicitly overridden in unit
 *     tests), covering direct UNC, mapped SMB drives, and non-UNC
 *     `DRIVE_REMOTE` providers (SSHFS-Win, WebDAV, VirtualBox, Parallels, Dokan).
 *     Local NTFS, local `subst` drives, macOS, and Linux return `null`/`[]`
 *     immediately with zero extra filesystem syscalls.
 *   - 100% read-only: NEVER writes to the workspace, `.gitignore`, or Git config.
 *   - Worker-thread safe: imports ONLY Node built-ins (`fs`), pure
 *     `../shared/repo-manifest-linkfile.ts`, and `./git-smb-compat.ts`.
 *     Zero Electron, `child_process`, or `git-utils` imports.
 *   - Bounded caches with transient-error resilience:
 *       1. Directory -> `workspaceRoot | null` lookup cache (TTL 60 s normal,
 *          3 s on transient SMB I/O error so reconnects recover promptly,
 *          cap 512). Never erases a previously known positive workspace root on
 *          transient I/O hiccups.
 *       2. Parsed manifest linkfile + project cache per `workspaceRoot`
 *          (cap 64), keyed by `mtimeNs:size` signature across
 *          `.repo/manifest.xml` AND every included manifest file so any
 *          `repo sync` manifest update invalidates cleanly.
 */

import { promises as fs } from 'fs'
import {
  getCrossRepoExcludesForRepo,
  getCrossRepoExcludeSpecs,
  joinManifestBasePath,
  loadRepoManifestLinkfilesAsync,
  normalizeManifestFsPath,
  resolveRepoManifestLinkfilePath,
  type RepoCrossExcludeSpec,
  type RepoManifestLinkfile,
  type RepoManifestProject
} from '../shared/repo-manifest-linkfile.ts'
import { isRemoteNetworkPath } from './git-smb-compat.ts'

const WORKSPACE_CACHE_MAX_ENTRIES = 512
export const WORKSPACE_CACHE_TTL_MS = 60_000
export const WORKSPACE_TRANSIENT_ERROR_TTL_MS = 3_000
const MANIFEST_CACHE_MAX_ENTRIES = 64
const MAX_WALK_DEPTH = 64
const MAX_MANIFEST_FILE_BYTES = 4 * 1024 * 1024
const EXCLUDE_STAT_BATCH_SIZE = 16

const TRANSIENT_IO_ERROR_CODES = new Set([
  'EIO',
  'ETIMEDOUT',
  'UNKNOWN',
  'EBUSY',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNRESET',
  'EAGAIN',
  'ENXIO'
])

interface WorkspaceLookupCacheEntry {
  workspaceRoot: string | null
  at: number
  ttlMs: number
}

interface ManifestCacheEntry {
  signature: string
  includedFiles: string[]
  linkfiles: RepoManifestLinkfile[]
  projects: RepoManifestProject[]
}

const workspaceLookupCache = new Map<string, WorkspaceLookupCacheEntry>()
const manifestCache = new Map<string, ManifestCacheEntry>()

export interface WindowsSmbRepoLinkfileOptions {
  platform?: NodeJS.Platform
  /** Test-only override for Windows remote/SMB path check. */
  isSmbPath?: (targetPath: string) => boolean
  /** Test-only clock override. */
  now?: () => number
  /** Skip module caches (useful in deterministic tests). */
  bypassCache?: boolean
  /**
   * Test-only opt-in to exercise module caches even when `isSmbPath`,
   * `platform`, or `now` overrides are supplied. Callers should clear caches in
   * `try / finally`.
   */
  useCacheInTest?: boolean
  /** Test-only override for `fs.stat` when testing transient SMB I/O errors. */
  statFileFn?: (filePath: string) => Promise<{ isFile(): boolean; isDirectory(): boolean; mtimeNs: bigint; size: bigint }>
}

export interface WindowsSmbRepoLinkfileResolution {
  remappedPath: string
  workspaceRoot: string
  linkfile: RepoManifestLinkfile
  remainingSubpath: string
}

export interface WindowsSmbRepoManifestData {
  workspaceRoot: string
  linkfiles: RepoManifestLinkfile[]
  projects: RepoManifestProject[]
}

function toCacheKey(normalizedPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
}

function getParentDir(normalizedPath: string, platform: NodeJS.Platform): string | null {
  if (!normalizedPath) return null
  if (platform === 'win32') {
    if (normalizedPath.startsWith('//')) {
      const parts = normalizedPath.slice(2).split('/').filter(Boolean)
      if (parts.length <= 2) return null
      return `//${parts.slice(0, -1).join('/')}`
    }
    if (/^[A-Za-z]:\/$/.test(normalizedPath)) return null
    const idx = normalizedPath.lastIndexOf('/')
    if (idx < 0) return null
    const parent = normalizedPath.slice(0, idx)
    return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent || null
  }
  if (normalizedPath === '/') return null
  const idx = normalizedPath.lastIndexOf('/')
  if (idx <= 0) return '/'
  return normalizedPath.slice(0, idx)
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function isTransientIoError(error: unknown, treatEnoentAsTransient = false): boolean {
  if (!error || typeof error !== 'object') return true
  const code = (error as NodeJS.ErrnoException).code
  if (typeof code !== 'string' || !code) return true
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return treatEnoentAsTransient
  }
  return TRANSIENT_IO_ERROR_CODES.has(code)
}

type StatSignatureOutcome =
  | { ok: true; signature: string }
  | { ok: false; transientError: boolean }

async function statSmallFileSignatureDetailed(
  filePath: string,
  statFn?: WindowsSmbRepoLinkfileOptions['statFileFn']
): Promise<StatSignatureOutcome> {
  try {
    const st = statFn ? await statFn(filePath) : await fs.stat(filePath, { bigint: true })
    if (!st.isFile() || st.size > BigInt(MAX_MANIFEST_FILE_BYTES)) {
      return { ok: false, transientError: false }
    }
    return { ok: true, signature: `${st.mtimeNs}:${st.size}` }
  } catch (error) {
    return { ok: false, transientError: isTransientIoError(error, false) }
  }
}

async function readSmallUtf8(filePath: string): Promise<string | null> {
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile() || st.size > MAX_MANIFEST_FILE_BYTES) return null
    return await fs.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function pathExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath)
    return true
  } catch {
    return false
  }
}

async function isNativePosixSymlink(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.lstat(targetPath)
    return st.isSymbolicLink()
  } catch {
    return false
  }
}

async function statEntryKind(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<'dir' | 'file' | 'symlink' | null> {
  try {
    if (platform !== 'win32') {
      const lst = await fs.lstat(targetPath)
      if (lst.isSymbolicLink()) return 'symlink'
    }
    const st = await fs.stat(targetPath)
    if (st.isDirectory()) return 'dir'
    if (st.isFile()) return 'file'
    return null
  } catch {
    return null
  }
}

async function computeFilesSignature(
  files: readonly string[],
  statFn?: WindowsSmbRepoLinkfileOptions['statFileFn']
): Promise<{ ok: true; signature: string } | { ok: false; transientError: boolean }> {
  if (files.length === 0) return { ok: false, transientError: false }
  const outcomes = await Promise.all(
    files.map((filePath) => statSmallFileSignatureDetailed(filePath, statFn))
  )
  let transientError = false
  const tokens: string[] = []
  for (let idx = 0; idx < outcomes.length; idx += 1) {
    const outcome = outcomes[idx]
    if (!outcome.ok) {
      if (outcome.transientError) transientError = true
      return { ok: false, transientError }
    }
    tokens.push(`${files[idx]}=${outcome.signature}`)
  }
  return { ok: true, signature: tokens.join('\0') }
}

async function findRepoWorkspaceRoot(
  startPath: string,
  platform: NodeJS.Platform,
  nowMs: number,
  useCache: boolean,
  statFn?: WindowsSmbRepoLinkfileOptions['statFileFn']
): Promise<string | null> {
  const normStart = normalizeManifestFsPath(startPath, platform)
  if (!normStart) return null
  const startKey = toCacheKey(normStart, platform)

  if (useCache) {
    const cached = workspaceLookupCache.get(startKey)
    if (cached && nowMs - cached.at < cached.ttlMs) {
      if (cached.workspaceRoot === null) return null
      // Verify the cached workspace's `.repo/manifest.xml` still exists.
      const manifestPath = joinManifestBasePath(cached.workspaceRoot, '.repo/manifest.xml', platform)
      const check = await statSmallFileSignatureDetailed(manifestPath, statFn)
      if (check.ok) {
        return cached.workspaceRoot
      }
      if (check.transientError) {
        // Transient SMB hiccup — keep the known positive workspace root instead
        // of poisoning the cache with `null` for 60s.
        return cached.workspaceRoot
      }
      workspaceLookupCache.delete(startKey)
    }
  }

  // Probe whether `startPath` itself is transiently unreachable (e.g. SMB share
  // temporarily disconnected: `ENOENT`/`EIO`/`ETIMEDOUT`/`UNKNOWN`/`EBUSY`).
  let sawTransientError = false
  try {
    if (statFn) {
      await statFn(normStart)
    } else {
      await fs.stat(normStart)
    }
  } catch (error) {
    if (isTransientIoError(error, true)) {
      sawTransientError = true
    }
  }

  const visitedKeys: string[] = []
  let current: string | null = normStart
  let foundRoot: string | null = null

  for (let depth = 0; depth < MAX_WALK_DEPTH && current; depth += 1) {
    const key = toCacheKey(current, platform)
    if (useCache) {
      const cached = workspaceLookupCache.get(key)
      if (cached && nowMs - cached.at < cached.ttlMs) {
        if (cached.workspaceRoot === null) {
          foundRoot = null
          break
        }
        const manifestPath = joinManifestBasePath(cached.workspaceRoot, '.repo/manifest.xml', platform)
        const check = await statSmallFileSignatureDetailed(manifestPath, statFn)
        if (check.ok || check.transientError) {
          foundRoot = cached.workspaceRoot
          break
        }
        workspaceLookupCache.delete(key)
      }
    }

    visitedKeys.push(key)
    const manifestPath = joinManifestBasePath(current, '.repo/manifest.xml', platform)
    const manifestStat = await statSmallFileSignatureDetailed(manifestPath, statFn)
    if (manifestStat.ok) {
      foundRoot = current
      break
    }
    if (manifestStat.transientError) {
      sawTransientError = true
    }

    const parent = getParentDir(current, platform)
    if (!parent || toCacheKey(parent, platform) === key) break
    current = parent
  }

  if (useCache) {
    const ttlMs =
      foundRoot === null && sawTransientError
        ? WORKSPACE_TRANSIENT_ERROR_TTL_MS
        : WORKSPACE_CACHE_TTL_MS
    for (const key of visitedKeys) {
      // Never erase a previously known positive workspace root when a transient
      // I/O error prevented confirming it.
      if (foundRoot === null && sawTransientError) {
        const prev = workspaceLookupCache.get(key)
        if (prev && prev.workspaceRoot !== null) {
          continue
        }
      }
      setBoundedMap(
        workspaceLookupCache,
        key,
        { workspaceRoot: foundRoot, at: nowMs, ttlMs },
        WORKSPACE_CACHE_MAX_ENTRIES
      )
    }
  }

  return foundRoot
}

async function getManifestDataForWorkspace(
  workspaceRoot: string,
  platform: NodeJS.Platform,
  useCache: boolean,
  statFn?: WindowsSmbRepoLinkfileOptions['statFileFn']
): Promise<{ linkfiles: RepoManifestLinkfile[]; projects: RepoManifestProject[] }> {
  const wsKey = toCacheKey(workspaceRoot, platform)
  if (useCache) {
    const cached = manifestCache.get(wsKey)
    if (cached) {
      const currentSig = await computeFilesSignature(cached.includedFiles, statFn)
      if (currentSig.ok && currentSig.signature === cached.signature) {
        return { linkfiles: cached.linkfiles, projects: cached.projects }
      }
      if (!currentSig.ok && currentSig.transientError) {
        // Transient SMB error while validating an already-parsed manifest:
        // reuse the last valid snapshot instead of dropping excludes to `[]`.
        return { linkfiles: cached.linkfiles, projects: cached.projects }
      }
      manifestCache.delete(wsKey)
    }
  }

  const entryFile = joinManifestBasePath(workspaceRoot, '.repo/manifest.xml', platform)
  const manifestsDir = joinManifestBasePath(workspaceRoot, '.repo/manifests', platform)
  const loaded = await loadRepoManifestLinkfilesAsync({
    entryFile,
    manifestsDir,
    readText: readSmallUtf8,
    platform
  })

  if (useCache && loaded.includedFiles.length > 0) {
    const sigRes = await computeFilesSignature(loaded.includedFiles, statFn)
    if (sigRes.ok) {
      setBoundedMap(
        manifestCache,
        wsKey,
        {
          signature: sigRes.signature,
          includedFiles: loaded.includedFiles,
          linkfiles: loaded.linkfiles,
          projects: loaded.projects
        },
        MANIFEST_CACHE_MAX_ENTRIES
      )
    }
  }

  return { linkfiles: loaded.linkfiles, projects: loaded.projects }
}

function shouldRunWindowsSmbLinkfileLookup(
  targetPath: string | null | undefined,
  options: WindowsSmbRepoLinkfileOptions
): { allowed: boolean; platform: NodeJS.Platform } {
  const platform = options.platform ?? process.platform
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
    return { allowed: false, platform }
  }
  const smbCheck =
    options.isSmbPath ?? ((p: string) => isRemoteNetworkPath(p, { platform }))
  if (!smbCheck(targetPath)) {
    return { allowed: false, platform }
  }
  return { allowed: true, platform }
}

function shouldUseCache(options: WindowsSmbRepoLinkfileOptions): boolean {
  if (options.bypassCache) return false
  if (options.useCacheInTest === true) return true
  const samePlatform = !options.platform || options.platform === process.platform
  return !options.isSmbPath && samePlatform && !options.statFileFn
}

/**
 * On Windows remote/SMB paths ONLY, load the enclosing `.repo/manifest.xml`
 * workspace root, parsed `<linkfile>`s, and parsed `<project>`s (read-only).
 * Returns `null` on non-`win32`, local drives, or non-`repo` paths.
 */
export async function getWindowsSmbRepoManifestData(
  targetPath: string | null | undefined,
  options: WindowsSmbRepoLinkfileOptions = {}
): Promise<WindowsSmbRepoManifestData | null> {
  const gate = shouldRunWindowsSmbLinkfileLookup(targetPath, options)
  if (!gate.allowed || !targetPath) return null

  const useCache = shouldUseCache(options)
  const nowMs = options.now ? options.now() : Date.now()

  const workspaceRoot = await findRepoWorkspaceRoot(
    targetPath,
    gate.platform,
    nowMs,
    useCache,
    options.statFileFn
  )
  if (!workspaceRoot) return null

  const data = await getManifestDataForWorkspace(
    workspaceRoot,
    gate.platform,
    useCache,
    options.statFileFn
  )
  return {
    workspaceRoot,
    linkfiles: data.linkfiles,
    projects: data.projects
  }
}

/**
 * On Windows remote/SMB paths ONLY, resolve `cwd` (directory OR single file)
 * through `.repo/manifest.xml` `<linkfile>` mappings (read-only) and verify the
 * remapped target exists on disk before returning it.
 *
 * Returns `null` immediately (0 extra FS calls) on macOS, Linux, local NTFS,
 * and local `subst` drives.
 */
export async function resolveWindowsSmbRepoLinkfileTarget(
  cwd: string | null | undefined,
  options: WindowsSmbRepoLinkfileOptions = {}
): Promise<WindowsSmbRepoLinkfileResolution | null> {
  const manifest = await getWindowsSmbRepoManifestData(cwd, options)
  if (!manifest || !cwd || manifest.linkfiles.length === 0) return null

  const platform = options.platform ?? process.platform
  const resolved = resolveRepoManifestLinkfilePath(
    cwd,
    manifest.workspaceRoot,
    manifest.linkfiles,
    platform
  )
  if (!resolved) return null

  // On POSIX remote mounts that preserve native symlinks (e.g. NFS / SSHFS),
  // let the OS/realpath resolve the symlink directly. Only remap when Samba
  // dereferenced the `<linkfile>` into a plain file or directory.
  if (platform !== 'win32') {
    const destPath = joinManifestBasePath(manifest.workspaceRoot, resolved.linkfile.dest, platform)
    if (await isNativePosixSymlink(destPath)) {
      return null
    }
  }

  if (!(await pathExistsOnDisk(resolved.targetPath))) {
    return null
  }

  return {
    remappedPath: resolved.targetPath,
    workspaceRoot: resolved.workspaceRoot,
    linkfile: resolved.linkfile,
    remainingSubpath: resolved.remainingSubpath
  }
}

/**
 * On remote/SMB repositories (Windows UNC/mapped SMB, macOS `smbfs`, Linux
 * `cifs`/`smb3`), return minimal repo-relative POSIX paths for BOTH cross-repo
 * dereferenced `<linkfile>` destinations AND nested child `<project>`
 * repositories strictly inside `repoRoot` so read-only `git status` and
 * `git diff` can exclude them without writing to `.gitignore` or
 * `.git/info/exclude`.
 *
 * Returns `[]` immediately on local disks. On POSIX remote mounts that keep
 * native symlinks (e.g. NFS/SSHFS), symlink `<linkfile>` entries are skipped so
 * Git tracks them natively.
 */
export async function getWindowsSmbRepoCrossLinkfileExcludes(
  repoRoot: string | null | undefined,
  options: WindowsSmbRepoLinkfileOptions = {}
): Promise<string[]> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const manifest = await getWindowsSmbRepoManifestData(repoRoot, options)
    if (!manifest || !repoRoot) return []
    if (manifest.linkfiles.length === 0 && manifest.projects.length === 0) return []
    return getCrossRepoExcludesForRepo(repoRoot, manifest.workspaceRoot, manifest, platform)
  }
  const specs = await getWindowsSmbRepoCrossExcludeSpecs(repoRoot, options)
  return specs.map((spec) => spec.relPath)
}

/**
 * Structured variant of {@link getWindowsSmbRepoCrossLinkfileExcludes} that
 * classifies each excluded entry as `kind: 'file' | 'dir'` (nested `<project>`
 * entries are always `'dir'`; cross-repo `<linkfile>` entries are stat'd in
 * bounded parallel batches) so file watchers can emit exact ignore patterns
 * (`${rel}` for file linkfiles vs `${rel}/**` for directory linkfiles / nested
 * projects).
 */
export async function getWindowsSmbRepoCrossExcludeSpecs(
  repoRoot: string | null | undefined,
  options: WindowsSmbRepoLinkfileOptions = {}
): Promise<RepoCrossExcludeSpec[]> {
  const manifest = await getWindowsSmbRepoManifestData(repoRoot, options)
  if (!manifest || !repoRoot) return []
  if (manifest.linkfiles.length === 0 && manifest.projects.length === 0) return []

  const platform = options.platform ?? process.platform
  const baseSpecs = getCrossRepoExcludeSpecs(repoRoot, manifest.workspaceRoot, manifest, platform)
  if (baseSpecs.length === 0) return []

  const linkfileSpecs = baseSpecs.filter((spec) => spec.source === 'linkfile' && spec.kind === 'unknown')
  if (linkfileSpecs.length === 0) return baseSpecs

  const kindByRel = new Map<string, 'dir' | 'file'>()
  const nativeSymlinkRels = new Set<string>()
  const normRepoRoot = normalizeManifestFsPath(repoRoot, platform)
  for (let i = 0; i < linkfileSpecs.length; i += EXCLUDE_STAT_BATCH_SIZE) {
    const batch = linkfileSpecs.slice(i, i + EXCLUDE_STAT_BATCH_SIZE)
    const kinds = await Promise.all(
      batch.map((spec) => statEntryKind(joinManifestBasePath(normRepoRoot, spec.relPath, platform), platform))
    )
    for (let j = 0; j < batch.length; j += 1) {
      const k = kinds[j]
      if (k === 'symlink') {
        nativeSymlinkRels.add(batch[j].relPath)
      } else if (k) {
        kindByRel.set(batch[j].relPath, k)
      }
    }
  }

  const allSpecs = getCrossRepoExcludeSpecs(repoRoot, manifest.workspaceRoot, manifest, platform, kindByRel)
  if (nativeSymlinkRels.size === 0) return allSpecs
  return allSpecs.filter((spec) => !(spec.source === 'linkfile' && nativeSymlinkRels.has(spec.relPath)))
}

/** Clear module caches (primarily for deterministic unit tests). */
export function clearWindowsSmbRepoLinkfileCache(): void {
  workspaceLookupCache.clear()
  manifestCache.clear()
}
