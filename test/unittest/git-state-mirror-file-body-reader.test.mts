/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-file-body-reader.test.mts
 *
 * Verifies the worker-thread-safe persistent `git cat-file --batch` reader used
 * by GitStateMirror (`readFileBody`):
 *   - Pure path normalization, ref safety, header parsing, and chunk framing
 *   - Single persistent process reuse across sequential + concurrent reads
 *   - Missing, untracked, non-blob, and unborn-HEAD handling
 *   - Header-time large-file size cap enforcement without CLI fallback
 *   - Automatic recovery & CLI `git show` fallback on batch process death
 *   - Clean bounded teardown via `disposeRepo` / `disposeAll` with zero zombies
 *   - Zero `electron` / `git-utils` imports (worker-thread bundle safety)
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

import {
  ByteQueue,
  DEFAULT_MAX_FILE_BODY_BYTES,
  GitStateMirrorFileBodyReader,
  buildHeadObjectRef,
  classifyCliShowError,
  hardenBatchGitEnv,
  isBatchSafeRef,
  normalizeFileBodyRepoKey,
  normalizeHeadRelativePath,
  parseBatchHeaderLine,
  type SpawnBatchFn
} from '../../electron/main/git-state-mirror-file-body-reader.ts'

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

function createTempGitRepo(prefix: string, options: { withInitialCommit?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  gitSync(dir, ['init'])
  // Pin line endings inside local repo config before adding any files so
  // Windows contributors with global core.autocrlf=true see identical bytes.
  gitSync(dir, ['config', 'core.autocrlf', 'false'])
  gitSync(dir, ['config', 'core.safecrlf', 'false'])
  gitSync(dir, ['config', 'user.name', 'Test Author'])
  gitSync(dir, ['config', 'user.email', 'test@example.com'])

  if (options.withInitialCommit !== false) {
    writeFileSync(join(dir, 'README.md'), 'initial readme\n', 'utf8')
    gitSync(dir, ['add', 'README.md'])
    gitSync(dir, ['commit', '-m', 'initial commit'])
  }
  return dir
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return code === 'EPERM'
  }
}

async function waitForPidExit(pid: number, timeoutMs = 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return !isPidAlive(pid)
}

function createFakeChildProcess(options: {
  onStdinWrite?: (chunk: Buffer, proc: FakeChildProcess) => void
  pid?: number
  exitDelayMs?: number
} = {}): FakeChildProcess {
  const proc = new FakeChildProcess(options.pid ?? 999_999, options.onStdinWrite, options.exitDelayMs)
  return proc
}

class FakeChildProcess extends EventEmitter {
  readonly pid: number
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private readonly exitDelayMs: number

  constructor(
    pid: number,
    onStdinWrite?: (chunk: Buffer, proc: FakeChildProcess) => void,
    exitDelayMs = 0
  ) {
    super()
    this.pid = pid
    this.exitDelayMs = exitDelayMs
    if (onStdinWrite) {
      this.stdin.on('data', (chunk: Buffer) => onStdinWrite(chunk, this))
    }
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false
    this.killed = true
    const emitExit = (): void => {
      if (this.exitCode !== null || this.signalCode !== null) return
      this.signalCode = signal
      this.emit('exit', null, signal)
      this.emit('close', null, signal)
    }
    if (this.exitDelayMs > 0) {
      setTimeout(emitExit, this.exitDelayMs)
    } else {
      queueMicrotask(emitExit)
    }
    return true
  }

  crash(code = 1): void {
    if (this.exitCode !== null || this.signalCode !== null) return
    this.exitCode = code
    queueMicrotask(() => {
      this.emit('exit', code, null)
      this.emit('close', code, null)
    })
  }
}

// ---------------------------------------------------------------------------
// Pure logic tests (no git process I/O)
// ---------------------------------------------------------------------------

test('FBR-U01: path normalization, repo key canonicalization, and ref safety across platforms', () => {
  assert.equal(normalizeFileBodyRepoKey('C:\\Work\\Repo\\', 'win32'), 'c:/work/repo')
  assert.equal(normalizeFileBodyRepoKey('C:\\Work\\sub\\..\\Repo\\', 'win32'), 'c:/work/repo')
  assert.equal(normalizeFileBodyRepoKey('C:\\Work\\\\Repo', 'win32'), 'c:/work/repo')
  assert.equal(normalizeFileBodyRepoKey('C:/Work/./Repo/', 'win32'), 'c:/work/repo')
  assert.equal(normalizeFileBodyRepoKey('c:/work/repo', 'win32'), 'c:/work/repo')
  assert.equal(normalizeFileBodyRepoKey('\\\\Server\\Share\\sub\\..\\Repo\\', 'win32'), '//server/share/repo')
  assert.equal(normalizeFileBodyRepoKey('//server/share//repo/', 'win32'), '//server/share/repo')
  assert.equal(normalizeFileBodyRepoKey('/work/repo///', 'darwin'), '/work/repo')

  assert.equal(normalizeHeadRelativePath('src/index.ts'), 'src/index.ts')
  assert.equal(normalizeHeadRelativePath('./src/index.ts'), 'src/index.ts')
  assert.equal(normalizeHeadRelativePath('src\\nested\\file.ts', undefined, 'win32'), 'src/nested/file.ts')
  assert.equal(normalizeHeadRelativePath('dir with spaces/file (1).txt'), 'dir with spaces/file (1).txt')
  assert.equal(normalizeHeadRelativePath('/repo/src/a.ts', '/repo', 'darwin'), 'src/a.ts')
  assert.equal(normalizeHeadRelativePath('C:\\Repo\\Src\\A.ts', 'c:/repo', 'win32'), 'Src/A.ts')
  assert.equal(
    normalizeHeadRelativePath('C:\\Work\\sub\\..\\Repo\\Src\\A.ts', 'c:\\work\\\\repo\\', 'win32'),
    'Src/A.ts'
  )
  assert.equal(
    normalizeHeadRelativePath('\\\\Server\\Share\\Repo\\src\\a.ts', '//server/share/x/../repo/', 'win32'),
    'src/a.ts'
  )

  // Reject empty, directory-only, traversal, NUL, and outside-repo paths.
  assert.equal(normalizeHeadRelativePath(''), null)
  assert.equal(normalizeHeadRelativePath('.'), null)
  assert.equal(normalizeHeadRelativePath('./'), null)
  assert.equal(normalizeHeadRelativePath('src/'), null)
  assert.equal(normalizeHeadRelativePath('C:\\Repo\\dir\\', 'C:\\Repo', 'win32'), null)
  assert.equal(normalizeHeadRelativePath('../outside.txt'), null)
  assert.equal(normalizeHeadRelativePath('a/../../outside.txt'), null)
  assert.equal(normalizeHeadRelativePath('bad\0name.txt'), null)
  assert.equal(normalizeHeadRelativePath('/other/file.txt', '/repo', 'darwin'), null)
  assert.equal(normalizeHeadRelativePath('D:\\Other\\a.ts', 'C:\\Repo', 'win32'), null)

  assert.equal(buildHeadObjectRef('src/app.ts'), 'HEAD:src/app.ts')
  assert.equal(buildHeadObjectRef(''), null)

  assert.equal(isBatchSafeRef('HEAD:src/app.ts'), true)
  assert.equal(isBatchSafeRef('HEAD:dir with spaces/a.txt'), true)
  assert.equal(isBatchSafeRef('HEAD:bad\nline.txt'), false)
  assert.equal(isBatchSafeRef('HEAD:bad\rline.txt'), false)
  assert.equal(isBatchSafeRef('HEAD:bad\0line.txt'), false)
  assert.equal(isBatchSafeRef(''), false)
})

test('FBR-U02: parseBatchHeaderLine handles SHA-1, SHA-256, object types, missing, ambiguous, and corrupt lines', () => {
  const sha1 = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
  const sha256 = 'a'.repeat(64)

  assert.deepEqual(parseBatchHeaderLine(`${sha1} blob 0`), {
    kind: 'object',
    oid: sha1,
    objectType: 'blob',
    sizeBytes: 0
  })
  assert.deepEqual(parseBatchHeaderLine(`${sha256} blob 42\r`), {
    kind: 'object',
    oid: sha256,
    objectType: 'blob',
    sizeBytes: 42
  })
  assert.deepEqual(parseBatchHeaderLine(`${sha1} tree 128`), {
    kind: 'object',
    oid: sha1,
    objectType: 'tree',
    sizeBytes: 128
  })
  assert.deepEqual(parseBatchHeaderLine(`${sha1} commit 256`), {
    kind: 'object',
    oid: sha1,
    objectType: 'commit',
    sizeBytes: 256
  })
  assert.deepEqual(parseBatchHeaderLine('HEAD:missing missing'), { kind: 'missing' })
  assert.deepEqual(parseBatchHeaderLine('HEAD:dir with spaces/file.txt missing'), { kind: 'missing' })
  assert.deepEqual(parseBatchHeaderLine('HEAD:ambig ambiguous'), { kind: 'ambiguous' })
  assert.deepEqual(parseBatchHeaderLine('fatal: bad object'), { kind: 'invalid', raw: 'fatal: bad object' })
  assert.deepEqual(parseBatchHeaderLine(`${sha1} blob -5`), { kind: 'invalid', raw: `${sha1} blob -5` })
})

test('FBR-U03: ByteQueue frames split headers, binary bodies, empty blobs, and framing mismatches', () => {
  const queue = new ByteQueue()

  // Split header across three chunks + binary body containing NUL/CR/LF.
  const binaryBody = Buffer.from([0x00, 0x0a, 0x0d, 0xff, 0x41])
  queue.push(Buffer.from('e69de29bb2d1'))
  assert.equal(queue.readLineLf(), null)
  queue.push(Buffer.from('d6434b8b29ae775ad8c2e48c5391 '))
  assert.equal(queue.readLineLf(), null)
  queue.push(Buffer.concat([Buffer.from('blob 5\n'), binaryBody, Buffer.from('\n')]))

  assert.equal(queue.readLineLf(), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 blob 5')
  const consumed = queue.consumeBodyWithTrailingLf(5)
  assert.ok(consumed && consumed.ok)
  assert.deepEqual(consumed.body, binaryBody)
  assert.equal(queue.size, 0)

  // Empty 0-byte blob followed by mandatory trailing LF.
  queue.push(Buffer.from('\n'))
  const empty = queue.consumeBodyWithTrailingLf(0)
  assert.ok(empty && empty.ok)
  assert.equal(empty.body.length, 0)
  assert.equal(queue.size, 0)

  // Framing mismatch: trailing byte is not LF.
  queue.push(Buffer.from('abcX'))
  assert.deepEqual(queue.consumeBodyWithTrailingLf(3), { ok: false })
  assert.equal(queue.size, 0)

  // Non-blob discard across multiple chunks.
  queue.push(Buffer.from('tr'))
  queue.push(Buffer.from('ee\n'))
  assert.deepEqual(queue.discardBodyWithTrailingLf(4), { ok: true })
  assert.equal(queue.size, 0)
})

test('FBR-U04: classifyCliShowError and hardenBatchGitEnv', () => {
  assert.equal(classifyCliShowError({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 'too-large')
  assert.equal(
    classifyCliShowError({ stderr: Buffer.from("fatal: path 'a.txt' does not exist in 'HEAD'\n") }),
    'missing'
  )
  assert.equal(
    classifyCliShowError({ stderr: "fatal: invalid object name 'HEAD'.\n" }),
    'missing'
  )
  assert.equal(classifyCliShowError(new Error('unexpected permission failure')), 'error')

  const env = hardenBatchGitEnv({ CUSTOM_KEY: '1' })
  assert.equal(env.CUSTOM_KEY, '1')
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
})

// ---------------------------------------------------------------------------
// Live Git repository tests (core.autocrlf=false, cleaned up in finally)
// ---------------------------------------------------------------------------

test('FBR-U05: multiple sequential and concurrent reads reuse ONE persistent batch process and stay fresh across commits', async () => {
  const repoDir = createTempGitRepo('onward-fbr-reuse-')
  let spawnCalls = 0
  const wrappedSpawn: SpawnBatchFn = (command, args, options) => {
    spawnCalls += 1
    return spawn(command, args, options)
  }

  const reader = new GitStateMirrorFileBodyReader({ spawnFn: wrappedSpawn })
  try {
    mkdirSync(join(repoDir, 'nested', 'sub'), { recursive: true })
    mkdirSync(join(repoDir, 'dir with spaces'), { recursive: true })
    writeFileSync(join(repoDir, 'a.txt'), 'alpha v1\n', 'utf8')
    writeFileSync(join(repoDir, 'nested', 'sub', 'b.txt'), 'beta line1\r\nbeta line2\r\n', 'utf8')
    writeFileSync(join(repoDir, 'dir with spaces', 'file (1).txt'), 'spaced content\n', 'utf8')
    writeFileSync(join(repoDir, 'empty.txt'), Buffer.alloc(0))
    const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0d, 0x1a, 0x0a])
    writeFileSync(join(repoDir, 'sample.bin'), binPayload)
    gitSync(repoDir, ['add', '.'])
    gitSync(repoDir, ['commit', '-m', 'add test files'])

    // Modify a.txt in working tree without committing: reader must still return HEAD content.
    writeFileSync(join(repoDir, 'a.txt'), 'uncommitted working tree edit\n', 'utf8')

    const first = await reader.readHeadFileDetailed(repoDir, 'a.txt')
    assert.equal(first.status, 'ok')
    assert.equal(first.source, 'batch')
    assert.equal(first.fallbackUsed, false)
    assert.equal(first.content?.toString('utf8'), 'alpha v1\n')

    const pidAfterFirst = reader.getActiveProcessPid(repoDir)
    assert.equal(typeof pidAfterFirst, 'number')
    assert.ok(pidAfterFirst !== null && isPidAlive(pidAfterFirst))

    // Concurrent reads across multiple files and path shapes must all share the single batch PID.
    const [bRes, spacedRes, emptyRes, binRes, absRes, winSlashRes] = await Promise.all([
      reader.readHeadFile(repoDir, 'nested/sub/b.txt'),
      reader.readHeadFile(repoDir, 'dir with spaces/file (1).txt'),
      reader.readHeadFile(repoDir, 'empty.txt'),
      reader.readHeadFile(repoDir, 'sample.bin'),
      reader.readHeadFile(repoDir, join(repoDir, 'a.txt')),
      reader.readHeadFile(repoDir, 'nested\\sub\\b.txt')
    ])

    assert.equal(bRes?.toString('utf8'), 'beta line1\r\nbeta line2\r\n')
    assert.equal(spacedRes?.toString('utf8'), 'spaced content\n')
    assert.ok(emptyRes !== null && emptyRes.length === 0)
    assert.deepEqual(binRes, binPayload)
    assert.equal(absRes?.toString('utf8'), 'alpha v1\n')
    assert.equal(winSlashRes?.toString('utf8'), 'beta line1\r\nbeta line2\r\n')

    // Sequential follow-up reads + new commit: persistent batch stays fresh on HEAD without respawning.
    writeFileSync(join(repoDir, 'a.txt'), 'alpha v2 committed\n', 'utf8')
    gitSync(repoDir, ['add', 'a.txt'])
    gitSync(repoDir, ['commit', '-m', 'update a.txt'])

    const afterCommit = await reader.readHeadFile(repoDir, 'a.txt')
    assert.equal(afterCommit?.toString('utf8'), 'alpha v2 committed\n')

    assert.equal(reader.getActiveProcessPid(repoDir), pidAfterFirst)
    assert.equal(spawnCalls, 1)
    const stats = reader.getStats()
    assert.equal(stats.batchSpawns, 1)
    assert.equal(stats.batchReads, 8)
    assert.equal(stats.cliFallbacks, 0)
    assert.equal(stats.activeProcesses, 1)
  } finally {
    await reader.disposeAll()
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('FBR-U06: missing, untracked, non-blob (directory), and unborn-HEAD reads return null cleanly without fallback', async () => {
  const repoDir = createTempGitRepo('onward-fbr-missing-')
  const unbornDir = createTempGitRepo('onward-fbr-unborn-', { withInitialCommit: false })
  const reader = new GitStateMirrorFileBodyReader()

  try {
    mkdirSync(join(repoDir, 'sub'), { recursive: true })
    writeFileSync(join(repoDir, 'sub', 'tracked.txt'), 'tracked\n', 'utf8')
    gitSync(repoDir, ['add', 'sub/tracked.txt'])
    gitSync(repoDir, ['commit', '-m', 'add sub/tracked.txt'])

    // Create an untracked working-tree file that does not exist in HEAD.
    writeFileSync(join(repoDir, 'untracked.txt'), 'only in worktree\n', 'utf8')

    // Warm batch with a real tracked read.
    const warm = await reader.readHeadFile(repoDir, 'sub/tracked.txt')
    assert.equal(warm?.toString('utf8'), 'tracked\n')
    const pid = reader.getActiveProcessPid(repoDir)
    assert.ok(pid !== null)

    // Missing file returns null cleanly on the same batch process.
    const missing = await reader.readHeadFileDetailed(repoDir, 'does-not-exist.txt')
    assert.equal(missing.status, 'missing')
    assert.equal(missing.content, null)
    assert.equal(missing.source, 'batch')
    assert.equal(missing.fallbackUsed, false)

    // Untracked file returns null cleanly via readHeadFile.
    assert.equal(await reader.readHeadFile(repoDir, 'untracked.txt'), null)

    // Directory resolves to a git `tree` object -> returns null cleanly AND keeps batch stream synced.
    const treeRes = await reader.readHeadFileDetailed(repoDir, 'sub')
    assert.equal(treeRes.status, 'non-blob')
    assert.equal(treeRes.content, null)
    assert.equal(treeRes.source, 'batch')
    assert.equal(treeRes.fallbackUsed, false)

    // Subsequent tracked read still works on the exact same PID (proves non-blob drain stayed in sync).
    const afterTree = await reader.readHeadFile(repoDir, 'sub/tracked.txt')
    assert.equal(afterTree?.toString('utf8'), 'tracked\n')
    assert.equal(reader.getActiveProcessPid(repoDir), pid)

    // Unborn HEAD repository (zero commits): returns null cleanly via batch.
    writeFileSync(join(unbornDir, 'draft.txt'), 'draft\n', 'utf8')
    const unbornRes = await reader.readHeadFileDetailed(unbornDir, 'draft.txt')
    assert.equal(unbornRes.status, 'missing')
    assert.equal(unbornRes.content, null)
    assert.equal(unbornRes.source, 'batch')
    assert.equal(unbornRes.fallbackUsed, false)

    assert.equal(reader.getStats().cliFallbacks, 0)
  } finally {
    await reader.disposeAll()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(unbornDir, { recursive: true, force: true })
  }
})

test('FBR-U07: large-file size cap aborts at header time, recycles cleanly, and respects exact maxBytes boundary', async () => {
  const repoDir = createTempGitRepo('onward-fbr-sizecap-')
  const capBytes = 1024
  const reader = new GitStateMirrorFileBodyReader({ maxBytes: capBytes })

  try {
    const exactBuf = Buffer.alloc(capBytes, 0x61) // exactly 1024 bytes ('a')
    const oversizeBuf = Buffer.alloc(64 * 1024, 0x62) // 64 KiB ('b')
    writeFileSync(join(repoDir, 'exact.bin'), exactBuf)
    writeFileSync(join(repoDir, 'large.bin'), oversizeBuf)
    writeFileSync(join(repoDir, 'small.txt'), 'ok-small\n', 'utf8')
    gitSync(repoDir, ['add', 'exact.bin', 'large.bin', 'small.txt'])
    gitSync(repoDir, ['commit', '-m', 'add boundary and large files'])

    // Exact boundary (size === maxBytes) is allowed.
    const exactRes = await reader.readHeadFileDetailed(repoDir, 'exact.bin')
    assert.equal(exactRes.status, 'ok')
    assert.equal(exactRes.sizeBytes, capBytes)
    assert.deepEqual(exactRes.content, exactBuf)
    const pidBefore = reader.getActiveProcessPid(repoDir)
    assert.ok(pidBefore !== null)

    // Oversize blob (> maxBytes) returns null / 'too-large' WITHOUT CLI fallback.
    const largeRes = await reader.readHeadFileDetailed(repoDir, 'large.bin')
    assert.equal(largeRes.status, 'too-large')
    assert.equal(largeRes.content, null)
    assert.equal(largeRes.sizeBytes, oversizeBuf.length)
    assert.equal(largeRes.source, 'batch')
    assert.equal(largeRes.fallbackUsed, false)

    // Old batch process is recycled so huge body is never drained; next normal read succeeds.
    assert.equal(await waitForPidExit(pidBefore, 1000), true)
    assert.equal(await reader.readHeadFile(repoDir, 'large.bin'), null)

    const smallAfter = await reader.readHeadFileDetailed(repoDir, 'small.txt')
    assert.equal(smallAfter.status, 'ok')
    assert.equal(smallAfter.source, 'batch')
    assert.equal(smallAfter.content?.toString('utf8'), 'ok-small\n')

    const stats = reader.getStats()
    assert.equal(stats.oversizeAborts, 2)
    assert.equal(stats.cliFallbacks, 0)
    assert.equal(DEFAULT_MAX_FILE_BODY_BYTES, 16 * 1024 * 1024)
  } finally {
    await reader.disposeAll()
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('FBR-U08: recovers from idle process death and falls back to CLI git show on mid-request crash or spawn failure', async () => {
  const repoDir = createTempGitRepo('onward-fbr-fallback-')
  writeFileSync(join(repoDir, 'target.txt'), 'resilient content\n', 'utf8')
  gitSync(repoDir, ['add', 'target.txt'])
  gitSync(repoDir, ['commit', '-m', 'add target.txt'])

  // Part A: external process death while idle -> transparent batch respawn.
  const idleReader = new GitStateMirrorFileBodyReader()
  try {
    const r1 = await idleReader.readHeadFile(repoDir, 'target.txt')
    assert.equal(r1?.toString('utf8'), 'resilient content\n')
    const deadPid = idleReader.getActiveProcessPid(repoDir)
    assert.ok(deadPid !== null)

    process.kill(deadPid, 'SIGKILL')
    assert.equal(await waitForPidExit(deadPid, 1000), true)
    // Allow exit event microtask/turn to propagate.
    await new Promise((r) => setTimeout(r, 30))

    const r2 = await idleReader.readHeadFileDetailed(repoDir, 'target.txt')
    assert.equal(r2.status, 'ok')
    assert.equal(r2.source, 'batch')
    assert.equal(r2.content?.toString('utf8'), 'resilient content\n')
    const respawnedPid = idleReader.getActiveProcessPid(repoDir)
    assert.ok(respawnedPid !== null && respawnedPid !== deadPid)
    assert.equal(idleReader.getStats().batchSpawns, 2)
  } finally {
    await idleReader.disposeAll()
  }

  // Part B: mid-request death -> falls back to real CLI `git show`, then recovers on next read.
  let attempt = 0
  const flakySpawn: SpawnBatchFn = (command, args, options) => {
    attempt += 1
    if (attempt === 1) {
      // First batch process dies mid-request after receiving query on stdin.
      const fake = createFakeChildProcess({
        onStdinWrite: (_chunk, proc) => {
          proc.stdout.write('partial-corrupt-without-newline')
          proc.crash(137)
        }
      })
      return fake as unknown as ChildProcessWithoutNullStreams
    }
    if (attempt === 2) {
      // Second spawn throws synchronously (simulates spawn failure).
      throw new Error('simulated spawn failure')
    }
    return spawn(command, args, options)
  }

  const fallbackReader = new GitStateMirrorFileBodyReader({ spawnFn: flakySpawn })
  try {
    const midCrash = await fallbackReader.readHeadFileDetailed(repoDir, 'target.txt')
    assert.equal(midCrash.status, 'ok')
    assert.equal(midCrash.source, 'cli-fallback')
    assert.equal(midCrash.fallbackUsed, true)
    assert.equal(midCrash.content?.toString('utf8'), 'resilient content\n')

    const spawnFail = await fallbackReader.readHeadFileDetailed(repoDir, 'target.txt')
    assert.equal(spawnFail.status, 'ok')
    assert.equal(spawnFail.source, 'cli-fallback')
    assert.equal(spawnFail.fallbackUsed, true)
    assert.equal(spawnFail.content?.toString('utf8'), 'resilient content\n')

    // Third read spawns a real persistent batch process and succeeds via batch again.
    const recovered = await fallbackReader.readHeadFileDetailed(repoDir, 'target.txt')
    assert.equal(recovered.status, 'ok')
    assert.equal(recovered.source, 'batch')
    assert.equal(recovered.fallbackUsed, false)
    assert.equal(recovered.content?.toString('utf8'), 'resilient content\n')
    assert.equal(fallbackReader.getStats().cliFallbacks, 2)
  } finally {
    await fallbackReader.disposeAll()
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('FBR-U09: disposeRepo and disposeAll tear down child processes cleanly within <= 200ms with zero zombies and no late fallback', async () => {
  const repoA = createTempGitRepo('onward-fbr-dispose-a-')
  const repoB = createTempGitRepo('onward-fbr-dispose-b-')
  const reader = new GitStateMirrorFileBodyReader()

  try {
    assert.equal((await reader.readHeadFile(repoA, 'README.md'))?.toString('utf8'), 'initial readme\n')
    assert.equal((await reader.readHeadFile(repoB, 'README.md'))?.toString('utf8'), 'initial readme\n')

    const pidA = reader.getActiveProcessPid(repoA)
    const pidB = reader.getActiveProcessPid(repoB)
    assert.ok(pidA !== null && isPidAlive(pidA))
    assert.ok(pidB !== null && isPidAlive(pidB))
    assert.notEqual(pidA, pidB)
    assert.equal(reader.getStats().activeProcesses, 2)

    // disposeRepo(repoA) kills ONLY repoA promptly; repoB keeps its exact PID.
    const t0 = Date.now()
    await reader.disposeRepo(repoA)
    const disposeRepoMs = Date.now() - t0
    assert.ok(disposeRepoMs <= 200, `disposeRepo took ${disposeRepoMs}ms (expected <= 200ms)`)
    assert.equal(reader.getActiveProcessPid(repoA), null)
    assert.equal(isPidAlive(pidA), false, `pidA (${pidA}) leaked after disposeRepo`)
    assert.equal(reader.getActiveProcessPid(repoB), pidB)
    assert.equal(isPidAlive(pidB), true)

    // Reading repoB still reuses pidB; re-reading repoA cleanly spawns a fresh process.
    assert.equal((await reader.readHeadFile(repoB, 'README.md'))?.toString('utf8'), 'initial readme\n')
    assert.equal(reader.getActiveProcessPid(repoB), pidB)

    assert.equal((await reader.readHeadFile(repoA, 'README.md'))?.toString('utf8'), 'initial readme\n')
    const pidA2 = reader.getActiveProcessPid(repoA)
    assert.ok(pidA2 !== null && pidA2 !== pidA && isPidAlive(pidA2))

    // disposeAll() terminates all repos in parallel within <= 200ms and leaves zero zombies.
    const t1 = Date.now()
    await reader.disposeAll()
    const disposeAllMs = Date.now() - t1
    assert.ok(disposeAllMs <= 200, `disposeAll took ${disposeAllMs}ms (expected <= 200ms)`)
    assert.equal(reader.getStats().activeProcesses, 0)
    assert.equal(isPidAlive(pidA2), false, `pidA2 (${pidA2}) leaked after disposeAll`)
    assert.equal(isPidAlive(pidB), false, `pidB (${pidB}) leaked after disposeAll`)

    // Idempotent second disposeAll().
    await reader.disposeAll()
  } finally {
    await reader.disposeAll()
    rmSync(repoA, { recursive: true, force: true })
    rmSync(repoB, { recursive: true, force: true })
  }

  // In-flight AND queued reads aborted by disposeAll() must NOT spawn new batch or CLI fallback children.
  let cliCalled = false
  let hangingSpawns = 0
  let releaseFakeStarted!: () => void
  const fakeStarted = new Promise<void>((r) => { releaseFakeStarted = r })
  const hangingReader = new GitStateMirrorFileBodyReader({
    spawnFn: () => {
      hangingSpawns += 1
      const fake = createFakeChildProcess({
        onStdinWrite: () => releaseFakeStarted()
      })
      return fake as unknown as ChildProcessWithoutNullStreams
    },
    execFileFn: async () => {
      cliCalled = true
      return { stdout: Buffer.from('should-not-run'), stderr: Buffer.alloc(0) }
    }
  })

  try {
    const inFlight = hangingReader.readHeadFileDetailed('/fake/repo', 'a.txt')
    const queued = hangingReader.readHeadFileDetailed('/fake/repo', 'b.txt')
    await fakeStarted
    await hangingReader.disposeAll()
    const [r1, r2] = await Promise.all([inFlight, queued])
    for (const result of [r1, r2]) {
      assert.equal(result.status, 'unavailable')
      assert.equal(result.content, null)
      assert.equal(result.source, 'none')
      assert.equal(result.fallbackUsed, false)
    }
    assert.equal(hangingSpawns, 1)
    assert.equal(cliCalled, false)
    assert.equal(hangingReader.getStats().cliFallbacks, 0)
  } finally {
    await hangingReader.disposeAll()
  }

  // Overlapping / sequential disposals must await actual child exit rather than
  // returning early when the first call already removed the entry from `byRepo`.
  const sha = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
  const runDelayedDisposeCase = async (mode: 'all-then-all' | 'repo-then-repo' | 'repo-then-all'): Promise<void> => {
    let childExited = false
    const delayedReader = new GitStateMirrorFileBodyReader({
      disposeTimeoutMs: 250,
      spawnFn: () => {
        const fake = createFakeChildProcess({
          exitDelayMs: 60,
          onStdinWrite: (_chunk, proc) => {
            proc.stdout.write(`${sha} blob 2\nok\n`)
          }
        })
        fake.once('exit', () => { childExited = true })
        return fake as unknown as ChildProcessWithoutNullStreams
      }
    })
    try {
      const warm = await delayedReader.readHeadFile('/delayed/repo', 'a.txt')
      assert.equal(warm?.toString('utf8'), 'ok')
      assert.equal(childExited, false)

      if (mode === 'all-then-all') {
        void delayedReader.disposeAll()
        await delayedReader.disposeAll()
      } else if (mode === 'repo-then-repo') {
        void delayedReader.disposeRepo('/delayed/repo')
        await delayedReader.disposeRepo('/delayed/repo')
      } else {
        void delayedReader.disposeRepo('/delayed/repo')
        await delayedReader.disposeAll()
      }
      assert.equal(childExited, true, `mode=${mode}: second dispose returned before child exited`)
    } finally {
      await delayedReader.disposeAll()
    }
  }

  await runDelayedDisposeCase('all-then-all')
  await runDelayedDisposeCase('repo-then-repo')
  await runDelayedDisposeCase('repo-then-all')
})

test('FBR-U10: request timeout recycles hung batch process, batch-exited fires once, and unsafe CR/LF ref bypasses batch', async () => {
  const events: string[] = []
  let fakeKilled = false
  let batchSpawnCount = 0
  const cliArgsSeen: string[][] = []

  const reader = new GitStateMirrorFileBodyReader({
    requestTimeoutMs: 40,
    onEvent: (ev) => events.push(ev.kind),
    spawnFn: () => {
      batchSpawnCount += 1
      const fake = createFakeChildProcess()
      const origKill = fake.kill.bind(fake)
      fake.kill = (sig?: NodeJS.Signals) => {
        fakeKilled = true
        return origKill(sig)
      }
      if (batchSpawnCount === 2) {
        // Simulate stdin.write synchronously emitting an error AND throwing.
        fake.stdin.write = (() => {
          fake.stdin.emit('error', new Error('EPIPE'))
          throw new Error('EPIPE')
        }) as typeof fake.stdin.write
      }
      return fake as unknown as ChildProcessWithoutNullStreams
    },
    execFileFn: async (_file, args) => {
      cliArgsSeen.push([...args])
      return { stdout: Buffer.from('cli-recovered\n'), stderr: Buffer.alloc(0) }
    }
  })

  try {
    // 1. Hung batch process triggers timeout -> killed -> CLI fallback succeeds.
    const timedOutRes = await reader.readHeadFileDetailed('/fake/repo', 'hung.txt')
    assert.equal(timedOutRes.status, 'ok')
    assert.equal(timedOutRes.source, 'cli-fallback')
    assert.equal(timedOutRes.fallbackUsed, true)
    assert.equal(timedOutRes.content?.toString('utf8'), 'cli-recovered\n')
    assert.equal(fakeKilled, true)
    assert.equal(batchSpawnCount, 1)
    assert.equal(events.filter((e) => e === 'batch-exited').length, 1)

    // 2. Synchronous stdin error + throw must emit batch-exited at most once for that process.
    const writeErrRes = await reader.readHeadFileDetailed('/fake/repo', 'epipe.txt')
    assert.equal(writeErrRes.status, 'ok')
    assert.equal(writeErrRes.source, 'cli-fallback')
    assert.equal(writeErrRes.fallbackUsed, true)
    assert.equal(batchSpawnCount, 2)
    assert.equal(events.filter((e) => e === 'batch-exited').length, 2)

    // 3. Ref containing newline must bypass batch entirely (zero extra batch spawns) and use CLI argv safely.
    const unsafeRefRes = await reader.readHeadFileDetailed('/fake/repo', 'weird\nname.txt')
    assert.equal(unsafeRefRes.status, 'ok')
    assert.equal(unsafeRefRes.source, 'cli-fallback')
    assert.equal(unsafeRefRes.fallbackUsed, true)
    assert.equal(batchSpawnCount, 2)
    assert.deepEqual(cliArgsSeen[2], ['-c', 'core.quotepath=false', 'show', 'HEAD:weird\nname.txt'])
    assert.ok(events.includes('batch-spawned'))
    assert.ok(events.includes('cli-fallback'))
  } finally {
    await reader.disposeAll()
  }
})

test('FBR-U11: worker-thread safety — file-body reader has zero electron or git-utils imports', () => {
  const thisDir = fileURLToPath(new URL('.', import.meta.url))
  const modulePath = resolve(thisDir, '../../electron/main/git-state-mirror-file-body-reader.ts')
  const source = readFileSync(modulePath, 'utf8')
  assert.equal(/(?:from|require\()\s*['"]electron(?:\/|['"])/.test(source), false)
  assert.equal(/(?:from|require\()\s*['"]\.\/git-utils['"]/.test(source), false)
  assert.equal(/(?:from|require\()\s*['"]\.\/git-cat-file-batch['"]/.test(source), false)
})
