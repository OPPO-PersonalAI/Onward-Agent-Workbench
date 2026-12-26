#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adversarial SMB / Network-Mapped-Drive Chaos & Stress Benchmark Harness (v4).
 *
 * Designed for iterative first-principles engineering:
 *   Benchmark -> Discover Gaps -> Fix -> Re-Benchmark -> Expand.
 *
 * Two execution modes:
 *   Mode A (`chaos` / `simulated`): Deterministic isolated Chaos Lab in OS temp
 *     dirs, testing real Onward TypeScript modules + compiled `out/main/` bundles
 *     across all 7 first-principles SMB/network-drive failure pillars
 *     (B1-1..B7-4, 39 checks). Cleans up all temporary directories, isolated
 *     `GIT_CONFIG_GLOBAL` files, and child processes in `finally` and on
 *     SIGINT/SIGTERM.
 *   Mode B (`live`, enabled via `--live-root <path>`): 100% READ-ONLY stress
 *     and latency benchmark against a live network-mapped workspace (28 checks).
 *     Never hardcodes user paths, never writes to `--live-root` or `~/.gitconfig`,
 *     enforces `GIT_OPTIONAL_LOCKS=0`, and audits before/after file hashes
 *     and mtimes.
 *
 * Usage:
 *   node --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs --mode simulated
 *   node --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs --only B1,B2-9,B7-3
 *   node --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs --mode all --live-root Z:\path\to\workspace
 *   node --experimental-strip-types test/autotest/bench-smb-netdrive-chaos.mjs --mode live --live-root Z:\path\to\workspace --iterations 3 --json test/autotest/results/smb-bench.json
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'

import * as safeDirMod from '../../electron/shared/git-safe-directory.ts'

// Linux production policy keeps `git cat-file --batch` disabled (`git-cat-file-batch-platform.ts`),
// so exercise the cross-platform batch lifecycle on Linux using `'darwin'` POSIX semantics.
const CHAOS_BATCH_PLATFORM = process.platform === 'linux' ? 'darwin' : process.platform

function canonicalSafeDirectoryPath(targetPath) {
  let resolved = targetPath
  if (process.platform !== 'win32') {
    try {
      resolved = realpathSync(targetPath)
    } catch {
      resolved = targetPath
    }
  }
  return resolved.replace(/\\/g, '/')
}
import * as fingerprintPolicyMod from '../../electron/shared/git-change-fingerprint-policy.ts'
import * as repoLinkfileSharedMod from '../../electron/shared/repo-manifest-linkfile.ts'
import * as outlineWalkerMod from '../../electron/shared/outline-tree-sitter-walker.ts'
import * as smbCompatMod from '../../electron/main/git-smb-compat.ts'
import * as smbRepoLinkfileMod from '../../electron/main/git-smb-repo-linkfile.ts'
import * as discoverFsMod from '../../electron/main/git-repo-discover-fs.ts'
import * as indexParserMod from '../../electron/main/git-index-parser.ts'
import * as largeFilePolicyMod from '../../electron/main/git-large-file-policy.ts'
import * as porcelainMod from '../../electron/main/git-porcelain-parse.ts'
import * as refsReaderMod from '../../electron/main/git-refs-reader-fs.ts'
import * as fastStatusMod from '../../electron/main/git-fast-status-engine.ts'
import * as catFileCoreMod from '../../electron/main/git-cat-file-batch-core.ts'
import * as fileBodyReaderMod from '../../electron/main/git-state-mirror-file-body-reader.ts'
import * as statGateMod from '../../electron/main/git-state-mirror-stat-gate.ts'
import * as workerCoreMod from '../../electron/main/git-state-mirror-worker-core.ts'
import * as fastMetaMod from '../../electron/main/git-state-mirror-fast-meta.ts'
import * as refsDigestMod from '../../electron/main/git-state-mirror-refs-digest.ts'
import * as fingerprintMod from '../../electron/main/git-state-mirror-change-fingerprint.ts'
import * as diffInvalidatorMod from '../../electron/main/git-diff-cache-invalidator.ts'
import * as historyCacheMod from '../../electron/main/git-history-cache.ts'
import * as autofetchProbesMod from '../../electron/main/git-autofetch-probes.ts'
import * as bypassFastpathMod from '../../electron/main/git-bypass-fastpath.ts'
import * as fsIndexMod from '../../electron/main/project-fs-index-core.ts'
import * as ripgrepCoreMod from '../../electron/main/ripgrep-search-core.ts'
import * as sqliteReadonlyMod from '../../electron/main/sqlite-readonly-policy.ts'
import * as imageWatchPolicyMod from '../../electron/main/image-watch-policy.ts'
import * as imageWatchManagerMod from '../../electron/main/image-watch-manager.ts'
import * as fileUrlMod from '../../electron/main/file-url-utils.ts'
import * as htmlPreviewPathMod from '../../electron/main/html-preview-path.ts'
import * as previewLinkDispatchMod from '../../src/utils/preview-link-dispatch.ts'
import * as gitDiffPathNormMod from '../../src/components/GitDiffViewer/gitDiffPathNormalize.ts'
import * as fileEntryPathMod from '../../src/utils/file-entry-path.ts'
import * as terminalCwdOscMod from '../../src/utils/terminal-cwd-osc.ts'
import * as terminalCommandMod from '../../src/utils/terminal-command.ts'

const SUITE_VERSION = '4.0.0'
const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const REPO_ROOT = resolve(__dirname, '..', '..')
const OUT_MAIN_DIR = resolve(REPO_ROOT, 'out', 'main')
const OUT_TREE_SITTER_DIR = resolve(REPO_ROOT, 'out', 'tree-sitter')
const execFileAsync = promisify(execFile)
const requireFromHere = createRequire(import.meta.url)

// ---------------------------------------------------------------------------
// Global cleanup registry (temp dirs, batch managers, workers, child procs)
// ---------------------------------------------------------------------------

const tempDirsToCleanup = new Set()
const disposablesToCleanup = new Set()

function trackTempDir(dirPath) {
  tempDirsToCleanup.add(dirPath)
  return dirPath
}

function trackDisposable(fn) {
  disposablesToCleanup.add(fn)
  return fn
}

async function cleanupAllTrackedResources() {
  for (const disposeFn of [...disposablesToCleanup]) {
    disposablesToCleanup.delete(disposeFn)
    try {
      await disposeFn()
    } catch {
      // Best-effort cleanup.
    }
  }
  if (tempDirsToCleanup.size > 0) {
    await sleep(250)
  }
  for (const dirPath of [...tempDirsToCleanup]) {
    tempDirsToCleanup.delete(dirPath)
    try {
      await rm(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      try {
        rmSync(dirPath, { recursive: true, force: true })
      } catch {
        // Ignore stubborn transient Windows handle errors on final exit.
      }
    }
  }
}

function cleanupSyncOnSignal() {
  for (const disposeFn of [...disposablesToCleanup]) {
    disposablesToCleanup.delete(disposeFn)
    try {
      disposeFn()
    } catch {
      // Best-effort sync cleanup.
    }
  }
  for (const dirPath of [...tempDirsToCleanup]) {
    tempDirsToCleanup.delete(dirPath)
    try {
      rmSync(dirPath, { recursive: true, force: true })
    } catch {
      // Best-effort sync cleanup.
    }
  }
}

process.on('SIGINT', () => {
  cleanupSyncOnSignal()
  process.exit(130)
})
process.on('SIGTERM', () => {
  cleanupSyncOnSignal()
  process.exit(143)
})

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`
Onward SMB / Network-Mapped-Drive Chaos & Stress Benchmark Harness v${SUITE_VERSION}

Options:
  --mode <chaos|simulated|live|all>   Execution mode (default: 'all' if --live-root is set, else 'chaos')
  --live-root <path>                  Live network-mapped workspace root for 100% read-only Mode B probing
  --only <ids>                        Comma-separated scenario IDs or prefixes (e.g. B1,B2-9,L2-11)
  --iterations <n>                    Iterations for repeated Mode B latency stress (default: 3)
  --json <file>                       Write full JSON scorecard to disk
  --json-stdout                       Emit JSON scorecard only to stdout
  --strict                            Exit non-zero if fail > 0, warn > 0, or leakedProcs > 0
  --no-fail-exit                      Exit 0 even when scenarios FAIL (for discovery runs)
  --help                              Show this help message
`.trim())
}

function parseCliArgs(argv) {
  const opts = {
    mode: null,
    liveRoot: null,
    only: null,
    iterations: 3,
    jsonFile: null,
    jsonStdout: false,
    strict: false,
    noFailExit: false,
    help: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--mode' && i + 1 < argv.length) {
      opts.mode = argv[++i]
    } else if (arg === '--live-root' && i + 1 < argv.length) {
      opts.liveRoot = argv[++i]
    } else if (arg === '--only' && i + 1 < argv.length) {
      opts.only = argv[++i]
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    } else if (arg === '--iterations' && i + 1 < argv.length) {
      opts.iterations = Math.max(1, Math.min(20, Number.parseInt(argv[++i], 10) || 3))
    } else if (arg === '--json' && i + 1 < argv.length) {
      opts.jsonFile = argv[++i]
    } else if (arg === '--json-stdout') {
      opts.jsonStdout = true
    } else if (arg === '--strict') {
      opts.strict = true
    } else if (arg === '--no-fail-exit') {
      opts.noFailExit = true
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }
  if (opts.mode === 'simulated') {
    opts.mode = 'chaos'
  }
  if (!opts.mode) {
    opts.mode = opts.liveRoot ? 'all' : 'chaos'
  }
  if (!['chaos', 'live', 'all'].includes(opts.mode)) {
    throw new Error(`Invalid --mode value: ${opts.mode} (expected chaos|simulated|live|all)`)
  }
  if ((opts.mode === 'live' || opts.mode === 'all') && !opts.liveRoot) {
    if (opts.mode === 'live') {
      throw new Error('--mode live requires --live-root <path>')
    }
    opts.mode = 'chaos'
  }
  return opts
}

function matchesOnlyFilter(scenarioId, onlyFilters) {
  if (!onlyFilters || onlyFilters.length === 0) return true
  const upper = scenarioId.toUpperCase()
  return onlyFilters.some((f) => upper === f || upper.startsWith(`${f}-`) || upper.startsWith(f))
}

// ---------------------------------------------------------------------------
// Shared environment, Git, math, and compiled out/main loader utilities
// ---------------------------------------------------------------------------

function buildCleanGitEnv(extra = {}) {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Onward Bench',
    GIT_AUTHOR_EMAIL: 'bench@example.invalid',
    GIT_COMMITTER_NAME: 'Onward Bench',
    GIT_COMMITTER_EMAIL: 'bench@example.invalid',
    ...extra
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  delete env.GIT_CEILING_DIRECTORIES
  delete env.GIT_INDEX_FILE
  return env
}

const CLEAN_GIT_ENV = buildCleanGitEnv()

function resolveGitBin() {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe'
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
  }
  return 'git'
}

const GIT_BIN = resolveGitBin()

function getGitVersion() {
  try {
    return execFileSync(GIT_BIN, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      env: CLEAN_GIT_ENV
    }).trim()
  } catch {
    return 'unavailable'
  }
}

async function runGit(cwd, args, options = {}) {
  const { stdout, stderr } = await execFileAsync(GIT_BIN, args, {
    cwd,
    env: options.env ?? CLEAN_GIT_ENV,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    timeout: options.timeout ?? 60_000
  })
  return { stdout, stderr }
}

async function runGitRaw(cwd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(GIT_BIN, args, {
      cwd,
      env: options.env ?? CLEAN_GIT_ENV,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      timeout: options.timeout ?? 60_000
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    return {
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? '')
    }
  }
}

async function initTempGitRepo(repoDir, initialFiles = { 'README.md': 'hello onward\n', 'src/app.ts': 'export const v = 1\n' }) {
  await mkdir(repoDir, { recursive: true })
  await runGit(repoDir, ['init', '-q', '-b', 'main'])
  // Write local repo config directly to avoid 5 extra EDR-taxed `git config` spawns per temp repo.
  const gitDir = join(repoDir, '.git')
  await appendFile(
    join(gitDir, 'config'),
    '\n[core]\n\tautocrlf = false\n\tsafecrlf = false\n[user]\n\tname = Onward Bench\n\temail = bench@example.invalid\n[commit]\n\tgpgsign = false\n',
    'utf8'
  )
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const fullPath = join(repoDir, relPath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, 'utf8')
  }
  await runGit(repoDir, ['add', '-A'])
  await runGit(repoDir, ['commit', '-q', '-m', 'initial commit'])
  let headOid = ''
  try {
    headOid = (await readFile(join(gitDir, 'refs', 'heads', 'main'), 'utf8')).trim()
  } catch {
    headOid = (await runGit(repoDir, ['rev-parse', 'HEAD'])).stdout.trim()
  }
  return { repoRoot: repoDir, gitDir, headOid }
}

function percentile(values, p) {
  if (!values || values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function roundMs(ms) {
  return Number(ms.toFixed(2))
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function loadCompiledGitUtils() {
  if (!existsSync(OUT_MAIN_DIR)) {
    return { available: false, gitUtilsChunk: null, mtimeIso: null, mod: null, reason: 'out/main missing' }
  }
  const chunk = readdirSync(OUT_MAIN_DIR).find((name) => /^git-utils-.*\.js$/.test(name))
  if (!chunk) {
    return { available: false, gitUtilsChunk: null, mtimeIso: null, mod: null, reason: 'git-utils chunk not found' }
  }
  const chunkPath = join(OUT_MAIN_DIR, chunk)
  const st = statSync(chunkPath)
  try {
    const mod = requireFromHere(chunkPath)
    return { available: true, gitUtilsChunk: chunk, mtimeIso: st.mtime.toISOString(), mod, reason: null }
  } catch (err) {
    return {
      available: false,
      gitUtilsChunk: chunk,
      mtimeIso: st.mtime.toISOString(),
      mod: null,
      reason: String(err?.message ?? err)
    }
  }
}

function resolveRgBinaryPath() {
  try {
    const pkg = requireFromHere('@vscode/ripgrep')
    if (pkg?.rgPath && existsSync(pkg.rgPath)) return pkg.rgPath
  } catch {
    // Fallback below.
  }
  return null
}

function makeFakeChildProcess() {
  class FakeChildProcess extends EventEmitter {
    constructor() {
      super()
      this.stdout = new PassThrough()
      this.stderr = new PassThrough()
      this.stdin = new PassThrough()
      this.killed = false
      this.exitCode = null
      this.signalCode = null
      this.pid = Math.floor(10000 + Math.random() * 50000)
      // Simulate real `git cat-file --batch` exiting cleanly with code 0 when stdin closes (EOF).
      const exitOnEof = () => {
        if (this.exitCode === null && this.signalCode === null) {
          this.exitCode = 0
          this.emit('exit', 0, null)
          this.emit('close', 0, null)
        }
      }
      this.stdin.once('finish', exitOnEof)
      this.stdin.once('close', exitOnEof)
    }
    kill(signal = 'SIGTERM') {
      if (this.exitCode !== null || this.signalCode !== null) return false
      this.killed = true
      this.signalCode = signal
      this.emit('exit', null, signal)
      this.emit('close', null, signal)
      return true
    }
  }
  return new FakeChildProcess()
}

function isFakeProcTerminated(proc) {
  return Boolean(proc && (proc.killed || proc.exitCode !== null || proc.signalCode !== null))
}

async function runScenario(meta, fn) {
  const startedAt = performance.now()
  try {
    const res = await fn()
    const elapsed = roundMs(performance.now() - startedAt)
    const samples = Array.isArray(res.latencySamples) && res.latencySamples.length > 0
      ? res.latencySamples
      : [elapsed]
    return {
      id: meta.id,
      pillar: meta.pillar,
      mode: meta.mode,
      title: meta.title,
      status: res.status ?? 'PASS',
      latencyMs: res.latencyMs !== undefined ? roundMs(res.latencyMs) : elapsed,
      p95Ms: res.p95Ms !== undefined ? roundMs(res.p95Ms) : percentile(samples, 95),
      spawns: res.spawns ?? 0,
      stats: res.stats ?? 0,
      detail: res.detail ?? 'ok',
      metrics: res.metrics ?? {},
      newGapFound: res.newGapFound ?? null
    }
  } catch (err) {
    const elapsed = roundMs(performance.now() - startedAt)
    const msg = err instanceof Error ? err.message : String(err)
    return {
      id: meta.id,
      pillar: meta.pillar,
      mode: meta.mode,
      title: meta.title,
      status: 'FAIL',
      latencyMs: elapsed,
      p95Ms: elapsed,
      spawns: 0,
      stats: 0,
      detail: `Uncaught error: ${msg}`,
      metrics: {},
      newGapFound: `Unhandled exception in ${meta.id}: ${msg}`
    }
  }
}

// ===========================================================================
// MODE A: DETERMINISTIC ISOLATED CHAOS LAB (15 Scenarios across 7 Pillars)
// ===========================================================================

function buildChaosScenarios(compiledGitUtils) {
  const scenarios = []

  // -------------------------------------------------------------------------
  // Pillar 1: SMB2 Cache Coherence & Split-Brain
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B1-1',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'Atomic .git/HEAD swap + 10s SMB2 stale/corrupt HEAD split-brain',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-1-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'src/voice.c': 'int v = 1;\n',
        'README.md': 'init\n'
      })
      const gaps = []
      let spawns = 0
      let stats = 0

      // Layer 1: parseHeadRefTarget + probeRepoStatSnapshot on corrupt HEAD
      const healthySnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      stats += healthySnap.statCount
      if (!healthySnap.components.activeRef.startsWith('refs/heads/main|')) {
        gaps.push(`Expected healthy activeRef for main, got ${healthySnap.components.activeRef}`)
      }

      const originalHeadRaw = await readFile(join(gitDir, 'HEAD'))
      // Simulate SMB split-brain corrupt/empty HEAD (zero bytes / NUL bytes)
      await writeFile(join(gitDir, 'HEAD'), Buffer.from('\0\0\0\0'))
      const corruptSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      stats += corruptSnap.statCount
      const parsedCorrupt = statGateMod.parseHeadRefTarget('\0\0\0\0')
      if (parsedCorrupt.refTarget !== null) {
        gaps.push('parseHeadRefTarget did not reject NUL-corrupted HEAD')
      }
      if (corruptSnap.statCount >= healthySnap.statCount) {
        gaps.push(`Corrupt HEAD statCount (${corruptSnap.statCount}) did not drop below healthy (${healthySnap.statCount})`)
      }

      // Layer 2: Remote SMB split-brain >12s quiet backoff policy check
      const backoffFn =
        workerCoreMod.computeRemoteHeadSplitBrainBackoffMs ??
        statGateMod.computeRemoteHeadSplitBrainBackoffMs ??
        null
      const signalFn = workerCoreMod.isRemoteHeadSplitBrainSignal ?? null
      const remainingFn = workerCoreMod.getRemainingRemoteHeadQuietBackoffMs ?? null
      const backoffConst =
        workerCoreMod.SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS ??
        statGateMod.SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS ??
        null
      let remoteBackoffMs = null
      let localBackoffMs = null
      if (typeof backoffFn === 'function') {
        const splitBrainRemote = typeof signalFn === 'function'
          ? signalFn({ isRemote: true, refsReadError: true, statGateHeadInvalid: true, hasKnownBranch: true })
          : true
        const splitBrainLocal = typeof signalFn === 'function'
          ? signalFn({ isRemote: false, refsReadError: true, statGateHeadInvalid: true, hasKnownBranch: true })
          : false
        if (!splitBrainRemote) {
          gaps.push('isRemoteHeadSplitBrainSignal returned false for remote invalid HEAD with known branch')
        }
        if (splitBrainLocal) {
          gaps.push('isRemoteHeadSplitBrainSignal returned true for local drive')
        }
        remoteBackoffMs = backoffFn({ isRemote: true, splitBrainDetected: splitBrainRemote })
        localBackoffMs = backoffFn({ isRemote: false, splitBrainDetected: true })
        if (!(remoteBackoffMs >= 12_000)) {
          gaps.push(`Remote SMB HEAD split-brain backoff (${remoteBackoffMs}ms) does not exceed 12s (Windows SMB cache TTL is 10s)`)
        }
        if (localBackoffMs !== 0) {
          gaps.push(`Local repo should not pay SMB HEAD split-brain backoff (got ${localBackoffMs}ms)`)
        }
        if (typeof remainingFn === 'function') {
          const rem = remainingFn(100_000 + remoteBackoffMs, 105_000, true)
          if (rem !== remoteBackoffMs - 5_000) {
            gaps.push(`getRemainingRemoteHeadQuietBackoffMs returned ${rem}, expected ${remoteBackoffMs - 5_000}`)
          }
        }
      } else if (typeof backoffConst === 'number') {
        remoteBackoffMs = backoffConst
        if (!(backoffConst >= 12_000)) {
          gaps.push(`SMB_HEAD_SPLIT_BRAIN_QUIET_BACKOFF_MS (${backoffConst}ms) < 12000ms`)
        }
      } else {
        gaps.push('Missing remote SMB .git/HEAD split-brain >12s quiet-backoff helper in worker-core/stat-gate')
      }

      // Layer 3: isInvalidHeadObjectError pure classifier check
      const isInvalidHeadFn = safeDirMod.isInvalidHeadObjectError ?? null
      if (typeof isInvalidHeadFn !== 'function') {
        gaps.push('Missing isInvalidHeadObjectError() in electron/shared/git-safe-directory.ts')
      } else {
        const pos = isInvalidHeadFn("fatal: invalid object name 'HEAD'.\n")
        const posErr = isInvalidHeadFn(new Error("Command failed: git cat-file -s HEAD:a.c\nfatal: invalid object name 'HEAD'."))
        const neg = isInvalidHeadFn("fatal: Not a valid object name HEAD:nonexistent.c")
        if (!pos || !posErr || neg) {
          gaps.push(`isInvalidHeadObjectError classification mismatch (pos=${pos}, posErr=${posErr}, neg=${neg})`)
        }
      }

      // Layer 4: Unborn repo + staged file, plus corrupt HEAD + staged file via compiled git-utils
      await writeFile(join(gitDir, 'HEAD'), originalHeadRaw)
      await writeFile(join(repoRoot, 'src/voice.c'), 'int v = 2;\n', 'utf8')
      await runGit(repoRoot, ['add', 'src/voice.c'])
      spawns += 1

      // Simulate stale cat-file --batch returning missing on HEAD: ref, verifying recycle works
      let batchSpawns = 0
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        spawnFn: (...args) => {
          batchSpawns += 1
          return spawn(...args)
        }
      })
      trackDisposable(() => batchMgr.disposeAll())

      // Warm batch daemon on real HEAD:src/voice.c
      const warmObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:src/voice.c')
      if (!warmObj.found || warmObj.data.toString('utf8') !== 'int v = 1;\n') {
        gaps.push(`Warm batch readObject failed: found=${warmObj.found}`)
      }
      // Commit on a new branch with new file, then dispose and verify fresh batch sees it
      await runGit(repoRoot, ['checkout', '-q', '-b', 'next-branch'])
      await writeFile(join(repoRoot, 'src/voice.c'), 'int v = 3;\n', 'utf8')
      await runGit(repoRoot, ['add', 'src/voice.c'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'second commit'])
      spawns += 3

      // Test whether compiled getGitFileContent handles corrupt HEAD gracefully AND recovers after HEAD heals
      let corruptFileContentResult = null
      let unbornFileContentResult = null
      let healedDiffResult = null
      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        // 4a: Genuinely unborn repo with staged file
        const unbornDir = join(root, 'unborn-repo')
        await mkdir(unbornDir, { recursive: true })
        await runGit(unbornDir, ['init', '-q', '-b', 'main'])
        await appendFile(join(unbornDir, '.git', 'config'), '\n[core]\n\tautocrlf = false\n\tsafecrlf = false\n', 'utf8')
        await writeFile(join(unbornDir, 'first.c'), 'int first = 1;\n', 'utf8')
        await runGit(unbornDir, ['add', 'first.c'])
        spawns += 2
        unbornFileContentResult = await gu.getGitFileContent(
          unbornDir,
          { filename: 'first.c', status: 'M', changeType: 'staged' },
          unbornDir
        )
        if (!unbornFileContentResult?.success || unbornFileContentResult.originalContent !== '') {
          gaps.push(
            `Unborn repo staged getGitFileContent failed or returned non-empty originalContent: ${unbornFileContentResult?.error ?? 'ok'}`
          )
        }

        // 4b: Temporarily corrupt HEAD on repo with staged modification
        await writeFile(join(repoRoot, 'src/voice.c'), 'int v = 4;\n', 'utf8')
        await runGit(repoRoot, ['add', 'src/voice.c'])
        spawns += 1
        const savedNextHead = await readFile(join(gitDir, 'HEAD'))
        await writeFile(join(gitDir, 'HEAD'), Buffer.from('ref: refs/heads/nonexistent-branch-for-split-brain\n'))
        corruptFileContentResult = await gu.getGitFileContent(
          repoRoot,
          { filename: 'src/voice.c', status: 'M', changeType: 'staged' },
          repoRoot
        )
        const rawStderrLeaked =
          typeof corruptFileContentResult?.error === 'string' &&
          corruptFileContentResult.error.includes('cat-file -s') &&
          corruptFileContentResult.error.includes('Command failed:')
        if (rawStderrLeaked) {
          gaps.push('Corrupt/unresolvable HEAD leaked raw `Command failed: git cat-file -s` error to UI')
        }
        // Restore HEAD and confirm immediate recovery
        await writeFile(join(gitDir, 'HEAD'), savedNextHead)
        gu.invalidateGitDiffCache(repoRoot, 'manual')
        healedDiffResult = await gu.getGitDiff(repoRoot)
        const healedContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'src/voice.c', status: 'M', changeType: 'staged' },
          repoRoot
        )
        if (!healedDiffResult?.success || !healedContent?.success || healedContent.originalContent !== 'int v = 3;\n') {
          gaps.push(`Post-heal recovery failed: diff=${healedDiffResult?.success}, content=${healedContent?.success}`)
        }
      }

      batchMgr.disposeAll()
      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: spawns + batchSpawns,
        stats,
        detail: gaps.length === 0
          ? `Split-brain HEAD detected (statCount ${healthySnap.statCount}->${corruptSnap.statCount}), remoteBackoff=${remoteBackoffMs}ms, recovered cleanly`
          : gaps.join(' | '),
        metrics: {
          healthyStatCount: healthySnap.statCount,
          corruptStatCount: corruptSnap.statCount,
          remoteBackoffMs,
          localBackoffMs,
          hasIsInvalidHeadHelper: typeof isInvalidHeadFn === 'function',
          unbornHandled: unbornFileContentResult?.success ?? null,
          corruptError: corruptFileContentResult?.error ?? null,
          healedOk: healedDiffResult?.success ?? null
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B1-2',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'git gc --prune=now + git pack-refs --all mid-flight while cat-file --batch & refs-digest are live',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-2-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'data.txt': 'version-0\n'
      })
      const gaps = []
      let spawns = 0

      // Create 6 loose commits and 4 loose branches
      for (let i = 1; i <= 6; i += 1) {
        await writeFile(join(repoRoot, 'data.txt'), `version-${i}\n`, 'utf8')
        await runGit(repoRoot, ['add', 'data.txt'])
        await runGit(repoRoot, ['commit', '-q', '-m', `commit ${i}`])
        spawns += 2
        if (i <= 4) {
          await runGit(repoRoot, ['branch', `topic-${i}`])
          spawns += 1
        }
      }

      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())

      // Warm batch daemon & initial refs-digest
      const preObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt')
      const preDigest = await refsDigestMod.buildMirrorRefsDigest(gitDir)
      const preRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (!preObj.found || preObj.data.toString('utf8') !== 'version-6\n') {
        gaps.push('Pre-GC batch read failed')
      }

      // Run aggressive git gc + pack-refs --all while batch process stays alive!
      await runGit(repoRoot, ['pack-refs', '--all'])
      await runGit(repoRoot, ['gc', '--prune=now', '--quiet'])
      spawns += 2

      // Immediately read existing blob through the SAME live batch daemon
      const postGcObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt')
      const postTopicObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'topic-3:data.txt')
      const postDigest = await refsDigestMod.buildMirrorRefsDigest(gitDir)
      const postRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })

      if (!postGcObj.found || postGcObj.data.toString('utf8') !== 'version-6\n') {
        gaps.push(`Live cat-file --batch failed after git gc --prune=now (found=${postGcObj.found})`)
      }
      if (!postTopicObj.found || postTopicObj.data.toString('utf8') !== 'version-3\n') {
        gaps.push(`Live cat-file --batch failed to resolve packed ref topic-3 after pack-refs --all`)
      }
      if (!postRefs.ok || postRefs.branch !== 'main' || postRefs.branchOid !== preRefs.branchOid) {
        gaps.push(`readGitRefsFs failed after pack-refs --all (ok=${postRefs.ok}, branch=${postRefs.branch})`)
      }
      if (postDigest.digest !== preDigest.digest) {
        gaps.push(`refsDigest drifted across lossless pack-refs --all (${preDigest.digest} != ${postDigest.digest})`)
      }
      if (postDigest.packedRefsToken === 'missing') {
        gaps.push('packedRefsToken stayed missing after pack-refs --all')
      }

      // Commit one more loose object after gc and verify live batch reads it too
      await writeFile(join(repoRoot, 'data.txt'), 'version-11-post-gc\n', 'utf8')
      await runGit(repoRoot, ['add', 'data.txt'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'post-gc commit'])
      spawns += 2
      const postCommitObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt')
      const postCommitDigest = await refsDigestMod.buildMirrorRefsDigest(gitDir)
      if (!postCommitObj.found || postCommitObj.data.toString('utf8') !== 'version-11-post-gc\n') {
        gaps.push(`Live cat-file --batch missed post-gc commit object (found=${postCommitObj.found})`)
      }
      if (postCommitDigest.digest === postDigest.digest) {
        gaps.push('refsDigest did not change after post-gc commit')
      }

      batchMgr.disposeAll()
      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: preDigest.refCount + postDigest.refCount,
        detail: gaps.length === 0
          ? `pack-refs + gc --prune=now survived live (refs=${postDigest.refCount}, loose ${preDigest.looseRefCount}->${postDigest.looseRefCount}, digest invariant across repack)`
          : gaps.join(' | '),
        metrics: {
          preLooseRefs: preDigest.looseRefCount,
          postLooseRefs: postDigest.looseRefCount,
          refCount: postDigest.refCount,
          digestInvariantAcrossPack: postDigest.digest === preDigest.digest
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B1-3',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'Rapid branch/commit churn (A->B->C->detached->A x10) with concurrent diff/history/content reads',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-3-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'app.ts': 'export const rev = "init"\n'
      })
      const gaps = []
      let spawns = 0
      const stepLatencies = []

      await runGit(repoRoot, ['checkout', '-q', '-b', 'branch-a'])
      await runGit(repoRoot, ['branch', 'branch-b'])
      await runGit(repoRoot, ['branch', 'branch-c'])
      spawns += 3

      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())

      const sequence = ['branch-a', 'branch-b', 'branch-c', 'detached', 'branch-a']
      for (let round = 0; round < 2; round += 1) {
        for (let idx = 0; idx < sequence.length; idx += 1) {
          const stepStart = performance.now()
          const target = sequence[idx]
          const marker = `round-${round}-step-${idx}-${target}`
          if (target === 'detached') {
            const headSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim()
            await runGit(repoRoot, ['checkout', '-q', '--detach', headSha])
            spawns += 2
          } else {
            await runGit(repoRoot, ['checkout', '-q', target])
            await writeFile(join(repoRoot, 'app.ts'), `export const rev = "${marker}"\n`, 'utf8')
            await runGit(repoRoot, ['add', 'app.ts'])
            await runGit(repoRoot, ['commit', '-q', '-m', marker])
            spawns += 3
          }

          const tasks = [
            refsReaderMod.readGitRefsFs({ gitDir, repoRoot }),
            refsDigestMod.buildMirrorRefsDigest(gitDir),
            batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:app.ts')
          ]
          if (compiledGitUtils.available && compiledGitUtils.mod) {
            compiledGitUtils.mod.invalidateGitDiffCache(repoRoot, 'mirror')
            tasks.push(
              compiledGitUtils.mod.getGitDiff(repoRoot),
              compiledGitUtils.mod.getGitHistory(repoRoot, 10, 0),
              compiledGitUtils.mod.getGitFileContent(
                repoRoot,
                { filename: 'app.ts', status: 'M', changeType: 'unstaged' },
                repoRoot
              )
            )
          }
          const settled = await Promise.all(tasks)
          const [refsRes, _digestRes, batchRes] = settled
          if (!refsRes.ok) {
            gaps.push(`readGitRefsFs failed on ${marker}: ${refsRes.capabilities?.fallbackReason}`)
          }
          if (!batchRes.found) {
            gaps.push(`batch readObject returned missing on ${marker}`)
          }
          if (target !== 'detached') {
            const expectedText = `export const rev = "${marker}"\n`
            if (refsRes.branch !== target) {
              gaps.push(`Stale branch on ${marker}: got ${refsRes.branch}, expected ${target}`)
            }
            if (batchRes.data.toString('utf8') !== expectedText) {
              gaps.push(`Stale batch blob on ${marker}`)
            }
          } else if (!refsRes.isDetached) {
            gaps.push(`Expected detached HEAD on ${marker}`)
          }
          stepLatencies.push(performance.now() - stepStart)
        }
      }

      batchMgr.disposeAll()
      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: stepLatencies.length * 3,
        p95Ms: percentile(stepLatencies, 95),
        detail: gaps.length === 0
          ? `10 rapid branch/commit/detached transitions with concurrent reads: 0 stale leaks, p95=${percentile(stepLatencies, 95)}ms`
          : gaps.slice(0, 3).join(' | '),
        metrics: {
          steps: stepLatencies.length,
          p50Ms: percentile(stepLatencies, 50),
          p95Ms: percentile(stepLatencies, 95),
          maxMs: percentile(stepLatencies, 100)
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B1-4',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'SMB2 FileNotFoundCacheLifetime=5s negative-cache simulation (transient ENOENT recovery)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-4-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'a.txt': 'hello\n'
      })
      const gaps = []

      // 1. Fingerprint statPath returning ENOENT (null) transiently -> then visible
      const parsed = {
        branch: 'main',
        branchOid: '1111111111111111111111111111111111111111',
        ahead: 0,
        behind: 0,
        status: 'untracked',
        files: [{ filename: 'newly-created.txt', status: '?', changeType: 'untracked' }]
      }
      const fpMissing = await fingerprintMod.buildMirrorChangeFingerprintFromParsed(repoRoot, parsed, {
        isWindowsSmb: true,
        statPath: async () => null
      })
      const fpVisible = await fingerprintMod.buildMirrorChangeFingerprintFromParsed(repoRoot, parsed, {
        isWindowsSmb: true,
        statPath: async () => ({ mtimeNs: 1_700_000_000_000_000_000n, size: 12n, mode: 33188n })
      })
      if (fpMissing.missingCount !== 1 || fpVisible.missingCount !== 0 || fpMissing.fingerprint === fpVisible.fingerprint) {
        gaps.push('Fingerprint did not recover when newly-created file emerged from SMB negative cache')
      }

      // 2. Transient missing loose ref file (HEAD points to brand-new branch ref not yet visible over SMB)
      const headPath = join(gitDir, 'HEAD')
      const mainRefPath = join(gitDir, 'refs', 'heads', 'main')
      const savedHead = await readFile(headPath, 'utf8')
      const mainOid = (await readFile(mainRefPath, 'utf8')).trim()
      const newRefPath = join(gitDir, 'refs', 'heads', 'smb-new-branch')
      await writeFile(headPath, 'ref: refs/heads/smb-new-branch\n', 'utf8')

      const refsDuringNegCache = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      // Once negative cache expires and loose ref appears on disk:
      await writeFile(newRefPath, `${mainOid}\n`, 'utf8')
      const refsAfterAppear = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      await writeFile(headPath, savedHead, 'utf8')

      if (!refsAfterAppear.ok || refsAfterAppear.branch !== 'smb-new-branch' || refsAfterAppear.branchOid !== mainOid) {
        gaps.push(`readGitRefsFs did not recover after transient missing loose ref appeared (ok=${refsAfterAppear.ok}, oid=${refsAfterAppear.branchOid})`)
      }

      // 3. Transient ENOENT in resolveWindowsSmbUncPath must use short 3s TTL, not 60s
      let nowMs = 1_000_000
      let callCount = 0
      smbCompatMod.clearWindowsSmbUncCache()
      try {
        const enoentUnc = smbCompatMod.resolveWindowsSmbUncPath('Z:\\negcache\\repo', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: () => {
            callCount += 1
            if (callCount === 1) {
              const err = new Error('ENOENT')
              err.code = 'ENOENT'
              throw err
            }
            return '\\\\fileserver\\share\\negcache\\repo'
          }
        })
        nowMs += 3_500 // Past 3s transient TTL (well below 60s normal TTL)
        const recoveredUnc = smbCompatMod.resolveWindowsSmbUncPath('Z:\\negcache\\repo', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: () => {
            callCount += 1
            return '\\\\fileserver\\share\\negcache\\repo'
          }
        })
        if (enoentUnc !== null || recoveredUnc !== '//fileserver/share/negcache/repo') {
          gaps.push(`UNC negative-cache recovery failed (first=${enoentUnc}, recovered=${recoveredUnc})`)
        }
      } finally {
        smbCompatMod.clearWindowsSmbUncCache()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: 4,
        detail: gaps.length === 0
          ? `Transient ENOENT recovered cleanly across fingerprint, loose-ref reader (initial oid=${refsDuringNegCache.branchOid}), and 3s UNC TTL`
          : gaps.join(' | '),
        metrics: {
          duringNegCacheBranchOid: refsDuringNegCache.branchOid,
          recoveredBranchOid: refsAfterAppear.branchOid,
          uncTransientTtlMs: smbCompatMod.SMB_UNC_TRANSIENT_ERROR_TTL_MS
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 2: POSIX vs Windows Metadata & Namespace Mismatches
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B2-1',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Linux ext4 1ns mtime vs 100ns FILETIME + 100755->100644 + SMB clock skew (+/-30s)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-1-')))
      const initialFiles = {}
      for (let i = 0; i < 60; i += 1) {
        initialFiles[`scripts/tool-${String(i).padStart(2, '0')}.sh`] = `#!/bin/sh\necho tool ${i}\n`
      }
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), initialFiles)
      const gaps = []
      let spawns = 0

      // Mark scripts as 100755 executable in index and set Linux-style core.filemode=true!
      const scriptNames = Object.keys(initialFiles)
      await runGit(repoRoot, ['update-index', '--chmod=+x', ...scriptNames])
      await runGit(repoRoot, ['commit', '-q', '-m', 'chmod +x scripts'])
      await runGit(repoRoot, ['config', 'core.filemode', 'true'])
      await runGit(repoRoot, ['config', 'core.checkstat', 'default'])
      spawns += 4

      // Inject +/-30s SMB clock skew across half the files
      const nowSec = Date.now() / 1000
      for (let i = 0; i < scriptNames.length; i += 1) {
        const delta = i % 2 === 0 ? 30 : -30
        await utimes(join(repoRoot, scriptNames[i]), nowSec + delta, nowSec + delta)
      }

      // 1. Verify SMB worktree hardening args inject checkstat=minimal & filemode=false
      const hardenedRes = smbCompatMod.applyWindowsSmbReadOnlyWorktreeArgs(
        ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '--branch', '-z'],
        repoRoot,
        {
          platform: 'win32',
          nativeRealpathSync: () => '\\\\fileserver\\share\\repo'
        }
      )
      const hardenedArgs = hardenedRes.args
      const hasCheckstatMinimal = hardenedRes.applied && hardenedArgs.includes('core.checkstat=minimal')
      const hasFilemodeFalse = hardenedRes.applied && hardenedArgs.includes('core.filemode=false')
      if (!hasCheckstatMinimal || !hasFilemodeFalse) {
        gaps.push(`Hardened SMB worktree args missing checkstat=minimal or filemode=false: ${hardenedArgs.join(' ')}`)
      }

      // 2. Run real git status with hardened args -> must report 0 false-positive mode diffs!
      const t0 = performance.now()
      const statusOut = await runGit(repoRoot, hardenedArgs)
      const statusMs = performance.now() - t0
      spawns += 1
      const dirtyEntries = statusOut.stdout
        .split('\0')
        .filter((line) => line.length > 0 && !line.startsWith('# '))
      if (dirtyEntries.length !== 0) {
        gaps.push(`Expected 0 mode/skew diffs with SMB hardened args, got ${dirtyEntries.length}`)
      }
      if (statusMs > 2000) {
        gaps.push(`Hardened SMB status took ${roundMs(statusMs)}ms (>2000ms budget)`)
      }

      // 3. Verify stat-gate excludes ctime/atime metadata churn
      const tokA = statGateMod.formatStatGateEntryToken({ mtimeNs: 1000n, size: 64n, mode: 33261n, kind: 'file', ctimeNs: 1n })
      const tokB = statGateMod.formatStatGateEntryToken({ mtimeNs: 1000n, size: 64n, mode: 33261n, kind: 'file', ctimeNs: 999999n })
      if (tokA !== tokB) {
        gaps.push('formatStatGateEntryToken leaked ctime into token')
      }

      // 4. Verify stat-gate racy-git guard catches future-skewed index mtime (+30s SMB clock skew)
      const futureSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      const racyDecision = statGateMod.decideReconcileStatGate({
        repoRoot,
        trigger: 'reconcile',
        force: false,
        watcherHealth: 'healthy',
        priorState: {
          cwd: repoRoot,
          repoRoot,
          repoName: 'repo',
          branch: 'main',
          branchOid: '1111111111111111111111111111111111111111',
          refsDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          ahead: 0,
          behind: 0,
          status: 'clean',
          files: [],
          capturedAt: Date.now(),
          changeFingerprint: 'fp-1',
          generation: 1,
          repoProbe: 'ok'
        },
        baseline: {
          repoRoot,
          repoRootKey: statGateMod.normalizeStatGateRepoKey(repoRoot),
          gitDir,
          gitDirKey: statGateMod.normalizeStatGateRepoKey(gitDir),
          lastFullStatusAt: Date.now(),
          changeFingerprint: 'fp-1',
          branchOid: '1111111111111111111111111111111111111111',
          refsDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          trackedFiles: [],
          trackedParentDirs: [],
          snapshot: { ...futureSnap, indexMtimeMs: Date.now() + 30_000 }
        },
        currentSnapshot: { ...futureSnap, indexMtimeMs: Date.now() + 30_000 },
        now: Date.now(),
        hasSubmodules: false
      })
      if (racyDecision.action !== 'bypass-racy-git-index') {
        gaps.push(`Expected future-skewed +30s index mtime to trigger bypass-racy-git-index, got ${racyDecision.action}`)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: futureSnap.statCount + scriptNames.length,
        latencyMs: statusMs,
        detail: gaps.length === 0
          ? `60 executable (100755) files with core.filemode=true & +/-30s skew: 0 false diffs in ${roundMs(statusMs)}ms; future-skew racy guard verified`
          : gaps.join(' | '),
        metrics: {
          fileCount: scriptNames.length,
          falseDiffs: dirtyEntries.length,
          statusMs: roundMs(statusMs),
          racyDecision: racyDecision.action
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-2',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Tracked 120000 Unix symlinks + 160000 gitlink + special/UTF-8 names + directory EISDIR guard',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-2-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'target.txt': 'symlink target content\n',
        'dir with [spaces] #1/café_file.c': 'int cafe = 42;\n'
      })
      const gaps = []
      let spawns = 0

      // Create a tracked 120000 Unix symlink directly in Git index (works without Windows admin privilege!)
      const linkTargetFile = join(root, 'link-target-payload.txt')
      await writeFile(linkTargetFile, 'target.txt', 'utf8')
      const blobSha = (await runGit(repoRoot, ['hash-object', '-w', linkTargetFile])).stdout.trim()
      await runGit(repoRoot, ['update-index', '--add', '--cacheinfo', `120000,${blobSha},unix-link.txt`])
      await writeFile(join(repoRoot, 'unix-link.txt'), 'target.txt', 'utf8')
      // Add a tracked 160000 gitlink entry in index
      const headSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim()
      await mkdir(join(repoRoot, 'nested-submod'), { recursive: true })
      await runGit(repoRoot, ['update-index', '--add', '--cacheinfo', `160000,${headSha},nested-submod`])
      await runGit(repoRoot, ['commit', '-q', '-m', 'add 120000 symlink and 160000 gitlink'])
      spawns += 5

      // 1. Verify zero-spawn gitlink discovery from binary .git/index
      const gitlinks = await bypassFastpathMod.resolveGitlinkRelPathsFastPath({
        repoRoot,
        gitDir,
        gitExecutable: GIT_BIN,
        cliFallback: async () => {
          throw new Error('Should not invoke CLI fallback for standard index')
        }
      })
      if (gitlinks.source !== 'index-fastpath' || !gitlinks.paths.includes('nested-submod')) {
        gaps.push(`resolveGitlinkRelPathsFastPath missed 160000 gitlink: ${JSON.stringify(gitlinks)}`)
      }

      // 2. Modify special filename + symlink file, test compiled getGitDiff & getGitFileContent (incl. EISDIR on dir!)
      await writeFile(join(repoRoot, 'dir with [spaces] #1/café_file.c'), 'int cafe = 99;\n', 'utf8')
      await writeFile(join(repoRoot, 'unix-link.txt'), 'other-target.txt', 'utf8')

      let eisdirCount = 0
      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        const diffRes = await gu.getGitDiff(repoRoot)
        if (!diffRes?.success) {
          gaps.push(`getGitDiff failed on repo with 120000 symlink + 160000 gitlink: ${diffRes?.error}`)
        }
        const specialContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'dir with [spaces] #1/café_file.c', status: 'M', changeType: 'unstaged' },
          repoRoot
        )
        if (!specialContent?.success || !specialContent.modifiedContent.includes('99')) {
          gaps.push(`getGitFileContent failed on special/UTF-8 filename: ${specialContent?.error}`)
        }
        const symlinkContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'unix-link.txt', status: 'M', changeType: 'unstaged' },
          repoRoot
        )
        if (!symlinkContent?.success) {
          gaps.push(`getGitFileContent failed on tracked 120000 symlink: ${symlinkContent?.error}`)
        }
        // Directory path MUST NOT throw raw EISDIR!
        const dirContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'dir with [spaces] #1', status: '?', changeType: 'untracked' },
          repoRoot
        )
        if (typeof dirContent?.error === 'string' && /\bEISDIR\b/i.test(dirContent.error)) {
          eisdirCount += 1
          gaps.push(`getGitFileContent leaked raw EISDIR on directory entry: ${dirContent.error}`)
        }
      }

      // 3. Windows case-collision normalization check
      const c1 = gitDiffPathNormMod.normalizeComparableGitPath('Z:\\Repo\\Src\\App.ts', 'win32')
      const c2 = gitDiffPathNormMod.normalizeComparableGitPath('z:/repo/src/app.ts', 'win32')
      if (c1 !== c2) {
        gaps.push(`Win32 case-insensitive comparable path mismatch: ${c1} !== ${c2}`)
      }
      const p1 = gitDiffPathNormMod.normalizeComparableGitPath('/repo/Src/App.ts', 'linux')
      const p2 = gitDiffPathNormMod.normalizeComparableGitPath('/repo/src/app.ts', 'linux')
      if (p1 === p2) {
        gaps.push('Linux comparable path collapsed case-distinct filenames')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 4,
        detail: gaps.length === 0
          ? `120000 symlink, 160000 gitlink (0-spawn), UTF-8/bracket path, directory guard (EISDIR=${eisdirCount}), and win32/linux case rules verified`
          : gaps.join(' | '),
        metrics: {
          eisdirCount,
          gitlinkSource: gitlinks.source,
          gitlinkCount: gitlinks.paths.length
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-3',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Full dubious-ownership subcommand torture (16 RO allowed, 17 mutating rejected, batch EPIPE race)',
    run: async () => {
      const gaps = []
      const readOnlyCmds = [
        ['status', '--porcelain=2', '--branch', '-z'],
        ['diff', '--numstat', '-z'],
        ['diff', '--cached', '--numstat', '-z'],
        ['diff', '1111111', '2222222'],
        ['log', '-n', '50'],
        ['rev-list', '--count', 'HEAD'],
        ['show', 'HEAD:README.md'],
        ['cat-file', '--batch'],
        ['cat-file', '-s', 'HEAD:README.md'],
        ['ls-files', '-s', '-z'],
        ['ls-tree', 'HEAD'],
        ['rev-parse', '--show-toplevel'],
        ['symbolic-ref', '--short', 'HEAD'],
        ['for-each-ref'],
        ['branch', '--list'],
        ['config', '--get', 'remote.origin.url'],
        ['remote', 'get-url', 'origin'],
        ['submodule', 'status', '--recursive']
      ]
      const mutatingCmds = [
        ['add', '-A'],
        ['reset', '--hard', 'HEAD'],
        ['checkout', 'main'],
        ['switch', 'main'],
        ['restore', 'a.txt'],
        ['clean', '-fd'],
        ['commit', '-m', 'x'],
        ['stash', 'push'],
        ['fetch', 'origin'],
        ['pull', '--ff-only'],
        ['push', 'origin', 'main'],
        ['merge', 'other'],
        ['rebase', 'main'],
        ['update-index', '--refresh'],
        ['config', '--global', '--add', 'safe.directory', 'Z:/repo'],
        ['branch', '-D', 'old'],
        ['remote', 'add', 'upstream', 'https://example.invalid/r.git']
      ]

      for (const cmd of readOnlyCmds) {
        if (!safeDirMod.isReadOnlyGitSubcommand(cmd)) {
          gaps.push(`Read-only command rejected: git ${cmd.join(' ')}`)
        }
        const hardened = safeDirMod.buildHardenedReadOnlyGitArgs('\\\\fileserver\\share\\repo', cmd, 'win32')
        if (hardened[1] !== 'safe.directory=%(prefix)///fileserver/share/repo') {
          gaps.push(`Hardened args missing UNC %(prefix)/ for git ${cmd[0]}`)
        }
      }
      for (const cmd of mutatingCmds) {
        if (safeDirMod.isReadOnlyGitSubcommand(cmd)) {
          gaps.push(`SECURITY: Mutating/network command allowed in RO bypass: git ${cmd.join(' ')}`)
        }
      }

      // Verify autofetch read-only probe retries on dubious ownership AND refuses fetch
      let probeCalls = 0
      const probeRes = await autofetchProbesMod.runReadOnlyGitProbeWithHardenedRetry({
        gitPath: 'git.exe',
        repoRoot: 'Z:\\ws\\repo',
        args: ['-C', 'Z:\\ws\\repo', 'config', '--get', 'remote.origin.url'],
        timeoutMs: 5000,
        env: CLEAN_GIT_ENV,
        platform: 'win32',
        resolveUncPath: () => '//fileserver/share/ws/repo',
        execFn: async (_file, args) => {
          probeCalls += 1
          if (probeCalls === 1) {
            return {
              error: Object.assign(new Error('exit 128'), { code: 128 }),
              stdout: '',
              stderr: "fatal: detected dubious ownership in repository at '//fileserver/share/ws/repo'\n"
            }
          }
          if (!args.includes('safe.directory=%(prefix)///fileserver/share/ws/repo')) {
            return { error: Object.assign(new Error('missing safe.dir'), { code: 128 }), stdout: '', stderr: 'bad args' }
          }
          return { error: null, stdout: 'https://example.invalid/acme/repo.git\n', stderr: '' }
        }
      })
      if (!probeRes.ok || !probeRes.retriedWithSafeDirectory || probeCalls !== 2) {
        gaps.push(`Autofetch RO probe dubious-ownership retry failed: ${JSON.stringify(probeRes)}`)
      }

      let fetchRefused = false
      try {
        await autofetchProbesMod.runReadOnlyGitProbeWithHardenedRetry({
          gitPath: 'git.exe',
          repoRoot: 'Z:\\ws\\repo',
          args: ['fetch', 'origin'],
          timeoutMs: 5000,
          env: CLEAN_GIT_ENV,
          platform: 'win32'
        })
      } catch {
        fetchRefused = true
      }
      if (!fetchRefused) {
        gaps.push('SECURITY: runReadOnlyGitProbeWithHardenedRetry did NOT refuse git fetch!')
      }

      // Verify cat-file --batch exit-before-stderr-drain + stdin EPIPE race recovery
      let batchAttempts = 0
      const fakeBatchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        resolveSmbUncPath: (p) => p.replace(/^Z:/i, '//fileserver/share').replace(/\\/g, '/'),
        spawnFn: (_cmd, args, opts) => {
          batchAttempts += 1
          const proc = makeFakeChildProcess()
          if (!opts?.windowsHide) {
            gaps.push('cat-file --batch spawn missing windowsHide:true')
          }
          if (batchAttempts === 1) {
            proc.stdin.on('data', () => {
              setTimeout(() => {
                proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
                proc.emit('exit', 128, null)
                setTimeout(() => {
                  proc.stderr.write("fatal: detected dubious ownership in repository at '//fileserver/share/ws/repo'\n")
                  proc.stderr.end()
                  proc.emit('close', 128, null)
                }, 10)
              }, 2)
            })
          } else {
            proc.stdin.on('data', () => {
              if (!args.includes('safe.directory=%(prefix)///fileserver/share/ws/repo')) {
                proc.stderr.end('missing safe.directory\n')
                proc.emit('close', 128, null)
                return
              }
              const body = Buffer.from('recovered-blob\n', 'utf8')
              proc.stdout.write(`0123456789abcdef0123456789abcdef01234567 blob ${body.length}\n`)
              proc.stdout.write(body)
              proc.stdout.write('\n')
            })
          }
          return proc
        }
      })
      trackDisposable(() => fakeBatchMgr.disposeAll())
      const batchRead = await fakeBatchMgr.readObject('Z:\\ws\\repo', 'git.exe', 'HEAD:README.md')
      fakeBatchMgr.disposeAll()
      if (!batchRead.found || batchRead.data.toString('utf8') !== 'recovered-blob\n' || batchAttempts !== 2) {
        gaps.push(`cat-file --batch EPIPE/exit-vs-stderr dubious retry failed (attempts=${batchAttempts})`)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: probeCalls + batchAttempts,
        stats: readOnlyCmds.length + mutatingCmds.length,
        detail: gaps.length === 0
          ? `${readOnlyCmds.length} RO cmds hardened, ${mutatingCmds.length} mutating cmds rejected, autofetch probe + batch EPIPE race recovered`
          : gaps.join(' | '),
        metrics: {
          readOnlyChecked: readOnlyCmds.length,
          mutatingRejected: mutatingCmds.length,
          probeCalls,
          batchAttempts
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 3: .repo Multi-Repo & Samba-Hidden <linkfile> Chaos
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B3-1',
    pillar: 'P3:Repo-Manifest-Linkfile',
    mode: 'chaos',
    title: 'Realistic .repo workspace (<include>, <remove-project>, dir+file <linkfile>, nested repo, live edit)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b3-1-')))
      const wsRoot = join(root, 'ws')
      const gaps = []
      let spawns = 0

      await mkdir(join(wsRoot, '.repo', 'manifests'), { recursive: true })
      await writeFile(
        join(wsRoot, '.repo', 'manifest.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <include name="base.xml"/>
  <include name="../escape.xml"/>
  <remove-project name="acme/obsolete"/>
  <project name="acme/apps" path="vendor/acme/apps"/>
  <project name="acme/cam" path="vendor/acme/cam_src">
    <linkfile src="pkg/cam" dest="vendor/acme/apps/cam"/>
    <linkfile src="scripts/build.sh" dest="vendor/acme/apps/build.sh"/>
  </project>
  <project name="acme/sub" path="vendor/acme/apps/sub_mod"/>
</manifest>
`,
        'utf8'
      )
      await writeFile(
        join(wsRoot, '.repo', 'manifests', 'base.xml'),
        `<manifest>
  <include name="cycle.xml"/>
  <project name="acme/obsolete" path="vendor/acme/old">
    <linkfile src="x" dest="vendor/acme/apps/old_link"/>
  </project>
</manifest>
`,
        'utf8'
      )
      await writeFile(
        join(wsRoot, '.repo', 'manifests', 'cycle.xml'),
        `<manifest><include name="base.xml"/></manifest>\n`,
        'utf8'
      )
      await writeFile(join(wsRoot, '.repo', 'escape.xml'), '<manifest><project name="bad" path="bad"/></manifest>\n', 'utf8')

      // Materialize 3 real git repos + Samba-flattened linkfile dirs/files + cyclic dir link
      const appsRepo = join(wsRoot, 'vendor', 'acme', 'apps')
      const camRepo = join(wsRoot, 'vendor', 'acme', 'cam_src')
      const subRepo = join(wsRoot, 'vendor', 'acme', 'apps', 'sub_mod')
      await initTempGitRepo(appsRepo, { 'main.c': 'int main(){return 0;}\n' })
      await initTempGitRepo(camRepo, {
        'pkg/cam/sensor.c': 'int s = 1;\n',
        'scripts/build.sh': '#!/bin/sh\necho build\n'
      })
      await initTempGitRepo(subRepo, { 'sub.c': 'int sub = 1;\n' })
      spawns += 18

      // Materialize Samba-dereferenced copies at linkfile destinations inside apps
      await mkdir(join(appsRepo, 'cam'), { recursive: true })
      await writeFile(join(appsRepo, 'cam', 'sensor.c'), 'int s = 1;\n', 'utf8')
      await writeFile(join(appsRepo, 'build.sh'), '#!/bin/sh\necho build\n', 'utf8')

      // Create cyclic directory link inside cam_src to ensure no traversal hangs
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await symlink(join(camRepo, 'pkg'), join(camRepo, 'pkg', 'cam', 'loop'), linkType)

      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      const smbOpts = { platform: 'win32', isSmbPath: () => true }
      const resolveLinkfileFn = (targetPath, opts) =>
        smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(targetPath, { ...opts, ...smbOpts })

      try {
        // 1. Directory <linkfile> remaps to cam_src (zero parent apps pollution)
        const dirTarget = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(
          join(appsRepo, 'cam'),
          smbOpts
        )
        if (!dirTarget || !dirTarget.remappedPath.replace(/\\/g, '/').endsWith('/vendor/acme/cam_src/pkg/cam')) {
          gaps.push(`Dir <linkfile> remap mismatch: ${JSON.stringify(dirTarget)}`)
        }
        const dirDiscovered = await discoverFsMod.discoverGitRepoFs(join(appsRepo, 'cam'), {
          platform: 'win32',
          resolveSmbLinkfileFn: resolveLinkfileFn
        })
        if (!dirDiscovered.ok || !dirDiscovered.isRepo || !dirDiscovered.repoRoot.replace(/\\/g, '/').endsWith('/vendor/acme/cam_src')) {
          gaps.push(`discoverGitRepoFs on dir <linkfile> resolved wrong repo: ${JSON.stringify(dirDiscovered)}`)
        }

        // 2. Single-file <linkfile> remaps cleanly to cam_src (0 ENOENT, 0 EISDIR)
        const fileDiscovered = await discoverFsMod.discoverGitRepoFs(join(appsRepo, 'build.sh'), {
          platform: 'win32',
          resolveSmbLinkfileFn: resolveLinkfileFn
        })
        if (!fileDiscovered.ok || !fileDiscovered.isRepo || !fileDiscovered.repoRoot.replace(/\\/g, '/').endsWith('/vendor/acme/cam_src')) {
          gaps.push(`discoverGitRepoFs on single-file <linkfile> failed: ${JSON.stringify(fileDiscovered)}`)
        }

        // 3. Nested <project> resolves to sub_mod, NOT parent apps
        const nestedDiscovered = await discoverFsMod.discoverGitRepoFs(subRepo, {
          platform: 'win32',
          resolveSmbLinkfileFn: resolveLinkfileFn
        })
        if (!nestedDiscovered.ok || !nestedDiscovered.isRepo || !nestedDiscovered.repoRoot.replace(/\\/g, '/').endsWith('/vendor/acme/apps/sub_mod')) {
          gaps.push(`Nested <project> resolved wrong repo: ${JSON.stringify(nestedDiscovered)}`)
        }

        // 4. Cross-repo excludes for parent `apps` cover cam, build.sh, and sub_mod (and NOT removed old_link!)
        const excludeSpecs = await smbRepoLinkfileMod.getWindowsSmbRepoCrossExcludeSpecs(appsRepo, smbOpts)
        const rels = excludeSpecs.map((s) => s.relPath).sort()
        for (const expected of ['build.sh', 'cam', 'sub_mod']) {
          if (!rels.includes(expected)) {
            gaps.push(`Missing cross-repo exclude '${expected}' for parent apps (got ${rels.join(', ')})`)
          }
        }
        if (rels.includes('old_link')) {
          gaps.push('<remove-project> linkfile old_link leaked into excludes')
        }

        // 5. Live manifest.xml edit invalidates cache immediately!
        const manifestPath = join(wsRoot, '.repo', 'manifest.xml')
        const updatedXml = (await readFile(manifestPath, 'utf8')).replace(
          '</project>\n  <project name="acme/sub"',
          '  <linkfile src="pkg/cam" dest="vendor/acme/apps/cam_v2"/>\n  </project>\n  <project name="acme/sub"'
        )
        await writeFile(manifestPath, updatedXml, 'utf8')
        const futureSec = Date.now() / 1000 + 5
        await utimes(manifestPath, futureSec, futureSec)
        const v2Target = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(
          join(appsRepo, 'cam_v2'),
          smbOpts
        )
        if (!v2Target || !v2Target.remappedPath.replace(/\\/g, '/').endsWith('/vendor/acme/cam_src/pkg/cam')) {
          gaps.push('Live manifest.xml edit did not invalidate linkfile cache immediately')
        }
      } finally {
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 12,
        detail: gaps.length === 0
          ? 'Recursive <include>+cycle+traversal guard, <remove-project>, dir+file <linkfile>, nested <project>, and live manifest invalidation all passed'
          : gaps.join(' | '),
        metrics: {
          scenarioChecks: 5
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B3-2',
    pillar: 'P3:Repo-Manifest-Linkfile',
    mode: 'chaos',
    title: '.repo/projects/<proj>.git backing refs detection + Linux-host unreachable objects/info/alternates',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b3-2-')))
      const wsRoot = join(root, 'ws')
      const projRoot = join(wsRoot, 'vendor', 'acme', 'mod')
      const repoProjGit = join(wsRoot, '.repo', 'projects', 'vendor', 'acme', 'mod.git')
      const gaps = []
      let spawns = 0

      await mkdir(join(wsRoot, '.repo', 'projects', 'vendor', 'acme'), { recursive: true })
      const { repoRoot, gitDir, headOid } = await initTempGitRepo(projRoot, { 'mod.c': 'int m = 1;\n' })
      spawns += 6

      // Populate backing `.repo/projects/vendor/acme/mod.git` refs/HEAD store
      await mkdir(join(repoProjGit, 'refs', 'heads'), { recursive: true })
      await writeFile(join(repoProjGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
      await writeFile(join(repoProjGit, 'refs', 'heads', 'main'), `${headOid}\n`, 'utf8')

      // 1. Verify isRefsRelatedPath recognizes .repo/projects/.../*.git/{HEAD,packed-refs,refs/**}
      if (!refsDigestMod.isRefsRelatedPath(join(repoProjGit, 'refs', 'heads', 'main'))) {
        gaps.push('isRefsRelatedPath failed to match .repo/projects/<rel>.git/refs/heads/main')
      }
      if (!refsDigestMod.isRefsRelatedPath(join(repoProjGit, 'packed-refs'))) {
        gaps.push('isRefsRelatedPath failed to match .repo/projects/<rel>.git/packed-refs')
      }

      // 2. Verify buildMirrorRefsDigest detects external update inside .repo/projects/<rel>.git
      const d1 = await refsDigestMod.buildMirrorRefsDigest(gitDir, {
        platform: 'win32',
        checkRepoProjectGitDir: true
      })
      const fakeNewOid = '2222222222222222222222222222222222222222'
      await writeFile(join(repoProjGit, 'refs', 'heads', 'release-next'), `${fakeNewOid}\n`, 'utf8')
      const d2 = await refsDigestMod.buildMirrorRefsDigest(gitDir, {
        platform: 'win32',
        checkRepoProjectGitDir: true
      })
      if (d1.digest === d2.digest) {
        gaps.push('buildMirrorRefsDigest missed external ref creation in .repo/projects/<rel>.git')
      }

      // 3. Linux-host unreachable objects/info/alternates detection
      const alternatesPath = join(gitDir, 'objects', 'info', 'alternates')
      await mkdir(dirname(alternatesPath), { recursive: true })
      await writeFile(alternatesPath, '/work/mirror/project-objects/acme/mod.git/objects\n', 'utf8')

      const altErrSample =
        "error: object directory /work/mirror/project-objects/acme/mod.git/objects does not exist; check .git/objects/info/alternates\nfatal: bad object HEAD\n"
      const detected = safeDirMod.detectUnreachableGitAlternatesError(altErrSample)
      if (!detected || !detected.alternatePath.includes('/work/mirror/project-objects/')) {
        gaps.push(`detectUnreachableGitAlternatesError failed on standard alternates stderr: ${JSON.stringify(detected)}`)
      }

      // Also verify real git against unreachable alternates produces the expected stderr signature
      const gitAltProbe = await runGitRaw(repoRoot, ['rev-list', '--count', 'HEAD'])
      spawns += 1
      const realDetected = safeDirMod.detectUnreachableGitAlternatesError(gitAltProbe.stderr)
      if (!realDetected) {
        gaps.push(`Real git alternates stderr was NOT recognized by detectUnreachableGitAlternatesError: ${gitAltProbe.stderr.trim()}`)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: d1.refCount + d2.refCount,
        detail: gaps.length === 0
          ? `.repo/projects backing ref update detected (${d1.digest.slice(0, 8)}->${d2.digest.slice(0, 8)}); unreachable alternates detected cleanly`
          : gaps.join(' | '),
        metrics: {
          digestChanged: d1.digest !== d2.digest,
          detectedAlternatePath: realDetected?.alternatePath ?? null
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 4: High-RTT Scale & Multi-Pane Thundering Herd
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B4-1',
    pillar: 'P4:Scale-Thundering-Herd',
    mode: 'chaos',
    title: '5,000-untracked-file storm on remote-flagged repo (capped stats <=150, <200ms, #4999 delta detected)',
    run: async () => {
      const gaps = []
      const files = []
      for (let i = 0; i < 5; i += 1) {
        files.push({ filename: `src/tracked-${i}.ts`, status: 'M', changeType: 'unstaged' })
      }
      for (let i = 0; i < 5_000; i += 1) {
        files.push({ filename: `untracked/gen-${String(i).padStart(4, '0')}.tmp`, status: '?', changeType: 'untracked' })
      }

      let statCalls = 0
      const fakeStat = async () => {
        statCalls += 1
        return { mtimeNs: 1_700_000_000_000_000_000n, size: 16n, mode: 33188n }
      }

      const t0 = performance.now()
      const fp1 = await fingerprintMod.buildMirrorChangeFingerprintFromParsed(
        '\\\\fileserver\\share\\big-repo',
        { branch: 'main', branchOid: '1'.repeat(40), ahead: 0, behind: 0, status: 'dirty', files },
        { isWindowsSmb: true, statPath: fakeStat }
      )
      const durationMs = performance.now() - t0

      if (statCalls > 150 || fp1.statCount > 150) {
        gaps.push(`Remote 5000-untracked storm exceeded stat cap: statCalls=${statCalls}, statCount=${fp1.statCount} (>150)`)
      }
      if (!fp1.untrackedStatCapped || !(fp1.skippedUntrackedStatCount > 4800)) {
        gaps.push(`Expected untrackedStatCapped=true with >4800 skipped, got capped=${fp1.untrackedStatCapped}, skipped=${fp1.skippedUntrackedStatCount}`)
      }
      if (durationMs > 200) {
        gaps.push(`5000-untracked fingerprint exceeded 200ms local budget: ${roundMs(durationMs)}ms`)
      }

      // Delete untracked file #4999 -> fingerprint MUST still flip even though it was beyond the stat cap!
      const filesAfterDelete = files.filter((f) => f.filename !== 'untracked/gen-4999.tmp')
      const fp2 = await fingerprintMod.buildMirrorChangeFingerprintFromParsed(
        '\\\\fileserver\\share\\big-repo',
        { branch: 'main', branchOid: '1'.repeat(40), ahead: 0, behind: 0, status: 'dirty', files: filesAfterDelete },
        { isWindowsSmb: true, statPath: fakeStat }
      )
      if (fp1.fingerprint === fp2.fingerprint) {
        gaps.push('Deleting untracked file #4999 beyond stat cap failed to flip change fingerprint!')
      }

      // Add untracked file #5000 -> fingerprint MUST flip!
      const filesAfterAdd = [...files, { filename: 'untracked/gen-5000.tmp', status: '?', changeType: 'untracked' }]
      const fp3 = await fingerprintMod.buildMirrorChangeFingerprintFromParsed(
        '\\\\fileserver\\share\\big-repo',
        { branch: 'main', branchOid: '1'.repeat(40), ahead: 0, behind: 0, status: 'dirty', files: filesAfterAdd },
        { isWindowsSmb: true, statPath: fakeStat }
      )
      if (fp1.fingerprint === fp3.fingerprint) {
        gaps.push('Adding untracked file #5000 beyond stat cap failed to flip change fingerprint!')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: fp1.statCount,
        latencyMs: durationMs,
        detail: gaps.length === 0
          ? `5005 files capped at ${fp1.statCount} stats (${fp1.skippedUntrackedStatCount} skipped) in ${roundMs(durationMs)}ms; #4999 delete & #5000 add both flipped hash`
          : gaps.join(' | '),
        metrics: {
          totalFiles: files.length,
          statCount: fp1.statCount,
          skippedUntrackedStatCount: fp1.skippedUntrackedStatCount,
          durationMs: roundMs(durationMs)
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B4-2',
    pillar: 'P4:Scale-Thundering-Herd',
    mode: 'chaos',
    title: '6-pane concurrent thundering herd (3 distinct repos + 2 aliases + 1 <linkfile> -> <=3 spawns)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b4-2-')))
      const wsRoot = join(root, 'ws')
      const gaps = []

      await mkdir(join(wsRoot, '.repo'), { recursive: true })
      await writeFile(
        join(wsRoot, '.repo', 'manifest.xml'),
        `<manifest>
  <project name="acme/a" path="repos/repo-a"/>
  <project name="acme/b" path="repos/repo-b">
    <linkfile src="pkg" dest="repos/repo-a/linked-b"/>
  </project>
  <project name="acme/c" path="repos/repo-c"/>
</manifest>
`,
        'utf8'
      )

      const repoA = join(wsRoot, 'repos', 'repo-a')
      const repoB = join(wsRoot, 'repos', 'repo-b')
      const repoC = join(wsRoot, 'repos', 'repo-c')
      await initTempGitRepo(repoA, { 'sub1/a.ts': '1\n', 'sub2/b.ts': '2\n' })
      await initTempGitRepo(repoB, { 'pkg/mod.ts': '3\n' })
      await initTempGitRepo(repoC, { 'c.ts': '4\n' })
      await mkdir(join(repoA, 'linked-b'), { recursive: true })

      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      const smbOpts = { platform: 'win32', isSmbPath: () => true }
      const resolveLinkfileFn = (targetPath, opts) =>
        smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(targetPath, { ...opts, ...smbOpts })

      const paneCwds = [
        repoA,
        join(repoA, 'sub1'),
        join(repoA, 'sub2'),
        repoB,
        join(repoA, 'linked-b'), // Remaps to repoB!
        repoC
      ]

      const coalescer = new fastMetaMod.RepoRootStatusCoalescer()
      let statusSpawns = 0
      const t0 = performance.now()
      try {
        const discovered = await Promise.all(
          paneCwds.map((cwd) =>
            discoverFsMod.discoverGitRepoFs(cwd, {
              platform: 'win32',
              resolveSmbLinkfileFn: resolveLinkfileFn
            })
          )
        )
        const outcomes = await Promise.all(
          discovered.map((d, idx) => {
            if (!d.ok || !d.isRepo) {
              gaps.push(`Pane ${idx} failed discovery`)
              return Promise.resolve(null)
            }
            return coalescer.run({ repoRoot: d.repoRoot }, async () => {
              statusSpawns += 1
              await sleep(45)
              return { repoRoot: d.repoRoot, token: `ok-${basename(d.repoRoot)}` }
            })
          })
        )
        const elapsedMs = performance.now() - t0
        const coalescedCount = outcomes.filter((o) => o && o.coalesced).length
        if (statusSpawns !== 3) {
          gaps.push(`Expected 3 status spawns for 3 distinct repos across 6 panes, got ${statusSpawns}`)
        }
        if (coalescedCount !== 3) {
          gaps.push(`Expected 3 coalesced joiners, got ${coalescedCount}`)
        }
        if (elapsedMs > 500) {
          gaps.push(`6-pane coalesced herd took ${roundMs(elapsedMs)}ms (>500ms)`)
        }
        return {
          status: gaps.length === 0 ? 'PASS' : 'FAIL',
          spawns: statusSpawns,
          stats: paneCwds.length,
          latencyMs: elapsedMs,
          detail: gaps.length === 0
            ? `6 concurrent panes (3 repos + 2 subdirs + 1 <linkfile>) coalesced to ${statusSpawns} spawns (${coalescedCount} joined) in ${roundMs(elapsedMs)}ms`
            : gaps.join(' | '),
          metrics: {
            panes: paneCwds.length,
            distinctRepos: 3,
            statusSpawns,
            coalescedCount,
            elapsedMs: roundMs(elapsedMs)
          },
          newGapFound: gaps.length > 0 ? gaps[0] : null
        }
      } finally {
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      }
    }
  })

  scenarios.push({
    id: 'B4-3',
    pillar: 'P4:Scale-Thundering-Herd',
    mode: 'chaos',
    title: 'Giant .repo super-tree Quick Open (buildFileIndexDetailed) + Ripgrep stress with ignored/cyclic dirs',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b4-3-')))
      const gaps = []
      const sentinel = 'ONWARD_CHAOS_SENTINEL_7F3A'

      // Populate legitimate source files + heavy decoy ignored trees
      const writes = []
      for (let i = 0; i < 200; i += 1) {
        const dir = join(root, 'src', `mod-${i % 10}`, `sub-${i % 5}`)
        mkdirSync(dir, { recursive: true })
        const body = i < 10 ? `export const tag = "${sentinel}_${i}"\n` : `export const x = ${i}\n`
        writes.push(writeFile(join(dir, `file-${i}.ts`), body, 'utf8'))
      }
      const decoyDirs = [
        '.repo/project-objects/acme/big.git',
        'node_modules/heavy-pkg/lib',
        'build/artifacts/bin',
        'tmp/cache',
        '.git/objects/ab'
      ]
      for (const d of decoyDirs) {
        const fullDir = join(root, d)
        mkdirSync(fullDir, { recursive: true })
        for (let j = 0; j < 40; j += 1) {
          writes.push(writeFile(join(fullDir, `decoy-${j}.ts`), `// ${sentinel}_DECOY\n`, 'utf8'))
        }
      }
      await Promise.all(writes)

      // Introduce real cyclic directory link
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await symlink(join(root, 'src'), join(root, 'src', 'mod-0', 'cycle-back'), linkType)

      // 1. Quick Open file index stress
      const tIndex = performance.now()
      const idx = await fsIndexMod.buildFileIndexDetailed(root)
      const indexMs = performance.now() - tIndex
      if (idx.files.length !== 200) {
        gaps.push(`Expected 200 indexed files, got ${idx.files.length}`)
      }
      const leaked = idx.files.filter((f) => /^(?:\.repo|\.git|node_modules|build|tmp)\//.test(f))
      if (leaked.length > 0) {
        gaps.push(`Ignored directories leaked into Quick Open index: ${leaked.slice(0, 3).join(', ')}`)
      }
      if (indexMs > 2000) {
        gaps.push(`Quick Open index exceeded 2000ms: ${roundMs(indexMs)}ms`)
      }

      // 2. Ripgrep search stress with mandatory **/.repo/** ignore + real rg execution
      const rgBin = resolveRgBinaryPath()
      let rgMs = 0
      let rgMatchCount = 0
      let spawns = 0
      if (rgBin) {
        const rgArgs = ripgrepCoreMod.buildRipgrepArgs(
          { query: sentinel, isRegex: false, isCaseSensitive: true, isWholeWord: false },
          ['/node_modules/**', '/build/**', '/tmp/**']
        )
        const tRg = performance.now()
        const rgRes = await execFileAsync(rgBin, rgArgs, {
          cwd: root,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 15_000
        }).catch((err) => ({ stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? '') }))
        rgMs = performance.now() - tRg
        spawns += 1
        const matchLines = rgRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line)
            } catch {
              return null
            }
          })
          .filter((obj) => obj && obj.type === 'match')
        rgMatchCount = matchLines.length
        const repoLeak = matchLines.some((m) => String(m.data?.path?.text ?? '').replace(/\\/g, '/').includes('/.repo/'))
        if (repoLeak) {
          gaps.push('Ripgrep leaked match from .repo/ directory!')
        }
        if (rgMatchCount !== 10) {
          gaps.push(`Expected 10 ripgrep matches, got ${rgMatchCount}`)
        }
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: idx.files.length + decoyDirs.length * 40,
        latencyMs: indexMs + rgMs,
        detail: gaps.length === 0
          ? `Indexed ${idx.files.length} files (0 ignored leaks, cycle guarded) in ${roundMs(indexMs)}ms; rg matched ${rgMatchCount}/10 in ${roundMs(rgMs)}ms`
          : gaps.join(' | '),
        metrics: {
          indexedFiles: idx.files.length,
          indexMs: roundMs(indexMs),
          rgAvailable: Boolean(rgBin),
          rgMatchCount,
          rgMs: roundMs(rgMs)
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 5: Transport Faults, Disconnects & Watcher Storms
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B5-1',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: 'Transient EIO/ENOENT SMB disconnect -> 4s reconnect (no 60s negative-cache poisoning)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b5-1-')))
      const gaps = []

      // 1. git-smb-compat: known remote drive survives transient EIO and recovers after 4s (<60s!)
      smbCompatMod.clearWindowsSmbUncCache()
      let nowMs = 5_000_000
      let disconnected = false
      const makeRealpath = () => (p) => {
        if (disconnected) {
          throw Object.assign(new Error('input/output error'), { code: 'EIO' })
        }
        return p.replace(/^Z:/i, '\\\\fileserver\\share')
      }
      try {
        const unc1 = smbCompatMod.resolveWindowsSmbUncPath('Z:\\ws\\a', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: makeRealpath()
        })
        if (unc1 !== '//fileserver/share/ws/a') {
          gaps.push(`Initial UNC resolution failed: ${unc1}`)
        }
        // Disconnect SMB share!
        disconnected = true
        const uncDuringEio = smbCompatMod.resolveWindowsSmbUncPath('Z:\\ws\\b', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: makeRealpath()
        })
        const stillRemote = smbCompatMod.isRemoteNetworkPath('Z:\\ws\\b', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: makeRealpath()
        })
        if (uncDuringEio !== null) {
          gaps.push(`Expected null UNC during EIO, got ${uncDuringEio}`)
        }
        if (!stillRemote) {
          gaps.push('Transient EIO erased previously known-remote classification for Z:!')
        }
        // Reconnect 4 seconds later (well below 60s normal TTL, above 3s transient TTL)
        disconnected = false
        nowMs += 4_000
        const uncRecovered = smbCompatMod.resolveWindowsSmbUncPath('Z:\\ws\\b', {
          platform: 'win32',
          now: () => nowMs,
          useCacheInTest: true,
          nativeRealpathSync: makeRealpath()
        })
        if (uncRecovered !== '//fileserver/share/ws/b') {
          gaps.push(`SMB UNC cache poisoned past 4s reconnect (got ${uncRecovered})`)
        }
      } finally {
        smbCompatMod.clearWindowsSmbUncCache()
      }

      // 2. git-smb-repo-linkfile transient TTL check + reconnect
      if (smbRepoLinkfileMod.WORKSPACE_TRANSIENT_ERROR_TTL_MS > 5_000) {
        gaps.push(`WORKSPACE_TRANSIENT_ERROR_TTL_MS too high: ${smbRepoLinkfileMod.WORKSPACE_TRANSIENT_ERROR_TTL_MS}ms`)
      }
      const wsRoot = join(root, 'ws')
      await mkdir(join(wsRoot, '.repo'), { recursive: true })
      await mkdir(join(wsRoot, 'apps', 'cam'), { recursive: true })
      await mkdir(join(wsRoot, 'cam_src', 'pkg'), { recursive: true })
      await writeFile(
        join(wsRoot, '.repo', 'manifest.xml'),
        `<manifest><project name="acme/cam" path="cam_src"><linkfile src="pkg" dest="apps/cam"/></project></manifest>\n`,
        'utf8'
      )
      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      let linkNow = 9_000_000
      let manifestDown = true
      const failingStat = async (p) => {
        if (manifestDown) {
          throw Object.assign(new Error('network EIO'), { code: 'EIO' })
        }
        return stat(p, { bigint: true })
      }
      try {
        const resDown = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(join(wsRoot, 'apps', 'cam'), {
          platform: 'win32',
          isSmbPath: () => true,
          now: () => linkNow,
          useCacheInTest: true,
          statFileFn: failingStat
        })
        if (resDown !== null) {
          gaps.push('Expected null linkfile target while manifest EIO active')
        }
        manifestDown = false
        linkNow += 4_000
        const resUp = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(join(wsRoot, 'apps', 'cam'), {
          platform: 'win32',
          isSmbPath: () => true,
          now: () => linkNow,
          useCacheInTest: true,
          statFileFn: failingStat
        })
        if (!resUp || !resUp.remappedPath.replace(/\\/g, '/').endsWith('/cam_src/pkg')) {
          gaps.push(`Repo linkfile cache poisoned past 4s reconnect: ${JSON.stringify(resUp)}`)
        }
      } finally {
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: 5,
        detail: gaps.length === 0
          ? `SMB disconnect->4s reconnect recovered cleanly in both git-smb-compat (TTL=${smbCompatMod.SMB_UNC_TRANSIENT_ERROR_TTL_MS}ms) and repo-linkfile (TTL=${smbRepoLinkfileMod.WORKSPACE_TRANSIENT_ERROR_TTL_MS}ms)`
          : gaps.join(' | '),
        metrics: {
          uncTransientTtlMs: smbCompatMod.SMB_UNC_TRANSIENT_ERROR_TTL_MS,
          workspaceTransientTtlMs: smbRepoLinkfileMod.WORKSPACE_TRANSIENT_ERROR_TTL_MS
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B5-2',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: '@parcel/watcher fault storm + ImageWatchManager error storm (capped backoff + finite termination)',
    run: async () => {
      const gaps = []

      // 1. Remote watcher backoff schedule: 5s -> 15s -> 30s -> 60s (capped)
      const expectedRemote = [5_000, 15_000, 30_000, 60_000, 60_000, 60_000]
      const actualRemote = expectedRemote.map((_, i) =>
        workerCoreMod.computeMirrorWatcherBackoffMs(i + 1, { isRemote: true })
      )
      if (JSON.stringify(actualRemote) !== JSON.stringify(expectedRemote)) {
        gaps.push(`Remote watcher backoff mismatch: got ${JSON.stringify(actualRemote)}, expected ${JSON.stringify(expectedRemote)}`)
      }
      const remotePoll = workerCoreMod.computeMirrorWatcherDegradedPollIntervalMs({ isRemote: true })
      const localPoll = workerCoreMod.computeMirrorWatcherDegradedPollIntervalMs({ isRemote: false })
      if (remotePoll !== 12_000 || localPoll !== 3_000) {
        gaps.push(`Degraded poll interval mismatch: remote=${remotePoll}, local=${localPoll}`)
      }

      // 2. ImageWatchManager continuous EIO error storm -> finite retries + capped backoff
      class FakeWatcher extends EventEmitter {
        constructor() {
          super()
          this.closed = false
        }
        close() {
          this.closed = true
        }
      }
      const created = []
      const scheduledDelays = []
      const timers = new Map()
      let nextId = 1
      const fakeWin = { isDestroyed: () => false, webContents: { send: () => {} } }
      const mgr = new imageWatchManagerMod.ImageWatchManager(fakeWin, {
        watchFn: () => {
          const w = new FakeWatcher()
          created.push(w)
          return w
        },
        statFn: (_p, cb) => {
          cb(null, { mtimeMs: 100, size: 10 })
        },
        setTimeoutFn: (cb, ms) => {
          const id = nextId++
          scheduledDelays.push(ms)
          timers.set(id, cb)
          return id
        },
        clearTimeoutFn: (id) => {
          timers.delete(id)
        }
      })
      trackDisposable(() => mgr.dispose())

      mgr.watchImages('Z:\\share', ['diagram.png'])
      for (let i = 0; i < imageWatchPolicyMod.IMAGE_WATCH_REBUILD_MAX_RETRIES + 5; i += 1) {
        const latest = created[created.length - 1]
        if (!latest || latest.closed) break
        latest.emit('error', Object.assign(new Error('SMB watcher EIO'), { code: 'EIO' }))
        const pending = [...timers.entries()]
        if (pending.length === 0) break
        const [tid, cb] = pending[pending.length - 1]
        timers.delete(tid)
        cb()
      }
      const expectedImageDelays = [500, 1000, 2000, 4000, 8000]
      // Note: retry #1 uses decideImageWatchRebuild(1)=500, etc.; verify finite cap & monotonic growth
      if (created.length > imageWatchPolicyMod.IMAGE_WATCH_REBUILD_MAX_RETRIES + 1) {
        gaps.push(`ImageWatchManager did not terminate retries (created=${created.length})`)
      }
      if (timers.size !== 0) {
        gaps.push(`ImageWatchManager left ${timers.size} dangling retry timers after max retries`)
      }
      if (scheduledDelays.length < 4 || scheduledDelays[scheduledDelays.length - 1] < 4000) {
        gaps.push(`ImageWatchManager backoff delays too short or missing: ${JSON.stringify(scheduledDelays)}`)
      }
      mgr.dispose()

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: created.length,
        detail: gaps.length === 0
          ? `Remote watcher backoff ${actualRemote.slice(0, 4).join('/')}ms (poll=${remotePoll}ms); ImageWatchManager terminated after ${created.length - 1} retries (${scheduledDelays.join('/')}ms)`
          : gaps.join(' | '),
        metrics: {
          remoteWatcherBackoffMs: actualRemote.slice(0, 4),
          remoteDegradedPollMs: remotePoll,
          imageWatchRetries: created.length - 1,
          imageWatchDelaysMs: scheduledDelays,
          expectedImageDelaysSample: expectedImageDelays
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B5-3',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: 'Remote cat-file --batch idle TTL auto-disposal (0 leaked git.exe on SMB, local stays warm)',
    run: async () => {
      const gaps = []
      const remoteTtlCore = catFileCoreMod.REMOTE_BATCH_IDLE_TTL_MS ?? null
      const remoteTtlMirror = fileBodyReaderMod.REMOTE_BATCH_IDLE_TTL_MS ?? null

      if (typeof remoteTtlCore !== 'number' || remoteTtlCore <= 0) {
        gaps.push('Missing REMOTE_BATCH_IDLE_TTL_MS export in electron/main/git-cat-file-batch-core.ts')
      }
      if (typeof remoteTtlMirror !== 'number' || remoteTtlMirror <= 0) {
        gaps.push('Missing REMOTE_BATCH_IDLE_TTL_MS export in electron/main/git-state-mirror-file-body-reader.ts')
      }

      // Exercise GitCatFileBatchManager with short injectable idle TTL (60ms) on remote vs local paths
      const remoteProcs = []
      const localProcs = []
      const mgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        isRemoteRepo: (p) => /^\\\\|^\/\/|^Z:/i.test(p),
        remoteIdleTtlMs: 60,
        spawnFn: (_cmd, _args, opts) => {
          const proc = makeFakeChildProcess()
          const cwd = String(opts?.cwd ?? '')
          if (/^\\\\|^\/\/|^Z:/i.test(cwd)) remoteProcs.push(proc)
          else localProcs.push(proc)
          proc.stdin.on('data', () => {
            const body = Buffer.from('ok\n', 'utf8')
            proc.stdout.write(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob ${body.length}\n`)
            proc.stdout.write(body)
            proc.stdout.write('\n')
          })
          return proc
        }
      })
      trackDisposable(() => mgr.disposeAll())

      await mgr.readObject('\\\\fileserver\\share\\ws\\repo', 'git.exe', 'HEAD:a.txt')
      await mgr.readObject('C:\\work\\local-repo', 'git.exe', 'HEAD:a.txt')
      await sleep(140)

      const remoteKilled = remoteProcs.length === 1 && isFakeProcTerminated(remoteProcs[0])
      const localStillAlive = localProcs.length === 1 && !isFakeProcTerminated(localProcs[0])
      if (!remoteKilled) {
        gaps.push('Remote GitCatFileBatchManager process was NOT auto-disposed after idle TTL!')
      }
      if (!localStillAlive) {
        gaps.push('Local GitCatFileBatchManager process was prematurely killed by remote idle TTL!')
      }
      mgr.disposeAll()

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: remoteProcs.length + localProcs.length,
        stats: 0,
        detail: gaps.length === 0
          ? `Remote batch TTL=${remoteTtlCore}ms (mirror=${remoteTtlMirror}ms); remote proc auto-disposed after idle, local stayed warm`
          : gaps.join(' | '),
        metrics: {
          remoteTtlCore,
          remoteTtlMirror,
          remoteKilled,
          localStillAlive
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 6: All Network-Drive Path Topologies
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B6-1',
    pillar: 'P6:Path-Topology-Matrix',
    mode: 'chaos',
    title: '12-topology x 9-surface path torture matrix (UNC, extended UNC, WSL, DRIVE_REMOTE, subst, macOS, Linux)',
    run: async () => {
      const gaps = []
      let checksRun = 0
      const check = (cond, msg) => {
        checksRun += 1
        if (!cond) gaps.push(msg)
      }

      // 1. Mapped SMB drive Z:\ & lowercase z:/
      check(safeDirMod.formatGitSafeDirectoryValue('z:\\work\\repo\\', 'win32') === 'Z:/work/repo', 'safe.dir z:\\ failed')
      check(fileUrlMod.toFileUrl('Z:\\work\\repo\\a.pdf', 'win32') === 'file:///Z:/work/repo/a.pdf', 'toFileUrl Z:\\ failed')
      check(gitDiffPathNormMod.normalizeInvalidationPath('Z:\\Work\\Repo\\', 'win32') === 'z:/work/repo', 'GitDiff norm Z:\\ failed')
      check(terminalCwdOscMod.canonicalizeTerminalCwdForPersist('Z:\\work\\repo\\', 'win32') === 'Z:/work/repo', 'OSC persist Z:\\ failed')
      check(terminalCommandMod.resolveWindowsCmdUncSpawn({
        platform: 'win32',
        shellKind: 'cmd',
        execArgs: [],
        cwd: 'Z:\\work\\repo',
        fallbackCandidates: ['C:\\Users\\dev']
      }).applied === false, 'cmd spawn should not rewrite mapped drive Z:\\')

      // 2. Win32 UNC backslash, forward-slash, extended-length \\?\UNC\
      const uncVariants = [
        '\\\\fileserver\\share\\work\\repo',
        '//fileserver/share/work/repo/',
        '\\\\?\\UNC\\fileserver\\share\\work\\repo'
      ]
      for (const v of uncVariants) {
        check(
          safeDirMod.formatGitSafeDirectoryValue(v, 'win32') === '%(prefix)///fileserver/share/work/repo',
          `safe.dir UNC failed for ${v}`
        )
        check(
          smbCompatMod.isRemoteNetworkPath(v, { platform: 'win32' }) === true,
          `isRemoteNetworkPath UNC failed for ${v}`
        )
        check(
          fileUrlMod.toFileUrl(`${v.replace(/[\\/]+$/, '')}\\docs\\a.pdf`, 'win32') ===
            'file://fileserver/share/work/repo/docs/a.pdf',
          `toFileUrl RFC 8089 UNC failed for ${v}`
        )
        check(
          gitDiffPathNormMod.normalizeInvalidationPath(v, 'win32') === '//fileserver/share/work/repo',
          `GitDiff normalizeInvalidationPath UNC failed for ${v}`
        )
        check(
          terminalCwdOscMod.canonicalizeTerminalCwdForPersist(v, 'win32') === '//fileserver/share/work/repo',
          `canonicalizeTerminalCwdForPersist UNC failed for ${v}`
        )
        const htmlUrl = htmlPreviewPathMod.buildHtmlPreviewUrl('sess1', `${v.replace(/[\\/]+$/, '')}\\index.html`, 0, 'win32')
        const htmlRes = htmlPreviewPathMod.resolveHtmlPreviewRequest(htmlUrl, {
          sessionId: 'sess1',
          rootPath: v,
          platform: 'win32'
        })
        check(htmlRes.success === true, `html-preview UNC roundtrip failed for ${v}`)

        const mdUrl = previewLinkDispatchMod.toMarkdownFileUrl(`${v.replace(/[\\/]+$/, '')}\\docs\\guide.md`)
        const mdRoute = previewLinkDispatchMod.classifyMarkdownPreviewHref({
          href: mdUrl,
          rootPath: v,
          platform: 'win32'
        })
        check(
          mdRoute.kind === 'project-file' && mdRoute.relativePath === 'docs/guide.md',
          `preview-link-dispatch UNC failed for ${v}: ${JSON.stringify(mdRoute)}`
        )

        const cmdSpawn = terminalCommandMod.resolveWindowsCmdUncSpawn({
          platform: 'win32',
          shellKind: 'cmd',
          execArgs: [],
          cwd: v,
          fallbackCandidates: ['C:\\Users\\dev']
        })
        check(cmdSpawn.applied === true && cmdSpawn.spawnCwd === 'C:\\Users\\dev', `cmd UNC bootstrap failed for ${v}`)
      }

      // 3. WSL UNC topologies: \\wsl$\Ubuntu & \\wsl.localhost\Ubuntu
      for (const wslPath of ['\\\\wsl$\\Ubuntu\\home\\dev\\repo', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo']) {
        check(smbCompatMod.isRemoteNetworkPath(wslPath, { platform: 'win32' }) === true, `WSL UNC not remote: ${wslPath}`)
        check(
          gitDiffPathNormMod.normalizeInvalidationPath(wslPath, 'win32').startsWith('//wsl'),
          `GitDiff collapsed leading // on WSL path: ${wslPath}`
        )
        check(
          safeDirMod.extractUncShareWildcardTarget(wslPath) !== null,
          `extractUncShareWildcardTarget failed on WSL UNC: ${wslPath}`
        )
      }

      // 4. Non-UNC DRIVE_REMOTE vs local subst
      check(
        smbCompatMod.isRemoteNetworkPath('S:\\cloud\\repo', {
          platform: 'win32',
          nativeRealpathSync: (p) => p,
          driveTypeLookup: () => 'remote'
        }) === true,
        'Non-UNC DRIVE_REMOTE not detected as remote'
      )
      check(
        smbCompatMod.isRemoteNetworkPath('X:\\local\\repo', {
          platform: 'win32',
          nativeRealpathSync: () => 'C:\\real\\local\\repo',
          driveTypeLookup: () => 'local'
        }) === false,
        'Local subst drive falsely classified as remote!'
      )

      // 5. macOS /Volumes/share & Linux /mnt/share
      check(
        smbCompatMod.isRemoteNetworkPath('/Volumes/share/repo', {
          platform: 'darwin',
          darwinMountsOutput: '//alice@fileserver/share on /Volumes/share (smbfs, nodev, nosuid)\n'
        }) === true,
        'macOS smbfs /Volumes/share not detected as remote'
      )
      check(
        smbCompatMod.isRemoteNetworkPath('/mnt/share/repo', {
          platform: 'linux',
          procMountsContent: '//fileserver/share /mnt/share cifs rw,relatime 0 0\n'
        }) === true,
        'Linux cifs /mnt/share not detected as remote'
      )
      check(
        safeDirMod.extractPosixMountShareWildcardTarget('/Volumes/share/repo', 'darwin') === '/Volumes/share/*',
        'macOS share wildcard target mismatch'
      )
      check(
        safeDirMod.extractPosixMountShareWildcardTarget('/mnt/share/repo', 'linux') === '/mnt/share/*',
        'Linux share wildcard target mismatch'
      )

      // 6. Outline language detection & file-entry OS path resolution across UNC + mapped drives
      check(outlineWalkerMod.resolveTreeSitterLanguage('\\\\fileserver\\share\\work\\bridge.c') === 'c', 'Outline UNC .c detection failed')
      check(outlineWalkerMod.resolveTreeSitterLanguage('Z:/work/app.py') === 'python', 'Outline Z:/ .py detection failed')
      check(
        fileEntryPathMod.resolveEntryAbsolutePath('\\\\fileserver\\share\\repo', 'src/a.c') === '\\\\fileserver\\share\\repo\\src\\a.c',
        'file-entry UNC join failed'
      )
      check(
        terminalCwdOscMod.parseOsc7Cwd('file://fileserver/share/work/repo', { platform: 'win32' }) === '//fileserver/share/work/repo',
        'parseOsc7Cwd RFC 8089 UNC failed'
      )
      check(
        discoverFsMod.normalizeGitFsPath('\\\\?\\UNC\\fileserver\\share\\work\\repo', 'win32') === '//fileserver/share/work/repo',
        'normalizeGitFsPath extended UNC failed'
      )

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: checksRun,
        detail: gaps.length === 0
          ? `${checksRun}/${checksRun} path-topology assertions passed across 12 topologies x 9 Onward surfaces`
          : gaps.slice(0, 4).join(' | '),
        metrics: {
          checksRun,
          failedChecks: gaps.length
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Pillar 7: Trust Reset & Concurrent Cache Coherence
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B7-1',
    pillar: 'P7:Trust-Cache-Coherence',
    mode: 'chaos',
    title: 'Trust Share (%(prefix)///server/share/*) cache reset + <linkfile> save invalidation coherence',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b7-1-')))
      const { repoRoot } = await initTempGitRepo(join(root, 'repo'), {
        'src/main.c': 'int x = 1;\n'
      })
      const gaps = []

      // 1. DubiousOwnershipFallbackTracker wildcard trust reset
      const tracker = new safeDirMod.DubiousOwnershipFallbackTracker({ platform: 'win32' })
      tracker.record('//fileserver/share/repo-a', ['Z:/repo-a'])
      tracker.record('//fileserver/share/repo-b', ['Z:/repo-b'])
      tracker.record('//fileserver/other/repo-c', ['Y:/repo-c'])
      const cleared = tracker.clearByTarget('%(prefix)///fileserver/share/*')
      if (cleared < 2) {
        gaps.push(`Tracker clearByTarget cleared ${cleared} entries (expected >=2)`)
      }
      if (tracker.get('Z:/repo-a', ['//fileserver/share/repo-a']) !== null) {
        gaps.push('Tracker retained repo-a after share wildcard trust reset')
      }
      if (tracker.get('Y:/repo-c', ['//fileserver/other/repo-c']) === null) {
        gaps.push('Tracker over-evicted unrelated share repo-c')
      }

      // 2. GitCatFileBatchManager share-wildcard disposeForRepo
      const procsByRoot = new Map()
      const mgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        isRemoteRepo: (p) => /^[ZY]:/i.test(p),
        resolveSmbUncPath: (p) => {
          if (/^Z:/i.test(p)) return p.replace(/^Z:/i, '//fileserver/share').replace(/\\/g, '/')
          if (/^Y:/i.test(p)) return p.replace(/^Y:/i, '//fileserver/other').replace(/\\/g, '/')
          return null
        },
        spawnFn: (_cmd, _args, opts) => {
          const proc = makeFakeChildProcess()
          procsByRoot.set(opts.cwd, proc)
          proc.stdin.on('data', () => {
            const body = Buffer.from('ok\n', 'utf8')
            proc.stdout.write(`bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb blob ${body.length}\n`)
            proc.stdout.write(body)
            proc.stdout.write('\n')
          })
          return proc
        }
      })
      trackDisposable(() => mgr.disposeAll())
      await mgr.readObject('Z:\\repo-a', 'git.exe', 'HEAD:a.txt')
      await mgr.readObject('Y:\\repo-c', 'git.exe', 'HEAD:c.txt')
      mgr.disposeForRepo('%(prefix)///fileserver/share/*', 'win32')
      // Windows EOF-first teardown closes stdin synchronously; yield one tick so
      // PassThrough emits its EOF event and the fake child exits cleanly.
      await new Promise((resolve) => setImmediate(resolve))
      if (!isFakeProcTerminated(procsByRoot.get('Z:\\repo-a'))) {
        gaps.push('Batch disposeForRepo wildcard did not terminate Z:\\repo-a')
      }
      if (isFakeProcTerminated(procsByRoot.get('Y:\\repo-c'))) {
        gaps.push('Batch disposeForRepo wildcard over-terminated unrelated Y:\\repo-c')
      }
      mgr.disposeAll()

      // 3. GitDiffCacheInvalidator target normalization & <linkfile> alias fan-out
      const targets = diffInvalidatorMod.normaliseGitDiffInvalidationTargets([
        join(root, 'repo'),
        join(root, 'repo', '.'),
        join(root, 'linkfile-alias')
      ])
      if (targets.length !== 2) {
        gaps.push(`Expected 2 deduplicated invalidation targets, got ${targets.length}`)
      }

      // 4. History list cache key re-keys on BOTH branchOid move AND ref-only refsDigest move
      const hk1 = historyCacheMod.buildHistoryListCacheKey(repoRoot, 'aaa', 'refs1', 30, 0)
      const hk2 = historyCacheMod.buildHistoryListCacheKey(repoRoot, 'aaa', 'refs2', 30, 0)
      const hk3 = historyCacheMod.buildHistoryListCacheKey(repoRoot, 'bbb', 'refs2', 30, 0)
      if (hk1 === hk2 || hk2 === hk3) {
        gaps.push('History list cache key failed to distinguish refsDigest or branchOid move')
      }

      // 5. Real compiled git-utils save -> invalidate -> getGitFileContent coherence
      let spawns = 0
      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        const beforeDiff = await gu.getGitDiff(repoRoot)
        const saveRes = await gu.saveGitFileContent(repoRoot, 'src/main.c', 'int x = 999;\n')
        gu.invalidateGitDiffCache(repoRoot, 'manual')
        const afterDiff = await gu.getGitDiff(repoRoot)
        const afterContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'src/main.c', status: 'M', changeType: 'unstaged' },
          repoRoot
        )
        spawns += 4
        if (!beforeDiff?.success || !saveRes?.success || !afterDiff?.success) {
          gaps.push(
            `Compiled save/diff coherence roundtrip failed (before=${beforeDiff?.success}:${beforeDiff?.error ?? ''}, save=${saveRes?.success}:${saveRes?.error ?? ''}, after=${afterDiff?.success}:${afterDiff?.error ?? ''})`
          )
        }
        if (!afterContent?.success || afterContent.modifiedContent !== 'int x = 999;\n') {
          gaps.push(`Stale content after save+invalidate: got ${JSON.stringify(afterContent?.modifiedContent)}`)
        }
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 5,
        detail: gaps.length === 0
          ? 'Share-wildcard trust reset (tracker + batch), linkfile invalidation dedupe, history refsDigest re-key, and save->read coherence all verified'
          : gaps.join(' | '),
        metrics: {
          trackerCleared: cleared,
          invalidationTargetsDeduped: targets.length
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Benchmark Suite v2 Expansion — 13 Additional Adversarial Scenarios
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B1-5',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'Simultaneous git gc + pack-refs + .git/HEAD swap + concurrent stat-gate & cat-file --batch storm',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-5-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'data.txt': 'base-v0\n'
      })
      const gaps = []
      let spawns = 0

      for (let i = 1; i <= 4; i += 1) {
        await writeFile(join(repoRoot, 'data.txt'), `main-v${i}\n`, 'utf8')
        await runGit(repoRoot, ['add', 'data.txt'])
        await runGit(repoRoot, ['commit', '-q', '-m', `main ${i}`])
        spawns += 2
      }
      await runGit(repoRoot, ['checkout', '-q', '-b', 'alt-branch'])
      await writeFile(join(repoRoot, 'data.txt'), 'alt-branch-payload\n', 'utf8')
      await runGit(repoRoot, ['add', 'data.txt'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'alt commit'])
      await runGit(repoRoot, ['checkout', '-q', 'main'])
      spawns += 4

      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())

      // Warm batch & stat-gate on main
      const warmObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt')
      const warmSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      if (!warmObj.found || warmObj.data.toString('utf8') !== 'main-v4\n') {
        gaps.push('Warm batch read on main failed')
      }

      // Run gc + pack-refs + HEAD checkout simultaneously with a concurrent read storm
      let stormStats = 0
      const mutatePromise = (async () => {
        await runGit(repoRoot, ['pack-refs', '--all'])
        await runGit(repoRoot, ['gc', '--prune=now', '--quiet'])
        await runGit(repoRoot, ['checkout', '-q', 'alt-branch'])
        spawns += 3
      })()
      const readStormPromise = (async () => {
        for (let r = 0; r < 6; r += 1) {
          const [snap] = await Promise.all([
            statGateMod.probeRepoStatSnapshot({ repoRoot, gitDir, trackedFiles: [], trackedParentDirs: [] }).catch(() => null),
            refsDigestMod.buildMirrorRefsDigest(gitDir).catch(() => null),
            batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt').catch(() => null)
          ])
          if (snap) stormStats += snap.statCount
          await sleep(15)
        }
      })()
      await Promise.all([mutatePromise, readStormPromise])

      // Verify post-storm convergence (recycle batch cleanly if needed)
      const finalRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      const finalSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      const finalObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:data.txt')
      batchMgr.disposeAll()

      if (!finalRefs.ok || finalRefs.branch !== 'alt-branch') {
        gaps.push(`Post-storm branch mismatch: got ${finalRefs.branch}, expected alt-branch`)
      }
      if (!finalObj.found || finalObj.data.toString('utf8') !== 'alt-branch-payload\n') {
        gaps.push(`Post-storm batch HEAD blob stale/missing: found=${finalObj.found}, text=${JSON.stringify(finalObj.data.toString('utf8'))}`)
      }
      if (finalSnap.token === warmSnap.token) {
        gaps.push('Post-storm stat-gate token did not advance after pack-refs + gc + checkout')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: warmSnap.statCount + stormStats + finalSnap.statCount,
        detail: gaps.length === 0
          ? `Concurrent gc+pack-refs+HEAD swap survived 6-wave storm; converged to alt-branch & fresh blob`
          : gaps.join(' | '),
        metrics: { stormStats, finalBranch: finalRefs.branch },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B1-6',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: '.git/index.lock / HEAD.lock contention + truncated/corrupt .git/index mid-write fallback',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-6-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'a.ts': 'export const a = 1\n',
        'b.ts': 'export const b = 2\n'
      })
      const gaps = []
      let spawns = 0

      // 1. Pure parser safety on truncated / zero-byte / bad-magic / bad-checksum buffers
      const realIndexBuf = await readFile(join(gitDir, 'index'))
      const corruptSamples = [
        ['empty', Buffer.alloc(0)],
        ['short-header', realIndexBuf.subarray(0, 8)],
        ['half-truncated', realIndexBuf.subarray(0, Math.floor(realIndexBuf.length / 2))],
        ['bad-magic', Buffer.concat([Buffer.from('XXXX'), realIndexBuf.subarray(4)])],
        ['bad-sha1', Buffer.concat([realIndexBuf.subarray(0, -1), Buffer.from([realIndexBuf[realIndexBuf.length - 1] ^ 0xff])])]
      ]
      for (const [label, buf] of corruptSamples) {
        const parsed = indexParserMod.parseGitIndexBuffer(buf)
        if (parsed.ok) {
          gaps.push(`parseGitIndexBuffer accepted corrupt index (${label})!`)
        }
      }

      // 2. Truncated .git/index on disk -> readGitIndexFile & GitFastStatusEngine fall back cleanly
      const indexPath = join(gitDir, 'index')
      await writeFile(indexPath, realIndexBuf.subarray(0, Math.floor(realIndexBuf.length / 2)))
      let cliFallbacks = 0
      try {
        const fileRes = await indexParserMod.readGitIndexFile(gitDir)
        if (fileRes.ok) {
          gaps.push('readGitIndexFile unexpectedly succeeded on truncated .git/index')
        }
        const engine = new fastStatusMod.GitFastStatusEngine({
          runCliStatus: async () => {
            cliFallbacks += 1
            return '# branch.oid 1111111111111111111111111111111111111111\0# branch.head main\0'
          }
        })
        const stRes = await engine.computeStatus({ repoRoot, gitDir })
        if (stRes.engine !== 'cli-fallback' || cliFallbacks !== 1) {
          gaps.push(`GitFastStatusEngine did not fall back to CLI on truncated index (engine=${stRes.engine}, cli=${cliFallbacks})`)
        }
      } finally {
        await writeFile(indexPath, realIndexBuf)
      }

      // 3. Held .git/index.lock + .git/HEAD.lock -> watcher filters them as 'lockfile' AND GIT_OPTIONAL_LOCKS=0 status succeeds!
      const indexLock = join(gitDir, 'index.lock')
      const headLock = join(gitDir, 'HEAD.lock')
      await writeFile(indexLock, 'locked', 'utf8')
      await writeFile(headLock, 'locked', 'utf8')
      try {
        const f1 = workerCoreMod.classifyEventPath(indexLock, repoRoot, 'win32')
        const f2 = workerCoreMod.classifyEventPath(headLock, repoRoot, 'win32')
        if (!f1.drop || f1.reason !== 'lockfile' || !f2.drop || f2.reason !== 'lockfile') {
          gaps.push(`Watcher filter failed to drop .git lockfiles: index.lock=${f1.reason}, HEAD.lock=${f2.reason}`)
        }
        const stDuringLock = await runGitRaw(repoRoot, [
          '-c', 'core.quotepath=false',
          'status', '--porcelain=2', '--branch', '-z'
        ])
        spawns += 1
        if (stDuringLock.code !== 0) {
          gaps.push(`Read-only git status (GIT_OPTIONAL_LOCKS=0) failed under held index.lock: rc=${stDuringLock.code} ${stDuringLock.stderr}`)
        }
      } finally {
        await rm(indexLock, { force: true })
        await rm(headLock, { force: true })
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: corruptSamples.length + 3,
        detail: gaps.length === 0
          ? `5 corrupt/truncated index shapes rejected cleanly, fast-status fell back to CLI, lockfiles filtered & GIT_OPTIONAL_LOCKS=0 status passed under held index.lock`
          : gaps.join(' | '),
        metrics: { corruptShapesTested: corruptSamples.length, cliFallbacks },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B1-7',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'Orphan unborn branch (git checkout --orphan) with staged files (diff --cached skip + empty original)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b1-7-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'init.c': 'int init = 1;\n'
      })
      const gaps = []
      let spawns = 0

      await runGit(repoRoot, ['checkout', '-q', '--orphan', 'clean-orphan'])
      await runGit(repoRoot, ['rm', '-rf', '-q', '--cached', '.'])
      await writeFile(join(repoRoot, 'orphan.c'), 'int orphan_val = 7;\n', 'utf8')
      await runGit(repoRoot, ['add', 'orphan.c'])
      spawns += 3

      const refs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (!refs.ok || !refs.isUnborn || refs.branch !== 'clean-orphan' || refs.branchOid !== null) {
        gaps.push(`readGitRefsFs orphan branch mismatch: ok=${refs.ok}, isUnborn=${refs.isUnborn}, branch=${refs.branch}, oid=${refs.branchOid}`)
      }

      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        const diffRes = await gu.getGitDiff(repoRoot)
        const contentA = await gu.getGitFileContent(
          repoRoot,
          { filename: 'orphan.c', status: 'A', changeType: 'staged' },
          repoRoot
        )
        const contentM = await gu.getGitFileContent(
          repoRoot,
          { filename: 'orphan.c', status: 'M', changeType: 'staged' },
          repoRoot
        )
        spawns += 3
        if (!diffRes?.success) {
          gaps.push(`getGitDiff failed on orphan unborn branch: ${diffRes?.error}`)
        }
        if (!contentA?.success || contentA.originalContent !== '' || contentA.staleHeadSplitBrain) {
          gaps.push(`Orphan staged A getGitFileContent failed: ${JSON.stringify({ ok: contentA?.success, err: contentA?.error, split: contentA?.staleHeadSplitBrain })}`)
        }
        if (!contentM?.success || contentM.originalContent !== '' || contentM.staleHeadSplitBrain) {
          gaps.push(`Orphan staged M getGitFileContent failed or misclassified as staleHeadSplitBrain: ${JSON.stringify({ ok: contentM?.success, err: contentM?.error, split: contentM?.staleHeadSplitBrain })}`)
        }
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 3,
        detail: gaps.length === 0
          ? 'Orphan unborn branch detected cleanly (isUnborn=true); getGitDiff + staged getGitFileContent returned originalContent="" with staleHeadSplitBrain=false'
          : gaps.join(' | '),
        metrics: { isUnborn: refs.isUnborn, branch: refs.branch },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-4',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Samba-dereferenced 120000 Unix symlinks (index 120000 vs worktree regular file AND directory)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-4-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'real.txt': 'real file body\n',
        'real-dir/nested.c': 'int nested = 1;\n'
      })
      const gaps = []
      let spawns = 0

      // Put TWO 120000 Unix symlinks in the Git index: one pointing to a file, one to a directory
      const pFile = join(root, 't-file')
      const pDir = join(root, 't-dir')
      await writeFile(pFile, 'real.txt', 'utf8')
      await writeFile(pDir, 'real-dir', 'utf8')
      const shaFile = (await runGit(repoRoot, ['hash-object', '-w', pFile])).stdout.trim()
      const shaDir = (await runGit(repoRoot, ['hash-object', '-w', pDir])).stdout.trim()
      await runGit(repoRoot, ['update-index', '--add', '--cacheinfo', `120000,${shaFile},sym-to-file`])
      await runGit(repoRoot, ['update-index', '--add', '--cacheinfo', `120000,${shaDir},sym-to-dir`])
      await runGit(repoRoot, ['commit', '-q', '-m', 'commit 120000 symlinks'])
      spawns += 5

      // Simulate Samba `follow symlinks = yes`:
      //   sym-to-file appears on Windows SMB as a regular file holding target's bytes
      //   sym-to-dir appears on Windows SMB as a REAL DIRECTORY holding target's files!
      await writeFile(join(repoRoot, 'sym-to-file'), 'real file body\n', 'utf8')
      await mkdir(join(repoRoot, 'sym-to-dir'), { recursive: true })
      await writeFile(join(repoRoot, 'sym-to-dir', 'nested.c'), 'int nested = 1;\n', 'utf8')

      let eisdirHits = 0
      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        const diffRes = await gu.getGitDiff(repoRoot)
        spawns += 1
        if (!diffRes?.success) {
          gaps.push(`getGitDiff failed on Samba-dereferenced 120000 symlink dir: ${diffRes?.error}`)
        }
        const fileRes = await gu.getGitFileContent(
          repoRoot,
          { filename: 'sym-to-file', status: 'M', changeType: 'unstaged' },
          repoRoot
        )
        const dirRes = await gu.getGitFileContent(
          repoRoot,
          { filename: 'sym-to-dir', status: 'M', changeType: 'unstaged' },
          repoRoot
        )
        spawns += 2
        if (!fileRes?.success || fileRes.originalContent !== 'real.txt' || fileRes.modifiedContent !== 'real file body\n') {
          gaps.push(`Dereferenced 120000 file symlink content mismatch: ok=${fileRes?.success}, err=${fileRes?.error}`)
        }
        if (typeof dirRes?.error === 'string' && /\bEISDIR\b/i.test(dirRes.error)) {
          eisdirHits += 1
          gaps.push(`Dereferenced 120000 directory symlink leaked raw EISDIR: ${dirRes.error}`)
        }
      }

      // Also exercise GitFastStatusEngine with real CLI fallback on this repo
      const engine = new fastStatusMod.GitFastStatusEngine({
        runCliStatus: async (r) => {
          spawns += 1
          const out = await runGit(r, ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '--branch', '-z'])
          return out.stdout
        }
      })
      const st = await engine.computeStatus({ repoRoot, gitDir })
      if (!st || !st.parsed) {
        gaps.push('GitFastStatusEngine failed on Samba-dereferenced 120000 symlinks')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 4,
        detail: gaps.length === 0
          ? `Samba-dereferenced 120000 file & dir symlinks handled cleanly across getGitDiff, getGitFileContent (EISDIR=${eisdirHits}), and GitFastStatusEngine`
          : gaps.join(' | '),
        metrics: { eisdirHits, engineKind: st?.engine },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-5',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Win32 reserved device names (aux.c/nul.h/con.txt/trailing-dot) & MAX_PATH >260-char deep paths',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-5-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'ok.txt': 'ok\n'
      })
      const gaps = []
      let spawns = 0

      // 1. Pure parser + index torture with Win32 reserved names (NEVER materialize OS device handles!)
      const reservedNames = ['src/aux.c', 'include/nul.h', 'con.txt', 'prn/file.c', 'dir/trailing.']
      const samplePorcelain = reservedNames
        .map((name) => `1 .M N... 100644 100644 100644 ${'a'.repeat(40)} ${'a'.repeat(40)} ${name}`)
        .join('\0') + '\0'
      const parsed = porcelainMod.parseStatusPorcelainV2Z(samplePorcelain)
      if (parsed.files.length !== reservedNames.length) {
        gaps.push(`parseStatusPorcelainV2Z dropped reserved names: got ${parsed.files.length}/${reservedNames.length}`)
      }
      for (const name of reservedNames) {
        const ref = fileBodyReaderMod.buildHeadObjectRef(name, repoRoot, 'win32')
        if (!ref || !ref.endsWith(name)) {
          gaps.push(`buildHeadObjectRef failed on Win32 reserved name: ${name}`)
        }
        const abs = fileEntryPathMod.resolveEntryAbsolutePath('Z:\\repo', name)
        if (!abs) {
          gaps.push(`resolveEntryAbsolutePath failed on reserved name: ${name}`)
        }
      }

      // Inject reserved name `sub/aux.c` directly into Git index (without writing to NTFS!)
      const dummyBlob = join(root, 'aux-body')
      await writeFile(dummyBlob, 'int aux_var = 1;\n', 'utf8')
      const auxSha = (await runGit(repoRoot, ['hash-object', '-w', dummyBlob])).stdout.trim()
      await runGit(repoRoot, ['-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${auxSha},sub/aux.c`])
      spawns += 2
      const idxParsed = await indexParserMod.readGitIndexFile(gitDir)
      if (!idxParsed.ok || !idxParsed.entries.some((e) => e.path === 'sub/aux.c')) {
        gaps.push('readGitIndexFile failed to parse index containing Win32 reserved path sub/aux.c')
      }

      // 2. >260-char MAX_PATH deep paths (pure path normalizers + real deep tree)
      const longUnc = '\\\\fileserver\\share\\' + Array.from({ length: 14 }, (_, i) => `segment_${String(i).padStart(2, '0')}_abcdef0123456789`).join('\\') + '\\deep.c'
      if (longUnc.length <= 260) {
        gaps.push('Test bug: longUnc should exceed 260 chars')
      }
      const normLong = discoverFsMod.normalizeGitFsPath(longUnc, 'win32')
      const invLong = gitDiffPathNormMod.normalizeInvalidationPath(longUnc, 'win32')
      if (!normLong.startsWith('//fileserver/share/') || !invLong.startsWith('//fileserver/share/')) {
        gaps.push('Long >260-char UNC path normalization corrupted leading //')
      }

      // Materialize a real deep path (>265 chars total on Windows using \\?\ extended prefix if needed)
      const deepRelSegments = Array.from({ length: 8 }, (_, i) => `deep_folder_level_${i}_0123456789abcdef`)
      const deepRelFile = [...deepRelSegments, 'long_path_target.c'].join('/')
      const deepAbs = join(repoRoot, ...deepRelSegments, 'long_path_target.c')
      const deepFsTarget = process.platform === 'win32' && deepAbs.length >= 248 ? `\\\\?\\${deepAbs}` : deepAbs
      let deepCreated = false
      try {
        await mkdir(dirname(deepFsTarget), { recursive: true })
        await writeFile(deepFsTarget, 'int long_path_ok = 1;\n', 'utf8')
        deepCreated = true
      } catch {
        // Some Windows policies restrict >260 without LongPathsEnabled even on sub-ops; record cleanly.
      }
      if (deepCreated) {
        const discDeep = await discoverFsMod.discoverGitRepoFs(dirname(deepAbs))
        if (!discDeep.ok || !discDeep.isRepo) {
          gaps.push(`discoverGitRepoFs failed inside >260-char deep directory (len=${deepAbs.length})`)
        }
        const idxDeep = await fsIndexMod.buildFileIndexDetailed(repoRoot, { maxDepth: 16 })
        if (!idxDeep.files.includes(deepRelFile)) {
          gaps.push(`buildFileIndexDetailed missed >260-char file (len=${deepAbs.length})`)
        }
        // Clean up deep dir explicitly with \\?\ prefix so Windows rm never stalls
        await rm(process.platform === 'win32' && deepAbs.length >= 248 ? `\\\\?\\${join(repoRoot, deepRelSegments[0])}` : join(repoRoot, deepRelSegments[0]), {
          recursive: true,
          force: true
        }).catch(() => {})
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: reservedNames.length + 3,
        detail: gaps.length === 0
          ? `5 Win32 reserved names + index sub/aux.c + ${longUnc.length}-char UNC + real ${deepAbs.length}-char deep tree (created=${deepCreated}) verified`
          : gaps.join(' | '),
        metrics: { reservedCount: reservedNames.length, longUncLen: longUnc.length, deepAbsLen: deepAbs.length, deepCreated },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-6',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Non-ASCII UTF-8 / CJK / emoji filenames + staged binary & renamed files in diff --cached HEAD --',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-6-')))
      // Construct CJK + Latin accented + emoji filename via codepoints (keeps source 100% ASCII for lint:comments!)
      const utf8File = `${String.fromCodePoint(0x6587, 0x4ef6)}_caf\u00e9_${String.fromCodePoint(0x1f680)}.txt`
      const { repoRoot } = await initTempGitRepo(join(root, 'repo'), {
        [utf8File]: 'utf8 original line\n',
        'old-name.ts': 'export const renamed = 1\nexport const keep = true\n',
        'asset.bin': 'placeholder'
      })
      const gaps = []
      let spawns = 0

      // Stage: (1) UTF-8 text modification, (2) binary NUL-byte file, (3) renamed file with edit
      await writeFile(join(repoRoot, utf8File), 'utf8 modified line\n', 'utf8')
      await writeFile(join(repoRoot, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03, 0xff]))
      await rm(join(repoRoot, 'old-name.ts'))
      await writeFile(join(repoRoot, 'new-name.ts'), 'export const renamed = 2\nexport const keep = true\n', 'utf8')
      await runGit(repoRoot, ['add', '-A'])
      spawns += 1

      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        const diffRes = await gu.getGitDiff(repoRoot)
        spawns += 2
        if (!diffRes?.success) {
          gaps.push(`getGitDiff failed on staged UTF-8 + binary + rename: ${diffRes?.error}`)
        } else {
          const foundUtf8 = diffRes.files.find((f) => f.filename === utf8File)
          if (!foundUtf8) {
            gaps.push(`UTF-8/CJK/emoji filename missing or octal-escaped in diff files: ${diffRes.files.map((f) => f.filename).join(', ')}`)
          }
        }

        const utf8Content = await gu.getGitFileContent(
          repoRoot,
          { filename: utf8File, status: 'M', changeType: 'staged' },
          repoRoot
        )
        if (!utf8Content?.success || utf8Content.originalContent !== 'utf8 original line\n' || utf8Content.modifiedContent !== 'utf8 modified line\n') {
          gaps.push(`Staged UTF-8/CJK/emoji getGitFileContent mismatch: ok=${utf8Content?.success}, err=${utf8Content?.error}`)
        }

        const binContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'asset.bin', status: 'M', changeType: 'staged' },
          repoRoot
        )
        if (!binContent?.success || !binContent.isBinary) {
          gaps.push(`Staged NUL-byte binary file not flagged isBinary=true: ok=${binContent?.success}, isBinary=${binContent?.isBinary}`)
        }

        const renameContent = await gu.getGitFileContent(
          repoRoot,
          { filename: 'new-name.ts', originalFilename: 'old-name.ts', status: 'R', changeType: 'staged' },
          repoRoot
        )
        if (!renameContent?.success || !renameContent.originalContent.includes('renamed = 1') || !renameContent.modifiedContent.includes('renamed = 2')) {
          gaps.push(`Staged rename getGitFileContent mismatch: ok=${renameContent?.success}, err=${renameContent?.error}`)
        }
        spawns += 3
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 3,
        detail: gaps.length === 0
          ? 'UTF-8/CJK/emoji (non-octal), staged NUL-byte binary (isBinary=true), and staged rename (HEAD:old -> :new) all passed'
          : gaps.join(' | '),
        metrics: { utf8FileBytes: Buffer.byteLength(utf8File, 'utf8') },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-7',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Binary/NUL-byte & >3MiB oversized blobs via cat-file --batch & FileBodyReader (header-time gate)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-7-')))
      const { repoRoot } = await initTempGitRepo(join(root, 'repo'), { 'init.txt': 'ok\n' })
      const gaps = []
      let spawns = 0

      // Commit a 3.5 MiB binary blob (> 3 MiB confirm threshold) + tiny NUL-byte binary blob
      const bigBytes = Math.floor(3.5 * 1024 * 1024)
      const bigBuf = Buffer.alloc(bigBytes, 0x41)
      bigBuf[0] = 0x00
      bigBuf[bigBytes - 1] = 0xff
      const tinyBuf = Buffer.from([0x00, 0x01, 0x02, 0x00, 0xfe, 0xff])
      await writeFile(join(repoRoot, 'big.bin'), bigBuf)
      await writeFile(join(repoRoot, 'tiny.bin'), tinyBuf)
      await runGit(repoRoot, ['add', 'big.bin', 'tiny.bin'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'add large and tiny binaries'])
      spawns += 2

      // 1. GitCatFileBatchManager large-file gating
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())
      const gated = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:big.bin')
      if (!gated.found || !gated.largeFile || gated.sizeBytes !== bigBytes || gated.data.length !== 0) {
        gaps.push(`Batch large-file gate mismatch: found=${gated.found}, largeFile=${gated.largeFile}, size=${gated.sizeBytes}, dataLen=${gated.data.length}`)
      }
      const allowed = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:big.bin', { allowLargeFile: true })
      if (!allowed.found || allowed.largeFile || allowed.data.length !== bigBytes) {
        gaps.push(`Batch allowLargeFile=true read failed: largeFile=${allowed.largeFile}, dataLen=${allowed.data.length}`)
      }
      batchMgr.disposeAll()

      // 2. GitStateMirrorFileBodyReader header-time oversize abort + immediate subsequent binary read recovery
      const bodyReader = new fileBodyReaderMod.GitStateMirrorFileBodyReader({
        resolveGitExecutable: () => GIT_BIN,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => bodyReader.disposeAll())
      const tooLarge = await bodyReader.readHeadFileDetailed(repoRoot, 'big.bin', {
        maxBytes: 1024 * 1024
      })
      if (tooLarge.status !== 'too-large' || tooLarge.content !== null || tooLarge.sizeBytes !== bigBytes) {
        gaps.push(`FileBodyReader header-time oversize gate failed: status=${tooLarge.status}, size=${tooLarge.sizeBytes}`)
      }
      const tinyAfter = await bodyReader.readHeadFileDetailed(repoRoot, 'tiny.bin')
      if (tinyAfter.status !== 'ok' || !tinyAfter.content || !tinyAfter.content.equals(tinyBuf)) {
        gaps.push(`FileBodyReader failed to read tiny NUL binary after oversize abort: status=${tinyAfter.status}`)
      }
      await bodyReader.disposeAll()

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: spawns + 3,
        stats: 4,
        detail: gaps.length === 0
          ? `3.5MiB blob gated at header time (confirm>${largeFilePolicyMod.GIT_LARGE_FILE_CONFIRM_SIZE / (1024 * 1024)}MiB, dataLen=0), allowLargeFile=true ok, FileBodyReader recovered for NUL blob`
          : gaps.join(' | '),
        metrics: { bigBytes, gatedDataLen: gated.data.length, bodyReaderStatus: tooLarge.status },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B3-3',
    pillar: 'P3:Repo-Manifest-Linkfile',
    mode: 'chaos',
    title: 'Pure-FS objects/info/alternates pre-check + clean alternates error (0 raw Command failed stderr wall)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b3-3-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'src/kernel.c': 'int k = 1;\n'
      })
      const gaps = []
      let spawns = 0

      // Write unreachable Linux-host alternates path and remove local loose object for HEAD commit
      // (simulating a zero-local-pack `repo --reference` repo mounted on Windows)
      const altPath = join(gitDir, 'objects', 'info', 'alternates')
      await mkdir(dirname(altPath), { recursive: true })
      await writeFile(altPath, '/srv/mirror/kernel/objects\n', 'utf8')

      // 1. Check pure-FS pre-check helper (landed in #159)
      const inspectAltFn =
        smbCompatMod.inspectUnreachableGitAlternatesFs ??
        discoverFsMod.inspectUnreachableGitAlternatesFs ??
        null
      let inspectWin = null
      let inspectLinux = null
      if (typeof inspectAltFn !== 'function') {
        gaps.push('Missing inspectUnreachableGitAlternatesFs() pure-FS helper in git-smb-compat/git-repo-discover-fs')
      } else {
        inspectWin = await inspectAltFn(gitDir, { platform: 'win32' })
        inspectLinux = await inspectAltFn(gitDir, { platform: 'linux' })
        if (!inspectWin?.hasUnreachablePosixAlternate || inspectWin.hasLocalPacks !== false) {
          gaps.push(`inspectUnreachableGitAlternatesFs win32 mismatch: ${JSON.stringify(inspectWin)}`)
        }
        if (inspectLinux?.hasUnreachablePosixAlternate) {
          gaps.push(`inspectUnreachableGitAlternatesFs should be false on linux: ${JSON.stringify(inspectLinux)}`)
        }
      }

      // 2. Delete loose commit/blob objects so Git genuinely hits unreachable alternates on Windows
      const headSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim()
      spawns += 1
      const headObjPath = join(gitDir, 'objects', headSha.slice(0, 2), headSha.slice(2))
      await rm(headObjPath, { force: true })

      let diffErr = null
      let contentErr = null
      let diffMs = 0
      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        gu.invalidateGitDiffCache(repoRoot, 'manual')
        const t0 = performance.now()
        const diffRes = await gu.getGitDiff(repoRoot)
        diffMs = performance.now() - t0
        diffErr = diffRes?.error ?? null
        if (diffRes?.success) {
          gaps.push('Expected getGitDiff to fail on missing-object unreachable alternates repo')
        } else if (!/alternates/i.test(String(diffErr))) {
          gaps.push(`getGitDiff did not classify unreachable alternates: ${diffErr}`)
        }
        if (typeof diffErr === 'string' && /Command failed:/i.test(diffErr)) {
          gaps.push(`getGitDiff leaked raw Command failed stderr wall on alternates error: ${diffErr.slice(0, 140)}`)
        }

        const contentRes = await gu.getGitFileContent(
          repoRoot,
          { filename: 'src/kernel.c', status: 'M', changeType: 'staged' },
          repoRoot
        )
        contentErr = contentRes?.error ?? null
        if (contentRes?.success) {
          gaps.push('Expected getGitFileContent to fail on missing-object unreachable alternates repo')
        } else if (!/alternates/i.test(String(contentErr))) {
          gaps.push(`getGitFileContent did not classify unreachable alternates: ${contentErr}`)
        }
        if (typeof contentErr === 'string' && (/Command failed:/i.test(contentErr) || /cat-file -s/i.test(contentErr))) {
          gaps.push(`getGitFileContent leaked raw Command failed / cat-file -s stderr wall: ${contentErr.slice(0, 140)}`)
        }
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 3,
        latencyMs: diffMs,
        detail: gaps.length === 0
          ? `Pure-FS alternates pre-check ok (hasLocalPacks=${inspectWin?.hasLocalPacks}); diff (${roundMs(diffMs)}ms) & fileContent returned clean alternates msg with 0 raw Command failed stderr`
          : gaps.join(' | '),
        metrics: { diffMs: roundMs(diffMs), hasInspectHelper: typeof inspectAltFn === 'function', diffErr, contentErr },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B3-4',
    pillar: 'P3:Repo-Manifest-Linkfile',
    mode: 'chaos',
    title: 'Concurrent repo sync mutating 10 .repo projects + manifest.xml simultaneously',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b3-4-')))
      const wsRoot = join(root, 'ws')
      const gaps = []
      let spawns = 0

      await mkdir(join(wsRoot, '.repo'), { recursive: true })
      const projectPaths = Array.from({ length: 10 }, (_, i) => `vendor/acme/proj-${i}`)
      const manifestXml = (extraLink) => `<manifest>
${projectPaths.map((p, i) => `  <project name="acme/p${i}" path="${p}">${i < 5 ? `<linkfile src="inc" dest="links/link-${i}"/>` : ''}${extraLink && i === 9 ? `<linkfile src="inc" dest="links/link-new"/>` : ''}</project>`).join('\n')}
</manifest>\n`
      await writeFile(join(wsRoot, '.repo', 'manifest.xml'), manifestXml(false), 'utf8')

      // Initialize 10 small projects in parallel batches of 5
      const repos = []
      for (let i = 0; i < projectPaths.length; i += 5) {
        const chunk = await Promise.all(
          projectPaths.slice(i, i + 5).map(async (rel) => {
            const r = await initTempGitRepo(join(wsRoot, rel), { 'inc/ver.h': '#define VER 1\n' })
            spawns += 6
            return { rel, ...r }
          })
        )
        repos.push(...chunk)
      }
      for (let i = 0; i < 5; i += 1) {
        await mkdir(join(wsRoot, 'links', `link-${i}`), { recursive: true })
      }
      await mkdir(join(wsRoot, 'links', 'link-new'), { recursive: true })

      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      const smbOpts = { platform: 'win32', isSmbPath: () => true }

      try {
        // Warm digests & linkfile cache before sync
        const preDigests = await Promise.all(repos.map((r) => refsDigestMod.buildMirrorRefsDigest(r.gitDir)))
        const preNewLink = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(
          join(wsRoot, 'links', 'link-new'),
          smbOpts
        )
        if (preNewLink !== null) {
          gaps.push('Expected link-new to be absent before manifest sync')
        }

        // Simulate concurrent repo sync: commit to all 10 repos + rewrite manifest.xml while readers poll
        const syncMutations = Promise.all([
          ...repos.map(async (r, idx) => {
            await writeFile(join(r.repoRoot, 'inc', 'ver.h'), `#define VER 2 // ${idx}\n`, 'utf8')
            await runGit(r.repoRoot, ['add', 'inc/ver.h'])
            await runGit(r.repoRoot, ['commit', '-q', '-m', `sync ${idx}`])
            spawns += 2
          }),
          (async () => {
            const mp = join(wsRoot, '.repo', 'manifest.xml')
            await writeFile(mp, manifestXml(true), 'utf8')
            const futureSec = Date.now() / 1000 + 5
            await utimes(mp, futureSec, futureSec)
          })()
        ])
        const concurrentReaders = Promise.all(
          repos.map((r) =>
            Promise.all([
              refsReaderMod.readGitRefsFs({ gitDir: r.gitDir, repoRoot: r.repoRoot }),
              refsDigestMod.buildMirrorRefsDigest(r.gitDir),
              smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(join(wsRoot, 'links', 'link-0'), smbOpts)
            ])
          )
        )
        await Promise.all([syncMutations, concurrentReaders])

        // Post-sync assertions across all 10 repos + brand-new linkfile
        const postDigests = await Promise.all(repos.map((r) => refsDigestMod.buildMirrorRefsDigest(r.gitDir)))
        const postRefs = await Promise.all(repos.map((r) => refsReaderMod.readGitRefsFs({ gitDir: r.gitDir, repoRoot: r.repoRoot })))
        const postNewLink = await smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(
          join(wsRoot, 'links', 'link-new'),
          smbOpts
        )
        for (let i = 0; i < repos.length; i += 1) {
          if (postDigests[i].digest === preDigests[i].digest) {
            gaps.push(`Repo ${i} refsDigest did not update after concurrent repo sync`)
          }
          if (!postRefs[i].ok || postRefs[i].branchOid === repos[i].headOid) {
            gaps.push(`Repo ${i} branchOid stale after concurrent repo sync`)
          }
        }
        if (!postNewLink || !postNewLink.remappedPath.replace(/\\/g, '/').endsWith('/vendor/acme/proj-9/inc')) {
          gaps.push(`New <linkfile> link-new did not remap after concurrent manifest.xml sync: ${JSON.stringify(postNewLink)}`)
        }
      } finally {
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: repos.length * 3,
        detail: gaps.length === 0
          ? '10-project concurrent repo sync + live manifest.xml update: 0 deadlocks, 10/10 digests & OIDs updated, new <linkfile> immediately remapped'
          : gaps.slice(0, 3).join(' | '),
        metrics: { projectCount: repos.length },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B4-4',
    pillar: 'P4:Scale-Thundering-Herd',
    mode: 'chaos',
    title: '6-way mixed-modality storm (Diff + History + FileContent + Outline + Ripgrep + QuickOpen concurrently)',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b4-4-')))
      const initFiles = {}
      const needle = 'MIXED_STORM_SYMBOL_9B2E'
      for (let i = 0; i < 80; i += 1) {
        initFiles[`src/mod_${i % 8}/file_${i}.c`] =
          `int fn_${i}(int x) { return x + ${i}; }\n// ${i < 5 ? needle : 'normal'}\n`
      }
      const { repoRoot } = await initTempGitRepo(join(root, 'repo'), initFiles)
      await writeFile(join(repoRoot, 'src/mod_0/file_0.c'), `int fn_0(int x) { return x + 999; }\n// ${needle}\n`, 'utf8')
      const gaps = []
      const timings = {}

      // Track event-loop starvation during the 6-way mixed storm
      let maxLoopDriftMs = 0
      let loopActive = true
      const loopProbe = (async () => {
        while (loopActive) {
          const s = performance.now()
          await sleep(15)
          const drift = performance.now() - s - 15
          if (drift > maxLoopDriftMs) maxLoopDriftMs = drift
        }
      })()

      const rgBin = resolveRgBinaryPath()
      const outlineWorkerPath = join(OUT_MAIN_DIR, 'outline-worker-entry.js')
      const gu = compiledGitUtils.available ? compiledGitUtils.mod : null

      const tAll = performance.now()
      const tasks = [
        (async () => {
          const t = performance.now()
          const r = gu ? await gu.getGitDiff(repoRoot) : { success: true }
          timings.diffMs = roundMs(performance.now() - t)
          if (!r?.success) gaps.push(`Mixed storm Diff failed: ${r?.error}`)
        })(),
        (async () => {
          const t = performance.now()
          const r = gu ? await gu.getGitHistory(repoRoot, 20, 0) : { success: true }
          timings.historyMs = roundMs(performance.now() - t)
          if (!r?.success) gaps.push(`Mixed storm History failed: ${r?.error}`)
        })(),
        (async () => {
          const t = performance.now()
          const r = gu
            ? await gu.getGitFileContent(repoRoot, { filename: 'src/mod_0/file_0.c', status: 'M', changeType: 'unstaged' }, repoRoot)
            : { success: true }
          timings.fileContentMs = roundMs(performance.now() - t)
          if (!r?.success) gaps.push(`Mixed storm FileContent failed: ${r?.error}`)
        })(),
        (async () => {
          const t = performance.now()
          if (existsSync(outlineWorkerPath) && existsSync(OUT_TREE_SITTER_DIR)) {
            const w = new Worker(outlineWorkerPath)
            trackDisposable(() => w.terminate())
            try {
              const code = await readFile(join(repoRoot, 'src/mod_0/file_0.c'), 'utf8')
              const parsed = await new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error('outline timeout')), 15_000)
                w.on('message', (m) => {
                  if (m && m.id === 1) {
                    clearTimeout(timer)
                    if (m.ok) res(m.result)
                    else rej(new Error(m.error ?? 'outline err'))
                  }
                })
                w.postMessage({
                  id: 1,
                  method: 'parse',
                  payload: { filePath: join(repoRoot, 'src/mod_0/file_0.c'), content: code, resourcesPath: join(REPO_ROOT, 'out') }
                })
              })
              if (!parsed?.supported || parsed.keptCount < 1) gaps.push('Mixed storm Outline returned 0 symbols')
            } finally {
              await w.terminate()
            }
          }
          timings.outlineMs = roundMs(performance.now() - t)
        })(),
        (async () => {
          const t = performance.now()
          if (rgBin) {
            const args = ripgrepCoreMod.buildRipgrepArgs({
              query: needle,
              isRegex: false,
              isCaseSensitive: true,
              isWholeWord: false
            })
            const out = await execFileAsync(rgBin, args, {
              cwd: repoRoot,
              encoding: 'utf8',
              windowsHide: true,
              timeout: 15_000
            }).catch((e) => ({ stdout: String(e?.stdout ?? ''), stderr: String(e?.stderr ?? '') }))
            const matches = out.stdout.split(/\r?\n/).filter((l) => l.includes('"type":"match"')).length
            if (matches !== 5) gaps.push(`Mixed storm Ripgrep matched ${matches}/5`)
          }
          timings.ripgrepMs = roundMs(performance.now() - t)
        })(),
        (async () => {
          const t = performance.now()
          const idx = await fsIndexMod.buildFileIndexDetailed(repoRoot)
          timings.quickOpenMs = roundMs(performance.now() - t)
          if (idx.files.length !== 80) gaps.push(`Mixed storm QuickOpen indexed ${idx.files.length}/80`)
        })()
      ]
      await Promise.all(tasks)
      const wallMs = performance.now() - tAll
      loopActive = false
      await loopProbe

      const values = Object.values(timings)
      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 4,
        stats: 80,
        latencyMs: wallMs,
        p95Ms: percentile(values, 95),
        detail: gaps.length === 0
          ? `6-way mixed storm passed in ${roundMs(wallMs)}ms (p95=${percentile(values, 95)}ms, maxLoopDrift=${roundMs(maxLoopDriftMs)}ms)`
          : gaps.join(' | '),
        metrics: { ...timings, wallMs: roundMs(wallMs), maxLoopDriftMs: roundMs(maxLoopDriftMs) },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B4-5',
    pillar: 'P4:Scale-Thundering-Herd',
    mode: 'chaos',
    title: 'Mega-remote timeout backoff (60s->180s->300s) + fscache/preloadIndex + container-above-.repo rg + shutdown dispose',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b4-5-')))
      const gaps = []

      // 1. Verify prependWindowsSmbWorktreeGitArgs / applyWindowsSmbReadOnlyWorktreeArgs injects fscache + preloadIndex
      const worktreeRes = smbCompatMod.applyWindowsSmbReadOnlyWorktreeArgs(
        ['status', '--porcelain=2', '-z'],
        'Z:\\ws\\mega',
        { platform: 'win32', nativeRealpathSync: () => '\\\\fileserver\\share\\ws\\mega' }
      )
      for (const flag of ['core.checkstat=minimal', 'core.filemode=false', 'core.fscache=true', 'core.preloadIndex=true']) {
        if (!worktreeRes.args.includes(flag)) {
          gaps.push(`SMB worktree args missing ${flag}: ${worktreeRes.args.join(' ')}`)
        }
      }

      // 2. Verify remote status timeout backoff schedule (60s -> 180s -> 300s capped; local = 0)
      const timeoutBackoffFn = workerCoreMod.computeRemoteStatusTimeoutBackoffMs ?? null
      let remoteSchedule = null
      let localBackoff = null
      if (typeof timeoutBackoffFn !== 'function') {
        gaps.push('Missing computeRemoteStatusTimeoutBackoffMs() in electron/main/git-state-mirror-worker-core.ts')
      } else {
        remoteSchedule = [1, 2, 3, 4].map((c) => timeoutBackoffFn(c, 'mega-remote', { isRemote: true }))
        localBackoff = timeoutBackoffFn(1, 'default', { isRemote: false })
        if (remoteSchedule[0] !== 60_000 || remoteSchedule[1] !== 180_000 || remoteSchedule[2] !== 300_000 || remoteSchedule[3] !== 300_000) {
          gaps.push(`Remote status timeout backoff unexpected: ${JSON.stringify(remoteSchedule)}`)
        }
        if (localBackoff !== 0) {
          gaps.push(`Local repo should have 0 remote timeout backoff, got ${localBackoff}`)
        }
      }

      // 3. Container-above-.repo Ripgrep auto-exclude globs (depth-1 child/.repo/manifest.xml)
      const containerDir = join(root, 'container')
      const wsDir = join(containerDir, 'source_code')
      await mkdir(join(wsDir, '.repo'), { recursive: true })
      await mkdir(join(wsDir, 'vendor', 'acme', 'cam_src', 'pkg'), { recursive: true })
      await mkdir(join(wsDir, 'vendor', 'acme', 'apps', 'cam'), { recursive: true })
      await writeFile(
        join(wsDir, '.repo', 'manifest.xml'),
        `<manifest>
  <project name="acme/apps" path="vendor/acme/apps"/>
  <project name="acme/cam" path="vendor/acme/cam_src">
    <linkfile src="pkg" dest="vendor/acme/apps/cam"/>
  </project>
</manifest>\n`,
        'utf8'
      )
      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      let containerGlobs = []
      try {
        containerGlobs = await ripgrepCoreMod.resolveRipgrepAutoExcludeGlobs(containerDir, {
          platform: 'win32',
          isSmbPath: () => true
        })
        const hasChildPrefixed = containerGlobs.some((g) => g.includes('source_code/vendor/acme/apps/cam'))
        if (!hasChildPrefixed) {
          gaps.push(`Container-above-.repo Ripgrep missed child-prefixed exclude globs: got ${JSON.stringify(containerGlobs)}`)
        }
      } finally {
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      }

      // 4. Verify gitRuntimeManager.beginShutdown() disposes gitCatFileBatch so temp repo deletes cleanly on Windows!
      // Run inside an isolated Node child process so the parent harness keeps a live GitRuntimeManager for later checks.
      let rmAfterShutdownOk = true
      if (compiledGitUtils.available && compiledGitUtils.gitUtilsChunk) {
        const subRepoDir = join(root, 'shutdown-test-repo')
        await initTempGitRepo(subRepoDir, { 'x.txt': 'hello\n' })
        const chunkPath = join(OUT_MAIN_DIR, compiledGitUtils.gitUtilsChunk)
        const childCode = `
          const { rm } = require('node:fs/promises');
          const gu = require(process.argv[1]);
          const repo = process.argv[2];
          (async () => {
            await gu.getGitFileContent(repo, { filename: 'x.txt', status: 'M', changeType: 'staged' }, repo);
            gu.gitRuntimeManager.beginShutdown();
            const deadline = Date.now() + 500;
            let lastErr = null;
            while (Date.now() < deadline) {
              try {
                await rm(repo, { recursive: true, force: true });
                process.exit(0);
              } catch (e) {
                lastErr = e;
                await new Promise((r) => setTimeout(r, 40));
              }
            }
            throw lastErr || new Error('Timed out waiting for folder unlock within 500ms');
          })().catch((e) => {
            console.error(String(e && e.code ? e.code + ': ' + e.message : e));
            process.exit(1);
          });
        `
        try {
          await execFileAsync(process.execPath, ['-e', childCode, chunkPath, subRepoDir], {
            cwd: REPO_ROOT,
            env: CLEAN_GIT_ENV,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30_000
          })
          if (existsSync(subRepoDir)) {
            rmAfterShutdownOk = false
            gaps.push('Folder still existed after child gitRuntimeManager.beginShutdown() cleanup')
          }
        } catch (err) {
          rmAfterShutdownOk = false
          gaps.push(`Folder stayed locked after gitRuntimeManager.beginShutdown() (gitCatFileBatch not disposed): ${String(err?.stderr || err?.message || err).trim()}`)
        }
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 2,
        stats: 4,
        detail: gaps.length === 0
          ? `fscache+preloadIndex ok, timeoutBackoff=${JSON.stringify(remoteSchedule)}, containerRgGlobs=${containerGlobs.length}, shutdownDisposeUnlocked=${rmAfterShutdownOk}`
          : gaps.join(' | '),
        metrics: { remoteSchedule, localBackoff, containerGlobsCount: containerGlobs.length, rmAfterShutdownOk },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B5-4',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: 'Multi-hop SMB share flap (online->EIO->ENOENT->ETIMEDOUT->online) across batch, stat-gate, and rg',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b5-4-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), { 'a.txt': 'ok\n' })
      const gaps = []

      // 1. Multi-hop UNC flap: online -> EIO -> ENOENT -> ETIMEDOUT -> online
      smbCompatMod.clearWindowsSmbUncCache()
      let nowMs = 20_000_000
      let phase = 'online'
      const flapRealpath = (p) => {
        if (phase !== 'online') {
          throw Object.assign(new Error(`SMB ${phase}`), { code: phase })
        }
        return p.replace(/^Z:/i, '\\\\fileserver\\share')
      }
      try {
        const u0 = smbCompatMod.resolveWindowsSmbUncPath('Z:\\flap\\r0', {
          platform: 'win32', now: () => nowMs, useCacheInTest: true, nativeRealpathSync: flapRealpath
        })
        if (u0 !== '//fileserver/share/flap/r0') gaps.push('Initial online UNC failed')
        for (const errCode of ['EIO', 'ENOENT', 'ETIMEDOUT']) {
          phase = errCode
          nowMs += 4_000
          smbCompatMod.resolveWindowsSmbUncPath('Z:\\flap\\r1', {
            platform: 'win32', now: () => nowMs, useCacheInTest: true, nativeRealpathSync: flapRealpath
          })
          const stillRemote = smbCompatMod.isRemoteNetworkPath('Z:\\flap\\r1', {
            platform: 'win32', now: () => nowMs, useCacheInTest: true, nativeRealpathSync: flapRealpath
          })
          if (!stillRemote) gaps.push(`Share flap ${errCode} erased known-remote state for Z:`)
        }
        phase = 'online'
        nowMs += 4_000
        const uBack = smbCompatMod.resolveWindowsSmbUncPath('Z:\\flap\\r1', {
          platform: 'win32', now: () => nowMs, useCacheInTest: true, nativeRealpathSync: flapRealpath
        })
        if (uBack !== '//fileserver/share/flap/r1') {
          gaps.push(`UNC did not recover after EIO->ENOENT->ETIMEDOUT->online flap: ${uBack}`)
        }
      } finally {
        smbCompatMod.clearWindowsSmbUncCache()
      }

      // 2. stat-gate probe during EIO/ETIMEDOUT faults -> must not throw unhandled error, recovers cleanly online
      for (const errCode of ['EIO', 'ENOENT', 'ETIMEDOUT']) {
        const snap = await statGateMod.probeRepoStatSnapshot({
          repoRoot,
          gitDir,
          trackedFiles: [],
          trackedParentDirs: [],
          fsDeps: {
            statPath: async () => null,
            lstatPath: async () => null,
            readTextFile: async () => null
          }
        })
        if (!snap || snap.components.index !== 'missing') {
          gaps.push(`stat-gate fault snapshot malformed under ${errCode}`)
        }
      }
      const recoveredSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      if (recoveredSnap.components.index === 'missing') {
        gaps.push('stat-gate did not recover after share returned online')
      }

      // 3. Batch daemon killed mid-flight by EIO -> cleanly respawns on next read
      let spawnNum = 0
      const createdProcs = []
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        spawnFn: () => {
          spawnNum += 1
          const p = makeFakeChildProcess()
          createdProcs.push(p)
          const idx = spawnNum
          p.stdin.on('data', () => {
            if (idx === 1) {
              p.stderr.end('fatal: unable to read object (EIO)\n')
              p.emit('close', 128, null)
            } else {
              const b = Buffer.from('back-online\n', 'utf8')
              p.stdout.write(`cccccccccccccccccccccccccccccccccccccccc blob ${b.length}\n`)
              p.stdout.write(b)
              p.stdout.write('\n')
            }
          })
          return p
        }
      })
      trackDisposable(() => batchMgr.disposeAll())
      let firstFailed = false
      try {
        await batchMgr.readObject('Z:\\flap\\r1', 'git.exe', 'HEAD:a.txt')
      } catch {
        firstFailed = true
      }
      const secondOk = await batchMgr.readObject('Z:\\flap\\r1', 'git.exe', 'HEAD:a.txt')
      batchMgr.disposeAll()
      await new Promise((resolve) => setImmediate(resolve))
      if (!firstFailed || !secondOk.found || secondOk.data.toString('utf8') !== 'back-online\n') {
        gaps.push(`Batch flap recovery failed: firstFailed=${firstFailed}, secondFound=${secondOk.found}`)
      }

      // 4. Ripgrep timeout & EIO classification (must surface error, never silent 0 matches)
      const rgTimeout = ripgrepCoreMod.classifyRipgrepExitError({
        code: null, signal: 'SIGTERM', stderr: '', matchCount: 0, limitReached: false, userCancelled: false, timedOut: true, timeoutMs: 30_000
      })
      const rgEio = ripgrepCoreMod.classifyRipgrepExitError({
        code: 2, signal: null, stderr: 'IO error on network share: EIO', matchCount: 0, limitReached: false, userCancelled: false, timedOut: false, timeoutMs: 30_000
      })
      if (!rgTimeout || !rgEio) {
        gaps.push(`Ripgrep error classification silently swallowed timeout/EIO (timeout=${rgTimeout}, eio=${rgEio})`)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: spawnNum,
        stats: 6,
        detail: gaps.length === 0
          ? 'Multi-hop online->EIO->ENOENT->ETIMEDOUT->online flap recovered cleanly across UNC cache, stat-gate, batch daemon (2 spawns, 0 zombies), and rg classifier'
          : gaps.join(' | '),
        metrics: { batchSpawns: spawnNum, allProcsKilled: createdProcs.every((p) => isFakeProcTerminated(p)) },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B5-5',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: 'Rapid concurrent dispose() + in-flight read() race on GitCatFileBatchManager & FileBodyReader',
    run: async () => {
      const gaps = []
      const allBatchProcs = []
      const allReaderProcs = []
      let unhandled = 0
      const onUnhandled = () => { unhandled += 1 }
      process.on('unhandledRejection', onUnhandled)

      try {
        // 1. Race GitCatFileBatchManager: 5 rounds of concurrent reads + mid-flight disposeForRepo/disposeAll
        const mgr = new catFileCoreMod.GitCatFileBatchManager({
          platform: 'win32',
          getEnv: () => CLEAN_GIT_ENV,
          spawnFn: () => {
            const p = makeFakeChildProcess()
            allBatchProcs.push(p)
            p.stdin.on('data', () => {
              setTimeout(() => {
                if (isFakeProcTerminated(p)) return
                const b = Buffer.from('raced-ok\n', 'utf8')
                p.stdout.write(`dddddddddddddddddddddddddddddddddddddddd blob ${b.length}\n`)
                p.stdout.write(b)
                p.stdout.write('\n')
              }, 20)
            })
            return p
          }
        })
        trackDisposable(() => mgr.disposeAll())

        for (let round = 0; round < 5; round += 1) {
          const reads = Array.from({ length: 4 }, (_, i) =>
            mgr.readObject('Z:\\race\\repo', 'git.exe', `HEAD:f${i}.txt`).catch(() => ({ raced: true }))
          )
          await sleep(5)
          if (round % 2 === 0) mgr.disposeForRepo('Z:\\race\\repo', 'win32')
          else mgr.disposeAll()
          await Promise.all(reads)
        }
        // Final post-race read MUST succeed cleanly!
        const postMgr = await mgr.readObject('Z:\\race\\repo', 'git.exe', 'HEAD:after.txt')
        mgr.disposeAll()
        await new Promise((resolve) => setImmediate(resolve))
        if (!postMgr.found || postMgr.data.toString('utf8') !== 'raced-ok\n') {
          gaps.push('GitCatFileBatchManager failed to recover after concurrent dispose/read race')
        }
        if (!allBatchProcs.every((p) => isFakeProcTerminated(p))) {
          gaps.push(`GitCatFileBatchManager leaked live child processes (${allBatchProcs.filter((p) => !isFakeProcTerminated(p)).length}/${allBatchProcs.length})`)
        }

        // 2. Race GitStateMirrorFileBodyReader: 5 rounds of concurrent readHeadFileDetailed + disposeRepo/disposeAll
        const reader = new fileBodyReaderMod.GitStateMirrorFileBodyReader({
          platform: 'win32',
          resolveGitExecutable: () => 'git.exe',
          getEnv: () => CLEAN_GIT_ENV,
          spawnFn: () => {
            const p = makeFakeChildProcess()
            allReaderProcs.push(p)
            p.stdin.on('data', () => {
              setTimeout(() => {
                if (isFakeProcTerminated(p)) return
                const b = Buffer.from('mirror-raced-ok\n', 'utf8')
                p.stdout.write(`eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee blob ${b.length}\n`)
                p.stdout.write(b)
                p.stdout.write('\n')
              }, 20)
            })
            return p
          },
          execFileFn: async () => {
            throw new Error('intentional fallback blocked during dispose race')
          }
        })
        trackDisposable(() => reader.disposeAll())

        for (let round = 0; round < 5; round += 1) {
          const reads = Array.from({ length: 4 }, (_, i) =>
            reader.readHeadFileDetailed('Z:\\race\\repo', `f${i}.txt`)
          )
          await sleep(5)
          await (round % 2 === 0 ? reader.disposeRepo('Z:\\race\\repo') : reader.disposeAll())
          await Promise.all(reads)
        }
        const postReader = await reader.readHeadFileDetailed('Z:\\race\\repo', 'after.txt')
        await reader.disposeAll()
        if (postReader.status !== 'ok' || postReader.content?.toString('utf8') !== 'mirror-raced-ok\n') {
          gaps.push(`FileBodyReader failed to recover after dispose race: status=${postReader.status}`)
        }
        if (!allReaderProcs.every((p) => isFakeProcTerminated(p))) {
          gaps.push(`FileBodyReader leaked live child processes (${allReaderProcs.filter((p) => !isFakeProcTerminated(p)).length}/${allReaderProcs.length})`)
        }
        await sleep(20)
        if (unhandled > 0) {
          gaps.push(`Concurrent dispose/read race triggered ${unhandled} unhandledRejection(s)`)
        }
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: allBatchProcs.length + allReaderProcs.length,
        stats: 10,
        detail: gaps.length === 0
          ? `10 rounds of concurrent dispose+read races across BatchManager (${allBatchProcs.length} procs) & FileBodyReader (${allReaderProcs.length} procs): 0 unhandled rejections, 0 leaked procs, clean post-race recovery`
          : gaps.join(' | '),
        metrics: { batchProcs: allBatchProcs.length, readerProcs: allReaderProcs.length, unhandled },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Benchmark Suite v3 Expansion — Final 6 Convergence Edge Scenarios
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B1-8',
    pillar: 'P1:SMB2-Cache-Coherence',
    mode: 'chaos',
    title: 'Remote HEAD: missing double-miss cap (at most 1 recycle retry, zero infinite loop)',
    run: async () => {
      const gaps = []

      // 1. GitCatFileBatchManager: genuinely deleted file in HEAD returns missing twice -> must stop at <=2 spawns!
      let batchSpawns = 0
      const batchProcs = []
      const mgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: 'win32',
        getEnv: () => CLEAN_GIT_ENV,
        resolveSmbUncPath: (p) => p.replace(/^Z:/i, '//fileserver/share').replace(/\\/g, '/'),
        spawnFn: () => {
          batchSpawns += 1
          const p = makeFakeChildProcess()
          batchProcs.push(p)
          p.stdin.on('data', (chunk) => {
            const ref = chunk.toString('utf8').trim()
            p.stdout.write(`${ref} missing\n`)
          })
          return p
        }
      })
      trackDisposable(() => mgr.disposeAll())
      const r1 = await mgr.readObject('Z:\\ws\\repo', 'git.exe', 'HEAD:deleted-file.c', undefined, null, {
        retryMissingHeadOnRemote: true
      })
      mgr.disposeAll()
      await new Promise((resolve) => setImmediate(resolve))
      if (r1.found !== false) {
        gaps.push(`Expected found=false for genuinely missing HEAD ref, got ${r1.found}`)
      }
      if (batchSpawns > 2) {
        gaps.push(`Remote HEAD: missing retry looped too many times (spawns=${batchSpawns}, max=2)`)
      }
      if (!batchProcs.every((p) => isFakeProcTerminated(p))) {
        gaps.push('B1-8 GitCatFileBatchManager leaked live process')
      }

      // 2. GitStateMirrorFileBodyReader: HEAD:deleted-file.c missing twice -> status='missing', <=2 spawns!
      let readerSpawns = 0
      const readerProcs = []
      const reader = new fileBodyReaderMod.GitStateMirrorFileBodyReader({
        platform: 'win32',
        isRemotePath: () => true,
        resolveGitExecutable: () => 'git.exe',
        getEnv: () => CLEAN_GIT_ENV,
        spawnFn: () => {
          readerSpawns += 1
          const p = makeFakeChildProcess()
          readerProcs.push(p)
          p.stdin.on('data', (chunk) => {
            const ref = chunk.toString('utf8').trim()
            p.stdout.write(`${ref} missing\n`)
          })
          return p
        }
      })
      trackDisposable(() => reader.disposeAll())
      const r2 = await reader.readHeadFileDetailed('Z:\\ws\\repo', 'deleted-file.c')
      await reader.disposeAll()
      if (r2.status !== 'missing') {
        gaps.push(`Expected FileBodyReader status='missing', got ${r2.status}`)
      }
      if (readerSpawns > 2) {
        gaps.push(`FileBodyReader HEAD: missing retry looped too many times (spawns=${readerSpawns}, max=2)`)
      }
      if (!readerProcs.every((p) => isFakeProcTerminated(p))) {
        gaps.push('B1-8 FileBodyReader leaked live process')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: batchSpawns + readerSpawns,
        stats: 2,
        detail: gaps.length === 0
          ? `Genuinely missing HEAD: ref capped cleanly (BatchManager spawns=${batchSpawns}, FileBodyReader spawns=${readerSpawns}, 0 leaked procs)`
          : gaps.join(' | '),
        metrics: { batchSpawns, readerSpawns },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B2-8',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'CRLF / .gitattributes (* text=auto) + unset local core.autocrlf conservative CLI delegation on win32',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-8-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        '.gitattributes': '* text=auto\n',
        'src/main.c': 'int main(void) {\n  return 0;\n}\n'
      })
      const gaps = []
      let spawns = 0

      // 1. Pure detector check (returns GitAttributeHazard[])
      if (refsReaderMod.detectTransformGitAttributes('* text=auto\n').length === 0) {
        gaps.push('detectTransformGitAttributes missed `* text=auto`')
      }
      if (refsReaderMod.detectTransformGitAttributes('*.png binary\n').length !== 0) {
        gaps.push('detectTransformGitAttributes falsely flagged `*.png binary`')
      }

      // 2. readGitRefsFs detects transform .gitattributes -> conservatively disables raw-byte ts-fast
      const refs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (!refs.ok || refs.capabilities.canUseFastStatus !== false) {
        gaps.push(`Expected canUseFastStatus=false with .gitattributes '* text=auto', got ok=${refs.ok}, canUse=${refs.capabilities?.canUseFastStatus}`)
      }

      // 3. GitFastStatusEngine delegates cleanly to CLI without falsely marking LF files dirty!
      let cliCalls = 0
      const engine = new fastStatusMod.GitFastStatusEngine({
        platform: 'win32',
        runCliStatus: async (r) => {
          cliCalls += 1
          spawns += 1
          const out = await runGit(r, ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '--branch', '-z'])
          return out.stdout
        }
      })
      const st1 = await engine.computeStatus({ repoRoot, gitDir })
      // Touch src/main.c mtime forward so stat-match cannot shortcut and run outside the
      // 2s racy-git window: GitFastStatusEngine MUST fall back specifically for
      // `gitattributes-filter` rather than raw-byte SHA-1 hashing (`ts-fast`).
      const touchedTime = new Date(Date.now() + 5_000)
      await utimes(join(repoRoot, 'src/main.c'), touchedTime, touchedTime)
      const st2 = await engine.computeStatus({
        repoRoot,
        gitDir,
        changedPathsHint: ['src/main.c'],
        now: Date.now() + 10_000
      })
      if (
        st1.engine !== 'cli-fallback' ||
        st2.engine !== 'cli-fallback' ||
        st2.fallbackReason !== 'gitattributes-filter' ||
        cliCalls < 2
      ) {
        gaps.push(
          `Expected conservative gitattributes-filter cli-fallback on .gitattributes repo (e1=${st1.engine}, e2=${st2.engine}, reason2=${st2.fallbackReason}, cli=${cliCalls})`
        )
      }
      if (st2.parsed.files.length !== 0) {
        gaps.push(`Expected 0 false CRLF dirty files, got ${st2.parsed.files.length}`)
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: 4,
        detail: gaps.length === 0
          ? `Transform .gitattributes detected (fallback=${refs.capabilities.fallbackReason}); GitFastStatusEngine safely delegated to CLI with 0 false dirty files`
          : gaps.join(' | '),
        metrics: { fallbackReason: refs.capabilities.fallbackReason, cliCalls, falseDirty: st2.parsed.files.length },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B3-5',
    pillar: 'P3:Repo-Manifest-Linkfile',
    mode: 'chaos',
    title: 'Linked Git worktree (git worktree add) + .git gitfile commondir + alternates inspection on SMB',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b3-5-')))
      const { repoRoot: mainRepo, gitDir: mainGitDir } = await initTempGitRepo(join(root, 'main-repo'), {
        'src/core.c': 'int core = 1;\n'
      })
      const wtDir = join(root, 'wt-feature')
      const gaps = []
      let spawns = 0

      await runGit(mainRepo, ['worktree', 'add', '-q', '-b', 'wt-branch', wtDir])
      spawns += 1

      // 1. Pure-FS discovery on linked worktree (`.git` is a gitfile with `commondir`)
      const disc = await discoverFsMod.discoverGitRepoFs(wtDir)
      if (!disc.ok || !disc.isRepo || !disc.isWorktree || disc.dotGitKind !== 'file') {
        gaps.push(`Linked worktree discoverGitRepoFs mismatch: ${JSON.stringify(disc)}`)
      }
      const expectedMainGitDir = canonicalSafeDirectoryPath(mainGitDir)
      if (!disc.commonDir || disc.commonDir.replace(/\\/g, '/').toLowerCase() !== expectedMainGitDir.toLowerCase()) {
        gaps.push(`Linked worktree commonDir mismatch: got ${disc.commonDir}, expected ${expectedMainGitDir}`)
      }

      // 2. stat-gate + refs-digest + readGitRefsFs on linked worktree
      const [snap, digest, refs] = await Promise.all([
        statGateMod.probeRepoStatSnapshot({ repoRoot: wtDir, gitDir: disc.gitDir, trackedFiles: [], trackedParentDirs: [] }),
        refsDigestMod.buildMirrorRefsDigest(disc.gitDir),
        refsReaderMod.readGitRefsFs({ gitDir: disc.gitDir, commonDir: disc.commonDir, repoRoot: wtDir })
      ])
      if (!refs.ok || refs.branch !== 'wt-branch') {
        gaps.push(`Linked worktree readGitRefsFs mismatch: ok=${refs.ok}, branch=${refs.branch}`)
      }
      if (!snap.components.activeRef.startsWith('refs/heads/wt-branch|')) {
        gaps.push(`Linked worktree stat-gate activeRef mismatch: ${snap.components.activeRef}`)
      }
      if (!digest.digest || digest.refCount < 2) {
        gaps.push(`Linked worktree refsDigest missed shared refs: refCount=${digest.refCount}`)
      }

      // 3. inspectUnreachableGitAlternatesFs follows linked worktree commondir to shared objects/info/alternates!
      const altPath = join(mainGitDir, 'objects', 'info', 'alternates')
      await mkdir(dirname(altPath), { recursive: true })
      await writeFile(altPath, '/srv/mirror/shared.git/objects\n', 'utf8')
      const altCheck = await smbCompatMod.inspectUnreachableGitAlternatesFs(disc.gitDir, { platform: 'win32' })
      if (!altCheck.hasUnreachablePosixAlternate || altCheck.unreachablePaths[0] !== '/srv/mirror/shared.git/objects') {
        gaps.push(`inspectUnreachableGitAlternatesFs failed to follow worktree commondir: ${JSON.stringify(altCheck)}`)
      }

      // Cleanly remove worktree before temp dir cleanup
      await runGitRaw(mainRepo, ['worktree', 'remove', '--force', wtDir])
      spawns += 1

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats: snap.statCount + digest.refCount,
        detail: gaps.length === 0
          ? `Linked worktree discovered (dotGitKind=file, isWorktree=true), stat-gate/refs-digest/refs-reader ok, alternates resolved through commondir`
          : gaps.join(' | '),
        metrics: { refCount: digest.refCount, statCount: snap.statCount, altDetected: altCheck.hasUnreachablePosixAlternate },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B5-6',
    pillar: 'P5:Transport-Watcher-Faults',
    mode: 'chaos',
    title: 'SQLite read-only policy & zero-WAL/SHM-sidecar contract for SMB preview',
    run: async () => {
      const gaps = []
      const readOnlyQueries = [
        'SELECT * FROM items LIMIT 50;',
        '  -- comment\nSELECT count(*) FROM items; /* tail */',
        "SELECT 'INSERT INTO t VALUES (1)' AS literal_sql;",
        'WITH cte AS (SELECT 1 AS n) SELECT * FROM cte;',
        'EXPLAIN QUERY PLAN SELECT * FROM items;',
        'VALUES (1, 2, 3);',
        'PRAGMA table_info(items);',
        'PRAGMA integrity_check;'
      ]
      const mutatingQueries = [
        "INSERT INTO items VALUES (1, 'a');",
        "UPDATE items SET name = 'b';",
        'DELETE FROM items;',
        'CREATE TABLE t2 (id INT);',
        'DROP TABLE items;',
        'VACUUM;',
        'PRAGMA journal_mode = WAL;',
        'PRAGMA optimize;'
      ]
      for (const q of readOnlyQueries) {
        if (!sqliteReadonlyMod.isReadOnlySqliteStatement(q)) {
          gaps.push(`Read-only SQLite query misclassified as mutating: ${q}`)
        }
      }
      for (const q of mutatingQueries) {
        if (sqliteReadonlyMod.isReadOnlySqliteStatement(q)) {
          gaps.push(`Mutating SQLite query misclassified as read-only: ${q}`)
        }
      }

      // Verify project-editor-utils uses { readonly: true } for read-only inspection so SMB never writes -wal/-shm locks
      const editorUtilsSrc = readFileSync(join(REPO_ROOT, 'electron', 'main', 'project-editor-utils.ts'), 'utf8')
      if (!/readonly:\s*true/.test(editorUtilsSrc) || !/isReadOnlySqliteStatement/.test(editorUtilsSrc)) {
        gaps.push('project-editor-utils.ts missing readonly:true / isReadOnlySqliteStatement guard')
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: readOnlyQueries.length + mutatingQueries.length + 1,
        detail: gaps.length === 0
          ? `${readOnlyQueries.length} RO queries + ${mutatingQueries.length} mutating queries classified accurately; project-editor-utils readonly:true contract verified`
          : gaps.join(' | '),
        metrics: { roCount: readOnlyQueries.length, mutatingCount: mutatingQueries.length },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B6-2',
    pillar: 'P6:Path-Topology-Matrix',
    mode: 'chaos',
    title: 'Shell & URL metacharacters in SMB share/dir paths ($ / % / & / () / # / spaces)',
    run: async () => {
      const gaps = []
      let checks = 0
      const check = (cond, msg) => {
        checks += 1
        if (!cond) gaps.push(msg)
      }
      const gnarlyUnc = '\\\\fileserver\\share$\\dev (1) & 100% #2\\repo'
      const gnarlyFile = `${gnarlyUnc}\\docs\\index.html`

      // 1. cmd.exe UNC bootstrap must pass path via env var (zero raw shell command injection!)
      const cmdRes = terminalCommandMod.resolveWindowsCmdUncSpawn({
        platform: 'win32',
        shellKind: 'cmd',
        execArgs: [],
        cwd: gnarlyUnc,
        fallbackCandidates: ['C:\\Users\\dev']
      })
      check(cmdRes.applied === true && cmdRes.spawnCwd === 'C:\\Users\\dev', 'cmd.exe gnarly UNC did not apply fallback cwd')
      check(cmdRes.extraEnv[terminalCommandMod.WINDOWS_CMD_UNC_CWD_ENV] === gnarlyUnc, 'cmd.exe env var mangled gnarly UNC')
      check(typeof cmdRes.spawnArgs === 'string' && !cmdRes.spawnArgs.includes('& 100%'), 'cmd.exe spawnArgs interpolated raw metacharacters')

      // 2. buildChangeDirectoryCommand escapes & and % for cmd.exe
      const cdCmd = terminalCommandMod.buildChangeDirectoryCommand('win32', gnarlyUnc, 'cmd')
      check(cdCmd.startsWith('pushd ') && cdCmd.includes('^&') && cdCmd.includes('^%'), `cmd pushd did not escape & / %: ${cdCmd}`)

      // 3. RFC 8089 file:// URL encodes %, #, and spaces cleanly
      const fUrl = fileUrlMod.toFileUrl(gnarlyFile, 'win32')
      check(fUrl.startsWith('file://fileserver/share$/') && fUrl.includes('%25') && fUrl.includes('%23'), `toFileUrl mangled metacharacters: ${fUrl}`)

      // 4. HTML preview URL build + resolve round-trip with $, %, &, (), #, spaces
      const previewUrl = htmlPreviewPathMod.buildHtmlPreviewUrl('sess_meta', gnarlyFile, 0, 'win32')
      const previewResolved = htmlPreviewPathMod.resolveHtmlPreviewRequest(previewUrl, {
        sessionId: 'sess_meta',
        rootPath: gnarlyUnc,
        platform: 'win32'
      })
      check(previewResolved.success === true, `html-preview roundtrip failed on metacharacter UNC: ${JSON.stringify(previewResolved)}`)

      // 5. safe.directory hardened args + GitDiff invalidation normalization
      const hardened = safeDirMod.buildHardenedReadOnlyGitArgs(gnarlyUnc, ['status'], 'win32')
      check(
        hardened[1] === 'safe.directory=%(prefix)///fileserver/share$/dev (1) & 100% #2/repo',
        `safe.directory mangled metacharacter UNC: ${hardened[1]}`
      )
      const normInv = gitDiffPathNormMod.normalizeInvalidationPath(gnarlyUnc, 'win32')
      check(normInv === '//fileserver/share$/dev (1) & 100% #2/repo', `GitDiff normalizeInvalidationPath mangled metacharacter UNC: ${normInv}`)

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 0,
        stats: checks,
        detail: gaps.length === 0
          ? `${checks}/${checks} metacharacter SMB UNC assertions passed ($ / % / & / () / # / spaces across cmd, file://, html-preview, safe.dir, GitDiff)`
          : gaps.slice(0, 3).join(' | '),
        metrics: { checks, failed: gaps.length },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B7-2',
    pillar: 'P7:Trust-Cache-Coherence',
    mode: 'chaos',
    title: 'Real GitStateMirror worker thread (out/main/git-state-mirror-worker-entry.js) end-to-end soak & shutdown',
    run: async () => {
      const workerPath = join(OUT_MAIN_DIR, 'git-state-mirror-worker-entry.js')
      if (!existsSync(workerPath)) {
        return { status: 'WARN', detail: 'out/main/git-state-mirror-worker-entry.js not built' }
      }
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b7-2-')))
      const { repoRoot } = await initTempGitRepo(join(root, 'repo'), {
        'src/soak.c': 'int soak = 1;\n'
      })
      const gaps = []
      const worker = new Worker(workerPath)
      trackDisposable(() => worker.terminate())

      const waiters = []
      const history = []
      const waitForMsg = (predicate, label, timeoutMs = 15_000) =>
        new Promise((resolveWait, rejectWait) => {
          const hit = history.find(predicate)
          if (hit) {
            resolveWait(hit)
            return
          }
          const entry = { predicate, resolve: resolveWait, timer: null }
          entry.timer = setTimeout(() => {
            const idx = waiters.indexOf(entry)
            if (idx >= 0) waiters.splice(idx, 1)
            rejectWait(new Error(`Timed out waiting for worker event: ${label}`))
          }, timeoutMs)
          waiters.push(entry)
        })

      worker.on('message', (msg) => {
        history.push(msg)
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].predicate(msg)) {
            const w = waiters.splice(i, 1)[0]
            clearTimeout(w.timer)
            w.resolve(msg)
          }
        }
      })
      worker.on('error', (err) => {
        gaps.push(`Worker error event: ${err?.message ?? err}`)
      })

      let shutdownMs = 0
      try {
        await waitForMsg((m) => m?.kind === 'ready', 'ready')
        worker.postMessage({ kind: 'attach-watch', cwd: repoRoot })
        const initialSettled = await waitForMsg(
          (m) => m?.kind === 'mirror-update' && m.state && !m.state.statusLoading && m.state.branch === 'main',
          'initial settled clean main'
        )
        if (initialSettled.state.status !== 'clean') {
          gaps.push(`Expected initial clean status, got ${initialSettled.state.status}`)
        }

        // Mutate tracked file and trigger revalidate -> must observe modified state
        await writeFile(join(repoRoot, 'src/soak.c'), 'int soak = 2;\n', 'utf8')
        worker.postMessage({ kind: 'revalidate', cwd: repoRoot, source: 'manual' })
        const dirtyUpdate = await waitForMsg(
          (m) =>
            m?.kind === 'mirror-update' &&
            m.state &&
            !m.state.statusLoading &&
            m.state.status === 'modified' &&
            Array.isArray(m.state.files) &&
            m.state.files.length >= 1,
          'modified snapshot'
        )
        if (!dirtyUpdate.state.files.some((f) => f.filename === 'src/soak.c')) {
          gaps.push('Worker modified snapshot did not include src/soak.c')
        }

        // Switch branch + focus-resync -> must observe new branch
        await runGit(repoRoot, ['checkout', '-q', '-b', 'soak-branch'])
        worker.postMessage({ kind: 'focus-resync', cwd: repoRoot })
        await waitForMsg(
          (m) => m?.kind === 'mirror-update' && m.state && !m.state.statusLoading && m.state.branch === 'soak-branch',
          'branch switch soak-branch'
        )

        // Detach & graceful shutdown -> measure bounded teardown latency!
        worker.postMessage({ kind: 'detach-watch', cwd: repoRoot })
        const tShut = performance.now()
        const exitPromise = new Promise((res) => worker.once('exit', (code) => res(code)))
        worker.postMessage({ kind: 'shutdown' })
        await waitForMsg((m) => m?.kind === 'shutdown-complete', 'shutdown-complete', 5_000)
        await exitPromise
        shutdownMs = performance.now() - tShut
        if (shutdownMs > 2_000) {
          gaps.push(`Worker shutdown took ${roundMs(shutdownMs)}ms (>2000ms)`)
        }
      } finally {
        await worker.terminate().catch(() => {})
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns: 2,
        stats: history.length,
        detail: gaps.length === 0
          ? `Real GitStateMirror worker soaked (clean->modified->branch switch), shutdown-complete & exit in ${roundMs(shutdownMs)}ms (${history.length} msgs)`
          : gaps.join(' | '),
        metrics: { shutdownMs: roundMs(shutdownMs), messageCount: history.length },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  // -------------------------------------------------------------------------
  // Benchmark Suite v4 Expansion — 3 High-Value Conflict / Write / Trust Checks
  // -------------------------------------------------------------------------

  scenarios.push({
    id: 'B2-9',
    pillar: 'P2:POSIX-Win32-Metadata',
    mode: 'chaos',
    title: 'Merge/rebase/cherry-pick conflicts (UU + AA) & operation sentinels across Diff, FileContent, StatGate & Fingerprint',
    run: async () => {
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b2-9-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'conflict-uu.txt': 'header\nbase-line\nfooter\n',
        'shared.txt': 'shared-base\n'
      })
      const gaps = []
      let spawns = 0
      let stats = 0

      // Build diverging feature branch: modifies conflict-uu.txt + adds conflict-aa.txt
      await runGit(repoRoot, ['checkout', '-q', '-b', 'feature-conflict'])
      await writeFile(join(repoRoot, 'conflict-uu.txt'), 'header\nfeature-side\nfooter\n', 'utf8')
      await writeFile(join(repoRoot, 'conflict-aa.txt'), 'added-on-feature\n', 'utf8')
      await runGit(repoRoot, ['add', 'conflict-uu.txt', 'conflict-aa.txt'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'feature conflict commit'])
      const featureCommitOid = (await readFile(join(gitDir, 'refs', 'heads', 'feature-conflict'), 'utf8')).trim()
      spawns += 3

      // Return to main: modify conflict-uu.txt differently + add conflict-aa.txt differently
      await runGit(repoRoot, ['checkout', '-q', 'main'])
      await writeFile(join(repoRoot, 'conflict-uu.txt'), 'header\nmain-side\nfooter\n', 'utf8')
      await writeFile(join(repoRoot, 'conflict-aa.txt'), 'added-on-main\n', 'utf8')
      await runGit(repoRoot, ['add', 'conflict-uu.txt', 'conflict-aa.txt'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'main conflict commit'])
      spawns += 3

      // Record clean pre-merge stat-gate baseline
      const gate = new statGateMod.MirrorReconcileStatGate({ racyGitGuardMs: 0 })
      const preMergeSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      stats += preMergeSnap.statCount

      const makePriorState = (files = []) => ({
        repoRoot,
        repoName: 'repo',
        branch: 'main',
        isDetached: false,
        branchOid: null,
        refsDigest: null,
        ahead: 0,
        behind: 0,
        dubiousOwnershipReadOnly: false,
        status: files.length > 0 ? 'modified' : 'clean',
        statusLoading: false,
        files,
        repos: [],
        submodulesLoading: false,
        changeFingerprint: 'fp-pre',
        generation: 1
      })
      const recPre = await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makePriorState([]),
        startedAt: 10_000,
        now: 10_000,
        preSnapshot: preMergeSnap
      })
      if (!recPre.recorded) {
        gaps.push(`Pre-merge StatGate recordBaseline rejected: ${recPre.reason}`)
      }

      // Trigger real UU + AA merge conflict + MERGE_HEAD sentinel
      const mergeRes = await runGitRaw(repoRoot, ['merge', 'feature-conflict'])
      spawns += 1
      if (mergeRes.code === 0 || !existsSync(join(gitDir, 'MERGE_HEAD'))) {
        gaps.push(`Expected real merge conflict with MERGE_HEAD (code=${mergeRes.code})`)
      }

      // 1. StatGate detects MERGE_HEAD creation (never stale skip)
      const mergeGateDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makePriorState([]),
        repoRoot,
        gitDir,
        now: 15_000
      })
      stats += mergeGateDecision.statCount
      if (mergeGateDecision.skip) {
        gaps.push(`StatGate spuriously skipped during MERGE_HEAD conflict (action=${mergeGateDecision.action})`)
      }
      const mergeRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (!mergeRefs.ok || !mergeRefs.capabilities?.activeOperations?.includes('merge')) {
        gaps.push(`readGitRefsFs missed MERGE_HEAD operation: ${JSON.stringify(mergeRefs.capabilities)}`)
      }

      // 2. Porcelain v2 parser + compiled getGitDiff surface UU and AA as conflict entries
      const rawPorcelain = (await runGit(repoRoot, ['status', '--porcelain=2', '--branch', '-z'])).stdout
      spawns += 1
      const parsedPorcelain = porcelainMod.parseStatusPorcelainV2Z(rawPorcelain, repoRoot)
      const parsedConflicts = parsedPorcelain.files.filter((f) => f.changeType === 'conflict')
      if (
        !parsedConflicts.some((f) => f.filename === 'conflict-uu.txt') ||
        !parsedConflicts.some((f) => f.filename === 'conflict-aa.txt')
      ) {
        gaps.push(`Porcelain parser missed UU/AA conflict entries: ${JSON.stringify(parsedPorcelain.files)}`)
      }

      let eisdirCount = 0
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())

      if (compiledGitUtils.available && compiledGitUtils.mod) {
        const gu = compiledGitUtils.mod
        gu.invalidateGitDiffCache(repoRoot, 'manual')
        const diffRes = await gu.getGitDiff(repoRoot)
        spawns += 1
        if (!diffRes?.success || !diffRes.isGitRepo) {
          gaps.push(`getGitDiff failed during merge conflict: ${diffRes?.error}`)
        } else {
          const diffConflicts = diffRes.files.filter((f) => f.changeType === 'conflict')
          const uuEntry = diffConflicts.find((f) => f.filename === 'conflict-uu.txt')
          const aaEntry = diffConflicts.find((f) => f.filename === 'conflict-aa.txt')
          if (!uuEntry || !aaEntry) {
            gaps.push(`getGitDiff missed UU/AA conflict rows: ${JSON.stringify(diffRes.files.map((f) => [f.filename, f.changeType, f.status]))}`)
          }
          for (const entry of [uuEntry, aaEntry].filter(Boolean)) {
            const contentRes = await gu.getGitFileContent(repoRoot, entry, repoRoot)
            if (typeof contentRes?.error === 'string' && /\bEISDIR\b/i.test(contentRes.error)) {
              eisdirCount += 1
            }
            if (
              !contentRes?.success ||
              !contentRes.modifiedContent.includes('<<<<<<<') ||
              !contentRes.modifiedContent.includes('=======') ||
              !contentRes.modifiedContent.includes('>>>>>>>')
            ) {
              gaps.push(`getGitFileContent failed or missing conflict markers for ${entry.filename}: ok=${contentRes?.success}, err=${contentRes?.error}`)
            }
          }
        }
      }

      // Verify HEAD: base reads cleanly via cat-file --batch during active merge conflict
      const headUu = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:conflict-uu.txt')
      const headAa = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:conflict-aa.txt')
      if (!headUu.found || !headUu.data.toString('utf8').includes('main-side')) {
        gaps.push(`cat-file --batch failed to read HEAD:conflict-uu.txt during merge conflict`)
      }
      if (!headAa.found || !headAa.data.toString('utf8').includes('added-on-main')) {
        gaps.push(`cat-file --batch failed to read HEAD:conflict-aa.txt during merge conflict`)
      }

      // 3. Change-fingerprint MUST NEVER cap conflict entries even when SMB untracked cap engages!
      const manyFiles = [
        ...parsedConflicts.map((f) => ({ filename: f.filename, changeType: 'conflict', status: f.status })),
        ...Array.from({ length: 20 }, (_, i) => ({
          filename: `untracked-${String(i).padStart(2, '0')}.tmp`,
          changeType: 'untracked',
          status: '?'
        }))
      ]
      const plan = fingerprintPolicyMod.planWorktreeFingerprintStats(manyFiles, {
        isWindowsSmb: true,
        smbUntrackedStatCap: 4
      })
      if (
        !plan.untrackedStatCapped ||
        !plan.pathsToStat.includes('conflict-uu.txt') ||
        !plan.pathsToStat.includes('conflict-aa.txt') ||
        plan.skippedUntrackedPaths.includes('conflict-uu.txt') ||
        plan.skippedUntrackedPaths.includes('conflict-aa.txt')
      ) {
        gaps.push(`SMB fingerprint stat plan capped conflict entries: ${JSON.stringify(plan)}`)
      }
      const fp1 = await fingerprintMod.buildMirrorChangeFingerprint(
        repoRoot,
        { branch: 'main', status: 'modified', files: manyFiles },
        { isWindowsSmb: true, smbUntrackedStatCap: 4 }
      )
      await appendFile(join(repoRoot, 'conflict-uu.txt'), '\n// manual edit\n', 'utf8')
      const fp2 = await fingerprintMod.buildMirrorChangeFingerprint(
        repoRoot,
        { branch: 'main', status: 'modified', files: manyFiles },
        { isWindowsSmb: true, smbUntrackedStatCap: 4 }
      )
      stats += fp1.statCount + fp2.statCount
      if (!fp1.untrackedStatCapped || fp1.fingerprint === fp2.fingerprint) {
        gaps.push('buildMirrorChangeFingerprint did not flip after editing conflict file under SMB untracked cap')
      }

      // 4. MERGE_HEAD removal + CHERRY_PICK_HEAD (real cherry-pick conflict) + REBASE_HEAD sentinel detection
      const duringMergeSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: ['conflict-uu.txt', 'conflict-aa.txt'],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makePriorState(parsedConflicts),
        startedAt: 20_000,
        now: 20_000,
        preSnapshot: duringMergeSnap
      })
      await runGit(repoRoot, ['merge', '--abort'])
      spawns += 1
      const afterAbortDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makePriorState(parsedConflicts),
        repoRoot,
        gitDir,
        now: 25_000
      })
      if (afterAbortDecision.skip) {
        gaps.push('StatGate skipped after MERGE_HEAD removal (git merge --abort)')
      }

      // Real cherry-pick conflict -> CHERRY_PICK_HEAD creation & removal
      const cleanSnapForSentinels = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makePriorState([]),
        startedAt: 30_000,
        now: 30_000,
        preSnapshot: cleanSnapForSentinels
      })
      const cpRes = await runGitRaw(repoRoot, ['cherry-pick', featureCommitOid])
      spawns += 1
      if (cpRes.code === 0 || !existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
        gaps.push(`Expected CHERRY_PICK_HEAD conflict from git cherry-pick (code=${cpRes.code})`)
      }
      const cpDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makePriorState([]),
        repoRoot,
        gitDir,
        now: 35_000
      })
      const cpRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (cpDecision.skip || !cpRefs.capabilities?.activeOperations?.includes('cherry-pick')) {
        gaps.push(`CHERRY_PICK_HEAD not detected cleanly (skip=${cpDecision.skip}, ops=${JSON.stringify(cpRefs.capabilities?.activeOperations)})`)
      }
      await runGit(repoRoot, ['cherry-pick', '--abort'])
      spawns += 1

      // REBASE_HEAD sentinel creation + removal + watcher classification for all 3 sentinels
      const cleanSnapBeforeRebase = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makePriorState([]),
        startedAt: 40_000,
        now: 40_000,
        preSnapshot: cleanSnapBeforeRebase
      })
      const rebaseHeadPath = join(gitDir, 'REBASE_HEAD')
      await writeFile(rebaseHeadPath, `${featureCommitOid}\n`, 'utf8')
      const rebaseCreateDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makePriorState([]),
        repoRoot,
        gitDir,
        now: 45_000
      })
      const rebaseRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      if (rebaseCreateDecision.skip || rebaseCreateDecision.changedComponent !== 'git-ops' || !rebaseRefs.capabilities?.activeOperations?.includes('rebase-head')) {
        gaps.push(`REBASE_HEAD creation missed (skip=${rebaseCreateDecision.skip}, comp=${rebaseCreateDecision.changedComponent}, ops=${JSON.stringify(rebaseRefs.capabilities?.activeOperations)})`)
      }
      const duringRebaseSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makePriorState([]),
        startedAt: 46_000,
        now: 46_000,
        preSnapshot: duringRebaseSnap
      })
      await rm(rebaseHeadPath, { force: true })
      const rebaseRemoveDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makePriorState([]),
        repoRoot,
        gitDir,
        now: 50_000
      })
      if (rebaseRemoveDecision.skip || rebaseRemoveDecision.changedComponent !== 'git-ops') {
        gaps.push(`REBASE_HEAD removal missed (skip=${rebaseRemoveDecision.skip}, comp=${rebaseRemoveDecision.changedComponent})`)
      }
      for (const sentinel of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
        const cls = workerCoreMod.classifyEventPath(repoRoot, join(gitDir, sentinel), gitDir)
        if (!cls || cls === 'ignore') {
          gaps.push(`classifyEventPath ignored git sentinel ${sentinel} (got ${cls})`)
        }
      }

      batchMgr.disposeAll()
      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats,
        detail: gaps.length === 0
          ? `UU+AA conflicts surfaced in Diff & FileContent (EISDIR=${eisdirCount}), HEAD: base ok, MERGE/CHERRY_PICK/REBASE_HEAD detected on create+remove, conflict files uncapped under SMB fingerprint`
          : gaps.join(' | '),
        metrics: {
          conflictCount: parsedConflicts.length,
          eisdirCount,
          rebaseCompCreate: rebaseCreateDecision.changedComponent,
          rebaseCompRemove: rebaseRemoveDecision.changedComponent,
          leakedProcs: 0
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B7-3',
    pillar: 'P7:Trust-Cache-Coherence',
    mode: 'chaos',
    title: 'Full write-path & <linkfile> mutation lifecycle (untrusted refusal vs trusted stage/unstage/partial-index/save/discard/commit)',
    run: async () => {
      if (!compiledGitUtils.available || !compiledGitUtils.mod) {
        return { status: 'FAIL', detail: `Compiled out/main/git-utils unavailable: ${compiledGitUtils.reason}` }
      }
      const gu = compiledGitUtils.mod
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b7-3-')))
      const isolatedGitConfig = join(root, 'isolated-gitconfig')
      await writeFile(isolatedGitConfig, '', 'utf8')

      // Build isolated .repo workspace with parent-app + owning vendor/lib + <linkfile>
      const wsRoot = join(root, 'ws')
      await mkdir(join(wsRoot, '.repo'), { recursive: true })
      const parentRepo = (await initTempGitRepo(join(wsRoot, 'parent-app'), {
        'index.ts': 'export const app = 1\n'
      })).repoRoot
      const originalModContent = [
        'export const hunk1 = "a1"',
        'export const mid1 = 1',
        'export const mid2 = 2',
        'export const mid3 = 3',
        'export const mid4 = 4',
        'export const mid5 = 5',
        'export const hunk2 = "b1"',
        ''
      ].join('\n')
      const libRepo = (await initTempGitRepo(join(wsRoot, 'vendor', 'lib'), {
        'src/mod.ts': originalModContent
      })).repoRoot
      await writeFile(
        join(wsRoot, '.repo', 'manifest.xml'),
        `<manifest>
  <project name="parent" path="parent-app"/>
  <project name="lib" path="vendor/lib">
    <linkfile src="src/mod.ts" dest="parent-app/linked-mod.ts"/>
  </project>
</manifest>\n`,
        'utf8'
      )
      const linkedDestPath = join(parentRepo, 'linked-mod.ts')
      await writeFile(linkedDestPath, originalModContent, 'utf8')

      const gaps = []
      let spawns = 0
      let stats = 0

      // 1. Pure security allowlist: mutating + network subcommands MUST NEVER auto-bypass safe.directory
      const forbiddenMutatingOrNetwork = [
        ['add', 'src/mod.ts'],
        ['reset', 'HEAD', '--', 'src/mod.ts'],
        ['checkout', '--', 'src/mod.ts'],
        ['clean', '-f', '--', 'src/mod.ts'],
        ['update-index', '--add', '--cacheinfo', '100644,aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,src/mod.ts'],
        ['apply', '--cached'],
        ['commit', '-m', 'blocked'],
        ['fetch', '--all'],
        ['pull'],
        ['push'],
        ['stash', 'push']
      ]
      for (const argv of forbiddenMutatingOrNetwork) {
        if (safeDirMod.isReadOnlyGitSubcommand(argv)) {
          gaps.push(`Mutating/network subcommand falsely allowed as read-only: ${argv.join(' ')}`)
        }
        let threw = false
        try {
          safeDirMod.buildHardenedReadOnlyGitArgs(libRepo, argv)
        } catch {
          threw = true
        }
        if (!threw) {
          gaps.push(`buildHardenedReadOnlyGitArgs did not throw for mutating/network command: ${argv.join(' ')}`)
        }
      }

      // 2. Real untrusted repo checks via isolated GIT_CONFIG_GLOBAL + GIT_TEST_ASSUME_DIFFERENT_OWNER=1
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL
      const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM
      const prevAssumeOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => ({ ...CLEAN_GIT_ENV, GIT_CONFIG_GLOBAL: isolatedGitConfig })
      })
      trackDisposable(() => batchMgr.disposeAll())

      try {
        process.env.GIT_CONFIG_GLOBAL = isolatedGitConfig
        process.env.GIT_CONFIG_NOSYSTEM = '1'
        process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1'

        await writeFile(join(libRepo, 'src', 'mod.ts'), originalModContent.replace('a1', 'a-untrusted'), 'utf8')
        const rawProbe = await runGitRaw(libRepo, ['status'], { env: process.env })
        const honorsDifferentOwner = rawProbe.code !== 0 && /dubious ownership/i.test(rawProbe.stderr)
        spawns += 1

        if (honorsDifferentOwner) {
          gu.clearGitMetaCache()
          gu.invalidateGitDiffCache(libRepo, 'manual')

          const untrustedStage = await gu.stageGitFile(libRepo, 'src/mod.ts', libRepo)
          const untrustedUnstage = await gu.unstageGitFile(libRepo, 'src/mod.ts', libRepo)
          const untrustedDiscard = await gu.discardGitFile(
            libRepo,
            { filename: 'src/mod.ts', changeType: 'unstaged', status: 'M' },
            libRepo
          )
          const untrustedIdx = await gu.updateGitIndexContent(libRepo, 'src/mod.ts', originalModContent)
          const untrustedCommit = await runGitRaw(libRepo, ['commit', '-m', 'untrusted'], { env: process.env })
          const untrustedFetch = await runGitRaw(libRepo, ['fetch'], { env: process.env })
          spawns += 6

          for (const [label, res] of [
            ['stageGitFile', untrustedStage],
            ['unstageGitFile', untrustedUnstage],
            ['discardGitFile', untrustedDiscard],
            ['updateGitIndexContent', untrustedIdx]
          ]) {
            if (res?.success || !res?.dubiousOwnership || res.dubiousOwnership.readOnlyFallback !== false) {
              gaps.push(`Untrusted ${label} failed to refuse with dubiousOwnership(readOnlyFallback=false): ${JSON.stringify(res)}`)
            }
          }
          if (untrustedCommit.code === 0 || !/dubious ownership/i.test(untrustedCommit.stderr)) {
            gaps.push('Untrusted git commit did not fail with dubious ownership')
          }
          if (untrustedFetch.code === 0 || !/dubious ownership/i.test(untrustedFetch.stderr)) {
            gaps.push('Untrusted git fetch did not fail with dubious ownership')
          }

          // Trust BOTH temp repos in isolated temp GIT_CONFIG_GLOBAL ONLY (never user ~/.gitconfig!)
          await runGit(wsRoot, ['config', '--global', '--add', 'safe.directory', canonicalSafeDirectoryPath(libRepo)], { env: process.env })
          await runGit(wsRoot, ['config', '--global', '--add', 'safe.directory', canonicalSafeDirectoryPath(parentRepo)], { env: process.env })
          spawns += 2
          gu.clearGitMetaCache()
          gu.invalidateGitDiffCache(libRepo, 'manual')
          gu.invalidateGitDiffCache(parentRepo, 'manual')
        }

        // 3. Full trusted write-path lifecycle through compiled git-utils APIs
        const twoHunkContent = originalModContent.replace('a1', 'a2').replace('b1', 'b2')
        const hunk1OnlyContent = originalModContent.replace('a1', 'a2')

        const save1 = await gu.saveGitFileContent(libRepo, 'src/mod.ts', twoHunkContent)
        if (!save1?.success) gaps.push(`saveGitFileContent failed: ${save1?.error}`)

        // stageFile -> verify staged
        const stg1 = await gu.stageGitFile(libRepo, 'src/mod.ts', libRepo)
        gu.invalidateGitDiffCache(libRepo, 'manual')
        const diffStaged = await gu.getGitDiff(libRepo)
        spawns += 2
        if (!stg1?.success || !diffStaged.files.some((f) => f.filename === 'src/mod.ts' && f.changeType === 'staged')) {
          gaps.push(`stageGitFile did not produce staged entry: ok=${stg1?.success}, files=${JSON.stringify(diffStaged.files)}`)
        }

        // unstageFile -> verify moved back to unstaged
        const unstg1 = await gu.unstageGitFile(libRepo, 'src/mod.ts', libRepo)
        gu.invalidateGitDiffCache(libRepo, 'manual')
        const diffUnstaged = await gu.getGitDiff(libRepo)
        spawns += 2
        if (!unstg1?.success || !diffUnstaged.files.some((f) => f.filename === 'src/mod.ts' && f.changeType === 'unstaged')) {
          gaps.push(`unstageGitFile did not move file back to unstaged: ok=${unstg1?.success}`)
        }

        // Partial index update (hunk 1 staged, hunk 2 remains unstaged)
        const partialIdx = await gu.updateGitIndexContent(libRepo, 'src/mod.ts', hunk1OnlyContent)
        gu.invalidateGitDiffCache(libRepo, 'manual')
        const diffPartial = await gu.getGitDiff(libRepo)
        spawns += 3
        const hasStagedMod = diffPartial.files.some((f) => f.filename === 'src/mod.ts' && f.changeType === 'staged')
        const hasUnstagedMod = diffPartial.files.some((f) => f.filename === 'src/mod.ts' && f.changeType === 'unstaged')
        if (!partialIdx?.success || !hasStagedMod || !hasUnstagedMod) {
          gaps.push(`updateGitIndexContent partial staging failed (ok=${partialIdx?.success}, staged=${hasStagedMod}, unstaged=${hasUnstagedMod})`)
        }

        // 4. <linkfile> resolution + owning <project> scoped invalidation (parent-app cache untouched!)
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
        const resolveLinkfileFn = (targetPath) =>
          smbRepoLinkfileMod.resolveWindowsSmbRepoLinkfileTarget(targetPath, {
            platform: 'win32',
            isSmbPath: () => true
          })
        const discoveredLink = await discoverFsMod.discoverGitRepoFs(linkedDestPath, {
          platform: 'win32',
          resolveSmbLinkfileFn: resolveLinkfileFn
        })
        stats += 4
        const expectedLibRepo = resolve(canonicalSafeDirectoryPath(libRepo))
        const expectedLibModPath = resolve(canonicalSafeDirectoryPath(join(libRepo, 'src', 'mod.ts')))
        const expectedParentRepo = resolve(canonicalSafeDirectoryPath(parentRepo))
        if (
          !discoveredLink.ok ||
          !discoveredLink.isRepo ||
          resolve(discoveredLink.repoRoot).toLowerCase() !== expectedLibRepo.toLowerCase() ||
          !discoveredLink.smbLinkfileRemap ||
          resolve(discoveredLink.smbLinkfileRemap.remappedPath).toLowerCase() !== expectedLibModPath.toLowerCase()
        ) {
          gaps.push(`<linkfile> discovery failed to resolve owning <project> repo: ${JSON.stringify(discoveredLink)}`)
        } else {
          // Warm BOTH parent-app and owning vendor/lib diff caches
          await gu.getGitDiff(parentRepo)
          await gu.getGitDiff(libRepo)
          const invalidatedTargets = []
          const offInv = gu.gitDiffCacheInvalidator.addListener((cwdTarget, _reason, detail) => {
            invalidatedTargets.push({ cwd: resolve(cwdTarget), files: detail?.files ?? null })
          })
          try {
            const linkSaveContent = twoHunkContent.replace('b2', 'b-linkfile-save')
            const linkSaveRes = await gu.saveGitFileContent(discoveredLink.repoRoot, 'src/mod.ts', linkSaveContent)
            gu.invalidateGitDiffCache(discoveredLink.repoRoot, 'manual')
            gu.gitDiffCacheInvalidator.invalidate(discoveredLink.repoRoot, 'manual', { files: ['src/mod.ts'] })
            if (!linkSaveRes?.success) {
              gaps.push(`<linkfile> saveGitFileContent failed: ${linkSaveRes?.error}`)
            }
          } finally {
            offInv()
          }
          const touchedLib = invalidatedTargets.some((x) => x.cwd.toLowerCase() === expectedLibRepo.toLowerCase())
          const touchedParent = invalidatedTargets.some((x) => x.cwd.toLowerCase() === expectedParentRepo.toLowerCase())
          if (!touchedLib || touchedParent) {
            gaps.push(`<linkfile> save invalidation leaked across repos (touchedLib=${touchedLib}, touchedParent=${touchedParent})`)
          }
        }

        // 5. discardGitFile (staged + unstaged) -> clean working tree
        const discStaged = await gu.discardGitFile(
          libRepo,
          { filename: 'src/mod.ts', changeType: 'staged', status: 'M' },
          libRepo
        )
        const discUnstaged = await gu.discardGitFile(
          libRepo,
          { filename: 'src/mod.ts', changeType: 'unstaged', status: 'M' },
          libRepo
        )
        gu.invalidateGitDiffCache(libRepo, 'manual')
        const diffCleanAfterDiscard = await gu.getGitDiff(libRepo)
        spawns += 3
        if (!discStaged?.success || !discUnstaged?.success || diffCleanAfterDiscard.files.length !== 0) {
          gaps.push(`discardGitFile did not restore clean working tree (staged=${discStaged?.success}, unstaged=${discUnstaged?.success}, remaining=${diffCleanAfterDiscard.files.length})`)
        }

        // 6. stageFile + commit -> clean diff, new commit in getGitHistory, fresh HEAD: in cat-file --batch
        const committedContent = originalModContent.replace('a1', 'a-committed-v2')
        const preHeadObj = await batchMgr.readObject(libRepo, GIT_BIN, 'HEAD:src/mod.ts')
        if (!preHeadObj.found || !preHeadObj.data.toString('utf8').includes('a1')) {
          gaps.push('Pre-commit cat-file --batch HEAD read mismatch')
        }
        const save2 = await gu.saveGitFileContent(libRepo, 'src/mod.ts', committedContent)
        const stg2 = await gu.stageGitFile(libRepo, 'src/mod.ts', libRepo)
        const commitMsg = 'bench-b7-3 trusted commit'
        await runGit(libRepo, ['commit', '-q', '-m', commitMsg], { env: process.env })
        gu.invalidateGitDiffCache(libRepo, 'manual', { refsChanged: true })
        const postCommitDiff = await gu.getGitDiff(libRepo)
        const postCommitHist = await gu.getGitHistory(libRepo, 10, 0)
        const postHeadObj = await batchMgr.readObject(libRepo, GIT_BIN, 'HEAD:src/mod.ts')
        spawns += 4

        if (!save2?.success || !stg2?.success || !postCommitDiff?.success || postCommitDiff.files.length !== 0) {
          gaps.push(`Post-commit diff not clean (files=${postCommitDiff?.files?.length})`)
        }
        if (!postCommitHist?.success || !postCommitHist.commits?.[0]?.summary?.includes(commitMsg)) {
          gaps.push(`getGitHistory did not surface new commit: ${JSON.stringify(postCommitHist?.commits?.[0])}`)
        }
        if (!postHeadObj.found || !postHeadObj.data.toString('utf8').includes('a-committed-v2')) {
          gaps.push('cat-file --batch served stale HEAD: content after trusted commit')
        }
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal
        if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem
        if (prevAssumeOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER
        else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = prevAssumeOwner
        smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
        gu.clearGitMetaCache()
        batchMgr.disposeAll()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats,
        detail: gaps.length === 0
          ? '11 mutating/network cmds refused when untrusted (dubiousOwnership), trusted stage->unstage->partial-index->linkfile-scoped-save->discard->commit->history+HEAD: batch all verified'
          : gaps.join(' | '),
        metrics: { mutatingCmdsChecked: forbiddenMutatingOrNetwork.length, leakedProcs: 0 },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  scenarios.push({
    id: 'B7-4',
    pillar: 'P7:Trust-Cache-Coherence',
    mode: 'chaos',
    title: 'git stash push/pop + external branch switch invalidation + external CLI trust auto-clear without app restart',
    run: async () => {
      if (!compiledGitUtils.available || !compiledGitUtils.mod) {
        return { status: 'FAIL', detail: `Compiled out/main/git-utils unavailable: ${compiledGitUtils.reason}` }
      }
      const gu = compiledGitUtils.mod
      const root = trackTempDir(await mkdtemp(join(tmpdir(), 'onward-smb-b7-4-')))
      const { repoRoot, gitDir } = await initTempGitRepo(join(root, 'repo'), {
        'app.ts': 'export const rev = "main-v1"\n'
      })
      const gaps = []
      let spawns = 0
      let stats = 0

      const gate = new statGateMod.MirrorReconcileStatGate({ racyGitGuardMs: 0 })
      const makeState = (branch, files = []) => ({
        repoRoot,
        repoName: 'repo',
        branch,
        isDetached: false,
        branchOid: null,
        refsDigest: null,
        ahead: 0,
        behind: 0,
        dubiousOwnershipReadOnly: false,
        status: files.length > 0 ? 'modified' : 'clean',
        statusLoading: false,
        files,
        repos: [],
        submodulesLoading: false,
        changeFingerprint: 'fp-b7-4',
        generation: 1
      })
      const batchMgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV
      })
      trackDisposable(() => batchMgr.disposeAll())

      // 1. Warm cat-file --batch, refsDigest, and stat-gate on dirty working tree
      const warmV1 = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:app.ts')
      if (!warmV1.found || !warmV1.data.toString('utf8').includes('main-v1')) {
        gaps.push('Warm HEAD:app.ts read failed')
      }
      await writeFile(join(repoRoot, 'app.ts'), 'export const rev = "main-dirty"\n', 'utf8')
      const dirtyFiles = [{ filename: 'app.ts', changeType: 'unstaged', status: 'M' }]
      const preStashSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: ['app.ts'],
        trackedParentDirs: []
      })
      stats += preStashSnap.statCount
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makeState('main', dirtyFiles),
        startedAt: 10_000,
        now: 10_000,
        preSnapshot: preStashSnap
      })
      // Unchanged sanity check -> must hit-skip
      const unchangedSkip = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makeState('main', dirtyFiles),
        repoRoot,
        gitDir,
        now: 12_000
      })
      if (!unchangedSkip.skip || unchangedSkip.action !== 'hit-skip') {
        gaps.push(`Expected hit-skip on unchanged repo before stash, got ${unchangedSkip.action}`)
      }

      // 2. git stash push -> stat-gate misses + diff drops clean + worktree reverts to main-v1
      await runGit(repoRoot, ['stash', 'push', '-m', 'bench-stash'])
      spawns += 1
      const afterStashPushDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makeState('main', dirtyFiles),
        repoRoot,
        gitDir,
        now: 15_000
      })
      gu.invalidateGitDiffCache(repoRoot, 'manual')
      const diffAfterStashPush = await gu.getGitDiff(repoRoot)
      const wtAfterStashPush = await readFile(join(repoRoot, 'app.ts'), 'utf8')
      spawns += 1
      if (afterStashPushDecision.skip) {
        gaps.push('StatGate skipped after git stash push')
      }
      if (!diffAfterStashPush?.success || diffAfterStashPush.files.length !== 0 || !wtAfterStashPush.includes('main-v1')) {
        gaps.push(`git stash push did not leave clean tree (files=${diffAfterStashPush?.files?.length})`)
      }

      // Record post-stash clean baseline, then git stash pop -> must invalidate & restore dirty file
      const postStashSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makeState('main', []),
        startedAt: 18_000,
        now: 18_000,
        preSnapshot: postStashSnap
      })
      await runGit(repoRoot, ['stash', 'pop', '-q'])
      spawns += 1
      const afterStashPopDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makeState('main', []),
        repoRoot,
        gitDir,
        now: 21_000
      })
      gu.invalidateGitDiffCache(repoRoot, 'manual')
      const diffAfterStashPop = await gu.getGitDiff(repoRoot)
      spawns += 1
      if (afterStashPopDecision.skip) {
        gaps.push('StatGate skipped after git stash pop')
      }
      if (!diffAfterStashPop?.success || !diffAfterStashPop.files.some((f) => f.filename === 'app.ts')) {
        gaps.push('git stash pop did not restore dirty app.ts in getGitDiff')
      }

      // 3. External git checkout -b + commit + switch back -> refsDigest, stat-gate, and cat-file --batch all fresh
      await runGit(repoRoot, ['checkout', '--', 'app.ts'])
      const preBranchDigest = await refsDigestMod.buildMirrorRefsDigest(gitDir)
      const preBranchSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makeState('main', []),
        startedAt: 25_000,
        now: 25_000,
        preSnapshot: preBranchSnap
      })
      await runGit(repoRoot, ['checkout', '-q', '-b', 'topic-switch'])
      await writeFile(join(repoRoot, 'app.ts'), 'export const rev = "topic-v2"\n', 'utf8')
      await runGit(repoRoot, ['add', 'app.ts'])
      await runGit(repoRoot, ['commit', '-q', '-m', 'topic branch commit'])
      spawns += 4

      const postBranchDigest = await refsDigestMod.buildMirrorRefsDigest(gitDir)
      const afterBranchDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makeState('main', []),
        repoRoot,
        gitDir,
        now: 28_000
      })
      const topicHeadObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:app.ts')
      if (postBranchDigest.digest === preBranchDigest.digest) {
        gaps.push('refsDigest did not flip after git checkout -b + commit')
      }
      if (afterBranchDecision.skip) {
        gaps.push('StatGate skipped after external branch switch + commit')
      }
      if (!topicHeadObj.found || !topicHeadObj.data.toString('utf8').includes('topic-v2')) {
        gaps.push(`cat-file --batch served stale HEAD: after branch switch: ${topicHeadObj.data?.toString('utf8')}`)
      }

      // Switch back to main + recycle batch (simulating remote refsChanged recycle) -> must serve main-v1
      const topicSnap = await statGateMod.probeRepoStatSnapshot({
        repoRoot,
        gitDir,
        trackedFiles: [],
        trackedParentDirs: []
      })
      await gate.recordBaseline({
        repoRoot,
        gitDir,
        state: makeState('topic-switch', []),
        startedAt: 30_000,
        now: 30_000,
        preSnapshot: topicSnap
      })
      await runGit(repoRoot, ['checkout', '-q', 'main'])
      spawns += 1
      batchMgr.disposeForRepo(repoRoot)
      const backMainRefs = await refsReaderMod.readGitRefsFs({ gitDir, repoRoot })
      const backMainDecision = await gate.evaluate({
        trigger: 'reconcile',
        watcherHealth: 'healthy',
        priorState: makeState('topic-switch', []),
        repoRoot,
        gitDir,
        now: 33_000
      })
      const backMainObj = await batchMgr.readObject(repoRoot, GIT_BIN, 'HEAD:app.ts')
      if (backMainDecision.skip || !backMainRefs.ok || backMainRefs.branch !== 'main') {
        gaps.push(`Switch back to main did not invalidate stat-gate or resolve branch=main (skip=${backMainDecision.skip}, branch=${backMainRefs.branch})`)
      }
      if (!backMainObj.found || !backMainObj.data.toString('utf8').includes('main-v1')) {
        gaps.push('cat-file --batch did not return main-v1 after switching back to main')
      }

      // 4. External CLI Trust Auto-Clear (NO app restart!)
      // 4a. Pure policy: primary probes (status, rev-parse) never pre-apply safe.directory so external trust clears banner
      const tracker = new safeDirMod.DubiousOwnershipFallbackTracker({ platform: 'win32' })
      tracker.record('//fileserver/share/project', ['Z:/project'])
      const statusPre = safeDirMod.buildPreappliedDubiousReadOnlyArgs(tracker, ['status', '--porcelain=2'], ['Z:/project'], 'win32')
      const diffPre = safeDirMod.buildPreappliedDubiousReadOnlyArgs(tracker, ['diff', '--numstat'], ['Z:/project'], 'win32')
      if (statusPre.preappliedRoot !== null || diffPre.preappliedRoot === null) {
        gaps.push(`Primary vs secondary preapply invariant broken (status=${statusPre.preappliedRoot}, diff=${diffPre.preappliedRoot})`)
      }

      // 4b. Live end-to-end external CLI trust auto-clear via isolated GIT_CONFIG_GLOBAL + GIT_TEST_ASSUME_DIFFERENT_OWNER=1
      const trustRepo = (await initTempGitRepo(join(root, 'trust-repo'), { 't.txt': 'hello\n' })).repoRoot
      await writeFile(join(trustRepo, 't.txt'), 'hello-dirty\n', 'utf8')
      const isolatedGitConfig = join(root, 'isolated-trust-gitconfig')
      await writeFile(isolatedGitConfig, '', 'utf8')

      const prevGlobal = process.env.GIT_CONFIG_GLOBAL
      const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM
      const prevAssumeOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER
      let liveAutoClearVerified = false
      try {
        process.env.GIT_CONFIG_GLOBAL = isolatedGitConfig
        process.env.GIT_CONFIG_NOSYSTEM = '1'
        process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1'

        const rawCheck = await runGitRaw(trustRepo, ['status'], { env: process.env })
        spawns += 1
        if (rawCheck.code !== 0 && /dubious ownership/i.test(rawCheck.stderr)) {
          gu.clearGitMetaCache()
          gu.invalidateGitDiffCache(trustRepo, 'manual')
          const untrustedDiff = await gu.getGitDiff(trustRepo)
          spawns += 1
          if (!untrustedDiff?.success || untrustedDiff.dubiousOwnership?.readOnlyFallback !== true) {
            gaps.push(`Untrusted getGitDiff did not record readOnlyFallback=true: ${JSON.stringify(untrustedDiff?.dubiousOwnership)}`)
          }

          // Simulate external CLI trust (user runs `git config --global --add safe.directory ...` in terminal)
          await runGit(trustRepo, ['config', '--global', '--add', 'safe.directory', canonicalSafeDirectoryPath(trustRepo)], {
            env: process.env
          })
          spawns += 1
          gu.clearGitMetaCache(trustRepo)
          gu.invalidateGitDiffCache(trustRepo, 'manual')

          // Next natural getGitDiff probes `git status` without pre-applied safe.directory -> auto-clears tracker!
          const postTrustDiff = await gu.getGitDiff(trustRepo)
          spawns += 1
          if (!postTrustDiff?.success || postTrustDiff.dubiousOwnership) {
            gaps.push(`External CLI trust did not auto-clear dubiousOwnership banner on next natural probe: ${JSON.stringify(postTrustDiff?.dubiousOwnership)}`)
          } else {
            const postTrustStage = await gu.stageGitFile(trustRepo, 't.txt', trustRepo)
            spawns += 1
            if (!postTrustStage?.success) {
              gaps.push(`stageGitFile failed after external CLI trust: ${postTrustStage?.error}`)
            } else {
              liveAutoClearVerified = true
            }
          }
        }
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal
        if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem
        if (prevAssumeOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER
        else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = prevAssumeOwner
        gu.clearGitMetaCache()
        batchMgr.disposeAll()
      }

      return {
        status: gaps.length === 0 ? 'PASS' : 'FAIL',
        spawns,
        stats,
        detail: gaps.length === 0
          ? `git stash push/pop + checkout -b/main invalidated refsDigest, stat-gate, and cat-file --batch (0 stale); external CLI trust auto-cleared banner live=${liveAutoClearVerified}`
          : gaps.join(' | '),
        metrics: {
          liveAutoClearVerified,
          leakedProcs: 0
        },
        newGapFound: gaps.length > 0 ? gaps[0] : null
      }
    }
  })

  return scenarios
}

// ===========================================================================
// MODE B: 100% READ-ONLY REAL SAMBA WORKSPACE BENCHMARK (`--live-root`)
// ===========================================================================

async function hashFileReadOnly(filePath) {
  try {
    const st = await stat(filePath)
    if (!st.isFile()) return null
    const buf = st.size <= 4 * 1024 * 1024 ? await readFile(filePath) : null
    return {
      path: filePath,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: buf ? createHash('sha256').update(buf).digest('hex') : null
    }
  } catch {
    return null
  }
}

async function discoverLiveWorkspaceCorpus(liveRoot) {
  const corpus = {
    liveRoot,
    isRemote: false,
    uncPath: null,
    manifestData: null,
    repos: [],
    healthyRepos: [],
    alternatesRepos: [],
    megaRepos: [],
    largestRepo: null,
    parentRepoWithExcludes: null,
    nestedRepo: null,
    dirLinkfile: null,
    fileLinkfile: null,
    sampleCodeFiles: []
  }

  corpus.isRemote = smbCompatMod.isRemoteNetworkPath(liveRoot)
  corpus.uncPath = smbCompatMod.resolveWindowsSmbUncPath(liveRoot)

  let manifestData = await smbRepoLinkfileMod.getWindowsSmbRepoManifestData(liveRoot, {
    platform: process.platform,
    isSmbPath: () => true
  })
  // If --live-root is a container directory above the `.repo` workspace root,
  // dynamically inspect immediate non-hidden child directories (depth 1-2) to
  // discover `.repo/manifest.xml` without hardcoding any subdirectory name.
  if (!manifestData) {
    try {
      const topEntries = await readdir(liveRoot, { withFileTypes: true })
      const childDirs = topEntries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'lost+found')
        .map((e) => join(liveRoot, e.name))
      for (const childDir of childDirs) {
        if (existsSync(join(childDir, '.repo', 'manifest.xml'))) {
          manifestData = await smbRepoLinkfileMod.getWindowsSmbRepoManifestData(childDir, {
            platform: process.platform,
            isSmbPath: () => true
          })
          if (manifestData) break
        }
      }
      if (!manifestData) {
        for (const childDir of childDirs.slice(0, 12)) {
          const grandEntries = await readdir(childDir, { withFileTypes: true }).catch(() => [])
          for (const ge of grandEntries) {
            if (!ge.isDirectory() || ge.name.startsWith('.')) continue
            const grandDir = join(childDir, ge.name)
            if (existsSync(join(grandDir, '.repo', 'manifest.xml'))) {
              manifestData = await smbRepoLinkfileMod.getWindowsSmbRepoManifestData(grandDir, {
                platform: process.platform,
                isSmbPath: () => true
              })
              if (manifestData) break
            }
          }
          if (manifestData) break
        }
      }
    } catch {
      // Ignore unreadable container children.
    }
  }
  corpus.manifestData = manifestData

  const candidateRepoPaths = []
  if (manifestData && manifestData.projects.length > 0) {
    const ws = manifestData.workspaceRoot
    const prioritized = []
    const regular = []
    const linkfileProjSet = new Set(manifestData.linkfiles.map((lf) => lf.projectPath))
    const allProjPaths = manifestData.projects.map((p) => p.path).filter((p) => p && p !== '.')
    for (const p of allProjPaths) {
      const isNestedOrParent = allProjPaths.some(
        (other) => other !== p && (other.startsWith(`${p}/`) || p.startsWith(`${other}/`))
      )
      const isLinkfileRelated =
        linkfileProjSet.has(p) ||
        manifestData.linkfiles.some((lf) => lf.dest === p || lf.dest.startsWith(`${p}/`))
      if (isNestedOrParent || isLinkfileRelated) prioritized.push(join(ws, p))
      else regular.push(join(ws, p))
    }
    candidateRepoPaths.push(...prioritized, ...regular)
  } else {
    // Fallback: inspect liveRoot itself + immediate child directories
    candidateRepoPaths.push(liveRoot)
    try {
      const entries = await readdir(liveRoot, { withFileTypes: true })
      for (const e of entries) {
        if (e.isDirectory() && !e.name.startsWith('.')) {
          candidateRepoPaths.push(join(liveRoot, e.name))
        }
      }
    } catch {
      // Ignore unreadable root children.
    }
  }

  // Probe candidate repos in bounded batches to classify existing repos + index sizes
  const probed = []
  const maxProbe = Math.min(candidateRepoPaths.length, 60)
  for (let i = 0; i < maxProbe; i += 8) {
    const slice = candidateRepoPaths.slice(i, i + 8)
    const batch = await Promise.all(
      slice.map(async (repoPath) => {
        try {
          const disc = await discoverFsMod.discoverGitRepoFs(repoPath)
          if (!disc.ok || !disc.isRepo) return null
          if (disc.repoRoot.replace(/\\/g, '/').toLowerCase() !== repoPath.replace(/\\/g, '/').toLowerCase()) {
            return null
          }
          const idxSt = await stat(join(disc.gitDir, 'index')).catch(() => null)
          const altText = await readFile(join(disc.commonDir || disc.gitDir, 'objects', 'info', 'alternates'), 'utf8').catch(() => '')
          const hasUnreachableLinuxAlternate =
            process.platform === 'win32' &&
            altText
              .split(/\r?\n/)
              .map((l) => l.trim())
              .some((l) => l.startsWith('/') && !l.startsWith('//') && !existsSync(l))
          return {
            repoRoot: disc.repoRoot,
            gitDir: disc.gitDir,
            indexBytes: idxSt ? idxSt.size : 0,
            hasUnreachableLinuxAlternate
          }
        } catch {
          return null
        }
      })
    )
    for (const item of batch) {
      if (item) probed.push(item)
    }
  }

  probed.sort((a, b) => b.indexBytes - a.indexBytes)
  corpus.repos = probed
  corpus.alternatesRepos = probed.filter((r) => r.hasUnreachableLinuxAlternate)
  corpus.megaRepos = probed.filter(
    (r) => !r.hasUnreachableLinuxAlternate && r.indexBytes >= smbCompatMod.GIT_STATUS_MEGA_REMOTE_INDEX_THRESHOLD_BYTES
  )
  corpus.healthyRepos = probed.filter(
    (r) => !r.hasUnreachableLinuxAlternate && r.indexBytes < smbCompatMod.GIT_STATUS_MEGA_REMOTE_INDEX_THRESHOLD_BYTES
  )
  corpus.largestRepo = probed[0] ?? null

  // Discover real dir linkfile, single-file linkfile, nested project, and parent project with excludes
  if (manifestData) {
    const ws = manifestData.workspaceRoot
    for (const lf of manifestData.linkfiles) {
      const destAbs = join(ws, lf.dest)
      try {
        const st = lstatSync(destAbs)
        if (!corpus.dirLinkfile && st.isDirectory()) {
          corpus.dirLinkfile = { ...lf, destAbs, expectedProjectAbs: join(ws, lf.projectPath) }
        } else if (!corpus.fileLinkfile && st.isFile()) {
          corpus.fileLinkfile = { ...lf, destAbs, expectedProjectAbs: join(ws, lf.projectPath) }
        }
        if (corpus.dirLinkfile && corpus.fileLinkfile) break
      } catch {
        // Skip absent linkfile dest.
      }
    }
    // Find a nested project inside a parent project
    for (const repo of probed) {
      const normA = repo.repoRoot.replace(/\\/g, '/').toLowerCase()
      const nested = probed.find((other) => {
        const normB = other.repoRoot.replace(/\\/g, '/').toLowerCase()
        return normB !== normA && normB.startsWith(`${normA}/`)
      })
      if (nested) {
        corpus.parentRepoWithExcludes = repo
        corpus.nestedRepo = nested
        break
      }
    }
    if (!corpus.parentRepoWithExcludes && corpus.dirLinkfile) {
      const destNorm = corpus.dirLinkfile.destAbs.replace(/\\/g, '/').toLowerCase()
      corpus.parentRepoWithExcludes =
        probed.find((r) => destNorm.startsWith(`${r.repoRoot.replace(/\\/g, '/').toLowerCase()}/`)) ?? null
    }
  }

  // Find a few real source files (C/C++/Py/TS) inside a healthy standalone repo for Outline/Content tests
  const sampleRepo = corpus.healthyRepos[0] ?? probed[Math.min(probed.length - 1, 2)] ?? probed[0] ?? null
  if (sampleRepo) {
    const smallIdx = await fsIndexMod.buildFileIndexDetailed(sampleRepo.repoRoot, { maxDepth: 4, maxEntries: 200 })
    for (const rel of smallIdx.files) {
      const lang = outlineWalkerMod.resolveTreeSitterLanguage(rel)
      if (lang) {
        corpus.sampleCodeFiles.push({ repoRoot: sampleRepo.repoRoot, relPath: rel, absPath: join(sampleRepo.repoRoot, rel), lang })
        if (corpus.sampleCodeFiles.length >= 3) break
      }
    }
  }

  return corpus
}

async function runLiveModeScenarios(liveRoot, compiledGitUtils, iterations, onlyFilters) {
  const results = []
  const corpus = await discoverLiveWorkspaceCorpus(liveRoot)
  const sampleRepos = (corpus.healthyRepos.length > 0 ? corpus.healthyRepos : corpus.repos).slice(0, 5)
  const primaryRepo = sampleRepos[0] ?? null

  // Snapshot read-only audit sentinels BEFORE running live tests
  const sentinelPaths = []
  if (corpus.manifestData) {
    sentinelPaths.push(join(corpus.manifestData.workspaceRoot, '.repo', 'manifest.xml'))
  }
  for (const r of sampleRepos.slice(0, 4)) {
    sentinelPaths.push(join(r.gitDir, 'HEAD'))
    sentinelPaths.push(join(r.gitDir, 'index'))
  }
  const beforeSnapshots = (await Promise.all(sentinelPaths.map(hashFileReadOnly))).filter(Boolean)

  const liveStats = {
    exit129Total: 0,
    eisdirTotal: 0,
    enoentTotal: 0,
    unknownTotal: 0
  }
  const classifyErrorCounters = (errStr) => {
    if (!errStr) return
    const s = String(errStr)
    if (/\b129\b|unknown option/i.test(s)) liveStats.exit129Total += 1
    if (/\bEISDIR\b/i.test(s)) liveStats.eisdirTotal += 1
    if (/\bENOENT\b/i.test(s)) liveStats.enoentTotal += 1
    if (/unknown/i.test(s) && !/unknown option/i.test(s)) liveStats.unknownTotal += 1
  }

  const pushIfSelected = async (meta, fn) => {
    if (!matchesOnlyFilter(meta.id, onlyFilters)) return
    results.push(await runScenario({ ...meta, mode: 'live' }, fn))
  }

  await pushIfSelected(
    { id: 'L1-DISCOVER', pillar: 'Live:Discovery', title: 'Live SMB workspace dynamic corpus discovery' },
    async () => ({
      status: corpus.repos.length > 0 ? 'PASS' : 'WARN',
      detail: `isRemote=${corpus.isRemote}, unc=${Boolean(corpus.uncPath)}, repos=${corpus.repos.length}, projects=${corpus.manifestData?.projects.length ?? 0}, linkfiles=${corpus.manifestData?.linkfiles.length ?? 0}`,
      metrics: {
        isRemote: corpus.isRemote,
        hasUncPath: Boolean(corpus.uncPath),
        discoveredRepos: corpus.repos.length,
        manifestProjects: corpus.manifestData?.projects.length ?? 0,
        manifestLinkfiles: corpus.manifestData?.linkfiles.length ?? 0,
        largestIndexBytes: corpus.largestRepo?.indexBytes ?? 0,
        hasDirLinkfile: Boolean(corpus.dirLinkfile),
        hasFileLinkfile: Boolean(corpus.fileLinkfile),
        hasNestedRepo: Boolean(corpus.nestedRepo)
      }
    })
  )

  await pushIfSelected(
    { id: 'L2-01', pillar: 'Live:SMB-Detect', title: 'isRemoteNetworkPath + resolveWindowsSmbUncPath latency' },
    async () => {
      smbCompatMod.clearWindowsSmbUncCache()
      const tCold = performance.now()
      const coldRemote = smbCompatMod.isRemoteNetworkPath(liveRoot)
      const coldUnc = smbCompatMod.resolveWindowsSmbUncPath(liveRoot)
      const coldMs = performance.now() - tCold
      const tWarm = performance.now()
      const warmRemote = smbCompatMod.isRemoteNetworkPath(liveRoot)
      const warmMs = performance.now() - tWarm
      return {
        status: coldRemote && warmRemote ? 'PASS' : 'WARN',
        latencyMs: coldMs,
        detail: `cold=${roundMs(coldMs)}ms, warm=${roundMs(warmMs)}ms, isRemote=${coldRemote}, hasUnc=${Boolean(coldUnc)}`,
        metrics: { coldMs: roundMs(coldMs), warmMs: roundMs(warmMs), coldRemote, hasUnc: Boolean(coldUnc) }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-02', pillar: 'Live:Repo-Manifest', title: '.repo/manifest.xml cold load + warm cache hit latency' },
    async () => {
      if (!corpus.manifestData) {
        return { status: 'WARN', detail: 'No .repo/manifest.xml under --live-root (skipped)' }
      }
      smbRepoLinkfileMod.clearWindowsSmbRepoLinkfileCache()
      const manifestProbeDir = corpus.manifestData.workspaceRoot
      const tCold = performance.now()
      const m1 = await smbRepoLinkfileMod.getWindowsSmbRepoManifestData(manifestProbeDir)
      const coldMs = performance.now() - tCold
      const tWarm = performance.now()
      const m2 = await smbRepoLinkfileMod.getWindowsSmbRepoManifestData(manifestProbeDir)
      const warmMs = performance.now() - tWarm
      return {
        status: m1 && m2 ? 'PASS' : 'FAIL',
        latencyMs: coldMs,
        detail: `projects=${m1?.projects.length ?? 0}, linkfiles=${m1?.linkfiles.length ?? 0}, cold=${roundMs(coldMs)}ms, warm=${roundMs(warmMs)}ms`,
        metrics: { coldMs: roundMs(coldMs), warmMs: roundMs(warmMs), projects: m1?.projects.length ?? 0 }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-03', pillar: 'Live:Discovery', title: 'discoverGitRepoFs across real <project> repos (0 spawns)' },
    async () => {
      const latencies = []
      let okCount = 0
      for (const r of sampleRepos) {
        const t0 = performance.now()
        const d = await discoverFsMod.discoverGitRepoFs(r.repoRoot)
        latencies.push(performance.now() - t0)
        if (d.ok && d.isRepo) okCount += 1
      }
      return {
        status: okCount === sampleRepos.length && sampleRepos.length > 0 ? 'PASS' : 'FAIL',
        latencySamples: latencies,
        stats: sampleRepos.length,
        detail: `${okCount}/${sampleRepos.length} repos discovered in 0 spawns (p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms)`,
        metrics: { okCount, total: sampleRepos.length, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-04', pillar: 'Live:Repo-Manifest', title: 'discoverGitRepoFs on real directory <linkfile>' },
    async () => {
      if (!corpus.dirLinkfile) return { status: 'WARN', detail: 'No directory <linkfile> found in live workspace' }
      const d = await discoverFsMod.discoverGitRepoFs(corpus.dirLinkfile.destAbs)
      const expected = corpus.dirLinkfile.expectedProjectAbs.replace(/\\/g, '/').toLowerCase()
      const actual = (d.ok && d.isRepo ? d.repoRoot : '').replace(/\\/g, '/').toLowerCase()
      const ok = actual === expected
      return {
        status: ok ? 'PASS' : 'FAIL',
        detail: ok ? 'Dir <linkfile> remapped accurately to canonical project repo' : `Remap mismatch (matched=${ok})`,
        newGapFound: ok ? null : 'Live dir <linkfile> did not remap to canonical project repo'
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-05', pillar: 'Live:Repo-Manifest', title: 'discoverGitRepoFs on real single-file <linkfile> (0 ENOENT/EISDIR)' },
    async () => {
      if (!corpus.fileLinkfile) return { status: 'WARN', detail: 'No single-file <linkfile> found in live workspace' }
      const d = await discoverFsMod.discoverGitRepoFs(corpus.fileLinkfile.destAbs)
      const expected = corpus.fileLinkfile.expectedProjectAbs.replace(/\\/g, '/').toLowerCase()
      const actual = (d.ok && d.isRepo ? d.repoRoot : '').replace(/\\/g, '/').toLowerCase()
      const ok = actual === expected
      return {
        status: ok ? 'PASS' : 'FAIL',
        detail: ok ? 'Single-file <linkfile> remapped accurately with 0 ENOENT/EISDIR' : 'Single-file <linkfile> remap mismatch',
        newGapFound: ok ? null : 'Live single-file <linkfile> failed canonical repo remap'
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-06', pillar: 'Live:Repo-Manifest', title: 'discoverGitRepoFs on nested <project> inside parent <project>' },
    async () => {
      if (!corpus.nestedRepo) return { status: 'WARN', detail: 'No nested <project> found in sampled repos' }
      const d = await discoverFsMod.discoverGitRepoFs(corpus.nestedRepo.repoRoot)
      const ok =
        d.ok &&
        d.isRepo &&
        d.repoRoot.replace(/\\/g, '/').toLowerCase() === corpus.nestedRepo.repoRoot.replace(/\\/g, '/').toLowerCase()
      return {
        status: ok ? 'PASS' : 'FAIL',
        detail: ok ? 'Nested <project> resolved to itself (not parent)' : 'Nested <project> resolved wrong repo',
        newGapFound: ok ? null : 'Live nested <project> mis-resolved to parent repo'
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-07', pillar: 'Live:Repo-Manifest', title: 'getWindowsSmbRepoCrossExcludeSpecs for parent repo' },
    async () => {
      if (!corpus.parentRepoWithExcludes) return { status: 'WARN', detail: 'No parent repo with linkfile/nested excludes found' }
      const specs = await smbRepoLinkfileMod.getWindowsSmbRepoCrossExcludeSpecs(corpus.parentRepoWithExcludes.repoRoot)
      return {
        status: specs.length > 0 ? 'PASS' : 'FAIL',
        detail: `Derived ${specs.length} cross-repo exclude specs for parent repo`,
        metrics: { excludeCount: specs.length },
        newGapFound: specs.length > 0 ? null : 'Expected non-empty cross-repo exclude specs for parent repo'
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-08', pillar: 'Live:Refs-StatGate', title: 'readGitRefsFs across live SMB repos (0 errors)' },
    async () => {
      const latencies = []
      const failures = []
      for (const r of sampleRepos) {
        const t0 = performance.now()
        const res = await refsReaderMod.readGitRefsFs({ gitDir: r.gitDir, repoRoot: r.repoRoot })
        latencies.push(performance.now() - t0)
        if (!res.ok) failures.push(res.capabilities?.fallbackReason ?? 'unknown')
      }
      return {
        status: failures.length === 0 ? 'PASS' : 'FAIL',
        latencySamples: latencies,
        stats: sampleRepos.length,
        detail: `${sampleRepos.length - failures.length}/${sampleRepos.length} ok (p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms)`,
        metrics: { failures, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) },
        newGapFound: failures.length > 0 ? `readGitRefsFs failed on live SMB repo: ${failures[0]}` : null
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-09', pillar: 'Live:Refs-StatGate', title: 'buildMirrorRefsDigest across live SMB repos' },
    async () => {
      const latencies = []
      let totalRefs = 0
      for (const r of sampleRepos) {
        const t0 = performance.now()
        const d = await refsDigestMod.buildMirrorRefsDigest(r.gitDir)
        latencies.push(performance.now() - t0)
        totalRefs += d.refCount
      }
      return {
        status: 'PASS',
        latencySamples: latencies,
        stats: totalRefs,
        detail: `${sampleRepos.length} repos (${totalRefs} refs total): p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms`,
        metrics: { totalRefs, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-10', pillar: 'Live:Refs-StatGate', title: 'probeRepoStatSnapshot (stat-gate) across live SMB repos' },
    async () => {
      const latencies = []
      let totalStats = 0
      const invalidHeadRepos = []
      for (const r of sampleRepos) {
        const t0 = performance.now()
        const snap = await statGateMod.probeRepoStatSnapshot({
          repoRoot: r.repoRoot,
          gitDir: r.gitDir,
          trackedFiles: [],
          trackedParentDirs: []
        })
        latencies.push(performance.now() - t0)
        totalStats += snap.statCount
        if (snap.components.head.includes('|missing') || snap.components.head.includes('|invalid')) {
          invalidHeadRepos.push(basename(r.repoRoot))
        }
      }
      return {
        status: invalidHeadRepos.length === 0 ? 'PASS' : 'FAIL',
        latencySamples: latencies,
        stats: totalStats,
        detail: `${sampleRepos.length} repos (${totalStats} stats): p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms`,
        metrics: { totalStats, invalidHeadRepos, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) },
        newGapFound: invalidHeadRepos.length > 0 ? `Live SMB stat-gate observed invalid/missing HEAD on ${invalidHeadRepos.length} repo(s)` : null
      }
    }
  )

  const gu = compiledGitUtils.available ? compiledGitUtils.mod : null

  await pushIfSelected(
    { id: 'L2-11', pillar: 'Live:Git-Diff', title: 'Compiled getGitDiff across live SMB repos (0 exit129/EISDIR/ENOENT)' },
    async () => {
      if (!gu || sampleRepos.length === 0) return { status: 'WARN', detail: 'out/main git-utils unavailable or no repos' }
      const latencies = []
      const errors = []
      const targetRepos = sampleRepos.slice(0, 3)
      for (const r of targetRepos) {
        gu.invalidateGitDiffCache(r.repoRoot, 'manual')
        const t0 = performance.now()
        const res = await gu.getGitDiff(r.repoRoot)
        latencies.push(performance.now() - t0)
        if (!res?.success) {
          classifyErrorCounters(res?.error)
          errors.push(res?.error ?? 'unknown')
        }
      }
      return {
        status: errors.length === 0 ? 'PASS' : 'FAIL',
        spawns: targetRepos.length,
        latencySamples: latencies,
        detail: `${targetRepos.length - errors.length}/${targetRepos.length} ok (p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms)`,
        metrics: { p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95), errorCount: errors.length },
        newGapFound: errors.length > 0 ? `Live getGitDiff failed: ${errors[0]}` : null
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-12', pillar: 'Live:Git-Diff', title: 'Largest discovered SMB repo (mega-remote Fast-Meta, backoff & graceful timeout)' },
    async () => {
      if (!gu || !corpus.largestRepo) return { status: 'WARN', detail: 'Unavailable' }
      const largest = corpus.largestRepo
      const strategy = smbCompatMod.resolveGitStatusStrategy({
        isRemote: true,
        indexSizeBytes: largest.indexBytes
      })
      const isMega = largest.indexBytes >= smbCompatMod.GIT_STATUS_MEGA_REMOTE_INDEX_THRESHOLD_BYTES

      // 1. Fast-Meta pure-FS path must still respond in < 500ms even on a 65 MiB mega-repo!
      const tMeta = performance.now()
      const [disc, refs] = await Promise.all([
        discoverFsMod.discoverGitRepoFs(largest.repoRoot),
        refsReaderMod.readGitRefsFs({ gitDir: largest.gitDir, repoRoot: largest.repoRoot })
      ])
      const fastMetaMs = performance.now() - tMeta

      // 2. Verify mega-remote backoff & SMB fscache/preloadIndex args are active
      const backoffSchedule = [1, 2, 3].map((n) =>
        workerCoreMod.computeRemoteStatusTimeoutBackoffMs(n, strategy.tier, { isRemote: true })
      )
      const worktreeRes = smbCompatMod.applyWindowsSmbReadOnlyWorktreeArgs(
        ['status', '--porcelain=2', '-z'],
        largest.repoRoot
      )
      const hasSmbFlags =
        worktreeRes.args.includes('core.fscache=true') &&
        worktreeRes.args.includes('core.preloadIndex=true')

      // 3. Run getGitDiff: pass if it succeeds OR (for >=25 MiB mega-remote) times out cleanly without raw stderr/stack spam
      gu.invalidateGitDiffCache(largest.repoRoot, 'manual')
      const t0 = performance.now()
      const res = await gu.getGitDiff(largest.repoRoot)
      const ms = performance.now() - t0
      const cleanMegaTimeout =
        isMega &&
        !res?.success &&
        (res?.repoProbe === 'timeout' || /timed out/i.test(String(res?.error ?? ''))) &&
        !/Command failed:/i.test(String(res?.error ?? ''))
      const fastMetaOk = disc.ok && disc.isRepo && refs.ok && fastMetaMs < 500
      const backoffOk = backoffSchedule[0] === 60_000 && backoffSchedule[1] === 180_000 && backoffSchedule[2] === 300_000
      const passed = (res?.success || cleanMegaTimeout) && fastMetaOk && hasSmbFlags && backoffOk
      if (!res?.success && !cleanMegaTimeout) classifyErrorCounters(res?.error)
      return {
        status: passed ? 'PASS' : 'FAIL',
        spawns: 1,
        latencyMs: ms,
        detail: `index=${(largest.indexBytes / (1024 * 1024)).toFixed(2)}MiB, fastMeta=${roundMs(fastMetaMs)}ms, strategy=${strategy.untrackedMode}/${strategy.timeoutMs}ms, backoff=${backoffSchedule.join('/')}ms, diff=${roundMs(ms)}ms (${res?.success ? `ok files=${res.files?.length ?? 0}` : `cleanTimeout=${cleanMegaTimeout}`})`,
        metrics: {
          indexBytes: largest.indexBytes,
          fastMetaMs: roundMs(fastMetaMs),
          strategy,
          backoffSchedule,
          hasSmbFlags,
          cleanMegaTimeout,
          diffMs: roundMs(ms)
        },
        newGapFound: passed
          ? null
          : !fastMetaOk
            ? `Mega-repo Fast-Meta failed or slow (${roundMs(fastMetaMs)}ms)`
            : !hasSmbFlags || !backoffOk
              ? `Mega-repo SMB flags/backoff missing (flags=${hasSmbFlags}, backoff=${JSON.stringify(backoffSchedule)})`
              : `Largest live SMB repo diff failed ungracefully: ${res?.error}`
      }
    }
  )

  let latestCommitHash = null
  await pushIfSelected(
    { id: 'L2-13', pillar: 'Live:Git-History', title: 'Compiled getGitHistory (page 1, limit 30) on live SMB repos' },
    async () => {
      if (!gu || sampleRepos.length === 0) return { status: 'WARN', detail: 'Unavailable' }
      const latencies = []
      const errors = []
      for (const r of sampleRepos.slice(0, 3)) {
        const t0 = performance.now()
        const res = await gu.getGitHistory(r.repoRoot, 30, 0)
        latencies.push(performance.now() - t0)
        if (!res?.success) {
          classifyErrorCounters(res?.error)
          errors.push(res?.error ?? 'unknown')
        } else if (!latestCommitHash && res.commits?.length > 0) {
          latestCommitHash = { repoRoot: r.repoRoot, sha: res.commits[0].sha, parentSha: res.commits[0].parents?.[0] }
        }
      }
      return {
        status: errors.length === 0 ? 'PASS' : 'FAIL',
        spawns: Math.min(3, sampleRepos.length),
        latencySamples: latencies,
        detail: `p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms, errors=${errors.length}`,
        metrics: { p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) },
        newGapFound: errors.length > 0 ? `Live getGitHistory failed: ${errors[0]}` : null
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-14', pillar: 'Live:Git-History', title: 'Compiled getGitHistoryDiff on HEAD commit of live SMB repo' },
    async () => {
      if (!gu || !latestCommitHash) return { status: 'WARN', detail: 'No commit hash captured' }
      const t0 = performance.now()
      const res = await gu.getGitHistoryDiff(latestCommitHash.repoRoot, {
        base: latestCommitHash.parentSha ?? historyCacheMod.EMPTY_TREE_HASH,
        head: latestCommitHash.sha
      })
      const ms = performance.now() - t0
      if (!res?.success) classifyErrorCounters(res?.error)
      return {
        status: res?.success ? 'PASS' : 'FAIL',
        spawns: 1,
        latencyMs: ms,
        detail: `files=${res?.files?.length ?? 0} in ${roundMs(ms)}ms`,
        metrics: { fileCount: res?.files?.length ?? 0, ms: roundMs(ms) },
        newGapFound: res?.success ? null : `Live getGitHistoryDiff failed: ${res?.error}`
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-15', pillar: 'Live:FileContent', title: 'Compiled getGitFileContent on live SMB HEAD-tracked file' },
    async () => {
      if (!gu || corpus.sampleCodeFiles.length === 0) return { status: 'WARN', detail: 'No sample code file found' }
      const sample = corpus.sampleCodeFiles[0]
      const t0 = performance.now()
      const res = await gu.getGitFileContent(
        sample.repoRoot,
        { filename: sample.relPath, status: 'M', changeType: 'staged' },
        sample.repoRoot
      )
      const ms = performance.now() - t0
      if (!res?.success) classifyErrorCounters(res?.error)
      return {
        status: res?.success ? 'PASS' : 'FAIL',
        spawns: 1,
        latencyMs: ms,
        detail: `ok=${res?.success}, originalBytes=${res?.originalContent?.length ?? 0} in ${roundMs(ms)}ms`,
        metrics: { originalBytes: res?.originalContent?.length ?? 0, ms: roundMs(ms) },
        newGapFound: res?.success ? null : `Live getGitFileContent failed: ${res?.error}`
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-16', pillar: 'Live:FileContent', title: 'Compiled getGitFileContent on directory path (0 EISDIR)' },
    async () => {
      if (!gu || !primaryRepo) return { status: 'WARN', detail: 'Unavailable' }
      const entries = await readdir(primaryRepo.repoRoot, { withFileTypes: true }).catch(() => [])
      const dirEntry = entries.find((e) => e.isDirectory() && !e.name.startsWith('.'))
      if (!dirEntry) return { status: 'WARN', detail: 'No child directory found' }
      const res = await gu.getGitFileContent(
        primaryRepo.repoRoot,
        { filename: dirEntry.name, status: '?', changeType: 'untracked' },
        primaryRepo.repoRoot
      )
      const hasEisdir = typeof res?.error === 'string' && /\bEISDIR\b/i.test(res.error)
      if (hasEisdir) liveStats.eisdirTotal += 1
      return {
        status: hasEisdir ? 'FAIL' : 'PASS',
        detail: hasEisdir ? `Leaked raw EISDIR: ${res.error}` : 'Directory handled cleanly without raw EISDIR',
        newGapFound: hasEisdir ? 'Live getGitFileContent leaked raw EISDIR on directory' : null
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-17', pillar: 'Live:CatFileBatch', title: 'Live GitCatFileBatchManager 10-blob read + clean dispose' },
    async () => {
      if (!primaryRepo) return { status: 'WARN', detail: 'No live repo available' }
      const unc = smbCompatMod.resolveWindowsSmbUncPath(primaryRepo.repoRoot)
      const lsArgs = safeDirMod.buildHardenedReadOnlyGitArgs(
        unc ?? primaryRepo.repoRoot,
        ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD'],
        process.platform
      )
      const lsRes = await runGitRaw(primaryRepo.repoRoot, lsArgs)
      const tracked = lsRes.stdout.split(/\r?\n/).filter(Boolean).slice(0, 10)
      if (tracked.length === 0) return { status: 'WARN', detail: 'No tracked files returned by ls-tree' }
      const mgr = new catFileCoreMod.GitCatFileBatchManager({
        platform: CHAOS_BATCH_PLATFORM,
        getEnv: () => CLEAN_GIT_ENV,
        resolveSmbUncPath: (p) => smbCompatMod.resolveWindowsSmbUncPath(p)
      })
      trackDisposable(() => mgr.disposeAll())
      const latencies = []
      let foundCount = 0
      try {
        for (const rel of tracked) {
          const t0 = performance.now()
          const r = await mgr.readObject(primaryRepo.repoRoot, GIT_BIN, `HEAD:${rel}`)
          latencies.push(performance.now() - t0)
          if (r.found) foundCount += 1
        }
      } finally {
        mgr.disposeAll()
      }
      return {
        status: foundCount === tracked.length ? 'PASS' : 'FAIL',
        spawns: 2,
        latencySamples: latencies,
        detail: `${foundCount}/${tracked.length} blobs via batch (p50=${percentile(latencies, 50)}ms, p95=${percentile(latencies, 95)}ms)`,
        metrics: { foundCount, total: tracked.length, p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95) },
        newGapFound: foundCount === tracked.length ? null : `Live batch missed ${tracked.length - foundCount} HEAD blobs`
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-18', pillar: 'Live:IndexFastpath', title: 'resolveGitlinkRelPathsFastPath (0-spawn index parse on SMB)' },
    async () => {
      if (!primaryRepo) return { status: 'WARN', detail: 'No live repo' }
      const res = await bypassFastpathMod.resolveGitlinkRelPathsFastPath({
        repoRoot: primaryRepo.repoRoot,
        gitDir: primaryRepo.gitDir,
        gitExecutable: GIT_BIN,
        cliFallback: async () => []
      })
      return {
        status: res.source === 'index-fastpath' ? 'PASS' : 'WARN',
        detail: `source=${res.source}, gitlinks=${res.paths.length}, fallback=${res.fallbackReason ?? 'none'}`,
        metrics: { source: res.source, count: res.paths.length }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-19', pillar: 'Live:QuickOpen', title: 'buildFileIndexDetailed (Quick Open) on live SMB repo (0 ignored leaks)' },
    async () => {
      if (!primaryRepo) return { status: 'WARN', detail: 'No live repo' }
      const t0 = performance.now()
      const res = await fsIndexMod.buildFileIndexDetailed(primaryRepo.repoRoot, { maxEntries: 2000 })
      const ms = performance.now() - t0
      const leak = res.files.some((f) => /^(?:\.repo|\.git|node_modules|build|tmp)\//.test(f))
      return {
        status: leak ? 'FAIL' : 'PASS',
        latencyMs: ms,
        stats: res.files.length,
        detail: `${res.files.length} files (truncated=${res.truncated}, leak=${leak}) in ${roundMs(ms)}ms`,
        metrics: { files: res.files.length, truncated: res.truncated, ms: roundMs(ms) },
        newGapFound: leak ? 'Live Quick Open index leaked ignored directory entries' : null
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-20', pillar: 'Live:Ripgrep', title: 'Ripgrep + resolveRipgrepAutoExcludeGlobs on live SMB repo' },
    async () => {
      const rgBin = resolveRgBinaryPath()
      const target = corpus.parentRepoWithExcludes ?? primaryRepo
      if (!rgBin || !target) return { status: 'WARN', detail: 'rg binary or target repo unavailable' }
      const excludes = await ripgrepCoreMod.resolveRipgrepAutoExcludeGlobs(target.repoRoot)
      const args = ripgrepCoreMod.buildRipgrepArgs(
        { query: 'return', isRegex: false, isCaseSensitive: true, isWholeWord: true },
        excludes
      )
      // Replace default --max-count 200 with 5 for fast live read-only benchmark
      const maxCountIdx = args.indexOf('--max-count')
      if (maxCountIdx >= 0 && maxCountIdx + 1 < args.length) {
        args[maxCountIdx + 1] = '5'
      }
      const t0 = performance.now()
      const out = await execFileAsync(rgBin, args, {
        cwd: target.repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        timeout: 20_000
      }).catch((err) => ({ stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? '') }))
      const ms = performance.now() - t0
      const stderrTrim = (out.stderr ?? '').trim()
      return {
        status: stderrTrim.length === 0 ? 'PASS' : 'WARN',
        spawns: 1,
        latencyMs: ms,
        detail: `autoExcludes=${excludes.length}, rgMs=${roundMs(ms)}ms, stderrBytes=${stderrTrim.length}`,
        metrics: { autoExcludes: excludes.length, rgMs: roundMs(ms) }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-21', pillar: 'Live:Outline', title: 'Tree-sitter Outline worker on live SMB source files' },
    async () => {
      const workerPath = join(OUT_MAIN_DIR, 'outline-worker-entry.js')
      if (!existsSync(workerPath) || !existsSync(OUT_TREE_SITTER_DIR) || corpus.sampleCodeFiles.length === 0) {
        return { status: 'WARN', detail: 'Outline worker/WASM or live code sample unavailable' }
      }
      const worker = new Worker(workerPath)
      trackDisposable(() => worker.terminate())
      const latencies = []
      let totalSymbols = 0
      try {
        for (let i = 0; i < corpus.sampleCodeFiles.length; i += 1) {
          const sample = corpus.sampleCodeFiles[i]
          const content = await readFile(sample.absPath, 'utf8')
          const t0 = performance.now()
          const parsed = await new Promise((resolveMsg, rejectMsg) => {
            const reqId = i + 1
            const timer = setTimeout(() => rejectMsg(new Error('outline timeout')), 15_000)
            const onMessage = (msg) => {
              if (msg && msg.id === reqId) {
                clearTimeout(timer)
                worker.off('message', onMessage)
                if (msg.ok) resolveMsg(msg.result)
                else rejectMsg(new Error(msg.error ?? 'outline error'))
              }
            }
            worker.on('message', onMessage)
            worker.postMessage({
              id: reqId,
              method: 'parse',
              payload: {
                filePath: sample.absPath,
                content,
                resourcesPath: join(REPO_ROOT, 'out')
              }
            })
          })
          latencies.push(performance.now() - t0)
          totalSymbols += parsed?.keptCount ?? 0
        }
      } finally {
        await worker.terminate()
      }
      return {
        status: 'PASS',
        latencySamples: latencies,
        detail: `Parsed ${corpus.sampleCodeFiles.length} live SMB files (${totalSymbols} symbols, p95=${percentile(latencies, 95)}ms)`,
        metrics: { files: corpus.sampleCodeFiles.length, totalSymbols, p95Ms: percentile(latencies, 95) }
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-22', pillar: 'Live:Alternates', title: 'Linux-host unreachable objects/info/alternates fast-fail & clean error (0 raw stderr wall)' },
    async () => {
      const altRepo = corpus.alternatesRepos[0] ?? null
      if (!gu || !altRepo) return { status: 'WARN', detail: 'No unreachable-alternates repo found in live workspace' }
      gu.invalidateGitDiffCache(altRepo.repoRoot, 'manual')
      const t0 = performance.now()
      const res = await gu.getGitDiff(altRepo.repoRoot)
      const ms = performance.now() - t0
      const hasFriendlyMsg =
        typeof res?.error === 'string' && /Linux-host Git alternates object store/i.test(res.error)
      const leaksRawCmd = typeof res?.error === 'string' && (/Command failed:/i.test(res.error) || /cat-file -s/i.test(res.error))
      // Also probe getGitFileContent on an alternates repo to verify 0 raw `cat-file -s` stderr wall
      const altContent = await gu.getGitFileContent(
        altRepo.repoRoot,
        { filename: 'Makefile', status: 'M', changeType: 'staged' },
        altRepo.repoRoot
      )
      const contentLeaksRaw =
        !altContent?.success &&
        typeof altContent?.error === 'string' &&
        (/Command failed:/i.test(altContent.error) || /cat-file -s/i.test(altContent.error))
      const slowFail = !res?.success && ms > 1_000
      const gap = !res?.success && !hasFriendlyMsg
        ? `Unreachable alternates repo failed without friendly classification: ${res?.error}`
        : leaksRawCmd || contentLeaksRaw
          ? `Unreachable alternates error still appends raw Command failed / cat-file -s stderr wall (diff=${leaksRawCmd}, content=${contentLeaksRaw})`
          : slowFail
            ? `Unreachable alternates repo burned ${roundMs(ms)}ms over SMB before failing (no pure-FS pre-check)`
            : null
      return {
        status: gap ? (slowFail && hasFriendlyMsg && !leaksRawCmd && !contentLeaksRaw ? 'WARN' : 'FAIL') : 'PASS',
        spawns: 1,
        latencyMs: ms,
        detail: `success=${res?.success}, friendly=${hasFriendlyMsg}, rawCmdLeak=${leaksRawCmd}/${contentLeaksRaw}, ms=${roundMs(ms)}ms`,
        metrics: { success: res?.success, hasFriendlyMsg, leaksRawCmd, contentLeaksRaw, ms: roundMs(ms), alternatesCount: corpus.alternatesRepos.length },
        newGapFound: gap
      }
    }
  )

  await pushIfSelected(
    { id: 'L2-23', pillar: 'Live:Ripgrep', title: 'Container-above-.repo Ripgrep auto-exclude globs on --live-root' },
    async () => {
      if (!corpus.manifestData) return { status: 'WARN', detail: 'No child .repo workspace discovered under --live-root' }
      const sameDir =
        corpus.manifestData.workspaceRoot.replace(/\\/g, '/').toLowerCase() ===
        liveRoot.replace(/\\/g, '/').toLowerCase()
      if (sameDir) {
        return { status: 'WARN', detail: '--live-root is already the .repo workspace root (no parent container above .repo)' }
      }
      const t0 = performance.now()
      const globs = await ripgrepCoreMod.resolveRipgrepAutoExcludeGlobs(liveRoot)
      const ms = performance.now() - t0
      return {
        status: globs.length > 0 ? 'PASS' : 'FAIL',
        latencyMs: ms,
        detail: `Container-above-.repo derived ${globs.length} child-prefixed exclude globs in ${roundMs(ms)}ms`,
        metrics: { globCount: globs.length, ms: roundMs(ms), sample: globs.slice(0, 3) },
        newGapFound: globs.length > 0 ? null : 'Container-above-.repo resolveRipgrepAutoExcludeGlobs returned 0 globs'
      }
    }
  )

  // L3-HERD: 6-way live concurrent thundering herd
  await pushIfSelected(
    { id: 'L3-HERD', pillar: 'Live:Thundering-Herd', title: '6-way live concurrent SMB thundering herd (coalesced)' },
    async () => {
      if (!gu || sampleRepos.length === 0) return { status: 'WARN', detail: 'Unavailable' }
      const r0 = sampleRepos[0]
      const r1 = sampleRepos[1] ?? r0
      const r2 = sampleRepos[2] ?? r1
      const herdLinkfileTarget =
        corpus.dirLinkfile &&
        [r0, r1, r2].some(
          (r) => r.repoRoot.replace(/\\/g, '/').toLowerCase() === corpus.dirLinkfile.expectedProjectAbs.replace(/\\/g, '/').toLowerCase()
        )
          ? corpus.dirLinkfile.destAbs
          : r1.repoRoot
      const herdTargets = [
        r0.repoRoot,
        r0.repoRoot,
        r1.repoRoot,
        herdLinkfileTarget,
        r2.repoRoot,
        r2.repoRoot
      ]
      const coalescer = new fastMetaMod.RepoRootStatusCoalescer()
      let actualSpawns = 0
      const t0 = performance.now()
      const outcomes = await Promise.all(
        herdTargets.map(async (targetPath) => {
          const d = await discoverFsMod.discoverGitRepoFs(targetPath)
          const repoRoot = d.ok && d.isRepo ? d.repoRoot : targetPath
          return coalescer.run({ repoRoot }, async () => {
            actualSpawns += 1
            gu.invalidateGitDiffCache(repoRoot, 'manual')
            return gu.getGitDiff(repoRoot)
          })
        })
      )
      const wallMs = performance.now() - t0
      const failures = outcomes.filter((o) => !o?.result?.success)
      for (const f of failures) classifyErrorCounters(f?.result?.error)
      return {
        status: failures.length === 0 && actualSpawns <= 3 ? 'PASS' : 'FAIL',
        spawns: actualSpawns,
        latencyMs: wallMs,
        detail: `6 live concurrent requests coalesced to ${actualSpawns} spawns in ${roundMs(wallMs)}ms (failures=${failures.length})`,
        metrics: { requests: herdTargets.length, actualSpawns, wallMs: roundMs(wallMs), failures: failures.length },
        newGapFound: failures.length > 0 ? `Live 6-way herd had ${failures.length} failure(s)` : null
      }
    }
  )

  // L3-MIXED: Live 6-way mixed-modality SMB storm (Diff + History + FileContent + Outline + Ripgrep + QuickOpen concurrently)
  await pushIfSelected(
    { id: 'L3-MIXED', pillar: 'Live:Mixed-Storm', title: 'Live 6-way mixed-modality SMB storm (Diff+History+Content+Outline+Ripgrep+QuickOpen)' },
    async () => {
      if (!gu || !primaryRepo) return { status: 'WARN', detail: 'Unavailable' }
      const rgBin = resolveRgBinaryPath()
      const outlineWorkerPath = join(OUT_MAIN_DIR, 'outline-worker-entry.js')
      const sample = corpus.sampleCodeFiles[0] ?? null
      const timings = {}
      const errs = []
      const tWall = performance.now()

      await Promise.all([
        (async () => {
          gu.invalidateGitDiffCache(primaryRepo.repoRoot, 'manual')
          const t = performance.now()
          const r = await gu.getGitDiff(primaryRepo.repoRoot)
          timings.diffMs = roundMs(performance.now() - t)
          if (!r?.success) { classifyErrorCounters(r?.error); errs.push(`diff: ${r?.error}`) }
        })(),
        (async () => {
          const t = performance.now()
          const r = await gu.getGitHistory(primaryRepo.repoRoot, 20, 0)
          timings.histMs = roundMs(performance.now() - t)
          if (!r?.success) { classifyErrorCounters(r?.error); errs.push(`hist: ${r?.error}`) }
        })(),
        (async () => {
          const t = performance.now()
          if (sample) {
            const r = await gu.getGitFileContent(
              sample.repoRoot,
              { filename: sample.relPath, status: 'M', changeType: 'staged' },
              sample.repoRoot
            )
            if (!r?.success) { classifyErrorCounters(r?.error); errs.push(`content: ${r?.error}`) }
          }
          timings.contentMs = roundMs(performance.now() - t)
        })(),
        (async () => {
          const t = performance.now()
          if (sample && existsSync(outlineWorkerPath) && existsSync(OUT_TREE_SITTER_DIR)) {
            const w = new Worker(outlineWorkerPath)
            trackDisposable(() => w.terminate())
            try {
              const code = await readFile(sample.absPath, 'utf8')
              await new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error('outline timeout')), 15_000)
                w.on('message', (m) => {
                  if (m && m.id === 1) {
                    clearTimeout(timer)
                    if (m.ok) res(m.result)
                    else rej(new Error(m.error ?? 'outline err'))
                  }
                })
                w.postMessage({
                  id: 1,
                  method: 'parse',
                  payload: { filePath: sample.absPath, content: code, resourcesPath: join(REPO_ROOT, 'out') }
                })
              })
            } catch (err) {
              errs.push(`outline: ${err?.message ?? err}`)
            } finally {
              await w.terminate()
            }
          }
          timings.outlineMs = roundMs(performance.now() - t)
        })(),
        (async () => {
          const t = performance.now()
          if (rgBin) {
            const excludes = await ripgrepCoreMod.resolveRipgrepAutoExcludeGlobs(primaryRepo.repoRoot)
            const args = ripgrepCoreMod.buildRipgrepArgs(
              { query: 'return', isRegex: false, isCaseSensitive: true, isWholeWord: true },
              excludes
            )
            const mcIdx = args.indexOf('--max-count')
            if (mcIdx >= 0 && mcIdx + 1 < args.length) args[mcIdx + 1] = '5'
            const out = await execFileAsync(rgBin, args, {
              cwd: primaryRepo.repoRoot,
              encoding: 'utf8',
              windowsHide: true,
              timeout: 20_000
            }).catch((e) => ({ stdout: String(e?.stdout ?? ''), stderr: String(e?.stderr ?? '') }))
            if ((out.stderr ?? '').trim().length > 0) errs.push(`rg stderr: ${out.stderr.trim().slice(0, 100)}`)
          }
          timings.rgMs = roundMs(performance.now() - t)
        })(),
        (async () => {
          const t = performance.now()
          await fsIndexMod.buildFileIndexDetailed(primaryRepo.repoRoot, { maxEntries: 1000 })
          timings.quickOpenMs = roundMs(performance.now() - t)
        })()
      ])

      const wallMs = performance.now() - tWall
      const values = Object.values(timings)
      return {
        status: errs.length === 0 ? 'PASS' : 'FAIL',
        spawns: 4,
        latencyMs: wallMs,
        p95Ms: percentile(values, 95),
        detail: errs.length === 0
          ? `6-way live SMB storm passed in ${roundMs(wallMs)}ms (diff=${timings.diffMs}, hist=${timings.histMs}, content=${timings.contentMs}, outline=${timings.outlineMs}, rg=${timings.rgMs}, qo=${timings.quickOpenMs}ms)`
          : errs.join(' | '),
        metrics: { ...timings, wallMs: roundMs(wallMs), errorCount: errs.length },
        newGapFound: errs.length > 0 ? errs[0] : null
      }
    }
  )

  // L4-STRESS: Repeated Diff/History/FileContent/StatGate/RefsDigest latency pass
  await pushIfSelected(
    { id: 'L4-STRESS', pillar: 'Live:Stress', title: `Repeated ${iterations}-round SMB Diff/History/Content/StatGate/RefsDigest stress` },
    async () => {
      if (!gu || !primaryRepo) return { status: 'WARN', detail: 'Unavailable' }
      const diffMs = []
      const histMs = []
      const gateMs = []
      const refsMs = []
      const errors = []
      for (let i = 0; i < iterations; i += 1) {
        gu.invalidateGitDiffCache(primaryRepo.repoRoot, 'manual')
        const tD = performance.now()
        const dRes = await gu.getGitDiff(primaryRepo.repoRoot)
        diffMs.push(performance.now() - tD)
        if (!dRes?.success) {
          classifyErrorCounters(dRes?.error)
          errors.push(`diff#${i}: ${dRes?.error}`)
        }

        const tH = performance.now()
        const hRes = await gu.getGitHistory(primaryRepo.repoRoot, 20, 0)
        histMs.push(performance.now() - tH)
        if (!hRes?.success) {
          classifyErrorCounters(hRes?.error)
          errors.push(`hist#${i}: ${hRes?.error}`)
        }

        const tG = performance.now()
        await statGateMod.probeRepoStatSnapshot({
          repoRoot: primaryRepo.repoRoot,
          gitDir: primaryRepo.gitDir,
          trackedFiles: [],
          trackedParentDirs: []
        })
        gateMs.push(performance.now() - tG)

        const tR = performance.now()
        await refsDigestMod.buildMirrorRefsDigest(primaryRepo.gitDir)
        refsMs.push(performance.now() - tR)
      }
      const maxDiff = percentile(diffMs, 100)
      return {
        status: errors.length > 0 ? 'FAIL' : (maxDiff > 5_000 ? 'WARN' : 'PASS'),
        spawns: iterations * 2,
        latencySamples: diffMs,
        detail: `${iterations} rounds: diff p50/p95=${percentile(diffMs, 50)}/${percentile(diffMs, 95)}ms, hist p95=${percentile(histMs, 95)}ms, gate p95=${percentile(gateMs, 95)}ms, refs p95=${percentile(refsMs, 95)}ms`,
        metrics: {
          iterations,
          diffP50Ms: percentile(diffMs, 50),
          diffP95Ms: percentile(diffMs, 95),
          diffMaxMs: maxDiff,
          histP95Ms: percentile(histMs, 95),
          gateP95Ms: percentile(gateMs, 95),
          refsP95Ms: percentile(refsMs, 95),
          ...liveStats
        },
        newGapFound: errors.length > 0 ? errors[0] : (maxDiff > 5_000 ? `Live SMB diff outlier ${maxDiff}ms (>5000ms)` : null)
      }
    }
  )

  // L0-RO: Post-run read-only integrity audit
  await pushIfSelected(
    { id: 'L0-RO', pillar: 'Live:ReadOnly-Audit', title: 'Zero-write read-only integrity audit (SHA-256 + mtime)' },
    async () => {
      const afterSnapshots = (await Promise.all(beforeSnapshots.map((s) => hashFileReadOnly(s.path)))).filter(Boolean)
      const changed = []
      for (let i = 0; i < beforeSnapshots.length; i += 1) {
        const b = beforeSnapshots[i]
        const a = afterSnapshots.find((x) => x.path === b.path)
        if (!a || a.size !== b.size || a.mtimeMs !== b.mtimeMs || a.sha256 !== b.sha256) {
          changed.push(basename(b.path))
        }
      }
      return {
        status: changed.length === 0 ? 'PASS' : 'WARN',
        stats: beforeSnapshots.length * 2,
        detail: changed.length === 0
          ? `${beforeSnapshots.length} sentinel files 100% unchanged (SHA-256 + mtime verified); EXIT129=${liveStats.exit129Total}, EISDIR=${liveStats.eisdirTotal}, ENOENT=${liveStats.enoentTotal}`
          : `${changed.length} sentinel(s) changed during run (external write or lock): ${changed.join(', ')}`,
        metrics: { auditedFiles: beforeSnapshots.length, changedCount: changed.length, ...liveStats }
      }
    }
  )

  return results
}

// ===========================================================================
// Main Entry & Scorecard Output
// ===========================================================================

function printConsoleScorecard(scorecard) {
  const line = '='.repeat(92)
  console.log(line)
  console.log(
    `SMB / Network-Drive Chaos & Stress Benchmark v${scorecard.suiteVersion} | mode=${scorecard.mode} | ${scorecard.platform} | Node ${scorecard.nodeVersion}`
  )
  console.log(
    `Git: ${scorecard.gitVersion} | out/main: ${scorecard.outMainBuild.available ? `${scorecard.outMainBuild.gitUtilsChunk} (${scorecard.outMainBuild.mtimeIso})` : `UNAVAILABLE (${scorecard.outMainBuild.reason})`}`
  )
  console.log(line)
  console.log(
    `${'ID'.padEnd(12)} ${'STATUS'.padEnd(6)} ${'LAT(ms)'.padStart(9)} ${'P95(ms)'.padStart(9)} ${'SPAWNS'.padStart(6)} ${'STATS'.padStart(6)}  DETAIL`
  )
  console.log('-'.repeat(92))
  for (const s of scorecard.scenarios) {
    const row = `${s.id.padEnd(12)} ${s.status.padEnd(6)} ${String(s.latencyMs).padStart(9)} ${String(s.p95Ms).padStart(9)} ${String(s.spawns).padStart(6)} ${String(s.stats).padStart(6)}  ${s.detail}`
    console.log(row)
    if (s.newGapFound) {
      console.log(`${''.padEnd(13)}>> GAP FOUND: ${s.newGapFound}`)
    }
  }
  console.log('-'.repeat(92))
  console.log(
    `SUMMARY: total=${scorecard.summary.total} PASS=${scorecard.summary.pass} FAIL=${scorecard.summary.fail} WARN=${scorecard.summary.warn} leakedProcs=${scorecard.summary.leakedProcs} newGaps=${scorecard.summary.newGapsFound.length} wallMs=${scorecard.summary.totalElapsedMs}`
  )
  console.log(line)
}

async function main() {
  const suiteStartMs = performance.now()
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    printUsage()
    return
  }

  const compiledGitUtils = loadCompiledGitUtils()
  if (compiledGitUtils.available && compiledGitUtils.mod?.gitRuntimeManager?.beginShutdown) {
    trackDisposable(() => compiledGitUtils.mod.gitRuntimeManager.beginShutdown())
  }
  const scenarioResults = []

  try {
    if (opts.mode === 'chaos' || opts.mode === 'all') {
      const chaosDefs = buildChaosScenarios(compiledGitUtils)
      for (const def of chaosDefs) {
        if (!matchesOnlyFilter(def.id, opts.only)) continue
        scenarioResults.push(await runScenario(def, def.run))
      }
    }

    if ((opts.mode === 'live' || opts.mode === 'all') && opts.liveRoot) {
      const liveResults = await runLiveModeScenarios(
        opts.liveRoot,
        compiledGitUtils,
        opts.iterations,
        opts.only
      )
      scenarioResults.push(...liveResults)
    }
  } finally {
    await cleanupAllTrackedResources()
  }

  const pass = scenarioResults.filter((s) => s.status === 'PASS').length
  const fail = scenarioResults.filter((s) => s.status === 'FAIL').length
  const warn = scenarioResults.filter((s) => s.status === 'WARN').length
  const leakedProcs = scenarioResults.reduce(
    (sum, s) => sum + (typeof s?.metrics?.leakedProcs === 'number' ? s.metrics.leakedProcs : 0),
    0
  )
  const totalElapsedMs = roundMs(performance.now() - suiteStartMs)
  const newGapsFound = scenarioResults
    .filter((s) => s.newGapFound)
    .map((s) => ({ id: s.id, pillar: s.pillar, gap: s.newGapFound }))

  const scorecard = {
    suiteVersion: SUITE_VERSION,
    timestamp: new Date().toISOString(),
    platform: process.platform,
    nodeVersion: process.version,
    gitVersion: getGitVersion(),
    outMainBuild: {
      available: compiledGitUtils.available,
      gitUtilsChunk: compiledGitUtils.gitUtilsChunk,
      mtimeIso: compiledGitUtils.mtimeIso,
      reason: compiledGitUtils.reason
    },
    mode: opts.mode,
    summary: {
      total: scenarioResults.length,
      pass,
      fail,
      warn,
      leakedProcs,
      totalElapsedMs,
      newGapsFound
    },
    scenarios: scenarioResults
  }

  if (opts.jsonFile) {
    const outPath = resolve(opts.jsonFile)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(scorecard, null, 2) + '\n', 'utf8')
  }

  if (opts.jsonStdout) {
    console.log(JSON.stringify(scorecard, null, 2))
  } else {
    printConsoleScorecard(scorecard)
  }

  const strictFailed = opts.strict && (fail > 0 || warn > 0 || leakedProcs > 0)
  const exitCode = (fail > 0 || strictFailed) && !opts.noFailExit ? 1 : 0
  // Explicitly exit after cleanup because compiled out/main/git-utils may hold
  // background TraceStore flush intervals or singleton batch timers.
  process.exit(exitCode)
}

main().catch(async (err) => {
  await cleanupAllTrackedResources()
  console.error(err)
  process.exit(1)
})
