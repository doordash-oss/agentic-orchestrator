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

import { describe, expect, it } from 'vitest';
import type { FeatureSummaryView } from '../../../shared/ipc';
import { buildCanonicalError } from '../../../shared/errors';
import { mockRepoIdentity } from '../test/agenticoMock';
import {
  changedSources,
  continuityAfter,
  isUncertainCreationError,
  possibleMatches,
  retainableSubmission,
  type SubmittedCreation,
} from './creationSubmission';

const SUBMITTED: SubmittedCreation = {
  request: {
    name: 'Search revamp',
    description: '',
    repoKeys: ['repo-a'],
    useCurrentBranch: false,
    idempotencyKey: '00000000-0000-4000-8000-000000000001',
  },
  autoStart: true,
  sentAt: '2026-12-14T10:00:00.000Z',
  serverKey: 'local',
};

function feature(overrides: Partial<FeatureSummaryView>): FeatureSummaryView {
  return {
    id: 'abcd1234ef567890',
    name: 'Search revamp',
    repos: ['repo-a'],
    createdAt: '2026-12-14T10:00:01Z',
    ...overrides,
  } as FeatureSummaryView;
}

describe('creation outcome classification', () => {
  it('treats a lost reply as uncertain and a server answer as definite', () => {
    expect(isUncertainCreationError(buildCanonicalError('E_REQUEST_TIMEOUT'))).toBe(true);
    expect(isUncertainCreationError(buildCanonicalError('E_SERVER_SWITCHED'))).toBe(true);
    expect(
      isUncertainCreationError({
        code: 'bad_request',
        class: 'blocking',
        title: 'x',
        summary: 'y',
      }),
    ).toBe(false);
  });

  it('keeps continuity only while the same server process can still answer', () => {
    expect(continuityAfter(buildCanonicalError('E_REQUEST_TIMEOUT'))).toBe('same');
    expect(continuityAfter(buildCanonicalError('E_SERVER_SWITCHED'))).toBe('unknown');
  });

  it('turns an in-flight send into an uncertain record when its sheet is gone', () => {
    const retained = retainableSubmission({ status: 'sending', submitted: SUBMITTED });
    expect(retained).toMatchObject({
      status: 'uncertain',
      continuity: 'unknown',
      noneMatch: false,
    });
    expect(retained?.submitted).toBe(SUBMITTED);
  });

  it('forgets continuity and the none-match declaration on restoration', () => {
    const retained = retainableSubmission({
      status: 'uncertain',
      submitted: SUBMITTED,
      continuity: 'same',
      error: buildCanonicalError('E_REQUEST_TIMEOUT'),
      noneMatch: true,
    });
    expect(retained).toMatchObject({ continuity: 'unknown', noneMatch: false });
  });
});

describe('possible matches', () => {
  it('lists recent features sharing a repository, newest first, never by name alone', () => {
    const matches = possibleMatches(
      [
        feature({ id: 'old', createdAt: '2026-12-13T09:00:00Z' }),
        feature({ id: 'other-repo', repos: ['repo-z'] }),
        feature({ id: 'first', createdAt: '2026-12-14T10:00:02Z', name: 'Different name' }),
        feature({ id: 'second', createdAt: '2026-12-14T10:00:05Z' }),
      ],
      SUBMITTED,
    );
    expect(matches.map((match) => match.id)).toEqual(['second', 'first']);
  });
});

describe('changed sources', () => {
  const source = {
    repoKey: 'repo-a',
    identity: mockRepoIdentity('/work/space/repo-a'),
    mode: 'default' as const,
    kind: 'branch' as const,
    branch: 'main',
    observedSha: 'a'.repeat(40),
  };

  it('reports a moved or missing accepted commit', () => {
    expect(changedSources([source], [source])).toEqual([]);
    expect(changedSources([source], [{ ...source, observedSha: 'b'.repeat(40) }])).toEqual([
      { repoKey: 'repo-a', before: 'a'.repeat(40), after: 'b'.repeat(40) },
    ]);
    expect(changedSources([source], [])).toEqual([
      { repoKey: 'repo-a', before: 'a'.repeat(40), after: null },
    ]);
  });
});
