<script setup lang="ts">
import { computed } from 'vue'
import { chordRoles } from '../../../src/utils/chord-hint'
import { useChordPrefix } from '../../composables/useChordPrefix'
import { useCommand } from '../../composables/useCommands'
import { useInputFocus } from '../../composables/useInputFocus'
import { chordDisplay, chordToken, parseBinding } from '../../utils/parseKey'

interface Props {
  /** Look up the first keybinding bound to this command id. */
  command?: string
  /** Display tokens directly (`['g', 'g']` or `'j'`). Ignored when `command` set. */
  keys?: string | string[]
  active?: boolean
  /** Extra tone class on the wrapper. */
  tone?: 'default' | 'muted'
  /** Only light up while the focused editable element has this `data-shortcut`. */
  focusShortcut?: string
}

const props = withDefaults(defineProps<Props>(), {
  active: true,
  tone: 'default',
})

const inputFocused = useInputFocus()
const focusedShortcut = useInputFocus(() => props.focusShortcut)

const binding = computed(() => {
  if (!props.command)
    return null
  return useCommand(props.command)
})

const displayKeys = computed<string[]>(() => {
  if (binding.value)
    return binding.value.label.value
  if (Array.isArray(props.keys))
    return props.keys
  if (props.keys)
    return [props.keys]
  return []
})

const isActive = computed<boolean>(() => {
  if (binding.value)
    return binding.value.active.value
  return props.active
})

const fadeClass = computed(() => {
  const dimmed = props.focusShortcut ? !focusedShortcut.value : inputFocused.value
  if (!isActive.value || dimmed)
    return 'op30'
  return props.tone === 'muted' ? 'op60' : ''
})

const chordPrefix = useChordPrefix()

const glyphs = computed(() => {
  const raw = binding.value?.key.value
  const chords = raw
    ? parseBinding(raw)
    : displayKeys.value.map(key => ({ modifiers: [] as string[], key }))
  const tokens = raw ? chords.map(chordToken) : displayKeys.value
  const roles = isActive.value ? chordRoles(tokens, chordPrefix.value) : tokens.map(() => 'none' as const)
  return chords.flatMap((chord, index) =>
    chordDisplay(chord).map(text => ({ text, role: roles[index] ?? 'none' })),
  )
})

const dimClass = computed(() => {
  if (chordPrefix.value.length === 0 || fadeClass.value)
    return ''
  return glyphs.value.every(glyph => glyph.role === 'none') ? 'op30' : ''
})
</script>

<template>
  <span
    v-if="glyphs.length"
    class="inline-flex items-center gap-0.5 align-middle transition-opacity"
    :class="[fadeClass, dimClass]"
  >
    <kbd
      v-for="(glyph, i) in glyphs"
      :key="i"
      class="kbd transition-colors"
      :class="glyph.role === 'done' ? 'kbd-chord' : ''"
    >{{ glyph.text }}</kbd>
  </span>
</template>
