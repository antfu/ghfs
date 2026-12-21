<script setup lang="ts">
import type { PendingOp } from '#ghfs/execute-types'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useDark } from '@vueuse/core'
import { useAppState } from '../../composables/useAppState'
import { labelStyle } from '../../composables/useLabelColor'
import { useGraphView } from '../../composables/useGraphView'
import UiIconButton from '../ui/IconButton.vue'
import UiModal from '../ui/Modal.vue'
import UiSearchField from '../ui/SearchField.vue'

const props = defineProps<{
  projectId: string
  initialLabel?: string | null
}>()

const open = defineModel<boolean>('open', { required: true })

const isDark = useDark()
const state = useAppState(props.projectId)
const graph = useGraphView(() => props.projectId)

type Mode = 'list' | 'create' | 'edit' | 'delete'
const mode = ref<Mode>('list')
const query = ref('')
const editingName = ref<string | null>(null)
const deleteName = ref<string | null>(null)
const queuedMessage = ref<string | null>(null)
const formError = ref<string | null>(null)
const saving = ref(false)
const nameInput = ref<HTMLInputElement | null>(null)

const form = reactive({
  name: '',
  color: 'ededed',
  description: '',
})

const labels = computed(() => state.payload.value?.repositoryLabels ?? [])
const filteredLabels = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q)
    return labels.value
  return labels.value.filter(label =>
    label.name.toLowerCase().includes(q)
    || (label.description?.toLowerCase().includes(q) ?? false),
  )
})
const editingLabel = computed(() => labels.value.find(label => label.name === editingName.value) ?? null)
const pickerColor = computed(() => `#${normalizeColor(form.color) ?? '8b949e'}`)
const pendingUpdateEntry = computed(() => {
  if (mode.value !== 'edit' || !editingName.value)
    return null
  return findPendingUpdateEntry(editingName.value)
})
const pendingUpdate = computed(() => {
  const op = pendingUpdateEntry.value?.op
  return op?.action === 'update-label' ? op : null
})
const pendingOldName = computed(() => pendingUpdate.value?.newName ? editingLabel.value?.name : undefined)
const pendingOldColor = computed(() => pendingUpdate.value?.color ? editingLabel.value?.color.toLowerCase() : undefined)
const pendingOldDescription = computed(() => {
  if (pendingUpdate.value?.description === undefined)
    return undefined
  return editingLabel.value?.description || '(no description)'
})

watch(() => [open.value, props.initialLabel] as const, ([isOpen, labelName]) => {
  if (!isOpen)
    return
  queuedMessage.value = null
  formError.value = null
  query.value = ''
  deleteName.value = null
  if (labelName && labels.value.some(label => label.name === labelName))
    startEdit(labelName)
  else
    backToList()
}, { immediate: true })

function normalizeColor(value: string): string | undefined {
  const hex = value.trim().replace(/^#/, '').toLowerCase()
  return /^[\da-f]{6}$/.test(hex) ? hex : undefined
}

function resetForm() {
  form.name = ''
  form.color = 'ededed'
  form.description = ''
  formError.value = null
}

function backToList() {
  mode.value = 'list'
  editingName.value = null
  deleteName.value = null
  formError.value = null
}

function focusName() {
  nextTick(() => nameInput.value?.focus())
}

function startCreate() {
  editingName.value = null
  resetForm()
  mode.value = 'create'
  focusName()
}

function findPendingUpdateEntry(name: string) {
  return (state.payload.value?.queue.entries ?? []).find(
    entry => entry.op.action === 'update-label' && entry.op.name === name,
  ) ?? null
}

function startEdit(name: string) {
  const label = labels.value.find(entry => entry.name === name)
  if (!label)
    return
  const queued = findPendingUpdateEntry(name)?.op
  const pending = queued?.action === 'update-label' ? queued : null
  editingName.value = name
  form.name = pending?.newName ?? label.name
  form.color = (pending?.color ?? label.color).toLowerCase()
  form.description = pending?.description !== undefined ? (pending.description ?? '') : (label.description ?? '')
  formError.value = null
  queuedMessage.value = null
  mode.value = 'edit'
  focusName()
}

function askDelete(name: string) {
  deleteName.value = name
  formError.value = null
  queuedMessage.value = null
  mode.value = 'delete'
}

function onColorPickerInput(event: Event) {
  const value = (event.target as HTMLInputElement).value
  const normalized = normalizeColor(value)
  if (normalized)
    form.color = normalized
}

async function queueOp(op: PendingOp, message: string) {
  saving.value = true
  formError.value = null
  try {
    await graph.queueLabelOp(op)
    queuedMessage.value = message
    backToList()
  }
  catch (error) {
    formError.value = (error as Error).message
  }
  finally {
    saving.value = false
  }
}

async function submitForm() {
  if (saving.value)
    return
  formError.value = null
  const name = form.name.trim()
  if (!name) {
    formError.value = 'Name is required.'
    return
  }
  const color = normalizeColor(form.color)
  if (!color) {
    formError.value = 'Color must be a 6-digit hex value.'
    return
  }
  const description = form.description.trim()

  if (mode.value === 'create') {
    if (labels.value.some(label => label.name.toLowerCase() === name.toLowerCase())) {
      formError.value = 'A label with that name already exists.'
      return
    }
    await queueOp({
      action: 'create-label',
      name,
      color,
      ...(description ? { description } : {}),
    }, `Queued create label "${name}".`)
    return
  }

  const original = editingLabel.value
  if (!original)
    return
  const updates: { newName?: string, color?: string, description?: string | null } = {}
  if (name !== original.name) {
    if (labels.value.some(label => label.name.toLowerCase() === name.toLowerCase() && label.name !== original.name)) {
      formError.value = 'A label with that name already exists.'
      return
    }
    updates.newName = name
  }
  if (color !== original.color.toLowerCase())
    updates.color = color
  const originalDescription = original.description ?? ''
  if (description !== originalDescription)
    updates.description = description || null
  if (Object.keys(updates).length === 0) {
    const pending = pendingUpdateEntry.value
    if (pending) {
      await replacePendingUpdate(null, `Removed queued update for "${original.name}".`)
      return
    }
    formError.value = 'No changes to queue.'
    return
  }
  const op: PendingOp = {
    action: 'update-label',
    name: original.name,
    ...updates,
  }
  if (pendingUpdateEntry.value) {
    await replacePendingUpdate(op, `Queued update label "${original.name}".`)
    return
  }
  await queueOp(op, `Queued update label "${original.name}".`)
}

async function replacePendingUpdate(op: PendingOp | null, message: string) {
  const entry = pendingUpdateEntry.value
  if (!entry)
    return
  saving.value = true
  formError.value = null
  try {
    if (op && entry.source === 'execute.yml') {
      await graph.updateQueuedOp(entry.id, op)
    }
    else {
      await graph.removeQueuedOp(entry.id)
      if (op)
        await graph.queueLabelOp(op)
    }
    queuedMessage.value = message
    backToList()
  }
  catch (error) {
    formError.value = (error as Error).message
  }
  finally {
    saving.value = false
  }
}

async function submitDelete() {
  if (saving.value || !deleteName.value)
    return
  const name = deleteName.value
  await queueOp({ action: 'delete-label', name }, `Queued delete label "${name}".`)
}
</script>

<template>
  <UiModal
    v-model:open="open"
    icon="i-octicon-tag-16"
    width="w-[min(92vw,36rem)]"
    max-height="max-h-[75vh]"
    data-testid="label-manager"
    description="Create, edit, or delete repository labels through the queue."
  >
    <template #header>
      <span class="i-octicon-tag-16 color-active shrink-0" />
      <span class="font-medium text-sm">Manage labels</span>
      <span class="font-mono text-xs color-muted tabular-nums">{{ labels.length }}</span>
    </template>

    <div v-if="queuedMessage" class="mx-4 mt-3 rounded border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs color-green-700 dark:color-green-300">
      {{ queuedMessage }} <span class="color-muted">Review and execute from the queue.</span>
    </div>

    <template v-if="mode === 'list'">
      <div class="px-4 py-2 border-b border-base">
        <UiSearchField
          v-model="query"
          placeholder="Filter labels…"
          icon="i-ph-funnel-duotone"
          data-testid="label-manager-filter"
        />
      </div>
      <ul class="py-1">
        <li v-if="!filteredLabels.length" class="px-4 py-8 text-sm text-center color-muted">
          <template v-if="labels.length">No labels match "{{ query }}"</template>
          <template v-else>No labels in this repository yet.</template>
        </li>
        <li
          v-for="label in filteredLabels"
          :key="label.name"
          class="flex items-center gap-2 px-4 py-2 hover:bg-active transition"
        >
          <span
            class="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium leading-none shrink-0"
            :style="labelStyle(label.color, isDark)"
          >{{ label.name }}</span>
          <span v-if="label.description" class="flex-1 min-w-0 truncate text-xs color-muted">{{ label.description }}</span>
          <span v-else class="flex-1" />
          <UiIconButton
            icon="i-ph-pencil-simple-duotone"
            size="sm"
            tooltip="Edit label"
            aria-label="Edit label"
            data-testid="label-manager-edit"
            @click="startEdit(label.name)"
          />
          <UiIconButton
            icon="i-ph-trash-duotone"
            size="sm"
            tooltip="Delete label"
            aria-label="Delete label"
            data-testid="label-manager-delete"
            @click="askDelete(label.name)"
          />
        </li>
      </ul>
    </template>

    <form
      v-else-if="mode === 'create' || mode === 'edit'"
      class="px-5 py-4 flex flex-col gap-3"
      @submit.prevent="submitForm"
    >
      <div class="text-sm font-medium">{{ mode === 'create' ? 'New label' : 'Edit label' }}</div>
      <label class="flex flex-col gap-1 text-xs color-muted">
        <span class="flex items-center gap-1.5 min-w-0">
          Name
          <template v-if="pendingOldName">
            <span class="font-mono color-muted">{{ pendingOldName }}</span>
            <span class="shrink-0">→</span>
          </template>
        </span>
        <input
          ref="nameInput"
          v-model="form.name"
          type="text"
          class="w-full border border-base rounded bg-base px-2.5 py-1.5 text-sm outline-none focus:border-active focus:ring-2 focus:ring-primary-500/30"
          placeholder="label-name"
          autocomplete="off"
          data-testid="label-manager-name"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs color-muted">
        <span class="flex items-center gap-1.5 min-w-0">
          Color
          <template v-if="pendingOldColor">
            <span class="inline-block w-3 h-3 rounded-full border border-base shrink-0" :style="{ backgroundColor: `#${pendingOldColor}` }" />
            <span class="font-mono color-muted">#{{ pendingOldColor }}</span>
            <span class="shrink-0">→</span>
          </template>
        </span>
        <div class="flex items-center gap-2">
          <input
            type="color"
            class="h-8 w-10 rounded border border-base bg-base cursor-pointer"
            :value="pickerColor"
            aria-label="Choose label color"
            @input="onColorPickerInput"
          >
          <input
            v-model="form.color"
            type="text"
            class="flex-1 border border-base rounded bg-base px-2.5 py-1.5 text-sm font-mono outline-none focus:border-active focus:ring-2 focus:ring-primary-500/30"
            placeholder="ededed"
            maxlength="7"
            autocomplete="off"
            data-testid="label-manager-color"
          >
        </div>
      </label>
      <label class="flex flex-col gap-1 text-xs color-muted">
        <span class="flex items-center gap-1.5 min-w-0">
          Description
          <template v-if="pendingOldDescription !== undefined">
            <span class="truncate italic">{{ pendingOldDescription }}</span>
            <span class="shrink-0">→</span>
          </template>
        </span>
        <input
          v-model="form.description"
          type="text"
          class="w-full border border-base rounded bg-base px-2.5 py-1.5 text-sm outline-none focus:border-active focus:ring-2 focus:ring-primary-500/30"
          placeholder="Optional description"
          autocomplete="off"
          data-testid="label-manager-description"
        >
      </label>
      <p v-if="formError" class="text-xs color-red-600 dark:color-red-400">{{ formError }}</p>
      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" class="btn-action-sm" :disabled="saving" @click="backToList">
          Cancel
        </button>
        <button type="submit" class="btn-primary text-sm" :disabled="saving">
          {{ mode === 'create' ? 'Queue create' : 'Queue update' }}
        </button>
      </div>
    </form>

    <div v-else-if="mode === 'delete'" class="px-5 py-4 flex flex-col gap-3">
      <p class="text-sm">
        Delete label <span class="font-medium">{{ deleteName }}</span> from this repository?
      </p>
      <p class="text-xs color-muted">
        Executing the queued operation removes this label from every item that carries it.
      </p>
      <p v-if="formError" class="text-xs color-red-600 dark:color-red-400">{{ formError }}</p>
      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" class="btn-action-sm" :disabled="saving" @click="backToList">
          Cancel
        </button>
        <button type="button" class="btn-primary text-sm" :disabled="saving" @click="submitDelete">
          Queue delete
        </button>
      </div>
    </div>

    <template #footer>
      <div class="text-xs color-muted flex-1">
        Changes enter the queue first.
      </div>
      <button
        v-if="mode === 'list'"
        type="button"
        class="btn-primary text-sm"
        data-testid="label-manager-new"
        @click="startCreate"
      >
        <span class="i-ph-plus-bold" />
        New label
      </button>
    </template>
  </UiModal>
</template>
