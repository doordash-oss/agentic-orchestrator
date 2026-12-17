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
 * Phase 9 destination rules shared by the Settings and Describe forms:
 * review-before-save, explicit choices across refresh, administrator
 * guidance with Refresh, clone URL rules, and clone outcome copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach } from 'vitest';
import { useState } from 'react';
import { CloneRepositorySection } from './CloneRepositorySection';
import { checkCloneRemote, displayRemote } from './cloneViews';
import {
  cloneOperation,
  installAgenticoMock,
  readySnapshot,
  type AgenticoMock,
} from '../test/agenticoMock';
import type { ConnectionState, ReadinessSnapshot } from '../../../shared/ipc';

afterEach(cleanup);

let mock: AgenticoMock;

function readyConnection(serverKey: string, kind: 'local' | 'remote' = 'local'): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'external',
    kind,
    serverKey,
    serverName: kind === 'remote' ? 'remote' : 'local server',
  };
}

const root = (
  path: string,
  overrides: Partial<{ valid: boolean; cloneEligible: boolean }> = {},
) => ({
  path,
  valid: true,
  cloneEligible: true,
  ...overrides,
});

beforeEach(() => {
  mock = installAgenticoMock({
    readiness: readySnapshot({ workspaceRoots: [root('/work/a')] }),
  });
});

function Harness({
  initial,
  connection,
  onReadinessChanged,
}: {
  initial: ReadinessSnapshot;
  connection: ConnectionState;
  onReadinessChanged?: (snapshot: ReadinessSnapshot) => void;
}) {
  const [readiness, setReadiness] = useState(initial);
  return (
    <CloneRepositorySection
      readiness={readiness}
      connection={connection}
      onReadinessChanged={(snapshot) => {
        onReadinessChanged?.(snapshot);
        setReadiness(snapshot);
      }}
    />
  );
}

describe('destination root review', () => {
  it('cancelling the review saves nothing and returns focus to the chooser', async () => {
    const user = userEvent.setup();
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/new' });
    render(
      <Harness
        initial={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    const choose = screen.getByRole('button', { name: /choose folder/i });
    await user.click(choose);
    await screen.findByRole('region', { name: 'Add this folder to the workspace?' });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
    expect(choose).toHaveFocus();
    expect(screen.getByLabelText('Destination root')).toHaveValue('/work/a');
  });

  it('discards an open review when the server switches', async () => {
    const user = userEvent.setup();
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/new' });
    const view = render(
      <Harness
        initial={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('alpha')}
      />,
    );
    await user.click(screen.getByRole('button', { name: /choose folder/i }));
    await screen.findByRole('region', { name: 'Add this folder to the workspace?' });
    view.rerender(
      <Harness
        initial={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('beta')}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Add this folder to the workspace?' })).toBeNull();
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
  });

  it('treats a save whose reply was lost as saved when a recheck shows the root', async () => {
    const user = userEvent.setup();
    mock.api.pickWorkspaceDirectory.mockResolvedValue({ path: '/work/new' });
    mock.api.addWorkspaceRoot.mockRejectedValue(
      Object.assign(new Error('x'), {
        canonical: {
          code: 'E_REQUEST_TIMEOUT',
          class: 'warning',
          title: 'Timed out',
          summary: 'The server did not answer in time.',
        },
      }),
    );
    mock.api.getReadiness.mockResolvedValue(
      readySnapshot({ workspaceRoots: [root('/work/a'), root('/work/new')] }),
    );
    render(
      <Harness
        initial={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    await user.click(screen.getByRole('button', { name: /choose folder/i }));
    await user.click(await screen.findByRole('button', { name: 'Add this folder' }));
    await waitFor(() => expect(screen.getByLabelText('Destination root')).toHaveValue('/work/new'));
    expect(mock.api.addWorkspaceRoot).toHaveBeenCalledTimes(1);
  });
});

describe('destination root across refreshes', () => {
  it('keeps an explicit eligible choice and requires review when it becomes ineligible', async () => {
    const user = userEvent.setup();
    const two = readySnapshot({ workspaceRoots: [root('/work/a'), root('/work/b')] });
    const view = render(
      <CloneRepositorySection readiness={two} connection={readyConnection('local-1')} />,
    );
    const select = screen.getByLabelText('Destination root') as HTMLSelectElement;
    expect(select.value).toBe('/work/a');
    await user.selectOptions(select, '/work/b');
    // A refresh with the same eligible root keeps the explicit choice.
    view.rerender(
      <CloneRepositorySection
        readiness={readySnapshot({ workspaceRoots: [root('/work/a'), root('/work/b')] })}
        connection={readyConnection('local-1')}
      />,
    );
    expect((screen.getByLabelText('Destination root') as HTMLSelectElement).value).toBe('/work/b');
    // The chosen root stops being eligible: nothing is substituted.
    view.rerender(
      <CloneRepositorySection
        readiness={readySnapshot({
          workspaceRoots: [root('/work/a'), root('/work/b', { cloneEligible: false })],
        })}
        connection={readyConnection('local-1')}
      />,
    );
    await waitFor(() =>
      expect((screen.getByLabelText('Destination root') as HTMLSelectElement).value).toBe(''),
    );
    expect(screen.getByText(/\/work\/b is no longer a usable destination/)).toBeInTheDocument();
  });

  it('offers administrator guidance and a Refresh that re-reads the remote roots', async () => {
    const user = userEvent.setup();
    const onReadinessChanged = vi.fn();
    mock.api.getReadiness.mockResolvedValue(readySnapshot({ workspaceRoots: [root('/srv/work')] }));
    render(
      <Harness
        initial={readySnapshot({ workspaceRoots: [] })}
        connection={readyConnection('remote-1', 'remote')}
        onReadinessChanged={onReadinessChanged}
      />,
    );
    expect(screen.getByText(/writable, non-repository folder as a workspace root/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(onReadinessChanged).toHaveBeenCalled());
    expect(await screen.findByLabelText('Destination root')).toHaveValue('/srv/work');
    expect(mock.api.addWorkspaceRoot).not.toHaveBeenCalled();
  });
});

describe('clone URL rules', () => {
  it.each([
    ['file:///home/me/repo', /Local paths and file URLs/],
    ['/home/me/repo', /Local paths and file URLs/],
    ['./repo', /Local paths and file URLs/],
    ['https://example.com/a/b.git?ref=main', /query or fragment/],
    ['https://example.com/a/b.git#frag', /query or fragment/],
    ['https://user:hunter2@example.com/a/b.git', /username, password or token/],
    ['https://ghp_secret@example.com/a/b.git', /username, password or token/],
    ['ssh://git:pw@example.com/a/b.git', /username, password or token/],
    ['ftp://example.com/a.git', /https:\/\/, http:\/\//],
  ])('refuses %s without echoing it', (url, message) => {
    const problem = checkCloneRemote(url);
    expect(problem).toMatch(message);
    expect(problem).not.toContain('hunter2');
    expect(problem).not.toContain('ghp_secret');
  });

  it.each([
    'https://github.com/acme/widget.git',
    'http://git.internal/acme/widget',
    'ssh://git@github.com/acme/widget.git',
    'git@github.com:acme/widget.git',
  ])('accepts %s', (url) => {
    expect(checkCloneRemote(url)).toBeNull();
  });

  it('never displays userinfo in the preview', () => {
    expect(displayRemote('https://tok@example.com/a.git')).toBe('https://example.com/a.git');
  });

  it('rejects a credentialed URL in the form with no request and no echo', async () => {
    const user = userEvent.setup();
    render(
      <CloneRepositorySection
        readiness={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    await user.type(
      screen.getByLabelText('Repository URL'),
      'https://me:hunter2@example.com/acme/widget.git',
    );
    await user.click(screen.getByRole('button', { name: 'Clone repository' }));
    expect(screen.getByText(/username, password or token/)).toBeInTheDocument();
    expect(mock.api.startClone).not.toHaveBeenCalled();
    expect(screen.queryByText(/hunter2/)).toBeNull();
  });
});

describe('clone outcomes', () => {
  it('explains that publication won a race with cancellation and offers no removal', async () => {
    mock.api.listCloneOperations.mockResolvedValue({
      operations: [cloneOperation({ state: 'succeeded', cancelRequested: true })],
    });
    render(
      <CloneRepositorySection
        readiness={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    expect(
      await screen.findByText(/finished before it could be cancelled; the repository exists/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove|delete/i })).toBeNull();
  });

  it('explains retained staging for cleanup pending and offers only the cleanup recheck', async () => {
    mock.api.listCloneOperations.mockResolvedValue({
      operations: [cloneOperation({ state: 'cleanup_pending' })],
    });
    render(
      <CloneRepositorySection
        readiness={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    expect(await screen.findByText(/staged data is kept untouched/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry cleanup' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry clone' })).toBeNull();
  });

  it('a retry is a distinct attempt and the earlier outcome stays listed', async () => {
    const user = userEvent.setup();
    const failed = cloneOperation({ id: 'clone-aaaaaaaaaaaaaaaa', state: 'failed' });
    mock.api.listCloneOperations.mockResolvedValue({ operations: [failed] });
    render(
      <CloneRepositorySection
        readiness={readySnapshot({ workspaceRoots: [root('/work/a')] })}
        connection={readyConnection('local-1')}
      />,
    );
    await screen.findByText('Failed');
    const retry = cloneOperation({
      id: 'clone-bbbbbbbbbbbbbbbb',
      state: 'running',
      idempotencyKey: 'fresh-key-0001',
    });
    mock.api.retryCloneOperation.mockResolvedValue(retry);
    mock.api.listCloneOperations.mockResolvedValue({ operations: [retry, failed] });
    await user.click(screen.getByRole('button', { name: 'Retry clone' }));
    await waitFor(() =>
      expect(mock.api.retryCloneOperation).toHaveBeenCalledWith('clone-aaaaaaaaaaaaaaaa'),
    );
    expect(await screen.findByText('Cloning')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });
});
