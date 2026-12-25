import type { PendingOp } from '../execute/types'
import type { CurrentItemState, OperationEvaluation } from './operation-evaluate'
import type { OperationSnapshot } from './queue-state'
import { describe, expect, it } from 'vitest'
import {
  compareSnapshotToCurrent,
  evaluateOperation,
  evaluateRepoLabelOperation,
} from './operation-evaluate'

function snapshot(overrides: Partial<OperationSnapshot> = {}): OperationSnapshot {
  return {
    capturedAt: '2026-01-01T00:00:00.000Z',
    item: {
      title: 'Old title',
      state: 'open',
      labels: ['bug'],
      assignees: [],
      milestone: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      isDraft: false,
      merged: false,
    },
    ...overrides,
  }
}

function target(overrides: Partial<CurrentItemState> = {}): CurrentItemState {
  return {
    number: 1,
    kind: 'issue',
    title: 'Old title',
    state: 'open',
    labels: ['bug'],
    assignees: [],
    milestone: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function evalOp(op: PendingOp, snapshotInput: OperationSnapshot | undefined, targetInput: CurrentItemState | undefined, extras = {}) {
  return evaluateOperation({ op, snapshot: snapshotInput, target: targetInput, extras })
}

describe('evaluateOperation', () => {
  it('is ready when nothing drifted and no precondition fails', () => {
    expect(evalOp({ action: 'close', number: 1 }, snapshot(), target()).status).toBe('ready')
    expect(evalOp({ action: 'set-title', number: 1, title: 'New' }, snapshot(), target()).status).toBe('ready')
  })

  it('reports satisfied when the remote already reached the desired state', () => {
    expect(evalOp({ action: 'close', number: 1 }, snapshot(), target({ state: 'closed' }))).toMatchObject({ status: 'satisfied' })
    expect(evalOp({ action: 'set-title', number: 1, title: 'New' }, snapshot(), target({ title: 'New' })).status).toBe('satisfied')
    expect(evalOp({ action: 'remove-labels', number: 1, labels: ['bug'] }, snapshot(), target({ labels: [] })).status).toBe('satisfied')
    expect(evalOp({ action: 'add-labels', number: 1, labels: ['ui'] }, snapshot(), target({ labels: ['bug', 'ui'] })).status).toBe('satisfied')
    expect(evalOp({ action: 'clear-milestone', number: 1 }, snapshot(), target({ milestone: null })).status).toBe('satisfied')
  })

  it('does not treat a satisfied op as soft drift even when the snapshot is older', () => {
    // a -> b and remote is already b
    const result = evalOp({ action: 'set-title', number: 1, title: 'New' }, snapshot(), target({ title: 'New', updatedAt: '2026-02-01T00:00:00.000Z' }))
    expect(result.status).toBe('satisfied')
    const closeResult = evalOp({ action: 'close', number: 1 }, snapshot(), target({ state: 'closed' }))
    expect(closeResult.status).toBe('satisfied')
  })

  it('reports soft drift with A -> B and C for the touched field', () => {
    const result = evalOp(
      { action: 'add-labels', number: 1, labels: ['ui'] },
      snapshot(),
      target({ labels: ['bug', 'p1'] }),
    )
    expect(result.status).toBe('needs-confirmation')
    expect(result.changes).toEqual(['#1.labels'])
    expect(result.message).toContain('labels: [bug] → [bug, ui] (remote: [bug, p1])')
  })

  it('also prompts when a different field changed', () => {
    const result = evalOp(
      { action: 'set-title', number: 1, title: 'New' },
      snapshot(),
      target({ labels: ['bug', 'p1'] }),
    )
    expect(result.status).toBe('needs-confirmation')
    expect(result.changes).toEqual(['#1.labels'])
    expect(result.message).toContain('(not changed by this op)')
  })

  it('treats updated_at differences as drift only when no field changed', () => {
    const result = evalOp(
      { action: 'close', number: 1 },
      snapshot(),
      target({ updatedAt: '2026-01-05T00:00:00.000Z' }),
    )
    expect(result.status).toBe('needs-confirmation')
    expect(result.changes).toEqual(['#1.updated_at'])
  })

  it('reports drift on referenced items (state / merged / draft)', () => {
    const snap = snapshot({
      references: [
        { number: 2, state: 'open', merged: false },
        { number: 3, state: 'open' },
      ],
    })
    const references = new Map<number, CurrentItemState>([
      [2, target({ number: 2, state: 'closed' })],
      [3, target({ number: 3, state: 'open', updatedAt: '2026-09-09T00:00:00.000Z' })],
    ])
    const result = evaluateOperation({
      op: { action: 'add-comment', number: 1, body: 'see #2' },
      snapshot: snap,
      target: target(),
      references,
    })
    expect(result.status).toBe('needs-confirmation')
    expect(result.changes).toEqual(['#2.state'])
    expect(result.message).toContain('#2 state: open → closed')
  })

  it('ignores non-key changes on referenced items', () => {
    const snap = snapshot({ references: [{ number: 2, state: 'open' }] })
    const references = new Map<number, CurrentItemState>([[2, target({ number: 2, state: 'open', title: 'Renamed' })]])
    const result = evaluateOperation({
      op: { action: 'add-comment', number: 1, body: 'see #2' },
      snapshot: snap,
      target: target(),
      references,
    })
    expect(result.status).toBe('ready')
  })

  it('classifies PR-only actions on issues as hard failures', () => {
    const result = evalOp({ action: 'request-reviewers', number: 1, reviewers: ['alice'] }, snapshot(), target({ kind: 'issue' }))
    expect(result.status).toBe('hard-failure')
    expect(result.message).toContain('can only be applied to a pull request')
  })

  it('classifies merges of closed or draft PRs as hard failures but merged PRs as satisfied', () => {
    const base = target({ kind: 'pull', state: 'open', isDraft: false, merged: false })
    expect(evalOp({ action: 'merge', number: 1 }, snapshot(), { ...base, state: 'closed' }).status).toBe('hard-failure')
    expect(evalOp({ action: 'merge', number: 1 }, snapshot(), { ...base, isDraft: true }).status).toBe('hard-failure')
    expect(evalOp({ action: 'merge', number: 1 }, snapshot(), { ...base, state: 'closed', merged: true }).status).toBe('satisfied')
  })

  it('classifies a missing review thread as a hard failure', () => {
    const result = evalOp({ action: 'reply-review-comment', number: 7, commentId: 123, body: 'hi' }, snapshot(), target({ number: 7, kind: 'pull' }), { commentExists: false })
    expect(result.status).toBe('hard-failure')
    expect(result.message).toContain('review comment 123 no longer exists')
  })

  it('treats untracked items as untracked when there is no snapshot', () => {
    expect(evalOp({ action: 'close', number: 1 }, undefined, target()).status).toBe('untracked')
    expect(evalOp({ action: 'close', number: 1 }, { capturedAt: 'x', unavailable: 'untracked' }, target()).status).toBe('untracked')
  })

  it('lets close-with-comment proceed on an already closed item without flagging the state drift', () => {
    const result = evalOp(
      { action: 'close-with-comment', number: 1, body: 'done' },
      snapshot(),
      target({ state: 'closed' }),
    )
    expect(result.status).toBe('ready')
  })

  it('still reports other drift for close-with-comment', () => {
    const result = evalOp(
      { action: 'close-with-comment', number: 1, body: 'done' },
      snapshot(),
      target({ state: 'closed', labels: ['bug', 'p1'] }),
    )
    expect(result.status).toBe('needs-confirmation')
    expect(result.changes).toEqual(['#1.labels'])
  })

  it('is ready when target item equals the snapshot exactly', () => {
    expect(compareSnapshotToCurrent({ action: 'close', number: 1 }, snapshot(), target())).toEqual({ changes: [], messages: [] })
  })

  it('compares label, assignee, and reviewer names case-insensitively', () => {
    expect(compareSnapshotToCurrent(
      { action: 'add-labels', number: 1, labels: ['ui'] },
      snapshot({ item: { ...snapshot().item, labels: ['Bug'] } }),
      target({ labels: ['bug'] }),
    ).changes).toEqual([])
    expect(evalOp({ action: 'add-labels', number: 1, labels: ['BUG'] }, snapshot(), target({ labels: ['bug'] })).status).toBe('satisfied')
    expect(evalOp({ action: 'set-assignees', number: 1, assignees: ['Alice'] }, snapshot(), target({ assignees: ['alice'] })).status).toBe('satisfied')
    const pull = target({ kind: 'pull', requestedReviewers: ['Alice'] })
    expect(evalOp({ action: 'request-reviewers', number: 1, reviewers: ['alice'] }, snapshot(), pull).status).toBe('satisfied')
    expect(evalOp({ action: 'remove-reviewers', number: 1, reviewers: ['alice'] }, snapshot(), target({ kind: 'pull', requestedReviewers: [] })).status).toBe('satisfied')
  })

  it('evaluates lock/unlock, drafts, body, merge queue, and reactions', () => {
    expect(evalOp({ action: 'lock', number: 1 }, snapshot(), target({ locked: true })).status).toBe('satisfied')
    expect(evalOp({ action: 'unlock', number: 1 }, snapshot(), target({ locked: false })).status).toBe('satisfied')
    expect(evalOp({ action: 'convert-to-draft', number: 1 }, snapshot(), target({ kind: 'pull', isDraft: true })).status).toBe('satisfied')
    expect(evalOp({ action: 'mark-ready-for-review', number: 1 }, snapshot(), target({ kind: 'pull', isDraft: false })).status).toBe('satisfied')
    expect(evalOp({ action: 'set-body', number: 1, body: 'Same' }, snapshot(), target({ body: 'Same' })).status).toBe('satisfied')
    expect(evalOp({ action: 'enqueue-merge', number: 1 }, snapshot(), target({ kind: 'pull', merged: true })).status).toBe('satisfied')
    expect(evalOp({ action: 'enqueue-merge', number: 1 }, snapshot(), target({ kind: 'pull' }), { repoMergeQueueEnabled: false }).status).toBe('hard-failure')
    expect(evalOp({ action: 'enqueue-merge', number: 1 }, snapshot(), target({ kind: 'pull', state: 'closed' })).status).toBe('hard-failure')
    expect(evalOp({ action: 'add-reaction', number: 1, reaction: 'heart' }, snapshot(), target(), { reactionTargetExists: true, viewerReactions: ['heart'] }).status).toBe('satisfied')
    expect(evalOp({ action: 'remove-reaction', number: 1, reaction: 'heart' }, snapshot(), target(), { reactionTargetExists: true, viewerReactions: [] }).status).toBe('satisfied')
    expect(evalOp({ action: 'add-reaction', number: 1, reaction: 'heart' }, snapshot(), target(), { reactionTargetExists: false }).status).toBe('hard-failure')
  })

  it('fails reviewer changes on closed pull requests', () => {
    const closed = target({ kind: 'pull', state: 'closed', requestedReviewers: [] })
    expect(evalOp({ action: 'request-reviewers', number: 1, reviewers: ['alice'] }, snapshot(), closed).status).toBe('hard-failure')
    const closedWithReviewer = target({ kind: 'pull', state: 'closed', requestedReviewers: ['alice'] })
    expect(evalOp({ action: 'remove-reviewers', number: 1, reviewers: ['alice'] }, snapshot(), closedWithReviewer).status).toBe('hard-failure')
  })

  it('fails draft transitions on closed pull requests unless already satisfied', () => {
    const closedDraft = target({ kind: 'pull', state: 'closed', isDraft: true })
    expect(evalOp({ action: 'convert-to-draft', number: 1 }, snapshot(), closedDraft).status).toBe('satisfied')
    const markedReady = evalOp({ action: 'mark-ready-for-review', number: 1 }, snapshot(), closedDraft)
    expect(markedReady.status).toBe('hard-failure')
    expect(markedReady.message).toContain('closed')

    const closedReady = target({ kind: 'pull', state: 'closed', isDraft: false })
    expect(evalOp({ action: 'mark-ready-for-review', number: 1 }, snapshot(), closedReady).status).toBe('satisfied')
    const converted = evalOp({ action: 'convert-to-draft', number: 1 }, snapshot(), closedReady)
    expect(converted.status).toBe('hard-failure')
    expect(converted.message).toContain('closed')
  })
})

describe('evaluateRepoLabelOperation', () => {
  const labels = [{ name: 'bug', color: 'd73a4a', description: 'Broken' }]

  it('handles create-label ready / satisfied / hard', () => {
    expect(evaluateRepoLabelOperation({ action: 'create-label', name: 'docs', color: 'ffffff' }, labels).status).toBe('ready')
    expect(evaluateRepoLabelOperation({ action: 'create-label', name: 'bug', color: 'd73a4a', description: 'Broken' }, labels).status).toBe('satisfied')
    expect(evaluateRepoLabelOperation({ action: 'create-label', name: 'bug', color: '000000' }, labels).status).toBe('hard-failure')
  })

  it('handles update-label and delete-label', () => {
    expect(evaluateRepoLabelOperation({ action: 'update-label', name: 'missing', color: '000000' }, labels).status).toBe('hard-failure')
    expect(evaluateRepoLabelOperation({ action: 'update-label', name: 'bug', color: 'd73a4a', description: 'Broken' }, labels).status).toBe('satisfied')
    expect(evaluateRepoLabelOperation({ action: 'update-label', name: 'bug', newName: 'defect' }, labels).status).toBe('ready')
    expect(evaluateRepoLabelOperation({ action: 'delete-label', name: 'missing' }, labels).status).toBe('satisfied')
    expect(evaluateRepoLabelOperation({ action: 'delete-label', name: 'bug' }, labels).status).toBe('ready')
  })

  it('defers evaluation when repo labels could not be loaded', () => {
    const result: OperationEvaluation = evaluateRepoLabelOperation({ action: 'update-label', name: 'x', color: '000000' }, undefined)
    expect(result.status).toBe('ready')
  })
})
