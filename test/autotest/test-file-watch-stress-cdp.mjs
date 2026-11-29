/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * File-Watch & Markdown Preview Multi-Tab/Multi-Task Storm Stress Gate (FWS-*).
 *
 * Exercises 3 Tabs x 4 Tasks (12 Tasks across 4 isolated temp git repos)
 * against the packaged app via CDP + OS cputime delta sampling + NDJSON
 * perf-trace verification across 3 tiers:
 *   - Tier 1: Multi-Tab/Task idle baseline + 5x focus/visibility flap (V2)
 *   - Tier 2A: Sustained 150ms Agent streaming on 100 KB Markdown + bg writes (V3/V4/V6b)
 *   - Tier 2B: Fast 60ms streaming < debounce window anti-starvation check (V6a)
 *   - Tier 2C: Rapid 12 Tab x Task hops during 250ms bg writes (refCount leak check)
 *   - Tier 3: Extreme combined storm (1,500+ .git/node_modules/out churn ops +
 *             120 KB Mermaid streaming + bg writes + focus + manual Refresh) (V1/V4/V5)
 *   - Post-Storm Quiescence: CPU decay + 0 residual reads + 100% convergence
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------- Agreed Product Budgets (user-confirmed Balanced Budgets) ----------------
const TIER1_IDLE_RENDERER_AVG_BUDGET_PCT = 8
const TIER1_IDLE_MAIN_AVG_BUDGET_PCT = 5
const TIER1_IDLE_UTILITY_AVG_BUDGET_PCT = 3
const TIER1_FOCUS_MAX_UNNECESSARY_READS = 0
const TIER2A_STREAM_RENDERER_AVG_BUDGET_PCT = 25
const TIER2A_STREAM_MAIN_AVG_BUDGET_PCT = 8
const TIER2A_MAX_FILE_INDEX_UPDATES = 2
const CONVERGENCE_BUDGET_MS = 2000
const POST_STORM_RENDERER_AVG_BUDGET_PCT = 15
const POST_STORM_RENDERER_P50_BUDGET_PCT = 5
const POST_STORM_MAIN_AVG_BUDGET_PCT = 5
const POST_STORM_UTILITY_AVG_BUDGET_PCT = 2

// Timing-sensitive aggregation parameters (AGENTS.md repeat-inside-the-test).
const CPU_TRIALS_MAX = 3
const IDLE_WINDOW_MS = 5000
const POST_STORM_WINDOW_MS = 5000

const APP_BIN = process.env.APP_BIN || ''
const APP_NAME = process.env.APP_NAME || basename(APP_BIN).replace(/\.exe$/i, '')
const CDP_PORT = Number(process.env.CDP_PORT || '9348')
const RESULT_PATH = process.env.RESULT_PATH || 'traces/analysis/file-watch-stress-autotest.json'
const SAVE_TRACE_PATH = process.env.SAVE_TRACE_PATH || ''

if (!APP_BIN || !existsSync(APP_BIN)) {
  console.error(`ERROR: APP_BIN not found or unset: ${APP_BIN}`)
  process.exit(1)
}

const results = []
function record(name, ok, detail = {}) {
  results.push({ name, ok, detail })
  console.log(`[AutoTest] ${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
}

// ---------------- Fixtures ----------------

function makeMarkdownDoc(title, marker, approxKb, mermaidCount = 2) {
  const parts = [
    `# ${title}\n\n`,
    `> Marker: \`${marker}\`\n\n`,
    'Inline math: $\\alpha + \\beta = \\gamma$.\n\n',
    '$$\n\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} \\left\\| f_\\theta(x_i) - y_i \\right\\|_2^2\n$$\n\n'
  ]
  for (let m = 1; m <= mermaidCount; m += 1) {
    parts.push(
      `## Diagram ${m}\n\n`,
      '```mermaid\n',
      'flowchart LR\n',
      `  A${m}[Watcher ${m}] --> B${m}[Hub ${marker.slice(-8)}]\n`,
      `  B${m} --> C${m}[Editor]\n`,
      `  B${m} --> D${m}[Preview]\n`,
      '```\n\n'
    )
  }
  const block = [
    '### Section Heading',
    '',
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Vestibulum ante ipsum primis in faucibus orci luctus et ultrices posuere cubilia curae.',
    '',
    '```ts',
    'export function computeDelta(prev: number, next: number): number {',
    '  return Math.max(0, next - prev)',
    '}',
    '```',
    '',
    '| Column A | Column B | Column C |',
    '|---|---|---|',
    '| alpha | beta | gamma |',
    '| 12345 | 67890 | 24680 |',
    ''
  ].join('\n')
  const targetBytes = approxKb * 1024
  let idx = 1
  while (parts.join('').length < targetBytes) {
    parts.push(`## Section ${idx} (${marker})\n\n${block}\n`)
    idx += 1
  }
  parts.push(`\n## Tail Marker\n\nFINAL_TOKEN_${marker}\n`)
  return parts.join('')
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir })
  execFileSync('git', ['config', 'core.safecrlf', 'false'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'StressTest'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'stress@example.invalid'], { cwd: repoDir })
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repoDir })
}

function atomicWriteSync(targetPath, tmpPath, content) {
  writeFileSync(tmpPath, content)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(tmpPath, targetPath)
      return
    } catch {
      try {
        unlinkSync(targetPath)
        renameSync(tmpPath, targetPath)
        return
      } catch {
        // retry on transient Windows share lock
      }
    }
  }
  writeFileSync(targetPath, content)
  try {
    unlinkSync(tmpPath)
  } catch {
    // ignore cleanup error
  }
}

// ---------------- Cross-platform OS CPU sampler (scoped to child.pid tree) ----------------

function statsOf(values) {
  if (!values.length) return { count: 0, avg: 0, p50: 0, p95: 0, peak: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const avg = sorted.reduce((sum, v) => sum + v, 0) / sorted.length
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
  return {
    count: sorted.length,
    avg: Number(avg.toFixed(1)),
    p50: Number(at(0.5).toFixed(1)),
    p95: Number(at(0.95).toFixed(1)),
    peak: Number(sorted[sorted.length - 1].toFixed(1))
  }
}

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

function startCpuSampler(rootPid, intervalMs = 1000) {
  let active = true
  const samples = []
  let prev = null
  let prevAt = 0

  const loop = (async () => {
    prev = await collectTreeCpuSnapshot(rootPid)
    prevAt = Date.now()
    while (active) {
      await sleep(intervalMs)
      if (!active) break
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
  })()

  return {
    async stop() {
      active = false
      await loop
      return {
        main: statsOf(samples.map((s) => s.main)),
        renderer: statsOf(samples.map((s) => s.renderer)),
        utility: statsOf(samples.map((s) => s.utility)),
        gpu: statsOf(samples.map((s) => s.gpu)),
        total: statsOf(samples.map((s) => s.total)),
        sampleCount: samples.length
      }
    }
  }
}

// ---------------- CDP ----------------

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
      // still booting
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
  const isIgnorableRuntimeIssue = (message) => {
    const normalized = String(message || '').trim().toLowerCase()
    if (normalized.includes('resizeobserver loop completed with undelivered notifications')) {
      return true
    }
    if (
      normalized === 'canceled' ||
      normalized === 'canceled: canceled' ||
      normalized === 'error: canceled' ||
      normalized.startsWith('canceled: canceled\n') ||
      normalized.startsWith('error: canceled\n')
    ) {
      return true
    }
    return false
  }
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
    if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails
      const description = String(
        details?.exception?.description ||
        details?.exception?.value ||
        details?.text ||
        'Runtime.exceptionThrown'
      )
      if (!isIgnorableRuntimeIssue(description)) {
        runtimeErrors.push(description.slice(0, 300))
      }
      return
    }
    if (msg.id === undefined) return
    const fn = pending.get(msg.id)
    if (fn) {
      pending.delete(msg.id)
      fn(msg)
    }
  })
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++nextId
      pending.set(id, (msg) =>
        msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result)
      )
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Runtime.enable')
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed')
    }
    return res.result?.value
  }
  return { send, evaluate, runtimeErrors, close: () => ws.close() }
}

async function waitEval(cdp, expr, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.evaluate(expr)
      if (last) return last
    } catch (err) {
      last = String(err)
    }
    await sleep(100)
  }
  throw new Error(`Timeout waiting for ${label} (last=${JSON.stringify(last)})`)
}

async function markTrace(cdp, phase, edge) {
  await cdp.evaluate(`(() => {
    window.electronAPI?.debug?.perfTrace?.('autotest:bundle.marker', {
      phase: ${JSON.stringify(phase)},
      edge: ${JSON.stringify(edge)}
    })
    return true
  })()`)
}

async function runPhase(cdp, rootPid, phaseName, fn) {
  await markTrace(cdp, phaseName, 'start')
  const startedAt = Date.now()
  const sampler = startCpuSampler(rootPid, 1000)
  let detail = {}
  let cpu = null
  try {
    detail = (await fn()) || {}
  } finally {
    cpu = await sampler.stop()
    await markTrace(cdp, phaseName, 'end').catch(() => {})
  }
  const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2))
  console.log(
    `[FWS phase] ${phaseName} (${durationSec}s): ` +
      `main=${cpu.main.avg}%/${cpu.main.peak}%, ` +
      `renderer=${cpu.renderer.avg}%/${cpu.renderer.peak}% (p50=${cpu.renderer.p50}%), ` +
      `utility=${cpu.utility.avg}%/${cpu.utility.peak}%, ` +
      `total=${cpu.total.avg}%/${cpu.total.peak}%`
  )
  return { phaseName, durationSec, cpu, detail }
}

// ---------------- Trace Merging & Phase Analysis ----------------

function parseTraceStore(traceDir, saveTracePath) {
  const files = existsSync(traceDir)
    ? readdirSync(traceDir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort()
        .map((f) => join(traceDir, f))
    : []

  const events = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed))
      } catch {
        // skip truncated tail line
      }
    }
  }

  if (saveTracePath && events.length > 0) {
    mkdirSync(dirname(saveTracePath), { recursive: true })
    const out = ['{"traceEvents":[']
    for (let i = 0; i < events.length; i += 1) {
      out.push(`  ${JSON.stringify(events[i])}${i + 1 < events.length ? ',' : ''}`)
    }
    out.push(']}')
    writeFileSync(saveTracePath, `${out.join('\n')}\n`)
  }

  const bounds = new Map()
  for (const ev of events) {
    if (ev.name === 'autotest:bundle.marker' && ev.args?.phase && ev.args?.edge) {
      const rec = bounds.get(ev.args.phase) || {}
      if (ev.args.edge === 'start') rec.startTs = ev.ts
      if (ev.args.edge === 'end') rec.endTs = ev.ts
      bounds.set(ev.args.phase, rec)
    }
  }

  function analyzePhase(phaseName) {
    const b = bounds.get(phaseName)
    if (!b || b.startTs === undefined || b.endTs === undefined) return null
    const slice = events.filter((e) => typeof e.ts === 'number' && e.ts >= b.startTs && e.ts <= b.endTs)
    const fwOutcomes = {}
    let fwChangedFromWatcher = 0
    let utilEvents = 0
    let utilBatches = 0
    let readFileIpc = 0
    let treeBatch = 0
    let treeIgnored = 0
    let fileIndexUpdate = 0
    let externalSync = 0
    let refreshClick = 0
    let cacheSkipped = 0
    let workerRender = 0
    for (const ev of slice) {
      const a = ev.args || {}
      if (ev.name === 'main:file-watch.event') {
        const k = String(a.outcome || 'unknown')
        fwOutcomes[k] = (fwOutcomes[k] || 0) + 1
        if (k === 'emitted-changed' && a.trigger === 'watcher') {
          fwChangedFromWatcher += 1
        }
      } else if (ev.name === 'utility:watcher-service.batch-stats') {
        utilBatches += Number(a.batchCount || 0)
        utilEvents += Number(a.eventCount || 0)
      } else if (ev.name === 'main:ipc.project.read-file') {
        readFileIpc += 1
      } else if (ev.name === 'main:project-tree-watch.batch') {
        treeBatch += 1
      } else if (ev.name === 'main:project-tree-watch.ignored-summary') {
        treeIgnored += Number(a.total || 0)
      } else if (ev.name === 'main:file-index.update') {
        fileIndexUpdate += 1
      } else if (ev.name === 'renderer:project-editor.external-file-sync') {
        externalSync += 1
      } else if (ev.name === 'renderer:project-editor.md-preview-refresh') {
        refreshClick += 1
      } else if (ev.name === 'renderer:project-editor.md-cache-capture-skipped') {
        cacheSkipped += 1
      } else if (ev.name === 'worker.markdown:render-complete') {
        workerRender += 1
      }
    }
    return {
      totalEvents: slice.length,
      fwOutcomes,
      fwChangedFromWatcher,
      utilBatches,
      utilEvents,
      readFileIpc,
      treeBatch,
      treeIgnored,
      fileIndexUpdate,
      externalSync,
      refreshClick,
      cacheSkipped,
      workerRender
    }
  }

  return { events, chunkFiles: files.length, analyzePhase }
}

// ---------------- Main Stress Driver ----------------

async function main() {
  const userDataDir = process.env.USER_DATA_DIR || mkdtempSync(join(tmpdir(), 'onward-fws-userdata-'))
  const workRoot = process.env.WORK_DIR || mkdtempSync(join(tmpdir(), 'onward-fws-work-'))
  const ownsUserData = !process.env.USER_DATA_DIR
  const ownsWorkRoot = !process.env.WORK_DIR

  const repos = [1, 2, 3, 4].map((i) => join(workRoot, `repo-${i}`))
  const allMdFiles = []

  for (let r = 0; r < repos.length; r += 1) {
    const repoDir = repos[r]
    mkdirSync(repoDir, { recursive: true })
    for (let d = 1; d <= 3; d += 1) {
      const name = `doc-${d}.md`
      const fullPath = join(repoDir, name)
      writeFileSync(fullPath, makeMarkdownDoc(`Repo ${r + 1} Doc ${d}`, `init-r${r + 1}-d${d}`, 50, 2))
      allMdFiles.push({ repoIdx: r, repoDir, name, fullPath })
    }
    if (r === 0) {
      writeFileSync(
        join(repoDir, 'heavy-active.md'),
        makeMarkdownDoc('Heavy Active Streaming Doc', 'init-heavy', 120, 4)
      )
    }
    initGitRepo(repoDir)
    if (r <= 1) {
      mkdirSync(join(repoDir, 'node_modules', '.cache', 'storm'), { recursive: true })
      mkdirSync(join(repoDir, '.git', 'objects', 'tmp-storm'), { recursive: true })
      mkdirSync(join(repoDir, 'out', 'build-chunks'), { recursive: true })
    }
  }

  let child = null
  let cdp = null
  const summary = {
    startedAt: new Date().toISOString(),
    appName: APP_NAME,
    budgets: {
      TIER1_IDLE_RENDERER_AVG_BUDGET_PCT,
      TIER1_IDLE_MAIN_AVG_BUDGET_PCT,
      TIER1_IDLE_UTILITY_AVG_BUDGET_PCT,
      TIER1_FOCUS_MAX_UNNECESSARY_READS,
      TIER2A_STREAM_RENDERER_AVG_BUDGET_PCT,
      TIER2A_STREAM_MAIN_AVG_BUDGET_PCT,
      TIER2A_MAX_FILE_INDEX_UPDATES,
      CONVERGENCE_BUDGET_MS,
      POST_STORM_RENDERER_AVG_BUDGET_PCT,
      POST_STORM_RENDERER_P50_BUDGET_PCT,
      POST_STORM_MAIN_AVG_BUDGET_PCT,
      POST_STORM_UTILITY_AVG_BUDGET_PCT
    },
    phases: {}
  }

  let runtimeErrors = []
  let topologyOk = false
  let idleResult = null
  let focusResult = null
  let tier2aResult = null
  let tier2bResult = null
  let tier2cResult = null
  let tier3Result = null
  let postStormConverge = null
  let postStormResult = null
  let secondaryConverged = false

  try {
    const spawnEnv = {
      ...process.env,
      ONWARD_USER_DATA_DIR: userDataDir,
      ONWARD_AUTOTEST: '1',
      ONWARD_AUTOTEST_SUITE: 'file-watch-stress-cdp',
      ONWARD_AUTOTEST_CWD: repos[0],
      ONWARD_AUTOTEST_SKIP_CONSENT: '1',
      ONWARD_PERF_TRACE: '1'
    }
    delete spawnEnv.ONWARD_REPO_ROOT
    delete spawnEnv.ONWARD_AUTOTEST_EXIT

    child = spawn(
      APP_BIN,
      [
        `--remote-debugging-port=${CDP_PORT}`,
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows'
      ],
      {
        env: spawnEnv,
        stdio: ['ignore', 'ignore', 'ignore']
      }
    )
    const childPid = child.pid
    console.log(`[FWS] Spawned isolated app PID=${childPid} on CDP port ${CDP_PORT}`)

    cdp = await createCdp(CDP_PORT)
    await waitEval(cdp, 'Boolean(window.__onwardAppDebug && window.__onwardProjectEditorDebug)', 60_000, 'debug apis')

    // Build 3 Tabs x 4 Tasks = 12 Tasks across 4 temp git repos.
    for (let t = 0; t < 2; t += 1) {
      const before = await cdp.evaluate('window.__onwardAppDebug.getTabIds().length')
      await cdp.evaluate('window.__onwardAppDebug.createTab()')
      await waitEval(cdp, `window.__onwardAppDebug.getTabIds().length === ${before + 1}`, 15_000, `tab ${t + 2}`)
    }
    const tabIds = await cdp.evaluate('window.__onwardAppDebug.getTabIds()')
    const taskMap = []

    for (let ti = 0; ti < tabIds.length; ti += 1) {
      const tabId = tabIds[ti]
      await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(tabId)})`)
      await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(tabId)}`, 10_000, `tab ${ti}`)
      await cdp.evaluate('window.__onwardAppDebug.setLayoutCountForAutotest(4)')
      const termIds = await waitEval(
        cdp,
        `(() => {
          const prefix = ${JSON.stringify(`terminal-${tabId}-`)}
          const ids = Array.from(document.querySelectorAll('[data-terminal-id]'))
            .map(el => el.dataset.terminalId || '')
            .filter(id => id.startsWith(prefix))
          const uniq = Array.from(new Set(ids))
          return uniq.length >= 4 ? uniq.slice(0, 4) : null
        })()`,
        20_000,
        `4 terminals in tab ${ti}`
      )
      for (let ki = 0; ki < 4; ki += 1) {
        const terminalId = termIds[ki]
        const repoIdx = ki % 4
        const repoDir = repos[repoIdx]
        const docName = `doc-${(ti % 3) + 1}.md`
        const cdCmd = `cd "${repoDir}"\r`
        await cdp.evaluate(`window.electronAPI.terminal.write(${JSON.stringify(terminalId)}, ${JSON.stringify(cdCmd)})`)
        taskMap.push({ tabId, tabIdx: ti, taskIdx: ki, terminalId, repoIdx, repoDir, docName, fullPath: join(repoDir, docName) })
      }
    }

    await sleep(1000)
    const indexedRepos = new Set()
    for (const item of taskMap) {
      await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(item.tabId)})`)
      await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(item.tabId)}`, 10_000, 'warmup tab')
      await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
        detail: { terminalId: ${JSON.stringify(item.terminalId)}, repoRoot: ${JSON.stringify(item.repoDir)}, filePath: ${JSON.stringify(item.docName)} }
      }))`)
      await waitEval(
        cdp,
        `Boolean(window.__onwardProjectEditorDebug?.isOpen?.()) && window.__onwardProjectEditorDebug?.getActiveFilePath?.() === ${JSON.stringify(item.docName)}`,
        15_000,
        `warmup open ${item.docName}`
      )
      if (!indexedRepos.has(item.repoDir)) {
        await cdp.evaluate('window.__onwardProjectEditorDebug.forceRefreshFileIndex()')
        indexedRepos.add(item.repoDir)
      }
    }

    const anchorTask = taskMap[0]
    const secondaryTask = taskMap[4]
    await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(anchorTask.tabId)})`)
    await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(anchorTask.tabId)}`, 10_000, 'anchor tab')
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(anchorTask.terminalId)}, repoRoot: ${JSON.stringify(anchorTask.repoDir)}, filePath: 'doc-1.md' }
    }))`)
    await waitEval(
      cdp,
      `window.__onwardProjectEditorDebug?.isOpen?.() && window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'doc-1.md' && !window.__onwardProjectEditorDebug?.isMarkdownRenderPending?.()`,
      15_000,
      'anchor doc-1.md ready'
    )
    await cdp.evaluate(`(() => {
      window.__onwardProjectEditorDebug.setMarkdownPreviewVisible(true)
      window.__onwardProjectEditorDebug.setMarkdownEditorVisible(true)
      return true
    })()`)
    topologyOk = tabIds.length === 3 && taskMap.length === 12 && indexedRepos.size === 4
    await sleep(2500)

    // ---------------- Tier 1A: Idle Baseline (N=3 trials, pass-if->=1 meets budget) ----------------
    const idleTrials = []
    for (let t = 1; t <= CPU_TRIALS_MAX; t += 1) {
      const res = await runPhase(cdp, childPid, `tier1-idle-t${t}`, async () => {
        await sleep(IDLE_WINDOW_MS)
        return { trial: t }
      })
      idleTrials.push(res)
      const ok =
        res.cpu.renderer.avg <= TIER1_IDLE_RENDERER_AVG_BUDGET_PCT &&
        res.cpu.main.avg <= TIER1_IDLE_MAIN_AVG_BUDGET_PCT &&
        res.cpu.utility.avg <= TIER1_IDLE_UTILITY_AVG_BUDGET_PCT
      if (ok) {
        idleResult = res
        break
      }
    }
    if (!idleResult) idleResult = idleTrials[idleTrials.length - 1]
    summary.phases.tier1Idle = { chosen: idleResult, trials: idleTrials }

    // ---------------- Tier 1B: 5x Focus / Visibility Flap (locks V2 fix) ----------------
    focusResult = await runPhase(cdp, childPid, 'tier1-focus-flap', async () => {
      for (let i = 1; i <= 5; i += 1) {
        await cdp.evaluate(`(() => {
          window.dispatchEvent(new Event('focus'))
          document.dispatchEvent(new Event('visibilitychange'))
          return true
        })()`)
        await sleep(1100)
      }
      return { cycles: 5 }
    })
    summary.phases.tier1Focus = focusResult

    // Switch anchor Task to heavy-active.md for Tier 2A/2B
    const heavyPath = join(repos[0], 'heavy-active.md')
    await cdp.evaluate(`window.__onwardProjectEditorDebug.openFileByPathAsUser('heavy-active.md', { trackRecent: true })`)
    await waitEval(
      cdp,
      `window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'heavy-active.md' && !window.__onwardProjectEditorDebug?.isMarkdownRenderPending?.() && (window.__onwardProjectEditorDebug?.getMarkdownRenderedHtml?.().length ?? 0) > 1000`,
      20_000,
      'heavy-active.md ready'
    )
    await sleep(1500)

    // ---------------- Tier 2A: Sustained 150ms Streaming + 200ms BG Writes (10s) ----------------
    const tier2aTrials = []
    for (let t = 1; t <= CPU_TRIALS_MAX; t += 1) {
      let activeWrites = 0
      let bgWrites = 0
      let lastMarker = ''
      const res = await runPhase(cdp, childPid, `tier2a-stream-t${t}`, async () => {
        const endAt = Date.now() + 10_000
        const activeLoop = (async () => {
          let seq = 0
          while (Date.now() < endAt) {
            seq += 1
            lastMarker = `fws-t2a-${t}-${seq}`
            writeFileSync(heavyPath, makeMarkdownDoc(`Tier 2A #${seq}`, lastMarker, 100, 3))
            activeWrites += 1
            await sleep(150)
          }
        })()
        const bgLoop = (async () => {
          let seq = 0
          const bgFiles = allMdFiles.filter((f) => f.fullPath !== heavyPath)
          while (Date.now() < endAt) {
            seq += 1
            const target = bgFiles[seq % bgFiles.length]
            writeFileSync(target.fullPath, makeMarkdownDoc(`Tier 2A BG #${seq}`, `fws-t2a-bg-${t}-${seq}`, 50, 1))
            bgWrites += 1
            await sleep(200)
          }
        })()
        await Promise.all([activeLoop, bgLoop])
        const cStart = Date.now()
        const converged = await waitEval(
          cdp,
          `(() => {
            const api = window.__onwardProjectEditorDebug
            if (!api) return false
            const tok = ${JSON.stringify(`FINAL_TOKEN_${lastMarker}`)}
            const ed = api.getEditorContent() || ''
            const html = api.getMarkdownRenderedHtml() || ''
            const dom = document.querySelector('.project-editor-preview-content')?.textContent || ''
            return !api.isMarkdownRenderPending() && ed.includes(tok) && html.includes(tok) && dom.includes(tok)
          })()`,
          10_000,
          'tier2a convergence'
        ).catch(() => false)
        const convergeMs = Date.now() - cStart
        return { activeWrites, bgWrites, lastMarker, converged: Boolean(converged), convergeMs }
      })
      tier2aTrials.push(res)
      const ok =
        res.detail.converged &&
        res.detail.convergeMs <= CONVERGENCE_BUDGET_MS &&
        res.cpu.renderer.avg <= TIER2A_STREAM_RENDERER_AVG_BUDGET_PCT &&
        res.cpu.main.avg <= TIER2A_STREAM_MAIN_AVG_BUDGET_PCT
      if (ok) {
        tier2aResult = res
        break
      }
      await sleep(1500)
    }
    if (!tier2aResult) tier2aResult = tier2aTrials[tier2aTrials.length - 1]
    summary.phases.tier2a = { chosen: tier2aResult, trials: tier2aTrials }
    await sleep(1500)

    // ---------------- Tier 2B: Fast 60ms Streaming Anti-Starvation (4.5s) ----------------
    tier2bResult = await runPhase(cdp, childPid, 'tier2b-fast-60ms', async () => {
      let writes = 0
      let lastMarker = ''
      const endAt = Date.now() + 4500
      let seq = 0
      while (Date.now() < endAt) {
        seq += 1
        lastMarker = `fws-t2b-${seq}`
        writeFileSync(heavyPath, makeMarkdownDoc(`Tier 2B Fast #${seq}`, lastMarker, 60, 2))
        writes += 1
        await sleep(60)
      }
      const cStart = Date.now()
      const converged = await waitEval(
        cdp,
        `(() => {
          const api = window.__onwardProjectEditorDebug
          if (!api) return false
          const tok = ${JSON.stringify(`FINAL_TOKEN_${lastMarker}`)}
          return !api.isMarkdownRenderPending()
            && (api.getEditorContent() || '').includes(tok)
            && (api.getMarkdownRenderedHtml() || '').includes(tok)
        })()`,
        10_000,
        'tier2b convergence'
      ).catch(() => false)
      return { writes, lastMarker, converged: Boolean(converged), convergeMs: Date.now() - cStart }
    })
    summary.phases.tier2b = tier2bResult
    await sleep(1200)

    // ---------------- Tier 2C: Rapid 12 Tab x Task Hops During Active 250ms BG Writes ----------------
    tier2cResult = await runPhase(cdp, childPid, 'tier2c-tab-task-hopping', async () => {
      let stopBg = false
      let bgSeq = 0
      const bgLoop = (async () => {
        while (!stopBg) {
          bgSeq += 1
          for (let i = 0; i < 4; i += 1) {
            const target = allMdFiles[(bgSeq + i * 3) % allMdFiles.length]
            writeFileSync(target.fullPath, makeMarkdownDoc(`Hop ${bgSeq}`, `fws-t2c-${bgSeq}-${i}`, 50, 1))
          }
          await sleep(250)
        }
      })()
      let hopsCompleted = 0
      for (const item of taskMap) {
        await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(item.tabId)})`)
        await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(item.tabId)}`, 10_000, 'hop tab')
        await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
          detail: { terminalId: ${JSON.stringify(item.terminalId)}, repoRoot: ${JSON.stringify(item.repoDir)}, filePath: ${JSON.stringify(item.docName)} }
        }))`)
        await waitEval(
          cdp,
          `Boolean(window.__onwardProjectEditorDebug?.isOpen?.()) && window.__onwardProjectEditorDebug?.getActiveFilePath?.() === ${JSON.stringify(item.docName)}`,
          12_000,
          `hop ${item.docName}`
        )
        hopsCompleted += 1
        await sleep(120)
      }
      stopBg = true
      await bgLoop
      return { hopsCompleted, bgBatches: bgSeq }
    })
    summary.phases.tier2c = tier2cResult

    // Return to anchor Task on heavy-active.md for Tier 3 Extreme Combined Storm
    await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(anchorTask.tabId)})`)
    await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(anchorTask.tabId)}`, 10_000, 'anchor return')
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(anchorTask.terminalId)}, repoRoot: ${JSON.stringify(anchorTask.repoDir)}, filePath: 'heavy-active.md' }
    }))`)
    await waitEval(
      cdp,
      `window.__onwardProjectEditorDebug?.isOpen?.() && window.__onwardProjectEditorDebug?.getActiveFilePath?.() === 'heavy-active.md'`,
      15_000,
      'heavy-active tier3 ready'
    )
    await cdp.evaluate(`(() => {
      window.__onwardProjectEditorDebug.setMarkdownPreviewVisible(true)
      window.__onwardProjectEditorDebug.setMarkdownEditorVisible(true)
      return true
    })()`)
    await sleep(1500)

    // ---------------- Tier 3: Extreme Combined Storm (10s) ----------------
    let tier3FinalActiveMarker = ''
    let tier3FinalSecondaryMarker = ''
    tier3Result = await runPhase(cdp, childPid, 'tier3-extreme-storm', async () => {
      const endAt = Date.now() + 10_000
      let stormAFilesOps = 0
      let activeWrites = 0
      let bgWrites = 0
      let refreshClicks = 0

      const stormA = (async () => {
        const dirs = [
          join(repos[0], 'node_modules', '.cache', 'storm'),
          join(repos[0], '.git', 'objects', 'tmp-storm'),
          join(repos[0], 'out', 'build-chunks'),
          join(repos[1], 'node_modules', '.cache', 'storm'),
          join(repos[1], 'out', 'build-chunks')
        ]
        const totalTarget = 1500
        const chunk = 50
        for (let i = 0; i < totalTarget && Date.now() < endAt; i += chunk) {
          for (let j = 0; j < chunk && i + j < totalTarget; j += 1) {
            const id = i + j
            const dir = dirs[id % dirs.length]
            const fp = join(dir, `chunk-${id % 200}.tmp`)
            writeFileSync(fp, `storm-${id}-${'x'.repeat(256)}`)
            stormAFilesOps += 1
            if (id >= 200 && id % 3 === 0) {
              try {
                unlinkSync(fp)
                stormAFilesOps += 1
              } catch {
                // ignore
              }
            }
          }
          await sleep(220)
        }
      })()

      const stormBActive = (async () => {
        let seq = 0
        while (Date.now() < endAt) {
          seq += 1
          tier3FinalActiveMarker = `fws-t3-active-${seq}`
          const body = makeMarkdownDoc(`Tier 3 Active #${seq}`, tier3FinalActiveMarker, 120, 4)
          if (seq % 2 === 0) {
            atomicWriteSync(heavyPath, join(repos[0], `.heavy-active.tmp.${seq}`), body)
          } else {
            writeFileSync(heavyPath, body)
          }
          activeWrites += 1
          await sleep(150)
        }
      })()

      const stormBBg = (async () => {
        let seq = 0
        const bgFiles = allMdFiles.filter((f) => f.fullPath !== heavyPath)
        while (Date.now() < endAt) {
          seq += 1
          const target = bgFiles[seq % bgFiles.length]
          const mk = `fws-t3-bg-${seq}`
          writeFileSync(target.fullPath, makeMarkdownDoc(`Tier 3 BG #${seq}`, mk, 50, 2))
          bgWrites += 1
          await sleep(200)
        }
        tier3FinalSecondaryMarker = `fws-t3-sec-final-${seq + 1}`
        writeFileSync(
          secondaryTask.fullPath,
          makeMarkdownDoc('Tier 3 Secondary Final', tier3FinalSecondaryMarker, 50, 2)
        )
      })()

      const stormC = (async () => {
        for (let i = 1; i <= 3 && Date.now() < endAt; i += 1) {
          await sleep(2500)
          if (Date.now() >= endAt) break
          await cdp.evaluate(`(() => {
            window.dispatchEvent(new Event('focus'))
            const btn = document.querySelector('[data-testid="project-editor-preview-refresh-btn"]')
            if (btn) btn.click()
            return Boolean(btn)
          })()`)
          refreshClicks += 1
        }
      })()

      await Promise.all([stormA, stormBActive, stormBBg, stormC])
      return { stormAFilesOps, activeWrites, bgWrites, refreshClicks, tier3FinalActiveMarker }
    })
    summary.phases.tier3 = tier3Result

    // ---------------- Post-Storm Convergence + Quiescence CPU Decay ----------------
    const cStart = Date.now()
    const activeConverged = await waitEval(
      cdp,
      `(() => {
        const api = window.__onwardProjectEditorDebug
        if (!api) return false
        const tok = ${JSON.stringify(`FINAL_TOKEN_${tier3FinalActiveMarker}`)}
        const ed = api.getEditorContent() || ''
        const html = api.getMarkdownRenderedHtml() || ''
        const dom = document.querySelector('.project-editor-preview-content')?.textContent || ''
        return !api.isMarkdownRenderPending() && ed.includes(tok) && html.includes(tok) && dom.includes(tok)
      })()`,
      12_000,
      'post-storm active convergence'
    ).catch(() => false)
    const activeConvergeDiag = !activeConverged
      ? await cdp.evaluate(`(() => {
          const api = window.__onwardProjectEditorDebug
          const tok = ${JSON.stringify(`FINAL_TOKEN_${tier3FinalActiveMarker}`)}
          const ed = api?.getEditorContent?.() || ''
          const html = api?.getMarkdownRenderedHtml?.() || ''
          const dom = document.querySelector('.project-editor-preview-content')?.textContent || ''
          return {
            pending: Boolean(api?.isMarkdownRenderPending?.()),
            edHasTok: ed.includes(tok),
            htmlHasTok: html.includes(tok),
            domHasTok: dom.includes(tok),
            visibilityState: document.visibilityState,
            activePath: api?.getActiveFilePath?.() ?? null,
            restorePhase: api?.getPreviewRestorePhase?.() ?? null
          }
        })()`).catch((e) => ({ error: String(e) }))
      : null
    postStormConverge = {
      activeConverged: Boolean(activeConverged),
      activeConvergeMs: Date.now() - cStart,
      activeConvergeDiag
    }
    // Brief settle so the final Mermaid paint finishes before sampling post-storm quiescence.
    await sleep(1500)

    const postStormTrials = []
    for (let t = 1; t <= CPU_TRIALS_MAX; t += 1) {
      const res = await runPhase(cdp, childPid, `post-storm-quiet-t${t}`, async () => {
        await sleep(POST_STORM_WINDOW_MS)
        return { trial: t }
      })
      postStormTrials.push(res)
      const ok =
        res.cpu.renderer.avg <= POST_STORM_RENDERER_AVG_BUDGET_PCT &&
        res.cpu.renderer.p50 <= POST_STORM_RENDERER_P50_BUDGET_PCT &&
        res.cpu.main.avg <= POST_STORM_MAIN_AVG_BUDGET_PCT &&
        res.cpu.utility.avg <= POST_STORM_UTILITY_AVG_BUDGET_PCT
      if (ok) {
        postStormResult = res
        break
      }
    }
    if (!postStormResult) postStormResult = postStormTrials[postStormTrials.length - 1]
    summary.phases.postStorm = { chosen: postStormResult, trials: postStormTrials, converge: postStormConverge }

    // Secondary Tab post-storm convergence check.
    await cdp.evaluate(`window.__onwardAppDebug.switchToTabById(${JSON.stringify(secondaryTask.tabId)})`)
    await waitEval(cdp, `window.__onwardAppDebug.getActiveTabId() === ${JSON.stringify(secondaryTask.tabId)}`, 10_000, 'secondary tab')
    await cdp.evaluate(`window.dispatchEvent(new CustomEvent('project-editor:open', {
      detail: { terminalId: ${JSON.stringify(secondaryTask.terminalId)}, repoRoot: ${JSON.stringify(secondaryTask.repoDir)}, filePath: ${JSON.stringify(secondaryTask.docName)} }
    }))`)
    secondaryConverged = Boolean(
      await waitEval(
        cdp,
        `(() => {
          const api = window.__onwardProjectEditorDebug
          if (!api) return false
          const tok = ${JSON.stringify(`FINAL_TOKEN_${tier3FinalSecondaryMarker}`)}
          const ed = api.getEditorContent() || ''
          const html = api.getMarkdownRenderedHtml() || ''
          const dom = document.querySelector('.project-editor-preview-content')?.textContent || ''
          return !api.isMarkdownRenderPending() && ed.includes(tok) && html.includes(tok) && dom.includes(tok)
        })()`,
        12_000,
        'secondary tab convergence'
      ).catch(() => false)
    )

    runtimeErrors = [...cdp.runtimeErrors]
    await cdp.evaluate('window.electronAPI?.debug?.flushPerfTrace?.()').catch(() => {})
    await sleep(500)
    cdp.close()
    cdp = null

    // Shut down ONLY our spawned child.pid cleanly so NDJSON traces seal completely.
    if (child && child.exitCode === null) {
      child.kill('SIGTERM')
      const exitDeadline = Date.now() + 5000
      while (child.exitCode === null && Date.now() < exitDeadline) {
        await sleep(100)
      }
      if (child.exitCode === null) {
        child.kill('SIGKILL')
      }
    }
    await sleep(300)

    // ---------------- Analyze Flushed Traces & Evaluate All Assertions ----------------
    const parsedTrace = parseTraceStore(join(userDataDir, 'traces'), SAVE_TRACE_PATH)
    const idleTrace = parsedTrace.analyzePhase(idleResult.phaseName)
    const focusTrace = parsedTrace.analyzePhase(focusResult.phaseName)
    const tier2aTrace = parsedTrace.analyzePhase(tier2aResult.phaseName)
    const tier2bTrace = parsedTrace.analyzePhase(tier2bResult.phaseName)
    const tier2cTrace = parsedTrace.analyzePhase(tier2cResult.phaseName)
    const tier3Trace = parsedTrace.analyzePhase(tier3Result.phaseName)
    const postStormTrace = parsedTrace.analyzePhase(postStormResult.phaseName)

    summary.traceSummary = {
      totalEvents: parsedTrace.events.length,
      chunkFiles: parsedTrace.chunkFiles,
      savedPath: SAVE_TRACE_PATH || null,
      byPhase: {
        idleTrace,
        focusTrace,
        tier2aTrace,
        tier2bTrace,
        tier2cTrace,
        tier3Trace,
        postStormTrace
      }
    }

    record('FWS-01-multi-tab-task-topology-ready', topologyOk, {
      tabs: 3,
      tasks: 12,
      repos: 4
    })

    record(
      'FWS-02-tier1-idle-cpu-and-zero-reads',
      Boolean(
        idleResult.cpu.renderer.avg <= TIER1_IDLE_RENDERER_AVG_BUDGET_PCT &&
        idleResult.cpu.main.avg <= TIER1_IDLE_MAIN_AVG_BUDGET_PCT &&
        idleResult.cpu.utility.avg <= TIER1_IDLE_UTILITY_AVG_BUDGET_PCT &&
        (idleTrace?.readFileIpc ?? -1) === 0 &&
        (idleTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0) === 0
      ),
      {
        cpu: idleResult.cpu,
        readFileIpc: idleTrace?.readFileIpc ?? null,
        statProbe: idleTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0
      }
    )

    record(
      'FWS-03-tier1-focus-flap-zero-unnecessary-reads',
      Boolean(
        focusTrace &&
        focusTrace.readFileIpc <= TIER1_FOCUS_MAX_UNNECESSARY_READS &&
        (focusTrace.fwOutcomes['stat-probe-triggered'] ?? 0) <= TIER1_FOCUS_MAX_UNNECESSARY_READS
      ),
      {
        readFileIpc: focusTrace?.readFileIpc ?? null,
        statProbeTriggered: focusTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0,
        budget: TIER1_FOCUS_MAX_UNNECESSARY_READS
      }
    )

    const tier2aEmitted = tier2aTrace?.fwOutcomes?.['emitted-changed'] ?? 0
    const tier2aStatProbe = tier2aTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0
    record(
      'FWS-04-tier2a-sustained-streaming-cpu-and-index',
      Boolean(
        tier2aResult.detail.converged &&
        tier2aResult.detail.convergeMs <= CONVERGENCE_BUDGET_MS &&
        tier2aResult.cpu.renderer.avg <= TIER2A_STREAM_RENDERER_AVG_BUDGET_PCT &&
        tier2aResult.cpu.main.avg <= TIER2A_STREAM_MAIN_AVG_BUDGET_PCT &&
        tier2aTrace &&
        tier2aTrace.fileIndexUpdate <= TIER2A_MAX_FILE_INDEX_UPDATES &&
        tier2aEmitted > 0 &&
        tier2aEmitted < tier2aResult.detail.activeWrites &&
        tier2aStatProbe <= 1
      ),
      {
        cpu: tier2aResult.cpu,
        convergeMs: tier2aResult.detail.convergeMs,
        activeWrites: tier2aResult.detail.activeWrites,
        emittedChanged: tier2aEmitted,
        statProbeTriggered: tier2aStatProbe,
        fileIndexUpdate: tier2aTrace?.fileIndexUpdate ?? null
      }
    )

    record(
      'FWS-05-tier2b-fast-60ms-anti-starvation',
      Boolean(
        tier2bResult.detail.converged &&
        tier2bResult.detail.convergeMs <= CONVERGENCE_BUDGET_MS &&
        tier2bTrace &&
        tier2bTrace.fwChangedFromWatcher >= 3
      ),
      {
        writes: tier2bResult.detail.writes,
        convergeMs: tier2bResult.detail.convergeMs,
        fwChangedFromWatcher: tier2bTrace?.fwChangedFromWatcher ?? 0,
        statProbeTriggered: tier2bTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0
      }
    )

    const startedCount = tier2cTrace?.fwOutcomes?.['watch-started'] ?? 0
    const stoppedCount = tier2cTrace?.fwOutcomes?.['watch-stopped'] ?? 0
    record(
      'FWS-06-tier2c-tab-task-hopping-zero-watch-leaks',
      Boolean(
        tier2cResult.detail.hopsCompleted === 12 &&
        startedCount > 0 &&
        startedCount === stoppedCount &&
        (tier2cTrace?.fileIndexUpdate ?? 999) <= 4
      ),
      {
        hopsCompleted: tier2cResult.detail.hopsCompleted,
        watchStarted: startedCount,
        watchStopped: stoppedCount,
        fileIndexUpdate: tier2cTrace?.fileIndexUpdate ?? null
      }
    )

    record(
      'FWS-07-tier3-extreme-storm-native-ignores',
      Boolean(
        tier3Trace &&
        tier3Result.detail.stormAFilesOps >= 1000 &&
        tier3Trace.treeIgnored <= 10 &&
        (tier3Trace.fwOutcomes['skipped-stale-seq'] ?? 0) === 0
      ),
      {
        stormAFilesOps: tier3Result.detail.stormAFilesOps,
        utilEvents: tier3Trace?.utilEvents ?? null,
        treeIgnoredInMain: tier3Trace?.treeIgnored ?? null,
        skippedStaleSeq: tier3Trace?.fwOutcomes?.['skipped-stale-seq'] ?? 0,
        cpu: tier3Result.cpu
      }
    )

    record(
      'FWS-08-post-storm-convergence-active-and-secondary',
      Boolean(
        postStormConverge.activeConverged &&
        postStormConverge.activeConvergeMs <= CONVERGENCE_BUDGET_MS &&
        secondaryConverged
      ),
      {
        activeConverged: postStormConverge.activeConverged,
        activeConvergeMs: postStormConverge.activeConvergeMs,
        activeConvergeDiag: postStormConverge.activeConvergeDiag,
        secondaryConverged,
        budgetMs: CONVERGENCE_BUDGET_MS
      }
    )

    record(
      'FWS-09-post-storm-quiescence-cpu-decay',
      Boolean(
        postStormResult.cpu.renderer.avg <= POST_STORM_RENDERER_AVG_BUDGET_PCT &&
        postStormResult.cpu.renderer.p50 <= POST_STORM_RENDERER_P50_BUDGET_PCT &&
        postStormResult.cpu.main.avg <= POST_STORM_MAIN_AVG_BUDGET_PCT &&
        postStormResult.cpu.utility.avg <= POST_STORM_UTILITY_AVG_BUDGET_PCT &&
        (postStormTrace?.readFileIpc ?? -1) === 0 &&
        (postStormTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0) === 0 &&
        (postStormTrace?.fileIndexUpdate ?? -1) === 0
      ),
      {
        cpu: postStormResult.cpu,
        readFileIpc: postStormTrace?.readFileIpc ?? null,
        statProbe: postStormTrace?.fwOutcomes?.['stat-probe-triggered'] ?? 0,
        fileIndexUpdate: postStormTrace?.fileIndexUpdate ?? null
      }
    )

    const seenNames = new Set(parsedTrace.events.map((e) => e.name))
    const requiredTraceNames = [
      'main:file-watch.event',
      'renderer:project-editor.external-file-sync',
      'renderer:project-editor.md-preview-refresh'
    ]
    const missingTraceNames = requiredTraceNames.filter((name) => !seenNames.has(name))
    record(
      'FWS-10-trace-integrity-and-zero-runtime-errors',
      Boolean(
        parsedTrace.events.length > 0 &&
        missingTraceNames.length === 0 &&
        runtimeErrors.length === 0
      ),
      {
        totalTraceEvents: parsedTrace.events.length,
        missingTraceNames,
        runtimeErrorCount: runtimeErrors.length,
        runtimeErrors: runtimeErrors.slice(0, 5)
      }
    )
  } catch (error) {
    record('FWS-XX-driver-error', false, { error: String(error?.message || error) })
  } finally {
    if (cdp) {
      try { cdp.close() } catch { /* ignore */ }
    }
    if (child && child.exitCode === null) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      await sleep(400)
      if (child.exitCode === null) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
    }
    summary.finishedAt = new Date().toISOString()
    summary.results = results
    summary.ok = results.length > 0 && results.every((r) => r.ok)
    mkdirSync(dirname(RESULT_PATH), { recursive: true })
    writeFileSync(RESULT_PATH, `${JSON.stringify(summary, null, 2)}\n`)
    if (ownsUserData) rmSync(userDataDir, { recursive: true, force: true })
    if (ownsWorkRoot) rmSync(workRoot, { recursive: true, force: true })
  }

  const passCount = results.filter((r) => r.ok).length
  const failCount = results.filter((r) => !r.ok).length
  console.log(`[FileWatchStress:RESULT] ${JSON.stringify({ ok: summary.ok, pass: passCount, fail: failCount })}`)
  if (!summary.ok) process.exit(1)
}

main().catch((err) => {
  console.error(err?.stack || String(err))
  process.exit(1)
})
