import type { IssueState } from '../types'
import type { IssueCandidates, SyncContext } from './sync-repository-types'
import { shouldSyncIssue } from './sync-repository-utils'

export async function fetchIssueCandidatesByPagination(context: SyncContext, since: string | undefined): Promise<IssueCandidates> {
  // An item can move from the open listing to the closed one between passes;
  // keep the later entry so it is not also prepared as an open candidate.
  const issuesByNumber = new Map<number, IssueCandidates['issues'][number]>()
  let scanned = 0
  // The open set is only complete without a `since` cursor, so it can only drive
  // the "missing open item" prune on a full sync.
  const allOpenNumbers = context.config.sync.closed === false && !since ? new Set<number>() : undefined

  for (const state of resolvePaginationStates(context.config.sync.closed, since)) {
    for await (const page of context.provider.paginateItems({ state, since })) {
      for (const issue of page) {
        if (!shouldSyncIssue(context.config.sync, issue))
          continue
        scanned += 1
        issuesByNumber.set(issue.number, issue)
        if (state === 'open' && allOpenNumbers)
          allOpenNumbers.add(issue.number)
      }
    }
  }

  return {
    issues: [...issuesByNumber.values()],
    scanned,
    allOpenNumbers,
  }
}

/**
 * `closed: false` mirrors open items only, so an incremental sync has to list
 * the items closed since the cursor as well. Otherwise they stay in the mirror
 * (and in the UI) marked as open until something refreshes them one by one.
 */
function resolvePaginationStates(closed: boolean, since: string | undefined): Array<IssueState | 'all'> {
  if (closed)
    return ['all']
  return since ? ['open', 'closed'] : ['open']
}

export async function fetchIssueCandidatesByNumbers(context: SyncContext, numbers: number[]): Promise<IssueCandidates> {
  const issues = (await context.provider.fetchItemsByNumbers(numbers))
    .filter(issue => shouldSyncIssue(context.config.sync, issue))
  return {
    issues,
    scanned: issues.length,
  }
}
