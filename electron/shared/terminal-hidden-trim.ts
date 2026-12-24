/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Safe reset sequence injected at the head of a lossily trimmed hidden
 * terminal buffer so the terminal never inherits a hanging synchronized
 * output block (`?2026h`), a stuck DEC Special Graphics charset (`ESC ( 0`),
 * or leaked SGR styling from discarded output.
 */
export const HIDDEN_TRIM_SAFE_RESET_PREFIX = '\x1b[?2026l\x1b(B\x1b[0m'

/**
 * Minimum buffered byte count before attempting lossless alt-screen
 * compaction at the last full-screen clear boundary.
 */
export const ALT_SCREEN_COMPACT_THRESHOLD_BYTES = 512 * 1024

/** Maximum forward window when aligning a lossy alt-screen trim to `?2026h`. */
export const SAFE_TRIM_SYNC_SEARCH_WINDOW_BYTES = 64 * 1024

/** Maximum backward window when checking for an escape introducer before the cut. */
export const SAFE_TRIM_ESCAPE_LOOKBACK_BYTES = 16 * 1024

/** Maximum forward window when aligning a lossy cut to a clean escape or line boundary. */
export const SAFE_TRIM_BOUNDARY_SEARCH_WINDOW_BYTES = 4 * 1024

const SYNC_START_SEQUENCE = '\x1b[?2026h'
const SYNC_END_SEQUENCE = '\x1b[?2026l'

export type HiddenTrimCutKind =
  | 'none'
  | 'full-clear-compaction'
  | 'sync-frame'
  | 'escape-boundary'
  | 'newline'
  | 'surrogate-only'
  | 'fallback'

export interface SafeHeadTrimCutResult {
  index: number
  cutKind: Exclude<HiddenTrimCutKind, 'none' | 'full-clear-compaction'>
}

export interface AltScreenCompactionResult {
  chunks: string[]
  totalBytes: number
  compactedBytes: number
}

export interface SafeHiddenTrimResult {
  chunks: string[]
  totalBytes: number
  droppedBytes: number
  compactedBytes: number
  lossyDropped: boolean
  cutKind: HiddenTrimCutKind
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function isEscapeIntroducerCode(code: number): boolean {
  return (
    code === 0x1b || // ESC
    code === 0x9b || // 8-bit CSI
    code === 0x9d || // 8-bit OSC
    code === 0x90 || // 8-bit DCS
    code === 0x98 || // 8-bit SOS
    code === 0x9e || // 8-bit PM
    code === 0x9f    // 8-bit APC
  )
}

function hasAnyEscapeIntroducer(text: string): boolean {
  if (text.includes('\x1b') || text.includes('\x9b')) return true
  for (let i = 0; i < text.length; i++) {
    if (isEscapeIntroducerCode(text.charCodeAt(i))) return true
  }
  return false
}

/**
 * Given `start` pointing at an escape introducer (`ESC` or C1 control), return
 * the exclusive index where that escape sequence ends, or `text.length` if it
 * is incomplete at the end of `text`.
 */
function findEscapeSequenceEnd(text: string, start: number): number {
  const len = text.length
  if (start >= len) return len
  const intro = text.charCodeAt(start)

  if (intro === 0x9b) {
    return scanCsiBodyEnd(text, start + 1)
  }
  if (intro === 0x9d) {
    return scanStringSequenceEnd(text, start + 1, true)
  }
  if (intro === 0x90 || intro === 0x98 || intro === 0x9e || intro === 0x9f) {
    return scanStringSequenceEnd(text, start + 1, false)
  }
  if (intro !== 0x1b) {
    return start
  }

  if (start + 1 >= len) {
    return len
  }

  const next = text.charCodeAt(start + 1)
  // CSI: ESC [
  if (next === 0x5b) {
    return scanCsiBodyEnd(text, start + 2)
  }
  // OSC: ESC ]
  if (next === 0x5d) {
    return scanStringSequenceEnd(text, start + 2, true)
  }
  // DCS (P), SOS (X), PM (^), APC (_)
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    return scanStringSequenceEnd(text, start + 2, false)
  }
  // Intermediate bytes (0x20..0x2f), e.g. charset designations ESC ( B / ESC ( 0 / ESC # 8
  if (next >= 0x20 && next <= 0x2f) {
    let p = start + 2
    while (p < len) {
      const c = text.charCodeAt(p)
      if (c >= 0x20 && c <= 0x2f) {
        p += 1
        continue
      }
      if (c >= 0x30 && c <= 0x7e) {
        return p + 1
      }
      if (c === 0x18 || c === 0x1a) {
        return p + 1
      }
      return p
    }
    return len
  }
  // 2-byte ESC final (0x30..0x7e), e.g. ESC c, ESC 7, ESC 8, ESC \, ESC M
  if (next >= 0x30 && next <= 0x7e) {
    return start + 2
  }
  if (next === 0x18 || next === 0x1a) {
    return start + 2
  }
  return start + 1
}

function scanCsiBodyEnd(text: string, bodyStart: number): number {
  const len = text.length
  let p = bodyStart
  // Parameter bytes: 0x30..0x3f (0-9:;<=>?)
  while (p < len) {
    const c = text.charCodeAt(p)
    if (c >= 0x30 && c <= 0x3f) {
      p += 1
    } else {
      break
    }
  }
  // Intermediate bytes: 0x20..0x2f
  while (p < len) {
    const c = text.charCodeAt(p)
    if (c >= 0x20 && c <= 0x2f) {
      p += 1
    } else {
      break
    }
  }
  if (p >= len) return len
  const finalByte = text.charCodeAt(p)
  if (finalByte >= 0x40 && finalByte <= 0x7e) {
    return p + 1
  }
  if (finalByte === 0x18 || finalByte === 0x1a) {
    return p + 1
  }
  return p
}

function scanStringSequenceEnd(text: string, bodyStart: number, allowBel: boolean): number {
  const len = text.length
  for (let p = bodyStart; p < len; p++) {
    const c = text.charCodeAt(p)
    if (allowBel && c === 0x07) {
      return p + 1
    }
    if (c === 0x9c || c === 0x18 || c === 0x1a) {
      return p + 1
    }
    if (c === 0x1b) {
      if (p + 1 < len && text.charCodeAt(p + 1) === 0x5c) {
        return p + 2
      }
      // A bare ESC (not ST) aborts the string sequence and starts a new escape.
      return p
    }
  }
  return len
}

/**
 * Find a safe head-trim cut index at or after `rawCutIndex` in `text`:
 * 1. Never splits a UTF-16 surrogate pair.
 * 2. Never cuts inside an ANSI CSI / OSC / DCS / APC / PM / SOS / ESC sequence.
 * 3. In alternate-screen mode, aligns forward to the next complete DEC Mode 2026
 *    synchronized frame (`\x1b[?2026h`) within a bounded window, or else to the
 *    next escape boundary so orphaned text is not drawn at a stale cursor cell.
 * 4. In normal-screen mode, aligns to the next line boundary when available
 *    without over-discarding small buffers.
 */
export function findSafeHeadTrimCutIndex(
  text: string,
  rawCutIndex: number,
  options: { altScreen: boolean }
): SafeHeadTrimCutResult {
  const len = text.length
  let idx = Math.max(0, Math.min(len, Math.floor(rawCutIndex)))
  if (idx === 0 || idx >= len) {
    return { index: idx, cutKind: 'fallback' }
  }

  let adjustedSurrogate = false
  if (isLowSurrogate(text.charCodeAt(idx))) {
    idx += 1
    adjustedSurrogate = true
    if (idx >= len) {
      return { index: len, cutKind: 'surrogate-only' }
    }
  }

  // Check if `idx` landed inside an escape sequence that began strictly before `idx`.
  let escapedIncomplete = false
  const lookbackStart = Math.max(0, idx - SAFE_TRIM_ESCAPE_LOOKBACK_BYTES)
  for (let p = idx - 1; p >= lookbackStart; p--) {
    if (isEscapeIntroducerCode(text.charCodeAt(p))) {
      const seqEnd = findEscapeSequenceEnd(text, p)
      if (seqEnd > idx) {
        idx = seqEnd
        escapedIncomplete = true
        if (idx < len && isLowSurrogate(text.charCodeAt(idx))) {
          idx += 1
          adjustedSurrogate = true
        }
      }
      break
    }
  }

  if (idx >= len) {
    return {
      index: len,
      cutKind: escapedIncomplete ? 'escape-boundary' : (adjustedSurrogate ? 'surrogate-only' : 'fallback')
    }
  }

  if (options.altScreen) {
    const syncSearchLimit = Math.min(len, idx + SAFE_TRIM_SYNC_SEARCH_WINDOW_BYTES)
    const syncIdx = text.indexOf(SYNC_START_SEQUENCE, idx)
    if (syncIdx !== -1 && syncIdx < syncSearchLimit) {
      return { index: syncIdx, cutKind: 'sync-frame' }
    }

    if (text.charCodeAt(idx) === 0x1b || escapedIncomplete) {
      return { index: idx, cutKind: 'escape-boundary' }
    }

    const boundaryLimit = Math.min(len, idx + SAFE_TRIM_BOUNDARY_SEARCH_WINDOW_BYTES)
    const nextEsc = text.indexOf('\x1b', idx)
    if (nextEsc !== -1 && nextEsc < boundaryLimit) {
      return { index: nextEsc, cutKind: 'escape-boundary' }
    }

    const nextNl = text.indexOf('\n', idx)
    if (nextNl !== -1 && nextNl < boundaryLimit && nextNl + 1 < len) {
      return { index: nextNl + 1, cutKind: 'newline' }
    }

    return {
      index: idx,
      cutKind: adjustedSurrogate ? 'surrogate-only' : 'fallback'
    }
  }

  // Normal screen mode: if `idx` landed inside an open DEC Mode 2026 frame
  // (a closing `?2026l` appears before any opening `?2026h`), align past the
  // orphaned tail to the next complete synchronized frame (or after `?2026l`).
  const syncSearchLimit = Math.min(len, idx + SAFE_TRIM_SYNC_SEARCH_WINDOW_BYTES)
  const nextSyncClose = text.indexOf(SYNC_END_SEQUENCE, idx)
  if (nextSyncClose !== -1 && nextSyncClose < syncSearchLimit) {
    const nextSyncOpen = text.indexOf(SYNC_START_SEQUENCE, idx)
    if (nextSyncOpen === -1 || nextSyncClose < nextSyncOpen) {
      if (nextSyncOpen !== -1 && nextSyncOpen < syncSearchLimit) {
        return { index: nextSyncOpen, cutKind: 'sync-frame' }
      }
      return { index: nextSyncClose + SYNC_END_SEQUENCE.length, cutKind: 'sync-frame' }
    }
  }

  // If we already skipped past a split escape sequence, stop right at the clean
  // boundary so no extra text is lost.
  if (escapedIncomplete) {
    return { index: idx, cutKind: 'escape-boundary' }
  }

  const remaining = len - idx
  const nlWindow = Math.min(SAFE_TRIM_BOUNDARY_SEARCH_WINDOW_BYTES, Math.floor(remaining / 2))
  if (nlWindow > 0) {
    const nextNl = text.indexOf('\n', idx)
    if (nextNl !== -1 && nextNl - idx <= nlWindow && nextNl + 1 < len) {
      return { index: nextNl + 1, cutKind: 'newline' }
    }
  }

  return {
    index: idx,
    cutKind: adjustedSurrogate ? 'surrogate-only' : 'fallback'
  }
}

const FULL_CLEAR_RE = /\x1b\[2J\x1b\[(?:1;1)?H|\x1b\[(?:1;1)?H\x1b\[2J|\x1b\[\?1049h|\x1bc/g
const FULL_CLEAR_OVERLAP_CHARS = 32

function findLastFullClearOffset(segment: string): { index: number; isRis: boolean } | null {
  FULL_CLEAR_RE.lastIndex = 0
  let lastIndex = -1
  let lastMatch = ''
  for (const match of segment.matchAll(FULL_CLEAR_RE)) {
    if (match.index !== undefined) {
      lastIndex = match.index
      lastMatch = match[0]
    }
  }
  if (lastIndex === -1) return null
  return { index: lastIndex, isRis: lastMatch === '\x1bc' }
}

/**
 * Losslessly compact an alternate-screen hidden chunk queue by discarding
 * everything strictly before the last full-screen clear sequence (`ED2+CUP`,
 * `CUP+ED2`, `DECSET ?1049h`, or `RIS`). Preserves an immediately preceding
 * `\x1b[?2026h` wrapper when present so synchronized framing stays balanced.
 */
export function compactAltScreenChunksAtFullClear(
  chunks: string[],
  totalBytes: number
): AltScreenCompactionResult {
  if (chunks.length === 0 || totalBytes <= 0) {
    return { chunks, totalBytes, compactedBytes: 0 }
  }

  // Walk backwards across chunks, checking a bounded overlap with the previous
  // chunk so full-clear sequences split across PTY read boundaries are caught.
  for (let i = chunks.length - 1; i >= 0; i--) {
    const current = chunks[i]
    const prev = i > 0 ? chunks[i - 1] : ''
    const prevOverlapLen = Math.min(prev.length, FULL_CLEAR_OVERLAP_CHARS)
    const prevOverlap = prevOverlapLen > 0 ? prev.slice(prev.length - prevOverlapLen) : ''
    const combined = prevOverlapLen > 0 ? prevOverlap + current : current

    if (!combined.includes('\x1b')) continue
    const match = findLastFullClearOffset(combined)
    if (!match) continue

    let cutInCombined = match.index
    // Keep an immediately preceding DEC Mode 2026 opener attached to its frame.
    if (
      cutInCombined >= SYNC_START_SEQUENCE.length &&
      combined.slice(cutInCombined - SYNC_START_SEQUENCE.length, cutInCombined) === SYNC_START_SEQUENCE
    ) {
      cutInCombined -= SYNC_START_SEQUENCE.length
    }

    let keptHeadChunk: string
    let tailStartIdx: number
    let discardedBefore: number

    if (cutInCombined < prevOverlapLen && i > 0) {
      const cutInPrev = prev.length - (prevOverlapLen - cutInCombined)
      keptHeadChunk = prev.slice(cutInPrev)
      tailStartIdx = i
      discardedBefore = cutInPrev
      for (let j = 0; j < i - 1; j++) {
        discardedBefore += chunks[j].length
      }
    } else {
      const cutInCurrent = cutInCombined - prevOverlapLen
      keptHeadChunk = current.slice(cutInCurrent)
      tailStartIdx = i + 1
      discardedBefore = cutInCurrent
      for (let j = 0; j < i; j++) {
        discardedBefore += chunks[j].length
      }
    }

    // Nothing earlier to compact (already at the start, or only our own reset prefix precedes it).
    if (
      discardedBefore === 0 ||
      (discardedBefore === HIDDEN_TRIM_SAFE_RESET_PREFIX.length &&
        chunks[0].startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX))
    ) {
      return { chunks, totalBytes, compactedBytes: 0 }
    }

    const needsResetPrefix =
      !match.isRis && !keptHeadChunk.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX)
    const headWithPrefix = needsResetPrefix
      ? HIDDEN_TRIM_SAFE_RESET_PREFIX + keptHeadChunk
      : keptHeadChunk

    const nextChunks: string[] = [headWithPrefix]
    let nextBytes = headWithPrefix.length
    for (let j = tailStartIdx; j < chunks.length; j++) {
      nextChunks.push(chunks[j])
      nextBytes += chunks[j].length
    }

    const compactedBytes = totalBytes - nextBytes
    if (compactedBytes <= 0) {
      return { chunks, totalBytes, compactedBytes: 0 }
    }

    return {
      chunks: nextChunks,
      totalBytes: nextBytes,
      compactedBytes
    }
  }

  return { chunks, totalBytes, compactedBytes: 0 }
}

/**
 * Enforce `maxBytes` on a hidden terminal chunk queue:
 * - In `altScreen` mode, first tries lossless compaction at the last full clear.
 * - If still over budget, performs a lossy head trim aligned to a safe UTF-16
 *   surrogate, escape-sequence, Mode 2026 frame, or line boundary across chunk
 *   seams, and prepends `HIDDEN_TRIM_SAFE_RESET_PREFIX` whenever dropped output
 *   or terminal mode could have left parser state dirty.
 */
export function trimHiddenChunksSafely(
  chunks: string[],
  totalBytes: number,
  maxBytes: number,
  options: {
    altScreen: boolean
    compactThresholdBytes?: number
    forceResetPrefix?: boolean
  }
): SafeHiddenTrimResult {
  if (chunks.length === 0 || totalBytes <= maxBytes) {
    return {
      chunks,
      totalBytes,
      droppedBytes: 0,
      compactedBytes: 0,
      lossyDropped: false,
      cutKind: 'none'
    }
  }

  let workChunks = chunks
  let workBytes = totalBytes
  let compactedBytes = 0

  if (options.altScreen) {
    const compactThreshold = options.compactThresholdBytes ?? ALT_SCREEN_COMPACT_THRESHOLD_BYTES
    if (workBytes >= compactThreshold) {
      const compacted = compactAltScreenChunksAtFullClear(workChunks, workBytes)
      if (compacted.compactedBytes > 0) {
        workChunks = compacted.chunks
        workBytes = compacted.totalBytes
        compactedBytes = compacted.compactedBytes
      }
      if (workBytes <= maxBytes) {
        return {
          chunks: workChunks,
          totalBytes: workBytes,
          droppedBytes: 0,
          compactedBytes,
          lossyDropped: false,
          cutKind: 'full-clear-compaction'
        }
      }
    }
  }

  if (maxBytes <= 0) {
    return {
      chunks: [],
      totalBytes: 0,
      droppedBytes: workBytes,
      compactedBytes,
      lossyDropped: workBytes > 0,
      cutKind: 'fallback'
    }
  }

  // Reserve space for the reset prefix when an escape sequence or alt-screen
  // state is present so the trimmed queue stays strictly within `maxBytes`.
  let bufferHasEscape = options.altScreen || options.forceResetPrefix === true
  if (!bufferHasEscape) {
    for (let i = 0; i < workChunks.length; i++) {
      if (hasAnyEscapeIntroducer(workChunks[i])) {
        bufferHasEscape = true
        break
      }
    }
  }

  const prefixReserve =
    bufferHasEscape && maxBytes >= HIDDEN_TRIM_SAFE_RESET_PREFIX.length
      ? HIDDEN_TRIM_SAFE_RESET_PREFIX.length
      : 0
  const targetRetainedBytes = Math.max(0, maxBytes - prefixReserve)
  const excess = Math.max(0, workBytes - targetRetainedBytes)

  // Locate the boundary chunk where `excess` falls while keeping up to
  // SAFE_TRIM_ESCAPE_LOOKBACK_BYTES of trailing dropped text to detect escape
  // sequences split across chunk boundaries.
  let droppedSoFar = 0
  let boundaryChunkIdx = 0
  let droppedHadEscape = false
  const droppedTailParts: string[] = []
  let droppedTailLen = 0

  while (boundaryChunkIdx < workChunks.length) {
    const chunk = workChunks[boundaryChunkIdx]
    if (droppedSoFar + chunk.length > excess) {
      break
    }
    if (!droppedHadEscape && hasAnyEscapeIntroducer(chunk)) {
      droppedHadEscape = true
    }
    droppedSoFar += chunk.length
    droppedTailParts.push(chunk)
    droppedTailLen += chunk.length
    while (droppedTailLen > SAFE_TRIM_ESCAPE_LOOKBACK_BYTES && droppedTailParts.length > 1) {
      const oldest = droppedTailParts.shift()!
      droppedTailLen -= oldest.length
    }
    boundaryChunkIdx += 1
  }

  if (boundaryChunkIdx >= workChunks.length) {
    const shouldPrependReset =
      (options.altScreen || options.forceResetPrefix === true || droppedHadEscape) &&
      maxBytes >= HIDDEN_TRIM_SAFE_RESET_PREFIX.length
    const finalChunks = shouldPrependReset ? [HIDDEN_TRIM_SAFE_RESET_PREFIX] : []
    const finalBytes = shouldPrependReset ? HIDDEN_TRIM_SAFE_RESET_PREFIX.length : 0
    return {
      chunks: finalChunks,
      totalBytes: finalBytes,
      droppedBytes: workBytes,
      compactedBytes,
      lossyDropped: true,
      cutKind: 'fallback'
    }
  }

  let droppedTail = droppedTailParts.length === 1 ? droppedTailParts[0] : droppedTailParts.join('')
  if (droppedTail.length > SAFE_TRIM_ESCAPE_LOOKBACK_BYTES) {
    droppedTail = droppedTail.slice(-SAFE_TRIM_ESCAPE_LOOKBACK_BYTES)
  }

  const rawCutInChunk = excess - droppedSoFar
  const lookaheadTarget = options.altScreen
    ? SAFE_TRIM_SYNC_SEARCH_WINDOW_BYTES
    : SAFE_TRIM_BOUNDARY_SEARCH_WINDOW_BYTES

  const windowParts: string[] = []
  if (droppedTail.length > 0) windowParts.push(droppedTail)
  windowParts.push(workChunks[boundaryChunkIdx])

  let lookaheadBytes = workChunks[boundaryChunkIdx].length - rawCutInChunk
  let lastWindowChunkIdx = boundaryChunkIdx
  while (lookaheadBytes < lookaheadTarget && lastWindowChunkIdx + 1 < workChunks.length) {
    lastWindowChunkIdx += 1
    const nextChunk = workChunks[lastWindowChunkIdx]
    windowParts.push(nextChunk)
    lookaheadBytes += nextChunk.length
  }

  const windowText = windowParts.length === 1 ? windowParts[0] : windowParts.join('')
  const rawCutInWindow = droppedTail.length + rawCutInChunk
  const cut = findSafeHeadTrimCutIndex(windowText, rawCutInWindow, {
    altScreen: options.altScreen
  })

  if (!droppedHadEscape && cut.index > droppedTail.length) {
    const extraDropped = windowText.slice(droppedTail.length, cut.index)
    if (hasAnyEscapeIntroducer(extraDropped)) {
      droppedHadEscape = true
    }
  }

  const retainedHead = windowText.slice(cut.index)
  const tailChunks = workChunks.slice(lastWindowChunkIdx + 1)
  const shouldPrependReset =
    (options.altScreen ||
      options.forceResetPrefix === true ||
      droppedHadEscape ||
      cut.cutKind === 'escape-boundary' ||
      cut.cutKind === 'sync-frame') &&
    maxBytes >= HIDDEN_TRIM_SAFE_RESET_PREFIX.length

  const nextChunks: string[] = []
  let nextBytes = 0

  if (retainedHead.length > 0) {
    const first =
      shouldPrependReset && !retainedHead.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX)
        ? HIDDEN_TRIM_SAFE_RESET_PREFIX + retainedHead
        : retainedHead
    nextChunks.push(first)
    nextBytes += first.length
  } else if (tailChunks.length > 0) {
    const firstTail = tailChunks[0]
    const first =
      shouldPrependReset && !firstTail.startsWith(HIDDEN_TRIM_SAFE_RESET_PREFIX)
        ? HIDDEN_TRIM_SAFE_RESET_PREFIX + firstTail
        : firstTail
    nextChunks.push(first)
    nextBytes += first.length
    for (let i = 1; i < tailChunks.length; i++) {
      nextChunks.push(tailChunks[i])
      nextBytes += tailChunks[i].length
    }
    const droppedBytes = Math.max(0, droppedSoFar + (cut.index - droppedTail.length))
    return {
      chunks: nextChunks,
      totalBytes: nextBytes,
      droppedBytes,
      compactedBytes,
      lossyDropped: droppedBytes > 0,
      cutKind: cut.cutKind
    }
  } else if (shouldPrependReset) {
    nextChunks.push(HIDDEN_TRIM_SAFE_RESET_PREFIX)
    nextBytes += HIDDEN_TRIM_SAFE_RESET_PREFIX.length
  }

  for (let i = 0; i < tailChunks.length; i++) {
    nextChunks.push(tailChunks[i])
    nextBytes += tailChunks[i].length
  }

  const droppedBytes = Math.max(0, droppedSoFar + (cut.index - droppedTail.length))
  return {
    chunks: nextChunks,
    totalBytes: nextBytes,
    droppedBytes,
    compactedBytes,
    lossyDropped: droppedBytes > 0,
    cutKind: cut.cutKind
  }
}

/**
 * Fast check for whether a newly appended chunk (together with a bounded
 * overlap from the prior chunk) may introduce a full-screen clear sequence.
 */
export function containsFullClearCandidate(prevChunk: string, nextChunk: string): boolean {
  if (!nextChunk.includes('\x1b') && !prevChunk.includes('\x1b')) {
    return false
  }
  const overlapLen = Math.min(prevChunk.length, FULL_CLEAR_OVERLAP_CHARS)
  const sample = overlapLen > 0 ? prevChunk.slice(prevChunk.length - overlapLen) + nextChunk : nextChunk
  return findLastFullClearOffset(sample) !== null
}

export interface GlobalHiddenBudgetEntry {
  id: string
  bytes: number
  altScreen: boolean
  lastActivityAt: number
}

export interface GlobalHiddenBudgetTrimPlan {
  id: string
  targetBytes: number
}

/**
 * Compute per-terminal target caps when aggregate hidden buffer bytes exceed
 * `globalMaxBytes`. Trims the largest hidden buffers first (tie-breaking oldest
 * last activity first) down toward `perTerminalFloorBytes` before shrinking
 * smaller buffers proportionally if many hidden terminals coexist.
 */
export function planGlobalHiddenBudgetTrims(
  entries: ReadonlyArray<GlobalHiddenBudgetEntry>,
  globalMaxBytes: number,
  perTerminalFloorBytes: number = 512 * 1024
): GlobalHiddenBudgetTrimPlan[] {
  let totalBytes = 0
  for (const entry of entries) {
    if (entry.bytes > 0) totalBytes += entry.bytes
  }
  let excess = totalBytes - globalMaxBytes
  if (excess <= 0 || entries.length === 0) return []

  const mutable = entries
    .filter((entry) => entry.bytes > 0)
    .map((entry) => ({ ...entry, targetBytes: entry.bytes }))

  // Pass 1: reclaim from buffers above `perTerminalFloorBytes` (largest first, oldest tie-breaker).
  mutable.sort((a, b) => (b.bytes !== a.bytes ? b.bytes - a.bytes : a.lastActivityAt - b.lastActivityAt))
  for (const item of mutable) {
    if (excess <= 0) break
    if (item.targetBytes <= perTerminalFloorBytes) continue
    const reducible = item.targetBytes - perTerminalFloorBytes
    const reduction = Math.min(reducible, excess)
    item.targetBytes -= reduction
    excess -= reduction
  }

  // Pass 2: if many hidden terminals still exceed the global cap, trim oldest/largest below the floor.
  if (excess > 0) {
    mutable.sort((a, b) => (a.lastActivityAt !== b.lastActivityAt ? a.lastActivityAt - b.lastActivityAt : b.targetBytes - a.targetBytes))
    const hardFloor = Math.max(0, Math.floor(globalMaxBytes / Math.max(1, mutable.length)))
    for (const item of mutable) {
      if (excess <= 0) break
      if (item.targetBytes <= hardFloor) continue
      const reduction = Math.min(item.targetBytes - hardFloor, excess)
      item.targetBytes -= reduction
      excess -= reduction
    }
  }

  // Pass 3: defensive fallback in case rounding left a small remainder.
  if (excess > 0) {
    mutable.sort((a, b) => b.targetBytes - a.targetBytes)
    for (const item of mutable) {
      if (excess <= 0) break
      const reduction = Math.min(item.targetBytes, excess)
      item.targetBytes -= reduction
      excess -= reduction
    }
  }

  return mutable
    .filter((item) => item.targetBytes < item.bytes)
    .map((item) => ({ id: item.id, targetBytes: item.targetBytes }))
}

