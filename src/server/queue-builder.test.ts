import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { observeQueueSnapshots } from '../core/queue-state'
import { recordOperationStatus } from '../execute/journal'
import { saveSyncState } from '../sync/state'
import { buildQueueState } from './queue-builder'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-queue-'))
  tempDirs.push(dir)
  return dir
}

describe('buildQueueState', () => {
  it('returns empty queue when no sources exist', async () => {
    const dir = await createTempDir()
    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })
    expect(queue.entries).toEqual([])
    expect(queue.upCount).toBe(0)
  })

  it('tags entries with their source', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, 'execute.yml'), '- action: close\n  number: 1\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'close #2\n', 'utf8')

    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })

    expect(queue.entries).toHaveLength(2)
    expect(queue.entries[0].source).toBe('execute.yml')
    expect(queue.entries[0].op).toMatchObject({ action: 'close', number: 1 })
    expect(queue.entries[1].source).toBe('execute.md')
    expect(queue.entries[1].op).toMatchObject({ action: 'close', number: 2 })
  })

  it('derives mirror entries from markdown frontmatter diffs', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    const filePath = 'issues/00005-sample.md'
    await writeFile(join(dir, filePath), [
      '---',
      'repo: owner/repo',
      'number: 5',
      'kind: issue',
      'url: https://github.com/owner/repo/issues/5',
      'state: closed',
      'title: Sample',
      'author: alice',
      'labels: []',
      'assignees: []',
      'milestone: null',
      'created_at: 2026-01-01T00:00:00Z',
      'updated_at: 2026-01-01T00:00:00Z',
      'closed_at: null',
      'last_synced_at: 2026-01-01T00:00:00Z',
      '---',
      '',
      '# Sample',
      '',
    ].join('\n'), 'utf8')

    await saveSyncState(dir, {
      version: 2,
      repo: 'owner/repo',
      items: {
        5: {
          number: 5,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-01T00:00:00Z',
          lastSyncedAt: '2026-01-01T00:00:00Z',
          filePath,
          data: {
            item: {
              number: 5,
              kind: 'issue',
              state: 'open',
              updatedAt: '2026-01-01T00:00:00Z',
              createdAt: '2026-01-01T00:00:00Z',
              closedAt: null,
              title: 'Sample',
              body: null,
              author: 'alice',
              labels: [],
              assignees: [],
              milestone: null,
            },
            comments: [],
          },
        },
      },
      executions: [],
    })

    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })

    expect(queue.entries.length).toBeGreaterThanOrEqual(1)
    const mirrorEntry = queue.entries.find(e => e.source === 'mirror')
    expect(mirrorEntry).toBeDefined()
    expect(mirrorEntry?.op).toMatchObject({ action: 'close', number: 5 })
    expect(mirrorEntry?.filePath).toBe(filePath)
    expect(mirrorEntry?.title).toBe('Sample')
  })

  it('populates entry.title from syncState for yml entries', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, 'execute.yml'), '- action: close\n  number: 7\n', 'utf8')

    await saveSyncState(dir, {
      version: 2,
      repo: 'owner/repo',
      items: {
        7: {
          number: 7,
          kind: 'issue',
          state: 'open',
          lastUpdatedAt: '2026-01-01T00:00:00Z',
          lastSyncedAt: '2026-01-01T00:00:00Z',
          filePath: 'issues/00007-needs-cleanup.md',
          data: {
            item: {
              number: 7,
              kind: 'issue',
              state: 'open',
              updatedAt: '2026-01-01T00:00:00Z',
              createdAt: '2026-01-01T00:00:00Z',
              closedAt: null,
              title: 'Needs cleanup',
              body: null,
              author: 'alice',
              labels: [],
              assignees: [],
              milestone: null,
            },
            comments: [],
          },
        },
      },
      executions: [],
    })

    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })

    const entry = queue.entries.find(e => 'number' in e.op && e.op.number === 7)
    expect(entry).toBeDefined()
    expect(entry?.title).toBe('Needs cleanup')
  })

  it('builds repo-level label entries without an item number', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, 'execute.yml'), [
      '- action: create-label',
      '  name: bug',
      '  color: d73a4a',
      '- action: delete-label',
      '  name: stale',
      '',
    ].join('\n'), 'utf8')

    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })

    expect(queue.entries).toHaveLength(2)
    expect(queue.entries[0]?.op).toEqual({ action: 'create-label', name: 'bug', color: 'd73a4a' })
    expect(queue.entries[0]?.title).toBeUndefined()
    expect(queue.entries[1]?.op).toEqual({ action: 'delete-label', name: 'stale' })
  })

  it('assigns stable ids based on content and source', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, 'execute.yml'), '- action: close\n  number: 1\n', 'utf8')
    const first = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })
    const second = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })
    expect(first.entries[0].id).toBe(second.entries[0].id)
  })
  it('attaches persisted journal status to queue entries', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, 'execute.yml'), '- action: close\n  number: 1\n', 'utf8')
    await recordOperationStatus(dir, { action: 'close', number: 1 }, 'needs-confirmation', { message: 'Remote changed' })
    const queue = await buildQueueState({
      storageDirAbsolute: dir,
      executeFilePath: join(dir, 'execute.yml'),
    })
    expect(queue.entries[0]).toMatchObject({
      status: 'needs-confirmation',
      statusMessage: 'Remote changed',
    })
  })

  it('shows soft drift, satisfied and untracked notices against the snapshot', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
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
    await writeFile(executeFilePath, '- action: add-labels\n  number: 1\n  labels: [ui]\n- action: close\n  number: 999\n', 'utf8')
    await saveSyncState(dir, makeState(['bug']))
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath })

    // Sync moved labels without ui -> soft drift.
    await saveSyncState(dir, makeState(['bug', 'p1']))
    const drifted = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    const labelEntry = drifted.entries.find(entry => entry.op.action === 'add-labels')
    expect(labelEntry?.drift?.status).toBe('needs-confirmation')
    expect(labelEntry?.drift?.message).toContain('labels: [bug] → [bug, ui] (remote: [bug, p1])')
    const untrackedEntry = drifted.entries.find(entry => 'number' in entry.op && entry.op.number === 999)
    expect(untrackedEntry?.drift?.status).toBe('untracked')

    // Once the remote label reaches ui, the op is already satisfied rather than drifted.
    await saveSyncState(dir, makeState(['bug', 'ui']))
    const satisfied = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(satisfied.entries.find(entry => entry.op.action === 'add-labels')?.drift?.status).toBe('satisfied')
  })

  it('uses the operation signature as a stable id across sources', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'close #1\n', 'utf8')
    const queue = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(queue.entries).toHaveLength(1)
    expect(queue.entries[0].locations.map(loc => loc.source).sort()).toEqual(['execute.md', 'execute.yml'])
    const again = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(again.entries[0].id).toBe(queue.entries[0].id)
  })

  it('reports structured source conflict groups and marks conflicting entries', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: A\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'set-title #1 "B"\n', 'utf8')
    const queue = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(queue.sourceConflicts).toHaveLength(1)
    const group = queue.sourceConflicts![0]!
    expect(group.key).toBe('#1:title')
    expect(group.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md'])
    expect(queue.entries).toHaveLength(2)
    for (const entry of queue.entries) {
      expect(entry.sourceConflict?.groupId).toBe(group.id)
      expect(entry.status).toBe('needs-confirmation')
      expect(entry.drift).toBeUndefined()
    }
    expect(queue.warnings.some(w => w.includes('Source conflict'))).toBe(false)
  })

  it('does not flag compatible additive label ops from different sources', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: add-labels\n  number: 1\n  labels: [a]\n', 'utf8')
    await writeFile(join(dir, 'execute.md'), 'label #1 b\n', 'utf8')
    const queue = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(queue.sourceConflicts ?? []).toEqual([])
    expect(queue.entries).toHaveLength(2)
    expect(queue.entries.every(entry => !entry.sourceConflict)).toBe(true)
  })

  it('evaluates repo-label ops offline against the repo snapshot', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(join(dir, 'repo.json'), JSON.stringify({
      repo: 'owner/repo',
      synced_at: '2026-01-01T00:00:00.000Z',
      labels: [{ name: 'bug', color: 'd73a4a', description: 'Broken', default: false }],
      milestones: [],
    }), 'utf8')
    await writeFile(executeFilePath, [
      '- action: delete-label',
      '  name: stale',
      '- action: update-label',
      '  name: missing',
      '  color: "000000"',
      '- action: create-label',
      '  name: bug',
      '  color: d73a4a',
      '  description: Broken',
      '- action: create-label',
      '  name: bug',
      '  color: "000000"',
      '',
    ].join('\n'), 'utf8')
    const queue = await buildQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(queue.entries.map(entry => entry.drift?.status)).toEqual(['satisfied', 'hard-failure', 'satisfied', 'hard-failure'])
    expect(queue.entries[0]?.drift?.message).toContain('already gone')
    expect(queue.entries[1]?.drift?.message).toContain('does not exist')
    expect(queue.entries[3]?.drift?.message).toContain('already exists with different')
  })
})
