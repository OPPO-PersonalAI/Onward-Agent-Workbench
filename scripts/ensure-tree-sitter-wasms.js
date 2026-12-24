#!/usr/bin/env node
/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

// Stages ONLY the required Tree-sitter WebAssembly artifacts (`tree-sitter.wasm`
// plus the Phase 1 language grammars) into `out/tree-sitter/` so electron-builder
// ships them offline under `<resourcesPath>/tree-sitter/` without bundling ~40
// unused grammars from `tree-sitter-wasms` into `app.asar`.

const { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')

const CORE_WASM_NAME = 'tree-sitter.wasm'
const PHASE1_GRAMMAR_LANGS = [
  'cpp',
  'c',
  'python',
  'rust',
  'go',
  'java',
  'bash'
]

// Integrity floor for staged WASM binaries (smallest grammar `go` is ~235 KB,
// core runtime `tree-sitter.wasm` is ~205 KB).
const MIN_WASM_BYTES = 100 * 1024

function getRequiredWasmFiles() {
  return [
    CORE_WASM_NAME,
    ...PHASE1_GRAMMAR_LANGS.map((lang) => `tree-sitter-${lang}.wasm`)
  ]
}

function resolveSourceWasmPath(filename) {
  if (filename === CORE_WASM_NAME) {
    return require.resolve('web-tree-sitter/tree-sitter.wasm')
  }
  return require.resolve(`tree-sitter-wasms/out/${filename}`)
}

function stageTreeSitterWasms(options = {}) {
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : resolve(__dirname, '..')
  const targetDir = options.targetDir
    ? resolve(options.targetDir)
    : join(repoRoot, 'out', 'tree-sitter')

  mkdirSync(targetDir, { recursive: true })

  const required = getRequiredWasmFiles()
  const requiredSet = new Set(required)

  // Remove any stale or extraneous files so ONLY the required WASM set ships.
  for (const entry of readdirSync(targetDir)) {
    if (!requiredSet.has(entry)) {
      rmSync(join(targetDir, entry), { recursive: true, force: true })
    }
  }

  let totalBytes = 0
  const staged = []
  for (const filename of required) {
    const srcPath = resolveSourceWasmPath(filename)
    if (!existsSync(srcPath)) {
      throw new Error(`Missing source Tree-sitter WASM artifact: ${srcPath}`)
    }
    const srcStat = statSync(srcPath)
    if (!Number.isFinite(srcStat.size) || srcStat.size < MIN_WASM_BYTES) {
      throw new Error(
        `Source Tree-sitter WASM artifact looks truncated (${srcStat.size} bytes < ${MIN_WASM_BYTES}): ${srcPath}`
      )
    }

    const dstPath = join(targetDir, filename)
    const needsCopy =
      !existsSync(dstPath) ||
      statSync(dstPath).size !== srcStat.size ||
      statSync(dstPath).mtimeMs < srcStat.mtimeMs
    if (needsCopy) {
      copyFileSync(srcPath, dstPath)
    }

    const dstStat = statSync(dstPath)
    if (dstStat.size < MIN_WASM_BYTES) {
      throw new Error(`Staged Tree-sitter WASM artifact failed size check: ${dstPath} (${dstStat.size} bytes)`)
    }
    totalBytes += dstStat.size
    staged.push({ filename, sizeBytes: dstStat.size, path: dstPath })
  }

  return { targetDir, staged, totalBytes }
}

if (require.main === module) {
  try {
    const result = stageTreeSitterWasms()
    const mb = (result.totalBytes / (1024 * 1024)).toFixed(2)
    console.log(
      `[tree-sitter] Staged ${result.staged.length} WASM files (${mb} MB) into ${result.targetDir}`
    )
  } catch (error) {
    console.error('[tree-sitter] Failed to stage WASM grammars:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

module.exports = {
  CORE_WASM_NAME,
  PHASE1_GRAMMAR_LANGS,
  MIN_WASM_BYTES,
  getRequiredWasmFiles,
  stageTreeSitterWasms
}
