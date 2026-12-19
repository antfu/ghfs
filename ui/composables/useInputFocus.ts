import { computed, shallowRef } from 'vue'
import { useEventListener } from '@vueuse/core'

const focusedInput = shallowRef<HTMLElement | null>(null)
let wired = false

function editable(el: EventTarget | null): HTMLElement | null {
  if (!(el instanceof HTMLElement))
    return null
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable ? el : null
}

export function useInputFocus(shortcut?: string) {
  if (typeof document !== 'undefined' && !wired) {
    wired = true
    useEventListener(document, 'focusin', (event: FocusEvent) => {
      focusedInput.value = editable(event.target)
    })
    useEventListener(document, 'focusout', (event: FocusEvent) => {
      focusedInput.value = editable(event.relatedTarget)
    })
  }
  return computed(() => shortcut ? focusedInput.value?.dataset.shortcut === shortcut : !!focusedInput.value)
}
