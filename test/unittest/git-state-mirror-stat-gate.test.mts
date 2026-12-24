/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-stat-gate.test.mts
 *
 * Locks the Layer 3B zero-spawn `fs.stat()` fast-path (`stat-gate`) used by
 * GitStateMirror background `reconcile` ticks. Covers both the pure decision
 * table (every bypass condition, ceiling TTL, racy-git guard, ctime exclusion,
 * dirty-file cap, multi-entry mismatch, pre-I/O zero-syscall short-circuit)
 * and real temp-directory / real git-repo filesystem transitions.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  MirrorReconcileStatGate,
  STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS,
  STAT_GATE_DEFAULT_MAX_TRACKED_FILES,
  STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS,
  decideReconcileStatGate,
  extractTrackedDirtyPaths,
  formatStatGateEntryToken,
  hasConcurrentRepoMutation,
  isBackgroundHeartbeatReconcileReason,
  isParsedHeadInvalid,
  normalizeStatGateRepoKey,
  parseHeadRefTarget,
  probeRepoStatSnapshot,
  toStatGateTriggerFromReconcileReason,
  type ReconcileStatGateTrigger,
  type RepoStatBaseline,
  type RepoStatSnapshot,
  type StatGateStatSample
} from '../../electron/main/git-state-mirror-stat-gate.ts'
import type { MirrorState, MirrorWatcherHealth } from '../../electron/main/git-state-mirror-types.ts'
import type { GitFileStatus } from '../../electron/main/git-utils.ts'

const execFileAsync = promisify(execFile)

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeFileStatus(
  filename: string,
  overrides: Partial<GitFileStatus> = {}
): GitFileStatus {
  return {
    filename,
    status: 'M',
    additions: 0,
    deletions: 0,
    changeType: 'unstaged',
    resourceGroup: 'workingTree',
    originalRef: 'index',
    modifiedRef: 'workingTree',
    repoRoot: '/repo/a',
    ...overrides
  }
}

function makeMirrorState(overrides: Partial<MirrorState> = {}): MirrorState {
  return {
    cwd: '/repo/a',
    repoRoot: '/repo/a',
    repoName: 'a',
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    refsDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ahead: 0,
    behind: 0,
    status: 'clean',
    files: [],
    capturedAt: 10_000,
    changeFingerprint: 'fp-1',
    generation: 1,
    repoProbe: 'ok',
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<RepoStatSnapshot> = {}): RepoStatSnapshot {
  return {
    token: 'tok-base',
    gitDirKey: '/repo/a/.git',
    commonDirKey: '/repo/a/.git',
    indexMtimeMs: 5_000,
    hasSubmodulesOnDisk: false,
    reftableDetected: false,
    statCount: 16,
    components: {
      index: 'file:5000000000:256:33188',
      head: 'file:5000000000:23:33188|ref: refs/heads/main',
      activeRef: 'refs/heads/main|file:5000000000:41:33188|1111111111111111111111111111111111111111',
      packedRefs: 'missing',
      gitOps: 'missing|missing|missing|missing',
      refsDirs: 'dir:5000000000:96:16877|missing|dir:5000000000:64:16877',
      configAndIgnore: 'file:5000000000:120:33188|missing|missing',
      repoRootDir: 'dir:5000000000:128:16877',
      dirtyParentDirs: 'empty-dirs',
      dirtyFiles: 'empty-files'
    },
    ...overrides
  }
}

function makeBaseline(overrides: Partial<RepoStatBaseline> = {}): RepoStatBaseline {
  return {
    repoRoot: '/repo/a',
    repoRootKey: '/repo/a',
    gitDir: '/repo/a/.git',
    gitDirKey: '/repo/a/.git',
    lastFullStatusAt: 10_000,
    changeFingerprint: 'fp-1',
    branchOid: '1111111111111111111111111111111111111111',
    refsDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    trackedFiles: [],
    trackedParentDirs: [],
    snapshot: makeSnapshot(),
    ...overrides
  }
}

async function runGit(repo: string, args: string[]): Promise<string> {
  const { stdout } = (await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'buffer',
    maxBuffer: 4 * 1024 * 1024
  })) as { stdout: Buffer }
  return stdout.toString('utf8')
}

async function createRealGitRepo(prefix = 'onward-stat-gate-'): Promise<{
  root: string
  repoRoot: string
  gitDir: string
}> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const repoRoot = join(root, 'repo')
  await mkdir(repoRoot, { recursive: true })
  await runGit(repoRoot, ['init', '-q', '-b', 'main'])
  // Pin line-ending config for Windows cross-platform stability.
  await runGit(repoRoot, ['config', 'core.autocrlf', 'false'])
  await runGit(repoRoot, ['config', 'core.safecrlf', 'false'])
  await runGit(repoRoot, ['config', 'user.email', 'test@example.com'])
  await runGit(repoRoot, ['config', 'user.name', 'Test'])
  await runGit(repoRoot, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(repoRoot, 'README.md'), 'hello\n', 'utf8')
  await mkdir(join(repoRoot, 'src', 'nested'), { recursive: true })
  await writeFile(join(repoRoot, 'src', 'nested', 'app.ts'), 'export const v = 1\n', 'utf8')
  await runGit(repoRoot, ['add', 'README.md', 'src/nested/app.ts'])
  await runGit(repoRoot, ['commit', '-q', '-m', 'initial'])
  return { root, repoRoot, gitDir: join(repoRoot, '.git') }
}

// ---------------------------------------------------------------------------
// Pure helper & decision-table tests
// ---------------------------------------------------------------------------

test('SG-U01: formatStatGateEntryToken excludes ctime/atime and reacts to mtime/size/mode/kind/missing', () => {
  assert.equal(formatStatGateEntryToken(null), 'missing')

  const base: StatGateStatSample = { mtimeNs: 1000n, size: 42n, mode: 33188n, kind: 'file' }
  const ctimeAndAtimeChanged = {
    ...base,
    ctimeNs: 999_999n,
    ctimeMs: 999,
    atimeNs: 888_888n
  } as unknown as StatGateStatSample

  assert.equal(
    formatStatGateEntryToken(base),
    formatStatGateEntryToken(ctimeAndAtimeChanged),
    'NTFS ctime/atime metadata-only touch must NOT alter stat token'
  )
  assert.notEqual(formatStatGateEntryToken(base), formatStatGateEntryToken({ ...base, mtimeNs: 1001n }))
  assert.notEqual(formatStatGateEntryToken(base), formatStatGateEntryToken({ ...base, size: 43n }))
  assert.notEqual(formatStatGateEntryToken(base), formatStatGateEntryToken({ ...base, mode: 33261n }))
  assert.notEqual(formatStatGateEntryToken(base), formatStatGateEntryToken({ ...base, kind: 'dir' }))
})

test('SG-U02: normalizeStatGateRepoKey, parseHeadRefTarget, extractTrackedDirtyPaths, and scheduler mapping', () => {
  assert.equal(normalizeStatGateRepoKey('C:\\Work\\Repo\\', 'win32'), 'c:/work/repo')
  assert.equal(normalizeStatGateRepoKey('C:\\', 'win32'), 'c:/')
  assert.equal(normalizeStatGateRepoKey('/Work/Repo///', 'darwin'), '/Work/Repo')
  assert.equal(normalizeStatGateRepoKey('///', 'linux'), '/')

  assert.deepEqual(parseHeadRefTarget('ref: refs/heads/feature/stat-gate\n'), {
    normalizedHead: 'ref: refs/heads/feature/stat-gate',
    refTarget: 'refs/heads/feature/stat-gate',
    reftableDetected: false
  })
  assert.deepEqual(parseHeadRefTarget('1111111111111111111111111111111111111111\n'), {
    normalizedHead: '1111111111111111111111111111111111111111',
    refTarget: null,
    reftableDetected: false
  })
  assert.deepEqual(parseHeadRefTarget('ref: refs/heads/.invalid\n'), {
    normalizedHead: 'ref: refs/heads/.invalid',
    refTarget: null,
    reftableDetected: true
  })
  // Reject path traversal inside HEAD symref target.
  assert.equal(parseHeadRefTarget('ref: refs/heads/../../etc/passwd\n').refTarget, null)
  assert.equal(parseHeadRefTarget(null).normalizedHead, 'missing')

  const extracted = extractTrackedDirtyPaths([
    { filename: 'README.md' },
    { filename: 'src\\app\\b.ts' },
    { filename: 'src/app/a.ts', originalFilename: 'legacy/old.ts' },
    { filename: 'src/app/a.ts' }, // duplicate across staged+unstaged
    { filename: '../escape.txt' } // rejected
  ])
  assert.deepEqual(extracted.files, ['README.md', 'legacy/old.ts', 'src/app/a.ts', 'src/app/b.ts'])
  assert.deepEqual(extracted.parentDirs, ['legacy', 'src/app'])

  assert.equal(isBackgroundHeartbeatReconcileReason('heartbeat-focused'), true)
  assert.equal(isBackgroundHeartbeatReconcileReason('heartbeat-visible'), true)
  assert.equal(isBackgroundHeartbeatReconcileReason('activate'), false)
  assert.equal(isBackgroundHeartbeatReconcileReason('tab-visible'), false)
  assert.equal(isBackgroundHeartbeatReconcileReason('watcher'), false)
  assert.equal(isBackgroundHeartbeatReconcileReason('manual'), false)

  assert.equal(toStatGateTriggerFromReconcileReason('heartbeat-focused'), 'reconcile')
  assert.equal(toStatGateTriggerFromReconcileReason('heartbeat-visible'), 'reconcile')
  assert.equal(toStatGateTriggerFromReconcileReason('activate'), 'window-restore')
  assert.equal(toStatGateTriggerFromReconcileReason('tab-visible'), 'tab-visible')
  assert.equal(toStatGateTriggerFromReconcileReason('watcher'), 'watcher-fire')
  assert.equal(toStatGateTriggerFromReconcileReason('manual'), 'manual')
})

test('SG-U03: decideReconcileStatGate skips ONLY on reconcile + healthy watcher + valid state + matching token + safe ceiling + non-racy index', () => {
  const baseline = makeBaseline({ lastFullStatusAt: 10_000 })
  const current = makeSnapshot({ indexMtimeMs: 5_000 })
  const priorState = makeMirrorState()

  const hit = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'darwin'
  })
  assert.equal(hit.skip, true)
  assert.equal(hit.action, 'hit-skip')
  assert.equal(hit.bypassReason, null)
  assert.equal(hit.changedComponent, null)
  assert.equal(hit.ageSinceFullStatusMs, 10_000)
})

test('SG-U04: decideReconcileStatGate never skips non-reconcile triggers, forced recomputes, or unhealthy watchers', () => {
  const baseline = makeBaseline({ lastFullStatusAt: 10_000 })
  const current = makeSnapshot({ indexMtimeMs: 5_000 })
  const priorState = makeMirrorState()

  const forced = decideReconcileStatGate({
    trigger: 'reconcile',
    force: true,
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 15_000,
    platform: 'darwin'
  })
  assert.equal(forced.skip, false)
  assert.equal(forced.action, 'bypass-forced')
  assert.equal(forced.bypassReason, 'forced')

  const nonReconcileTriggers: ReconcileStatGateTrigger[] = [
    'attach',
    'watcher',
    'watcher-fire',
    'polling',
    'revalidate',
    'focus-resync',
    'osc-switch',
    'window-restore',
    'activate',
    'tab-visible',
    'manual'
  ]
  for (const trigger of nonReconcileTriggers) {
    const res = decideReconcileStatGate({
      trigger,
      watcherHealth: 'healthy',
      priorState,
      repoRoot: '/repo/a',
      baseline,
      currentSnapshot: current,
      now: 15_000,
      platform: 'darwin'
    })
    assert.equal(res.skip, false, `trigger ${trigger} must never skip`)
    assert.equal(res.action, 'bypass-trigger-not-reconcile')
    assert.equal(res.bypassReason, 'trigger-not-reconcile')
  }

  const unhealthyStates: MirrorWatcherHealth[] = [
    'idle',
    'attaching',
    'recovering',
    'degraded-polling',
    'suspended',
    'failed',
    'detached'
  ]
  for (const watcherHealth of unhealthyStates) {
    const res = decideReconcileStatGate({
      trigger: 'reconcile',
      watcherHealth,
      priorState,
      repoRoot: '/repo/a',
      baseline,
      currentSnapshot: current,
      now: 15_000,
      platform: 'darwin'
    })
    assert.equal(res.skip, false, `watcherHealth ${watcherHealth} must never skip`)
    assert.equal(res.action, 'bypass-watcher-not-healthy')
    assert.equal(res.bypassReason, 'watcher-not-healthy')
  }
})

test('SG-U05: decideReconcileStatGate enforces prior-state validity, baseline match, submodules, reftable, and dirty-file cap', () => {
  const baseline = makeBaseline({ lastFullStatusAt: 10_000 })
  const current = makeSnapshot({ indexMtimeMs: 5_000 })
  const baseArgs = {
    trigger: 'reconcile' as const,
    watcherHealth: 'healthy' as const,
    priorState: makeMirrorState(),
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 15_000,
    platform: 'darwin'
  }

  // Missing / invalid prior state
  assert.equal(decideReconcileStatGate({ ...baseArgs, priorState: null }).bypassReason, 'no-prior-state')
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, priorState: makeMirrorState({ repoRoot: null }) }).bypassReason,
    'invalid-prior-state'
  )
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, priorState: makeMirrorState({ status: 'unknown' }) }).bypassReason,
    'invalid-prior-state'
  )
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, priorState: makeMirrorState({ repoProbe: 'timeout' }) }).bypassReason,
    'invalid-prior-state'
  )
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, priorState: makeMirrorState({ changeFingerprint: '' }) }).bypassReason,
    'invalid-prior-state'
  )

  // Missing baseline / mismatched repo or sibling state
  assert.equal(decideReconcileStatGate({ ...baseArgs, baseline: null }).bypassReason, 'no-baseline')
  assert.equal(
    decideReconcileStatGate({
      ...baseArgs,
      priorState: makeMirrorState({ changeFingerprint: 'fp-stale-sibling' })
    }).bypassReason,
    'state-baseline-mismatch'
  )

  // Submodule conservative bypasses (all 5 signals)
  assert.equal(decideReconcileStatGate({ ...baseArgs, submoduleCount: 1 }).bypassReason, 'submodules-present')
  assert.equal(decideReconcileStatGate({ ...baseArgs, hasSubmodulesOnDisk: true }).bypassReason, 'submodules-present')
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, currentSnapshot: makeSnapshot({ hasSubmodulesOnDisk: true }) }).bypassReason,
    'submodules-present'
  )
  assert.equal(
    decideReconcileStatGate({
      ...baseArgs,
      priorState: makeMirrorState({ submodulesLoading: true })
    }).bypassReason,
    'submodules-present'
  )
  assert.equal(
    decideReconcileStatGate({
      ...baseArgs,
      priorState: makeMirrorState({
        repos: [
          { root: '/repo/a', label: 'a', isSubmodule: false, changeCount: 0 },
          { root: '/repo/a/sub', label: 'sub', isSubmodule: true, changeCount: 0 }
        ]
      })
    }).bypassReason,
    'submodules-present'
  )
  assert.equal(
    decideReconcileStatGate({
      ...baseArgs,
      priorState: makeMirrorState({ files: [makeFileStatus('sub', { isSubmoduleEntry: true })] })
    }).bypassReason,
    'submodules-present'
  )

  // Reftable unsupported & probe error
  assert.equal(
    decideReconcileStatGate({ ...baseArgs, currentSnapshot: makeSnapshot({ reftableDetected: true }) }).bypassReason,
    'reftable-unsupported'
  )
  assert.equal(decideReconcileStatGate({ ...baseArgs, currentSnapshot: null }).bypassReason, 'stat-probe-error')

  // Dirty-file cap: exact cap (128) is allowed; cap + 1 (129) bypasses.
  const filesAtCap = Array.from({ length: STAT_GATE_DEFAULT_MAX_TRACKED_FILES }, (_, i) => `f-${i}.txt`)
  const atCap = decideReconcileStatGate({
    ...baseArgs,
    priorState: makeMirrorState({ files: filesAtCap.map((f) => makeFileStatus(f)) }),
    baseline: makeBaseline({ trackedFiles: filesAtCap })
  })
  assert.equal(atCap.skip, true)

  const filesOverCap = [...filesAtCap, 'f-overflow.txt']
  const overCap = decideReconcileStatGate({
    ...baseArgs,
    priorState: makeMirrorState({ files: filesOverCap.map((f) => makeFileStatus(f)) }),
    baseline: makeBaseline({ trackedFiles: filesOverCap })
  })
  assert.equal(overCap.skip, false)
  assert.equal(overCap.bypassReason, 'dirty-file-cap-exceeded')
})

test('SG-U06: decideReconcileStatGate enforces fullReconcileCeilingMs (GSM-19 safety) and racy-git 2s index guard', () => {
  // Default ceiling must stay well below GSM-19's 40 000 ms silent-watcher budget.
  assert.equal(STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS, 25_000)
  assert.ok(STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS < 40_000)
  assert.equal(STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS, 2_000)

  const baseline = makeBaseline({ lastFullStatusAt: 10_000 })
  const priorState = makeMirrorState()

  // Ceiling boundary: ceiling - 1 skips; exact ceiling bypasses; negative clock skew bypasses.
  const beforeCeiling = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: makeSnapshot({ indexMtimeMs: 5_000 }),
    now: 10_000 + STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS - 1,
    platform: 'darwin'
  })
  assert.equal(beforeCeiling.skip, true)

  const atCeiling = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: makeSnapshot({ indexMtimeMs: 5_000 }),
    now: 10_000 + STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS,
    platform: 'darwin'
  })
  assert.equal(atCeiling.skip, false)
  assert.equal(atCeiling.action, 'bypass-ceiling-expired')
  assert.equal(atCeiling.bypassReason, 'ceiling-expired')

  const clockBackward = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: makeSnapshot({ indexMtimeMs: 5_000 }),
    now: 9_999,
    platform: 'darwin'
  })
  assert.equal(clockBackward.skip, false)
  assert.equal(clockBackward.bypassReason, 'ceiling-expired')

  // Missing index bypasses.
  const missingIndex = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: makeSnapshot({ indexMtimeMs: null }),
    now: 15_000,
    platform: 'darwin'
  })
  assert.equal(missingIndex.skip, false)
  assert.equal(missingIndex.bypassReason, 'index-missing')

  // Racy-git guard: 1999 ms bypasses, 2000 ms skips, future index mtime bypasses.
  const racy1999 = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline: makeBaseline({ lastFullStatusAt: 10_000, snapshot: makeSnapshot({ indexMtimeMs: 13_001 }) }),
    currentSnapshot: makeSnapshot({ indexMtimeMs: 13_001 }),
    now: 15_000,
    platform: 'darwin'
  })
  assert.equal(racy1999.skip, false)
  assert.equal(racy1999.action, 'bypass-racy-git-index')
  assert.equal(racy1999.bypassReason, 'racy-git-index')

  const racy2000 = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline: makeBaseline({ lastFullStatusAt: 10_000, snapshot: makeSnapshot({ indexMtimeMs: 13_000 }) }),
    currentSnapshot: makeSnapshot({ indexMtimeMs: 13_000 }),
    now: 15_000,
    platform: 'darwin'
  })
  assert.equal(racy2000.skip, true)
  assert.equal(racy2000.action, 'hit-skip')

  const futureIndexMtime = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline: makeBaseline({ lastFullStatusAt: 10_000, snapshot: makeSnapshot({ indexMtimeMs: 16_000 }) }),
    currentSnapshot: makeSnapshot({ indexMtimeMs: 16_000 }),
    now: 15_000,
    platform: 'darwin'
  })
  assert.equal(futureIndexMtime.skip, false)
  assert.equal(futureIndexMtime.bypassReason, 'racy-git-index')

  // Sustained SMB server clock skew (+10 s ahead of local clock):
  // - Immediately after baseline (< 2 s local elapsed) -> still bypasses as racy-git-index.
  // - Once >= 2 s local wall time has passed with the same unchanged index token -> skips cleanly!
  const smbSkewImmediate = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline: makeBaseline({ lastFullStatusAt: 10_000, snapshot: makeSnapshot({ indexMtimeMs: 25_000 }) }),
    currentSnapshot: makeSnapshot({ indexMtimeMs: 25_000 }),
    now: 11_500,
    platform: 'win32'
  })
  assert.equal(smbSkewImmediate.skip, false)
  assert.equal(smbSkewImmediate.bypassReason, 'racy-git-index')

  const smbSkewSettled = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState,
    repoRoot: '/repo/a',
    baseline: makeBaseline({ lastFullStatusAt: 10_000, snapshot: makeSnapshot({ indexMtimeMs: 25_000 }) }),
    currentSnapshot: makeSnapshot({ indexMtimeMs: 25_000 }),
    now: 12_500,
    platform: 'win32'
  })
  assert.equal(smbSkewSettled.skip, true)
  assert.equal(smbSkewSettled.action, 'hit-skip')
})

test('SG-U07: pre-I/O bypasses perform zero fs.stat() calls', async () => {
  let fsCalls = 0
  let clock = 10_000
  const state = makeMirrorState()
  const cleanGate = new MirrorReconcileStatGate({
    now: () => clock,
    fsDeps: {
      statPath: async (p) => {
        fsCalls += 1
        if (p.endsWith('.gitmodules')) return null
        return { mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }
      },
      lstatPath: async () => {
        fsCalls += 1
        return { mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }
      },
      readTextFile: async (p) => {
        fsCalls += 1
        if (p.endsWith('HEAD')) return 'ref: refs/heads/main\n'
        return null
      }
    }
  })

  const rec = await cleanGate.recordBaseline({ repoRoot: '/repo/a', gitDir: '/repo/a/.git', state })
  assert.equal(rec.recorded, true)

  fsCalls = 0
  const bypassAttach = await cleanGate.evaluate({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    trigger: 'attach',
    watcherHealth: 'healthy',
    priorState: state
  })
  assert.equal(bypassAttach.skip, false)
  assert.equal(bypassAttach.bypassReason, 'trigger-not-reconcile')
  assert.equal(fsCalls, 0, 'trigger bypass must not issue any filesystem calls')

  const bypassDegraded = await cleanGate.evaluate({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    trigger: 'reconcile',
    watcherHealth: 'degraded-polling',
    priorState: state
  })
  assert.equal(bypassDegraded.bypassReason, 'watcher-not-healthy')
  assert.equal(fsCalls, 0, 'watcher-health bypass must not issue any filesystem calls')

  clock = 10_000 + STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS
  const bypassCeiling = await cleanGate.evaluate({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState: state
  })
  assert.equal(bypassCeiling.bypassReason, 'ceiling-expired')
  assert.equal(fsCalls, 0, 'ceiling-expired bypass must not issue any filesystem calls')
})

// ---------------------------------------------------------------------------
// Real filesystem + real git repository integration tests
// ---------------------------------------------------------------------------

test('SG-U08: real git repo — idle skips, editing dirty file & creating root/subdir files invalidate, clear/clearAll reset', async () => {
  const { root, repoRoot, gitDir } = await createRealGitRepo('onward-sg-dirty-')
  try {
    // Advance virtual clock 5 s ahead of disk writes so racy-git guard is satisfied on steady state.
    let clock = Date.now() + 5_000
    const gate = new MirrorReconcileStatGate({ now: () => clock })

    // Create a known dirty file inside `src/nested/dirty.ts`.
    const dirtyFileAbs = join(repoRoot, 'src', 'nested', 'dirty.ts')
    await writeFile(dirtyFileAbs, 'export const a = 1\n', 'utf8')

    const dirtyState = makeMirrorState({
      cwd: repoRoot,
      repoRoot,
      status: 'added',
      files: [makeFileStatus('src/nested/dirty.ts', { repoRoot, status: '?', changeType: 'untracked' })]
    })

    const recorded = await gate.recordBaseline({ repoRoot, gitDir, state: dirtyState, startedAt: clock })
    assert.equal(recorded.recorded, true)
    assert.equal(gate.size(), 1)

    // 1. Unchanged idle repo skips.
    clock += 1_000
    const hit = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(hit.skip, true)
    assert.equal(hit.action, 'hit-skip')
    assert.ok(hit.statCount > 0)
    assert.ok(hit.elapsedMs >= 0)

    // 2. Editing a known dirty file invalidates immediately.
    await writeFile(dirtyFileAbs, 'export const a = 200000\n', 'utf8')
    const afterDirtyEdit = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(afterDirtyEdit.skip, false)
    assert.equal(afterDirtyEdit.action, 'miss-stat-changed')
    assert.equal(afterDirtyEdit.changedComponent, 'dirty-files')

    // Re-baseline after the edit.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: dirtyState, startedAt: clock })

    // 3. Creating a new untracked file in a tracked dirty parent subdir invalidates.
    await sleep(25)
    const siblingUntracked = join(repoRoot, 'src', 'nested', 'sibling-new.ts')
    await writeFile(siblingUntracked, 'export const b = 2\n', 'utf8')
    clock += 1_000
    const afterSubdirCreate = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(afterSubdirCreate.skip, false)
    assert.equal(afterSubdirCreate.action, 'miss-stat-changed')
    assert.equal(afterSubdirCreate.changedComponent, 'dirty-parent-dirs')

    // Re-baseline, then test root untracked creation (GSM-19 mutation class!).
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: dirtyState, startedAt: clock })
    await sleep(25)
    const rootUntracked = join(repoRoot, 'gsm-19-silent-1.txt')
    await writeFile(rootUntracked, 'created while watcher silent\n', 'utf8')
    clock += 1_000
    const afterRootCreate = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(afterRootCreate.skip, false)
    assert.equal(afterRootCreate.action, 'miss-stat-changed')
    assert.equal(afterRootCreate.changedComponent, 'repo-root-dir')

    // Deleting a tracked dirty file also invalidates.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: dirtyState, startedAt: clock })
    await sleep(25)
    await unlink(dirtyFileAbs)
    clock += 1_000
    const afterDirtyDelete = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(afterDirtyDelete.skip, false)
    assert.equal(afterDirtyDelete.action, 'miss-stat-changed')

    // clear(repoRoot) and clearAll()
    assert.equal(gate.clear(repoRoot), true)
    assert.equal(gate.size(), 0)
    const afterClear = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: dirtyState
    })
    assert.equal(afterClear.skip, false)
    assert.equal(afterClear.bypassReason, 'no-baseline')

    await gate.recordBaseline({ repoRoot, gitDir, state: dirtyState, startedAt: clock })
    assert.equal(gate.size(), 1)
    gate.clearAll()
    assert.equal(gate.size(), 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SG-U09: real git repo — staging (.git/index), HEAD/branch switch, soft reset (active ref), packed-refs, and .gitignore invalidate', async () => {
  const { root, repoRoot, gitDir } = await createRealGitRepo('onward-sg-gitops-')
  try {
    let clock = Date.now() + 5_000
    const gate = new MirrorReconcileStatGate({ now: () => clock })
    const cleanState = makeMirrorState({ cwd: repoRoot, repoRoot, status: 'clean', files: [] })

    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })

    // 1. Staging a file mutates `.git/index` -> invalidates with component 'index'.
    // Sleep past coarse FS timer resolution (Linux 4ms jiffies / NTFS 15.6ms)
    // because staging an already-tracked file keeps `.git/index` byte size identical.
    await sleep(25)
    await writeFile(join(repoRoot, 'README.md'), 'updated content for staging\n', 'utf8')
    await runGit(repoRoot, ['add', 'README.md'])
    clock = Date.now() + 5_000
    const afterStage = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterStage.skip, false)
    assert.equal(afterStage.action, 'miss-stat-changed')
    assert.equal(afterStage.changedComponent, 'index')

    // Commit so we have two commits for soft reset and branch switch.
    await runGit(repoRoot, ['commit', '-q', '-m', 'second'])
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })

    // 2a. Branch switch (`git checkout -q -b feature`) invalidates immediately.
    await runGit(repoRoot, ['checkout', '-q', '-b', 'feature'])
    clock = Date.now() + 5_000
    const afterBranchSwitch = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterBranchSwitch.skip, false)
    assert.equal(afterBranchSwitch.action, 'miss-stat-changed')

    // 2b. Pure HEAD-only switch (`git symbolic-ref HEAD refs/heads/main`) leaves
    // `.git/index` untouched and MUST invalidate specifically via `head`.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })
    await runGit(repoRoot, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    clock = Date.now() + 5_000
    const afterHeadOnlySwitch = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterHeadOnlySwitch.skip, false)
    assert.equal(afterHeadOnlySwitch.action, 'miss-stat-changed')
    assert.equal(afterHeadOnlySwitch.changedComponent, 'head')
    // Switch back to `feature` for the soft-reset check below.
    await runGit(repoRoot, ['symbolic-ref', 'HEAD', 'refs/heads/feature'])

    // 3. `git reset --soft HEAD~1` moves ONLY the active branch ref file (`refs/heads/feature`),
    // leaving `.git/index` and `.git/HEAD` untouched.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })
    await runGit(repoRoot, ['reset', '--soft', 'HEAD~1'])
    clock = Date.now() + 5_000
    const afterSoftReset = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterSoftReset.skip, false)
    assert.equal(afterSoftReset.action, 'miss-stat-changed')
    assert.equal(afterSoftReset.changedComponent, 'active-ref')

    // 4. `git pack-refs --all` writes/updates `packed-refs`.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })
    await runGit(repoRoot, ['pack-refs', '--all'])
    clock = Date.now() + 5_000
    const afterPackRefs = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterPackRefs.skip, false)
    assert.equal(afterPackRefs.action, 'miss-stat-changed')

    // 5. Editing `.gitignore` invalidates even when no directory mtime changes.
    await writeFile(join(repoRoot, '.gitignore'), '*.log\n', 'utf8')
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })
    await writeFile(join(repoRoot, '.gitignore'), '*.log\nbuild/\n', 'utf8')
    clock += 1_000
    const afterGitignoreEdit = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterGitignoreEdit.skip, false)
    assert.equal(afterGitignoreEdit.action, 'miss-stat-changed')
    assert.equal(afterGitignoreEdit.changedComponent, 'config-and-ignore')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SG-U10: real git repo — ceiling expiry catches silent deep-subdir mutations and racy-git guard protects recent index writes', async () => {
  const { root, repoRoot, gitDir } = await createRealGitRepo('onward-sg-ceiling-')
  try {
    // Start with real current time so `.git/index` mtime is right around `clock` (inside 2s racy window).
    let clock = Date.now()
    const gate = new MirrorReconcileStatGate({ now: () => clock })
    const cleanState = makeMirrorState({ cwd: repoRoot, repoRoot, status: 'clean', files: [] })

    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: clock })

    // Right after repo creation, `now - indexMtimeMs < 2000` -> racy-git bypasses.
    const racyResult = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(racyResult.skip, false)
    assert.equal(racyResult.action, 'bypass-racy-git-index')

    // Once >= 2000 ms passes after `.git/index` mtime, steady state skips.
    clock += STAT_GATE_DEFAULT_RACY_GIT_GUARD_MS + 500
    const steadyHit = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(steadyHit.skip, true)
    assert.equal(steadyHit.action, 'hit-skip')

    // Simulate a silent watcher missing a mutation inside an unvisited deep subdir (`src/nested/deep.txt`).
    // Because `src/nested` had no prior dirty files, stat token is unchanged before ceiling...
    await writeFile(join(repoRoot, 'src', 'nested', 'deep.txt'), 'deep unseen change\n', 'utf8')
    const beforeCeiling = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(beforeCeiling.skip, true)

    // ...and once `fullReconcileCeilingMs` (25 s < GSM-19's 40 s budget) elapses,
    // the gate MUST bypass and force a real `git status`.
    clock = gate.getBaseline(repoRoot)!.lastFullStatusAt + STAT_GATE_DEFAULT_FULL_RECONCILE_CEILING_MS
    const afterCeiling = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(afterCeiling.skip, false)
    assert.equal(afterCeiling.action, 'bypass-ceiling-expired')
    assert.equal(afterCeiling.bypassReason, 'ceiling-expired')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SG-U11: linked-worktree commondir resolves gitDir/index + shared commonDir active ref, and .gitmodules triggers conservative bypass', async () => {
  const { root, repoRoot, gitDir } = await createRealGitRepo('onward-sg-worktree-')
  try {
    // Materialize a linked-worktree layout pointing via relative `commondir` (`../..`)
    // to the shared `.git` directory, matching Git's exact `.git/worktrees/<name>` structure.
    const wtRoot = join(root, 'wt-branch')
    const wtGitDir = join(gitDir, 'worktrees', 'wt-topic')
    await mkdir(wtRoot, { recursive: true })
    await mkdir(wtGitDir, { recursive: true })
    await writeFile(join(wtRoot, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')
    await writeFile(join(wtGitDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(join(wtGitDir, 'HEAD'), 'ref: refs/heads/wt-topic\n', 'utf8')
    await writeFile(join(wtGitDir, 'index'), 'index-v1', 'utf8')
    const sharedBranchRef = join(gitDir, 'refs', 'heads', 'wt-topic')
    await writeFile(sharedBranchRef, '1111111111111111111111111111111111111111\n', 'utf8')

    let clock = Date.now() + 5_000
    const gate = new MirrorReconcileStatGate({ now: () => clock })
    const wtState = makeMirrorState({ cwd: wtRoot, repoRoot: wtRoot, branch: 'wt-topic', status: 'clean', files: [] })

    const rec = await gate.recordBaseline({ repoRoot: wtRoot, gitDir: wtGitDir, state: wtState, startedAt: clock })
    assert.equal(rec.recorded, true)

    // Idle linked worktree skips.
    clock += 1_000
    const wtHit = await gate.evaluate({
      repoRoot: wtRoot,
      gitDir: wtGitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: wtState
    })
    assert.equal(wtHit.skip, true)

    // Updating the worktree-specific `gitDir/index` invalidates with component 'index'.
    await writeFile(join(wtGitDir, 'index'), 'index-v2-longer', 'utf8')
    clock = Date.now() + 5_000
    const wtAfterIndexChange = await gate.evaluate({
      repoRoot: wtRoot,
      gitDir: wtGitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: wtState
    })
    assert.equal(wtAfterIndexChange.skip, false)
    assert.equal(wtAfterIndexChange.action, 'miss-stat-changed')
    assert.equal(wtAfterIndexChange.changedComponent, 'index')

    // Re-baseline, then advance the shared branch ref inside `commonDir/refs/heads/wt-topic`
    // without touching worktree `index` or `HEAD` -> invalidates with component 'active-ref'.
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot: wtRoot, gitDir: wtGitDir, state: wtState, startedAt: clock })
    await writeFile(sharedBranchRef, '2222222222222222222222222222222222222222\n', 'utf8')
    clock = Date.now() + 5_000
    const wtAfterRefMove = await gate.evaluate({
      repoRoot: wtRoot,
      gitDir: wtGitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: wtState
    })
    assert.equal(wtAfterRefMove.skip, false)
    assert.equal(wtAfterRefMove.action, 'miss-stat-changed')
    assert.equal(wtAfterRefMove.changedComponent, 'active-ref')

    // Adding `.gitmodules` on disk forces conservative bypass in both evaluate() and recordBaseline().
    clock = Date.now() + 5_000
    await gate.recordBaseline({ repoRoot: wtRoot, gitDir: wtGitDir, state: wtState, startedAt: clock })
    await writeFile(join(wtRoot, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.com/sub.git\n', 'utf8')
    clock += 1_000
    const afterSubmoduleFile = await gate.evaluate({
      repoRoot: wtRoot,
      gitDir: wtGitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: wtState
    })
    assert.equal(afterSubmoduleFile.skip, false)
    assert.equal(afterSubmoduleFile.action, 'bypass-submodules-present')

    const recWithSubmodule = await gate.recordBaseline({ repoRoot: wtRoot, gitDir: wtGitDir, state: wtState, startedAt: clock })
    assert.equal(recWithSubmodule.recorded, false)
    assert.equal(recWithSubmodule.reason, 'submodules-present')
    assert.equal(gate.getBaseline(wtRoot), undefined, 'stale baseline must be evicted when submodules appear')
    void repoRoot
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SG-U12: worker-thread safety — module has zero electron or runtime ./git-utils imports', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const modulePath = resolve(here, '..', '..', 'electron', 'main', 'git-state-mirror-stat-gate.ts')
  const source = await readFile(modulePath, 'utf8')

  // Reject any import/require of `electron` or runtime `./git-utils`.
  assert.equal(/['"]electron['"]/.test(source), false, 'must not reference electron')
  assert.equal(/\brequire\s*\(/.test(source), false, 'must not use dynamic require()')

  // Inspect every static import statement: non-type runtime imports may ONLY
  // target pure Node built-in modules (`crypto`, `fs`, `path`).
  const importLines = source.match(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"]/gm) ?? []
  assert.ok(importLines.length >= 3, 'expected Node built-in imports to be inspected')
  const allowedRuntimeBuiltins = new Set(['crypto', 'fs', 'path', 'node:crypto', 'node:fs', 'node:path'])
  for (const line of importLines) {
    const isTypeOnly = /^\s*import\s+type\b/.test(line)
    const specMatch = line.match(/from\s+['"]([^'"]+)['"]/)
    assert.ok(specMatch, `could not parse import specifier in: ${line}`)
    const spec = specMatch[1]
    assert.notEqual(spec, 'electron')
    if (!isTypeOnly) {
      assert.equal(
        allowedRuntimeBuiltins.has(spec),
        true,
        `unexpected runtime import in worker-thread module: ${spec}`
      )
    }
  }
})

test('SG-U13: concurrency & TOCTOU guards — invalidation epoch prevents stale resurrection and preSnapshot catches mutations during in-flight git status', async () => {
  // Part A: epoch guard against `clear(repoRoot)` / `clearAll()` before and mid-probe.
  let probeCalls = 0
  let midProbeAction: (() => void) | null = null
  const clock = 20_000
  const mockGate = new MirrorReconcileStatGate({
    now: () => clock,
    fsDeps: {
      statPath: async (p) => {
        probeCalls += 1
        if (midProbeAction) {
          const fn = midProbeAction
          midProbeAction = null
          fn()
        }
        if (p.endsWith('.gitmodules')) return null
        return { mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }
      },
      lstatPath: async () => ({ mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }),
      readTextFile: async (p) => (p.endsWith('HEAD') ? 'ref: refs/heads/main\n' : null)
    }
  })

  const mockState = makeMirrorState({ cwd: '/repo/a', repoRoot: '/repo/a' })
  // 1. Capture epoch before slow git status, then watcher/detach calls clear(repoRoot).
  const epochBefore = mockGate.captureEpoch('/repo/a')
  mockGate.clear('/repo/a')
  probeCalls = 0
  const rejectedPreProbe = await mockGate.recordBaseline({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    state: mockState,
    expectedEpoch: epochBefore
  })
  assert.equal(rejectedPreProbe.recorded, false)
  assert.equal(rejectedPreProbe.reason, 'invalidated-in-flight')
  assert.equal(probeCalls, 0, 'stale expectedEpoch must short-circuit before probing disk')
  assert.equal(mockGate.getBaseline('/repo/a'), undefined)

  // 2. Repeated clear(repoRoot) followed by clearAll() must never collide on epoch.
  const ep1 = mockGate.captureEpoch('/repo/a')
  mockGate.clear('/repo/a')
  const ep2 = mockGate.captureEpoch('/repo/a')
  mockGate.clear('/repo/a')
  const ep3 = mockGate.captureEpoch('/repo/a')
  mockGate.clearAll()
  const ep4 = mockGate.captureEpoch('/repo/a')
  assert.ok(ep1 < ep2 && ep2 < ep3 && ep3 < ep4, 'epochs must be strictly monotonic across clear() and clearAll()')

  // 3. `clear(repoRoot)` firing MID-probe inside `recordBaseline` (even without expectedEpoch) refuses storage.
  midProbeAction = () => {
    mockGate.clear('/repo/a')
  }
  const rejectedMidProbe = await mockGate.recordBaseline({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    state: mockState
  })
  assert.equal(rejectedMidProbe.recorded, false)
  assert.equal(rejectedMidProbe.reason, 'invalidated-in-flight')
  assert.equal(mockGate.getBaseline('/repo/a'), undefined)

  // 4. `clearAll()` firing MID-probe inside `evaluate()` must never return `hit-skip`.
  const freshRec = await mockGate.recordBaseline({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    state: mockState,
    startedAt: 15_000
  })
  assert.equal(freshRec.recorded, true)
  midProbeAction = () => {
    mockGate.clearAll()
  }
  const evalRaced = await mockGate.evaluate({
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    trigger: 'reconcile',
    watcherHealth: 'healthy',
    priorState: mockState
  })
  assert.equal(evalRaced.skip, false)
  assert.equal(evalRaced.bypassReason, 'no-baseline')

  // Part B: TOCTOU concurrent-mutation guard on a real temp git repo.
  const { root, repoRoot, gitDir } = await createRealGitRepo('onward-sg-toctou-')
  try {
    let realClock = Date.now() + 5_000
    const gate = new MirrorReconcileStatGate({ now: () => realClock })
    const cleanState = makeMirrorState({ cwd: repoRoot, repoRoot, status: 'clean', files: [] })

    await gate.recordBaseline({ repoRoot, gitDir, state: cleanState, startedAt: realClock })

    // Trigger a miss so `evaluate()` hands back `decision.snapshot` with zero extra syscalls.
    await sleep(25)
    await writeFile(join(repoRoot, 'first-untracked.txt'), 'first\n', 'utf8')
    realClock = Date.now() + 5_000
    const missDecision = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: cleanState
    })
    assert.equal(missDecision.skip, false)
    assert.equal(missDecision.action, 'miss-stat-changed')
    assert.ok(missDecision.snapshot !== null, 'evaluate() must expose probed snapshot for TOCTOU guard')

    // Simulate a second root file arriving WHILE `git status` is in flight (GSM-19 race).
    await sleep(25)
    await writeFile(join(repoRoot, 'gsm-19-concurrent-race.txt'), 'landed mid-status\n', 'utf8')
    const afterFirstState = makeMirrorState({
      cwd: repoRoot,
      repoRoot,
      status: 'added',
      changeFingerprint: 'fp-first',
      files: [makeFileStatus('first-untracked.txt', { repoRoot, status: '?', changeType: 'untracked' })]
    })
    const racedRecord = await gate.recordBaseline({
      repoRoot,
      gitDir,
      state: afterFirstState,
      startedAt: realClock,
      preSnapshot: missDecision.snapshot
    })
    assert.equal(racedRecord.recorded, false)
    assert.equal(racedRecord.reason, 'concurrent-mutation')
    assert.equal(racedRecord.changedComponent, 'repo-root-dir')
    assert.equal(gate.getBaseline(repoRoot), undefined, 'concurrent mutation must evict stale baseline')

    // Next reconcile tick immediately runs real `git status` instead of skipping until ceiling.
    const nextEval = await gate.evaluate({
      repoRoot,
      gitDir,
      trigger: 'reconcile',
      watcherHealth: 'healthy',
      priorState: afterFirstState
    })
    assert.equal(nextEval.skip, false)
    assert.equal(nextEval.bypassReason, 'no-baseline')

    // `capturePreSnapshot()` works on pre-I/O bypass paths (e.g. cold attach) and catches
    // concurrent `.git/index` staging while `git status` is running.
    const preSnap = await gate.capturePreSnapshot({ repoRoot, gitDir })
    assert.ok(preSnap !== null)
    // Pure helper sanity: identical snapshots report null.
    assert.equal(hasConcurrentRepoMutation(preSnap, preSnap), null)

    // Without concurrent mutation, `recordBaseline({ preSnapshot: preSnap })` succeeds even
    // when `state.files` transitions from clean to dirty.
    const cleanRecord = await gate.recordBaseline({
      repoRoot,
      gitDir,
      state: afterFirstState,
      startedAt: realClock,
      preSnapshot: preSnap
    })
    assert.equal(cleanRecord.recorded, true)

    // Now stage a file AFTER `preSnap` -> `recordBaseline` catches `'index'` concurrent mutation.
    await sleep(25)
    await writeFile(join(repoRoot, 'README.md'), 'edited while status running\n', 'utf8')
    await runGit(repoRoot, ['add', 'README.md'])
    const indexRaceRecord = await gate.recordBaseline({
      repoRoot,
      gitDir,
      state: afterFirstState,
      startedAt: realClock,
      preSnapshot: preSnap
    })
    assert.equal(indexRaceRecord.recorded, false)
    assert.equal(indexRaceRecord.reason, 'concurrent-mutation')
    assert.equal(indexRaceRecord.changedComponent, 'index')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SG-U14: allowDegradedRemotePolling enables stat-gate skip for remote degraded polling while keeping local default bypass', () => {
  const baseline = makeBaseline({ lastFullStatusAt: 10_000 })
  const current = makeSnapshot({ indexMtimeMs: 5_000 })
  const priorState = makeMirrorState()

  // Default (local): degraded polling and recovering MUST bypass stat-gate.
  const localPoll = decideReconcileStatGate({
    trigger: 'polling',
    watcherHealth: 'degraded-polling',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'win32'
  })
  assert.equal(localPoll.skip, false)
  assert.equal(localPoll.action, 'bypass-trigger-not-reconcile')
  assert.equal(localPoll.bypassReason, 'trigger-not-reconcile')

  const localRecover = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'recovering',
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'win32'
  })
  assert.equal(localRecover.skip, false)
  assert.equal(localRecover.action, 'bypass-watcher-not-healthy')

  // Remote opt-in: unchanged degraded polling tick SKIPS CLI `git status`.
  const remotePollHit = decideReconcileStatGate({
    trigger: 'polling',
    watcherHealth: 'degraded-polling',
    allowDegradedRemotePolling: true,
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'win32'
  })
  assert.equal(remotePollHit.skip, true)
  assert.equal(remotePollHit.action, 'hit-skip')

  const remoteRecoverHit = decideReconcileStatGate({
    trigger: 'reconcile',
    watcherHealth: 'recovering',
    allowDegradedRemotePolling: true,
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'win32'
  })
  assert.equal(remoteRecoverHit.skip, true)
  assert.equal(remoteRecoverHit.action, 'hit-skip')

  // Manual refresh STILL bypasses even with allowDegradedRemotePolling: true.
  const remoteManual = decideReconcileStatGate({
    trigger: 'manual',
    watcherHealth: 'degraded-polling',
    allowDegradedRemotePolling: true,
    priorState,
    repoRoot: '/repo/a',
    baseline,
    currentSnapshot: current,
    now: 20_000,
    platform: 'win32'
  })
  assert.equal(remoteManual.skip, false)
  assert.equal(remoteManual.action, 'bypass-trigger-not-reconcile')
})

test('SG-U15: remote SMB HEAD split-brain quiet backoff skips periodic probes with zero FS I/O until deadline expires', async () => {
  // 1. Pure `isParsedHeadInvalid` classification
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('ref: refs/heads/main\n')), false)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('1111111111111111111111111111111111111111\n')), false)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('ref: refs/heads/.invalid\n')), false)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget(null)), true)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('')), true)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('ref: refs/heads/../../escape\n')), true)
  assert.equal(isParsedHeadInvalid(parseHeadRefTarget('corrupt-head-bytes')), true)

  // 2. `probeRepoStatSnapshot` flags `headInvalid: true` when `.git/HEAD` is unreadable/corrupt
  const invalidSnap = await probeRepoStatSnapshot({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trackedFiles: [],
    trackedParentDirs: [],
    platform: 'win32',
    fsDeps: {
      statPath: async (p) => (p.endsWith('.gitmodules') ? null : { mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }),
      lstatPath: async () => null,
      readTextFile: async () => null
    }
  })
  assert.equal(invalidSnap.headInvalid, true)

  const validSnap = await probeRepoStatSnapshot({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trackedFiles: [],
    trackedParentDirs: [],
    platform: 'win32',
    fsDeps: {
      statPath: async (p) => (p.endsWith('.gitmodules') ? null : { mtimeNs: 5_000_000_000n, size: 64n, mode: 33188n, kind: 'file' }),
      lstatPath: async () => null,
      readTextFile: async (p) => (p.endsWith('HEAD') ? 'ref: refs/heads/main\n' : null)
    }
  })
  assert.equal(validSnap.headInvalid, false)

  // 3. During active quiet window (`now < quietUntilMs`), periodic reconcile/polling skips with ZERO FS calls
  //    even when baseline was cleared and watcher is `degraded-polling`.
  let fsCallCount = 0
  let clock = 100_000
  const quietUntil = clock + 13_000
  const gate = new MirrorReconcileStatGate({
    now: () => clock,
    platform: 'win32',
    fsDeps: {
      statPath: async () => {
        fsCallCount += 1
        return null
      },
      lstatPath: async () => {
        fsCallCount += 1
        return null
      },
      readTextFile: async () => {
        fsCallCount += 1
        return null
      }
    }
  })
  const priorState = makeMirrorState({ cwd: 'Z:/ws/repo', repoRoot: 'Z:/ws/repo' })

  const quietReconcile = await gate.evaluate({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trigger: 'reconcile',
    watcherHealth: 'degraded-polling',
    allowDegradedRemotePolling: true,
    remoteHeadSplitBrainQuietUntilMs: quietUntil,
    priorState
  })
  assert.equal(quietReconcile.skip, true)
  assert.equal(quietReconcile.action, 'hit-skip')
  assert.equal(quietReconcile.statCount, 0)
  assert.equal(fsCallCount, 0)

  const quietPolling = await gate.evaluate({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trigger: 'polling',
    watcherHealth: 'degraded-polling',
    allowDegradedRemotePolling: true,
    remoteHeadSplitBrainQuietUntilMs: quietUntil,
    priorState
  })
  assert.equal(quietPolling.skip, true)
  assert.equal(quietPolling.statCount, 0)
  assert.equal(fsCallCount, 0)

  // Explicit force or manual trigger MUST bypass the quiet window immediately
  const forcedDuringQuiet = await gate.evaluate({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trigger: 'reconcile',
    force: true,
    watcherHealth: 'degraded-polling',
    remoteHeadSplitBrainQuietUntilMs: quietUntil,
    priorState
  })
  assert.equal(forcedDuringQuiet.skip, false)
  assert.equal(forcedDuringQuiet.bypassReason, 'forced')

  const manualDuringQuiet = await gate.evaluate({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trigger: 'manual',
    watcherHealth: 'degraded-polling',
    remoteHeadSplitBrainQuietUntilMs: quietUntil,
    priorState
  })
  assert.equal(manualDuringQuiet.skip, false)
  assert.equal(manualDuringQuiet.bypassReason, 'trigger-not-reconcile')

  // Once the 13 s quiet window expires (`now >= quietUntil`), periodic reconcile resumes probing
  clock = quietUntil
  const afterQuiet = await gate.evaluate({
    repoRoot: 'Z:/ws/repo',
    gitDir: 'Z:/ws/repo/.git',
    trigger: 'reconcile',
    watcherHealth: 'degraded-polling',
    allowDegradedRemotePolling: true,
    remoteHeadSplitBrainQuietUntilMs: quietUntil,
    priorState
  })
  assert.equal(afterQuiet.skip, false)
  assert.equal(afterQuiet.bypassReason, 'no-baseline')
})
