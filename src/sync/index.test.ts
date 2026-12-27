import type { GhfsResolvedConfig, SyncItemState } from '../types'
import type { ProviderItem, RepositoryProvider } from '../types/provider'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAiConfig } from '../config/load'
import { createMirrorBaseline, renderTrackedItemMarkdown } from '../core/mirror-extractions'
import { operationSignature } from '../core/operations'
import { loadOperationSnapshots, loadQueueState } from '../core/queue-state'
import { recordOperationStatus } from '../execute/journal'
import { loadMirrorSource } from '../execute/sources/mirror'
import { readAndValidateExecuteFile } from '../execute/validate'
import { GHFS_VERSION } from '../meta'
import { syncRepository } from './index'
import { getSyncStatePath, loadSyncState } from './state'

describe('syncRepository', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('uses open-only pagination when closed sync is disabled and skips unchanged items', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(join(storageDir, 'issues', '00001-issue-1.md'), '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          filePath: 'issues/00001-issue-1.md',
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* ({ state }: { state: string }) {
      if (state === 'open') {
        yield [createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        })]
      }
      else {
        yield []
      }
    })
    const fetchComments = vi.fn(async () => [])
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
    })

    const summary = await syncRepository({
      config: createConfig(cwd, { closed: false }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.scanned).toBe(1)
    expect(summary.selected).toBe(1)
    expect(summary.processed).toBe(1)
    expect(summary.skipped).toBe(1)
    expect(summary.updatedIssues).toBe(0)
    expect(summary.updatedPulls).toBe(0)
    expect(summary.durationMs).toBeGreaterThanOrEqual(0)
    expect(summary.written).toBe(0)
    expect(fetchComments).not.toHaveBeenCalled()

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']?.lastUpdatedAt).toBe('2026-01-10T00:00:00.000Z')
    expect(syncState.items['1']?.lastSyncedAt).toBe(summary.syncedAt)
    expect(syncState.lastSyncRun?.counters.skipped).toBe(1)
    expect(syncState.lastSyncRun?.counters.processed).toBe(1)

    await expect(stat(join(storageDir, 'issues.md'))).resolves.toBeDefined()
    await expect(stat(join(storageDir, 'pulls.md'))).resolves.toBeDefined()
    await expect(stat(join(storageDir, 'repo.json'))).resolves.toBeDefined()

    await rm(cwd, { recursive: true, force: true })
  })

  it('drops a tracked open item that was closed remotely during an incremental sync', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const markdownPath = join(storageDir, 'issues', '00001-issue-1.md')
    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(markdownPath, '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-04T00:00:00.000Z',
          filePath: 'issues/00001-issue-1.md',
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    // The issue was closed on GitHub after `lastSyncedAt`, so the open-only
    // incremental listing no longer contains it.
    const paginateItems = vi.fn(async function* ({ state }: { state: string }) {
      if (state === 'closed')
        yield [createIssue({ number: 1, kind: 'issue', state: 'closed', updatedAt: '2026-01-06T00:00:00.000Z', title: 'Issue 1' })]
      else
        yield []
    })
    const provider = createMockProvider({ paginateItems })

    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']).toBeUndefined()
    await expect(stat(markdownPath)).rejects.toThrow()

    await rm(cwd, { recursive: true, force: true })
  })

  it('removes a tracked item that changes state between the open and closed listings', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const markdownPath = join(storageDir, 'issues', '00001-issue-1.md')
    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(markdownPath, '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-04T00:00:00.000Z',
          filePath: 'issues/00001-issue-1.md',
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* ({ state }: { state: string }) {
      if (state === 'open')
        yield [createIssue({ number: 1, kind: 'issue', state: 'open', updatedAt: '2026-01-06T00:00:00.000Z', title: 'Issue 1' })]
      else
        yield [createIssue({ number: 1, kind: 'issue', state: 'closed', updatedAt: '2026-01-07T00:00:00.000Z', title: 'Issue 1' })]
    })
    const provider = createMockProvider({ paginateItems })

    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']).toBeUndefined()
    await expect(stat(markdownPath)).rejects.toThrow()

    await rm(cwd, { recursive: true, force: true })
  })

  it('drops a tracked open pull request that was closed remotely during an incremental sync', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const markdownPath = join(storageDir, 'pulls', '00001-pr-1.md')
    const patchPath = join(storageDir, 'pulls', '00001-pr-1.patch')
    await mkdir(join(storageDir, 'pulls'), { recursive: true })
    await writeFile(markdownPath, '# existing\n', 'utf8')
    await writeFile(patchPath, 'diff --git a/file b/file\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'pull',
          state: 'open',
          updatedAt: '2026-01-04T00:00:00.000Z',
          filePath: 'pulls/00001-pr-1.md',
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* ({ state }: { state: string }) {
      if (state === 'closed')
        yield [createIssue({ number: 1, kind: 'pull', state: 'closed', updatedAt: '2026-01-06T00:00:00.000Z', title: 'PR 1' })]
      else
        yield []
    })
    const provider = createMockProvider({ paginateItems })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(summary.patchesDeleted).toBe(1)
    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']).toBeUndefined()
    await expect(stat(markdownPath)).rejects.toThrow()
    await expect(stat(patchPath)).rejects.toThrow()

    await rm(cwd, { recursive: true, force: true })
  })

  it('fetches updated items even when the repository updated_at is unchanged', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(join(storageDir, 'pulls'), { recursive: true })
    await writeFile(join(storageDir, 'pulls', '00001-pr-1.md'), '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      // Same as the mocked repository `updated_at`: reviews and comments don't bump it
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'pull',
          state: 'open',
          updatedAt: '2026-01-04T00:00:00.000Z',
          filePath: 'pulls/00001-pr-1.md',
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* ({ state }: { state: string }) {
      if (state !== 'open')
        return
      yield [createIssue({
        number: 1,
        kind: 'pull',
        state: 'open',
        updatedAt: '2026-01-06T00:00:00.000Z',
        title: 'PR 1',
      })]
    })
    const fetchComments = vi.fn(async () => [])
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
    })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(paginateItems).toHaveBeenCalledWith(expect.objectContaining({ since: '2026-01-05T00:00:00.000Z' }))
    expect(fetchComments).toHaveBeenCalled()
    expect(summary.scanned).toBe(1)
    expect(summary.updatedPulls).toBe(1)

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']?.lastUpdatedAt).toBe('2026-01-06T00:00:00.000Z')
    expect(syncState.lastSyncedAt).toBe(summary.syncedAt)
    expect(syncState.lastSince).toBe('2026-01-05T00:00:00.000Z')

    await rm(cwd, { recursive: true, force: true })
  })

  it('regenerates markdown from sync state on ghfs version mismatch', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-10T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    tracked.data.item.reactions = {
      totalCount: 3,
      plusOne: 2,
      minusOne: 0,
      laugh: 0,
      hooray: 0,
      confused: 0,
      heart: 1,
      rocket: 0,
      eyes: 0,
    }
    tracked.data.comments = [
      {
        id: 10,
        body: 'Looks good',
        createdAt: '2026-01-01T03:00:00.000Z',
        updatedAt: '2026-01-01T03:00:00.000Z',
        author: 'alice',
        reactions: {
          totalCount: 1,
          plusOne: 0,
          minusOne: 0,
          laugh: 1,
          hooray: 0,
          confused: 0,
          heart: 0,
          rocket: 0,
          eyes: 0,
        },
      },
    ]

    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(join(storageDir, 'issues', '00001-issue-1.md'), '# stale\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: '0.0.0',
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: tracked,
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield []
    })
    const provider = createMockProvider({
      paginateItems,
    })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(summary.scanned).toBe(0)
    expect(summary.written).toBe(0)
    expect(paginateItems).toHaveBeenCalled()
    const markdown = await readFile(join(storageDir, 'issues', '00001-issue-1.md'), 'utf8')
    expect(markdown).toContain('> `👍 2` | `❤️ 1`')
    expect(markdown).toContain('> `😄 1`')

    const syncState = await loadSyncState(storageDir)
    expect(syncState.ghfsVersion).toBe(GHFS_VERSION)

    await rm(cwd, { recursive: true, force: true })
  })

  it('syncs only pull requests when sync.issues is disabled', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        createIssue({
          number: 2,
          kind: 'pull',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'PR 2',
        }),
      ]
    })

    const fetchComments = vi.fn(async () => [])
    const fetchPullMetadata = vi.fn(async () => {
      return {
        isDraft: false,
        merged: false,
        mergedAt: null,
        baseRef: 'main',
        headRef: 'feature',
        requestedReviewers: [],
      }
    })

    const provider = createMockProvider({
      paginateItems,
      fetchComments,
      fetchPullMetadata,
    })

    const summary = await syncRepository({
      config: createConfig(cwd, {
        issues: false,
        pulls: true,
        patches: false,
      }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.scanned).toBe(1)
    expect(summary.selected).toBe(1)
    expect(summary.processed).toBe(1)
    expect(summary.skipped).toBe(0)
    expect(summary.written).toBe(1)
    expect(summary.updatedIssues).toBe(0)
    expect(summary.updatedPulls).toBe(1)
    expect(fetchPullMetadata).toHaveBeenCalledTimes(1)
    expect(fetchPullMetadata).toHaveBeenCalledWith(2)
    expect(fetchComments).toHaveBeenCalledTimes(1)
    expect(fetchComments).toHaveBeenCalledWith(2)

    await expect(stat(join(cwd, '.ghfs', 'issues', '00001-issue-1.md'))).rejects.toThrow()
    await expect(stat(join(cwd, '.ghfs', 'pulls', '00002-pr-2.md'))).resolves.toBeDefined()
    await expect(stat(join(cwd, '.ghfs', 'issues.md'))).resolves.toBeDefined()
    await expect(stat(join(cwd, '.ghfs', 'pulls.md'))).resolves.toBeDefined()
    await expect(stat(join(cwd, '.ghfs', 'repo.json'))).resolves.toBeDefined()

    await rm(cwd, { recursive: true, force: true })
  })

  it('persists latest reviewer states to sync state and markdown frontmatter', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 2,
          kind: 'pull',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'PR 2',
        }),
      ]
    })
    const fetchPullMetadata = vi.fn(async () => ({
      isDraft: false,
      merged: false,
      mergedAt: null,
      baseRef: 'main',
      headRef: 'feature',
      requestedReviewers: ['alice'],
      reviewDecision: 'changes_requested' as const,
      reviewerStates: [
        { login: 'alice', state: 'changes_requested' as const },
        { login: 'bob', state: 'approved' as const },
      ],
    }))
    const provider = createMockProvider({ paginateItems, fetchPullMetadata })

    const summary = await syncRepository({
      config: createConfig(cwd, { issues: false, pulls: true, patches: false }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.written).toBe(1)
    const syncState = await loadSyncState(join(cwd, '.ghfs'))
    expect(syncState.items['2']?.data.pull?.reviewerStates).toEqual([
      { login: 'alice', state: 'changes_requested' },
      { login: 'bob', state: 'approved' },
    ])
    const markdown = await readFile(join(cwd, '.ghfs', 'pulls', '00002-pr-2.md'), 'utf8')
    expect(markdown).toContain('review_decision: changes_requested')
    expect(markdown).toContain('reviewer_states:')
    expect(markdown).toContain('- login: alice')
    expect(markdown).toContain('state: changes_requested')
    expect(markdown).toContain('- login: bob')
    expect(markdown).toContain('state: approved')

    await rm(cwd, { recursive: true, force: true })
  })

  it('backfills only pull metadata for a tracked pull whose cached metadata lacks reviewer states', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const filePath = 'pulls/00002-pr-2.md'
    const tracked = createTrackedItem({
      number: 2,
      kind: 'pull',
      state: 'open',
      updatedAt: '2026-01-10T00:00:00.000Z',
      filePath,
    })
    tracked.data.item.title = 'PR 2'
    await mkdir(join(storageDir, 'pulls'), { recursive: true })
    await writeFile(join(storageDir, filePath), '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        2: tracked,
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 2,
          kind: 'pull',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'PR 2',
        }),
      ]
    })
    const fetchPullMetadata = vi.fn(async () => ({
      isDraft: false,
      merged: false,
      mergedAt: null,
      baseRef: 'main',
      headRef: 'feature',
      requestedReviewers: [],
      reviewerStates: [{ login: 'alice', state: 'approved' as const }],
    }))
    const fetchComments = vi.fn(async () => [])
    const fetchPullCommits = vi.fn(async () => [])
    const fetchTimeline = vi.fn(async () => [])
    const fetchReviewComments = vi.fn(async () => [])
    const provider = createMockProvider({
      paginateItems,
      fetchPullMetadata,
      fetchComments,
      fetchPullCommits,
      fetchTimeline,
      fetchReviewComments,
    })

    const summary = await syncRepository({
      config: createConfig(cwd, { issues: false, pulls: true }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(summary.skipped).toBe(0)
    expect(summary.written).toBe(1)
    expect(fetchPullMetadata).toHaveBeenCalledWith(2)
    expect(fetchComments).not.toHaveBeenCalled()
    expect(fetchPullCommits).not.toHaveBeenCalled()
    expect(fetchTimeline).not.toHaveBeenCalled()
    expect(fetchReviewComments).not.toHaveBeenCalled()
    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['2']?.data.pull?.reviewerStates).toEqual([
      { login: 'alice', state: 'approved' },
    ])
    const markdown = await readFile(join(storageDir, filePath), 'utf8')
    expect(markdown).toContain('reviewer_states:')
    expect(markdown).toContain('- login: alice')
    expect(markdown).toContain('state: approved')

    await rm(cwd, { recursive: true, force: true })
  })

  it('renames local markdown when title changes without tracked state', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(join(storageDir, 'issues', '00001-old-title.md'), '# stale title\n', 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield [createIssue({
        number: 1,
        kind: 'issue',
        state: 'open',
        updatedAt: '2026-01-15T00:00:00.000Z',
        title: 'New Title',
      })]
    })
    const fetchComments = vi.fn(async () => [])
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
    })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.processed).toBe(1)
    expect(summary.written).toBe(1)

    const renamedPath = join(storageDir, 'issues', '00001-new-title.md')
    await expect(stat(renamedPath)).resolves.toBeDefined()
    await expect(stat(join(storageDir, 'issues', '00001-old-title.md'))).rejects.toThrow()
    await expect(readFile(renamedPath, 'utf8')).resolves.toContain('# New Title')

    await rm(cwd, { recursive: true, force: true })
  })

  it('reconciles markdown files by scan after sync', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const trackedRenamed = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-10T00:00:00.000Z',
      filePath: 'issues/00001-old-title.md',
    })
    trackedRenamed.data.item.title = 'Renamed Issue'

    const trackedMissing = createTrackedItem({
      number: 2,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-11T00:00:00.000Z',
      filePath: 'issues/00002-issue-2.md',
    })

    await mkdir(join(storageDir, 'issues'), { recursive: true })
    await writeFile(join(storageDir, 'issues', '00001-old-title.md'), '# stale title\n', 'utf8')
    await writeFile(join(storageDir, 'issues', '00099-extra.md'), '# extra item\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-02T00:00:00.000Z',
      items: {
        1: trackedRenamed,
        2: trackedMissing,
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield []
    })
    const provider = createMockProvider({ paginateItems })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(paginateItems).toHaveBeenCalled()
    expect(summary.written).toBe(1)
    expect(summary.moved).toBe(2)
    await expect(stat(join(storageDir, 'issues', '00001-renamed-issue.md'))).resolves.toBeDefined()
    await expect(stat(join(storageDir, 'issues', '00002-issue-2.md'))).resolves.toBeDefined()
    await expect(stat(join(storageDir, 'issues', '00099-extra.md'))).rejects.toThrow()
    await expect(stat(join(storageDir, 'issues', 'closed', '00099-extra.md'))).resolves.toBeDefined()

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']?.filePath).toBe('issues/00001-renamed-issue.md')
    expect(syncState.items['2']?.filePath).toBe('issues/00002-issue-2.md')

    await rm(cwd, { recursive: true, force: true })
  })

  it('emits reporter lifecycle callbacks for sync progress', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const paginateItems = vi.fn(async function* () {
      yield [createIssue({
        number: 4,
        kind: 'issue',
        state: 'open',
        updatedAt: '2026-01-12T00:00:00.000Z',
        title: 'Issue 4',
      })]
    })
    const fetchComments = vi.fn(async () => [])
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
    })

    const events: string[] = []
    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
      reporter: {
        onStart: () => events.push('start'),
        onStageStart: event => events.push(`stage:start:${event.stage}`),
        onStageUpdate: (event) => {
          if (event.stage === 'fetch')
            events.push(`stage:update:${event.stage}`)
        },
        onStageEnd: event => events.push(`stage:end:${event.stage}`),
        onComplete: () => events.push('complete'),
      },
    })

    expect(summary.processed).toBe(1)
    expect(events).toContain('start')
    expect(events).toContain('stage:start:metadata')
    expect(events).toContain('stage:start:pagination')
    expect(events).toContain('stage:start:fetch')
    expect(events).toContain('stage:end:save')
    expect(events).toContain('stage:update:fetch')
    expect(events).toContain('complete')

    await rm(cwd, { recursive: true, force: true })
  })

  it('drops closed items without a local file when backfill is disabled', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        createIssue({
          number: 2,
          kind: 'pull',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'PR 2',
        }),
      ]
    })
    const fetchComments = vi.fn(async () => [])
    const fetchPullMetadata = vi.fn(async () => ({
      isDraft: false,
      merged: false,
      mergedAt: null,
      baseRef: 'main',
      headRef: 'feature',
      requestedReviewers: [],
    }))
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
      fetchPullMetadata,
    })

    const summary = await syncRepository({
      config: createConfig(cwd, { closed: true, backfill: false }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(paginateItems).toHaveBeenCalledWith({ state: 'all', since: undefined })
    expect(summary.processed).toBe(2)
    expect(summary.written).toBe(0)
    expect(summary.updatedIssues).toBe(0)
    expect(summary.updatedPulls).toBe(0)
    expect(fetchComments).not.toHaveBeenCalled()
    expect(fetchPullMetadata).not.toHaveBeenCalled()
    await expect(stat(join(storageDir, 'issues', 'closed', '00001-issue-1.md'))).rejects.toThrow()
    await expect(stat(join(storageDir, 'pulls', 'closed', '00002-pr-2.md'))).rejects.toThrow()
    const syncState = await loadSyncState(storageDir)
    expect(syncState.items).toEqual({})

    await rm(cwd, { recursive: true, force: true })
  })

  it('backfills a closed issue and pull request without local files on a full sync', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        createIssue({
          number: 2,
          kind: 'pull',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'PR 2',
        }),
      ]
    })
    const fetchComments = vi.fn(async () => [])
    const fetchPullPatch = vi.fn(async () => 'diff --git a/file b/file\n')
    const provider = createMockProvider({
      paginateItems,
      fetchComments,
      fetchPullPatch,
    })

    const summary = await syncRepository({
      config: createConfig(cwd, { closed: true, backfill: true, patches: 'all' }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.processed).toBe(2)
    expect(summary.written).toBe(2)
    expect(summary.updatedIssues).toBe(1)
    expect(summary.updatedPulls).toBe(1)
    expect(summary.totalIssues).toBe(1)
    expect(summary.totalPulls).toBe(1)
    expect(summary.patchesWritten).toBe(1)
    expect(fetchComments).toHaveBeenCalledWith(1)
    expect(fetchComments).toHaveBeenCalledWith(2)
    expect(fetchPullPatch).toHaveBeenCalledWith(2)

    const issuePath = join(storageDir, 'issues', 'closed', '00001-issue-1.md')
    const pullPath = join(storageDir, 'pulls', 'closed', '00002-pr-2.md')
    const patchPath = join(storageDir, 'pulls', '00002-pr-2.patch')
    await expect(stat(issuePath)).resolves.toBeDefined()
    await expect(stat(pullPath)).resolves.toBeDefined()
    expect(await readFile(patchPath, 'utf8')).toBe('diff --git a/file b/file\n')

    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']?.filePath).toBe('issues/closed/00001-issue-1.md')
    expect(syncState.items['1']?.state).toBe('closed')
    expect(syncState.items['2']?.filePath).toBe('pulls/closed/00002-pr-2.md')
    expect(syncState.items['2']?.state).toBe('closed')
    expect(syncState.items['2']?.patchPath).toBe('pulls/00002-pr-2.patch')

    await rm(cwd, { recursive: true, force: true })
  })

  it('keeps a tracked closed item when its local file exists without backfill', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    const filePath = 'issues/closed/00001-issue-1.md'
    await mkdir(join(storageDir, 'issues', 'closed'), { recursive: true })
    await writeFile(join(storageDir, filePath), '# existing\n', 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: createTrackedItem({
          number: 1,
          kind: 'issue',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          filePath,
        }),
      },
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'closed',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
      ]
    })
    const fetchComments = vi.fn(async () => [])
    const provider = createMockProvider({ paginateItems, fetchComments })

    const summary = await syncRepository({
      config: createConfig(cwd, { closed: true, backfill: false }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      full: true,
    })

    expect(summary.processed).toBe(1)
    expect(summary.skipped).toBe(1)
    expect(summary.written).toBe(0)
    expect(fetchComments).not.toHaveBeenCalled()
    expect(await readFile(join(storageDir, filePath), 'utf8')).toBe('# existing\n')
    const syncState = await loadSyncState(storageDir)
    expect(syncState.items['1']?.filePath).toBe(filePath)
    expect(syncState.items['1']?.state).toBe('closed')

    await rm(cwd, { recursive: true, force: true })
  })

  it('passes the since cursor on incremental sync with backfill enabled', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(storageDir, { recursive: true })
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {},
      executions: [],
    }, null, 2), 'utf8')

    const paginateItems = vi.fn(async function* (options: { state: string, since?: string }) {
      if (options.state === 'all' && options.since === '2026-01-05T00:00:00.000Z') {
        yield [
          createIssue({
            number: 3,
            kind: 'issue',
            state: 'closed',
            updatedAt: '2026-01-10T00:00:00.000Z',
            title: 'Issue 3',
          }),
        ]
      }
    })
    const provider = createMockProvider({ paginateItems })

    const summary = await syncRepository({
      config: createConfig(cwd, { closed: true, backfill: true }),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
    })

    expect(summary.since).toBe('2026-01-05T00:00:00.000Z')
    expect(paginateItems).toHaveBeenCalledWith({ state: 'all', since: '2026-01-05T00:00:00.000Z' })
    expect(summary.written).toBe(1)
    await expect(stat(join(storageDir, 'issues', 'closed', '00003-issue-3.md'))).resolves.toBeDefined()
    const syncState = await loadSyncState(storageDir)
    expect(syncState.lastSince).toBe('2026-01-05T00:00:00.000Z')
    expect(syncState.items['3']?.state).toBe('closed')

    await rm(cwd, { recursive: true, force: true })
  })
  it('preserves local markdown edits when the remote item updates', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-preserve-local-'))
    const storageDir = join(cwd, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: {
          ...createTrackedItem({
            number: 1,
            kind: 'issue',
            state: 'open',
            updatedAt: '2026-01-02T00:00:00.000Z',
            filePath: 'issues/00001-issue-1.md',
          }),
          mirrorBaseline: {
            version: 1 as const,
            description: 'Issue 1 body',
            comments: '_No comments._',
          },
        },
      },
      executions: [],
    }, null, 2), 'utf8')
    const markdownPath = join(issuesDir, '00001-issue-1.md')
    const localEdit = '# My local edit\n\nDo not overwrite me\n'
    await writeFile(markdownPath, localEdit, 'utf8')
    const paginateItems = vi.fn(async function* () {
      yield [createIssue({
        number: 1,
        kind: 'issue',
        state: 'open',
        updatedAt: '2026-01-10T00:00:00.000Z',
        title: 'Issue 1',
      })]
    })
    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider: createMockProvider({ paginateItems }),
    })
    await expect(readFile(markdownPath, 'utf8')).resolves.toBe(localEdit)
    await rm(cwd, { recursive: true, force: true })
  })

  it('updates the local markdown for remote changes after a timestamp-only drift', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-timestamp-drift-'))
    const storageDir = join(cwd, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-02T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    const previousMarkdown = renderTrackedItemMarkdown(tracked, 'owner/repo', '2026-01-03T00:00:00.000Z')
    await writeFile(join(issuesDir, '00001-issue-1.md'), previousMarkdown, 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-05T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: {
          ...tracked,
          // A skipped sync advanced the tracked timestamp without rewriting the file.
          lastSyncedAt: '2026-01-05T00:00:00.000Z',
          mirrorBaseline: createMirrorBaseline(previousMarkdown),
        },
      },
      executions: [],
    }, null, 2), 'utf8')
    const paginateItems = vi.fn(async function* () {
      yield [{
        ...createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        labels: ['documentation'],
      }]
    })

    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider: createMockProvider({ paginateItems }),
      full: true,
    })

    const markdown = await readFile(join(issuesDir, '00001-issue-1.md'), 'utf8')
    expect(markdown).toContain('  - documentation')
    const mirror = await loadMirrorSource(storageDir)
    expect(mirror.ops).toEqual([])
    await rm(cwd, { recursive: true, force: true })
  })

  it('keeps locally edited fields while applying remote changes without mirror reverse ops', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-merge-local-fields-'))
    const storageDir = join(cwd, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-02T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    const previousMarkdown = renderTrackedItemMarkdown(tracked, 'owner/repo', '2026-01-02T00:00:00.000Z')
    const markdownPath = join(issuesDir, '00001-issue-1.md')
    await writeFile(markdownPath, previousMarkdown.replace('title: Issue 1', 'title: Local title'), 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-02T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: {
          ...tracked,
          mirrorBaseline: createMirrorBaseline(previousMarkdown),
        },
      },
      executions: [],
    }, null, 2), 'utf8')
    const paginateItems = vi.fn(async function* () {
      yield [{
        ...createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        labels: ['documentation'],
      }]
    })

    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider: createMockProvider({ paginateItems }),
      full: true,
    })

    const markdown = await readFile(markdownPath, 'utf8')
    expect(markdown).toContain('title: Local title')
    expect(markdown).toContain('  - documentation')
    const mirror = await loadMirrorSource(storageDir)
    expect(mirror.ops).toMatchObject([{ action: 'set-title', number: 1, title: 'Local title' }])
    await rm(cwd, { recursive: true, force: true })
  })

  it('keeps locally edited body while applying remote metadata without mirror reverse ops', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-merge-local-body-'))
    const storageDir = join(cwd, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-02T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    const previousMarkdown = renderTrackedItemMarkdown(tracked, 'owner/repo', '2026-01-02T00:00:00.000Z')
    const markdownPath = join(issuesDir, '00001-issue-1.md')
    await writeFile(markdownPath, previousMarkdown.replace('Issue 1 body', 'Local body edit'), 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-02T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: {
          ...tracked,
          mirrorBaseline: createMirrorBaseline(previousMarkdown),
        },
      },
      executions: [],
    }, null, 2), 'utf8')
    const paginateItems = vi.fn(async function* () {
      yield [{
        ...createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
        labels: ['documentation'],
      }]
    })

    await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider: createMockProvider({ paginateItems }),
      full: true,
    })

    const markdown = await readFile(markdownPath, 'utf8')
    expect(markdown).toContain('Local body edit')
    expect(markdown).toContain('  - documentation')
    const mirror = await loadMirrorSource(storageDir)
    expect(mirror.ops).toEqual([])
    expect(mirror.extractions).toMatchObject([{ action: 'set-body', number: 1, body: 'Local body edit' }])
    await rm(cwd, { recursive: true, force: true })
  })

  it('keeps the mirror baseline when an unchanged item is skipped', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-keep-baseline-'))
    const storageDir = join(cwd, '.ghfs')
    const issuesDir = join(storageDir, 'issues')
    await mkdir(issuesDir, { recursive: true })
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-02T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    const previousMarkdown = renderTrackedItemMarkdown(tracked, 'owner/repo', '2026-01-02T00:00:00.000Z')
    await writeFile(join(issuesDir, '00001-issue-1.md'), previousMarkdown, 'utf8')
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-02T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {
        1: {
          ...tracked,
          mirrorBaseline: createMirrorBaseline(previousMarkdown),
        },
      },
      executions: [],
    }, null, 2), 'utf8')
    const paginateItems = vi.fn(async function* () {
      yield [createIssue({
        number: 1,
        kind: 'issue',
        state: 'open',
        updatedAt: '2026-01-02T00:00:00.000Z',
        title: 'Issue 1',
      })]
    })

    const summary = await syncRepository({
      config: createConfig(cwd),
      repo: 'owner/repo',
      token: 'test-token',
      provider: createMockProvider({ paginateItems }),
      full: true,
    })

    expect(summary.skipped).toBe(1)
    expect(summary.written).toBe(0)
    const state = await loadSyncState(storageDir)
    expect(state.items['1']?.mirrorBaseline?.description).toBe('Issue 1 body')
    expect(state.items['1']?.mirrorBaseline?.fields).toMatchObject({ title: 'Issue 1', labels: [] })
    await rm(cwd, { recursive: true, force: true })
  })

  it('keeps the previous cursor and state when materialization fails, then recovers', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(storageDir, { recursive: true })
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      ghfsVersion: GHFS_VERSION,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: {},
      executions: [],
    }, null, 2), 'utf8')

    const blocker = join(storageDir, 'issues', '00001-issue-1.md')
    await mkdir(blocker, { recursive: true })

    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-01-10T00:00:00.000Z',
          title: 'Issue 1',
        }),
      ]
    })
    const provider = createMockProvider({ paginateItems })
    const config = createConfig(cwd)

    await expect(syncRepository({ config, repo: 'owner/repo', token: 'test-token', provider })).rejects.toThrow()

    const afterFailure = await loadSyncState(storageDir)
    expect(afterFailure.lastSyncedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(afterFailure.items['1']).toBeUndefined()

    await rm(blocker, { recursive: true, force: true })
    await syncRepository({ config, repo: 'owner/repo', token: 'test-token', provider })
    const afterRecovery = await loadSyncState(storageDir)
    expect(afterRecovery.items['1']?.filePath).toBe('issues/00001-issue-1.md')
    await expect(stat(join(storageDir, 'issues', '00001-issue-1.md'))).resolves.toBeDefined()
    await rm(cwd, { recursive: true, force: true })
  })

  it('captures queue snapshots from the pre-sync state before overwriting tracked items', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(storageDir, { recursive: true })
    const tracked = createTrackedItem({
      number: 1,
      kind: 'issue',
      state: 'open',
      updatedAt: '2026-01-10T00:00:00.000Z',
      filePath: 'issues/00001-issue-1.md',
    })
    tracked.data.item.labels = ['bug']
    await writeFile(getSyncStatePath(storageDir), JSON.stringify({
      version: 2,
      repo: 'owner/repo',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastRepoUpdatedAt: '2026-01-01T00:00:00.000Z',
      items: { 1: tracked },
      executions: [],
    }, null, 2), 'utf8')
    await writeFile(join(storageDir, 'execute.yml'), '- action: add-labels\n  number: 1\n  labels: [ui]\n', 'utf8')

    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-02-01T00:00:00.000Z',
          title: 'Updated title',
        }),
      ]
    })
    const provider = createMockProvider({ paginateItems })
    await syncRepository({ config: createConfig(cwd), repo: 'owner/repo', token: 'test-token', provider })

    const after = await loadSyncState(storageDir)
    expect(after.items['1']?.data.item.labels).toEqual([])
    expect(after.items['1']?.data.item.title).toBe('Updated title')
    const snapshots = await loadOperationSnapshots(storageDir)
    const signature = operationSignature({ action: 'add-labels', number: 1, labels: ['ui'] })
    expect(snapshots[signature]?.item?.labels).toEqual(['bug'])
    expect(snapshots[signature]?.item?.title).toBe('Issue 1')
    await rm(cwd, { recursive: true, force: true })
  })

  it('reconciles a needs-review add-comment from synced comments and removes the applied op', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-sync-index-test-'))
    const storageDir = join(cwd, '.ghfs')
    await mkdir(storageDir, { recursive: true })
    const executeFilePath = join(storageDir, 'execute.yml')
    await writeFile(executeFilePath, '- action: add-comment\n  number: 1\n  body: Hello from queue\n', 'utf8')
    const op = { action: 'add-comment' as const, number: 1, body: 'Hello from queue' }
    const key = await recordOperationStatus(storageDir, op, 'needs-review', { message: 'Remote state could not be reconciled' })

    const paginateItems = vi.fn(async function* () {
      yield [
        createIssue({
          number: 1,
          kind: 'issue',
          state: 'open',
          updatedAt: '2026-02-01T00:00:00.000Z',
          title: 'Issue 1',
        }),
      ]
    })
    const fetchComments = vi.fn(async () => [{
      id: 10,
      body: 'Hello from queue',
      createdAt: '2099-01-01T00:00:00.000Z',
      updatedAt: '2099-01-01T00:00:00.000Z',
      author: 'me',
    }])
    const provider = createMockProvider({ paginateItems, fetchComments })

    await syncRepository({ config: createConfig(cwd), repo: 'owner/repo', token: 'test-token', provider, full: true })

    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    const queueState = await loadQueueState(storageDir)
    expect(queueState.journal[key]).toBeUndefined()
    await rm(cwd, { recursive: true, force: true })
  })
})

function createMockProvider(overrides: Partial<RepositoryProvider> = {}): RepositoryProvider {
  return {
    async* paginateItems() {
      yield []
    },
    fetchItems: vi.fn(async () => []),
    async* eachItem() {
    },
    fetchItemsByNumbers: vi.fn(async () => []),
    fetchComments: vi.fn(async () => []),
    fetchPullMetadata: vi.fn(async () => ({
      isDraft: false,
      merged: false,
      mergedAt: null,
      baseRef: 'main',
      headRef: 'feature',
      requestedReviewers: [],
    })),
    fetchPullPatch: vi.fn(async () => ''),
    fetchPullCommits: vi.fn(async () => []),
    fetchReviewComments: vi.fn(async () => []),
    fetchTimeline: vi.fn(async () => []),
    fetchItemSnapshot: vi.fn(async number => ({
      number,
      kind: 'issue' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
    fetchRepository: vi.fn(async () => createRepositoryMetadata()),
    fetchRepositoryLabels: vi.fn(async () => []),
    fetchRepositoryMilestones: vi.fn(async () => []),
    fetchAuthenticatedUser: vi.fn(async () => null),
    countUpdatedSince: vi.fn(async () => ({ issues: 0, pulls: 0 })),
    getRequestCount: vi.fn(() => 0),
    actionClose: vi.fn(async () => {}),
    actionReopen: vi.fn(async () => {}),
    actionSetTitle: vi.fn(async () => {}),
    actionSetBody: vi.fn(async () => {}),
    actionAddComment: vi.fn(async () => {}),
    actionAddLabels: vi.fn(async () => {}),
    actionRemoveLabels: vi.fn(async () => {}),
    actionSetLabels: vi.fn(async () => {}),
    actionCreateLabel: vi.fn(async () => {}),
    actionUpdateLabel: vi.fn(async () => {}),
    actionDeleteLabel: vi.fn(async () => {}),
    actionAddAssignees: vi.fn(async () => {}),
    actionRemoveAssignees: vi.fn(async () => {}),
    actionSetAssignees: vi.fn(async () => {}),
    actionSetMilestone: vi.fn(async () => {}),
    actionClearMilestone: vi.fn(async () => {}),
    actionLock: vi.fn(async () => {}),
    actionUnlock: vi.fn(async () => {}),
    actionRequestReviewers: vi.fn(async () => {}),
    actionRemoveReviewers: vi.fn(async () => {}),
    actionMarkReadyForReview: vi.fn(async () => {}),
    actionConvertToDraft: vi.fn(async () => {}),
    actionApprove: vi.fn(async () => {}),
    actionRequestChanges: vi.fn(async () => {}),
    actionReviewComment: vi.fn(async () => {}),
    actionReplyReviewComment: vi.fn(async () => {}),
    actionMerge: vi.fn(async () => {}),
    actionEnqueueMerge: vi.fn(async () => {}),
    actionAddReaction: vi.fn(async () => {}),
    actionRemoveReaction: vi.fn(async () => {}),
    fetchViewerReactions: vi.fn(async () => []),
    ...overrides,
  }
}

function createConfig(cwd: string, sync: Partial<GhfsResolvedConfig['sync']> = {}): GhfsResolvedConfig {
  return {
    cwd,
    repo: 'owner/repo',
    directory: '.ghfs',
    bots: [],
    auth: {
      token: '',
    },
    sync: {
      issues: sync.issues ?? true,
      pulls: sync.pulls ?? true,
      closed: sync.closed ?? false,
      backfill: sync.backfill ?? false,
      patches: sync.patches ?? 'open',
    },
    ai: resolveAiConfig(),
  }
}

function createRepositoryMetadata() {
  return {
    name: 'repo',
    full_name: 'owner/repo',
    description: null,
    private: false,
    archived: false,
    default_branch: 'main',
    html_url: 'https://github.com/owner/repo',
    fork: false,
    open_issues_count: 1,
    has_issues: true,
    has_projects: true,
    has_wiki: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    pushed_at: '2026-01-03T00:00:00.000Z',
    owner: {
      login: 'owner',
    },
  }
}

function createIssue(input: {
  number: number
  kind: 'issue' | 'pull'
  state: 'open' | 'closed'
  updatedAt: string
  title: string
}): ProviderItem {
  return {
    number: input.number,
    kind: input.kind,
    state: input.state,
    updatedAt: input.updatedAt,
    createdAt: '2026-01-01T00:00:00.000Z',
    closedAt: input.state === 'closed' ? input.updatedAt : null,
    title: input.title,
    body: `${input.title} body`,
    author: 'user',
    labels: [],
    assignees: [],
    milestone: null,
  }
}

function createTrackedItem(input: {
  number: number
  kind: 'issue' | 'pull'
  state: 'open' | 'closed'
  updatedAt: string
  filePath: string
}): SyncItemState {
  return {
    number: input.number,
    kind: input.kind,
    state: input.state,
    lastUpdatedAt: input.updatedAt,
    lastSyncedAt: '2026-01-01T00:00:00.000Z',
    filePath: input.filePath,
    data: {
      item: createIssue({
        number: input.number,
        kind: input.kind,
        state: input.state,
        updatedAt: input.updatedAt,
        title: `Issue ${input.number}`,
      }),
      comments: [] as SyncItemState['data']['comments'],
      timeline: [],
      ...(input.kind === 'pull'
        ? {
            pull: {
              isDraft: false,
              merged: false,
              mergedAt: null,
              baseRef: 'main',
              headRef: 'feature',
              requestedReviewers: [],
            },
            commits: [],
            reviewComments: [],
          }
        : {}),
    },
  }
}
