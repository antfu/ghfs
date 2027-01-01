<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { useHubState } from '../../composables/useHubState'
import type { SettingsTab } from '../../composables/useHubUiState'
import { useUiState } from '../../composables/useUiState'
import UiModal from '../ui/Modal.vue'
import PanelSettingsAccount from './SettingsAccount.vue'
import PanelSettingsGeneral from './SettingsGeneral.vue'
import PanelSettingsIgnored from './SettingsIgnored.vue'
import PanelSettingsKeys from './SettingsKeys.vue'
import PanelSettingsProjects from './SettingsProjects.vue'
import PanelSettingsTemplates from './SettingsTemplates.vue'

const open = defineModel<boolean>('open', { required: true })
const tab = defineModel<SettingsTab>('tab', { default: 'general' })

const hub = useHubState()
const ui = useUiState()
const isHubMode = computed(() => hub.capabilities.value?.mode === 'hub')
const ignoredCount = computed(() => (ui.uiState.ignored ?? []).length)

const tabsScrollRef = ref<HTMLElement | null>(null)
const canScrollTabsLeft = ref(false)
const canScrollTabsRight = ref(false)
let tabsResizeObserver: ResizeObserver | null = null

function updateTabsScroll() {
  const el = tabsScrollRef.value
  if (!el) {
    canScrollTabsLeft.value = false
    canScrollTabsRight.value = false
    return
  }
  canScrollTabsLeft.value = el.scrollLeft > 1
  canScrollTabsRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}

watch(tabsScrollRef, (el) => {
  tabsResizeObserver?.disconnect()
  tabsResizeObserver = null
  if (!el) {
    updateTabsScroll()
    return
  }
  if (typeof ResizeObserver !== 'undefined') {
    tabsResizeObserver = new ResizeObserver(updateTabsScroll)
    tabsResizeObserver.observe(el)
  }
  nextTick(updateTabsScroll)
})

watch([open, isHubMode, tab], () => nextTick(updateTabsScroll))

onBeforeUnmount(() => {
  tabsResizeObserver?.disconnect()
})
</script>

<template>
  <UiModal
    v-model:open="open"
    title="Settings"
    icon="i-ph-gear-six-duotone"
    description="Configure ghfs — identity, sync, API keys, saved replies, projects, and ignored items."
    width="w-[min(92vw,42rem)]"
    height="h-[36rem] max-h-[85vh]"
    data-testid="settings-dialog"
  >
    <TabsRoot v-model="tab" class="flex flex-col min-w-0" style="--settings-tabs-height: calc(2.375rem + 3px)">
      <div class="sticky top-0 z-1 bg-base relative">
        <div
          ref="tabsScrollRef"
          class="settings-tabs overflow-x-auto overflow-y-hidden"
          @scroll="updateTabsScroll"
        >
          <TabsList class="flex w-max min-w-full items-stretch gap-1 px-4 pt-0.5 pb-px border-b border-base">
        <TabsTrigger value="general" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-general">
          <span class="i-ph-gear-six-duotone" />
          General
        </TabsTrigger>
        <TabsTrigger value="account" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-account">
          <span class="i-ph-user-circle-duotone" />
          Account
        </TabsTrigger>
        <TabsTrigger v-if="isHubMode" value="projects" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-projects">
          <span class="i-ph-folder-duotone" />
          Projects
        </TabsTrigger>
        <TabsTrigger value="keys" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-keys">
          <span class="i-ph-key-duotone" />
          API keys
        </TabsTrigger>
        <TabsTrigger value="templates" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-templates">
          <span class="i-ph-chat-circle-text-duotone" />
          Saved replies
        </TabsTrigger>
        <TabsTrigger value="ignored" class="tab-trigger shrink-0 whitespace-nowrap" data-testid="settings-tab-ignored">
          <span class="i-ph-eye-slash-duotone" />
          Ignored
          <span v-if="ignoredCount > 0" class="tab-count">{{ ignoredCount }}</span>
        </TabsTrigger>
        </TabsList>
        </div>
        <div
          v-if="canScrollTabsLeft"
          class="settings-tabs-fade-left pointer-events-none absolute inset-y-0 left-0 w-6 bg-base"
          aria-hidden="true"
        />
        <div
          v-if="canScrollTabsRight"
          class="settings-tabs-fade-right pointer-events-none absolute inset-y-0 right-0 w-6 bg-base"
          aria-hidden="true"
        />
      </div>

      <div class="px-5 py-4 min-w-0">
        <TabsContent value="general">
          <PanelSettingsGeneral :active="open && tab === 'general'" />
        </TabsContent>
        <TabsContent value="account">
          <PanelSettingsAccount :active="open && tab === 'account'" />
        </TabsContent>
        <TabsContent v-if="isHubMode" value="projects">
          <PanelSettingsProjects :active="open && tab === 'projects'" />
        </TabsContent>
        <TabsContent value="keys">
          <PanelSettingsKeys :active="open && tab === 'keys'" />
        </TabsContent>
        <TabsContent value="templates">
          <PanelSettingsTemplates />
        </TabsContent>
        <TabsContent value="ignored">
          <PanelSettingsIgnored />
        </TabsContent>
      </div>
    </TabsRoot>

    <template #footer>
      <button
        type="button"
        class="btn-action-sm"
        @click="open = false"
      >
        Close
      </button>
    </template>
  </UiModal>
</template>

<style scoped>
.settings-tabs {
  scrollbar-width: none;
}

.settings-tabs::-webkit-scrollbar {
  display: none;
}

.settings-tabs-fade-left {
  -webkit-mask-image: linear-gradient(to right, #000, transparent);
  mask-image: linear-gradient(to right, #000, transparent);
}

.settings-tabs-fade-right {
  -webkit-mask-image: linear-gradient(to left, #000, transparent);
  mask-image: linear-gradient(to left, #000, transparent);
}
</style>
