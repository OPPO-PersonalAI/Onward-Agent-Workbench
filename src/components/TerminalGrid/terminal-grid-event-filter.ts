/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure per-tab terminal event isolation helpers for `TerminalGrid`.
 *
 * Each mounted tab hosts its own `TerminalGrid` instance, while both
 * `onward:terminal-cwd-detected` (DOM window event) and
 * `window.electronAPI.git.onTerminalInfo` (Electron IPC channel) broadcast
 * globally across the renderer. Filtering by the tab's owned terminal IDs
 * prevents foreign terminals from polluting a tab's `terminalInfos` /
 * `oscDetectedCwds` maps and leaking mirror subscriptions after another tab
 * closes.
 */

export function shouldAcceptTabTerminalEvent(
  ownedTerminalIds: ReadonlyArray<string>,
  eventTerminalId: string | null | undefined
): boolean {
  if (!eventTerminalId) return false
  return ownedTerminalIds.includes(eventTerminalId)
}

export function buildDesiredMirrorSubscriptions(
  ownedTerminalIds: ReadonlyArray<string>,
  terminalInfos: Record<string, { cwd?: string | null } | undefined>,
  oscDetectedCwds: Record<string, string | undefined>,
  normalizeKey: (raw: string) => string | null
): Map<string, string> {
  const desired = new Map<string, string>()
  for (const terminalId of ownedTerminalIds) {
    const infoCwd = terminalInfos[terminalId]?.cwd
    if (infoCwd) {
      const key = normalizeKey(infoCwd)
      if (key && !desired.has(key)) desired.set(key, infoCwd)
    }
    const oscCwd = oscDetectedCwds[terminalId]
    if (oscCwd) {
      const key = normalizeKey(oscCwd)
      if (key && !desired.has(key)) desired.set(key, oscCwd)
    }
  }
  return desired
}

export interface CoveredTerminalBlurInput {
  focusedTerminalId: string | null | undefined
  ownedTerminalIds: ReadonlyArray<string>
  rearrangeActive: boolean
  globalOverlayActive: boolean
  hidden: boolean
}

/**
 * Decide whether a tab's `TerminalGrid` should blur the currently focused
 * `xterm-helper-textarea`.
 *
 * When a fullscreen subpage (`ProjectEditor`, `GitDiff`, `GitHistory`), task
 * rearrangement mask, or tab switch covers this tab's terminal cells, leaving
 * DOM focus on an invisible `xterm-helper-textarea` leaks keystrokes and keeps
 * xterm's WebGL cursor-blink rendering / uploading GPU buffers indefinitely.
 * Only blur when the focused terminal belongs to THIS tab so focus inside
 * Monaco, PromptInput, or another active tab is never disturbed.
 */
export function shouldBlurCoveredFocusedTerminal(input: CoveredTerminalBlurInput): boolean {
  if (!input.rearrangeActive && !input.globalOverlayActive && !input.hidden) {
    return false
  }
  if (!input.focusedTerminalId) return false
  return input.ownedTerminalIds.includes(input.focusedTerminalId)
}
