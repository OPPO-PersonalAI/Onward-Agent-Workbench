/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-autofetch-probes.test.mts
 *
 * Locks P1-1 read-only probe hardening for `git-autofetch-manager.ts`:
 *   - Read-only `config --get remote.origin.url` and `rev-parse --git-path
 *     objects/pack` retry ONCE with hardened read-only `safe.directory` on
 *     dubious ownership.
 *   - Dubious-ownership, timeout, and exit-128 failures return
 *     `cacheable: false` so `remoteSchemeCache` is NEVER poisoned with `'none'`.
 *   - Clean exit-1 (unset `remote.origin.url` in a readable repo) returns
 *     `{ scheme: 'none', cacheable: true }`.
 *   - Non-read-only commands (`fetch --quiet`, `add`, `push`) are strictly
 *     rejected (fail-closed security invariant).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'path'

import {
  probeRemoteOriginScheme,
  probeRepoPackDir,
  runReadOnlyGitProbeWithHardenedRetry,
  type ReadOnlyProbeExecFn
} from '../../electron/main/git-autofetch-probes.ts'

test('P1-1: probeRemoteOriginScheme retries on dubious ownership and classifies remote scheme cleanly', async () => {
  const calls: string[][] = []
  const fakeExec: ReadOnlyProbeExecFn = async (_file, args) => {
    calls.push([...args])
    if (calls.length === 1) {
      const err = Object.assign(new Error('Command failed'), { code: 128 })
      return {
        error: err,
        stdout: '',
        stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/code/repo'\n"
      }
    }
    return {
      error: null,
      stdout: 'git@code.example.invalid:team/repo.git\n',
      stderr: ''
    }
  }

  const outcome = await probeRemoteOriginScheme({
    gitPath: 'git.exe',
    repoRoot: 'Z:\\code\\repo',
    timeoutMs: 5_000,
    env: {},
    platform: 'win32',
    execFn: fakeExec,
    resolveUncPath: () => '//fileserver/share/code/repo'
  })

  assert.equal(outcome.scheme, 'scp-like')
  assert.equal(outcome.cacheable, true)
  assert.equal(outcome.retriedWithSafeDirectory, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].slice(0, 6), [
    '-c', 'safe.directory=%(prefix)///fileserver/share/code/repo',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external='
  ])
})

test('P1-1: probeRemoteOriginScheme NEVER marks dubious-ownership or timeout failures as cacheable', async () => {
  // Persistent dubious-ownership failure
  const dubiousExec: ReadOnlyProbeExecFn = async () => ({
    error: Object.assign(new Error('Command failed'), { code: 128 }),
    stdout: '',
    stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/code/repo'\n"
  })
  const dubiousOutcome = await probeRemoteOriginScheme({
    gitPath: 'git.exe',
    repoRoot: 'Z:\\code\\repo',
    timeoutMs: 5_000,
    env: {},
    platform: 'win32',
    execFn: dubiousExec
  })
  assert.equal(dubiousOutcome.scheme, 'none')
  assert.equal(dubiousOutcome.cacheable, false)

  // Timeout failure
  const timeoutExec: ReadOnlyProbeExecFn = async () => ({
    error: Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', code: null }),
    stdout: '',
    stderr: ''
  })
  const timeoutOutcome = await probeRemoteOriginScheme({
    gitPath: 'git.exe',
    repoRoot: 'Z:\\code\\repo',
    timeoutMs: 5_000,
    env: {},
    platform: 'win32',
    execFn: timeoutExec
  })
  assert.equal(timeoutOutcome.scheme, 'none')
  assert.equal(timeoutOutcome.cacheable, false)

  // Clean exit-1 (readable repo with no `origin` configured) IS cacheable
  const missingKeyExec: ReadOnlyProbeExecFn = async () => ({
    error: Object.assign(new Error('exit 1'), { code: 1 }),
    stdout: '',
    stderr: ''
  })
  const missingKeyOutcome = await probeRemoteOriginScheme({
    gitPath: 'git.exe',
    repoRoot: 'Z:\\code\\repo',
    timeoutMs: 5_000,
    env: {},
    platform: 'win32',
    execFn: missingKeyExec
  })
  assert.equal(missingKeyOutcome.scheme, 'none')
  assert.equal(missingKeyOutcome.cacheable, true)
})

test('P1-1: probeRepoPackDir retries on dubious ownership and runReadOnlyGitProbeWithHardenedRetry rejects mutating/network cmds', async () => {
  const calls: string[][] = []
  const fakeExec: ReadOnlyProbeExecFn = async (_file, args) => {
    calls.push([...args])
    if (calls.length === 1) {
      return {
        error: Object.assign(new Error('dubious'), { code: 128 }),
        stdout: '',
        stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/code/repo'\n"
      }
    }
    return {
      error: null,
      stdout: '.git/objects/pack\n',
      stderr: ''
    }
  }

  const packDir = await probeRepoPackDir({
    gitPath: 'git.exe',
    repoRoot: 'Z:\\code\\repo',
    timeoutMs: 5_000,
    env: {},
    platform: 'win32',
    execFn: fakeExec
  })
  assert.equal(packDir, resolve('Z:\\code\\repo', '.git/objects/pack'))
  assert.equal(calls.length, 2)

  // Security invariant: mutating & network commands (including `fetch --quiet`) MUST throw
  for (const forbidden of [
    ['-C', 'Z:\\code\\repo', 'fetch', '--quiet'],
    ['-C', 'Z:\\code\\repo', 'pull', '--ff-only'],
    ['-C', 'Z:\\code\\repo', 'add', '.'],
    ['-C', 'Z:\\code\\repo', 'config', '--global', '--add', 'safe.directory', '*']
  ]) {
    await assert.rejects(
      () =>
        runReadOnlyGitProbeWithHardenedRetry({
          gitPath: 'git.exe',
          repoRoot: 'Z:\\code\\repo',
          args: forbidden,
          timeoutMs: 5_000,
          env: {},
          platform: 'win32',
          execFn: fakeExec
        }),
      /Refusing to run hardened read-only probe/
    )
  }
})
