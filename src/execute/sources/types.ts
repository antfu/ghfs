import type { OperationSource } from '../../core/operations'
import type { DetectedSourceConflictGroup, SourceConflictMatch } from '../../core/source-conflicts'
import type { PendingOp, PendingSimpleOp } from '../types'

export interface ExecuteLoadResult {
  ops: PendingOp[]
  warnings: string[]
  conflicts?: Map<number, string>
  conflictByEntry?: Map<number, SourceConflictMatch>
  conflictGroups?: DetectedSourceConflictGroup[]
  /** Sources each merged op came from, indexed like `ops`. */
  originSources?: OperationSource[][]
  writeRemaining: (remainingIndexes: Set<number>) => Promise<void>
}

export interface ExecuteMdRawLine {
  kind: 'raw'
  raw: string
}

export interface ExecuteMdSingleLine {
  kind: 'single'
  raw: string
  opIndex: number
}

export interface ExecuteMdMultiLine {
  kind: 'multi'
  action: PendingSimpleOp['action']
  command: string
  opIndexes: number[]
}

export type ExecuteMdLine = ExecuteMdRawLine | ExecuteMdSingleLine | ExecuteMdMultiLine

export interface ExecuteMdParsed {
  ops: PendingOp[]
  warnings: string[]
  lines: ExecuteMdLine[]
}

export type ExecuteMdLineParseResult
  = | { kind: 'single', op: PendingOp }
    | { kind: 'multi', action: PendingSimpleOp['action'], command: string, numbers: number[] }
    | { kind: 'warning', message: string }
    | undefined
