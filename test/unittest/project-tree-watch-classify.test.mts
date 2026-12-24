/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BoundedKeyedTaskQueue,
  parcelEventAction,
  shouldSkipKnownFileUpdate,
  toRelativeRendererPath
} from '../../electron/main/project-tree-watch-classify.ts'
import {
  applyFsEvent,
  disposeAll,
  ensureIndex
} from '../../src/components/ProjectEditor/GlobalSearch/fileIndexCache.ts'

test('delete events map to a removal (no stat needed)', () => {
  assert.equal(parcelEventAction('delete'), 'remove')
})

test('create and update events map to classify (stat file vs dir)', () => {
  assert.equal(parcelEventAction('create'), 'classify')
  // 'update' is deliberately treated like 'create' — idempotent for the
  // filename index, and covers a coalesced create-then-update.
  assert.equal(parcelEventAction('update'), 'classify')
})

test('the mapping is total over the three @parcel/watcher event types', () => {
  const seen = new Set(['create', 'update', 'delete'].map((t) => parcelEventAction(t as 'create' | 'update' | 'delete')))
  assert.deepEqual([...seen].sort(), ['classify', 'remove'])
})

test('shouldSkipKnownFileUpdate skips pure content updates on already-indexed files only', () => {
  const known = new Set(['docs/guide.md', 'README.md'])
  assert.equal(shouldSkipKnownFileUpdate('update', 'docs/guide.md', known), true)
  assert.equal(shouldSkipKnownFileUpdate('update', 'docs/new-file.md', known), false)
  assert.equal(shouldSkipKnownFileUpdate('create', 'docs/guide.md', known), false)
  assert.equal(shouldSkipKnownFileUpdate('delete', 'docs/guide.md', known), false)
})

test('BoundedKeyedTaskQueue enforces concurrency cap, deduplicates keys, and reports overflow', async () => {
  let active = 0
  let maxActive = 0
  const executed: string[] = []
  const queue = new BoundedKeyedTaskQueue<string>({
    maxConcurrency: 4,
    maxQueued: 6,
    worker: async (rel) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 15))
      executed.push(rel)
      active -= 1
    }
  })

  // First 4 start immediately; next 6 queue; duplicate is ignored; 11th overflows.
  const statuses: string[] = []
  for (let i = 0; i < 10; i += 1) {
    statuses.push(queue.enqueue(`file-${i}.md`, `file-${i}.md`))
  }
  assert.equal(statuses.every((s) => s === 'enqueued'), true)
  assert.equal(queue.enqueue('file-5.md', 'file-5.md'), 'duplicate')
  assert.equal(queue.enqueue('overflow.md', 'overflow.md'), 'overflow')

  // Wait for all 10 queued/running tasks to drain.
  const deadline = Date.now() + 2000
  while (executed.length < 10 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(executed.length, 10)
  assert.ok(maxActive <= 4, `max concurrent stat workers ${maxActive} must stay <= 4`)
  queue.dispose()
})

test('fileIndexCache.applyFsEvent returns false on non-mutating re-adds of existing paths', async () => {
  disposeAll()
  try {
    await ensureIndex('/tmp/ptw-dedup', async () => ['README.md', 'docs/a.md'])
    // Existing file updated -> no path-set mutation -> must return false.
    assert.equal(applyFsEvent('/tmp/ptw-dedup', { added: ['docs/a.md'] }), false)
    // Brand-new file -> mutates -> returns true.
    assert.equal(applyFsEvent('/tmp/ptw-dedup', { added: ['docs/b.md'] }), true)
    // Deleting non-existent path -> no mutation -> false.
    assert.equal(applyFsEvent('/tmp/ptw-dedup', { removed: ['does-not-exist.md'] }), false)
    // Deleting existing path -> mutates -> true.
    assert.equal(applyFsEvent('/tmp/ptw-dedup', { removed: ['docs/b.md'] }), true)
  } finally {
    disposeAll()
  }
})

test('toRelativeRendererPath normalizes Windows case/slashes, UNC prefixes, drive roots, and strict path boundaries', () => {
  // Windows case-insensitivity + slash normalization while preserving relative casing.
  assert.equal(
    toRelativeRendererPath('Z:\\Workspace\\Project', 'z:/workspace/project/src/App.ts', 'win32'),
    'src/App.ts'
  )
  assert.equal(
    toRelativeRendererPath('Z:\\Workspace\\Project\\', 'Z:\\WORKSPACE\\PROJECT\\nested\\File.tsx', 'win32'),
    'nested/File.tsx'
  )

  // Strict path boundary: Z:\foo MUST NOT match sibling Z:\foobar\index.ts.
  assert.equal(toRelativeRendererPath('Z:\\foo', 'Z:\\foobar\\index.ts', 'win32'), null)
  assert.equal(toRelativeRendererPath('Z:\\foo', 'Z:\\foo\\index.ts', 'win32'), 'index.ts')

  // Extended UNC (\\?\UNC\...) and standard UNC (\\Server\Share / //server/share) interoperability.
  assert.equal(
    toRelativeRendererPath(
      '\\\\FileServer\\Share\\Repo',
      '\\\\?\\UNC\\fileserver\\share\\repo\\src\\Main.ts',
      'win32'
    ),
    'src/Main.ts'
  )
  assert.equal(
    toRelativeRendererPath(
      '\\\\?\\UNC\\fileserver\\share\\repo',
      '//FileServer/Share/Repo/docs/Guide.md',
      'win32'
    ),
    'docs/Guide.md'
  )
  assert.equal(
    toRelativeRendererPath(
      '\\\\FileServer\\Share\\Repo',
      '\\\\FileServer\\Share\\Repo2\\src\\Main.ts',
      'win32'
    ),
    null
  )

  // Drive root handling (Z:\ and Z:) + extended drive prefix.
  assert.equal(toRelativeRendererPath('Z:\\', 'z:\\dir\\File.ts', 'win32'), 'dir/File.ts')
  assert.equal(toRelativeRendererPath('Z:', 'Z:\\README.md', 'win32'), 'README.md')
  assert.equal(
    toRelativeRendererPath('\\\\?\\Z:\\Workspace', 'Z:\\workspace\\lib\\util.ts', 'win32'),
    'lib/util.ts'
  )

  // Exact root match and empty inputs -> null.
  assert.equal(toRelativeRendererPath('Z:\\Workspace\\Project', 'z:/workspace/project', 'win32'), null)
  assert.equal(toRelativeRendererPath('Z:\\Workspace\\Project', 'Z:\\Workspace\\Project\\', 'win32'), null)
  assert.equal(toRelativeRendererPath('Z:\\', 'z:/', 'win32'), null)
  assert.equal(toRelativeRendererPath('', 'Z:\\a.ts', 'win32'), null)
  assert.equal(toRelativeRendererPath('Z:\\', '', 'win32'), null)

  // POSIX case-sensitive matching and strict boundary safety.
  assert.equal(toRelativeRendererPath('/workspace/Project', '/workspace/project/src/app.ts', 'linux'), null)
  assert.equal(toRelativeRendererPath('/workspace/foo', '/workspace/foobar/index.ts', 'linux'), null)
  assert.equal(toRelativeRendererPath('/workspace/foo', '/workspace/foo', 'linux'), null)
  assert.equal(toRelativeRendererPath('/workspace/foo', '/workspace/foo/src/Index.ts', 'linux'), 'src/Index.ts')
  assert.equal(toRelativeRendererPath('/', '/etc/hosts', 'linux'), 'etc/hosts')
  assert.equal(toRelativeRendererPath('/', '/', 'linux'), null)
})
