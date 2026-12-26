import type { PendingOp } from '../execute/types'
import type { OperationLocation } from './operations'
import { describe, expect, it } from 'vitest'
import { findSourceConflicts, mergeSourcedOperations, operationSignature } from './operations'

function loc(source: OperationLocation['source'], index: number): OperationLocation {
  return { source, index }
}

describe('mergeSourcedOperations', () => {
  it('dedupes identical operations across sources and keeps all locations', () => {
    const merged = mergeSourcedOperations([
      { op: { action: 'close', number: 1, ifUnchangedSince: '2026-01-02T00:00:00.000Z' }, location: loc('execute.yml', 0) },
      { op: { action: 'set-title', number: 1, title: 'New' }, location: loc('execute.yml', 1) },
      { op: { action: 'close', number: 1, ifUnchangedSince: '2026-01-01T00:00:00.000Z' }, location: { ...loc('mirror', 0), filePath: 'issues/00001-x.md' } },
      { op: { action: 'close', number: 1 }, location: loc('execute.md', 0) },
    ])

    expect(merged).toHaveLength(2)
    expect(merged[0].op).toMatchObject({ action: 'close', number: 1, ifUnchangedSince: '2026-01-01T00:00:00.000Z' })
    expect(merged[0].primary).toEqual(loc('execute.yml', 0))
    expect(merged[0].locations).toEqual([
      loc('execute.yml', 0),
      { ...loc('mirror', 0), filePath: 'issues/00001-x.md' },
      loc('execute.md', 0),
    ])
    expect(merged[1].op).toMatchObject({ action: 'set-title', number: 1, title: 'New' })
    expect(merged[1].locations).toEqual([loc('execute.yml', 1)])
  })

  it('does not merge operations with different payloads', () => {
    const merged = mergeSourcedOperations([
      { op: { action: 'set-title', number: 1, title: 'A' }, location: loc('execute.yml', 0) },
      { op: { action: 'set-title', number: 1, title: 'B' }, location: loc('mirror', 0) },
    ])
    expect(merged).toHaveLength(2)
  })

  it('detects same-field conflicts between sources', () => {
    const merged = mergeSourcedOperations([
      { op: { action: 'set-title', number: 1, title: 'A' }, location: loc('execute.yml', 0) },
      { op: { action: 'set-title', number: 1, title: 'B' }, location: loc('mirror', 0) },
    ])
    const conflicts = findSourceConflicts(merged)
    expect(conflicts.size).toBe(2)
    expect([...conflicts.values()][0]).toMatch(/Source conflict for #1:title/)
  })

  it('does not report a source conflict for identical duplicate operations', () => {
    const merged = mergeSourcedOperations([
      { op: { action: 'set-title', number: 1, title: 'A' }, location: loc('execute.yml', 0) },
      { op: { action: 'set-title', number: 1, title: 'A' }, location: loc('mirror', 0) },
    ])
    expect(findSourceConflicts(merged).size).toBe(0)
  })

  it('builds signatures without runtime metadata', () => {
    const base: PendingOp = { action: 'add-labels', number: 3, labels: ['a', 'b'] }
    expect(operationSignature(base)).toBe(operationSignature({ ...base, origin: { kind: 'ai', model: 'm', confidence: {} } }))
    expect(operationSignature(base)).not.toBe(operationSignature({ ...base, labels: ['a'] }))
  })
})
