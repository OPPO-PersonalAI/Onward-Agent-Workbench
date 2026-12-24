/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Integrity and decoupling lock for Onward's independently hosted Windows
 * ConPTY runtime (`vendor/conpty/manifest.json` -> `conpty.dll` +
 * `OpenConsole.exe`).
 *
 * Runs on Windows, macOS, and Linux in plain Node without launching Electron:
 *   - Validates manifest schema and exact equality with `terminal-platform-profile.ts`
 *   - Verifies byte length, SHA-256 digest, and PE COFF machine arch for every
 *     vendored x64 and arm64 artifact on disk
 *   - Verifies tamper / truncation / wrong-arch rejection
 *   - Verifies idempotent staging + `runtime-manifest.json` parsing + stale cleanup
 *   - Verifies `ensure-node-pty-native.js` and `package.json` stay decoupled from
 *     `node-pty/third_party/conpty/`
 *
 * Usage: node --experimental-strip-types --test test/unittest/windows-conpty-runtime-lock.test.mts
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER,
  BUNDLED_CONPTY_VERSION
} from '../../electron/shared/terminal-platform-profile.ts'
import { readWindowsConptyStagedRuntimeInfo } from '../../electron/main/windows-conpty-runtime-info.ts'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const VENDOR_CONPTY_ROOT = join(REPO_ROOT, 'vendor', 'conpty')
const MANIFEST_PATH = join(VENDOR_CONPTY_ROOT, 'manifest.json')

const require = createRequire(import.meta.url)
const conptyRuntime = require(join(REPO_ROOT, 'scripts', 'ensure-windows-conpty-runtime.js')) as {
  SUPPORTED_CONPTY_ARCHES: string[]
  REQUIRED_CONPTY_BINARIES: string[]
  RUNTIME_MANIFEST_FILENAME: string
  loadConptyManifest: (manifestPath: string) => {
    schemaVersion: number
    managedBy: string
    version: string
    effectiveWindowsBuildNumber: number
    licenseFile: string
    artifacts: Record<string, Record<string, { path: string; sizeBytes: number; sha256: string }>>
  }
  verifyConptyArtifact: (input: {
    bytes: Buffer
    expectedSha256: string
    expectedSizeBytes: number
    expectedArch: string
    filename: string
  }) => { ok: boolean; reason: string; actualSizeBytes: number; actualSha256: string }
  stageWindowsConptyRuntime: (options: {
    repoRoot?: string
    vendorRoot?: string
    targetDir: string
    arch: string
  }) => {
    version: string
    arch: string
    effectiveWindowsBuildNumber: number
    targetDir: string
    runtimeManifestPath: string
    files: Record<string, { sizeBytes: number; sha256: string }>
  }
}

test('WCR-U01: vendor/conpty/manifest.json matches terminal-platform-profile.ts constants', () => {
  const manifest = conptyRuntime.loadConptyManifest(MANIFEST_PATH)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.managedBy, 'onward')
  assert.equal(manifest.version, BUNDLED_CONPTY_VERSION)
  assert.equal(manifest.effectiveWindowsBuildNumber, BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER)
  assert.ok(
    existsSync(join(VENDOR_CONPTY_ROOT, manifest.licenseFile)),
    `Missing OpenConsole/ConPTY license file: ${manifest.licenseFile}`
  )
})

test('WCR-U02: every vendored x64 and arm64 ConPTY binary passes size, SHA-256, and PE arch checks', () => {
  const manifest = conptyRuntime.loadConptyManifest(MANIFEST_PATH)
  for (const arch of conptyRuntime.SUPPORTED_CONPTY_ARCHES) {
    for (const filename of conptyRuntime.REQUIRED_CONPTY_BINARIES) {
      const spec = manifest.artifacts[arch][filename]
      const fullPath = join(VENDOR_CONPTY_ROOT, spec.path)
      assert.ok(existsSync(fullPath), `Missing vendored binary: ${fullPath}`)
      const bytes = readFileSync(fullPath)
      const verdict = conptyRuntime.verifyConptyArtifact({
        bytes,
        expectedSha256: spec.sha256,
        expectedSizeBytes: spec.sizeBytes,
        expectedArch: arch,
        filename
      })
      assert.equal(verdict.ok, true, `Failed verification for ${arch}/${filename}: ${verdict.reason}`)
    }
  }
})

test('WCR-U03: verifyConptyArtifact rejects tampered bytes, truncated files, and wrong PE architectures', () => {
  const manifest = conptyRuntime.loadConptyManifest(MANIFEST_PATH)
  const x64Spec = manifest.artifacts.x64['conpty.dll']
  const x64Bytes = readFileSync(join(VENDOR_CONPTY_ROOT, x64Spec.path))

  // 1. Truncated buffer
  const truncated = conptyRuntime.verifyConptyArtifact({
    bytes: x64Bytes.subarray(0, x64Bytes.length - 16),
    expectedSha256: x64Spec.sha256,
    expectedSizeBytes: x64Spec.sizeBytes,
    expectedArch: 'x64',
    filename: 'conpty.dll'
  })
  assert.equal(truncated.ok, false)
  assert.match(truncated.reason, /^size-mismatch:/)

  // 2. Single-bit tamper (same length, wrong SHA-256)
  const tamperedBuf = Buffer.from(x64Bytes)
  tamperedBuf[tamperedBuf.length - 1] ^= 0x01
  const tampered = conptyRuntime.verifyConptyArtifact({
    bytes: tamperedBuf,
    expectedSha256: x64Spec.sha256,
    expectedSizeBytes: x64Spec.sizeBytes,
    expectedArch: 'x64',
    filename: 'conpty.dll'
  })
  assert.equal(tampered.ok, false)
  assert.match(tampered.reason, /^sha256-mismatch:/)

  // 3. Wrong PE machine arch (valid x64 binary checked against arm64)
  const wrongArch = conptyRuntime.verifyConptyArtifact({
    bytes: x64Bytes,
    expectedSha256: x64Spec.sha256,
    expectedSizeBytes: x64Spec.sizeBytes,
    expectedArch: 'arm64',
    filename: 'conpty.dll'
  })
  assert.equal(wrongArch.ok, false)
  assert.match(wrongArch.reason, /^arch-mismatch:/)
})

test('WCR-U04: stageWindowsConptyRuntime stages verified binaries, cleans stale files, and writes runtime-manifest.json', () => {
  const scratchDir = mkdtempSync(join(tmpdir(), 'onward-conpty-stage-'))
  try {
    const staleFile = join(scratchDir, 'stale-old-conhost.dll')
    writeFileSync(staleFile, 'stale', 'utf8')

    const staged1 = conptyRuntime.stageWindowsConptyRuntime({
      repoRoot: REPO_ROOT,
      targetDir: scratchDir,
      arch: 'x64'
    })
    assert.equal(staged1.version, BUNDLED_CONPTY_VERSION)
    assert.equal(staged1.arch, 'x64')
    assert.equal(staged1.effectiveWindowsBuildNumber, BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER)
    assert.equal(existsSync(staleFile), false, 'stale extraneous file must be purged during staging')
    assert.equal(
      existsSync(join(scratchDir, 'LICENSE-Microsoft-Terminal.txt')),
      true,
      'Microsoft Terminal MIT license must be staged alongside conpty.dll and OpenConsole.exe'
    )

    const info = readWindowsConptyStagedRuntimeInfo(scratchDir)
    assert.deepEqual(info, {
      managedBy: 'onward',
      version: BUNDLED_CONPTY_VERSION,
      arch: 'x64',
      effectiveWindowsBuildNumber: BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER,
      runtimeDir: scratchDir,
      binariesPresent: true
    })

    // Idempotent second run succeeds cleanly
    const staged2 = conptyRuntime.stageWindowsConptyRuntime({
      repoRoot: REPO_ROOT,
      targetDir: scratchDir,
      arch: 'x64'
    })
    assert.equal(staged2.version, BUNDLED_CONPTY_VERSION)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('WCR-U05: ensure-node-pty-native.js and package.json stay decoupled from node-pty/third_party/conpty', () => {
  const ensureNativeSrc = readFileSync(join(REPO_ROOT, 'scripts', 'ensure-node-pty-native.js'), 'utf8')
  assert.match(ensureNativeSrc, /ensure-windows-conpty-runtime/)
  assert.match(ensureNativeSrc, /stageWindowsConptyRuntime\(/)
  assert.doesNotMatch(
    ensureNativeSrc,
    /join\(moduleRoot,\s*['"]third_party['"],\s*['"]conpty['"]\)/,
    'ensure-node-pty-native.js must source ConPTY binaries from vendor/conpty, not node-pty/third_party/conpty'
  )

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const files: string[] = pkg.build?.files ?? []
  assert.ok(
    files.includes('!node_modules/node-pty/third_party/conpty/**'),
    'package.json build.files must exclude redundant node-pty/third_party/conpty binaries'
  )
  assert.ok(
    files.includes('!node_modules/node-pty/prebuilds/win32-*/conpty/**'),
    'package.json build.files must exclude redundant node-pty/prebuilds/win32-*/conpty binaries'
  )
  const extraResources: Array<{ from?: string }> = pkg.build?.extraResources ?? []
  assert.ok(
    !extraResources.some((r) => typeof r.from === 'string' && r.from.includes('vendor/conpty')),
    'vendor/conpty must not be added to cross-platform extraResources (keep macOS/Linux bundles clean)'
  )
})
