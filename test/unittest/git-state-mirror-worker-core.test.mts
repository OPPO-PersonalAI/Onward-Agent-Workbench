/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-worker-core.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  addMirrorWatcherGroupEntry,
  beginMirrorRecompute,
  beginMirrorPoll,
  buildCrossRepoWatcherIgnoreGlobs,
  classifyEventPath,
  computeMirrorWatcherBackoffMs,
  computeMirrorWatcherDegradedPollIntervalMs,
  computeRemoteHeadSplitBrainBackoffMs,
  computeRemoteStatusTimeoutBackoffMs,
  completeMirrorAttach,
  computeMirrorDelta,
  createMirrorWorkerEntry,
  finishMirrorPoll,
  finishMirrorRecomputeIfCurrent,
  getRemainingRemoteHeadQuietBackoffMs,
  getRemainingRemoteStatusTimeoutBackoffMs,
  hardenReadonlyGitEnv,
  isMirrorWatcherPathMissingError,
  isRemoteHeadSplitBrainSignal,
  MIRROR_REMOTE_STATUS_TIMEOUT_BACKOFF_CAP_MS,
  MIRROR_REMOTE_STATUS_TIMEOUT_BACKOFF_MS,
  MIRROR_WATCHER_IGNORE,
  requestMirrorAttach,
  requestMirrorDetach,
  normaliseMirrorRepoRootKey,
  resolveMirrorWatcherRoot,
  SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS
} from '../../electron/main/git-state-mirror-worker-core.ts'

import type { MirrorState } from '../../electron/main/git-state-mirror-types.ts'

function snapshot(cwd: string, status: MirrorState['status'], capturedAt: number): MirrorState {
  return {
    cwd,
    repoRoot: cwd,
    repoName: 'repo',
    branch: 'main',
    status,
    files: status === 'clean'
      ? []
      : [{
          filename: 'Cargo.lock',
          status: 'M',
          additions: 1,
          deletions: 0,
          changeType: 'unstaged',
          resourceGroup: 'workingTree',
          originalRef: 'index',
          modifiedRef: 'workingTree'
        }],
    capturedAt,
    changeFingerprint: status === 'clean' ? 'clean' : 'modified-v1',
    generation: 1
  }
}

test('worktree lock files are allowed while git-internal lock files are filtered', () => {
  assert.deepEqual(classifyEventPath('/repo/Cargo.lock', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/yarn.lock', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('C:\\repo\\pnpm-lock.yaml', 'C:\\repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/index.lock', '/repo'), {
    drop: true,
    reason: 'lockfile'
  })
  assert.deepEqual(classifyEventPath('C:\\repo\\.git\\index.lock', 'C:\\repo'), {
    drop: true,
    reason: 'lockfile'
  })
})

test('atomic-save temp files are dropped while the real file is allowed', () => {
  // `.tmp.<pid>.<hash>` write-temp-then-rename artifacts must be dropped.
  assert.deepEqual(
    classifyEventPath('/repo/src/app.py.tmp.7432.3fe8206c1a01', '/repo'),
    { drop: true, reason: 'tmpfile' }
  )
  assert.deepEqual(
    classifyEventPath('C:\\repo\\src\\app.py.tmp.7432.9ccfbe7edbb5', 'C:\\repo'),
    { drop: true, reason: 'tmpfile' }
  )
  // The REAL file (the rename target) must still be allowed -> triggers recompute.
  assert.deepEqual(
    classifyEventPath('/repo/src/app.py', '/repo'),
    { drop: false, reason: 'allowed' }
  )
  // Legitimate files that merely contain "tmp" or digits must NOT be dropped.
  assert.deepEqual(classifyEventPath('/repo/config.tmp.json', '/repo'), { drop: false, reason: 'allowed' })
  assert.deepEqual(classifyEventPath('/repo/foo.tmp', '/repo'), { drop: false, reason: 'allowed' })
  assert.deepEqual(classifyEventPath('/repo/v2.0.1.md', '/repo'), { drop: false, reason: 'allowed' })
  assert.deepEqual(classifyEventPath('/repo/main.c', '/repo'), { drop: false, reason: 'allowed' })
})

test('git watcher allowlist still permits durable git state files', () => {
  assert.deepEqual(classifyEventPath('/repo/.git/index', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/refs/heads/main', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/logs/HEAD', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/logs/refs/heads/main', '/repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('C:\\repo\\.git\\logs\\refs\\heads\\main', 'C:\\repo'), {
    drop: false,
    reason: 'allowed'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/objects/ab/cdef', '/repo'), {
    drop: true,
    reason: 'gitObjects'
  })
  assert.deepEqual(classifyEventPath('/repo/.git/logs/HEAD.lock', '/repo'), {
    drop: true,
    reason: 'lockfile'
  })
})

test('classifyEventPath filters NESTED submodule .git churn (Windows invalidation-storm fix)', () => {
  // A submodule with a classic-layout .git directory: its index.lock churn
  // (from the user's git, or our own probes) must NOT fire the parent watcher.
  assert.deepEqual(
    classifyEventPath('/repo/src/third_party/sublib/.git/index.lock', '/repo'),
    { drop: true, reason: 'lockfile' }
  )
  assert.deepEqual(
    classifyEventPath('C:\\repo\\src\\third_party\\sublib\\.git\\index.lock', 'C:\\repo'),
    { drop: true, reason: 'lockfile' }
  )
  assert.deepEqual(
    classifyEventPath('/repo/sub/.git/objects/ab/cdef', '/repo'),
    { drop: true, reason: 'gitObjects' }
  )
  // A real submodule state change (HEAD / index) is still allowed to fire.
  assert.deepEqual(
    classifyEventPath('/repo/sub/.git/HEAD', '/repo'),
    { drop: false, reason: 'allowed' }
  )
  // A submodule WORKING-TREE file change is a real change → must still fire.
  assert.deepEqual(
    classifyEventPath('/repo/src/third_party/sublib/lib/widget.c', '/repo'),
    { drop: false, reason: 'allowed' }
  )
  // The submodule .git entry node itself is internal noise.
  assert.deepEqual(
    classifyEventPath('/repo/sub/.git', '/repo'),
    { drop: true, reason: 'gitInternal' }
  )
})

test('Parcel ignore list keeps durable git state files visible', () => {
  const ignored = new Set<string>(MIRROR_WATCHER_IGNORE as readonly string[])
  assert.equal(ignored.has('.git/objects/**'), true)
  assert.equal(ignored.has('node_modules/**'), true)
  assert.equal(ignored.has('.git/index'), false)
  assert.equal(ignored.has('.git/HEAD'), false)
  assert.equal(ignored.has('.git/refs/**'), false)
  assert.equal(ignored.has('.git/packed-refs'), false)
})

test('hardenReadonlyGitEnv disables git optional locks without mutating the input', () => {
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/home/me' }
  const hardened = hardenReadonlyGitEnv(base)
  // GIT_OPTIONAL_LOCKS=0 stops `git status` from refreshing/rewriting .git/index,
  // which would otherwise re-trigger the mirror watcher (self-recompute storm).
  assert.equal(hardened.GIT_OPTIONAL_LOCKS, '0')
  // Upstream PATH augmentation and other env keys must survive untouched.
  assert.equal(hardened.PATH, '/usr/bin:/bin')
  assert.equal(hardened.HOME, '/home/me')
  // Pure function: the caller's env object is not mutated.
  assert.equal(base.GIT_OPTIONAL_LOCKS, undefined)
})

test('watcher backoff uses 800/1600/3200/5000 cap', () => {
  assert.equal(computeMirrorWatcherBackoffMs(0), 800)
  assert.equal(computeMirrorWatcherBackoffMs(1), 800)
  assert.equal(computeMirrorWatcherBackoffMs(2), 1600)
  assert.equal(computeMirrorWatcherBackoffMs(3), 3200)
  assert.equal(computeMirrorWatcherBackoffMs(4), 5000)
  assert.equal(computeMirrorWatcherBackoffMs(99), 5000)
})

test('path missing errors are classified for suspended watcher state', () => {
  assert.equal(isMirrorWatcherPathMissingError(Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })), true)
  assert.equal(isMirrorWatcherPathMissingError(new Error('watched path does not exist')), true)
  assert.equal(isMirrorWatcherPathMissingError(new Error('permission denied')), false)
})

test('watcher root is only armed for resolved git repositories', () => {
  // Use platform-native absolute paths so path.resolve() (called inside
  // resolveMirrorWatcherRoot) is an identity transform and does not prepend
  // the current drive letter to a POSIX-style /Users/... path on Windows.
  const testRepoRoot = process.platform === 'win32'
    ? 'C:\\Users\\test\\Projects\\repo'
    : '/Users/test/Projects/repo'
  const testSubdirCwd = process.platform === 'win32'
    ? 'C:\\Users\\test\\Projects\\repo\\packages\\app'
    : '/Users/test/Projects/repo/packages/app'

  const nonRepo: MirrorState = {
    cwd: testRepoRoot,
    repoRoot: null,
    repoName: null,
    branch: null,
    status: null,
    files: [],
    capturedAt: 100,
    changeFingerprint: '',
    generation: 1
  }
  const subdirRepo: MirrorState = {
    cwd: testSubdirCwd,
    repoRoot: testRepoRoot,
    repoName: 'repo',
    branch: 'main',
    status: 'clean',
    files: [],
    capturedAt: 100,
    changeFingerprint: 'clean',
    generation: 1
  }

  assert.equal(resolveMirrorWatcherRoot(nonRepo), null)
  assert.equal(resolveMirrorWatcherRoot(subdirRepo), testRepoRoot)
})

test('detach while attach is in flight disposes the late watcher handle', async () => {
  const entry = createMirrorWorkerEntry('/repo')
  const calls: string[] = []

  assert.equal(requestMirrorAttach(entry), 'start')
  assert.equal(await requestMirrorDetach(entry), 'pending-attach')
  assert.equal(entry.attachInFlight, true)
  assert.equal(entry.detachRequested, true)

  const completed = await completeMirrorAttach(entry, async () => {
    calls.push('unsubscribe')
  })

  assert.equal(completed, 'detached')
  assert.deepEqual(calls, ['unsubscribe'])
  assert.equal(entry.attachInFlight, false)
  assert.equal(entry.watcherDispose, null)
})

test('detach clears debounce/restart/poll/probe timers and pending paths', async () => {
  const entry = createMirrorWorkerEntry('/repo')
  entry.pendingPaths.add('/repo/file.txt')
  entry.pendingSince = 123
  entry.debounceTimer = setTimeout(() => {}, 10_000)
  entry.restartTimer = setTimeout(() => {}, 10_000)
  entry.pollTimer = setTimeout(() => {}, 10_000)
  entry.suspendedProbeTimer = setTimeout(() => {}, 10_000)

  const result = await requestMirrorDetach(entry)

  assert.equal(result, 'idle')
  assert.equal(entry.debounceTimer, null)
  assert.equal(entry.restartTimer, null)
  assert.equal(entry.pollTimer, null)
  assert.equal(entry.suspendedProbeTimer, null)
  assert.equal(entry.pendingSince, null)
  assert.equal(entry.pendingPaths.size, 0)
})

test('rapid resubscribe cancels a pending detach during attach', async () => {
  const entry = createMirrorWorkerEntry('/repo')
  const calls: string[] = []

  assert.equal(requestMirrorAttach(entry), 'start')
  assert.equal(await requestMirrorDetach(entry), 'pending-attach')
  assert.equal(requestMirrorAttach(entry), 'resume-in-flight')

  const completed = await completeMirrorAttach(entry, async () => {
    calls.push('unsubscribe')
  })

  assert.equal(completed, 'attached')
  assert.deepEqual(calls, [])
  assert.equal(entry.attachInFlight, false)
  assert.equal(entry.detachRequested, false)
  assert.equal(typeof entry.watcherDispose, 'function')
})

test('newer recompute wins over stale in-flight recompute completion', () => {
  const entry = createMirrorWorkerEntry('/repo')
  const oldGeneration = beginMirrorRecompute(entry)
  const newGeneration = beginMirrorRecompute(entry)

  const newDelta = finishMirrorRecomputeIfCurrent(entry, newGeneration, snapshot(entry.cwd, 'modified', 200))
  const oldDelta = finishMirrorRecomputeIfCurrent(entry, oldGeneration, snapshot(entry.cwd, 'clean', 100))

  assert.notEqual(newDelta, null)
  assert.equal(oldDelta, null)
  assert.equal(entry.state?.status, 'modified')
  assert.equal(entry.state?.capturedAt, 200)
})

test('poll in flight skips next tick until current poll finishes', () => {
  const entry = createMirrorWorkerEntry('/repo')
  assert.equal(beginMirrorPoll(entry), 'start')
  assert.equal(beginMirrorPoll(entry), 'skip-in-flight')
  finishMirrorPoll(entry)
  assert.equal(beginMirrorPoll(entry), 'start')
  finishMirrorPoll(entry)
})

test('repo root dedupe reuses one watcher for cwd and subdir', () => {
  const groups = new Map()
  const root = '/Users/test/Projects/repo'
  const first = addMirrorWatcherGroupEntry(groups, root, root)
  const second = addMirrorWatcherGroupEntry(groups, root, `${root}/packages/app`)

  assert.equal(first.created, true)
  assert.equal(second.created, false)
  assert.equal(groups.size, 1)
  assert.equal(first.group, second.group)
  assert.equal(second.group.entries.size, 2)
})

test('repo root key normalizes Windows drive letter, case, slashes, and preserves drive roots', () => {
  assert.equal(normaliseMirrorRepoRootKey('C:\\Repo\\Project\\'), 'c:/repo/project')
  assert.equal(normaliseMirrorRepoRootKey('c:/Repo/Project'), 'c:/repo/project')
  assert.equal(normaliseMirrorRepoRootKey('Z:\\'), 'z:/')
  assert.equal(normaliseMirrorRepoRootKey('z:/'), 'z:/')
  assert.equal(normaliseMirrorRepoRootKey('\\\\?\\Z:\\Workspace\\Repo\\'), 'z:/workspace/repo')
  assert.equal(normaliseMirrorRepoRootKey('/Users/Dev/Repo/', 'darwin'), '/Users/Dev/Repo')
  assert.equal(normaliseMirrorRepoRootKey('/', 'linux'), '/')
})

// ---------------------------------------------------------------------------
// computeMirrorDelta — Phase 2 generation propagation
// ---------------------------------------------------------------------------

function stateWithGen(cwd: string, status: MirrorState['status'], generation: number): MirrorState {
  return {
    cwd,
    repoRoot: cwd,
    repoName: 'repo',
    branch: 'main',
    status,
    files: [],
    capturedAt: Date.now(),
    changeFingerprint: 'same',
    generation
  }
}

test('computeMirrorDelta seeds generation on the first snapshot (prev === null)', () => {
  const next = stateWithGen('/repo', 'clean', 7)
  const delta = computeMirrorDelta(null, next)
  // First snapshot is treated as a full carry-through; generation must
  // be present so the renderer can seed its identity-key correctly.
  assert.equal((delta as MirrorState).generation, 7)
})

test('computeMirrorDelta carries generation only when it changed', () => {
  const prev = stateWithGen('/repo', 'clean', 5)
  const sameGen = stateWithGen('/repo', 'modified', 5)
  const bumpedGen = stateWithGen('/repo', 'modified', 6)

  const sameDelta = computeMirrorDelta(prev, sameGen)
  // status flipped clean → modified, but generation stayed the same:
  // the delta carries the status change without re-stating generation.
  assert.equal(sameDelta.status, 'modified')
  assert.equal((sameDelta as Partial<MirrorState>).generation, undefined)

  const bumpDelta = computeMirrorDelta(prev, bumpedGen)
  // Both status AND generation changed — both surface in the delta so
  // the renderer can both update branch chip AND remount the editor.
  assert.equal(bumpDelta.status, 'modified')
  assert.equal((bumpDelta as MirrorState).generation, 6)
})

test('computeMirrorDelta surfaces a pure-generation bump even when content is byte-identical', () => {
  // This is the "Refresh Changes" path. State is structurally the same
  // (same branch / status / files) — only generation incremented.
  // The delta MUST carry the new generation so the renderer's
  // DiffEditor key changes and the mount lifecycle resets.
  const prev = stateWithGen('/repo', 'modified', 3)
  const next = stateWithGen('/repo', 'modified', 4)
  const delta = computeMirrorDelta(prev, next)
  assert.equal((delta as MirrorState).generation, 4)
  // Other fields are unchanged and should NOT bloat the delta.
  assert.equal(delta.status, undefined)
  assert.equal(delta.repoRoot, undefined)
  assert.equal(delta.files, undefined)
})

test('computeMirrorDelta surfaces a changed-resource fingerprint when status shape is unchanged', () => {
  const prev = snapshot('/repo', 'modified', 100)
  const next = {
    ...snapshot('/repo', 'modified', 200),
    changeFingerprint: 'modified-v2'
  }

  const delta = computeMirrorDelta(prev, next)
  assert.equal(delta.changeFingerprint, 'modified-v2')
  assert.equal(delta.status, undefined)
  assert.equal(delta.files, undefined)
})

test('computeMirrorDelta surfaces a ref-only move (refsDigest changed) as a minimal NON-EMPTY delta — the push freshness signal', () => {
  // A `git push` advances origin/<branch> without moving HEAD: branchOid / status
  // / files are byte-identical, only refsDigest moves. The delta MUST carry
  // refsDigest so the worker-entry short-circuit (`Object.keys(delta).length <= 1`)
  // passes and a mirror-update broadcasts → the History cache re-keys. Without
  // this, the ref move would be swallowed (the original phantom-fork-after-push bug).
  const prev = { ...stateWithGen('/repo', 'clean', 1), refsDigest: 'refs-pre' }
  const next = { ...stateWithGen('/repo', 'clean', 1), refsDigest: 'refs-post' }
  const delta = computeMirrorDelta(prev, next)
  assert.equal(delta.refsDigest, 'refs-post')
  // Unchanged dimensions must NOT bloat the delta.
  assert.equal(delta.status, undefined)
  assert.equal(delta.files, undefined)
  assert.equal((delta as Partial<MirrorState>).branchOid, undefined)
  // Non-empty beyond capturedAt → the broadcast fires.
  assert.ok(Object.keys(delta).length > 1)
})

test('computeMirrorDelta seeds refsDigest on the first snapshot (prev === null)', () => {
  const next = { ...stateWithGen('/repo', 'clean', 1), refsDigest: 'refs-seed' }
  const delta = computeMirrorDelta(null, next)
  assert.equal(delta.refsDigest, 'refs-seed')
})

test('normaliseMirrorRepoRootKey preserves UNC double-slash and lowercases full UNC paths consistently', () => {
  assert.equal(
    normaliseMirrorRepoRootKey('\\\\FileServer\\Share\\Code\\Repo\\'),
    '//fileserver/share/code/repo'
  )
  assert.equal(
    normaliseMirrorRepoRootKey('//FILESERVER/SHARE//Code/Repo/'),
    '//fileserver/share/code/repo'
  )
  assert.equal(
    normaliseMirrorRepoRootKey('\\\\?\\UNC\\FileServer\\Share\\Code\\Repo\\'),
    '//fileserver/share/code/repo'
  )
})

test('computeMirrorDelta propagates dubiousOwnershipReadOnly transitions', () => {
  const initial = computeMirrorDelta(null, {
    ...snapshot('/repo', 'clean', 100),
    dubiousOwnershipReadOnly: true
  })
  assert.equal(initial.dubiousOwnershipReadOnly, true)

  const cleared = computeMirrorDelta(
    { ...snapshot('/repo', 'clean', 100), dubiousOwnershipReadOnly: true },
    { ...snapshot('/repo', 'clean', 200), dubiousOwnershipReadOnly: undefined }
  )
  assert.equal(cleared.dubiousOwnershipReadOnly, false)
})

test('classifyEventPath handles Windows case-insensitivity and extended-length prefixes', () => {
  assert.deepEqual(
    classifyEventPath('Z:\\Repo\\Project\\SRC\\App.ts', 'z:/repo/project', 'win32'),
    { drop: false, reason: 'allowed' }
  )
  assert.deepEqual(
    classifyEventPath('z:/repo/project/.GIT/INDEX', 'Z:\\Repo\\Project', 'win32'),
    { drop: false, reason: 'allowed' }
  )
  assert.deepEqual(
    classifyEventPath('Z:\\Repo\\Project\\.GIT\\HEAD', 'z:/repo/project', 'win32'),
    { drop: false, reason: 'allowed' }
  )
  assert.deepEqual(
    classifyEventPath('Z:\\Repo\\Project\\.GIT\\INDEX.LOCK', 'z:/repo/project', 'win32'),
    { drop: true, reason: 'lockfile' }
  )
  assert.deepEqual(
    classifyEventPath('Z:\\Repo\\Project\\.git\\objects\\aa\\bb', 'Z:\\Repo\\Project', 'win32'),
    { drop: true, reason: 'gitObjects' }
  )
  assert.deepEqual(
    classifyEventPath('\\\\?\\UNC\\FileServer\\Share\\Repo\\.git\\HEAD', '//fileserver/share/repo', 'win32'),
    { drop: false, reason: 'allowed' }
  )
  assert.deepEqual(
    classifyEventPath('\\\\?\\UNC\\FileServer\\Share\\Repo\\.git\\FETCH_HEAD', '//fileserver/share/repo', 'win32'),
    { drop: true, reason: 'gitInternal' }
  )
  assert.deepEqual(
    classifyEventPath('z:/src/main.ts', 'Z:\\', 'win32'),
    { drop: false, reason: 'allowed' }
  )
  assert.deepEqual(
    classifyEventPath('Z:\\Repo\\sub\\.GIT\\index.lock', 'z:/repo', 'win32'),
    { drop: true, reason: 'lockfile' }
  )
})

test('remote watcher backoff uses 5s/15s/30s/60s cap and 12s degraded polling interval', () => {
  assert.equal(computeMirrorWatcherBackoffMs(1, { isRemote: true }), 5_000)
  assert.equal(computeMirrorWatcherBackoffMs(2, { isRemote: true }), 15_000)
  assert.equal(computeMirrorWatcherBackoffMs(3, { isRemote: true }), 30_000)
  assert.equal(computeMirrorWatcherBackoffMs(4, { isRemote: true }), 60_000)
  assert.equal(computeMirrorWatcherBackoffMs(10, { isRemote: true }), 60_000)
  assert.equal(computeMirrorWatcherDegradedPollIntervalMs({ isRemote: false }), 3_000)
  assert.equal(computeMirrorWatcherDegradedPollIntervalMs({ isRemote: true }), 12_000)
})

test('buildCrossRepoWatcherIgnoreGlobs emits rel for file linkfiles and rel + rel/** for dirs/nested projects', () => {
  const globs = buildCrossRepoWatcherIgnoreGlobs([
    { relPath: 'Makefile', source: 'linkfile', kind: 'file' },
    { relPath: 'vendor/nested_repo', source: 'nested-project', kind: 'dir' },
    { relPath: 'linked_dir', source: 'linkfile', kind: 'unknown' },
    { relPath: 'Makefile', source: 'linkfile', kind: 'file' }
  ])
  assert.deepEqual(globs, [
    'Makefile',
    'vendor/nested_repo',
    'vendor/nested_repo/**',
    'linked_dir',
    'linked_dir/**'
  ])
})

test('computeMirrorDelta seeds and propagates isDetached transitions', () => {
  const seeded = computeMirrorDelta(null, {
    ...snapshot('/repo', 'clean', 100),
    branch: 'a1b2c3d',
    isDetached: true
  })
  assert.equal(seeded.isDetached, true)

  const unchanged = computeMirrorDelta(
    { ...snapshot('/repo', 'clean', 100), branch: 'a1b2c3d', isDetached: true },
    { ...snapshot('/repo', 'clean', 200), branch: 'a1b2c3d', isDetached: true }
  )
  assert.equal(unchanged.isDetached, undefined)

  const attached = computeMirrorDelta(
    { ...snapshot('/repo', 'clean', 100), branch: 'a1b2c3d', isDetached: true },
    { ...snapshot('/repo', 'clean', 200), branch: 'main', isDetached: false }
  )
  assert.equal(attached.isDetached, false)
  assert.equal(attached.branch, 'main')
})

test('SMB .git/HEAD split-brain quiet backoff exceeds 10s SMB2 cache TTL on remote drives and has zero effect on local drives', () => {
  assert.equal(SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS, 13_000)
  assert.ok(SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS >= 13_000)

  // Remote split-brain signal triggers on refs-read-error OR stat-gate headInvalid when a branch is known
  assert.equal(
    isRemoteHeadSplitBrainSignal({ isRemote: true, refsReadError: true, hasKnownBranch: true }),
    true
  )
  assert.equal(
    isRemoteHeadSplitBrainSignal({ isRemote: true, statGateHeadInvalid: true, hasKnownBranch: true }),
    true
  )
  // Without a known branch or without a HEAD error -> false
  assert.equal(
    isRemoteHeadSplitBrainSignal({ isRemote: true, refsReadError: true, hasKnownBranch: false }),
    false
  )
  assert.equal(
    isRemoteHeadSplitBrainSignal({ isRemote: true, refsReadError: false, statGateHeadInvalid: false, hasKnownBranch: true }),
    false
  )
  // Local drives MUST NEVER trigger split-brain quiet backoff
  assert.equal(
    isRemoteHeadSplitBrainSignal({ isRemote: false, refsReadError: true, statGateHeadInvalid: true, hasKnownBranch: true }),
    false
  )

  assert.equal(
    computeRemoteHeadSplitBrainBackoffMs({ isRemote: true, splitBrainDetected: true }),
    13_000
  )
  assert.equal(
    computeRemoteHeadSplitBrainBackoffMs({ isRemote: false, splitBrainDetected: true }),
    0
  )
  assert.equal(
    computeRemoteHeadSplitBrainBackoffMs({ isRemote: true, splitBrainDetected: false }),
    0
  )

  // Remaining quiet window bookkeeping
  assert.equal(getRemainingRemoteHeadQuietBackoffMs(113_000, 105_000, true), 8_000)
  assert.equal(getRemainingRemoteHeadQuietBackoffMs(113_000, 113_000, true), 0)
  assert.equal(getRemainingRemoteHeadQuietBackoffMs(113_000, 120_000, true), 0)
  assert.equal(getRemainingRemoteHeadQuietBackoffMs(113_000, 105_000, false), 0)
  assert.equal(getRemainingRemoteHeadQuietBackoffMs(null, 105_000, true), 0)
})

test('Gap 1: remote status timeout backoff escalates 60s -> 180s -> 300s cap on remote repos and is 0 on local repos', () => {
  assert.deepEqual([...MIRROR_REMOTE_STATUS_TIMEOUT_BACKOFF_MS], [60_000, 180_000, 300_000])
  assert.equal(MIRROR_REMOTE_STATUS_TIMEOUT_BACKOFF_CAP_MS, 300_000)

  // Mega-remote and large-remote progression
  assert.equal(computeRemoteStatusTimeoutBackoffMs(1, 'mega-remote'), 60_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(2, 'mega-remote'), 180_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(3, 'mega-remote'), 300_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(7, 'mega-remote'), 300_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(1, 'large-remote'), 60_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(2, 'large-remote'), 180_000)

  // Explicit isRemote=true works even for smaller remote repos (`tier: 'default'`)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(1, 'default', { isRemote: true }), 60_000)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(2, 'default', { isRemote: true }), 180_000)

  // Zero effect on local repos or non-positive timeout counts
  assert.equal(computeRemoteStatusTimeoutBackoffMs(1, 'default'), 0)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(2, 'mega-remote', { isRemote: false }), 0)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(0, 'mega-remote'), 0)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(-1, 'mega-remote'), 0)
  assert.equal(computeRemoteStatusTimeoutBackoffMs(Number.NaN, 'mega-remote'), 0)

  // Remaining backoff window bookkeeping
  assert.equal(getRemainingRemoteStatusTimeoutBackoffMs(260_000, 200_000, true), 60_000)
  assert.equal(getRemainingRemoteStatusTimeoutBackoffMs(260_000, 260_000, true), 0)
  assert.equal(getRemainingRemoteStatusTimeoutBackoffMs(260_000, 280_000, true), 0)
  assert.equal(getRemainingRemoteStatusTimeoutBackoffMs(260_000, 200_000, false), 0)
  assert.equal(getRemainingRemoteStatusTimeoutBackoffMs(null, 200_000, true), 0)
})
