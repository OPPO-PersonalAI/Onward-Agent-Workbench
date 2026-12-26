/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/smb-hardening-watchers-search.test.mts
 *
 * Covers pure-logic & bounded-IO surfaces hardened for remote SMB / `.repo` workspaces:
 *   - `project-fs-index-core.ts` (ignore list, max depth, max entries truncation, cycle guard, cancellation)
 *   - `file-url-utils.ts` (RFC 8089 UNC + drive + extended-prefix `file://` URLs)
 *   - `image-watch-policy.ts` + `image-watch-manager.ts` (error retry increment + exponential backoff + termination)
 *   - `sqlite-readonly-policy.ts` + static verification of read-only opens in `project-editor-utils.ts`
 *   - `project-root-watcher-hub.ts` (`.repo` / `tmp` / `out` watch ignores)
 *   - `ripgrep-search-core.ts` (`**\/.repo\/**` + cross-repo/linkfile exclude globs + stderr/timeout classification)
 *   - `ripgrep-search-worker-entry.ts` (real Worker execution timeout kill + stderr error surfacing)
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { FSWatcher, Stats } from 'node:fs'

import {
  buildFileIndexDetailed,
  FILE_INDEX_IGNORED_DIRS,
  FILE_INDEX_MAX_DEPTH,
  FILE_INDEX_MAX_ENTRIES,
  shouldIgnoreFileIndexDir
} from '../../electron/main/project-fs-index-core.ts'
import { toFileUrl } from '../../electron/main/file-url-utils.ts'
import {
  decideImageWatchRebuild,
  IMAGE_WATCH_REBUILD_MAX_RETRIES
} from '../../electron/main/image-watch-policy.ts'
import { ImageWatchManager } from '../../electron/main/image-watch-manager.ts'
import { isReadOnlySqliteStatement } from '../../electron/main/sqlite-readonly-policy.ts'
import {
  isRelativePathIgnoredByRootWatcher,
  PROJECT_ROOT_WATCHER_IGNORE
} from '../../electron/main/project-root-watcher-hub.ts'
import {
  buildRipgrepArgs,
  classifyRipgrepExitError,
  computeRipgrepRepoExcludeGlobs,
  resolveRipgrepAutoExcludeGlobs,
  RIPGREP_DEFAULT_EXEC_TIMEOUT_MS,
  RIPGREP_MAX_AUTO_EXCLUDE_GLOBS,
  RIPGREP_MAX_CHILD_REPO_SCAN_DIRS
} from '../../electron/main/ripgrep-search-core.ts'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// 1. project-fs-index-core (P0-7)
// ---------------------------------------------------------------------------

test('P0-7: buildFileIndexDetailed ignores build/VCS dirs, enforces depth/entry caps, guards cycles, and honors cancellation', async () => {
  assert.equal(FILE_INDEX_MAX_DEPTH, 16)
  assert.equal(FILE_INDEX_MAX_ENTRIES, 50_000)
  for (const name of ['.git', '.repo', 'node_modules', 'build', 'tmp', 'out', 'dist', '__pycache__']) {
    assert.ok(FILE_INDEX_IGNORED_DIRS.has(name), `expected ${name} in ignore set`)
    assert.equal(shouldIgnoreFileIndexDir(name), true)
    assert.equal(shouldIgnoreFileIndexDir(name.toUpperCase()), true)
  }
  assert.equal(shouldIgnoreFileIndexDir('src'), false)

  const root = await mkdtemp(join(tmpdir(), 'onward-fs-index-'))
  try {
    await mkdir(join(root, 'src', 'a', 'b', 'c'), { recursive: true })
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await mkdir(join(root, '.repo', 'projects'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(root, 'build', 'artifacts'), { recursive: true })
    await mkdir(join(root, 'tmp'), { recursive: true })
    await mkdir(join(root, 'out'), { recursive: true })
    await mkdir(join(root, 'dist'), { recursive: true })
    await mkdir(join(root, '__pycache__'), { recursive: true })

    await writeFile(join(root, 'README.md'), 'root\n')
    await writeFile(join(root, 'src', 'index.ts'), 'export {}\n')
    await writeFile(join(root, 'src', 'a', 'level2.ts'), 'export {}\n')
    await writeFile(join(root, 'src', 'a', 'b', 'level3.ts'), 'export {}\n')
    await writeFile(join(root, 'src', 'a', 'b', 'c', 'level4.ts'), 'export {}\n')
    await writeFile(join(root, '.git', 'objects', 'x'), 'ignored\n')
    await writeFile(join(root, '.repo', 'projects', 'x'), 'ignored\n')
    await writeFile(join(root, 'node_modules', 'pkg', 'x.js'), 'ignored\n')
    await writeFile(join(root, 'build', 'artifacts', 'x.bin'), 'ignored\n')
    await writeFile(join(root, 'tmp', 'temp.log'), 'ignored\n')
    await writeFile(join(root, 'out', 'bundle.js'), 'ignored\n')
    await writeFile(join(root, 'dist', 'app.js'), 'ignored\n')
    await writeFile(join(root, '__pycache__', 'mod.pyc'), 'ignored\n')

    // Introduce a real cyclic directory link to ensure cycle guard prevents infinite traversal.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await symlink(join(root, 'src'), join(root, 'src', 'a', 'loop-back'), linkType)

    // 1. Default traversal skips all ignored dirs and terminates cleanly on cycle.
    const full = await buildFileIndexDetailed(root)
    assert.equal(full.truncated, false)
    assert.equal(full.cancelled, false)
    assert.deepEqual([...full.files].sort(), [
      'README.md',
      'src/a/b/c/level4.ts',
      'src/a/b/level3.ts',
      'src/a/level2.ts',
      'src/index.ts'
    ])

    // 2. maxDepth cap stops deeper levels cleanly.
    const shallow = await buildFileIndexDetailed(root, { maxDepth: 2 })
    assert.deepEqual([...shallow.files].sort(), [
      'README.md',
      'src/a/level2.ts',
      'src/index.ts'
    ])

    // 3. maxEntries cap truncates cleanly with truncated: true.
    const capped = await buildFileIndexDetailed(root, { maxEntries: 2 })
    assert.equal(capped.truncated, true)
    assert.equal(capped.files.length, 2)

    // 4. Cooperative cancellation aborts immediately.
    const cancelled = await buildFileIndexDetailed(root, { isCancelled: () => true })
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.files.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

// ---------------------------------------------------------------------------
// 2. RFC 8089 UNC & local file:// URL conversion (P0-5)
// ---------------------------------------------------------------------------

test('P0-5: toFileUrl produces RFC 8089 file:// URLs for UNC, extended UNC, drive, and POSIX paths', () => {
  assert.equal(
    toFileUrl('\\\\fileserver\\share\\docs\\my guide #1.pdf', 'win32'),
    'file://fileserver/share/docs/my%20guide%20%231.pdf'
  )
  assert.equal(
    toFileUrl('//fileserver/share/docs/spec.pdf', 'win32'),
    'file://fileserver/share/docs/spec.pdf'
  )
  assert.equal(
    toFileUrl('\\\\?\\UNC\\fileserver\\share\\docs\\spec.pdf', 'win32'),
    'file://fileserver/share/docs/spec.pdf'
  )
  assert.equal(
    toFileUrl('Z:\\project\\viewer\\index.html', 'win32'),
    'file:///Z:/project/viewer/index.html'
  )
  assert.equal(
    toFileUrl('\\\\?\\C:\\dir with space\\a.png', 'win32'),
    'file:///C:/dir%20with%20space/a.png'
  )
  // Cross-platform RFC 8089 metacharacter parity (preserve path-safe `$` and `&`, encode `%`, `#`, spaces)
  assert.equal(
    toFileUrl('\\\\fileserver\\share$\\dev (1) & 100% #2\\repo\\docs\\index.html', 'win32'),
    'file://fileserver/share$/dev%20(1)%20&%20100%25%20%232/repo/docs/index.html'
  )
  // POSIX path on POSIX platform
  assert.equal(
    toFileUrl('/tmp/my docs/readme.pdf', 'linux'),
    'file:///tmp/my%20docs/readme.pdf'
  )
})

// ---------------------------------------------------------------------------
// 3. ImageWatchManager retry increment + backoff + termination (P1-6)
// ---------------------------------------------------------------------------

test('P1-6: decideImageWatchRebuild and ImageWatchManager cap error retries with exponential backoff', () => {
  assert.deepEqual(decideImageWatchRebuild(0), { shouldRetry: true, delayMs: 500 })
  assert.deepEqual(decideImageWatchRebuild(1), { shouldRetry: true, delayMs: 500 })
  assert.deepEqual(decideImageWatchRebuild(2), { shouldRetry: true, delayMs: 1_000 })
  assert.deepEqual(decideImageWatchRebuild(3), { shouldRetry: true, delayMs: 2_000 })
  assert.deepEqual(decideImageWatchRebuild(4), { shouldRetry: true, delayMs: 4_000 })
  assert.deepEqual(decideImageWatchRebuild(5), { shouldRetry: true, delayMs: 8_000 })
  assert.deepEqual(decideImageWatchRebuild(6), { shouldRetry: false, delayMs: 0 })

  class FakeWatcher extends EventEmitter {
    closed = false
    close(): void {
      this.closed = true
    }
  }

  const createdWatchers: FakeWatcher[] = []
  const scheduledDelays: number[] = []
  const pendingTimers = new Map<number, () => void>()
  let nextTimerId = 1

  const fakeWindow = {
    isDestroyed: () => false,
    webContents: { send: () => {} }
  } as unknown as ConstructorParameters<typeof ImageWatchManager>[0]

  const manager = new ImageWatchManager(fakeWindow, {
    watchFn: (() => {
      const w = new FakeWatcher()
      createdWatchers.push(w)
      return w as unknown as FSWatcher
    }) as unknown as NonNullable<ConstructorParameters<typeof ImageWatchManager>[1]>['watchFn'],
    statFn: ((_path: string, cb: (err: NodeJS.ErrnoException | null, stats: Stats) => void) => {
      cb(null, { mtimeMs: 1000, size: 42 } as Stats)
    }) as unknown as NonNullable<ConstructorParameters<typeof ImageWatchManager>[1]>['statFn'],
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      const id = nextTimerId++
      scheduledDelays.push(ms ?? 0)
      pendingTimers.set(id, fn)
      return id as unknown as NodeJS.Timeout
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((id: NodeJS.Timeout) => {
      pendingTimers.delete(id as unknown as number)
    }) as unknown as typeof clearTimeout
  })

  manager.watchImages('/workspace', ['assets/logo.png'])
  assert.equal(createdWatchers.length, 1)

  // Trigger repeated SMB-style watcher errors until retries exhaust.
  for (let i = 0; i < IMAGE_WATCH_REBUILD_MAX_RETRIES + 3; i += 1) {
    const active = createdWatchers[createdWatchers.length - 1]
    active.emit('error', Object.assign(new Error('EIO'), { code: 'EIO' }))
    const timers = [...pendingTimers.entries()]
    pendingTimers.clear()
    for (const [, fn] of timers) fn()
  }

  // Must have created 1 initial + 5 rebuilt watchers = 6 total, then STOPPED!
  assert.equal(createdWatchers.length, 1 + IMAGE_WATCH_REBUILD_MAX_RETRIES)
  assert.deepEqual(scheduledDelays, [500, 1_000, 2_000, 4_000, 8_000])
  assert.equal(pendingTimers.size, 0)
  assert.equal(createdWatchers.every((w) => w.closed), true)
  manager.dispose()
})

// ---------------------------------------------------------------------------
// 4. SQLite read-only policy & project-editor-utils static check (P1-4)
// ---------------------------------------------------------------------------

test('P1-4: isReadOnlySqliteStatement classifies strictly read-only queries vs mutations accurately', () => {
  // Strictly read-only
  assert.equal(isReadOnlySqliteStatement('SELECT * FROM users;'), true)
  assert.equal(isReadOnlySqliteStatement('  -- leading comment\nSELECT 1; /* trailing */ '), true)
  assert.equal(isReadOnlySqliteStatement("SELECT 'INSERT INTO t VALUES (1);' AS txt"), true)
  assert.equal(isReadOnlySqliteStatement('WITH cte AS (SELECT 1 AS n) SELECT * FROM cte'), true)
  assert.equal(isReadOnlySqliteStatement('EXPLAIN QUERY PLAN SELECT * FROM users'), true)
  assert.equal(isReadOnlySqliteStatement('VALUES (1, 2)'), true)
  assert.equal(isReadOnlySqliteStatement('PRAGMA table_info(users)'), true)
  assert.equal(isReadOnlySqliteStatement('PRAGMA journal_mode;'), true)
  assert.equal(isReadOnlySqliteStatement('PRAGMA integrity_check'), true)

  // Writes, DDL, mutating pragmas, and multi-statement SQL must stay read-write (false)
  assert.equal(isReadOnlySqliteStatement('INSERT INTO users (name) VALUES (\'a\')'), false)
  assert.equal(isReadOnlySqliteStatement('UPDATE users SET name = \'b\''), false)
  assert.equal(isReadOnlySqliteStatement('DELETE FROM users'), false)
  assert.equal(isReadOnlySqliteStatement('CREATE TABLE t (id INTEGER)'), false)
  assert.equal(isReadOnlySqliteStatement('DROP TABLE t'), false)
  assert.equal(isReadOnlySqliteStatement('WITH cte AS (SELECT 1) DELETE FROM users'), false)
  assert.equal(isReadOnlySqliteStatement('SELECT 1; DROP TABLE users;'), false)
  assert.equal(isReadOnlySqliteStatement('PRAGMA journal_mode = WAL'), false)
  assert.equal(isReadOnlySqliteStatement('PRAGMA user_version(2)'), false)
  assert.equal(isReadOnlySqliteStatement('PRAGMA wal_checkpoint(TRUNCATE)'), false)
  assert.equal(isReadOnlySqliteStatement('PRAGMA optimize'), false)
  assert.equal(isReadOnlySqliteStatement('   '), false)

  // Verify project-editor-utils.ts opens read-only via openReadOnlySqliteDatabase
  // (with WAL immutable fallback) ONLY for schema, table-row reads, and read-only
  // SQL execution — NEVER for insert/update/delete row writers.
  const editorUtilsSource = readFileSync(
    resolve(THIS_DIR, '../../electron/main/project-editor-utils.ts'),
    'utf8'
  )
  assert.match(editorUtilsSource, /function openReadOnlySqliteDatabase\(/)
  assert.match(editorUtilsSource, /\?mode=ro&immutable=1/)
  const helperCallMatches = editorUtilsSource.match(/\bopenReadOnlySqliteDatabase\(/g) ?? []
  // 1 declaration + 3 read-only call sites (schema, rows, read-only execute)
  assert.equal(
    helperCallMatches.length,
    4,
    `expected 1 declaration + 3 read-only openReadOnlySqliteDatabase calls, found ${helperCallMatches.length}`
  )
  for (const fnName of ['insertProjectSqliteRow', 'updateProjectSqliteRow', 'deleteProjectSqliteRow']) {
    const start = editorUtilsSource.indexOf(`export async function ${fnName}(`)
    assert.ok(start >= 0, `expected ${fnName} in project-editor-utils.ts`)
    const nextFn = editorUtilsSource.indexOf('\nexport async function ', start + 1)
    const body = nextFn > start ? editorUtilsSource.slice(start, nextFn) : editorUtilsSource.slice(start)
    assert.doesNotMatch(
      body,
      /readonly:\s*true|openReadOnlySqliteDatabase/,
      `${fnName} must open BetterSqlite3 in read-write mode, never read-only`
    )
  }
})

// ---------------------------------------------------------------------------
// 5. ProjectRootWatcherHub `.repo` / `tmp` / `out` ignores (P0-7)
// ---------------------------------------------------------------------------

test('P0-7: ProjectRootWatcherHub ignores .repo, tmp, and out subtrees', () => {
  assert.ok(PROJECT_ROOT_WATCHER_IGNORE.includes('**/.repo/**'))
  assert.ok(PROJECT_ROOT_WATCHER_IGNORE.includes('**/tmp/**'))
  assert.ok(PROJECT_ROOT_WATCHER_IGNORE.includes('**/out/**'))
  assert.equal(isRelativePathIgnoredByRootWatcher('.repo/projects/a.git/HEAD'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('sub/.repo/manifest.xml'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('tmp/build.log'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('packages/app/tmp/cache.json'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('out/main/index.js'), true)
  assert.equal(isRelativePathIgnoredByRootWatcher('src/output/index.ts'), false)
})

// ---------------------------------------------------------------------------
// 6. Ripgrep search core + worker timeout & stderr surfacing (P1-5)
// ---------------------------------------------------------------------------

test('P1-5: buildRipgrepArgs, computeRipgrepRepoExcludeGlobs, and classifyRipgrepExitError behave cleanly', () => {
  assert.equal(RIPGREP_DEFAULT_EXEC_TIMEOUT_MS, 30_000)

  const manifest = {
    workspaceRoot: 'Z:/ws',
    projects: [
      { path: 'kernel/msm' },
      { path: 'kernel/msm/drivers/nested_cam' },
      { path: 'vendor/tools' }
    ],
    linkfiles: [
      { projectPath: 'vendor/tools', src: 'build.mk', dest: 'kernel/msm/Makefile' },
      { projectPath: 'vendor/tools', src: 'scripts', dest: 'kernel/msm/linked_scripts' },
      { projectPath: 'kernel/msm', src: 'Kconfig', dest: 'top_Kconfig' }
    ]
  }

  // Searching inside `kernel/msm`: excludes cross-repo linkfiles + nested project, root-anchored!
  const repoGlobs = computeRipgrepRepoExcludeGlobs(
    'Z:\\ws\\kernel\\msm',
    manifest,
    'win32',
    new Map([['Makefile', 'file'], ['linked_scripts', 'dir']])
  )
  assert.deepEqual(repoGlobs, [
    '/Makefile',
    '/drivers/nested_cam',
    '/drivers/nested_cam/**',
    '/linked_scripts',
    '/linked_scripts/**'
  ])

  // Searching at workspace root `Z:/ws`: excludes ONLY duplicate linkfiles (never canonical projects!)
  const wsGlobs = computeRipgrepRepoExcludeGlobs('Z:\\ws', manifest, 'win32')
  assert.ok(wsGlobs.includes('/kernel/msm/Makefile'))
  assert.ok(wsGlobs.includes('/top_Kconfig'))
  assert.equal(wsGlobs.includes('/kernel/msm'), false)
  assert.equal(wsGlobs.includes('/vendor/tools'), false)

  // buildRipgrepArgs always emits `!**/.repo/**` + deduplicated extra globs capped at max
  const manyExtras = Array.from({ length: RIPGREP_MAX_AUTO_EXCLUDE_GLOBS + 10 }, (_, i) => `/extra_${i}`)
  const args = buildRipgrepArgs(
    {
      query: 'hello',
      isRegex: false,
      isCaseSensitive: true,
      isWholeWord: false,
      excludeGlob: 'dist'
    },
    manyExtras
  )
  assert.ok(args.includes('!**/.repo/**'))
  assert.ok(args.includes('!/extra_0'))
  assert.ok(args.includes('!dist'))
  const extraCount = args.filter((a) => a.startsWith('!/extra_')).length
  assert.equal(extraCount, RIPGREP_MAX_AUTO_EXCLUDE_GLOBS)

  // Exit error classification
  assert.equal(
    classifyRipgrepExitError({
      code: 1,
      signal: null,
      stderr: '',
      matchCount: 0,
      limitReached: false,
      userCancelled: false,
      timedOut: false,
      timeoutMs: 30_000
    }),
    undefined
  )
  assert.match(
    classifyRipgrepExitError({
      code: 1,
      signal: null,
      stderr: 'rg: ./Z: The network path was not found.\n',
      matchCount: 0,
      limitReached: false,
      userCancelled: false,
      timedOut: false,
      timeoutMs: 30_000
    }) ?? '',
    /network path was not found/i
  )
  assert.match(
    classifyRipgrepExitError({
      code: 2,
      signal: null,
      stderr: 'regex parse error: unclosed group\n',
      matchCount: 0,
      limitReached: false,
      userCancelled: false,
      timedOut: false,
      timeoutMs: 30_000
    }) ?? '',
    /regex parse error/i
  )
  assert.match(
    classifyRipgrepExitError({
      code: null,
      signal: 'SIGTERM',
      stderr: '',
      matchCount: 0,
      limitReached: false,
      userCancelled: false,
      timedOut: true,
      timeoutMs: 30_000
    }) ?? '',
    /timed out after 30s/i
  )
  assert.equal(
    classifyRipgrepExitError({
      code: null,
      signal: 'SIGTERM',
      stderr: 'ignored on cancel',
      matchCount: 0,
      limitReached: false,
      userCancelled: true,
      timedOut: false,
      timeoutMs: 30_000
    }),
    undefined
  )
})

test('P1-5: ripgrep worker surfaces spawn/stderr errors and enforces execution timeout', async () => {
  const scratchDir = await mkdtemp(join(tmpdir(), 'onward-rg-worker-'))
  const workerPath = resolve(THIS_DIR, '../../electron/main/ripgrep-search-worker-entry.ts')

  const worker = new Worker(workerPath, {
    execArgv: ['--experimental-strip-types']
  })

  const waitForDone = (searchId: string, timeoutWaitMs = 5000) =>
    new Promise<{
      searchId: string
      matchCount: number
      fileCount: number
      durationMs: number
      cancelled: boolean
      timedOut?: boolean
      error?: string
    }>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => {
        worker.off('message', onMsg)
        rejectDone(new Error(`Timed out waiting for done event (${searchId})`))
      }, timeoutWaitMs)
      const onMsg = (msg: Record<string, unknown>) => {
        if (msg.event === 'done' && (msg.stats as { searchId?: string })?.searchId === searchId) {
          clearTimeout(timer)
          worker.off('message', onMsg)
          resolveDone(msg.stats as never)
        }
      }
      worker.on('message', onMsg)
    })

  try {
    // 1. Spawn error / missing binary surfaces clean error instead of silent 0 matches.
    const missingDonePromise = waitForDone('s-missing')
    worker.postMessage({
      id: 1,
      method: 'start',
      payload: {
        searchId: 's-missing',
        rgPath: join(scratchDir, 'definitely-missing-rg-binary'),
        options: {
          rootPath: scratchDir,
          query: 'needle',
          isRegex: false,
          isCaseSensitive: false,
          isWholeWord: false
        }
      }
    })
    const missingDone = await missingDonePromise
    assert.equal(missingDone.matchCount, 0)
    assert.ok(missingDone.error && missingDone.error.length > 0, `expected spawn error, got: ${JSON.stringify(missingDone)}`)

    // 2. Non-zero exit with stderr (`node --json ...` rejects unknown flag to stderr and exits 9).
    const stderrDonePromise = waitForDone('s-stderr')
    worker.postMessage({
      id: 2,
      method: 'start',
      payload: {
        searchId: 's-stderr',
        rgPath: process.execPath,
        options: {
          rootPath: scratchDir,
          query: 'needle',
          isRegex: false,
          isCaseSensitive: false,
          isWholeWord: false
        }
      }
    })
    const stderrDone = await stderrDonePromise
    assert.equal(stderrDone.matchCount, 0)
    assert.ok(stderrDone.error && stderrDone.error.length > 0, `expected stderr error, got: ${JSON.stringify(stderrDone)}`)

    // 3. On POSIX (where `#!/bin/sh` is directly executable without a shell), verify
    //    real execution timeout kills a hung search process and reports `timedOut: true`.
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises')
      const slowJs = join(scratchDir, 'slow-rg.cjs')
      const slowBin = join(scratchDir, 'slow-rg.sh')
      await writeFile(slowJs, 'setTimeout(() => process.exit(0), 10000)\n', 'utf8')
      await writeFile(slowBin, `#!/bin/sh\nexec "${process.execPath}" "${slowJs}"\n`, 'utf8')
      await chmod(slowBin, 0o755)

      const timeoutDonePromise = waitForDone('s-timeout', 5000)
      worker.postMessage({
        id: 3,
        method: 'start',
        payload: {
          searchId: 's-timeout',
          rgPath: slowBin,
          options: {
            rootPath: scratchDir,
            query: 'needle',
            isRegex: false,
            isCaseSensitive: false,
            isWholeWord: false,
            timeoutMs: 150
          }
        }
      })
      const timeoutDone = await timeoutDonePromise
      assert.equal(timeoutDone.timedOut, true)
      assert.match(timeoutDone.error ?? '', /timed out/i)
    }
  } finally {
    await worker.terminate()
    await rm(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('Gap 3: resolveRipgrepAutoExcludeGlobs scans depth-1 child .repo workspaces above .repo root on win32 remote only', async () => {
  assert.equal(RIPGREP_MAX_CHILD_REPO_SCAN_DIRS, 32)
  const containerDir = await mkdtemp(join(tmpdir(), 'onward-rg-container-'))
  try {
    // Container above two sibling `.repo` workspaces + one non-`.repo` directory
    const wsAlphaRepoDir = join(containerDir, 'ws-alpha', '.repo')
    const wsBetaRepoDir = join(containerDir, 'ws-beta', '.repo')
    const plainDir = join(containerDir, 'notes')
    await mkdir(wsAlphaRepoDir, { recursive: true })
    await mkdir(wsBetaRepoDir, { recursive: true })
    await mkdir(plainDir, { recursive: true })

    await writeFile(
      join(wsAlphaRepoDir, 'manifest.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<manifest>',
        '  <project path="src/core" name="core">',
        '    <linkfile src="headers" dest="out-links/core-headers" />',
        '  </project>',
        '</manifest>'
      ].join('\n'),
      'utf8'
    )
    await writeFile(
      join(wsBetaRepoDir, 'manifest.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<manifest>',
        '  <project path="tools/build" name="build">',
        '    <linkfile src="Makefile" dest="Makefile" />',
        '  </project>',
        '</manifest>'
      ].join('\n'),
      'utf8'
    )

    // 1. Windows remote path -> discovers both depth-1 child `.repo` workspaces and prefixes excludes
    const remoteGlobs = await resolveRipgrepAutoExcludeGlobs(containerDir, {
      platform: 'win32',
      isSmbPath: () => true,
      bypassCache: true
    })
    assert.ok(remoteGlobs.includes('/ws-alpha/out-links/core-headers'), `got: ${JSON.stringify(remoteGlobs)}`)
    assert.ok(remoteGlobs.includes('/ws-alpha/out-links/core-headers/**'), `got: ${JSON.stringify(remoteGlobs)}`)
    assert.ok(remoteGlobs.includes('/ws-beta/Makefile'), `got: ${JSON.stringify(remoteGlobs)}`)
    assert.ok(remoteGlobs.includes('/ws-beta/Makefile/**'), `got: ${JSON.stringify(remoteGlobs)}`)

    // 2. Local NTFS on Windows -> returns [] immediately
    const localGlobs = await resolveRipgrepAutoExcludeGlobs(containerDir, {
      platform: 'win32',
      isSmbPath: () => false,
      bypassCache: true
    })
    assert.deepEqual(localGlobs, [])

    // 3. Linux / macOS remote mounts -> also discover depth-1 child `.repo` workspaces
    const linuxGlobs = await resolveRipgrepAutoExcludeGlobs(containerDir, {
      platform: 'linux',
      isSmbPath: () => true,
      bypassCache: true
    })
    assert.ok(linuxGlobs.includes('/ws-alpha/out-links/core-headers'), `got: ${JSON.stringify(linuxGlobs)}`)
    assert.ok(linuxGlobs.includes('/ws-beta/Makefile'), `got: ${JSON.stringify(linuxGlobs)}`)
    // Local macOS / Linux paths return [] immediately
    assert.deepEqual(
      await resolveRipgrepAutoExcludeGlobs(containerDir, {
        platform: 'darwin',
        isSmbPath: () => false,
        bypassCache: true
      }),
      []
    )

    // 4. Depth-1 scan respects RIPGREP_MAX_CHILD_REPO_SCAN_DIRS (32) cap deterministically
    const cappedDir = await mkdtemp(join(tmpdir(), 'onward-rg-cap-'))
    try {
      for (let i = 0; i < 35; i += 1) {
        const name = `dir-${String(i).padStart(2, '0')}`
        await mkdir(join(cappedDir, name), { recursive: true })
      }
      // Put a `.repo/manifest.xml` ONLY in `dir-34` (sorted 35th -> beyond cap of 32)
      // and in `dir-00` (sorted 1st -> within cap of 32).
      await mkdir(join(cappedDir, 'dir-00', '.repo'), { recursive: true })
      await writeFile(
        join(cappedDir, 'dir-00', '.repo', 'manifest.xml'),
        '<manifest><project path="p" name="p"><linkfile src="a" dest="dup-a" /></project></manifest>',
        'utf8'
      )
      await mkdir(join(cappedDir, 'dir-34', '.repo'), { recursive: true })
      await writeFile(
        join(cappedDir, 'dir-34', '.repo', 'manifest.xml'),
        '<manifest><project path="p" name="p"><linkfile src="b" dest="dup-b" /></project></manifest>',
        'utf8'
      )

      const cappedGlobs = await resolveRipgrepAutoExcludeGlobs(cappedDir, {
        platform: 'win32',
        isSmbPath: () => true,
        bypassCache: true
      })
      assert.ok(cappedGlobs.includes('/dir-00/dup-a'))
      assert.equal(cappedGlobs.includes('/dir-34/dup-b'), false)
    } finally {
      await rm(cappedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
    }
  } finally {
    await rm(containerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
