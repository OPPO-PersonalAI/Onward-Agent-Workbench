#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cross-platform PTY probe for DEC Private Mode 2026 (Synchronized Output),
 * unsynced short-erase coalescing, and Mode 2026 frame-commit latency in
 * `run-terminal-perf`.
 */

import fs from 'node:fs'

const args = process.argv.slice(2)
function readArg(flag, fallback) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback
}

const mode = readArg('--mode', 'decrqm')
const trials = Math.max(1, Number.parseInt(readArg('--trials', '5'), 10) || 5)
const chunkDelayMs = Math.max(0, Number.parseInt(readArg('--chunk-delay-ms', '3'), 10) || 0)
const probeCols = Math.max(20, Number.parseInt(readArg('--cols', '80'), 10) || 80)
const probeLines = Math.max(20, Number.parseInt(readArg('--lines', '80'), 10) || 80)
const holdOpenMs = Math.max(50, Number.parseInt(readArg('--hold-open-ms', '350'), 10) || 350)
const targetBytes = Math.max(1024, Number.parseInt(readArg('--bytes', '1258291'), 10) || 1258291)
const tagArg = readArg('--tag', 'TP15')
const doneFile = readArg('--done-file', '')
const useHandshake = args.includes('--handshake')

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function writeRaw(str) {
  const buf = Buffer.from(str, 'utf8')
  return new Promise((resolve, reject) => {
    let settled = false
    let writeDone = false
    let needDrain = false
    const finish = (err) => {
      if (settled) return
      settled = true
      process.stdout.removeListener('error', onError)
      process.stdout.removeListener('drain', onDrain)
      if (err) reject(err)
      else resolve()
    }
    const onError = (err) => finish(err)
    const onDrain = () => {
      needDrain = false
      if (writeDone) finish(null)
    }
    process.stdout.once('error', onError)
    try {
      const ok = process.stdout.write(buf, (err) => {
        if (err) {
          finish(err)
          return
        }
        writeDone = true
        if (!needDrain) finish(null)
      })
      if (!ok) {
        needDrain = true
        process.stdout.once('drain', onDrain)
      }
    } catch (err) {
      finish(err)
    }
  })
}

let stdinPending = ''
let stdinWaiter = null

function consumePendingByte(targetChar) {
  const ctrlCIdx = stdinPending.indexOf('\x03')
  const targetIdx = stdinPending.indexOf(targetChar)
  if (ctrlCIdx >= 0 && (targetIdx < 0 || ctrlCIdx < targetIdx)) {
    stdinPending = stdinPending.slice(ctrlCIdx + 1)
    return true
  }
  if (targetIdx >= 0) {
    stdinPending = stdinPending.slice(targetIdx + 1)
    return true
  }
  return false
}

function onStdinData(chunk) {
  stdinPending += chunk.toString('utf8')
  if (stdinWaiter) {
    const { targetChar, finish } = stdinWaiter
    if (consumePendingByte(targetChar)) {
      finish(true)
    }
  }
}

function waitForByte(targetChar, timeoutMs = 6000) {
  if (!useHandshake || !process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    return sleep(80).then(() => false)
  }
  if (consumePendingByte(targetChar)) {
    return Promise.resolve(true)
  }
  return new Promise(resolve => {
    const finish = (matched) => {
      clearTimeout(timer)
      if (stdinWaiter && stdinWaiter.finish === finish) {
        stdinWaiter = null
      }
      resolve(matched)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    stdinWaiter = { targetChar, finish }
  })
}

function buildFrameChunks(gen, withSync) {
  const startSeq = withSync ? '\x1b[?2026h' : ''
  const endSeq = withSync ? '\x1b[?2026l' : ''
  // Chunk 0: optional ?2026h + cursor to row 4 col 1 + Erase Below (\x1b[J).
  // Rows 4..12 fit comfortably inside any >= 14-row terminal without scrolling.
  const eraseHeader = `${startSeq}\x1b[4;1H\x1b[J`

  // Build > 3.2 KB of body spanning rows 4..10 + animated footer row 11 so it
  // splits across four 1024-byte PTY chunks (matching macOS TTYHOG splits).
  let body = ''
  for (let row = 4; row <= 10; row++) {
    const marker = `AGY_SYNC_ROW_${row}_GEN_${gen}_`
    const pad = 'x'.repeat(Math.max(0, 68 - marker.length))
    body += `\x1b[${row};1H\x1b[38;2;122;162;247m${marker}${pad}\x1b[0m`
  }
  while (body.length < 3200) {
    body += `\x1b[11;1H\x1b[38;2;158;206;106mSTATUS_TICK_GEN_${gen}_${'='.repeat(42)}\x1b[0m`
  }
  body += endSeq

  const chunks = [eraseHeader]
  for (let i = 0; i < body.length; i += 1024) {
    chunks.push(body.slice(i, i + 1024))
  }
  return chunks
}

async function emitChunks(chunks, delayMs) {
  for (let i = 0; i < chunks.length; i++) {
    await writeRaw(chunks[i])
    if (i + 1 < chunks.length && delayMs > 0) {
      await sleep(delayMs)
    }
  }
}

async function runDecrqmProbe() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    await writeRaw('__AGY_DECRQM_REPLY__:NO_TTY:\n')
    return
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()

  let resolveReply
  const replyPromise = new Promise(resolve => {
    resolveReply = resolve
  })
  let collected = ''
  const cleanup = () => {
    clearTimeout(timer)
    process.stdin.removeListener('data', onData)
    try {
      process.stdin.setRawMode(false)
    } catch {
      // ignore
    }
    process.stdin.pause()
  }
  const timer = setTimeout(() => {
    cleanup()
    resolveReply(collected)
  }, 1500)
  function onData(chunk) {
    collected += chunk.toString('utf8')
    if (collected.includes('$y')) {
      cleanup()
      resolveReply(collected)
    }
  }

  process.stdin.on('data', onData)
  await writeRaw('\x1b[?2026$p')
  const reply = await replyPromise

  const hex = Buffer.from(reply, 'utf8').toString('hex')
  const printable = reply.replace(/\x1b/g, '<ESC>')
  await writeRaw(`\r\n__AGY_DECRQM_REPLY__:${hex}:${printable}\r\n`)
}

async function withRawStdin(fn) {
  const canRaw = useHandshake && process.stdin.isTTY && typeof process.stdin.setRawMode === 'function'
  stdinPending = ''
  stdinWaiter = null
  if (canRaw) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onStdinData)
  }
  try {
    await fn()
  } finally {
    if (canRaw) {
      process.stdin.removeListener('data', onStdinData)
      stdinWaiter = null
      stdinPending = ''
      try {
        process.stdin.setRawMode(false)
      } catch {
        // ignore
      }
      process.stdin.pause()
    }
  }
}

async function runRedrawProbe(withSync) {
  const tag = withSync ? 'SYNC' : 'UNSYNC'
  await withRawStdin(async () => {
    // Clear viewport and seed baseline generation 0 synchronously before arming
    await writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    await writeRaw(seedChunks.join(''))
    await writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_READY_${tag}__`)

    await waitForByte('G', 6000)

    for (let t = 1; t <= trials; t++) {
      const chunks = buildFrameChunks(t, withSync)
      await emitChunks(chunks, chunkDelayMs)
      await sleep(45)
    }

    await writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_DONE_${tag}_${trials}__`)
    await waitForByte('Q', 4000)
    await writeRaw('\x1b[13;1H\r\n')
  })
}

async function runLatencyProbe() {
  await withRawStdin(async () => {
    await writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    await writeRaw(seedChunks.join(''))
    await writeRaw('\x1b[12;1H\x1b[2K__AGY_LATENCY_READY__')

    for (let t = 1; t <= trials; t++) {
      await waitForByte('T', 6000)
      const chunks = buildFrameChunks(100 + t, true)
      await emitChunks(chunks, chunkDelayMs)
      await writeRaw(`\x1b[12;1H\x1b[2K__AGY_LATENCY_FRAME_${t}__`)
    }

    await waitForByte('Q', 4000)
    await writeRaw('\x1b[13;1H\r\n')
  })
}

async function runOversizedBackToBackProbe() {
  await withRawStdin(async () => {
    await writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    await writeRaw(seedChunks.join(''))
    await writeRaw('\x1b[12;1H\x1b[2K__AGY_PROBE_READY_OVERSIZED__')

    await waitForByte('G', 6000)

    // Pre-open Trial 1's synchronized block and erase rows 4..bottom
    let pendingPrefix = '\x1b[?2026h\x1b[4;1H\x1b[J'
    for (let t = 1; t <= trials; t++) {
      // First half (> 68 KB): writes rows 4..7 + status padding to exceed main-process
      // FORCE_FLUSH_BYTES (64 KB) BEFORE rows 8..10 are written.
      let part1 = pendingPrefix
      for (let row = 4; row <= 7; row++) {
        const marker = `AGY_SYNC_ROW_${row}_GEN_${t}_`
        const pad = 'x'.repeat(Math.max(0, 68 - marker.length))
        part1 += `\x1b[${row};1H\x1b[38;2;122;162;247m${marker}${pad}\x1b[0m`
      }
      const fillerChunk = `\x1b[11;1H\x1b[38;2;158;206;106mSTATUS_HEAVY_GEN_${t}_${'='.repeat(48)}\x1b[0m`
      while (part1.length < 69 * 1024) {
        part1 += fillerChunk
      }
      await writeRaw(part1)
      await sleep(Math.max(3, chunkDelayMs))

      // Second half (~18 KB): writes rows 8..10, closes `?2026l`, and if another
      // trial follows, IMMEDIATELY opens the next `?2026h\x1b[4;1H\x1b[J` in the
      // exact same write so main-process TerminalDataBuffer exercises the
      // back-to-back `?2026l` + `?2026h` split flush without starvation.
      let part2 = ''
      while (part2.length < 16 * 1024) {
        part2 += fillerChunk
      }
      for (let row = 8; row <= 10; row++) {
        const marker = `AGY_SYNC_ROW_${row}_GEN_${t}_`
        const pad = 'x'.repeat(Math.max(0, 68 - marker.length))
        part2 += `\x1b[${row};1H\x1b[38;2;122;162;247m${marker}${pad}\x1b[0m`
      }
      part2 += '\x1b[?2026l'
      if (t < trials) {
        part2 += '\x1b[?2026h\x1b[4;1H\x1b[J'
        pendingPrefix = ''
      }
      await writeRaw(part2)
      await sleep(30)
    }

    await writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_DONE_OVERSIZED_${trials}__`)
    await waitForByte('Q', 4000)
    await writeRaw('\x1b[13;1H\r\n')
  })
}

async function runTabStopsAgyProbe() {
  await withRawStdin(async () => {
    await writeRaw('\x1b[2J\x1b[H\x1b[12;1H\x1b[2K__AGY_TAB_STOPS_READY__')
    await waitForByte('G', 6000)

    for (let t = 1; t <= trials; t++) {
      await waitForByte('T', 6000)
      // 1. Clear all tab stops via TBC (CSI 3 g) then restore 8-col stops via DECST8C (CSI ? 5 W).
      let payload = '\x1b[2J\x1b[H\x1b[3g\x1b[?5W'
      // 2. Row 7: Mid-line edit using CBT (CSI 2 Z) from col 39 -> col 24 (under 8-col stops).
      payload += '\x1b[7;1H  spacing in agy cli prEompt box 123456\x1b[2ZDIT ompt box 123456'
      // 3. Row 8: Slash-menu alignment via \t\t\t + DCH (CSI 5 P) at 1-based col 28 (0-based 27).
      payload += '\x1b[8;1H> /help\t\t\t   ZZZZZShow available\x1b[8;28H\x1b[5P'
      // 4. Row 9: Alt-screen scroll counter overwrite via \t\t\t (col 1 -> 8 -> 16 -> 24).
      payload += `\x1b[9;1H${' '.repeat(24)}↓ 44 lines\x1b[9;2H\t\t\t↓ ${50 + t}`
      // 5. Row 4 & Row 6: Captured AGY keystroke-1 diff frame (\t\t\t\t + EL 1 + CUU 2 + CUB 31).
      payload += '\x1b[4;1H> \x1b[6;1H? for shortcuts\x1b[4;3H'
      payload += '\x1b[?2026hp\n\n\t\t\t\t\x1b[1K \x1b[2mG\x1b[m\x1b[2A\x1b[31D\x1b[?2026l'
      payload += `\x1b[?2026hlease_T${t}\x1b[?2026l`
      // Save exact final cursor on row 4, stamp trial marker on row 12, then restore cursor.
      payload += `\x1b7\x1b[12;1H\x1b[2K__AGY_TAB_STOPS_TRIAL_${t}__\x1b8`
      await writeRaw(payload)
    }

    await waitForByte('Q', 4000)
    await writeRaw('\x1b[13;1H\r\n')
  })
}

async function runUnicode11EmojiProbe() {
  await withRawStdin(async () => {
    await writeRaw('\x1b[2J\x1b[H\x1b[14;1H\x1b[2K__AGY_UNICODE11_READY__')
    await waitForByte('G', 6000)

    const padLen = Math.max(4, probeCols - 6)
    for (let t = 1; t <= trials; t++) {
      await waitForByte('T', 6000)
      let payload = '\x1b[2J\x1b[H'
      // Rows 1..5: pinned scrollback/history lines that must NEVER be overwritten by CUU drift.
      for (let r = 1; r <= 5; r++) {
        payload += `\x1b[${r};1HHISTORY_LINE_${r}_T${t}`
      }
      // Row 7: 5 consecutive streaming redraw ticks of an emoji line whose Unicode 11 width is
      // (cols - 6) + 4*2 = cols + 2 (wraps to 2 rows), whereas Unicode 6 width is cols - 2 (1 row).
      const emojiWrapLine = `${'A'.repeat(padLen)}🚀✅⚡🔥`
      for (let tick = 1; tick <= 5; tick++) {
        if (tick === 1) {
          payload += `\x1b[?2026h\x1b[7;1H${emojiWrapLine}\r\n> prompt box (tick ${tick}_T${t})\x1b[?2026l`
        } else {
          payload += `\x1b[?2026h\x1b[2A\r\x1b[J${emojiWrapLine}\r\n> prompt box (tick ${tick}_T${t})\x1b[?2026l`
        }
      }
      // Rows 10..12: Markdown table border alignment with BMP (✅) and astral (🚀) double-width emojis vs ASCII.
      payload += '\x1b[10;1H| ✅ | PASS |'
      payload += '\x1b[11;1H| 🚀 | PASS |'
      payload += '\x1b[12;1H| AA | PASS |'
      // Row 13: Emoji input + 3 backspaces -> cursor must rest at col 11 (U11), not col 8 (U6).
      payload += '\x1b[13;1H> 🚀🔥🧪abcdef\b \b\b \b\b \b'
      payload += `\x1b7\x1b[14;1H\x1b[2K__AGY_UNICODE11_TRIAL_${t}__\x1b8`
      await writeRaw(payload)
    }

    await waitForByte('Q', 4000)
    await writeRaw('\x1b[15;1H\r\n')
  })
}

async function runSyncBoundaryRemergeProbe() {
  await withRawStdin(async () => {
    await writeRaw('\x1b[2J\x1b[H\x1b[12;1H\x1b[2K__AGY_BOUNDARY_READY__')
    await waitForByte('G', 6000)

    const filler = `\x1b[6;1HBOUNDARY_FILLER_${'='.repeat(48)}`
    for (let t = 1; t <= trials; t++) {
      await waitForByte('T', 6000)
      // Frame 1 closes with ?2026l, immediately followed in the same write by an unclosed
      // Frame 2 exceeding TerminalDataBuffer's 64 KB FORCE_FLUSH_BYTES so main flushes
      // Frame 1 (sync-end) and Frame 2 part 1 (force-bytes) back-to-back into renderer pendingData.
      const frame1 = `\x1b[?2026h\x1b[4;1H\x1b[2KAGY_BOUNDARY_F1_GEN_${t}\x1b[?2026l`
      let frame2Open = `\x1b[?2026h\x1b[5;1H\x1b[2KAGY_BOUNDARY_F2_OPEN_${t}`
      while (frame2Open.length < 66 * 1024) {
        frame2Open += filler
      }
      await writeRaw(frame1 + frame2Open)

      // Hold Frame 2 open until the harness explicitly releases it ('R') after Frame 1 paints
      // (falling back to a timed hold only in non-handshake mode).
      if (useHandshake) {
        await waitForByte('R', Math.max(holdOpenMs, 1500))
      } else {
        await sleep(holdOpenMs)
      }
      await writeRaw(`\x1b[5;1H\x1b[2KAGY_BOUNDARY_F2_DONE_${t}\x1b[?2026l`)
    }

    await waitForByte('Q', 4000)
    await writeRaw('\x1b[13;1H\r\n')
  })
}

async function runHiddenAltDiffProbe() {
  await withRawStdin(async () => {
    let resizeArmed = false
    let repainted = false
    const onResize = () => {
      if (!resizeArmed || repainted) return
      repainted = true
      void writeRaw(
        `\x1b[?2026h\x1b[2J\x1b[H` +
        `\x1b[1;1HREPAINT_CLEAN_HEADER_${tagArg}` +
        `\x1b[7;1Hascii_charset_check_ok` +
        `\x1b[8;1HREPAINT_CONVERGED_OK_${tagArg}` +
        `\x1b[?2026l`
      )
    }
    process.stdout.on('resize', onResize)
    try {
      await writeRaw(
        `\x1b[?1049h\x1b[2J\x1b[H` +
        `\x1b[1;1HOLD_STALE_HEADER_${tagArg}` +
        `\x1b[12;1H__AGY_HIDDEN_DIFF_READY_${tagArg}__`
      )

      await waitForByte('G', 8000)

      // Frame 0 replaces row 1 without emitting a full-screen clear so any
      // head truncation drops this frame and leaves OLD_STALE_HEADER behind.
      let emitted = 0
      const frame0 = `\x1b[?2026h\x1b[1;1H\x1b[2KNEW_CLEAN_HEADER_${tagArg}\x1b[?2026l`
      await writeRaw(frame0)
      emitted += frame0.length

      // Stream differential Mode 2026 frames with rotating 24-bit SGR and
      // DEC Special Graphics charset switches (`ESC ( 0` / `ESC ( B`). Each
      // frame varies color + counter across rows 4..5 so ConPTY cannot elide
      // redundant screen updates.
      let frameIdx = 0
      let batch = ''
      while (emitted < targetBytes) {
        frameIdx += 1
        const r = (frameIdx * 37) % 256
        const g = (frameIdx * 73) % 256
        const b = (frameIdx * 109) % 256
        const r2 = (frameIdx * 53 + 17) % 256
        const g2 = (frameIdx * 97 + 41) % 256
        const b2 = (frameIdx * 131 + 83) % 256
        const ch = String.fromCharCode(65 + (frameIdx % 26))
        const row4 = `\x1b[4;1H\x1b[38;2;${r};${g};${b}mDIFF_${tagArg}_${frameIdx}_${ch.repeat(36)}\x1b[0m`
        const row5 = `\x1b[5;1H\x1b[38;2;${r2};${g2};${b2}m\x1b(0qqqq\x1b(B_STEP_${frameIdx}_${ch.repeat(30)}\x1b[0m`
        const frame = `\x1b[?2026h${row4}${row5}\x1b[?2026l`
        batch += frame
        emitted += frame.length
        if (batch.length >= 16384 || emitted >= targetBytes) {
          await writeRaw(batch)
          batch = ''
        }
      }

      resizeArmed = true
      const finalFrame =
        `\x1b[?2026h` +
        `\x1b[6;1H\x1b[2KHIDDEN_DIFF_FINAL_${tagArg}` +
        `\x1b[7;1H\x1b[2Kascii_charset_check_ok` +
        `\x1b[?2026l`
      await writeRaw(finalFrame)

      if (doneFile) {
        try {
          fs.writeFileSync(doneFile, String(emitted), 'utf8')
        } catch {
          // ignore
        }
      }

      await waitForByte('Q', 12000)
      await writeRaw('\x1b[?1049l\r\n')
    } finally {
      process.stdout.removeListener('resize', onResize)
    }
  })
}

async function runInlineRerenderEd3Probe() {
  await withRawStdin(async () => {
    const buildConversation = (passIdx) => {
      const lines = [
        `INLINE_ED3_BANNER_PASS_${passIdx} === AGY INLINE CONVERSATION ===`,
        `INLINE_ED3_PROMPT_PASS_${passIdx}: explain terminal architecture`
      ]
      for (let i = 1; i <= probeLines; i++) {
        lines.push(
          `INLINE_ED3_LINE_${String(i).padStart(2, '0')}: detailed inline response paragraph pass=${passIdx}`
        )
      }
      lines.push(`INLINE_ED3_FOOTER_PASS_${passIdx} --- prompt > ---`)
      return lines.join('\r\n') + '\r\n'
    }

    await writeRaw('\x1b[2J\x1b[3J\x1b[H' + buildConversation(0) + '__AGY_INLINE_ED3_READY__\r\n')

    for (let t = 1; t <= trials; t++) {
      await waitForByte('R', 8000)
      await writeRaw(
        `\x1b[2J\x1b[3J\x1b[H\x1b[?2026h${buildConversation(t)}\x1b[?2026l__AGY_INLINE_ED3_PASS_${t}__\r\n`
      )
    }

    await waitForByte('Q', 6000)
    await writeRaw('\r\n')
  })
}

async function runResizeWatchProbe() {
  await withRawStdin(async () => {
    let resizeCount = 0
    const onResize = () => {
      resizeCount += 1
      void writeRaw(
        `__AGY_RESIZE_EV__:${resizeCount}:${process.stdout.columns}x${process.stdout.rows}\r\n`
      )
    }
    process.stdout.on('resize', onResize)
    try {
      await writeRaw(
        `__AGY_RESIZE_WATCH_READY__:${process.stdout.columns}x${process.stdout.rows}\r\n`
      )
      await waitForByte('Q', 15000)
    } finally {
      process.stdout.removeListener('resize', onResize)
    }
    await writeRaw('\r\n')
  })
}

async function main() {
  if (mode === 'decrqm') {
    await runDecrqmProbe()
    return
  }
  if (mode === 'sync-frames') {
    await runRedrawProbe(true)
    return
  }
  if (mode === 'oversized-back-to-back') {
    await runOversizedBackToBackProbe()
    return
  }
  if (mode === 'unsynced-burst') {
    await runRedrawProbe(false)
    return
  }
  if (mode === 'latency') {
    await runLatencyProbe()
    return
  }
  if (mode === 'tab-stops-agy') {
    await runTabStopsAgyProbe()
    return
  }
  if (mode === 'unicode11-emoji') {
    await runUnicode11EmojiProbe()
    return
  }
  if (mode === 'sync-boundary-remerge') {
    await runSyncBoundaryRemergeProbe()
    return
  }
  if (mode === 'hidden-alt-diff') {
    await runHiddenAltDiffProbe()
    return
  }
  if (mode === 'inline-rerender-ed3') {
    await runInlineRerenderEd3Probe()
    return
  }
  if (mode === 'resize-watch') {
    await runResizeWatchProbe()
    return
  }
  throw new Error(`Unknown mode: ${mode}`)
}

main().catch(err => {
  process.stderr.write(`agy-sync-probe error: ${String(err)}\n`)
  process.exit(1)
})
