import { describe, expect, it } from 'vitest'
import { activePrefix, chordRoles } from './chord-hint'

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
