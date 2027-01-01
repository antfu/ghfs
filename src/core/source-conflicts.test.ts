import type { PendingOp } from '../execute/types'
import type { OperationLocation, OperationSource } from './operations'
import { describe, expect, it } from 'vitest'
import { compressOps } from '../execute/compress'
import { mergeSourcedOperations } from './operations'
import {
  claimsIncompatible,
  deriveClaims,
  detectSourceConflicts,
  resolveConflictLocations,
  resolveConflictRemovals,
  toPublicSourceConflictGroup,
} from './source-conflicts'

interface TestLocated {
  op: PendingOp
  source: OperationSource
  index?: number
  filePath?: string
}

function locationOf(item: TestLocated): OperationLocation {
  return {
    source: item.source,
    index: item.index ?? 0,
    ...(item.filePath ? { filePath: item.filePath } : {}),
  }
}

function merge(items: TestLocated[]) {
  return mergeSourcedOperations(items.map(item => ({ op: item.op, location: locationOf(item) })))
}

function detect(...items: TestLocated[]) {
  return detectSourceConflicts(merge(items))
}

function conflictsBetween(a: PendingOp, sourceA: OperationSource, b: PendingOp, sourceB: OperationSource): boolean {
  return detect({ op: a, source: sourceA }, { op: b, source: sourceB }).groups.length > 0
}

describe('source conflicts: general structure', () => {
  it('dedupes identical operations across sources without conflict', () => {
    const result = detect(
      { op: { action: 'close', number: 1 }, source: 'execute.yml', index: 0 },
      { op: { action: 'close', number: 1 }, source: 'execute.md', index: 0 },
    )
    expect(result.groups).toEqual([])
    expect(result.byEntry.size).toBe(0)
  })

  it('compresses within each source before comparing', () => {
    // yml close + reopen cancel out; md reopen is then the only net claim.
    expect(conflictsBetween(
      { action: 'close', number: 1 },
      'execute.yml',
      { action: 'reopen', number: 1 },
      'execute.md',
    )).toBe(true)

    const net = detect(
      { op: { action: 'close', number: 1 }, source: 'execute.yml', index: 0 },
      { op: { action: 'reopen', number: 1 }, source: 'execute.yml', index: 1 },
      { op: { action: 'reopen', number: 1 }, source: 'execute.md', index: 0 },
    )
    expect(net.groups).toEqual([])
  })

  it('compresses same-source last-write-wins before comparing', () => {
    const result = detect(
      { op: { action: 'set-title', number: 1, title: 'X' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'Y' }, source: 'execute.yml', index: 1 },
      { op: { action: 'set-title', number: 1, title: 'Y' }, source: 'execute.md', index: 0 },
    )
    expect(result.groups).toEqual([])
  })

  it('does not conflict across different fields of the same item', () => {
    expect(conflictsBetween(
      { action: 'set-title', number: 1, title: 'X' },
      'execute.yml',
      { action: 'set-body', number: 1, body: 'hello' },
      'execute.md',
    )).toBe(false)
    expect(conflictsBetween(
      { action: 'close', number: 1 },
      'execute.yml',
      { action: 'set-title', number: 1, title: 'X' },
      'execute.md',
    )).toBe(false)
  })

  it('does not conflict across different items', () => {
    expect(conflictsBetween(
      { action: 'set-title', number: 1, title: 'X' },
      'execute.yml',
      { action: 'set-title', number: 2, title: 'Y' },
      'execute.md',
    )).toBe(false)
  })

  it('builds a structured group with stable id, alternatives and entry indexes', () => {
    const merged = merge([
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'B' }, source: 'execute.md', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'C' }, source: 'mirror', index: 0, filePath: 'issues/00001-one.md' },
    ])
    const result = detectSourceConflicts(merged)
    expect(result.groups).toHaveLength(1)
    const group = result.groups[0]!
    expect(group.id).toMatch(/^source-conflict:[\w-]+$/)
    expect(group.id).not.toBe('source-conflict:#1:title')
    expect(group.key).toBe('#1:title')
    expect(group.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md', 'mirror'])
    expect(group.alternatives.map(alt => alt.locations)).toEqual([
      [{ source: 'execute.yml', index: 0 }],
      [{ source: 'execute.md', index: 0 }],
      [{ source: 'mirror', index: 0, filePath: 'issues/00001-one.md' }],
    ])
    expect(group.entryIndexes).toEqual([0, 1, 2])
    expect(group.message).toContain('Source conflict for #1:title')
    expect(group.message).toContain('execute.yml=')
    expect(group.message).toContain('execute.md=')
    for (const index of [0, 1, 2])
      expect(result.byEntry.get(index)?.groupId).toBe(group.id)
    const publicGroup = toPublicSourceConflictGroup(group)
    expect(publicGroup).not.toHaveProperty('alternatives.0.claims')
  })

  it('changes the group id when alternatives change so stale resolutions cannot match', () => {
    const first = detectSourceConflicts(merge([
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'B' }, source: 'execute.md', index: 0 },
    ])).groups[0]!
    const second = detectSourceConflicts(merge([
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'C' }, source: 'execute.md', index: 0 },
    ])).groups[0]!
    expect(first.id).not.toBe(second.id)
  })

  it('ignores origin metadata and legacy guard fields', () => {
    expect(conflictsBetween(
      { action: 'close', number: 1, origin: { kind: 'ai', model: 'm', confidence: {} } },
      'execute.yml',
      { action: 'close', number: 1 },
      'execute.md',
    )).toBe(false)
  })
})

describe('source conflicts: scalar fields and lifecycle', () => {
  it('detects title, body, milestone and review drift across sources', () => {
    expect(conflictsBetween({ action: 'set-title', number: 1, title: 'A' }, 'execute.yml', { action: 'set-title', number: 1, title: 'B' }, 'mirror')).toBe(true)
    expect(conflictsBetween({ action: 'set-body', number: 1, body: 'A' }, 'execute.yml', { action: 'set-body', number: 1, body: 'B' }, 'mirror')).toBe(true)
    expect(conflictsBetween({ action: 'set-milestone', number: 1, milestone: 'v1' }, 'execute.yml', { action: 'set-milestone', number: 1, milestone: 'v2' }, 'mirror')).toBe(true)
    expect(conflictsBetween({ action: 'set-milestone', number: 1, milestone: 1 }, 'execute.yml', { action: 'set-milestone', number: 1, milestone: '1' }, 'mirror')).toBe(false)
    expect(conflictsBetween({ action: 'set-milestone', number: 1, milestone: 'v1' }, 'execute.yml', { action: 'clear-milestone', number: 1 }, 'mirror')).toBe(true)
    expect(conflictsBetween({ action: 'clear-milestone', number: 1 }, 'execute.yml', { action: 'clear-milestone', number: 1 }, 'mirror')).toBe(false)
  })

  it('handles state and compound close-with-comment', () => {
    expect(conflictsBetween({ action: 'close', number: 1 }, 'execute.yml', { action: 'reopen', number: 1 }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'close-with-comment', number: 1, body: 'x' }, 'execute.yml', { action: 'close', number: 1 }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'close-with-comment', number: 1, body: 'x' }, 'execute.yml', { action: 'reopen', number: 1 }, 'execute.md')).toBe(true)
  })

  it('treats PR lifecycle operations as one conflicting family', () => {
    const cases: Array<[PendingOp, PendingOp, boolean]> = [
      [{ action: 'convert-to-draft', number: 1 }, { action: 'mark-ready-for-review', number: 1 }, true],
      [{ action: 'convert-to-draft', number: 1 }, { action: 'convert-to-draft', number: 1 }, false],
      [{ action: 'mark-ready-for-review', number: 1 }, { action: 'close', number: 1 }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'merge', number: 1, method: 'rebase' }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'merge', number: 1, method: 'squash' }, false],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'merge', number: 1 }, false],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'enqueue-merge', number: 1 }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'close', number: 1 }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'reopen', number: 1 }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'convert-to-draft', number: 1 }, true],
      [{ action: 'close', number: 1 }, { action: 'convert-to-draft', number: 1 }, true],
      [{ action: 'merge', number: 1, method: 'squash' }, { action: 'set-title', number: 1, title: 'X' }, false],
    ]
    for (const [a, b, expected] of cases)
      expect(conflictsBetween(a, 'execute.yml', b, 'execute.md'), `${a.action} vs ${b.action}`).toBe(expected)
  })

  it('keeps lock reason differences compatible and lock vs unlock conflicting', () => {
    expect(conflictsBetween({ action: 'lock', number: 1, reason: 'resolved' }, 'execute.yml', { action: 'lock', number: 1, reason: 'too-heated' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'lock', number: 1, reason: 'resolved' }, 'execute.yml', { action: 'lock', number: 1 }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'lock', number: 1 }, 'execute.yml', { action: 'unlock', number: 1 }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'unlock', number: 1 }, 'execute.yml', { action: 'unlock', number: 1 }, 'execute.md')).toBe(false)
  })
})

describe('source conflicts: labels collection', () => {
  const cases: Array<[PendingOp, PendingOp, boolean, string]> = [
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'set-labels', number: 1, labels: ['c'] }, true, 'L-01 set vs set'],
    [{ action: 'set-labels', number: 1, labels: ['b', 'c'] }, { action: 'set-labels', number: 1, labels: ['b', 'c'] }, false, 'L-02 same set'],
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'add-labels', number: 1, labels: ['b'] }, false, 'L-03 set vs subset add'],
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'add-labels', number: 1, labels: ['c'] }, true, 'L-04 set vs outside add'],
    [{ action: 'set-labels', number: 1, labels: ['b', 'c'] }, { action: 'add-labels', number: 1, labels: ['c'] }, false, 'L-05 set bc vs add c'],
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'remove-labels', number: 1, labels: ['a'] }, false, 'L-06 set vs remove other'],
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'remove-labels', number: 1, labels: ['b'] }, true, 'L-07 set vs remove same'],
    [{ action: 'set-labels', number: 1, labels: ['b'] }, { action: 'remove-labels', number: 1, labels: ['a', 'b'] }, true, 'L-08 set vs remove overlap'],
    [{ action: 'set-labels', number: 1, labels: [] }, { action: 'add-labels', number: 1, labels: ['a'] }, true, 'L-09 set empty vs add'],
    [{ action: 'set-labels', number: 1, labels: [] }, { action: 'remove-labels', number: 1, labels: ['a'] }, false, 'L-10 set empty vs remove'],
    [{ action: 'add-labels', number: 1, labels: ['b'] }, { action: 'remove-labels', number: 1, labels: ['a'] }, false, 'L-11 add vs remove disjoint'],
    [{ action: 'add-labels', number: 1, labels: ['b'] }, { action: 'remove-labels', number: 1, labels: ['b'] }, true, 'L-12 add vs remove same'],
    [{ action: 'add-labels', number: 1, labels: ['b'] }, { action: 'add-labels', number: 1, labels: ['c'] }, false, 'L-13 add + add'],
    [{ action: 'remove-labels', number: 1, labels: ['a'] }, { action: 'remove-labels', number: 1, labels: ['c'] }, false, 'L-14 remove + remove'],
    [{ action: 'add-labels', number: 1, labels: ['a', 'b'] }, { action: 'remove-labels', number: 1, labels: ['b', 'c'] }, true, 'L-15 overlap'],
    [{ action: 'set-labels', number: 1, labels: ['b', 'c'] }, { action: 'remove-labels', number: 1, labels: ['a'] }, false, 'L-16 mirror set vs remove a'],
    [{ action: 'add-labels', number: 1, labels: ['Bug'] }, { action: 'remove-labels', number: 1, labels: ['bug'] }, true, 'L-31 case-insensitive add vs remove'],
    [{ action: 'set-labels', number: 1, labels: ['Bug'] }, { action: 'set-labels', number: 1, labels: ['bug'] }, false, 'L-32 case-insensitive set'],
    [{ action: 'add-labels', number: 1, labels: ['Bug'] }, { action: 'add-labels', number: 1, labels: ['bug'] }, false, 'L-33 case-insensitive add'],
  ]
  for (const [a, b, expected, name] of cases) {
    it(name, () => {
      expect(conflictsBetween(a, 'execute.yml', b, 'mirror')).toBe(expected)
    })
  }

  it('uses per-source compressed labels before comparing', () => {
    const result = detect(
      { op: { action: 'add-labels', number: 1, labels: ['b'] }, source: 'execute.yml', index: 0 },
      { op: { action: 'remove-labels', number: 1, labels: ['b'] }, source: 'execute.yml', index: 1 },
      { op: { action: 'remove-labels', number: 1, labels: ['b'] }, source: 'mirror', index: 0 },
    )
    expect(result.groups).toEqual([])
  })

  it('merges set+add within a source and compares the net result', () => {
    expect(conflictsBetween(
      { action: 'set-labels', number: 1, labels: ['b'] },
      'execute.yml',
      { action: 'set-labels', number: 1, labels: ['b'] },
      'mirror',
    )).toBe(false)
    const result = detect(
      { op: { action: 'set-labels', number: 1, labels: ['b'] }, source: 'execute.yml', index: 0 },
      { op: { action: 'add-labels', number: 1, labels: ['c'] }, source: 'execute.yml', index: 1 },
      { op: { action: 'set-labels', number: 1, labels: ['b'] }, source: 'mirror', index: 0 },
    )
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]?.key).toBe('#1:labels')
  })

  it('ignores empty add/remove claims', () => {
    const result = detect(
      { op: { action: 'add-labels', number: 1, labels: [] }, source: 'execute.yml', index: 0 },
      { op: { action: 'remove-labels', number: 1, labels: ['a'] }, source: 'mirror', index: 0 },
    )
    expect(result.groups).toEqual([])
  })

  it('merges three sources with different compatibility', () => {
    const result = detect(
      { op: { action: 'set-labels', number: 1, labels: ['b'] }, source: 'execute.yml', index: 0 },
      { op: { action: 'add-labels', number: 1, labels: ['b'] }, source: 'execute.md', index: 0 },
      { op: { action: 'set-labels', number: 1, labels: ['c'] }, source: 'mirror', index: 0 },
    )
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]?.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md', 'mirror'])
  })
})

describe('source conflicts: assignees and reviewers and reactions', () => {
  const assigneeCases: Array<[PendingOp, PendingOp, boolean]> = [
    [{ action: 'set-assignees', number: 1, assignees: ['bob'] }, { action: 'set-assignees', number: 1, assignees: ['carol'] }, true],
    [{ action: 'set-assignees', number: 1, assignees: ['bob'] }, { action: 'add-assignees', number: 1, assignees: ['bob'] }, false],
    [{ action: 'set-assignees', number: 1, assignees: ['bob'] }, { action: 'add-assignees', number: 1, assignees: ['alice'] }, true],
    [{ action: 'set-assignees', number: 1, assignees: ['bob'] }, { action: 'remove-assignees', number: 1, assignees: ['alice'] }, false],
    [{ action: 'set-assignees', number: 1, assignees: ['bob'] }, { action: 'remove-assignees', number: 1, assignees: ['bob'] }, true],
    [{ action: 'add-assignees', number: 1, assignees: ['bob'] }, { action: 'remove-assignees', number: 1, assignees: ['alice'] }, false],
    [{ action: 'add-assignees', number: 1, assignees: ['bob'] }, { action: 'remove-assignees', number: 1, assignees: ['bob'] }, true],
    [{ action: 'add-assignees', number: 1, assignees: ['bob'] }, { action: 'add-assignees', number: 1, assignees: ['carol'] }, false],
    [{ action: 'remove-assignees', number: 1, assignees: ['alice'] }, { action: 'remove-assignees', number: 1, assignees: ['carol'] }, false],
    [{ action: 'add-assignees', number: 1, assignees: ['Bob'] }, { action: 'remove-assignees', number: 1, assignees: ['bob'] }, true],
    [{ action: 'set-assignees', number: 1, assignees: ['Bob'] }, { action: 'set-assignees', number: 1, assignees: ['bob'] }, false],
  ]
  for (const [a, b, expected] of assigneeCases) {
    it(`assignees ${a.action} vs ${b.action} → ${expected ? 'conflict' : 'compatible'}`, () => {
      expect(conflictsBetween(a, 'execute.yml', b, 'mirror')).toBe(expected)
    })
  }

  it('reviews reviewer deltas', () => {
    expect(conflictsBetween({ action: 'request-reviewers', number: 1, reviewers: ['alice'] }, 'execute.yml', { action: 'request-reviewers', number: 1, reviewers: ['bob'] }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'remove-reviewers', number: 1, reviewers: ['alice'] }, 'execute.yml', { action: 'remove-reviewers', number: 1, reviewers: ['bob'] }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'request-reviewers', number: 1, reviewers: ['alice'] }, 'execute.yml', { action: 'remove-reviewers', number: 1, reviewers: ['alice'] }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'request-reviewers', number: 1, reviewers: ['alice', 'bob'] }, 'execute.yml', { action: 'remove-reviewers', number: 1, reviewers: ['bob'] }, 'execute.md')).toBe(true)
  })

  it('reviews reactions per target and content', () => {
    expect(conflictsBetween({ action: 'add-reaction', number: 1, reaction: '+1' }, 'execute.yml', { action: 'remove-reaction', number: 1, reaction: '+1' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'add-reaction', number: 1, reaction: '+1' }, 'execute.yml', { action: 'remove-reaction', number: 1, reaction: 'laugh' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'add-reaction', number: 1, reaction: '+1', target: { kind: 'comment', commentId: 5 } }, 'execute.yml', { action: 'remove-reaction', number: 1, reaction: '+1', target: { kind: 'comment', commentId: 6 } }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'add-reaction', number: 1, reaction: '+1' }, 'execute.yml', { action: 'add-reaction', number: 1, reaction: '+1' }, 'execute.md')).toBe(false)
  })
})

describe('source conflicts: repo labels', () => {
  it('create / update / delete interactions', () => {
    const create = (props: { color: string, description?: string }): PendingOp => ({ action: 'create-label', name: 'bug', ...props })
    const update = (props: { newName?: string, color?: string, description?: string | null }): PendingOp => ({ action: 'update-label', name: 'bug', ...props })
    expect(conflictsBetween(create({ color: 'd73a4a' }), 'execute.yml', create({ color: 'd73a4a' }), 'execute.md')).toBe(false)
    expect(conflictsBetween(create({ color: 'd73a4a' }), 'execute.yml', create({ color: '000000' }), 'execute.md')).toBe(true)
    expect(conflictsBetween(update({ color: 'd73a4a' }), 'execute.yml', update({ color: '000000' }), 'execute.md')).toBe(true)
    expect(conflictsBetween(update({ color: 'd73a4a' }), 'execute.yml', update({ description: 'Broken' }), 'execute.md')).toBe(false)
    expect(conflictsBetween(update({ color: 'd73a4a' }), 'execute.yml', update({ color: 'd73a4a', description: 'Broken' }), 'execute.md')).toBe(false)
    expect(conflictsBetween(update({ newName: 'defect' }), 'execute.yml', update({ newName: 'broken' }), 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'delete-label', name: 'bug' }, 'execute.yml', update({ color: 'd73a4a' }), 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'delete-label', name: 'bug' }, 'execute.yml', create({ color: 'd73a4a' }), 'execute.md')).toBe(true)
    expect(conflictsBetween(create({ color: 'd73a4a' }), 'execute.yml', update({ color: 'd73a4a' }), 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'delete-label', name: 'bug' }, 'execute.yml', { action: 'delete-label', name: 'defect' }, 'execute.md')).toBe(false)
    expect(conflictsBetween(update({ color: 'd73a4a' }), 'execute.yml', { action: 'update-label', name: 'feature', color: '000000' }, 'execute.md')).toBe(false)
  })

  it('is case-insensitive for label names and merges same-source updates', () => {
    expect(conflictsBetween({ action: 'delete-label', name: 'Bug' }, 'execute.yml', { action: 'update-label', name: 'bug', color: 'd73a4a' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'create-label', name: 'Bug', color: 'd73a4a' }, 'execute.yml', { action: 'create-label', name: 'bug', color: 'd73a4a' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'create-label', name: 'Bug', color: 'd73a4a' }, 'execute.yml', { action: 'create-label', name: 'bug', color: '000000' }, 'execute.md')).toBe(true)

    const result = detect(
      { op: { action: 'update-label', name: 'a', color: 'ff0000' }, source: 'execute.yml', index: 0 },
      { op: { action: 'update-label', name: 'a', description: 'Broken' }, source: 'execute.yml', index: 1 },
      { op: { action: 'update-label', name: 'a', color: 'ff0000' }, source: 'execute.md', index: 0 },
    )
    expect(result.groups).toEqual([])
  })

  it('conflicts rename chains across old and target names', () => {
    const rename: PendingOp = { action: 'update-label', name: 'a', newName: 'b' }
    expect(conflictsBetween(rename, 'execute.yml', { action: 'delete-label', name: 'b' }, 'execute.md')).toBe(true)
    expect(conflictsBetween(rename, 'execute.yml', { action: 'create-label', name: 'b', color: '000000' }, 'execute.md')).toBe(true)
    expect(conflictsBetween(rename, 'execute.yml', { action: 'update-label', name: 'b', color: 'ff0000' }, 'execute.md')).toBe(true)
    expect(conflictsBetween(rename, 'execute.yml', { action: 'delete-label', name: 'a' }, 'execute.md')).toBe(true)
    expect(conflictsBetween(rename, 'execute.yml', { action: 'update-label', name: 'a', color: 'ff0000' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'update-label', name: 'Bug', newName: 'b' }, 'execute.yml', { action: 'delete-label', name: 'bug' }, 'execute.md')).toBe(true)
  })
})

describe('source conflicts: reviews and events', () => {
  it('review verdicts conflict on opposite actions and differing bodies', () => {
    expect(conflictsBetween({ action: 'approve', number: 1, body: 'lgtm' }, 'execute.yml', { action: 'request-changes', number: 1, body: 'nope' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'approve', number: 1, body: 'LGTM' }, 'execute.yml', { action: 'approve', number: 1, body: 'ship it' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'approve', number: 1, body: 'LGTM' }, 'execute.yml', { action: 'approve', number: 1, body: 'LGTM' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'approve', number: 1 }, 'execute.yml', { action: 'approve', number: 1, body: 'LGTM' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'request-changes', number: 1, body: 'A' }, 'execute.yml', { action: 'request-changes', number: 1, body: 'B' }, 'execute.md')).toBe(true)
    expect(conflictsBetween({ action: 'approve', number: 1, body: 'lgtm' }, 'execute.yml', { action: 'review-comment', number: 1, body: 'note' }, 'execute.md')).toBe(false)
  })

  it('comment events are additive and never conflict except identical dedupe', () => {
    expect(conflictsBetween({ action: 'add-comment', number: 1, body: 'hi' }, 'execute.yml', { action: 'add-comment', number: 1, body: 'hello' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'add-comment', number: 1, body: 'hi' }, 'execute.yml', { action: 'add-comment', number: 1, body: 'hi' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'add-comment', number: 1, body: 'hi' }, 'execute.yml', { action: 'close-with-comment', number: 1, body: 'hi' }, 'execute.md')).toBe(false)
    expect(conflictsBetween({ action: 'reply-review-comment', number: 1, commentId: 5, body: 'a' }, 'execute.yml', { action: 'reply-review-comment', number: 1, commentId: 5, body: 'b' }, 'execute.md')).toBe(false)
  })
})

describe('source conflicts: resolution and claim helpers', () => {
  it('chooses a source and removes only incompatible alternatives', () => {
    const merged = merge([
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'B' }, source: 'execute.md', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'C' }, source: 'mirror', index: 0, filePath: 'issues/00001-one.md' },
    ])
    const result = detectSourceConflicts(merged)
    const group = result.groups[0]!
    expect(group.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md', 'mirror'])

    const keepYml = resolveConflictLocations(group, { type: 'source', source: 'execute.yml' })
    expect(keepYml.map(location => location.source).sort()).toEqual(['execute.md', 'mirror'])

    const keepMd = resolveConflictLocations(group, { type: 'source', source: 'execute.md' })
    expect(keepMd.map(location => location.source).sort()).toEqual(['execute.yml', 'mirror'])

    const discardAll = resolveConflictLocations(group, { type: 'discard-all' })
    expect(discardAll).toHaveLength(3)
    expect(resolveConflictLocations(group, { type: 'keep' })).toEqual([])
  })

  it('keeps merged identical locations when they agree with the winning source', () => {
    const merged = merge([
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.yml', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'A' }, source: 'execute.md', index: 0 },
      { op: { action: 'set-title', number: 1, title: 'B' }, source: 'mirror', index: 0, filePath: 'issues/00001-one.md' },
    ])
    // Identical yml + md ops are merged into one entry with both locations.
    expect(merged).toHaveLength(2)
    expect(merged[0]?.locations).toHaveLength(2)
    const group = detectSourceConflicts(merged).groups[0]!
    expect(group.alternatives.map(alt => alt.source)).toEqual(['execute.yml', 'execute.md', 'mirror'])
    const removals = resolveConflictRemovals(group, { type: 'source', source: 'execute.yml' })
    expect(removals).toEqual([{
      location: { source: 'mirror', index: 0, filePath: 'issues/00001-one.md' },
      op: { action: 'set-title', number: 1, title: 'B' },
    }])
  })

  it('resolves three-source label conflicts according to compatibility', () => {
    const merged = merge([
      { op: { action: 'set-labels', number: 1, labels: ['b'] }, source: 'execute.yml', index: 0 },
      { op: { action: 'add-labels', number: 1, labels: ['b'] }, source: 'execute.md', index: 0 },
      { op: { action: 'set-labels', number: 1, labels: ['c'] }, source: 'mirror', index: 0 },
    ])
    const group = detectSourceConflicts(merged).groups[0]!
    // yml set[b] and md add[b] are compatible; mirror set[c] conflicts with both.
    const keepYml = resolveConflictLocations(group, { type: 'source', source: 'execute.yml' })
    expect(keepYml.map(location => location.source)).toEqual(['mirror'])
    const keepMirror = resolveConflictLocations(group, { type: 'source', source: 'mirror' })
    expect(keepMirror.map(location => location.source).sort()).toEqual(['execute.md', 'execute.yml'])
  })

  it('resolves repo label rename conflicts across keys', () => {
    const merged = merge([
      { op: { action: 'update-label', name: 'a', newName: 'b' }, source: 'execute.yml', index: 0 },
      { op: { action: 'delete-label', name: 'b' }, source: 'execute.md', index: 0 },
    ])
    const result = detectSourceConflicts(merged)
    expect(result.groups).toHaveLength(1)
    const group = result.groups[0]!
    expect(group.key).toBe('repo-label:b')
    const keepRename = resolveConflictLocations(group, { type: 'source', source: 'execute.yml' })
    expect(keepRename).toEqual([{ source: 'execute.md', index: 0 }])
    const keepDelete = resolveConflictLocations(group, { type: 'source', source: 'execute.md' })
    expect(keepDelete).toEqual([{ source: 'execute.yml', index: 0 }])
  })

  it('exposes claim compatibility helpers for scalar and collection claims', () => {
    const addB = deriveClaims({ action: 'add-labels', number: 1, labels: ['b'] })[0]!
    const removeB = deriveClaims({ action: 'remove-labels', number: 1, labels: ['b'] })[0]!
    const addC = deriveClaims({ action: 'add-labels', number: 1, labels: ['c'] })[0]!
    expect(claimsIncompatible(addB, removeB)).toBe(true)
    expect(claimsIncompatible(addB, addC)).toBe(false)
    // compressOps keeps the expected net shape for a rename + attribute update.
    const compressed = compressOps([
      { action: 'update-label', name: 'a', newName: 'b' },
      { action: 'update-label', name: 'a', color: 'ff0000' },
    ])
    expect(compressed).toEqual([{ action: 'update-label', name: 'a', newName: 'b', color: 'ff0000' }])
  })
})
