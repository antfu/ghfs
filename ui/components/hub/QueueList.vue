<script setup lang="ts">
import type { MirrorExtractionCandidate, QueueEntry } from '#ghfs/server-types'
import { useRouter } from '#imports'
import { useAppState } from '../../composables/useAppState'
import { useHubQueue } from '../../composables/useHubQueue'
import { useOnlineState } from '../../composables/useOnlineState'
import { useRpc } from '../../composables/useRpc'
import DisplayProjectIcon from '../display/ProjectIcon.vue'
import ExtractionCard from '../queue/ExtractionCard.vue'
import QueueEntryCard from '../queue/EntryCard.vue'
import SourceConflictCard from '../queue/SourceConflictCard.vue'
import UiEmptyState from '../ui/EmptyState.vue'

const hubQueue = useHubQueue()
const router = useRouter()
const rpc = useRpc()
const state = useAppState()
const { offline } = useOnlineState()

function openItem(repo: string, number: number) {
  router.push(`/${repo}/${number}`)
}

function visibleEntries(entries: QueueEntry[]): QueueEntry[] {
  return entries.filter(entry => !entry.sourceConflict)
}

async function remove(projectId: string, entry: QueueEntry) {
  state.setError(null)
  try {
    await rpc.$call('ghfs:remove-queue-op', projectId, entry.id)
    await hubQueue.load()
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

async function confirmExtraction(projectId: string, candidate: MirrorExtractionCandidate) {
  state.setError(null)
  try {
    await rpc.$call('ghfs:confirm-mirror-extraction', projectId, candidate)
    await hubQueue.load()
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

async function discardExtraction(projectId: string, candidate: MirrorExtractionCandidate) {
  state.setError(null)
  try {
    await rpc.$call('ghfs:discard-mirror-extraction', projectId, candidate)
    await hubQueue.load()
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}
</script>

<template>
  <UiEmptyState
    v-if="hubQueue.groups.value.length === 0"
    icon="i-octicon-inbox-16"
    title="No queued operations across any project"
    message="Open an item in any project and use the footer actions to queue close/reopen/comment."
  />
  <div v-else class="flex flex-col gap-4">
    <section
      v-for="group in hubQueue.groups.value"
      :key="group.projectId"
      class="panel-card overflow-hidden"
      data-testid="hub-queue-group"
      :data-project-id="group.projectId"
    >
      <header class="flex items-center gap-2 px-4 py-2 border-b border-base bg-#8881 dark:bg-#fff1">
        <DisplayProjectIcon :project="{ id: group.projectId, repo: group.repo }" :size="16" />
        <span class="font-mono text-sm font-medium">{{ group.repo }}</span>
        <span class="color-muted text-xs font-mono tabular-nums">{{ group.total }}</span>
        <div class="flex-1" />
        <button
          type="button"
          class="btn-primary text-xs flex items-center gap-1.5"
          :disabled="hubQueue.executing.value === group.projectId || hubQueue.executing.value === 'all' || offline"
          :title="offline ? 'Offline — execute paused' : undefined"
          data-testid="hub-queue-execute-project"
          @click="hubQueue.executeProject(group.projectId)"
        >
          <span :class="hubQueue.executing.value === group.projectId ? 'i-octicon-sync-16 animate-spin' : 'i-ph-play-duotone'" />
          <span>Execute</span>
        </button>
      </header>
      <div v-if="group.queue.warnings?.length" class="mx-4 mt-3 rounded-md bg-yellow-500/10 px-3 py-2 text-xs color-muted">
        <div v-for="(w, i) in group.queue.warnings" :key="i" class="flex items-start gap-2 py-0.5">
          <span class="i-ph-warning-duotone mt-0.5 flex-none color-yellow-600" />
          <span>{{ w }}</span>
        </div>
      </div>
      <div v-if="group.queue.sourceConflicts?.length" class="mx-4 mt-3 flex flex-col gap-2" data-testid="hub-source-conflict-block">
        <div class="px-1 flex items-center gap-2 text-xs font-medium">
          <span class="i-ph-warning-octagon-duotone color-red-600 dark:color-red-400" />
          <span>Source conflicts</span>
          <span class="ml-auto font-mono color-muted tabular-nums">{{ group.queue.sourceConflicts.length }}</span>
        </div>
        <SourceConflictCard
          v-for="conflict in group.queue.sourceConflicts"
          :key="conflict.id"
          :group="conflict"
          :project-id="group.projectId"
          @resolved="hubQueue.load()"
        />
      </div>
      <div v-if="group.queue.extractions?.length" class="mx-4 mt-3 flex flex-col gap-2" data-testid="hub-mirror-extractions-block">
        <div class="px-1 flex items-center gap-2 text-xs font-medium">
          <span class="i-ph-pencil-duotone color-blue-600 dark:color-blue-400" />
          <span>Mirror edits</span>
          <span class="ml-auto font-mono color-muted tabular-nums">{{ group.queue.extractions.length }}</span>
        </div>
        <ExtractionCard
          v-for="candidate in group.queue.extractions"
          :key="candidate.id"
          :candidate="candidate"
          @confirm="confirmExtraction(group.projectId, candidate)"
          @discard="discardExtraction(group.projectId, candidate)"
        />
      </div>
      <ul class="flex flex-col gap-2 px-4 py-3">
        <li
          v-for="entry in visibleEntries(group.queue.entries)"
          :key="entry.id"
          class="group cursor-pointer"
          data-testid="hub-queue-entry"
          :data-entry-id="entry.id"
          @click="'number' in entry.op && entry.op.number != null && openItem(group.repo, entry.op.number)"
        >
          <QueueEntryCard
            :entry="entry"
            :project-id="group.projectId"
            :show-number="true"
            @remove="remove(group.projectId, $event)"
            @kept="hubQueue.load()"
          />
        </li>
      </ul>
    </section>
  </div>
</template>
