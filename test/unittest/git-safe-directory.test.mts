/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-safe-directory.test.mts
 *
 * Locks the Option 1C Git `safe.directory` pure-logic surface:
 *   - dubious-ownership stderr detection & repo-root extraction
 *   - read-only subcommand allowlist (strictly rejects mutating/network cmds)
 *   - hardened read-only argument construction (exact `-c` ordering + UNC prefix)
 *   - trust-target generation (`Z:/*` on Windows drives, null on UNC/POSIX)
 *   - strict trust-target validation (rejects bare `*`, flag injection, traversal)
 *   - single-repo diff outcome cloning & root-vs-submodule error propagation
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildDubiousOwnershipInfo,
  buildHardenedReadOnlyGitArgs,
  buildPreappliedDubiousDiffArgs,
  buildPreappliedDubiousReadOnlyArgs,
  buildSafeDirectoryTrustTargets,
  detectUnreachableGitAlternatesError,
  doesSafeDirectoryTargetMatchPath,
  DubiousOwnershipFallbackTracker,
  extractDubiousOwnershipPath,
  extractLeadingGitCPath,
  extractPosixMountShareWildcardTarget,
  extractUncShareWildcardTarget,
  formatGitExecError,
  formatGitSafeDirectoryValue,
  isDubiousOwnershipError,
  isGitDiffNotARepoError,
  isGitExecTimeoutError,
  isHeadRevisionUnresolvableError,
  isInvalidHeadObjectError,
  isReadOnlyDiffGitSubcommand,
  isReadOnlyGitSubcommand,
  isReadOnlyWorktreeGitSubcommand,
  isSafeDirectoryWildcardTarget,
  isSecondaryReadOnlyGitSubcommand,
  prependWindowsSmbWorktreeGitArgs,
  stripGitSafeDirectoryPrefix,
  validateSafeDirectoryTrustTarget
} from '../../electron/shared/git-safe-directory.ts'
import {
  applyRemoteReadOnlyWorktreeArgs,
  applyWindowsSmbReadOnlyWorktreeArgs,
  classifyUnreachablePosixAlternates,
  clearWindowsSmbUncCache,
  extractWindowsUncPath,
  inspectUnreachableGitAlternatesFs,
  isRemoteNetworkPath,
  isWindowsSmbPath,
  parseDarwinMountOutput,
  parseGitAlternatesContent,
  parseLinuxProcMounts,
  parseWindowsDriveInfoOutput,
  preserveWindowsMappedDrivePrefix,
  resolveGitStatusStrategy,
  resolveRemoteNetworkFsType,
  resolveWindowsSmbUncPath,
  shouldDisableCoreFileModeForRemotePath,
  SMB_UNC_CACHE_TTL_MS,
  SMB_UNC_TRANSIENT_ERROR_TTL_MS
} from '../../electron/main/git-smb-compat.ts'
import {
  classifyRepoDiffFailures,
  classifyStagedHeadInvalidError,
  cloneSingleRepoDiffOutcome,
  shouldSkipStagedDiffNumstat
} from '../../electron/main/git-diff-outcome.ts'

test('isDubiousOwnershipError detects Git dubious-ownership errors across string, Buffer, and Error shapes', () => {
  const winStderr = [
    "fatal: detected dubious ownership in repository at 'Z:/workspace/project'",
    'To add an exception for this directory, call:',
    '',
    '\tgit config --global --add safe.directory Z:/workspace/project'
  ].join('\n')

  assert.equal(isDubiousOwnershipError(winStderr), true)
  assert.equal(isDubiousOwnershipError(Buffer.from(winStderr, 'utf8')), true)
  assert.equal(isDubiousOwnershipError({ stderr: winStderr }), true)
  assert.equal(isDubiousOwnershipError(new Error(winStderr)), true)

  assert.equal(isDubiousOwnershipError('fatal: not a git repository (or any of the parent directories): .git'), false)
  assert.equal(isDubiousOwnershipError(''), false)
  assert.equal(isDubiousOwnershipError(null), false)
})

test('extractDubiousOwnershipPath extracts repo roots for Windows drives, UNC shares, spaces, and POSIX paths', () => {
  assert.equal(
    extractDubiousOwnershipPath("fatal: detected dubious ownership in repository at 'Z:/code/repo-a'\n"),
    'Z:/code/repo-a'
  )
  assert.equal(
    extractDubiousOwnershipPath("fatal: detected dubious ownership in repository at '//fileserver/share/my repo'\n"),
    '//fileserver/share/my repo'
  )
  assert.equal(
    extractDubiousOwnershipPath("fatal: detected dubious ownership in repository at '/mnt/smb/project'\n"),
    '/mnt/smb/project'
  )
  assert.equal(
    extractDubiousOwnershipPath('fatal: not a git repository'),
    null
  )
})

test('formatGitSafeDirectoryValue normalizes Windows drives, wildcards, UNC %(prefix)/, and POSIX paths', () => {
  assert.equal(formatGitSafeDirectoryValue('z:\\code\\repo\\', 'win32'), 'Z:/code/repo')
  assert.equal(formatGitSafeDirectoryValue('z:\\*', 'win32'), 'Z:/*')
  assert.equal(
    formatGitSafeDirectoryValue('\\\\fileserver\\share\\repo\\', 'win32'),
    '%(prefix)///fileserver/share/repo'
  )
  assert.equal(
    formatGitSafeDirectoryValue('%(prefix)///fileserver/share/repo/', 'win32'),
    '%(prefix)///fileserver/share/repo'
  )
  assert.equal(
    stripGitSafeDirectoryPrefix('%(prefix)///fileserver/share/repo'),
    '//fileserver/share/repo'
  )
  assert.equal(formatGitSafeDirectoryValue('/mnt/smb//repo/', 'linux'), '/mnt/smb/repo')
  assert.equal(formatGitSafeDirectoryValue('/', 'darwin'), '/')
})

test('isReadOnlyGitSubcommand allows read-only commands and strictly rejects mutating or network commands', () => {
  // Allowed read-only commands (including leading global options)
  for (const args of [
    ['status', '--porcelain=2', '--branch', '-z'],
    ['-c', 'core.quotepath=false', 'status', '--porcelain=2'],
    ['--no-optional-locks', '-C', 'Z:/code/repo', 'rev-parse', '--show-toplevel'],
    ['log', '-n', '50'],
    ['diff', '--numstat', '-z'],
    ['show', 'HEAD:README.md'],
    ['-c', 'core.quotepath=false', 'cat-file', '--batch'],
    ['ls-files', '--stage'],
    ['ls-tree', 'HEAD'],
    ['rev-list', '--count', 'HEAD'],
    ['symbolic-ref', '--short', 'HEAD'],
    ['for-each-ref'],
    ['branch', '--show-current'],
    ['branch', '--list'],
    ['config', '--get', 'remote.origin.url'],
    ['config', '--global', '--get-all', 'safe.directory'],
    ['submodule', 'status', '--recursive'],
    ['remote', 'get-url', 'origin']
  ]) {
    assert.equal(isReadOnlyGitSubcommand(args), true, `expected read-only: ${args.join(' ')}`)
  }

  // Strictly rejected mutating / network / unknown commands
  for (const args of [
    [],
    ['add', '--', 'a.txt'],
    ['reset', 'HEAD', '--', 'a.txt'],
    ['checkout', '--', 'a.txt'],
    ['switch', 'main'],
    ['restore', 'a.txt'],
    ['clean', '-f', '--', 'untracked.txt'],
    ['commit', '-m', 'msg'],
    ['stash', 'push'],
    ['fetch', 'origin'],
    ['pull', '--ff-only'],
    ['push', 'origin', 'main'],
    ['merge', 'other'],
    ['rebase', 'main'],
    ['hash-object', '-w', '--stdin'],
    ['update-index', '--add', '--cacheinfo', '100644', 'abc', 'a.txt'],
    ['submodule', 'update', '--init', '--force'],
    ['branch', '-D', 'old-branch'],
    ['branch', 'new-branch'],
    ['config', '--global', '--add', 'safe.directory', 'Z:/code/repo'],
    ['remote', 'add', 'upstream', 'https://example.invalid/repo.git'],
    ['--unknown-global-flag', 'status']
  ]) {
    assert.equal(isReadOnlyGitSubcommand(args), false, `expected rejected: ${args.join(' ')}`)
  }
})

test('buildHardenedReadOnlyGitArgs prepends scoped safe.directory + fsmonitor/diff.external hardening', () => {
  const args = buildHardenedReadOnlyGitArgs(
    'z:\\code\\project\\',
    ['-c', 'core.quotepath=false', 'status', '--porcelain=2'],
    'win32'
  )
  assert.deepEqual(args, [
    '-c', 'safe.directory=Z:/code/project',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=',
    '-c', 'core.quotepath=false',
    'status',
    '--porcelain=2'
  ])

  const uncArgs = buildHardenedReadOnlyGitArgs(
    '\\\\fileserver\\share\\repo',
    ['log', '-n', '10'],
    'win32'
  )
  assert.deepEqual(uncArgs.slice(0, 6), [
    '-c', 'safe.directory=%(prefix)///fileserver/share/repo',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external='
  ])

  // Mutating commands must throw
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['add', '.'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['fetch', 'origin'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['reset', 'HEAD'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['checkout', '--', 'a.txt'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['clean', '-f'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/code/project', ['submodule', 'update', '--force'], 'win32'))

  // Drive wildcards, UNC share wildcards, and bare `*` are never accepted for read-only per-repo hardening
  assert.throws(() => buildHardenedReadOnlyGitArgs('Z:/*', ['status'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('%(prefix)///fileserver/share/*', ['status'], 'win32'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('*', ['status'], 'win32'))
})

test('buildSafeDirectoryTrustTargets and buildDubiousOwnershipInfo compute repo + Windows drive/UNC-share targets', () => {
  // Local / subst Windows drive (no resolved UNC path) keeps `X:/*`
  assert.deepEqual(buildSafeDirectoryTrustTargets('z:\\code\\yocto\\frameworks', 'win32'), {
    repoTarget: 'Z:/code/yocto/frameworks',
    driveTarget: 'Z:/*'
  })
  // Mapped SMB drive with resolved UNC path uses canonical UNC repo target + share-scoped UNC wildcard
  assert.deepEqual(
    buildSafeDirectoryTrustTargets(
      'z:\\code\\yocto\\frameworks',
      'win32',
      '\\\\fileserver\\share\\code\\yocto\\frameworks'
    ),
    {
      repoTarget: '%(prefix)///fileserver/share/code/yocto/frameworks',
      driveTarget: '%(prefix)///fileserver/share/*'
    }
  )
  // Direct UNC path uses share-scoped UNC wildcard
  assert.deepEqual(buildSafeDirectoryTrustTargets('\\\\fileserver\\share\\repo', 'win32'), {
    repoTarget: '%(prefix)///fileserver/share/repo',
    driveTarget: '%(prefix)///fileserver/share/*'
  })
  assert.deepEqual(buildSafeDirectoryTrustTargets('/mnt/smb/repo', 'linux'), {
    repoTarget: '/mnt/smb/repo',
    driveTarget: '/mnt/smb/*'
  })
  assert.deepEqual(buildSafeDirectoryTrustTargets('/home/dev/repo', 'linux'), {
    repoTarget: '/home/dev/repo',
    driveTarget: null
  })
  assert.deepEqual(buildSafeDirectoryTrustTargets('/Users/dev/repo', 'darwin'), {
    repoTarget: '/Users/dev/repo',
    driveTarget: null
  })

  assert.deepEqual(buildDubiousOwnershipInfo('%(prefix)///fileserver/share/repo', true, 'win32'), {
    repoRoot: '//fileserver/share/repo',
    repoTarget: '%(prefix)///fileserver/share/repo',
    driveTarget: '%(prefix)///fileserver/share/*',
    readOnlyFallback: true
  })
  assert.deepEqual(
    buildDubiousOwnershipInfo(
      'Z:/code/yocto/frameworks',
      true,
      'win32',
      '//fileserver/share/code/yocto/frameworks'
    ),
    {
      repoRoot: 'Z:/code/yocto/frameworks',
      repoTarget: '%(prefix)///fileserver/share/code/yocto/frameworks',
      driveTarget: '%(prefix)///fileserver/share/*',
      readOnlyFallback: true
    }
  )
})

test('validateSafeDirectoryTrustTarget accepts valid absolute targets + share-scoped UNC wildcards and rejects unsafe patterns', () => {
  assert.equal(validateSafeDirectoryTrustTarget('z:\\code\\repo', 'win32'), 'Z:/code/repo')
  assert.equal(validateSafeDirectoryTrustTarget('z:/*', 'win32'), 'Z:/*')
  assert.equal(validateSafeDirectoryTrustTarget('\\\\srv\\share\\repo', 'win32'), '%(prefix)///srv/share/repo')
  assert.equal(validateSafeDirectoryTrustTarget('%(prefix)///srv/share/repo', 'win32'), '%(prefix)///srv/share/repo')
  assert.equal(validateSafeDirectoryTrustTarget('%(prefix)///srv/share/*', 'win32'), '%(prefix)///srv/share/*')
  assert.equal(validateSafeDirectoryTrustTarget('\\\\srv\\share\\*', 'win32'), '%(prefix)///srv/share/*')
  assert.equal(validateSafeDirectoryTrustTarget('//srv/share/*', 'win32'), '%(prefix)///srv/share/*')
  assert.equal(validateSafeDirectoryTrustTarget('/mnt/smb/repo', 'darwin'), '/mnt/smb/repo')

  assert.equal(extractUncShareWildcardTarget('\\\\srv\\share\\code\\repo'), '%(prefix)///srv/share/*')
  assert.equal(extractUncShareWildcardTarget('%(prefix)///srv/share/code/repo'), '%(prefix)///srv/share/*')
  assert.equal(extractUncShareWildcardTarget('Z:/code/repo'), null)
  assert.equal(extractUncShareWildcardTarget('//srv'), null)

  assert.equal(isSafeDirectoryWildcardTarget('Z:/*', 'win32'), true)
  assert.equal(isSafeDirectoryWildcardTarget('%(prefix)///srv/share/*', 'win32'), true)
  assert.equal(isSafeDirectoryWildcardTarget('%(prefix)///srv/share/repo', 'win32'), false)
  assert.equal(isSafeDirectoryWildcardTarget('%(prefix)///srv/share/*', 'linux'), false)

  // Reject bare *, host-only UNC wildcard, extra-depth wildcards, partial wildcards,
  // Windows wildcards on POSIX, device paths, flags, traversal, relative, control chars
  for (const [input, plat] of [
    ['*', 'win32'],
    ['*', 'linux'],
    ['Z:/code/*', 'win32'],
    ['%(prefix)///srv/*', 'win32'],
    ['//srv/*', 'win32'],
    ['%(prefix)///srv/share/sub/*', 'win32'],
    ['%(prefix)///srv/share/foo*', 'win32'],
    ['%(prefix)///srv/share/../*', 'win32'],
    ['//?/C:/*', 'win32'],
    ['//./share/*', 'win32'],
    ['//../share/*', 'win32'],
    ['%(prefix)///srv/share/*', 'darwin'],
    ['%(prefix)///srv/share/*', 'linux'],
    ['Z:/*', 'darwin'],
    ['Z:/*', 'linux'],
    ['--global', 'win32'],
    ['-c', 'linux'],
    ['relative/path', 'win32'],
    ['relative/path', 'linux'],
    ['Z:/code/../secret', 'win32'],
    ['/tmp/../etc', 'linux'],
    ['Z:/code/repo\nmalicious', 'win32'],
    ['Z:/code/repo\0', 'win32'],
    ['   ', 'win32']
  ] as const) {
    assert.equal(validateSafeDirectoryTrustTarget(input, plat), null, `expected rejected: ${input} (${plat})`)
  }
})

test('Option A1: SMB detection and read-only worktree command gating apply ONLY on win32 SMB worktree commands', () => {
  // Pure read-only worktree subcommand gating
  for (const args of [
    ['status', '--porcelain=2', '-z'],
    ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '--branch'],
    ['-C', 'Z:/code/repo', 'diff', '--numstat', '-z', '--'],
    ['--no-optional-locks', 'diff-files'],
    ['diff-index', '--cached', 'HEAD']
  ]) {
    assert.equal(isReadOnlyWorktreeGitSubcommand(args), true, `expected worktree read-only: ${args.join(' ')}`)
  }
  for (const args of [
    [],
    ['log', '-n', '50'],
    ['rev-parse', '--show-toplevel'],
    ['cat-file', '--batch'],
    ['show', 'HEAD:README.md'],
    ['ls-files', '-s', '-z'],
    ['branch', '--show-current'],
    ['add', '--', 'a.txt'],
    ['commit', '-m', 'msg'],
    ['reset', 'HEAD'],
    ['checkout', '--', 'a.txt'],
    ['fetch', 'origin'],
    ['push', 'origin', 'main'],
    ['--unknown-flag', 'status']
  ]) {
    assert.equal(isReadOnlyWorktreeGitSubcommand(args), false, `expected excluded: ${args.join(' ')}`)
  }

  // Idempotent prepending (includes fscache + preloadIndex for Windows SMB speedups)
  const once = prependWindowsSmbWorktreeGitArgs(['-c', 'core.quotepath=false', 'status', '--porcelain=2'])
  assert.deepEqual(once, [
    '-c', 'core.checkstat=minimal',
    '-c', 'core.filemode=false',
    '-c', 'core.fscache=true',
    '-c', 'core.preloadIndex=true',
    '-c', 'core.quotepath=false',
    'status', '--porcelain=2'
  ])
  assert.deepEqual(prependWindowsSmbWorktreeGitArgs(once), once)
  const explicitOverrides = prependWindowsSmbWorktreeGitArgs([
    '-c', 'core.fscache=false',
    '-c', 'core.preloadIndex=false',
    'status'
  ])
  assert.deepEqual(explicitOverrides, [
    '-c', 'core.checkstat=minimal',
    '-c', 'core.filemode=false',
    '-c', 'core.fscache=false',
    '-c', 'core.preloadIndex=false',
    'status'
  ])
  assert.throws(() => prependWindowsSmbWorktreeGitArgs(['log', '-n', '5']))

  // Pure UNC extraction (including Win32 extended-length `\\?\UNC\...`)
  assert.equal(extractWindowsUncPath('\\\\smb-host\\share\\code\\repo\\'), '//smb-host/share/code/repo')
  assert.equal(extractWindowsUncPath('\\\\?\\UNC\\smb-host\\share\\code\\repo'), '//smb-host/share/code/repo')
  assert.equal(extractWindowsUncPath('%(prefix)///smb-host/share/code/repo'), '//smb-host/share/code/repo')
  assert.equal(extractWindowsUncPath('C:\\Users\\dev\\repo'), null)
  assert.equal(extractWindowsUncPath('\\\\?\\C:\\Users\\dev\\repo'), null)
  assert.equal(extractWindowsUncPath('\\\\.\\pipe\\test'), null)
  assert.equal(extractWindowsUncPath('//smb-host'), null)
  assert.equal(extractWindowsUncPath('/mnt/smb/repo'), null)

  // Mapped SMB drive on win32 -> injects minimal checkstat + filemode=false + fscache + preloadIndex
  const fakeSmbRealpath = (p: string): string => {
    if (/^z:/i.test(p)) return '\\\\smb-host\\share\\code\\frameworks'
    if (/^d:/i.test(p)) return 'D:\\Projects\\local-repo'
    throw new Error('ENOENT')
  }
  const statusArgs = ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '-z']
  const mappedHit = applyWindowsSmbReadOnlyWorktreeArgs(statusArgs, 'Z:\\code\\frameworks', {
    platform: 'win32',
    nativeRealpathSync: fakeSmbRealpath
  })
  assert.equal(mappedHit.applied, true)
  assert.equal(mappedHit.uncPath, '//smb-host/share/code/frameworks')
  assert.deepEqual(mappedHit.args, [
    '-c', 'core.checkstat=minimal',
    '-c', 'core.filemode=false',
    '-c', 'core.fscache=true',
    '-c', 'core.preloadIndex=true',
    ...statusArgs
  ])

  // Direct UNC path on win32 needs zero nativeRealpathSync calls
  let realpathCalls = 0
  const directUncHit = applyWindowsSmbReadOnlyWorktreeArgs(['diff', '--numstat', '-z'], '\\\\smb-host\\share\\repo', {
    platform: 'win32',
    nativeRealpathSync: () => {
      realpathCalls += 1
      return 'D:\\unused'
    }
  })
  assert.equal(directUncHit.applied, true)
  assert.equal(realpathCalls, 0)

  // Local NTFS / subst drive on win32 -> 100% untouched
  const localMiss = applyWindowsSmbReadOnlyWorktreeArgs(statusArgs, 'D:\\Projects\\local-repo', {
    platform: 'win32',
    nativeRealpathSync: fakeSmbRealpath
  })
  assert.equal(localMiss.applied, false)
  assert.equal(localMiss.uncPath, null)
  assert.deepEqual(localMiss.args, statusArgs)

  // Missing/unreadable path -> safe fallback, never throws
  const missingMiss = applyWindowsSmbReadOnlyWorktreeArgs(statusArgs, 'Q:\\missing', {
    platform: 'win32',
    nativeRealpathSync: fakeSmbRealpath
  })
  assert.equal(missingMiss.applied, false)
  assert.deepEqual(missingMiss.args, statusArgs)

  // Non-worktree and mutating commands on win32 SMB -> untouched
  for (const nonWorktree of [['log', '-n', '5'], ['rev-parse', '--show-toplevel'], ['add', '--', 'a.txt']]) {
    const res = applyWindowsSmbReadOnlyWorktreeArgs(nonWorktree, 'Z:\\code\\frameworks', {
      platform: 'win32',
      nativeRealpathSync: fakeSmbRealpath
    })
    assert.equal(res.applied, false)
    assert.deepEqual(res.args, nonWorktree)
  }

  // Non-win32 platforms -> untouched with zero nativeRealpathSync calls
  for (const plat of ['darwin', 'linux'] as const) {
    let called = false
    const res = applyWindowsSmbReadOnlyWorktreeArgs(statusArgs, '//smb-host/share/repo', {
      platform: plat,
      nativeRealpathSync: () => {
        called = true
        return '\\\\smb-host\\share\\repo'
      }
    })
    assert.equal(res.applied, false)
    assert.equal(called, false)
    assert.equal(resolveWindowsSmbUncPath('//smb-host/share/repo', { platform: plat }), null)
    assert.equal(isWindowsSmbPath('//smb-host/share/repo', { platform: plat }), false)
  }

  // Leading `-C <smbPath>` is respected even when cwd is omitted
  const dashCHit = applyWindowsSmbReadOnlyWorktreeArgs(['-C', 'Z:\\code\\frameworks', 'status'], null, {
    platform: 'win32',
    nativeRealpathSync: fakeSmbRealpath
  })
  assert.equal(dashCHit.applied, true)
  clearWindowsSmbUncCache()

  // Static worker-thread safety audit for `git-smb-compat.ts` (zero Electron,
  // zero git-utils, and zero synchronous child_process spawns on hot path).
  const smbCompatPath = fileURLToPath(new URL('../../electron/main/git-smb-compat.ts', import.meta.url))
  const smbCompatSource = readFileSync(smbCompatPath, 'utf8')
  assert.ok(smbCompatSource.includes('SPDX-License-Identifier: Apache-2.0'))
  assert.ok(!/from\s+['"]electron['"]/.test(smbCompatSource))
  assert.ok(!/\b(?:execFileSync|execSync|spawnSync)\b/.test(smbCompatSource))
  assert.ok(!/from\s+['"]\.\/git-utils/.test(smbCompatSource))
})

test('Bug #3: DubiousOwnershipFallbackTracker and doesSafeDirectoryTargetMatchPath bridge mapped drives and UNC paths', () => {
  // Target matching across mapped drive + resolved UNC candidate pair
  assert.equal(
    doesSafeDirectoryTargetMatchPath(
      '%(prefix)///fileserver/share/*',
      ['Z:/code/frameworks', '//fileserver/share/code/frameworks'],
      'win32'
    ),
    true
  )
  assert.equal(
    doesSafeDirectoryTargetMatchPath(
      '%(prefix)///fileserver/other-share/*',
      ['Z:/code/frameworks', '//fileserver/share/code/frameworks'],
      'win32'
    ),
    false
  )
  assert.equal(
    doesSafeDirectoryTargetMatchPath(
      '%(prefix)///fileserver/share/code/frameworks',
      ['Z:/code/frameworks', '//fileserver/share/code/frameworks'],
      'win32'
    ),
    true
  )
  assert.equal(
    doesSafeDirectoryTargetMatchPath('Z:/*', ['Z:/code/frameworks'], 'win32'),
    true
  )

  const tracker = new DubiousOwnershipFallbackTracker({ maxEntries: 3, platform: 'win32' })
  // Record Git-reported UNC root paired with caller's mapped drive alias
  tracker.record('//fileserver/share/code/frameworks', ['Z:\\code\\frameworks'])
  assert.equal(tracker.get('Z:/code/frameworks'), '//fileserver/share/code/frameworks')
  assert.equal(tracker.get('z:\\code\\frameworks'), '//fileserver/share/code/frameworks')
  assert.equal(tracker.get('//fileserver/share/code/frameworks'), '//fileserver/share/code/frameworks')
  assert.equal(tracker.has('Z:/code/frameworks'), true)
  assert.equal(tracker.size(), 1)

  // Clearing by mapped-drive alias drops BOTH mapped-drive and UNC keys
  tracker.clearByTarget('Z:\\code\\frameworks')
  assert.equal(tracker.get('Z:/code/frameworks'), null)
  assert.equal(tracker.get('//fileserver/share/code/frameworks'), null)
  assert.equal(tracker.size(), 0)

  // Share-scoped wildcard clear removes matching share repos while preserving other shares
  tracker.record('//fileserver/share/repo-a', ['Z:\\repo-a'])
  tracker.record('//fileserver/share/repo-b', ['Z:\\repo-b'])
  tracker.record('//fileserver/other/repo-c', ['Y:\\repo-c'])
  tracker.clearByTarget('%(prefix)///fileserver/share/*')
  assert.equal(tracker.has('Z:/repo-a'), false)
  assert.equal(tracker.has('Z:/repo-b'), false)
  assert.equal(tracker.has('Y:/repo-c'), true)
  assert.equal(tracker.size(), 1)

  // LRU eviction cleans up all aliases of the evicted entry
  tracker.record('//fileserver/other/repo-d', ['Y:\\repo-d'])
  tracker.record('//fileserver/other/repo-e', ['Y:\\repo-e'])
  tracker.record('//fileserver/other/repo-f', ['Y:\\repo-f'])
  assert.equal(tracker.size(), 3)
  assert.equal(tracker.has('Y:/repo-c'), false)
  assert.equal(tracker.has('//fileserver/other/repo-c'), false)
  assert.equal(tracker.has('Y:/repo-f'), true)
})

test('Bug #4: formatGitExecError reports explicit timeout duration instead of bare Command failed', () => {
  const sigtermTimeout = {
    killed: true,
    signal: 'SIGTERM',
    code: null,
    stderr: '',
    message: 'Command failed: C:\\Program Files\\Git\\cmd\\git.exe -c safe.directory=Z:/repo status'
  }
  assert.equal(isGitExecTimeoutError(sigtermTimeout), true)
  assert.equal(formatGitExecError(sigtermTimeout, 10_000), 'Git command timed out after 10s.')

  const customTimeout = { code: 'ETIMEDOUT', stderr: '', timeoutMs: 15_000, message: 'spawnSync ETIMEDOUT' }
  assert.equal(isGitExecTimeoutError(customTimeout), true)
  assert.equal(formatGitExecError(customTimeout, 10_000), 'Git command timed out after 15s.')

  const timeoutWithStderr = { killed: true, signal: 'SIGKILL', stderr: 'partial output\n', timeoutMs: 10_000 }
  assert.equal(formatGitExecError(timeoutWithStderr), 'Git command timed out after 10s. partial output')

  const normalErr = {
    killed: false,
    signal: null,
    code: 128,
    stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/repo'\n",
    message: 'Command failed: git status'
  }
  assert.equal(isGitExecTimeoutError(normalErr), false)
  assert.equal(
    formatGitExecError(normalErr, 10_000),
    "fatal: detected dubious ownership in repository at '//fileserver/share/repo'"
  )

  const messageOnlyErr = { killed: false, signal: null, code: 1, stderr: '', message: 'ENOENT: git not found' }
  assert.equal(formatGitExecError(messageOnlyErr, 10_000), 'ENOENT: git not found')
})

test('cloneSingleRepoDiffOutcome preserves error instead of silently dropping it', () => {
  const errOutcome = cloneSingleRepoDiffOutcome(
    { files: [], error: 'Failed to run git status: fatal: detected dubious ownership' },
    (files) => [...files]
  )
  assert.deepEqual(errOutcome, {
    files: [],
    error: 'Failed to run git status: fatal: detected dubious ownership'
  })

  const okOutcome = cloneSingleRepoDiffOutcome(
    { files: [{ id: 1 }] },
    (files) => files.map((f) => ({ ...f }))
  )
  assert.deepEqual(okOutcome, { files: [{ id: 1 }] })
  assert.equal('error' in okOutcome, false)
})

test('classifyRepoDiffFailures fails loadGitDiff on root-repo error while keeping submodule errors non-fatal', () => {
  const rootFailed = classifyRepoDiffFailures([
    {
      root: 'Z:/code/repo',
      label: 'repo',
      isSubmodule: false,
      settled: { status: 'fulfilled', value: { files: [], error: 'Failed to run git status: exit 128' } }
    }
  ])
  assert.equal(rootFailed.rootError, 'Failed to run git status: exit 128')
  assert.equal(rootFailed.rootRepoRoot, 'Z:/code/repo')
  assert.deepEqual(rootFailed.submoduleErrors, [])

  const subOnlyFailed = classifyRepoDiffFailures([
    {
      root: 'Z:/code/repo',
      label: 'repo',
      isSubmodule: false,
      settled: { status: 'fulfilled', value: { files: [] } }
    },
    {
      root: 'Z:/code/repo/libs/sub',
      label: 'libs/sub',
      isSubmodule: true,
      settled: { status: 'rejected', reason: new Error('submodule status error') }
    }
  ])
  assert.equal(subOnlyFailed.rootError, null)
  assert.equal(subOnlyFailed.submoduleErrors.length, 1)
  assert.equal(subOnlyFailed.submoduleErrors[0].label, 'libs/sub')
  assert.equal(subOnlyFailed.submoduleErrors[0].error, 'submodule status error')
})

test('all new safe.directory and load-error UI copy keys exist in BOTH en and zh-CN dictionaries', () => {
  const dictPath = fileURLToPath(new URL('../../src/i18n/core.ts', import.meta.url))
  const source = readFileSync(dictPath, 'utf8')
  const requiredKeys = [
    'gitDiff.warning.loadError.title',
    'gitDiff.warning.loadError.message',
    'gitDiff.warning.loadError.retry',
    'gitDiff.warning.unreachableAlternates',
    'gitDiff.error.staleHeadSplitBrain',
    'gitHistory.warning.loadError.title',
    'gitHistory.warning.loadError.message',
    'gitHistory.warning.loadError.retry',
    'gitSafeDirectory.banner.readOnly',
    'gitSafeDirectory.banner.blocked',
    'gitSafeDirectory.action.trustRepo',
    'gitSafeDirectory.action.trustDrive',
    'gitSafeDirectory.action.trusting',
    'gitSafeDirectory.toast.trusted',
    'gitSafeDirectory.toast.alreadyTrusted',
    'gitSafeDirectory.toast.failed',
    'terminalGrid.syncFailed.dubiousOwnership'
  ]
  for (const key of requiredKeys) {
    const count = source.split(`'${key}':`).length - 1
    assert.equal(count, 2, `${key} must be defined once per locale (en + zh-CN), found ${count}`)
  }
})

test('Bug 1: isGitDiffNotARepoError and isReadOnlyDiffGitSubcommand detect exit-129 git diff fallback safely', () => {
  // Exact stderr from `git diff --numstat -z --` on an untrusted SMB repo
  const unstagedDiffErr = {
    code: 129,
    stderr:
      'warning: Not a git repository. Use --no-index to compare two paths outside a working tree\n' +
      'usage: git diff --no-index [<options>] <path> <path> [<pathspec>...]\n'
  }
  assert.equal(isGitDiffNotARepoError(unstagedDiffErr), true)
  assert.equal(isGitDiffNotARepoError(unstagedDiffErr.stderr), true)
  assert.equal(isGitDiffNotARepoError(Buffer.from(unstagedDiffErr.stderr, 'utf8')), true)

  // Exact stderr from `git diff --numstat -z --cached --` on an untrusted SMB repo
  const stagedDiffErr = {
    code: 129,
    stderr:
      "error: unknown option `cached'\n" +
      'usage: git diff --no-index [<options>] <path> <path> [<pathspec>...]\n'
  }
  assert.equal(isGitDiffNotARepoError(stagedDiffErr), true)

  // Exit 128 dubious ownership, exit 1 diff, and unrelated errors must NOT match
  assert.equal(
    isGitDiffNotARepoError({
      code: 128,
      stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/repo'\n"
    }),
    false
  )
  assert.equal(
    isGitDiffNotARepoError({
      code: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n'
    }),
    false
  )
  assert.equal(isGitDiffNotARepoError({ code: 1, stderr: 'error: Could not access file\n' }), false)
  assert.equal(isGitDiffNotARepoError({ code: 129, stderr: 'usage: git status [<options>]' }), false)
  assert.equal(isGitDiffNotARepoError(null), false)
  assert.equal(isGitDiffNotARepoError(''), false)

  // Strictly read-only diff subcommand gating
  for (const args of [
    ['diff', '--numstat', '-z', '--'],
    ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', '--cached', '--'],
    ['-C', 'Z:/code/repo', 'diff', '--name-status', '-z', '--'],
    ['--no-optional-locks', 'diff-files', '-p'],
    ['diff-index', '--cached', 'HEAD'],
    // `--no-index` AFTER `--` is a filename pathspec, not the flag
    ['diff', '--', '--no-index']
  ]) {
    assert.equal(isReadOnlyDiffGitSubcommand(args), true, `expected read-only diff: ${args.join(' ')}`)
  }
  for (const args of [
    ['diff', '--no-index', 'a.txt', 'b.txt'],
    ['status', '--porcelain=2', '-z'],
    ['rev-parse', '--show-toplevel'],
    ['log', '-n', '5'],
    ['add', '--', 'a.txt'],
    ['checkout', '--', 'a.txt'],
    ['push', 'origin', 'main'],
    []
  ]) {
    assert.equal(isReadOnlyDiffGitSubcommand(args), false, `expected excluded: ${args.join(' ')}`)
  }

  // Leading `-C` extraction stops at subcommand (ignores `diff -C` rename/copy flag)
  assert.equal(extractLeadingGitCPath(['-C', 'Z:\\code\\repo', 'diff', '--numstat']), 'Z:\\code\\repo')
  assert.equal(extractLeadingGitCPath(['-c', 'core.filemode=false', '-C', '/mnt/smb/repo', 'status']), '/mnt/smb/repo')
  assert.equal(extractLeadingGitCPath(['diff', '-C', '--numstat']), null)
})

test('Bug 1: DubiousOwnershipFallbackTracker.findForPath and buildPreappliedDubiousDiffArgs preserve external-trust clearing', () => {
  const tracker = new DubiousOwnershipFallbackTracker({ maxEntries: 16, platform: 'win32' })
  tracker.record('//fileserver/share/code/frameworks', ['Z:\\code\\frameworks'])

  // Exact + subdirectory + UNC ancestor lookups
  assert.equal(
    tracker.findForPath('Z:\\code\\frameworks'),
    '//fileserver/share/code/frameworks'
  )
  assert.equal(
    tracker.findForPath('Z:\\code\\frameworks\\subpkg\\src'),
    '//fileserver/share/code/frameworks'
  )
  assert.equal(
    tracker.findForPath('//fileserver/share/code/frameworks/subpkg/src'),
    '//fileserver/share/code/frameworks'
  )
  assert.equal(
    tracker.findForPath('Y:\\unrelated', ['//fileserver/share/code/frameworks/subpkg']),
    '//fileserver/share/code/frameworks'
  )
  // Sibling prefix must NEVER false-match
  assert.equal(tracker.findForPath('Z:\\code\\frameworks-other'), null)
  assert.equal(tracker.findForPath('//fileserver/share/code/frameworks-other'), null)

  // Nested repo prefers deepest recorded root; exact `get()` stays exact for banners
  tracker.record('//fileserver/share/code/frameworks/nested-sub', ['Z:\\code\\frameworks\\nested-sub'])
  assert.equal(
    tracker.findForPath('Z:\\code\\frameworks\\nested-sub\\pkg'),
    '//fileserver/share/code/frameworks/nested-sub'
  )
  assert.equal(tracker.get('Z:\\code\\frameworks\\trusted-child'), null)

  // Warm pre-apply triggers ONLY for read-only diff* commands
  const diffArgs = ['-c', 'core.checkstat=minimal', '-c', 'core.filemode=false', 'diff', '--numstat', '-z', '--']
  const warmDiff = buildPreappliedDubiousDiffArgs(
    tracker,
    diffArgs,
    ['Z:\\code\\frameworks\\subpkg'],
    'win32'
  )
  assert.equal(warmDiff.preappliedRoot, '//fileserver/share/code/frameworks')
  assert.deepEqual(warmDiff.args.slice(0, 6), [
    '-c', 'safe.directory=%(prefix)///fileserver/share/code/frameworks',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external='
  ])
  assert.deepEqual(warmDiff.args.slice(6), diffArgs)

  // Non-diff read-only commands (`status`, `rev-parse`, `log`) MUST NOT pre-apply so
  // external `git config --global --add safe.directory` clears the banner promptly.
  for (const probeCmd of [
    ['status', '--porcelain=2', '-z'],
    ['rev-parse', '--show-toplevel'],
    ['log', '-n', '10'],
    ['add', '--', 'a.txt'],
    ['diff', '--no-index', 'a.txt', 'b.txt']
  ]) {
    const res = buildPreappliedDubiousDiffArgs(tracker, probeCmd, ['Z:\\code\\frameworks'], 'win32')
    assert.equal(res.preappliedRoot, null, `must not pre-apply for: ${probeCmd.join(' ')}`)
    assert.deepEqual(res.args, probeCmd)
  }

  // Cold start (untracked repo) -> does not pre-apply (falls back to exit-129 rev-parse probe)
  const coldDiff = buildPreappliedDubiousDiffArgs(tracker, diffArgs, ['D:\\local\\clean-repo'], 'win32')
  assert.equal(coldDiff.preappliedRoot, null)
  assert.deepEqual(coldDiff.args, diffArgs)

  // Clearing trust removes subsequent diff pre-apply immediately
  tracker.clearByTarget('%(prefix)///fileserver/share/*')
  const afterClear = buildPreappliedDubiousDiffArgs(tracker, diffArgs, ['Z:\\code\\frameworks'], 'win32')
  assert.equal(afterClear.preappliedRoot, null)
})

test('P0-1: isGitDiffNotARepoError catches commit-range git diff exit-1 Could not access failure', () => {
  const commitRangeErr = {
    code: 1,
    stderr: "error: Could not access '4b825dc642cb6eb9a060e54bf8d69288fbee4904'\n"
  }
  const rangeArgs = ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'HEAD', '--']
  assert.equal(isGitDiffNotARepoError(commitRangeErr), true)
  assert.equal(isGitDiffNotARepoError(commitRangeErr, rangeArgs), true)
  assert.equal(
    isGitDiffNotARepoError(commitRangeErr, ['diff', '--numstat', '-z', 'abc1234', 'def5678', '--']),
    true
  )
  assert.equal(
    isGitDiffNotARepoError(commitRangeErr, ['diff', '--patch', '--no-color', 'abc1234', 'def5678', '--', 'src/a.ts']),
    true
  )

  // Explicit `--no-index` and non-diff commands must NEVER trigger the probe
  assert.equal(isGitDiffNotARepoError(commitRangeErr, ['diff', '--no-index', 'a.txt', 'b.txt']), false)
  assert.equal(isGitDiffNotARepoError(commitRangeErr, ['log', '-n', '10']), false)
  assert.equal(isGitDiffNotARepoError(commitRangeErr, ['status', '--porcelain=2']), false)
  // Exit code 2 or unrelated message must NOT match
  assert.equal(isGitDiffNotARepoError({ code: 2, stderr: "error: Could not access 'abc'" }, rangeArgs), false)
})

test('P0-4: extended-length UNC (\\\\?\\UNC\\ and //?/UNC/) strips cleanly in safe.directory formatting and validation', () => {
  assert.equal(
    formatGitSafeDirectoryValue('\\\\?\\UNC\\fileserver\\share\\code\\repo\\', 'win32'),
    '%(prefix)///fileserver/share/code/repo'
  )
  assert.equal(
    formatGitSafeDirectoryValue('//?/UNC/fileserver/share/code/repo/', 'win32'),
    '%(prefix)///fileserver/share/code/repo'
  )
  assert.equal(
    formatGitSafeDirectoryValue('%(prefix)///?/UNC/fileserver/share/code/repo', 'win32'),
    '%(prefix)///fileserver/share/code/repo'
  )
  assert.equal(
    extractUncShareWildcardTarget('\\\\?\\UNC\\fileserver\\share\\code\\repo'),
    '%(prefix)///fileserver/share/*'
  )
  assert.equal(
    extractUncShareWildcardTarget('//?/UNC/fileserver/share/code/repo'),
    '%(prefix)///fileserver/share/*'
  )
  assert.equal(
    validateSafeDirectoryTrustTarget('\\\\?\\UNC\\fileserver\\share\\code\\repo', 'win32'),
    '%(prefix)///fileserver/share/code/repo'
  )
  assert.equal(
    validateSafeDirectoryTrustTarget('\\\\?\\UNC\\fileserver\\share\\*', 'win32'),
    '%(prefix)///fileserver/share/*'
  )
  assert.equal(
    stripGitSafeDirectoryPrefix('%(prefix)///?/UNC/fileserver/share/repo'),
    '//fileserver/share/repo'
  )
  assert.deepEqual(
    buildHardenedReadOnlyGitArgs('\\\\?\\UNC\\fileserver\\share\\code\\repo', ['status'], 'win32'),
    [
      '-c', 'safe.directory=%(prefix)///fileserver/share/code/repo',
      '-c', 'core.fsmonitor=false',
      '-c', 'diff.external=',
      'status'
    ]
  )
  // Extended local device path `\\?\C:\*` remains strictly rejected
  assert.equal(validateSafeDirectoryTrustTarget('\\\\?\\C:\\*', 'win32'), null)
  assert.equal(extractUncShareWildcardTarget('\\\\?\\C:\\code\\repo'), null)
})

test('P2-3: POSIX share-scoped mount wildcards work for /Volumes, /mnt, and /media while rejecting unsafe patterns', () => {
  assert.deepEqual(buildSafeDirectoryTrustTargets('/Volumes/team-share/ws/repo', 'darwin'), {
    repoTarget: '/Volumes/team-share/ws/repo',
    driveTarget: '/Volumes/team-share/*'
  })
  assert.deepEqual(buildSafeDirectoryTrustTargets('/mnt/nas/ws/repo', 'linux'), {
    repoTarget: '/mnt/nas/ws/repo',
    driveTarget: '/mnt/nas/*'
  })
  assert.deepEqual(buildSafeDirectoryTrustTargets('/media/alice/nas/ws/repo', 'linux'), {
    repoTarget: '/media/alice/nas/ws/repo',
    driveTarget: '/media/alice/nas/*'
  })

  assert.equal(validateSafeDirectoryTrustTarget('/Volumes/team-share/*', 'darwin'), '/Volumes/team-share/*')
  assert.equal(validateSafeDirectoryTrustTarget('/mnt/nas/*', 'linux'), '/mnt/nas/*')
  assert.equal(validateSafeDirectoryTrustTarget('/media/alice/nas/*', 'linux'), '/media/alice/nas/*')
  assert.equal(isSafeDirectoryWildcardTarget('/Volumes/team-share/*', 'darwin'), true)
  assert.equal(isSafeDirectoryWildcardTarget('/mnt/nas/*', 'linux'), true)
  assert.equal(isSafeDirectoryWildcardTarget('/media/alice/nas/*', 'linux'), true)

  // Per-repo read-only hardening must still reject POSIX mount wildcards
  assert.throws(() => buildHardenedReadOnlyGitArgs('/Volumes/team-share/*', ['status'], 'darwin'))
  assert.throws(() => buildHardenedReadOnlyGitArgs('/mnt/nas/*', ['status'], 'linux'))

  // Matching & tracker clearing for POSIX mount wildcards (path-boundary safe)
  assert.equal(doesSafeDirectoryTargetMatchPath('/Volumes/nas/*', ['/Volumes/nas/ws/repo'], 'darwin'), true)
  assert.equal(doesSafeDirectoryTargetMatchPath('/Volumes/nas/*', ['/Volumes/nas2/ws/repo'], 'darwin'), false)
  assert.equal(doesSafeDirectoryTargetMatchPath('/mnt/smb/*', ['/mnt/smb/repo-a'], 'linux'), true)
  assert.equal(doesSafeDirectoryTargetMatchPath('/mnt/smb/*', ['/mnt/smb2/repo-a'], 'linux'), false)
  assert.equal(doesSafeDirectoryTargetMatchPath('/media/alice/nas/*', ['/media/alice/nas/repo-a'], 'linux'), true)
  assert.equal(doesSafeDirectoryTargetMatchPath('/media/alice/nas/*', ['/media/bob/nas/repo-a'], 'linux'), false)

  const linuxTracker = new DubiousOwnershipFallbackTracker({ platform: 'linux' })
  linuxTracker.record('/mnt/smb/repo-a')
  linuxTracker.record('/mnt/smb/repo-b')
  linuxTracker.record('/mnt/other/repo-c')
  linuxTracker.clearByTarget('/mnt/smb/*')
  assert.equal(linuxTracker.has('/mnt/smb/repo-a'), false)
  assert.equal(linuxTracker.has('/mnt/smb/repo-b'), false)
  assert.equal(linuxTracker.has('/mnt/other/repo-c'), true)

  // Strictly rejected wildcard patterns on POSIX
  for (const [input, plat] of [
    ['*', 'darwin'],
    ['*', 'linux'],
    ['/Volumes/*', 'darwin'],
    ['/Volumes/nas/sub/*', 'darwin'],
    ['/Volumes/../etc/*', 'darwin'],
    ['/Volumes/nas/*', 'linux'],
    ['/mnt/*', 'linux'],
    ['/mnt/nas/sub/*', 'linux'],
    ['/mnt/../etc/*', 'linux'],
    ['/mnt/nas/*', 'darwin'],
    ['/media/*', 'linux'],
    ['/media/alice/*', 'linux'],
    ['/media/alice/nas/sub/*', 'linux'],
    ['/media/alice/../*', 'linux'],
    ['/home/alice/*', 'linux'],
    ['/Users/alice/*', 'darwin']
  ] as const) {
    assert.equal(validateSafeDirectoryTrustTarget(input, plat), null, `expected rejected: ${input} (${plat})`)
    assert.equal(extractPosixMountShareWildcardTarget(input, plat), null, `expected no wildcard: ${input} (${plat})`)
  }
})

test('C01/C06: isSecondaryReadOnlyGitSubcommand and buildPreappliedDubiousReadOnlyArgs keep status/rev-parse probing naturally', () => {
  for (const args of [
    ['diff', '--numstat', '-z', '--'],
    ['diff-files', '-p'],
    ['diff-index', '--cached', 'HEAD'],
    ['log', '-n', '50'],
    ['rev-list', '--count', 'HEAD'],
    ['show', 'HEAD:README.md'],
    ['ls-files', '-s', '-z'],
    ['ls-tree', 'HEAD'],
    ['cat-file', '--batch'],
    ['merge-base', 'HEAD', 'main'],
    ['check-ignore', 'foo.o'],
    ['symbolic-ref', '--short', 'HEAD'],
    ['for-each-ref'],
    ['branch', '--show-current'],
    ['tag', '--list'],
    ['tag', '-l', 'v*'],
    ['config', '--get', 'remote.origin.url'],
    ['remote', 'get-url', 'origin'],
    ['stash', 'list'],
    ['stash', 'show']
  ]) {
    assert.equal(isSecondaryReadOnlyGitSubcommand(args), true, `expected secondary read-only: ${args.join(' ')}`)
  }

  for (const args of [
    ['status', '--porcelain=2', '-z'],
    ['rev-parse', '--show-toplevel'],
    ['diff', '--no-index', 'a.txt', 'b.txt'],
    ['add', '--', 'a.txt'],
    ['fetch', '--quiet'],
    ['tag', 'v1.0.0'],
    ['tag', '-d', 'v1.0.0'],
    ['tag', '-a', 'v1.0.0', '-m', 'release'],
    ['stash'],
    ['stash', 'push'],
    ['stash', 'pop'],
    ['stash', 'drop'],
    ['config', '--global', '--add', 'safe.directory', 'Z:/repo']
  ]) {
    assert.equal(isSecondaryReadOnlyGitSubcommand(args), false, `expected excluded: ${args.join(' ')}`)
  }

  const tracker = new DubiousOwnershipFallbackTracker({ platform: 'win32' })
  tracker.record('//fileserver/share/code/frameworks', ['Z:\\code\\frameworks'])

  const preLog = buildPreappliedDubiousReadOnlyArgs(
    tracker,
    ['-c', 'core.quotepath=false', 'log', '-n', '50'],
    ['Z:\\code\\frameworks'],
    'win32'
  )
  assert.equal(preLog.preappliedRoot, '//fileserver/share/code/frameworks')
  assert.deepEqual(preLog.args.slice(0, 6), [
    '-c', 'safe.directory=%(prefix)///fileserver/share/code/frameworks',
    '-c', 'core.fsmonitor=false',
    '-c', 'diff.external='
  ])

  // Primary probes (`status` and `rev-parse`) must NEVER pre-apply
  assert.equal(
    buildPreappliedDubiousReadOnlyArgs(tracker, ['status', '--porcelain=2'], ['Z:\\code\\frameworks'], 'win32').preappliedRoot,
    null
  )
  assert.equal(
    buildPreappliedDubiousReadOnlyArgs(tracker, ['rev-parse', '--show-toplevel'], ['Z:\\code\\frameworks'], 'win32').preappliedRoot,
    null
  )
})

test('C09: detectUnreachableGitAlternatesError classifies remote-host alternates across win32, darwin, and linux', async () => {
  const normErr =
    'error: unable to normalize alternate object path: /srv/git-mirror/kernel.git/objects\n' +
    'fatal: unable to read tree (deadbeef)\n'
  assert.deepEqual(detectUnreachableGitAlternatesError(normErr, 'win32'), {
    alternatePath: '/srv/git-mirror/kernel.git/objects',
    reason: 'linux-host-alternate-on-windows'
  })

  const missingObjErr = {
    stderr: 'error: object directory /mnt/mirror/repo.git/objects does not exist; check .git/objects/info/alternates\n'
  }
  assert.deepEqual(detectUnreachableGitAlternatesError(missingObjErr, 'win32'), {
    alternatePath: '/mnt/mirror/repo.git/objects',
    reason: 'linux-host-alternate-on-windows'
  })
  assert.deepEqual(detectUnreachableGitAlternatesError(missingObjErr, 'darwin'), {
    alternatePath: '/mnt/mirror/repo.git/objects',
    reason: 'unreachable-remote-alternate'
  })
  assert.deepEqual(detectUnreachableGitAlternatesError(missingObjErr, 'linux'), {
    alternatePath: '/mnt/mirror/repo.git/objects',
    reason: 'unreachable-remote-alternate'
  })

  // Windows local paths and unrelated errors must NOT match
  assert.equal(
    detectUnreachableGitAlternatesError(
      'error: object directory C:/missing/objects does not exist; check .git/objects/info/alternates',
      'win32'
    ),
    null
  )
  assert.equal(detectUnreachableGitAlternatesError('fatal: bad revision HEAD', 'win32'), null)

  // POSIX pure-FS inspection verifies local existence when requested
  const scratch = await mkdtemp(join(tmpdir(), 'onward-posix-alt-'))
  try {
    const gitDir = join(scratch, '.git')
    await mkdir(join(gitDir, 'objects', 'info'), { recursive: true })
    await writeFile(
      join(gitDir, 'objects', 'info', 'alternates'),
      '/nonexistent-remote-mirror-9f2a/repo.git/objects\n',
      'utf8'
    )
    const posixInspect = await inspectUnreachableGitAlternatesFs(gitDir, {
      platform: 'darwin',
      checkLocalExistence: true
    })
    assert.equal(posixInspect.hasUnreachablePosixAlternate, true)
    assert.deepEqual(posixInspect.unreachablePaths, ['/nonexistent-remote-mirror-9f2a/repo.git/objects'])
    assert.equal(posixInspect.hasLocalPacks, false)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test('P0-3 + P1-7 + status strategy: universal remote network detection, 3s transient-error TTL, mapped-drive preservation, and adaptive status tiers', () => {
  clearWindowsSmbUncCache()
  try {
    // 1. Direct UNC variants (including WSL and extended UNC)
    assert.equal(isRemoteNetworkPath('\\\\fileserver\\share\\repo', { platform: 'win32' }), true)
    assert.equal(isRemoteNetworkPath('//fileserver/share/repo', { platform: 'win32' }), true)
    assert.equal(isRemoteNetworkPath('\\\\?\\UNC\\fileserver\\share\\repo', { platform: 'win32' }), true)
    assert.equal(isRemoteNetworkPath('\\\\wsl$\\Ubuntu\\home\\dev\\repo', { platform: 'win32' }), true)
    assert.equal(isRemoteNetworkPath('\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo', { platform: 'win32' }), true)

    // 2. Non-UNC DRIVE_REMOTE provider (e.g. SSHFS-Win / Dokan / WebDAV / VirtualBox)
    const sshfsDriveOpts = {
      platform: 'win32' as const,
      nativeRealpathSync: (p: string) => p, // non-UNC realpath
      driveTypeLookup: (letter: string) => (letter === 'S' ? 'remote' : 'local')
    }
    assert.equal(resolveWindowsSmbUncPath('S:\\repos\\app', sshfsDriveOpts), null)
    assert.equal(isRemoteNetworkPath('S:\\repos\\app', sshfsDriveOpts), true)
    assert.equal(isWindowsSmbPath('S:\\repos\\app', sshfsDriveOpts), true)
    assert.equal(isRemoteNetworkPath('C:\\repos\\app', sshfsDriveOpts), false)

    const sshfsArgs = applyWindowsSmbReadOnlyWorktreeArgs(['status', '--porcelain=2'], 'S:\\repos\\app', sshfsDriveOpts)
    assert.equal(sshfsArgs.applied, true)
    assert.equal(sshfsArgs.uncPath, null)
    assert.deepEqual(sshfsArgs.args.slice(0, 4), ['-c', 'core.checkstat=minimal', '-c', 'core.filemode=false'])

    // 3. Windows DriveInfo parser
    const parsedDrives = parseWindowsDriveInfoOutput('C=Fixed\r\nD=Fixed\r\nZ=Network\r\nS=Network\r\nE=Removable\r\n')
    assert.equal(parsedDrives.get('C'), 'local')
    assert.equal(parsedDrives.get('Z'), 'remote')
    assert.equal(parsedDrives.get('S'), 'remote')
    assert.equal(parsedDrives.get('E'), 'local')

    // 4. 3s transient-error TTL (NOT 60s) & known-remote drive letter preservation
    let clock = 10_000
    let failTransient = false
    let calls = 0
    const flakyRealpath = (p: string): string => {
      calls += 1
      if (failTransient) {
        const err = new Error('EIO') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      }
      return p.replace(/^Z:/i, '\\\\fileserver\\share')
    }

    // Seed known-remote Z: via a healthy UNC lookup
    assert.equal(
      resolveWindowsSmbUncPath('Z:\\ws\\repo-a', {
        platform: 'win32',
        nativeRealpathSync: flakyRealpath,
        now: () => clock,
        useCacheInTest: true
      }),
      '//fileserver/share/ws/repo-a'
    )
    assert.equal(calls, 1)

    // Transient disconnect on a new path Z:\ws\repo-b:
    // - resolveWindowsSmbUncPath caches null for ONLY 3s (not 60s)
    // - isRemoteNetworkPath STILL returns true because Z: is known remote!
    failTransient = true
    assert.equal(
      resolveWindowsSmbUncPath('Z:\\ws\\repo-b', {
        platform: 'win32',
        nativeRealpathSync: flakyRealpath,
        now: () => clock,
        useCacheInTest: true
      }),
      null
    )
    assert.equal(
      isRemoteNetworkPath('Z:\\ws\\repo-b', {
        platform: 'win32',
        nativeRealpathSync: flakyRealpath,
        now: () => clock,
        useCacheInTest: true
      }),
      true
    )

    // Within 3s, cached null avoids hammering realpathSync.native
    clock += SMB_UNC_TRANSIENT_ERROR_TTL_MS - 500
    failTransient = false
    const callsBeforeRetry = calls
    assert.equal(
      resolveWindowsSmbUncPath('Z:\\ws\\repo-b', {
        platform: 'win32',
        nativeRealpathSync: flakyRealpath,
        now: () => clock,
        useCacheInTest: true
      }),
      null
    )
    assert.equal(calls, callsBeforeRetry)

    // After 3s (long before 60s!), retries and recovers immediately
    clock += 600
    assert.ok(SMB_UNC_TRANSIENT_ERROR_TTL_MS < SMB_UNC_CACHE_TTL_MS)
    assert.equal(
      resolveWindowsSmbUncPath('Z:\\ws\\repo-b', {
        platform: 'win32',
        nativeRealpathSync: flakyRealpath,
        now: () => clock,
        useCacheInTest: true
      }),
      '//fileserver/share/ws/repo-b'
    )
    assert.equal(calls, callsBeforeRetry + 1)

    // Passing `{ platform: process.platform }` (as production callers do) MUST
    // still consult `smbUncCache` and `winDriveTypeCache` rather than bypassing
    // caches; foreign-platform overrides still bypass host caches.
    if (process.platform === 'win32') {
      assert.equal(
        resolveWindowsSmbUncPath('Z:\\ws\\repo-a', {
          platform: 'win32',
          now: () => clock
        }),
        '//fileserver/share/ws/repo-a'
      )
      assert.equal(
        isRemoteNetworkPath('Z:\\ws\\repo-unseen-on-cached-remote-drive', {
          platform: 'win32',
          now: () => clock
        }),
        true
      )
      assert.equal(
        isRemoteNetworkPath('Z:\\ws\\repo-a', {
          platform: 'linux',
          now: () => clock
        }),
        false
      )
    }

    // 5. Linux /proc/mounts remote detection (longest-prefix match + octal escape + GVFS)
    const procMounts = [
      '/dev/sda1 / ext4 rw,relatime 0 0',
      '//fileserver/share /mnt/team\\040share cifs rw,relatime 0 0',
      'nfs-srv:/export /mnt/nfs nfs4 rw,relatime 0 0',
      'dev@host:/src /home/dev/remote fuse.sshfs rw,nosuid 0 0',
      'gvfsd-fuse /run/user/1000/gvfs fuse.gvfsd-fuse rw,nosuid,nodev 0 0',
      '/dev/sdb1 /mnt/nfs/local_cache ext4 rw 0 0'
    ].join('\n')
    assert.equal(parseLinuxProcMounts(procMounts).length, 6)
    assert.equal(isRemoteNetworkPath('/mnt/team share/ws/repo', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(isRemoteNetworkPath('/mnt/nfs/repo', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(isRemoteNetworkPath('/home/dev/remote/proj', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(isRemoteNetworkPath('/run/user/1000/gvfs/smb-share:server=nas,share=code/repo', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(isRemoteNetworkPath('/mnt/nfs/local_cache/repo', { platform: 'linux', procMountsContent: procMounts }), false)
    assert.equal(isRemoteNetworkPath('/home/dev/local-repo', { platform: 'linux', procMountsContent: procMounts }), false)

    // Linux CIFS/GVFS disables filemode & omits Windows-only fscache; NFS preserves filemode
    assert.equal(resolveRemoteNetworkFsType('/mnt/team share/ws/repo', { platform: 'linux', procMountsContent: procMounts }), 'cifs')
    assert.equal(shouldDisableCoreFileModeForRemotePath('/mnt/team share/ws/repo', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(shouldDisableCoreFileModeForRemotePath('/run/user/1000/gvfs/smb-share:server=nas/repo', { platform: 'linux', procMountsContent: procMounts }), true)
    assert.equal(shouldDisableCoreFileModeForRemotePath('/mnt/nfs/repo', { platform: 'linux', procMountsContent: procMounts }), false)
    const linuxCifsArgs = applyRemoteReadOnlyWorktreeArgs(['status', '--porcelain=2'], '/mnt/team share/ws/repo', {
      platform: 'linux',
      procMountsContent: procMounts
    })
    assert.equal(linuxCifsArgs.applied, true)
    assert.deepEqual(linuxCifsArgs.args, [
      '-c', 'core.checkstat=minimal',
      '-c', 'core.filemode=false',
      '-c', 'core.preloadIndex=true',
      'status', '--porcelain=2'
    ])
    const linuxNfsArgs = applyRemoteReadOnlyWorktreeArgs(['status', '--porcelain=2'], '/mnt/nfs/repo', {
      platform: 'linux',
      procMountsContent: procMounts
    })
    assert.equal(linuxNfsArgs.applied, true)
    assert.deepEqual(linuxNfsArgs.args, [
      '-c', 'core.checkstat=minimal',
      '-c', 'core.preloadIndex=true',
      'status', '--porcelain=2'
    ])

    // 6. macOS mount output detection (excludes local APFS/ExFAT external drives under /Volumes)
    const darwinMount = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk4s1 on /Volumes/FastSSD (apfs, local, nodev, nosuid)',
      '//alice@fileserver/share on /Volumes/TeamShare (smbfs, nodev, nosuid, mounted by alice)',
      'nfs-srv:/export on /Volumes/NfsCode (nfs, nodev, nosuid)',
      'dev@host:/work on /Users/alice/sshfs_mnt (macfuse, nodev, nosuid)'
    ].join('\n')
    assert.equal(parseDarwinMountOutput(darwinMount).length, 5)
    assert.equal(isRemoteNetworkPath('/Volumes/TeamShare/repo', { platform: 'darwin', darwinMountsOutput: darwinMount }), true)
    assert.equal(isRemoteNetworkPath('/Volumes/NfsCode/repo', { platform: 'darwin', darwinMountsOutput: darwinMount }), true)
    assert.equal(isRemoteNetworkPath('/Users/alice/sshfs_mnt/repo', { platform: 'darwin', darwinMountsOutput: darwinMount }), true)
    assert.equal(isRemoteNetworkPath('/Volumes/FastSSD/repo', { platform: 'darwin', darwinMountsOutput: darwinMount }), false)
    assert.equal(isRemoteNetworkPath('/Users/alice/repo', { platform: 'darwin', darwinMountsOutput: darwinMount }), false)

    // macOS smbfs injects checkstat=minimal + filemode=false + preloadIndex=true (without Windows fscache)
    const darwinSmbArgs = applyRemoteReadOnlyWorktreeArgs(['status', '--porcelain=2'], '/Volumes/TeamShare/repo', {
      platform: 'darwin',
      darwinMountsOutput: darwinMount
    })
    assert.equal(darwinSmbArgs.applied, true)
    assert.deepEqual(darwinSmbArgs.args, [
      '-c', 'core.checkstat=minimal',
      '-c', 'core.filemode=false',
      '-c', 'core.preloadIndex=true',
      'status', '--porcelain=2'
    ])
    // macOS local APFS external drive stays untouched
    assert.equal(
      applyRemoteReadOnlyWorktreeArgs(['status', '--porcelain=2'], '/Volumes/FastSSD/repo', {
        platform: 'darwin',
        darwinMountsOutput: darwinMount
      }).applied,
      false
    )

    // 7. P1-7 mapped drive letter preservation
    assert.equal(
      preserveWindowsMappedDrivePrefix(
        '//fileserver/share/code/ws/apps',
        'Z:/code/ws/apps/sysui',
        '//fileserver/share/code/ws/apps/sysui',
        'win32'
      ),
      'Z:/code/ws/apps'
    )
    // Subdirectory share mapping (`Z:` -> `\\fileserver\share\team`)
    assert.equal(
      preserveWindowsMappedDrivePrefix(
        '//fileserver/share/team/code/apps/.git',
        'z:\\code\\apps\\sub',
        '//fileserver/share/team/code/apps/sub',
        'win32'
      ),
      'Z:/code/apps/.git'
    )
    // Path escaping outside mapped share root stays UNC (never fabricates bogus Z: path)
    assert.equal(
      preserveWindowsMappedDrivePrefix(
        '//fileserver/share/other/repo',
        'Z:/code/apps',
        '//fileserver/share/team/code/apps',
        'win32'
      ),
      '//fileserver/share/other/repo'
    )

    // 8. Adaptive remote Git status strategy tiers
    assert.deepEqual(
      resolveGitStatusStrategy({ isRemote: false, indexSizeBytes: 80 * 1024 * 1024 }),
      { untrackedMode: 'all', timeoutMs: 10_000, tier: 'default' }
    )
    assert.deepEqual(
      resolveGitStatusStrategy({ isRemote: true, indexSizeBytes: 1.5 * 1024 * 1024 }),
      { untrackedMode: 'all', timeoutMs: 10_000, tier: 'default' }
    )
    assert.deepEqual(
      resolveGitStatusStrategy({ isRemote: true, indexSizeBytes: 7.3 * 1024 * 1024 }),
      { untrackedMode: 'normal', timeoutMs: 25_000, tier: 'large-remote' }
    )
    assert.deepEqual(
      resolveGitStatusStrategy({ isRemote: true, indexSizeBytes: 66.7 * 1024 * 1024 }),
      { untrackedMode: 'normal', timeoutMs: 45_000, tier: 'mega-remote' }
    )

    // 9. P1-3 root status timeout propagation
    const timeoutOutcome = cloneSingleRepoDiffOutcome(
      { files: [], error: 'Failed to run git status: Git command timed out after 10s.', timedOut: true },
      (f) => [...f]
    )
    assert.equal(timeoutOutcome.timedOut, true)
    const classifiedTimeout = classifyRepoDiffFailures([
      {
        root: 'Z:/code/big-repo',
        label: 'big-repo',
        isSubmodule: false,
        settled: { status: 'fulfilled', value: timeoutOutcome }
      }
    ])
    assert.equal(classifiedTimeout.rootTimedOut, true)
  } finally {
    clearWindowsSmbUncCache()
  }
})

test('SMB HEAD split-brain: isInvalidHeadObjectError & isHeadRevisionUnresolvableError positive/negative cases', () => {
  // Positive cases: exact stderr & wrapped Errors when HEAD itself cannot be resolved
  for (const positive of [
    "fatal: invalid object name 'HEAD'.",
    "fatal: invalid object name 'HEAD'\n",
    "Command failed: git.exe -c safe.directory=%(prefix)///fileserver/share/repo cat-file -s HEAD:src/bridge.c\nfatal: invalid object name 'HEAD'.\n",
    'fatal: Not a valid object name HEAD',
    "fatal: Not a valid object name 'HEAD'.",
    { stderr: Buffer.from("fatal: invalid object name 'HEAD'.\n", 'utf8') },
    { message: "Failed to read Git file metadata: Error: fatal: invalid object name 'HEAD'." },
    new Error('Failed to read Git file metadata', {
      cause: { stderr: "fatal: invalid object name 'HEAD'.\n" }
    })
  ]) {
    assert.equal(isInvalidHeadObjectError(positive), true, `expected match: ${String(positive)}`)
    assert.equal(isHeadRevisionUnresolvableError(positive), true, `expected unresolvable match: ${String(positive)}`)
  }

  // Negative cases: missing path inside valid HEAD, other refs, dubious ownership, empty inputs
  for (const negative of [
    "fatal: path 'src/bridge.c' does not exist in 'HEAD'",
    "fatal: invalid object name 'HEAD:src/bridge.c'.",
    "fatal: invalid object name 'HEAD~1'.",
    "fatal: invalid object name 'HEADLESS'.",
    "fatal: invalid object name 'main'.",
    "fatal: detected dubious ownership in repository at '//fileserver/share/repo'\n",
    "fatal: bad revision 'HEAD'",
    '',
    null,
    undefined,
    {}
  ]) {
    assert.equal(isInvalidHeadObjectError(negative), false, `expected non-match: ${String(negative)}`)
  }

  // Revision-level HEAD failures (from `git diff --numstat -z --cached HEAD --`)
  assert.equal(isHeadRevisionUnresolvableError("fatal: bad revision 'HEAD'\n"), true)
  assert.equal(
    isHeadRevisionUnresolvableError("fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree."),
    true
  )
  assert.equal(isHeadRevisionUnresolvableError("fatal: bad revision 'origin/main'"), false)
})

test('SMB HEAD split-brain: shouldSkipStagedDiffNumstat and classifyStagedHeadInvalidError decision tables', () => {
  const validOid = '1111111111111111111111111111111111111111'

  // Normal healthy repo -> run staged numstat
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: true, isUnborn: false, branchOid: validOid }),
    { skip: false, reason: null }
  )
  // Invalid/unreadable HEAD (including when masked by core-autocrlf capability) -> skip empty-tree scan
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: false, isUnborn: false, branchOid: null, fallbackReason: 'invalid-head' }),
    { skip: true, reason: 'invalid-head' }
  )
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: false, isUnborn: false, branchOid: null, fallbackReason: 'core-autocrlf' }),
    { skip: true, reason: 'invalid-head' }
  )
  // Unborn repo (zero commits) -> skip empty-tree scan
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: true, isUnborn: true, branchOid: null }),
    { skip: true, reason: 'unborn-head' }
  )
  // Unsupported pure-FS backends -> keep Git CLI authoritative
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: false, isUnborn: false, branchOid: null, refStorage: 'reftable', fallbackReason: 'reftable-ref-storage' }),
    { skip: false, reason: null }
  )
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: false, isUnborn: false, branchOid: null, objectFormat: 'sha256', fallbackReason: 'sha256-object-format' }),
    { skip: false, reason: null }
  )
  assert.deepEqual(
    shouldSkipStagedDiffNumstat({ ok: false, isUnborn: false, branchOid: null, fallbackReason: 'packed-refs-too-large' }),
    { skip: false, reason: null }
  )
  assert.deepEqual(shouldSkipStagedDiffNumstat(null), { skip: false, reason: null })

  // Unborn vs transient remote SMB stale-HEAD split-brain classification
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: false,
      fileStatus: 'M',
      refs: { ok: true, isUnborn: true, branchOid: null }
    }),
    'unborn-empty-original'
  )
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: true,
      fileStatus: 'A',
      refs: { ok: true, isUnborn: true, branchOid: null }
    }),
    'unborn-empty-original'
  )
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: true,
      fileStatus: 'M',
      refs: { ok: true, isUnborn: true, branchOid: null }
    }),
    'stale-head-split-brain'
  )
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: true,
      fileStatus: 'D',
      refs: { ok: true, isUnborn: true, branchOid: null }
    }),
    'stale-head-split-brain'
  )
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: true,
      fileStatus: 'M',
      refs: { ok: false, isUnborn: false, branchOid: null, fallbackReason: 'invalid-head' }
    }),
    'stale-head-split-brain'
  )
  assert.equal(
    classifyStagedHeadInvalidError({
      isRemote: false,
      fileStatus: 'M',
      refs: { ok: false, isUnborn: false, branchOid: null, fallbackReason: 'invalid-head' }
    }),
    'stale-head-split-brain'
  )
})

test('Gap 2: parseGitAlternatesContent & inspectUnreachableGitAlternatesFs distinguish alternates-only vs partial-object repos', async () => {
  // Pure parser & classifier
  const parsed = parseGitAlternatesContent([
    '# comment line',
    '',
    '  /srv/mirror/base.git/objects  ',
    '"/srv/mirror/with spaces/objects"',
    '//fileserver/share/shared-objects',
    '../relative/objects',
    '/srv/mirror/base.git/objects'
  ].join('\n'))
  assert.deepEqual(parsed, [
    '/srv/mirror/base.git/objects',
    '/srv/mirror/with spaces/objects',
    '//fileserver/share/shared-objects',
    '../relative/objects'
  ])
  assert.deepEqual(classifyUnreachablePosixAlternates(parsed, 'win32'), [
    '/srv/mirror/base.git/objects',
    '/srv/mirror/with spaces/objects'
  ])
  assert.deepEqual(classifyUnreachablePosixAlternates(parsed, 'linux'), [])
  assert.deepEqual(classifyUnreachablePosixAlternates(parsed, 'darwin'), [])

  // Outcome propagation preserves unreachableAlternatesPath without relying on raw stderr text
  const clonedOutcome = cloneSingleRepoDiffOutcome(
    {
      files: [],
      error: 'Clean alternates message',
      unreachableAlternatesPath: '/srv/mirror/base.git/objects'
    },
    (f) => [...f]
  )
  assert.equal(clonedOutcome.unreachableAlternatesPath, '/srv/mirror/base.git/objects')
  const classified = classifyRepoDiffFailures([
    {
      root: 'Z:/ws/alt-repo',
      label: 'alt-repo',
      isSubmodule: false,
      settled: { status: 'fulfilled', value: clonedOutcome }
    }
  ])
  assert.equal(classified.rootUnreachableAlternatesPath, '/srv/mirror/base.git/objects')

  // Thin-FS inspection on real temporary directories
  const scratchDir = await mkdtemp(join(tmpdir(), 'onward-alternates-fs-'))
  try {
    // 1. Alternates-only repo (POSIX alternate + zero local .pack files) -> fast-fail candidate
    const altOnlyGitDir = join(scratchDir, 'alt-only', '.git')
    await mkdir(join(altOnlyGitDir, 'objects', 'info'), { recursive: true })
    await mkdir(join(altOnlyGitDir, 'objects', 'pack'), { recursive: true })
    await writeFile(
      join(altOnlyGitDir, 'objects', 'info', 'alternates'),
      '/srv/mirror/project.git/objects\n',
      'utf8'
    )
    const altOnlyWin = await inspectUnreachableGitAlternatesFs(altOnlyGitDir, { platform: 'win32' })
    assert.deepEqual(altOnlyWin, {
      hasUnreachablePosixAlternate: true,
      unreachablePaths: ['/srv/mirror/project.git/objects'],
      hasLocalPacks: false
    })
    // Non-win32 platforms never flag POSIX alternates as unreachable
    const altOnlyLinux = await inspectUnreachableGitAlternatesFs(altOnlyGitDir, { platform: 'linux' })
    assert.deepEqual(altOnlyLinux, {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    })

    // 2. Partial-object repo (POSIX alternate + local .pack present) -> hasLocalPacks: true (MUST NOT fast-fail!)
    const partialGitDir = join(scratchDir, 'partial-repo', '.git')
    await mkdir(join(partialGitDir, 'objects', 'info'), { recursive: true })
    await mkdir(join(partialGitDir, 'objects', 'pack'), { recursive: true })
    await writeFile(
      join(partialGitDir, 'objects', 'info', 'alternates'),
      '/srv/mirror/kernel.git/objects\n',
      'utf8'
    )
    await writeFile(
      join(partialGitDir, 'objects', 'pack', 'pack-1234567890abcdef.pack'),
      'PACK',
      'utf8'
    )
    const partialWin = await inspectUnreachableGitAlternatesFs(partialGitDir, { platform: 'win32' })
    assert.deepEqual(partialWin, {
      hasUnreachablePosixAlternate: true,
      unreachablePaths: ['/srv/mirror/kernel.git/objects'],
      hasLocalPacks: true
    })

    // 3. Linked worktree / `.git` gitfile + `commondir` resolves commonDir alternates cleanly
    const commonGitDir = join(scratchDir, 'shared-common-git')
    const worktreeGitDir = join(commonGitDir, 'worktrees', 'wt1')
    const worktreeRoot = join(scratchDir, 'wt1-checkout')
    await mkdir(join(commonGitDir, 'objects', 'info'), { recursive: true })
    await mkdir(worktreeGitDir, { recursive: true })
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8')
    await writeFile(join(worktreeRoot, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8')
    await writeFile(
      join(commonGitDir, 'objects', 'info', 'alternates'),
      '/srv/mirror/worktree-ref.git/objects\n',
      'utf8'
    )
    const wtInspect = await inspectUnreachableGitAlternatesFs(join(worktreeRoot, '.git'), {
      platform: 'win32'
    })
    assert.deepEqual(wtInspect, {
      hasUnreachablePosixAlternate: true,
      unreachablePaths: ['/srv/mirror/worktree-ref.git/objects'],
      hasLocalPacks: false
    })

    // 4. Normal repo with no alternates file -> clean no-op
    const normalGitDir = join(scratchDir, 'normal-repo', '.git')
    await mkdir(join(normalGitDir, 'objects', 'pack'), { recursive: true })
    const normalWin = await inspectUnreachableGitAlternatesFs(normalGitDir, { platform: 'win32' })
    assert.deepEqual(normalWin, {
      hasUnreachablePosixAlternate: false,
      unreachablePaths: [],
      hasLocalPacks: true
    })
  } finally {
    await rm(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
