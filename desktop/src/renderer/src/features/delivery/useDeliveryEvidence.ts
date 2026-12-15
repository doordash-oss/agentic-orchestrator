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
 * Supplemental delivery evidence, read on demand while the summary is
 * visible: each repository's diff and the pull requests' review feedback.
 *
 * Each read is independent and reports its own status, so a failure in one
 * never hides another and never blocks a delivery verb. A failed read is
 * never read as zero: "known zero" exists only when the diff read succeeded
 * with no files, and "no unresolved comments" only when the feedback read
 * succeeded.
 *
 * Every fetch is keyed by feature, run, repository names and generation; a
 * result that arrives after the key moved on is dropped, so a late answer
 * cannot populate another run. The effect keys on the repository *names*, not
 * the array identity, so ordinary polling does not refetch.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanonicalError,
  FetchReviewFeedbackResult,
  RepositoryDiffResult,
} from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

/** The server's code for a repository whose worktree is gone (reclaimed). */
export const WORKTREE_UNAVAILABLE_CODE = 'repository_worktree_unavailable';

/**
 * - `loading` — the read is in flight.
 * - `ready` — the read succeeded with changed files.
 * - `empty` — the read succeeded with no changed files (a known zero).
 * - `reclaimed` — the worktree is gone; there is nothing left to inspect.
 * - `failed` — the read failed; Retry may recover it.
 */
export type RepoEvidenceStatus = 'loading' | 'ready' | 'empty' | 'reclaimed' | 'failed';

export interface RepoEvidence {
  repo: string;
  status: RepoEvidenceStatus;
  files: number;
  additions: number;
  deletions: number;
  /** The server capped the file list; totals are a lower bound. */
  truncated: boolean;
  error?: CanonicalError;
}

export type ReviewEvidence =
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'ready'; result: FetchReviewFeedbackResult }
  | { status: 'failed'; error: CanonicalError };

export interface DeliveryEvidence {
  repos: RepoEvidence[];
  review: ReviewEvidence;
}

export interface DeliveryEvidenceHandle extends DeliveryEvidence {
  /** Re-reads one repository's diff (read-only). */
  retryRepo(repo: string): void;
  /** Re-reads review feedback (read-only). */
  retryReview(): void;
  /** Re-reads everything, e.g. after a confirmed delivery. */
  reload(): void;
}

export interface DeliveryEvidenceInput {
  featureId: string;
  run: number;
  repos: readonly string[];
  /** Whether any repository has a pull request; without one there is no feedback to read. */
  hasPullRequest: boolean;
  /** Fetch only while the summary is visible. */
  enabled: boolean;
  /** Bump to re-read after a confirmed delivery. */
  generation?: number;
}

export const EMPTY_DELIVERY_EVIDENCE: DeliveryEvidence = { repos: [], review: { status: 'none' } };

/** Classifies one diff read. */
export function repoEvidenceOf(repo: string, result: RepositoryDiffResult): RepoEvidence {
  const base = { repo, files: 0, additions: 0, deletions: 0, truncated: false };
  if (result.error !== undefined) {
    return {
      ...base,
      status: result.error.code === WORKTREE_UNAVAILABLE_CODE ? 'reclaimed' : 'failed',
      error: result.error,
    };
  }
  let additions = 0;
  let deletions = 0;
  for (const file of result.files) {
    additions += file.addedLines ?? 0;
    deletions += file.removedLines ?? 0;
  }
  return {
    ...base,
    status: result.files.length === 0 ? 'empty' : 'ready',
    files: result.files.length,
    additions,
    deletions,
    truncated: result.truncated === true,
  };
}

/** Classifies a rejected diff read. */
export function repoEvidenceFromRejection(repo: string, err: unknown): RepoEvidence {
  const error = parseIpcError(err);
  return {
    repo,
    status: error.code === WORKTREE_UNAVAILABLE_CODE ? 'reclaimed' : 'failed',
    files: 0,
    additions: 0,
    deletions: 0,
    truncated: false,
    error,
  };
}

function loadingRepo(repo: string): RepoEvidence {
  return { repo, status: 'loading', files: 0, additions: 0, deletions: 0, truncated: false };
}

export interface ChangesCoverage {
  files: number;
  additions: number;
  deletions: number;
  /** Repositories whose read succeeded (with changes or a known zero). */
  covered: number;
  total: number;
  loading: number;
  truncated: boolean;
  /** Repositories not counted, with why. */
  missing: RepoEvidence[];
}

/** Totals over the repositories that were read, with how many that is. */
export function changesCoverage(repos: readonly RepoEvidence[]): ChangesCoverage {
  const counted = repos.filter((repo) => repo.status === 'ready' || repo.status === 'empty');
  return {
    files: counted.reduce((sum, repo) => sum + repo.files, 0),
    additions: counted.reduce((sum, repo) => sum + repo.additions, 0),
    deletions: counted.reduce((sum, repo) => sum + repo.deletions, 0),
    covered: counted.length,
    total: repos.length,
    loading: repos.filter((repo) => repo.status === 'loading').length,
    truncated: counted.some((repo) => repo.truncated),
    missing: repos.filter((repo) => repo.status === 'reclaimed' || repo.status === 'failed'),
  };
}

export function useDeliveryEvidence(input: DeliveryEvidenceInput): DeliveryEvidenceHandle {
  const { featureId, run, repos, hasPullRequest, enabled, generation = 0 } = input;
  const [local, setLocal] = useState(0);
  const [evidence, setEvidence] = useState<DeliveryEvidence & { key: string }>({
    ...EMPTY_DELIVERY_EVIDENCE,
    key: '',
  });
  // NUL cannot occur inside a repository name, so no set of names can forge
  // the key of a different set.
  const repoKey = repos.join('\u0000');
  const key = [featureId, run, repoKey, generation, local, hasPullRequest ? 1 : 0].join('\u0001');
  const keyRef = useRef(key);
  keyRef.current = key;
  const reposRef = useRef(repos);
  reposRef.current = repos;
  // One attempt counter per read, so a superseded retry cannot land.
  const attempts = useRef(new Map<string, number>());

  const readRepo = useCallback(
    (repo: string, forKey: string) => {
      const slot = `repo:${repo}`;
      const attempt = (attempts.current.get(slot) ?? 0) + 1;
      attempts.current.set(slot, attempt);
      const land = (next: RepoEvidence) => {
        if (keyRef.current !== forKey || attempts.current.get(slot) !== attempt) return;
        setEvidence((previous) =>
          previous.key !== forKey
            ? previous
            : {
                ...previous,
                repos: previous.repos.map((entry) => (entry.repo === repo ? next : entry)),
              },
        );
      };
      window.agentico.getRepositoryDiff({ featureId, repo }).then(
        (result) => land(repoEvidenceOf(repo, result)),
        (err: unknown) => land(repoEvidenceFromRejection(repo, err)),
      );
    },
    [featureId],
  );

  const readReview = useCallback(
    (forKey: string) => {
      const slot = 'review';
      const attempt = (attempts.current.get(slot) ?? 0) + 1;
      attempts.current.set(slot, attempt);
      const land = (review: ReviewEvidence) => {
        if (keyRef.current !== forKey || attempts.current.get(slot) !== attempt) return;
        setEvidence((previous) => (previous.key !== forKey ? previous : { ...previous, review }));
      };
      window.agentico.fetchReviewFeedback({ featureId }).then(
        (result) => land({ status: 'ready', result }),
        (err: unknown) => land({ status: 'failed', error: parseIpcError(err) }),
      );
    },
    [featureId],
  );

  useEffect(() => {
    if (!enabled || repoKey === '') {
      setEvidence({ ...EMPTY_DELIVERY_EVIDENCE, key });
      return;
    }
    const names = [...reposRef.current];
    setEvidence({
      key,
      repos: names.map(loadingRepo),
      review: hasPullRequest ? { status: 'loading' } : { status: 'none' },
    });
    for (const repo of names) readRepo(repo, key);
    if (hasPullRequest) readReview(key);
    // `key` already folds in featureId, run, repo names, generation and reload.
  }, [enabled, key, repoKey, hasPullRequest, readRepo, readReview]);

  const retryRepo = useCallback(
    (repo: string) => {
      const forKey = keyRef.current;
      setEvidence((previous) =>
        previous.key !== forKey
          ? previous
          : {
              ...previous,
              repos: previous.repos.map((entry) =>
                entry.repo === repo ? loadingRepo(repo) : entry,
              ),
            },
      );
      readRepo(repo, forKey);
    },
    [readRepo],
  );

  const retryReview = useCallback(() => {
    const forKey = keyRef.current;
    setEvidence((previous) =>
      previous.key !== forKey ? previous : { ...previous, review: { status: 'loading' } },
    );
    readReview(forKey);
  }, [readReview]);

  const reload = useCallback(() => setLocal((value) => value + 1), []);

  // Until the effect commits for a new key, show nothing from the old one.
  const current = evidence.key === key ? evidence : EMPTY_DELIVERY_EVIDENCE;
  return { repos: current.repos, review: current.review, retryRepo, retryReview, reload };
}
