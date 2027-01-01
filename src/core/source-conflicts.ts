import type { PendingOp } from '../execute/types'
import type { OperationLocation, OperationSource, SourcedOperation } from './operations'
import { hash } from 'ohash'
import { compressOps } from '../execute/compress'
import { isRepoLabelOp } from '../execute/types'

export type SourceConflictChoice
  = | { type: 'source', source: OperationSource }
    | { type: 'discard-all' }
    | { type: 'keep' }

export interface SourceConflictAlternative {
  source: OperationSource
  /** Human-readable summary of what this source wants. */
  value: string
  /** File locations (only this source) that would be removed if this source loses. */
  locations: OperationLocation[]
}

export interface SourceConflictGroup {
  id: string
  key: string
  field: string
  message: string
  alternatives: SourceConflictAlternative[]
  entryIndexes: number[]
}

export interface DetectedSourceConflictAlternative extends SourceConflictAlternative {
  claims: OperationClaim[]
  items: Array<{ entryIndex: number, op: PendingOp, locations: OperationLocation[] }>
}

export interface DetectedSourceConflictGroup extends Omit<SourceConflictGroup, 'alternatives'> {
  alternatives: DetectedSourceConflictAlternative[]
}

export interface SourceConflictMatch {
  groupId: string
  message: string
}

export interface SourceConflictDetection {
  groups: DetectedSourceConflictGroup[]
  byEntry: Map<number, SourceConflictMatch>
}

export interface ConflictRemoval {
  location: OperationLocation
  op: PendingOp
}

export interface RepoLabelProps {
  newName?: string
  color?: string
  description?: string | null
}

export type OperationClaim
  = | { kind: 'scalar', key: string, field: string, value: string, display: string }
    | { kind: 'collection', key: string, field: string, mode: 'set' | 'add' | 'remove', members: string[], display: string }
    | {
      kind: 'repo-label'
      key: string
      field: string
      action: 'create' | 'update' | 'delete'
      name: string
      names: string[]
      renameTarget?: string
      props: RepoLabelProps
      display: string
    }

function normalizeName(value: string): string {
  return value.trim().toLowerCase()
}

function normalizeMembers(values: string[]): string[] {
  return [...new Set(values.map(value => normalizeName(value)).filter(Boolean))].sort()
}

function truncate(value: string, max = 60): string {
  if (value.length <= max)
    return value
  return `${value.slice(0, max - 1)}…`
}

function formatMembers(members: string[]): string {
  return `[${members.join(', ')}]`
}

function deriveCollectionClaims(
  key: string,
  field: string,
  mode: 'set' | 'add' | 'remove',
  values: string[],
): OperationClaim[] {
  const members = normalizeMembers(values)
  if (members.length === 0 && mode !== 'set')
    return []
  return [{
    kind: 'collection',
    key,
    field,
    mode,
    members,
    display: `${field} ${mode === 'set' ? '=' : mode} ${formatMembers(members)}`,
  }]
}

function repoLabelClaim(
  key: string,
  action: 'create' | 'update' | 'delete',
  name: string,
  names: string[],
  props: RepoLabelProps,
  renameTarget: string | undefined,
  display: string,
): OperationClaim {
  return {
    kind: 'repo-label',
    key,
    field: key,
    action,
    name,
    names,
    renameTarget,
    props,
    display,
  }
}

export function deriveClaims(op: PendingOp): OperationClaim[] {
  if (isRepoLabelOp(op)) {
    const name = normalizeName(op.name)
    if (op.action === 'create-label') {
      const props: RepoLabelProps = {
        color: op.color.toLowerCase(),
        description: op.description ?? null,
      }
      const display = `create-label ${name} (color=${props.color}${props.description !== null ? `, description=${JSON.stringify(props.description)}` : ''})`
      return [repoLabelClaim(`repo-label:${name}`, 'create', name, [name], props, undefined, display)]
    }
    if (op.action === 'delete-label') {
      return [repoLabelClaim(`repo-label:${name}`, 'delete', name, [name], {}, undefined, `delete-label ${name}`)]
    }
    const props: RepoLabelProps = {}
    if (op.newName !== undefined)
      props.newName = normalizeName(op.newName)
    if (op.color !== undefined)
      props.color = op.color.toLowerCase()
    if (op.description !== undefined)
      props.description = op.description
    const renameTarget = props.newName
    const names = renameTarget && renameTarget !== name ? [name, renameTarget] : [name]
    const parts: string[] = []
    if (op.newName !== undefined)
      parts.push(`newName=${normalizeName(op.newName)}`)
    if (props.color !== undefined)
      parts.push(`color=${props.color}`)
    if (op.description !== undefined)
      parts.push(`description=${op.description === null ? 'none' : JSON.stringify(op.description)}`)
    const display = `update-label ${name}${parts.length ? ` (${parts.join(', ')})` : ''}`
    return names.map(keyName => repoLabelClaim(`repo-label:${keyName}`, 'update', name, names, props, renameTarget, display))
  }

  const prefix = `#${op.number}`
  switch (op.action) {
    case 'set-title':
      return [{
        kind: 'scalar',
        key: `${prefix}:title`,
        field: 'title',
        value: op.title,
        display: `title=${JSON.stringify(truncate(op.title))}`,
      }]
    case 'set-body':
      return [{
        kind: 'scalar',
        key: `${prefix}:body`,
        field: 'body',
        value: op.body,
        display: `body=${JSON.stringify(truncate(op.body))}`,
      }]
    case 'close':
    case 'close-with-comment':
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: 'state:closed',
        display: 'state=closed',
      }]
    case 'reopen':
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: 'state:open',
        display: 'state=open',
      }]
    case 'convert-to-draft':
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: 'draft:draft',
        display: 'draft=draft',
      }]
    case 'mark-ready-for-review':
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: 'draft:ready',
        display: 'draft=ready',
      }]
    case 'merge': {
      const method = op.method ?? 'squash'
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: `merge:${method}`,
        display: `merge(${method})`,
      }]
    }
    case 'enqueue-merge':
      return [{
        kind: 'scalar',
        key: `${prefix}:lifecycle`,
        field: 'lifecycle',
        value: 'merge:enqueue',
        display: 'merge=enqueue',
      }]
    case 'set-milestone':
      return [{
        kind: 'scalar',
        key: `${prefix}:milestone`,
        field: 'milestone',
        value: `set:${String(op.milestone)}`,
        display: `milestone=${String(op.milestone)}`,
      }]
    case 'clear-milestone':
      return [{
        kind: 'scalar',
        key: `${prefix}:milestone`,
        field: 'milestone',
        value: 'clear',
        display: 'milestone=none',
      }]
    case 'lock':
      return [{
        kind: 'scalar',
        key: `${prefix}:lock`,
        field: 'lock',
        value: 'locked',
        display: 'locked',
      }]
    case 'unlock':
      return [{
        kind: 'scalar',
        key: `${prefix}:lock`,
        field: 'lock',
        value: 'unlocked',
        display: 'unlocked',
      }]
    case 'approve':
    case 'request-changes':
      return [{
        kind: 'scalar',
        key: `${prefix}:review-verdict`,
        field: 'review',
        value: `${op.action}:${op.body ?? ''}`,
        display: `${op.action}${op.body ? ` body=${JSON.stringify(truncate(op.body))}` : ''}`,
      }]
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      return deriveCollectionClaims(
        `${prefix}:labels`,
        'labels',
        op.action === 'add-labels' ? 'add' : op.action === 'remove-labels' ? 'remove' : 'set',
        op.labels,
      )
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      return deriveCollectionClaims(
        `${prefix}:assignees`,
        'assignees',
        op.action === 'add-assignees' ? 'add' : op.action === 'remove-assignees' ? 'remove' : 'set',
        op.assignees,
      )
    case 'request-reviewers':
    case 'remove-reviewers':
      return deriveCollectionClaims(
        `${prefix}:reviewers`,
        'reviewers',
        op.action === 'request-reviewers' ? 'add' : 'remove',
        op.reviewers,
      )
    case 'add-reaction':
    case 'remove-reaction': {
      const target = op.target
      const suffix = !target || target.kind === 'item'
        ? 'item'
        : target.kind === 'comment'
          ? `comment:${target.commentId}`
          : `review:${target.reviewId}`
      return deriveCollectionClaims(
        `${prefix}:reaction:${suffix}`,
        `reaction[${suffix}]`,
        op.action === 'add-reaction' ? 'add' : 'remove',
        [op.reaction],
      )
    }
    default:
      return []
  }
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every(value => b.includes(value))
}

function collectionsCompatible(
  a: Extract<OperationClaim, { kind: 'collection' }>,
  b: Extract<OperationClaim, { kind: 'collection' }>,
): boolean {
  if (a.mode === b.mode) {
    if (a.mode === 'set')
      return sameMembers(a.members, b.members)
    return true
  }
  if (a.mode === 'set' || b.mode === 'set') {
    const setClaim = a.mode === 'set' ? a : b
    const other = a.mode === 'set' ? b : a
    if (other.mode === 'add')
      return other.members.every(member => setClaim.members.includes(member))
    return other.members.every(member => !setClaim.members.includes(member))
  }
  // add vs remove
  return !a.members.some(member => b.members.includes(member))
}

function repoLabelsEqual(
  a: Extract<OperationClaim, { kind: 'repo-label' }>,
  b: Extract<OperationClaim, { kind: 'repo-label' }>,
): boolean {
  if (a.action !== b.action || a.name !== b.name)
    return false
  if (a.renameTarget !== b.renameTarget)
    return false
  const keys = new Set([...Object.keys(a.props), ...Object.keys(b.props)]) as Set<keyof RepoLabelProps>
  for (const key of keys) {
    if (a.props[key] !== b.props[key])
      return false
  }
  return true
}

function repoLabelsCompatible(
  a: Extract<OperationClaim, { kind: 'repo-label' }>,
  b: Extract<OperationClaim, { kind: 'repo-label' }>,
): boolean {
  const touchesSame = a.names.some(name => b.names.includes(name))
  if (!touchesSame)
    return true
  if (repoLabelsEqual(a, b))
    return true
  if (a.action === 'update' && b.action === 'update') {
    if (a.renameTarget !== b.renameTarget)
      return false
    if (a.props.color !== undefined && b.props.color !== undefined && a.props.color !== b.props.color)
      return false
    if (a.props.description !== undefined && b.props.description !== undefined && a.props.description !== b.props.description)
      return false
    return true
  }
  return false
}

export function claimsIncompatible(a: OperationClaim, b: OperationClaim): boolean {
  if (a.kind !== b.kind)
    return false
  if (a.kind === 'scalar' && b.kind === 'scalar') {
    if (a.key !== b.key)
      return false
    return a.value !== b.value
  }
  if (a.kind === 'collection' && b.kind === 'collection') {
    if (a.key !== b.key)
      return false
    return !collectionsCompatible(a, b)
  }
  if (a.kind === 'repo-label' && b.kind === 'repo-label')
    return !repoLabelsCompatible(a, b)
  return false
}

function claimSetsIncompatible(a: OperationClaim[], b: OperationClaim[]): boolean {
  return a.some(left => b.some(right => claimsIncompatible(left, right)))
}

interface PerSourceEntry {
  index: number
  op: PendingOp
  entryIndex: number
}

export function detectSourceConflicts(ops: SourcedOperation[]): SourceConflictDetection {
  const perSource = new Map<OperationSource, PerSourceEntry[]>()
  const rawKeys = new Map<string, Map<OperationSource, Set<number>>>()

  for (const [entryIndex, entry] of ops.entries()) {
    const keys = [...new Set(deriveClaims(entry.op).map(claim => claim.key))]
    for (const location of entry.locations) {
      const list = perSource.get(location.source) ?? []
      list.push({ index: location.index, op: entry.op, entryIndex })
      perSource.set(location.source, list)
      for (const key of keys) {
        const bySource = rawKeys.get(key) ?? new Map<OperationSource, Set<number>>()
        const entrySet = bySource.get(location.source) ?? new Set<number>()
        entrySet.add(entryIndex)
        bySource.set(location.source, entrySet)
        rawKeys.set(key, bySource)
      }
    }
  }

  // Each source's net claims come from compressing that source's own ops first.
  const sourceClaims = new Map<string, Map<OperationSource, OperationClaim[]>>()
  for (const [source, entries] of perSource) {
    const sorted = [...entries].sort((a, b) => a.index - b.index || a.entryIndex - b.entryIndex)
    const compressed = compressOps(sorted.map(entry => entry.op))
    for (const op of compressed) {
      for (const claim of deriveClaims(op)) {
        const bySource = sourceClaims.get(claim.key) ?? new Map<OperationSource, OperationClaim[]>()
        const list = bySource.get(source) ?? []
        list.push(claim)
        bySource.set(source, list)
        sourceClaims.set(claim.key, bySource)
      }
    }
  }

  const groups: DetectedSourceConflictGroup[] = []
  const byEntry = new Map<number, SourceConflictMatch>()
  const seenEntrySets = new Set<string>()

  for (const [key, bySource] of sourceClaims) {
    if (bySource.size < 2)
      continue
    const sources = [...bySource.entries()]
    let conflict = false
    for (let i = 0; i < sources.length && !conflict; i += 1) {
      for (let j = i + 1; j < sources.length; j += 1) {
        if (claimSetsIncompatible(sources[i]![1], sources[j]![1])) {
          conflict = true
          break
        }
      }
    }
    if (!conflict)
      continue

    const alternatives: DetectedSourceConflictAlternative[] = []
    const allEntries = new Set<number>()
    for (const [source, claims] of sources) {
      const entryIndexes = rawKeys.get(key)?.get(source) ?? new Set<number>()
      const locations: OperationLocation[] = []
      const items: Array<{ entryIndex: number, op: PendingOp, locations: OperationLocation[] }> = []
      const seen = new Set<string>()
      for (const entryIndex of entryIndexes) {
        const entry = ops[entryIndex]
        if (!entry)
          continue
        allEntries.add(entryIndex)
        const itemLocations: OperationLocation[] = []
        for (const location of entry.locations) {
          if (location.source !== source)
            continue
          const locKey = `${location.source}:${location.index}:${location.filePath ?? ''}`
          if (seen.has(locKey))
            continue
          seen.add(locKey)
          locations.push(location)
          itemLocations.push(location)
        }
        items.push({ entryIndex, op: entry.op, locations: itemLocations })
      }
      alternatives.push({
        source,
        value: claims.map(claim => claim.display).join(' + '),
        locations,
        claims,
        items,
      })
    }

    const message = `Source conflict for ${key} (${alternatives.map(alt => `${alt.source}=${alt.value}`).join(', ')}); resolve the conflicting edits before executing`
    const joinedEntries = [...allEntries].sort((a, b) => a - b)
    const entryKey = joinedEntries.join(',')
    if (seenEntrySets.has(entryKey))
      continue
    seenEntrySets.add(entryKey)
    const fingerprint = JSON.stringify({
      key,
      alternatives: alternatives.map(alt => ({
        source: alt.source,
        value: alt.value,
        locations: alt.locations.map(locationKey).sort(),
      })).sort((a, b) => a.source.localeCompare(b.source)),
    })
    const group: DetectedSourceConflictGroup = {
      id: `source-conflict:${hash(fingerprint)}`,
      key,
      field: key,
      message,
      alternatives,
      entryIndexes: joinedEntries,
    }
    groups.push(group)
    for (const entryIndex of group.entryIndexes)
      byEntry.set(entryIndex, { groupId: group.id, message })
  }

  return { groups, byEntry }
}

export function findSourceConflicts(ops: SourcedOperation[]): Map<number, string> {
  const detection = detectSourceConflicts(ops)
  return new Map([...detection.byEntry.entries()].map(([index, match]) => [index, match.message]))
}

export function toPublicSourceConflictGroup(group: DetectedSourceConflictGroup): SourceConflictGroup {
  return {
    id: group.id,
    key: group.key,
    field: group.field,
    message: group.message,
    entryIndexes: group.entryIndexes,
    alternatives: group.alternatives.map(alt => ({
      source: alt.source,
      value: alt.value,
      locations: alt.locations,
    })),
  }
}

export function locationKey(location: OperationLocation): string {
  return `${location.source}:${location.index}:${location.filePath ?? ''}`
}

export function resolveConflictRemovals(
  group: DetectedSourceConflictGroup,
  choice: SourceConflictChoice,
): ConflictRemoval[] {
  if (choice.type === 'keep')
    return []
  const losing = choice.type === 'discard-all'
    ? group.alternatives
    : (() => {
        const chosen = group.alternatives.find(alt => alt.source === choice.source)
        if (!chosen)
          return []
        return group.alternatives.filter(alt => alt.source !== chosen.source && claimSetsIncompatible(chosen.claims, alt.claims))
      })()
  const seen = new Set<string>()
  const removals: ConflictRemoval[] = []
  for (const alt of losing) {
    for (const item of alt.items) {
      for (const location of item.locations) {
        const key = locationKey(location)
        if (seen.has(key))
          continue
        seen.add(key)
        removals.push({ location, op: item.op })
      }
    }
  }
  return removals
}

export function resolveConflictLocations(
  group: DetectedSourceConflictGroup,
  choice: SourceConflictChoice,
): OperationLocation[] {
  return resolveConflictRemovals(group, choice).map(item => item.location)
}
