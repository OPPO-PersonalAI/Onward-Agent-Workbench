/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-platform remote network drive / share detection, Windows mapped-drive
 * UNC resolution, read-only Git worktree compatibility flags, and adaptive
 * remote Git status strategy helpers.
 *
 * Background:
 *   When a Linux-cloned Git repository is mounted over a network filesystem
 *   (Windows Samba/SMB via direct UNC `\\server\share\...` or mapped drive
 *   `Z:\...`, non-UNC `DRIVE_REMOTE` providers such as SSHFS-Win / WebDAV /
 *   RaiDrive / VirtualBox / Parallels / Dokan, or macOS/Linux SMB/NFS/SSHFS
 *   mounts):
 *   1. `.git/index` stores Linux ext4 nanosecond `mtime` (1 ns resolution) plus
 *      Linux `ctime`/`dev`/`ino`/`uid`/`gid`, while network mounts quantize
 *      timestamps and synthesize metadata. Under `core.checkstat=default` +
 *      `GIT_OPTIONAL_LOCKS=0`, 100% of tracked files miss `ce_match_stat_basic()`,
 *      causing `refresh_index()` to read & SHA-1 hash every file over the wire.
 *   2. `.git/config` typically has `core.filemode=true` (set on Linux), causing
 *      Git for Windows to report every `100755` file as a false-positive mode
 *      modification (`100755 -> 100644`).
 *   3. Git for Windows resolves mapped SMB drive paths via
 *      `GetFinalPathNameByHandleW` to UNC (`//server/share/...`) before
 *      matching wildcard `safe.directory` entries, so `Z:/*` fails with exit
 *      128 while `%(prefix)///server/share/*` succeeds.
 *   4. Huge remote repos (`>= 4 MiB` / `>= 25 MiB` `.git/index`) blow the 10 s
 *      status budget under `--untracked-files=all`; switching to
 *      `--untracked-files=normal` with an adaptive timeout keeps them responsive.
 *
 * Design invariants:
 *   - Worker-thread safe: imports ONLY Node built-ins (`child_process` async
 *     `execFile` only, `fs`, `path`) and pure `../shared/git-safe-directory.ts`.
 *     Zero Electron imports, zero `git-utils` imports, zero synchronous spawns.
 *   - Hot path is 100% non-blocking: background drive-type / mount-table
 *     refreshes run asynchronously at most once per process / TTL (never per repo).
 *   - Transient I/O resilience: `EIO` / `ENOENT` / `ETIMEDOUT` / `UNKNOWN` /
 *     `EBUSY` on `realpathSync.native` uses a short 3 s retry TTL (never 60 s)
 *     and never erases a previously known-remote drive-letter classification.
 */

import { execFile } from 'child_process'
import { promises as fsPromises, readFileSync, realpathSync } from 'fs'
import { dirname, isAbsolute, join, resolve, win32 } from 'path'
import {
  extractLeadingGitCPath,
  isReadOnlyWorktreeGitSubcommand,
  prependWindowsSmbWorktreeGitArgs,
  stripGitSafeDirectoryPrefix
} from '../shared/git-safe-directory.ts'

const SMB_UNC_CACHE_MAX_ENTRIES = 512
export const SMB_UNC_CACHE_TTL_MS = 60_000
export const SMB_UNC_TRANSIENT_ERROR_TTL_MS = 3_000
const WIN_DRIVE_TYPE_CACHE_TTL_MS = 60_000
const WIN_DRIVE_TYPE_REFRESH_COOLDOWN_MS = 10_000
const POSIX_MOUNT_CACHE_TTL_MS = 30_000
const DARWIN_MOUNT_REFRESH_COOLDOWN_MS = 10_000

const TRANSIENT_FS_ERROR_CODES = new Set([
  'EIO',
  'ENOENT',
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

const LINUX_REMOTE_FS_TYPES = new Set([
  'cifs',
  'smb3',
  'smbfs',
  'nfs',
  'nfs4',
  'fuse.sshfs',
  'sshfs',
  'fuse.gvfsd-fuse',
  'gvfsd-fuse',
  'davfs',
  'fuse.davfs',
  'webdav',
  'fuse.rclone',
  'afpfs',
  'vboxsf',
  'prl_fs',
  'vmhgfs',
  'fuse.vmhgfs-fuse'
])

/**
 * Remote filesystem types whose POSIX permission bits are synthesized by the
 * client/server mount (e.g. Samba/CIFS/WebDAV/AFP/GVFS) and therefore cause
 * false-positive executable-bit diffs unless `core.filemode=false` is applied.
 * True POSIX network filesystems (`nfs`, `nfs4`, `fuse.sshfs`) are excluded so
 * executable-bit changes continue to work naturally on them.
 */
const SYNTHESIZED_FILEMODE_REMOTE_FS_TYPES = new Set([
  'smbfs',
  'cifs',
  'smb3',
  'webdav',
  'davfs',
  'fuse.davfs',
  'afpfs',
  'fuse.gvfsd-fuse',
  'gvfsd-fuse',
  'vboxsf',
  'prl_fs',
  'vmhgfs',
  'fuse.vmhgfs-fuse'
])

const DARWIN_REMOTE_FS_TYPES = new Set([
  'smbfs',
  'cifs',
  'nfs',
  'afpfs',
  'webdav',
  'osxfuse',
  'macfuse',
  'fusefs',
  'fuse-t',
  'sshfs',
  'prl_fs',
  'vmhgfs'
])

export const GIT_STATUS_SMALL_REMOTE_INDEX_THRESHOLD_BYTES = 4 * 1024 * 1024
export const GIT_STATUS_MEGA_REMOTE_INDEX_THRESHOLD_BYTES = 25 * 1024 * 1024
export const GIT_STATUS_DEFAULT_TIMEOUT_MS = 10_000
export const GIT_STATUS_LARGE_REMOTE_TIMEOUT_MS = 25_000
export const GIT_STATUS_MEGA_REMOTE_TIMEOUT_MS = 45_000

interface SmbUncCacheEntry {
  uncPath: string | null
  at: number
  ttlMs: number
}

interface WinDriveTypeEntry {
  kind: 'remote' | 'local'
  at: number
  /** True when discovered via UNC resolution (takes precedence over transient errors). */
  viaUnc?: boolean
}

export interface ParsedMountEntry {
  mountPoint: string
  fsType: string
  isRemote: boolean
}

const smbUncCache = new Map<string, SmbUncCacheEntry>()
const winDriveTypeCache = new Map<string, WinDriveTypeEntry>()
let winDriveRefreshInFlight: Promise<void> | null = null
let lastWinDriveRefreshAttemptAt = 0

let linuxMountsCache: { entries: ParsedMountEntry[]; at: number } | null = null
let darwinMountsCache: { entries: ParsedMountEntry[]; at: number } | null = null
let darwinMountRefreshInFlight: Promise<void> | null = null
let lastDarwinMountRefreshAttemptAt = 0

export interface WindowsSmbDetectOptions {
  platform?: NodeJS.Platform
  nativeRealpathSync?: (targetPath: string) => string
  now?: () => number
  bypassCache?: boolean
  /**
   * Test-only opt-in to exercise module caches even when `nativeRealpathSync`,
   * `now`, or `platform` overrides are supplied. Callers should clear caches in
   * `try / finally`.
   */
  useCacheInTest?: boolean
  /** Test-only override for per-drive-letter Windows `DRIVE_REMOTE` lookup. */
  driveTypeLookup?: (driveLetter: string) => 'remote' | 'local' | 'unknown'
  /** Test-only `/proc/mounts` payload for Linux remote-mount detection. */
  procMountsContent?: string
  /** Test-only `mount` output payload for macOS remote-mount detection. */
  darwinMountsOutput?: string
}

export type RemoteNetworkPathOptions = WindowsSmbDetectOptions

function isValidUncSegment(segment: string | undefined): boolean {
  if (!segment) return false
  const trimmed = segment.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed.includes('*') || trimmed.includes('?')) return false
  return true
}

function isTransientRemoteFsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true
  const code = (error as NodeJS.ErrnoException).code
  if (typeof code !== 'string' || !code) return true
  return TRANSIENT_FS_ERROR_CODES.has(code)
}

function extractWindowsDriveLetter(rawPath: string): string | null {
  const match = /^([A-Za-z]):(?:[\\/]|$)/.exec(rawPath.trim())
  return match ? match[1].toUpperCase() : null
}

/**
 * Parses a raw Windows UNC path (`\\host\share\...`, `//host/share/...`,
 * `\\?\UNC\host\share\...`, `\\wsl$\distro\...`, `\\wsl.localhost\distro\...`,
 * or `%(prefix)///host/share/...`) into a normalized forward-slash UNC path
 * (`//host/share/...`).
 *
 * Returns `null` for local drive paths (`C:\...`), extended local device paths
 * (`\\?\C:\...`), device namespaces (`\\.\...`), or POSIX paths.
 */
export function extractWindowsUncPath(rawPath: string | null | undefined): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null
  let candidate = stripGitSafeDirectoryPrefix(rawPath).trim()
  if (!candidate) return null

  // Extended-length UNC prefix returned by Win32 GetFinalPathNameByHandleW for
  // long paths: `\\?\UNC\host\share\...` or `//?/UNC/host/share/...`.
  const extUncMatch = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i.exec(candidate)
  if (extUncMatch) {
    candidate = `//${extUncMatch[1]}`
  }

  const normalized = candidate.replace(/\\/g, '/')
  if (!normalized.startsWith('//')) return null

  const rest = normalized.slice(2).replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  const segments = rest.split('/').filter(Boolean)
  if (segments.length < 2) return null

  const [host, share] = segments
  if (!isValidUncSegment(host) || !isValidUncSegment(share)) return null

  return `//${segments.join('/')}`
}

function normalizeWinCacheKey(rawPath: string): string {
  const trimmed = rawPath.trim()
  const resolved = /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')
    ? win32.normalize(trimmed)
    : trimmed
  return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Parse PowerShell `[System.IO.DriveInfo]::GetDrives()` lines (`C=Fixed`,
 * `Z=Network`, etc.) into a per-drive-letter map. Pure & unit-testable.
 */
export function parseWindowsDriveInfoOutput(output: string): Map<string, 'remote' | 'local'> {
  const result = new Map<string, 'remote' | 'local'>()
  if (!output) return result
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([A-Za-z])(?:[:\\/]*)\s*=\s*([A-Za-z]+)$/.exec(line)
    if (!match) continue
    const letter = match[1].toUpperCase()
    const driveType = match[2].toLowerCase()
    result.set(letter, driveType === 'network' ? 'remote' : 'local')
  }
  return result
}

function decodeProcMountEscapes(raw: string): string {
  if (!raw.includes('\\')) return raw
  return raw.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8))
  )
}

function normalizePosixMountPath(rawPath: string): string {
  const replaced = rawPath.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (replaced.length > 1) return replaced.replace(/\/+$/, '')
  return replaced
}

/**
 * Parse Linux `/proc/mounts` into structured mount entries with remote-fs
 * classification. Pure & unit-testable.
 */
export function parseLinuxProcMounts(content: string): ParsedMountEntry[] {
  const entries: ParsedMountEntry[] = []
  if (!content) return entries
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const mountPoint = normalizePosixMountPath(decodeProcMountEscapes(parts[1]))
    const fsType = parts[2].trim().toLowerCase()
    if (!mountPoint || !fsType) continue
    entries.push({
      mountPoint,
      fsType,
      isRemote: LINUX_REMOTE_FS_TYPES.has(fsType)
    })
  }
  return entries
}

/**
 * Parse macOS `mount` output (`<source> on <mountpoint> (<fstype>, <flags>...)`)
 * into structured mount entries with remote-fs classification. Local APFS/HFS+
 * external drives under `/Volumes/` carry the `local` flag and are strictly
 * classified as local (`isRemote: false`). Pure & unit-testable.
 */
export function parseDarwinMountOutput(output: string): ParsedMountEntry[] {
  const entries: ParsedMountEntry[] = []
  if (!output) return entries
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(.+?)\s+on\s+(\/.*)\s+\(([^)]+)\)$/.exec(line)
    if (!match) continue
    const source = match[1].trim()
    const mountPoint = normalizePosixMountPath(match[2])
    const opts = match[3]
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
    const fsType = opts[0] ?? ''
    if (!mountPoint || !fsType) continue
    const hasLocalFlag = opts.includes('local')
    const networkSource =
      source.startsWith('//') || /^[^/\s]+:\/.+/.test(source)
    const isRemote =
      DARWIN_REMOTE_FS_TYPES.has(fsType) || (!hasLocalFlag && networkSource)
    entries.push({ mountPoint, fsType, isRemote })
  }
  return entries
}

function matchPosixMountEntry(
  targetPath: string,
  mounts: ReadonlyArray<ParsedMountEntry>
): ParsedMountEntry | null {
  const normTarget = normalizePosixMountPath(targetPath)
  if (!normTarget || !normTarget.startsWith('/')) return null
  let best: ParsedMountEntry | null = null
  for (const entry of mounts) {
    const mp = entry.mountPoint
    const matches =
      normTarget === mp ||
      (mp === '/' ? normTarget.startsWith('/') : normTarget.startsWith(`${mp}/`))
    if (!matches) continue
    if (!best || mp.length > best.mountPoint.length) {
      best = entry
    }
  }
  return best
}

function matchRemotePosixMount(
  targetPath: string,
  mounts: ReadonlyArray<ParsedMountEntry>
): boolean {
  const best = matchPosixMountEntry(targetPath, mounts)
  return best ? best.isRemote : false
}

function triggerWindowsDriveTypeRefresh(nowMs: number): Promise<void> {
  if (winDriveRefreshInFlight) return winDriveRefreshInFlight
  if (nowMs - lastWinDriveRefreshAttemptAt < WIN_DRIVE_TYPE_REFRESH_COOLDOWN_MS) {
    return Promise.resolve()
  }
  lastWinDriveRefreshAttemptAt = nowMs
  const psCommand =
    "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name.Substring(0,1) + '=' + $_.DriveType }"
  winDriveRefreshInFlight = new Promise<void>((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCommand],
        { timeout: 3_000, windowsHide: true, maxBuffer: 64 * 1024 },
        (error, stdout) => {
          if (!error && stdout) {
            const parsed = parseWindowsDriveInfoOutput(String(stdout))
            const refreshedAt = Date.now()
            for (const [letter, kind] of parsed) {
              const prev = winDriveTypeCache.get(letter)
              // Never downgrade a drive that UNC resolution already proved remote
              // unless DriveInfo explicitly returned 'local' for a non-UNC drive.
              if (kind === 'remote') {
                winDriveTypeCache.set(letter, { kind: 'remote', at: refreshedAt, viaUnc: prev?.viaUnc })
              } else if (!prev?.viaUnc) {
                winDriveTypeCache.set(letter, { kind: 'local', at: refreshedAt })
              }
            }
          }
          resolve()
        }
      )
    } catch {
      resolve()
    }
  }).finally(() => {
    winDriveRefreshInFlight = null
  })
  return winDriveRefreshInFlight
}

function triggerDarwinMountRefresh(nowMs: number): Promise<void> {
  if (darwinMountRefreshInFlight) return darwinMountRefreshInFlight
  if (nowMs - lastDarwinMountRefreshAttemptAt < DARWIN_MOUNT_REFRESH_COOLDOWN_MS) {
    return Promise.resolve()
  }
  lastDarwinMountRefreshAttemptAt = nowMs
  darwinMountRefreshInFlight = new Promise<void>((resolve) => {
    try {
      execFile(
        '/sbin/mount',
        [],
        { timeout: 2_000, maxBuffer: 256 * 1024 },
        (error, stdout) => {
          if (!error && stdout) {
            darwinMountsCache = {
              entries: parseDarwinMountOutput(String(stdout)),
              at: Date.now()
            }
          }
          resolve()
        }
      )
    } catch {
      resolve()
    }
  }).finally(() => {
    darwinMountRefreshInFlight = null
  })
  return darwinMountRefreshInFlight
}

function readLinuxProcMountsCached(nowMs: number): ParsedMountEntry[] {
  if (linuxMountsCache && nowMs - linuxMountsCache.at < POSIX_MOUNT_CACHE_TTL_MS) {
    return linuxMountsCache.entries
  }
  try {
    const content = readFileSync('/proc/mounts', 'utf8')
    const entries = parseLinuxProcMounts(content)
    linuxMountsCache = { entries, at: nowMs }
    return entries
  } catch {
    return linuxMountsCache?.entries ?? []
  }
}

/**
 * Resolves `targetPath` to its canonical forward-slash UNC path (`//host/share/...`)
 * when running on `win32` and `targetPath` is either a direct UNC path or a
 * mapped SMB network drive (e.g. `Z:\...`).
 *
 * Uses `fs.realpathSync.native` (Win32 `GetFinalPathNameByHandleW`) with a
 * bounded 60 s cache and never throws. Transient I/O failures (`EIO`, `ENOENT`,
 * `ETIMEDOUT`, `UNKNOWN`, `EBUSY`) use a short 3 s retry TTL and never erase a
 * previously known-remote drive-letter classification.
 */
export function resolveWindowsSmbUncPath(
  targetPath: string | null | undefined,
  options: WindowsSmbDetectOptions = {}
): string | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null
  if (!targetPath || typeof targetPath !== 'string') return null
  const trimmed = targetPath.trim()
  if (!trimmed) return null

  // Direct UNC input needs zero syscalls.
  const directUnc = extractWindowsUncPath(trimmed)
  if (directUnc) return directUnc

  const samePlatform = !options.platform || options.platform === process.platform
  const useCache =
    options.useCacheInTest === true
      ? !options.bypassCache
      : !options.bypassCache && !options.nativeRealpathSync && samePlatform
  const nowMs = options.now ? options.now() : Date.now()
  const cacheKey = useCache ? normalizeWinCacheKey(trimmed) : ''

  if (useCache && cacheKey) {
    const cached = smbUncCache.get(cacheKey)
    if (cached && nowMs - cached.at < cached.ttlMs) {
      return cached.uncPath
    }
  }

  let uncPath: string | null = null
  let transientError = false
  try {
    const nativeRealpath = options.nativeRealpathSync ?? realpathSync.native
    const resolved = nativeRealpath(trimmed)
    uncPath = extractWindowsUncPath(resolved)
  } catch (error) {
    uncPath = null
    transientError = isTransientRemoteFsError(error)
  }

  if (useCache && cacheKey) {
    const ttlMs = transientError ? SMB_UNC_TRANSIENT_ERROR_TTL_MS : SMB_UNC_CACHE_TTL_MS
    if (smbUncCache.has(cacheKey)) {
      smbUncCache.delete(cacheKey)
    } else if (smbUncCache.size >= SMB_UNC_CACHE_MAX_ENTRIES) {
      const oldest = smbUncCache.keys().next().value
      if (oldest !== undefined) smbUncCache.delete(oldest)
    }
    smbUncCache.set(cacheKey, { uncPath, at: nowMs, ttlMs })

    // If UNC resolution succeeded for a drive letter (`Z:\...`), record that
    // drive letter as known-remote so a later transient I/O hiccup never
    // strips remote-drive protections. Never erase a known-remote entry here.
    if (uncPath) {
      const driveLetter = extractWindowsDriveLetter(trimmed)
      if (driveLetter) {
        winDriveTypeCache.set(driveLetter, { kind: 'remote', at: nowMs, viaUnc: true })
      }
    }
  }

  return uncPath
}

/**
 * Cross-platform remote network filesystem classifier (zero hot-path blocking):
 * - `win32`: detects direct UNC (`\\server\share`, `//server/share`,
 *   `\\?\UNC\...`, `\\wsl$\...`, `\\wsl.localhost\...`), mapped SMB drives
 *   resolving to UNC, AND non-UNC `DRIVE_REMOTE` providers (SSHFS-Win, WebDAV,
 *   RaiDrive, VirtualBox, Parallels, Dokan) via a lazy per-drive-letter cache.
 *   Preserves previously known-remote drive classifications across transient
 *   I/O errors.
 * - `linux`: checks cached `/proc/mounts` for remote filesystem types (`cifs`,
 *   `smb3`, `nfs`, `nfs4`, `fuse.sshfs`, `davfs`, etc.).
 * - `darwin`: checks cached async `mount` table for remote mounts (`smbfs`,
 *   `nfs`, `afpfs`, `webdav`, `osxfuse`/`macfuse`, etc.), excluding local
 *   external volumes.
 */
export function isRemoteNetworkPath(
  targetPath: string | null | undefined,
  options: RemoteNetworkPathOptions = {}
): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false
  const trimmed = targetPath.trim()
  if (!trimmed) return false

  const platform = options.platform ?? process.platform
  const nowMs = options.now ? options.now() : Date.now()

  if (platform === 'win32') {
    if (resolveWindowsSmbUncPath(trimmed, options) !== null) {
      return true
    }

    const driveLetter = extractWindowsDriveLetter(trimmed)
    if (!driveLetter) return false

    if (options.driveTypeLookup) {
      return options.driveTypeLookup(driveLetter) === 'remote'
    }

    const samePlatform = !options.platform || options.platform === process.platform
    const allowLiveCache =
      options.useCacheInTest === true
        ? !options.bypassCache
        : !options.bypassCache && !options.nativeRealpathSync && samePlatform
    if (!allowLiveCache) {
      return false
    }

    const cachedDrive = winDriveTypeCache.get(driveLetter)
    if (cachedDrive && nowMs - cachedDrive.at < WIN_DRIVE_TYPE_CACHE_TTL_MS) {
      return cachedDrive.kind === 'remote'
    }

    // Trigger asynchronous background refresh (at most once per cooldown) so
    // non-UNC `DRIVE_REMOTE` providers are discovered without blocking the hot
    // path. Never spawn during deterministic unit tests (`useCacheInTest`).
    if (!options.useCacheInTest) {
      void triggerWindowsDriveTypeRefresh(nowMs)
    }

    // Preserve a previously known-remote classification while refreshing.
    return cachedDrive?.kind === 'remote'
  }

  if (platform === 'linux') {
    if (options.procMountsContent !== undefined) {
      return matchRemotePosixMount(trimmed, parseLinuxProcMounts(options.procMountsContent))
    }
    if (options.platform && options.platform !== process.platform) {
      return false
    }
    return matchRemotePosixMount(trimmed, readLinuxProcMountsCached(nowMs))
  }

  if (platform === 'darwin') {
    if (options.darwinMountsOutput !== undefined) {
      return matchRemotePosixMount(trimmed, parseDarwinMountOutput(options.darwinMountsOutput))
    }
    if (options.platform && options.platform !== process.platform) {
      return false
    }
    const norm = normalizePosixMountPath(trimmed)
    if (darwinMountsCache && nowMs - darwinMountsCache.at < POSIX_MOUNT_CACHE_TTL_MS) {
      return matchRemotePosixMount(norm, darwinMountsCache.entries)
    }
    // Refresh lazily for standard mount roots OR whenever a previously warmed
    // mount table already recorded any remote mount (covering custom
    // `mount_smbfs //srv/share ~/mnt/nas` locations without polling on pure
    // local setups).
    const hadRemoteMount = darwinMountsCache?.entries.some((entry) => entry.isRemote) ?? false
    if (
      hadRemoteMount ||
      norm.startsWith('/Volumes/') ||
      norm.startsWith('/Network/') ||
      norm.startsWith('/mnt/')
    ) {
      void triggerDarwinMountRefresh(nowMs)
    }
    return darwinMountsCache ? matchRemotePosixMount(norm, darwinMountsCache.entries) : false
  }

  return false
}

/**
 * Returns the matched remote mount's lowercase filesystem type (e.g. `smbfs`,
 * `cifs`, `smb3`, `nfs`, `fuse.gvfsd-fuse`) on POSIX, `'win32-remote'` on
 * Windows remote paths, or `null` when `targetPath` is local/unknown.
 */
export function resolveRemoteNetworkFsType(
  targetPath: string | null | undefined,
  options: RemoteNetworkPathOptions = {}
): string | null {
  if (!targetPath || typeof targetPath !== 'string') return null
  const trimmed = targetPath.trim()
  if (!trimmed) return null

  const platform = options.platform ?? process.platform
  const nowMs = options.now ? options.now() : Date.now()

  if (platform === 'win32') {
    return isRemoteNetworkPath(trimmed, options) ? 'win32-remote' : null
  }
  if (platform === 'linux') {
    const entries =
      options.procMountsContent !== undefined
        ? parseLinuxProcMounts(options.procMountsContent)
        : options.platform && options.platform !== process.platform
          ? []
          : readLinuxProcMountsCached(nowMs)
    const best = matchPosixMountEntry(trimmed, entries)
    return best && best.isRemote ? best.fsType : null
  }
  if (platform === 'darwin') {
    const entries =
      options.darwinMountsOutput !== undefined
        ? parseDarwinMountOutput(options.darwinMountsOutput)
        : options.platform && options.platform !== process.platform
          ? []
          : (darwinMountsCache?.entries ?? [])
    const best = matchPosixMountEntry(trimmed, entries)
    return best && best.isRemote ? best.fsType : null
  }
  return null
}

/**
 * Returns true when `targetPath` resides on a remote mount whose permission
 * bits are synthesized (Windows SMB/UNC, macOS `smbfs`/`webdav`/`afpfs`, Linux
 * `cifs`/`smb3`/`fuse.gvfsd-fuse`), so read-only Git worktree checks should
 * disable `core.filemode` to avoid false-positive mode diffs.
 */
export function shouldDisableCoreFileModeForRemotePath(
  targetPath: string | null | undefined,
  options: RemoteNetworkPathOptions = {}
): boolean {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    return isRemoteNetworkPath(targetPath, options)
  }
  const fsType = resolveRemoteNetworkFsType(targetPath, options)
  return fsType !== null && SYNTHESIZED_FILEMODE_REMOTE_FS_TYPES.has(fsType)
}

/**
 * Backwards-compatible Windows-only alias for {@link isRemoteNetworkPath}.
 * Returns true on `win32` for direct UNC, mapped SMB drives, and non-UNC
 * `DRIVE_REMOTE` providers. Always returns `false` on macOS/Linux.
 */
export function isWindowsSmbPath(
  targetPath: string | null | undefined,
  options: WindowsSmbDetectOptions = {}
): boolean {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return false
  return isRemoteNetworkPath(targetPath, options)
}

/**
 * Optional one-shot background cache warmer for per-drive-letter (`win32`) or
 * mount-table (`darwin` / `linux`) remote filesystem detection. Never throws.
 */
export async function warmRemoteNetworkDriveCache(
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  const nowMs = Date.now()
  if (platform === 'win32') {
    await triggerWindowsDriveTypeRefresh(nowMs)
  } else if (platform === 'darwin') {
    await triggerDarwinMountRefresh(nowMs)
  } else if (platform === 'linux') {
    readLinuxProcMountsCached(nowMs)
  }
}

/**
 * Clears all process-local remote network path caches (primarily for tests and
 * explicit cache resets).
 */
export function clearWindowsSmbUncCache(): void {
  smbUncCache.clear()
  winDriveTypeCache.clear()
  lastWinDriveRefreshAttemptAt = 0
  linuxMountsCache = null
  darwinMountsCache = null
  lastDarwinMountRefreshAttemptAt = 0
}

export const clearRemoteNetworkPathCache = clearWindowsSmbUncCache

export interface WindowsSmbWorktreeArgsResult {
  args: string[]
  applied: boolean
  uncPath: string | null
}

/**
 * When `cwd` (or a leading `-C <path>` target) resides on a remote network
 * share (Windows UNC / mapped SMB / `DRIVE_REMOTE`, macOS `smbfs`/`nfs`/`afpfs`/
 * `webdav`, or Linux `cifs`/`smb3`/`nfs`/`fuse.gvfsd-fuse`/`fuse.sshfs`) AND
 * `args` invokes a strictly read-only worktree command (`status`, `diff`,
 * `diff-files`, `diff-index`), prepends remote-filesystem compatibility flags:
 *   - All platforms: `-c core.checkstat=minimal`, `-c core.preloadIndex=true`
 *   - Windows & synthesized-permission mounts (SMB/CIFS/WebDAV/AFP/GVFS):
 *     `-c core.filemode=false`
 *   - Windows only: `-c core.fscache=true` (Git for Windows specific)
 *
 * Local disks, mutating/network commands, and non-worktree queries are returned
 * unchanged.
 */
export function applyWindowsSmbReadOnlyWorktreeArgs(
  args: readonly string[],
  cwd: string | null | undefined,
  options: WindowsSmbDetectOptions = {}
): WindowsSmbWorktreeArgsResult {
  const platform = options.platform ?? process.platform
  if (!isReadOnlyWorktreeGitSubcommand(args)) {
    return { args: [...args], applied: false, uncPath: null }
  }

  const effectivePath = extractLeadingGitCPath(args) || cwd
  if (platform === 'win32') {
    const uncPath = resolveWindowsSmbUncPath(effectivePath, options)
    const isRemote = uncPath !== null || isRemoteNetworkPath(effectivePath, options)
    if (!isRemote) {
      return { args: [...args], applied: false, uncPath: null }
    }
    return {
      args: prependWindowsSmbWorktreeGitArgs(args, {
        includeFsCache: true,
        disableFileMode: true
      }),
      applied: true,
      uncPath
    }
  }

  if (!isRemoteNetworkPath(effectivePath, options)) {
    return { args: [...args], applied: false, uncPath: null }
  }

  return {
    args: prependWindowsSmbWorktreeGitArgs(args, {
      includeFsCache: false,
      disableFileMode: shouldDisableCoreFileModeForRemotePath(effectivePath, options)
    }),
    applied: true,
    uncPath: null
  }
}

export const applyRemoteReadOnlyWorktreeArgs = applyWindowsSmbReadOnlyWorktreeArgs

/**
 * Preserves the caller's Windows mapped drive letter (`Z:/...`) when CLI
 * `git rev-parse --show-toplevel` (or `--git-dir`) returns a UNC path
 * (`//server/share/...`) on the same mapped network share (P1-7 fix).
 *
 * Supports both root-share mappings (`Z:` -> `\\server\share`) and subdirectory
 * share mappings (`Z:` -> `\\server\share\team\root`). Returns `resolvedPath`
 * unchanged if `callerPath` is not a drive-letter path, `resolvedPath` is not
 * UNC, or `resolvedPath` escapes the mapped drive's UNC root.
 */
export function preserveWindowsMappedDrivePrefix(
  resolvedPath: string,
  callerPath: string,
  callerUncPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32' || !resolvedPath || !callerPath || !callerUncPath) {
    return resolvedPath
  }
  const normCaller = callerPath.trim().replace(/\\/g, '/')
  const driveMatch = /^([A-Za-z]):(?:\/(.*))?$/.exec(normCaller)
  if (!driveMatch) return resolvedPath

  const resolvedUnc = extractWindowsUncPath(resolvedPath)
  const callerUnc = extractWindowsUncPath(callerUncPath)
  if (!resolvedUnc || !callerUnc) return resolvedPath

  const driveLetter = driveMatch[1].toUpperCase()
  const callerSubpath = (driveMatch[2] ?? '').replace(/\/{2,}/g, '/').replace(/\/+$/, '')

  // Derive the exact UNC root mapped to `<driveLetter>:/` by stripping the
  // caller's own drive-relative suffix from `callerUnc`.
  let driveUncRoot = callerUnc
  if (callerSubpath) {
    const suffix = `/${callerSubpath}`
    if (!callerUnc.toLowerCase().endsWith(suffix.toLowerCase())) {
      return resolvedPath
    }
    driveUncRoot = callerUnc.slice(0, callerUnc.length - suffix.length)
  }

  const cmpResolved = resolvedUnc.toLowerCase()
  const cmpRoot = driveUncRoot.toLowerCase()
  if (cmpResolved === cmpRoot) {
    return `${driveLetter}:/`
  }
  if (!cmpResolved.startsWith(`${cmpRoot}/`)) {
    return resolvedPath
  }
  const relFromDrive = resolvedUnc.slice(driveUncRoot.length + 1)
  return `${driveLetter}:/${relFromDrive}`
}

export interface GitStatusStrategyInput {
  repoRoot?: string | null
  gitDir?: string | null
  isRemote: boolean
  indexSizeBytes: number | null | undefined
}

export interface GitStatusStrategy {
  untrackedMode: 'all' | 'normal'
  timeoutMs: number
  tier: 'default' | 'large-remote' | 'mega-remote'
}

/**
 * Pure adaptive Git status strategy for remote repositories:
 * - Small / local repos (`!isRemote` or `indexSizeBytes < 4 MiB`):
 *   `{ untrackedMode: 'all', timeoutMs: 10_000, tier: 'default' }`
 * - Large remote repos (`isRemote && 4 MiB <= indexSizeBytes < 25 MiB`):
 *   `{ untrackedMode: 'normal', timeoutMs: 25_000, tier: 'large-remote' }`
 * - Mega remote repos (`isRemote && indexSizeBytes >= 25 MiB`):
 *   `{ untrackedMode: 'normal', timeoutMs: 45_000, tier: 'mega-remote' }`
 */
export function resolveGitStatusStrategy(input: GitStatusStrategyInput): GitStatusStrategy {
  const size =
    typeof input.indexSizeBytes === 'number' &&
    Number.isFinite(input.indexSizeBytes) &&
    input.indexSizeBytes >= 0
      ? input.indexSizeBytes
      : 0

  if (!input.isRemote || size < GIT_STATUS_SMALL_REMOTE_INDEX_THRESHOLD_BYTES) {
    return {
      untrackedMode: 'all',
      timeoutMs: GIT_STATUS_DEFAULT_TIMEOUT_MS,
      tier: 'default'
    }
  }

  if (size >= GIT_STATUS_MEGA_REMOTE_INDEX_THRESHOLD_BYTES) {
    return {
      untrackedMode: 'normal',
      timeoutMs: GIT_STATUS_MEGA_REMOTE_TIMEOUT_MS,
      tier: 'mega-remote'
    }
  }

  return {
    untrackedMode: 'normal',
    timeoutMs: GIT_STATUS_LARGE_REMOTE_TIMEOUT_MS,
    tier: 'large-remote'
  }
}

export interface ResolveGitStatusStrategyForRepoParams {
  repoRoot: string
  gitDir?: string | null
  isRemote?: boolean
  platform?: NodeJS.Platform
}

export interface RepoGitStatusStrategyResult extends GitStatusStrategy {
  isRemote: boolean
  indexSizeBytes: number | null
}

/**
 * Thin async FS wrapper over {@link resolveGitStatusStrategy}. Performs zero
 * extra filesystem calls for local repositories; on remote repositories, stats
 * `<gitDir>/index` once to select the adaptive untracked mode and timeout.
 */
export async function resolveGitStatusStrategyForRepo(
  params: ResolveGitStatusStrategyForRepoParams
): Promise<RepoGitStatusStrategyResult> {
  const platform = params.platform ?? process.platform
  const isRemote =
    params.isRemote ?? isRemoteNetworkPath(params.repoRoot, { platform })

  if (!isRemote) {
    return {
      ...resolveGitStatusStrategy({
        repoRoot: params.repoRoot,
        gitDir: params.gitDir,
        isRemote: false,
        indexSizeBytes: null
      }),
      isRemote: false,
      indexSizeBytes: null
    }
  }

  let indexSizeBytes: number | null = null
  const indexPath = join(params.gitDir || join(params.repoRoot, '.git'), 'index')
  try {
    const st = await fsPromises.stat(indexPath)
    if (st.isFile()) {
      indexSizeBytes = st.size
    }
  } catch {
    indexSizeBytes = null
  }

  return {
    ...resolveGitStatusStrategy({
      repoRoot: params.repoRoot,
      gitDir: params.gitDir,
      isRemote: true,
      indexSizeBytes
    }),
    isRemote: true,
    indexSizeBytes
  }
}

const MAX_ALTERNATES_FILE_BYTES = 256 * 1024
const MAX_GITDIR_POINTER_BYTES = 8 * 1024

export interface UnreachableGitAlternatesFsResult {
  hasUnreachablePosixAlternate: boolean
  unreachablePaths: string[]
  hasLocalPacks: boolean
}

/**
 * Parse a Git `<commonDir>/objects/info/alternates` file into deduplicated
 * object-directory paths. Ignores blank lines and `#` comments, and unquotes
 * double-quoted entries.
 */
export function parseGitAlternatesContent(content: string): string[] {
  if (!content) return []
  const entries: string[] = []
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.length >= 2 && line.startsWith('"') && line.endsWith('"')) {
      line = line
        .slice(1, -1)
        .replace(/\\(["\\])/g, '$1')
        .trim()
    }
    if (!line || seen.has(line)) continue
    seen.add(line)
    entries.push(line)
  }
  return entries
}

/**
 * Filter parsed alternates entries for Linux/POSIX host-absolute paths
 * (`/...` excluding UNC `//...`) that are unreachable from Windows.
 * Always returns an empty array on non-`win32` platforms.
 */
export function classifyUnreachablePosixAlternates(
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  if (platform !== 'win32') return []
  const unreachable: string[] = []
  for (const entry of entries) {
    if (entry.startsWith('/') && !entry.startsWith('//')) {
      unreachable.push(entry)
    }
  }
  return unreachable
}

async function resolveGitCommonDirForAlternates(gitDir: string): Promise<string> {
  let effectiveGitDir = gitDir
  // Read `gitDir` directly first: a directory fails immediately with `EISDIR`
  // on all platforms (whereas `join(file, 'commondir')` throws `ENOENT` on
  // Windows instead of `ENOTDIR`). A `.git` gitfile returns its `gitdir:` line
  // in a single syscall.
  try {
    const pointerRaw = await fsPromises.readFile(gitDir, 'utf-8')
    const firstLine = pointerRaw.slice(0, MAX_GITDIR_POINTER_BYTES).split(/\r?\n/, 1)[0]?.trim() || ''
    const match = /^gitdir:\s*(.+)$/i.exec(firstLine)
    if (match && match[1]) {
      const target = match[1].trim()
      effectiveGitDir = isAbsolute(target) ? target : resolve(dirname(gitDir), target)
    }
  } catch {
    // Expected `EISDIR` for a regular `.git` directory (or missing path).
  }

  try {
    const rawCommon = await fsPromises.readFile(join(effectiveGitDir, 'commondir'), 'utf-8')
    const trimmed = rawCommon.slice(0, MAX_GITDIR_POINTER_BYTES).trim()
    if (trimmed) {
      return isAbsolute(trimmed) ? trimmed : resolve(effectiveGitDir, trimmed)
    }
  } catch {
    // No `commondir` file; `effectiveGitDir` is already the common Git directory.
  }

  return effectiveGitDir
}

/**
 * Pure-FS (~1-2 ms) inspection of `<commonDir>/objects/info/alternates` and
 * `<commonDir>/objects/pack` to detect remote-host alternates object stores
 * that are unreachable on the current machine.
 *
 * - On `win32`: any host-absolute POSIX alternate (`/...`) is unreachable
 *   without extra `stat` syscalls.
 * - On `darwin` / `linux`: runs when `options.checkLocalExistence === true` or
 *   when `gitDir` resides on a remote mount (`isRemoteNetworkPath`), verifying
 *   each absolute POSIX alternate with `fs.stat` and reporting entries that do
 *   not exist (`ENOENT` / `ENOTDIR`) on the local host.
 *
 * Callers must check `hasUnreachablePosixAlternate && !hasLocalPacks` before
 * fast-failing so partial-object repos that DO have local `.pack` files keep
 * working for all locally present objects.
 */
export async function inspectUnreachableGitAlternatesFs(
  gitDir: string,
  options: {
    platform?: NodeJS.Platform
    commonDir?: string | null
    /** On POSIX, force checking whether declared absolute alternates exist locally (e.g. on Git error path). */
    checkLocalExistence?: boolean
  } = {}
): Promise<UnreachableGitAlternatesFsResult> {
  const platform = options.platform ?? process.platform
  if (!gitDir) {
    return {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    }
  }
  if (
    platform !== 'win32' &&
    !options.checkLocalExistence &&
    !isRemoteNetworkPath(gitDir, { platform })
  ) {
    return {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    }
  }

  const commonDir = options.commonDir?.trim()
    ? options.commonDir.trim()
    : await resolveGitCommonDirForAlternates(gitDir)

  let alternatesRaw: string
  try {
    const raw = await fsPromises.readFile(join(commonDir, 'objects', 'info', 'alternates'), 'utf-8')
    alternatesRaw = raw.length > MAX_ALTERNATES_FILE_BYTES ? raw.slice(0, MAX_ALTERNATES_FILE_BYTES) : raw
  } catch {
    return {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    }
  }

  const entries = parseGitAlternatesContent(alternatesRaw)
  let unreachablePaths: string[]
  if (platform === 'win32') {
    unreachablePaths = classifyUnreachablePosixAlternates(entries, 'win32')
  } else {
    unreachablePaths = []
    for (const entry of entries) {
      if (!entry.startsWith('/') || entry.startsWith('//')) continue
      try {
        await fsPromises.stat(entry)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          unreachablePaths.push(entry)
        }
      }
    }
  }
  if (unreachablePaths.length === 0) {
    return {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    }
  }

  let hasLocalPacks = false
  try {
    const packEntries = await fsPromises.readdir(join(commonDir, 'objects', 'pack'))
    hasLocalPacks = packEntries.some((name) => name.toLowerCase().endsWith('.pack'))
  } catch {
    hasLocalPacks = false
  }

  return {
    hasUnreachablePosixAlternate: true,
    unreachablePaths,
    hasLocalPacks
  }
}
