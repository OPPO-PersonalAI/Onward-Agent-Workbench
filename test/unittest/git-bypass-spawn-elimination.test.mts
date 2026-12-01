/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-bypass-spawn-elimination.test.mts
 *
 * Verifies Layer 4A Wave 2 repo-wide bypass spawn elimination & dead-code cleanup:
 *   - `resolveGitlinkRelPathsFastPath`: 0-spawn `.git/index` mode-160000 discovery
 *     matching `git ls-files -s -z`, with clean CLI fallback on corrupt / split index
 *   - `resolveGitRepoMetaFastPath`: 0-spawn pure-FS `getGitRepoMeta` resolution
 *     across normal repo, nested subdir, linked worktree, submodule, and non-repo,
 *     with clean CLI fallback on `GIT_DIR`, bare repo, inside `.git`, and missing cwd
 *   - `resolveTerminalGitInfoFromMirrorSnapshot`: pure adapter mapping live
 *     `MirrorState` to `TerminalGitInfo` (clean / dirty / non-repo / null fallback)
 *   - Worker-thread import safety and dead-worker removal verification
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  resolveGitRepoMetaFastPath,
  resolveGitlinkRelPathsFastPath,
  resolveTerminalGitInfoFromMirrorSnapshot
} from '../../electron/main/git-bypass-fastpath.ts'
import {
  collectSubmoduleSnapshotsFromDisk,
  parseGitlinkPathsFromLsFilesZ
} from '../../electron/main/git-submodule-disk-discovery.ts'
import type { MirrorState } from '../../electron/main/git-state-mirror-types.ts'

function gitSync(cwd: string, args: string[], extraEnv?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv
    }
  })
}

function initTempRepo(
  parentDir: string,
  name: string,
  options: { withInitialCommit?: boolean } = {}
): string {
  const dir = join(parentDir, name)
  mkdirSync(dir, { recursive: true })
  gitSync(dir, ['init', '-b', 'main'])
  // Pin line endings in local config before adding files for Windows parity.
  gitSync(dir, ['config', 'core.autocrlf', 'false'])
  gitSync(dir, ['config', 'core.safecrlf', 'false'])
  gitSync(dir, ['config', 'user.name', 'Test Author'])
  gitSync(dir, ['config', 'user.email', 'test@example.com'])

  if (options.withInitialCommit !== false) {
    writeFileSync(join(dir, 'README.md'), 'initial\n', 'utf8')
    gitSync(dir, ['add', 'README.md'])
    gitSync(dir, ['commit', '-m', 'initial commit'])
  }
  return dir
}

function cliListGitlinks(repoRoot: string): string[] {
  const stdout = gitSync(repoRoot, ['ls-files', '-s', '-z'])
  return parseGitlinkPathsFromLsFilesZ(stdout)
}

function normReal(p: string): string {
  return realpathSync(p).replace(/\\/g, '/')
}

function makeMirrorState(overrides: Partial<MirrorState> = {}): MirrorState {
  return {
    cwd: '/repo',
    repoRoot: '/repo',
    repoName: 'repo',
    branch: 'main',
    branchOid: 'a'.repeat(40),
    status: 'clean',
    files: [],
    capturedAt: 1000,
    changeFingerprint: 'fp-1',
    generation: 1,
    repoProbe: 'ok',
    ...overrides
  }
}

// ---------------------------------------------------------------------------
// 1. Gitlink (mode 160000) 0-spawn fast-path + fallback
// ---------------------------------------------------------------------------

test('BSE-U01: resolveGitlinkRelPathsFastPath discovers 160000 gitlinks from .git/index with 0 CLI spawns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-bse-gitlink-'))
  try {
    // Prepare parent repo + declared submodule source + undeclared nested repo.
    const parent = initTempRepo(root, 'parent')
    const subOrigin = initTempRepo(root, 'sub-origin')

    // Add declared submodule via file protocol (requires allow_protocol=file).
    gitSync(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'deps/declared-sub'])
    gitSync(parent, ['commit', '-m', 'add declared submodule'])

    // Add an undeclared nested repo as a raw gitlink (no .gitmodules entry).
    const nested = initTempRepo(parent, 'vendor/undeclared-sub')
    assert.ok(existsSync(join(nested, '.git')))
    gitSync(parent, ['add', 'vendor/undeclared-sub'])
    gitSync(parent, ['commit', '-m', 'add undeclared nested gitlink'])

    const expectedCli = cliListGitlinks(parent)
    assert.deepEqual(expectedCli, ['deps/declared-sub', 'vendor/undeclared-sub'])

    let cliCalls = 0
    const cliFallback = async (repoRoot: string): Promise<string[]> => {
      cliCalls += 1
      return cliListGitlinks(repoRoot)
    }

    // Fast-path with explicit gitDir -> 0 spawns!
    const withGitDir = await resolveGitlinkRelPathsFastPath({
      repoRoot: parent,
      gitDir: join(parent, '.git'),
      gitExecutable: 'git',
      cliFallback
    })
    assert.equal(withGitDir.source, 'index-fastpath')
    assert.equal(withGitDir.fallbackReason, null)
    assert.deepEqual(withGitDir.paths, expectedCli)
    assert.equal(cliCalls, 0)

    // Fast-path with omitted gitDir (auto-resolves via discoverGitRepoFs) -> 0 spawns!
    const autoDiscover = await resolveGitlinkRelPathsFastPath({
      repoRoot: parent,
      gitDir: null,
      gitExecutable: 'git',
      cliFallback
    })
    assert.equal(autoDiscover.source, 'index-fastpath')
    assert.deepEqual(autoDiscover.paths, expectedCli)
    assert.equal(cliCalls, 0)

    // Verify full snapshot disk discovery integrates both declared & undeclared gitlinks.
    const snapshots = await collectSubmoduleSnapshotsFromDisk(parent, {
      extraGitlinkPaths: withGitDir.paths
    })
    const snapshotPaths = snapshots.map((s) => s.path).sort()
    assert.deepEqual(snapshotPaths, ['deps/declared-sub', 'vendor/undeclared-sub'])
    const undeclared = snapshots.find((s) => s.path === 'vendor/undeclared-sub')
    assert.equal(undeclared?.declaredInGitmodules, false)
    assert.equal(undeclared?.isValidRepo, true)

    // Unborn repo (no `.git/index` yet) returns empty list with 0 CLI spawns.
    const unborn = initTempRepo(root, 'unborn', { withInitialCommit: false })
    const unbornRes = await resolveGitlinkRelPathsFastPath({
      repoRoot: unborn,
      gitDir: join(unborn, '.git'),
      gitExecutable: 'git',
      cliFallback
    })
    assert.equal(unbornRes.source, 'index-fastpath')
    assert.deepEqual(unbornRes.paths, [])
    assert.equal(cliCalls, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('BSE-U02: resolveGitlinkRelPathsFastPath falls back cleanly to CLI on split-index, corrupt index, or missing gitDir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-bse-gitlink-fb-'))
  try {
    // 1. Split-index repository -> index parser reports `split-index` -> falls back to CLI.
    const splitRepo = initTempRepo(root, 'split-repo')
    const nested = initTempRepo(splitRepo, 'sub-link')
    assert.ok(existsSync(join(nested, '.git')))
    gitSync(splitRepo, ['add', 'sub-link'])
    gitSync(splitRepo, ['commit', '-m', 'add gitlink'])
    gitSync(splitRepo, ['update-index', '--split-index'])

    let cliCalls = 0
    const splitRes = await resolveGitlinkRelPathsFastPath({
      repoRoot: splitRepo,
      gitDir: join(splitRepo, '.git'),
      gitExecutable: 'git',
      cliFallback: async (repoRoot) => {
        cliCalls += 1
        return cliListGitlinks(repoRoot)
      }
    })
    assert.equal(splitRes.source, 'cli-fallback')
    assert.equal(splitRes.fallbackReason, 'split-index')
    assert.deepEqual(splitRes.paths, ['sub-link'])
    assert.equal(cliCalls, 1)

    // 2. Corrupt `.git/index` -> falls back cleanly without throwing.
    const corruptRepo = initTempRepo(root, 'corrupt-repo')
    writeFileSync(join(corruptRepo, '.git', 'index'), Buffer.from('NOT_A_VALID_INDEX'))
    let corruptCliCalls = 0
    const corruptRes = await resolveGitlinkRelPathsFastPath({
      repoRoot: corruptRepo,
      gitDir: join(corruptRepo, '.git'),
      gitExecutable: 'git',
      cliFallback: async () => {
        corruptCliCalls += 1
        return ['recovered/sub']
      }
    })
    assert.equal(corruptRes.source, 'cli-fallback')
    assert.ok(corruptRes.fallbackReason !== null)
    assert.deepEqual(corruptRes.paths, ['recovered/sub'])
    assert.equal(corruptCliCalls, 1)

    // 3. Non-repo directory with omitted gitDir -> falls back cleanly.
    const nonRepo = join(root, 'plain-dir')
    mkdirSync(nonRepo, { recursive: true })
    let nonRepoCliCalls = 0
    const nonRepoRes = await resolveGitlinkRelPathsFastPath({
      repoRoot: nonRepo,
      gitDir: null,
      gitExecutable: 'git',
      cliFallback: async () => {
        nonRepoCliCalls += 1
        return []
      }
    })
    assert.equal(nonRepoRes.source, 'cli-fallback')
    assert.equal(nonRepoRes.fallbackReason, 'not-a-repo')
    assert.deepEqual(nonRepoRes.paths, [])
    assert.equal(nonRepoCliCalls, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. `getGitRepoMeta` 0-spawn pure-FS fast-path + fallback
// ---------------------------------------------------------------------------

test('BSE-U03: resolveGitRepoMetaFastPath resolves repo root, subdir, linked worktree, submodule, and non-repo with 0 CLI rev-parse spawns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-bse-meta-'))
  try {
    const repo = initTempRepo(root, 'repo')
    const subDir = join(repo, 'packages', 'core')
    mkdirSync(subDir, { recursive: true })

    const wtDir = join(root, 'linked-wt')
    gitSync(repo, ['worktree', 'add', '-b', 'wt-branch', wtDir])

    const subOrigin = initTempRepo(root, 'sub-origin')
    gitSync(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'mods/sub'])
    gitSync(repo, ['commit', '-m', 'add submodule'])
    const subModDir = join(repo, 'mods', 'sub')

    const nonRepo = join(root, 'not-a-repo')
    mkdirSync(nonRepo, { recursive: true })

    let cliCalls = 0
    const failIfCalled = async () => {
      cliCalls += 1
      throw new Error('CLI rev-parse fallback should not run on fast-path cases')
    }

    const assertMatchesCliRevParse = async (targetDir: string): Promise<void> => {
      const cliOut = gitSync(targetDir, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir']).trim()
      const lines = cliOut.split(/\r?\n/)
      assert.equal(lines[0]?.trim(), 'true')
      const cliRoot = normReal(lines[1]!.trim())
      const cliGitDir = normReal(resolve(targetDir, lines[2]!.trim()))

      const res = await resolveGitRepoMetaFastPath({
        cwd: targetDir,
        gitExecutable: 'git',
        cliFallback: failIfCalled
      })
      assert.equal(res.source, 'fs-fastpath')
      assert.equal(res.fallbackReason, null)
      assert.equal(res.meta.isRepo, true)
      assert.equal(res.meta.probeState, 'ok')
      assert.equal(res.meta.gitExecutable, 'git')
      assert.equal(normReal(res.meta.repoRoot!), cliRoot)
      assert.equal(normReal(res.meta.gitDir!), cliGitDir)
    }

    await assertMatchesCliRevParse(repo)
    await assertMatchesCliRevParse(subDir)
    await assertMatchesCliRevParse(wtDir)
    await assertMatchesCliRevParse(subModDir)

    // Non-repo resolves with 0 spawns as `isRepo: false, probeState: 'not-repo'`.
    const nonRepoRes = await resolveGitRepoMetaFastPath({
      cwd: nonRepo,
      gitExecutable: 'git',
      cliFallback: failIfCalled
    })
    assert.equal(nonRepoRes.source, 'fs-fastpath')
    assert.equal(nonRepoRes.meta.isRepo, false)
    assert.equal(nonRepoRes.meta.repoRoot, null)
    assert.equal(nonRepoRes.meta.gitDir, null)
    assert.equal(nonRepoRes.meta.probeState, 'not-repo')
    assert.equal(cliCalls, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('BSE-U04: resolveGitRepoMetaFastPath falls back to CLI on GIT_DIR env override, bare repo, inside .git, and missing cwd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-bse-meta-fb-'))
  try {
    const repo = initTempRepo(root, 'repo')
    const bareRepo = join(root, 'bare.git')
    mkdirSync(bareRepo, { recursive: true })
    gitSync(bareRepo, ['init', '--bare', '-b', 'main'])

    const sentinelMeta = {
      gitExecutable: 'git',
      repoRoot: null,
      gitDir: null,
      isRepo: false,
      probeState: 'not-repo' as const
    }

    // 1. GIT_DIR env override.
    let calls = 0
    const envRes = await resolveGitRepoMetaFastPath({
      cwd: repo,
      gitExecutable: 'git',
      env: { ...process.env, GIT_DIR: join(repo, '.git') },
      cliFallback: async () => {
        calls += 1
        return { ...sentinelMeta, isRepo: true, repoRoot: repo, gitDir: join(repo, '.git'), probeState: 'ok' }
      }
    })
    assert.equal(envRes.source, 'cli-fallback')
    assert.equal(envRes.fallbackReason, 'env-override')
    assert.equal(calls, 1)

    // 2. Bare repository.
    const bareRes = await resolveGitRepoMetaFastPath({
      cwd: bareRepo,
      gitExecutable: 'git',
      cliFallback: async () => {
        calls += 1
        return sentinelMeta
      }
    })
    assert.equal(bareRes.source, 'cli-fallback')
    assert.equal(bareRes.fallbackReason, 'bare')
    assert.equal(calls, 2)

    // 3. Inside `.git` directory.
    const insideGitRes = await resolveGitRepoMetaFastPath({
      cwd: join(repo, '.git'),
      gitExecutable: 'git',
      cliFallback: async () => {
        calls += 1
        return sentinelMeta
      }
    })
    assert.equal(insideGitRes.source, 'cli-fallback')
    assert.equal(insideGitRes.fallbackReason, 'bare')
    assert.equal(calls, 3)

    // 4. Nonexistent directory.
    const missingRes = await resolveGitRepoMetaFastPath({
      cwd: join(root, 'does-not-exist'),
      gitExecutable: 'git',
      cliFallback: async () => {
        calls += 1
        return { ...sentinelMeta, probeState: 'error' }
      }
    })
    assert.equal(missingRes.source, 'cli-fallback')
    assert.equal(missingRes.fallbackReason, 'error')
    assert.equal(missingRes.meta.probeState, 'error')
    assert.equal(calls, 4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. MirrorSnapshot -> TerminalGitInfo adapter
// ---------------------------------------------------------------------------

test('BSE-U05: resolveTerminalGitInfoFromMirrorSnapshot matches TerminalGitInfo contract across clean, dirty, non-repo, and fallback states', () => {
  // Clean repo snapshot.
  assert.deepEqual(
    resolveTerminalGitInfoFromMirrorSnapshot(
      makeMirrorState({
        repoRoot: '/work/demo',
        repoName: 'demo',
        branch: 'main',
        status: 'clean'
      }),
      '/work/demo/sub'
    ),
    {
      cwd: '/work/demo/sub',
      repoRoot: '/work/demo',
      branch: 'main',
      repoName: 'demo',
      status: 'clean'
    }
  )

  // Dirty statuses + Windows fallback repoName derivation when snapshot.repoName is null.
  for (const status of ['modified', 'added', 'deleted', 'mixed'] as const) {
    assert.deepEqual(
      resolveTerminalGitInfoFromMirrorSnapshot(
        makeMirrorState({
          repoRoot: 'C:\\Work\\MyRepo\\',
          repoName: null,
          branch: 'feat/fast',
          status
        }),
        'C:\\Work\\MyRepo\\src'
      ),
      {
        cwd: 'C:\\Work\\MyRepo\\src',
        repoRoot: 'C:\\Work\\MyRepo\\',
        branch: 'feat/fast',
        repoName: 'MyRepo',
        status
      }
    )
  }

  // Validated non-repo snapshot returns 5-field null git fields (matches getTerminalGitInfo).
  assert.deepEqual(
    resolveTerminalGitInfoFromMirrorSnapshot(
      makeMirrorState({
        repoRoot: null,
        repoName: null,
        branch: null,
        status: null,
        repoProbe: 'not-repo'
      }),
      '/tmp/plain'
    ),
    {
      cwd: '/tmp/plain',
      repoRoot: null,
      branch: null,
      repoName: null,
      status: null
    }
  )

  // Cold miss / inconclusive probes must return null so IPC handler falls back.
  assert.equal(resolveTerminalGitInfoFromMirrorSnapshot(null, '/work/demo'), null)
  assert.equal(resolveTerminalGitInfoFromMirrorSnapshot(undefined, '/work/demo'), null)
  assert.equal(resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState(), ''), null)
  assert.equal(resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState(), null), null)
  assert.equal(
    resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState({ repoProbe: 'timeout', repoRoot: null }), '/work/demo'),
    null
  )
  assert.equal(
    resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState({ repoProbe: 'error', repoRoot: null }), '/work/demo'),
    null
  )
  assert.equal(
    resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState({ status: null }), '/work/demo'),
    null
  )
  assert.equal(
    resolveTerminalGitInfoFromMirrorSnapshot(makeMirrorState({ status: 'unknown' }), '/work/demo'),
    null
  )
})

// ---------------------------------------------------------------------------
// 4. Worker-thread safety & static wiring / dead-code audit
// ---------------------------------------------------------------------------

test('BSE-U06: worker-thread safety, production wiring, and dead git-status-worker removal', () => {
  const thisDir = fileURLToPath(new URL('.', import.meta.url))
  const repoRoot = resolve(thisDir, '../..')

  const fastpathSrc = readFileSync(join(repoRoot, 'electron/main/git-bypass-fastpath.ts'), 'utf8')
  assert.equal(/(?:from|require\()\s*['"]electron(?:\/|['"])/.test(fastpathSrc), false)
  assert.equal(/(?:from|require\()\s*['"](?:node:)?child_process['"]/.test(fastpathSrc), false)
  assert.equal(/^\s*import\s+(?!type\b)[^'"]*from\s+['"]\.\/git-utils['"]/m.test(fastpathSrc), false)
  assert.equal(/\brequire\s*\(/.test(fastpathSrc), false)

  // Production call sites wired cleanly.
  const snapshotSrc = readFileSync(join(repoRoot, 'electron/main/git-repository-snapshot-service.ts'), 'utf8')
  assert.match(snapshotSrc, /resolveGitlinkRelPathsFastPath/)

  const gitUtilsSrc = readFileSync(join(repoRoot, 'electron/main/git-utils.ts'), 'utf8')
  assert.match(gitUtilsSrc, /resolveGitRepoMetaFastPath/)
  assert.equal(/export async function getGitBranch\b/.test(gitUtilsSrc), false)
  assert.equal(/export async function getGitStatusSummary\b/.test(gitUtilsSrc), false)

  const ipcSrc = readFileSync(join(repoRoot, 'electron/main/ipc-handlers.ts'), 'utf8')
  assert.match(ipcSrc, /resolveTerminalGitInfoFromMirrorSnapshot/)

  // Dead git-status-worker files and Vite entry removed.
  assert.equal(existsSync(join(repoRoot, 'electron/main/git-status-worker-entry.ts')), false)
  assert.equal(existsSync(join(repoRoot, 'electron/main/git-status-worker-client.ts')), false)
  const viteConfigSrc = readFileSync(join(repoRoot, 'electron.vite.config.ts'), 'utf8')
  assert.equal(viteConfigSrc.includes('git-status-worker-entry'), false)
})
