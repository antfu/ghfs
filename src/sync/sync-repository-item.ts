import type { ProviderItem, SyncItemState } from '../types'
import type { ItemSyncStats, PatchPlan, PreparedIssueCandidate, SyncContext } from './sync-repository-types'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'pathe'
import { CLOSED_DIR_NAME, ISSUE_DIR_NAME, PULL_DIR_NAME } from '../constants'
import { applyMirrorBaseline, mergeLocalMirrorMarkdown, readMirrorSections, renderTrackedItemMarkdown } from '../core/mirror-extractions'
import { diagnostics } from '../logger'
import { formatIssueNumber } from '../utils/format'
import { movePath, pathExists, removePatchIfExists, removePath, writeFileEnsured } from '../utils/fs'
import { parseMirrorFrontmatter, readMirrorMarkdownTimestamp } from '../utils/mirror-fields'
import {
  getExistingMarkdownPaths,
  moveMarkdownByState,
  resolveIssuePaths,
  resolveMoveSourcePath,
  updateTrackedItem,
} from './sync-repository-storage'
import { relativeToStorage, resolvePatchPlan, shouldDropUntrackedClosedItem, shouldSyncPrDetails } from './sync-repository-utils'

type LocalMarkdownInspection
  = | { mode: 'missing' | 'unchanged' }
    | { mode: 'merge' | 'preserve', markdown: string }

async function inspectLocalMarkdown(context: SyncContext, tracked: SyncItemState): Promise<LocalMarkdownInspection> {
  const markdownPath = join(context.storageDirAbsolute, tracked.filePath)
  if (!await pathExists(markdownPath))
    return { mode: 'missing' }
  const local = await readFile(markdownPath, 'utf8')
  const syncedAt = readMirrorMarkdownTimestamp(local) ?? tracked.lastSyncedAt
  const expected = renderTrackedItemMarkdown(tracked, context.repoSlug, syncedAt)
  if (local === expected)
    return { mode: 'unchanged' }
  if (parseMirrorFrontmatter(local) && readMirrorSections(local))
    return { mode: 'merge', markdown: local }
  return { mode: 'preserve', markdown: local }
}

export async function prepareIssueCandidateSync(context: SyncContext, issue: ProviderItem): Promise<PreparedIssueCandidate> {
  const number = issue.number
  const kind = issue.kind
  const state = issue.state
  const tracked = context.syncState.items[String(number)]
  const previousBaseline = tracked?.mirrorBaseline
  const inspection = tracked?.mirrorBaseline ? await inspectLocalMarkdown(context, tracked) : undefined
  const paths = await resolveIssuePaths(context.storageDirAbsolute, kind, number, issue.title, state, tracked?.filePath)

  const patchPlan = resolvePatchPlan(context.config.sync.patches, kind, state)

  if (state === 'closed' && context.config.sync.closed === false) {
    delete context.syncState.items[String(number)]
    return {
      number,
      kind,
      state,
      action: 'remove',
      paths,
      patchPlan,
    }
  }

  if (shouldDropUntrackedClosedItem(context.config.sync, state, paths.hasLocalFile)) {
    delete context.syncState.items[String(number)]
    return {
      number,
      kind,
      state,
      action: 'remove',
      paths,
      patchPlan,
    }
  }

  const needsDetails = shouldSyncPrDetails(context.config.sync, kind, state)
  const hasCanonicalData = Boolean(
    tracked?.data
    && (kind !== 'pull' || tracked.data.pull)
    && (!needsDetails || (tracked.data.timeline && (kind !== 'pull' || (tracked.data.commits && tracked.data.reviewComments)))),
  )
  const shouldRefetch = !tracked || tracked.lastUpdatedAt !== issue.updatedAt || !hasCanonicalData

  let data: SyncItemState['data']
  let shouldWrite = shouldRefetch
  if (shouldRefetch) {
    data = await fetchCanonicalData(context, issue)
  }
  else if (kind === 'pull' && tracked && tracked.data.pull && !Array.isArray(tracked.data.pull.reviewerStates)) {
    const pull = await context.provider.fetchPullMetadata(number)
    data = { ...tracked.data, pull }
    shouldWrite = true
  }
  else {
    data = tracked!.data
  }

  updateTrackedItem(
    context,
    number,
    kind,
    state,
    issue.updatedAt,
    paths.targetPath,
    patchPlan.shouldWritePatch ? paths.patchPath : undefined,
    data,
  )
  if (previousBaseline)
    context.syncState.items[String(number)]!.mirrorBaseline = previousBaseline

  const resolvedAction = resolveSyncAction(shouldWrite, paths, state)
  if (inspection?.mode === 'preserve') {
    return {
      number,
      kind,
      state,
      action: resolvedAction !== 'remove' ? 'skip' : resolvedAction,
      paths,
      patchPlan,
    }
  }

  const remoteTracked = context.syncState.items[String(number)]
  if (inspection?.mode === 'merge' && previousBaseline && tracked && remoteTracked && resolvedAction !== 'remove' && resolvedAction !== 'skip') {
    const merged = mergeLocalMirrorMarkdown({
      repoSlug: context.repoSlug,
      localMarkdown: inspection.markdown,
      baseTracked: tracked,
      remoteTracked,
      baseline: previousBaseline,
      syncedAt: context.syncedAt,
    })
    if (!merged) {
      return {
        number,
        kind,
        state,
        action: 'skip',
        paths,
        patchPlan,
      }
    }
    return {
      number,
      kind,
      state,
      action: resolvedAction,
      paths,
      patchPlan,
      mergedMarkdown: merged.markdown,
      mirrorBaseline: merged.baseline,
    }
  }

  return {
    number,
    kind,
    state,
    action: resolvedAction,
    paths,
    patchPlan,
  }
}

export async function materializePreparedIssue(context: SyncContext, candidate: PreparedIssueCandidate): Promise<ItemSyncStats> {
  const { number, kind, state, action, patchPlan, paths } = candidate

  if (action === 'remove') {
    for (const markdownPath of getExistingMarkdownPaths(paths))
      await removePath(markdownPath)

    let patchesDeleted = 0
    if (kind === 'pull')
      patchesDeleted += await removePatchIfExists(context.storageDirAbsolute, number)

    return {
      kind,
      action,
      skipped: 0,
      written: 0,
      moved: 0,
      patchesWritten: 0,
      patchesDeleted,
    }
  }

  if (action === 'skip') {
    let patchesDeleted = 0
    if (patchPlan.shouldDeletePatch)
      patchesDeleted += await removePatchIfExists(context.storageDirAbsolute, number)
    return {
      kind,
      action,
      skipped: 1,
      written: 0,
      moved: 0,
      patchesWritten: 0,
      patchesDeleted,
    }
  }

  const tracked = context.syncState.items[String(number)]
  if (!tracked) {
    throw diagnostics.GHFS0401({
      issue: formatIssueNumber(number, { repo: context.repoSlug, kind }),
    })
  }

  const markdown = candidate.mergedMarkdown ?? buildTrackedMarkdown(context, tracked)
  if (candidate.mergedMarkdown && candidate.mirrorBaseline)
    tracked.mirrorBaseline = candidate.mirrorBaseline

  const moved = await moveMarkdownByState(paths, state)
  await writeFileEnsured(paths.targetPath, markdown)

  const patchStats = await syncPatchByPlan(context, number, paths.patchPath, patchPlan)

  return {
    kind,
    action,
    skipped: 0,
    written: 1,
    moved,
    patchesWritten: patchStats.patchesWritten,
    patchesDeleted: patchStats.patchesDeleted,
  }
}

export async function rematerializeTrackedMarkdown(context: SyncContext): Promise<{
  processed: number
  written: number
  moved: number
}> {
  let processed = 0
  let written = 0
  let moved = 0

  for (const tracked of Object.values(context.syncState.items)) {
    const paths = await resolveIssuePaths(
      context.storageDirAbsolute,
      tracked.kind,
      tracked.number,
      tracked.data.item.title,
      tracked.state,
      tracked.filePath,
    )

    processed += 1
    if (tracked.mirrorBaseline) {
      const inspection = await inspectLocalMarkdown(context, tracked)
      if (inspection.mode === 'merge' || inspection.mode === 'preserve')
        continue
    }

    moved += await moveMarkdownByState(paths, tracked.state)
    await writeFileEnsured(paths.targetPath, buildTrackedMarkdown(context, tracked))

    tracked.filePath = relativeToStorage(context.storageDirAbsolute, paths.targetPath)
    tracked.lastSyncedAt = context.syncedAt

    written += 1
  }

  return {
    processed,
    written,
    moved,
  }
}

export async function reconcileMarkdownFilesByScan(context: SyncContext): Promise<{
  written: number
  moved: number
}> {
  let written = 0
  let moved = 0
  const expectedPaths = new Set<string>()

  for (const tracked of Object.values(context.syncState.items)) {
    const paths = await resolveIssuePaths(
      context.storageDirAbsolute,
      tracked.kind,
      tracked.number,
      tracked.data.item.title,
      tracked.state,
      tracked.filePath,
    )

    expectedPaths.add(paths.targetPath)

    const movedByState = !paths.hasTargetFile
      ? await moveMarkdownByState(paths, tracked.state)
      : 0

    let changed = movedByState > 0
    if (!await pathExists(paths.targetPath)) {
      await writeFileEnsured(paths.targetPath, buildTrackedMarkdown(context, tracked))
      written += 1
      changed = true
    }

    tracked.filePath = relativeToStorage(context.storageDirAbsolute, paths.targetPath)
    if (changed)
      tracked.lastSyncedAt = context.syncedAt

    moved += movedByState
  }

  moved += await moveExtraMarkdownFilesToClosed(context.storageDirAbsolute, expectedPaths)
  return {
    written,
    moved,
  }
}

function resolveSyncAction(shouldRefetch: boolean, paths: PreparedIssueCandidate['paths'], state: 'open' | 'closed'): PreparedIssueCandidate['action'] {
  if (shouldRefetch)
    return 'refetch'
  if (paths.hasTargetFile)
    return 'skip'
  if (resolveMoveSourcePath(paths, state))
    return 'move'
  return 'create'
}

async function fetchCanonicalData(context: SyncContext, issue: ProviderItem) {
  const includeDetails = shouldSyncPrDetails(context.config.sync, issue.kind, issue.state)
  const [comments, pull, commits, timeline, reviewComments] = await Promise.all([
    context.provider.fetchComments(issue.number),
    issue.kind === 'pull'
      ? context.provider.fetchPullMetadata(issue.number)
      : Promise.resolve(undefined),
    issue.kind === 'pull' && includeDetails
      ? context.provider.fetchPullCommits(issue.number)
      : Promise.resolve(undefined),
    includeDetails
      ? context.provider.fetchTimeline(issue.number)
      : Promise.resolve(undefined),
    issue.kind === 'pull' && includeDetails
      ? context.provider.fetchReviewComments(issue.number)
      : Promise.resolve(undefined),
  ])
  return {
    item: issue,
    comments,
    pull,
    commits,
    timeline,
    reviewComments,
  }
}

async function syncPatchByPlan(
  context: SyncContext,
  number: number,
  patchPath: string,
  patchPlan: PatchPlan,
): Promise<Pick<ItemSyncStats, 'patchesWritten' | 'patchesDeleted'>> {
  let patchesWritten = 0
  let patchesDeleted = 0

  if (patchPlan.shouldWritePatch) {
    const patch = await context.provider.fetchPullPatch(number)
    await removePatchIfExists(context.storageDirAbsolute, number)
    await writeFileEnsured(patchPath, patch)
    patchesWritten += 1
  }

  if (patchPlan.shouldDeletePatch)
    patchesDeleted += await removePatchIfExists(context.storageDirAbsolute, number)

  return {
    patchesWritten,
    patchesDeleted,
  }
}

function buildTrackedMarkdown(context: SyncContext, tracked: SyncItemState): string {
  const markdown = renderTrackedItemMarkdown(tracked, context.repoSlug, context.syncedAt)
  applyMirrorBaseline(tracked, markdown)
  return markdown
}

async function moveExtraMarkdownFilesToClosed(storageDirAbsolute: string, expectedPaths: Set<string>): Promise<number> {
  let moved = 0
  moved += await moveOpenMarkdownFilesToClosed(join(storageDirAbsolute, ISSUE_DIR_NAME), expectedPaths)
  moved += await moveOpenMarkdownFilesToClosed(join(storageDirAbsolute, PULL_DIR_NAME), expectedPaths)
  return moved
}

async function moveOpenMarkdownFilesToClosed(kindDirAbsolute: string, expectedPaths: Set<string>): Promise<number> {
  let moved = 0
  const openFiles = await listOpenMarkdownFiles(kindDirAbsolute)
  const closedDirAbsolute = join(kindDirAbsolute, CLOSED_DIR_NAME)

  for (const markdownPath of openFiles) {
    if (expectedPaths.has(markdownPath))
      continue

    const targetPath = await resolveUniqueClosedTarget(closedDirAbsolute, basename(markdownPath))
    await movePath(markdownPath, targetPath)
    moved += 1
  }

  return moved
}

async function listOpenMarkdownFiles(kindDirAbsolute: string): Promise<string[]> {
  try {
    const entries = await readdir(kindDirAbsolute, { withFileTypes: true, encoding: 'utf8' })
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
      .map(entry => join(kindDirAbsolute, entry.name))
  }
  catch {
    return []
  }
}

async function resolveUniqueClosedTarget(closedDirAbsolute: string, fileName: string): Promise<string> {
  const baseName = fileName.replace(/\.md$/i, '')
  let candidate = join(closedDirAbsolute, fileName)
  let index = 1

  while (await pathExists(candidate)) {
    candidate = join(closedDirAbsolute, `${baseName}-extra-${index}.md`)
    index += 1
  }

  return candidate
}
