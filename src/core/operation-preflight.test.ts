import type { PendingOp } from '../execute/types'
import type { RepositoryProvider } from '../types/provider'
import type { SyncState } from '../types/sync-state'
import { describe, expect, it, vi } from 'vitest'
import { createOperationBaseline } from './operation-baseline'
import { preflightOperation } from './operation-preflight'

function createSyncState(): SyncState {
  return {
    version: 2,
    repo: 'owner/repo',
    items: {
      1: {
        number: 1,
        kind: 'issue',
        state: 'open',
        lastUpdatedAt: '2026-01-02T00:00:00.000Z',
        lastSyncedAt: '2026-01-02T00:00:00.000Z',
        filePath: 'issues/00001-one.md',
        data: {
          item: {
            number: 1,
            kind: 'issue',
            state: 'open',
            updatedAt: '2026-01-02T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            closedAt: null,
            title: 'Original title',
            body: 'body',
            author: 'alice',
            labels: ['a'],
            assignees: ['alice'],
            milestone: null,
          },
          comments: [],
        },
      },
      2: {
        number: 2,
        kind: 'pull',
        state: 'open',
        lastUpdatedAt: '2026-01-02T00:00:00.000Z',
        lastSyncedAt: '2026-01-02T00:00:00.000Z',
        filePath: 'pulls/00002-two.md',
        data: {
          item: {
            number: 2,
            kind: 'pull',
            state: 'open',
            updatedAt: '2026-01-02T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            closedAt: null,
            title: 'Related PR',
            body: 'body',
            author: 'bob',
            labels: [],
            assignees: [],
            milestone: null,
          },
          comments: [],
          pull: {
            isDraft: false,
            merged: false,
            mergedAt: null,
            baseRef: 'main',
            headRef: 'feature',
            requestedReviewers: [],
          },
        },
      },
    },
    executions: [],
  }
}

function createProvider(snapshot: RepositoryProvider['fetchItemSnapshot']): RepositoryProvider {
  return { fetchItemSnapshot: snapshot } as RepositoryProvider
}

describe('operation baseline and preflight', () => {
  it('captures target state and referenced issue/PR states when enqueueing', () => {
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Waiting on #2 before this lands.' }
    const baseline = createOperationBaseline(op, createSyncState())
    expect(baseline?.item).toMatchObject({
      title: 'Original title',
      state: 'open',
      labels: ['a'],
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(baseline?.references).toEqual([
      expect.objectContaining({
        number: 2,
        state: 'open',
        merged: false,
      }),
    ])
  })

  it('flags a target change in another field as needs-confirmation', async () => {
    const op: PendingOp = { action: 'set-title', number: 1, title: 'New title' }
    const baseline = createOperationBaseline(op, createSyncState())
    const provider = createProvider(vi.fn(async () => ({
      number: 1,
      kind: 'issue' as const,
      updatedAt: '2026-01-03T00:00:00.000Z',
      title: 'Original title',
      state: 'open' as const,
      labels: ['changed'],
      assignees: ['alice'],
      milestone: null,
    })))

    const result = await preflightOperation(provider, { ...op, baseline })
    expect(result.status).toBe('needs-confirmation')
    expect(result.status === 'needs-confirmation' ? result.changes : []).toContain('#1.labels')
  })

  it('flags referenced PR key-state changes as needs-confirmation', async () => {
    const op: PendingOp = { action: 'add-comment', number: 1, body: 'Waiting on #2 to be ready.' }
    const baseline = createOperationBaseline(op, createSyncState())
    const provider = createProvider(vi.fn(async (number: number) => number === 2
      ? {
          number: 2,
          kind: 'pull' as const,
          updatedAt: '2026-01-03T00:00:00.000Z',
          title: 'Related PR',
          state: 'closed' as const,
          labels: [],
          assignees: [],
          milestone: null,
          merged: true,
        }
      : {
          number: 1,
          kind: 'issue' as const,
          updatedAt: '2026-01-02T00:00:00.000Z',
          title: 'Original title',
          state: 'open' as const,
          labels: ['a'],
          assignees: ['alice'],
          milestone: null,
        }))

    const result = await preflightOperation(provider, { ...op, baseline })
    expect(result.status).toBe('needs-confirmation')
    expect(result.status === 'needs-confirmation' ? result.message : '').toContain('#2')
  })

  it('passes when target and references match the baseline', async () => {
    const op: PendingOp = { action: 'set-title', number: 1, title: 'New title' }
    const baseline = createOperationBaseline(op, createSyncState())
    const provider = createProvider(vi.fn(async () => ({
      number: 1,
      kind: 'issue' as const,
      updatedAt: '2026-01-02T00:00:00.000Z',
      title: 'Original title',
      state: 'open' as const,
      labels: ['a'],
      assignees: ['alice'],
      milestone: null,
    })))
    const result = await preflightOperation(provider, { ...op, baseline })
    expect(result.status).toBe('ok')
  })
})
