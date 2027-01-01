<script setup lang="ts">
import { computed } from 'vue'
import { ACTIONS_COLOR_HEX } from '#ghfs/action-colors'
import type { ActionName } from '#ghfs/action-colors'
import type { PendingOpAiOrigin } from '#ghfs/execute-types'
import type { QueueEntry } from '#ghfs/server-types'
import { EXECUTE_FILE_NAME, EXECUTE_MD_FILE_NAME } from '../../../src/constants'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useRpc } from '../../composables/useRpc'
import { actionMeta } from '../../utils/actionMeta'
import UiBadge from '../ui/Badge.vue'
import UiIconButton from '../ui/IconButton.vue'
import OpBody from './op/Body.vue'
import OpLabelAdmin from './op/LabelAdmin.vue'
import OpLabels from './op/Labels.vue'
import OpMerge from './op/Merge.vue'
import OpReaction from './op/Reaction.vue'
import OpUsers from './op/Users.vue'

interface Props {
  entry: QueueEntry
  projectId?: string
  showNumber?: boolean
}

const props = defineProps<Props>()
const emit = defineEmits<{ remove: [entry: QueueEntry], kept: [] }>()

const activeId = useActiveProjectId()
const state = useAppState(props.projectId)
const rpc = useRpc()

const op = computed(() => props.entry.op)
const meta = computed(() => actionMeta(op.value.action))
const accent = computed(() => (ACTIONS_COLOR_HEX as Record<string, string>)[op.value.action] ?? '#6b7280')

const SOURCE_ICON: Record<QueueEntry['source'], string> = {
  'execute.yml': 'i-octicon-file-code-16',
  'execute.md': 'i-octicon-markdown-16',
  'mirror': 'i-octicon-file-16',
}

const locationsValue = computed(() => {
  if (props.entry.locations?.length)
    return props.entry.locations
  return [{ source: props.entry.source, index: props.entry.index, filePath: props.entry.filePath }]
})

function locationPath(location: { source: QueueEntry['source'], filePath?: string }): string {
  switch (location.source) {
    case 'execute.yml': return EXECUTE_FILE_NAME
    case 'execute.md': return EXECUTE_MD_FILE_NAME
    case 'mirror': return location.filePath ?? ''
  }
}

// Untyped accessor: narrowing a discriminated union through a computed
// is awkward in template land, so we expose fields the section needs.
const opAny = computed(() => op.value as unknown as Record<string, unknown>)

const numberValue = computed(() => opAny.value.number as number | undefined)
const titleValue = computed(() => opAny.value.title as string | undefined)
const bodyValue = computed(() => opAny.value.body as string | undefined)
const labelsValue = computed(() => (opAny.value.labels as string[] | undefined) ?? [])
const assigneesValue = computed(() => (opAny.value.assignees as string[] | undefined) ?? [])
const reviewersValue = computed(() => (opAny.value.reviewers as string[] | undefined) ?? [])
const milestoneValue = computed(() => opAny.value.milestone as string | number | undefined)
const lockReasonValue = computed(() => opAny.value.reason as string | undefined)
const labelNameValue = computed(() => opAny.value.name as string | undefined)
const labelNewNameValue = computed(() => opAny.value.newName as string | undefined)
const labelColorValue = computed(() => opAny.value.color as string | undefined)
const labelDescriptionValue = computed(() => opAny.value.description as string | null | undefined)
const originValue = computed(() => opAny.value.origin as PendingOpAiOrigin | undefined)

const DRIFT_META: Record<string, { label: string, icon: string, color: string }> = {
  'needs-confirmation': { label: 'Remote changed', icon: 'i-ph-warning-duotone', color: 'yellow' },
  'hard-failure': { label: 'Will fail', icon: 'i-ph-x-circle-duotone', color: 'red' },
  'untracked': { label: 'Untracked', icon: 'i-ph-question-duotone', color: 'yellow' },
  'satisfied': { label: 'Satisfied', icon: 'i-ph-check-circle-duotone', color: 'green' },
}

const driftMeta = computed(() => props.entry.drift ? DRIFT_META[props.entry.drift.status] : undefined)
const canKeepSnapshot = computed(() => props.entry.drift?.status === 'needs-confirmation')

async function acknowledgeDrift() {
  const id = props.projectId ?? activeId.value ?? '__default__'
  state.setError(null)
  try {
    const queue = await rpc.$call('ghfs:keep-queue-op', id, props.entry.id)
    state.patchQueue(queue)
    emit('kept')
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}

const STATUS_META: Record<string, { label: string, color: string, icon: string }> = {
  'needs-confirmation': { label: 'Needs confirmation', color: 'yellow', icon: 'i-ph-warning-duotone' },
  'needs-review': { label: 'Needs review', color: 'purple', icon: 'i-ph-magnifying-glass-duotone' },
  'failed': { label: 'Failed', color: 'red', icon: 'i-ph-x-circle-duotone' },
  'conflict': { label: 'Conflict', color: 'red', icon: 'i-ph-warning-octagon-duotone' },
  'remote-applied-local-pending': { label: 'Local writeback pending', color: 'blue', icon: 'i-ph-cloud-check-duotone' },
  'applying': { label: 'Applying', color: 'blue', icon: 'i-octicon-sync-16' },
}

const statusMeta = computed(() => props.entry.status ? STATUS_META[props.entry.status] : undefined)

const isSimple = computed<boolean>(() => {
  const SIMPLE: ActionName[] = ['close', 'reopen', 'unlock', 'mark-ready-for-review', 'convert-to-draft', 'enqueue-merge', 'clear-milestone']
  return (SIMPLE as readonly string[]).includes(op.value.action)
})

async function openSource(location: { source: QueueEntry['source'], filePath?: string }) {
  const path = locationPath(location)
  if (!path)
    return
  const id = props.projectId ?? activeId.value ?? '__default__'
  state.setError(null)
  try {
    await rpc.$call('ghfs:open-in-editor', id, path)
  }
  catch (error) {
    state.setError(`${(error as Error).message}`)
  }
}
</script>

<template>
  <article
    class="panel-card overflow-hidden"
    data-testid="queue-entry-card"
    :data-action="op.action"
    :data-entry-id="entry.id"
    :data-source="entry.source"
  >
    <header class="flex items-center gap-2 px-3 py-2">
      <span
        class="badge gap-1 text-xs"
        :style="{ backgroundColor: `${accent}22`, color: accent }"
      >
        <span :class="meta.icon" />
        <span>{{ meta.label }}</span>
      </span>
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <span
          v-if="showNumber && numberValue != null"
          class="font-mono text-xs color-muted tabular-nums shrink-0"
        >#{{ numberValue }}</span>
        <span
          v-if="entry.title"
          class="text-xs color-base truncate"
        >{{ entry.title }}</span>
      </div>
      <UiBadge
        v-if="statusMeta"
        size="xs"
        :color="statusMeta.color"
        :icon="statusMeta.icon"
        :title="entry.statusMessage"
        data-testid="queue-op-status"
      >{{ statusMeta.label }}</UiBadge>
      <UiBadge
        v-if="originValue"
        size="xs"
        icon="i-ph-sparkle-duotone"
        :title="`Suggested by ${originValue.model}`"
        data-testid="queue-op-ai-origin"
      >AI</UiBadge>
      <UiIconButton
        v-for="location in locationsValue"
        :key="`${location.source}:${location.index}:${location.filePath ?? ''}`"
        :icon="SOURCE_ICON[location.source]"
        size="sm"
        :tooltip="`Open ${locationPath(location)} in editor`"
        class="hover-fade"
        data-testid="queue-entry-source-link"
        @click.stop="openSource(location)"
      />
      <UiIconButton
        icon="i-ph-trash-duotone"
        size="sm"
        tooltip="Remove from queue"
        class="hover-fade"
        data-testid="queue-entry-remove"
        @click.stop="emit('remove', entry)"
      />
    </header>

    <div
      v-if="entry.drift && driftMeta"
      class="flex items-start gap-1.5 mx-3 mb-2 rounded px-2 py-1.5 text-xs"
      :class="entry.drift.status === 'hard-failure' ? 'bg-red-500/10' : entry.drift.status === 'satisfied' ? 'bg-green-500/10' : 'bg-yellow-500/10'"
      data-testid="queue-entry-drift"
      :data-drift-status="entry.drift.status"
    >
      <span :class="[driftMeta.icon, 'mt-0.5 flex-none', entry.drift.status === 'hard-failure' ? 'color-red-600' : entry.drift.status === 'satisfied' ? 'color-green-600' : 'color-yellow-600']" />
      <div class="flex-1 min-w-0">
        <div class="font-medium">{{ driftMeta.label }}</div>
        <div class="color-muted break-words">{{ entry.drift.message }}</div>
      </div>
      <button
        v-if="canKeepSnapshot"
        type="button"
        class="btn-action-sm shrink-0"
        data-testid="queue-entry-keep"
        @click.stop="acknowledgeDrift"
      >
        Keep
      </button>
    </div>

    <p v-if="entry.statusMessage" class="flex items-start gap-1.5 px-3 pb-2 text-xs color-muted" data-testid="queue-op-status-message">
      <span class="i-ph-info-duotone mt-0.5 flex-none" />
      <span>{{ entry.statusMessage }}</span>
    </p>

    <div v-if="!isSimple" class="px-3 pb-3">
      <!-- set-title -->
      <div
        v-if="op.action === 'set-title' && titleValue"
        class="text-sm color-base font-medium border-l-2 border-base pl-3 italic"
      >{{ titleValue }}</div>

      <!-- body-carrying actions -->
      <OpBody
        v-else-if="(op.action === 'set-body' || op.action === 'add-comment' || op.action === 'close-with-comment' || op.action === 'review-comment' || op.action === 'request-changes' || op.action === 'approve') && bodyValue"
        :body="bodyValue"
      />
      <p
        v-else-if="op.action === 'approve' && !bodyValue"
        class="text-xs color-muted italic"
      >(no comment)</p>

      <!-- labels -->
      <OpLabels
        v-else-if="op.action === 'add-labels' || op.action === 'remove-labels' || op.action === 'set-labels'"
        :labels="labelsValue"
        :project-id="projectId"
        :origin="originValue"
      />

      <!-- repository label admin -->
      <OpLabelAdmin
        v-else-if="op.action === 'create-label' || op.action === 'update-label' || op.action === 'delete-label'"
        :action="op.action"
        :name="labelNameValue"
        :new-name="labelNewNameValue"
        :color="labelColorValue"
        :description="labelDescriptionValue"
        :project-id="projectId"
      />

      <!-- assignees / reviewers -->
      <OpUsers
        v-else-if="op.action === 'add-assignees' || op.action === 'remove-assignees' || op.action === 'set-assignees'"
        :users="assigneesValue"
      />
      <OpUsers
        v-else-if="op.action === 'request-reviewers' || op.action === 'remove-reviewers'"
        :users="reviewersValue"
      />

      <!-- set-milestone -->
      <span
        v-else-if="op.action === 'set-milestone' && milestoneValue != null"
        class="badge bg-#8881 dark:bg-#fff1 color-muted gap-1 text-xs"
      >
        <span class="i-octicon-milestone-16" />
        <span>{{ milestoneValue }}</span>
      </span>

      <!-- lock reason -->
      <span
        v-else-if="op.action === 'lock'"
        class="badge bg-#8881 dark:bg-#fff1 color-muted gap-1 text-xs"
      >
        <span class="i-octicon-lock-16" />
        <span>{{ lockReasonValue ?? 'no reason specified' }}</span>
      </span>

      <!-- merge -->
      <OpMerge
        v-else-if="op.action === 'merge'"
        :method="opAny.method as ('squash' | 'merge' | 'rebase' | undefined)"
        :commit-title="opAny.commitTitle as (string | undefined)"
        :commit-message="opAny.commitMessage as (string | undefined)"
      />

      <!-- reactions -->
      <OpReaction
        v-else-if="op.action === 'add-reaction' || op.action === 'remove-reaction'"
        :reaction="opAny.reaction as any"
        :target="opAny.target as any"
      />
    </div>

  </article>
</template>
