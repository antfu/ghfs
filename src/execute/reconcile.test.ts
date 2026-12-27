import type { RepositoryProvider } from '../types/provider'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadQueueState } from '../core/queue-state'
import { recordOperationStatus } from './journal'
import { reconcileInterruptedOperations } from './reconcile'
import { readAndValidateExecuteFile } from './validate'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-reconcile-test-'))
  tempDirs.push(dir)
  return dir
}

function createProvider(overrides: Partial<RepositoryProvider> = {}): RepositoryProvider {
  return {
    fetchItemSnapshot: vi.fn(async (number: number) => ({
      number,
      kind: 'issue' as const,
      updatedAt: '2026-01-02T00:00:00.000Z',
      title: 'Title',
      state: 'open' as const,
      labels: [],
      assignees: [],
      milestone: null,
    })),
    fetchComments: vi.fn(async () => []),
    ...overrides,
  } as RepositoryProvider
}

describe('reconcileInterruptedOperations', () => {
  it('removes an applied interrupted op from the execute file and journal', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(dir, { recursive: true })
    await writeFile(executeFilePath, '- action: add-comment\n  number: 1\n  body: Hello\n', 'utf8')
    const op = { action: 'add-comment' as const, number: 1, body: 'Hello' }
    const key = await recordOperationStatus(dir, op, 'applying', { runId: 'run-1' })
    const provider = createProvider({
      fetchComments: vi.fn(async () => [{
        id: 10,
        body: 'Hello',
        createdAt: '2099-01-01T00:00:00.000Z',
        updatedAt: '2099-01-01T00:00:00.000Z',
        author: 'me',
      }]),
    })

    const result = await reconcileInterruptedOperations({
      storageDirAbsolute: dir,
      executeFilePath,
      provider,
      includeNeedsReview: true,
    })

    expect(result.appliedKeys.has(key)).toBe(true)
    expect(result.removedOps).toHaveLength(1)
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    expect((await loadQueueState(dir)).journal[key]).toBeUndefined()
  })

  it('returns a not-applied op to pending without removing it', async () => {
    const dir = await createDir()
    const executeFilePath = join(dir, 'execute.yml')
    await mkdir(dir, { recursive: true })
    await writeFile(executeFilePath, '- action: add-comment\n  number: 1\n  body: Hello\n', 'utf8')
    const op = { action: 'add-comment' as const, number: 1, body: 'Hello' }
    const key = await recordOperationStatus(dir, op, 'needs-review', { message: 'Remote state could not be reconciled' })

    const result = await reconcileInterruptedOperations({
      storageDirAbsolute: dir,
      executeFilePath,
      provider: createProvider(),
      includeNeedsReview: true,
    })

    expect(result.appliedKeys.has(key)).toBe(false)
    expect(result.removedOps).toEqual([])
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)
    expect((await loadQueueState(dir)).journal[key]?.status).toBe('pending')
  })
})
