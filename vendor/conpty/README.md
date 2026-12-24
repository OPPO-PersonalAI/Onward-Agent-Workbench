# Onward-Managed Windows ConPTY Runtime

This directory holds Onward's independently version-locked Windows ConPTY
runtime (`conpty.dll` + `OpenConsole.exe`) built from Microsoft Windows
Terminal (`https://github.com/microsoft/terminal`, MIT license).

## Why Onward hosts this independently

Windows inbox `conhost.exe` varies significantly across Windows 10 (build
19045) and Windows 11 (21H2 / 22H2 / 23H2 / 24H2). Older inbox builds strip
DEC Mode 2026 (`\x1b[?2026h/l`) and swallow `CSI 3 J` (`\x1b[3J`), causing
inline TUIs to duplicate scrollback history on resize/redraw.

By hosting and SHA-256 locking `conpty.dll` and `OpenConsole.exe` under
`vendor/conpty/` instead of passively inheriting whatever `node-pty` happens
to bundle under `node_modules/node-pty/third_party/conpty/`, Onward can:

1. Deliver identical passthrough ConPTY semantics across Windows 10 and all
   Windows 11 versions.
2. Upgrade, pin, or apply custom patches to `OpenConsole.exe` / `conpty.dll`
   on Onward's own release cadence without waiting for `node-pty`.
3. Exclude redundant copies under `node-pty/third_party/conpty` and
   `node-pty/prebuilds/win32-*/conpty` from packaged Windows builds, and ship
   zero Windows binaries in macOS / Linux bundles.

## Staging & verification

- Single source of truth: `vendor/conpty/manifest.json`
- Staging & integrity verifier: `scripts/ensure-windows-conpty-runtime.js`
  (invoked by `scripts/ensure-node-pty-native.js` during `postinstall` and
  `electron-builder` `beforePack`).
- Platform profile constants: `electron/shared/terminal-platform-profile.ts`
  (`BUNDLED_CONPTY_VERSION` and `BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER`),
  locked against `vendor/conpty/manifest.json` by
  `test/unittest/windows-conpty-runtime-lock.test.mts`.

## Upgrading the pinned ConPTY runtime

1. Place the new `conpty.dll` and `OpenConsole.exe` binaries under
   `vendor/conpty/<new-version>/win32-x64/` and
   `vendor/conpty/<new-version>/win32-arm64/`.
2. Update `vendor/conpty/manifest.json` with the new `version`,
   `effectiveWindowsBuildNumber`, exact `sizeBytes`, and lowercase `sha256`
   for all 4 files.
3. Update `BUNDLED_CONPTY_VERSION` (and `BUNDLED_CONPTY_EFFECTIVE_BUILD_NUMBER`
   if applicable) in `electron/shared/terminal-platform-profile.ts`.
4. Run:
   - `node scripts/ensure-windows-conpty-runtime.js`
   - `node --experimental-strip-types --test test/unittest/windows-conpty-runtime-lock.test.mts test/unittest/terminal-windows-conpty-hardening.test.mts`
   - `rm -rf out release && pnpm dist:dev`
   - `powershell -ExecutionPolicy Bypass -File test\autotest\run-terminal-perf-autotest.ps1`
