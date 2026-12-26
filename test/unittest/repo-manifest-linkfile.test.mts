/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * Usage: node --experimental-strip-types --test test/unittest/repo-manifest-linkfile.test.mts
 *
 * Locks Option 1A + cross-repo status exclusion:
 *   - Google `repo` `.repo/manifest.xml` XML parsing (comments, quotes,
 *     attribute order, multiline tags, `<include>`, `<remove-project>`)
 *   - Recursive manifest loading (cycle guard, strict `..` / absolute traversal
 *     rejection, depth/file bounds, document-order removal)
 *   - `<linkfile>` path remapping (exact, nested subdir, deepest-dest wins,
 *     drive-letter & UNC preservation, win32 case-insensitivity, boundary safety)
 *   - Cross-repo `<linkfile>` exclude derivation (external & nested projects vs
 *     same-repo preservation) and Git `:(exclude,top,literal)` pathspec builder
 *   - Worker-thread-safe Windows SMB resolver gate, cache invalidation, and
 *     end-to-end integration with `discoverGitRepoFs`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  appendGitStatusExcludePathspecs,
  getCrossRepoExcludesForRepo,
  getCrossRepoExcludeSpecs,
  getCrossRepoLinkfileExcludesForRepo,
  getNestedProjectExcludesForRepo,
  isPathCoveredByRepoExcludes,
  loadRepoManifestLinkfiles,
  loadRepoManifestLinkfilesAsync,
  parseRepoManifestXml,
  resolveRepoManifestLinkfilePath,
  resolveSafeManifestIncludeCandidates,
  type RepoManifestLinkfile
} from '../../electron/shared/repo-manifest-linkfile.ts'
import {
  clearWindowsSmbRepoLinkfileCache,
  getWindowsSmbRepoCrossExcludeSpecs,
  getWindowsSmbRepoCrossLinkfileExcludes,
  resolveWindowsSmbRepoLinkfileTarget,
  WORKSPACE_TRANSIENT_ERROR_TTL_MS
} from '../../electron/main/git-smb-repo-linkfile.ts'
import { discoverGitRepoFs } from '../../electron/main/git-repo-discover-fs.ts'

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Onward Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Onward Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
}
delete GIT_TEST_ENV.GIT_DIR
delete GIT_TEST_ENV.GIT_WORK_TREE
delete GIT_TEST_ENV.GIT_COMMON_DIR
delete GIT_TEST_ENV.GIT_CEILING_DIRECTORIES

function initMiniRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: GIT_TEST_ENV })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, env: GIT_TEST_ENV })
  execFileSync('git', ['config', 'core.safecrlf', 'false'], { cwd: dir, env: GIT_TEST_ENV })
  execFileSync('git', ['config', 'user.name', 'Onward Test'], { cwd: dir, env: GIT_TEST_ENV })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir, env: GIT_TEST_ENV })
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir, env: GIT_TEST_ENV })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: GIT_TEST_ENV })
}

test('RML-U01: parseRepoManifestXml handles comments, single/double quotes, attribute order, multiline tags, and defaults', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <!-- Commented out project must be ignored:
  <project name="ignored/repo" path="vendor/acme/ignored">
    <linkfile src="a" dest="vendor/acme/ignored_link"/>
  </project>
  -->
  <include name="base/common.xml"/>
  <project
    revision="abc123"
    path='vendor/acme/apps/cam_src'
    name="acme/app/cam">
    <linkfile dest="vendor/acme/apps/cam" src="package/src/cam"/>
    <linkfile src='package/recipes/cam' dest='poky/meta-acme/recipes-apps/cam' />
  </project>
  <!-- Omitted path defaults to name -->
  <project name="tools/build_scripts">
    <linkfile src="compile.sh" dest="compile.sh"/>
  </project>
  <project name="acme/empty" path="vendor/acme/empty" />
  <remove-project name="acme/old_repo" />
</manifest>`

  const parsed = parseRepoManifestXml(xml)
  assert.deepEqual(parsed.includes, ['base/common.xml'])
  assert.deepEqual(parsed.removedProjects, [{ name: 'acme/old_repo', path: undefined }])
  assert.equal(parsed.projects.length, 3)

  assert.equal(parsed.projects[0].name, 'acme/app/cam')
  assert.equal(parsed.projects[0].path, 'vendor/acme/apps/cam_src')
  assert.deepEqual(parsed.projects[0].linkfiles, [
    { src: 'package/src/cam', dest: 'vendor/acme/apps/cam' },
    { src: 'package/recipes/cam', dest: 'poky/meta-acme/recipes-apps/cam' }
  ])

  assert.equal(parsed.projects[1].path, 'tools/build_scripts')
  assert.deepEqual(parsed.projects[1].linkfiles, [
    { src: 'compile.sh', dest: 'compile.sh' }
  ])

  assert.equal(parsed.projects[2].path, 'vendor/acme/empty')
  assert.deepEqual(parsed.projects[2].linkfiles, [])
})

test('RML-U02: recursive loader handles <include>, cycles, <remove-project>, and strict traversal rejection', async () => {
  const files: Record<string, string> = {
    'Z:/ws/.repo/manifest.xml': `
      <manifest>
        <include name="base.xml"/>
        <include name="../escape.xml"/>
        <include name="sub/../../outside.xml"/>
        <include name="/etc/passwd"/>
        <include name="C:\\Windows\\win.ini"/>
        <include name="\\\\srv\\share\\evil.xml"/>
        <remove-project name="acme/obsolete"/>
        <project name="acme/override" path="vendor/acme/new_cam">
          <linkfile src="src" dest="vendor/acme/apps/cam"/>
        </project>
      </manifest>
    `,
    'Z:/ws/.repo/manifests/base.xml': `
      <manifest>
        <include name="cycle_a.xml"/>
        <project name="acme/obsolete" path="vendor/acme/old">
          <linkfile src="src" dest="vendor/acme/apps/old_link"/>
        </project>
        <project name="acme/override" path="vendor/acme/old_cam">
          <linkfile src="legacy" dest="vendor/acme/apps/cam"/>
        </project>
      </manifest>
    `,
    'Z:/ws/.repo/manifests/cycle_a.xml': `
      <manifest>
        <include name="cycle_b.xml"/>
        <project name="acme/audio" path="vendor/acme/audio_src">
          <linkfile src="pkg" dest="vendor/acme/apps/audio"/>
        </project>
      </manifest>
    `,
    'Z:/ws/.repo/manifests/cycle_b.xml': `
      <manifest>
        <include name="cycle_a.xml"/>
        <include name="base.xml"/>
      </manifest>
    `,
    // Must NEVER be read despite existing in the map!
    'Z:/ws/.repo/escape.xml': '<manifest><project name="bad" path="bad"><linkfile src="a" dest="evil"/></project></manifest>',
    'Z:/ws/outside.xml': '<manifest><project name="bad2" path="bad2"><linkfile src="a" dest="evil2"/></project></manifest>'
  }

  const readLog: string[] = []
  const syncRes = loadRepoManifestLinkfiles({
    entryFile: 'Z:/ws/.repo/manifest.xml',
    manifestsDir: 'Z:/ws/.repo/manifests',
    platform: 'win32',
    readText: (filePath) => {
      readLog.push(filePath)
      return files[filePath] ?? null
    }
  })

  const asyncRes = await loadRepoManifestLinkfilesAsync({
    entryFile: 'Z:/ws/.repo/manifest.xml',
    manifestsDir: 'Z:/ws/.repo/manifests',
    platform: 'win32',
    readText: async (filePath) => files[filePath] ?? null
  })

  assert.deepEqual(asyncRes, syncRes)

  // Traversal targets must never even be attempted.
  assert.equal(readLog.some((p) => p.includes('escape.xml') || p.includes('outside.xml') || p.includes('passwd') || p.includes('win.ini')), false)
  assert.deepEqual(
    resolveSafeManifestIncludeCandidates('Z:/ws/.repo/manifests', 'Z:/ws/.repo/manifest.xml', '../escape.xml', 'win32'),
    []
  )
  assert.deepEqual(
    resolveSafeManifestIncludeCandidates('Z:/ws/.repo/manifests', 'Z:/ws/.repo/manifests/sub/a.xml', '../../escape.xml', 'win32'),
    []
  )
  assert.deepEqual(
    resolveSafeManifestIncludeCandidates('Z:/ws/.repo/manifests', 'Z:/ws/.repo/manifest.xml', '/abs/a.xml', 'win32'),
    []
  )

  // Removed project's linkfile is dropped; override wins on same dest; cycle terminated cleanly.
  const byDest = new Map(syncRes.linkfiles.map((lf) => [lf.dest, lf]))
  assert.equal(byDest.has('vendor/acme/apps/old_link'), false)
  assert.equal(byDest.has('evil'), false)
  assert.equal(byDest.get('vendor/acme/apps/audio')?.projectPath, 'vendor/acme/audio_src')
  assert.equal(byDest.get('vendor/acme/apps/cam')?.projectPath, 'vendor/acme/new_cam')
  assert.equal(byDest.get('vendor/acme/apps/cam')?.src, 'src')
  assert.equal(syncRes.includedFiles.length, 4)
})

test('RML-U03: resolveRepoManifestLinkfilePath handles exact, nested subdirs, deepest-dest, win32 case, drive/UNC, and negative paths', () => {
  const linkfiles: RepoManifestLinkfile[] = [
    {
      projectPath: 'vendor/acme/apps/cam_src',
      src: 'package/src/cam',
      dest: 'vendor/acme/apps/cam'
    },
    {
      projectPath: 'vendor/acme/apps/cam_plugin_src',
      src: 'plugin_core',
      dest: 'vendor/acme/apps/cam/plugins/core'
    },
    {
      projectPath: 'vendor/acme/apps/cam_src',
      src: 'package/recipes/cam',
      dest: 'poky/meta-acme/recipes-apps/cam'
    },
    {
      projectPath: 'vendor/acme/root_link_repo',
      src: '.',
      dest: 'poky/meta-root-link'
    }
  ]

  // Exact match preserving drive letter `Z:/`
  const exact = resolveRepoManifestLinkfilePath(
    'Z:\\workspace\\vendor\\acme\\apps\\cam',
    'Z:\\workspace',
    linkfiles,
    'win32'
  )
  assert.ok(exact)
  assert.equal(exact.targetPath, 'Z:/workspace/vendor/acme/apps/cam_src/package/src/cam')
  assert.equal(exact.remainingSubpath, '')

  // Nested subdirectory under dest (case-insensitive match on win32, preserving trailing subpath casing)
  const nested = resolveRepoManifestLinkfilePath(
    'z:\\WORKSPACE\\Vendor\\Acme\\Apps\\CAM\\appmodel\\src\\Voice',
    'Z:/workspace',
    linkfiles,
    'win32'
  )
  assert.ok(nested)
  assert.equal(
    nested.targetPath,
    'Z:/workspace/vendor/acme/apps/cam_src/package/src/cam/appmodel/src/Voice'
  )
  assert.equal(nested.remainingSubpath, 'appmodel/src/Voice')

  // Deepest matching dest wins when nested linkfiles overlap
  const deepest = resolveRepoManifestLinkfilePath(
    'Z:/workspace/vendor/acme/apps/cam/plugins/core/impl',
    'Z:/workspace',
    linkfiles,
    'win32'
  )
  assert.ok(deepest)
  assert.equal(deepest.targetPath, 'Z:/workspace/vendor/acme/apps/cam_plugin_src/plugin_core/impl')
  assert.equal(deepest.linkfile.projectPath, 'vendor/acme/apps/cam_plugin_src')

  // Recipe linkfile remaps to owning project
  const recipe = resolveRepoManifestLinkfilePath(
    'Z:\\workspace\\poky\\meta-acme\\recipes-apps\\cam',
    'Z:\\workspace',
    linkfiles,
    'win32'
  )
  assert.ok(recipe)
  assert.equal(recipe.targetPath, 'Z:/workspace/vendor/acme/apps/cam_src/package/recipes/cam')

  // `src="."` resolves directly to project root
  const dotSrc = resolveRepoManifestLinkfilePath(
    'Z:/workspace/poky/meta-root-link/recipes',
    'Z:/workspace',
    linkfiles,
    'win32'
  )
  assert.ok(dotSrc)
  assert.equal(dotSrc.targetPath, 'Z:/workspace/vendor/acme/root_link_repo/recipes')

  // UNC workspace root preserved
  const uncRes = resolveRepoManifestLinkfilePath(
    '\\\\fileserver\\share\\ws\\vendor\\acme\\apps\\cam\\sub',
    '\\\\fileserver\\share\\ws',
    linkfiles,
    'win32'
  )
  assert.ok(uncRes)
  assert.equal(
    uncRes.targetPath,
    '//fileserver/share/ws/vendor/acme/apps/cam_src/package/src/cam/sub'
  )

  // Path-boundary safety: `cam2` must NOT match `cam`
  assert.equal(
    resolveRepoManifestLinkfilePath('Z:/workspace/vendor/acme/apps/cam2', 'Z:/workspace', linkfiles, 'win32'),
    null
  )
  // Unrelated path & outside workspace must NOT match
  assert.equal(
    resolveRepoManifestLinkfilePath('Z:/workspace/vendor/acme/apps/sysui', 'Z:/workspace', linkfiles, 'win32'),
    null
  )
  assert.equal(
    resolveRepoManifestLinkfilePath('E:/other/vendor/acme/apps/cam', 'Z:/workspace', linkfiles, 'win32'),
    null
  )
  // POSIX case sensitivity
  assert.equal(
    resolveRepoManifestLinkfilePath('/ws/vendor/acme/apps/CAM', '/ws', linkfiles, 'linux'),
    null
  )
})

test('RML-U04: getCrossRepoLinkfileExcludesForRepo & appendGitStatusExcludePathspecs handle external, nested, and same-repo linkfiles', () => {
  const linkfiles: RepoManifestLinkfile[] = [
    // Nested project inside `apps`: owning project `apps/cam_src` !== `apps` -> MUST be excluded in `apps`!
    {
      projectPath: 'vendor/acme/apps/cam_src',
      src: 'package/src/cam',
      dest: 'vendor/acme/apps/cam'
    },
    // Redundant nested child under already-excluded `cam` -> deduplicated out
    {
      projectPath: 'vendor/acme/other_src',
      src: 'sub',
      dest: 'vendor/acme/apps/cam/extra'
    },
    // External project linking into `meta-acme` -> MUST be excluded in `meta-acme`!
    {
      projectPath: 'vendor/acme/apps/cam_src',
      src: 'package/recipes/cam',
      dest: 'poky/meta-acme/recipes-apps/cam'
    },
    // Same-repo linkfile owned by `apps` pointing inside `apps` -> MUST NOT be excluded!
    {
      projectPath: 'vendor/acme/apps',
      src: 'scripts/run.sh',
      dest: 'vendor/acme/apps/run.sh'
    },
    // Linkfile with special glob characters / spaces in path
    {
      projectPath: 'vendor/acme/tools_src',
      src: 'dir',
      dest: 'vendor/acme/apps/my [tool] dir'
    }
  ]

  const appsExcludes = getCrossRepoLinkfileExcludesForRepo(
    'Z:/ws/vendor/acme/apps',
    'Z:/ws',
    linkfiles,
    'win32'
  )
  assert.deepEqual(appsExcludes, ['cam', 'my [tool] dir'])

  const metaExcludes = getCrossRepoLinkfileExcludesForRepo(
    'Z:/ws/poky/meta-acme',
    'Z:/ws',
    linkfiles,
    'win32'
  )
  assert.deepEqual(metaExcludes, ['recipes-apps/cam'])

  // The owning repo `cam_src` has NO foreign linkfiles inside it.
  assert.deepEqual(
    getCrossRepoLinkfileExcludesForRepo('Z:/ws/vendor/acme/apps/cam_src', 'Z:/ws', linkfiles, 'win32'),
    []
  )

  // Pathspec builder
  const baseArgs = ['-c', 'core.quotepath=false', 'status', '--porcelain=2', '--branch', '-z', '--untracked-files=all']
  assert.deepEqual(appendGitStatusExcludePathspecs(baseArgs, []), baseArgs)
  assert.deepEqual(
    appendGitStatusExcludePathspecs(baseArgs, appsExcludes),
    [...baseArgs, '--', ':(top)', ':(exclude,top,literal)cam', ':(exclude,top,literal)my [tool] dir']
  )
  // Never append if caller already supplied `--`
  const withDashDash = [...baseArgs, '--', 'sysui']
  assert.deepEqual(appendGitStatusExcludePathspecs(withDashDash, appsExcludes), withDashDash)

  // Watcher / fast-status hint helper
  assert.equal(isPathCoveredByRepoExcludes('cam', appsExcludes, 'win32'), true)
  assert.equal(isPathCoveredByRepoExcludes('CAM/appmodel/main.cpp', appsExcludes, 'win32'), true)
  assert.equal(isPathCoveredByRepoExcludes('cam2/main.cpp', appsExcludes, 'win32'), false)
  assert.equal(isPathCoveredByRepoExcludes('sysui/main.c', appsExcludes, 'win32'), false)
})

test('RML-U05: Windows SMB linkfile resolver respects strict platform/SMB gate, validates target existence, invalidates on manifest update, and integrates with discoverGitRepoFs', async () => {
  clearWindowsSmbRepoLinkfileCache()
  const ws = mkdtempSync(join(tmpdir(), 'onward-repo-linkfile-'))
  try {
    // Build a realistic multi-repo workspace layout on disk:
    //   ws/.repo/manifest.xml -> includes sub.xml
    //   ws/vendor/acme/apps/.git (parent repo)
    //   ws/vendor/acme/apps/sysui/ (real subdir of apps)
    //   ws/vendor/acme/apps/cam/ (plain dir simulating Samba-dereferenced symlink!)
    //   ws/vendor/acme/apps/cam_src/.git (true owning repo!)
    //   ws/vendor/acme/apps/cam_src/package/src/cam/sub/
    //   ws/poky/meta-acme/.git
    //   ws/poky/meta-acme/recipes-apps/cam/ (plain dir simulating linkfile!)
    //   ws/vendor/acme/apps/cam_src/package/recipes/cam/
    const repoDir = join(ws, '.repo')
    const manifestsDir = join(repoDir, 'manifests')
    const appsRoot = join(ws, 'vendor', 'acme', 'apps')
    const sysuiDir = join(appsRoot, 'sysui')
    const camLinkDir = join(appsRoot, 'cam')
    const camLinkSubDir = join(camLinkDir, 'sub')
    const camSrcRoot = join(appsRoot, 'cam_src')
    const camSrcTarget = join(camSrcRoot, 'package', 'src', 'cam')
    const camSrcTargetSub = join(camSrcTarget, 'sub')
    const camRecipeTarget = join(camSrcRoot, 'package', 'recipes', 'cam')
    const metaRoot = join(ws, 'poky', 'meta-acme')
    const metaCamLinkDir = join(metaRoot, 'recipes-apps', 'cam')

    mkdirSync(manifestsDir, { recursive: true })
    initMiniRepo(appsRoot)
    initMiniRepo(camSrcRoot)
    initMiniRepo(metaRoot)
    mkdirSync(sysuiDir, { recursive: true })
    mkdirSync(camLinkSubDir, { recursive: true })
    mkdirSync(camSrcTargetSub, { recursive: true })
    mkdirSync(camRecipeTarget, { recursive: true })
    mkdirSync(metaCamLinkDir, { recursive: true })

    writeFileSync(
      join(repoDir, 'manifest.xml'),
      `<manifest><include name="sub.xml"/></manifest>\n`,
      'utf8'
    )
    const subManifestPath = join(manifestsDir, 'sub.xml')
    writeFileSync(
      subManifestPath,
      `<manifest>
        <project name="acme/apps" path="vendor/acme/apps"/>
        <project name="acme/cam" path="vendor/acme/apps/cam_src">
          <linkfile src="package/src/cam" dest="vendor/acme/apps/cam"/>
          <linkfile src="package/recipes/cam" dest="poky/meta-acme/recipes-apps/cam"/>
          <linkfile src="package/does_not_exist" dest="vendor/acme/apps/dangling"/>
        </project>
      </manifest>\n`,
      'utf8'
    )
    mkdirSync(join(appsRoot, 'dangling'), { recursive: true })

    // 1. Strict gate: local disks immediately return null / [] across all platforms
    for (const plat of ['win32', 'darwin', 'linux'] as const) {
      assert.equal(
        await resolveWindowsSmbRepoLinkfileTarget(camLinkDir, { platform: plat, isSmbPath: () => false }),
        null
      )
      assert.deepEqual(
        await getWindowsSmbRepoCrossLinkfileExcludes(appsRoot, { platform: plat, isSmbPath: () => false }),
        []
      )
    }

    // 1b. Cross-platform Samba mounts (macOS smbfs / Linux cifs) also remap dereferenced plain directories
    for (const posixPlat of ['darwin', 'linux'] as const) {
      const posixResolved = await resolveWindowsSmbRepoLinkfileTarget(camLinkSubDir, {
        platform: posixPlat,
        isSmbPath: () => true
      })
      assert.ok(posixResolved, `expected ${posixPlat} remote SMB linkfile remap`)
      assert.equal(posixResolved.remainingSubpath, 'sub')
      assert.deepEqual(
        await getWindowsSmbRepoCrossLinkfileExcludes(appsRoot, { platform: posixPlat, isSmbPath: () => true }),
        ['cam', 'cam_src', 'dangling']
      )
    }

    // 2. Active on win32 + SMB: remaps exact & nested dirs, skips missing targets
    const smbOpts = { platform: 'win32' as const, isSmbPath: () => true }
    const resolvedCam = await resolveWindowsSmbRepoLinkfileTarget(camLinkSubDir, smbOpts)
    assert.ok(resolvedCam)
    assert.equal(
      resolvedCam.remappedPath.toLowerCase(),
      camSrcTargetSub.replace(/\\/g, '/').toLowerCase()
    )
    assert.equal(resolvedCam.remainingSubpath, 'sub')

    // Dangling linkfile target (target does not exist on disk) -> returns null
    assert.equal(
      await resolveWindowsSmbRepoLinkfileTarget(join(appsRoot, 'dangling'), smbOpts),
      null
    )

    // Cross-repo excludes for apps & meta-acme (now includes nested <project> `cam_src` too!)
    assert.deepEqual(await getWindowsSmbRepoCrossLinkfileExcludes(appsRoot, smbOpts), ['cam', 'cam_src', 'dangling'])
    assert.deepEqual(await getWindowsSmbRepoCrossLinkfileExcludes(metaRoot, smbOpts), ['recipes-apps/cam'])
    assert.deepEqual(await getWindowsSmbRepoCrossLinkfileExcludes(camSrcRoot, smbOpts), [])

    // 3. End-to-end integration with discoverGitRepoFs on win32:
    //    - camLinkDir resolves to camSrcRoot (NOT appsRoot!)
    //    - metaCamLinkDir resolves to camSrcRoot (NOT metaRoot!)
    //    - sysuiDir still resolves to appsRoot!
    const expectedCamSrcRoot = realpathSync(camSrcRoot).replace(/\\/g, '/').toLowerCase()
    const expectedAppsRoot = realpathSync(appsRoot).replace(/\\/g, '/').toLowerCase()

    const discoverCam = await discoverGitRepoFs(camLinkDir, {
      env: GIT_TEST_ENV,
      platform: 'win32',
      resolveSmbLinkfileFn: (p) => resolveWindowsSmbRepoLinkfileTarget(p, smbOpts)
    })
    assert.equal(discoverCam.ok && discoverCam.isRepo, true)
    if (discoverCam.ok && discoverCam.isRepo) {
      assert.equal(discoverCam.repoRoot.toLowerCase(), expectedCamSrcRoot)
      assert.ok(discoverCam.smbLinkfileRemap)
      assert.equal(discoverCam.smbLinkfileRemap?.projectPath, 'vendor/acme/apps/cam_src')
    }

    const discoverMetaCam = await discoverGitRepoFs(metaCamLinkDir, {
      env: GIT_TEST_ENV,
      platform: 'win32',
      resolveSmbLinkfileFn: (p) => resolveWindowsSmbRepoLinkfileTarget(p, smbOpts)
    })
    assert.equal(discoverMetaCam.ok && discoverMetaCam.isRepo, true)
    if (discoverMetaCam.ok && discoverMetaCam.isRepo) {
      assert.equal(discoverMetaCam.repoRoot.toLowerCase(), expectedCamSrcRoot)
    }

    const discoverSysui = await discoverGitRepoFs(sysuiDir, {
      env: GIT_TEST_ENV,
      platform: 'win32',
      resolveSmbLinkfileFn: (p) => resolveWindowsSmbRepoLinkfileTarget(p, smbOpts)
    })
    assert.equal(discoverSysui.ok && discoverSysui.isRepo, true)
    if (discoverSysui.ok && discoverSysui.isRepo) {
      assert.equal(discoverSysui.repoRoot.toLowerCase(), expectedAppsRoot)
      assert.equal(discoverSysui.smbLinkfileRemap, undefined)
    }

    // 4. Updating included manifest invalidates parsed cache cleanly
    const updatedXml = `<manifest>
      <project name="acme/apps" path="vendor/acme/apps"/>
    </manifest>\n`
    writeFileSync(subManifestPath, updatedXml, 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(subManifestPath, future, future)
    assert.equal(await resolveWindowsSmbRepoLinkfileTarget(camLinkDir, smbOpts), null)
    assert.deepEqual(await getWindowsSmbRepoCrossLinkfileExcludes(appsRoot, smbOpts), [])
  } finally {
    clearWindowsSmbRepoLinkfileCache()
    rmSync(ws, { recursive: true, force: true })
  }
})

test('RML-U06: static worker-thread safety & pure-module audit for Option 1A modules', () => {
  const sharedSrc = readFileSync(
    resolve(process.cwd(), 'electron/shared/repo-manifest-linkfile.ts'),
    'utf8'
  )
  const mainSrc = readFileSync(
    resolve(process.cwd(), 'electron/main/git-smb-repo-linkfile.ts'),
    'utf8'
  )

  for (const [name, src] of [
    ['repo-manifest-linkfile.ts', sharedSrc],
    ['git-smb-repo-linkfile.ts', mainSrc]
  ] as const) {
    assert.ok(src.includes('SPDX-License-Identifier: Apache-2.0'), `${name} missing SPDX header`)
    assert.ok(!/from\s+['"]electron['"]/.test(src), `${name} must not import electron`)
    assert.ok(!/from\s+['"](?:node:)?child_process['"]/.test(src), `${name} must not import child_process`)
    assert.ok(!/from\s+['"]\.\/git-utils/.test(src), `${name} must not import git-utils`)
  }

  // Pure shared module must have zero runtime imports.
  const runtimeImports = sharedSrc
    .split(/\r?\n/)
    .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
  assert.deepEqual(runtimeImports, [])
})

test('RML-U07: nested <project> exclusion, <remove-project>, single-file <linkfile>, and getCrossRepoExcludeSpecs (P0-8a / C02)', async () => {
  const files: Record<string, string> = {
    'Z:/ws/.repo/manifest.xml': `
      <manifest>
        <include name="projects.xml"/>
        <remove-project name="acme/dropped_nested"/>
      </manifest>
    `,
    'Z:/ws/.repo/manifests/projects.xml': `
      <manifest>
        <project name="acme/apps" path="vendor/acme/apps"/>
        <project name="acme/nested_cam" path="vendor/acme/apps/nested_cam_src">
          <linkfile src="pkg/cam" dest="vendor/acme/apps/cam"/>
          <linkfile src="pkg/nested_inside" dest="vendor/acme/apps/nested_cam_src/inner"/>
        </project>
        <project name="acme/deep_nested" path="vendor/acme/apps/nested_cam_src/deep_child"/>
        <project name="acme/dropped_nested" path="vendor/acme/apps/removed_child"/>
        <project name="acme/tools" path="tools/build">
          <linkfile src="scripts/compile.sh" dest="vendor/acme/apps/compile.sh"/>
        </project>
      </manifest>
    `
  }

  const loaded = loadRepoManifestLinkfiles({
    entryFile: 'Z:/ws/.repo/manifest.xml',
    manifestsDir: 'Z:/ws/.repo/manifests',
    platform: 'win32',
    readText: (p) => files[p] ?? null
  })

  // Removed nested project is excluded from active projects
  assert.equal(loaded.projects.some((p) => p.path === 'vendor/acme/apps/removed_child'), false)
  assert.equal(loaded.projects.some((p) => p.path === 'vendor/acme/apps/nested_cam_src'), true)

  // Minimal nested project excludes drop deep_child covered by nested_cam_src
  assert.deepEqual(
    getNestedProjectExcludesForRepo('Z:/ws/vendor/acme/apps', 'Z:/ws', loaded.projects, 'win32'),
    ['nested_cam_src']
  )

  // Combined excludes include cross-repo dir linkfile, single-file linkfile, AND nested <project>
  assert.deepEqual(
    getCrossRepoExcludesForRepo('Z:/ws/vendor/acme/apps', 'Z:/ws', loaded, 'win32'),
    ['cam', 'compile.sh', 'nested_cam_src']
  )

  // Exclude specs distinguish nested-project (always dir) vs file/dir linkfiles
  const kinds = new Map<string, 'dir' | 'file'>([
    ['cam', 'dir'],
    ['compile.sh', 'file']
  ])
  assert.deepEqual(
    getCrossRepoExcludeSpecs('Z:/ws/vendor/acme/apps', 'Z:/ws', loaded, 'win32', kinds),
    [
      { relPath: 'cam', source: 'linkfile', kind: 'dir' },
      { relPath: 'compile.sh', source: 'linkfile', kind: 'file' },
      { relPath: 'nested_cam_src', source: 'nested-project', kind: 'dir' }
    ]
  )

  // Real disk verification of getWindowsSmbRepoCrossExcludeSpecs distinguishing file vs dir
  clearWindowsSmbRepoLinkfileCache()
  const ws = mkdtempSync(join(tmpdir(), 'onward-repo-exclude-specs-'))
  try {
    const appsDir = join(ws, 'apps')
    const nestedProjDir = join(appsDir, 'nested_child')
    const linkDir = join(appsDir, 'linked_dir')
    const toolsDir = join(ws, 'tools')
    mkdirSync(join(ws, '.repo'), { recursive: true })
    mkdirSync(nestedProjDir, { recursive: true })
    mkdirSync(linkDir, { recursive: true })
    mkdirSync(toolsDir, { recursive: true })
    writeFileSync(join(appsDir, 'compile.sh'), '#!/bin/sh\n', 'utf8')
    writeFileSync(join(toolsDir, 'compile.sh'), '#!/bin/sh\n', 'utf8')
    writeFileSync(
      join(ws, '.repo', 'manifest.xml'),
      `<manifest>
        <project name="acme/apps" path="apps"/>
        <project name="acme/nested" path="apps/nested_child"/>
        <project name="acme/tools" path="tools">
          <linkfile src="compile.sh" dest="apps/compile.sh"/>
          <linkfile src="." dest="apps/linked_dir"/>
        </project>
      </manifest>\n`,
      'utf8'
    )

    const specs = await getWindowsSmbRepoCrossExcludeSpecs(appsDir, {
      platform: 'win32',
      isSmbPath: () => true
    })
    assert.deepEqual(specs, [
      { relPath: 'compile.sh', source: 'linkfile', kind: 'file' },
      { relPath: 'linked_dir', source: 'linkfile', kind: 'dir' },
      { relPath: 'nested_child', source: 'nested-project', kind: 'dir' }
    ])
  } finally {
    clearWindowsSmbRepoLinkfileCache()
    rmSync(ws, { recursive: true, force: true })
  }
})

test('RML-U08: transient SMB I/O error uses 3s retry TTL instead of 60s negative-cache poisoning', async () => {
  clearWindowsSmbRepoLinkfileCache()
  const ws = mkdtempSync(join(tmpdir(), 'onward-repo-transient-'))
  try {
    const appsDir = join(ws, 'apps')
    const nestedDir = join(appsDir, 'nested_pkg')
    mkdirSync(join(ws, '.repo'), { recursive: true })
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(
      join(ws, '.repo', 'manifest.xml'),
      `<manifest>
        <project name="acme/apps" path="apps"/>
        <project name="acme/nested" path="apps/nested_pkg"/>
      </manifest>\n`,
      'utf8'
    )

    let clock = 100_000
    let transientFail = true
    const makeStatFn = () => async (filePath: string) => {
      if (transientFail) {
        const err = new Error('transient SMB disconnect') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      }
      const { statSync } = await import('node:fs')
      return statSync(filePath, { bigint: true })
    }

    // 1. Transient failure on cold lookup -> returns [] but caches only for 3s
    const duringOutage = await getWindowsSmbRepoCrossLinkfileExcludes(appsDir, {
      platform: 'win32',
      isSmbPath: () => true,
      now: () => clock,
      useCacheInTest: true,
      statFileFn: makeStatFn()
    })
    assert.deepEqual(duringOutage, [])

    // 2. Recover after 3s (long before 60s!) -> finds manifest & nested exclude
    transientFail = false
    clock += WORKSPACE_TRANSIENT_ERROR_TTL_MS + 100
    const afterReconnect = await getWindowsSmbRepoCrossLinkfileExcludes(appsDir, {
      platform: 'win32',
      isSmbPath: () => true,
      now: () => clock,
      useCacheInTest: true,
      statFileFn: makeStatFn()
    })
    assert.deepEqual(afterReconnect, ['nested_pkg'])

    // 3. Subsequent transient error must NOT erase already-known positive workspace/manifest!
    transientFail = true
    clock += 1_000
    const duringSecondGlitch = await getWindowsSmbRepoCrossLinkfileExcludes(appsDir, {
      platform: 'win32',
      isSmbPath: () => true,
      now: () => clock,
      useCacheInTest: true,
      statFileFn: makeStatFn()
    })
    assert.deepEqual(duringSecondGlitch, ['nested_pkg'])
  } finally {
    clearWindowsSmbRepoLinkfileCache()
    rmSync(ws, { recursive: true, force: true })
  }
})
