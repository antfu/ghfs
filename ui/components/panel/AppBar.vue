<script setup lang="ts">
import type { CommandBinding } from '../../composables/useCommands'
import { computed, ref } from 'vue'
import { useRoute, useRouter } from '#imports'
import { useDark, useMediaQuery } from '@vueuse/core'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useCardsMode } from '../../composables/useCardsMode'
import { useCommand } from '../../composables/useCommands'
import { useHubQueue } from '../../composables/useHubQueue'
import { useHubState } from '../../composables/useHubState'
import { useHubUiState } from '../../composables/useHubUiState'
import { useLabelSuggestions } from '../../composables/useLabelSuggestions'
import { useOnlineState } from '../../composables/useOnlineState'
import { useQueue } from '../../composables/useQueue'
import { useRpc } from '../../composables/useRpc'
import DisplayProjectIcon from '../display/ProjectIcon.vue'
import HubProjectSwitcher from '../hub/ProjectSwitcher.vue'
import UiIconButton from '../ui/IconButton.vue'
import UiKbd from '../ui/Kbd.vue'
import UiWithCommand from '../ui/WithCommand.vue'
import PanelForceSyncDialog from './ForceSyncDialog.vue'
import QueueExecutePlanDialog from '../queue/ExecutePlanDialog.vue'

const props = withDefaults(defineProps<{
  mode?: 'project' | 'hub'
}>(), {
  mode: 'project',
})

const activeId = useActiveProjectId()
const state = useAppState()
const rpc = useRpc()
const isDark = useDark()
const hub = useHubState()
const hubUi = useHubUiState()
const router = useRouter()
const route = useRoute()
const { upCount, executableCount, unexecutableCount } = useQueue()
const { totalCount: hubQueueTotal } = useHubQueue()
const cards = useCardsMode()
const { offline } = useOnlineState()

const isHubMode = computed(() => hub.capabilities.value?.mode === 'hub')
const cardsHasPile = computed(() => cards.total.value > 0)
const onCardsPage = computed(() => route.path === '/cards')
const repoName = computed(() => state.payload.value?.repo.repo ?? 'connecting…')
const projectPath = computed(() => state.payload.value?.repo.projectPath ?? '')
const hasToken = computed(() => state.payload.value?.repo.hasToken ?? false)
const hasAi = computed(() => state.payload.value?.repo.hasAi ?? false)
const onGraphPage = computed(() => route.path.endsWith('/graph'))
const { suggesting: suggestingLabels } = useLabelSuggestions()
const pathCopied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copyProjectPath() {
  if (!projectPath.value)
    return
  try {
    await navigator.clipboard.writeText(projectPath.value)
    pathCopied.value = true
    if (copiedTimer)
      clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { pathCopied.value = false }, 1200)
  }
  catch {}
}

async function openProjectFolder() {
  if (!activeId.value)
    return
  try {
    await rpc.$call('ghfs:open-folder', activeId.value)
  }
  catch (error) {
    state.setError(`Open folder failed: ${(error as Error).message}`)
  }
}
const queueBadge = computed(() => (props.mode === 'hub' ? hubQueueTotal.value : executableCount.value))
const queueBlockedBadge = computed(() => (props.mode === 'hub' ? 0 : unexecutableCount.value))
const queueTooltip = computed(() => {
  if (props.mode === 'hub')
    return 'Quick view queue'
  if (upCount.value === 0)
    return 'Queue'
  if (unexecutableCount.value === 0)
    return `Queue — ${executableCount.value} executable`
  return `Queue — ${executableCount.value} executable, ${unexecutableCount.value} unexecutable`
})
const showHubBack = computed(() => isHubMode.value && props.mode === 'project')
const onRecentPage = computed(() => route.path === '/recent')
const onTodoPage = computed(() => route.path === '/todo')

const forceSyncDialogOpen = ref(false)

function onSyncClick(event: MouseEvent, execute: () => void) {
  if (event.shiftKey) {
    forceSyncDialogOpen.value = true
    return
  }
  execute()
}

const syncTooltip = computed(() => {
  if (offline.value)
    return 'Offline — sync paused'
  if (props.mode === 'hub')
    return hubUi.syncingAll.value ? 'Syncing all projects…' : 'Sync all projects'
  if (!hasToken.value)
    return 'No GitHub token available'
  return 'Sync from GitHub (⇧ for force sync)'
})

const syncing = computed(() => (props.mode === 'hub' ? hubUi.syncingAll.value : state.syncing.value))

const projectSyncCommand = useCommand('action.sync')
const hubSyncCommand = useCommand('hub.sync-all')
const queueCommand = useCommand('action.queue')
const aiCommand = useCommand('ai.suggest-all-labels')
const settingsCommand = useCommand('settings.open')
const themeCommand = useCommand('action.theme')

const projectCompact = useMediaQuery('(max-width: 330px)')
const hubCompact = useMediaQuery('(max-width: 460px)')
const compactActions = computed(() => (props.mode === 'hub' ? hubCompact.value : projectCompact.value))

const menuItemClass = 'flex items-center gap-2 px-2.5 py-1.5 text-sm rounded-md cursor-default select-none outline-none data-[highlighted]:bg-active data-[disabled]:op-50 data-[disabled]:pointer-events-none'

const syncMenuDisabled = computed(() => {
  if (syncing.value || offline.value)
    return true
  return props.mode === 'hub' ? !hubSyncCommand.active.value : !hasToken.value || !projectSyncCommand.active.value
})

function runSyncFromMenu() {
  if (syncMenuDisabled.value)
    return
  const binding = props.mode === 'hub' ? hubSyncCommand : projectSyncCommand
  void binding.command.value?.run()
}

function runQueueFromMenu() {
  if (!queueCommand.active.value)
    return
  void queueCommand.command.value?.run()
}

interface OverflowAction {
  id: string
  icon: string
  label: string
  disabled: boolean
  testid: string
  run: () => void
}

function overflowAction(id: string, icon: string, label: string, binding: CommandBinding, testid: string): OverflowAction {
  return {
    id,
    icon,
    label,
    disabled: !binding.active.value,
    testid,
    run: () => {
      if (binding.active.value)
        void binding.command.value?.run()
    },
  }
}

const overflowActions = computed<OverflowAction[]>(() => {
  const actions: OverflowAction[] = []
  if (props.mode === 'project' && hasAi.value)
    actions.push(overflowAction('ai.suggest-all-labels', 'i-ph-sparkle-duotone', 'Suggest labels', aiCommand, 'navbar-menu-suggest-labels'))
  actions.push(overflowAction('settings.open', 'i-ph-gear-six-duotone', 'Settings', settingsCommand, 'navbar-menu-settings'))
  actions.push(overflowAction('action.theme', isDark.value ? 'i-ph-sun-duotone' : 'i-ph-moon-duotone', isDark.value ? 'Light mode' : 'Dark mode', themeCommand, 'navbar-menu-theme'))
  return actions
})
</script>

<template>
  <header
    class="sticky top-0 z-nav panel-floating border-x-0 border-t-0 flex flex-none items-center gap-1 px-3 md:gap-2 md:px-4 h-14"
    data-testid="navbar"
  >
    <div class="flex items-center gap-1 sm:gap-2 min-w-0" :class="mode === 'project' ? 'flex-1' : 'flex-none'">
      <UiWithCommand v-if="showHubBack" v-slot="{ execute, disabled }" command="hub.back" placement="badge">
        <UiIconButton
          icon="i-octicon-organization-16"
          tooltip="Back to hub home"
          aria-label="Hub home"
          data-testid="navbar-hub-home"
          active
          :disabled="disabled"
          @click="execute"
        />
      </UiWithCommand>
      <template v-else-if="mode === 'hub'">
        <span class="i-octicon-organization-16 text-lg color-active shrink-0" />
        <span class="text-sm font-semibold hidden md:inline">ghfs hub</span>
      </template>
      <template v-else>
        <DisplayProjectIcon
          v-if="activeId && state.payload.value"
          :project="{ id: activeId, repo: state.payload.value.repo.repo }"
          :size="20"
          fallback-class="color-base"
          class="shrink-0"
        />
        <span v-else class="i-octicon-mark-github-16 text-lg color-base shrink-0" />
      </template>
      <HubProjectSwitcher v-if="isHubMode && activeId && mode === 'project'" :project-id="activeId" />
      <span
        v-else-if="mode === 'project'"
        class="font-mono text-sm truncate min-w-0"
        :title="repoName"
        v-tooltip="repoName"
        data-testid="navbar-repo"
      >{{ repoName }}</span>
      <template v-if="mode === 'project' && projectPath">
        <div class="hidden md:flex items-center gap-2">
          <UiIconButton
            icon="i-ph-folder-open-duotone"
            tooltip="Open project folder"
            aria-label="Open project folder"
            data-testid="navbar-open-folder"
            @click="openProjectFolder"
          />
          <UiIconButton
            :icon="pathCopied ? 'i-ph-check-bold' : 'i-ph-copy-duotone'"
            :tooltip="pathCopied ? 'Copied!' : 'Copy project path'"
            aria-label="Copy project path"
            data-testid="navbar-copy-path"
            @click="copyProjectPath"
          />
        </div>
        <DropdownMenuRoot>
          <DropdownMenuTrigger as-child>
            <UiIconButton
              icon="i-ph-dots-three-bold"
              aria-label="Project actions"
              v-tooltip="'Project actions'"
              data-testid="navbar-project-menu-trigger"
              class="md:hidden"
            />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent
              align="start"
              :side-offset="6"
              :collision-padding="8"
              class="panel-floating z-dropdown min-w-52 rounded-lg p-1 shadow-lg outline-none"
              data-testid="navbar-project-menu"
            >
              <DropdownMenuItem :class="menuItemClass" data-testid="navbar-menu-open-folder" @select="openProjectFolder">
                <span class="i-ph-folder-open-duotone text-sm shrink-0" />
                <span class="flex-1">Open project folder</span>
              </DropdownMenuItem>
              <DropdownMenuItem :class="menuItemClass" data-testid="navbar-menu-copy-path" @select="copyProjectPath">
                <span class="text-sm shrink-0" :class="pathCopied ? 'i-ph-check-bold' : 'i-ph-copy-duotone'" />
                <span class="flex-1">{{ pathCopied ? 'Copied!' : 'Copy project path' }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenuRoot>
      </template>
    </div>

    <template v-if="mode === 'hub'">
      <div class="hub-left-divider h-6 border-l border-base mx-1 flex-none" />
      <nav class="flex items-center gap-1 flex-none" aria-label="Hub sections">
        <UiWithCommand v-slot="{ execute, disabled }" command="hub.home" :show-kbd="false">
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="route.path === '/' ? 'color-active font-medium bg-active' : 'color-muted hover:color-base'"
            aria-label="Projects"
            v-tooltip="'Projects'"
            data-testid="navbar-hub-home-link"
            :disabled="disabled"
            @click="execute"
          >
            <span class="i-octicon-organization-16" />
            <span class="hidden md:inline">Projects</span>
            <UiKbd command="hub.home" aria-hidden="true" />
          </button>
        </UiWithCommand>
        <UiWithCommand v-slot="{ execute, disabled }" command="hub.recent" :show-kbd="false">
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="onRecentPage ? 'color-active font-medium bg-active' : 'color-muted hover:color-base'"
            aria-label="Recent"
            v-tooltip="'Recent'"
            data-testid="navbar-hub-recent-link"
            :disabled="disabled"
            @click="execute"
          >
            <span class="i-octicon-history-16" />
            <span class="hidden md:inline">Recent</span>
            <UiKbd command="hub.recent" aria-hidden="true" />
          </button>
        </UiWithCommand>
        <UiWithCommand v-slot="{ execute, disabled }" command="hub.todo" :show-kbd="false">
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="onTodoPage ? 'color-active font-medium bg-active' : 'color-muted hover:color-base'"
            aria-label="Todo"
            v-tooltip="'Todo'"
            data-testid="navbar-hub-todo-link"
            :disabled="disabled"
            @click="execute"
          >
            <span class="i-ph-bookmark-simple-duotone" />
            <span class="hidden md:inline">Todo</span>
            <UiKbd command="hub.todo" aria-hidden="true" />
          </button>
        </UiWithCommand>
        <UiWithCommand v-if="cardsHasPile" v-slot="{ execute, disabled }" command="hub.cards" :show-kbd="false">
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="onCardsPage ? 'color-active font-medium bg-active' : 'color-muted hover:color-base'"
            aria-label="Cards"
            v-tooltip="'Cards'"
            data-testid="navbar-hub-cards-link"
            :disabled="disabled"
            @click="execute"
          >
            <span class="i-ph-cards-three-duotone" />
            <span class="hidden md:inline">Cards</span>
            <UiKbd command="hub.cards" aria-hidden="true" />
          </button>
        </UiWithCommand>
      </nav>
    </template>

    <div v-if="mode === 'hub'" class="flex-auto" />

    <span
      v-if="offline"
      class="flex items-center gap-1 px-1.5 py-0.5 rounded text-xs color-yellow-700 dark:color-yellow-300 bg-yellow-500/10"
      title="Offline — sync, queue execution, and auto-sync are paused"
      data-testid="navbar-offline-indicator"
    >
      <span class="i-ph-cloud-slash-duotone text-sm" />
      <span class="hidden sm:inline">Offline</span>
    </span>

    <div class="h-6 border-l border-base mx-1 flex-none hidden sm:block" />

    <UiWithCommand v-if="mode === 'project' && !compactActions" v-slot="{ execute, disabled }" command="action.sync" placement="badge">
      <UiIconButton
        icon="i-octicon-sync-16"
        :tooltip="syncTooltip"
        :disabled="syncing || !hasToken || offline || disabled"
        :spinning="syncing"
        @click="(e: MouseEvent) => onSyncClick(e, execute)"
      />
    </UiWithCommand>
    <UiWithCommand v-else-if="mode === 'hub' && !compactActions" v-slot="{ execute }" command="hub.sync-all" placement="badge">
      <UiIconButton
        icon="i-octicon-sync-16"
        :tooltip="syncTooltip"
        :disabled="syncing || offline"
        :spinning="syncing"
        data-testid="navbar-hub-sync-all"
        @click="execute"
      />
    </UiWithCommand>

    <UiWithCommand v-if="mode === 'project'" v-slot="{ execute, disabled }" command="view.graph" placement="badge">
      <UiIconButton
        icon="i-ph-graph-duotone"
        :tooltip="onGraphPage ? 'Back to list' : 'Graph view'"
        :active="onGraphPage"
        :disabled="disabled"
        data-testid="navbar-graph-toggle"
        @click="execute"
      />
    </UiWithCommand>

    <span class="hidden md:inline-flex">
      <UiWithCommand v-if="mode === 'project' && hasAi" v-slot="{ execute, disabled }" command="ai.suggest-all-labels" placement="badge">
        <UiIconButton
          icon="i-ph-sparkle-duotone"
          tooltip="Suggest labels for unlabeled items"
          :disabled="disabled"
          :spinning="suggestingLabels"
          data-testid="navbar-suggest-labels"
          @click="execute"
        />
      </UiWithCommand>
    </span>

    <UiWithCommand v-if="mode === 'project' && !compactActions" v-slot="{ execute, disabled }" command="action.queue" placement="badge">
      <UiIconButton
        icon="i-octicon-list-unordered-16"
        :tooltip="queueTooltip"
        :active="state.queueOpen.value"
        data-testid="navbar-queue-toggle"
        :disabled="disabled"
        @click="execute"
      >
        <template #badge>
          <span
            v-if="queueBadge > 0"
            class="absolute -top-1 -right-1 badge-color-green !px-1 !py-0 font-mono tabular-nums text-[0.625rem] leading-none min-w-4 h-4 justify-center"
            data-testid="queue-badge"
          >{{ queueBadge }}</span>
          <span
            v-if="queueBlockedBadge > 0"
            class="absolute -top-1 -left-1 badge-color-red !px-1 !py-0 font-mono tabular-nums text-[0.625rem] leading-none min-w-4 h-4 justify-center"
            data-testid="queue-blocked-badge"
          >{{ queueBlockedBadge }}</span>
        </template>
      </UiIconButton>
    </UiWithCommand>
    <UiWithCommand v-else-if="mode === 'hub' && !compactActions" v-slot="{ execute, disabled }" command="action.queue" placement="badge">
      <UiIconButton
        icon="i-ph-list-checks-duotone"
        tooltip="Quick view queue"
        :active="hubUi.queueDrawerOpen.value"
        data-testid="navbar-hub-queue-drawer-toggle"
        :disabled="disabled"
        @click="execute"
      >
        <template #badge>
          <span
            v-if="queueBadge > 0"
            class="absolute -top-1 -right-1 badge-color-green !px-1 !py-0 font-mono tabular-nums text-[0.625rem] leading-none min-w-4 h-4 justify-center"
          >{{ queueBadge }}</span>
        </template>
      </UiIconButton>
    </UiWithCommand>

    <span class="hidden md:inline-flex">
      <UiWithCommand v-slot="{ execute, disabled }" command="settings.open" placement="badge">
        <UiIconButton
          icon="i-ph-gear-six-duotone"
          tooltip="Settings"
          data-testid="navbar-settings"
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
          data-testid="navbar-more-actions"
          class="md:hidden"
        />
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent
          align="end"
          :side-offset="6"
          :collision-padding="8"
          class="panel-floating z-dropdown min-w-52 rounded-lg p-1 shadow-lg outline-none"
          data-testid="navbar-more-actions-menu"
        >
          <template v-if="compactActions">
            <DropdownMenuItem
              :class="menuItemClass"
              :disabled="syncMenuDisabled"
              data-testid="navbar-menu-sync"
              @select="runSyncFromMenu"
            >
              <span class="i-octicon-sync-16 text-sm shrink-0" :class="syncing ? 'animate-spin' : ''" />
              <span class="flex-1">{{ mode === 'hub' ? 'Sync all projects' : 'Sync from GitHub' }}</span>
              <UiKbd :command="mode === 'hub' ? 'hub.sync-all' : 'action.sync'" />
            </DropdownMenuItem>
            <DropdownMenuItem
              :class="menuItemClass"
              :disabled="!queueCommand.active.value"
              data-testid="navbar-menu-queue"
              @select="runQueueFromMenu"
            >
              <span class="text-sm shrink-0" :class="mode === 'hub' ? 'i-ph-list-checks-duotone' : 'i-octicon-list-unordered-16'" />
              <span class="flex-1">{{ mode === 'hub' ? 'Quick view queue' : 'Queue' }}</span>
              <span v-if="queueBadge > 0" class="tab-count">{{ queueBadge }}</span>
              <UiKbd command="action.queue" />
            </DropdownMenuItem>
            <DropdownMenuSeparator class="my-1 h-px bg-base" />
          </template>
          <DropdownMenuItem
            v-for="action in overflowActions"
            :key="action.id"
            :class="menuItemClass"
            :disabled="action.disabled"
            :data-testid="action.testid"
            @select="action.run"
          >
            <span class="shrink-0 text-sm" :class="action.icon" />
            <span class="flex-1">{{ action.label }}</span>
            <UiKbd :command="action.id" />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>

    <PanelForceSyncDialog v-if="mode === 'project'" v-model:open="forceSyncDialogOpen" />
    <QueueExecutePlanDialog v-if="mode === 'project'" />
  </header>
</template>

<style scoped>
@media (max-width: 340px) {
  .hub-left-divider {
    display: none;
  }
}
</style>
