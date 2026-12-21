<script setup lang="ts">
import type { ProviderReviewerState } from '../../../src/types/provider'
import { computed } from 'vue'
import { reviewerBadge } from '../../utils/reviewState'
import DisplayAuthor from '../display/Author.vue'
import UiBadge from '../ui/Badge.vue'

const props = defineProps<{
  reviewers: ProviderReviewerState[]
}>()

const rows = computed(() => props.reviewers.map(reviewer => ({
  login: reviewer.login,
  config: reviewerBadge(reviewer.state),
})))
</script>

<template>
  <section v-if="reviewers.length" class="px-6 pb-6" data-testid="detail-reviewers">
    <div class="rounded-lg border border-base bg-base overflow-hidden">
      <div class="flex items-center gap-2 px-4 py-2 border-b border-base bg-#8881 dark:bg-#fff1">
        <span class="i-octicon-eye-16 color-muted text-sm shrink-0" />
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
