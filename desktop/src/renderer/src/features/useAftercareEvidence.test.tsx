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

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeatureSnapshot, RepositoryDiffResult } from '../../../shared/ipc';
import { featureSnapshot, installAgenticoMock } from '../test/agenticoMock';
import { emptyAttentionDrafts } from './AttentionInbox';
import { FeatureCockpit } from './FeatureCockpit';
import { currentResult as current } from './attention/attentionRead';

afterEach(cleanup);

const FEATURE_ID = 'abcd1234ef567890';
const API_PR = 'https://example.test/api/pull/12';

/** Per-repository diffs, so the aggregated row shows which repos were read. */
const diffs: Record<string, RepositoryDiffResult> = {
  api: {
    featureId: FEATURE_ID,
    repo: 'api',
    files: [{ path: 'a.ts', operation: 'modify', addedLines: 5 }],
  },
  web: {
    featureId: FEATURE_ID,
    repo: 'web',
    files: [
      { path: 'b.ts', operation: 'add', addedLines: 7 },
      { path: 'c.ts', operation: 'modify', removedLines: 3 },
    ],
  },
};

function publishedFeature(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return featureSnapshot({
    status: 'Published',
    actions: [],
    repos: ['api', 'web'],
    repoStatus: [{ name: 'api', publishable: true, prUrl: API_PR }],
    ...overrides,
  });
}

function installEvidence(feature: FeatureSnapshot) {
  const mock = installAgenticoMock({ feature });
  mock.api.getRepositoryDiff.mockImplementation((request: { repo: string }) =>
    Promise.resolve(diffs[request.repo]),
  );
  mock.api.fetchReviewFeedback.mockResolvedValue({
    featureId: FEATURE_ID,
    revision: 1,
    snapshotId: 'snap-1',
    repos: [
      {
        repo: 'api',
        prUrl: API_PR,
        comments: [
          { stableRef: 'api:review:1', selected: true, repo: 'api', id: 1, type: 'review' },
        ],
      },
    ],
  });
  return mock;
}

function renderCockpit() {
  render(
    <FeatureCockpit
      featureId={FEATURE_ID}
      titleHint="Search revamp"
      onClose={vi.fn()}
      onLoadedName={vi.fn()}
      attentionItems={[]}
      refreshAttention={() => Promise.resolve(current([]))}
      attentionDrafts={emptyAttentionDrafts()}
      setAttentionDrafts={vi.fn()}
      active
    />,
  );
}

describe('FeatureCockpit aftercare evidence', () => {
  it('shows every repository diff and the review feedback, fetched once across a refresh', async () => {
    const mock = installEvidence(publishedFeature());
    renderCockpit();

    const shipped = await screen.findByRole('region', { name: 'What shipped' });
    expect(await within(shipped).findByText('3 files')).toBeVisible();
    expect(within(shipped).getByText('+12')).toBeVisible();
    expect(within(shipped).getByText('−3')).toBeVisible();
    expect(await within(shipped).findByText(/1 unresolved comment/)).toBeVisible();

    // A refresh hands back a fresh snapshot with the same repositories; the
    // fetches key on the names, so nothing refetches.
    mock.api.getFeature.mockResolvedValue(
      publishedFeature({
        repoStatus: [{ name: 'api', publishable: true, prUrl: API_PR, freshness: 'in sync' }],
      }),
    );
    mock.emitAppEvent({ type: 'invalidated', kind: 'feature.updated', featureId: FEATURE_ID });
    expect(await within(shipped).findByText(/in sync · 1 unresolved comment/)).toBeVisible();
    expect(within(shipped).getByText('3 files')).toBeVisible();
    expect(mock.api.getRepositoryDiff).toHaveBeenCalledTimes(2);
    expect(mock.api.fetchReviewFeedback).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed fetch out of What shipped', async () => {
    const mock = installEvidence(publishedFeature());
    mock.api.getRepositoryDiff.mockImplementation((request: { repo: string }) =>
      request.repo === 'api'
        ? Promise.reject(new Error('worktree reclaimed'))
        : Promise.resolve(diffs[request.repo]),
    );
    mock.api.fetchReviewFeedback.mockRejectedValue(new Error('offline'));
    renderCockpit();

    const shipped = await screen.findByRole('region', { name: 'What shipped' });
    expect(await within(shipped).findByText('2 files')).toBeVisible();
    expect(within(shipped).getByText('#12')).toBeVisible();
    expect(shipped).not.toHaveTextContent(/unresolved/);
  });

  it('fetches no evidence while the feature is not in aftercare', async () => {
    const mock = installEvidence(publishedFeature({ status: 'Implementing' }));
    renderCockpit();

    expect(await screen.findByRole('region', { name: 'Feature Search revamp' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'What shipped' })).not.toBeInTheDocument();
    expect(mock.api.getRepositoryDiff).not.toHaveBeenCalled();
  });

  it('fetches no review feedback for a feature without a pull request', async () => {
    const mock = installEvidence(publishedFeature({ repoStatus: [] }));
    renderCockpit();

    const shipped = await screen.findByRole('region', { name: 'What shipped' });
    expect(await within(shipped).findByText('3 files')).toBeVisible();
    expect(mock.api.fetchReviewFeedback).not.toHaveBeenCalled();
  });
});
