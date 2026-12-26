/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect, useId } from 'react'
import { SettingsDraftContext, useSettingsDraftController } from './SettingsDraft'
import { patchTaskFonts, resolveTaskFonts } from '../../themes/task-fonts'
import { ShortcutInput } from './ShortcutInput'
import { PromptInputSettings } from './PromptInputSettings'
import { FontSelector } from './FontSelector'
import { NumberInput } from './NumberInput'
import { ApplyToAllIcon } from './ApplyToAllIcon'
import { ThemeSelector } from './ThemeSelector'
import { DEFAULT_TERMINAL_FONT_SIZE, MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE } from '../../constants/terminal'
import { DEFAULT_GIT_DIFF_FONT_SIZE, MIN_GIT_DIFF_FONT_SIZE, MAX_GIT_DIFF_FONT_SIZE } from '../../constants/gitDiff'
import type { SettingsDebugApi } from '../../autotest/types'
import type { ShortcutConfig, TerminalStyleConfig, GlobalTerminalStyle } from '../../types/settings'
import type { AppInfo, DownloadErrorCode, UpdatePhase, UpdaterStatus } from '../../types/electron.d.ts'
import type { TranslationKey } from '../../i18n/core'
import { useI18n } from '../../i18n/useI18n'
import { useAppState } from '../../hooks/useAppState'
import { trackFeatureUse } from '../../telemetry/track-feature-use'
import { perfTraceDiagnostic } from '../../utils/perf-trace'
import { PERF_TRACE_EVENT } from '../../utils/perf-trace-names'
import { SETTINGS_PAGES, PAGE_LABELS, searchSettings, nextSettingsTab, type SettingsPage } from './settings-navigation'
import { resizedSettingsWidth } from './settings-panel-width'
import { PANEL_RESIZE_END_EVENT } from '../../terminal/terminal-resize-scheduler'
import { normalizePromptPanelPosition, PROMPT_PANEL_POSITIONS, type PromptPanelPosition } from '../../utils/prompt-panel-layout'
import {
  clampTabBarRows,
  DEFAULT_CUSTOM_TAB_BAR_ROWS,
  getTabBarMaxRows,
  isPresetTabBarLayout,
  MAX_TAB_BAR_ROWS,
  MIN_TAB_BAR_ROWS,
  normalizeTabBarLayout,
  TAB_BAR_PRESET_LAYOUTS,
  tabBarRowsLayout,
  type TabBarLayoutMode,
  type TabBarPresetLayoutMode
} from '../../utils/tab-bar-layout'
import {
  applyShortcutDraftUpdate,
  clearDormantSwitchTabDraft,
  listDormantSwitchTabEntries,
  switchTabShortcutKey
} from '../../utils/tab-shortcuts'
import './Settings.css'

interface SettingsProps {
  terminals: { id: string; title: string; customName?: string | null }[]
  onClose: () => void
  width: number
  onWidthChange: (width: number) => void
}

// Shortcut configuration items
interface ShortcutItem {
  key: keyof ShortcutConfig
  labelKey: TranslationKey
  labelParams?: { index: number }
}

// Shortcut groups
const SHORTCUT_GROUPS: { titleKey: TranslationKey; descriptionKey?: TranslationKey; items: ShortcutItem[] }[] = [
  {
    titleKey: 'settings.group.globalShortcuts',
    descriptionKey: 'settings.group.globalShortcuts.description',
    items: [
      { key: 'activateAndFocusPrompt', labelKey: 'settings.shortcut.togglePrompt' }
    ]
  },
  {
    titleKey: 'settings.group.windowShortcuts',
    descriptionKey: 'settings.group.windowShortcuts.description',
    items: [
      { key: 'focusPromptEditor', labelKey: 'settings.shortcut.focusPromptEditor' },
      { key: 'addToHistory', labelKey: 'settings.shortcut.addToHistory' }
    ]
  },
  {
    titleKey: 'settings.group.terminalActions',
    descriptionKey: 'settings.group.terminalActions.description',
    items: [
      { key: 'terminalGitDiff', labelKey: 'settings.shortcut.viewGitDiff' },
      { key: 'terminalGitHistory', labelKey: 'settings.shortcut.viewGitHistory' },
      { key: 'terminalChangeWorkDir', labelKey: 'settings.shortcut.changeWorkDir' },
      { key: 'terminalOpenWorkDir', labelKey: 'settings.shortcut.openWorkDir' },
      { key: 'terminalProjectEditor', labelKey: 'settings.shortcut.openProjectEditor' }
    ]
  },
  {
    titleKey: 'settings.group.terminalFocus',
    items: [
      { key: 'focusTerminal1', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 1 } },
      { key: 'focusTerminal2', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 2 } },
      { key: 'focusTerminal3', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 3 } },
      { key: 'focusTerminal4', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 4 } },
      { key: 'focusTerminal5', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 5 } },
      { key: 'focusTerminal6', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 6 } },
      { key: 'focusTerminal7', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 7 } },
      { key: 'focusTerminal8', labelKey: 'settings.shortcut.focusTask', labelParams: { index: 8 } }
    ]
  },
  {
    titleKey: 'settings.group.tabSwitch',
    items: []
  }
]

const TAB_NAV_SHORTCUT_ITEMS: readonly ShortcutItem[] = [
  { key: 'switchPrevTab', labelKey: 'settings.shortcut.switchPrevTab' },
  { key: 'switchNextTab', labelKey: 'settings.shortcut.switchNextTab' },
  { key: 'switchLastTab', labelKey: 'settings.shortcut.switchLastTab' },
  { key: 'searchTabs', labelKey: 'settings.shortcut.searchTabs' }
]

const TAB_BAR_LAYOUT_LABEL_KEYS: Record<TabBarPresetLayoutMode, TranslationKey> = {
  scroll: 'tabBar.layout.scrollShort',
  'rows-2': 'tabBar.layout.rows2',
  'rows-3': 'tabBar.layout.rows3',
  'rows-4': 'tabBar.layout.rows4'
}

interface UpdaterDebugPatch extends Partial<UpdaterStatus> {
  phase: UpdatePhase
}

interface MockCheckResult {
  delayMs: number
  patch: UpdaterDebugPatch
}

interface MockRestartResult {
  delayMs: number
  success: boolean
  error?: string
}

const DEFAULT_MOCK_ACTION_DELAY_MS = 180

function resolveFallbackReleaseOs(platform: string): AppInfo['releaseOs'] {
  switch (platform) {
    case 'darwin':
      return 'macos'
    case 'win32':
      return 'windows'
    case 'linux':
      return 'linux'
    default:
      return 'unknown'
  }
}

function createFallbackUpdaterStatus(appInfo: AppInfo | null, platform: string): UpdaterStatus {
  return {
    phase: appInfo?.isPackaged ? 'idle' : 'unsupported',
    supported: false,
    currentVersion: appInfo?.version ?? '0.0.0',
    currentTag: appInfo?.tag ?? null,
    currentChannel: appInfo?.releaseChannel ?? 'unknown',
    currentReleaseOs: appInfo?.releaseOs ?? resolveFallbackReleaseOs(platform),
    targetVersion: null,
    targetTag: null,
    downloadedFileName: null,
    lastCheckedAt: null,
    error: null,
    errorCode: null,
    bannerDismissed: false,
    downloadProgress: null
  }
}

const ERROR_CODE_I18N_MAP: Record<DownloadErrorCode, TranslationKey> = {
  'offline': 'settings.update.error.offline',
  'connection-failed': 'settings.update.error.connectionFailed',
  'timeout': 'settings.update.error.timeout',
  'stalled': 'settings.update.error.stalled',
  'http-error': 'settings.update.error.httpError',
  'checksum-mismatch': 'settings.update.error.checksumMismatch',
  'disk-error': 'settings.update.error.diskError',
  'aborted': 'settings.update.error.aborted'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function summarizeUpdateError(error: string | null | undefined): string | null {
  if (!error) return null
  const normalized = error.replace(/\s+/g, ' ').trim()
  if (normalized.length <= 120) return normalized
  return `${normalized.slice(0, 117)}...`
}

export function Settings({ terminals, onClose, width, onWidthChange }: SettingsProps) {
  const { t, locale, locales } = useI18n()
  const { state: appState } = useAppState()
  const [page, setPage] = useState<SettingsPage>('general')
  const [query, setQuery] = useState('')
  const [tabShortcutFilter, setTabShortcutFilter] = useState('')
  const [customTabRowsDraft, setCustomTabRowsDraft] = useState<number>(DEFAULT_CUSTOM_TAB_BAR_ROWS)
  const [customTabRowsInputText, setCustomTabRowsInputText] = useState<string | null>(null)
  const navigationId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const navigationRef = useRef<HTMLDivElement>(null)
  const pendingNavigation = useRef<{ target?: string; started: number } | null>(null)
  const [navigationRevision, setNavigationRevision] = useState(0)
  const [promptRevealRequest, setPromptRevealRequest] = useState(0)
  const [expandedShortcutGroups, setExpandedShortcutGroups] = useState<Record<string, boolean>>({})
  const searchResults = useMemo(() => searchSettings(query, t), [query, t])
  const navigateNow = useCallback((next: SettingsPage, target?: string) => {
    pendingNavigation.current = { target, started: performance.now() }
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'request', page: next, source: target ? 'search' : 'category' })
    setPage(next)
    setQuery('')
    setPromptRevealRequest(value => target === 'prompt-input' ? value + 1 : 0)
    if (next === 'shortcuts' && target && SHORTCUT_GROUPS.some(group => group.titleKey.split('.').at(-1) === target)) {
      setExpandedShortcutGroups(current => ({ ...current, [target]: true }))
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_SHORTCUT_GROUP, { group: target, reason: 'expand-search' })
    } else if (next !== 'shortcuts') {
      setExpandedShortcutGroups({})
    }
    setNavigationRevision(value => value + 1)
  }, [])
  useLayoutEffect(() => {
    const pending = pendingNavigation.current
    if (!pending) return
    pendingNavigation.current = null
    const target = pending.target ? contentRef.current?.querySelector<HTMLElement>(`[data-settings-target="${pending.target}"]`) : null
    if (target) {
      target.scrollIntoView({ block: 'nearest', behavior: 'instant' })
      target.focus({ preventScroll: true })
    } else if (contentRef.current) contentRef.current.scrollTop = 0
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'applied', page, targeted: Boolean(target), durationMs: performance.now() - pending.started })
  }, [page, navigationRevision])
  const isAutotest = window.electronAPI.debug.autotest
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [updaterStatus, setUpdaterStatus] = useState<UpdaterStatus | null>(null)
  const [debugUpdaterStatus, setDebugUpdaterStatus] = useState<UpdaterStatus | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [isCheckingForUpdate, setIsCheckingForUpdate] = useState(false)
  const [isRestartingForUpdate, setIsRestartingForUpdate] = useState(false)
  const [selectedTerminalId, setSelectedTerminalId] = useState<string>(
    terminals[0]?.id || ''
  )
  const [isDragging, setIsDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const draftController = useSettingsDraftController(page, containerRef)
  const { settings, update: updateDraft } = draftController.session
  const navigate = useCallback((next: SettingsPage, target?: string) => {
    if (next === page) { navigateNow(next, target); return }
    void draftController.leave('category').then(allowed => { if (allowed) navigateNow(next, target) })
  }, [page, navigateNow, draftController.leave])
  const updateShortcut = useCallback((key: keyof ShortcutConfig, value: string | null) => {
    updateDraft(current => ({
      ...current,
      shortcuts: applyShortcutDraftUpdate(current.shortcuts, String(key), value)
    }))
  }, [updateDraft])
  const updateTerminalStyle = useCallback((terminalId: string, style: Partial<TerminalStyleConfig>) => {
    updateDraft(current => ({ ...current, terminalStyles: { ...current.terminalStyles,
      [terminalId]: patchTaskFonts(terminalId, current.terminalStyles[terminalId] ?? current.globalTerminalStyle, style) } }))
  }, [updateDraft])
  const applyStyleGlobally = useCallback((field: keyof GlobalTerminalStyle, value: string | number | null) => {
    updateDraft(current => ({ ...current, globalTerminalStyle: { ...current.globalTerminalStyle, [field]: value },
      terminalStyles: Object.fromEntries(Object.entries(current.terminalStyles).map(([id, style]) => [id, patchTaskFonts(id, style, { [field]: value })])) }))
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_FONTS, { reason: 'draft-apply-all', field })
  }, [updateDraft])
  const dragStartRef = useRef<{ x: number; width: number; started: number } | null>(null)
  const updateActionButtonRef = useRef<HTMLButtonElement>(null)
  const debugActionCountsRef = useRef({ checkNow: 0, restartToUpdate: 0 })
  const debugNextCheckResultRef = useRef<MockCheckResult | null>(null)
  const debugNextRestartResultRef = useRef<MockRestartResult | null>(null)
  const debugCheckTimerRef = useRef<number | null>(null)
  const debugRestartTimerRef = useRef<number | null>(null)
  const effectiveUpdaterStatus = debugUpdaterStatus ?? updaterStatus
  const isDevChannel = effectiveUpdaterStatus?.currentChannel === 'dev'
  const updateStatusKey: TranslationKey = (() => {
    switch (effectiveUpdaterStatus?.phase) {
      case 'checking':
        return 'settings.update.statusValue.checking'
      case 'available':
        return 'settings.update.statusValue.available'
      case 'downloading':
        return 'settings.update.statusValue.downloading'
      case 'preparing':
        return 'settings.update.statusValue.preparing'
      case 'downloaded':
        return 'settings.update.statusValue.downloaded'
      case 'up-to-date':
        return 'settings.update.statusValue.up-to-date'
      case 'unsupported':
        return 'settings.update.statusValue.unsupported'
      case 'error':
        return 'settings.update.statusValue.error'
      default:
        return isDevChannel ? 'settings.update.statusValue.idle.dev' : 'settings.update.statusValue.idle'
    }
  })()
  const updateActionKey: TranslationKey = (() => {
    if (isRestartingForUpdate) {
      return 'settings.update.action.restarting'
    }
    if (isCheckingForUpdate || effectiveUpdaterStatus?.phase === 'checking') {
      return 'settings.update.action.checking'
    }
    switch (effectiveUpdaterStatus?.phase) {
      case 'available':
        return 'settings.update.action.download'
      case 'downloading':
        return 'settings.update.action.downloading'
      case 'preparing':
        return 'settings.update.action.preparing'
      case 'downloaded':
        return 'settings.update.action.restart'
      default:
        return 'settings.update.action.checkNow'
    }
  })()
  const isUpdateActionDisabled =
    !effectiveUpdaterStatus ||
    effectiveUpdaterStatus.phase === 'unsupported' ||
    effectiveUpdaterStatus.phase === 'checking' ||
    effectiveUpdaterStatus.phase === 'downloading' ||
    effectiveUpdaterStatus.phase === 'preparing' ||
    isCheckingForUpdate ||
    isRestartingForUpdate

  // Get the style of the currently selected terminal
  const currentTerminalStyle = useMemo(() => {
    return settings ? resolveTaskFonts(settings, selectedTerminalId) : null
  }, [selectedTerminalId, settings])

  useEffect(() => {
    if (!terminals.some(terminal => terminal.id === selectedTerminalId)) {
      setSelectedTerminalId(terminals[0]?.id ?? '')
      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_FONTS, { reason: 'selection-fallback', available: terminals.length })
    }
  }, [terminals, selectedTerminalId])


  // Handle shortcut changes
  const handleShortcutChange = useCallback((key: keyof ShortcutConfig, value: string | null) => {
    updateShortcut(key, value)
  }, [updateShortcut])

  // Handling terminal style changes
  const handleStyleChange = useCallback((key: keyof TerminalStyleConfig, value: string | number | null) => {
    if (!selectedTerminalId) return
    updateTerminalStyle(selectedTerminalId, { [key]: value } as Partial<TerminalStyleConfig>)
  }, [selectedTerminalId, updateTerminalStyle])


  // Handling terminal selection changes
  const handleTerminalSelect = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedTerminalId(e.target.value)
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_FONTS, { reason: 'select-task' })
  }, [])

  // Handling font size changes
  const handleFontSizeChange = useCallback((value: number | null) => {
    handleStyleChange('fontSize', value)
  }, [handleStyleChange])


  const handleGitDiffFontSizeChange = useCallback((value: number | null) => {
    handleStyleChange('gitDiffFontSize', value)
  }, [handleStyleChange])

  const handleApplyGlobally = useCallback((field: keyof GlobalTerminalStyle) => {
    if (!currentTerminalStyle) return
    applyStyleGlobally(field, currentTerminalStyle[field])
  }, [applyStyleGlobally, currentTerminalStyle])

  const handleLanguageChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const language = e.target.value as typeof locale
    updateDraft(current => ({ ...current, language }))
  }, [updateDraft])

  const handlePromptPanelPositionChange = useCallback((position: PromptPanelPosition) => {
    updateDraft(current => ({ ...current, promptPanelPosition: position }))
  }, [updateDraft])

  const handleTabBarLayoutChange = useCallback((tabBarLayout: TabBarLayoutMode) => {
    if (!isPresetTabBarLayout(tabBarLayout)) {
      setCustomTabRowsDraft(getTabBarMaxRows(tabBarLayout))
    }
    updateDraft(current => ({ ...current, tabBarLayout }))
  }, [updateDraft])

  const handleClearAllDormantTabShortcuts = useCallback(() => {
    const dormant = listDormantSwitchTabEntries(settings?.shortcuts, appState.tabs.length)
    if (dormant.length === 0) return
    updateDraft(current => ({
      ...current,
      shortcuts: clearDormantSwitchTabDraft(current.shortcuts, appState.tabs.length)
    }))
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_TAB_SHORTCUTS_DORMANT, {
      clearedCount: dormant.length,
      tabCount: appState.tabs.length
    })
  }, [settings?.shortcuts, appState.tabs.length, updateDraft])

  const formatUpdateTimestamp = useCallback((value: number) => {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(value)
  }, [locale])

  const updateDetailText = useMemo(() => {
    const summarizedActionError = summarizeUpdateError(actionError)
    if (summarizedActionError) {
      return t('settings.update.detail.error', { error: summarizedActionError })
    }
    if (!effectiveUpdaterStatus) return null

    if (effectiveUpdaterStatus.phase === 'error' && effectiveUpdaterStatus.error) {
      // Use localized error message when a known error code is available;
      // fall back to the raw error string for unclassified errors.
      const i18nKey = effectiveUpdaterStatus.errorCode
        ? ERROR_CODE_I18N_MAP[effectiveUpdaterStatus.errorCode]
        : null
      if (i18nKey) {
        return t(i18nKey)
      }
      const summarizedStatusError = summarizeUpdateError(effectiveUpdaterStatus.error)
      if (summarizedStatusError) {
        return t('settings.update.detail.error', { error: summarizedStatusError })
      }
    }
    if (effectiveUpdaterStatus.phase === 'downloading') {
      const progress = effectiveUpdaterStatus.downloadProgress
      if (progress && progress.downloadedBytes > 0) {
        const speed = formatBytes(progress.bytesPerSecond)
        if (progress.totalBytes > 0) {
          return t('settings.update.detail.downloadProgress', {
            downloaded: formatBytes(progress.downloadedBytes),
            total: formatBytes(progress.totalBytes),
            speed
          })
        }
        return t('settings.update.detail.downloadProgressUnknown', {
          downloaded: formatBytes(progress.downloadedBytes),
          speed
        })
      }
      if (effectiveUpdaterStatus.targetVersion) {
        return t('settings.update.detail.targetVersion', { version: effectiveUpdaterStatus.targetVersion })
      }
      return null
    }
    if (effectiveUpdaterStatus.phase === 'preparing') {
      if (effectiveUpdaterStatus.targetVersion) {
        return t('settings.update.detail.preparing', { version: effectiveUpdaterStatus.targetVersion })
      }
      return null
    }
    if (effectiveUpdaterStatus.phase === 'downloaded' && effectiveUpdaterStatus.targetVersion) {
      const targetLine = t('settings.update.detail.targetVersion', { version: effectiveUpdaterStatus.targetVersion })
      const summarizedStatusError = summarizeUpdateError(effectiveUpdaterStatus.error)
      if (summarizedStatusError) {
        return `${targetLine} (${t('settings.update.detail.error', { error: summarizedStatusError })})`
      }
      return targetLine
    }
    if (effectiveUpdaterStatus.phase === 'unsupported') {
      return t('settings.update.detail.unsupported')
    }
    if (effectiveUpdaterStatus.lastCheckedAt) {
      return t('settings.update.detail.lastChecked', {
        time: formatUpdateTimestamp(effectiveUpdaterStatus.lastCheckedAt)
      })
    }
    return null
  }, [actionError, effectiveUpdaterStatus, formatUpdateTimestamp, t])
  const targetChannelValue = appInfo?.releaseChannel === 'stable' ? 'stable' : appInfo?.releaseChannel === 'dev' ? 'dev' : 'daily'
  const isUpdateDetailError = Boolean(actionError) || effectiveUpdaterStatus?.phase === 'error' || (effectiveUpdaterStatus?.phase === 'downloaded' && Boolean(effectiveUpdaterStatus.error))
  const isUpdateDetailSuccess = effectiveUpdaterStatus?.phase === 'up-to-date'
  const updateStatusLabel = t(updateStatusKey)
  const updateActionLabel = t(updateActionKey)

  const clearPendingTimer = (timerRef: React.MutableRefObject<number | null>) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const buildUpdaterStatus = useCallback((patch: UpdaterDebugPatch): UpdaterStatus => {
    const base =
      debugUpdaterStatus ??
      updaterStatus ??
      createFallbackUpdaterStatus(appInfo, window.electronAPI.platform)
    const nextStatus = {
      ...base,
      ...patch
    }
    if (patch.error === null && patch.errorCode === undefined) {
      nextStatus.errorCode = null
    }
    if (patch.phase !== 'downloading' && patch.downloadProgress === undefined) {
      nextStatus.downloadProgress = null
    }
    return nextStatus
  }, [appInfo, debugUpdaterStatus, updaterStatus])

  const resetMockUpdater = useCallback(() => {
    clearPendingTimer(debugCheckTimerRef)
    clearPendingTimer(debugRestartTimerRef)
    debugActionCountsRef.current = { checkNow: 0, restartToUpdate: 0 }
    debugNextCheckResultRef.current = null
    debugNextRestartResultRef.current = null
    setDebugUpdaterStatus(null)
    setActionError(null)
    setIsCheckingForUpdate(false)
    setIsRestartingForUpdate(false)
    return true
  }, [])

  const handleCheckNow = useCallback(async () => {
    if (!effectiveUpdaterStatus || isUpdateActionDisabled || effectiveUpdaterStatus.phase === 'downloaded') {
      return
    }

    setActionError(null)

    if (isAutotest && debugUpdaterStatus) {
      debugActionCountsRef.current.checkNow += 1
      setIsCheckingForUpdate(true)
      setDebugUpdaterStatus(buildUpdaterStatus({
        phase: 'checking',
        supported: effectiveUpdaterStatus.supported,
        error: null
      }))

      const nextCheckResult = debugNextCheckResultRef.current
      const nextStatus = buildUpdaterStatus(
        nextCheckResult?.patch ?? {
          phase: 'up-to-date',
          supported: effectiveUpdaterStatus.supported,
          targetVersion: null,
          targetTag: null,
          downloadedFileName: null,
          lastCheckedAt: Date.now(),
          error: null,
          bannerDismissed: false
        }
      )

      clearPendingTimer(debugCheckTimerRef)
      debugCheckTimerRef.current = window.setTimeout(() => {
        setDebugUpdaterStatus(nextStatus)
        setIsCheckingForUpdate(false)
        debugNextCheckResultRef.current = null
        debugCheckTimerRef.current = null
      }, nextCheckResult?.delayMs ?? DEFAULT_MOCK_ACTION_DELAY_MS)
      return
    }

    setIsCheckingForUpdate(true)
    try {
      const status = await window.electronAPI.updater.checkNow()
      setUpdaterStatus(status)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setIsCheckingForUpdate(false)
    }
  }, [buildUpdaterStatus, debugUpdaterStatus, effectiveUpdaterStatus, isAutotest, isUpdateActionDisabled])

  const handleRestartToUpdate = useCallback(async () => {
    if (!effectiveUpdaterStatus || isUpdateActionDisabled || effectiveUpdaterStatus.phase !== 'downloaded') {
      return
    }

    setActionError(null)

    if (isAutotest && debugUpdaterStatus) {
      debugActionCountsRef.current.restartToUpdate += 1
      setIsRestartingForUpdate(true)

      const nextRestartResult = debugNextRestartResultRef.current ?? {
        delayMs: DEFAULT_MOCK_ACTION_DELAY_MS,
        success: true
      }

      clearPendingTimer(debugRestartTimerRef)
      debugRestartTimerRef.current = window.setTimeout(() => {
        setIsRestartingForUpdate(false)
        if (!nextRestartResult.success) {
          setActionError(nextRestartResult.error ?? 'Mock restart failed.')
        }
        debugNextRestartResultRef.current = null
        debugRestartTimerRef.current = null
      }, nextRestartResult.delayMs)
      return
    }

    setIsRestartingForUpdate(true)
    try {
      const result = await window.electronAPI.updater.restartToUpdate()
      if (!result.success) {
        setActionError(result.error || 'Restart action is unavailable.')
        setIsRestartingForUpdate(false)
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
      setIsRestartingForUpdate(false)
    }
  }, [debugUpdaterStatus, effectiveUpdaterStatus, isAutotest, isUpdateActionDisabled])

  const handleDownloadNow = useCallback(async () => {
    if (!effectiveUpdaterStatus || effectiveUpdaterStatus.phase !== 'available') return
    setActionError(null)
    try {
      const status = await window.electronAPI.updater.downloadNow()
      setUpdaterStatus(status)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    }
  }, [effectiveUpdaterStatus])

  const handleUpdateAction = useCallback(async () => {
    if (!effectiveUpdaterStatus || isUpdateActionDisabled) {
      return
    }
    if (effectiveUpdaterStatus.phase === 'downloaded') {
      await handleRestartToUpdate()
      return
    }
    if (effectiveUpdaterStatus.phase === 'available') {
      await handleDownloadNow()
      return
    }
    await handleCheckNow()
  }, [effectiveUpdaterStatus, handleCheckNow, handleDownloadNow, handleRestartToUpdate, isUpdateActionDisabled])

  // Handle drag start
  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    dragStartRef.current = { x: e.clientX, width: containerRef.current?.getBoundingClientRect().width ?? width, started: performance.now() }
    document.body.classList.add('resizing-settings-panel')
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_RESIZE, { stage: 'start', width: dragStartRef.current.width })
    setIsDragging(true)
  }, [width])

  // Handle drag move and end
  useEffect(() => {
    let isActive = true
    window.electronAPI.appInfo.get()
      .then((info) => {
        if (isActive) {
          setAppInfo(info)
        }
      })
      .catch(() => {})

    window.electronAPI.updater.getStatus()
      .then((status) => {
        if (isActive) {
          setUpdaterStatus(status)
        }
      })
      .catch(() => {})

    const unsubscribe = window.electronAPI.updater.onStatusChanged((status) => {
      setUpdaterStatus(status)
    })

    return () => {
      isActive = false
      unsubscribe()
    }
  }, [])

  // Product telemetry: Settings surface mounted (opened) — count once per open.
  useEffect(() => {
    trackFeatureUse('settings-open')
    perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'opened', page: 'general' })
    return () => perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'closed' })
  }, [])

  const handleTelemetryToggle = useCallback(() => {
    updateDraft(current => ({ ...current, telemetryConsent: current.telemetryConsent !== true }))
  }, [updateDraft])

  const handlePerformanceDiagnosticsToggle = useCallback(() => {
    updateDraft(current => ({ ...current, performanceDiagnosticsEnabled: !current.performanceDiagnosticsEnabled }))
  }, [updateDraft])

  useEffect(() => {
    if (debugUpdaterStatus || updaterStatus?.phase === 'downloaded') return
    if (!actionError) return
    setActionError(null)
  }, [actionError, debugUpdaterStatus, updaterStatus?.phase])

  useEffect(() => {
    return () => {
      clearPendingTimer(debugCheckTimerRef)
      clearPendingTimer(debugRestartTimerRef)
    }
  }, [])

  useEffect(() => {
    if (!isAutotest) return

    const debugWindow = window as Window & { __onwardSettingsDebug?: SettingsDebugApi }
    const api: SettingsDebugApi = {
      isOpen: () => true,
      setPanelWidth: onWidthChange,
      getUpdaterState: () => ({
        phase: effectiveUpdaterStatus?.phase ?? 'idle',
        supported: Boolean(effectiveUpdaterStatus?.supported),
        statusLabel: updateStatusLabel,
        actionLabel: updateActionLabel,
        actionDisabled: isUpdateActionDisabled,
        detailText: updateDetailText,
        actionCounts: { ...debugActionCountsRef.current },
        targetVersion: effectiveUpdaterStatus?.targetVersion ?? null,
        lastCheckedAt: effectiveUpdaterStatus?.lastCheckedAt ?? null,
        actionError
      }),
      setMockUpdaterStatus: (patch) => {
        clearPendingTimer(debugCheckTimerRef)
        clearPendingTimer(debugRestartTimerRef)
        setDebugUpdaterStatus(buildUpdaterStatus(patch))
        setActionError(null)
        setIsCheckingForUpdate(false)
        setIsRestartingForUpdate(false)
        return true
      },
      setMockNextCheckResult: (patch, delayMs = DEFAULT_MOCK_ACTION_DELAY_MS) => {
        debugNextCheckResultRef.current = { delayMs, patch }
        return true
      },
      setMockRestartResult: (result) => {
        debugNextRestartResultRef.current = {
          delayMs: result.delayMs ?? DEFAULT_MOCK_ACTION_DELAY_MS,
          success: result.success,
          error: result.error
        }
        return true
      },
      clickUpdateAction: async () => {
        const button = updateActionButtonRef.current
        if (!button || button.disabled) {
          return false
        }
        button.click()
        await Promise.resolve()
        return true
      },
      resetMockUpdater
    }

    debugWindow.__onwardSettingsDebug = api
    return () => {
      if (debugWindow.__onwardSettingsDebug === api) {
        delete debugWindow.__onwardSettingsDebug
      }
    }
  }, [
    actionError,
    buildUpdaterStatus,
    effectiveUpdaterStatus,
    isAutotest,
    isUpdateActionDisabled,
    onWidthChange,
    resetMockUpdater,
    updateActionLabel,
    updateDetailText,
    updateStatusLabel
  ])

  useEffect(() => {
    if (!isDragging) return
    document.body.classList.add('resizing-settings-panel')

    const handleMouseMove = (e: MouseEvent) => {
      const start = dragStartRef.current
      if (start) onWidthChange(resizedSettingsWidth(start.width, e.clientX - start.x))
    }

    const handleMouseUp = () => {
      const start = dragStartRef.current
      if (start) perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_RESIZE, { stage: 'end', width: containerRef.current?.getBoundingClientRect().width, durationMs: performance.now() - start.started })
      dragStartRef.current = null
      document.body.classList.remove('resizing-settings-panel')
      setIsDragging(false)
      window.dispatchEvent(new CustomEvent(PANEL_RESIZE_END_EVENT, { detail: { source: 'settings-panel' } }))
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      document.body.classList.remove('resizing-settings-panel')
      if (dragStartRef.current) {
        perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_RESIZE, { stage: 'dispose', durationMs: performance.now() - dragStartRef.current.started })
        dragStartRef.current = null
        window.dispatchEvent(new CustomEvent(PANEL_RESIZE_END_EVENT, { detail: { source: 'settings-panel' } }))
      }
    }
  }, [isDragging, onWidthChange])

  return (
    <SettingsDraftContext.Provider value={draftController.session}>
    <div
      ref={containerRef}
      className={`settings-container ${isDragging ? 'is-dragging' : ''}`}
      style={{ width: `${width}px` }}
    >
      {/* Drag strip */}
      <div
        className="settings-resize-handle"
        onMouseDown={handleDragStart}
      />
      {/* Header */}
      <div className="settings-header">
        <span className="settings-title">{t('settings.title')}</span>
        <button className="settings-close-btn" onClick={onClose} title={t('settings.close')}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div className="settings-search">
        <input type="search" value={query} data-testid="settings-search" maxLength={128}
          placeholder={t('settings.search.placeholder')} aria-label={t('settings.search.placeholder')}
          onChange={event => setQuery(event.target.value)}
          onBlur={() => { if (query.trim()) perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'search', count: searchResults.length }) }}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.stopPropagation(); setQuery('')
              perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'search-cleared' })
            }
            if (event.key === 'Enter' && searchResults[0]) { event.preventDefault(); navigate(searchResults[0].page, searchResults[0].target) }
          }} />
        {query.trim() && <div className="settings-search-results" aria-label={t('settings.search.results')}>
          {searchResults.length ? searchResults.map(result => <button type="button" key={result.target}
            data-testid={`settings-search-${result.target}`} onClick={() => navigate(result.page, result.target)}>
            <strong>{t(result.label)}</strong><span>{t(PAGE_LABELS[result.page])}</span>
          </button>) : <p role="status">{t('settings.search.empty')}</p>}
        </div>}
      </div>
      <div className="settings-pages">
        <div className="settings-navigation" ref={navigationRef} role="tablist" aria-orientation="vertical" aria-label={t('settings.navigation')}>
          {SETTINGS_PAGES.map((id, index) => <button type="button" key={id} role="tab" id={`${navigationId}-${id}`}
            data-testid={`settings-tab-${id}`} aria-selected={page === id} aria-controls={`${navigationId}-panel`}
            tabIndex={page === id ? 0 : -1} onClick={() => navigate(id)} onKeyDown={event => {
              const next = nextSettingsTab(index, event.key)
              if (next !== null) {
                event.preventDefault()
                navigationRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
                perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_NAVIGATION, { reason: 'tab-focus', index: next })
              }
            }}>{t(PAGE_LABELS[id])}</button>)}
        </div>
        <label className="settings-navigation-compact"><span>{t('settings.navigation')}</span>
          <select data-testid="settings-page-select" value={page} onChange={event => navigate(event.target.value as SettingsPage)}>
            {SETTINGS_PAGES.map(id => <option key={id} value={id}>{t(PAGE_LABELS[id])}</option>)}
          </select>
        </label>
      <div className="settings-content" ref={contentRef} role="tabpanel" id={`${navigationId}-panel`} aria-label={t(PAGE_LABELS[page])} tabIndex={0} data-settings-page={page}>
        <fieldset className="settings-page-fields" disabled={draftController.session.saving}>
        <h2 className="settings-page-heading">{t(PAGE_LABELS[page])}</h2>
        {page !== 'about' && <p className="settings-save-page-hint">{t('settings.save.hint')}</p>}
        {page === 'about' && <>
        {/* Version Info */}
        <div className="settings-version">
          <span className="settings-version-number">{appInfo?.tag || `v${appInfo?.version || '2.0.1'}`}</span>
          <span className="settings-version-label">{t('settings.versionLabel')}</span>
          <span className="settings-version-copyright">Copyright 2026 OPPO</span>
        </div>

        <div className="settings-section" data-settings-target="updates" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.section.updates')}</div>
          <div className="settings-section-content">
            <div className="settings-group settings-group-updates">
              <div className="settings-update-action-row">
                <div className="settings-update-action-copy">
                  <div className="settings-update-action-label">{t('settings.update.checkLabel')}</div>
                  {(isUpdateDetailSuccess || updateDetailText) && (
                    <div
                      className={`settings-update-action-detail${isUpdateDetailError ? ' is-error' : ''}${isUpdateDetailSuccess ? ' is-success' : ''}`}
                      data-testid="settings-update-detail"
                    >
                      {isUpdateDetailSuccess && <div>{t('settings.update.detail.upToDate')}</div>}
                      {updateDetailText && <div>{updateDetailText}</div>}
                    </div>
                  )}
                  {((effectiveUpdaterStatus?.phase === 'downloading' && effectiveUpdaterStatus.downloadProgress) || effectiveUpdaterStatus?.phase === 'preparing') && (
                    <div className="settings-update-progress" data-testid="settings-update-progress">
                      <div className="settings-update-progress-track">
                        <div
                          className="settings-update-progress-fill"
                          style={{
                            width: effectiveUpdaterStatus.phase === 'downloading' && effectiveUpdaterStatus.downloadProgress && effectiveUpdaterStatus.downloadProgress.percent >= 0
                              ? `${effectiveUpdaterStatus.downloadProgress.percent}%`
                              : '100%',
                            ...(effectiveUpdaterStatus.phase === 'preparing' || (effectiveUpdaterStatus.downloadProgress && effectiveUpdaterStatus.downloadProgress.percent < 0)
                              ? { animation: 'settings-progress-indeterminate 1.5s ease-in-out infinite' }
                              : {})
                          }}
                        />
                      </div>
                      {effectiveUpdaterStatus.phase === 'downloading' && effectiveUpdaterStatus.downloadProgress && effectiveUpdaterStatus.downloadProgress.percent >= 0 && (
                        <span className="settings-update-progress-pct">
                          {effectiveUpdaterStatus.downloadProgress.percent}%
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <button
                  ref={updateActionButtonRef}
                  className="reset-btn settings-update-action-btn"
                  type="button"
                  onClick={() => {
                    void handleUpdateAction()
                  }}
                  disabled={isUpdateActionDisabled}
                  title={updateActionLabel}
                  data-testid="settings-update-action"
                >
                  {updateActionLabel}
                </button>
              </div>

              <div className="settings-update-row">
                <div className="settings-row">
                  <span className="settings-row-label">{t('settings.update.targetChannel')}</span>
                  <div className="settings-row-input">
                    <div className="onward-select-shell">
                      <select
                        className="font-selector onward-select onward-select--control"
                        value={targetChannelValue}
                        disabled
                        aria-label={t('settings.update.targetChannel')}
                        data-testid="settings-update-channel-select"
                      >
                        <option value="daily">{t('settings.update.channel.daily')}</option>
                        <option value="dev">{t('settings.update.channel.dev')}</option>
                        <option value="stable">{t('settings.update.channel.stable')}</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>

              <div className="settings-placeholder-note">
                <div className="settings-placeholder-title">{t('settings.update.placeholderTitle')}</div>
                <div className="settings-placeholder-text">{t('settings.update.placeholderBody')}</div>
              </div>
            </div>
          </div>
        </div>

        </>}
        {page === 'general' && <>
        <div className="settings-section" data-settings-target="terminalKeyboard" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.keyboard.title')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <div className="settings-row">
                <div className="settings-diagnostics-info">
                  <label className="settings-diagnostics-toggle">
                    <input type="checkbox" data-testid="settings-terminal-option-meta"
                      checked={settings?.terminalMacOptionIsMeta === true}
                      onChange={event => {
                        const enabled = event.target.checked
                        updateDraft(current => ({ ...current, terminalMacOptionIsMeta: enabled }))
                        perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_TERMINAL_KEYBOARD_SETTINGS, { reason: 'draft-changed', macOptionIsMeta: enabled })
                      }} />
                    <span>{t('settings.keyboard.optionMeta')}</span>
                  </label>
                  <p className="settings-diagnostics-description">{t('settings.keyboard.optionMetaDescription')}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
        {/* Diagnostics Section (gated on ONWARD_FEATURE_GIT_DIFF_PERFORMANCE_DIAGNOSTICS) */}
        {window.electronAPI?.debug?.featureFlags?.gitDiffPerformanceDiagnostics !== false && (
          <div className="settings-section" data-settings-target="diagnostics" tabIndex={-1}>
            <div className="settings-section-title">{t('settings.section.diagnostics')}</div>
            <div className="settings-section-content">
              <div className="settings-group">
                <div className="settings-row">
                  <div className="settings-diagnostics-info">
                    <label className="settings-diagnostics-toggle">
                      <input
                        type="checkbox"
                        checked={settings?.performanceDiagnosticsEnabled === true}
                        onChange={handlePerformanceDiagnosticsToggle}
                        data-testid="settings-performance-diagnostics-toggle"
                      />
                      <span>{t('settings.diagnostics.performanceToggle')}</span>
                    </label>
                    <p className="settings-diagnostics-description">
                      {t('settings.diagnostics.performanceDescription')}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Language Section */}
        <div className="settings-section" data-settings-target="language" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.language.label')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <div className="settings-row">
                <span className="settings-row-label">{t('settings.language.selectLabel')}</span>
                <div className="settings-row-input">
                  <div className="onward-select-shell">
                    <select
                      className="font-selector onward-select onward-select--control"
                      value={settings?.language ?? locale}
                      onChange={handleLanguageChange}
                      aria-label={t('settings.language.selectLabel')}
                      data-testid="settings-language-select"
                    >
                      {locales.map(option => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Prompt Panel Position Section */}
        <div className="settings-section" data-settings-target="promptPanelPosition" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.promptPanel.title')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <div className="settings-prompt-position-group">
                <div className="settings-prompt-position-header">
                  <span className="settings-row-label">{t('settings.promptPanel.positionLabel')}</span>
                  <p className="settings-prompt-position-description">
                    {t('settings.promptPanel.positionDescription')}
                  </p>
                </div>
                <div
                  className="settings-segmented-control"
                  role="radiogroup"
                  aria-label={t('settings.promptPanel.positionLabel')}
                  data-testid="settings-prompt-position-group"
                >
                  {PROMPT_PANEL_POSITIONS.map((pos) => {
                    const currentPos = normalizePromptPanelPosition(settings?.promptPanelPosition)
                    const isActive = currentPos === pos
                    const labelKey = `settings.promptPanel.position.${pos}` as const
                    return (
                      <button
                        key={pos}
                        type="button"
                        role="radio"
                        aria-checked={isActive}
                        className={`settings-segmented-btn${isActive ? ' is-active' : ''}`}
                        data-testid={`settings-prompt-position-${pos}`}
                        onClick={() => handlePromptPanelPositionChange(pos)}
                      >
                        <svg className="settings-segmented-icon" viewBox="0 0 18 14" fill="none" aria-hidden="true">
                          <rect x="1" y="1" width="16" height="12" rx="2" stroke="currentColor" strokeWidth="1.4" />
                          {pos === 'left' && (
                            <rect x="2.2" y="2.2" width="4.8" height="9.6" rx="1" fill="currentColor" />
                          )}
                          {pos === 'bottom' && (
                            <rect x="2.2" y="8.2" width="13.6" height="3.6" rx="1" fill="currentColor" />
                          )}
                          {pos === 'right' && (
                            <rect x="11" y="2.2" width="4.8" height="9.6" rx="1" fill="currentColor" />
                          )}
                        </svg>
                        <span className="settings-segmented-label">{t(labelKey)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Tab Bar Overflow Layout Section */}
        <div className="settings-section" data-settings-target="tabBarLayout" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.tabBarLayout.title')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <div className="settings-prompt-position-group">
                <div className="settings-prompt-position-header">
                  <span className="settings-row-label">{t('settings.tabBarLayout.label')}</span>
                  <p className="settings-prompt-position-description">
                    {t('settings.tabBarLayout.description')}
                  </p>
                </div>
                {(() => {
                  const currentLayout = normalizeTabBarLayout(settings?.tabBarLayout)
                  const isCustomActive = !isPresetTabBarLayout(currentLayout)
                  const displayedCustomRows = isCustomActive ? getTabBarMaxRows(currentLayout) : customTabRowsDraft
                  const inputValue = customTabRowsInputText ?? String(displayedCustomRows)
                  const applyCustomRows = (rawRows: number) => {
                    const clamped = clampTabBarRows(rawRows)
                    setCustomTabRowsDraft(clamped)
                    setCustomTabRowsInputText(null)
                    handleTabBarLayoutChange(tabBarRowsLayout(clamped))
                  }
                  const commitCustomRowsText = (rawText: string) => {
                    const parsed = Number.parseInt(rawText, 10)
                    if (Number.isFinite(parsed)) {
                      applyCustomRows(parsed)
                    } else {
                      setCustomTabRowsInputText(null)
                    }
                  }
                  return (
                    <>
                      <div
                        className="settings-segmented-control settings-segmented-control--4"
                        role="radiogroup"
                        aria-label={t('settings.tabBarLayout.label')}
                        data-testid="settings-tab-bar-layout-group"
                      >
                        {TAB_BAR_PRESET_LAYOUTS.map((mode) => {
                          const isActive = currentLayout === mode
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={isActive}
                              className={`settings-segmented-btn${isActive ? ' is-active' : ''}`}
                              data-testid={`settings-tab-bar-layout-${mode}`}
                              onClick={() => handleTabBarLayoutChange(mode)}
                            >
                              <svg className="settings-segmented-icon" viewBox="0 0 18 14" fill="none" aria-hidden="true">
                                <rect x="1" y="1" width="16" height="12" rx="2" stroke="currentColor" strokeWidth="1.3" />
                                {mode === 'scroll' && (
                                  <>
                                    <rect x="2.5" y="3" width="13" height="2.4" rx="0.8" fill="currentColor" />
                                    <path d="M5 9.2h8m-6.2-1.6L5 9.2l1.8 1.6m4.4-3.2L13 9.2l-1.8 1.6" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
                                  </>
                                )}
                                {mode === 'rows-2' && (
                                  <>
                                    <rect x="2.5" y="3" width="13" height="2.2" rx="0.7" fill="currentColor" />
                                    <rect x="2.5" y="6.6" width="13" height="2.2" rx="0.7" fill="currentColor" />
                                  </>
                                )}
                                {mode === 'rows-3' && (
                                  <>
                                    <rect x="2.5" y="2.6" width="13" height="1.8" rx="0.6" fill="currentColor" />
                                    <rect x="2.5" y="5.6" width="13" height="1.8" rx="0.6" fill="currentColor" />
                                    <rect x="2.5" y="8.6" width="13" height="1.8" rx="0.6" fill="currentColor" />
                                  </>
                                )}
                                {mode === 'rows-4' && (
                                  <>
                                    <rect x="2.5" y="2.3" width="13" height="1.4" rx="0.5" fill="currentColor" />
                                    <rect x="2.5" y="4.6" width="13" height="1.4" rx="0.5" fill="currentColor" />
                                    <rect x="2.5" y="6.9" width="13" height="1.4" rx="0.5" fill="currentColor" />
                                    <rect x="2.5" y="9.2" width="13" height="1.4" rx="0.5" fill="currentColor" />
                                  </>
                                )}
                              </svg>
                              <span className="settings-segmented-label">{t(TAB_BAR_LAYOUT_LABEL_KEYS[mode])}</span>
                            </button>
                          )
                        })}
                      </div>
                      <div
                        className={`settings-tab-custom-rows${isCustomActive ? ' is-active' : ''}`}
                        data-testid="settings-tab-bar-layout-custom"
                      >
                        <button
                          type="button"
                          className="settings-tab-custom-rows-toggle"
                          aria-pressed={isCustomActive}
                          onClick={() => applyCustomRows(displayedCustomRows)}
                        >
                          <span className="settings-tab-custom-rows-title">{t('tabBar.layout.custom')}</span>
                          <span className="settings-tab-custom-rows-desc">
                            {t('tabBar.layout.customDesc', {
                              min: String(MIN_TAB_BAR_ROWS),
                              max: String(MAX_TAB_BAR_ROWS)
                            })}
                          </span>
                        </button>
                        <div className="settings-tab-custom-rows-stepper">
                          <button
                            type="button"
                            className="settings-tab-rows-step-btn"
                            data-testid="settings-tab-bar-layout-custom-dec"
                            disabled={displayedCustomRows <= MIN_TAB_BAR_ROWS}
                            aria-label="-"
                            onClick={() => applyCustomRows(displayedCustomRows - 1)}
                          >
                            −
                          </button>
                          <input
                            type="number"
                            className="settings-tab-rows-input"
                            data-testid="settings-tab-bar-layout-custom-input"
                            min={MIN_TAB_BAR_ROWS}
                            max={MAX_TAB_BAR_ROWS}
                            value={inputValue}
                            aria-label={t('tabBar.layout.customInputLabel')}
                            onChange={(e) => {
                              const raw = e.target.value
                              setCustomTabRowsInputText(raw)
                              const parsed = Number.parseInt(raw, 10)
                              if (Number.isFinite(parsed) && parsed >= MIN_TAB_BAR_ROWS && parsed <= MAX_TAB_BAR_ROWS) {
                                setCustomTabRowsDraft(parsed)
                                handleTabBarLayoutChange(tabBarRowsLayout(parsed))
                              }
                            }}
                            onBlur={(e) => {
                              if (customTabRowsInputText !== null) {
                                commitCustomRowsText(e.target.value)
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                commitCustomRowsText(e.currentTarget.value)
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="settings-tab-rows-step-btn"
                            data-testid="settings-tab-bar-layout-custom-inc"
                            disabled={displayedCustomRows >= MAX_TAB_BAR_ROWS}
                            aria-label="+"
                            onClick={() => applyCustomRows(displayedCustomRows + 1)}
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </>
                  )
                })()}
              </div>
            </div>
          </div>
        </div>

        </>}
        {/* Appearance Section */}
        {page === 'appearance' && <div className="settings-section" data-settings-target="themes" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.section.appearance')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <ThemeSelector />
            </div>
          </div>
        </div>}

        {/* Shortcuts Section */}
        {page === 'shortcuts' && <div className="settings-section">
          <div className="settings-section-title">{t('settings.section.shortcuts')}</div>
          <div className="settings-section-content">
            {SHORTCUT_GROUPS.map((group, index) => {
              const target = group.titleKey.split('.').at(-1)!
              const expanded = expandedShortcutGroups[target] === true
              const id = `${navigationId}-${target}`
              return <Fragment key={group.titleKey}>
              <section className="settings-group settings-shortcut-group" data-settings-target={target} tabIndex={-1} aria-labelledby={`${id}-title`}>
                <h3 id={`${id}-title`} className="settings-group-title">
                  <button type="button" className="settings-shortcut-disclosure" aria-expanded={expanded} aria-controls={`${id}-content`}
                    onClick={() => {
                      setExpandedShortcutGroups(current => ({ ...current, [target]: !expanded }))
                      perfTraceDiagnostic(PERF_TRACE_EVENT.RENDERER_SETTINGS_SHORTCUT_GROUP, { group: target, reason: expanded ? 'collapse' : 'expand' })
                    }}><span aria-hidden="true">{expanded ? '⌄' : '›'}</span>{t(group.titleKey)}</button>
                </h3>
                {expanded && <div id={`${id}-content`}>
                {target === 'tabSwitch' ? (() => {
                  const tabCount = Math.max(1, appState.tabs.length)
                  const normalizedFilter = tabShortcutFilter.trim().toLocaleLowerCase()
                  const dynamicRows = appState.tabs.map((tab, tabIdx) => {
                    const slotIndex = tabIdx + 1
                    const key = switchTabShortcutKey(slotIndex)
                    const label = t('settings.shortcut.switchTab', { index: slotIndex })
                    const subtitle = tab.customName || null
                    return { tabId: tab.id, slotIndex, key, label, subtitle, isActiveTab: tab.id === appState.activeTabId }
                  }).filter(row => {
                    if (!normalizedFilter) return true
                    return (
                      row.label.toLocaleLowerCase().includes(normalizedFilter) ||
                      String(row.slotIndex).includes(normalizedFilter) ||
                      (row.subtitle?.toLocaleLowerCase().includes(normalizedFilter) ?? false)
                    )
                  })
                  const dormantEntries = listDormantSwitchTabEntries(settings?.shortcuts, tabCount)
                  return (
                    <>
                      <div className="settings-group-description">
                        {t('settings.shortcut.tabSwitchDescription', { count: String(tabCount) })}
                      </div>
                      {tabCount > 6 && (
                        <div className="settings-tab-shortcut-filter">
                          <input
                            type="search"
                            value={tabShortcutFilter}
                            onChange={event => setTabShortcutFilter(event.target.value)}
                            placeholder={t('settings.shortcut.tabSwitchFilterPlaceholder')}
                            aria-label={t('settings.shortcut.tabSwitchFilterPlaceholder')}
                            data-testid="settings-tab-switch-filter"
                          />
                        </div>
                      )}
                      {dynamicRows.length > 0 ? dynamicRows.map(row => (
                        <div
                          key={row.key}
                          className={`settings-row settings-row--tab-shortcut${row.isActiveTab ? ' is-active-tab' : ''}`}
                          data-testid={`settings-tab-shortcut-row-${row.slotIndex}`}
                        >
                          <div className="settings-row-label settings-row-label--stacked">
                            <span>{row.label}</span>
                            {row.subtitle && (
                              <span className="settings-row-sublabel" title={row.subtitle}>{row.subtitle}</span>
                            )}
                          </div>
                          <div className="settings-row-input">
                            <ShortcutInput
                              value={settings?.shortcuts[row.key] || null}
                              onChange={(value) => handleShortcutChange(row.key, value)}
                              excludeKey={row.key}
                              promptLeader={settings?.promptInput?.leader}
                              label={row.label}
                              dataTestId={`shortcut-input-${row.key}`}
                            />
                          </div>
                        </div>
                      )) : (
                        <div className="settings-tab-shortcut-empty" role="status">
                          {t('settings.shortcut.tabSwitchFilterEmpty')}
                        </div>
                      )}
                      <div className="settings-tab-shortcut-nav-heading">
                        {t('settings.shortcut.tabSwitchNavHeading')}
                      </div>
                      {TAB_NAV_SHORTCUT_ITEMS.map(item => (
                        <div key={item.key} className="settings-row">
                          <span className="settings-row-label">{t(item.labelKey)}</span>
                          <div className="settings-row-input">
                            <ShortcutInput
                              value={settings?.shortcuts[item.key] || null}
                              onChange={(value) => handleShortcutChange(item.key, value)}
                              excludeKey={String(item.key)}
                              promptLeader={settings?.promptInput?.leader}
                              label={t(item.labelKey)}
                              dataTestId={`shortcut-input-${String(item.key)}`}
                            />
                          </div>
                        </div>
                      ))}
                      {dormantEntries.length > 0 && (
                        <details className="settings-dormant-shortcuts" data-testid="settings-dormant-tab-shortcuts">
                          <summary className="settings-dormant-shortcuts-summary">
                            {t('settings.shortcut.tabSwitchDormantTitle', { count: String(dormantEntries.length) })}
                          </summary>
                          <p className="settings-dormant-shortcuts-hint">
                            {t('settings.shortcut.tabSwitchDormantHint')}
                          </p>
                          {dormantEntries.map(entry => {
                            const label = t('settings.shortcut.switchTab', { index: entry.index })
                            return (
                              <div key={entry.key} className="settings-row settings-row--dormant">
                                <span className="settings-row-label">{label}</span>
                                <div className="settings-row-input">
                                  <ShortcutInput
                                    value={entry.accelerator}
                                    onChange={(value) => handleShortcutChange(entry.key, value)}
                                    excludeKey={entry.key}
                                    promptLeader={settings?.promptInput?.leader}
                                    label={label}
                                    dataTestId={`shortcut-input-${entry.key}`}
                                  />
                                </div>
                              </div>
                            )
                          })}
                          <div className="settings-dormant-shortcuts-actions">
                            <button
                              type="button"
                              className="settings-action-button is-danger"
                              data-testid="settings-dormant-tab-shortcuts-clear-all"
                              onClick={handleClearAllDormantTabShortcuts}
                            >
                              {t('settings.shortcut.tabSwitchDormantClearAll')}
                            </button>
                          </div>
                        </details>
                      )}
                    </>
                  )
                })() : (
                  <>
                    {group.descriptionKey && (
                      <div className="settings-group-description">{t(group.descriptionKey)}</div>
                    )}
                    {group.items.map(item => (
                      <div key={item.key} className="settings-row">
                        <span className="settings-row-label">{t(item.labelKey, item.labelParams)}</span>
                        <div className="settings-row-input">
                          <ShortcutInput
                            value={settings?.shortcuts[item.key] || null}
                            onChange={(value) => handleShortcutChange(item.key, value)}
                            excludeKey={String(item.key)}
                            promptLeader={settings?.promptInput?.leader}
                            label={t(item.labelKey, item.labelParams)}
                          />
                        </div>
                      </div>
                    ))}
                  </>
                )}
                </div>}
              </section>
              {index === 0 && <PromptInputSettings revealRequest={promptRevealRequest} />}
              </Fragment>
            })}
          </div>
        </div>}

        {/* Task font settings */}
        {page === 'fonts' && <div className="settings-section">
          <p className="settings-group-description">{t('settings.fonts.description')}</p>
          <div className="settings-section-content">
            <div className="settings-group">
              {/* Terminal Selector */}
              <div className="terminal-selector-wrapper">
                <span className="terminal-selector-label">{t('settings.terminal.select')}</span>
                <div className="onward-select-shell">
                  <select
                    className="terminal-selector onward-select onward-select--control"
                    value={selectedTerminalId}
                    onChange={handleTerminalSelect}
                    data-testid="settings-terminal-select"
                  >
                    {terminals.length === 0 ? (
                      <option value="">{t('settings.terminal.none')}</option>
                    ) : (
                      terminals.map(terminal => (
                        <option key={terminal.id} value={terminal.id}>
                          {terminal.title}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>

              {terminals.length > 0 && selectedTerminalId && (
                <>
                  <div className="apply-globally-hint">
                    <ApplyToAllIcon size={12} />
                    <span>{t('settings.save.applyAllHint')}</span>
                  </div>

                  {/* Font Size */}
                  <div className="settings-row" data-settings-target="terminal-font-size" tabIndex={-1}>
                    <span className="settings-row-label">{t('settings.terminal.fontSize')}</span>
                    <div className="settings-row-input">
                      <NumberInput
                        value={currentTerminalStyle?.fontSize ?? null}
                        onChange={handleFontSizeChange}
                        min={MIN_TERMINAL_FONT_SIZE}
                        max={MAX_TERMINAL_FONT_SIZE}
                        defaultValue={DEFAULT_TERMINAL_FONT_SIZE}
                        placeholder={String(DEFAULT_TERMINAL_FONT_SIZE)}
                      />
                      <button
                        className="settings-apply-global-btn"
                        type="button"
                        onClick={() => handleApplyGlobally('fontSize')}
                        title={t('settings.terminal.applyGlobally')}
                      >
                        <ApplyToAllIcon />
                      </button>
                    </div>
                  </div>

                  {/* Git Diff / Project Editor Font Size */}
                  <div className="settings-row" data-settings-target="editor-font-size" tabIndex={-1}>
                    <span className="settings-row-label">{t('settings.terminal.editorFontSize')}</span>
                    <div className="settings-row-input">
                      <NumberInput
                        value={currentTerminalStyle?.gitDiffFontSize ?? null}
                        onChange={handleGitDiffFontSizeChange}
                        min={MIN_GIT_DIFF_FONT_SIZE}
                        max={MAX_GIT_DIFF_FONT_SIZE}
                        defaultValue={DEFAULT_GIT_DIFF_FONT_SIZE}
                        placeholder={String(DEFAULT_GIT_DIFF_FONT_SIZE)}
                      />
                      <button
                        className="settings-apply-global-btn"
                        type="button"
                        onClick={() => handleApplyGlobally('gitDiffFontSize')}
                        title={t('settings.terminal.applyGlobally')}
                      >
                        <ApplyToAllIcon />
                      </button>
                    </div>
                  </div>

                  {/* Font Family */}
                  <div className="settings-row" data-settings-target="font-family" tabIndex={-1}>
                    <span className="settings-row-label">{t('settings.terminal.fontFamily')}</span>
                    <div className="settings-row-input">
                      <div className="onward-select-shell">
                        <FontSelector
                          value={currentTerminalStyle?.fontFamily || null}
                          onChange={(value) => handleStyleChange('fontFamily', value)}
                          dataTestId="settings-terminal-font-select"
                        />
                      </div>
                      <button
                        className="settings-apply-global-btn"
                        type="button"
                        onClick={() => handleApplyGlobally('fontFamily')}
                        title={t('settings.terminal.applyGlobally')}
                      >
                        <ApplyToAllIcon />
                      </button>
                    </div>
                  </div>
                </>
              )}

              {terminals.length === 0 && (
                <div className="settings-empty">
                  {t('settings.terminal.createFirst')}
                </div>
              )}
              {currentTerminalStyle && <div className="settings-font-preview" data-testid="settings-font-preview">
                <small>{t('settings.save.preview')}</small>
                <p style={{ fontFamily: currentTerminalStyle.fontFamily || 'monospace', fontSize: currentTerminalStyle.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE }}>{t('settings.save.fontSample')}</p>
              </div>}
            </div>
          </div>
        </div>}

        {/* Privacy & Telemetry Section */}
        {page === 'general' && <div className="settings-section" data-settings-target="privacy" tabIndex={-1}>
          <div className="settings-section-title">{t('settings.section.telemetry')}</div>
          <div className="settings-section-content">
            <div className="settings-group">
              <div className="settings-row">
                <div className="settings-telemetry-info">
                  <label className="settings-telemetry-toggle">
                    <input
                      type="checkbox"
                      checked={settings?.telemetryConsent === true}
                      onChange={handleTelemetryToggle}
                    />
                    <span>{t('settings.telemetry.toggle')}</span>
                  </label>
                  <p className="settings-telemetry-description">
                    {t('settings.telemetry.description')}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>}

        </fieldset>
      </div>
      </div>
      {draftController.footer}
    </div>
    {draftController.modal}
    </SettingsDraftContext.Provider>
  )
}
