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
 * The delivery summary, as a pure model: what is still to deliver (failures
 * and blockers first), what is delivered, what was never in scope, the one
 * primary delivery verb, and the completed steps a reader can open as
 * read-only records.
 *
 * Every claim comes from the shared classification (`classifyRepos`), the
 * shared verb gate (`deliveryVerbModels`) or a step this session confirmed.
 * A pull request is never called merged or deployed, and Done alone is never
 * read as proof of how the work finished.
 */
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureSnapshot,
  RunDetailView,
} from '../../../../shared/ipc';
import { formatDuration } from '../featureView';
import { aftercareActions, type AftercareAction } from '../postImplementationModel';
import type { DeliveryVerbModel } from './deliveryGate';
import {
  classifyRepos,
  pendingWorkPhrase,
  type DeliveryVerb,
  type RepoDelivery,
  type RepoDeliveryState,
} from './deliveryRepos';
import type { ConfirmedRepoOutcome, ConfirmedStep } from './deliverySession';

export type PreflightState = 'loading' | 'ready' | 'failed';

/** Colour family of a margin mark; the glyph and word always carry the meaning too. */
export type MarkTone = 'bad' | 'attention' | 'ok' | 'muted';

export interface MarginMark {
  glyph: string;
  word: string;
  tone: MarkTone;
}

/** Where a repository's work goes: its pull request, a base branch, or a new pull request. */
export type Destination =
  | { kind: 'pull-request'; url: string; label: string }
  | { kind: 'new-pull-request'; label: string }
  | { kind: 'branch'; label: string }
  | { kind: 'unknown'; label: string };

export interface ManifestRow {
  repo: string;
  state: RepoDeliveryState | 'unavailable';
  mark: MarginMark;
  branch?: string;
  destination?: Destination;
  /** Reported pending work, e.g. "3 commits · uncommitted changes". */
  work?: string;
  /** What is wrong or still waiting, in one plain sentence. */
  issue?: string;
  /** What to do about it. */
  remedy?: string;
  /** The stored publish failure, for the canonical error card. */
  error?: CanonicalError;
}

export interface ManifestGroup {
  id: 'attention' | 'first' | 'later';
  title: string;
  rows: ManifestRow[];
}

export interface StepRepoResult {
  repo: string;
  result: string;
  tone: MarkTone;
  prUrl?: string;
}

/** One completed delivery step, inspectable as a read-only record. */
export interface CompletedStep {
  /** Stable DOM id; session steps use their session index (`delivery-step-<index>`). */
  id: string;
  kind: 'publish' | 'publish-updates' | 'merge' | 'merge-updates' | 'mark-done' | 'cleanup';
  verb: DeliveryVerb;
  title: string;
  source: 'session' | 'reconstructed';
  /** Index into the session's confirmed steps, for session steps. */
  sessionIndex?: number;
  confirmedAt?: string;
  accepted: boolean;
  summary: string;
  repos: StepRepoResult[];
  /** What the record cannot say, stated plainly. */
  gaps: string[];
}

export interface DeliverySummaryModel {
  headline: string;
  subline: string;
  /** Still to deliver: failures and blockers, then first delivery, then later work. */
  outstanding: ManifestGroup[];
  delivered: ManifestRow[];
  notDelivered: ManifestRow[];
  /** The one primary verb, or null when none may lead. */
  primary: DeliveryVerbModel | null;
  /** All four verbs in priority order, with `primary` corrected. */
  verbs: DeliveryVerbModel[];
  /** Shown before the actions when nothing may lead: what holds delivery. */
  blocker: string | null;
  steps: CompletedStep[];
  /** First repository needing attention, for a compact header. */
  attentionRepo: string | null;
  /** True while the preflight is still being read. */
  checking: boolean;
}

export interface DeliverySummaryInput {
  snapshot: FeatureSnapshot;
  run?: RunDetailView | null;
  preflight: CompletionPreflightResult | null;
  preflightState: PreflightState;
  verbs: readonly DeliveryVerbModel[];
  /** Steps this session confirmed (`confirmedSteps(serverKey, featureId, run)`). */
  steps: readonly ConfirmedStep[];
}

export const GAP_WHEN_HOW = 'When and how this happened isn’t recorded.';
export const GAP_PULL_REQUEST =
  'A pull request doesn’t show whether it was merged remotely or deployed.';
export const GAP_DONE_HOW = 'Done alone doesn’t show how the work was delivered.';

export function deliverySummaryModel(input: DeliverySummaryInput): DeliverySummaryModel {
  const { snapshot, preflight, preflightState } = input;
  const ready = preflightState === 'ready' && preflight !== null;
  const repos = ready ? classifyRepos(preflight) : [];
  const verbsByName = new Map(input.verbs.map((model) => [model.verb, model]));

  const outstandingRepos = repos.filter((repo) => repo.outstanding);
  const attention = outstandingRepos.filter((r) => r.state === 'failed' || r.state === 'blocked');
  const first = outstandingRepos.filter((r) => r.firstDelivery);
  const later = outstandingRepos.filter((r) => r.state === 'unpublished' || r.state === 'unmerged');
  const outstanding: ManifestGroup[] = [
    { id: 'attention' as const, title: 'Needs attention', rows: attention },
    { id: 'first' as const, title: 'First delivery', rows: first },
    { id: 'later' as const, title: 'Later work', rows: later },
  ]
    .filter((group) => group.rows.length > 0)
    .map((group) => ({
      ...group,
      rows: group.rows.map((repo) => outstandingRow(repo, verbsByName)),
    }));

  const delivered = repos
    .filter((r) => r.state === 'published' || r.state === 'merged')
    .map(deliveredRow);
  const notDelivered = notDeliveredRows(snapshot, preflight, preflightState, repos);

  const { primary, blocker, verbs } = leadOf(snapshot, input.verbs, attention, outstandingRepos);

  return {
    ...copyOf({
      snapshot,
      run: input.run ?? null,
      preflightState,
      attention,
      outstanding: outstandingRepos,
      delivered: delivered.length,
    }),
    outstanding,
    delivered,
    notDelivered,
    primary,
    verbs,
    blocker,
    steps: completedSteps(snapshot, repos, input.steps),
    attentionRepo: outstandingRepos[0]?.repo ?? null,
    checking: preflightState === 'loading',
  };
}

const PASS_IDS: ReadonlySet<AftercareAction['id']> = new Set([
  'rebase',
  'refactor',
  'review-feedback',
]);

/**
 * The follow-up pass launchers (rebase, refactor, review feedback) with their
 * disabled reasons. Delivery verbs are excluded: they live only in the
 * summary's action row, never duplicated here.
 */
export function followUpPasses(snapshot: FeatureSnapshot): AftercareAction[] {
  return aftercareActions(snapshot).filter((action) => PASS_IDS.has(action.id));
}

/** The first repository a compact header should keep visible, or null. */
export function attentionRepoOf(preflight: CompletionPreflightResult | null): string | null {
  return classifyRepos(preflight).find((repo) => repo.outstanding)?.repo ?? null;
}

// --- Copy -----------------------------------------------------------------------

function copyOf(input: {
  snapshot: FeatureSnapshot;
  run: RunDetailView | null;
  preflightState: PreflightState;
  attention: readonly RepoDelivery[];
  outstanding: readonly RepoDelivery[];
  delivered: number;
}): { headline: string; subline: string } {
  const { snapshot, preflightState, attention, outstanding, delivered } = input;
  const done = snapshot.status === 'Done';
  const run = runClause(
    snapshot.activeRun,
    input.run?.timing?.totalSeconds ?? snapshot.timing?.totalSeconds,
    done,
  );
  if (preflightState === 'loading') {
    return { headline: restingHeadline(snapshot.status), subline: `${run} Checking delivery…` };
  }
  if (preflightState === 'failed') {
    return {
      headline: 'Delivery status couldn’t be read',
      subline: `${run} Refresh to check what still needs delivering.`,
    };
  }
  const counts = countsClause(outstanding.length, delivered);
  const failed = attention.filter((repo) => repo.state === 'failed');
  const blocked = attention.filter((repo) => repo.state === 'blocked');
  let headline: string;
  if (failed.length > 0) {
    headline =
      failed.length === 1
        ? `Publishing ${failed[0]!.repo} failed`
        : `Publishing failed in ${failed.length} repositories`;
  } else if (blocked.length > 0) {
    headline =
      blocked.length === 1
        ? `Delivery is blocked in ${blocked[0]!.repo}`
        : `Delivery is blocked in ${blocked.length} repositories`;
  } else if (outstanding.length > 0) {
    const firstDelivery = outstanding.some((repo) => repo.firstDelivery);
    headline = done
      ? firstDelivery
        ? 'Done, with work still to deliver'
        : 'Done, with updates still to deliver'
      : firstDelivery
        ? 'The work is ready to go out'
        : 'New work is waiting to be delivered';
  } else if (done) {
    headline = 'This feature is closed out';
  } else if (delivered > 0) {
    headline = 'Everything is delivered';
  } else {
    headline = 'Nothing is waiting to be delivered';
  }
  return { headline, subline: counts === '' ? run : `${run} ${counts}` };
}

function restingHeadline(status: string): string {
  switch (status) {
    case 'CodeReady':
      return 'The work is ready to go out';
    case 'Done':
      return 'This feature is closed out';
    default:
      return 'The work is at rest';
  }
}

function runClause(run: number, seconds: number | undefined, done: boolean): string {
  if (seconds === undefined) return `Run #${run} ${done ? 'is closed' : 'has finished'}.`;
  return `Run #${run} ${done ? 'closed after' : 'finished after'} ${formatDuration(seconds)} of work.`;
}

function countsClause(outstanding: number, delivered: number): string {
  const parts: string[] = [];
  if (outstanding > 0) parts.push(`${repositories(outstanding)} still to deliver`);
  if (delivered > 0) parts.push(`${delivered} delivered`);
  return parts.length === 0 ? '' : `${parts.join(' · ')}.`;
}

function repositories(count: number): string {
  return `${count} ${count === 1 ? 'repository' : 'repositories'}`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** `#41` when the URL carries a pull-request number; the host path otherwise. */
export function pullRequestLabel(url: string): string {
  const match = /\/pulls?\/(\d+)/.exec(url);
  return match?.[1] === undefined ? url.replace(/^https?:\/\//, '') : `#${match[1]}`;
}

// --- Rows -----------------------------------------------------------------------

const MARKS: Readonly<Record<ManifestRow['state'], MarginMark>> = {
  failed: { glyph: '✕', word: 'Failed', tone: 'bad' },
  blocked: { glyph: '⊘', word: 'Blocked', tone: 'attention' },
  'ready-publish': { glyph: '●', word: 'Ready', tone: 'attention' },
  'ready-merge': { glyph: '●', word: 'Ready', tone: 'attention' },
  unpublished: { glyph: '↑', word: 'Updates', tone: 'attention' },
  unmerged: { glyph: '↑', word: 'Updates', tone: 'attention' },
  published: { glyph: '✓', word: 'Published', tone: 'ok' },
  merged: { glyph: '✓', word: 'Merged', tone: 'ok' },
  untouched: { glyph: '–', word: 'Untouched', tone: 'muted' },
  'local-only': { glyph: '–', word: 'Local only', tone: 'muted' },
  unknown: { glyph: '?', word: 'Unknown', tone: 'muted' },
  unavailable: { glyph: '?', word: 'Unavailable', tone: 'muted' },
};

export function markOf(state: ManifestRow['state']): MarginMark {
  return MARKS[state];
}

function destinationOf(repo: RepoDelivery): Destination {
  if (repo.publishable) {
    return repo.prUrl === undefined
      ? { kind: 'new-pull-request', label: 'new pull request' }
      : { kind: 'pull-request', url: repo.prUrl, label: pullRequestLabel(repo.prUrl) };
  }
  return repo.baseBranch === undefined
    ? { kind: 'unknown', label: 'base branch not reported' }
    : { kind: 'branch', label: repo.baseBranch };
}

function baseOf(repo: RepoDelivery): string {
  return repo.baseBranch ?? 'its base branch';
}

function baseRow(repo: RepoDelivery): ManifestRow {
  const work = pendingWorkPhrase(repo);
  return {
    repo: repo.repo,
    state: repo.state,
    mark: markOf(repo.state),
    ...(repo.branch === undefined ? {} : { branch: repo.branch }),
    destination: destinationOf(repo),
    ...(work === '' ? {} : { work }),
  };
}

function outstandingRow(
  repo: RepoDelivery,
  verbs: ReadonlyMap<DeliveryVerb, DeliveryVerbModel>,
): ManifestRow {
  const row = baseRow(repo);
  switch (repo.state) {
    case 'failed':
      return {
        ...row,
        issue: repo.error === undefined ? 'The last publish failed.' : sentence(repo.error.title),
        remedy: sentence(
          repo.error?.remediation?.hint ?? 'Check the error details, then retry publishing',
        ),
        ...(repo.error === undefined ? {} : { error: repo.error }),
      };
    case 'blocked':
      return {
        ...row,
        issue: sentence(repo.blocker ?? 'The server reported a blocker without details'),
        remedy: 'Resolve this, then refresh to check again.',
      };
    case 'ready-publish':
      return { ...row, issue: 'Not published yet.', remedy: remedyOf(repo, verbs) };
    case 'ready-merge':
      return {
        ...row,
        issue: `Not merged into ${baseOf(repo)} yet.`,
        remedy: remedyOf(repo, verbs),
      };
    case 'unpublished':
      return {
        ...row,
        issue: 'Later work isn’t on the pull request yet.',
        remedy: remedyOf(repo, verbs),
      };
    case 'unmerged':
      return {
        ...row,
        issue: `Later work isn’t merged into ${baseOf(repo)} yet.`,
        remedy: remedyOf(repo, verbs),
      };
    default:
      return row;
  }
}

function remedyOf(repo: RepoDelivery, verbs: ReadonlyMap<DeliveryVerb, DeliveryVerbModel>): string {
  const model = repo.verb === undefined ? undefined : verbs.get(repo.verb);
  if (model === undefined) return 'Refresh to check what can be delivered.';
  if (!model.enabled) {
    return `${model.label} isn’t available: ${model.reason ?? 'Action is not available.'}`;
  }
  switch (repo.state) {
    case 'ready-publish':
      return `Use ${model.label} to open a pull request.`;
    case 'unpublished':
      return `Use ${model.label} to push it to the pull request.`;
    case 'ready-merge':
    case 'unmerged':
      return `Use ${model.label} to merge it into ${baseOf(repo)}.`;
    default:
      return `Use ${model.label}.`;
  }
}

function deliveredRow(repo: RepoDelivery): ManifestRow {
  // Nothing is pending here, so no pending-work phrase rides along.
  const { work: _work, ...row } = baseRow(repo);
  return {
    ...row,
    issue:
      repo.state === 'published'
        ? 'Has a pull request.'
        : `Merged into ${baseOf(repo)} on this machine.`,
  };
}

function notDeliveredRows(
  snapshot: FeatureSnapshot,
  preflight: CompletionPreflightResult | null,
  preflightState: PreflightState,
  repos: readonly RepoDelivery[],
): ManifestRow[] {
  if (preflightState === 'loading') return [];
  if (preflightState === 'failed' || preflight === null) {
    return [...snapshot.repos].sort().map((repo) => ({
      repo,
      state: 'unavailable' as const,
      mark: markOf('unavailable'),
      issue: 'Delivery status couldn’t be read.',
    }));
  }
  const rows: ManifestRow[] = [];
  for (const repo of repos) {
    if (repo.state === 'untouched') {
      rows.push({ ...baseRow(repo), issue: 'This feature changed nothing here.' });
    } else if (repo.state === 'local-only') {
      rows.push({
        ...baseRow(repo),
        issue: repo.touched
          ? 'Kept on this machine; it can’t be published or merged from here.'
          : 'This feature changed nothing here, and it isn’t set up for publishing.',
      });
    } else if (repo.state === 'unknown') {
      const status = preflight.repos.find((candidate) => candidate.repo === repo.repo)?.status;
      rows.push({
        ...baseRow(repo),
        issue: `The server reported “${status ?? 'no status'}”, which this app doesn’t recognise.`,
      });
    }
  }
  const covered = new Set(repos.map((repo) => repo.repo));
  for (const repo of [...snapshot.repos].sort()) {
    if (covered.has(repo)) continue;
    rows.push({
      repo,
      state: 'unavailable',
      mark: markOf('unavailable'),
      issue: 'Not included in the delivery check.',
    });
  }
  return rows;
}

// --- Lead ---------------------------------------------------------------------

function leadOf(
  snapshot: FeatureSnapshot,
  models: readonly DeliveryVerbModel[],
  attention: readonly RepoDelivery[],
  outstanding: readonly RepoDelivery[],
): { primary: DeliveryVerbModel | null; blocker: string | null; verbs: DeliveryVerbModel[] } {
  const done = snapshot.status === 'Done';
  let lead = models.find((model) => model.primary) ?? null;
  // Before Done, Clean up must not lead while delivery is held: lead with
  // what holds it and keep cleanup secondary.
  if (!done && lead?.verb === 'cleanup') lead = null;
  const verbs = models.map((model) => ({ ...model, primary: model === lead }));
  const primary = verbs.find((model) => model.primary) ?? null;
  if (primary !== null) return { primary, blocker: null, verbs };

  const held = models.find(
    (model) => (model.verb === 'publish' || model.verb === 'merge') && model.pendingWork,
  );
  const markDone = models.find((model) => model.verb === 'mark-done');
  const firstAttention = attention[0];
  let blocker: string | null = null;
  if (firstAttention !== undefined) {
    const detail =
      firstAttention.state === 'failed'
        ? (firstAttention.error?.title ?? 'The last publish failed')
        : (firstAttention.blocker ?? 'The server reported a blocker');
    blocker = `${firstAttention.repo}: ${sentence(detail)}`;
  } else if (held !== undefined && !held.enabled && held.reason !== undefined) {
    blocker = `${held.label} isn’t available: ${held.reason}`;
  } else if (
    !done &&
    markDone !== undefined &&
    !markDone.enabled &&
    markDone.reason !== undefined
  ) {
    blocker = `Mark done isn’t available: ${markDone.reason}`;
  } else if (outstanding.length > 0) {
    blocker = 'Delivery is held. Refresh to check again.';
  }
  return { primary: null, blocker, verbs };
}

// --- Completed steps ------------------------------------------------------------

const RECONSTRUCTED_DONE_TITLE = 'Done';

const STEP_TITLES: Readonly<Record<CompletedStep['kind'], string>> = {
  publish: 'Published',
  'publish-updates': 'Published updates',
  merge: 'Merged',
  'merge-updates': 'Merged updates',
  'mark-done': 'Marked done',
  cleanup: 'Cleaned up',
};

const FAILED_TITLES: Readonly<Record<CompletedStep['kind'], string>> = {
  publish: 'Publish didn’t go through',
  'publish-updates': 'Publish updates didn’t go through',
  merge: 'Merge didn’t go through',
  'merge-updates': 'Merge updates didn’t go through',
  'mark-done': 'Mark done didn’t go through',
  cleanup: 'Clean up didn’t go through',
};

function kindOf(step: Pick<ConfirmedStep, 'verb' | 'label'>): CompletedStep['kind'] {
  const updates = /updates/i.test(step.label);
  switch (step.verb) {
    case 'publish':
      return updates ? 'publish-updates' : 'publish';
    case 'merge':
      return updates ? 'merge-updates' : 'merge';
    default:
      return step.verb;
  }
}

function confirmedResult(outcome: ConfirmedRepoOutcome): StepRepoResult {
  switch (outcome.outcome) {
    case 'published':
      return {
        repo: outcome.repo,
        result:
          outcome.kind === 'new' ? 'Opened a pull request.' : 'Pushed updates to its pull request.',
        tone: 'ok',
        ...(outcome.prUrl === undefined || outcome.prUrl === '' ? {} : { prUrl: outcome.prUrl }),
      };
    case 'merged':
      return { repo: outcome.repo, result: 'Merged into its base branch.', tone: 'ok' };
    case 'failed':
      return { repo: outcome.repo, result: `Failed: ${sentence(outcome.title)}`, tone: 'bad' };
    case 'not-attempted':
      return { repo: outcome.repo, result: 'Not attempted.', tone: 'muted' };
    case 'unknown':
      return { repo: outcome.repo, result: 'Result wasn’t confirmed.', tone: 'muted' };
  }
}

/**
 * Session-confirmed steps, plus — for first delivery and Done when this
 * session holds no record of them — a reconstruction from facts the server
 * still reports. Cleanup is never reconstructed: a missing worktree alone
 * cannot show that cleanup ran.
 */
export function completedSteps(
  snapshot: FeatureSnapshot,
  repos: readonly RepoDelivery[],
  session: readonly ConfirmedStep[],
): CompletedStep[] {
  const confirmed = session.map((step, index): CompletedStep => {
    const kind = kindOf(step);
    return {
      id: `delivery-step-${index}`,
      kind,
      verb: step.verb,
      title: step.accepted ? STEP_TITLES[kind] : FAILED_TITLES[kind],
      source: 'session',
      sessionIndex: index,
      confirmedAt: step.confirmedAt,
      accepted: step.accepted,
      summary: step.summary,
      repos: step.repos.map(confirmedResult),
      gaps: [],
    };
  });
  const known = new Set(confirmed.filter((step) => step.accepted).map((step) => step.kind));
  const reconstructed: CompletedStep[] = [];

  if (!known.has('publish')) {
    const withPullRequest = new Map<string, string>();
    for (const repo of repos) {
      if (repo.prUrl !== undefined) withPullRequest.set(repo.repo, repo.prUrl);
    }
    for (const status of snapshot.repoStatus ?? []) {
      if (status.prUrl !== undefined && status.prUrl !== '' && !withPullRequest.has(status.name)) {
        withPullRequest.set(status.name, status.prUrl);
      }
    }
    if (withPullRequest.size > 0) {
      const count = withPullRequest.size;
      reconstructed.push({
        id: 'delivery-step-reconstructed-publish',
        kind: 'publish',
        verb: 'publish',
        title: STEP_TITLES.publish,
        source: 'reconstructed',
        accepted: true,
        summary: `${repositories(count)} ${count === 1 ? 'has' : 'have'} a pull request.`,
        repos: [...withPullRequest.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([repo, prUrl]) => ({ repo, result: 'Has a pull request.', tone: 'ok', prUrl })),
        gaps: [GAP_WHEN_HOW, GAP_PULL_REQUEST],
      });
    }
  }

  if (!known.has('merge')) {
    // `unmerged` means merged before, with later work on top.
    const merged = repos.filter(
      (repo) => !repo.publishable && (repo.state === 'merged' || repo.state === 'unmerged'),
    );
    if (merged.length > 0) {
      reconstructed.push({
        id: 'delivery-step-reconstructed-merge',
        kind: 'merge',
        verb: 'merge',
        title: STEP_TITLES.merge,
        source: 'reconstructed',
        accepted: true,
        summary: `${repositories(merged.length)} ${merged.length === 1 ? 'reports' : 'report'} work merged on this machine.`,
        repos: merged.map((repo) => ({
          repo: repo.repo,
          result: `Reports work merged into ${baseOf(repo)}.`,
          tone: 'ok',
        })),
        gaps: [GAP_WHEN_HOW],
      });
    }
  }

  // A full local Merge confirmed here completes the feature itself; Done
  // needs no separate step then. Otherwise Done is a bare fact: its title
  // never claims someone marked it.
  if (!known.has('mark-done') && !known.has('merge') && snapshot.status === 'Done') {
    reconstructed.push({
      id: 'delivery-step-reconstructed-mark-done',
      kind: 'mark-done',
      verb: 'mark-done',
      title: RECONSTRUCTED_DONE_TITLE,
      source: 'reconstructed',
      accepted: true,
      summary: 'The feature reports Done.',
      repos: [],
      gaps: [GAP_WHEN_HOW, GAP_DONE_HOW],
    });
  }

  return [...reconstructed, ...confirmed];
}
