/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * OFS-U-*: Pure decision tests for Outline category filtering, sort ordering,
 * collapse/expand key collection, same-line key uniqueness, and en/zh-CN i18n parity.
 *
 * Usage: node --experimental-strip-types test/unittest/outline-filter-sort.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  collectExpandableOutlineKeys,
  filterAndSortOutlineItems,
  hasCodeOutlineSymbols,
  matchesOutlineCategory,
  nextOutlineSortMode
} from '../../src/components/ProjectEditor/Outline/outlineFilterSort.ts'
import { outlineItemKey } from '../../src/components/ProjectEditor/Outline/outlineVirtualization.ts'
import type { OutlineItem } from '../../src/components/ProjectEditor/Outline/types.ts'

function sym(
  name: string,
  kind: number,
  startLine: number,
  options?: { startColumn?: number; endLine?: number; detail?: string; children?: OutlineItem[]; depth?: number }
): OutlineItem {
  return {
    name,
    detail: options?.detail,
    kind,
    startLine,
    startColumn: options?.startColumn ?? 1,
    endLine: options?.endLine ?? startLine,
    endColumn: 20,
    children: options?.children ?? [],
    depth: options?.depth ?? 0
  }
}

const SAMPLE_TREE: OutlineItem[] = [
  sym('MAX_FRAMES', 26, 2), // Macro
  sym('audio::dsp', 2, 5, {
    endLine: 30,
    children: [
      sym('Pipeline', 4, 8, {
        depth: 1,
        endLine: 25,
        children: [
          sym('zetaMethod', 5, 10, { depth: 2 }),
          sym('alphaField', 7, 12, { depth: 2 }),
          sym('Pipeline', 8, 14, { depth: 2 })
        ]
      }),
      sym('kRate', 13, 27, { depth: 1 })
    ]
  }),
  sym('freeHelper', 11, 35)
]

test('OFS-U-01: default (all + position) returns original tree untouched', () => {
  const result = filterAndSortOutlineItems(SAMPLE_TREE, { query: '', category: 'all', sortMode: 'position' })
  assert.equal(result, SAMPLE_TREE)
})

test('OFS-U-02: category filter keeps matching leaves and preserves their ancestor containers', () => {
  const macros = filterAndSortOutlineItems(SAMPLE_TREE, { category: 'macros' })
  assert.deepEqual(macros.map((i) => i.name), ['MAX_FRAMES'])

  const funcs = filterAndSortOutlineItems(SAMPLE_TREE, { category: 'functions' })
  assert.deepEqual(funcs.map((i) => i.name), ['audio::dsp', 'freeHelper'])
  const pipeline = funcs[0].children[0]
  assert.equal(pipeline.name, 'Pipeline')
  assert.deepEqual(pipeline.children.map((c) => c.name), ['zetaMethod', 'Pipeline'])

  const vars = filterAndSortOutlineItems(SAMPLE_TREE, { category: 'variables' })
  assert.deepEqual(vars.map((i) => i.name), ['audio::dsp'])
  assert.deepEqual(vars[0].children.map((c) => c.name), ['Pipeline', 'kRate'])
  assert.deepEqual(vars[0].children[0].children.map((c) => c.name), ['alphaField'])
})

test('OFS-U-03: query composes with category filter and matches symbol detail', () => {
  const tree = [
    sym('process', 5, 1, { detail: 'std::vector<float>' }),
    sym('count_', 7, 2, { detail: 'int' })
  ]
  const filtered = filterAndSortOutlineItems(tree, { query: 'vector', category: 'functions' })
  assert.deepEqual(filtered.map((i) => i.name), ['process'])
})

test('OFS-U-04: sortMode sorts siblings by name and by kind recursively', () => {
  const byName = filterAndSortOutlineItems(SAMPLE_TREE, { sortMode: 'name' })
  assert.deepEqual(byName.map((i) => i.name), ['audio::dsp', 'freeHelper', 'MAX_FRAMES'])
  assert.deepEqual(byName[0].children.map((c) => c.name), ['kRate', 'Pipeline'])
  assert.deepEqual(
    byName[0].children[1].children.map((c) => c.name),
    ['alphaField', 'Pipeline', 'zetaMethod']
  )

  const byKind = filterAndSortOutlineItems(SAMPLE_TREE, { sortMode: 'kind' })
  // Namespace (rank 12) -> Macro (rank 30) -> Function (rank 42)
  assert.deepEqual(byKind.map((i) => i.name), ['audio::dsp', 'MAX_FRAMES', 'freeHelper'])
  // Inside Pipeline: Constructor (40) -> Method (41) -> Field (51)
  assert.deepEqual(
    byKind[0].children[0].children.map((c) => c.name),
    ['Pipeline', 'zetaMethod', 'alphaField']
  )

  assert.equal(nextOutlineSortMode('position'), 'name')
  assert.equal(nextOutlineSortMode('name'), 'kind')
  assert.equal(nextOutlineSortMode('kind'), 'position')
})

test('OFS-U-05: collectExpandableOutlineKeys collects only container nodes', () => {
  const keys = collectExpandableOutlineKeys(SAMPLE_TREE, outlineItemKey)
  assert.equal(keys.length, 2, 'only audio::dsp and Pipeline have children')
  assert.ok(keys[0].includes('audio::dsp'))
  assert.ok(keys[1].includes('Pipeline'))
})

test('OFS-U-06: same-line symbols with different columns or kinds produce distinct outlineItemKeys', () => {
  const a = sym('x', 7, 10, { startColumn: 7 })
  const b = sym('y', 7, 10, { startColumn: 10 })
  const c = sym('x', 5, 10, { startColumn: 7 })
  assert.notEqual(outlineItemKey(a, ''), outlineItemKey(b, ''))
  assert.notEqual(outlineItemKey(a, ''), outlineItemKey(c, ''))
})

test('OFS-U-07: hasCodeOutlineSymbols distinguishes code symbols from Markdown headings and reader targets', () => {
  assert.equal(hasCodeOutlineSymbols(SAMPLE_TREE), true)
  assert.equal(hasCodeOutlineSymbols([sym('Intro', 100, 1), sym('Sub', 101, 5)]), false)
  assert.equal(
    hasCodeOutlineSymbols([
      { ...sym('Chapter 1', 100, 0), target: { kind: 'pdf-page', page: 1 } }
    ]),
    false
  )
  assert.equal(matchesOutlineCategory(26, 'macros'), true)
  assert.equal(matchesOutlineCategory(27, 'types'), true)
})

test('OFS-U-08: all new outlinePanel.* i18n keys exist in both en and zh-CN dictionaries', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const coreSource = readFileSync(join(here, '..', '..', 'src', 'i18n', 'core.ts'), 'utf8')
  const requiredKeys = [
    'outlinePanel.action.collapseAll',
    'outlinePanel.action.expandAll',
    'outlinePanel.sort.position',
    'outlinePanel.sort.name',
    'outlinePanel.sort.kind',
    'outlinePanel.sort.tooltip',
    'outlinePanel.category.all',
    'outlinePanel.category.types',
    'outlinePanel.category.functions',
    'outlinePanel.category.variables',
    'outlinePanel.category.macros',
    'outlinePanel.category.all.tooltip',
    'outlinePanel.category.types.tooltip',
    'outlinePanel.category.functions.tooltip',
    'outlinePanel.category.variables.tooltip',
    'outlinePanel.category.macros.tooltip'
  ]
  for (const key of requiredKeys) {
    const matches = coreSource.match(new RegExp(`'${key.replace(/\./g, '\\.')}':`, 'g')) ?? []
    assert.equal(
      matches.length,
      2,
      `i18n key "${key}" must appear in both en and zh-CN dictionaries (found ${matches.length})`
    )
  }
})
