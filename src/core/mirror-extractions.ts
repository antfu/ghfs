import type { PendingOp } from '../execute/types'
import type { SyncItemState } from '../types/sync-state'
import { readFile } from 'node:fs/promises'
import { hash } from 'ohash'
import { join } from 'pathe'
import { compressOps } from '../execute/compress'
import { ensureExecuteArtifacts } from '../execute/schema'
import { isRepoLabelOp } from '../execute/types'
import { readAndValidateExecuteFileWithSource, writeExecuteFile } from '../execute/validate'
import { MIRROR_COMMENTS_END, MIRROR_COMMENTS_START, MIRROR_DESCRIPTION_END, MIRROR_DESCRIPTION_START, renderIssueMarkdown } from '../sync/markdown'
import { loadSyncState } from '../sync/state'
import { writeFileEnsured } from '../utils/fs'
import { mergeMirrorFields, mirrorFieldsFromItem, parseMirrorFrontmatter, rewriteMirrorFrontmatter } from '../utils/mirror-fields'
import { normalizeReactions } from '../utils/reactions'
import { withProjectWriter } from './project-writer'

export interface MirrorSections {
  description: string
  comments: string
}

export interface MirrorExtractionCandidate {
  id: string
  number: number
  action: 'set-body' | 'add-comment'
  body: string
}

export interface MirrorEditAnalysis {
  candidates: MirrorExtractionCandidate[]
  warnings: string[]
}

function between(markdown: string, startMarker: string, endMarker: string): string | undefined {
  const start = markdown.indexOf(startMarker)
  if (start < 0)
    return undefined
  const contentStart = start + startMarker.length
  const end = markdown.indexOf(endMarker, contentStart)
  if (end < 0)
    return undefined
  return markdown.slice(contentStart, end).trim()
}

export function readMirrorSections(markdown: string): MirrorSections | undefined {
  const description = between(markdown, MIRROR_DESCRIPTION_START, MIRROR_DESCRIPTION_END)
  const comments = between(markdown, MIRROR_COMMENTS_START, MIRROR_COMMENTS_END)
  if (description === undefined || comments === undefined)
    return undefined
  return { description, comments }
}

export function createMirrorBaseline(markdown: string): NonNullable<SyncItemState['mirrorBaseline']> {
  const sections = readMirrorSections(markdown)
  if (!sections)
    throw new Error('Cannot create mirror baseline without section markers')
  const fields = parseMirrorFrontmatter(markdown)
  return {
    version: 1,
    description: sections.description,
    comments: sections.comments,
    fields,
  }
}

export function applyMirrorBaseline(tracked: SyncItemState, markdown: string): void {
  tracked.mirrorBaseline = createMirrorBaseline(markdown)
}

function replaceBetween(markdown: string, startMarker: string, endMarker: string, content: string): string {
  const start = markdown.indexOf(startMarker)
  const contentStart = start + startMarker.length
  const end = markdown.indexOf(endMarker, contentStart)
  if (start < 0 || end < 0)
    throw new Error('Cannot restore mirror section without boundary markers')
  return `${markdown.slice(0, contentStart)}\n\n${content}\n\n${markdown.slice(end)}`
}

export function analyzeMirrorEdits(input: {
  number: number
  markdown: string
  baseline?: SyncItemState['mirrorBaseline']
}): MirrorEditAnalysis {
  const candidates: MirrorExtractionCandidate[] = []
  const warnings: string[] = []
  if (!input.baseline)
    return { candidates, warnings }

  const sections = readMirrorSections(input.markdown)
  if (!sections) {
    warnings.push(`mirror #${input.number}: missing section boundary markers; body/comments changes were not analyzed`)
    return { candidates, warnings }
  }

  const baselineDescription = input.baseline.description.trim()
  const currentDescription = sections.description.trim()
  if (currentDescription !== baselineDescription) {
    candidates.push({
      id: hash({ number: input.number, action: 'set-body', body: currentDescription }),
      number: input.number,
      action: 'set-body',
      body: currentDescription,
    })
  }

  const baselineComments = input.baseline.comments.trim()
  const currentComments = sections.comments.trim()
  if (currentComments !== baselineComments) {
    const baselineEmpty = baselineComments === '_No comments._' || baselineComments === ''
    if (currentComments.startsWith(baselineComments) && !baselineEmpty) {
      const extra = currentComments.slice(baselineComments.length).trim()
      if (extra) {
        candidates.push({
          id: hash({ number: input.number, action: 'add-comment', body: extra }),
          number: input.number,
          action: 'add-comment',
          body: extra,
        })
      }
    }
    else if (baselineEmpty) {
      const extra = currentComments.replace(/^_No comments\._\s*/, '').trim()
      if (extra) {
        candidates.push({
          id: hash({ number: input.number, action: 'add-comment', body: extra }),
          number: input.number,
          action: 'add-comment',
          body: extra,
        })
      }
    }
    else {
      warnings.push(`mirror #${input.number}: unsupported change inside existing comments; the edit was kept and no operation was extracted`)
    }
  }

  return { candidates, warnings }
}

export function renderTrackedItemMarkdown(tracked: SyncItemState, repoSlug: string, syncedAt: string): string {
  return renderIssueMarkdown({
    repo: repoSlug,
    number: tracked.data.item.number,
    kind: tracked.data.item.kind,
    url: tracked.data.item.url,
    state: tracked.data.item.state,
    title: tracked.data.item.title,
    body: tracked.data.item.body ?? '',
    author: tracked.data.item.author ?? 'unknown',
    labels: tracked.data.item.labels,
    assignees: tracked.data.item.assignees,
    milestone: tracked.data.item.milestone,
    createdAt: tracked.data.item.createdAt,
    updatedAt: tracked.data.item.updatedAt,
    closedAt: tracked.data.item.closedAt,
    lastSyncedAt: syncedAt,
    reactions: normalizeReactions(tracked.data.item.reactions),
    comments: tracked.data.comments.map(comment => ({
      id: comment.id,
      author: comment.author ?? 'unknown',
      body: comment.body ?? '',
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      reactions: normalizeReactions(comment.reactions),
    })),
    pr: tracked.data.pull,
  })
}

export function mergeLocalMirrorMarkdown(input: {
  repoSlug: string
  localMarkdown: string
  baseTracked: SyncItemState
  remoteTracked: SyncItemState
  baseline: NonNullable<SyncItemState['mirrorBaseline']>
  syncedAt: string
}): { markdown: string, baseline: NonNullable<SyncItemState['mirrorBaseline']> } | undefined {
  const localFields = parseMirrorFrontmatter(input.localMarkdown)
  const localSections = readMirrorSections(input.localMarkdown)
  if (!localFields || !localSections)
    return undefined

  const remoteCanonical = renderTrackedItemMarkdown(input.remoteTracked, input.repoSlug, input.syncedAt)
  const remoteSections = readMirrorSections(remoteCanonical)
  if (!remoteSections)
    return undefined

  const baseFields = input.baseline.fields ?? mirrorFieldsFromItem(input.baseTracked.data.item)
  const remoteFields = mirrorFieldsFromItem(input.remoteTracked.data.item)
  const mergedFields = mergeMirrorFields(baseFields, localFields, remoteFields)
  const mergedTracked: SyncItemState = {
    ...input.remoteTracked,
    data: {
      ...input.remoteTracked.data,
      item: {
        ...input.remoteTracked.data.item,
        ...mergedFields,
      },
    },
  }
  let markdown = renderTrackedItemMarkdown(mergedTracked, input.repoSlug, input.syncedAt)

  const localDescription = localSections.description.trim()
  const baselineDescription = input.baseline.description.trim()
  const remoteDescription = remoteSections.description.trim()
  if (localDescription !== baselineDescription && localDescription !== remoteDescription)
    markdown = replaceBetween(markdown, MIRROR_DESCRIPTION_START, MIRROR_DESCRIPTION_END, localDescription)

  const localComments = localSections.comments.trim()
  const baselineComments = input.baseline.comments.trim()
  const remoteComments = remoteSections.comments.trim()
  if (localComments !== baselineComments && localComments !== remoteComments)
    markdown = replaceBetween(markdown, MIRROR_COMMENTS_START, MIRROR_COMMENTS_END, localComments)

  return {
    markdown,
    baseline: createMirrorBaseline(remoteCanonical),
  }
}

export async function confirmMirrorExtraction(options: {
  storageDirAbsolute: string
  executeFilePath: string
  candidate: MirrorExtractionCandidate
  repo?: string
}): Promise<void> {
  const { storageDirAbsolute, executeFilePath, candidate } = options
  await withProjectWriter(storageDirAbsolute, async () => {
    const syncState = await loadSyncState(storageDirAbsolute)
    const tracked = syncState.items[String(candidate.number)]
    if (!tracked)
      throw new Error(`No tracked item #${candidate.number} for mirror extraction`)

    const markdownPath = join(storageDirAbsolute, tracked.filePath)
    const markdown = await readFile(markdownPath, 'utf8')
    const analysis = analyzeMirrorEdits({
      number: candidate.number,
      markdown,
      baseline: tracked.mirrorBaseline,
    })
    if (!analysis.candidates.some(item => item.id === candidate.id))
      throw new Error(`Mirror extraction candidate is no longer valid: ${candidate.id}`)

    await ensureExecuteArtifacts(executeFilePath)
    const current = await readAndValidateExecuteFileWithSource(executeFilePath)
    const queuedOp = {
      action: candidate.action,
      number: candidate.number,
      body: candidate.body,
    } as const
    const next = compressOps([
      ...current.ops,
      queuedOp,
    ])
    await writeExecuteFile(executeFilePath, next)

    if (!tracked.mirrorBaseline)
      throw new Error('Cannot restore mirror section without a baseline')
    const restored = candidate.action === 'set-body'
      ? replaceBetween(markdown, MIRROR_DESCRIPTION_START, MIRROR_DESCRIPTION_END, tracked.mirrorBaseline.description)
      : replaceBetween(markdown, MIRROR_COMMENTS_START, MIRROR_COMMENTS_END, tracked.mirrorBaseline.comments)
    await writeFileEnsured(markdownPath, restored)
  })
}

export async function discardMirrorExtraction(options: {
  storageDirAbsolute: string
  candidate: MirrorExtractionCandidate
}): Promise<void> {
  const { storageDirAbsolute, candidate } = options
  await withProjectWriter(storageDirAbsolute, async () => {
    const syncState = await loadSyncState(storageDirAbsolute)
    const tracked = syncState.items[String(candidate.number)]
    if (!tracked)
      throw new Error(`No tracked item #${candidate.number} for mirror extraction`)
    const markdownPath = join(storageDirAbsolute, tracked.filePath)
    const markdown = await readFile(markdownPath, 'utf8')
    const analysis = analyzeMirrorEdits({
      number: candidate.number,
      markdown,
      baseline: tracked.mirrorBaseline,
    })
    if (!analysis.candidates.some(item => item.id === candidate.id))
      throw new Error(`Mirror extraction candidate is no longer valid: ${candidate.id}`)
    if (!tracked.mirrorBaseline)
      throw new Error('Cannot restore mirror section without a baseline')
    const restored = candidate.action === 'set-body'
      ? replaceBetween(markdown, MIRROR_DESCRIPTION_START, MIRROR_DESCRIPTION_END, tracked.mirrorBaseline.description)
      : replaceBetween(markdown, MIRROR_COMMENTS_START, MIRROR_COMMENTS_END, tracked.mirrorBaseline.comments)
    await writeFileEnsured(markdownPath, restored)
  })
}

/**
 * Discard a mirror-sourced operation by restoring the markdown it came from
 * back to the tracked remote state for that field / section.
 */
export async function restoreMirrorMarkdownForOp(options: {
  storageDirAbsolute: string
  op: PendingOp
}): Promise<boolean> {
  const { storageDirAbsolute, op } = options
  if (isRepoLabelOp(op))
    return false
  const syncState = await loadSyncState(storageDirAbsolute)
  const tracked = syncState.items[String(op.number)]
  if (!tracked)
    return false
  const markdownPath = join(storageDirAbsolute, tracked.filePath)
  const raw = await readFile(markdownPath, 'utf8')

  if (op.action === 'set-body' || op.action === 'add-comment') {
    const baseline = tracked.mirrorBaseline
    if (!baseline)
      return false
    const restored = op.action === 'set-body'
      ? replaceBetween(raw, MIRROR_DESCRIPTION_START, MIRROR_DESCRIPTION_END, baseline.description)
      : replaceBetween(raw, MIRROR_COMMENTS_START, MIRROR_COMMENTS_END, baseline.comments)
    await writeFileEnsured(markdownPath, restored)
    return true
  }

  const item = tracked.data.item
  const updates: Record<string, unknown> = {}
  switch (op.action) {
    case 'set-title':
      updates.title = item.title
      break
    case 'close':
    case 'reopen':
      updates.state = item.state
      break
    case 'add-labels':
    case 'remove-labels':
    case 'set-labels':
      updates.labels = [...item.labels]
      updates.tags = undefined
      break
    case 'add-assignees':
    case 'remove-assignees':
    case 'set-assignees':
      updates.assignees = [...item.assignees]
      break
    case 'set-milestone':
    case 'clear-milestone':
      updates.milestone = item.milestone
      break
    default:
      return false
  }
  const next = rewriteMirrorFrontmatter(raw, updates)
  if (!next)
    return false
  await writeFileEnsured(markdownPath, next)
  return true
}
