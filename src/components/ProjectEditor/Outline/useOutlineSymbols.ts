/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { OutlineItem } from './types'
import { parseOutlineSymbolsWithMeta } from './outlineParser'
import { resolveOutlineParseSource } from './outlineParseSource'
import { truncateOutlineSymbols, type OutlineTruncation } from './outlineTruncation'
import {
  findDeepestContainingOutlineItem,
  findNearestOutlineItemForLine,
  resolveOutlineActiveItemAfterReparse,
  shouldAcceptScrollOutlineSync
} from './outlineActiveTracking'
import { perfTrace } from '../../../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../../../utils/perf-trace-names'

const DEBOUNCE_MS = 400

const EMPTY_TRUNCATION: OutlineTruncation = { totalCount: 0, keptCount: 0, truncated: false }

export interface UseOutlineSymbolsOptions {
  editor: import('monaco-editor').editor.IStandaloneCodeEditor | null
  filePath: string | null
  contentPath?: string | null
  content: string
  isVisible: boolean
}

export interface UseOutlineSymbolsResult {
  symbols: OutlineItem[]
  activeItem: OutlineItem | null
  isLoading: boolean
  truncation: OutlineTruncation
}

export function useOutlineSymbols({
  editor,
  filePath,
  contentPath,
  content,
  isVisible,
}: UseOutlineSymbolsOptions): UseOutlineSymbolsResult {
  const [symbols, setSymbols] = useState<OutlineItem[]>([])
  const [activeItem, setActiveItem] = useState<OutlineItem | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [truncation, setTruncation] = useState<OutlineTruncation>(EMPTY_TRUNCATION)

  const tokenRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const symbolsRef = useRef<OutlineItem[]>([])
  const lastFilePathRef = useRef<string | null>(null)
  const lastCursorChangeAtRef = useRef<number>(0)

  // Parse symbols with debounce
  const triggerParse = useCallback(() => {
    if (!isVisible || !filePath) {
      setSymbols([])
      symbolsRef.current = []
      setTruncation(EMPTY_TRUNCATION)
      setIsLoading(false)
      return
    }

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
    }

    // Immediate parse on file switch
    const isFileSwitch = filePath !== lastFilePathRef.current
    lastFilePathRef.current = filePath

    const delay = isFileSwitch ? 0 : DEBOUNCE_MS

    setIsLoading(true)
    const currentToken = ++tokenRef.current

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const model = editor?.getModel() ?? null
      const source = resolveOutlineParseSource({
        filePath,
        contentPath: contentPath ?? filePath,
        content,
        model
      })
      if (!source.ready) {
        if (currentToken !== tokenRef.current) return
        setSymbols([])
        symbolsRef.current = []
        setTruncation(EMPTY_TRUNCATION)
        setIsLoading(true)
        return
      }

      void parseOutlineSymbolsWithMeta(
        source.content,
        filePath,
        source.model as import('monaco-editor').editor.ITextModel | null
      ).then((parsed) => {
        if (currentToken !== tokenRef.current) return
        if (parsed.superseded) return
        const capped = truncateOutlineSymbols(parsed.items)
        const effectiveTotal = Math.max(capped.totalCount, parsed.totalCount ?? capped.totalCount)
        const effectiveTruncated = capped.truncated || Boolean(parsed.truncated)
        if (effectiveTruncated) {
          perfTrace(PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_OUTLINE_TRUNCATED, {
            ph: 'i',
            totalCount: effectiveTotal,
            keptCount: capped.keptCount,
            filePath: filePath.slice(-128)
          })
        }
        setSymbols(capped.items)
        symbolsRef.current = capped.items
        // Preserve identity when values are unchanged: a fresh object per
        // debounced reparse would re-render every truncation consumer on
        // every keystroke settle even though nothing changed.
        setTruncation((previous) =>
          previous.totalCount === effectiveTotal &&
          previous.keptCount === capped.keptCount &&
          previous.truncated === effectiveTruncated
            ? previous
            : { totalCount: effectiveTotal, keptCount: capped.keptCount, truncated: effectiveTruncated }
        )
        setIsLoading(false)
      })
    }, delay)
  }, [isVisible, filePath, contentPath, content, editor])

  // Keep a ref to the latest triggerParse so the model-content listener
  // always calls the current version without needing it as a dependency.
  const triggerParseRef = useRef(triggerParse)
  triggerParseRef.current = triggerParse

  // Trigger parse on content/file/visibility change
  useEffect(() => {
    triggerParse()
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [triggerParse])

  // Re-parse when the editor model content changes (e.g., user deletes a heading).
  // This complements the `content` prop dependency which only updates on file
  // open/switch, not during live editing.
  useEffect(() => {
    if (!editor) return
    const disposable = editor.onDidChangeModelContent(() => {
      triggerParseRef.current()
    })
    return () => disposable.dispose()
  }, [editor])

  useEffect(() => {
    if (!editor) return
    const disposable = editor.onDidChangeModel(() => {
      triggerParseRef.current()
    })
    return () => disposable.dispose()
  }, [editor])

  // Reset on file switch
  useEffect(() => {
    setSymbols([])
    symbolsRef.current = []
    setActiveItem(null)
    setTruncation(EMPTY_TRUNCATION)
    lastCursorChangeAtRef.current = 0
  }, [filePath])

  useEffect(() => {
    if (!isVisible) {
      setActiveItem(null)
    }
  }, [isVisible])

  // Cursor tracking follows explicit editor interaction.
  useEffect(() => {
    if (!editor || !isVisible) return

    const disposable = editor.onDidChangeCursorPosition((e) => {
      lastCursorChangeAtRef.current = performance.now()
      const line = e.position.lineNumber
      const match = findDeepestContainingOutlineItem(symbolsRef.current, line)
      setActiveItem(match)
    })

    // Refresh active item after reparsing: prefer the symbol containing the
    // live cursor so editing/jumping inside a body is not overwritten by the
    // viewport top line, falling back to the top visible symbol otherwise.
    const pos = editor.getPosition()
    const ranges = editor.getVisibleRanges()
    const topLine = ranges.length > 0 ? ranges[0].startLineNumber : null
    const match = resolveOutlineActiveItemAfterReparse({
      items: symbolsRef.current,
      cursorLine: pos?.lineNumber ?? null,
      topVisibleLine: topLine,
      nowMs: performance.now(),
      lastCursorChangeAtMs: lastCursorChangeAtRef.current
    })
    setActiveItem(match)

    return () => disposable.dispose()
  }, [editor, isVisible, symbols])

  // Scroll tracking keeps the outline aligned with the visible code region
  // during user scrolling, while yielding briefly to cursor-driven jumps
  // (e.g. setPosition + revealLineInCenter) so centering the target line does
  // not overwrite the active symbol with whatever sits at the viewport top.
  useEffect(() => {
    if (!editor || !isVisible) return

    const disposable = editor.onDidScrollChange(() => {
      if (
        !shouldAcceptScrollOutlineSync({
          nowMs: performance.now(),
          lastCursorChangeAtMs: lastCursorChangeAtRef.current
        })
      ) {
        return
      }
      const ranges = editor.getVisibleRanges()
      if (ranges.length === 0) return
      const topLine = ranges[0].startLineNumber
      const match = findNearestOutlineItemForLine(symbolsRef.current, topLine)
      setActiveItem(match)
    })

    return () => disposable.dispose()
  }, [editor, isVisible, symbols])

  return { symbols, activeItem, isLoading, truncation }
}
