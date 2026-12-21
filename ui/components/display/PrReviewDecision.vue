<script setup lang="ts">
import type { ProviderReviewDecision } from '../../../src/types/provider'
import { computed } from 'vue'
import { reviewDecisionBadge } from '../../utils/reviewState'

const props = withDefaults(defineProps<{
  decision: ProviderReviewDecision | null | undefined
  /** Icon-only mode for the list row. */
  compact?: boolean
}>(), {
  compact: false,
})

const config = computed(() => reviewDecisionBadge(props.decision))
</script>

<template>
  <span
    v-if="config && compact"
    :class="[`color-${config.color}-600 dark:color-${config.color}-400`, config.icon, 'text-sm self-center shrink-0']"
    :title="config.label"
    :aria-label="config.label"
    data-testid="pr-review-decision-compact"
  />
  <span
    v-else-if="config"
    :class="`badge-color-${config.color}`"
    class="uppercase tracking-wide text-[10px] inline-flex items-center"
    :title="config.label"
    data-testid="pr-review-decision"
  >
    <span :class="config.icon" class="mr-1 text-[10px]" />
    {{ config.label }}
  </span>
</template>
