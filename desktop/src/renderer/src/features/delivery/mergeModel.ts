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
 * What a local Merge would do, read only from the reviewed preflight and
 * feature snapshot, and what a stopped Merge is known to have done.
 *
 * The server visits every repository of the feature in its own order —
 * untouched and publishable members included — commits uncommitted changes,
 * merges the feature branch into the base branch and stops at the first
 * error. There is no selective merge. Nothing here derives git state: a
 * repository counts as merged after a failure only when the refreshed
 * preflight says so.
 *
 * The scope rows, change signatures and failing-repository parsing are also
 * shared by Mark done and Clean up.
 */
import type {
  CanonicalError,
  CompletionPreflightResult,
  FeatureSnapshot,
} from '../../../../shared/ipc';
import type { ConsequenceMark } from '../operations/OperationSheet';
import { classifyRepo, pendingWorkPhrase, type RepoDelivery } from './deliveryRepos';

/** Uncommitted file paths listed before the rest folds into a disclosure. */
export const VISIBLE_FILES = 5;

export type MergeRowPosition =
  'blocked' | 'rebasing' | 'behind' | 'ready' | 'merged' | 'nothing' | 'unknown';

/** Whether a repository's uncommitted changes are reported, unverified or ruled out. */
export type ChangesKnowledge = 'reported' | 'unverified' | 'clean';

export interface ScopeRow {
  repo: string;
  delivery: RepoDelivery;
  position: MergeRowPosition;
  /** Margin state word; always shown beside its glyph, never colour alone. */
  word: string;
  glyph: string;
  /** "2 commits · uncommitted changes", or what is known instead. */
  pending: string;
  /** "Publishable · untouched" — why a repository with no work is still visited. */
  membership: string;
  /** Plain explanation of a blocker or a rebase in progress. */
  blocker?: string;
  changes: ChangesKnowledge;
}

const POSITION: Readonly<Record<MergeRowPosition, { word: string; glyph: string }>> = {
  blocked: { word: 'Blocked', glyph: '⊘' },
  rebasing: { word: 'Rebase in progress', glyph: '⊘' },
  behind: { word: 'Behind base', glyph: '↓' },
  ready: { word: 'Will merge', glyph: '→' },
  merged: { word: 'Merged', glyph: '✓' },
  nothing: { word: 'Nothing to merge', glyph: '·' },
  unknown: { word: 'Status unknown', glyph: '?' },
};

/** The server's preflight blockers, explained. */
const BLOCKER_TEXT: Readonly<Record<string, string>> = {
  'worktree not available':
    'The working copy is missing, so Merge cannot reach this repository. Restore it or start a new run.',
  'rebase target not found': 'The base branch to merge into could not be found.',
  'rebase already in progress':
    'A rebase is in progress in this working copy. Finish or abort it before merging.',
};

/** Snapshot rebase states that mean a rebase is running or stopped mid-way. */
const REBASING: ReadonlySet<string> = new Set(['pending', 'running', 'conflict']);

export function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

export function changesOf(repo: Pick<RepoDelivery, 'dirty'>): ChangesKnowledge {
  if (repo.dirty === true) return 'reported';
  if (repo.dirty === false) return 'clean';
  return 'unverified';
}

function scopeRow(delivery: RepoDelivery, snapshot: Pick<FeatureSnapshot, 'repoStatus'>): ScopeRow {
  const rebaseStatus = snapshot.repoStatus?.find((s) => s.name === delivery.repo)?.rebaseStatus;
  const rebasing =
    delivery.blocker === 'rebase already in progress' ||
    (rebaseStatus !== undefined && REBASING.has(rebaseStatus));
  const hasWork = (delivery.commits ?? 0) > 0 || delivery.dirty === true;
  const position: MergeRowPosition = rebasing
    ? 'rebasing'
    : delivery.blocker !== undefined || delivery.state === 'blocked'
      ? 'blocked'
      : delivery.freshness === 'behind'
        ? 'behind'
        : delivery.state === 'unknown'
          ? 'unknown'
          : delivery.state === 'ready-merge' || delivery.state === 'unmerged' || hasWork
            ? 'ready'
            : delivery.state === 'merged'
              ? 'merged'
              : 'nothing';
  const changes = changesOf(delivery);
  const pending = [
    pendingWorkPhrase(delivery),
    changes === 'unverified' ? 'uncommitted changes not reported' : '',
  ]
    .filter((part) => part !== '')
    .join(' · ');
  const membership = [
    delivery.publishable ? 'Publishable' : 'Local',
    delivery.touched ? '' : 'untouched',
  ]
    .filter((part) => part !== '')
    .join(' · ');
  const blocker = rebasing
    ? BLOCKER_TEXT['rebase already in progress']!
    : delivery.blocker !== undefined
      ? (BLOCKER_TEXT[delivery.blocker] ?? sentence(delivery.blocker))
      : delivery.state === 'blocked'
        ? 'The server reports this repository as blocked.'
        : undefined;
  return {
    repo: delivery.repo,
    delivery,
    position,
    ...POSITION[position],
    pending: pending === '' ? 'No pending work' : pending,
    membership,
    ...(blocker === undefined ? {} : { blocker }),
    changes,
  };
}

/**
 * Every repository the server visits, in the server's order (the preflight
 * lists the feature's repositories as the server stores them).
 */
export function scopeRows(
  snapshot: Pick<FeatureSnapshot, 'repoStatus'>,
  preflight: CompletionPreflightResult,
): ScopeRow[] {
  return preflight.repos.map((repo) => scopeRow(classifyRepo(repo), snapshot));
}

/** Rows whose blocker or rebase makes Merge unsafe to confirm. */
export function blockingRows(rows: readonly ScopeRow[]): ScopeRow[] {
  return rows.filter((row) => row.position === 'blocked' || row.position === 'rebasing');
}

/** Consent is needed when any repository reports, or does not rule out, uncommitted changes. */
export function changesConsentRequired(rows: readonly ScopeRow[]): boolean {
  return rows.some((row) => row.changes !== 'clean');
}

/** Everything about a row the reader consented to. A same-count file change still differs. */
export function rowSignature(row: ScopeRow): string {
  const d = row.delivery;
  return JSON.stringify([
    row.repo,
    d.state,
    d.branch ?? null,
    d.baseBranch ?? null,
    d.commits ?? null,
    d.dirty ?? null,
    d.dirtyFiles,
    d.dirtyFileTotal ?? null,
    d.freshness ?? null,
    d.blocker ?? null,
    row.position,
  ]);
}

export interface MarkedRow<T> {
  row: T;
  mark?: ConsequenceMark;
}

/**
 * Marks how `after` moved from `before`: new rows, changed rows, and rows
 * that are no longer present (kept at the end, marked removed).
 */
export function markRows<T extends { repo: string }>(
  before: readonly T[],
  after: readonly T[],
  signature: (row: T) => string,
): MarkedRow<T>[] {
  const previous = new Map(before.map((row) => [row.repo, signature(row)]));
  const marked: MarkedRow<T>[] = after.map((row) => {
    const was = previous.get(row.repo);
    if (was === undefined) return { row, mark: 'added' };
    return was === signature(row) ? { row } : { row, mark: 'changed' };
  });
  const present = new Set(after.map((row) => row.repo));
  for (const row of before) {
    if (!present.has(row.repo)) marked.push({ row, mark: 'removed' });
  }
  return marked;
}

/** True when any row was added, changed or removed. */
export function hasMarks(rows: readonly MarkedRow<unknown>[]): boolean {
  return rows.some((row) => row.mark !== undefined);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The repository a stopped command names: the server prefixes its error with
 * `"<repo>: "`. Only known names count; the longest match wins.
 */
export function failingRepoOf(
  error: Pick<CanonicalError, 'diagnostics' | 'summary'>,
  names: readonly string[],
): string | undefined {
  const sorted = [...names].sort((a, b) => b.length - a.length);
  for (const text of [error.diagnostics ?? '', error.summary]) {
    for (const name of sorted) {
      if (new RegExp(`(^|[\\s"'(\`])${escapeRegExp(name)}: `).test(text)) return name;
    }
  }
  return undefined;
}

export type StoppedOutcome = 'merged' | 'failed' | 'not-attempted' | 'unknown';

export interface StoppedRepo {
  repo: string;
  outcome: StoppedOutcome;
  note: string;
}

export interface MergeFailureReport {
  failing?: string;
  repos: StoppedRepo[];
  /** False when the refreshed status could not be read. */
  refreshed: boolean;
}

/**
 * What a stopped Merge is known to have done. `reviewed` is the scope as
 * confirmed (server order); `after` is the refreshed classification, or null
 * when it could not be read.
 */
export function mergeFailureReport(
  reviewed: readonly ScopeRow[],
  after: readonly RepoDelivery[] | null,
  error: Pick<CanonicalError, 'diagnostics' | 'summary'>,
): MergeFailureReport {
  const failing = failingRepoOf(
    error,
    reviewed.map((row) => row.repo),
  );
  const stop = failing === undefined ? -1 : reviewed.findIndex((row) => row.repo === failing);
  const repos = reviewed.map((row, index): StoppedRepo => {
    const fresh = after?.find((repo) => repo.repo === row.repo);
    const mayCommit = row.changes !== 'clean';
    if (fresh?.state === 'merged' && row.delivery.state !== 'merged') {
      return {
        repo: row.repo,
        outcome: 'merged',
        note: 'Merged — the refreshed status confirms it.',
      };
    }
    if (row.repo === failing) {
      return {
        repo: row.repo,
        outcome: 'failed',
        note: mayCommit
          ? 'Merge stopped here. It may have committed uncommitted files before stopping.'
          : 'Merge stopped here.',
      };
    }
    if (stop >= 0 && index > stop) {
      return {
        repo: row.repo,
        outcome: 'not-attempted',
        note: 'Not attempted — Merge stopped before reaching it.',
      };
    }
    if (stop >= 0) {
      return {
        repo: row.repo,
        outcome: 'unknown',
        note: `Visited before the stop; the refreshed status does not confirm a merge.${
          mayCommit ? ' Uncommitted files may have been committed.' : ''
        }`,
      };
    }
    return {
      repo: row.repo,
      outcome: 'unknown',
      note: `Unknown — the server did not name the repository that failed.${
        mayCommit ? ' Uncommitted files may have been committed.' : ''
      }`,
    };
  });
  return { ...(failing === undefined ? {} : { failing }), repos, refreshed: after !== null };
}

/**
 * A direct read of the feature and its delivery status, for confirming an
 * outcome after the dialog may have closed. Null when it cannot be read.
 */
export async function readDeliveryState(featureId: string): Promise<{
  snapshot: FeatureSnapshot;
  preflight: CompletionPreflightResult;
  repos: RepoDelivery[];
} | null> {
  try {
    const [snapshot, preflight] = await Promise.all([
      window.agentico.getFeature(featureId),
      window.agentico.preflightCompletion({ featureId }),
    ]);
    if (snapshot.id !== featureId || preflight.featureId !== featureId) return null;
    return { snapshot, preflight, repos: preflight.repos.map(classifyRepo) };
  } catch {
    return null;
  }
}

/** "api, web and tools". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
