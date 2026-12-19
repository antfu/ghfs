import { shallowRef } from 'vue'
import type { ShallowRef } from 'vue'

const chordPrefix = shallowRef<string[]>([])

export function useChordPrefix(): ShallowRef<string[]> {
  return chordPrefix
}

export function setChordPrefix(next: readonly string[]): void {
  const current = chordPrefix.value
  if (current.length === next.length && current.every((token, index) => token === next[index]))
    return
  chordPrefix.value = [...next]
}
