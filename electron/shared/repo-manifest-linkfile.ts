/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure Google `repo` `.repo/manifest.xml` `<linkfile>` parser, recursive
 * manifest loader, path remapper, and cross-repo exclude pathspec helper.
 *
 * Background:
 *   On Linux, Google `repo` materializes `<linkfile src="..." dest="..."/>`
 *   entries as Unix symlinks pointing from `dest` to `<project.path>/<src>`.
 *   When that workspace is mounted on Windows via Samba/SMB, Samba typically
 *   dereferences Unix symlinks server-side and exposes them as plain
 *   directories (`Attributes=Directory`, no NTFS reparse point). As a result:
 *     1. Entering a linked directory (`vendor/acme/apps/cam`) causes both
 *        `fs.realpath` and `git rev-parse` to walk upward into the enclosing
 *        parent Git repo (`vendor/acme/apps`) instead of the linkfile's true
 *        owning repo (`vendor/acme/apps/cam_src`).
 *     2. Running `git status -uall` in the parent repo recurses into the
 *        dereferenced cross-repo directory and reports thousands of foreign
 *        files as untracked pollution.
 *
 *   This module resolves both issues read-only from `.repo/manifest.xml`
 *   without touching the workspace or any Git config on disk.
 *
 * Design invariants:
 *   - Pure & dependency-free: zero Electron, Node `fs`, or `path` imports.
 *   - Safe across Windows (`win32`), macOS (`darwin`), and Linux (`linux`).
 *   - Strict containment: `<include name="...">` cannot escape `manifestsDir`
 *     via `..` or absolute paths, and `<linkfile>` `src`/`dest`/`project.path`
 *     cannot escape `workspaceRoot`.
 */

export interface RepoManifestLinkfile {
  /** Workspace-relative POSIX path of the owning `<project>` repo root. */
  projectPath: string
  /** Optional `<project name="...">` attribute (used for `<remove-project>`). */
  projectName?: string
  /** Project-relative POSIX path from `<linkfile src="...">`. */
  src: string
  /** Workspace-relative POSIX path from `<linkfile dest="...">`. */
  dest: string
}

export interface RepoManifestProjectOp {
  kind: 'project'
  name?: string
  path: string
  linkfiles: Array<{ src: string; dest: string }>
}

export interface RepoManifestIncludeOp {
  kind: 'include'
  name: string
}

export interface RepoManifestRemoveProjectOp {
  kind: 'remove-project'
  name?: string
  path?: string
}

export type RepoManifestOperation =
  | RepoManifestProjectOp
  | RepoManifestIncludeOp
  | RepoManifestRemoveProjectOp

export interface ParseRepoManifestXmlResult {
  operations: RepoManifestOperation[]
  projects: Array<{
    name?: string
    path: string
    linkfiles: Array<{ src: string; dest: string }>
  }>
  includes: string[]
  removedProjects: Array<{ name?: string; path?: string }>
}

export interface LoadRepoManifestOptions {
  /** Path to the entry manifest file (e.g. `Z:/ws/.repo/manifest.xml`). */
  entryFile: string
  /** Path to the manifests root dir (e.g. `Z:/ws/.repo/manifests`). */
  manifestsDir: string
  /** Synchronous UTF-8 file reader returning `null` if missing/unreadable. */
  readText: (filePath: string) => string | null
  /** Maximum `<include>` recursion depth (default: 16). */
  maxDepth?: number
  /** Maximum total manifest files loaded (default: 128). */
  maxFiles?: number
  /** Target platform path semantics (default: `process.platform`). */
  platform?: NodeJS.Platform
}

export interface LoadRepoManifestAsyncOptions
  extends Omit<LoadRepoManifestOptions, 'readText'> {
  /** Async UTF-8 file reader returning `null` if missing/unreadable. */
  readText: (filePath: string) => Promise<string | null>
}

export interface RepoManifestProject {
  /** Workspace-relative POSIX path of the `<project>` repo root. */
  path: string
  /** Optional `<project name="...">` attribute. */
  name?: string
}

export interface RepoManifestLoadResult {
  linkfiles: RepoManifestLinkfile[]
  /** All active `<project>` entries after `<include>` and `<remove-project>`. */
  projects: RepoManifestProject[]
  /** Normalized paths of every manifest file actually read (for cache invalidation). */
  includedFiles: string[]
}

export interface RepoManifestExcludesInput {
  linkfiles: ReadonlyArray<RepoManifestLinkfile>
  projects?: ReadonlyArray<Pick<RepoManifestProject, 'path'>>
}

export interface RepoCrossExcludeSpec {
  /** Repo-relative POSIX path strictly inside `repoRoot`. */
  relPath: string
  /** Whether this exclude came from a cross-repo `<linkfile>` or a nested `<project>`. */
  source: 'linkfile' | 'nested-project'
  /** Entry kind (`'dir'` for nested projects and directory linkfiles; `'file'` for single-file linkfiles). */
  kind: 'dir' | 'file' | 'unknown'
}

export interface RepoManifestLinkfileResolution {
  /** Remapped path preserving `workspaceRoot`'s drive letter or UNC prefix. */
  targetPath: string
  /** Normalized workspace root path. */
  workspaceRoot: string
  /** The deepest matching `<linkfile>` entry. */
  linkfile: RepoManifestLinkfile
  /** Trailing POSIX subpath below `dest` (empty string on exact match). */
  remainingSubpath: string
}

const DEFAULT_MAX_INCLUDE_DEPTH = 16
const DEFAULT_MAX_MANIFEST_FILES = 128

// ---------------------------------------------------------------------------
// Pure cross-platform path helpers
// ---------------------------------------------------------------------------

/**
 * Normalize an absolute or relative path to forward slashes while preserving
 * POSIX root `/`, Windows drive roots (`Z:/`), and Windows UNC roots
 * (`//server/share`).
 */
export function normalizeManifestFsPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (!rawPath || typeof rawPath !== 'string') return ''
  let replaced = rawPath.trim().replace(/\\/g, '/')
  if (!replaced) return ''

  if (platform === 'win32') {
    const extUncMatch = /^\/\/\?\/UNC\/(.+)$/i.exec(replaced)
    if (extUncMatch) {
      replaced = `//${extUncMatch[1]}`
    } else {
      const extDriveMatch = /^\/\/\?\/([A-Za-z]:(?:\/.*)?)$/.exec(replaced)
      if (extDriveMatch) {
        replaced = extDriveMatch[1]
      }
    }
  }

  if (platform === 'win32' && replaced.startsWith('//')) {
    const rest = replaced.slice(2).replace(/\/{2,}/g, '/').replace(/\/+$/, '')
    return rest ? `//${rest}` : ''
  }

  let normalized = replaced.replace(/\/{2,}/g, '/')
  if (platform === 'win32') {
    if (/^[A-Za-z]:\/+$/.test(normalized)) {
      return `${normalized.slice(0, 2)}/`
    }
    if (/^[A-Za-z]:$/.test(normalized)) {
      return `${normalized}/`
    }
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

function toCompareKey(normalizedPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
}

function isAbsoluteManifestPath(rawPath: string, platform: NodeJS.Platform): boolean {
  if (!rawPath) return false
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return true
  if (/^[A-Za-z]:/.test(rawPath)) return true
  if (platform === 'win32' && /^(?:\\\\|\/\/)/.test(rawPath)) return true
  return false
}

/**
 * Normalize a workspace-relative POSIX path (`a/b/c`). Rejects empty paths,
 * NUL bytes, absolute paths, drive prefixes, and any `..` traversal that
 * escapes the base root. When `allowDot` is true, `.` collapses to `''`.
 */
export function normalizeRelativeManifestSubpath(
  rawRel: string | null | undefined,
  options: { allowDot?: boolean } = {}
): string | null {
  if (typeof rawRel !== 'string') return null
  const trimmed = rawRel.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return null
  }
  const parts = trimmed.replace(/\\/g, '/').split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) return null
      stack.pop()
      continue
    }
    stack.push(part)
  }
  if (stack.length === 0) {
    return options.allowDot ? '' : null
  }
  return stack.join('/')
}

/**
 * Resolve `projectPath` + `linkfileSrc` relative to `workspaceRoot` without
 * allowing traversal outside `workspaceRoot`. Supports `src="."` and relative
 * `..` segments that remain inside `workspaceRoot`.
 */
export function resolveLinkfileWorkspaceRelativeTarget(
  projectPath: string,
  linkfileSrc: string
): string | null {
  const normProject = normalizeRelativeManifestSubpath(projectPath, { allowDot: true })
  if (normProject === null) return null
  if (typeof linkfileSrc !== 'string') return null
  const trimmedSrc = linkfileSrc.trim()
  if (!trimmedSrc || trimmedSrc.includes('\0')) return null
  if (trimmedSrc.startsWith('/') || trimmedSrc.startsWith('\\') || /^[A-Za-z]:/.test(trimmedSrc)) {
    return null
  }
  const combined = normProject ? `${normProject}/${trimmedSrc}` : trimmedSrc
  return normalizeRelativeManifestSubpath(combined, { allowDot: true })
}

export function joinManifestBasePath(
  baseAbs: string,
  relPosix: string,
  platform: NodeJS.Platform = process.platform
): string {
  const normBase = normalizeManifestFsPath(baseAbs, platform)
  if (!normBase) return relPosix
  if (!relPosix) return normBase
  if (normBase === '/' || (platform === 'win32' && /^[A-Za-z]:\/$/.test(normBase))) {
    return `${normBase}${relPosix}`
  }
  return `${normBase}/${relPosix}`
}

function getParentManifestDir(
  normalizedPath: string,
  platform: NodeJS.Platform
): string | null {
  if (!normalizedPath) return null
  if (platform === 'win32') {
    if (normalizedPath.startsWith('//')) {
      const parts = normalizedPath.slice(2).split('/').filter(Boolean)
      if (parts.length <= 2) return null
      return `//${parts.slice(0, -1).join('/')}`
    }
    if (/^[A-Za-z]:\/$/.test(normalizedPath)) return null
    const idx = normalizedPath.lastIndexOf('/')
    if (idx < 0) return null
    const parent = normalizedPath.slice(0, idx)
    return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent || null
  }
  if (normalizedPath === '/') return null
  const idx = normalizedPath.lastIndexOf('/')
  if (idx <= 0) return '/'
  return normalizedPath.slice(0, idx)
}

/**
 * Returns the relative POSIX subpath if `candidatePath` is strictly inside
 * `parentPath`, `''` if equal, or `null` if outside. Path-boundary safe.
 */
function relativeIfAtOrInside(
  parentPath: string,
  candidatePath: string,
  platform: NodeJS.Platform
): string | null {
  const normParent = normalizeManifestFsPath(parentPath, platform)
  const normCandidate = normalizeManifestFsPath(candidatePath, platform)
  if (!normParent || !normCandidate) return null

  const cmpParent = toCompareKey(normParent, platform)
  const cmpCandidate = toCompareKey(normCandidate, platform)
  if (cmpCandidate === cmpParent) return ''

  const prefix = cmpParent.endsWith('/') ? cmpParent : `${cmpParent}/`
  if (!cmpCandidate.startsWith(prefix)) return null
  return normCandidate.slice(prefix.length)
}

// ---------------------------------------------------------------------------
// XML Parser
// ---------------------------------------------------------------------------

function unescapeXmlEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        return `&${entity};`
    }
  })
}

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(attrSource)) !== null) {
    const key = match[1]
    const rawVal = match[2] !== undefined ? match[2] : (match[3] ?? '')
    attrs[key] = unescapeXmlEntities(rawVal)
  }
  return attrs
}

/**
 * Parse a Google `repo` manifest XML string into ordered operations
 * (`<include>`, `<project>` with nested `<linkfile>`, `<remove-project>`).
 *
 * Strips XML comments (`<!-- ... -->`) and processing instructions (`<?...?>`),
 * handles single or double quotes, multiline tags, and arbitrary attribute order.
 */
export function parseRepoManifestXml(xml: string): ParseRepoManifestXmlResult {
  if (!xml || typeof xml !== 'string') {
    return { operations: [], projects: [], includes: [], removedProjects: [] }
  }

  // Strip XML comments, processing instructions, and DOCTYPE declarations.
  const cleaned = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')

  const operations: RepoManifestOperation[] = []
  const projects: ParseRepoManifestXmlResult['projects'] = []
  const includes: string[] = []
  const removedProjects: ParseRepoManifestXmlResult['removedProjects'] = []

  // Match opening, self-closing, and closing XML tags while skipping quotes
  // inside attribute values so `>` inside quoted strings does not split a tag.
  const tagRe = /<\s*(\/?)\s*([A-Za-z_][\w:.-]*)((?:\s+(?:[^"'<>]|"[^"]*"|'[^']*')*)?)\s*(\/?)\s*>/g

  let currentProject: RepoManifestProjectOp | null = null
  let match: RegExpExecArray | null

  while ((match = tagRe.exec(cleaned)) !== null) {
    const isClosing = match[1] === '/'
    const tagName = match[2].toLowerCase()
    const attrSource = match[3] || ''
    const isSelfClosing = match[4] === '/'

    if (isClosing) {
      if (tagName === 'project' && currentProject) {
        operations.push(currentProject)
        projects.push({
          name: currentProject.name,
          path: currentProject.path,
          linkfiles: currentProject.linkfiles
        })
        currentProject = null
      }
      continue
    }

    if (tagName === 'include') {
      const attrs = parseXmlAttributes(attrSource)
      const name = attrs.name?.trim()
      if (name) {
        includes.push(name)
        operations.push({ kind: 'include', name })
      }
      continue
    }

    if (tagName === 'remove-project') {
      const attrs = parseXmlAttributes(attrSource)
      const name = attrs.name?.trim() || undefined
      const path = attrs.path ? (normalizeRelativeManifestSubpath(attrs.path) ?? undefined) : undefined
      if (name || path) {
        removedProjects.push({ name, path })
        operations.push({ kind: 'remove-project', name, path })
      }
      continue
    }

    if (tagName === 'project') {
      // Recover cleanly if a previous unclosed <project> existed.
      if (currentProject) {
        operations.push(currentProject)
        projects.push({
          name: currentProject.name,
          path: currentProject.path,
          linkfiles: currentProject.linkfiles
        })
        currentProject = null
      }
      const attrs = parseXmlAttributes(attrSource)
      const name = attrs.name?.trim() || undefined
      const rawPath = attrs.path?.trim() || name || ''
      const normalizedPath = normalizeRelativeManifestSubpath(rawPath, { allowDot: true })
      if (normalizedPath !== null) {
        const projectOp: RepoManifestProjectOp = {
          kind: 'project',
          name,
          path: normalizedPath,
          linkfiles: []
        }
        if (isSelfClosing) {
          operations.push(projectOp)
          projects.push({
            name: projectOp.name,
            path: projectOp.path,
            linkfiles: projectOp.linkfiles
          })
        } else {
          currentProject = projectOp
        }
      }
      continue
    }

    if (tagName === 'linkfile' && currentProject) {
      const attrs = parseXmlAttributes(attrSource)
      const src = attrs.src?.trim()
      const dest = normalizeRelativeManifestSubpath(attrs.dest)
      if (src && dest) {
        // Validate that <project.path>/<src> stays within workspace root.
        const resolvedRelTarget = resolveLinkfileWorkspaceRelativeTarget(currentProject.path, src)
        if (resolvedRelTarget !== null) {
          currentProject.linkfiles.push({ src, dest })
        }
      }
    }
  }

  if (currentProject) {
    operations.push(currentProject)
    projects.push({
      name: currentProject.name,
      path: currentProject.path,
      linkfiles: currentProject.linkfiles
    })
  }

  return { operations, projects, includes, removedProjects }
}

// ---------------------------------------------------------------------------
// Strict `<include name="...">` containment & recursive loading
// ---------------------------------------------------------------------------

/**
 * Resolve `<include name="...">` to candidate manifest file paths strictly
 * contained inside `manifestsDir`. Rejects absolute paths, NUL bytes, drive
 * prefixes, and any `..` traversal escaping `manifestsDir`.
 *
 * When the including file itself lives in a subdirectory of `manifestsDir`,
 * returns the sibling-relative candidate first followed by the `manifestsDir`-
 * relative candidate (both strictly contained inside `manifestsDir`).
 */
export function resolveSafeManifestIncludeCandidates(
  manifestsDir: string,
  currentFilePath: string,
  includeName: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const normManifestsDir = normalizeManifestFsPath(manifestsDir, platform)
  if (!normManifestsDir || !includeName || typeof includeName !== 'string') return []
  const trimmed = includeName.trim()
  if (!trimmed || trimmed.includes('\0') || isAbsoluteManifestPath(trimmed, platform)) {
    return []
  }

  const candidates: string[] = []
  const seen = new Set<string>()
  const pushUnique = (absPath: string) => {
    const key = toCompareKey(absPath, platform)
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push(absPath)
    }
  }

  // If the current manifest is inside a subdirectory of manifestsDir, try
  // resolving relative to its directory first (provided it cannot escape
  // manifestsDir).
  const currentDir = getParentManifestDir(normalizeManifestFsPath(currentFilePath, platform), platform)
  if (currentDir) {
    const relCurrentDir = relativeIfAtOrInside(normManifestsDir, currentDir, platform)
    if (relCurrentDir !== null && relCurrentDir !== '') {
      const combined = normalizeRelativeManifestSubpath(`${relCurrentDir}/${trimmed}`)
      if (combined !== null) {
        pushUnique(joinManifestBasePath(normManifestsDir, combined, platform))
      }
    }
  }

  // Standard Google `repo` resolution: relative to `.repo/manifests/`.
  const fromRoot = normalizeRelativeManifestSubpath(trimmed)
  if (fromRoot !== null) {
    pushUnique(joinManifestBasePath(normManifestsDir, fromRoot, platform))
  }

  return candidates
}

interface ManifestAccumulator {
  projects: Array<{
    name?: string
    path: string
    linkfiles: Array<{ src: string; dest: string }>
  }>
  includedFiles: string[]
  includedKeys: Set<string>
  visiting: Set<string>
  visited: Set<string>
}

function applyRemoveProject(
  acc: ManifestAccumulator,
  op: RepoManifestRemoveProjectOp,
  platform: NodeJS.Platform
): void {
  acc.projects = acc.projects.filter((project) => {
    const nameMatches = op.name !== undefined && project.name === op.name
    const pathMatches =
      op.path !== undefined &&
      toCompareKey(project.path, platform) === toCompareKey(op.path, platform)
    if (op.name !== undefined && op.path !== undefined) {
      return !(nameMatches && pathMatches)
    }
    if (op.name !== undefined) return !nameMatches
    if (op.path !== undefined) return !pathMatches
    return true
  })
}

function finalizeManifestLinkfiles(
  acc: ManifestAccumulator,
  platform: NodeJS.Platform
): RepoManifestLoadResult {
  // Last declaration for a given normalized `dest` or project `path` wins.
  const byDestKey = new Map<string, RepoManifestLinkfile>()
  const byProjectPathKey = new Map<string, RepoManifestProject>()
  for (const project of acc.projects) {
    const projKey = toCompareKey(project.path, platform)
    byProjectPathKey.set(projKey, {
      path: project.path,
      ...(project.name ? { name: project.name } : {})
    })
    for (const lf of project.linkfiles) {
      const destKey = toCompareKey(lf.dest, platform)
      byDestKey.set(destKey, {
        projectPath: project.path,
        projectName: project.name,
        src: lf.src,
        dest: lf.dest
      })
    }
  }
  return {
    linkfiles: Array.from(byDestKey.values()),
    projects: Array.from(byProjectPathKey.values()),
    includedFiles: acc.includedFiles
  }
}

/**
 * Recursively load a Google `repo` manifest tree (sync reader) with cycle
 * protection, file/depth caps, `<remove-project>` handling, and strict
 * `<include>` containment inside `manifestsDir`.
 */
export function loadRepoManifestLinkfiles(
  options: LoadRepoManifestOptions
): RepoManifestLoadResult {
  const platform = options.platform ?? process.platform
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_INCLUDE_DEPTH
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_MANIFEST_FILES
  const normManifestsDir = normalizeManifestFsPath(options.manifestsDir, platform)
  const normEntry = normalizeManifestFsPath(options.entryFile, platform)
  if (!normEntry) return { linkfiles: [], projects: [], includedFiles: [] }

  const acc: ManifestAccumulator = {
    projects: [],
    includedFiles: [],
    includedKeys: new Set(),
    visiting: new Set(),
    visited: new Set()
  }

  const visit = (filePath: string, depth: number): void => {
    if (depth > maxDepth || acc.includedFiles.length >= maxFiles) return
    const key = toCompareKey(filePath, platform)
    if (acc.visiting.has(key) || acc.visited.has(key)) return

    const content = options.readText(filePath)
    if (content === null) return

    acc.visiting.add(key)
    acc.visited.add(key)
    if (!acc.includedKeys.has(key)) {
      acc.includedKeys.add(key)
      acc.includedFiles.push(filePath)
    }

    const parsed = parseRepoManifestXml(content)
    for (const op of parsed.operations) {
      if (op.kind === 'include') {
        if (!normManifestsDir) continue
        const candidates = resolveSafeManifestIncludeCandidates(
          normManifestsDir,
          filePath,
          op.name,
          platform
        )
        for (const candidate of candidates) {
          const candKey = toCompareKey(candidate, platform)
          if (acc.visiting.has(candKey) || acc.visited.has(candKey)) {
            break
          }
          const prevCount = acc.includedFiles.length
          visit(candidate, depth + 1)
          if (acc.includedFiles.length > prevCount) {
            break
          }
        }
      } else if (op.kind === 'remove-project') {
        applyRemoveProject(acc, op, platform)
      } else {
        acc.projects.push({
          name: op.name,
          path: op.path,
          linkfiles: op.linkfiles
        })
      }
    }

    acc.visiting.delete(key)
  }

  visit(normEntry, 0)
  return finalizeManifestLinkfiles(acc, platform)
}

/**
 * Async variant of {@link loadRepoManifestLinkfiles} sharing the exact same
 * parser, containment checks, cycle guards, and `<remove-project>` semantics.
 */
export async function loadRepoManifestLinkfilesAsync(
  options: LoadRepoManifestAsyncOptions
): Promise<RepoManifestLoadResult> {
  const platform = options.platform ?? process.platform
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_INCLUDE_DEPTH
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_MANIFEST_FILES
  const normManifestsDir = normalizeManifestFsPath(options.manifestsDir, platform)
  const normEntry = normalizeManifestFsPath(options.entryFile, platform)
  if (!normEntry) return { linkfiles: [], projects: [], includedFiles: [] }

  const acc: ManifestAccumulator = {
    projects: [],
    includedFiles: [],
    includedKeys: new Set(),
    visiting: new Set(),
    visited: new Set()
  }

  const visit = async (filePath: string, depth: number): Promise<void> => {
    if (depth > maxDepth || acc.includedFiles.length >= maxFiles) return
    const key = toCompareKey(filePath, platform)
    if (acc.visiting.has(key) || acc.visited.has(key)) return

    const content = await options.readText(filePath)
    if (content === null) return

    acc.visiting.add(key)
    acc.visited.add(key)
    if (!acc.includedKeys.has(key)) {
      acc.includedKeys.add(key)
      acc.includedFiles.push(filePath)
    }

    const parsed = parseRepoManifestXml(content)
    for (const op of parsed.operations) {
      if (op.kind === 'include') {
        if (!normManifestsDir) continue
        const candidates = resolveSafeManifestIncludeCandidates(
          normManifestsDir,
          filePath,
          op.name,
          platform
        )
        for (const candidate of candidates) {
          const candKey = toCompareKey(candidate, platform)
          if (acc.visiting.has(candKey) || acc.visited.has(candKey)) {
            break
          }
          const prevCount = acc.includedFiles.length
          await visit(candidate, depth + 1)
          if (acc.includedFiles.length > prevCount) {
            break
          }
        }
      } else if (op.kind === 'remove-project') {
        applyRemoveProject(acc, op, platform)
      } else {
        acc.projects.push({
          name: op.name,
          path: op.path,
          linkfiles: op.linkfiles
        })
      }
    }

    acc.visiting.delete(key)
  }

  await visit(normEntry, 0)
  return finalizeManifestLinkfiles(acc, platform)
}

// ---------------------------------------------------------------------------
// Path resolution & cross-repo exclude pathspecs
// ---------------------------------------------------------------------------

/**
 * Remap `inputPath` through `.repo/manifest.xml` `<linkfile>` entries when
 * `inputPath` equals a linkfile's `dest` or lies strictly inside `dest/...`.
 *
 * - Case-insensitive on `win32`; case-sensitive on POSIX.
 * - Path-boundary safe (`apps/cam2` never matches `apps/cam`).
 * - Deepest matching `dest` wins when linkfiles are nested.
 * - Preserves `workspaceRoot`'s drive letter (`Z:/...`) or UNC prefix.
 */
export function resolveRepoManifestLinkfilePath(
  inputPath: string,
  workspaceRoot: string,
  linkfiles: ReadonlyArray<RepoManifestLinkfile>,
  platform: NodeJS.Platform = process.platform
): RepoManifestLinkfileResolution | null {
  const normInput = normalizeManifestFsPath(inputPath, platform)
  const normRoot = normalizeManifestFsPath(workspaceRoot, platform)
  if (!normInput || !normRoot || linkfiles.length === 0) return null

  // Fast exit: inputPath must be inside workspaceRoot.
  const relFromRoot = relativeIfAtOrInside(normRoot, normInput, platform)
  if (relFromRoot === null || relFromRoot === '') return null

  let bestMatch: {
    linkfile: RepoManifestLinkfile
    destDepthLen: number
    remainingSubpath: string
    targetRel: string
  } | null = null

  for (const lf of linkfiles) {
    const normDest = normalizeRelativeManifestSubpath(lf.dest)
    if (!normDest) continue
    const destAbs = joinManifestBasePath(normRoot, normDest, platform)
    const remaining = relativeIfAtOrInside(destAbs, normInput, platform)
    if (remaining === null) continue

    const targetRel = resolveLinkfileWorkspaceRelativeTarget(lf.projectPath, lf.src)
    if (targetRel === null) continue

    if (!bestMatch || normDest.length > bestMatch.destDepthLen) {
      bestMatch = {
        linkfile: lf,
        destDepthLen: normDest.length,
        remainingSubpath: remaining,
        targetRel
      }
    }
  }

  if (!bestMatch) return null

  const targetBase = joinManifestBasePath(normRoot, bestMatch.targetRel, platform)
  const targetPath = bestMatch.remainingSubpath
    ? joinManifestBasePath(targetBase, bestMatch.remainingSubpath, platform)
    : targetBase

  return {
    targetPath,
    workspaceRoot: normRoot,
    linkfile: bestMatch.linkfile,
    remainingSubpath: bestMatch.remainingSubpath
  }
}

/**
 * Return sorted, deduplicated minimal repo-relative POSIX paths for all
 * `<linkfile>` entries whose `dest` lies strictly inside `repoRoot` AND whose
 * owning `<project>` / target belongs to a DIFFERENT Git repository than
 * `repoRoot`.
 *
 * Handles BOTH:
 *   1. External projects (e.g. `meta-vendor` receiving `recipes-apps/cam` from
 *      `vendor/acme/apps/cam_src` — target outside `repoRoot`).
 *   2. Nested projects (e.g. `vendor/acme/apps` receiving `cam` from nested
 *      project `vendor/acme/apps/cam_src` — owning `<project>` root differs
 *      from `repoRoot` even though its directory sits under `apps/`).
 *
 * Same-repo linkfiles (where `<project.path>` equals `repoRoot` and target
 * stays inside `repoRoot`) are NOT excluded.
 */
export function getCrossRepoLinkfileExcludesForRepo(
  repoRoot: string,
  workspaceRoot: string,
  linkfiles: ReadonlyArray<RepoManifestLinkfile>,
  platform: NodeJS.Platform = process.platform
): string[] {
  const normRepoRoot = normalizeManifestFsPath(repoRoot, platform)
  const normWorkspaceRoot = normalizeManifestFsPath(workspaceRoot, platform)
  if (!normRepoRoot || !normWorkspaceRoot || linkfiles.length === 0) return []

  // Fast exit: repoRoot must live inside (or equal) workspaceRoot.
  if (relativeIfAtOrInside(normWorkspaceRoot, normRepoRoot, platform) === null) {
    return []
  }

  const cmpRepoRoot = toCompareKey(normRepoRoot, platform)
  const rawExcludes: string[] = []

  for (const lf of linkfiles) {
    const normDest = normalizeRelativeManifestSubpath(lf.dest)
    if (!normDest) continue

    const destAbs = joinManifestBasePath(normWorkspaceRoot, normDest, platform)
    const relDest = relativeIfAtOrInside(normRepoRoot, destAbs, platform)
    // Must be strictly inside repoRoot (non-empty relative path).
    if (!relDest) continue

    const normProjectPath = normalizeRelativeManifestSubpath(lf.projectPath, { allowDot: true })
    if (normProjectPath === null) continue
    const projectRootAbs = joinManifestBasePath(normWorkspaceRoot, normProjectPath, platform)

    const targetRel = resolveLinkfileWorkspaceRelativeTarget(lf.projectPath, lf.src)
    if (targetRel === null) continue
    const targetAbs = joinManifestBasePath(normWorkspaceRoot, targetRel, platform)

    const ownedBySameRepo = toCompareKey(projectRootAbs, platform) === cmpRepoRoot
    const targetInsideRepo = relativeIfAtOrInside(normRepoRoot, targetAbs, platform) !== null
    if (ownedBySameRepo && targetInsideRepo) {
      continue
    }

    rawExcludes.push(relDest)
  }

  if (rawExcludes.length === 0) return []

  // Sort deterministically (code-unit order), deduplicate, and drop redundant
  // nested children already covered by a parent excluded path.
  rawExcludes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const minimal: string[] = []
  const minimalCmp: string[] = []
  for (const rel of rawExcludes) {
    const cmp = toCompareKey(rel, platform)
    const coveredByParent = minimalCmp.some((parent) => cmp === parent || cmp.startsWith(`${parent}/`))
    if (coveredByParent) continue
    minimal.push(rel)
    minimalCmp.push(cmp)
  }
  return minimal
}

function minimizeRelativeExcludes(
  rawExcludes: string[],
  platform: NodeJS.Platform
): string[] {
  if (rawExcludes.length === 0) return []
  rawExcludes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const minimal: string[] = []
  const minimalCmp: string[] = []
  for (const rel of rawExcludes) {
    const cmp = toCompareKey(rel, platform)
    const coveredByParent = minimalCmp.some((parent) => cmp === parent || cmp.startsWith(`${parent}/`))
    if (coveredByParent) continue
    minimal.push(rel)
    minimalCmp.push(cmp)
  }
  return minimal
}

/**
 * Return sorted, deduplicated minimal repo-relative POSIX paths for all nested
 * child `<project>` repositories that live strictly inside `repoRoot` (e.g.
 * nested `repo` projects checked out inside a parent `<project>` tree).
 */
export function getNestedProjectExcludesForRepo(
  repoRoot: string,
  workspaceRoot: string,
  projects: ReadonlyArray<Pick<RepoManifestProject, 'path'>>,
  platform: NodeJS.Platform = process.platform
): string[] {
  const normRepoRoot = normalizeManifestFsPath(repoRoot, platform)
  const normWorkspaceRoot = normalizeManifestFsPath(workspaceRoot, platform)
  if (!normRepoRoot || !normWorkspaceRoot || projects.length === 0) return []

  if (relativeIfAtOrInside(normWorkspaceRoot, normRepoRoot, platform) === null) {
    return []
  }

  const rawExcludes: string[] = []
  for (const project of projects) {
    const normProjectPath = normalizeRelativeManifestSubpath(project.path, { allowDot: true })
    if (normProjectPath === null) continue
    const projectAbs = joinManifestBasePath(normWorkspaceRoot, normProjectPath, platform)
    const relProj = relativeIfAtOrInside(normRepoRoot, projectAbs, platform)
    // Must be strictly inside repoRoot (empty string === repoRoot itself).
    if (!relProj) continue
    rawExcludes.push(relProj)
  }

  return minimizeRelativeExcludes(rawExcludes, platform)
}

/**
 * Return sorted, deduplicated minimal repo-relative POSIX paths for BOTH:
 *   1. Cross-repo `<linkfile>` destinations strictly inside `repoRoot`.
 *   2. Nested child `<project>` repositories strictly inside `repoRoot`.
 *
 * Accepts either a `{ linkfiles, projects }` manifest object or a plain
 * `RepoManifestLinkfile[]` array.
 */
function isManifestLinkfileArray(
  manifest: RepoManifestExcludesInput | ReadonlyArray<RepoManifestLinkfile>
): manifest is ReadonlyArray<RepoManifestLinkfile> {
  return Array.isArray(manifest)
}

export function getCrossRepoExcludesForRepo(
  repoRoot: string,
  workspaceRoot: string,
  manifest: RepoManifestExcludesInput | ReadonlyArray<RepoManifestLinkfile>,
  platform: NodeJS.Platform = process.platform
): string[] {
  const linkfiles = isManifestLinkfileArray(manifest) ? manifest : manifest.linkfiles
  const projects = isManifestLinkfileArray(manifest) ? [] : (manifest.projects ?? [])

  const linkfileExcludes = getCrossRepoLinkfileExcludesForRepo(
    repoRoot,
    workspaceRoot,
    linkfiles,
    platform
  )
  const nestedProjectExcludes = getNestedProjectExcludesForRepo(
    repoRoot,
    workspaceRoot,
    projects,
    platform
  )
  if (nestedProjectExcludes.length === 0) return linkfileExcludes
  if (linkfileExcludes.length === 0) return nestedProjectExcludes
  return minimizeRelativeExcludes([...linkfileExcludes, ...nestedProjectExcludes], platform)
}

/**
 * Structured variant of {@link getCrossRepoExcludesForRepo} that preserves
 * whether each excluded path originates from a nested `<project>` (always
 * `kind: 'dir'`) or a cross-repo `<linkfile>` (`kind` supplied via optional
 * `kindByRelPath` disk-stat lookup, defaulting to `'unknown'`).
 */
export function getCrossRepoExcludeSpecs(
  repoRoot: string,
  workspaceRoot: string,
  manifest: RepoManifestExcludesInput | ReadonlyArray<RepoManifestLinkfile>,
  platform: NodeJS.Platform = process.platform,
  kindByRelPath?: ReadonlyMap<string, 'dir' | 'file'>
): RepoCrossExcludeSpec[] {
  const linkfiles = isManifestLinkfileArray(manifest) ? manifest : manifest.linkfiles
  const projects = isManifestLinkfileArray(manifest) ? [] : (manifest.projects ?? [])

  const linkfileExcludes = getCrossRepoLinkfileExcludesForRepo(
    repoRoot,
    workspaceRoot,
    linkfiles,
    platform
  )
  const nestedProjectExcludes = getNestedProjectExcludesForRepo(
    repoRoot,
    workspaceRoot,
    projects,
    platform
  )

  const byKey = new Map<string, RepoCrossExcludeSpec>()
  for (const rel of linkfileExcludes) {
    const key = toCompareKey(rel, platform)
    const kind = kindByRelPath?.get(rel) ?? kindByRelPath?.get(key) ?? 'unknown'
    byKey.set(key, { relPath: rel, source: 'linkfile', kind })
  }
  for (const rel of nestedProjectExcludes) {
    const key = toCompareKey(rel, platform)
    // Nested projects are always directories and supersede same-path linkfile entries.
    byKey.set(key, { relPath: rel, source: 'nested-project', kind: 'dir' })
  }

  const sorted = Array.from(byKey.values()).sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  )
  const minimal: RepoCrossExcludeSpec[] = []
  const minimalDirParents: string[] = []
  for (const spec of sorted) {
    const cmp = toCompareKey(spec.relPath, platform)
    const coveredByParent = minimalDirParents.some(
      (parent) => cmp === parent || cmp.startsWith(`${parent}/`)
    )
    if (coveredByParent) continue
    minimal.push(spec)
    if (spec.kind !== 'file') {
      minimalDirParents.push(cmp)
    }
  }
  return minimal
}

/**
 * Append Git literal root-anchored exclude pathspecs to a read-only `git status`
 * argument vector (`-- :(top) :(exclude,top,literal)<relPath>...`).
 *
 * Returns a copy of `args` unchanged when `excludeRelPaths` is empty or when
 * the caller already supplied an explicit `--` pathspec separator.
 */
export function appendGitStatusExcludePathspecs(
  args: readonly string[],
  excludeRelPaths: readonly string[]
): string[] {
  if (excludeRelPaths.length === 0 || args.includes('--')) {
    return [...args]
  }
  const out = [...args, '--', ':(top)']
  for (const rel of excludeRelPaths) {
    if (!rel || rel.includes('\0')) continue
    out.push(`:(exclude,top,literal)${rel}`)
  }
  return out
}

/**
 * Check whether a repo-relative POSIX path `relPath` falls at or inside any of
 * `excludeRelPaths` (used by watcher & fast-status hint filtering so foreign
 * cross-repo linkfile edits do not force parent-repo status fallbacks).
 */
export function isPathCoveredByRepoExcludes(
  relPath: string,
  excludeRelPaths: readonly string[],
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!relPath || excludeRelPaths.length === 0) return false
  const norm = normalizeRelativeManifestSubpath(relPath)
  if (!norm) return false
  const cmp = toCompareKey(norm, platform)
  for (const ex of excludeRelPaths) {
    const cmpEx = toCompareKey(ex, platform)
    if (cmp === cmpEx || cmp.startsWith(`${cmpEx}/`)) {
      return true
    }
  }
  return false
}
