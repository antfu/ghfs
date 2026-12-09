export interface SequenceBinding {
  id: string
  tokens: readonly string[]
}

export type SequenceResolution
  = | { type: 'run', id: string }
    | { type: 'hold' }
    | { type: 'miss' }

export type ChordRole = 'done' | 'next' | 'none'

/**
 * Resolve a plain-key buffer against sequence bindings.
 * A buffer that is a strict prefix of a longer binding is held, so `g`
 * does not fire while `g v` can still complete. `finish` skips that hold
 * and runs the longest match instead (the chord timed out).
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

  const match = bindings
    .filter(binding => tailEquals(buffer, binding.tokens))
    .sort((a, b) => b.tokens.length - a.tokens.length)[0]
  if (match)
    return { type: 'run', id: match.id }
  return { type: 'miss' }
}

function isStrictPrefix(buffer: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length <= buffer.length)
    return false
  return buffer.every((token, index) => tokens[index] === token)
}

function tailEquals(buffer: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length === 0 || tokens.length > buffer.length)
    return false
  const start = buffer.length - tokens.length
  return tokens.every((token, index) => buffer[start + index] === token)
}
