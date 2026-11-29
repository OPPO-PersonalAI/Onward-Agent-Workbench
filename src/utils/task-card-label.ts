/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Label model for one Task card in the Prompt sender's Task selector. The
 * bottom dock renders it on two lines: the slot position (the same number the
 * Task focus shortcut uses) and the Task's own name. A Task without a custom
 * name has `name === null`; the caller shows a localized placeholder.
 */
export interface TaskCardLabel {
  /** 1-based slot position. */
  position: number
  /** Trimmed custom name, or null when the Task has none. */
  name: string | null
  /** Full display title for tooltips and accessible names. */
  title: string
}

export function getTaskCardLabel(
  terminal: { title?: string | null; customName?: string | null },
  index: number
): TaskCardLabel {
  const position = Math.max(0, Math.floor(index)) + 1
  const name = terminal.customName?.trim() || null
  const title = terminal.title?.trim() || `Task ${position}`
  return { position, name, title }
}

/**
 * Resolve the Git branch text to show in a Task row's branch badge.
 * Returns null when the branch is absent or when it already matches the
 * Task's visible custom name (e.g. auto-follow named the Task "main" on
 * branch "main"), avoiding duplicate labels and freeing horizontal space
 * for the working directory path.
 */
export function resolveTaskBranchBadge(
  taskName: string | null | undefined,
  branch: string | null | undefined
): string | null {
  const trimmedBranch = typeof branch === 'string' ? branch.trim() : ''
  if (!trimmedBranch) return null
  const trimmedName = typeof taskName === 'string' ? taskName.trim() : ''
  if (trimmedName && trimmedName === trimmedBranch) return null
  return trimmedBranch
}

/**
 * Compact a terminal working directory path for display in narrow UI slots
 * (such as the wide detail tier of the bottom-dock vertical Task list).
 * Collapses standard macOS (`/Users/<user>`), Linux (`/home/<user>`), and
 * Windows (`<Drive>:\Users\<user>`) home prefixes to `~` while preserving
 * the rest of the path.
 */
export function formatCompactTaskCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== 'string') return null
  const trimmed = cwd.trim()
  if (!trimmed) return null
  // Collapse POSIX home directories (/Users/<name> or /home/<name>).
  const posixHome = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(trimmed)
  if (posixHome) {
    const rest = posixHome[1] ? posixHome[1].replace(/\/+$/, '') : ''
    return rest ? `~${rest}` : '~'
  }
  // Collapse Windows user profile directories (C:\Users\<name> or C:/Users/<name>).
  const winHome = /^[A-Za-z]:[\\/]Users[\\/][^\\/]+([\\/].*)?$/.exec(trimmed)
  if (winHome) {
    const rest = winHome[1]
      ? winHome[1].replace(/\\/g, '/').replace(/\/+$/, '')
      : ''
    return rest ? `~${rest}` : '~'
  }
  // Strip trailing slash on non-root paths while preserving bare roots like `/` or `C:\`.
  if (trimmed.length > 1 && !/^[A-Za-z]:[\\/]$/.test(trimmed)) {
    return trimmed.replace(/[\\/]+$/, '')
  }
  return trimmed
}
