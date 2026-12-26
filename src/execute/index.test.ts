import type { GhfsResolvedConfig } from '../types'
import type { RepositoryProvider } from '../types/provider'
import type { PendingOp } from './types'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { dirname, join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAiConfig } from '../config/load'
import { operationSignature } from '../core/operations'
import { loadQueueState } from '../core/queue-state'
import { loadSyncState, saveSyncState } from '../sync/state'
import { executePendingChanges, isExecuteCancelledError } from './index'
import { recordOperationStatus } from './journal'
import { planPostRunSync } from './post-run'
import { readAndValidateExecuteFile, writeExecuteFile } from './validate'

describe('executePendingChanges', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('returns report mode with planned operations when apply is false', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: close',
      '  number: 2',
      '',
    ].join('\n'))

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      executeFilePath,
      apply: false,
      nonInteractive: true,
    })

    expect(result.mode).toBe('report')
    expect(result.planned).toBe(2)
    expect(result.applied).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.details.every(detail => detail.status === 'planned')).toBe(true)

    await cleanupTempFile(executeFilePath)
  })

  it('returns early with empty report when there are no operations', async () => {
    const executeFilePath = await createTempExecuteFile('[]\n')
    const reporter = {
      onStart: vi.fn(),
      onProgress: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
    }

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      executeFilePath,
      apply: true,
      nonInteractive: true,
      reporter,
    })

    expect(result.mode).toBe('report')
    expect(result.planned).toBe(0)
    expect(result.applied).toBe(0)
    expect(result.failed).toBe(0)
    expect(reporter.onStart).not.toHaveBeenCalled()
    expect(reporter.onComplete).not.toHaveBeenCalled()
    expect(reporter.onError).not.toHaveBeenCalled()

    await cleanupTempFile(executeFilePath)
  })

  it('throws when interactive mode is active without prompts', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close\n  number: 1\n')

    await withTTY(true, async () => {
      await expect(executePendingChanges({
        config: createConfig(),
        repo: 'owner/repo',
        token: 'test-token',
        executeFilePath,
        apply: true,
        nonInteractive: false,
      })).rejects.toThrow('Interactive execute prompts are unavailable')
    })

    await cleanupTempFile(executeFilePath)
  })

  it('throws ExecuteCancelledError when apply confirmation is declined', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close\n  number: 1\n')

    const prompts = {
      selectOperations: vi.fn(async () => [0]),
      confirmApply: vi.fn(async () => false),
    }

    await withTTY(true, async () => {
      await expect(executePendingChanges({
        config: createConfig(),
        repo: 'owner/repo',
        token: 'test-token',
        executeFilePath,
        apply: true,
        prompts,
        nonInteractive: false,
      })).rejects.toSatisfy(isExecuteCancelledError)
    })

    expect(prompts.selectOperations).toHaveBeenCalledTimes(1)
    expect(prompts.confirmApply).toHaveBeenCalledWith(1)
    await cleanupTempFile(executeFilePath)
  })

  it('applies only selected indexes when provided', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: close',
      '  number: 2',
      '- action: close',
      '  number: 3',
      '',
    ].join('\n'))

    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({ actionClose })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      selectedIndexes: [1, 99, 1],
      nonInteractive: true,
    })

    expect(result.mode).toBe('apply')
    expect(result.planned).toBe(1)
    expect(result.applied).toBe(1)
    expect(result.failed).toBe(0)
    expect(actionClose).toHaveBeenCalledTimes(1)
    expect(actionClose).toHaveBeenCalledWith(2)
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toEqual([
      { action: 'close', number: 1 },
      { action: 'close', number: 3 },
    ])

    await cleanupTempFile(executeFilePath)
  })

  it('returns an empty apply result when selected indexes are all invalid', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close\n  number: 1\n')
    const provider = createMockProvider()
    const reporter = {
      onStart: vi.fn(),
      onProgress: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
    }

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      selectedIndexes: [99],
      nonInteractive: true,
      reporter,
    })

    expect(result.mode).toBe('apply')
    expect(result.planned).toBe(0)
    expect(result.applied).toBe(0)
    expect(result.failed).toBe(0)
    expect(provider.fetchItemSnapshot).not.toHaveBeenCalled()
    expect(reporter.onStart).toHaveBeenCalledWith({
      repo: 'owner/repo',
      mode: 'apply',
      planned: 0,
    })
    expect(reporter.onComplete).toHaveBeenCalledTimes(1)

    await cleanupTempFile(executeFilePath)
  })

  it('continues after failure for independent scopes', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: close',
      '  number: 2',
      '- action: close',
      '  number: 3',
      '',
    ].join('\n'))

    const actionClose = vi.fn(async (number: number) => {
      if (number === 2)
        throw new Error('simulated failure')
    })
    const provider = createMockProvider({
      actionClose,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(2)
    expect(result.failed).toBe(1)
    expect(actionClose).toHaveBeenCalledTimes(3)
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toEqual([
      { action: 'close', number: 2 },
    ])

    await cleanupTempFile(executeFilePath)
  })

  it('removes successfully applied operations and keeps only the failed one', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: close',
      '  number: 2',
      '- action: close',
      '  number: 3',
      '',
    ].join('\n'))

    const actionClose = vi.fn(async (number: number) => {
      if (number === 2)
        throw new Error('simulated failure')
    })

    const provider = createMockProvider({
      actionClose,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(2)
    expect(result.failed).toBe(1)
    expect(actionClose).toHaveBeenCalledTimes(3)
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toEqual([
      { action: 'close', number: 2 },
    ])

    await cleanupTempFile(executeFilePath)
  })

  it('loads execute-md operations and reports parsing warnings', async () => {
    const executeFilePath = await createTempExecuteFile('[]\n')
    const executeMdPath = executeFilePath.replace(/execute\.yml$/, 'execute.md')
    await writeFile(executeMdPath, ['close #10 #11', 'unknown #1', ''].join('\n'), 'utf8')
    await seedTrackedItems(executeFilePath, [{ number: 10 }, { number: 11 }])

    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({ actionClose })
    const warnings: string[] = []

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      onWarning: warning => warnings.push(warning),
    })

    expect(result.applied).toBe(2)
    expect(warnings).toHaveLength(1)
    await expect(readFile(executeMdPath, 'utf8')).resolves.toContain('unknown #1')

    await cleanupTempFile(executeFilePath)
  })

  it('applies close-with-comment by creating comment then closing', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close-with-comment',
      '  number: 1',
      '  body: done',
      '',
    ].join('\n'))

    const calls: string[] = []
    const actionAddComment = vi.fn(async () => {
      calls.push('comment')
    })
    const actionClose = vi.fn(async () => {
      calls.push('close')
    })
    const provider = createMockProvider({
      actionAddComment,
      actionClose,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(1)
    expect(actionAddComment).toHaveBeenCalledWith(1, 'done')
    expect(actionClose).toHaveBeenCalledWith(1)
    expect(calls).toEqual(['comment', 'close'])

    await cleanupTempFile(executeFilePath)
  })

  it('reports remote drift as needs-confirmation without calling the remote', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '',
    ].join('\n'))
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({
      fetchItemSnapshot: vi.fn(async (number: number) => ({
        number,
        kind: 'issue' as const,
        updatedAt: '2026-01-02T00:00:00.000Z',
        title: 'Changed title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
      })),
      actionClose,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(0)
    expect(result.needsConfirmation).toBe(1)
    expect(result.details[0]?.status).toBe('needs-confirmation')
    expect(result.details[0]?.message).toContain('Remote state changed')
    expect(actionClose).not.toHaveBeenCalled()

    await cleanupTempFile(executeFilePath)
  })

  it('fails pull-only actions when the target is not a pull request', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: request-reviewers',
      '  number: 1',
      '  reviewers: [alice]',
      '',
    ].join('\n'))
    const actionRequestReviewers = vi.fn(async () => {})
    const provider = createMockProvider({
      fetchItemSnapshot: vi.fn(async number => ({
        number,
        kind: 'issue' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      actionRequestReviewers,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.needsConfirmation).toBe(1)
    expect(result.details[0]?.status).toBe('needs-confirmation')
    expect(result.details[0]?.message).toContain('can only be applied to a pull request')
    expect(actionRequestReviewers).not.toHaveBeenCalled()

    await cleanupTempFile(executeFilePath)
  })

  it('dispatches all supported action handlers to provider methods', async () => {
    const dispatchCases: Array<{
      name: string
      op: PendingOp
      method: keyof RepositoryProvider
      args: unknown[]
      kind?: 'issue' | 'pull'
    }> = [
      { name: 'reopen', op: { action: 'reopen', number: 1 }, method: 'actionReopen', args: [1] },
      { name: 'set-title', op: { action: 'set-title', number: 1, title: 'new title' }, method: 'actionSetTitle', args: [1, 'new title'] },
      { name: 'set-body', op: { action: 'set-body', number: 1, body: 'new body' }, method: 'actionSetBody', args: [1, 'new body'] },
      { name: 'add-comment', op: { action: 'add-comment', number: 1, body: 'comment' }, method: 'actionAddComment', args: [1, 'comment'] },
      { name: 'add-labels', op: { action: 'add-labels', number: 1, labels: ['bug'] }, method: 'actionAddLabels', args: [1, ['bug']] },
      { name: 'remove-labels', op: { action: 'remove-labels', number: 1, labels: ['bug'] }, method: 'actionRemoveLabels', args: [1, ['bug']] },
      { name: 'set-labels', op: { action: 'set-labels', number: 1, labels: ['bug'] }, method: 'actionSetLabels', args: [1, ['bug']] },
      { name: 'create-label', op: { action: 'create-label', name: 'bug', color: 'd73a4a', description: 'Broken' }, method: 'actionCreateLabel', args: [{ name: 'bug', color: 'd73a4a', description: 'Broken' }] },
      { name: 'update-label', op: { action: 'update-label', name: 'bug', newName: 'defect', color: 'cf222e', description: null }, method: 'actionUpdateLabel', args: [{ name: 'bug', newName: 'defect', color: 'cf222e', description: null }] },
      { name: 'delete-label', op: { action: 'delete-label', name: 'defect' }, method: 'actionDeleteLabel', args: ['defect'] },
      { name: 'add-assignees', op: { action: 'add-assignees', number: 1, assignees: ['antfu'] }, method: 'actionAddAssignees', args: [1, ['antfu']] },
      { name: 'remove-assignees', op: { action: 'remove-assignees', number: 1, assignees: ['antfu'] }, method: 'actionRemoveAssignees', args: [1, ['antfu']] },
      { name: 'set-assignees', op: { action: 'set-assignees', number: 1, assignees: ['antfu'] }, method: 'actionSetAssignees', args: [1, ['antfu']] },
      { name: 'set-milestone', op: { action: 'set-milestone', number: 1, milestone: 'v1' }, method: 'actionSetMilestone', args: [1, 'v1'] },
      { name: 'clear-milestone', op: { action: 'clear-milestone', number: 1 }, method: 'actionClearMilestone', args: [1] },
      { name: 'lock', op: { action: 'lock', number: 1, reason: 'too-heated' }, method: 'actionLock', args: [1, 'too-heated'] },
      { name: 'unlock', op: { action: 'unlock', number: 1 }, method: 'actionUnlock', args: [1] },
      { name: 'request-reviewers', op: { action: 'request-reviewers', number: 1, reviewers: ['alice'] }, method: 'actionRequestReviewers', args: [1, ['alice']], kind: 'pull' },
      { name: 'remove-reviewers', op: { action: 'remove-reviewers', number: 1, reviewers: ['alice'] }, method: 'actionRemoveReviewers', args: [1, ['alice']], kind: 'pull' },
      { name: 'mark-ready-for-review', op: { action: 'mark-ready-for-review', number: 1 }, method: 'actionMarkReadyForReview', args: [1], kind: 'pull' },
      { name: 'convert-to-draft', op: { action: 'convert-to-draft', number: 1 }, method: 'actionConvertToDraft', args: [1], kind: 'pull' },
      { name: 'approve', op: { action: 'approve', number: 1, body: 'LGTM' }, method: 'actionApprove', args: [1, 'LGTM'], kind: 'pull' },
      { name: 'approve (no body)', op: { action: 'approve', number: 1 }, method: 'actionApprove', args: [1, undefined], kind: 'pull' },
      { name: 'request-changes', op: { action: 'request-changes', number: 1, body: 'needs work' }, method: 'actionRequestChanges', args: [1, 'needs work'], kind: 'pull' },
      { name: 'review-comment', op: { action: 'review-comment', number: 1, body: 'just thinking' }, method: 'actionReviewComment', args: [1, 'just thinking'], kind: 'pull' },
      { name: 'merge', op: { action: 'merge', number: 1, method: 'squash' }, method: 'actionMerge', args: [1, { method: 'squash', commitTitle: undefined, commitMessage: undefined }], kind: 'pull' },
      { name: 'enqueue-merge', op: { action: 'enqueue-merge', number: 1 }, method: 'actionEnqueueMerge', args: [1], kind: 'pull' },
    ]

    for (const testCase of dispatchCases) {
      const executeFilePath = await createTempExecuteFile('[]\n')
      await writeExecuteFile(executeFilePath, [testCase.op])
      if ('number' in testCase.op)
        await seedTrackedItems(executeFilePath, [{ number: testCase.op.number, kind: testCase.kind ?? 'issue' }])

      const existingLabel = testCase.op.action === 'update-label' || testCase.op.action === 'delete-label'
        ? [{ name: testCase.op.name, color: '000000', description: null, default: false }]
        : []
      const provider = createMockProvider({
        fetchRepositoryLabels: vi.fn(async () => existingLabel),
        fetchItemSnapshot: vi.fn(async number => ({
          number,
          kind: testCase.kind ?? 'issue',
          updatedAt: '2026-01-01T00:00:00.000Z',
        })),
      })

      const result = await executePendingChanges({
        config: createConfig(),
        repo: 'owner/repo',
        token: 'test-token',
        provider,
        executeFilePath,
        apply: true,
        nonInteractive: true,
      })

      expect(result.applied, testCase.name).toBe(1)
      expect(result.failed, testCase.name).toBe(0)
      expect((provider[testCase.method] as unknown as ReturnType<typeof vi.fn>), testCase.name).toHaveBeenCalledWith(...testCase.args)

      await cleanupTempFile(executeFilePath)
    }
  })

  it('applies repo-level label ops without fetching an item snapshot', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: create-label',
      '  name: bug',
      '  color: d73a4a',
      '- action: update-label',
      '  name: bug',
      '  newName: defect',
      '- action: delete-label',
      '  name: defect',
      '',
    ].join('\n'))
    const labels: Array<{ name: string, color: string, description: string | null, default: boolean }> = []
    const actionCreateLabel = vi.fn(async (input: { name: string, color: string, description?: string | null }) => {
      labels.push({ name: input.name, color: input.color, description: input.description ?? null, default: false })
    })
    const actionUpdateLabel = vi.fn(async (input: { name: string, newName?: string, color?: string, description?: string | null }) => {
      const label = labels.find(item => item.name === input.name)
      if (!label)
        return
      if (input.newName)
        label.name = input.newName
      if (input.color)
        label.color = input.color
      if (input.description !== undefined)
        label.description = input.description
    })
    const actionDeleteLabel = vi.fn(async (name: string) => {
      const index = labels.findIndex(item => item.name === name)
      if (index >= 0)
        labels.splice(index, 1)
    })
    const fetchItemSnapshot = vi.fn(async number => ({
      number,
      kind: 'issue' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    const provider = createMockProvider({
      fetchItemSnapshot,
      fetchRepositoryLabels: vi.fn(async () => labels.map(label => ({ ...label }))),
      actionCreateLabel,
      actionUpdateLabel,
      actionDeleteLabel,
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(2)
    expect(fetchItemSnapshot).not.toHaveBeenCalled()
    expect(result.details).toEqual([
      { op: 1, action: 'create-label', label: 'bug', target: undefined, status: 'applied', message: 'create-label bug' },
      { op: 2, action: 'delete-label', label: 'bug', target: undefined, status: 'applied', message: 'delete-label bug' },
    ])
    expect(actionCreateLabel).toHaveBeenCalledWith({ name: 'bug', color: 'd73a4a' })
    expect(actionUpdateLabel).not.toHaveBeenCalled()
    expect(actionDeleteLabel).toHaveBeenCalledWith('bug')

    await cleanupTempFile(executeFilePath)
  })

  it('emits reporter lifecycle callbacks for apply mode', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: close',
      '  number: 2',
      '',
    ].join('\n'))

    const actionClose = vi.fn(async (number: number) => {
      if (number === 2)
        throw new Error('simulated failure')
    })
    const provider = createMockProvider({
      actionClose,
    })

    const reporter = {
      onStart: vi.fn(),
      onProgress: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
    }

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      reporter,
    })

    expect(result.applied).toBe(1)
    expect(result.failed).toBe(1)
    expect(reporter.onStart).toHaveBeenCalledWith({
      repo: 'owner/repo',
      mode: 'apply',
      planned: 2,
    })
    expect(reporter.onProgress).toHaveBeenCalledTimes(2)
    expect(reporter.onComplete).toHaveBeenCalledTimes(1)
    expect(reporter.onError).not.toHaveBeenCalled()

    await cleanupTempFile(executeFilePath)
  })

  it('emits reporter error callback when execute source loading fails', async () => {
    const executeFilePath = await createTempExecuteFile('- action: unknown\n  number: 1\n')
    const reporter = {
      onStart: vi.fn(),
      onProgress: vi.fn(),
      onComplete: vi.fn(),
      onError: vi.fn(),
    }

    await expect(executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      executeFilePath,
      apply: true,
      nonInteractive: true,
      reporter,
    })).rejects.toThrow('Invalid execute file')

    expect(reporter.onError).toHaveBeenCalledTimes(1)
    await cleanupTempFile(executeFilePath)
  })
  it('marks a baseline mismatch as needs-confirmation and leaves the op queued', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title', labels: ['a'], updatedAt: '2026-01-02T00:00:00.000Z' }])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-03T00:00:00.000Z',
        title: 'Old title',
        state: 'open' as const,
        labels: ['changed'],
        assignees: [],
        milestone: null,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(0)
    expect(result.needsConfirmation).toBe(1)
    expect(result.details[0]?.status).toBe('needs-confirmation')
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)
    await cleanupTempFile(executeFilePath)
  })

  it('lets confirmation continue with the current remote state', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title', labels: ['a'], updatedAt: '2026-01-02T00:00:00.000Z' }])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-03T00:00:00.000Z',
        title: 'Old title',
        state: 'open' as const,
        labels: ['changed'],
        assignees: [],
        milestone: null,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      confirmConflict: () => 'continue',
    })

    expect(actionSetTitle).toHaveBeenCalledWith(1, 'New title')
    expect(result.applied).toBe(1)
    await cleanupTempFile(executeFilePath)
  })

  it('refreshes the baseline after its own write so later ops on the same item continue', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '- action: add-labels',
      '  number: 1',
      '  labels: [b]',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title', labels: ['a'], updatedAt: '2026-01-02T00:00:00.000Z' }])
    const state = {
      title: 'Old title',
      updatedAt: '2026-01-02T00:00:00.000Z',
      labels: ['a'],
    }
    const actionSetTitle = vi.fn(async () => {
      state.title = 'New title'
      state.updatedAt = '2026-01-03T00:00:00.000Z'
    })
    const actionAddLabels = vi.fn(async () => {
      state.labels = ['a', 'b']
      state.updatedAt = '2026-01-03T00:00:01.000Z'
    })
    const provider = createMockProvider({
      actionSetTitle,
      actionAddLabels,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: state.updatedAt,
        title: state.title,
        state: 'open' as const,
        labels: [...state.labels],
        assignees: [],
        milestone: null,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(actionSetTitle).toHaveBeenCalledTimes(1)
    expect(actionAddLabels).toHaveBeenCalledWith(1, ['b'])
    expect(result.applied).toBe(2)
    expect(result.needsConfirmation).toBeUndefined()
    await cleanupTempFile(executeFilePath)
  })
  it('recovers an interrupted remote write without repeating the API call', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close\n  number: 1\n')
    await recordOperationStatus(dirname(executeFilePath), { action: 'close', number: 1 }, 'applying', { runId: 'previous-run' })
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({
      actionClose,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-03T00:00:00.000Z',
        state: 'closed' as const,
        title: 'Title',
        labels: [],
        assignees: [],
        milestone: null,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(actionClose).not.toHaveBeenCalled()
    expect(result.applied).toBe(1)
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    await cleanupTempFile(executeFilePath)
  })

  it('routes an unreconcilable interrupted operation to needs-review without retrying', async () => {
    const executeFilePath = await createTempExecuteFile('- action: merge\n  number: 1\n')
    await recordOperationStatus(dirname(executeFilePath), { action: 'merge', number: 1 }, 'applying', { runId: 'previous-run' })
    const actionMerge = vi.fn(async () => {})
    const provider = createMockProvider({ actionMerge })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(actionMerge).not.toHaveBeenCalled()
    expect(result.needsReview).toBe(1)
    expect(result.details[0]?.status).toBe('needs-review')
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)
    await cleanupTempFile(executeFilePath)
  })
  it('applies reply-review-comment to a pull request', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: reply-review-comment',
      '  number: 7',
      '  commentId: 123',
      '  body: Thanks, fixed!',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 7, kind: 'pull' }])
    const actionReplyReviewComment = vi.fn(async () => {})
    const provider = createMockProvider({
      actionReplyReviewComment,
      fetchReviewComments: vi.fn(async () => [{ id: 123 } as never]),
      fetchItemSnapshot: vi.fn(async number => ({
        number,
        kind: 'pull' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(actionReplyReviewComment).toHaveBeenCalledWith(7, 123, 'Thanks, fixed!')
    expect(result.applied).toBe(1)
    await cleanupTempFile(executeFilePath)
  })
  it('records a preflight network error as failed and continues to the next op', async () => {
    const opYaml = (num: number, title: string) => [
      '- action: set-title',
      `  number: ${num}`,
      `  title: ${title}`,
    ].join('\n')
    const executeFilePath = await createTempExecuteFile(`${opYaml(1, 'New one')}\n${opYaml(2, 'New two')}\n`)
    await seedTrackedItems(executeFilePath, [
      { number: 1, title: 'Old title', updatedAt: '2026-01-02T00:00:00.000Z' },
      { number: 2, title: 'Old title', updatedAt: '2026-01-02T00:00:00.000Z' },
    ])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async (number: number) => {
        if (number === 1)
          throw new Error('network down')
        return {
          number: 2,
          kind: 'issue' as const,
          updatedAt: '2026-01-02T00:00:00.000Z',
          title: 'Old title',
          state: 'open' as const,
          labels: [],
          assignees: [],
          milestone: null,
        }
      }),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(result.failed).toBe(1)
    expect(result.applied).toBe(1)
    expect(actionSetTitle).toHaveBeenCalledTimes(1)
    expect(actionSetTitle).toHaveBeenCalledWith(2, 'New two')
    await cleanupTempFile(executeFilePath)
  })

  it('cleans up satisfied operations without calling the remote', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: New title\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
        title: 'New title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
      })),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(result.applied).toBe(0)
    expect(result.satisfied).toBe(1)
    expect(result.details[0]?.status).toBe('satisfied')
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    expect(Object.keys((await loadQueueState(dirname(executeFilePath))).snapshots)).toHaveLength(0)
    expect(Object.keys((await loadQueueState(dirname(executeFilePath))).journal)).toHaveLength(0)
    await cleanupTempFile(executeFilePath)
  })

  it('flags untracked operations for confirmation and executes them when continued', async () => {
    const executeFilePath = await createTempExecuteFile('[]\n')
    const op: PendingOp = { action: 'close', number: 5 }
    await writeExecuteFile(executeFilePath, [op])
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({ actionClose })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(actionClose).not.toHaveBeenCalled()
    expect(first.needsConfirmation).toBe(1)
    expect(first.details[0]?.message).toContain('not in sync state')
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      confirmConflict: () => 'continue',
    })
    expect(actionClose).toHaveBeenCalledWith(5)
    expect(second.applied).toBe(1)
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    await cleanupTempFile(executeFilePath)
  })

  it('deletes the operation on discard without calling the remote', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: New title\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
        title: 'Someone else title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
      })),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      confirmConflict: () => 'discard',
    })
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(result.applied).toBe(0)
    expect(result.details[0]?.status).toBe('skipped')
    expect(result.details[0]?.message).toContain('Discarded')
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    expect(Object.keys((await loadQueueState(dirname(executeFilePath))).snapshots)).toHaveLength(0)
    await cleanupTempFile(executeFilePath)
  })

  it('posts the comment of close-with-comment on an already closed item', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close-with-comment\n  number: 1\n  body: done\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const actionAddComment = vi.fn(async () => {})
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({
      actionAddComment,
      actionClose,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
        title: 'Title',
        state: 'closed' as const,
        labels: [],
        assignees: [],
        milestone: null,
      })),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(result.applied).toBe(1)
    expect(actionAddComment).toHaveBeenCalledWith(1, 'done')
    expect(actionClose).not.toHaveBeenCalled()
    await cleanupTempFile(executeFilePath)
  })

  it('passes the hard-failure kind to the conflict resolver and skips by default', async () => {
    const executeFilePath = await createTempExecuteFile('- action: merge\n  number: 1\n  method: squash\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, kind: 'pull' }])
    const actionMerge = vi.fn(async () => {})
    const confirmConflict = vi.fn(() => 'skip' as const)
    const provider = createMockProvider({
      actionMerge,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'pull' as const,
        updatedAt: '2026-01-01T00:00:00.000Z',
        title: 'Title',
        state: 'closed' as const,
        labels: [],
        assignees: [],
        milestone: null,
        isDraft: false,
        merged: false,
      })),
    })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      confirmConflict,
    })
    expect(confirmConflict).toHaveBeenCalledTimes(1)
    expect((confirmConflict.mock.calls[0] as unknown as [unknown, { kind: string }])[1].kind).toBe('hard-failure')
    expect(actionMerge).not.toHaveBeenCalled()
    expect(result.needsConfirmation).toBe(1)
    expect(result.details[0]?.message).toContain('closed and was not merged')
    await cleanupTempFile(executeFilePath)
  })

  it('skips unresolved source conflicts non-interactively and keeps the ops', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: X\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const mdPath = join(dirname(executeFilePath), 'execute.md')
    await writeFile(mdPath, 'set-title #1 "Y"\n', 'utf8')
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({ actionSetTitle })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(result.applied).toBe(0)
    expect(result.needsConfirmation).toBe(2)
    expect(result.details.map(detail => detail.status)).toEqual(['needs-confirmation', 'needs-confirmation'])
    expect(result.details.some(detail => detail.message.includes('Source conflict'))).toBe(true)
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)
    expect(await readFile(mdPath, 'utf8')).toContain('set-title #1')
    await cleanupTempFile(executeFilePath)
  })

  it('resolves a source conflict before selection and reloads changed sources', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: X',
      '- action: close',
      '  number: 2',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [
      { number: 1, title: 'Old title' },
      { number: 2 },
    ])
    const mdPath = join(dirname(executeFilePath), 'execute.md')
    await writeFile(mdPath, 'set-title #1 "Y"\n', 'utf8')
    const actionSetTitle = vi.fn(async () => {})
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({ actionSetTitle, actionClose })
    const resolveSourceConflict = vi.fn(async () => ({ type: 'source' as const, source: 'execute.md' as const }))

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      resolveSourceConflict,
    })
    expect(resolveSourceConflict).toHaveBeenCalledTimes(1)
    expect(result.applied).toBe(2)
    expect(actionSetTitle).toHaveBeenCalledTimes(1)
    expect(actionSetTitle).toHaveBeenCalledWith(1, 'Y')
    expect(actionClose).toHaveBeenCalledWith(2)
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    expect(await readFile(mdPath, 'utf8').then(text => text.trim())).toBe('')
    await cleanupTempFile(executeFilePath)
  })

  it('keeps a source conflict when the resolver chooses keep and runs other ops', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: X',
      '- action: close',
      '  number: 2',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [
      { number: 1, title: 'Old title' },
      { number: 2 },
    ])
    const mdPath = join(dirname(executeFilePath), 'execute.md')
    await writeFile(mdPath, 'set-title #1 "Y"\n', 'utf8')
    const actionSetTitle = vi.fn(async () => {})
    const actionClose = vi.fn(async () => {})
    const provider = createMockProvider({ actionSetTitle, actionClose })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      resolveSourceConflict: () => ({ type: 'keep' }),
    })
    expect(result.applied).toBe(1)
    expect(result.needsConfirmation).toBe(2)
    expect(actionClose).toHaveBeenCalledWith(2)
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(await readAndValidateExecuteFile(executeFilePath)).toHaveLength(1)
    expect(await readFile(mdPath, 'utf8')).toContain('set-title #1')
    await cleanupTempFile(executeFilePath)
  })

  it('discards all conflicting locations when the resolver chooses discard-all', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: X\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const mdPath = join(dirname(executeFilePath), 'execute.md')
    await writeFile(mdPath, 'set-title #1 "Y"\n', 'utf8')
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({ actionSetTitle })
    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      resolveSourceConflict: () => ({ type: 'discard-all' }),
    })
    expect(result.planned).toBe(0)
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(await readAndValidateExecuteFile(executeFilePath)).toEqual([])
    expect(await readFile(mdPath, 'utf8').then(text => text.trim())).toBe('')
    await cleanupTempFile(executeFilePath)
  })
  it('merges own writes into later snapshots without swallowing pre-existing drift', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '- action: add-labels',
      '  number: 1',
      '  labels: [b]',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title', labels: ['a'], updatedAt: '2026-01-02T00:00:00.000Z' }])
    const remote = { title: 'Old title', labels: ['x'], updatedAt: '2026-01-02T00:00:00.000Z' }
    const actionSetTitle = vi.fn(async () => {
      remote.title = 'New title'
      remote.updatedAt = '2026-01-03T00:00:00.000Z'
    })
    const actionAddLabels = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      actionAddLabels,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: remote.title,
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      conflictDecisions: {
        [operationSignature({ action: 'set-title', number: 1, title: 'New title' })]: 'continue',
      },
    })

    expect(actionSetTitle).toHaveBeenCalledTimes(1)
    expect(actionAddLabels).not.toHaveBeenCalled()
    expect(result.applied).toBe(1)
    expect(result.needsConfirmation).toBe(1)
    expect(result.details[1]?.status).toBe('needs-confirmation')
    expect(result.details[1]?.message).toContain('labels')

    const stored = (await loadQueueState(dirname(executeFilePath))).snapshots
    const laterSignature = operationSignature({ action: 'add-labels', number: 1, labels: ['b'] })
    expect(stored[laterSignature]?.item?.labels).toEqual(['a'])
    expect(stored[laterSignature]?.item?.title).toBe('New title')
    await cleanupTempFile(executeFilePath)
  })

  it('updates references in later snapshots after our own write', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close',
      '  number: 1',
      '- action: add-comment',
      '  number: 2',
      '  body: "see #1"',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [
      { number: 1, updatedAt: '2026-01-02T00:00:00.000Z' },
      { number: 2, updatedAt: '2026-01-02T00:00:00.000Z' },
    ])
    const remote = new Map<number, { state: 'open' | 'closed', updatedAt: string }>([
      [1, { state: 'open', updatedAt: '2026-01-02T00:00:00.000Z' }],
      [2, { state: 'open', updatedAt: '2026-01-02T00:00:00.000Z' }],
    ])
    const actionClose = vi.fn(async () => {
      remote.set(1, { state: 'closed', updatedAt: '2026-01-03T00:00:00.000Z' })
    })
    const actionAddComment = vi.fn(async () => {})
    const provider = createMockProvider({
      actionClose,
      actionAddComment,
      fetchItemSnapshot: vi.fn(async (number) => {
        const item = remote.get(number)!
        return {
          number,
          kind: 'issue' as const,
          title: 'Title',
          state: item.state,
          labels: [],
          assignees: [],
          milestone: null,
          updatedAt: item.updatedAt,
        }
      }),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(actionClose).toHaveBeenCalledWith(1)
    expect(actionAddComment).toHaveBeenCalledWith(2, 'see #1')
    expect(result.applied).toBe(2)
    expect(result.needsConfirmation).toBeUndefined()
    await cleanupTempFile(executeFilePath)
  })

  it('applies conflict discard decisions before evaluation even when the op is now ready', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: New title\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Old title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    })
    const signature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      conflictDecisions: { [signature]: 'discard' },
    })

    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(result.applied).toBe(0)
    expect(result.details[0]?.status).toBe('skipped')
    expect(result.details[0]?.message).toBe('Discarded by user')
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toEqual([])
    await cleanupTempFile(executeFilePath)
  })

  it('keeps current state and clears the journal on a keep decision without applying after the op becomes ready', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: New title\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const signature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })
    await recordOperationStatus(dirname(executeFilePath), { action: 'set-title', number: 1, title: 'New title' }, 'needs-confirmation', { message: 'drift' })
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Old title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      conflictDecisions: { [signature]: 'keep' },
    })

    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(result.details[0]?.status).toBe('skipped')
    expect(result.details[0]?.message).toBe('Kept current remote state (snapshot updated)')
    const state = await loadQueueState(dirname(executeFilePath))
    expect(state.journal[signature]).toBeUndefined()
    expect(state.snapshots[signature]?.item?.title).toBe('Old title')
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toHaveLength(1)
    await cleanupTempFile(executeFilePath)
  })

  it('leaves snapshot and journal untouched on skip and flags the op again next run', async () => {
    const executeFilePath = await createTempExecuteFile('- action: set-title\n  number: 1\n  title: New title\n')
    await seedTrackedItems(executeFilePath, [{ number: 1, title: 'Old title' }])
    const signature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })
    const actionSetTitle = vi.fn(async () => {})
    const provider = createMockProvider({
      actionSetTitle,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Changed remotely',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-05T00:00:00.000Z',
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      conflictDecisions: { [signature]: 'skip' },
    })

    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(result.details[0]?.status).toBe('skipped')
    expect(result.details[0]?.message).toBe('Skipped by user')
    const state = await loadQueueState(dirname(executeFilePath))
    expect(state.snapshots[signature]?.item?.title).toBe('Old title')
    expect(state.journal[signature]).toBeUndefined()

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(actionSetTitle).not.toHaveBeenCalled()
    expect(second.details[0]?.status).toBe('needs-confirmation')
    await cleanupTempFile(executeFilePath)
  })

  it('records definite remote rejections as failed even for non-idempotent actions', async () => {
    const executeFilePath = await createTempExecuteFile('- action: add-comment\n  number: 1\n  body: hi\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const rejection = Object.assign(new Error('Forbidden'), { status: 403 })
    const actionAddComment = vi.fn(async () => {
      throw rejection
    })
    const provider = createMockProvider({ actionAddComment })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.failed).toBe(1)
    expect(result.needsReview).toBeUndefined()
    expect(result.details[0]?.status).toBe('failed')
    const signature = operationSignature({ action: 'add-comment', number: 1, body: 'hi' })
    expect((await loadQueueState(dirname(executeFilePath))).journal[signature]?.status).toBe('failed')
    await cleanupTempFile(executeFilePath)
  })

  it('routes uncertain failures of non-idempotent actions to needs-review without retrying', async () => {
    const executeFilePath = await createTempExecuteFile('- action: add-comment\n  number: 1\n  body: hi\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const actionAddComment = vi.fn(async () => {
      throw new Error('socket hang up')
    })
    const provider = createMockProvider({ actionAddComment })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.needsReview).toBe(1)
    expect(result.failed).toBe(0)
    expect(result.details[0]?.status).toBe('needs-review')
    expect(actionAddComment).toHaveBeenCalledTimes(1)

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.needsReview).toBe(1)
    expect(actionAddComment).toHaveBeenCalledTimes(1)
    await cleanupTempFile(executeFilePath)
  })

  it('persists close-with-comment steps and retries only the unfinished step', async () => {
    const executeFilePath = await createTempExecuteFile('- action: close-with-comment\n  number: 1\n  body: done\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    let closeAttempts = 0
    const actionAddComment = vi.fn(async () => {})
    const actionClose = vi.fn(async () => {
      closeAttempts += 1
      if (closeAttempts === 1)
        throw Object.assign(new Error('Unprocessable'), { status: 422 })
    })
    const provider = createMockProvider({
      actionAddComment,
      actionClose,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(first.failed).toBe(1)
    expect(actionAddComment).toHaveBeenCalledTimes(1)
    expect(actionClose).toHaveBeenCalledTimes(1)
    const signature = operationSignature({ action: 'close-with-comment', number: 1, body: 'done' })
    const journal = (await loadQueueState(dirname(executeFilePath))).journal[signature]
    expect(journal?.steps?.find(step => step.kind === 'add-comment')?.status).toBe('applied')
    expect(journal?.steps?.find(step => step.kind === 'close')?.status).toBe('failed')

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(actionAddComment).toHaveBeenCalledTimes(1)
    expect(actionClose).toHaveBeenCalledTimes(2)
    await cleanupTempFile(executeFilePath)
  })

  it('persists own-write snapshot refreshes for unselected remaining operations', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '- action: add-labels',
      '  number: 1',
      '  labels: [b]',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{
      number: 1,
      title: 'Old title',
      labels: ['a'],
      updatedAt: '2026-01-02T00:00:00.000Z',
    }])
    const remote = { title: 'Old title', labels: ['a'], updatedAt: '2026-01-02T00:00:00.000Z' }
    const actionSetTitle = vi.fn(async () => {
      remote.title = 'New title'
      remote.updatedAt = '2026-01-03T00:00:00.000Z'
    })
    const actionAddLabels = vi.fn(async () => {
      remote.labels = ['a', 'b']
      remote.updatedAt = '2026-01-04T00:00:00.000Z'
    })
    const provider = createMockProvider({
      actionSetTitle,
      actionAddLabels,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: remote.title,
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      selectedIndexes: [0],
    })
    expect(first.applied).toBe(1)
    expect(actionAddLabels).not.toHaveBeenCalled()

    const remainingSignature = operationSignature({ action: 'add-labels', number: 1, labels: ['b'] })
    const stored = (await loadQueueState(dirname(executeFilePath))).snapshots[remainingSignature]
    expect(stored?.item?.title).toBe('New title')
    expect(stored?.item?.labels).toEqual(['a'])

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(second.needsConfirmation).toBeUndefined()
    expect(actionAddLabels).toHaveBeenCalledWith(1, ['b'])
    await cleanupTempFile(executeFilePath)
  })

  it('does not duplicate demoted close-with-comment bodies after partial execution', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: close-with-comment',
      '  number: 1',
      '  body: A',
      '- action: close-with-comment',
      '  number: 1',
      '  body: B',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const comments: string[] = []
    let state: 'open' | 'closed' = 'open'
    const actionAddComment = vi.fn(async (_number: number, body: string) => {
      comments.push(body)
    })
    const actionClose = vi.fn(async () => {
      state = 'closed'
    })
    const provider = createMockProvider({
      actionAddComment,
      actionClose,
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Title',
        state,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      selectedIndexes: [0],
    })
    expect(first.applied).toBe(1)
    expect(comments).toEqual(['A'])
    expect(actionClose).not.toHaveBeenCalled()
    await expect(readAndValidateExecuteFile(executeFilePath)).resolves.toEqual([
      { action: 'close-with-comment', number: 1, body: 'B' },
    ])

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(comments).toEqual(['A', 'B'])
    expect(actionClose).toHaveBeenCalledTimes(1)
    await cleanupTempFile(executeFilePath)
  })

  it('refreshes item snapshots after a repo-label rename and plans post-run sync for old labels', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: update-label',
      '  name: old',
      '  newName: new',
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{
      number: 1,
      title: 'Old title',
      labels: ['old'],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }])
    const remote = { title: 'Old title', labels: ['old'], updatedAt: '2026-01-01T00:00:00.000Z' }
    const actionUpdateLabel = vi.fn(async (input: { name: string, newName?: string }) => {
      if (input.newName)
        remote.labels = remote.labels.map(label => label === input.name ? input.newName! : label)
    })
    const actionSetTitle = vi.fn(async () => {
      remote.title = 'New title'
    })
    const provider = createMockProvider({
      actionUpdateLabel,
      actionSetTitle,
      fetchRepositoryLabels: vi.fn(async () => [{ name: 'old', color: '000000', description: null, default: false }]),
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: remote.title,
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      selectedIndexes: [0],
    })
    expect(first.applied).toBe(1)
    expect(first.details[0]).toMatchObject({ action: 'update-label', label: 'new', previousLabel: 'old' })
    expect(actionSetTitle).not.toHaveBeenCalled()

    const dir = dirname(executeFilePath)
    const remainingSignature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })
    const stored = (await loadQueueState(dir)).snapshots[remainingSignature]
    expect(stored?.item?.labels).toEqual(['new'])
    expect(planPostRunSync(first, await loadSyncState(dir))).toEqual({ numbers: [1], refreshRepository: true })

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(second.needsConfirmation).toBeUndefined()
    expect(actionSetTitle).toHaveBeenCalledWith(1, 'New title')
    await cleanupTempFile(executeFilePath)
  })

  it('removes a deleted label from remaining item snapshots', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: delete-label',
      '  name: old',
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{
      number: 1,
      title: 'Old title',
      labels: ['old'],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }])
    const remote = { title: 'Old title', labels: ['old'], updatedAt: '2026-01-01T00:00:00.000Z' }
    const actionDeleteLabel = vi.fn(async () => {
      remote.labels = []
    })
    const actionSetTitle = vi.fn(async () => {
      remote.title = 'New title'
    })
    const provider = createMockProvider({
      actionDeleteLabel,
      actionSetTitle,
      fetchRepositoryLabels: vi.fn(async () => [{ name: 'old', color: '000000', description: null, default: false }]),
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: remote.title,
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      selectedIndexes: [0],
    })
    expect(first.applied).toBe(1)
    expect(actionSetTitle).not.toHaveBeenCalled()
    const remainingSignature = operationSignature({ action: 'set-title', number: 1, title: 'New title' })
    expect((await loadQueueState(dirname(executeFilePath))).snapshots[remainingSignature]?.item?.labels).toEqual([])

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(second.needsConfirmation).toBeUndefined()
    expect(actionSetTitle).toHaveBeenCalledWith(1, 'New title')
    await cleanupTempFile(executeFilePath)
  })

  it('invalidates cached items after a repo-label rename before later same-item ops', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: set-title',
      '  number: 1',
      '  title: New title',
      '- action: update-label',
      '  name: old',
      '  newName: new',
      '- action: add-labels',
      '  number: 1',
      '  labels: [b]',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{
      number: 1,
      title: 'Old title',
      labels: ['old'],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }])
    const remote = { title: 'Old title', labels: ['old'], updatedAt: '2026-01-01T00:00:00.000Z' }
    const actionSetTitle = vi.fn(async () => {
      remote.title = 'New title'
      remote.updatedAt = '2026-01-02T00:00:00.000Z'
    })
    const actionUpdateLabel = vi.fn(async (input: { name: string, newName?: string }) => {
      if (input.newName)
        remote.labels = remote.labels.map(label => label === input.name ? input.newName! : label)
      remote.updatedAt = '2026-01-03T00:00:00.000Z'
    })
    const actionAddLabels = vi.fn(async (_number: number, labels: string[]) => {
      remote.labels = [...new Set([...remote.labels, ...labels])]
      remote.updatedAt = '2026-01-04T00:00:00.000Z'
    })
    const provider = createMockProvider({
      actionSetTitle,
      actionUpdateLabel,
      actionAddLabels,
      fetchRepositoryLabels: vi.fn(async () => [{ name: 'old', color: '000000', description: null, default: false }]),
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: remote.title,
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.applied).toBe(3)
    expect(result.needsConfirmation).toBeUndefined()
    expect(actionSetTitle).toHaveBeenCalledWith(1, 'New title')
    expect(actionAddLabels).toHaveBeenCalledWith(1, ['b'])
    expect([...remote.labels]).toEqual(['new', 'b'])
    await cleanupTempFile(executeFilePath)
  })

  it('updates in-memory stored snapshots after own item writes before a later label delete', async () => {
    const executeFilePath = await createTempExecuteFile([
      '- action: add-labels',
      '  number: 1',
      '  labels: [old]',
      '- action: delete-label',
      '  name: old',
      '- action: add-labels',
      '  number: 1',
      '  labels: [x]',
      '',
    ].join('\n'))
    await seedTrackedItems(executeFilePath, [{
      number: 1,
      title: 'Title',
      labels: [],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }])
    const remote = { labels: [] as string[], updatedAt: '2026-01-01T00:00:00.000Z' }
    const actionAddLabels = vi.fn(async (_number: number, labels: string[]) => {
      remote.labels = [...new Set([...remote.labels, ...labels])]
      remote.updatedAt = labels.includes('old') ? '2026-01-02T00:00:00.000Z' : '2026-01-04T00:00:00.000Z'
    })
    const actionDeleteLabel = vi.fn(async (name: string) => {
      remote.labels = remote.labels.filter(label => label !== name)
      remote.updatedAt = '2026-01-03T00:00:00.000Z'
    })
    const provider = createMockProvider({
      actionAddLabels,
      actionDeleteLabel,
      fetchRepositoryLabels: vi.fn(async () => [{ name: 'old', color: '000000', description: null, default: false }]),
      fetchItemSnapshot: vi.fn(async () => ({
        number: 1,
        kind: 'issue' as const,
        title: 'Title',
        state: 'open' as const,
        labels: [...remote.labels],
        assignees: [],
        milestone: null,
        updatedAt: remote.updatedAt,
      })),
    })

    const first = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      selectedIndexes: [0, 1],
    })
    expect(first.applied).toBe(2)
    expect(actionAddLabels).toHaveBeenCalledTimes(1)
    expect(actionDeleteLabel).toHaveBeenCalledWith('old')
    expect(remote.labels).toEqual([])

    const remainingSignature = operationSignature({ action: 'add-labels', number: 1, labels: ['x'] })
    const stored = (await loadQueueState(dirname(executeFilePath))).snapshots[remainingSignature]
    expect(stored?.item?.labels).toEqual([])
    expect(stored?.item?.updatedAt).toBe('2026-01-03T00:00:00.000Z')

    const second = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })
    expect(second.applied).toBe(1)
    expect(second.needsConfirmation).toBeUndefined()
    expect(actionAddLabels).toHaveBeenLastCalledWith(1, ['x'])
    expect(remote.labels).toEqual(['x'])
    await cleanupTempFile(executeFilePath)
  })

  it('applies without a pre-write re-fetch even if the post-write snapshot refresh fails', async () => {
    const executeFilePath = await createTempExecuteFile('- action: add-comment\n  number: 1\n  body: hi\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const actionAddComment = vi.fn(async () => {})
    const fetchItemSnapshot = vi.fn()
      .mockResolvedValueOnce({
        number: 1,
        kind: 'issue' as const,
        title: 'Title',
        state: 'open' as const,
        labels: [],
        assignees: [],
        milestone: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
      .mockRejectedValue(new Error('network down during read'))
    const provider = createMockProvider({ actionAddComment, fetchItemSnapshot })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(actionAddComment).toHaveBeenCalledWith(1, 'hi')
    expect(actionAddComment.mock.invocationCallOrder[0]).toBeLessThan(fetchItemSnapshot.mock.invocationCallOrder[1]!)
    expect(result.applied).toBe(1)
    expect(result.needsReview).toBeUndefined()
    await cleanupTempFile(executeFilePath)
  })

  it('records preflight read failures for non-idempotent actions as failed', async () => {
    const executeFilePath = await createTempExecuteFile('- action: add-comment\n  number: 1\n  body: hi\n')
    await seedTrackedItems(executeFilePath, [{ number: 1 }])
    const actionAddComment = vi.fn(async () => {})
    const provider = createMockProvider({
      actionAddComment,
      fetchItemSnapshot: vi.fn(async () => {
        throw new Error('network down during read')
      }),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
    })

    expect(result.failed).toBe(1)
    expect(result.needsReview).toBeUndefined()
    expect(result.details[0]?.status).toBe('failed')
    expect(actionAddComment).not.toHaveBeenCalled()
    await cleanupTempFile(executeFilePath)
  })

  it('records preparation read failures on continued untracked ops as failed', async () => {
    const executeFilePath = await createTempExecuteFile('[]\n')
    const op: PendingOp = { action: 'add-comment', number: 5, body: 'hi' }
    await writeExecuteFile(executeFilePath, [op])
    const actionAddComment = vi.fn(async () => {})
    const provider = createMockProvider({
      actionAddComment,
      fetchItemSnapshot: vi.fn(async () => {
        throw new Error('network down during read')
      }),
    })

    const result = await executePendingChanges({
      config: createConfig(),
      repo: 'owner/repo',
      token: 'test-token',
      provider,
      executeFilePath,
      apply: true,
      nonInteractive: true,
      confirmConflict: () => 'continue',
    })

    expect(result.failed).toBe(1)
    expect(result.needsReview).toBeUndefined()
    expect(result.details[0]?.status).toBe('failed')
    expect(actionAddComment).not.toHaveBeenCalled()
    await cleanupTempFile(executeFilePath)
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
    fetchRepository: vi.fn(async () => ({
      name: 'repo',
      full_name: 'owner/repo',
      description: null,
      private: false,
      archived: false,
      default_branch: 'main',
      html_url: 'https://github.com/owner/repo',
      fork: false,
      open_issues_count: 0,
      has_issues: true,
      has_projects: true,
      has_wiki: false,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      pushed_at: '2026-01-01T00:00:00.000Z',
      owner: {
        login: 'owner',
      },
    })),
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

function createConfig(): GhfsResolvedConfig {
  return {
    cwd: process.cwd(),
    repo: 'owner/repo',
    directory: '.ghfs',
    bots: [],
    auth: {
      token: '',
    },
    sync: {
      issues: true,
      pulls: true,
      closed: false,
      backfill: false,
      patches: 'open',
    },
    ai: resolveAiConfig(),
  }
}

async function createTempExecuteFile(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ghfs-exec-run-test-'))
  const file = join(dir, 'execute.yml')
  await writeFile(file, content, 'utf8')
  const numbers = new Set<number>()
  for (const match of content.matchAll(/number:\s*(\d+)/g))
    numbers.add(Number(match[1]))
  for (const match of content.matchAll(/#(\d+)/g))
    numbers.add(Number(match[1]))
  if (numbers.size > 0)
    await seedTrackedItems(file, [...numbers].map(number => ({ number })))
  return file
}

interface TrackedItemSpec {
  number: number
  kind?: 'issue' | 'pull'
  state?: 'open' | 'closed'
  title?: string
  labels?: string[]
  assignees?: string[]
  milestone?: string | null
  updatedAt?: string
  isDraft?: boolean
  merged?: boolean
}

async function seedTrackedItems(executeFilePath: string, specs: TrackedItemSpec[]): Promise<void> {
  const dir = dirname(executeFilePath)
  const items: Record<string, unknown> = {}
  for (const spec of specs) {
    const state = spec.state ?? 'open'
    const kind = spec.kind ?? 'issue'
    const updatedAt = spec.updatedAt ?? '2026-01-01T00:00:00.000Z'
    items[String(spec.number)] = {
      number: spec.number,
      kind,
      state,
      lastUpdatedAt: updatedAt,
      lastSyncedAt: updatedAt,
      filePath: `issues/${spec.number}.md`,
      data: {
        item: {
          number: spec.number,
          kind,
          url: 'https://github.com/owner/repo/issues/1',
          state,
          title: spec.title ?? 'Title',
          body: '',
          author: 'alice',
          labels: spec.labels ?? [],
          assignees: spec.assignees ?? [],
          milestone: spec.milestone ?? null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt,
          closedAt: state === 'closed' ? updatedAt : null,
        },
        comments: [],
        ...(kind === 'pull'
          ? {
              pull: {
                isDraft: spec.isDraft ?? false,
                merged: spec.merged ?? false,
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
  await saveSyncState(dir, { version: 2, repo: 'owner/repo', items, executions: [] } as never)
  await mkdir(join(dir, 'issues'), { recursive: true })
  for (const spec of specs) {
    const state = spec.state ?? 'open'
    const markdown = [
      '---',
      `title: ${JSON.stringify(spec.title ?? 'Title')}`,
      `state: ${state}`,
      `labels: ${JSON.stringify(spec.labels ?? [])}`,
      `assignees: ${JSON.stringify(spec.assignees ?? [])}`,
      `milestone: ${spec.milestone ? JSON.stringify(spec.milestone) : 'null'}`,
      '---',
      '',
    ].join('\n')
    await writeFile(join(dir, `issues/${spec.number}.md`), markdown, 'utf8')
  }
}

async function cleanupTempFile(file: string): Promise<void> {
  const dir = file.slice(0, file.lastIndexOf('/'))
  await rm(dir, { recursive: true, force: true })
}

async function withTTY<T>(isTTY: boolean, fn: () => Promise<T>): Promise<T> {
  const previous = process.stdin.isTTY
  Object.defineProperty(process.stdin, 'isTTY', {
    value: isTTY,
    configurable: true,
  })
  try {
    return await fn()
  }
  finally {
    if (previous === undefined)
      delete (process.stdin as { isTTY?: boolean }).isTTY
    else
      Object.defineProperty(process.stdin, 'isTTY', { value: previous, configurable: true })
  }
}
