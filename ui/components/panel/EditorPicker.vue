<script setup lang="ts">
import type { EditorOptionsPayload } from '#ghfs/rpc-types'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { onClickOutside } from '@vueuse/core'
import { useActiveProjectId, useAppState } from '../../composables/useAppState'
import { useRpc } from '../../composables/useRpc'
import { useUiState } from '../../composables/useUiState'
import UiIconButton from '../ui/IconButton.vue'
import UiWithCommand from '../ui/WithCommand.vue'

const activeId = useActiveProjectId()
const state = useAppState()
const rpc = useRpc()
const ui = useUiState()

const open = ref(false)
const loading = ref(false)
const options = ref<EditorOptionsPayload | null>(null)
const highlightedIndex = ref(0)
const root = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)

const preferred = computed(() => ui.uiState.editor ?? null)
const visibleEditors = computed(() => options.value?.editors.filter(editor => editor.installed) ?? [])
const rows = computed<(string | null)[]>(() => [null, ...visibleEditors.value.map(editor => editor.command)])
const selectedCommand = computed(() =>
  preferred.value && visibleEditors.value.some(editor => editor.command === preferred.value) ? preferred.value : null,
)
const autoLabel = computed(() => {
  const resolved = options.value?.resolved
  if (!resolved || resolved === preferred.value)
    return null
  return visibleEditors.value.find(editor => editor.command === resolved)?.label ?? null
})

async function load() {
  const projectId = activeId.value
  if (!projectId || loading.value)
    return
  loading.value = true
  try {
    options.value = await rpc.$call('ghfs:editor-options', projectId)
  }
  catch (error) {
    state.setError(`Editor lookup failed: ${(error as Error).message}`)
  }
  finally {
    loading.value = false
  }
}

async function openProject(command?: string) {
  const projectId = activeId.value
  if (!projectId)
    return
  state.setError(null)
  try {
    await rpc.$call('ghfs:open-project-in-editor', projectId, command)
  }
  catch (error) {
    state.setError(`Open in editor failed: ${(error as Error).message}`)
  }
}

function pick(command: string | null) {
  close()
  ui.setEditor(command ?? undefined)
}

function close() {
  if (!open.value)
    return
  open.value = false
  root.value?.querySelector<HTMLElement>('[data-testid="navbar-open-editor"]')?.focus()
}

async function toggle() {
  if (open.value) {
    close()
    return
  }
  open.value = true
  highlightedIndex.value = 0
  await load()
  await nextTick()
  const selected = rows.value.findIndex(command => command === selectedCommand.value)
  highlightedIndex.value = Math.max(0, selected)
  menuRef.value?.querySelectorAll<HTMLButtonElement>('[role="option"] button')[highlightedIndex.value]?.focus()
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    event.stopPropagation()
    const command = rows.value[highlightedIndex.value]
    if (command !== undefined)
      pick(command)
  }
}

onMounted(() => {
  onClickOutside(root, () => {
    open.value = false
  })
})

// The document keydown handler scrolls the detail view on arrow keys. While
// the menu is open those keys move the highlight instead, so they are taken
// here, in the capture phase, before that handler sees them.
function onMenuKeyCapture(event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'j' && event.key !== 'k')
    return
  event.preventDefault()
  event.stopPropagation()
  const count = rows.value.length
  if (!count)
    return
  const delta = event.key === 'ArrowDown' || event.key === 'j' ? 1 : -1
  highlightedIndex.value = (highlightedIndex.value + delta + count) % count
}

watch(open, (isOpen) => {
  if (isOpen)
    document.addEventListener('keydown', onMenuKeyCapture, true)
  else
    document.removeEventListener('keydown', onMenuKeyCapture, true)
})

onUnmounted(() => {
  document.removeEventListener('keydown', onMenuKeyCapture, true)
})
</script>

<template>
  <div ref="root" class="relative flex items-center">
    <UiWithCommand command="project.open-in-editor" placement="badge">
      <UiIconButton
        icon="i-ph-code-duotone"
        tooltip="Open project in editor"
        aria-label="Open project in editor"
        data-testid="navbar-open-editor"
        @click="openProject(preferred ?? undefined)"
      />
    </UiWithCommand>
    <button
      type="button"
      class="w-4 h-9 -ml-1 flex items-center justify-center rounded-full outline-none op-fade hover:op100 hover:bg-active transition focus-visible:ring-2 focus-visible:ring-primary-500/40"
      :aria-expanded="open"
      aria-haspopup="listbox"
      aria-label="Choose editor"
      data-testid="navbar-editor-picker"
      title="Choose editor"
      @click="toggle"
    >
      <span class="i-ph-caret-down-duotone text-[10px]" />
    </button>

    <Transition
      enter-active-class="transition duration-150"
      enter-from-class="op0 -translate-y-1"
      enter-to-class="op100 translate-y-0"
      leave-active-class="transition duration-100"
      leave-from-class="op100 translate-y-0"
      leave-to-class="op0 -translate-y-1"
    >
      <div
        v-if="open"
        ref="menuRef"
        class="absolute z-dropdown top-full right-0 mt-1 w-64 panel-card !rounded-lg shadow-xl overflow-hidden"
        data-testid="navbar-editor-menu"
        @keydown="onMenuKeydown"
      >
        <div class="px-3 py-2 border-b border-base text-xs color-muted">
          Open project in
        </div>
        <ul class="flex flex-col py-1" role="listbox" aria-label="Editors">
          <li v-if="loading" class="px-3 py-2 text-xs color-muted">
            Detecting editors…
          </li>
          <li v-else-if="!visibleEditors.length" class="px-3 py-2 text-xs color-muted">
            No editor CLI found. Install one, or set <span class="font-mono">GHFS_EDITOR</span>.
          </li>
          <li v-for="(command, index) in rows" :key="command ?? 'auto'" role="option" :aria-selected="index === highlightedIndex" class="px-1.5">
            <button
              type="button"
              class="w-full text-left flex items-center gap-2 px-2 py-1.5 rounded transition outline-none"
              :class="index === highlightedIndex ? 'bg-active' : 'hover:bg-active'"
              :data-testid="command ? `navbar-editor-option-${command}` : 'navbar-editor-option-auto'"
              @click="pick(command)"
              @mouseenter="highlightedIndex = index"
            >
              <span class="i-ph-code-duotone text-xs shrink-0 color-muted" />
              <span class="flex-1 text-xs truncate">
                {{ command ? (options?.editors.find(editor => editor.command === command)?.label ?? command) : 'Auto' }}
              </span>
              <span
                v-if="!command && autoLabel"
                class="text-[10px] color-muted shrink-0"
              >{{ autoLabel }}</span>
              <span
                v-if="command === selectedCommand"
                class="i-ph-check-bold text-xs color-active shrink-0"
                aria-label="current"
              />
              <span
                v-if="command && options?.editors.find(editor => editor.command === command)?.running"
                class="text-[10px] color-muted shrink-0"
              >running</span>
            </button>
          </li>
        </ul>
        <div v-if="!loading && visibleEditors.length" class="px-3 py-2 border-t border-base text-[10px] color-muted">
          <span class="kbd">↑</span><span class="kbd">↓</span> navigate · <span class="kbd">↵</span> select · <span class="kbd">Esc</span> close
        </div>
      </div>
    </Transition>
  </div>
</template>
