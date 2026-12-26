import type { OperationEvaluation, RepoLabelInfo } from '../core/operation-evaluate'
import type { LocatedOperation } from '../core/operations'
import type { OperationSnapshot } from '../core/queue-state'
import type { PendingOp } from '../execute/types'
import type { QueueEntry, QueueState } from './types'
import { hash } from 'ohash'
import { currentItemFromTracked, evaluateOperation, evaluateRepoLabelOperation, normalizeRepoLabels } from '../core/operation-evaluate'
import { operationSignature } from '../core/operations'
import { loadQueueSourcesView } from '../core/queue-sources'
import { loadQueueState } from '../core/queue-state'
import { toPublicSourceConflictGroup } from '../core/source-conflicts'
import { journalOperationKey } from '../execute/journal'
import { isRepoLabelOp } from '../execute/types'
import { loadRepoSnapshot } from '../sync/repo-snapshot'
import { loadSyncState } from '../sync/state'

export interface BuildQueueStateOptions {
  storageDirAbsolute: string
  executeFilePath: string
}

export async function buildQueueState(options: BuildQueueStateOptions): Promise<QueueState> {
  const { storageDirAbsolute, executeFilePath } = options
  const syncState = await loadSyncState(storageDirAbsolute)
  const [queueFile, repoSnapshot, view] = await Promise.all([
    loadQueueState(storageDirAbsolute),
    loadRepoSnapshot(storageDirAbsolute),
    loadQueueSourcesView({
      storageDirAbsolute,
      executeFilePath,
      syncState,
      ymlErrors: 'warn',
    }),
  ])
  const repoLabels = repoSnapshot ? normalizeRepoLabels(repoSnapshot.labels) : undefined

  const { merged, conflicts: conflictDetection } = view
  const entries: QueueEntry[] = merged.map((item, index) => {
    const filePath = item.primary.source === 'mirror'
      ? item.primary.filePath ?? fallbackMirrorFilePath(item.op, syncState)
      : undefined
    const conflictMatch = conflictDetection.byEntry.get(index)
    const journalEntry = queueFile.journal[journalOperationKey(item.op)]
    const status = conflictMatch
      ? 'needs-confirmation' as const
      : journalEntry && !['applied', 'pending'].includes(journalEntry.status)
        ? journalEntry.status
        : undefined
    const statusMessage = conflictMatch?.message ?? journalEntry?.message
    const signature = operationSignature(item.op)
    const drift = conflictMatch
      ? undefined
      : evaluateSyncDrift(item.op, queueFile.snapshots[signature], syncState, repoLabels, repoSnapshot?.repository?.merge_queue_enabled ?? null)
    return buildEntry(item, index, filePath, titleOf(item.op, syncState), { status, statusMessage, drift, sourceConflict: conflictMatch })
  })

  return {
    entries,
    extractions: view.mirror.extractions,
    warnings: view.warnings,
    sourceConflicts: conflictDetection.groups.map(toPublicSourceConflictGroup),
    upCount: entries.length,
  }
}

function evaluateSyncDrift(
  op: PendingOp,
  snapshot: OperationSnapshot | undefined,
  syncState: Awaited<ReturnType<typeof loadSyncState>>,
  repoLabels: RepoLabelInfo[] | undefined,
  repoMergeQueueEnabled: boolean | null | undefined,
): OperationEvaluation | undefined {
  if (isRepoLabelOp(op)) {
    const evaluation = evaluateRepoLabelOperation(op, repoLabels)
    return evaluation.status === 'ready' ? undefined : evaluation
  }
  const target = syncState.items[String(op.number)]
  const references = new Map<number, ReturnType<typeof currentItemFromTracked>>()
  for (const reference of snapshot?.references ?? []) {
    const tracked = syncState.items[String(reference.number)]
    if (tracked)
      references.set(reference.number, currentItemFromTracked(tracked))
  }
  const evaluation = evaluateOperation({
    op,
    snapshot,
    target: target ? currentItemFromTracked(target) : undefined,
    references,
    extras: { repoMergeQueueEnabled },
  })
  return evaluation.status === 'ready' ? undefined : evaluation
}

function titleOf(op: PendingOp, syncState: Awaited<ReturnType<typeof loadSyncState>>): string | undefined {
  return isRepoLabelOp(op) ? undefined : syncState.items[String(op.number)]?.data.item.title
}

function fallbackMirrorFilePath(op: PendingOp, syncState: Awaited<ReturnType<typeof loadSyncState>>): string | undefined {
  return isRepoLabelOp(op) ? undefined : syncState.items[String(op.number)]?.filePath
}

function buildEntry(
  item: { op: PendingOp, primary: LocatedOperation['location'], locations: LocatedOperation['location'][] },
  index: number,
  filePath?: string,
  title?: string,
  extras: {
    status?: QueueEntry['status']
    statusMessage?: string
    drift?: OperationEvaluation
    sourceConflict?: QueueEntry['sourceConflict']
  } = {},
): QueueEntry {
  const { op, primary, locations } = item
  const { status, statusMessage, drift, sourceConflict } = extras
  return {
    id: hash({ signature: operationSignature(op) }),
    source: primary.source,
    index: primary.index,
    op,
    locations,
    filePath,
    title,
    ...(status ? { status } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    ...(drift ? { drift } : {}),
    ...(sourceConflict ? { sourceConflict } : {}),
  }
}
