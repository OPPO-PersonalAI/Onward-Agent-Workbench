/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/git-index-parser.test.mts
 *
 * Locks the pure TypeScript binary `.git/index` v2/v3/v4 parser used by
 * Layer 4A (`GitFastStatusEngine` + zero-spawn gitlink discovery).
 * Exercises both real temporary Git repositories (generated with real
 * `git update-index --index-version 2|3|4`, `core.autocrlf=false`,
 * `core.safecrlf=false`) and deterministic synthetic binary buffers.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS,
  GIT_MODE_EXECUTABLE,
  GIT_MODE_GITLINK,
  GIT_MODE_REGULAR,
  GIT_MODE_SPARSE_DIR,
  GIT_MODE_SYMLINK,
  collectUniqueTrackedDirs,
  decodeGitVarint,
  extractGitlinkRelPathsFromIndex,
  parseGitIndexBuffer,
  readGitIndexFile,
  type GitIndexEntry
} from '../../electron/main/git-index-parser.ts'
import { parseGitlinkPathsFromLsFilesZ } from '../../electron/main/git-submodule-disk-discovery.ts'

const execFileAsync = promisify(execFile)

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  return stdout
}

async function initTempRepo(
  prefix: string,
  extraInitArgs: string[] = []
): Promise<{ repoDir: string; gitDir: string }> {
  const repoDir = await mkdtemp(join(tmpdir(), prefix))
  await runGit(repoDir, ['init', ...extraInitArgs])
  await runGit(repoDir, ['config', 'core.autocrlf', 'false'])
  await runGit(repoDir, ['config', 'core.safecrlf', 'false'])
  await runGit(repoDir, ['config', 'user.name', 'Test User'])
  await runGit(repoDir, ['config', 'user.email', 'test@example.com'])
  await runGit(repoDir, ['config', 'commit.gpgsign', 'false'])
  return { repoDir, gitDir: join(repoDir, '.git') }
}

interface ParsedLsFilesRow {
  mode: number
  oid: string
  stage: number
  path: string
}

async function listIndexViaGitCli(repoDir: string): Promise<ParsedLsFilesRow[]> {
  const stdout = await runGit(repoDir, ['-c', 'core.quotepath=false', 'ls-files', '--stage', '-z'])
  const rows: ParsedLsFilesRow[] = []
  for (const rec of stdout.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    assert.notEqual(tab, -1, `unexpected ls-files record: ${rec}`)
    const meta = rec.slice(0, tab).split(' ')
    assert.equal(meta.length, 3, `unexpected ls-files metadata: ${rec}`)
    rows.push({
      mode: Number.parseInt(meta[0], 8),
      oid: meta[1],
      stage: Number.parseInt(meta[2], 10),
      path: rec.slice(tab + 1)
    })
  }
  return rows
}

/**
 * Helper to construct a valid SHA-1 Git index binary buffer for edge-case
 * tests (e.g. `sdir`, `UNTR`, `LINK`, >4095-byte paths, invalid flags).
 */
function buildSyntheticIndexBuffer(params: {
  version: number
  entries?: Array<{
    path: string
    mode?: number
    oidHex?: string
    mtimeSec?: number
    mtimeNsec?: number
    size?: number
    stage?: 0 | 1 | 2 | 3
    assumeValid?: boolean
    skipWorktree?: boolean
    intentToAdd?: boolean
    rawExtendedFlags?: number
    forceExtendedBit?: boolean
  }>
  extensions?: Array<{ sig: string; payload: Buffer }>
  hashAlgorithm?: 'sha1' | 'sha256'
}): Buffer {
  const entries = params.entries ?? []
  const extensions = params.extensions ?? []
  const chunks: Buffer[] = []

  const header = Buffer.alloc(12)
  header.write('DIRC', 0, 'ascii')
  header.writeUInt32BE(params.version, 4)
  header.writeUInt32BE(entries.length, 8)
  chunks.push(header)

  for (const entry of entries) {
    const useExt =
      entry.forceExtendedBit === true ||
      entry.skipWorktree === true ||
      entry.intentToAdd === true ||
      entry.rawExtendedFlags !== undefined
    const fixedLen = useExt ? 64 : 62
    const pathBuf = Buffer.from(entry.path, 'utf8')
    const rawLen = fixedLen + pathBuf.length
    const padLen = 8 - (rawLen % 8)
    const entryBuf = Buffer.alloc(rawLen + padLen)

    entryBuf.writeUInt32BE(entry.mtimeSec ?? 1_700_000_000, 0) // ctimeSec
    entryBuf.writeUInt32BE(entry.mtimeNsec ?? 123_456, 4) // ctimeNsec
    entryBuf.writeUInt32BE(entry.mtimeSec ?? 1_700_000_000, 8) // mtimeSec
    entryBuf.writeUInt32BE(entry.mtimeNsec ?? 123_456, 12) // mtimeNsec
    entryBuf.writeUInt32BE(entry.mode ?? GIT_MODE_REGULAR, 24)
    entryBuf.writeUInt32BE(entry.size ?? 42, 36)

    const oidHex = entry.oidHex ?? '1111111111111111111111111111111111111111'
    Buffer.from(oidHex, 'hex').copy(entryBuf, 40)

    const nameLenField = Math.min(pathBuf.length, 0x0fff)
    let flags = nameLenField
    if (entry.assumeValid) flags |= 0x8000
    if (useExt) flags |= 0x4000
    flags |= ((entry.stage ?? 0) & 0x3) << 12
    entryBuf.writeUInt16BE(flags, 60)

    if (useExt) {
      let extFlags = entry.rawExtendedFlags ?? 0
      if (entry.skipWorktree) extFlags |= 0x4000
      if (entry.intentToAdd) extFlags |= 0x2000
      entryBuf.writeUInt16BE(extFlags, 62)
    }

    pathBuf.copy(entryBuf, fixedLen)
    chunks.push(entryBuf)
  }

  for (const ext of extensions) {
    const extHeader = Buffer.alloc(8)
    extHeader.write(ext.sig, 0, 4, 'ascii')
    extHeader.writeUInt32BE(ext.payload.length, 4)
    chunks.push(extHeader, ext.payload)
  }

  const body = Buffer.concat(chunks)
  const algo = params.hashAlgorithm ?? 'sha1'
  const trailer = createHash(algo).update(body).digest()
  return Buffer.concat([body, trailer])
}

test('IDX-U01: decodeGitVarint matches Git OFS_DELTA/v4 bijective base-128 encoding', () => {
  const cases: Array<[number[], number]> = [
    [[0x00], 0],
    [[0x01], 1],
    [[0x7f], 127],
    [[0x80, 0x00], 128],
    [[0x80, 0x01], 129],
    [[0x80, 0x7f], 255],
    [[0x81, 0x00], 256],
    [[0xff, 0x7f], 16_511],
    [[0x80, 0x80, 0x00], 16_512]
  ]
  for (const [bytes, expected] of cases) {
    const buf = Buffer.from([...bytes, 0x41])
    const decoded = decodeGitVarint(buf, 0, buf.length)
    assert.ok(decoded, `expected decode for ${bytes.join(',')}`)
    assert.equal(decoded.value, expected)
    assert.equal(decoded.nextOffset, bytes.length)
  }

  // Truncated continuation byte at limit returns null.
  assert.equal(decodeGitVarint(Buffer.from([0x80]), 0, 1), null)
  // Out-of-range offset returns null.
  assert.equal(decodeGitVarint(Buffer.from([0x00]), 1, 1), null)
  assert.equal(decodeGitVarint(Buffer.from([0x00]), -1, 1), null)
  // Runaway 6-byte varint returns null.
  assert.equal(decodeGitVarint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x00]), 0, 6), null)
})

test('IDX-U02: real git repos across index versions 2, 3, and 4 (nested, spaces, UTF-8, v4 multi-byte varint & mid-UTF-8 prefix split)', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-v234-')
  try {
    // Two adjacent paths under `d/` where the first is 139 bytes and the next
    // diverges right after `d/`, forcing real Git v4 to encode stripLen = 137
    // (>= 128, a 2-byte Git varint) while keeping the full absolute path safely
    // under Windows MAX_PATH (260 chars).
    const longV4Path = `d/${'0123456789/'.repeat(12)}a.txt`
    assert.ok(Buffer.byteLength(longV4Path, 'utf8') > 135)

    // Greek alpha (0xCE 0xB1) and beta (0xCE 0xB2) share leading byte 0xCE,
    // forcing Git v4 byte-level prefix compression to split inside a UTF-8 sequence.
    const files: Array<{ rel: string; content: string }> = [
      { rel: 'README.md', content: 'root file\n' },
      { rel: 'a/b/c/nested.ts', content: 'export const x = 1\n' },
      { rel: longV4Path, content: 'long v4 path\n' },
      { rel: 'd/z.txt', content: 'follows long v4 path to trigger 2-byte varint\n' },
      { rel: 'dir with spaces/file name with spaces.txt', content: 'spaced content\n' },
      { rel: 'utf8/caf\u00e8.txt', content: 'accented e-grave\n' },
      { rel: 'utf8/caf\u00e9.txt', content: 'accented e-acute\n' },
      { rel: 'utf8/\u03b1-greek.txt', content: 'greek alpha\n' },
      { rel: 'utf8/\u03b2-greek.txt', content: 'greek beta\n' },
      { rel: 'utf8/\u0444\u0430\u0439\u043b.txt', content: 'cyrillic\n' },
      { rel: 'utf8/\u30c6\u30b9\u30c8.txt', content: 'katakana\n' }
    ]

    for (const f of files) {
      const abs = join(repoDir, ...f.rel.split('/'))
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, f.content, 'utf8')
    }

    await runGit(repoDir, ['add', '.'])
    await runGit(repoDir, ['commit', '-m', 'initial commit'])

    const cliRows = await listIndexViaGitCli(repoDir)
    assert.equal(cliRows.length, files.length)

    // Verify real on-disk v2 and v4 (note: Git downgrades v3 -> v2 when no
    // entry uses extended flags, so real v3 is tested immediately below with
    // an intent-to-add entry alongside all regular entries).
    const byteLengths: Record<number, number> = {}
    for (const targetVersion of [2, 4] as const) {
      await runGit(repoDir, ['update-index', '--index-version', String(targetVersion)])

      const parsed = await readGitIndexFile(gitDir)
      assert.equal(parsed.ok, true, `v${targetVersion} parse must succeed`)
      assert.equal(parsed.missingIndex, false)
      assert.equal(parsed.version, targetVersion)
      assert.equal(parsed.checksumVerified, true)
      assert.equal(parsed.entryCount, cliRows.length)
      assert.equal(parsed.entries.length, cliRows.length)
      assert.equal(parsed.capabilities.hasTreeCache, true, `v${targetVersion} committed index should include TREE`)
      assert.ok(parsed.capabilities.extensions.includes('TREE'))
      assert.equal(parsed.capabilities.hasConflicts, false)
      assert.equal(parsed.capabilities.hasSplitIndex, false)
      assert.equal(parsed.capabilities.hasSparseDir, false)
      byteLengths[targetVersion] = parsed.byteLength

      for (let i = 0; i < cliRows.length; i += 1) {
        const got: GitIndexEntry = parsed.entries[i]
        const exp = cliRows[i]
        assert.equal(got.path, exp.path, `v${targetVersion} entry ${i} path`)
        assert.equal(got.mode, exp.mode, `v${targetVersion} entry ${i} mode`)
        assert.equal(got.oid, exp.oid, `v${targetVersion} entry ${i} oid`)
        assert.equal(got.stage, exp.stage, `v${targetVersion} entry ${i} stage`)
        assert.equal(got.assumeValid, false)
        assert.equal(got.skipWorktree, false)
        assert.equal(got.intentToAdd, false)

        const st = await lstat(join(repoDir, ...got.path.split('/')))
        assert.equal(got.size, st.size, `v${targetVersion} entry ${i} size`)
        assert.ok(got.mtimeSec > 0, `v${targetVersion} entry ${i} mtimeSec`)
      }
    }
    assert.ok(
      byteLengths[4] < byteLengths[2],
      `expected v4 prefix compression to shrink index (v4=${byteLengths[4]}, v2=${byteLengths[2]})`
    )

    // Add an intent-to-add entry so Git emits a genuine on-disk version 3
    // index containing mixed 62-byte normal entries and 64-byte extended entries.
    await writeFile(join(repoDir, 'v3-intent-marker.txt'), 'intent\n', 'utf8')
    await runGit(repoDir, ['add', '-N', 'v3-intent-marker.txt'])
    await runGit(repoDir, ['update-index', '--index-version', '3'])
    const cliRowsV3 = await listIndexViaGitCli(repoDir)
    const parsedV3 = await readGitIndexFile(gitDir)
    assert.equal(parsedV3.ok, true, 'v3 parse must succeed')
    assert.equal(parsedV3.version, 3, 'real on-disk index must be version 3')
    assert.equal(parsedV3.checksumVerified, true)
    assert.equal(parsedV3.capabilities.hasIntentToAdd, true)
    assert.equal(parsedV3.entries.length, cliRowsV3.length)
    for (let i = 0; i < cliRowsV3.length; i += 1) {
      assert.equal(parsedV3.entries[i].path, cliRowsV3[i].path)
      assert.equal(parsedV3.entries[i].mode, cliRowsV3[i].mode)
      assert.equal(parsedV3.entries[i].oid, cliRowsV3[i].oid)
      assert.equal(parsedV3.entries[i].intentToAdd, cliRowsV3[i].path === 'v3-intent-marker.txt')
    }
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('IDX-U03: modes (100644, 100755, symlink 120000, gitlink 160000) across real git index versions', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-modes-')
  try {
    await writeFile(join(repoDir, 'regular.txt'), 'regular\n', 'utf8')
    await writeFile(join(repoDir, 'script.sh'), '#!/bin/sh\necho hi\n', 'utf8')
    await runGit(repoDir, ['add', 'regular.txt', 'script.sh'])
    await runGit(repoDir, ['update-index', '--chmod=+x', 'script.sh'])

    // Real POSIX symlink on macOS/Linux; cross-platform cacheinfo symlink entry on all platforms.
    const blobOid = (await runGit(repoDir, ['hash-object', '-w', 'regular.txt'])).trim()
    await runGit(repoDir, ['update-index', '--add', '--cacheinfo', `120000,${blobOid},cacheinfo-link`])
    if (process.platform !== 'win32') {
      await symlink('regular.txt', join(repoDir, 'real-symlink'))
      await runGit(repoDir, ['add', 'real-symlink'])
    }

    // Real nested git repo added as a gitlink (mode 160000).
    const nestedDir = join(repoDir, 'libs', 'nested-pkg')
    await mkdir(nestedDir, { recursive: true })
    await runGit(nestedDir, ['init'])
    await runGit(nestedDir, ['config', 'core.autocrlf', 'false'])
    await runGit(nestedDir, ['config', 'core.safecrlf', 'false'])
    await runGit(nestedDir, ['config', 'user.name', 'Test User'])
    await runGit(nestedDir, ['config', 'user.email', 'test@example.com'])
    await runGit(nestedDir, ['config', 'commit.gpgsign', 'false'])
    await writeFile(join(nestedDir, 'index.js'), 'module.exports = 1\n', 'utf8')
    await runGit(nestedDir, ['add', 'index.js'])
    await runGit(nestedDir, ['commit', '-m', 'nested init'])
    const nestedHead = (await runGit(nestedDir, ['rev-parse', 'HEAD'])).trim()

    await runGit(repoDir, ['add', 'libs/nested-pkg'])

    for (const ver of [2, 4] as const) {
      await runGit(repoDir, ['update-index', '--index-version', String(ver)])
      const parsed = await readGitIndexFile(gitDir)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.version, ver)
      assert.equal(parsed.capabilities.hasGitlinks, true)

      const byPath = new Map<string, GitIndexEntry>(parsed.entries.map((e) => [e.path, e]))
      assert.equal(byPath.get('regular.txt')?.mode, GIT_MODE_REGULAR)
      assert.equal(byPath.get('script.sh')?.mode, GIT_MODE_EXECUTABLE)
      assert.equal(byPath.get('cacheinfo-link')?.mode, GIT_MODE_SYMLINK)
      if (process.platform !== 'win32') {
        assert.equal(byPath.get('real-symlink')?.mode, GIT_MODE_SYMLINK)
      }
      assert.equal(byPath.get('libs/nested-pkg')?.mode, GIT_MODE_GITLINK)
      assert.equal(byPath.get('libs/nested-pkg')?.oid, nestedHead)
    }
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('IDX-U04: stage 0..3 conflict entries in real merge conflicts (v2 and v4)', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-conflicts-')
  try {
    await writeFile(join(repoDir, 'clean.txt'), 'clean\n', 'utf8')
    await writeFile(join(repoDir, 'conflict.txt'), 'base line\n', 'utf8')
    await runGit(repoDir, ['add', '.'])
    await runGit(repoDir, ['commit', '-m', 'base'])

    const defaultBranch = (await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()

    await runGit(repoDir, ['checkout', '-b', 'theirs'])
    await writeFile(join(repoDir, 'conflict.txt'), 'theirs line\n', 'utf8')
    await runGit(repoDir, ['commit', '-am', 'theirs change'])

    await runGit(repoDir, ['checkout', defaultBranch])
    await writeFile(join(repoDir, 'conflict.txt'), 'ours line\n', 'utf8')
    await runGit(repoDir, ['commit', '-am', 'ours change'])

    let mergeFailed = false
    try {
      await runGit(repoDir, ['merge', 'theirs'])
    } catch {
      mergeFailed = true
    }
    assert.equal(mergeFailed, true, 'expected merge conflict')

    const cliRows = await listIndexViaGitCli(repoDir)

    for (const ver of [2, 4] as const) {
      await runGit(repoDir, ['update-index', '--index-version', String(ver)])
      const parsed = await readGitIndexFile(gitDir)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.version, ver)
      assert.equal(parsed.capabilities.hasConflicts, true)
      assert.equal(parsed.entries.length, cliRows.length)

      const cleanEntry = parsed.entries.find((e) => e.path === 'clean.txt')
      assert.ok(cleanEntry)
      assert.equal(cleanEntry.stage, 0)

      const conflictEntries = parsed.entries.filter((e) => e.path === 'conflict.txt')
      assert.deepEqual(
        conflictEntries.map((e) => e.stage),
        [1, 2, 3],
        `v${ver} must preserve all three conflict stages`
      )
      for (let i = 0; i < cliRows.length; i += 1) {
        assert.equal(parsed.entries[i].path, cliRows[i].path)
        assert.equal(parsed.entries[i].stage, cliRows[i].stage)
        assert.equal(parsed.entries[i].oid, cliRows[i].oid)
      }
    }
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('IDX-U05: assume-valid, skip-worktree, and intent-to-add (git add -N) flags in real git repos', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-flags-')
  try {
    await writeFile(join(repoDir, 'normal.txt'), 'normal\n', 'utf8')
    await writeFile(join(repoDir, 'assume.txt'), 'assume\n', 'utf8')
    await writeFile(join(repoDir, 'skip.txt'), 'skip\n', 'utf8')
    await runGit(repoDir, ['add', 'normal.txt', 'assume.txt', 'skip.txt'])
    await runGit(repoDir, ['commit', '-m', 'base'])

    await writeFile(join(repoDir, 'intent.txt'), 'brand new\n', 'utf8')

    await runGit(repoDir, ['update-index', '--assume-unchanged', 'assume.txt'])
    await runGit(repoDir, ['update-index', '--skip-worktree', 'skip.txt'])
    await runGit(repoDir, ['add', '-N', 'intent.txt'])

    // Setting skip-worktree or intent-to-add requires index v3 or v4.
    for (const ver of [3, 4] as const) {
      await runGit(repoDir, ['update-index', '--index-version', String(ver)])
      const parsed = await readGitIndexFile(gitDir)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.version, ver)
      assert.equal(parsed.capabilities.hasAssumeValid, true)
      assert.equal(parsed.capabilities.hasSkipWorktree, true)
      assert.equal(parsed.capabilities.hasIntentToAdd, true)

      const byPath = new Map(parsed.entries.map((e) => [e.path, e]))
      assert.equal(byPath.get('normal.txt')?.assumeValid, false)
      assert.equal(byPath.get('normal.txt')?.skipWorktree, false)
      assert.equal(byPath.get('normal.txt')?.intentToAdd, false)

      assert.equal(byPath.get('assume.txt')?.assumeValid, true)
      assert.equal(byPath.get('assume.txt')?.skipWorktree, false)
      assert.equal(byPath.get('assume.txt')?.intentToAdd, false)

      assert.equal(byPath.get('skip.txt')?.assumeValid, false)
      assert.equal(byPath.get('skip.txt')?.skipWorktree, true)
      assert.equal(byPath.get('skip.txt')?.intentToAdd, false)

      assert.equal(byPath.get('intent.txt')?.assumeValid, false)
      assert.equal(byPath.get('intent.txt')?.skipWorktree, false)
      assert.equal(byPath.get('intent.txt')?.intentToAdd, true)
    }
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('IDX-U06: split-index (real git update-index --split-index) + synthetic sdir / UNTR / LINK / unknown mandatory extensions', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-split-')
  try {
    await writeFile(join(repoDir, 'a.txt'), 'alpha\n', 'utf8')
    await writeFile(join(repoDir, 'b.txt'), 'beta\n', 'utf8')
    await runGit(repoDir, ['add', '.'])
    await runGit(repoDir, ['commit', '-m', 'init'])
    await runGit(repoDir, ['update-index', '--split-index'])

    const parsedSplit = await readGitIndexFile(gitDir)
    assert.equal(parsedSplit.ok, true, 'real split-index file must parse cleanly with hasSplitIndex=true')
    assert.equal(parsedSplit.capabilities.hasSplitIndex, true)
    assert.ok(parsedSplit.capabilities.extensions.includes('link'))

    // Gitlink extraction must decline split-index so caller falls back to CLI.
    const gitlinksSplit = await extractGitlinkRelPathsFromIndex(gitDir)
    assert.deepEqual(gitlinksSplit, { ok: false, reason: 'split-index' })
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }

  // Synthetic `sdir` sparse-directory extension + 0o040000 entry + `UNTR` + `TREE`.
  const sdirBuf = buildSyntheticIndexBuffer({
    version: 3,
    entries: [
      { path: 'README.md', mode: GIT_MODE_REGULAR },
      { path: 'packages/collapsed/', mode: GIT_MODE_SPARSE_DIR, skipWorktree: true }
    ],
    extensions: [
      { sig: 'TREE', payload: Buffer.from([0x00, 0x01]) },
      { sig: 'UNTR', payload: Buffer.from([0x02, 0x03, 0x04]) },
      { sig: 'sdir', payload: Buffer.alloc(0) }
    ]
  })
  const sdirParsed = parseGitIndexBuffer(sdirBuf)
  assert.equal(sdirParsed.ok, true)
  assert.equal(sdirParsed.capabilities.hasSparseDir, true)
  assert.equal(sdirParsed.capabilities.hasTreeCache, true)
  assert.equal(sdirParsed.capabilities.hasUntrackedCache, true)
  assert.equal(sdirParsed.capabilities.hasSkipWorktree, true)
  assert.deepEqual(sdirParsed.capabilities.extensions, ['TREE', 'UNTR', 'sdir'])

  // Write synthetic sdir index into a temp gitDir and verify gitlink extraction declines it.
  const sdirTmp = await mkdtemp(join(tmpdir(), 'onward-idx-sdir-'))
  try {
    await writeFile(join(sdirTmp, 'index'), sdirBuf)
    const gitlinksSdir = await extractGitlinkRelPathsFromIndex(sdirTmp)
    assert.deepEqual(gitlinksSdir, { ok: false, reason: 'sparse-index' })
  } finally {
    await rm(sdirTmp, { recursive: true, force: true })
  }

  // Synthetic uppercase `LINK` signature is also recognized as split-index.
  const upperLinkBuf = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: '', mode: GIT_MODE_REGULAR }],
    extensions: [{ sig: 'LINK', payload: Buffer.alloc(24) }]
  })
  const upperLinkParsed = parseGitIndexBuffer(upperLinkBuf)
  assert.equal(upperLinkParsed.ok, true)
  assert.equal(upperLinkParsed.capabilities.hasSplitIndex, true)

  // Unknown lowercase mandatory extension is flagged and declined by gitlink extraction.
  const unknownMandBuf = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: 'file.txt', mode: GIT_MODE_REGULAR }],
    extensions: [{ sig: 'mand', payload: Buffer.from([1, 2, 3, 4]) }]
  })
  const unknownMandParsed = parseGitIndexBuffer(unknownMandBuf)
  assert.equal(unknownMandParsed.ok, true)
  assert.equal(unknownMandParsed.capabilities.hasUnknownMandatoryExtension, true)

  const mandTmp = await mkdtemp(join(tmpdir(), 'onward-idx-mand-'))
  try {
    await writeFile(join(mandTmp, 'index'), unknownMandBuf)
    const gitlinksMand = await extractGitlinkRelPathsFromIndex(mandTmp)
    assert.deepEqual(gitlinksMand, { ok: false, reason: 'unsupported-mandatory-extension' })
  } finally {
    await rm(mandTmp, { recursive: true, force: true })
  }
})

test('IDX-U07: truncated, corrupt, wrong-version, SHA-256, cap-exceeded, and long-path edge cases', async () => {
  // 1. Truncated header / empty buffer.
  for (const len of [0, 4, 11]) {
    const r = parseGitIndexBuffer(Buffer.alloc(len))
    assert.equal(r.ok, false)
    assert.equal(r.fallbackReason, 'truncated-header')
  }

  // 2. Invalid magic.
  const badMagic = Buffer.alloc(32)
  badMagic.write('NOPE', 0, 'ascii')
  const rMagic = parseGitIndexBuffer(badMagic)
  assert.equal(rMagic.ok, false)
  assert.equal(rMagic.fallbackReason, 'invalid-magic')

  // 3. Unsupported index versions (1 and 5).
  for (const ver of [1, 5]) {
    const buf = Buffer.alloc(32)
    buf.write('DIRC', 0, 'ascii')
    buf.writeUInt32BE(ver, 4)
    const r = parseGitIndexBuffer(buf)
    assert.equal(r.ok, false)
    assert.equal(r.fallbackReason, 'unsupported-index-version')
    assert.equal(r.version, ver)
  }

  // 4. Corrupt checksum vs verifyChecksum: false.
  const validBuf = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: 'hello.txt', mode: GIT_MODE_REGULAR }]
  })
  const badChecksum = Buffer.from(validBuf)
  badChecksum[badChecksum.length - 1] ^= 0xff
  const rBadSum = parseGitIndexBuffer(badChecksum)
  assert.equal(rBadSum.ok, false)
  assert.equal(rBadSum.fallbackReason, 'checksum-mismatch')

  const rSkipSum = parseGitIndexBuffer(badChecksum, { verifyChecksum: false })
  assert.equal(rSkipSum.ok, true)
  assert.equal(rSkipSum.checksumVerified, false)
  assert.equal(rSkipSum.entries[0].path, 'hello.txt')

  // 5. Truncated payload.
  const truncated = validBuf.subarray(0, validBuf.length - 10)
  const rTrunc = parseGitIndexBuffer(truncated)
  assert.equal(rTrunc.ok, false)
  assert.equal(rTrunc.fallbackReason, 'corrupt-entry')

  // 6. Extended flag illegally set in version 2.
  const badV2Ext = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: 'a.txt', forceExtendedBit: true }]
  })
  const rBadV2Ext = parseGitIndexBuffer(badV2Ext)
  assert.equal(rBadV2Ext.ok, false)
  assert.equal(rBadV2Ext.fallbackReason, 'corrupt-entry')

  // 7. Unknown extended flag bits in version 3.
  const badExtBits = buildSyntheticIndexBuffer({
    version: 3,
    entries: [{ path: 'a.txt', rawExtendedFlags: 0x0001 }]
  })
  const rBadExtBits = parseGitIndexBuffer(badExtBits)
  assert.equal(rBadExtBits.ok, false)
  assert.equal(rBadExtBits.fallbackReason, 'unsupported-extended-flags')

  // 8. Empty path outside split-index is rejected.
  const emptyPathNoSplit = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: '', mode: GIT_MODE_REGULAR }]
  })
  const rEmptyPath = parseGitIndexBuffer(emptyPathNoSplit)
  assert.equal(rEmptyPath.ok, false)
  assert.equal(rEmptyPath.fallbackReason, 'corrupt-entry')

  // 9. Overflow path length >= 4095 bytes (flags & 0x0fff === 0x0fff) parses cleanly.
  const longPath = `${'a'.repeat(4090)}/end-file.txt`
  assert.ok(Buffer.byteLength(longPath, 'utf8') > 0x0fff)
  const longPathBuf = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: longPath, mode: GIT_MODE_REGULAR }]
  })
  const rLongPath = parseGitIndexBuffer(longPathBuf)
  assert.equal(rLongPath.ok, true)
  assert.equal(rLongPath.entries[0].path, longPath)

  // 10. Caps: maxFileBytes, maxEntries, and checksumMaxBytes.
  const rTooLarge = parseGitIndexBuffer(validBuf, { maxFileBytes: validBuf.length - 1 })
  assert.equal(rTooLarge.ok, false)
  assert.equal(rTooLarge.fallbackReason, 'index-too-large')

  const rTooMany = parseGitIndexBuffer(validBuf, { maxEntries: 0 })
  assert.equal(rTooMany.ok, false)
  assert.equal(rTooMany.fallbackReason, 'too-many-entries')

  const rChecksumCapped = parseGitIndexBuffer(badChecksum, {
    verifyChecksum: true,
    checksumMaxBytes: badChecksum.length - 1
  })
  assert.equal(rChecksumCapped.ok, true)
  assert.equal(rChecksumCapped.checksumVerified, false)

  // 10b. Non-zero alignment padding in v2 is rejected as corrupt-entry.
  // Use a 2-byte path ('hi'): fixedLen=62 + 2 = 64 -> padLen=8 (NUL at 76, extra pad bytes at 77..83).
  const paddedBuf = buildSyntheticIndexBuffer({
    version: 2,
    entries: [{ path: 'hi', mode: GIT_MODE_REGULAR }]
  })
  const badPad = Buffer.from(paddedBuf)
  badPad[78] = 0x42
  const rBadPad = parseGitIndexBuffer(badPad, { verifyChecksum: false })
  assert.equal(rBadPad.ok, false)
  assert.equal(rBadPad.fallbackReason, 'corrupt-entry')

  // 10c. Corrupt v4 varint and v4 stripLen > prevPathBytes.length.
  {
    const header = Buffer.alloc(12)
    header.write('DIRC', 0, 'ascii')
    header.writeUInt32BE(4, 4)
    header.writeUInt32BE(1, 8)
    const entryFixed = Buffer.alloc(62)
    entryFixed.writeUInt32BE(GIT_MODE_REGULAR, 24)
    // Case A: stripLen = 5 on entry 0 (prevPath is empty -> corrupt-v4-prefix).
    const bodyPrefix = Buffer.concat([header, entryFixed, Buffer.from([0x05, 0x61, 0x00])])
    const bufPrefix = Buffer.concat([bodyPrefix, createHash('sha1').update(bodyPrefix).digest()])
    const rV4Prefix = parseGitIndexBuffer(bufPrefix)
    assert.equal(rV4Prefix.ok, false)
    assert.equal(rV4Prefix.fallbackReason, 'corrupt-v4-prefix')

    // Case B: runaway 6-byte continuation varint -> corrupt-v4-varint.
    const bodyVarint = Buffer.concat([header, entryFixed, Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x00, 0x00])])
    const bufVarint = Buffer.concat([bodyVarint, createHash('sha1').update(bodyVarint).digest()])
    const rV4Varint = parseGitIndexBuffer(bufVarint)
    assert.equal(rV4Varint.ok, false)
    assert.equal(rV4Varint.fallbackReason, 'corrupt-v4-varint')
  }

  // 10d. Corrupt extension header (truncated & invalid signature & overflowing length).
  {
    const baseNoTrailer = validBuf.subarray(0, validBuf.length - 20)
    // Truncated 4-byte extension header (< 8 bytes).
    const truncExtBody = Buffer.concat([baseNoTrailer, Buffer.from('TREE', 'ascii')])
    const truncExtBuf = Buffer.concat([truncExtBody, createHash('sha1').update(truncExtBody).digest()])
    const rTruncExt = parseGitIndexBuffer(truncExtBuf)
    assert.equal(rTruncExt.ok, false)
    assert.equal(rTruncExt.fallbackReason, 'corrupt-extension')

    // Non-letter signature byte.
    const badSigBody = Buffer.concat([baseNoTrailer, Buffer.from([0x31, 0x32, 0x33, 0x34, 0, 0, 0, 0])])
    const badSigBuf = Buffer.concat([badSigBody, createHash('sha1').update(badSigBody).digest()])
    const rBadSig = parseGitIndexBuffer(badSigBuf)
    assert.equal(rBadSig.ok, false)
    assert.equal(rBadSig.fallbackReason, 'corrupt-extension')

    // Extension declared size larger than remaining bytes.
    const bigExtBody = Buffer.concat([baseNoTrailer, Buffer.from('TREE', 'ascii'), Buffer.from([0, 0, 0, 99])])
    const bigExtBuf = Buffer.concat([bigExtBody, createHash('sha1').update(bigExtBody).digest()])
    const rBigExt = parseGitIndexBuffer(bigExtBuf)
    assert.equal(rBigExt.ok, false)
    assert.equal(rBigExt.fallbackReason, 'corrupt-extension')
  }

  // 10e. readGitIndexFile enforces maxFileBytes via fh.stat() before reading into memory.
  const capTmp = await mkdtemp(join(tmpdir(), 'onward-idx-cap-'))
  try {
    await writeFile(join(capTmp, 'index'), validBuf)
    const rStatCap = await readGitIndexFile(capTmp, { maxFileBytes: validBuf.length - 1 })
    assert.equal(rStatCap.ok, false)
    assert.equal(rStatCap.fallbackReason, 'index-too-large')
  } finally {
    await rm(capTmp, { recursive: true, force: true })
  }

  // 11. Synthetic empty SHA-256 index buffer (12-byte header + 32-byte SHA-256 trailer).
  const emptySha256 = buildSyntheticIndexBuffer({ version: 2, entries: [], hashAlgorithm: 'sha256' })
  const rEmptySha256 = parseGitIndexBuffer(emptySha256)
  assert.equal(rEmptySha256.ok, false)
  assert.equal(rEmptySha256.fallbackReason, 'unsupported-hash-sha256')

  // 12. Real Git SHA-256 repository index is rejected as unsupported-hash-sha256.
  const { repoDir: sha256Repo, gitDir: sha256GitDir } = await initTempRepo(
    'onward-idx-sha256-',
    ['--object-format=sha256']
  )
  try {
    await writeFile(join(sha256Repo, 'hello.txt'), 'sha256 repo\n', 'utf8')
    await runGit(sha256Repo, ['add', 'hello.txt'])
    const rRealSha256 = await readGitIndexFile(sha256GitDir)
    assert.equal(rRealSha256.ok, false)
    assert.equal(rRealSha256.fallbackReason, 'unsupported-hash-sha256')

    const rGitlinkSha256 = await extractGitlinkRelPathsFromIndex(sha256GitDir)
    assert.deepEqual(rGitlinkSha256, { ok: false, reason: 'unsupported-hash-sha256' })
  } finally {
    await rm(sha256Repo, { recursive: true, force: true })
  }
})

test('IDX-U08: unborn repo (missing .git/index) vs nonexistent gitDir', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-unborn-')
  try {
    // Fresh `git init` has no `.git/index` yet.
    const defaultRead = await readGitIndexFile(gitDir)
    assert.equal(defaultRead.ok, true)
    assert.equal(defaultRead.missingIndex, true)
    assert.equal(defaultRead.version, null)
    assert.equal(defaultRead.entryCount, 0)
    assert.deepEqual(defaultRead.entries, [])

    const strictRead = await readGitIndexFile(gitDir, { allowMissingIndex: false })
    assert.equal(strictRead.ok, false)
    assert.equal(strictRead.fallbackReason, 'missing-index')

    const unbornGitlinks = await extractGitlinkRelPathsFromIndex(gitDir)
    assert.deepEqual(unbornGitlinks, { ok: true, paths: [] })

    // Nonexistent gitDir returns structured missing-index error.
    const missingDir = join(repoDir, 'does-not-exist-gitdir')
    const missingRead = await readGitIndexFile(missingDir)
    assert.equal(missingRead.ok, false)
    assert.equal(missingRead.fallbackReason, 'missing-index')

    const missingGitlinks = await extractGitlinkRelPathsFromIndex(missingDir)
    assert.deepEqual(missingGitlinks, { ok: false, reason: 'missing-index' })
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('IDX-U09: extractGitlinkRelPathsFromIndex matches git ls-files -s -z across v2/v3/v4 and deduplicates conflict stages', async () => {
  const { repoDir, gitDir } = await initTempRepo('onward-idx-gitlinks-')
  try {
    // Regular files, including one whose path contains "160000" to guard against false matches.
    await mkdir(join(repoDir, 'notes'), { recursive: true })
    await writeFile(join(repoDir, 'notes', '160000-not-a-gitlink.txt'), 'text\n', 'utf8')
    await writeFile(join(repoDir, 'root.txt'), 'root\n', 'utf8')

    // Create three real nested repos (including spaces and nested paths) and stage them as gitlinks.
    const nestedRelPaths = ['z-sub', 'sub/alpha', 'vendor/beta repo']
    for (const rel of nestedRelPaths) {
      const subDir = join(repoDir, ...rel.split('/'))
      await mkdir(subDir, { recursive: true })
      await runGit(subDir, ['init'])
      await runGit(subDir, ['config', 'core.autocrlf', 'false'])
      await runGit(subDir, ['config', 'core.safecrlf', 'false'])
      await runGit(subDir, ['config', 'user.name', 'Test User'])
      await runGit(subDir, ['config', 'user.email', 'test@example.com'])
      await runGit(subDir, ['config', 'commit.gpgsign', 'false'])
      await writeFile(join(subDir, 'README.md'), `${rel}\n`, 'utf8')
      await runGit(subDir, ['add', 'README.md'])
      await runGit(subDir, ['commit', '-m', `init ${rel}`])
    }

    await runGit(repoDir, ['add', 'notes/160000-not-a-gitlink.txt', 'root.txt', ...nestedRelPaths])
    await runGit(repoDir, ['commit', '-m', 'add files and gitlinks'])

    const cliStdout = await runGit(repoDir, ['-c', 'core.quotepath=false', 'ls-files', '-s', '-z'])
    const expectedFromCli = Array.from(new Set(parseGitlinkPathsFromLsFilesZ(cliStdout))).sort()
    assert.deepEqual(expectedFromCli, ['sub/alpha', 'vendor/beta repo', 'z-sub'])

    for (const ver of [2, 4] as const) {
      await runGit(repoDir, ['update-index', '--index-version', String(ver)])
      const parsedCheck = await readGitIndexFile(gitDir)
      assert.equal(parsedCheck.ok, true)
      assert.equal(parsedCheck.version, ver)
      const extracted = await extractGitlinkRelPathsFromIndex(gitDir)
      assert.equal(extracted.ok, true, `v${ver} gitlink extraction should succeed`)
      assert.deepEqual(extracted.paths, expectedFromCli, `v${ver} must match git ls-files -s -z`)
    }

    // Add an intent-to-add entry so Git writes a genuine on-disk v3 index.
    await writeFile(join(repoDir, 'v3-trigger.txt'), 'trigger\n', 'utf8')
    await runGit(repoDir, ['add', '-N', 'v3-trigger.txt'])
    await runGit(repoDir, ['update-index', '--index-version', '3'])
    const parsedV3Check = await readGitIndexFile(gitDir)
    assert.equal(parsedV3Check.ok, true)
    assert.equal(parsedV3Check.version, 3)
    const extractedV3 = await extractGitlinkRelPathsFromIndex(gitDir)
    assert.equal(extractedV3.ok, true)
    assert.deepEqual(extractedV3.paths, expectedFromCli)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
  }

  // Deduplication when the same gitlink path appears at multiple merge stages (1, 2, 3).
  const dupTmp = await mkdtemp(join(tmpdir(), 'onward-idx-gitlink-dup-'))
  try {
    const buf = buildSyntheticIndexBuffer({
      version: 2,
      entries: [
        { path: 'sub/dup', mode: GIT_MODE_GITLINK, stage: 1 },
        { path: 'sub/dup', mode: GIT_MODE_GITLINK, stage: 2 },
        { path: 'sub/dup', mode: GIT_MODE_GITLINK, stage: 3 },
        { path: 'a-sub', mode: GIT_MODE_GITLINK, stage: 0 }
      ]
    })
    await writeFile(join(dupTmp, 'index'), buf)
    const extracted = await extractGitlinkRelPathsFromIndex(dupTmp)
    assert.deepEqual(extracted, { ok: true, paths: ['a-sub', 'sub/dup'] })
  } finally {
    await rm(dupTmp, { recursive: true, force: true })
  }
})

test('IDX-U10: collectUniqueTrackedDirs collects all ancestor parent dirs including root and enforces maxDirs cap', () => {
  // Empty entries -> repo root '' only.
  assert.deepEqual(collectUniqueTrackedDirs([]), { dirs: [''], capped: false })

  // Top-level files only -> repo root '' only.
  assert.deepEqual(
    collectUniqueTrackedDirs([{ path: 'README.md' }, { path: 'package.json' }]),
    { dirs: [''], capped: false }
  )

  // Deep nested paths include every intermediate ancestor, sorted deterministically.
  assert.deepEqual(
    collectUniqueTrackedDirs([
      { path: 'src/a/b/c/file.ts' },
      { path: 'src/a/b/other.ts' },
      { path: 'docs/guide.md' },
      { path: 'packages/sparse-sub/' }
    ]),
    {
      dirs: ['', 'docs', 'packages', 'src', 'src/a', 'src/a/b', 'src/a/b/c'],
      capped: false
    }
  )

  // Exact fit (3 dirs, maxDirs = 3) -> not capped.
  assert.deepEqual(
    collectUniqueTrackedDirs([{ path: 'a/x.ts' }, { path: 'b/y.ts' }], 3),
    { dirs: ['', 'a', 'b'], capped: false }
  )

  // Exceeding cap stops early and preserves ancestor-closed invariant.
  const cappedRes = collectUniqueTrackedDirs([{ path: 'a/b/c/d/file.ts' }], 3)
  assert.equal(cappedRes.capped, true)
  assert.deepEqual(cappedRes.dirs, ['', 'a', 'a/b'])

  // Non-positive maxDirs -> empty + capped.
  assert.deepEqual(collectUniqueTrackedDirs([{ path: 'a/x.ts' }], 0), { dirs: [], capped: true })

  // Default cap (512) triggers cleanly on > 512 unique directories.
  const manyEntries = Array.from({ length: 600 }, (_, i) => ({
    path: `dir-${String(i).padStart(4, '0')}/file.txt`
  }))
  const defaultCapped = collectUniqueTrackedDirs(manyEntries)
  assert.equal(defaultCapped.capped, true)
  assert.equal(defaultCapped.dirs.length, GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS)
  assert.equal(defaultCapped.dirs[0], '')
})

test('IDX-U11: worker-thread safety audit — zero electron or runtime ./git-utils imports', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const modulePath = resolve(here, '..', '..', 'electron', 'main', 'git-index-parser.ts')
  const source = await readFile(modulePath, 'utf8')

  assert.equal(/['"]electron['"]/.test(source), false, 'must not reference electron')
  assert.equal(/['"][^'"\n]*git-utils[^'"\n]*['"]/.test(source), false, 'must not import git-utils')
  assert.equal(/\brequire\s*\(/.test(source), false, 'must not use dynamic require()')

  const importLines = source.match(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"]/gm) ?? []
  assert.equal(importLines.length, 3, 'expected exactly the 3 Node built-in imports (crypto, fs, path)')
  const allowedRuntimeBuiltins = new Set(['crypto', 'fs', 'path', 'node:crypto', 'node:fs', 'node:path'])
  for (const line of importLines) {
    const isTypeOnly = /^\s*import\s+type\b/.test(line)
    const specMatch = line.match(/from\s+['"]([^'"]+)['"]/)
    assert.ok(specMatch, `could not parse import specifier in: ${line}`)
    const spec = specMatch[1]
    assert.notEqual(spec, 'electron')
    if (!isTypeOnly) {
      assert.equal(
        allowedRuntimeBuiltins.has(spec),
        true,
        `unexpected runtime import in worker-thread module: ${spec}`
      )
    }
  }
})
