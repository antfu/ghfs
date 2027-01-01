import { useEventListener } from '@vueuse/core'
import { onScopeDispose, watch } from 'vue'
import { activePrefix, resolveSequence } from '../../src/utils/chord-hint'
import type { SequenceBinding } from '../../src/utils/chord-hint'
import { chordToken, eventToToken, parseBinding } from '../utils/parseKey'
import { diagnostics } from '../utils/logger'
import { setChordPrefix } from './useChordPrefix'
import { useCommandPalette } from './useCommandPalette'
import { evalWhen, getCompiledKeybindings } from './useCommands'
import { useWhenContext } from './useWhenContext'

interface MatchableBinding {
  command: { id: string, run: () => void | Promise<void> }
  tokens: string[]
  whenNode: ReturnType<typeof getCompiledKeybindings>[number]['whenNode']
  hasModifier: boolean
}

function isInputTarget(el: EventTarget | null): el is HTMLElement {
  const target = el as HTMLElement | null
  return !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

export function useCommandHandler(): void {
  if (typeof document === 'undefined')
    return

  const ctxRef = useWhenContext()
  const palette = useCommandPalette()

  const buffer: string[] = []
  let bufferTimer: ReturnType<typeof setTimeout> | null = null

  watch(() => palette.paletteOpen.value, (open) => {
    if (open)
      resetChord()
  })
  watch(() => ctxRef.value.route, resetChord)
  watch(() => ctxRef.value.anyOverlayOpen, (open) => {
    if (open)
      resetChord()
  })
  watch(() => ctxRef.value.cardsCommentDialogOpen, (open) => {
    if (open)
      resetChord()
  })
  watch(() => ctxRef.value.inputFocused, (focused) => {
    if (focused)
      resetChord()
  })

  useEventListener(document, 'pointerdown', resetChord)
  useEventListener(document, 'focusin', resetChord)
  onScopeDispose(resetChord)

  useEventListener(document, 'keydown', (event: KeyboardEvent) => {
    if (event.isComposing)
      return
    const inputTarget = isInputTarget(event.target)
    const hasModifier = event.ctrlKey || event.metaKey || event.altKey
    if (inputTarget && event.key === 'Escape') {
      (event.target as HTMLElement).blur()
      return
    }
    if (inputTarget && event.key === 'Tab') {
      (event.target as HTMLElement).blur()
      // fall through
    }
    else if (inputTarget && !hasModifier) {
      return
    }

    // Palette open: only allow the palette opener combos to retrigger
    // (toggle/close paths use the palette command's own when guards).
    // Other keys are handled inside the palette UI itself.
    if (palette.paletteOpen.value)
      return

    const eventToken = eventToToken(event)
    if (!eventToken)
      return

    const bindings = getCompiledKeybindings()
    // SAFETY: WhenContext extends Record<string, unknown>; whenexpr wants the index signature.
    const ctx = ctxRef.value as unknown as Record<string, unknown>

    // Build matchable bindings (parse on the fly; the keybinding count is
    // small so this is fine — and parseBinding is cheap).
    const matchables: MatchableBinding[] = []
    for (const kb of bindings) {
      const chords = parseBinding(kb.key)
      const tokens = chords.map(chordToken)
      const hasMod = chords.some(c => c.modifiers.some(m => m !== 'shift'))
      matchables.push({ command: kb.command, tokens, whenNode: kb.whenNode, hasModifier: hasMod })
    }

    // Modifier combos: single-shot match, no buffer involvement.
    if (hasModifier) {
      resetChord()
      for (const m of matchables) {
        if (!m.hasModifier) continue
        if (m.tokens.length !== 1) continue
        if (m.tokens[0] !== eventToken) continue
        if (!evalWhen(m.whenNode, ctx)) continue
        event.preventDefault()
        invoke(m.command)
        return
      }
      return
    }

    // A key that begins a longer sequence is held (`g` then `v`)
    // instead of firing the shorter binding immediately.
    if (event.repeat && buffer.length > 0)
      return

    buffer.push(eventToken)
    if (bufferTimer) {
      clearTimeout(bufferTimer)
      bufferTimer = null
    }

    const sequences = plainSequences()
    const resolution = resolveSequence(buffer, sequences)

    if (resolution.type === 'run') {
      event.preventDefault()
      const cmd = commandFor(resolution.id)
      resetChord()
      if (cmd)
        invoke(cmd)
      return
    }

    if (resolution.type === 'hold') {
      event.preventDefault()
      setChordPrefix(activePrefix(buffer, sequences.map(sequence => sequence.tokens)))
      const pending = [...buffer]
      const startRoute = ctxRef.value.route
      bufferTimer = setTimeout(() => {
        bufferTimer = null
        const current = ctxRef.value
        if (
          palette.paletteOpen.value
          || current.anyOverlayOpen
          || current.cardsCommentDialogOpen
          || current.inputFocused
          || isInputTarget(document.activeElement)
          || current.route !== startRoute
        ) {
          resetChord()
          return
        }
        const finished = resolveSequence(pending, plainSequences(), { finish: true })
        resetChord()
        if (finished.type !== 'run')
          return
        const cmd = commandFor(finished.id)
        if (cmd)
          invoke(cmd)
      }, 800)
      return
    }

    resetChord()
  })

  function plainSequences(): SequenceBinding[] {
    // SAFETY: WhenContext extends Record<string, unknown>; whenexpr wants the index signature.
    const whenCtx = ctxRef.value as unknown as Record<string, unknown>
    const out: SequenceBinding[] = []
    for (const kb of getCompiledKeybindings()) {
      const chords = parseBinding(kb.key)
      if (chords.some(chord => chord.modifiers.some(mod => mod !== 'shift')))
        continue
      const tokens = chords.map(chordToken)
      if (tokens.some(token => token === ''))
        continue
      if (!evalWhen(kb.whenNode, whenCtx))
        continue
      out.push({ id: kb.command.id, tokens })
    }
    return out
  }

  function commandFor(id: string): { id: string, run: () => void | Promise<void> } | undefined {
    return getCompiledKeybindings().find(kb => kb.command.id === id)?.command
  }

  function resetChord(): void {
    buffer.length = 0
    setChordPrefix([])
    if (bufferTimer) {
      clearTimeout(bufferTimer)
      bufferTimer = null
    }
  }
}

function invoke(cmd: { id: string, run: () => void | Promise<void> }): void {
  try {
    const result = cmd.run()
    if (result && typeof result === 'object' && 'catch' in result)
      void (result as Promise<unknown>).catch((err: unknown) => {
        diagnostics.GHFS0901({ shortcut: cmd.id, detail: String((err as Error)?.message ?? err), cause: err })
      })
  }
  catch (err) {
    diagnostics.GHFS0901({ shortcut: cmd.id, detail: String((err as Error)?.message ?? err), cause: err })
  }
}
