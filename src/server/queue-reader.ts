import type { BuildQueueStateOptions } from './queue-builder'
import type { QueueState } from './types'
import { observeQueueSnapshots } from '../core/queue-state'
import { buildQueueState } from './queue-builder'

/**
 * Read path wrapper: observe newly seen queued operations first (under the
 * project writer), then build the queue view. Keeps CLI/UI plan views in sync
 * with what execute would see instead of reporting fresh ops as untracked.
 */
export async function loadObservedQueueState(options: BuildQueueStateOptions): Promise<QueueState> {
  try {
    await observeQueueSnapshots({
      storageDirAbsolute: options.storageDirAbsolute,
      executeFilePath: options.executeFilePath,
    })
  }
  catch {
    // Observation is best-effort; still return the current queue view.
  }
  return buildQueueState(options)
}
