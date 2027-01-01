import type { IssueKind } from './issue'

export interface ExecutionResult {
  runId: string
  createdAt: string
  mode: 'report' | 'apply'
  repo: string
  applied: number
  /** Operations that were already in the desired state; nothing was sent to GitHub. */
  satisfied?: number
  planned: number
  failed: number
  needsConfirmation?: number
  needsReview?: number
  remoteAppliedLocalPending?: number
  details: Array<{
    op: number
    action: string
    /** Item number for item ops; omitted for repo-level label ops. */
    number?: number
    /** Label name for repo-level label ops. */
    label?: string
    /** Previous label name for rename ops, so post-run sync also matches local items still carrying it. */
    previousLabel?: string
    target?: IssueKind
    status: 'planned' | 'applied' | 'satisfied' | 'failed' | 'skipped' | 'needs-confirmation' | 'needs-review' | 'remote-applied-local-pending'
    message: string
  }>
}
