/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-repo-discover-fs.test.mts
 *
 * Locks pure-FS Git repository discovery (`git-repo-discover-fs.ts`) against
 * real temporary Git repositories (parity with `git rev-parse`), cross-platform
 * Windows drive/UNC path helpers, fallback semantics, and worker-thread import
 * safety for both `git-status-engine-types.ts` and `git-repo-discover-fs.ts`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import {
  detectGitEnvOverride,
  discoverGitRepoFs,
  getParentDirPath,
  isAbsoluteGitPath,
  isValidGitHeadContent,
  joinGitFsPath,
  normalizeGitFsPath,
  parseCoreDiscoveryConfig,
  parseGitdirFileContent,
  realpathPreservingWindowsDrive,
  resolveGitRelativePath
} from '../../electron/main/git-repo-discover-fs.ts'

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Onward Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Onward Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
}

// Strip any inherited discovery env overrides so temp repo tests stay isolated.
delete GIT_TEST_ENV.GIT_DIR
delete GIT_TEST_ENV.GIT_WORK_TREE
delete GIT_TEST_ENV.GIT_COMMON_DIR
delete GIT_TEST_ENV.GIT_CEILING_DIRECTORIES

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_TEST_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  })
    .toString('utf8')
    .trim()
}

function initCommitRepo(dir: string, filename = 'README.md', content = 'hello\n'): void {
  mkdirSync(dir, { recursive: true })
  runGit(dir, ['init'])
  runGit(dir, ['config', 'core.autocrlf', 'false'])
  runGit(dir, ['config', 'core.safecrlf', 'false'])
  runGit(dir, ['config', 'user.name', 'Onward Test'])
  runGit(dir, ['config', 'user.email', 'test@example.invalid'])
  writeFileSync(join(dir, filename), content, 'utf8')
  runGit(dir, ['add', '-A'])
  runGit(dir, ['commit', '-m', 'initial commit'])
}

function revParseOracle(cwd: string): { repoRoot: string; gitDir: string } {
  const out = runGit(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir'])
  const lines = out.split(/\r?\n/)
  assert.equal(lines[0]?.trim(), 'true')
  const rawRoot = lines[1].trim()
  const rawGitDir = lines[2].trim()
  const absGitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(cwd, rawGitDir)
  return {
    repoRoot: normalizeGitFsPath(realpathSync(rawRoot)),
    gitDir: normalizeGitFsPath(realpathSync(absGitDir))
  }
}

test('GRD-U01: regular repo root and deeply nested subdir match git rev-parse', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-regular-'))
  try {
    const repoDir = join(base, 'repo')
    initCommitRepo(repoDir)
    const nested = join(repoDir, 'packages', 'core', 'src')
    mkdirSync(nested, { recursive: true })

    const rootOracle = revParseOracle(repoDir)
    const rootRes = await discoverGitRepoFs(repoDir, { env: GIT_TEST_ENV })
    assert.equal(rootRes.ok, true)
    assert.equal(rootRes.ok && rootRes.isRepo, true)
    if (rootRes.ok && rootRes.isRepo) {
      assert.equal(rootRes.repoRoot, rootOracle.repoRoot)
      assert.equal(rootRes.gitDir, rootOracle.gitDir)
      assert.equal(rootRes.commonDir, rootOracle.gitDir)
      assert.equal(rootRes.isWorktree, false)
      assert.equal(rootRes.isInsideGitDir, false)
      assert.equal(rootRes.dotGitKind, 'dir')
    }

    const subOracle = revParseOracle(nested)
    const subRes = await discoverGitRepoFs(nested, { env: GIT_TEST_ENV })
    assert.equal(subRes.ok && subRes.isRepo, true)
    if (subRes.ok && subRes.isRepo) {
      assert.equal(subRes.repoRoot, subOracle.repoRoot)
      assert.equal(subRes.gitDir, subOracle.gitDir)
      assert.equal(subRes.commonDir, subOracle.gitDir)
      assert.equal(subRes.isWorktree, false)
      assert.equal(subRes.isInsideGitDir, false)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U02: linked worktrees (absolute & relative gitdir, and from bare repo) resolve commonDir and isWorktree', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-worktree-'))
  try {
    const mainDir = join(base, 'main')
    initCommitRepo(mainDir)

    const wtDir = join(base, 'wt-feature')
    runGit(mainDir, ['worktree', 'add', '-b', 'feature', wtDir])
    const wtSub = join(wtDir, 'deep', 'dir')
    mkdirSync(wtSub, { recursive: true })

    const mainGitDir = normalizeGitFsPath(realpathSync(join(mainDir, '.git')))
    const wtOracle = revParseOracle(wtSub)

    const wtRes = await discoverGitRepoFs(wtSub, { env: GIT_TEST_ENV })
    assert.equal(wtRes.ok && wtRes.isRepo, true)
    if (wtRes.ok && wtRes.isRepo) {
      assert.equal(wtRes.repoRoot, wtOracle.repoRoot)
      assert.equal(wtRes.gitDir, wtOracle.gitDir)
      assert.equal(wtRes.commonDir, mainGitDir)
      assert.equal(wtRes.isWorktree, true)
      assert.equal(wtRes.isInsideGitDir, false)
      assert.equal(wtRes.dotGitKind, 'file')
    }

    // Rewrite linked worktree `.git` file to a RELATIVE `gitdir:` pointer and verify parity.
    // Remove first because Git on Windows marks `.git` files Hidden, which causes
    // `writeFileSync(..., 'w')` to throw EPERM when overwriting in place.
    rmSync(join(wtDir, '.git'), { force: true })
    writeFileSync(join(wtDir, '.git'), 'gitdir: ../main/.git/worktrees/wt-feature\n', 'utf8')
    const relWtRes = await discoverGitRepoFs(wtSub, { env: GIT_TEST_ENV })
    assert.equal(relWtRes.ok && relWtRes.isRepo, true)
    if (relWtRes.ok && relWtRes.isRepo) {
      assert.equal(relWtRes.repoRoot, wtOracle.repoRoot)
      assert.equal(relWtRes.gitDir, wtOracle.gitDir)
      assert.equal(relWtRes.commonDir, mainGitDir)
      assert.equal(relWtRes.isWorktree, true)
    }

    // Linked worktree created from a bare repository (commonDir/config has core.bare = true).
    const bareDir = join(base, 'bare.git')
    runGit(base, ['clone', '--bare', mainDir, bareDir])
    const bareWtDir = join(base, 'bare-wt')
    runGit(bareDir, ['worktree', 'add', '-b', 'bare-branch', bareWtDir])

    const bareWtOracle = revParseOracle(bareWtDir)
    const bareWtRes = await discoverGitRepoFs(bareWtDir, { env: GIT_TEST_ENV })
    assert.equal(bareWtRes.ok && bareWtRes.isRepo, true)
    if (bareWtRes.ok && bareWtRes.isRepo) {
      assert.equal(bareWtRes.repoRoot, bareWtOracle.repoRoot)
      assert.equal(bareWtRes.gitDir, bareWtOracle.gitDir)
      assert.equal(bareWtRes.commonDir, normalizeGitFsPath(realpathSync(bareDir)))
      assert.equal(bareWtRes.isWorktree, true)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U03: absorbed submodule (relative gitdir + core.worktree) matches git rev-parse', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-submodule-'))
  try {
    const parentDir = join(base, 'parent')
    const subOriginDir = join(base, 'sub-origin')
    initCommitRepo(parentDir, 'parent.txt', 'parent\n')
    initCommitRepo(subOriginDir, 'sub.txt', 'sub\n')

    runGit(parentDir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOriginDir, 'libs/sub'])
    runGit(parentDir, ['commit', '-m', 'add submodule'])

    const subRoot = join(parentDir, 'libs', 'sub')
    const subNested = join(subRoot, 'inner')
    mkdirSync(subNested, { recursive: true })

    const subOracle = revParseOracle(subNested)
    const subRes = await discoverGitRepoFs(subNested, { env: GIT_TEST_ENV })
    assert.equal(subRes.ok && subRes.isRepo, true)
    if (subRes.ok && subRes.isRepo) {
      assert.equal(subRes.repoRoot, subOracle.repoRoot)
      assert.equal(subRes.gitDir, subOracle.gitDir)
      assert.equal(subRes.commonDir, subOracle.gitDir)
      assert.equal(subRes.isWorktree, false)
      assert.equal(subRes.isInsideGitDir, false)
      assert.equal(subRes.dotGitKind, 'file')
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U04: non-repo directory resolves cleanly to isRepo: false', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-nonrepo-'))
  try {
    const plain = join(base, 'plain', 'nested')
    mkdirSync(plain, { recursive: true })

    const res = await discoverGitRepoFs(plain, { env: GIT_TEST_ENV })
    assert.deepEqual(res, {
      ok: true,
      isRepo: false,
      repoRoot: null,
      gitDir: null,
      commonDir: null,
      isWorktree: false,
      isInsideGitDir: false
    })
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U05: bare repo, inside .git directory, and core.bare=true return bare fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-bare-'))
  try {
    const bareDir = join(base, 'bare.git')
    mkdirSync(bareDir, { recursive: true })
    runGit(bareDir, ['init', '--bare'])
    const bareRefs = join(bareDir, 'refs', 'heads')
    mkdirSync(bareRefs, { recursive: true })

    const bareRes = await discoverGitRepoFs(bareDir, { env: GIT_TEST_ENV })
    assert.equal(bareRes.ok, false)
    if (!bareRes.ok) {
      assert.equal(bareRes.fallback, 'bare')
      assert.equal(bareRes.isInsideGitDir, true)
      assert.equal(bareRes.gitDir, normalizeGitFsPath(realpathSync(bareDir)))
    }

    const bareSubRes = await discoverGitRepoFs(bareRefs, { env: GIT_TEST_ENV })
    assert.equal(bareSubRes.ok, false)
    if (!bareSubRes.ok) {
      assert.equal(bareSubRes.fallback, 'bare')
      assert.equal(bareSubRes.isInsideGitDir, true)
      assert.equal(bareSubRes.gitDir, normalizeGitFsPath(realpathSync(bareDir)))
    }

    // Inside a regular repo's `.git` dir and `.git/refs/heads`
    const repoDir = join(base, 'regular')
    initCommitRepo(repoDir)
    const dotGit = join(repoDir, '.git')
    const dotGitRefs = join(dotGit, 'refs', 'heads')

    const insideGit = await discoverGitRepoFs(dotGit, { env: GIT_TEST_ENV })
    assert.equal(insideGit.ok, false)
    if (!insideGit.ok) {
      assert.equal(insideGit.fallback, 'bare')
      assert.equal(insideGit.isInsideGitDir, true)
      assert.equal(insideGit.gitDir, normalizeGitFsPath(realpathSync(dotGit)))
    }

    const insideGitSub = await discoverGitRepoFs(dotGitRefs, { env: GIT_TEST_ENV })
    assert.equal(insideGitSub.ok, false)
    if (!insideGitSub.ok) {
      assert.equal(insideGitSub.fallback, 'bare')
      assert.equal(insideGitSub.isInsideGitDir, true)
    }

    // Regular `.git` dir whose config explicitly sets `core.bare = true`
    const bareFlagRepo = join(base, 'bare-flag')
    initCommitRepo(bareFlagRepo)
    runGit(bareFlagRepo, ['config', 'core.bare', 'true'])
    const bareFlagRes = await discoverGitRepoFs(bareFlagRepo, { env: GIT_TEST_ENV })
    assert.equal(bareFlagRes.ok, false)
    if (!bareFlagRes.ok) {
      assert.equal(bareFlagRes.fallback, 'bare')
      assert.equal(bareFlagRes.isInsideGitDir, false)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U06: GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR / GIT_CEILING_DIRECTORIES return env-override fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-env-'))
  try {
    const repoDir = join(base, 'repo')
    initCommitRepo(repoDir)

    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES']) {
      const res = await discoverGitRepoFs(repoDir, {
        env: { ...GIT_TEST_ENV, [key]: '/custom/override' }
      })
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.fallback, 'env-override')
        assert.match(res.detail, new RegExp(key))
      }
    }

    // Empty env values must NOT trigger env-override fallback.
    const emptyEnvRes = await discoverGitRepoFs(repoDir, {
      env: { ...GIT_TEST_ENV, GIT_DIR: '   ', GIT_WORK_TREE: '' }
    })
    assert.equal(emptyEnvRes.ok && emptyEnvRes.isRepo, true)

    // Case-insensitive lookup on win32.
    assert.equal(detectGitEnvOverride({ git_dir: 'C:\\custom' }, 'win32'), 'GIT_DIR')
    assert.equal(detectGitEnvOverride({ git_dir: '/custom' }, 'linux'), null)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U07: missing cwd, malformed gitfiles, dangling targets, and external core.worktree return error fallback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-errors-'))
  try {
    // Non-existent cwd
    const missingRes = await discoverGitRepoFs(join(base, 'does-not-exist'), { env: GIT_TEST_ENV })
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) assert.equal(missingRes.fallback, 'error')

    // File passed as cwd outside any git repo (C10a fix): walks from dirname
    // and resolves cleanly to isRepo: false instead of falling back to git -C <file>
    const filePath = join(base, 'not-a-dir.txt')
    writeFileSync(filePath, 'hi\n', 'utf8')
    const fileRes = await discoverGitRepoFs(filePath, { env: GIT_TEST_ENV })
    assert.equal(fileRes.ok, true)
    if (fileRes.ok) assert.equal(fileRes.isRepo, false)

    // Malformed `.git` file
    const badGitfileDir = join(base, 'bad-gitfile')
    mkdirSync(badGitfileDir, { recursive: true })
    writeFileSync(join(badGitfileDir, '.git'), 'not-a-gitdir-pointer\n', 'utf8')
    const badRes = await discoverGitRepoFs(badGitfileDir, { env: GIT_TEST_ENV })
    assert.equal(badRes.ok, false)
    if (!badRes.ok) assert.equal(badRes.fallback, 'error')

    // Dangling `gitdir:` target
    const danglingDir = join(base, 'dangling-gitfile')
    mkdirSync(danglingDir, { recursive: true })
    writeFileSync(join(danglingDir, '.git'), 'gitdir: ../nonexistent-gitdir\n', 'utf8')
    const danglingRes = await discoverGitRepoFs(danglingDir, { env: GIT_TEST_ENV })
    assert.equal(danglingRes.ok, false)
    if (!danglingRes.ok) assert.equal(danglingRes.fallback, 'error')

    // Empty fake `.git` directory (missing HEAD/objects/refs)
    const emptyDotGitDir = join(base, 'fake-dotgit')
    mkdirSync(join(emptyDotGitDir, '.git'), { recursive: true })
    const fakeRes = await discoverGitRepoFs(emptyDotGitDir, { env: GIT_TEST_ENV })
    assert.equal(fakeRes.ok, false)
    if (!fakeRes.ok) assert.equal(fakeRes.fallback, 'error')

    // External `core.worktree` pointing outside discovered root
    const extWtRepo = join(base, 'ext-wt-repo')
    const otherDir = join(base, 'other-worktree')
    initCommitRepo(extWtRepo)
    mkdirSync(otherDir, { recursive: true })
    runGit(extWtRepo, ['config', 'core.worktree', otherDir])
    const extWtRes = await discoverGitRepoFs(extWtRepo, { env: GIT_TEST_ENV })
    assert.equal(extWtRes.ok, false)
    if (!extWtRes.ok) assert.equal(extWtRes.fallback, 'error')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U08: pure Windows drive, UNC, POSIX path, gitfile, HEAD, and core-config helpers', () => {
  // Windows drive normalization and parent traversal
  assert.equal(normalizeGitFsPath('C:\\Work\\Dev\\Repo\\', 'win32'), 'C:/Work/Dev/Repo')
  assert.equal(normalizeGitFsPath('C:\\', 'win32'), 'C:/')
  assert.equal(normalizeGitFsPath('C:', 'win32'), 'C:/')
  assert.equal(getParentDirPath('C:/Work/Dev/Repo', 'win32'), 'C:/Work/Dev')
  assert.equal(getParentDirPath('C:/Work', 'win32'), 'C:/')
  assert.equal(getParentDirPath('C:/', 'win32'), null)

  // Windows UNC normalization and parent traversal (must stop at //server/share)
  assert.equal(normalizeGitFsPath('\\\\fileserver\\repos\\proj\\sub\\', 'win32'), '//fileserver/repos/proj/sub')
  assert.equal(getParentDirPath('//fileserver/repos/proj/sub', 'win32'), '//fileserver/repos/proj')
  assert.equal(getParentDirPath('//fileserver/repos/proj', 'win32'), '//fileserver/repos')
  assert.equal(getParentDirPath('//fileserver/repos', 'win32'), null)

  // POSIX normalization and parent traversal
  assert.equal(normalizeGitFsPath('/a//b/c/', 'darwin'), '/a/b/c')
  assert.equal(normalizeGitFsPath('/', 'linux'), '/')
  assert.equal(getParentDirPath('/a/b', 'linux'), '/a')
  assert.equal(getParentDirPath('/a', 'linux'), '/')
  assert.equal(getParentDirPath('/', 'linux'), null)

  // Absolute detection & relative resolution
  assert.equal(isAbsoluteGitPath('C:\\repo', 'win32'), true)
  assert.equal(isAbsoluteGitPath('C:/repo', 'win32'), true)
  assert.equal(isAbsoluteGitPath('\\\\srv\\share\\repo', 'win32'), true)
  assert.equal(isAbsoluteGitPath('//srv/share/repo', 'win32'), true)
  assert.equal(isAbsoluteGitPath('/root-rel', 'win32'), false)
  assert.equal(isAbsoluteGitPath('../../.git/modules/sub', 'win32'), false)

  assert.equal(
    resolveGitRelativePath('C:/work/main/libs/sub', '../../.git/modules/libs/sub', 'win32'),
    'C:/work/main/.git/modules/libs/sub'
  )
  assert.equal(
    resolveGitRelativePath('C:/work/wt', 'C:\\work\\main\\.git\\worktrees\\wt', 'win32'),
    'C:/work/main/.git/worktrees/wt'
  )
  assert.equal(
    resolveGitRelativePath('//srv/share/main/libs/sub', '../../.git/modules/libs/sub', 'win32'),
    '//srv/share/main/.git/modules/libs/sub'
  )
  assert.equal(
    resolveGitRelativePath('C:/work/repo', '/other', 'win32'),
    'C:/other'
  )
  assert.equal(joinGitFsPath('C:/', '.git', 'win32'), 'C:/.git')
  assert.equal(joinGitFsPath('//srv/share', '.git', 'win32'), '//srv/share/.git')
  assert.equal(joinGitFsPath('/', '.git', 'darwin'), '/.git')

  // gitdir file parsing (LF, CRLF, UTF-8 BOM, malformed)
  assert.equal(parseGitdirFileContent('gitdir: ../../.git/modules/sub\r\n'), '../../.git/modules/sub')
  assert.equal(parseGitdirFileContent('\uFEFFgitdir: /abs/path/.git/worktrees/wt\n'), '/abs/path/.git/worktrees/wt')
  assert.equal(parseGitdirFileContent('gitdir:   \n'), null)
  assert.equal(parseGitdirFileContent('ref: refs/heads/main\n'), null)
  assert.equal(parseGitdirFileContent('gitdir: bad\0path\n'), null)

  // HEAD content validation (symref, SHA-1, SHA-256, invalid)
  assert.equal(isValidGitHeadContent('ref: refs/heads/main\n'), true)
  assert.equal(isValidGitHeadContent('0123456789abcdef0123456789abcdef01234567\n'), true)
  assert.equal(isValidGitHeadContent('a'.repeat(64) + '\n'), true)
  assert.equal(isValidGitHeadContent('not-a-head\n'), false)
  assert.equal(isValidGitHeadContent('ref:   \n'), false)

  // Core config parsing (bare, worktree, comments, subsections, last wins)
  const cfg = [
    '# comment',
    '[core]',
    '  bare = true # inline comment',
    '  worktree = "../../libs/sub"',
    '[core "ignored-subsection"]',
    '  bare = false',
    '[remote "origin"]',
    '  url = https://example.invalid/repo.git'
  ].join('\n')
  assert.deepEqual(parseCoreDiscoveryConfig(cfg), { bare: true, coreWorktree: '../../libs/sub' })

  const cfgReset = '[core]\n  bare = true\n[core]\n  bare = false\n'
  assert.deepEqual(parseCoreDiscoveryConfig(cfgReset), { bare: false, coreWorktree: null })
})

test('GRD-U09: static worker-thread import safety audit for Wave 1 modules', () => {
  const typesSrc = readFileSync(
    resolve(process.cwd(), 'electron/main/git-status-engine-types.ts'),
    'utf8'
  )
  const discoverSrc = readFileSync(
    resolve(process.cwd(), 'electron/main/git-repo-discover-fs.ts'),
    'utf8'
  )

  for (const [name, src] of [
    ['git-status-engine-types.ts', typesSrc],
    ['git-repo-discover-fs.ts', discoverSrc]
  ] as const) {
    assert.ok(src.includes('SPDX-License-Identifier: Apache-2.0'), `${name} missing SPDX header`)
    assert.ok(!/from\s+['"]electron['"]/.test(src), `${name} must not import electron`)
    assert.ok(!/from\s+['"]\.\/git-utils/.test(src), `${name} must not import git-utils`)
    assert.ok(!/from\s+['"](?:node:)?child_process['"]/.test(src), `${name} must not import child_process`)
  }

  // `git-status-engine-types.ts` must contain zero runtime imports (only `import type`).
  const nonTypeImports = typesSrc
    .split(/\r?\n/)
    .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
  assert.deepEqual(nonTypeImports, [])
})

test('GRD-U10: realpathPreservingWindowsDrive preserves mapped/subst drive letters instead of expanding to UNC', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-drive-'))
  try {
    const repoDir = join(base, 'repo')
    initCommitRepo(repoDir)

    // Cross-platform parity: realpathPreservingWindowsDrive matches realpathSync on local dirs.
    assert.equal(
      normalizeGitFsPath(await realpathPreservingWindowsDrive(repoDir)),
      normalizeGitFsPath(realpathSync(repoDir))
    )

    // On win32, also test against a real local `subst` virtual drive (always removed in finally).
    if (process.platform === 'win32') {
      const usedLetters = new Set<string>()
      for (const letter of ['W', 'V', 'U', 'T', 'S', 'R', 'Q', 'P']) {
        try {
          execFileSync('cmd.exe', ['/c', `if exist ${letter}:\\ exit 0 else exit 1`], { stdio: 'ignore' })
          usedLetters.add(letter)
        } catch {
          // Drive letter is unused
        }
      }
      const freeLetter = ['W', 'V', 'U', 'T', 'S', 'R', 'Q', 'P'].find((l) => !usedLetters.has(l))
      if (freeLetter) {
        const driveSpec = `${freeLetter}:`
        let mounted = false
        try {
          execFileSync('subst', [driveSpec, base], { stdio: 'ignore' })
          mounted = true
          const substRepo = `${driveSpec}\\repo`
          const preserved = await realpathPreservingWindowsDrive(substRepo, 'win32')
          assert.ok(
            preserved.toUpperCase().startsWith(`${driveSpec}\\`),
            `expected realpathPreservingWindowsDrive to keep ${driveSpec}\\ prefix, got: ${preserved}`
          )
          const discovered = await discoverGitRepoFs(substRepo, { env: GIT_TEST_ENV, platform: 'win32' })
          assert.equal(discovered.ok && discovered.isRepo, true)
          if (discovered.ok && discovered.isRepo) {
            assert.equal(discovered.repoRoot.toUpperCase(), `${driveSpec}/REPO`)
            assert.equal(discovered.gitDir.toUpperCase(), `${driveSpec}/REPO/.GIT`)
          }
        } finally {
          if (mounted) {
            try { execFileSync('subst', [driveSpec, '/D'], { stdio: 'ignore' }) } catch { /* ignore */ }
          }
        }
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('GRD-U11: C14 extended-length UNC (\\\\?\\UNC\\ / //?/UNC/) strips to canonical //host/share in normalizeGitFsPath and discoverGitRepoFs', async () => {
  assert.equal(
    normalizeGitFsPath('\\\\?\\UNC\\fileserver\\share\\code\\frameworks\\', 'win32'),
    '//fileserver/share/code/frameworks'
  )
  assert.equal(
    normalizeGitFsPath('//?/UNC/fileserver/share/code/frameworks/', 'win32'),
    '//fileserver/share/code/frameworks'
  )
  assert.equal(
    normalizeGitFsPath('\\\\?\\C:\\Work\\Repo\\', 'win32'),
    'C:/Work/Repo'
  )

  // Real-FS `\\?\` extended-length probing requires a Windows drive-letter path;
  // on POSIX `realpathSync` begins with `/` so `\\?\` + realpath is not a valid Win32 path.
  if (process.platform === 'win32') {
    const base = mkdtempSync(join(tmpdir(), 'onward-discover-extunc-'))
    try {
      const repoDir = join(base, 'repo')
      initCommitRepo(repoDir)
      const normalizedReal = normalizeGitFsPath(realpathSync(repoDir), 'win32')
      const discovered = await discoverGitRepoFs(repoDir, {
        env: GIT_TEST_ENV,
        platform: 'win32',
        realpathFn: async (p) => {
          if (p === repoDir) {
            return `\\\\?\\${realpathSync(repoDir)}`
          }
          return realpathSync(p)
        }
      })
      assert.equal(discovered.ok && discovered.isRepo, true)
      if (discovered.ok && discovered.isRepo) {
        assert.equal(discovered.repoRoot.startsWith('//?/'), false)
        assert.equal(discovered.repoRoot.toLowerCase(), normalizedReal.toLowerCase())
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }
})

test('GRD-U12: C10a single-file input resolves enclosing repo and remaps single-file SMB <linkfile> before dirname', async () => {
  const base = mkdtempSync(join(tmpdir(), 'onward-discover-file-input-'))
  try {
    // 1. Regular file inside a repo resolves to that repo's root
    const repoDir = join(base, 'repo-a')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    initCommitRepo(repoDir, 'src/app.ts', 'export const x = 1\n')
    const fileInRepo = join(repoDir, 'src', 'app.ts')
    const inRepoRes = await discoverGitRepoFs(fileInRepo, { env: GIT_TEST_ENV })
    assert.equal(inRepoRes.ok && inRepoRes.isRepo, true)
    if (inRepoRes.ok && inRepoRes.isRepo) {
      assert.equal(inRepoRes.repoRoot, normalizeGitFsPath(realpathSync(repoDir)))
    }

    // 2. Single-file SMB <linkfile> at workspace root (non-git parent) remaps
    //    on the file path itself BEFORE taking dirname, discovering owning <project>
    const ws = join(base, 'repo-ws')
    const buildRepo = join(ws, 'tools', 'build')
    mkdirSync(join(ws, '.repo'), { recursive: true })
    mkdirSync(join(buildRepo, 'scripts'), { recursive: true })
    initCommitRepo(buildRepo, 'scripts/compile.sh', '#!/bin/sh\necho ok\n')
    const rootLinkFile = join(ws, 'compile.sh')
    writeFileSync(rootLinkFile, '#!/bin/sh\necho ok\n', 'utf8')
    writeFileSync(
      join(ws, '.repo', 'manifest.xml'),
      `<manifest>
        <project name="acme/build" path="tools/build">
          <linkfile src="scripts/compile.sh" dest="compile.sh"/>
        </project>
      </manifest>\n`,
      'utf8'
    )

    const { resolveWindowsSmbRepoLinkfileTarget } = await import('../../electron/main/git-smb-repo-linkfile.ts')
    const remappedRes = await discoverGitRepoFs(rootLinkFile, {
      env: GIT_TEST_ENV,
      platform: 'win32',
      resolveSmbLinkfileFn: (p) =>
        resolveWindowsSmbRepoLinkfileTarget(p, { platform: 'win32', isSmbPath: () => true })
    })
    assert.equal(remappedRes.ok && remappedRes.isRepo, true)
    if (remappedRes.ok && remappedRes.isRepo) {
      assert.equal(
        remappedRes.repoRoot.toLowerCase(),
        normalizeGitFsPath(realpathSync(buildRepo), 'win32').toLowerCase()
      )
      assert.ok(remappedRes.smbLinkfileRemap)
      assert.equal(remappedRes.smbLinkfileRemap?.projectPath, 'tools/build')
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
