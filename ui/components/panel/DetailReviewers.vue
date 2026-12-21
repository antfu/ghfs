<script setup lang="ts">
import type { ProviderReviewerState, ProviderReviewState } from '../../../src/types/provider'
import { computed } from 'vue'
import DisplayAuthor from '../display/Author.vue'
import UiBadge from '../ui/Badge.vue'

const props = defineProps<{
  reviewers: ProviderReviewerState[]
}>()

interface StateConfig {
  color: string
  icon: string
  label: string
}

const STATE_CONFIG: Record<ProviderReviewState, StateConfig> = {
  approved: {
    color: 'green',
    icon: 'i-octicon-check-circle-fill-16',
    label: 'Approved',
  },
  changes_requested: {
    color: 'red',
    icon: 'i-octicon-file-diff-16',
    label: 'Changes requested',
  },
  commented: {
    color: 'neutral',
    icon: 'i-octicon-comment-16',
    label: 'Commented',
  },
  dismissed: {
    color: 'gray',
    icon: 'i-octicon-x-circle-16',
    label: 'Dismissed',
  },
  pending: {
    color: 'yellow',
    icon: 'i-octicon-hourglass-16',
    label: 'Pending',
  },
}

const rows = computed(() => props.reviewers.map(reviewer => ({
  login: reviewer.login,
  config: STATE_CONFIG[reviewer.state] ?? {
    color: 'neutral',
    icon: 'i-octicon-comment-16',
    label: reviewer.state,
  },
})))
</script>

<template>
  <section v-if="reviewers.length" class="px-6 pb-6" data-testid="detail-reviewers">
    <div class="rounded-lg border border-base bg-base overflow-hidden">
      <div class="flex items-center gap-2 px-4 py-2 border-b border-base bg-#8881 dark:bg-#fff1">
        <span class="i-octicon-code-review-16 color-muted" />
        <span class="text-sm font-medium">Reviewers</span>
        <span class="text-xs color-muted tabular-nums">{{ reviewers.length }}</span>
      </div>
      <ul class="p-1.5">
        <li
          v-for="row in rows"
          :key="row.login"
          class="flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-active transition"
        >
          <DisplayAuthor :author="row.login" :size="18" />
          <div class="flex-1" />
          <UiBadge
            :color="row.config.color"
            :icon="row.config.icon"
            size="xs"
            class="uppercase tracking-wide"
          >
            {{ row.config.label }}
          </UiBadge>
        </li>
      </ul>
    </div>
  </section>
</template>
