import type { RepositoryProvider } from '../types/provider'
import type { PendingOp } from './types'
import { readFile } from 'node:fs/promises'
import { hash } from 'ohash'
import { join } from 'pathe'
import { EXECUTION_JOURNAL_FILE_NAME } from '../constants'
import { operationSignature } from '../core/operations'
import { withProjectWriter } from '../core/project-writer'
import { writeFileEnsured } from '../utils/fs'

import { isRepoLabelOp } from './types'

const COMMENT_CLOCK_SKEW_MS = 5 * 60 * 1000

export type ExecutionJournalStatus
  = | 'pending'
    | 'applying'
    | 'remote-applied-local-pending'
    | 'applied'
    | 'failed'
    | 'conflict'
    | 'needs-confirmation'
    | 'needs-review'

export interface ExecutionJournalEntry {
  key: string
  op: PendingOp
  status: ExecutionJournalStatus
  runId?: string
  message?: string
  startedAt: string
  updatedAt: string
}

export interface ExecutionJournal {
  version: 1
  entries: Record<string, ExecutionJournalEntry>
}

export interface ReconcileJournalResult {
  appliedKeys: Set<string>
  needsReview: Map<string, string>
}

export function getExecutionJournalPath(storageDirAbsolute: string): string {
  return join(storageDirAbsolute, EXECUTION_JOURNAL_FILE_NAME)
}

export function journalOperationKey(op: PendingOp): string {
  return hash(operationSignature(op))
}

export async function loadExecutionJournal(storageDirAbsolute: string): Promise<ExecutionJournal> {
  try {
    const raw = await readFile(getExecutionJournalPath(storageDirAbsolute), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ExecutionJournal>
    if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object')
      return { version: 1, entries: {} }
    return { version: 1, entries: parsed.entries }
  }
  catch {
    return { version: 1, entries: {} }
  }
}

export async function saveExecutionJournal(storageDirAbsolute: string, journal: ExecutionJournal): Promise<void> {
  await writeFileEnsured(getExecutionJournalPath(storageDirAbsolute), `${JSON.stringify(journal, null, 2)}\n`)
}

export async function recordOperationStatus(
  storageDirAbsolute: string,
  op: PendingOp,
  status: ExecutionJournalStatus,
  options: { runId?: string, message?: string } = {},
): Promise<string> {
  return withProjectWriter(storageDirAbsolute, async () => {
    const journal = await loadExecutionJournal(storageDirAbsolute)
    const key = journalOperationKey(op)
    const now = new Date().toISOString()
    const existing = journal.entries[key]
    journal.entries[key] = {
      key,
      op,
      status,
      startedAt: status === 'applying' ? now : existing?.startedAt ?? now,
      updatedAt: now,
      ...(options.runId ?? existing?.runId ? { runId: options.runId ?? existing?.runId } : {}),
      ...(options.message !== undefined ? { message: options.message } : existing?.message ? { message: existing.message } : {}),
    }
    await saveExecutionJournal(storageDirAbsolute, journal)
    return key
  })
}

export async function reconcileExecutionJournal(
  storageDirAbsolute: string,
  provider: RepositoryProvider,
): Promise<ReconcileJournalResult> {
  return withProjectWriter(storageDirAbsolute, async () => {
    const journal = await loadExecutionJournal(storageDirAbsolute)
    const appliedKeys = new Set<string>()
    const needsReview = new Map<string, string>()
    let changed = false

    for (const entry of Object.values(journal.entries)) {
      if (entry.status === 'remote-applied-local-pending') {
        appliedKeys.add(entry.key)
        continue
      }
      if (entry.status !== 'applying')
        continue

      const determination = await detectOperationApplied(provider, entry.op, entry.startedAt)
      changed = true
      if (determination === 'applied') {
        entry.status = 'remote-applied-local-pending'
        entry.updatedAt = new Date().toISOString()
        appliedKeys.add(entry.key)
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

    for (const entry of Object.values(journal.entries)) {
      if (entry.status === 'needs-review' && entry.message)
        needsReview.set(entry.key, entry.message)
    }

    if (changed)
      await saveExecutionJournal(storageDirAbsolute, journal)
    return { appliedKeys, needsReview }
  })
}

async function detectOperationApplied(
  provider: RepositoryProvider,
  op: PendingOp,
  startedAt: string,
): Promise<'applied' | 'not-applied' | 'unknown'> {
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
    if (!hasComment && snapshot.state === 'open')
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
