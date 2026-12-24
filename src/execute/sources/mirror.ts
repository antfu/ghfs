import type { MirrorExtractionCandidate } from '../../core/mirror-extractions'
import type { PendingItemOp, PendingOp } from '../types'
import { readFile } from 'node:fs/promises'
import { join } from 'pathe'
import { parse } from 'yaml'
import { analyzeMirrorEdits } from '../../core/mirror-extractions'
import { createBaselineForTrackedItem } from '../../core/operation-baseline'
import { diagnostics, formatInline } from '../../logger'
import { loadSyncState } from '../../sync/state'
import { formatIssueNumber } from '../../utils/format'
import { pathExists } from '../../utils/fs'

export interface MirrorSourceEntry {
  op: PendingOp
  filePath: string
}

export interface MirrorSourceResult {
  ops: PendingOp[]
  entries: MirrorSourceEntry[]
  extractions: MirrorExtractionCandidate[]
  warnings: string[]
}

export async function loadMirrorSource(storageDir: string): Promise<MirrorSourceResult> {
  const syncState = await loadSyncState(storageDir)
  const ops: PendingOp[] = []
  const entries: MirrorSourceEntry[] = []
  const extractions: MirrorExtractionCandidate[] = []
  const warnings: string[] = []
  const repo = syncState.repo

  for (const tracked of Object.values(syncState.items)) {
    const markdownPath = join(storageDir, tracked.filePath)
    if (!await pathExists(markdownPath)) {
      warnings.push(formatInline(diagnostics.GHFS0160({
        issue: formatIssueNumber(tracked.number, { repo }),
        path: tracked.filePath,
      })))
      continue
    }

    const raw = await readFile(markdownPath, 'utf8')
    const frontmatter = parseFrontmatter(raw)
    if (!frontmatter) {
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
    const baseline = createBaselineForTrackedItem(tracked)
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
      updatedAt: trackedItem.updatedAt,
    }).map(op => op.baseline ? op : { ...op, baseline })
    ops.push(...itemOps)
    for (const op of itemOps)
      entries.push({ op, filePath: tracked.filePath })
  }

  return { ops, entries, extractions, warnings }
}

interface MirrorFields {
  title: string
  state: 'open' | 'closed'
  labels: string[]
  assignees: string[]
  milestone: string | null
}

interface MirrorCompareInput {
  number: number
  current: MirrorFields
  desired: MirrorFields
  updatedAt: string
}

function computeMirrorOps(input: MirrorCompareInput): PendingItemOp[] {
  const ops: PendingItemOp[] = []
  const ifUnchangedSince = input.updatedAt

  if (input.current.title !== input.desired.title) {
    ops.push({
      action: 'set-title',
      number: input.number,
      title: input.desired.title,
      ifUnchangedSince,
    })
  }

  if (input.current.state !== input.desired.state) {
    ops.push({
      action: input.desired.state === 'closed' ? 'close' : 'reopen',
      number: input.number,
      ifUnchangedSince,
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
        ifUnchangedSince,
      })
    }
    else if (additions.length > 0) {
      ops.push({
        action: 'add-labels',
        number: input.number,
        labels: additions,
        ifUnchangedSince,
      })
    }
    else if (deletions.length > 0) {
      ops.push({
        action: 'remove-labels',
        number: input.number,
        labels: deletions,
        ifUnchangedSince,
      })
    }
  }

  if (!sameStringSet(input.current.assignees, input.desired.assignees)) {
    if (input.desired.assignees.length > 0) {
      ops.push({
        action: 'set-assignees',
        number: input.number,
        assignees: input.desired.assignees,
        ifUnchangedSince,
      })
    }
    else if (input.current.assignees.length > 0) {
      ops.push({
        action: 'remove-assignees',
        number: input.number,
        assignees: input.current.assignees,
        ifUnchangedSince,
      })
    }
  }

  if (normalizeMilestone(input.current.milestone) !== normalizeMilestone(input.desired.milestone)) {
    if (input.desired.milestone) {
      ops.push({
        action: 'set-milestone',
        number: input.number,
        milestone: input.desired.milestone,
        ifUnchangedSince,
      })
    }
    else {
      ops.push({
        action: 'clear-milestone',
        number: input.number,
        ifUnchangedSince,
      })
    }
  }

  return ops
}

function parseFrontmatter(raw: string): MirrorFields | undefined {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match)
    return undefined

  let parsed: unknown
  try {
    parsed = parse(match[1])
  }
  catch {
    return undefined
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return undefined

  const data = parsed as Record<string, unknown>
  const title = typeof data.title === 'string' && data.title.trim().length > 0
    ? data.title
    : undefined
  const state = data.state === 'open' || data.state === 'closed'
    ? data.state
    : undefined

  if (!title || !state)
    return undefined

  const labels = normalizeStringArray(data.labels ?? data.tags)
  const assignees = normalizeStringArray(data.assignees)
  const milestone = normalizeMilestone(data.milestone)

  return {
    title,
    state,
    labels,
    assignees,
    milestone,
  }
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value))
    return []

  const unique = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string')
      continue
    const normalized = entry.trim()
    if (!normalized)
      continue
    unique.add(normalized)
  }

  return [...unique]
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length)
    return false

  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.every((value, index) => value === sortedRight[index])
}

function normalizeMilestone(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function diffStrings(source: string[], target: string[]): string[] {
  const targetSet = new Set(target)
  return source.filter(value => !targetSet.has(value))
}
