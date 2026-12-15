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
 * One classification of every repository's delivery position, read only from
 * the server's completion preflight and the feature snapshot. The summary,
 * the verb gate, every delivery sheet and the verifiers share it, so a
 * repository can never read as "ready" in one place and "published" in
 * another. Git truth stays on the server: nothing here derives repository
 * state, and a missing field is reported as unknown rather than guessed.
 */
import type {
  CanonicalError,
  CompletionPreflightRepo,
  CompletionPreflightResult,
  FeatureSnapshot,
} from '../../../../shared/ipc';

/**
 * Where a repository stands:
 * - `failed` — the server holds a publish-failure record for it.
 * - `blocked` — the preflight names a blocker.
 * - `ready-publish` — first delivery: no pull request yet.
 * - `ready-merge` — first delivery: local work never merged into its base.
 * - `unpublished` — has a pull request, plus later commits not pushed yet.
 * - `unmerged` — merged before, plus later commits not merged yet.
 * - `published` — has a pull request and nothing more to push.
 * - `merged` — merged into its base branch locally.
 * - `untouched` — publishable but this feature changed nothing in it.
 * - `local-only` — not publishable and unchanged.
 * - `unknown` — the server reported a status this app does not know.
 */
export type RepoDeliveryState =
  | 'failed'
  | 'blocked'
  | 'ready-publish'
  | 'ready-merge'
  | 'unpublished'
  | 'unmerged'
  | 'published'
  | 'merged'
  | 'untouched'
  | 'local-only'
  | 'unknown';

/** The four delivery commands in their fixed priority order. */
export type DeliveryVerb = 'publish' | 'merge' | 'mark-done' | 'cleanup';
export const DELIVERY_VERBS: readonly DeliveryVerb[] = ['publish', 'merge', 'mark-done', 'cleanup'];

export interface RepoDelivery {
  repo: string;
  state: RepoDeliveryState;
  publishable: boolean;
  touched: boolean;
  /** Work still waiting on a delivery command (failed, blocked or pending). */
  outstanding: boolean;
  /** First delivery (never published or merged) versus later work. */
  firstDelivery: boolean;
  branch?: string;
  baseBranch?: string;
  prUrl?: string;
  freshness?: string;
  blocker?: string;
  error?: CanonicalError;
  /** Undelivered commits, when the server reported a count. */
  commits?: number;
  /** Uncommitted changes, when the server reported cleanliness. */
  dirty?: boolean;
  /** True count of uncommitted paths, when reported. */
  dirtyFileTotal?: number;
  dirtyFiles: readonly string[];
  pushMode?: 'fast_forward' | 'rewrite';
  /** The verb that delivers this repository's outstanding work, if any. */
  verb?: 'publish' | 'merge';
}

const OUTSTANDING: ReadonlySet<RepoDeliveryState> = new Set([
  'failed',
  'blocked',
  'ready-publish',
  'ready-merge',
  'unpublished',
  'unmerged',
]);

/** Outstanding first: failures, then blockers, then pending work. */
const STATE_ORDER: readonly RepoDeliveryState[] = [
  'failed',
  'blocked',
  'ready-publish',
  'ready-merge',
  'unpublished',
  'unmerged',
  'published',
  'merged',
  'unknown',
  'untouched',
  'local-only',
];

export function classifyRepo(repo: CompletionPreflightRepo): RepoDelivery {
  const state = stateOf(repo);
  return {
    repo: repo.repo,
    state,
    publishable: repo.publishable,
    touched: repo.touched,
    outstanding: OUTSTANDING.has(state),
    firstDelivery: state === 'ready-publish' || state === 'ready-merge',
    ...(repo.branch === undefined ? {} : { branch: repo.branch }),
    ...(repo.baseBranch === undefined ? {} : { baseBranch: repo.baseBranch }),
    ...(repo.prUrl === undefined || repo.prUrl === '' ? {} : { prUrl: repo.prUrl }),
    ...(repo.freshness === undefined ? {} : { freshness: repo.freshness }),
    ...(repo.blocker === undefined ? {} : { blocker: repo.blocker }),
    ...(repo.error === undefined ? {} : { error: repo.error }),
    ...(repo.pendingCommits === undefined ? {} : { commits: repo.pendingCommits }),
    ...(repo.pendingDirty === undefined ? {} : { dirty: repo.pendingDirty }),
    ...(repo.pendingDirtyFileTotal === undefined
      ? {}
      : { dirtyFileTotal: repo.pendingDirtyFileTotal }),
    dirtyFiles: repo.pendingDirtyFiles ?? [],
    ...(repo.pushMode === undefined ? {} : { pushMode: repo.pushMode }),
    ...verbOf(state, repo),
  };
}

function stateOf(repo: CompletionPreflightRepo): RepoDeliveryState {
  // A stored publish failure outranks the status: the repository still
  // reads "eligible", but what the reader needs is the failure and its remedy.
  if (repo.error !== undefined) return 'failed';
  switch (repo.status) {
    case 'blocked':
      return 'blocked';
    case 'eligible':
      if (!repo.touched) return repo.publishable ? 'untouched' : 'local-only';
      return repo.publishable ? 'ready-publish' : 'ready-merge';
    case 'unpublished_changes':
      return 'unpublished';
    case 'unmerged_changes':
      return 'unmerged';
    case 'already_published':
      return 'published';
    case 'completed':
      // A publishable repository reports `completed` once the feature is Done
      // with a pull request: that proves the pull request exists, not that it
      // was merged remotely.
      return repo.publishable ? 'published' : 'merged';
    case 'untouched':
      return 'untouched';
    case 'ineligible':
      return 'local-only';
    default:
      return 'unknown';
  }
}

function verbOf(
  state: RepoDeliveryState,
  repo: CompletionPreflightRepo,
): { verb?: 'publish' | 'merge' } {
  switch (state) {
    case 'ready-publish':
    case 'unpublished':
      return { verb: 'publish' };
    case 'ready-merge':
    case 'unmerged':
      return { verb: 'merge' };
    case 'failed':
      return repo.publishable ? { verb: 'publish' } : {};
    default:
      return {};
  }
}

/** Every repository, outstanding work first, then by name within a state. */
export function classifyRepos(preflight: CompletionPreflightResult | null): RepoDelivery[] {
  if (preflight === null) return [];
  return preflight.repos
    .map(classifyRepo)
    .sort(
      (a, b) =>
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.repo.localeCompare(b.repo),
    );
}

/** Repositories Publish can act on now: new pull requests and updates. */
export function publishTargets(repos: readonly RepoDelivery[]): {
  newPullRequests: RepoDelivery[];
  updates: RepoDelivery[];
} {
  return {
    // A failed repository without a pull request is retried as a new one.
    newPullRequests: repos.filter(
      (r) =>
        r.state === 'ready-publish' ||
        (r.state === 'failed' && r.publishable && r.touched && r.prUrl === undefined),
    ),
    updates: repos.filter(
      (r) => r.state === 'unpublished' || (r.state === 'failed' && r.prUrl !== undefined),
    ),
  };
}

/** Repositories with merge work: never merged, or merged with later commits. */
export function mergeTargets(repos: readonly RepoDelivery[]): RepoDelivery[] {
  return repos.filter((r) => r.state === 'ready-merge' || r.state === 'unmerged');
}

/** "3 commits · uncommitted changes", from reported counts only. */
export function pendingWorkPhrase(repo: Pick<RepoDelivery, 'commits' | 'dirty'>): string {
  const parts: string[] = [];
  if (repo.commits !== undefined && repo.commits > 0) {
    parts.push(`${repo.commits} commit${repo.commits === 1 ? '' : 's'}`);
  }
  if (repo.dirty === true) parts.push('uncommitted changes');
  return parts.join(' · ');
}

/**
 * Whether the reader must consent to committing files: the server reported
 * uncommitted changes, or did not say either way (a missing field never
 * implies a clean worktree).
 */
export function cleanlinessUnverified(repo: Pick<RepoDelivery, 'dirty'>): boolean {
  return repo.dirty !== false;
}

/** The feature's run identity for keyed session memory. */
export function runKeyOf(serverKey: string, snapshot: Pick<FeatureSnapshot, 'id' | 'activeRun'>) {
  return `${serverKey}\u0000${snapshot.id}\u0000${snapshot.activeRun}`;
}
