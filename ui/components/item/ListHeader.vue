<script setup lang="ts">
import type { ProjectSummary } from '#ghfs/rpc-types'
import { computed } from 'vue'
import UiKbd from '../ui/Kbd.vue'
import UiSearchField from '../ui/SearchField.vue'
import UiWithCommand from '../ui/WithCommand.vue'

const props = withDefaults(defineProps<{
  variant: 'project' | 'recent' | 'todo'
  project?: ProjectSummary | null
  projects?: ProjectSummary[]
  search?: string
  kind?: 'issue' | 'pull'
  counts?: { issues: number, pulls: number }
  searching?: boolean
  title?: string
  itemTotal?: number
  searchPlaceholder?: string
}>(), {
  project: null,
  projects: () => [],
  searching: false,
})

const emit = defineEmits<{
  'update:search': [value: string]
}>()

const searchModel = computed<string>({
  get: () => props.search ?? '',
  set: (v) => emit('update:search', v),
})

const showSearch = computed(() => props.search !== undefined)
const showTabs = computed(() => props.kind !== undefined && props.counts !== undefined)
const showTitle = computed(() => props.variant === 'todo')
</script>

<template>
  <div class="border-b border-base flex-none bg-base" data-testid="list-header">
    <div v-if="showSearch" >
      <UiSearchField
        v-model="searchModel"
        :placeholder="searchPlaceholder"
        class="px-3 py-2 rounded-0 border-t-0 border-x-0"
        data-shortcut="search"
        data-testid="list-header-search"
        command="search.focus"
      />
    </div>

    <div
      v-if="showTabs || showTitle || $slots.actions"
      class="list-header-tabs-row px-3 flex items-center gap-2"
    >
      <template v-if="showTitle">
        <h1 class="text-sm font-medium flex items-center gap-2 min-w-0">
          <span class="i-ph-bookmark-simple-duotone color-active shrink-0" />
          <span class="truncate">{{ title }}</span>
          <span v-if="itemTotal != null" class="font-mono color-muted tabular-nums">{{ itemTotal }}</span>
        </h1>
      </template>

      <nav v-if="showTabs" class="flex items-center gap-1 flex-none py2" aria-label="Kind">
        <UiWithCommand v-slot="{ execute, disabled }" command="tab.issues" :show-kbd="false">
          <button
            type="button"
            class="tab-pill h-6 px-2.5 py-1 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="[
              !searching && kind === 'issue'
                ? 'color-active font-medium bg-active'
                : 'color-muted hover:color-base',
              searching ? 'op50 cursor-default' : '',
            ]"
            :aria-label="`Issues, ${counts?.issues ?? 0}`"
            v-tooltip="'Issues'"
            :disabled="searching || disabled"
            data-testid="list-header-tab-issues"
            @click="execute"
          >
            <span class="i-octicon-issue-opened-16" />
            <span class="tab-label">Issues</span>
            <span class="tab-count font-mono tabular-nums">{{ counts?.issues ?? 0 }}</span>
            <span class="tab-kbd inline-flex items-center"><UiKbd command="tab.issues" aria-hidden="true" /></span>
          </button>
        </UiWithCommand>
        <UiWithCommand v-slot="{ execute, disabled }" command="tab.pulls" :show-kbd="false">
          <button
            type="button"
            class="tab-pill h-6 px-2.5 py-1 text-xs flex items-center gap-1.5 rounded transition outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
            :class="[
              !searching && kind === 'pull'
                ? 'color-active font-medium bg-active'
                : 'color-muted hover:color-base',
              searching ? 'op50 cursor-default' : '',
            ]"
            :aria-label="`Pulls, ${counts?.pulls ?? 0}`"
            v-tooltip="'Pulls'"
            :disabled="searching || disabled"
            data-testid="list-header-tab-pulls"
            @click="execute"
          >
            <span class="i-octicon-git-pull-request-16" />
            <span class="tab-label">Pulls</span>
            <span class="tab-count font-mono tabular-nums">{{ counts?.pulls ?? 0 }}</span>
            <span class="tab-kbd inline-flex items-center"><UiKbd command="tab.pulls" aria-hidden="true" /></span>
          </button>
        </UiWithCommand>
      </nav>

      <div class="flex-auto" />

      <div class="list-header-actions flex items-center gap-1 flex-none empty:hidden">
        <slot name="actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
@container item-list (min-width: 0px) {
  .list-header-tabs-row {
    padding-inline: 0.375rem;
    gap: 0.25rem;
  }

  .list-header-tabs-row .tab-pill {
    padding-inline: 0.375rem;
    gap: 0.25rem;
  }
}

@container item-list (max-width: 280px) {
  .tab-label {
    display: none;
  }
}

@container item-list (max-width: 215px) {
  .tab-count {
    display: none;
  }
}
</style>
