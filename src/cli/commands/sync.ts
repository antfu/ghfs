import type { CAC } from 'cac'
import process from 'node:process'
import { resolve } from 'pathe'
import { resolveAuthToken } from '../../config/auth'
import { getExecuteFile, getStorageDirAbsolute, resolveConfig } from '../../config/load'
import { resolveRepo } from '../../config/repo'
import { ensureExecuteArtifacts } from '../../execute/schema'
import { loadObservedQueueState } from '../../server/queue-reader'
import { syncRepository } from '../../sync'
import { ensureGitignoreEntry } from '../../utils/gitignore'
import { describeCliOperation } from '../action-color'
import { withErrorHandling } from '../errors'
import { createCliPrinter } from '../printer'
import { promptForToken, promptRepoChoice } from '../prompts'
import { printSyncSummaryTable } from '../summary'

interface SyncCommandOptions {
  repo?: string
  since?: string
  full?: boolean
}

export function registerSyncCommand(cli: CAC): void {
  setupSyncCommand(cli.command('sync', 'Sync issues and pull requests to local mirror'))
  setupSyncCommand(cli.command('', 'Sync issues and pull requests to local mirror'))
}

function setupSyncCommand(command: ReturnType<CAC['command']>): void {
  command
    .option('--repo <repo>', 'GitHub repository in owner/name format')
    .option('--since <iso>', 'Only sync records updated since ISO datetime')
    .option('--full', 'Full sync ignoring previous cursor')
    .action(withErrorHandling(async (options: SyncCommandOptions) => {
      const printer = createCliPrinter('sync')

      const config = await resolveConfig()
      await ensureExecuteArtifacts(resolve(config.cwd, getExecuteFile(config)))
      await ensureGitignoreEntry(config).catch(() => {})

      const repo = await resolveRepo({
        cwd: config.cwd,
        cliRepo: options.repo,
        configRepo: config.repo,
        interactive: process.stdin.isTTY,
        selectRepoChoice: promptRepoChoice,
      })

      printer.header(repo.repo)

      const token = await resolveAuthToken({
        token: config.auth.token,
        interactive: process.stdin.isTTY,
        promptForToken,
      })

      const summary = await syncRepository({
        config,
        repo: repo.repo,
        token,
        since: options.since,
        full: Boolean(options.full),
        reporter: printer.createSyncReporter(),
      })

      printSyncSummaryTable(printer, summary, 'Summary')

      try {
        const queue = await loadObservedQueueState({
          storageDirAbsolute: getStorageDirAbsolute(config),
          executeFilePath: resolve(config.cwd, getExecuteFile(config)),
        })
        const rich = printer.mode === 'rich'
        for (const warning of queue.warnings)
          printer.warn(warning)
        if (queue.sourceConflicts?.length) {
          printer.warn(`${queue.sourceConflicts.length} source conflict${queue.sourceConflicts.length === 1 ? '' : 's'}:`)
          for (const group of queue.sourceConflicts)
            printer.warn(`  ${group.message}`)
        }
        const satisfied = queue.entries.filter(entry => entry.drift?.status === 'satisfied')
        if (satisfied.length) {
          printer.info(`${satisfied.length} queued ${satisfied.length === 1 ? 'operation is' : 'operations are'} already satisfied:`)
          for (const entry of satisfied)
            printer.print([`  ${describeCliOperation(entry.op, { tty: rich, repo: repo.repo })}: ${entry.drift!.message}`])
        }
        const flagged = queue.entries.filter(entry => entry.drift && entry.drift.status !== 'satisfied')
        if (flagged.length) {
          printer.warn(`${flagged.length} queued ${flagged.length === 1 ? 'operation needs' : 'operations need'} attention:`)
          for (const entry of flagged)
            printer.warn(`  ${describeCliOperation(entry.op, { tty: rich, repo: repo.repo })}: ${entry.drift!.message}`)
        }
      }
      catch {
        // Queue warnings are advisory; never fail a sync because of them.
      }

      printer.done('Sync finished')
    }))
}
