import type { SourceConflictChoice } from '../../core/source-conflicts'
import { defineRpcFunction } from 'devframe'
import { resolveSourceConflict as resolveSourceConflictImpl } from '../../server/queue-writer'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const resolveSourceConflict = defineRpcFunction({
  name: 'ghfs:resolve-source-conflict',
  type: 'action',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string, groupId: string, choice: SourceConflictChoice) => {
        const p = requireProject(registry, projectId)
        return resolveSourceConflictImpl({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
        }, groupId, choice)
      },
    }
  },
})
