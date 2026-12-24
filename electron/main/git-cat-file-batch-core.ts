/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure/testable lifecycle core for the long-running per-repo
 * `git cat-file --batch` manager (`git-cat-file-batch.ts`).
 *
 * Kept free of `electron` and `git-utils` imports so `test/unittest` can lock:
 *   - `'close'` (not `'exit'`) waiting for `stderr` to drain completely before
 *     evaluating `isDubiousOwnershipError(stderr)` (P0-2 fix).
 *   - `proc.stdin.on('error', ...)` absorbing rapid exit-128 `EPIPE` without
 *     uncaught exceptions or prematurely short-circuiting the `'close'`
 *     dubious-ownership retry (P0-2 fix).
 *   - `windowsHide: true` on `spawn` (P2-1 fix).
 *   - Case-insensitive Windows repo keys, SMB UNC resolution + tracker
 *     integration, and wildcard-aware `disposeForRepo` / `disposeAll`.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'child_process'
import { posix as posixPath, win32 as win32Path } from 'path'

import { isBatchSupportedPlatform, resolveBatchGitExecutable } from './git-cat-file-batch-platform.ts'
import { shouldRespawnForIndexGeneration } from './git-cat-file-ref.ts'
import { requiresGitLargeFileConfirmation, type GitLargeFilePromptOptions } from './git-large-file-policy.ts'
import {
  buildHardenedReadOnlyGitArgs,
  doesSafeDirectoryTargetMatchPath,
  extractDubiousOwnershipPath,
  isDubiousOwnershipError
} from '../shared/git-safe-directory.ts'
import { isRemoteNetworkPath, resolveWindowsSmbUncPath } from './git-smb-compat.ts'

/**
 * Idle auto-dispose TTL (ms) for persistent `git cat-file --batch` daemons on
 * remote network filesystems (SMB/UNC/NFS/SSHFS/DRIVE_REMOTE).
 *
 * Prevents idle `git.exe` processes from pinning Windows SMB directory/file
 * handles (and stale `.git/HEAD` views) for hours after a diff is closed.
 * Local NTFS/APFS/ext4 repositories keep persistent daemons unchanged.
 */
export const REMOTE_BATCH_IDLE_TTL_MS = 90_000

/**
 * Bounded grace window (ms) on Windows between closing `stdin` (EOF) and
 * falling back to `proc.kill()` during `git cat-file --batch` teardown.
 *
 * On Windows, `cmd\git.exe` is a wrapper shim that spawns `mingw64\bin\git.exe`.
 * Calling `proc.kill()` (`TerminateProcess`) synchronously on the same tick
 * terminates `cmd\git.exe` before `mingw64\bin\git.exe` finishes exiting on
 * stdin EOF, leaving the grandchild briefly holding the Windows `cwd` folder
 * handle (`EBUSY` on `rmdir`). Allowing clean stdin-EOF exit first lets
 * `mingw64\bin\git.exe` release the handle before the shim exits.
 */
export const WINDOWS_BATCH_EOF_GRACE_MS = 120

/** Returns true when `ref` resolves an object relative to `HEAD:` (e.g. `HEAD:path/to/file`). */
export function isHeadObjectRef(ref: string): boolean {
  return ref.startsWith('HEAD:')
}

export interface CatFileBatchResult {
  /** false when git reported the object as `missing`. */
  found: boolean
  /** Object size in bytes (from the batch header). */
  sizeBytes: number
  /** Raw content; empty Buffer when not found or gated as large. */
  data: Buffer
  /** true when the object exceeds the large-file gate and content was NOT read. */
  largeFile: boolean
}

export interface CatFileBatchProcessHooks {
  platform?: NodeJS.Platform
  spawnFn?: typeof spawn
  getEnv?: () => NodeJS.ProcessEnv
  resolveSmbUncPath?: (repoRoot: string) => string | null
  isRemoteRepo?: (repoRoot: string) => boolean
  remoteIdleTtlMs?: number
  windowsEofGraceMs?: number
  setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void
  lookupKnownDubiousRoot?: (repoRoot: string, uncPath: string | null) => string | null
  onDubiousOwnershipFallback?: (
    canonicalRoot: string,
    aliases: readonly (string | null | undefined)[]
  ) => void
  onSpawned?: (info: { repoRoot: string; platform: NodeJS.Platform; preappliedSafeDir: boolean }) => void
  onProcessExited?: (info: {
    repoRoot: string
    reason: 'close' | 'error' | 'idle-ttl' | 'head-missing-recycle'
    code?: number
    signal?: string
    message?: string
    idleTtlMs?: number
  }) => void
  onIdleDisposed?: (info: { repoRoot: string; idleTtlMs: number }) => void
  onRemoteHeadMissingRetry?: (info: { repoRoot: string; ref: string }) => void
  onDubiousFallbackTrace?: (info: { repoRoot: string; ok: boolean }) => void
  onIndexRefBatched?: (info: {
    repoRoot: string
    action: 'respawn-stale-index' | 'served'
    spawnedToken?: string
    requestToken: string
  }) => void
}

const NL = 0x0a // '\n'

class CatFileDubiousOwnershipRetryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatFileDubiousOwnershipRetryError'
  }
}

export class CatFileBatchDisposedError extends Error {
  constructor(message = 'cat-file process disposed') {
    super(message)
    this.name = 'CatFileBatchDisposedError'
  }
}

export function normalizeBatchRepoKey(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const resolved = win32Path.resolve(repoRoot).replace(/\\/g, '/')
    const isDriveRoot = /^[A-Za-z]:\/$/.test(resolved)
    const isUncShareRoot = /^\/\/[^/]+\/[^/]+\/?$/.test(resolved)
    const trimmed =
      isDriveRoot
        ? resolved
        : isUncShareRoot
          ? resolved.replace(/\/+$/, '')
          : resolved.replace(/\/+$/, '')
    return trimmed.toLowerCase()
  }
  return posixPath.resolve(repoRoot)
}

export class RepoCatFileProcess {
  readonly repoRoot: string
  private readonly gitExecutable: string
  private readonly hooks: CatFileBatchProcessHooks
  private readonly platform: NodeJS.Platform

  private proc: ChildProcessWithoutNullStreams | null = null
  private buf: Buffer = Buffer.alloc(0)
  private stderrTail = ''
  private stdinError: unknown = null
  private useHardenedSafeDirectory = false
  private hardenedTargetRoot: string | null = null
  private pending:
    | {
        sizeOnly: boolean
        resolve: (r: CatFileBatchResult) => void
        reject: (e: unknown) => void
        header: { found: boolean; size: number } | null
      }
    | null = null
  private tail: Promise<unknown> = Promise.resolve()
  private spawnedIndexGeneration: string | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightReads = 0
  private disposed = false
  private readonly onIdleEvict?: () => void

  constructor(
    repoRoot: string,
    gitExecutable: string,
    hooks: CatFileBatchProcessHooks = {},
    onIdleEvict?: () => void
  ) {
    this.repoRoot = repoRoot
    this.gitExecutable = gitExecutable
    this.hooks = hooks
    this.platform = hooks.platform ?? process.platform
    this.onIdleEvict = onIdleEvict
  }

  get isAlive(): boolean {
    return !this.disposed && Boolean(this.proc && !this.proc.killed)
  }

  private isRemoteRepo(): boolean {
    if (this.hooks.isRemoteRepo) {
      return this.hooks.isRemoteRepo(this.repoRoot)
    }
    if (this.hooks.resolveSmbUncPath) {
      return this.hooks.resolveSmbUncPath(this.repoRoot) !== null
    }
    return isRemoteNetworkPath(this.repoRoot, { platform: this.platform })
  }

  private getRemoteIdleTtlMs(): number {
    const candidate = this.hooks.remoteIdleTtlMs ?? REMOTE_BATCH_IDLE_TTL_MS
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0
      ? Math.floor(candidate)
      : 0
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      const clearFn = this.hooks.clearTimeoutFn ?? clearTimeout
      clearFn(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimerIfNeeded(): void {
    this.clearIdleTimer()
    if (this.disposed) return
    if (this.inFlightReads > 0) return
    if (!this.proc || this.proc.killed) return
    if (!this.isRemoteRepo()) return
    const ttlMs = this.getRemoteIdleTtlMs()
    if (ttlMs <= 0) return
    const setFn = this.hooks.setTimeoutFn ?? setTimeout
    this.idleTimer = setFn(() => {
      this.idleTimer = null
      if (this.disposed || this.inFlightReads > 0 || !this.proc || this.proc.killed) return
      this.dispose()
      this.hooks.onProcessExited?.({
        repoRoot: this.repoRoot,
        reason: 'idle-ttl',
        idleTtlMs: ttlMs
      })
      this.hooks.onIdleDisposed?.({ repoRoot: this.repoRoot, idleTtlMs: ttlMs })
      this.onIdleEvict?.()
    }, ttlMs)
    this.idleTimer?.unref?.()
  }

  private ensureProc(indexGeneration: string | null): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new CatFileBatchDisposedError()
    }
    if (this.proc && !this.proc.killed) return this.proc
    const command = resolveBatchGitExecutable(this.platform, this.gitExecutable)
    if (!command) {
      throw new Error(`cat-file --batch not enabled for platform ${this.platform}`)
    }

    const resolveUnc = this.hooks.resolveSmbUncPath ?? ((p: string) => resolveWindowsSmbUncPath(p, { platform: this.platform }))
    const uncPath = resolveUnc(this.repoRoot)
    const knownDubious =
      this.useHardenedSafeDirectory
        ? (this.hardenedTargetRoot || uncPath || this.repoRoot)
        : (this.hooks.lookupKnownDubiousRoot?.(this.repoRoot, uncPath) ?? null)

    const baseArgs = ['-c', 'core.quotepath=false', 'cat-file', '--batch']
    let spawnArgs = baseArgs
    let preappliedSafeDir = false
    if (knownDubious) {
      try {
        spawnArgs = buildHardenedReadOnlyGitArgs(knownDubious, baseArgs, this.platform)
        preappliedSafeDir = true
        this.useHardenedSafeDirectory = true
        this.hardenedTargetRoot = knownDubious
      } catch {
        spawnArgs = baseArgs
      }
    }

    this.stderrTail = ''
    this.stdinError = null
    const spawnImpl = this.hooks.spawnFn ?? spawn
    const env = this.hooks.getEnv ? this.hooks.getEnv() : { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
    const proc = spawnImpl(
      command,
      spawnArgs,
      { cwd: this.repoRoot, env, windowsHide: true }
    )
    this.hooks.onSpawned?.({
      repoRoot: this.repoRoot,
      platform: this.platform,
      preappliedSafeDir
    })

    // Guard every async handler against the exact process it was bound to so a
    // dying process after dispose()+respawn can never corrupt the live process.
    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.proc !== proc) return
      this.onData(chunk)
    })
    proc.stdout.on('error', () => {
      if (this.proc !== proc) return
      this.fail(new Error('cat-file stdout error'))
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      if (this.proc !== proc) return
      const next = this.stderrTail + chunk.toString('utf8')
      this.stderrTail = next.length > 2048 ? next.slice(-2048) : next
    })
    proc.stderr.on('error', () => {
      // Ignore stderr pipe teardown noise.
    })
    // P0-2 fix: attach stdin error listener so rapid exit-128 (e.g. dubious
    // ownership) never raises an uncaught EPIPE, and defer settlement to
    // `'close'` so stderr drains completely before dubious-ownership retry.
    proc.stdin.on('error', (err) => {
      if (this.proc !== proc) return
      this.stdinError = err
    })
    // P0-2 fix: listen to `'close'` instead of `'exit'` so stdout/stderr pipes
    // finish draining before checking `isDubiousOwnershipError(this.stderrTail)`.
    proc.on('close', (code, signal) => {
      if (this.proc !== proc) return
      this.clearIdleTimer()
      this.proc = null
      const stderr = this.stderrTail
      const stdinErr = this.stdinError
      this.stdinError = null
      this.hooks.onProcessExited?.({
        repoRoot: this.repoRoot,
        reason: 'close',
        code: code ?? -1,
        signal: signal ?? ''
      })
      if (!this.useHardenedSafeDirectory && isDubiousOwnershipError(stderr)) {
        const extractedRoot = extractDubiousOwnershipPath(stderr)
        const targetRoot = extractedRoot || uncPath || this.repoRoot
        this.useHardenedSafeDirectory = true
        this.hardenedTargetRoot = targetRoot
        this.hooks.onDubiousOwnershipFallback?.(targetRoot, [this.repoRoot, uncPath])
        this.hooks.onDubiousFallbackTrace?.({ repoRoot: targetRoot, ok: true })
        this.fail(new CatFileDubiousOwnershipRetryError(stderr))
        return
      }
      if (stdinErr instanceof Error) {
        this.fail(stdinErr)
        return
      }
      this.fail(new Error('cat-file process exited'))
    })
    proc.on('error', (e) => {
      if (this.proc !== proc) return
      this.clearIdleTimer()
      this.proc = null
      this.hooks.onProcessExited?.({
        repoRoot: this.repoRoot,
        reason: 'error',
        message: String((e as Error)?.message ?? e).slice(0, 200)
      })
      this.fail(e)
    })

    this.proc = proc
    this.buf = Buffer.alloc(0)
    this.spawnedIndexGeneration = indexGeneration
    return proc
  }

  private fail(err: unknown): void {
    const p = this.pending
    this.pending = null
    this.buf = Buffer.alloc(0)
    if (p) p.reject(err)
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    for (;;) {
      const p = this.pending
      if (!p) return
      if (!p.header) {
        const nl = this.buf.indexOf(NL)
        if (nl < 0) return
        const headerLine = this.buf.subarray(0, nl).toString('utf-8')
        this.buf = this.buf.subarray(nl + 1)
        const parts = headerLine.split(' ')
        if (parts[parts.length - 1] === 'missing') {
          this.pending = null
          p.resolve({ found: false, sizeBytes: 0, data: Buffer.alloc(0), largeFile: false })
          continue
        }
        const size = Number.parseInt(parts[parts.length - 1], 10)
        p.header = { found: true, size: Number.isFinite(size) ? size : 0 }
      }
      const { size } = p.header
      const need = size + 1
      if (this.buf.length < need) return
      const data = this.buf.subarray(0, size)
      this.buf = this.buf.subarray(need)
      this.pending = null
      p.resolve({ found: true, sizeBytes: size, data: Buffer.from(data), largeFile: false })
    }
  }

  read(
    ref: string,
    options?: GitLargeFilePromptOptions,
    indexGeneration: string | null = null
  ): Promise<CatFileBatchResult> {
    if (this.disposed) {
      return Promise.reject(new CatFileBatchDisposedError())
    }
    const executeOnce = () => new Promise<CatFileBatchResult>((resolveOuter, rejectOuter) => {
      if (this.disposed) {
        rejectOuter(new CatFileBatchDisposedError())
        return
      }
      if (
        this.proc &&
        !this.proc.killed &&
        shouldRespawnForIndexGeneration(this.spawnedIndexGeneration, indexGeneration)
      ) {
        this.hooks.onIndexRefBatched?.({
          repoRoot: this.repoRoot,
          action: 'respawn-stale-index',
          spawnedToken: this.spawnedIndexGeneration ?? '',
          requestToken: indexGeneration ?? ''
        })
        // Recycle ONLY the stale child process without permanently marking this
        // entry disposed so the immediate `ensureProc(indexGeneration)` below
        // can respawn cleanly for the new index token.
        this.killCurrentProc()
      }
      let proc: ChildProcessWithoutNullStreams
      try {
        proc = this.ensureProc(indexGeneration)
      } catch (e) {
        rejectOuter(e)
        return
      }
      if (indexGeneration !== null) {
        this.hooks.onIndexRefBatched?.({
          repoRoot: this.repoRoot,
          action: 'served',
          requestToken: indexGeneration
        })
      }

      this.pending = {
        sizeOnly: false,
        header: null,
        resolve: (r) => {
          if (r.found && requiresGitLargeFileConfirmation(r.sizeBytes, options)) {
            resolveOuter({ found: true, sizeBytes: r.sizeBytes, data: Buffer.alloc(0), largeFile: true })
          } else {
            resolveOuter(r)
          }
        },
        reject: rejectOuter
      }
      try {
        proc.stdin.write(ref + '\n')
      } catch (e) {
        this.stdinError = e
        // If stdin threw synchronously because the child is already closing,
        // still allow `'close'` to deliver dubious-ownership retry if `this.proc`
        // is still attached; otherwise reject immediately.
        if (this.proc !== proc) {
          this.pending = null
          rejectOuter(e)
        }
      }
    })

    this.clearIdleTimer()
    this.inFlightReads += 1
    const run = async (): Promise<CatFileBatchResult> => {
      try {
        if (this.disposed) {
          throw new CatFileBatchDisposedError()
        }
        try {
          return await executeOnce()
        } catch (err) {
          if (err instanceof CatFileDubiousOwnershipRetryError) {
            if (this.disposed) {
              throw new CatFileBatchDisposedError()
            }
            return await executeOnce()
          }
          throw err
        }
      } finally {
        this.inFlightReads = Math.max(0, this.inFlightReads - 1)
        if (!this.disposed && this.inFlightReads === 0) {
          this.armIdleTimerIfNeeded()
        }
      }
    }
    const result = this.tail.then(run, run)
    this.tail = result.catch(() => undefined)
    return result
  }

  private killCurrentProc(rejectPendingError?: Error): void {
    this.clearIdleTimer()
    const proc = this.proc
    const pending = this.pending
    this.proc = null
    this.pending = null
    this.buf = Buffer.alloc(0)
    this.stdinError = null
    this.spawnedIndexGeneration = null
    if (proc && !proc.killed) {
      try { proc.stdout.removeAllListeners('data') } catch { /* ignore */ }
      try { proc.stdout.removeAllListeners('error') } catch { /* ignore */ }
      try { proc.stderr.removeAllListeners('data') } catch { /* ignore */ }
      try { proc.stderr.removeAllListeners('error') } catch { /* ignore */ }
      try { proc.stdin.removeAllListeners('error') } catch { /* ignore */ }
      try { proc.stdin.on('error', () => { /* absorb teardown EPIPE */ }) } catch { /* ignore */ }
      try { proc.stdout.on('error', () => { /* absorb teardown EPIPE */ }) } catch { /* ignore */ }
      try { proc.stderr.on('error', () => { /* absorb teardown EPIPE */ }) } catch { /* ignore */ }
      try { proc.removeAllListeners('close') } catch { /* ignore */ }
      try { proc.removeAllListeners('exit') } catch { /* ignore */ }
      try { proc.removeAllListeners('error') } catch { /* ignore */ }
      try { proc.on('error', () => { /* absorb teardown error */ }) } catch { /* ignore */ }

      const hasOpenStdin = Boolean(proc.stdin && !proc.stdin.destroyed)
      const stillRunning = proc.exitCode === null && proc.signalCode === null
      const useWindowsEofGrace = this.platform === 'win32' && hasOpenStdin && stillRunning

      try { proc.stdin.end() } catch { /* ignore */ }
      try { proc.stdin.destroy() } catch { /* ignore */ }
      try { proc.stdout.destroy() } catch { /* ignore */ }
      try { proc.stderr.destroy() } catch { /* ignore */ }

      if (useWindowsEofGrace) {
        const requestedGrace = this.hooks.windowsEofGraceMs ?? WINDOWS_BATCH_EOF_GRACE_MS
        const graceMs =
          typeof requestedGrace === 'number' && Number.isFinite(requestedGrace) && requestedGrace > 0
            ? Math.floor(requestedGrace)
            : WINDOWS_BATCH_EOF_GRACE_MS
        let settled = false
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null
        const cancelFallback = (): void => {
          if (settled) return
          settled = true
          if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer)
            fallbackTimer = null
          }
        }
        try { proc.once('exit', cancelFallback) } catch { /* ignore */ }
        try { proc.once('close', cancelFallback) } catch { /* ignore */ }
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null
          if (settled) return
          settled = true
          if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill() } catch { /* ignore */ }
          }
        }, graceMs)
        fallbackTimer.unref?.()
      } else if (stillRunning || (proc.exitCode === undefined && proc.signalCode === undefined)) {
        try { proc.kill() } catch { /* ignore */ }
      }
    }
    if (pending && rejectPendingError) {
      pending.reject(rejectPendingError)
    }
  }

  dispose(): void {
    this.disposed = true
    this.killCurrentProc(new CatFileBatchDisposedError())
  }
}

export class GitCatFileBatchManager {
  private byRepo = new Map<string, RepoCatFileProcess>()
  private readonly repoEpochs = new Map<string, number>()
  private globalEpoch = 0
  private readonly hooks: CatFileBatchProcessHooks
  private readonly platform: NodeJS.Platform

  constructor(hooks: CatFileBatchProcessHooks = {}) {
    this.hooks = hooks
    this.platform = hooks.platform ?? process.platform
  }

  private keyFor(repoRoot: string): string {
    return normalizeBatchRepoKey(repoRoot, this.platform)
  }

  private isRemoteRepo(repoRoot: string): boolean {
    if (this.hooks.isRemoteRepo) {
      return this.hooks.isRemoteRepo(repoRoot)
    }
    if (this.hooks.resolveSmbUncPath) {
      return this.hooks.resolveSmbUncPath(repoRoot) !== null
    }
    return isRemoteNetworkPath(repoRoot, { platform: this.platform })
  }

  isSupportedPlatform(): boolean {
    return isBatchSupportedPlatform(this.platform)
  }

  hasActiveProcess(repoRoot: string): boolean {
    const entry = this.byRepo.get(this.keyFor(repoRoot))
    return Boolean(entry?.isAlive)
  }

  private bumpRepoEpoch(key: string): void {
    this.repoEpochs.set(key, (this.repoEpochs.get(key) ?? 0) + 1)
  }

  private wasDisposedSince(key: string, startGlobalEpoch: number, startRepoEpoch: number): boolean {
    return this.globalEpoch !== startGlobalEpoch || (this.repoEpochs.get(key) ?? 0) !== startRepoEpoch
  }

  async readObject(
    repoRoot: string,
    gitExecutable: string,
    ref: string,
    options?: GitLargeFilePromptOptions,
    indexGeneration: string | null = null,
    readOptions?: { retryMissingHeadOnRemote?: boolean }
  ): Promise<CatFileBatchResult> {
    const key = this.keyFor(repoRoot)
    const startGlobalEpoch = this.globalEpoch
    const startRepoEpoch = this.repoEpochs.get(key) ?? 0
    const readOnce = (): Promise<CatFileBatchResult> => {
      let entry = this.byRepo.get(key)
      if (!entry) {
        const created = new RepoCatFileProcess(repoRoot, gitExecutable, this.hooks, () => {
          if (this.byRepo.get(key) === created) {
            this.byRepo.delete(key)
          }
        })
        entry = created
        this.byRepo.set(key, entry)
      }
      return entry.read(ref, options, indexGeneration)
    }

    const first = await readOnce()
    const shouldRetryMissingHead =
      readOptions?.retryMissingHeadOnRemote !== false &&
      !first.found &&
      !first.largeFile &&
      isHeadObjectRef(ref) &&
      this.isRemoteRepo(repoRoot) &&
      !this.wasDisposedSince(key, startGlobalEpoch, startRepoEpoch)

    if (!shouldRetryMissingHead) {
      return first
    }

    this.disposeForRepo(repoRoot)
    this.hooks.onRemoteHeadMissingRetry?.({ repoRoot, ref })
    this.hooks.onProcessExited?.({
      repoRoot,
      reason: 'head-missing-recycle'
    })
    return await readOnce()
  }

  /**
   * Dispose a single repo batch entry by exact normalized key.
   */
  disposeRepo(repoRoot: string): void {
    const key = this.keyFor(repoRoot)
    this.bumpRepoEpoch(key)
    const entry = this.byRepo.get(key)
    if (entry) {
      entry.dispose()
      this.byRepo.delete(key)
    }
  }

  /**
   * Dispose every batch entry matching `repoRootOrTrustTarget` — supports exact
   * repo paths, Windows drive wildcards (`Z:/*`), UNC share wildcards
   * (`%(prefix)///server/share/*`), and POSIX mount wildcards, as well as
   * bridging mapped drives (`Z:/repo`) against UNC targets (`//server/share/repo`).
   */
  disposeForRepo(repoRootOrTrustTarget: string): number {
    if (!repoRootOrTrustTarget) return 0
    const resolveUnc =
      this.hooks.resolveSmbUncPath ??
      ((p: string) => resolveWindowsSmbUncPath(p, { platform: this.platform }))
    const directKey = this.keyFor(repoRootOrTrustTarget)
    this.bumpRepoEpoch(directKey)
    let disposed = 0

    for (const [key, entry] of Array.from(this.byRepo.entries())) {
      const candidates = [entry.repoRoot, resolveUnc(entry.repoRoot)]
      const matched =
        key === directKey ||
        doesSafeDirectoryTargetMatchPath(repoRootOrTrustTarget, candidates, this.platform)
      if (matched) {
        this.bumpRepoEpoch(key)
        entry.dispose()
        this.byRepo.delete(key)
        disposed += 1
      }
    }
    return disposed
  }

  disposeAll(): void {
    this.globalEpoch += 1
    for (const entry of this.byRepo.values()) entry.dispose()
    this.byRepo.clear()
  }

  size(): number {
    return this.byRepo.size
  }
}
