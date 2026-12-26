import type { MirrorExtractionCandidate } from '../core/mirror-extractions'
import type { OperationEvaluation } from '../core/operation-evaluate'
import type { OperationLocation } from '../core/operations'
import type { QueuePlan } from '../core/queue-plan'
import type { SourceConflictChoice, SourceConflictGroup, SourceConflictMatch } from '../core/source-conflicts'
import type { ExecutionJournalStatus } from '../execute/journal'
import type { PendingOp } from '../execute/types'
import type { SyncProgressSnapshot, SyncStage, SyncSummary } from '../sync/contracts'
import type { ExecutionResult } from '../types/execution'
import type { SyncState } from '../types/sync-state'
import type { UiState } from './ui-state'

export type { MirrorExtractionCandidate } from '../core/mirror-extractions'
export type { QueuePlan, QueuePlanItem } from '../core/queue-plan'
export type { SourceConflictChoice, SourceConflictGroup } from '../core/source-conflicts'
export type { SeenEntry, UiState, UserOverride } from './ui-state'

export interface CurrentUser {
  login: string
  name: string | null
  avatarUrl: string
}

export type QueueSource = 'execute.yml' | 'execute.md' | 'mirror'

export interface QueueEntry {
  /** Stable id derived from the operation signature. */
  id: string
  source: QueueSource
  /** Index within its primary source list. */
  index: number
  op: PendingOp
  /** Every source location merged into this operation. */
  locations: OperationLocation[]
  /** Relative file path under the storage directory, for mirror entries. */
  filePath?: string
  /** Persisted journal status for this operation, when action is still needed. */
  status?: ExecutionJournalStatus
  statusMessage?: string
  /** Derived drift against the current sync state (sync-time warning, satisfied notice, untracked). */
  drift?: OperationEvaluation
  /** Set when this operation participates in a cross-source conflict group. */
  sourceConflict?: SourceConflictMatch
  /** Title of the target issue/PR, looked up from syncState. Absent if the item isn't synced. */
  title?: string
}

export interface QueueState {
  entries: QueueEntry[]
  extractions?: MirrorExtractionCandidate[]
  /** Cross-source conflict groups (same target+field with incompatible claims). */
  sourceConflicts?: SourceConflictGroup[]
  warnings: string[]
  /** Total queued ops; drives the ↑ counter. */
  upCount: number
}

export interface RemoteStatus {
  /** Items updated on GitHub since lastSyncedAt; drives the ↓ counter. */
  downCount: number
  /** ISO timestamp of the last poll (success or failure). */
  checkedAt: string
  /** True if poll was never run, failed, or no token is available. */
  stale: boolean
  /** Optional message explaining stale state (e.g. "Missing token"). */
  message?: string
}

export interface RepoMeta {
  repo: string
  storageDir: string
  projectPath: string
  ghfsVersion: string
  lastSyncedAt?: string
  lastSince?: string
  hasToken: boolean
  /** A Vercel AI Gateway key is available, so label suggestions can run. */
  hasAi: boolean
}

export interface RepoLabel {
  name: string
  color: string
  description: string | null
}

export interface InitialPayload {
  repo: RepoMeta
  syncState: SyncState
  queue: QueueState
  remote: RemoteStatus
  recentExecutions: ExecutionResult[]
  uiState: UiState
  repositoryLabels: RepoLabel[]
  currentUser: CurrentUser | null
  /** Extra bot logins from the project's `ghfs.config.ts`. */
  bots: string[]
  /**
   * Repository-level merge settings, sourced from the last `repo.json`
   * snapshot. Absent if the snapshot hasn't been written yet.
   */
  repoSettings?: RepoSettings
}

export interface RepoSettings {
  allowMergeCommit: boolean
  allowSquashMerge: boolean
  allowRebaseMerge: boolean
  /** `null` when the merge queue probe failed (e.g. missing permission). */
  mergeQueueEnabled: boolean | null
}

export interface SyncTriggerOptions {
  full?: boolean
  since?: string
  numbers?: number[]
  /**
   * Skip the noisy sync-progress broadcasts (`onSyncStageStart/Progress/
   * StageEnd/Complete/Error`) that drive the global progress toast. The
   * `onSyncStateChange` broadcast still fires from the file watcher, so
   * reactive UI updates land normally. Used for background SWR refreshes
   * triggered from detail views.
   */
  silent?: boolean
}

export interface ExecuteTriggerOptions {
  entryIds?: string[]
  /** Per-queue-entry conflict decisions keyed by QueueEntry.id (from the execute confirm panel). */
  conflictDecisions?: Record<string, 'discard' | 'keep' | 'continue' | 'skip'>
}

export interface SyncProgressPayload {
  stage: SyncStage
  message?: string
  snapshot: SyncProgressSnapshot
}

export interface ExecuteProgressPayload {
  completed: number
  planned: number
  applied: number
  failed: number
  detail: ExecutionResult['details'][number]
}

export interface ServerFunctions {
  getInitialPayload: () => Promise<InitialPayload>
  getSyncState: () => Promise<SyncState>
  getQueue: () => Promise<QueueState>
  planQueue: (options?: { entryIds?: string[], online?: boolean }) => Promise<QueuePlan>
  getRepoMeta: () => Promise<RepoMeta>
  triggerSync: (options: SyncTriggerOptions) => Promise<SyncSummary>
  executeQueue: (options: ExecuteTriggerOptions) => Promise<ExecutionResult>
  addQueueOp: (op: PendingOp) => Promise<QueueState>
  updateQueueOp: (id: string, op: PendingOp) => Promise<QueueState>
  removeQueueOp: (id: string) => Promise<QueueState>
  keepQueueOp: (id: string) => Promise<QueueState>
  resolveSourceConflict: (groupId: string, choice: SourceConflictChoice) => Promise<QueueState>
  clearQueue: () => Promise<QueueState>
  confirmMirrorExtraction: (candidate: MirrorExtractionCandidate) => Promise<QueueState>
  discardMirrorExtraction: (candidate: MirrorExtractionCandidate) => Promise<QueueState>
  checkRemote: () => Promise<RemoteStatus>
  openInEditor: (filePath: string) => Promise<void>
  saveUiState: (state: UiState) => Promise<void>
  getPullPatch: (number: number) => Promise<string | null>
}

export interface ClientFunctions {
  onSyncStageStart: (payload: { stage: SyncStage, message: string }) => void
  onSyncProgress: (payload: SyncProgressPayload) => void
  onSyncStageEnd: (payload: { stage: SyncStage, durationMs: number }) => void
  onSyncComplete: (summary: SyncSummary) => void
  onSyncError: (message: string) => void
  onExecuteStart: (payload: { planned: number }) => void
  onExecuteProgress: (payload: ExecuteProgressPayload) => void
  onExecuteComplete: (result: ExecutionResult) => void
  onExecuteError: (message: string) => void
  onSyncStateChange: (state: SyncState) => void
  onQueueChange: (queue: QueueState) => void
  onRemoteStatusChange: (status: RemoteStatus) => void
}
