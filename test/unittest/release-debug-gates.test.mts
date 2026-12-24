/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/release-debug-gates.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canEnableProfileAutomation,
  canLoadRendererUrlFromEnv,
  canOverrideUpdateBaseUrl,
  canServeHttpDebugRoutes,
  canUseAutotestOnlyDebugIpc,
  canUseGeneralDebugIpc,
  canUseGitDiffDebugStatsIpc,
  canUsePerfTraceControlIpc,
  resolveTraceRotationStressMb,
  shouldEnableBrowserWindowDevTools,
  shouldExposeRendererDebugGlobal,
  shouldInjectHtmlPreviewAutotestCommands
} from '../../electron/shared/release-debug-gates.ts'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

test('RDG-U-01: ELECTRON_RENDERER_URL and devTools gates lock down packaged builds', () => {
  assert.equal(canLoadRendererUrlFromEnv(false, 'http://localhost:5173'), true)
  assert.equal(canLoadRendererUrlFromEnv(false, '   '), false)
  assert.equal(canLoadRendererUrlFromEnv(true, 'http://evil.example'), false)
  assert.equal(canLoadRendererUrlFromEnv(true, 'http://localhost:5173'), false)

  assert.equal(shouldEnableBrowserWindowDevTools(false, {}), true)
  assert.equal(shouldEnableBrowserWindowDevTools(true, {}), false)
  assert.equal(shouldEnableBrowserWindowDevTools(true, { ONWARD_DEBUG: '1' }), true)
})

test('RDG-U-02: prod build channel blocks HTTP debug routes, update URL override, and profile automation', () => {
  assert.equal(canServeHttpDebugRoutes('dev', { ONWARD_DEBUG: '1' }), true)
  assert.equal(canServeHttpDebugRoutes('dev', {}), false)
  assert.equal(canServeHttpDebugRoutes('prod', { ONWARD_DEBUG: '1' }), false)

  assert.equal(canOverrideUpdateBaseUrl('dev', 'http://127.0.0.1:9999/updates'), true)
  assert.equal(canOverrideUpdateBaseUrl('dev', '   '), false)
  assert.equal(canOverrideUpdateBaseUrl('prod', 'http://127.0.0.1:9999/updates'), false)

  assert.equal(canEnableProfileAutomation(false, { ONWARD_PROFILE: '1' }), true)
  assert.equal(canEnableProfileAutomation(false, {}), false)
  assert.equal(canEnableProfileAutomation(true, { ONWARD_PROFILE: '1' }), false)
})

test('RDG-U-03: trace rotation stress and debug IPC tiers require explicit mode flags', () => {
  assert.equal(resolveTraceRotationStressMb({ ONWARD_TRACE_ROTATION_STRESS_MB: '16' }), null)
  assert.equal(resolveTraceRotationStressMb({ ONWARD_AUTOTEST: '1', ONWARD_TRACE_ROTATION_STRESS_MB: '16' }), 16)
  assert.equal(resolveTraceRotationStressMb({ ONWARD_AUTOTEST: '1', ONWARD_TRACE_ROTATION_STRESS_MB: '0' }), null)

  assert.equal(canUseAutotestOnlyDebugIpc({}), false)
  assert.equal(canUseAutotestOnlyDebugIpc({ ONWARD_DEBUG: '1' }), false)
  assert.equal(canUseAutotestOnlyDebugIpc({ ONWARD_AUTOTEST: '1' }), true)

  assert.equal(canUseGeneralDebugIpc({}), false)
  assert.equal(canUseGeneralDebugIpc({ ONWARD_DEBUG: '1' }), true)
  assert.equal(canUseGeneralDebugIpc({ ELECTRON_ENABLE_LOGGING: '1' }), true)
  assert.equal(canUseGeneralDebugIpc({ ONWARD_AUTOTEST: '1' }), true)

  assert.equal(canUsePerfTraceControlIpc({}), false)
  assert.equal(canUsePerfTraceControlIpc({ ONWARD_PERF_TRACE: '1' }), true)
  assert.equal(canUsePerfTraceControlIpc({ ONWARD_AUTOTEST: '1' }), true)

  assert.equal(canUseGitDiffDebugStatsIpc({}, false), false)
  assert.equal(canUseGitDiffDebugStatsIpc({}, true), true)
  assert.equal(canUseGitDiffDebugStatsIpc({ ONWARD_FEATURE_GIT_DIFF_PERFORMANCE_DIAGNOSTICS: '0' }, true), false)
  assert.equal(canUseGitDiffDebugStatsIpc({ ONWARD_FEATURE_GIT_DIFF_PERFORMANCE_DIAGNOSTICS: '0', ONWARD_AUTOTEST: '1' }, true), false)
  assert.equal(canUseGitDiffDebugStatsIpc({ ONWARD_AUTOTEST: '1' }, false), true)
})

test('RDG-U-04: renderer debug globals and HTML preview autotest commands stay closed by default', () => {
  assert.equal(shouldExposeRendererDebugGlobal(undefined), false)
  assert.equal(shouldExposeRendererDebugGlobal({ autotest: false, enabled: false, perfTraceEnabled: false }), false)
  assert.equal(shouldExposeRendererDebugGlobal({ autotest: true }), true)
  assert.equal(shouldExposeRendererDebugGlobal({ enabled: true }), false)
  assert.equal(shouldExposeRendererDebugGlobal({ enabled: true }, { allowDebug: true }), true)
  assert.equal(shouldExposeRendererDebugGlobal({ perfTraceEnabled: true }), false)
  assert.equal(shouldExposeRendererDebugGlobal({ perfTraceEnabled: true }, { allowPerfTrace: true }), true)

  assert.equal(shouldInjectHtmlPreviewAutotestCommands(false), false)
  assert.equal(shouldInjectHtmlPreviewAutotestCommands(true), true)
})

test('RDG-U-05: release wiring contracts keep autotest bundle, test-preview.png, and HTML inspect gated', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
  const resourcesEntry = (pkg.build?.extraResources ?? []).find(
    (entry: { from?: string }) => entry.from === 'resources'
  )
  assert.ok(resourcesEntry, 'package.json extraResources must contain resources entry')
  assert.ok(
    Array.isArray(resourcesEntry.filter) && resourcesEntry.filter.includes('!test-preview.png'),
    'package.json extraResources resources entry must exclude !test-preview.png'
  )

  const distReleaseSource = readFileSync(resolve(ROOT, 'scripts/dist-release.js'), 'utf8')
  assert.match(distReleaseSource, /ONWARD_INCLUDE_AUTOTEST:\s*'0'/)

  const projectEditorSource = readFileSync(
    resolve(ROOT, 'src/components/ProjectEditor/ProjectEditor.tsx'),
    'utf8'
  )
  assert.doesNotMatch(
    projectEditorSource,
    /^import\s+\{\s*runAllTests\s*\}\s+from\s+['"]\.\.\/\.\.\/autotest\/autotest-runner['"]/m,
    'ProjectEditor.tsx must not statically import autotest-runner'
  )
  assert.match(projectEditorSource, /import\(['"]\.\.\/\.\.\/autotest\/autotest-runner['"]\)/)

  const htmlPreviewSource = readFileSync(
    resolve(ROOT, 'electron/main/html-preview-protocol.ts'),
    'utf8'
  )
  assert.match(htmlPreviewSource, /shouldInjectHtmlPreviewAutotestCommands\(session\.autotest\)/)

  const settingsSource = readFileSync(
    resolve(ROOT, 'src/components/Settings/Settings.tsx'),
    'utf8'
  )
  assert.match(settingsSource, /featureFlags\?\.gitDiffPerformanceDiagnostics\s*!==\s*false/)
})
