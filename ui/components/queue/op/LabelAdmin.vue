<script setup lang="ts">
import { computed } from 'vue'
import { useDark } from '@vueuse/core'
import { labelStyle } from '../../../composables/useLabelColor'

const props = defineProps<{
  action: 'create-label' | 'update-label' | 'delete-label'
  name?: string
  newName?: string
  color?: string
  description?: string | null
}>()

const isDark = useDark()
const chipStyle = computed(() => props.color ? labelStyle(props.color, isDark.value) : undefined)
const descriptionText = computed(() => {
  if (props.description === undefined)
    return undefined
  if (props.description === null)
    return 'cleared'
  return props.description || '(no description)'
})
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
    <div v-if="action === 'update-label' && descriptionText !== undefined" class="color-muted">
      Description: <span class="italic">{{ descriptionText }}</span>
    </div>
    <div v-if="action === 'create-label' && descriptionText !== undefined" class="color-muted">
      {{ descriptionText }}
    </div>
  </div>
</template>
