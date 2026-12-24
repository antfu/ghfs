import type { MergeMethod, OperationBaseline, PendingItemOp, PendingLabelsOp, PendingLockOp, PendingMergeOp, PendingOp, PendingOpAiOrigin, PendingReactionOp, PendingRepoLabelOp, PendingReviewOp, PendingUpdateLabelOp } from './types'
import { isRepoLabelOp } from './types'

type LockReason = PendingLockOp['reason']
type ReviewKind = PendingReviewOp['action']

interface ReviewChange {
  action: ReviewKind
  body?: string
}

type MergeChange
  = | { kind: 'merge', method?: MergeMethod, commitTitle?: string, commitMessage?: string }
    | { kind: 'enqueue' }

interface LabelChanges {
  /** When `mode === 'set'`, `set` is authoritative and add/remove are ignored. */
  mode: 'set' | 'delta'
  set: string[]
  add: string[]
  remove: string[]
  /** Model attribution for the labels that were suggested by AI; human edits keep it for the labels they didn't touch. */
  origin: PendingOpAiOrigin | null
}

interface AssigneeChanges {
  mode: 'set' | 'delta'
  set: string[]
  add: string[]
  remove: string[]
}

interface ReviewerChanges {
  add: string[]
  remove: string[]
}

interface ItemState {
  title: string | null
  body: string | null
  /** null = no change, {kind:'close', body?} = close (optionally bundled), {kind:'reopen'} = reopen. */
  stateChange: { kind: 'close', body?: string } | { kind: 'reopen' } | null
  /** Standalone add-comment bodies, deduped and order-preserving. */
  extraComments: string[]
  labels: LabelChanges
  assignees: AssigneeChanges
  reviewers: ReviewerChanges
  milestone: { set: string | number } | 'clear' | null
  lock: { lock: true, reason?: LockReason } | { lock: false } | null
  draft: 'draft' | 'ready' | null
  /** Standalone review-thread replies, deduped by target and body. */
  reviewReplies: Array<{ commentId: number, body: string }>
  /** Last-write-wins review submission for this PR. */
  review: ReviewChange | null
  /** Last-write-wins merge submission for this PR. */
  merge: MergeChange | null
  /** Earliest ifUnchangedSince across all ops in the group (most conservative). */
  ifUnchangedSince: string | undefined
  /** Earliest baseline snapshot across ops in the group. */
  baseline: OperationBaseline | undefined
}

function createEmptyState(): ItemState {
  return {
    title: null,
    body: null,
    stateChange: null,
    extraComments: [],
    labels: { mode: 'delta', set: [], add: [], remove: [], origin: null },
    assignees: { mode: 'delta', set: [], add: [], remove: [] },
    reviewers: { add: [], remove: [] },
    milestone: null,
    lock: null,
    draft: null,
    reviewReplies: [],
    review: null,
    merge: null,
    ifUnchangedSince: undefined,
    baseline: undefined,
  }
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value))
    list.push(value)
}

function removeFromList(list: string[], value: string): void {
  const idx = list.indexOf(value)
  if (idx >= 0)
    list.splice(idx, 1)
}

function mergeAiOrigin(current: PendingOpAiOrigin | null, next: PendingOpAiOrigin | undefined): PendingOpAiOrigin | null {
  if (!next)
    return current
  return { kind: 'ai', model: next.model, confidence: { ...current?.confidence, ...next.confidence } }
}

function mergeBaseline(current: OperationBaseline | undefined, next: OperationBaseline | undefined): OperationBaseline | undefined {
  if (!next)
    return current
  if (!current)
    return next
  const currentTime = Date.parse(current.capturedAt)
  const nextTime = Date.parse(next.capturedAt)
  if (Number.isNaN(currentTime))
    return next
  if (Number.isNaN(nextTime))
    return current
  return nextTime < currentTime ? next : current
}

function mergeIfUnchangedSince(current: string | undefined, next: string | undefined): string | undefined {
  if (!next)
    return current
  if (!current)
    return next
  try {
    return new Date(next).getTime() < new Date(current).getTime() ? next : current
  }
  catch {
    return current
  }
}

function applyOp(state: ItemState, op: PendingItemOp): void {
  state.ifUnchangedSince = mergeIfUnchangedSince(state.ifUnchangedSince, op.ifUnchangedSince)
  state.baseline = mergeBaseline(state.baseline, op.baseline)

  switch (op.action) {
    case 'close': {
      if (state.stateChange?.kind === 'reopen') {
        // reopen + close → cancel (net no-op)
        state.stateChange = null
        break
      }
      const body = state.stateChange?.kind === 'close' ? state.stateChange.body : undefined
      state.stateChange = body ? { kind: 'close', body } : { kind: 'close' }
      break
    }
    case 'reopen': {
      if (state.stateChange?.kind === 'close') {
        // close (optionally bundled) + reopen → cancel; the body is dropped
        state.stateChange = null
        break
      }
      state.stateChange = { kind: 'reopen' }
      break
    }
    case 'close-with-comment': {
      if (state.stateChange?.kind === 'reopen') {
        // reopen + close-with-comment → cancel state change but keep the comment
        addUnique(state.extraComments, op.body)
        state.stateChange = null
        break
      }
      if (state.stateChange?.kind === 'close' && state.stateChange.body && state.stateChange.body !== op.body)
        addUnique(state.extraComments, state.stateChange.body)
      state.stateChange = { kind: 'close', body: op.body }
      break
    }
    case 'set-title':
      state.title = op.title
      break
    case 'set-body':
      state.body = op.body
      break
    case 'add-comment': {
      if (state.stateChange?.kind === 'close' && state.stateChange.body === op.body)
        break
      addUnique(state.extraComments, op.body)
      break
    }
    case 'add-labels': {
      state.labels.origin = mergeAiOrigin(state.labels.origin, op.origin)
      if (state.labels.mode === 'set') {
        for (const l of op.labels)
          addUnique(state.labels.set, l)
      }
      else {
        for (const l of op.labels) {
          if (state.labels.remove.includes(l))
            removeFromList(state.labels.remove, l)
          else
            addUnique(state.labels.add, l)
        }
      }
      break
    }
    case 'remove-labels': {
      if (state.labels.mode === 'set') {
        state.labels.set = state.labels.set.filter(l => !op.labels.includes(l))
      }
      else {
        for (const l of op.labels) {
          if (state.labels.add.includes(l))
            removeFromList(state.labels.add, l)
          else
            addUnique(state.labels.remove, l)
        }
      }
      break
    }
    case 'set-labels':
      state.labels = { mode: 'set', set: [...op.labels], add: [], remove: [], origin: op.origin ?? null }
      break
    case 'add-assignees': {
      if (state.assignees.mode === 'set') {
        for (const a of op.assignees)
          addUnique(state.assignees.set, a)
      }
      else {
        for (const a of op.assignees) {
          if (state.assignees.remove.includes(a))
            removeFromList(state.assignees.remove, a)
          else
            addUnique(state.assignees.add, a)
        }
      }
      break
    }
    case 'remove-assignees': {
      if (state.assignees.mode === 'set') {
        state.assignees.set = state.assignees.set.filter(a => !op.assignees.includes(a))
      }
      else {
        for (const a of op.assignees) {
          if (state.assignees.add.includes(a))
            removeFromList(state.assignees.add, a)
          else
            addUnique(state.assignees.remove, a)
        }
      }
      break
    }
    case 'set-assignees':
      state.assignees = { mode: 'set', set: [...op.assignees], add: [], remove: [] }
      break
    case 'set-milestone':
      state.milestone = { set: op.milestone }
      break
    case 'clear-milestone':
      state.milestone = 'clear'
      break
    case 'lock':
      state.lock = { lock: true, reason: op.reason }
      break
    case 'unlock':
      state.lock = state.lock?.lock === true ? null : { lock: false }
      break
    case 'convert-to-draft':
      state.draft = state.draft === 'ready' ? null : 'draft'
      break
    case 'mark-ready-for-review':
      state.draft = state.draft === 'draft' ? null : 'ready'
      break
    case 'request-reviewers': {
      for (const r of op.reviewers) {
        if (state.reviewers.remove.includes(r))
          removeFromList(state.reviewers.remove, r)
        else
          addUnique(state.reviewers.add, r)
      }
      break
    }
    case 'remove-reviewers': {
      for (const r of op.reviewers) {
        if (state.reviewers.add.includes(r))
          removeFromList(state.reviewers.add, r)
        else
          addUnique(state.reviewers.remove, r)
      }
      break
    }
    case 'approve':
    case 'request-changes':
    case 'review-comment': {
      state.review = { action: op.action, body: op.body }
      break
    }
    case 'reply-review-comment': {
      if (!state.reviewReplies.some(reply => reply.commentId === op.commentId && reply.body === op.body))
        state.reviewReplies.push({ commentId: op.commentId, body: op.body })
      break
    }
    case 'merge': {
      state.merge = {
        kind: 'merge',
        method: op.method,
        commitTitle: op.commitTitle,
        commitMessage: op.commitMessage,
      }
      break
    }
    case 'enqueue-merge': {
      state.merge = { kind: 'enqueue' }
      break
    }
  }
}

/** Keeps only the confidence entries for labels still present on the op; drops the origin when none remain. */
function withLabelOrigin(op: PendingLabelsOp, origin: PendingOpAiOrigin | null): PendingLabelsOp {
  if (!origin)
    return op
  const confidence = Object.fromEntries(Object.entries(origin.confidence).filter(([label]) => op.labels.includes(label)))
  if (Object.keys(confidence).length === 0)
    return op
  return { ...op, origin: { kind: 'ai', model: origin.model, confidence } }
}

function emit(number: number, state: ItemState): PendingOp[] {
  const ifUnchangedSince = state.ifUnchangedSince
  const baseline = state.baseline
  const withBase = <T extends PendingOp>(op: T): T => {
    let next: T = op
    if (ifUnchangedSince)
      next = { ...next, ifUnchangedSince }
    if (baseline)
      next = { ...next, baseline }
    return next
  }
  const out: PendingOp[] = []

  if (state.title != null)
    out.push(withBase({ action: 'set-title', number, title: state.title }))

  if (state.body != null)
    out.push(withBase({ action: 'set-body', number, body: state.body }))

  if (state.labels.mode === 'set') {
    out.push(withBase(withLabelOrigin({ action: 'set-labels', number, labels: [...state.labels.set] }, state.labels.origin)))
  }
  else {
    if (state.labels.add.length)
      out.push(withBase(withLabelOrigin({ action: 'add-labels', number, labels: [...state.labels.add] }, state.labels.origin)))
    if (state.labels.remove.length)
      out.push(withBase({ action: 'remove-labels', number, labels: [...state.labels.remove] }))
  }

  if (state.assignees.mode === 'set') {
    out.push(withBase({ action: 'set-assignees', number, assignees: [...state.assignees.set] }))
  }
  else {
    if (state.assignees.add.length)
      out.push(withBase({ action: 'add-assignees', number, assignees: [...state.assignees.add] }))
    if (state.assignees.remove.length)
      out.push(withBase({ action: 'remove-assignees', number, assignees: [...state.assignees.remove] }))
  }

  if (state.milestone === 'clear')
    out.push(withBase({ action: 'clear-milestone', number }))
  else if (state.milestone && 'set' in state.milestone)
    out.push(withBase({ action: 'set-milestone', number, milestone: state.milestone.set }))

  if (state.reviewers.add.length)
    out.push(withBase({ action: 'request-reviewers', number, reviewers: [...state.reviewers.add] }))
  if (state.reviewers.remove.length)
    out.push(withBase({ action: 'remove-reviewers', number, reviewers: [...state.reviewers.remove] }))

  if (state.draft === 'draft')
    out.push(withBase({ action: 'convert-to-draft', number }))
  else if (state.draft === 'ready')
    out.push(withBase({ action: 'mark-ready-for-review', number }))

  for (const body of state.extraComments)
    out.push(withBase({ action: 'add-comment', number, body }))

  for (const reply of state.reviewReplies)
    out.push(withBase({ action: 'reply-review-comment', number, commentId: reply.commentId, body: reply.body }))

  if (state.review) {
    const reviewOp: PendingReviewOp = {
      action: state.review.action,
      number,
      ...(state.review.body !== undefined ? { body: state.review.body } : {}),
    }
    out.push(withBase(reviewOp))
  }

  if (state.stateChange?.kind === 'close') {
    if (state.stateChange.body != null)
      out.push(withBase({ action: 'close-with-comment', number, body: state.stateChange.body }))
    else
      out.push(withBase({ action: 'close', number }))
  }
  else if (state.stateChange?.kind === 'reopen') {
    out.push(withBase({ action: 'reopen', number }))
  }

  if (state.lock?.lock === true)
    out.push(withBase({ action: 'lock', number, ...(state.lock.reason ? { reason: state.lock.reason } : {}) }))
  else if (state.lock?.lock === false)
    out.push(withBase({ action: 'unlock', number }))

  if (state.merge) {
    if (state.merge.kind === 'enqueue') {
      out.push(withBase({ action: 'enqueue-merge', number }))
    }
    else {
      const mergeOp: PendingMergeOp = {
        action: 'merge',
        number,
        ...(state.merge.method !== undefined ? { method: state.merge.method } : {}),
        ...(state.merge.commitTitle !== undefined ? { commitTitle: state.merge.commitTitle } : {}),
        ...(state.merge.commitMessage !== undefined ? { commitMessage: state.merge.commitMessage } : {}),
      }
      out.push(withBase(mergeOp))
    }
  }

  return out
}

/**
 * Compress a list of pending ops by merging/cancelling redundant ones per item.
 *
 * - `close` + `reopen` cancel each other.
 * - `close-with-comment("a")` + `close-with-comment("b")` keeps "b" bundled and demotes "a" to a standalone add-comment.
 * - `close-with-comment("a")` + `reopen` cancels entirely (the body is dropped — if users want to keep the comment they can add it explicitly).
 * - Adjacent `add-labels` / `remove-labels` merge; overlapping pairs cancel out.
 * - `set-title` / `set-body` / `set-labels` / `set-assignees` / `set-milestone` / `clear-milestone` follow last-write-wins.
 * - `add-comment` bodies dedupe.
 * - `lock`/`unlock` and `convert-to-draft`/`mark-ready-for-review` cancel when paired in that order.
 * - `ifUnchangedSince` is preserved as the earliest (most conservative) value across ops in the group.
 * - Repo-level label admin ops keep their order and flush pending item groups around them.
 *   `update-label` ops for the same label (including its renamed names) merge into one, and a
 *   `delete-label` cancels a pending update for that label and deletes the original name.
 *
 * Groups are emitted in the order their number first appeared in the input.
 */
export function compressOps(ops: PendingOp[]): PendingOp[] {
  const result: PendingOp[] = []
  const groups = new Map<number, { order: number, list: PendingItemOp[] }>()
  const pendingLabelUpdates: PendingLabelUpdates = []
  let order = 0

  const flushGroups = () => {
    const sorted = [...groups.entries()].sort((a, b) => a[1].order - b[1].order)
    for (const [number, { list }] of sorted) {
      const state = createEmptyState()
      const reactionOps: PendingReactionOp[] = []
      for (const op of list) {
        if (op.action === 'add-reaction' || op.action === 'remove-reaction')
          reactionOps.push(op)
        else
          applyOp(state, op)
      }
      result.push(...emit(number, state))
      result.push(...compressReactionOps(reactionOps))
    }
    groups.clear()
    order = 0
  }

  for (const op of ops) {
    if (isRepoLabelOp(op)) {
      flushGroups()
      applyRepoLabelOp(op, result, pendingLabelUpdates)
      continue
    }
    let entry = groups.get(op.number)
    if (!entry) {
      entry = { order: order++, list: [] }
      groups.set(op.number, entry)
    }
    entry.list.push(op)
  }
  flushGroups()
  return result
}

type PendingLabelUpdates = Array<{ op: PendingUpdateLabelOp, originalName: string, aliases: Set<string> }>

/** Appends a repo-level label op, folding repeated updates of the same label and deletes of a pending update. */
function applyRepoLabelOp(op: PendingRepoLabelOp, result: PendingOp[], pendingLabelUpdates: PendingLabelUpdates): void {
  if (op.action === 'update-label') {
    const existing = pendingLabelUpdates.find(update => update.aliases.has(op.name))
    if (existing) {
      if (op.newName !== undefined)
        existing.op.newName = op.newName
      if (op.color !== undefined)
        existing.op.color = op.color
      if (op.description !== undefined)
        existing.op.description = op.description
      if (existing.op.newName === existing.originalName)
        delete existing.op.newName
      existing.aliases.add(op.name)
      if (existing.op.newName !== undefined)
        existing.aliases.add(existing.op.newName)
      return
    }
    const copy: PendingUpdateLabelOp = { ...op }
    const aliases = new Set<string>([copy.name])
    if (copy.newName !== undefined)
      aliases.add(copy.newName)
    result.push(copy)
    pendingLabelUpdates.push({ op: copy, originalName: copy.name, aliases })
    return
  }
  if (op.action === 'delete-label') {
    const existingIndex = pendingLabelUpdates.findIndex(update => update.aliases.has(op.name))
    const existing = existingIndex >= 0 ? pendingLabelUpdates[existingIndex] : undefined
    if (existing) {
      pendingLabelUpdates.splice(existingIndex, 1)
      const resultIndex = result.indexOf(existing.op)
      if (resultIndex >= 0)
        result.splice(resultIndex, 1)
      result.push({ action: 'delete-label', name: existing.originalName })
      return
    }
  }
  result.push(op)
}

/**
 * Dedupe and cancel reaction ops within a single item. Same (action, reaction,
 * target) is collapsed to one; opposite actions on the same (reaction, target)
 * cancel out, leaving GitHub state untouched.
 */
function compressReactionOps(ops: PendingReactionOp[]): PendingReactionOp[] {
  function targetKey(op: PendingReactionOp): string {
    const t = op.target
    if (!t || t.kind === 'item')
      return 'item:'
    if (t.kind === 'comment')
      return `comment:${t.commentId}`
    return `review:${t.reviewId}`
  }

  type Status = 'add' | 'remove'
  const status = new Map<string, Status>()
  const opByKey = new Map<string, PendingReactionOp>()
  const order: string[] = []

  for (const op of ops) {
    const key = `${op.reaction}|${targetKey(op)}`
    const next: Status = op.action === 'add-reaction' ? 'add' : 'remove'
    const prev = status.get(key)
    if (prev === next)
      continue
    if (prev && prev !== next) {
      status.delete(key)
      opByKey.delete(key)
      const idx = order.indexOf(key)
      if (idx >= 0)
        order.splice(idx, 1)
      continue
    }
    status.set(key, next)
    opByKey.set(key, op)
    order.push(key)
  }

  return order.map(k => opByKey.get(k)!)
}
