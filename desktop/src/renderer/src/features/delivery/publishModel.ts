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
 * The Publish dialog's pure rules: which repositories it offers and how they
 * group, what the selection adds up to, what the narrative must satisfy, what
 * the reader's consent covers, what changed between two readings, the single
 * request it sends and how each attempted repository reads afterwards.
 *
 * Everything here works from the shared classification (`deliveryRepos`), so
 * the dialog never derives git state of its own.
 */
import type { CanonicalError, PublishFeatureActionRequest } from '../../../../shared/ipc';
import type { ConfirmedRepoOutcome, PublishDraft } from './deliverySession';
import {
  cleanlinessUnverified,
  publishTargets,
  type RepoDelivery,
  type RepoDeliveryState,
} from './deliveryRepos';

export const TITLE_MAX = 200;
export const BODY_MAX = 4000;

export type PublishKind = 'new' | 'update';

/** A repository this Publish does not act on, with the reason it is left out. */
export interface NotIncluded {
  repo: RepoDelivery;
  reason: string;
}

export interface PublishGroups {
  newPullRequests: RepoDelivery[];
  updates: RepoDelivery[];
  notIncluded: NotIncluded[];
}

const LEFT_OUT: Readonly<Partial<Record<RepoDeliveryState, string>>> = {
  published: 'Already published',
  merged: 'Merged into its base branch',
  untouched: 'No changes from this feature',
  'local-only': 'Not publishable (local-only repository)',
  'ready-merge': 'Not publishable — delivered with Merge',
  unmerged: 'Not publishable — delivered with Merge',
  unknown: 'Status not recognised by this app',
};

/** Why a repository is not offered, in words the reader can act on. */
export function notIncludedReason(repo: RepoDelivery): string {
  if (repo.state === 'blocked') return repo.blocker ?? 'Blocked';
  if (repo.state === 'failed') {
    return repo.publishable
      ? `Failed: ${repo.error?.title ?? 'publish failed'}`
      : 'Not publishable (local-only repository)';
  }
  if (repo.state === 'unpublished' && repo.prUrl === undefined) return 'Pull request not reported';
  return LEFT_OUT[repo.state] ?? 'Not eligible to publish';
}

export function groupPublish(repos: readonly RepoDelivery[]): PublishGroups {
  const { newPullRequests, updates } = publishTargets(repos);
  const offered = new Set([...newPullRequests, ...updates].map((r) => r.repo));
  return {
    newPullRequests,
    updates,
    notIncluded: repos
      .filter((r) => !offered.has(r.repo))
      .map((repo) => ({ repo, reason: notIncludedReason(repo) })),
  };
}

/** Every eligible repository, new pull requests first. */
export function eligibleNames(groups: PublishGroups): string[] {
  return [...groups.newPullRequests, ...groups.updates].map((r) => r.repo);
}

export function kindOf(groups: PublishGroups, repo: string): PublishKind | undefined {
  if (groups.newPullRequests.some((r) => r.repo === repo)) return 'new';
  if (groups.updates.some((r) => r.repo === repo)) return 'update';
  return undefined;
}

/** The selected repositories in display order, each with its kind. */
export function selectedTargets(
  groups: PublishGroups,
  selected: ReadonlySet<string>,
): { repo: RepoDelivery; kind: PublishKind }[] {
  return [
    ...groups.newPullRequests
      .filter((r) => selected.has(r.repo))
      .map((repo) => ({ repo, kind: 'new' as const })),
    ...groups.updates
      .filter((r) => selected.has(r.repo))
      .map((repo) => ({ repo, kind: 'update' as const })),
  ];
}

/** A fresh form selects every eligible repository. */
export function initialSelection(groups: PublishGroups): Set<string> {
  return new Set(eligibleNames(groups));
}

/**
 * A later reading keeps only still-eligible choices and never adds a
 * repository on its own: one that became eligible is reported, unselected.
 */
export function reconcileSelection(
  selected: ReadonlySet<string>,
  seenEligible: ReadonlySet<string>,
  next: PublishGroups,
): { selected: Set<string>; added: string[]; dropped: string[] } {
  const eligible = eligibleNames(next);
  return {
    selected: new Set(eligible.filter((repo) => selected.has(repo))),
    added: eligible.filter((repo) => !seenEligible.has(repo)),
    dropped: [...selected].filter((repo) => !eligible.includes(repo)),
  };
}

/** Restores a remembered draft's still-eligible selection and notes what moved. */
export function restoreDraft(
  draft: PublishDraft,
  groups: PublishGroups,
  revision: string,
): { selected: Set<string>; notes: string[] } {
  const eligible = new Set(eligibleNames(groups));
  const notes: string[] = [];
  if (draft.reviewedRevision !== revision) {
    notes.push('The feature’s source revision changed since you left.');
  }
  for (const repo of draft.selected) {
    if (!eligible.has(repo)) {
      const found = groups.notIncluded.find((entry) => entry.repo.repo === repo);
      notes.push(
        `${repo} is no longer eligible (${found?.reason ?? 'no longer reported'}) and was dropped.`,
      );
    }
  }
  return { selected: new Set(draft.selected.filter((repo) => eligible.has(repo))), notes };
}

// --- Totals --------------------------------------------------------------------

export interface SelectionTotals {
  selected: number;
  newPullRequests: number;
  updates: number;
  commits: number;
  /** False when some selected repository did not report its commit count. */
  commitsComplete: boolean;
}

export function selectionTotals(
  groups: PublishGroups,
  selected: ReadonlySet<string>,
): SelectionTotals {
  const targets = selectedTargets(groups, selected);
  return {
    selected: targets.length,
    newPullRequests: targets.filter((t) => t.kind === 'new').length,
    updates: targets.filter((t) => t.kind === 'update').length,
    commits: targets.reduce((sum, t) => sum + (t.repo.commits ?? 0), 0),
    commitsComplete: targets.every((t) => t.repo.commits !== undefined),
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "3 selected · 2 new pull requests · 1 update · 7 commits". */
export function totalsPhrase(totals: SelectionTotals): string {
  if (totals.selected === 0) return 'Nothing selected';
  const parts = [`${totals.selected} selected`];
  if (totals.newPullRequests > 0) {
    parts.push(plural(totals.newPullRequests, 'new pull request', 'new pull requests'));
  }
  if (totals.updates > 0) parts.push(plural(totals.updates, 'update', 'updates'));
  if (totals.commits > 0 || totals.commitsComplete) {
    const commits = plural(totals.commits, 'commit', 'commits');
    parts.push(totals.commitsComplete ? commits : `at least ${commits}`);
  }
  return parts.join(' · ');
}

// --- Narrative -----------------------------------------------------------------

export interface NarrativeErrors {
  title?: string;
  body?: string;
}

/** Title is required only when a new pull request is selected. */
export function validateNarrative(input: {
  title: string;
  body: string;
  needsTitle: boolean;
}): NarrativeErrors {
  const errors: NarrativeErrors = {};
  if (input.needsTitle) {
    const title = input.title.trim();
    if (title === '') errors.title = 'Add a title to create the pull request.';
    else if (title.length > TITLE_MAX) {
      errors.title = `Shorten the title to ${TITLE_MAX} characters or fewer (now ${title.length}).`;
    }
    if (input.body.length > BODY_MAX) {
      errors.body = `Shorten the body to 4,000 characters or fewer (now ${input.body.length.toLocaleString('en-US')}).`;
    }
  }
  return errors;
}

/** A field the reader has typed into since it was last filled for them. */
export function isEdited(value: string, filled: string): boolean {
  return value.trim() !== '' && value !== filled;
}

// --- Uncommitted files and consent ---------------------------------------------

export interface DirtyEntry {
  repo: string;
  /** The server did not say whether the worktree is clean. */
  unverified: boolean;
  files: readonly string[];
  /** True count, when reported. */
  total?: number;
  /** Reported paths beyond the listed ones. */
  omitted: number;
  /** Changes reported, but no path was listed. */
  listUnavailable: boolean;
}

/** Selected repositories whose commit would include uncommitted files. */
export function dirtyEntries(repos: readonly RepoDelivery[]): DirtyEntry[] {
  return repos.filter(cleanlinessUnverified).map((repo) => {
    const unverified = repo.dirty === undefined;
    const files = repo.dirtyFiles;
    const total = repo.dirtyFileTotal;
    return {
      repo: repo.repo,
      unverified,
      files,
      ...(total === undefined ? {} : { total }),
      omitted: total === undefined ? 0 : Math.max(0, total - files.length),
      listUnavailable: !unverified && files.length === 0,
    };
  });
}

/** What the consent covers: any change to it asks again. */
export function consentKey(revision: string, entries: readonly DirtyEntry[]): string {
  return JSON.stringify([
    revision,
    entries.map((e) => [e.repo, e.unverified, e.total ?? null, [...e.files].sort()]),
  ]);
}

/** Selected repositories whose push is predicted to rewrite the branch. */
export function rewriteRepos(repos: readonly RepoDelivery[]): string[] {
  return repos.filter((r) => r.pushMode === 'rewrite').map((r) => r.repo);
}

export function rewriteConfirmation(repos: readonly string[]): string {
  return `Rewrites the pull-request branch of ${listPhrase(repos)} with a safety lease.`;
}

export function listPhrase(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// --- Change between two readings -------------------------------------------------

export interface PublishFacts {
  revision: string;
  repos: readonly RepoDelivery[];
}

function dirtyFingerprint(repo: RepoDelivery): string {
  return JSON.stringify([
    repo.dirty ?? null,
    repo.dirtyFileTotal ?? null,
    [...repo.dirtyFiles].sort(),
  ]);
}

/**
 * What moved between the reading the reader reviewed and a newer one, for
 * the repositories they selected (scope, risk, eligibility) and the revision.
 * With `includeUnselected`, a repository that newly became eligible counts too.
 */
export function publishChanges(
  before: PublishFacts,
  after: PublishFacts,
  selected: ReadonlySet<string>,
  options: { includeUnselected?: boolean } = {},
): { changed: boolean; notes: string[] } {
  const notes: string[] = [];
  const beforeGroups = groupPublish(before.repos);
  const afterGroups = groupPublish(after.repos);
  if (before.revision !== after.revision) {
    notes.push('The feature’s source revision changed since you reviewed it.');
  }
  for (const name of selected) {
    const was = before.repos.find((r) => r.repo === name);
    const now = after.repos.find((r) => r.repo === name);
    const wasKind = kindOf(beforeGroups, name);
    const nowKind = kindOf(afterGroups, name);
    if (nowKind === undefined || now === undefined) {
      notes.push(
        `${name} can no longer be published: ${now === undefined ? 'it is no longer reported' : notIncludedReason(now)}.`,
      );
      continue;
    }
    if (was === undefined) continue;
    if (wasKind !== nowKind) {
      notes.push(
        nowKind === 'new'
          ? `${name} now needs a new pull request.`
          : `${name} now updates its open pull request.`,
      );
    }
    if (was.commits !== now.commits) {
      const nowText =
        now.commits === undefined
          ? 'an unreported number of commits'
          : plural(now.commits, 'commit', 'commits');
      const wasText = was.commits === undefined ? '' : ` (was ${was.commits})`;
      notes.push(`${name} now has ${nowText} to publish${wasText}.`);
    }
    if (was.branch !== now.branch) {
      notes.push(`${name} now publishes from ${now.branch ?? 'an unreported branch'}.`);
    }
    if (dirtyFingerprint(was) !== dirtyFingerprint(now)) {
      notes.push(`The uncommitted files in ${name} changed.`);
    }
    if ((was.pushMode === 'rewrite') !== (now.pushMode === 'rewrite')) {
      notes.push(
        now.pushMode === 'rewrite'
          ? `${name} would now rewrite its pull-request branch.`
          : `${name} no longer needs to rewrite its pull-request branch.`,
      );
    }
  }
  if (options.includeUnselected === true) {
    const wasEligible = new Set(eligibleNames(beforeGroups));
    for (const name of eligibleNames(afterGroups)) {
      if (!wasEligible.has(name) && !selected.has(name)) {
        notes.push(`${name} became eligible; it was not added to this publish.`);
      }
    }
  }
  return { changed: notes.length > 0, notes };
}

// --- The request -----------------------------------------------------------------

/**
 * The single Publish request: the reviewed repositories and revision, plus
 * the narrative only when a new pull request is among them. A blank body is
 * omitted so the server writes it.
 */
export function buildPublishRequest(input: {
  featureId: string;
  revision: string;
  targets: readonly { repo: string; kind: PublishKind }[];
  title: string;
  body: string;
}): PublishFeatureActionRequest {
  const hasNew = input.targets.some((t) => t.kind === 'new');
  const title = input.title.trim();
  return {
    featureId: input.featureId,
    action: 'publish',
    body: {
      source_revision: input.revision,
      repos: input.targets.map((t) => t.repo),
      ...(hasNew && title !== '' ? { title } : {}),
      ...(hasNew && input.body.trim() !== '' ? { body: input.body } : {}),
    },
  };
}

// --- Results -----------------------------------------------------------------------

/** Codes that name a failure after the branch was pushed. */
const PR_CREATION_CODES: ReadonlySet<string> = new Set([
  'publish_pull_request_failed',
  'publish_description_failed',
]);

export type RepoResult =
  | { repo: string; kind: PublishKind; outcome: 'opened'; prUrl: string }
  | { repo: string; kind: PublishKind; outcome: 'updated'; prUrl?: string }
  | { repo: string; kind: PublishKind; outcome: 'failed'; error: CanonicalError }
  | { repo: string; kind: PublishKind; outcome: 'branch-pushed'; error: CanonicalError }
  | { repo: string; kind: PublishKind; outcome: 'not-confirmed' };

/**
 * How each attempted repository reads in a fresh reading. Only evidence
 * counts: a new pull request's link, an update with nothing left to push, or
 * a stored failure record. Anything else — including a failed read — is
 * "not confirmed", never a success or a rollback.
 */
export function reconcileResults(
  attempted: readonly { repo: string; kind: PublishKind }[],
  after: readonly RepoDelivery[] | null,
): RepoResult[] {
  return attempted.map(({ repo, kind }): RepoResult => {
    const now = after?.find((r) => r.repo === repo);
    if (now === undefined) return { repo, kind, outcome: 'not-confirmed' };
    if (now.error !== undefined) {
      return PR_CREATION_CODES.has(now.error.code)
        ? { repo, kind, outcome: 'branch-pushed', error: now.error }
        : { repo, kind, outcome: 'failed', error: now.error };
    }
    if (kind === 'new' && now.prUrl !== undefined) {
      return { repo, kind, outcome: 'opened', prUrl: now.prUrl };
    }
    // The server omits a zero commit count; a reported push mode shows it
    // measured the pull-request branch, so a missing count there means none.
    const measured = now.commits !== undefined || now.pushMode !== undefined;
    if (
      kind === 'update' &&
      now.state === 'published' &&
      measured &&
      (now.commits ?? 0) === 0 &&
      now.dirty !== true
    ) {
      return {
        repo,
        kind,
        outcome: 'updated',
        ...(now.prUrl === undefined ? {} : { prUrl: now.prUrl }),
      };
    }
    return { repo, kind, outcome: 'not-confirmed' };
  });
}

export function isResolved(result: RepoResult): boolean {
  return result.outcome === 'opened' || result.outcome === 'updated';
}

export function resultText(result: RepoResult): string {
  switch (result.outcome) {
    case 'opened':
      return 'Pull request opened';
    case 'updated':
      return 'Updated';
    case 'failed':
      return `Failed: ${result.error.title}`;
    case 'branch-pushed':
      return 'Branch pushed, pull request not created';
    case 'not-confirmed':
      return 'Not confirmed';
  }
}

export function confirmedOutcome(result: RepoResult): ConfirmedRepoOutcome {
  switch (result.outcome) {
    case 'opened':
      return { repo: result.repo, outcome: 'published', prUrl: result.prUrl, kind: 'new' };
    case 'updated':
      return {
        repo: result.repo,
        outcome: 'published',
        kind: 'update',
        ...(result.prUrl === undefined ? {} : { prUrl: result.prUrl }),
      };
    case 'failed':
    case 'branch-pushed':
      return {
        repo: result.repo,
        outcome: 'failed',
        code: result.error.code,
        title: result.error.title,
      };
    case 'not-confirmed':
      return { repo: result.repo, outcome: 'unknown' };
  }
}

/** One sentence for the feature view's announcement. */
export function deliveredMessage(results: readonly RepoResult[]): string {
  const opened = results.filter((r) => r.outcome === 'opened').map((r) => r.repo);
  const updated = results.filter((r) => r.outcome === 'updated').map((r) => r.repo);
  const unknown = results.filter((r) => !isResolved(r)).map((r) => r.repo);
  const parts: string[] = [];
  if (opened.length > 0) {
    parts.push(
      `Opened ${opened.length === 1 ? 'a pull request' : 'pull requests'} for ${listPhrase(opened)}`,
    );
  }
  if (updated.length > 0) parts.push(`updated ${listPhrase(updated)}`);
  let sentence = parts.join('; ');
  if (sentence === '') sentence = 'Publish was accepted';
  sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  if (unknown.length > 0) {
    sentence += `. ${listPhrase(unknown)} ${unknown.length === 1 ? 'is' : 'are'} not confirmed yet`;
  }
  return `${sentence}.`;
}

/** "#41" from a pull-request link, when it carries a number. */
export function pullNumber(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const match = /\/pull\/(\d+)/.exec(url);
  return match === null ? undefined : `#${match[1]}`;
}
