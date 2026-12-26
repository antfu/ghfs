import type { SyncState } from '../../types'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { saveSyncState } from '../../sync/state'
import { loadMirrorSource } from './mirror'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('loadMirrorSource', () => {
  it('generates reopen/remove-labels/clear-milestone from frontmatter diff', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    await saveSyncState(dir, createSyncState({
      state: 'closed',
      labels: ['bug'],
      milestone: 'v1',
    }))

    await writeFile(join(dir, 'issues/00001-issue.md'), [
      '---',
      'title: Old title',
      'state: open',
      'labels: []',
      'assignees: []',
      'milestone: null',
      '---',
      '',
    ].join('\n'), 'utf8')

    const source = await loadMirrorSource(dir)
    expect(source.ops).toMatchObject([
      {
        action: 'reopen',
        number: 1,
        ifUnchangedSince: '2026-01-01T00:00:00.000Z',
      },
      {
        action: 'remove-labels',
        number: 1,
        labels: ['bug'],
        ifUnchangedSince: '2026-01-01T00:00:00.000Z',
      },
      {
        action: 'clear-milestone',
        number: 1,
        ifUnchangedSince: '2026-01-01T00:00:00.000Z',
      },
    ])
  })

  it('generates add-labels when only label additions are needed', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    await saveSyncState(dir, createSyncState({
      labels: [],
    }))

    await writeFile(join(dir, 'issues/00001-issue.md'), [
      '---',
      'title: Old title',
      'state: open',
      'labels: [enhancement]',
      'assignees: []',
      'milestone: null',
      '---',
      '',
    ].join('\n'), 'utf8')

    const source = await loadMirrorSource(dir)
    expect(source.ops).toMatchObject([
      {
        action: 'add-labels',
        number: 1,
        labels: ['enhancement'],
        ifUnchangedSince: '2026-01-01T00:00:00.000Z',
      },
    ])
  })

  it('generates set-labels when both additions and deletions are needed', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    await saveSyncState(dir, createSyncState({
      labels: ['bug'],
    }))

    await writeFile(join(dir, 'issues/00001-issue.md'), [
      '---',
      'title: Old title',
      'state: open',
      'labels: [enhancement]',
      'assignees: []',
      'milestone: null',
      '---',
      '',
    ].join('\n'), 'utf8')

    const source = await loadMirrorSource(dir)
    expect(source.ops).toMatchObject([
      {
        action: 'set-labels',
        number: 1,
        labels: ['enhancement'],
        ifUnchangedSince: '2026-01-01T00:00:00.000Z',
      },
    ])
  })

  it('does not queue set-title for a title with trailing whitespace', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    await saveSyncState(dir, createSyncState({
      title: 'Title with trailing space ',
    }))

    await writeFile(join(dir, 'issues/00001-issue.md'), [
      '---',
      'title: "Title with trailing space "',
      'state: open',
      'labels: []',
      'assignees: []',
      'milestone: null',
      '---',
      '',
    ].join('\n'), 'utf8')

    const source = await loadMirrorSource(dir)
    expect(source.ops).toEqual([])
  })

  it('emits warnings for missing markdown and invalid frontmatter', async () => {
    const dir = await createTempDir()
    await mkdir(join(dir, 'issues'), { recursive: true })
    await saveSyncState(dir, createSyncState())

    const sourceMissing = await loadMirrorSource(dir)
    expect(sourceMissing.warnings[0]).toContain('missing markdown')

    await writeFile(join(dir, 'issues/00001-issue.md'), 'not-frontmatter', 'utf8')
    const sourceInvalid = await loadMirrorSource(dir)
    expect(sourceInvalid.warnings[0]).toContain('invalid or missing frontmatter')
  })
})

function createSyncState(overrides: Partial<{ state: 'open' | 'closed', labels: string[], milestone: string | null, title: string }> = {}): SyncState {
  return {
    version: 2,
    executions: [],
    items: {
      1: {
        number: 1,
        kind: 'issue',
        state: overrides.state ?? 'open',
        lastUpdatedAt: '2026-01-01T00:00:00.000Z',
        lastSyncedAt: '2026-01-01T00:00:00.000Z',
        filePath: 'issues/00001-issue.md',
        data: {
          item: {
            number: 1,
            kind: 'issue',
            state: overrides.state ?? 'open',
            updatedAt: '2026-01-01T00:00:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            closedAt: null,
            title: overrides.title ?? 'Old title',
            body: 'Body',
            author: 'user',
            labels: overrides.labels ?? [],
            assignees: [],
            milestone: overrides.milestone ?? null,
            url: 'https://github.com/owner/repo/issues/1',
          },
          comments: [],
        },
      },
    },
  }
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-exec-mirror-test-'))
  tempDirs.push(dir)
  return dir
}
