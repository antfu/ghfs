import { computed } from 'vue'
import type { QueueEntry, QueueState } from '#ghfs/server-types'
import { useAppState } from './useAppState'

export function useQueue() {
  const state = useAppState()

  const entries = computed<QueueEntry[]>(() => state.payload.value?.queue.entries ?? [])

  const extractions = computed<NonNullable<QueueState['extractions']>>(() => state.payload.value?.queue.extractions ?? [])

  const upCount = computed<number>(() => entries.value.length)

  return { entries, extractions, upCount }
}
