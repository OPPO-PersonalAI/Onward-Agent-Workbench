#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cross-platform Idle CPU Eval Suite (ICE-01..07).
 *
 * Guards against steady-state idle CPU and git-spawn regressions across major
 * refactors by driving the real packaged app over CDP, sampling OS process-tree
 * cputime deltas (POSIX `ps` / Windows `Win32_Process`), and correlating with
 * the app's NDJSON perf trace across five real-world scenarios:
 *   - S1 (ICE-02): Multi-tab idle baseline with a 1,500-loose-ref git repo (0 CLI status spawns)
 *   - S2 (ICE-03): Leave large repo (`cd`) + close tab -> zero leaked refCounts & zero residual recomputes
 *   - S3 (ICE-04): Project Editor open (Markdown preview + JSON + file watching) idle
 *   - S4 (ICE-05): Window blurred & hidden -> 0 background recomputes, 0 CLI status spawns & <= 1% total CPU
 *   - S5 (ICE-07): N=5 consecutive tracked-file edits (`clean <-> modified`) -> 5/5 converged, 0 CLI status spawns, ts-fast >= 5
 *
 * Budgets (user-approved 5A strict tier, 2026-11-30):
 *   - Visible idle (S1/S2/S3): total <= 3.0%, main <= 2.0%, renderer <= 1.5%, utility <= 1.0% (S1 also cliStatusSpawnCount === 0)
 *   - Hidden idle (S4):        total <= 1.0%, recomputeCount === 0, cliStatusSpawnCount === 0
 *   - Tracked edits (S5):      N=5 consecutive clean <-> modified cycles, 5/5 converged, totalCliStatusSpawns === 0, tsFastCount >= 5
 *   - Timing aggregation:      10 s measurement window, N=3 trials, pass if >= 1 trial meets budget
 *
 * Usage:
 *   APP_BIN=<path> node test/autotest/test-idle-cpu-eval-cdp.mjs [--baseline <prev.json>]
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import {
  IDLE_CPU_BUDGETS,
  computeBaselineDiff,
  evaluateTrackedEditZeroSpawnGate,
  evaluateVisibleIdleTrial,
  evaluateZeroSpawnIdleGate,
  formatBaselineDiffTable,
  normalizeComparePath,
  statsOf,
  summarizeTraceWindow
} from './idle-cpu-eval-helpers.mjs'

const execFileAsync = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------- User-approved Eval Constants (5A strict tier) ----------------
const IDLE_WINDOW_MS = 10_000
const IDLE_TRIALS_MAX = 3
const LARGE_REPO_LOOSE_REFS_COUNT = 1500
const SUBSCRIPTION_GRACE_WAIT_MS = 45_000
const S5_TRACKED_EDIT_TRIALS = 5
const S5_TRANSITION_TIMEOUT_MS = 8_000
const REPO_EDITOR_README_BASELINE =
  '# Editor Idle Eval Fixture\n\n```mermaid\nflowchart LR\n  A[Idle] --> B[Quiet]\n```\n\nInline math: $E = mc^2$.\n'

const APP_BIN = process.env.APP_BIN || ''
const APP_NAME = process.env.APP_NAME || basename(APP_BIN).replace(/\.exe$/i, '')
const RESULT_PATH = process.env.RESULT_PATH || 'traces/analysis/idle-cpu-eval-autotest.json'

function parseCliArg(flag) {
  const idx = process.argv.indexOf(flag)
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  return ''
}

const BASELINE_PATH = parseCliArg('--baseline') || process.env.BASELINE_PATH || ''

if (!APP_BIN || !existsSync(APP_BIN)) {
  console.error(`ERROR: APP_BIN not found or unset: ${APP_BIN}`)
  process.exit(1)
}

const results = []
function record(name, ok, detail = {}) {
  results.push({ name, ok, detail })
  console.log(`[AutoTest] ${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 9352
      srv.close(() => resolve(port))
    })
  })
}

function canonicalRealPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

// ---------------- Isolated Git Fixtures (cross-platform LF-pinned) ----------------

function initGitRepo(dir, extraLooseRefs = 0) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Onward Eval',
    GIT_AUTHOR_EMAIL: 'eval@example.invalid',
    GIT_COMMITTER_NAME: 'Onward Eval',
    GIT_COMMITTER_EMAIL: 'eval@example.invalid'
  }
  const runGit = (args) =>
    execFileSync('git', args, { cwd: dir, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim()

  runGit(['init'])
  // Pin line endings locally so Windows contributors' global core.autocrlf never dirties fixtures.
  runGit(['config', 'core.autocrlf', 'false'])
  runGit(['config', 'core.safecrlf', 'false'])
  runGit(['config', 'user.name', 'Onward Eval'])
  runGit(['config', 'user.email', 'eval@example.invalid'])
  runGit(['add', '-A'])
  runGit(['commit', '-m', 'init idle cpu eval fixture'])

  if (extraLooseRefs > 0) {
    const headOid = runGit(['rev-parse', 'HEAD'])
    const tagsDir = join(dir, '.git', 'refs', 'tags')
    mkdirSync(tagsDir, { recursive: true })
    const body = `${headOid}\n`
    for (let i = 1; i <= extraLooseRefs; i += 1) {
      writeFileSync(join(tagsDir, `eval-ref-${String(i).padStart(4, '0')}`), body, 'utf8')
    }
  }
}

// ---------------- Cross-platform OS CPU sampler (scoped to child.pid tree) ----------------

function parseCpuTime(text) {
  const match = text.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/)
  if (!match) return 0
  const days = Number(match[1] || 0)
  const hours = Number(match[2] || 0)
  return ((days * 24 + hours) * 60 + Number(match[3])) * 60 + Number(match[4])
}

async function collectPosixRows() {
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,cputime=,command='], {
    maxBuffer: 16 * 1024 * 1024
  })
  const rows = []
  for (const line of stdout.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
    if (!match) continue
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuSec: parseCpuTime(match[3]),
      command: match[4]
    })
  }
  return rows
}

async function collectWindowsRows() {
  const script = [
    '$ErrorActionPreference = "Stop";',
    '$rows = Get-CimInstance Win32_Process | ForEach-Object {',
    '  [pscustomobject]@{',
    '    pid = [int]$_.ProcessId;',
    '    ppid = [int]$_.ParentProcessId;',
    '    cpuSec = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000000;',
    '    command = [string]$_.CommandLine',
    '  }',
    '} | ConvertTo-Json -Compress;',
    'if ($rows) { $rows } else { "[]" }'
  ].join(' ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    maxBuffer: 16 * 1024 * 1024
  })
  const raw = stdout.trim() ? JSON.parse(stdout) : []
  return Array.isArray(raw) ? raw : [raw]
}

async function collectTreeCpuSnapshot(rootPid) {
  const all = process.platform === 'win32' ? await collectWindowsRows() : await collectPosixRows()
  const byPid = new Map(all.map((row) => [row.pid, row]))
  const tree = all.filter((row) => {
    let cur = row
    const seen = new Set()
    while (cur) {
      if (cur.pid === rootPid) return true
      if (!cur.ppid || seen.has(cur.ppid)) return false
      seen.add(cur.ppid)
      cur = byPid.get(cur.ppid)
    }
    return false
  })
  return tree.map((row) => {
    let role = 'other'
    if (row.pid === rootPid) role = 'main'
    else if (/--type=renderer/.test(row.command)) role = 'renderer'
    else if (/--type=utility/.test(row.command)) role = 'utility'
    else if (/--type=gpu-process/.test(row.command)) role = 'gpu'
    return { pid: row.pid, cpuSec: row.cpuSec, role }
  })
}

async function sampleIdleWindow(rootPid, durationMs, intervalMs = 1000) {
  const startUs = Date.now() * 1000
  const samples = []
  let prev = await collectTreeCpuSnapshot(rootPid)
  let prevAt = Date.now()
  const deadline = prevAt + durationMs

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    await sleep(Math.min(intervalMs, Math.max(200, remaining)))
    const now = Date.now()
    const cur = await collectTreeCpuSnapshot(rootPid)
    const wallSec = Math.max(0.05, (now - prevAt) / 1000)
    const prevMap = new Map(prev.map((row) => [row.pid, row]))
    const pctByRole = { main: 0, renderer: 0, utility: 0, gpu: 0, other: 0, total: 0 }
    for (const row of cur) {
      const p = prevMap.get(row.pid)
      if (!p) continue
      const pct = Math.max(0, ((row.cpuSec - p.cpuSec) / wallSec) * 100)
      pctByRole[row.role] += pct
      pctByRole.total += pct
    }
    samples.push({
      main: Number(pctByRole.main.toFixed(1)),
      renderer: Number(pctByRole.renderer.toFixed(1)),
      utility: Number(pctByRole.utility.toFixed(1)),
      gpu: Number(pctByRole.gpu.toFixed(1)),
      total: Number(pctByRole.total.toFixed(1))
    })
    prev = cur
    prevAt = now
  }

  const endUs = Date.now() * 1000
  return {
    startUs,
    endUs,
    wallMs: Math.round((endUs - startUs) / 1000),
    sampleCount: samples.length,
    cpu: {
      main: statsOf(samples.map((s) => s.main)),
      renderer: statsOf(samples.map((s) => s.renderer)),
      utility: statsOf(samples.map((s) => s.utility)),
      gpu: statsOf(samples.map((s) => s.gpu)),
      total: statsOf(samples.map((s) => s.total))
    }
  }
}

function readTraceEvents(userDataDir) {
  const traceDir = join(userDataDir, 'traces')
  if (!existsSync(traceDir)) return []
  const files = readdirSync(traceDir).filter((f) => f.endsWith('.jsonl')).sort()
  const events = []
  for (const file of files) {
    const lines = readFileSync(join(traceDir, file), 'utf8').split('\n')
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed))
      } catch {
        // tolerate trailing partial line
      }
    }
  }
  return events
}

// ---------------- CDP Client ----------------

async function fetchJson(url, timeoutMs = 3000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function createCdp(port) {
  const deadline = Date.now() + 90_000
  let page = null
  while (Date.now() < deadline && !page) {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${port}/json`)
      page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null
    } catch {
      // booting
    }
    if (!page) await sleep(350)
  }
  if (!page) throw new Error(`No CDP page target on port ${port}`)

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })

  let nextId = 0
  const pending = new Map()
  const runtimeErrors = []
  const isIgnorable = (msg) => {
    const norm = String(msg || '').trim().toLowerCase()
    return (
      norm.includes('resizeobserver loop completed with undelivered notifications') ||
      norm === 'canceled' ||
      norm === 'canceled: canceled' ||
      norm === 'error: canceled'
    )
  }

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
    if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails
      const desc = String(
        details?.exception?.description || details?.exception?.value || details?.text || 'Runtime.exceptionThrown'
      )
      if (!isIgnorable(desc)) runtimeErrors.push(desc.slice(0, 300))
      return
    }
    if (msg.id === undefined) return
    const waiter = pending.get(msg.id)
    if (!waiter) return
    pending.delete(msg.id)
    if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else waiter.resolve(msg.result)
  })

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

  await send('Runtime.enable')
  await send('Page.enable')

  return {
    send,
    runtimeErrors,
    async evaluate(expression) {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      })
      if (res.exceptionDetails) {
        const desc =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'CDP evaluation error'
        throw new Error(desc)
      }
      return res.result?.value
    },
    close() {
      try { ws.close() } catch { /* ignore */ }
    }
  }
}

async function waitEval(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.evaluate(expression)
      if (last) return last
    } catch {
      // retry until ready
    }
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`)
}

function refCountFor(table, targetPath) {
  if (!table) return 0
  const target = normalizeComparePath(canonicalRealPath(targetPath))
  for (const [k, v] of Object.entries(table)) {
    if (normalizeComparePath(k) === target) return v
  }
  return 0
}

async function inspectMirror(cdp) {
  return cdp.evaluate('window.electronAPI.debug.gitStateMirrorDebugInspect()')
}

async function waitForMirrorStatus(cdp, cwd, expectedStatus, timeoutMs = S5_TRANSITION_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const status = await cdp.evaluate(
        `(async () => {
          const snap = await window.electronAPI.git.getMirror(${JSON.stringify(cwd)})
          return snap && typeof snap === 'object' ? (snap.status ?? null) : null
        })()`
      )
      if (status === expectedStatus) return true
    } catch {
      // retry until mirror settles
    }
    await sleep(80)
  }
  return false
}

async function driveTerminalCwd(cdp, terminalId, targetDir) {
  const cdCmd = `cd "${targetDir}"\r`
  await cdp.evaluate(`(() => {
    window.electronAPI.terminal.write(${JSON.stringify(terminalId)}, ${JSON.stringify(cdCmd)})
    window.dispatchEvent(new CustomEvent('onward:terminal-cwd-detected', {
      detail: { terminalId: ${JSON.stringify(terminalId)}, cwd: ${JSON.stringify(targetDir)} }
    }))
    window.electronAPI.git.pushCwd(${JSON.stringify(terminalId)}, ${JSON.stringify(targetDir)})
    return true
  })()`)
}

async function runIdleScenarioTrials(label, rootPid, userDataDir, evaluateFn) {
  const trials = []
  let chosen = null
  for (let t = 1; t <= IDLE_TRIALS_MAX; t += 1) {
    const win = await sampleIdleWindow(rootPid, IDLE_WINDOW_MS, 1000)
    // Allow brief settle for synchronous NDJSON writes.
    await sleep(250)
    const events = readTraceEvents(userDataDir)
    const trace = summarizeTraceWindow(events, win.startUs, win.endUs)
    const verdict = evaluateFn(win.cpu, trace)
    const entry = {
      trial: t,
      wallMs: win.wallMs,
      sampleCount: win.sampleCount,
      cpu: win.cpu,
      trace,
      ok: verdict.ok,
      checks: verdict.checks
    }
    trials.push(entry)
    console.log(
      `[ICE phase] ${label} trial=${t}/${IDLE_TRIALS_MAX} ok=${verdict.ok} ` +
      `total=${win.cpu.total.avg}% main=${win.cpu.main.avg}% renderer=${win.cpu.renderer.avg}% ` +
      `utility=${win.cpu.utility.avg}% recomputes=${trace.recomputeCount} ` +
      `cliSpawns=${trace.cliStatusSpawnCount} tsFast=${trace.tsFastStatusCount} ` +
      `statGateSkip=${trace.statGateSkipCount} fileWatchReads=${trace.fileWatchReadCount}`
    )
    if (verdict.ok) {
      chosen = entry
      break
    }
  }
  if (!chosen) chosen = trials[trials.length - 1]
  return { ok: trials.some((t) => t.ok), chosen, trials }
}

function killAppTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    // ignore
  }
}

async function main() {
  const cdpPort = Number(process.env.CDP_PORT || '0') || await getFreePort()
  const userDataDir = process.env.USER_DATA_DIR || mkdtempSync(join(tmpdir(), 'onward-ice-userdata-'))
  const workRoot = process.env.WORK_DIR || mkdtempSync(join(tmpdir(), 'onward-ice-work-'))
  const ownsUserData = !process.env.USER_DATA_DIR
  const ownsWorkRoot = !process.env.WORK_DIR

  const repoLarge = join(workRoot, 'repo-large-refs')
  const repoEditor = join(workRoot, 'repo-editor')
  const repoClosable = join(workRoot, 'repo-closable')
  const neutralDir = join(workRoot, 'neutral-dir')

  mkdirSync(repoLarge, { recursive: true })
  mkdirSync(repoEditor, { recursive: true })
  mkdirSync(repoClosable, { recursive: true })
  mkdirSync(neutralDir, { recursive: true })

  writeFileSync(join(repoLarge, 'README.md'), '# Large Loose Refs Fixture\n\nBaseline document.\n', 'utf8')
  writeFileSync(join(repoEditor, 'README.md'), REPO_EDITOR_README_BASELINE, 'utf8')
  writeFileSync(
    join(repoEditor, 'sample.json'),
    JSON.stringify({ service: 'idle-cpu-eval', items: [1, 2, 3], nested: { ok: true } }),
    'utf8'
  )
  writeFileSync(join(repoClosable, 'README.md'), '# Closable Tab Repo Fixture\n', 'utf8')
  writeFileSync(join(neutralDir, 'notes.txt'), 'Non-git neutral working directory.\n', 'utf8')

  initGitRepo(repoLarge, LARGE_REPO_LOOSE_REFS_COUNT)
  initGitRepo(repoEditor, 0)
  initGitRepo(repoClosable, 0)

  const repoLargeReal = canonicalRealPath(repoLarge)
  const repoEditorReal = canonicalRealPath(repoEditor)
  const repoClosableReal = canonicalRealPath(repoClosable)
  const neutralDirReal = canonicalRealPath(neutralDir)

  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    platform: process.platform,
    arch: process.arch,
    appName: APP_NAME,
    budgets: IDLE_CPU_BUDGETS,
    config: {
      idleWindowMs: IDLE_WINDOW_MS,
      trialsMax: IDLE_TRIALS_MAX,
      largeRepoLooseRefs: LARGE_REPO_LOOSE_REFS_COUNT,
      s5TrackedEditTrials: S5_TRACKED_EDIT_TRIALS
    },
    scenarios: {},
    baselineDiff: null,
    assertions: []
  }

  let child = null
  let cdp = null

  try {
    const spawnEnv = {
      ...process.env,
      ONWARD_USER_DATA_DIR: userDataDir,
      ONWARD_AUTOTEST: '1',
      ONWARD_AUTOTEST_SUITE: 'idle-cpu-eval-cdp',
      ONWARD_AUTOTEST_CWD: repoLargeReal,
      ONWARD_AUTOTEST_SKIP_CONSENT: '1'
    }
    // Keep ONWARD_PERF_TRACE unset so the always-on production diagnostic trace
    // store captures main/worker events without enabling opt-in 60/120Hz rAF
    // renderer perf-monitor loops (observer effect).
    delete spawnEnv.ONWARD_PERF_TRACE
    delete spawnEnv.ONWARD_REPO_ROOT
    delete spawnEnv.ONWARD_AUTOTEST_EXIT

    child = spawn(
      APP_BIN,
      [`--remote-debugging-port=${cdpPort}`],
      {
        env: spawnEnv,
        stdio: ['ignore', 'ignore', 'ignore']
      }
    )
    const childPid = child.pid
    console.log(`[ICE] Spawned isolated app PID=${childPid} on CDP port ${cdpPort}`)

    cdp = await createCdp(cdpPort)
    await waitEval(
      cdp,
      'Boolean(window.__onwardAppDebug && window.__onwardProjectEditorDebug && window.electronAPI?.debug?.gitStateMirrorDebugInspect)',
      60_000,
      'debug apis'
    )

    // Ensure main window starts visible and focused for S1..S3.
    await cdp.evaluate('window.electronAPI.debug.focusWindow()')

    // Build 3 Tabs: Tab 0 -> repoLarge (1,500 loose refs), Tab 1 -> repoEditor, Tab 2 -> repoClosable.
    for (let i = 0; i < 2; i += 1) {
      const before = await cdp.evaluate('window.__onwardAppDebug.getTabIds().length')
      await cdp.evaluate('window.__onwardAppDebug.createTab()')
      await waitEval(cdp, `window.__onwardAppDebug.getTabIds().length === ${before + 1}`, 15_000, `tab ${i + 2}`)
    }
    const tabIds = await cdp.evaluate('window.__onwardAppDebug.getTabIds()')
    const tabDirs = [repoLargeReal, repoEditorReal, repoClosableReal]
    const tabTerminalIds = []

    for (let ti = 0; ti < 3; ti += 1) {
      const tabId = tabIds[ti]
      await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(tabId)})`)
      await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(tabId)}`, 10_000, `switch tab ${ti}`)
      const termId = await waitEval(
        cdp,
        `(() => {
          const prefix = ${JSON.stringify(`terminal-${tabId}-`)}
          const el = Array.from(document.querySelectorAll('[data-terminal-id]'))
            .find((node) => (node.dataset.terminalId || '').startsWith(prefix))
          return el ? el.dataset.terminalId : null
        })()`,
        20_000,
        `terminal in tab ${ti}`
      )
      tabTerminalIds.push(termId)
      await driveTerminalCwd(cdp, termId, tabDirs[ti])
    }

    // Switch back to Tab 0 (1,500 loose-ref repo focused) and wait for all 3 repos to attach.
    await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(tabIds[0])})`)
    await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(tabIds[0])}`, 10_000, 'return to tab 0')
    const topoInspect = await waitEval(
      cdp,
      `(async () => {
        const st = await window.electronAPI.debug.gitStateMirrorDebugInspect()
        if (!st || !st.success || !st.refCounts) return null
        const keys = Object.keys(st.refCounts).map((k) => k.replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase())
        const need = ${JSON.stringify([repoLargeReal, repoEditorReal, repoClosableReal].map((p) => normalizeComparePath(p)))}
        return need.every((n) => keys.includes(n)) ? st : null
      })()`,
      25_000,
      'all 3 repos attached to mirror'
    )

    record('ICE-01-fixtures-and-topology-ready', Boolean(topoInspect && tabIds.length === 3), {
      tabCount: tabIds.length,
      largeRepoLooseRefs: LARGE_REPO_LOOSE_REFS_COUNT,
      refCounts: topoInspect?.refCounts ?? null,
      windowState: topoInspect?.windowState ?? null
    })

    // Settle ~6s so initial attach + 3 active heartbeats transition into healthy-watcher idle decay
    // and large-ref refsDigest cache mode.
    await sleep(6000)

    // ---------------- S1: Multi-tab + 1,500-loose-ref repo idle baseline ----------------
    const s1 = await runIdleScenarioTrials('S1-large-refs-idle', childPid, userDataDir, (cpu, trace) => {
      const gate = evaluateZeroSpawnIdleGate(cpu, trace, 'visible')
      // In steady state, the 1,500-loose-ref repo should NOT be rescanning refsDigest every tick
      // (at most 1 fallback TTL recompute inside a 10 s window).
      const refsOk = trace.refsDigestRecomputeCount <= 1
      return { ok: gate.ok && refsOk, checks: { ...gate.checks, refsOk } }
    })
    report.scenarios.s1LargeRefsIdle = {
      ok: s1.ok,
      cpu: s1.chosen.cpu,
      trace: s1.chosen.trace,
      trials: s1.trials
    }
    record('ICE-02-s1-large-refs-multi-tab-idle', s1.ok, {
      chosenTrial: s1.chosen.trial,
      cpu: s1.chosen.cpu,
      recomputeCount: s1.chosen.trace.recomputeCount,
      cliStatusSpawnCount: s1.chosen.trace.cliStatusSpawnCount,
      tsFastStatusCount: s1.chosen.trace.tsFastStatusCount,
      statGateSkipCount: s1.chosen.trace.statGateSkipCount,
      fallbackReasons: s1.chosen.trace.fallbackReasons,
      refsDigestRecomputeCount: s1.chosen.trace.refsDigestRecomputeCount,
      repoMetaPopulatedCount: s1.chosen.trace.repoMetaPopulatedCount,
      checks: s1.chosen.checks
    })

    // ---------------- S2: Leave large repo (`cd`) + close Tab 2 -> zero leak ----------------
    // Move Tab 0 terminal out of repoLarge into non-git neutralDir AND close Tab 2 (repoClosable).
    await driveTerminalCwd(cdp, tabTerminalIds[0], neutralDirReal)
    const closedTab2 = await cdp.evaluate(
      `window.__onwardAppDebug.closeTabByIdForAutotest(${JSON.stringify(tabIds[2])})`
    )
    await waitEval(cdp, 'window.__onwardAppDebug.getTabIds().length === 2', 10_000, 'tab 2 closed')

    // Wait for Tab 2 immediate unmount release AND Tab 0's 30 s grace-period release.
    const leakDeadline = Date.now() + SUBSCRIPTION_GRACE_WAIT_MS
    let postLeaveInspect = null
    let largeCount = -1
    let closableCount = -1
    let largeInternal = -1
    let closableInternal = -1
    while (Date.now() < leakDeadline) {
      postLeaveInspect = await inspectMirror(cdp)
      largeCount = refCountFor(postLeaveInspect?.refCounts, repoLargeReal)
      closableCount = refCountFor(postLeaveInspect?.refCounts, repoClosableReal)
      largeInternal = refCountFor(postLeaveInspect?.internalRefCounts, repoLargeReal)
      closableInternal = refCountFor(postLeaveInspect?.internalRefCounts, repoClosableReal)
      if (largeCount === 0 && closableCount === 0 && largeInternal === 0 && closableInternal === 0) {
        break
      }
      await sleep(1000)
    }

    // Brief settle so watcher detach / PTY teardown finishes before the idle window.
    await sleep(2000)

    const s2 = await runIdleScenarioTrials('S2-leave-and-close-tab-idle', childPid, userDataDir, (cpu, trace) => {
      const cpuEval = evaluateVisibleIdleTrial(cpu)
      const largeRecomputes = trace.recomputeByRepo[normalizeComparePath(repoLargeReal)] || 0
      const closableRecomputes = trace.recomputeByRepo[normalizeComparePath(repoClosableReal)] || 0
      const zeroLeakedRecomputes = largeRecomputes === 0 && closableRecomputes === 0
      const zeroLeakedRefs =
        largeCount === 0 && closableCount === 0 && largeInternal === 0 && closableInternal === 0
      return {
        ok: cpuEval.ok && zeroLeakedRecomputes && zeroLeakedRefs && Boolean(closedTab2),
        checks: {
          ...cpuEval.checks,
          zeroLeakedRefs,
          zeroLeakedRecomputes,
          largeRecomputes,
          closableRecomputes
        }
      }
    })
    report.scenarios.s2LeaveAndCloseTabIdle = {
      ok: s2.ok,
      cpu: s2.chosen.cpu,
      trace: s2.chosen.trace,
      refCountsAfterRelease: postLeaveInspect?.refCounts ?? null,
      internalRefCountsAfterRelease: postLeaveInspect?.internalRefCounts ?? null,
      trials: s2.trials
    }
    record('ICE-03-s2-leave-and-close-tab-zero-leak', s2.ok, {
      closedTab2,
      largeCount,
      closableCount,
      largeInternal,
      closableInternal,
      cpu: s2.chosen.cpu,
      checks: s2.chosen.checks
    })

    // ---------------- S3: Project Editor open (Markdown preview + JSON + FileWatch) idle ----------------
    await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(tabIds[1])})`)
    await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(tabIds[1])}`, 10_000, 'switch to tab 1')
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(tabTerminalIds[1])}, repoRoot: ${JSON.stringify(repoEditorReal)}, filePath: 'README.md' }
    }))`)
    await waitEval(
      cdp,
      `Boolean(window.__onwardProjectEditorDebug?.isOpen?.()) && window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'README.md'`,
      15_000,
      'project editor open README.md'
    )
    await cdp.evaluate(`(() => {
      window.__onwardProjectEditorDebug?.setMarkdownPreviewVisible?.(true)
      window.__onwardProjectEditorDebug?.setMarkdownEditorVisible?.(true)
      return true
    })()`)
    // Also visit sample.json then return to README.md to exercise file-watch switching.
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(tabTerminalIds[1])}, repoRoot: ${JSON.stringify(repoEditorReal)}, filePath: 'sample.json' }
    }))`)
    await waitEval(
      cdp,
      `window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'sample.json'`,
      10_000,
      'project editor open sample.json'
    )
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(tabTerminalIds[1])}, repoRoot: ${JSON.stringify(repoEditorReal)}, filePath: 'README.md' }
    }))`)
    await waitEval(
      cdp,
      `window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'README.md' && !window.__onwardProjectEditorDebug?.isMarkdownRenderPending?.()`,
      15_000,
      'project editor settled on README.md'
    )
    await sleep(3000)

    const s3AnimAudit = await cdp.evaluate(`(() => {
      const phase = window.__onwardProjectEditorDebug?.getPreviewRestorePhase?.() ?? null
      const activeEl = document.activeElement
      const coveredTerminalFocused = Boolean(activeEl?.classList?.contains('xterm-helper-textarea'))
      const running = document.getAnimations({ subtree: true })
        .filter((a) => a.playState === 'running')
        .map((a) => {
          const el = a.effect?.target instanceof Element ? a.effect.target : null
          const timing = a.effect?.getTiming?.() ?? {}
          return {
            name: a.animationName || a.constructor?.name || 'unknown',
            tag: el?.tagName || null,
            className: el ? String(el.className || '').slice(0, 80) : '',
            iterations: timing.iterations ?? null,
            duration: timing.duration ?? null
          }
        })
      return { phase, coveredTerminalFocused, runningCount: running.length, running: running.slice(0, 15) }
    })()`).catch(() => null)
    console.log('[ICE phase] S3-animation-audit', JSON.stringify(s3AnimAudit))

    // Release Monaco's blinking edit caret after auditing covered-terminal blur so
    // Split view + Markdown preview + FileWatch remain mounted and active while
    // isolating idle CPU from Chromium's 2Hz blinking-cursor compositor cost.
    await cdp.evaluate(`(() => {
      const el = document.activeElement
      if (el && el !== document.body && typeof el.blur === 'function') {
        el.blur()
      }
      return true
    })()`).catch(() => false)
    await sleep(1500)

    const s3 = await runIdleScenarioTrials('S3-project-editor-file-watch-idle', childPid, userDataDir, (cpu, trace) => {
      const cpuEval = evaluateVisibleIdleTrial(cpu)
      const zeroUnnecessaryReads = trace.fileWatchReadCount === 0
      const coveredTerminalBlurred = s3AnimAudit ? !s3AnimAudit.coveredTerminalFocused : true
      return {
        ok: cpuEval.ok && zeroUnnecessaryReads && coveredTerminalBlurred,
        checks: {
          ...cpuEval.checks,
          zeroUnnecessaryReads,
          coveredTerminalBlurred,
          fileWatchReadCount: trace.fileWatchReadCount
        }
      }
    })
    report.scenarios.s3ProjectEditorIdle = {
      ok: s3.ok,
      cpu: s3.chosen.cpu,
      trace: s3.chosen.trace,
      trials: s3.trials
    }
    record('ICE-04-s3-project-editor-file-watch-idle', s3.ok, {
      chosenTrial: s3.chosen.trial,
      cpu: s3.chosen.cpu,
      fileWatchReadCount: s3.chosen.trace.fileWatchReadCount,
      fileWatchEventCount: s3.chosen.trace.fileWatchEventCount,
      checks: s3.chosen.checks
    })

    // ---------------- S4: Window blurred & hidden idle ----------------
    // Exercise blur first, then hide the window to verify full hidden-state pause.
    await cdp.evaluate('window.electronAPI.debug.blurWindow()').catch(() => false)
    await sleep(400)
    const afterBlurInspect = await inspectMirror(cdp)
    await cdp.evaluate('window.electronAPI.debug.hideWindow()')
    const hiddenInspect = await waitEval(
      cdp,
      `(async () => {
        const st = await window.electronAPI.debug.gitStateMirrorDebugInspect()
        return st && st.windowState === 'hidden' ? st : null
      })()`,
      8_000,
      'windowState === hidden'
    )
    // Wait for any in-flight recompute triggered just before hide plus Chromium's
    // one-shot background-hide V8 memory-purge GC to settle.
    await sleep(5000)

    const s4 = await runIdleScenarioTrials('S4-window-hidden-idle', childPid, userDataDir, (cpu, trace) => {
      return evaluateZeroSpawnIdleGate(cpu, trace, 'hidden')
    })

    // Restore window and confirm windowState exits 'hidden'.
    await cdp.evaluate('window.electronAPI.debug.focusWindow()')
    const restoredInspect = await waitEval(
      cdp,
      `(async () => {
        const st = await window.electronAPI.debug.gitStateMirrorDebugInspect()
        return st && st.windowState !== 'hidden' ? st : null
      })()`,
      8_000,
      'windowState restored from hidden'
    )
    const s4Ok = s4.ok && Boolean(hiddenInspect) && Boolean(restoredInspect)
    report.scenarios.s4WindowHiddenIdle = {
      ok: s4Ok,
      afterBlurWindowState: afterBlurInspect?.windowState ?? null,
      hiddenWindowState: hiddenInspect?.windowState ?? null,
      restoredWindowState: restoredInspect?.windowState ?? null,
      cpu: s4.chosen.cpu,
      trace: s4.chosen.trace,
      trials: s4.trials
    }
    record('ICE-05-s4-window-unfocused-and-hidden-idle', s4Ok, {
      afterBlurWindowState: afterBlurInspect?.windowState ?? null,
      hiddenWindowState: hiddenInspect?.windowState ?? null,
      restoredWindowState: restoredInspect?.windowState ?? null,
      cpu: s4.chosen.cpu,
      recomputeCount: s4.chosen.trace.recomputeCount,
      cliStatusSpawnCount: s4.chosen.trace.cliStatusSpawnCount,
      tsFastStatusCount: s4.chosen.trace.tsFastStatusCount,
      statGateSkipCount: s4.chosen.trace.statGateSkipCount,
      checks: s4.chosen.checks
    })

    // ---------------- S5: N=5 consecutive tracked-file edits at 0 CLI status spawns ----------------
    // Wait for S4's window-restore recompute to settle and confirm `repoEditor` starts
    // clean and anchored before Trial 1 so its trace window stays isolated to S5 edits.
    const s5PreconditionClean = await waitForMirrorStatus(cdp, repoEditorReal, 'clean', S5_TRANSITION_TIMEOUT_MS)
    await sleep(1500)

    const s5ReadmePath = join(repoEditorReal, 'README.md')
    const s5Trials = []
    for (let trial = 1; trial <= S5_TRACKED_EDIT_TRIALS; trial += 1) {
      const trialStartUs = Date.now() * 1000
      writeFileSync(s5ReadmePath, `${REPO_EDITOR_README_BASELINE}\nEdit trial ${trial}\n`, 'utf8')
      const modifiedOk = await waitForMirrorStatus(cdp, repoEditorReal, 'modified', S5_TRANSITION_TIMEOUT_MS)
      writeFileSync(s5ReadmePath, REPO_EDITOR_README_BASELINE, 'utf8')
      const cleanOk = await waitForMirrorStatus(cdp, repoEditorReal, 'clean', S5_TRANSITION_TIMEOUT_MS)
      // Allow trace flush + trailing FSEvents settle before closing the trial window.
      await sleep(300)
      const trialEndUs = Date.now() * 1000
      const events = readTraceEvents(userDataDir)
      const trace = summarizeTraceWindow(events, trialStartUs, trialEndUs)
      const trialEntry = {
        trial,
        modifiedOk,
        cleanOk,
        converged: modifiedOk && cleanOk,
        cliStatusSpawnCount: trace.cliStatusSpawnCount,
        tsFastStatusCount: trace.tsFastStatusCount,
        trace
      }
      s5Trials.push(trialEntry)
      console.log(
        `[ICE phase] S5-tracked-edit-zero-spawn trial=${trial}/${S5_TRACKED_EDIT_TRIALS} ` +
        `modifiedOk=${modifiedOk} cleanOk=${cleanOk} cliSpawns=${trace.cliStatusSpawnCount} ` +
        `tsFast=${trace.tsFastStatusCount} statGateSkip=${trace.statGateSkipCount}`
      )
    }

    const s5Gate = evaluateTrackedEditZeroSpawnGate(s5Trials, { minTrials: S5_TRACKED_EDIT_TRIALS })
    const s5Ok = s5PreconditionClean && s5Gate.ok
    report.scenarios.s5TrackedEditZeroSpawn = {
      ok: s5Ok,
      preconditionClean: s5PreconditionClean,
      trialCount: s5Gate.trialCount,
      convergedCount: s5Gate.convergedCount,
      totalCliStatusSpawns: s5Gate.totalCliStatusSpawns,
      tsFastCount: s5Gate.tsFastCount,
      checks: s5Gate.checks,
      trace: {
        recomputeCount: s5Trials.reduce((sum, t) => sum + t.trace.recomputeCount, 0),
        cliStatusSpawnCount: s5Gate.totalCliStatusSpawns ?? 0,
        tsFastStatusCount: s5Gate.tsFastCount
      },
      trials: s5Trials
    }
    record('ICE-07-s5-tracked-edit-zero-spawn', s5Ok, {
      preconditionClean: s5PreconditionClean,
      trialCount: s5Gate.trialCount,
      convergedCount: s5Gate.convergedCount,
      totalCliStatusSpawns: s5Gate.totalCliStatusSpawns,
      tsFastCount: s5Gate.tsFastCount,
      fallbackReasons: s5Trials.map((t) => t.trace.fallbackReasons).filter((r) => Object.keys(r).length > 0),
      checks: s5Gate.checks
    })

    // ---------------- Report + Baseline Diff + Zero Runtime Errors ----------------
    report.finishedAt = new Date().toISOString()
    if (BASELINE_PATH && existsSync(BASELINE_PATH)) {
      const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
      report.baselineDiff = computeBaselineDiff(report, baseline)
      console.log(formatBaselineDiffTable(report.baselineDiff))
    }

    const runtimeErrors = [...cdp.runtimeErrors]
    const reportReady = Boolean(
      report.scenarios.s1LargeRefsIdle &&
      report.scenarios.s2LeaveAndCloseTabIdle &&
      report.scenarios.s3ProjectEditorIdle &&
      report.scenarios.s4WindowHiddenIdle &&
      report.scenarios.s5TrackedEditZeroSpawn
    )
    record('ICE-06-eval-report-and-zero-runtime-errors', reportReady && runtimeErrors.length === 0, {
      runtimeErrorCount: runtimeErrors.length,
      runtimeErrors: runtimeErrors.slice(0, 5),
      baselineCompared: Boolean(report.baselineDiff)
    })

    report.assertions = results
    mkdirSync(dirname(RESULT_PATH), { recursive: true })
    writeFileSync(RESULT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`[IdleCpuEval:RESULT] ${RESULT_PATH}`)
  } finally {
    cdp?.close()
    killAppTree(child)
    await sleep(500)
    if (child && !child.killed && process.platform !== 'win32') {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (ownsUserData) rmSync(userDataDir, { recursive: true, force: true })
    if (ownsWorkRoot) rmSync(workRoot, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  if (failed.length > 0 || results.length < 7) {
    console.error(`[ICE] FAILED (${failed.length} failed, ${results.length} total)`)
    process.exit(1)
  }
  console.log(`[ICE] ALL PASSED (${results.length}/${results.length})`)
}

main().catch((err) => {
  console.error('[ICE] Fatal error:', err)
  process.exit(1)
})
