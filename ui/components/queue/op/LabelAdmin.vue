<script setup lang="ts">
import { computed } from 'vue'
import { useDark } from '@vueuse/core'
import { useAppState } from '../../../composables/useAppState'
import { labelStyle } from '../../../composables/useLabelColor'

const props = defineProps<{
  action: 'create-label' | 'update-label' | 'delete-label'
  name?: string
  newName?: string
  color?: string
  description?: string | null
  projectId?: string
}>()

const isDark = useDark()
const state = useAppState(props.projectId)
const originalLabel = computed(() => {
  if (props.action !== 'update-label' || !props.name)
    return null
  return state.payload.value?.repositoryLabels.find(label => label.name === props.name) ?? null
})
const nameChipColor = computed(() => originalLabel.value?.color ?? props.color)
const chipStyle = computed(() => nameChipColor.value ? labelStyle(nameChipColor.value, isDark.value) : undefined)
const colorChanged = computed(() => Boolean(props.color && originalLabel.value && originalLabel.value.color.toLowerCase() !== props.color.toLowerCase()))
const descriptionChanged = computed(() => props.description !== undefined)
const oldDescriptionText = computed(() => formatDescription(originalLabel.value?.description ?? ''))
const descriptionText = computed(() => {
  if (props.description === undefined)
    return undefined
  if (props.description === null)
    return 'cleared'
  return formatDescription(props.description)
})

function formatDescription(value: string): string {
  return value || '(no description)'
}
</script>

<template>
  <div class="flex flex-col gap-1.5 text-xs" data-testid="queue-op-label-admin">
    <div class="flex flex-wrap items-center gap-1.5">
      <span
        v-if="name"
        class="inline-flex items-center rounded-full border px-2 py-0.5 font-medium leading-none"
        :style="chipStyle"
      >{{ name }}</span>
      <template v-if="action === 'update-label' && newName">
        <span class="color-muted">→</span>
        <span class="font-medium">{{ newName }}</span>
      </template>
      <span v-if="action === 'delete-label'" class="color-red-600 dark:color-red-400">
        Label will be removed from this repository
      </span>
    </div>
    <div v-if="action === 'update-label' && color" class="flex flex-wrap items-center gap-1.5 color-muted">
      <span>Color:</span>
      <template v-if="colorChanged && originalLabel">
        <span class="inline-flex items-center gap-1">
          <span class="inline-block w-3 h-3 rounded-full border border-base" :style="{ backgroundColor: `#${originalLabel.color}` }" />
          #{{ originalLabel.color }}
        </span>
        <span>→</span>
        <span class="inline-flex items-center gap-1">
          <span class="inline-block w-3 h-3 rounded-full border border-base" :style="{ backgroundColor: `#${color}` }" />
          #{{ color }}
        </span>
      </template>
      <span v-else class="inline-flex items-center gap-1">
        <span class="inline-block w-3 h-3 rounded-full border border-base" :style="{ backgroundColor: `#${color}` }" />
        #{{ color }}
      </span>
    </div>
    <div v-if="action === 'update-label' && descriptionChanged" class="flex flex-wrap items-center gap-1 color-muted">
      <span>Description:</span>
      <span class="italic">{{ oldDescriptionText }}</span>
      <span>→</span>
      <span class="italic">{{ descriptionText }}</span>
    </div>
    <div v-if="action === 'create-label' && descriptionText !== undefined" class="color-muted">
      {{ descriptionText }}
    </div>
  </div>
</template>
