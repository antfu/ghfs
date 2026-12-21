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
const oldChipColor = computed(() => originalLabel.value?.color ?? props.color)
const newChipColor = computed(() => props.color ?? originalLabel.value?.color)
const oldChipStyle = computed(() => oldChipColor.value ? labelStyle(oldChipColor.value, isDark.value) : undefined)
const newChipStyle = computed(() => newChipColor.value ? labelStyle(newChipColor.value, isDark.value) : undefined)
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
    <template v-if="action === 'update-label'">
      <div class="flex flex-wrap items-center gap-1.5">
        <span
          v-if="name"
          class="inline-flex items-center rounded-full border px-2 py-0.5 font-medium leading-none"
          :style="oldChipStyle"
          :title="oldChipColor ? `#${oldChipColor}` : undefined"
        >{{ name }}</span>
        <template v-if="newName || color">
          <span class="color-muted">→</span>
          <span
            class="inline-flex items-center rounded-full border px-2 py-0.5 font-medium leading-none"
            :style="newChipStyle"
            :title="newChipColor ? `#${newChipColor}` : undefined"
          >{{ newName || name }}</span>
        </template>
      </div>
      <div v-if="descriptionChanged" class="flex min-w-0 flex-col gap-0.5 pl-2 border-l-2 border-base">
        <span class="color-muted">{{ oldDescriptionText }}</span>
        <span class="flex items-start gap-1">
          <span class="color-muted">→</span>
          <span class="min-w-0">{{ descriptionText }}</span>
        </span>
      </div>
    </template>

    <template v-else-if="action === 'create-label'">
      <span
        v-if="name"
        class="inline-flex w-fit items-center rounded-full border px-2 py-0.5 font-medium leading-none"
        :style="newChipStyle"
        :title="color ? `#${color}` : undefined"
      >{{ name }}</span>
      <div v-if="descriptionText !== undefined" class="flex min-w-0 pl-2 border-l-2 border-base color-muted">
        <span class="min-w-0">{{ descriptionText }}</span>
      </div>
    </template>

    <template v-else>
      <span
        v-if="name"
        class="inline-flex w-fit items-center rounded-full border px-2 py-0.5 font-medium leading-none"
        :style="oldChipStyle"
      >{{ name }}</span>
      <span class="pl-2 border-l-2 border-base color-red-600 dark:color-red-400">
        Label will be removed from this repository
      </span>
    </template>
  </div>
</template>
