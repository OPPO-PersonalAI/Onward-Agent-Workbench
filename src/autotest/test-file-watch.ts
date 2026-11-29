/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutotestContext, TestResult } from './types'
import { createTranslator } from '../i18n/core'

export async function testFileWatch(ctx: AutotestContext): Promise<TestResult[]> {
  const { log, sleep, waitFor, assert, rootPath, openFileInEditor, cancelled } = ctx
  const results: TestResult[] = []

  const record = (name: string, ok: boolean, detail?: Record<string, unknown>) => {
    assert(name, ok, detail)
    results.push({ name, ok, detail })
  }

  const getApi = () => window.__onwardProjectEditorDebug
  const originalLocale = getApi()?.getLocaleForAutotest?.() ?? 'en'

  const stamp = Date.now()
  const tempFile = `onward-autotest-file-watch-${stamp}.md`
  const tempFile2 = `onward-autotest-file-watch-switch-${stamp}.md`
  const atomicTmpFile = `onward-autotest-file-watch-tmp-${stamp}.md`
  const initialContent = '# Initial content\n\nline-1\nline-2\nline-3\n'
  const externalContent = '# External change\n\nline-1\nline-2\nline-3\nline-4-external\n'
  const rapidContent1 = '# Rapid write 1\n'
  const rapidContent2 = '# Rapid write 2\n'
  const rapidContentFinal = '# Rapid final write\n'
  const file2Content = '# Second file\n\nswitch-line-1\n'
  const file2ExternalContent = '# Second file changed externally\n\nswitch-line-1\nswitch-line-2\n'

  const getPreviewDomText = () =>
    document.querySelector('.project-editor-preview-content')?.textContent ?? ''

  const waitForEditorAndPreview = async (
    label: string,
    expectedContent: string,
    expectedMarker: string,
    timeoutMs = 8000
  ): Promise<boolean> => {
    return await waitFor(
      label,
      () => {
        const api = getApi()
        if (!api) return false
        if (api.getEditorContent() !== expectedContent) return false
        if (api.isMarkdownRenderPending?.()) return false
        const html = api.getMarkdownRenderedHtml?.() ?? ''
        if (!html.includes(expectedMarker)) return false
        return getPreviewDomText().includes(expectedMarker)
      },
      timeoutMs,
      80
    )
  }

  const waitForPreviewOnlyMarker = async (
    label: string,
    expectedMarker: string,
    timeoutMs = 8000
  ): Promise<boolean> => {
    return await waitFor(
      label,
      () => {
        const api = getApi()
        if (!api) return false
        if (api.isMarkdownRenderPending?.()) return false
        const html = api.getMarkdownRenderedHtml?.() ?? ''
        if (!html.includes(expectedMarker)) return false
        return getPreviewDomText().includes(expectedMarker)
      },
      timeoutMs,
      80
    )
  }

  const atomicReplaceFile = async (targetPath: string, nextContent: string): Promise<boolean> => {
    await window.electronAPI.project.deletePath(rootPath, atomicTmpFile).catch(() => {})
    const created = await window.electronAPI.project.createFile(rootPath, atomicTmpFile, nextContent)
    if (!created.success) return false
    const deleted = await window.electronAPI.project.deletePath(rootPath, targetPath)
    if (!deleted.success) {
      await window.electronAPI.project.deletePath(rootPath, atomicTmpFile).catch(() => {})
      return false
    }
    const renamed = await window.electronAPI.project.renamePath(rootPath, atomicTmpFile, targetPath)
    return Boolean(renamed.success)
  }

  log('file-watch:start', { tempFile, tempFile2 })

  const createFirst = await window.electronAPI.project.createFile(rootPath, tempFile, initialContent)
  if (!createFirst.success) {
    record('FW-00-setup', false, { error: createFirst.error })
    return results
  }

  const createSecond = await window.electronAPI.project.createFile(rootPath, tempFile2, file2Content)
  if (!createSecond.success) {
    await window.electronAPI.project.deletePath(rootPath, tempFile)
    record('FW-00-setup-file2', false, { error: createSecond.error })
    return results
  }

  try {
    await openFileInEditor(tempFile)
    await sleep(800)

    const api = getApi()
    if (!api) {
      record('FW-01-api-ready', false, { reason: 'debug api not available' })
      return results
    }

    record('FW-01a-initial-content', api.getEditorContent() === initialContent, {
      expected: initialContent.slice(0, 50),
      actual: api.getEditorContent().slice(0, 50)
    })

    await window.electronAPI.git.saveFileContent(rootPath, tempFile, externalContent)
    const refreshed = await waitFor('FW-01-refresh', () => {
      return getApi()?.getEditorContent() === externalContent
    }, 3000, 100)
    record('FW-01b-auto-refresh', refreshed, {
      contentAfter: getApi()?.getEditorContent()?.slice(0, 50) ?? null
    })

    const contentBeforeSave = api.getEditorContent()
    const saveOk = await api.triggerToolbarSave()
    record('FW-02a-save-success', saveOk)
    await sleep(1500)
    record('FW-02b-no-spurious-refresh', getApi()?.getEditorContent() === contentBeforeSave, {
      before: contentBeforeSave.slice(0, 50),
      after: getApi()?.getEditorContent()?.slice(0, 50) ?? null
    })

    await window.electronAPI.git.saveFileContent(rootPath, tempFile, rapidContent1)
    await sleep(100)
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, rapidContent2)
    await sleep(100)
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, rapidContentFinal)
    const debounced = await waitFor('FW-03-debounce', () => {
      return getApi()?.getEditorContent() === rapidContentFinal
    }, 3000, 100)
    record('FW-03a-debounce-final-content', debounced, {
      content: getApi()?.getEditorContent()?.slice(0, 50) ?? null
    })

    const multiLineContent = Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join('\n') + '\n'
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, multiLineContent)
    await waitFor('FW-04-load-multiline', () => {
      return (getApi()?.getEditorLineCount() ?? 0) >= 30
    }, 3000, 100)
    api.setCursorPosition(15, 3)
    await sleep(200)

    const appendedContent = `${multiLineContent}appended-line-31\nappended-line-32\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, appendedContent)
    const cursorPreserved = await waitFor('FW-04-refresh-done', () => {
      return getApi()?.getEditorContent() === appendedContent
    }, 3000, 100)

    if (cursorPreserved) {
      const cursor = api.getCursorPosition()
      record('FW-04a-cursor-line-preserved', cursor?.lineNumber === 15, {
        expected: 15,
        actual: cursor?.lineNumber
      })
    } else {
      record('FW-04a-cursor-line-preserved', false, { reason: 'refresh did not complete' })
    }

    await openFileInEditor(tempFile2)
    await sleep(800)
    record('FW-05a-file2-loaded', api.getEditorContent() === file2Content, {
      expected: file2Content.slice(0, 50),
      actual: api.getEditorContent().slice(0, 50)
    })

    await window.electronAPI.git.saveFileContent(rootPath, tempFile2, file2ExternalContent)
    const file2Refreshed = await waitFor('FW-05-file2-refresh', () => {
      return getApi()?.getEditorContent() === file2ExternalContent
    }, 3000, 100)
    record('FW-05b-file2-auto-refresh', file2Refreshed, {
      content: getApi()?.getEditorContent()?.slice(0, 50) ?? null
    })

    await window.electronAPI.git.saveFileContent(rootPath, tempFile, '# Inactive file should not refresh the current editor\n')
    await sleep(1500)
    record('FW-05c-old-file-no-effect', getApi()?.getEditorContent() === file2ExternalContent, {
      expected: file2ExternalContent.slice(0, 50),
      actual: getApi()?.getEditorContent()?.slice(0, 50) ?? null
    })

    if (cancelled()) return results

    // Switch back to tempFile in canonical Split view for Markdown preview sync tests (FW-06..FW-12).
    await openFileInEditor(tempFile)
    getApi()?.setMarkdownPreviewVisible?.(true)
    getApi()?.setMarkdownEditorVisible?.(true)
    const baseReadyDoc = '# FW Markdown Sync Base\n\nbase-marker-ready\n'
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, baseReadyDoc)
    await waitForEditorAndPreview('FW-06-setup-split', baseReadyDoc, 'base-marker-ready', 8000)

    // FW-06: Direct write + atomic temp/replace both sync Editor AND Preview (N=5 trials).
    let fw06Passed = 0
    for (let trial = 1; trial <= 5; trial += 1) {
      const directMarker = `fw06-direct-t${trial}-${stamp}`
      const directDoc = `# Direct Trial ${trial}\n\n${directMarker}\n`
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, directDoc)
      const directOk = await waitForEditorAndPreview(`FW-06-direct-${trial}`, directDoc, directMarker)

      const atomicMarker = `fw06-atomic-t${trial}-${stamp}`
      const atomicDoc = `# Atomic Trial ${trial}\n\n${atomicMarker}\n`
      const replaced = await atomicReplaceFile(tempFile, atomicDoc)
      const atomicOk = replaced
        ? await waitForEditorAndPreview(`FW-06-atomic-${trial}`, atomicDoc, atomicMarker)
        : false

      if (directOk && atomicOk) {
        fw06Passed += 1
      }
    }
    record('FW-06-direct-and-atomic-rename-sync', fw06Passed === 5, {
      passedTrials: fw06Passed,
      totalTrials: 5
    })
    if (cancelled()) return results

    // FW-07: Rapid burst writes interleaved with cursor/state saves never poison preview cache (N=5 trials).
    let fw07Passed = 0
    for (let trial = 1; trial <= 5; trial += 1) {
      const finalMarker = `fw07-final-t${trial}-${stamp}`
      const v1 = `# Burst T${trial} V1\n\nline-a\nline-b\nfw07-v1-t${trial}\n`
      const v2 = `# Burst T${trial} V2\n\nline-a\nline-b\nfw07-v2-t${trial}\n`
      const v3 = `# Burst T${trial} V3\n\nline-a\nline-b\nfw07-v3-t${trial}\n`
      const v4 = `# Burst T${trial} V4\n\nline-a\nline-b\n${finalMarker}\n`

      await window.electronAPI.git.saveFileContent(rootPath, tempFile, v1)
      await sleep(60)
      getApi()?.setCursorPosition?.(2, 1)
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, v2)
      await sleep(60)
      getApi()?.setCursorPosition?.(3, 1)
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, v3)
      await sleep(60)
      getApi()?.setCursorPosition?.(1, 1)
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, v4)

      const converged = await waitForEditorAndPreview(`FW-07-converge-${trial}`, v4, finalMarker, 10_000)
      if (converged) {
        fw07Passed += 1
      }
    }
    record('FW-07-rapid-burst-no-cache-poisoning', fw07Passed === 5, {
      passedTrials: fw07Passed,
      totalTrials: 5
    })
    if (cancelled()) return results

    // FW-08: External write within 80ms of user Save (and revert to pre-save content) propagates cleanly (N=5 trials).
    let fw08Passed = 0
    for (let trial = 1; trial <= 5; trial += 1) {
      const preSaveMarker = `fw08-presave-t${trial}-${stamp}`
      const postSaveMarker = `fw08-postsave-t${trial}-${stamp}`
      const preSaveDoc = `# PreSave Trial ${trial}\n\n${preSaveMarker}\n`
      const postSaveDoc = `# PostSave Trial ${trial}\n\n${postSaveMarker}\n`

      getApi()?.setEditorContent?.(preSaveDoc)
      await sleep(80)
      const saved = await getApi()?.triggerToolbarSave?.()
      await sleep(80)
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, postSaveDoc)
      const postOk = await waitForEditorAndPreview(`FW-08-post-${trial}`, postSaveDoc, postSaveMarker)
      await sleep(80)
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, preSaveDoc)
      const revertOk = await waitForEditorAndPreview(`FW-08-revert-${trial}`, preSaveDoc, preSaveMarker)

      if (saved && postOk && revertOk) {
        fw08Passed += 1
      }
    }
    record('FW-08-post-save-immediate-external-write', fw08Passed === 5, {
      passedTrials: fw08Passed,
      totalTrials: 5
    })
    if (cancelled()) return results

    // FW-09: Top-right Refresh Preview button (clean buffer) re-reads disk without modal, syncs both panes, and forces re-render.
    const refreshBtnSplit = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')
    const refreshDiskMarker = `fw09-refresh-disk-${stamp}`
    const refreshDiskDoc = `# Manual Refresh Disk\n\n${refreshDiskMarker}\n`
    await waitFor('FW-09-ensure-clean', () => getApi()?.isDirty?.() === false, 5000, 50)
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, refreshDiskDoc)
    refreshBtnSplit?.click()
    const refreshSynced = await waitForEditorAndPreview('FW-09-disk-sync', refreshDiskDoc, refreshDiskMarker, 8000)
    const noDialogOnCleanSync = document.querySelector('.project-editor-dialog') === null

    // Clicking refresh when disk is unchanged must still execute a fresh render cycle cleanly with no dialog.
    const staleTag = document.querySelector('.project-editor-preview-content')
    staleTag?.setAttribute('data-fw09-probe', 'before-refresh')
    refreshBtnSplit?.click()
    const refreshStable = await waitFor(
      'FW-09-force-render-settled',
      () => {
        const currentApi = getApi()
        return Boolean(
          currentApi &&
          !currentApi.isMarkdownRenderPending?.() &&
          currentApi.getEditorContent() === refreshDiskDoc &&
          getPreviewDomText().includes(refreshDiskMarker) &&
          document.querySelector('.project-editor-dialog') === null
        )
      },
      8000,
      80
    )
    record('FW-09-refresh-button-disk-sync-and-force-render', Boolean(refreshBtnSplit && refreshSynced && noDialogOnCleanSync && refreshStable), {
      hasRefreshBtn: Boolean(refreshBtnSplit),
      refreshSynced,
      noDialogOnCleanSync,
      refreshStable
    })
    if (cancelled()) return results

    // FW-10: Preview-only mode keeps Refresh button visible, syncs external writes, and preserves preview scroll (N=5 trials).
    const longSections = Array.from({ length: 80 }, (_, index) =>
      `## Section ${index + 1}\n\nParagraph text for section ${index + 1} to keep the Markdown preview scrollable.\n`
    ).join('\n')
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, longSections)
    await waitForEditorAndPreview('FW-10-load-long', longSections, 'Section 80', 10_000)

    getApi()?.setMarkdownEditorVisible?.(false)
    await waitFor('FW-10-preview-only-active', () => getApi()?.isMarkdownEditorVisible?.() === false, 5000, 60)
    const refreshBtnPreviewOnly = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')
    const refreshBtnRect = refreshBtnPreviewOnly?.getBoundingClientRect()
    const refreshVisibleInPreviewOnly = Boolean(
      refreshBtnPreviewOnly && refreshBtnRect && refreshBtnRect.width > 0 && refreshBtnRect.height > 0
    )

    getApi()?.scrollPreviewToFraction?.(0.5)
    await sleep(250)
    const scrollBefore = getApi()?.getPreviewScrollTop?.() ?? 0
    let fw10Passed = 0
    let minScrollObserved = scrollBefore
    for (let trial = 1; trial <= 5; trial += 1) {
      const tailMarker = `fw10-preview-only-tail-t${trial}-${stamp}`
      const updatedLong = `${longSections}\n## Tail ${trial}\n\n${tailMarker}\n`
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, updatedLong)
      const rendered = await waitForPreviewOnlyMarker(`FW-10-render-${trial}`, tailMarker, 10_000)
      await sleep(150)
      const scrollAfter = getApi()?.getPreviewScrollTop?.() ?? 0
      minScrollObserved = Math.min(minScrollObserved, scrollAfter)
      if (rendered && scrollBefore > 100 && scrollAfter >= scrollBefore * 0.5) {
        fw10Passed += 1
      }
    }
    const previewOnlyRefreshMarker = `fw10-preview-only-refresh-${stamp}`
    const previewOnlyRefreshDoc = `${longSections}\n## Manual Refresh Preview Only\n\n${previewOnlyRefreshMarker}\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, previewOnlyRefreshDoc)
    refreshBtnPreviewOnly?.click()
    const previewOnlyRefreshOk = await waitForPreviewOnlyMarker('FW-10-manual-refresh', previewOnlyRefreshMarker, 10_000)

    getApi()?.setMarkdownEditorVisible?.(true)
    await waitFor('FW-10-restore-split', () => getApi()?.isMarkdownEditorVisible?.() === true, 5000, 60)

    record('FW-10-preview-only-sync-scroll-and-refresh', Boolean(
      refreshVisibleInPreviewOnly &&
      scrollBefore > 100 &&
      fw10Passed === 5 &&
      previewOnlyRefreshOk
    ), {
      refreshVisibleInPreviewOnly,
      scrollBefore,
      minScrollObserved,
      passedTrials: fw10Passed,
      previewOnlyRefreshOk
    })
    if (cancelled()) return results

    // FW-11: Retained-close (ESC -> external write -> reopen) AND subpage-return (Editor -> Diff -> external write -> Editor).
    const fw11InitDoc = `# FW11 Initial\n\nfw11-init-${stamp}\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, fw11InitDoc)
    await waitForEditorAndPreview('FW-11-init', fw11InitDoc, `fw11-init-${stamp}`)

    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true
    }))
    const closedByEsc = await waitFor('FW-11-esc-close', () => !getApi()?.isOpen?.(), 8000, 80)

    const retainedMarker = `fw11-retained-reopen-${stamp}`
    const retainedDoc = `# FW11 Retained Reopen\n\n${retainedMarker}\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, retainedDoc)
    await sleep(200)

    const triggeredReopen = window.__onwardAppDebug?.triggerShortcutAction?.({ type: 'terminalProjectEditor' }) === true
    const reopenedByShortcut = triggeredReopen
      ? await waitFor('FW-11-shortcut-reopen', () => Boolean(getApi()?.isOpen?.()), 8000, 80)
      : false
    const retainedSynced = reopenedByShortcut
      ? await waitForEditorAndPreview('FW-11-retained-synced', retainedDoc, retainedMarker, 10_000)
      : false

    const diffBtn = document.querySelector<HTMLButtonElement>('[data-subpage-button="diff"]')
    diffBtn?.click()
    const enteredDiff = await waitFor(
      'FW-11-enter-diff',
      () => Boolean(document.querySelector('.terminal-grid-subpage-host[data-active-subpage="diff"]')),
      8000,
      80
    )
    const subpageMarker = `fw11-subpage-return-${stamp}`
    const subpageDoc = `# FW11 Subpage Return\n\n${subpageMarker}\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, subpageDoc)
    await sleep(200)

    const editorBtn = document.querySelector<HTMLButtonElement>('[data-subpage-button="editor"]')
    editorBtn?.click()
    const returnedToEditor = await waitFor(
      'FW-11-return-editor',
      () => Boolean(getApi()?.isOpen?.())
        && document.querySelector('.terminal-grid-subpage-host[data-active-subpage="editor"]') !== null,
      8000,
      80
    )
    const subpageSynced = returnedToEditor
      ? await waitForEditorAndPreview('FW-11-subpage-synced', subpageDoc, subpageMarker, 10_000)
      : false

    record('FW-11-retained-close-and-subpage-return-freshness', Boolean(
      closedByEsc &&
      reopenedByShortcut &&
      retainedSynced &&
      enteredDiff &&
      returnedToEditor &&
      subpageSynced
    ), {
      closedByEsc,
      reopenedByShortcut,
      retainedSynced,
      enteredDiff,
      returnedToEditor,
      subpageSynced
    })
    if (cancelled()) return results

    // FW-12: Scheme W-A — Background external disk edit while dirty NEVER overwrites;
    // shows persistent conflict banner in both en and zh-CN (and in Preview-only mode),
    // Keep dismisses for that revision while preserving unsaved edits, newer write re-shows banner,
    // and Reload loads latest disk into Editor & Preview and clears dirty & banner.
    const enT = createTranslator('en')
    const zhT = createTranslator('zh-CN')

    const runSchemeWAConflictCheck = async (
      locale: 'en' | 'zh-CN',
      translator: ReturnType<typeof createTranslator>,
      checkPreviewOnlyVisibility: boolean
    ) => {
      getApi()?.setLocaleForAutotest?.(locale)
      const expectedRefreshTitle = translator('projectEditor.refreshPreview')
      const expectedBannerMessage = translator('projectEditor.externalConflict.message')
      const expectedReloadLabel = translator('projectEditor.externalConflict.reload')
      const expectedKeepLabel = translator('projectEditor.externalConflict.keep')

      const titleMatched = await waitFor(
        `FW-12-title-${locale}`,
        () => document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')?.title === expectedRefreshTitle,
        5000,
        50
      )

      const localDraft = `# Unsaved local ${locale} edit ${stamp}\n\nlocal-unsaved-${locale}-${stamp}\n`
      getApi()?.setEditorContent?.(localDraft)
      const becameDirty = await waitFor(`FW-12-dirty-${locale}`, () => getApi()?.isDirty?.() === true, 5000, 50)

      const diskV1Marker = `fw12-disk-v1-${locale}-${stamp}`
      const diskV1Doc = `# External Agent V1 ${locale}\n\n${diskV1Marker}\n`
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, diskV1Doc)

      const bannerShown = await waitFor(
        `FW-12-banner-v1-${locale}`,
        () => {
          const banner = document.querySelector<HTMLElement>('[data-testid="project-editor-external-conflict-banner"]')
          const reloadBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-external-conflict-reload"]')
          const keepBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-external-conflict-keep"]')
          if (!banner || !reloadBtn || !keepBtn) return false
          const rect = banner.getBoundingClientRect()
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            (banner.textContent?.includes(expectedBannerMessage) ?? false) &&
            reloadBtn.textContent?.trim() === expectedReloadLabel &&
            keepBtn.textContent?.trim() === expectedKeepLabel
          )
        },
        8000,
        60
      )

      const preservedOnV1 = getApi()?.getEditorContent() === localDraft && getApi()?.isDirty?.() === true

      let visibleInPreviewOnly = true
      if (checkPreviewOnlyVisibility) {
        getApi()?.setMarkdownEditorVisible?.(false)
        await waitFor('FW-12-preview-only-enter', () => getApi()?.isMarkdownEditorVisible?.() === false, 5000, 50)
        const bannerInPreviewOnly = document.querySelector<HTMLElement>('[data-testid="project-editor-external-conflict-banner"]')
        const previewOnlyRect = bannerInPreviewOnly?.getBoundingClientRect()
        visibleInPreviewOnly = Boolean(previewOnlyRect && previewOnlyRect.width > 0 && previewOnlyRect.height > 0)
        getApi()?.setMarkdownEditorVisible?.(true)
        await waitFor('FW-12-preview-only-exit', () => getApi()?.isMarkdownEditorVisible?.() === true, 5000, 50)
      }

      // Click Keep -> banner dismisses while local unsaved edits remain intact.
      document.querySelector<HTMLButtonElement>('[data-testid="project-editor-external-conflict-keep"]')?.click()
      const dismissedAfterKeep = await waitFor(
        `FW-12-dismissed-${locale}`,
        () => document.querySelector('[data-testid="project-editor-external-conflict-banner"]') === null,
        5000,
        50
      )
      const preservedAfterKeep = getApi()?.getEditorContent() === localDraft && getApi()?.isDirty?.() === true

      // A newer external write (V2) must re-show the banner while still preserving local edits.
      const diskV2Marker = `fw12-disk-v2-${locale}-${stamp}`
      const diskV2Doc = `# External Agent V2 ${locale}\n\n${diskV2Marker}\n`
      await window.electronAPI.git.saveFileContent(rootPath, tempFile, diskV2Doc)
      const bannerReshownOnV2 = await waitFor(
        `FW-12-banner-v2-${locale}`,
        () => document.querySelector('[data-testid="project-editor-external-conflict-banner"]') !== null,
        8000,
        60
      )
      const preservedOnV2 = getApi()?.getEditorContent() === localDraft && getApi()?.isDirty?.() === true

      // Click Reload -> loads latest V2 into Editor & Preview, clears dirty & banner.
      document.querySelector<HTMLButtonElement>('[data-testid="project-editor-external-conflict-reload"]')?.click()
      const bannerClearedAfterReload = await waitFor(
        `FW-12-cleared-${locale}`,
        () => document.querySelector('[data-testid="project-editor-external-conflict-banner"]') === null,
        5000,
        50
      )
      const reloadedSynced = await waitForEditorAndPreview(`FW-12-reload-sync-${locale}`, diskV2Doc, diskV2Marker, 8000)
      const cleanAfterReload = await waitFor(`FW-12-clean-${locale}`, () => getApi()?.isDirty?.() === false, 5000, 50)

      return {
        titleMatched,
        becameDirty,
        bannerShown,
        preservedOnV1,
        visibleInPreviewOnly,
        dismissedAfterKeep,
        preservedAfterKeep,
        bannerReshownOnV2,
        preservedOnV2,
        bannerClearedAfterReload,
        reloadedSynced,
        cleanAfterReload
      }
    }

    const enConflict = await runSchemeWAConflictCheck('en', enT, true)
    const zhConflict = await runSchemeWAConflictCheck('zh-CN', zhT, false)

    record('FW-12-external-conflict-banner-bilingual', Boolean(
      Object.values(enConflict).every(Boolean) &&
      Object.values(zhConflict).every(Boolean)
    ), { enConflict, zhConflict })
    if (cancelled()) return results

    // FW-13: Scheme R-C — Clicking Refresh Preview while dirty ALWAYS prompts confirmation:
    // Case 1 (disk unchanged + unsaved edit -> Cancel): preserves 100% of unsaved edits & refreshes Preview with them.
    // Case 2 (unsaved edit -> Confirm): reloads disk into Editor & Preview and clears dirty.
    // Case 3 (unsaved edit + external disk change -> Cancel keeps local + banner; Confirm reloads external disk + clears banner).
    getApi()?.setLocaleForAutotest?.('en')
    const fw13BaseMarker = `fw13-base-${stamp}`
    const fw13BaseDoc = `# FW13 Clean Baseline\n\n${fw13BaseMarker}\n`
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, fw13BaseDoc)
    await waitForEditorAndPreview('FW-13-base-ready', fw13BaseDoc, fw13BaseMarker, 8000)
    await waitFor('FW-13-base-clean', () => getApi()?.isDirty?.() === false, 5000, 50)

    // Case 1: disk unchanged + unsaved edit -> click Refresh -> Cancel ("Keep local & refresh").
    const fw13Local1Marker = `fw13-local-unsaved-1-${stamp}`
    const fw13Local1 = `# FW13 Local Unsaved 1\n\n${fw13Local1Marker}\n`
    getApi()?.setEditorContent?.(fw13Local1)
    const case1Dirty = await waitFor('FW-13-case1-dirty', () => getApi()?.isDirty?.() === true, 5000, 50)

    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')?.click()
    const case1ModalShown = await waitFor(
      'FW-13-case1-modal',
      () => {
        const dialog = document.querySelector<HTMLElement>('.project-editor-dialog')
        const title = dialog?.querySelector('.project-editor-dialog-title')?.textContent?.trim()
        const cancelBtn = dialog?.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-cancel"]')
        const confirmBtn = dialog?.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-confirm"]')
        return Boolean(
          dialog &&
          title === enT('projectEditor.refreshPreviewConfirm.title') &&
          cancelBtn?.textContent?.trim() === enT('projectEditor.refreshPreviewConfirm.keepLocalAndRefresh') &&
          confirmBtn?.textContent?.trim() === enT('projectEditor.refreshPreviewConfirm.reloadFromDisk')
        )
      },
      5000,
      50
    )

    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-cancel"]')?.click()
    const case1ModalClosed = await waitFor(
      'FW-13-case1-modal-closed',
      () => document.querySelector('.project-editor-dialog') === null,
      5000,
      50
    )
    const case1PreviewRenderedLocal = await waitForEditorAndPreview('FW-13-case1-keep-local', fw13Local1, fw13Local1Marker, 8000)
    const case1StillDirtyNoBanner = Boolean(
      getApi()?.getEditorContent() === fw13Local1 &&
      getApi()?.isDirty?.() === true &&
      document.querySelector('[data-testid="project-editor-external-conflict-banner"]') === null
    )

    // Case 2: unsaved edit -> click Refresh -> Confirm ("Reload from disk").
    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')?.click()
    const case2ModalShown = await waitFor(
      'FW-13-case2-modal',
      () => document.querySelector('.project-editor-dialog') !== null,
      5000,
      50
    )
    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-confirm"]')?.click()
    const case2ModalClosed = await waitFor(
      'FW-13-case2-modal-closed',
      () => document.querySelector('.project-editor-dialog') === null,
      5000,
      50
    )
    const case2ReloadedDisk = await waitForEditorAndPreview('FW-13-case2-reloaded', fw13BaseDoc, fw13BaseMarker, 8000)
    const case2CleanAfterReload = await waitFor('FW-13-case2-clean', () => getApi()?.isDirty?.() === false, 5000, 50)

    // Case 3: unsaved edit + external disk change -> Cancel keeps local & banner; Confirm reloads disk & clears banner.
    const fw13Local2Marker = `fw13-local-unsaved-2-${stamp}`
    const fw13Local2 = `# FW13 Local Unsaved 2\n\n${fw13Local2Marker}\n`
    const fw13Disk2Marker = `fw13-disk-conflict-2-${stamp}`
    const fw13Disk2 = `# FW13 External Disk 2\n\n${fw13Disk2Marker}\n`
    getApi()?.setEditorContent?.(fw13Local2)
    await waitFor('FW-13-case3-dirty', () => getApi()?.isDirty?.() === true, 5000, 50)
    await window.electronAPI.git.saveFileContent(rootPath, tempFile, fw13Disk2)
    const case3BannerBeforeRefresh = await waitFor(
      'FW-13-case3-banner',
      () => document.querySelector('[data-testid="project-editor-external-conflict-banner"]') !== null,
      8000,
      60
    )

    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')?.click()
    const case3ConflictModalShown = await waitFor(
      'FW-13-case3-conflict-modal',
      () => document.querySelector('.project-editor-dialog .project-editor-dialog-title')?.textContent?.trim()
        === enT('projectEditor.refreshPreviewConfirm.conflictTitle'),
      5000,
      50
    )
    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-cancel"]')?.click()
    await waitFor('FW-13-case3-cancel-closed', () => document.querySelector('.project-editor-dialog') === null, 5000, 50)
    const case3KeptLocalAndBanner = await waitForEditorAndPreview('FW-13-case3-keep-local', fw13Local2, fw13Local2Marker, 8000)
      && getApi()?.isDirty?.() === true
      && document.querySelector('[data-testid="project-editor-external-conflict-banner"]') !== null

    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-preview-refresh-btn"]')?.click()
    await waitFor('FW-13-case3-confirm-modal', () => document.querySelector('.project-editor-dialog') !== null, 5000, 50)
    document.querySelector<HTMLButtonElement>('[data-testid="project-editor-dialog-confirm"]')?.click()
    await waitFor('FW-13-case3-confirm-closed', () => document.querySelector('.project-editor-dialog') === null, 5000, 50)
    const case3ReloadedDisk = await waitForEditorAndPreview('FW-13-case3-reloaded', fw13Disk2, fw13Disk2Marker, 8000)
    const case3CleanNoBanner = await waitFor(
      'FW-13-case3-clean-no-banner',
      () => getApi()?.isDirty?.() === false && document.querySelector('[data-testid="project-editor-external-conflict-banner"]') === null,
      5000,
      50
    )

    record('FW-13-refresh-preview-dirty-confirm', Boolean(
      case1Dirty &&
      case1ModalShown &&
      case1ModalClosed &&
      case1PreviewRenderedLocal &&
      case1StillDirtyNoBanner &&
      case2ModalShown &&
      case2ModalClosed &&
      case2ReloadedDisk &&
      case2CleanAfterReload &&
      case3BannerBeforeRefresh &&
      case3ConflictModalShown &&
      case3KeptLocalAndBanner &&
      case3ReloadedDisk &&
      case3CleanNoBanner
    ), {
      case1Dirty,
      case1ModalShown,
      case1ModalClosed,
      case1PreviewRenderedLocal,
      case1StillDirtyNoBanner,
      case2ModalShown,
      case2ModalClosed,
      case2ReloadedDisk,
      case2CleanAfterReload,
      case3BannerBeforeRefresh,
      case3ConflictModalShown,
      case3KeptLocalAndBanner,
      case3ReloadedDisk,
      case3CleanNoBanner
    })
  } finally {
    getApi()?.setLocaleForAutotest?.(originalLocale)
    getApi()?.setMarkdownEditorVisible?.(true)
    document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true
    }))
    await sleep(300)
    await window.electronAPI.project.deletePath(rootPath, tempFile).catch(() => {})
    await window.electronAPI.project.deletePath(rootPath, tempFile2).catch(() => {})
    await window.electronAPI.project.deletePath(rootPath, atomicTmpFile).catch(() => {})
  }

  return results
}
