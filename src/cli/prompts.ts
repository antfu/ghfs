import type { OperationSource } from '../core/operations'
import type { DetectedSourceConflictGroup, SourceConflictChoice } from '../core/source-conflicts'
import type { ExecuteConflictDecision, ExecuteConflictPrompt, ExecutePrompts } from '../execute'
import type { PendingOp } from '../execute/types'
import type { RepoDetectionCandidate } from '../types'
import { cancel, confirm, isCancel, multiselect, password, select } from '@clack/prompts'
import { describeCliOperation } from './action-color'

export async function promptForToken(): Promise<string | undefined> {
  const result = await password({
    message: 'Enter a GitHub token (PAT) for ghfs:',
    validate: value => value?.trim().length ? undefined : 'Token is required',
  })

  if (isCancel(result)) {
    cancel('Token prompt cancelled')
    return undefined
  }

  return result.trim()
}

export async function promptRepoChoice(
  gitCandidate: RepoDetectionCandidate,
  pkgCandidate: RepoDetectionCandidate,
): Promise<string | undefined> {
  const result = await select<string>({
    message: 'Detected conflicting GitHub repositories. Which one should ghfs use?',
    options: [
      {
        label: `${gitCandidate.repo} (${gitCandidate.detail})`,
        value: gitCandidate.repo,
      },
      {
        label: `${pkgCandidate.repo} (${pkgCandidate.detail})`,
        value: pkgCandidate.repo,
      },
    ],
    initialValue: gitCandidate.repo,
  })

  if (isCancel(result)) {
    cancel('Repository selection cancelled')
    return undefined
  }

  return result
}

export interface CreateExecutePromptsOptions {
  repo?: string
}

export function createExecutePrompts(options: CreateExecutePromptsOptions = {}): ExecutePrompts {
  return {
    selectOperations: ops => promptExecuteOperations(ops, options),
    confirmApply: confirmExecuteApply,
    resolveConflict: (op, conflict) => promptResolveConflict(op, conflict, options),
    resolveSourceConflict: (group: DetectedSourceConflictGroup) => promptResolveSourceConflict(group, options),
  }
}

async function promptResolveSourceConflict(
  group: DetectedSourceConflictGroup,
  options: CreateExecutePromptsOptions,
): Promise<SourceConflictChoice | undefined> {
  const choices: Array<{ label: string, value: string }> = group.alternatives.map(alt => ({
    label: `Use ${alt.source}: ${alt.value}`,
    value: `source:${alt.source}`,
  }))
  choices.push({ label: 'Discard all conflicting ops', value: 'discard-all' })
  choices.push({ label: 'Skip for now (default)', value: 'keep' })
  const result = await select<string>({
    message: `Source conflict on ${group.field}${options.repo ? ` (${options.repo})` : ''}\n${group.alternatives.map(alt => `${alt.source}: ${alt.value}`).join('\n')}`,
    options: choices,
    initialValue: 'keep',
  })
  if (isCancel(result)) {
    cancel('Source conflict resolution cancelled')
    return { type: 'keep' }
  }
  if (result === 'keep')
    return { type: 'keep' }
  if (result === 'discard-all')
    return { type: 'discard-all' }
  if (result.startsWith('source:'))
    return { type: 'source', source: result.slice('source:'.length) as OperationSource }
  return { type: 'keep' }
}

async function promptExecuteOperations(ops: PendingOp[], options: CreateExecutePromptsOptions): Promise<number[] | undefined> {
  const selectedByDefault = ops.map((_, index) => index)
  const result = await multiselect<number>({
    message: 'Select operations to include',
    options: ops.map((op, index) => ({
      label: describeCliOperation(op, { tty: true, repo: options.repo }),
      value: index,
    })),
    initialValues: selectedByDefault,
    required: false,
  })

  if (isCancel(result)) {
    cancel('Operation selection cancelled')
    return undefined
  }

  return [...result]
}

async function confirmExecuteApply(count: number): Promise<boolean | undefined> {
  const result = await confirm({
    message: `Run ${count} ${count === 1 ? 'operation' : 'operations'} on GitHub?`,
    initialValue: false,
  })

  if (isCancel(result)) {
    cancel('Execution cancelled')
    return undefined
  }

  return result
}

async function promptResolveConflict(
  op: PendingOp,
  conflict: ExecuteConflictPrompt,
  options: CreateExecutePromptsOptions,
): Promise<ExecuteConflictDecision | undefined> {
  const choices = conflict.kind === 'hard-failure'
    ? [
        { label: 'Skip for now (default)', value: 'skip' as const },
        { label: 'Force apply anyway', value: 'continue' as const },
        { label: 'Delete op', value: 'discard' as const },
      ]
    : conflict.kind === 'untracked'
      ? [
          { label: 'Skip for now (default)', value: 'skip' as const },
          { label: 'Continue accepting current remote state', value: 'continue' as const },
          { label: 'Delete op', value: 'discard' as const },
        ]
      : [
          { label: 'Skip for now (default)', value: 'skip' as const },
          { label: 'Keep current remote state and stop tracking drift', value: 'keep' as const },
          { label: 'Keep current remote state and apply now', value: 'continue' as const },
          { label: 'Delete op', value: 'discard' as const },
        ]
  const result = await select<ExecuteConflictDecision>({
    message: `${conflict.message}\n${describeCliOperation(op, { tty: true, repo: options.repo })}`,
    options: choices,
    initialValue: 'skip',
  })

  if (isCancel(result)) {
    cancel('Conflict resolution cancelled')
    return 'skip'
  }

  return result
}
