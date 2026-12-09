export type ChordRole = 'done' | 'next' | 'none'

/**
 * Keys to light up while a sequence is still waiting for its next key.
 * A finished sequence, or a buffer that continues nothing, lights nothing.
 */
export function activePrefix(buffer: readonly string[], sequences: readonly (readonly string[])[]): string[] {
  if (buffer.length === 0)
    return []
  const waiting = sequences.some(tokens =>
    tokens.length > buffer.length
    && buffer.every((token, index) => tokens[index] === token),
  )
  return waiting ? [...buffer] : []
}

/** Per-chord role of a binding against the keys already pressed. */
export function chordRoles(tokens: readonly string[], prefix: readonly string[]): ChordRole[] {
  if (prefix.length === 0)
    return tokens.map(() => 'none')
  const matched = prefix.every((token, index) => tokens[index] === token)
  if (!matched)
    return tokens.map(() => 'none')
  return tokens.map((_, index) => {
    if (index < prefix.length)
      return 'done'
    if (index === prefix.length)
      return 'next'
    return 'none'
  })
}
