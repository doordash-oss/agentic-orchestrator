/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Pure presentation model for the refactor pass workspace. Everything here is
 * derived from the parent snapshot, the child snapshot, and the server action
 * catalogue — the custody strip, the pass state sentence, and the contextual
 * action set never invent availability the server did not grant.
 */
import {
  isPendingReviewStatus,
  type ErrorReference,
  type FeatureSnapshot,
  type RelationshipChildView,
  type ReviewFeedbackCommentView,
} from '../../../../shared/ipc';
import type { CanonicalError } from '../../../../shared/api/parse';
import { actionById, displayStatusLabel, isReadyToStart } from '../featureView';
import { defined } from '../../../../shared/defined';

type PassStateId =
  | 'setup'
  | 'setup-failed'
  | 'created'
  | 'ready'
  | 'waiting'
  | 'working'
  | 'review'
  | 'interrupted'
  | 'failed'
  | 'final-reviewing'
  | 'review-passed'
  | 'integrating'
  | 'integration-attention'
  | 'closing'
  | 'merged'
  | 'closed';

interface PassState {
  id: PassStateId;
  /** One sentence under the pass name: what is happening and what comes next. */
  sentence: string;
  tone: 'quiet' | 'live' | 'attention' | 'danger';
}

const ACTIVE_TRANSACTION_PHASES = new Set(['preparing', 'prepared', 'applying']);
const PARKED_TRANSACTION_PHASES = new Set(['attention', 'rolling_back', 'rolled_back']);

/**
 * The pass's state from server evidence alone. `openRequests` counts the
 * actionable requests this child owns (questions, help, errors — not the
 * review gate, which its status already names) so a waiting pass never reads
 * as running.
 */
export function passState(child: FeatureSnapshot, openRequests = 0): PassState {
  const transaction = child.transaction;
  const transactionPhase = transaction?.phase;
  if (transactionPhase === 'merged' || child.closeOutcome === 'completed') {
    return {
      id: 'merged',
      sentence: 'The pass is merged into the parent and closed.',
      tone: 'quiet',
    };
  }
  if (child.closeOutcome !== undefined && child.closeOutcome !== '') {
    return { id: 'closed', sentence: 'The pass is closed without merging.', tone: 'quiet' };
  }
  if (transactionPhase !== undefined && PARKED_TRANSACTION_PHASES.has(transactionPhase)) {
    // The attention card owns the parked condition: the attention phase
    // renders no sentence at all, and rollback states keep a neutral
    // progress sentence with no diagnostics.
    if (transactionPhase === 'attention') {
      return { id: 'integration-attention', sentence: '', tone: 'attention' };
    }
    return {
      id: 'integration-attention',
      sentence:
        transactionPhase === 'rolling_back'
          ? 'Integration is rolling back after a failed apply.'
          : 'Integration rolled back after a failed apply. Retry runs it again.',
      tone: 'attention',
    };
  }
  if (transactionPhase === 'applied') {
    return {
      id: 'closing',
      sentence: 'Merges applied to the parent branches. Closing the pass.',
      tone: 'live',
    };
  }
  if (transactionPhase !== undefined && ACTIVE_TRANSACTION_PHASES.has(transactionPhase)) {
    return {
      id: 'integrating',
      sentence: 'Final review approved. Merging the pass back into the parent branches.',
      tone: 'live',
    };
  }
  if (child.setup?.status === 'failed') {
    // No sentence: the owning setup task's canonical error renders as the
    // workspace's single full error card, exactly as parked integration
    // attention does.
    return { id: 'setup-failed', sentence: '', tone: 'danger' };
  }
  if (child.setupComplete === false || child.status === 'SettingUpWorktrees') {
    return {
      id: 'setup',
      sentence: 'Preparing worktrees. Start unlocks when setup completes.',
      tone: 'live',
    };
  }
  if (child.status === 'Failed') {
    return {
      id: 'failed',
      sentence: child.failure?.summary ?? 'The pass stopped on a failure.',
      tone: 'danger',
    };
  }
  if (child.status === 'Interrupted') {
    return {
      id: 'interrupted',
      sentence: 'The pass is paused. Resume to continue where it stopped.',
      tone: 'attention',
    };
  }
  if (isPendingReviewStatus(child.status)) {
    return {
      id: 'review',
      sentence: 'A review gate is waiting for your decision.',
      tone: 'attention',
    };
  }
  if (openRequests > 0) {
    return {
      id: 'waiting',
      sentence:
        openRequests === 1
          ? 'The pass is waiting for your answer to 1 request.'
          : `The pass is waiting for your answers to ${openRequests} requests.`,
      tone: 'attention',
    };
  }
  if (child.status === 'FinalReviewing') {
    return {
      id: 'final-reviewing',
      sentence: 'Final review is running before the merge back.',
      tone: 'live',
    };
  }
  if (child.status === 'ReviewPassed') {
    return {
      id: 'review-passed',
      sentence: 'Review passed. Integration into the parent starts next.',
      tone: 'live',
    };
  }
  // "Ready" exists only before the first run; a pass with any run behind it
  // must never read as startable again.
  if (child.status === 'Created' && isReadyToStart(child)) {
    const repoCount = child.repos.length;
    return {
      id: 'ready',
      sentence: `Ready to start. The pass runs its own pipeline across ${
        repoCount === 1 ? 'the inherited repository' : `all ${repoCount} inherited repositories`
      }.`,
      tone: 'quiet',
    };
  }
  // A created pass that is not startable yet is still not running.
  if (child.status === 'Created') {
    return {
      id: 'created',
      sentence: 'Created and not started. Start becomes available when the server allows it.',
      tone: 'quiet',
    };
  }
  return { id: 'working', sentence: `${displayStatusLabel(child.status)}.`, tone: 'live' };
}

type StationState = 'locked' | 'pending' | 'live' | 'attention' | 'done';

interface CustodyStation {
  id: 'parent' | 'pass' | 'integration';
  eyebrow: string;
  title: string;
  detail: string;
  state: StationState;
}

/** Short label for the pass station; the long sentence lives in the header. */
function passStationDetail(state: PassState, child: FeatureSnapshot): string {
  switch (state.id) {
    case 'setup':
      return 'Setting up worktrees';
    case 'setup-failed':
      return 'Setup failed';
    case 'ready':
      return 'Ready to start';
    case 'created':
      return 'Not started';
    case 'waiting':
      return 'Waiting for you';
    case 'review':
      return 'Review waiting';
    case 'interrupted':
      return 'Paused';
    case 'failed':
      return 'Failed';
    case 'final-reviewing':
      return 'Final review';
    case 'review-passed':
    case 'integrating':
    case 'integration-attention':
    case 'closing':
      return 'Review passed';
    case 'merged':
      return 'Merged';
    case 'closed':
      return 'Closed';
    case 'working':
      return displayStatusLabel(child.status);
  }
}

function integrationStation(child: FeatureSnapshot | null): Omit<CustodyStation, 'id' | 'eyebrow'> {
  const phase = child?.transaction?.phase;
  if (phase === 'merged' || child?.closeOutcome === 'completed') {
    return { title: 'Integration', detail: 'Merged into the parent', state: 'done' };
  }
  if (phase === 'attention') {
    return { title: 'Integration', detail: 'Needs attention', state: 'attention' };
  }
  if (phase === 'rolling_back' || phase === 'rolled_back') {
    return { title: 'Integration', detail: displayPhase(phase), state: 'attention' };
  }
  if (phase === 'applied' || (phase !== undefined && ACTIVE_TRANSACTION_PHASES.has(phase))) {
    return { title: 'Integration', detail: displayPhase(phase), state: 'live' };
  }
  return { title: 'Integration', detail: 'After final review approval', state: 'pending' };
}

function displayPhase(phase: string): string {
  const normalized = phase.replace(/[_-]+/g, ' ').trim();
  return normalized === '' ? phase : normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/** Pass-station work that is behind it: integration onward reads as done. */
const DONE_PASS_STATES = new Set<PassStateId>(['integrating', 'closing', 'merged', 'closed']);

/**
 * The custody strip: work leaves the locked parent, runs inside the pass, and
 * merges back through integration. Every station reflects live server state.
 */
export function custodyStations(
  parent: FeatureSnapshot,
  child: FeatureSnapshot | null,
  view: RelationshipChildView,
  openRequests = 0,
): [CustodyStation, CustodyStation, CustodyStation] {
  const state = child === null ? null : passState(child, openRequests);
  const attention =
    view.attention != null || state?.tone === 'attention' || state?.tone === 'danger';
  return [
    {
      id: 'parent',
      eyebrow: 'Parent',
      title: parent.name,
      detail: `${displayStatusLabel(parent.status)} · locked while the pass runs`,
      state: 'locked',
    },
    {
      id: 'pass',
      eyebrow: passKindLabel(view.kind),
      title: view.name,
      detail:
        state === null || child === null ? view.displayState : passStationDetail(state, child),
      state: attention
        ? 'attention'
        : state !== null && DONE_PASS_STATES.has(state.id)
          ? 'done'
          : state === null || state.tone === 'quiet'
            ? 'pending'
            : 'live',
    },
    { id: 'integration', eyebrow: 'Merge back', ...integrationStation(child) },
  ];
}

export interface PassAction {
  id: 'start' | 'resume' | 'retry' | 'pause-stop' | 'restart';
  label: string;
  kind: 'primary' | 'secondary';
}

const PRIMARY_PRIORITY = ['start', 'resume', 'retry', 'pause-stop'] as const;

/**
 * The contextual verbs the pass invites right now: one primary from the
 * catalogue's enabled set, Restart as a quiet secondary when the server also
 * offers it. Verbs the server disabled never render as dead buttons — the
 * state sentence carries the why instead. Start is additionally gated on the
 * "ready" state so a run beyond setup can never re-offer it.
 */
export function passActions(child: FeatureSnapshot): PassAction[] {
  const stateId = passState(child).id;
  const enabled = (id: PassAction['id']): boolean =>
    actionById(child, id)?.enabled === true && (id !== 'start' || stateId === 'ready');
  const actions: PassAction[] = [];
  const primary = PRIMARY_PRIORITY.find(enabled);
  if (primary !== undefined) {
    actions.push({ id: primary, label: passActionLabel(primary, child), kind: 'primary' });
  }
  if (enabled('restart')) {
    actions.push({ id: 'restart', label: 'Restart', kind: 'secondary' });
  }
  return actions;
}

function passActionLabel(id: PassAction['id'], child: FeatureSnapshot): string {
  switch (id) {
    case 'start':
      return 'Start pass';
    case 'resume':
      return 'Resume';
    case 'retry':
      if (child.setup?.status === 'failed') return 'Retry setup';
      if (child.transaction?.attention != null) return 'Retry integration';
      return 'Retry';
    case 'pause-stop':
      return 'Stop';
    case 'restart':
      return 'Restart';
  }
}

/**
 * Why a loaded child cannot be trusted as the parent's current pass, or null
 * when both records agree in both directions. A mismatch withholds every pass
 * command until a fresh read agrees again.
 */
export function relationshipMismatch(
  parent: Pick<FeatureSnapshot, 'id' | 'name' | 'activeChild'>,
  child: Pick<FeatureSnapshot, 'id' | 'name' | 'parentId'>,
): string | null {
  if (child.parentId !== parent.id) {
    return `${child.name} is not recorded as a pass of ${parent.name}.`;
  }
  if (parent.activeChild?.id !== child.id) {
    return parent.activeChild === undefined
      ? `${parent.name} no longer lists ${child.name} as its active pass.`
      : `${parent.name} now lists a different pass, ${parent.activeChild.name}.`;
  }
  return null;
}

/** What the reader can do next, in words, for the pass's current state. */
export function passNextStep(state: PassState, actions: readonly PassAction[]): string {
  const primary = actions.find((action) => action.kind === 'primary');
  switch (state.id) {
    case 'setup':
      return 'Wait for setup to finish';
    case 'setup-failed':
      return primary === undefined ? 'Repair the setup failure' : `Repair, then ${primary.label}`;
    case 'review':
      return 'Review the document';
    case 'waiting':
      return 'Answer the request';
    case 'integration-attention':
      return 'Resolve the integration problem';
    case 'merged':
    case 'closed':
      return 'Return to the parent';
    default:
      return primary === undefined ? 'Nothing needed now' : primary.label;
  }
}

/**
 * The pass-kind label for region/eyebrow copy, switching on the child kind.
 * Unknown kinds fall back to a neutral "Pass" rather than impersonating the
 * refactor pass, so a missing mapping is visible instead of silently wrong.
 */
export function passKindLabel(kind: string): string {
  if (kind === 'review-feedback') return 'Review feedback pass';
  if (kind === 'rebase') return 'Rebase pass';
  if (kind === 'refactor') return 'Refactor pass';
  return 'Pass';
}

/**
 * The active-pass verb, switching on the child kind. Unknown kinds fall
 * back to a neutral "Working" rather than impersonating "Refactoring".
 */
export function passActiveVerb(kind: string): string {
  if (kind === 'review-feedback') return 'Addressing review feedback';
  if (kind === 'rebase') return 'Rebasing';
  if (kind === 'refactor') return 'Refactoring';
  return 'Working';
}

/**
 * Human-readable label for each child kind, used by the closed-pass history.
 * Unknown kinds fall back to a neutral "Pass" rather than impersonating
 * "Refactor".
 */
export const CHILD_KIND_LABEL: Record<string, string> = {
  refactor: 'Refactor',
  'review-feedback': 'Review feedback',
  rebase: 'Rebase',
};

/** Human-readable label for each review-feedback comment type. */
export const COMMENT_TYPE_LABEL: Record<ReviewFeedbackCommentView['type'], string> = {
  review: 'Review comment',
  issue: 'Issue',
  review_body: 'Review body',
};

/** Stable identity key for a review-feedback comment, including type to avoid same-ID collisions across inline-review and issue-comment sequences. */
export function commentKey(comment: ReviewFeedbackCommentView): string {
  return `${comment.repo}:${comment.type}:${comment.id}`;
}

/**
 * The explain-in-chat context a child's relationship warning carries: a
 * transaction-scoped reference naming the child and, when the warning's
 * context names one, the repository whose journal entry owns the record, so
 * the server resolves the entry rather than the attention record.
 */
export function relationshipWarningExplain(
  child: Pick<RelationshipChildView, 'id' | 'name'>,
  warning: CanonicalError,
): { reference: ErrorReference; featureName: string } {
  const repository = warning.context?.repositories?.[0]?.name;
  return {
    reference: {
      scope: 'transaction',
      code: warning.code,
      featureId: child.id,
      ...defined('repository', repository),
    },
    featureName: child.name,
  };
}
