<script setup lang="ts">
import type { SourceConflictChoice, SourceConflictGroup } from '#ghfs/server-types'
import type { QueueState } from '#ghfs/server-types'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useRpc } from '../../composables/useRpc'

interface Props {
  group: SourceConflictGroup
  projectId?: string | null
}

const props = defineProps<Props>()
const emit = defineEmits<{ resolved: [queue: QueueState] }>()

const activeId = useActiveProjectId()
const state = useAppState(props.projectId)
const rpc = useRpc()

async function choose(choice: SourceConflictChoice) {
  const id = props.projectId ?? activeId.value ?? '__default__'
  state.setError(null)
  try {
    const queue = await rpc.$call('ghfs:resolve-source-conflict', id, props.group.id, choice)
    emit('resolved', queue)
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}
</script>

<template>
  <article
    class="panel-card overflow-hidden"
    data-testid="source-conflict-card"
    :data-conflict-key="group.key"
  >
    <header class="flex items-center gap-2 px-3 py-2">
      <span class="badge gap-1 text-xs badge-color-red shrink-0">
        <span class="i-ph-warning-octagon-duotone" />
        <span>Conflict</span>
      </span>
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <span class="text-xs color-muted font-mono truncate">{{ group.field }}</span>
      </div>
    </header>
    <ul class="px-3 pb-2 flex flex-col gap-1.5 text-xs">
      <li
        v-for="alt in group.alternatives"
        :key="alt.source"
        class="flex items-start gap-2 rounded border border-base bg-#8881 px-2 py-1.5"
      >
        <span class="font-mono color-muted shrink-0">{{ alt.source }}</span>
        <span class="flex-1 break-words">{{ alt.value }}</span>
        <button
          type="button"
          class="btn-action-sm shrink-0 text-xs"
          :data-testid="`source-conflict-use-${alt.source}`"
          @click="choose({ type: 'source', source: alt.source })"
        >
          Use
        </button>
      </li>
    </ul>
    <div class="flex items-center justify-end gap-2 px-3 pb-2">
      <button
        type="button"
        class="btn-action-sm text-xs"
        data-testid="source-conflict-discard-all"
        @click="choose({ type: 'discard-all' })"
      >
        Discard all
      </button>
    </div>
  </article>
</template>
