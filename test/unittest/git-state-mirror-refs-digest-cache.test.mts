/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-refs-digest-cache.test.mts
 *
 * Locks the large-ref caching policy for `buildMirrorRefsDigest` / `MirrorRefsDigestCache`:
 * - Small repos (<= 200 loose refs) compute directly every call (unchanged semantics).
 * - Large repos (> 200 loose refs) reuse cached digest on idle heartbeats after cheap
 *   packed-refs + tracked-directory mtime checks, and recompute immediately on refs
 *   watcher events, branchOid shifts, forced triggers, directory mtime changes, or 30 s TTL.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MirrorRefsDigestCache,
  REFS_DIGEST_FALLBACK_TTL_MS,
  REFS_DIGEST_LARGE_LOOSE_THRESHOLD,
  buildMirrorRefsDigest,
  decideRefsDigestFastPath,
  isRefsRelatedPath,
  type RefsDigestCacheRecord
} from '../../electron/main/git-state-mirror-refs-digest.ts'

test('RDC-U01: isRefsRelatedPath matches git ref-store paths across POSIX and Windows', () => {
  assert.equal(isRefsRelatedPath('/repo/.git/refs/heads/main'), true)
  assert.equal(isRefsRelatedPath('/repo/.git/refs/remotes/origin/main'), true)
  assert.equal(isRefsRelatedPath('/repo/.git/packed-refs'), true)
  assert.equal(isRefsRelatedPath('/repo/.git/HEAD'), true)
  assert.equal(isRefsRelatedPath('/repo/.git/worktrees/wt1/HEAD'), true)
  assert.equal(isRefsRelatedPath('C:\\work\\repo\\.git\\refs\\tags\\v1'), true)
  assert.equal(isRefsRelatedPath('/repo/src/index.ts'), false)
  assert.equal(isRefsRelatedPath('/repo/.git/index'), false)
})

test('RDC-U02: decideRefsDigestFastPath decision table pins small vs large repo and every invalidation trigger', () => {
  const baseRec: RefsDigestCacheRecord = {
    digest: 'abc',
    refCount: 500,
    looseRefCount: 250,
    computedAt: 10_000,
    lastBranchOid: 'oid-1',
    commonDir: '/repo/.git',
    trackedDirs: ['/repo/.git/refs/heads'],
    packedRefsToken: '1:10',
    dirMtimeSignature: '2:64',
    refsWatcherDirty: false
  }

  assert.deepEqual(
    decideRefsDigestFastPath({ cached: undefined, branchOid: 'oid-1', force: false, now: 10_500 }),
    { needRecompute: true, reason: 'cold' }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({
      cached: { ...baseRec, looseRefCount: REFS_DIGEST_LARGE_LOOSE_THRESHOLD },
      branchOid: 'oid-1',
      force: false,
      now: 10_500
    }),
    { needRecompute: true, reason: 'small-repo' }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({ cached: baseRec, branchOid: 'oid-1', force: false, now: 15_000 }),
    { needRecompute: false }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({ cached: baseRec, branchOid: 'oid-1', force: true, now: 15_000 }),
    { needRecompute: true, reason: 'force' }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({
      cached: { ...baseRec, refsWatcherDirty: true },
      branchOid: 'oid-1',
      force: false,
      now: 15_000
    }),
    { needRecompute: true, reason: 'refs-watcher' }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({ cached: baseRec, branchOid: 'oid-2', force: false, now: 15_000 }),
    { needRecompute: true, reason: 'branch-oid' }
  )
  assert.deepEqual(
    decideRefsDigestFastPath({
      cached: baseRec,
      branchOid: 'oid-1',
      force: false,
      now: 10_000 + REFS_DIGEST_FALLBACK_TTL_MS
    }),
    { needRecompute: true, reason: 'fallback-ttl' }
  )
})

test('RDC-U03: MirrorRefsDigestCache caches large real-FS repo (>200 loose refs) and invalidates on dir change, watcher, branchOid, TTL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-refs-cache-'))
  try {
    const gitDir = join(root, '.git')
    const headsDir = join(gitDir, 'refs', 'heads')
    const tagsDir = join(gitDir, 'refs', 'tags')
    mkdirSync(headsDir, { recursive: true })
    mkdirSync(tagsDir, { recursive: true })
    writeFileSync(join(headsDir, 'main'), '0'.repeat(40) + '\n', 'utf8')
    for (let i = 0; i < 220; i += 1) {
      writeFileSync(join(tagsDir, `tag-${String(i).padStart(4, '0')}`), '1'.repeat(40) + '\n', 'utf8')
    }

    let nowMs = 1_000
    let computeCalls = 0
    const cache = new MirrorRefsDigestCache({
      now: () => nowMs,
      computeFn: async (dir) => {
        computeCalls += 1
        return buildMirrorRefsDigest(dir)
      }
    })

    // 1. Cold compute enters large-ref mode (221 loose refs > 200).
    const r1 = await cache.resolve({ gitDir, branchOid: 'oid-a', force: false })
    assert.equal(r1.cacheHit, false)
    assert.equal(r1.enteredLargeMode, true)
    assert.equal(r1.looseRefCount, 221)
    assert.equal(computeCalls, 1)

    // 2. Subsequent idle tick hits cache with 0 full-walk compute calls.
    nowMs += 3_000
    const r2 = await cache.resolve({ gitDir, branchOid: 'oid-a', force: false })
    assert.equal(r2.cacheHit, true)
    assert.equal(r2.reason, 'cached')
    assert.equal(r2.digest, r1.digest)
    assert.equal(computeCalls, 1)

    // 3. Adding a new loose ref bumps directory mtime -> invalidates and updates digest.
    nowMs += 1_000
    writeFileSync(join(tagsDir, 'tag-extra'), '2'.repeat(40) + '\n', 'utf8')
    const r3 = await cache.resolve({ gitDir, branchOid: 'oid-a', force: false })
    assert.equal(r3.cacheHit, false)
    assert.equal(r3.reason, 'dir-mtime')
    assert.notEqual(r3.digest, r1.digest)
    assert.equal(computeCalls, 2)

    // 4. Watcher markDirty triggers refs-watcher recompute.
    nowMs += 1_000
    cache.markDirtyMatchingRepoRoot(root)
    const r4 = await cache.resolve({ gitDir, branchOid: 'oid-a', force: false })
    assert.equal(r4.cacheHit, false)
    assert.equal(r4.reason, 'refs-watcher')
    assert.equal(computeCalls, 3)

    // 5. branchOid change triggers branch-oid recompute.
    nowMs += 1_000
    const r5 = await cache.resolve({ gitDir, branchOid: 'oid-b', force: false })
    assert.equal(r5.cacheHit, false)
    assert.equal(r5.reason, 'branch-oid')
    assert.equal(computeCalls, 4)

    // 6. Fallback 30 s TTL expiry triggers recompute.
    nowMs += REFS_DIGEST_FALLBACK_TTL_MS
    const r6 = await cache.resolve({ gitDir, branchOid: 'oid-b', force: false })
    assert.equal(r6.cacheHit, false)
    assert.equal(r6.reason, 'fallback-ttl')
    assert.equal(computeCalls, 5)

    // 7. deleteMatchingRepoRoot cleans up cached state.
    cache.deleteMatchingRepoRoot(root)
    nowMs += 500
    const r7 = await cache.resolve({ gitDir, branchOid: 'oid-b', force: false })
    assert.equal(r7.reason, 'cold')
    assert.equal(computeCalls, 6)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
