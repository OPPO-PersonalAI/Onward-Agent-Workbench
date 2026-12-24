/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure, worker-thread-safe helpers for Git `safe.directory` dubious-ownership
 * detection, hardened read-only retry argument construction, and strict
 * one-click trust target validation.
 *
 * Security invariants (Option 1C):
 * - Hardened read-only retry ONLY applies to an explicit allowlist of strictly
 *   read-only git subcommands and ALWAYS disables `core.fsmonitor` and
 *   `diff.external` so untrusted `.git/config` hooks cannot execute code.
 * - Mutating and network subcommands (`add`, `reset`, `checkout`, `clean`,
 *   `commit`, `stash`, `fetch`, `pull`, `push`, `submodule update`, etc.) MUST
 *   NEVER auto-bypass `safe.directory`.
 * - Persistent trust (`git config --global --add safe.directory <target>`) is
 *   strictly user-initiated and validates targets against an absolute-path,
 *   Windows drive-wildcard (`X:/*`), Windows UNC share-wildcard
 *   (`%(prefix)///<host>/<share>/*`), or POSIX mount share-wildcard
 *   (`/Volumes/<share>/*` on macOS, `/mnt/<share>/*` or
 *   `/media/<user>/<share>/*` on Linux) grammar — bare `*`, root-level mount
 *   wildcards (`/Volumes/*`, `/mnt/*`), and host-only wildcards are always
 *   rejected.
 */

export interface GitDubiousOwnershipInfo {
  /** Exact repository root reported by Git or discovered on disk. */
  repoRoot: string
  /** Normalized `safe.directory` value for trusting only this repository. */
  repoTarget: string
  /**
   * Optional Windows drive-wide (`Z:/*`) or UNC share-wide
   * (`%(prefix)///<host>/<share>/*`) target for multi-repo drives/shares.
   */
  driveTarget: string | null
  /** True when the read succeeded via hardened read-only fallback. */
  readOnlyFallback: boolean
}

export interface GitSafeDirectoryTrustResult {
  success: boolean
  target?: string
  alreadyTrusted?: boolean
  error?: string
}

export interface UnreachableGitAlternatesInfo {
  /** Absolute path referenced by `.git/objects/info/alternates` that cannot be resolved on this host. */
  alternatePath: string
  reason: 'linux-host-alternate-on-windows' | 'unreachable-remote-alternate'
}

const DUBIOUS_OWNERSHIP_RE = /detected dubious ownership in repository at\b/i
const DUBIOUS_OWNERSHIP_PATH_QUOTED_RE = /detected dubious ownership in repository at\s+['"]([^'"\r\n]+)['"]/i
const DUBIOUS_OWNERSHIP_PATH_BARE_RE = /detected dubious ownership in repository at\s+([^\r\n]+?)(?:\s*\r?\n|$)/i
const DUBIOUS_OWNERSHIP_CONFIG_HINT_RE = /git config --global --add safe\.directory\s+(?:['"]([^'"\r\n]+)['"]|([^\s\r\n]+))/i
const GIT_DIFF_NOT_A_REPO_WARNING_RE = /not a git repository\.?\s+use\s+--no-index\b/i
const GIT_DIFF_NO_INDEX_USAGE_RE = /usage:\s+git\s+diff\s+--no-index\b/i
const GIT_DIFF_COULD_NOT_ACCESS_RE = /error:\s+could not access\s+['"][^'"\r\n]+['"]/i
const GIT_NOT_A_REPO_GENERIC_RE = /\bnot a git repository\b/i
const UNREACHABLE_ALTERNATE_NORMALIZE_RE = /unable to normalize alternate object path:\s*['"]?([^\r\n'"]+?)['"]?(?:\r?\n|$)/i
const UNREACHABLE_ALTERNATE_MISSING_RE = /object directory\s+['"]?([^\r\n'"]+?)['"]?\s+does not exist(?:;\s*check\s+\.git\/objects\/info\/alternates)?/i
const INVALID_HEAD_OBJECT_RE =
  /\bfatal:\s+(?:invalid object name|not a valid object name)\s+(?:['"`]HEAD['"`]|HEAD)(?:\.)?(?=\s|$)/i
const HEAD_REVISION_UNRESOLVABLE_RE =
  /\bfatal:\s+(?:bad revision\s+['"`]?HEAD['"`]?|ambiguous argument\s+['"`]?HEAD['"`]?:\s*unknown revision)/i

const WINDOWS_DRIVE_RE = /^([A-Za-z]):(?:[\\/]|$)/
const WINDOWS_DRIVE_WILDCARD_RE = /^([A-Za-z]):[\\/]\*$/
const EXTENDED_UNC_PREFIX_RE = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i
const WINDOWS_UNC_PREFIX_RE = /^(?:\\\\|\/\/)([^\\/*?]+)[\\/]([^\\/*?]+)/
const WINDOWS_UNC_SHARE_WILDCARD_RE = /^\/\/([^/\\*?]+)\/([^/\\*?]+)\/\*$/
const DARWIN_VOLUMES_WILDCARD_RE = /^\/Volumes\/([^/*?]+)\/\*$/
const LINUX_MNT_WILDCARD_RE = /^\/mnt\/([^/*?]+)\/\*$/
const LINUX_MEDIA_WILDCARD_RE = /^\/media\/([^/*?]+)\/([^/*?]+)\/\*$/
const GIT_UNC_SAFE_PREFIX = '%(prefix)/'
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

// Read-only git subcommands that compare the working tree against `.git/index`
// via `lstat()`. On Windows SMB/UNC mounts of Linux-cloned repos, nanosecond
// mtime/ctime/ino/uid/mode drift causes 100% stat-cache misses (45s+ timeouts)
// and false-positive mode diffs unless `-c core.checkstat=minimal` and
// `-c core.filemode=false` are supplied.
const READONLY_WORKTREE_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'diff-files',
  'diff-index'
])

// Strictly read-only diff subcommands that can silently exit 129 (`--no-index`
// / `Not a git repository`) or exit 1 (`error: Could not access '<base>'` on
// commit-range `git diff <base> <head>`) instead of exit 128 `detected dubious
// ownership` when run without `safe.directory` on an untrusted repo.
const READONLY_DIFF_SUBCOMMANDS = new Set([
  'diff',
  'diff-files',
  'diff-index'
])

// Secondary strictly read-only subcommands that may pre-apply scoped hardened
// `safe.directory` when `DubiousOwnershipFallbackTracker` already recorded the
// repo. `status` and `rev-parse` are intentionally excluded so they keep
// probing naturally and detect external CLI trust promptly.
const SECONDARY_READONLY_SUBCOMMANDS = new Set([
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'log',
  'rev-list',
  'show',
  'ls-files',
  'ls-tree',
  'cat-file',
  'merge-base',
  'check-ignore',
  'symbolic-ref',
  'for-each-ref',
  'branch',
  'tag',
  'config',
  'remote',
  'stash'
])

// Global git options that consume the following argv element as their value.
const GLOBAL_OPTS_WITH_ARG = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env'
])

// Global git boolean/inline options allowed before the subcommand.
const GLOBAL_BOOL_OPTS = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks'
])

const GLOBAL_INLINE_OPT_PREFIXES = [
  '--git-dir=',
  '--work-tree=',
  '--namespace=',
  '--super-prefix=',
  '--config-env='
]

// Subcommands that are unconditionally read-only (never mutate worktree, index,
// objects, refs, config, or contact a remote).
const ALWAYS_READONLY_SUBCOMMANDS = new Set([
  'status',
  'rev-parse',
  'log',
  'diff',
  'show',
  'cat-file',
  'ls-files',
  'ls-tree',
  'rev-list',
  'symbolic-ref',
  'for-each-ref',
  'diff-tree',
  'diff-index',
  'diff-files',
  'merge-base',
  'name-rev',
  'describe',
  'shortlog',
  'blame',
  'grep',
  'check-ignore'
])

const BRANCH_READONLY_FLAGS = new Set([
  '--show-current',
  '--list',
  '-l',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--abbrev',
  '--no-abbrev',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format'
])

const TAG_READONLY_FLAGS = new Set([
  '--list',
  '-l',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '-n',
  '--column',
  '--no-column',
  '--ignore-case',
  '-i'
])

const CONFIG_READONLY_FLAGS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--list',
  '-l'
])

const CONFIG_MUTATING_FLAGS = new Set([
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--remove-section',
  '--rename-section',
  '-e',
  '--edit'
])

function extractErrorText(input: unknown, depth = 0): string {
  if (typeof input === 'string') return input
  if (Buffer.isBuffer(input)) return input.toString('utf8')
  if (input && typeof input === 'object') {
    const obj = input as { stderr?: unknown; message?: unknown; stdout?: unknown; cause?: unknown }
    const parts: string[] = []
    if (typeof obj.stderr === 'string') parts.push(obj.stderr)
    else if (Buffer.isBuffer(obj.stderr)) parts.push(obj.stderr.toString('utf8'))
    if (typeof obj.message === 'string') parts.push(obj.message)
    if (typeof obj.stdout === 'string') parts.push(obj.stdout)
    else if (Buffer.isBuffer(obj.stdout)) parts.push(obj.stdout.toString('utf8'))
    if (depth < 2 && obj.cause !== undefined && obj.cause !== null && obj.cause !== input) {
      const causeText = extractErrorText(obj.cause, depth + 1)
      if (causeText) parts.push(causeText)
    }
    return parts.join('\n')
  }
  return ''
}

/**
 * Returns true when Git stderr or an Error message reports Git's
 * `detected dubious ownership in repository at ...` error (exit code 128).
 */
export function isDubiousOwnershipError(stderrOrError: unknown): boolean {
  const text = extractErrorText(stderrOrError)
  if (!text) return false
  return DUBIOUS_OWNERSHIP_RE.test(text)
}

/**
 * Returns true when Git stderr or an Error message reports that `HEAD` itself
 * could not be resolved as an object (`fatal: invalid object name 'HEAD'.` or
 * `fatal: Not a valid object name HEAD`).
 *
 * Deliberately does NOT match missing paths inside a valid `HEAD`
 * (`fatal: path '...' does not exist in 'HEAD'`) or other refs (`HEAD~1`,
 * `HEAD:foo.c`, `main`).
 */
export function isInvalidHeadObjectError(stderrOrError: unknown): boolean {
  const text = extractErrorText(stderrOrError)
  if (!text) return false
  return INVALID_HEAD_OBJECT_RE.test(text)
}

/**
 * Returns true when Git failed to resolve `HEAD` as either an object
 * (`fatal: invalid object name 'HEAD'.`) or a revision (`fatal: bad revision 'HEAD'`
 * / `fatal: ambiguous argument 'HEAD': unknown revision...`).
 */
export function isHeadRevisionUnresolvableError(stderrOrError: unknown): boolean {
  const text = extractErrorText(stderrOrError)
  if (!text) return false
  return INVALID_HEAD_OBJECT_RE.test(text) || HEAD_REVISION_UNRESOLVABLE_RE.test(text)
}

/**
 * Detects Git errors caused by host-absolute paths in
 * `.git/objects/info/alternates` (common in `repo --reference` workspaces
 * mounted over SMB/NFS from a remote build server) that do not exist or cannot
 * be normalized on the local machine.
 */
export function detectUnreachableGitAlternatesError(
  stderrOrError: unknown,
  platform: NodeJS.Platform = process.platform
): UnreachableGitAlternatesInfo | null {
  const text = extractErrorText(stderrOrError)
  if (!text) return null

  const match =
    UNREACHABLE_ALTERNATE_NORMALIZE_RE.exec(text) ||
    UNREACHABLE_ALTERNATE_MISSING_RE.exec(text)
  const alternatePath = match?.[1]?.trim() ?? ''
  if (!alternatePath) return null
  // Only classify POSIX host-absolute paths (`/srv/mirror/...`), not Windows
  // drive paths (`C:/...`) or UNC paths (`//host/share/...`).
  if (!alternatePath.startsWith('/') || alternatePath.startsWith('//')) {
    return null
  }
  return {
    alternatePath,
    reason: platform === 'win32' ? 'linux-host-alternate-on-windows' : 'unreachable-remote-alternate'
  }
}

/**
 * Returns true when `git diff` / `diff-files` / `diff-index` failed with Git's
 * `--no-index` fallback instead of emitting exit-128 `detected dubious ownership`.
 *
 * `git diff` uses `RUN_SETUP_GENTLY` (`nongit_ok = 1`). On an untrusted
 * `safe.directory` repository (common on Windows mapped SMB drives), Git
 * silently drops into `--no-index` mode:
 *   - `git diff --numstat -z --` prints `warning: Not a git repository. Use --no-index...` and exits 129.
 *   - `git diff --numstat -z --cached --` prints `error: unknown option 'cached'\nusage: git diff --no-index...` and exits 129.
 *   - `git diff --name-status -z <base> <head> --` prints `error: Could not access '<base>'` and exits 1.
 */
export function isGitDiffNotARepoError(
  stderrOrError: unknown,
  args?: readonly string[]
): boolean {
  if (stderrOrError == null) return false
  if (args !== undefined && !isReadOnlyDiffGitSubcommand(args)) {
    return false
  }
  let exitCode: number | null = null
  if (typeof stderrOrError === 'object' && !Buffer.isBuffer(stderrOrError)) {
    const rawCode = (stderrOrError as { code?: unknown }).code
    if (typeof rawCode === 'number') {
      exitCode = rawCode
    }
  }
  if (exitCode !== null && exitCode !== 129 && exitCode !== 1) {
    return false
  }
  const text = extractErrorText(stderrOrError)
  if (!text) return false
  if (exitCode === null || exitCode === 129) {
    if (GIT_DIFF_NOT_A_REPO_WARNING_RE.test(text) || GIT_DIFF_NO_INDEX_USAGE_RE.test(text)) {
      return true
    }
    if (exitCode === 129 && GIT_NOT_A_REPO_GENERIC_RE.test(text)) {
      return true
    }
  }
  if (exitCode === null || exitCode === 1) {
    if (GIT_DIFF_COULD_NOT_ACCESS_RE.test(text)) {
      return true
    }
  }
  return false
}

/**
 * Extracts the target path from a leading `-C <path>` global git option,
 * stopping at the git subcommand. Returns null when absent.
 */
export function extractLeadingGitCPath(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!token || !token.startsWith('-')) break
    if (token === '-C' && i + 1 < args.length) {
      return args[i + 1] || null
    }
    if (GLOBAL_OPTS_WITH_ARG.has(token)) {
      i += 1
    }
  }
  return null
}

/**
 * Extracts the repository root path from Git's `detected dubious ownership`
 * stderr output, returning null when absent.
 */
export function extractDubiousOwnershipPath(stderrOrError: unknown): string | null {
  const text = extractErrorText(stderrOrError)
  if (!text || !DUBIOUS_OWNERSHIP_RE.test(text)) return null

  const quoted = DUBIOUS_OWNERSHIP_PATH_QUOTED_RE.exec(text)
  if (quoted && quoted[1]?.trim()) {
    return quoted[1].trim()
  }

  const hint = DUBIOUS_OWNERSHIP_CONFIG_HINT_RE.exec(text)
  const hintVal = (hint?.[1] || hint?.[2] || '').trim()
  if (hintVal) {
    return hintVal
  }

  const bare = DUBIOUS_OWNERSHIP_PATH_BARE_RE.exec(text)
  if (bare && bare[1]?.trim()) {
    return bare[1].trim().replace(/^['"]|['"]$/g, '')
  }

  return null
}

function stripExtendedUncPrefix(raw: string): string {
  const extMatch = EXTENDED_UNC_PREFIX_RE.exec(raw)
  return extMatch ? `//${extMatch[1]}` : raw
}

/**
 * Strips Git's `%(prefix)/` UNC prefix (and any Win32 extended-length
 * `\\?\UNC\` / `//?/UNC/` wrapper) when displaying a path to users or deriving
 * repo roots from a `safe.directory` config value.
 */
export function stripGitSafeDirectoryPrefix(value: string): string {
  let trimmed = value.trim()
  if (trimmed.startsWith(`${GIT_UNC_SAFE_PREFIX}//`) || trimmed.startsWith(`${GIT_UNC_SAFE_PREFIX}\\\\`)) {
    trimmed = trimmed.slice(GIT_UNC_SAFE_PREFIX.length)
  }
  return stripExtendedUncPrefix(trimmed)
}

/**
 * Normalizes a filesystem path or drive wildcard into the canonical value Git
 * expects for `safe.directory` on the given platform.
 *
 * - Converts backslashes to forward slashes on Windows (or Windows-shaped inputs).
 * - Strips Win32 extended-length UNC prefixes (`\\?\UNC\...` / `//?/UNC/...`).
 * - Uppercases Windows drive letters (`z:/foo` -> `Z:/foo`).
 * - Preserves Windows drive wildcard `Z:/*`.
 * - Encodes Windows UNC paths (`//server/share/repo`) with Git for Windows'
 *   required `%(prefix)/` prefix (`%(prefix)///server/share/repo`).
 */
export function formatGitSafeDirectoryValue(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  let trimmed = rawPath.trim()
  if (!trimmed) return ''

  let hasUncPrefix = false
  if (trimmed.startsWith(`${GIT_UNC_SAFE_PREFIX}//`) || trimmed.startsWith(`${GIT_UNC_SAFE_PREFIX}\\\\`)) {
    hasUncPrefix = true
    trimmed = trimmed.slice(GIT_UNC_SAFE_PREFIX.length)
  }

  let hasExtendedUnc = false
  const extUncMatch = EXTENDED_UNC_PREFIX_RE.exec(trimmed)
  if (extUncMatch) {
    hasExtendedUnc = true
    trimmed = `//${extUncMatch[1]}`
  }

  const isWinShaped =
    platform === 'win32' ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed.startsWith('\\\\') ||
    hasUncPrefix ||
    hasExtendedUnc

  if (isWinShaped) {
    const driveWildcard = WINDOWS_DRIVE_WILDCARD_RE.exec(trimmed)
    if (driveWildcard) {
      return `${driveWildcard[1].toUpperCase()}:/*`
    }

    let normalized = trimmed.replace(/\\/g, '/')
    if (normalized.startsWith('//')) {
      const rest = normalized.slice(2).replace(/\/{2,}/g, '/').replace(/\/+$/, '')
      normalized = `//${rest}`
      return `${GIT_UNC_SAFE_PREFIX}${normalized}`
    }

    normalized = normalized.replace(/\/{2,}/g, '/')
    if (/^[a-z]:/.test(normalized)) {
      normalized = normalized[0].toUpperCase() + normalized.slice(1)
    }
    if (/^[A-Z]:$/.test(normalized)) {
      return `${normalized}/`
    }
    if (/^[A-Z]:\/$/.test(normalized)) {
      return normalized
    }
    return normalized.replace(/\/+$/, '')
  }

  let normalized = trimmed.replace(/\/{2,}/g, '/')
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

function isValidUncHostOrShare(segment: string | undefined): boolean {
  if (!segment) return false
  const trimmed = segment.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed.includes('*') || trimmed.includes('?')) return false
  return true
}

function isValidPosixMountSegment(segment: string | undefined): boolean {
  if (!segment) return false
  const trimmed = segment.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed.includes('*') || trimmed.includes('?') || trimmed.includes('/') || trimmed.includes('\\')) {
    return false
  }
  return true
}

/**
 * Extracts a share-scoped UNC wildcard (`%(prefix)///<host>/<share>/*`) from
 * any Windows UNC path (`//host/share/...`, `\\host\share\...`,
 * `\\?\UNC\host\share\...`, or `%(prefix)///host/share/...`). Returns null for
 * non-UNC or invalid paths.
 */
export function extractUncShareWildcardTarget(rawPath: string): string | null {
  const unwrapped = stripGitSafeDirectoryPrefix(rawPath).replace(/\\/g, '/')
  if (!unwrapped.startsWith('//')) return null
  const rest = unwrapped.slice(2).replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  const segments = rest.split('/').filter(Boolean)
  if (segments.length < 2) return null
  const [host, share] = segments
  if (!isValidUncHostOrShare(host) || !isValidUncHostOrShare(share)) return null
  return `${GIT_UNC_SAFE_PREFIX}//${host}/${share}/*`
}

/**
 * Extracts a share-scoped POSIX mount wildcard when `rawPath` lives under a
 * standard mounted share root:
 * - macOS (`darwin`): `/Volumes/<share>/*`
 * - Linux (`linux`): `/mnt/<share>/*` or `/media/<user>/<share>/*`
 *
 * Returns `null` for local home/system paths, root mount wildcards
 * (`/Volumes/*`, `/mnt/*`, `/media/*`, `/media/<user>/*`), or paths containing
 * traversal segments.
 */
export function extractPosixMountShareWildcardTarget(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'darwin' && platform !== 'linux') return null
  const formatted = formatGitSafeDirectoryValue(rawPath, platform)
  if (!formatted || !formatted.startsWith('/') || formatted.startsWith('//')) return null
  if (/(?:^|\/)\.\.(?:\/|$)/.test(formatted)) return null
  if (formatted.includes('*') && !isPosixMountShareWildcard(formatted, platform)) return null

  const segments = formatted.split('/').filter(Boolean)
  if (platform === 'darwin') {
    if (segments.length < 2 || segments[0] !== 'Volumes') return null
    if (!isValidPosixMountSegment(segments[1])) return null
    return `/Volumes/${segments[1]}/*`
  }

  if (segments[0] === 'mnt') {
    if (segments.length < 2 || !isValidPosixMountSegment(segments[1])) return null
    return `/mnt/${segments[1]}/*`
  }
  if (segments[0] === 'media') {
    if (
      segments.length < 3 ||
      !isValidPosixMountSegment(segments[1]) ||
      !isValidPosixMountSegment(segments[2])
    ) {
      return null
    }
    return `/media/${segments[1]}/${segments[2]}/*`
  }
  return null
}

function isPosixMountShareWildcard(formatted: string, platform: NodeJS.Platform): boolean {
  if (platform === 'darwin') {
    const match = DARWIN_VOLUMES_WILDCARD_RE.exec(formatted)
    return Boolean(match && isValidPosixMountSegment(match[1]))
  }
  if (platform === 'linux') {
    const mntMatch = LINUX_MNT_WILDCARD_RE.exec(formatted)
    if (mntMatch && isValidPosixMountSegment(mntMatch[1])) return true
    const mediaMatch = LINUX_MEDIA_WILDCARD_RE.exec(formatted)
    if (mediaMatch && isValidPosixMountSegment(mediaMatch[1]) && isValidPosixMountSegment(mediaMatch[2])) {
      return true
    }
  }
  return false
}

/**
 * Returns true when `rawTarget` is an allowed Windows drive wildcard (`X:/*`),
 * Windows UNC share wildcard (`%(prefix)///<host>/<share>/*`), or POSIX mount
 * share wildcard (`/Volumes/<share>/*` on macOS, `/mnt/<share>/*` or
 * `/media/<user>/<share>/*` on Linux).
 */
export function isSafeDirectoryWildcardTarget(
  rawTarget: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const formatted = formatGitSafeDirectoryValue(rawTarget, platform)
  if (!formatted) return false
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_WILDCARD_RE.test(formatted)) return true
    const unwrapped = stripGitSafeDirectoryPrefix(formatted)
    const uncMatch = WINDOWS_UNC_SHARE_WILDCARD_RE.exec(unwrapped)
    if (!uncMatch) return false
    return isValidUncHostOrShare(uncMatch[1]) && isValidUncHostOrShare(uncMatch[2])
  }
  return isPosixMountShareWildcard(formatted, platform)
}

/**
 * Inspects a git argv array and returns the index + name of its subcommand
 * after validating all leading global options (failing closed on unknown flags).
 */
function parseLeadingGitSubcommand(args: readonly string[]): { idx: number; subcommand: string } | null {
  if (!Array.isArray(args) || args.length === 0) return null

  let idx = 0
  while (idx < args.length) {
    const token = args[idx]
    if (!token) return null
    if (!token.startsWith('-')) break

    if (GLOBAL_OPTS_WITH_ARG.has(token)) {
      if (idx + 1 >= args.length) return null
      idx += 2
      continue
    }
    if (GLOBAL_BOOL_OPTS.has(token) || GLOBAL_INLINE_OPT_PREFIXES.some((p) => token.startsWith(p))) {
      idx += 1
      continue
    }
    return null
  }

  if (idx >= args.length) return null
  return { idx, subcommand: args[idx] }
}

/**
 * Inspects a git argv array and returns true ONLY when it invokes a strictly
 * read-only git subcommand. Rejects all mutating/network commands and unknown
 * global options so `buildHardenedReadOnlyGitArgs` fails closed.
 */
export function isReadOnlyGitSubcommand(args: readonly string[]): boolean {
  const parsed = parseLeadingGitSubcommand(args)
  if (!parsed) return false
  const { idx, subcommand } = parsed
  const rest = args.slice(idx + 1)

  if (ALWAYS_READONLY_SUBCOMMANDS.has(subcommand)) {
    return true
  }

  if (subcommand === 'branch') {
    if (rest.length === 0) return true
    for (const token of rest) {
      if (token === '--') return false
      if (token.startsWith('-')) {
        const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token
        if (!BRANCH_READONLY_FLAGS.has(flagName)) return false
      } else {
        // Positional arg to `git branch` creates a branch unless following a
        // read-only query flag; fail closed unless explicitly `--show-current` / `--list`.
        if (!rest.includes('--list') && !rest.includes('-l') && !rest.includes('--contains') && !rest.includes('--points-at')) {
          return false
        }
      }
    }
    return true
  }

  if (subcommand === 'config') {
    let sawReadFlag = false
    for (const token of rest) {
      if (CONFIG_MUTATING_FLAGS.has(token)) return false
      if (CONFIG_READONLY_FLAGS.has(token)) sawReadFlag = true
    }
    return sawReadFlag
  }

  if (subcommand === 'submodule') {
    return rest[0] === 'status'
  }

  if (subcommand === 'tag') {
    if (rest.length === 0) return true
    let sawListFlag = false
    for (const token of rest) {
      if (token === '--') return false
      if (token.startsWith('-')) {
        const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token
        if (!TAG_READONLY_FLAGS.has(flagName)) return false
        if (flagName === '--list' || flagName === '-l') sawListFlag = true
      } else if (!sawListFlag && !rest.includes('--contains') && !rest.includes('--points-at')) {
        return false
      }
    }
    return true
  }

  if (subcommand === 'stash') {
    return rest[0] === 'list' || rest[0] === 'show'
  }

  if (subcommand === 'remote') {
    if (rest.length === 0) return true
    return rest[0] === '-v' || rest[0] === '--verbose' || rest[0] === 'get-url' || rest[0] === 'show'
  }

  return false
}

/**
 * Returns true ONLY when `args` invokes a secondary strictly read-only git
 * subcommand (`diff`, `diff-files`, `diff-index`, `diff-tree`, `log`,
 * `rev-list`, `show`, `ls-files`, `ls-tree`, `cat-file`, `merge-base`,
 * `check-ignore`, `symbolic-ref`, `for-each-ref`, read-only `branch`,
 * read-only `tag`, read-only `config`, read-only `remote`, read-only `stash`).
 *
 * Intentionally excludes `status` and `rev-parse` so those primary probes
 * continue running without pre-applied `safe.directory` and naturally clear
 * the Dubious Ownership banner when the user trusts the repository externally.
 */
export function isSecondaryReadOnlyGitSubcommand(args: readonly string[]): boolean {
  const parsed = parseLeadingGitSubcommand(args)
  if (!parsed) return false
  if (!SECONDARY_READONLY_SUBCOMMANDS.has(parsed.subcommand)) return false
  if (!isReadOnlyGitSubcommand(args)) return false
  if (READONLY_DIFF_SUBCOMMANDS.has(parsed.subcommand)) {
    const rest = args.slice(parsed.idx + 1)
    for (const token of rest) {
      if (token === '--') break
      if (token === '--no-index') return false
    }
  }
  return true
}

/**
 * Returns true ONLY when `args` invokes a strictly read-only git subcommand
 * that inspects working-tree files against `.git/index` (`status`, `diff`,
 * `diff-files`, `diff-index`). Fails closed on all mutating/network/unknown
 * commands and non-worktree queries (`log`, `rev-parse`, `cat-file`, etc.).
 */
export function isReadOnlyWorktreeGitSubcommand(args: readonly string[]): boolean {
  const parsed = parseLeadingGitSubcommand(args)
  if (!parsed) return false
  if (!READONLY_WORKTREE_SUBCOMMANDS.has(parsed.subcommand)) return false
  return isReadOnlyGitSubcommand(args)
}

/**
 * Returns true ONLY when `args` invokes a strictly read-only repository diff
 * subcommand (`diff`, `diff-files`, `diff-index`) without explicit `--no-index`.
 * Fails closed on all mutating/network/unknown commands and explicit `--no-index`.
 */
export function isReadOnlyDiffGitSubcommand(args: readonly string[]): boolean {
  const parsed = parseLeadingGitSubcommand(args)
  if (!parsed) return false
  if (!READONLY_DIFF_SUBCOMMANDS.has(parsed.subcommand)) return false
  if (!isReadOnlyGitSubcommand(args)) return false
  const rest = args.slice(parsed.idx + 1)
  for (const token of rest) {
    if (token === '--') break
    if (token === '--no-index') return false
  }
  return true
}

export interface RemoteWorktreeGitArgsOptions {
  /** Include Git-for-Windows `core.fscache=true` (default: `true` for Windows compatibility). */
  includeFsCache?: boolean
  /** Include `core.filemode=false` for non-POSIX/synthesized permission filesystems (default: `true`). */
  disableFileMode?: boolean
}

/**
 * Prepends read-only remote-filesystem worktree compatibility overrides
 * (`core.checkstat=minimal`, `core.preloadIndex=true`, optional
 * `core.filemode=false`, and Windows-only `core.fscache=true`). Idempotent:
 * skips keys already set in leading `-c` pairs. Throws if `args` is not a
 * read-only worktree subcommand.
 */
export function prependWindowsSmbWorktreeGitArgs(
  args: readonly string[],
  options: RemoteWorktreeGitArgsOptions = {}
): string[] {
  if (!isReadOnlyWorktreeGitSubcommand(args)) {
    throw new Error(`Refusing to apply SMB worktree compat flags to non-worktree git command: ${args.join(' ')}`)
  }
  const includeFsCache = options.includeFsCache !== false
  const disableFileMode = options.disableFileMode !== false

  const existingKeys = new Set<string>()
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!token.startsWith('-')) break
    if (token === '-c' && i + 1 < args.length) {
      const pair = args[i + 1]
      const eq = pair.indexOf('=')
      if (eq > 0) {
        existingKeys.add(pair.slice(0, eq).trim().toLowerCase())
      }
      i += 1
      continue
    }
    if (GLOBAL_OPTS_WITH_ARG.has(token)) {
      i += 1
    }
  }

  const prefix: string[] = []
  if (!existingKeys.has('core.checkstat')) {
    prefix.push('-c', 'core.checkstat=minimal')
  }
  if (disableFileMode && !existingKeys.has('core.filemode')) {
    prefix.push('-c', 'core.filemode=false')
  }
  if (includeFsCache && !existingKeys.has('core.fscache')) {
    prefix.push('-c', 'core.fscache=true')
  }
  if (!existingKeys.has('core.preloadindex')) {
    prefix.push('-c', 'core.preloadIndex=true')
  }
  return prefix.length > 0 ? [...prefix, ...args] : [...args]
}

/**
 * Prepends hardened read-only `-c` overrides scoped strictly to `repoRoot`.
 * Throws if `args` is not an allowlisted read-only subcommand or if `repoRoot`
 * fails validation.
 */
export function buildHardenedReadOnlyGitArgs(
  repoRoot: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  if (!isReadOnlyGitSubcommand(args)) {
    throw new Error(`Refusing to apply read-only safe.directory hardening to non-read-only git command: ${args.join(' ')}`)
  }
  const validated = validateSafeDirectoryTrustTarget(repoRoot, platform)
  if (!validated || isSafeDirectoryWildcardTarget(validated, platform)) {
    throw new Error(`Invalid repository root for read-only safe.directory hardening: ${repoRoot}`)
  }

  return [
    '-c', `safe.directory=${validated}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    ...args
  ]
}

/**
 * Builds the exact repo trust target and an optional share/drive-scoped
 * wildcard target for multi-repo drives or network shares:
 * - For Windows UNC paths (or mapped drives with a `resolvedUncPath`), emits
 *   the canonical UNC repo target AND the share-scoped wildcard
 *   `%(prefix)///<host>/<share>/*` (Git for Windows resolves mapped SMB drives
 *   to UNC before wildcard matching, so `Z:/*` fails with exit 128).
 * - For non-UNC Windows drive letters (local / `subst` / non-UNC remote drives),
 *   preserves `X:/*`.
 * - For macOS (`/Volumes/<share>/...`) and Linux (`/mnt/<share>/...` or
 *   `/media/<user>/<share>/...`) mounted shares, emits the share-scoped mount
 *   wildcard; for local POSIX paths (`~/...`, `/home/...`), `driveTarget` is `null`.
 */
export function buildSafeDirectoryTrustTargets(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
  resolvedUncPath?: string | null
): { repoTarget: string; driveTarget: string | null } {
  const effectiveSource =
    platform === 'win32' && resolvedUncPath && extractUncShareWildcardTarget(resolvedUncPath)
      ? resolvedUncPath
      : repoRoot
  const repoTarget = formatGitSafeDirectoryValue(effectiveSource, platform)
  let driveTarget: string | null = null
  if (platform === 'win32' || WINDOWS_DRIVE_RE.test(repoTarget) || repoTarget.startsWith(`${GIT_UNC_SAFE_PREFIX}//`)) {
    const uncWildcard = extractUncShareWildcardTarget(repoTarget)
    if (uncWildcard) {
      driveTarget = uncWildcard
    } else {
      const match = /^([A-Za-z]):\//.exec(repoTarget)
      if (match) {
        driveTarget = `${match[1].toUpperCase()}:/*`
      }
    }
  } else {
    driveTarget = extractPosixMountShareWildcardTarget(repoTarget, platform)
  }
  return { repoTarget, driveTarget }
}

/**
 * Builds the structured `GitDubiousOwnershipInfo` payload returned to the
 * renderer when a repo hit dubious ownership (either served via hardened
 * read-only fallback or blocked on a mutating/error path).
 */
export function buildDubiousOwnershipInfo(
  repoRoot: string,
  readOnlyFallback: boolean,
  platform: NodeJS.Platform = process.platform,
  resolvedUncPath?: string | null
): GitDubiousOwnershipInfo {
  const cleanRoot = stripGitSafeDirectoryPrefix(repoRoot)
  const { repoTarget, driveTarget } = buildSafeDirectoryTrustTargets(cleanRoot, platform, resolvedUncPath)
  return {
    repoRoot: cleanRoot,
    repoTarget,
    driveTarget,
    readOnlyFallback
  }
}

/**
 * Strictly validates a user-chosen `safe.directory` trust target before passing
 * it to `git config --global --add safe.directory <target>`.
 *
 * Accepts:
 * - An absolute repository path on the target platform (POSIX `/...`, Windows
 *   `Z:/...`, or Windows UNC `//server/share/...` / `%(prefix)///server/share/...`).
 * - A Windows drive-level wildcard `Z:/*`.
 * - A Windows share-scoped UNC wildcard `%(prefix)///<host>/<share>/*`.
 *
 * Rejects:
 * - Bare `*`, host-only UNC wildcard `%(prefix)///<host>/*`, or any other wildcard.
 * - Relative paths, `..` traversal segments, leading `-`, control characters.
 */
export function validateSafeDirectoryTrustTarget(
  rawTarget: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (typeof rawTarget !== 'string') return null
  const trimmed = rawTarget.trim()
  if (!trimmed || trimmed.length > 4096) return null
  if (CONTROL_CHAR_RE.test(trimmed)) return null
  if (trimmed.startsWith('-')) return null
  if (trimmed === '*') return null

  const formatted = formatGitSafeDirectoryValue(trimmed, platform)
  if (!formatted) return null

  const unwrapped = stripGitSafeDirectoryPrefix(formatted)

  // Reject path traversal segments anywhere (including before wildcard checks).
  if (/(?:^|\/)\.\.(?:\/|$)/.test(unwrapped)) return null

  // Allow Windows drive-level wildcard `X:/*` and share-scoped UNC wildcard
  // `%(prefix)///<host>/<share>/*` on win32, and share-scoped POSIX mount
  // wildcards (`/Volumes/<share>/*` on darwin, `/mnt/<share>/*` or
  // `/media/<user>/<share>/*` on linux).
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_WILDCARD_RE.test(formatted)) {
      return formatted
    }
    const uncWildcardMatch = WINDOWS_UNC_SHARE_WILDCARD_RE.exec(unwrapped)
    if (
      uncWildcardMatch &&
      isValidUncHostOrShare(uncWildcardMatch[1]) &&
      isValidUncHostOrShare(uncWildcardMatch[2])
    ) {
      return `${GIT_UNC_SAFE_PREFIX}//${uncWildcardMatch[1]}/${uncWildcardMatch[2]}/*`
    }
  } else if (isPosixMountShareWildcard(formatted, platform)) {
    return formatted
  }

  // Reject any other wildcard character.
  if (formatted.includes('*')) return null

  const isWinDriveAbs = /^[A-Z]:\//.test(unwrapped)
  const uncMatch = WINDOWS_UNC_PREFIX_RE.exec(unwrapped)
  const isWinUncAbs = Boolean(
    uncMatch && isValidUncHostOrShare(uncMatch[1]) && isValidUncHostOrShare(uncMatch[2])
  )
  const isPosixAbs = unwrapped.startsWith('/') && !unwrapped.startsWith('//')

  if (platform === 'win32') {
    if (!isWinDriveAbs && !isWinUncAbs) return null
    return formatted
  }

  // On POSIX, accept POSIX absolute paths (and allow explicit Windows forms
  // only when `platform` is `'win32'`).
  if (!isPosixAbs) return null
  return formatted
}

function normalizeComparableSafePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const formatted = formatGitSafeDirectoryValue(rawPath, platform)
  const stripped = stripGitSafeDirectoryPrefix(formatted)
  return platform === 'win32' ? stripped.toLowerCase() : stripped
}

function parentComparableSafePath(
  comparablePath: string,
  platform: NodeJS.Platform
): string | null {
  if (!comparablePath) return null
  if (platform === 'win32' || comparablePath.startsWith('//') || /^[a-z]:/i.test(comparablePath)) {
    if (comparablePath.startsWith('//')) {
      // UNC path `//host/share/...`: stop at `//host/share`, never walk up to `//host`.
      const segments = comparablePath.slice(2).split('/').filter(Boolean)
      if (segments.length <= 2) return null
      return `//${segments.slice(0, -1).join('/')}`
    }
    if (/^[a-z]:\/?$/i.test(comparablePath)) return null
    const lastSlash = comparablePath.lastIndexOf('/')
    if (lastSlash < 2) return null
    if (lastSlash === 2) return comparablePath.slice(0, 3)
    return comparablePath.slice(0, lastSlash)
  }
  if (comparablePath === '/') return null
  const lastSlash = comparablePath.lastIndexOf('/')
  if (lastSlash < 0) return null
  if (lastSlash === 0) return '/'
  return comparablePath.slice(0, lastSlash)
}

/**
 * Returns true when a validated `safe.directory` trust target (exact repo root,
 * Windows drive wildcard `X:/*`, or Windows UNC share wildcard
 * `%(prefix)///<host>/<share>/*`) covers any of `candidatePaths` (e.g. a
 * repo's mapped drive root AND its resolved UNC path).
 */
export function doesSafeDirectoryTargetMatchPath(
  trustTarget: string,
  candidatePaths: readonly (string | null | undefined)[],
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!trustTarget) return false
  const targetCmp = normalizeComparableSafePath(trustTarget, platform)
  if (!targetCmp) return false

  const driveWildcard = platform === 'win32' ? /^([a-z]):\/\*$/.exec(targetCmp) : null
  const drivePrefix = driveWildcard ? `${driveWildcard[1]}:/` : null

  const uncWildcard = platform === 'win32' ? WINDOWS_UNC_SHARE_WILDCARD_RE.exec(targetCmp) : null
  const uncShareRoot = uncWildcard ? `//${uncWildcard[1]}/${uncWildcard[2]}` : null

  const posixMountRoot =
    platform !== 'win32' && isPosixMountShareWildcard(targetCmp, platform)
      ? targetCmp.slice(0, -2)
      : null

  for (const rawCandidate of candidatePaths) {
    if (!rawCandidate) continue
    const candCmp = normalizeComparableSafePath(rawCandidate, platform)
    if (!candCmp) continue
    if (drivePrefix) {
      if (candCmp.startsWith(drivePrefix)) return true
      continue
    }
    if (uncShareRoot) {
      if (candCmp === uncShareRoot || candCmp.startsWith(`${uncShareRoot}/`)) return true
      continue
    }
    if (posixMountRoot) {
      if (candCmp === posixMountRoot || candCmp.startsWith(`${posixMountRoot}/`)) return true
      continue
    }
    if (candCmp === targetCmp || candCmp.startsWith(`${targetCmp}/`)) return true
  }

  return false
}

interface DubiousFallbackRecord {
  canonicalRoot: string
  aliases: Set<string>
}

/**
 * Bounded dual-key tracker for repositories that required hardened read-only
 * `safe.directory` retry. Indexes BOTH the Git-reported root (often UNC
 * `//server/share/...` on mapped Windows drives) AND caller aliases (e.g.
 * `Z:/...`) to the same record so `get()` / `has()` / `clearByTarget()` stay
 * consistent across mapped-drive and UNC identities.
 */
export class DubiousOwnershipFallbackTracker {
  private readonly records = new Set<DubiousFallbackRecord>()
  private readonly keyIndex = new Map<string, DubiousFallbackRecord>()
  private readonly maxEntries: number
  private readonly platform: NodeJS.Platform

  constructor(options: { maxEntries?: number; platform?: NodeJS.Platform } = {}) {
    this.maxEntries = options.maxEntries ?? 256
    this.platform = options.platform ?? process.platform
  }

  record(canonicalRoot: string, aliases: readonly (string | null | undefined)[] = []): void {
    const cleaned = stripGitSafeDirectoryPrefix(formatGitSafeDirectoryValue(canonicalRoot, this.platform))
    if (!cleaned) return
    const allKeys = new Set<string>()
    const primaryKey = normalizeComparableSafePath(cleaned, this.platform)
    if (primaryKey) allKeys.add(primaryKey)
    for (const alias of aliases) {
      if (!alias) continue
      const key = normalizeComparableSafePath(alias, this.platform)
      if (key) allKeys.add(key)
    }
    if (allKeys.size === 0) return

    // Merge into any existing records referenced by these keys so aliases never orphan.
    const existingRecords = new Set<DubiousFallbackRecord>()
    for (const key of allKeys) {
      const rec = this.keyIndex.get(key)
      if (rec) existingRecords.add(rec)
    }
    for (const oldRec of existingRecords) {
      for (const oldKey of oldRec.aliases) {
        allKeys.add(oldKey)
      }
      this.removeRecord(oldRec)
    }

    while (this.records.size >= this.maxEntries) {
      const oldest = this.records.values().next().value
      if (!oldest) break
      this.removeRecord(oldest)
    }

    const nextRecord: DubiousFallbackRecord = {
      canonicalRoot: cleaned,
      aliases: allKeys
    }
    this.records.add(nextRecord)
    for (const key of allKeys) {
      this.keyIndex.set(key, nextRecord)
    }
  }

  get(
    repoRoot: string,
    extraAliases: readonly (string | null | undefined)[] = []
  ): string | null {
    const primaryKey = normalizeComparableSafePath(repoRoot, this.platform)
    if (primaryKey) {
      const hit = this.keyIndex.get(primaryKey)
      if (hit) return hit.canonicalRoot
    }
    for (const alias of extraAliases) {
      if (!alias) continue
      const key = normalizeComparableSafePath(alias, this.platform)
      if (!key) continue
      const hit = this.keyIndex.get(key)
      if (hit) return hit.canonicalRoot
    }
    return null
  }

  has(
    repoRoot: string,
    extraAliases: readonly (string | null | undefined)[] = []
  ): boolean {
    return this.get(repoRoot, extraAliases) !== null
  }

  /**
   * Returns the cached canonical dubious-ownership root covering `cwdOrPath`
   * (exact match OR nearest ancestor directory across `cwdOrPath` and any
   * `extraAliases` such as its resolved Windows UNC path).
   *
   * Walking parent segments in `keyIndex` runs in O(path depth) and ensures
   * nested repositories prefer their own deepest root over a parent root.
   */
  findForPath(
    cwdOrPath: string,
    extraAliases: readonly (string | null | undefined)[] = []
  ): string | null {
    const exact = this.get(cwdOrPath, extraAliases)
    if (exact) return exact

    const candidates = [cwdOrPath, ...extraAliases]
    for (const candidate of candidates) {
      if (!candidate) continue
      let cursor = parentComparableSafePath(
        normalizeComparableSafePath(candidate, this.platform),
        this.platform
      )
      while (cursor) {
        const hit = this.keyIndex.get(cursor)
        if (hit) return hit.canonicalRoot
        cursor = parentComparableSafePath(cursor, this.platform)
      }
    }
    return null
  }

  clearByTarget(
    rawRootOrTarget?: string,
    extraAliases: readonly (string | null | undefined)[] = []
  ): void {
    if (!rawRootOrTarget) {
      this.records.clear()
      this.keyIndex.clear()
      return
    }

    const targets = [rawRootOrTarget, ...extraAliases].filter((v): v is string => Boolean(v))
    const toRemove: DubiousFallbackRecord[] = []

    // Direct index hit (e.g. clearing by `Z:/...` removes the linked UNC record too).
    for (const t of targets) {
      const key = normalizeComparableSafePath(t, this.platform)
      const direct = key ? this.keyIndex.get(key) : undefined
      if (direct) toRemove.push(direct)
    }

    // Wildcard / prefix match (e.g. `Z:/*` or `%(prefix)///server/share/*`).
    for (const rec of this.records) {
      const candidates = [rec.canonicalRoot, ...rec.aliases]
      if (targets.some((t) => doesSafeDirectoryTargetMatchPath(t, candidates, this.platform))) {
        toRemove.push(rec)
      }
    }

    for (const rec of toRemove) {
      this.removeRecord(rec)
    }
  }

  size(): number {
    return this.records.size
  }

  private removeRecord(rec: DubiousFallbackRecord): void {
    this.records.delete(rec)
    for (const key of rec.aliases) {
      if (this.keyIndex.get(key) === rec) {
        this.keyIndex.delete(key)
      }
    }
  }
}

export interface PreappliedDubiousDiffArgsResult {
  args: string[]
  preappliedRoot: string | null
}

/**
 * Pre-applies hardened read-only `safe.directory` overrides ONLY for strictly
 * read-only `diff` / `diff-files` / `diff-index` commands whose target path
 * (or an ancestor) is already recorded in `tracker`.
 *
 * Non-diff read-only commands (`status`, `rev-parse`, `log`, etc.) intentionally
 * bypass pre-application so external CLI trust (`git config --global --add
 * safe.directory ...`) is still detected naturally and clears the Dubious
 * Ownership banner promptly, while `git diff` succeeds on the first spawn with
 * zero wasted exit-129 failures.
 */
export function buildPreappliedDubiousDiffArgs(
  tracker: DubiousOwnershipFallbackTracker,
  args: readonly string[],
  candidatePaths: readonly (string | null | undefined)[],
  platform: NodeJS.Platform = process.platform
): PreappliedDubiousDiffArgsResult {
  if (!isReadOnlyDiffGitSubcommand(args)) {
    return { args: [...args], preappliedRoot: null }
  }
  const nonEmptyPaths = candidatePaths.filter((p): p is string => Boolean(p && p.trim()))
  if (nonEmptyPaths.length === 0) {
    return { args: [...args], preappliedRoot: null }
  }
  const [primary, ...rest] = nonEmptyPaths
  const knownRoot = tracker.findForPath(primary, rest)
  if (!knownRoot) {
    return { args: [...args], preappliedRoot: null }
  }
  try {
    return {
      args: buildHardenedReadOnlyGitArgs(knownRoot, args, platform),
      preappliedRoot: knownRoot
    }
  } catch {
    return { args: [...args], preappliedRoot: null }
  }
}

/**
 * Pre-applies hardened read-only `safe.directory` overrides for secondary
 * strictly read-only commands (`diff*`, `log`, `rev-list`, `show`, `ls-files`,
 * `ls-tree`, `cat-file`, `merge-base`, `check-ignore`, `symbolic-ref`,
 * `for-each-ref`, read-only `branch`/`tag`/`config`/`remote`/`stash`) when
 * `tracker` already knows the repository.
 *
 * Primary discovery/status commands (`status` and `rev-parse`) intentionally
 * bypass pre-application so external CLI trust clears the Dubious Ownership
 * banner promptly, while secondary commands (`log`, `diff`, `cat-file`, etc.)
 * avoid wasted dubious-ownership retries and cold timeouts on SMB shares.
 */
export function buildPreappliedDubiousReadOnlyArgs(
  tracker: DubiousOwnershipFallbackTracker,
  args: readonly string[],
  candidatePaths: readonly (string | null | undefined)[],
  platform: NodeJS.Platform = process.platform
): PreappliedDubiousDiffArgsResult {
  if (!isSecondaryReadOnlyGitSubcommand(args)) {
    return { args: [...args], preappliedRoot: null }
  }
  const nonEmptyPaths = candidatePaths.filter((p): p is string => Boolean(p && p.trim()))
  if (nonEmptyPaths.length === 0) {
    return { args: [...args], preappliedRoot: null }
  }
  const [primary, ...rest] = nonEmptyPaths
  const knownRoot = tracker.findForPath(primary, rest)
  if (!knownRoot) {
    return { args: [...args], preappliedRoot: null }
  }
  try {
    return {
      args: buildHardenedReadOnlyGitArgs(knownRoot, args, platform),
      preappliedRoot: knownRoot
    }
  } catch {
    return { args: [...args], preappliedRoot: null }
  }
}

/**
 * Returns true when an error from Node's `execFile` / `spawnSync` represents
 * a timeout termination (`ETIMEDOUT` or `killed: true` with `SIGTERM`/`SIGKILL`).
 */
export function isGitExecTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const anyErr = error as { killed?: boolean; signal?: string | null; code?: string | number | null }
  if (anyErr.code === 'ETIMEDOUT') return true
  if (
    anyErr.killed === true &&
    (anyErr.signal === 'SIGTERM' || anyErr.signal === 'SIGKILL' || anyErr.signal == null)
  ) {
    return true
  }
  return false
}

/**
 * Formats a Git child-process error into a clear, actionable message.
 * Explicitly reports timeouts (including duration) instead of falling through
 * to Node's bare `Command failed: git.exe ...` when `stderr` is empty.
 */
export function formatGitExecError(error: unknown, defaultTimeoutMs?: number): string {
  if (!error) return ''
  const anyError = error as {
    stderr?: string | Buffer
    message?: string
    killed?: boolean
    signal?: string | null
    code?: string | number | null
    timeoutMs?: number
  }
  const stderrText = anyError.stderr
    ? (typeof anyError.stderr === 'string'
      ? anyError.stderr
      : anyError.stderr.toString('utf-8')).trim()
    : ''

  if (isGitExecTimeoutError(error)) {
    const effectiveTimeout =
      typeof anyError.timeoutMs === 'number' && anyError.timeoutMs > 0
        ? anyError.timeoutMs
        : defaultTimeoutMs
    const durationSuffix =
      effectiveTimeout && effectiveTimeout > 0
        ? ` after ${Math.max(1, Math.round(effectiveTimeout / 1000))}s`
        : ''
    const timeoutMsg = `Git command timed out${durationSuffix}.`
    return stderrText ? `${timeoutMsg} ${stderrText}` : timeoutMsg
  }

  if (stderrText) return stderrText
  if (anyError.message) return anyError.message.trim()
  return String(error).trim()
}
