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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChangesSurface } from './ChangesSurface';
import { installAgenticoMock } from '../../test/agenticoMock';
import type {
  CompletionPreflightResult,
  FeatureChangesView,
  RepositoryDiffResult,
} from '../../../../shared/ipc';

const preflight: CompletionPreflightResult = {
  featureId: 'f',
  sourceRevision: 'rev-1',
  canMarkDone: false,
  repos: [
    { repo: 'repo-a', publishable: true, touched: true, status: 'eligible' },
    { repo: 'repo-b', publishable: true, touched: true, status: 'eligible' },
  ],
};

const PATCH = Array.from({ length: 40 }, (_, index) => `+line ${index + 1}`);
const FILE_PATCH = ['@@ -0,0 +1,40 @@', ...PATCH].join('\n');

type DiffFile = RepositoryDiffResult['files'][number];

function filesOf(repo: string): DiffFile[] {
  return repo === 'repo-a'
    ? [
        { path: 'a1.go', operation: 'modify', addedLines: 40, removedLines: 0, fingerprint: 'a1' },
        { path: 'a2.go', operation: 'add', addedLines: 40, removedLines: 0, fingerprint: 'a2' },
        {
          path: 'pkg/a3.go',
          oldPath: 'old/a3.go',
          operation: 'rename',
          addedLines: 40,
          removedLines: 0,
          fingerprint: 'a3',
        },
      ]
    : [
        { path: 'b1.go', operation: 'modify', fingerprint: 'b1' },
        { path: 'b2.go', operation: 'modify', fingerprint: 'b2' },
      ];
}

function reads(over: Partial<RepositoryDiffResult> = {}) {
  return vi.fn(
    (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> =>
      Promise.resolve({
        featureId,
        repo,
        sourceRevision: 'rev-1',
        files: filesOf(repo),
        ...(filePath === undefined ? {} : { fileDiff: FILE_PATCH }),
        ...over,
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
    getRepositoryDiff: reads(),
    openExternal: vi.fn(() => Promise.resolve({ ok: true })),
    revealPath: vi.fn(() => Promise.resolve({ ok: true })),
    copyText: vi.fn(() => Promise.resolve({ ok: true })),
    ...over,
  };
}

/** The pinned bar above the patch. */
const pinnedBar = () =>
  screen.getByRole('region', { name: 'File difference' }).querySelector('header')!;

const diffRegion = (path: string) => screen.findByRole('region', { name: `Changes in ${path}` });

/** Gives the Changes workspace a measured width; every other element keeps jsdom's zero box. */
function workspaceWidth(width: number) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('changes__workspace')) {
      return {
        width,
        height: 600,
        top: 0,
        left: 0,
        right: width,
        bottom: 600,
        x: 0,
        y: 0,
      } as DOMRect;
    }
    return original.call(this);
  });
}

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
  vi.restoreAllMocks();
});

describe('ChangesSurface file navigation', () => {
  it('pins the file position, operation, counts and rename, and stops at repository boundaries', async () => {
    const user = userEvent.setup();
    const getRepositoryDiff = reads();
    render(<ChangesSurface {...props({ getRepositoryDiff })} />);
    await diffRegion('a1.go');
    const preview = pinnedBar();
    expect(within(preview).getByText('1 of 3')).toBeInTheDocument();
    expect(within(preview).getByText('Modified')).toBeInTheDocument();
    expect(within(preview).getByLabelText('40 added, 0 removed')).toBeInTheDocument();
    const previous = screen.getByRole('button', { name: 'Previous file' });
    expect(previous).toHaveAttribute('aria-disabled', 'true');
    expect(previous).toHaveTextContent('This is the first file in repo-a.');
    await user.click(previous);
    expect(getRepositoryDiff).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: 'Next file' }));
    await user.click(screen.getByRole('button', { name: 'Next file' }));
    await diffRegion('pkg/a3.go');
    expect(within(preview).getByText('3 of 3')).toBeInTheDocument();
    expect(within(preview).getByText('old/a3.go →')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next file' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('names counts only when the server reported them', async () => {
    const user = userEvent.setup();
    render(<ChangesSurface {...props()} />);
    await diffRegion('a1.go');
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    await diffRegion('b1.go');
    const preview = pinnedBar();
    expect(within(preview).queryByText(/^\+/)).toBeNull();
    expect(within(preview).queryByLabelText(/added/)).toBeNull();
  });

  it('returns to a visited file at its passage via Previous, and a new file at the top', async () => {
    const user = userEvent.setup();
    render(<ChangesSurface {...props()} />);
    const first = await diffRegion('a1.go');
    first.scrollTop = 120;
    fireEvent.scroll(first);
    await user.click(screen.getByRole('button', { name: 'Next file' }));
    const second = await diffRegion('a2.go');
    expect(second.scrollTop).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Previous file' }));
    expect((await diffRegion('a1.go')).scrollTop).toBe(120);
    // Focus stays on the control the reader used.
    expect(screen.getByRole('button', { name: 'Previous file' })).toHaveFocus();
  });

  it('reopens each repository at its last file when moving A → B → A', async () => {
    const user = userEvent.setup();
    const onViewChange = vi.fn();
    render(<ChangesSurface {...props({ onViewChange })} />);
    await diffRegion('a1.go');
    await user.click(screen.getByRole('button', { name: /^a2\.go/ }));
    const a2 = await diffRegion('a2.go');
    a2.scrollTop = 64;
    fireEvent.scroll(a2);
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    await diffRegion('b1.go');
    await user.click(screen.getByRole('tab', { name: /repo-a/ }));
    expect((await diffRegion('a2.go')).scrollTop).toBe(64);
    expect(onViewChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repo: 'repo-a',
        repoFiles: expect.arrayContaining([
          { repo: 'repo-a', path: 'a2.go' },
          { repo: 'repo-b', path: 'b1.go' },
        ]),
      }),
    );
  });

  it('never lets a delayed scroll report overwrite a newer file choice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onViewChange = vi.fn();
      render(<ChangesSurface {...props({ onViewChange })} />);
      const first = await diffRegion('a1.go');
      first.scrollTop = 30;
      fireEvent.scroll(first);
      fireEvent.click(screen.getByRole('button', { name: /^a2\.go/ }));
      await diffRegion('a2.go');
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(onViewChange.mock.lastCall?.[0]).toMatchObject({ file: { path: 'a2.go' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a remembered comparison from another run', async () => {
    const view: FeatureChangesView = { runNumber: 1, repo: 'repo-b', file: { path: 'b2.go' } };
    render(<ChangesSurface {...props({ runNumber: 2, initialView: view })} />);
    await diffRegion('a1.go');
    expect(screen.getByRole('tab', { name: /repo-a/ })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ChangesSurface snapshot', () => {
  it('marks newer work without re-reading, and Refresh compares again at the same file', async () => {
    const user = userEvent.setup();
    const getRepositoryDiff = reads();
    const onRetry = vi.fn();
    const view = render(
      <ChangesSurface {...props({ getRepositoryDiff, onRetry, workMarker: 'phase-1' })} />,
    );
    await user.click(await screen.findByRole('button', { name: /^a2\.go/ }));
    await diffRegion('a2.go');
    const callsBefore = getRepositoryDiff.mock.calls.length;
    view.rerender(
      <ChangesSurface {...props({ getRepositoryDiff, onRetry, workMarker: 'phase-2' })} />,
    );
    expect(await screen.findByText(/Newer work is available/)).toBeInTheDocument();
    expect(getRepositoryDiff).toHaveBeenCalledTimes(callsBefore);
    expect(screen.getByRole('region', { name: 'Changes in a2.go' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRetry).toHaveBeenCalled();
    await waitFor(() => expect(getRepositoryDiff).toHaveBeenLastCalledWith('f', 'repo-a', 'a2.go'));
    await diffRegion('a2.go');
    expect(screen.queryByText(/Newer work is available/)).toBeNull();
  });

  it('never shows a patch read at another revision than the list', async () => {
    const user = userEvent.setup();
    let patchRevision = 'rev-2';
    const getRepositoryDiff = vi.fn(
      (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> =>
        Promise.resolve({
          featureId,
          repo,
          sourceRevision: filePath === undefined ? 'rev-1' : patchRevision,
          files: filesOf(repo),
          ...(filePath === undefined ? {} : { fileDiff: FILE_PATCH }),
        }),
    );
    render(<ChangesSurface {...props({ getRepositoryDiff })} />);
    expect(await screen.findByText(/changed after the file list was read/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Changes in a1.go' })).toBeNull();
    patchRevision = 'rev-1';
    await user.click(screen.getByRole('button', { name: 'Compare again' }));
    expect(await diffRegion('a1.go')).toBeInTheDocument();
  });

  it.each([
    [{ fileBinary: true, fileDiff: undefined }, 'Binary file — there is no text patch to show.'],
    [{ fileUnavailable: true, fileDiff: undefined }, 'This file’s content is unavailable.'],
    [{ fileDiff: undefined }, 'No patch content is available for this file.'],
  ])('keeps distinct file states (%o)', async (over, text) => {
    render(<ChangesSurface {...props({ getRepositoryDiff: reads(over) })} />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('keeps readable partial content for a truncated patch and list', async () => {
    render(
      <ChangesSurface
        {...props({ getRepositoryDiff: reads({ fileTruncated: true, truncated: true }) })}
      />,
    );
    expect(await diffRegion('a1.go')).toHaveTextContent('line 40');
    expect(screen.getByText(/too large to show in full/)).toBeInTheDocument();
    expect(
      screen.getByText('Showing the first 3 files. The list was cut short.'),
    ).toBeInTheDocument();
  });
});

describe('ChangesSurface mode and file drawer', () => {
  it('moves the list to a drawer for an explicit Split that then fits', async () => {
    workspaceWidth(1000);
    const user = userEvent.setup();
    render(<ChangesSurface {...props()} />);
    await diffRegion('a1.go');
    expect(screen.getByRole('complementary', { name: 'Changed files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unified' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.queryByRole('complementary', { name: 'Changed files' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Files (3)' })).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'Changes in a1.go' }).querySelector('table'),
    ).toHaveAttribute('data-mode', 'split');
  });

  it('shows Unified with a reason when Split cannot fit, keeping the preference', async () => {
    workspaceWidth(700);
    const user = userEvent.setup();
    render(<ChangesSurface {...props()} />);
    await diffRegion('a1.go');
    await user.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Split needs more room, so Unified is showing/)).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'Changes in a1.go' }).querySelector('table'),
    ).toHaveAttribute('data-mode', 'unified');
  });

  it('browses the drawer without loading, commits once with Enter, and Escape keeps the original', async () => {
    workspaceWidth(500);
    const user = userEvent.setup();
    const getRepositoryDiff = reads();
    render(<ChangesSurface {...props({ getRepositoryDiff })} />);
    await diffRegion('a1.go');
    const opener = screen.getByRole('button', { name: 'Files (3)' });

    await user.click(opener);
    const drawer = screen.getByRole('dialog', { name: 'Changed files' });
    const listbox = within(drawer).getByRole('listbox');
    expect(within(listbox).getByRole('option', { name: /^a1\.go/ })).toHaveFocus();
    const calls = getRepositoryDiff.mock.calls.length;
    await user.keyboard('{ArrowDown}{End}');
    expect(within(listbox).getByRole('option', { name: /^pkg\/a3\.go|old\/a3\.go/ })).toHaveFocus();
    expect(getRepositoryDiff).toHaveBeenCalledTimes(calls);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Changed files' })).toBeNull();
    expect(opener).toHaveFocus();
    expect(screen.getByRole('region', { name: 'Changes in a1.go' })).toBeInTheDocument();

    await user.click(opener);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(await diffRegion('a2.go')).toBeInTheDocument();
    expect(getRepositoryDiff).toHaveBeenCalledTimes(calls + 1);
    expect(screen.getByRole('button', { name: 'Files (3)' })).toHaveFocus();
  });

  it('distinguishes equal names and keeps full paths in the accessible name', async () => {
    const getRepositoryDiff = reads({
      files: [
        { path: 'web/index.ts', operation: 'modify' },
        { path: 'api/index.ts', operation: 'modify' },
      ],
    });
    render(<ChangesSurface {...props({ getRepositoryDiff })} />);
    const rail = await screen.findByRole('complementary', { name: 'Changed files' });
    const web = within(rail).getByRole('button', { name: /^web\/index\.ts/ });
    expect(web).toHaveTextContent('index.tsweb');
    expect(web).toHaveAttribute('title', 'web/index.ts');
    expect(within(rail).getByRole('button', { name: /^api\/index\.ts/ })).toHaveTextContent(
      'index.tsapi',
    );
  });
});

describe('ChangesSurface feedback and worktree', () => {
  it('opens feedback for the selected file, including its rename source', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<ChangesSurface {...props({ feedbackForFile: { available: true, onOpen } })} />);
    await diffRegion('a1.go');
    await user.click(screen.getByRole('button', { name: /^pkg\/a3\.go|old\/a3\.go/ }));
    await diffRegion('pkg/a3.go');
    await user.click(screen.getByRole('button', { name: 'Feedback for this file' }));
    expect(onOpen).toHaveBeenCalledWith({
      repo: 'repo-a',
      path: 'pkg/a3.go',
      oldPath: 'old/a3.go',
    });
  });

  it('explains unavailable feedback and never opens it', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <ChangesSurface
        {...props({
          feedbackForFile: { available: false, reason: 'No pull request yet.', onOpen },
        })}
      />,
    );
    await diffRegion('a1.go');
    const button = screen.getByRole('button', { name: 'Feedback for this file' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('No pull request yet.');
    await user.click(button);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('offers the server path for manual copying when the clipboard fails, against its repository', async () => {
    const user = userEvent.setup();
    installAgenticoMock({
      connection: {
        status: 'ready',
        stage: 'ready',
        detail: 'Runtime ready.',
        ownership: 'external',
        kind: 'remote',
      },
    });
    render(
      <ChangesSurface
        {...props({
          revealPath: vi.fn(() => Promise.resolve({ ok: true, path: '/srv/wt/repo-a' })),
          copyText: vi.fn(() => Promise.resolve({ ok: false })),
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: 'Copy path' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not copy the worktree path for repo-a',
    );
    expect(screen.getByRole('textbox', { name: /repo-a path manually/ })).toHaveValue(
      '/srv/wt/repo-a',
    );
    // Another repository does not wear repo-a's failure.
    await user.click(screen.getByRole('tab', { name: /repo-b/ }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('names a failed local reveal against its repository', async () => {
    const user = userEvent.setup();
    render(
      <ChangesSurface {...props({ revealPath: vi.fn(() => Promise.resolve({ ok: false })) })} />,
    );
    await user.click(
      await screen.findByRole('button', { name: /Reveal in Finder|Show in file manager/ }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not open the worktree for repo-a',
    );
  });
});
