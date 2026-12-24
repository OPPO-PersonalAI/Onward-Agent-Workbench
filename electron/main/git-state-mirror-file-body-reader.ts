/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worker-thread-safe persistent `git cat-file --batch` reader for `HEAD:<file>`
 * blobs inside GitStateMirror (`readFileBody`).
 *
 * # Why a dedicated leaf module instead of importing `git-cat-file-batch.ts`
 *
 * `electron/main/git-cat-file-batch.ts` statically imports `getReadonlyExecEnv`
 * from `./git-utils`, which pulls a 4,000-line main-process dependency graph
 * (including dynamic `import('./pty-manager')` -> `electron` + `node-pty`) and
 * disables Linux via `git-cat-file-batch-platform.ts`. It also checks its 3 MiB
 * confirmation threshold only AFTER buffering the entire blob in memory via
 * repeated `Buffer.concat`.
 *
 * This module imports ONLY Node built-ins (`child_process`, `path`), so:
 *   1. It is 100% worker-thread-safe with zero direct or transitive `electron`
 *      imports and keeps the GitStateMirror worker bundle lean.
 *   2. It runs identically on macOS, Linux, and Windows (`windowsHide: true`,
 *      `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`).
 *   3. It enforces `maxBytes` (default 16 MiB, matching `MAX_FILE_BODY`) at
 *      header parse time BEFORE buffering oversized blobs, aborting and
 *      recycling the batch process immediately instead of reading huge bodies.
 *   4. It falls back transparently to CLI `git show` on batch transport failure
 *      or batch-unsafe refs (e.g. filenames containing CR/LF), while NEVER
 *      spawning a fallback child during intentional `disposeRepo`/`disposeAll`.
 *   5. `disposeRepo(repoRoot)` and `disposeAll()` synchronously initiate child
 *      teardown and await bounded OS exit so quit quiesce stays <= 200 ms with
 *      zero zombie child processes.
 */

import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
  type ExecFileOptionsWithBufferEncoding,
  type SpawnOptionsWithStdioTuple
} from 'child_process'
import { posix, resolve as resolvePath, win32 } from 'path'
import {
  buildHardenedReadOnlyGitArgs,
  extractDubiousOwnershipPath,
  isDubiousOwnershipError
} from '../shared/git-safe-directory.ts'
import { isRemoteNetworkPath, resolveWindowsSmbUncPath } from './git-smb-compat.ts'

export const DEFAULT_MAX_FILE_BODY_BYTES = 16 * 1024 * 1024
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
export const DEFAULT_DISPOSE_TIMEOUT_MS = 150
export const MAX_BATCH_HEADER_LINE_BYTES = 64 * 1024
/**
 * Idle auto-dispose TTL (ms) for persistent `git cat-file --batch` daemons on
 * remote network filesystems (SMB/UNC/NFS/SSHFS/DRIVE_REMOTE).
 */
export const REMOTE_BATCH_IDLE_TTL_MS = 90_000

const LF = 0x0a

export type GitObjectType = 'blob' | 'tree' | 'commit' | 'tag'

export type ParsedBatchHeader =
  | { kind: 'object'; oid: string; objectType: GitObjectType; sizeBytes: number }
  | { kind: 'missing' }
  | { kind: 'ambiguous' }
  | { kind: 'invalid'; raw: string }

export type ReadHeadFileSource = 'batch' | 'cli-fallback' | 'none'

export type ReadHeadFileStatus =
  | 'ok'
  | 'missing'
  | 'too-large'
  | 'non-blob'
  | 'invalid-path'
  | 'unavailable'
  | 'error'

export interface ReadHeadFileResult {
  status: ReadHeadFileStatus
  /** Raw blob bytes when `status === 'ok'`, otherwise `null`. */
  content: Buffer | null
  /** Object size in bytes when reported by git, otherwise `null`. */
  sizeBytes: number | null
  /** Which transport produced this result. */
  source: ReadHeadFileSource
  /** True when the batch path failed/was bypassed and CLI `git show` ran. */
  fallbackUsed: boolean
}

export interface ReadHeadFileOptions {
  maxBytes?: number
  requestTimeoutMs?: number
}

export interface FileBodyReaderStats {
  batchSpawns: number
  batchReads: number
  cliFallbacks: number
  oversizeAborts: number
  activeProcesses: number
}

export type FileBodyReaderEvent =
  | { kind: 'batch-spawned'; repoRoot: string; pid: number | null }
  | { kind: 'batch-exited'; repoRoot: string; reason: string; code?: number | null; signal?: string | null }
  | { kind: 'cli-fallback'; repoRoot: string; reason: string }
  | { kind: 'oversize-aborted'; repoRoot: string; sizeBytes: number; maxBytes: number }

export type SpawnBatchFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'pipe'>
) => ChildProcessWithoutNullStreams

export type ExecFileBufferFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithBufferEncoding
) => Promise<{ stdout: Buffer; stderr: Buffer }>

export interface GitStateMirrorFileBodyReaderOptions {
  /** Max allowed blob size in bytes. Defaults to `DEFAULT_MAX_FILE_BODY_BYTES` (16 MiB). */
  maxBytes?: number
  /** Per-request timeout in ms for both batch and CLI fallback. Defaults to 10,000 ms. */
  requestTimeoutMs?: number
  /** Bounded grace wait in ms for child exit during dispose. Defaults to 150 ms. */
  disposeTimeoutMs?: number
  /** Idle auto-dispose TTL in ms for remote network paths. Defaults to 90,000 ms (`<= 0` disables). */
  remoteIdleTtlMs?: number
  /** Override remote network filesystem detection (for deterministic unit tests). */
  isRemotePath?: (repoRoot: string) => boolean
  /** Injectable timers for deterministic idle-TTL unit tests. */
  setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void
  /** Git binary resolver (async or sync). Defaults to `'git'`. */
  resolveGitExecutable?: () => Promise<string | null> | string | null
  /** Env factory for spawned git processes. Always hardened with read-only flags. */
  getEnv?: () => NodeJS.ProcessEnv
  /** Platform override for deterministic cross-platform unit tests. */
  platform?: NodeJS.Platform
  /** Optional observability hook for trace/metrics forwarding. */
  onEvent?: (event: FileBodyReaderEvent) => void
  /** Injectable `spawn` for unit tests. */
  spawnFn?: SpawnBatchFn
  /** Injectable buffer-mode `execFile` for unit tests. */
  execFileFn?: ExecFileBufferFn
}

const BATCH_OBJECT_HEADER_RE = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/

const CLI_MISSING_ERROR_RE =
  /does not exist in|exists on disk, but not in|invalid object name|not a valid object name|unknown revision|bad revision|ambiguous argument/i

function noop(): void {
  // Intentionally empty: absorbs stream errors on processes already being torn down.
}

function defaultExecFileBuffer(
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithBufferEncoding
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        rejectPromise(error)
        return
      }
      resolvePromise({
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
        stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr)
      })
    })
  })
}

/**
 * Harden environment variables for strictly read-only git object queries:
 *   - `GIT_OPTIONAL_LOCKS=0` prevents opportunistic `.git/index` lock/rewrite.
 *   - `GIT_TERMINAL_PROMPT=0` prevents interactive prompts from hanging worker threads.
 */
export function hardenBatchGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0'
  }
}

function isWindowsDrivePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p)
}

function isWindowsUncPath(p: string): boolean {
  return /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(p)
}

function stripTrailingSlashes(slashPath: string): string {
  if (slashPath === '/') return '/'
  if (/^[A-Za-z]:\/+$/.test(slashPath)) return `${slashPath.slice(0, 2)}/`
  return slashPath.replace(/\/+$/, '')
}

function normalizeWindowsSlashPath(rawPath: string): string {
  const slash = win32.normalize(rawPath).replace(/\\/g, '/')
  return stripTrailingSlashes(slash)
}

/**
 * Canonical cross-platform repository map key so different slash styles,
 * `.` / `..` / repeated separators, or Windows drive-letter casings map to
 * the same persistent batch process.
 */
export function normalizeFileBodyRepoKey(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = repoRoot.trim()
  if (platform === 'win32' || isWindowsDrivePath(trimmed) || isWindowsUncPath(trimmed)) {
    return normalizeWindowsSlashPath(trimmed).toLowerCase()
  }
  const resolved = trimmed.startsWith('/')
    ? posix.normalize(trimmed)
    : resolvePath(trimmed).replace(/\\/g, '/')
  return stripTrailingSlashes(resolved)
}

/**
 * Normalize a relative or repo-contained absolute path into a POSIX repo-relative
 * path suitable for `HEAD:<path>`. Returns `null` when empty, root-only, NUL-containing,
 * or escaping `repoRoot`.
 */
export function normalizeHeadRelativePath(
  filePath: string,
  repoRoot?: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!filePath || filePath.includes('\0')) return null

  const slashPath = filePath.replace(/\\/g, '/')
  if (slashPath.endsWith('/')) return null

  const winAbs = isWindowsDrivePath(filePath) || isWindowsUncPath(filePath)
  const isAbs = winAbs || slashPath.startsWith('/')
  let relCandidate: string

  if (isAbs) {
    if (!repoRoot) return null
    const winSemantics =
      platform === 'win32' ||
      winAbs ||
      isWindowsDrivePath(repoRoot) ||
      isWindowsUncPath(repoRoot)
    const normRoot = winSemantics
      ? normalizeWindowsSlashPath(repoRoot.trim())
      : stripTrailingSlashes(
          repoRoot.trim().startsWith('/')
            ? posix.normalize(repoRoot.trim())
            : resolvePath(repoRoot).replace(/\\/g, '/')
        )
    const normFile = winSemantics
      ? normalizeWindowsSlashPath(filePath)
      : stripTrailingSlashes(
          slashPath.startsWith('/')
            ? posix.normalize(slashPath)
            : resolvePath(slashPath).replace(/\\/g, '/')
        )
    const rootCompare = winSemantics ? normRoot.toLowerCase() : normRoot
    const fileCompare = winSemantics ? normFile.toLowerCase() : normFile
    const prefix = rootCompare.endsWith('/') ? rootCompare : `${rootCompare}/`
    if (!fileCompare.startsWith(prefix)) return null
    const sliceOffset = normRoot.endsWith('/') ? normRoot.length : normRoot.length + 1
    relCandidate = normFile.slice(sliceOffset)
  } else {
    relCandidate = slashPath
  }

  if (!relCandidate || relCandidate.endsWith('/')) return null

  const normalized = posix.normalize(relCandidate).replace(/^\/+/, '')
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.endsWith('/')
  ) {
    return null
  }
  return normalized
}

/** Build a `HEAD:<posix-rel-path>` object specifier, or `null` if the path is invalid. */
export function buildHeadObjectRef(
  filePath: string,
  repoRoot?: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const rel = normalizeHeadRelativePath(filePath, repoRoot, platform)
  if (!rel) return null
  return `HEAD:${rel}`
}

/**
 * `git cat-file --batch` reads newline-delimited queries on stdin. Refs containing
 * CR, LF, or NUL cannot be framed safely on the batch pipe and must fall back to
 * CLI argv invocation.
 */
export function isBatchSafeRef(ref: string): boolean {
  return ref.length > 0 && !/[\r\n\0]/.test(ref)
}

/** Parse one header line emitted by `git cat-file --batch`. */
export function parseBatchHeaderLine(rawLine: string): ParsedBatchHeader {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  const match = BATCH_OBJECT_HEADER_RE.exec(line)
  if (match) {
    const sizeBytes = Number(match[3])
    if (Number.isSafeInteger(sizeBytes) && sizeBytes >= 0) {
      return {
        kind: 'object',
        oid: match[1],
        objectType: match[2] as GitObjectType,
        sizeBytes
      }
    }
    return { kind: 'invalid', raw: line }
  }
  if (line.endsWith(' missing')) return { kind: 'missing' }
  if (line.endsWith(' ambiguous')) return { kind: 'ambiguous' }
  return { kind: 'invalid', raw: line }
}

/** Classify a CLI `git show` error into missing-object, oversize, or generic failure. */
export function classifyCliShowError(error: unknown): 'missing' | 'too-large' | 'error' {
  const err = error as { code?: unknown; stderr?: unknown; message?: unknown } | null
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'too-large'
  }
  const stderrText = Buffer.isBuffer(err?.stderr)
    ? err.stderr.toString('utf8')
    : typeof err?.stderr === 'string'
      ? err.stderr
      : ''
  const messageText = typeof err?.message === 'string' ? err.message : String(error ?? '')
  if (CLI_MISSING_ERROR_RE.test(`${stderrText}\n${messageText}`)) {
    return 'missing'
  }
  return 'error'
}

/**
 * Linear-time chunk queue for streaming `git cat-file --batch` stdout framing.
 * Avoids repeated O(N^2) `Buffer.concat` reallocations when reading large blobs.
 */
export class ByteQueue {
  private chunks: Buffer[] = []
  private totalBytes = 0

  get size(): number {
    return this.totalBytes
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.chunks.push(chunk)
    this.totalBytes += chunk.length
  }

  clear(): void {
    this.chunks = []
    this.totalBytes = 0
  }

  /**
   * Read and consume up to the next LF (`0x0a`). Returns the line without LF as
   * UTF-8, or `null` if no LF is buffered yet.
   */
  readLineLf(): string | null {
    let prefixBytes = 0
    for (let i = 0; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i]
      const nlIdx = chunk.indexOf(LF)
      if (nlIdx >= 0) {
        const lineLen = prefixBytes + nlIdx
        const lineBuf = this.consumeExact(lineLen)
        this.discardExact(1) // trailing LF
        return lineBuf.toString('utf8')
      }
      prefixBytes += chunk.length
    }
    return null
  }

  /**
   * Consume `bodyBytes` followed by a mandatory trailing LF byte.
   * Returns `null` if fewer than `bodyBytes + 1` bytes are currently buffered.
   */
  consumeBodyWithTrailingLf(bodyBytes: number): { ok: true; body: Buffer } | { ok: false } | null {
    if (this.totalBytes < bodyBytes + 1) return null
    const body = bodyBytes === 0 ? Buffer.alloc(0) : this.consumeExact(bodyBytes)
    const trailing = this.consumeExact(1)
    if (trailing[0] !== LF) {
      return { ok: false }
    }
    return { ok: true, body }
  }

  /**
   * Discard `bodyBytes` followed by a mandatory trailing LF byte without allocating
   * a body buffer (used to drain small non-blob objects like `tree` / `commit`).
   */
  discardBodyWithTrailingLf(bodyBytes: number): { ok: true } | { ok: false } | null {
    if (this.totalBytes < bodyBytes + 1) return null
    if (bodyBytes > 0) this.discardExact(bodyBytes)
    const trailing = this.consumeExact(1)
    return trailing[0] === LF ? { ok: true } : { ok: false }
  }

  private consumeExact(byteCount: number): Buffer {
    if (byteCount === 0) return Buffer.alloc(0)
    const out = Buffer.allocUnsafe(byteCount)
    let offset = 0
    while (offset < byteCount) {
      const head = this.chunks[0]
      const remaining = byteCount - offset
      if (head.length <= remaining) {
        head.copy(out, offset, 0, head.length)
        offset += head.length
        this.chunks.shift()
      } else {
        head.copy(out, offset, 0, remaining)
        this.chunks[0] = head.subarray(remaining)
        offset += remaining
      }
    }
    this.totalBytes -= byteCount
    return out
  }

  private discardExact(byteCount: number): void {
    let remaining = byteCount
    while (remaining > 0) {
      const head = this.chunks[0]
      if (head.length <= remaining) {
        remaining -= head.length
        this.chunks.shift()
      } else {
        this.chunks[0] = head.subarray(remaining)
        remaining = 0
      }
    }
    this.totalBytes -= byteCount
  }
}

class BatchTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BatchTransportError'
  }
}

class BatchDisposedError extends Error {
  constructor() {
    super('cat-file --batch process was disposed')
    this.name = 'BatchDisposedError'
  }
}

class BatchDubiousOwnershipRetryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BatchDubiousOwnershipRetryError'
  }
}

type BatchReadOutcome =
  | { status: 'ok'; content: Buffer; sizeBytes: number }
  | { status: 'missing'; content: null; sizeBytes: null }
  | { status: 'too-large'; content: null; sizeBytes: number }
  | { status: 'non-blob'; content: null; sizeBytes: number }

interface PendingBatchRequest {
  maxBytes: number
  header: { objectType: GitObjectType; sizeBytes: number } | null
  timer: ReturnType<typeof setTimeout> | null
  resolve: (outcome: BatchReadOutcome) => void
  reject: (error: unknown) => void
}

interface RepoProcessCallbacks {
  spawnFn: SpawnBatchFn
  getEnv: () => NodeJS.ProcessEnv
  platform: NodeJS.Platform
  disposeTimeoutMs: number
  isRemote: boolean
  remoteIdleTtlMs: number
  setTimeoutFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void
  onSpawned: (repoRoot: string, pid: number | null) => void
  onExited: (repoRoot: string, reason: string, code?: number | null, signal?: string | null) => void
  onOversizeAborted: (repoRoot: string, sizeBytes: number, maxBytes: number) => void
  onIdleEvict: () => void
}

const STDIN_ERROR_CLOSE_GRACE_MS = 50

class RepoHeadBatchProcess {
  readonly repoRoot: string
  private readonly callbacks: RepoProcessCallbacks
  private proc: ChildProcessWithoutNullStreams | null = null
  private readonly queue = new ByteQueue()
  private pending: PendingBatchRequest | null = null
  private tail: Promise<void> = Promise.resolve()
  private readonly dyingProcs = new Set<Promise<void>>()
  private readonly detachListeners = new WeakMap<ChildProcessWithoutNullStreams, () => void>()
  private epoch = 0
  private stderrTail = ''
  private stdinError: Error | null = null
  private stdinErrorGraceTimer: ReturnType<typeof setTimeout> | null = null
  private useHardenedSafeDirectory = false
  private hardenedTargetRoot: string | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightReads = 0
  private disposed = false

  constructor(repoRoot: string, callbacks: RepoProcessCallbacks) {
    this.repoRoot = repoRoot
    this.callbacks = callbacks
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.callbacks.clearTimeoutFn(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimerIfNeeded(): void {
    this.clearIdleTimer()
    if (this.disposed) return
    if (!this.callbacks.isRemote) return
    if (!(this.callbacks.remoteIdleTtlMs > 0)) return
    if (this.inFlightReads > 0) return
    if (!this.proc || this.proc.killed || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      return
    }
    this.idleTimer = this.callbacks.setTimeoutFn(() => {
      this.idleTimer = null
      if (this.disposed || this.inFlightReads > 0) return
      const proc = this.proc
      if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) return
      this.disposed = true
      this.epoch += 1
      this.clearStdinErrorState()
      this.proc = null
      this.queue.clear()
      this.terminateProcess(proc)
      this.callbacks.onExited(this.repoRoot, 'idle-ttl', null, null)
      this.callbacks.onIdleEvict()
    }, this.callbacks.remoteIdleTtlMs)
    this.idleTimer?.unref?.()
  }

  recycleForStaleHead(): void {
    if (this.disposed) return
    this.clearIdleTimer()
    const hadProc = Boolean(this.proc)
    this.recycleCurrentProc()
    if (hadProc) {
      this.callbacks.onExited(this.repoRoot, 'head-missing-recycle', null, null)
    }
  }

  get activePid(): number | null {
    if (this.disposed || !this.proc || this.proc.killed || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      return null
    }
    return typeof this.proc.pid === 'number' ? this.proc.pid : null
  }

  read(
    ref: string,
    gitExecutable: string,
    maxBytes: number,
    requestTimeoutMs: number
  ): Promise<BatchReadOutcome> {
    if (this.disposed) {
      return Promise.reject(new BatchDisposedError())
    }
    this.clearIdleTimer()
    this.inFlightReads += 1
    const startEpoch = this.epoch
    const run = (): Promise<BatchReadOutcome> =>
      new Promise<BatchReadOutcome>((resolvePromise, rejectPromise) => {
        if (this.disposed || this.epoch !== startEpoch) {
          rejectPromise(new BatchDisposedError())
          return
        }

        let proc: ChildProcessWithoutNullStreams
        try {
          proc = this.ensureProc(gitExecutable)
        } catch (error) {
          rejectPromise(new BatchTransportError(`failed to spawn cat-file --batch: ${String(error)}`))
          return
        }

        const pending: PendingBatchRequest = {
          maxBytes,
          header: null,
          timer: null,
          resolve: resolvePromise,
          reject: rejectPromise
        }

        if (requestTimeoutMs > 0) {
          pending.timer = setTimeout(() => {
            if (this.pending !== pending) return
            this.handleProcFailure(
              proc,
              'timeout',
              new BatchTransportError(`cat-file --batch timed out after ${requestTimeoutMs}ms`)
            )
          }, requestTimeoutMs)
          pending.timer.unref?.()
        }

        this.pending = pending

        try {
          proc.stdin.write(`${ref}\n`)
        } catch (error) {
          this.handleProcFailure(
            proc,
            'stdin-write-error',
            new BatchTransportError(`cat-file --batch stdin write failed: ${String(error)}`)
          )
        }
      })

    const result = this.tail.then(run, run).finally(() => {
      this.inFlightReads = Math.max(0, this.inFlightReads - 1)
      if (!this.disposed && this.inFlightReads === 0) {
        this.armIdleTimerIfNeeded()
      }
    })
    this.tail = result.then(noop, noop)
    return result
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.epoch += 1
    this.clearIdleTimer()
    this.clearStdinErrorState()
    const active = this.pending
    this.pending = null
    if (active) {
      if (active.timer) clearTimeout(active.timer)
      active.reject(new BatchDisposedError())
    }
    this.queue.clear()

    const proc = this.proc
    this.proc = null
    if (proc) {
      this.terminateProcess(proc)
    }

    if (this.dyingProcs.size === 0) return Promise.resolve()
    return Promise.all(Array.from(this.dyingProcs)).then(noop, noop)
  }

  private clearStdinErrorState(): void {
    this.stdinError = null
    if (this.stdinErrorGraceTimer) {
      clearTimeout(this.stdinErrorGraceTimer)
      this.stdinErrorGraceTimer = null
    }
  }

  private ensureProc(gitExecutable: string): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new BatchDisposedError()
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.proc.signalCode === null) {
      return this.proc
    }

    const baseArgs = ['-c', 'core.quotepath=false', 'cat-file', '--batch']
    let spawnArgs = baseArgs
    if (this.useHardenedSafeDirectory) {
      try {
        spawnArgs = buildHardenedReadOnlyGitArgs(
          this.hardenedTargetRoot || this.repoRoot,
          baseArgs,
          this.callbacks.platform
        )
      } catch {
        spawnArgs = baseArgs
      }
    }
    this.stderrTail = ''
    this.clearStdinErrorState()
    const proc = this.callbacks.spawnFn(
      gitExecutable,
      spawnArgs,
      {
        cwd: this.repoRoot,
        env: hardenBatchGitEnv(this.callbacks.getEnv()),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }
    )

    this.proc = proc
    this.queue.clear()
    this.callbacks.onSpawned(this.repoRoot, typeof proc.pid === 'number' ? proc.pid : null)

    const onStdoutData = (chunk: Buffer): void => {
      if (this.proc !== proc) return
      this.onStdoutData(proc, chunk)
    }
    const onStdoutError = (error: Error): void => {
      if (this.proc !== proc) return
      this.handleProcFailure(proc, 'stdout-error', new BatchTransportError(`stdout error: ${String(error)}`))
    }
    // P0-2 fix: absorb rapid exit-128 stdin EPIPE without uncaught errors AND
    // allow `'close'` a brief grace window to finish draining stderr before
    // falling back, so dubious-ownership recovery still triggers cleanly.
    const onStdinError = (error: Error): void => {
      if (this.proc !== proc) return
      this.stdinError = error
      if (!this.stdinErrorGraceTimer) {
        this.stdinErrorGraceTimer = setTimeout(() => {
          this.stdinErrorGraceTimer = null
          if (this.proc !== proc) return
          const recorded = this.stdinError ?? error
          this.handleProcFailure(proc, 'stdin-error', new BatchTransportError(`stdin error: ${String(recorded)}`))
        }, STDIN_ERROR_CLOSE_GRACE_MS)
        this.stdinErrorGraceTimer.unref?.()
      }
    }
    const onStderrData = (chunk: Buffer): void => {
      if (this.proc !== proc) return
      const next = this.stderrTail + chunk.toString('utf8')
      this.stderrTail = next.length > 2048 ? next.slice(-2048) : next
    }
    // P0-2 fix: listen to `'close'` instead of `'exit'` so stdout/stderr pipes
    // finish draining before checking `isDubiousOwnershipError(this.stderrTail)`.
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.proc !== proc) return
      const stderr = this.stderrTail
      const recordedStdinErr = this.stdinError
      this.clearStdinErrorState()
      if (!this.useHardenedSafeDirectory && isDubiousOwnershipError(stderr)) {
        this.useHardenedSafeDirectory = true
        this.hardenedTargetRoot =
          extractDubiousOwnershipPath(stderr) ||
          resolveWindowsSmbUncPath(this.repoRoot, { platform: this.callbacks.platform }) ||
          this.repoRoot
        this.handleProcFailure(
          proc,
          'dubious-ownership',
          new BatchDubiousOwnershipRetryError(stderr),
          code,
          signal
        )
        return
      }
      if (recordedStdinErr) {
        this.handleProcFailure(
          proc,
          'stdin-error',
          new BatchTransportError(`stdin error: ${String(recordedStdinErr)}`),
          code,
          signal
        )
        return
      }
      this.handleProcFailure(
        proc,
        'close',
        new BatchTransportError(`cat-file --batch closed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
        code,
        signal
      )
    }
    const onError = (error: Error): void => {
      if (this.proc !== proc) return
      this.handleProcFailure(proc, 'error', new BatchTransportError(`process error: ${String(error)}`))
    }

    proc.stdout.on('data', onStdoutData)
    proc.stdout.on('error', onStdoutError)
    // Drain stderr continuously while retaining a bounded tail for dubious-ownership detection.
    proc.stderr.on('data', onStderrData)
    proc.stderr.on('error', noop)
    proc.stdin.on('error', onStdinError)
    proc.on('close', onClose)
    proc.on('error', onError)

    this.detachListeners.set(proc, () => {
      proc.stdout.off('data', onStdoutData)
      proc.stdout.off('error', onStdoutError)
      proc.stderr.off('data', onStderrData)
      proc.stdin.off('error', onStdinError)
      proc.off('close', onClose)
      proc.off('error', onError)
    })

    return proc
  }

  private onStdoutData(proc: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    this.queue.push(chunk)

    for (;;) {
      const pending = this.pending
      if (!pending || this.proc !== proc) return

      if (!pending.header) {
        const line = this.queue.readLineLf()
        if (line === null) {
          if (this.queue.size > MAX_BATCH_HEADER_LINE_BYTES) {
            this.handleProcFailure(
              proc,
              'header-overflow',
              new BatchTransportError('cat-file --batch header exceeded maximum line length')
            )
          }
          return
        }

        const parsed = parseBatchHeaderLine(line)
        if (parsed.kind === 'missing') {
          this.resolvePending(pending, { status: 'missing', content: null, sizeBytes: null })
          continue
        }
        if (parsed.kind === 'ambiguous' || parsed.kind === 'invalid') {
          this.handleProcFailure(
            proc,
            'protocol-desync',
            new BatchTransportError(`unexpected cat-file --batch header: ${line.slice(0, 120)}`)
          )
          return
        }

        // Enforce maxBytes immediately at header time so oversized blobs are never buffered.
        if (parsed.sizeBytes > pending.maxBytes) {
          this.callbacks.onOversizeAborted(this.repoRoot, parsed.sizeBytes, pending.maxBytes)
          this.recycleCurrentProc()
          this.resolvePending(pending, {
            status: parsed.objectType === 'blob' ? 'too-large' : 'non-blob',
            content: null,
            sizeBytes: parsed.sizeBytes
          })
          return
        }

        pending.header = { objectType: parsed.objectType, sizeBytes: parsed.sizeBytes }
      }

      const { objectType, sizeBytes } = pending.header
      if (objectType !== 'blob') {
        const drained = this.queue.discardBodyWithTrailingLf(sizeBytes)
        if (drained === null) return
        if (!drained.ok) {
          this.handleProcFailure(
            proc,
            'protocol-desync',
            new BatchTransportError('cat-file --batch missing trailing LF after non-blob object')
          )
          return
        }
        this.resolvePending(pending, { status: 'non-blob', content: null, sizeBytes })
        continue
      }

      const consumed = this.queue.consumeBodyWithTrailingLf(sizeBytes)
      if (consumed === null) return
      if (!consumed.ok) {
        this.handleProcFailure(
          proc,
          'protocol-desync',
          new BatchTransportError('cat-file --batch missing trailing LF after blob body')
        )
        return
      }
      this.resolvePending(pending, { status: 'ok', content: consumed.body, sizeBytes })
    }
  }

  private resolvePending(pending: PendingBatchRequest, outcome: BatchReadOutcome): void {
    if (this.pending === pending) {
      this.pending = null
    }
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    pending.resolve(outcome)
  }

  private recycleCurrentProc(): void {
    this.clearIdleTimer()
    this.clearStdinErrorState()
    const proc = this.proc
    this.proc = null
    this.queue.clear()
    if (proc) {
      this.terminateProcess(proc)
    }
  }

  private handleProcFailure(
    proc: ChildProcessWithoutNullStreams,
    reason: string,
    error: Error,
    code?: number | null,
    signal?: string | null
  ): void {
    if (this.proc === proc) {
      this.clearIdleTimer()
      this.clearStdinErrorState()
      this.proc = null
      this.queue.clear()
      this.terminateProcess(proc)
      this.callbacks.onExited(this.repoRoot, reason, code, signal)
    }

    const pending = this.pending
    this.pending = null
    if (pending) {
      if (pending.timer) {
        clearTimeout(pending.timer)
        pending.timer = null
      }
      pending.reject(error)
    }
  }

  private terminateProcess(proc: ChildProcessWithoutNullStreams): Promise<void> {
    const detach = this.detachListeners.get(proc)
    if (detach) {
      this.detachListeners.delete(proc)
      detach()
    }
    proc.stdout.on('error', noop)
    proc.stderr.on('error', noop)
    proc.stdin.on('error', noop)
    proc.on('error', noop)

    const alreadyExited = proc.exitCode !== null || proc.signalCode !== null
    const hasOpenStdin = Boolean(proc.stdin && !proc.stdin.destroyed)
    // On Windows, `cmd\git.exe` is a wrapper shim around `mingw64\bin\git.exe`.
    // Closing stdin first lets `mingw64\bin\git.exe` exit cleanly on EOF and
    // release the Windows `cwd` directory handle BEFORE `cmd\git.exe` exits;
    // `forceKillTimer` escalates to `proc.kill('SIGKILL')` only if still alive.
    const useWindowsEofGrace = !alreadyExited && this.callbacks.platform === 'win32' && hasOpenStdin
    const exitPromise = alreadyExited
      ? Promise.resolve()
      : new Promise<void>((resolveExit) => {
          let settled = false
          let forceKillTimer: ReturnType<typeof setTimeout> | null = null
          let deadlineTimer: ReturnType<typeof setTimeout> | null = null
          const finish = (): void => {
            if (settled) return
            settled = true
            if (forceKillTimer) clearTimeout(forceKillTimer)
            if (deadlineTimer) clearTimeout(deadlineTimer)
            try { proc.stdin.destroy() } catch { /* ignore */ }
            resolveExit()
          }
          proc.once('exit', finish)
          proc.once('close', finish)

          const escalateMs = Math.max(10, Math.floor(this.callbacks.disposeTimeoutMs / 2))
          forceKillTimer = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
              try { proc.kill('SIGKILL') } catch { /* already gone */ }
            }
          }, escalateMs)
          forceKillTimer.unref?.()

          deadlineTimer = setTimeout(finish, this.callbacks.disposeTimeoutMs)
          deadlineTimer.unref?.()
        })

    try { proc.stdin.end() } catch { /* ignore */ }
    try { proc.stdin.destroy() } catch { /* ignore */ }
    try { proc.stdout.destroy() } catch { /* ignore */ }
    try { proc.stderr.destroy() } catch { /* ignore */ }
    if (!alreadyExited && !useWindowsEofGrace) {
      try { proc.kill() } catch { /* ignore */ }
    }

    this.dyingProcs.add(exitPromise)
    void exitPromise.finally(() => {
      this.dyingProcs.delete(exitPromise)
    })
    return exitPromise
  }
}

/**
 * Per-repo manager of persistent `git cat-file --batch` processes for reading
 * `HEAD:<file>` blobs in GitStateMirror.
 */
export class GitStateMirrorFileBodyReader {
  private readonly byRepo = new Map<string, RepoHeadBatchProcess>()
  private readonly defaultMaxBytes: number
  private readonly defaultRequestTimeoutMs: number
  private readonly disposeTimeoutMs: number
  private readonly remoteIdleTtlMs: number
  private readonly isRemotePathFn: (repoRoot: string) => boolean
  private readonly setTimeoutFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void
  private readonly resolveGitExecutableFn: () => Promise<string | null> | string | null
  private readonly getEnvFn: () => NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly onEvent?: (event: FileBodyReaderEvent) => void
  private readonly spawnFn: SpawnBatchFn
  private readonly execFileFn: ExecFileBufferFn
  private readonly repoEpochs = new Map<string, number>()
  private readonly pendingDisposals = new Set<Promise<void>>()
  private readonly pendingDisposalsByRepo = new Map<string, Set<Promise<void>>>()
  private globalEpoch = 0

  private batchSpawns = 0
  private batchReads = 0
  private cliFallbacks = 0
  private oversizeAborts = 0

  constructor(options: GitStateMirrorFileBodyReaderOptions = {}) {
    this.defaultMaxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BODY_BYTES
    this.defaultRequestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.disposeTimeoutMs = options.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS
    const requestedIdleTtl = options.remoteIdleTtlMs ?? REMOTE_BATCH_IDLE_TTL_MS
    this.remoteIdleTtlMs =
      typeof requestedIdleTtl === 'number' && Number.isFinite(requestedIdleTtl) && requestedIdleTtl > 0
        ? Math.floor(requestedIdleTtl)
        : 0
    this.platform = options.platform ?? process.platform
    this.isRemotePathFn =
      options.isRemotePath ?? ((root: string) => isRemoteNetworkPath(root, { platform: this.platform }))
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout
    this.resolveGitExecutableFn = options.resolveGitExecutable ?? (() => 'git')
    this.getEnvFn = options.getEnv ?? (() => process.env)
    this.onEvent = options.onEvent
    this.spawnFn = options.spawnFn ?? spawn
    this.execFileFn = options.execFileFn ?? defaultExecFileBuffer
  }

  /**
   * Read `HEAD:<filePath>` bytes from `repoRoot`, returning `null` for missing,
   * untracked, non-blob, oversized, invalid, or unavailable reads.
   */
  async readHeadFile(
    repoRoot: string,
    filePath: string,
    options?: ReadHeadFileOptions
  ): Promise<Buffer | null> {
    const result = await this.readHeadFileDetailed(repoRoot, filePath, options)
    return result.content
  }

  /**
   * Read `HEAD:<filePath>` with full status and transport telemetry.
   */
  async readHeadFileDetailed(
    repoRoot: string,
    filePath: string,
    options?: ReadHeadFileOptions
  ): Promise<ReadHeadFileResult> {
    const ref = buildHeadObjectRef(filePath, repoRoot, this.platform)
    if (!ref) {
      return {
        status: 'invalid-path',
        content: null,
        sizeBytes: null,
        source: 'none',
        fallbackUsed: false
      }
    }

    const requestedMax = options?.maxBytes
    const maxBytes =
      typeof requestedMax === 'number' && Number.isFinite(requestedMax) && requestedMax >= 0
        ? Math.floor(requestedMax)
        : this.defaultMaxBytes
    const requestedTimeout = options?.requestTimeoutMs
    const requestTimeoutMs =
      typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout >= 0
        ? Math.floor(requestedTimeout)
        : this.defaultRequestTimeoutMs
    const repoKey = normalizeFileBodyRepoKey(repoRoot, this.platform)
    const startGlobalEpoch = this.globalEpoch
    const startRepoEpoch = this.repoEpochs.get(repoKey) ?? 0

    let gitExecutable: string | null = null
    try {
      gitExecutable = await this.resolveGitExecutableFn()
    } catch {
      gitExecutable = null
    }
    if (!gitExecutable || this.wasDisposedSince(repoKey, startGlobalEpoch, startRepoEpoch)) {
      return {
        status: 'unavailable',
        content: null,
        sizeBytes: null,
        source: 'none',
        fallbackUsed: false
      }
    }

    if (isBatchSafeRef(ref)) {
      const entry = this.getOrCreateRepo(repoKey, repoRoot)
      try {
        let outcome: BatchReadOutcome
        try {
          outcome = await entry.read(ref, gitExecutable, maxBytes, requestTimeoutMs)
        } catch (firstError) {
          if (firstError instanceof BatchDubiousOwnershipRetryError && !this.wasDisposedSince(repoKey, startGlobalEpoch, startRepoEpoch)) {
            outcome = await entry.read(ref, gitExecutable, maxBytes, requestTimeoutMs)
          } else {
            throw firstError
          }
        }
        if (
          outcome.status === 'missing' &&
          this.isRemotePathFn(repoRoot) &&
          !this.wasDisposedSince(repoKey, startGlobalEpoch, startRepoEpoch)
        ) {
          entry.recycleForStaleHead()
          outcome = await entry.read(ref, gitExecutable, maxBytes, requestTimeoutMs)
        }
        this.batchReads += 1
        return {
          status: outcome.status,
          content: outcome.content,
          sizeBytes: outcome.sizeBytes,
          source: 'batch',
          fallbackUsed: false
        }
      } catch (error) {
        if (error instanceof BatchDisposedError || this.wasDisposedSince(repoKey, startGlobalEpoch, startRepoEpoch)) {
          return {
            status: 'unavailable',
            content: null,
            sizeBytes: null,
            source: 'none',
            fallbackUsed: false
          }
        }
        const reason = error instanceof Error ? error.message : String(error)
        return this.readViaCliFallback(repoRoot, gitExecutable, ref, maxBytes, requestTimeoutMs, reason)
      }
    }

    return this.readViaCliFallback(
      repoRoot,
      gitExecutable,
      ref,
      maxBytes,
      requestTimeoutMs,
      'ref-not-batch-safe'
    )
  }

  /** Return the live OS PID of the persistent batch child for `repoRoot`, or `null`. */
  getActiveProcessPid(repoRoot: string): number | null {
    const key = normalizeFileBodyRepoKey(repoRoot, this.platform)
    return this.byRepo.get(key)?.activePid ?? null
  }

  /** Snapshot operational counters for telemetry and spawn-reuse verification. */
  getStats(): FileBodyReaderStats {
    let activeProcesses = 0
    for (const entry of this.byRepo.values()) {
      if (entry.activePid !== null) activeProcesses += 1
    }
    return {
      batchSpawns: this.batchSpawns,
      batchReads: this.batchReads,
      cliFallbacks: this.cliFallbacks,
      oversizeAborts: this.oversizeAborts,
      activeProcesses
    }
  }

  /** Tear down the persistent batch child for one repository and await bounded exit. */
  disposeRepo(repoRoot: string): Promise<void> {
    const key = normalizeFileBodyRepoKey(repoRoot, this.platform)
    this.repoEpochs.set(key, (this.repoEpochs.get(key) ?? 0) + 1)
    const entry = this.byRepo.get(key)
    if (entry) {
      this.byRepo.delete(key)
      this.trackDisposal(key, entry.dispose())
    }
    const inFlight = this.pendingDisposalsByRepo.get(key)
    if (!inFlight || inFlight.size === 0) return Promise.resolve()
    return Promise.all(Array.from(inFlight)).then(noop, noop)
  }

  /** Tear down all persistent batch children in parallel and await bounded exit. */
  disposeAll(): Promise<void> {
    this.globalEpoch += 1
    const entries = Array.from(this.byRepo.entries())
    this.byRepo.clear()
    this.repoEpochs.clear()
    for (const [key, entry] of entries) {
      this.trackDisposal(key, entry.dispose())
    }
    if (this.pendingDisposals.size === 0) return Promise.resolve()
    return Promise.all(Array.from(this.pendingDisposals)).then(noop, noop)
  }

  private trackDisposal(repoKey: string, promise: Promise<void>): Promise<void> {
    const settled = promise.then(noop, noop)
    this.pendingDisposals.add(settled)
    let repoSet = this.pendingDisposalsByRepo.get(repoKey)
    if (!repoSet) {
      repoSet = new Set()
      this.pendingDisposalsByRepo.set(repoKey, repoSet)
    }
    repoSet.add(settled)
    void settled.finally(() => {
      this.pendingDisposals.delete(settled)
      const current = this.pendingDisposalsByRepo.get(repoKey)
      if (current) {
        current.delete(settled)
        if (current.size === 0) {
          this.pendingDisposalsByRepo.delete(repoKey)
        }
      }
    })
    return settled
  }

  private wasDisposedSince(repoKey: string, startGlobalEpoch: number, startRepoEpoch: number): boolean {
    if (this.globalEpoch !== startGlobalEpoch) return true
    return (this.repoEpochs.get(repoKey) ?? 0) !== startRepoEpoch
  }

  private getOrCreateRepo(repoKey: string, repoRoot: string): RepoHeadBatchProcess {
    let entry = this.byRepo.get(repoKey)
    if (!entry) {
      const created = new RepoHeadBatchProcess(repoRoot, {
        spawnFn: this.spawnFn,
        getEnv: this.getEnvFn,
        platform: this.platform,
        disposeTimeoutMs: this.disposeTimeoutMs,
        isRemote: this.isRemotePathFn(repoRoot),
        remoteIdleTtlMs: this.remoteIdleTtlMs,
        setTimeoutFn: this.setTimeoutFn,
        clearTimeoutFn: this.clearTimeoutFn,
        onSpawned: (root, pid) => {
          this.batchSpawns += 1
          this.onEvent?.({ kind: 'batch-spawned', repoRoot: root, pid })
        },
        onExited: (root, reason, code, signal) => {
          this.onEvent?.({ kind: 'batch-exited', repoRoot: root, reason, code, signal })
        },
        onOversizeAborted: (root, sizeBytes, maxBytes) => {
          this.oversizeAborts += 1
          this.onEvent?.({ kind: 'oversize-aborted', repoRoot: root, sizeBytes, maxBytes })
        },
        onIdleEvict: () => {
          if (this.byRepo.get(repoKey) === created) {
            this.byRepo.delete(repoKey)
          }
        }
      })
      entry = created
      this.byRepo.set(repoKey, entry)
    }
    return entry
  }

  private async readViaCliFallback(
    repoRoot: string,
    gitExecutable: string,
    ref: string,
    maxBytes: number,
    requestTimeoutMs: number,
    reason: string
  ): Promise<ReadHeadFileResult> {
    this.cliFallbacks += 1
    this.onEvent?.({ kind: 'cli-fallback', repoRoot, reason })
    const execOpts: ExecFileOptionsWithBufferEncoding = {
      cwd: repoRoot,
      env: hardenBatchGitEnv(this.getEnvFn()),
      timeout: requestTimeoutMs,
      maxBuffer: maxBytes,
      encoding: 'buffer',
      windowsHide: true
    }
    const baseShowArgs = ['-c', 'core.quotepath=false', 'show', ref]
    try {
      let stdout: Buffer
      try {
        ;({ stdout } = await this.execFileFn(gitExecutable, baseShowArgs, execOpts))
      } catch (firstError) {
        if (isDubiousOwnershipError(firstError)) {
          const targetRoot =
            extractDubiousOwnershipPath(firstError) ||
            resolveWindowsSmbUncPath(repoRoot, { platform: this.platform }) ||
            repoRoot
          const hardenedArgs = buildHardenedReadOnlyGitArgs(targetRoot, baseShowArgs, this.platform)
          ;({ stdout } = await this.execFileFn(gitExecutable, hardenedArgs, execOpts))
        } else {
          throw firstError
        }
      }
      if (stdout.length > maxBytes) {
        return {
          status: 'too-large',
          content: null,
          sizeBytes: stdout.length,
          source: 'cli-fallback',
          fallbackUsed: true
        }
      }
      return {
        status: 'ok',
        content: stdout,
        sizeBytes: stdout.length,
        source: 'cli-fallback',
        fallbackUsed: true
      }
    } catch (error) {
      const kind = classifyCliShowError(error)
      return {
        status: kind,
        content: null,
        sizeBytes: null,
        source: 'cli-fallback',
        fallbackUsed: true
      }
    }
  }
}
