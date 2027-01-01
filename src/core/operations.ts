import type { PendingOp } from '../execute/types'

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

const SIGNATURE_OMIT = new Set(['origin', 'baseline', 'ifUnchangedSince'])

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
