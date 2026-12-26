import type { PendingOp, PendingRepoLabelOp } from '../execute/types'
import type { IssueKind, IssueState } from '../types/issue'
import type { ProviderItemSnapshot, ProviderLabel } from '../types/provider'
import type { SyncItemState } from '../types/sync-state'
import type { OperationSnapshot, QueueSnapshotItem, QueueSnapshotReference } from './queue-state'
import { isRepoLabelOp } from '../execute/types'

export type OperationEvaluationStatus = 'ready' | 'satisfied' | 'needs-confirmation' | 'hard-failure' | 'untracked'

export interface OperationEvaluation {
  status: OperationEvaluationStatus
  message: string
  changes?: string[]
}

export interface CurrentItemState {
  number: number
  kind?: IssueKind
  title?: string
  body?: string | null
  state?: IssueState
  labels?: string[]
  assignees?: string[]
  milestone?: string | null
  updatedAt?: string | null
  isDraft?: boolean
  merged?: boolean
  locked?: boolean
  requestedReviewers?: string[]
}

export interface RepoLabelInfo {
  name: string
  color: string
  description: string | null
}

export function currentItemFromTracked(tracked: SyncItemState): CurrentItemState {
  const item = tracked.data.item
  const pull = tracked.data.pull
  return {
    number: tracked.number,
    kind: tracked.kind,
    title: item.title,
    body: item.body,
    state: item.state,
    labels: [...item.labels],
    assignees: [...item.assignees],
    milestone: item.milestone,
    updatedAt: item.updatedAt,
    ...(item.locked !== undefined ? { locked: item.locked } : {}),
    ...(pull ? { isDraft: pull.isDraft, merged: pull.merged, requestedReviewers: [...pull.requestedReviewers] } : {}),
  }
}

export function currentItemFromProvider(snapshot: ProviderItemSnapshot): CurrentItemState {
  return {
    number: snapshot.number,
    kind: snapshot.kind,
    title: snapshot.title,
    body: snapshot.body,
    state: snapshot.state,
    labels: snapshot.labels,
    assignees: snapshot.assignees,
    milestone: snapshot.milestone,
    updatedAt: snapshot.updatedAt,
    isDraft: snapshot.isDraft,
    merged: snapshot.merged,
    locked: snapshot.locked,
    requestedReviewers: snapshot.requestedReviewers,
  }
}

export function currentItemFromSnapshotItem(item: QueueSnapshotItem, number: number, kind?: CurrentItemState['kind']): CurrentItemState {
  return {
    number,
    kind,
    title: item.title,
    state: item.state,
    labels: item.labels,
    assignees: item.assignees,
    milestone: item.milestone,
    updatedAt: item.updatedAt,
    isDraft: item.isDraft,
    merged: item.merged,
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length)
    return false
  const normalized = new Set(a.map(value => value.toLowerCase()))
  return b.every(value => normalized.has(value.toLowerCase()))
}

function includesIgnoreCase(values: readonly string[] | undefined, value: string): boolean {
  if (!values)
    return false
  const normalized = value.toLowerCase()
  return values.some(item => item.toLowerCase() === normalized)
}

const PR_ONLY_ACTIONS = new Set<PendingOp['action']>([
  'request-reviewers',
  'remove-reviewers',
  'mark-ready-for-review',
  'convert-to-draft',
  'approve',
  'request-changes',
  'review-comment',
  'reply-review-comment',
  'merge',
  'enqueue-merge',
])

export interface EvaluationExtras {
  /** For reply-review-comment: whether the targeted review thread still exists. */
  commentExists?: boolean
  /** For reactions: whether the targeted comment/review/item still exists. */
  reactionTargetExists?: boolean
  /** For reactions: reactions the authenticated user currently has on the target. */
  viewerReactions?: string[]
  /** For enqueue-merge: whether the repository has a merge queue. */
  repoMergeQueueEnabled?: boolean | null
}

function isActionSatisfied(op: PendingOp, target: CurrentItemState, extras: EvaluationExtras): boolean {
  if (isRepoLabelOp(op))
    return false
  switch (op.action) {
    case 'close':
      return target.state === 'closed'
    case 'reopen':
      return target.state === 'open'
    case 'set-title':
      return target.title !== undefined && target.title === op.title
    case 'set-body':
      return target.body !== undefined && target.body === op.body
    case 'add-labels':
      return !!target.labels && op.labels.every(label => includesIgnoreCase(target.labels, label))
    case 'remove-labels':
      return !!target.labels && op.labels.every(label => !includesIgnoreCase(target.labels, label))
    case 'set-labels':
      return !!target.labels && sameSet(target.labels, op.labels)
    case 'add-assignees':
      return !!target.assignees && op.assignees.every(assignee => includesIgnoreCase(target.assignees, assignee))
    case 'remove-assignees':
      return !!target.assignees && op.assignees.every(assignee => !includesIgnoreCase(target.assignees, assignee))
    case 'set-assignees':
      return !!target.assignees && sameSet(target.assignees, op.assignees)
    case 'set-milestone':
      return target.milestone !== undefined && target.milestone !== null && String(op.milestone) === String(target.milestone)
    case 'clear-milestone':
      return target.milestone === null
    case 'convert-to-draft':
      return target.isDraft === true
    case 'mark-ready-for-review':
      return target.isDraft === false
    case 'merge':
    case 'enqueue-merge':
      return target.merged === true
    case 'lock':
      return target.locked === true
    case 'unlock':
      return target.locked === false
    case 'request-reviewers':
      return !!target.requestedReviewers && op.reviewers.every(reviewer => includesIgnoreCase(target.requestedReviewers, reviewer))
    case 'remove-reviewers':
      return !!target.requestedReviewers && op.reviewers.every(reviewer => !includesIgnoreCase(target.requestedReviewers, reviewer))
    case 'add-reaction':
      return extras.reactionTargetExists !== false && !!extras.viewerReactions && extras.viewerReactions.includes(op.reaction)
    case 'remove-reaction':
      return extras.reactionTargetExists !== false && !!extras.viewerReactions && !extras.viewerReactions.includes(op.reaction)
    default:
      return false
  }
}

/** `close-with-comment` is two steps: posting the comment is never "already done" from state alone. */
function isOperationFullySatisfied(op: PendingOp, target: CurrentItemState, extras: EvaluationExtras): boolean {
  if (isRepoLabelOp(op))
    return false
  if (op.action === 'close-with-comment')
    return false
  return isActionSatisfied(op, target, extras)
}

function hardFailureReason(op: PendingOp, target: CurrentItemState, extras: EvaluationExtras): string | undefined {
  if (isRepoLabelOp(op))
    return undefined

  if (PR_ONLY_ACTIONS.has(op.action) && target.kind === 'issue')
    return `${op.action} can only be applied to a pull request; #${target.number} is an issue`

  switch (op.action) {
    case 'convert-to-draft':
    case 'mark-ready-for-review':
      if (target.state === 'closed')
        return `#${target.number} is closed; cannot ${op.action.replaceAll('-', ' ')}`
      return undefined
    case 'merge':
      if (isActionSatisfied(op, target, extras))
        return undefined
      if (target.state === 'closed')
        return `#${target.number} is closed and was not merged`
      if (target.isDraft === true)
        return `#${target.number} is a draft pull request`
      return undefined
    case 'enqueue-merge':
      if (isActionSatisfied(op, target, extras))
        return undefined
      if (target.state === 'closed')
        return `#${target.number} is closed and was not merged`
      if (extras.repoMergeQueueEnabled === false)
        return `repository has no merge queue enabled; cannot enqueue #${target.number}`
      return undefined
    case 'request-reviewers':
    case 'remove-reviewers':
      if (isActionSatisfied(op, target, extras))
        return undefined
      if (target.state === 'closed')
        return `#${target.number} is closed; cannot ${op.action.replaceAll('-', ' ')}`
      return undefined
    case 'reply-review-comment':
      if (extras.commentExists === false)
        return `#${target.number}: review comment ${op.commentId} no longer exists`
      return undefined
    case 'add-reaction':
    case 'remove-reaction':
      if (extras.reactionTargetExists === false)
        return `#${target.number}: reaction target no longer exists`
      return undefined
    default:
      return undefined
  }
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined)
    return 'none'
  if (typeof value === 'boolean')
    return value ? 'yes' : 'no'
  if (Array.isArray(value))
    return `[${value.join(', ')}]`
  return String(value)
}

type FieldKey = 'title' | 'state' | 'labels' | 'assignees' | 'milestone' | 'draft' | 'merged' | 'updatedAt'

function touchedFields(op: PendingOp): Partial<Record<FieldKey, unknown>> {
  if (isRepoLabelOp(op))
    return {}
  switch (op.action) {
    case 'set-title':
      return { title: op.title }
    case 'set-body':
      return {}
    case 'close':
    case 'close-with-comment':
      return { state: 'closed' }
    case 'reopen':
      return { state: 'open' }
    case 'add-labels':
      return { labels: { mode: 'add', labels: op.labels } }
    case 'remove-labels':
      return { labels: { mode: 'remove', labels: op.labels } }
    case 'set-labels':
      return { labels: { mode: 'set', labels: op.labels } }
    case 'add-assignees':
      return { assignees: { mode: 'add', labels: op.assignees } }
    case 'remove-assignees':
      return { assignees: { mode: 'remove', labels: op.assignees } }
    case 'set-assignees':
      return { assignees: { mode: 'set', labels: op.assignees } }
    case 'set-milestone':
      return { milestone: String(op.milestone) }
    case 'clear-milestone':
      return { milestone: null }
    case 'convert-to-draft':
      return { draft: true }
    case 'mark-ready-for-review':
      return { draft: false }
    case 'merge':
      return { merged: true }
    default:
      return {}
  }
}

function desiredValue(field: FieldKey, touched: unknown, snapshotValue: unknown): unknown {
  if (touched === undefined)
    return undefined
  if ((field === 'labels' || field === 'assignees') && touched && typeof touched === 'object' && 'mode' in touched) {
    const { mode, labels } = touched as { mode: 'add' | 'remove' | 'set', labels: string[] }
    if (mode === 'set')
      return [...labels]
    if (!Array.isArray(snapshotValue))
      return undefined
    if (mode === 'add') {
      const normalized = new Set(snapshotValue.map(value => String(value).toLowerCase()))
      const combined = [...snapshotValue as string[]]
      for (const label of labels) {
        if (!normalized.has(label.toLowerCase())) {
          normalized.add(label.toLowerCase())
          combined.push(label)
        }
      }
      return combined
    }
    const remove = new Set(labels.map(label => label.toLowerCase()))
    return (snapshotValue as string[]).filter(value => !remove.has(value.toLowerCase()))
  }
  return touched
}

function valueFromItem(item: QueueSnapshotItem, field: FieldKey): unknown {
  switch (field) {
    case 'title': return item.title
    case 'state': return item.state
    case 'labels': return item.labels
    case 'assignees': return item.assignees
    case 'milestone': return item.milestone
    case 'draft': return item.isDraft
    case 'merged': return item.merged
    case 'updatedAt': return item.updatedAt
  }
}

function valueFromCurrent(item: CurrentItemState, field: FieldKey): unknown {
  switch (field) {
    case 'title': return item.title
    case 'state': return item.state
    case 'labels': return item.labels
    case 'assignees': return item.assignees
    case 'milestone': return item.milestone
    case 'draft': return item.isDraft
    case 'merged': return item.merged
    case 'updatedAt': return item.updatedAt
  }
}

function fieldChanged(field: FieldKey, a: unknown, c: unknown): boolean {
  if (a === undefined || c === undefined)
    return false
  if (field === 'labels' || field === 'assignees')
    return Array.isArray(a) && Array.isArray(c) && !sameSet(a as string[], c as string[])
  return a !== c
}

function fieldLabel(field: FieldKey): string {
  return field === 'draft' ? 'draft' : field === 'updatedAt' ? 'updated_at' : field
}

export function compareSnapshotToCurrent(
  op: PendingOp,
  snapshot: OperationSnapshot,
  target: CurrentItemState,
  references?: Map<number, CurrentItemState>,
): { changes: string[], messages: string[] } {
  const changes: string[] = []
  const messages: string[] = []
  const item = snapshot.item
  if (!item)
    return { changes, messages }

  const touched = touchedFields(op)
  const itemFields: FieldKey[] = ['title', 'state', 'labels', 'assignees', 'milestone', 'draft', 'merged']
  const number = isRepoLabelOp(op) ? target.number : op.number
  for (const field of itemFields) {
    // close-with-comment is stepwise: a closed item just skips the close step and still posts the comment.
    if (op.action === 'close-with-comment' && field === 'state' && target.state === 'closed')
      continue
    const a = valueFromItem(item, field)
    const c = valueFromCurrent(target, field)
    if (!fieldChanged(field, a, c))
      continue
    changes.push(`#${number}.${fieldLabel(field)}`)
    const b = desiredValue(field, touched[field], a)
    if (b !== undefined)
      messages.push(`#${number} ${fieldLabel(field)}: ${formatValue(a)} → ${formatValue(b)} (remote: ${formatValue(c)})`)
    else
      messages.push(`#${number} ${fieldLabel(field)}: ${formatValue(a)} → remote ${formatValue(c)} (not changed by this op)`)
  }

  if (changes.length === 0 && item.updatedAt && target.updatedAt && item.updatedAt !== target.updatedAt) {
    changes.push(`#${number}.updated_at`)
    messages.push(`#${number} was updated remotely since this op was captured (remote updated_at: ${target.updatedAt})`)
  }

  for (const reference of snapshot.references ?? []) {
    const current = references?.get(reference.number)
    if (!current)
      continue
    const refMessages: string[] = []
    const compare = (field: keyof QueueSnapshotReference, label: string) => {
      const a = reference[field]
      const c = field === 'isDraft' ? current.isDraft : field === 'merged' ? current.merged : current.state
      if (a === undefined || c === undefined)
        return
      if (a !== c) {
        changes.push(`#${reference.number}.${label}`)
        refMessages.push(`#${reference.number} ${label}: ${formatValue(a)} → ${formatValue(c)}`)
      }
    }
    compare('state', 'state')
    compare('merged', 'merged')
    compare('isDraft', 'draft')
    messages.push(...refMessages)
  }

  return { changes, messages }
}

export function evaluateOperation(input: {
  op: PendingOp
  snapshot?: OperationSnapshot
  target?: CurrentItemState
  references?: Map<number, CurrentItemState>
  extras?: EvaluationExtras
}): OperationEvaluation {
  const { op, snapshot, target } = input
  const extras = input.extras ?? {}

  if (isRepoLabelOp(op))
    return { status: 'ready', message: '' }

  if (!snapshot || snapshot.unavailable === 'untracked' || !snapshot.item) {
    return {
      status: 'untracked',
      message: `#${op.number} is not in sync state; run sync first so changes can be verified`,
    }
  }

  if (!target) {
    return {
      status: 'hard-failure',
      message: `#${op.number} was not found remotely`,
    }
  }

  if (isOperationFullySatisfied(op, target, extras)) {
    return {
      status: 'satisfied',
      message: `#${target.number} is already in the desired state (${op.action})`,
    }
  }

  const hard = hardFailureReason(op, target, extras)
  if (hard) {
    return {
      status: 'hard-failure',
      message: hard,
    }
  }

  const { changes, messages } = compareSnapshotToCurrent(op, snapshot, target, input.references)
  if (changes.length > 0) {
    return {
      status: 'needs-confirmation',
      changes,
      message: `Remote state changed since this op was captured: ${messages.join('; ')}`,
    }
  }

  return { status: 'ready', message: '' }
}

function labelMatches(actual: string, expected: string): boolean {
  return actual.toLowerCase() === expected.toLowerCase()
}

function repoLabelFromProvider(label: ProviderLabel): RepoLabelInfo {
  return { name: label.name, color: label.color, description: label.description ?? null }
}

export function normalizeRepoLabels(labels: ProviderLabel[]): RepoLabelInfo[] {
  return labels.map(repoLabelFromProvider)
}

export function evaluateRepoLabelOperation(
  op: PendingRepoLabelOp,
  labels: RepoLabelInfo[] | undefined,
): OperationEvaluation {
  if (!labels)
    return { status: 'ready', message: '' }

  const find = (name: string) => labels.find(label => labelMatches(label.name, name))

  if (op.action === 'create-label') {
    const existing = find(op.name)
    if (!existing)
      return { status: 'ready', message: '' }
    const sameColor = existing.color.toLowerCase() === op.color.toLowerCase()
    const sameDescription = (op.description ?? null) === (existing.description ?? null)
    if (sameColor && sameDescription)
      return { status: 'satisfied', message: `label "${op.name}" already exists with the same settings` }
    return { status: 'hard-failure', message: `label "${op.name}" already exists with different color/description` }
  }

  if (op.action === 'update-label') {
    const existing = find(op.name)
    if (!existing)
      return { status: 'hard-failure', message: `label "${op.name}" does not exist` }
    const hasChanges = (op.newName !== undefined && !labelMatches(existing.name, op.newName))
      || (op.color !== undefined && op.color.toLowerCase() !== existing.color.toLowerCase())
      || (op.description !== undefined && (op.description ?? null) !== (existing.description ?? null))
    return hasChanges ? { status: 'ready', message: '' } : { status: 'satisfied', message: `label "${op.name}" already has the requested settings` }
  }

  const existing = find(op.name)
  if (!existing)
    return { status: 'satisfied', message: `label "${op.name}" is already gone` }
  return { status: 'ready', message: '' }
}
