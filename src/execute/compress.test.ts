import type { PendingOp } from './types'
import { describe, expect, it } from 'vitest'
import { compressOps, compressOpsWithOrigins } from './compress'

describe('compressOps', () => {
  it('returns an empty list unchanged', () => {
    expect(compressOps([])).toEqual([])
  })

  it('preserves ops on distinct numbers without merging', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 1 },
      { action: 'close', number: 2 },
    ]
    expect(compressOps(ops)).toEqual(ops)
  })

  it('cancels close + reopen on the same number', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 5 },
      { action: 'reopen', number: 5 },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('dedupes repeated close', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 5 },
      { action: 'close', number: 5 },
    ]
    expect(compressOps(ops)).toEqual([{ action: 'close', number: 5 }])
  })

  it('keeps the last set-title and drops earlier ones', () => {
    const ops: PendingOp[] = [
      { action: 'set-title', number: 1, title: 'first' },
      { action: 'set-title', number: 1, title: 'second' },
      { action: 'set-title', number: 1, title: 'third' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'set-title', number: 1, title: 'third' },
    ])
  })

  it('merges consecutive add-labels for the same number', () => {
    const ops: PendingOp[] = [
      { action: 'add-labels', number: 1, labels: ['bug'] },
      { action: 'add-labels', number: 1, labels: ['triage', 'bug'] },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-labels', number: 1, labels: ['bug', 'triage'] },
    ])
  })

  it('cancels add-labels/remove-labels overlap and keeps net changes', () => {
    const ops: PendingOp[] = [
      { action: 'add-labels', number: 1, labels: ['a', 'b'] },
      { action: 'remove-labels', number: 1, labels: ['b', 'c'] },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-labels', number: 1, labels: ['a'] },
      { action: 'remove-labels', number: 1, labels: ['c'] },
    ])
  })

  it('keeps AI origin confidence only for labels that survive the merge', () => {
    const ops: PendingOp[] = [
      { action: 'add-labels', number: 1, labels: ['bug', 'docs'], origin: { kind: 'ai', model: 'jev', confidence: { bug: 0.9, docs: 0.75 } } },
      { action: 'add-labels', number: 1, labels: ['triage'] },
      { action: 'remove-labels', number: 1, labels: ['docs'] },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-labels', number: 1, labels: ['bug', 'triage'], origin: { kind: 'ai', model: 'jev', confidence: { bug: 0.9 } } },
    ])
  })

  it('drops AI origin when a human set-labels takes over', () => {
    const ops: PendingOp[] = [
      { action: 'add-labels', number: 1, labels: ['bug'], origin: { kind: 'ai', model: 'jev', confidence: { bug: 0.9 } } },
      { action: 'set-labels', number: 1, labels: ['bug', 'docs'] },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'set-labels', number: 1, labels: ['bug', 'docs'] },
    ])
  })

  it('eliminates the entire label change when add/remove overlap exactly', () => {
    const ops: PendingOp[] = [
      { action: 'add-labels', number: 1, labels: ['bug'] },
      { action: 'remove-labels', number: 1, labels: ['bug'] },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('applies add/remove onto a prior set-labels in set-mode', () => {
    const ops: PendingOp[] = [
      { action: 'set-labels', number: 1, labels: ['a', 'b'] },
      { action: 'add-labels', number: 1, labels: ['c'] },
      { action: 'remove-labels', number: 1, labels: ['a'] },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'set-labels', number: 1, labels: ['b', 'c'] },
    ])
  })

  it('promotes close-with-comment after reopen (cancels fully, body is dropped)', () => {
    const ops: PendingOp[] = [
      { action: 'close-with-comment', number: 1, body: 'done' },
      { action: 'reopen', number: 1 },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('demotes the earlier body to a standalone comment when two close-with-comment stack', () => {
    const ops: PendingOp[] = [
      { action: 'close-with-comment', number: 1, body: 'first note' },
      { action: 'close-with-comment', number: 1, body: 'final note' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-comment', number: 1, body: 'first note' },
      { action: 'close-with-comment', number: 1, body: 'final note' },
    ])
  })

  it('dedupes identical add-comment bodies and preserves order of distinct ones', () => {
    const ops: PendingOp[] = [
      { action: 'add-comment', number: 1, body: 'a' },
      { action: 'add-comment', number: 1, body: 'b' },
      { action: 'add-comment', number: 1, body: 'a' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-comment', number: 1, body: 'a' },
      { action: 'add-comment', number: 1, body: 'b' },
    ])
  })

  it('cancels lock followed by unlock on the same number', () => {
    const ops: PendingOp[] = [
      { action: 'lock', number: 1 },
      { action: 'unlock', number: 1 },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('cancels convert-to-draft + mark-ready-for-review', () => {
    const ops: PendingOp[] = [
      { action: 'convert-to-draft', number: 1 },
      { action: 'mark-ready-for-review', number: 1 },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('emits titles, labels, and state in canonical order', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 7 },
      { action: 'add-labels', number: 7, labels: ['fix'] },
      { action: 'set-title', number: 7, title: 'new title' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'set-title', number: 7, title: 'new title' },
      { action: 'add-labels', number: 7, labels: ['fix'] },
      { action: 'close', number: 7 },
    ])
  })

  it('orders groups by first appearance of the number', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 2 },
      { action: 'close', number: 1 },
      { action: 'set-title', number: 2, title: 't' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'set-title', number: 2, title: 't' },
      { action: 'close', number: 2 },
      { action: 'close', number: 1 },
    ])
  })

  it('keeps unrelated repo-level label ops in order without compressing them', () => {
    const ops: PendingOp[] = [
      { action: 'create-label', name: 'bug', color: 'd73a4a' },
      { action: 'add-labels', number: 1, labels: ['bug'] },
      { action: 'update-label', name: 'docs', color: 'cf222e' },
      { action: 'delete-label', name: 'stale' },
    ]
    expect(compressOps(ops)).toEqual(ops)
  })

  it('merges update-label ops for the same label into one', () => {
    const ops: PendingOp[] = [
      { action: 'update-label', name: 'duplicate', newName: 'duplicated' },
      { action: 'update-label', name: 'duplicate', color: 'cf222e', description: 'This issue or pull request that already exists' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'update-label', name: 'duplicate', newName: 'duplicated', color: 'cf222e', description: 'This issue or pull request that already exists' },
    ])
  })

  it('follows rename chains and keeps the last target name', () => {
    const ops: PendingOp[] = [
      { action: 'update-label', name: 'a', newName: 'b' },
      { action: 'update-label', name: 'b', color: 'cccccc' },
      { action: 'update-label', name: 'b', newName: 'c' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'update-label', name: 'a', newName: 'c', color: 'cccccc' },
    ])
  })

  it('drops a rename that loops back to the original name', () => {
    const ops: PendingOp[] = [
      { action: 'update-label', name: 'a', newName: 'b' },
      { action: 'update-label', name: 'b', newName: 'a', color: 'cccccc' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'update-label', name: 'a', color: 'cccccc' },
    ])
  })

  it('turns an update followed by delete into a single delete of the original label', () => {
    const ops: PendingOp[] = [
      { action: 'update-label', name: 'duplicate', newName: 'duplicated' },
      { action: 'update-label', name: 'duplicate', color: 'cf222e' },
      { action: 'delete-label', name: 'duplicated' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'delete-label', name: 'duplicate' },
    ])
  })

  it('passes through a single reaction op', () => {
    const ops: PendingOp[] = [
      { action: 'add-reaction', number: 9, reaction: 'heart' },
    ]
    expect(compressOps(ops)).toEqual(ops)
  })

  it('dedupes duplicate add-reaction for the same target', () => {
    const ops: PendingOp[] = [
      { action: 'add-reaction', number: 9, reaction: 'heart' },
      { action: 'add-reaction', number: 9, reaction: 'heart' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-reaction', number: 9, reaction: 'heart' },
    ])
  })

  it('cancels add + remove on the same reaction and target', () => {
    const ops: PendingOp[] = [
      { action: 'add-reaction', number: 9, reaction: 'heart' },
      { action: 'remove-reaction', number: 9, reaction: 'heart' },
    ]
    expect(compressOps(ops)).toEqual([])
  })

  it('keeps reactions on different targets independent', () => {
    const ops: PendingOp[] = [
      { action: 'add-reaction', number: 9, reaction: 'heart' },
      { action: 'add-reaction', number: 9, reaction: 'heart', target: { kind: 'comment', commentId: 1 } },
      { action: 'add-reaction', number: 9, reaction: 'heart', target: { kind: 'comment', commentId: 2 } },
    ]
    expect(compressOps(ops)).toEqual(ops)
  })

  it('keeps only the latest review for a PR (last-write-wins)', () => {
    const ops: PendingOp[] = [
      { action: 'approve', number: 7 },
      { action: 'request-changes', number: 7, body: 'needs work' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'request-changes', number: 7, body: 'needs work' },
    ])
  })

  it('preserves the body of the winning review', () => {
    const ops: PendingOp[] = [
      { action: 'review-comment', number: 7, body: 'first thoughts' },
      { action: 'approve', number: 7, body: 'all good' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'approve', number: 7, body: 'all good' },
    ])
  })

  it('keeps only the latest merge for a PR (last-write-wins)', () => {
    const ops: PendingOp[] = [
      { action: 'merge', number: 12, method: 'merge' },
      { action: 'merge', number: 12, method: 'rebase' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'merge', number: 12, method: 'rebase' },
    ])
  })

  it('keeps review and merge alongside a comment, with merge last', () => {
    const ops: PendingOp[] = [
      { action: 'add-comment', number: 8, body: 'one quick note' },
      { action: 'approve', number: 8 },
      { action: 'merge', number: 8, method: 'squash' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'add-comment', number: 8, body: 'one quick note' },
      { action: 'approve', number: 8 },
      { action: 'merge', number: 8, method: 'squash' },
    ])
  })

  it('replaces merge with enqueue-merge when both are queued (last wins)', () => {
    const ops: PendingOp[] = [
      { action: 'merge', number: 12, method: 'squash' },
      { action: 'enqueue-merge', number: 12 },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'enqueue-merge', number: 12 },
    ])
  })

  it('replaces enqueue-merge with a later merge (last wins)', () => {
    const ops: PendingOp[] = [
      { action: 'enqueue-merge', number: 12 },
      { action: 'merge', number: 12, method: 'rebase' },
    ]
    expect(compressOps(ops)).toEqual([
      { action: 'merge', number: 12, method: 'rebase' },
    ])
  })

  it('keeps compressed origins disjoint when close-with-comment bodies are split', () => {
    const ops: PendingOp[] = [
      { action: 'close-with-comment', number: 1, body: 'A' },
      { action: 'close-with-comment', number: 1, body: 'B' },
      { action: 'close-with-comment', number: 1, body: 'C' },
    ]
    const compressed = compressOpsWithOrigins(ops)
    expect(compressed.map(item => item.op)).toEqual([
      { action: 'add-comment', number: 1, body: 'A' },
      { action: 'add-comment', number: 1, body: 'B' },
      { action: 'close-with-comment', number: 1, body: 'C' },
    ])
    expect(compressed.map(item => item.origins)).toEqual([[0], [1], [2]])

    const allOrigins = compressed.flatMap(item => item.origins)
    expect(new Set(allOrigins).size).toBe(allOrigins.length)
  })

  it('keeps pure close origins with the surviving close op when demoting bundled comments', () => {
    const ops: PendingOp[] = [
      { action: 'close', number: 1 },
      { action: 'close-with-comment', number: 1, body: 'A' },
      { action: 'close-with-comment', number: 1, body: 'B' },
    ]
    const compressed = compressOpsWithOrigins(ops)
    expect(compressed.map(item => item.op)).toEqual([
      { action: 'add-comment', number: 1, body: 'A' },
      { action: 'close-with-comment', number: 1, body: 'B' },
    ])
    expect(compressed.map(item => item.origins)).toEqual([[1], [0, 2]])
  })
})
