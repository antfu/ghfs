import type { PendingOp } from '../execute/types'
import type { QueueEntry, QueueState } from '../server/types'
import type { ProviderItemSnapshot, ProviderReviewComment, RepositoryProvider } from '../types/provider'
import type { MirrorExtractionCandidate } from './mirror-extractions'
import type {
  CurrentItemState,
  OperationEvaluation,
  OperationEvaluationStatus,
  RepoLabelInfo,
} from './operation-evaluate'
import type { OperationLocation, OperationSource } from './operations'
import type { ExecutionJournalStatus, OperationSnapshot } from './queue-state'
import type { SourceConflictGroup } from './source-conflicts'
import { isRepoLabelOp } from '../execute/types'
import { buildQueueState } from '../server/queue-builder'
import { currentItemFromProvider, evaluateOperation, evaluateRepoLabelOperation, normalizeRepoLabels } from './operation-evaluate'
import { operationSignature } from './operations'
import { createLiveSnapshot, loadOperationSnapshots, observeQueueSnapshots } from './queue-state'

export type PlanStatus = OperationEvaluationStatus | 'source-conflict' | 'error' | 'recovering' | 'needs-review'
export type PlanChoiceId = 'discard' | 'keep' | 'continue' | 'skip'

export interface QueuePlanItem {
  entryId: string
  entryIndex: number
  op: PendingOp
  sources: OperationSource[]
  locations: OperationLocation[]
  status: PlanStatus
  message: string
  changes?: string[]
  choices: PlanChoiceId[]
  sourceConflict?: { groupId: string, message: string }
  lastStatus?: ExecutionJournalStatus
  lastMessage?: string
}

export interface QueuePlan {
  items: QueuePlanItem[]
  warnings: string[]
  extractions: MirrorExtractionCandidate[]
  sourceConflicts: SourceConflictGroup[]
  online: boolean
}

export const PLAN_CHOICES_BY_STATUS: Record<PlanStatus, PlanChoiceId[]> = {
  'ready': [],
  'satisfied': [],
  'needs-confirmation': ['discard', 'keep', 'continue', 'skip'],
  'hard-failure': ['discard', 'continue', 'skip'],
  'untracked': ['discard', 'continue', 'skip'],
  'source-conflict': [],
  'recovering': [],
  'needs-review': [],
  'error': ['skip'],
}

export function planChoiceLabel(status: PlanStatus, choice: PlanChoiceId): string {
  if (choice === 'skip')
    return 'Skip for now'
  if (status === 'hard-failure') {
    if (choice === 'discard')
      return 'Delete op'
    if (choice === 'continue')
      return 'Force apply anyway'
  }
  if (status === 'untracked') {
    if (choice === 'discard')
      return 'Delete op'
    if (choice === 'continue')
      return 'Continue without verification'
  }
  if (choice === 'discard')
    return 'Delete op'
  if (choice === 'continue')
    return 'Accept and run now'
  if (choice === 'keep')
    return 'Keep (accept current state)'
  return 'Skip for now'
}

function journalPlanOverride(entry: QueueEntry): { status: PlanStatus, message: string } | undefined {
  if (entry.sourceConflict)
    return undefined
  if (entry.status === 'applying')
    return { status: 'recovering', message: 'Previous attempt was interrupted; reconciliation runs before any new remote call.' }
  if (entry.status === 'remote-applied-local-pending')
    return { status: 'recovering', message: 'Remote write already applied; local cleanup is pending.' }
  if (entry.status === 'needs-review')
    return { status: 'needs-review', message: entry.statusMessage ?? 'Remote state could not be reconciled after an interrupted attempt; confirm before retrying.' }
  return undefined
}

function itemFromEntry(
  entry: QueueEntry,
  entryIndex: number,
  evaluation?: { status: PlanStatus, message: string, changes?: string[] },
): QueuePlanItem {
  const journalOverride = journalPlanOverride(entry)
  const status = entry.sourceConflict
    ? 'source-conflict'
    : journalOverride?.status ?? evaluation?.status ?? (entry.drift ? entry.drift.status : 'ready')
  const message = entry.sourceConflict
    ? entry.sourceConflict.message
    : journalOverride?.message ?? evaluation?.message ?? entry.drift?.message ?? ''
  const changes = entry.sourceConflict || journalOverride
    ? undefined
    : evaluation?.changes ?? entry.drift?.changes
  return {
    entryId: entry.id,
    entryIndex,
    op: entry.op,
    sources: [...new Set(entry.locations.map(location => location.source))],
    locations: entry.locations,
    status,
    message,
    ...(changes?.length ? { changes } : {}),
    choices: [...PLAN_CHOICES_BY_STATUS[status]],
    ...(entry.sourceConflict ? { sourceConflict: entry.sourceConflict } : {}),
    ...(entry.status ? { lastStatus: entry.status } : {}),
    ...(entry.statusMessage ? { lastMessage: entry.statusMessage } : {}),
  }
}

/** Offline plan: derived purely from local queue/sync state, no network. */
export function deriveQueuePlan(queue: QueueState): QueuePlan {
  return {
    items: queue.entries.map((entry, index) => itemFromEntry(entry, index)),
    warnings: [...queue.warnings],
    extractions: [...(queue.extractions ?? [])],
    sourceConflicts: [...(queue.sourceConflicts ?? [])],
    online: false,
  }
}

export interface LiveEvaluationOutcome {
  evaluation: OperationEvaluation
  freshSnapshot?: OperationSnapshot
  targetSnapshot?: ProviderItemSnapshot
}

type ItemFetch
  = | { ok: true, snapshot: ProviderItemSnapshot }
    | { ok: false, notFound: boolean, error: unknown }

function isNotFoundError(error: unknown): boolean {
  return (error as { status?: number })?.status === 404
}

/**
 * Shared live evaluator for online plans and execution. Caches provider reads
 * per run so CLI/UI and execute all judge operations with the same logic.
 */
export class LiveEvaluator {
  readonly itemCache = new Map<number, ItemFetch>()
  readonly reviewCommentsCache = new Map<number, ProviderReviewComment[]>()
  readonly commentsCache = new Map<number, Array<{ id: number }> | null>()
  readonly viewerReactionsCache = new Map<string, string[] | undefined>()
  private repoLabelsLoaded = false
  private repoLabels: RepoLabelInfo[] | undefined
  private mergeQueueLoaded = false
  private mergeQueueEnabled: boolean | null | undefined

  constructor(
    readonly provider: RepositoryProvider,
    readonly snapshots: Record<string, OperationSnapshot> = {},
  ) {}

  async getMergeQueueEnabled(): Promise<boolean | null | undefined> {
    if (this.mergeQueueLoaded)
      return this.mergeQueueEnabled
    this.mergeQueueLoaded = true
    try {
      const repo = await this.provider.fetchRepository()
      this.mergeQueueEnabled = repo.merge_queue_enabled
    }
    catch {
      this.mergeQueueEnabled = undefined
    }
    return this.mergeQueueEnabled
  }

  async getComments(number: number): Promise<Array<{ id: number }> | undefined> {
    if (this.commentsCache.has(number))
      return this.commentsCache.get(number) ?? undefined
    try {
      const comments = await this.provider.fetchComments(number)
      this.commentsCache.set(number, comments)
      return comments
    }
    catch {
      this.commentsCache.set(number, null)
      return undefined
    }
  }

  async getViewerReactions(number: number, target: Parameters<RepositoryProvider['fetchViewerReactions']>[1]): Promise<string[] | undefined> {
    const key = `${number}:${JSON.stringify(target)}`
    if (this.viewerReactionsCache.has(key))
      return this.viewerReactionsCache.get(key)
    try {
      const reactions = await this.provider.fetchViewerReactions(number, target)
      this.viewerReactionsCache.set(key, reactions)
      return reactions
    }
    catch {
      this.viewerReactionsCache.set(key, undefined)
      return undefined
    }
  }

  invalidateRepoLabels(): void {
    this.repoLabelsLoaded = false
    this.repoLabels = undefined
  }

  invalidateItems(): void {
    this.itemCache.clear()
  }

  async getRepoLabels(): Promise<RepoLabelInfo[] | undefined> {
    if (this.repoLabelsLoaded)
      return this.repoLabels
    this.repoLabelsLoaded = true
    try {
      this.repoLabels = normalizeRepoLabels(await this.provider.fetchRepositoryLabels())
    }
    catch {
      this.repoLabels = undefined
    }
    return this.repoLabels
  }

  async fetchItem(number: number): Promise<ItemFetch> {
    const cached = this.itemCache.get(number)
    if (cached)
      return cached
    try {
      const snapshot = await this.provider.fetchItemSnapshot(number)
      const result: ItemFetch = { ok: true, snapshot }
      this.itemCache.set(number, result)
      return result
    }
    catch (error) {
      const result: ItemFetch = { ok: false, notFound: isNotFoundError(error), error }
      if (result.notFound)
        this.itemCache.set(number, result)
      return result
    }
  }

  async refreshItem(number: number): Promise<ProviderItemSnapshot | undefined> {
    try {
      const snapshot = await this.provider.fetchItemSnapshot(number)
      this.itemCache.set(number, { ok: true, snapshot })
      return snapshot
    }
    catch {
      return undefined
    }
  }

  async evaluate(op: PendingOp, snapshot: OperationSnapshot | undefined): Promise<LiveEvaluationOutcome> {
    if (isRepoLabelOp(op)) {
      const labels = await this.getRepoLabels()
      return { evaluation: evaluateRepoLabelOperation(op, labels) }
    }

    if (!snapshot || snapshot.unavailable === 'untracked' || !snapshot.item)
      return { evaluation: evaluateOperation({ op, snapshot }) }

    const targetResult = await this.fetchItem(op.number)
    if (!targetResult.ok) {
      if (targetResult.notFound) {
        return {
          evaluation: {
            status: 'hard-failure',
            message: `#${op.number} was not found remotely`,
          },
        }
      }
      throw targetResult.error
    }

    const referenceSnapshots = new Map<number, ProviderItemSnapshot>()
    const references = new Map<number, CurrentItemState>()
    for (const reference of snapshot.references ?? []) {
      const result = await this.fetchItem(reference.number)
      if (!result.ok) {
        if (result.notFound)
          continue
        throw result.error
      }
      referenceSnapshots.set(reference.number, result.snapshot)
      references.set(reference.number, currentItemFromProvider(result.snapshot))
    }

    let commentExists: boolean | undefined
    if (op.action === 'reply-review-comment') {
      try {
        let comments = this.reviewCommentsCache.get(op.number)
        if (!comments) {
          comments = await this.provider.fetchReviewComments(op.number)
          this.reviewCommentsCache.set(op.number, comments)
        }
        commentExists = comments.some(comment => comment.id === op.commentId)
      }
      catch {
        commentExists = undefined
      }
    }

    let reactionTargetExists: boolean | undefined
    let viewerReactions: string[] | undefined
    if (op.action === 'add-reaction' || op.action === 'remove-reaction') {
      const target = op.target ?? { kind: 'item' as const }
      if (target.kind === 'comment') {
        const comments = await this.getComments(op.number)
        if (comments)
          reactionTargetExists = comments.some(comment => comment.id === target.commentId)
      }
      else if (target.kind === 'item') {
        reactionTargetExists = true
      }
      viewerReactions = await this.getViewerReactions(op.number, target)
    }

    const repoMergeQueueEnabled = op.action === 'enqueue-merge'
      ? await this.getMergeQueueEnabled()
      : undefined

    const target = currentItemFromProvider(targetResult.snapshot)
    const evaluation = evaluateOperation({
      op,
      snapshot,
      target,
      references,
      extras: { commentExists, reactionTargetExists, viewerReactions, repoMergeQueueEnabled },
    })

    return {
      evaluation,
      targetSnapshot: targetResult.snapshot,
      ...(evaluation.status === 'untracked' ? {} : { freshSnapshot: createLiveSnapshot(op, targetResult.snapshot, referenceSnapshots) }),
    }
  }
}

export interface OnlinePlanOptions {
  provider: RepositoryProvider
  storageDirAbsolute: string
  executeFilePath: string
  entryIds?: string[]
}

/** Online plan: offline queue + live remote evaluation, same evaluator as execute. */
export async function planQueueOnline(options: OnlinePlanOptions): Promise<QueuePlan> {
  try {
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
  }
  catch {
    // Best-effort observation; the plan still reflects stored snapshots.
  }
  const offline = await buildQueueState({
    storageDirAbsolute: options.storageDirAbsolute,
    executeFilePath: options.executeFilePath,
  })
  const snapshots = await loadOperationSnapshots(options.storageDirAbsolute)
  const wanted = options.entryIds?.length ? new Set(options.entryIds) : undefined
  const selectedEntries = offline.entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => !wanted || wanted.has(entry.id))
  const evaluator = new LiveEvaluator(options.provider, snapshots)

  const items: QueuePlanItem[] = []
  for (const { entry, index } of selectedEntries) {
    if (entry.sourceConflict || journalPlanOverride(entry)) {
      items.push(itemFromEntry(entry, index))
      continue
    }
    const snapshot = snapshots[operationSignature(entry.op)]
    try {
      const outcome = await evaluator.evaluate(entry.op, snapshot)
      items.push(itemFromEntry(entry, index, {
        status: outcome.evaluation.status,
        message: outcome.evaluation.message,
        changes: outcome.evaluation.changes,
      }))
    }
    catch (error) {
      items.push(itemFromEntry(entry, index, {
        status: 'error',
        message: (error as Error).message,
      }))
    }
  }

  const selectedIndexes = new Set(selectedEntries.map(({ index }) => index))
  const sourceConflicts = (offline.sourceConflicts ?? []).filter(group =>
    group.entryIndexes.some(index => selectedIndexes.has(index)),
  )

  return {
    items,
    warnings: [...offline.warnings],
    extractions: [...(offline.extractions ?? [])],
    sourceConflicts,
    online: true,
  }
}
