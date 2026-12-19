import type { GhfsResolvedConfig, SyncItemState } from '../types'
import type { ProviderItem, RepositoryProvider } from '../types/provider'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAiConfig } from '../config/load'
import { GHFS_VERSION } from '../meta'
import { syncRepository } from './index'
import { getSyncStatePath, loadSyncState } from './state'

describe('syncRepository', () => {
  it('refreshes CI-only changes during incremental sync without refetching comments or patches', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-checks-test-'))
    try {
      const item = createIssue({ number: 42, kind: 'pull', state: 'open', title: 'Add cache', updatedAt: '2026-01-01T00:00:00.000Z' })
      const fetchPullChecks = vi.fn()
        .mockResolvedValueOnce({ headSha: 'first', fetchedAt: '2026-01-01T00:00:00Z', checkRuns: [{ status: 'in_progress', conclusion: null }], statuses: [] })
        .mockResolvedValueOnce({ headSha: 'second', fetchedAt: '2026-01-01T00:01:00Z', checkRuns: [{ status: 'completed', conclusion: 'success' }], statuses: [] })
      const provider = createMockProvider({
        paginateItems: vi.fn().mockImplementationOnce(async function* () {
          yield [item]
        }).mockImplementation(async function* () { yield [] }),
        fetchPullChecks,
      })
      const options = { config: createConfig(cwd), repo: 'owner/repo', token: 'test-token', provider }
      await syncRepository(options)
      vi.mocked(provider.fetchComments).mockClear()
      vi.mocked(provider.fetchPullPatch).mockClear()
      await syncRepository(options)
      const path = join(cwd, '.ghfs/pulls/00042-add-cache/checks.json')
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ headSha: 'second', checkRuns: [{ conclusion: 'success' }] })
      expect((await loadSyncState(join(cwd, '.ghfs'))).items['42'].data.checks?.headSha).toBe('second')
      expect(fetchPullChecks).toHaveBeenCalledTimes(2)
      expect(provider.fetchComments).not.toHaveBeenCalled()
      expect(provider.fetchPullPatch).not.toHaveBeenCalled()
    }
    finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('limits check refresh to targeted numbers and respects disabled pull sync', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-checks-test-'))
    try {
      const items = [1, 2].map(number => createIssue({ number, kind: 'pull', state: 'open', title: `PR ${number}`, updatedAt: '2026-01-01T00:00:00.000Z' }))
      const provider = createMockProvider({
        async* paginateItems() { yield items },
        fetchItemsByNumbers: vi.fn(async numbers => items.filter(item => numbers.includes(item.number))),
      })
      const options = { config: createConfig(cwd), repo: 'owner/repo', token: 'test-token', provider }
      await syncRepository(options)
      vi.mocked(provider.fetchPullChecks).mockClear()
      await syncRepository({ ...options, numbers: [1] })
      expect(provider.fetchPullChecks).toHaveBeenCalledExactlyOnceWith(1)
      vi.mocked(provider.fetchPullChecks).mockClear()
      await syncRepository({ ...options, config: createConfig(cwd, { pulls: false }) })
      expect(provider.fetchPullChecks).not.toHaveBeenCalled()
    }
    finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('moves checks after title/state changes and removes checks when closed pulls are pruned', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-checks-test-'))
    try {
      let item = createIssue({ number: 42, kind: 'pull', state: 'open', title: 'Old title', updatedAt: '2026-01-01T00:00:00.000Z' })
      const provider = createMockProvider({ async* paginateItems() {
        yield [item]
      } })
      const options = { config: createConfig(cwd, { closed: true }), repo: 'owner/repo', token: 'test-token', provider }
      await syncRepository(options)
      item = { ...item, title: 'New title', updatedAt: '2026-01-02T00:00:00.000Z' }
      await syncRepository(options)
      await expect(stat(join(cwd, '.ghfs/pulls/00042-old-title/checks.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(join(cwd, '.ghfs/pulls/00042-new-title/checks.json'))).resolves.toBeDefined()
      item = { ...item, state: 'closed', updatedAt: '2026-01-03T00:00:00.000Z' }
      await syncRepository(options)
      await expect(stat(join(cwd, '.ghfs/pulls/00042-new-title/checks.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(join(cwd, '.ghfs/pulls/closed/00042-new-title/checks.json'))).resolves.toBeDefined()
      await syncRepository({ ...options, config: createConfig(cwd, { closed: false }) })
      await expect(stat(join(cwd, '.ghfs/pulls/closed/00042-new-title/checks.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await loadSyncState(join(cwd, '.ghfs'))).items['42']).toBeUndefined()
    }
    finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('leaves the saved snapshot intact when fetching checks fails', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ghfs-checks-test-'))
    try {
      const item = createIssue({ number: 42, kind: 'pull', state: 'open', title: 'PR', updatedAt: '2026-01-01T00:00:00.000Z' })
      const provider = createMockProvider({ async* paginateItems() {
        yield [item]
      } })
      const options = { config: createConfig(cwd), repo: 'owner/repo', token: 'test-token', provider }
      await syncRepository(options)
      const path = join(cwd, '.ghfs/pulls/00042-pr/checks.json')
      const before = await readFile(path, 'utf8')
      const beforeState = await readFile(getSyncStatePath(join(cwd, '.ghfs')), 'utf8')
      vi.mocked(provider.fetchPullChecks).mockRejectedValueOnce(new Error('permission denied'))
      await expect(syncRepository(options)).rejects.toThrow('permission denied')
      expect(await readFile(path, 'utf8')).toBe(before)
      expect(await readFile(getSyncStatePath(join(cwd, '.ghfs')), 'utf8')).toBe(beforeState)
    }
    finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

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
    fetchPullChecks: vi.fn(async () => ({ headSha: 'head-sha', fetchedAt: '2026-01-01T00:00:00.000Z', checkRuns: [], statuses: [] })),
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
          }
        : {}),
    },
  }
}
