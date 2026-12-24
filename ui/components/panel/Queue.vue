<script setup lang="ts">
import { computed, ref } from 'vue'
import type { QueueEntry } from '#ghfs/server-types'
import type { SyncItemState } from '../../../src/types/sync-state'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useOnlineState } from '../../composables/useOnlineState'
import { useProjectPayload } from '../../composables/useProjectPayload'
import { useQueue } from '../../composables/useQueue'
import { useRpc } from '../../composables/useRpc'
import DisplayItemStateIcon from '../display/ItemStateIcon.vue'
import QueueEntryCard from '../queue/EntryCard.vue'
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
const { entries, extractions } = useQueue()
const { offline } = useOnlineState()

const warnings = computed<string[]>(() => state.payload.value?.queue.warnings ?? [])
const hasToken = computed<boolean>(() => state.payload.value?.repo.hasToken ?? false)
const clearDialogOpen = ref(false)

const executeConfirmOpen = computed({
  get() {
    return state.executeConfirmOpen.value
  },
  set(value: boolean) {
    state.executeConfirmOpen.value = value
  },
})

const groups = computed<Group[]>(() => {
  const items = state.payload.value?.syncState.items ?? {}
  const byNumber = new Map<number, Group>()
  const repoEntries: QueueEntry[] = []
  for (const entry of entries.value) {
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
    await rpc.$call('ghfs:confirm-mirror-extraction', activeId.value ?? '__default__', candidate)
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

async function confirmExecute() {
  executeConfirmOpen.value = false
  if (offline.value)
    return
  const ids = entries.value.map(e => e.id)
  if (ids.length === 0)
    return
  state.setError(null)
  state.setExecuting(true)
  try {
    const result = await rpc.$call('ghfs:execute-queue', activeId.value ?? '__default__', { entryIds: ids, continueOnError: true })
    const labelChanged = result.details.some(detail => detail.status === 'applied' && (
      detail.action === 'create-label'
      || detail.action === 'update-label'
      || detail.action === 'delete-label'
    ))
    if (labelChanged)
      await useProjectPayload().loadInitial(activeId.value ?? '__default__')
  }
  catch (error) {
    state.setError(`Execute failed: ${(error as Error).message}`)
    state.setExecuting(false)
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

      <div v-if="warnings.length" class="px-4 py-2 bg-yellow-500/10 border-b border-base text-xs color-muted">
        <div v-for="(w, i) in warnings" :key="i" class="flex items-start gap-2 py-0.5">
          <span class="i-ph-warning-duotone mt-0.5 flex-none color-yellow-600" />
          <span>{{ w }}</span>
        </div>
      </div>

      <div v-if="extractions.length" class="px-4 py-2 bg-blue-500/10 border-b border-base text-xs">
        <div class="font-medium mb-1">Mirror edits need confirmation</div>
        <div v-for="candidate in extractions" :key="candidate.id" class="flex items-start gap-2 py-0.5">
          <span class="i-ph-pencil-duotone mt-0.5 flex-none color-blue-600" />
          <div class="flex-1 min-w-0">
            <div class="truncate">#{{ candidate.number }} {{ candidate.action === 'set-body' ? 'body edit' : 'new comment' }}</div>
            <div class="color-muted truncate">{{ candidate.body }}</div>
          </div>
          <button class="btn-action-sm" @click="confirmExtraction(candidate)">Add to queue</button>
        </div>
      </div>

      <div class="flex-1 overflow-y-auto">
        <UiEmptyState
          v-if="entries.length === 0"
          icon="i-octicon-inbox-16"
          title="No operations queued"
          message="Open an item and use the footer actions to queue close/reopen/comment."
        />
        <div v-else class="divide-y divide-#8882">
          <section v-for="group in groups" :key="group.key" class="flex flex-col">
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
            <ul class="flex flex-col gap-2 px-4 py-3 pl-8">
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
            :disabled="entries.length === 0 || state.executing.value || !hasToken || offline || disabled"
            :title="offline ? 'Offline — execute paused' : (!hasToken ? 'No GitHub token available' : undefined)"
            @click="execute"
          >
            <span :class="state.executing.value ? 'i-octicon-sync-16 animate-spin' : 'i-ph-play-duotone'" />
            <span>Execute {{ entries.length }} op{{ entries.length === 1 ? '' : 's' }}</span>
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

  <UiModal
    v-model:open="executeConfirmOpen"
    icon="i-ph-play-duotone"
    width="w-[min(92vw,30rem)]"
    :title="`Execute ${entries.length} operation${entries.length === 1 ? '' : 's'}?`"
  >
    <div class="px-5 py-4">
      <p class="text-sm color-muted">
        These changes will be applied to GitHub immediately. This cannot be undone from here — you'll need to revert on GitHub if needed.
      </p>
    </div>
    <template #footer>
      <button class="btn-action-sm" @click="executeConfirmOpen = false">Cancel</button>
      <button class="btn-primary text-sm" :disabled="state.executing.value" @click="confirmExecute">
        <span class="i-ph-play-duotone" />
        Execute
      </button>
    </template>
  </UiModal>
</template>
