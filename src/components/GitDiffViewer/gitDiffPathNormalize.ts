/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

function collapseSlashesPreservingUnc(value: string): string {
  let normalized = value.replace(/\\/g, '/')
  // Extended-length Windows prefixes: //?/UNC/server/share/... -> //server/share/...
  // and //?/C:/... -> C:/...
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    normalized = `//${normalized.slice('//?/UNC/'.length)}`
  } else if (/^\/\/\?\/[A-Za-z]:(?:\/|$)/.test(normalized)) {
    normalized = normalized.slice('//?/'.length)
  }
  const hasUncPrefix = /^\/\/(?!\/)/.test(normalized)
  const collapsed = normalized.replace(/\/{2,}/g, '/')
  return hasUncPrefix ? `/${collapsed}` : collapsed
}

export function normalizeInvalidationPath(value: string, platform?: string): string {
  let normalized = collapseSlashesPreservingUnc(value)
  if (normalized.startsWith('/private/')) normalized = normalized.slice('/private'.length)
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function normalizeComparableGitPath(value: string, platform?: string): string {
  const normalized = collapseSlashesPreservingUnc(value).replace(/\/+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}
