/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-spawn pure-filesystem Git refs, upstream tracking, capability/safety
 * detection, and immutable `(headOid, upstreamOid)` ahead/behind LRU cache
 * for Phase 4A (`GitFastStatusEngine`).
 *
 * Worker-thread safe: imports ONLY Node built-ins (`fs`, `path`) with zero
 * `electron` or runtime `git-utils` dependencies so it bundles cleanly into
 * `git-state-mirror-worker-entry.ts` and runs directly under plain
 * `node --experimental-strip-types --test`.
 *
 * Parity guarantees with `git status --porcelain=2 --branch -z`
 * (`electron/main/git-porcelain-parse.ts:278-280`):
 *   - Attached branch (`HEAD -> ref: refs/heads/<name>`): `branch = <name>`,
 *     `branchOid = <40-hex>`, `porcelainBranchOid = <40-hex>`.
 *   - Unborn branch (`HEAD -> ref: refs/heads/<name>`, no target ref yet):
 *     `branch = <name>`, `branchOid = null`, `porcelainBranchOid = '(initial)'`.
 *   - Detached HEAD (`HEAD -> <40-hex>` or symref outside `refs/heads/`):
 *     `branch = <oid.slice(0, 7)>`, `branchOid = <40-hex>`,
 *     `porcelainBranchOid = <40-hex>`.
 */

import { promises as fs } from 'fs'
import { isAbsolute, join, posix, resolve, win32 } from 'path'

export const AHEAD_BEHIND_CACHE_DEFAULT_MAX_ENTRIES = 256
export const MAX_GIT_CONFIG_BYTES = 2 * 1024 * 1024
export const MAX_GIT_ATTRIBUTES_BYTES = 1 * 1024 * 1024
export const MAX_PACKED_REFS_BYTES = 32 * 1024 * 1024

const MAX_SYMREF_DEPTH = 8
const SHA1_OID_RE = /^[0-9a-f]{40}$/i
const SHA256_OID_RE = /^[0-9a-f]{64}$/i
const REFTABLE_INVALID_HEAD = 'ref: refs/heads/.invalid'

export type GitObjectFormat = 'sha1' | 'sha256'
export type GitRefStorage = 'files' | 'reftable'
export type GitCoreAutocrlf = 'false' | 'true' | 'input'
export type GitCoreEol = 'lf' | 'crlf' | 'native' | null

export type GitActiveOperation =
  | 'merge'
  | 'rebase-head'
  | 'cherry-pick'
  | 'revert'
  | 'bisect'
  | 'rebase-merge'
  | 'rebase-apply'

export type GitAttributeHazard =
  | 'filter'
  | 'text'
  | 'eol'
  | 'ident'
  | 'working-tree-encoding'
  | 'crlf'
  | 'unreadable'

export type GitRefsFallbackReason =
  | 'sha256-object-format'
  | 'reftable-ref-storage'
  | 'worktree-config-unreadable'
  | 'config-unreadable'
  | 'config-includes'
  | 'active-git-operation'
  | 'sparse-checkout'
  | 'core-autocrlf'
  | 'core-eol'
  | 'core-excludes-file'
  | 'gitattributes-transform'
  | 'invalid-head'
  | 'packed-refs-too-large'

export interface GitRepoCapabilities {
  objectFormat: GitObjectFormat
  refStorage: GitRefStorage
  worktreeConfig: boolean
  worktreeConfigLoaded: boolean
  worktreeConfigError: boolean
  configUnreadable: boolean
  hasConfigIncludes: boolean
  coreAutocrlf: GitCoreAutocrlf
  /** True when `core.autocrlf` was explicitly set in local/worktree config (vs unset/inherited). */
  coreAutocrlfExplicit: boolean
  coreEol: GitCoreEol
  coreFileMode: boolean | null
  coreExcludesFile: string | null
  coreFsmonitor: boolean
  coreSparseCheckout: boolean
  activeOperations: GitActiveOperation[]
  hasActiveOperation: boolean
  hasTransformAttributes: boolean
  matchedAttributes: GitAttributeHazard[]
  canUseFastStatus: boolean
  fallbackReason: GitRefsFallbackReason | null
}

export interface AheadBehindCounts {
  ahead: number
  behind: number
}

export type AheadBehindResolution =
  | {
      status: 'no-upstream'
      ahead: null
      behind: null
      needsCliAnchor: false
      source: 'none'
    }
  | {
      status: 'equal-oid'
      ahead: 0
      behind: 0
      needsCliAnchor: false
      source: 'oid-equality'
    }
  | {
      status: 'cache-hit'
      ahead: number
      behind: number
      needsCliAnchor: false
      source: 'pair-cache'
    }
  | {
      status: 'cache-miss'
      ahead: null
      behind: null
      needsCliAnchor: true
      source: 'needs-cli'
    }

export interface GitRefsFsResult {
  ok: boolean
  gitDir: string
  commonDir: string
  /** Full symbolic HEAD target (e.g. `refs/heads/main`), or `null` when detached. */
  headRef: string | null
  /**
   * Branch display string matching `parseStatusPorcelainV2Z` (`git-porcelain-parse.ts:278-280`):
   * short branch name (`main`, `feature/foo`), 7-char OID when detached, or `null` on invalid HEAD.
   */
  branch: string | null
  /** 40-char lowercase hex HEAD OID, or `null` when unborn/invalid. */
  branchOid: string | null
  /**
   * Porcelain v2 `# branch.oid` value: 40-char lowercase hex OID, literal
   * `'(initial)'` for unborn repos, or `null` on invalid HEAD.
   */
  porcelainBranchOid: string | null
  isDetached: boolean
  isUnborn: boolean
  upstreamRemote: string | null
  /** Full local ref name for the configured upstream (e.g. `refs/remotes/origin/main`). */
  upstreamRef: string | null
  /** Resolved 40-char lowercase hex OID of `upstreamRef`, or `null` if absent/pruned. */
  upstreamOid: string | null
  aheadBehind: AheadBehindResolution
  capabilities: GitRepoCapabilities
  fallbackReason: GitRefsFallbackReason | null
}

export interface ReadGitCapabilitiesOptions {
  gitDir: string
  commonDir?: string
  repoRoot?: string
  allowCoreExcludesFile?: boolean
}

export interface ReadGitRefsFsOptions extends ReadGitCapabilitiesOptions {
  aheadBehindCache?: AheadBehindPairCache
}

// ---------------------------------------------------------------------------
// Git config parser (pure)
// ---------------------------------------------------------------------------

function configMapKey(section: string, subsection: string, key: string): string {
  return `${section.toLowerCase()}\0${subsection}\0${key.toLowerCase()}`
}

/**
 * Parsed read-only view of one or more merged Git INI config files.
 * Section and variable names are matched case-insensitively while quoted
 * subsection names (such as branch/remote names) preserve exact case.
 */
export class GitConfigSnapshot {
  private readonly values: Map<string, string[]>
  readonly hasIncludes: boolean

  constructor(values: Map<string, string[]> = new Map(), hasIncludes = false) {
    this.values = values
    this.hasIncludes = hasIncludes
  }

  getAll(section: string, key: string, subsection = ''): readonly string[] {
    return this.values.get(configMapKey(section, subsection, key)) ?? []
  }

  getLast(section: string, key: string, subsection = ''): string | undefined {
    const list = this.values.get(configMapKey(section, subsection, key))
    if (!list || list.length === 0) return undefined
    return list[list.length - 1]
  }

  getBoolean(section: string, key: string, subsection = ''): boolean | undefined {
    return parseGitBoolean(this.getLast(section, key, subsection))
  }

  entries(): IterableIterator<[string, readonly string[]]> {
    return this.values.entries()
  }
}

/** Parse Git config boolean literals (`true`/`yes`/`on`/`1` vs `false`/`no`/`off`/`0`/empty). */
export function parseGitBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === '' || lower === 'false' || lower === 'no' || lower === 'off' || lower === '0') {
    return false
  }
  if (lower === 'true' || lower === 'yes' || lower === 'on' || lower === '1') {
    return true
  }
  if (/^-?\d+$/.test(lower)) {
    return Number.parseInt(lower, 10) !== 0
  }
  return undefined
}

function parseConfigSectionHeader(
  line: string
): { section: string; subsection: string; remainder: string } | null {
  let i = 1 // skip '['
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  const sectionStart = i
  while (i < line.length && /[A-Za-z0-9-]/.test(line[i])) i += 1
  if (i === sectionStart) return null
  const section = line.slice(sectionStart, i).toLowerCase()

  let subsection = ''
  if (i < line.length && line[i] === '.') {
    // Legacy `[section.subsection]` syntax: Git lowercases the subsection.
    i += 1
    const subStart = i
    while (i < line.length && line[i] !== ']') i += 1
    if (i >= line.length) return null
    subsection = line.slice(subStart, i).trim().toLowerCase()
    return { section, subsection, remainder: line.slice(i + 1).trim() }
  }

  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  if (i < line.length && line[i] === '"') {
    i += 1
    let sub = ''
    let closed = false
    while (i < line.length) {
      const ch = line[i]
      if (ch === '\\' && i + 1 < line.length) {
        sub += line[i + 1]
        i += 2
        continue
      }
      if (ch === '"') {
        closed = true
        i += 1
        break
      }
      sub += ch
      i += 1
    }
    if (!closed) return null
    subsection = sub
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  }

  if (i >= line.length || line[i] !== ']') return null
  return { section, subsection, remainder: line.slice(i + 1).trim() }
}

function parseConfigValue(raw: string): string {
  let out = ''
  let inQuotes = false
  let pendingSpace = ''

  let i = 0
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i += 1

  while (i < raw.length) {
    const ch = raw[i]
    if (!inQuotes) {
      if (ch === '#' || ch === ';') break
      if (ch === '"') {
        out += pendingSpace
        pendingSpace = ''
        inQuotes = true
        i += 1
        continue
      }
      if (ch === ' ' || ch === '\t') {
        pendingSpace += ch
        i += 1
        continue
      }
      if (ch === '\\' && i + 1 < raw.length) {
        out += pendingSpace
        pendingSpace = ''
        out += unescapeGitConfigChar(raw[i + 1])
        i += 2
        continue
      }
      out += pendingSpace + ch
      pendingSpace = ''
      i += 1
      continue
    }

    // Inside double quotes.
    if (ch === '"') {
      inQuotes = false
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < raw.length) {
      out += unescapeGitConfigChar(raw[i + 1])
      i += 2
      continue
    }
    out += ch
    i += 1
  }

  return out
}

function unescapeGitConfigChar(escaped: string): string {
  switch (escaped) {
    case 'n':
      return '\n'
    case 't':
      return '\t'
    case 'b':
      return '\b'
    case '\\':
      return '\\'
    case '"':
      return '"'
    default:
      return escaped
  }
}

function isConfigLineContinued(line: string): boolean {
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (!inQuotes && (ch === '#' || ch === ';')) {
      return false
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (ch === '\\') {
      if (i === line.length - 1) return true
      i += 1
    }
  }
  return false
}

function joinConfigContinuationLines(content: string): string[] {
  const rawLines = content.split(/\r?\n/)
  const joined: string[] = []
  let carry = ''
  let inCarry = false

  for (const rawLine of rawLines) {
    const current = inCarry ? carry + rawLine : rawLine
    if (isConfigLineContinued(current)) {
      carry = current.slice(0, -1)
      inCarry = true
    } else {
      joined.push(current)
      carry = ''
      inCarry = false
    }
  }
  if (inCarry) joined.push(carry)
  return joined
}

/** Parse a Git INI config file into a queryable {@link GitConfigSnapshot}. */
export function parseGitConfig(content: string): GitConfigSnapshot {
  const values = new Map<string, string[]>()
  let hasIncludes = false
  let currentSection: string | null = null
  let currentSubsection = ''

  const pushEntry = (section: string, subsection: string, rawAssignment: string): void => {
    const trimmed = rawAssignment.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) return
    const eqIdx = trimmed.indexOf('=')
    let keyRaw: string
    let value: string
    if (eqIdx < 0) {
      // Bare key without '=' (strip inline comment if present) -> boolean true.
      const commentIdx = trimmed.search(/[#;]/)
      keyRaw = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim()
      value = 'true'
    } else {
      keyRaw = trimmed.slice(0, eqIdx).trim()
      value = parseConfigValue(trimmed.slice(eqIdx + 1))
    }
    if (!keyRaw || !/^[A-Za-z][A-Za-z0-9-]*$/.test(keyRaw)) return
    const mapKey = configMapKey(section, subsection, keyRaw)
    let list = values.get(mapKey)
    if (!list) {
      list = []
      values.set(mapKey, list)
    }
    list.push(value)
    if (
      (section === 'include' || section === 'includeif') &&
      keyRaw.toLowerCase() === 'path'
    ) {
      hasIncludes = true
    }
  }

  for (const line of joinConfigContinuationLines(content)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    if (trimmed.startsWith('[')) {
      const parsed = parseConfigSectionHeader(trimmed)
      if (!parsed) {
        currentSection = null
        currentSubsection = ''
        continue
      }
      currentSection = parsed.section
      currentSubsection = parsed.subsection
      if (parsed.remainder) {
        pushEntry(currentSection, currentSubsection, parsed.remainder)
      }
      continue
    }
    if (currentSection !== null) {
      pushEntry(currentSection, currentSubsection, trimmed)
    }
  }

  return new GitConfigSnapshot(values, hasIncludes)
}

/** Merge an override config (e.g. `config.worktree`) on top of a base config (`config`). */
export function mergeGitConfigs(
  base: GitConfigSnapshot,
  override: GitConfigSnapshot
): GitConfigSnapshot {
  const merged = new Map<string, string[]>()
  for (const [k, list] of base.entries()) {
    merged.set(k, [...list])
  }
  for (const [k, list] of override.entries()) {
    const existing = merged.get(k)
    if (existing) {
      existing.push(...list)
    } else {
      merged.set(k, [...list])
    }
  }
  return new GitConfigSnapshot(merged, base.hasIncludes || override.hasIncludes)
}

// ---------------------------------------------------------------------------
// Packed refs & upstream refspec mapping (pure)
// ---------------------------------------------------------------------------

/** Parse `.git/packed-refs` into a `refName -> lowercaseOid` map. */
export function parsePackedRefs(content: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('^')) continue
    const sp = line.search(/\s/)
    if (sp <= 0) continue
    const oid = line.slice(0, sp)
    const refName = line.slice(sp + 1).trim()
    if (!refName) continue
    if (SHA1_OID_RE.test(oid) || SHA256_OID_RE.test(oid)) {
      map.set(refName, oid.toLowerCase())
    }
  }
  return map
}

/**
 * Map a remote-side `branch.<name>.merge` ref through one `remote.<r>.fetch`
 * refspec (`[+]src:dst`). Supports exact refspecs and standard single-wildcard
 * refspecs (`refs/heads/*:refs/remotes/origin/*`).
 */
export function mapRefThroughFetchRefspec(mergeRef: string, refspec: string): string | null {
  let spec = refspec.trim()
  if (!spec || spec.startsWith('^')) return null
  if (spec.startsWith('+')) spec = spec.slice(1)

  const colonIdx = spec.indexOf(':')
  if (colonIdx <= 0) return null
  const src = spec.slice(0, colonIdx).trim()
  const dst = spec.slice(colonIdx + 1).trim()
  if (!src || !dst) return null

  const srcStar = src.indexOf('*')
  const dstStar = dst.indexOf('*')

  if (srcStar < 0 && dstStar < 0) {
    return src === mergeRef ? dst : null
  }
  if (srcStar < 0 || dstStar < 0) return null
  // Reject malformed multi-wildcard refspecs (Git allows at most one '*' per side).
  if (src.indexOf('*', srcStar + 1) >= 0 || dst.indexOf('*', dstStar + 1) >= 0) {
    return null
  }

  const srcPrefix = src.slice(0, srcStar)
  const srcSuffix = src.slice(srcStar + 1)
  if (
    mergeRef.length < srcPrefix.length + srcSuffix.length ||
    !mergeRef.startsWith(srcPrefix) ||
    !mergeRef.endsWith(srcSuffix)
  ) {
    return null
  }

  const captured = mergeRef.slice(srcPrefix.length, mergeRef.length - srcSuffix.length)
  const dstPrefix = dst.slice(0, dstStar)
  const dstSuffix = dst.slice(dstStar + 1)
  return `${dstPrefix}${captured}${dstSuffix}`
}

function matchesRefPattern(ref: string, pattern: string): boolean {
  const star = pattern.indexOf('*')
  if (star < 0) return ref === pattern
  if (pattern.indexOf('*', star + 1) >= 0) return false
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  return (
    ref.length >= prefix.length + suffix.length &&
    ref.startsWith(prefix) &&
    ref.endsWith(suffix)
  )
}

/**
 * Resolve the local tracking ref for `branchName` from parsed Git config
 * (`branch.<name>.remote`, `branch.<name>.merge`, and `remote.<r>.fetch`).
 */
export function resolveUpstreamRefFromConfig(
  config: GitConfigSnapshot,
  branchName: string
): { remote: string | null; upstreamRef: string | null } {
  const remote = config.getLast('branch', 'remote', branchName)?.trim()
  const mergeRaw = config.getLast('branch', 'merge', branchName)?.trim()
  if (!remote || !mergeRaw) {
    return { remote: null, upstreamRef: null }
  }

  const mergeRef = mergeRaw.startsWith('refs/') ? mergeRaw : `refs/heads/${mergeRaw}`

  // Local upstream tracking (`git branch --set-upstream-to=main` sets `remote = .`).
  if (remote === '.') {
    return { remote, upstreamRef: mergeRef }
  }

  const fetchSpecs = config.getAll('remote', 'fetch', remote)
  // Negative refspecs (`^<pattern>`) exclude matching refs from the remote.
  for (const rawSpec of fetchSpecs) {
    const spec = rawSpec.trim()
    if (spec.startsWith('^') && matchesRefPattern(mergeRef, spec.slice(1).trim())) {
      return { remote, upstreamRef: null }
    }
  }
  for (const spec of fetchSpecs) {
    const mapped = mapRefThroughFetchRefspec(mergeRef, spec)
    if (mapped) {
      return { remote, upstreamRef: mapped }
    }
  }

  return { remote, upstreamRef: null }
}

// ---------------------------------------------------------------------------
// Attributes & capability evaluation (pure)
// ---------------------------------------------------------------------------

function tokenizeGitAttributesLine(trimmedLine: string): string[] {
  let i = 0
  if (trimmedLine.startsWith('"')) {
    // Skip double-quoted pattern token.
    i = 1
    while (i < trimmedLine.length) {
      if (trimmedLine[i] === '\\' && i + 1 < trimmedLine.length) {
        i += 2
        continue
      }
      if (trimmedLine[i] === '"') {
        i += 1
        break
      }
      i += 1
    }
  } else {
    while (i < trimmedLine.length && trimmedLine[i] !== ' ' && trimmedLine[i] !== '\t') {
      i += 1
    }
  }
  const rest = trimmedLine.slice(i).trim()
  if (!rest) return []
  return rest.split(/[ \t]+/).filter(Boolean)
}

/**
 * Detect content-transforming attributes (`filter=`, `text`, `eol=`, `ident`,
 * `working-tree-encoding=`, `crlf`) in a `.gitattributes` or `info/attributes`
 * file. Negative/unset tokens (`-text`, `!text`, `binary`) are ignored so
 * clean fixtures using `* -text` do not trigger false fallbacks.
 */
export function detectTransformGitAttributes(content: string): GitAttributeHazard[] {
  const hazards = new Set<GitAttributeHazard>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const tokens = tokenizeGitAttributesLine(line)
    for (const token of tokens) {
      if (token.startsWith('-') || token.startsWith('!')) continue
      const lower = token.toLowerCase()
      if (lower === 'filter' || lower.startsWith('filter=')) {
        hazards.add('filter')
      } else if (lower === 'text' || lower.startsWith('text=')) {
        hazards.add('text')
      } else if (lower.startsWith('eol=')) {
        hazards.add('eol')
      } else if (lower === 'ident') {
        hazards.add('ident')
      } else if (lower.startsWith('working-tree-encoding=')) {
        hazards.add('working-tree-encoding')
      } else if (lower === 'crlf' || lower.startsWith('crlf=')) {
        hazards.add('crlf')
      }
    }
  }
  return Array.from(hazards)
}

/**
 * Compute `branch` and `porcelainBranchOid` with exact parity to
 * `parseStatusPorcelainV2Z` (`electron/main/git-porcelain-parse.ts:278-280`).
 */
export function formatPorcelainBranchName(input: {
  isDetached: boolean
  isUnborn: boolean
  branchShortName: string | null
  branchOid: string | null
}): { branch: string | null; porcelainBranchOid: string | null } {
  if (input.isUnborn) {
    const branch =
      input.branchShortName &&
      input.branchShortName !== '(detached)' &&
      input.branchShortName !== '(initial)' &&
      input.branchShortName !== 'HEAD'
        ? input.branchShortName
        : '(initial)'.slice(0, 7)
    return {
      branch: input.branchShortName ? branch : null,
      porcelainBranchOid: '(initial)'
    }
  }

  if (input.isDetached || !input.branchShortName || input.branchShortName === 'HEAD') {
    return {
      branch: input.branchOid ? input.branchOid.slice(0, 7) : null,
      porcelainBranchOid: input.branchOid
    }
  }

  return {
    branch: input.branchShortName,
    porcelainBranchOid: input.branchOid
  }
}

export function evaluateRepoFastStatusCapabilities(
  caps: Omit<GitRepoCapabilities, 'canUseFastStatus' | 'fallbackReason'>,
  options: { allowCoreExcludesFile?: boolean } = {}
): { canUseFastStatus: boolean; fallbackReason: GitRefsFallbackReason | null } {
  if (caps.objectFormat === 'sha256') {
    return { canUseFastStatus: false, fallbackReason: 'sha256-object-format' }
  }
  if (caps.refStorage === 'reftable') {
    return { canUseFastStatus: false, fallbackReason: 'reftable-ref-storage' }
  }
  if (caps.configUnreadable) {
    return { canUseFastStatus: false, fallbackReason: 'config-unreadable' }
  }
  if (caps.worktreeConfigError) {
    return { canUseFastStatus: false, fallbackReason: 'worktree-config-unreadable' }
  }
  if (caps.hasConfigIncludes) {
    return { canUseFastStatus: false, fallbackReason: 'config-includes' }
  }
  if (caps.hasActiveOperation) {
    return { canUseFastStatus: false, fallbackReason: 'active-git-operation' }
  }
  if (caps.coreSparseCheckout) {
    return { canUseFastStatus: false, fallbackReason: 'sparse-checkout' }
  }
  if (caps.coreAutocrlf === 'true' || caps.coreAutocrlf === 'input') {
    return { canUseFastStatus: false, fallbackReason: 'core-autocrlf' }
  }
  if (caps.coreEol !== null) {
    return { canUseFastStatus: false, fallbackReason: 'core-eol' }
  }
  if (!options.allowCoreExcludesFile && caps.coreExcludesFile !== null) {
    return { canUseFastStatus: false, fallbackReason: 'core-excludes-file' }
  }
  if (caps.hasTransformAttributes) {
    return { canUseFastStatus: false, fallbackReason: 'gitattributes-transform' }
  }
  return { canUseFastStatus: true, fallbackReason: null }
}

// ---------------------------------------------------------------------------
// Immutable (headOid, upstreamOid) -> { ahead, behind } LRU Cache
// ---------------------------------------------------------------------------

/**
 * Bounded LRU cache mapping immutable commit OID pairs `(headOid, upstreamOid)`
 * to their `{ ahead, behind }` reachability counts. Because commit objects are
 * content-addressed, the symmetric difference between two commit OIDs never
 * changes (allowing zero-spawn ahead/behind resolution on repeat ticks).
 */
export class AheadBehindPairCache {
  private readonly maxEntries: number
  private readonly entries = new Map<string, AheadBehindCounts>()

  constructor(options: { maxEntries?: number } = {}) {
    const requested = options.maxEntries
    this.maxEntries =
      typeof requested === 'number' && Number.isFinite(requested) && requested >= 1
        ? Math.floor(requested)
        : AHEAD_BEHIND_CACHE_DEFAULT_MAX_ENTRIES
  }

  resolve(headOid: string | null, upstreamOid: string | null): AheadBehindResolution {
    if (!headOid || !upstreamOid) {
      return {
        status: 'no-upstream',
        ahead: null,
        behind: null,
        needsCliAnchor: false,
        source: 'none'
      }
    }
    const h = headOid.trim().toLowerCase()
    const u = upstreamOid.trim().toLowerCase()
    if (!h || !u) {
      return {
        status: 'no-upstream',
        ahead: null,
        behind: null,
        needsCliAnchor: false,
        source: 'none'
      }
    }
    if (h === u) {
      return {
        status: 'equal-oid',
        ahead: 0,
        behind: 0,
        needsCliAnchor: false,
        source: 'oid-equality'
      }
    }
    const key = `${h}:${u}`
    const hit = this.entries.get(key)
    if (hit !== undefined) {
      // Refresh LRU recency.
      this.entries.delete(key)
      this.entries.set(key, hit)
      return {
        status: 'cache-hit',
        ahead: hit.ahead,
        behind: hit.behind,
        needsCliAnchor: false,
        source: 'pair-cache'
      }
    }
    return {
      status: 'cache-miss',
      ahead: null,
      behind: null,
      needsCliAnchor: true,
      source: 'needs-cli'
    }
  }

  set(headOid: string, upstreamOid: string, counts: AheadBehindCounts): boolean {
    const h = headOid.trim().toLowerCase()
    const u = upstreamOid.trim().toLowerCase()
    if (!h || !u) return false
    if (
      !Number.isFinite(counts.ahead) ||
      !Number.isFinite(counts.behind) ||
      counts.ahead < 0 ||
      counts.behind < 0
    ) {
      return false
    }
    // Identical OIDs always short-circuit in resolve(); do not burn an LRU slot.
    if (h === u) return true

    const key = `${h}:${u}`
    this.entries.delete(key)
    this.entries.set(key, {
      ahead: Math.floor(counts.ahead),
      behind: Math.floor(counts.behind)
    })

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    return true
  }

  has(headOid: string, upstreamOid: string): boolean {
    const key = `${headOid.trim().toLowerCase()}:${upstreamOid.trim().toLowerCase()}`
    return this.entries.has(key)
  }

  size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}

// ---------------------------------------------------------------------------
// Async Pure-FS Readers
// ---------------------------------------------------------------------------

function isWindowsLikePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(p)
}

/**
 * Pure cross-platform helper that resolves a `<gitDir>/commondir` file payload
 * against `gitDir`, producing a forward-slash canonical path.
 */
export function resolveCommonDirPath(
  gitDir: string,
  rawCommonDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmedGitDir = gitDir.trim()
  const trimmedRaw = rawCommonDir.trim()
  const winSemantics =
    platform === 'win32' || isWindowsLikePath(trimmedGitDir) || isWindowsLikePath(trimmedRaw)

  if (!trimmedRaw) {
    return winSemantics
      ? win32.normalize(trimmedGitDir).replace(/\\/g, '/').replace(/\/+$/, '')
      : trimmedGitDir.replace(/\\/g, '/').replace(/\/+$/, '')
  }

  if (winSemantics) {
    const resolved = win32.isAbsolute(trimmedRaw)
      ? win32.normalize(trimmedRaw)
      : win32.resolve(trimmedGitDir, trimmedRaw)
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  }

  const normGitDir = trimmedGitDir.replace(/\\/g, '/')
  const resolved = posix.isAbsolute(trimmedRaw)
    ? posix.normalize(trimmedRaw)
    : posix.resolve(normGitDir, trimmedRaw)
  return resolved.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * Resolve the shared Git common directory for a (possibly linked-worktree)
 * `gitDir` by reading `<gitDir>/commondir`. Returns `gitDir` unchanged when
 * absent. Result uses forward slashes for cross-platform consistency.
 */
export async function resolveGitCommonDir(gitDir: string): Promise<string> {
  const normGitDir = gitDir.replace(/\\/g, '/')
  try {
    const raw = (await fs.readFile(join(normGitDir, 'commondir'), 'utf8')).trim()
    if (!raw) return normGitDir
    return resolveCommonDirPath(normGitDir, raw)
  } catch {
    return normGitDir
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath)
    return true
  } catch {
    return false
  }
}

async function readBoundedTextFile(
  filePath: string,
  maxBytes: number
): Promise<{ status: 'ok'; content: string } | { status: 'missing' } | { status: 'too-large' } | { status: 'error' }> {
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile()) return { status: 'missing' }
    if (st.size > maxBytes) return { status: 'too-large' }
    const content = await fs.readFile(filePath, 'utf8')
    return { status: 'ok', content }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'missing' }
    }
    return { status: 'error' }
  }
}

const ACTIVE_OPERATION_SENTINELS: ReadonlyArray<{ filename: string; op: GitActiveOperation }> = [
  { filename: 'MERGE_HEAD', op: 'merge' },
  { filename: 'REBASE_HEAD', op: 'rebase-head' },
  { filename: 'CHERRY_PICK_HEAD', op: 'cherry-pick' },
  { filename: 'REVERT_HEAD', op: 'revert' },
  { filename: 'BISECT_LOG', op: 'bisect' },
  { filename: 'rebase-merge', op: 'rebase-merge' },
  { filename: 'rebase-apply', op: 'rebase-apply' }
]

async function detectActiveOperations(gitDir: string): Promise<GitActiveOperation[]> {
  const checks = await Promise.all(
    ACTIVE_OPERATION_SENTINELS.map(async (entry) =>
      (await pathExists(join(gitDir, entry.filename))) ? entry.op : null
    )
  )
  return checks.filter((op): op is GitActiveOperation => op !== null)
}

async function detectRepoAttributes(
  commonDir: string,
  repoRoot?: string
): Promise<{ hasTransformAttributes: boolean; matchedAttributes: GitAttributeHazard[] }> {
  const paths = [join(commonDir, 'info', 'attributes')]
  if (repoRoot) {
    paths.push(join(repoRoot, '.gitattributes'))
  }
  const hazards = new Set<GitAttributeHazard>()

  const results = await Promise.all(
    paths.map((p) => readBoundedTextFile(p, MAX_GIT_ATTRIBUTES_BYTES))
  )

  for (const res of results) {
    if (res.status === 'missing') continue
    if (res.status === 'too-large' || res.status === 'error') {
      hazards.add('unreadable')
      continue
    }
    for (const h of detectTransformGitAttributes(res.content)) {
      hazards.add(h)
    }
  }
  const matchedAttributes = Array.from(hazards)
  return {
    hasTransformAttributes: matchedAttributes.length > 0,
    matchedAttributes
  }
}

async function loadMergedConfigAndCapabilities(
  gitDir: string,
  commonDir: string,
  repoRoot?: string,
  allowCoreExcludesFile = false
): Promise<{ config: GitConfigSnapshot; capabilities: GitRepoCapabilities }> {
  const [commonConfigRes, activeOperations, baseAttrResult, hasReftableDir, hasInvalidHeadsSentinel] =
    await Promise.all([
      readBoundedTextFile(join(commonDir, 'config'), MAX_GIT_CONFIG_BYTES),
      detectActiveOperations(gitDir),
      detectRepoAttributes(commonDir, repoRoot),
      pathExists(join(commonDir, 'reftable')),
      pathExists(join(commonDir, 'refs', 'heads', '.invalid'))
    ])

  let configUnreadable = false
  let config = new GitConfigSnapshot()
  if (commonConfigRes.status === 'ok') {
    config = parseGitConfig(commonConfigRes.content)
  } else if (commonConfigRes.status === 'error' || commonConfigRes.status === 'too-large') {
    configUnreadable = true
  }

  const worktreeConfig = config.getBoolean('extensions', 'worktreeconfig') === true
  let worktreeConfigLoaded = false
  let worktreeConfigError = false

  if (worktreeConfig) {
    const wtRes = await readBoundedTextFile(join(gitDir, 'config.worktree'), MAX_GIT_CONFIG_BYTES)
    if (wtRes.status === 'ok') {
      config = mergeGitConfigs(config, parseGitConfig(wtRes.content))
      worktreeConfigLoaded = true
    } else if (wtRes.status === 'error' || wtRes.status === 'too-large') {
      worktreeConfigError = true
    }
  }

  let attrResult = baseAttrResult
  const extraAttributesFile = config.getLast('core', 'attributesfile')?.trim() || null
  if (extraAttributesFile) {
    const hazards = new Set<GitAttributeHazard>(baseAttrResult.matchedAttributes)
    if (extraAttributesFile.startsWith('~')) {
      // Never touch $HOME from the worker; treat tilde-expanded attributes files conservatively.
      hazards.add('unreadable')
    } else if (isAbsolute(extraAttributesFile) || isWindowsLikePath(extraAttributesFile) || repoRoot) {
      const targetPath =
        isAbsolute(extraAttributesFile) || isWindowsLikePath(extraAttributesFile)
          ? extraAttributesFile
          : resolve(repoRoot as string, extraAttributesFile)
      const res = await readBoundedTextFile(targetPath, MAX_GIT_ATTRIBUTES_BYTES)
      if (res.status === 'ok') {
        for (const h of detectTransformGitAttributes(res.content)) hazards.add(h)
      } else if (res.status === 'too-large' || res.status === 'error') {
        hazards.add('unreadable')
      }
    } else {
      hazards.add('unreadable')
    }
    const matchedAttributes = Array.from(hazards)
    attrResult = {
      hasTransformAttributes: matchedAttributes.length > 0,
      matchedAttributes
    }
  }

  const rawObjectFormat = config.getLast('extensions', 'objectformat')?.trim().toLowerCase()
  const objectFormat: GitObjectFormat = rawObjectFormat === 'sha256' ? 'sha256' : 'sha1'

  const rawRefStorage = config.getLast('extensions', 'refstorage')?.trim().toLowerCase()
  const refStorage: GitRefStorage =
    rawRefStorage === 'reftable' || hasReftableDir || hasInvalidHeadsSentinel
      ? 'reftable'
      : 'files'

  const rawAutocrlf = config.getLast('core', 'autocrlf')?.trim().toLowerCase()
  const coreAutocrlfExplicit = rawAutocrlf !== undefined
  let coreAutocrlf: GitCoreAutocrlf = 'false'
  if (rawAutocrlf === 'input') {
    coreAutocrlf = 'input'
  } else if (parseGitBoolean(rawAutocrlf) === true) {
    coreAutocrlf = 'true'
  }

  const rawEol = config.getLast('core', 'eol')?.trim().toLowerCase()
  const coreEol: GitCoreEol =
    rawEol === 'lf' || rawEol === 'crlf' || rawEol === 'native' ? rawEol : null

  const coreFileMode = config.getBoolean('core', 'filemode') ?? null

  const rawExcludesFile = config.getLast('core', 'excludesfile')?.trim()
  const coreExcludesFile = rawExcludesFile ? rawExcludesFile : null

  const rawFsmonitor = config.getLast('core', 'fsmonitor')?.trim()
  const coreFsmonitor =
    rawFsmonitor !== undefined &&
    rawFsmonitor !== '' &&
    parseGitBoolean(rawFsmonitor) !== false

  const coreSparseCheckout = config.getBoolean('core', 'sparsecheckout') === true

  const rawCaps: Omit<GitRepoCapabilities, 'canUseFastStatus' | 'fallbackReason'> = {
    objectFormat,
    refStorage,
    worktreeConfig,
    worktreeConfigLoaded,
    worktreeConfigError,
    configUnreadable,
    hasConfigIncludes: config.hasIncludes,
    coreAutocrlf,
    coreAutocrlfExplicit,
    coreEol,
    coreFileMode,
    coreExcludesFile,
    coreFsmonitor,
    coreSparseCheckout,
    activeOperations,
    hasActiveOperation: activeOperations.length > 0,
    hasTransformAttributes: attrResult.hasTransformAttributes,
    matchedAttributes: attrResult.matchedAttributes
  }

  const evaluated = evaluateRepoFastStatusCapabilities(rawCaps, { allowCoreExcludesFile })
  return {
    config,
    capabilities: {
      ...rawCaps,
      ...evaluated
    }
  }
}

/**
 * Inspect repository config, active operation sentinels, and attributes files
 * using zero child processes to decide whether pure-TS fast status is safe.
 */
export async function readGitCapabilitiesFs(
  options: ReadGitCapabilitiesOptions
): Promise<GitRepoCapabilities> {
  const normGitDir = options.gitDir.replace(/\\/g, '/')
  const commonDir = options.commonDir
    ? options.commonDir.replace(/\\/g, '/')
    : await resolveGitCommonDir(normGitDir)
  const { capabilities } = await loadMergedConfigAndCapabilities(
    normGitDir,
    commonDir,
    options.repoRoot,
    options.allowCoreExcludesFile ?? false
  )
  return capabilities
}

interface LazyPackedRefsLoader {
  load(): Promise<{ ok: true; refs: Map<string, string> } | { ok: false; reason: 'packed-refs-too-large' }>
}

function createLazyPackedRefsLoader(commonDir: string): LazyPackedRefsLoader {
  let cached: Promise<
    { ok: true; refs: Map<string, string> } | { ok: false; reason: 'packed-refs-too-large' }
  > | null = null

  return {
    load() {
      if (!cached) {
        cached = (async () => {
          const res = await readBoundedTextFile(join(commonDir, 'packed-refs'), MAX_PACKED_REFS_BYTES)
          if (res.status === 'too-large') {
            return { ok: false as const, reason: 'packed-refs-too-large' as const }
          }
          if (res.status !== 'ok') {
            return { ok: true as const, refs: new Map<string, string>() }
          }
          return { ok: true as const, refs: parsePackedRefs(res.content) }
        })()
      }
      return cached
    }
  }
}

/**
 * Whether `refName` is a per-worktree ref stored under `<gitDir>` rather than
 * shared `<commonDir>` (matches Git's `is_per_worktree_ref`).
 */
export function isPerWorktreeRef(refName: string): boolean {
  return (
    refName === 'HEAD' ||
    refName.startsWith('refs/worktree/') ||
    refName.startsWith('refs/bisect/') ||
    refName.startsWith('refs/rewritten/')
  )
}

function isSafeRelativeRefName(refName: string): boolean {
  if (!refName || refName.startsWith('/') || refName.includes('\\') || refName.includes('\0')) {
    return false
  }
  const parts = refName.split('/')
  return parts.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

type RefResolveOutcome =
  | { ok: true; oid: string | null; finalRef: string | null; isSha256: boolean }
  | { ok: false; reason: 'invalid-head' | 'reftable-ref-storage' | 'packed-refs-too-large' }

async function resolveLooseOrPackedRef(
  startRef: string,
  gitDir: string,
  commonDir: string,
  packedLoader: LazyPackedRefsLoader
): Promise<RefResolveOutcome> {
  let currentRef = startRef
  const visited = new Set<string>()

  for (let depth = 0; depth < MAX_SYMREF_DEPTH; depth += 1) {
    if (visited.has(currentRef) || !isSafeRelativeRefName(currentRef)) {
      return { ok: false, reason: 'invalid-head' }
    }
    visited.add(currentRef)

    const perWorktree = isPerWorktreeRef(currentRef)
    const baseDir = perWorktree ? gitDir : commonDir
    let looseRaw: string | null = null
    try {
      looseRaw = (await fs.readFile(join(baseDir, currentRef), 'utf8')).trim()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { ok: false, reason: 'invalid-head' }
      }
    }

    if (looseRaw !== null) {
      if (looseRaw === REFTABLE_INVALID_HEAD) {
        return { ok: false, reason: 'reftable-ref-storage' }
      }
      if (looseRaw.startsWith('ref:')) {
        const target = looseRaw.slice(4).trim()
        if (!target) return { ok: false, reason: 'invalid-head' }
        currentRef = target
        continue
      }
      if (SHA1_OID_RE.test(looseRaw)) {
        return { ok: true, oid: looseRaw.toLowerCase(), finalRef: currentRef, isSha256: false }
      }
      if (SHA256_OID_RE.test(looseRaw)) {
        return { ok: true, oid: looseRaw.toLowerCase(), finalRef: currentRef, isSha256: true }
      }
      return { ok: false, reason: 'invalid-head' }
    }

    // HEAD itself must exist on disk in files ref storage.
    if (currentRef === 'HEAD') {
      return { ok: false, reason: 'invalid-head' }
    }

    // Per-worktree refs are never stored in shared `commonDir/packed-refs`.
    if (perWorktree) {
      return { ok: true, oid: null, finalRef: currentRef, isSha256: false }
    }

    // Loose ref absent -> consult packed-refs lazily (loose already took priority above).
    const packed = await packedLoader.load()
    if (!packed.ok) {
      return { ok: false, reason: packed.reason }
    }
    const packedOid = packed.refs.get(currentRef)
    if (packedOid !== undefined) {
      return {
        ok: true,
        oid: packedOid,
        finalRef: currentRef,
        isSha256: SHA256_OID_RE.test(packedOid)
      }
    }

    // Target ref does not exist in loose or packed storage (e.g. unborn branch or pruned upstream).
    return { ok: true, oid: null, finalRef: currentRef, isSha256: false }
  }

  return { ok: false, reason: 'invalid-head' }
}

/**
 * Pure-FS read of HEAD, branch, branchOid, upstream tracking ref/OID,
 * ahead/behind cache lookup, and repository fast-status capabilities.
 */
export async function readGitRefsFs(options: ReadGitRefsFsOptions): Promise<GitRefsFsResult> {
  const normGitDir = options.gitDir.replace(/\\/g, '/')
  const commonDir = options.commonDir
    ? options.commonDir.replace(/\\/g, '/')
    : await resolveGitCommonDir(normGitDir)

  const { config, capabilities } = await loadMergedConfigAndCapabilities(
    normGitDir,
    commonDir,
    options.repoRoot,
    options.allowCoreExcludesFile ?? false
  )

  const noUpstream: AheadBehindResolution = {
    status: 'no-upstream',
    ahead: null,
    behind: null,
    needsCliAnchor: false,
    source: 'none'
  }

  const makeFailure = (
    reason: GitRefsFallbackReason,
    capOverride?: Partial<GitRepoCapabilities>
  ): GitRefsFsResult => {
    const mergedCaps: GitRepoCapabilities = capOverride
      ? {
          ...capabilities,
          ...capOverride,
          canUseFastStatus: false,
          fallbackReason: reason
        }
      : {
          ...capabilities,
          canUseFastStatus: false,
          fallbackReason: capabilities.fallbackReason ?? reason
        }
    return {
      ok: false,
      gitDir: normGitDir,
      commonDir,
      headRef: null,
      branch: null,
      branchOid: null,
      porcelainBranchOid: null,
      isDetached: false,
      isUnborn: false,
      upstreamRemote: null,
      upstreamRef: null,
      upstreamOid: null,
      aheadBehind: noUpstream,
      capabilities: mergedCaps,
      fallbackReason: mergedCaps.fallbackReason ?? reason
    }
  }

  // Fast exit for non-files ref storage (reftable) or SHA-256 repos where
  // HEAD/refs cannot be read by the SHA-1 files backend.
  if (capabilities.refStorage === 'reftable') {
    return makeFailure('reftable-ref-storage')
  }
  if (capabilities.objectFormat === 'sha256') {
    return makeFailure('sha256-object-format')
  }

  let headRaw: string
  try {
    headRaw = (await fs.readFile(join(normGitDir, 'HEAD'), 'utf8')).trim()
  } catch {
    return makeFailure('invalid-head')
  }

  if (!headRaw) {
    return makeFailure('invalid-head')
  }
  if (headRaw === REFTABLE_INVALID_HEAD) {
    return makeFailure('reftable-ref-storage', { refStorage: 'reftable' })
  }

  const packedLoader = createLazyPackedRefsLoader(commonDir)

  let headRef: string | null = null
  let isDetached = false
  let isUnborn = false
  let branchShortName: string | null = null
  let branchOid: string | null = null

  if (headRaw.startsWith('ref:')) {
    const targetRef = headRaw.slice(4).trim()
    if (!targetRef) return makeFailure('invalid-head')
    headRef = targetRef

    const resolved = await resolveLooseOrPackedRef(targetRef, normGitDir, commonDir, packedLoader)
    if (!resolved.ok) {
      return makeFailure(
        resolved.reason,
        resolved.reason === 'reftable-ref-storage' ? { refStorage: 'reftable' } : undefined
      )
    }
    if (resolved.isSha256) {
      return makeFailure('sha256-object-format', { objectFormat: 'sha256' })
    }

    const effectiveRef = resolved.finalRef ?? targetRef
    if (effectiveRef.startsWith('refs/heads/')) {
      branchShortName = effectiveRef.slice('refs/heads/'.length)
      branchOid = resolved.oid
      isUnborn = resolved.oid === null
      isDetached = false
    } else {
      // Symref outside `refs/heads/` is treated as detached by `git status --porcelain=2`.
      isDetached = true
      branchOid = resolved.oid
      isUnborn = resolved.oid === null
    }
  } else if (SHA1_OID_RE.test(headRaw)) {
    isDetached = true
    branchOid = headRaw.toLowerCase()
  } else if (SHA256_OID_RE.test(headRaw)) {
    return makeFailure('sha256-object-format', { objectFormat: 'sha256' })
  } else {
    return makeFailure('invalid-head')
  }

  const { branch, porcelainBranchOid } = formatPorcelainBranchName({
    isDetached,
    isUnborn,
    branchShortName,
    branchOid
  })

  // Upstream tracking only applies to an attached branch with a local branch name.
  let upstreamRemote: string | null = null
  let upstreamRef: string | null = null
  let upstreamOid: string | null = null

  if (!isDetached && branchShortName) {
    const upstream = resolveUpstreamRefFromConfig(config, branchShortName)
    upstreamRemote = upstream.remote
    upstreamRef = upstream.upstreamRef
    if (upstreamRef) {
      const upResolved = await resolveLooseOrPackedRef(upstreamRef, normGitDir, commonDir, packedLoader)
      if (!upResolved.ok) {
        return makeFailure(upResolved.reason)
      }
      if (upResolved.isSha256) {
        return makeFailure('sha256-object-format', { objectFormat: 'sha256' })
      }
      upstreamOid = upResolved.oid
    }
  }

  const aheadBehind =
    branchOid && upstreamOid
      ? options.aheadBehindCache
        ? options.aheadBehindCache.resolve(branchOid, upstreamOid)
        : branchOid === upstreamOid
          ? {
              status: 'equal-oid' as const,
              ahead: 0 as const,
              behind: 0 as const,
              needsCliAnchor: false as const,
              source: 'oid-equality' as const
            }
          : {
              status: 'cache-miss' as const,
              ahead: null,
              behind: null,
              needsCliAnchor: true as const,
              source: 'needs-cli' as const
            }
      : noUpstream

  return {
    ok: true,
    gitDir: normGitDir,
    commonDir,
    headRef,
    branch,
    branchOid,
    porcelainBranchOid,
    isDetached,
    isUnborn,
    upstreamRemote,
    upstreamRef,
    upstreamOid,
    aheadBehind,
    capabilities,
    fallbackReason: capabilities.fallbackReason
  }
}
