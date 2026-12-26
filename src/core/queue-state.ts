import type { PendingOp } from '../execute/types'
import type { IssueState } from '../types/issue'
import type { ProviderItemSnapshot } from '../types/provider'
import type { SyncItemState, SyncState } from '../types/sync-state'
import { readFile } from 'node:fs/promises'
import { join } from 'pathe'
import { QUEUE_STATE_FILE_NAME } from '../constants'
import { isRepoLabelOp } from '../execute/types'
import { collectItemReferences } from '../graph/model'
import { loadSyncState } from '../sync/state'
import { writeFileEnsured } from '../utils/fs'
import { operationSignature } from './operations'
import { withProjectWriter } from './project-writer'
import { loadQueueSourcesView } from './queue-sources'

export type ExecutionJournalStatus
  = | 'pending'
    | 'applying'
    | 'remote-applied-local-pending'
    | 'applied'
    | 'failed'
    | 'conflict'
    | 'needs-confirmation'
    | 'needs-review'

export type OperationStepStatus = 'pending' | 'applying' | 'applied' | 'skipped' | 'failed' | 'needs-review'

export interface OperationStep {
  kind: string
  status: OperationStepStatus
  message?: string
  evidence?: Record<string, unknown>
  updatedAt?: string
}

export interface ExecutionJournalEntry {
  /** Operation signature (same key as snapshots). */
  key: string
  op: PendingOp
  status: ExecutionJournalStatus
  runId?: string
  message?: string
  startedAt: string
  updatedAt: string
  /** Multi-step operations persist per-step progress and evidence for safe recovery. */
  steps?: OperationStep[]
}

export interface QueueJournal {
  version: 1
  entries: Record<string, ExecutionJournalEntry>
}

export interface QueueSnapshotItem {
  title?: string
  state?: IssueState
  labels?: string[]
  assignees?: string[]
  milestone?: string | null
  updatedAt?: string
  isDraft?: boolean
  merged?: boolean
}

export interface QueueSnapshotReference {
  number: number
  state?: IssueState
  merged?: boolean
  isDraft?: boolean
  updatedAt?: string
}

export interface OperationSnapshot {
  capturedAt: string
  item?: QueueSnapshotItem
  references?: QueueSnapshotReference[]
  unavailable?: 'untracked'
}

export interface QueueStateFile {
  version: 1
  snapshots: Record<string, OperationSnapshot>
  journal: Record<string, ExecutionJournalEntry>
}

export function getQueueStatePath(storageDirAbsolute: string): string {
  return join(storageDirAbsolute, QUEUE_STATE_FILE_NAME)
}

export function createEmptyQueueState(): QueueStateFile {
  return { version: 1, snapshots: {}, journal: {} }
}

export async function loadQueueState(storageDirAbsolute: string): Promise<QueueStateFile> {
  try {
    const raw = await readFile(getQueueStatePath(storageDirAbsolute), 'utf8')
    const parsed = JSON.parse(raw) as Partial<QueueStateFile>
    if (parsed.version !== 1)
      return createEmptyQueueState()
    return {
      version: 1,
      snapshots: parsed.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : {},
      journal: parsed.journal && typeof parsed.journal === 'object' ? parsed.journal : {},
    }
  }
  catch {
    return createEmptyQueueState()
  }
}

export async function saveQueueState(storageDirAbsolute: string, state: QueueStateFile): Promise<void> {
  await writeFileEnsured(getQueueStatePath(storageDirAbsolute), `${JSON.stringify(state, null, 2)}\n`)
}

export async function mutateQueueState<T>(
  storageDirAbsolute: string,
  fn: (state: QueueStateFile) => Promise<T> | T,
): Promise<T> {
  return withProjectWriter(storageDirAbsolute, async () => {
    const state = await loadQueueState(storageDirAbsolute)
    const result = await fn(state)
    await saveQueueState(storageDirAbsolute, state)
    return result
  })
}

export function snapshotItemFromTracked(tracked: SyncItemState): QueueSnapshotItem {
  const item = tracked.data.item
  const pull = tracked.data.pull
  return {
    title: item.title,
    state: item.state,
    labels: [...item.labels],
    assignees: [...item.assignees],
    milestone: item.milestone,
    updatedAt: item.updatedAt,
    ...(pull ? { isDraft: pull.isDraft, merged: pull.merged } : {}),
  }
}

function snapshotItemFromProvider(snapshot: ProviderItemSnapshot): QueueSnapshotItem {
  return {
    ...(snapshot.title !== undefined ? { title: snapshot.title } : {}),
    ...(snapshot.state !== undefined ? { state: snapshot.state } : {}),
    ...(snapshot.labels !== undefined ? { labels: [...snapshot.labels] } : {}),
    ...(snapshot.assignees !== undefined ? { assignees: [...snapshot.assignees] } : {}),
    ...(snapshot.milestone !== undefined ? { milestone: snapshot.milestone } : {}),
    ...(snapshot.updatedAt !== undefined && snapshot.updatedAt !== null ? { updatedAt: snapshot.updatedAt } : {}),
    ...(snapshot.isDraft !== undefined ? { isDraft: snapshot.isDraft } : {}),
    ...(snapshot.merged !== undefined ? { merged: snapshot.merged } : {}),
  }
}

export { snapshotItemFromProvider }

function extractMentionedNumbers(op: PendingOp): number[] {
  const numbers = new Set<number>()
  for (const value of Object.values(op)) {
    if (typeof value !== 'string')
      continue
    for (const match of value.matchAll(/(?:^|[^\w/#])#(\d+)\b/g)) {
      const number = Number(match[1])
      if (Number.isInteger(number) && number > 0)
        numbers.add(number)
    }
  }
  return [...numbers]
}

function referenceNumbersForOp(op: PendingOp, tracked: SyncItemState): number[] {
  const numbers = new Set<number>()
  for (const number of extractMentionedNumbers(op)) {
    if (isRepoLabelOp(op) || number !== op.number)
      numbers.add(number)
  }
  for (const reference of collectItemReferences(tracked)) {
    if (isRepoLabelOp(op) || reference.number !== op.number)
      numbers.add(reference.number)
  }
  return [...numbers].sort((a, b) => a - b)
}

function referenceSnapshot(number: number, tracked: SyncItemState | undefined): QueueSnapshotReference {
  if (!tracked)
    return { number }
  const pull = tracked.data.pull
  return {
    number,
    state: tracked.data.item.state,
    updatedAt: tracked.data.item.updatedAt,
    ...(pull ? { isDraft: pull.isDraft, merged: pull.merged } : {}),
  }
}

export function createOperationSnapshot(
  op: PendingOp,
  syncState: SyncState,
  capturedAt = new Date().toISOString(),
): OperationSnapshot | undefined {
  if (isRepoLabelOp(op))
    return undefined
  const tracked = syncState.items[String(op.number)]
  if (!tracked)
    return { capturedAt, unavailable: 'untracked' }
  const references = referenceNumbersForOp(op, tracked)
    .map(number => referenceSnapshot(number, syncState.items[String(number)]))
  return {
    capturedAt,
    item: snapshotItemFromTracked(tracked),
    ...(references.length ? { references } : {}),
  }
}

/**
 * Build a fresh snapshot from live provider data (used when a user keeps or
 * continues an operation after remote drift, re-anchoring it to "now").
 */
export function createLiveSnapshot(
  op: PendingOp,
  target: ProviderItemSnapshot,
  referenceSnapshots: Map<number, ProviderItemSnapshot>,
  capturedAt = new Date().toISOString(),
): OperationSnapshot {
  if (isRepoLabelOp(op))
    return { capturedAt }
  const references: QueueSnapshotReference[] = []
  for (const [number, snapshot] of [...referenceSnapshots.entries()].sort((a, b) => a[0] - b[0])) {
    references.push({
      number,
      state: snapshot.state,
      ...(snapshot.merged !== undefined ? { merged: snapshot.merged } : {}),
      ...(snapshot.isDraft !== undefined ? { isDraft: snapshot.isDraft } : {}),
      ...(snapshot.updatedAt ? { updatedAt: snapshot.updatedAt } : {}),
    })
  }
  return {
    capturedAt,
    item: snapshotItemFromProvider(target),
    ...(references.length ? { references } : {}),
  }
}

export async function loadOperationSnapshots(storageDirAbsolute: string): Promise<Record<string, OperationSnapshot>> {
  return (await loadQueueState(storageDirAbsolute)).snapshots
}

export async function refreshOperationSnapshot(
  storageDirAbsolute: string,
  op: PendingOp,
  snapshot: OperationSnapshot,
): Promise<void> {
  await mutateQueueState(storageDirAbsolute, (state) => {
    const key = operationSignature(op)
    state.snapshots[key] = snapshot
    // An acknowledged operation is no longer waiting on confirmation.
    delete state.journal[key]
  })
}

export async function removeOperationRecord(storageDirAbsolute: string, op: PendingOp): Promise<void> {
  await mutateQueueState(storageDirAbsolute, (state) => {
    const key = operationSignature(op)
    delete state.snapshots[key]
    delete state.journal[key]
  })
}

/**
 * The single observation rule: the first time any ghfs process sees an
 * operation signature, capture the current sync state as its snapshot. Never
 * rewrite an existing snapshot here; drop rows whose signature vanished.
 * Reads happen inside the project writer lock so observation is serialized
 * with every other write to sync/markdown/queue files.
 */
export async function observeQueueSnapshots(options: {
  storageDirAbsolute: string
  executeFilePath: string
  syncState?: SyncState
  capturedAt?: string
}): Promise<{ changed: boolean }> {
  const { storageDirAbsolute, executeFilePath } = options
  const capturedAt = options.capturedAt ?? new Date().toISOString()

  return withProjectWriter(storageDirAbsolute, async () => {
    const syncState = options.syncState ?? await loadSyncState(storageDirAbsolute)
    let view
    try {
      view = await loadQueueSourcesView({
        storageDirAbsolute,
        executeFilePath,
        syncState,
        ymlErrors: 'warn',
      })
    }
    catch {
      return { changed: false }
    }

    const ops = new Map<string, PendingOp>()
    for (const item of view.merged) {
      const signature = operationSignature(item.op)
      if (!ops.has(signature))
        ops.set(signature, item.op)
    }

    const state = await loadQueueState(storageDirAbsolute)
    let changed = false

    for (const [signature, op] of ops) {
      if (isRepoLabelOp(op) || state.snapshots[signature])
        continue
      const snapshot = createOperationSnapshot(op, syncState, capturedAt)
      if (snapshot) {
        state.snapshots[signature] = snapshot
        changed = true
      }
    }

    if (view.complete) {
      for (const signature of Object.keys(state.snapshots)) {
        if (!ops.has(signature)) {
          delete state.snapshots[signature]
          changed = true
        }
      }
      for (const signature of Object.keys(state.journal)) {
        if (!ops.has(signature)) {
          delete state.journal[signature]
          changed = true
        }
      }
    }

    if (changed)
      await saveQueueState(storageDirAbsolute, state)
    return { changed }
  })
}
