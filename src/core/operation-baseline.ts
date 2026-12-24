import type { OperationBaseline, OperationBaselineItem, OperationBaselineReference, PendingOp } from '../execute/types'
import type { SyncItemState, SyncState } from '../types/sync-state'
import { isRepoLabelOp } from '../execute/types'

function itemBaselineFromState(item: {
  title: string
  state: 'open' | 'closed'
  labels: string[]
  assignees: string[]
  milestone: string | null
  updatedAt: string
}): OperationBaselineItem {
  return {
    title: item.title,
    state: item.state,
    labels: [...item.labels],
    assignees: [...item.assignees],
    milestone: item.milestone,
    updatedAt: item.updatedAt,
  }
}

function extractReferencedNumbers(op: PendingOp): number[] {
  const texts: string[] = []
  for (const value of Object.values(op)) {
    if (typeof value === 'string')
      texts.push(value)
  }
  const numbers = new Set<number>()
  for (const text of texts) {
    for (const match of text.matchAll(/(?:^|\s)#(\d+)\b/g)) {
      const number = Number(match[1])
      if (Number.isInteger(number) && number > 0)
        numbers.add(number)
    }
  }
  return [...numbers].sort((a, b) => a - b)
}

function referenceBaseline(number: number, tracked: SyncItemState | undefined): OperationBaselineReference {
  return {
    number,
    ...(tracked ? { updatedAt: tracked.data.item.updatedAt, state: tracked.data.item.state } : {}),
    ...(tracked?.data.pull ? { merged: tracked.data.pull.merged, isDraft: tracked.data.pull.isDraft } : {}),
  }
}

export function createBaselineForTrackedItem(tracked: SyncItemState, capturedAt = new Date().toISOString()): OperationBaseline {
  const baseline: OperationBaseline = {
    capturedAt,
    item: {
      ...itemBaselineFromState(tracked.data.item),
      ...(tracked.data.pull ? { merged: tracked.data.pull.merged, isDraft: tracked.data.pull.isDraft } : {}),
    },
  }
  return baseline
}

export function createOperationBaseline(op: PendingOp, syncState: SyncState, capturedAt = new Date().toISOString()): OperationBaseline | undefined {
  if (isRepoLabelOp(op))
    return undefined
  const target = syncState.items[String(op.number)]
  const references = extractReferencedNumbers(op)
    .filter(number => number !== op.number)
    .map(number => referenceBaseline(number, syncState.items[String(number)]))
  if (!target && references.length === 0)
    return undefined
  return {
    capturedAt,
    ...(target
      ? {
          item: {
            ...itemBaselineFromState(target.data.item),
            ...(target.data.pull ? { merged: target.data.pull.merged, isDraft: target.data.pull.isDraft } : {}),
          },
        }
      : {}),
    ...(references.length ? { references } : {}),
  }
}

export function baselineForOpAfterOwnWrite(op: PendingOp, snapshot: {
  number: number
  title?: string
  state?: 'open' | 'closed'
  labels?: string[]
  assignees?: string[]
  milestone?: string | null
  updatedAt?: string | null
  isDraft?: boolean
  merged?: boolean
}): OperationBaseline | undefined {
  if (isRepoLabelOp(op))
    return undefined
  if (snapshot.number !== op.number)
    return op.baseline
  return {
    capturedAt: new Date().toISOString(),
    item: {
      ...(snapshot.title !== undefined ? { title: snapshot.title } : {}),
      ...(snapshot.state !== undefined ? { state: snapshot.state } : {}),
      ...(snapshot.labels !== undefined ? { labels: snapshot.labels } : {}),
      ...(snapshot.assignees !== undefined ? { assignees: snapshot.assignees } : {}),
      ...(snapshot.milestone !== undefined ? { milestone: snapshot.milestone } : {}),
      ...(snapshot.updatedAt ? { updatedAt: snapshot.updatedAt } : {}),
      ...(snapshot.isDraft !== undefined ? { isDraft: snapshot.isDraft } : {}),
      ...(snapshot.merged !== undefined ? { merged: snapshot.merged } : {}),
    },
    ...(op.baseline?.references ? { references: op.baseline.references } : {}),
  }
}
