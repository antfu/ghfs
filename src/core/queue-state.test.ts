import type { SyncItemState, SyncState } from '../types/sync-state'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { recordOperationStatus } from '../execute/journal'
import { saveSyncState } from '../sync/state'
import { operationSignature } from './operations'
import {
  createOperationSnapshot,
  loadOperationSnapshots,
  loadQueueState,
  observeQueueSnapshots,
  refreshOperationSnapshot,
  removeOperationRecord,
} from './queue-state'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-queue-state-'))
  tempDirs.push(dir)
  return dir
}

function makeItem(number: number, overrides: Partial<SyncItemState> & { item?: Partial<SyncItemState['data']['item']> } = {}): SyncItemState {
  const state = overrides.state ?? 'open'
  const updatedAt = overrides.lastUpdatedAt ?? '2026-01-01T00:00:00.000Z'
  return {
    number,
    kind: overrides.kind ?? 'issue',
    state,
    lastUpdatedAt: updatedAt,
    lastSyncedAt: updatedAt,
    filePath: overrides.filePath ?? `issues/${number}.md`,
    data: {
      item: {
        number,
        kind: overrides.kind ?? 'issue',
        url: `https://github.com/owner/repo/issues/${number}`,
        state,
        title: 'Title',
        body: '',
        author: 'alice',
        labels: [],
        assignees: [],
        milestone: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt,
        closedAt: null,
        ...overrides.item,
      },
      comments: [],
      ...(overrides.kind === 'pull'
        ? {
            pull: {
              isDraft: false,
              merged: false,
              mergedAt: null,
              baseRef: 'main',
              headRef: 'feature',
              requestedReviewers: [],
            },
          }
        : {}),
    },
  }
}

function makeSyncState(items: SyncItemState[]): SyncState {
  return {
    version: 2,
    repo: 'owner/repo',
    items: Object.fromEntries(items.map(item => [String(item.number), item])),
    executions: [],
  }
}

describe('queue snapshots', () => {
  it('captures target fields and references from op text and the mention graph', () => {
    const state = makeSyncState([
      makeItem(1, { item: { labels: ['bug'], assignees: ['alice'], milestone: 'v1', body: 'fixes #2' } }),
      makeItem(2, { state: 'closed', lastUpdatedAt: '2026-01-02T00:00:00.000Z' }),
      makeItem(3, { kind: 'pull', state: 'open' }),
    ])
    const op = { action: 'add-comment' as const, number: 1, body: 'see #3' }
    const snapshot = createOperationSnapshot(op, state, '2026-01-03T00:00:00.000Z')
    expect(snapshot).toMatchObject({
      capturedAt: '2026-01-03T00:00:00.000Z',
      item: {
        title: 'Title',
        state: 'open',
        labels: ['bug'],
        assignees: ['alice'],
        milestone: 'v1',
      },
    })
    expect(snapshot?.references?.map(ref => ref.number).sort()).toEqual([2, 3])
    expect(snapshot?.references?.find(ref => ref.number === 2)).toMatchObject({ state: 'closed', updatedAt: '2026-01-02T00:00:00.000Z' })
    expect(snapshot?.references?.find(ref => ref.number === 3)).toMatchObject({ state: 'open' })
  })

  it('finds references in parenthesized and bracketed mentions', () => {
    const state = makeSyncState([makeItem(1), makeItem(2), makeItem(3)])
    const snapshot = createOperationSnapshot(
      { action: 'add-comment', number: 1, body: 'fixes (#2) and [#3]' },
      state,
    )
    expect(snapshot?.references?.map(ref => ref.number).sort()).toEqual([2, 3])
  })

  it('keeps journal rows for repo-label operations during cleanup', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: create-label\n  name: bug\n  color: d73a4a\n', 'utf8')
    const state = makeSyncState([])
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    const op = { action: 'create-label' as const, name: 'bug', color: 'd73a4a' }
    await recordOperationStatus(dir, op, 'failed', { message: 'boom' })
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    const queue = await loadQueueState(dir)
    expect(queue.journal[operationSignature(op)]?.message).toBe('boom')
  })

  it('marks operations on untracked items as untracked and skips repo-label ops', () => {
    const state = makeSyncState([makeItem(1)])
    expect(createOperationSnapshot({ action: 'close', number: 999 }, state)).toMatchObject({ unavailable: 'untracked' })
    expect(createOperationSnapshot({ action: 'create-label', name: 'x', color: 'ffffff' }, state)).toBeUndefined()
  })

  it('records snapshots once per signature and never overwrites them on later observations', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: add-labels\n  number: 1\n  labels: [ui]\n', 'utf8')
    const issue = makeItem(1, { item: { labels: ['bug'] } })

    const first = await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: makeSyncState([issue]), capturedAt: '2026-01-01T00:00:00.000Z' })
    expect(first.changed).toBe(true)
    const signatures = Object.keys(await loadOperationSnapshots(dir))
    expect(signatures).toHaveLength(1)
    const signature = signatures[0]
    expect(signature).toBe(operationSignature({ action: 'add-labels', number: 1, labels: ['ui'] }))
    const firstSnapshot = (await loadOperationSnapshots(dir))[signature]
    expect(firstSnapshot.item?.labels).toEqual(['bug'])

    // A later sync changes the item; observation must keep the original anchor.
    const updatedIssue = makeItem(1, { item: { labels: ['bug', 'p1'] } })
    const second = await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: makeSyncState([updatedIssue]), capturedAt: '2026-02-01T00:00:00.000Z' })
    expect(second.changed).toBe(false)
    const stored = (await loadOperationSnapshots(dir))[signature]
    expect(stored.capturedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(stored.item?.labels).toEqual(['bug'])
  })

  it('drops snapshots and journal rows when the operation disappears from all sources', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    await mkdir(join(dir, 'issues'), { recursive: true })
    await writeFile(join(dir, 'issues/1.md'), ['---', 'number: 1', 'state: open', 'title: Title', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    const state = makeSyncState([makeItem(1)])
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    const op = { action: 'close' as const, number: 1 }
    await recordOperationStatus(dir, op, 'failed', { message: 'boom' })
    expect(Object.keys((await loadQueueState(dir)).snapshots)).toHaveLength(1)
    expect(Object.keys((await loadQueueState(dir)).journal)).toHaveLength(1)

    await writeFile(executeFilePath, '[]\n', 'utf8')
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    expect(Object.keys((await loadQueueState(dir)).snapshots)).toHaveLength(0)
    expect(Object.keys((await loadQueueState(dir)).journal)).toHaveLength(0)
  })

  it('does not clean up snapshots when a source fails to parse', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    await writeFile(executeFilePath, '[]\n', 'utf8')
    const mdPath = join(dir, 'execute.md')
    await writeFile(mdPath, 'close #1\n', 'utf8')
    const state = makeSyncState([makeItem(1)])
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    expect(Object.keys((await loadQueueState(dir)).snapshots)).toHaveLength(1)

    // Corrupt execute.yml and remove the md line; because yml is invalid, keep the snapshot.
    await writeFile(executeFilePath, '- action: close\n  number: [broken\n', 'utf8')
    await writeFile(mdPath, '', 'utf8')
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: state })
    expect(Object.keys((await loadQueueState(dir)).snapshots)).toHaveLength(1)
  })

  it('reads mirror source operations into snapshots and cleans them with the markdown', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    const filePath = 'issues/00001-issue.md'
    const tracked = makeItem(1, { filePath, item: { title: 'Old title', state: 'open' } })
    await writeFile(join(dir, filePath), ['---', 'title: New title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await writeFile(join(dir, 'execute.yml'), '[]\n', 'utf8')
    const state = makeSyncState([tracked])
    await saveSyncState(dir, state)

    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath: join(dir, 'execute.yml'), syncState: state })
    const snapshots = await loadOperationSnapshots(dir)
    const mirrorSignature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })
    expect(snapshots[mirrorSignature]?.item?.title).toBe('Old title')

    await writeFile(join(dir, filePath), ['---', 'title: Old title', 'state: open', 'labels: []', 'assignees: []', 'milestone: null', '---', ''].join('\n'), 'utf8')
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath: join(dir, 'execute.yml'), syncState: state })
    expect((await loadOperationSnapshots(dir))[mirrorSignature]).toBeUndefined()
  })

  it('refreshes a snapshot and clears journal state on keep, and removes records on discard', async () => {
    const dir = await createTempDir()
    const executeFilePath = join(dir, 'execute.yml')
    const op = { action: 'close' as const, number: 1 }
    await writeFile(executeFilePath, '- action: close\n  number: 1\n', 'utf8')
    await observeQueueSnapshots({ storageDirAbsolute: dir, executeFilePath, syncState: makeSyncState([makeItem(1)]) })
    await recordOperationStatus(dir, op, 'needs-confirmation', { message: 'changed' })

    await refreshOperationSnapshot(dir, op, { capturedAt: '2026-03-01T00:00:00.000Z', item: { title: 'Title', state: 'closed' } })
    const afterKeep = await loadQueueState(dir)
    expect(afterKeep.snapshots[operationSignature(op)]?.capturedAt).toBe('2026-03-01T00:00:00.000Z')
    expect(afterKeep.journal[operationSignature(op)]).toBeUndefined()

    await recordOperationStatus(dir, op, 'failed', { message: 'x' })
    await removeOperationRecord(dir, op)
    const afterDiscard = await loadQueueState(dir)
    expect(afterDiscard.snapshots[operationSignature(op)]).toBeUndefined()
    expect(afterDiscard.journal[operationSignature(op)]).toBeUndefined()
  })
})
