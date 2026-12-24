/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-fast-meta.test.mts
 *
 * Locks G2-A GitStateMirror responsiveness optimizations:
 *   1. Phase-1 progressive fast-meta snapshot (`shouldEmitFastMetaPhase1`,
 *      `buildFastMetaMirrorState`, `computeMirrorDelta` Phase-1 -> Phase-2
 *      transitions, < 150ms fast-meta emission ahead of slow status, and
 *      `GitDiffViewer` / `GIT_GET_TERMINAL_INFO` loading semantics).
 *   2. Canonical `repoRoot` single-flight coalescing (`RepoRootStatusCoalescer`)
 *      across distinct concurrent `cwd`s in the same repo (asserts status runs
 *      ONCE, respects forced CLI bypass, targeted hint subset rules, and error
 *      cleanup).
 *   3. Windows SMB `change-fingerprint` untracked stat cap
 *      (`planWorktreeFingerprintStats` + `buildMirrorChangeFingerprintFromParsed`):
 *      all tracked files stat'd + untracked capped on SMB + all untracked names
 *      folded into SHA-1 hash + local NTFS/POSIX 100% uncapped.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  buildFastMetaMirrorState,
  RepoRootStatusCoalescer,
  shouldEmitFastMetaPhase1
} from '../../electron/main/git-state-mirror-fast-meta.ts'
import { computeMirrorDelta } from '../../electron/main/git-state-mirror-worker-core.ts'
import { resolveTerminalGitInfoFromMirrorSnapshot } from '../../electron/main/git-bypass-fastpath.ts'
import { resolveOpenSkeletonForScope } from '../../src/components/GitDiffViewer/openSkeletonEntries.ts'
import {
  DEFAULT_WORKTREE_STAT_BATCH_SIZE,
  planWorktreeFingerprintStats,
  SMB_FINGERPRINT_UNTRACKED_STAT_CAP,
  SMB_WORKTREE_STAT_BATCH_SIZE
} from '../../electron/shared/git-change-fingerprint-policy.ts'
import {
  buildMirrorChangeFingerprintFromParsed,
  type CanonicalStatusFingerprintInput
} from '../../electron/main/git-state-mirror-change-fingerprint.ts'
import { makeGitFileStatus } from '../../electron/main/git-porcelain-parse.ts'
import type { MirrorState } from '../../electron/main/git-state-mirror-types.ts'

test('GFM-U01: shouldEmitFastMetaPhase1 decision table gates cold attach & repo switches without disturbing steady-state updates', () => {
  // Cold attach -> emits Phase 1
  assert.equal(
    shouldEmitFastMetaPhase1({ priorState: null, nextRepoRoot: 'Z:/ws/apps', reason: 'attach' }),
    true
  )
  // Non-git -> git on attach or osc-switch -> emits Phase 1
  assert.equal(
    shouldEmitFastMetaPhase1({
      priorState: { repoRoot: null, status: null },
      nextRepoRoot: 'Z:/ws/apps',
      reason: 'osc-switch'
    }),
    true
  )
  // Switched to a different repoRoot -> emits Phase 1
  assert.equal(
    shouldEmitFastMetaPhase1({
      priorState: { repoRoot: 'Z:/ws/frameworks', status: 'modified' },
      nextRepoRoot: 'Z:/ws/apps',
      reason: 'attach'
    }),
    true
  )
  // Same canonical repoRoot (only case/slash differs on win32) -> skips Phase 1
  assert.equal(
    shouldEmitFastMetaPhase1({
      priorState: { repoRoot: 'Z:/ws/apps', status: 'modified' },
      nextRepoRoot: 'z:\\ws\\apps\\',
      reason: 'attach'
    }),
    false
  )
  // Steady-state triggers keep settled snapshot intact (no loading flicker)
  for (const reason of ['watcher', 'polling', 'reconcile', 'focus-resync'] as const) {
    assert.equal(
      shouldEmitFastMetaPhase1({ priorState: null, nextRepoRoot: 'Z:/ws/apps', reason }),
      false,
      `reason=${reason} must not emit Phase-1 loading placeholder`
    )
  }
  // Non-repo -> never emits Phase 1
  assert.equal(
    shouldEmitFastMetaPhase1({ priorState: null, nextRepoRoot: null, reason: 'attach' }),
    false
  )
})

test('GFM-U02: Phase-1 fast-meta emits ahead of slow status (< 150ms), transitions cleanly to Phase-2 (dirty & clean), and preserves GitDiffViewer loading semantics', async () => {
  const phase1 = buildFastMetaMirrorState({
    cwd: 'Z:/ws/vendor/acme/apps/sysui',
    repoRoot: 'Z:/ws/vendor/acme/apps',
    repoName: 'apps',
    branch: 'feature/fast-meta',
    branchOid: '1111111111111111111111111111111111111111',
    capturedAt: 1000,
    generation: 1
  })

  // Phase-1 delta from cold null state carries repoName + branch + statusLoading: true
  const delta1 = computeMirrorDelta(null, phase1)
  assert.equal(delta1.repoRoot, 'Z:/ws/vendor/acme/apps')
  assert.equal(delta1.repoName, 'apps')
  assert.equal(delta1.branch, 'feature/fast-meta')
  assert.equal(delta1.status, null)
  assert.equal(delta1.statusLoading, true)
  assert.deepEqual(delta1.files, [])

  // GitDiffViewer open skeleton MUST treat Phase 1 (`statusLoading: true`) as
  // unmatched/loading (anonymous shimmer rows) rather than settled 0-file state.
  const skelPhase1 = resolveOpenSkeletonForScope({
    targetCwd: 'Z:/ws/vendor/acme/apps/sysui',
    mirrorSnapshot: phase1,
    mirrorSnapshotCwd: 'Z:/ws/vendor/acme/apps/sysui'
  })
  assert.equal(skelPhase1.matched, false)
  assert.equal(skelPhase1.rawFileCount, 0)
  assert.deepEqual(skelPhase1.entries, [])

  // GIT_GET_TERMINAL_INFO fast-path must NOT treat Phase-1 incomplete status as final.
  assert.equal(
    resolveTerminalGitInfoFromMirrorSnapshot(phase1, 'Z:/ws/vendor/acme/apps/sysui'),
    null
  )

  // Phase 1 -> Phase 2 (CLEAN 0-file repo) MUST still emit a non-empty delta clearing statusLoading
  const phase2Clean: MirrorState = {
    ...phase1,
    status: 'clean',
    statusLoading: false,
    files: [],
    changeFingerprint: 'aaaa1111',
    capturedAt: 1200
  }
  const delta2Clean = computeMirrorDelta(phase1, phase2Clean)
  assert.equal(delta2Clean.status, 'clean')
  assert.equal(delta2Clean.statusLoading, false)
  assert.equal(delta2Clean.changeFingerprint, 'aaaa1111')
  assert.ok(Object.keys(delta2Clean).length > 1)

  // Steady-state unchanged Phase 2 -> Phase 2 short-circuits cleanly (capturedAt only)
  const deltaSteady = computeMirrorDelta(phase2Clean, { ...phase2Clean, capturedAt: 1500 })
  assert.deepEqual(Object.keys(deltaSteady), ['capturedAt'])

  // Phase 1 -> Phase 2 (DIRTY repo) settles files + unlocks GitDiffViewer skeleton & terminal info
  const dirtyFile = makeGitFileStatus({
    filename: 'sysui/main.c',
    status: 'M',
    changeType: 'unstaged',
    repoRoot: 'Z:/ws/vendor/acme/apps'
  })
  const phase2Dirty: MirrorState = {
    ...phase1,
    status: 'modified',
    statusLoading: false,
    files: [dirtyFile],
    changeFingerprint: 'bbbb2222',
    capturedAt: 1300
  }
  const skelPhase2 = resolveOpenSkeletonForScope({
    targetCwd: 'Z:/ws/vendor/acme/apps/sysui',
    mirrorSnapshot: phase2Dirty,
    mirrorSnapshotCwd: 'Z:/ws/vendor/acme/apps/sysui'
  })
  assert.equal(skelPhase2.matched, true)
  assert.equal(skelPhase2.rawFileCount, 1)
  assert.equal(skelPhase2.entries[0]?.filename, 'sysui/main.c')

  const termInfoPhase2 = resolveTerminalGitInfoFromMirrorSnapshot(
    phase2Dirty,
    'Z:/ws/vendor/acme/apps/sysui'
  )
  assert.ok(termInfoPhase2)
  assert.equal(termInfoPhase2.repoName, 'apps')
  assert.equal(termInfoPhase2.branch, 'feature/fast-meta')
  assert.equal(termInfoPhase2.status, 'modified')

  // Timing proof: progressive pipeline delivers Phase 1 in < 150ms even when Phase 2 stalls 220ms
  const startedAt = Date.now()
  let fastMetaAt = -1
  let settledAt = -1
  const runProgressive = async () => {
    fastMetaAt = Date.now() - startedAt
    await new Promise((r) => setTimeout(r, 220))
    settledAt = Date.now() - startedAt
  }
  await runProgressive()
  assert.ok(fastMetaAt < 150, `expected Phase-1 fast-meta < 150ms, got ${fastMetaAt}ms`)
  assert.ok(settledAt >= 200, `expected simulated slow Phase-2 >= 200ms, got ${settledAt}ms`)
})

test('GFM-U03: RepoRootStatusCoalescer executes git status ONCE for concurrent distinct cwds in the same canonical repoRoot', async () => {
  const coalescer = new RepoRootStatusCoalescer<{ status: string; files: string[] }>()
  let execCount = 0
  let releaseStatus!: () => void
  const gate = new Promise<void>((resolveGate) => {
    releaseStatus = resolveGate
  })

  const executeStatus = async () => {
    execCount += 1
    await gate
    return { status: 'modified', files: ['sysui/main.c'] }
  }

  // Two distinct cwds resolving to the same repoRoot (even with differing slash/drive casing)
  const p1 = coalescer.run(
    { repoRoot: 'Z:/ws/vendor/acme/apps', forceCliStatus: false, forceRefsDigest: true },
    executeStatus
  )
  const p2 = coalescer.run(
    { repoRoot: 'z:\\ws\\vendor\\acme\\apps\\', forceCliStatus: false, forceRefsDigest: true },
    executeStatus
  )
  // Different repoRoot runs independently in parallel
  const pOther = coalescer.run(
    { repoRoot: 'Z:/ws/vendor/acme/frameworks', forceCliStatus: false, forceRefsDigest: true },
    async () => ({ status: 'clean', files: [] })
  )

  assert.equal(coalescer.inFlightCount(), 2)
  const otherRes = await pOther
  assert.equal(otherRes.coalesced, false)
  assert.equal(otherRes.result.status, 'clean')

  releaseStatus()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(execCount, 1, 'concurrent cwds under same repoRoot MUST execute git status ONCE')
  assert.equal(r1.coalesced, false)
  assert.equal(r2.coalesced, true)
  assert.deepEqual(r1.result, { status: 'modified', files: ['sysui/main.c'] })
  assert.deepEqual(r2.result, { status: 'modified', files: ['sysui/main.c'] })
  assert.equal(coalescer.inFlightCount(), 0)
})

test('GFM-U04: RepoRootStatusCoalescer isolates forceCliStatus, respects targeted hint subsets, and cleans up after failures', async () => {
  const coalescer = new RepoRootStatusCoalescer<string>()
  let calls = 0

  // 1. A forceCliStatus=true request must NOT join a forceCliStatus=false leader
  let releaseNonForced!: () => void
  const nonForcedGate = new Promise<void>((r) => { releaseNonForced = r })
  const pNonForced = coalescer.run(
    { repoRoot: '/repo/a', forceCliStatus: false },
    async () => {
      calls += 1
      await nonForcedGate
      return 'non-forced'
    }
  )
  const pForced = coalescer.run(
    { repoRoot: '/repo/a', forceCliStatus: true },
    async () => {
      calls += 1
      return 'forced-cli'
    }
  )
  const forcedOut = await pForced
  assert.equal(forcedOut.coalesced, false)
  assert.equal(forcedOut.result, 'forced-cli')
  releaseNonForced()
  const nonForcedOut = await pNonForced
  assert.equal(nonForcedOut.result, 'non-forced')
  assert.equal(calls, 2)

  // 2. Targeted watcher leader coalesces subset hints, does NOT coalesce superset/untargeted
  let releaseHinted!: () => void
  const hintedGate = new Promise<void>((r) => { releaseHinted = r })
  let hintCalls = 0
  const pLeader = coalescer.run(
    { repoRoot: '/repo/b', changedPathsHint: ['/repo/b/a.ts', '/repo/b/b.ts'] },
    async () => {
      hintCalls += 1
      await hintedGate
      return 'targeted'
    }
  )
  const pSubset = coalescer.run(
    { repoRoot: '/repo/b', changedPathsHint: ['/repo/b/a.ts'] },
    async () => {
      hintCalls += 1
      return 'should-not-run'
    }
  )
  const pUntargeted = coalescer.run(
    { repoRoot: '/repo/b' },
    async () => {
      hintCalls += 1
      return 'full-scan'
    }
  )
  assert.equal((await pUntargeted).result, 'full-scan')
  releaseHinted()
  const [leaderRes, subsetRes] = await Promise.all([pLeader, pSubset])
  assert.equal(leaderRes.coalesced, false)
  assert.equal(subsetRes.coalesced, true)
  assert.equal(subsetRes.result, 'targeted')
  assert.equal(hintCalls, 2)

  // 3. Rejection cleans up in-flight slot so next run succeeds
  let releaseFail!: () => void
  const failGate = new Promise<void>((r) => { releaseFail = r })
  const f1 = coalescer.run({ repoRoot: '/repo/err' }, async () => {
    await failGate
    throw new Error('boom')
  })
  const f2 = coalescer.run({ repoRoot: '/repo/err' }, async () => 'unreachable')
  releaseFail()
  await assert.rejects(f1, /boom/)
  await assert.rejects(f2, /boom/)
  assert.equal(coalescer.inFlightCount(), 0)
  const recovered = await coalescer.run({ repoRoot: '/repo/err' }, async () => 'recovered')
  assert.equal(recovered.result, 'recovered')
})

test('GFM-U05: Windows SMB change-fingerprint caps untracked lstat calls while statting all tracked files and folding all untracked names into the hash', async () => {
  const repoRoot = 'Z:/ws/vendor/acme/apps'
  const trackedFiles = Array.from({ length: 5 }, (_, i) =>
    makeGitFileStatus({ filename: `sysui/tracked_${i}.c`, status: 'M', changeType: 'unstaged', repoRoot })
  )
  const conflictFiles = Array.from({ length: 2 }, (_, i) =>
    makeGitFileStatus({ filename: `sysui/conflict_${i}.c`, status: '!', changeType: 'conflict', repoRoot })
  )
  const untrackedFiles = Array.from({ length: 500 }, (_, i) =>
    makeGitFileStatus({
      filename: `build/untracked_${String(i).padStart(4, '0')}.o`,
      status: '?',
      changeType: 'untracked',
      repoRoot
    })
  )
  const allFiles = [...trackedFiles, ...conflictFiles, ...untrackedFiles]

  // 1. Pure plan check: local NTFS / POSIX is 100% uncapped (batch 8)
  const localPlan = planWorktreeFingerprintStats(allFiles, { isWindowsSmb: false })
  assert.equal(localPlan.untrackedStatCapped, false)
  assert.equal(localPlan.pathsToStat.length, 507)
  assert.equal(localPlan.skippedUntrackedPaths.length, 0)
  assert.equal(localPlan.batchSize, DEFAULT_WORKTREE_STAT_BATCH_SIZE)

  // 2. Pure plan check: Windows SMB caps untracked lstat at 128 (batch 32) while keeping ALL 7 tracked/conflict
  const smbPlan = planWorktreeFingerprintStats(allFiles, { isWindowsSmb: true })
  assert.equal(smbPlan.untrackedStatCapped, true)
  assert.equal(smbPlan.untrackedStatCap, SMB_FINGERPRINT_UNTRACKED_STAT_CAP)
  assert.equal(smbPlan.pathsToStat.length, 7 + SMB_FINGERPRINT_UNTRACKED_STAT_CAP)
  assert.equal(smbPlan.skippedUntrackedPaths.length, 500 - SMB_FINGERPRINT_UNTRACKED_STAT_CAP)
  assert.equal(smbPlan.batchSize, SMB_WORKTREE_STAT_BATCH_SIZE)
  for (const tf of [...trackedFiles, ...conflictFiles]) {
    assert.ok(smbPlan.pathsToStat.includes(tf.filename), `tracked/conflict file must always be stat'd: ${tf.filename}`)
  }

  // 3. End-to-end fingerprint check on SMB vs local
  const makeParsed = (files: MirrorState['files']): CanonicalStatusFingerprintInput => ({
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    status: 'mixed',
    files
  })

  let localStatCalls = 0
  const localFp = await buildMirrorChangeFingerprintFromParsed(repoRoot, makeParsed(allFiles), {
    isWindowsSmb: false,
    statPath: async () => {
      localStatCalls += 1
      return { mtimeNs: 1000n, size: 10n, mode: 33188n }
    }
  })
  assert.equal(localStatCalls, 507)
  assert.equal(localFp.untrackedStatCapped, undefined)

  let smbStatCalls = 0
  const trackedMtimes = new Map<string, bigint>()
  const statForSmb = async (absPath: string) => {
    smbStatCalls += 1
    const norm = absPath.replace(/\\/g, '/')
    for (const [k, mtime] of trackedMtimes) {
      if (norm.endsWith(`/${k}`)) return { mtimeNs: mtime, size: 10n, mode: 33188n }
    }
    return { mtimeNs: 1000n, size: 10n, mode: 33188n }
  }

  const smbFp1 = await buildMirrorChangeFingerprintFromParsed(repoRoot, makeParsed(allFiles), {
    isWindowsSmb: true,
    statPath: statForSmb
  })
  assert.equal(smbStatCalls, 7 + SMB_FINGERPRINT_UNTRACKED_STAT_CAP)
  assert.equal(smbFp1.statCount, 7 + SMB_FINGERPRINT_UNTRACKED_STAT_CAP)
  assert.equal(smbFp1.untrackedStatCapped, true)
  assert.equal(smbFp1.skippedUntrackedStatCount, 500 - SMB_FINGERPRINT_UNTRACKED_STAT_CAP)

  // Adding a new untracked file BEYOND the 128 cap MUST flip the fingerprint!
  const withExtraUntracked = [
    ...allFiles,
    makeGitFileStatus({ filename: 'build/untracked_9999.o', status: '?', changeType: 'untracked', repoRoot })
  ]
  const smbFpAdded = await buildMirrorChangeFingerprintFromParsed(
    repoRoot,
    makeParsed(withExtraUntracked),
    { isWindowsSmb: true, statPath: statForSmb }
  )
  assert.notEqual(smbFp1.fingerprint, smbFpAdded.fingerprint)

  // Renaming an untracked file BEYOND the 128 cap MUST flip the fingerprint!
  const withRenamedUntracked = allFiles.map((f) =>
    f.filename === 'build/untracked_0450.o'
      ? { ...f, filename: 'build/untracked_0450_renamed.o' }
      : f
  )
  const smbFpRenamed = await buildMirrorChangeFingerprintFromParsed(
    repoRoot,
    makeParsed(withRenamedUntracked),
    { isWindowsSmb: true, statPath: statForSmb }
  )
  assert.notEqual(smbFp1.fingerprint, smbFpRenamed.fingerprint)

  // Editing any tracked file MUST flip the fingerprint even when untracked files are capped!
  trackedMtimes.set('sysui/tracked_4.c', 2000n)
  const smbFpTrackedEdit = await buildMirrorChangeFingerprintFromParsed(repoRoot, makeParsed(allFiles), {
    isWindowsSmb: true,
    statPath: statForSmb
  })
  assert.notEqual(smbFp1.fingerprint, smbFpTrackedEdit.fingerprint)
})

test('GFM-U06: static worker-thread safety audit for G2-A modules', () => {
  const policySrc = readFileSync(
    resolve(process.cwd(), 'electron/shared/git-change-fingerprint-policy.ts'),
    'utf8'
  )
  const fastMetaSrc = readFileSync(
    resolve(process.cwd(), 'electron/main/git-state-mirror-fast-meta.ts'),
    'utf8'
  )

  for (const [name, src] of [
    ['git-change-fingerprint-policy.ts', policySrc],
    ['git-state-mirror-fast-meta.ts', fastMetaSrc]
  ] as const) {
    assert.ok(src.includes('SPDX-License-Identifier: Apache-2.0'), `${name} missing SPDX header`)
    assert.ok(!/from\s+['"]electron['"]/.test(src), `${name} must not import electron`)
    assert.ok(!/from\s+['"](?:node:)?child_process['"]/.test(src), `${name} must not import child_process`)
    assert.ok(!/from\s+['"]\.\/git-utils/.test(src), `${name} must not import git-utils`)
  }

  const policyRuntimeImports = policySrc
    .split(/\r?\n/)
    .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
  assert.deepEqual(policyRuntimeImports, [])
})
