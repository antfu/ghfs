import type { SyncState } from '../types'
import { withProjectWriter } from '../core/project-writer'
import { appendExecution, loadSyncState, saveSyncState } from './state'

export async function appendExecutionResult(storageDirAbsolute: string, result: NonNullable<SyncState['executions']>[number]): Promise<void> {
  return withProjectWriter(storageDirAbsolute, async () => {
    const state = await loadSyncState(storageDirAbsolute)
    await saveSyncState(storageDirAbsolute, appendExecution(state, result))
  })
}
