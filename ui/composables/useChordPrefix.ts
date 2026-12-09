import { shallowRef } from 'vue'
import type { ShallowRef } from 'vue'

const chordPrefix = shallowRef<string[]>([])

export function useChordPrefix(): ShallowRef<string[]> {
  return chordPrefix
}

export function setChordPrefix(next: readonly string[]): void {
  chordPrefix.value = [...next]
}
