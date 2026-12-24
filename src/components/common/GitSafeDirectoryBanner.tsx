/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useEffect, useRef } from 'react'
import type { GitDubiousOwnershipInfo } from '../../types/electron'
import { useI18n } from '../../i18n/useI18n'
import './GitSafeDirectoryBanner.css'

export interface GitSafeDirectoryBannerProps {
  info: GitDubiousOwnershipInfo
  /** Called after global `safe.directory` trust succeeds so the parent reloads. */
  onTrusted?: () => void | Promise<void>
  /** Optional inline/card variant for full-page error states. */
  variant?: 'bar' | 'card'
}

export function GitSafeDirectoryBanner({
  info,
  onTrusted,
  variant = 'bar'
}: GitSafeDirectoryBannerProps) {
  const { t } = useI18n()
  const [trustingTarget, setTrustingTarget] = useState<'repo' | 'drive' | null>(null)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setFeedback(null)
  }, [info.repoTarget, info.driveTarget])

  const handleTrust = useCallback(async (kind: 'repo' | 'drive') => {
    const target = kind === 'drive' ? info.driveTarget : info.repoTarget
    if (!target || trustingTarget) return
    setTrustingTarget(kind)
    setFeedback(null)
    try {
      const result = await window.electronAPI.git.trustSafeDirectory(target)
      if (!mountedRef.current) return
      if (!result.success) {
        setFeedback({
          type: 'error',
          text: t('gitSafeDirectory.toast.failed', { error: result.error || 'Unknown error' })
        })
        return
      }
      const displayTarget = result.target || target
      setFeedback({
        type: 'success',
        text: result.alreadyTrusted
          ? t('gitSafeDirectory.toast.alreadyTrusted', { target: displayTarget })
          : t('gitSafeDirectory.toast.trusted', { target: displayTarget })
      })
      await onTrusted?.()
    } catch (error) {
      if (!mountedRef.current) return
      setFeedback({
        type: 'error',
        text: t('gitSafeDirectory.toast.failed', { error: String(error) })
      })
    } finally {
      if (mountedRef.current) {
        setTrustingTarget(null)
      }
    }
  }, [info.driveTarget, info.repoTarget, onTrusted, t, trustingTarget])

  const message = info.readOnlyFallback
    ? t('gitSafeDirectory.banner.readOnly')
    : t('gitSafeDirectory.banner.blocked')

  return (
    <div
      className={`git-safe-dir-banner git-safe-dir-banner--${variant}`}
      data-testid="git-safe-directory-banner"
      role="status"
    >
      <div className="git-safe-dir-banner-main">
        <span className="git-safe-dir-banner-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 1.5l5.5 2.2v3.9c0 3.3-2.3 6.2-5.5 7-3.2-.8-5.5-3.7-5.5-7V3.7L8 1.5zm0 1.3L3.7 4.5v3.1c0 2.7 1.8 5 4.3 5.7 2.5-.7 4.3-3 4.3-5.7V4.5L8 2.8zM7.4 5.2h1.2v3.6H7.4V5.2zm0 4.6h1.2V11H7.4V9.8z" />
          </svg>
        </span>
        <span className="git-safe-dir-banner-text">{message}</span>
      </div>
      <div className="git-safe-dir-banner-actions">
        <button
          type="button"
          className="git-safe-dir-banner-btn git-safe-dir-banner-btn--primary"
          data-testid="git-trust-repo-btn"
          disabled={trustingTarget !== null}
          onClick={() => { void handleTrust('repo') }}
          title={info.repoTarget}
        >
          {trustingTarget === 'repo'
            ? t('gitSafeDirectory.action.trusting')
            : t('gitSafeDirectory.action.trustRepo')}
        </button>
        {info.driveTarget && (
          <button
            type="button"
            className="git-safe-dir-banner-btn"
            data-testid="git-trust-drive-btn"
            disabled={trustingTarget !== null}
            onClick={() => { void handleTrust('drive') }}
            title={info.driveTarget}
          >
            {trustingTarget === 'drive'
              ? t('gitSafeDirectory.action.trusting')
              : t('gitSafeDirectory.action.trustDrive', { drive: info.driveTarget })}
          </button>
        )}
      </div>
      {feedback && (
        <div
          className={`git-safe-dir-banner-feedback git-safe-dir-banner-feedback--${feedback.type}`}
          data-testid="git-safe-directory-feedback"
        >
          {feedback.text}
        </div>
      )}
    </div>
  )
}
