import type { MirrorSourceResult } from '../execute/sources/mirror'
import type { ExecuteMdParsed } from '../execute/sources/types'
import type { PendingOp } from '../execute/types'
import type { SyncState } from '../types/sync-state'
import type { LocatedOperation, OperationLocation, OperationSource, SourcedOperation } from './operations'
import type { SourceConflictDetection } from './source-conflicts'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { EXECUTE_MD_FILE_NAME } from '../constants'
import { compressOpsWithOrigins } from '../execute/compress'
import { readExecuteMdFile, stringifyExecuteMd } from '../execute/sources/execute-md'
import { loadMirrorSource } from '../execute/sources/mirror'
import { readAndValidateExecuteFileWithSource, writeExecuteFile } from '../execute/validate'
import { loadSyncState } from '../sync/state'
import { pathExists } from '../utils/fs'
import { mergeSourcedOperations, operationSignature } from './operations'
import { detectSourceConflicts } from './source-conflicts'

export interface LoadQueueSourcesOptions {
  storageDirAbsolute: string
  executeFilePath: string
  syncState?: SyncState
  /** `throw` keeps execute semantics; `warn` keeps queue/observe tolerant. */
  ymlErrors?: 'throw' | 'warn'
}

export interface QueueSourcesView {
  warnings: string[]
  /** False when any source could not be fully parsed/read. */
  complete: boolean
  /** Raw ops from all sources keyed by signature (includes repo-label ops). */
  signatures: Map<string, PendingOp>
  merged: SourcedOperation[]
  conflicts: SourceConflictDetection
  originSources: OperationSource[][]
  mirror: MirrorSourceResult
  writeRemaining: (remainingIndexes: Set<number>) => Promise<void>
}

function compressSource(locations: OperationLocation[], ops: PendingOp[]): SourcedOperation[] {
  if (ops.length === 0)
    return []
  const compressed = compressOpsWithOrigins(ops)
  return compressed.map((item) => {
    const origins = item.origins.map(index => locations[index]!).filter(Boolean)
    return {
      op: item.op,
      primary: origins[0] ?? locations[0]!,
      locations: origins,
    }
  })
}

export async function loadQueueSourcesView(options: LoadQueueSourcesOptions): Promise<QueueSourcesView> {
  const { storageDirAbsolute, executeFilePath } = options
  const ymlErrors = options.ymlErrors ?? 'throw'
  const warnings: string[] = []
  let complete = true
  const syncState = options.syncState ?? await loadSyncState(storageDirAbsolute)

  let ymlOps: PendingOp[] = []
  let ymlSourceActions: string[] = []
  if (await pathExists(executeFilePath)) {
    try {
      const yml = await readAndValidateExecuteFileWithSource(executeFilePath)
      ymlOps = yml.ops
      ymlSourceActions = yml.sourceActions
    }
    catch (error) {
      if (ymlErrors === 'throw')
        throw error
      complete = false
      warnings.push(`execute.yml: ${(error as Error).message}`)
    }
  }

  let executeMd: ExecuteMdParsed
  try {
    executeMd = await readExecuteMdFile(join(storageDirAbsolute, EXECUTE_MD_FILE_NAME))
  }
  catch (error) {
    complete = false
    warnings.push(`execute.md: ${(error as Error).message}`)
    executeMd = { ops: [], warnings: [], lines: [] }
  }
  if (executeMd.warnings.length > 0) {
    complete = false
    warnings.push(...executeMd.warnings)
  }

  let mirror: MirrorSourceResult
  try {
    mirror = await loadMirrorSource(storageDirAbsolute, syncState)
  }
  catch (error) {
    complete = false
    mirror = { ops: [], entries: [], extractions: [], warnings: [], complete: false }
    warnings.push(`mirror: ${(error as Error).message}`)
  }
  if (!mirror.complete)
    complete = false
  warnings.push(...mirror.warnings)

  const signatures = new Map<string, PendingOp>()
  const remember = (ops: PendingOp[]) => {
    for (const op of ops) {
      const signature = operationSignature(op)
      if (!signatures.has(signature))
        signatures.set(signature, op)
    }
  }
  remember(ymlOps)
  remember(executeMd.ops)
  remember(mirror.entries.map(entry => entry.op))

  const ymlLocations: OperationLocation[] = ymlOps.map((_, index) => ({ source: 'execute.yml', index }))
  const mdLocations: OperationLocation[] = executeMd.ops.map((_, index) => ({ source: 'execute.md', index }))
  const mirrorLocations: OperationLocation[] = mirror.entries.map((entry, index) => ({ source: 'mirror', index, filePath: entry.filePath }))

  const ymlCompressed = compressSource(ymlLocations, ymlOps)
  const mdCompressed = compressSource(mdLocations, executeMd.ops)
  const mirrorCompressed = compressSource(mirrorLocations, mirror.entries.map(entry => entry.op))

  const located: LocatedOperation[] = []
  const pushCompressed = (items: SourcedOperation[]) => {
    for (const item of items) {
      for (const location of item.locations)
        located.push({ op: item.op, location })
    }
  }
  pushCompressed(ymlCompressed)
  pushCompressed(mdCompressed)
  pushCompressed(mirrorCompressed)

  const merged = mergeSourcedOperations(located)
  const conflicts = detectSourceConflicts(merged)
  const originSources = merged.map(item => item.locations.map(location => location.source))

  const writeRemaining = async (remainingIndexes: Set<number>): Promise<void> => {
    const remainingLocations = new Set<string>()
    for (const index of remainingIndexes) {
      const item = merged[index]
      if (!item)
        continue
      for (const location of item.locations)
        remainingLocations.add(`${location.source}:${location.index}`)
    }

    const ymlRemaining = ymlOps
      .map((op, index) => ({ op, index }))
      .filter(item => remainingLocations.has(`execute.yml:${item.index}`))
      .map(({ op, index }) => ({
        ...op,
        action: ymlSourceActions[index] ?? op.action,
      }))
    await writeExecuteFile(executeFilePath, ymlRemaining)

    if (!await pathExists(join(storageDirAbsolute, EXECUTE_MD_FILE_NAME)))
      return
    const mdRemaining = new Set<number>()
    for (let index = 0; index < executeMd.ops.length; index += 1) {
      if (remainingLocations.has(`execute.md:${index}`))
        mdRemaining.add(index)
    }
    await writeFile(join(storageDirAbsolute, EXECUTE_MD_FILE_NAME), stringifyExecuteMd(executeMd, mdRemaining), 'utf-8')
  }

  return {
    warnings,
    complete,
    signatures,
    merged,
    conflicts,
    originSources,
    mirror,
    writeRemaining,
  }
}
