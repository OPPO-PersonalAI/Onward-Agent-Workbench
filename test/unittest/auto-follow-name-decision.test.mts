/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  areAutoFollowRepoRootsEquivalent,
  decideTaskNameAutoFollow,
  normalizeAutoFollowBranchLabel,
  normalizeAutoFollowRepoRoot,
  type TaskNameAutoFollowInput
} from '../../src/components/TerminalGrid/auto-follow-name.ts'

// Locks the auto-follow keep / clear / adopt decision table AND the boot-time
// hydration barrier. Pairs with terminal-manual-name-roundtrip.test.mts: that
// test proves the marker survives persistence; this one proves the marker (and
// the barrier) actually protect the user's customName from clobber.

function input(over: Partial<TaskNameAutoFollowInput> = {}): TaskNameAutoFollowInput {
  return {
    autoFollowEnabled: true,
    terminalVisible: true,
    currentCustomName: null,
    currentManualRepoRoot: null,
    newRepoRoot: '/repo',
    newBranch: 'main',
    isInitialPass: false,
    ...over
  }
}

test('auto-follow disabled → skip, never renames', () => {
  const d = decideTaskNameAutoFollow(input({ autoFollowEnabled: false }))
  assert.equal(d.source, 'skipped-disabled')
  assert.equal(d.rename, false)
})

test('terminal not visible → skip, never renames', () => {
  const d = decideTaskNameAutoFollow(input({ terminalVisible: false }))
  assert.equal(d.source, 'not-visible')
  assert.equal(d.rename, false)
})

test('(a) manual override in same repo → KEEP the user name even on a branch change (THE fix)', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'my-feature',
    currentManualRepoRoot: '/repo',
    newRepoRoot: '/repo',
    newBranch: 'some-other-branch'
  }))
  assert.equal(d.source, 'manual')
  assert.equal(d.rename, false, 'a manually-renamed Task must not be auto-renamed')
})

test('(b) manual override but cwd moved to a different repo → adopt new branch + clear override', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'my-feature',
    currentManualRepoRoot: '/repo/old',
    newRepoRoot: '/repo/new',
    newBranch: 'develop'
  }))
  assert.equal(d.source, 'cleared-by-repo-switch')
  assert.equal(d.rename, true)
  assert.equal(d.clearedManualOverride, true)
  assert.equal(d.branch, 'develop')
})

test('(b2) HYDRATION BARRIER: first pass must NOT overwrite a loaded name even with a null marker', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'loaded-from-disk',
    currentManualRepoRoot: null, // marker transiently null (e.g. stamped before repoRoot resolved)
    newRepoRoot: '/repo',
    newBranch: 'main',
    isInitialPass: true
  }))
  assert.equal(d.source, 'skipped-initial-hydration')
  assert.equal(d.rename, false)
})

test('hydration barrier does NOT block a fresh, unnamed Task (auto-follow still names it on first sync)', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: null,
    currentManualRepoRoot: null,
    newBranch: 'main',
    isInitialPass: true
  }))
  assert.equal(d.source, 'auto-branch')
  assert.equal(d.rename, true)
  assert.equal(d.branch, 'main')
})

test('(c) after the initial pass, a no-marker Task tracks the branch normally', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'old-branch',
    currentManualRepoRoot: null,
    newBranch: 'new-branch',
    isInitialPass: false
  }))
  assert.equal(d.source, 'auto-branch')
  assert.equal(d.rename, true)
  assert.equal(d.branch, 'new-branch')
})

test('branch already equals customName → no-change, no rename', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'main',
    currentManualRepoRoot: null,
    newBranch: 'main',
    isInitialPass: false
  }))
  assert.equal(d.source, 'no-change')
  assert.equal(d.rename, false)
})

test('null branch (non-repo cwd) never clobbers an existing name', () => {
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'kept',
    currentManualRepoRoot: null,
    newRepoRoot: null,
    newBranch: null,
    isInitialPass: false
  }))
  assert.equal(d.rename, false)
  assert.equal(d.source, 'no-change')
})

test('barrier only fires on the FIRST pass: a later real branch switch is honoured', () => {
  // Same inputs as the barrier test but isInitialPass=false → adopts the branch.
  const d = decideTaskNameAutoFollow(input({
    currentCustomName: 'loaded-from-disk',
    currentManualRepoRoot: null,
    newBranch: 'feature-x',
    isInitialPass: false
  }))
  assert.equal(d.source, 'auto-branch')
  assert.equal(d.rename, true)
})

test('Bug 3: normalizeAutoFollowRepoRoot and areAutoFollowRepoRootsEquivalent bridge Windows UNC and mapped drives safely', () => {
  // Normalization: slashes, trailing slash, case on Windows, extended-length and Git %(prefix)/
  assert.equal(normalizeAutoFollowRepoRoot('Z:\\Code\\Project\\Apps\\'), 'z:/code/project/apps')
  assert.equal(normalizeAutoFollowRepoRoot('\\\\?\\Z:\\Code\\Project\\Apps'), 'z:/code/project/apps')
  assert.equal(normalizeAutoFollowRepoRoot('\\\\FileServer\\Share\\Code\\Apps\\'), '//fileserver/share/code/apps')
  assert.equal(normalizeAutoFollowRepoRoot('\\\\?\\UNC\\FileServer\\Share\\Code\\Apps'), '//fileserver/share/code/apps')
  assert.equal(normalizeAutoFollowRepoRoot('%(prefix)///FileServer/Share/Code/Apps/'), '//fileserver/share/code/apps')
  assert.equal(normalizeAutoFollowRepoRoot('/Users/Dev/Repo/'), '/Users/Dev/Repo')
  assert.equal(normalizeAutoFollowRepoRoot('/'), '/')
  assert.equal(normalizeAutoFollowRepoRoot('   '), null)

  // Same-form Windows case + slash differences match
  assert.equal(
    areAutoFollowRepoRootsEquivalent('Z:\\Code\\Vendor\\Apps\\', 'z:/code/vendor/apps'),
    true
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('\\\\FileServer\\Share\\Code\\Apps', '//fileserver/share/code/apps/'),
    true
  )

  // Persisted UNC `manualNameRepoRoot` vs mapped-drive `discoverGitRepoFs` `repoRoot` (both directions)
  assert.equal(
    areAutoFollowRepoRootsEquivalent('//fileserver/share/code/project/vendor/apps', 'Z:/code/project/vendor/apps'),
    true
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('Z:\\code\\project\\vendor\\apps', '\\\\FileServer\\Share\\Code\\Project\\Vendor\\Apps'),
    true
  )
  // Subfolder-mounted share (`Z:` mapped to `\\fileserver\share\workspace`) with >=2 segments
  assert.equal(
    areAutoFollowRepoRootsEquivalent('//fileserver/share/workspace/vendor/apps', 'Z:/vendor/apps'),
    true
  )

  // Must NOT over-match unrelated repositories!
  assert.equal(
    areAutoFollowRepoRootsEquivalent('//fileserver/share/code/project/vendor/apps', 'Z:/code/project/vendor/frameworks'),
    false
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('//fileserver/share/team/nested/apps', 'C:/apps'),
    false
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('C:/workspace/apps', 'D:/workspace/apps'),
    false
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('//host-a/share/apps', '//host-b/share/apps'),
    false
  )
  assert.equal(
    areAutoFollowRepoRootsEquivalent('/Users/dev/apps', 'Z:/Users/dev/apps'),
    false
  )
  // POSIX paths remain case-sensitive and collapse leading `//` when platform is non-win32
  assert.equal(
    areAutoFollowRepoRootsEquivalent('/repos/Apps', '/repos/apps'),
    false
  )
  assert.equal(normalizeAutoFollowRepoRoot('//tmp/MyRepo/', 'darwin'), '/tmp/MyRepo')
  assert.equal(normalizeAutoFollowRepoRoot('//tmp/MyRepo/', 'linux'), '/tmp/MyRepo')
  assert.equal(normalizeAutoFollowRepoRoot('//fileserver/Share/Repo/', 'win32'), '//fileserver/share/repo')

  // End-to-end auto-follow decision preserves manual rename across UNC ↔ mapped-drive upgrade
  const keptOnUpgrade = decideTaskNameAutoFollow(input({
    currentCustomName: 'my-pinned-pane',
    currentManualRepoRoot: '//fileserver/share/code/project/vendor/apps',
    newRepoRoot: 'Z:/code/project/vendor/apps',
    newBranch: 'feature-long-branch-name'
  }))
  assert.equal(keptOnUpgrade.source, 'manual')
  assert.equal(keptOnUpgrade.rename, false)
  assert.equal(keptOnUpgrade.clearedManualOverride, false)

  // Switching to a genuinely different repo still clears the UNC manual override
  const clearedOnRealSwitch = decideTaskNameAutoFollow(input({
    currentCustomName: 'my-pinned-pane',
    currentManualRepoRoot: '//fileserver/share/code/project/vendor/apps',
    newRepoRoot: 'Z:/code/project/vendor/frameworks',
    newBranch: 'feature-long-branch-name'
  }))
  assert.equal(clearedOnRealSwitch.source, 'cleared-by-repo-switch')
  assert.equal(clearedOnRealSwitch.rename, true)
  assert.equal(clearedOnRealSwitch.clearedManualOverride, true)
})

test('P0-8d: normalizeAutoFollowBranchLabel prevents detached@ vs bare-SHA auto-follow drift', () => {
  assert.equal(normalizeAutoFollowBranchLabel('detached@a1b2c3d'), 'a1b2c3d')
  assert.equal(normalizeAutoFollowBranchLabel('DETACHED@ABCDEF1234'), 'ABCDEF1234')
  assert.equal(normalizeAutoFollowBranchLabel('a1b2c3d'), 'a1b2c3d')
  assert.equal(normalizeAutoFollowBranchLabel('main'), 'main')
  assert.equal(normalizeAutoFollowBranchLabel('  '), null)

  // Existing tab named `detached@a1b2c3d` receiving bare `a1b2c3d` (with isDetached: true) -> no drift.
  const noDrift = decideTaskNameAutoFollow(input({
    currentCustomName: 'detached@a1b2c3d',
    newBranch: 'a1b2c3d',
    isDetached: true
  }))
  assert.equal(noDrift.rename, false)
  assert.equal(noDrift.source, 'no-change')

  // Fresh unnamed tab on detached HEAD adopts the canonical short SHA (never `detached@` prefix).
  const adopted = decideTaskNameAutoFollow(input({
    currentCustomName: null,
    newBranch: 'detached@9f8e7d6',
    isDetached: true
  }))
  assert.equal(adopted.rename, true)
  assert.equal(adopted.branch, '9f8e7d6')
})
