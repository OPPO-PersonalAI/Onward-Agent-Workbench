/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomLayoutCell, CustomLayoutOrientation } from '../../types/prompt'
import {
  getCustomLayoutGridDimensions,
  normalizeCustomLayoutOrientation
} from '../../utils/layout-mode'

interface CustomLayoutThumbnailProps {
  cells: readonly CustomLayoutCell[]
  orientation?: CustomLayoutOrientation
  /** Pixel width of the fixed preview bounding slot (default 56). */
  width?: number
}

/**
 * Uniform fixed-height preview slot (56x36 default) containing a proportional
 * CSS Grid mesh of a custom layout: 48x24 (2:1) for landscape (4x2) and
 * 16x32 (1:2) for portrait (2x4), so saved list rows stay aligned while
 * landscape and portrait shapes remain immediately distinguishable.
 */
export function CustomLayoutThumbnail({
  cells,
  orientation,
  width = 56
}: CustomLayoutThumbnailProps) {
  const resolvedOrientation = normalizeCustomLayoutOrientation(orientation)
  const { rows, cols } = getCustomLayoutGridDimensions(resolvedOrientation)

  const slotWidth = width
  const slotHeight = Math.round((width * 36) / 56)

  const isPortrait = resolvedOrientation === 'portrait'
  const meshWidth = isPortrait
    ? Math.max(8, Math.round((slotHeight * 32) / 36 / 2))
    : Math.max(16, Math.round((width * 48) / 56))
  const meshHeight = isPortrait ? meshWidth * 2 : Math.round(meshWidth / 2)

  return (
    <div
      className="custom-layout-thumbnail-slot"
      style={{ width: slotWidth, height: slotHeight }}
    >
      <div
        className="custom-layout-thumbnail"
        data-orientation={resolvedOrientation}
        style={{
          width: meshWidth,
          height: meshHeight,
          display: 'grid',
          gridTemplateColumns: `repeat(${cols}, 1fr)`,
          gridTemplateRows: `repeat(${rows}, 1fr)`,
          gap: 1,
          background: 'var(--border)',
          borderRadius: 2,
          overflow: 'hidden'
        }}
      >
        {cells.map((cell, index) => (
          <div
            key={index}
            style={{
              gridColumn: `${cell.colStart} / span ${cell.colSpan}`,
              gridRow: `${cell.rowStart} / span ${cell.rowSpan}`,
              background: 'color-mix(in srgb, var(--accent) 35%, var(--bg-1))'
            }}
          />
        ))}
      </div>
    </div>
  )
}
