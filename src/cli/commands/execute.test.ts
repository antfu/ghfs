import type { QueuePlan } from '../../core/queue-plan'
import type { ExecutePrompts } from '../../execute'
import type { SyncSummary } from '../../sync'
import type { ExecutionResult, GhfsResolvedConfig } from '../../types'
import type { ExecuteCommandDependencies } from './execute'
import { describe, expect, it, vi } from 'vitest'
import { resolveAiConfig } from '../../config/load'
import { createCancelledError } from '../../execute'
import { runExecuteCommand } from './execute'

describe('runExecuteCommand', () => {
  it('executes operations with --run in non-interactive mode', async () => {
    const context = createContext({
      isTTY: vi.fn(() => false),
      executePendingChanges: vi.fn(async options => options.apply ? createApplyResult() : createReportResult()),
    })

    await runExecuteCommand({ run: true, nonInteractive: true }, context.dependencies)

    expect(context.dependencies.resolveRepo).toHaveBeenCalledTimes(1)
    expect(context.dependencies.resolveAuthToken).toHaveBeenCalledTimes(1)
    expect(context.dependencies.buildOnlinePlan).toHaveBeenCalledTimes(1)
    expect(context.dependencies.appendExecutionResult).toHaveBeenCalledTimes(1)
    expect(context.dependencies.syncRepository).toHaveBeenCalledTimes(1)
    expect(context.printer.success).toHaveBeenCalledWith('Execution summary: planned 1, applied 1, failed 0.')
  })

  it('reports the offline plan without --run in non-interactive mode and skips auth and state writes', async () => {
    const context = createContext({
      isTTY: vi.fn(() => false),
      executePendingChanges: vi.fn(async options => options.apply ? createApplyResult() : createReportResult()),
    })

    await runExecuteCommand({ nonInteractive: true }, context.dependencies)

    expect(context.dependencies.resolveRepo).not.toHaveBeenCalled()
    expect(context.dependencies.resolveAuthToken).not.toHaveBeenCalled()
    expect(context.dependencies.appendExecutionResult).not.toHaveBeenCalled()
    expect(context.dependencies.syncRepository).not.toHaveBeenCalled()
    expect(context.dependencies.buildOfflinePlan).toHaveBeenCalledTimes(1)
    expect(context.dependencies.executePendingChanges).not.toHaveBeenCalled()
    expect(context.printer.table).toHaveBeenCalledWith(
      'Queue plan',
      [['#1', 'execute.yml · ready · #1 close']],
      { dimKey: false },
    )
    expect(context.printer.success).toHaveBeenCalledWith('1 operation found (1 ready).')
  })

  it('prints the offline plan as JSON with --json', async () => {
    const context = createContext({ isTTY: vi.fn(() => true) })
    await runExecuteCommand({ json: true }, context.dependencies)
    expect(context.printer.print).toHaveBeenCalled()
    const printed = vi.mocked(context.printer.print).mock.calls[0]?.[0]?.join('\n') ?? ''
    const parsed = JSON.parse(printed) as QueuePlan
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0]?.status).toBe('ready')
    expect(context.printer.header).not.toHaveBeenCalled()
    expect(context.dependencies.resolveRepo).not.toHaveBeenCalled()
    expect(context.dependencies.executePendingChanges).not.toHaveBeenCalled()
  })

  it('runs report mode in interactive TTY when --run is not provided', async () => {
    const context = createContext({
      isTTY: vi.fn(() => true),
      executePendingChanges: vi.fn(async options => options.apply ? createApplyResult() : createReportResult()),
    })

    await runExecuteCommand({}, context.dependencies)

    expect(context.dependencies.resolveAuthToken).not.toHaveBeenCalled()
    expect(context.dependencies.buildOfflinePlan).toHaveBeenCalledTimes(1)
    expect(context.dependencies.executePendingChanges).not.toHaveBeenCalled()
    expect(context.prompts.confirmApply).toHaveBeenCalledWith(1)
  })

  it('executes confirmed operations from the interactive report', async () => {
    const context = createContext({
      isTTY: vi.fn(() => true),
      executePendingChanges: vi.fn(async options => options.apply ? createApplyResult() : createReportResult()),
    })
    vi.mocked(context.prompts.confirmApply).mockResolvedValue(true)

    await runExecuteCommand({}, context.dependencies)

    expect(context.dependencies.executePendingChanges).toHaveBeenCalledTimes(1)
    expect(context.dependencies.executePendingChanges).toHaveBeenCalledWith(expect.objectContaining({
      apply: true,
      nonInteractive: true,
      prompts: context.prompts,
    }))
    expect(context.dependencies.resolveRepo).toHaveBeenCalledTimes(1)
    expect(context.dependencies.resolveAuthToken).toHaveBeenCalledTimes(1)
    expect(context.dependencies.appendExecutionResult).toHaveBeenCalledTimes(1)
    expect(context.dependencies.syncRepository).toHaveBeenCalledTimes(1)
    expect(context.printer.header).toHaveBeenCalledTimes(1)
    expect(context.printer.success).toHaveBeenCalledWith('Execution summary: planned 1, applied 1, failed 0.')
  })

  it('cancels cleanly when execution is cancelled after confirm', async () => {
    const context = createContext({
      isTTY: vi.fn(() => true),
      executePendingChanges: vi.fn(async () => {
        throw createCancelledError()
      }),
    })
    vi.mocked(context.prompts.confirmApply).mockResolvedValue(true)

    await runExecuteCommand({}, context.dependencies)

    expect(context.printer.info).toHaveBeenCalledWith('Execution cancelled.')
    expect(context.dependencies.appendExecutionResult).not.toHaveBeenCalled()
  })
})

interface ExecuteCommandTestContext {
  dependencies: ExecuteCommandDependencies
  printer: ReturnType<typeof createPrinter>
  prompts: ExecutePrompts
}

function createContext(
  overrides: Partial<ExecuteCommandDependencies> = {},
): ExecuteCommandTestContext {
  const printer = createPrinter()
  const prompts: ExecutePrompts = {
    selectOperations: vi.fn(async (ops: Parameters<ExecutePrompts['selectOperations']>[0]) => ops.map((_, index) => index)),
    confirmApply: vi.fn(async () => false),
  }

  const dependencies: ExecuteCommandDependencies = {
    createCliPrinter: vi.fn(() => printer),
    resolveConfig: vi.fn(async () => createConfig()),
    isTTY: vi.fn(() => false),
    resolveRepo: vi.fn(async () => ({
      repo: 'owner/repo',
      source: 'config' as const,
      candidates: [],
    })),
    resolveAuthToken: vi.fn(async () => 'token'),
    executePendingChanges: vi.fn(async () => createReportResult()),
    appendExecutionResult: vi.fn(async () => {}),
    syncRepository: vi.fn(async () => createSyncSummary()),
    createExecutePrompts: vi.fn(() => prompts),
    promptForToken: vi.fn(async () => 'token'),
    promptRepoChoice: vi.fn(async () => 'owner/repo'),
    buildOfflinePlan: vi.fn(async () => createPlan()),
    buildOnlinePlan: vi.fn(async () => createPlan()),
    ...overrides,
  }

  return {
    dependencies,
    printer,
    prompts,
  }
}

function createPrinter() {
  return {
    mode: 'plain' as const,
    header: vi.fn(),
    start: vi.fn(),
    step: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    done: vi.fn(),
    note: vi.fn(),
    table: vi.fn(),
    print: vi.fn(),
    createSyncReporter: vi.fn(() => ({})),
    createExecuteReporter: vi.fn(() => ({})),
  }
}

function createPlan(): QueuePlan {
  return {
    items: [{
      entryId: 'entry-1',
      entryIndex: 0,
      op: { action: 'close', number: 1 },
      sources: ['execute.yml'],
      locations: [{ source: 'execute.yml', index: 0 }],
      status: 'ready',
      message: '',
      choices: [],
    }],
    warnings: [],
    extractions: [],
    sourceConflicts: [],
    online: false,
  }
}

function createConfig(): GhfsResolvedConfig {
  return {
    cwd: '/tmp',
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

function createReportResult(): ExecutionResult {
  return {
    runId: 'run_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    mode: 'report',
    repo: 'owner/repo',
    planned: 1,
    applied: 0,
    failed: 0,
    details: [
      {
        op: 1,
        action: 'close',
        number: 1,
        status: 'planned',
        message: 'close #1',
      },
    ],
  }
}

function createApplyResult(): ExecutionResult {
  return {
    runId: 'run_2',
    createdAt: '2026-01-01T00:00:00.000Z',
    mode: 'apply',
    repo: 'owner/repo',
    planned: 1,
    applied: 1,
    failed: 0,
    details: [
      {
        op: 1,
        action: 'close',
        number: 1,
        status: 'applied',
        message: 'close #1',
      },
    ],
  }
}

function createSyncSummary(): SyncSummary {
  return {
    repo: 'owner/repo',
    syncedAt: '2026-01-01T00:00:00.000Z',
    totalIssues: 1,
    totalPulls: 1,
    updatedIssues: 1,
    updatedPulls: 0,
    trackedItems: 2,
    requestCount: 3,
    selected: 1,
    processed: 1,
    skipped: 0,
    scanned: 1,
    written: 1,
    moved: 0,
    patchesWritten: 0,
    patchesDeleted: 0,
    durationMs: 100,
  }
}
