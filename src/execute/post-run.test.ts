import type { ExecutionResult } from '../types/execution'
import type { SyncState } from '../types/sync-state'
import { describe, expect, it } from 'vitest'
import { planPostRunSync } from './post-run'

function createResult(details: ExecutionResult['details']): ExecutionResult {
  return {
    runId: 'run',
    createdAt: '2026-01-01T00:00:00.000Z',
    mode: 'apply',
    repo: 'owner/repo',
    applied: details.filter(detail => detail.status === 'applied').length,
    planned: details.length,
    failed: 0,
    details,
  }
}

function createSyncState(labelsByItem: Array<{ number: number, labels: string[] }>): SyncState {
  return {
    version: 2,
    items: Object.fromEntries(labelsByItem.map(({ number, labels }) => [String(number), {
      number,
      kind: 'issue' as const,
      state: 'open' as const,
      lastUpdatedAt: '2026-01-01T00:00:00.000Z',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      filePath: `issues/${number}.md`,
      data: {
        item: {
          number,
          kind: 'issue' as const,
          state: 'open' as const,
          updatedAt: '2026-01-01T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          closedAt: null,
          title: `Item ${number}`,
          body: null,
          author: 'alice',
          labels,
          assignees: [],
          milestone: null,
        },
        comments: [],
      },
    }])),
    executions: [],
  }
}

describe('planPostRunSync', () => {
  it('collects applied item numbers and ignores planned or failed ops', () => {
    const plan = planPostRunSync(createResult([
      { op: 1, action: 'close', number: 1, status: 'applied', message: 'close #1' },
      { op: 2, action: 'close', number: 2, status: 'planned', message: 'close #2' },
      { op: 3, action: 'close', number: 3, status: 'failed', message: 'close #3' },
    ]), createSyncState([]))
    expect(plan).toEqual({ numbers: [1], refreshRepository: false })
  })

  it('refreshes the repository snapshot for a create-label op', () => {
    const plan = planPostRunSync(createResult([
      { op: 1, action: 'create-label', label: 'bug', status: 'applied', message: 'create-label bug' },
    ]), createSyncState([]))
    expect(plan).toEqual({ numbers: [], refreshRepository: true })
  })

  it('adds local items carrying a renamed or deleted label', () => {
    const plan = planPostRunSync(createResult([
      { op: 1, action: 'update-label', label: 'defect', previousLabel: 'bug', status: 'applied', message: 'update-label bug' },
      { op: 2, action: 'delete-label', label: 'stale', status: 'applied', message: 'delete-label stale' },
    ]), createSyncState([
      { number: 1, labels: ['defect'] },
      { number: 2, labels: ['stale', 'docs'] },
      { number: 3, labels: ['docs'] },
      { number: 4, labels: ['bug'] },
    ]))
    expect(plan).toEqual({ numbers: [1, 2, 4], refreshRepository: true })
  })
})
