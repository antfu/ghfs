import type { OperationBaselineItem, OperationBaselineReference, PendingOp } from '../execute/types'
import type { ProviderItemSnapshot, RepositoryProvider } from '../types/provider'
import { isRepoLabelOp } from '../execute/types'

export type OperationPreflightResult
  = | { status: 'ok' }
    | { status: 'needs-confirmation', message: string, changes: string[] }

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length)
    return false
  const set = new Set(a)
  return b.every(value => set.has(value))
}

function snapshotHasItemFields(snapshot: ProviderItemSnapshot): boolean {
  return snapshot.title !== undefined
    || snapshot.state !== undefined
    || snapshot.labels !== undefined
    || snapshot.assignees !== undefined
    || snapshot.milestone !== undefined
    || snapshot.isDraft !== undefined
    || snapshot.merged !== undefined
}

function compareItem(baseline: OperationBaselineItem | undefined, snapshot: ProviderItemSnapshot): string[] {
  if (!baseline)
    return []
  const changes: string[] = []
  if (!snapshotHasItemFields(snapshot))
    return changes
  if (baseline.title !== undefined && snapshot.title !== undefined && baseline.title !== snapshot.title)
    changes.push('title')
  if (baseline.state !== undefined && snapshot.state !== undefined && baseline.state !== snapshot.state)
    changes.push('state')
  if (baseline.labels !== undefined && snapshot.labels !== undefined && !sameStringSet(baseline.labels, snapshot.labels))
    changes.push('labels')
  if (baseline.assignees !== undefined && snapshot.assignees !== undefined && !sameStringSet(baseline.assignees, snapshot.assignees))
    changes.push('assignees')
  if (baseline.milestone !== undefined && snapshot.milestone !== undefined && baseline.milestone !== snapshot.milestone)
    changes.push('milestone')
  if (baseline.isDraft !== undefined && snapshot.isDraft !== undefined && baseline.isDraft !== snapshot.isDraft)
    changes.push('draft')
  if (baseline.merged !== undefined && snapshot.merged !== undefined && baseline.merged !== snapshot.merged)
    changes.push('merged')
  if (baseline.updatedAt !== undefined && snapshot.updatedAt !== null && snapshot.updatedAt !== undefined && baseline.updatedAt !== snapshot.updatedAt && changes.length === 0)
    changes.push('updated_at')
  return changes
}

function compareReference(baseline: OperationBaselineReference, snapshot: ProviderItemSnapshot): string[] {
  const changes: string[] = []
  if (baseline.state !== undefined && snapshot.state !== undefined && baseline.state !== snapshot.state)
    changes.push('state')
  if (baseline.merged !== undefined && snapshot.merged !== undefined && baseline.merged !== snapshot.merged)
    changes.push('merged')
  if (baseline.isDraft !== undefined && snapshot.isDraft !== undefined && baseline.isDraft !== snapshot.isDraft)
    changes.push('draft')
  return changes
}

export async function preflightOperation(provider: RepositoryProvider, op: PendingOp): Promise<OperationPreflightResult> {
  if (isRepoLabelOp(op) || !op.baseline)
    return { status: 'ok' }

  const changes: string[] = []
  const details: string[] = []

  if (op.baseline.item) {
    const snapshot = await provider.fetchItemSnapshot(op.number)
    const itemChanges = compareItem(op.baseline.item, snapshot)
    if (itemChanges.length) {
      changes.push(...itemChanges.map(change => `#${op.number}.${change}`))
      details.push(`#${op.number} changed: ${itemChanges.join(', ')}`)
    }
  }

  for (const reference of op.baseline.references ?? []) {
    const snapshot = await provider.fetchItemSnapshot(reference.number)
    const refChanges = compareReference(reference, snapshot)
    if (refChanges.length) {
      changes.push(...refChanges.map(change => `#${reference.number}.${change}`))
      details.push(`#${reference.number} changed: ${refChanges.join(', ')}`)
    }
  }

  if (changes.length) {
    return {
      status: 'needs-confirmation',
      changes,
      message: `Remote state changed since this operation was created: ${details.join('; ')}`,
    }
  }
  return { status: 'ok' }
}
