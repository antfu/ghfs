import type { LocatedOperation, SourcedOperation } from '../core/operations'
import type { PendingOp } from '../execute/types'
import type { QueueEntry, QueueState } from './types'
import { hash } from 'ohash'
import { join } from 'pathe'
import { EXECUTE_MD_FILE_NAME } from '../constants'
import { findSourceConflicts, mergeSourcedOperations } from '../core/operations'
import { journalOperationKey, loadExecutionJournal } from '../execute/journal'
import { readExecuteMdFile } from '../execute/sources/execute-md'
import { loadMirrorSource } from '../execute/sources/mirror'
import { isRepoLabelOp } from '../execute/types'
import { readAndValidateExecuteFileWithSource } from '../execute/validate'
import { loadSyncState } from '../sync/state'
import { pathExists } from '../utils/fs'

export interface BuildQueueStateOptions {
  storageDirAbsolute: string
  executeFilePath: string
}

export async function buildQueueState(options: BuildQueueStateOptions): Promise<QueueState> {
  const { storageDirAbsolute, executeFilePath } = options
  const executeMdPath = join(storageDirAbsolute, EXECUTE_MD_FILE_NAME)
  const [yml, md, mirror, syncState, journal] = await Promise.all([
    readYmlOps(executeFilePath),
    readMdOps(executeMdPath),
    loadMirrorSource(storageDirAbsolute),
    loadSyncState(storageDirAbsolute),
    loadExecutionJournal(storageDirAbsolute),
  ])

  const located: LocatedOperation[] = [
    ...yml.ops.map((op, index) => ({ op, location: { source: 'execute.yml' as const, index } })),
    ...md.ops.map((op, index) => ({ op, location: { source: 'execute.md' as const, index } })),
    ...mirror.entries.map((entry, index) => ({
      op: entry.op,
      location: { source: 'mirror' as const, index, filePath: entry.filePath },
    })),
  ]

  const merged = mergeSourcedOperations(located)
  const conflicts = findSourceConflicts(merged)
  const entries: QueueEntry[] = merged.map((item, index) => {
    const filePath = item.primary.source === 'mirror'
      ? item.primary.filePath ?? fallbackMirrorFilePath(item.op, syncState)
      : undefined
    const conflictMessage = conflicts.get(index)
    const journalEntry = journal.entries[journalOperationKey(item.op)]
    const status = conflictMessage
      ? 'needs-confirmation' as const
      : journalEntry && !['applied', 'pending'].includes(journalEntry.status)
        ? journalEntry.status
        : undefined
    const statusMessage = conflictMessage ?? journalEntry?.message
    return buildEntry(item, filePath, titleOf(item.op, syncState), status, statusMessage)
  })

  return {
    entries,
    extractions: mirror.extractions,
    warnings: [...yml.warnings, ...md.warnings, ...mirror.warnings, ...new Set(conflicts.values())],
    upCount: entries.length,
  }
}

function titleOf(op: PendingOp, syncState: Awaited<ReturnType<typeof loadSyncState>>): string | undefined {
  return isRepoLabelOp(op) ? undefined : syncState.items[String(op.number)]?.data.item.title
}

function fallbackMirrorFilePath(op: PendingOp, syncState: Awaited<ReturnType<typeof loadSyncState>>): string | undefined {
  return isRepoLabelOp(op) ? undefined : syncState.items[String(op.number)]?.filePath
}

async function readYmlOps(path: string): Promise<{ ops: PendingOp[], warnings: string[] }> {
  if (!await pathExists(path))
    return { ops: [], warnings: [] }
  try {
    const result = await readAndValidateExecuteFileWithSource(path)
    return { ops: result.ops, warnings: [] }
  }
  catch (error) {
    return { ops: [], warnings: [`execute.yml: ${(error as Error).message}`] }
  }
}

async function readMdOps(path: string): Promise<{ ops: PendingOp[], warnings: string[] }> {
  const parsed = await readExecuteMdFile(path)
  return { ops: parsed.ops, warnings: parsed.warnings }
}

function buildEntry(item: SourcedOperation, filePath?: string, title?: string, status?: QueueEntry['status'], statusMessage?: string): QueueEntry {
  const { op, primary, locations } = item
  return {
    id: hash({ source: primary.source, index: primary.index, action: op.action, number: isRepoLabelOp(op) ? undefined : op.number }),
    source: primary.source,
    index: primary.index,
    op,
    locations,
    filePath,
    title,
    ...(status ? { status } : {}),
    ...(statusMessage ? { statusMessage } : {}),
  }
}
