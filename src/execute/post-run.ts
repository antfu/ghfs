import type { ExecutionResult } from '../types/execution'
import type { SyncState } from '../types/sync-state'

const LABEL_ADMIN_ACTIONS = new Set(['create-label', 'update-label', 'delete-label'])

export interface PostRunSyncPlan {
  /** Item numbers that need a targeted sync after applied ops. */
  numbers: number[]
  /** Refresh the repo snapshot (labels/milestones metadata) even when no items changed. */
  refreshRepository: boolean
}

/** Resolves which local items and repo snapshot need refreshing after applied ops. */
export function planPostRunSync(result: ExecutionResult, syncState: SyncState): PostRunSyncPlan {
  const numbers = new Set<number>()
  let refreshRepository = false

  for (const detail of result.details) {
    if (detail.status !== 'applied' && detail.status !== 'satisfied')
      continue
    if (typeof detail.number === 'number')
      numbers.add(detail.number)
    if (!LABEL_ADMIN_ACTIONS.has(detail.action))
      continue
    refreshRepository = true
    const labelNames = new Set<string>()
    if (detail.label)
      labelNames.add(detail.label.toLowerCase())
    if (detail.previousLabel)
      labelNames.add(detail.previousLabel.toLowerCase())
    if (labelNames.size === 0)
      continue
    for (const item of Object.values(syncState.items)) {
      if (item.data.item.labels.some(label => labelNames.has(label.toLowerCase())))
        numbers.add(item.number)
    }
  }

  return {
    numbers: [...numbers].sort((a, b) => a - b),
    refreshRepository,
  }
}
