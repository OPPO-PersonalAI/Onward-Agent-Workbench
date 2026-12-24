/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-cat-file-batch-lifecycle.test.mts
 *
 * Locks P0-2 + P2-1 hardening for `git-cat-file-batch-core.ts`:
 *   - `'close'` waits for `stderr` to drain even when `'exit'` fires first so
 *     `isDubiousOwnershipError(stderr)` triggers automatic hardened retry.
 *   - `proc.stdin` `'error'` (`EPIPE`) is absorbed without uncaught exceptions
 *     and never short-circuits the pending dubious-ownership retry.
 *   - `windowsHide: true` is always passed to `spawn`.
 *   - Pre-applying known dubious-ownership roots (including SMB UNC fallback).
 *   - Case-insensitive Windows repo keys and wildcard-aware `disposeForRepo`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'child_process'

import {
  CatFileBatchDisposedError,
  GitCatFileBatchManager,
  isHeadObjectRef,
  normalizeBatchRepoKey,
  REMOTE_BATCH_IDLE_TTL_MS,
  WINDOWS_BATCH_EOF_GRACE_MS
} from '../../electron/main/git-cat-file-batch-core.ts'

interface FakeChildRecord {
  command: string
  args: string[]
  options: SpawnOptionsWithoutStdio
  proc: FakeChildProcess
}

class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  stdin = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    return true
  }
}

test('P0-2 + P2-1: cat-file --batch waits for close after exit+stderr drain, absorbs stdin EPIPE, and sets windowsHide:true', async () => {
  const spawns: FakeChildRecord[] = []
  const fallbackNotifications: Array<{ root: string; aliases: readonly (string | null | undefined)[] }> = []

  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    const record: FakeChildRecord = { command, args: [...args], options, proc }
    spawns.push(record)

    const attemptIndex = spawns.length
    if (attemptIndex === 1) {
      // Simulate the exact Node.js P0-2 race:
      //   1. `stdin.write` triggers an async `EPIPE` error.
      //   2. Process emits `'exit'` BEFORE stderr pipe flushes.
      //   3. `stderr` emits `detected dubious ownership...`.
      //   4. Process emits `'close'` after pipes drain.
      proc.stdin.on('data', () => {
        setTimeout(() => {
          const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
          proc.stdin.emit('error', epipe)
          proc.emit('exit', 128, null)
          setTimeout(() => {
            proc.stderr.write(
              "fatal: detected dubious ownership in repository at '//fileserver/share/ws/repo'\n"
            )
            proc.stderr.end()
            proc.emit('close', 128, null)
          }, 15)
        }, 5)
      })
    } else {
      // Second spawn carries hardened `-c safe.directory=...` and serves the blob cleanly.
      proc.stdin.on('data', () => {
        const body = Buffer.from('hello world\n', 'utf8')
        proc.stdout.write(`0123456789abcdef0123456789abcdef01234567 blob ${body.length}\n`)
        proc.stdout.write(body)
        proc.stdout.write('\n')
      })
    }

    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => p.replace(/^Z:/i, '//fileserver/share').replace(/\\/g, '/'),
    onDubiousOwnershipFallback: (root, aliases) => {
      fallbackNotifications.push({ root, aliases })
    }
  })

  try {
    const result = await manager.readObject('Z:\\ws\\repo', 'git.exe', 'HEAD:README.md')
    assert.equal(result.found, true)
    assert.equal(result.data.toString('utf8'), 'hello world\n')

    // Spawn 1 had plain args + windowsHide:true; spawn 2 retried with hardened safe.directory
    assert.equal(spawns.length, 2)
    assert.equal(spawns[0].options.windowsHide, true)
    assert.equal(spawns[1].options.windowsHide, true)
    assert.deepEqual(spawns[0].args, ['-c', 'core.quotepath=false', 'cat-file', '--batch'])
    assert.deepEqual(spawns[1].args.slice(0, 6), [
      '-c', 'safe.directory=%(prefix)///fileserver/share/ws/repo',
      '-c', 'core.fsmonitor=false',
      '-c', 'diff.external='
    ])
    assert.equal(fallbackNotifications.length, 1)
    assert.equal(fallbackNotifications[0].root, '//fileserver/share/ws/repo')
  } finally {
    manager.disposeAll()
  }
})

test('P0-2: cat-file --batch pre-applies known dubious root, normalizes Windows keys case-insensitively, and disposes via UNC/wildcard targets', async () => {
  const spawns: FakeChildRecord[] = []
  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    spawns.push({ command, args: [...args], options, proc })
    proc.stdin.on('data', () => {
      const body = Buffer.from('ok\n', 'utf8')
      proc.stdout.write(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob ${body.length}\n`)
      proc.stdout.write(body)
      proc.stdout.write('\n')
    })
    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => {
      if (/^z:/i.test(p)) return p.replace(/^z:/i, '//fileserver/share').replace(/\\/g, '/')
      if (/^y:/i.test(p)) return p.replace(/^y:/i, '//fileserver/other').replace(/\\/g, '/')
      return null
    },
    lookupKnownDubiousRoot: (_repo, unc) => unc
  })

  try {
    // Case-insensitive Windows repo keys share ONE batch process
    assert.equal(
      normalizeBatchRepoKey('Z:\\Code\\Repo', 'win32'),
      normalizeBatchRepoKey('z:/code/repo/', 'win32')
    )
    await manager.readObject('Z:\\Code\\RepoA', 'git.exe', 'HEAD:a.txt')
    await manager.readObject('z:/code/repoa/', 'git.exe', 'HEAD:b.txt')
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0].args[1], 'safe.directory=%(prefix)///fileserver/share/Code/RepoA')

    await manager.readObject('Y:\\Code\\RepoB', 'git.exe', 'HEAD:c.txt')
    assert.equal(manager.size(), 2)

    // Share-scoped UNC wildcard disposes Z: repo while leaving Y: repo alive
    const disposed = manager.disposeForRepo('%(prefix)///fileserver/share/*')
    assert.equal(disposed, 1)
    assert.equal(manager.size(), 1)
    assert.equal(spawns[0].proc.killed, true)
    assert.equal(spawns[1].proc.killed, false)

    manager.disposeAll()
    assert.equal(manager.size(), 0)
    assert.equal(spawns[1].proc.killed, true)
  } finally {
    manager.disposeAll()
  }
})

test('remote cat-file --batch auto-disposes after 90s idle TTL (unrefd) while local repos stay persistent', async () => {
  assert.equal(REMOTE_BATCH_IDLE_TTL_MS, 90_000)
  assert.equal(isHeadObjectRef('HEAD:src/main.c'), true)
  assert.equal(isHeadObjectRef(':src/main.c'), false)
  assert.equal(isHeadObjectRef('abc1234:src/main.c'), false)

  interface ScheduledTimer {
    callback: () => void
    ms: number
    cleared: boolean
    unrefCalled: boolean
    handle: ReturnType<typeof setTimeout>
  }

  const timers: ScheduledTimer[] = []
  const fakeSetTimeout = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const record: ScheduledTimer = {
      callback,
      ms,
      cleared: false,
      unrefCalled: false,
      handle: null as unknown as ReturnType<typeof setTimeout>
    }
    const fakeHandle = {
      unref() {
        record.unrefCalled = true
        return fakeHandle
      }
    } as unknown as ReturnType<typeof setTimeout>
    record.handle = fakeHandle
    timers.push(record)
    return fakeHandle
  }
  const fakeClearTimeout = (timer: ReturnType<typeof setTimeout>): void => {
    const match = timers.find((t) => t.handle === timer)
    if (match) match.cleared = true
  }

  const spawns: FakeChildRecord[] = []
  const exitReasons: string[] = []
  const idleDisposals: Array<{ repoRoot: string; idleTtlMs: number }> = []

  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    spawns.push({ command, args: [...args], options, proc })
    proc.stdin.on('data', () => {
      const body = Buffer.from('ok\n', 'utf8')
      proc.stdout.write(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob ${body.length}\n`)
      proc.stdout.write(body)
      proc.stdout.write('\n')
    })
    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => (/^z:/i.test(p) ? p.replace(/^z:/i, '//fileserver/share').replace(/\\/g, '/') : null),
    isRemoteRepo: (p) => /^z:/i.test(p),
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    onProcessExited: ({ reason }) => exitReasons.push(reason),
    onIdleDisposed: (info) => idleDisposals.push(info)
  })

  try {
    // 1. Remote repo schedules an unref'd 90s idle timer after reads settle.
    await manager.readObject('Z:\\ws\\remote-repo', 'git.exe', 'HEAD:a.c')
    assert.equal(spawns.length, 1)
    assert.equal(manager.hasActiveProcess('Z:\\ws\\remote-repo'), true)
    assert.equal(timers.length, 1)
    assert.equal(timers[0].ms, 90_000)
    assert.equal(timers[0].unrefCalled, true)
    assert.equal(timers[0].cleared, false)

    // 2. Subsequent read resets the idle timer (clears prior timer, arms new one) without respawning.
    await manager.readObject('Z:\\ws\\remote-repo', 'git.exe', 'HEAD:b.c')
    assert.equal(spawns.length, 1)
    assert.equal(timers[0].cleared, true)
    assert.equal(timers.length, 2)
    assert.equal(timers[1].ms, 90_000)
    assert.equal(timers[1].unrefCalled, true)
    assert.equal(timers[1].cleared, false)

    // 3. Local repo NEVER schedules an idle timer and remains persistent.
    await manager.readObject('D:\\local\\repo', 'git.exe', 'HEAD:local.c')
    assert.equal(spawns.length, 2)
    assert.equal(timers.length, 2, 'local repo must not schedule remote idle TTL timer')
    assert.equal(manager.hasActiveProcess('D:\\local\\repo'), true)

    // 4. Firing the remote idle timer disposes ONLY the remote daemon and evicts its map entry.
    timers[1].callback()
    assert.equal(spawns[0].proc.killed, true)
    assert.equal(manager.hasActiveProcess('Z:\\ws\\remote-repo'), false)
    assert.equal(spawns[1].proc.killed, false)
    assert.equal(manager.hasActiveProcess('D:\\local\\repo'), true)
    assert.equal(manager.size(), 1)
    assert.deepEqual(exitReasons, ['idle-ttl'])
    assert.deepEqual(idleDisposals, [{ repoRoot: 'Z:\\ws\\remote-repo', idleTtlMs: 90_000 }])

    // 5. Next read on the remote repo cleanly spawns a fresh process.
    const afterIdle = await manager.readObject('Z:\\ws\\remote-repo', 'git.exe', 'HEAD:c.c')
    assert.equal(afterIdle.found, true)
    assert.equal(spawns.length, 3)
    assert.equal(manager.hasActiveProcess('Z:\\ws\\remote-repo'), true)
  } finally {
    manager.disposeAll()
  }
})

test('remote cat-file --batch recycles and retries ONCE when HEAD: returns missing; local & non-HEAD refs do not recycle', async () => {
  const spawns: FakeChildRecord[] = []
  const retryEvents: Array<{ repoRoot: string; ref: string }> = []
  const exitReasons: string[] = []
  let mode: 'recover-on-second' | 'always-missing' = 'recover-on-second'

  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    const spawnIndex = spawns.length + 1
    spawns.push({ command, args: [...args], options, proc })
    proc.stdin.on('data', (chunk: Buffer) => {
      const ref = chunk.toString('utf8').trim()
      if (mode === 'recover-on-second' && spawnIndex === 2) {
        const body = Buffer.from('recovered content\n', 'utf8')
        proc.stdout.write(`bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb blob ${body.length}\n`)
        proc.stdout.write(body)
        proc.stdout.write('\n')
        return
      }
      proc.stdout.write(`${ref} missing\n`)
    })
    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => (/^z:/i.test(p) ? p.replace(/^z:/i, '//fileserver/share').replace(/\\/g, '/') : null),
    isRemoteRepo: (p) => /^z:/i.test(p),
    remoteIdleTtlMs: 0,
    onRemoteHeadMissingRetry: (info) => retryEvents.push(info),
    onProcessExited: ({ reason }) => exitReasons.push(reason)
  })

  try {
    // 1. Remote `HEAD:` missing -> disposes stale daemon, respawns once, and succeeds.
    const recovered = await manager.readObject('Z:\\ws\\repo', 'git.exe', 'HEAD:src/bridge.c')
    assert.equal(recovered.found, true)
    assert.equal(recovered.data.toString('utf8'), 'recovered content\n')
    assert.equal(spawns.length, 2)
    assert.equal(spawns[0].proc.killed, true)
    assert.equal(spawns[1].proc.killed, false)
    assert.deepEqual(retryEvents, [{ repoRoot: 'Z:\\ws\\repo', ref: 'HEAD:src/bridge.c' }])
    assert.deepEqual(exitReasons, ['head-missing-recycle'])

    // 2. Remote `HEAD:` genuinely missing on both attempts -> retries ONCE (no infinite loop).
    mode = 'always-missing'
    manager.disposeAll()
    spawns.length = 0
    retryEvents.length = 0
    const stillMissing = await manager.readObject('Z:\\ws\\repo', 'git.exe', 'HEAD:src/gone.c')
    assert.equal(stillMissing.found, false)
    assert.equal(spawns.length, 2)
    assert.equal(spawns[0].proc.killed, true)
    assert.equal(retryEvents.length, 1)

    // 3. Remote non-HEAD ref (`:src/gone.c`) missing -> does NOT trigger HEAD recycle.
    manager.disposeAll()
    spawns.length = 0
    retryEvents.length = 0
    const missingIndex = await manager.readObject('Z:\\ws\\repo', 'git.exe', ':src/gone.c')
    assert.equal(missingIndex.found, false)
    assert.equal(spawns.length, 1)
    assert.equal(retryEvents.length, 0)

    // 4. Local repo `HEAD:` missing -> does NOT recycle/respawn.
    manager.disposeAll()
    spawns.length = 0
    retryEvents.length = 0
    const missingLocal = await manager.readObject('D:\\local\\repo', 'git.exe', 'HEAD:src/gone.c')
    assert.equal(missingLocal.found, false)
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0].proc.killed, false)
    assert.equal(retryEvents.length, 0)
  } finally {
    manager.disposeAll()
  }
})

test('Gap 4: disposeAll terminates both local and remote daemons immediately and shutdown hooks are wired across main + git-ipc-worker', async () => {
  const spawns: FakeChildRecord[] = []
  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    spawns.push({ command, args: [...args], options, proc })
    proc.stdin.on('data', () => {
      const body = Buffer.from('ok\n', 'utf8')
      proc.stdout.write(`cccccccccccccccccccccccccccccccccccccccc blob ${body.length}\n`)
      proc.stdout.write(body)
      proc.stdout.write('\n')
    })
    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => (/^z:/i.test(p) ? p.replace(/^z:/i, '//fileserver/share').replace(/\\/g, '/') : null),
    isRemoteRepo: (p) => /^z:/i.test(p),
    remoteIdleTtlMs: 60_000
  })

  // Spawn BOTH a local daemon and a remote daemon
  const localRes = await manager.readObject('D:\\local\\repo-a', 'git.exe', 'HEAD:README.md')
  const remoteRes = await manager.readObject('Z:\\remote\\repo-b', 'git.exe', 'HEAD:README.md')
  assert.equal(localRes.found, true)
  assert.equal(remoteRes.found, true)
  assert.equal(spawns.length, 2)
  assert.equal(spawns[0].proc.killed, false)
  assert.equal(spawns[1].proc.killed, false)

  // Calling disposeAll (as triggered by GitRuntimeManager.beginShutdown) kills BOTH daemons immediately
  manager.disposeAll()
  assert.equal(spawns[0].proc.killed, true)
  assert.equal(spawns[1].proc.killed, true)
  // Idempotent second disposeAll never throws
  manager.disposeAll()

  // Verify production shutdown wiring across runtime manager, batch singleton, and git-ipc-worker
  const readSource = (rel: string) =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const runtimeSrc = readSource('../../electron/main/git-runtime-manager.ts')
  const batchSrc = readSource('../../electron/main/git-cat-file-batch.ts')
  const workerEntrySrc = readSource('../../electron/main/git-ipc-worker-entry.ts')
  const workerClientSrc = readSource('../../electron/main/git-ipc-worker-client.ts')

  assert.match(runtimeSrc, /registerShutdownHook\s*\(/)
  assert.match(runtimeSrc, /this\.shutdownHooks/)
  assert.match(batchSrc, /gitRuntimeManager\.registerShutdownHook\([\s\S]*?gitCatFileBatch\.disposeAll\(\)/)
  assert.match(workerEntrySrc, /event:\s*'shutdown'/)
  assert.match(workerEntrySrc, /gitCatFileBatch\.disposeAll\(\)/)
  assert.match(workerClientSrc, /postMessage\(\{\s*event:\s*'shutdown'\s*\}\)/)
})

test('B5-5: mid-flight disposeForRepo/disposeAll with 10 concurrent queued reads spawns 0 zombie procs and never arms idle timers', async () => {
  const spawns: FakeChildRecord[] = []
  let armedTimers = 0
  let clearedTimers = 0
  const fakeSetTimeout = (_cb: () => void, _ms: number): ReturnType<typeof setTimeout> => {
    armedTimers += 1
    return { unref() { return this } } as unknown as ReturnType<typeof setTimeout>
  }
  const fakeClearTimeout = (_t: ReturnType<typeof setTimeout>): void => {
    clearedTimers += 1
  }

  let autoReply = false
  const fakeSpawn = (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ): ChildProcessWithoutNullStreams => {
    const proc = new FakeChildProcess()
    spawns.push({ command, args: [...args], options, proc })
    proc.stdin.on('data', () => {
      if (!autoReply) return
      const body = Buffer.from('ok\n', 'utf8')
      proc.stdout.write(`dddddddddddddddddddddddddddddddddddddddd blob ${body.length}\n`)
      proc.stdout.write(body)
      proc.stdout.write('\n')
    })
    return proc as unknown as ChildProcessWithoutNullStreams
  }

  const manager = new GitCatFileBatchManager({
    platform: 'win32',
    spawnFn: fakeSpawn as unknown as typeof import('child_process').spawn,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    resolveSmbUncPath: (p) => (/^z:/i.test(p) ? p.replace(/^z:/i, '//fileserver/share').replace(/\\/g, '/') : null),
    isRemoteRepo: (p) => /^z:/i.test(p),
    remoteIdleTtlMs: 90_000,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout
  })

  try {
    // 1. Queue 10 concurrent reads on the same repo while read #1 is awaiting stdout,
    //    then fire disposeForRepo() mid-flight.
    const reads1 = Array.from({ length: 10 }, (_, idx) =>
      manager.readObject('Z:\\ws\\race-repo', 'git.exe', `HEAD:file-${idx}.c`)
    )
    // Allow read #1 to enter executeOnce() and spawn the single child process.
    await new Promise((r) => setImmediate(r))
    assert.equal(spawns.length, 1, 'expected exactly 1 spawn before disposeForRepo')
    assert.equal(spawns[0].proc.killed, false)

    manager.disposeForRepo('Z:\\ws\\race-repo')
    const settled1 = await Promise.allSettled(reads1)

    assert.equal(spawns.length, 1, 'queued reads MUST NOT spawn zombie processes after disposeForRepo')
    assert.equal(spawns[0].proc.killed, true, 'active child process must be killed')
    assert.equal(manager.size(), 0)
    assert.equal(armedTimers, 0, 'idle timer must never arm on a disposed entry')
    for (const s of settled1) {
      assert.equal(s.status, 'rejected')
      assert.ok(
        s.reason instanceof CatFileBatchDisposedError ||
          /disposed/i.test(String(s.reason)),
        `expected CatFileBatchDisposedError, got: ${String(s.reason)}`
      )
    }

    // 2. Repeat across 2 repos with disposeAll() mid-flight -> 0 zombie spawns, 0 leaked procs.
    spawns.length = 0
    armedTimers = 0
    const reads2 = [
      ...Array.from({ length: 5 }, (_, idx) =>
        manager.readObject('Z:\\ws\\repo-1', 'git.exe', `HEAD:a-${idx}.c`)
      ),
      ...Array.from({ length: 5 }, (_, idx) =>
        manager.readObject('D:\\local\\repo-2', 'git.exe', `HEAD:b-${idx}.c`)
      )
    ]
    await new Promise((r) => setImmediate(r))
    assert.equal(spawns.length, 2, 'expected 1 spawn per repo before disposeAll')

    manager.disposeAll()
    const settled2 = await Promise.allSettled(reads2)

    assert.equal(spawns.length, 2, 'queued reads MUST NOT spawn zombie processes after disposeAll')
    assert.equal(spawns.filter((s) => !s.proc.killed).length, 0, '0 leaked live processes')
    assert.equal(manager.size(), 0)
    assert.equal(armedTimers, 0, 'idle timer must never arm after disposeAll')
    for (const s of settled2) {
      assert.equal(s.status, 'rejected')
    }

    // 3. Verify index-generation respawn STILL works cleanly (killCurrentProc does NOT poison disposed).
    spawns.length = 0
    autoReply = true
    const idx1 = await manager.readObject('Z:\\ws\\idx-repo', 'git.exe', ':src/a.c', undefined, 'gen-1')
    assert.equal(idx1.found, true)
    assert.equal(spawns.length, 1)
    const idx2 = await manager.readObject('Z:\\ws\\idx-repo', 'git.exe', ':src/a.c', undefined, 'gen-2')
    assert.equal(idx2.found, true)
    assert.equal(spawns.length, 2, 'new indexGeneration must recycle proc and respawn cleanly')
    assert.equal(spawns[0].proc.killed, true)
    assert.equal(spawns[1].proc.killed, false)
    assert.ok(clearedTimers >= 0)
  } finally {
    manager.disposeAll()
  }
})

test('Windows cmd\\git.exe shim EOF-first teardown: closes stdin first, skips same-tick proc.kill(), and falls back to kill only if hung', async () => {
  assert.equal(WINDOWS_BATCH_EOF_GRACE_MS, 120)

  class RealShapedFakeChild extends EventEmitter {
    stdout = new PassThrough()
    stderr = new PassThrough()
    stdin = new PassThrough()
    killed = false
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    killCalls = 0

    kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
      this.killCalls += 1
      this.killed = true
      this.signalCode = signal
      this.emit('exit', null, signal)
      this.emit('close', null, signal)
      return true
    }
  }

  // 1. Clean EOF-responding Windows child: stdin closes first, proc.kill() is NEVER called.
  const winCleanProcs: RealShapedFakeChild[] = []
  const winCleanMgr = new GitCatFileBatchManager({
    platform: 'win32',
    windowsEofGraceMs: 40,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    spawnFn: (() => {
      const proc = new RealShapedFakeChild()
      winCleanProcs.push(proc)
      proc.stdin.on('data', () => {
        const body = Buffer.from('win-ok\n', 'utf8')
        proc.stdout.write(`1111111111111111111111111111111111111111 blob ${body.length}\n`)
        proc.stdout.write(body)
        proc.stdout.write('\n')
      })
      proc.stdin.once('close', () => {
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.exitCode = 0
            proc.emit('exit', 0, null)
            proc.emit('close', 0, null)
          }
        }, 10)
      })
      return proc as unknown as ChildProcessWithoutNullStreams
    }) as unknown as typeof import('child_process').spawn
  })
  await winCleanMgr.readObject('D:\\local\\win-clean', 'git.exe', 'HEAD:a.txt')
  winCleanMgr.disposeAll()
  assert.equal(winCleanProcs[0].stdin.destroyed, true, 'stdin must be closed immediately')
  assert.equal(winCleanProcs[0].killCalls, 0, 'win32 teardown must NOT call proc.kill() on the same tick')
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(winCleanProcs[0].exitCode, 0, 'child exited cleanly on stdin EOF')
  assert.equal(winCleanProcs[0].killCalls, 0, 'fallback timer must cancel on clean EOF exit')

  // 2. Wedged Windows child ignoring EOF: stdin closes first, fallback timer kills after grace window.
  const winHungProcs: RealShapedFakeChild[] = []
  const winHungMgr = new GitCatFileBatchManager({
    platform: 'win32',
    windowsEofGraceMs: 35,
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    spawnFn: (() => {
      const proc = new RealShapedFakeChild()
      winHungProcs.push(proc)
      proc.stdin.on('data', () => {
        const body = Buffer.from('hung-ok\n', 'utf8')
        proc.stdout.write(`2222222222222222222222222222222222222222 blob ${body.length}\n`)
        proc.stdout.write(body)
        proc.stdout.write('\n')
      })
      return proc as unknown as ChildProcessWithoutNullStreams
    }) as unknown as typeof import('child_process').spawn
  })
  await winHungMgr.readObject('D:\\local\\win-hung', 'git.exe', 'HEAD:a.txt')
  winHungMgr.disposeAll()
  assert.equal(winHungProcs[0].stdin.destroyed, true)
  assert.equal(winHungProcs[0].killCalls, 0, 'must wait for EOF grace window before killing')
  await new Promise((r) => setTimeout(r, 75))
  assert.equal(winHungProcs[0].killCalls, 1, 'fallback timer must kill hung child after grace window')
  assert.equal(winHungProcs[0].killed, true)

  // 3. POSIX (darwin) retains immediate proc.kill() (no wrapper shim).
  const posixProcs: RealShapedFakeChild[] = []
  const posixMgr = new GitCatFileBatchManager({
    platform: 'darwin',
    getEnv: () => ({ GIT_OPTIONAL_LOCKS: '0' }),
    spawnFn: (() => {
      const proc = new RealShapedFakeChild()
      posixProcs.push(proc)
      proc.stdin.on('data', () => {
        const body = Buffer.from('posix-ok\n', 'utf8')
        proc.stdout.write(`3333333333333333333333333333333333333333 blob ${body.length}\n`)
        proc.stdout.write(body)
        proc.stdout.write('\n')
      })
      return proc as unknown as ChildProcessWithoutNullStreams
    }) as unknown as typeof import('child_process').spawn
  })
  await posixMgr.readObject('/tmp/posix-repo', 'git', 'HEAD:a.txt')
  posixMgr.disposeAll()
  assert.equal(posixProcs[0].killCalls, 1, 'POSIX teardown must kill immediately')
})
