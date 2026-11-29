/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference lib="webworker" />
import {
  formatJsonContent,
  type JsonFileKind,
  type JsonFormatErrorCode
} from '../utils/json-format'

export interface JsonFormatWorkerRequest {
  id: number
  text: string
  kind: JsonFileKind
  tabSize?: number
}

export type JsonFormatWorkerResponse =
  | {
      id: number
      ok: true
      kind: JsonFileKind
      formatted: string
      eol: '\n' | '\r\n'
      inputBytes: number
      outputBytes: number
      lineCount: number
      changed: boolean
      durationMs: number
    }
  | {
      id: number
      ok: false
      kind: JsonFileKind
      errorCode: JsonFormatErrorCode
      errorDetail?: string
      errorLine?: number
      errorColumn?: number
      inputBytes: number
      maxBytes?: number
      durationMs: number
    }

self.onmessage = (event: MessageEvent<JsonFormatWorkerRequest>) => {
  const payload = event.data
  if (!payload || typeof payload.id !== 'number') return
  const startedAt = performance.now()

  try {
    const result = formatJsonContent(payload.text, {
      kind: payload.kind,
      tabSize: payload.tabSize
    })
    const durationMs = performance.now() - startedAt
    if (result.ok) {
      const response: JsonFormatWorkerResponse = {
        id: payload.id,
        ok: true,
        kind: result.kind,
        formatted: result.formatted,
        eol: result.eol,
        inputBytes: result.inputBytes,
        outputBytes: result.outputBytes,
        lineCount: result.lineCount,
        changed: result.changed,
        durationMs
      }
      self.postMessage(response)
      return
    }

    const response: JsonFormatWorkerResponse = {
      id: payload.id,
      ok: false,
      kind: result.kind,
      errorCode: result.errorCode,
      errorDetail: result.errorDetail,
      errorLine: result.errorLine,
      errorColumn: result.errorColumn,
      inputBytes: result.inputBytes,
      maxBytes: result.maxBytes,
      durationMs
    }
    self.postMessage(response)
  } catch (error) {
    const response: JsonFormatWorkerResponse = {
      id: payload.id,
      ok: false,
      kind: payload.kind,
      errorCode: 'worker-error',
      errorDetail: error instanceof Error ? error.message : String(error),
      inputBytes: payload.text.length,
      durationMs: performance.now() - startedAt
    }
    self.postMessage(response)
  }
}
