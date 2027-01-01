<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import type { QueueEntry } from '#ghfs/server-types'
import type { SyncItemState } from '../../../src/types/sync-state'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { provideDetailScope } from '../../composables/useDetailScope'
import { renderMarkdownInline } from '../../composables/useMarkdown'
import { useLabelSuggestions } from '../../composables/useLabelSuggestions'
import { useOnlineState } from '../../composables/useOnlineState'
import { usePendingOps } from '../../composables/usePendingOps'
import { useQueueExecution } from '../../composables/useQueueExecution'
import { useRpc } from '../../composables/useRpc'
import { useSeenHistory } from '../../composables/useSeenHistory'
import { useSwrSync } from '../../composables/useSwrSync'
import { useUiState } from '../../composables/useUiState'
import DisplayAuthor from '../display/Author.vue'
import DisplayDateBadge from '../display/DateBadge.vue'
import DisplayItemStateIcon from '../display/ItemStateIcon.vue'
import DisplayLabel from '../display/Label.vue'
import DisplayPrReviewDecision from '../display/PrReviewDecision.vue'
import DisplayProjectIcon from '../display/ProjectIcon.vue'
import DisplayStatePill from '../display/StatePill.vue'
import UiBadge from '../ui/Badge.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import UiIconButton from '../ui/IconButton.vue'
import UiKbd from '../ui/Kbd.vue'
import UiWithCommand from '../ui/WithCommand.vue'
import PanelDetailComposer from './DetailComposer.vue'
import PanelDetailConversationTab from './DetailConversationTab.vue'
import PanelDetailLabelEditor from './DetailLabelEditor.vue'
import PanelDetailPrChangesTab from './DetailPrChangesTab.vue'
import PanelDetailPrCommitsTab from './DetailPrCommitsTab.vue'

const props = withDefaults(defineProps<{
  /** Override `state.selectedNumber` (used by cards mode). */
  number?: number | null
  /** Override the active project id (used by cards mode for cross-project rendering). */
  projectId?: string | null
  /** Compact mode hides the footer composer and the inline execute/discard bar. */
  compact?: boolean
  /** Show the project icon + owner/repo above the title. Enabled in cross-project views. */
  showRepo?: boolean
  /** Notice shown in the empty state when the selected item was removed on refresh. */
  closedNotice?: { number: number, kind: 'issue' | 'pull' } | null
}>(), {
  number: null,
  projectId: null,
  compact: false,
  showRepo: false,
  closedNotice: null,
})

const activeId = useActiveProjectId()
const effectiveProjectId = computed(() => props.projectId ?? activeId.value)
provideDetailScope({ projectId: effectiveProjectId.value })

const state = useAppState(props.projectId)
const rpc = useRpc()
const execution = useQueueExecution()
const ui = useUiState()
const seenHistory = useSeenHistory()
const { offline } = useOnlineState()

const effectiveNumber = computed<number | null>(() =>
  props.number != null ? props.number : state.selectedNumber.value,
)

const selected = computed<SyncItemState | null>(() => {
  const num = effectiveNumber.value
  if (num == null)
    return null
  return state.payload.value?.syncState.items[String(num)] ?? null
})

const item = computed(() => selected.value?.data.item ?? null)
const comments = computed(() => selected.value?.data.comments ?? [])
const pullMeta = computed(() => selected.value?.data.pull)
const commits = computed(() => selected.value?.data.commits ?? [])
const timeline = computed(() => selected.value?.data.timeline ?? [])
const reviewComments = computed(() => selected.value?.data.reviewComments ?? [])
const hasPatch = computed(() => Boolean(selected.value?.patchPath))
const labels = computed(() => item.value?.labels ?? [])
const hasAi = computed(() => state.payload.value?.repo.hasAi ?? false)
const { suggesting: suggestingLabels } = useLabelSuggestions()
const assignees = computed(() => item.value?.assignees ?? [])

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

onBeforeUnmount(() => {
  tabsResizeObserver?.disconnect()
})

type PrTab = 'conversation' | 'commits' | 'changes'
const prTab = computed<PrTab>({
  get() {
    return ui.uiState.lastPrTab ?? 'conversation'
  },
  set(next: PrTab) {
    ui.setLastPrTab(next)
  },
})

watch([item, prTab], () => nextTick(updateTabsScroll))

const pending = usePendingOps(computed(() => item.value?.number ?? null), props.projectId)

const effectiveState = computed<'open' | 'closed'>(() => {
  if (!item.value) return 'open'
  if (pending.direction.value === 'close') return 'closed'
  if (pending.direction.value === 'reopen') return 'open'
  return item.value.state
})

const stateLabel = computed(() => {
  if (!item.value)
    return 'open'
  const eff = effectiveState.value
  if (item.value.kind === 'pull') {
    if (eff === 'open')
      return pullMeta.value?.isDraft ? 'draft' : 'open'
    if (pullMeta.value?.merged) return 'merged'
    return 'closed'
  }
  if (eff === 'closed')
    return item.value.stateReason === 'not_planned' ? 'not planned' : 'closed'
  return 'open'
})

const kindLabel = computed(() => item.value?.kind === 'pull' ? 'pull request' : 'issue')
const hasToken = computed(() => state.payload.value?.repo.hasToken ?? false)

const repoProject = computed(() => {
  const payload = state.payload.value
  if (!payload)
    return null
  return { id: payload.projectId, repo: payload.repo.repo }
})

const titleText = computed(() => {
  const op = pending.pendingTitle.value?.op
  if (op && op.action === 'set-title')
    return (op as { title: string }).title
  return item.value?.title ?? ''
})
const titleIsPending = computed(() => !!pending.pendingTitle.value)
const titleHtml = computed(() => renderMarkdownInline(titleText.value))

const scrollContainer = ref<HTMLElement | null>(null)
const composerRef = ref<{ startEditing: (entry: QueueEntry) => void } | null>(null)

const swr = useSwrSync()
const isRefreshing = swr.isRefreshing(effectiveProjectId, effectiveNumber)

watch(effectiveNumber, () => {
  nextTick(() => {
    if (scrollContainer.value)
      scrollContainer.value.scrollTop = 0
  })
})

// Background-refresh the currently-viewed item if its cached data is older
// than the SWR TTL. Runs on every selection change including initial mount.
watch(
  [effectiveNumber, effectiveProjectId],
  ([number, projectId]) => {
    swr.checkAndRefresh(projectId, number)
  },
  { immediate: true },
)

// Mark the currently-viewed item as "seen". Fires on initial mount, every
// item switch, and whenever the comment count changes so a fresh sync that
// lands while the user is still on the item updates the last-seen point
// instead of leaving an old position behind.
watch(
  [effectiveNumber, effectiveProjectId, () => selected.value?.data.comments?.length ?? 0],
  () => {
    const num = effectiveNumber.value
    const projectId = effectiveProjectId.value
    const entry = selected.value
    if (num == null || !projectId || !entry)
      return
    const comments = entry.data.comments ?? []
    let lastCommentId: number | null = null
    let latestAt = ''
    for (const c of comments) {
      if (!c.createdAt)
        continue
      if (c.createdAt > latestAt) {
        latestAt = c.createdAt
        lastCommentId = c.id
      }
    }
    seenHistory.markSeen(`${projectId}#${num}`, {
      lastCommentId,
      lastSeenAt: new Date().toISOString(),
    })
  },
  { immediate: true },
)

function startEditingPendingComment(entry: QueueEntry) {
  composerRef.value?.startEditing(entry)
}

async function removePendingComment(entry: QueueEntry) {
  state.setError(null)
  try {
    await rpc.$call('ghfs:remove-queue-op', effectiveProjectId.value ?? '__default__', entry.id)
  }
  catch (error) {
    state.setError((error as Error).message)
  }
}

async function executeThisItem() {
  if (!item.value || state.executing.value)
    return
  if (offline.value)
    return
  const ids = pending.entries.value.map(e => e.id)
  if (!ids.length)
    return
  state.setError(null)
  state.setExecuting(true)
  try {
    const result = await execution.requestExecute(effectiveProjectId.value, ids)
    if (!result)
      state.setExecuting(false)
  }
  catch (error) {
    state.setError(`Execute failed: ${(error as Error).message}`)
    state.setExecuting(false)
  }
}

async function discardThisItem() {
  state.setError(null)
  for (const entry of pending.entries.value) {
    try {
      await rpc.$call('ghfs:remove-queue-op', effectiveProjectId.value ?? '__default__', entry.id)
    }
    catch (error) {
      state.setError((error as Error).message)
      return
    }
  }
}

</script>

<template>
  <div v-if="!item" class="h-full flex flex-col items-center justify-center">
    <UiEmptyState
      v-if="closedNotice"
      data-testid="detail-closed-notice"
      :icon="closedNotice.kind === 'pull' ? 'i-octicon-git-pull-request-closed-16' : 'i-octicon-issue-closed-16'"
      :title="`${closedNotice.kind === 'pull' ? 'Pull request' : 'Issue'} #${closedNotice.number} was closed on GitHub`"
      message="It was removed from the open list after the latest refresh."
      size="lg"
    />
    <UiEmptyState
      v-else
      icon="i-octicon-inbox-16"
      title="Select an item on the left to view it here"
      size="lg"
    >
      <template #hint>
        <p class="text-xs color-faint">
          Use <span class="kbd">j</span> <span class="kbd">k</span> to navigate items, <span class="kbd">↑</span> <span class="kbd">↓</span> to scroll.
        </p>
      </template>
    </UiEmptyState>
  </div>

  <article v-else class="h-full flex flex-col min-h-0 bg-base">
    <div
      v-if="showRepo && repoProject"
      class="flex items-center gap-2 px-6 pt-3 pb-1 text-xs color-muted"
      data-testid="detail-repo-line"
    >
      <DisplayProjectIcon :project="repoProject" :size="16" />
      <span class="font-mono">{{ repoProject.repo }}</span>
    </div>
    <header class="px-6 py-2.5 border-b border-base">
      <div class="flex items-start gap-2">
        <DisplayItemStateIcon :item="item" :pull="pullMeta" :pending="pending.direction.value" class="shrink-0 mt-[3px]" />
        <div class="flex-1 min-w-0">
          <h2
            class="font-medium text-lg leading-tight"
            :class="{ italic: titleIsPending }"
            data-testid="detail-title"
            v-html="titleHtml"
          />
          <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs color-muted">
            <span class="font-mono text-sm tabular-nums">#{{ item.number }}</span>
            <DisplayStatePill :state="(stateLabel as any)" :kind="item.kind" />
            <DisplayPrReviewDecision
              v-if="item.kind === 'pull' && pullMeta?.reviewDecision"
              :decision="pullMeta.reviewDecision"
            />
            <UiBadge
              v-if="pending.direction.value"
              color="yellow"
              icon="i-octicon-hourglass-16"
              size="xs"
              class="uppercase tracking-wide"
            >
              pending
            </UiBadge>
            <div v-if="item.author || item.createdAt" class="flex items-center gap-1.5 min-w-0">
              <DisplayAuthor
                v-if="item.author"
                :author="{ login: item.author, avatarUrl: item.authorAvatarUrl }"
                :size="14"
              />
              <span v-if="item.author && item.createdAt" class="color-faint">·</span>
              <DisplayDateBadge v-if="item.createdAt" :time="item.createdAt" />
            </div>
            <div class="ml-auto flex items-center gap-1 shrink-0">
              <span class="inline-flex w-4 h-4 items-center justify-center shrink-0">
                <span
                  v-if="isRefreshing"
                  class="i-octicon-sync-16 animate-spin color-muted text-sm"
                  :title="`Refreshing #${item.number} from GitHub…`"
                  data-testid="detail-swr-indicator"
                />
              </span>
              <UiWithCommand v-if="item?.url" command="list.open">
                <UiIconButton
                  as="a"
                  :href="item?.url"
                  target="_blank"
                  rel="noreferrer"
                  icon="i-ph-arrow-square-out-duotone"
                  size="sm"
                  tooltip="Open on GitHub"
                />
              </UiWithCommand>
            </div>
          </div>
        </div>
      </div>
    </header>

    <div class="border-b border-base text-xs">
      <UiWithCommand v-slot="{ execute, disabled }" command="item.labels" :show-kbd="false" class="!flex w-full">
        <button
          type="button"
          class="w-full min-w-0 pl-6 pr-4 py-1.5 flex items-start gap-1.5 text-left hover:bg-active transition outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500/40"
          data-testid="detail-labels-row"
          aria-label="Edit labels"
          :disabled="disabled"
          @click="execute"
        >
          <span class="i-octicon-tag-16 color-muted shrink-0 mt-0.5" />
          <span class="flex-1 min-w-0 flex flex-wrap items-center gap-1.5">
            <DisplayLabel v-for="label in labels" :key="label" :name="label" />
            <span v-if="!labels.length" class="color-faint italic">no labels</span>
          </span>
          <UiKbd command="item.labels" tone="muted" class="shrink-0 mt-0.5" />
        </button>
      </UiWithCommand>
      <UiWithCommand v-if="hasAi" v-slot="{ execute, disabled }" command="ai.suggest-labels" :show-kbd="false" class="!flex w-full">
        <button
          type="button"
          class="w-full min-w-0 pl-6 pr-4 py-1.5 flex items-center gap-1.5 text-left color-muted hover:bg-active transition outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500/40 disabled:op-mute"
          data-testid="detail-suggest-labels"
          :disabled="disabled"
          @click="execute"
        >
          <span :class="suggestingLabels ? 'i-ph-circle-notch-duotone animate-spin' : 'i-ph-sparkle-duotone'" class="shrink-0" />
          <span class="flex-1 min-w-0 truncate">{{ suggestingLabels ? 'Scoring labels…' : 'Suggest labels' }}</span>
          <UiKbd command="ai.suggest-labels" tone="muted" class="shrink-0" />
        </button>
      </UiWithCommand>
      <div
        v-if="assignees.length || item.milestone"
        class="px-6 py-1.5 flex flex-col gap-1.5"
      >
        <div v-if="assignees.length" class="flex items-start gap-1.5">
          <span class="i-octicon-person-16 color-muted shrink-0" />
          <div class="flex flex-1 min-w-0 flex-wrap items-center gap-1.5">
            <DisplayAuthor
              v-for="a in assignees"
              :key="a"
              :author="a"
              :size="14"
            />
          </div>
        </div>
        <div v-if="item.milestone" class="flex items-center gap-1.5">
          <span class="i-octicon-milestone-16 color-muted shrink-0" />
          <span class="font-mono italic truncate">{{ item.milestone }}</span>
        </div>
      </div>
    </div>

    <div
      v-if="pending.hasPending.value"
      class="pending-banner border-b border-yellow-500/30 bg-yellow-500/8"
    >
      <div class="pending-row px-6 py-2 flex items-center gap-3 text-sm">
        <span class="i-octicon-hourglass-16 color-yellow-600 dark:color-yellow-400 shrink-0" />
        <div class="flex-1 min-w-0">
          <span class="font-medium">
            {{ pending.entries.value.length }} pending change{{ pending.entries.value.length === 1 ? '' : 's' }}
          </span>
          <span class="color-muted"> queued for this {{ kindLabel }}</span>
        </div>
        <template v-if="!compact">
          <div class="pending-actions flex items-center gap-2 shrink-0">
            <button
              type="button"
              class="btn-action-sm"
              aria-label="Execute pending changes for this item"
              :disabled="state.executing.value || !hasToken || offline"
              :title="offline ? 'Offline — execute paused' : (hasToken ? 'Execute the pending changes for this item only' : 'No GitHub token available')"
              @click="executeThisItem"
            >
              <span :class="state.executing.value ? 'i-octicon-sync-16 animate-spin' : 'i-ph-play-duotone'" />
              <span class="pending-btn-label">Execute</span>
            </button>
            <button
              type="button"
              class="btn-action-sm"
              aria-label="Discard pending changes for this item"
              title="Discard pending changes for this item"
              @click="discardThisItem"
            >
              <span class="i-ph-trash-duotone" />
              <span class="pending-btn-label">Discard</span>
            </button>
          </div>
        </template>
      </div>
    </div>

    <TabsRoot
      v-if="item.kind === 'pull'"
      v-model="prTab"
      class="flex-1 flex flex-col min-h-0"
    >
      <div class="relative">
        <div
          ref="tabsScrollRef"
          class="detail-tabs overflow-x-auto overflow-y-hidden"
          @scroll="updateTabsScroll"
        >
          <TabsList class="flex w-max min-w-full items-stretch gap-1 px-4 pt-0.5 pb-px border-b border-base">
            <TabsTrigger
              value="conversation"
              class="tab-trigger shrink-0 whitespace-nowrap"
            >
              <span class="i-octicon-comment-discussion-16" />
              Conversation
              <span v-if="comments.length + timeline.length" class="tab-count">{{ comments.length + timeline.length }}</span>
              <UiWithCommand command="pr.tab.conversation" tone="muted" />
            </TabsTrigger>
            <TabsTrigger
              value="commits"
              class="tab-trigger shrink-0 whitespace-nowrap"
            >
              <span class="i-octicon-git-commit-16" />
              Commits
              <span v-if="commits.length" class="tab-count">{{ commits.length }}</span>
              <UiWithCommand command="pr.tab.commits" tone="muted" />
            </TabsTrigger>
            <TabsTrigger
              value="changes"
              class="tab-trigger shrink-0 whitespace-nowrap"
            >
              <span class="i-octicon-file-diff-16" />
              Changes
              <UiWithCommand command="pr.tab.changes" tone="muted" />
            </TabsTrigger>
          </TabsList>
        </div>
        <div
          v-if="canScrollTabsLeft"
          class="detail-tabs-fade-left pointer-events-none absolute inset-y-0 left-0 w-6 bg-base"
          aria-hidden="true"
        />
        <div
          v-if="canScrollTabsRight"
          class="detail-tabs-fade-right pointer-events-none absolute inset-y-0 right-0 w-6 bg-base"
          aria-hidden="true"
        />
      </div>
      <div ref="scrollContainer" data-scroll="detail" class="flex-1 overflow-y-auto">
        <TabsContent value="conversation">
          <PanelDetailConversationTab
            v-if="item"
            :item="item"
            :comments="comments"
            :timeline="timeline"
            :review-comments="reviewComments"
            :reviewer-states="pullMeta?.reviewerStates ?? []"
            :pending-comments="pending.pendingComments.value"
            @edit-pending="startEditingPendingComment"
            @remove-pending="removePendingComment"
          />
        </TabsContent>
        <TabsContent value="commits">
          <PanelDetailPrCommitsTab :commits="commits" />
        </TabsContent>
        <TabsContent value="changes">
          <PanelDetailPrChangesTab v-if="item" :number="item.number" :has-patch="hasPatch" />
        </TabsContent>
      </div>
    </TabsRoot>

    <div v-else ref="scrollContainer" data-scroll="detail" class="flex-1 overflow-y-auto">
      <PanelDetailConversationTab
        v-if="item"
        :item="item"
        :comments="comments"
        :timeline="timeline"
        :pending-comments="pending.pendingComments.value"
        @edit-pending="startEditingPendingComment"
        @remove-pending="removePendingComment"
      />
    </div>

    <footer v-if="!compact" class="border-t border-base px-6 py-3 bg-base">
      <PanelDetailComposer
        ref="composerRef"
        :number="item.number"
        :kind="item.kind"
      />
    </footer>
    <PanelDetailLabelEditor />
  </article>
</template>

<style scoped>
.detail-tabs {
  scrollbar-width: none;
}

.detail-tabs::-webkit-scrollbar {
  display: none;
}

.detail-tabs-fade-left {
  -webkit-mask-image: linear-gradient(to right, #000, transparent);
  mask-image: linear-gradient(to right, #000, transparent);
}

.detail-tabs-fade-right {
  -webkit-mask-image: linear-gradient(to left, #000, transparent);
  mask-image: linear-gradient(to left, #000, transparent);
}

.pending-banner {
  container-type: inline-size;
  container-name: pending-banner;
}

@container pending-banner (max-width: 460px) {
  .pending-btn-label {
    display: none;
  }
}

@container pending-banner (max-width: 260px) {
  .pending-row {
    flex-wrap: wrap;
    align-items: flex-start;
  }

  .pending-actions {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
