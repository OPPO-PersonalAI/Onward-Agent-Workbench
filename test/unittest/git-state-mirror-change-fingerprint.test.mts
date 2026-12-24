/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-state-mirror-change-fingerprint.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  makeGitFileStatus,
  parseStatusPorcelainV2Z,
  type ParsedStatus
} from '../../electron/main/git-porcelain-parse.ts'
import {
  buildCanonicalStatusDigest,
  buildMirrorChangeFingerprint,
  buildMirrorChangeFingerprintFromParsed,
  extractPorcelainV2StagedOids,
  formatStatTokenForFingerprint,
  isPorcelainV2StatusOutput,
  type CanonicalStatusFingerprintInput
} from '../../electron/main/git-state-mirror-change-fingerprint.ts'

// --- ctime-exclusion invariant (the Windows invalidation-storm root cause) ---
test('formatStatTokenForFingerprint excludes ctime: a ctime-only change does not flip the token', () => {
  const base = { mtimeNs: 1000n, size: 42n, mode: 33188n }
  // Same content (mtime/size/mode) but a different ctime — what an NTFS
  // metadata touch (AV/EDR/Search) produces. Must hash identically.
  const ctimeTouched = { ...base, ctimeNs: 9999n } as unknown as { mtimeNs: bigint; size: bigint; mode: bigint }
  assert.equal(
    formatStatTokenForFingerprint(base),
    formatStatTokenForFingerprint(ctimeTouched),
    'ctime-only change must NOT change the fingerprint token'
  )
})

test('formatStatTokenForFingerprint still reacts to a real edit (mtime/size change)', () => {
  const base = { mtimeNs: 1000n, size: 42n, mode: 33188n }
  assert.notEqual(formatStatTokenForFingerprint(base), formatStatTokenForFingerprint({ ...base, mtimeNs: 1001n }), 'mtime change must flip token')
  assert.notEqual(formatStatTokenForFingerprint(base), formatStatTokenForFingerprint({ ...base, size: 43n }), 'size change must flip token')
})

const execFileAsync = promisify(execFile)

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'buffer',
    maxBuffer: 1024 * 1024
  }) as { stdout: Buffer }
  return stdout.toString('utf8')
}

async function createRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'onward-git-fingerprint.'))
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await git(repo, ['config', 'core.safecrlf', 'false'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  await git(repo, ['config', 'user.email', 'test@example.com'])
  await git(repo, ['config', 'user.name', 'Test'])
  await writeFile(join(repo, 'a.txt'), 'one\n')
  await git(repo, ['add', 'a.txt'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  return repo
}

async function statusRaw(repo: string): Promise<string> {
  return await git(repo, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
}

async function fingerprint(repo: string) {
  const raw = await statusRaw(repo)
  const parsed = parseStatusPorcelainV2Z(raw, repo)
  const result = await buildMirrorChangeFingerprint(repo, raw, parsed.files)
  return { raw, parsed, result }
}

async function indexBlobOid(repo: string, relPath: string): Promise<string> {
  return (await git(repo, ['rev-parse', `:${relPath}`])).trim().toLowerCase()
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

test('change fingerprint ignores git-status index stat churn', async () => {
  const repo = await createRepo()
  try {
    await writeFile(join(repo, 'a.txt'), 'two\n')
    const first = await fingerprint(repo)
    await delay(50)
    const second = await fingerprint(repo)

    assert.equal(first.raw, second.raw)
    assert.equal(first.result.fingerprint, second.result.fingerprint)
    assert.equal(first.result.statCount, 1)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('change fingerprint changes for repeated unstaged edits with stable porcelain shape', async () => {
  const repo = await createRepo()
  try {
    await writeFile(join(repo, 'a.txt'), 'two\n')
    const first = await fingerprint(repo)
    await delay(50)
    await writeFile(join(repo, 'a.txt'), 'TWO\n')
    const second = await fingerprint(repo)

    assert.equal(first.raw, second.raw)
    assert.notEqual(first.result.fingerprint, second.result.fingerprint)
    assert.equal(second.result.statCount, 1)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('change fingerprint changes for staged edits through porcelain index oid', async () => {
  const repo = await createRepo()
  try {
    await writeFile(join(repo, 'a.txt'), 'two\n')
    await git(repo, ['add', 'a.txt'])
    const first = await fingerprint(repo)
    await delay(50)
    await writeFile(join(repo, 'a.txt'), 'three\n')
    await git(repo, ['add', 'a.txt'])
    const second = await fingerprint(repo)

    assert.notEqual(first.raw, second.raw)
    assert.notEqual(first.result.fingerprint, second.result.fingerprint)
    assert.equal(first.result.statCount, 0)
    assert.equal(second.result.statCount, 0)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase 4A canonical ParsedStatus fingerprint unification tests
// ---------------------------------------------------------------------------

test('CF-U06: ts-fast ParsedStatus and cli-fallback porcelain v2 produce the EXACT SAME SHA-1 fingerprint across repo states', async () => {
  const repo = await createRepo()
  try {
    await writeFile(join(repo, 'b.txt'), 'b-base\n')
    await writeFile(join(repo, 'del-staged.txt'), 'bye-staged\n')
    await writeFile(join(repo, 'del-worktree.txt'), 'bye-wt\n')
    await writeFile(join(repo, 'rename-src.txt'), 'rename content that is long enough for detection\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'seed'])

    // 1. Clean repo: cli 3-arg raw == cli 3-arg with parsedStatus == ts-fast 2-arg ParsedStatus
    const cleanRaw = await statusRaw(repo)
    const cleanParsed = parseStatusPorcelainV2Z(cleanRaw, repo)
    const cleanCliLegacy = await buildMirrorChangeFingerprint(repo, cleanRaw, cleanParsed.files)
    const cleanCliExplicit = await buildMirrorChangeFingerprint(repo, cleanRaw, cleanParsed.files, {
      parsedStatus: cleanParsed
    })
    const cleanTsFast = await buildMirrorChangeFingerprint(repo, cleanParsed)
    assert.equal(cleanTsFast.fingerprint, cleanCliLegacy.fingerprint)
    assert.equal(cleanTsFast.fingerprint, cleanCliExplicit.fingerprint)
    assert.equal(cleanTsFast.statCount, 0)

    // 2. Mixed state: unstaged mod, untracked file in nested dir, worktree delete,
    //    staged mod + unstaged mod (MM), staged add, staged delete, and rename.
    await mkdir(join(repo, 'sub'), { recursive: true })
    await writeFile(join(repo, 'sub', 'untracked.txt'), 'new untracked\n')
    await writeFile(join(repo, 'a.txt'), 'staged-a\n')
    await git(repo, ['add', 'a.txt'])
    await writeFile(join(repo, 'a.txt'), 'staged-a-plus-worktree-edit\n')
    await writeFile(join(repo, 'b.txt'), 'unstaged-b\n')
    await writeFile(join(repo, 'added-staged.txt'), 'brand new staged\n')
    await git(repo, ['add', 'added-staged.txt'])
    await git(repo, ['rm', '-q', 'del-staged.txt'])
    await unlink(join(repo, 'del-worktree.txt'))
    await git(repo, ['mv', 'rename-src.txt', 'rename-dst.txt'])

    const mixedRaw = await statusRaw(repo)
    const mixedParsed = parseStatusPorcelainV2Z(mixedRaw, repo)

    // Simulate `ts-fast`: constructs ParsedStatus (in a DIFFERENT file order!)
    // + staged index blob OIDs directly from `.git/index` (zero rawStatus stdout).
    const tsFastStagedOids = new Map<string, string>([
      ['a.txt', await indexBlobOid(repo, 'a.txt')],
      ['added-staged.txt', await indexBlobOid(repo, 'added-staged.txt')],
      ['rename-dst.txt', await indexBlobOid(repo, 'rename-dst.txt')]
      // Note: `del-staged.txt` is absent from `.git/index` (porcelain emits 40 zeros);
      // both must normalize to '' so hashes match!
    ])
    const tsFastInput: CanonicalStatusFingerprintInput = {
      ...mixedParsed,
      files: [...mixedParsed.files].reverse(),
      stagedOids: tsFastStagedOids
    }

    const mixedCliLegacy = await buildMirrorChangeFingerprint(repo, mixedRaw, mixedParsed.files)
    const mixedCliExplicit = await buildMirrorChangeFingerprint(repo, mixedRaw, mixedParsed.files, {
      parsedStatus: mixedParsed
    })
    const mixedTsFast = await buildMirrorChangeFingerprint(repo, tsFastInput)

    assert.equal(
      mixedTsFast.fingerprint,
      mixedCliLegacy.fingerprint,
      'ts-fast canonical ParsedStatus + index OIDs MUST equal cli-fallback porcelain v2 fingerprint'
    )
    assert.equal(mixedTsFast.fingerprint, mixedCliExplicit.fingerprint)
    assert.equal(mixedTsFast.fileCount, mixedCliLegacy.fileCount)
    assert.equal(mixedTsFast.statCount, mixedCliLegacy.statCount)
    assert.equal(mixedTsFast.missingCount, 1, 'del-worktree.txt missing count must agree')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('CF-U07: file order permutation and Windows separator/drive normalization produce identical fingerprints', async () => {
  const filesA = [
    makeGitFileStatus({ filename: 'src/b.ts', status: 'M', changeType: 'unstaged', repoRoot: 'C:\\Work\\Repo' }),
    makeGitFileStatus({ filename: 'src/a.ts', status: 'M', changeType: 'staged', repoRoot: 'C:\\Work\\Repo' }),
    makeGitFileStatus({ filename: 'src/a.ts', status: 'M', changeType: 'unstaged', repoRoot: 'C:\\Work\\Repo' }),
    makeGitFileStatus({
      filename: 'src/new.ts',
      originalFilename: 'src/old.ts',
      status: 'R',
      changeType: 'staged',
      repoRoot: 'C:\\Work\\Repo'
    }),
    makeGitFileStatus({ filename: 'untracked.md', status: '?', changeType: 'untracked', repoRoot: 'C:\\Work\\Repo' })
  ]
  const filesB = [
    makeGitFileStatus({ filename: 'untracked.md', status: '?', changeType: 'untracked', repoRoot: 'c:/Work/Repo/' }),
    makeGitFileStatus({
      filename: 'src\\new.ts',
      originalFilename: 'src\\old.ts',
      status: 'R',
      changeType: 'staged',
      repoRoot: 'c:/Work/Repo/'
    }),
    makeGitFileStatus({ filename: 'src\\a.ts', status: 'M', changeType: 'unstaged', repoRoot: 'c:/Work/Repo/' }),
    makeGitFileStatus({ filename: 'src\\b.ts', status: 'M', changeType: 'unstaged', repoRoot: 'c:/Work/Repo/' }),
    makeGitFileStatus({ filename: 'src\\a.ts', status: 'M', changeType: 'staged', repoRoot: 'c:/Work/Repo/' })
  ]

  const stagedOids = {
    'src/a.ts': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'src/new.ts': 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  }
  const parsedA: CanonicalStatusFingerprintInput = {
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    ahead: 1,
    behind: 2,
    status: 'mixed',
    files: filesA,
    stagedOids
  }
  const parsedB: CanonicalStatusFingerprintInput = {
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    ahead: 1,
    behind: 2,
    status: 'mixed',
    files: filesB,
    stagedOids: new Map(Object.entries(stagedOids))
  }

  assert.equal(buildCanonicalStatusDigest(parsedA), buildCanonicalStatusDigest(parsedB))

  const mockStat = async (absPath: string) => ({
    mtimeNs: BigInt(absPath.endsWith('b.ts') ? 2000 : 1000),
    size: 128n,
    mode: 33188n
  })
  const fpA = await buildMirrorChangeFingerprintFromParsed('C:\\Work\\Repo', parsedA, { statPath: mockStat })
  const fpB = await buildMirrorChangeFingerprintFromParsed('c:/Work/Repo/', parsedB, { statPath: mockStat })
  assert.equal(fpA.fingerprint, fpB.fingerprint)
  assert.equal(fpA.statCount, 3)
})

test('CF-U08: every semantic status and stat delta changes the canonical digest / fingerprint', async () => {
  const baseFile = makeGitFileStatus({
    filename: 'src/app.ts',
    status: 'M',
    changeType: 'staged',
    repoRoot: '/repo'
  })
  const baseUnstaged = makeGitFileStatus({
    filename: 'src/work.ts',
    status: 'M',
    changeType: 'unstaged',
    repoRoot: '/repo'
  })
  const baseInput: CanonicalStatusFingerprintInput = {
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    ahead: 0,
    behind: 0,
    status: 'modified',
    files: [baseFile, baseUnstaged],
    stagedOids: { 'src/app.ts': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
  }
  const baseDigest = buildCanonicalStatusDigest(baseInput)

  const mutations: Array<[string, CanonicalStatusFingerprintInput]> = [
    ['branch rename', { ...baseInput, branch: 'feature' }],
    ['branch null vs empty', { ...baseInput, branch: null }],
    ['branchOid move', { ...baseInput, branchOid: '2222222222222222222222222222222222222222' }],
    ['branchOid null', { ...baseInput, branchOid: null }],
    ['ahead count', { ...baseInput, ahead: 1 }],
    ['ahead undefined vs 0', { ...baseInput, ahead: undefined }],
    ['behind count', { ...baseInput, behind: 1 }],
    ['behind undefined vs 0', { ...baseInput, behind: undefined }],
    ['status bucket', { ...baseInput, status: 'mixed' }],
    ['changeType flip', { ...baseInput, files: [{ ...baseFile, changeType: 'unstaged' }, baseUnstaged] }],
    ['file status flip', { ...baseInput, files: [{ ...baseFile, status: 'A' }, baseUnstaged] }],
    ['originalFilename added', { ...baseInput, files: [{ ...baseFile, originalFilename: 'src/old.ts' }, baseUnstaged] }],
    [
      'submoduleFlags flip',
      {
        ...baseInput,
        files: [
          {
            ...baseFile,
            isSubmoduleEntry: true,
            submoduleFlags: { commitChanged: true, workTreeModified: false, untrackedContent: false }
          },
          baseUnstaged
        ]
      }
    ],
    [
      'stagedOid change (re-staged edit)',
      { ...baseInput, stagedOids: { 'src/app.ts': 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }
    ]
  ]

  for (const [label, mutated] of mutations) {
    assert.notEqual(
      buildCanonicalStatusDigest(mutated),
      baseDigest,
      `canonical digest MUST change on: ${label}`
    )
  }

  // Distinct `null` vs `''` branch names must not collide.
  assert.notEqual(
    buildCanonicalStatusDigest({ ...baseInput, branch: null }),
    buildCanonicalStatusDigest({ ...baseInput, branch: '' })
  )

  // All-zero staged OID normalizes to absent OID (staged deletion parity between CLI and ts-fast).
  assert.equal(
    buildCanonicalStatusDigest({
      ...baseInput,
      stagedOids: { 'src/app.ts': '0000000000000000000000000000000000000000' }
    }),
    buildCanonicalStatusDigest({ ...baseInput, stagedOids: {} })
  )

  // Plain-object `stagedOids` must not resolve Object.prototype properties (`toString`, `constructor`, `valueOf`).
  const protoFiles = [
    makeGitFileStatus({ filename: 'toString', status: 'A', changeType: 'staged', repoRoot: '/repo' }),
    makeGitFileStatus({ filename: 'constructor', status: 'A', changeType: 'staged', repoRoot: '/repo' }),
    makeGitFileStatus({ filename: 'valueOf', status: 'A', changeType: 'staged', repoRoot: '/repo' })
  ]
  assert.equal(
    buildCanonicalStatusDigest({ ...baseInput, files: protoFiles, stagedOids: {} }),
    buildCanonicalStatusDigest({ ...baseInput, files: protoFiles, stagedOids: new Map() }),
    'Object.prototype filenames against plain-object stagedOids must match empty Map without throwing'
  )

  // Working-tree stat deltas (mtimeNs, size, mode, missing) flip full fingerprint.
  const fpBase = await buildMirrorChangeFingerprintFromParsed('/repo', baseInput, {
    statPath: async () => ({ mtimeNs: 1000n, size: 50n, mode: 33188n })
  })
  const fpMtime = await buildMirrorChangeFingerprintFromParsed('/repo', baseInput, {
    statPath: async () => ({ mtimeNs: 1001n, size: 50n, mode: 33188n })
  })
  const fpSize = await buildMirrorChangeFingerprintFromParsed('/repo', baseInput, {
    statPath: async () => ({ mtimeNs: 1000n, size: 51n, mode: 33188n })
  })
  const fpMode = await buildMirrorChangeFingerprintFromParsed('/repo', baseInput, {
    statPath: async () => ({ mtimeNs: 1000n, size: 50n, mode: 33261n })
  })
  const fpMissing = await buildMirrorChangeFingerprintFromParsed('/repo', baseInput, {
    statPath: async () => null
  })
  assert.notEqual(fpBase.fingerprint, fpMtime.fingerprint)
  assert.notEqual(fpBase.fingerprint, fpSize.fingerprint)
  assert.notEqual(fpBase.fingerprint, fpMode.fingerprint)
  assert.notEqual(fpBase.fingerprint, fpMissing.fingerprint)
  assert.equal(fpMissing.missingCount, 1)
})

test('CF-U09: end-to-end buildMirrorChangeFingerprint ignores ctimeNs-only NTFS metadata touches', async () => {
  const parsed: ParsedStatus = {
    branch: 'main',
    branchOid: '1111111111111111111111111111111111111111',
    status: 'modified',
    files: [makeGitFileStatus({ filename: 'a.txt', status: 'M', changeType: 'unstaged', repoRoot: '/repo' })]
  }
  const fp1 = await buildMirrorChangeFingerprint('/repo', parsed, {
    statPath: async () => ({ mtimeNs: 5000n, size: 100n, mode: 33188n, ctimeNs: 5000n } as unknown as { mtimeNs: bigint; size: bigint; mode: bigint })
  })
  const fp2 = await buildMirrorChangeFingerprint('/repo', parsed, {
    statPath: async () => ({ mtimeNs: 5000n, size: 100n, mode: 33188n, ctimeNs: 99999999n } as unknown as { mtimeNs: bigint; size: bigint; mode: bigint })
  })
  assert.equal(fp1.fingerprint, fp2.fingerprint, 'ctimeNs-only touch must leave full changeFingerprint unchanged')
})

test('CF-U10: synthetic non-porcelain-v2 rawStatus strings remain backward compatible and porcelain v2 OID extraction handles spaces & renames', async () => {
  assert.equal(isPorcelainV2StatusOutput('# branch.oid abc\n# branch.head main\0'), true)
  assert.equal(
    isPorcelainV2StatusOutput(
      '1 M. N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 dir/my file.txt\0'
    ),
    true
  )
  assert.equal(isPorcelainV2StatusOutput('M a.txt'), false)
  assert.equal(isPorcelainV2StatusOutput('?? new.txt'), false)
  assert.equal(isPorcelainV2StatusOutput(''), false)

  // Porcelain v2 OID extraction: spaces in filenames, renames (skipping origPath token),
  // unstaged-only ignored, staged deletion (all-zero OID) omitted.
  const rawV2 = [
    '# branch.oid 1111111111111111111111111111111111111111\n# branch.head main',
    '1 M. N... 100644 100644 100644 1111111111111111111111111111111111111111 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa dir/with space.txt',
    '1 .M N... 100644 100644 100644 1111111111111111111111111111111111111111 1111111111111111111111111111111111111111 unstaged-only.txt',
    '1 D. N... 100644 000000 000000 1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 deleted-staged.txt',
    '2 R. N... 100644 100644 100644 1111111111111111111111111111111111111111 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb R100 new name.txt',
    'old name.txt',
    ''
  ].join('\0')
  const oids = extractPorcelainV2StagedOids(rawV2)
  assert.equal(oids.get('dir/with space.txt'), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  assert.equal(oids.get('new name.txt'), 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  assert.equal(oids.has('unstaged-only.txt'), false)
  assert.equal(oids.has('deleted-staged.txt'), false)
  assert.equal(oids.has('old name.txt'), false)

  // Synthetic legacy rawStatus fallback
  const file = makeGitFileStatus({ filename: 'a.txt', status: 'M', changeType: 'unstaged', repoRoot: '/repo' })
  const statPath = async () => ({ mtimeNs: 100n, size: 10n, mode: 33188n })
  const synthA = await buildMirrorChangeFingerprint('/repo', 'M a.txt', [file], { statPath })
  const synthB = await buildMirrorChangeFingerprint('/repo', 'A a.txt', [file], { statPath })
  assert.notEqual(synthA.fingerprint, synthB.fingerprint)
})

test('CF-U11: worker-thread safety — module has zero electron or runtime ./git-utils imports', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const modulePath = resolve(here, '..', '..', 'electron', 'main', 'git-state-mirror-change-fingerprint.ts')
  const source = await readFile(modulePath, 'utf8')

  assert.equal(/['"]electron['"]/.test(source), false, 'must not reference electron')
  assert.equal(/\brequire\s*\(/.test(source), false, 'must not use dynamic require()')

  const importLines = source.match(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"]/gm) ?? []
  assert.ok(importLines.length >= 4, 'expected imports to be inspected')
  const allowedRuntimeSpecs = new Set([
    'crypto',
    'fs',
    'path',
    'node:crypto',
    'node:fs',
    'node:path',
    './git-porcelain-parse.ts',
    './git-smb-compat.ts',
    '../shared/git-change-fingerprint-policy.ts'
  ])
  for (const line of importLines) {
    const isTypeOnly = /^\s*import\s+type\b/.test(line)
    const specMatch = line.match(/from\s+['"]([^'"]+)['"]/)
    assert.ok(specMatch, `could not parse import specifier in: ${line}`)
    const spec = specMatch[1]
    assert.notEqual(spec, 'electron')
    if (!isTypeOnly) {
      assert.equal(
        allowedRuntimeSpecs.has(spec),
        true,
        `unexpected runtime import in worker-thread module: ${spec}`
      )
    }
  }
})
