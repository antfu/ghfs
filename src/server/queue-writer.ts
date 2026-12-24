import type { PendingOp } from '../execute/types'
import type { BuildQueueStateOptions } from './queue-builder'
import type { QueueState } from './types'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { EXECUTE_MD_FILE_NAME } from '../constants'
import { withProjectWriter } from '../core/project-writer'
import { compressOps } from '../execute/compress'
import { ensureExecuteArtifacts } from '../execute/schema'
import { readExecuteMdFile, stringifyExecuteMd } from '../execute/sources/execute-md'
import { readAndValidateExecuteFileWithSource, writeExecuteFile } from '../execute/validate'
import { diagnostics } from '../logger'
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
    return buildQueueState(options)
  })
}

export async function removeQueueOp(options: BuildQueueStateOptions, id: string): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const queue = await buildQueueState(options)
    const entry = queue.entries.find(e => e.id === id)
    if (!entry)
      throw diagnostics.GHFS0202({ id })

    if (entry.source === 'mirror') {
      throw diagnostics.GHFS0203({
        target: entry.filePath ?? 'the markdown file',
      })
    }

    const ymlLocations = entry.locations.filter(loc => loc.source === 'execute.yml')
    if (ymlLocations.length) {
      const current = await readAndValidateExecuteFileWithSource(options.executeFilePath)
      const remove = new Set(ymlLocations.map(loc => loc.index))
      const next = current.ops.filter((_, index) => !remove.has(index))
      await writeExecuteFile(options.executeFilePath, next)
    }

    const mdLocations = entry.locations.filter(loc => loc.source === 'execute.md')
    if (mdLocations.length) {
      const mdPath = join(options.storageDirAbsolute, EXECUTE_MD_FILE_NAME)
      if (!await pathExists(mdPath))
        throw diagnostics.GHFS0204()

      const parsed = await readExecuteMdFile(mdPath)
      const remove = new Set(mdLocations.map(loc => loc.index))
      const remaining = new Set<number>()
      for (let i = 0; i < parsed.ops.length; i += 1) {
        if (!remove.has(i))
          remaining.add(i)
      }
      await writeFile(mdPath, stringifyExecuteMd(parsed, remaining), 'utf-8')
    }

    return buildQueueState(options)
  })
}

export async function updateQueueOp(options: BuildQueueStateOptions, id: string, op: PendingOp): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    const queue = await buildQueueState(options)
    const entry = queue.entries.find(e => e.id === id)
    if (!entry)
      throw diagnostics.GHFS0202({ id })

    if (entry.source !== 'execute.yml')
      throw diagnostics.GHFS0205({ source: entry.source })

    const current = await readAndValidateExecuteFileWithSource(options.executeFilePath)
    const replaced = current.ops.map((existing, index) => (index === entry.index ? op : existing))
    await writeExecuteFile(options.executeFilePath, compressOps(replaced))
    return buildQueueState(options)
  })
}

export async function clearQueue(options: BuildQueueStateOptions): Promise<QueueState> {
  return withProjectWriter(options.storageDirAbsolute, async () => {
    await ensureExecuteArtifacts(options.executeFilePath)
    await writeExecuteFile(options.executeFilePath, [])
    return buildQueueState(options)
  })
}
