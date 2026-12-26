import type { ExecutionResult, GhfsResolvedConfig, IssueKind } from '../types'
import type { RepositoryProvider } from '../types/provider'
import type { OperationBaseline, PendingOp } from './types'
import process from 'node:process'
import { Diagnostic } from 'nostics'
import { dirname } from 'pathe'
import { baselineForOpAfterOwnWrite } from '../core/operation-baseline'
import { preflightOperation } from '../core/operation-preflight'
import { withProjectWriter } from '../core/project-writer'
import { diagnostics } from '../logger'
import { createRepositoryProvider } from '../providers/factory'
import { journalOperationKey, reconcileExecutionJournal, recordOperationStatus } from './journal'
import { ensureExecuteArtifacts } from './schema'
import { loadExecuteSources } from './sources'
import { isRepoLabelOp } from './types'

export interface ExecuteConflictPrompt {
  message: string
  changes: string[]
}

export type ExecuteConflictDecision = 'discard' | 'continue' | 'keep'

export interface ExecutePrompts {
  selectOperations: (ops: PendingOp[]) => Promise<number[] | undefined>
  confirmApply: (count: number) => Promise<boolean | undefined>
  resolveConflict?: (op: PendingOp, conflict: ExecuteConflictPrompt) => Promise<ExecuteConflictDecision | undefined>
}

export interface ExecuteOptions {
  config: GhfsResolvedConfig
  repo: string
  token: string
  provider?: RepositoryProvider
  executeFilePath: string
  apply: boolean
  selectedIndexes?: number[]
  nonInteractive: boolean
  continueOnError: boolean
  confirmConflict?: (op: PendingOp, conflict: ExecuteConflictPrompt) => Promise<ExecuteConflictDecision> | ExecuteConflictDecision
  onPlan?: (ops: PendingOp[]) => void
  onWarning?: (warning: string) => void
  reporter?: ExecuteReporter
  prompts?: ExecutePrompts
}

export interface ExecuteReporterStartEvent {
  repo: string
  mode: 'report' | 'apply'
  planned: number
}

export interface ExecuteReporterProgressEvent {
  repo: string
  mode: 'apply'
  planned: number
  completed: number
  applied: number
  failed: number
  detail: ExecutionResult['details'][number]
}

export interface ExecuteReporterCompleteEvent {
  result: ExecutionResult
}

export interface ExecuteReporterErrorEvent {
  error: unknown
}

export interface ExecuteReporter {
  onStart?: (event: ExecuteReporterStartEvent) => void
  onProgress?: (event: ExecuteReporterProgressEvent) => void
  onComplete?: (event: ExecuteReporterCompleteEvent) => void
  onError?: (event: ExecuteReporterErrorEvent) => void
}

export function createCancelledError(): Diagnostic {
  return diagnostics.GHFS0102()
}

export function isExecuteCancelledError(error: unknown): error is Diagnostic {
  return error instanceof Diagnostic && error.name === 'GHFS0102'
}

export async function executePendingChanges(options: ExecuteOptions): Promise<ExecutionResult> {
  return withProjectWriter(dirname(options.executeFilePath), () => executePendingChangesUnlocked(options))
}

async function executePendingChangesUnlocked(options: ExecuteOptions): Promise<ExecutionResult> {
  try {
    await ensureExecuteArtifacts(options.executeFilePath)
    const sources = await loadExecuteSources(options.executeFilePath)
    const allOps = sources.ops
    for (const warning of sources.warnings)
      options.onWarning?.(warning)

    if (allOps.length === 0) {
      return {
        runId: createRunId(),
        createdAt: new Date().toISOString(),
        mode: 'report',
        repo: options.repo,
        planned: 0,
        applied: 0,
        failed: 0,
        details: [],
      }
    }

    const interactive = process.stdin.isTTY && !options.nonInteractive
    if (interactive && !options.prompts)
      throw diagnostics.GHFS0100()

    const selected = Array.isArray(options.selectedIndexes)
      ? selectOperationsByIndexes(allOps, options.selectedIndexes)
      : interactive
        ? await selectOperations(allOps, options.prompts!)
        : allOps.map((op, index) => ({ op, index }))

    const runId = createRunId()
    const createdAt = new Date().toISOString()
    const mode = options.apply ? 'apply' : 'report'

    options.reporter?.onStart?.({
      repo: options.repo,
      mode,
      planned: selected.length,
    })

    if (selected.length === 0) {
      const result: ExecutionResult = {
        runId,
        createdAt,
        mode,
        repo: options.repo,
        planned: 0,
        applied: 0,
        failed: 0,
        details: [],
      }
      options.reporter?.onComplete?.({ result })
      return result
    }

    options.onPlan?.(selected.map(item => item.op))

    if (!options.apply) {
      const result: ExecutionResult = {
        runId,
        createdAt,
        mode: 'report',
        repo: options.repo,
        planned: selected.length,
        applied: 0,
        failed: 0,
        details: selected.map(({ op, index }) => ({
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'planned',
          message: describeOp(op),
        })),
      }
      options.reporter?.onComplete?.({ result })
      return result
    }

    if (interactive) {
      const confirmed = await confirmApply(selected.length, options.prompts!)
      if (!confirmed)
        throw createCancelledError()
    }

    const provider = options.provider ?? createRepositoryProvider({
      token: options.token,
      repo: options.repo,
    })

    const storageDirAbsolute = dirname(options.executeFilePath)
    const recovery = await reconcileExecutionJournal(storageDirAbsolute, provider)

    const details: ExecutionResult['details'] = []
    const settledIndexes = new Set<number>()
    const blockedScopes = new Set<string>()
    const runtimeBaselines = new Map<number, OperationBaseline>()
    let applied = 0
    let failed = 0
    let needsConfirmation = 0
    let needsReview = 0
    let remoteAppliedLocalPending = 0

    for (const [position, item] of selected.entries()) {
      const { op, index } = item
      const scope = operationScopeKey(op)
      if (blockedScopes.has(scope)) {
        const detail: ExecutionResult['details'][number] = {
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'skipped',
          message: 'Skipped after an earlier failure on the same target',
        }
        details.push(detail)
        options.reporter?.onProgress?.({
          repo: options.repo,
          mode: 'apply',
          planned: selected.length,
          completed: details.length,
          applied,
          failed,
          detail,
        })
        continue
      }

      const sourceConflict = sources.conflicts?.get(index)
      if (sourceConflict) {
        needsConfirmation += 1
        blockedScopes.add(scope)
        const detail: ExecutionResult['details'][number] = {
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'needs-confirmation',
          message: sourceConflict,
        }
        details.push(detail)
        options.reporter?.onProgress?.({
          repo: options.repo,
          mode: 'apply',
          planned: selected.length,
          completed: details.length,
          applied,
          failed,
          detail,
        })
        if (!options.continueOnError)
          break
        continue
      }

      const journalKey = journalOperationKey(op)
      {
        const reviewMessage = recovery.needsReview.get(journalKey)
        if (reviewMessage) {
          needsReview += 1
          blockedScopes.add(scope)
          const detail: ExecutionResult['details'][number] = {
            op: index + 1,
            action: op.action,
            ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
            status: 'needs-review',
            message: reviewMessage,
          }
          details.push(detail)
          options.reporter?.onProgress?.({
            repo: options.repo,
            mode: 'apply',
            planned: selected.length,
            completed: details.length,
            applied,
            failed,
            detail,
          })
          if (!options.continueOnError)
            break
          continue
        }
        if (recovery.appliedKeys.has(journalKey)) {
          settledIndexes.add(index)
          await persistRemainingOps(sources.writeRemaining, allOps, settledIndexes)
          await recordOperationStatus(storageDirAbsolute, op, 'applied', { runId })
          const detail: ExecutionResult['details'][number] = {
            op: index + 1,
            action: op.action,
            ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
            status: 'applied',
            message: `Recovered operation already applied remotely: ${describeOp(op)}`,
          }
          details.push(detail)
          applied += 1
          options.reporter?.onProgress?.({
            repo: options.repo,
            mode: 'apply',
            planned: selected.length,
            completed: details.length,
            applied,
            failed,
            detail,
          })
          continue
        }
      }

      const effectiveOp = applyRuntimeBaseline(op, runtimeBaselines)
      let preflight: Awaited<ReturnType<typeof preflightOperation>>
      try {
        preflight = await preflightOperation(provider, effectiveOp)
      }
      catch (error) {
        failed += 1
        blockedScopes.add(scope)
        const message = (error as Error).message
        await recordOperationStatus(storageDirAbsolute, effectiveOp, 'failed', { runId, message })
        const detail: ExecutionResult['details'][number] = {
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'failed',
          message,
        }
        details.push(detail)
        options.reporter?.onProgress?.({
          repo: options.repo,
          mode: 'apply',
          planned: selected.length,
          completed: details.length,
          applied,
          failed,
          detail,
        })
        if (!options.continueOnError)
          break
        continue
      }
      if (preflight.status === 'needs-confirmation') {
        const decision = options.confirmConflict
          ? await options.confirmConflict(op, preflight)
          : 'keep'
        if (decision === 'discard') {
          settledIndexes.add(index)
          await persistRemainingOps(sources.writeRemaining, allOps, settledIndexes)
          const detail: ExecutionResult['details'][number] = {
            op: index + 1,
            action: op.action,
            ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
            status: 'skipped',
            message: `Discarded: ${preflight.message}`,
          }
          details.push(detail)
          options.reporter?.onProgress?.({
            repo: options.repo,
            mode: 'apply',
            planned: selected.length,
            completed: details.length,
            applied,
            failed,
            detail,
          })
          continue
        }
        if (decision !== 'continue') {
          needsConfirmation += 1
          blockedScopes.add(scope)
          await recordOperationStatus(storageDirAbsolute, effectiveOp, 'needs-confirmation', { runId, message: preflight.message })
          const detail: ExecutionResult['details'][number] = {
            op: index + 1,
            action: op.action,
            ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
            status: 'needs-confirmation',
            message: preflight.message,
          }
          details.push(detail)
          options.reporter?.onProgress?.({
            repo: options.repo,
            mode: 'apply',
            planned: selected.length,
            completed: details.length,
            applied,
            failed,
            detail,
          })
          if (!options.continueOnError)
            break
          continue
        }
      }

      await recordOperationStatus(storageDirAbsolute, effectiveOp, 'applying', { runId })
      let target: IssueKind | undefined
      try {
        target = await applyOperation(provider, effectiveOp)
      }
      catch (error) {
        failed += 1
        blockedScopes.add(scope)
        const message = (error as Error).message
        const journalStatus = error instanceof Diagnostic && error.name === 'GHFS0101' ? 'conflict' : 'failed'
        await recordOperationStatus(storageDirAbsolute, effectiveOp, journalStatus, { runId, message })
        const detail: ExecutionResult['details'][number] = {
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'failed',
          message,
        }
        details.push(detail)
        options.reporter?.onProgress?.({
          repo: options.repo,
          mode: 'apply',
          planned: selected.length,
          completed: details.length,
          applied,
          failed,
          detail,
        })
        if (!options.continueOnError)
          break
        continue
      }

      await recordOperationStatus(storageDirAbsolute, effectiveOp, 'remote-applied-local-pending', { runId })
      settledIndexes.add(index)
      try {
        await persistRemainingOps(sources.writeRemaining, allOps, settledIndexes)
      }
      catch (localError) {
        remoteAppliedLocalPending += 1
        blockedScopes.add(scope)
        const detail: ExecutionResult['details'][number] = {
          op: index + 1,
          action: op.action,
          ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
          status: 'remote-applied-local-pending',
          message: (localError as Error).message,
        }
        details.push(detail)
        options.reporter?.onProgress?.({
          repo: options.repo,
          mode: 'apply',
          planned: selected.length,
          completed: details.length,
          applied,
          failed,
          detail,
        })
        if (!options.continueOnError)
          break
        continue
      }
      await recordOperationStatus(storageDirAbsolute, effectiveOp, 'applied', { runId })

      const detail: ExecutionResult['details'][number] = {
        op: index + 1,
        action: op.action,
        ...(isRepoLabelOp(op) ? { label: affectedLabelName(op) } : { number: op.number }),
        target,
        status: 'applied',
        message: describeOp(op),
      }
      details.push(detail)
      applied += 1
      options.reporter?.onProgress?.({
        repo: options.repo,
        mode: 'apply',
        planned: selected.length,
        completed: details.length,
        applied,
        failed,
        detail,
      })

      const needsLaterBaseline = !isRepoLabelOp(op) && 'baseline' in effectiveOp && effectiveOp.baseline
        && selected.slice(position + 1).some(entry => !isRepoLabelOp(entry.op) && entry.op.number === op.number && 'baseline' in entry.op && entry.op.baseline)
      if (needsLaterBaseline) {
        try {
          const snapshot = await provider.fetchItemSnapshot(op.number)
          const refreshed = baselineForOpAfterOwnWrite(effectiveOp, snapshot)
          if (refreshed)
            runtimeBaselines.set(op.number, refreshed)
        }
        catch {
          // Baseline refresh is best-effort; the operation already applied successfully.
        }
      }
    }

    const result: ExecutionResult = {
      runId,
      createdAt,
      mode: 'apply',
      repo: options.repo,
      planned: selected.length,
      applied,
      failed,
      ...(needsConfirmation ? { needsConfirmation } : {}),
      ...(needsReview ? { needsReview } : {}),
      ...(remoteAppliedLocalPending ? { remoteAppliedLocalPending } : {}),
      details,
    }

    options.reporter?.onComplete?.({ result })
    return result
  }
  catch (error) {
    options.reporter?.onError?.({ error })
    throw error
  }
}

function applyRuntimeBaseline(op: PendingOp, baselines: Map<number, OperationBaseline>): PendingOp {
  if (isRepoLabelOp(op))
    return op
  const runtime = baselines.get(op.number)
  if (!runtime)
    return op
  return { ...op, baseline: runtime }
}

function operationScopeKey(op: PendingOp): string {
  if (isRepoLabelOp(op))
    return `repo-label:${op.name}`
  const prefix = `#${op.number}`
  switch (op.action) {
    case 'set-title':
      return `${prefix}:title`
    case 'set-body':
      return `${prefix}:body`
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      return `${prefix}:labels`
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      return `${prefix}:assignees`
    case 'request-reviewers':
    case 'remove-reviewers':
      return `${prefix}:reviewers`
    case 'set-milestone':
    case 'clear-milestone':
      return `${prefix}:milestone`
    case 'add-comment':
    case 'close-with-comment':
      return `${prefix}:comments`
    case 'add-reaction':
    case 'remove-reaction':
      return `${prefix}:reaction`
    case 'approve':
    case 'request-changes':
    case 'review-comment':
      return `${prefix}:review`
    case 'reply-review-comment':
      return `${prefix}:review-thread:${op.commentId}`
    case 'merge':
    case 'enqueue-merge':
      return `${prefix}:merge`
    default:
      return `${prefix}:state`
  }
}

/** Label name an op affects after it runs; renames report the new name so post-run sync matches items. */
function affectedLabelName(op: PendingOp): string {
  if (op.action === 'update-label' && op.newName !== undefined)
    return op.newName
  if (isRepoLabelOp(op))
    return op.name
  throw new Error('Expected a repo-level label op')
}

async function persistRemainingOps(writeRemaining: (remainingIndexes: Set<number>) => Promise<void>, allOps: PendingOp[], appliedIndexes: Set<number>): Promise<void> {
  const remainingIndexes = new Set<number>()
  for (const [index] of allOps.entries()) {
    if (!appliedIndexes.has(index))
      remainingIndexes.add(index)
  }
  await writeRemaining(remainingIndexes)
}

async function applyOperation(provider: RepositoryProvider, op: PendingOp): Promise<IssueKind | undefined> {
  if (isRepoLabelOp(op)) {
    switch (op.action) {
      case 'create-label':
        await provider.actionCreateLabel({
          name: op.name,
          color: op.color,
          ...(op.description !== undefined ? { description: op.description } : {}),
        })
        break
      case 'update-label':
        await provider.actionUpdateLabel({
          name: op.name,
          ...(op.newName !== undefined ? { newName: op.newName } : {}),
          ...(op.color !== undefined ? { color: op.color } : {}),
          ...(op.description !== undefined ? { description: op.description } : {}),
        })
        break
      case 'delete-label':
        await provider.actionDeleteLabel(op.name)
        break
    }
    return undefined
  }

  const item = await provider.fetchItemSnapshot(op.number)
  const isPull = item.kind === 'pull'

  if (op.ifUnchangedSince && !op.baseline) {
    const remoteUpdatedAt = item.updatedAt
    if (remoteUpdatedAt && new Date(remoteUpdatedAt).getTime() > new Date(op.ifUnchangedSince).getTime())
      throw diagnostics.GHFS0101({ remoteUpdatedAt })
  }

  switch (op.action) {
    case 'close':
      await provider.actionClose(op.number)
      break

    case 'reopen':
      await provider.actionReopen(op.number)
      break

    case 'set-title':
      await provider.actionSetTitle(op.number, op.title)
      break

    case 'set-body':
      await provider.actionSetBody(op.number, op.body)
      break

    case 'add-comment':
      await provider.actionAddComment(op.number, op.body)
      break

    case 'close-with-comment':
      await provider.actionAddComment(op.number, op.body)
      await provider.actionClose(op.number)
      break

    case 'add-labels':
      await provider.actionAddLabels(op.number, op.labels)
      break

    case 'remove-labels':
      await provider.actionRemoveLabels(op.number, op.labels)
      break

    case 'set-labels':
      await provider.actionSetLabels(op.number, op.labels)
      break

    case 'add-assignees':
      await provider.actionAddAssignees(op.number, op.assignees)
      break

    case 'remove-assignees':
      await provider.actionRemoveAssignees(op.number, op.assignees)
      break

    case 'set-assignees':
      await provider.actionSetAssignees(op.number, op.assignees)
      break

    case 'set-milestone':
      await provider.actionSetMilestone(op.number, op.milestone)
      break

    case 'clear-milestone':
      await provider.actionClearMilestone(op.number)
      break

    case 'lock':
      await provider.actionLock(op.number, op.reason)
      break

    case 'unlock':
      await provider.actionUnlock(op.number)
      break

    case 'request-reviewers':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionRequestReviewers(op.number, op.reviewers)
      break

    case 'remove-reviewers':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionRemoveReviewers(op.number, op.reviewers)
      break

    case 'mark-ready-for-review':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionMarkReadyForReview(op.number)
      break

    case 'convert-to-draft':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionConvertToDraft(op.number)
      break

    case 'approve':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionApprove(op.number, op.body)
      break

    case 'request-changes':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionRequestChanges(op.number, op.body ?? '')
      break

    case 'review-comment':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionReviewComment(op.number, op.body ?? '')
      break

    case 'reply-review-comment':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionReplyReviewComment(op.number, op.commentId, op.body)
      break

    case 'merge':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionMerge(op.number, {
        method: op.method,
        commitTitle: op.commitTitle,
        commitMessage: op.commitMessage,
      })
      break

    case 'enqueue-merge':
      ensurePullAction(op.action, op.number, isPull)
      await provider.actionEnqueueMerge(op.number)
      break

    case 'add-reaction':
      await provider.actionAddReaction(op.number, op.reaction, op.target ?? { kind: 'item' })
      break

    case 'remove-reaction':
      await provider.actionRemoveReaction(op.number, op.reaction, op.target ?? { kind: 'item' })
      break

    default:
      throw diagnostics.GHFS0103({ action: String((op as { action: string }).action) })
  }

  return item.kind
}

function createRunId(): string {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  const random = Math.random().toString(36).slice(2, 7)
  return `run_${timestamp}_${random}`
}

async function selectOperations(
  ops: PendingOp[],
  prompts: ExecutePrompts,
): Promise<Array<{ op: PendingOp, index: number }>> {
  const selectedIndexes = await prompts.selectOperations(ops)
  if (!selectedIndexes)
    throw createCancelledError()

  const selectedIndexesSet = new Set(selectedIndexes)
  return ops
    .map((op, index) => ({ op, index }))
    .filter(item => selectedIndexesSet.has(item.index))
}

async function confirmApply(count: number, prompts: ExecutePrompts): Promise<boolean> {
  const result = await prompts.confirmApply(count)
  if (result == null)
    return false
  return result
}

function selectOperationsByIndexes(
  ops: PendingOp[],
  selectedIndexes: number[],
): Array<{ op: PendingOp, index: number }> {
  const selectedSet = new Set<number>()
  for (const index of selectedIndexes) {
    if (Number.isInteger(index) && index >= 0 && index < ops.length)
      selectedSet.add(index)
  }

  return ops
    .map((op, index) => ({ op, index }))
    .filter(item => selectedSet.has(item.index))
}

function ensurePullAction(action: PendingOp['action'], number: number, isPull: boolean): void {
  if (!isPull)
    throw diagnostics.GHFS0104({ action, issue: `#${number}` })
}

function describeOp(op: PendingOp): string {
  if (isRepoLabelOp(op))
    return `${op.action} ${op.name}`
  return describeExecutionAction(op.action, op.number)
}

function describeExecutionAction(action: string, number: number): string {
  return `${action} #${number}`
}
