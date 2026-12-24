import type { IssueState } from '../types'
import { parse } from 'yaml'

export interface MirrorFields {
  title: string
  state: IssueState
  labels: string[]
  assignees: string[]
  milestone: string | null
}

export const MIRROR_FIELD_KEYS: Array<keyof MirrorFields> = [
  'title',
  'state',
  'labels',
  'assignees',
  'milestone',
]

function parseFrontmatterRecord(raw: string): Record<string, unknown> | undefined {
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

  return parsed as Record<string, unknown>
}

export function parseMirrorFrontmatter(raw: string): MirrorFields | undefined {
  const data = parseFrontmatterRecord(raw)
  if (!data)
    return undefined

  const title = typeof data.title === 'string' && data.title.trim().length > 0
    ? data.title
    : undefined
  const state = data.state === 'open' || data.state === 'closed'
    ? data.state
    : undefined

  if (!title || !state)
    return undefined

  return {
    title,
    state,
    labels: normalizeStringArray(data.labels ?? data.tags),
    assignees: normalizeStringArray(data.assignees),
    milestone: normalizeMilestone(data.milestone),
  }
}

export function readMirrorMarkdownTimestamp(raw: string): string | undefined {
  const data = parseFrontmatterRecord(raw)
  return typeof data?.last_synced_at === 'string' ? data.last_synced_at : undefined
}

export function mirrorFieldsFromItem(item: {
  title: string
  state: IssueState
  labels: string[]
  assignees: string[]
  milestone: string | null
}): MirrorFields {
  return {
    title: item.title,
    state: item.state,
    labels: normalizeStringArray(item.labels),
    assignees: normalizeStringArray(item.assignees),
    milestone: normalizeMilestone(item.milestone),
  }
}

export function mirrorFieldEquals(field: keyof MirrorFields, left: MirrorFields, right: MirrorFields): boolean {
  switch (field) {
    case 'title':
      return left.title === right.title
    case 'state':
      return left.state === right.state
    case 'labels':
      return sameStringSet(left.labels, right.labels)
    case 'assignees':
      return sameStringSet(left.assignees, right.assignees)
    case 'milestone':
      return normalizeMilestone(left.milestone) === normalizeMilestone(right.milestone)
  }
}

export function mergeMirrorFields(base: MirrorFields, local: MirrorFields, remote: MirrorFields): MirrorFields {
  const merged: MirrorFields = { ...remote }
  for (const field of MIRROR_FIELD_KEYS) {
    if (mirrorFieldEquals(field, local, base))
      continue
    if (!mirrorFieldEquals(field, remote, base) && mirrorFieldEquals(field, local, remote))
      continue
    assignMirrorField(merged, local, field)
  }
  return merged
}

function assignMirrorField(target: MirrorFields, source: MirrorFields, field: keyof MirrorFields): void {
  switch (field) {
    case 'title':
      target.title = source.title
      break
    case 'state':
      target.state = source.state
      break
    case 'labels':
      target.labels = source.labels
      break
    case 'assignees':
      target.assignees = source.assignees
      break
    case 'milestone':
      target.milestone = source.milestone
      break
  }
}

export function normalizeStringArray(value: unknown): string[] {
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

export function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length)
    return false

  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.every((value, index) => value === sortedRight[index])
}

export function normalizeMilestone(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}
