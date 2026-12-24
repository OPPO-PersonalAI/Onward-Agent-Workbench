/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export interface WindowsConptyStagedRuntimeInfo {
  managedBy: string | null
  version: string | null
  arch: string | null
  effectiveWindowsBuildNumber: number | null
  runtimeDir: string | null
  binariesPresent: boolean
}

let cachedRuntimeInfo: WindowsConptyStagedRuntimeInfo | null = null

/**
 * Pure reader for a staged ConPTY directory (`conpty.dll`, `OpenConsole.exe`,
 * and `runtime-manifest.json`). Safe to unit-test on any platform.
 */
export function readWindowsConptyStagedRuntimeInfo(
  runtimeDir: string
): WindowsConptyStagedRuntimeInfo {
  const manifestPath = join(runtimeDir, 'runtime-manifest.json')
  const binariesPresent =
    existsSync(join(runtimeDir, 'conpty.dll')) &&
    existsSync(join(runtimeDir, 'OpenConsole.exe'))

  if (!existsSync(manifestPath)) {
    return {
      managedBy: null,
      version: null,
      arch: null,
      effectiveWindowsBuildNumber: null,
      runtimeDir,
      binariesPresent
    }
  }

  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    return {
      managedBy: typeof parsed.managedBy === 'string' ? parsed.managedBy : null,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      arch: typeof parsed.arch === 'string' ? parsed.arch : null,
      effectiveWindowsBuildNumber:
        typeof parsed.effectiveWindowsBuildNumber === 'number' &&
        Number.isInteger(parsed.effectiveWindowsBuildNumber)
          ? parsed.effectiveWindowsBuildNumber
          : null,
      runtimeDir,
      binariesPresent
    }
  } catch {
    return {
      managedBy: null,
      version: null,
      arch: null,
      effectiveWindowsBuildNumber: null,
      runtimeDir,
      binariesPresent
    }
  }
}

/**
 * Locate and inspect the active Onward-managed ConPTY runtime directory next to
 * `node-pty`'s `build/Release/conpty.node` (handling both dev and packaged
 * `app.asar.unpacked` layouts). Cached after first probe.
 */
export function getActiveWindowsConptyRuntimeInfo(): WindowsConptyStagedRuntimeInfo {
  if (cachedRuntimeInfo) return cachedRuntimeInfo

  if (process.platform !== 'win32') {
    cachedRuntimeInfo = {
      managedBy: null,
      version: null,
      arch: null,
      effectiveWindowsBuildNumber: null,
      runtimeDir: null,
      binariesPresent: false
    }
    return cachedRuntimeInfo
  }

  const candidateDirs: string[] = []
  try {
    const req = createRequire(
      typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json')
    )
    const pkgPath = req.resolve('node-pty/package.json')
    const moduleDir = dirname(pkgPath)
    // Inside Electron ASAR builds, `require.resolve` may point inside `app.asar`;
    // native modules and sibling `conpty/` live in `app.asar.unpacked`.
    const unpackedModuleDir = moduleDir.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1')
    if (unpackedModuleDir !== moduleDir) {
      candidateDirs.push(join(unpackedModuleDir, 'build', 'Release', 'conpty'))
    }
    candidateDirs.push(join(moduleDir, 'build', 'Release', 'conpty'))
  } catch {
    // Fall through to resourcesPath lookup below.
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidateDirs.push(
      join(resourcesPath, 'app.asar.unpacked', 'node_modules', 'node-pty', 'build', 'Release', 'conpty')
    )
  }

  for (const dir of candidateDirs) {
    if (existsSync(join(dir, 'runtime-manifest.json')) || existsSync(join(dir, 'conpty.dll'))) {
      cachedRuntimeInfo = readWindowsConptyStagedRuntimeInfo(dir)
      return cachedRuntimeInfo
    }
  }

  cachedRuntimeInfo = {
    managedBy: null,
    version: null,
    arch: null,
    effectiveWindowsBuildNumber: null,
    runtimeDir: candidateDirs[0] ?? null,
    binariesPresent: false
  }
  return cachedRuntimeInfo
}
