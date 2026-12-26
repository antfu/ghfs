import type { OperationBaseline, PendingOp } from '../execute/types'
import { isRepoLabelOp } from '../execute/types'

export type OperationSource = 'execute.yml' | 'execute.md' | 'mirror'

export interface OperationLocation {
  source: OperationSource
  index: number
  filePath?: string
}

export interface SourcedOperation {
  op: PendingOp
  primary: OperationLocation
  locations: OperationLocation[]
}

export interface LocatedOperation {
  op: PendingOp
  location: OperationLocation
}

const SIGNATURE_OMIT = new Set(['ifUnchangedSince', 'origin', 'baseline'])

export function operationSignature(op: PendingOp): string {
  return stableStringify(stripMetadata(op))
}

export function mergeSourcedOperations(input: LocatedOperation[]): SourcedOperation[] {
  const merged: SourcedOperation[] = []
  const bySignature = new Map<string, SourcedOperation>()

  for (const item of input) {
    const signature = operationSignature(item.op)
    const existing = bySignature.get(signature)
    if (existing) {
      existing.locations.push(item.location)
      existing.op = mergeOperationMetadata(existing.op, item.op)
      continue
    }
    const entry: SourcedOperation = {
      op: item.op,
      primary: item.location,
      locations: [item.location],
    }
    bySignature.set(signature, entry)
    merged.push(entry)
  }

  return merged
}

export function mergeOperationMetadata(current: PendingOp, incoming: PendingOp): PendingOp {
  const currentGuard = 'ifUnchangedSince' in current ? current.ifUnchangedSince : undefined
  const incomingGuard = 'ifUnchangedSince' in incoming ? incoming.ifUnchangedSince : undefined
  const ifUnchangedSince = earliestTimestamp(currentGuard, incomingGuard)
  const currentBaseline = 'baseline' in current ? current.baseline : undefined
  const incomingBaseline = 'baseline' in incoming ? incoming.baseline : undefined
  const baseline = earliestBaseline(currentBaseline, incomingBaseline)
  if (ifUnchangedSince === currentGuard && baseline === currentBaseline)
    return current
  return {
    ...current,
    ...(ifUnchangedSince !== undefined ? { ifUnchangedSince } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
  } as PendingOp
}

function earliestBaseline(a?: OperationBaseline, b?: OperationBaseline): OperationBaseline | undefined {
  if (!a)
    return b
  if (!b)
    return a
  const at = Date.parse(a.capturedAt)
  const bt = Date.parse(b.capturedAt)
  if (Number.isNaN(at))
    return b
  if (Number.isNaN(bt))
    return a
  return bt < at ? b : a
}

export function earliestTimestamp(a?: string, b?: string): string | undefined {
  if (!a)
    return b
  if (!b)
    return a
  const at = Date.parse(a)
  const bt = Date.parse(b)
  if (Number.isNaN(at))
    return b
  if (Number.isNaN(bt))
    return a
  return bt < at ? b : a
}

function stripMetadata(op: PendingOp): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(op)) {
    if (SIGNATURE_OMIT.has(key) || value === undefined)
      continue
    out[key] = value
  }
  return out
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function fieldTarget(op: PendingOp): { key: string, value: string } | undefined {
  if (isRepoLabelOp(op))
    return { key: `repo-label:${op.name}`, value: operationSignature(op) }
  const prefix = `#${op.number}`
  switch (op.action) {
    case 'set-title':
      return { key: `${prefix}:title`, value: op.title }
    case 'set-body':
      return { key: `${prefix}:body`, value: op.body }
    case 'close':
    case 'close-with-comment':
      return { key: `${prefix}:state`, value: 'closed' }
    case 'reopen':
      return { key: `${prefix}:state`, value: 'open' }
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      return { key: `${prefix}:labels`, value: operationSignature(op) }
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      return { key: `${prefix}:assignees`, value: operationSignature(op) }
    case 'set-milestone':
      return { key: `${prefix}:milestone`, value: String(op.milestone) }
    case 'clear-milestone':
      return { key: `${prefix}:milestone`, value: '' }
    case 'mark-ready-for-review':
      return { key: `${prefix}:draft`, value: 'ready' }
    case 'convert-to-draft':
      return { key: `${prefix}:draft`, value: 'draft' }
    case 'lock':
      return { key: `${prefix}:lock`, value: 'locked' }
    case 'unlock':
      return { key: `${prefix}:lock`, value: 'unlocked' }
    default:
      return undefined
  }
}

export function findSourceConflicts(ops: SourcedOperation[]): Map<number, string> {
  const groups = new Map<string, Array<{ index: number, sources: Set<string>, value: string }>>()
  for (const [index, entry] of ops.entries()) {
    const field = fieldTarget(entry.op)
    if (!field)
      continue
    const sources = new Set(entry.locations.map(loc => loc.source))
    const group = groups.get(field.key) ?? []
    group.push({ index, sources, value: field.value })
    groups.set(field.key, group)
  }

  const conflicts = new Map<number, string>()
  for (const [fieldKey, entries] of groups) {
    const sourceValues = new Map<string, Set<string>>()
    for (const entry of entries) {
      for (const source of entry.sources) {
        const values = sourceValues.get(source) ?? new Set<string>()
        values.add(entry.value)
        sourceValues.set(source, values)
      }
    }
    if (sourceValues.size < 2)
      continue
    const sets = [...sourceValues.values()]
    const same = sets.every(set => set.size === sets[0].size && [...sets[0]].every(value => set.has(value)))
    if (same)
      continue
    const summary = [...sourceValues.entries()].map(([source, values]) => `${source}=${[...values].join('|')}`).join(', ')
    const message = `Source conflict for ${fieldKey} (${summary}); resolve the conflicting edits before executing`
    for (const entry of entries)
      conflicts.set(entry.index, message)
  }
  return conflicts
}
