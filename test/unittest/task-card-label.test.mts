/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { formatCompactTaskCwd, getTaskCardLabel, resolveTaskBranchBadge } from '../../src/utils/task-card-label.ts'

test('TCL-U01: a named Task keeps its position number and trimmed custom name', () => {
  assert.deepEqual(
    getTaskCardLabel({ title: 'Task 3: api-server', customName: '  api-server ' }, 2),
    { position: 3, name: 'api-server', title: 'Task 3: api-server' }
  )
})

test('TCL-U02: a Task without a usable custom name reports name null', () => {
  for (const customName of [null, undefined, '', '   ']) {
    const label = getTaskCardLabel({ title: 'Task 7', customName }, 6)
    assert.equal(label.position, 7)
    assert.equal(label.name, null, `customName ${JSON.stringify(customName)}`)
    assert.equal(label.title, 'Task 7')
  }
})

test('TCL-U03: a missing or blank title falls back to "Task N" for tooltips', () => {
  assert.equal(getTaskCardLabel({ title: '', customName: 'docs' }, 0).title, 'Task 1')
  assert.equal(getTaskCardLabel({ title: '  ', customName: null }, 4).title, 'Task 5')
  assert.equal(getTaskCardLabel({ customName: null }, 1).title, 'Task 2')
})

test('TCL-U04: non-Latin names pass through unchanged', () => {
  const label = getTaskCardLabel({ title: 'Task 6: 前端重构', customName: '前端重构' }, 5)
  assert.equal(label.name, '前端重构')
  assert.equal(label.position, 6)
})

test('TCL-U05: the position is always a 1-based integer', () => {
  assert.equal(getTaskCardLabel({ title: 'x' }, 0).position, 1)
  assert.equal(getTaskCardLabel({ title: 'x' }, 7.9).position, 8)
  assert.equal(getTaskCardLabel({ title: 'x' }, -3).position, 1)
})

test('TCL-U06: formatCompactTaskCwd collapses macOS and Linux home directories to ~', () => {
  assert.equal(formatCompactTaskCwd('/Users/alice/Projects/app'), '~/Projects/app')
  assert.equal(formatCompactTaskCwd('/Users/alice/Projects/app/'), '~/Projects/app')
  assert.equal(formatCompactTaskCwd('/Users/alice'), '~')
  assert.equal(formatCompactTaskCwd('/Users/alice/'), '~')
  assert.equal(formatCompactTaskCwd('/home/bob/work/repo'), '~/work/repo')
  assert.equal(formatCompactTaskCwd('/home/bob'), '~')
})

test('TCL-U07: formatCompactTaskCwd collapses Windows user profile directories to ~', () => {
  assert.equal(formatCompactTaskCwd('C:\\Users\\alice\\Projects\\app'), '~/Projects/app')
  assert.equal(formatCompactTaskCwd('D:/Users/bob/src/service/'), '~/src/service')
  assert.equal(formatCompactTaskCwd('C:\\Users\\alice'), '~')
  assert.equal(formatCompactTaskCwd('C:\\Users\\alice\\'), '~')
})

test('TCL-U08: formatCompactTaskCwd preserves non-home and root paths cleanly', () => {
  assert.equal(formatCompactTaskCwd('/opt/services/api/'), '/opt/services/api')
  assert.equal(formatCompactTaskCwd('/'), '/')
  assert.equal(formatCompactTaskCwd('C:\\'), 'C:\\')
  assert.equal(formatCompactTaskCwd('D:\\workspace\\repo\\'), 'D:\\workspace\\repo')
})

test('TCL-U09: formatCompactTaskCwd returns null for empty or missing inputs', () => {
  assert.equal(formatCompactTaskCwd(null), null)
  assert.equal(formatCompactTaskCwd(undefined), null)
  assert.equal(formatCompactTaskCwd(''), null)
  assert.equal(formatCompactTaskCwd('   '), null)
})

test('TCL-U10: resolveTaskBranchBadge suppresses duplicate branch when it matches the Task name', () => {
  assert.equal(resolveTaskBranchBadge('main', 'main'), null)
  assert.equal(resolveTaskBranchBadge(' master ', 'master'), null)
  assert.equal(resolveTaskBranchBadge('feat/bottom-dock', ' feat/bottom-dock '), null)
})

test('TCL-U11: resolveTaskBranchBadge shows branch when Task is unnamed or has a different custom name', () => {
  assert.equal(resolveTaskBranchBadge(null, 'main'), 'main')
  assert.equal(resolveTaskBranchBadge(undefined, 'master'), 'master')
  assert.equal(resolveTaskBranchBadge('  ', 'develop'), 'develop')
  assert.equal(resolveTaskBranchBadge('api-server', 'fix/auth-retry'), 'fix/auth-retry')
  assert.equal(resolveTaskBranchBadge('Main', 'main'), 'main')
})

test('TCL-U12: resolveTaskBranchBadge returns null when branch is absent or blank', () => {
  assert.equal(resolveTaskBranchBadge('api-server', null), null)
  assert.equal(resolveTaskBranchBadge('api-server', undefined), null)
  assert.equal(resolveTaskBranchBadge('api-server', ''), null)
  assert.equal(resolveTaskBranchBadge(null, '   '), null)
})
