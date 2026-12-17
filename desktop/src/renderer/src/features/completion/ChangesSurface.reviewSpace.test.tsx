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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangesSurface } from './ChangesSurface';
import { revealsMultipleFiles } from './changesView';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { ReviewSpaceContext, type ReviewSpaceRegistry } from '../sidebar/reviewSpace';
import type { CompletionPreflightResult, RepositoryDiffResult } from '../../../../shared/ipc';

const preflight: CompletionPreflightResult = {
  featureId: 'f',
  sourceRevision: 'r',
  canMarkDone: true,
  repos: [
    { repo: 'repo-a', publishable: true, touched: true, status: 'eligible' },
    { repo: 'repo-b', publishable: true, touched: true, status: 'eligible' },
  ],
};

function file(path: string) {
  return { path, operation: 'modify', addedLines: 1, removedLines: 0 };
}

function diffOf(repo: string, paths: string[], featureId = 'f'): RepositoryDiffResult {
  return { featureId, repo, files: paths.map(file) };
}

/** A registry double recording which visits hold a claim. */
function registry() {
  const claims = new Map<string, string>();
  const value: ReviewSpaceRegistry = {
    claim: vi.fn((id: string, key: string) => {
      claims.set(id, key);
    }),
    release: vi.fn((id: string) => {
      claims.delete(id);
    }),
  };
  return { value, claims };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function props(getRepositoryDiff: Parameters<typeof ChangesSurface>[0]['getRepositoryDiff']) {
  return {
    featureId: 'f',
    preflight,
    loading: false,
    error: null,
    onRetry: vi.fn(),
    getRepositoryDiff,
    openExternal: vi.fn(() => Promise.resolve({ ok: true })),
    revealPath: vi.fn(() => Promise.resolve({ ok: true })),
    copyText: vi.fn(() => Promise.resolve({ ok: true })),
  };
}

describe('revealsMultipleFiles', () => {
  it('needs two distinct files in a current read of the selected repository', () => {
    expect(revealsMultipleFiles(null, 'f', 'repo-a')).toBe(false);
    expect(revealsMultipleFiles(diffOf('repo-a', ['a']), 'f', 'repo-a')).toBe(false);
    expect(revealsMultipleFiles(diffOf('repo-a', ['a', 'a']), 'f', 'repo-a')).toBe(false);
    expect(revealsMultipleFiles(diffOf('repo-a', ['a', 'b']), 'f', 'repo-a')).toBe(true);
    expect(revealsMultipleFiles(diffOf('repo-a', ['a', 'b']), 'f', 'repo-b')).toBe(false);
    expect(revealsMultipleFiles(diffOf('repo-a', ['a', 'b'], 'g'), 'f', 'repo-a')).toBe(false);
  });
});

describe('ChangesSurface review space', () => {
  beforeEach(() => {
    installAgenticoMock();
  });

  it('never claims for several repositories that each show one file, loading or a failed read', async () => {
    const { value, claims } = registry();
    const failing = deferred<RepositoryDiffResult>();
    const reads = vi.fn((_featureId: string, repo: string, filePath?: string) => {
      if (repo === 'repo-a' && filePath === undefined) return failing.promise;
      return Promise.resolve(diffOf(repo, [`${repo}/only.go`]));
    });
    const user = userEvent.setup();
    render(
      <ReviewSpaceContext.Provider value={value}>
        <ChangesSurface {...props(reads)} />
      </ReviewSpaceContext.Provider>,
    );
    // Loading.
    expect(claims.size).toBe(0);
    await act(async () => failing.reject(ipcError('E_INTERNAL', 'nope')));
    expect(claims.size).toBe(0);
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    expect(
      await within(await screen.findByRole('complementary', { name: 'Changed files' })).findByRole(
        'button',
        {
          name: /repo-b\/only\.go/,
        },
      ),
    ).toBeInTheDocument();
    expect(claims.size).toBe(0);
    // Only the repositories the reader selected were listed.
    const listed = reads.mock.calls.filter(([, , filePath]) => filePath === undefined);
    expect(listed.map(([, repo]) => repo)).toEqual(['repo-a', 'repo-b']);
  });

  it('claims once two files show and keeps the claim through a single-file repository until exit', async () => {
    const { value, claims } = registry();
    const reads = vi.fn((_featureId: string, repo: string, filePath?: string) =>
      Promise.resolve(
        filePath !== undefined
          ? { ...diffOf(repo, []), fileDiff: '@@ -1 +1 @@\n-a\n+b\n' }
          : repo === 'repo-a'
            ? diffOf(repo, ['a.go', 'b.go'])
            : diffOf(repo, ['c.go']),
      ),
    );
    const user = userEvent.setup();
    const view = render(
      <ReviewSpaceContext.Provider value={value}>
        <ChangesSurface {...props(reads)} />
      </ReviewSpaceContext.Provider>,
    );
    const files = await screen.findByRole('complementary', { name: 'Changed files' });
    expect(within(files).getByText('b.go')).toBeInTheDocument();
    expect([...claims.values()]).toEqual(['changes:f']);

    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    expect(
      await within(await screen.findByRole('complementary', { name: 'Changed files' })).findByText(
        'c.go',
      ),
    ).toBeInTheDocument();
    expect([...claims.values()]).toEqual(['changes:f']);

    view.unmount();
    expect(claims.size).toBe(0);
  });

  it('lets a late result from an earlier visit claim nothing', async () => {
    const { value, claims } = registry();
    const late = deferred<RepositoryDiffResult>();
    const first = render(
      <ReviewSpaceContext.Provider value={value}>
        <ChangesSurface {...props(() => late.promise)} />
      </ReviewSpaceContext.Provider>,
    );
    first.unmount();
    // A fresh visit with a one-file repository.
    render(
      <ReviewSpaceContext.Provider value={value}>
        <ChangesSurface
          {...props((_featureId, repo) => Promise.resolve(diffOf(repo, [`${repo}/x.go`])))}
        />
      </ReviewSpaceContext.Provider>,
    );
    expect(
      await within(await screen.findByRole('complementary', { name: 'Changed files' })).findByRole(
        'button',
        {
          name: /repo-a\/x\.go/,
        },
      ),
    ).toBeInTheDocument();
    await act(async () => late.resolve(diffOf('repo-a', ['a.go', 'b.go'])));
    expect(claims.size).toBe(0);
  });
});
