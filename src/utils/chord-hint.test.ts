import type { SequenceBinding } from './chord-hint'
import { describe, expect, it } from 'vitest'
import { activePrefix, chordRoles, resolveSequence } from './chord-hint'

const sequences = [
  ['g', 'v'],
  ['g', 'g'],
  ['j'],
  ['shift+g'],
]

describe('activePrefix', () => {
  it('keeps a buffer that still leads a longer sequence', () => {
    expect(activePrefix(['g'], sequences)).toEqual(['g'])
  })

  it('matches a sequence prefix after an unrelated leading key', () => {
    expect(activePrefix(['a', 'g'], sequences)).toEqual(['g'])
    expect(activePrefix(['a', 'g', 'v'], sequences)).toEqual([])
  })

  it('drops a buffer that continues nothing', () => {
    expect(activePrefix(['j'], sequences)).toEqual([])
    expect(activePrefix(['g', 'v'], sequences)).toEqual([])
    expect(activePrefix(['shift+g'], sequences)).toEqual([])
    expect(activePrefix([], sequences)).toEqual([])
  })
})

describe('chordRoles', () => {
  it('marks the pressed key and the next key of a matching sequence', () => {
    expect(chordRoles(['g', 'v'], ['g'])).toEqual(['done', 'next'])
    expect(chordRoles(['g'], ['g'])).toEqual(['done'])
  })

  it('marks a sequence that does not start with the prefix as none', () => {
    expect(chordRoles(['j'], ['g'])).toEqual(['none'])
    expect(chordRoles(['shift+g'], ['g'])).toEqual(['none'])
    expect(chordRoles(['g', 'v'], [])).toEqual(['none', 'none'])
  })
})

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

  it('runs the held short key when the next key continues nothing', () => {
    expect(resolveSequence(['g', 'x'], bindings)).toEqual({ type: 'run', id: 'open' })
    expect(resolveSequence(['g', 'j'], bindings)).toEqual({ type: 'run', id: 'open' })
  })

  it('misses a key with no binding or prefix match', () => {
    expect(resolveSequence(['x'], bindings)).toEqual({ type: 'miss' })
    expect(resolveSequence(['g', 'x'], [{ id: 'first', tokens: ['g', 'g'] }])).toEqual({ type: 'miss' })
  })

  it('runs the shorter key once the hold times out', () => {
    expect(resolveSequence(['g'], bindings, { finish: true })).toEqual({ type: 'run', id: 'open' })
  })
})
