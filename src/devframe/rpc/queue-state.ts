import { defineRpcFunction } from 'devframe'
import { loadObservedQueueState } from '../../server/queue-reader'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const queueState = defineRpcFunction({
  name: 'ghfs:queue-state',
  type: 'query',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string) => {
        const p = requireProject(registry, projectId)
        return loadObservedQueueState({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
        })
      },
    }
  },
})
