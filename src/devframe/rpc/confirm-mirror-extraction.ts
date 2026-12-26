import type { MirrorExtractionCandidate } from '../../core/mirror-extractions'
import { defineRpcFunction } from 'devframe'
import { confirmMirrorExtraction as confirmMirrorExtractionImpl } from '../../core/mirror-extractions'
import { buildQueueState } from '../../server/queue-builder'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const confirmMirrorExtraction = defineRpcFunction({
  name: 'ghfs:confirm-mirror-extraction',
  type: 'action',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string, candidate: MirrorExtractionCandidate) => {
        const p = requireProject(registry, projectId)
        await confirmMirrorExtractionImpl({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
          candidate,
          repo: p.repo,
        })
        return buildQueueState({
          storageDirAbsolute: p.storageDirAbsolute,
          executeFilePath: p.executeFilePath,
        })
      },
    }
  },
})
