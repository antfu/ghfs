import type { ProviderComment, RepositoryProvider } from '../types/provider'
import type { SyncState } from '../types/sync-state'
import type { PendingOp } from './types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  journalOperationKey,
  loadExecutionJournal,
  reconcileExecutionJournal,
  reconcileExecutionJournalFromSync,
  recordOperationStatus,
} from './journal'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-journal-test-'))
  tempDirs.push(dir)
  return dir
}

function createSyncState(options: { state?: 'open' | 'closed', comments?: ProviderComment[] } = {}): SyncState {
  return {
    version: 2,
    items: {
      1: {
        number: 1,
        kind: 'issue',
        state: options.state ?? 'open',
        lastUpdatedAt: '2026-01-02T00:00:00.000Z',
        lastSyncedAt: '2026-01-02T00:00:00.000Z',
        filePath: 'issues/00001-issue-1.md',
        data: {
          item: {
            number: 1,
            kind: 'issue',
            state: options.state ?? 'open',
            updatedAt: '2026-01-02T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            closedAt: null,
            title: 'Title',
            body: 'Body',
            author: 'user',
            labels: [],
            assignees: [],
            milestone: null,
          },
          comments: options.comments ?? [],
          timeline: [],
        },
      },
    },
    executions: [],
  }
}

function createProvider(overrides: Partial<RepositoryProvider> = {}): RepositoryProvider {
  return {
    fetchItemSnapshot: vi.fn(async (number: number) => ({
      number,
      kind: 'issue' as const,
      updatedAt: '2026-01-02T00:00:00.000Z',
      title: 'Title',
      state: 'open' as const,
      labels: [],
      assignees: [],
      milestone: null,
    })),
    fetchComments: vi.fn(async () => []),
    ...overrides,
  } as RepositoryProvider
}

describe('execution journal', () => {
  it('keys operations by content without volatile metadata', () => {
    const a: PendingOp = { action: 'close', number: 1 }
    const b: PendingOp = { action: 'close', number: 1, origin: { kind: 'ai', model: 'm', confidence: {} } }
    expect(journalOperationKey(a)).toBe(journalOperationKey(b))
  })

  it('reconciles applying close op as remote-applied-local-pending when remote is closed', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'close', number: 1 }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const provider = createProvider({
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-03T00:00:00.000Z',
        state: 'closed' as const,
        labels: [],
        assignees: [],
        milestone: null,
        title: 'Title',
      })),
    })

    const result = await reconcileExecutionJournal(dir, provider)
    expect(result.appliedKeys.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('remote-applied-local-pending')
  })

  it('reconciles applying add-comment as applied when the comment exists', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Hello from queue' }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const provider = createProvider({
      fetchComments: vi.fn(async () => [{
        id: 10,
        body: 'Hello from queue',
        createdAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        author: 'me',
      }]),
    })

    const result = await reconcileExecutionJournal(dir, provider)
    expect(result.appliedKeys.has(key)).toBe(true)
  })

  it('restores an applying op to pending when remote shows it did not apply', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'close', number: 1 }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const result = await reconcileExecutionJournal(dir, createProvider())
    expect(result.appliedKeys.has(key)).toBe(false)
    expect(result.needsReview.has(key)).toBe(false)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('pending')
  })

  it('routes undetectable actions to needs-review instead of retrying blindly', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'merge', number: 1 }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const result = await reconcileExecutionJournal(dir, createProvider())
    expect(result.needsReview.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('needs-review')
  })
  it('tolerates small server/local clock skew when matching sent comments', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Clock skewed comment' }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const provider = createProvider({
      fetchComments: vi.fn(async () => [{
        id: 11,
        body: 'Clock skewed comment',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
        author: 'me',
      }]),
    })
    const result = await reconcileExecutionJournal(dir, provider)
    expect(result.appliedKeys.has(key)).toBe(true)
  })

  it('clears needs-review from sync state when the add-comment is absent', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Hello from queue' }
    const key = await recordOperationStatus(dir, op, 'needs-review', { message: 'Remote state could not be reconciled' })

    const result = await reconcileExecutionJournalFromSync(dir, createSyncState(), { includeNeedsReview: true })

    expect(result.appliedKeys.has(key)).toBe(false)
    expect(result.needsReview.has(key)).toBe(false)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('pending')
  })

  it('resolves needs-review from sync state when the add-comment exists', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Hello from queue' }
    const key = await recordOperationStatus(dir, op, 'needs-review', { message: 'Remote state could not be reconciled' })
    const syncState = createSyncState({
      comments: [{
        id: 10,
        body: 'Hello from queue',
        createdAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        author: 'me',
      }],
    })

    const result = await reconcileExecutionJournalFromSync(dir, syncState, { includeNeedsReview: true })

    expect(result.appliedKeys.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('remote-applied-local-pending')
  })

  it('keeps needs-review for undetectable actions after sync', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'merge', number: 1 }
    const key = await recordOperationStatus(dir, op, 'needs-review', { message: 'Confirm merge' })

    const result = await reconcileExecutionJournalFromSync(dir, createSyncState(), { includeNeedsReview: true })

    expect(result.needsReview.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('needs-review')
  })

  it('reconciles applying close from sync state', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'close', number: 1 }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })

    const result = await reconcileExecutionJournalFromSync(dir, createSyncState({ state: 'closed' }))

    expect(result.appliedKeys.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('remote-applied-local-pending')
  })

  it('leaves a partially applied close-with-comment for execute recovery during sync', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'close-with-comment', number: 1, body: 'done' }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const syncState = createSyncState({
      state: 'open',
      comments: [{
        id: 12,
        body: 'done',
        createdAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        author: 'me',
      }],
    })

    const result = await reconcileExecutionJournalFromSync(dir, syncState)

    expect(result.appliedKeys.has(key)).toBe(false)
    expect(result.needsReview.has(key)).toBe(false)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('applying')
  })

  it('finishes the close step of a partially applied close-with-comment without repeating the comment', async () => {
    const dir = await createDir()
    const op: PendingOp = { action: 'close-with-comment', number: 1, body: 'done' }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const actionClose = vi.fn(async () => {})
    const provider = createProvider({
      actionClose,
      fetchComments: vi.fn(async () => [{
        id: 12,
        body: 'done',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        author: 'me',
      }]),
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-02T00:00:00.000Z',
        title: 'Title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
      })),
    })
    const result = await reconcileExecutionJournal(dir, provider)
    expect(actionClose).toHaveBeenCalledWith(1)
    expect(result.appliedKeys.has(key)).toBe(true)
    const journal = await loadExecutionJournal(dir)
    expect(journal.entries[key]?.status).toBe('remote-applied-local-pending')
  })
})
