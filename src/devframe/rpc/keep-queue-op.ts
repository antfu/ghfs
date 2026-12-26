import { defineRpcFunction } from 'devframe'
import { keepQueueOp as keepQueueOpImpl } from '../../server/queue-writer'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const keepQueueOp = defineRpcFunction({
  name: 'ghfs:keep-queue-op',
  type: 'action',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string, id: string) => {
        const p = requireProject(registry, projectId)
        return keepQueueOpImpl({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
        }, id)
      },
    }
  },
})
