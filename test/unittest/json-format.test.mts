/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  applyEditsLinear,
  buildFormattedJsonEditorPath,
  canApplyFormattedJsonToFile,
  classifyJsonFormatSize,
  countTextLines,
  decideJsonFormatToggleAction,
  detectLineEnding,
  detectMinifiedJson,
  formatJsonContent,
  getJsonFileExtension,
  isJsonFormatShortcut,
  isJsonFormatSupportedPath,
  isMonacoJsonLanguagePath,
  JSON_FORMAT_WORKER_MAX_BYTES,
  measureUtf8ByteLength,
  offsetToLineColumn,
  resolveJsonFileKind
} from '../../src/utils/json-format.ts'

test('JF-U01 resolves supported JSON file kinds and Monaco highlight paths cross-platform', () => {
  assert.equal(getJsonFileExtension('dir/sub/DATA.JSON'), 'json')
  assert.equal(getJsonFileExtension('C:\\repo\\config\\tsconfig.jsonc'), 'jsonc')
  assert.equal(getJsonFileExtension('logs/events.NDJSON'), 'ndjson')
  assert.equal(getJsonFileExtension('.json'), '')
  assert.equal(getJsonFileExtension(null), '')

  assert.equal(resolveJsonFileKind('package.json'), 'json')
  assert.equal(resolveJsonFileKind('map.geojson'), 'json')
  assert.equal(resolveJsonFileKind('notebook.ipynb'), 'json')
  assert.equal(resolveJsonFileKind('settings.jsonc'), 'jsonc')
  assert.equal(resolveJsonFileKind('trace.jsonl'), 'jsonl')
  assert.equal(resolveJsonFileKind('stream.ndjson'), 'jsonl')
  // json5 gets Monaco json highlighting, but is excluded from strict jsonc-parser format
  assert.equal(resolveJsonFileKind('config.json5'), null)
  assert.equal(isMonacoJsonLanguagePath('config.json5'), true)
  assert.equal(isMonacoJsonLanguagePath('records.jsonl'), true)
  assert.equal(isMonacoJsonLanguagePath('notebook.ipynb'), true)
  assert.equal(isJsonFormatSupportedPath('README.md'), false)
  assert.equal(isMonacoJsonLanguagePath('README.md'), false)
})

test('JF-U02 allows apply-to-file for json/jsonc and blocks jsonl to preserve line-delimited format', () => {
  assert.equal(canApplyFormattedJsonToFile('json'), true)
  assert.equal(canApplyFormattedJsonToFile('jsonc'), true)
  assert.equal(canApplyFormattedJsonToFile('jsonl'), false)
  assert.equal(canApplyFormattedJsonToFile(null), false)
})

test('JF-U03 detects LF and CRLF line endings accurately', () => {
  assert.equal(detectLineEnding('{"a":1}'), '\n')
  assert.equal(detectLineEnding('{\n  "a": 1\n}'), '\n')
  assert.equal(detectLineEnding('{\r\n  "a": 1\r\n}'), '\r\n')
  assert.equal(countTextLines(''), 0)
  assert.equal(countTextLines('one'), 1)
  assert.equal(countTextLines('a\r\nb\nc'), 3)
})

test('JF-U04 detects minified single-line JSON while ignoring tiny or formatted JSON', () => {
  const minified = '{"service":"onward","version":"2.1.0","enabled":true,"nested":{"a":1,"b":2,"c":[1,2,3]}}'
  const minRes = detectMinifiedJson(minified, 'json')
  assert.equal(minRes.isMinified, true)
  assert.equal(minRes.reason, 'single-line')

  const tiny = '{"ok":true}'
  const tinyRes = detectMinifiedJson(tiny, 'json')
  assert.equal(tinyRes.isMinified, false)
  assert.equal(tinyRes.reason, 'too-short')

  const formatted = [
    '{',
    '  "service": "onward",',
    '  "version": "2.1.0",',
    '  "enabled": true,',
    '  "tags": ["a", "b", "c"]',
    '}'
  ].join('\n')
  const fmtRes = detectMinifiedJson(formatted, 'json')
  assert.equal(fmtRes.isMinified, false)
  assert.equal(fmtRes.reason, 'already-formatted')
})

test('JF-U05 does not false-positive on formatted JSON containing a very long string with punctuation', () => {
  const longStringWithBraces = '{"k":1,"v":2},'.repeat(200)
  const formattedWithLongString = [
    '{',
    '  "id": "entry-1",',
    `  "payload": ${JSON.stringify(longStringWithBraces)},`,
    '  "ok": true',
    '}'
  ].join('\n')
  const detection = detectMinifiedJson(formattedWithLongString, 'json')
  assert.equal(detection.isMinified, false)
  assert.equal(detection.reason, 'already-formatted')
})

test('JF-U06 detects dense lines in multi-line JSON and compact JSONL records', () => {
  const denseMultiLine = [
    '{',
    '  "header": "ok",',
    '  "blob": {"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"i":9,"j":10}',
    '}'
  ].join('\r\n')
  const denseRes = detectMinifiedJson(denseMultiLine, 'json')
  assert.equal(denseRes.isMinified, true)
  assert.equal(denseRes.reason, 'dense-line')

  const compactJsonl = [
    '{"seq":1,"event":"open","meta":{"a":1,"b":2,"c":3,"d":4,"e":5}}',
    '{"seq":2,"event":"close","meta":{"a":6,"b":7,"c":8,"d":9,"e":10}}'
  ].join('\n')
  const jsonlRes = detectMinifiedJson(compactJsonl, 'jsonl')
  assert.equal(jsonlRes.isMinified, true)
  assert.equal(jsonlRes.reason, 'compact-jsonl')
})

test('JF-U07 formats minified JSON with 2-space indent and accurate metadata', () => {
  const input = '{"name":"onward","nested":{"a":1,"b":[true,null]}}'
  const res = formatJsonContent(input, { kind: 'json' })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(res.changed, true)
  assert.equal(res.eol, '\n')
  assert.equal(res.formatted, [
    '{',
    '  "name": "onward",',
    '  "nested": {',
    '    "a": 1,',
    '    "b": [',
    '      true,',
    '      null',
    '    ]',
    '  }',
    '}'
  ].join('\n'))
  assert.equal(res.lineCount, 10)
  assert.equal(res.inputBytes, Buffer.byteLength(input, 'utf-8'))
  assert.equal(res.outputBytes, Buffer.byteLength(res.formatted, 'utf-8'))
})

test('JF-U08 preserves key order, 64-bit integer literals, and numeric decimal precision', () => {
  const input = '{"2":"second","1":"first","big":9007199254740993,"float":1.0,"sci":1e5}'
  const res = formatJsonContent(input, { kind: 'json' })
  assert.equal(res.ok, true)
  if (!res.ok) return
  const index2 = res.formatted.indexOf('"2"')
  const index1 = res.formatted.indexOf('"1"')
  assert.ok(index2 > 0 && index1 > index2, 'numeric string keys keep original source order')
  assert.ok(res.formatted.includes('9007199254740993'), 'large integer literal is not rounded')
  assert.ok(res.formatted.includes('1.0'), 'trailing .0 decimal literal preserved')
  assert.ok(res.formatted.includes('1e5'), 'scientific notation literal preserved')
})

test('JF-U09 preserves line/block comments and trailing commas in jsonc mode', () => {
  const input = '// top comment\n{"a":1,/* inline */"b":[1,2,],}'
  const res = formatJsonContent(input, { kind: 'jsonc' })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.ok(res.formatted.includes('// top comment'))
  assert.ok(res.formatted.includes('/* inline */'))
  assert.ok(res.formatted.includes('2,'))
  assert.ok(res.lineCount >= 6)
})

test('JF-U10 rejects comments and trailing commas in strict json mode with line and column', () => {
  const withComment = '// not allowed\n{"a": 1}'
  const resComment = formatJsonContent(withComment, { kind: 'json' })
  assert.equal(resComment.ok, false)
  if (!resComment.ok) {
    assert.equal(resComment.errorCode, 'syntax-error')
    assert.equal(resComment.errorLine, 1)
    assert.equal(resComment.errorColumn, 1)
  }

  const withTrailingComma = '{\n  "a": 1,\n}'
  const resComma = formatJsonContent(withTrailingComma, { kind: 'json' })
  assert.equal(resComma.ok, false)
  if (!resComma.ok) {
    assert.equal(resComma.errorCode, 'syntax-error')
    assert.equal(resComma.errorLine, 3)
  }
})

test('JF-U11 reports accurate 1-based line and column on invalid JSON for LF and CRLF', () => {
  const lf = '{\n  "a": 1,\n  "b": [1, 2,,]\n}'
  const lfRes = formatJsonContent(lf, { kind: 'json' })
  assert.equal(lfRes.ok, false)
  if (!lfRes.ok) {
    assert.equal(lfRes.errorCode, 'syntax-error')
    assert.equal(lfRes.errorLine, 3)
    assert.equal(lfRes.errorColumn, 14)
    assert.ok(lfRes.errorDetail && lfRes.errorDetail.length > 0)
  }

  const crlf = lf.replace(/\n/g, '\r\n')
  const crlfRes = formatJsonContent(crlf, { kind: 'json' })
  assert.equal(crlfRes.ok, false)
  if (!crlfRes.ok) {
    assert.equal(crlfRes.errorCode, 'syntax-error')
    assert.equal(crlfRes.errorLine, 3)
    assert.equal(crlfRes.errorColumn, 14)
  }

  assert.deepEqual(offsetToLineColumn('a\r\nb\nc', 3), { line: 2, column: 1 })
  assert.deepEqual(offsetToLineColumn('a\r\nb\nc', 5), { line: 3, column: 1 })
})

test('JF-U12 formats valid JSONL records separated by blank lines and reports exact failing record line', () => {
  const input = '{"id":1,"ok":true}\n\n{"id":2,"tags":["x","y"]}\n'
  const res = formatJsonContent(input, { kind: 'jsonl' })
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.changed, true)
    assert.ok(res.formatted.includes('{\n  "id": 1,\n  "ok": true\n}\n\n{\n  "id": 2,'))
    assert.ok(res.formatted.endsWith('\n'))
  }

  const badJsonl = '{"id":1}\n{"id":2, broken}\n{"id":3}'
  const badRes = formatJsonContent(badJsonl, { kind: 'jsonl' })
  assert.equal(badRes.ok, false)
  if (!badRes.ok) {
    assert.equal(badRes.errorCode, 'syntax-error')
    assert.equal(badRes.errorLine, 2)
  }
})

test('JF-U13 preserves CRLF line endings, UTF-8 BOM, and detects already-formatted no-op', () => {
  const crlfMinified = '\uFEFF{"a":1,"b":2}\r\n'
  const res = formatJsonContent(crlfMinified, { kind: 'json' })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.equal(res.eol, '\r\n')
  assert.ok(res.formatted.startsWith('\uFEFF{'))
  assert.ok(res.formatted.includes('\r\n  "a": 1,\r\n'))
  assert.ok(res.formatted.endsWith('\r\n'))

  const secondPass = formatJsonContent(res.formatted, { kind: 'json' })
  assert.equal(secondPass.ok, true)
  if (secondPass.ok) {
    assert.equal(secondPass.changed, false)
    assert.equal(secondPass.formatted, res.formatted)
  }
})

test('JF-U14 rejects empty and whitespace-only content cleanly', () => {
  for (const kind of ['json', 'jsonc', 'jsonl'] as const) {
    const res = formatJsonContent('   \r\n\t  ', { kind })
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.errorCode, 'empty')
    }
  }
})

test('JF-U15 enforces the 10 MB size guard policy without parsing oversized buffers', () => {
  assert.equal(classifyJsonFormatSize(JSON_FORMAT_WORKER_MAX_BYTES), 'ok')
  assert.equal(classifyJsonFormatSize(JSON_FORMAT_WORKER_MAX_BYTES + 1), 'too-large')

  const oversized = formatJsonContent('{"a":1,"b":2}', { kind: 'json', maxBytes: 8 })
  assert.equal(oversized.ok, false)
  if (!oversized.ok) {
    assert.equal(oversized.errorCode, 'too-large')
    assert.equal(oversized.maxBytes, 8)
    assert.equal(oversized.inputBytes, 13)
  }
})

test('JF-U16 measures UTF-8 byte length accurately for ASCII, multibyte symbols, and emoji', () => {
  const samples = [
    '',
    '{"hello":"world"}',
    '{"label":"caf\u00e9-\u20ac-\u2211-\u2713"}',
    '{"emoji":"🚀✨🧪","mix":"na\u00efve-abc123"}'
  ]
  for (const sample of samples) {
    assert.equal(measureUtf8ByteLength(sample), Buffer.byteLength(sample, 'utf-8'))
  }
})

test('JF-U17 builds distinct virtual Monaco paths that preserve relative file suffix for Outline matching', () => {
  const posixRaw = '/Users/dev/project/data/minified.json'
  const posixVirtual = buildFormattedJsonEditorPath(posixRaw)
  assert.ok(posixVirtual && posixVirtual !== posixRaw)
  assert.ok(posixVirtual.endsWith('/data/minified.json'))

  const winRaw = 'C:\\Users\\dev\\project\\data\\minified.json'
  const winVirtual = buildFormattedJsonEditorPath(winRaw)
  assert.ok(winVirtual && winVirtual !== winRaw)
  assert.ok(winVirtual.endsWith('/data/minified.json'))

  assert.equal(buildFormattedJsonEditorPath(undefined), undefined)
})

test('JF-U18 matches Shift+Alt+F and macOS Option+Shift+F without colliding with Global Search', () => {
  // Windows / Linux Shift+Alt+F
  assert.equal(isJsonFormatShortcut({ key: 'F', code: 'KeyF', shiftKey: true, altKey: true }), true)
  // macOS Option+Shift+F produces composed character 'Ï' for event.key
  assert.equal(isJsonFormatShortcut({ key: 'Ï', code: 'KeyF', shiftKey: true, altKey: true }), true)
  // Fallback when only key is available
  assert.equal(isJsonFormatShortcut({ key: 'f', shiftKey: true, altKey: true }), true)
  // Must NOT match Global Search (Cmd/Ctrl+Shift+F) or bare F
  assert.equal(isJsonFormatShortcut({ key: 'F', code: 'KeyF', shiftKey: true, metaKey: true }), false)
  assert.equal(isJsonFormatShortcut({ key: 'F', code: 'KeyF', shiftKey: true, ctrlKey: true }), false)
  assert.equal(isJsonFormatShortcut({ key: 'F', code: 'KeyF', shiftKey: true, altKey: true, metaKey: true }), false)
  assert.equal(isJsonFormatShortcut({ key: 'f', code: 'KeyF' }), false)
})

test('JF-U19 validates all committed on-disk JSON format fixtures end-to-end', () => {
  const fixtureDir = resolve(process.cwd(), 'test/autotest/fixtures/project-editor-json-format')

  const minified = readFileSync(resolve(fixtureDir, 'minified.json'), 'utf-8')
  assert.equal(detectMinifiedJson(minified, 'json').isMinified, true)
  const minRes = formatJsonContent(minified, { kind: 'json' })
  assert.equal(minRes.ok, true)
  if (minRes.ok) {
    assert.ok(minRes.lineCount > 20)
    assert.ok(minRes.formatted.includes('9007199254740993'))
    assert.ok(minRes.formatted.includes('1.0'))
    assert.ok(minRes.formatted.includes('cafe-naive-resume'))
  }

  const formatted = readFileSync(resolve(fixtureDir, 'formatted.json'), 'utf-8')
  assert.equal(detectMinifiedJson(formatted, 'json').isMinified, false)
  const fmtRes = formatJsonContent(formatted, { kind: 'json' })
  assert.equal(fmtRes.ok, true)
  if (fmtRes.ok) {
    assert.equal(fmtRes.changed, false)
  }

  const jsonc = readFileSync(resolve(fixtureDir, 'config.jsonc'), 'utf-8')
  assert.equal(detectMinifiedJson(jsonc, 'jsonc').isMinified, true)
  const jsoncRes = formatJsonContent(jsonc, { kind: 'jsonc' })
  assert.equal(jsoncRes.ok, true)
  if (jsoncRes.ok) {
    assert.ok(jsoncRes.formatted.includes('// Project workbench JSONC configuration fixture'))
    assert.ok(jsoncRes.formatted.includes('/* preserve block comment */'))
  }

  const jsonl = readFileSync(resolve(fixtureDir, 'records.jsonl'), 'utf-8')
  assert.equal(detectMinifiedJson(jsonl, 'jsonl').isMinified, true)
  const jsonlRes = formatJsonContent(jsonl, { kind: 'jsonl' })
  assert.equal(jsonlRes.ok, true)
  if (jsonlRes.ok) {
    assert.ok(jsonlRes.lineCount > 25)
  }

  const invalid = readFileSync(resolve(fixtureDir, 'invalid.json'), 'utf-8')
  const invalidRes = formatJsonContent(invalid, { kind: 'json' })
  assert.equal(invalidRes.ok, false)
  if (!invalidRes.ok) {
    assert.equal(invalidRes.errorCode, 'syntax-error')
    assert.equal(invalidRes.errorLine, 3)
  }

  const largeMinified = readFileSync(resolve(fixtureDir, 'large-minified.json'), 'utf-8')
  assert.ok(Buffer.byteLength(largeMinified, 'utf-8') > 2 * 1024 * 1024)
  assert.equal(detectMinifiedJson(largeMinified, 'json').isMinified, true)
  const t0 = performance.now()
  const largeRes = formatJsonContent(largeMinified, { kind: 'json' })
  const elapsedMs = performance.now() - t0
  assert.equal(largeRes.ok, true)
  if (largeRes.ok) {
    assert.ok(largeRes.lineCount > 100_000)
    // Linear O(N + E) applier must stay far below the 5s worker timeout budget
    assert.ok(elapsedMs < 2000, `expected <2000ms for 2.2MB minified JSON, got ${elapsedMs.toFixed(1)}ms`)
  }
})

test('JF-U20 applyEditsLinear handles empty, unsorted, same-offset, insert, replace, and delete edits', () => {
  assert.equal(applyEditsLinear('abcdef', []), 'abcdef')
  assert.equal(
    applyEditsLinear('abcdef', [
      { offset: 4, length: 1, content: 'E' },
      { offset: 1, length: 2, content: 'BC' }
    ]),
    'aBCdEf'
  )
  assert.equal(
    applyEditsLinear('{"a":1}', [
      { offset: 1, length: 0, content: '\n' },
      { offset: 1, length: 0, content: '  ' },
      { offset: 5, length: 0, content: ' ' }
    ]),
    '{\n  "a": 1}'
  )
  assert.equal(
    applyEditsLinear('a   b', [{ offset: 1, length: 3, content: '' }]),
    'ab'
  )
})

test('JF-U21 decideJsonFormatToggleAction cancels in-flight formatting back to raw view', () => {
  assert.equal(decideJsonFormatToggleAction(false, false), 'enter')
  assert.equal(decideJsonFormatToggleAction(true, false), 'exit')
  assert.equal(decideJsonFormatToggleAction(false, true), 'exit')
  assert.equal(decideJsonFormatToggleAction(true, true), 'exit')
})
