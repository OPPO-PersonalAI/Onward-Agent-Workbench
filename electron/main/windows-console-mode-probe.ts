/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Windows ConPTY console-mode probe & surgical `CONIN$` self-heal helper.
 *
 * - Read-only probe (`buildConsoleModeProbeScript` / `probeWindowsConsoleModesBatch` /
 *   `WindowsConsoleModeProbeCoordinator`): strictly READ-ONLY — NEVER calls
 *   `SetConsoleMode` and never mutates target console state. Spawns a single
 *   batched `powershell.exe -EncodedCommand ...` child with `windowsHide: true`
 *   and a 5 s timeout for all live PTY root PIDs.
 * - Surgical single-shot restore (`buildConsoleInputRestoreScript` /
 *   `restoreWindowsConsoleInputMode`): invoked ONLY after all 4 event-driven
 *   self-heal guards pass. Atomically re-verifies inside the Win32 helper right
 *   before `SetConsoleMode` that `GetConsoleMode(CONIN$)` is STILL `0x0000`
 *   (CAS guard against TOCTOU race) and that no blocking interactive child is
 *   attached, writes `targetConin` (must have `0x0200` set; default `0x0288`),
 *   and re-reads `GetConsoleMode` to verify `vtInput0200 === true`.
 *
 * Non-`win32` platforms are a complete no-op.
 */

import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { readFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  RootCauseDiagConsoleProbeAttachedProcess,
  RootCauseDiagConsoleProbeRecord
} from '../shared/root-cause-diag'

export const CONIN_FLAG_MASKS = [
  { mask: 0x0001, name: 'ENABLE_PROCESSED_INPUT' },
  { mask: 0x0002, name: 'ENABLE_LINE_INPUT' },
  { mask: 0x0004, name: 'ENABLE_ECHO_INPUT' },
  { mask: 0x0008, name: 'ENABLE_WINDOW_INPUT' },
  { mask: 0x0010, name: 'ENABLE_MOUSE_INPUT' },
  { mask: 0x0020, name: 'ENABLE_INSERT_MODE' },
  { mask: 0x0040, name: 'ENABLE_QUICK_EDIT_MODE' },
  { mask: 0x0080, name: 'ENABLE_EXTENDED_FLAGS' },
  { mask: 0x0100, name: 'ENABLE_AUTO_POSITION' },
  { mask: 0x0200, name: 'ENABLE_VIRTUAL_TERMINAL_INPUT' }
] as const

export const CONOUT_FLAG_MASKS = [
  { mask: 0x0001, name: 'ENABLE_PROCESSED_OUTPUT' },
  { mask: 0x0002, name: 'ENABLE_WRAP_AT_EOL_OUTPUT' },
  { mask: 0x0004, name: 'ENABLE_VIRTUAL_TERMINAL_PROCESSING' },
  { mask: 0x0008, name: 'DISABLE_NEWLINE_AUTO_RETURN' },
  { mask: 0x0010, name: 'ENABLE_LVB_GRID_WORLDWIDE' }
] as const

export const CONIN_BIT_MOUSE_INPUT = 0x0010
export const CONIN_BIT_VT_INPUT = 0x0200
/**
 * Healthy baseline Windows TUI `CONIN$` mode:
 * `ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200) | ENABLE_EXTENDED_FLAGS (0x0080) | ENABLE_WINDOW_INPUT (0x0008)`.
 */
export const DEFAULT_WINDOWS_TUI_CONIN_MODE = 0x0288

export type ConsoleModeVerdict =
  | 'ok'
  | 'vt-input-cleared'
  | 'mouse-input-set'
  | 'unavailable'

export interface DecodedConsoleMode {
  coninHex: string | null
  conoutHex: string | null
  coninFlags: string[]
  conoutFlags: string[]
  vtInput0200: boolean | null
  mouseInput0010: boolean | null
  verdict: ConsoleModeVerdict
}

export interface ConsoleProbeRawEntry {
  pid: number
  ok: boolean
  attachError: number
  conin: number | null
  conout: number | null
  coninError: number
  conoutError: number
  attached: RootCauseDiagConsoleProbeAttachedProcess[]
  error?: string
}

export interface ConsoleProbeTarget {
  terminalId: string
  ptyPid: number
}

export interface ConsoleProbeRunOptions {
  timeoutMs?: number
  powershellPath?: string
}

const DEFAULT_PROBE_TIMEOUT_MS = 5000
export const CONSOLE_PROBE_ERROR_MAX_LEN = 240
export const CONSOLE_PROCESS_CMD_MAX_LEN = 200

/**
 * Sanitize an attached Win32 process command line before recording it in RCD
 * traces (`main:terminal.console-mode` / `main:terminal.console-mode-lost`):
 * - Redacts sensitive tokens (`Authorization:...`, `Bearer ...`, `token=...`,
 *   `api_key=...`, `password=...`, `secret=...`, space-separated secret flags,
 *   URL basic-auth credentials, known API key prefixes, and PowerShell
 *   `-EncodedCommand <base64>` -> `-EncodedCommand <omitted>`).
 * - Collapses whitespace/newlines and truncates to `<= maxLen` (default 200)
 *   characters while preserving executable + subcommand/flags.
 */
export function sanitizeConsoleProcessCommandLine(
  cmdLine: string | null | undefined,
  maxLen: number = CONSOLE_PROCESS_CMD_MAX_LEN
): string {
  if (typeof cmdLine !== 'string') return ''
  const collapsed = cmdLine.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return ''

  const limit =
    Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : CONSOLE_PROCESS_CMD_MAX_LEN

  let sanitized = collapsed
    // PowerShell -EncodedCommand / -Enc / -ec payloads
    .replace(
      /(^|\s)-(?:EncodedCommand|Encoded|Enc|ec)\b\s+(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1-EncodedCommand <omitted>'
    )
    // Authorization headers (e.g. Authorization: Bearer <tok>, Authorization:Basic <b64>)
    .replace(
      /(Authorization\s*:\s*)(?:(?:Bearer|Basic|Token|Digest|ApiKey)\s+)?(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
      '$1<redacted>'
    )
    // Standalone Bearer tokens
    .replace(/\b(Bearer)\s+(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, '$1 <redacted>')
    // URL user:password@host credentials
    .replace(/\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1$2:<redacted>@')
    // key=value secrets (token=, api_key=, api-key=, password=, passwd=, secret=, private_key=, access_key=)
    .replace(
      /(\b[A-Z0-9_-]*(?:token|api[_-]?key|password|passwd|secret|private[_-]?key|access[_-]?key)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"';,&]+)/gi,
      '$1<redacted>'
    )
    // Space-separated secret CLI flags (--token <val>, --api-key <val>, --password <val>, --secret <val>)
    .replace(
      /((?:^|\s)--?(?:[a-z0-9_-]*-)?(?:token|api[_-]?key|password|passwd|secret|private[_-]?key)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
      '$1<redacted>'
    )
    // Defense-in-depth for standalone high-entropy provider tokens
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '<redacted>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '<redacted>')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '<redacted>')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted>')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()

  if (sanitized.length <= limit) return sanitized
  if (limit <= 3) return sanitized.slice(0, limit)
  return `${sanitized.slice(0, limit - 3)}...`
}

/**
 * Sanitize probe error messages before recording them into NDJSON traces:
 * strips `-EncodedCommand <base64...>` payloads (replaced with
 * `-EncodedCommand <omitted>`), collapses whitespace/newlines, and truncates
 * to at most `maxLen` characters (default 240) so 5 s timeouts during Modern
 * Standby never dump ~4 KB of base64 script per probe.
 */
export function sanitizeConsoleProbeError(
  err: unknown,
  maxLen: number = CONSOLE_PROBE_ERROR_MAX_LEN
): string {
  const limit =
    Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : CONSOLE_PROBE_ERROR_MAX_LEN

  let raw: string
  if (err instanceof Error) {
    raw = err.message || err.name || 'probe-error'
  } else if (typeof err === 'string') {
    raw = err
  } else if (
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    raw = (err as { message: string }).message
  } else if (err == null) {
    raw = 'probe-error'
  } else {
    raw = String(err)
  }

  const redacted = raw
    .replace(/-EncodedCommand\s+(?:"[^"]*"|'[^']*'|\S+)/gi, '-EncodedCommand <omitted>')
    .replace(/\s+/g, ' ')
    .trim()

  const normalized = redacted.length > 0 ? redacted : 'probe-error'
  if (normalized.length <= limit) return normalized
  if (limit <= 3) return normalized.slice(0, limit)
  return `${normalized.slice(0, limit - 3)}...`
}

/**
 * Encode a PowerShell script for `powershell.exe -EncodedCommand` (UTF-16LE Base64).
 */
export function buildEncodedPowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/**
 * Decode numeric Win32 `CONIN$` / `CONOUT$` mode bitmasks into flag names and
 * diagnostic verdict (highlighting `0x0200` VT input and `0x0010` mouse input).
 */
export function decodeConsoleMode(
  conin: number | null,
  conout: number | null
): DecodedConsoleMode {
  const validIn = typeof conin === 'number' && Number.isFinite(conin) && conin >= 0
  const validOut = typeof conout === 'number' && Number.isFinite(conout) && conout >= 0
  const inVal = validIn ? (conin >>> 0) : null
  const outVal = validOut ? (conout >>> 0) : null

  const coninFlags: string[] = []
  if (inVal !== null) {
    for (const flag of CONIN_FLAG_MASKS) {
      if ((inVal & flag.mask) !== 0) coninFlags.push(flag.name)
    }
  }

  const conoutFlags: string[] = []
  if (outVal !== null) {
    for (const flag of CONOUT_FLAG_MASKS) {
      if ((outVal & flag.mask) !== 0) conoutFlags.push(flag.name)
    }
  }

  const vtInput0200 = inVal === null ? null : (inVal & CONIN_BIT_VT_INPUT) !== 0
  const mouseInput0010 = inVal === null ? null : (inVal & CONIN_BIT_MOUSE_INPUT) !== 0

  let verdict: ConsoleModeVerdict
  if (inVal === null) {
    verdict = 'unavailable'
  } else if (!vtInput0200) {
    verdict = 'vt-input-cleared'
  } else if (mouseInput0010) {
    verdict = 'mouse-input-set'
  } else {
    verdict = 'ok'
  }

  return {
    coninHex: inVal === null ? null : `0x${inVal.toString(16).toUpperCase().padStart(4, '0')}`,
    conoutHex: outVal === null ? null : `0x${outVal.toString(16).toUpperCase().padStart(4, '0')}`,
    coninFlags,
    conoutFlags,
    vtInput0200,
    mouseInput0010,
    verdict
  }
}

/**
 * Parse and validate JSON output produced by the batched Windows PowerShell
 * console-mode probe worker. Never throws on malformed/empty input.
 */
export function parseConsoleProbeOutput(rawJson: string): ConsoleProbeRawEntry[] {
  if (typeof rawJson !== 'string') return []
  const trimmed = rawJson.trim().replace(/^\uFEFF/, '')
  if (!trimmed) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }

  const items = Array.isArray(parsed) ? parsed : [parsed]
  const results: ConsoleProbeRawEntry[] = []

  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const pid = typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0
      ? rec.pid
      : null
    if (pid === null) continue

    const conin = rec.coninOk === true && typeof rec.coninMode === 'number' && Number.isFinite(rec.coninMode)
      ? (rec.coninMode >>> 0)
      : (typeof rec.conin === 'number' && Number.isFinite(rec.conin) ? (rec.conin >>> 0) : null)
    const conout = rec.conoutOk === true && typeof rec.conoutMode === 'number' && Number.isFinite(rec.conoutMode)
      ? (rec.conoutMode >>> 0)
      : (typeof rec.conout === 'number' && Number.isFinite(rec.conout) ? (rec.conout >>> 0) : null)

    const rawAttached = Array.isArray(rec.attached) ? rec.attached : []
    const attached: RootCauseDiagConsoleProbeAttachedProcess[] = []
    for (const proc of rawAttached) {
      if (!proc || typeof proc !== 'object') continue
      const p = proc as Record<string, unknown>
      if (typeof p.pid !== 'number' || !Number.isInteger(p.pid) || p.pid <= 0) continue
      const name = typeof p.name === 'string' && p.name.length > 0 ? p.name : 'unknown'
      const cmd = typeof p.cmd === 'string' ? sanitizeConsoleProcessCommandLine(p.cmd) : ''
      attached.push(cmd.length > 0 ? { pid: p.pid, name, cmd } : { pid: p.pid, name })
    }

    results.push({
      pid,
      ok: rec.ok === true && conin !== null,
      attachError: typeof rec.attachError === 'number' && Number.isFinite(rec.attachError) ? rec.attachError : 0,
      conin,
      conout,
      coninError: typeof rec.coninError === 'number' && Number.isFinite(rec.coninError) ? rec.coninError : 0,
      conoutError: typeof rec.conoutError === 'number' && Number.isFinite(rec.conoutError) ? rec.conoutError : 0,
      attached,
      ...(typeof rec.error === 'string' && rec.error.length > 0 ? { error: rec.error } : {})
    })
  }

  return results
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''")
}

// Embedded strictly read-only PowerShell worker template (no shipped resource
// file). Uses .NET P/Invoke to kernel32.dll ONLY for FreeConsole,
// AttachConsole, CreateFileW(GENERIC_READ), GetConsoleMode,
// GetConsoleProcessList, CloseHandle. NEVER calls SetConsoleMode.
const WINDOWS_CONSOLE_MODE_PROBE_BODY = String.raw`
$ErrorActionPreference = 'Stop'
$cs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class OnwardReadOnlyConsoleProbe
{
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeConsole();

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    public sealed class RawResult
    {
        public uint Pid;
        public bool Ok;
        public int AttachError;
        public bool ConInOk;
        public uint ConInMode;
        public int ConInError;
        public bool ConOutOk;
        public uint ConOutMode;
        public int ConOutError;
        public uint[] AttachedPids;
    }

    public static RawResult ProbeOne(uint pid)
    {
        var res = new RawResult { Pid = pid, AttachedPids = new uint[0] };
        uint selfPid = GetCurrentProcessId();
        FreeConsole();
        if (!AttachConsole(pid))
        {
            res.AttachError = Marshal.GetLastWin32Error();
            return res;
        }
        try
        {
            IntPtr hIn = CreateFileW("CONIN$", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (hIn != INVALID_HANDLE_VALUE)
            {
                try
                {
                    uint mode;
                    if (GetConsoleMode(hIn, out mode))
                    {
                        res.ConInOk = true;
                        res.ConInMode = mode;
                    }
                    else
                    {
                        res.ConInError = Marshal.GetLastWin32Error();
                    }
                }
                finally
                {
                    CloseHandle(hIn);
                }
            }
            else
            {
                res.ConInError = Marshal.GetLastWin32Error();
            }

            IntPtr hOut = CreateFileW("CONOUT$", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
            if (hOut != INVALID_HANDLE_VALUE)
            {
                try
                {
                    uint mode;
                    if (GetConsoleMode(hOut, out mode))
                    {
                        res.ConOutOk = true;
                        res.ConOutMode = mode;
                    }
                    else
                    {
                        res.ConOutError = Marshal.GetLastWin32Error();
                    }
                }
                finally
                {
                    CloseHandle(hOut);
                }
            }
            else
            {
                res.ConOutError = Marshal.GetLastWin32Error();
            }

            uint[] buf = new uint[64];
            uint count = GetConsoleProcessList(buf, (uint)buf.Length);
            if (count > (uint)buf.Length && count <= 1024)
            {
                buf = new uint[count];
                count = GetConsoleProcessList(buf, (uint)buf.Length);
            }
            var list = new List<uint>();
            uint limit = Math.Min(count, (uint)buf.Length);
            for (uint i = 0; i < limit; i++)
            {
                if (buf[i] != 0 && buf[i] != selfPid)
                {
                    list.Add(buf[i]);
                }
            }
            res.AttachedPids = list.ToArray();
            res.Ok = res.ConInOk;
        }
        finally
        {
            FreeConsole();
        }
        return res;
    }

    public static string ResolveProcessName(uint pid)
    {
        try
        {
            using (var p = Process.GetProcessById((int)pid))
            {
                return string.IsNullOrEmpty(p.ProcessName) ? "unknown" : p.ProcessName;
            }
        }
        catch
        {
            return "unknown";
        }
    }
}
'@

$results = @()
try {
    Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop
    $rawEntries = @()
    $pidsNeedingCmd = @{}
    foreach ($p in $TargetPids) {
        $r = [OnwardReadOnlyConsoleProbe]::ProbeOne([uint32]$p)
        $attached = @()
        foreach ($ap in $r.AttachedPids) {
            $attached += [ordered]@{
                pid  = [int]$ap
                name = [OnwardReadOnlyConsoleProbe]::ResolveProcessName([uint32]$ap)
            }
        }
        $vtInputCleared = [bool]($r.ConInOk -and (($r.ConInMode -band 0x0200) -eq 0))
        if ($vtInputCleared) {
            foreach ($ap in $r.AttachedPids) {
                $pidsNeedingCmd[[int]$ap] = $true
            }
        }
        $rawEntries += [ordered]@{
            pid            = [int]$r.Pid
            ok             = [bool]$r.Ok
            attachError    = [int]$r.AttachError
            coninOk        = [bool]$r.ConInOk
            coninMode      = [uint32]$r.ConInMode
            coninError     = [int]$r.ConInError
            conoutOk       = [bool]$r.ConOutOk
            conoutMode     = [uint32]$r.ConOutMode
            conoutError    = [int]$r.ConOutError
            attached       = @($attached)
            vtInputCleared = $vtInputCleared
        }
    }

    $cmdByPid = @{}
    if ($pidsNeedingCmd.Count -gt 0) {
        try {
            $pidList = @($pidsNeedingCmd.Keys)
            for ($offset = 0; $offset -lt $pidList.Count; $offset += 25) {
                $end = [Math]::Min($offset + 24, $pidList.Count - 1)
                $filterParts = @()
                for ($i = $offset; $i -le $end; $i++) {
                    $filterParts += "ProcessId=$($pidList[$i])"
                }
                $filter = $filterParts -join ' OR '
                $cimProcs = Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,CommandLine -ErrorAction SilentlyContinue
                foreach ($cp in $cimProcs) {
                    if ($null -ne $cp -and $null -ne $cp.ProcessId -and -not [string]::IsNullOrEmpty($cp.CommandLine)) {
                        $cmdByPid[[int]$cp.ProcessId] = [string]$cp.CommandLine
                    }
                }
            }
        } catch {
            # Best-effort read-only CIM lookup after FreeConsole(); never fail console-mode reporting.
        }
    }

    foreach ($entry in $rawEntries) {
        if ($entry.vtInputCleared -and $cmdByPid.Count -gt 0) {
            foreach ($att in $entry.attached) {
                $apId = [int]$att.pid
                if ($cmdByPid.ContainsKey($apId)) {
                    $att['cmd'] = $cmdByPid[$apId]
                }
            }
        }
        $entry.Remove('vtInputCleared')
        $results += $entry
    }
} catch {
    $errMsg = $_.Exception.Message
    foreach ($p in $TargetPids) {
        $results += [ordered]@{
            pid      = [int]$p
            ok       = $false
            attached = @()
            error    = $errMsg
        }
    }
}

$json = ConvertTo-Json -InputObject @($results) -Depth 5 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
`

/**
 * Build the complete PowerShell script body for a batch of PIDs and output file.
 */
export function buildConsoleModeProbeScript(pids: readonly number[], outFile: string): string {
  const validPids = Array.from(
    new Set(pids.filter((p) => Number.isInteger(p) && p > 0))
  )
  const pidListLiteral = validPids.join(',')
  const escapedOutFile = escapePowerShellSingleQuoted(outFile)
  return `$TargetPids = @(${pidListLiteral})\n$OutFile = '${escapedOutFile}'\n${WINDOWS_CONSOLE_MODE_PROBE_BODY}`
}

function resolveWindowsPowerShellPath(): string {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  return join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Run a single batched read-only Windows console-mode probe for the given PTY
 * targets. No-op on non-`win32` or empty target list.
 */
export async function probeWindowsConsoleModesBatch(
  targets: readonly ConsoleProbeTarget[],
  trigger: string,
  options?: ConsoleProbeRunOptions
): Promise<RootCauseDiagConsoleProbeRecord[]> {
  if (process.platform !== 'win32') return []
  const validTargets = targets.filter((t) => Number.isInteger(t.ptyPid) && t.ptyPid > 0)
  if (validTargets.length === 0) return []

  const outFile = join(tmpdir(), `onward-rcd-conmode-${process.pid}-${randomUUID()}.json`)
  const script = buildConsoleModeProbeScript(
    validTargets.map((t) => t.ptyPid),
    outFile
  )
  const encoded = buildEncodedPowerShellCommand(script)
  const psPath = options?.powershellPath || resolveWindowsPowerShellPath()
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  try {
    const execErr = await new Promise<Error | null>((resolve) => {
      execFile(
        psPath,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024
        },
        (error) => {
          resolve(error ?? null)
        }
      )
    })

    let rawJson = ''
    try {
      rawJson = readFileSync(outFile, 'utf8')
    } catch {
      rawJson = ''
    }

    const parsed = parseConsoleProbeOutput(rawJson)
    const byPid = new Map<number, ConsoleProbeRawEntry>()
    for (const entry of parsed) {
      byPid.set(entry.pid, entry)
    }

    const now = Date.now()
    return validTargets.map((target) => {
      const entry = byPid.get(target.ptyPid)
      if (!entry) {
        return {
          terminalId: target.terminalId,
          ptyPid: target.ptyPid,
          conin: null,
          conout: null,
          vtInput0200: null,
          mouseInput0010: null,
          attached: [],
          trigger,
          ts: now,
          error: execErr ? sanitizeConsoleProbeError(execErr) : 'no-probe-output'
        }
      }
      const decoded = decodeConsoleMode(entry.conin, entry.conout)
      return {
        terminalId: target.terminalId,
        ptyPid: target.ptyPid,
        conin: entry.conin,
        conout: entry.conout,
        vtInput0200: decoded.vtInput0200,
        mouseInput0010: decoded.mouseInput0010,
        attached: entry.attached,
        trigger,
        ts: now,
        ...(entry.error
          ? { error: sanitizeConsoleProbeError(entry.error) }
          : entry.attachError !== 0
            ? { error: `attach-console-err-${entry.attachError}` }
            : !entry.ok
              ? { error: `conin-err-${entry.coninError}` }
              : {})
      }
    })
  } finally {
    try {
      unlinkSync(outFile)
    } catch {
      // ignore missing/already-removed temp file
    }
  }
}

export interface ConsoleModeProbeCoordinatorOptions {
  platform?: NodeJS.Platform
  listTargets: () => ConsoleProbeTarget[]
  onProbeResult: (record: RootCauseDiagConsoleProbeRecord) => void
  runBatch?: (
    targets: readonly ConsoleProbeTarget[],
    trigger: string
  ) => Promise<RootCauseDiagConsoleProbeRecord[]>
}

/**
 * Single-flight coalescing coordinator for Windows console-mode probes.
 * Ensures at most ONE probe subprocess is in flight at any time; overlapping
 * triggers coalesce into a single follow-up probe once the current one finishes.
 */
export class WindowsConsoleModeProbeCoordinator {
  private readonly platform: NodeJS.Platform
  private readonly listTargets: () => ConsoleProbeTarget[]
  private readonly onProbeResult: (record: RootCauseDiagConsoleProbeRecord) => void
  private readonly runBatch: (
    targets: readonly ConsoleProbeTarget[],
    trigger: string
  ) => Promise<RootCauseDiagConsoleProbeRecord[]>

  private inFlight: Promise<void> | null = null
  private pendingTrigger: string | null = null
  private disposed = false
  private readonly lastProbeByTerminal = new Map<string, RootCauseDiagConsoleProbeRecord>()

  constructor(options: ConsoleModeProbeCoordinatorOptions) {
    this.platform = options.platform ?? process.platform
    this.listTargets = options.listTargets
    this.onProbeResult = options.onProbeResult
    this.runBatch = options.runBatch ?? ((targets, trigger) => probeWindowsConsoleModesBatch(targets, trigger))
  }

  isSupported(): boolean {
    return this.platform === 'win32'
  }

  triggerProbe(trigger: string): void {
    if (this.disposed || !this.isSupported()) return
    if (this.inFlight) {
      // Coalesce overlapping triggers; never let a background 15 s periodic
      // poll overwrite an already-queued explicit trigger.
      if (this.pendingTrigger === null || this.pendingTrigger === 'periodic-15s' || trigger !== 'periodic-15s') {
        this.pendingTrigger = trigger
      }
      return
    }
    this.startRun(trigger)
  }

  private startRun(trigger: string): void {
    const targets = this.listTargets().filter((t) => Number.isInteger(t.ptyPid) && t.ptyPid > 0)
    if (targets.length === 0) return

    this.inFlight = this.runBatch(targets, trigger)
      .then((records) => {
        if (this.disposed) return
        for (const rec of records) {
          this.lastProbeByTerminal.set(rec.terminalId, rec)
          this.onProbeResult(rec)
        }
      })
      .catch(() => {
        // Best-effort diagnostics must never crash main process.
      })
      .finally(() => {
        this.inFlight = null
        if (!this.disposed && this.pendingTrigger !== null) {
          const next = this.pendingTrigger
          this.pendingTrigger = null
          this.startRun(next)
        }
      })
  }

  clearTerminal(terminalId: string): void {
    this.lastProbeByTerminal.delete(terminalId)
  }

  getLastProbeSnapshot(): Record<string, RootCauseDiagConsoleProbeRecord> {
    const out: Record<string, RootCauseDiagConsoleProbeRecord> = {}
    for (const [id, rec] of this.lastProbeByTerminal) {
      out[id] = rec
    }
    return out
  }

  dispose(): void {
    this.disposed = true
    this.pendingTrigger = null
    this.lastProbeByTerminal.clear()
  }
}

export interface WindowsConsoleInputRestoreOptions extends ConsoleProbeRunOptions {
  /**
   * Optional list of interactive prompt/auth process patterns (exact base names
   * like `ssh.exe` or prefix wildcards like `pinentry*.exe` / `git-credential-*.exe`)
   * checked atomically while attached to the console right before `SetConsoleMode`.
   */
  blockingProcessNames?: readonly string[]
}

export interface WindowsConsoleInputRestoreResult {
  ok: boolean
  healed: boolean
  prevConin: number | null
  nextConin: number | null
  targetConin: number
  reason: string
  attached: RootCauseDiagConsoleProbeAttachedProcess[]
  error?: string
}

// Separate single-shot CAS-guarded PowerShell worker used ONLY by
// `restoreWindowsConsoleInputMode`. Keeps `WINDOWS_CONSOLE_MODE_PROBE_BODY`
// strictly read-only.
const WINDOWS_CONSOLE_INPUT_RESTORE_BODY = String.raw`
$ErrorActionPreference = 'Stop'
$cs = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class OnwardConinModeRestorer
{
    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeConsole();

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    public sealed class RestoreResult
    {
        public bool Ok;
        public bool Healed;
        public bool PrevOk;
        public uint PrevConin;
        public bool NextOk;
        public uint NextConin;
        public uint TargetConin;
        public int Win32Error;
        public string Reason;
        public uint[] AttachedPids;
        public string[] AttachedNames;
    }

    private static string ResolveProcessName(uint pid)
    {
        try
        {
            using (var p = Process.GetProcessById((int)pid))
            {
                return string.IsNullOrEmpty(p.ProcessName) ? "unknown" : p.ProcessName;
            }
        }
        catch
        {
            return "unknown";
        }
    }

    private static bool IsBlockingProcess(string name, string[] exact, string[] prefixes)
    {
        if (string.IsNullOrEmpty(name)) return false;
        string norm = name.Trim().ToLowerInvariant();
        if (norm.EndsWith(".exe")) norm = norm.Substring(0, norm.Length - 4);
        if (exact != null)
        {
            for (int i = 0; i < exact.Length; i++)
            {
                if (norm == exact[i]) return true;
            }
        }
        if (prefixes != null)
        {
            for (int i = 0; i < prefixes.Length; i++)
            {
                if (prefixes[i].Length > 0 && norm.StartsWith(prefixes[i])) return true;
            }
        }
        return false;
    }

    public static RestoreResult RestoreOne(uint pid, uint targetMode, string[] blockingExact, string[] blockingPrefixes)
    {
        var res = new RestoreResult
        {
            TargetConin = targetMode,
            Reason = "unknown",
            AttachedPids = new uint[0],
            AttachedNames = new string[0]
        };

        if ((targetMode & ENABLE_VIRTUAL_TERMINAL_INPUT) == 0 || targetMode > 0xFFFF)
        {
            res.Reason = "invalid-target-mode";
            return res;
        }

        uint selfPid = GetCurrentProcessId();
        FreeConsole();
        if (!AttachConsole(pid))
        {
            res.Win32Error = Marshal.GetLastWin32Error();
            res.Reason = "attach-failed";
            return res;
        }

        try
        {
            uint[] buf = new uint[64];
            uint count = GetConsoleProcessList(buf, (uint)buf.Length);
            if (count > (uint)buf.Length && count <= 1024)
            {
                buf = new uint[count];
                count = GetConsoleProcessList(buf, (uint)buf.Length);
            }
            var pidList = new List<uint>();
            var nameList = new List<string>();
            uint limit = Math.Min(count, (uint)buf.Length);
            bool hasBlockingChild = false;
            for (uint i = 0; i < limit; i++)
            {
                if (buf[i] != 0 && buf[i] != selfPid)
                {
                    pidList.Add(buf[i]);
                    string procName = ResolveProcessName(buf[i]);
                    nameList.Add(procName);
                    if (!hasBlockingChild && IsBlockingProcess(procName, blockingExact, blockingPrefixes))
                    {
                        hasBlockingChild = true;
                    }
                }
            }
            res.AttachedPids = pidList.ToArray();
            res.AttachedNames = nameList.ToArray();

            IntPtr hIn = CreateFileW(
                "CONIN$",
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                IntPtr.Zero,
                OPEN_EXISTING,
                0,
                IntPtr.Zero);
            if (hIn == INVALID_HANDLE_VALUE)
            {
                res.Win32Error = Marshal.GetLastWin32Error();
                res.Reason = "conin-open-failed";
                return res;
            }

            try
            {
                uint prevMode;
                if (!GetConsoleMode(hIn, out prevMode))
                {
                    res.Win32Error = Marshal.GetLastWin32Error();
                    res.Reason = "conin-read-failed";
                    return res;
                }
                res.PrevOk = true;
                res.PrevConin = prevMode;

                // Atomic CAS-like guard #1: ONLY restore if CONIN$ is STILL 0x0000.
                if (prevMode != 0)
                {
                    res.Ok = true;
                    res.Healed = false;
                    res.NextOk = true;
                    res.NextConin = prevMode;
                    res.Reason = "conin-not-zero";
                    return res;
                }

                // Atomic TOCTOU guard #2: abort if a blocking interactive child attached.
                if (hasBlockingChild)
                {
                    res.Ok = true;
                    res.Healed = false;
                    res.NextOk = true;
                    res.NextConin = prevMode;
                    res.Reason = "blocking-child-attached";
                    return res;
                }

                if (!SetConsoleMode(hIn, targetMode))
                {
                    res.Win32Error = Marshal.GetLastWin32Error();
                    res.Reason = "set-mode-failed";
                    return res;
                }

                uint nextMode;
                if (!GetConsoleMode(hIn, out nextMode))
                {
                    res.Win32Error = Marshal.GetLastWin32Error();
                    res.Reason = "verify-failed";
                    return res;
                }
                res.NextOk = true;
                res.NextConin = nextMode;
                if ((nextMode & ENABLE_VIRTUAL_TERMINAL_INPUT) == 0)
                {
                    res.Reason = "verify-failed";
                    return res;
                }

                res.Ok = true;
                res.Healed = true;
                res.Reason = "healed";
                return res;
            }
            finally
            {
                CloseHandle(hIn);
            }
        }
        finally
        {
            FreeConsole();
        }
    }
}
'@

$result = [ordered]@{
    ok          = $false
    healed      = $false
    prevOk      = $false
    prevConin   = 0
    nextOk      = $false
    nextConin   = 0
    targetConin = [uint32]$TargetConin
    win32Error  = 0
    reason      = 'unknown'
    attached    = @()
}
try {
    Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop
    $r = [OnwardConinModeRestorer]::RestoreOne([uint32]$TargetPid, [uint32]$TargetConin, [string[]]$BlockingExact, [string[]]$BlockingPrefixes)
    $attached = @()
    for ($i = 0; $i -lt $r.AttachedPids.Length; $i++) {
        $attached += [ordered]@{
            pid  = [int]$r.AttachedPids[$i]
            name = [string]$r.AttachedNames[$i]
        }
    }
    $result = [ordered]@{
        ok          = [bool]$r.Ok
        healed      = [bool]$r.Healed
        prevOk      = [bool]$r.PrevOk
        prevConin   = [uint32]$r.PrevConin
        nextOk      = [bool]$r.NextOk
        nextConin   = [uint32]$r.NextConin
        targetConin = [uint32]$r.TargetConin
        win32Error  = [int]$r.Win32Error
        reason      = [string]$r.Reason
        attached    = @($attached)
    }
} catch {
    $result.reason = 'exec-error'
    $result['error'] = $_.Exception.Message
}

$json = ConvertTo-Json -InputObject $result -Depth 5 -Compress
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.UTF8Encoding]::new($false))
`

function splitBlockingProcessPatterns(patterns: readonly string[] | undefined): {
  exact: string[]
  prefixes: string[]
} {
  if (!patterns || patterns.length === 0) return { exact: [], prefixes: [] }
  const exactSet = new Set<string>()
  const prefixSet = new Set<string>()
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue
    const base = raw.replace(/^.*[/\\]/, '').trim().toLowerCase()
    if (!base) continue
    const withoutExe = base.endsWith('.exe') ? base.slice(0, -4) : base
    if (withoutExe.endsWith('*')) {
      const prefix = withoutExe.slice(0, -1)
      if (prefix && /^[a-z0-9._-]+$/.test(prefix)) {
        prefixSet.add(prefix)
      }
    } else if (/^[a-z0-9._-]+$/.test(withoutExe)) {
      exactSet.add(withoutExe)
    }
  }
  return {
    exact: Array.from(exactSet),
    prefixes: Array.from(prefixSet)
  }
}

/**
 * Build the single-shot CAS-guarded PowerShell script that atomically
 * re-verifies `CONIN$ === 0x0000` (and no blocking interactive child attached)
 * right before calling `SetConsoleMode(CONIN$, targetConin)` and re-reading
 * `GetConsoleMode`.
 */
export function buildConsoleInputRestoreScript(
  pid: number,
  targetConin: number,
  outFile: string,
  blockingProcessNames?: readonly string[]
): string {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : 0
  const safeTarget =
    Number.isInteger(targetConin) && targetConin >= 0 && targetConin <= 0xffff
      ? targetConin
      : DEFAULT_WINDOWS_TUI_CONIN_MODE
  const escapedOutFile = escapePowerShellSingleQuoted(outFile)
  const { exact, prefixes } = splitBlockingProcessPatterns(blockingProcessNames)
  const exactLiteral = exact.map((n) => `'${escapePowerShellSingleQuoted(n)}'`).join(',')
  const prefixLiteral = prefixes.map((n) => `'${escapePowerShellSingleQuoted(n)}'`).join(',')
  return (
    `$TargetPid = ${safePid}\n` +
    `$TargetConin = ${safeTarget}\n` +
    `$OutFile = '${escapedOutFile}'\n` +
    `$BlockingExact = [string[]]@(${exactLiteral})\n` +
    `$BlockingPrefixes = [string[]]@(${prefixLiteral})\n` +
    WINDOWS_CONSOLE_INPUT_RESTORE_BODY
  )
}

/**
 * Parse and validate JSON output produced by `buildConsoleInputRestoreScript`.
 * Never throws on malformed or empty input.
 */
export function parseConsoleInputRestoreOutput(
  rawJson: string,
  fallbackTargetConin: number = DEFAULT_WINDOWS_TUI_CONIN_MODE
): WindowsConsoleInputRestoreResult {
  const fallback: WindowsConsoleInputRestoreResult = {
    ok: false,
    healed: false,
    prevConin: null,
    nextConin: null,
    targetConin: fallbackTargetConin,
    reason: 'no-output',
    attached: []
  }
  if (typeof rawJson !== 'string') return fallback
  const trimmed = rawJson.trim().replace(/^\uFEFF/, '')
  if (!trimmed) return fallback

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return fallback
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback

  const rec = parsed as Record<string, unknown>
  const targetConin =
    typeof rec.targetConin === 'number' && Number.isFinite(rec.targetConin) && rec.targetConin >= 0
      ? (rec.targetConin >>> 0)
      : fallbackTargetConin
  const prevConin =
    rec.prevOk === true && typeof rec.prevConin === 'number' && Number.isFinite(rec.prevConin)
      ? (rec.prevConin >>> 0)
      : (typeof rec.prevConin === 'number' && Number.isFinite(rec.prevConin) && rec.prevOk !== false
        ? (rec.prevConin >>> 0)
        : null)
  const nextConin =
    rec.nextOk === true && typeof rec.nextConin === 'number' && Number.isFinite(rec.nextConin)
      ? (rec.nextConin >>> 0)
      : (typeof rec.nextConin === 'number' && Number.isFinite(rec.nextConin) && rec.nextOk !== false
        ? (rec.nextConin >>> 0)
        : null)

  const rawAttached = Array.isArray(rec.attached) ? rec.attached : []
  const attached: RootCauseDiagConsoleProbeAttachedProcess[] = []
  for (const proc of rawAttached) {
    if (!proc || typeof proc !== 'object') continue
    const p = proc as Record<string, unknown>
    if (typeof p.pid !== 'number' || !Number.isInteger(p.pid) || p.pid <= 0) continue
    const name = typeof p.name === 'string' && p.name.length > 0 ? p.name : 'unknown'
    attached.push({ pid: p.pid, name })
  }

  const verifiedHealed =
    rec.healed === true &&
    nextConin !== null &&
    (nextConin & CONIN_BIT_VT_INPUT) !== 0
  const reason =
    typeof rec.reason === 'string' && rec.reason.length > 0
      ? rec.reason
      : (verifiedHealed ? 'healed' : 'unknown')
  const sanitizedErr = typeof rec.error === 'string' && rec.error.length > 0
    ? sanitizeConsoleProbeError(rec.error)
    : undefined

  return {
    ok: rec.ok === true,
    healed: verifiedHealed,
    prevConin,
    nextConin,
    targetConin,
    reason: rec.healed === true && !verifiedHealed ? 'verify-failed' : reason,
    attached,
    ...(sanitizedErr ? { error: sanitizedErr } : {})
  }
}

/**
 * Single-shot surgical Windows `CONIN$` restore with an atomic CAS-like guard:
 * attaches to `pid`'s console, verifies `GetConsoleMode(CONIN$) === 0` (and
 * optionally that no blocking interactive child attached in the TOCTOU gap),
 * calls `SetConsoleMode(CONIN$, targetConin)` (must carry `0x0200`), and
 * re-reads `GetConsoleMode` to verify `vtInput0200 === true`.
 *
 * Strictly a no-op on non-`win32` platforms.
 */
export async function restoreWindowsConsoleInputMode(
  pid: number,
  targetConin: number = DEFAULT_WINDOWS_TUI_CONIN_MODE,
  options?: WindowsConsoleInputRestoreOptions
): Promise<WindowsConsoleInputRestoreResult> {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      healed: false,
      prevConin: null,
      nextConin: null,
      targetConin,
      reason: 'non-win32',
      attached: []
    }
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      ok: false,
      healed: false,
      prevConin: null,
      nextConin: null,
      targetConin,
      reason: 'invalid-pid',
      attached: []
    }
  }
  if (
    !Number.isInteger(targetConin) ||
    targetConin < 0 ||
    targetConin > 0xffff ||
    (targetConin & CONIN_BIT_VT_INPUT) === 0
  ) {
    return {
      ok: false,
      healed: false,
      prevConin: null,
      nextConin: null,
      targetConin,
      reason: 'invalid-target-mode',
      attached: []
    }
  }

  const outFile = join(tmpdir(), `onward-conin-heal-${process.pid}-${randomUUID()}.json`)
  const script = buildConsoleInputRestoreScript(
    pid,
    targetConin,
    outFile,
    options?.blockingProcessNames
  )
  const encoded = buildEncodedPowerShellCommand(script)
  const psPath = options?.powershellPath || resolveWindowsPowerShellPath()
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  try {
    const execErr = await new Promise<Error | null>((resolve) => {
      execFile(
        psPath,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024
        },
        (error) => {
          resolve(error ?? null)
        }
      )
    })

    let rawJson = ''
    try {
      rawJson = readFileSync(outFile, 'utf8')
    } catch {
      rawJson = ''
    }

    if (!rawJson.trim()) {
      return {
        ok: false,
        healed: false,
        prevConin: null,
        nextConin: null,
        targetConin,
        reason: execErr ? 'exec-error' : 'no-output',
        attached: [],
        ...(execErr ? { error: sanitizeConsoleProbeError(execErr) } : {})
      }
    }

    const parsed = parseConsoleInputRestoreOutput(rawJson, targetConin)
    if (execErr && !parsed.ok && !parsed.error) {
      return {
        ...parsed,
        error: sanitizeConsoleProbeError(execErr)
      }
    }
    return parsed
  } finally {
    try {
      unlinkSync(outFile)
    } catch {
      // ignore missing/already-removed temp file
    }
  }
}
