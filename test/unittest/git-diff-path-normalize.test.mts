/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeComparableGitPath,
  normalizeInvalidationPath
} from '../../src/components/GitDiffViewer/gitDiffPathNormalize.ts'

test('GDPN-U-01 normalizeInvalidationPath preserves UNC leading // and strips extended prefixes', () => {
  assert.equal(
    normalizeInvalidationPath('\\\\fileserver\\share\\repo\\', 'win32'),
    '//fileserver/share/repo'
  )
  assert.equal(
    normalizeInvalidationPath('//fileserver/share//sub///repo/', 'win32'),
    '//fileserver/share/sub/repo'
  )
  assert.equal(
    normalizeInvalidationPath('\\\\?\\UNC\\FILESERVER\\Share\\Repo', 'win32'),
    '//fileserver/share/repo'
  )
  assert.equal(
    normalizeInvalidationPath('//?/UNC/fileserver/share/repo/', 'win32'),
    '//fileserver/share/repo'
  )
  // UNC path must stay distinct from a POSIX single-slash path.
  assert.notEqual(
    normalizeInvalidationPath('\\\\fileserver\\share\\repo', 'win32'),
    normalizeInvalidationPath('/fileserver/share/repo', 'win32')
  )
})

test('GDPN-U-02 normalizeInvalidationPath preserves local drive, macOS /private, and POSIX paths', () => {
  assert.equal(normalizeInvalidationPath('C:\\Work\\Repo\\', 'win32'), 'c:/work/repo')
  assert.equal(normalizeInvalidationPath('\\\\?\\C:\\Work\\Repo', 'win32'), 'c:/work/repo')
  assert.equal(normalizeInvalidationPath('/private/var/folders/T//repo/', 'darwin'), '/var/folders/T/repo')
  assert.equal(normalizeInvalidationPath('/home/Dev/Repo/', 'linux'), '/home/Dev/Repo')
  assert.equal(normalizeInvalidationPath('/', 'linux'), '/')
})

test('GDPN-U-03 normalizeComparableGitPath matches UNC navigation targets across spellings and case', () => {
  const fromBackslash = normalizeComparableGitPath('\\\\FILESERVER\\Share\\Repo\\src\\App.tsx', 'win32')
  const fromForward = normalizeComparableGitPath('//fileserver/share//repo/src/app.tsx', 'win32')
  const fromExtended = normalizeComparableGitPath('\\\\?\\UNC\\fileserver\\share\\repo\\src\\App.tsx', 'win32')

  assert.equal(fromBackslash, '//fileserver/share/repo/src/app.tsx')
  assert.equal(fromForward, fromBackslash)
  assert.equal(fromExtended, fromBackslash)

  // Non-Windows preserves case while collapsing interior duplicate slashes.
  assert.equal(
    normalizeComparableGitPath('/Users/Dev//Repo/src/App.tsx', 'darwin'),
    '/Users/Dev/Repo/src/App.tsx'
  )
})
