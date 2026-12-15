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

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RepositoryDiffResult } from '../../../../shared/ipc';
import { installAgenticoMock } from '../../test/agenticoMock';
import { canonicalRejection, DELIVERY_FEATURE_ID } from './deliveryFixtures';
import {
  changesCoverage,
  useDeliveryEvidence,
  WORKTREE_UNAVAILABLE_CODE,
  type DeliveryEvidenceInput,
} from './useDeliveryEvidence';

const diff = (repo: string, files: RepositoryDiffResult['files']): RepositoryDiffResult => ({
  featureId: DELIVERY_FEATURE_ID,
  repo,
  files,
});

const feedback = {
  featureId: DELIVERY_FEATURE_ID,
  revision: 1,
  snapshotId: 'snap',
  repos: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const base: DeliveryEvidenceInput = {
  featureId: DELIVERY_FEATURE_ID,
  run: 3,
  repos: ['api', 'web', 'tools'],
  hasPullRequest: true,
  enabled: true,
};

describe('useDeliveryEvidence', () => {
  it('reports each repository independently: ready, known zero, reclaimed, failed', async () => {
    const mock = installAgenticoMock();
    mock.api.getRepositoryDiff.mockImplementation(({ repo }: { repo: string }) => {
      if (repo === 'api') {
        return Promise.resolve(
          diff('api', [{ path: 'a.ts', operation: 'modify', addedLines: 5, removedLines: 2 }]),
        );
      }
      if (repo === 'web') return Promise.resolve(diff('web', []));
      return Promise.resolve({
        ...diff('tools', []),
        error: {
          code: WORKTREE_UNAVAILABLE_CODE,
          class: 'warning',
          title: 'Worktree unavailable',
          summary: 'Gone.',
        },
      });
    });
    mock.api.fetchReviewFeedback.mockRejectedValue(canonicalRejection('E_GATEWAY'));
    const { result } = renderHook(() => useDeliveryEvidence(base));
    await waitFor(() =>
      expect(result.current.repos.every((r) => r.status !== 'loading')).toBe(true),
    );
    expect(result.current.repos.map((r) => [r.repo, r.status])).toEqual([
      ['api', 'ready'],
      ['web', 'empty'],
      ['tools', 'reclaimed'],
    ]);
    await waitFor(() => expect(result.current.review.status).toBe('failed'));
    const coverage = changesCoverage(result.current.repos);
    expect(coverage).toMatchObject({ files: 1, additions: 5, deletions: 2, covered: 2, total: 3 });
  });

  it('treats a rejected diff read as failed and retries it read-only', async () => {
    const mock = installAgenticoMock();
    mock.api.getRepositoryDiff.mockRejectedValueOnce(canonicalRejection('E_GATEWAY'));
    mock.api.getRepositoryDiff.mockResolvedValue(diff('api', []));
    const { result } = renderHook(() =>
      useDeliveryEvidence({ ...base, repos: ['api'], hasPullRequest: false }),
    );
    await waitFor(() => expect(result.current.repos[0]?.status).toBe('failed'));
    expect(result.current.review.status).toBe('none');
    act(() => result.current.retryRepo('api'));
    await waitFor(() => expect(result.current.repos[0]?.status).toBe('empty'));
    expect(mock.api.getRepositoryDiff).toHaveBeenCalledTimes(2);
  });

  it('drops a late result that belongs to another run', async () => {
    const mock = installAgenticoMock();
    const late = deferred<RepositoryDiffResult>();
    mock.api.getRepositoryDiff.mockReturnValueOnce(late.promise);
    mock.api.getRepositoryDiff.mockReturnValue(new Promise(() => undefined));
    const { result, rerender } = renderHook(
      (props: DeliveryEvidenceInput) => useDeliveryEvidence(props),
      {
        initialProps: { ...base, repos: ['api'], hasPullRequest: false },
      },
    );
    rerender({ ...base, repos: ['api'], hasPullRequest: false, run: 4 });
    await act(async () => {
      late.resolve(diff('api', [{ path: 'old.ts', operation: 'modify', addedLines: 99 }]));
      await late.promise;
    });
    expect(result.current.repos.map((r) => r.status)).toEqual(['loading']);
  });

  it('does not refetch when polling hands back an equal repository list', async () => {
    const mock = installAgenticoMock();
    mock.api.getRepositoryDiff.mockResolvedValue(diff('api', []));
    mock.api.fetchReviewFeedback.mockResolvedValue(feedback);
    const { result, rerender } = renderHook(
      (props: DeliveryEvidenceInput) => useDeliveryEvidence(props),
      {
        initialProps: { ...base, repos: ['api'] },
      },
    );
    await waitFor(() => expect(result.current.review.status).toBe('ready'));
    rerender({ ...base, repos: ['api'] });
    rerender({ ...base, repos: ['api'] });
    expect(mock.api.getRepositoryDiff).toHaveBeenCalledTimes(1);
    expect(mock.api.fetchReviewFeedback).toHaveBeenCalledTimes(1);
  });

  it('re-reads everything after a delivery bumps the generation or reload()', async () => {
    const mock = installAgenticoMock();
    mock.api.getRepositoryDiff.mockResolvedValue(diff('api', []));
    const { result, rerender } = renderHook(
      (props: DeliveryEvidenceInput) => useDeliveryEvidence(props),
      {
        initialProps: { ...base, repos: ['api'], hasPullRequest: false, generation: 0 },
      },
    );
    await waitFor(() => expect(result.current.repos[0]?.status).toBe('empty'));
    rerender({ ...base, repos: ['api'], hasPullRequest: false, generation: 1 });
    await waitFor(() => expect(mock.api.getRepositoryDiff).toHaveBeenCalledTimes(2));
    act(() => result.current.reload());
    await waitFor(() => expect(mock.api.getRepositoryDiff).toHaveBeenCalledTimes(3));
  });

  it('fetches nothing while hidden', () => {
    const mock = installAgenticoMock();
    const { result } = renderHook(() => useDeliveryEvidence({ ...base, enabled: false }));
    expect(result.current.repos).toEqual([]);
    expect(mock.api.getRepositoryDiff).not.toHaveBeenCalled();
    expect(mock.api.fetchReviewFeedback).not.toHaveBeenCalled();
  });
});
