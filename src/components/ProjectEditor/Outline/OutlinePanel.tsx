/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../../../i18n/useI18n'
import { trackFeatureUse } from '../../../telemetry/track-feature-use'
import type { OutlineFilterCategory, OutlineItem, OutlineSortMode } from './types'
import { OutlineSymbolKind } from './types'
import { countSymbols } from './outlineParser'
import {
  OUTLINE_FILTER_CATEGORIES,
  collectExpandableOutlineKeys,
  filterAndSortOutlineItems,
  hasCodeOutlineSymbols,
  nextOutlineSortMode
} from './outlineFilterSort'
import { alignElementCenter } from '../utils/scrollCenter'
import type { OutlineTruncation } from './outlineTruncation'
import {
  OUTLINE_BASE_PADDING_LEFT,
  OUTLINE_VIRTUALIZE_THRESHOLD,
  buildOutlineRowLayout,
  centerScrollTopForVariableIndex,
  computeOutlineIndentPx,
  computeVariableOutlineWindow,
  estimateOutlineRowHeight,
  flattenVisibleOutline,
  outlineItemKey,
  type OutlineRowLayout
} from './outlineVirtualization'
import { perfTrace } from '../../../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../../../utils/perf-trace-names'
import './OutlinePanel.css'

export type OutlineTarget = 'editor' | 'preview'

interface OutlinePanelProps {
  symbols: OutlineItem[]
  activeItem: OutlineItem | null
  isLoading: boolean
  filePath: string | null
  editor: import('monaco-editor').editor.IStandaloneCodeEditor | null
  isMarkdown?: boolean
  previewRef?: React.RefObject<HTMLDivElement | null>
  outlineTarget?: OutlineTarget
  isEditorVisible?: boolean
  isPreviewVisible?: boolean
  onOutlineTargetChange?: (target: OutlineTarget) => void
  previewActiveSlug?: string | null
  onScrollCapture?: (scrollTop: number) => void
  initialScrollTop?: number
  /** Override for non-text readers (PDF / EPUB). When set, takes precedence
   * over the default editor cursor jump for items that carry a `target`. */
  onItemNavigate?: (item: OutlineItem) => void
  /** Parse-time cap info; when truncated, the header shows a kept/total hint. */
  truncation?: OutlineTruncation
}

const FILTER_THRESHOLD = 8
// Brief window after the outline's own scroll restoration during which we
// don't re-center, so the restored scroll position is visible for a beat
// before any active-item update smooth-scrolls away from it.
const INITIAL_SCROLL_ACTIVE_REVEAL_SUPPRESS_MS = 500
const USER_SCROLL_PAUSE_MS = 3000
const PROGRAMMATIC_SCROLL_SETTLE_MS = 1000

function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/&[^;]+;/g, '')
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function getIconInfo(kind: OutlineSymbolKind): { label: string; className: string } {
  switch (kind) {
    case OutlineSymbolKind.Class:
      return { label: 'C', className: 'kind-class' }
    case OutlineSymbolKind.Interface:
      return { label: 'I', className: 'kind-interface' }
    case OutlineSymbolKind.Function:
      return { label: 'ƒ', className: 'kind-function' }
    case OutlineSymbolKind.Method:
      return { label: 'm', className: 'kind-method' }
    case OutlineSymbolKind.Constructor:
      return { label: 'c', className: 'kind-constructor' }
    case OutlineSymbolKind.Operator:
      return { label: '±', className: 'kind-operator' }
    case OutlineSymbolKind.Variable:
      return { label: 'v', className: 'kind-variable' }
    case OutlineSymbolKind.Property:
      return { label: 'p', className: 'kind-property' }
    case OutlineSymbolKind.Field:
      return { label: 'F', className: 'kind-field' }
    case OutlineSymbolKind.Constant:
      return { label: 'K', className: 'kind-constant' }
    case OutlineSymbolKind.Enum:
      return { label: 'E', className: 'kind-enum' }
    case OutlineSymbolKind.EnumMember:
      return { label: 'e', className: 'kind-enum-member' }
    case OutlineSymbolKind.Struct:
      return { label: 'S', className: 'kind-struct' }
    case OutlineSymbolKind.Namespace:
      return { label: 'N', className: 'kind-namespace' }
    case OutlineSymbolKind.Module:
      return { label: 'M', className: 'kind-module' }
    case OutlineSymbolKind.Package:
      return { label: 'P', className: 'kind-package' }
    case OutlineSymbolKind.Macro:
      return { label: '#', className: 'kind-macro' }
    case OutlineSymbolKind.TypeAlias:
      return { label: 'T', className: 'kind-type-alias' }
    case OutlineSymbolKind.TypeParameter:
      return { label: '<>', className: 'kind-type-param' }
    case OutlineSymbolKind.Event:
      return { label: '!', className: 'kind-event' }
    case OutlineSymbolKind.Key:
      return { label: 'k', className: 'kind-key' }
    case OutlineSymbolKind.Object:
      return { label: 'O', className: 'kind-object' }
    case OutlineSymbolKind.Heading1:
    case OutlineSymbolKind.Heading2:
    case OutlineSymbolKind.Heading3:
    case OutlineSymbolKind.Heading4:
    case OutlineSymbolKind.Heading5:
    case OutlineSymbolKind.Heading6:
      return { label: 'H', className: 'kind-heading' }
    default:
      return { label: '·', className: 'kind-other' }
  }
}

function matchesByTarget(a: OutlineItem, b: OutlineItem): boolean {
  if (!a.target || !b.target) return false
  if (a.target.kind !== b.target.kind) return false
  if (a.target.kind === 'pdf-page' && b.target.kind === 'pdf-page') {
    return a.target.page === b.target.page
  }
  if (a.target.kind === 'epub-href' && b.target.kind === 'epub-href') {
    return a.target.href === b.target.href
  }
  return false
}

function collectHeadings(items: OutlineItem[]): OutlineItem[] {
  const result: OutlineItem[] = []
  const walk = (list: OutlineItem[]) => {
    for (const item of list) {
      if (item.kind >= OutlineSymbolKind.Heading1 && item.kind <= OutlineSymbolKind.Heading6) {
        result.push(item)
      }
      if (item.children.length > 0) {
        walk(item.children)
      }
    }
  }
  walk(items)
  return result
}

function buildSlugMap(allHeadings: OutlineItem[]): Map<OutlineItem, string> {
  const slugCounts = new Map<string, number>()
  const map = new Map<OutlineItem, string>()
  for (const heading of allHeadings) {
    let slug = headingSlug(heading.name)
    const count = slugCounts.get(slug) ?? 0
    slugCounts.set(slug, count + 1)
    if (count > 0) {
      slug = `${slug}-${count}`
    }
    map.set(heading, slug)
  }
  return map
}

interface OutlineVirtualRowProps {
  rowIndex: number
  rowKey: string
  top: number
  registerNode: (rowIndex: number, key: string, node: HTMLDivElement | null) => void
  children: React.ReactNode
}

const OutlineVirtualRow = memo(function OutlineVirtualRow({
  rowIndex,
  rowKey,
  top,
  registerNode,
  children,
}: OutlineVirtualRowProps) {
  const rowRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const node = rowRef.current
    if (!node) return
    registerNode(rowIndex, rowKey, node)
    return () => {
      registerNode(rowIndex, rowKey, null)
    }
  }, [rowIndex, rowKey, registerNode])

  return (
    <div
      ref={rowRef}
      className="outline-panel-virtual-row"
      data-outline-row-key={rowKey}
      data-outline-row-index={rowIndex}
      style={{ top }}
    >
      {children}
    </div>
  )
})

function OutlinePanelImpl({
  symbols,
  activeItem,
  isLoading,
  filePath,
  editor,
  isMarkdown = false,
  previewRef,
  outlineTarget = 'editor',
  isEditorVisible = true,
  isPreviewVisible = false,
  onOutlineTargetChange,
  previewActiveSlug,
  onScrollCapture,
  initialScrollTop,
  onItemNavigate,
  truncation,
}: OutlinePanelProps) {
  const { t } = useI18n()
  const [filter, setFilter] = useState('')
  const [category, setCategory] = useState<OutlineFilterCategory>('all')
  const [sortMode, setSortMode] = useState<OutlineSortMode>('position')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const filterInputRef = useRef<HTMLInputElement>(null)
  const activeRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const fontProbeRef = useRef<HTMLDivElement>(null)
  const initialScrollAppliedRef = useRef(false)
  const suppressActiveRevealUntilRef = useRef<number>(
    typeof initialScrollTop === 'number' ? Number.POSITIVE_INFINITY : 0
  )
  // Capture the initial scroll target once per file switch. `initialScrollTop`
  // is re-derived by the parent on every render (it reads from a live map),
  // so we must not let effects react to every change — otherwise every
  // user-driven scroll is immediately "restored" back to the saved value.
  const initialScrollTargetRef = useRef<number | undefined>(initialScrollTop)
  const lastUserScrollAtRef = useRef<number>(0)
  const programmaticScrollUntilRef = useRef<number>(0)

  const totalCount = useMemo(() => countSymbols(symbols), [symbols])
  const showFilter = totalCount > FILTER_THRESHOLD
  const showCodeControls = useMemo(
    () => !isMarkdown && !onItemNavigate && hasCodeOutlineSymbols(symbols),
    [isMarkdown, onItemNavigate, symbols]
  )

  const normalizedFilter = filter.trim().toLowerCase()
  const activeCategory: OutlineFilterCategory = showCodeControls ? category : 'all'
  const activeSortMode: OutlineSortMode = showCodeControls ? sortMode : 'position'
  const filteredSymbols = useMemo(
    () => filterAndSortOutlineItems(symbols, {
      query: normalizedFilter,
      category: activeCategory,
      sortMode: activeSortMode
    }),
    [symbols, normalizedFilter, activeCategory, activeSortMode]
  )
  const expandableKeys = useMemo(
    () => collectExpandableOutlineKeys(filteredSymbols, outlineItemKey),
    [filteredSymbols]
  )
  const allCollapsed = useMemo(
    () => expandableKeys.length > 0 && expandableKeys.every((key) => collapsed.has(key)),
    [expandableKeys, collapsed]
  )

  // Variable-height windowed rendering for large outlines (e.g. JSON, HTML,
  // or long code/Markdown documents > OUTLINE_VIRTUALIZE_THRESHOLD rows).
  // Small outlines keep the fully-materialised recursive DOM path untouched.
  const flatRows = useMemo(
    () => flattenVisibleOutline(filteredSymbols, collapsed),
    [filteredSymbols, collapsed]
  )
  const isVirtualized = flatRows.length > OUTLINE_VIRTUALIZE_THRESHOLD
  const [virtualScrollTop, setVirtualScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [treeWidth, setTreeWidth] = useState(0)
  const [resolvedFontSize, setResolvedFontSize] = useState(14)
  const [heightVersion, setHeightVersion] = useState(0)
  const isVirtualizedRef = useRef(isVirtualized)
  isVirtualizedRef.current = isVirtualized

  const measuredHeightsRef = useRef<Map<string, number>>(new Map())
  const virtualRowNodesRef = useRef<Map<number, { key: string; node: HTMLDivElement }>>(new Map())
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null)
  const lastLayoutMetricsRef = useRef<{ width: number; fontSize: number } | null>(null)
  const rowLayoutRef = useRef<OutlineRowLayout>({ offsets: [0], totalHeight: 0 })
  const flatRowIndexByKeyRef = useRef<Map<string, number>>(new Map())
  const estimatedRowHeightRef = useRef<number>(estimateOutlineRowHeight(14))

  const estimatedRowHeight = useMemo(
    () => estimateOutlineRowHeight(resolvedFontSize),
    [resolvedFontSize]
  )
  estimatedRowHeightRef.current = estimatedRowHeight

  const rowLayout = useMemo<OutlineRowLayout>(() => {
    if (!isVirtualized) return { offsets: [0], totalHeight: 0 }
    // Read heightVersion so prefix-sum offsets refresh after measurements or resets.
    void heightVersion
    return buildOutlineRowLayout(flatRows, measuredHeightsRef.current, estimatedRowHeight)
  }, [isVirtualized, flatRows, estimatedRowHeight, heightVersion])
  rowLayoutRef.current = rowLayout

  const flatRowIndexByKey = useMemo(() => {
    if (!isVirtualized) return new Map<string, number>()
    const map = new Map<string, number>()
    for (let i = 0; i < flatRows.length; i += 1) {
      map.set(flatRows[i].key, i)
    }
    return map
  }, [isVirtualized, flatRows])
  flatRowIndexByKeyRef.current = flatRowIndexByKey

  const rowWindow = useMemo(() => {
    if (!isVirtualized) return { startIndex: 0, endIndex: 0, totalHeight: 0 }
    return computeVariableOutlineWindow(
      virtualScrollTop,
      viewportHeight || 600,
      rowLayout.offsets
    )
  }, [isVirtualized, virtualScrollTop, viewportHeight, rowLayout.offsets])

  const applyMeasuredHeights = useCallback((updates: ReadonlyArray<{ key: string; height: number }>) => {
    if (updates.length === 0) return
    const measured = measuredHeightsRef.current
    const indexMap = flatRowIndexByKeyRef.current
    const tree = treeRef.current
    const fallbackHeight = estimatedRowHeightRef.current
    const now = performance.now()
    const initialRestorePending =
      !initialScrollAppliedRef.current &&
      typeof initialScrollTargetRef.current === 'number' &&
      initialScrollTargetRef.current > 0
    const canAdjustAnchor = Boolean(
      tree &&
      tree.scrollTop > 0 &&
      !initialRestorePending &&
      now >= programmaticScrollUntilRef.current
    )
    const firstVisibleIndex = canAdjustAnchor && tree
      ? computeVariableOutlineWindow(tree.scrollTop, 1, rowLayoutRef.current.offsets, 0).startIndex
      : -1

    let changed = false
    let scrollAnchorDelta = 0
    for (const { key, height } of updates) {
      const rounded = Math.ceil(height)
      if (!Number.isFinite(rounded) || rounded <= 0) continue
      const prev = measured.get(key)
      if (prev !== undefined && Math.abs(rounded - prev) < 1) continue
      const baseline = prev ?? fallbackHeight
      measured.set(key, rounded)
      changed = true
      if (canAdjustAnchor) {
        const rowIndex = indexMap.get(key)
        if (rowIndex !== undefined && rowIndex < firstVisibleIndex) {
          scrollAnchorDelta += rounded - baseline
        }
      }
    }

    if (!changed) return
    if (canAdjustAnchor && tree && scrollAnchorDelta !== 0) {
      const nextScrollTop = Math.max(0, tree.scrollTop + scrollAnchorDelta)
      programmaticScrollUntilRef.current = Math.max(programmaticScrollUntilRef.current, now + 80)
      tree.scrollTop = nextScrollTop
      setVirtualScrollTop(nextScrollTop)
    }
    setHeightVersion((v) => v + 1)
  }, [])

  const registerVirtualRowNode = useCallback(
    (rowIndex: number, key: string, node: HTMLDivElement | null) => {
      const nodes = virtualRowNodesRef.current
      const observer = rowResizeObserverRef.current
      if (node) {
        const previous = nodes.get(rowIndex)
        if (previous && previous.node !== node) {
          observer?.unobserve(previous.node)
        }
        nodes.set(rowIndex, { key, node })
        observer?.observe(node)
      } else {
        const existing = nodes.get(rowIndex)
        if (existing) {
          observer?.unobserve(existing.node)
          nodes.delete(rowIndex)
        }
      }
    },
    []
  )

  const hasFilePath = Boolean(filePath)
  useLayoutEffect(() => {
    if (!hasFilePath) return
    const tree = treeRef.current
    if (!tree) return

    const syncTreeMetrics = () => {
      const nextWidth = tree.clientWidth
      const nextHeight = tree.clientHeight
      // Ignore hidden / soft-closed dimensions so SubpageSubtreeFreeze does not
      // clear measured row heights or trigger background layout churn.
      if (nextWidth <= 0 || nextHeight <= 0) return

      const parsedFont = parseFloat(getComputedStyle(tree).fontSize)
      const nextFontSize = Number.isFinite(parsedFont) && parsedFont > 0 ? parsedFont : 14
      const prevMetrics = lastLayoutMetricsRef.current

      if (prevMetrics !== null) {
        const widthChanged = Math.abs(nextWidth - prevMetrics.width) >= 1
        const fontChanged = Math.abs(nextFontSize - prevMetrics.fontSize) >= 0.5
        if ((widthChanged || fontChanged) && measuredHeightsRef.current.size > 0) {
          measuredHeightsRef.current.clear()
          const reason = widthChanged && fontChanged
            ? 'width-and-font'
            : widthChanged
              ? 'width'
              : 'font-size'
          perfTrace(PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_OUTLINE_HEIGHT_CACHE_RESET, {
            ph: 'i',
            reason,
            width: Math.round(nextWidth),
            fontSize: Number(nextFontSize.toFixed(1)),
            rowCount: flatRowCountRef.current
          })
          setHeightVersion((v) => v + 1)
        }
      }

      lastLayoutMetricsRef.current = { width: nextWidth, fontSize: nextFontSize }
      setTreeWidth((prev) => (Math.abs(prev - nextWidth) >= 1 ? nextWidth : prev))
      setViewportHeight((prev) => (Math.abs(prev - nextHeight) >= 1 ? nextHeight : prev))
      setResolvedFontSize((prev) => (Math.abs(prev - nextFontSize) >= 0.5 ? nextFontSize : prev))
    }

    syncTreeMetrics()
    const resizeObserver = new ResizeObserver(syncTreeMetrics)
    resizeObserver.observe(tree)
    const probe = fontProbeRef.current
    if (probe) resizeObserver.observe(probe)
    return () => {
      resizeObserver.disconnect()
    }
  }, [hasFilePath])

  useEffect(() => {
    if (!isVirtualized) return
    const tree = treeRef.current
    if (!tree) return
    setVirtualScrollTop(tree.scrollTop)
    const handleVirtualScroll = () => setVirtualScrollTop(tree.scrollTop)
    tree.addEventListener('scroll', handleVirtualScroll, { passive: true })

    const rowObserver = new ResizeObserver((entries) => {
      const updates: Array<{ key: string; height: number }> = []
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const key = el.dataset.outlineRowKey
        if (!key) continue
        const blockSize = entry.borderBoxSize?.[0]?.blockSize
        const height = typeof blockSize === 'number' && blockSize > 0
          ? blockSize
          : el.getBoundingClientRect().height
        if (height > 0) {
          updates.push({ key, height })
        }
      }
      applyMeasuredHeights(updates)
    })
    rowResizeObserverRef.current = rowObserver
    for (const entry of virtualRowNodesRef.current.values()) {
      rowObserver.observe(entry.node)
    }

    return () => {
      tree.removeEventListener('scroll', handleVirtualScroll)
      rowObserver.disconnect()
      if (rowResizeObserverRef.current === rowObserver) {
        rowResizeObserverRef.current = null
      }
    }
  }, [isVirtualized, filePath, applyMeasuredHeights])

  // Synchronously measure newly mounted virtualized rows before paint so
  // wrapped rows never flash overlapping positions on frame 1 or after resize.
  useLayoutEffect(() => {
    if (!isVirtualized) return
    const nodes = virtualRowNodesRef.current
    if (nodes.size === 0) return
    const updates: Array<{ key: string; height: number }> = []
    for (const entry of nodes.values()) {
      const height = entry.node.getBoundingClientRect().height
      if (height > 0) {
        updates.push({ key: entry.key, height })
      }
    }
    applyMeasuredHeights(updates)
  }, [
    isVirtualized,
    rowWindow.startIndex,
    rowWindow.endIndex,
    treeWidth,
    resolvedFontSize,
    heightVersion,
    applyMeasuredHeights
  ])

  const lastVirtualizedModeRef = useRef<boolean | null>(null)
  useEffect(() => {
    if (flatRows.length === 0) return
    if (lastVirtualizedModeRef.current === isVirtualized) return
    // The common small-outline case never virtualizes; only mode FLIPS (and
    // the first genuinely-virtualized mount) are diagnostic signal.
    if (lastVirtualizedModeRef.current === null && !isVirtualized) {
      lastVirtualizedModeRef.current = false
      return
    }
    lastVirtualizedModeRef.current = isVirtualized
    perfTrace(PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_OUTLINE_VIRTUALIZATION, {
      ph: 'i',
      rowCount: flatRows.length,
      virtualized: isVirtualized
    })
  }, [isVirtualized, flatRows.length])

  const slugMap = useMemo(() => {
    if (!isMarkdown) return new Map<OutlineItem, string>()
    return buildSlugMap(collectHeadings(symbols))
  }, [isMarkdown, symbols])

  const effectiveOutlineTarget = useMemo<OutlineTarget>(() => {
    if (!isMarkdown) return 'editor'
    if (isPreviewVisible && !isEditorVisible) return 'preview'
    if (isEditorVisible && !isPreviewVisible) return 'editor'
    return outlineTarget
  }, [isEditorVisible, isMarkdown, isPreviewVisible, outlineTarget])

  const isOutlineTargetLocked = useMemo(() => {
    if (!isMarkdown) return false
    return isPreviewVisible !== isEditorVisible
  }, [isEditorVisible, isMarkdown, isPreviewVisible])

  const reverseSlugMap = useMemo(() => {
    const map = new Map<string, OutlineItem>()
    for (const [item, slug] of slugMap.entries()) {
      map.set(slug, item)
    }
    return map
  }, [slugMap])

  const effectiveActiveItem = useMemo(() => {
    if (isMarkdown && effectiveOutlineTarget === 'preview' && previewActiveSlug) {
      return reverseSlugMap.get(previewActiveSlug) ?? null
    }
    return activeItem
  }, [activeItem, effectiveOutlineTarget, isMarkdown, previewActiveSlug, reverseSlugMap])

  const isActiveOutlineItem = useCallback((item: OutlineItem): boolean => {
    if (effectiveActiveItem === null) return false
    if (item.target) return matchesByTarget(effectiveActiveItem, item)
    return (
      effectiveActiveItem.startLine === item.startLine &&
      effectiveActiveItem.startColumn === item.startColumn &&
      effectiveActiveItem.kind === item.kind &&
      effectiveActiveItem.name === item.name
    )
  }, [effectiveActiveItem])

  const activeFlatIndex = useMemo(() => {
    if (!isVirtualized || effectiveActiveItem === null) return -1
    return flatRows.findIndex((row) => isActiveOutlineItem(row.item))
  }, [isVirtualized, effectiveActiveItem, flatRows, isActiveOutlineItem])
  const activeFlatIndexRef = useRef(activeFlatIndex)
  activeFlatIndexRef.current = activeFlatIndex
  const flatRowCountRef = useRef(flatRows.length)
  flatRowCountRef.current = flatRows.length

  // Reset filter, category, sort mode, collapsed state, and measured height cache on file switch
  useEffect(() => {
    setFilter('')
    setCategory('all')
    setSortMode('position')
    setCollapsed(new Set())
    measuredHeightsRef.current.clear()
    setVirtualScrollTop(0)
    setHeightVersion((v) => v + 1)
  }, [filePath])

  // Smooth-center active item into the middle band of the outline panel
  // when the highlighted heading / symbol changes. Pauses while the user is
  // interacting with the outline themselves (3 s after the last user scroll).
  useEffect(() => {
    const diag = window.electronAPI?.debug?.autotest
      ? (((window as unknown) as { __onwardOutlineAutoCenterDiag?: {
          effectFires: number; skippedInitial: number; skippedSuppress: number;
          skippedUserScroll: number; skippedNoActive: number; scrolled: number;
          lastTriggerName: string | null; lastSkipReason: string | null
        } }).__onwardOutlineAutoCenterDiag ??= {
          effectFires: 0, skippedInitial: 0, skippedSuppress: 0,
          skippedUserScroll: 0, skippedNoActive: 0, scrolled: 0,
          lastTriggerName: null, lastSkipReason: null
        })
      : null
    if (diag) {
      diag.effectFires += 1
      diag.lastTriggerName = effectiveActiveItem?.name ?? null
    }
    const initial = initialScrollTargetRef.current
    // A pending initial-scroll restore must win over active-item centering.
    // The snapshot ref alone is not enough: the saved scrollTop can arrive
    // LATE (the parent's scope key resolves asynchronously, so the first
    // post-switch renders read a map miss). Consulting the live prop closes
    // that window — otherwise the smooth centering animation drags the tree
    // to the first active item and its intermediate frames get captured as
    // the file's scroll memory, destroying the saved position.
    const pendingInitialFromProp = typeof initialScrollTop === 'number' && initialScrollTop > 0
    if (
      !initialScrollAppliedRef.current &&
      ((typeof initial === 'number' && initial > 0) || pendingInitialFromProp)
    ) {
      if (diag) {
        diag.skippedInitial += 1
        diag.lastSkipReason = 'initial'
      }
      return
    }
    const tree = treeRef.current
    const active = activeRef.current
    const virtualized = isVirtualizedRef.current
    if (!tree || (!virtualized && !active) || (virtualized && activeFlatIndexRef.current < 0)) {
      if (diag) {
        diag.skippedNoActive += 1
        diag.lastSkipReason = 'no-active-ref'
      }
      return
    }
    const now = performance.now()
    if (now < suppressActiveRevealUntilRef.current) {
      if (diag) {
        diag.skippedSuppress += 1
        diag.lastSkipReason = 'suppress-window'
      }
      return
    }
    if (now - lastUserScrollAtRef.current < USER_SCROLL_PAUSE_MS) {
      if (diag) {
        diag.skippedUserScroll += 1
        diag.lastSkipReason = 'user-scroll-pause'
      }
      return
    }
    programmaticScrollUntilRef.current = now + PROGRAMMATIC_SCROLL_SETTLE_MS
    if (diag) {
      diag.scrolled += 1
      diag.lastSkipReason = null
    }
    if (virtualized) {
      // The active row may be outside the rendered window; center it via
      // variable-height prefix-sum offsets instead of an unmounted DOM node.
      tree.scrollTo({
        top: centerScrollTopForVariableIndex(
          activeFlatIndexRef.current,
          tree.clientHeight,
          rowLayoutRef.current.offsets
        ),
        behavior: 'smooth'
      })
      return
    }
    alignElementCenter(tree, active!, { behavior: 'smooth' })
  }, [effectiveActiveItem])

  useEffect(() => {
    const tree = treeRef.current
    if (!tree) return
    const handleScroll = () => {
      if (performance.now() >= programmaticScrollUntilRef.current) {
        lastUserScrollAtRef.current = performance.now()
      }
      const initialRestorePending =
        !initialScrollAppliedRef.current &&
        typeof initialScrollTargetRef.current === 'number' &&
        initialScrollTargetRef.current > 0
      if (initialRestorePending) return
      onScrollCapture?.(tree.scrollTop)
    }
    tree.addEventListener('scroll', handleScroll, { passive: true })
    return () => tree.removeEventListener('scroll', handleScroll)
  }, [onScrollCapture])

  useEffect(() => {
    // Snapshot the currently-exposed initialScrollTop as the one-shot target
    // for this file; ignore subsequent `initialScrollTop` prop churn caused
    // by parent re-renders reading from a live scroll map.
    initialScrollTargetRef.current = initialScrollTop
    initialScrollAppliedRef.current = false
    suppressActiveRevealUntilRef.current =
      typeof initialScrollTop === 'number' ? Number.POSITIVE_INFINITY : 0
    lastUserScrollAtRef.current = 0
    programmaticScrollUntilRef.current = 0
    // initialScrollTop intentionally excluded from deps; see comment above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath])

  useEffect(() => {
    if (initialScrollAppliedRef.current) return
    if (
      typeof initialScrollTargetRef.current !== 'number' &&
      typeof initialScrollTop === 'number'
    ) {
      initialScrollTargetRef.current = initialScrollTop
      suppressActiveRevealUntilRef.current = Number.POSITIVE_INFINITY
    }
    const snapshot = initialScrollTargetRef.current
    if (typeof snapshot !== 'number') return
    if (!treeRef.current || symbols.length === 0) return
    let frameId = 0
    let timerId = 0
    let attempts = 0
    let done = false
    const targetScrollTop = Math.max(0, snapshot)
    const maxAttempts = 300

    // Occlusion-proof retry: rAF is throttled to ~1Hz (or paused entirely)
    // while the window is occluded / on a hidden Space, which starved this
    // loop for minutes and made saved positions appear "lost". Race each rAF
    // against a timer so the restore still progresses without frames.
    const scheduleNextAttempt = () => {
      frameId = requestAnimationFrame(applyInitialScroll)
      timerId = window.setTimeout(applyInitialScroll, 120)
    }
    const cancelScheduled = () => {
      if (frameId) cancelAnimationFrame(frameId)
      if (timerId) window.clearTimeout(timerId)
      frameId = 0
      timerId = 0
    }

    function applyInitialScroll() {
      if (done) return
      cancelScheduled()
      const tree = treeRef.current
      if (!tree) return

      const maxScrollTop = Math.max(0, tree.scrollHeight - tree.clientHeight)
      if (targetScrollTop > 0 && maxScrollTop <= 0) {
        attempts += 1
        if (attempts < maxAttempts) {
          scheduleNextAttempt()
        }
        return
      }

      const clampedTarget = Math.min(targetScrollTop, maxScrollTop)
      programmaticScrollUntilRef.current = performance.now() + PROGRAMMATIC_SCROLL_SETTLE_MS
      tree.scrollTop = clampedTarget
      lastUserScrollAtRef.current = performance.now()
      const isApplied = Math.abs(tree.scrollTop - clampedTarget) <= 2

      if (isApplied || attempts >= maxAttempts) {
        done = true
        initialScrollAppliedRef.current = true
        onScrollCapture?.(tree.scrollTop)
        suppressActiveRevealUntilRef.current = performance.now() + INITIAL_SCROLL_ACTIVE_REVEAL_SUPPRESS_MS
        return
      }

      attempts += 1
      scheduleNextAttempt()
    }

    scheduleNextAttempt()
    return () => {
      done = true
      cancelScheduled()
    }
  }, [filePath, initialScrollTop, onScrollCapture, symbols.length])

  const scrollPreviewToHeading = useCallback((item: OutlineItem) => {
    const container = previewRef?.current
    if (!container) return false
    const slug = slugMap.get(item)
    if (!slug) return false
    const target = container.querySelector(`#${CSS.escape(slug)}`) as HTMLElement | null
    if (!target) return false
    const containerRect = container.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    const offsetTop = targetRect.top - containerRect.top + container.scrollTop
    container.scrollTop = offsetTop
    return true
  }, [previewRef, slugMap])

  const handleItemClick = useCallback(
    (item: OutlineItem) => {
      // Product telemetry: count each outline heading/symbol jump click.
      trackFeatureUse('outline')
      if (item.target && onItemNavigate) {
        onItemNavigate(item)
        return
      }
      const isHeading = item.kind >= OutlineSymbolKind.Heading1 && item.kind <= OutlineSymbolKind.Heading6
      if (isMarkdown && effectiveOutlineTarget === 'preview' && isHeading && scrollPreviewToHeading(item)) {
        return
      }
      if (!editor) return
      editor.setPosition({ lineNumber: item.startLine, column: item.startColumn })
      editor.revealLineInCenter(item.startLine)
      editor.focus()
    },
    [editor, effectiveOutlineTarget, isMarkdown, onItemNavigate, scrollPreviewToHeading]
  )

  const handleOutlineTargetButtonClick = useCallback(
    (target: OutlineTarget) => {
      if (!onOutlineTargetChange) return
      if (isOutlineTargetLocked) return
      onOutlineTargetChange(target)
    },
    [isOutlineTargetLocked, onOutlineTargetChange]
  )

  const handleToggleCollapseAll = useCallback(() => {
    if (expandableKeys.length === 0) return
    const nextCollapseAll = !allCollapsed
    setCollapsed(nextCollapseAll ? new Set(expandableKeys) : new Set())
    perfTrace(PERF_TRACE_EVENT.RENDERER_OUTLINE_CONTROL_ACTION, {
      ph: 'i',
      action: nextCollapseAll ? 'collapse-all' : 'expand-all',
      value: expandableKeys.length
    })
  }, [allCollapsed, expandableKeys])

  const handleCycleSortMode = useCallback(() => {
    setSortMode((prev) => {
      const next = nextOutlineSortMode(prev)
      perfTrace(PERF_TRACE_EVENT.RENDERER_OUTLINE_CONTROL_ACTION, {
        ph: 'i',
        action: 'sort',
        value: next
      })
      return next
    })
  }, [])

  const handleSelectCategory = useCallback((next: OutlineFilterCategory) => {
    setCategory(next)
    perfTrace(PERF_TRACE_EVENT.RENDERER_OUTLINE_CONTROL_ACTION, {
      ph: 'i',
      action: 'category',
      value: next
    })
  }, [])

  const toggleCollapse = useCallback((key: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }, [])

  const handleFilterKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (filter) {
          setFilter('')
        } else {
          editor?.focus()
        }
      }
    },
    [filter, editor]
  )

  const renderRowInner = useCallback(
    (item: OutlineItem, key: string, hasChildren: boolean, isCollapsed: boolean) => {
      const isActive = isActiveOutlineItem(item)
      const icon = getIconInfo(item.kind)
      const indent = computeOutlineIndentPx(item.depth, treeWidth, resolvedFontSize)
      const fullTitle = item.detail ? `${item.name} — ${item.detail}` : item.name

      return (
        <div
          ref={isActive ? activeRef : undefined}
          className={`outline-panel-item ${isActive ? 'active' : ''}`}
          data-outline-item-name={item.name}
          data-outline-item-kind={item.kind}
          data-outline-item-depth={item.depth}
          style={{ paddingLeft: OUTLINE_BASE_PADDING_LEFT + indent }}
          title={fullTitle}
          onClick={() => handleItemClick(item)}
        >
          {hasChildren ? (
            <span
              className={`outline-panel-item-toggle ${isCollapsed ? 'collapsed' : ''}`}
              onClick={(e) => toggleCollapse(key, e)}
            >
              ▾
            </span>
          ) : (
            <span className="outline-panel-item-spacer" />
          )}
          <span className={`outline-panel-item-icon ${icon.className}`}>
            {icon.label}
          </span>
          <span className="outline-panel-item-content">
            <span className="outline-panel-item-name">{item.name}</span>
            {item.detail && (
              <span className="outline-panel-item-detail">{item.detail}</span>
            )}
          </span>
        </div>
      )
    },
    [isActiveOutlineItem, handleItemClick, toggleCollapse, treeWidth, resolvedFontSize]
  )

  const renderItem = useCallback(
    (item: OutlineItem, parentKey: string, _index: number) => {
      const key = outlineItemKey(item, parentKey)
      const hasChildren = item.children.length > 0
      const isCollapsed = collapsed.has(key)

      return (
        <div key={key}>
          {renderRowInner(item, key, hasChildren, isCollapsed)}
          {hasChildren && !isCollapsed && (
            item.children.map((child, i) => renderItem(child, key, i))
          )}
        </div>
      )
    },
    [collapsed, renderRowInner]
  )

  if (!filePath) {
    return (
      <div className="outline-panel">
        <div className="outline-panel-header">
          <span className="outline-panel-title">{t('outlinePanel.title')}</span>
        </div>
        <div className="outline-panel-empty">{t('outlinePanel.empty.selectFile')}</div>
      </div>
    )
  }

  return (
    <div className="outline-panel">
      <div className="outline-panel-header">
        <span className="outline-panel-title">{t('outlinePanel.title')}</span>
        <div className="outline-panel-header-actions">
          {isLoading && <span className="outline-panel-loading">{t('outlinePanel.loading')}</span>}
          {truncation?.truncated && (
            <span
              className="outline-panel-truncated"
              title={t('outlinePanel.truncated.tooltip', {
                kept: String(truncation.keptCount),
                total: String(truncation.totalCount)
              })}
            >
              {t('outlinePanel.truncated', {
                kept: String(truncation.keptCount),
                total: String(truncation.totalCount)
              })}
            </span>
          )}
          {showCodeControls && (
            <>
              <button
                type="button"
                className="outline-panel-action-btn"
                data-outline-action="cycle-sort"
                data-outline-sort={activeSortMode}
                title={t('outlinePanel.sort.tooltip', {
                  mode: t(`outlinePanel.sort.${activeSortMode}`)
                })}
                onClick={handleCycleSortMode}
              >
                {t(`outlinePanel.sort.${activeSortMode}`)}
              </button>
              {expandableKeys.length > 0 && (
                <button
                  type="button"
                  className="outline-panel-action-btn outline-panel-action-icon-btn"
                  data-outline-action="toggle-collapse-all"
                  data-outline-collapsed-all={allCollapsed ? 'true' : 'false'}
                  title={allCollapsed ? t('outlinePanel.action.expandAll') : t('outlinePanel.action.collapseAll')}
                  aria-label={allCollapsed ? t('outlinePanel.action.expandAll') : t('outlinePanel.action.collapseAll')}
                  onClick={handleToggleCollapseAll}
                >
                  {allCollapsed ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M4 6l4-3 4 3" />
                      <path d="M4 10l4 3 4-3" />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M4 3l4 3 4-3" />
                      <path d="M4 13l4-3 4 3" />
                    </svg>
                  )}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {showCodeControls && (
        <div className="outline-panel-kind-bar" role="toolbar" aria-label={t('outlinePanel.title')}>
          {OUTLINE_FILTER_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`outline-panel-kind-pill${activeCategory === cat ? ' active' : ''}`}
              data-outline-category={cat}
              aria-pressed={activeCategory === cat}
              title={t(`outlinePanel.category.${cat}.tooltip`)}
              onClick={() => handleSelectCategory(cat)}
            >
              {t(`outlinePanel.category.${cat}`)}
            </button>
          ))}
        </div>
      )}
      {isMarkdown && onOutlineTargetChange && (
        <div className="outline-panel-target-bar">
          <span className="outline-panel-target-label">{t('outlinePanel.target.label')}</span>
          <div className="outline-panel-target-seg" data-active={effectiveOutlineTarget}>
            <span className="outline-panel-target-indicator" />
            <button
              type="button"
              className={`outline-panel-target-btn${effectiveOutlineTarget === 'editor' ? ' active' : ''}`}
              onClick={() => handleOutlineTargetButtonClick('editor')}
              disabled={isOutlineTargetLocked}
              title={t('outlinePanel.target.editor.tooltip')}
            >
              {t('outlinePanel.target.editor')}
            </button>
            <button
              type="button"
              className={`outline-panel-target-btn${effectiveOutlineTarget === 'preview' ? ' active' : ''}`}
              onClick={() => handleOutlineTargetButtonClick('preview')}
              disabled={isOutlineTargetLocked}
              title={t('outlinePanel.target.preview.tooltip')}
            >
              {t('outlinePanel.target.preview')}
            </button>
          </div>
        </div>
      )}
      {showFilter && (
        <div className="outline-panel-filter">
          <input
            ref={filterInputRef}
            className="outline-panel-filter-input"
            value={filter}
            placeholder={t('outlinePanel.filterPlaceholder')}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={handleFilterKeyDown}
          />
        </div>
      )}
      <div className={`outline-panel-tree${isVirtualized ? ' virtualized' : ''}`} ref={treeRef}>
        <div className="outline-panel-font-probe" ref={fontProbeRef} aria-hidden="true" />
        {!isLoading && filteredSymbols.length === 0 ? (
          <div className="outline-panel-empty">
            {normalizedFilter || activeCategory !== 'all'
              ? t('outlinePanel.empty.noMatch')
              : t('outlinePanel.empty.noSymbols')}
          </div>
        ) : isVirtualized ? (
          <div
            className="outline-panel-virtual-spacer"
            style={{ height: rowWindow.totalHeight }}
          >
            {flatRows.slice(rowWindow.startIndex, rowWindow.endIndex).map((row, i) => {
              const rowIndex = rowWindow.startIndex + i
              return (
                <OutlineVirtualRow
                  key={`${row.key}@${rowIndex}`}
                  rowIndex={rowIndex}
                  rowKey={row.key}
                  top={rowLayout.offsets[rowIndex]}
                  registerNode={registerVirtualRowNode}
                >
                  {renderRowInner(row.item, row.key, row.hasChildren, row.isCollapsed)}
                </OutlineVirtualRow>
              )
            })}
          </div>
        ) : (
          filteredSymbols.map((item, i) => renderItem(item, '', i))
        )}
      </div>
    </div>
  )
}

export const OutlinePanel = memo(OutlinePanelImpl)
