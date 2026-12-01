/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure TypeScript binary parser for Git index files (`<gitDir>/index`).
 *
 * Supports Git index format versions 2, 3, and 4 (SHA-1 object format) per
 * Git's `Documentation/technical/index-format.txt`:
 * - 12-byte `DIRC` header (magic, version, entry count)
 * - Fixed 62-byte entries (+ optional 2-byte extended flags in v3/v4)
 * - 8-byte NUL-padded path alignment in v2/v3
 * - Byte-level OFS_DELTA-style varint prefix compression in v4
 * - Extension header scanning (`link`/`LINK`, `sdir`, `UNTR`, `TREE`, `REUC`,
 *   `FSMN`, plus detection of unknown lowercase mandatory extensions)
 * - Trailing 20-byte SHA-1 checksum validation and explicit SHA-256 index
 *   detection (`unsupported-hash-sha256`)
 *
 * Worker-thread safety invariant: this module MUST import ONLY Node.js
 * built-in modules (`crypto`, `fs`, `path`) — zero `electron` or runtime
 * `./git-utils` imports.
 */

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { join } from 'path'

export const GIT_INDEX_MAGIC = 'DIRC'
export const GIT_INDEX_HEADER_BYTES = 12
export const GIT_INDEX_SHA1_BYTES = 20
export const GIT_INDEX_SHA256_BYTES = 32
export const GIT_INDEX_MIN_BYTES = GIT_INDEX_HEADER_BYTES + GIT_INDEX_SHA1_BYTES

export const GIT_INDEX_DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024
export const GIT_INDEX_DEFAULT_MAX_ENTRIES = 50_000
export const GIT_INDEX_GITLINK_MAX_ENTRIES = 500_000
export const GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS = 512

export const GIT_MODE_REGULAR = 0o100644
export const GIT_MODE_EXECUTABLE = 0o100755
export const GIT_MODE_SYMLINK = 0o120000
export const GIT_MODE_GITLINK = 0o160000
export const GIT_MODE_SPARSE_DIR = 0o040000

const ENTRY_FIXED_BYTES = 62
const ENTRY_EXTENDED_FIXED_BYTES = 64
const ENTRY_MIN_BYTES = 64

const FLAG_ASSUME_VALID = 0x8000
const FLAG_EXTENDED = 0x4000
const FLAG_STAGE_SHIFT = 12
const FLAG_STAGE_MASK = 0x0003
const FLAG_NAME_LEN_MASK = 0x0fff

const EXT_FLAG_SKIP_WORKTREE = 0x4000
const EXT_FLAG_INTENT_TO_ADD = 0x2000
const EXT_FLAG_KNOWN_MASK = EXT_FLAG_SKIP_WORKTREE | EXT_FLAG_INTENT_TO_ADD

export type GitIndexVersion = 2 | 3 | 4
export type GitIndexStage = 0 | 1 | 2 | 3

export interface GitIndexEntry {
  /** Entry path relative to repo root using POSIX forward slashes (`/`). */
  path: string
  /** 32-bit Git file mode (`0o100644`, `0o100755`, `0o120000`, `0o160000`, or `0o040000`). */
  mode: number
  /** 40-character lowercase hex SHA-1 object ID. */
  oid: string
  /** On-disk stat ctime seconds (uint32). */
  ctimeSec: number
  /** On-disk stat ctime nanoseconds (uint32). */
  ctimeNsec: number
  /** On-disk stat mtime seconds (uint32). */
  mtimeSec: number
  /** On-disk stat mtime nanoseconds (uint32). */
  mtimeNsec: number
  /** On-disk file size truncated to 32-bit unsigned integer. */
  size: number
  /** Merge conflict stage (`0` normal, `1` base, `2` ours, `3` theirs). */
  stage: GitIndexStage
  /** `CE_VALID` (`0x8000` in flags): `git update-index --assume-unchanged`. */
  assumeValid: boolean
  /** `CE_SKIP_WORKTREE` (`0x4000` in v3/v4 extended flags): sparse checkout / skip-worktree. */
  skipWorktree: boolean
  /** `CE_INTENT_TO_ADD` (`0x2000` in v3/v4 extended flags): `git add -N`. */
  intentToAdd: boolean
}

export interface GitIndexCapabilities {
  /** Split-index extension (`link` in standard Git, or uppercase `LINK`) present. */
  hasSplitIndex: boolean
  /** Sparse-directory extension (`sdir`) or a `0o040000` sparse-dir entry present. */
  hasSparseDir: boolean
  /** Untracked cache extension (`UNTR`) present. */
  hasUntrackedCache: boolean
  /** Cache tree extension (`TREE`) present. */
  hasTreeCache: boolean
  /** Resolve-undo extension (`REUC`) present. */
  hasResolveUndo: boolean
  /** FSMonitor cache extension (`FSMN`) present. */
  hasFsmonitorCache: boolean
  /** Unknown lowercase mandatory extension encountered (must fall back to CLI). */
  hasUnknownMandatoryExtension: boolean
  /** All extension 4-byte ASCII signatures encountered in on-disk order. */
  extensions: string[]
  /** Any entry carries merge conflict stage `1`, `2`, or `3`. */
  hasConflicts: boolean
  /** Any entry carries `skipWorktree === true`. */
  hasSkipWorktree: boolean
  /** Any entry carries `intentToAdd === true`. */
  hasIntentToAdd: boolean
  /** Any entry carries `assumeValid === true`. */
  hasAssumeValid: boolean
  /** Any entry carries gitlink mode `0o160000`. */
  hasGitlinks: boolean
}

export type GitIndexFallbackReason =
  | 'missing-index'
  | 'index-read-error'
  | 'index-too-large'
  | 'too-many-entries'
  | 'truncated-header'
  | 'invalid-magic'
  | 'unsupported-index-version'
  | 'unsupported-hash-sha256'
  | 'corrupt-entry'
  | 'unsupported-extended-flags'
  | 'corrupt-v4-varint'
  | 'corrupt-v4-prefix'
  | 'corrupt-extension'
  | 'checksum-mismatch'

export interface GitIndexParseOk {
  ok: true
  /** True when `<gitDir>/index` does not yet exist in an unborn repository. */
  missingIndex: boolean
  /** Parsed format version (`2`, `3`, or `4`), or `null` when `missingIndex` is true. */
  version: GitIndexVersion | null
  /** Entry count declared by header (matches `entries.length`). */
  entryCount: number
  /** Parsed index entries in on-disk order. */
  entries: GitIndexEntry[]
  /** Detected extensions and entry-level capability flags. */
  capabilities: GitIndexCapabilities
  /** Byte length of the parsed index buffer (`0` when `missingIndex` is true). */
  byteLength: number
  /** True iff the trailing 20-byte SHA-1 checksum was verified. */
  checksumVerified: boolean
}

export interface GitIndexParseFailure {
  ok: false
  fallbackReason: GitIndexFallbackReason
  detail: string
  version?: number
  entryCount?: number
  byteLength?: number
}

export type GitIndexParseResult = GitIndexParseOk | GitIndexParseFailure

export interface ParseGitIndexOptions {
  /** Max allowed buffer size in bytes (default: 64 MiB). */
  maxFileBytes?: number
  /** Max allowed entry count (default: 50,000). */
  maxEntries?: number
  /** Verify trailing 20-byte SHA-1 checksum (default: true). */
  verifyChecksum?: boolean
  /**
   * Optional upper byte limit for automatic checksum verification when
   * `verifyChecksum` is true. Omit to verify all buffers up to `maxFileBytes`.
   */
  checksumMaxBytes?: number
}

export interface ReadGitIndexOptions extends ParseGitIndexOptions {
  /**
   * When true (default), a missing `<gitDir>/index` inside an existing `gitDir`
   * directory (an unborn repo) resolves as `{ ok: true, missingIndex: true, entries: [] }`.
   * When false, resolves as `{ ok: false, fallbackReason: 'missing-index' }`.
   */
  allowMissingIndex?: boolean
}

export type ExtractGitlinksResult =
  | { ok: true; paths: string[] }
  | { ok: false; reason: string }

export interface CollectedTrackedDirs {
  /** Sorted unique relative parent directories including `''` for repo root. */
  dirs: string[]
  /** True when unique tracked directories exceeded `maxDirs` and collection stopped early. */
  capped: boolean
}

function createEmptyCapabilities(): GitIndexCapabilities {
  return {
    hasSplitIndex: false,
    hasSparseDir: false,
    hasUntrackedCache: false,
    hasTreeCache: false,
    hasResolveUndo: false,
    hasFsmonitorCache: false,
    hasUnknownMandatoryExtension: false,
    extensions: [],
    hasConflicts: false,
    hasSkipWorktree: false,
    hasIntentToAdd: false,
    hasAssumeValid: false,
    hasGitlinks: false
  }
}

function isPrintableAscii(byte: number): boolean {
  return byte >= 0x20 && byte <= 0x7e
}

function isValidGitIndexMode(mode: number): boolean {
  if ((mode >>> 16) !== 0) return false
  const objType = (mode >>> 12) & 0x0f
  if (objType === 0b1000) {
    // Regular file: unused bits 9..11 must be zero.
    return (mode & 0x0e00) === 0
  }
  if (objType === 0b1010 || objType === 0b1110 || objType === 0b0100) {
    // Symlink (0o120000), gitlink (0o160000), or sparse dir (0o040000).
    return (mode & 0x0fff) === 0
  }
  return false
}

/**
 * Detect whether a buffer ends with a valid trailing 32-byte SHA-256 index
 * checksum (`SHA-256(buf[0 .. len - 32]) === buf[len - 32 .. len]`).
 * Called only on SHA-1 parse failure paths so valid SHA-1 indexes pay zero cost.
 */
function hasValidSha256Trailer(buf: Buffer): boolean {
  if (buf.length < GIT_INDEX_HEADER_BYTES + GIT_INDEX_SHA256_BYTES) {
    return false
  }
  const split = buf.length - GIT_INDEX_SHA256_BYTES
  const actual = createHash('sha256').update(buf.subarray(0, split)).digest()
  return actual.equals(buf.subarray(split))
}

function failResult(
  fallbackReason: GitIndexFallbackReason,
  detail: string,
  meta?: { version?: number; entryCount?: number; byteLength?: number }
): GitIndexParseFailure {
  return {
    ok: false,
    fallbackReason,
    detail,
    ...(meta?.version !== undefined ? { version: meta.version } : {}),
    ...(meta?.entryCount !== undefined ? { entryCount: meta.entryCount } : {}),
    ...(meta?.byteLength !== undefined ? { byteLength: meta.byteLength } : {})
  }
}

function failWithSha256Probe(
  buf: Buffer,
  fallbackReason: GitIndexFallbackReason,
  detail: string,
  meta?: { version?: number; entryCount?: number }
): GitIndexParseFailure {
  if (hasValidSha256Trailer(buf)) {
    return failResult(
      'unsupported-hash-sha256',
      'SHA-256 Git index detected (32-byte OIDs are not supported by SHA-1 parser)',
      { ...meta, byteLength: buf.length }
    )
  }
  return failResult(fallbackReason, detail, { ...meta, byteLength: buf.length })
}

/**
 * Decode Git's variable-width integer used in index v4 path prefix compression
 * and pack `OFS_DELTA` headers (`varint.c: decode_varint`).
 *
 * Unlike unsigned LEB128, this encoding is MSB-first and bijective base-128:
 * each continuation byte increments the running value by 1 before shifting
 * left by 7 bits.
 */
export function decodeGitVarint(
  buf: Buffer,
  startOffset: number,
  limit: number
): { value: number; nextOffset: number } | null {
  if (startOffset < 0 || startOffset >= limit || limit > buf.length) {
    return null
  }
  let offset = startOffset
  let byte = buf[offset++]
  let value = byte & 0x7f
  let bytesRead = 1
  // 5 bytes covers up to ~34 billion (well past any valid path length and safe in JS numbers).
  while ((byte & 0x80) !== 0) {
    if (offset >= limit || bytesRead >= 5) {
      return null
    }
    value += 1
    byte = buf[offset++]
    value = value * 128 + (byte & 0x7f)
    bytesRead += 1
  }
  return { value, nextOffset: offset }
}

/**
 * Pure parser for a raw `.git/index` binary buffer (Git index v2, v3, and v4).
 * Never throws on malformed, truncated, corrupt, or unsupported buffers;
 * returns a structured `{ ok: false, fallbackReason, detail }` instead.
 */
export function parseGitIndexBuffer(
  buf: Buffer,
  options?: ParseGitIndexOptions
): GitIndexParseResult {
  const maxFileBytes = options?.maxFileBytes ?? GIT_INDEX_DEFAULT_MAX_FILE_BYTES
  const maxEntries = options?.maxEntries ?? GIT_INDEX_DEFAULT_MAX_ENTRIES
  const verifyChecksumOpt = options?.verifyChecksum ?? true
  const checksumMaxBytes = options?.checksumMaxBytes

  if (!Buffer.isBuffer(buf)) {
    return failResult('corrupt-entry', 'Input is not a Buffer')
  }
  if (buf.length > maxFileBytes) {
    return failResult(
      'index-too-large',
      `Index size ${buf.length} bytes exceeds cap ${maxFileBytes} bytes`,
      { byteLength: buf.length }
    )
  }
  if (buf.length < GIT_INDEX_HEADER_BYTES) {
    return failResult(
      'truncated-header',
      `Index buffer too short for 12-byte header (${buf.length} bytes)`,
      { byteLength: buf.length }
    )
  }

  // Verify 4-byte ASCII 'DIRC' magic.
  if (
    buf[0] !== 0x44 ||
    buf[1] !== 0x49 ||
    buf[2] !== 0x52 ||
    buf[3] !== 0x43
  ) {
    return failResult('invalid-magic', 'Index file does not start with DIRC magic', {
      byteLength: buf.length
    })
  }

  const rawVersion = buf.readUInt32BE(4)
  if (rawVersion !== 2 && rawVersion !== 3 && rawVersion !== 4) {
    return failResult(
      'unsupported-index-version',
      `Unsupported Git index version ${rawVersion} (supported: 2, 3, 4)`,
      { version: rawVersion, byteLength: buf.length }
    )
  }
  const version: GitIndexVersion = rawVersion
  const entryCount = buf.readUInt32BE(8)

  if (buf.length < GIT_INDEX_MIN_BYTES) {
    return failResult(
      'truncated-header',
      `Index buffer shorter than minimum 32 bytes (${buf.length} bytes)`,
      { version, entryCount, byteLength: buf.length }
    )
  }

  const contentEnd = buf.length - GIT_INDEX_SHA1_BYTES
  // Every valid v2/v3/v4 entry occupies at least 64 bytes on disk.
  const minRequiredBytes = GIT_INDEX_HEADER_BYTES + entryCount * ENTRY_MIN_BYTES + GIT_INDEX_SHA1_BYTES
  if (minRequiredBytes > buf.length) {
    return failWithSha256Probe(
      buf,
      'corrupt-entry',
      `Header declares ${entryCount} entries requiring at least ${minRequiredBytes} bytes, but file is ${buf.length} bytes`,
      { version, entryCount }
    )
  }

  if (entryCount > maxEntries) {
    return failResult(
      'too-many-entries',
      `Index entry count ${entryCount} exceeds cap ${maxEntries}`,
      { version, entryCount, byteLength: buf.length }
    )
  }

  const capabilities = createEmptyCapabilities()
  const entries: GitIndexEntry[] = new Array<GitIndexEntry>(entryCount)

  let offset = GIT_INDEX_HEADER_BYTES
  let prevPathBytes: Buffer = Buffer.alloc(0)
  let hasEmptyPathEntry = false

  for (let i = 0; i < entryCount; i += 1) {
    const entryStart = offset
    if (entryStart + ENTRY_FIXED_BYTES > contentEnd) {
      return failWithSha256Probe(
        buf,
        'corrupt-entry',
        `Entry ${i} fixed header exceeds index bounds`,
        { version, entryCount }
      )
    }

    const ctimeSec = buf.readUInt32BE(entryStart)
    const ctimeNsec = buf.readUInt32BE(entryStart + 4)
    const mtimeSec = buf.readUInt32BE(entryStart + 8)
    const mtimeNsec = buf.readUInt32BE(entryStart + 12)
    // bytes +16..+23 are dev and ino (unused for cross-platform fast status)
    const mode = buf.readUInt32BE(entryStart + 24)
    // bytes +28..+35 are uid and gid
    const size = buf.readUInt32BE(entryStart + 36)

    if (!isValidGitIndexMode(mode)) {
      return failWithSha256Probe(
        buf,
        'corrupt-entry',
        `Entry ${i} has invalid Git file mode 0o${mode.toString(8)}`,
        { version, entryCount }
      )
    }

    const oid = buf.toString('hex', entryStart + 40, entryStart + 60)
    const flags = buf.readUInt16BE(entryStart + 60)

    const assumeValid = (flags & FLAG_ASSUME_VALID) !== 0
    const hasExtended = (flags & FLAG_EXTENDED) !== 0
    const stage = ((flags >>> FLAG_STAGE_SHIFT) & FLAG_STAGE_MASK) as GitIndexStage
    const nameLenField = flags & FLAG_NAME_LEN_MASK

    let fixedLen = ENTRY_FIXED_BYTES
    let skipWorktree = false
    let intentToAdd = false

    if (hasExtended) {
      if (version === 2) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} sets extended flag (0x4000) in index version 2`,
          { version, entryCount }
        )
      }
      fixedLen = ENTRY_EXTENDED_FIXED_BYTES
      if (entryStart + fixedLen > contentEnd) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} extended flags exceed index bounds`,
          { version, entryCount }
        )
      }
      const extFlags = buf.readUInt16BE(entryStart + 62)
      if ((extFlags & ~EXT_FLAG_KNOWN_MASK) !== 0) {
        return failWithSha256Probe(
          buf,
          'unsupported-extended-flags',
          `Entry ${i} contains unknown extended flag bits 0x${extFlags.toString(16)}`,
          { version, entryCount }
        )
      }
      skipWorktree = (extFlags & EXT_FLAG_SKIP_WORKTREE) !== 0
      intentToAdd = (extFlags & EXT_FLAG_INTENT_TO_ADD) !== 0
    }

    const pathStart = entryStart + fixedLen
    let entryPath: string

    if (version === 4) {
      const decoded = decodeGitVarint(buf, pathStart, contentEnd)
      if (!decoded) {
        return failWithSha256Probe(
          buf,
          'corrupt-v4-varint',
          `Entry ${i} has invalid v4 prefix-strip varint`,
          { version, entryCount }
        )
      }
      const stripLen = decoded.value
      const suffixStart = decoded.nextOffset
      if (stripLen > prevPathBytes.length) {
        return failWithSha256Probe(
          buf,
          'corrupt-v4-prefix',
          `Entry ${i} v4 strip length ${stripLen} exceeds previous path byte length ${prevPathBytes.length}`,
          { version, entryCount }
        )
      }
      const nulIdx = buf.indexOf(0, suffixStart)
      if (nulIdx === -1 || nulIdx >= contentEnd) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} v4 path suffix is not NUL-terminated before trailer`,
          { version, entryCount }
        )
      }
      // Reconstruct raw UTF-8 bytes before decoding string because Git v4
      // computes common prefixes byte-by-byte and may split inside multi-byte
      // UTF-8 sequences (e.g. U+03B1 vs U+03B2 sharing leading byte 0xCE).
      const keepLen = prevPathBytes.length - stripLen
      const suffixLen = nulIdx - suffixStart
      const fullPathBytes = Buffer.allocUnsafe(keepLen + suffixLen)
      if (keepLen > 0) {
        prevPathBytes.copy(fullPathBytes, 0, 0, keepLen)
      }
      if (suffixLen > 0) {
        buf.copy(fullPathBytes, keepLen, suffixStart, nulIdx)
      }
      prevPathBytes = fullPathBytes
      if (fullPathBytes.length === 0) {
        hasEmptyPathEntry = true
      }
      entryPath = fullPathBytes.toString('utf8')
      offset = nulIdx + 1
    } else {
      const nulIdx = buf.indexOf(0, pathStart)
      if (nulIdx === -1 || nulIdx >= contentEnd) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} path is not NUL-terminated before trailer`,
          { version, entryCount }
        )
      }
      const actualNameLen = nulIdx - pathStart
      if (nameLenField < FLAG_NAME_LEN_MASK) {
        if (actualNameLen !== nameLenField) {
          return failWithSha256Probe(
            buf,
            'corrupt-entry',
            `Entry ${i} path byte length mismatch (flags=${nameLenField}, actual=${actualNameLen})`,
            { version, entryCount }
          )
        }
      } else if (actualNameLen < FLAG_NAME_LEN_MASK) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} flags indicate >=4095-byte path, but actual length is ${actualNameLen}`,
          { version, entryCount }
        )
      }

      const rawLen = fixedLen + actualNameLen
      const padLen = 8 - (rawLen % 8)
      const nextOffset = entryStart + rawLen + padLen
      if (nextOffset > contentEnd) {
        return failWithSha256Probe(
          buf,
          'corrupt-entry',
          `Entry ${i} 8-byte alignment padding exceeds index bounds`,
          { version, entryCount }
        )
      }
      for (let p = nulIdx + 1; p < nextOffset; p += 1) {
        if (buf[p] !== 0) {
          return failWithSha256Probe(
            buf,
            'corrupt-entry',
            `Entry ${i} has non-zero alignment padding byte at offset ${p}`,
            { version, entryCount }
          )
        }
      }

      if (actualNameLen === 0) {
        hasEmptyPathEntry = true
      }
      entryPath = buf.toString('utf8', pathStart, nulIdx)
      offset = nextOffset
    }

    if (stage !== 0) capabilities.hasConflicts = true
    if (assumeValid) capabilities.hasAssumeValid = true
    if (skipWorktree) capabilities.hasSkipWorktree = true
    if (intentToAdd) capabilities.hasIntentToAdd = true
    if (mode === GIT_MODE_GITLINK) capabilities.hasGitlinks = true
    if (mode === GIT_MODE_SPARSE_DIR) capabilities.hasSparseDir = true

    entries[i] = {
      path: entryPath,
      mode,
      oid,
      ctimeSec,
      ctimeNsec,
      mtimeSec,
      mtimeNsec,
      size,
      stage,
      assumeValid,
      skipWorktree,
      intentToAdd
    }
  }

  // Parse extension sections between the last entry and the trailing 20-byte SHA-1 checksum.
  while (offset < contentEnd) {
    if (offset + 8 > contentEnd) {
      return failWithSha256Probe(
        buf,
        'corrupt-extension',
        `Truncated extension header at offset ${offset} (${contentEnd - offset} bytes remaining)`,
        { version, entryCount }
      )
    }

    const b0 = buf[offset]
    const b1 = buf[offset + 1]
    const b2 = buf[offset + 2]
    const b3 = buf[offset + 3]
    const firstIsLetter = (b0 >= 0x41 && b0 <= 0x5a) || (b0 >= 0x61 && b0 <= 0x7a)
    if (!firstIsLetter || !isPrintableAscii(b1) || !isPrintableAscii(b2) || !isPrintableAscii(b3)) {
      return failWithSha256Probe(
        buf,
        'corrupt-extension',
        `Invalid extension signature bytes at offset ${offset}`,
        { version, entryCount }
      )
    }

    const sig = buf.toString('ascii', offset, offset + 4)
    const extSize = buf.readUInt32BE(offset + 4)
    offset += 8

    if (extSize > contentEnd - offset) {
      return failWithSha256Probe(
        buf,
        'corrupt-extension',
        `Extension '${sig}' declares size ${extSize}, exceeding remaining ${contentEnd - offset} bytes`,
        { version, entryCount }
      )
    }

    capabilities.extensions.push(sig)
    if (sig === 'link' || sig === 'LINK') {
      capabilities.hasSplitIndex = true
    } else if (sig === 'sdir') {
      capabilities.hasSparseDir = true
    } else if (sig === 'UNTR') {
      capabilities.hasUntrackedCache = true
    } else if (sig === 'TREE') {
      capabilities.hasTreeCache = true
    } else if (sig === 'REUC') {
      capabilities.hasResolveUndo = true
    } else if (sig === 'FSMN') {
      capabilities.hasFsmonitorCache = true
    } else if (b0 >= 0x61 && b0 <= 0x7a) {
      // Per index-format.txt, a lowercase first byte marks a mandatory extension.
      capabilities.hasUnknownMandatoryExtension = true
    }

    offset += extSize
  }

  // Empty entry paths are only valid inside a split-index delta file (`link`),
  // where replacement entries inherit their path from the shared base index.
  if (hasEmptyPathEntry && !capabilities.hasSplitIndex) {
    return failWithSha256Probe(
      buf,
      'corrupt-entry',
      'Index contains an empty path entry outside a split-index file',
      { version, entryCount }
    )
  }

  // Verify trailing 20-byte SHA-1 checksum when enabled.
  let checksumVerified = false
  const shouldVerifyChecksum =
    verifyChecksumOpt && (checksumMaxBytes === undefined || buf.length <= checksumMaxBytes)
  if (shouldVerifyChecksum) {
    const expectedSha1 = buf.subarray(contentEnd)
    const actualSha1 = createHash('sha1').update(buf.subarray(0, contentEnd)).digest()
    if (!actualSha1.equals(expectedSha1)) {
      return failWithSha256Probe(
        buf,
        'checksum-mismatch',
        'Trailing 20-byte SHA-1 index checksum mismatch',
        { version, entryCount }
      )
    }
    checksumVerified = true
  }

  return {
    ok: true,
    missingIndex: false,
    version,
    entryCount,
    entries,
    capabilities,
    byteLength: buf.length,
    checksumVerified
  }
}

/**
 * Read and parse `<gitDir>/index` from disk without spawning any git process.
 *
 * Handles unborn repositories (existing `gitDir` with `ENOENT` on `index`)
 * cleanly according to `options.allowMissingIndex` (default `true`), and
 * enforces `maxFileBytes` before allocating the full buffer in memory.
 */
export async function readGitIndexFile(
  gitDir: string,
  options?: ReadGitIndexOptions
): Promise<GitIndexParseResult> {
  const maxFileBytes = options?.maxFileBytes ?? GIT_INDEX_DEFAULT_MAX_FILE_BYTES
  const allowMissingIndex = options?.allowMissingIndex ?? true
  const indexPath = join(gitDir, 'index')

  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(indexPath, 'r')
    const st = await fh.stat()
    if (!st.isFile()) {
      return failResult('index-read-error', `Index path is not a regular file: ${indexPath}`)
    }
    if (st.size > maxFileBytes) {
      return failResult(
        'index-too-large',
        `Index file size ${st.size} bytes exceeds cap ${maxFileBytes} bytes`,
        { byteLength: st.size }
      )
    }
    const buf = await fh.readFile()
    return parseGitIndexBuffer(buf, options)
  } catch (err: unknown) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : ''
    if (code === 'ENOENT') {
      if (allowMissingIndex) {
        try {
          const dirStat = await fs.stat(gitDir)
          if (dirStat.isDirectory()) {
            return {
              ok: true,
              missingIndex: true,
              version: null,
              entryCount: 0,
              entries: [],
              capabilities: createEmptyCapabilities(),
              byteLength: 0,
              checksumVerified: false
            }
          }
        } catch {
          // Fall through to structured missing-index failure when gitDir itself does not exist.
        }
      }
      return failResult('missing-index', `Index file does not exist: ${indexPath}`)
    }
    const message = err instanceof Error ? err.message : String(err)
    return failResult('index-read-error', `Failed to read index file (${code || 'error'}): ${message}`)
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // Ignore close errors after read completion or error handling.
      }
    }
  }
}

/**
 * Extract sorted, unique gitlink (`mode === 0o160000`) relative paths directly
 * from `<gitDir>/index` with zero git spawns.
 *
 * Returns `{ ok: false, reason }` whenever the index cannot authoritatively
 * enumerate all gitlinks on its own (e.g. split-index where entries live in
 * `sharedindex.*`, sparse-index where subtrees are collapsed into `sdir` tree
 * entries, SHA-256 index, corrupt index, or oversized index) so callers like
 * `git-repository-snapshot-service.ts` can safely fall back to `git ls-files -s -z`.
 */
export async function extractGitlinkRelPathsFromIndex(
  gitDir: string,
  options?: ParseGitIndexOptions
): Promise<ExtractGitlinksResult> {
  const parsed = await readGitIndexFile(gitDir, {
    maxFileBytes: options?.maxFileBytes ?? GIT_INDEX_DEFAULT_MAX_FILE_BYTES,
    maxEntries: options?.maxEntries ?? GIT_INDEX_GITLINK_MAX_ENTRIES,
    verifyChecksum: options?.verifyChecksum ?? true,
    checksumMaxBytes: options?.checksumMaxBytes,
    allowMissingIndex: true
  })

  if (!parsed.ok) {
    return { ok: false, reason: parsed.fallbackReason }
  }
  if (parsed.missingIndex) {
    return { ok: true, paths: [] }
  }
  if (parsed.capabilities.hasSplitIndex) {
    return { ok: false, reason: 'split-index' }
  }
  if (parsed.capabilities.hasSparseDir) {
    return { ok: false, reason: 'sparse-index' }
  }
  if (parsed.capabilities.hasUnknownMandatoryExtension) {
    return { ok: false, reason: 'unsupported-mandatory-extension' }
  }

  const uniquePaths = new Set<string>()
  for (let i = 0; i < parsed.entries.length; i += 1) {
    const entry = parsed.entries[i]
    if (entry.mode === GIT_MODE_GITLINK && entry.path.length > 0) {
      uniquePaths.add(entry.path)
    }
  }

  return {
    ok: true,
    paths: Array.from(uniquePaths).sort()
  }
}

/**
 * Collect unique relative parent directories for all tracked index entries,
 * including `''` for the repository root and all intermediate ancestor
 * directories along each tracked file's path.
 *
 * Stops early and marks `capped: true` as soon as the unique directory count
 * would exceed `maxDirs` (default `512`).
 */
export function collectUniqueTrackedDirs(
  entries: ReadonlyArray<Pick<GitIndexEntry, 'path'>>,
  maxDirs: number = GIT_INDEX_DEFAULT_MAX_TRACKED_DIRS
): CollectedTrackedDirs {
  if (Number.isNaN(maxDirs) || maxDirs <= 0) {
    return { dirs: [], capped: true }
  }

  const dirSet = new Set<string>([''])
  let capped = false

  for (let i = 0; i < entries.length; i += 1) {
    const rawPath = entries[i].path
    if (!rawPath) continue

    // Trim any trailing slash (e.g. sparse-index directory entries `dir/`).
    let end = rawPath.length
    while (end > 0 && rawPath.charCodeAt(end - 1) === 47) {
      end -= 1
    }
    if (end <= 0) continue

    const trimmed = end === rawPath.length ? rawPath : rawPath.slice(0, end)
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash <= 0) {
      // Top-level entry; repo root `''` is already recorded.
      continue
    }

    const immediateParent = trimmed.slice(0, lastSlash)
    // Fast path: if the immediate parent is already present, all of its
    // ancestor directories were already inserted too.
    if (dirSet.has(immediateParent)) {
      continue
    }

    // Insert missing ancestors from shallowest to deepest so even a capped
    // result remains ancestor-closed.
    let searchFrom = 0
    while (searchFrom < lastSlash) {
      const slashIdx = trimmed.indexOf('/', searchFrom)
      if (slashIdx === -1 || slashIdx > lastSlash) break
      if (slashIdx > 0) {
        const dir = trimmed.slice(0, slashIdx)
        if (!dirSet.has(dir)) {
          if (dirSet.size >= maxDirs) {
            capped = true
            break
          }
          dirSet.add(dir)
        }
      }
      searchFrom = slashIdx + 1
    }

    if (capped) break
  }

  return {
    dirs: Array.from(dirSet).sort(),
    capped
  }
}
