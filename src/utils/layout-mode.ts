/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  LayoutMode,
  PresetCount,
  CustomLayoutCell,
  CustomLayoutOrientation,
  CustomLayoutPreset
} from '../types/prompt.ts'

export const PRESET_COUNTS: readonly PresetCount[] = [1, 2, 4, 6, 8] as const
export const CUSTOM_GRID_ROWS = 2
export const CUSTOM_GRID_COLS = 4
export const CUSTOM_GRID_TOTAL_CELLS = CUSTOM_GRID_ROWS * CUSTOM_GRID_COLS
export const DEFAULT_CUSTOM_LAYOUT_ORIENTATION: CustomLayoutOrientation = 'landscape'

export interface CustomLayoutGridDimensions {
  rows: 2 | 4
  cols: 4 | 2
}

export function isPresetCount(value: unknown): value is PresetCount {
  return typeof value === 'number' && (PRESET_COUNTS as readonly number[]).includes(value)
}

export function isCustomLayoutOrientation(value: unknown): value is CustomLayoutOrientation {
  return value === 'landscape' || value === 'portrait'
}

export function normalizeCustomLayoutOrientation(value: unknown): CustomLayoutOrientation {
  return value === 'portrait' ? 'portrait' : DEFAULT_CUSTOM_LAYOUT_ORIENTATION
}

export function getCustomLayoutGridDimensions(
  orientation?: CustomLayoutOrientation
): CustomLayoutGridDimensions {
  return orientation === 'portrait'
    ? { rows: 4, cols: 2 }
    : { rows: CUSTOM_GRID_ROWS, cols: CUSTOM_GRID_COLS }
}

/**
 * Choose the default orientation for a new custom layout from viewport
 * aspect ratio: tall viewports default to portrait (2 cols x 4 rows),
 * while landscape, square, or invalid dimensions default to landscape.
 */
export function getDefaultCustomLayoutOrientation(
  viewportWidth: number,
  viewportHeight: number
): CustomLayoutOrientation {
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return DEFAULT_CUSTOM_LAYOUT_ORIENTATION
  }
  return viewportHeight > viewportWidth ? 'portrait' : 'landscape'
}

/**
 * Transpose a single custom layout cell across the main diagonal
 * (rowStart <-> colStart, rowSpan <-> colSpan). Applying twice is an
 * exact identity transform.
 */
export function transposeCustomLayoutCell(cell: CustomLayoutCell): CustomLayoutCell {
  return {
    rowStart: cell.colStart,
    rowSpan: cell.colSpan,
    colStart: cell.rowStart,
    colSpan: cell.rowSpan
  }
}

/**
 * Losslessly transpose a list of custom layout cells between landscape
 * (4x2) and portrait (2x4) orientations while preserving array / Task order.
 */
export function transposeCustomLayoutCells(cells: readonly CustomLayoutCell[]): CustomLayoutCell[] {
  return cells.map(transposeCustomLayoutCell)
}

/**
 * Resolved view of a LayoutMode for renderer consumption.
 * - kind: 'preset' uses the legacy [data-layout="N"] CSS path with N
 *   uniform 1fr cells (no cells array needed at the call site).
 * - kind: 'custom' uses an 8-atom grid (4col x 2row for landscape,
 *   2col x 4row for portrait) where each Task is a stored rectangle.
 *   Custom mode is the only mode that exposes cells.
 */
export type ResolvedLayout =
  | {
      kind: 'preset'
      count: PresetCount
      effectiveCount: number
    }
  | {
      kind: 'custom'
      effectiveCount: number
      presetId: string
      presetName: string
      orientation: CustomLayoutOrientation
      rows: 2 | 4
      columns: 4 | 2
      cells: CustomLayoutCell[]
    }

/**
 * Resolve a LayoutMode to its effective shape. When a custom layout
 * references a missing preset id we degrade gracefully to preset 1.
 */
export function resolveLayout(
  mode: LayoutMode,
  customPresets: readonly CustomLayoutPreset[]
): ResolvedLayout {
  if (mode.kind === 'preset') {
    return { kind: 'preset', count: mode.count, effectiveCount: mode.count }
  }
  const preset = customPresets.find(p => p.id === mode.presetId)
  if (!preset || preset.cells.length === 0) {
    return { kind: 'preset', count: 1, effectiveCount: 1 }
  }
  const orientation = normalizeCustomLayoutOrientation(preset.orientation)
  const { rows, cols } = getCustomLayoutGridDimensions(orientation)
  return {
    kind: 'custom',
    effectiveCount: preset.cells.length,
    presetId: preset.id,
    presetName: preset.name,
    orientation,
    rows,
    columns: cols,
    cells: preset.cells
  }
}

/**
 * Effective Task count for a layout. Used by App.tsx auto-fill, by the
 * downsize dialog gate, and by telemetry as the legacy "layoutMode" int.
 */
export function getEffectiveCount(
  mode: LayoutMode,
  customPresets: readonly CustomLayoutPreset[]
): number {
  return resolveLayout(mode, customPresets).effectiveCount
}

/**
 * Stable string used for the [data-layout] CSS hook. Presets emit "1" /
 * "2" / "4" / "6" / "8" so existing CSS keeps working; custom emits
 * "custom".
 */
export function layoutDataAttr(mode: LayoutMode): string {
  return mode.kind === 'preset' ? String(mode.count) : 'custom'
}

/**
 * Normalise an unknown persisted layoutMode value into the union form.
 * Old app-state.json stores a bare number; new state stores the union.
 * Anything else degrades to preset 1.
 */
export function migrateLayoutMode(value: unknown): LayoutMode {
  if (isPresetCount(value)) {
    return { kind: 'preset', count: value }
  }
  if (value && typeof value === 'object') {
    const obj = value as { kind?: unknown; count?: unknown; presetId?: unknown }
    if (obj.kind === 'preset' && isPresetCount(obj.count)) {
      return { kind: 'preset', count: obj.count }
    }
    if (obj.kind === 'custom' && typeof obj.presetId === 'string' && obj.presetId.length > 0) {
      return { kind: 'custom', presetId: obj.presetId }
    }
  }
  return { kind: 'preset', count: 1 }
}

export const DEFAULT_LAYOUT_MODE: LayoutMode = { kind: 'preset', count: 1 }

/**
 * Stable identity key for shallow equality. Two LayoutMode values that
 * yield the same key produce the same render. Used by TerminalGrid to
 * decide when to re-init terminals on layout transitions.
 */
export function layoutModeKey(mode: LayoutMode): string {
  return mode.kind === 'preset' ? `preset:${mode.count}` : `custom:${mode.presetId}`
}

/**
 * True when both modes select the same preset count or reference the
 * same custom preset id.
 */
export function isSameLayoutMode(a: LayoutMode, b: LayoutMode): boolean {
  return layoutModeKey(a) === layoutModeKey(b)
}
