<script setup lang="ts">
import type { GraphEdge, GraphNode } from '#ghfs/graph-model'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from '#imports'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useGraphView } from '../../composables/useGraphView'
import { useProjectPayload } from '../../composables/useProjectPayload'
import DisplayLabel from '../display/Label.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import UiIconButton from '../ui/IconButton.vue'
import UiProgressToast from '../ui/ProgressToast.vue'
import UiWithCommand from '../ui/WithCommand.vue'
import GraphCanvas from '../graph/Canvas.vue'
import GraphLabelManager from '../graph/LabelManager.vue'
import PanelAppBar from './AppBar.vue'
import PanelQueue from './Queue.vue'

const props = defineProps<{ projectId: string }>()

const activeId = useActiveProjectId()
activeId.value = props.projectId
const state = useAppState(props.projectId)
const payload = useProjectPayload()
const router = useRouter()
const graph = useGraphView(() => props.projectId)

watch(() => props.projectId, (id) => {
  activeId.value = id
  state.selectItem(null)
  payload.ensureLoaded(id)
}, { immediate: true })

const canvas = ref<InstanceType<typeof GraphCanvas>>()
const legendScrollRef = ref<HTMLElement | null>(null)
const canScrollLegendLeft = ref(false)
const canScrollLegendRight = ref(false)
let legendResizeObserver: ResizeObserver | null = null

function updateLegendScroll() {
  const el = legendScrollRef.value
  if (!el) {
    canScrollLegendLeft.value = false
    canScrollLegendRight.value = false
    return
  }
  canScrollLegendLeft.value = el.scrollLeft > 1
  canScrollLegendRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}

watch(legendScrollRef, (el) => {
  legendResizeObserver?.disconnect()
  legendResizeObserver = null
  if (!el) {
    updateLegendScroll()
    return
  }
  if (typeof ResizeObserver !== 'undefined') {
    legendResizeObserver = new ResizeObserver(updateLegendScroll)
    legendResizeObserver.observe(el)
  }
  nextTick(updateLegendScroll)
})

onBeforeUnmount(() => {
  legendResizeObserver?.disconnect()
})

const hasAi = computed(() => state.payload.value?.repo.hasAi ?? false)
const itemCount = computed(() => graph.model.value?.nodes.filter(n => n.kind === 'item').length ?? 0)
const linkCount = computed(() => graph.model.value?.edges.filter(e => e.kind !== 'label').length ?? 0)

const hover = ref<{ node?: GraphNode, edge?: GraphEdge, x: number, y: number } | null>(null)

const EDGE_LABELS: Record<GraphEdge['kind'], string> = {
  'label': 'label',
  'reference': 'referenced',
  'closes': 'closes',
  'duplicate': 'marked duplicate',
  'closed-together': 'closed by the same commit',
  'suspected-duplicate': 'suspected duplicate',
}

const LEGEND: Array<{ kind: GraphEdge['kind'], class: string }> = [
  { kind: 'reference', class: 'border-t border-#888' },
  { kind: 'closes', class: 'border-t-2 border-green-600' },
  { kind: 'duplicate', class: 'border-t-2 border-dashed border-red-600' },
  { kind: 'closed-together', class: 'border-t-2 border-dotted border-purple-600' },
  { kind: 'suspected-duplicate', class: 'border-t-2 border-dashed border-orange-700' },
]

function onSelect(number: number) {
  router.push(graph.itemRoute(number))
}

function onEdgeClick(edge: GraphEdge) {
  if (edge.kind === 'suspected-duplicate')
    graph.queueCloseAsDuplicate(edge)
}

function onSelectLabel(name: string) {
  graph.openLabelManager(name)
}
</script>

<template>
  <div class="h-full flex flex-col" data-testid="graph-page">
    <PanelAppBar mode="project" />

    <div class="graph-toolbar flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 border-b border-base text-xs">
      <span class="color-muted tabular-nums whitespace-nowrap shrink-0">{{ itemCount }} items · {{ linkCount }} links</span>
      <div class="relative min-w-0 flex-1">
        <div
          ref="legendScrollRef"
          class="graph-legend overflow-x-auto overflow-y-hidden"
          @scroll="updateLegendScroll"
        >
          <div class="flex w-max items-center gap-3">
            <span
              v-for="entry in LEGEND"
              :key="entry.kind"
              class="inline-flex items-center gap-1.5 color-muted whitespace-nowrap shrink-0"
            >
              <span class="inline-block w-4 shrink-0" :class="entry.class" />
              {{ EDGE_LABELS[entry.kind] }}
            </span>
          </div>
        </div>
        <div
          v-if="canScrollLegendLeft"
          class="graph-legend-fade-left pointer-events-none absolute inset-y-0 left-0 w-4 bg-base"
          aria-hidden="true"
        />
        <div
          v-if="canScrollLegendRight"
          class="graph-legend-fade-right pointer-events-none absolute inset-y-0 right-0 w-4 bg-base"
          aria-hidden="true"
        />
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button
          type="button"
          class="btn-action text-xs shrink-0 whitespace-nowrap"
          :class="graph.includeClosed.value ? 'btn-action-active' : ''"
          aria-label="Show closed"
          v-tooltip="'Show closed'"
          data-testid="graph-include-closed"
          @click="graph.includeClosed.value = !graph.includeClosed.value"
        >
          <span class="i-octicon-issue-closed-16" />
          <span class="graph-action-label">Show closed</span>
        </button>
        <UiWithCommand v-slot="{ execute, disabled }" command="graph.manage-labels">
          <button
            type="button"
            class="btn-action text-xs shrink-0 whitespace-nowrap"
            :disabled="disabled"
            aria-label="Labels"
            v-tooltip="'Labels'"
            data-testid="graph-manage-labels"
            @click="execute"
          >
            <span class="i-octicon-tag-16" />
            <span class="graph-action-label">Labels</span>
          </button>
        </UiWithCommand>
        <UiWithCommand v-if="hasAi" v-slot="{ execute, disabled }" command="graph.find-duplicates">
          <button
            type="button"
            class="btn-action text-xs shrink-0 whitespace-nowrap"
            :disabled="disabled"
            :aria-label="graph.findingDuplicates.value ? 'Checking pairs…' : 'Find duplicates'"
            v-tooltip="graph.findingDuplicates.value ? 'Checking pairs…' : 'Find duplicates'"
            data-testid="graph-find-duplicates"
            @click="execute"
          >
            <span :class="graph.findingDuplicates.value ? 'i-ph-circle-notch-duotone animate-spin' : 'i-ph-sparkle-duotone'" />
            <span class="graph-action-label">{{ graph.findingDuplicates.value ? 'Checking pairs…' : 'Find duplicates' }}</span>
          </button>
        </UiWithCommand>
        <UiIconButton
          icon="i-ph-crosshair-duotone"
          size="sm"
          tooltip="Reset view"
          @click="canvas?.resetView()"
        />
      </div>
    </div>

    <div class="relative flex-1 min-h-0">
      <UiEmptyState
        v-if="!graph.model.value"
        icon="i-ph-graph-duotone"
        :title="payload.loading.value ? 'Loading…' : 'No data'"
        :message="payload.error.value ?? undefined"
        size="lg"
      />
      <GraphCanvas
        v-else
        ref="canvas"
        :model="graph.model.value"
        :selected-number="state.selectedNumber.value"
        data-testid="graph-canvas"
        @select="onSelect"
        @select-label="onSelectLabel"
        @drop-on-label="graph.queueLabel"
        @edge-click="onEdgeClick"
        @hover="hover = $event"
      />
      <PanelQueue />
      <UiProgressToast :key="projectId" />
      <p class="absolute bottom-3 left-4 text-xs color-faint pointer-events-none">
        Drag an item onto a label to queue it · click a suspected duplicate link to queue a close
      </p>

      <div
        v-if="hover?.node?.kind === 'item'"
        class="fixed z-dropdown panel-floating rounded-lg px-3 py-2 text-xs max-w-xs pointer-events-none"
        :style="{ left: `${hover.x + 12}px`, top: `${hover.y + 12}px` }"
      >
        <div class="flex items-center gap-1.5">
          <span class="font-mono color-muted">#{{ hover.node.number }}</span>
          <span class="color-base truncate">{{ hover.node.title }}</span>
        </div>
        <div v-if="hover.node.labels.length" class="flex flex-wrap gap-1 mt-1.5">
          <DisplayLabel v-for="label in hover.node.labels" :key="label" :name="label" />
        </div>
      </div>
      <div
        v-else-if="hover?.edge"
        class="fixed z-dropdown panel-floating rounded-lg px-3 py-2 text-xs pointer-events-none"
        :style="{ left: `${hover.x + 12}px`, top: `${hover.y + 12}px` }"
      >
        {{ hover.edge.source }} → {{ hover.edge.target }} · {{ EDGE_LABELS[hover.edge.kind] }}
        <span v-if="hover.edge.confidence != null" class="color-muted"> {{ Math.round(hover.edge.confidence * 100) }}%</span>
      </div>
    </div>

    <GraphLabelManager
      v-model:open="graph.labelManagerOpen.value"
      :project-id="projectId"
      :initial-label="graph.selectedLabelName.value"
    />
  </div>
</template>

<style scoped>
.graph-toolbar {
  container-type: inline-size;
  container-name: graph-toolbar;
}

.graph-legend {
  scrollbar-width: none;
}

.graph-legend::-webkit-scrollbar {
  display: none;
}

.graph-legend-fade-left {
  -webkit-mask-image: linear-gradient(to right, #000, transparent);
  mask-image: linear-gradient(to right, #000, transparent);
}

.graph-legend-fade-right {
  -webkit-mask-image: linear-gradient(to left, #000, transparent);
  mask-image: linear-gradient(to left, #000, transparent);
}

@container graph-toolbar (max-width: 760px) {
  .graph-action-label {
    display: none;
  }
}
</style>
