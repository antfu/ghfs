import type { ExecutionResult } from '#ghfs/execution-types'
import type { QueuePlan } from '#ghfs/server-types'
import { reactive } from 'vue'
import { useActiveProjectId, useAppState } from './useAppState'
import { useRpc } from './useRpc'

export type ExecutionConflictDecision = 'discard' | 'keep' | 'continue' | 'skip'

export interface QueueExecutionState {
  open: boolean
  loading: boolean
  executing: boolean
  projectId: string | null
  entryIds: string[] | undefined
  plan: QueuePlan | null
  decisions: Record<string, ExecutionConflictDecision>
  error: string | null
}

const state = reactive<QueueExecutionState>({
  open: false,
  loading: false,
  executing: false,
  projectId: null,
  entryIds: undefined,
  plan: null,
  decisions: {},
  error: null,
})

let pendingResolve: ((result: ExecutionResult | null) => void) | null = null

function defaultDecisionFor(item: QueuePlan['items'][number]): ExecutionConflictDecision {
  if (item.choices.includes('skip'))
    return 'skip'
  return item.choices[0] ?? 'skip'
}

function decidedFor(plan: QueuePlan, current: Record<string, ExecutionConflictDecision>): Record<string, ExecutionConflictDecision> {
  const next: Record<string, ExecutionConflictDecision> = {}
  for (const item of plan.items) {
    if (item.choices.length > 0) {
      const selected = current[item.entryId]
      next[item.entryId] = selected && item.choices.includes(selected) ? selected : defaultDecisionFor(item)
    }
  }
  return next
}

function finishPending(result: ExecutionResult | null): void {
  const resolve = pendingResolve
  pendingResolve = null
  resolve?.(result)
}

export function useQueueExecution() {
  const rpc = useRpc()
  const activeId = useActiveProjectId()

  async function runExecute(
    projectId: string,
    entryIds: string[] | undefined,
    decisions: Record<string, ExecutionConflictDecision>,
  ): Promise<ExecutionResult | null> {
    state.executing = true
    state.error = null
    try {
      const decisionKeys = Object.keys(decisions)
      const result = await rpc.$call('ghfs:execute-queue', projectId, {
        entryIds,
        ...(decisionKeys.length ? { conflictDecisions: decisions } : {}),
      })
      try {
        const queue = await rpc.$call('ghfs:queue-state', projectId)
        useAppState(projectId).patchQueue(queue)
      }
      catch {
        // The queue will refresh from broadcasts.
      }
      return result
    }
    catch (error) {
      const message = (error as Error).message
      state.error = message
      useAppState(projectId).setError(message)
      return null
    }
    finally {
      state.executing = false
    }
  }

  async function requestExecute(projectId?: string | null, entryIds?: string[]): Promise<ExecutionResult | null> {
    if (state.loading || state.executing || state.open)
      return null
    const id = projectId ?? activeId.value ?? '__default__'
    state.loading = true
    state.error = null
    try {
      const plan = await rpc.$call('ghfs:plan-queue', id, { entryIds, online: true })
      if (plan.items.length === 0) {
        state.loading = false
        return null
      }
      state.projectId = id
      state.entryIds = entryIds
      state.plan = plan
      state.decisions = decidedFor(plan, {})
      state.open = true
      state.loading = false
      return await new Promise<ExecutionResult | null>((resolve) => {
        pendingResolve = resolve
      })
    }
    catch (error) {
      const message = (error as Error).message
      state.loading = false
      state.error = message
      useAppState(id).setError(message)
      return null
    }
  }

  async function resolveSourceConflict(groupId: string, choice: { type: 'source', source: 'execute.yml' | 'execute.md' | 'mirror' } | { type: 'discard-all' } | { type: 'keep' }): Promise<void> {
    const id = state.projectId
    if (!id)
      return
    state.loading = true
    state.error = null
    try {
      await rpc.$call('ghfs:resolve-source-conflict', id, groupId, choice)
      const plan = await rpc.$call('ghfs:plan-queue', id, { entryIds: state.entryIds, online: true })
      state.plan = plan
      state.decisions = decidedFor(plan, state.decisions)
    }
    catch (error) {
      const message = (error as Error).message
      state.error = message
      useAppState(id).setError(message)
    }
    finally {
      state.loading = false
    }
  }

  async function confirmExecute(): Promise<void> {
    const id = state.projectId
    const plan = state.plan
    if (!id || !plan)
      return
    if (plan.sourceConflicts.length > 0)
      return
    const decisions: Record<string, ExecutionConflictDecision> = {}
    for (const item of plan.items) {
      if (item.choices.length > 0) {
        const selected = state.decisions[item.entryId]
        decisions[item.entryId] = selected && item.choices.includes(selected) ? selected : defaultDecisionFor(item)
      }
    }
    const entryIds = state.entryIds
    state.open = false
    const result = await runExecute(id, entryIds, decisions)
    finishPending(result)
  }

  function cancelExecute(): void {
    state.open = false
    state.plan = null
    state.error = null
    state.decisions = {}
    finishPending(null)
  }

  function setDecision(entryId: string, decision: ExecutionConflictDecision): void {
    state.decisions[entryId] = decision
  }

  return {
    state,
    requestExecute,
    confirmExecute,
    cancelExecute,
    resolveSourceConflict,
    setDecision,
  }
}
