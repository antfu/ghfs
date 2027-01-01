import type { MaybeRefOrGetter } from 'vue'
import { computed, shallowRef, toValue } from 'vue'
import { useEventListener } from '@vueuse/core'

const focusedInput = shallowRef<HTMLElement | null>(null)
let wired = false

function editable(el: EventTarget | null): HTMLElement | null {
  if (!(el instanceof HTMLElement))
    return null
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable ? el : null
}

export function useInputFocus(shortcut?: MaybeRefOrGetter<string | undefined>) {
  if (typeof document !== 'undefined' && !wired) {
    wired = true
    useEventListener(document, 'focusin', (event: FocusEvent) => {
      focusedInput.value = editable(event.target)
    })
    useEventListener(document, 'focusout', (event: FocusEvent) => {
      focusedInput.value = editable(event.relatedTarget)
    })
  }
  return computed(() => {
    const target = toValue(shortcut)
    return target ? focusedInput.value?.dataset.shortcut === target : !!focusedInput.value
  })
}
