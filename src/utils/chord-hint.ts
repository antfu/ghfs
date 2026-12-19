export type ChordRole = 'done' | 'next' | 'none'

/**
 * Keys to light up while a sequence is still waiting for its next key.
 * A finished sequence, or a buffer that continues nothing, lights nothing.
 */
export function activePrefix(buffer: readonly string[], sequences: readonly (readonly string[])[]): string[] {
  for (let start = 0; start < buffer.length; start++) {
    const suffix = buffer.slice(start)
    const waiting = sequences.some(tokens =>
      tokens.length > suffix.length
      && suffix.every((token, index) => tokens[index] === token),
    )
    if (waiting)
      return suffix
  }
  return []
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
