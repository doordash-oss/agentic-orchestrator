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
 * The reviewed submission of one creation draft, from the first activation
 * to a definite outcome. A sent request is frozen; a lost reply keeps it as
 * a read-only record that is never silently resent. The server remembers a
 * creation key only in its own process and only for a bounded number of
 * results, so an identical retry is offered directly only while the
 * connection is known to be continuous; otherwise the user first rules out
 * the features the request might already have created.
 */
import type {
  CanonicalError,
  CreateFeatureInput,
  FeatureSummaryView,
  RepositorySourceExpectation,
} from '../../../shared/ipc';
import { sameRepoIdentity } from './repoSelections';

/** The follow-up a confirmed creation asks for once its feature exists. */
export type CreationFollowUp = 'start' | 'setup';

/** A creation's follow-up as the created feature shows it. */
export type CreationFollowUpState =
  | { action: CreationFollowUp; state: 'pending' }
  | { action: CreationFollowUp; state: 'failed'; error: CanonicalError };

/** Whether the server that received the request is provably the same process. */
export type SubmissionContinuity = 'same' | 'unknown';

export interface SubmittedCreation {
  /** The exact request sent; an identical retry resends it unchanged. */
  request: CreateFeatureInput;
  /** The confirmed follow-up: start orchestration, or set up only. */
  autoStart: boolean;
  /** Wall-clock send time (ISO 8601), for matching and display. */
  sentAt: string;
  /** The server the request went to; a record never travels to another. */
  serverKey: string | null;
}

export type SubmissionRecord =
  | { status: 'sending'; submitted: SubmittedCreation }
  | {
      status: 'uncertain';
      submitted: SubmittedCreation;
      continuity: SubmissionContinuity;
      error: CanonicalError;
      /** The user declared that none of the listed features is this one. */
      noneMatch: boolean;
    };

/**
 * Codes that leave a creation's outcome unknown: the reply never arrived
 * from the server that may have acted on it. Every other rejection is a
 * definite answer the user can correct.
 */
const UNCERTAIN_CREATION_CODES: ReadonlySet<string> = new Set([
  'E_REQUEST_TIMEOUT',
  'E_SERVER_SWITCHED',
  'E_IPC_UNREACHABLE',
  'E_NOT_CONNECTED',
  'E_GATEWAY',
  'E_REMOTE_SERVER_LOST_REPROBING',
  'E_REMOTE_SERVER_LOST',
  'E_REMOTE_UNREACHABLE',
  'E_SERVER_EXITED',
  'E_EXTERNAL_RUNTIME_UNRESPONSIVE',
]);

/** Codes after which the server process that holds the key may be gone. */
const DISCONTINUOUS_CODES: ReadonlySet<string> = new Set([
  'E_SERVER_SWITCHED',
  'E_NOT_CONNECTED',
  'E_GATEWAY',
  'E_REMOTE_SERVER_LOST_REPROBING',
  'E_REMOTE_SERVER_LOST',
  'E_REMOTE_UNREACHABLE',
  'E_SERVER_EXITED',
  'E_EXTERNAL_RUNTIME_UNRESPONSIVE',
]);

export function isUncertainCreationError(error: CanonicalError): boolean {
  return UNCERTAIN_CREATION_CODES.has(error.code);
}

export function continuityAfter(error: CanonicalError): SubmissionContinuity {
  return DISCONTINUOUS_CODES.has(error.code) ? 'unknown' : 'same';
}

/** The record's form once its sheet is gone: a send in flight is lost. */
export function retainableSubmission(record: SubmissionRecord | null): SubmissionRecord | null {
  if (record === null) return null;
  if (record.status === 'sending') {
    return {
      status: 'uncertain',
      submitted: record.submitted,
      continuity: 'unknown',
      error: {
        code: 'creation_reply_lost',
        class: 'warning',
        title: 'Creation reply not received',
        summary: 'The app stopped waiting for the server before it answered this creation request.',
      },
      noneMatch: false,
    };
  }
  // Restoration cannot prove the same server process answered before.
  return { ...record, continuity: 'unknown', noneMatch: false };
}

/** Tolerance for clocks that disagree between this machine and the server. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Features that could be the lost creation: created since shortly before
 * the request and sharing at least one of its repositories. A matching name
 * alone never qualifies, and nothing here decides which one it is.
 */
export function possibleMatches(
  features: readonly FeatureSummaryView[],
  submitted: SubmittedCreation,
): FeatureSummaryView[] {
  const sent = Date.parse(submitted.sentAt);
  const repos = new Set(submitted.request.repoKeys);
  return features
    .filter((feature) => {
      const created = Date.parse(feature.createdAt);
      if (Number.isNaN(created) || Number.isNaN(sent)) return false;
      return created >= sent - CLOCK_SKEW_MS && feature.repos.some((repo) => repos.has(repo));
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Reviewed sources whose accepted commit or branch has since moved, matched
 * by repository identity so a rename is not mistaken for a change.
 */
export function changedSources(
  submitted: readonly RepositorySourceExpectation[],
  current: readonly RepositorySourceExpectation[],
): Array<{ repoKey: string; before: string; after: string | null }> {
  return submitted.flatMap((source) => {
    const now = current.find((candidate) => sameRepoIdentity(candidate.identity, source.identity));
    if (now !== undefined && now.observedSha === source.observedSha && now.branch === source.branch)
      return [];
    return [
      {
        repoKey: now?.repoKey ?? source.repoKey,
        before: source.observedSha,
        after: now?.observedSha ?? null,
      },
    ];
  });
}

/** A short commit for display. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}
