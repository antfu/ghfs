import type { ExecutionJournalEntry, ExecutionJournalStatus, OperationStep, QueueJournal } from '../core/queue-state'
import type { RepositoryProvider } from '../types/provider'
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
): Promise<ReconcileJournalResult> {
  return mutateQueueState(storageDirAbsolute, async (state) => {
    const appliedKeys = new Set<string>()
    const needsReview = new Map<string, string>()

    for (const entry of Object.values(state.journal)) {
      if (entry.status === 'remote-applied-local-pending') {
        appliedKeys.add(entry.key)
        continue
      }
      if (entry.status !== 'applying')
        continue

      const determination = await detectOperationApplied(provider, entry.op, entry.startedAt)
      if (determination === 'applied') {
        entry.status = 'remote-applied-local-pending'
        entry.updatedAt = new Date().toISOString()
        appliedKeys.add(entry.key)
      }
      else if (determination === 'partial') {
        // Compound actions: the comment landed before the crash; finish the remaining remote step
        // instead of repeating the non-idempotent part.
        try {
          if (entry.op.action === 'close-with-comment')
            await provider.actionClose(entry.op.number)
          entry.status = 'remote-applied-local-pending'
          entry.updatedAt = new Date().toISOString()
          appliedKeys.add(entry.key)
        }
        catch (error) {
          entry.status = 'needs-review'
          entry.message = `Remote state could not be reconciled after an interrupted attempt: ${(error as Error).message}`
          entry.updatedAt = new Date().toISOString()
          needsReview.set(entry.key, entry.message)
        }
      }
      else if (determination === 'not-applied') {
        entry.status = 'pending'
        entry.updatedAt = new Date().toISOString()
      }
      else {
        entry.status = 'needs-review'
        entry.message = 'Remote state could not be reconciled after an interrupted attempt; confirm before retrying.'
        entry.updatedAt = new Date().toISOString()
        needsReview.set(entry.key, entry.message)
      }
    }

    for (const entry of Object.values(state.journal)) {
      if (entry.status === 'needs-review' && entry.message)
        needsReview.set(entry.key, entry.message)
    }

    return { appliedKeys, needsReview }
  })
}

async function detectOperationApplied(
  provider: RepositoryProvider,
  op: PendingOp,
  startedAt: string,
): Promise<'applied' | 'partial' | 'not-applied' | 'unknown'> {
  if (isRepoLabelOp(op))
    return 'unknown'

  if (op.action === 'add-comment') {
    const comments = await provider.fetchComments(op.number)
    const found = comments.some(comment => commentMatches(comment, op.body, startedAt))
    return found ? 'applied' : 'not-applied'
  }

  if (op.action === 'close-with-comment') {
    const [snapshot, comments] = await Promise.all([
      provider.fetchItemSnapshot(op.number),
      provider.fetchComments(op.number),
    ])
    const hasComment = comments.some(comment => commentMatches(comment, op.body, startedAt))
    if (hasComment && snapshot.state === 'closed')
      return 'applied'
    if (hasComment && snapshot.state === 'open')
      return 'partial'
    if (!hasComment)
      return 'not-applied'
    return 'unknown'
  }

  if (op.action === 'approve' || op.action === 'request-changes' || op.action === 'review-comment' || op.action === 'merge' || op.action === 'enqueue-merge' || op.action === 'add-reaction' || op.action === 'remove-reaction' || op.action === 'reply-review-comment')
    return 'unknown'

  const snapshot = await provider.fetchItemSnapshot(op.number)
  switch (op.action) {
    case 'close':
      return snapshot.state === 'closed' ? 'applied' : 'not-applied'
    case 'reopen':
      return snapshot.state === 'open' ? 'applied' : 'not-applied'
    case 'set-title':
      return snapshot.title === undefined ? 'unknown' : snapshot.title === op.title ? 'applied' : 'not-applied'
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels': {
      if (!snapshot.labels)
        return 'unknown'
      const current = new Set(snapshot.labels)
      if (op.action === 'set-labels')
        return sameSet(current, op.labels) ? 'applied' : 'not-applied'
      if (op.action === 'add-labels')
        return op.labels.every(label => current.has(label)) ? 'applied' : 'not-applied'
      return op.labels.every(label => !current.has(label)) ? 'applied' : 'not-applied'
    }
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees': {
      if (!snapshot.assignees)
        return 'unknown'
      const current = new Set(snapshot.assignees)
      if (op.action === 'set-assignees')
        return sameSet(current, op.assignees) ? 'applied' : 'not-applied'
      if (op.action === 'add-assignees')
        return op.assignees.every(name => current.has(name)) ? 'applied' : 'not-applied'
      return op.assignees.every(name => !current.has(name)) ? 'applied' : 'not-applied'
    }
    case 'set-milestone':
      return snapshot.milestone === undefined ? 'unknown' : snapshot.milestone === String(op.milestone) ? 'applied' : 'not-applied'
    case 'clear-milestone':
      return snapshot.milestone === undefined ? 'unknown' : snapshot.milestone === null ? 'applied' : 'not-applied'
    case 'lock':
    case 'unlock':
    case 'mark-ready-for-review':
    case 'convert-to-draft':
      return 'unknown'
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
