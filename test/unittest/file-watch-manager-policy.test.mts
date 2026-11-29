/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/file-watch-manager-policy.test.mts
 *
 * Unit & real-filesystem integration tests for ProjectRootWatcherHub and the
 * 4-layer FileWatchManager:
 * - Shared ref-counted root subscription across consumers + WatcherConnectionError recovery
 * - Atomic temp+rename detection (N=5 cycles on real temp directory)
 * - Content-aware recordSavedContent (no self-echo, immediate post-save Agent edit,
 *   and revert back to pre-save content all work with zero 1000ms blind window)
 * - Monotonic readSeq discarding out-of-order slow reads
 * - Open-to-watch initialContent handshake closing startup races
 * - Layer 2 stat safety net catching silent watcher drops + Racy-Git same-tick writes
 * - Window hide/minimize pause & focus/show immediate reconciliation
 * - Out-of-root file graceful stat-only fallback (no extra directory watch handle)
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC } from '../../electron/shared/ipc-channels.ts'
import {
  isRelativePathIgnoredByRootWatcher,
  PROJECT_ROOT_WATCHER_IGNORE,
  ProjectRootWatcherHub,
  type ProjectRootWatchBackend
} from '../../electron/main/project-root-watcher-hub.ts'
import {
  FileWatchManager,
  type FileWatchTargetWindow,
  type FileWatchTracePayload
} from '../../electron/main/file-watch-manager.ts'
import {
  WatcherConnectionError,
  type WatchCallback,
  type WatchEvent
} from '../../electron/main/watcher-rpc.ts'

interface SentEvent {
  channel: string
  fullPath: string
  changeType: 'changed' | 'deleted'
  content?: string
}

class FakeBrowserWindow extends EventEmitter implements FileWatchTargetWindow {
  visible = true
  minimized = false
  destroyed = false
  sent: SentEvent[] = []
  webContents = {
    send: (channel: string, ...args: unknown[]) => {
      this.sent.push({
        channel,
        fullPath: String(args[0]),
        changeType: args[1] as 'changed' | 'deleted',
        content: args[2] as string | undefined
      })
    }
  }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isMinimized() { return this.minimized }
}

class FakeWatchBackend implements ProjectRootWatchBackend {
  subscribeCalls: string[] = []
  subscribeOptions: Array<{ ignore?: string[] } | undefined> = []
  unsubscribeCalls = 0
  private activeCallbacks = new Map<string, Set<WatchCallback>>()

  async subscribe(path: string, callback: WatchCallback, options?: { ignore?: string[] }) {
    this.subscribeCalls.push(path)
    this.subscribeOptions.push(options)
    let set = this.activeCallbacks.get(path)
    if (!set) {
      set = new Set()
      this.activeCallbacks.set(path, set)
    }
    set.add(callback)
    return {
      unsubscribe: async () => {
        this.unsubscribeCalls += 1
        set?.delete(callback)
      }
    }
  }

  emit(rootPath: string, events: WatchEvent[]): void {
    for (const cb of [...(this.activeCallbacks.get(rootPath) ?? [])]) {
      cb(null, events)
    }
  }

  emitError(rootPath: string, error: Error): void {
    for (const cb of [...(this.activeCallbacks.get(rootPath) ?? [])]) {
      cb(error, [])
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return predicate()
}

test('FWM-U01: ProjectRootWatcherHub shares ONE native watch across multiple subscribers & resubscribes on disconnect', async () => {
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend, {
    realpathFn: async (p) => p.replace('/var/', '/private/var/'),
    platform: 'darwin'
  })

  const receivedA: WatchEvent[][] = []
  const receivedB: WatchEvent[][] = []
  const outcomesB: string[] = []

  const hA = hub.subscribe('/var/proj', {
    onEvents: ({ events }) => receivedA.push(events)
  })
  await waitFor(() => backend.subscribeCalls.length === 1)

  // Second subscriber on same root must reuse the single underlying watch.
  const hB = hub.subscribe('/var/proj', {
    onEvents: ({ events }) => receivedB.push(events),
    onSubscribeOutcome: (info) => outcomesB.push(info.outcome)
  })

  assert.equal(backend.subscribeCalls.length, 1)
  assert.equal(hub.inspect().rootCount, 1)
  assert.equal(hub.inspect().totalListeners, 2)
  assert.deepEqual(outcomesB, ['ok'])

  backend.emit('/private/var/proj', [{ path: '/private/var/proj/doc.md', type: 'update' }])
  assert.equal(receivedA.length, 1)
  assert.equal(receivedB.length, 1)

  // Releasing one subscriber keeps the shared watch alive.
  hA.unsubscribe()
  assert.equal(backend.unsubscribeCalls, 0)
  assert.equal(hub.inspect().totalListeners, 1)

  // WatcherConnectionError triggers automatic resubscribe while listener remains.
  backend.emitError('/private/var/proj', new WatcherConnectionError('utility restarted'))
  const resubscribed = await waitFor(() => backend.subscribeCalls.length === 2)
  assert.equal(resubscribed, true)
  assert.ok(outcomesB.includes('resubscribe'))

  // Releasing last subscriber tears down the underlying watch.
  hB.unsubscribe()
  const unsubscribed = await waitFor(() => backend.unsubscribeCalls >= 2)
  assert.equal(unsubscribed, true)
  assert.equal(hub.inspect().rootCount, 0)
  hub.dispose()
})

test('FWM-U02: real temp-dir atomic temp+rename detected across N=5 cycles via Layer 1 + Layer 2', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-atomic-'))
  const targetPath = join(workDir, 'notes.md')
  await writeFile(targetPath, '# Initial\n', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    eventDebounceMs: 30,
    statProbeIntervalMs: 60
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: '# Initial\n' })
    await waitFor(() => backend.subscribeCalls.length === 1)
    const nativeRoot = backend.subscribeCalls[0]

    for (let i = 1; i <= 5; i++) {
      const nextContent = `# Atomic Cycle ${i}\n\nParagraph ${i}\n`
      const tmpPath = join(workDir, `.notes.md.tmp-${i}`)
      const prevCount = win.sent.filter((e) => e.changeType === 'changed').length
      await writeFile(tmpPath, nextContent, 'utf-8')
      await rename(tmpPath, targetPath)

      // Even on cycles where native watcher emits delete+create pair OR stays silent,
      // Layer 1 + Layer 2 converge cleanly without spurious deleted banners.
      if (i % 2 === 1) {
        backend.emit(nativeRoot, [
          { path: join(nativeRoot, 'notes.md'), type: 'delete' },
          { path: join(nativeRoot, 'notes.md'), type: 'create' }
        ])
      }

      const detected = await waitFor(() => {
        const changes = win.sent.filter((e) => e.changeType === 'changed')
        return changes.length > prevCount && changes[changes.length - 1].content === nextContent
      }, 2000)
      assert.equal(detected, true, `atomic cycle ${i} should be detected`)
    }

    // Zero false 'deleted' events during atomic renames.
    assert.equal(
      win.sent.filter((e) => e.changeType === 'deleted').length,
      0,
      'atomic temp+rename must not flash false deleted events'
    )
    // Logical path preserved in IPC payload.
    assert.ok(win.sent.every((e) => e.channel === IPC.PROJECT_FILE_CHANGED && e.fullPath === targetPath))
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U03: content-aware recordSavedContent suppresses self-echo, detects immediate Agent write & revert-to-V1', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-save-'))
  const targetPath = join(workDir, 'doc.md')
  await writeFile(targetPath, 'V1', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    eventDebounceMs: 25,
    statProbeIntervalMs: 80
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: 'V1' })
    await waitFor(() => backend.subscribeCalls.length === 1)
    const nativeRoot = backend.subscribeCalls[0]

    // 1. User saves V2 -> recordSavedContent -> OS event fires -> ZERO self-echo!
    await writeFile(targetPath, 'V2', 'utf-8')
    mgr.recordSavedContent(targetPath, 'V2')
    backend.emit(nativeRoot, [{ path: join(nativeRoot, 'doc.md'), type: 'update' }])
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(win.sent.length, 0, 'self-save must not emit spurious external change')

    // 2. Agent writes V3 only 10ms later (inside the old 1000ms suppressUntil blind window!).
    await writeFile(targetPath, 'V3-agent', 'utf-8')
    backend.emit(nativeRoot, [{ path: join(nativeRoot, 'doc.md'), type: 'update' }])
    const gotV3 = await waitFor(() => win.sent.some((e) => e.content === 'V3-agent'), 1500)
    assert.equal(gotV3, true, 'Agent write immediately after user save must NOT be dropped')

    // 3. User saves V2 again, then Agent reverts file back to V1 (previously dropped because
    //    old suppressNext never updated entry.lastContent).
    await writeFile(targetPath, 'V2', 'utf-8')
    mgr.recordSavedContent(targetPath, 'V2')
    await writeFile(targetPath, 'V1', 'utf-8')
    backend.emit(nativeRoot, [{ path: join(nativeRoot, 'doc.md'), type: 'update' }])
    const gotV1 = await waitFor(() => win.sent[win.sent.length - 1]?.content === 'V1', 1500)
    assert.equal(gotV1, true, 'Agent revert to pre-save V1 must be detected')
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U04: monotonic readSeq discards out-of-order slow read (never reverts newer content)', async () => {
  const win = new FakeBrowserWindow()
  const traces: FileWatchTracePayload[] = []
  let readCall = 0
  let releaseFirstRead!: (value: string) => void

  const mgr = new FileWatchManager(win, {
    watcherHub: null,
    eventDebounceMs: 10,
    statProbeIntervalMs: 0,
    trace: (p) => traces.push(p),
    statFn: async () => ({
      mtimeNs: BigInt(Date.now()) * 1_000_000n,
      size: 10n,
      ino: 1n
    }),
    readFileFn: async () => {
      readCall += 1
      if (readCall === 1) {
        return new Promise<string>((resolve) => {
          releaseFirstRead = resolve
        })
      }
      return 'V2-fresh'
    }
  })

  try {
    // Watch starts handshake read #1 (hangs until released).
    mgr.watch('/tmp/order.md', { initialContent: 'V0' })
    await waitFor(() => readCall === 1)

    // Reconcile starts read #2 which completes immediately with V2-fresh.
    await mgr.reconcileFile('/tmp/order.md', 'test-second')
    assert.equal(win.sent.length, 1)
    assert.equal(win.sent[0].content, 'V2-fresh')

    // Now the stale earlier read #1 resolves with V1-stale -> MUST be discarded!
    releaseFirstRead('V1-stale')
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(win.sent.length, 1, 'stale out-of-order read must never emit')
    assert.ok(traces.some((t) => t.outcome === 'skipped-stale-seq'))
  } finally {
    mgr.dispose()
  }
})

test('FWM-U05: initialContent handshake closes openFile->watchFile gap', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-init-'))
  const targetPath = join(workDir, 'race.md')
  // Disk already has V2 by the time watch() runs, while renderer opened V1.
  await writeFile(targetPath, '# Disk V2\n', 'utf-8')

  const win = new FakeBrowserWindow()
  const mgr = new FileWatchManager(win, {
    watcherHub: null,
    statProbeIntervalMs: 0
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: '# Renderer V1\n' })
    const caught = await waitFor(() => win.sent.some((e) => e.content === '# Disk V2\n'), 1500)
    assert.equal(caught, true, 'open->watch gap write must be emitted immediately on watch()')
  } finally {
    mgr.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U06: Layer 2 stat safety net catches silent watcher drops, Racy-Git same-tick writes, & pauses when hidden', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-probe-'))
  const targetPath = join(workDir, 'silent.md')
  await writeFile(targetPath, 'AAAA', 'utf-8')

  const win = new FakeBrowserWindow()
  const traces: FileWatchTracePayload[] = []
  // Watcher backend delivers ZERO events (simulating parcel-bundler/watcher#187 or WSL2/NFS).
  const silentBackend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(silentBackend)

  let fakeNow = Date.now()
  const realSt = await stat(targetPath, { bigint: true })
  let overrideSameTickStat = false

  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    statProbeIntervalMs: 50,
    racyWindowMs: 2000,
    now: () => fakeNow,
    trace: (p) => traces.push(p),
    statFn: async (p) => {
      if (overrideSameTickStat) {
        // Simulate coarse filesystem returning identical (mtimeNs, size, ino)
        // on a same-size write inside the 2000ms Racy-Git window.
        return { mtimeNs: realSt.mtimeNs, size: realSt.size, ino: realSt.ino }
      }
      const st = await stat(p, { bigint: true })
      return { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino }
    },
    readFileFn: (p) => readFile(p, 'utf-8')
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: 'AAAA' })
    assert.equal(mgr.inspect().statProbeActive, true)

    // 1. Same-size write with identical mocked stat inside the 2000ms Racy-Git window.
    overrideSameTickStat = true
    fakeNow = Number(realSt.mtimeNs / 1_000_000n) + 100
    await writeFile(targetPath, 'BBBB', 'utf-8')
    const caughtRacy = await waitFor(() => win.sent.some((e) => e.content === 'BBBB'), 1500)
    assert.equal(caughtRacy, true, 'Racy-Git 2000ms window must catch same-tick same-size edit')

    // 2. Window hide pauses Layer 2 stat probe immediately (zero background syscalls).
    overrideSameTickStat = false
    win.visible = false
    win.emit('hide')
    assert.equal(mgr.inspect().statProbeActive, false)
    assert.ok(traces.some((t) => t.outcome === 'visibility-paused'))

    await writeFile(targetPath, 'CCCC-while-hidden', 'utf-8')
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(
      win.sent.some((e) => e.content === 'CCCC-while-hidden'),
      false,
      'hidden window must pause stat polling'
    )

    // 3. Window focus/show resumes Layer 2 AND triggers immediate Layer 3 reconciliation.
    win.visible = true
    win.emit('focus')
    assert.equal(mgr.inspect().statProbeActive, true)
    const caughtOnFocus = await waitFor(
      () => win.sent.some((e) => e.content === 'CCCC-while-hidden'),
      1500
    )
    assert.equal(caughtOnFocus, true, 'window focus must immediately reconcile hidden changes')

    // 4. Genuine deletion emits 'deleted' once.
    await unlink(targetPath)
    const caughtDelete = await waitFor(() => win.sent.some((e) => e.changeType === 'deleted'), 1500)
    assert.equal(caughtDelete, true, 'genuine unlink must emit deleted')
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U07: out-of-root file uses Layer 2 stat-only fallback without opening extra directory handles', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'onward-fwm-repo-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'onward-fwm-outside-'))
  const outsideFile = join(outsideDir, 'external.md')
  await writeFile(outsideFile, 'OUT-1', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const traces: FileWatchTracePayload[] = []
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    statProbeIntervalMs: 50,
    trace: (p) => traces.push(p)
  })

  try {
    mgr.watch(outsideFile, { rootPath: repoDir, initialContent: 'OUT-1' })
    assert.equal(backend.subscribeCalls.length, 0, 'out-of-root file must not subscribe extra dir handle')
    assert.ok(traces.some((t) => t.outcome === 'watcher-fallback-stat-only' && t.reason === 'outside-root'))

    await writeFile(outsideFile, 'OUT-2', 'utf-8')
    const detected = await waitFor(() => win.sent.some((e) => e.content === 'OUT-2'), 1500)
    assert.equal(detected, true, 'out-of-root file still updates via Layer 2 stat safety net')
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(repoDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('FWM-U08: ProjectRootWatcherHub passes native ignores & ignored-dir files auto-fallback to Layer 2 stat', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'onward-fwm-ignore-'))
  const gitFile = join(repoDir, '.git', 'COMMIT_EDITMSG')
  const normalFile = join(repoDir, 'notes.md')
  await import('node:fs/promises').then(({ mkdir }) => mkdir(join(repoDir, '.git'), { recursive: true }))
  await writeFile(gitFile, 'msg-1', 'utf-8')
  await writeFile(normalFile, 'norm-1', 'utf-8')

  assert.equal(isRelativePathIgnoredByRootWatcher('.git/COMMIT_EDITMSG'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('node_modules/.cache/a.js'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('docs/readme.md'), false)

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const traces: FileWatchTracePayload[] = []
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    statProbeIntervalMs: 50,
    trace: (p) => traces.push(p)
  })

  try {
    // Watching a file inside .git/ must NOT subscribe root watcher; falls back to Layer 2.
    mgr.watch(gitFile, { rootPath: repoDir, initialContent: 'msg-1' })
    assert.equal(backend.subscribeCalls.length, 0)
    assert.ok(traces.some((t) => t.outcome === 'watcher-fallback-stat-only' && t.reason === 'ignored-by-root-watcher'))

    await writeFile(gitFile, 'msg-2', 'utf-8')
    const gitCaught = await waitFor(() => win.sent.some((e) => e.content === 'msg-2'), 1500)
    assert.equal(gitCaught, true, 'file inside ignored dir must still update via Layer 2 stat')

    // Watching a normal project file subscribes with PROJECT_ROOT_WATCHER_IGNORE.
    mgr.watch(normalFile, { rootPath: repoDir, initialContent: 'norm-1' })
    await waitFor(() => backend.subscribeCalls.length === 1)
    assert.deepEqual(backend.subscribeOptions[0]?.ignore, [...PROJECT_ROOT_WATCHER_IGNORE])
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('FWM-U09: syncKnownContent & unchanged recordSavedContent preserve lastStat (zero spurious Layer-2 reads)', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-syncstat-'))
  const targetPath = join(workDir, 'stable.md')
  await writeFile(targetPath, 'STABLE', 'utf-8')

  const win = new FakeBrowserWindow()
  const traces: FileWatchTracePayload[] = []
  let readCalls = 0
  const fixedStat = { mtimeNs: BigInt(Date.now() - 10_000) * 1_000_000n, size: 6n, ino: 77n }
  const mgr = new FileWatchManager(win, {
    watcherHub: null,
    statProbeIntervalMs: 40,
    trace: (p) => traces.push(p),
    statFn: async () => fixedStat,
    readFileFn: async () => {
      readCalls += 1
      return 'STABLE'
    }
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: 'STABLE' })
    await waitFor(() => readCalls === 1)
    const afterInitReads = readCalls

    // Calling syncKnownContent & recordSavedContent with unchanged content must NOT wipe lastStat.
    mgr.syncKnownContent(targetPath, 'STABLE')
    mgr.recordSavedContent(targetPath, 'STABLE')
    await new Promise((r) => setTimeout(r, 180))

    assert.equal(readCalls, afterInitReads, 'must not trigger no-baseline Layer-2 re-reads')
    assert.equal(
      traces.filter((t) => t.outcome === 'stat-probe-triggered').length,
      0,
      'zero spurious stat-probe-triggered events expected'
    )
  } finally {
    mgr.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U10: Layer-1-aware Layer-2 skips active debounce and suppresses redundant racy reads during streaming', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-l1aware-'))
  const targetPath = join(workDir, 'stream.md')
  await writeFile(targetPath, 'V1', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const traces: FileWatchTracePayload[] = []
  let readCalls = 0
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    eventDebounceMs: 40,
    burstDebounceMs: 80,
    eventMaxWaitMs: 120,
    statProbeIntervalMs: 30,
    racyWindowMs: 2000,
    trace: (p) => traces.push(p),
    readFileFn: async (p) => {
      readCalls += 1
      return readFile(p, 'utf-8')
    }
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: 'V1' })
    await waitFor(() => backend.subscribeCalls.length === 1)
    await waitFor(() => readCalls >= 1)
    const nativeRoot = backend.subscribeCalls[0]

    // Layer 1 delivers a change; then Layer 2 ticks multiple times inside the 2000ms window.
    await writeFile(targetPath, 'V2', 'utf-8')
    backend.emit(nativeRoot, [{ path: join(nativeRoot, 'stream.md'), type: 'update' }])
    await waitFor(() => win.sent.some((e) => e.content === 'V2'), 1500)
    const readsAfterV2 = readCalls
    await new Promise((r) => setTimeout(r, 180))

    assert.equal(readCalls, readsAfterV2, 'Layer 2 must not double-read inside racy window while Layer 1 is active')
    assert.equal(
      traces.filter((t) => t.outcome === 'stat-probe-triggered').length,
      0,
      'zero redundant stat-probe triggers during active Layer-1 delivery'
    )
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U11: bounded throttle+debounce prevents 60ms starvation via maxWait and coalesces sustained bursts', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-throttle-'))
  const targetPath = join(workDir, 'fast.md')
  await writeFile(targetPath, 'F0', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const traces: FileWatchTracePayload[] = []
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    eventDebounceMs: 80,
    burstDebounceMs: 160,
    eventMaxWaitMs: 220,
    statProbeIntervalMs: 0, // Disable Layer 2 so ONLY Layer 1 can emit!
    trace: (p) => traces.push(p)
  })

  try {
    mgr.watch(targetPath, { rootPath: workDir, initialContent: 'F0' })
    await waitFor(() => backend.subscribeCalls.length === 1)
    const nativeRoot = backend.subscribeCalls[0]

    // Stream 14 writes at 40ms intervals (< 80ms debounce!) over ~560ms.
    // Pure trailing debounce would emit 0 times during the stream; maxWait=220ms
    // MUST emit mid-stream while coalescing 14 writes into far fewer IPC pushes.
    let midStreamEmits = 0
    for (let i = 1; i <= 14; i += 1) {
      await writeFile(targetPath, `F${i}`, 'utf-8')
      backend.emit(nativeRoot, [{ path: join(nativeRoot, 'fast.md'), type: 'update' }])
      await new Promise((r) => setTimeout(r, 40))
      if (i === 10) {
        midStreamEmits = win.sent.filter((e) => e.changeType === 'changed').length
      }
    }

    const converged = await waitFor(() => win.sent[win.sent.length - 1]?.content === 'F14', 1500)
    assert.equal(converged, true, 'final burst content must converge')
    assert.ok(midStreamEmits >= 1, `Layer 1 maxWait must emit mid-stream without starving (got ${midStreamEmits})`)
    const totalEmits = win.sent.filter((e) => e.changeType === 'changed').length
    assert.ok(totalEmits < 10, `burst coalescing should cut 14 writes down (got ${totalEmits})`)
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U12: single per-root bucket dispatches O(1) across multiple watched files & skips unrelated storm', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'onward-fwm-bucket-'))
  const fileA = join(workDir, 'a.md')
  const fileB = join(workDir, 'b.md')
  await writeFile(fileA, 'A0', 'utf-8')
  await writeFile(fileB, 'B0', 'utf-8')

  const win = new FakeBrowserWindow()
  const backend = new FakeWatchBackend()
  const hub = new ProjectRootWatcherHub(backend)
  const mgr = new FileWatchManager(win, {
    watcherHub: hub,
    eventDebounceMs: 20,
    statProbeIntervalMs: 0
  })

  try {
    mgr.watch(fileA, { rootPath: workDir, initialContent: 'A0' })
    mgr.watch(fileB, { rootPath: workDir, initialContent: 'B0' })
    await waitFor(() => backend.subscribeCalls.length === 1)

    // Both watched files share ONE hub listener and ONE root bucket.
    assert.equal(hub.inspect().totalListeners, 1)
    assert.equal(mgr.inspect().rootBucketCount, 1)

    const nativeRoot = backend.subscribeCalls[0]
    await writeFile(fileB, 'B1', 'utf-8')
    const stormEvents: WatchEvent[] = Array.from({ length: 1000 }, (_, i) => ({
      path: join(nativeRoot, 'out', `unrelated-${i}.js`),
      type: 'update' as const
    }))
    stormEvents.push({ path: join(nativeRoot, 'b.md'), type: 'update' })
    backend.emit(nativeRoot, stormEvents)

    const gotB1 = await waitFor(() => win.sent.some((e) => e.fullPath === fileB && e.content === 'B1'), 1500)
    assert.equal(gotB1, true)
    assert.equal(win.sent.some((e) => e.fullPath === fileA), false)

    // Unwatching fileA keeps the single bucket alive for fileB; unwatching fileB tears it down.
    mgr.unwatch(fileA)
    assert.equal(mgr.inspect().rootBucketCount, 1)
    mgr.unwatch(fileB)
    assert.equal(mgr.inspect().rootBucketCount, 0)
    assert.equal(hub.inspect().rootCount, 0)
  } finally {
    mgr.dispose()
    hub.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('FWM-U13: MAX_WATCH_READ_BYTES size cap skips oversized files before reading UTF-8 over IPC', async () => {
  const win = new FakeBrowserWindow()
  const traces: FileWatchTracePayload[] = []
  let readCalls = 0
  const mgr = new FileWatchManager(win, {
    watcherHub: null,
    statProbeIntervalMs: 0,
    maxReadBytes: 1024,
    trace: (p) => traces.push(p),
    statFn: async () => ({
      mtimeNs: BigInt(Date.now()) * 1_000_000n,
      size: 2048n,
      ino: 55n
    }),
    readFileFn: async () => {
      readCalls += 1
      return 'should-never-be-read'
    }
  })

  try {
    mgr.watch('/tmp/huge.md', { initialContent: 'small' })
    await waitFor(() => traces.some((t) => t.outcome === 'skipped-size-cap'), 1500)
    assert.equal(readCalls, 0, 'oversized file must not invoke readFile')
    assert.equal(win.sent.length, 0, 'oversized file must not emit IPC payload')
  } finally {
    mgr.dispose()
  }
})

test('FWM-U14: syncKnownContent & recordSavedContent racing in-flight readAndEmit never leak activeReadCount', async () => {
  const win = new FakeBrowserWindow()
  const traces: FileWatchTracePayload[] = []
  let readCall = 0
  let releaseBlockedRead!: (value: string) => void
  let diskMtimeMs = Date.now() - 5000
  let diskContent = 'V1-initial'

  const mgr = new FileWatchManager(win, {
    watcherHub: null,
    statProbeIntervalMs: 40,
    trace: (p) => traces.push(p),
    statFn: async () => ({
      mtimeNs: BigInt(diskMtimeMs) * 1_000_000n,
      size: BigInt(diskContent.length),
      ino: 88n
    }),
    readFileFn: async () => {
      readCall += 1
      if (readCall === 1) {
        return new Promise<string>((resolve) => {
          releaseBlockedRead = resolve
        })
      }
      return diskContent
    }
  })

  try {
    // 1. Start handshake read #1 (blocked in flight).
    mgr.watch('/tmp/race-inflight.md', { initialContent: 'V0' })
    await waitFor(() => readCall === 1)

    // 2. While read #1 is in flight, both syncKnownContent and recordSavedContent bump readSeq!
    //    Previously `if (entry.readSeq === seq) entry.readInFlight = false` skipped clearing
    //    `readInFlight`, permanently blocking Layer 2 stat probes forever.
    mgr.syncKnownContent('/tmp/race-inflight.md', 'V2-synced')
    mgr.recordSavedContent('/tmp/race-inflight.md', 'V2-saved')

    // 3. Blocked read #1 finishes and is discarded as stale.
    releaseBlockedRead('V1-stale')
    await waitFor(() => traces.some((t) => t.outcome === 'skipped-stale-seq'), 1500)

    // 4. External disk mutation happens -> Layer 2 stat-probe MUST NOT be blocked and must emit V3!
    diskMtimeMs += 5000
    diskContent = 'V3-after-race'
    const caughtV3 = await waitFor(() => win.sent.some((e) => e.content === 'V3-after-race'), 1500)
    assert.equal(caughtV3, true, 'Layer 2 stat probe must still run after superseded in-flight read completes')
  } finally {
    mgr.dispose()
  }
})
