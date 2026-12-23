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

import { useEffect, useState } from 'react';
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  CopyIcon,
  RefreshIcon,
  SettingsIcon,
} from '../../components/icons';
import type { FeatureSnapshot, RelationshipChildView, RunDetailView } from '../../../../shared/ipc';
import { phasesFact, sentenceCase } from '../aftercareReceipt';
import { formatDuration } from '../featureView';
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
  onReviewComments?(): void;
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
  onReviewComments,
  onOpenRunRecord,
  onOpenChanges,
  onOpenConfiguration,
  onOpenPullRequest,
  onLoadFullChildHistory,
  passReceiptFor,
  focusPassHistoryId = null,
}: DeliveryEvidenceProps): React.ReactElement {
  const pullRequests = pullRequestRows(snapshot, repos);
  const phases = phasesFact(snapshot, run);
  const longest = Math.max(1, ...phases.entries.map((entry) => entry.seconds ?? 0));
  const review = evidence.review;

  return (
    <section className="delivery-evidence" aria-label="Evidence">
      {pullRequests.length > 0 ? (
        <section className="delivery-summary__section">
          <div className="delivery-evidence__heading">
            <h3 className="delivery-summary__section-title">
              {pullRequests.length === 1 ? 'Pull request' : 'Pull requests'}
            </h3>
            {review.status === 'ready' || review.status === 'loading' ? (
              <button
                type="button"
                className="delivery-icon-button"
                aria-label="Refresh review comments"
                title="Refresh review comments"
                disabled={review.status === 'loading'}
                onClick={onRetryReview}
              >
                <RefreshIcon />
              </button>
            ) : null}
          </div>
          <ul className="delivery-prs" aria-label="Pull requests">
            {pullRequests.map((row) => (
              <li className="delivery-pr" key={row.repo}>
                <div className="delivery-pr__top">
                  <button
                    type="button"
                    className="delivery-pr__open"
                    aria-label={`Open ${row.repo} pull request ${row.label} on GitHub`}
                    onClick={() => onOpenPullRequest(row.url)}
                  >
                    <svg
                      aria-hidden="true"
                      width="19"
                      height="19"
                      viewBox="0 0 20 20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <circle cx="4" cy="4" r="2" />
                      <circle cx="4" cy="16" r="2" />
                      <circle cx="16" cy="16" r="2" />
                      <path d="M4 6v8M16 14V8q0-4-4-4H9m2.5-2.5L9 4l2.5 2.5" />
                    </svg>
                    <span>{row.repo}</span>
                    <code>{row.label}</code>
                    <ArrowUpRightIcon />
                  </button>
                  <CopyPullRequest key={row.url} row={row} />
                </div>
                {row.branch ? (
                  <div className="delivery-pr__route">
                    <code>{row.branch}</code>
                    {row.base ? (
                      <>
                        <span aria-hidden="true">→</span>
                        <span className="sr-only">to</span>
                        <code>{row.base}</code>
                      </>
                    ) : null}
                  </div>
                ) : null}
                <div className="delivery-pr__facts">
                  {row.clauses.map((clause) => (
                    <span key={clause}>{clause}</span>
                  ))}
                  <ReviewCount repo={row.repo} review={review} onReview={onReviewComments} />
                </div>
              </li>
            ))}
          </ul>
          {review.status === 'failed' ? (
            <p className="delivery-evidence__note" role="note">
              Review comments couldn’t be read. {review.error.title}{' '}
              <button type="button" className="delivery-summary__link" onClick={onRetryReview}>
                Retry reading comments
              </button>
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="delivery-summary__section">
        <div className="delivery-evidence__heading">
          <h3 className="delivery-summary__section-title">Run details</h3>
          <button type="button" className="delivery-evidence__link" onClick={onOpenConfiguration}>
            <SettingsIcon />
            Configuration
          </button>
        </div>
        <div className="delivery-run">
          <div className="delivery-run__row">
            <ChangesCell repos={evidence.repos} onRetryRepo={onRetryRepo} />
            <button type="button" className="delivery-evidence__link" onClick={onOpenChanges}>
              View changes
              <ChevronRightIcon />
            </button>
          </div>
          <div className="delivery-run__row">
            <span>Verification &amp; logs</span>
            <button type="button" className="delivery-evidence__link" onClick={onOpenRunRecord}>
              View run record
              <ChevronRightIcon />
            </button>
          </div>
          {phases.summary === null ? (
            <div className="delivery-run__row">
              <span className="delivery-summary__quiet">Phase details unavailable</span>
              {run?.cost !== undefined ? <code>${run.cost.totalUsd.toFixed(2)}</code> : null}
            </div>
          ) : (
            <details className="delivery-phases" aria-label="Phases run">
              <summary>
                <span className="delivery-phases__track" aria-hidden="true">
                  {phases.entries.map((entry) => (
                    <span key={entry.label} data-recorded={entry.recorded} title={entry.label} />
                  ))}
                </span>
                <span>{phases.summary}</span>
                {run?.cost !== undefined ? <code>${run.cost.totalUsd.toFixed(2)}</code> : null}
                <ChevronRightIcon />
              </summary>
              <table aria-label="Time and cost by phase">
                <thead>
                  <tr>
                    <th>Phase</th>
                    <th>Time</th>
                    <th>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {phases.entries.map(({ label, seconds, usd }) => (
                    <tr key={label}>
                      <th scope="row">{label}</th>
                      <td>
                        <span className="delivery-phases__time">
                          {seconds !== undefined ? (
                            <meter aria-hidden="true" min={0} max={longest} value={seconds} />
                          ) : null}
                          <span>{seconds === undefined ? '—' : formatDuration(seconds)}</span>
                        </span>
                      </td>
                      <td>{usd === undefined ? '—' : `$${usd.toFixed(2)}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="delivery-evidence__note">A dash means no value was recorded.</p>
            </details>
          )}
        </div>
      </section>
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

function CopyPullRequest({ row }: { row: PullRequestRow }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = window.setTimeout(() => setResult(null), 2500);
    return () => window.clearTimeout(timer);
  }, [result]);
  return (
    <div className="delivery-pr__copy">
      <span role="status">
        {result === 'copied' ? 'Copied' : result === 'failed' ? 'Copy failed' : null}
      </span>
      <button
        type="button"
        className="delivery-icon-button"
        title="Copy pull request link"
        aria-label={`Copy ${row.repo} pull request link`}
        onClick={() => {
          void window.agentico.writeClipboardText(row.url).then(
            () => setResult('copied'),
            () => setResult('failed'),
          );
        }}
      >
        <CopyIcon />
      </button>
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
  const notes = repos.filter(
    (repo) =>
      repo.status === 'reclaimed' ||
      repo.status === 'failed' ||
      (repos.length > 1 && repo.status === 'loading'),
  );
  const coverage = changesCoverage(repos);
  const total = coverage.additions + coverage.deletions;
  const addedBlocks =
    coverage.additions === 0
      ? 0
      : coverage.deletions === 0
        ? 10
        : Math.max(1, Math.min(9, Math.round((10 * coverage.additions) / total)));
  return (
    <div className="delivery-evidence__changes">
      <span className="delivery-diff">
        <span className="delivery-evidence__mono">{changesSummary(repos)}</span>
        {total > 0 ? (
          <span className="delivery-diff__scale" aria-hidden="true">
            {Array.from({ length: 10 }, (_, index) => (
              <i key={index} data-added={index < addedBlocks} />
            ))}
          </span>
        ) : null}
      </span>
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
    </div>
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
  branch: string | undefined;
  base: string | undefined;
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
    if (freshness !== '' && freshness !== 'unknown') {
      clauses.push(
        freshness === 'up_to_date' && repo?.baseBranch
          ? `Up to date with ${repo.baseBranch}`
          : sentenceCase(freshness),
      );
    }
    rows.set(name, {
      repo: name,
      url,
      label: pullRequestLabel(url),
      clauses,
      branch: repo?.branch,
      base: repo?.baseBranch,
    });
  }
  return [...rows.values()];
}

function stateClause(repo: RepoDelivery | undefined): string | null {
  switch (repo?.state) {
    case undefined:
      return null;
    case 'published':
      return 'Published';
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

function ReviewCount({
  repo,
  review,
  onReview,
}: {
  repo: string;
  review: ReviewEvidence;
  onReview: (() => void) | undefined;
}) {
  switch (review.status) {
    case 'none':
      return null;
    case 'loading':
      return <span>Checking comments…</span>;
    case 'failed':
      return <span>Comments unavailable</span>;
    case 'ready': {
      const count = review.result.repos.find((group) => group.repo === repo)?.comments.length ?? 0;
      if (count === 0) return <span>No unresolved comments</span>;
      const text = plural(count, 'unresolved comment', 'unresolved comments');
      return (
        <span data-attention="true">
          {onReview ? (
            <button type="button" className="delivery-summary__link" onClick={onReview}>
              {text}
            </button>
          ) : (
            text
          )}
        </span>
      );
    }
  }
}
