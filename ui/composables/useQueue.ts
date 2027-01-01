import { computed } from 'vue'
import type { QueueEntry, QueueState } from '#ghfs/server-types'
import { useActiveProjectId, useAppState } from './useAppState'

export function useQueue(projectId?: string | null) {
  const activeId = useActiveProjectId()
  const state = computed(() => useAppState(projectId ?? activeId.value ?? undefined))

  const entries = computed<QueueEntry[]>(() => state.value.payload.value?.queue.entries ?? [])

  const extractions = computed<NonNullable<QueueState['extractions']>>(() => state.value.payload.value?.queue.extractions ?? [])

  const upCount = computed<number>(() => entries.value.length)

  const executableEntries = computed<QueueEntry[]>(() => entries.value.filter(entry => !entry.sourceConflict))
  const executableCount = computed<number>(() => executableEntries.value.length)
  const unexecutableCount = computed<number>(() => entries.value.length - executableEntries.value.length)

  return { entries, extractions, upCount, executableEntries, executableCount, unexecutableCount }
}
