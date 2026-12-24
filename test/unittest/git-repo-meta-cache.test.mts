/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-repo-meta-cache.test.mts
 *
 * Locks the positive repo-meta cache used by GitStateMirror worker to avoid
 * spawning a redundant `git rev-parse` child on every steady-state heartbeat.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  GitRepoMetaCache,
  evaluateCachedRepoMeta,
  normalizeRepoMetaPath,
  type CachedRepoMetaEntry,
  type DotGitStatSnapshot
} from '../../electron/main/git-repo-meta-cache.ts'

function makeEntry(overrides: Partial<CachedRepoMetaEntry> = {}): CachedRepoMetaEntry {
  return {
    cwd: '/repo/a',
    repoRoot: '/repo/a',
    gitDir: '/repo/a/.git',
    dotGitPath: '/repo/a/.git',
    dotGit: { kind: 'dir', mtimeNs: 100n, size: 64n },
    isSubdir: false,
    cachedAt: 1000,
    ...overrides
  }
}

test('GRM-U01: evaluateCachedRepoMeta decision table covers hit and every invalidation reason', () => {
  assert.deepEqual(
    evaluateCachedRepoMeta(undefined, { dotGit: null, cwdExists: true, nestedDotGitExists: false }),
    { valid: false, reason: 'missing' }
  )

  const dirEntry = makeEntry()
  assert.deepEqual(
    evaluateCachedRepoMeta(dirEntry, {
      dotGit: { kind: 'dir', mtimeNs: 200n, size: 128n },
      cwdExists: true,
      nestedDotGitExists: false
    }),
    { valid: true }
  )

  assert.deepEqual(
    evaluateCachedRepoMeta(dirEntry, { dotGit: null, cwdExists: true, nestedDotGitExists: false }),
    { valid: false, reason: 'dotgit-gone' }
  )

  assert.deepEqual(
    evaluateCachedRepoMeta(dirEntry, {
      dotGit: { kind: 'file', mtimeNs: 100n, size: 64n },
      cwdExists: true,
      nestedDotGitExists: false
    }),
    { valid: false, reason: 'dotgit-changed' }
  )

  const fileEntry = makeEntry({ dotGit: { kind: 'file', mtimeNs: 100n, size: 42n } })
  assert.deepEqual(
    evaluateCachedRepoMeta(fileEntry, {
      dotGit: { kind: 'file', mtimeNs: 100n, size: 42n },
      cwdExists: true,
      nestedDotGitExists: false
    }),
    { valid: true }
  )
  assert.deepEqual(
    evaluateCachedRepoMeta(fileEntry, {
      dotGit: { kind: 'file', mtimeNs: 101n, size: 42n },
      cwdExists: true,
      nestedDotGitExists: false
    }),
    { valid: false, reason: 'dotgit-changed' }
  )

  const subdirEntry = makeEntry({ cwd: '/repo/a/sub', isSubdir: true })
  assert.deepEqual(
    evaluateCachedRepoMeta(subdirEntry, {
      dotGit: { kind: 'dir', mtimeNs: 100n, size: 64n },
      cwdExists: false,
      nestedDotGitExists: false
    }),
    { valid: false, reason: 'cwd-gone' }
  )
  assert.deepEqual(
    evaluateCachedRepoMeta(subdirEntry, {
      dotGit: { kind: 'dir', mtimeNs: 100n, size: 64n },
      cwdExists: true,
      nestedDotGitExists: true
    }),
    { valid: false, reason: 'nested-repo-appeared' }
  )
})

test('GRM-U02: normalizeRepoMetaPath handles Windows slashes, extended UNC, and case insensitivity', () => {
  assert.equal(normalizeRepoMetaPath('C:\\Work\\Repo\\', 'win32'), 'c:/work/repo')
  assert.equal(normalizeRepoMetaPath('\\\\?\\UNC\\fileserver\\share\\Repo\\', 'win32'), '//fileserver/share/repo')
  assert.equal(normalizeRepoMetaPath('/Work/Repo/', 'darwin'), '/Work/Repo')
})

test('GRM-U03: GitRepoMetaCache validates against real temp filesystem (dir, gitfile, nested git init)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-repo-meta-cache-'))
  try {
    const repoDir = join(root, 'repo')
    const subDir = join(repoDir, 'packages', 'app')
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(subDir, { recursive: true })

    const cache = new GitRepoMetaCache()
    assert.equal(await cache.populate(subDir, repoDir, join(repoDir, '.git')), true)

    const hit1 = await cache.getValid(subDir)
    assert.equal(hit1.hit, true)
    if (hit1.hit) {
      assert.equal(hit1.entry.repoRoot, repoDir)
      assert.equal(hit1.entry.isSubdir, true)
    }

    // Creating a nested .git inside subDir must invalidate the parent cache entry.
    mkdirSync(join(subDir, '.git'))
    const missNested = await cache.getValid(subDir)
    assert.deepEqual(missNested, { hit: false, invalidatedReason: 'nested-repo-appeared' })
    assert.equal(cache.size(), 0)

    // Linked worktree gitfile: rewriting content invalidates.
    const wtDir = join(root, 'wt')
    mkdirSync(wtDir, { recursive: true })
    const gitfile = join(wtDir, '.git')
    writeFileSync(gitfile, 'gitdir: /some/path/a\n', 'utf8')
    assert.equal(await cache.populate(wtDir, wtDir, '/some/path/a'), true)
    const wtHit = await cache.getValid(wtDir)
    assert.equal(wtHit.hit, true)

    writeFileSync(gitfile, 'gitdir: /some/path/longer-target-b\n', 'utf8')
    const wtMiss = await cache.getValid(wtDir)
    assert.deepEqual(wtMiss, { hit: false, invalidatedReason: 'dotgit-changed' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRM-U04: GitRepoMetaCache skips positive caching when .git does not exist under repoRoot', async () => {
  const cache = new GitRepoMetaCache({
    statDotGit: async (): Promise<DotGitStatSnapshot | null> => null
  })
  const populated = await cache.populate('/bare/work', '/bare/work', '/external/gitdir')
  assert.equal(populated, false)
  assert.equal(cache.size(), 0)
})
