/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'child_process'
import { parentPort } from 'worker_threads'
import { basename } from 'path'

import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names.ts'
import {
  buildRipgrepArgs,
  classifyRipgrepExitError,
  resolveRipgrepAutoExcludeGlobs,
  RIPGREP_DEFAULT_EXEC_TIMEOUT_MS,
  RIPGREP_STDERR_MAX_BYTES
} from './ripgrep-search-core.ts'
import { warmRemoteNetworkDriveCache } from './git-smb-compat.ts'

void warmRemoteNetworkDriveCache()

type TracePayload = Record<string, unknown>

function postTrace(name: string, data?: TracePayload): void {
  parentPort?.postMessage({ event: 'trace', name, data: data ?? {} })
}

interface RipgrepSearchOptions {
  searchId?: string
  rootPath: string
  query: string
  isRegex: boolean
  isCaseSensitive: boolean
  isWholeWord: boolean
  includeGlob?: string
  excludeGlob?: string
  maxResults?: number
  timeoutMs?: number
}

interface RipgrepMatch {
  file: string
  line: number
  column: number
  matchLength: number
  lineContent: string
}

type WorkerRequest =
  | {
      id: number
      method: 'start'
      payload: {
        searchId: string
        rgPath: string
        options: RipgrepSearchOptions
      }
    }
  | {
      id: number
      method: 'cancel'
      payload: {
        searchId?: string | null
      }
    }

type WorkerResponse = {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

type WorkerEvent =
  | { event: 'result'; searchId: string; matches: RipgrepMatch[] }
  | {
      event: 'done'
      stats: {
        searchId: string
        matchCount: number
        fileCount: number
        durationMs: number
        cancelled: boolean
        timedOut?: boolean
        error?: string
      }
    }

const activeProcesses = new Map<string, ChildProcess>()
const userCancelledIds = new Set<string>()
const pendingStartIds = new Set<string>()

function terminateRipgrepProcess(proc: ChildProcess): void {
  try {
    proc.kill('SIGTERM')
  } catch {
    // Ignore kill failures if already exited.
  }
  const killTimer = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL')
      }
    } catch {
      // Ignore escalation failures.
    }
  }, 500)
  killTimer.unref?.()
}

function parseRipgrepLine(line: string): RipgrepMatch | null {
  try {
    const payload = JSON.parse(line) as {
      type?: string
      data?: {
        path?: { text?: string }
        line_number?: number
        lines?: { text?: string }
        submatches?: Array<{ start: number; end: number }>
      }
    }
    if (payload.type !== 'match' || !payload.data?.path?.text) return null

    let file = payload.data.path.text.replace(/\\/g, '/')
    if (file.startsWith('./')) file = file.slice(2)

    const submatch = payload.data.submatches?.[0]
    return {
      file,
      line: payload.data.line_number ?? 1,
      column: submatch ? submatch.start + 1 : 1,
      matchLength: submatch ? submatch.end - submatch.start : 0,
      lineContent: (payload.data.lines?.text ?? '').replace(/\n$/, '')
    }
  } catch {
    return null
  }
}

function postEvent(event: WorkerEvent): void {
  parentPort?.postMessage(event)
}

async function startSearch(searchId: string, rgPath: string, options: RipgrepSearchOptions): Promise<void> {
  const startTime = Date.now()
  const maxResults = options.maxResults ?? 5000
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : RIPGREP_DEFAULT_EXEC_TIMEOUT_MS

  pendingStartIds.add(searchId)
  let autoExcludeGlobs: string[] = []
  try {
    autoExcludeGlobs = await resolveRipgrepAutoExcludeGlobs(options.rootPath)
  } finally {
    pendingStartIds.delete(searchId)
  }

  if (userCancelledIds.has(searchId)) {
    userCancelledIds.delete(searchId)
    postEvent({
      event: 'done',
      stats: {
        searchId,
        matchCount: 0,
        fileCount: 0,
        durationMs: Date.now() - startTime,
        cancelled: false
      }
    })
    return
  }

  const rgArgs = buildRipgrepArgs(options, autoExcludeGlobs)
  let child: ChildProcess
  const spawnStartMs = Date.now()

  try {
    child = spawn(rgPath, rgArgs, {
      cwd: options.rootPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    postTrace(PERF_TRACE_EVENT.WORKER_RIPGREP_PROCESS_SPAWN, {
      searchId,
      rgBinary: basename(rgPath),
      pid: child.pid ?? null,
      argsLen: rgArgs.length,
      autoExcludeCount: autoExcludeGlobs.length,
      timeoutMs,
      maxResults,
      durationMs: Date.now() - spawnStartMs
    })
  } catch (error) {
    postTrace(PERF_TRACE_EVENT.WORKER_RIPGREP_PROCESS_SPAWN, {
      searchId,
      rgBinary: basename(rgPath),
      ok: false,
      error: String(error),
      durationMs: Date.now() - spawnStartMs
    })
    postEvent({
      event: 'done',
      stats: {
        searchId,
        matchCount: 0,
        fileCount: 0,
        durationMs: Date.now() - startTime,
        cancelled: false,
        error: String(error)
      }
    })
    return
  }

  activeProcesses.set(searchId, child)

  let matchCount = 0
  let lineBuffer = ''
  let limitReached = false
  let timedOut = false
  let finished = false
  let stderrText = ''
  let spawnErrorMsg: string | null = null
  const files = new Set<string>()
  let batch: RipgrepMatch[] = []
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let execTimer: ReturnType<typeof setTimeout> | null = null

  const clearExecTimer = () => {
    if (execTimer) {
      clearTimeout(execTimer)
      execTimer = null
    }
  }

  const flushBatch = () => {
    if (batchTimer) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
    if (batch.length > 0) {
      postEvent({ event: 'result', searchId, matches: batch })
      batch = []
    }
  }

  const scheduleBatch = () => {
    if (!batchTimer) {
      batchTimer = setTimeout(flushBatch, 50)
    }
  }

  execTimer = setTimeout(() => {
    execTimer = null
    if (finished) return
    timedOut = true
    terminateRipgrepProcess(child)
  }, timeoutMs)
  execTimer.unref?.()

  child.stdout?.on('data', (chunk: Buffer) => {
    if (limitReached || timedOut) return
    lineBuffer += chunk.toString('utf-8')
    const lines = lineBuffer.split('\n')
    lineBuffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue
      const match = parseRipgrepLine(line)
      if (!match) continue

      matchCount += 1
      files.add(match.file)
      batch.push(match)

      if (matchCount >= maxResults) {
        limitReached = true
        terminateRipgrepProcess(child)
        break
      }

      if (batch.length >= 30) {
        flushBatch()
      } else {
        scheduleBatch()
      }
    }
  })

  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrText.length >= RIPGREP_STDERR_MAX_BYTES) return
    const next = chunk.toString('utf-8')
    const remaining = RIPGREP_STDERR_MAX_BYTES - stderrText.length
    stderrText += next.length > remaining ? next.slice(0, remaining) : next
  })

  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (finished) return
    finished = true
    clearExecTimer()
    if (lineBuffer.trim() && !limitReached && !timedOut) {
      const match = parseRipgrepLine(lineBuffer)
      if (match) {
        matchCount += 1
        files.add(match.file)
        batch.push(match)
      }
    }
    flushBatch()
    activeProcesses.delete(searchId)
    const userCancelled = userCancelledIds.delete(searchId)
    const errorMessage = classifyRipgrepExitError({
      code,
      signal,
      stderr: stderrText,
      matchCount,
      limitReached,
      userCancelled,
      timedOut,
      timeoutMs,
      spawnError: spawnErrorMsg
    })
    postTrace(PERF_TRACE_EVENT.WORKER_RIPGREP_PROCESS_EXIT, {
      searchId,
      pid: child.pid ?? null,
      code,
      signal,
      matchCount,
      fileCount: files.size,
      limitReached,
      timedOut,
      userCancelled,
      hasError: Boolean(errorMessage),
      durationMs: Date.now() - startTime
    })
    postEvent({
      event: 'done',
      stats: {
        searchId,
        matchCount,
        fileCount: files.size,
        durationMs: Date.now() - startTime,
        cancelled: limitReached,
        ...(timedOut ? { timedOut: true } : {}),
        ...(errorMessage ? { error: errorMessage } : {})
      }
    })
  }

  child.on('close', (code, signal) => finish(code, signal))
  child.on('error', (error) => {
    spawnErrorMsg = error instanceof Error ? error.message : String(error)
    finish(null, null)
  })
}

function cancelSearch(searchId?: string | null): void {
  if (searchId) {
    if (pendingStartIds.has(searchId) || activeProcesses.has(searchId)) {
      userCancelledIds.add(searchId)
    }
  } else {
    for (const id of pendingStartIds) userCancelledIds.add(id)
    for (const id of activeProcesses.keys()) userCancelledIds.add(id)
  }

  const ids = searchId ? [searchId] : [...activeProcesses.keys()]
  for (const id of ids) {
    const child = activeProcesses.get(id)
    if (!child) continue
    terminateRipgrepProcess(child)
    activeProcesses.delete(id)
  }
}

parentPort?.on('message', (request: WorkerRequest) => {
  const response: WorkerResponse = { id: request.id, ok: true }
  try {
    if (request.method === 'start') {
      void startSearch(request.payload.searchId, request.payload.rgPath, request.payload.options)
      response.result = { success: true }
    } else {
      cancelSearch(request.payload.searchId)
      response.result = { success: true }
    }
  } catch (error) {
    response.ok = false
    response.error = String(error)
  }
  parentPort?.postMessage(response)
})
