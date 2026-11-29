#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const requireFromTest = createRequire(import.meta.url)
const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const schedulerPath = resolve(repoRoot, 'src', 'terminal', 'terminal-output-scheduler.ts')

function createClock() {
  let now = 0
  let nextId = 1
  const callbacks = new Map()
  // This is a simulated browser frame cadence, not an application latency budget.
  const frameIntervalMs = 16

  function schedule(callback, delay) {
    const id = nextId++
    callbacks.set(id, { id, dueAt: now + delay, callback })
    return id
  }

  function checkedDeadline(ms) {
    assert.ok(Number.isFinite(ms) && ms >= 0, 'the virtual clock must advance monotonically')
    return now + ms
  }

  return {
    now: () => now,
    setTimeout: (callback, delay = 0) => schedule(callback, Math.max(0, delay)),
    clearTimeout: (id) => callbacks.delete(id),
    requestAnimationFrame: (callback) => {
      const nextFrame = (Math.floor(now / frameIntervalMs) + 1) * frameIntervalMs
      return schedule(() => callback(now), nextFrame - now)
    },
    cancelAnimationFrame: (id) => callbacks.delete(id),
    pendingCount: () => callbacks.size,
    // Advance without dispatch to model an event loop blocked past multiple timer deadlines.
    elapse: (ms) => { now = checkedDeadline(ms) },
    advanceBy: (ms) => {
      const deadline = checkedDeadline(ms)
      let dispatched = 0
      while (true) {
        const next = [...callbacks.values()]
          .filter(entry => entry.dueAt <= deadline)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0]
        if (!next) break
        assert.ok(dispatched++ < 10000, 'virtual callbacks must not reschedule indefinitely')
        callbacks.delete(next.id)
        // Overdue callbacks execute at the resumed time, never at their missed deadline.
        now = Math.max(now, next.dueAt)
        next.callback()
      }
      now = deadline
    }
  }
}

function loadScheduler(fakeInputLane, clock) {
  const source = readFileSync(schedulerPath, 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true
    },
    fileName: schedulerPath
  }).outputText

  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    require: (specifier) => {
      if (specifier === './input-priority-lane') {
        return { inputPriorityLane: fakeInputLane }
      }
      // The scheduler took on a perf-trace dependency in master commit
      // c4625ef. The test sandbox mocks the imports so the scheduler can
      // load without the real renderer-side trace stack.
      if (specifier === '../utils/perf-trace') {
        return {
          perfTrace: () => {},
          perfTraceTask: () => {}
        }
      }
      if (specifier === '../utils/perf-trace-names') {
        return {
          PERF_TRACE_EVENT: new Proxy({}, { get: (_target, prop) => String(prop) })
        }
      }
      return requireFromTest(specifier)
    },
    performance: { now: clock.now },
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    window: {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout
    }
  }

  vm.runInNewContext(compiled, sandbox, { filename: schedulerPath })
  return module.exports
}

function createTarget(id, writes, options = {}) {
  const pending = []
  return {
    id,
    pending,
    target: {
      id,
      hasPendingData: () => pending.length > 0,
      isOutputActive: () => options.outputActive !== false,
      isInteractive: () => Boolean(options.interactive?.()),
      consumeChunk: () => pending.shift() ?? null,
      writeData: (data) => writes.push({ id, data })
    }
  }
}

function testVisibleOutputUsesBatchCadence() {
  const fakeInputLane = {
    shouldYieldToPromptInput: () => false,
    hasRecentFocusedTaskInput: () => false
  }
  const clock = createClock()
  const { TerminalOutputScheduler } = loadScheduler(fakeInputLane, clock)
  const scheduler = new TerminalOutputScheduler({ batchIntervalMs: 20, visibleFrameBudgetMs: 100 })
  const writes = []
  const visible = createTarget('visible', writes)
  scheduler.registerTarget(visible.target)

  visible.pending.push('a')
  scheduler.markDirty('visible')
  clock.advanceBy(19)
  assert.equal(writes.length, 0, 'visible output must wait for the batch cadence')

  clock.advanceBy(1)
  assert.equal(writes.length, 0, 'the batch timer must enqueue a frame rather than write synchronously')
  clock.advanceBy(12)
  assert.deepEqual(writes, [{ id: 'visible', data: 'a' }])
  assert.equal(clock.pendingCount(), 0, 'the successful frame must cancel its fallback timer')

  visible.pending.push('b', 'c')
  scheduler.markDirty('visible')
  scheduler.markDirty('visible')
  assert.equal(clock.pendingCount(), 1, 'dirty notifications must coalesce into one batch')
  clock.advanceBy(19)
  assert.equal(writes.length, 1, 'the next batch must also respect the cadence')
  clock.advanceBy(13)
  assert.deepEqual(writes, [
    { id: 'visible', data: 'a' },
    { id: 'visible', data: 'b' },
    { id: 'visible', data: 'c' }
  ])
  assert.equal(clock.pendingCount(), 0)
}

function testPromptInputPreemptsFocusedTaskOutput() {
  let promptPressure = true
  const fakeInputLane = {
    shouldYieldToPromptInput: () => promptPressure,
    hasRecentFocusedTaskInput: () => false
  }
  const clock = createClock()
  const { TerminalOutputScheduler } = loadScheduler(fakeInputLane, clock)
  const scheduler = new TerminalOutputScheduler({
    batchIntervalMs: 20,
    promptInputMaxYieldMs: 80,
    focusedFrameBudgetMs: 100
  })
  const writes = []
  const focused = createTarget('focused', writes, { interactive: () => true })
  scheduler.registerTarget(focused.target)

  focused.pending.push('focused-output')
  scheduler.markDirty('focused', true)
  clock.advanceBy(16)
  assert.equal(writes.length, 0, 'Prompt input pressure must preempt the first focused Task frame')
  clock.advanceBy(32)
  assert.equal(writes.length, 0, 'Prompt input pressure must preempt focused Task output')

  promptPressure = false
  clock.advanceBy(31)
  assert.equal(writes.length, 0, 'deferred output must wait for its already scheduled frame')
  clock.advanceBy(1)
  assert.deepEqual(writes, [{ id: 'focused', data: 'focused-output' }])
  assert.equal(clock.pendingCount(), 0, 'the resumed frame must cancel its fallback timer')
}

function testFocusedTaskQueuePreemptsVisibleOutputAndSlowBatchTimer() {
  const fakeInputLane = {
    shouldYieldToPromptInput: () => false,
    hasRecentFocusedTaskInput: () => false
  }
  const clock = createClock()
  const { TerminalOutputScheduler } = loadScheduler(fakeInputLane, clock)
  const scheduler = new TerminalOutputScheduler({ batchIntervalMs: 20, focusedFrameBudgetMs: 100, visibleFrameBudgetMs: 100 })
  const writes = []
  const visible = createTarget('visible', writes)
  const focused = createTarget('focused', writes, { interactive: () => true })
  scheduler.registerTarget(visible.target)
  scheduler.registerTarget(focused.target)

  visible.pending.push('visible-output')
  focused.pending.push('focused-output')
  scheduler.markDirty('visible')
  // Priority-inversion fix: marking focused/interactive dirty must cancel the
  // slow 20 ms batch timer and align directly with the next animation frame (t = 16 ms).
  scheduler.markDirty('focused', true)

  clock.advanceBy(15)
  assert.equal(writes.length, 0, 'both lanes must wait for the scheduled animation frame')
  clock.advanceBy(1)
  assert.equal(writes[0]?.id, 'focused', 'focused Task output must flush before visible Task output')
  assert.equal(writes[1]?.id, 'visible')
  assert.deepEqual(writes, [
    { id: 'focused', data: 'focused-output' },
    { id: 'visible', data: 'visible-output' }
  ])
  assert.equal(clock.pendingCount(), 0)
}

function testSingleStageRafDefaultCoalescing() {
  const fakeInputLane = {
    shouldYieldToPromptInput: () => false,
    hasRecentFocusedTaskInput: () => false
  }
  const clock = createClock()
  const { TerminalOutputScheduler } = loadScheduler(fakeInputLane, clock)
  const scheduler = new TerminalOutputScheduler({ focusedFrameBudgetMs: 100, visibleFrameBudgetMs: 100 })
  const writes = []
  const visible = createTarget('visible', writes)
  scheduler.registerTarget(visible.target)

  visible.pending.push('chunk-1', 'chunk-2')
  scheduler.markDirty('visible')
  clock.advanceBy(15)
  assert.equal(writes.length, 0, 'default batchIntervalMs=0 still waits for rAF rather than flushing synchronously')
  clock.advanceBy(1)
  assert.deepEqual(writes, [
    { id: 'visible', data: 'chunk-1' },
    { id: 'visible', data: 'chunk-2' }
  ])
  assert.equal(clock.pendingCount(), 0)
}

function testSafeChunkBoundaryAndProtocolReplyHelpers() {
  const clock = createClock()
  const {
    findSafeTerminalChunkSplitIndex,
    classifyAutomatedTerminalProtocolReply,
    containsTerminalEscapeSequence
  } = loadScheduler({
    shouldYieldToPromptInput: () => false,
    hasRecentFocusedTaskInput: () => false
  }, clock)

  // 1. UTF-16 surrogate pair safety: 'abcd😀ef' -> '😀' is at indices 4..5
  const emojiText = 'abcd\uD83D\uDE00ef'
  const emojiSplit = findSafeTerminalChunkSplitIndex(emojiText, 5, false)
  assert.equal(emojiSplit.index, 4, 'must back off before a trailing UTF-16 high surrogate')
  assert.equal(emojiSplit.reason, 'surrogate')
  assert.equal(emojiText.slice(0, emojiSplit.index) + emojiText.slice(emojiSplit.index), emojiText)

  // 2. Incomplete CSI / ESC sequence at chunk boundary
  const csiText = 'hello\x1b[?2026hworld'
  const csiSplit = findSafeTerminalChunkSplitIndex(csiText, 10, false) // 'hello\x1b[?20'
  assert.equal(csiSplit.index, 5, 'must back off before an incomplete CSI sequence')
  assert.equal(csiSplit.reason, 'escape')
  assert.equal(csiText.slice(csiSplit.index), '\x1b[?2026hworld')

  // Complete CSI sequence at boundary is NOT backed off
  const completeSplit = findSafeTerminalChunkSplitIndex(csiText, 13, false) // 'hello\x1b[?2026h'
  assert.equal(completeSplit.index, 13)
  assert.equal(completeSplit.reason, 'none')

  // Bare ESC at tail
  const bareEsc = findSafeTerminalChunkSplitIndex('abc\x1b[J', 4, false)
  assert.equal(bareEsc.index, 3)
  assert.equal(bareEsc.reason, 'escape')

  // allowZero=true allows returning 0 when prior chunks already exist, whereas allowZero=false guarantees progress
  assert.equal(findSafeTerminalChunkSplitIndex('\x1b[38;2;255;0;0mX', 6, true).index, 0)
  assert.ok(findSafeTerminalChunkSplitIndex('\x1b[38;2;255;0;0mX', 6, false).index >= 1)

  // 3. Automated protocol reply classifier vs real keystrokes
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?2026;2$y'), 'decrpm')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?62;22c'), 'da')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[>0;276;0c'), 'da')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[24;80R'), 'cpr-dsr')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[0n'), 'cpr-dsr')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[4;720;1280t'), 'xtwinops')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[6;18;9t'), 'xtwinops')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[8;24;80t'), 'xtwinops')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[?1u'), 'kitty-kb')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[I'), 'focus')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[O'), 'focus')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[<64;20;10M'), 'mouse')
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b]11;rgb:1e1e/1e1e/1e1e\x07'), 'dcs-osc')
  assert.equal(classifyAutomatedTerminalProtocolReply('a'), null)
  assert.equal(classifyAutomatedTerminalProtocolReply('\r'), null)
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b'), null)
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[A'), null)
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1b[13;2u'), null)
  assert.equal(classifyAutomatedTerminalProtocolReply('\x1bOP'), null)

  assert.equal(containsTerminalEscapeSequence('plain'), false)
  assert.equal(containsTerminalEscapeSequence('\x1b[31mred'), true)
}

// Explicit clocks make these deterministic ordering tests, not wall-clock latency measurements.
testVisibleOutputUsesBatchCadence()
testPromptInputPreemptsFocusedTaskOutput()
testFocusedTaskQueuePreemptsVisibleOutputAndSlowBatchTimer()
testSingleStageRafDefaultCoalescing()
testSafeChunkBoundaryAndProtocolReplyHelpers()

console.log('terminal-output-scheduler-unit: PASS')
