<script setup lang="ts">
import type { QueuePlanItem } from '#ghfs/server-types'
import { computed } from 'vue'
import { useQueueExecution } from '../../composables/useQueueExecution'
import { actionMeta } from '../../utils/actionMeta'
import UiModal from '../ui/Modal.vue'

const exec = useQueueExecution()
const open = computed({
  get: () => exec.state.open,
  set: (value: boolean) => {
    if (!value)
      exec.cancelExecute()
    else
      exec.state.open = true
  },
})

const visibleItems = computed(() =>
  (exec.state.plan?.items ?? []).filter(item => item.status !== 'source-conflict'),
)

const hasUnresolvedSourceConflicts = computed(() => (exec.state.plan?.sourceConflicts.length ?? 0) > 0)

const statusClass: Record<string, string> = {
  ready: 'bg-green-500/10 color-green-700 dark:color-green-300',
  satisfied: 'bg-green-500/10 color-green-700 dark:color-green-300',
  recovering: 'bg-blue-500/10 color-blue-700 dark:color-blue-300',
  'needs-review': 'bg-purple-500/10 color-purple-700 dark:color-purple-300',
  'needs-confirmation': 'bg-yellow-500/10 color-yellow-700 dark:color-yellow-300',
  'hard-failure': 'bg-red-500/10 color-red-700 dark:color-red-300',
  untracked: 'bg-yellow-500/10 color-yellow-700 dark:color-yellow-300',
  error: 'bg-red-500/10 color-red-700 dark:color-red-300',
}

function statusLabel(status: string): string {
  return status.replaceAll('-', ' ')
}

function choiceLabel(item: QueuePlanItem, choice: string): string {
  if (item.status === 'hard-failure') {
    if (choice === 'discard')
      return 'Delete'
    if (choice === 'continue')
      return 'Force apply'
    return 'Skip'
  }
  if (item.status === 'untracked') {
    if (choice === 'discard')
      return 'Delete'
    if (choice === 'continue')
      return 'Continue anyway'
    return 'Skip'
  }
  if (item.status === 'error')
    return 'Skip'
  if (choice === 'discard')
    return 'Delete'
  if (choice === 'continue')
    return 'Keep & run'
  if (choice === 'keep')
    return 'Keep state'
  return 'Skip'
}

function opTitle(item: QueuePlanItem): string {
  const op = item.op as unknown as Record<string, unknown>
  return typeof op.number === 'number' ? `#${op.number}` : String(op.name ?? '')
}
</script>

<template>
  <UiModal
    v-model:open="open"
    icon="i-ph-play-duotone"
    width="w-[min(94vw,44rem)]"
    title="Review execution plan"
    data-testid="execute-plan-dialog"
  >
    <div class="px-5 py-4 flex flex-col gap-3 max-h-[60vh] overflow-y-auto text-sm">
      <div v-if="exec.state.loading" class="text-xs color-muted">
        Checking remote state…
      </div>
      <div v-if="exec.state.error" class="rounded bg-red-500/10 px-3 py-2 text-xs color-red-600">
        {{ exec.state.error }}
      </div>

      <ul v-if="exec.state.plan?.warnings.length" class="flex flex-col gap-1 text-xs color-muted">
        <li v-for="(warning, i) in exec.state.plan.warnings" :key="i" class="flex gap-1.5">
          <span class="i-ph-warning-duotone mt-0.5 flex-none color-yellow-600" />
          <span>{{ warning }}</span>
        </li>
      </ul>

      <section v-if="exec.state.plan?.sourceConflicts.length" class="flex flex-col gap-2">
        <div class="text-xs font-medium">Source conflicts</div>
        <div
          v-for="group in exec.state.plan.sourceConflicts"
          :key="group.id"
          class="rounded border border-red-500/30 px-3 py-2 text-xs flex flex-col gap-1.5"
          data-testid="dialog-source-conflict"
        >
          <div class="font-mono color-muted">{{ group.field }}</div>
          <div v-for="alt in group.alternatives" :key="alt.source" class="flex items-center gap-2">
            <span class="font-mono color-muted shrink-0">{{ alt.source }}</span>
            <span class="flex-1 break-words">{{ alt.value }}</span>
            <button
              type="button"
              class="btn-action-sm shrink-0"
              :disabled="exec.state.loading"
              @click="exec.resolveSourceConflict(group.id, { type: 'source', source: alt.source })"
            >
              Use
            </button>
          </div>
          <div class="flex justify-end">
            <button
              type="button"
              class="btn-action-sm text-xs"
              :disabled="exec.state.loading"
              @click="exec.resolveSourceConflict(group.id, { type: 'discard-all' })"
            >
              Discard all
            </button>
          </div>
        </div>
      </section>

      <div v-if="visibleItems.length === 0 && !exec.state.plan?.sourceConflicts.length" class="text-xs color-muted">
        Nothing to execute.
      </div>

      <ul v-else class="flex flex-col gap-2">
        <li
          v-for="item in visibleItems"
          :key="item.entryId"
          class="rounded border border-base px-3 py-2 flex flex-col gap-1.5"
          :data-testid="`execute-plan-item-${item.entryId}`"
          :data-status="item.status"
        >
          <div class="flex items-center gap-2 flex-wrap">
            <span class="badge shrink-0 gap-1 text-xs" :class="statusClass[item.status]">
              {{ statusLabel(item.status) }}
            </span>
            <span :class="actionMeta(item.op.action).icon" class="color-muted" />
            <span class="text-xs font-medium">{{ actionMeta(item.op.action).label }}</span>
            <span class="text-xs font-mono color-muted">{{ opTitle(item) }}</span>
            <span class="text-xs color-muted truncate">{{ item.sources.join(' / ') }}</span>
          </div>
          <p v-if="item.message" class="text-xs color-muted break-words">
            {{ item.message }}
          </p>
          <p v-if="item.lastStatus && item.lastStatus !== 'needs-confirmation'" class="text-xs color-muted">
            Last attempt: {{ item.lastStatus }}<span v-if="item.lastMessage"> — {{ item.lastMessage }}</span>
          </p>
          <div v-if="item.choices.length" class="flex items-center gap-1.5 flex-wrap">
            <button
              v-for="choice in item.choices"
              :key="choice"
              type="button"
              class="btn-action-sm text-xs"
              :class="exec.state.decisions[item.entryId] === choice ? 'border-primary-500 color-active bg-primary-500/10' : ''"
              :data-testid="`execute-plan-choice-${choice}`"
              @click="exec.setDecision(item.entryId, choice)"
            >
              {{ choiceLabel(item, choice) }}
            </button>
          </div>
        </li>
      </ul>
    </div>

    <template #footer>
      <button class="btn-action-sm" @click="exec.cancelExecute()">
        Cancel
      </button>
      <button
        class="btn-primary text-sm"
        :disabled="exec.state.loading || exec.state.executing || hasUnresolvedSourceConflicts || visibleItems.length === 0"
        data-testid="execute-plan-confirm"
        @click="exec.confirmExecute()"
      >
        <span v-if="exec.state.executing" class="i-ph-spinner-gap animate-spin" />
        <span v-else class="i-ph-play-duotone" />
        Execute {{ visibleItems.length }}
      </button>
    </template>
  </UiModal>
</template>
