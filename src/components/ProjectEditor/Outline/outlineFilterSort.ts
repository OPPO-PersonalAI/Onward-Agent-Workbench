/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

// Pure outline filtering, sorting, and collapse-key helpers.
// Uses numeric kind constants (no runtime `enum` import) so it can be directly
// unit-tested under `node --experimental-strip-types`.

import type { OutlineFilterCategory, OutlineItem, OutlineSortMode } from './types'

const KIND_TYPES = new Set<number>([
  1,  // Module
  2,  // Namespace
  3,  // Package
  4,  // Class
  9,  // Enum
  10, // Interface
  22, // Struct
  25, // TypeParameter
  27  // TypeAlias
])

const KIND_FUNCTIONS = new Set<number>([
  5,  // Method
  8,  // Constructor
  11, // Function
  23, // Event
  24  // Operator
])

const KIND_VARIABLES = new Set<number>([
  6,  // Property
  7,  // Field
  12, // Variable
  13, // Constant
  14, // String
  15, // Number
  16, // Boolean
  17, // Array
  18, // Object
  19, // Key
  20, // Null
  21  // EnumMember
])

const KIND_MACRO = 26

const HEADING_MIN = 100
const HEADING_MAX = 105

// Logical grouping order for `sortMode === 'kind'`:
// Containers/Types -> Macros -> Callables -> Fields/Vars/Constants -> Other.
const KIND_SORT_RANK: Record<number, number> = {
  3: 10,  // Package
  1: 11,  // Module
  2: 12,  // Namespace
  4: 20,  // Class
  22: 21, // Struct
  10: 22, // Interface
  9: 23,  // Enum
  27: 24, // TypeAlias
  25: 25, // TypeParameter
  26: 30, // Macro
  8: 40,  // Constructor
  5: 41,  // Method
  11: 42, // Function
  24: 43, // Operator
  23: 44, // Event
  13: 50, // Constant
  7: 51,  // Field
  6: 52,  // Property
  12: 53, // Variable
  21: 54, // EnumMember
  19: 60, // Key
  18: 61  // Object
}

export const OUTLINE_FILTER_CATEGORIES: readonly OutlineFilterCategory[] = [
  'all',
  'types',
  'functions',
  'variables',
  'macros'
]

export const OUTLINE_SORT_MODES: readonly OutlineSortMode[] = [
  'position',
  'name',
  'kind'
]

export function nextOutlineSortMode(current: OutlineSortMode): OutlineSortMode {
  const index = OUTLINE_SORT_MODES.indexOf(current)
  return OUTLINE_SORT_MODES[(index + 1) % OUTLINE_SORT_MODES.length]
}

export function matchesOutlineCategory(kind: number, category: OutlineFilterCategory): boolean {
  if (category === 'all') return true
  if (category === 'types') return KIND_TYPES.has(kind)
  if (category === 'functions') return KIND_FUNCTIONS.has(kind)
  if (category === 'variables') return KIND_VARIABLES.has(kind)
  if (category === 'macros') return kind === KIND_MACRO
  return true
}

export function isHeadingKind(kind: number): boolean {
  return kind >= HEADING_MIN && kind <= HEADING_MAX
}

export function hasCodeOutlineSymbols(items: ReadonlyArray<OutlineItem>): boolean {
  if (items.length === 0) return false
  const walk = (list: ReadonlyArray<OutlineItem>): boolean => {
    for (const item of list) {
      if (item.target) return false
      if (!isHeadingKind(item.kind)) return true
      if (item.children.length > 0 && walk(item.children)) return true
    }
    return false
  }
  return walk(items)
}

function compareByPosition(a: OutlineItem, b: OutlineItem): number {
  if (a.startLine !== b.startLine) return a.startLine - b.startLine
  if (a.startColumn !== b.startColumn) return a.startColumn - b.startColumn
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

function compareOutlineItems(a: OutlineItem, b: OutlineItem, sortMode: OutlineSortMode): number {
  if (sortMode === 'position') {
    return compareByPosition(a, b)
  }
  if (sortMode === 'name') {
    const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
    return cmp !== 0 ? cmp : compareByPosition(a, b)
  }
  // sortMode === 'kind'
  const rankA = KIND_SORT_RANK[a.kind] ?? 90
  const rankB = KIND_SORT_RANK[b.kind] ?? 90
  if (rankA !== rankB) return rankA - rankB
  const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
  return cmp !== 0 ? cmp : compareByPosition(a, b)
}

export interface FilterAndSortOutlineOptions {
  query?: string
  category?: OutlineFilterCategory
  sortMode?: OutlineSortMode
}

/**
 * Filter and sort an OutlineItem tree while preserving container hierarchy:
 * a node is kept if it directly matches both `query` and `category`, OR if
 * any descendant matches. Sibling arrays at every level are sorted according
 * to `sortMode`, and `depth` is kept consistent with the resulting tree.
 */
export function filterAndSortOutlineItems(
  items: OutlineItem[],
  options: FilterAndSortOutlineOptions = {}
): OutlineItem[] {
  const query = (options.query ?? '').trim().toLowerCase()
  const category = options.category ?? 'all'
  const sortMode = options.sortMode ?? 'position'

  const noFiltering = query === '' && category === 'all'
  if (noFiltering && sortMode === 'position') {
    return items
  }

  const processList = (list: OutlineItem[], depth: number): OutlineItem[] => {
    const out: OutlineItem[] = []
    for (const item of list) {
      const filteredChildren = item.children.length > 0 ? processList(item.children, depth + 1) : []
      const matchesQuery =
        query === '' ||
        item.name.toLowerCase().includes(query) ||
        Boolean(item.detail && item.detail.toLowerCase().includes(query))
      const matchesCat = matchesOutlineCategory(item.kind, category)
      const selfMatches = matchesQuery && matchesCat

      if (!selfMatches && filteredChildren.length === 0) {
        continue
      }

      out.push(
        filteredChildren === item.children && item.depth === depth
          ? item
          : { ...item, depth, children: filteredChildren }
      )
    }

    if (sortMode !== 'position' && out.length > 1) {
      out.sort((a, b) => compareOutlineItems(a, b, sortMode))
    }
    return out
  }

  return processList(items, 0)
}

export function collectExpandableOutlineKeys(
  items: ReadonlyArray<OutlineItem>,
  keyFn: (item: OutlineItem, parentKey: string) => string
): string[] {
  const keys: string[] = []
  const walk = (list: ReadonlyArray<OutlineItem>, parentKey: string) => {
    for (const item of list) {
      const key = keyFn(item, parentKey)
      if (item.children.length > 0) {
        keys.push(key)
        walk(item.children, key)
      }
    }
  }
  walk(items, '')
  return keys
}
