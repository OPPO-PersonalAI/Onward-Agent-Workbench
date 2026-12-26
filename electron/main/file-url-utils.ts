/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-platform RFC 8089 `file://` URL conversion for local paths, Windows
 * drive paths, Windows UNC paths (`\\server\share\...`, `//server/share/...`),
 * and Win32 extended-length paths (`\\?\UNC\...`, `\\?\C:\...`).
 *
 * Pure leaf helper with zero Electron imports so both `ipc-handlers.ts` and
 * `project-editor-utils.ts` share identical UNC-safe encoding and unit tests
 * can lock every path shape deterministically across platforms.
 */

import { pathToFileURL } from 'url'

const WIN_EXT_UNC_RE = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/](.+)$/i
const WIN_EXT_DRIVE_RE = /^(?:\\\\|\/\/)\?[\\/]([A-Za-z]:(?:[\\/].*)?)$/i

function stripWin32ExtendedLengthPrefix(rawPath: string): string {
  const extUnc = WIN_EXT_UNC_RE.exec(rawPath)
  if (extUnc) {
    return `\\\\${extUnc[1].replace(/\//g, '\\')}`
  }
  const extDrive = WIN_EXT_DRIVE_RE.exec(rawPath)
  if (extDrive) {
    return extDrive[1].replace(/\//g, '\\')
  }
  return rawPath
}

type PathToFileUrlWithOptions = (
  path: string,
  options?: { windows?: boolean }
) => URL

const SUPPORTS_PATH_TO_FILE_URL_WINDOWS_OPT = (() => {
  try {
    return (pathToFileURL as PathToFileUrlWithOptions)('C:\\a', { windows: true }).href === 'file:///C:/a'
  } catch {
    return false
  }
})()

function encodeUrlPathSegment(segment: string): string {
  // Preserve RFC 3986 path-safe sub-delims (`$`, `&`, `+`, `,`, `:`, `;`, `=`, `@`)
  // so the manual fallback matches Node's `pathToFileURL` / WHATWG URL path encoding.
  return encodeURIComponent(segment).replace(
    /%(24|26|2B|2C|3A|3B|3D|40)/gi,
    (match) => decodeURIComponent(match)
  )
}

/**
 * Convert an absolute filesystem path to an RFC 8089 `file://` URL.
 *
 * - Windows UNC `\\server\share\dir\a b.pdf` -> `file://server/share/dir/a%20b.pdf`
 * - Windows extended UNC `\\?\UNC\server\share\f.pdf` -> `file://server/share/f.pdf`
 * - Windows drive `C:\dir\a b.pdf` -> `file:///C:/dir/a%20b.pdf`
 * - POSIX `/dir/a b.pdf` -> `file:///dir/a%20b.pdf`
 */
export function toFileUrl(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = filePath.trim()
  const isWin =
    platform === 'win32' ||
    WIN_EXT_UNC_RE.test(trimmed) ||
    WIN_EXT_DRIVE_RE.test(trimmed)
  const cleaned = isWin ? stripWin32ExtendedLengthPrefix(trimmed) : trimmed

  if (platform === process.platform) {
    return pathToFileURL(cleaned).href
  }

  if (SUPPORTS_PATH_TO_FILE_URL_WINDOWS_OPT) {
    return (pathToFileURL as PathToFileUrlWithOptions)(cleaned, {
      windows: platform === 'win32'
    }).href
  }

  // Deterministic fallback for runtimes without `pathToFileURL(..., { windows })`.
  if (platform === 'win32') {
    const slash = cleaned.replace(/\\/g, '/')
    if (slash.startsWith('//')) {
      const rest = slash.slice(2).replace(/\/{2,}/g, '/')
      const parts = rest.split('/')
      const host = (parts[0] ?? '').toLowerCase()
      const tail = parts.slice(1).map(encodeUrlPathSegment).join('/')
      return `file://${host}/${tail}`
    }
    const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(slash)
    if (driveMatch) {
      const drive = driveMatch[1]
      const tail = (driveMatch[2] ?? '/').split('/').map(encodeUrlPathSegment).join('/')
      return `file:///${drive}${tail}`
    }
  }

  const posixSlash = cleaned.replace(/\\/g, '/')
  const withLeading = posixSlash.startsWith('/') ? posixSlash : `/${posixSlash}`
  return `file://${withLeading.split('/').map(encodeUrlPathSegment).join('/')}`
}
