/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/terminal-header-overflow.test.mts
 *
 * Locks Option 2B narrow-pane TerminalGrid header overflow priority:
 *   0. expanded (wide pane)
 *   1. collapse CWD chip first
 *   2. shrink/truncate title + branch while keeping repo name 100% expanded
 *   3. shrink/truncate unusually long repo name before collapsing to icon
 *   4. collapse repo chip to 14px icon ONLY as a last resort on ultra-narrow panes
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  applyTerminalHeaderOverflow,
  TERMINAL_HEADER_OVERFLOW_CLASSES,
  TERMINAL_HEADER_SHRINK_FLOORS,
  type TerminalHeaderElementLike
} from '../../src/components/TerminalGrid/terminalHeaderOverflow.ts'

class MockHeaderEl implements TerminalHeaderElementLike {
  readonly classes = new Set<string>()
  readonly naturalWidth: number
  readonly classList = {
    add: (name: string) => {
      this.classes.add(name)
    },
    remove: (name: string) => {
      this.classes.delete(name)
    }
  }

  constructor(naturalWidth: number) {
    this.naturalWidth = naturalWidth
  }

  get offsetWidth(): number {
    return this.naturalWidth
  }
}

/**
 * Simulates CSS flexbox minimum total width inside `.terminal-grid-header-left`
 * for the current overflow classes, mirroring `TerminalGrid.css`:
 *   - fixed overhead (badge + 4 gaps): 44px
 *   - collapsed adaptive icon: 20px
 *   - shrinkable item minimum width: its CSS `min-width` floor
 */
function simulateOverflow(input: {
  availablePx: number
  title: MockHeaderEl | null
  branch: MockHeaderEl | null
  repo: MockHeaderEl | null
  cwd: MockHeaderEl | null
}): boolean {
  const FIXED_OVERHEAD = 44
  const ICON_WIDTH = 20

  const titleW = input.title
    ? (input.title.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle)
        ? Math.min(input.title.naturalWidth, TERMINAL_HEADER_SHRINK_FLOORS.titlePx)
        : input.title.naturalWidth)
    : 0
  const branchW = input.branch
    ? (input.branch.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch)
        ? Math.min(input.branch.naturalWidth, TERMINAL_HEADER_SHRINK_FLOORS.branchPx)
        : input.branch.naturalWidth)
    : 0
  const repoW = input.repo
    ? (input.repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)
        ? ICON_WIDTH
        : input.repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo)
          ? Math.min(input.repo.naturalWidth, TERMINAL_HEADER_SHRINK_FLOORS.repoPx)
          : input.repo.naturalWidth)
    : 0
  const cwdW = input.cwd
    ? (input.cwd.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive)
        ? ICON_WIDTH
        : input.cwd.naturalWidth)
    : 0

  return FIXED_OVERHEAD + titleW + branchW + repoW + cwdW > input.availablePx + 1
}

test('Option 2B: wide pane stays expanded with zero collapse/shrink classes', () => {
  const title = new MockHeaderEl(220)
  const branch = new MockHeaderEl(248)
  const repo = new MockHeaderEl(74)
  const cwd = new MockHeaderEl(240)

  const stage = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 900, title, branch, repo, cwd })
  })

  assert.equal(stage, 'expanded')
  assert.equal(cwd.classes.size, 0)
  assert.equal(title.classes.size, 0)
  assert.equal(branch.classes.size, 0)
  assert.equal(repo.classes.size, 0)
})

test('Option 2B: medium pane collapses CWD first while preserving full title, branch, and repo', () => {
  const title = new MockHeaderEl(220)
  const branch = new MockHeaderEl(248)
  const repo = new MockHeaderEl(74)
  const cwd = new MockHeaderEl(240)

  // Expanded = 44 + 220 + 248 + 74 + 240 = 826 > 650
  // CWD collapsed = 44 + 220 + 248 + 74 + 20 = 606 <= 650
  const stage = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 650, title, branch, repo, cwd })
  })

  assert.equal(stage, 'cwd-collapsed')
  assert.equal(cwd.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), true)
  assert.equal(title.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle), false)
  assert.equal(branch.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch), false)
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), false)
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo), false)
})

test('Option 2B: narrow 3x2 pane (~380-420px) keeps short, medium, and long repo names 100% expanded while shrinking title & branch', () => {
  // Reproduces the 3x2 layout with a 35-char shared branch in both title and branch chip
  for (const [label, repoWidth] of [
    ['apps', 38],
    ['frameworks', 74],
    ['my-long-repository', 116]
  ] as const) {
    const title = new MockHeaderEl(220)
    const branch = new MockHeaderEl(248)
    const repo = new MockHeaderEl(repoWidth)
    const cwd = new MockHeaderEl(240)

    const stage = applyTerminalHeaderOverflow({
      titleEl: title,
      branchEl: branch,
      repoEl: repo,
      cwdEl: cwd,
      isOverflowing: () => simulateOverflow({ availablePx: 380, title, branch, repo, cwd })
    })

    assert.equal(stage, 'title-and-branch-shrunk', `${label} must stay expanded at 380px`)
    assert.equal(cwd.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), true)
    assert.equal(title.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle), true)
    assert.equal(branch.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch), true)
    assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), false, `${label} must NOT collapse to icon`)
    assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo), false, `${label} must stay unclipped`)
  }
})

test('Option 2B: unusually long repo name truncates cleanly (stage 3) before collapsing to icon (stage 4)', () => {
  const title = new MockHeaderEl(220)
  const branch = new MockHeaderEl(248)
  const repo = new MockHeaderEl(240) // e.g. very-long-enterprise-repository-name
  const cwd = new MockHeaderEl(240)

  // At 380px: 44 + 48 + 60 + 240 + 20 = 412 > 380 -> enters Stage 3 (repo-shrunk: 44+48+60+64+20 = 236 <= 380)
  const stage3 = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 380, title, branch, repo, cwd })
  })
  assert.equal(stage3, 'repo-shrunk')
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo), true)
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), false)

  // At ultra-narrow 210px: even Stage 3 (236 > 210) overflows -> Stage 4 last-resort icon collapse
  const stage4 = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 210, title, branch, repo, cwd })
  })
  assert.equal(stage4, 'repo-collapsed')
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo), false)
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), true)

  // Expanding back to 1050px (total expanded = 992px) cleanly resets every class
  const restored = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 1050, title, branch, repo, cwd })
  })
  assert.equal(restored, 'expanded')
  assert.equal(cwd.classes.size, 0)
  assert.equal(title.classes.size, 0)
  assert.equal(branch.classes.size, 0)
  assert.equal(repo.classes.size, 0)
})

test('Option 2B: short titles/repos below min-width floor are not given shrink classes (no artificial stretching)', () => {
  const shortTitle = new MockHeaderEl(40) // e.g. "Task 1" <= 48px floor
  const longBranch = new MockHeaderEl(248)
  const shortRepo = new MockHeaderEl(38) // e.g. "apps" <= 64px floor
  const cwd = new MockHeaderEl(240)

  const stageAt360 = applyTerminalHeaderOverflow({
    titleEl: shortTitle,
    branchEl: longBranch,
    repoEl: shortRepo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 360, title: shortTitle, branch: longBranch, repo: shortRepo, cwd })
  })
  assert.equal(stageAt360, 'title-and-branch-shrunk')
  assert.equal(shortTitle.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle), false)
  assert.equal(longBranch.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch), true)
  assert.equal(shortRepo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), false)

  // Ultra-narrow (190px): shortRepo skips Stage 3 (cannot shrink below 38px) and goes cleanly to Stage 4 icon collapse
  const stageAt190 = applyTerminalHeaderOverflow({
    titleEl: shortTitle,
    branchEl: longBranch,
    repoEl: shortRepo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 190, title: shortTitle, branch: longBranch, repo: shortRepo, cwd })
  })
  assert.equal(stageAt190, 'repo-collapsed')
  assert.equal(shortRepo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo), false)
  assert.equal(shortRepo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), true)
})

test('Option 2B: handles non-git panes (no branch/repo) and inline-edit mode (no titleEl) cleanly', () => {
  const title = new MockHeaderEl(220)
  const cwd = new MockHeaderEl(240)

  const nonGitStage = applyTerminalHeaderOverflow({
    titleEl: title,
    branchEl: null,
    repoEl: null,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 200, title, branch: null, repo: null, cwd })
  })
  assert.equal(nonGitStage, 'title-and-branch-shrunk')
  assert.equal(cwd.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), true)
  assert.equal(title.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle), true)

  const branch = new MockHeaderEl(248)
  const repo = new MockHeaderEl(74)
  const editingStage = applyTerminalHeaderOverflow({
    titleEl: null,
    branchEl: branch,
    repoEl: repo,
    cwdEl: cwd,
    isOverflowing: () => simulateOverflow({ availablePx: 300, title: null, branch, repo, cwd })
  })
  assert.equal(editingStage, 'title-and-branch-shrunk')
  assert.equal(branch.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch), true)
  assert.equal(repo.classes.has(TERMINAL_HEADER_OVERFLOW_CLASSES.collapseAdaptive), false)
})

test('Option 2B: TerminalGrid.css defines matching ellipsis and shrink rules for title, branch, and repo', () => {
  const cssPath = fileURLToPath(new URL('../../src/components/TerminalGrid/TerminalGrid.css', import.meta.url))
  const css = readFileSync(cssPath, 'utf8')
  assert.match(css, /\.terminal-grid-title\s*\{[^}]*text-overflow:\s*ellipsis/s)
  assert.match(
    css,
    new RegExp(`\\.terminal-grid-title\\.${TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkTitle}\\s*\\{[^}]*min-width:\\s*${TERMINAL_HEADER_SHRINK_FLOORS.titlePx}px`, 's')
  )
  assert.match(
    css,
    new RegExp(`\\.terminal-grid-branch\\.${TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkBranch}\\s*\\{[^}]*min-width:\\s*${TERMINAL_HEADER_SHRINK_FLOORS.branchPx}px`, 's')
  )
  assert.match(
    css,
    new RegExp(`\\.terminal-grid-adaptive-repo\\.${TERMINAL_HEADER_OVERFLOW_CLASSES.shrinkRepo}\\s*\\{[^}]*min-width:\\s*${TERMINAL_HEADER_SHRINK_FLOORS.repoPx}px`, 's')
  )
})
