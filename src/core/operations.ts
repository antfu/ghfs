import type { OperationBaseline, PendingOp } from '../execute/types'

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
