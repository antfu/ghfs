import type { QueueState } from '../server/types'
import type { RepositoryProvider } from '../types/provider'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordOperationStatus } from '../execute/journal'
import { saveSyncState } from '../sync/state'
import { deriveQueuePlan, PLAN_CHOICES_BY_STATUS, planQueueOnline } from './queue-plan'
import { observeQueueSnapshots } from './queue-state'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-plan-'))
  tempDirs.push(dir)
  return dir
}

function createSyncState(title: string) {
  return {
    version: 2 as const,
    repo: 'owner/repo',
    items: {
      1: {
        number: 1,
        kind: 'issue' as const,
        state: 'open' as const,
        lastUpdatedAt: '2026-01-01T00:00:00.000Z',
        lastSyncedAt: '2026-01-01T00:00:00.000Z',
        filePath: 'issues/00001-one.md',
        data: {
          item: {
            number: 1,
            kind: 'issue' as const,
            url: 'https://github.com/owner/repo/issues/1',
            state: 'open' as const,
            title,
            body: '',
            author: 'alice',
            labels: [],
            assignees: [],
            milestone: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            closedAt: null,
          },
          comments: [],
        },
      },
    },
    executions: [],
  } as never
}

function createProvider(snapshotTitle: string): RepositoryProvider {
  return {
    fetchItemSnapshot: vi.fn(async (number: number) => ({
      number,
      kind: 'issue' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
      title: snapshotTitle,
      state: 'open' as const,
      labels: [],
      assignees: [],
      milestone: null,
    })),
    fetchRepositoryLabels: vi.fn(async () => []),
    fetchReviewComments: vi.fn(async () => []),
  } as unknown as RepositoryProvider
}

describe('deriveQueuePlan', () => {
  it('maps queue entries to plan items with status, choices and conflicts', () => {
    const queue: QueueState = {
      upCount: 4,
      warnings: ['warning one'],
      extractions: [{ id: 'cand', number: 1, action: 'set-body', body: 'edited' }],
      sourceConflicts: [{
        id: 'source-conflict:#1:title',
        key: '#1:title',
        field: '#1:title',
        message: 'Source conflict for #1:title',
        entryIndexes: [3],
        alternatives: [
          { source: 'execute.yml', value: 'title="A"', locations: [{ source: 'execute.yml', index: 0 }] },
          { source: 'execute.md', value: 'title="B"', locations: [{ source: 'execute.md', index: 0 }] },
        ],
      }],
      entries: [
        {
          id: 'ready',
          source: 'execute.yml',
          index: 0,
          op: { action: 'close', number: 1 },
          locations: [{ source: 'execute.yml', index: 0 }],
        },
        {
          id: 'soft',
          source: 'execute.yml',
          index: 1,
          op: { action: 'add-labels', number: 1, labels: ['ui'] },
          locations: [{ source: 'execute.yml', index: 1 }],
          drift: { status: 'needs-confirmation', message: 'Remote state changed', changes: ['#1.labels'] },
          status: 'needs-confirmation',
          statusMessage: 'Remote state changed',
        },
        {
          id: 'hard',
          source: 'execute.yml',
          index: 2,
          op: { action: 'merge', number: 1 },
          locations: [{ source: 'execute.yml', index: 2 }],
          drift: { status: 'hard-failure', message: '#1 is closed' },
        },
        {
          id: 'conflict',
          source: 'execute.yml',
          index: 3,
          op: { action: 'set-title', number: 1, title: 'A' },
          locations: [{ source: 'execute.yml', index: 3 }, { source: 'execute.md', index: 0 }],
          sourceConflict: { groupId: 'source-conflict:#1:title', message: 'Source conflict for #1:title' },
          status: 'needs-confirmation',
          statusMessage: 'Source conflict for #1:title',
        },
      ],
    }

    const plan = deriveQueuePlan(queue)
    expect(plan.online).toBe(false)
    expect(plan.warnings).toEqual(['warning one'])
    expect(plan.extractions).toHaveLength(1)
    expect(plan.sourceConflicts).toHaveLength(1)
    expect(plan.items.map(item => item.status)).toEqual(['ready', 'needs-confirmation', 'hard-failure', 'source-conflict'])
    expect(plan.items[0]?.choices).toEqual([])
    expect(plan.items[1]?.choices).toEqual(PLAN_CHOICES_BY_STATUS['needs-confirmation'])
    expect(plan.items[1]?.message).toBe('Remote state changed')
    expect(plan.items[1]?.changes).toEqual(['#1.labels'])
    expect(plan.items[1]?.lastStatus).toBe('needs-confirmation')
    expect(plan.items[2]?.choices).toEqual(PLAN_CHOICES_BY_STATUS['hard-failure'])
    expect(plan.items[3]?.choices).toEqual([])
    expect(plan.items[3]?.sources).toEqual(['execute.yml', 'execute.md'])
    expect(plan.items[3]?.sourceConflict?.groupId).toBe('source-conflict:#1:title')
  })

  it('reflects journal recovery and needs-review states instead of drift choices', () => {
    const queue: QueueState = {
      upCount: 3,
      warnings: [],
      entries: [
        {
          id: 'applying',
          source: 'execute.yml',
          index: 0,
          op: { action: 'close-with-comment', number: 1, body: 'done' },
          locations: [{ source: 'execute.yml', index: 0 }],
          status: 'applying',
          drift: { status: 'needs-confirmation', message: 'drift' },
        },
        {
          id: 'applied',
          source: 'execute.yml',
          index: 1,
          op: { action: 'set-title', number: 1, title: 'New' },
          locations: [{ source: 'execute.yml', index: 1 }],
          status: 'remote-applied-local-pending',
        },
        {
          id: 'review',
          source: 'execute.yml',
          index: 2,
          op: { action: 'add-comment', number: 1, body: 'hi' },
          locations: [{ source: 'execute.yml', index: 2 }],
          status: 'needs-review',
          statusMessage: 'uncertain',
          drift: { status: 'hard-failure', message: 'drift' },
        },
      ],
    }
    const plan = deriveQueuePlan(queue)
    expect(plan.items.map(item => item.status)).toEqual(['recovering', 'recovering', 'needs-review'])
    expect(plan.items.map(item => item.choices)).toEqual([[], [], []])
    expect(plan.items[0]?.message).toContain('reconciliation runs')
    expect(plan.items[1]?.message).toContain('local cleanup')
    expect(plan.items[2]?.message).toBe('uncertain')
  })
})

describe('planQueueOnline', () => {
  it('observes queue snapshots itself before evaluating new operations', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: New title\n', 'utf8')
    await writeFile(join(dir, 'issues', '00001-one.md'), ['---', 'title: Old title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await saveSyncState(dir, createSyncState('Old title'))

    const plan = await planQueueOnline({
      provider: createProvider('Old title'),
      storageDirAbsolute: dir,
      executeFilePath,
    })
    expect(plan.items).toHaveLength(1)
    expect(plan.items[0]?.status).toBe('ready')
  })

  it('evaluates queue ops against live remote state with the shared evaluator', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(join(dir, 'execute.yml'), '- action: set-title\n  number: 1\n  title: New title\n', 'utf8')
    await writeFile(join(dir, 'issues', '00001-one.md'), ['---', 'title: Old title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    const state = createSyncState('Old title')
    await saveSyncState(dir, state)
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })

    const satisfied = await planQueueOnline({
      provider: createProvider('New title'),
      storageDirAbsolute: dir,
      executeFilePath,
    })
    expect(satisfied.online).toBe(true)
    expect(satisfied.items).toHaveLength(1)
    expect(satisfied.items[0]).toMatchObject({ status: 'satisfied', sources: ['execute.yml'] })
    expect(satisfied.items[0]?.choices).toEqual([])

    const drifted = await planQueueOnline({
      provider: createProvider('Something else'),
      storageDirAbsolute: dir,
      executeFilePath,
    })
    expect(drifted.items[0]?.status).toBe('needs-confirmation')
    expect(drifted.items[0]?.message).toContain('Remote state changed')
    expect(drifted.items[0]?.choices).toContain('continue')
  })

  it('filters to requested entry ids', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: close\n  number: 1\n- action: close\n  number: 2\n', 'utf8')
    await kernelSeed(dir, executeFilePath, [1, 2])
    const all = await planQueueOnline({ provider: createProvider('Title'), storageDirAbsolute: dir, executeFilePath })
    expect(all.items).toHaveLength(2)
    const filtered = await planQueueOnline({
      provider: createProvider('Title'),
      storageDirAbsolute: dir,
      executeFilePath,
      entryIds: [all.items[1]!.entryId],
    })
    expect(filtered.items).toHaveLength(1)
    expect(filtered.items[0]?.op).toEqual({ action: 'close', number: 2 })
  })

  it('skips live evaluation for journal recovery states', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: New title\n', 'utf8')
    await writeFile(join(dir, 'issues', '00001-one.md'), ['---', 'title: Old title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await saveSyncState(dir, createSyncState('Old title'))
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath })
    await recordOperationStatus(dir, { action: 'set-title', number: 1, title: 'New title' }, 'applying')
    const provider = createProvider('Old title')
    vi.mocked(provider.fetchItemSnapshot).mockRejectedValue(new Error('should not evaluate'))

    const plan = await planQueueOnline({ provider, storageDirAbsolute: dir, executeFilePath })
    expect(plan.items[0]?.status).toBe('recovering')
    expect(plan.items[0]?.choices).toEqual([])
    expect(provider.fetchItemSnapshot).not.toHaveBeenCalled()
  })

  it('reports a provider error as an error plan item instead of throwing', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    await kernelSeed(dir, executeFilePath, [1])
    const provider = createProvider('Title')
    vi.mocked(provider.fetchItemSnapshot).mockRejectedValue(new Error('network down'))
    const plan = await planQueueOnline({ provider, storageDirAbsolute: dir, executeFilePath })
    expect(plan.items[0]?.status).toBe('error')
    expect(plan.items[0]?.message).toContain('network down')
  })
})

async function kernelSeed(dir: string, executeFilePath: string, numbers: number[]): Promise<void> {
  const items: Record<string, unknown> = {}
  await mkdir(join(dir, 'issues'), { recursive: true })
  for (const number of numbers) {
    items[String(number)] = {
      number,
      kind: 'issue',
      state: 'open',
      lastUpdatedAt: '2026-01-01T00:00:00.000Z',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      filePath: `issues/${number}.md`,
      data: {
        item: {
          number,
          kind: 'issue',
          url: 'https://github.com/owner/repo/issues/1',
          state: 'open',
          title: 'Title',
          body: '',
          author: 'alice',
          labels: [],
          assignees: [],
          milestone: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          closedAt: null,
        },
        comments: [],
      },
    }
    await writeFile(join(dir, `issues/${number}.md`), ['---', 'title: Title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
  }
  const state = { version: 2, repo: 'owner/repo', items, executions: [] } as never
  await saveSyncState(dir, state)
  await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
}
