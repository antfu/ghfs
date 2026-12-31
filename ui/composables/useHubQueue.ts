import { computed, ref } from 'vue'
import type { HubQueueGroup } from '#ghfs/rpc-types'
import { useHubState } from './useHubState'
import { useOnlineState } from './useOnlineState'
import { useRpc } from './useRpc'

const groups = ref<HubQueueGroup[]>([])
const loaded = ref(false)
const executing = ref<string | 'all' | null>(null)

let installed = false
let loadingPromise: Promise<void> | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined

function scheduleRetry() {
  if (retryTimer)
    return
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void load()
  }, 1500)
}

function totalFor(g: HubQueueGroup): number {
  return g.queue.entries.length
}

export function useHubQueue() {
  if (typeof window !== 'undefined') {
    if (!installed) {
      installed = true
      void load()
    }
    else if (!loaded.value && !loadingPromise && !retryTimer) {
      void load()
    }
  }

  async function load() {
    if (loadingPromise)
      return loadingPromise
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    loadingPromise = (async () => {
      try {
        const fresh = await useRpc().$call('ghfs:hub-queue')
        groups.value = fresh
        loaded.value = true
      }
      catch {
        // A failed initial load (for example while the dev server reconnects)
        // must not leave the hub queue badge at zero forever.
        scheduleRetry()
      }
      finally {
        loadingPromise = null
      }
    })()
    return loadingPromise
  }

  async function executeProject(projectId: string) {
    if (useOnlineState().offline.value)
      return
    executing.value = projectId
    try {
      await useRpc().$call('ghfs:hub-execute-queue', { projectId })
    }
    finally {
      executing.value = null
      await load()
    }
  }

  async function executeAll() {
    if (useOnlineState().offline.value)
      return
    executing.value = 'all'
    try {
      await useRpc().$call('ghfs:hub-execute-queue', {})
    }
    finally {
      executing.value = null
      await load()
    }
  }

  const hub = useHubState()
  const groupedEntries = computed(() => {
    const hidden = hub.excludedIds.value
    return groups.value
      .filter(g => !hidden.has(g.projectId))
      .map(g => ({ ...g, total: totalFor(g) }))
      .filter(g => g.total > 0)
  })

  const totalCount = computed(() => groupedEntries.value.reduce((sum, g) => sum + g.total, 0))

  return {
    groups: groupedEntries,
    totalCount,
    executing,
    loaded,
    load,
    executeProject,
    executeAll,
  }
}
