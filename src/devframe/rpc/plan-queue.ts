import type { QueuePlan } from '../../core/queue-plan'
import { defineRpcFunction } from 'devframe'
import { deriveQueuePlan, planQueueOnline } from '../../core/queue-plan'
import { loadObservedQueueState } from '../../server/queue-reader'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export interface PlanQueueOptions {
  entryIds?: string[]
  online?: boolean
}

function filterPlan(plan: QueuePlan, entryIds: string[] | undefined): QueuePlan {
  if (!entryIds?.length)
    return plan
  const wanted = new Set(entryIds)
  const items = plan.items.filter(item => wanted.has(item.entryId))
  const selectedIndexes = new Set(items.map(item => item.entryIndex))
  return {
    ...plan,
    items,
    sourceConflicts: plan.sourceConflicts.filter(group => group.entryIndexes.some(index => selectedIndexes.has(index))),
  }
}

export const planQueue = defineRpcFunction({
  name: 'ghfs:plan-queue',
  type: 'action',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string, options: PlanQueueOptions = {}): Promise<QueuePlan> => {
        const p = requireProject(registry, projectId)
        if (options.online) {
          const provider = await p.getProvider()
          if (provider) {
            return await planQueueOnline({
              provider,
              storageDirAbsolute: p.storageDirAbsolute,
              executeFilePath: p.executeFilePath,
              entryIds: options.entryIds,
            })
          }
        }
        const queue = await loadObservedQueueState({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
        })
        return filterPlan(deriveQueuePlan(queue), options.entryIds)
      },
    }
  },
})
