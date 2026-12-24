/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Routing decision for a link clicked inside the Markdown preview.
 *
 * The markdown worker (markdownPreviewWorker.ts) rewrites hrefs before this
 * classifier ever sees them: local project links become absolute file:// URLs,
 * in-page anchors stay '#...', external URLs stay untouched, and a relative
 * href that escaped the project root survives as-is (the worker refuses to
 * resolve it). The classifier maps that post-rewrite href to what the host
 * should do — it never touches the DOM or the filesystem, so the decision
 * table is unit-testable.
 */
export type MarkdownPreviewLinkRoute =
  | { kind: 'anchor'; anchorId: string }
  | { kind: 'external'; url: string }
  | { kind: 'external-protocol'; url: string }
  | { kind: 'project-file'; relativePath: string }
  | { kind: 'outside-root' }
  | { kind: 'unresolvable'; reason: string }

function stripExtendedWindowsPrefix(normalized: string): string {
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    return `//${normalized.slice('//?/UNC/'.length)}`
  }
  if (/^\/\/\?\/[A-Za-z]:(?:\/|$)/.test(normalized)) {
    return normalized.slice('//?/'.length)
  }
  return normalized
}

/**
 * Collapse duplicate separators and `.`/`..` segments while preserving a
 * Windows drive prefix (`C:/...`), a Windows UNC share root (`//server/share/...`),
 * or a POSIX leading `/`. Never allows `..` to pop past the UNC share root.
 */
export function buildCollapsedMarkdownPath(value: string, platform?: string): string {
  const allowWindowsUnc = platform === undefined || platform === 'win32'
  const replaced = value.replace(/\\/g, '/')
  const normalized = allowWindowsUnc ? stripExtendedWindowsPrefix(replaced) : replaced
  const uncMatch = allowWindowsUnc ? normalized.match(/^\/\/([^/]+)\/([^/]+)(\/.*)?$/) : null
  if (uncMatch) {
    const uncRoot = `//${uncMatch[1]}/${uncMatch[2]}`
    const rest = uncMatch[3] ?? ''
    const parts: string[] = []
    for (const part of rest.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (parts.length > 0) parts.pop()
        continue
      }
      parts.push(part)
    }
    return parts.length > 0 ? `${uncRoot}/${parts.join('/')}` : uncRoot
  }

  const hasDrive = /^[A-Za-z]:/.test(normalized)
  const isAbsolute = normalized.startsWith('/') || hasDrive
  const rawParts = normalized.split('/')
  let prefix = ''

  if (hasDrive) {
    prefix = rawParts.shift() || ''
  } else if (rawParts[0] === '') {
    rawParts.shift()
  }

  const parts: string[] = []
  rawParts.forEach((part) => {
    if (!part || part === '.') return
    if (part === '..') {
      if (parts.length > 0) {
        parts.pop()
      }
      return
    }
    parts.push(part)
  })

  if (prefix) {
    return `${prefix}/${parts.join('/')}`
  }

  return isAbsolute ? `/${parts.join('/')}` : parts.join('/')
}

/**
 * Convert an absolute path into a `file://` URL. Emits RFC 8089 UNC URLs
 * (`file://server/share/...`) for UNC paths instead of malformed `file:///server/...`
 * or 4-slash `file:////server/...`.
 */
export function toMarkdownFileUrl(filePath: string, platform?: string): string {
  const allowWindowsUnc = platform === undefined || platform === 'win32'
  const replaced = filePath.replace(/\\/g, '/')
  const normalized = allowWindowsUnc ? stripExtendedWindowsPrefix(replaced) : replaced
  if (allowWindowsUnc && /^\/\/[^/]+\/[^/]+/.test(normalized)) {
    return encodeURI(`file://${normalized.slice(2)}`)
  }
  const collapsedPosix = allowWindowsUnc ? normalized : normalized.replace(/^\/{2,}/, '/')
  const withLeadingSlash = /^[A-Za-z]:/.test(collapsedPosix)
    ? `/${collapsedPosix}`
    : collapsedPosix
  return encodeURI(`file://${withLeadingSlash}`)
}

// Collapse duplicate separators ('/a/T//proj' — a TMPDIR ending in '/'
// produces such roots) while preserving a leading '//' on Windows (UNC server
// prefix). On POSIX, collapse leading '//' to '/'.
function collapseSlashes(value: string, isWindows: boolean): string {
  const collapsed = value.replace(/\/{2,}/g, '/')
  return isWindows && /^\/\/(?!\/)/.test(value) ? `/${collapsed}` : collapsed
}

function normalizeDisplayPath(value: string, isWindows: boolean): string {
  let normalized = value.replace(/\\/g, '/')
  if (isWindows) {
    normalized = stripExtendedWindowsPrefix(normalized)
  }
  return collapseSlashes(normalized, isWindows).replace(/\/+$/, '')
}

function normalizeComparablePath(value: string, isWindows: boolean): string {
  const normalized = normalizeDisplayPath(value, isWindows)
  return isWindows ? normalized.toLowerCase() : normalized
}

function decodeFileUrlPath(url: URL, isWindows: boolean): { path: string } | { outsideRoot: true } | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  const platform = isWindows ? 'win32' : 'posix'
  const hasRemoteHost = Boolean(url.hostname) && url.hostname.toLowerCase() !== 'localhost'
  if (hasRemoteHost) {
    if (!isWindows) {
      return { outsideRoot: true }
    }
    if (!decoded.startsWith('/')) return null
    return { path: buildCollapsedMarkdownPath(`//${url.hostname}${decoded}`, platform) }
  }
  if (isWindows && /^\/[A-Za-z]:\//.test(decoded)) {
    return { path: buildCollapsedMarkdownPath(decoded.slice(1), platform) }
  }
  return { path: buildCollapsedMarkdownPath(decoded, platform) }
}

export function classifyMarkdownPreviewHref(params: {
  href: string
  rootPath: string
  platform: 'darwin' | 'win32' | 'linux' | string
}): MarkdownPreviewLinkRoute {
  const href = params.href.trim()
  if (!href) return { kind: 'unresolvable', reason: 'empty' }
  const isWindows = params.platform === 'win32'

  if (href.startsWith('#')) {
    let anchorId: string
    try {
      anchorId = decodeURIComponent(href.slice(1))
    } catch {
      anchorId = href.slice(1)
    }
    return { kind: 'anchor', anchorId }
  }

  const lower = href.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('//')) {
    return { kind: 'external', url: href.startsWith('//') ? `https:${href}` : href }
  }

  if (lower.startsWith('file:')) {
    let url: URL
    try {
      url = new URL(href)
    } catch {
      return { kind: 'unresolvable', reason: 'invalid-file-url' }
    }
    const decodedResult = decodeFileUrlPath(url, isWindows)
    if (!decodedResult) return { kind: 'unresolvable', reason: 'invalid-path-encoding' }
    if ('outsideRoot' in decodedResult) return { kind: 'outside-root' }
    const filePath = decodedResult.path
    const comparableRoot = normalizeComparablePath(params.rootPath, isWindows)
    const comparableFile = normalizeComparablePath(filePath, isWindows)
    if (!comparableRoot || comparableFile === comparableRoot) {
      return { kind: 'unresolvable', reason: 'not-a-file' }
    }
    if (!comparableFile.startsWith(`${comparableRoot}/`)) {
      return { kind: 'outside-root' }
    }
    // Slice from the collapsed case-preserving path so the editor opens the
    // file under its real name even on case-insensitive filesystems; the
    // collapsed form keeps offsets aligned with comparableRoot.
    const relativePath = normalizeDisplayPath(filePath, isWindows).slice(comparableRoot.length + 1)
    if (!relativePath) return { kind: 'unresolvable', reason: 'not-a-file' }
    return { kind: 'project-file', relativePath }
  }

  // mailto:/tel: route to the OS default handler (with the external-link
  // confirm); other non-http(s) protocols (data:, javascript:, vscode:, ...)
  // are refused explicitly rather than letting the click fall through to a
  // renderer-window navigation attempt.
  if (/^(?:mailto|tel):/.test(lower)) {
    return { kind: 'external-protocol', url: href }
  }
  if (/^[a-z][a-z0-9+.-]*:/.test(lower)) {
    return { kind: 'unresolvable', reason: 'unsupported-protocol' }
  }

  // A surviving relative href means the worker's root-bounded resolver
  // refused it (it escaped the project root via ../).
  return { kind: 'outside-root' }
}
