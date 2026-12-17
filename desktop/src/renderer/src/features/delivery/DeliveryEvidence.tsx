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
 * The evidence rows under the delivery summary: changes with their coverage,
 * verification through the run record, each repository's pull request in
 * plain language, the phases run with configuration, and past passes.
 *
 * Each row states what it knows and how much of it: partial totals carry
 * their coverage, missing repositories are named with why, and a failed read
 * offers a read-only Retry instead of reading as zero.
 */
import { useId, type ReactNode } from 'react';
import type { FeatureSnapshot, RelationshipChildView, RunDetailView } from '../../../../shared/ipc';
import { phasesFact } from '../aftercareReceipt';
import { spineStages } from '../featureView';
import { archiveRailSegments } from '../phaseRail';
import { PhaseRailTrack } from '../PhaseRailRow';
import { RefactorHistory } from '../refactor/RefactorHistory';
import type { RepoDelivery } from './deliveryRepos';
import { pullRequestLabel } from './deliverySummaryModel';
import {
  changesCoverage,
  type DeliveryEvidence as Evidence,
  type RepoEvidence,
  type ReviewEvidence,
} from './useDeliveryEvidence';

export interface DeliveryEvidenceProps {
  snapshot: FeatureSnapshot;
  run: RunDetailView | null;
  /** Classified repositories (`classifyRepos(preflight)`); empty while unknown. */
  repos: readonly RepoDelivery[];
  evidence: Evidence;
  onRetryRepo(repo: string): void;
  onRetryReview(): void;
  onOpenRunRecord(): void;
  onOpenChanges(): void;
  onOpenConfiguration(): void;
  /** Opens a pull request through the app's safe external opener. */
  onOpenPullRequest(url: string): void;
  onLoadFullChildHistory?: () => Promise<readonly RelationshipChildView[]>;
  /** The session's launch receipt for a settled pass, if this session launched it. */
  passReceiptFor?: (childId: string) => string | undefined;
  /** Opens pass history on this entry (a closure result's link). */
  focusPassHistoryId?: string | null;
}

export function DeliveryEvidence({
  snapshot,
  run,
  repos,
  evidence,
  onRetryRepo,
  onRetryReview,
  onOpenRunRecord,
  onOpenChanges,
  onOpenConfiguration,
  onOpenPullRequest,
  onLoadFullChildHistory,
  passReceiptFor,
  focusPassHistoryId = null,
}: DeliveryEvidenceProps): React.ReactElement {
  const titleId = useId();
  const pullRequests = pullRequestRows(snapshot, repos);
  const phases = phasesFact(snapshot, run);
  const phaseSegments = archiveRailSegments(spineStages(snapshot.pipeline), phases.stages - 1);
  const multiRepo = pullRequests.length > 1;

  return (
    <section className="delivery-evidence" aria-labelledby={titleId}>
      <h3 className="delivery-summary__section-title" id={titleId}>
        Evidence
      </h3>
      <dl className="delivery-evidence__rows">
        <EvidenceRow label="Changes" action="View changes" onAction={onOpenChanges}>
          <ChangesCell repos={evidence.repos} onRetryRepo={onRetryRepo} />
        </EvidenceRow>
        <EvidenceRow label="Verification" action="View run record" onAction={onOpenRunRecord}>
          <span className="delivery-evidence__quiet">Check results stay in the run record.</span>
        </EvidenceRow>
        {pullRequests.map((row) => (
          <EvidenceRow
            key={row.repo}
            label={multiRepo ? `Pull request · ${row.repo}` : 'Pull request'}
            action="Open on GitHub"
            actionLabel={`Open ${row.repo} pull request ${row.label} on GitHub`}
            external
            onAction={() => onOpenPullRequest(row.url)}
          >
            <code className="delivery-evidence__mono">{row.label}</code>
            <span>{[...row.clauses, ...commentClause(row.repo, evidence.review)].join(' · ')}</span>
          </EvidenceRow>
        ))}
        <EvidenceRow label="Phases run" action="Configuration" onAction={onOpenConfiguration}>
          <span className="delivery-evidence__pips">
            <PhaseRailTrack segments={phaseSegments} label="Phases run" tone="sealed" />
          </span>
          {phases.summary === null ? null : <span>{phases.summary}</span>}
        </EvidenceRow>
      </dl>
      {pullRequests.length > 0 && evidence.review.status === 'failed' ? (
        <p className="delivery-evidence__note" role="note">
          Review comments couldn’t be read: {evidence.review.error.title}.{' '}
          <button type="button" className="delivery-summary__link" onClick={onRetryReview}>
            Retry reading comments
          </button>
        </p>
      ) : null}
      <RefactorHistory
        entries={snapshot.childHistory ?? []}
        {...(snapshot.childHistoryTotal === undefined ? {} : { total: snapshot.childHistoryTotal })}
        {...(snapshot.childHistoryTruncated === undefined
          ? {}
          : { truncated: snapshot.childHistoryTruncated })}
        {...(onLoadFullChildHistory === undefined
          ? {}
          : { onLoadFullHistory: onLoadFullChildHistory })}
        {...(passReceiptFor === undefined ? {} : { receiptFor: passReceiptFor })}
        focusEntryId={focusPassHistoryId}
      />
    </section>
  );
}

function EvidenceRow({
  label,
  action,
  actionLabel,
  external = false,
  onAction,
  children,
}: {
  label: string;
  action: string;
  actionLabel?: string;
  external?: boolean;
  onAction(): void;
  children: ReactNode;
}): React.ReactElement {
  return (
    <div className="delivery-evidence__row">
      <dt className="delivery-evidence__label">{label}</dt>
      <dd className="delivery-evidence__fact">
        <span className="delivery-evidence__body">{children}</span>
        <button
          type="button"
          className="delivery-summary__button"
          {...(actionLabel === undefined ? {} : { 'aria-label': actionLabel })}
          onClick={onAction}
        >
          {action}
          {external ? <span aria-hidden="true"> ↗</span> : null}
        </button>
      </dd>
    </div>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "12 files · +80 −10 across 2 of 3 repositories", plus what is missing. */
export function changesSummary(repos: readonly RepoEvidence[]): string {
  const coverage = changesCoverage(repos);
  if (coverage.total === 0) return 'No repositories to read.';
  if (coverage.loading === coverage.total) return 'Reading changes…';
  if (coverage.covered === 0) {
    return coverage.missing.every((repo) => repo.status === 'reclaimed')
      ? 'Worktrees were removed, so changes can’t be inspected here.'
      : 'Changes couldn’t be read.';
  }
  const prefix = coverage.truncated ? 'At least ' : '';
  const totals = `${prefix}${plural(coverage.files, 'file', 'files')} · +${coverage.additions} −${coverage.deletions}`;
  const scope =
    coverage.covered === coverage.total
      ? coverage.total === 1
        ? ''
        : ` across ${plural(coverage.total, 'repository', 'repositories')}`
      : ` across ${coverage.covered} of ${plural(coverage.total, 'repository', 'repositories')}`;
  return `${totals}${scope}`;
}

function ChangesCell({
  repos,
  onRetryRepo,
}: {
  repos: readonly RepoEvidence[];
  onRetryRepo(repo: string): void;
}): React.ReactElement {
  // Only repositories whose read is not a plain success are itemised.
  const notes = repos.filter((repo) => repo.status !== 'ready');
  return (
    <span className="delivery-evidence__changes">
      <span className="delivery-evidence__mono">{changesSummary(repos)}</span>
      {notes.length === 0 || repos.length === 0 ? null : (
        <ul className="delivery-evidence__repo-notes" aria-label="Repositories not fully read">
          {notes.map((repo) => (
            <li key={repo.repo}>
              <code className="delivery-evidence__mono">{repo.repo}</code>{' '}
              <span>{repoNote(repo)}</span>
              {repo.status === 'failed' ? (
                <>
                  {' '}
                  <button
                    type="button"
                    className="delivery-summary__link"
                    aria-label={`Retry reading ${repo.repo} changes`}
                    onClick={() => onRetryRepo(repo.repo)}
                  >
                    Retry
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

function repoNote(repo: RepoEvidence): string {
  switch (repo.status) {
    case 'loading':
      return 'Reading…';
    case 'empty':
      return 'No file changes.';
    case 'reclaimed':
      return 'Worktree removed; changes can’t be inspected here.';
    case 'failed':
      return `Couldn’t read changes${repo.error === undefined ? '.' : `: ${repo.error.title}.`}`;
    case 'ready':
      return '';
  }
}

interface PullRequestRow {
  repo: string;
  url: string;
  label: string;
  clauses: string[];
}

/**
 * One row per repository with a pull request. A pull request proves it
 * exists — never that it was merged remotely or deployed.
 */
function pullRequestRows(
  snapshot: FeatureSnapshot,
  repos: readonly RepoDelivery[],
): PullRequestRow[] {
  const rows = new Map<string, PullRequestRow>();
  const statusOf = new Map((snapshot.repoStatus ?? []).map((status) => [status.name, status]));
  const names = new Set([...repos.map((repo) => repo.repo), ...statusOf.keys()]);
  for (const name of [...names].sort()) {
    const repo = repos.find((candidate) => candidate.repo === name);
    const status = statusOf.get(name);
    const url = repo?.prUrl ?? (status?.prUrl === '' ? undefined : status?.prUrl);
    if (url === undefined) continue;
    const clauses: string[] = [];
    const state = stateClause(repo);
    if (state !== null) clauses.push(state);
    const freshness = (repo?.freshness ?? status?.freshness ?? '').trim().toLocaleLowerCase();
    if (freshness !== '' && freshness !== 'unknown') clauses.push(freshness);
    rows.set(name, { repo: name, url, label: pullRequestLabel(url), clauses });
  }
  return [...rows.values()];
}

function stateClause(repo: RepoDelivery | undefined): string | null {
  switch (repo?.state) {
    case undefined:
      return null;
    case 'published':
      return 'Published from this run';
    case 'unpublished':
      return 'Later commits not pushed yet';
    case 'failed':
      return 'Last publish failed';
    case 'blocked':
      return 'Delivery blocked';
    default:
      return null;
  }
}

function commentClause(repo: string, review: ReviewEvidence): string[] {
  switch (review.status) {
    case 'none':
      return [];
    case 'loading':
      return ['checking comments…'];
    case 'failed':
      return ['comments couldn’t be read'];
    case 'ready': {
      const count = review.result.repos.find((group) => group.repo === repo)?.comments.length ?? 0;
      return [
        count === 0
          ? 'no unresolved comments'
          : `${count} unresolved comment${count === 1 ? '' : 's'}`,
      ];
    }
  }
}
