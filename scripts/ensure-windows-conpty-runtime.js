#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 OPPO
// SPDX-License-Identifier: Apache-2.0

// Staging and cryptographic integrity gate for Onward's independently hosted
// Windows ConPTY runtime (`vendor/conpty/manifest.json` -> `conpty.dll` +
// `OpenConsole.exe`).
//
// Decouples Onward from `node-pty/third_party/conpty/`: every Windows build
// stages exclusively from `vendor/conpty/` after verifying exact byte size,
// lowercase SHA-256 digest, and PE COFF machine architecture, then writes
// `runtime-manifest.json` alongside the staged binaries for runtime
// diagnostics (`pty-manager.ts` and `diagnostic-bundle.ts`).

const { createHash } = require('node:crypto')
const {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} = require('node:fs')
const { basename, dirname, join, normalize, resolve } = require('node:path')
const { matchesArchitecture } = require('./ensure-windows-process-tree')

const SUPPORTED_CONPTY_ARCHES = ['x64', 'arm64']
const REQUIRED_CONPTY_BINARIES = ['conpty.dll', 'OpenConsole.exe']
const RUNTIME_MANIFEST_FILENAME = 'runtime-manifest.json'
const MIN_EFFECTIVE_BUILD_NUMBER = 21376
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

function computeSha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function isSafeRelativeAssetPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[a-zA-Z]:/.test(relPath)) return false
  const normalized = normalize(relPath).replace(/\\/g, '/')
  return !normalized.startsWith('../') && normalized !== '..' && !normalized.includes('/../')
}

/**
 * Load and strictly validate `vendor/conpty/manifest.json`.
 * Pure filesystem read; safe to unit-test on all platforms (Windows/macOS/Linux).
 */
function loadConptyManifest(manifestPath) {
  const raw = readFileSync(manifestPath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid ConPTY manifest object: ${manifestPath}`)
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported ConPTY manifest schemaVersion: ${String(parsed.schemaVersion)}`)
  }
  if (parsed.managedBy !== 'onward') {
    throw new Error(`ConPTY manifest must declare managedBy="onward", got: ${String(parsed.managedBy)}`)
  }
  if (typeof parsed.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(parsed.version.trim())) {
    throw new Error(`Invalid ConPTY manifest version: ${String(parsed.version)}`)
  }
  if (
    typeof parsed.effectiveWindowsBuildNumber !== 'number' ||
    !Number.isInteger(parsed.effectiveWindowsBuildNumber) ||
    parsed.effectiveWindowsBuildNumber < MIN_EFFECTIVE_BUILD_NUMBER
  ) {
    throw new Error(
      `Invalid effectiveWindowsBuildNumber (${String(parsed.effectiveWindowsBuildNumber)}); expected integer >= ${MIN_EFFECTIVE_BUILD_NUMBER}`
    )
  }
  if (!parsed.artifacts || typeof parsed.artifacts !== 'object') {
    throw new Error('ConPTY manifest is missing artifacts map')
  }
  if (parsed.licenseFile !== undefined && !isSafeRelativeAssetPath(parsed.licenseFile)) {
    throw new Error(`Invalid relative licenseFile path: ${String(parsed.licenseFile)}`)
  }

  for (const arch of SUPPORTED_CONPTY_ARCHES) {
    const archMap = parsed.artifacts[arch]
    if (!archMap || typeof archMap !== 'object') {
      throw new Error(`ConPTY manifest missing artifacts.${arch}`)
    }
    for (const filename of REQUIRED_CONPTY_BINARIES) {
      const entry = archMap[filename]
      if (!entry || typeof entry !== 'object') {
        throw new Error(`ConPTY manifest missing artifacts.${arch}["${filename}"]`)
      }
      if (!isSafeRelativeAssetPath(entry.path)) {
        throw new Error(`Invalid relative artifact path for ${arch}/${filename}: ${String(entry.path)}`)
      }
      if (typeof entry.sizeBytes !== 'number' || !Number.isInteger(entry.sizeBytes) || entry.sizeBytes <= 0) {
        throw new Error(`Invalid sizeBytes for ${arch}/${filename}: ${String(entry.sizeBytes)}`)
      }
      if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
        throw new Error(`Invalid lowercase sha256 for ${arch}/${filename}: ${String(entry.sha256)}`)
      }
    }
  }

  return parsed
}

/**
 * Pure integrity check for a single vendored ConPTY PE binary.
 * Verifies byte length, SHA-256 digest, and PE COFF machine architecture.
 */
function verifyConptyArtifact({ bytes, expectedSha256, expectedSizeBytes, expectedArch, filename }) {
  if (!Buffer.isBuffer(bytes)) {
    return { ok: false, reason: 'invalid-buffer', actualSizeBytes: 0, actualSha256: '' }
  }
  const actualSizeBytes = bytes.length
  const actualSha256 = computeSha256Hex(bytes)

  if (actualSizeBytes !== expectedSizeBytes) {
    return {
      ok: false,
      reason: `size-mismatch:${filename}:expected=${expectedSizeBytes}:actual=${actualSizeBytes}`,
      actualSizeBytes,
      actualSha256
    }
  }
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      reason: `sha256-mismatch:${filename}:expected=${expectedSha256}:actual=${actualSha256}`,
      actualSizeBytes,
      actualSha256
    }
  }
  if (!matchesArchitecture(bytes, expectedArch)) {
    return {
      ok: false,
      reason: `arch-mismatch:${filename}:expected=${expectedArch}`,
      actualSizeBytes,
      actualSha256
    }
  }
  return { ok: true, reason: 'ok', actualSizeBytes, actualSha256 }
}

/**
 * Verify and stage Onward's version-locked ConPTY runtime (`conpty.dll`,
 * `OpenConsole.exe`, and `runtime-manifest.json`) into `targetDir`.
 */
function stageWindowsConptyRuntime(options = {}) {
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : resolve(__dirname, '..')
  const arch = options.arch || process.env.npm_config_arch || process.arch
  if (!SUPPORTED_CONPTY_ARCHES.includes(arch)) {
    throw new Error(`Unsupported ConPTY target architecture: ${arch}`)
  }

  const vendorRoot = options.vendorRoot
    ? resolve(options.vendorRoot)
    : join(repoRoot, 'vendor', 'conpty')
  const manifestPath = join(vendorRoot, 'manifest.json')
  const manifest = loadConptyManifest(manifestPath)

  let targetDir = options.targetDir ? resolve(options.targetDir) : null
  if (!targetDir) {
    const moduleRoot = dirname(require.resolve('node-pty/package.json', { paths: [repoRoot] }))
    targetDir = join(moduleRoot, 'build', 'Release', 'conpty')
  }

  mkdirSync(targetDir, { recursive: true })

  const licenseFilename = typeof manifest.licenseFile === 'string' ? basename(manifest.licenseFile) : null
  const allowedNames = new Set([
    ...REQUIRED_CONPTY_BINARIES,
    RUNTIME_MANIFEST_FILENAME,
    ...(licenseFilename ? [licenseFilename] : [])
  ])
  for (const entry of readdirSync(targetDir)) {
    if (!allowedNames.has(entry)) {
      rmSync(join(targetDir, entry), { recursive: true, force: true })
    }
  }

  const archArtifacts = manifest.artifacts[arch]
  const stagedFiles = {}

  for (const filename of REQUIRED_CONPTY_BINARIES) {
    const spec = archArtifacts[filename]
    const sourcePath = join(vendorRoot, spec.path)
    if (!existsSync(sourcePath)) {
      throw new Error(`Missing Onward vendored ConPTY artifact: ${sourcePath}`)
    }
    const sourceBytes = readFileSync(sourcePath)
    const verdict = verifyConptyArtifact({
      bytes: sourceBytes,
      expectedSha256: spec.sha256,
      expectedSizeBytes: spec.sizeBytes,
      expectedArch: arch,
      filename
    })
    if (!verdict.ok) {
      throw new Error(`ConPTY source artifact verification failed (${verdict.reason}): ${sourcePath}`)
    }

    const destPath = join(targetDir, filename)
    let needsCopy = true
    if (existsSync(destPath)) {
      try {
        const destStat = statSync(destPath)
        if (destStat.size === spec.sizeBytes) {
          const destBytes = readFileSync(destPath)
          if (computeSha256Hex(destBytes) === spec.sha256) {
            needsCopy = false
          }
        }
      } catch {
        needsCopy = true
      }
    }

    if (needsCopy) {
      // Unlink first so we never write through a pnpm hard link into another store entry.
      if (existsSync(destPath)) {
        rmSync(destPath, { force: true })
      }
      copyFileSync(sourcePath, destPath)
    }

    const stagedBytes = readFileSync(destPath)
    const stagedVerdict = verifyConptyArtifact({
      bytes: stagedBytes,
      expectedSha256: spec.sha256,
      expectedSizeBytes: spec.sizeBytes,
      expectedArch: arch,
      filename
    })
    if (!stagedVerdict.ok) {
      throw new Error(`Staged ConPTY artifact verification failed (${stagedVerdict.reason}): ${destPath}`)
    }

    stagedFiles[filename] = {
      sizeBytes: spec.sizeBytes,
      sha256: spec.sha256
    }
  }

  let stagedLicensePath = null
  if (typeof manifest.licenseFile === 'string' && licenseFilename) {
    const licenseSourcePath = join(vendorRoot, manifest.licenseFile)
    if (!existsSync(licenseSourcePath)) {
      throw new Error(`Missing Onward vendored ConPTY license file: ${licenseSourcePath}`)
    }
    stagedLicensePath = join(targetDir, licenseFilename)
    if (existsSync(stagedLicensePath)) {
      rmSync(stagedLicensePath, { force: true })
    }
    copyFileSync(licenseSourcePath, stagedLicensePath)
  }

  const runtimeManifest = {
    schemaVersion: manifest.schemaVersion,
    managedBy: manifest.managedBy,
    version: manifest.version,
    arch,
    effectiveWindowsBuildNumber: manifest.effectiveWindowsBuildNumber,
    ...(licenseFilename ? { licenseFile: licenseFilename } : {}),
    files: stagedFiles
  }
  const runtimeManifestPath = join(targetDir, RUNTIME_MANIFEST_FILENAME)
  writeFileSync(runtimeManifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`, 'utf8')

  return {
    version: manifest.version,
    arch,
    effectiveWindowsBuildNumber: manifest.effectiveWindowsBuildNumber,
    targetDir,
    runtimeManifestPath,
    licensePath: stagedLicensePath,
    files: stagedFiles
  }
}

module.exports = {
  SUPPORTED_CONPTY_ARCHES,
  REQUIRED_CONPTY_BINARIES,
  RUNTIME_MANIFEST_FILENAME,
  MIN_EFFECTIVE_BUILD_NUMBER,
  computeSha256Hex,
  loadConptyManifest,
  verifyConptyArtifact,
  stageWindowsConptyRuntime
}

if (require.main === module) {
  if (process.platform !== 'win32') {
    process.exit(0)
  }
  try {
    const result = stageWindowsConptyRuntime()
    console.log(
      `[conpty-runtime] Staged Onward-managed ConPTY ${result.version} (win32-${result.arch}, sha256 verified) -> ${result.targetDir}`
    )
  } catch (error) {
    console.error('[conpty-runtime] Staging failed:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
