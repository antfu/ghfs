import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { loadOperationSnapshots } from '../core/queue-state'
import { saveSyncState } from '../sync/state'
import { loadObservedQueueState } from './queue-reader'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('loadObservedQueueState', () => {
  it('observes newly queued operations before reporting offline drift', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghfs-queue-reader-'))
    tempDirs.push(dir)
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(executeFilePath, '- action: set-title\n  number: 1\n  title: New title\n', 'utf8')
    await writeFile(join(dir, 'issues', '00001-one.md'), ['---', 'title: Old title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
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
    })

    const queue = await loadObservedQueueState({ storageDirAbsolute: dir, executeFilePath })
    expect(queue.entries).toHaveLength(1)
    expect(queue.entries[0]?.drift).toBeUndefined()
    expect(Object.keys(await loadOperationSnapshots(dir))).toHaveLength(1)
  })
})
