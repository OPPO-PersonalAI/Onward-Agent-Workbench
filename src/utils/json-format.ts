/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  format as formatJsoncEdits,
  printParseErrorCode,
  visit as visitJsonc,
  type Edit,
  type FormattingOptions,
  type ParseError,
  type ParseOptions
} from 'jsonc-parser'

export type JsonFileKind = 'json' | 'jsonc' | 'jsonl'

export type JsonFormatErrorCode =
  | 'empty'
  | 'syntax-error'
  | 'too-large'
  | 'timeout'
  | 'worker-error'

export type JsonFormatSizeClass = 'ok' | 'too-large'

export interface JsonMinifiedDetection {
  isMinified: boolean
  reason: 'single-line' | 'dense-line' | 'compact-jsonl' | 'already-formatted' | 'too-short' | 'low-structure'
  lineCount: number
  nonEmptyLineCount: number
  maxLineLength: number
  maxStructuralTokensPerLine: number
  totalStructuralTokens: number
}

export interface JsonFormatOptions {
  kind: JsonFileKind
  tabSize?: number
  insertSpaces?: boolean
  eol?: '\n' | '\r\n'
  maxBytes?: number
}

export interface JsonFormatSuccess {
  ok: true
  kind: JsonFileKind
  formatted: string
  eol: '\n' | '\r\n'
  inputBytes: number
  outputBytes: number
  lineCount: number
  changed: boolean
}

export interface JsonFormatFailure {
  ok: false
  kind: JsonFileKind
  errorCode: JsonFormatErrorCode
  errorDetail?: string
  errorLine?: number
  errorColumn?: number
  errorOffset?: number
  inputBytes: number
  maxBytes?: number
}

export type JsonFormatResult = JsonFormatSuccess | JsonFormatFailure

export interface JsonShortcutEventLike {
  key?: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export const JSON_FORMAT_DEFAULT_TAB_SIZE = 2
export const JSON_FORMAT_WORKER_MAX_BYTES = 10 * 1024 * 1024
export const JSON_FORMAT_WORKER_TIMEOUT_MS = 5000
export const JSON_MINIFIED_SCAN_LIMIT_CHARS = 64 * 1024
export const JSON_MINIFIED_MIN_CHARS = 60
export const JSON_MINIFIED_SINGLE_LINE_MAX_NON_EMPTY_LINES = 2
export const JSON_MINIFIED_SINGLE_LINE_MIN_TOKENS = 8
export const JSON_MINIFIED_DENSE_LINE_MIN_TOKENS = 20
export const JSON_MINIFIED_JSONL_MIN_TOKENS = 8
export const JSON_MINIFIED_JSONL_MIN_LINE_CHARS = 60
export const JSON_FORMATTED_VIRTUAL_PATH_PREFIX = '/__onward_json_formatted__/'

const JSON_STRICT_EXTENSIONS = new Set(['json', 'geojson', 'ipynb'])
const JSONC_EXTENSIONS = new Set(['jsonc'])
const JSONL_EXTENSIONS = new Set(['jsonl', 'ndjson'])
const MONACO_JSON_HIGHLIGHT_EXTENSIONS = new Set([
  'json',
  'jsonc',
  'json5',
  'jsonl',
  'ndjson',
  'geojson',
  'ipynb'
])

export function getJsonFileExtension(filePath: string | null | undefined): string {
  if (!filePath) return ''
  const normalized = filePath.replace(/\\/g, '/')
  const baseName = normalized.split('/').pop() ?? ''
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) return ''
  return baseName.slice(dotIndex + 1).toLowerCase()
}

export function resolveJsonFileKind(filePath: string | null | undefined): JsonFileKind | null {
  const ext = getJsonFileExtension(filePath)
  if (!ext) return null
  if (JSON_STRICT_EXTENSIONS.has(ext)) return 'json'
  if (JSONC_EXTENSIONS.has(ext)) return 'jsonc'
  if (JSONL_EXTENSIONS.has(ext)) return 'jsonl'
  return null
}

export function isJsonFormatSupportedPath(filePath: string | null | undefined): boolean {
  return resolveJsonFileKind(filePath) !== null
}

export function isMonacoJsonLanguagePath(filePath: string | null | undefined): boolean {
  return MONACO_JSON_HIGHLIGHT_EXTENSIONS.has(getJsonFileExtension(filePath))
}

/**
 * JSON Lines (.jsonl / .ndjson) requires one JSON value per physical line.
 * Writing pretty-printed multi-line JSON back into a .jsonl file would break
 * line-delimited consumers, so in-place apply is only allowed for json/jsonc.
 */
export function canApplyFormattedJsonToFile(kind: JsonFileKind | null): boolean {
  return kind === 'json' || kind === 'jsonc'
}

/**
 * Compute UTF-8 byte length without allocating a full Uint8Array copy.
 */
export function measureUtf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i += 1
          continue
        }
      }
      bytes += 3
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function classifyJsonFormatSize(
  byteLength: number,
  maxBytes: number = JSON_FORMAT_WORKER_MAX_BYTES
): JsonFormatSizeClass {
  if (!Number.isFinite(byteLength) || byteLength < 0) return 'ok'
  return byteLength > maxBytes ? 'too-large' : 'ok'
}

export function detectLineEnding(text: string): '\n' | '\r\n' {
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        return '\r\n'
      }
      return '\n'
    }
    if (ch === 10) {
      return '\n'
    }
  }
  return '\n'
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 13) {
      lines += 1
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i += 1
      }
    } else if (ch === 10) {
      lines += 1
    }
  }
  return lines
}

/**
 * Convert a 0-based UTF-16 character offset into 1-based line and column.
 * Handles LF (\n), CRLF (\r\n), and standalone CR (\r).
 */
export function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length))
  let line = 1
  let column = 1
  for (let i = 0; i < clamped; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 13) {
      line += 1
      column = 1
      if (i + 1 < clamped && text.charCodeAt(i + 1) === 10) {
        i += 1
      }
    } else if (ch === 10) {
      line += 1
      column = 1
    } else {
      column += 1
    }
  }
  return { line, column }
}

/**
 * Bounded O(1)-capped scan that detects minified or unformatted JSON without
 * false-positiving on formatted files containing long string values.
 */
export function detectMinifiedJson(text: string, kind: JsonFileKind): JsonMinifiedDetection {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const trimmed = stripped.trim()
  if (trimmed.length < JSON_MINIFIED_MIN_CHARS) {
    const lineCount = countTextLines(trimmed)
    return {
      isMinified: false,
      reason: 'too-short',
      lineCount,
      nonEmptyLineCount: trimmed.length > 0 ? lineCount : 0,
      maxLineLength: trimmed.length,
      maxStructuralTokensPerLine: 0,
      totalStructuralTokens: 0
    }
  }

  const sample = trimmed.length > JSON_MINIFIED_SCAN_LIMIT_CHARS
    ? trimmed.slice(0, JSON_MINIFIED_SCAN_LIMIT_CHARS)
    : trimmed

  let inString = false
  let escaped = false
  let inLineComment = false
  let inBlockComment = false
  let lineCount = 1
  let nonEmptyLineCount = 0
  let currentLineLength = 0
  let currentLineHasNonSpace = false
  let currentLineTokens = 0
  let maxLineLength = 0
  let maxStructuralTokensPerLine = 0
  let totalStructuralTokens = 0

  const finalizeLine = () => {
    if (currentLineHasNonSpace) {
      nonEmptyLineCount += 1
    }
    if (currentLineLength > maxLineLength) {
      maxLineLength = currentLineLength
    }
    if (currentLineTokens > maxStructuralTokensPerLine) {
      maxStructuralTokensPerLine = currentLineTokens
    }
    currentLineLength = 0
    currentLineHasNonSpace = false
    currentLineTokens = 0
  }

  const allowComments = kind === 'jsonc'

  for (let i = 0; i < sample.length; i++) {
    const ch = sample.charCodeAt(i)

    if (ch === 13 || ch === 10) {
      finalizeLine()
      lineCount += 1
      inLineComment = false
      if (ch === 13 && i + 1 < sample.length && sample.charCodeAt(i + 1) === 10) {
        i += 1
      }
      continue
    }

    currentLineLength += 1
    if (ch !== 32 && ch !== 9) {
      currentLineHasNonSpace = true
    }

    if (inLineComment) continue

    if (inBlockComment) {
      if (ch === 42 && i + 1 < sample.length && sample.charCodeAt(i + 1) === 47) {
        inBlockComment = false
        currentLineLength += 1
        i += 1
      }
      continue
    }

    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === 92) {
        escaped = true
      } else if (ch === 34) {
        inString = false
      }
      continue
    }

    if (ch === 34) {
      inString = true
      continue
    }

    if (allowComments && ch === 47 && i + 1 < sample.length) {
      const next = sample.charCodeAt(i + 1)
      if (next === 47) {
        inLineComment = true
        currentLineLength += 1
        i += 1
        continue
      }
      if (next === 42) {
        inBlockComment = true
        currentLineLength += 1
        i += 1
        continue
      }
    }

    // Structural JSON punctuation outside strings & comments: { } [ ] : ,
    if (
      ch === 123 ||
      ch === 125 ||
      ch === 91 ||
      ch === 93 ||
      ch === 58 ||
      ch === 44
    ) {
      currentLineTokens += 1
      totalStructuralTokens += 1
    }
  }
  finalizeLine()

  if (totalStructuralTokens < 4) {
    return {
      isMinified: false,
      reason: 'low-structure',
      lineCount,
      nonEmptyLineCount,
      maxLineLength,
      maxStructuralTokensPerLine,
      totalStructuralTokens
    }
  }

  if (kind === 'jsonl') {
    const compactJsonl =
      maxStructuralTokensPerLine >= JSON_MINIFIED_JSONL_MIN_TOKENS &&
      maxLineLength >= JSON_MINIFIED_JSONL_MIN_LINE_CHARS
    return {
      isMinified: compactJsonl,
      reason: compactJsonl ? 'compact-jsonl' : 'already-formatted',
      lineCount,
      nonEmptyLineCount,
      maxLineLength,
      maxStructuralTokensPerLine,
      totalStructuralTokens
    }
  }

  if (
    nonEmptyLineCount <= JSON_MINIFIED_SINGLE_LINE_MAX_NON_EMPTY_LINES &&
    maxStructuralTokensPerLine >= JSON_MINIFIED_SINGLE_LINE_MIN_TOKENS
  ) {
    return {
      isMinified: true,
      reason: 'single-line',
      lineCount,
      nonEmptyLineCount,
      maxLineLength,
      maxStructuralTokensPerLine,
      totalStructuralTokens
    }
  }

  if (maxStructuralTokensPerLine >= JSON_MINIFIED_DENSE_LINE_MIN_TOKENS) {
    return {
      isMinified: true,
      reason: 'dense-line',
      lineCount,
      nonEmptyLineCount,
      maxLineLength,
      maxStructuralTokensPerLine,
      totalStructuralTokens
    }
  }

  return {
    isMinified: false,
    reason: 'already-formatted',
    lineCount,
    nonEmptyLineCount,
    maxLineLength,
    maxStructuralTokensPerLine,
    totalStructuralTokens
  }
}

/**
 * Linear O(N + E) edit applier replacing `jsonc-parser`'s `applyEdits`
 * (which slices the entire string on every edit — O(E * N), ~120s on a 2 MB
 * minified JSON file with 400k edits vs ~30ms here).
 */
export function applyEditsLinear(text: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return text

  let ordered: readonly Edit[] = edits
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].offset < edits[i - 1].offset) {
      ordered = [...edits].sort((a, b) => a.offset - b.offset)
      break
    }
  }

  const parts: string[] = []
  let cursor = 0
  for (let i = 0; i < ordered.length; i++) {
    const edit = ordered[i]
    if (edit.offset > cursor) {
      parts.push(text.slice(cursor, edit.offset))
    }
    if (edit.content.length > 0) {
      parts.push(edit.content)
    }
    const nextCursor = edit.offset + edit.length
    if (nextCursor > cursor) {
      cursor = nextCursor
    }
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor))
  }
  return parts.join('')
}

function validateJsoncDocument(text: string, parseOptions: ParseOptions): ParseError | null {
  let firstError: ParseError | null = null
  visitJsonc(
    text,
    {
      onError(error, offset, length) {
        if (!firstError) {
          firstError = { error, offset, length }
        }
      }
    },
    parseOptions
  )
  return firstError
}

function formatSingleDocument(
  body: string,
  kind: 'json' | 'jsonc',
  formattingOptions: FormattingOptions,
  inputBytes: number
): JsonFormatSuccess | JsonFormatFailure {
  const parseOptions: ParseOptions = {
    disallowComments: kind === 'json',
    allowTrailingComma: kind === 'jsonc',
    allowEmptyContent: false
  }
  const firstError = validateJsoncDocument(body, parseOptions)
  if (firstError) {
    const pos = offsetToLineColumn(body, firstError.offset)
    return {
      ok: false,
      kind,
      errorCode: 'syntax-error',
      errorDetail: printParseErrorCode(firstError.error),
      errorLine: pos.line,
      errorColumn: pos.column,
      errorOffset: firstError.offset,
      inputBytes
    }
  }

  const edits = formatJsoncEdits(body, undefined, formattingOptions)
  const formatted = applyEditsLinear(body, edits)
  const eol: '\n' | '\r\n' = formattingOptions.eol === '\r\n' ? '\r\n' : '\n'
  return {
    ok: true,
    kind,
    formatted,
    eol,
    inputBytes,
    outputBytes: measureUtf8ByteLength(formatted),
    lineCount: countTextLines(formatted),
    changed: formatted !== body
  }
}

function formatJsonLinesDocument(
  body: string,
  formattingOptions: FormattingOptions,
  inputBytes: number
): JsonFormatSuccess | JsonFormatFailure {
  const eol: '\n' | '\r\n' = formattingOptions.eol === '\r\n' ? '\r\n' : '\n'
  const rawLines = body.split(/\r\n|\n|\r/)
  const formattedRecords: string[] = []
  const parseOptions: ParseOptions = {
    disallowComments: true,
    allowTrailingComma: false,
    allowEmptyContent: false
  }
  const recordFormattingOptions: FormattingOptions = {
    tabSize: formattingOptions.tabSize,
    insertSpaces: formattingOptions.insertSpaces,
    eol,
    keepLines: false,
    insertFinalNewline: false
  }

  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawLine = rawLines[idx]
    if (rawLine.trim().length === 0) continue

    const firstError = validateJsoncDocument(rawLine, parseOptions)
    if (firstError) {
      return {
        ok: false,
        kind: 'jsonl',
        errorCode: 'syntax-error',
        errorDetail: printParseErrorCode(firstError.error),
        errorLine: idx + 1,
        errorColumn: firstError.offset + 1,
        errorOffset: firstError.offset,
        inputBytes
      }
    }

    const edits = formatJsoncEdits(rawLine, undefined, recordFormattingOptions)
    formattedRecords.push(applyEditsLinear(rawLine, edits))
  }

  if (formattedRecords.length === 0) {
    return {
      ok: false,
      kind: 'jsonl',
      errorCode: 'empty',
      inputBytes
    }
  }

  const hasTrailingNewline = body.endsWith('\n') || body.endsWith('\r')
  const joined = formattedRecords.join(`${eol}${eol}`) + (hasTrailingNewline ? eol : '')
  return {
    ok: true,
    kind: 'jsonl',
    formatted: joined,
    eol,
    inputBytes,
    outputBytes: measureUtf8ByteLength(joined),
    lineCount: countTextLines(joined),
    changed: joined !== body
  }
}

export function formatJsonContent(text: string, options: JsonFormatOptions): JsonFormatResult {
  const { kind } = options
  const maxBytes = options.maxBytes ?? JSON_FORMAT_WORKER_MAX_BYTES
  const inputBytes = measureUtf8ByteLength(text)

  if (classifyJsonFormatSize(inputBytes, maxBytes) === 'too-large') {
    return {
      ok: false,
      kind,
      errorCode: 'too-large',
      inputBytes,
      maxBytes
    }
  }

  const hasBom = text.charCodeAt(0) === 0xfeff
  const body = hasBom ? text.slice(1) : text
  if (body.trim().length === 0) {
    return {
      ok: false,
      kind,
      errorCode: 'empty',
      inputBytes
    }
  }

  const tabSize = options.tabSize ?? JSON_FORMAT_DEFAULT_TAB_SIZE
  const insertSpaces = options.insertSpaces ?? true
  const eol = options.eol ?? detectLineEnding(body)
  const insertFinalNewline = body.endsWith('\n') || body.endsWith('\r')
  const formattingOptions: FormattingOptions = {
    tabSize,
    insertSpaces,
    eol,
    keepLines: false,
    insertFinalNewline
  }

  const result = kind === 'jsonl'
    ? formatJsonLinesDocument(body, formattingOptions, inputBytes)
    : formatSingleDocument(body, kind, formattingOptions, inputBytes)

  if (!result.ok) {
    return result
  }

  const finalFormatted = hasBom ? `\uFEFF${result.formatted}` : result.formatted
  return {
    ...result,
    formatted: finalFormatted,
    outputBytes: hasBom ? result.outputBytes + 3 : result.outputBytes,
    changed: finalFormatted !== text
  }
}

/**
 * Build a distinct virtual Monaco model path for read-only Formatted View.
 * Keeping the original relative path suffix intact ensures Outline's
 * `doesModelUriMatchFilePath(model, activeFilePath)` matches automatically
 * without colliding with the editable raw buffer's model URI.
 */
export function buildFormattedJsonEditorPath(editorPath: string | undefined): string | undefined {
  if (!editorPath) return undefined
  const normalized = editorPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized) return undefined
  return `${JSON_FORMATTED_VIRTUAL_PATH_PREFIX}${normalized}`
}

/**
 * Cross-platform shortcut predicate for JSON Formatted View toggle:
 * Shift+Option+F (macOS, where Option+Shift+F produces a composed `key` like 'Ï'
 * so physical `code === 'KeyF'` is authoritative) / Shift+Alt+F (Windows/Linux).
 */
export function isJsonFormatShortcut(event: JsonShortcutEventLike): boolean {
  if (!event.shiftKey || !event.altKey) return false
  if (event.metaKey || event.ctrlKey) return false
  if (event.code === 'KeyF') return true
  return (event.key ?? '').toLowerCase() === 'f'
}

/**
 * Pure toggle transition: if Formatted View is already active OR an async
 * worker format is currently in flight, toggling cancels / returns to raw view
 * rather than launching a duplicate overlapping format job.
 */
export function decideJsonFormatToggleAction(
  isFormattedView: boolean,
  isFormatting: boolean
): 'enter' | 'exit' {
  return isFormattedView || isFormatting ? 'exit' : 'enter'
}
