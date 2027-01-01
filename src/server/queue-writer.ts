import type { OperationLocation } from '../core/operations'
import type { DetectedSourceConflictGroup, SourceConflictChoice } from '../core/source-conflicts'
import type { PendingOp } from '../execute/types'
import type { BuildQueueStateOptions } from './queue-builder'
import type { QueueState } from './types'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { EXECUTE_MD_FILE_NAME } from '../constants'
import { restoreMirrorMarkdownForOp } from '../core/mirror-extractions'
import { operationSignature } from '../core/operations'
import { withProjectWriter } from '../core/project-writer'
import { createOperationSnapshot, loadQueueState, observeQueueSnapshots, saveQueueState } from '../core/queue-state'
import { resolveConflictRemovals } from '../core/source-conflicts'
import { compressOps } from '../execute/compress'
import { ensureExecuteArtifacts } from '../execute/schema'
import { loadExecuteSources } from '../execute/sources'
import { readExecuteMdFile, stringifyExecuteMd } from '../execute/sources/execute-md'
import { readAndValidateExecuteFileWithSource, writeExecuteFile } from '../execute/validate'
import { diagnostics } from '../logger'
import { loadSyncState } from '../sync/state'
import { pathExists } from '../utils/fs'
import { buildQueueState } from './queue-builder'

export async function addQueueOp(options: BuildQueueStateOptions, op: PendingOp): Promise<QueueState> {
  return addQueueOps(options, [op])
}

export async function addQueueOps(options: BuildQueueStateOptions, ops: PendingOp[]): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    await ensureExecuteArtifacts(options.executeFilePath)
    const current = await readAndValidateExecuteFileWithSource(options.executeFilePath)
    const next = compressOps([...current.ops, ...ops])
    await writeExecuteFile(options.executeFilePath, next)
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
    return buildQueueState(options)
  })
}

export async function removeQueueOp(options: BuildQueueStateOptions, id: string): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const queue = await buildQueueState(options)
    const entry = queue.entries.find(e => e.id === id)
    if (!entry)
      throw diagnostics.GHFS0202({ id })

    await removeLocations(options.storageDirAbsolute, options.executeFilePath, entry.locations.map(location => ({
      location,
      op: entry.op,
    })))

    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
    return buildQueueState(options)
  })
}

interface LocationRemoval {
  location: OperationLocation
  op: PendingOp
}

async function removeLocations(
  storageDirAbsolute: string,
  executeFilePath: string,
  removals: LocationRemoval[],
): Promise<void> {
  const ymlLocations = removals.filter(item => item.location.source === 'execute.yml')
  if (ymlLocations.length) {
    const current = await readAndValidateExecuteFileWithSource(executeFilePath)
    const remove = new Set(ymlLocations.map(item => item.location.index))
    const next = current.ops.filter((_, index) => !remove.has(index))
    await writeExecuteFile(executeFilePath, next)
  }

  const mdLocations = removals.filter(item => item.location.source === 'execute.md')
  if (mdLocations.length) {
    const mdPath = join(storageDirAbsolute, EXECUTE_MD_FILE_NAME)
    if (await pathExists(mdPath)) {
      const parsed = await readExecuteMdFile(mdPath)
      const remove = new Set(mdLocations.map(item => item.location.index))
      const remaining = new Set<number>()
      for (let i = 0; i < parsed.ops.length; i += 1) {
        if (!remove.has(i))
          remaining.add(i)
      }
      await writeFile(mdPath, stringifyExecuteMd(parsed, remaining), 'utf-8')
    }
  }

  const mirrorLocations = removals.filter(item => item.location.source === 'mirror')
  const restored = new Set<string>()
  for (const removal of mirrorLocations) {
    const opKey = operationSignature(removal.op)
    if (restored.has(opKey))
      continue
    restored.add(opKey)
    try {
      await restoreMirrorMarkdownForOp({ storageDirAbsolute, op: removal.op })
    }
    catch {
      // Best-effort restore; snapshot reconciliation below keeps the queue consistent.
    }
  }
}

export async function resolveSourceConflict(
  options: BuildQueueStateOptions,
  groupId: string,
  choice: SourceConflictChoice,
): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    if (choice.type === 'keep')
      return buildQueueState(options)
    const sources = await loadExecuteSources(options.executeFilePath)
    const group = sources.conflictGroups?.find(item => item.id === groupId)
    if (!group)
      return buildQueueState(options)
    const removals = resolveConflictRemovals(group, choice)
    await removeLocations(options.storageDirAbsolute, options.executeFilePath, removals)
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
    return buildQueueState(options)
  })
}

export async function applySourceConflictChoice(
  options: BuildQueueStateOptions,
  group: DetectedSourceConflictGroup,
  choice: SourceConflictChoice,
): Promise<LocationRemoval[]> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const removals = resolveConflictRemovals(group, choice)
    await removeLocations(options.storageDirAbsolute, options.executeFilePath, removals)
    return removals
  })
}

export async function updateQueueOp(options: BuildQueueStateOptions, id: string, op: PendingOp): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const queue = await buildQueueState(options)
    const entry = queue.entries.find(e => e.id === id)
    if (!entry)
      throw diagnostics.GHFS0202({ id })

    const ymlLocations = entry.locations.filter(loc => loc.source === 'execute.yml')
    if (entry.source !== 'execute.yml' || ymlLocations.length === 0)
      throw diagnostics.GHFS0205({ source: entry.source })

    const current = await readAndValidateExecuteFileWithSource(options.executeFilePath)
    const targetIndexes = new Set(ymlLocations.map(loc => loc.index))
    const firstIndex = Math.min(...targetIndexes)
    const replaced: PendingOp[] = []
    current.ops.forEach((existing, index) => {
      if (index === firstIndex)
        replaced.push(op)
      else if (!targetIndexes.has(index))
        replaced.push(existing)
    })
    await writeExecuteFile(options.executeFilePath, compressOps(replaced))
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
    return buildQueueState(options)
  })
}

export async function clearQueue(options: BuildQueueStateOptions): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    await ensureExecuteArtifacts(options.executeFilePath)
    await writeExecuteFile(options.executeFilePath, [])
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
    return buildQueueState(options)
  })
}

/** Re-anchor an operation snapshot to the current sync state ("keep" / accept current state). */
export async function keepQueueOp(options: BuildQueueStateOptions, id: string): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const queue = await buildQueueState(options)
    const entry = queue.entries.find(e => e.id === id)
    if (!entry)
      throw diagnostics.GHFS0202({ id })

    const syncState = await loadSyncState(options.storageDirAbsolute)
    const state = await loadQueueState(options.storageDirAbsolute)
    const signature = operationSignature(entry.op)
    const snapshot = createOperationSnapshot(entry.op, syncState)
    if (snapshot)
      state.snapshots[signature] = snapshot
    delete state.journal[signature]
    await saveQueueState(options.storageDirAbsolute, state)
    return buildQueueState(options)
  })
}
