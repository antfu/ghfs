import { ref } from 'vue'

const paletteOpen = ref(false)
const query = ref('')
const selectedIndex = ref(0)
const sourceShortcuts = ref<string[]>([])

export function useCommandPalette() {
  function open() {
    // Capture reachable targets before the palette itself hides its siblings.
    sourceShortcuts.value = Array.from(document.querySelectorAll<HTMLElement>('[data-shortcut]'))
      .filter(el => !el.closest('[aria-hidden="true"], [inert]'))
      .map(el => el.dataset.shortcut!)
    query.value = ''
    selectedIndex.value = 0
    paletteOpen.value = true
  }
  function close() {
    paletteOpen.value = false
  }
  function setQuery(value: string) {
    if (query.value === value) return
    query.value = value
    selectedIndex.value = 0
  }
  function setSelectedIndex(value: number) {
    selectedIndex.value = value
  }
  return {
    paletteOpen,
    sourceShortcuts,
    query,
    selectedIndex,
    open,
    close,
    setQuery,
    setSelectedIndex,
  }
}
