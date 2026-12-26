<script setup lang="ts">
import type { MirrorExtractionCandidate } from '#ghfs/server-types'
import OpBody from './op/Body.vue'

const props = defineProps<{
  candidate: MirrorExtractionCandidate
}>()

const emit = defineEmits<{ confirm: [], discard: [] }>()
</script>

<template>
  <article
    class="panel-card overflow-hidden"
    data-testid="queue-extraction-card"
    :data-extraction-id="props.candidate.id"
  >
    <header class="flex items-center gap-2 px-3 py-2">
      <span class="badge gap-1 text-xs badge-color-blue shrink-0">
        <span class="i-ph-pencil-duotone" />
        <span>{{ props.candidate.action === 'set-body' ? 'Description edit' : 'New comment' }}</span>
      </span>
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <span class="font-mono text-xs color-muted tabular-nums shrink-0">#{{ props.candidate.number }}</span>
        <span class="text-xs color-muted truncate">mirror · pending confirmation</span>
      </div>
      <button
        type="button"
        class="btn-action-sm shrink-0 text-xs"
        data-testid="queue-extraction-discard"
        @click.stop="emit('discard')"
      >
        Discard
      </button>
      <button
        type="button"
        class="btn-action-sm shrink-0 text-xs"
        data-testid="queue-extraction-confirm"
        @click.stop="emit('confirm')"
      >
        Add to queue
      </button>
    </header>
    <div class="px-3 pb-3">
      <OpBody :body="props.candidate.body" :max-lines="6" />
    </div>
  </article>
</template>
