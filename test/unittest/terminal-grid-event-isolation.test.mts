/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-grid-event-isolation.test.mts
 *
 * Locks per-tab terminal event isolation in TerminalGrid so global OSC cwd and
 * git-info broadcasts from foreign tabs never leak into another tab's desired
 * mirror subscription set.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildDesiredMirrorSubscriptions,
  shouldAcceptTabTerminalEvent,
  shouldBlurCoveredFocusedTerminal
} from '../../src/components/TerminalGrid/terminal-grid-event-filter.ts'

const norm = (raw: string): string => raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

test('TGI-U01: shouldAcceptTabTerminalEvent accepts only owned terminal IDs', () => {
  const owned = ['term-tab1-0', 'term-tab1-1']
  assert.equal(shouldAcceptTabTerminalEvent(owned, 'term-tab1-0'), true)
  assert.equal(shouldAcceptTabTerminalEvent(owned, 'term-tab1-1'), true)
  assert.equal(shouldAcceptTabTerminalEvent(owned, 'term-tab2-0'), false)
  assert.equal(shouldAcceptTabTerminalEvent(owned, ''), false)
  assert.equal(shouldAcceptTabTerminalEvent(owned, null), false)
  assert.equal(shouldAcceptTabTerminalEvent(owned, undefined), false)
})

test('TGI-U02: buildDesiredMirrorSubscriptions ignores foreign/closed tab entries even if present in maps', () => {
  const owned = ['term-tab1-0']
  const terminalInfos = {
    'term-tab1-0': { cwd: '/work/repo-a' },
    'term-closed-tab-0': { cwd: '/work/leaked-repo-b' }
  }
  const oscDetectedCwds = {
    'term-tab1-0': '/work/repo-a',
    'term-closed-tab-1': '/work/leaked-repo-c'
  }
  const desired = buildDesiredMirrorSubscriptions(owned, terminalInfos, oscDetectedCwds, norm)
  assert.deepEqual(Array.from(desired.keys()), ['/work/repo-a'])
  assert.equal(desired.get('/work/repo-a'), '/work/repo-a')
})

test('TGI-U03: buildDesiredMirrorSubscriptions deduplicates normalized keys and keeps both info and OSC forms when distinct', () => {
  const owned = ['term-tab1-0', 'term-tab1-1']
  const terminalInfos = {
    'term-tab1-0': { cwd: '/Work/Repo-A/' },
    'term-tab1-1': { cwd: '/work/repo-b' }
  }
  const oscDetectedCwds = {
    'term-tab1-0': '/work/repo-a',
    'term-tab1-1': '/work/repo-c'
  }
  const desired = buildDesiredMirrorSubscriptions(owned, terminalInfos, oscDetectedCwds, norm)
  assert.deepEqual(Array.from(desired.keys()).sort(), ['/work/repo-a', '/work/repo-b', '/work/repo-c'])
  // First raw form wins for the deduplicated key.
  assert.equal(desired.get('/work/repo-a'), '/Work/Repo-A/')
})

test('TGI-U04: closing all terminals in a tab yields an empty desired set', () => {
  const desired = buildDesiredMirrorSubscriptions(
    [],
    { 'term-1': { cwd: '/work/repo-a' } },
    { 'term-1': '/work/repo-a' },
    norm
  )
  assert.equal(desired.size, 0)
})

test('TGI-U05: shouldBlurCoveredFocusedTerminal blurs an owned focused terminal when covered by subpage, rearrange, or hidden tab', () => {
  const owned = ['term-tab1-0', 'term-tab1-1']
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: 'term-tab1-0',
      ownedTerminalIds: owned,
      rearrangeActive: false,
      globalOverlayActive: true,
      hidden: false
    }),
    true
  )
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: 'term-tab1-1',
      ownedTerminalIds: owned,
      rearrangeActive: true,
      globalOverlayActive: false,
      hidden: false
    }),
    true
  )
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: 'term-tab1-0',
      ownedTerminalIds: owned,
      rearrangeActive: false,
      globalOverlayActive: false,
      hidden: true
    }),
    true
  )
})

test('TGI-U06: shouldBlurCoveredFocusedTerminal never blurs visible uncovered terminals or foreign-tab terminals', () => {
  const owned = ['term-tab1-0']
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: 'term-tab1-0',
      ownedTerminalIds: owned,
      rearrangeActive: false,
      globalOverlayActive: false,
      hidden: false
    }),
    false
  )
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: 'term-tab2-0',
      ownedTerminalIds: owned,
      rearrangeActive: false,
      globalOverlayActive: true,
      hidden: true
    }),
    false
  )
  assert.equal(
    shouldBlurCoveredFocusedTerminal({
      focusedTerminalId: null,
      ownedTerminalIds: owned,
      rearrangeActive: true,
      globalOverlayActive: true,
      hidden: true
    }),
    false
  )
})
