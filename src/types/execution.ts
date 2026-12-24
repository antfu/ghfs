import type { IssueKind } from './issue'

export interface ExecutionResult {
  runId: string
  createdAt: string
  mode: 'report' | 'apply'
  repo: string
  applied: number
  planned: number
  failed: number
  needsConfirmation?: number
  needsReview?: number
  details: Array<{
    op: number
    action: string
    /** Item number for item ops; omitted for repo-level label ops. */
    number?: number
    /** Label name for repo-level label ops. */
    label?: string
    target?: IssueKind
    status: 'planned' | 'applied' | 'failed' | 'skipped' | 'needs-confirmation' | 'needs-review'
    message: string
  }>
}
