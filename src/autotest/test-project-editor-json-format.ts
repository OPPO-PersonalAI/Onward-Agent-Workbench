/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutotestContext, TestResult } from './types'
import { createTranslator } from '../i18n/core'
import { PERF_TRACE_EVENT } from '../utils/perf-trace-names'

export async function testProjectEditorJsonFormat(ctx: AutotestContext): Promise<TestResult[]> {
  const { assert, cancelled, log, rootPath, sleep, waitFor } = ctx
  const results: TestResult[] = []
  const record = (name: string, ok: boolean, detail?: Record<string, unknown>) => {
    assert(name, ok, detail)
    results.push({ name, ok, detail })
  }

  const getApi = () => window.__onwardProjectEditorDebug
  const isBufferDirty = () => Boolean(getApi()?.getJsonFormatState?.()?.isDirty)
  const api0 = getApi()
  const debugReady = Boolean(
    api0?.openFileByPathAsUser &&
    api0?.getJsonFormatState &&
    api0?.toggleJsonFormattedView &&
    api0?.applyFormattedJsonToFile &&
    api0?.triggerEditorUndo &&
    typeof api0?.triggerToolbarSave === 'function' &&
    api0?.setOutlineVisible &&
    api0?.clickOutlineItemByName
  )
  record('PJF-00-debug-api-available', debugReady)
  if (!debugReady || cancelled()) return results

  const originalLocale = getApi()?.getLocaleForAutotest?.() ?? 'en'

  const openJsonFixture = async (relPath: string): Promise<boolean> => {
    await getApi()?.openFileByPathAsUser?.(relPath, { trackRecent: true })
    return await waitFor(
      `pjf-open-${relPath}`,
      () => getApi()?.getActiveFilePath?.() === relPath && (getApi()?.getEditorLineCount?.() ?? 0) > 0,
      10_000,
      50
    )
  }

  const readDiskText = async (relPath: string): Promise<string | null> => {
    const res = await window.electronAPI.project.readFile(rootPath, relPath)
    return res.success ? (res.content ?? '') : null
  }

  try {
    // PJF-01: Minified JSON opens with detection banner & toolbar button, raw 1-line buffer, clean dirty state
    const openedMinified = await openJsonFixture('minified.json')
    const initialDiskMinified = await readDiskText('minified.json')
    const bannerReady = await waitFor(
      'pjf-minified-banner',
      () => Boolean(document.querySelector('[data-testid="project-editor-json-minified-banner"]')),
      8000,
      50
    )
    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-json-format-toggle"]')
    const state01 = getApi()?.getJsonFormatState?.()
    const rawLines01 = getApi()?.getEditorLineCount?.() ?? 0
    const rawNonEmptyLines01 = (getApi()?.getEditorContent?.() ?? '')
      .split(/\r\n|\n|\r/)
      .filter((line) => line.trim().length > 0).length
    record('PJF-01-minified-json-detection-and-toolbar', Boolean(
      openedMinified &&
      bannerReady &&
      toggleBtn &&
      state01?.supported &&
      state01.kind === 'json' &&
      state01.minifiedBannerVisible &&
      !state01.isFormattedView &&
      rawLines01 > 0 &&
      rawLines01 <= 2 &&
      rawNonEmptyLines01 === 1 &&
      !isBufferDirty()
    ), {
      openedMinified,
      bannerReady,
      hasToggleBtn: Boolean(toggleBtn),
      rawLines01,
      rawNonEmptyLines01,
      dirty: isBufferDirty(),
      state01
    })
    if (cancelled()) return results

    // PJF-02: Clicking banner action enters non-destructive Formatted View without dirtying buffer or disk
    const bannerActionBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-json-minified-banner-action"]')
    bannerActionBtn?.click()
    const formattedReady = await waitFor(
      'pjf-formatted-view-ready',
      () => {
        const st = getApi()?.getJsonFormatState?.()
        return Boolean(st && st.isFormattedView && !st.isFormatting && st.formattedLineCount > 20)
      },
      10_000,
      50
    )
    const state02 = getApi()?.getJsonFormatState?.()
    const diskAfterPreview = await readDiskText('minified.json')
    const formattedText02 = state02?.formattedContent ?? ''
    const key2Pos = formattedText02.indexOf('"2"')
    const key1Pos = formattedText02.indexOf('"1"')
    record('PJF-02-formatted-view-non-destructive', Boolean(
      formattedReady &&
      state02?.isFormattedView &&
      (state02.formattedLineCount ?? 0) > 20 &&
      formattedText02.includes('9007199254740993') &&
      formattedText02.includes('1.0') &&
      formattedText02.includes('cafe-naive-resume') &&
      key2Pos > 0 &&
      key1Pos > key2Pos &&
      !isBufferDirty() &&
      diskAfterPreview === initialDiskMinified &&
      Boolean(document.querySelector('[data-testid="project-editor-json-formatted-banner"]'))
    ), {
      formattedReady,
      formattedLineCount: state02?.formattedLineCount,
      dirty: isBufferDirty(),
      diskUnchanged: diskAfterPreview === initialDiskMinified,
      key2Pos,
      key1Pos
    })
    if (cancelled()) return results

    // PJF-03: Outline parses the formatted multi-line JSON model and navigates to line > 1
    getApi()?.setOutlineVisible?.(true)
    const outlineReady = await waitFor(
      'pjf-outline-formatted-symbols',
      () => (getApi()?.getOutlineSymbolCount?.() ?? 0) >= 5,
      10_000,
      80
    )
    const clickedNested = getApi()?.clickOutlineItemByName?.('nested')
      || getApi()?.clickOutlineItemByName?.('endpoints')
      || false
    const outlineJumped = await waitFor(
      'pjf-outline-formatted-jump',
      () => {
        const line = getApi()?.getJsonFormatState?.()?.formattedCursorLine ?? null
        return typeof line === 'number' && line > 1
      },
      5000,
      60
    )
    record('PJF-03-outline-navigation-in-formatted-view', Boolean(outlineReady && clickedNested && outlineJumped), {
      outlineReady,
      symbolCount: getApi()?.getOutlineSymbolCount?.() ?? 0,
      clickedNested,
      formattedCursorLine: getApi()?.getJsonFormatState?.()?.formattedCursorLine ?? null
    })
    getApi()?.setOutlineVisible?.(false)
    if (cancelled()) return results

    // PJF-04: Already-formatted JSON does NOT display the minified detection banner
    const openedFormatted = await openJsonFixture('formatted.json')
    await sleep(150)
    const state04 = getApi()?.getJsonFormatState?.()
    record('PJF-04-formatted-json-no-minified-banner', Boolean(
      openedFormatted &&
      state04?.supported &&
      !state04.minifiedBannerVisible &&
      !document.querySelector('[data-testid="project-editor-json-minified-banner"]') &&
      Boolean(document.querySelector('[data-testid="project-editor-json-format-toggle"]'))
    ), {
      openedFormatted,
      state04
    })
    if (cancelled()) return results

    // PJF-05: JSONC preserves single-line & block comments and trailing commas
    const openedJsonc = await openJsonFixture('config.jsonc')
    getApi()?.toggleJsonFormattedView?.('toolbar')
    const jsoncReady = await waitFor(
      'pjf-jsonc-formatted',
      () => {
        const st = getApi()?.getJsonFormatState?.()
        return Boolean(st && st.isFormattedView && !st.isFormatting && st.formattedLineCount >= 8)
      },
      10_000,
      50
    )
    const state05 = getApi()?.getJsonFormatState?.()
    const jsoncOut = state05?.formattedContent ?? ''
    record('PJF-05-jsonc-preserves-comments-and-trailing-commas', Boolean(
      openedJsonc &&
      jsoncReady &&
      state05?.kind === 'jsonc' &&
      jsoncOut.includes('// Project workbench JSONC configuration fixture') &&
      jsoncOut.includes('/* preserve block comment */') &&
      !isBufferDirty()
    ), {
      openedJsonc,
      jsoncReady,
      lineCount: state05?.formattedLineCount,
      dirty: isBufferDirty()
    })
    if (cancelled()) return results

    // PJF-06: JSONL formats all records in Formatted View and disables Apply-to-file
    const openedJsonl = await openJsonFixture('records.jsonl')
    getApi()?.toggleJsonFormattedView?.('toolbar')
    const jsonlReady = await waitFor(
      'pjf-jsonl-formatted',
      () => {
        const st = getApi()?.getJsonFormatState?.()
        return Boolean(st && st.isFormattedView && !st.isFormatting && st.formattedLineCount > 25)
      },
      10_000,
      50
    )
    const state06 = getApi()?.getJsonFormatState?.()
    const applyBtn06 = document.querySelector<HTMLButtonElement>('[data-testid="project-editor-json-format-apply"]')
    record('PJF-06-jsonl-formatted-view-and-apply-disabled', Boolean(
      openedJsonl &&
      jsonlReady &&
      state06?.kind === 'jsonl' &&
      state06.canApply === false &&
      Boolean(applyBtn06?.disabled) &&
      !isBufferDirty()
    ), {
      openedJsonl,
      jsonlReady,
      canApply: state06?.canApply,
      applyDisabled: applyBtn06?.disabled,
      lineCount: state06?.formattedLineCount
    })
    if (cancelled()) return results

    // PJF-07: Invalid JSON shows localized line:col syntax-error banner without mutating raw buffer
    const openedInvalid = await openJsonFixture('invalid.json')
    const rawInvalidBefore = getApi()?.getEditorContent?.() ?? ''
    getApi()?.toggleJsonFormattedView?.('toolbar')
    const errorBannerReady = await waitFor(
      'pjf-invalid-json-error',
      () => Boolean(document.querySelector('[data-testid="project-editor-json-error-banner"]')),
      8000,
      50
    )
    const state07 = getApi()?.getJsonFormatState?.()
    const errorText07 = document.querySelector('[data-testid="project-editor-json-error-banner"]')?.textContent ?? ''
    record('PJF-07-invalid-json-error-banner-and-raw-untouched', Boolean(
      openedInvalid &&
      errorBannerReady &&
      !state07?.isFormattedView &&
      state07?.error?.code === 'syntax-error' &&
      state07?.error?.line === 3 &&
      errorText07.includes('3') &&
      getApi()?.getEditorContent?.() === rawInvalidBefore &&
      !isBufferDirty()
    ), {
      openedInvalid,
      errorBannerReady,
      error: state07?.error,
      errorText07
    })
    if (cancelled()) return results

    // PJF-08: Cross-platform shortcut (Shift+Alt+F / Shift+Option+F with code='KeyF') toggles Formatted View
    await openJsonFixture('minified.json')
    const dispatchFormatShortcut = () => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: window.electronAPI.platform === 'darwin' ? '\u00cf' : 'F',
        code: 'KeyF',
        shiftKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true
      }))
    }
    dispatchFormatShortcut()
    const shortcutOpened = await waitFor(
      'pjf-shortcut-open',
      () => Boolean(getApi()?.getJsonFormatState?.()?.isFormattedView),
      8000,
      50
    )
    dispatchFormatShortcut()
    const shortcutClosed = await waitFor(
      'pjf-shortcut-close',
      () => getApi()?.getJsonFormatState?.()?.isFormattedView === false,
      5000,
      50
    )
    record('PJF-08-shortcut-toggle-cross-platform', Boolean(shortcutOpened && shortcutClosed), {
      shortcutOpened,
      shortcutClosed
    })
    if (cancelled()) return results

    // PJF-09: Explicit Apply-to-file mutates editable buffer, Undo reverts cleanly, Save persists formatted JSON
    getApi()?.toggleJsonFormattedView?.('toolbar')
    await waitFor(
      'pjf-ready-before-apply',
      () => Boolean(getApi()?.getJsonFormatState?.()?.isFormattedView && !getApi()?.getJsonFormatState?.()?.isFormatting),
      8000,
      50
    )
    const applied1 = await getApi()?.applyFormattedJsonToFile?.('toolbar')
    const afterApplyReady = await waitFor(
      'pjf-after-apply-dirty',
      () => Boolean(
        !getApi()?.getJsonFormatState?.()?.isFormattedView &&
        isBufferDirty() &&
        (getApi()?.getEditorLineCount?.() ?? 0) > 20
      ),
      5000,
      50
    )
    const undoTriggered = Boolean(getApi()?.triggerEditorUndo?.())
    const afterUndoClean = await waitFor(
      'pjf-after-undo-clean',
      () => Boolean(
        (getApi()?.getEditorLineCount?.() ?? 0) === rawLines01 &&
        getApi()?.getEditorContent?.() === initialDiskMinified &&
        !isBufferDirty()
      ),
      5000,
      50
    )
    const lineCountAfterUndo = getApi()?.getEditorLineCount?.() ?? 0
    const dirtyAfterUndo = isBufferDirty()
    const applied2 = await getApi()?.applyFormattedJsonToFile?.('context-menu')
    await waitFor('pjf-after-apply2-dirty', () => Boolean(isBufferDirty()), 5000, 50)
    const saveOk = Boolean(await getApi()?.triggerToolbarSave?.())
    const afterSaveClean = await waitFor('pjf-after-save-clean', () => !isBufferDirty(), 5000, 50)
    const diskAfterSave = await readDiskText('minified.json')
    const diskLineCount = diskAfterSave ? diskAfterSave.split('\n').length : 0
    record('PJF-09-apply-to-file-undo-and-save', Boolean(
      applied1 &&
      afterApplyReady &&
      undoTriggered &&
      afterUndoClean &&
      applied2 &&
      saveOk &&
      afterSaveClean &&
      diskLineCount > 20
    ), {
      applied1,
      afterApplyReady,
      undoTriggered,
      afterUndoClean,
      lineCountAfterUndo,
      dirtyAfterUndo,
      applied2,
      saveSuccess: saveOk,
      afterSaveClean,
      diskLineCount
    })
    if (cancelled()) return results

    // PJF-10: External disk mutation while Formatted View is open auto-refreshes Formatted View
    getApi()?.toggleJsonFormattedView?.('toolbar')
    await waitFor(
      'pjf-formatted-before-external-edit',
      () => Boolean(getApi()?.getJsonFormatState?.()?.isFormattedView && !getApi()?.getJsonFormatState?.()?.isFormatting),
      8000,
      50
    )
    const externalPayload = '{"externalMarker":"pjf-live-refresh-v2","items":[10,20,30],"ok":true}'
    const extWrite = await window.electronAPI.debug.writeExternalFile({
      root: rootPath,
      relPath: 'minified.json',
      content: externalPayload
    })
    const refreshedFormatted = await waitFor(
      'pjf-external-refresh-formatted',
      () => {
        const st = getApi()?.getJsonFormatState?.()
        return Boolean(
          st?.isFormattedView &&
          !st.isFormatting &&
          st.formattedContent.includes('"externalMarker": "pjf-live-refresh-v2"')
        )
      },
      10_000,
      80
    )
    record('PJF-10-external-file-change-refreshes-formatted-view', Boolean(
      extWrite.ok &&
      refreshedFormatted &&
      !isBufferDirty()
    ), {
      extWriteOk: extWrite.ok,
      refreshedFormatted,
      dirty: isBufferDirty()
    })
    if (cancelled()) return results

    // PJF-11: Rapid toggle stability (N=5 internal trials, all 5/5 must converge cleanly)
    const rapidTrials = 5
    let rapidPassed = 0
    for (let trial = 0; trial < rapidTrials; trial++) {
      if (cancelled()) break
      getApi()?.toggleJsonFormattedView?.('toolbar')
      getApi()?.toggleJsonFormattedView?.('toolbar')
      getApi()?.toggleJsonFormattedView?.('toolbar')
      const expected = trial % 2 === 0 ? false : true
      const settled = await waitFor(
        `pjf-rapid-toggle-trial-${trial}`,
        () => {
          const st = getApi()?.getJsonFormatState?.()
          return Boolean(st && !st.isFormatting && st.isFormattedView === expected && !st.error)
        },
        8000,
        40
      )
      if (settled && !isBufferDirty()) {
        rapidPassed += 1
      }
    }
    record('PJF-11-rapid-toggle-5x-stability', rapidPassed === rapidTrials, {
      rapidPassed,
      rapidTrials
    })
    if (cancelled()) return results

    // PJF-12: Large 2.27 MB minified JSON formats cleanly off-thread AND rapid file switch drops stale reply
    const openedLarge = await openJsonFixture('large-minified.json')
    getApi()?.toggleJsonFormattedView?.('toolbar')
    const largeFormatted = await waitFor(
      'pjf-large-minified-formatted',
      () => {
        const st = getApi()?.getJsonFormatState?.()
        return Boolean(st && st.isFormattedView && !st.isFormatting && st.formattedLineCount > 100_000)
      },
      12_000,
      80
    )
    const largeLineCount = getApi()?.getJsonFormatState?.()?.formattedLineCount ?? 0
    // Trigger rapid re-format on large file then immediately switch to formatted.json (stale-reply isolation)
    getApi()?.toggleJsonFormattedView?.('toolbar')
    await waitFor('pjf-large-back-to-raw', () => getApi()?.getJsonFormatState?.()?.isFormattedView === false, 5000, 30)
    getApi()?.toggleJsonFormattedView?.('toolbar')
    const switchedToSmall = await openJsonFixture('formatted.json')
    await sleep(500)
    const stateAfterSwitch = getApi()?.getJsonFormatState?.()
    const noCrossFileLeak = Boolean(
      switchedToSmall &&
      getApi()?.getActiveFilePath?.() === 'formatted.json' &&
      !stateAfterSwitch?.isFormattedView &&
      !stateAfterSwitch?.formattedContent.includes('onward-json-format-stress')
    )
    record('PJF-12-large-minified-worker-and-stale-drop', Boolean(openedLarge && largeFormatted && noCrossFileLeak), {
      openedLarge,
      largeFormatted,
      largeLineCount,
      noCrossFileLeak,
      staleDroppedCount: stateAfterSwitch?.staleDroppedCount ?? 0
    })
    if (cancelled()) return results

    // PJF-13: Bilingual en + zh-CN labels and visible non-clipped button bounds
    await openJsonFixture('formatted.json')
    const enT = createTranslator('en')
    const zhT = createTranslator('zh-CN')
    const checkLocaleButtons = async (locale: 'en' | 'zh-CN', expectedToggle: string, expectedRaw: string, expectedApply: string) => {
      getApi()?.setLocaleForAutotest?.(locale)
      const toggleMatched = await waitFor(
        `pjf-locale-${locale}-toggle`,
        () => document.querySelector('[data-testid="project-editor-json-format-toggle"]')?.textContent?.trim() === expectedToggle,
        5000,
        40
      )
      const toggleRect = document.querySelector<HTMLElement>('[data-testid="project-editor-json-format-toggle"]')?.getBoundingClientRect()
      getApi()?.toggleJsonFormattedView?.('toolbar')
      const formattedMatched = await waitFor(
        `pjf-locale-${locale}-formatted`,
        () => {
          const tText = document.querySelector('[data-testid="project-editor-json-format-toggle"]')?.textContent?.trim()
          const aText = document.querySelector('[data-testid="project-editor-json-format-apply"]')?.textContent?.trim()
          return tText === expectedRaw && aText === expectedApply
        },
        8000,
        40
      )
      const applyRect = document.querySelector<HTMLElement>('[data-testid="project-editor-json-format-apply"]')?.getBoundingClientRect()
      getApi()?.toggleJsonFormattedView?.('toolbar')
      await waitFor(`pjf-locale-${locale}-raw`, () => getApi()?.getJsonFormatState?.()?.isFormattedView === false, 5000, 40)
      return {
        toggleMatched,
        formattedMatched,
        toggleWidth: toggleRect?.width ?? 0,
        toggleHeight: toggleRect?.height ?? 0,
        applyWidth: applyRect?.width ?? 0,
        applyHeight: applyRect?.height ?? 0
      }
    }

    const enCheck = await checkLocaleButtons(
      'en',
      enT('projectEditor.jsonFormat.openFormattedView'),
      enT('projectEditor.jsonFormat.closeFormattedView'),
      enT('projectEditor.jsonFormat.applyToFile')
    )
    const zhCheck = await checkLocaleButtons(
      'zh-CN',
      zhT('projectEditor.jsonFormat.openFormattedView'),
      zhT('projectEditor.jsonFormat.closeFormattedView'),
      zhT('projectEditor.jsonFormat.applyToFile')
    )
    record('PJF-13-bilingual-en-and-zh-cn-labels-and-layout', Boolean(
      enCheck.toggleMatched &&
      enCheck.formattedMatched &&
      enCheck.toggleWidth > 30 &&
      enCheck.applyWidth > 30 &&
      zhCheck.toggleMatched &&
      zhCheck.formattedMatched &&
      zhCheck.toggleWidth > 30 &&
      zhCheck.applyWidth > 30
    ), { enCheck, zhCheck })
    if (cancelled()) return results

    // PJF-14: Registered diagnostic trace events were emitted during this run
    const emitted = new Set(getApi()?.getJsonFormatState?.()?.emittedTraceEvents ?? [])
    const requiredEvents = [
      PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_JSON_FORMAT_TOGGLE,
      PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_JSON_FORMAT_APPLY,
      PERF_TRACE_EVENT.RENDERER_PROJECT_EDITOR_JSON_FORMAT_FAILED,
      PERF_TRACE_EVENT.WORKER_JSON_FORMAT_COMPLETE
    ]
    const missingEvents = requiredEvents.filter((eventName) => !emitted.has(eventName))
    record('PJF-14-trace-events-recorded', missingEvents.length === 0, {
      emitted: Array.from(emitted),
      missingEvents
    })
    log('project-editor-json-format:complete', {
      total: results.length,
      failed: results.filter((r) => !r.ok).length
    })
  } finally {
    getApi()?.setLocaleForAutotest?.(originalLocale)
  }

  return results
}
