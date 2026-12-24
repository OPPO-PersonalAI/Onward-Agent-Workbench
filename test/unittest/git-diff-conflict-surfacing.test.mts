/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-diff-conflict-surfacing.test.mts
 *
 * Locks that active merge/rebase/cherry-pick unmerged conflict entries
 * (`UU`, `AA`, `DD`, `DU`, `UD`, `AU`, `UA`) are never dropped when
 * `getSingleRepoDiff` groups and orders files or when parent-repo submodule
 * noise filtering runs.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  assembleSingleRepoDiffFiles,
  shouldKeepSubmoduleEntry
} from '../../electron/main/git-diff-outcome.ts'
import { assembleParsedStatus } from '../../electron/main/git-fast-status-engine.ts'
import { parseStatusPorcelainV2Z } from '../../electron/main/git-porcelain-parse.ts'
import type { GitFileStatus } from '../../electron/main/git-utils.ts'
import { buildOpenSkeletonEntries } from '../../src/components/GitDiffViewer/openSkeletonEntries.ts'

const ZERO_OID = '0'.repeat(40)
const BASE_OID = '1'.repeat(40)
const OURS_OID = '2'.repeat(40)
const THEIRS_OID = '3'.repeat(40)

function unmergedLine(xy: string, filename: string, sub = 'N...'): string {
  const m1 = xy === 'AA' ? '000000' : '100644'
  const m2 = xy === 'DD' || xy === 'DU' ? '000000' : '100644'
  const m3 = xy === 'DD' || xy === 'UD' ? '000000' : '100644'
  const mW = xy === 'DD' ? '000000' : '100644'
  const h1 = xy === 'AA' ? ZERO_OID : BASE_OID
  const h2 = xy === 'DD' || xy === 'DU' ? ZERO_OID : OURS_OID
  const h3 = xy === 'DD' || xy === 'UD' ? ZERO_OID : THEIRS_OID
  return `u ${xy} ${sub} ${m1} ${m2} ${m3} ${mW} ${h1} ${h2} ${h3} ${filename}\0`
}

test('assembleSingleRepoDiffFiles preserves conflict-only repos (UU, AA, DD) instead of returning empty files', () => {
  const raw = [
    '# branch.oid ' + OURS_OID + '\n# branch.head main\n\0',
    unmergedLine('UU', 'src/conflict-uu.ts'),
    unmergedLine('AA', 'src/conflict-aa.ts'),
    unmergedLine('DD', 'src/conflict-dd.ts')
  ].join('')

  const parsed = parseStatusPorcelainV2Z(raw, '/repo')
  assert.equal(parsed.files.length, 3)

  const assembled = assembleSingleRepoDiffFiles({
    parsedFiles: parsed.files,
    repoRoot: '/repo',
    repoLabel: 'repo'
  })

  assert.equal(assembled.length, 3)
  assert.deepEqual(
    assembled.map((f) => [f.filename, f.changeType, f.status, f.resourceGroup, f.originalRef, f.modifiedRef]),
    [
      ['src/conflict-uu.ts', 'conflict', '!', 'merge', null, 'workingTree'],
      ['src/conflict-aa.ts', 'conflict', '!', 'merge', null, 'workingTree'],
      ['src/conflict-dd.ts', 'conflict', '!', 'merge', null, 'workingTree']
    ]
  )
  for (const file of assembled) {
    assert.equal(file.repoRoot, '/repo')
    assert.equal(file.repoLabel, 'repo')
  }
})

test('assembleSingleRepoDiffFiles places conflict entries first ahead of unstaged, staged, and untracked', () => {
  const raw = [
    '# branch.oid ' + OURS_OID + '\n# branch.head main\n\0',
    '? z-untracked.txt\0',
    `1 A. N... 000000 100644 100644 ${ZERO_OID} ${OURS_OID} a-staged.ts\0`,
    `1 .M N... 100644 100644 100644 ${BASE_OID} ${BASE_OID} b-unstaged.ts\0`,
    unmergedLine('UU', 'c-conflict-uu.ts'),
    `1 MM N... 100644 100644 100644 ${BASE_OID} ${OURS_OID} d-both.ts\0`,
    unmergedLine('AA', 'e-conflict-aa.ts'),
    unmergedLine('DD', 'f-conflict-dd.ts'),
    unmergedLine('DU', 'g-conflict-du.ts'),
    unmergedLine('UD', 'h-conflict-ud.ts'),
    unmergedLine('AU', 'i-conflict-au.ts'),
    unmergedLine('UA', 'j-conflict-ua.ts')
  ].join('')

  const parsed = parseStatusPorcelainV2Z(raw, '/workspace/app')
  const unstagedSeen: string[] = []
  const stagedSeen: string[] = []

  const assembled = assembleSingleRepoDiffFiles({
    parsedFiles: parsed.files,
    repoRoot: '/workspace/app',
    repoLabel: 'app',
    attachUnstagedStats: (files) => {
      unstagedSeen.push(...files.map((f) => f.filename))
      return files.map((f) => ({ ...f, additions: 7, deletions: 2 }))
    },
    attachStagedStats: (files) => {
      stagedSeen.push(...files.map((f) => f.filename))
      return files.map((f) => ({ ...f, additions: 11, deletions: 3 }))
    }
  })

  assert.deepEqual(
    assembled.map((f) => `${f.changeType}:${f.filename}`),
    [
      'conflict:c-conflict-uu.ts',
      'conflict:e-conflict-aa.ts',
      'conflict:f-conflict-dd.ts',
      'conflict:g-conflict-du.ts',
      'conflict:h-conflict-ud.ts',
      'conflict:i-conflict-au.ts',
      'conflict:j-conflict-ua.ts',
      'unstaged:b-unstaged.ts',
      'unstaged:d-both.ts',
      'staged:a-staged.ts',
      'staged:d-both.ts',
      'untracked:z-untracked.txt'
    ]
  )

  // Only unstaged and staged buckets receive numstat callbacks; conflicts stay 0/0.
  assert.deepEqual(unstagedSeen, ['b-unstaged.ts', 'd-both.ts'])
  assert.deepEqual(stagedSeen, ['a-staged.ts', 'd-both.ts'])
  for (const conflict of assembled.filter((f) => f.changeType === 'conflict')) {
    assert.equal(conflict.additions, 0)
    assert.equal(conflict.deletions, 0)
  }
  assert.equal(assembled.find((f) => f.filename === 'b-unstaged.ts')?.additions, 7)
  assert.equal(assembled.find((f) => f.filename === 'a-staged.ts')?.additions, 11)
})

test('shouldKeepSubmoduleEntry preserves unmerged submodule conflicts even when commitChanged is false', () => {
  const baseSubmodule = (overrides: Partial<GitFileStatus>): GitFileStatus => ({
    filename: 'modules/sub',
    status: 'M',
    additions: 0,
    deletions: 0,
    changeType: 'unstaged',
    resourceGroup: 'workingTree',
    originalRef: 'index',
    modifiedRef: 'workingTree',
    isSubmoduleEntry: true,
    submoduleFlags: {
      commitChanged: false,
      workTreeModified: false,
      untrackedContent: false
    },
    ...overrides
  })

  // Unmerged submodule conflicts MUST always survive parent-repo filtering.
  assert.equal(
    shouldKeepSubmoduleEntry(
      baseSubmodule({
        status: '!',
        changeType: 'conflict',
        resourceGroup: 'merge',
        originalRef: null,
        submoduleFlags: { commitChanged: false, workTreeModified: false, untrackedContent: false }
      })
    ),
    true
  )
  assert.equal(
    shouldKeepSubmoduleEntry(
      baseSubmodule({
        status: '!',
        changeType: 'conflict',
        resourceGroup: 'merge',
        originalRef: null,
        submoduleFlags: { commitChanged: false, workTreeModified: true, untrackedContent: true }
      })
    ),
    true
  )

  // Staged parent gitlink changes and commit-pointer changes are kept.
  assert.equal(shouldKeepSubmoduleEntry(baseSubmodule({ changeType: 'staged' })), true)
  assert.equal(
    shouldKeepSubmoduleEntry(
      baseSubmodule({
        changeType: 'unstaged',
        submoduleFlags: { commitChanged: true, workTreeModified: false, untrackedContent: false }
      })
    ),
    true
  )

  // Internal-only submodule worktree/untracked dirtiness is still filtered out.
  assert.equal(
    shouldKeepSubmoduleEntry(
      baseSubmodule({
        changeType: 'unstaged',
        submoduleFlags: { commitChanged: false, workTreeModified: true, untrackedContent: false }
      })
    ),
    false
  )
  assert.equal(
    shouldKeepSubmoduleEntry(
      baseSubmodule({
        changeType: 'unstaged',
        submoduleFlags: { commitChanged: false, workTreeModified: false, untrackedContent: true }
      })
    ),
    false
  )

  // Non-submodule entries are always kept.
  assert.equal(shouldKeepSubmoduleEntry({ isSubmoduleEntry: false, changeType: 'unstaged' }), true)
  assert.equal(shouldKeepSubmoduleEntry({ changeType: 'conflict' }), true)
})

test('downstream mirror helpers (assembleParsedStatus & buildOpenSkeletonEntries) preserve conflict entries', () => {
  const raw = [
    '# branch.oid ' + OURS_OID + '\n# branch.head main\n\0',
    unmergedLine('UU', 'conflict-uu.ts'),
    unmergedLine('AA', 'conflict-aa.ts'),
    unmergedLine('DD', 'conflict-dd.ts'),
    '? extra.txt\0'
  ].join('')

  const parsed = parseStatusPorcelainV2Z(raw, '/repo')
  const conflicts = parsed.files.filter((f) => f.changeType === 'conflict')
  const untracked = parsed.files.filter((f) => f.changeType === 'untracked')

  const reassembled = assembleParsedStatus({
    repoRoot: '/repo',
    branch: 'main',
    porcelainBranchOid: OURS_OID,
    ahead: undefined,
    behind: undefined,
    stagedFiles: [],
    conflictFiles: conflicts,
    unstagedMap: new Map(),
    untrackedFiles: untracked
  })

  assert.deepEqual(
    reassembled.files.filter((f) => f.changeType === 'conflict').map((f) => f.filename),
    ['conflict-aa.ts', 'conflict-dd.ts', 'conflict-uu.ts']
  )

  const skeleton = buildOpenSkeletonEntries(reassembled.files)
  assert.deepEqual(
    skeleton.filter((e) => e.changeType === 'conflict').map((e) => [e.key, e.status]),
    [
      ['conflict::conflict-aa.ts', '!'],
      ['conflict::conflict-dd.ts', '!'],
      ['conflict::conflict-uu.ts', '!']
    ]
  )
})
