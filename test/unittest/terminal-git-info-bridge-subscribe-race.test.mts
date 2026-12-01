/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-git-info-bridge-subscribe-race.test.mts
 *
 * Locks the cold-start subscribe race fix in TerminalGitInfoBridge:
 * during `await getTerminalCwd()`, a concurrent `main-probe` / OSC cwd-change
 * callback can already attach the entry. Resuming subscribe() must skip the
 * duplicate attach instead of leaking +1 internalRefCount.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decideBridgeAttachGuard,
  decideBridgePostProbeAttach
} from '../../electron/main/terminal-git-info-helpers.ts'

test('TGB-U01: post-probe skips attach when concurrent cwd-change already attached same cwd', () => {
  const decision = decideBridgePostProbeAttach({
    disposed: false,
    entryStillCurrent: true,
    existingSubscribedCwd: '/repo/a',
    probedCwd: '/repo/a'
  })
  assert.deepEqual(decision, { action: 'skip-already-attached', existingCwd: '/repo/a' })
})

test('TGB-U02: post-probe skips attach when concurrent cwd-change already moved to a newer cwd', () => {
  const decision = decideBridgePostProbeAttach({
    disposed: false,
    entryStillCurrent: true,
    existingSubscribedCwd: '/repo/newer',
    probedCwd: '/repo/older'
  })
  assert.deepEqual(decision, { action: 'skip-already-attached', existingCwd: '/repo/newer' })
})

test('TGB-U03: post-probe aborts when bridge disposed or entry was replaced/removed', () => {
  assert.deepEqual(
    decideBridgePostProbeAttach({
      disposed: true,
      entryStillCurrent: true,
      existingSubscribedCwd: null,
      probedCwd: '/repo/a'
    }),
    { action: 'abort-stale' }
  )
  assert.deepEqual(
    decideBridgePostProbeAttach({
      disposed: false,
      entryStillCurrent: false,
      existingSubscribedCwd: null,
      probedCwd: '/repo/a'
    }),
    { action: 'abort-stale' }
  )
})

test('TGB-U04: post-probe attaches once when no prior subscription exists, or emits empty on null cwd', () => {
  assert.deepEqual(
    decideBridgePostProbeAttach({
      disposed: false,
      entryStillCurrent: true,
      existingSubscribedCwd: null,
      probedCwd: '/repo/a'
    }),
    { action: 'attach', cwd: '/repo/a' }
  )
  assert.deepEqual(
    decideBridgePostProbeAttach({
      disposed: false,
      entryStillCurrent: true,
      existingSubscribedCwd: null,
      probedCwd: null
    }),
    { action: 'emit-empty' }
  )
})

test('TGB-U05: attachMirror structural guard enforces at most +1 refCount per entry', () => {
  assert.deepEqual(decideBridgeAttachGuard(null, '/repo/a'), { action: 'attach' })
  assert.deepEqual(decideBridgeAttachGuard('/repo/a', '/repo/a'), { action: 'skip-duplicate' })
  assert.deepEqual(decideBridgeAttachGuard('/repo/a', '/repo/b'), { action: 'detach-then-attach' })
})
