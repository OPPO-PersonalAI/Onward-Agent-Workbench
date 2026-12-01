/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-refs-reader-fs.test.mts
 *
 * Verifies the zero-spawn pure-FS Git refs reader, config/attributes capability
 * detector, and immutable `(headOid, upstreamOid)` ahead/behind LRU cache:
 *   - Pure INI config parsing, refspec mapping, packed-refs, attributes, capabilities
 *   - Differential oracle parity vs `git status --porcelain=2 --branch -z`
 *     (`parseStatusPorcelainV2Z`) across unborn, normal, slash-branch, detached,
 *     packed-refs vs loose override, and linked worktrees (`commondir` + `config.worktree`)
 *   - Upstream tracking (local bare remote + local `remote = .`), `H === U`
 *     zero-spawn, and `(H, U)` LRU cache hit/eviction
 *   - Active operation sentinels, `core.autocrlf`, `.gitattributes` filters,
 *     `sha256`, `reftable`, and worker-thread zero-electron import safety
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
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseStatusPorcelainV2Z } from '../../electron/main/git-porcelain-parse.ts'
import {
  AheadBehindPairCache,
  detectTransformGitAttributes,
  evaluateRepoFastStatusCapabilities,
  formatPorcelainBranchName,
  isPerWorktreeRef,
  mapRefThroughFetchRefspec,
  mergeGitConfigs,
  parseGitBoolean,
  parseGitConfig,
  parsePackedRefs,
  readGitCapabilitiesFs,
  readGitRefsFs,
  resolveCommonDirPath,
  resolveUpstreamRefFromConfig
} from '../../electron/main/git-refs-reader-fs.ts'

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

function initTempRepo(
  parentDir: string,
  name: string,
  options: { withInitialCommit?: boolean; branch?: string } = {}
): string {
  const dir = join(parentDir, name)
  mkdirSync(dir, { recursive: true })
  gitSync(dir, ['init', '-b', options.branch ?? 'main'])
  // Pin line endings in local config before adding any files for Windows parity.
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

function getCliPorcelain(repoDir: string) {
  const raw = gitSync(repoDir, ['status', '--porcelain=2', '--branch', '-z'])
  return parseStatusPorcelainV2Z(raw, repoDir)
}

function getGitDir(repoDir: string): string {
  const raw = gitSync(repoDir, ['rev-parse', '--git-dir']).trim()
  return resolve(repoDir, raw)
}

// ---------------------------------------------------------------------------
// Pure logic tests
// ---------------------------------------------------------------------------

test('GRF-U01: parseGitConfig, mergeGitConfigs, and parseGitBoolean handle INI syntax, comments, escapes, and overrides', () => {
  const sample = [
    '# Leading comment with trailing backslash C:\\temp\\',
    '[Core]',
    '\tAutoCRLF = false # inline comment',
    '\texcludesFile = ".git-custom#ignore" ; semicolon comment',
    '\tsparsECheckout',
    '[branch "Feature/Case-Sensitive"]',
    '\tremote = origin',
    '\tmerge = refs/heads/\\',
    'Feature/Case-Sensitive',
    '[remote "origin"]',
    '\tfetch = +refs/heads/main:refs/remotes/origin/main',
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[legacy.SubSection] keyOne = "hello \\"world\\" \\\\ tail"',
    '[includeIf "gitdir:~/work/"]',
    '\tpath = .gitconfig-work'
  ].join('\r\n')

  const base = parseGitConfig(sample)
  assert.equal(base.getLast('core', 'autocrlf'), 'false')
  assert.equal(base.getBoolean('core', 'autocrlf'), false)
  assert.equal(base.getLast('core', 'excludesfile'), '.git-custom#ignore')
  assert.equal(base.getBoolean('core', 'sparsecheckout'), true)
  assert.equal(base.getLast('branch', 'remote', 'Feature/Case-Sensitive'), 'origin')
  assert.equal(base.getLast('branch', 'remote', 'feature/case-sensitive'), undefined)
  assert.equal(base.getLast('branch', 'merge', 'Feature/Case-Sensitive'), 'refs/heads/Feature/Case-Sensitive')
  assert.deepEqual(base.getAll('remote', 'fetch', 'origin'), [
    '+refs/heads/main:refs/remotes/origin/main',
    '+refs/heads/*:refs/remotes/origin/*'
  ])
  assert.equal(base.getLast('legacy', 'keyone', 'subsection'), 'hello "world" \\ tail')
  assert.equal(base.hasIncludes, true)

  // Override via mergeGitConfigs (worktreeConfig semantics).
  const wtOverride = parseGitConfig('[core]\n\tautocrlf = true\n')
  const merged = mergeGitConfigs(base, wtOverride)
  assert.equal(merged.getLast('core', 'autocrlf'), 'true')
  assert.equal(merged.getLast('branch', 'remote', 'Feature/Case-Sensitive'), 'origin')
  assert.equal(merged.hasIncludes, true)

  // Boolean parsing table.
  assert.equal(parseGitBoolean('true'), true)
  assert.equal(parseGitBoolean('YES'), true)
  assert.equal(parseGitBoolean('on'), true)
  assert.equal(parseGitBoolean('1'), true)
  assert.equal(parseGitBoolean('42'), true)
  assert.equal(parseGitBoolean('false'), false)
  assert.equal(parseGitBoolean('No'), false)
  assert.equal(parseGitBoolean('off'), false)
  assert.equal(parseGitBoolean('0'), false)
  assert.equal(parseGitBoolean(''), false)
  assert.equal(parseGitBoolean('input'), undefined)
  assert.equal(parseGitBoolean(undefined), undefined)
})

test('GRF-U02: mapRefThroughFetchRefspec and resolveUpstreamRefFromConfig handle wildcards, explicit specs, negative specs, and local tracking', () => {
  assert.equal(
    mapRefThroughFetchRefspec('refs/heads/feature/x', '+refs/heads/*:refs/remotes/origin/*'),
    'refs/remotes/origin/feature/x'
  )
  assert.equal(
    mapRefThroughFetchRefspec('refs/heads/main', 'refs/heads/main:refs/remotes/up/prod'),
    'refs/remotes/up/prod'
  )
  assert.equal(
    mapRefThroughFetchRefspec('refs/heads/other', 'refs/heads/main:refs/remotes/up/prod'),
    null
  )
  assert.equal(
    mapRefThroughFetchRefspec('refs/heads/team/a/dev', '+refs/heads/team/*/dev:refs/remotes/up/team/*/dev'),
    'refs/remotes/up/team/a/dev'
  )
  // Negative and multi-wildcard refspecs rejected.
  assert.equal(mapRefThroughFetchRefspec('refs/heads/main', '^refs/heads/*'), null)
  assert.equal(mapRefThroughFetchRefspec('refs/heads/a/b', 'refs/heads/*/*:refs/remotes/origin/*/*'), null)

  const cfg = parseGitConfig(`
[branch "main"]
  remote = origin
  merge = refs/heads/main
[branch "short-merge"]
  remote = origin
  merge = release/v2
[branch "local-track"]
  remote = .
  merge = refs/heads/main
[branch "excluded"]
  remote = origin
  merge = refs/heads/secret/foo
[branch "custom-explicit"]
  remote = upstream
  merge = refs/heads/trunk
[remote "origin"]
  fetch = +refs/heads/*:refs/remotes/origin/*
  fetch = ^refs/heads/secret/*
[remote "upstream"]
  fetch = refs/heads/trunk:refs/remotes/upstream/custom-trunk
`)

  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'main'), {
    remote: 'origin',
    upstreamRef: 'refs/remotes/origin/main'
  })
  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'short-merge'), {
    remote: 'origin',
    upstreamRef: 'refs/remotes/origin/release/v2'
  })
  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'local-track'), {
    remote: '.',
    upstreamRef: 'refs/heads/main'
  })
  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'excluded'), {
    remote: 'origin',
    upstreamRef: null
  })
  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'custom-explicit'), {
    remote: 'upstream',
    upstreamRef: 'refs/remotes/upstream/custom-trunk'
  })
  assert.deepEqual(resolveUpstreamRefFromConfig(cfg, 'untracked-branch'), {
    remote: null,
    upstreamRef: null
  })
})

test('GRF-U03: packed-refs, .gitattributes hazards, porcelain branch formatting, commondir Windows/POSIX paths, and capability decisions', () => {
  const oidA = '1'.repeat(40)
  const oidB = '2'.repeat(40)
  const oidTag = '3'.repeat(40)
  const packed = parsePackedRefs([
    '# pack-refs with: peeled fully-peeled sorted',
    `${oidA} refs/heads/main`,
    `${oidB} refs/tags/v1.0`,
    `^${oidTag}`,
    'not-an-oid refs/heads/bad'
  ].join('\n'))
  assert.equal(packed.get('refs/heads/main'), oidA)
  assert.equal(packed.get('refs/tags/v1.0'), oidB)
  assert.equal(packed.size, 2)

  // Non-transform attributes must NOT trigger fallback.
  assert.deepEqual(
    detectTransformGitAttributes([
      '# *.bin filter=lfs',
      '* -text',
      '*.png binary',
      '*.md diff=markdown merge=union',
      '*.dat -filter !eol -ident !working-tree-encoding -crlf'
    ].join('\n')),
    []
  )

  // Transform attributes MUST be detected (including quoted patterns).
  const hazards = detectTransformGitAttributes([
    '"file with spaces.bin" filter=lfs diff=lfs',
    '*.txt text=auto',
    '*.sh eol=lf',
    '*.c ident',
    '*.utf16 working-tree-encoding=UTF-16',
    '*.legacy crlf'
  ].join('\n'))
  assert.deepEqual(
    [...hazards].sort(),
    ['crlf', 'eol', 'filter', 'ident', 'text', 'working-tree-encoding']
  )

  // Porcelain branch formatting parity.
  assert.deepEqual(
    formatPorcelainBranchName({ isDetached: false, isUnborn: true, branchShortName: 'main', branchOid: null }),
    { branch: 'main', porcelainBranchOid: '(initial)' }
  )
  assert.deepEqual(
    formatPorcelainBranchName({ isDetached: true, isUnborn: false, branchShortName: null, branchOid: oidA }),
    { branch: '1111111', porcelainBranchOid: oidA }
  )
  assert.deepEqual(
    formatPorcelainBranchName({ isDetached: false, isUnborn: false, branchShortName: 'feat/a', branchOid: oidA }),
    { branch: 'feat/a', porcelainBranchOid: oidA }
  )

  // Cross-platform commondir path resolution (POSIX + Windows drive + UNC).
  assert.equal(
    resolveCommonDirPath('/repo/.git/worktrees/wt', '../..', 'darwin'),
    '/repo/.git'
  )
  assert.equal(
    resolveCommonDirPath('C:\\Work\\Repo\\.git\\worktrees\\wt', '../..', 'win32'),
    'C:/Work/Repo/.git'
  )
  assert.equal(
    resolveCommonDirPath('\\\\Server\\Share\\Repo\\.git\\worktrees\\wt', '../..', 'win32'),
    '//Server/Share/Repo/.git'
  )

  // Per-worktree ref routing (`gitDir` vs `commonDir`).
  assert.equal(isPerWorktreeRef('HEAD'), true)
  assert.equal(isPerWorktreeRef('refs/worktree/custom'), true)
  assert.equal(isPerWorktreeRef('refs/bisect/bad'), true)
  assert.equal(isPerWorktreeRef('refs/rewritten/onto'), true)
  assert.equal(isPerWorktreeRef('refs/heads/main'), false)
  assert.equal(isPerWorktreeRef('refs/remotes/origin/main'), false)
  assert.equal(isPerWorktreeRef('refs/tags/v1.0'), false)

  // Capability decision table.
  const healthyBase = {
    objectFormat: 'sha1' as const,
    refStorage: 'files' as const,
    worktreeConfig: false,
    worktreeConfigLoaded: false,
    worktreeConfigError: false,
    configUnreadable: false,
    hasConfigIncludes: false,
    coreAutocrlf: 'false' as const,
    coreAutocrlfExplicit: true,
    coreEol: null,
    coreFileMode: true,
    coreExcludesFile: null,
    coreFsmonitor: true, // fsmonitor does NOT break pure-TS status semantics
    coreSparseCheckout: false,
    activeOperations: [],
    hasActiveOperation: false,
    hasTransformAttributes: false,
    matchedAttributes: []
  }
  assert.deepEqual(evaluateRepoFastStatusCapabilities(healthyBase), {
    canUseFastStatus: true,
    fallbackReason: null
  })
  assert.deepEqual(
    evaluateRepoFastStatusCapabilities({ ...healthyBase, objectFormat: 'sha256' }),
    { canUseFastStatus: false, fallbackReason: 'sha256-object-format' }
  )
  assert.deepEqual(
    evaluateRepoFastStatusCapabilities({ ...healthyBase, refStorage: 'reftable' }),
    { canUseFastStatus: false, fallbackReason: 'reftable-ref-storage' }
  )
  assert.deepEqual(
    evaluateRepoFastStatusCapabilities({ ...healthyBase, coreAutocrlf: 'input' }),
    { canUseFastStatus: false, fallbackReason: 'core-autocrlf' }
  )
  assert.deepEqual(
    evaluateRepoFastStatusCapabilities({ ...healthyBase, coreExcludesFile: '.my-ignore' }),
    { canUseFastStatus: false, fallbackReason: 'core-excludes-file' }
  )
  assert.deepEqual(
    evaluateRepoFastStatusCapabilities(
      { ...healthyBase, coreExcludesFile: '.my-ignore' },
      { allowCoreExcludesFile: true }
    ),
    { canUseFastStatus: true, fallbackReason: null }
  )
})

test('GRF-U04: AheadBehindPairCache short-circuits no-upstream & H===U and enforces LRU eviction', () => {
  const cache = new AheadBehindPairCache({ maxEntries: 2 })
  const a = 'a'.repeat(40)
  const b = 'b'.repeat(40)
  const c = 'c'.repeat(40)
  const d = 'd'.repeat(40)

  // No upstream.
  assert.deepEqual(cache.resolve(a, null), {
    status: 'no-upstream',
    ahead: null,
    behind: null,
    needsCliAnchor: false,
    source: 'none'
  })
  assert.deepEqual(cache.resolve(null, b), {
    status: 'no-upstream',
    ahead: null,
    behind: null,
    needsCliAnchor: false,
    source: 'none'
  })

  // H === U short-circuits with zero cache footprint.
  assert.deepEqual(cache.resolve(a, a.toUpperCase()), {
    status: 'equal-oid',
    ahead: 0,
    behind: 0,
    needsCliAnchor: false,
    source: 'oid-equality'
  })
  assert.equal(cache.set(a, a, { ahead: 0, behind: 0 }), true)
  assert.equal(cache.size(), 0)

  // Cache miss -> set -> cache hit.
  assert.deepEqual(cache.resolve(a, b), {
    status: 'cache-miss',
    ahead: null,
    behind: null,
    needsCliAnchor: true,
    source: 'needs-cli'
  })
  assert.equal(cache.set(a, b, { ahead: 3, behind: 1 }), true)
  assert.deepEqual(cache.resolve(a.toUpperCase(), b), {
    status: 'cache-hit',
    ahead: 3,
    behind: 1,
    needsCliAnchor: false,
    source: 'pair-cache'
  })

  // LRU eviction: insert (b, c), touch (a, b) so (b, c) becomes oldest, then insert (c, d).
  cache.set(b, c, { ahead: 1, behind: 0 })
  assert.equal(cache.size(), 2)
  assert.equal(cache.resolve(a, b).status, 'cache-hit') // refreshes (a, b)
  cache.set(c, d, { ahead: 0, behind: 4 })
  assert.equal(cache.size(), 2)
  assert.equal(cache.has(a, b), true)
  assert.equal(cache.has(b, c), false) // evicted
  assert.equal(cache.has(c, d), true)

  cache.clear()
  assert.equal(cache.size(), 0)
})

// ---------------------------------------------------------------------------
// Live Git repository tests (core.autocrlf=false, cleaned in finally)
// ---------------------------------------------------------------------------

test('GRF-U05: differential parity vs git status --porcelain=2 across unborn, normal, slash branch, detached HEAD, and packed-refs vs loose override', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-parity-'))
  try {
    // 1. Unborn repository (zero commits).
    const repo = initTempRepo(root, 'repo', { withInitialCommit: false, branch: 'main' })
    const gitDir = getGitDir(repo)
    const unbornCli = getCliPorcelain(repo)
    const unbornFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(unbornFs.ok, true)
    assert.equal(unbornFs.isUnborn, true)
    assert.equal(unbornFs.isDetached, false)
    assert.equal(unbornFs.branch, unbornCli.branch)
    assert.equal(unbornFs.branch, 'main')
    assert.equal(unbornFs.branchOid, null)
    assert.equal(unbornFs.porcelainBranchOid, unbornCli.branchOid)
    assert.equal(unbornFs.porcelainBranchOid, '(initial)')
    assert.equal(unbornFs.capabilities.canUseFastStatus, true)

    // 2. Normal attached branch.
    writeFileSync(join(repo, 'file.txt'), 'v1\n', 'utf8')
    gitSync(repo, ['add', 'file.txt'])
    gitSync(repo, ['commit', '-m', 'c1'])
    const normalCli = getCliPorcelain(repo)
    const normalFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(normalFs.ok, true)
    assert.equal(normalFs.isUnborn, false)
    assert.equal(normalFs.isDetached, false)
    assert.equal(normalFs.headRef, 'refs/heads/main')
    assert.equal(normalFs.branch, normalCli.branch)
    assert.equal(normalFs.branchOid, normalCli.branchOid)
    assert.equal(normalFs.porcelainBranchOid, normalCli.branchOid)

    // 3. Packed-refs resolution (remove loose ref via git pack-refs --all).
    gitSync(repo, ['pack-refs', '--all'])
    const packedFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(packedFs.ok, true)
    assert.equal(packedFs.branch, 'main')
    assert.equal(packedFs.branchOid, normalCli.branchOid)

    // 4. Loose ref overrides stale packed-refs entry after a new commit.
    writeFileSync(join(repo, 'file.txt'), 'v2\n', 'utf8')
    gitSync(repo, ['add', 'file.txt'])
    gitSync(repo, ['commit', '-m', 'c2'])
    const c2Cli = getCliPorcelain(repo)
    assert.notEqual(c2Cli.branchOid, normalCli.branchOid)
    const looseOverrideFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(looseOverrideFs.ok, true)
    assert.equal(looseOverrideFs.branchOid, c2Cli.branchOid)

    // 5. Slash branch name (`feature/team/one`).
    gitSync(repo, ['checkout', '-b', 'feature/team/one'])
    const slashCli = getCliPorcelain(repo)
    const slashFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(slashFs.branch, slashCli.branch)
    assert.equal(slashFs.branch, 'feature/team/one')
    assert.equal(slashFs.branchOid, slashCli.branchOid)

    // 6. Detached HEAD matches 7-char OID format of `parseStatusPorcelainV2Z`.
    gitSync(repo, ['checkout', '--detach', c2Cli.branchOid!])
    const detachedCli = getCliPorcelain(repo)
    const detachedFs = await readGitRefsFs({ gitDir, repoRoot: repo })
    assert.equal(detachedFs.ok, true)
    assert.equal(detachedFs.isDetached, true)
    assert.equal(detachedFs.headRef, null)
    assert.equal(detachedFs.branch, detachedCli.branch)
    assert.equal(detachedFs.branch, c2Cli.branchOid!.slice(0, 7))
    assert.equal(detachedFs.branchOid, detachedCli.branchOid)
    assert.equal(detachedFs.aheadBehind.status, 'no-upstream')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U06: linked worktree resolves commondir and honors extensions.worktreeConfig overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-worktree-'))
  try {
    const mainRepo = initTempRepo(root, 'main-repo')
    const wtDir = join(root, 'linked-wt')
    gitSync(mainRepo, ['worktree', 'add', '-b', 'wt/feature', wtDir])

    const mainGitDir = getGitDir(mainRepo)
    const wtGitDir = getGitDir(wtDir)
    const wtCli = getCliPorcelain(wtDir)

    const wtFs = await readGitRefsFs({ gitDir: wtGitDir, repoRoot: wtDir })
    assert.equal(wtFs.ok, true)
    assert.equal(
      realpathSync(wtFs.commonDir).replace(/\\/g, '/'),
      realpathSync(mainGitDir).replace(/\\/g, '/')
    )
    assert.equal(wtFs.branch, wtCli.branch)
    assert.equal(wtFs.branch, 'wt/feature')
    assert.equal(wtFs.branchOid, wtCli.branchOid)
    assert.equal(wtFs.capabilities.canUseFastStatus, true)

    // Enable extensions.worktreeConfig and set core.autocrlf=true ONLY in the linked worktree.
    gitSync(mainRepo, ['config', 'extensions.worktreeConfig', 'true'])
    gitSync(wtDir, ['config', '--worktree', 'core.autocrlf', 'true'])

    const mainAfter = await readGitRefsFs({ gitDir: mainGitDir, repoRoot: mainRepo })
    assert.equal(mainAfter.capabilities.worktreeConfig, true)
    assert.equal(mainAfter.capabilities.coreAutocrlf, 'false')
    assert.equal(mainAfter.capabilities.canUseFastStatus, true)

    const wtAfter = await readGitRefsFs({ gitDir: wtGitDir, repoRoot: wtDir })
    assert.equal(wtAfter.capabilities.worktreeConfig, true)
    assert.equal(wtAfter.capabilities.worktreeConfigLoaded, true)
    assert.equal(wtAfter.capabilities.coreAutocrlf, 'true')
    assert.equal(wtAfter.capabilities.coreAutocrlfExplicit, true)
    assert.equal(wtAfter.capabilities.canUseFastStatus, false)
    assert.equal(wtAfter.fallbackReason, 'core-autocrlf')

    // Per-worktree refs (`refs/worktree/*`) live under `wtGitDir`, not `commonDir`.
    mkdirSync(join(wtGitDir, 'refs', 'worktree'), { recursive: true })
    writeFileSync(join(wtGitDir, 'refs', 'worktree', 'custom'), `${wtCli.branchOid}\n`, 'utf8')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/worktree/custom\n', 'utf8')
    const wtPerWorktreeRef = await readGitRefsFs({ gitDir: wtGitDir, repoRoot: wtDir })
    assert.equal(wtPerWorktreeRef.ok, true)
    assert.equal(wtPerWorktreeRef.isDetached, true)
    assert.equal(wtPerWorktreeRef.branchOid, wtCli.branchOid)
    assert.equal(wtPerWorktreeRef.branch, wtCli.branchOid!.slice(0, 7))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U07: upstream tracking with local bare remote + local branch tracking, H===U zero-spawn, and (H,U) cache anchoring', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-upstream-'))
  try {
    const bareRemote = join(root, 'remote.git')
    mkdirSync(bareRemote, { recursive: true })
    gitSync(bareRemote, ['init', '--bare', '-b', 'main'])

    const repo = initTempRepo(root, 'work-repo')
    gitSync(repo, ['remote', 'add', 'origin', bareRemote])
    gitSync(repo, ['push', '-u', 'origin', 'main'])

    const gitDir = getGitDir(repo)
    const cache = new AheadBehindPairCache()

    // 1. In sync with origin/main: H === U -> 0-spawn equal-oid!
    const cliSynced = getCliPorcelain(repo)
    const fsSynced = await readGitRefsFs({ gitDir, repoRoot: repo, aheadBehindCache: cache })
    assert.equal(fsSynced.ok, true)
    assert.equal(fsSynced.upstreamRemote, 'origin')
    assert.equal(fsSynced.upstreamRef, 'refs/remotes/origin/main')
    assert.equal(fsSynced.upstreamOid, fsSynced.branchOid)
    assert.deepEqual(fsSynced.aheadBehind, {
      status: 'equal-oid',
      ahead: 0,
      behind: 0,
      needsCliAnchor: false,
      source: 'oid-equality'
    })
    assert.equal(cliSynced.ahead, 0)
    assert.equal(cliSynced.behind, 0)

    // 2. Two local commits ahead of origin/main: cache miss -> CLI anchor -> cache hit!
    writeFileSync(join(repo, 'README.md'), 'commit 2\n', 'utf8')
    gitSync(repo, ['add', 'README.md'])
    gitSync(repo, ['commit', '-m', 'c2'])
    writeFileSync(join(repo, 'README.md'), 'commit 3\n', 'utf8')
    gitSync(repo, ['add', 'README.md'])
    gitSync(repo, ['commit', '-m', 'c3'])

    const fsMiss = await readGitRefsFs({ gitDir, repoRoot: repo, aheadBehindCache: cache })
    assert.equal(fsMiss.aheadBehind.status, 'cache-miss')
    assert.equal(fsMiss.aheadBehind.needsCliAnchor, true)
    assert.notEqual(fsMiss.branchOid, fsMiss.upstreamOid)

    // Simulate single CLI anchor populating immutable (H, U) pair cache.
    const cliAhead = getCliPorcelain(repo)
    assert.equal(cliAhead.ahead, 2)
    assert.equal(cliAhead.behind, 0)
    cache.set(fsMiss.branchOid!, fsMiss.upstreamOid!, {
      ahead: cliAhead.ahead!,
      behind: cliAhead.behind!
    })

    const fsHit = await readGitRefsFs({ gitDir, repoRoot: repo, aheadBehindCache: cache })
    assert.deepEqual(fsHit.aheadBehind, {
      status: 'cache-hit',
      ahead: 2,
      behind: 0,
      needsCliAnchor: false,
      source: 'pair-cache'
    })

    // 3. Local branch upstream (`git branch --set-upstream-to=main` sets `remote = .`).
    gitSync(repo, ['checkout', '-b', 'topic'])
    gitSync(repo, ['branch', '--set-upstream-to=main'])
    const fsLocalTrack = await readGitRefsFs({ gitDir, repoRoot: repo, aheadBehindCache: cache })
    assert.equal(fsLocalTrack.upstreamRemote, '.')
    assert.equal(fsLocalTrack.upstreamRef, 'refs/heads/main')
    assert.equal(fsLocalTrack.upstreamOid, fsLocalTrack.branchOid)
    assert.equal(fsLocalTrack.aheadBehind.status, 'equal-oid')
    assert.equal(fsLocalTrack.aheadBehind.ahead, 0)
    assert.equal(fsLocalTrack.aheadBehind.behind, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U08: active operation sentinels (real MERGE_HEAD conflict + REBASE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD/BISECT_LOG/rebase-merge/rebase-apply)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-ops-'))
  try {
    const repo = initTempRepo(root, 'repo')
    const gitDir = getGitDir(repo)

    // Create a genuine git merge conflict so git writes MERGE_HEAD.
    gitSync(repo, ['checkout', '-b', 'side'])
    writeFileSync(join(repo, 'README.md'), 'side change\n', 'utf8')
    gitSync(repo, ['add', 'README.md'])
    gitSync(repo, ['commit', '-m', 'side commit'])

    gitSync(repo, ['checkout', 'main'])
    writeFileSync(join(repo, 'README.md'), 'main change\n', 'utf8')
    gitSync(repo, ['add', 'README.md'])
    gitSync(repo, ['commit', '-m', 'main commit'])

    let conflicted = false
    try {
      gitSync(repo, ['merge', 'side'])
    } catch {
      conflicted = true
    }
    assert.equal(conflicted, true)

    const duringMerge = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(duringMerge.hasActiveOperation, true)
    assert.ok(duringMerge.activeOperations.includes('merge'))
    assert.equal(duringMerge.canUseFastStatus, false)
    assert.equal(duringMerge.fallbackReason, 'active-git-operation')

    gitSync(repo, ['merge', '--abort'])
    const afterAbort = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(afterAbort.hasActiveOperation, false)
    assert.equal(afterAbort.canUseFastStatus, true)

    // Verify all remaining file and directory operation sentinels.
    const sentinelCases: Array<{ file: string; isDir?: boolean; expectedOp: string }> = [
      { file: 'REBASE_HEAD', expectedOp: 'rebase-head' },
      { file: 'CHERRY_PICK_HEAD', expectedOp: 'cherry-pick' },
      { file: 'REVERT_HEAD', expectedOp: 'revert' },
      { file: 'BISECT_LOG', expectedOp: 'bisect' },
      { file: 'rebase-merge', isDir: true, expectedOp: 'rebase-merge' },
      { file: 'rebase-apply', isDir: true, expectedOp: 'rebase-apply' }
    ]

    for (const sc of sentinelCases) {
      const target = join(gitDir, sc.file)
      if (sc.isDir) {
        mkdirSync(target, { recursive: true })
      } else {
        writeFileSync(target, 'sentinel\n', 'utf8')
      }
      const caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
      assert.equal(caps.hasActiveOperation, true)
      assert.ok(caps.activeOperations.includes(sc.expectedOp as never))
      assert.equal(caps.fallbackReason, 'active-git-operation')
      rmSync(target, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U09: detects core.autocrlf, core.eol, core.excludesFile, core.sparseCheckout, core.fsmonitor, and .gitattributes / info/attributes hazards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-caps-'))
  try {
    const repo = initTempRepo(root, 'repo')
    const gitDir = getGitDir(repo)

    // Baseline healthy repo.
    const cleanCaps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(cleanCaps.canUseFastStatus, true)
    assert.equal(cleanCaps.coreAutocrlf, 'false')
    assert.equal(cleanCaps.coreAutocrlfExplicit, true)
    assert.equal(typeof cleanCaps.coreFileMode, 'boolean')

    // Unset core.autocrlf is tracked via coreAutocrlfExplicit = false.
    gitSync(repo, ['config', '--unset', 'core.autocrlf'])
    const unsetCaps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(unsetCaps.coreAutocrlf, 'false')
    assert.equal(unsetCaps.coreAutocrlfExplicit, false)
    gitSync(repo, ['config', 'core.autocrlf', 'false'])

    // core.autocrlf = true -> conservative fallback.
    gitSync(repo, ['config', 'core.autocrlf', 'true'])
    let caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreAutocrlf, 'true')
    assert.equal(caps.canUseFastStatus, false)
    assert.equal(caps.fallbackReason, 'core-autocrlf')

    // core.autocrlf = input -> conservative fallback.
    gitSync(repo, ['config', 'core.autocrlf', 'input'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreAutocrlf, 'input')
    assert.equal(caps.fallbackReason, 'core-autocrlf')
    gitSync(repo, ['config', 'core.autocrlf', 'false'])

    // core.eol = crlf -> conservative fallback.
    gitSync(repo, ['config', 'core.eol', 'crlf'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreEol, 'crlf')
    assert.equal(caps.fallbackReason, 'core-eol')
    gitSync(repo, ['config', '--unset', 'core.eol'])

    // core.excludesFile (mixed-case key) -> detected and blocks unless allowed.
    gitSync(repo, ['config', 'core.excludesFile', '.extra-ignore'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreExcludesFile, '.extra-ignore')
    assert.equal(caps.fallbackReason, 'core-excludes-file')
    const capsAllowExcludes = await readGitCapabilitiesFs({
      gitDir,
      repoRoot: repo,
      allowCoreExcludesFile: true
    })
    assert.equal(capsAllowExcludes.canUseFastStatus, true)
    gitSync(repo, ['config', '--unset', 'core.excludesFile'])

    // core.fsmonitor = true -> surfaced in capabilities without forcing fallback.
    gitSync(repo, ['config', 'core.fsmonitor', 'true'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreFsmonitor, true)
    assert.equal(caps.canUseFastStatus, true)
    gitSync(repo, ['config', '--unset', 'core.fsmonitor'])

    // core.sparseCheckout = true -> fallback.
    gitSync(repo, ['config', 'core.sparseCheckout', 'true'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.coreSparseCheckout, true)
    assert.equal(caps.fallbackReason, 'sparse-checkout')
    gitSync(repo, ['config', '--unset', 'core.sparseCheckout'])

    // Non-transforming .gitattributes (`* -text`, `*.png binary`) stays fast.
    writeFileSync(join(repo, '.gitattributes'), '* -text\n*.png binary\n', 'utf8')
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.hasTransformAttributes, false)
    assert.equal(caps.canUseFastStatus, true)

    // Transforming .gitattributes (`filter=lfs`) triggers fallback.
    writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'utf8')
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.hasTransformAttributes, true)
    assert.deepEqual(caps.matchedAttributes, ['filter'])
    assert.equal(caps.canUseFastStatus, false)
    assert.equal(caps.fallbackReason, 'gitattributes-transform')
    unlinkSync(join(repo, '.gitattributes'))

    // `<commonDir>/info/attributes` with `ident` and `working-tree-encoding=`.
    mkdirSync(join(gitDir, 'info'), { recursive: true })
    writeFileSync(
      join(gitDir, 'info', 'attributes'),
      '*.txt ident\n*.utf16 working-tree-encoding=UTF-16\n',
      'utf8'
    )
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.hasTransformAttributes, true)
    assert.deepEqual([...caps.matchedAttributes].sort(), ['ident', 'working-tree-encoding'])
    assert.equal(caps.fallbackReason, 'gitattributes-transform')
    unlinkSync(join(gitDir, 'info', 'attributes'))

    // Tilde-prefixed `core.attributesFile` must trigger conservative fallback without reading $HOME.
    gitSync(repo, ['config', 'core.attributesFile', '~/.gitattributes'])
    caps = await readGitCapabilitiesFs({ gitDir, repoRoot: repo })
    assert.equal(caps.hasTransformAttributes, true)
    assert.deepEqual(caps.matchedAttributes, ['unreadable'])
    assert.equal(caps.canUseFastStatus, false)
    assert.equal(caps.fallbackReason, 'gitattributes-transform')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U10: detects sha256 objectFormat, reftable refStorage, and invalid/missing HEAD cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'onward-grf-formats-'))
  try {
    // 1. SHA-256 repository (via real git init --object-format=sha256, fallback to config if unsupported).
    const sha256Repo = join(root, 'sha256-repo')
    mkdirSync(sha256Repo, { recursive: true })
    try {
      gitSync(sha256Repo, ['init', '--object-format=sha256', '-b', 'main'])
    } catch {
      gitSync(sha256Repo, ['init', '-b', 'main'])
      writeFileSync(
        join(sha256Repo, '.git', 'config'),
        '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n',
        'utf8'
      )
    }
    const sha256Res = await readGitRefsFs({ gitDir: join(sha256Repo, '.git'), repoRoot: sha256Repo })
    assert.equal(sha256Res.ok, false)
    assert.equal(sha256Res.capabilities.objectFormat, 'sha256')
    assert.equal(sha256Res.capabilities.canUseFastStatus, false)
    assert.equal(sha256Res.fallbackReason, 'sha256-object-format')

    // 2. Reftable repository (via real git init --ref-format=reftable if supported, else sentinel + config).
    const reftableRepo = join(root, 'reftable-repo')
    mkdirSync(reftableRepo, { recursive: true })
    try {
      gitSync(reftableRepo, ['init', '--ref-format=reftable', '-b', 'main'])
    } catch {
      gitSync(reftableRepo, ['init', '-b', 'main'])
      writeFileSync(
        join(reftableRepo, '.git', 'config'),
        '[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefstorage = reftable\n',
        'utf8'
      )
      writeFileSync(join(reftableRepo, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n', 'utf8')
    }
    const reftableRes = await readGitRefsFs({ gitDir: join(reftableRepo, '.git'), repoRoot: reftableRepo })
    assert.equal(reftableRes.ok, false)
    assert.equal(reftableRes.capabilities.refStorage, 'reftable')
    assert.equal(reftableRes.capabilities.canUseFastStatus, false)
    assert.equal(reftableRes.fallbackReason, 'reftable-ref-storage')

    // 3. Missing HEAD degrades cleanly with `ok: false`, `fallbackReason: 'invalid-head'`.
    const brokenRepo = initTempRepo(root, 'broken-repo')
    unlinkSync(join(brokenRepo, '.git', 'HEAD'))
    const brokenRes = await readGitRefsFs({ gitDir: join(brokenRepo, '.git'), repoRoot: brokenRepo })
    assert.equal(brokenRes.ok, false)
    assert.equal(brokenRes.fallbackReason, 'invalid-head')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GRF-U11: worker-thread safety — git-refs-reader-fs imports only Node built-ins (zero electron / git-utils / child_process)', () => {
  const thisDir = fileURLToPath(new URL('.', import.meta.url))
  const modulePath = resolve(thisDir, '../../electron/main/git-refs-reader-fs.ts')
  const source = readFileSync(modulePath, 'utf8')

  assert.equal(/(?:from|require\()\s*['"]electron(?:\/|['"])/.test(source), false)
  assert.equal(/(?:from|require\()\s*['"]\.\/git-utils['"]/.test(source), false)
  assert.equal(/(?:from|require\()\s*['"](?:node:)?child_process['"]/.test(source), false)
  assert.equal(/\brequire\s*\(/.test(source), false)

  // Verify every static runtime import spec is a Node built-in (`fs` or `path`).
  const importRe = /^\s*import\s+(?!type\b)[^'"]*from\s+['"]([^'"]+)['"]/gm
  const specs: string[] = []
  let match: RegExpExecArray | null
  while ((match = importRe.exec(source)) !== null) {
    specs.push(match[1])
  }
  assert.deepEqual(specs.sort(), ['fs', 'path'])
})
