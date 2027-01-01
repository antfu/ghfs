import type { LiveEvaluationOutcome } from '../core/queue-plan'
import type { OperationSnapshot, OperationStep, OperationStepStatus } from '../core/queue-state'
import type { DetectedSourceConflictGroup, SourceConflictChoice } from '../core/source-conflicts'
import type { ExecutionResult, GhfsResolvedConfig, IssueKind } from '../types'
import type { ProviderItemSnapshot, RepositoryProvider } from '../types/provider'
import type { PendingCommentOp, PendingItemOp, PendingOp } from './types'
import process from 'node:process'
import { Diagnostic } from 'nostics'
import { dirname } from 'pathe'
import { restoreMirrorMarkdownForOp } from '../core/mirror-extractions'
import { operationSignature } from '../core/operations'
import { withProjectWriter } from '../core/project-writer'
import { LiveEvaluator } from '../core/queue-plan'
import {
  loadOperationSnapshots,
  mutateQueueState,
  observeQueueSnapshots,
  refreshOperationSnapshot,
  removeOperationRecord,
} from '../core/queue-state'
import { diagnostics } from '../logger'
import { createRepositoryProvider } from '../providers/factory'
import { applySourceConflictChoice } from '../server/queue-writer'
import { journalOperationKey, loadOperationJournalEntry, reconcileExecutionJournal, recordOperationStatus, updateOperationSteps } from './journal'
import { ensureExecuteArtifacts } from './schema'
import { loadExecuteSources } from './sources'
import { isRepoLabelOp } from './types'

export interface ExecuteConflictPrompt {
  kind: 'needs-confirmation' | 'hard-failure' | 'untracked'
  message: string
  changes: string[]
}

export type ExecuteConflictDecision = 'discard' | 'continue' | 'keep' | 'skip'

export interface ExecutePrompts {
  selectOperations: (ops: PendingOp[]) => Promise<number[] | undefined>
  confirmApply: (count: number) => Promise<boolean | undefined>
  resolveConflict?: (op: PendingOp, conflict: ExecuteConflictPrompt) => Promise<ExecuteConflictDecision | undefined>
  resolveSourceConflict?: (group: DetectedSourceConflictGroup) => Promise<SourceConflictChoice | undefined>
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
  confirmConflict?: (op: PendingOp, conflict: ExecuteConflictPrompt) => Promise<ExecuteConflictDecision> | ExecuteConflictDecision
  /** Pre-decided per-operation outcomes keyed by operation signature (UI confirm panel). */
  conflictDecisions?: Record<string, ExecuteConflictDecision>
  resolveSourceConflict?: (group: DetectedSourceConflictGroup) => Promise<SourceConflictChoice | undefined> | SourceConflictChoice | undefined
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
    const storageDirAbsolute = dirname(options.executeFilePath)
    try {
      await observeQueueSnapshots({ storageDirAbsolute, executeFilePath: options.executeFilePath })
    }
    catch {
      // Observation is best-effort; execution can proceed with stored snapshots.
    }
    let sources = await loadExecuteSources(options.executeFilePath)
    let allOps = sources.ops
    for (const warning of sources.warnings)
      options.onWarning?.(warning)

    if (options.apply && options.resolveSourceConflict) {
      const keptGroups = new Set<string>()
      while (true) {
        const group = sources.conflictGroups?.find(item => !keptGroups.has(item.id))
        if (!group)
          break
        const choice = await options.resolveSourceConflict(group)
        if (!choice || choice.type === 'keep') {
          keptGroups.add(group.id)
          continue
        }
        const removals = await applySourceConflictChoice({
          storageDirAbsolute,
          executeFilePath: options.executeFilePath,
        }, group, choice)
        if (removals.length === 0)
          keptGroups.add(group.id)
        await observeQueueSnapshots({ storageDirAbsolute, executeFilePath: options.executeFilePath })
        sources = await loadExecuteSources(options.executeFilePath)
        allOps = sources.ops
        for (const warning of sources.warnings)
          options.onWarning?.(warning)
      }
    }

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

    const recovery = await reconcileExecutionJournal(storageDirAbsolute, provider)
    const storedSnapshots = await loadOperationSnapshots(storageDirAbsolute)

    const details: ExecutionResult['details'] = []
    const settledIndexes = new Set<number>()
    const blockedScopes = new Set<string>()
    const runtimeSnapshots = new Map<string, OperationSnapshot>()
    const evaluator = new LiveEvaluator(provider, storedSnapshots)

    let applied = 0
    let satisfied = 0
    let failed = 0
    let needsConfirmation = 0
    let needsReview = 0
    let remoteAppliedLocalPending = 0

    const makeDetail = (
      index: number,
      op: PendingOp,
      status: ExecutionResult['details'][number]['status'],
      message: string,
      target?: IssueKind,
    ): ExecutionResult['details'][number] => ({
      op: index + 1,
      action: op.action,
      ...(isRepoLabelOp(op)
        ? {
            label: affectedLabelName(op),
            ...(op.action === 'update-label' && op.newName !== undefined ? { previousLabel: op.name } : {}),
          }
        : { number: op.number }),
      ...(target ? { target } : {}),
      status,
      message,
    })

    const emitProgress = (detail: ExecutionResult['details'][number]): void => {
      options.reporter?.onProgress?.({
        repo: options.repo,
        mode: 'apply',
        planned: selected.length,
        completed: details.length,
        applied,
        failed,
        detail,
      })
    }

    const discardOperation = async (index: number, op: PendingOp): Promise<void> => {
      const nextSettled = new Set(settledIndexes)
      nextSettled.add(index)
      await persistRemainingOps(sources.writeRemaining, allOps, nextSettled)
      settledIndexes.add(index)
      if (sources.originSources?.[index]?.includes('mirror')) {
        try {
          await restoreMirrorMarkdownForOp({ storageDirAbsolute, op })
        }
        catch {
          // Best-effort restore; the op is discarded either way.
        }
      }
      await removeOperationRecord(storageDirAbsolute, op)
    }

    for (const [position, item] of selected.entries()) {
      const { op, index } = item
      const scope = operationScopeKey(op)
      if (blockedScopes.has(scope)) {
        const detail = makeDetail(index, op, 'skipped', 'Skipped after an earlier failure on the same target')
        details.push(detail)
        emitProgress(detail)
        continue
      }

      const sourceConflict = sources.conflictByEntry?.get(index)
      if (sourceConflict) {
        needsConfirmation += 1
        const detail = makeDetail(index, op, 'needs-confirmation', sourceConflict.message)
        details.push(detail)
        emitProgress(detail)
        continue
      }

      const journalKey = journalOperationKey(op)
      {
        const reviewMessage = recovery.needsReview.get(journalKey)
        if (reviewMessage) {
          needsReview += 1
          blockedScopes.add(scope)
          const detail = makeDetail(index, op, 'needs-review', reviewMessage)
          details.push(detail)
          emitProgress(detail)
          continue
        }
        if (recovery.appliedKeys.has(journalKey)) {
          const nextSettled = new Set(settledIndexes)
          nextSettled.add(index)
          try {
            await persistRemainingOps(sources.writeRemaining, allOps, nextSettled)
            settledIndexes.add(index)
          }
          catch (localError) {
            remoteAppliedLocalPending += 1
            blockedScopes.add(scope)
            const detail = makeDetail(index, op, 'remote-applied-local-pending', (localError as Error).message)
            details.push(detail)
            emitProgress(detail)
            continue
          }
          await removeOperationRecord(storageDirAbsolute, op)
          const detail = makeDetail(index, op, 'applied', `Recovered operation already applied remotely: ${describeOp(op)}`)
          details.push(detail)
          applied += 1
          emitProgress(detail)
          continue
        }
      }

      const signature = operationSignature(op)
      const decided = options.conflictDecisions?.[signature]

      if (decided === 'discard') {
        await discardOperation(index, op)
        const detail = makeDetail(index, op, 'skipped', 'Discarded by user')
        details.push(detail)
        emitProgress(detail)
        continue
      }

      if (decided === 'skip') {
        const detail = makeDetail(index, op, 'skipped', 'Skipped by user')
        details.push(detail)
        emitProgress(detail)
        continue
      }

      const snapshot = runtimeSnapshots.get(signature) ?? storedSnapshots[signature]
      let outcome: LiveEvaluationOutcome
      try {
        outcome = await evaluator.evaluate(op, snapshot)
      }
      catch (error) {
        failed += 1
        blockedScopes.add(scope)
        const message = (error as Error).message
        await recordOperationStatus(storageDirAbsolute, op, 'failed', { runId, message })
        const detail = makeDetail(index, op, 'failed', message)
        details.push(detail)
        emitProgress(detail)
        continue
      }

      const { evaluation } = outcome

      if (decided === 'keep') {
        if (outcome.freshSnapshot)
          await refreshOperationSnapshot(storageDirAbsolute, op, outcome.freshSnapshot)
        const detail = makeDetail(index, op, 'skipped', 'Kept current remote state (snapshot updated)')
        details.push(detail)
        emitProgress(detail)
        continue
      }

      if (evaluation.status === 'satisfied') {
        const nextSettled = new Set(settledIndexes)
        nextSettled.add(index)
        try {
          await persistRemainingOps(sources.writeRemaining, allOps, nextSettled)
          settledIndexes.add(index)
          await removeOperationRecord(storageDirAbsolute, op)
        }
        catch {
          // Leave the op queued; the next run will recognize it as satisfied again.
        }
        const detail = makeDetail(index, op, 'satisfied', evaluation.message || `Already satisfied: ${describeOp(op)}`)
        details.push(detail)
        satisfied += 1
        emitProgress(detail)
        continue
      }

      if (evaluation.status === 'needs-confirmation' || evaluation.status === 'hard-failure' || evaluation.status === 'untracked') {
        const decision = decided ?? (options.confirmConflict
          ? await options.confirmConflict(op, {
              kind: evaluation.status,
              message: evaluation.message,
              changes: evaluation.changes ?? [],
            })
          : 'skip')

        if (decision === 'discard') {
          await discardOperation(index, op)
          const detail = makeDetail(index, op, 'skipped', `Discarded: ${evaluation.message}`)
          details.push(detail)
          emitProgress(detail)
          continue
        }

        if (decision === 'keep') {
          if (outcome.freshSnapshot)
            await refreshOperationSnapshot(storageDirAbsolute, op, outcome.freshSnapshot)
          const detail = makeDetail(index, op, 'skipped', 'Kept current remote state (snapshot updated)')
          details.push(detail)
          emitProgress(detail)
          continue
        }

        if (decision !== 'continue') {
          needsConfirmation += 1
          blockedScopes.add(scope)
          await recordOperationStatus(storageDirAbsolute, op, 'needs-confirmation', { runId, message: evaluation.message })
          const detail = makeDetail(index, op, 'needs-confirmation', evaluation.message)
          details.push(detail)
          emitProgress(detail)
          continue
        }

        // continue: accept the current remote state (re-anchor) and apply in this run.
        if (outcome.freshSnapshot)
          await refreshOperationSnapshot(storageDirAbsolute, op, outcome.freshSnapshot)
      }

      let targetSnapshot = outcome.targetSnapshot
      if (!isRepoLabelOp(op) && !targetSnapshot) {
        try {
          targetSnapshot = await provider.fetchItemSnapshot(op.number)
        }
        catch (error) {
          failed += 1
          blockedScopes.add(scope)
          const message = (error as Error).message
          await recordOperationStatus(storageDirAbsolute, op, 'failed', { runId, message })
          const detail = makeDetail(index, op, 'failed', message)
          details.push(detail)
          emitProgress(detail)
          continue
        }
      }

      let labelRefresh: LabelRefreshContext | undefined
      if (isRepoLabelOp(op)) {
        const mutation = labelSnapshotMutation(op)
        if (mutation) {
          const affectedNumbers = collectAffectedLabelItemNumbers(allOps, mutation, storedSnapshots, runtimeSnapshots)
          const beforeByNumber = new Map<number, ProviderItemSnapshot>()
          for (const number of affectedNumbers) {
            const cached = evaluator.itemCache.get(number)
            if (cached?.ok) {
              beforeByNumber.set(number, cached.snapshot)
              continue
            }
            try {
              beforeByNumber.set(number, await provider.fetchItemSnapshot(number))
            }
            catch {
              // Best-effort pre-label read; the label mutation still proceeds.
            }
          }
          labelRefresh = { mutation, affectedNumbers, beforeByNumber }
        }
      }

      const previousEntry = await loadOperationJournalEntry(storageDirAbsolute, op)
      const steps = initialStepsForOp(op).map(step => previousEntry?.steps?.find(previous => previous.kind === step.kind) ?? step)
      await recordOperationStatus(storageDirAbsolute, op, 'applying', {
        runId,
        ...(steps.length ? { steps } : {}),
      })
      let target: IssueKind | undefined
      const beforeSnapshot = targetSnapshot
      try {
        if (op.action === 'close-with-comment')
          target = await applyCloseWithCommentSteps(provider, op, steps, storageDirAbsolute, runId, targetSnapshot)
        else
          target = await applyOperation(provider, op, targetSnapshot?.kind)
      }
      catch (error) {
        const message = (error as Error).message
        blockedScopes.add(scope)
        if (classifyApplyFailure(op, error) === 'needs-review') {
          needsReview += 1
          await recordOperationStatus(storageDirAbsolute, op, 'needs-review', { runId, message })
          const detail = makeDetail(index, op, 'needs-review', message)
          details.push(detail)
          emitProgress(detail)
          continue
        }
        failed += 1
        await recordOperationStatus(storageDirAbsolute, op, 'failed', { runId, message })
        const detail = makeDetail(index, op, 'failed', message)
        details.push(detail)
        emitProgress(detail)
        continue
      }

      await recordOperationStatus(storageDirAbsolute, op, 'remote-applied-local-pending', { runId })

      if (isRepoLabelOp(op)) {
        evaluator.invalidateRepoLabels()
        if (labelRefresh) {
          evaluator.invalidateItems()
          const updatedAtByNumber = new Map<number, LabelUpdatedAtChange>()
          for (const number of labelRefresh.affectedNumbers) {
            const afterSnapshot = await evaluator.refreshItem(number)
            if (!afterSnapshot)
              continue
            const before = labelRefresh.beforeByNumber.get(number)
            if (before)
              updatedAtByNumber.set(number, { before: before.updatedAt ?? undefined, after: afterSnapshot.updatedAt ?? undefined })
          }
          for (const laterEntry of selected.slice(position + 1)) {
            const later = laterEntry.op
            if (isRepoLabelOp(later))
              continue
            const laterSignature = operationSignature(later)
            const base = runtimeSnapshots.get(laterSignature) ?? storedSnapshots[laterSignature]
            if (!base)
              continue
            const updated = applyLabelSnapshotRefresh(base, labelRefresh.mutation, updatedAtByNumber.get(later.number))
            if (updated !== base)
              runtimeSnapshots.set(laterSignature, updated)
          }
          try {
            await persistLabelSnapshotRefresh(storageDirAbsolute, allOps, labelRefresh.mutation, updatedAtByNumber, storedSnapshots)
          }
          catch {
            // Snapshot refresh is best-effort; the operation already applied successfully.
          }
        }
      }
      else if (beforeSnapshot) {
        try {
          const afterSnapshot = await evaluator.refreshItem(op.number)
          if (afterSnapshot) {
            await persistOwnWriteSnapshots(storageDirAbsolute, allOps, op, beforeSnapshot, afterSnapshot, storedSnapshots)
            for (const laterEntry of selected.slice(position + 1)) {
              const later = laterEntry.op
              if (isRepoLabelOp(later))
                continue
              const laterSignature = operationSignature(later)
              const base = runtimeSnapshots.get(laterSignature) ?? storedSnapshots[laterSignature]
              if (!base)
                continue
              const updated = applyOwnWriteToSnapshot(base, later, op, beforeSnapshot, afterSnapshot)
              if (updated !== base)
                runtimeSnapshots.set(laterSignature, updated)
            }
          }
        }
        catch {
          // Snapshot refresh is best-effort; the operation already applied successfully.
        }
      }

      const nextSettled = new Set(settledIndexes)
      nextSettled.add(index)
      try {
        await persistRemainingOps(sources.writeRemaining, allOps, nextSettled)
        settledIndexes.add(index)
      }
      catch (localError) {
        remoteAppliedLocalPending += 1
        blockedScopes.add(scope)
        const detail = makeDetail(index, op, 'remote-applied-local-pending', (localError as Error).message)
        details.push(detail)
        emitProgress(detail)
        continue
      }
      await removeOperationRecord(storageDirAbsolute, op)

      const detail = makeDetail(index, op, 'applied', describeOp(op), target)
      details.push(detail)
      applied += 1
      emitProgress(detail)
    }

    const result: ExecutionResult = {
      runId,
      createdAt,
      mode: 'apply',
      repo: options.repo,
      planned: selected.length,
      applied,
      ...(satisfied ? { satisfied } : {}),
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

type SnapshotField = 'title' | 'state' | 'labels' | 'assignees' | 'milestone' | 'isDraft' | 'merged' | 'updatedAt'

const NON_IDEMPOTENT_ACTIONS = new Set<PendingOp['action']>([
  'add-comment',
  'close-with-comment',
  'approve',
  'request-changes',
  'review-comment',
  'reply-review-comment',
  'merge',
  'enqueue-merge',
  'add-reaction',
  'remove-reaction',
])

function errorStatusCode(error: unknown): number | undefined {
  const candidate = error as { status?: unknown, cause?: { status?: unknown } } | undefined
  if (typeof candidate?.status === 'number')
    return candidate.status
  if (typeof candidate?.cause?.status === 'number')
    return candidate.cause.status
  return undefined
}

function classifyApplyFailure(op: PendingOp, error: unknown): 'failed' | 'needs-review' {
  if (error instanceof Diagnostic)
    return 'failed'
  const status = errorStatusCode(error)
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429)
    return 'failed'
  return NON_IDEMPOTENT_ACTIONS.has(op.action) ? 'needs-review' : 'failed'
}

function initialStepsForOp(op: PendingOp): OperationStep[] {
  if (op.action === 'close-with-comment') {
    return [
      { kind: 'add-comment', status: 'pending' as OperationStepStatus },
      { kind: 'close', status: 'pending' as OperationStepStatus },
    ]
  }
  return []
}

async function applyCloseWithCommentSteps(
  provider: RepositoryProvider,
  op: PendingCommentOp,
  steps: OperationStep[],
  storageDirAbsolute: string,
  runId: string,
  targetSnapshot: ProviderItemSnapshot | undefined,
): Promise<IssueKind | undefined> {
  const now = () => new Date().toISOString()
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!
    if (step.status === 'applied' || step.status === 'skipped')
      continue
    steps[i] = { ...step, status: 'applying', updatedAt: now() }
    await updateOperationSteps(storageDirAbsolute, op, steps, { runId })
    try {
      if (step.kind === 'add-comment') {
        await provider.actionAddComment(op.number, op.body)
        steps[i] = {
          ...steps[i]!,
          status: 'applied',
          evidence: { ...(steps[i]!.evidence ?? {}), completedAt: now() },
          updatedAt: now(),
        }
      }
      else if (step.kind === 'close') {
        if (targetSnapshot?.state === 'closed') {
          steps[i] = { ...steps[i]!, status: 'skipped', message: 'already closed', updatedAt: now() }
        }
        else {
          await provider.actionClose(op.number)
          steps[i] = {
            ...steps[i]!,
            status: 'applied',
            evidence: { ...(steps[i]!.evidence ?? {}), completedAt: now() },
            updatedAt: now(),
          }
        }
      }
      await updateOperationSteps(storageDirAbsolute, op, steps, { runId })
    }
    catch (error) {
      steps[i] = { ...steps[i]!, status: 'failed', message: (error as Error).message, updatedAt: now() }
      await updateOperationSteps(storageDirAbsolute, op, steps, { runId })
      throw error
    }
  }
  return targetSnapshot?.kind
}

function ownWriteSnapshotFields(op: PendingOp): Set<SnapshotField> {
  const fields = new Set<SnapshotField>(['updatedAt'])
  if (isRepoLabelOp(op))
    return fields
  switch (op.action) {
    case 'set-title':
      fields.add('title')
      break
    case 'close':
    case 'close-with-comment':
    case 'reopen':
      fields.add('state')
      break
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      fields.add('labels')
      break
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      fields.add('assignees')
      break
    case 'set-milestone':
    case 'clear-milestone':
      fields.add('milestone')
      break
    case 'convert-to-draft':
    case 'mark-ready-for-review':
      fields.add('isDraft')
      break
    case 'merge':
      fields.add('merged')
      fields.add('state')
      break
    default:
      break
  }
  return fields
}

function readField(record: object, field: string): unknown {
  return (record as Record<string, unknown>)[field]
}

function writeField(record: object, field: string, value: unknown): void {
  (record as Record<string, unknown>)[field] = value
}

function snapshotFieldValuesEqual(field: SnapshotField, a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined)
    return a === b
  if (a === null || b === null)
    return a === b
  if (field === 'labels' || field === 'assignees') {
    if (!Array.isArray(a) || !Array.isArray(b))
      return a === b
    if (a.length !== b.length)
      return false
    const normalized = new Set((a as string[]).map(value => String(value).toLowerCase()))
    return (b as string[]).every(value => normalized.has(String(value).toLowerCase()))
  }
  return a === b
}

/**
 * Merge the effect of our own successful write into a later operation's
 * snapshot, touching only fields this write could change and only when that
 * field had no pre-existing drift (snapshot === pre-write remote).
 */
function applyOwnWriteToSnapshot(
  snapshot: OperationSnapshot,
  snapshotOp: PendingItemOp,
  appliedOp: PendingItemOp,
  before: ProviderItemSnapshot,
  after: ProviderItemSnapshot,
): OperationSnapshot {
  const fields = ownWriteSnapshotFields(appliedOp)
  let changed = false
  let item = snapshot.item
  if (item && snapshotOp.number === appliedOp.number) {
    item = { ...item }
    for (const field of fields) {
      const beforeValue = readField(before, field) ?? undefined
      const afterValue = readField(after, field) ?? undefined
      if (snapshotFieldValuesEqual(field, beforeValue, afterValue))
        continue
      const currentValue = readField(snapshot.item!, field)
      if (snapshotFieldValuesEqual(field, currentValue, beforeValue)) {
        writeField(item, field, afterValue)
        changed = true
      }
    }
  }

  let references = snapshot.references
  if (references?.some(reference => reference.number === appliedOp.number)) {
    const referenceFields: SnapshotField[] = ['state', 'merged', 'isDraft', 'updatedAt']
    references = references.map((reference) => {
      if (reference.number !== appliedOp.number)
        return reference
      const next = { ...reference }
      let referenceChanged = false
      for (const field of referenceFields) {
        if (!fields.has(field))
          continue
        const beforeValue = readField(before, field) ?? undefined
        const afterValue = readField(after, field) ?? undefined
        if (snapshotFieldValuesEqual(field, beforeValue, afterValue))
          continue
        const currentValue = readField(reference, field)
        if (snapshotFieldValuesEqual(field, currentValue, beforeValue)) {
          writeField(next, field, afterValue)
          referenceChanged = true
        }
      }
      if (referenceChanged) {
        changed = true
        return next
      }
      return reference
    })
  }

  if (!changed)
    return snapshot
  return {
    ...snapshot,
    ...(item ? { item } : {}),
    ...(references ? { references } : {}),
  }
}

interface LabelSnapshotMutation {
  from: string
  to?: string
}

function labelSnapshotMutation(op: PendingOp): LabelSnapshotMutation | undefined {
  if (op.action === 'update-label' && op.newName !== undefined && op.newName !== op.name)
    return { from: op.name, to: op.newName }
  if (op.action === 'delete-label')
    return { from: op.name }
  return undefined
}

/** Rewrite label names in a snapshot without touching unrelated fields or existing drift. */
function applyLabelMutationToSnapshot(snapshot: OperationSnapshot, mutation: LabelSnapshotMutation): OperationSnapshot {
  const labels = snapshot.item?.labels
  if (!labels?.length)
    return snapshot
  const from = mutation.from.toLowerCase()
  const target = mutation.to
  const targetNormalized = target?.toLowerCase()
  const seen = new Set<string>()
  const next: string[] = []
  let changed = false
  for (const label of labels) {
    const normalized = label.toLowerCase()
    if (normalized === from) {
      changed = true
      if (target === undefined)
        continue
      if (seen.has(targetNormalized!))
        continue
      seen.add(targetNormalized!)
      next.push(target)
      continue
    }
    if (seen.has(normalized)) {
      changed = true
      continue
    }
    seen.add(normalized)
    next.push(label)
  }
  if (!changed)
    return snapshot
  return {
    ...snapshot,
    item: {
      ...snapshot.item!,
      labels: next,
    },
  }
}

function collectAffectedLabelItemNumbers(
  allOps: PendingOp[],
  mutation: LabelSnapshotMutation,
  storedSnapshots: Record<string, OperationSnapshot>,
  runtimeSnapshots: Map<string, OperationSnapshot>,
): number[] {
  const from = mutation.from.toLowerCase()
  const numbers = new Set<number>()
  for (const op of allOps) {
    if (isRepoLabelOp(op))
      continue
    const signature = operationSignature(op)
    const snapshot = runtimeSnapshots.get(signature) ?? storedSnapshots[signature]
    if (snapshot?.item?.labels?.some(label => label.toLowerCase() === from))
      numbers.add(op.number)
  }
  return [...numbers]
}

interface LabelRefreshContext {
  mutation: LabelSnapshotMutation
  affectedNumbers: number[]
  beforeByNumber: Map<number, ProviderItemSnapshot>
}

interface LabelUpdatedAtChange {
  before?: string
  after?: string
}

function applyLabelSnapshotRefresh(
  snapshot: OperationSnapshot,
  mutation: LabelSnapshotMutation,
  updatedAtChange?: LabelUpdatedAtChange,
): OperationSnapshot {
  let updated = applyLabelMutationToSnapshot(snapshot, mutation)
  if (updatedAtChange && updated.item) {
    const current = updated.item.updatedAt
    const after = updatedAtChange.after
    if (after !== undefined && current === updatedAtChange.before && current !== after) {
      updated = {
        ...updated,
        item: {
          ...updated.item,
          updatedAt: after,
        },
      }
    }
  }
  return updated
}

async function persistLabelSnapshotRefresh(
  storageDirAbsolute: string,
  allOps: PendingOp[],
  mutation: LabelSnapshotMutation,
  updatedAtByNumber: Map<number, LabelUpdatedAtChange>,
  storedSnapshots: Record<string, OperationSnapshot>,
): Promise<void> {
  const operations = new Map<string, PendingItemOp>()
  for (const op of allOps) {
    if (!isRepoLabelOp(op))
      operations.set(operationSignature(op), op)
  }
  if (operations.size === 0)
    return
  const updates: Record<string, OperationSnapshot> = {}
  await mutateQueueState(storageDirAbsolute, (state) => {
    for (const [signature, op] of operations) {
      const snapshot = state.snapshots[signature]
      if (!snapshot)
        continue
      const updated = applyLabelSnapshotRefresh(snapshot, mutation, updatedAtByNumber.get(op.number))
      if (updated !== snapshot) {
        state.snapshots[signature] = updated
        updates[signature] = updated
      }
    }
  })
  for (const [signature, snapshot] of Object.entries(updates))
    storedSnapshots[signature] = snapshot
}

async function persistOwnWriteSnapshots(
  storageDirAbsolute: string,
  allOps: PendingOp[],
  appliedOp: PendingItemOp,
  before: ProviderItemSnapshot,
  after: ProviderItemSnapshot,
  storedSnapshots: Record<string, OperationSnapshot>,
): Promise<void> {
  const appliedSignature = operationSignature(appliedOp)
  const operations = new Map<string, PendingItemOp>()
  for (const op of allOps) {
    if (isRepoLabelOp(op))
      continue
    const signature = operationSignature(op)
    if (signature !== appliedSignature)
      operations.set(signature, op)
  }
  if (operations.size === 0)
    return
  const updates: Record<string, OperationSnapshot> = {}
  await mutateQueueState(storageDirAbsolute, (state) => {
    for (const [signature, op] of operations) {
      const snapshot = state.snapshots[signature]
      if (!snapshot)
        continue
      const updated = applyOwnWriteToSnapshot(snapshot, op, appliedOp, before, after)
      if (updated !== snapshot) {
        state.snapshots[signature] = updated
        updates[signature] = updated
      }
    }
  })
  for (const [signature, snapshot] of Object.entries(updates))
    storedSnapshots[signature] = snapshot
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

async function applyOperation(provider: RepositoryProvider, op: PendingOp, targetKind?: IssueKind): Promise<IssueKind | undefined> {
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

  const ensurePull = () => ensurePullAction(op.action, op.number, targetKind)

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
      ensurePull()
      await provider.actionRequestReviewers(op.number, op.reviewers)
      break

    case 'remove-reviewers':
      ensurePull()
      await provider.actionRemoveReviewers(op.number, op.reviewers)
      break

    case 'mark-ready-for-review':
      ensurePull()
      await provider.actionMarkReadyForReview(op.number)
      break

    case 'convert-to-draft':
      ensurePull()
      await provider.actionConvertToDraft(op.number)
      break

    case 'approve':
      ensurePull()
      await provider.actionApprove(op.number, op.body)
      break

    case 'request-changes':
      ensurePull()
      await provider.actionRequestChanges(op.number, op.body ?? '')
      break

    case 'review-comment':
      ensurePull()
      await provider.actionReviewComment(op.number, op.body ?? '')
      break

    case 'reply-review-comment':
      ensurePull()
      await provider.actionReplyReviewComment(op.number, op.commentId, op.body)
      break

    case 'merge':
      ensurePull()
      await provider.actionMerge(op.number, {
        method: op.method,
        commitTitle: op.commitTitle,
        commitMessage: op.commitMessage,
      })
      break

    case 'enqueue-merge':
      ensurePull()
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

  return targetKind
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

function ensurePullAction(action: PendingOp['action'], number: number, targetKind: IssueKind | undefined): void {
  if (targetKind === 'issue')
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
