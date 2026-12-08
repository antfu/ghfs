import { defineRpcFunction } from 'devframe'
import { loadUiState } from '../../server/ui-state'
import { launchEditor, resolveEditorById } from '../../utils/editor'
import { requireProject } from './helpers'
import { getProjectRegistry } from './utils'

export const openProjectInEditor = defineRpcFunction({
  name: 'ghfs:open-project-in-editor',
  type: 'action',
  setup: (context) => {
    const registry = getProjectRegistry(context)
    return {
      handler: async (projectId: string, command?: string) => {
        const ctx = requireProject(registry, projectId)
        // An explicit command comes from the UI picker, so a missing binary
        // should surface as an error instead of falling back to another editor.
        const picked = command?.trim()
        if (picked) {
          const editor = resolveEditorById(picked)
          if (!editor)
            throw new Error(`Editor "${picked}" is not available.`)
          await launchEditor(ctx.path, { editor })
          return
        }
        const state = await loadUiState(ctx.storageDirAbsolute)
        await launchEditor(ctx.path, { preferred: state.editor })
      },
    }
  },
})
