/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure-filesystem Git repository discovery (`discoverGitRepoFs`).
 *
 * Replaces short-lived `git rev-parse --is-inside-work-tree --show-toplevel
 * --git-dir` process spawns on the common read-only path (cold attach,
 * focus-resync, `getGitRepoMeta`) with an upward filesystem walk over `.git`
 * directories, `gitdir:` gitfiles (linked worktrees & absorbed submodules),
 * and `commondir` pointers.
 *
 * Design invariants:
 *   1. Worker-thread safe: imports ONLY Node built-ins (`fs`, `path`). Zero
 *      Electron, `child_process`, or `git-utils` imports.
 *   2. Exact behavioral parity with `git rev-parse`:
 *        - Regular repos & nested subdirs -> `isRepo: true`, canonicalized
 *          forward-slash `repoRoot`, `gitDir`, `commonDir`, `isWorktree: false`.
 *        - Linked worktrees (`.git` file + `<gitDir>/commondir`) ->
 *          `isRepo: true`, `isWorktree: true`, `commonDir !== gitDir`.
 *        - Submodules (classic `.git` dir or absorbed `gitdir: .../modules/...`)
 *          -> `isRepo: true`, `isWorktree: false`, `commonDir === gitDir`.
 *        - Non-repo directories -> `ok: true, isRepo: false`.
 *   3. Conservative explicit fallbacks (never guess on exotic layouts):
 *        - `'env-override'` when `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`,
 *          or `GIT_CEILING_DIRECTORIES` is set.
 *        - `'bare'` when `cwd` is inside a bare repository, inside a `.git`
 *          directory itself, or when a non-worktree repo sets `core.bare = true`.
 *        - `'error'` on missing/unreadable `cwd`, permission errors during walk,
 *          malformed `.git` / `commondir` files, dangling targets, or explicit
 *          `core.worktree` overrides.
 */

import { promises as fs, realpath as fsRealpathCallback } from 'fs'
import { posix, win32 } from 'path'
import { promisify } from 'util'
import { resolveWindowsSmbRepoLinkfileTarget } from './git-smb-repo-linkfile.ts'

const realpathCallbackAsync = promisify(fsRealpathCallback)

/** Maximum parent-directory hops to guard against pathological path/symlink loops. */
const MAX_WALK_DEPTH = 256

/** Safety cap for reading `.git`, `commondir`, `HEAD`, and `config` metadata files. */
const MAX_GIT_META_FILE_BYTES = 256 * 1024

/** Environment variables that alter Git repository discovery semantics. */
export const GIT_DISCOVERY_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES'
] as const

export type GitRepoDiscoverFallbackReason = 'env-override' | 'bare' | 'error'

export type GitRepoDiscoverResult =
  | {
      ok: true
      isRepo: true
      /** Canonical forward-slash path to the working-tree root. */
      repoRoot: string
      /** Canonical forward-slash path to the repository/worktree gitDir. */
      gitDir: string
      /** Canonical forward-slash path to the shared common gitDir. */
      commonDir: string
      /** True when this worktree uses a separate `commondir` (linked worktree). */
      isWorktree: boolean
      isInsideGitDir: false
      dotGitKind: 'dir' | 'file'
      /** Populated ONLY on win32 SMB when `.repo/manifest.xml` `<linkfile>` remapped `cwd`. */
      smbLinkfileRemap?: {
        remappedPath: string
        projectPath: string
        remainingSubpath: string
      }
    }
  | {
      ok: true
      isRepo: false
      repoRoot: null
      gitDir: null
      commonDir: null
      isWorktree: false
      isInsideGitDir: false
    }
  | {
      ok: false
      fallback: GitRepoDiscoverFallbackReason
      detail: string
      repoRoot: null
      gitDir: string | null
      commonDir: string | null
      isWorktree: boolean
      isInsideGitDir: boolean
    }

export interface DiscoverGitRepoFsOptions {
  /** Override `process.env` (for deterministic testing / worker env injection). */
  env?: NodeJS.ProcessEnv
  /** Override `process.platform` (for unit testing path rules). */
  platform?: NodeJS.Platform
  /** Override async `realpath` implementation (for deterministic testing). */
  realpathFn?: (targetPath: string) => Promise<string>
  /** Override Windows SMB `.repo/manifest.xml` linkfile resolver (for testing). */
  resolveSmbLinkfileFn?: typeof resolveWindowsSmbRepoLinkfileTarget
}

// ---------------------------------------------------------------------------
// Pure cross-platform path & metadata helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Normalize a filesystem path to forward slashes matching Git's `--show-toplevel`
 * / `--git-dir` convention while preserving POSIX root `/`, Windows drive
 * roots (`C:/`), and Windows UNC share roots (`//server/share`).
 */
export function normalizeGitFsPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  let replaced = rawPath.replace(/\\/g, '/')
  if (!replaced) return ''

  if (platform === 'win32') {
    // Strip Win32 extended-length UNC prefix (`\\?\UNC\host\share\...` or
    // `//?/UNC/host/share/...`) so `discoverGitRepoFs` never returns
    // `//?/UNC/...` in `repoRoot` / `gitDir` / `commonDir` (C14 fix).
    const extUncMatch = /^\/\/\?\/UNC\/(.+)$/i.exec(replaced)
    if (extUncMatch) {
      replaced = `//${extUncMatch[1]}`
    } else {
      const extDriveMatch = /^\/\/\?\/([A-Za-z]:(?:\/.*)?)$/.exec(replaced)
      if (extDriveMatch) {
        replaced = extDriveMatch[1]
      }
    }
  }

  // UNC path: `//server/share/...` (only treat leading `//` as UNC on win32 or
  // when explicitly structured as `//host/share`).
  const isUnc = platform === 'win32' && replaced.startsWith('//')
  if (isUnc) {
    const rest = replaced.slice(2).replace(/\/{2,}/g, '/').replace(/\/+$/, '')
    return `//${rest}`
  }

  let normalized = replaced.replace(/\/{2,}/g, '/')
  if (platform === 'win32') {
    // Keep drive root `C:/` intact; strip trailing slashes from everything else.
    if (/^[A-Za-z]:\/+$/.test(normalized)) {
      return `${normalized.slice(0, 2)}/`
    }
    if (/^[A-Za-z]:$/.test(normalized)) {
      return `${normalized}/`
    }
  }

  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

/**
 * Return the parent directory of a normalized path, or `null` when already at
 * the filesystem root (`/`, `C:/`, or UNC share root `//server/share`).
 */
export function getParentDirPath(
  normalizedPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const current = normalizeGitFsPath(normalizedPath, platform)
  if (!current) return null

  if (platform === 'win32') {
    // UNC path: `//server/share` is the mount root — never ascend to `//server`.
    if (current.startsWith('//')) {
      const parts = current.slice(2).split('/').filter(Boolean)
      if (parts.length <= 2) return null
      return `//${parts.slice(0, -1).join('/')}`
    }
    // Drive root `C:/` has no parent.
    if (/^[A-Za-z]:\/$/.test(current)) return null
    const lastSlash = current.lastIndexOf('/')
    if (lastSlash < 0) return null
    const parent = current.slice(0, lastSlash)
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}/`
    return parent || null
  }

  if (current === '/') return null
  const lastSlash = current.lastIndexOf('/')
  if (lastSlash <= 0) return '/'
  return current.slice(0, lastSlash)
}

/** True when `targetPath` is fully absolute on the given platform. */
export function isAbsoluteGitPath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!targetPath) return false
  if (platform === 'win32') {
    return (
      /^[A-Za-z]:[\\/]/.test(targetPath) ||
      /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(targetPath)
    )
  }
  return targetPath.startsWith('/')
}

/**
 * Resolve a relative or absolute path read from a `.git` gitfile or `commondir`
 * file against `baseDir`, returning a normalized forward-slash path.
 */
export function resolveGitRelativePath(
  baseDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const winBase = baseDir.replace(/\//g, '\\')
    const winTarget = targetPath.replace(/\//g, '\\')
    const resolved = isAbsoluteGitPath(targetPath, 'win32')
      ? win32.normalize(winTarget)
      : win32.resolve(winBase, winTarget)
    return normalizeGitFsPath(resolved, 'win32')
  }
  const resolved = isAbsoluteGitPath(targetPath, platform)
    ? posix.normalize(targetPath)
    : posix.resolve(baseDir, targetPath)
  return normalizeGitFsPath(resolved, platform)
}

/** Join a normalized directory path with a child segment safely across platforms. */
export function joinGitFsPath(
  dirPath: string,
  child: string,
  platform: NodeJS.Platform = process.platform
): string {
  const base = normalizeGitFsPath(dirPath, platform)
  if (!base) return child
  if (base === '/' || (platform === 'win32' && /^[A-Za-z]:\/$/.test(base))) {
    return `${base}${child}`
  }
  return `${base}/${child}`
}

/**
 * Parse a `.git` gitfile (`gitdir: <path>`). Returns the raw target path or
 * `null` when malformed or empty.
 */
export function parseGitdirFileContent(content: string): string | null {
  if (!content) return null
  const stripped = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  const firstLine = stripped.split(/\r?\n/, 1)[0] ?? ''
  const match = /^gitdir:[ \t]*(.+)$/.exec(firstLine)
  if (!match) return null
  const target = match[1].trim()
  if (!target || target.includes('\0')) return null
  return target
}

/**
 * Check whether any Git discovery environment override is set. Returns the
 * first matching environment variable name, or `null` when none is set.
 */
export function detectGitEnvOverride(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32') {
    const lowerMap = new Map<string, string>()
    for (const key of Object.keys(env)) {
      lowerMap.set(key.toLowerCase(), key)
    }
    for (const name of GIT_DISCOVERY_ENV_VARS) {
      const actualKey = lowerMap.get(name.toLowerCase())
      if (actualKey) {
        const val = env[actualKey]
        if (typeof val === 'string' && val.trim().length > 0) return name
      }
    }
    return null
  }
  for (const name of GIT_DISCOVERY_ENV_VARS) {
    const val = env[name]
    if (typeof val === 'string' && val.trim().length > 0) return name
  }
  return null
}

/**
 * Validate whether a `<gitDir>/HEAD` file payload looks like a legitimate Git
 * HEAD reference (`ref: ...` or 40/64-hex OID).
 */
export function isValidGitHeadContent(content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('ref:')) {
    return trimmed.slice(4).trim().length > 0
  }
  return /^[0-9a-fA-F]{40}$/.test(trimmed) || /^[0-9a-fA-F]{64}$/.test(trimmed)
}

/**
 * Parse `[core]` `bare` and `worktree` settings from a Git config file.
 * Conservative parser: only inspects the `[core]` section (ignoring
 * subsections like `[core "foo"]` and `#`/`;` comments). Last entry wins.
 */
export function parseCoreDiscoveryConfig(configContent: string): {
  bare: boolean
  coreWorktree: string | null
} {
  let inCore = false
  let bare = false
  let coreWorktree: string | null = null

  for (const rawLine of configContent.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const sectionMatch = /^\[([^\]]+)\]/.exec(line)
      if (sectionMatch) {
        const header = sectionMatch[1].trim()
        inCore = header.toLowerCase() === 'core'
      } else {
        inCore = false
      }
      continue
    }
    if (!inCore) continue

    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim().toLowerCase()
    // Strip unquoted trailing inline comment (`#` or `;`).
    let val = line.slice(eqIdx + 1).trim()
    if (!val.startsWith('"')) {
      const commentIdx = val.search(/[;#]/)
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim()
    } else if (val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\"/g, '"')
    }

    if (key === 'bare') {
      const low = val.toLowerCase()
      if (low === 'true' || low === 'yes' || low === 'on' || low === '1') {
        bare = true
      } else if (low === 'false' || low === 'no' || low === 'off' || low === '0') {
        bare = false
      }
    } else if (key === 'worktree') {
      coreWorktree = val.length > 0 ? val : null
    }
  }

  return { bare, coreWorktree }
}

function comparePathsEqual(a: string, b: string, platform: NodeJS.Platform): boolean {
  const na = normalizeGitFsPath(a, platform)
  const nb = normalizeGitFsPath(b, platform)
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

// ---------------------------------------------------------------------------
// Async filesystem helpers
// ---------------------------------------------------------------------------

function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function formatFsError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Resolves symlinks/junctions while preserving Windows mapped/subst drive
 * letters (`Z:\...`). On `win32`, `fs.promises.realpath` invokes native
 * `GetFinalPathNameByHandleW`, which rewrites mapped network drives to UNC
 * paths (`\\server\share\...`) and splits identity from `fs.realpathSync` and
 * `git rev-parse --show-toplevel` (both preserve `Z:\...`). Node's JS
 * component-walk `fs.realpath` (callback API) resolves junctions/symlinks
 * without rewriting mapped drive letters.
 */
export async function realpathPreservingWindowsDrive(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  if (platform === 'win32') {
    return await realpathCallbackAsync(targetPath)
  }
  return await fs.realpath(targetPath)
}

async function safeRealpath(
  targetPath: string,
  platform: NodeJS.Platform,
  realpathFn?: (targetPath: string) => Promise<string>
): Promise<string> {
  try {
    const real = realpathFn
      ? await realpathFn(targetPath)
      : await realpathPreservingWindowsDrive(targetPath, platform)
    return normalizeGitFsPath(real, platform)
  } catch {
    const abs = platform === 'win32' ? win32.resolve(targetPath) : posix.resolve(targetPath)
    return normalizeGitFsPath(abs, platform)
  }
}

async function readSmallUtf8File(filePath: string): Promise<string | null> {
  const st = await fs.stat(filePath)
  if (!st.isFile() || st.size > MAX_GIT_META_FILE_BYTES) {
    return null
  }
  return await fs.readFile(filePath, 'utf8')
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(targetPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve `<gitDir>/commondir` if present; otherwise returns `gitDir`.
 * Returns `null` if a `commondir` file exists but is unreadable, malformed,
 * or points to a non-existent directory.
 */
async function resolveCommonDirStrict(
  gitDir: string,
  platform: NodeJS.Platform,
  realpathFn?: (targetPath: string) => Promise<string>
): Promise<{ ok: true; commonDir: string; hadCommonDirFile: boolean } | { ok: false; detail: string }> {
  const commonDirFile = joinGitFsPath(gitDir, 'commondir', platform)
  let raw: string
  try {
    const st = await fs.stat(commonDirFile)
    if (!st.isFile() || st.size > MAX_GIT_META_FILE_BYTES) {
      return { ok: false, detail: 'invalid commondir metadata file' }
    }
    raw = (await fs.readFile(commonDirFile, 'utf8')).trim()
  } catch (error) {
    if (isNotFoundError(error)) {
      return { ok: true, commonDir: gitDir, hadCommonDirFile: false }
    }
    return { ok: false, detail: `failed to read commondir: ${formatFsError(error)}` }
  }

  if (!raw || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) {
    return { ok: false, detail: 'malformed commondir content' }
  }

  const resolved = resolveGitRelativePath(gitDir, raw, platform)
  if (!(await isDirectoryPath(resolved))) {
    return { ok: false, detail: `commondir target is not a directory: ${resolved}` }
  }
  const canonical = await safeRealpath(resolved, platform, realpathFn)
  return { ok: true, commonDir: canonical, hadCommonDirFile: true }
}

/**
 * Determine whether `candidateDir` is a valid Git directory (matching Git's
 * `is_git_directory` check: valid `HEAD` file plus either `objects` + (`refs`
 * or `reftable`), or a valid `commondir` pointing to a dir with `objects`).
 */
async function isValidGitDirectory(
  candidateDir: string,
  platform: NodeJS.Platform,
  realpathFn?: (targetPath: string) => Promise<string>
): Promise<boolean> {
  const headPath = joinGitFsPath(candidateDir, 'HEAD', platform)
  let headContent: string | null
  try {
    headContent = await readSmallUtf8File(headPath)
  } catch {
    return false
  }
  if (!headContent || !isValidGitHeadContent(headContent)) {
    return false
  }

  const objectsDir = joinGitFsPath(candidateDir, 'objects', platform)
  if (await isDirectoryPath(objectsDir)) {
    const refsDir = joinGitFsPath(candidateDir, 'refs', platform)
    const reftableDir = joinGitFsPath(candidateDir, 'reftable', platform)
    if ((await isDirectoryPath(refsDir)) || (await isDirectoryPath(reftableDir))) {
      return true
    }
  }

  // Linked worktree gitdir (`<main>/.git/worktrees/<name>`): has HEAD + commondir
  // pointing to the shared `.git` which owns `objects/`.
  const common = await resolveCommonDirStrict(candidateDir, platform, realpathFn)
  if (common.ok && common.hadCommonDirFile) {
    return await isDirectoryPath(joinGitFsPath(common.commonDir, 'objects', platform))
  }

  return false
}

async function readCoreConfig(
  commonDir: string,
  platform: NodeJS.Platform
): Promise<{ bare: boolean; coreWorktree: string | null }> {
  const configPath = joinGitFsPath(commonDir, 'config', platform)
  try {
    const content = await readSmallUtf8File(configPath)
    if (!content) return { bare: false, coreWorktree: null }
    return parseCoreDiscoveryConfig(content)
  } catch {
    return { bare: false, coreWorktree: null }
  }
}

// ---------------------------------------------------------------------------
// Main discovery entry point
// ---------------------------------------------------------------------------

/**
 * Discover the enclosing Git repository for `cwd` purely via filesystem calls
 * (zero `git` process spawns).
 */
export async function discoverGitRepoFs(
  cwd: string,
  options: DiscoverGitRepoFsOptions = {}
): Promise<GitRepoDiscoverResult> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const realpathFn = options.realpathFn

  const envOverride = detectGitEnvOverride(env, platform)
  if (envOverride) {
    return {
      ok: false,
      fallback: 'env-override',
      detail: `${envOverride} is set in environment`,
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    }
  }

  if (!cwd || typeof cwd !== 'string') {
    return {
      ok: false,
      fallback: 'error',
      detail: 'cwd is empty',
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    }
  }

  let cwdStat
  try {
    cwdStat = await fs.stat(cwd)
  } catch (error) {
    return {
      ok: false,
      fallback: 'error',
      detail: `cwd stat failed: ${formatFsError(error)}`,
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    }
  }

  const isInputFile = cwdStat.isFile()
  if (!cwdStat.isDirectory() && !isInputFile) {
    return {
      ok: false,
      fallback: 'error',
      detail: 'cwd is not a directory or regular file',
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    }
  }

  let current = await safeRealpath(cwd, platform, realpathFn)
  if (!current) {
    return {
      ok: false,
      fallback: 'error',
      detail: 'unable to normalize cwd',
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    }
  }

  // Option 1A (cross-platform remote/SMB `.repo/manifest.xml` `<linkfile>`
  // read-only remap): When Samba exposes a Google `repo` Unix symlink
  // (directory OR single file like `source_code/compile.sh`) as a plain entry,
  // walk upward for `.repo/manifest.xml` and remap `current` to the owning
  // project's target BEFORE taking `dirname` (for files) or searching for
  // `.git`. Self-gates on `isRemoteNetworkPath` (plus `!lstat.isSymbolicLink()`
  // on POSIX), so local disks and native NFS/SSHFS symlinks return `null`.
  let smbLinkfileRemap:
    | { remappedPath: string; projectPath: string; remainingSubpath: string }
    | undefined
  const resolveLinkfile = options.resolveSmbLinkfileFn ?? resolveWindowsSmbRepoLinkfileTarget
  const remapped = await resolveLinkfile(current, { platform })
  if (remapped) {
    smbLinkfileRemap = {
      remappedPath: remapped.remappedPath,
      projectPath: remapped.linkfile.projectPath,
      remainingSubpath: remapped.remainingSubpath
    }
    current = await safeRealpath(remapped.remappedPath, platform, realpathFn)
  }

  // C10a fix: if the input (or its remapped linkfile target) is a regular file,
  // start the upward `.git` walk from its parent directory so callers passing a
  // file path never fall through to `git -C <file>` (`ENOENT`).
  if (isInputFile && !(await isDirectoryPath(current))) {
    const parentDir = getParentDirPath(current, platform)
    if (!parentDir) {
      return {
        ok: true,
        isRepo: false,
        repoRoot: null,
        gitDir: null,
        commonDir: null,
        isWorktree: false,
        isInsideGitDir: false
      }
    }
    current = parentDir
  }

  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    // 1. Check `<current>/.git` (file or directory) first — matches Git's own
    //    `setup_git_directory_gently_1` precedence.
    const dotGitPath = joinGitFsPath(current, '.git', platform)
    let dotGitStat: Awaited<ReturnType<typeof fs.stat>> | null = null
    try {
      dotGitStat = await fs.stat(dotGitPath)
    } catch (error) {
      if (!isNotFoundError(error)) {
        return {
          ok: false,
          fallback: 'error',
          detail: `failed to stat ${dotGitPath}: ${formatFsError(error)}`,
          repoRoot: null,
          gitDir: null,
          commonDir: null,
          isWorktree: false,
          isInsideGitDir: false
        }
      }
    }

    if (dotGitStat) {
      let resolvedGitDir: string
      let dotGitKind: 'dir' | 'file'

      if (dotGitStat.isDirectory()) {
        dotGitKind = 'dir'
        if (!(await isValidGitDirectory(dotGitPath, platform, realpathFn))) {
          return {
            ok: false,
            fallback: 'error',
            detail: `${dotGitPath} is not a valid git directory`,
            repoRoot: null,
            gitDir: null,
            commonDir: null,
            isWorktree: false,
            isInsideGitDir: false
          }
        }
        resolvedGitDir = await safeRealpath(dotGitPath, platform, realpathFn)
      } else if (dotGitStat.isFile()) {
        dotGitKind = 'file'
        let rawContent: string | null
        try {
          rawContent = await readSmallUtf8File(dotGitPath)
        } catch (error) {
          return {
            ok: false,
            fallback: 'error',
            detail: `failed to read gitfile ${dotGitPath}: ${formatFsError(error)}`,
            repoRoot: null,
            gitDir: null,
            commonDir: null,
            isWorktree: false,
            isInsideGitDir: false
          }
        }
        if (rawContent === null) {
          return {
            ok: false,
            fallback: 'error',
            detail: `gitfile too large or unreadable: ${dotGitPath}`,
            repoRoot: null,
            gitDir: null,
            commonDir: null,
            isWorktree: false,
            isInsideGitDir: false
          }
        }
        const rawTarget = parseGitdirFileContent(rawContent)
        if (!rawTarget) {
          return {
            ok: false,
            fallback: 'error',
            detail: `malformed gitdir pointer in ${dotGitPath}`,
            repoRoot: null,
            gitDir: null,
            commonDir: null,
            isWorktree: false,
            isInsideGitDir: false
          }
        }
        const targetAbs = resolveGitRelativePath(current, rawTarget, platform)
        if (!(await isValidGitDirectory(targetAbs, platform, realpathFn))) {
          return {
            ok: false,
            fallback: 'error',
            detail: `gitdir target is not a valid git directory: ${targetAbs}`,
            repoRoot: null,
            gitDir: null,
            commonDir: null,
            isWorktree: false,
            isInsideGitDir: false
          }
        }
        resolvedGitDir = await safeRealpath(targetAbs, platform, realpathFn)
      } else {
        return {
          ok: false,
          fallback: 'error',
          detail: `${dotGitPath} is neither a file nor a directory`,
          repoRoot: null,
          gitDir: null,
          commonDir: null,
          isWorktree: false,
          isInsideGitDir: false
        }
      }

      const commonRes = await resolveCommonDirStrict(resolvedGitDir, platform, realpathFn)
      if (!commonRes.ok) {
        return {
          ok: false,
          fallback: 'error',
          detail: commonRes.detail,
          repoRoot: null,
          gitDir: resolvedGitDir,
          commonDir: null,
          isWorktree: false,
          isInsideGitDir: false
        }
      }

      const commonDir = commonRes.commonDir
      const isWorktree =
        commonRes.hadCommonDirFile && !comparePathsEqual(commonDir, resolvedGitDir, platform)

      // Check config for bare / core.worktree overrides.
      // Note 1: linked worktrees created from a bare repo legitimately have
      // `core.bare = true` in `commonDir/config` while still being valid
      // working trees, so `core.bare` only applies when `!isWorktree`.
      // Note 2: absorbed submodules legitimately write `core.worktree = ../../../<sub>`
      // pointing back to the discovered worktree root `current`. Allow when
      // resolved `core.worktree` equals `current`; fall back only when it
      // points elsewhere.
      const coreCfg = await readCoreConfig(commonDir, platform)
      if (coreCfg.coreWorktree) {
        const resolvedWorktree = await safeRealpath(
          resolveGitRelativePath(resolvedGitDir, coreCfg.coreWorktree, platform),
          platform,
          realpathFn
        )
        if (!comparePathsEqual(resolvedWorktree, current, platform)) {
          return {
            ok: false,
            fallback: 'error',
            detail: 'core.worktree points outside discovered root; delegating to git rev-parse',
            repoRoot: null,
            gitDir: resolvedGitDir,
            commonDir,
            isWorktree,
            isInsideGitDir: false
          }
        }
      }
      if (!isWorktree && coreCfg.bare) {
        return {
          ok: false,
          fallback: 'bare',
          detail: 'repository config sets core.bare = true',
          repoRoot: null,
          gitDir: resolvedGitDir,
          commonDir,
          isWorktree: false,
          isInsideGitDir: false
        }
      }

      return {
        ok: true,
        isRepo: true,
        repoRoot: current,
        gitDir: resolvedGitDir,
        commonDir,
        isWorktree,
        isInsideGitDir: false,
        dotGitKind,
        ...(smbLinkfileRemap ? { smbLinkfileRemap } : {})
      }
    }

    // 2. Check if `current` ITSELF is a git directory (inside `.git/` or inside
    //    a bare repository).
    if (await isValidGitDirectory(current, platform, realpathFn)) {
      const commonRes = await resolveCommonDirStrict(current, platform, realpathFn)
      const commonDir = commonRes.ok ? commonRes.commonDir : current
      const isWorktree =
        commonRes.ok &&
        commonRes.hadCommonDirFile &&
        !comparePathsEqual(commonDir, current, platform)
      return {
        ok: false,
        fallback: 'bare',
        detail: `cwd is inside git directory or bare repository: ${current}`,
        repoRoot: null,
        gitDir: current,
        commonDir,
        isWorktree,
        isInsideGitDir: true
      }
    }

    const parent = getParentDirPath(current, platform)
    if (!parent || comparePathsEqual(parent, current, platform)) {
      break
    }
    current = parent
  }

  return {
    ok: true,
    isRepo: false,
    repoRoot: null,
    gitDir: null,
    commonDir: null,
    isWorktree: false,
    isInsideGitDir: false
  }
}
