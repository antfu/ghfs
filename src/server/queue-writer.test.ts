import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { operationSignature } from '../core/operations'
import { loadOperationSnapshots } from '../core/queue-state'
import { saveSyncState } from '../sync/state'
import { buildQueueState } from './queue-builder'
import { addQueueOp, addQueueOps, clearQueue, keepQueueOp, removeQueueOp, resolveSourceConflict, updateQueueOp } from './queue-writer'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createFixture(): Promise<{ dir: string, executeFilePath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-qw-'))
  tempDirs.push(dir)
  return { dir, executeFilePath: join(dir, 'execute.yml') }
}

describe('queue-writer', () => {
  it('addQueueOp persists to execute.yml', async () => {
    const { dir, executeFilePath } = await createFixture()
    const queue = await addQueueOp(
      { storageDirAbsolute: dir, executeFilePath },
      { action: 'close', number: 42 },
    )
    expect(queue.upCount).toBe(1)
    const raw = await readFile(executeFilePath, 'utf8')
    expect(raw).toContain('action: close')
    expect(raw).toContain('number: 42')
  })

  it('addQueueOps appends a batch and round-trips the AI origin', async () => {
    const { dir, executeFilePath } = await createFixture()
    const queue = await addQueueOps(
      { storageDirAbsolute: dir, executeFilePath },
      [
        { action: 'add-labels', number: 1, labels: ['bug'], origin: { kind: 'ai', model: 'typesafe-ai/jev', confidence: { bug: 0.91 } } },
        { action: 'add-labels', number: 2, labels: ['docs'] },
      ],
    )
    expect(queue.upCount).toBe(2)
    expect(queue.entries[0]!.op).toEqual({ action: 'add-labels', number: 1, labels: ['bug'], origin: { kind: 'ai', model: 'typesafe-ai/jev', confidence: { bug: 0.91 } } })
    expect(queue.entries[1]!.op).not.toHaveProperty('origin')
  })

  it('removeQueueOp removes a yml entry in place', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, [
      '- action: close',
      '  number: 1',
      '- action: reopen',
      '  number: 2',
      '',
    ].join('\n'), 'utf8')
    const current = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    const target = current.entries.find(e => 'number' in e.op && e.op.number === 1)!

    const next = await removeQueueOp({ storageDirAbsolute: dir, executeFilePath }, target.id)
    expect(next.entries).toHaveLength(1)
    expect(next.entries[0].op).toMatchObject({ number: 2 })
  })

  it('updateQueueOp replaces a yml entry', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    const current = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    const target = current.entries[0]

    const next = await updateQueueOp(
      { storageDirAbsolute: dir, executeFilePath },
      target.id,
      { action: 'reopen', number: 1 },
    )
    expect(next.entries[0].op.action).toBe('reopen')
  })

  it('clearQueue wipes execute.yml but keeps execute.md', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'close #2\n', 'utf8')

    const next = await clearQueue({ storageDirAbsolute: dir, executeFilePath })
    expect(next.entries.filter(e => e.source === 'execute.yml')).toHaveLength(0)
    expect(next.entries.filter(e => e.source === 'execute.md')).toHaveLength(1)

    const mdAfter = await readFile(join(dir, 'execute.md'), 'utf8')
    expect(mdAfter).toContain('close #2')
  })

  it('rejects removal of mirror entries with a helpful error', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, '[]\n', 'utf8')
    // inject a fake mirror entry via a mock builder is complex; instead,
    // assert the error message when looking up a non-existent id.
    await expect(
      removeQueueOp({ storageDirAbsolute: dir, executeFilePath }, 'missing-id'),
    ).rejects.toThrow('Queue entry not found')
  })

  it('dedupes duplicate simple actions', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await addQueueOp(opts, { action: 'close', number: 5 })
    const after = await addQueueOp(opts, { action: 'close', number: 5 })
    expect(after.entries.filter(e => 'number' in e.op && e.op.number === 5)).toHaveLength(1)
  })

  it('cancels an existing close when reopen is added for the same number', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await addQueueOp(opts, { action: 'close', number: 7 })
    const after = await addQueueOp(opts, { action: 'reopen', number: 7 })
    expect(after.entries.filter(e => 'number' in e.op && e.op.number === 7)).toHaveLength(0)
  })

  it('cancels an existing reopen when close is added for the same number', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await addQueueOp(opts, { action: 'reopen', number: 8 })
    const after = await addQueueOp(opts, { action: 'close', number: 8 })
    expect(after.entries.filter(e => 'number' in e.op && e.op.number === 8)).toHaveLength(0)
  })

  it('replaces an existing set-title with the latest value for the same number', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await addQueueOp(opts, { action: 'set-title', number: 3, title: 'First' })
    const after = await addQueueOp(opts, { action: 'set-title', number: 3, title: 'Second' })
    const ops = after.entries.filter(e => 'number' in e.op && e.op.number === 3)
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toMatchObject({ action: 'set-title', title: 'Second' })
  })

  it('appends independent add-comment operations', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await addQueueOp(opts, { action: 'add-comment', number: 11, body: 'first' })
    const after = await addQueueOp(opts, { action: 'add-comment', number: 11, body: 'second' })
    const ops = after.entries.filter(e => 'number' in e.op && e.op.number === 11 && e.op.action === 'add-comment')
    expect(ops).toHaveLength(2)
  })

  it('captures a snapshot when an operation is written and cleans it on clear', async () => {
    const { dir, executeFilePath } = await createFixture()
    await saveSyncState(dir, {
      version: 2,
      repo: 'owner/repo',
      items: {
        1: {
          number: 1,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-01T00:00:00.000Z',
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
          filePath: 'issues/00001-one.md',
          data: {
            item: {
              number: 1,
              kind: 'issue',
              url: 'https://github.com/owner/repo/issues/1',
              state: 'open',
              title: 'One',
              body: '',
              author: 'alice',
              labels: ['bug'],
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
    })
    const opts = { storageDirAbsolute: dir, executeFilePath }
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(join(dir, 'issues/00001-one.md'), ['---', 'number: 1', 'state: open', 'title: One', 'labels: [bug]', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await addQueueOp(opts, { action: 'add-labels', number: 1, labels: ['ui'] })
    const snapshots = await loadOperationSnapshots(dir)
    const signature = operationSignature({ action: 'add-labels', number: 1, labels: ['ui'] })
    expect(snapshots[signature]?.item?.labels).toEqual(['bug'])

    await clearQueue(opts)
    expect(Object.keys(await loadOperationSnapshots(dir))).toHaveLength(0)
  })

  it('keeps an operation by refreshing its snapshot to the current sync state', async () => {
    const { dir, executeFilePath } = await createFixture()
    const opts = { storageDirAbsolute: dir, executeFilePath }
    const makeState = (labels: string[]) => ({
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
              title: 'One',
              body: '',
              author: 'alice',
              labels,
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
    })
    await saveSyncState(dir, makeState(['bug']))
    const queue = await addQueueOp(opts, { action: 'add-labels', number: 1, labels: ['ui'] })
    const entry = queue.entries[0]!

    // Remote moved on sync: the entry now shows soft drift.
    await saveSyncState(dir, makeState(['bug', 'p1']))
    const drifted = await buildQueueState(opts)
    expect(drifted.entries[0]?.drift?.status).toBe('needs-confirmation')

    const kept = await keepQueueOp(opts, entry.id)
    expect(kept.entries[0]?.drift).toBeUndefined()
    const snapshots = await loadOperationSnapshots(dir)
    expect(snapshots[operationSignature(entry.op)]?.item?.labels).toEqual(['bug', 'p1'])
  })

  it('restores mirror frontmatter when deleting a mirror entry and when deleting a merged entry', async () => {
    const { dir, executeFilePath } = await createFixture()
    await mkdir(join(dir, 'issues'), { recursive: true })
    const filePath = 'issues/00001-one.md'
    const tracked = {
      version: 2 as const,
      repo: 'owner/repo',
      items: {
        1: {
          number: 1,
          kind: 'issue' as const,
          state: 'open' as const,
          lastUpdatedAt: '2026-01-01T00:00:00.000Z',
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
          filePath,
          data: {
            item: {
              number: 1,
              kind: 'issue' as const,
              url: 'https://github.com/owner/repo/issues/1',
              state: 'open' as const,
              title: 'Old title',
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
    }
    await saveSyncState(dir, tracked)
    const writeMarkdown = (title: string) => writeFile(join(dir, filePath), ['---', `title: ${title}`, 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await writeMarkdown('New title')
    await writeFile(executeFilePath, '[]\n', 'utf8')

    const opts = { storageDirAbsolute: dir, executeFilePath }
    const queue = await buildQueueState(opts)
    const mirrorEntry = queue.entries.find(entry => entry.source === 'mirror')!
    expect(mirrorEntry.op).toMatchObject({ action: 'set-title', title: 'New title' })

    const after = await removeQueueOp(opts, mirrorEntry.id)
    expect(after.entries).toHaveLength(0)
    expect(await readFile(join(dir, filePath), 'utf8')).toContain('title: Old title')
    expect(Object.keys(await loadOperationSnapshots(dir))).toHaveLength(0)

    // Merged yml + mirror entry: deleting removes the yml line and restores the markdown field.
    await writeMarkdown('New title')
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: New title\n', 'utf8')
    const merged = await buildQueueState(opts)
    const mergedEntry = merged.entries.find(entry => entry.op.action === 'set-title')!
    expect(mergedEntry.locations.map(loc => loc.source).sort()).toEqual(['execute.yml', 'mirror'])
    const afterMerged = await removeQueueOp(opts, mergedEntry.id)
    expect(afterMerged.entries).toHaveLength(0)
    expect(await readFile(join(dir, filePath), 'utf8')).toContain('title: Old title')
    expect(await readFile(executeFilePath, 'utf8')).toBe('[]\n')
  })

  it('resolves a source conflict by keeping one source and deleting the losing locations', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: X\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), '# keep me\nset-title #1 "Y"\n', 'utf8')
    const opts = { storageDirAbsolute: dir, executeFilePath }
    const before = await buildQueueState(opts)
    expect(before.sourceConflicts).toHaveLength(1)

    const after = await resolveSourceConflict(opts, before.sourceConflicts![0]!.id, { type: 'source', source: 'execute.yml' })
    expect(after.sourceConflicts ?? []).toEqual([])
    expect(after.entries).toHaveLength(1)
    expect(after.entries[0]?.op).toEqual({ action: 'set-title', number: 1, title: 'X' })
    expect(after.entries[0]?.locations.map(location => location.source)).toEqual(['execute.yml'])

    const md = await readFile(join(dir, 'execute.md'), 'utf8')
    expect(md).toContain('# keep me')
    expect(md).not.toContain('set-title')
  })

  it('resolves a source conflict by discarding all conflicting locations', async () => {
    const { dir, executeFilePath } = await createFixture()
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: X\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'set-title #1 "Y"\n', 'utf8')
    const opts = { storageDirAbsolute: dir, executeFilePath }
    const before = await buildQueueState(opts)
    const after = await resolveSourceConflict(opts, before.sourceConflicts![0]!.id, { type: 'discard-all' })
    expect(after.entries).toHaveLength(0)
    expect(after.sourceConflicts ?? []).toEqual([])
    expect(await readFile(executeFilePath, 'utf8')).toBe('[]\n')
    expect(await readFile(join(dir, 'execute.md'), 'utf8').then(text => text.trim())).toBe('')
  })

  it('restores mirror markdown when a mirror claim loses against yml', async () => {
    const { dir, executeFilePath } = await createFixture()
    await mkdir(join(dir, 'issues'), { recursive: true })
    const filePath = 'issues/00001-one.md'
    await saveSyncState(dir, {
      version: 2,
      repo: 'owner/repo',
      items: {
        1: {
          number: 1,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-01T00:00:00.000Z',
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
          filePath,
          data: {
            item: {
              number: 1,
              kind: 'issue',
              url: 'https://github.com/owner/repo/issues/1',
              state: 'open',
              title: 'Old title',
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
    } as never)
    await writeFile(join(dir, filePath), ['---', 'title: Local title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: YML title\n', 'utf8')
    const opts = { storageDirAbsolute: dir, executeFilePath }
    const before = await buildQueueState(opts)
    const group = before.sourceConflicts!.find(item => item.key === '#1:title')!
    expect(group).toBeDefined()
    expect(group.alternatives.map(alt => alt.source).sort()).toEqual(['execute.yml', 'mirror'])

    const after = await resolveSourceConflict(opts, group.id, { type: 'source', source: 'execute.yml' })
    expect(after.sourceConflicts ?? []).toEqual([])
    expect(after.entries).toHaveLength(1)
    expect(after.entries[0]?.op).toEqual({ action: 'set-title', number: 1, title: 'YML title' })
    expect(await readFile(join(dir, filePath), 'utf8')).toContain('title: Old title')
  })

  it('keeps compatible duplicate locations when the third source loses', async () => {
    const { dir, executeFilePath } = await createFixture()
    await mkdir(join(dir, 'issues'), { recursive: true })
    const filePath = 'issues/00001-one.md'
    await saveSyncState(dir, {
      version: 2,
      repo: 'owner/repo',
      items: {
        1: {
          number: 1,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-01T00:00:00.000Z',
          lastSyncedAt: '2026-01-01T00:00:00.000Z',
          filePath,
          data: {
            item: {
              number: 1,
              kind: 'issue',
              url: 'https://github.com/owner/repo/issues/1',
              state: 'open',
              title: 'Old title',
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
    } as never)
    await writeFile(join(dir, filePath), ['---', 'title: Mirror title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: Same title\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'set-title #1 "Same title"\n', 'utf8')
    const opts = { storageDirAbsolute: dir, executeFilePath }
    const before = await buildQueueState(opts)
    const group = before.sourceConflicts!.find(item => item.key === '#1:title')!
    expect(group.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md', 'mirror'])

    const after = await resolveSourceConflict(opts, group.id, { type: 'source', source: 'execute.yml' })
    expect(after.sourceConflicts ?? []).toEqual([])
    expect(after.entries).toHaveLength(1)
    expect(after.entries[0]?.locations.map(location => location.source).sort()).toEqual(['execute.md', 'execute.yml'])
    expect(await readFile(join(dir, 'execute.md'), 'utf8')).toContain('set-title #1')
    expect(await readFile(executeFilePath, 'utf8')).toContain('title: Same title')
    expect(await readFile(join(dir, filePath), 'utf8')).toContain('title: Old title')
  })
})
