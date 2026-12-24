/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Long-running `git cat-file --batch` per repo (Phase A of the EDR
 * spawn-reduction plan).
 *
 * Thin production singleton wiring {@link GitCatFileBatchManager} from
 * `./git-cat-file-batch-core.ts` to `git-utils` (`getReadonlyExecEnv`,
 * `dubiousOwnershipFallbackTracker`) and `performanceTrace`.
 */

import {
  getReadonlyExecEnv,
  lookupKnownDubiousOwnershipRoot,
  notifyDubiousOwnershipFallback
} from './git-utils'
import {
  GitCatFileBatchManager,
  isHeadObjectRef,
  REMOTE_BATCH_IDLE_TTL_MS
} from './git-cat-file-batch-core'
import { isRemoteNetworkPath, resolveWindowsSmbUncPath } from './git-smb-compat'
import { gitRuntimeManager } from './git-runtime-manager'
import { performanceTrace } from './performance-trace'
import { PERF_TRACE_EVENT } from '../../src/utils/perf-trace-names'

export type { CatFileBatchResult } from './git-cat-file-batch-core'
export { isHeadObjectRef, REMOTE_BATCH_IDLE_TTL_MS } from './git-cat-file-batch-core'
export { isMutableIndexRef, shouldRespawnForIndexGeneration } from './git-cat-file-ref'

export const gitCatFileBatch = new GitCatFileBatchManager({
  getEnv: () => getReadonlyExecEnv(),
  resolveSmbUncPath: (repoRoot) => resolveWindowsSmbUncPath(repoRoot),
  isRemoteRepo: (repoRoot) => isRemoteNetworkPath(repoRoot),
  remoteIdleTtlMs: REMOTE_BATCH_IDLE_TTL_MS,
  lookupKnownDubiousRoot: (repoRoot, uncPath) =>
    lookupKnownDubiousOwnershipRoot(repoRoot, uncPath),
  onDubiousOwnershipFallback: (canonicalRoot, aliases) => {
    notifyDubiousOwnershipFallback(canonicalRoot, aliases)
  },
  onSpawned: ({ repoRoot, platform }) => {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_BATCH_SPAWNED, {
      repoRoot,
      platform
    })
  },
  onProcessExited: ({ repoRoot, reason, code, signal, message, idleTtlMs }) => {
    if (reason === 'error') {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_BATCH_PROCESS_EXITED, {
        repoRoot,
        reason: 'error',
        message: message ?? ''
      })
      return
    }
    if (reason === 'idle-ttl') {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_BATCH_PROCESS_EXITED, {
        repoRoot,
        reason: 'idle-ttl',
        idleTtlMs: idleTtlMs ?? REMOTE_BATCH_IDLE_TTL_MS
      })
      return
    }
    if (reason === 'head-missing-recycle') {
      performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_BATCH_PROCESS_EXITED, {
        repoRoot,
        reason: 'head-missing-recycle'
      })
      return
    }
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_BATCH_PROCESS_EXITED, {
      repoRoot,
      reason: 'exit',
      code: code ?? -1,
      signal: signal ?? ''
    })
  },
  onDubiousFallbackTrace: ({ repoRoot, ok }) => {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_DUBIOUS_OWNERSHIP_FALLBACK, {
      subcommand: 'cat-file',
      repoRoot: repoRoot.slice(0, 512),
      ok
    })
  },
  onIndexRefBatched: ({ repoRoot, action, spawnedToken, requestToken }) => {
    performanceTrace.record(PERF_TRACE_EVENT.MAIN_GIT_CATFILE_INDEX_REF_BATCHED, {
      repoRoot,
      action,
      ...(spawnedToken !== undefined ? { spawnedToken } : {}),
      requestToken
    })
  }
})

// Ensure local and remote `git cat-file --batch` children are terminated as
// soon as shutdown begins so Windows folder `cwd` handles are never held past
// app quit or worker teardown.
gitRuntimeManager.registerShutdownHook(() => {
  gitCatFileBatch.disposeAll()
})
