import type { MergeMethod, PendingItemOp, PendingLabelsOp, PendingLockOp, PendingMergeOp, PendingOp, PendingOpAiOrigin, PendingReactionOp, PendingRepoLabelOp, PendingReviewOp, PendingUpdateLabelOp } from './types'
import { isRepoLabelOp } from './types'

type LockReason = PendingLockOp['reason']
type ReviewKind = PendingReviewOp['action']

export interface CompressedOp {
  op: PendingOp
  /** Indices of the input ops that contributed to this compressed op. */
  origins: number[]
}

interface TrackedValue<T> {
  value: T
  origins: Set<number>
}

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
  set: Array<TrackedValue<string>>
  add: Array<TrackedValue<string>>
  remove: Array<TrackedValue<string>>
  /** Every label op origin in this item group; a `set-labels` supersedes all of them. */
  allOrigins: Set<number>
  /** Model attribution for the labels that were suggested by AI; human edits keep it for the labels they didn't touch. */
  origin: PendingOpAiOrigin | null
}

interface AssigneeChanges {
  mode: 'set' | 'delta'
  set: Array<TrackedValue<string>>
  add: Array<TrackedValue<string>>
  remove: Array<TrackedValue<string>>
  allOrigins: Set<number>
}

interface ReviewerChanges {
  add: Array<TrackedValue<string>>
  remove: Array<TrackedValue<string>>
}

interface StateChange {
  kind: 'close'
  body?: string
  /** Origins that contributed the bundled comment body (kept separate from pure close origins so demotion stays disjoint). */
  bodyOrigins?: Set<number>
  origins: Set<number>
}

interface ItemState {
  title: TrackedValue<string> | null
  titleOrigins: Set<number>
  body: TrackedValue<string> | null
  bodyOrigins: Set<number>
  stateChange: StateChange | { kind: 'reopen', origins: Set<number> } | null
  extraComments: Array<TrackedValue<string>>
  labels: LabelChanges
  assignees: AssigneeChanges
  reviewers: ReviewerChanges
  milestone: { value: { set: string | number } | 'clear', origins: Set<number> } | null
  milestoneOrigins: Set<number>
  lock: { value: { lock: true, reason?: LockReason } | { lock: false }, origins: Set<number> } | null
  lockOrigins: Set<number>
  draft: { value: 'draft' | 'ready', origins: Set<number> } | null
  draftOrigins: Set<number>
  reviewReplies: Array<TrackedValue<{ commentId: number, body: string }>>
  review: (ReviewChange & { origins: Set<number> }) | null
  reviewOrigins: Set<number>
  merge: (MergeChange & { origins: Set<number> }) | null
  mergeOrigins: Set<number>
}

function createEmptyState(): ItemState {
  return {
    title: null,
    titleOrigins: new Set(),
    body: null,
    bodyOrigins: new Set(),
    stateChange: null,
    extraComments: [],
    labels: { mode: 'delta', set: [], add: [], remove: [], allOrigins: new Set(), origin: null },
    assignees: { mode: 'delta', set: [], add: [], remove: [], allOrigins: new Set() },
    reviewers: { add: [], remove: [] },
    milestone: null,
    milestoneOrigins: new Set(),
    lock: null,
    lockOrigins: new Set(),
    draft: null,
    draftOrigins: new Set(),
    reviewReplies: [],
    review: null,
    reviewOrigins: new Set(),
    merge: null,
    mergeOrigins: new Set(),
  }
}

function addOrigin(set: Set<number>, origin: number): void {
  set.add(origin)
}

function addTrackedValue<T>(list: Array<TrackedValue<T>>, value: T, origin: number, same: (a: T, b: T) => boolean = Object.is): TrackedValue<T> {
  const existing = list.find(item => same(item.value, value))
  if (existing) {
    existing.origins.add(origin)
    return existing
  }
  const entry: TrackedValue<T> = { value, origins: new Set([origin]) }
  list.push(entry)
  return entry
}

function removeTrackedValue<T>(list: Array<TrackedValue<T>>, value: T): Array<TrackedValue<T>> {
  return list.filter(item => item.value !== value)
}

function findTrackedValue<T>(list: Array<TrackedValue<T>>, value: T): TrackedValue<T> | undefined {
  return list.find(item => item.value === value)
}

function mergeAiOrigin(current: PendingOpAiOrigin | null, next: PendingOpAiOrigin | undefined): PendingOpAiOrigin | null {
  if (!next)
    return current
  return { kind: 'ai', model: next.model, confidence: { ...current?.confidence, ...next.confidence } }
}

function mergeOrigins(...sets: Array<Set<number> | undefined>): Set<number> {
  const out = new Set<number>()
  for (const set of sets) {
    if (!set)
      continue
    for (const value of set)
      out.add(value)
  }
  return out
}

function applyOp(state: ItemState, op: PendingItemOp, origin: number): void {
  switch (op.action) {
    case 'close': {
      if (state.stateChange?.kind === 'reopen') {
        // reopen + close → cancel (net no-op)
        state.stateChange = null
        break
      }
      const previous = state.stateChange?.kind === 'close' ? state.stateChange : undefined
      const body = previous?.body
      state.stateChange = {
        kind: 'close',
        ...(body ? { body, ...(previous?.bodyOrigins ? { bodyOrigins: previous.bodyOrigins } : {}) } : {}),
        origins: mergeOrigins(previous?.origins, new Set([origin])),
      }
      break
    }
    case 'reopen': {
      if (state.stateChange?.kind === 'close') {
        // close (optionally bundled) + reopen → cancel; the body is dropped
        state.stateChange = null
        break
      }
      const previousOrigins = state.stateChange?.kind === 'reopen' ? state.stateChange.origins : undefined
      state.stateChange = { kind: 'reopen', origins: mergeOrigins(previousOrigins, new Set([origin])) }
      break
    }
    case 'close-with-comment': {
      if (state.stateChange?.kind === 'reopen') {
        // reopen + close-with-comment → cancel state change but keep the comment
        addTrackedValue(state.extraComments, op.body, origin)
        state.stateChange = null
        break
      }
      const previous = state.stateChange?.kind === 'close' ? state.stateChange : undefined
      if (previous?.body && previous.body !== op.body) {
        // Demote the previous body and move only its comment origins with it, so the
        // compressed outputs have disjoint origin sets even when split across ops.
        const demotedOrigins = previous.bodyOrigins ?? previous.origins
        for (const previousOrigin of demotedOrigins)
          addTrackedValue(state.extraComments, previous.body, previousOrigin)
        const origins = new Set(previous.origins)
        for (const previousOrigin of demotedOrigins)
          origins.delete(previousOrigin)
        origins.add(origin)
        state.stateChange = {
          kind: 'close',
          body: op.body,
          bodyOrigins: new Set([origin]),
          origins,
        }
        break
      }
      if (previous?.body === op.body) {
        const origins = new Set(previous.origins)
        origins.add(origin)
        const bodyOrigins = new Set(previous.bodyOrigins ?? [])
        bodyOrigins.add(origin)
        state.stateChange = {
          kind: 'close',
          body: op.body,
          bodyOrigins,
          origins,
        }
        break
      }
      const origins = previous ? new Set(previous.origins) : new Set<number>()
      origins.add(origin)
      state.stateChange = {
        kind: 'close',
        body: op.body,
        bodyOrigins: new Set([origin]),
        origins,
      }
      break
    }
    case 'set-title':
      addOrigin(state.titleOrigins, origin)
      state.title = { value: op.title, origins: state.titleOrigins }
      break
    case 'set-body':
      addOrigin(state.bodyOrigins, origin)
      state.body = { value: op.body, origins: state.bodyOrigins }
      break
    case 'add-comment': {
      if (state.stateChange?.kind === 'close' && state.stateChange.body === op.body) {
        state.stateChange.origins.add(origin)
        if (state.stateChange.bodyOrigins)
          state.stateChange.bodyOrigins.add(origin)
        else
          state.stateChange.bodyOrigins = new Set([origin])
        break
      }
      addTrackedValue(state.extraComments, op.body, origin)
      break
    }
    case 'add-labels': {
      state.labels.origin = mergeAiOrigin(state.labels.origin, op.origin)
      state.labels.allOrigins.add(origin)
      if (state.labels.mode === 'set') {
        for (const l of op.labels)
          addTrackedValue(state.labels.set, l, origin)
      }
      else {
        for (const l of op.labels) {
          if (findTrackedValue(state.labels.remove, l)) {
            state.labels.remove = removeTrackedValue(state.labels.remove, l)
          }
          else {
            addTrackedValue(state.labels.add, l, origin)
          }
        }
      }
      break
    }
    case 'remove-labels': {
      state.labels.allOrigins.add(origin)
      if (state.labels.mode === 'set') {
        state.labels.set = state.labels.set.filter(item => !op.labels.includes(item.value))
      }
      else {
        for (const l of op.labels) {
          if (findTrackedValue(state.labels.add, l)) {
            state.labels.add = removeTrackedValue(state.labels.add, l)
          }
          else {
            addTrackedValue(state.labels.remove, l, origin)
          }
        }
      }
      break
    }
    case 'set-labels':
      state.labels.allOrigins.add(origin)
      state.labels = {
        mode: 'set',
        set: op.labels.map(label => ({ value: label, origins: new Set([origin]) })),
        add: [],
        remove: [],
        allOrigins: state.labels.allOrigins,
        origin: op.origin ?? null,
      }
      break
    case 'add-assignees': {
      state.assignees.allOrigins.add(origin)
      if (state.assignees.mode === 'set') {
        for (const a of op.assignees)
          addTrackedValue(state.assignees.set, a, origin)
      }
      else {
        for (const a of op.assignees) {
          if (findTrackedValue(state.assignees.remove, a)) {
            state.assignees.remove = removeTrackedValue(state.assignees.remove, a)
          }
          else {
            addTrackedValue(state.assignees.add, a, origin)
          }
        }
      }
      break
    }
    case 'remove-assignees': {
      state.assignees.allOrigins.add(origin)
      if (state.assignees.mode === 'set') {
        state.assignees.set = state.assignees.set.filter(item => !op.assignees.includes(item.value))
      }
      else {
        for (const a of op.assignees) {
          if (findTrackedValue(state.assignees.add, a)) {
            state.assignees.add = removeTrackedValue(state.assignees.add, a)
          }
          else {
            addTrackedValue(state.assignees.remove, a, origin)
          }
        }
      }
      break
    }
    case 'set-assignees':
      state.assignees.allOrigins.add(origin)
      state.assignees = {
        mode: 'set',
        set: op.assignees.map(assignee => ({ value: assignee, origins: new Set([origin]) })),
        add: [],
        remove: [],
        allOrigins: state.assignees.allOrigins,
      }
      break
    case 'set-milestone':
      state.milestoneOrigins.add(origin)
      state.milestone = { value: { set: op.milestone }, origins: state.milestoneOrigins }
      break
    case 'clear-milestone':
      state.milestoneOrigins.add(origin)
      state.milestone = { value: 'clear', origins: state.milestoneOrigins }
      break
    case 'lock':
      state.lockOrigins.add(origin)
      state.lock = { value: { lock: true, ...(op.reason ? { reason: op.reason } : {}) }, origins: state.lockOrigins }
      break
    case 'unlock':
      state.lockOrigins.add(origin)
      state.lock = state.lock?.value.lock === true
        ? null
        : { value: { lock: false }, origins: state.lockOrigins }
      break
    case 'convert-to-draft':
      state.draftOrigins.add(origin)
      state.draft = state.draft?.value === 'ready'
        ? null
        : { value: 'draft', origins: state.draftOrigins }
      break
    case 'mark-ready-for-review':
      state.draftOrigins.add(origin)
      state.draft = state.draft?.value === 'draft'
        ? null
        : { value: 'ready', origins: state.draftOrigins }
      break
    case 'request-reviewers': {
      for (const r of op.reviewers) {
        if (findTrackedValue(state.reviewers.remove, r)) {
          state.reviewers.remove = removeTrackedValue(state.reviewers.remove, r)
        }
        else {
          addTrackedValue(state.reviewers.add, r, origin)
        }
      }
      break
    }
    case 'remove-reviewers': {
      for (const r of op.reviewers) {
        if (findTrackedValue(state.reviewers.add, r)) {
          state.reviewers.add = removeTrackedValue(state.reviewers.add, r)
        }
        else {
          addTrackedValue(state.reviewers.remove, r, origin)
        }
      }
      break
    }
    case 'approve':
    case 'request-changes':
    case 'review-comment': {
      state.reviewOrigins.add(origin)
      state.review = {
        action: op.action,
        ...(op.body !== undefined ? { body: op.body } : {}),
        origins: state.reviewOrigins,
      }
      break
    }
    case 'reply-review-comment': {
      addTrackedValue(
        state.reviewReplies,
        { commentId: op.commentId, body: op.body },
        origin,
        (a, b) => a.commentId === b.commentId && a.body === b.body,
      )
      break
    }
    case 'merge': {
      state.mergeOrigins.add(origin)
      state.merge = {
        kind: 'merge',
        method: op.method,
        commitTitle: op.commitTitle,
        commitMessage: op.commitMessage,
        origins: state.mergeOrigins,
      }
      break
    }
    case 'enqueue-merge': {
      state.mergeOrigins.add(origin)
      state.merge = { kind: 'enqueue', origins: state.mergeOrigins }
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

function entry(op: PendingOp, origins: Set<number>): CompressedOp {
  return { op, origins: [...origins] }
}

function emit(number: number, state: ItemState): CompressedOp[] {
  const out: CompressedOp[] = []

  if (state.title != null)
    out.push(entry({ action: 'set-title', number, title: state.title.value }, state.title.origins))

  if (state.body != null)
    out.push(entry({ action: 'set-body', number, body: state.body.value }, state.body.origins))

  if (state.labels.mode === 'set') {
    const origins = mergeOrigins(state.labels.allOrigins, ...state.labels.set.map(item => item.origins))
    out.push(entry(withLabelOrigin({ action: 'set-labels', number, labels: state.labels.set.map(item => item.value) }, state.labels.origin), origins))
  }
  else {
    if (state.labels.add.length) {
      const origins = mergeOrigins(...state.labels.add.map(item => item.origins))
      out.push(entry(withLabelOrigin({ action: 'add-labels', number, labels: state.labels.add.map(item => item.value) }, state.labels.origin), origins))
    }
    if (state.labels.remove.length) {
      const origins = mergeOrigins(...state.labels.remove.map(item => item.origins))
      out.push(entry({ action: 'remove-labels', number, labels: state.labels.remove.map(item => item.value) }, origins))
    }
  }

  if (state.assignees.mode === 'set') {
    const origins = mergeOrigins(state.assignees.allOrigins, ...state.assignees.set.map(item => item.origins))
    out.push(entry({ action: 'set-assignees', number, assignees: state.assignees.set.map(item => item.value) }, origins))
  }
  else {
    if (state.assignees.add.length) {
      const origins = mergeOrigins(...state.assignees.add.map(item => item.origins))
      out.push(entry({ action: 'add-assignees', number, assignees: state.assignees.add.map(item => item.value) }, origins))
    }
    if (state.assignees.remove.length) {
      const origins = mergeOrigins(...state.assignees.remove.map(item => item.origins))
      out.push(entry({ action: 'remove-assignees', number, assignees: state.assignees.remove.map(item => item.value) }, origins))
    }
  }

  if (state.milestone) {
    out.push(entry(
      state.milestone.value === 'clear'
        ? { action: 'clear-milestone', number }
        : { action: 'set-milestone', number, milestone: state.milestone.value.set },
      state.milestone.origins,
    ))
  }

  if (state.reviewers.add.length) {
    const origins = mergeOrigins(...state.reviewers.add.map(item => item.origins))
    out.push(entry({ action: 'request-reviewers', number, reviewers: state.reviewers.add.map(item => item.value) }, origins))
  }
  if (state.reviewers.remove.length) {
    const origins = mergeOrigins(...state.reviewers.remove.map(item => item.origins))
    out.push(entry({ action: 'remove-reviewers', number, reviewers: state.reviewers.remove.map(item => item.value) }, origins))
  }

  if (state.draft) {
    out.push(entry(
      state.draft.value === 'draft'
        ? { action: 'convert-to-draft', number }
        : { action: 'mark-ready-for-review', number },
      state.draft.origins,
    ))
  }

  for (const comment of state.extraComments)
    out.push(entry({ action: 'add-comment', number, body: comment.value }, comment.origins))

  for (const reply of state.reviewReplies)
    out.push(entry({ action: 'reply-review-comment', number, commentId: reply.value.commentId, body: reply.value.body }, reply.origins))

  if (state.review) {
    const reviewOp: PendingReviewOp = {
      action: state.review.action,
      number,
      ...(state.review.body !== undefined ? { body: state.review.body } : {}),
    }
    out.push(entry(reviewOp, state.review.origins))
  }

  if (state.stateChange?.kind === 'close') {
    if (state.stateChange.body != null)
      out.push(entry({ action: 'close-with-comment', number, body: state.stateChange.body }, state.stateChange.origins))
    else
      out.push(entry({ action: 'close', number }, state.stateChange.origins))
  }
  else if (state.stateChange?.kind === 'reopen') {
    out.push(entry({ action: 'reopen', number }, state.stateChange.origins))
  }

  if (state.lock) {
    out.push(entry(
      state.lock.value.lock
        ? { action: 'lock', number, ...(state.lock.value.reason ? { reason: state.lock.value.reason } : {}) }
        : { action: 'unlock', number },
      state.lock.origins,
    ))
  }

  if (state.merge) {
    if (state.merge.kind === 'enqueue') {
      out.push(entry({ action: 'enqueue-merge', number }, state.merge.origins))
    }
    else {
      const mergeOp: PendingMergeOp = {
        action: 'merge',
        number,
        ...(state.merge.method !== undefined ? { method: state.merge.method } : {}),
        ...(state.merge.commitTitle !== undefined ? { commitTitle: state.merge.commitTitle } : {}),
        ...(state.merge.commitMessage !== undefined ? { commitMessage: state.merge.commitMessage } : {}),
      }
      out.push(entry(mergeOp, state.merge.origins))
    }
  }

  return out
}

type PendingLabelUpdates = Array<{ entry: CompressedOp, originalName: string, aliases: Set<string> }>

/** Appends a repo-level label op, folding repeated updates of the same label and deletes of a pending update. */
function applyRepoLabelOp(op: PendingRepoLabelOp, origin: number, result: CompressedOp[], pendingLabelUpdates: PendingLabelUpdates): void {
  if (op.action === 'update-label') {
    const existing = pendingLabelUpdates.find(update => update.aliases.has(op.name))
    if (existing) {
      const target = existing.entry.op as PendingUpdateLabelOp
      if (op.newName !== undefined)
        target.newName = op.newName
      if (op.color !== undefined)
        target.color = op.color
      if (op.description !== undefined)
        target.description = op.description
      if (target.newName === existing.originalName)
        delete target.newName
      existing.entry.origins.push(origin)
      existing.aliases.add(op.name)
      if (target.newName !== undefined)
        existing.aliases.add(target.newName)
      return
    }
    const copied: PendingUpdateLabelOp = { ...op }
    const aliasSet = new Set<string>([copied.name])
    if (copied.newName !== undefined)
      aliasSet.add(copied.newName)
    const compressed: CompressedOp = { op: copied, origins: [origin] }
    result.push(compressed)
    pendingLabelUpdates.push({ entry: compressed, originalName: copied.name, aliases: aliasSet })
    return
  }
  if (op.action === 'delete-label') {
    const existingIndex = pendingLabelUpdates.findIndex(update => update.aliases.has(op.name))
    const existing = existingIndex >= 0 ? pendingLabelUpdates[existingIndex] : undefined
    if (existing) {
      pendingLabelUpdates.splice(existingIndex, 1)
      const resultIndex = result.indexOf(existing.entry)
      if (resultIndex >= 0)
        result.splice(resultIndex, 1)
      result.push({ op: { action: 'delete-label', name: existing.originalName }, origins: [...existing.entry.origins, origin] })
      return
    }
  }
  result.push({ op, origins: [origin] })
}

/**
 * Dedupe and cancel reaction ops within a single item. Same (action, reaction,
 * target) is collapsed to one; opposite actions on the same (reaction, target)
 * cancel out, leaving GitHub state untouched.
 */
function compressReactionOps(ops: Array<{ op: PendingReactionOp, origin: number }>): CompressedOp[] {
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
  const entryByKey = new Map<string, { op: PendingReactionOp, origins: Set<number> }>()
  const order: string[] = []

  for (const { op, origin } of ops) {
    const key = `${op.reaction}|${targetKey(op)}`
    const next: Status = op.action === 'add-reaction' ? 'add' : 'remove'
    const prev = status.get(key)
    if (prev === next) {
      entryByKey.get(key)?.origins.add(origin)
      continue
    }
    if (prev && prev !== next) {
      status.delete(key)
      entryByKey.delete(key)
      const idx = order.indexOf(key)
      if (idx >= 0)
        order.splice(idx, 1)
      continue
    }
    status.set(key, next)
    entryByKey.set(key, { op, origins: new Set([origin]) })
    order.push(key)
  }

  return order.map((key) => {
    const item = entryByKey.get(key)!
    return { op: item.op, origins: [...item.origins] }
  })
}

/**
 * Compress pending ops by merging/cancelling redundant ones per item, keeping
 * track of which input ops contributed to each emitted op.
 *
 * Groups are emitted in the order their number first appeared in the input.
 */
export function compressOpsWithOrigins(ops: PendingOp[]): CompressedOp[] {
  const result: CompressedOp[] = []
  const groups = new Map<number, { order: number, list: Array<{ op: PendingItemOp, origin: number }> }>()
  const pendingLabelUpdates: PendingLabelUpdates = []
  let order = 0

  const flushGroups = () => {
    const sorted = [...groups.entries()].sort((a, b) => a[1].order - b[1].order)
    for (const [number, { list }] of sorted) {
      const state = createEmptyState()
      const reactionOps: Array<{ op: PendingReactionOp, origin: number }> = []
      for (const { op, origin } of list) {
        if (op.action === 'add-reaction' || op.action === 'remove-reaction')
          reactionOps.push({ op, origin })
        else
          applyOp(state, op, origin)
      }
      result.push(...emit(number, state))
      result.push(...compressReactionOps(reactionOps))
    }
    groups.clear()
    order = 0
  }

  for (const [origin, op] of ops.entries()) {
    if (isRepoLabelOp(op)) {
      flushGroups()
      applyRepoLabelOp(op, origin, result, pendingLabelUpdates)
      continue
    }
    let group = groups.get(op.number)
    if (!group) {
      group = { order: order++, list: [] }
      groups.set(op.number, group)
    }
    group.list.push({ op, origin })
  }
  flushGroups()
  return result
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
 * - Repo-level label admin ops keep their order and flush pending item groups around them.
 *   `update-label` ops for the same label (including its renamed names) merge into one, and a
 *   `delete-label` cancels a pending update for that label and deletes the original name.
 *
 * Groups are emitted in the order their number first appeared in the input.
 */
export function compressOps(ops: PendingOp[]): PendingOp[] {
  return compressOpsWithOrigins(ops).map(item => item.op)
}
