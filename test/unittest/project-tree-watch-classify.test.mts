/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BoundedKeyedTaskQueue,
  parcelEventAction,
  shouldSkipKnownFileUpdate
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
