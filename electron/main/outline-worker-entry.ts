/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { parentPort } from 'node:worker_threads'
import { Parser, Language } from 'web-tree-sitter'
import {
  extractTreeSitterOutline,
  resolveTreeSitterLanguage,
  TREE_SITTER_OUTLINE_MAX_LINES,
  TREE_SITTER_OUTLINE_SYMBOL_CAP,
  type OutlineSymbolNode,
  type SyntaxNodeLike,
  type TreeSitterOutlineLanguage
} from '../shared/outline-tree-sitter-walker'
import {
  resolveTreeSitterCoreWasmPath,
  resolveTreeSitterGrammarWasmPath
} from './outline-wasm-resolver'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'

type TracePayload = Record<string, unknown>

function postTrace(name: string, data?: TracePayload): void {
  parentPort?.postMessage({ event: 'trace', name, data: data ?? {} })
}

export interface OutlineParseWorkerPayload {
  filePath: string
  content: string
  language?: TreeSitterOutlineLanguage | null
  resourcesPath?: string | null
  maxSymbols?: number
}

export interface OutlineParseWorkerResult {
  supported: boolean
  language: TreeSitterOutlineLanguage | null
  items: OutlineSymbolNode[]
  totalCount: number
  keptCount: number
  truncated: boolean
  durationMs: number
}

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

let parserInitPromise: Promise<void> | null = null
const languageCache = new Map<TreeSitterOutlineLanguage, Promise<Language>>()
const parserByLanguage = new Map<TreeSitterOutlineLanguage, Parser>()

function countLinesUpToLimit(content: string, limit: number): { count: number; exceeded: boolean } {
  let count = 1
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i)
    if (ch === 10) {
      count += 1
      if (count > limit) return { count, exceeded: true }
    } else if (ch === 13) {
      count += 1
      if (i + 1 < content.length && content.charCodeAt(i + 1) === 10) {
        i += 1
      }
      if (count > limit) return { count, exceeded: true }
    }
  }
  return { count, exceeded: false }
}

async function ensureParserInitialized(resourcesPath?: string | null): Promise<void> {
  if (!parserInitPromise) {
    parserInitPromise = (async () => {
      const coreWasmPath = resolveTreeSitterCoreWasmPath({ resourcesPath })
      await Parser.init({
        locateFile: () => coreWasmPath
      })
    })().catch((err) => {
      parserInitPromise = null
      throw err
    })
  }
  await parserInitPromise
}

async function getParserForLanguage(
  lang: TreeSitterOutlineLanguage,
  resourcesPath?: string | null
): Promise<Parser> {
  const cachedParser = parserByLanguage.get(lang)
  if (cachedParser) return cachedParser

  await ensureParserInitialized(resourcesPath)

  let loadPromise = languageCache.get(lang)
  if (!loadPromise) {
    loadPromise = (async () => {
      const startedAt = performance.now()
      const wasmPath = resolveTreeSitterGrammarWasmPath(lang, { resourcesPath })
      const loaded = await Language.load(wasmPath)
      postTrace(PERF_TRACE_EVENT.WORKER_OUTLINE_GRAMMAR_LOAD, {
        lang,
        durationMs: +(performance.now() - startedAt).toFixed(1)
      })
      return loaded
    })().catch((err) => {
      languageCache.delete(lang)
      throw err
    })
    languageCache.set(lang, loadPromise)
  }

  const language = await loadPromise
  const parser = new Parser()
  parser.setLanguage(language)
  parserByLanguage.set(lang, parser)
  return parser
}

async function handleParse(payload: OutlineParseWorkerPayload): Promise<OutlineParseWorkerResult> {
  const startedAt = performance.now()
  const lang = payload.language ?? resolveTreeSitterLanguage(payload.filePath)
  if (!lang) {
    return {
      supported: false,
      language: null,
      items: [],
      totalCount: 0,
      keptCount: 0,
      truncated: false,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    }
  }

  const content = typeof payload.content === 'string' ? payload.content : ''
  if (!content.trim()) {
    return {
      supported: true,
      language: lang,
      items: [],
      totalCount: 0,
      keptCount: 0,
      truncated: false,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    }
  }

  const lineInfo = countLinesUpToLimit(content, TREE_SITTER_OUTLINE_MAX_LINES)
  if (lineInfo.exceeded) {
    return {
      supported: true,
      language: lang,
      items: [],
      totalCount: 0,
      keptCount: 0,
      truncated: false,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    }
  }

  const parser = await getParserForLanguage(lang, payload.resourcesPath)
  const tree = parser.parse(content)
  if (!tree) {
    return {
      supported: true,
      language: lang,
      items: [],
      totalCount: 0,
      keptCount: 0,
      truncated: false,
      durationMs: +(performance.now() - startedAt).toFixed(1)
    }
  }

  try {
    const extracted = extractTreeSitterOutline(
      tree.rootNode as unknown as SyntaxNodeLike,
      lang,
      { maxSymbols: payload.maxSymbols ?? TREE_SITTER_OUTLINE_SYMBOL_CAP }
    )
    const durationMs = +(performance.now() - startedAt).toFixed(1)
    postTrace(PERF_TRACE_EVENT.WORKER_OUTLINE_PARSE, {
      lang,
      lineCount: lineInfo.count,
      symbolCount: extracted.keptCount,
      totalCount: extracted.totalCount,
      truncated: extracted.truncated,
      durationMs
    })
    return {
      supported: true,
      language: lang,
      items: extracted.items,
      totalCount: extracted.totalCount,
      keptCount: extracted.keptCount,
      truncated: extracted.truncated,
      durationMs
    }
  } finally {
    tree.delete()
  }
}

parentPort?.on('message', (request: WorkerRequest) => {
  if (!request || typeof request.id !== 'number') return
  if (request.method !== 'parse') {
    const response: WorkerResponse = {
      id: request.id,
      ok: false,
      error: `Unknown outline worker method: ${String((request as { method?: unknown }).method)}`
    }
    parentPort?.postMessage(response)
    return
  }

  void handleParse(request.payload)
    .then((result) => {
      const response: WorkerResponse = { id: request.id, ok: true, result }
      parentPort?.postMessage(response)
    })
    .catch((error) => {
      const response: WorkerResponse = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
      parentPort?.postMessage(response)
    })
})
