<script setup lang="ts">
import { computed, ref } from 'vue'
import type { QueueEntry } from '#ghfs/server-types'
import type { SyncItemState } from '../../../src/types/sync-state'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useOnlineState } from '../../composables/useOnlineState'
import { useQueue } from '../../composables/useQueue'
import { useRpc } from '../../composables/useRpc'
import DisplayItemStateIcon from '../display/ItemStateIcon.vue'
import ExtractionCard from '../queue/ExtractionCard.vue'
import QueueEntryCard from '../queue/EntryCard.vue'
import QueueSection from '../queue/QueueSection.vue'
import SourceConflictCard from '../queue/SourceConflictCard.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import UiIconButton from '../ui/IconButton.vue'
import UiKbd from '../ui/Kbd.vue'
import UiModal from '../ui/Modal.vue'
import UiWithCommand from '../ui/WithCommand.vue'

interface Group {
  key: string
  number: number | null
  item: SyncItemState | null
  entries: QueueEntry[]
  repoLevel?: boolean
}

const activeId = useActiveProjectId()
const state = useAppState()
const rpc = useRpc()
const { entries, extractions, executableEntries: visibleEntries } = useQueue()
const { offline } = useOnlineState()

const warnings = computed<string[]>(() => state.payload.value?.queue.warnings ?? [])
const sourceConflicts = computed(() => state.payload.value?.queue.sourceConflicts ?? [])
const hasToken = computed<boolean>(() => state.payload.value?.repo.hasToken ?? false)
const clearDialogOpen = ref(false)

const groups = computed<Group[]>(() => {
  const items = state.payload.value?.syncState.items ?? {}
  const byNumber = new Map<number, Group>()
  const repoEntries: QueueEntry[] = []
  for (const entry of visibleEntries.value) {
    const op = entry.op
    if (!('number' in op) || typeof op.number !== 'number') {
      repoEntries.push(entry)
      continue
    }
    const number = op.number
    const group = byNumber.get(number)
    if (group) {
      group.entries.push(entry)
      continue
    }
    byNumber.set(number, {
      key: String(number),
      number,
      item: items[String(number)] ?? null,
      entries: [entry],
    })
  }
  const result = [...byNumber.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
  if (repoEntries.length) {
    result.unshift({
      key: 'repo',
      number: null,
      item: null,
      entries: repoEntries,
      repoLevel: true,
    })
  }
  return result
})

function selectItem(number: number) {
  state.selectItem(number)
  state.closeQueue()
}

async function remove(entry: QueueEntry) {
  state.setError(null)
  try {
    await rpc.$call('ghfs:remove-queue-op', activeId.value ?? '__default__', entry.id)
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

async function confirmExtraction(candidate: NonNullable<typeof extractions.value>[number]) {
  state.setError(null)
  try {
    const queue = await rpc.$call('ghfs:confirm-mirror-extraction', activeId.value ?? '__default__', candidate)
    state.patchQueue(queue)
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

async function discardExtraction(candidate: NonNullable<typeof extractions.value>[number]) {
  state.setError(null)
  try {
    const queue = await rpc.$call('ghfs:discard-mirror-extraction', activeId.value ?? '__default__', candidate)
    state.patchQueue(queue)
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

async function confirmClear() {
  clearDialogOpen.value = false
  state.setError(null)
  try {
    await rpc.$call('ghfs:clear-queue', activeId.value ?? '__default__')
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}
</script>

<template>
  <Transition
    enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,0.61,0.36,1)]"
    enter-from-class="op0 translate-x-4"
    enter-to-class="op100 translate-x-0"
    leave-active-class="transition duration-200 ease-[cubic-bezier(0.22,0.61,0.36,1)]"
    leave-from-class="op100 translate-x-0"
    leave-to-class="op0 translate-x-4"
  >
    <aside
      v-if="state.queueOpen.value"
      class="fixed top-18 right-4 bottom-4 w-[26rem] max-w-[calc(100vw-2rem)] panel-card shadow-xl z-queue-drawer flex flex-col overflow-hidden"
      data-testid="queue-panel"
    >
      <header class="flex items-center gap-2 px-4 py-3 border-b border-base">
        <span class="i-octicon-list-unordered-16 color-active" />
        <h2 class="font-medium">Queue</h2>
        <span class="color-muted text-sm font-mono tabular-nums">{{ entries.length }}</span>
        <div class="flex-1" />
        <button
          class="btn-action-sm"
          :disabled="entries.length === 0"
          @click="clearDialogOpen = true"
        >
          <span class="i-ph-trash-duotone" />
          <span>Clear</span>
        </button>
        <UiWithCommand v-slot="{ execute }" command="action.queue">
          <UiIconButton
            icon="i-ph-x"
            tooltip="Close panel"
            @click="execute"
          />
        </UiWithCommand>
      </header>

      <div class="flex-1 overflow-y-auto">
        <div class="divide-y divide-#8882">
          <QueueSection
            v-if="warnings.length"
            title="Warnings"
            icon="i-ph-warning-duotone"
            :count="warnings.length"
            icon-class="color-yellow-600 dark:color-yellow-400"
            data-testid="queue-warnings"
          >
            <p v-for="(w, i) in warnings" :key="i" class="text-xs color-muted flex items-start gap-2">
              <span class="i-ph-warning-duotone mt-0.5 flex-none color-yellow-600" />
              <span class="break-words">{{ w }}</span>
            </p>
          </QueueSection>

          <QueueSection
            v-if="sourceConflicts.length"
            title="Source conflicts"
            icon="i-ph-warning-octagon-duotone"
            :count="sourceConflicts.length"
            icon-class="color-red-600 dark:color-red-400"
            data-testid="source-conflict-block"
          >
            <SourceConflictCard
              v-for="group in sourceConflicts"
              :key="group.id"
              :group="group"
              :project-id="activeId ?? undefined"
              @resolved="state.patchQueue($event)"
            />
          </QueueSection>

          <QueueSection
            v-if="extractions.length"
            title="Mirror edits"
            icon="i-ph-pencil-duotone"
            :count="extractions.length"
            icon-class="color-blue-600 dark:color-blue-400"
            data-testid="mirror-extractions-block"
          >
            <ExtractionCard
              v-for="candidate in extractions"
              :key="candidate.id"
              :candidate="candidate"
              @confirm="confirmExtraction(candidate)"
              @discard="discardExtraction(candidate)"
            />
          </QueueSection>

          <UiEmptyState
            v-if="entries.length === 0"
            icon="i-octicon-inbox-16"
            title="No operations queued"
            message="Open an item and use the footer actions to queue close/reopen/comment."
          />
          <section v-for="group in groups" v-else :key="group.key" class="flex flex-col">
            <div
              v-if="group.repoLevel"
              class="flex items-start gap-2 px-4 py-2 bg-#8881 text-left"
            >
              <span class="i-octicon-tag-16 color-muted mt-0.5 shrink-0" />
              <div class="flex-1 min-w-0">
                <div class="text-sm font-medium">Repository labels</div>
                <div class="text-xs color-muted mt-0.5">Label changes applied to this repository</div>
              </div>
            </div>
            <button
              v-else
              type="button"
              class="flex items-start gap-2 px-4 py-2 bg-#8881 hover:bg-#8882 transition text-left"
              @click="selectItem(group.number!)"
            >
              <DisplayItemStateIcon
                v-if="group.item"
                :item="group.item.data.item"
                :pull="group.item.data.pull"
                size="sm"
                class="mt-0.5 shrink-0"
              />
              <span v-else class="i-octicon-question-16 color-muted mt-0.5 shrink-0" />
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 text-sm">
                  <span v-if="group.item" class="truncate font-medium">{{ group.item.data.item.title }}</span>
                  <span v-else class="color-muted italic">Unknown item</span>
                </div>
                <div class="flex items-center gap-2 text-xs color-muted mt-0.5 font-mono tabular-nums">
                  <span>#{{ group.number }}</span>
                  <template v-if="group.item">
                    <span class="color-faint">·</span>
                    <span>{{ group.item.data.item.kind === 'pull' ? 'pull request' : 'issue' }}</span>
                    <span v-if="group.item.data.item.author" class="color-faint">·</span>
                    <span v-if="group.item.data.item.author">@{{ group.item.data.item.author }}</span>
                  </template>
                </div>
              </div>
            </button>
            <ul class="flex flex-col gap-2 px-4 py-3">
              <li
                v-for="entry in group.entries"
                :key="entry.id"
                class="group"
                data-testid="queue-entry"
                :data-entry-id="entry.id"
              >
                <QueueEntryCard :entry="entry" :project-id="activeId ?? undefined" @remove="remove" />
              </li>
            </ul>
          </section>
        </div>
      </div>

      <footer class="border-t border-base px-4 py-3 bg-#8881 flex items-center gap-2">
        <div class="text-xs color-muted flex-1">
          Runs every op against GitHub.
        </div>
        <UiWithCommand v-slot="{ execute, disabled }" command="action.execute" :show-kbd="false">
          <button
            class="btn-primary text-sm"
            :disabled="visibleEntries.length === 0 || state.executing.value || !hasToken || offline || disabled"
            :title="offline ? 'Offline — execute paused' : (!hasToken ? 'No GitHub token available' : undefined)"
            @click="execute"
          >
            <span :class="state.executing.value ? 'i-octicon-sync-16 animate-spin' : 'i-ph-play-duotone'" />
            <span>Execute {{ visibleEntries.length }} op{{ visibleEntries.length === 1 ? '' : 's' }}</span>
            <UiKbd command="action.execute" tone="muted" />
          </button>
        </UiWithCommand>
      </footer>
    </aside>
  </Transition>

  <UiModal
    v-model:open="clearDialogOpen"
    title="Clear execute.yml?"
    icon="i-ph-trash-duotone"
    width="w-[min(90vw,26rem)]"
  >
    <div class="px-5 py-4">
      <p class="text-sm color-muted">
        This removes all operations in <span class="font-mono">.ghfs/execute.yml</span>.
        <span class="font-mono">execute.md</span> and mirror edits are not affected.
      </p>
    </div>
    <template #footer>
      <button class="btn-action-sm" @click="clearDialogOpen = false">Cancel</button>
      <button class="btn-primary text-sm" @click="confirmClear">Clear</button>
    </template>
  </UiModal>
</template>
