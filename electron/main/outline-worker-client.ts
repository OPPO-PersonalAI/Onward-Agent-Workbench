/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  resolveTreeSitterLanguage,
  type OutlineSymbolNode,
  type TreeSitterOutlineLanguage
} from '../shared/outline-tree-sitter-walker'
import type { OutlineParseWorkerPayload, OutlineParseWorkerResult } from './outline-worker-entry'
import {
  performanceTrace,
  isPerfTraceWorkerEvent,
  replayPerfTraceWorkerEvent,
  WORKER_TID
} from './performance-trace'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'

type WorkerRequest = {
  id: number
  method: 'parse'
  payload: OutlineParseWorkerPayload
}

type WorkerResponse = {
  id: number
  ok: boolean
  result?: OutlineParseWorkerResult
  error?: string
}

export interface OutlineParseIpcResult {
  supported: boolean
  language: TreeSitterOutlineLanguage | null
  items: OutlineSymbolNode[]
  totalCount: number
  keptCount: number
  truncated: boolean
  superseded?: boolean
  durationMs?: number
  error?: string
}

type PendingRequest = {
  resolve: (value: OutlineParseIpcResult) => void
  timer: ReturnType<typeof setTimeout>
  language: TreeSitterOutlineLanguage
  requestKey: string | null
  startedAt: number
}

const WORKER_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_SUPERSEDE_KEY = 'project-editor-outline'

class OutlineWorkerClient {
  private worker: Worker | null = null
  private disposed = false
  private nextRequestId = 1
  private pending = new Map<number, PendingRequest>()
  private latestByKey = new Map<string, number>()

  parseSymbols(options: {
    filePath: string
    content: string
    language?: TreeSitterOutlineLanguage | null
    requestKey?: string | null
    maxSymbols?: number
  }): Promise<OutlineParseIpcResult> {
    const language = options.language ?? resolveTreeSitterLanguage(options.filePath)
    if (!language) {
      return Promise.resolve({
        supported: false,
        language: null,
        items: [],
        totalCount: 0,
        keptCount: 0,
        truncated: false
      })
    }

    if (this.disposed) {
      return Promise.resolve({
        supported: true,
        language,
        items: [],
        totalCount: 0,
        keptCount: 0,
        truncated: false,
        error: 'Outline worker disposed'
      })
    }

    const requestKey = options.requestKey === undefined ? DEFAULT_SUPERSEDE_KEY : options.requestKey
    const id = this.nextRequestId++

    // Supersede any older in-flight parse for the same view key so rapid typing
    // or quick file switches never resolve stale symbols out of order.
    if (requestKey !== null) {
      const prevId = this.latestByKey.get(requestKey)
      if (prevId !== undefined) {
        const prev = this.pending.get(prevId)
        if (prev) {
          clearTimeout(prev.timer)
          this.pending.delete(prevId)
          prev.resolve({
            supported: true,
            language: prev.language,
            items: [],
            totalCount: 0,
            keptCount: 0,
            truncated: false,
            superseded: true
          })
        }
      }
      this.latestByKey.set(requestKey, id)
    }

    let worker: Worker
    try {
      worker = this.ensureWorker()
    } catch (error) {
      if (requestKey !== null && this.latestByKey.get(requestKey) === id) {
        this.latestByKey.delete(requestKey)
      }
      const message = error instanceof Error ? error.message : String(error)
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_OUTLINE_ERROR, {
        reason: 'spawn-failed',
        error: message.slice(0, 256)
      })
      return Promise.resolve({
        supported: true,
        language,
        items: [],
        totalCount: 0,
        keptCount: 0,
        truncated: false,
        error: message
      })
    }

    const startedAt = Date.now()
    return new Promise<OutlineParseIpcResult>((resolveResult) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (requestKey !== null && this.latestByKey.get(requestKey) === id) {
          this.latestByKey.delete(requestKey)
        }
        performanceTrace.record(PERF_TRACE_EVENT.WORKER_OUTLINE_ERROR, {
          reason: 'timeout',
          lang: language,
          elapsedMs: Date.now() - startedAt
        })
        resolveResult({
          supported: true,
          language,
          items: [],
          totalCount: 0,
          keptCount: 0,
          truncated: false,
          error: `Outline worker request timed out (${WORKER_REQUEST_TIMEOUT_MS}ms)`
        })
      }, WORKER_REQUEST_TIMEOUT_MS)

      this.pending.set(id, {
        resolve: resolveResult,
        timer,
        language,
        requestKey,
        startedAt
      })

      const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : null
      const message: WorkerRequest = {
        id,
        method: 'parse',
        payload: {
          filePath: options.filePath,
          content: options.content,
          language,
          resourcesPath,
          maxSymbols: options.maxSymbols
        }
      }
      worker.postMessage(message)
    })
  }

  dispose(): void {
    this.disposed = true
    this.latestByKey.clear()
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.resolve({
        supported: true,
        language: pending.language,
        items: [],
        totalCount: 0,
        keptCount: 0,
        truncated: false,
        error: 'Outline worker disposed'
      })
      this.pending.delete(id)
    }
    if (this.worker) {
      this.worker.terminate().catch(() => {})
      this.worker = null
    }
  }

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('Outline worker client disposed (quit in progress)')
    if (this.worker) return this.worker
    const workerPath = join(__dirname, 'outline-worker-entry.js')
    const worker = new Worker(workerPath)
    this.worker = worker

    worker.on('message', (message: WorkerResponse | unknown) => {
      if (isPerfTraceWorkerEvent(message)) {
        replayPerfTraceWorkerEvent(message, {
          tid: WORKER_TID.OUTLINE,
          threadName: 'outline-worker'
        })
        return
      }
      this.handleMessage(message as WorkerResponse)
    })

    worker.on('error', (error) => {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_OUTLINE_ERROR, {
        reason: 'worker-error',
        error: String(error).slice(0, 256)
      })
    })

    worker.on('exit', (code) => {
      performanceTrace.record(PERF_TRACE_EVENT.WORKER_OUTLINE_EXIT, {
        code,
        pending: this.pending.size
      })
      if (this.worker === worker) {
        this.worker = null
      }
      this.failAllPending(`Outline worker exited with code ${code}`)
    })

    return worker
  }

  private handleMessage(message: WorkerResponse): void {
    const pending = this.pending.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (pending.requestKey !== null && this.latestByKey.get(pending.requestKey) === message.id) {
      this.latestByKey.delete(pending.requestKey)
    }

    if (message.ok && message.result) {
      pending.resolve(message.result)
      return
    }

    const errMsg = message.error || 'Outline worker parse failed'
    performanceTrace.record(PERF_TRACE_EVENT.WORKER_OUTLINE_ERROR, {
      reason: 'parse-error',
      lang: pending.language,
      error: errMsg.slice(0, 256)
    })
    pending.resolve({
      supported: true,
      language: pending.language,
      items: [],
      totalCount: 0,
      keptCount: 0,
      truncated: false,
      error: errMsg
    })
  }

  private failAllPending(error: string): void {
    this.latestByKey.clear()
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.resolve({
        supported: true,
        language: pending.language,
        items: [],
        totalCount: 0,
        keptCount: 0,
        truncated: false,
        error
      })
      this.pending.delete(id)
    }
  }
}

export const outlineWorkerClient = new OutlineWorkerClient()
