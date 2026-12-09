import type { SequenceBinding } from './chord-hint'
import { describe, expect, it } from 'vitest'
import { resolveSequence } from './chord-hint'

const bindings: SequenceBinding[] = [
  { id: 'open', tokens: ['g'] },
  { id: 'graph', tokens: ['g', 'v'] },
  { id: 'first', tokens: ['g', 'g'] },
  { id: 'down', tokens: ['j'] },
  { id: 'last', tokens: ['shift+g'] },
]

describe('resolveSequence', () => {
  it('holds a finished key while a longer sequence can still match', () => {
    expect(resolveSequence(['g'], bindings)).toEqual({ type: 'hold' })
  })

  it('runs the longer sequence once it completes', () => {
    expect(resolveSequence(['g', 'v'], bindings)).toEqual({ type: 'run', id: 'graph' })
    expect(resolveSequence(['g', 'g'], bindings)).toEqual({ type: 'run', id: 'first' })
  })

  it('runs a key immediately when nothing longer starts with it', () => {
    expect(resolveSequence(['j'], bindings)).toEqual({ type: 'run', id: 'down' })
    expect(resolveSequence(['g'], [{ id: 'open', tokens: ['g'] }])).toEqual({ type: 'run', id: 'open' })
    expect(resolveSequence(['shift+g'], bindings)).toEqual({ type: 'run', id: 'last' })
  })

  it('misses a second key that continues nothing', () => {
    expect(resolveSequence(['g', 'x'], bindings)).toEqual({ type: 'miss' })
  })

  it('runs the shorter key once the hold times out', () => {
    expect(resolveSequence(['g'], bindings, { finish: true })).toEqual({ type: 'run', id: 'open' })
  })
})
