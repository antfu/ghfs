import type { MirrorExtractionCandidate } from '../../core/mirror-extractions'
import type { SyncState } from '../../types/sync-state'
import type { MirrorFields } from '../../utils/mirror-fields'
import type { PendingItemOp, PendingOp } from '../types'
import { readFile } from 'node:fs/promises'
import { join } from 'pathe'
import { analyzeMirrorEdits } from '../../core/mirror-extractions'
import { diagnostics, formatInline } from '../../logger'
import { loadSyncState } from '../../sync/state'
import { formatIssueNumber } from '../../utils/format'
import { pathExists } from '../../utils/fs'
import { normalizeMilestone, parseMirrorFrontmatter, sameStringSet } from '../../utils/mirror-fields'

export interface MirrorSourceEntry {
  op: PendingOp
  filePath: string
}

export interface MirrorSourceResult {
  ops: PendingOp[]
  entries: MirrorSourceEntry[]
  extractions: MirrorExtractionCandidate[]
  warnings: string[]
  /** False when any tracked markdown file was missing or unreadable. */
  complete: boolean
}

export async function loadMirrorSource(storageDir: string, providedSyncState?: SyncState): Promise<MirrorSourceResult> {
  const syncState = providedSyncState ?? await loadSyncState(storageDir)
  const ops: PendingOp[] = []
  const entries: MirrorSourceEntry[] = []
  const extractions: MirrorExtractionCandidate[] = []
  const warnings: string[] = []
  let complete = true
  const repo = syncState.repo

  for (const tracked of Object.values(syncState.items)) {
    const markdownPath = join(storageDir, tracked.filePath)
    if (!await pathExists(markdownPath)) {
      complete = false
      warnings.push(formatInline(diagnostics.GHFS0160({
        issue: formatIssueNumber(tracked.number, { repo }),
        path: tracked.filePath,
      })))
      continue
    }

    const raw = await readFile(markdownPath, 'utf8')
    const frontmatter = parseMirrorFrontmatter(raw)
    if (!frontmatter) {
      complete = false
      warnings.push(formatInline(diagnostics.GHFS0161({
        issue: formatIssueNumber(tracked.number, { repo }),
      })))
      continue
    }

    if (tracked.mirrorBaseline) {
      const analysis = analyzeMirrorEdits({
        number: tracked.number,
        markdown: raw,
        baseline: tracked.mirrorBaseline,
      })
      extractions.push(...analysis.candidates)
      warnings.push(...analysis.warnings)
    }

    const trackedItem = tracked.data.item
    const itemOps = computeMirrorOps({
      number: tracked.number,
      current: {
        title: trackedItem.title,
        state: trackedItem.state,
        labels: trackedItem.labels,
        assignees: trackedItem.assignees,
        milestone: trackedItem.milestone,
      },
      desired: frontmatter,
    })
    ops.push(...itemOps)
    for (const op of itemOps)
      entries.push({ op, filePath: tracked.filePath })
  }

  return { ops, entries, extractions, warnings, complete }
}

interface MirrorCompareInput {
  number: number
  current: MirrorFields
  desired: MirrorFields
}

function computeMirrorOps(input: MirrorCompareInput): PendingItemOp[] {
  const ops: PendingItemOp[] = []

  if (input.current.title !== input.desired.title) {
    ops.push({
      action: 'set-title',
      number: input.number,
      title: input.desired.title,
    })
  }

  if (input.current.state !== input.desired.state) {
    ops.push({
      action: input.desired.state === 'closed' ? 'close' : 'reopen',
      number: input.number,
    })
  }

  if (!sameStringSet(input.current.labels, input.desired.labels)) {
    const additions = diffStrings(input.desired.labels, input.current.labels)
    const deletions = diffStrings(input.current.labels, input.desired.labels)

    if (additions.length > 0 && deletions.length > 0) {
      ops.push({
        action: 'set-labels',
        number: input.number,
        labels: input.desired.labels,
      })
    }
    else if (additions.length > 0) {
      ops.push({
        action: 'add-labels',
        number: input.number,
        labels: additions,
      })
    }
    else if (deletions.length > 0) {
      ops.push({
        action: 'remove-labels',
        number: input.number,
        labels: deletions,
      })
    }
  }

  if (!sameStringSet(input.current.assignees, input.desired.assignees)) {
    if (input.desired.assignees.length > 0) {
      ops.push({
        action: 'set-assignees',
        number: input.number,
        assignees: input.desired.assignees,
      })
    }
    else if (input.current.assignees.length > 0) {
      ops.push({
        action: 'remove-assignees',
        number: input.number,
        assignees: input.current.assignees,
      })
    }
  }

  if (normalizeMilestone(input.current.milestone) !== normalizeMilestone(input.desired.milestone)) {
    if (input.desired.milestone) {
      ops.push({
        action: 'set-milestone',
        number: input.number,
        milestone: input.desired.milestone,
      })
    }
    else {
      ops.push({
        action: 'clear-milestone',
        number: input.number,
      })
    }
  }

  return ops
}

function diffStrings(source: string[], target: string[]): string[] {
  const targetSet = new Set(target)
  return source.filter(value => !targetSet.has(value))
}
