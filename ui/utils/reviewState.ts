import type { ProviderReviewDecision, ProviderReviewState } from '../../src/types/provider'

export interface ReviewBadgeStyle {
  color: string
  icon: string
  label: string
}

export interface ReviewDecisionBadgeStyle extends ReviewBadgeStyle {
  shortLabel: string
}

export interface ReviewTimelineStyle {
  border: string
  icon: string
  color: string
  label: string
}

const REVIEW_STATE_BADGES: Record<ProviderReviewState, ReviewBadgeStyle> = {
  approved: {
    color: 'green',
    icon: 'i-octicon-check-circle-fill-16',
    label: 'Approved',
  },
  changes_requested: {
    color: 'red',
    icon: 'i-octicon-file-diff-16',
    label: 'Changes requested',
  },
  commented: {
    color: 'neutral',
    icon: 'i-octicon-comment-16',
    label: 'Commented',
  },
  dismissed: {
    color: 'gray',
    icon: 'i-octicon-x-16',
    label: 'Dismissed',
  },
  pending: {
    color: 'yellow',
    icon: 'i-octicon-hourglass-16',
    label: 'Pending',
  },
}

const REVIEW_DECISION_BADGES: Record<ProviderReviewDecision, ReviewDecisionBadgeStyle> = {
  approved: {
    ...REVIEW_STATE_BADGES.approved,
    shortLabel: 'Approved',
  },
  changes_requested: {
    ...REVIEW_STATE_BADGES.changes_requested,
    shortLabel: 'Changes',
  },
  review_required: {
    color: 'yellow',
    icon: 'i-octicon-eye-16',
    label: 'Review required',
    shortLabel: 'Review',
  },
}

export function reviewDecisionBadge(decision: ProviderReviewDecision | null | undefined): ReviewDecisionBadgeStyle | null {
  if (!decision)
    return null
  return REVIEW_DECISION_BADGES[decision] ?? null
}

export function reviewerBadge(state: ProviderReviewState | string): ReviewBadgeStyle {
  return REVIEW_STATE_BADGES[state as ProviderReviewState] ?? {
    color: 'neutral',
    icon: REVIEW_STATE_BADGES.commented.icon,
    label: state,
  }
}

export function reviewTimelineStyle(state: ProviderReviewState | string): ReviewTimelineStyle {
  if (state === 'approved') {
    return {
      border: 'border-green-500/40',
      icon: REVIEW_STATE_BADGES.approved.icon,
      color: 'color-green-600 dark:color-green-500',
      label: 'approved these changes',
    }
  }
  if (state === 'changes_requested') {
    return {
      border: 'border-red-500/40',
      icon: REVIEW_STATE_BADGES.changes_requested.icon,
      color: 'color-red-600 dark:color-red-500',
      label: 'requested changes',
    }
  }
  if (state === 'dismissed') {
    return {
      border: 'border-neutral-500/40',
      icon: REVIEW_STATE_BADGES.dismissed.icon,
      color: 'color-neutral-500 dark:color-neutral-400',
      label: 'dismissed a review',
    }
  }
  return {
    border: 'border-blue-500/40',
    icon: REVIEW_STATE_BADGES.commented.icon,
    color: 'color-blue-600 dark:color-blue-500',
    label: 'reviewed',
  }
}
