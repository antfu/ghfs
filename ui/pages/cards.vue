<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from '#imports'
import { useDark } from '@vueuse/core'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'
import CardsActions from '../components/cards/Actions.vue'
import CardsCommentDialog from '../components/cards/CommentDialog.vue'
import CardsDone from '../components/cards/Done.vue'
import CardsStack from '../components/cards/Stack.vue'
import DisplayProjectIcon from '../components/display/ProjectIcon.vue'
import PanelQueue from '../components/panel/Queue.vue'
import UiIconButton from '../components/ui/IconButton.vue'
import UiKbd from '../components/ui/Kbd.vue'
import UiWithCommand from '../components/ui/WithCommand.vue'
import { useActiveProjectId, useAppState } from '../composables/useAppState'
import { useCardsMode } from '../composables/useCardsMode'
import { useCommand } from '../composables/useCommands'
import { useCurrentUser } from '../composables/useCurrentUser'
import { useHubQueue } from '../composables/useHubQueue'
import { useHubRecent } from '../composables/useHubRecent'
import { useHubState } from '../composables/useHubState'
import { useHubTodos } from '../composables/useHubTodos'
import { useHubUiState } from '../composables/useHubUiState'
import { useProjectPayload } from '../composables/useProjectPayload'
import { useQueue } from '../composables/useQueue'
import { useRecentFiltered } from '../composables/useRecentFiltered'
import { useUiState } from '../composables/useUiState'
import type { ListItem } from '../types/list-item'
import { fromSyncItem } from '../types/list-item'

const router = useRouter()
const cards = useCardsMode()
const ui = useUiState()
const hub = useHubState()
const hubUi = useHubUiState()
const isHubMode = computed(() => hub.capabilities.value?.mode === 'hub')

// In single-project mode, bind the project synchronously before useAppState()
// and useQueue() resolve their buckets. This matches the other single-project
// views and keeps direct /cards reloads off the shared `__default__` bucket.
const activeProjectId = useActiveProjectId()
const singleProjectId = hub.projects.value[0]?.id
if (!isHubMode.value && singleProjectId)
  activeProjectId.value = singleProjectId

const state = useAppState()
const isDark = useDark()
const { executableCount, unexecutableCount } = useQueue()
const { totalCount: hubQueueTotal } = useHubQueue()
const { currentUser } = useCurrentUser()
const { ensureLoaded } = useProjectPayload()
const settingsCommand = useCommand('settings.open')
const themeCommand = useCommand('action.theme')
const menuItemClass = 'flex items-center gap-2 px-2.5 py-1.5 text-sm rounded-md cursor-default select-none outline-none data-[highlighted]:bg-active data-[disabled]:op-50 data-[disabled]:pointer-events-none'

function runSettings() {
  if (settingsCommand.active.value)
    void settingsCommand.command.value?.run()
}

function runTheme() {
  if (themeCommand.active.value)
    void themeCommand.command.value?.run()
}

// A direct reload lands here without the project view having fetched its
// initial payload, so load the active project bucket ourselves.
if (!isHubMode.value && singleProjectId)
  ensureLoaded(singleProjectId)

const queueBadge = computed(() => (isHubMode.value ? hubQueueTotal.value : executableCount.value))
const queueBlockedBadge = computed(() => (isHubMode.value ? 0 : unexecutableCount.value))

const currentCard = cards.currentCard
watch(currentCard, (card) => {
  if (!card || card.projectId === activeProjectId.value)
    return
  activeProjectId.value = card.projectId
  const payload = useAppState(card.projectId).payload.value
  if (payload)
    ui.hydrate(card.projectId, payload.uiState)
}, { immediate: true })

const total = cards.total
const progressIndex = computed(() => Math.min(cards.index.value + 1, total.value))
const advancing = cards.advancing
const showDone = computed(() => total.value > 0 && cards.done.value)
const hasMoreItems = computed(() => total.value > 0)

const source = cards.source
const sourceLabel = computed(() => source.value.label)
const sourceProject = computed(() => source.value.project ?? null)
const userLogin = computed(() => currentUser.value?.login ?? null)

// Sub-label reflects the active kind filter; we hide it when the pile
// includes both kinds since the implicit "everything" needs no qualifier.
const kindSublabel = computed(() => {
  switch (cards.options.value.kind) {
    case 'issue': return 'Issues'
    case 'pull': return 'Pull requests'
    default: return ''
  }
})

const hydrating = ref(true)

onMounted(async () => {
  // Pull any persisted pile state from the server (survives client refresh).
  // When no pile exists the page renders an empty state with a "Create a
  // new pile" affordance instead of redirecting elsewhere.
  await cards.hydrate()
  hydrating.value = false
})

async function createNewPile() {
  const hubRecent = useHubRecent()
  if (hubRecent.items.value.length === 0)
    await hubRecent.load()
  const items = useRecentFiltered().filteredItems.value
  cards.openStartDialog(items, { label: 'Recent' })
}

// When the label editor (re-used from PanelDetail) closes after we opened it
// from a card action, advance to the next card.
watch(() => ui.labelEditorOpen.value, async (next, prev) => {
  if (prev && !next && cards.labelsPendingFor.value) {
    cards.labelsPendingFor.value = null
    await cards.advance()
  }
})

function exit() {
  cards.reset()
  router.push('/')
}

async function onCommentSubmitted(opId: string | null) {
  const card = cards.currentCard.value
  if (card && opId)
    cards.recordOp(card.projectId, opId)
  await cards.advance()
}

/**
 * Re-fetch the source items for the saved pile descriptor. Used by Restart
 * and "Another pile" — neither persists the source snapshot, so we re-pick
 * from the freshest local state.
 */
async function resolveSourceItems(): Promise<ListItem[]> {
  const src = cards.source.value
  if (!src.project && src.label === 'Recent') {
    const hubRecent = useHubRecent()
    if (hubRecent.items.value.length === 0)
      await hubRecent.load()
    return useRecentFiltered().filteredItems.value
  }
  if (!src.project && src.label === 'Todo') {
    const todos = useHubTodos()
    if (todos.items.value.length === 0)
      await todos.load()
    return todos.listItems.value
  }
  if (src.project) {
    await ensureLoaded(src.project.id)
    const payload = useAppState(src.project.id).payload.value
    if (!payload)
      return []
    // Hand both kinds back — the pile's kind option does the actual filtering.
    return Object.values(payload.syncState.items)
      .filter(s => s.data.item.state === 'open' && !ui.isIgnored(s.data.item.number))
      .map(s => fromSyncItem(s, src.project!.id, payload.repo.repo))
  }
  return []
}

async function doAnotherPile() {
  const items = await resolveSourceItems()
  cards.anotherPile(items, userLogin.value)
}

async function doRestart() {
  const items = await resolveSourceItems()
  cards.restartPile(items, userLogin.value)
}

async function doDismiss() {
  await cards.dismiss()
  router.push('/')
}
</script>

<template>
  <div class="cards-page h-screen w-full flex flex-col bg-secondary">
    <header class="cards-header flex items-center gap-2 px-5 py-3 border-b border-base bg-base">
      <UiWithCommand v-slot="{ execute }" command="cards.exit" class="shrink-0">
        <UiIconButton
          icon="i-ph-arrow-left-duotone"
          tooltip="Exit card pile"
          data-testid="cards-exit"
          @click="execute"
        />
      </UiWithCommand>

      <div class="h-6 border-l border-base mx-1 flex-none" />

      <div class="flex items-center gap-2 text-sm min-w-0 flex-1" data-testid="cards-source-title">
        <span class="i-ph-cards-three-duotone color-active shrink-0" />
        <DisplayProjectIcon
          v-if="sourceProject"
          :project="sourceProject"
          :size="18"
          class="shrink-0"
        />
        <span class="font-medium truncate">{{ sourceProject ? sourceProject.repo : sourceLabel }}</span>
        <span v-if="kindSublabel" class="color-muted truncate shrink-0 cards-kind-sublabel">· {{ kindSublabel }}</span>
      </div>

      <div v-if="!showDone && currentCard" class="flex items-center gap-2 text-sm color-muted shrink-0 whitespace-nowrap">
        <span class="font-mono tabular-nums">{{ progressIndex }} / {{ total }}</span>
      </div>

      <UiWithCommand v-if="!showDone" v-slot="{ execute, disabled }" command="cards.previous" placement="badge" class="shrink-0">
        <UiIconButton
          icon="i-ph-skip-back-duotone"
          tooltip="Previous card"
          data-testid="cards-previous"
          :disabled="disabled"
          @click="execute"
        />
      </UiWithCommand>

      <UiIconButton
        v-if="total > 0"
        icon="i-ph-arrow-clockwise-duotone"
        tooltip="Restart pile"
        data-testid="cards-restart"
        @click="doRestart"
      />

      <UiWithCommand v-if="total > 0" v-slot="{ execute, disabled }" command="cards.dismiss" class="shrink-0">
        <UiIconButton
          icon="i-ph-trash-duotone"
          tooltip="Discard this pile"
          data-testid="cards-dismiss"
          :disabled="disabled"
          @click="execute"
        />
      </UiWithCommand>

      <div class="h-6 border-l border-base mx-1 flex-none" />

      <UiWithCommand v-slot="{ execute, disabled }" command="action.queue" placement="badge">
        <UiIconButton
          :icon="isHubMode ? 'i-ph-list-checks-duotone' : 'i-octicon-list-unordered-16'"
          tooltip="Queue"
          :active="isHubMode ? hubUi.queueDrawerOpen.value : state.queueOpen.value"
          data-testid="cards-queue-toggle"
          :disabled="disabled"
          @click="execute"
        >
          <template #badge>
            <span
              v-if="queueBadge > 0"
              class="absolute -top-1 -right-1 badge-color-green !px-1 !py-0 font-mono tabular-nums text-[0.625rem] leading-none min-w-4 h-4 justify-center"
            >{{ queueBadge }}</span>
            <span
              v-if="queueBlockedBadge > 0"
              class="absolute -top-1 -left-1 badge-color-red !px-1 !py-0 font-mono tabular-nums text-[0.625rem] leading-none min-w-4 h-4 justify-center"
            >{{ queueBlockedBadge }}</span>
          </template>
        </UiIconButton>
      </UiWithCommand>

      <span class="hidden md:inline-flex">
        <UiWithCommand v-slot="{ execute, disabled }" command="settings.open" placement="badge">
          <UiIconButton
            icon="i-ph-gear-six-duotone"
            tooltip="Settings"
            data-testid="cards-settings"
            :disabled="disabled"
            @click="execute"
          />
        </UiWithCommand>
      </span>

      <span class="hidden md:inline-flex">
        <UiWithCommand v-slot="{ execute }" command="action.theme" placement="badge">
          <UiIconButton
            :icon="isDark ? 'i-ph-sun-duotone' : 'i-ph-moon-duotone'"
            :tooltip="isDark ? 'Light mode' : 'Dark mode'"
            @click="execute"
          />
        </UiWithCommand>
      </span>

      <DropdownMenuRoot>
        <DropdownMenuTrigger as-child>
          <UiIconButton
            icon="i-ph-sliders-horizontal-bold"
            aria-label="More actions"
            v-tooltip="'More actions'"
            data-testid="cards-more-actions"
            class="md:hidden"
          />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :side-offset="6"
            :collision-padding="8"
            class="panel-floating z-dropdown min-w-48 rounded-lg p-1 shadow-lg outline-none"
            data-testid="cards-more-actions-menu"
          >
            <DropdownMenuItem
              :class="menuItemClass"
              :disabled="!settingsCommand.active.value"
              data-testid="cards-menu-settings"
              @select="runSettings"
            >
              <span class="i-ph-gear-six-duotone text-sm shrink-0" />
              <span class="flex-1">Settings</span>
              <UiKbd command="settings.open" />
            </DropdownMenuItem>
            <DropdownMenuItem
              :class="menuItemClass"
              :disabled="!themeCommand.active.value"
              data-testid="cards-menu-theme"
              @select="runTheme"
            >
              <span class="text-sm shrink-0" :class="isDark ? 'i-ph-sun-duotone' : 'i-ph-moon-duotone'" />
              <span class="flex-1">{{ isDark ? 'Light mode' : 'Dark mode' }}</span>
              <UiKbd command="action.theme" />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </header>

    <main class="flex-1 relative overflow-hidden">
      <template v-if="hydrating">
        <div class="h-full flex flex-col items-center justify-center gap-3 color-muted">
          <span class="i-octicon-sync-16 animate-spin text-2xl color-active" />
          <p class="text-sm">Loading pile…</p>
        </div>
      </template>

      <!-- While `advancing` is true the last card may still be sliding off,
           so we keep the stack mounted even when showDone has flipped on. -->
      <template v-else-if="showDone && !advancing">
        <CardsDone
          :pile-size="total"
          :processed-ops="cards.processedOps.value"
          :has-more-items="hasMoreItems"
          @another="doAnotherPile"
          @done="exit"
        />
      </template>

      <template v-else-if="currentCard || advancing">
        <CardsActions :busy="advancing">
          <CardsStack
            :pile="cards.pile.value"
            :index="cards.index.value"
          />
        </CardsActions>
      </template>

      <template v-else>
        <div class="h-full flex flex-col items-center justify-center gap-3 color-muted">
          <span class="i-ph-cards-duotone text-4xl" />
          <p>No card pile loaded.</p>
          <button
            type="button"
            class="btn-action text-sm"
            data-testid="cards-empty-create"
            @click="createNewPile"
          >
            <span class="i-ph-cards-three-duotone" />
            Create a new pile
          </button>
        </div>
      </template>
    </main>

    <PanelQueue v-if="!isHubMode" />

    <CardsCommentDialog
      v-if="currentCard"
      :key="currentCard.projectId"
      v-model:open="cards.commentDialogOpen.value"
      :project-id="currentCard.projectId"
      :item-number="currentCard.number"
      :kind="currentCard.kind"
      @submitted="onCommentSubmitted"
    />
  </div>
</template>

<style scoped>
/* Subtle dot grid so the empty space around the card has some texture. */
.cards-page {
  background-image: radial-gradient(circle, rgb(140 140 140 / 0.14) 1px, transparent 1px);
  background-size: 22px 22px;
  background-position: 0 0;
}

.dark .cards-page {
  background-image: radial-gradient(circle, rgb(220 220 220 / 0.08) 1px, transparent 1px);
}

.cards-header {
  container-type: inline-size;
  container-name: cards-header;
}

@container cards-header (max-width: 560px) {
  .cards-kind-sublabel {
    display: none;
  }
}
</style>
