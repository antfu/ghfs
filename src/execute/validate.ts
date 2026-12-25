import type { ReactionTarget } from '../types/provider'
import type { PendingFile, PendingOp } from './types'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'pathe'
import * as v from 'valibot'
import { parse, stringify } from 'yaml'
import { diagnostics } from '../logger'
import { isReactionContent, REACTION_CONTENTS } from '../utils/reactions'
import { resolveActionName } from './actions'
import { isRepoLabelOp } from './types'

const LABEL_COLOR_RE = /^[\da-f]{6}$/i

const LOCK_REASONS = ['resolved', 'off-topic', 'too heated', 'too-heated', 'spam'] as const
const MERGE_METHOD_VALUES = ['squash', 'merge', 'rebase'] as const

const reactionTargetSchema = v.union([
  v.object({ kind: v.literal('item') }),
  v.object({ kind: v.literal('comment'), commentId: v.number() }),
  v.object({ kind: v.literal('review'), reviewId: v.string() }),
])

const aiOriginSchema = v.object({
  kind: v.literal('ai'),
  model: v.string(),
  confidence: v.record(v.string(), v.number()),
})

const executeOpSchema = v.looseObject({
  number: v.optional(v.number()),
  action: v.string(),
  origin: v.optional(aiOriginSchema),
  title: v.optional(v.string()),
  body: v.optional(v.string()),
  labels: v.optional(v.array(v.string())),
  name: v.optional(v.string()),
  newName: v.optional(v.string()),
  color: v.optional(v.string()),
  description: v.optional(v.nullable(v.string())),
  assignees: v.optional(v.array(v.string())),
  milestone: v.optional(v.union([v.string(), v.number()])),
  reviewers: v.optional(v.array(v.string())),
  reason: v.optional(v.picklist(LOCK_REASONS)),
  reaction: v.optional(v.picklist(REACTION_CONTENTS)),
  commentId: v.optional(v.number()),
  target: v.optional(reactionTargetSchema),
  method: v.optional(v.picklist(MERGE_METHOD_VALUES)),
  commitTitle: v.optional(v.string()),
  commitMessage: v.optional(v.string()),
})

const executeFileSchema = v.array(executeOpSchema)

export async function readAndValidateExecuteFile(path: string): Promise<PendingFile> {
  const { ops } = await readAndValidateExecuteFileWithSource(path)
  return ops
}

export interface ReadAndValidateExecuteFileResult {
  ops: PendingFile
  sourceActions: string[]
}

export async function readAndValidateExecuteFileWithSource(path: string): Promise<ReadAndValidateExecuteFileResult> {
  const raw = await readFile(path, 'utf8')
  let parsed: unknown
  try {
    parsed = parse(raw || '[]') || []
  }
  catch (error) {
    throw diagnostics.GHFS0105({ detail: (error as Error).message, cause: error })
  }

  const parsedResult = v.safeParse(executeFileSchema, parsed)
  if (!parsedResult.success) {
    const message = parsedResult.issues
      .map((issue) => {
        const path = issue.path?.map(segment => String(segment.key)).join('.')
        return `${path ? `${path}: ` : ''}${issue.message}`
      })
      .join('; ')
    throw diagnostics.GHFS0106({ detail: message })
  }

  const { pending, sourceActions, actionErrors } = normalizeActionInputs(parsedResult.output as ExecuteInputFile)
  if (actionErrors.length)
    throw diagnostics.GHFS0107({ detail: actionErrors.join('; ') })

  const customErrors = validateExecuteRules(pending)
  if (customErrors.length)
    throw diagnostics.GHFS0108({ detail: customErrors.join('; ') })

  return {
    ops: pending,
    sourceActions,
  }
}

export type ExecuteWritableOp = Omit<PendingOp, 'action'> & { action: string }
export type ExecuteWritableFile = ExecuteWritableOp[]

export async function writeExecuteFile(path: string, pending: ExecuteWritableFile): Promise<void> {
  const content = stringify(pending)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
}

export function validateExecuteRules(pending: PendingFile): string[] {
  const errors: string[] = []

  for (const [index, op] of pending.entries()) {
    const key = `[${index}]`
    errors.push(...validateOperationRules(key, op))
  }

  return errors
}

function validateOperationRules(key: string, op: PendingOp): string[] {
  const errors: string[] = []

  if (!isRepoLabelOp(op) && (typeof op.number !== 'number' || !Number.isInteger(op.number) || op.number <= 0))
    errors.push(`${key}: number must be a positive integer`)

  switch (op.action) {
    case 'set-title':
      if (!isNonEmptyString(op.title))
        errors.push(`${key}: set-title requires title`)
      break

    case 'set-body':
    case 'add-comment':
    case 'close-with-comment':
      if (!isNonEmptyString(op.body))
        errors.push(`${key}: ${op.action} requires body`)
      break

    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      if (!isStringArray(op.labels))
        errors.push(`${key}: ${op.action} requires labels[]`)
      break

    case 'create-label':
      if (!isNonEmptyString(op.name))
        errors.push(`${key}: create-label requires name`)
      if (!isLabelColor(op.color))
        errors.push(`${key}: create-label requires color as a 6-digit hex value`)
      if (op.description !== undefined && typeof op.description !== 'string')
        errors.push(`${key}: create-label description must be a string`)
      break

    case 'update-label':
      if (!isNonEmptyString(op.name))
        errors.push(`${key}: update-label requires name`)
      if (op.newName === undefined && op.color === undefined && op.description === undefined)
        errors.push(`${key}: update-label requires at least one of newName, color, or description`)
      if (op.newName !== undefined && !isNonEmptyString(op.newName))
        errors.push(`${key}: update-label newName must be a non-empty string`)
      if (op.color !== undefined && !isLabelColor(op.color))
        errors.push(`${key}: update-label color must be a 6-digit hex value`)
      if (op.description !== undefined && op.description !== null && typeof op.description !== 'string')
        errors.push(`${key}: update-label description must be a string or null`)
      break

    case 'delete-label':
      if (!isNonEmptyString(op.name))
        errors.push(`${key}: delete-label requires name`)
      break

    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      if (!isStringArray(op.assignees))
        errors.push(`${key}: ${op.action} requires assignees[]`)
      break

    case 'set-milestone':
      if (!(typeof op.milestone === 'string' || typeof op.milestone === 'number'))
        errors.push(`${key}: set-milestone requires milestone`)
      break

    case 'request-reviewers':
    case 'remove-reviewers':
      if (!isStringArray(op.reviewers))
        errors.push(`${key}: ${op.action} requires reviewers[]`)
      break

    case 'request-changes':
    case 'review-comment':
      if (!isNonEmptyString(op.body))
        errors.push(`${key}: ${op.action} requires body`)
      break

    case 'reply-review-comment':
      if (!isNonEmptyString(op.body))
        errors.push(`${key}: ${op.action} requires body`)
      if (typeof (op as { commentId?: unknown }).commentId !== 'number' || !Number.isInteger((op as { commentId?: unknown }).commentId) || ((op as { commentId?: unknown }).commentId as number) <= 0)
        errors.push(`${key}: ${op.action} requires a positive integer commentId`)
      break

    case 'merge': {
      const method = (op as { method?: unknown }).method
      if (method !== undefined && !MERGE_METHOD_VALUES.includes(method as typeof MERGE_METHOD_VALUES[number]))
        errors.push(`${key}: merge method must be one of ${MERGE_METHOD_VALUES.join(', ')}`)
      break
    }

    case 'add-reaction':
    case 'remove-reaction': {
      const reaction = (op as { reaction?: unknown }).reaction
      if (!isReactionContent(reaction))
        errors.push(`${key}: ${op.action} requires reaction (one of ${REACTION_CONTENTS.join(', ')})`)
      const target = (op as { target?: unknown }).target as ReactionTarget | undefined
      if (target !== undefined) {
        if (target.kind === 'comment' && (!Number.isInteger(target.commentId) || target.commentId <= 0))
          errors.push(`${key}: ${op.action} target.commentId must be a positive integer`)
        if (target.kind === 'review' && (typeof target.reviewId !== 'string' || target.reviewId.length === 0))
          errors.push(`${key}: ${op.action} target.reviewId must be a non-empty string`)
      }
      break
    }

    default:
      break
  }

  return errors
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string') && value.length > 0
}

function isLabelColor(value: unknown): value is string {
  return typeof value === 'string' && LABEL_COLOR_RE.test(value)
}

interface ExecuteInputOp extends Omit<ExecuteWritableOp, 'action'> {
  action: string
}

type ExecuteInputFile = ExecuteInputOp[]

function normalizeActionInputs(pending: ExecuteInputFile): {
  pending: PendingFile
  sourceActions: string[]
  actionErrors: string[]
} {
  const normalized: PendingFile = []
  const sourceActions: string[] = []
  const actionErrors: string[] = []

  for (const [index, op] of pending.entries()) {
    const sourceAction = op.action
    sourceActions.push(sourceAction)

    const action = resolveActionName(sourceAction)
    if (!action) {
      actionErrors.push(`[${index}]: unknown action: ${sourceAction}`)
      continue
    }

    const next = {
      ...op,
      action,
    } as PendingOp & { baseline?: unknown, ifUnchangedSince?: unknown }
    // Legacy guard metadata from the previous implementation; snapshots now live in .queue.json.
    delete next.baseline
    delete next.ifUnchangedSince
    normalized.push(next)
  }

  return {
    pending: normalized,
    sourceActions,
    actionErrors,
  }
}
