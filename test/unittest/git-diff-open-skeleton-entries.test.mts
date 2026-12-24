/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-diff-open-skeleton-entries.test.mts
 *
 * Locks the G4 mirror-snapshot → open-skeleton mapping (2026-07-04 spinner
 * analysis): defensive normalization, stable dedup keys, and the render cap,
 * so the loading shell can trust the entries without re-validating.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildOpenSkeletonEntries,
  normalizeOpenSkeletonScopePath,
  OPEN_SKELETON_MAX_ENTRIES,
  resolveOpenSkeletonForScope
} from '../../src/components/GitDiffViewer/openSkeletonEntries.ts'

test('maps well-formed mirror files to display rows, preserving order', () => {
  const rows = buildOpenSkeletonEntries([
    { filename: 'src/a.ts', status: 'M', changeType: 'unstaged' },
    { filename: 'docs/b.md', status: '?', changeType: 'untracked' }
  ])
  assert.deepEqual(rows.map((r) => r.filename), ['src/a.ts', 'docs/b.md'])
  assert.deepEqual(rows.map((r) => r.status), ['M', '?'])
  assert.deepEqual(rows.map((r) => r.key), ['unstaged::src/a.ts', 'untracked::docs/b.md'])
})

test('null / empty / malformed inputs degrade to an empty list (anonymous shimmer fallback)', () => {
  assert.deepEqual(buildOpenSkeletonEntries(null), [])
  assert.deepEqual(buildOpenSkeletonEntries(undefined), [])
  assert.deepEqual(buildOpenSkeletonEntries([]), [])
  assert.deepEqual(buildOpenSkeletonEntries([null, 42, 'nope', {}, { filename: '' }] as unknown[]), [])
})

test('missing status falls back to "?", missing changeType to empty — filename is the only hard requirement', () => {
  const rows = buildOpenSkeletonEntries([{ filename: 'x.txt' }])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, '?')
  assert.equal(rows[0].changeType, '')
})

test('duplicate (filename, changeType) pairs dedup to one row; same file staged+unstaged keeps both', () => {
  const rows = buildOpenSkeletonEntries([
    { filename: 'a.ts', status: 'M', changeType: 'unstaged' },
    { filename: 'a.ts', status: 'M', changeType: 'unstaged' },
    { filename: 'a.ts', status: 'M', changeType: 'staged' }
  ])
  assert.equal(rows.length, 2)
})

test('caps at OPEN_SKELETON_MAX_ENTRIES so a pathological status cannot jank the shell', () => {
  const files = Array.from({ length: OPEN_SKELETON_MAX_ENTRIES + 50 }, (_, i) => ({
    filename: `f${i}.txt`,
    status: 'M',
    changeType: 'unstaged'
  }))
  assert.equal(buildOpenSkeletonEntries(files).length, OPEN_SKELETON_MAX_ENTRIES)
})

test('Bug 2: resolveOpenSkeletonForScope rejects stale previous-repo snapshot immediately on repo switch', () => {
  const appsFiles = Array.from({ length: 4194 }, (_, i) => ({
    filename: `sub/file-${i}.cpp`,
    status: '?',
    changeType: 'untracked'
  }))
  const frameworksFiles = Array.from({ length: 18 }, (_, i) => ({
    filename: `src/mod-${i}.ts`,
    status: 'M',
    changeType: 'unstaged'
  }))

  // Same repo -> matched with full uncapped rawFileCount and capped display entries
  const appsScoped = resolveOpenSkeletonForScope({
    targetCwd: 'Z:\\workspace\\vendor\\apps\\',
    mirrorSnapshot: { cwd: 'z:/workspace/vendor/apps', repoRoot: 'z:/workspace/vendor/apps', files: appsFiles },
    mirrorSnapshotCwd: 'Z:/workspace/vendor/apps'
  })
  assert.equal(appsScoped.matched, true)
  assert.equal(appsScoped.rawFileCount, 4194)
  assert.equal(appsScoped.entries.length, OPEN_SKELETON_MAX_ENTRIES)

  // Switching dropdown from `apps` -> `frameworks` while `apps` snapshot is still lingering
  const staleAfterSwitch = resolveOpenSkeletonForScope({
    targetCwd: 'Z:\\workspace\\vendor\\frameworks',
    mirrorSnapshot: { cwd: 'Z:/workspace/vendor/apps', repoRoot: 'Z:/workspace/vendor/apps', files: appsFiles },
    mirrorSnapshotCwd: 'Z:/workspace/vendor/apps'
  })
  assert.equal(staleAfterSwitch.matched, false)
  assert.equal(staleAfterSwitch.rawFileCount, 0)
  assert.deepEqual(staleAfterSwitch.entries, [])
  assert.notEqual(staleAfterSwitch.scopeKey, appsScoped.scopeKey)

  // Direct snapshot check without `mirrorSnapshotCwd` also rejects stale repo
  const staleDirect = resolveOpenSkeletonForScope({
    targetCwd: '/repos/frameworks',
    mirrorSnapshot: { cwd: '/repos/apps', repoRoot: '/repos/apps', files: appsFiles }
  })
  assert.equal(staleDirect.matched, false)
  assert.equal(staleDirect.rawFileCount, 0)

  // Once `frameworks` snapshot arrives, scope matches with the new repo's exact count (18)
  const freshFrameworks = resolveOpenSkeletonForScope({
    targetCwd: 'Z:\\workspace\\vendor\\frameworks',
    mirrorSnapshot: {
      cwd: 'Z:/workspace/vendor/frameworks',
      repoRoot: 'Z:/workspace/vendor/frameworks',
      files: frameworksFiles
    },
    mirrorSnapshotCwd: 'Z:\\workspace\\vendor\\frameworks'
  })
  assert.equal(freshFrameworks.matched, true)
  assert.equal(freshFrameworks.rawFileCount, 18)
  assert.equal(freshFrameworks.entries.length, 18)

  // Symlink cwd: requested symlink matches targetCwd even when snapshot.cwd is canonical realpath
  const symlinkMatched = resolveOpenSkeletonForScope({
    targetCwd: '/tmp/link-to-frameworks/',
    mirrorSnapshot: {
      cwd: '/private/tmp/real-frameworks',
      repoRoot: '/private/tmp/real-frameworks',
      files: frameworksFiles
    },
    mirrorSnapshotCwd: '/tmp/link-to-frameworks'
  })
  assert.equal(symlinkMatched.matched, true)
  assert.equal(symlinkMatched.rawFileCount, 18)

  // Cross-platform path normalization preserves POSIX case while normalizing Windows drive/UNC case
  assert.equal(normalizeOpenSkeletonScopePath('Z:\\Code\\Repo\\'), 'z:/code/repo')
  assert.equal(normalizeOpenSkeletonScopePath('\\\\FileServer\\Share\\Repo\\'), '//fileserver/share/repo')
  assert.notEqual(normalizeOpenSkeletonScopePath('/Repo/A'), normalizeOpenSkeletonScopePath('/repo/a'))
})
