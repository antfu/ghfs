import { defineRpcFunction } from 'devframe'
import { loadUiState } from '../../server/ui-state'
import { listEditorOptions, resolveEditorCommand } from '../../utils/editor'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const editorOptions = defineRpcFunction({
  name: 'ghfs:editor-options',
  type: 'query',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string) => {
        const ctx = requireProject(registry, projectId)
        const state = await loadUiState(ctx.storageDirAbsolute)
        return {
          editors: listEditorOptions(),
          preferred: state.editor ?? null,
          resolved: resolveEditorCommand({ preferred: state.editor })?.id ?? null,
        }
      },
    }
  },
})
