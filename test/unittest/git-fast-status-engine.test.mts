/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-fast-status-engine.test.mts
 *
 * Differential Oracle and safety test suite for Layer 4A `GitFastStatusEngine`.
 * Every scenario compares `GitFastStatusEngine` output field-by-field against
 * real `git -c core.quotepath=false status --porcelain=2 --branch -z
 * --untracked-files=all --ignore-submodules=dirty` in isolated temp repos
 * (with `core.autocrlf=false`, `core.safecrlf=false`, cleaned in `finally`),
 * verifies cross-engine `changeFingerprint` SHA-1 parity (`ts-fast` ===
 * `cli-fallback`), and locks hard `cliSpawnCount === 0` assertions on fast paths.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  GitFastStatusEngine,
  assembleParsedStatus,
  classifyContentHashHazard,
  computeGitBlobSha1,
  isIndexMtimeRacy,
  toRepoRelativeHintPath
} from '../../electron/main/git-fast-status-engine.ts'
import {
  makeGitFileStatus,
  parseStatusPorcelainV2Z,
  type ParsedStatus
} from '../../electron/main/git-porcelain-parse.ts'
import {
  buildMirrorChangeFingerprint,
  buildMirrorChangeFingerprintFromParsed
} from '../../electron/main/git-state-mirror-change-fingerprint.ts'
import { buildGitStatusPorcelainArgs } from '../../electron/main/git-status-args.ts'
import type {
  NativeGitSidecarAdapter,
  NativeSidecarStatusRequest,
  NativeSidecarStatusResponse
} from '../../electron/main/git-status-engine-types'

const execFileAsync = promisify(execFile)

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_AUTHOR_NAME: 'Onward Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Onward Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
}

delete GIT_TEST_ENV.GIT_DIR
delete GIT_TEST_ENV.GIT_WORK_TREE
delete GIT_TEST_ENV.GIT_COMMON_DIR
delete GIT_TEST_ENV.GIT_CEILING_DIRECTORIES

const STATUS_ARGS = buildGitStatusPorcelainArgs({
  branch: true,
  z: true,
  untracked: 'all',
  ignoreSubmodules: 'dirty'
})

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_TEST_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  }).toString('utf8')
}

async function runCliStatusRaw(repoRoot: string): Promise<string> {
  const { stdout } = await execFileAsync('git', STATUS_ARGS, {
    cwd: repoRoot,
    env: GIT_TEST_ENV,
    maxBuffer: 32 * 1024 * 1024
  })
  return String(stdout)
}

function initRepo(dir: string, files: Record<string, string> = { 'a.txt': 'alpha\n', 'src/b.txt': 'beta\n' }): {
  repoRoot: string
  gitDir: string
} {
  mkdirSync(dir, { recursive: true })
  runGitSync(dir, ['init', '-b', 'main'])
  runGitSync(dir, ['config', 'core.autocrlf', 'false'])
  runGitSync(dir, ['config', 'core.safecrlf', 'false'])
  runGitSync(dir, ['config', 'user.name', 'Onward Test'])
  runGitSync(dir, ['config', 'user.email', 'test@example.invalid'])
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(resolve(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  runGitSync(dir, ['add', '-A'])
  runGitSync(dir, ['commit', '-m', 'initial commit'])
  const repoRoot = realpathSync(dir).replace(/\\/g, '/')
  const gitDir = `${repoRoot}/.git`
  return { repoRoot, gitDir }
}

/** Backdate `.git/index` + files by 10 s so stat-cache is safely past the 2 s racy-git window. */
function ageIndexAndFilesPastRacyWindow(repoRoot: string, relFiles: string[]): void {
  const pastSec = Math.floor(Date.now() / 1000) - 10
  const fileSec = pastSec - 5
  for (const rel of relFiles) {
    try {
      utimesSync(join(repoRoot, rel), fileSec, fileSec)
    } catch {
      // ignore missing
    }
  }
  try {
    utimesSync(join(repoRoot, '.git', 'index'), pastSec, pastSec)
  } catch {
    // ignore missing
  }
}

async function assertOracleParity(
  repoRoot: string,
  actual: ParsedStatus,
  actualStagedOids: ReadonlyMap<string, string> | undefined,
  label: string
): Promise<void> {
  const raw = await runCliStatusRaw(repoRoot)
  const expected = parseStatusPorcelainV2Z(raw, repoRoot)

  assert.equal(actual.branch, expected.branch, `${label}: branch mismatch`)
  assert.equal(actual.branchOid, expected.branchOid, `${label}: branchOid mismatch`)
  assert.equal(actual.ahead, expected.ahead, `${label}: ahead mismatch`)
  assert.equal(actual.behind, expected.behind, `${label}: behind mismatch`)
  assert.equal(actual.status, expected.status, `${label}: status mismatch`)
  assert.deepEqual(actual.files, expected.files, `${label}: files mismatch`)

  // Cross-engine canonical changeFingerprint MUST be byte-for-byte identical.
  const fpCli = await buildMirrorChangeFingerprint(repoRoot, raw, expected.files)
  const fpActual = await buildMirrorChangeFingerprintFromParsed(repoRoot, actual, {
    stagedOids: actualStagedOids
  })
  assert.equal(fpActual.fingerprint, fpCli.fingerprint, `${label}: changeFingerprint mismatch`)
}

test('FSE-U01: N=5 consecutive tracked edits, revert-to-original, and touch-only stay 0-spawn with exact oracle + fingerprint parity', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u01-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })

    // Initial attach anchors baseline (1 CLI spawn).
    const attachRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'attach'
    })
    assert.equal(attachRes.engine, 'cli-fallback')
    assert.equal(attachRes.spawned, true)
    assert.equal(cliSpawns, 1)
    await assertOracleParity(repoRoot, attachRes.parsed, attachRes.stagedOids, 'attach-clean')

    // N=5 consecutive tracked-file edit -> clean revert cycles with ZERO CLI spawns.
    const spawnsBeforeLoop = cliSpawns
    for (let trial = 1; trial <= 5; trial += 1) {
      writeFileSync(join(repoRoot, 'a.txt'), `alpha edited trial ${trial}\n`, 'utf8')
      const dirtyRes = await engine.computeStatus({
        cwd: repoRoot,
        repoRoot,
        gitDir,
        trigger: 'watcher',
        changedPathsHint: [join(repoRoot, 'a.txt')]
      })
      assert.equal(dirtyRes.engine, 'ts-fast', `trial ${trial} edit must use ts-fast`)
      assert.equal(dirtyRes.spawned, false)
      assert.equal(dirtyRes.parsed.status, 'modified')
      await assertOracleParity(repoRoot, dirtyRes.parsed, dirtyRes.stagedOids, `trial-${trial}-edit`)

      // Revert back to original bytes -> SHA-1 matches index OID -> clean!
      writeFileSync(join(repoRoot, 'a.txt'), 'alpha\n', 'utf8')
      const cleanRes = await engine.computeStatus({
        cwd: repoRoot,
        repoRoot,
        gitDir,
        trigger: 'watcher',
        changedPathsHint: ['a.txt']
      })
      assert.equal(cleanRes.engine, 'ts-fast', `trial ${trial} revert must use ts-fast`)
      assert.equal(cleanRes.spawned, false)
      assert.equal(cleanRes.parsed.status, 'clean')
      await assertOracleParity(repoRoot, cleanRes.parsed, cleanRes.stagedOids, `trial-${trial}-revert`)
    }

    // Touch-only (mtime bumped forward, identical bytes) -> SHA-1 keeps clean with 0 spawns!
    const futureSec = Math.floor(Date.now() / 1000) + 120
    utimesSync(join(repoRoot, 'src/b.txt'), futureSec, futureSec)
    const touchRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: [join(repoRoot, 'src/b.txt')]
    })
    assert.equal(touchRes.engine, 'ts-fast')
    assert.equal(touchRes.spawned, false)
    assert.equal(touchRes.parsed.status, 'clean')
    await assertOracleParity(repoRoot, touchRes.parsed, touchRes.stagedOids, 'touch-only')

    assert.equal(cliSpawns - spawnsBeforeLoop, 0, 'zero CLI spawns allowed across 5 edit/revert cycles + touch')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U02: tracked delete/restore, untargeted dirty reconcile, and POSIX chmod +x stay 0-spawn', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u02-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', 'src/b.txt'])

    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })

    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    const baselineSpawns = cliSpawns

    // Tracked file delete via watcher hint -> Y='D', 0 spawns
    unlinkSync(join(repoRoot, 'src/b.txt'))
    const delRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: [join(repoRoot, 'src/b.txt')]
    })
    assert.equal(delRes.engine, 'ts-fast')
    assert.equal(delRes.spawned, false)
    assert.equal(delRes.parsed.status, 'deleted')
    await assertOracleParity(repoRoot, delRes.parsed, delRes.stagedOids, 'tracked-delete')

    // Restore deleted tracked file via watcher hint -> clean, 0 spawns
    writeFileSync(join(repoRoot, 'src/b.txt'), 'beta\n', 'utf8')
    const restoreRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['src/b.txt']
    })
    assert.equal(restoreRes.engine, 'ts-fast')
    assert.equal(restoreRes.spawned, false)
    assert.equal(restoreRes.parsed.status, 'clean')
    await assertOracleParity(repoRoot, restoreRes.parsed, restoreRes.stagedOids, 'tracked-restore')

    assert.equal(cliSpawns, baselineSpawns)

    // Untargeted reconcile on a modified tracked file (no dir mtime change) stays 0-spawn!
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'revalidate' })
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', 'src/b.txt'])
    // Re-anchor after aging index so baseline.indexStatToken + indexMtimeMs match disk
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'revalidate' })
    const afterReanchorSpawns = cliSpawns

    writeFileSync(join(repoRoot, 'a.txt'), 'modified-1\n', 'utf8')
    const watcherDirty = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(watcherDirty.engine, 'ts-fast')
    assert.equal(watcherDirty.parsed.status, 'modified')

    // Edit the already-dirty tracked file again, then run UNTARGETED reconcile (no hints!)
    writeFileSync(join(repoRoot, 'a.txt'), 'alpha\n', 'utf8')
    const reconcileClean = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'reconcile'
    })
    assert.equal(reconcileClean.engine, 'ts-fast')
    assert.equal(reconcileClean.spawned, false)
    assert.equal(reconcileClean.parsed.status, 'clean')
    await assertOracleParity(repoRoot, reconcileClean.parsed, reconcileClean.stagedOids, 'reconcile-known-dirty')
    assert.equal(cliSpawns, afterReanchorSpawns)

    // POSIX executable bit flip (`chmod +x` -> modified, `chmod -x` -> clean)
    if (process.platform !== 'win32') {
      chmodSync(join(repoRoot, 'a.txt'), 0o755)
      const execRes = await engine.computeStatus({
        cwd: repoRoot,
        repoRoot,
        gitDir,
        trigger: 'watcher',
        changedPathsHint: ['a.txt']
      })
      assert.equal(execRes.engine, 'ts-fast')
      assert.equal(execRes.spawned, false)
      assert.equal(execRes.parsed.status, 'modified')
      await assertOracleParity(repoRoot, execRes.parsed, execRes.stagedOids, 'chmod-plus-x')

      chmodSync(join(repoRoot, 'a.txt'), 0o644)
      const unexecRes = await engine.computeStatus({
        cwd: repoRoot,
        repoRoot,
        gitDir,
        trigger: 'watcher',
        changedPathsHint: ['a.txt']
      })
      assert.equal(unexecRes.engine, 'ts-fast')
      assert.equal(unexecRes.spawned, false)
      assert.equal(unexecRes.parsed.status, 'clean')
      await assertOracleParity(repoRoot, unexecRes.parsed, unexecRes.stagedOids, 'chmod-minus-x')
      assert.equal(cliSpawns, afterReanchorSpawns)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U03: two-sided MM, MD, AM, and AD states keep exact dual-entry contract, status bucket, and fingerprint parity at 0 spawns', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u03-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })

    // Stage modification to a.txt (`M.`), anchor baseline
    writeFileSync(join(repoRoot, 'a.txt'), 'staged-v2\n', 'utf8')
    runGitSync(repoRoot, ['add', 'a.txt'])
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    const spawnsAfterM = cliSpawns

    // Edit a.txt in worktree -> `MM` (status: modified, 2 entries: staged + unstaged)
    writeFileSync(join(repoRoot, 'a.txt'), 'worktree-v3\n', 'utf8')
    const mmRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(mmRes.engine, 'ts-fast')
    assert.equal(mmRes.spawned, false)
    assert.equal(mmRes.parsed.status, 'modified')
    assert.equal(mmRes.parsed.files.length, 2)
    await assertOracleParity(repoRoot, mmRes.parsed, mmRes.stagedOids, 'two-sided-MM')

    // Delete a.txt in worktree -> `MD` (status MUST be `mixed`, 2 entries: staged M + unstaged D)
    unlinkSync(join(repoRoot, 'a.txt'))
    const mdRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(mdRes.engine, 'ts-fast')
    assert.equal(mdRes.spawned, false)
    assert.equal(mdRes.parsed.status, 'mixed')
    await assertOracleParity(repoRoot, mdRes.parsed, mdRes.stagedOids, 'two-sided-MD')
    assert.equal(cliSpawns, spawnsAfterM)

    // Restore a.txt, reset, and test `AM` / `AD` (staged new file edited/deleted -> status MUST stay `added`)
    runGitSync(repoRoot, ['reset', '--hard', 'HEAD'])
    writeFileSync(join(repoRoot, 'new.txt'), 'new-v1\n', 'utf8')
    runGitSync(repoRoot, ['add', 'new.txt'])
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'watcher', changedPathsHint: ['new.txt'] })
    const spawnsAfterA = cliSpawns

    writeFileSync(join(repoRoot, 'new.txt'), 'new-v2\n', 'utf8')
    const amRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['new.txt']
    })
    assert.equal(amRes.engine, 'ts-fast')
    assert.equal(amRes.spawned, false)
    assert.equal(amRes.parsed.status, 'added')
    await assertOracleParity(repoRoot, amRes.parsed, amRes.stagedOids, 'two-sided-AM')

    unlinkSync(join(repoRoot, 'new.txt'))
    const adRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['new.txt']
    })
    assert.equal(adRes.engine, 'ts-fast')
    assert.equal(adRes.spawned, false)
    assert.equal(adRes.parsed.status, 'added')
    await assertOracleParity(repoRoot, adRes.parsed, adRes.stagedOids, 'two-sided-AD')
    assert.equal(cliSpawns, spawnsAfterA)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U04: untracked creation, silent dir-mtime shift, and .gitignore negation rules trigger conservative CLI fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u04-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'), {
      'a.txt': 'alpha\n',
      '.gitignore': '*.log\n'
    })
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', '.gitignore'])

    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })

    // Watcher reports a new untracked file -> CLI fallback ('untracked-changed')
    writeFileSync(join(repoRoot, 'notes.txt'), 'hello\n', 'utf8')
    const untrackedRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: [join(repoRoot, 'notes.txt')]
    })
    assert.equal(untrackedRes.engine, 'cli-fallback')
    assert.equal(untrackedRes.spawned, true)
    assert.equal(untrackedRes.fallbackReason, 'untracked-changed')
    assert.equal(untrackedRes.parsed.status, 'added')
    await assertOracleParity(repoRoot, untrackedRes.parsed, untrackedRes.stagedOids, 'untracked-create')

    // Ignored file + `.gitignore` negation rule (`!important.log`) -> CLI fallback ('gitignore-changed')
    writeFileSync(join(repoRoot, 'debug.log'), 'ignored\n', 'utf8')
    writeFileSync(join(repoRoot, 'important.log'), 'negated\n', 'utf8')
    writeFileSync(join(repoRoot, '.gitignore'), '*.log\n!important.log\n', 'utf8')
    const ignoreRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: [join(repoRoot, '.gitignore')]
    })
    assert.equal(ignoreRes.engine, 'cli-fallback')
    assert.equal(ignoreRes.spawned, true)
    assert.equal(ignoreRes.fallbackReason, 'gitignore-changed')
    await assertOracleParity(repoRoot, ignoreRes.parsed, ignoreRes.stagedOids, 'gitignore-negation')
    assert.ok(ignoreRes.parsed.files.some((f) => f.filename === 'important.log' && f.changeType === 'untracked'))
    assert.ok(!ignoreRes.parsed.files.some((f) => f.filename === 'debug.log'))

    // Silent-watcher untracked file creation (reconcile with NO hints) -> caught via dir-mtime shift!
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', '.gitignore'])
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'revalidate' })
    const spawnsBeforeSilent = cliSpawns

    writeFileSync(join(repoRoot, 'silent-file.txt'), 'missed by watcher\n', 'utf8')
    const silentRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'reconcile'
    })
    assert.equal(silentRes.engine, 'cli-fallback')
    assert.equal(silentRes.spawned, true)
    assert.equal(silentRes.fallbackReason, 'dir-mtime-changed')
    assert.equal(cliSpawns, spawnsBeforeSilent + 1)
    await assertOracleParity(repoRoot, silentRes.parsed, silentRes.stagedOids, 'silent-untracked')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U05: core.autocrlf=true, Windows unset coreAutocrlfExplicit, and .gitattributes filters trigger CLI fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u05-'))
  try {
    // 1. Explicit core.autocrlf = true
    const crlfRepo = initRepo(join(base, 'crlf-true'))
    runGitSync(crlfRepo.repoRoot, ['config', 'core.autocrlf', 'true'])
    const crlfEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await crlfEngine.computeStatus({
      cwd: crlfRepo.repoRoot,
      repoRoot: crlfRepo.repoRoot,
      gitDir: crlfRepo.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(crlfRepo.repoRoot, 'a.txt'), 'alpha\r\n', 'utf8')
    const crlfRes = await crlfEngine.computeStatus({
      cwd: crlfRepo.repoRoot,
      repoRoot: crlfRepo.repoRoot,
      gitDir: crlfRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(crlfRes.engine, 'cli-fallback')
    assert.equal(crlfRes.spawned, true)
    assert.equal(crlfRes.fallbackReason, 'autocrlf-enabled')
    await assertOracleParity(crlfRepo.repoRoot, crlfRes.parsed, crlfRes.stagedOids, 'autocrlf-true')

    // 2. Simulated win32 with unset local core.autocrlf (coreAutocrlfExplicit === false)
    const winUnsetRepo = initRepo(join(base, 'win-unset'))
    runGitSync(winUnsetRepo.repoRoot, ['config', '--unset', 'core.autocrlf'])
    const winEngine = new GitFastStatusEngine({
      runCliStatus: (root) => runCliStatusRaw(root),
      platform: 'win32'
    })
    await winEngine.computeStatus({
      cwd: winUnsetRepo.repoRoot,
      repoRoot: winUnsetRepo.repoRoot,
      gitDir: winUnsetRepo.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(winUnsetRepo.repoRoot, 'a.txt'), 'changed on win\n', 'utf8')
    const winUnsetRes = await winEngine.computeStatus({
      cwd: winUnsetRepo.repoRoot,
      repoRoot: winUnsetRepo.repoRoot,
      gitDir: winUnsetRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(winUnsetRes.engine, 'cli-fallback')
    assert.equal(winUnsetRes.spawned, true)
    assert.equal(winUnsetRes.fallbackReason, 'autocrlf-enabled')

    // Explicit `core.autocrlf = false` on win32 allows 0-spawn ts-fast!
    runGitSync(winUnsetRepo.repoRoot, ['config', 'core.autocrlf', 'false'])
    await winEngine.computeStatus({
      cwd: winUnsetRepo.repoRoot,
      repoRoot: winUnsetRepo.repoRoot,
      gitDir: winUnsetRepo.gitDir,
      trigger: 'revalidate'
    })
    writeFileSync(join(winUnsetRepo.repoRoot, 'a.txt'), 'changed again\n', 'utf8')
    const winExplicitRes = await winEngine.computeStatus({
      cwd: winUnsetRepo.repoRoot,
      repoRoot: winUnsetRepo.repoRoot,
      gitDir: winUnsetRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(winExplicitRes.engine, 'ts-fast')
    assert.equal(winExplicitRes.spawned, false)

    // 3. `.gitattributes` with filter= / text=auto
    const attrRepo = initRepo(join(base, 'gitattributes'), {
      'a.txt': 'alpha\n',
      '.gitattributes': '*.txt filter=custom\n'
    })
    const attrEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await attrEngine.computeStatus({
      cwd: attrRepo.repoRoot,
      repoRoot: attrRepo.repoRoot,
      gitDir: attrRepo.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(attrRepo.repoRoot, 'a.txt'), 'filtered edit\n', 'utf8')
    const attrRes = await attrEngine.computeStatus({
      cwd: attrRepo.repoRoot,
      repoRoot: attrRepo.repoRoot,
      gitDir: attrRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(attrRes.engine, 'cli-fallback')
    assert.equal(attrRes.spawned, true)
    assert.equal(attrRes.fallbackReason, 'gitattributes-filter')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U06: MERGE_HEAD active op, untargeted racy-git, submodule gitlink, and split-index fall back with exact reasons', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u06-'))
  try {
    // 1. Active MERGE_HEAD sentinel + untargeted racy-git
    const repo = initRepo(join(base, 'ops'))
    let fakeNow = Date.now()
    const engine = new GitFastStatusEngine({
      runCliStatus: (root) => runCliStatusRaw(root),
      racyGitGuardMs: 2_000,
      now: () => fakeNow
    })
    await engine.computeStatus({ cwd: repo.repoRoot, repoRoot: repo.repoRoot, gitDir: repo.gitDir, trigger: 'attach' })

    // Untargeted reconcile immediately after index write (< 2000 ms) -> racy-git fallback
    const racyRes = await engine.computeStatus({
      cwd: repo.repoRoot,
      repoRoot: repo.repoRoot,
      gitDir: repo.gitDir,
      trigger: 'reconcile',
      now: fakeNow
    })
    assert.equal(racyRes.engine, 'cli-fallback')
    assert.equal(racyRes.spawned, true)
    assert.equal(racyRes.fallbackReason, 'racy-git')

    // Advance clock well past racy-git window -> clean untargeted reconcile uses ts-fast!
    fakeNow += 10_000
    const postRacyRes = await engine.computeStatus({
      cwd: repo.repoRoot,
      repoRoot: repo.repoRoot,
      gitDir: repo.gitDir,
      trigger: 'reconcile',
      now: fakeNow
    })
    assert.equal(postRacyRes.engine, 'ts-fast')
    assert.equal(postRacyRes.spawned, false)

    // Create MERGE_HEAD sentinel -> active-git-operation fallback
    const headOid = runGitSync(repo.repoRoot, ['rev-parse', 'HEAD']).trim()
    writeFileSync(join(repo.gitDir, 'MERGE_HEAD'), `${headOid}\n`, 'utf8')
    const mergeRes = await engine.computeStatus({
      cwd: repo.repoRoot,
      repoRoot: repo.repoRoot,
      gitDir: repo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt'],
      now: fakeNow
    })
    assert.equal(mergeRes.engine, 'cli-fallback')
    assert.equal(mergeRes.spawned, true)
    assert.equal(mergeRes.fallbackReason, 'active-git-operation')

    // 2. Submodule gitlink (`160000`) -> submodule-changed fallback
    const parent = initRepo(join(base, 'parent'))
    const subOrigin = initRepo(join(base, 'sub-origin'), { 'sub.txt': 'sub\n' })
    runGitSync(parent.repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin.repoRoot, 'libs/sub'])
    runGitSync(parent.repoRoot, ['commit', '-m', 'add submodule'])

    const subEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await subEngine.computeStatus({
      cwd: parent.repoRoot,
      repoRoot: parent.repoRoot,
      gitDir: parent.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(parent.repoRoot, 'a.txt'), 'parent edit\n', 'utf8')
    const subRes = await subEngine.computeStatus({
      cwd: parent.repoRoot,
      repoRoot: parent.repoRoot,
      gitDir: parent.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(subRes.engine, 'cli-fallback')
    assert.equal(subRes.spawned, true)
    assert.equal(subRes.fallbackReason, 'submodule-changed')
    await assertOracleParity(parent.repoRoot, subRes.parsed, subRes.stagedOids, 'submodule-fallback')

    // 3. Split-index (`git update-index --split-index`) -> split-index fallback
    const splitRepo = initRepo(join(base, 'split'))
    runGitSync(splitRepo.repoRoot, ['update-index', '--split-index'])
    const splitEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await splitEngine.computeStatus({
      cwd: splitRepo.repoRoot,
      repoRoot: splitRepo.repoRoot,
      gitDir: splitRepo.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(splitRepo.repoRoot, 'a.txt'), 'split edit\n', 'utf8')
    const splitRes = await splitEngine.computeStatus({
      cwd: splitRepo.repoRoot,
      repoRoot: splitRepo.repoRoot,
      gitDir: splitRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(splitRes.engine, 'cli-fallback')
    assert.equal(splitRes.spawned, true)
    assert.equal(splitRes.fallbackReason, 'split-index')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U07: POSIX symlink (0o120000) target change and restore stay 0-spawn with oracle parity', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink test skipped on win32')
    return
  }
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u07-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    symlinkSync('a.txt', join(repoRoot, 'link.txt'))
    runGitSync(repoRoot, ['add', 'link.txt'])
    runGitSync(repoRoot, ['commit', '-m', 'add symlink'])

    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    const spawnsAfterAttach = cliSpawns

    // Retarget symlink -> modified, 0 spawns
    unlinkSync(join(repoRoot, 'link.txt'))
    symlinkSync('src/b.txt', join(repoRoot, 'link.txt'))
    const modLink = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['link.txt']
    })
    assert.equal(modLink.engine, 'ts-fast')
    assert.equal(modLink.spawned, false)
    assert.equal(modLink.parsed.status, 'modified')
    await assertOracleParity(repoRoot, modLink.parsed, modLink.stagedOids, 'symlink-modified')

    // Restore original symlink target -> clean, 0 spawns
    unlinkSync(join(repoRoot, 'link.txt'))
    symlinkSync('a.txt', join(repoRoot, 'link.txt'))
    const cleanLink = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['link.txt']
    })
    assert.equal(cleanLink.engine, 'ts-fast')
    assert.equal(cleanLink.spawned, false)
    assert.equal(cleanLink.parsed.status, 'clean')
    await assertOracleParity(repoRoot, cleanLink.parsed, cleanLink.stagedOids, 'symlink-restored')
    assert.equal(cliSpawns, spawnsAfterAttach)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U08: AheadBehindPairCache (H,U) hits, H===U zero-spawn push transition, and index/HEAD mutation re-anchor', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u08-'))
  try {
    const bareRemote = join(base, 'remote.git')
    mkdirSync(bareRemote, { recursive: true })
    runGitSync(bareRemote, ['init', '--bare', '-b', 'main'])

    const { repoRoot, gitDir } = initRepo(join(base, 'local'))
    runGitSync(repoRoot, ['remote', 'add', 'origin', bareRemote])
    runGitSync(repoRoot, ['push', '-u', 'origin', 'main'])

    // Make 1 local commit ahead of origin/main
    writeFileSync(join(repoRoot, 'a.txt'), 'commit 2\n', 'utf8')
    runGitSync(repoRoot, ['add', 'a.txt'])
    runGitSync(repoRoot, ['commit', '-m', 'ahead 1'])

    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })

    // Cold attach runs 1 CLI status and caches (H, U) -> { ahead: 1, behind: 0 }
    const first = await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    assert.equal(first.parsed.ahead, 1)
    assert.equal(first.parsed.behind, 0)
    assert.equal(engine.getStats().aheadBehindCacheSize, 1)
    const spawnsAfterAttach = cliSpawns

    // Edit tracked file -> uses cached (H, U) with 0 spawns and preserves ahead=1, behind=0!
    writeFileSync(join(repoRoot, 'a.txt'), 'commit 2 edited\n', 'utf8')
    const editAhead = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(editAhead.engine, 'ts-fast')
    assert.equal(editAhead.spawned, false)
    assert.equal(editAhead.parsed.ahead, 1)
    assert.equal(editAhead.parsed.behind, 0)
    await assertOracleParity(repoRoot, editAhead.parsed, editAhead.stagedOids, 'ahead-1-cached-edit')
    assert.equal(cliSpawns, spawnsAfterAttach)

    // Push advances origin/main so H === U without moving HEAD or index -> 0-spawn flip to ahead=0!
    runGitSync(repoRoot, ['push', 'origin', 'main'])
    const postPush = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(postPush.engine, 'ts-fast')
    assert.equal(postPush.spawned, false)
    assert.equal(postPush.parsed.ahead, 0)
    assert.equal(postPush.parsed.behind, 0)
    await assertOracleParity(repoRoot, postPush.parsed, postPush.stagedOids, 'post-push-H-eq-U')
    assert.equal(cliSpawns, spawnsAfterAttach)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U09: pluggable Phase 4B NativeGitSidecarAdapter slot, forceCli bypass, fault fallback, and disposeAll', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u09-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    let cliSpawns = 0
    let sidecarCalls = 0
    let sidecarDisposed = false
    let sidecarShouldFail = false

    const fakeSidecar: NativeGitSidecarAdapter = {
      name: 'fake-gix-sidecar',
      isAvailable: () => true,
      computeStatus: async (req: NativeSidecarStatusRequest): Promise<NativeSidecarStatusResponse | null> => {
        sidecarCalls += 1
        if (sidecarShouldFail) {
          throw new Error('simulated sidecar crash')
        }
        const raw = await runCliStatusRaw(req.repoRoot)
        return {
          ok: true,
          parsed: parseStatusPorcelainV2Z(raw, req.repoRoot),
          durationMs: 2
        }
      },
      dispose: async () => {
        sidecarDisposed = true
      }
    }

    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      },
      nativeSidecar: fakeSidecar
    })

    // Cold attach routes through sidecar -> 0 CLI spawns, anchors baseline!
    const res1 = await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    assert.equal(res1.engine, 'gix-sidecar')
    assert.equal(res1.spawned, false)
    assert.equal(sidecarCalls, 1)
    assert.equal(cliSpawns, 0)

    // Subsequent tracked edit hits ts-fast directly (0 sidecar calls, 0 CLI spawns)!
    writeFileSync(join(repoRoot, 'a.txt'), 'via ts-fast after sidecar anchor\n', 'utf8')
    const res2 = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(res2.engine, 'ts-fast')
    assert.equal(res2.spawned, false)
    assert.equal(sidecarCalls, 1)
    assert.equal(cliSpawns, 0)
    await assertOracleParity(repoRoot, res2.parsed, res2.stagedOids, 'ts-fast-after-sidecar')

    // forceCli: true bypasses sidecar and invokes CLI directly
    const res3 = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'focus-resync',
      forceCli: true
    })
    assert.equal(res3.engine, 'cli-fallback')
    assert.equal(res3.spawned, true)
    assert.equal(cliSpawns, 1)
    assert.equal(sidecarCalls, 1)

    // Sidecar crash degrades transparently to CLI without rejecting
    sidecarShouldFail = true
    const res4 = await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'revalidate' })
    assert.equal(res4.engine, 'cli-fallback')
    assert.equal(res4.spawned, true)
    assert.equal(sidecarCalls, 2)
    assert.equal(cliSpawns, 2)

    await engine.disposeAll()
    assert.equal(sidecarDisposed, true)
    assert.equal(engine.getStats().baselineCount, 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U10: pure path/hazard/assembly helpers and static worker-thread import safety audit', () => {
  // Cross-platform hint path normalization
  assert.equal(toRepoRelativeHintPath('/repo/src/a.ts', '/repo', 'linux'), 'src/a.ts')
  assert.equal(toRepoRelativeHintPath('/private/var/repo/a.ts', '/var/repo', 'darwin'), 'a.ts')
  assert.equal(toRepoRelativeHintPath('/var/repo/a.ts', '/private/var/repo', 'darwin'), 'a.ts')
  assert.equal(toRepoRelativeHintPath('C:\\Work\\Repo\\src\\a.ts', 'c:/work/repo', 'win32'), 'src/a.ts')
  assert.equal(toRepoRelativeHintPath('\\\\srv\\share\\repo\\a.ts', '//srv/share/repo', 'win32'), 'a.ts')
  assert.equal(toRepoRelativeHintPath('/other/file.ts', '/repo', 'linux'), null)
  assert.equal(toRepoRelativeHintPath('../escape.ts', '/repo', 'linux'), null)
  assert.equal(toRepoRelativeHintPath('/repo', '/repo', 'linux'), '')

  // Content hash hazard classifier
  assert.equal(
    classifyContentHashHazard(
      { hasTransformAttributes: false, coreAutocrlf: 'false', coreAutocrlfExplicit: false, coreEol: null },
      'win32'
    ),
    'autocrlf-enabled'
  )
  assert.equal(
    classifyContentHashHazard(
      { hasTransformAttributes: false, coreAutocrlf: 'false', coreAutocrlfExplicit: true, coreEol: null },
      'win32'
    ),
    null
  )
  assert.equal(
    classifyContentHashHazard(
      { hasTransformAttributes: true, coreAutocrlf: 'false', coreAutocrlfExplicit: true, coreEol: null },
      'darwin'
    ),
    'gitattributes-filter'
  )

  // Git blob SHA-1 matches known empty blob OID (`e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`)
  assert.equal(computeGitBlobSha1(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')

  // Combined XY assembly: `AM` -> added, `MD` -> mixed
  const amParsed = assembleParsedStatus({
    repoRoot: '/repo',
    branch: 'main',
    porcelainBranchOid: 'a'.repeat(40),
    ahead: 0,
    behind: 0,
    stagedFiles: [makeGitFileStatus({ filename: 'f.ts', status: 'A', changeType: 'staged', repoRoot: '/repo' })],
    conflictFiles: [],
    unstagedMap: new Map([['f.ts', 'M']]),
    untrackedFiles: []
  })
  assert.equal(amParsed.status, 'added')
  assert.equal(amParsed.files.length, 2)

  // Static worker-thread safety audit
  const src = readFileSync(resolve(process.cwd(), 'electron/main/git-fast-status-engine.ts'), 'utf8')
  assert.ok(src.includes('SPDX-License-Identifier: Apache-2.0'), 'missing SPDX header')
  assert.ok(!/from\s+['"]electron['"]/.test(src), 'must not import electron')
  assert.ok(!/from\s+['"](?:node:)?child_process['"]/.test(src), 'must not import child_process')
  assert.ok(!/from\s+['"]\.\/git-utils/.test(src), 'must not import git-utils')
})

test('FSE-U11: untargeted reconcile detects in-place edits to previously clean tracked files at 0 spawns (and respects cap)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u11-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', 'src/b.txt'])

    let cliSpawns = 0
    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        cliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })

    // Anchor clean baseline.
    const initRes = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'attach'
    })
    assert.equal(initRes.parsed.status, 'clean')
    const spawnsAfterAttach = cliSpawns

    // Overwrite a CLEAN tracked file in-place (directory mtime and `.git/index`
    // stay unchanged) and run UNTARGETED reconcile (no `changedPathsHint`, simulating
    // silent watcher / GSM-19 or focus-resync).
    writeFileSync(join(repoRoot, 'a.txt'), 'in-place edit while watcher silent\n', 'utf8')
    const recDirty = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'reconcile'
    })
    assert.equal(recDirty.engine, 'ts-fast')
    assert.equal(recDirty.spawned, false)
    assert.equal(recDirty.parsed.status, 'modified')
    assert.equal(recDirty.parsed.files.length, 1)
    assert.equal(recDirty.parsed.files[0].filename, 'a.txt')
    assert.equal(cliSpawns, spawnsAfterAttach)
    await assertOracleParity(repoRoot, recDirty.parsed, recDirty.stagedOids, 'untargeted-clean-to-dirty')

    // Overwrite back to original content in-place -> untargeted reconcile restores clean at 0 spawns.
    writeFileSync(join(repoRoot, 'a.txt'), 'alpha\n', 'utf8')
    const recClean = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'reconcile'
    })
    assert.equal(recClean.engine, 'ts-fast')
    assert.equal(recClean.spawned, false)
    assert.equal(recClean.parsed.status, 'clean')
    assert.equal(cliSpawns, spawnsAfterAttach)
    await assertOracleParity(repoRoot, recClean.parsed, recClean.stagedOids, 'untargeted-dirty-to-clean')

    // Capped untargeted scan (`maxUntargetedTrackedFiles: 1` for a 2-file repo) falls back cleanly.
    const cappedEngine = new GitFastStatusEngine({
      runCliStatus: (root) => runCliStatusRaw(root),
      maxUntargetedTrackedFiles: 1
    })
    await cappedEngine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    const cappedRes = await cappedEngine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'reconcile'
    })
    assert.equal(cappedRes.engine, 'cli-fallback')
    assert.equal(cappedRes.spawned, true)
    assert.equal(cappedRes.fallbackReason, 'index-too-large')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U12: file/symlink typechange (.T) falls back to CLI with exact parseStatusPorcelainV2Z parity', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink typechange test skipped on win32')
    return
  }
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u12-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    symlinkSync('a.txt', join(repoRoot, 'sym.txt'))
    runGitSync(repoRoot, ['add', 'sym.txt'])
    runGitSync(repoRoot, ['commit', '-m', 'add sym'])

    const engine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })

    // 1. Replace regular file `a.txt` with a symlink -> `.T` typechange -> CLI fallback
    unlinkSync(join(repoRoot, 'a.txt'))
    symlinkSync('src/b.txt', join(repoRoot, 'a.txt'))
    const fileToSym = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(fileToSym.engine, 'cli-fallback')
    assert.equal(fileToSym.spawned, true)
    assert.equal(fileToSym.fallbackReason, 'other')
    await assertOracleParity(repoRoot, fileToSym.parsed, fileToSym.stagedOids, 'typechange-file-to-symlink')

    // 2. Restore and replace symlink `sym.txt` with a regular file -> `.T` typechange -> CLI fallback
    runGitSync(repoRoot, ['checkout', '--', 'a.txt'])
    await engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'revalidate' })
    unlinkSync(join(repoRoot, 'sym.txt'))
    writeFileSync(join(repoRoot, 'sym.txt'), 'plain file now\n', 'utf8')
    const symToFile = await engine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['sym.txt']
    })
    assert.equal(symToFile.engine, 'cli-fallback')
    assert.equal(symToFile.spawned, true)
    assert.equal(symToFile.fallbackReason, 'other')
    await assertOracleParity(repoRoot, symToFile.parsed, symToFile.stagedOids, 'typechange-symlink-to-file')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U13: nested tracked .gitattributes transform rules and unhinted nested .gitignore edits trigger CLI fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u13-'))
  try {
    // 1. Nested tracked `src/.gitattributes` with filter=
    const attrRepo = initRepo(join(base, 'nested-attr'), {
      'a.txt': 'alpha\n',
      'src/b.txt': 'beta\n',
      'src/.gitattributes': '*.txt filter=custom\n'
    })
    const attrEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    await attrEngine.computeStatus({
      cwd: attrRepo.repoRoot,
      repoRoot: attrRepo.repoRoot,
      gitDir: attrRepo.gitDir,
      trigger: 'attach'
    })
    writeFileSync(join(attrRepo.repoRoot, 'src/b.txt'), 'beta edited\n', 'utf8')
    const nestedAttrRes = await attrEngine.computeStatus({
      cwd: attrRepo.repoRoot,
      repoRoot: attrRepo.repoRoot,
      gitDir: attrRepo.gitDir,
      trigger: 'watcher',
      changedPathsHint: ['src/b.txt']
    })
    assert.equal(nestedAttrRes.engine, 'cli-fallback')
    assert.equal(nestedAttrRes.spawned, true)
    assert.equal(nestedAttrRes.fallbackReason, 'gitattributes-filter')
    await assertOracleParity(attrRepo.repoRoot, nestedAttrRes.parsed, nestedAttrRes.stagedOids, 'nested-gitattributes')

    // 2. Unhinted in-place edit to nested tracked `src/.gitignore` (dir mtime unchanged!)
    const igRepo = initRepo(join(base, 'nested-ignore'), {
      'a.txt': 'alpha\n',
      'src/.gitignore': '*.log\n',
      'src/b.txt': 'beta\n'
    })
    // Pre-create ignored `src/keep.log` BEFORE anchoring so dir mtime will not change when `.gitignore` edits in-place.
    writeFileSync(join(igRepo.repoRoot, 'src/keep.log'), 'secret\n', 'utf8')
    ageIndexAndFilesPastRacyWindow(igRepo.repoRoot, ['a.txt', 'src/.gitignore', 'src/b.txt'])

    const igEngine = new GitFastStatusEngine({ runCliStatus: (root) => runCliStatusRaw(root) })
    const anchored = await igEngine.computeStatus({
      cwd: igRepo.repoRoot,
      repoRoot: igRepo.repoRoot,
      gitDir: igRepo.gitDir,
      trigger: 'attach'
    })
    assert.equal(anchored.parsed.status, 'clean')

    // Edit `src/.gitignore` in-place to negate `keep.log`, then run UNTARGETED reconcile.
    writeFileSync(join(igRepo.repoRoot, 'src/.gitignore'), '*.log\n!keep.log\n', 'utf8')
    const nestedIgRes = await igEngine.computeStatus({
      cwd: igRepo.repoRoot,
      repoRoot: igRepo.repoRoot,
      gitDir: igRepo.gitDir,
      trigger: 'reconcile'
    })
    assert.equal(nestedIgRes.engine, 'cli-fallback')
    assert.equal(nestedIgRes.spawned, true)
    assert.equal(nestedIgRes.fallbackReason, 'gitignore-changed')
    assert.ok(nestedIgRes.parsed.files.some((f) => f.filename === 'src/keep.log' && f.changeType === 'untracked'))
    await assertOracleParity(igRepo.repoRoot, nestedIgRes.parsed, nestedIgRes.stagedOids, 'nested-gitignore-unhinted')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U14: overlapping computeStatus + clear/disposeAll never resurrects baselines or ahead/behind cache', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u14-'))
  try {
    const bareRemote = join(base, 'remote.git')
    mkdirSync(bareRemote, { recursive: true })
    runGitSync(bareRemote, ['init', '--bare', '-b', 'main'])

    const { repoRoot, gitDir } = initRepo(join(base, 'local'))
    runGitSync(repoRoot, ['remote', 'add', 'origin', bareRemote])
    runGitSync(repoRoot, ['push', '-u', 'origin', 'main'])
    writeFileSync(join(repoRoot, 'a.txt'), 'ahead commit\n', 'utf8')
    runGitSync(repoRoot, ['add', 'a.txt'])
    runGitSync(repoRoot, ['commit', '-m', 'ahead 1'])

    const gate: {
      releaseCli: (() => void) | null
      cliStartedResolve: (() => void) | null
    } = {
      releaseCli: null,
      cliStartedResolve: null
    }
    let cliStarted = new Promise<void>((r) => {
      gate.cliStartedResolve = r
    })

    const engine = new GitFastStatusEngine({
      runCliStatus: async (root) => {
        const raw = await runCliStatusRaw(root)
        gate.cliStartedResolve?.()
        await new Promise<void>((resolveGate) => {
          gate.releaseCli = resolveGate
        })
        return raw
      }
    })

    // 1. Overlapping attach + clear(repoRoot) -> must NOT resurrect baseline
    const inFlight1 = engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    await cliStarted
    engine.clear(repoRoot)
    assert.equal(engine.getStats().baselineCount, 0)
    gate.releaseCli?.()
    const res1 = await inFlight1
    assert.equal(res1.parsed.ahead, 1)
    assert.equal(engine.getStats().baselineCount, 0, 'cleared baseline must not be resurrected')

    // 2. Overlapping attach + disposeAll() -> must NOT resurrect baseline OR aheadBehindCache
    cliStarted = new Promise<void>((r) => {
      gate.cliStartedResolve = r
    })
    const inFlight2 = engine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    await cliStarted
    await engine.disposeAll()
    assert.equal(engine.getStats().baselineCount, 0)
    assert.equal(engine.getStats().aheadBehindCacheSize, 0)
    gate.releaseCli?.()
    await inFlight2
    assert.equal(engine.getStats().baselineCount, 0, 'disposed baseline must not be resurrected')
    assert.equal(engine.getStats().aheadBehindCacheSize, 0, 'disposed ahead/behind cache must not be resurrected')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('FSE-U15: isIndexMtimeRacy guards local racy window and handles sustained SMB future clock skew cleanly', () => {
  // Normal local clock: [0, 2000) is racy, >= 2000 is non-racy.
  assert.equal(isIndexMtimeRacy(13_001, 15_000, 2_000, 10_000), true)
  assert.equal(isIndexMtimeRacy(13_000, 15_000, 2_000, 10_000), false)

  // Near-zero future skew (-1000 ms, |delta| < 2000) stays conservatively racy.
  assert.equal(isIndexMtimeRacy(16_000, 15_000, 2_000, 10_000), true)

  // Sustained SMB future clock skew (+10 s ahead):
  //   - within 2 s of CLI anchor -> still racy
  //   - >= 2 s after CLI anchor -> non-racy so ts-fast is not permanently defeated
  assert.equal(isIndexMtimeRacy(25_000, 11_500, 2_000, 10_000), true)
  assert.equal(isIndexMtimeRacy(25_000, 12_000, 2_000, 10_000), false)
  assert.equal(isIndexMtimeRacy(25_000, 15_000, 2_000, 10_000), false)
})

test('FSE-U16: win32 SMB repos match whole-second mtime + size (Option A1 checkstat=minimal parity) without sub-second nsec churn', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-fse-u16-'))
  try {
    const { repoRoot, gitDir } = initRepo(join(base, 'repo'))
    // Unset local `core.autocrlf` so win32's hash-hazard guard triggers CLI fallback
    // whenever `isStatCleanNonRacy` returns false — proving whether the stat-clean
    // shortcut itself matched without reading file bytes.
    runGitSync(repoRoot, ['config', '--unset', 'core.autocrlf'])
    ageIndexAndFilesPastRacyWindow(repoRoot, ['a.txt', 'src/b.txt'])

    const diskStat = statSync(join(repoRoot, 'a.txt'), { bigint: true })
    const diskMtimeSec = Number(diskStat.mtimeNs / 1_000_000_000n) >>> 0
    const diskMtimeNsec = Number(diskStat.mtimeNs % 1_000_000_000n) >>> 0
    // Linux ext4 1ns precision differing from Windows FILETIME 100ns quantization.
    const linuxMtimeNsec = diskMtimeNsec === 452_662_943 ? 452_662_944 : 452_662_943

    // 1. win32 + SMB repo -> whole-second mtimeSec + size match stays 0-spawn `ts-fast`.
    let smbCliSpawns = 0
    const smbEngine = new GitFastStatusEngine({
      platform: 'win32',
      isSmbRepo: () => true,
      runCliStatus: async (root) => {
        smbCliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })
    const smbAnchor = await smbEngine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'attach'
    })
    assert.equal(smbAnchor.parsed.status, 'clean')
    const smbBaseline = smbEngine.getBaseline(repoRoot)
    assert.ok(smbBaseline)
    const smbEntryA = smbBaseline.trackedEntries.get('a.txt')
    assert.ok(smbEntryA)
    smbBaseline.trackedEntries.set('a.txt', {
      ...smbEntryA,
      mtimeSec: diskMtimeSec,
      mtimeNsec: linuxMtimeNsec
    })
    const smbSpawnsAfterAttach = smbCliSpawns
    const smbRes = await smbEngine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(smbRes.engine, 'ts-fast')
    assert.equal(smbRes.spawned, false)
    assert.equal(smbRes.parsed.status, 'clean')
    assert.equal(smbCliSpawns, smbSpawnsAfterAttach)

    // 2. win32 + local NTFS repo (`isSmbRepo: false`) -> sub-second nsec mismatch
    //    still misses stat-clean shortcut and delegates conservatively to CLI.
    let localCliSpawns = 0
    const localEngine = new GitFastStatusEngine({
      platform: 'win32',
      isSmbRepo: () => false,
      runCliStatus: async (root) => {
        localCliSpawns += 1
        return await runCliStatusRaw(root)
      }
    })
    await localEngine.computeStatus({ cwd: repoRoot, repoRoot, gitDir, trigger: 'attach' })
    const localBaseline = localEngine.getBaseline(repoRoot)
    assert.ok(localBaseline)
    const localEntryA = localBaseline.trackedEntries.get('a.txt')
    assert.ok(localEntryA)
    localBaseline.trackedEntries.set('a.txt', {
      ...localEntryA,
      mtimeSec: diskMtimeSec,
      mtimeNsec: linuxMtimeNsec
    })
    const localSpawnsAfterAttach = localCliSpawns
    const localRes = await localEngine.computeStatus({
      cwd: repoRoot,
      repoRoot,
      gitDir,
      trigger: 'watcher',
      changedPathsHint: ['a.txt']
    })
    assert.equal(localRes.engine, 'cli-fallback')
    assert.equal(localRes.spawned, true)
    assert.equal(localCliSpawns, localSpawnsAfterAttach + 1)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
