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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangesSurface } from './ChangesSurface';
import { changesFileDomId, changesRepoDomId } from './changesView';
import { installAgenticoMock, ipcError } from '../../test/agenticoMock';
import { matchMediaState } from '../../test/setup';
import type {
  CompletionPreflightResult,
  FeatureChangesView,
  RepositoryDiffResult,
} from '../../../../shared/ipc';

const preflight: CompletionPreflightResult = {
  featureId: 'f',
  sourceRevision: 'r',
  canMarkDone: true,
  repos: [
    { repo: 'repo-a', publishable: true, touched: true, status: 'eligible' },
    { repo: 'repo-b', publishable: true, touched: true, status: 'eligible' },
  ],
};

type DiffFile = RepositoryDiffResult['files'][number];

const PATCH = ['@@ -1,2 +1,2 @@', '-a', '+b', '@@ -40,2 +41,3 @@', ' c', '+d'].join('\n');

/** Both repositories change a file with the same name. */
function repoFiles(repo: string): DiffFile[] {
  return [
    { path: 'README.md', operation: 'modify', fingerprint: `${repo}-readme-1` },
    { path: 'src/main.go', operation: 'modify', fingerprint: `${repo}-main-1` },
    { path: 'src/util.go', operation: 'modify', fingerprint: `${repo}-util-1` },
  ];
}

function diffDouble(files: (repo: string) => DiffFile[] = repoFiles, patch = PATCH) {
  return vi.fn(
    (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> =>
      Promise.resolve({
        featureId,
        repo,
        sourceRevision: 'rev-1',
        files: files(repo),
        ...(filePath === undefined ? {} : { fileDiff: patch }),
      }),
  );
}

function props(over: Partial<Parameters<typeof ChangesSurface>[0]> = {}) {
  return {
    featureId: 'f',
    preflight,
    loading: false,
    error: null,
    onRetry: vi.fn(),
    getRepositoryDiff: diffDouble(),
    openExternal: vi.fn(() => Promise.resolve({ ok: true })),
    revealPath: vi.fn(() => Promise.resolve({ ok: true })),
    copyText: vi.fn(() => Promise.resolve({ ok: true })),
    ...over,
  };
}

const remembered: FeatureChangesView = {
  repo: 'repo-b',
  file: { path: 'src/main.go', fingerprint: 'repo-b-main-1' },
  sourceRevision: 'rev-1',
  layout: 'unified',
  diffTop: 0,
  focus: 'file',
};

const selectedFileName = () =>
  within(screen.getByRole('region', { name: 'File difference' })).getByText(
    (_, element) => element?.tagName === 'STRONG',
  ).textContent;

beforeEach(() => {
  installAgenticoMock({
    connection: {
      status: 'ready',
      stage: 'ready',
      detail: 'Runtime ready.',
      ownership: 'app-owned',
      kind: 'local',
    },
  });
});

afterEach(() => {
  cleanup();
  matchMediaState.narrowCockpit = false;
});

describe('ChangesSurface restoring the last comparison', () => {
  it('reopens the repository, file and mode after the manifest and file load, and focuses the file', async () => {
    const getRepositoryDiff = diffDouble();
    render(<ChangesSurface {...props({ getRepositoryDiff, initialView: remembered })} />);

    await screen.findByLabelText('Changes in src/main.go');
    expect(screen.getByRole('tab', { name: /repo-b/ })).toHaveAttribute('aria-selected', 'true');
    expect(selectedFileName()).toBe('src/main.go');
    expect(screen.getByRole('button', { name: 'Unified' })).toHaveAttribute('aria-pressed', 'true');
    expect(getRepositoryDiff).toHaveBeenCalledWith('f', 'repo-b', 'src/main.go');
    expect(getRepositoryDiff).not.toHaveBeenCalledWith('f', 'repo-a', expect.anything());
    // Same names in two repositories never share an identity.
    expect(changesFileDomId('repo-a', 'src/main.go')).not.toBe(
      changesFileDomId('repo-b', 'src/main.go'),
    );
    expect(document.activeElement?.id).toBe(changesFileDomId('repo-b', 'src/main.go'));
  });

  it('keeps the preferred mode at a constrained width', async () => {
    matchMediaState.narrowCockpit = true;
    render(
      <ChangesSurface {...props({ initialView: { ...remembered, layout: 'side-by-side' } })} />,
    );
    await screen.findByLabelText('Changes in src/main.go');
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('lands on the surviving hunk and says so when the file changed', async () => {
    const changed = (repo: string) =>
      repoFiles(repo).map((file) =>
        file.path === 'src/main.go' ? { ...file, fingerprint: 'repo-b-main-2' } : file,
      );
    render(
      <ChangesSurface
        {...props({
          getRepositoryDiff: diffDouble(changed),
          initialView: { ...remembered, hunk: { ordinal: 1, oldStart: 40, newStart: 41 } },
        })}
      />,
    );
    expect(
      await screen.findByText(
        'This file changed since you last viewed it. Showing the nearest change.',
      ),
    ).toBeInTheDocument();
    const diff = screen.getByLabelText('Changes in src/main.go');
    expect(diff.querySelector('[data-hunk="1"]')).toHaveAttribute('data-new-start', '41');
  });

  it('focuses the closest surviving entry on confirmed file loss without opening a substitute', async () => {
    const lost = (repo: string) => repoFiles(repo).filter((file) => file.path !== 'src/main.go');
    const getRepositoryDiff = diffDouble(lost);
    render(<ChangesSurface {...props({ getRepositoryDiff, initialView: remembered })} />);

    expect(
      await screen.findByText('src/main.go no longer has changes in repo-b.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement?.id).toBe(changesFileDomId('repo-b', 'src/util.go')),
    );
    expect(getRepositoryDiff).not.toHaveBeenCalledWith('f', 'repo-b', expect.any(String));
    expect(screen.getByText('Select a changed file to inspect its patch.')).toBeInTheDocument();
  });

  it('never calls a file deleted from a partial list, and Retry recovers it', async () => {
    const user = userEvent.setup();
    let partial = true;
    const getRepositoryDiff = vi.fn(
      (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> =>
        Promise.resolve({
          featureId,
          repo,
          files: partial ? repoFiles(repo).slice(0, 1) : repoFiles(repo),
          ...(partial ? { truncated: true } : {}),
          ...(filePath === undefined ? {} : { fileDiff: PATCH }),
        }),
    );
    render(<ChangesSurface {...props({ getRepositoryDiff, initialView: remembered })} />);

    const notice = await screen.findByText(
      'src/main.go is not in the part of the file list that loaded.',
    );
    expect(screen.queryByText(/no longer has changes/)).not.toBeInTheDocument();
    partial = false;
    await user.click(within(notice.parentElement!).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Changes in src/main.go')).toBeInTheDocument();
  });

  it('keeps a failed file read distinct from deletion, with Retry', async () => {
    const user = userEvent.setup();
    let fail = true;
    const getRepositoryDiff = vi.fn(
      (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> => {
        if (filePath !== undefined && fail) {
          return Promise.reject(ipcError('E_INTERNAL', 'read failed'));
        }
        return diffDouble()(featureId, repo, filePath);
      },
    );
    render(<ChangesSurface {...props({ getRepositoryDiff, initialView: remembered })} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('read failed');
    expect(selectedFileName()).toBe('src/main.go');
    expect(screen.queryByText(/no longer has changes/)).not.toBeInTheDocument();
    fail = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Changes in src/main.go')).toBeInTheDocument();
  });

  it('ignores a stale restoring response once the reader picks another file', async () => {
    const user = userEvent.setup();
    let releaseRestored: (() => void) | null = null;
    const getRepositoryDiff = vi.fn(
      (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> => {
        const result = diffDouble()(featureId, repo, filePath);
        if (filePath !== 'src/main.go') return result;
        return new Promise((resolve) => {
          releaseRestored = () => void result.then(resolve);
        });
      },
    );
    render(<ChangesSurface {...props({ getRepositoryDiff, initialView: remembered })} />);
    await waitFor(() => expect(releaseRestored).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /src\/util\.go/ }));
    await screen.findByLabelText('Changes in src/util.go');
    releaseRestored!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByLabelText('Changes in src/util.go')).toBeInTheDocument();
    expect(screen.queryByLabelText('Changes in src/main.go')).not.toBeInTheDocument();
  });

  it('falls back to the repository selector when the repository left the manifest', async () => {
    render(<ChangesSurface {...props({ initialView: { ...remembered, repo: 'repo-gone' } })} />);
    expect(
      await screen.findByText('repo-gone is no longer part of these changes.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.id).toBe(changesRepoDomId('repo-a')));
  });

  it('reports the comparison as the reader moves through it', async () => {
    const user = userEvent.setup();
    const onViewChange = vi.fn();
    render(<ChangesSurface {...props({ onViewChange })} />);
    await screen.findByLabelText('Changes in README.md');
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    await user.click(await screen.findByRole('button', { name: /src\/util\.go/ }));
    await user.click(screen.getByRole('button', { name: 'Split' }));
    await screen.findByLabelText('Changes in src/util.go');

    expect(onViewChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repo: 'repo-b',
        file: { path: 'src/util.go', fingerprint: 'repo-b-util-1' },
        layout: 'side-by-side',
        focus: 'layout',
      }),
    );
  });
});
