import type { CAC } from 'cac'
import type { QueuePlan } from '../../core/queue-plan'
import type { ExecutePrompts } from '../../execute'
import type { SyncSummary } from '../../sync'
import type { ExecutionResult, GhfsResolvedConfig, RepoDetectionCandidate, RepoResolutionResult } from '../../types'
import type { CliPrinter } from '../printer'
import type { CreateExecutePromptsOptions } from '../prompts'
import process from 'node:process'
import { resolve } from 'pathe'
import { resolveAuthToken } from '../../config/auth'
import { getExecuteFile, getStorageDirAbsolute, resolveConfig } from '../../config/load'
import { resolveRepo } from '../../config/repo'
import { deriveQueuePlan, planQueueOnline } from '../../core/queue-plan'
import { executePendingChanges, isExecuteCancelledError } from '../../execute'
import { planPostRunSync } from '../../execute/post-run'
import { ensureExecuteArtifacts } from '../../execute/schema'
import { createRepositoryProvider } from '../../providers/factory'
import { loadObservedQueueState } from '../../server/queue-reader'
import { appendExecutionResult, syncRepository } from '../../sync'
import { loadSyncState } from '../../sync/state'
import { countNoun, formatDuration } from '../../utils/format'
import { ensureGitignoreEntry } from '../../utils/gitignore'
import { describeCliOperation } from '../action-color'
import { withErrorHandling } from '../errors'
import { createCliPrinter } from '../printer'
import { createExecutePrompts, promptForToken, promptRepoChoice } from '../prompts'

const PLAN_PREVIEW_LIMIT = 20

export interface ExecuteCommandOptions {
  repo?: string
  file?: string
  run?: boolean
  nonInteractive?: boolean
  json?: boolean
}

export interface BuildOnlinePlanOptions {
  config: GhfsResolvedConfig
  repo: string
  token: string
  executeFilePath: string
}

export interface ExecuteCommandDependencies {
  createCliPrinter: typeof createCliPrinter
  resolveConfig: typeof resolveConfig
  isTTY: () => boolean
  resolveRepo: typeof resolveRepo
  resolveAuthToken: typeof resolveAuthToken
  executePendingChanges: typeof executePendingChanges
  appendExecutionResult: typeof appendExecutionResult
  syncRepository: typeof syncRepository
  createExecutePrompts: (options?: CreateExecutePromptsOptions) => ExecutePrompts
  promptForToken: typeof promptForToken
  promptRepoChoice: (
    gitCandidate: RepoDetectionCandidate,
    pkgCandidate: RepoDetectionCandidate,
  ) => Promise<string | undefined>
  buildOfflinePlan: (config: GhfsResolvedConfig, executeFilePath: string) => Promise<QueuePlan>
  buildOnlinePlan: (options: BuildOnlinePlanOptions) => Promise<QueuePlan>
}

const defaultDependencies: ExecuteCommandDependencies = {
  createCliPrinter,
  resolveConfig,
  isTTY: () => Boolean(process.stdin.isTTY),
  resolveRepo,
  resolveAuthToken,
  executePendingChanges,
  appendExecutionResult,
  syncRepository,
  createExecutePrompts,
  promptForToken,
  promptRepoChoice,
  buildOfflinePlan: async (config, executeFilePath) => {
    const queue = await loadObservedQueueState({
      storageDirAbsolute: getStorageDirAbsolute(config),
      executeFilePath,
    })
    return deriveQueuePlan(queue)
  },
  buildOnlinePlan: async ({ config, repo, token, executeFilePath }) => {
    const provider = createRepositoryProvider({ token, repo })
    return await planQueueOnline({
      provider,
      storageDirAbsolute: getStorageDirAbsolute(config),
      executeFilePath,
    })
  },
}

export function registerExecuteCommand(cli: CAC): void {
  cli
    .command('execute', 'Execute operations from .ghfs/execute.yml')
    .option('--repo <repo>', 'GitHub repository in owner/name format')
    .option('--file <file>', 'Path to execute yaml file')
    .option('--run', 'Run mutations on GitHub')
    .option('--non-interactive', 'Disable interactive prompts')
    .option('--json', 'Print the offline plan as JSON (report mode)')
    .action(withErrorHandling(async (options: ExecuteCommandOptions) => runExecuteCommand(options)))
}

export async function runExecuteCommand(
  options: ExecuteCommandOptions,
  dependencies: ExecuteCommandDependencies = defaultDependencies,
): Promise<void> {
  const printer = dependencies.createCliPrinter('execute')

  const config = await dependencies.resolveConfig()
  const storageDirAbsolute = getStorageDirAbsolute(config)
  const interactive = dependencies.isTTY() && !options.nonInteractive

  const runMutations = Boolean(options.run)
  const executeFilePath = resolve(config.cwd, options.file ?? getExecuteFile(config))

  let resolvedRepo: RepoResolutionResult | undefined
  let repoForRun = options.repo?.trim() || config.repo
  let tokenForRun = ''
  let prompts = dependencies.createExecutePrompts({
    repo: repoForRun || undefined,
  })

  const conflictCallbacks = () => ({
    confirmConflict: interactive && prompts.resolveConflict
      ? async (op: Parameters<NonNullable<ExecutePrompts['resolveConflict']>>[0], conflict: Parameters<NonNullable<ExecutePrompts['resolveConflict']>>[1]) => (await prompts.resolveConflict!(op, conflict)) ?? 'skip'
      : undefined,
    resolveSourceConflict: interactive && prompts.resolveSourceConflict
      ? (group: Parameters<NonNullable<ExecutePrompts['resolveSourceConflict']>>[0]) => prompts.resolveSourceConflict!(group)
      : undefined,
  })

  if (!runMutations) {
    const plan = await dependencies.buildOfflinePlan(config, executeFilePath)
    if (options.json) {
      printer.print(JSON.stringify(plan, null, 2).split('\n'))
      return
    }
    if (repoForRun)
      printer.header(repoForRun)
    printQueuePlan(printer, plan, repoForRun || undefined)

    if (interactive && plan.items.length > 0) {
      const executeNow = await prompts.confirmApply(plan.items.length)
      if (executeNow) {
        await ensureGitignoreEntry(config).catch(() => {})
        await ensureExecuteArtifacts(executeFilePath)
        resolvedRepo = await dependencies.resolveRepo({
          cwd: config.cwd,
          cliRepo: options.repo,
          configRepo: config.repo,
          interactive,
          selectRepoChoice: dependencies.promptRepoChoice,
        })
        repoForRun = resolvedRepo.repo
        tokenForRun = await dependencies.resolveAuthToken({
          token: config.auth.token,
          interactive,
          promptForToken: dependencies.promptForToken,
        })
        prompts = dependencies.createExecutePrompts({ repo: repoForRun })
        let result: ExecutionResult
        try {
          result = await dependencies.executePendingChanges({
            config,
            repo: repoForRun,
            token: tokenForRun,
            executeFilePath,
            apply: true,
            nonInteractive: true,
            ...conflictCallbacks(),
            onWarning: warning => printer.warn(warning),
            prompts,
          })
        }
        catch (error) {
          if (isExecuteCancelledError(error)) {
            printer.info('Execution cancelled.')
            return
          }
          throw error
        }
        await finalizeExecution(printer, dependencies, {
          config,
          storageDirAbsolute,
          result,
          repo: repoForRun,
          token: tokenForRun,
        })
        return
      }
    }

    printPlanSummary(printer, plan)
    return
  }

  resolvedRepo = await dependencies.resolveRepo({
    cwd: config.cwd,
    cliRepo: options.repo,
    configRepo: config.repo,
    interactive,
    selectRepoChoice: dependencies.promptRepoChoice,
  })
  repoForRun = resolvedRepo.repo
  printer.header(resolvedRepo.repo)

  await ensureGitignoreEntry(config).catch(() => {})
  await ensureExecuteArtifacts(executeFilePath)

  tokenForRun = await dependencies.resolveAuthToken({
    token: config.auth.token,
    interactive,
    promptForToken: dependencies.promptForToken,
  })
  prompts = dependencies.createExecutePrompts({ repo: repoForRun })

  try {
    const onlinePlan = await dependencies.buildOnlinePlan({
      config,
      repo: repoForRun,
      token: tokenForRun,
      executeFilePath,
    })
    printQueuePlan(printer, onlinePlan, repoForRun)
  }
  catch (error) {
    printer.warn(`Online plan unavailable: ${(error as Error).message}`)
  }

  let result: ExecutionResult
  try {
    result = await dependencies.executePendingChanges({
      config,
      repo: repoForRun,
      token: tokenForRun,
      executeFilePath,
      apply: true,
      nonInteractive: Boolean(options.nonInteractive),
      ...conflictCallbacks(),
      onWarning: warning => printer.warn(warning),
      prompts,
    })
  }
  catch (error) {
    if (isExecuteCancelledError(error)) {
      printer.info('Execution cancelled.')
      return
    }
    throw error
  }

  await finalizeExecution(printer, dependencies, {
    config,
    storageDirAbsolute,
    result,
    repo: resolvedRepo.repo,
    token: tokenForRun,
  })
}

async function finalizeExecution(
  printer: CliPrinter,
  dependencies: ExecuteCommandDependencies,
  params: {
    config: GhfsResolvedConfig
    storageDirAbsolute: string
    result: ExecutionResult
    repo: string
    token: string
  },
): Promise<void> {
  const { config, storageDirAbsolute, result, repo, token } = params
  await dependencies.appendExecutionResult(storageDirAbsolute, result)
  printFailedOperations(printer, result, repo || undefined)

  const syncPlan = planPostRunSync(result, await loadSyncState(storageDirAbsolute))
  if (syncPlan.numbers.length > 0 || syncPlan.refreshRepository) {
    const syncSummary = await dependencies.syncRepository({
      config,
      repo,
      token,
      numbers: syncPlan.numbers,
      reporter: printer.createSyncReporter(),
    })
    printPostRunSyncSummary(printer, syncSummary)
  }

  printExecutionSummary(printer, result)
  if (hasUnresolvedOutcome(result))
    process.exitCode = 1
}

function printQueuePlan(printer: CliPrinter, plan: QueuePlan, repo?: string): void {
  const colorize = printer.mode === 'rich'
  for (const warning of plan.warnings)
    printer.warn(warning)

  if (plan.sourceConflicts.length) {
    printer.warn(`${plan.sourceConflicts.length} source conflict${plan.sourceConflicts.length === 1 ? '' : 's'}:`)
    for (const group of plan.sourceConflicts) {
      const choices = group.alternatives.map(alt => `${alt.source}=${alt.value}`).join(' | ')
      printer.print([`${group.field}: ${choices}`])
    }
  }

  if (plan.extractions.length) {
    printer.info(`${countNoun(plan.extractions.length, 'mirror edit')} need confirmation:`)
    printer.print(plan.extractions.map(candidate => `#${candidate.number} ${candidate.action}: ${candidate.body}`))
  }

  if (plan.items.length === 0) {
    printer.info('No operations planned.')
    return
  }

  printer.info(`${countNoun(plan.items.length, 'operation')} in queue${plan.online ? ' (live)' : ''}.`)
  const previewEntries = plan.items
    .slice(0, PLAN_PREVIEW_LIMIT)
    .map((item, index) => {
      const text = `${item.sources.join('/')} · ${item.status} · ${describeCliOperation(item.op, { tty: colorize, repo })}`
      const extras: string[] = []
      if (item.message)
        extras.push(item.message)
      if (item.lastStatus && item.lastStatus !== 'needs-confirmation')
        extras.push(`last: ${item.lastStatus}${item.lastMessage ? ` (${item.lastMessage})` : ''}`)
      return [`#${index + 1}`, extras.length ? `${text} — ${extras.join(' · ')}` : text] as const
    })
  printer.table(plan.online ? 'Queue plan (live)' : 'Queue plan', previewEntries, { dimKey: false })
  const remaining = plan.items.length - previewEntries.length
  if (remaining > 0)
    printer.info(`...and ${countNoun(remaining, 'more operation')}.`)
}

function printPlanSummary(printer: CliPrinter, plan: QueuePlan): void {
  const counts = new Map<string, number>()
  for (const item of plan.items)
    counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
  const parts = ['ready', 'satisfied', 'recovering', 'needs-confirmation', 'needs-review', 'hard-failure', 'untracked', 'source-conflict', 'error']
    .filter(status => counts.get(status))
    .map(status => `${counts.get(status)} ${status}`)
  printer.success(`${countNoun(plan.items.length, 'operation')} found${parts.length ? ` (${parts.join(', ')})` : ''}.`)
  if (plan.items.length > 0)
    printer.info('Run `ghfs execute --run` to resolve flagged ops and execute.')
}

function printFailedOperations(printer: CliPrinter, result: ExecutionResult, repo?: string): void {
  const colorize = printer.mode === 'rich'
  for (const [status, label] of [
    ['failed', 'failed'],
    ['needs-confirmation', 'need confirmation'],
    ['needs-review', 'need review'],
    ['remote-applied-local-pending', 'applied remotely, local writeback pending'],
  ] as const) {
    const entries = result.details.filter(detail => detail.status === status)
    if (entries.length === 0)
      continue
    printer.warn(`${countNoun(entries.length, 'operation')} ${label}:`)
    printer.print(
      entries.map(detail => `${detail.op}. ${describeCliOperation(detail, { tty: colorize, repo })}: ${detail.message}`),
    )
  }
}

function printPostRunSyncSummary(printer: CliPrinter, summary: SyncSummary): void {
  const refreshed = summary.updatedIssues + summary.updatedPulls
  printer.info(`Post-run sync refreshed ${countNoun(refreshed, 'item')} in ${formatDuration(summary.durationMs)} (${summary.requestCount} requests).`)
}

function printExecutionSummary(printer: CliPrinter, result: ExecutionResult): void {
  const parts = [`planned ${result.planned}`, `applied ${result.applied}`, `failed ${result.failed}`]
  if (result.satisfied)
    parts.push(`already satisfied ${result.satisfied}`)
  if (result.needsConfirmation)
    parts.push(`needs confirmation ${result.needsConfirmation}`)
  if (result.needsReview)
    parts.push(`needs review ${result.needsReview}`)
  if (result.remoteAppliedLocalPending)
    parts.push(`local writeback pending ${result.remoteAppliedLocalPending}`)
  const summary = `Execution summary: ${parts.join(', ')}.`
  if (result.failed > 0 || result.needsConfirmation || result.needsReview || result.remoteAppliedLocalPending) {
    printer.warn(summary)
    return
  }
  printer.success(summary)
}

function hasUnresolvedOutcome(result: ExecutionResult): boolean {
  return result.failed > 0
    || Boolean(result.needsConfirmation)
    || Boolean(result.needsReview)
    || Boolean(result.remoteAppliedLocalPending)
}
