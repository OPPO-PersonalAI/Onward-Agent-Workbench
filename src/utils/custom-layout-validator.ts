/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CustomLayoutCell,
  CustomLayoutOrientation,
  CustomLayoutPreset
} from '../types/prompt.ts'
import {
  CUSTOM_GRID_TOTAL_CELLS,
  DEFAULT_CUSTOM_LAYOUT_ORIENTATION,
  getCustomLayoutGridDimensions,
  isCustomLayoutOrientation,
  normalizeCustomLayoutOrientation
} from './layout-mode.ts'

export type CustomLayoutValidationError =
  | 'empty'
  | 'too-many-cells'
  | 'out-of-bounds'
  | 'overlap'
  | 'incomplete-coverage'

export interface CustomLayoutValidationResult {
  valid: boolean
  error: CustomLayoutValidationError | null
  /** Cell index (in input order) that triggered out-of-bounds / overlap. */
  failingCellIndex: number | null
}

function isCellShapeValid(cell: unknown): cell is CustomLayoutCell {
  if (!cell || typeof cell !== 'object') return false
  const c = cell as Partial<CustomLayoutCell>
  return (
    Number.isInteger(c.rowStart) &&
    Number.isInteger(c.rowSpan) &&
    Number.isInteger(c.colStart) &&
    Number.isInteger(c.colSpan) &&
    (c.rowStart as number) >= 1 &&
    (c.rowSpan as number) >= 1 &&
    (c.colStart as number) >= 1 &&
    (c.colSpan as number) >= 1
  )
}

/**
 * Validate a candidate custom-layout cell list for the given orientation.
 * Rules:
 * 1. At least one cell, at most CUSTOM_GRID_TOTAL_CELLS (8) cells.
 * 2. Every rectangle stays inside the orientation's (rows x cols) atomic grid
 *    (2x4 for landscape, 4x2 for portrait).
 * 3. No two rectangles overlap.
 * 4. Together the rectangles cover all 8 atomic cells (no gap).
 *
 * Rectangles are by definition rect-shaped (rowSpan / colSpan are
 * scalars), so no L / T shapes can be expressed — the type system
 * already rules those out.
 */
export function validateCustomLayout(
  cells: readonly CustomLayoutCell[],
  orientation: CustomLayoutOrientation = DEFAULT_CUSTOM_LAYOUT_ORIENTATION
): CustomLayoutValidationResult {
  if (cells.length === 0) {
    return { valid: false, error: 'empty', failingCellIndex: null }
  }
  if (cells.length > CUSTOM_GRID_TOTAL_CELLS) {
    return { valid: false, error: 'too-many-cells', failingCellIndex: null }
  }

  const { rows, cols } = getCustomLayoutGridDimensions(
    normalizeCustomLayoutOrientation(orientation)
  )

  const occupancy: Array<Array<boolean>> = Array.from(
    { length: rows },
    () => Array.from({ length: cols }, () => false)
  )

  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    const rEnd = cell.rowStart + cell.rowSpan - 1
    const cEnd = cell.colStart + cell.colSpan - 1
    if (
      cell.rowStart < 1 || rEnd > rows ||
      cell.colStart < 1 || cEnd > cols
    ) {
      return { valid: false, error: 'out-of-bounds', failingCellIndex: i }
    }
    for (let r = cell.rowStart; r <= rEnd; r++) {
      for (let c = cell.colStart; c <= cEnd; c++) {
        if (occupancy[r - 1][c - 1]) {
          return { valid: false, error: 'overlap', failingCellIndex: i }
        }
        occupancy[r - 1][c - 1] = true
      }
    }
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!occupancy[r][c]) {
        return { valid: false, error: 'incomplete-coverage', failingCellIndex: null }
      }
    }
  }

  return { valid: true, error: null, failingCellIndex: null }
}

/**
 * Type-guard variant for storage hot paths. Also enforces the per-cell
 * shape so a corrupted JSON file cannot smuggle malformed cells in.
 */
export function isValidCustomLayoutCells(
  cells: unknown,
  orientation: CustomLayoutOrientation = DEFAULT_CUSTOM_LAYOUT_ORIENTATION
): cells is CustomLayoutCell[] {
  if (!Array.isArray(cells)) return false
  for (const c of cells) {
    if (!isCellShapeValid(c)) return false
  }
  return validateCustomLayout(cells as CustomLayoutCell[], orientation).valid
}

/**
 * Sanitise a persisted custom-layout preset list. Shared between main-process
 * app-state storage and renderer AppStateContext so both layers enforce the
 * exact same orientation and bounds rules:
 *  - Legacy presets without `orientation` default to 'landscape' (4x2) and
 *    are accepted cleanly without mutating their shape.
 *  - Presets carrying a non-undefined unrecognised `orientation` are rejected.
 *  - Cells are validated against the preset's orientation dimensions.
 */
export function sanitizeCustomLayoutPresets(value: unknown): CustomLayoutPreset[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: CustomLayoutPreset[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as Partial<CustomLayoutPreset> & { orientation?: unknown }
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) continue
    if (seen.has(candidate.id)) continue
    if (typeof candidate.name !== 'string') continue
    if (candidate.orientation !== undefined && !isCustomLayoutOrientation(candidate.orientation)) continue
    const orientation: CustomLayoutOrientation = candidate.orientation ?? DEFAULT_CUSTOM_LAYOUT_ORIENTATION
    if (!isValidCustomLayoutCells(candidate.cells, orientation)) continue
    seen.add(candidate.id)
    out.push({
      id: candidate.id,
      name: candidate.name,
      cells: candidate.cells.map(c => ({
        rowStart: c.rowStart,
        rowSpan: c.rowSpan,
        colStart: c.colStart,
        colSpan: c.colSpan
      })),
      ...(candidate.orientation !== undefined ? { orientation: candidate.orientation } : {}),
      createdAt:
        typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
          ? candidate.createdAt
          : Date.now()
    })
  }
  return out
}
