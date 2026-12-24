import type { LocatedOperation } from '../../core/operations'
import type { PendingOp } from '../types'
import type { ExecuteLoadResult } from './types'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'pathe'
import { EXECUTE_MD_FILE_NAME } from '../../constants'
import { createOperationBaseline } from '../../core/operation-baseline'
import { findSourceConflicts, mergeSourcedOperations } from '../../core/operations'
import { diagnostics } from '../../logger'
import { loadSyncState } from '../../sync/state'
import { pathExists } from '../../utils/fs'
import { isRepoLabelOp } from '../types'
import { readAndValidateExecuteFileWithSource, validateExecuteRules, writeExecuteFile } from '../validate'
import { readExecuteMdFile, stringifyExecuteMd } from './execute-md'
import { loadMirrorSource } from './mirror'

export async function loadExecuteSources(executeFilePath: string): Promise<ExecuteLoadResult> {
  const storageDir = dirname(executeFilePath)
  const executeMdPath = join(storageDir, EXECUTE_MD_FILE_NAME)

  const yml = await readAndValidateExecuteFileWithSource(executeFilePath)
  const ymlOps = yml.ops
  const executeMd = await readExecuteMdFile(executeMdPath)
  const mirror = await loadMirrorSource(storageDir)
  const syncState = await loadSyncState(storageDir)

  const withBaseline = (op: PendingOp): PendingOp => {
    if (isRepoLabelOp(op) || op.baseline)
      return op
    const baseline = createOperationBaseline(op, syncState)
    return baseline ? { ...op, baseline } : op
  }

  const located: LocatedOperation[] = [
    ...ymlOps.map((op, index) => ({ op: withBaseline(op), location: { source: 'execute.yml' as const, index } })),
    ...executeMd.ops.map((op, index) => ({ op: withBaseline(op), location: { source: 'execute.md' as const, index } })),
    ...mirror.entries.map((entry, index) => ({
      op: entry.op,
      location: { source: 'mirror' as const, index, filePath: entry.filePath },
    })),
  ]
  const merged = mergeSourcedOperations(located)
  const mergedOps = merged.map(item => item.op)
  const conflicts = findSourceConflicts(merged)
  const customErrors = validateExecuteRules(mergedOps)
  if (customErrors.length)
    throw diagnostics.GHFS0108({ detail: customErrors.join('; ') })

  return {
    ops: mergedOps,
    warnings: [...executeMd.warnings, ...mirror.warnings, ...new Set(conflicts.values())],
    conflicts,
    async writeRemaining(remainingIndexes) {
      const remainingLocations = new Set<string>()
      for (const index of remainingIndexes) {
        const item = merged[index]
        if (!item)
          continue
        for (const loc of item.locations)
          remainingLocations.add(`${loc.source}:${loc.index}`)
      }

      const ymlRemaining = ymlOps
        .map((op, index) => ({ op, index }))
        .filter(item => remainingLocations.has(`execute.yml:${item.index}`))
        .map(({ op, index }) => ({
          ...op,
          action: yml.sourceActions[index] ?? op.action,
        }))
      await writeExecuteFile(executeFilePath, ymlRemaining)

      if (!await pathExists(executeMdPath))
        return

      const mdRemaining = new Set<number>()
      for (let index = 0; index < executeMd.ops.length; index += 1) {
        if (remainingLocations.has(`execute.md:${index}`))
          mdRemaining.add(index)
      }
      await writeFile(executeMdPath, stringifyExecuteMd(executeMd, mdRemaining), 'utf-8')
    },
  }
}
