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
const useHandshake = args.includes('--handshake')

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function writeRaw(str) {
  const buf = Buffer.from(str, 'utf8')
  let offset = 0
  while (offset < buf.length) {
    offset += fs.writeSync(1, buf, offset, buf.length - offset)
  }
}

function waitForByte(targetChar, timeoutMs = 6000) {
  if (!useHandshake || !process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    return sleep(80).then(() => false)
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(false)
    }, timeoutMs)

    function onData(chunk) {
      const text = chunk.toString('utf8')
      if (text.includes(targetChar) || text.includes('\x03')) {
        cleanup()
        resolve(true)
      }
    }

    function cleanup() {
      clearTimeout(timer)
      process.stdin.removeListener('data', onData)
    }

    process.stdin.on('data', onData)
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
    writeRaw(chunks[i])
    if (i + 1 < chunks.length && delayMs > 0) {
      await sleep(delayMs)
    }
  }
}

async function runDecrqmProbe() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    writeRaw('__AGY_DECRQM_REPLY__:NO_TTY:\n')
    return
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()

  const reply = await new Promise(resolve => {
    let collected = ''
    const timer = setTimeout(() => {
      cleanup()
      resolve(collected)
    }, 1500)

    function onData(chunk) {
      collected += chunk.toString('utf8')
      if (collected.includes('$y')) {
        cleanup()
        resolve(collected)
      }
    }

    function cleanup() {
      clearTimeout(timer)
      process.stdin.removeListener('data', onData)
      try {
        process.stdin.setRawMode(false)
      } catch {
        // ignore
      }
      process.stdin.pause()
    }

    process.stdin.on('data', onData)
    writeRaw('\x1b[?2026$p')
  })

  const hex = Buffer.from(reply, 'utf8').toString('hex')
  const printable = reply.replace(/\x1b/g, '<ESC>')
  writeRaw(`\r\n__AGY_DECRQM_REPLY__:${hex}:${printable}\r\n`)
}

async function withRawStdin(fn) {
  const canRaw = useHandshake && process.stdin.isTTY && typeof process.stdin.setRawMode === 'function'
  if (canRaw) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
  }
  try {
    await fn()
  } finally {
    if (canRaw) {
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
    writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    writeRaw(seedChunks.join(''))
    writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_READY_${tag}__`)

    await waitForByte('G', 6000)

    for (let t = 1; t <= trials; t++) {
      const chunks = buildFrameChunks(t, withSync)
      await emitChunks(chunks, chunkDelayMs)
      await sleep(45)
    }

    writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_DONE_${tag}_${trials}__`)
    await waitForByte('Q', 4000)
    writeRaw('\x1b[13;1H\r\n')
  })
}

async function runLatencyProbe() {
  await withRawStdin(async () => {
    writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    writeRaw(seedChunks.join(''))
    writeRaw('\x1b[12;1H\x1b[2K__AGY_LATENCY_READY__')

    for (let t = 1; t <= trials; t++) {
      await waitForByte('T', 6000)
      const chunks = buildFrameChunks(100 + t, true)
      await emitChunks(chunks, chunkDelayMs)
      writeRaw(`\x1b[12;1H\x1b[2K__AGY_LATENCY_FRAME_${t}__`)
    }

    await waitForByte('Q', 4000)
    writeRaw('\x1b[13;1H\r\n')
  })
}

async function runOversizedBackToBackProbe() {
  await withRawStdin(async () => {
    writeRaw('\x1b[2J\x1b[H')
    const seedChunks = buildFrameChunks(0, true)
    writeRaw(seedChunks.join(''))
    writeRaw('\x1b[12;1H\x1b[2K__AGY_PROBE_READY_OVERSIZED__')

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
      writeRaw(part1)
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
      writeRaw(part2)
      await sleep(30)
    }

    writeRaw(`\x1b[12;1H\x1b[2K__AGY_PROBE_DONE_OVERSIZED_${trials}__`)
    await waitForByte('Q', 4000)
    writeRaw('\x1b[13;1H\r\n')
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
  throw new Error(`Unknown mode: ${mode}`)
}

main().catch(err => {
  process.stderr.write(`agy-sync-probe error: ${String(err)}\n`)
  process.exit(1)
})
