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
 * Test fixtures for delivery: a finished feature with the four delivery
 * verbs in its catalogue and preflight repositories in each position.
 * Used only by tests and the screenshot scenes.
 */
import type {
  CompletionPreflightRepo,
  CompletionPreflightResult,
  FeatureActionView,
  FeatureSnapshot,
} from '../../../../shared/ipc';
import { buildCanonicalError, CANONICAL_ERROR_MESSAGE_PREFIX } from '../../../../shared/errors';
import type { CanonicalError } from '../../../../shared/ipc';
import { featureSnapshot } from '../../test/agenticoMock';

/** An IPC rejection carrying a canonical error, as main throws it. */
export function canonicalRejection(codeOrError: string | CanonicalError): Error {
  const error =
    typeof codeOrError === 'string' ? buildCanonicalError(codeOrError as never) : codeOrError;
  return new Error(`${CANONICAL_ERROR_MESSAGE_PREFIX}${JSON.stringify(error)}`);
}

export const DELIVERY_FEATURE_ID = 'abcd1234ef567890';

export function deliveryAction(
  id: string,
  enabled = true,
  reason?: { code: string; message: string },
): FeatureActionView {
  return { id, enabled, disabledReasons: enabled || reason === undefined ? [] : [reason] };
}

/** A Code ready feature whose catalogue offers every delivery verb. */
export function deliverySnapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  const repos = overrides.repos ?? ['api', 'web', 'tools'];
  return featureSnapshot({
    id: DELIVERY_FEATURE_ID,
    name: 'Search revamp',
    status: 'CodeReady',
    currentPhase: 'Done',
    repos,
    activeRun: 3,
    setup: undefined,
    actions: [
      deliveryAction('publish'),
      deliveryAction('merge'),
      deliveryAction('mark-done'),
      deliveryAction('cleanup'),
      deliveryAction('rebase', false, { code: 'not_behind', message: 'No repository is behind.' }),
      deliveryAction('refactor'),
      deliveryAction('review-feedback', false, {
        code: 'no_pull_request',
        message: 'No pull request has review comments yet.',
      }),
      deliveryAction('delete'),
      deliveryAction('rewind'),
    ],
    ...overrides,
  });
}

export function preflightRepo(
  repo: string,
  overrides: Partial<CompletionPreflightRepo> = {},
): CompletionPreflightRepo {
  return {
    repo,
    publishable: true,
    touched: true,
    status: 'eligible',
    branch: 'feature/search-revamp',
    baseBranch: 'main',
    pendingCommits: 2,
    pendingDirty: false,
    ...overrides,
  };
}

export function deliveryPreflight(
  repos: CompletionPreflightRepo[] = [
    preflightRepo('api'),
    preflightRepo('web', {
      status: 'unpublished_changes',
      prUrl: 'https://github.example/acme/web/pull/41',
      pendingCommits: 3,
    }),
    preflightRepo('tools', { publishable: false, touched: false, status: 'ineligible' }),
  ],
  overrides: Partial<CompletionPreflightResult> = {},
): CompletionPreflightResult {
  return {
    featureId: DELIVERY_FEATURE_ID,
    sourceRevision: 'rev-1',
    canMarkDone: true,
    repos,
    ...overrides,
  };
}
