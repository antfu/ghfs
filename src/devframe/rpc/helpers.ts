import type { ExecuteTriggerOptions, InitialPayload, RepoMeta, SyncTriggerOptions } from '../../server/types'
import type { SyncSummary } from '../../sync/contracts'
import type { ExecutionResult } from '../../types/execution'
import type { ProjectContext, ProjectRegistry } from '../project-context'
import type { ProjectInitialPayload, ProjectSummary } from './types'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { isAbsolute, join, resolve } from 'pathe'
import { resolveAiSettings } from '../../ai/runtime'
import { operationSignature } from '../../core/operations'
import { withProjectWriter } from '../../core/project-writer'
import { executePendingChanges } from '../../execute'
import { planPostRunSync } from '../../execute/post-run'
import { diagnostics } from '../../logger'
import { GHFS_VERSION } from '../../meta'
import { forceSyncStorage } from '../../server/force-sync'
import { loadObservedQueueState } from '../../server/queue-reader'
import { clearQueue } from '../../server/queue-writer'
import { loadRepoTemplates } from '../../server/repo-templates'
import { loadUiState } from '../../server/ui-state'
import { appendExecutionResult, syncRepository } from '../../sync'
import { isCreatedToday } from '../../sync/activity'
import { getEffectiveUpdatedAt } from '../../sync/effective-updated'
import { loadRepoSnapshot } from '../../sync/repo-snapshot'
import { loadSyncState } from '../../sync/state'

/** Process-wide lock for `triggerSync`: prevents concurrent sync per project. */
export const syncRunning = new Set<string>()

/** Process-wide lock for `executeQueue`: prevents concurrent execute per project. */
export const executeRunning = new Set<string>()

export function notFound(projectId: string): never {
  throw diagnostics.GHFS0206({ detail: `Project not found: ${projectId}` })
}

export function requireProject(registry: ProjectRegistry, projectId: string): ProjectContext {
  const ctx = registry.getProject(projectId)
  if (!ctx)
    notFound(projectId)
  return ctx
}

export async function buildRepoMeta(ctx: ProjectContext): Promise<RepoMeta> {
  const syncState = await loadSyncState(ctx.storageDirAbsolute)
  let hasToken = false
  try {
    const token = await ctx.getToken()
    hasToken = Boolean(token)
  }
  catch {
    hasToken = false
  }
  return {
    repo: ctx.repo,
    storageDir: ctx.config.directory,
    projectPath: ctx.path,
    ghfsVersion: GHFS_VERSION,
    lastSyncedAt: syncState.lastSyncedAt,
    lastSince: syncState.lastSince,
    hasToken,
    hasAi: Boolean((await resolveAiSettings(ctx.config.ai)).apiKey),
  }
}

export interface SummarizeProjectOptions {
  /** Whether the user has hidden this project from the hub. */
  excluded?: boolean
}

export async function summarizeProject(ctx: ProjectContext, options: SummarizeProjectOptions = {}): Promise<ProjectSummary> {
  const [repo, syncState, snapshot] = await Promise.all([
    buildRepoMeta(ctx),
    loadSyncState(ctx.storageDirAbsolute),
    loadRepoSnapshot(ctx.storageDirAbsolute),
  ])
  let openIssues = 0
  let openPulls = 0
  let newIssuesToday = 0
  let newPullsToday = 0
  let lastActivityAt: string | undefined
  for (const item of Object.values(syncState.items)) {
    const updatedAt = getEffectiveUpdatedAt(item, ctx.config.bots)
    if (updatedAt && (!lastActivityAt || updatedAt > lastActivityAt))
      lastActivityAt = updatedAt
    if (isCreatedToday(item.data.item.createdAt)) {
      if (item.kind === 'issue')
        newIssuesToday += 1
      else
        newPullsToday += 1
    }
    if (item.state !== 'open')
      continue
    if (item.kind === 'issue')
      openIssues += 1
    else
      openPulls += 1
  }
  const labels = (snapshot?.labels ?? []).map(label => ({
    name: label.name,
    color: label.color,
    description: label.description,
  }))
  return {
    id: ctx.id,
    path: ctx.path,
    name: ctx.name,
    repo: repo.repo,
    storageDir: repo.storageDir,
    hasToken: repo.hasToken,
    itemCount: Object.keys(syncState.items).length,
    openIssues,
    openPulls,
    newIssuesToday,
    newPullsToday,
    lastSyncedAt: syncState.lastSyncedAt,
    lastActivityAt,
    labels,
    excluded: options.excluded ?? false,
  }
}

export async function buildInitialPayload(ctx: ProjectContext): Promise<ProjectInitialPayload> {
  const [repo, syncState, queue, uiState, snapshot, repoTemplates] = await Promise.all([
    buildRepoMeta(ctx),
    loadSyncState(ctx.storageDirAbsolute),
    loadObservedQueueState({
      storageDirAbsolute: ctx.storageDirAbsolute,
      executeFilePath: ctx.executeFilePath,
    }),
    loadUiState(ctx.storageDirAbsolute),
    loadRepoSnapshot(ctx.storageDirAbsolute),
    loadRepoTemplates(ctx.path, ctx.storageDirAbsolute).catch(() => ({
      templates: [],
      warnings: [],
      mtimeMs: null,
      sourcePath: join(ctx.path, '.github', 'replies.yml'),
    })),
  ])

  const repositoryLabels = (snapshot?.labels ?? []).map(label => ({
    name: label.name,
    color: label.color,
    description: label.description,
  }))

  let currentUser: InitialPayload['currentUser'] = null
  const override = uiState.userOverride
  let fetched: InitialPayload['currentUser'] = null
  try {
    const provider = await ctx.getProvider()
    const user = await provider?.fetchAuthenticatedUser()
    if (user)
      fetched = { login: user.login, name: user.name, avatarUrl: user.avatarUrl }
  }
  catch {
    fetched = null
  }
  if (override || fetched) {
    const login = override?.login ?? fetched?.login
    if (login) {
      currentUser = {
        login,
        name: override?.name ?? fetched?.name ?? null,
        avatarUrl: override?.avatarUrl ?? fetched?.avatarUrl ?? `https://avatars.githubusercontent.com/${login}`,
      }
    }
  }

  const repoSettings = snapshot?.repository
    ? {
        allowMergeCommit: snapshot.repository.allow_merge_commit ?? true,
        allowSquashMerge: snapshot.repository.allow_squash_merge ?? true,
        allowRebaseMerge: snapshot.repository.allow_rebase_merge ?? true,
        mergeQueueEnabled: snapshot.repository.merge_queue_enabled ?? null,
      }
    : undefined

  return {
    projectId: ctx.id,
    repo,
    syncState,
    queue,
    remote: ctx.poller.getCurrent(),
    recentExecutions: syncState.executions ?? [],
    uiState,
    repositoryLabels,
    currentUser,
    bots: ctx.config.bots,
    repoTemplates,
    ...(repoSettings ? { repoSettings } : {}),
  }
}

export async function getPullPatch(ctx: ProjectContext, number: number): Promise<string | null> {
  const syncState = await loadSyncState(ctx.storageDirAbsolute)
  const tracked = syncState.items[String(number)]
  if (!tracked?.patchPath)
    return null
  try {
    return await readFile(join(ctx.storageDirAbsolute, tracked.patchPath), 'utf8')
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw err
  }
}

export async function openInEditor(ctx: ProjectContext, filePath: string): Promise<void> {
  const absolute = isAbsolute(filePath) ? filePath : resolve(ctx.storageDirAbsolute, filePath)
  const editor = process.env.EDITOR || process.env.VISUAL || 'code'
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(editor, [absolute], {
      stdio: 'ignore',
      detached: true,
    })
    child.on('error', rejectPromise)
    child.unref()
    resolvePromise()
  })
}

async function runSyncWithReporter(ctx: ProjectContext, options: SyncTriggerOptions): Promise<SyncSummary> {
  const token = await ctx.getToken()
  return syncRepository({
    config: ctx.config,
    repo: ctx.repo,
    token,
    full: options.full,
    since: options.since,
    numbers: options.numbers,
    reporter: options.silent
      ? undefined
      : {
          onStageStart(event) {
            ctx.broadcast.onSyncStageStart({ stage: event.stage, message: event.message })
          },
          onStageUpdate(event) {
            ctx.broadcast.onSyncProgress({
              stage: event.stage,
              message: event.message,
              snapshot: event.snapshot,
            })
          },
          onStageEnd(event) {
            ctx.broadcast.onSyncStageEnd({ stage: event.stage, durationMs: event.durationMs })
          },
          onComplete(event) {
            ctx.broadcast.onSyncComplete(event.summary)
          },
          onError(event) {
            const message = event.error instanceof Error ? event.error.message : String(event.error)
            ctx.broadcast.onSyncError(message)
          },
        },
  })
}

export async function triggerSync(ctx: ProjectContext, options: SyncTriggerOptions): Promise<SyncSummary> {
  if (syncRunning.has(ctx.id))
    throw diagnostics.GHFS0200()
  syncRunning.add(ctx.id)
  try {
    return await runSyncWithReporter(ctx, options)
  }
  finally {
    syncRunning.delete(ctx.id)
  }
}

export async function forceSync(ctx: ProjectContext): Promise<SyncSummary> {
  if (syncRunning.has(ctx.id))
    throw diagnostics.GHFS0200()
  if (executeRunning.has(ctx.id))
    throw diagnostics.GHFS0201()
  syncRunning.add(ctx.id)
  try {
    return await withProjectWriter(ctx.storageDirAbsolute, async () => {
      await clearQueue({
        storageDirAbsolute: ctx.storageDirAbsolute,
        executeFilePath: ctx.executeFilePath,
      })
      await forceSyncStorage(ctx.storageDirAbsolute)
      return runSyncWithReporter(ctx, { full: true })
    })
  }
  finally {
    syncRunning.delete(ctx.id)
  }
}

export async function executeQueue(ctx: ProjectContext, options: ExecuteTriggerOptions): Promise<ExecutionResult> {
  if (executeRunning.has(ctx.id))
    throw diagnostics.GHFS0201()
  executeRunning.add(ctx.id)
  try {
    return await withProjectWriter(ctx.storageDirAbsolute, async () => {
      const token = await ctx.getToken()
      const selectedIndexes = await resolveSelectedIndexes(ctx, options.entryIds)
      let conflictDecisions: Record<string, 'discard' | 'keep' | 'continue' | 'skip'> | undefined
      if (options.conflictDecisions && Object.keys(options.conflictDecisions).length > 0) {
        const queue = await loadObservedQueueState({
          storageDirAbsolute: ctx.storageDirAbsolute,
          executeFilePath: ctx.executeFilePath,
        })
        const bySignature: Record<string, 'discard' | 'keep' | 'continue' | 'skip'> = {}
        for (const entry of queue.entries) {
          const decision = options.conflictDecisions[entry.id]
          if (decision)
            bySignature[operationSignature(entry.op)] = decision
        }
        conflictDecisions = bySignature
      }
      ctx.broadcast.onExecuteStart({ planned: selectedIndexes?.length ?? -1 })
      const result = await executePendingChanges({
        config: ctx.config,
        repo: ctx.repo,
        token,
        executeFilePath: ctx.executeFilePath,
        apply: true,
        nonInteractive: true,
        selectedIndexes,
        conflictDecisions,
        reporter: {
          onStart(event) {
            ctx.broadcast.onExecuteStart({ planned: event.planned })
          },
          onProgress(event) {
            ctx.broadcast.onExecuteProgress({
              completed: event.completed,
              planned: event.planned,
              applied: event.applied,
              failed: event.failed,
              detail: event.detail,
            })
          },
          onComplete(event) {
            ctx.broadcast.onExecuteComplete(event.result)
          },
          onError(event) {
            const message = event.error instanceof Error ? event.error.message : String(event.error)
            ctx.broadcast.onExecuteError(message)
          },
        },
      })

      try {
        await appendExecutionResult(ctx.storageDirAbsolute, result)
        const syncState = await loadSyncState(ctx.storageDirAbsolute)
        const syncPlan = planPostRunSync(result, syncState)
        if (syncPlan.numbers.length > 0 || syncPlan.refreshRepository)
          await runSyncWithReporter(ctx, { numbers: syncPlan.numbers })
      }
      catch (syncError) {
        const message = syncError instanceof Error ? syncError.message : String(syncError)
        ctx.broadcast.onSyncError(message)
      }

      return result
    })
  }
  finally {
    executeRunning.delete(ctx.id)
  }
}

async function resolveSelectedIndexes(
  ctx: ProjectContext,
  entryIds: string[] | undefined,
): Promise<number[] | undefined> {
  if (!entryIds || entryIds.length === 0)
    return undefined
  const queue = await loadObservedQueueState({
    storageDirAbsolute: ctx.storageDirAbsolute,
    executeFilePath: ctx.executeFilePath,
  })
  const ids = new Set(entryIds)
  const indexes: number[] = []
  queue.entries.forEach((entry, globalIndex) => {
    if (ids.has(entry.id))
      indexes.push(globalIndex)
  })
  return indexes
}
