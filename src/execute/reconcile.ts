import type { RepositoryProvider } from '../types/provider'
import type { SyncState } from '../types/sync-state'
import type { PendingOp } from './types'
import { operationSignature } from '../core/operations'
import { loadQueueSourcesView } from '../core/queue-sources'
import { mutateQueueState } from '../core/queue-state'
import { reconcileExecutionJournal, reconcileExecutionJournalFromSync } from './journal'

export interface ReconcileInterruptedOptions {
  storageDirAbsolute: string
  executeFilePath: string
  provider?: RepositoryProvider
  syncState?: SyncState
  includeNeedsReview?: boolean
  numbers?: Set<number>
}

export interface ReconcileInterruptedResult {
  appliedKeys: Set<string>
  needsReview: Map<string, string>
  changed: boolean
  removedOps: PendingOp[]
}

export async function reconcileInterruptedOperations(
  options: ReconcileInterruptedOptions,
): Promise<ReconcileInterruptedResult> {
  const journalOptions = {
    includeNeedsReview: options.includeNeedsReview,
    numbers: options.numbers,
  }
  const result = options.syncState
    ? await reconcileExecutionJournalFromSync(options.storageDirAbsolute, options.syncState, journalOptions)
    : options.provider
      ? await reconcileExecutionJournal(options.storageDirAbsolute, options.provider, journalOptions)
      : { appliedKeys: new Set<string>(), needsReview: new Map<string, string>(), changed: false }

  const removedOps = result.appliedKeys.size
    ? await removeAppliedOperations({
        storageDirAbsolute: options.storageDirAbsolute,
        executeFilePath: options.executeFilePath,
        appliedKeys: result.appliedKeys,
        syncState: options.syncState,
      })
    : []

  return {
    ...result,
    changed: result.changed || removedOps.length > 0,
    removedOps,
  }
}

async function removeAppliedOperations(options: {
  storageDirAbsolute: string
  executeFilePath: string
  appliedKeys: Set<string>
  syncState?: SyncState
}): Promise<PendingOp[]> {
  const view = await loadQueueSourcesView({
    storageDirAbsolute: options.storageDirAbsolute,
    executeFilePath: options.executeFilePath,
    syncState: options.syncState,
    ymlErrors: 'warn',
  })
  const removedOps: PendingOp[] = []
  const remaining = new Set<number>()
  for (const [index, item] of view.merged.entries()) {
    if (options.appliedKeys.has(operationSignature(item.op)))
      removedOps.push(item.op)
    else
      remaining.add(index)
  }
  if (removedOps.length > 0)
    await view.writeRemaining(remaining)

  await mutateQueueState(options.storageDirAbsolute, (state) => {
    for (const key of options.appliedKeys) {
      delete state.journal[key]
      delete state.snapshots[key]
    }
  })
  return removedOps
}
