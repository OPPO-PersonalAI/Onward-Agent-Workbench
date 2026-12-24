/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit tests for the patched `@xterm/addon-webgl@0.19.0` shared TextureAtlas
 * page-merge exhaustion guard, 4096 px page-width cap, overflow-page capacity
 * guard, and patch/lockfile hash integrity. Pairs with
 * `run-render-corruption-stress` (RCS-ATLAS-*, RCS-EPOCH-*, RCS-EXHAUST-01).
 *
 * Usage: node --experimental-strip-types --test test/unittest/webgl-atlas-page-merge.test.mts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

interface SimPage {
  width: number
  version: number
  percentageUsed: number
  removed: boolean
}

/**
 * Pure simulation of the patched `TextureAtlas._createNewPage()` and
 * `_overflowSizePage` allocation invariants.
 */
class SimulatedTextureAtlas {
  public static nextVersion = 0
  public pages: SimPage[] = []
  public activePages: SimPage[] = []
  public overflowSizePage: SimPage | undefined
  public modelEpoch = 0
  public exhaustionResetCount = 0
  public requestClearModel = false
  public mergeCount = 0
  private readonly maxAtlasPages: number
  private readonly maxTextureSize: number
  private readonly textureSize = 512

  constructor(maxAtlasPages: number, maxTextureSize: number) {
    this.maxAtlasPages = maxAtlasPages
    this.maxTextureSize = maxTextureSize
    this.createNewPage()
  }

  private makePage(width: number): SimPage {
    return {
      width,
      version: ++SimulatedTextureAtlas.nextVersion,
      percentageUsed: 0.9,
      removed: false
    }
  }

  private resetAtlas(): SimPage {
    this.exhaustionResetCount += 1
    for (const p of this.pages) p.removed = true
    this.pages.length = 0
    this.activePages.length = 0
    this.overflowSizePage = undefined
    this.requestClearModel = true
    this.modelEpoch += 1
    const fresh = this.makePage(this.textureSize)
    this.pages.push(fresh)
    this.activePages.push(fresh)
    return fresh
  }

  createNewPage(): SimPage {
    if (this.maxAtlasPages && this.pages.length >= Math.max(4, this.maxAtlasPages)) {
      const cap = Math.min(this.maxTextureSize || 4096, 4096)
      const candidates = this.pages
        .filter((p) => p.width * 2 <= cap)
        .sort((a, b) => (b.width !== a.width ? b.width - a.width : b.percentageUsed - a.percentageUsed))

      let startIdx = -1
      let width = 0
      let foundQuad = false
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].width !== width) {
          startIdx = i
          width = candidates[i].width
        } else if (i - startIdx === 3) {
          foundQuad = true
          break
        }
      }

      if (!foundQuad) {
        return this.resetAtlas()
      }

      const toMerge = candidates.slice(startIdx, startIdx + 4)
      assert.equal(toMerge.length, 4, 'every merge must consume strictly 4 pages')
      assert.ok(toMerge.every((p) => p.width === toMerge[0].width), 'merged pages must share equal width')

      const deleteIndices = toMerge
        .map((p) => this.pages.indexOf(p))
        .sort((a, b) => a - b)
      for (let i = deleteIndices.length - 1; i >= 0; i--) {
        const [removed] = this.pages.splice(deleteIndices[i], 1)
        const actIdx = this.activePages.indexOf(removed)
        if (actIdx !== -1) this.activePages.splice(actIdx, 1)
      }

      const merged = this.makePage(toMerge[0].width * 2)
      this.pages.push(merged)
      this.mergeCount += 1
      this.requestClearModel = true
      this.modelEpoch += 1
    }

    const page = this.makePage(this.textureSize)
    this.pages.push(page)
    this.activePages.push(page)
    return page
  }

  ensureOverflowPage(glyphWidth: number): SimPage {
    if (!this.overflowSizePage) {
      if (this.maxAtlasPages && this.pages.length >= this.maxAtlasPages) {
        this.resetAtlas()
      }
      const width = Math.min(this.maxTextureSize || 4096, Math.max(4096, glyphWidth))
      this.overflowSizePage = this.makePage(width)
      this.pages.push(this.overflowSizePage)
      this.requestClearModel = true
      this.modelEpoch += 1
    }
    return this.overflowSizePage
  }
}

test('WAPM-U-01 patched page-merge never overflows maxAtlasPages or 4096 px across 2000 allocations', () => {
  for (const maxAtlasPages of [16, 32]) {
    for (const maxTextureSize of [4096, 16384]) {
      const atlas = new SimulatedTextureAtlas(maxAtlasPages, maxTextureSize)
      let lastEpoch = atlas.modelEpoch

      for (let step = 0; step < 2000; step++) {
        atlas.createNewPage()
        assert.ok(
          atlas.pages.length <= maxAtlasPages,
          `step ${step}: pages.length=${atlas.pages.length} exceeded maxAtlasPages=${maxAtlasPages}`
        )
        for (const page of atlas.pages) {
          assert.ok(
            page.width <= 4096,
            `step ${step}: page width ${page.width} exceeded 4096 cap (maxTextureSize=${maxTextureSize})`
          )
        }
        const uniqueVersions = new Set(atlas.pages.map((p) => p.version))
        assert.equal(uniqueVersions.size, atlas.pages.length, 'page versions must remain globally unique')
        assert.ok(atlas.modelEpoch >= lastEpoch)
        lastEpoch = atlas.modelEpoch
      }

      assert.ok(atlas.mergeCount > 0, 'merges must still occur normally before exhaustion')
      assert.ok(atlas.exhaustionResetCount > 0, '2000 allocations must exercise clean exhaustion reset')
    }
  }
})

test('WAPM-U-02 overflowSizePage at full page capacity resets safely instead of exceeding maxAtlasPages', () => {
  const atlas = new SimulatedTextureAtlas(16, 16384)
  while (atlas.pages.length < 16) {
    atlas.createNewPage()
  }
  assert.equal(atlas.pages.length, 16)

  const epochBefore = atlas.modelEpoch
  const overflow = atlas.ensureOverflowPage(640)
  assert.equal(overflow.width, 4096, 'overflow page must cap at 4096 even on 16384-capable GPUs')
  assert.ok(atlas.pages.length <= 16, `pages.length=${atlas.pages.length} must stay <= 16`)
  assert.equal(atlas.pages.length, 2, 'reset leaves 1 base page + 1 overflow page')
  assert.equal(atlas.exhaustionResetCount, 1)
  assert.ok(atlas.modelEpoch > epochBefore)
})

test('WAPM-U-03 installed addon-webgl.js and addon-webgl.mjs preserve exhaustion guard, 4096 cap, and epoch invariants', () => {
  const files = [
    path.join(repoRoot, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js'),
    path.join(repoRoot, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs')
  ]

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    const base = path.basename(file)
    assert.ok(src.includes('Math.min(') && src.includes('4096,4096)'), `${base}: missing 4096 merge cap`)
    assert.ok(src.includes('_exhaustionResetCount'), `${base}: missing _exhaustionResetCount tracking`)
    assert.ok(src.includes('this._pages.indexOf('), `${base}: missing safe _pages.indexOf merge lookup`)
    assert.ok(!src.includes('glyphs[0].texturePage'), `${base}: unsafe glyphs[0].texturePage lookup must be gone`)
    assert.ok(src.includes('_modelEpoch'), `${base}: missing _modelEpoch`)
    assert.ok(src.includes('_seenModelEpoch'), `${base}: missing _seenModelEpoch`)
    assert.ok(src.includes('_rtcRender('), `${base}: missing _rtcRender retry loop`)
    assert.ok(src.includes('invalidateAtlasTextures'), `${base}: missing invalidateAtlasTextures`)
    assert.ok(src.includes('constructor._nv'), `${base}: missing monotonic AtlasPage version counter`)
    assert.ok(
      src.includes('this._config.deviceMaxTextureSize||4096,Math.max(4096,'),
      `${base}: missing capped _overflowSizePage allocation`
    )
  }
})

test('WAPM-U-04 patch file LF sha256 stays synchronized with pnpm-lock.yaml patch_hash entries', () => {
  const patchPath = path.join(repoRoot, 'patches/@xterm__addon-webgl@0.19.0.patch')
  const lockPath = path.join(repoRoot, 'pnpm-lock.yaml')
  const patchLf = fs.readFileSync(patchPath, 'utf8').replace(/\r\n/g, '\n')
  const hash = crypto.createHash('sha256').update(patchLf, 'utf8').digest('hex')
  const lock = fs.readFileSync(lockPath, 'utf8')
  const occurrences = lock.split(hash).length - 1
  assert.equal(
    occurrences,
    3,
    `expected pnpm-lock.yaml to reference @xterm/addon-webgl patch hash ${hash} 3 times, found ${occurrences}`
  )
})
