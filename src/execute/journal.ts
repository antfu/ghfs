import type { ExecutionJournalEntry, ExecutionJournalStatus, OperationStep, QueueJournal } from '../core/queue-state'
import type { ProviderComment, RepositoryProvider } from '../types/provider'
import type { SyncState } from '../types/sync-state'
import type { PendingOp } from './types'
import { operationSignature } from '../core/operations'
import { loadQueueState, mutateQueueState } from '../core/queue-state'
import { isRepoLabelOp } from './types'

const COMMENT_CLOCK_SKEW_MS = 5 * 60 * 1000

export type { ExecutionJournalEntry, ExecutionJournalStatus, OperationStep }

export interface ExecutionJournal extends QueueJournal {}

export interface ReconcileJournalResult {
  appliedKeys: Set<string>
  needsReview: Map<string, string>
  changed: boolean
}

export interface ReconcileJournalOptions {
  includeNeedsReview?: boolean
  numbers?: Set<number>
}

interface RemoteJournalItem {
  state?: 'open' | 'closed'
  title?: string
  body?: string | null
  labels?: string[]
  assignees?: string[]
  milestone?: string | null
  locked?: boolean
  isDraft?: boolean
  merged?: boolean
  comments?: ProviderComment[]
}

type AppliedDetermination = 'applied' | 'partial' | 'not-applied' | 'unknown'

interface PartialResolution {
  applied: boolean
  message?: string
}

/** Journal and snapshots share the operation signature as their key. */
export function journalOperationKey(op: PendingOp): string {
  return operationSignature(op)
}

export async function loadExecutionJournal(storageDirAbsolute: string): Promise<ExecutionJournal> {
  const state = await loadQueueState(storageDirAbsolute)
  return { version: 1, entries: state.journal }
}

export async function recordOperationStatus(
  storageDirAbsolute: string,
  op: PendingOp,
  status: ExecutionJournalStatus,
  options: { runId?: string, message?: string, steps?: OperationStep[] } = {},
): Promise<string> {
  const key = journalOperationKey(op)
  await mutateQueueState(storageDirAbsolute, (state) => {
    const now = new Date().toISOString()
    const existing = state.journal[key]
    state.journal[key] = {
      key,
      op,
      status,
      startedAt: status === 'applying' ? now : existing?.startedAt ?? now,
      updatedAt: now,
      ...(options.runId ?? existing?.runId ? { runId: options.runId ?? existing?.runId } : {}),
      ...(options.message !== undefined ? { message: options.message } : {}),
      ...(options.steps !== undefined
        ? { steps: options.steps }
        : existing?.steps ? { steps: existing.steps } : {}),
    }
  })
  return key
}

export async function loadOperationJournalEntry(
  storageDirAbsolute: string,
  op: PendingOp,
): Promise<ExecutionJournalEntry | undefined> {
  const journal = await loadExecutionJournal(storageDirAbsolute)
  return journal.entries[journalOperationKey(op)]
}

export async function updateOperationSteps(
  storageDirAbsolute: string,
  op: PendingOp,
  steps: OperationStep[],
  options: { status?: ExecutionJournalStatus, message?: string, runId?: string } = {},
): Promise<void> {
  const key = journalOperationKey(op)
  await mutateQueueState(storageDirAbsolute, (state) => {
    const existing = state.journal[key]
    if (!existing)
      return
    existing.steps = steps
    existing.updatedAt = new Date().toISOString()
    if (options.status)
      existing.status = options.status
    if (options.message !== undefined)
      existing.message = options.message
    if (options.runId)
      existing.runId = options.runId
  })
}

export async function reconcileExecutionJournal(
  storageDirAbsolute: string,
  provider: RepositoryProvider,
  options: ReconcileJournalOptions = {},
): Promise<ReconcileJournalResult> {
  return reconcileJournalEntries(storageDirAbsolute, options, {
    detect: (op, startedAt) => detectOperationApplied(provider, op, startedAt),
    finishPartial: async (entry) => {
      if (entry.op.action !== 'close-with-comment')
        return { applied: false }
      try {
        await provider.actionClose(entry.op.number)
        return { applied: true }
      }
      catch (error) {
        return {
          applied: false,
          message: `Remote state could not be reconciled after an interrupted attempt: ${(error as Error).message}`,
        }
      }
    },
  })
}

export async function reconcileExecutionJournalFromSync(
  storageDirAbsolute: string,
  syncState: SyncState,
  options: ReconcileJournalOptions = {},
): Promise<ReconcileJournalResult> {
  return reconcileJournalEntries(storageDirAbsolute, options, {
    detect: (op, startedAt) => detectOperationAppliedFromRemote(remoteItemFromSync(syncState, op), op, startedAt),
  })
}

async function reconcileJournalEntries(
  storageDirAbsolute: string,
  options: ReconcileJournalOptions,
  handlers: {
    detect: (op: PendingOp, startedAt: string) => Promise<AppliedDetermination> | AppliedDetermination
    finishPartial?: (entry: ExecutionJournalEntry) => Promise<PartialResolution>
  },
): Promise<ReconcileJournalResult> {
  return mutateQueueState(storageDirAbsolute, async (state) => {
    const appliedKeys = new Set<string>()
    const needsReview = new Map<string, string>()
    let changed = false

    for (const entry of Object.values(state.journal)) {
      if (options.numbers && (isRepoLabelOp(entry.op) || !options.numbers.has(entry.op.number)))
        continue
      if (entry.status === 'remote-applied-local-pending') {
        appliedKeys.add(entry.key)
        continue
      }
      const shouldCheck = entry.status === 'applying'
        || (options.includeNeedsReview === true && entry.status === 'needs-review')
      if (!shouldCheck)
        continue

      const determination = await handlers.detect(entry.op, entry.startedAt)
      if (determination === 'applied') {
        entry.status = 'remote-applied-local-pending'
        delete entry.message
        entry.updatedAt = new Date().toISOString()
        appliedKeys.add(entry.key)
        changed = true
      }
      else if (determination === 'partial') {
        // Sync is read-only; leave partial compound ops for execute recovery to finish.
        if (!handlers.finishPartial)
          continue
        const resolution = await handlers.finishPartial(entry)
        if (resolution.applied) {
          entry.status = 'remote-applied-local-pending'
          delete entry.message
          entry.updatedAt = new Date().toISOString()
          appliedKeys.add(entry.key)
        }
        else {
          const message = resolution.message
            ?? 'Remote state could not be reconciled after an interrupted attempt; confirm before retrying.'
          entry.status = 'needs-review'
          entry.message = message
          entry.updatedAt = new Date().toISOString()
          needsReview.set(entry.key, message)
        }
        changed = true
      }
      else if (determination === 'not-applied') {
        entry.status = 'pending'
        delete entry.message
        entry.updatedAt = new Date().toISOString()
        changed = true
      }
      else {
        const message = entry.message
          ?? 'Remote state could not be reconciled after an interrupted attempt; confirm before retrying.'
        entry.status = 'needs-review'
        entry.message = message
        entry.updatedAt = new Date().toISOString()
        needsReview.set(entry.key, message)
        changed = true
      }
    }

    for (const entry of Object.values(state.journal)) {
      if (entry.status === 'needs-review' && entry.message)
        needsReview.set(entry.key, entry.message)
    }

    return { appliedKeys, needsReview, changed }
  })
}

function remoteItemFromSync(syncState: SyncState, op: PendingOp): RemoteJournalItem | undefined {
  if (isRepoLabelOp(op))
    return undefined
  const tracked = syncState.items[String(op.number)]
  if (!tracked)
    return undefined
  const item = tracked.data.item
  const pull = tracked.data.pull
  return {
    state: item.state,
    title: item.title,
    body: item.body,
    labels: item.labels,
    assignees: item.assignees,
    milestone: item.milestone,
    locked: item.locked,
    isDraft: pull?.isDraft,
    merged: pull?.merged,
    comments: tracked.data.comments,
  }
}

async function detectOperationApplied(
  provider: RepositoryProvider,
  op: PendingOp,
  startedAt: string,
): Promise<AppliedDetermination> {
  if (isRepoLabelOp(op))
    return 'unknown'

  if (op.action === 'add-comment') {
    const comments = await provider.fetchComments(op.number)
    return detectOperationAppliedFromRemote({ comments }, op, startedAt)
  }

  if (op.action === 'close-with-comment') {
    const [snapshot, comments] = await Promise.all([
      provider.fetchItemSnapshot(op.number),
      provider.fetchComments(op.number),
    ])
    return detectOperationAppliedFromRemote({ ...snapshot, comments }, op, startedAt)
  }

  if (op.action === 'approve' || op.action === 'request-changes' || op.action === 'review-comment' || op.action === 'merge' || op.action === 'enqueue-merge' || op.action === 'add-reaction' || op.action === 'remove-reaction' || op.action === 'reply-review-comment' || op.action === 'request-reviewers' || op.action === 'remove-reviewers')
    return 'unknown'

  const snapshot = await provider.fetchItemSnapshot(op.number)
  return detectOperationAppliedFromRemote(snapshot, op, startedAt)
}

function detectOperationAppliedFromRemote(
  remote: RemoteJournalItem | undefined,
  op: PendingOp,
  startedAt: string,
): AppliedDetermination {
  if (isRepoLabelOp(op) || !remote)
    return 'unknown'

  if (op.action === 'add-comment') {
    if (!remote.comments)
      return 'unknown'
    return remote.comments.some(comment => commentMatches(comment, op.body, startedAt)) ? 'applied' : 'not-applied'
  }

  if (op.action === 'close-with-comment') {
    if (!remote.comments || remote.state === undefined)
      return 'unknown'
    const hasComment = remote.comments.some(comment => commentMatches(comment, op.body, startedAt))
    if (hasComment && remote.state === 'closed')
      return 'applied'
    if (hasComment && remote.state === 'open')
      return 'partial'
    if (!hasComment)
      return 'not-applied'
    return 'unknown'
  }

  if (op.action === 'approve' || op.action === 'request-changes' || op.action === 'review-comment' || op.action === 'merge' || op.action === 'enqueue-merge' || op.action === 'add-reaction' || op.action === 'remove-reaction' || op.action === 'reply-review-comment' || op.action === 'request-reviewers' || op.action === 'remove-reviewers')
    return 'unknown'

  switch (op.action) {
    case 'close':
      return remote.state === undefined ? 'unknown' : remote.state === 'closed' ? 'applied' : 'not-applied'
    case 'reopen':
      return remote.state === undefined ? 'unknown' : remote.state === 'open' ? 'applied' : 'not-applied'
    case 'set-title':
      return remote.title === undefined ? 'unknown' : remote.title === op.title ? 'applied' : 'not-applied'
    case 'set-body':
      return remote.body === undefined ? 'unknown' : remote.body === op.body ? 'applied' : 'not-applied'
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels': {
      if (!remote.labels)
        return 'unknown'
      const current = new Set(remote.labels)
      if (op.action === 'set-labels')
        return sameSet(current, op.labels) ? 'applied' : 'not-applied'
      if (op.action === 'add-labels')
        return op.labels.every(label => current.has(label)) ? 'applied' : 'not-applied'
      return op.labels.every(label => !current.has(label)) ? 'applied' : 'not-applied'
    }
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees': {
      if (!remote.assignees)
        return 'unknown'
      const current = new Set(remote.assignees)
      if (op.action === 'set-assignees')
        return sameSet(current, op.assignees) ? 'applied' : 'not-applied'
      if (op.action === 'add-assignees')
        return op.assignees.every(name => current.has(name)) ? 'applied' : 'not-applied'
      return op.assignees.every(name => !current.has(name)) ? 'applied' : 'not-applied'
    }
    case 'set-milestone':
      return remote.milestone === undefined ? 'unknown' : remote.milestone === String(op.milestone) ? 'applied' : 'not-applied'
    case 'clear-milestone':
      return remote.milestone === undefined ? 'unknown' : remote.milestone === null ? 'applied' : 'not-applied'
    case 'lock':
      return remote.locked === undefined ? 'unknown' : remote.locked ? 'applied' : 'not-applied'
    case 'unlock':
      return remote.locked === undefined ? 'unknown' : !remote.locked ? 'applied' : 'not-applied'
    case 'mark-ready-for-review':
      return remote.isDraft === undefined ? 'unknown' : !remote.isDraft ? 'applied' : 'not-applied'
    case 'convert-to-draft':
      return remote.isDraft === undefined ? 'unknown' : remote.isDraft ? 'applied' : 'not-applied'
    default:
      return 'unknown'
  }
}

function sameSet(a: Set<string>, b: string[]): boolean {
  return a.size === b.length && b.every(value => a.has(value))
}

function commentMatches(comment: { body: string | null, createdAt: string }, body: string, startedAt: string): boolean {
  if (comment.body?.trim() !== body.trim())
    return false
  const created = Date.parse(comment.createdAt)
  const started = Date.parse(startedAt)
  if (Number.isNaN(created) || Number.isNaN(started))
    return true
  return created >= started - COMMENT_CLOCK_SKEW_MS
}

export type { ExecutionJournal as QueueJournalEntryList }
