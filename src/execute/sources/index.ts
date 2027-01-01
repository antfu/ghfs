import type { ExecuteLoadResult } from './types'
import { dirname } from 'pathe'
import { loadQueueSourcesView } from '../../core/queue-sources'
import { diagnostics } from '../../logger'
import { validateExecuteRules } from '../validate'

export async function loadExecuteSources(executeFilePath: string): Promise<ExecuteLoadResult> {
  const storageDir = dirname(executeFilePath)
  const view = await loadQueueSourcesView({
    storageDirAbsolute: storageDir,
    executeFilePath,
    ymlErrors: 'throw',
  })
  const mergedOps = view.merged.map(item => item.op)
  const customErrors = validateExecuteRules(mergedOps)
  if (customErrors.length)
    throw diagnostics.GHFS0108({ detail: customErrors.join('; ') })
  const conflicts = new Map([...view.conflicts.byEntry.entries()].map(([index, match]) => [index, match.message]))

  return {
    ops: mergedOps,
    warnings: view.warnings,
    conflicts,
    conflictByEntry: view.conflicts.byEntry,
    conflictGroups: view.conflicts.groups,
    originSources: view.originSources,
    writeRemaining: view.writeRemaining,
  }
}
