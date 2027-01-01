import type { CAC } from 'cac'
import { resolve } from 'pathe'
import { getExecuteFile, getStorageDirAbsolute, resolveConfig } from '../../config/load'
import { deriveQueuePlan } from '../../core/queue-plan'
import { loadObservedQueueState } from '../../server/queue-reader'
import { getStatusSummary } from '../../sync/status'
import { withErrorHandling } from '../errors'
import { createCliPrinter } from '../printer'

export function registerStatusCommand(cli: CAC): void {
  cli
    .command('status', 'Show local sync status')
    .action(withErrorHandling(async () => {
      const printer = createCliPrinter('status')
      printer.start('Reading local sync state')
      const config = await resolveConfig()
      const summary = await getStatusSummary(config)
      printer.table('Status', [
        ['repo', summary.repo ?? '(not resolved yet)'],
        ['last sync', summary.lastSyncedAt],
        ['tracked items', summary.totalTracked],
        ['open items', summary.openCount],
        ['closed items', summary.closedCount],
        ['execution runs', summary.executionRuns],
      ], { excludeZero: true })

      try {
        const queue = await loadObservedQueueState({
          storageDirAbsolute: getStorageDirAbsolute(config),
          executeFilePath: resolve(config.cwd, getExecuteFile(config)),
        })
        const plan = deriveQueuePlan(queue)
        const counts = new Map<string, number>()
        for (const item of plan.items)
          counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
        const rows: Array<[string, string | number]> = [
          ['queued ops', plan.items.length],
          ...['ready', 'satisfied', 'recovering', 'needs-confirmation', 'needs-review', 'hard-failure', 'untracked', 'source-conflict', 'error']
            .map(status => [`queue ${status}`, counts.get(status) ?? 0] as [string, number]),
          ['source conflicts', plan.sourceConflicts.length],
          ['queue warnings', plan.warnings.length],
          ['mirror extractions', plan.extractions.length],
        ]
        printer.table('Queue', rows, { excludeZero: true })
      }
      catch (error) {
        printer.warn(`Could not read queue: ${(error as Error).message}`)
      }

      printer.done('')
    }))
}
