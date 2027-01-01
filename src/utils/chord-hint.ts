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

export interface SequenceBinding {
  id: string
  tokens: readonly string[]
}

export type SequenceResolution
  = | { type: 'run', id: string }
    | { type: 'hold' }
    | { type: 'miss' }

/**
 * Resolve the current plain-key buffer against sequence bindings.
 * A buffer that is a strict prefix of a longer binding is held, so `g`
 * does not fire while `g v` can still complete. `finish` skips that hold
 * and runs the matching binding instead (the chord timed out). When the
 * next key does not continue a held prefix, the shorter binding for the
 * held prefix runs and the new key is consumed.
 */
export function resolveSequence(
  buffer: readonly string[],
  bindings: readonly SequenceBinding[],
  options?: { finish?: boolean },
): SequenceResolution {
  if (buffer.length === 0)
    return { type: 'miss' }

  if (options?.finish !== true && bindings.some(binding => isStrictPrefix(buffer, binding.tokens)))
    return { type: 'hold' }

  const match = bindings.find(binding => equalsTokens(buffer, binding.tokens))
  if (match)
    return { type: 'run', id: match.id }

  if (buffer.length > 1) {
    const held = buffer.slice(0, -1)
    const shorter = bindings.find(binding => equalsTokens(held, binding.tokens))
    if (shorter)
      return { type: 'run', id: shorter.id }
  }

  return { type: 'miss' }
}

function isStrictPrefix(buffer: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length <= buffer.length)
    return false
  return buffer.every((token, index) => tokens[index] === token)
}

function equalsTokens(buffer: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length === 0 || tokens.length !== buffer.length)
    return false
  return tokens.every((token, index) => buffer[index] === token)
}
