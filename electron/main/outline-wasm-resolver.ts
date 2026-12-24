/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import type { TreeSitterOutlineLanguage } from '../shared/outline-tree-sitter-walker'

const CORE_WASM_FILENAME = 'tree-sitter.wasm'

export interface TreeSitterWasmResolveOptions {
  resourcesPath?: string | null
  baseDir?: string | null
  cwd?: string | null
}

function candidateWasmDirs(options?: TreeSitterWasmResolveOptions): string[] {
  const dirs: string[] = []
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : null)
  if (resourcesPath) {
    // Packaged Electron builds via package.json extraResources `{ from: "out/tree-sitter", to: "tree-sitter" }`
    dirs.push(join(resourcesPath, 'tree-sitter'))
    // Defensive fallback if nested under `resources/tree-sitter`
    dirs.push(join(resourcesPath, 'resources', 'tree-sitter'))
  }

  const baseDir = options?.baseDir ?? (typeof __dirname === 'string' ? __dirname : null)
  if (baseDir) {
    // Built electron-vite worker runs from `out/main` -> sibling `out/tree-sitter`
    dirs.push(resolve(baseDir, '..', 'tree-sitter'))
    dirs.push(resolve(baseDir, '..', '..', 'out', 'tree-sitter'))
  }

  const cwd = options?.cwd ?? process.cwd()
  if (cwd) {
    dirs.push(resolve(cwd, 'out', 'tree-sitter'))
  }

  return dirs
}

function tryNodeModulesResolve(specifier: string): string | null {
  try {
    const req = createRequire(typeof __filename === 'string' ? __filename : resolve(process.cwd(), 'package.json'))
    const resolved = req.resolve(specifier)
    return existsSync(resolved) ? resolved : null
  } catch {
    return null
  }
}

export function resolveTreeSitterCoreWasmPath(options?: TreeSitterWasmResolveOptions): string {
  for (const dir of candidateWasmDirs(options)) {
    const candidate = join(dir, CORE_WASM_FILENAME)
    if (existsSync(candidate)) return candidate
  }

  const fromNodeModules = tryNodeModulesResolve('web-tree-sitter/tree-sitter.wasm')
  if (fromNodeModules) return fromNodeModules

  throw new Error(`Unable to locate ${CORE_WASM_FILENAME} in packaged resources or node_modules`)
}

export function resolveTreeSitterGrammarWasmPath(
  language: TreeSitterOutlineLanguage,
  options?: TreeSitterWasmResolveOptions
): string {
  const filename = `tree-sitter-${language}.wasm`
  for (const dir of candidateWasmDirs(options)) {
    const candidate = join(dir, filename)
    if (existsSync(candidate)) return candidate
  }

  const fromNodeModules = tryNodeModulesResolve(`tree-sitter-wasms/out/${filename}`)
  if (fromNodeModules) return fromNodeModules

  throw new Error(`Unable to locate ${filename} in packaged resources or node_modules`)
}
