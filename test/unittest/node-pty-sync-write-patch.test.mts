/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Patch-integrity lock for the node-pty posix sync-write change
 * (2026-07-20 incident: keystrokes ride CustomWriteStream, whose upstream
 * implementation flushes via callback `fs.write(fd)` on the libuv
 * threadpool — a stalled pool silently strands every keystroke while the
 * API keeps reporting success). Our patch replaces the flush with
 * `fs.writeSync` + EAGAIN requeue.
 *
 * The patched code lives inside node_modules (applied by pnpm from
 * the package.json-declared pnpm patch), where its logic cannot be imported into
 * a plain-Node test without loading the native binding. This test locks
 * the two things that CAN silently regress:
 *   1. the installed lib actually carries the sync flush (a node-pty
 *      version bump that drops the patch fails loudly here, not at the
 *      next display-sleep incident);
 *   2. upstream Windows guards and the POSIX patch both remain installed.
 * Behaviour is locked end-to-end by the terminal autotest suites (every
 * terminal case types through the patched path) and `run-infra-watchdog`.
 *
 * Usage: node --experimental-strip-types --test test/unittest/node-pty-sync-write-patch.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const installedLib = join(repoRoot, 'node_modules', 'node-pty', 'lib', 'unixTerminal.js')
const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
const installedRoot = join(repoRoot, 'node_modules', 'node-pty')
const installedVersion = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8')).version
const patchFile = join(repoRoot, manifest.pnpm.patchedDependencies[`node-pty@${installedVersion}`])

test('NPS-U-01 installed node-pty lib flushes the pty write queue synchronously', () => {
  assert.ok(existsSync(installedLib), `missing ${installedLib} — run pnpm install`)
  const source = readFileSync(installedLib, 'utf-8')
  const processQueue = source.slice(source.indexOf('_processWriteQueue'))
  assert.match(processQueue, /fs\.writeSync\(this\._fd/, 'sync flush missing — patch not applied')
  assert.doesNotMatch(
    processQueue,
    /fs\.write\(this\._fd/,
    'threadpool-routed fs.write flush is back — the 2026-07-20 keystroke black hole would return'
  )
})

test('NPS-U-02 installed lib keeps the EAGAIN requeue semantics', () => {
  const source = readFileSync(installedLib, 'utf-8')
  const processQueue = source.slice(source.indexOf('_processWriteQueue'))
  assert.match(processQueue, /EAGAIN/, 'EAGAIN handling missing from sync flush')
  assert.match(processQueue, /setImmediate/, 'setImmediate requeue missing from sync flush')
})

test('NPS-U-03 POSIX patch and upstream Windows console guards are installed together', () => {
  const patch = readFileSync(patchFile, 'utf-8')
  assert.match(patch, /writeSync/, 'posix sync-write hunk lost from the patch')
  assert.match(patch, /unixTerminal/, 'unixTerminal hunk missing from the patch')
  const agent = readFileSync(join(installedRoot, 'lib', 'conpty_console_list_agent.js'), 'utf8')
  assert.match(agent, /shellPid > 0/)
  assert.match(agent, /catch/)
  const windows = readFileSync(join(installedRoot, 'lib', 'windowsPtyAgent.js'), 'utf8')
  assert.match(windows, /_innerPid <= 0/)
})

test('NPS-U-04 Windows native source carries registry synchronization and idempotent handle close', () => {
  const source = readFileSync(join(installedRoot, 'src', 'win', 'conpty.cc'), 'utf8')
  assert.match(source, /g_ptyHandlesMutex/)
  assert.match(source, /std::atomic<int> ptyCounter/)
  assert.match(source, /lock_guard<std::mutex>/)
  assert.match(source, /hpc = nullptr/)
})

test('NPS-U-05 Windows useConptyDll lifecycle patch fixes natural exit, idle kill, and idempotent dispose', () => {
  const patch = readFileSync(patchFile, 'utf8')
  assert.match(patch, /windowsConoutConnection\.js/, 'windowsConoutConnection hunk missing from patch')
  assert.match(patch, /windowsPtyAgent\.js/, 'windowsPtyAgent hunk missing from patch')

  const conout = readFileSync(join(installedRoot, 'lib', 'windowsConoutConnection.js'), 'utf8')
  assert.match(conout, /this\._isDestroyed = false/, 'missing idempotent destroy guard')
  assert.doesNotMatch(conout, /if \(!this\._useConptyDll && this\._isDisposed\)/, 'non-idempotent useConptyDll dispose guard returned')
  assert.match(conout, /if \(this\._isDisposed\) \{\s*return;/, 'idempotent dispose guard missing')

  const agent = readFileSync(join(installedRoot, 'lib', 'windowsPtyAgent.js'), 'utf8')
  assert.match(agent, /this\._outSocket\.once\('close'/, 'missing outSocket close immediate worker destroy')
  assert.match(agent, /this\._isKilled = true/, 'missing _isKilled guard in kill()')
  const killSection = agent.slice(agent.indexOf('WindowsPtyAgent.prototype.kill'), agent.indexOf('WindowsPtyAgent.prototype._getConsoleProcessList'))
  assert.doesNotMatch(killSection, /this\._outSocket\.on\('data'/, 'idle-kill data-event deadlock returned in kill()')
  assert.match(killSection, /if \(this\._useConptyDll && alreadyKilled\)/, 'kill() must be idempotent under useConptyDll')
  const exitSection = agent.slice(agent.indexOf('WindowsPtyAgent.prototype._$onProcessExit'), agent.indexOf('return WindowsPtyAgent;'))
  assert.doesNotMatch(exitSection, /if \(!this\._useConptyDll\)/, 'useConptyDll natural-exit worker leak returned')
  assert.match(exitSection, /this\._useConptyDll && \(this\._outSocket\.destroyed \|\| this\._isKilled\)/, '_$onProcessExit must not re-arm _closeTimeout after kill()')
  assert.match(exitSection, /this\._outSocket\.destroyed \|\| \(this\._useConptyDll && this\._isKilled\)/, '_flushDataAndCleanUp must not re-arm _closeTimeout on late data after kill()')
  assert.match(exitSection, /this\._conoutSocketWorker\.dispose\(\)/, '_cleanUpProcess must dispose conout worker')
})
