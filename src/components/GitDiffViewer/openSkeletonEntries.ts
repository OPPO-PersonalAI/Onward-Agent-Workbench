/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure mapping from the GitStateMirror snapshot's file list to the Git
 * Diff open-skeleton rows (G4 of the 2026-07-04 spinner analysis).
 *
 * While `getDiff` computes the real list (multi-second on an EDR host),
 * the mirror snapshot the renderer ALREADY holds carries every changed
 * file's path + status — enough to paint a real file list immediately
 * (only the +/- counts are unknown). This module owns the defensive
 * normalization so the render path stays declarative and the logic is
 * unit-testable in plain Node (leaf: zero imports).
 */

export interface OpenSkeletonEntry {
  /** Stable render key. */
  key: string
  filename: string
  /** Porcelain status letter (M/A/D/R/?/…) — drives the status chip. */
  status: string
  changeType: string
}

/** Cap so a pathological status (thousands of rows) cannot jank the shell. */
export const OPEN_SKELETON_MAX_ENTRIES = 200

/**
 * Normalize mirror files into display rows: drop malformed entries, dedup
 * by (filename, changeType) — the mirror list is already deduped but the
 * skeleton must never render duplicate React keys — and cap the count.
 * Input order is preserved (it matches the eventual list order closely
 * enough for a transient shell).
 */
export function buildOpenSkeletonEntries(
  files: ReadonlyArray<unknown> | null | undefined,
  max: number = OPEN_SKELETON_MAX_ENTRIES
): OpenSkeletonEntry[] {
  if (!files || files.length === 0) return []
  const out: OpenSkeletonEntry[] = []
  const seen = new Set<string>()
  for (const raw of files) {
    if (out.length >= max) break
    if (!raw || typeof raw !== 'object') continue
    const file = raw as { filename?: unknown; status?: unknown; changeType?: unknown }
    const filename = typeof file.filename === 'string' ? file.filename : ''
    if (!filename) continue
    const status = typeof file.status === 'string' && file.status ? file.status : '?'
    const changeType = typeof file.changeType === 'string' ? file.changeType : ''
    const key = `${changeType}::${filename}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key, filename, status, changeType })
  }
  return out
}

export interface OpenSkeletonMirrorSnapshotLike {
  cwd?: string | null
  repoRoot?: string | null
  statusLoading?: boolean
  files?: ReadonlyArray<unknown> | null
}

export interface OpenSkeletonScopeInput {
  targetCwd: string | null | undefined
  mirrorSnapshot: OpenSkeletonMirrorSnapshotLike | null | undefined
  /**
   * Requested cwd under which `useGitStateMirror` produced `mirrorSnapshot`.
   * When present, comparison uses this subscription key so symlinked cwds
   * match their canonical mirror snapshots without leaking across repos.
   */
  mirrorSnapshotCwd?: string | null
  maxEntries?: number
}

export interface OpenSkeletonScopeState {
  /** Normalized scope key for `targetCwd` (empty when `targetCwd` is absent). */
  scopeKey: string
  /** True only when `mirrorSnapshot` belongs to `targetCwd`. */
  matched: boolean
  entries: OpenSkeletonEntry[]
  /** Uncapped mirror file count (0 when unmatched or empty). */
  rawFileCount: number
}

/**
 * Normalizes a filesystem path into a stable cross-platform scope key for
 * matching a Git Diff target cwd against its mirror snapshot.
 */
export function normalizeOpenSkeletonScopePath(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return ''
  let normalized = rawPath.trim()
  if (!normalized) return ''
  normalized = normalized.replace(/\\/g, '/')
  const isUnc = /^\/\/[^/]+\/[^/]/.test(normalized)
  if (isUnc) {
    normalized = `//${normalized.slice(2).replace(/\/{2,}/g, '/')}`
  } else {
    normalized = normalized.replace(/\/{2,}/g, '/')
  }
  const isPosixRoot = normalized === '/'
  const isWindowsDriveRoot = /^[A-Za-z]:\/$/.test(normalized)
  const isUncRoot = /^\/\/[^/]+\/[^/]+$/.test(normalized)
  if (!isPosixRoot && !isWindowsDriveRoot && !isUncRoot && normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  if (/^[A-Za-z]:/.test(normalized) || isUnc) {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/**
 * Resolves the open-skeleton rows and uncapped count strictly for `targetCwd`.
 *
 * When switching repositories in the Git Diff dropdown, a stale snapshot from
 * the previous repository must NEVER paint its file rows or emit a bogus
 * `open-skeleton-rendered` fileCount under the new repository's cwd.
 */
export function resolveOpenSkeletonForScope(
  input: OpenSkeletonScopeInput
): OpenSkeletonScopeState {
  const scopeKey = normalizeOpenSkeletonScopePath(input.targetCwd)
  if (!scopeKey || !input.mirrorSnapshot) {
    return { scopeKey, matched: false, entries: [], rawFileCount: 0 }
  }

  let matched = false
  if (input.mirrorSnapshotCwd !== undefined) {
    const subKey = normalizeOpenSkeletonScopePath(input.mirrorSnapshotCwd)
    matched = Boolean(subKey && subKey === scopeKey)
  } else {
    const snapCwdKey = normalizeOpenSkeletonScopePath(input.mirrorSnapshot.cwd)
    const snapRootKey = normalizeOpenSkeletonScopePath(input.mirrorSnapshot.repoRoot)
    matched = Boolean((snapCwdKey && snapCwdKey === scopeKey) || (snapRootKey && snapRootKey === scopeKey))
  }

  if (!matched || input.mirrorSnapshot.statusLoading === true) {
    return { scopeKey, matched: false, entries: [], rawFileCount: 0 }
  }

  const rawFiles = input.mirrorSnapshot.files
  const rawFileCount = Array.isArray(rawFiles) ? rawFiles.length : 0
  const entries = buildOpenSkeletonEntries(rawFiles, input.maxEntries ?? OPEN_SKELETON_MAX_ENTRIES)
  return { scopeKey, matched: true, entries, rawFileCount }
}
