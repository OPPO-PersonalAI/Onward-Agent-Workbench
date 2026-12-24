/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutotestContext, TestResult } from './types'

const SAMPLE_MARKDOWN_PATH = 'test/autotest/fixtures/dl_math_foundations.md'
const HIGHLIGHT_FIXTURE_PATH = 'test/autotest/fixtures/preview-search-complex.md'
const OUTLINE_SCROLL_FIXTURE_PATH = 'test/autotest/fixtures/sidebar-autoscroll-long.md'
const OUTLINE_SCROLL_FIXTURE_TEXT = 'Sidebar Autoscroll Fixture'
const OUTLINE_SCROLL_MIN_SYMBOLS = 40
const IMAGE_FIXTURE_PATH = 'test/autotest/fixtures/markdown-image-preview.md'
const CODE_WRAP_FIXTURE_PATH = 'test/autotest/fixtures/markdown-code-wrap.md'
const CODE_OUTLINE_FIXTURE_PATH = 'test/autotest/fixtures/outline-fixture.py'
const CPP_OUTLINE_FIXTURE_PATH = 'test/autotest/fixtures/outline-fixture.hpp'
const OUTLINE_LONG_MD_FIXTURE_PATH = 'test/autotest/fixtures/outline-long-symbols.md'
const OUTLINE_LONG_JSON_FIXTURE_PATH = 'test/autotest/fixtures/outline-long-symbols.json'
const OUTLINE_VIRTUALIZED_LONG_MD_FIXTURE_PATH = 'test/autotest/fixtures/outline-virtualized-long-symbols.md'
const SVG_DATA_URL_PREFIX = 'data:image/svg+xml;base64,'
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
const SVG_IMAGE_MARKER = 'markdown-preview-dot.svg'
const PNG_IMAGE_MARKER = 'test-preview.png'

export async function testProjectEditorMarkdownNavigation(ctx: AutotestContext): Promise<TestResult[]> {
  const { assert, cancelled, openFileInEditor, reopenProjectEditor, sleep, waitFor } = ctx
  const results: TestResult[] = []
  const record = (name: string, ok: boolean, detail?: Record<string, unknown>) => {
    assert(name, ok, detail)
    results.push({ name, ok, detail })
  }

  const getApi = () => window.__onwardProjectEditorDebug
  const hasExpectedImageSource = (html: string, sources: string[], dataPrefix: string, fileMarker: string) => {
    return (
      html.includes(`src="${dataPrefix}`) ||
      html.includes(fileMarker) ||
      sources.some((source) => source.startsWith(dataPrefix) || source.includes(fileMarker))
    )
  }
  const waitForMarkdownFile = async (label: string, filePath: string, text: string) => {
    return waitFor(
      label,
      () => {
        const current = getApi()
        if (!current?.isOpen?.()) return false
        if (current?.getActiveFilePath?.() !== filePath) return false
        if (!current?.isMarkdownPreviewVisible?.()) return false
        if (current?.isMarkdownRenderPending?.()) return false
        const html = current?.getMarkdownRenderedHtml?.() ?? ''
        return html.includes(text)
      },
      15000,
      120
    )
  }

  const fixture = await window.electronAPI.project.readFile(ctx.rootPath, SAMPLE_MARKDOWN_PATH)
  record('PMN-00-fixture-exists', fixture.success, {
    path: SAMPLE_MARKDOWN_PATH,
    error: fixture.success ? null : fixture.error
  })
  if (!fixture.success || cancelled()) return results

  await openFileInEditor(SAMPLE_MARKDOWN_PATH)
  const opened = await waitFor(
    'pmn-open-markdown',
    () => getApi()?.getActiveFilePath?.() === SAMPLE_MARKDOWN_PATH,
    10000
  )
  record('PMN-01-open-markdown-file', opened, {
    actual: getApi()?.getActiveFilePath?.() ?? null
  })
  if (!opened || cancelled()) return results

  const rendered = await waitFor(
    'pmn-markdown-rendered',
    () => {
      const api = getApi()
      if (!api?.isOpen?.()) return false
      if (!api?.isMarkdownPreviewVisible?.()) return false
      if (api?.isMarkdownRenderPending?.()) return false
      const html = api?.getMarkdownRenderedHtml?.() ?? ''
      return html.includes('Deep Learning Math Foundations') && html.length > 1000
    },
    15000,
    120
  )
  record('PMN-02-markdown-preview-rendered', rendered, {
    renderPending: getApi()?.isMarkdownRenderPending?.(),
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0
  })
  if (!rendered || cancelled()) return results

  getApi()?.setSidebarMode?.('files')
  getApi()?.setFileBrowserCollapsed?.(false)
  getApi()?.setOutlineVisible?.(true)

  const outlineReady = await waitFor(
    'pmn-outline-ready',
    () => {
      const api = getApi()
      return Boolean(api?.isOutlineVisible?.() && (api?.getOutlineSymbolCount?.() ?? 0) >= 3)
    },
    8000,
    100
  )
  record('PMN-03-outline-symbols-loaded', outlineReady, {
    outlineVisible: getApi()?.isOutlineVisible?.() ?? false,
    symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0
  })
  if (!outlineReady || cancelled()) return results

  const canCollapseFileBrowser = Boolean(
    getApi()?.setFileBrowserCollapsed &&
    getApi()?.isFileBrowserCollapsed &&
    getApi()?.getFileBrowserPanelState
  )
  record('PMN-03b-file-browser-collapse-api-available', canCollapseFileBrowser)
  if (canCollapseFileBrowser) {
    getApi()?.setFileBrowserCollapsed?.(false)
    const expandedBeforeCollapse = await waitFor(
      'pmn-file-browser-expanded-before-collapse',
      () => getApi()?.isFileBrowserCollapsed?.() === false && getApi()?.getFileBrowserPanelState?.().hasTree === true,
      3000,
      80
    )
    getApi()?.setFileBrowserCollapsed?.(true)
    const collapsed = await waitFor(
      'pmn-file-browser-collapsed',
      () => {
        const state = getApi()?.getFileBrowserPanelState?.()
        return Boolean(
          getApi()?.isFileBrowserCollapsed?.() === true &&
          state?.collapsed &&
          state.hasRestoreButton &&
          !state.hasTree &&
          !state.hasResizer &&
          state.sidebarWidth <= 42
        )
      },
      3000,
      80
    )
    const collapsedState = getApi()?.getFileBrowserPanelState?.() ?? null
    record('PMN-03c-file-browser-collapses', Boolean(expandedBeforeCollapse && collapsed), {
      expandedBeforeCollapse,
      collapsedState
    })
    getApi()?.setFileBrowserCollapsed?.(false)
    const expanded = await waitFor(
      'pmn-file-browser-expanded-after-collapse',
      () => {
        const state = getApi()?.getFileBrowserPanelState?.()
        return Boolean(
          getApi()?.isFileBrowserCollapsed?.() === false &&
          state?.hasTree &&
          state.hasResizer &&
          state.sidebarWidth >= 180
        )
      },
      3000,
      80
    )
    record('PMN-03d-file-browser-expands', expanded, {
      expandedState: getApi()?.getFileBrowserPanelState?.() ?? null
    })
    if (!expanded || cancelled()) return results
  }

  // Outline rows and the file tree must render at the same font size: both inherit
  // --project-editor-font-size from the ProjectEditor modal root, so the two sidebars
  // stay visually consistent and move together when the editor font-size setting changes.
  const sidebarFontMatched = await waitFor(
    'pmn-sidebar-font-size-parity',
    () => {
      const tree = document.querySelector<HTMLElement>('.project-editor-tree')
      const outlineItem = document.querySelector<HTMLElement>('.outline-panel-item')
      if (!tree || !outlineItem) return false
      return getComputedStyle(tree).fontSize === getComputedStyle(outlineItem).fontSize
    },
    3000,
    80
  )
  const treeEl = document.querySelector<HTMLElement>('.project-editor-tree')
  const outlineItemEl = document.querySelector<HTMLElement>('.outline-panel-item')
  record('PMN-03e-sidebar-font-size-parity', sidebarFontMatched, {
    treeFontSize: treeEl ? getComputedStyle(treeEl).fontSize : null,
    outlineItemFontSize: outlineItemEl ? getComputedStyle(outlineItemEl).fontSize : null,
    modalVariable: (() => {
      const modal = document.querySelector<HTMLElement>('.project-editor-modal')
      return modal ? getComputedStyle(modal).getPropertyValue('--project-editor-font-size').trim() : null
    })()
  })
  if (!sidebarFontMatched || cancelled()) return results

  const highlightFixture = await window.electronAPI.project.readFile(ctx.rootPath, HIGHLIGHT_FIXTURE_PATH)
  record('PMN-04-highlight-fixture-exists', highlightFixture.success, {
    path: HIGHLIGHT_FIXTURE_PATH,
    error: highlightFixture.success ? null : highlightFixture.error
  })
  if (!highlightFixture.success || cancelled()) return results

  await getApi()?.openFileByPath?.(HIGHLIGHT_FIXTURE_PATH)
  const highlightRendered = await waitFor(
    'pmn-highlight-rendered',
    () => {
      const current = getApi()
      if (!current?.isOpen?.()) return false
      if (current?.getActiveFilePath?.() !== HIGHLIGHT_FIXTURE_PATH) return false
      if (!current?.isMarkdownPreviewVisible?.()) return false
      if (current?.isMarkdownRenderPending?.()) return false
      const html = current?.getMarkdownRenderedHtml?.() ?? ''
      return html.includes('Complex System Architecture Document') && html.includes('class="hljs') && /hljs-[^"']+/.test(html)
    },
    15000,
    120
  )
  record('PMN-05-markdown-code-highlight-rendered', highlightRendered, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0,
    hasHljsRoot: (getApi()?.getMarkdownRenderedHtml?.() ?? '').includes('class="hljs'),
    hasHljsToken: /hljs-[^"']+/.test(getApi()?.getMarkdownRenderedHtml?.() ?? '')
  })
  if (!highlightRendered || cancelled()) return results

  const imageFixture = await window.electronAPI.project.readFile(ctx.rootPath, IMAGE_FIXTURE_PATH)
  record('PMN-06-image-fixture-exists', imageFixture.success, {
    path: IMAGE_FIXTURE_PATH,
    error: imageFixture.success ? null : imageFixture.error
  })
  if (!imageFixture.success || cancelled()) return results

  await getApi()?.openFileByPath?.(IMAGE_FIXTURE_PATH)
  const imageRendered = await waitFor(
    'pmn-image-rendered',
    () => {
      const current = getApi()
      if (!current?.isOpen?.()) return false
      if (current?.getActiveFilePath?.() !== IMAGE_FIXTURE_PATH) return false
      if (!current?.isMarkdownPreviewVisible?.()) return false
      if (current?.isMarkdownRenderPending?.()) return false
      const html = current?.getMarkdownRenderedHtml?.() ?? ''
      const imageState = current?.getMarkdownPreviewImageState?.()
      const sources = imageState?.sources ?? []
      return (
        html.includes('AUTOTEST_IMAGE_ORIGINAL') &&
        html.includes('<img') &&
        hasExpectedImageSource(html, sources, SVG_DATA_URL_PREFIX, SVG_IMAGE_MARKER) &&
        hasExpectedImageSource(html, sources, PNG_DATA_URL_PREFIX, PNG_IMAGE_MARKER) &&
        (imageState?.count ?? 0) >= 2 &&
        (imageState?.loadedCount ?? 0) >= 2 &&
        (imageState?.brokenCount ?? 0) === 0
      )
    },
    15000,
    120
  )
  const imageRenderedHtml = getApi()?.getMarkdownRenderedHtml?.() ?? ''
  const imageRenderedState = getApi()?.getMarkdownPreviewImageState?.()
  const imageRenderedSources = imageRenderedState?.sources ?? []
  record('PMN-07-markdown-image-rendered', imageRendered, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: imageRenderedHtml.length,
    hasImageTag: imageRenderedHtml.includes('<img'),
    hasSvgPreviewImage: hasExpectedImageSource(imageRenderedHtml, imageRenderedSources, SVG_DATA_URL_PREFIX, SVG_IMAGE_MARKER),
    hasPngPreviewImage: hasExpectedImageSource(imageRenderedHtml, imageRenderedSources, PNG_DATA_URL_PREFIX, PNG_IMAGE_MARKER),
    imageState: imageRenderedState ?? null
  })
  if (!imageRendered || cancelled()) return results

  const canEditMarkdown = Boolean(getApi()?.setEditorContent)
  record('PMN-08-markdown-editor-content-api-available', canEditMarkdown)
  if (!canEditMarkdown || cancelled()) return results

  const editedImageContent = `${getApi()?.getEditorContent?.() ?? ''}\n\nAUTOTEST_IMAGE_EDITED\n`
  getApi()?.setEditorContent?.(editedImageContent)
  const imageStillRenderedAfterEdit = await waitFor(
    'pmn-image-rendered-after-edit',
    () => {
      const current = getApi()
      if (!current?.isOpen?.()) return false
      if (current?.getActiveFilePath?.() !== IMAGE_FIXTURE_PATH) return false
      if (current?.isMarkdownRenderPending?.()) return false
      const html = current?.getMarkdownRenderedHtml?.() ?? ''
      const imageState = current?.getMarkdownPreviewImageState?.()
      const sources = imageState?.sources ?? []
      return (
        html.includes('AUTOTEST_IMAGE_EDITED') &&
        html.includes('<img') &&
        hasExpectedImageSource(html, sources, SVG_DATA_URL_PREFIX, SVG_IMAGE_MARKER) &&
        hasExpectedImageSource(html, sources, PNG_DATA_URL_PREFIX, PNG_IMAGE_MARKER) &&
        (imageState?.count ?? 0) >= 2 &&
        (imageState?.loadedCount ?? 0) >= 2 &&
        (imageState?.brokenCount ?? 0) === 0
      )
    },
    15000,
    120
  )
  const editedImageHtml = getApi()?.getMarkdownRenderedHtml?.() ?? ''
  const editedImageState = getApi()?.getMarkdownPreviewImageState?.()
  const editedImageSources = editedImageState?.sources ?? []
  record('PMN-09-markdown-image-persists-after-edit', imageStillRenderedAfterEdit, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: editedImageHtml.length,
    hasEditedMarker: editedImageHtml.includes('AUTOTEST_IMAGE_EDITED'),
    hasImageTag: editedImageHtml.includes('<img'),
    hasSvgPreviewImage: hasExpectedImageSource(editedImageHtml, editedImageSources, SVG_DATA_URL_PREFIX, SVG_IMAGE_MARKER),
    hasPngPreviewImage: hasExpectedImageSource(editedImageHtml, editedImageSources, PNG_DATA_URL_PREFIX, PNG_IMAGE_MARKER),
    imageState: editedImageState ?? null
  })
  if (!imageStillRenderedAfterEdit || cancelled()) return results

  await getApi()?.openFileByPath?.(SAMPLE_MARKDOWN_PATH)
  const sampleRestored = await waitFor(
    'pmn-sample-restored',
    () => {
      const current = getApi()
      if (!current?.isOpen?.()) return false
      if (current?.getActiveFilePath?.() !== SAMPLE_MARKDOWN_PATH) return false
      if (!current?.isMarkdownPreviewVisible?.()) return false
      if (current?.isMarkdownRenderPending?.()) return false
      const html = current?.getMarkdownRenderedHtml?.() ?? ''
      return html.includes('Deep Learning Math Foundations')
    },
    15000,
    120
  )
  record('PMN-10-sample-markdown-restored', sampleRestored, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0
  })
  if (!sampleRestored || cancelled()) return results

  const api = getApi()
  const canToggleEditor = Boolean(
    api?.setMarkdownEditorVisible &&
    api?.setMarkdownPreviewVisible &&
    api?.isMarkdownEditorVisible
  )
  record('PMN-11-editor-visibility-api-available', canToggleEditor)
  if (!canToggleEditor || cancelled()) return results

  const canManageOutline = Boolean(
    api?.setOutlineVisible &&
    api?.getOutlineScrollTop &&
    api?.scrollOutlineToFraction &&
    api?.clickOutlineItemByName
  )
  record('PMN-12-outline-memory-api-available', canManageOutline)

  let savedMarkdownOutlineScroll = 0
  if (canManageOutline) {
    await getApi()?.openFileByPath?.(OUTLINE_SCROLL_FIXTURE_PATH)
    const highlightOutlineReady = await waitFor(
      'pmn-highlight-outline-ready',
      () => {
        const current = getApi()
        if (!current?.isOpen?.()) return false
        if (current?.getActiveFilePath?.() !== OUTLINE_SCROLL_FIXTURE_PATH) return false
        if (!current?.isMarkdownPreviewVisible?.()) return false
        if (current?.isMarkdownRenderPending?.()) return false
        const html = current?.getMarkdownRenderedHtml?.() ?? ''
        return (
          html.includes(OUTLINE_SCROLL_FIXTURE_TEXT) &&
          (current?.getOutlineSymbolCount?.() ?? 0) >= OUTLINE_SCROLL_MIN_SYMBOLS
        )
      },
      15000,
      120
    )
    record('PMN-13-highlight-outline-ready', highlightOutlineReady, {
      activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
      symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0,
      minSymbols: OUTLINE_SCROLL_MIN_SYMBOLS
    })
    if (!highlightOutlineReady || cancelled()) return results

    api?.setOutlineVisible?.(true)
    let markdownOutlineScrolled = false
    const markdownOutlineScrollCaptured = await waitFor(
      'pmn-markdown-outline-scroll-captured-ready',
      () => {
        const current = getApi()
        if (current?.isOutlineVisible?.() !== true) return false
        if ((current?.getOutlineSymbolCount?.() ?? 0) <= 0) return false
        const maxScroll = current?.getOutlineScrollMax?.() ?? 0
        if (maxScroll <= 40) return true
        markdownOutlineScrolled = Boolean(current?.scrollOutlineToFraction?.(0.88))
        savedMarkdownOutlineScroll = current?.getOutlineScrollTop?.() ?? 0
        return markdownOutlineScrolled && savedMarkdownOutlineScroll > 40
      },
      5000,
      80
    )
    savedMarkdownOutlineScroll = getApi()?.getOutlineScrollTop?.() ?? savedMarkdownOutlineScroll
    record('PMN-14-markdown-outline-scroll-captured', markdownOutlineScrollCaptured, {
      outlineScrolled: markdownOutlineScrolled,
      scrollTop: Math.round(savedMarkdownOutlineScroll),
      outlineScrollHeight: getApi()?.getOutlineScrollHeight?.() ?? null,
      outlineScrollMax: getApi()?.getOutlineScrollMax?.() ?? null,
      symbolCount: getApi()?.getOutlineSymbolCount?.() ?? null
    })

    api?.setOutlineVisible?.(false)
    const outlineHidden = await waitFor(
      'pmn-outline-hidden',
      () => getApi()?.isOutlineVisible?.() === false,
      3000,
      60
    )
    record('PMN-15-markdown-outline-can-close', outlineHidden, {
      outlineVisible: getApi()?.isOutlineVisible?.()
    })

    api?.setOutlineVisible?.(true)
    const markdownOutlineRestored = await waitFor(
      'pmn-markdown-outline-restored',
      () => {
        const current = getApi()
        const scrollTop = current?.getOutlineScrollTop?.() ?? 0
        return current?.isOutlineVisible?.() === true && Math.abs(scrollTop - savedMarkdownOutlineScroll) <= 40
      },
      5000,
      80
    )
    record('PMN-16-markdown-outline-restores-after-toggle', markdownOutlineRestored, {
      savedScrollTop: Math.round(savedMarkdownOutlineScroll),
      restoredScrollTop: Math.round(getApi()?.getOutlineScrollTop?.() ?? 0)
    })

    await getApi()?.openFileByPath?.(SAMPLE_MARKDOWN_PATH)
    const sampleAfterOutlineTest = await waitForMarkdownFile('pmn-sample-after-outline-test', SAMPLE_MARKDOWN_PATH, 'Deep Learning Math Foundations')
    record('PMN-17-sample-after-outline-test', sampleAfterOutlineTest, {
      activeFilePath: getApi()?.getActiveFilePath?.() ?? null
    })
    if (!sampleAfterOutlineTest || cancelled()) return results
  }
  if (cancelled()) return results

  const codeOutlineFixture = await window.electronAPI.project.readFile(ctx.rootPath, CODE_OUTLINE_FIXTURE_PATH)
  record('PMN-18-code-outline-fixture-exists', codeOutlineFixture.success, {
    path: CODE_OUTLINE_FIXTURE_PATH,
    error: codeOutlineFixture.success ? null : codeOutlineFixture.error
  })
  if (!codeOutlineFixture.success || cancelled()) return results

  await getApi()?.openFileByPath?.(CODE_OUTLINE_FIXTURE_PATH)
  const codeOutlineReady = await waitFor(
    'pmn-code-outline-ready',
    () => {
      const current = getApi()
      return Boolean(
        current?.getActiveFilePath?.() === CODE_OUTLINE_FIXTURE_PATH &&
        current?.isOutlineVisible?.() &&
        (current?.getOutlineSymbolCount?.() ?? 0) >= 5
      )
    },
    12000,
    120
  )
  record('PMN-19-code-outline-symbols-loaded', codeOutlineReady, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0
  })
  if (!codeOutlineReady || cancelled()) return results

  if (canManageOutline) {
    const codeOutlineScrolled = Boolean(getApi()?.scrollOutlineToFraction?.(0.7))
    await sleep(220)
    const savedCodeOutlineScroll = getApi()?.getOutlineScrollTop?.() ?? 0
    record('PMN-20-code-outline-scroll-captured', codeOutlineScrolled && savedCodeOutlineScroll >= 0, {
      scrollTop: Math.round(savedCodeOutlineScroll)
    })

    await getApi()?.openFileByPath?.(SAMPLE_MARKDOWN_PATH)
    const sampleVisibleAgain = await waitForMarkdownFile('pmn-sample-visible-again', SAMPLE_MARKDOWN_PATH, 'Deep Learning Math Foundations')
    record('PMN-21-sample-visible-again', sampleVisibleAgain, {
      activeFilePath: getApi()?.getActiveFilePath?.() ?? null
    })
    if (!sampleVisibleAgain || cancelled()) return results

    await getApi()?.openFileByPath?.(CODE_OUTLINE_FIXTURE_PATH)
    const codeOutlineRestored = await waitFor(
      'pmn-code-outline-restored',
      () => {
        const current = getApi()
        const scrollTop = current?.getOutlineScrollTop?.() ?? 0
        return current?.getActiveFilePath?.() === CODE_OUTLINE_FIXTURE_PATH && Math.abs(scrollTop - savedCodeOutlineScroll) <= 40
      },
      8000,
      100
    )
    record('PMN-22-code-outline-restores-after-file-switch', codeOutlineRestored, {
      savedScrollTop: Math.round(savedCodeOutlineScroll),
      restoredScrollTop: Math.round(getApi()?.getOutlineScrollTop?.() ?? 0)
    })
    if (!codeOutlineRestored || cancelled()) return results
  }

  await getApi()?.openFileByPath?.(SAMPLE_MARKDOWN_PATH)
  const sampleReadyAgain = await waitForMarkdownFile('pmn-sample-ready-again', SAMPLE_MARKDOWN_PATH, 'Deep Learning Math Foundations')
  record('PMN-23-sample-ready-again', sampleReadyAgain, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0
  })
  if (!sampleReadyAgain || cancelled()) return results

  api?.setMarkdownEditorVisible?.(false)
  const editorHidden = await waitFor(
    'pmn-editor-hidden',
    () => {
      const current = getApi()
      return current?.isMarkdownEditorVisible?.() === false && current?.isMarkdownPreviewVisible?.() === true
    },
    4000,
    80
  )
  record('PMN-24-markdown-read-mode-keeps-preview-open', editorHidden, {
    editorVisible: getApi()?.isMarkdownEditorVisible?.(),
    previewVisible: getApi()?.isMarkdownPreviewVisible?.()
  })
  if (!editorHidden || cancelled()) return results

  const canOpenPreviewSearch = Boolean(api?.setPreviewSearchOpen && api?.isPreviewSearchOpen)
  record('PMN-25-preview-search-api-available', canOpenPreviewSearch)
  if (canOpenPreviewSearch) {
    api?.setPreviewSearchOpen?.(true)
    const searchOpened = await waitFor(
      'pmn-preview-search-opened',
      () => getApi()?.isPreviewSearchOpen?.() === true,
      3000,
      60
    )
    record('PMN-26-preview-search-opened', searchOpened, {
      previewSearchOpen: getApi()?.isPreviewSearchOpen?.()
    })
  }

  const canUsePreviewOutline = Boolean(
    api?.setOutlineTarget &&
    api?.getOutlineTarget &&
    api?.getOutlineEffectiveTarget &&
    api?.scrollPreviewToFraction &&
    api?.getPreviewActiveSlug &&
    api?.clickOutlineItemByName
  )
  record('PMN-27-preview-outline-api-available', canUsePreviewOutline)
  if (canUsePreviewOutline) {
    const sampleOutlineReadyForPreviewTarget = await waitFor(
      'pmn-sample-outline-ready-for-preview-target',
      () => {
        const current = getApi()
        return Boolean(
          current?.getActiveFilePath?.() === SAMPLE_MARKDOWN_PATH &&
          current?.isOutlineVisible?.() &&
          (current?.getOutlineSymbolCount?.() ?? 0) >= 3
        )
      },
      5000,
      80
    )
    record('PMN-28-sample-outline-ready-for-preview-target', sampleOutlineReadyForPreviewTarget, {
      activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
      symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0
    })
    if (!sampleOutlineReadyForPreviewTarget || cancelled()) return results

    const beforeSlug = getApi()?.getPreviewActiveSlug?.() ?? null
    const previewScrollBeforeTrack = getApi()?.getPreviewScrollTop?.() ?? 0
    const previewScrollHeightBeforeTrack = getApi()?.getPreviewScrollHeight?.() ?? 0
    const previewTargetFraction = previewScrollBeforeTrack > previewScrollHeightBeforeTrack * 0.5 ? 0.2 : 0.8
    api?.setOutlineTarget?.('preview')
    api?.scrollPreviewToFraction?.(previewTargetFraction)
    const previewTracked = await waitFor(
      'pmn-preview-outline-tracked',
      () => {
        const current = getApi()
        const scrollTop = current?.getPreviewScrollTop?.() ?? 0
        return current?.getOutlineTarget?.() === 'preview' && Math.abs(scrollTop - previewScrollBeforeTrack) > 40
      },
      4000,
      80
    )
    const afterSlug = getApi()?.getPreviewActiveSlug?.() ?? null
    record('PMN-29-preview-scroll-updates-active-heading', previewTracked, {
      beforeSlug,
      afterSlug,
      previewTargetFraction,
      previewScrollBeforeTrack: Math.round(previewScrollBeforeTrack),
      previewScrollAfterTrack: Math.round(getApi()?.getPreviewScrollTop?.() ?? 0),
      outlineTarget: getApi()?.getOutlineTarget?.()
    })

    const previewTargetBeforeClick = getApi()?.getOutlineEffectiveTarget?.() ?? null
    const previewScrollBeforeClick = getApi()?.getPreviewScrollTop?.() ?? 0
    const clickedPreviewHeading = Boolean(getApi()?.clickOutlineItemByName?.('Mixed Narrative'))
    const previewFallbackWorked = await waitFor(
      'pmn-preview-heading-fallback',
      () => {
        const current = getApi()
        const scrollTop = current?.getPreviewScrollTop?.() ?? 0
        return current?.getOutlineEffectiveTarget?.() === 'preview' && Math.abs(scrollTop - previewScrollBeforeClick) > 40
      },
      5000,
      80
    )
    record('PMN-30-outline-falls-back-to-preview-when-editor-hidden', clickedPreviewHeading && previewFallbackWorked, {
      clickedPreviewHeading,
      effectiveTarget: getApi()?.getOutlineEffectiveTarget?.() ?? null,
      effectiveTargetBeforeClick: previewTargetBeforeClick,
      previewScrollBeforeClick: Math.round(previewScrollBeforeClick),
      previewScrollAfterClick: Math.round(getApi()?.getPreviewScrollTop?.() ?? 0)
    })
  }
  if (cancelled()) return results

  api?.setMarkdownEditorVisible?.(true)
  const editorRestoredBeforePreviewClose = await waitFor(
    'pmn-editor-restored-before-preview-close',
    () => getApi()?.isMarkdownEditorVisible?.() === true && getApi()?.isMarkdownPreviewVisible?.() === true,
    3000,
    60
  )
  record('PMN-31-markdown-editor-restored-before-preview-close', editorRestoredBeforePreviewClose, {
    editorVisible: getApi()?.isMarkdownEditorVisible?.(),
    previewVisible: getApi()?.isMarkdownPreviewVisible?.()
  })
  if (!editorRestoredBeforePreviewClose || cancelled()) return results

  api?.setMarkdownPreviewVisible?.(false)
  const previewHidden = await waitFor(
    'pmn-preview-hidden',
    () => {
      const current = getApi()
      return current?.isMarkdownPreviewVisible?.() === false && current?.isMarkdownEditorVisible?.() === true
    },
    4000,
    80
  )
  record('PMN-32-markdown-edit-mode-can-hide-preview', previewHidden, {
    editorVisible: getApi()?.isMarkdownEditorVisible?.(),
    previewVisible: getApi()?.isMarkdownPreviewVisible?.()
  })
  if (!previewHidden || cancelled()) return results

  if (canUsePreviewOutline) {
    api?.setOutlineTarget?.('preview')
    api?.setCursorPosition?.(1, 1)
    const editorTargetBeforeClick = getApi()?.getOutlineEffectiveTarget?.() ?? null
    const clickedEditorHeading = Boolean(getApi()?.clickOutlineItemByName?.('Display Equations'))
    const editorFallbackWorked = await waitFor(
      'pmn-editor-heading-fallback',
      () => {
        const current = getApi()
        const line = current?.getCursorPosition?.()?.lineNumber ?? 0
        return current?.getOutlineEffectiveTarget?.() === 'editor' && line >= 40
      },
      5000,
      80
    )
    record('PMN-33-outline-falls-back-to-editor-when-preview-hidden', clickedEditorHeading && editorFallbackWorked, {
      effectiveTarget: getApi()?.getOutlineEffectiveTarget?.() ?? null,
      effectiveTargetBeforeClick: editorTargetBeforeClick,
      cursor: getApi()?.getCursorPosition?.() ?? null
    })
  }
  if (cancelled()) return results

  api?.setMarkdownPreviewVisible?.(true)
  const previewRestored = await waitForMarkdownFile('pmn-preview-restored', SAMPLE_MARKDOWN_PATH, 'Deep Learning Math Foundations')
  record('PMN-34-markdown-preview-restored', previewRestored, {
    previewVisible: getApi()?.isMarkdownPreviewVisible?.(),
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0
  })
  if (!previewRestored || cancelled()) return results

  const codeWrapFixture = await window.electronAPI.project.readFile(ctx.rootPath, CODE_WRAP_FIXTURE_PATH)
  record('PMN-35-code-wrap-fixture-exists', codeWrapFixture.success, {
    path: CODE_WRAP_FIXTURE_PATH,
    error: codeWrapFixture.success ? null : codeWrapFixture.error
  })
  if (!codeWrapFixture.success || cancelled()) return results

  await getApi()?.openFileByPath?.(CODE_WRAP_FIXTURE_PATH)
  const codeWrapRendered = await waitForMarkdownFile('pmn-code-wrap-rendered', CODE_WRAP_FIXTURE_PATH, 'Markdown Code Wrap Fixture')
  record('PMN-36-code-wrap-markdown-rendered', codeWrapRendered, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null,
    htmlLength: getApi()?.getMarkdownRenderedHtml?.().length ?? 0
  })
  if (!codeWrapRendered || cancelled()) return results

  const canToggleCodeWrap = Boolean(
    api?.isMarkdownCodeWrapEnabled &&
    api?.setMarkdownCodeWrapEnabled &&
    api?.getMarkdownCodeWrapState
  )
  record('PMN-37-code-wrap-api-available', canToggleCodeWrap)
  if (canToggleCodeWrap) {
    api?.setMarkdownCodeWrapEnabled?.(false)
    const wrapDisabled = await waitFor(
      'pmn-code-wrap-disabled',
      () => {
        const state = getApi()?.getMarkdownCodeWrapState?.()
        return Boolean(
          state &&
          state.enabled === false &&
          state.blockWhiteSpace !== 'pre-wrap' &&
          state.inlineOverflowWrap !== 'anywhere'
        )
      },
      4000,
      80
    )
    record('PMN-38-code-wrap-disabled-state', wrapDisabled, {
      state: getApi()?.getMarkdownCodeWrapState?.() ?? null
    })
    if (cancelled()) return results

    api?.setMarkdownCodeWrapEnabled?.(true)
    const wrapEnabled = await waitFor(
      'pmn-code-wrap-enabled',
      () => {
        const state = getApi()?.getMarkdownCodeWrapState?.()
        return Boolean(
          state &&
          state.enabled === true &&
          state.blockWhiteSpace === 'pre-wrap' &&
          state.blockOverflowWrap === 'anywhere' &&
          state.inlineOverflowWrap === 'anywhere'
        )
      },
      4000,
      80
    )
    record('PMN-39-code-wrap-updates-inline-and-block-code', wrapEnabled, {
      state: getApi()?.getMarkdownCodeWrapState?.() ?? null
    })
    if (!wrapEnabled || cancelled()) return results
  }

  const reopened = await reopenProjectEditor('pmn-reopen-project-editor')
  record('PMN-40-project-editor-reopened', reopened)
  if (!reopened || cancelled()) return results

  await getApi()?.openFileByPath?.(CODE_WRAP_FIXTURE_PATH)
  const wrapFixtureAfterReopen = await waitForMarkdownFile('pmn-code-wrap-after-reopen', CODE_WRAP_FIXTURE_PATH, 'Markdown Code Wrap Fixture')
  record('PMN-41-code-wrap-fixture-opened-after-reopen', wrapFixtureAfterReopen, {
    activeFilePath: getApi()?.getActiveFilePath?.() ?? null
  })
  if (!wrapFixtureAfterReopen || cancelled()) return results

  if (canToggleCodeWrap) {
    const wrapPersistedAfterReopen = await waitFor(
      'pmn-code-wrap-persisted-after-reopen',
      () => {
        const state = getApi()?.getMarkdownCodeWrapState?.()
        return Boolean(
          getApi()?.isMarkdownCodeWrapEnabled?.() === true &&
          state?.enabled === true &&
          (state?.previewClassName ?? '').includes('code-wrap-enabled')
        )
      },
      4000,
      80
    )
    record('PMN-42-code-wrap-persists-after-project-editor-reopen', wrapPersistedAfterReopen, {
      state: getApi()?.getMarkdownCodeWrapState?.() ?? null
    })
  }

  if (canManageOutline && savedMarkdownOutlineScroll > 0) {
    await getApi()?.openFileByPath?.(OUTLINE_SCROLL_FIXTURE_PATH)
    const highlightAfterReopen = await waitForMarkdownFile(
      'pmn-highlight-after-reopen',
      OUTLINE_SCROLL_FIXTURE_PATH,
      OUTLINE_SCROLL_FIXTURE_TEXT
    )
    record('PMN-43-highlight-opened-after-reopen', highlightAfterReopen, {
      activeFilePath: getApi()?.getActiveFilePath?.() ?? null
    })
    if (!highlightAfterReopen || cancelled()) return results

    const outlineAfterReopen = await waitFor(
      'pmn-outline-after-reopen',
      () => {
        const current = getApi()
        const scrollTop = current?.getOutlineScrollTop?.() ?? 0
        return current?.isOutlineVisible?.() === true && Math.abs(scrollTop - savedMarkdownOutlineScroll) <= 40
      },
      5000,
      80
    )
    record('PMN-44-outline-restores-after-project-editor-reopen', outlineAfterReopen, {
      savedScrollTop: Math.round(savedMarkdownOutlineScroll),
      restoredScrollTop: Math.round(getApi()?.getOutlineScrollTop?.() ?? 0)
    })
  }

  // ---- PMN-46..49: Outline long symbol wrapping, JSON detail stacking, deep indent cap, and variable-height virtualization ----
  const measureOutlineRows = (selector: string) => {
    const tree = document.querySelector<HTMLElement>('.outline-panel .outline-panel-tree')
    if (!tree) return null
    const items = Array.from(tree.querySelectorAll<HTMLElement>(selector))
    const rects = items.map((el) => {
      const rect = el.getBoundingClientRect()
      const nameEl = el.querySelector<HTMLElement>('.outline-panel-item-name')
      const detailEl = el.querySelector<HTMLElement>('.outline-panel-item-detail')
      const iconEl = el.querySelector<HTMLElement>('.outline-panel-item-icon')
      return {
        el,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        width: rect.width,
        title: el.getAttribute('title') ?? '',
        name: nameEl?.textContent?.trim() ?? '',
        nameRect: nameEl ? nameEl.getBoundingClientRect() : null,
        nameStyle: nameEl ? getComputedStyle(nameEl) : null,
        detailRect: detailEl ? detailEl.getBoundingClientRect() : null,
        detailStyle: detailEl ? getComputedStyle(detailEl) : null,
        iconRect: iconEl ? iconEl.getBoundingClientRect() : null
      }
    }).sort((a, b) => a.top - b.top)
    let maxOverlapPx = 0
    for (let i = 0; i + 1 < rects.length; i += 1) {
      const overlap = rects[i].bottom - rects[i + 1].top
      if (overlap > maxOverlapPx) maxOverlapPx = overlap
    }
    return {
      tree,
      clientWidth: tree.clientWidth,
      scrollWidth: tree.scrollWidth,
      virtualized: tree.classList.contains('virtualized'),
      rects,
      maxOverlapPx
    }
  }

  // PMN-46: Long Markdown headings (multi-word + unbroken identifier/URL + CJK) wrap cleanly with hanging indent.
  api?.setOutlineVisible?.(true)
  await getApi()?.openFileByPath?.(OUTLINE_LONG_MD_FIXTURE_PATH)
  const longMdOutlineReady = await waitFor(
    'pmn-outline-long-md-ready',
    () => {
      const current = getApi()
      if (current?.getActiveFilePath?.() !== OUTLINE_LONG_MD_FIXTURE_PATH) return false
      if (current?.isOutlineVisible?.() !== true) return false
      const items = document.querySelectorAll('.outline-panel .outline-panel-item')
      return items.length >= 7
    },
    12000,
    100
  )
  await sleep(120)
  const longMdMeasure = longMdOutlineReady ? measureOutlineRows('.outline-panel-item') : null
  const shortHeadingRow = longMdMeasure?.rects.find((r) => r.name === 'Short Baseline Heading') ?? null
  const longMultiWordRow = longMdMeasure?.rects.find((r) => r.name.startsWith('This Is An Extremely Long Markdown')) ?? null
  const longUnbrokenRow = longMdMeasure?.rects.find((r) => r.name.startsWith('supercalifragilisticexpialidocious_')) ?? null
  const longMdWrapOk = Boolean(
    longMdOutlineReady &&
    longMdMeasure &&
    shortHeadingRow &&
    longMultiWordRow &&
    longUnbrokenRow &&
    longMdMeasure.scrollWidth <= longMdMeasure.clientWidth + 1 &&
    longMdMeasure.maxOverlapPx <= 0.5 &&
    longMultiWordRow.height > shortHeadingRow.height + 8 &&
    longUnbrokenRow.height > shortHeadingRow.height + 8 &&
    longUnbrokenRow.nameStyle?.whiteSpace !== 'nowrap' &&
    longUnbrokenRow.nameStyle?.overflowWrap === 'anywhere' &&
    longMultiWordRow.nameRect &&
    longMultiWordRow.iconRect &&
    longMultiWordRow.nameRect.left >= longMultiWordRow.iconRect.right - 1 &&
    longUnbrokenRow.title.includes(longUnbrokenRow.name)
  )
  record('PMN-46-outline-long-markdown-wraps-cleanly', longMdWrapOk, {
    ready: longMdOutlineReady,
    clientWidth: longMdMeasure?.clientWidth ?? null,
    scrollWidth: longMdMeasure?.scrollWidth ?? null,
    maxOverlapPx: longMdMeasure ? Number(longMdMeasure.maxOverlapPx.toFixed(2)) : null,
    shortHeight: shortHeadingRow ? Math.round(shortHeadingRow.height) : null,
    longMultiWordHeight: longMultiWordRow ? Math.round(longMultiWordRow.height) : null,
    longUnbrokenHeight: longUnbrokenRow ? Math.round(longUnbrokenRow.height) : null,
    overflowWrap: longUnbrokenRow?.nameStyle?.overflowWrap ?? null
  })
  if (cancelled()) return results

  // PMN-47: JSON outline with long name + long scalar detail + 10-level deep nesting.
  await getApi()?.openFileByPath?.(OUTLINE_LONG_JSON_FIXTURE_PATH)
  const longJsonOutlineReady = await waitFor(
    'pmn-outline-long-json-ready',
    () => {
      const current = getApi()
      if (current?.getActiveFilePath?.() !== OUTLINE_LONG_JSON_FIXTURE_PATH) return false
      if (current?.isOutlineVisible?.() !== true) return false
      const items = document.querySelectorAll('.outline-panel .outline-panel-item')
      return items.length >= 10
    },
    12000,
    100
  )
  await sleep(150)
  const longJsonMeasure = longJsonOutlineReady ? measureOutlineRows('.outline-panel-item') : null
  const longKeyRow = longJsonMeasure?.rects.find((r) => r.name.includes('extremely_long_json_property_key')) ?? null
  const deepKeyRow = longJsonMeasure?.rects.find((r) => r.name.includes('deeply_nested_tenth_level_property_name')) ?? null
  const detailStackedOk = !longKeyRow?.detailRect || Boolean(
    longKeyRow.nameRect &&
    longKeyRow.detailRect.top >= longKeyRow.nameRect.bottom - 1 &&
    longKeyRow.detailStyle?.whiteSpace === 'nowrap' &&
    longKeyRow.detailStyle?.textOverflow === 'ellipsis' &&
    longKeyRow.detailStyle?.overflow === 'hidden'
  )
  const longJsonOk = Boolean(
    longJsonOutlineReady &&
    longJsonMeasure &&
    longKeyRow &&
    deepKeyRow &&
    longKeyRow.nameRect &&
    deepKeyRow.nameRect &&
    longJsonMeasure.scrollWidth <= longJsonMeasure.clientWidth + 1 &&
    longJsonMeasure.maxOverlapPx <= 0.5 &&
    longKeyRow.nameRect.width >= 80 &&
    deepKeyRow.nameRect.width >= 80 &&
    detailStackedOk
  )
  record('PMN-47-outline-json-detail-and-deep-indent-no-overlap', longJsonOk, {
    ready: longJsonOutlineReady,
    clientWidth: longJsonMeasure?.clientWidth ?? null,
    scrollWidth: longJsonMeasure?.scrollWidth ?? null,
    maxOverlapPx: longJsonMeasure ? Number(longJsonMeasure.maxOverlapPx.toFixed(2)) : null,
    longKeyWidth: longKeyRow?.nameRect ? Math.round(longKeyRow.nameRect.width) : null,
    longKeyHeight: longKeyRow ? Math.round(longKeyRow.height) : null,
    deepKeyWidth: deepKeyRow?.nameRect ? Math.round(deepKeyRow.nameRect.width) : null,
    hasDetail: Boolean(longKeyRow?.detailRect),
    detailStackedOk
  })
  if (cancelled()) return results

  // PMN-48: Virtualized (> 300 rows) outline wraps long headings cleanly with zero vertical overlap at top and mid-scroll.
  await getApi()?.openFileByPath?.(OUTLINE_VIRTUALIZED_LONG_MD_FIXTURE_PATH)
  const virtOutlineReady = await waitFor(
    'pmn-outline-virtualized-ready',
    () => {
      const current = getApi()
      if (current?.getActiveFilePath?.() !== OUTLINE_VIRTUALIZED_LONG_MD_FIXTURE_PATH) return false
      if (current?.isOutlineVisible?.() !== true) return false
      const tree = document.querySelector<HTMLElement>('.outline-panel .outline-panel-tree')
      return Boolean(
        tree?.classList.contains('virtualized') &&
        (current?.getOutlineSymbolCount?.() ?? 0) > 300 &&
        tree.querySelectorAll('.outline-panel-virtual-row').length > 0
      )
    },
    12000,
    100
  )
  await sleep(160)
  const virtTopMeasure = virtOutlineReady ? measureOutlineRows('.outline-panel-virtual-row') : null
  const topMinH = virtTopMeasure && virtTopMeasure.rects.length > 0
    ? Math.min(...virtTopMeasure.rects.map((r) => r.height))
    : 0
  const topMaxH = virtTopMeasure && virtTopMeasure.rects.length > 0
    ? Math.max(...virtTopMeasure.rects.map((r) => r.height))
    : 0

  if (virtOutlineReady) {
    getApi()?.scrollOutlineToFraction?.(0.5)
    await sleep(200)
  }
  const virtMidMeasure = virtOutlineReady ? measureOutlineRows('.outline-panel-virtual-row') : null
  const midMinH = virtMidMeasure && virtMidMeasure.rects.length > 0
    ? Math.min(...virtMidMeasure.rects.map((r) => r.height))
    : 0
  const midMaxH = virtMidMeasure && virtMidMeasure.rects.length > 0
    ? Math.max(...virtMidMeasure.rects.map((r) => r.height))
    : 0

  const virtWrapOk = Boolean(
    virtOutlineReady &&
    virtTopMeasure &&
    virtMidMeasure &&
    virtTopMeasure.virtualized &&
    virtTopMeasure.rects.length > 0 &&
    virtTopMeasure.rects.length <= 120 &&
    virtMidMeasure.rects.length > 0 &&
    virtMidMeasure.rects.length <= 120 &&
    virtTopMeasure.scrollWidth <= virtTopMeasure.clientWidth + 1 &&
    virtMidMeasure.scrollWidth <= virtMidMeasure.clientWidth + 1 &&
    virtTopMeasure.maxOverlapPx <= 0.5 &&
    virtMidMeasure.maxOverlapPx <= 0.5 &&
    topMaxH > topMinH + 8 &&
    midMaxH > midMinH + 8
  )
  record('PMN-48-outline-virtualized-long-symbols-wrap-without-overlap', virtWrapOk, {
    ready: virtOutlineReady,
    symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0,
    topMounted: virtTopMeasure?.rects.length ?? 0,
    midMounted: virtMidMeasure?.rects.length ?? 0,
    topOverlapPx: virtTopMeasure ? Number(virtTopMeasure.maxOverlapPx.toFixed(2)) : null,
    midOverlapPx: virtMidMeasure ? Number(virtMidMeasure.maxOverlapPx.toFixed(2)) : null,
    topHeightRange: [Math.round(topMinH), Math.round(topMaxH)],
    midHeightRange: [Math.round(midMinH), Math.round(midMaxH)]
  })
  if (cancelled()) return results

  // PMN-49: Increasing --project-editor-font-size on a virtualized outline invalidates cached row heights without overlap.
  const modalEl = document.querySelector<HTMLElement>('.project-editor-modal')
  const prevFontVar = modalEl ? modalEl.style.getPropertyValue('--project-editor-font-size') : ''
  let fontResizeOk = false
  let fontResizeDetail: Record<string, unknown> = {}
  try {
    if (virtOutlineReady && modalEl) {
      modalEl.style.setProperty('--project-editor-font-size', '18px')
      const fontApplied = await waitFor(
        'pmn-outline-font-18px-relayout',
        () => {
          const item = document.querySelector<HTMLElement>('.outline-panel .outline-panel-item')
          if (!item || getComputedStyle(item).fontSize !== '18px') return false
          const m = measureOutlineRows('.outline-panel-virtual-row')
          return Boolean(m && m.rects.length > 0 && m.maxOverlapPx <= 0.5)
        },
        4000,
        80
      )
      const resizedMeasure = measureOutlineRows('.outline-panel-virtual-row')
      const resizedItem = document.querySelector<HTMLElement>('.outline-panel .outline-panel-item')
      fontResizeOk = Boolean(
        fontApplied &&
        resizedMeasure &&
        resizedMeasure.rects.length > 0 &&
        resizedMeasure.rects.length <= 120 &&
        resizedMeasure.maxOverlapPx <= 0.5 &&
        resizedMeasure.scrollWidth <= resizedMeasure.clientWidth + 1
      )
      fontResizeDetail = {
        fontApplied,
        computedFontSize: resizedItem ? getComputedStyle(resizedItem).fontSize : null,
        mounted: resizedMeasure?.rects.length ?? 0,
        maxOverlapPx: resizedMeasure ? Number(resizedMeasure.maxOverlapPx.toFixed(2)) : null,
        clientWidth: resizedMeasure?.clientWidth ?? null,
        scrollWidth: resizedMeasure?.scrollWidth ?? null
      }
    }
  } finally {
    if (modalEl) {
      if (prevFontVar) {
        modalEl.style.setProperty('--project-editor-font-size', prevFontVar)
      } else {
        modalEl.style.removeProperty('--project-editor-font-size')
      }
    }
  }
  record('PMN-49-outline-virtualized-font-size-change-recomputes-without-overlap', fontResizeOk, fontResizeDetail)
  if (cancelled()) return results

  // PMN-50..54: Tree-sitter C++ All-Symbols Outline (nested tree, false-positive
  // guards, click jump + inside-body cursor highlight, collapse/expand all,
  // kind filter Macros -> All, and sort mode cycle).
  const cppFixtureRead = await window.electronAPI.project.readFile(ctx.rootPath, CPP_OUTLINE_FIXTURE_PATH)
  if (cppFixtureRead.success) {
    await getApi()?.openFileByPath?.(CPP_OUTLINE_FIXTURE_PATH)
  }
  const cppOutlineReady = Boolean(cppFixtureRead.success) && await waitFor(
    'pmn-cpp-outline-ready',
    () => {
      const current = getApi()
      if (current?.getActiveFilePath?.() !== CPP_OUTLINE_FIXTURE_PATH) return false
      if (current?.isOutlineVisible?.() !== true) return false
      const items = document.querySelectorAll('.outline-panel .outline-panel-item')
      return items.length >= 16
    },
    12000,
    100
  )
  const readVisibleOutlineItems = () =>
    Array.from(document.querySelectorAll<HTMLElement>('.outline-panel .outline-panel-item')).map((el) => ({
      name: el.dataset.outlineItemName ?? el.querySelector('.outline-panel-item-name')?.textContent?.trim() ?? '',
      depth: Number(el.dataset.outlineItemDepth ?? '0'),
      kind: Number(el.dataset.outlineItemKind ?? '-1'),
      active: el.classList.contains('active')
    }))

  const cppItems = cppOutlineReady ? readVisibleOutlineItems() : []
  const cppNames = new Set(cppItems.map((i) => i.name))
  const requiredCppSymbols = [
    'OUTLINE_MAX_FRAMES',
    'OUTLINE_CLAMP',
    'OutlineFrameIndex',
    'OutlineSampleBuffer',
    'kOutlineDefaultSampleRate',
    'g_outline_stat_var',
    'audio::dsp',
    'PipelineState',
    'Running',
    'AudioPipeline',
    '~AudioPipeline',
    'processFrame',
    'operator==',
    'channelCount_',
    'currentState_',
    'freeSignalScore',
    'audio::dsp::AudioPipeline<SampleT>::processFrame'
  ]
  const forbiddenCppSymbols = [
    'FakeCommentOnlyClass',
    'fakeCommentOnlyFunc',
    'FakeRawLiteralClass',
    'fakeRawFunc',
    'OUTLINE_EXPORT',
    'stat',
    'if'
  ]
  const missingCppSymbols = requiredCppSymbols.filter((name) => !cppNames.has(name))
  const falsePositiveCppSymbols = forbiddenCppSymbols.filter((name) => cppNames.has(name))
  const hasNestedDepth =
    cppItems.some((i) => i.name === 'audio::dsp' && i.depth === 0) &&
    cppItems.some((i) => i.name === 'AudioPipeline' && i.depth === 1) &&
    cppItems.some((i) => i.name === 'channelCount_' && i.depth === 2)
  record(
    'PMN-50-cpp-outline-all-symbols-nested',
    cppOutlineReady && missingCppSymbols.length === 0 && falsePositiveCppSymbols.length === 0 && hasNestedDepth,
    {
      ready: cppOutlineReady,
      visibleCount: cppItems.length,
      missingCppSymbols,
      falsePositiveCppSymbols,
      hasNestedDepth
    }
  )
  if (cancelled()) return results

  // PMN-51: Clicking freeSignalScore jumps to its declaration and moving the cursor
  // inside its body (line 52) keeps freeSignalScore highlighted as active.
  let cppJumpOk = false
  let cppBodyActiveOk = false
  let cppCursorAfterJump: { lineNumber: number; column: number } | null = null
  let cppActiveInBody: string | null = null
  if (cppOutlineReady) {
    const clicked = Boolean(getApi()?.clickOutlineItemByName?.('freeSignalScore'))
    if (clicked) {
      cppJumpOk = await waitFor(
        'pmn-cpp-jump-freeSignalScore',
        () => (getApi()?.getCursorPosition?.()?.lineNumber ?? 0) === 49,
        4000,
        80
      )
      cppCursorAfterJump = getApi()?.getCursorPosition?.() ?? null
      getApi()?.setCursorPosition?.(52, 5)
      cppBodyActiveOk = await waitFor(
        'pmn-cpp-active-in-body',
        () => getApi()?.getOutlineActiveItemName?.() === 'freeSignalScore',
        4000,
        80
      )
      cppActiveInBody = getApi()?.getOutlineActiveItemName?.() ?? null
    }
  }
  record('PMN-51-cpp-outline-click-and-body-cursor-active', cppJumpOk && cppBodyActiveOk, {
    cppJumpOk,
    cppBodyActiveOk,
    cppCursorAfterJump,
    cppActiveInBody
  })
  if (cancelled()) return results

  // PMN-52: Collapse All / Expand All button toggles nested C++ tree cleanly.
  let collapseOk = false
  let expandOk = false
  let beforeCollapseCount = cppItems.length
  let afterCollapseCount = 0
  let afterExpandCount = 0
  if (cppOutlineReady) {
    const toggleBtn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-action="toggle-collapse-all"]')
    if (toggleBtn) {
      beforeCollapseCount = readVisibleOutlineItems().length
      toggleBtn.click()
      collapseOk = await waitFor(
        'pmn-cpp-collapse-all',
        () => {
          const btn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-action="toggle-collapse-all"]')
          return btn?.dataset.outlineCollapsedAll === 'true' && readVisibleOutlineItems().length < beforeCollapseCount
        },
        3000,
        60
      )
      afterCollapseCount = readVisibleOutlineItems().length
      toggleBtn.click()
      expandOk = await waitFor(
        'pmn-cpp-expand-all',
        () => {
          const btn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-action="toggle-collapse-all"]')
          return btn?.dataset.outlineCollapsedAll === 'false' && readVisibleOutlineItems().length === beforeCollapseCount
        },
        3000,
        60
      )
      afterExpandCount = readVisibleOutlineItems().length
    }
  }
  record('PMN-52-cpp-outline-collapse-expand-all', collapseOk && expandOk, {
    beforeCollapseCount,
    afterCollapseCount,
    afterExpandCount
  })
  if (cancelled()) return results

  // PMN-53: Kind filter pill (Macros -> All) filters to macros only and restores full set.
  let macrosOnlyOk = false
  let restoreAllOk = false
  let macroVisibleNames: string[] = []
  let restoredCount = 0
  if (cppOutlineReady) {
    const macrosBtn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-category="macros"]')
    const allBtn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-category="all"]')
    if (macrosBtn && allBtn) {
      macrosBtn.click()
      macrosOnlyOk = await waitFor(
        'pmn-cpp-filter-macros',
        () => {
          const items = readVisibleOutlineItems()
          return items.length >= 2 && items.every((i) => i.kind === 26)
        },
        3000,
        60
      )
      macroVisibleNames = readVisibleOutlineItems().map((i) => i.name)
      allBtn.click()
      restoreAllOk = await waitFor(
        'pmn-cpp-filter-all',
        () => readVisibleOutlineItems().length >= 16,
        3000,
        60
      )
      restoredCount = readVisibleOutlineItems().length
    }
  }
  record('PMN-53-cpp-outline-kind-filter-macros-and-all', macrosOnlyOk && restoreAllOk, {
    macroVisibleNames,
    restoredCount
  })
  if (cancelled()) return results

  // PMN-54: Sort toggle cycles position -> name -> kind -> position and reorders visible symbols.
  let sortNameOk = false
  let sortKindOk = false
  let sortResetOk = false
  let topNamesByName: string[] = []
  if (cppOutlineReady) {
    const sortBtn = document.querySelector<HTMLButtonElement>('.outline-panel [data-outline-action="cycle-sort"]')
    if (sortBtn) {
      sortBtn.click()
      sortNameOk = await waitFor(
        'pmn-cpp-sort-name',
        () => {
          if (sortBtn.dataset.outlineSort !== 'name') return false
          const top = readVisibleOutlineItems().filter((i) => i.depth === 0).map((i) => i.name)
          const idxNs = top.indexOf('audio::dsp')
          const idxMacro = top.indexOf('OUTLINE_MAX_FRAMES')
          return idxNs >= 0 && idxMacro >= 0 && idxNs < idxMacro
        },
        3000,
        60
      )
      topNamesByName = readVisibleOutlineItems().filter((i) => i.depth === 0).map((i) => i.name)
      sortBtn.click()
      sortKindOk = await waitFor(
        'pmn-cpp-sort-kind',
        () => sortBtn.dataset.outlineSort === 'kind',
        3000,
        60
      )
      sortBtn.click()
      sortResetOk = await waitFor(
        'pmn-cpp-sort-position',
        () => sortBtn.dataset.outlineSort === 'position',
        3000,
        60
      )
    }
  }
  record('PMN-54-cpp-outline-sort-cycle', sortNameOk && sortKindOk && sortResetOk, {
    sortNameOk,
    sortKindOk,
    sortResetOk,
    topNamesByName: topNamesByName.slice(0, 6)
  })
  if (cancelled()) return results

  await getApi()?.openFileByPath?.(SAMPLE_MARKDOWN_PATH)
  await waitForMarkdownFile('pmn-restore-sample-before-final-check', SAMPLE_MARKDOWN_PATH, 'Deep Learning Math Foundations')

  api?.setPreviewSearchOpen?.(false)
  api?.setOutlineTarget?.('editor')
  api?.setMarkdownCodeWrapEnabled?.(false)
  api?.setMarkdownPreviewVisible?.(true)
  api?.setMarkdownEditorVisible?.(true)
  api?.setOutlineVisible?.(true)
  await sleep(120)

  const editorRestored = await waitFor(
    'pmn-editor-restored',
    () => getApi()?.isMarkdownEditorVisible?.() === true,
    3000,
    60
  )
  record('PMN-45-markdown-editor-restored', editorRestored, {
    editorVisible: getApi()?.isMarkdownEditorVisible?.()
  })

  return results
}
